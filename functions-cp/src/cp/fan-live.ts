/**
 * 觀眾直播：會員分享某一場比賽的 YouTube 直播，不限時段。
 *
 * 資料（asia-main）：
 * - matches/{mt}.fan：目前幾筆（0 就刪欄位）。只有伺服器寫。
 * - matches/{mt}/media/fans：{ items: [{ f, id, n, at }], mc }。公開清單，不含帳號；f 是隨機代號，id 是影片代號，n 是暱稱。
 * - matches/{mt}/fanOwners/{uid}：{ u, cid, mc, f, lf, at, edits, blocked }。只有本人讀得到。
 *   f 是目前公開的那筆（撤回或被移除後為 null）；lf 是本人在這場用過的代號（撤回後再分享沿用，移除方仍找得到人）。
 * - mc：寫入當時場次文件的建立時間。場次刪掉後同代號重建時建立時間不同，舊的子文件一律當作不存在。
 *
 * 全部寫入走伺服器交易；時間一律用伺服器時間；稽核只記場次與數量，不記是誰分享的。
 */
import { randomBytes } from 'node:crypto';
import { FieldPath, type DocumentReference, type DocumentSnapshot, type Transaction } from 'firebase-admin/firestore';
import { CpError, bad, notFound, pre, unavailable } from './errors.js';
import {
  CID_RE, FieldValue, Timestamp, assertCompVisible, loadComp, readDoc, readQuery, requireId,
  writeAudit, writeSystemAudit, type Caller, type CompDoc, type CpDeps, type GateResult
} from './context.js';
import { FAN_LIVE_MAX, parseLiveUrl, storedFanCount } from './live-platforms.js';
import { hostComp } from './match-host.js';
import { readMainMemberForFan, readMainOrUnavailable, type MainMemberForFan } from './main-profile.js';
import { cleanLine, clipCodePoints, findBannedWord } from './text.js';
import { onlyKeys } from './validate.js';

/** 停用開關：改成 false 重新部署後，不再收新的分享；撤回、移除、檢舉仍可用。 */
export const FAN_LIVE_ENABLED = true;
/** 同一場最多更換幾次（含撤回後再分享）。 */
export const FAN_LIVE_EDITS_MAX = 5;
export const FAN_LIVE_GAP_MS = 30_000;
/** 同一人 24 小時內最多分享幾場（所有賽事合計）。 */
export const FAN_LIVE_DAILY_MAX = 30;
const DAY_MS = 86_400_000;
/** 同一賽事被移除幾場之後，整個賽事都不能再分享。 */
export const FAN_LIVE_BLOCKED_MATCHES = 2;
export const FAN_NAME_MAX = 20;
export const FAN_NAME_FALLBACK = '會員';
export const FAN_F_RE = /^[A-Za-z0-9_-]{16}$/;
/** 與 match-host.ts MTID_RE 相同（這裡不 import，避免和 match-trigger 互相引用）。 */
export const FAN_MTID_RE = /^mt_[A-Za-z0-9]{20}$/;

/** 分享、撤回、移除的交易重試上限（同一場短時間很多人分享時，預設 5 次不夠）。 */
const FAN_TX = { maxAttempts: 10 } as const;
const turns = new Map<string, Promise<unknown>>();

/**
 * 同一個執行個體內，同一場的寫入一個一個做。很多人同時分享時，各自的交易會互相等鎖到失敗，
 * 記分直寫也會被擋在後面；排隊後同一時間只有一筆交易鎖著場次。跨執行個體仍靠交易本身保證正確。
 */
function inTurn<T>(deps: CpDeps, key: string, run: () => Promise<T>): Promise<T> {
  if (deps.testHooks?.fanNoQueue) return run();
  const next = (turns.get(key) ?? Promise.resolve()).then(run, run);
  const tail: Promise<unknown> = next.then(() => undefined, () => undefined).then(() => {
    if (turns.get(key) === tail) turns.delete(key);
  });
  turns.set(key, tail);
  return next;
}

/** 交易重試用完仍搶不到鎖（gRPC ABORTED）。排隊只在單一執行個體內有效，正式環境有多個時仍會發生。 */
const isContention = (e: unknown): boolean => (e as { code?: unknown } | null)?.code === 10;

/**
 * 兩筆交易互撞時，伺服器有時直接把其中一筆關掉（gRPC INVALID_ARGUMENT），套件只重試一部分的訊息。
 * 這時什麼都沒寫入，可以整筆重來。其他的 INVALID_ARGUMENT 是程式錯誤，不在此列。
 */
const isClosedTx = (e: unknown): boolean => {
  const x = e as { code?: unknown; message?: unknown } | null;
  return x?.code === 3 && /transaction (is invalid or closed|has expired)/i.test(String(x.message));
};
const CLOSED_TX_ROUNDS = 3;

/** 搶不到鎖回 FAN_LIVE_BUSY（可重試），不回 INTERNAL。rounds：搶不到鎖時整筆交易再重來幾輪；交易被關掉至少重來到 3 輪。 */
export async function orBusy<T>(run: () => Promise<T>, rounds = 1): Promise<T> {
  for (let round = 1; ; round += 1) {
    try {
      return await run();
    } catch (e) {
      const closed = isClosedTx(e);
      if (!closed && !isContention(e)) throw e;
      if (round >= (closed ? Math.max(rounds, CLOSED_TX_ROUNDS) : rounds)) throw unavailable('FAN_LIVE_BUSY');
    }
  }
}
/** 收回一定要盡量做完：暱稱不能因為搶不到鎖而留在公開清單。 */
const REVERT_ROUNDS = 3;

export interface FanItem { f: string; id: string; n: string; at: Timestamp }

export const fanMatchRef = (deps: CpDeps, cid: string, mtId: string) => deps.db.doc(`competitions/${cid}/matches/${mtId}`);
export const fanListRef = (match: DocumentReference) => match.collection('media').doc('fans');
export const fanOwnerRef = (match: DocumentReference, uid: string) => match.collection('fanOwners').doc(uid);

/** 子文件是不是屬於目前這個場次（不是刪掉重建前的舊資料）。 */
export function sameMatch(doc: DocumentSnapshot, match: DocumentSnapshot): boolean {
  const mc = doc.exists ? doc.get('mc') : null;
  return !!match.createTime && mc instanceof Timestamp && mc.isEqual(match.createTime);
}

const rawItems = (list: DocumentSnapshot): FanItem[] => {
  const raw = list.exists ? list.get('items') : null;
  return Array.isArray(raw) ? (raw as FanItem[]).filter(x => !!x && typeof x.f === 'string') : [];
};

/** 目前場次的公開清單。 */
export const fanItemsOf = (list: DocumentSnapshot, match: DocumentSnapshot): FanItem[] =>
  (sameMatch(list, match) ? rawItems(list) : []);

/** 寫清單與場次上的數量。數量沒變就不碰場次文件，避免和記分互相等待。 */
function writeFanList(tx: Transaction, match: DocumentSnapshot, items: readonly FanItem[]): void {
  const listRef = fanListRef(match.ref);
  if (items.length === 0) tx.delete(listRef);
  else tx.set(listRef, { items, mc: match.createTime! });
  if (storedFanCount(match.get('fan')) !== items.length) {
    tx.update(match.ref, { fan: items.length || FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() });
  }
}

/** 暱稱：LINE 暱稱優先、其次顯示名稱；去控制字元、最多 20 字；沒有或含禁用詞用「會員」。不讀真實姓名。 */
export function fanNickname(member: Pick<MainMemberForFan, 'lineDisplayName' | 'displayName'>, bannedWords: readonly string[]): string {
  const full = cleanLine(member.lineDisplayName) || cleanLine(member.displayName) || '';
  if (!full || findBannedWord(full, bannedWords)) return FAN_NAME_FALLBACK;
  return clipCodePoints(full, FAN_NAME_MAX).trim() || FAN_NAME_FALLBACK;
}

const memberUnavailable = (m: MainMemberForFan) => !m.exists || m.restricted || m.deleting;

const readMember = (deps: CpDeps, uid: string) =>
  readMainOrUnavailable('shareFanLive', () => readMainMemberForFan(deps, uid));

/** 可以分享的賽事：看得到、已發布、沒下架、沒刪除中、主辦沒關。看不到的一律回找不到。 */
function assertShareOpen(comp: CompDoc, gate: GateResult): void {
  assertCompVisible(comp, gate);
  if (comp.status === 'draft' || comp.hidden === true || comp.deletingAt) throw notFound('COMPETITION_NOT_FOUND');
  if (comp.status !== 'published') throw pre('COMPETITION_CLOSED');
  if (comp.fanLive === false) throw pre('FAN_LIVE_OFF');
}

/** 場次存在且沒取消。不限時段，也不看賽事是否已結束。 */
function assertShareMatch(match: DocumentSnapshot): void {
  if (!match.exists) throw new CpError('not-found', 'MATCH_NOT_FOUND');
  if (match.get('status') === 'cancelled') throw pre('MATCH_STATE', { status: 'cancelled' });
}

export async function shareFanLive(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'mtId', 'url']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const mtId = requireId(input.mtId, FAN_MTID_RE, 'mtId');
  if (!(deps.testHooks?.fanLiveEnabled ?? FAN_LIVE_ENABLED)) throw pre('FAN_LIVE_DISABLED');
  const link = parseLiveUrl(input.url);
  if (link?.p !== 'youtube') throw bad('LIVE_LINK_NOT_ALLOWED', { field: 'url' });
  const uid = caller.uid;
  const member = await readMember(deps, uid);
  if (memberUnavailable(member)) throw pre('ACCOUNT_UNAVAILABLE');
  const name = fanNickname(member, gate.bannedWords);
  const matchRef = fanMatchRef(deps, cid, mtId);

  const out = await orBusy(() => inTurn(deps, matchRef.path, () => deps.db.runTransaction(async tx => {
    const nowMs = deps.now().getTime();
    assertShareOpen(await loadComp(deps, tx, cid), gate);
    const match = await readDoc(deps, tx, matchRef);
    assertShareMatch(match);

    const ownerRef = fanOwnerRef(matchRef, uid);
    const ownerSnap = await readDoc(deps, tx, ownerRef);
    const owner = sameMatch(ownerSnap, match) ? ownerSnap.data()! : null;
    if (owner?.blocked === true) throw pre('FAN_LIVE_BLOCKED', { scope: 'match' });
    const mine = await readQuery(deps, tx, deps.db.collectionGroup('fanOwners').where('u', '==', uid));
    if (mine.docs.filter(d => d.get('cid') === cid && d.get('blocked') === true).length >= FAN_LIVE_BLOCKED_MATCHES) {
      throw pre('FAN_LIVE_BLOCKED', { scope: 'competition' });
    }

    const items = fanItemsOf(await readDoc(deps, tx, fanListRef(matchRef)), match);
    const current = owner?.f ? items.find(x => x.f === owner.f) : undefined;
    // 同一支影片重送（連按兩次）：回原本那筆，不寫、不算更換
    if (current && current.id === link.id) {
      return { mtId, f: current.f, id: current.id, n: current.n, count: items.length, wrote: false };
    }
    // 一場一份歸屬文件，撤回或被移除都留著，所以用各份的分享時間算；本場已在 24 小時內就不算新的一場
    const today = mine.docs.filter(d => {
      const at = d.get('at');
      return at instanceof Timestamp && nowMs - at.toMillis() < DAY_MS;
    });
    if (today.length >= FAN_LIVE_DAILY_MAX && !today.some(d => d.ref.path === ownerRef.path)) {
      throw new CpError('resource-exhausted', 'FAN_LIVE_DAILY_LIMIT', { max: FAN_LIVE_DAILY_MAX });
    }
    let edits = 0;
    if (owner) {
      edits = (Number(owner.edits) || 0) + 1;
      if (edits > FAN_LIVE_EDITS_MAX) throw new CpError('resource-exhausted', 'FAN_LIVE_EDIT_LIMIT', { max: FAN_LIVE_EDITS_MAX });
      const at = owner.at instanceof Timestamp ? owner.at.toMillis() : 0;
      if (nowMs - at < FAN_LIVE_GAP_MS) {
        throw new CpError('resource-exhausted', 'FAN_LIVE_TOO_FAST', { retryAfterSec: Math.ceil((FAN_LIVE_GAP_MS - (nowMs - at)) / 1000) });
      }
    }
    const f = typeof owner?.lf === 'string' ? owner.lf : randomBytes(12).toString('base64url');
    const others = items.filter(x => x.f !== f);
    if (others.some(x => x.id === link.id)) throw new CpError('already-exists', 'FAN_LIVE_DUP');
    if (others.length >= FAN_LIVE_MAX) throw new CpError('resource-exhausted', 'FAN_LIVE_FULL', { max: FAN_LIVE_MAX });

    const at = Timestamp.fromMillis(nowMs);
    const item: FanItem = { f, id: link.id, n: name, at };
    // 更換時留在原本的位置
    const next = items.some(x => x.f === f) ? items.map(x => (x.f === f ? item : x)) : [...items, item];
    writeFanList(tx, match, next);
    tx.set(ownerRef, { u: uid, cid, mc: match.createTime!, f, lf: f, at, edits, blocked: false });
    writeSystemAudit(deps, tx, cid, 'shareFanLive', { mtId, count: next.length });
    return { mtId, f, id: link.id, n: name, count: next.length, wrote: true };
  }, FAN_TX)));

  const { wrote, ...result } = out;
  if (wrote) await recheckMember(deps, uid, cid, mtId);
  return result;
}

/**
 * 主庫與賽事庫不在同一筆交易：寫入後再核一次會員。刪除帳號執行中、文件不存在或停權就收回；
 * 複核讀不到也收回（寧可請本人重按，不讓無法確認的暱稱留在公開清單）。
 */
async function recheckMember(deps: CpDeps, uid: string, cid: string, mtId: string): Promise<void> {
  await deps.testHooks?.fanAfterShare?.();
  let member: MainMemberForFan;
  try {
    member = await readMember(deps, uid);
  } catch (e) {
    await revertShare(deps, uid, cid, mtId, false);
    throw e;
  }
  if (!memberUnavailable(member)) return;
  await revertShare(deps, uid, cid, mtId, !member.exists || member.deleting);
  throw pre('ACCOUNT_UNAVAILABLE');
}

/** 收回本人剛寫的那筆。dropOwner：帳號要刪了，歸屬一併刪掉。 */
async function revertShare(deps: CpDeps, uid: string, cid: string, mtId: string, dropOwner: boolean): Promise<void> {
  const matchRef = fanMatchRef(deps, cid, mtId);
  await orBusy(() => inTurn(deps, matchRef.path, () => deps.db.runTransaction(async tx => {
    await loadComp(deps, tx, cid);
    const match = await readDoc(deps, tx, matchRef);
    const ownerRef = fanOwnerRef(matchRef, uid);
    const owner = await readDoc(deps, tx, ownerRef);
    if (!match.exists || !owner.exists) return;
    const items = fanItemsOf(await readDoc(deps, tx, fanListRef(matchRef)), match);
    const next = items.filter(x => x.f !== owner.get('lf'));
    if (next.length !== items.length) writeFanList(tx, match, next);
    if (dropOwner) tx.delete(ownerRef);
    else tx.update(ownerRef, { f: null });
    writeSystemAudit(deps, tx, cid, 'revertFanLive', { mtId, count: next.length });
  }, FAN_TX)), REVERT_ROUNDS);
}

/** 本人撤回：不限時段，賽事關閉分享或停用時仍可撤。更換次數保留。沒有可撤的回 removed:false。 */
export async function withdrawFanLive(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'mtId']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const mtId = requireId(input.mtId, FAN_MTID_RE, 'mtId');
  const matchRef = fanMatchRef(deps, cid, mtId);
  return orBusy(() => inTurn(deps, matchRef.path, () => deps.db.runTransaction(async tx => {
    assertCompVisible(await loadComp(deps, tx, cid), gate);
    const match = await readDoc(deps, tx, matchRef);
    if (!match.exists) throw new CpError('not-found', 'MATCH_NOT_FOUND');
    const ownerRef = fanOwnerRef(matchRef, caller.uid);
    const owner = await readDoc(deps, tx, ownerRef);
    const items = fanItemsOf(await readDoc(deps, tx, fanListRef(matchRef)), match);
    const f = sameMatch(owner, match) ? owner.get('f') : null;
    if (typeof f !== 'string') return { mtId, removed: false, count: items.length };
    const next = items.filter(x => x.f !== f);
    writeFanList(tx, match, next);
    tx.update(ownerRef, { f: null });
    writeSystemAudit(deps, tx, cid, 'withdrawFanLive', { mtId, count: next.length });
    return { mtId, removed: next.length !== items.length, count: next.length };
  }, FAN_TX)));
}

/** cpHost：開關整個賽事的觀眾分享（主辦、協辦、管理員；賽事已結束仍可用）。沒有欄位＝開放，只有關閉時寫 false；已分享的內容保留，打開就恢復顯示。 */
export async function setFanLiveOpen(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'open']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const open = input.open;
  if (typeof open !== 'boolean') throw bad('FIELD_TYPE', { field: 'open' });
  return orBusy(() => deps.db.runTransaction(async tx => {
    await hostComp(deps, tx, caller, gate, cid);
    tx.update(deps.db.doc(`competitions/${cid}`), {
      fanLive: open ? FieldValue.delete() : false, updatedAt: FieldValue.serverTimestamp()
    });
    writeAudit(deps, tx, cid, caller, 'setFanLiveOpen', { open });
    return { cid, open };
  }));
}

/** cpHost：移除一筆，並讓分享的人在這一場不能再分享。對方剛好先撤回時仍會記上。 */
export async function removeFanLive(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'mtId', 'f']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const mtId = requireId(input.mtId, FAN_MTID_RE, 'mtId');
  const f = requireId(input.f, FAN_F_RE, 'f');
  const matchRef = fanMatchRef(deps, cid, mtId);
  return orBusy(() => inTurn(deps, matchRef.path, () => deps.db.runTransaction(async tx => {
    await hostComp(deps, tx, caller, gate, cid);
    const match = await readDoc(deps, tx, matchRef);
    if (!match.exists) throw new CpError('not-found', 'MATCH_NOT_FOUND');
    const owners = await readQuery(deps, tx, matchRef.collection('fanOwners').where('lf', '==', f).limit(1));
    const owner = owners.docs.find(d => sameMatch(d, match));
    const items = fanItemsOf(await readDoc(deps, tx, fanListRef(matchRef)), match);
    const next = items.filter(x => x.f !== f);
    const removed = next.length !== items.length;
    if (!owner && !removed) throw new CpError('not-found', 'FAN_LIVE_NOT_FOUND');
    if (removed) writeFanList(tx, match, next);
    if (owner) tx.update(owner.ref, { f: null, blocked: true });
    writeAudit(deps, tx, cid, caller, 'removeFanLive', { mtId, count: next.length });
    return { mtId, f, removed, count: next.length };
  }, FAN_TX)));
}

const isOwnerPath = (path: string) => {
  const seg = path.split('/');
  return seg.length === 6 && seg[0] === 'competitions' && seg[2] === 'matches' && seg[4] === 'fanOwners';
};

const PURGE_PAGE = 200;

/**
 * 個資移除：找出這個帳號在所有場次的歸屬，同一交易移除公開那筆、數量減 1、刪歸屬。可重跑。
 * keepBlocked（不是刪除帳號時）：被移除過的那幾場只留不能再分享的記號，公開內容照樣清掉。
 * dryRun 只回筆數。
 */
export async function purgeFanLive(
  deps: CpDeps, uid: string, opts: { dryRun: boolean; keepBlocked?: boolean }
): Promise<number> {
  let after: string | null = null;
  let done = 0;
  for (;;) {
    let q = deps.db.collectionGroup('fanOwners').where('u', '==', uid).orderBy(FieldPath.documentId());
    if (after) q = q.startAfter(after);
    const snap = await readQuery(deps, null, q.limit(PURGE_PAGE));
    const docs = snap.docs.filter(d => isOwnerPath(d.ref.path));
    if (opts.dryRun) return docs.length;
    for (const d of docs) {
      await deps.testHooks?.fanPurge?.(done);
      await purgeOneOwner(deps, d.ref, uid, opts.keepBlocked === true);
      done += 1;
    }
    const last = snap.docs[snap.docs.length - 1];
    if (snap.size < PURGE_PAGE || !last) return done;
    after = last.ref.path;
  }
}

async function purgeOneOwner(deps: CpDeps, ownerRef: DocumentReference, uid: string, keepBlocked: boolean): Promise<void> {
  const matchRef = ownerRef.parent.parent!;
  await inTurn(deps, matchRef.path, () => deps.db.runTransaction(async tx => {
    const owner = await readDoc(deps, tx, ownerRef);
    if (!owner.exists || owner.get('u') !== uid) return;
    const match = await readDoc(deps, tx, matchRef);
    const list = await readDoc(deps, tx, fanListRef(matchRef));
    const items = rawItems(list);
    const next = items.filter(x => x.f !== owner.get('lf'));
    if (next.length !== items.length) {
      if (match.exists && sameMatch(list, match)) writeFanList(tx, match, next);
      else if (next.length === 0) tx.delete(list.ref);
      else tx.update(list.ref, { items: next });
    }
    if (keepBlocked && owner.get('blocked') === true) tx.update(ownerRef, { f: null });
    else tx.delete(ownerRef);
  }, FAN_TX));
}

/**
 * 場次刪除後清它的公開清單與歸屬。以「目前」的場次判斷：不存在就全清；
 * 同代號的場次已重建時，只清不屬於新場次的文件。可重跑。
 */
export async function cleanupFanLive(deps: CpDeps, cid: string, mtId: string): Promise<void> {
  const matchRef = fanMatchRef(deps, cid, mtId);
  let after: string | null = null;
  for (;;) {
    const last: string | null = await deps.db.runTransaction(async tx => {
      const match = await readDoc(deps, tx, matchRef);
      let q = matchRef.collection('fanOwners').orderBy(FieldPath.documentId());
      if (after) q = q.startAfter(after);
      const owners = await readQuery(deps, tx, q.limit(PURGE_PAGE));
      const list = after ? null : await readDoc(deps, tx, fanListRef(matchRef));
      if (list?.exists && !sameMatch(list, match)) tx.delete(list.ref);
      for (const d of owners.docs) if (!sameMatch(d, match)) tx.delete(d.ref);
      return owners.size === PURGE_PAGE ? owners.docs[owners.docs.length - 1]!.id : null;
    });
    if (!last) return;
    after = last;
  }
}
