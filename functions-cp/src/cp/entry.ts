/**
 * cpEntry 第 2 步動作（§6.1）：registerEntry、reviewEntry、withdrawEntry、joinRoster、addRosterByRep、
 * leaveRoster、confirmRoster、unconfirmRoster、lockRosters、updateRosterNickname、syncRosterName。
 * 流程：代表報隊 → 成員登錄（或代表代填）→ 代表確認 → 主辦審核與鎖定（檢錄）。
 *
 * 個資（§4.3、§4.4、§15）：生日只用來算 isMinor／ageEligible，不寫進賽事庫；真名只在 rosterPrivate；
 * 公開 roster 只有顯示名（含原料 originalName／nickname／nameSource、身分快照 role）、背號、位置、isMinor；
 * 未成年公開名只能是姓氏候選之一。
 */
import type { DocumentReference, Transaction } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions/v2';
import { evaluateAge } from './age.js';
import { readMainProfileForAge, readMainTeamKeys } from './main-profile.js';
import { prepareMine, type MineChange } from './mine.js';
import { removeProxyPlayerData } from './removal-actions.js';
import { assertNotEnded, clearDivisionInTx, fillDivisionInTx, newDrawSeed, unfillDivisionInTx } from './match-host.js';
import { assertRostersLockable, refreshTeamLogos } from './roster-lock.js';
import { CpError, bad, deny, notFound, pre } from './errors.js';
import {
  CID_RE,
  DVID_RE,
  ENID_RE,
  FieldValue,
  PLID_RE,
  TEAM_ID_RE,
  assertCompVisible,
  isAdmin,
  isClubRep,
  isHostOrCo,
  launchGate,
  loadComp,
  newId,
  readDoc,
  readQuery,
  requireId,
  writeAudit,
  type Caller,
  type CompDoc,
  type CpDeps,
  type GateResult
} from './context.js';
import { cleanLine, findBannedWord, maskedPublicName, optionalLine, requireLine } from './text.js';
import { LIMITS, asRecord, onlyKeys, requireEnum, statusReasonOf, teamLogoOf } from './validate.js';

export const POSITIONS = ['GK', 'DF', 'MF', 'FW', 'custom'] as const;
/** 自訂位置上限（站長 11-18「無／自訂」）：360px 名單列（背號 99＋10 字顯示名）實測 6 字溢出、5 字可放，取 5 */
export const POSITION_TEXT_MAX = 5;
/** 每組報隊上限（含待審）：maxTeams 的 2 倍，防灌報名 */
export const PENDING_FACTOR = 2;
/** 同隊同組被拒或撤隊累計上限（達到就不得再報）；查詢只取 ENTRY_RETRY_MAX + 1 筆 */
export const ENTRY_RETRY_MAX = 3;
const PREV_ENTRY_SCAN = ENTRY_RETRY_MAX + 1;

type Tx = Transaction;
interface EntryDoc { dvId: string; teamId: string; name: string; status: string; rosterCount: number; rosterConfirmed: boolean }
interface DivisionDoc {
  name: string; maxTeams: number; rosterMin: number; rosterMax: number;
  minAge: number | null; maxAge: number | null; requireRealName: boolean;
  entryCount: number; approvedCount: number;
}

const nowMsOf = (deps: CpDeps) => deps.now().getTime();

/** 報隊、名單異動共同前提：已發布、未下架、未結束、名單未鎖、首場前（allowStarted：首場後拒絕待審的例外，見 reviewEntry）。 */
function assertRosterPhase(comp: CompDoc, nowMs: number, opts: { allowStarted?: boolean } = {}): void {
  if (comp.status !== 'published') throw pre('COMPETITION_NOT_OPEN', { status: comp.status });
  if (comp.hidden) throw pre('COMPETITION_HIDDEN');
  if (comp.endedAt) throw pre('COMPETITION_CLOSED');
  if (comp.rostersLockedAt) throw pre('ROSTERS_LOCKED');
  if (!opts.allowStarted && isStarted(comp, nowMs)) throw pre('COMPETITION_STARTED');
}

function isStarted(comp: CompDoc, nowMs: number): boolean {
  return nowMs >= comp.firstMatchAt.toMillis();
}

async function loadEntry(deps: CpDeps, tx: Tx, cid: string, enId: string): Promise<{ ref: DocumentReference; data: EntryDoc }> {
  const ref = deps.db.doc(`competitions/${cid}/entries/${enId}`);
  const snap = await readDoc(deps, tx, ref);
  if (!snap.exists) throw notFound('ENTRY_NOT_FOUND');
  return { ref, data: snap.data() as EntryDoc };
}

async function loadDivision(deps: CpDeps, tx: Tx, cid: string, dvId: string): Promise<{ ref: DocumentReference; data: DivisionDoc }> {
  const ref = deps.db.doc(`competitions/${cid}/divisions/${dvId}`);
  const snap = await readDoc(deps, tx, ref);
  if (!snap.exists) throw notFound('DIVISION_NOT_FOUND');
  return { ref, data: snap.data() as DivisionDoc };
}

// ── registerEntry ─────────────────────────────────────────────────────
const PHONE_RE = /^[0-9+\-() ]{6,20}$/;

export async function registerEntry(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'dvId', 'teamId', 'teamName', 'contactName', 'contactPhone']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const dvId = requireId(input.dvId, DVID_RE, 'dvId');
  if (typeof input.teamId !== 'string' || !TEAM_ID_RE.test(input.teamId)) throw bad('BAD_ID', { field: 'teamId' });
  const teamId = input.teamId;
  const teamNameIn = optionalLine(input.teamName, 'teamName', 30);
  if (teamNameIn && findBannedWord(teamNameIn, gate.bannedWords)) throw bad('BANNED_WORD', { field: 'teamName' });
  const contactName = optionalLine(input.contactName, 'contactName', 30);
  const contactPhone = optionalLine(input.contactPhone, 'contactPhone', 20);
  if (contactPhone && !PHONE_RE.test(contactPhone)) throw bad('FIELD_FORMAT', { field: 'contactPhone' });
  const nowMs = nowMsOf(deps);
  const enId = newId('en');

  await deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    assertRosterPhase(comp, nowMs);
    if (nowMs < comp.regOpenAt.toMillis()) throw pre('REG_NOT_OPEN');
    if (nowMs >= comp.regCloseAt.toMillis()) throw pre('REG_CLOSED');
    const rep = await isClubRep(deps, tx, teamId, caller.uid);
    if (!rep.ok) throw deny('NOT_CLUB_REP');
    const dv = await loadDivision(deps, tx, cid, dvId);
    if ((dv.data.entryCount ?? 0) >= dv.data.maxTeams * PENDING_FACTOR) throw new CpError('resource-exhausted', 'DIVISION_FULL');
    // 同隊同組：不分狀態取 4 筆在記憶體判斷（顧問 §3.251 (d)：不多查詢）
    const prev = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/entries`)
      .where('teamId', '==', teamId).where('dvId', '==', dvId).limit(PREV_ENTRY_SCAN));
    const prevStatuses = prev.docs.map(d => d.get('status'));
    if (prevStatuses.some(st => st === 'pending' || st === 'approved')) throw new CpError('already-exists', 'ENTRY_EXISTS');
    if (prevStatuses.filter(st => st === 'rejected' || st === 'withdrawn').length >= ENTRY_RETRY_MAX) {
      throw new CpError('resource-exhausted', 'ENTRY_RETRY_LIMIT', { max: ENTRY_RETRY_MAX });
    }
    const writeMine = await prepareMine(deps, tx, caller.uid, cid, comp, { addEntry: enId });

    const now = FieldValue.serverTimestamp();
    // 隊名只能是鏡像俱樂部名稱或其加後綴（例如「甲隊 A」），防止報隊冒用他隊名稱（Opus 終審 P3）
    if (teamNameIn && (!rep.name || !teamNameIn.startsWith(rep.name))) throw bad('TEAM_NAME_MISMATCH', { field: 'teamName' });
    const name = teamNameIn ?? rep.name ?? '隊伍';
    // 隊徽只收鏡像上的 https 網址；不合格寫 null，不擋報隊。image 與 isClubRep 同一次讀取
    const teamLogo = teamLogoOf(rep.image);
    tx.create(deps.db.doc(`competitions/${cid}/entries/${enId}`), {
      dvId, teamId, name, teamLogo, status: 'pending', rosterCount: 0, rosterConfirmed: false,
      createdAt: now, updatedAt: now
    });
    tx.create(deps.db.doc(`competitions/${cid}/entryPrivate/${enId}`), {
      dvId, teamId, registeredByUid: caller.uid, contactName, contactPhone,
      // §8.4 支付接點：只預留狀態，不實作繳費
      paymentStatus: 'none', reviewNote: null, createdAt: now, updatedAt: now
    });
    tx.update(dv.ref, { entryCount: FieldValue.increment(1), updatedAt: now });
    writeMine();
    writeAudit(deps, tx, cid, caller, 'registerEntry', { enId, dvId });
  });
  return { cid, enId, status: 'pending' };
}

// ── reviewEntry（主辦審核；拒絕必填原因）──────────────────────────────
export async function reviewEntry(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'enId', 'decision', 'reason']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const enId = requireId(input.enId, ENID_RE, 'enId');
  const decision = requireEnum(input.decision, ['approve', 'reject'] as const, 'decision');
  const reason = decision === 'reject' ? statusReasonOf(input.reason) : null;
  const nowMs = nowMsOf(deps);
  let status = '';
  await deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    // 報隊審核由主辦方處理、不自動審（站長 11-18 選乙）：俱樂部賽事＝目前代表（建賽者被換掉就不能審）、
    // 個人主辦＝建賽者（staff host）；共同主辦與管理員可代處理
    if (!(await isHostOrCo(deps, tx, cid, comp, caller))) throw deny('NOT_HOST');
    // 顧問 §3.1140：S2 起有待審就不能鎖定（ENTRIES_PENDING），首場後又不能審核，會兩邊卡住。
    // 所以名單未鎖時，首場後只放行「拒絕待審」；核准、拒絕已核准照舊 COMPETITION_STARTED。
    assertRosterPhase(comp, nowMs, { allowStarted: decision === 'reject' });
    const entry = await loadEntry(deps, tx, cid, enId);
    if (isStarted(comp, nowMs) && entry.data.status !== 'pending') throw pre('COMPETITION_STARTED');
    const dv = await loadDivision(deps, tx, cid, entry.data.dvId);
    // 拒絕時清掉該隊名單（Opus 終審 P2-4：否則公開名單殘留、球員無法改報他隊）
    const clear = decision === 'reject' && (entry.data.status === 'pending' || entry.data.status === 'approved')
      ? await prepareClearRoster(deps, tx, cid, comp, enId, { removeRegistrant: false })
      : null;
    const now = FieldValue.serverTimestamp();
    if (decision === 'approve') {
      if (entry.data.status !== 'pending') throw pre('ENTRY_STATE', { status: entry.data.status });
      if ((dv.data.approvedCount ?? 0) >= dv.data.maxTeams) throw new CpError('resource-exhausted', 'DIVISION_APPROVED_FULL');
      tx.update(dv.ref, { approvedCount: FieldValue.increment(1), updatedAt: now });
      status = 'approved';
    } else {
      if (entry.data.status !== 'pending' && entry.data.status !== 'approved') throw pre('ENTRY_STATE', { status: entry.data.status });
      tx.update(dv.ref, {
        entryCount: FieldValue.increment(-1),
        ...(entry.data.status === 'approved' ? { approvedCount: FieldValue.increment(-1) } : {}),
        updatedAt: now
      });
      status = 'rejected';
    }
    clear?.apply();
    tx.update(entry.ref, { status, updatedAt: now, ...(clear ? { rosterCount: 0, rosterConfirmed: false } : {}) });
    tx.update(deps.db.doc(`competitions/${cid}/entryPrivate/${enId}`), { reviewNote: reason, updatedAt: now });
    writeAudit(deps, tx, cid, caller, 'reviewEntry', { enId, decision });
  });
  return { cid, enId, status };
}

/**
 * 清掉某隊整份名單（撤隊、被拒絕共用）：刪 roster＋rosterPrivate、更新球員 cpMine；
 * removeRegistrant 時一併移除報隊者的 cpMine 報隊索引（撤隊）。被拒絕時保留，讓代表在「我的賽事」看得到結果。
 * 讀取在呼叫當下完成（交易讀階段），apply 在寫階段呼叫。
 */
async function prepareClearRoster(
  deps: CpDeps, tx: Tx, cid: string, comp: CompDoc, enId: string, opts: { removeRegistrant: boolean }
): Promise<{ apply: () => void; removed: number }> {
  const roster = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/rosterPrivate`)
    .where('enId', '==', enId).limit(60));
  // 同一人可能同時是報隊者與本隊球員：合併成一次 cpMine 變更
  const changes = new Map<string, MineChange>();
  if (opts.removeRegistrant) {
    const priv = await readDoc(deps, tx, deps.db.doc(`competitions/${cid}/entryPrivate/${enId}`));
    const registrant = priv.exists ? priv.get('registeredByUid') : null;
    if (typeof registrant === 'string' && registrant) changes.set(registrant, { removeEntry: enId });
  }
  for (const d of roster.docs) {
    const u = d.get('uid');
    if (typeof u === 'string' && u) changes.set(u, { ...(changes.get(u) ?? {}), removePlayer: d.id });
  }
  const mineWrites: (() => void)[] = [];
  for (const [u, ch] of changes) mineWrites.push(await prepareMine(deps, tx, u, cid, comp, ch));
  return {
    removed: roster.size,
    apply: () => {
      for (const d of roster.docs) {
        tx.delete(d.ref);
        tx.delete(deps.db.doc(`competitions/${cid}/roster/${d.id}`));
      }
      mineWrites.forEach(w => w());
    }
  };
}

// ── withdrawEntry（代表撤隊；連同該隊名單一併移除，球員可改報他隊）──────
export async function withdrawEntry(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'enId']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const enId = requireId(input.enId, ENID_RE, 'enId');
  const nowMs = nowMsOf(deps);
  await deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    assertRosterPhase(comp, nowMs);
    const entry = await loadEntry(deps, tx, cid, enId);
    if (!(await isClubRep(deps, tx, entry.data.teamId, caller.uid)).ok) throw deny('NOT_CLUB_REP');
    if (entry.data.status !== 'pending' && entry.data.status !== 'approved') throw pre('ENTRY_STATE', { status: entry.data.status });
    const dv = await loadDivision(deps, tx, cid, entry.data.dvId);
    const clear = await prepareClearRoster(deps, tx, cid, comp, enId, { removeRegistrant: true });
    const now = FieldValue.serverTimestamp();
    clear.apply();
    tx.update(entry.ref, { status: 'withdrawn', rosterCount: 0, rosterConfirmed: false, updatedAt: now });
    tx.update(dv.ref, {
      entryCount: FieldValue.increment(-1),
      ...(entry.data.status === 'approved' ? { approvedCount: FieldValue.increment(-1) } : {}),
      updatedAt: now
    });
    writeAudit(deps, tx, cid, caller, 'withdrawEntry', { enId, removedPlayers: clear.removed });
  });
  return { cid, enId, status: 'withdrawn' };
}

// ── 名單：共用驗證 ─────────────────────────────────────────────────────
interface PlayerInput {
  number: number;
  position: string | null;
  positionText: string | null;
  realName: string | null;
  nickname: string | null;
  guardianConsent: boolean;
}

function playerInputOf(input: Record<string, unknown>, bannedWords: readonly string[]): PlayerInput {
  const number = input.number;
  if (typeof number !== 'number' || !Number.isInteger(number) || number < 0 || number > 99) {
    throw bad('FIELD_RANGE', { field: 'number', min: 0, max: 99 });
  }
  // 位置：null＝無；custom 時 positionText 必填（≤ POSITION_TEXT_MAX 字），其餘不得帶 positionText
  const position = input.position == null ? null : requireEnum(input.position, POSITIONS, 'position');
  let positionText: string | null = null;
  if (position === 'custom') {
    positionText = requireLine(input.positionText, 'positionText', 1, POSITION_TEXT_MAX);
    if (findBannedWord(positionText, bannedWords)) throw bad('BANNED_WORD', { field: 'positionText' });
  } else if (input.positionText != null) {
    throw bad('UNKNOWN_FIELD', { field: 'positionText' });
  }
  if (input.privacyAck !== true) throw bad('PRIVACY_ACK_REQUIRED', { field: 'privacyAck' });
  if (input.guardianConsent != null && typeof input.guardianConsent !== 'boolean') throw bad('FIELD_TYPE', { field: 'guardianConsent' });
  const realName = optionalLine(input.realName, 'realName', 40);
  const nickname = optionalLine(input.nickname, 'nickname', 20);
  if (nickname && findBannedWord(nickname, bannedWords)) throw bad('BANNED_WORD', { field: 'nickname' });
  return { number, position, positionText, realName, nickname, guardianConsent: input.guardianConsent === true };
}

/** 原始暱稱與暱稱上限（LINE 名上限 20） */
export const ROSTER_NAME_MAX = 20;
/** 每人每賽事改暱稱次數上限（顧問 §3.903 C2） */
export const NICK_EDIT_MAX = 5;
const NICK_PAREN_RE = /[()]/;

/**
 * 名單顯示名（displayName）：有暱稱用暱稱，沒有用原始暱稱。
 * 站長 11-27 二改：不再組「暱稱(原始暱稱)」字串，原始暱稱由前端讀 originalName 另畫一個標籤；
 * 只顯示一個名字的地方（記分板選人、射手榜快照、觀眾頁紀錄）就用這個主名。
 */
export function composeRosterName(nickname: string | null, originalName: string): string {
  return nickname ?? originalName;
}

/** 原始暱稱：清理後截 ROSTER_NAME_MAX 碼位；清完是空回 null。 */
function originalNameOf(value: unknown): string | null {
  const s = cleanLine(value);
  if (!s) return null;
  const cut = [...s].slice(0, ROSTER_NAME_MAX).join('').trim();
  return cut || null;
}

/**
 * 暱稱額外形狀檢查（只用在本人暱稱：joinRoster、updateRosterNickname；代填照現行不檢查）：
 * 原始輸入含換行 → FIELD_FORMAT；清理後含括號（NFKC 後全形括號也是半形）→ FIELD_FORMAT。
 * 顯示改成兩個標籤後仍擋括號：只顯示主名的地方（射手榜、觀眾頁、匯出）若出現「某某(某人)」，看起來像在標原始暱稱，可冒充他人。
 * 雙向控制與零寬字元已由 cleanLine 清掉，長度與禁詞以清理後的字判斷。
 */
function assertNicknameShape(raw: unknown, cleaned: string | null): void {
  if (typeof raw === 'string' && /[\r\n]/.test(raw)) throw bad('FIELD_FORMAT', { field: 'nickname' });
  if (cleaned && NICK_PAREN_RE.test(cleaned)) throw bad('FIELD_FORMAT', { field: 'nickname' });
}

/**
 * 本人成年登錄的名字原料。line 優先、退路 profile；兩者都沒有回 null（呼叫端照現行 resolveNames）。
 * 暱稱跟原始暱稱相同就存 null。
 */
function selfAdultNames(nickname: string | null, lineName: string | null, profileName: string | null):
  { displayName: string; originalName: string; nickname: string | null; nameSource: 'line' | 'profile' } | null {
  const line = originalNameOf(lineName);
  const profile = line ? null : originalNameOf(profileName);
  const originalName = line ?? profile;
  if (!originalName) return null;
  const nick = nickname && nickname !== originalName ? nickname : null;
  return { displayName: composeRosterName(nick, originalName), originalName, nickname: nick, nameSource: line ? 'line' : 'profile' };
}

/**
 * 依年齡結果決定公開顯示名與私密真名（§4.3；站長 11-18 改為遮字）：
 * - 真名必填：組別 requireRealName 或未成年。
 * - 未成年：必勾監護人同意；公開名一律 maskedPublicName（遮姓氏後第一字），不收暱稱、不讓使用者自選。
 * - 代填成年：填了暱稱用暱稱，否則同樣遮字（顧問 §3.251 F1：不得把代填真名寫進公開名單）。
 * - 自己登錄的成年：暱稱優先，否則主站顯示名。
 */
function resolveNames(p: PlayerInput, isMinor: boolean, requireRealName: boolean, adultFallback: string | null, proxy = false) {
  if ((requireRealName || isMinor) && !p.realName) throw bad('REAL_NAME_REQUIRED', { field: 'realName' });
  if (isMinor) {
    if (!p.guardianConsent) throw bad('GUARDIAN_CONSENT_REQUIRED', { field: 'guardianConsent' });
    if (p.nickname) throw bad('UNKNOWN_FIELD', { field: 'nickname' });
    return { displayName: maskedPublicName(p.realName!) || '球員', realName: p.realName };
  }
  if (proxy) {
    return { displayName: p.nickname ?? (maskedPublicName(p.realName!) || '球員'), realName: p.realName };
  }
  const displayName = p.nickname ?? (cleanLine(adultFallback ?? '')?.slice(0, 30) || '球員');
  return { displayName, realName: p.realName };
}

async function assertNumberFree(deps: CpDeps, tx: Tx, cid: string, enId: string, number: number) {
  const dup = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/roster`)
    .where('enId', '==', enId).where('number', '==', number).limit(1));
  if (!dup.empty) throw new CpError('already-exists', 'NUMBER_TAKEN');
}

function assertEntryAcceptsRoster(entry: EntryDoc, dv: DivisionDoc) {
  if (entry.status !== 'pending' && entry.status !== 'approved') throw pre('ENTRY_STATE', { status: entry.status });
  if ((entry.rosterCount ?? 0) >= dv.rosterMax) throw new CpError('resource-exhausted', 'ROSTER_FULL', { max: dv.rosterMax });
}

/**
 * 年齡基準日（顧問 §3.251 F2）：第一筆名單出現時固定成當下的首場日期，之後 isMinor／ageEligible 一律以它判斷；
 * 首場日期仍可依規則改（延期），已登錄球員的年齡結果不會失真（生日不存，無法重算）。
 */
export function ageBasisOf(comp: CompDoc): Date {
  const basis = comp.ageBasisAt as { toDate?: () => Date } | null | undefined;
  return basis && typeof basis.toDate === 'function' ? basis.toDate() : comp.firstMatchAt.toDate();
}
function fixAgeBasis(deps: CpDeps, tx: Tx, cid: string, comp: CompDoc): void {
  if (comp.ageBasisAt) return;
  tx.update(deps.db.doc(`competitions/${cid}`), { ageBasisAt: comp.firstMatchAt });
}

// ── joinRoster（成員自己登錄）─────────────────────────────────────────
export async function joinRoster(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'enId', 'number', 'position', 'positionText', 'realName', 'nickname', 'guardianConsent', 'privacyAck']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const enId = requireId(input.enId, ENID_RE, 'enId');
  const p = playerInputOf(input, gate.bannedWords);
  assertNicknameShape(input.nickname, p.nickname);
  const nowMs = nowMsOf(deps);
  // 主站會員資料：只讀顯示名、生日與有效隊伍清單（生日算完即丟，不寫賽事庫；A3-02 第二段搬生日時只改 main-profile.ts）
  const {
    birthday,
    displayName: mainDisplayName,
    lineDisplayName: mainLineName,
    teamIds: mainTeamIds,
    role: mainRole
  } = await readMainProfileForAge(deps, caller.uid);
  // 隊伍雙鍵（顧問 §3.846）：交易外先讀報隊的 teamId（文件 id），本人清單沒有文件 id 時才讀主站 teams 換算自訂 id。
  // 本人主站隊伍清單是空的就不讀（只剩代表一條路）。
  let preTeamId: string | null = null;
  let teamKeys: string[] = [];
  if (mainTeamIds.length > 0) {
    const preSnap = await readDoc(deps, null, deps.db.doc(`competitions/${cid}/entries/${enId}`));
    const t = preSnap.exists ? preSnap.get('teamId') : null;
    if (typeof t === 'string' && TEAM_ID_RE.test(t)) {
      preTeamId = t;
      teamKeys = mainTeamIds.includes(t) ? [t] : await readMainTeamKeys(deps, t);
    }
  }
  const plId = newId('pl');
  let isMinorOut = false;

  await deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    assertRosterPhase(comp, nowMs);
    const entry = await loadEntry(deps, tx, cid, enId);
    const dv = await loadDivision(deps, tx, cid, entry.data.dvId);
    assertEntryAcceptsRoster(entry.data, dv.data);
    // 成員＝主站 users 有效隊伍清單（規則 E）含本隊任一把鍵（文件 id 或主站 teams 的自訂 id，顧問 §3.846），
    // 或本隊代表（顧問 §3.839 方案 C）。主站資料在交易外讀：剛退出俱樂部的人有極短空窗仍能登錄，顧問判定可接受（代表可移除）。
    // 交易內的報隊 teamId 與交易外讀到的不同（理論上 teamId 不會變）時不用交易外的鍵，只認文件 id。
    const teamId = entry.data.teamId;
    const keys = teamId === preTeamId ? teamKeys : [teamId];
    const member = (TEAM_ID_RE.test(teamId) && keys.some(k => mainTeamIds.includes(k)))
      || (await isClubRep(deps, tx, teamId, caller.uid)).ok;
    if (!member) throw deny('NOT_CLUB_MEMBER');
    const age = evaluateAge(birthday, ageBasisOf(comp), dv.data);
    if (!age) throw pre('BIRTHDAY_REQUIRED');
    if (!age.ageEligible) throw pre('AGE_NOT_ELIGIBLE', {
      ...(dv.data.minAge != null ? { minAge: dv.data.minAge } : {}),
      ...(dv.data.maxAge != null ? { maxAge: dv.data.maxAge } : {})
    });
    const names = resolveNames(p, age.isMinor, dv.data.requireRealName, mainDisplayName);
    const selfNames = age.isMinor ? null : selfAdultNames(p.nickname, mainLineName, mainDisplayName);
    // 同一賽事一人只能在一份名單（不分組別、不分隊）
    const dupUid = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/rosterPrivate`)
      .where('uid', '==', caller.uid).limit(1));
    if (!dupUid.empty) throw new CpError('already-exists', 'ALREADY_IN_ROSTER');
    await assertNumberFree(deps, tx, cid, enId, p.number);
    const writeMine = await prepareMine(deps, tx, caller.uid, cid, comp, { addPlayer: plId });

    const now = FieldValue.serverTimestamp();
    tx.create(deps.db.doc(`competitions/${cid}/roster/${plId}`), {
      enId, dvId: entry.data.dvId, displayName: selfNames ? selfNames.displayName : names.displayName,
      number: p.number, position: p.position, positionText: p.positionText, isMinor: age.isMinor, createdAt: now,
      role: age.isMinor ? 'user' : mainRole,
      ...(selfNames ? {
        originalName: selfNames.originalName, nickname: selfNames.nickname, nameSource: selfNames.nameSource
      } : {})
    });
    tx.create(deps.db.doc(`competitions/${cid}/rosterPrivate/${plId}`), {
      enId, dvId: entry.data.dvId, teamId: entry.data.teamId, uid: caller.uid, realName: names.realName,
      isMinor: age.isMinor, ageEligible: age.ageEligible, guardianConsent: age.isMinor ? true : null,
      source: 'self', addedByUid: null, privacyAckAt: now, createdAt: now
    });
    tx.update(entry.ref, { rosterCount: FieldValue.increment(1), rosterConfirmed: false, updatedAt: now });
    fixAgeBasis(deps, tx, cid, comp);
    writeMine();
    writeAudit(deps, tx, cid, caller, 'joinRoster', { enId, plId, isMinor: age.isMinor });
    isMinorOut = age.isMinor;
  });
  return { cid, enId, plId, isMinor: isMinorOut };
}

// ── addRosterByRep（§4.4：隊長或領隊代填無帳號球員；uid 為 null）─────────
export async function addRosterByRep(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'enId', 'number', 'position', 'positionText', 'realName', 'birthday', 'nickname', 'guardianConsent', 'privacyAck']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const enId = requireId(input.enId, ENID_RE, 'enId');
  const p = playerInputOf(input, gate.bannedWords);
  // 代填一律要真名（沒有主站帳號可帶名字）
  p.realName = requireLine(input.realName, 'realName', 1, 40);
  if (typeof input.birthday !== 'string') throw bad('FIELD_REQUIRED', { field: 'birthday' });
  const birthday = input.birthday; // 只在記憶體內使用，不寫入任何文件
  const nowMs = nowMsOf(deps);
  const plId = newId('pl');
  let isMinorOut = false;

  await deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    assertRosterPhase(comp, nowMs);
    const entry = await loadEntry(deps, tx, cid, enId);
    if (!(await isClubRep(deps, tx, entry.data.teamId, caller.uid)).ok) throw deny('NOT_CLUB_REP');
    const dv = await loadDivision(deps, tx, cid, entry.data.dvId);
    assertEntryAcceptsRoster(entry.data, dv.data);
    const age = evaluateAge(birthday, ageBasisOf(comp), dv.data);
    if (!age) throw bad('BIRTHDAY_INVALID', { field: 'birthday' });
    if (!age.ageEligible) throw pre('AGE_NOT_ELIGIBLE', {
      ...(dv.data.minAge != null ? { minAge: dv.data.minAge } : {}),
      ...(dv.data.maxAge != null ? { maxAge: dv.data.maxAge } : {})
    });
    const names = resolveNames(p, age.isMinor, true, null, true);
    await assertNumberFree(deps, tx, cid, enId, p.number);
    // 同隊同真名不重複代填（Flash 交叉審 P2：連按兩次或換背號重填）
    const dupName = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/rosterPrivate`)
      .where('enId', '==', enId).where('realName', '==', p.realName).limit(1));
    if (!dupName.empty) throw new CpError('already-exists', 'PLAYER_DUPLICATE');

    const now = FieldValue.serverTimestamp();
    tx.create(deps.db.doc(`competitions/${cid}/roster/${plId}`), {
      enId, dvId: entry.data.dvId, displayName: names.displayName, number: p.number,
      position: p.position, positionText: p.positionText, isMinor: age.isMinor, createdAt: now, role: 'user'
    });
    tx.create(deps.db.doc(`competitions/${cid}/rosterPrivate/${plId}`), {
      enId, dvId: entry.data.dvId, teamId: entry.data.teamId, uid: null, realName: names.realName,
      isMinor: age.isMinor, ageEligible: age.ageEligible, guardianConsent: age.isMinor ? true : null,
      source: 'rep', addedByUid: caller.uid, privacyAckAt: now, createdAt: now
    });
    tx.update(entry.ref, { rosterCount: FieldValue.increment(1), rosterConfirmed: false, updatedAt: now });
    fixAgeBasis(deps, tx, cid, comp);
    writeAudit(deps, tx, cid, caller, 'addRosterByRep', { enId, plId, isMinor: age.isMinor });
    isMinorOut = age.isMinor;
  });
  return { cid, enId, plId, isMinor: isMinorOut };
}

// ── leaveRoster（本人退出；代表或主辦移除）────────────────────────────
export async function leaveRoster(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'plId']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const plId = requireId(input.plId, PLID_RE, 'plId');
  const nowMs = nowMsOf(deps);
  await deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    assertRosterPhase(comp, nowMs);
    const privRef = deps.db.doc(`competitions/${cid}/rosterPrivate/${plId}`);
    const priv = await readDoc(deps, tx, privRef);
    if (!priv.exists) throw notFound('PLAYER_NOT_FOUND');
    const uid = priv.get('uid') as string | null;
    const teamId = priv.get('teamId') as string;
    const enId = priv.get('enId') as string;
    const self = typeof uid === 'string' && uid === caller.uid;
    const allowed = self
      || (await isClubRep(deps, tx, teamId, caller.uid)).ok
      || (await isHostOrCo(deps, tx, cid, comp, caller));
    if (!allowed) throw deny('NOT_ROSTER_OWNER');
    const entry = await loadEntry(deps, tx, cid, enId);
    const writeMine = typeof uid === 'string' && uid
      ? await prepareMine(deps, tx, uid, cid, comp, { removePlayer: plId })
      : () => {};
    const now = FieldValue.serverTimestamp();
    tx.delete(privRef);
    tx.delete(deps.db.doc(`competitions/${cid}/roster/${plId}`));
    tx.update(entry.ref, { rosterCount: FieldValue.increment(-1), rosterConfirmed: false, updatedAt: now });
    writeMine();
    writeAudit(deps, tx, cid, caller, 'leaveRoster', { enId, plId, self });
  });
  return { cid, plId, removed: true };
}

// ── updateRosterNickname（本人改暱稱；只限名單階段、成年本人、新規則的列；每人每賽事 NICK_EDIT_MAX 次）──
export async function updateRosterNickname(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'plId', 'nickname']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const plId = requireId(input.plId, PLID_RE, 'plId');
  const nickname = optionalLine(input.nickname, 'nickname', ROSTER_NAME_MAX);
  assertNicknameShape(input.nickname, nickname);
  if (nickname && findBannedWord(nickname, gate.bannedWords)) throw bad('BANNED_WORD', { field: 'nickname' });
  // 身分快照 role：交易外讀一次主站 users（原本不讀，這裡多 1 次；此路徑已排除未成年）
  const { role: mainRole } = await readMainProfileForAge(deps, caller.uid);
  const nowMs = nowMsOf(deps);
  let changed = false;
  let displayName = '';
  await deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    assertRosterPhase(comp, nowMs);
    const privRef = deps.db.doc(`competitions/${cid}/rosterPrivate/${plId}`);
    const rp = await readDoc(deps, tx, privRef);
    if (!rp.exists) throw notFound('PLAYER_NOT_FOUND');
    const uid = rp.get('uid') as string | null;
    const source = rp.get('source') as string | null;
    if (!(typeof uid === 'string' && uid === caller.uid && source === 'self')) throw deny('NOT_ROSTER_OWNER');
    const rosterRef = deps.db.doc(`competitions/${cid}/roster/${plId}`);
    const roster = await readDoc(deps, tx, rosterRef);
    if (!roster.exists) throw notFound('PLAYER_NOT_FOUND');
    if (roster.get('isMinor') === true) throw pre('NICKNAME_NOT_ALLOWED');
    const originalName = roster.get('originalName');
    if (typeof originalName !== 'string' || !originalName) throw pre('NICKNAME_NOT_ALLOWED');
    const next = nickname && nickname !== originalName ? nickname : null;
    const curRaw = roster.get('nickname');
    const cur = typeof curRaw === 'string' ? curRaw : null;
    if (next === cur) {
      displayName = roster.get('displayName') as string;
      return;
    }
    const edits = typeof rp.get('nickEdits') === 'number' ? (rp.get('nickEdits') as number) : 0;
    if (edits >= NICK_EDIT_MAX) throw new CpError('resource-exhausted', 'NICK_EDIT_LIMIT', { max: NICK_EDIT_MAX });
    const newDisplay = composeRosterName(next, originalName);
    tx.update(rosterRef, { nickname: next, displayName: newDisplay, role: mainRole });
    tx.update(privRef, { nickEdits: FieldValue.increment(1) });
    writeAudit(deps, tx, cid, caller, 'updateRosterNickname', { plId });
    changed = true;
    displayName = newDisplay;
  });
  return { cid, plId, changed, displayName };
}

// ── syncRosterName（退路列補正：本人名單階段、nameSource 'profile'、主站已有 lineDisplayName；也會更新身分快照）──
// 冪等：條件不符回 changed:false 不寫。不計入 nickEdits。nameSource 'line' 的列名字快照永遠不改，只同步 role。
export async function syncRosterName(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'plId']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const plId = requireId(input.plId, PLID_RE, 'plId');
  const nowMs = nowMsOf(deps);
  const { lineDisplayName, role: mainRole } = await readMainProfileForAge(deps, caller.uid);
  const line = originalNameOf(lineDisplayName);
  let changed = false;
  await deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    assertRosterPhase(comp, nowMs);
    const privRef = deps.db.doc(`competitions/${cid}/rosterPrivate/${plId}`);
    const rp = await readDoc(deps, tx, privRef);
    if (!rp.exists) throw notFound('PLAYER_NOT_FOUND');
    const uid = rp.get('uid') as string | null;
    const source = rp.get('source') as string | null;
    if (!(typeof uid === 'string' && uid === caller.uid && source === 'self')) throw deny('NOT_ROSTER_OWNER');
    const rosterRef = deps.db.doc(`competitions/${cid}/roster/${plId}`);
    const roster = await readDoc(deps, tx, rosterRef);
    if (!roster.exists) throw notFound('PLAYER_NOT_FOUND');
    if (roster.get('isMinor') === true) return;
    const upgrade = roster.get('nameSource') === 'profile' && !!line;
    const roleChanged = roster.get('role') !== mainRole;
    if (!upgrade && !roleChanged) return;
    const patch: Record<string, unknown> = {};
    if (roleChanged) patch.role = mainRole;
    if (upgrade) {
      const curRaw = roster.get('nickname');
      const cur = typeof curRaw === 'string' ? curRaw : null;
      const nick = cur && cur !== line ? cur : null;
      patch.originalName = line;
      patch.nameSource = 'line';
      patch.nickname = nick;
      patch.displayName = composeRosterName(nick, line);
    }
    tx.update(rosterRef, patch);
    writeAudit(deps, tx, cid, caller, 'syncRosterName', { plId });
    changed = true;
  });
  return { cid, plId, changed };
}

// ── confirmRoster（代表確認名單）──────────────────────────────────────
export async function confirmRoster(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'enId']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const enId = requireId(input.enId, ENID_RE, 'enId');
  const nowMs = nowMsOf(deps);
  await deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    assertRosterPhase(comp, nowMs);
    const entry = await loadEntry(deps, tx, cid, enId);
    if (!(await isClubRep(deps, tx, entry.data.teamId, caller.uid)).ok) throw deny('NOT_CLUB_REP');
    if (entry.data.status !== 'approved') throw pre('ENTRY_NOT_APPROVED');
    const dv = await loadDivision(deps, tx, cid, entry.data.dvId);
    const n = entry.data.rosterCount ?? 0;
    if (n < dv.data.rosterMin || n > dv.data.rosterMax) {
      throw pre('ROSTER_SIZE', { min: dv.data.rosterMin, max: dv.data.rosterMax, actual: n });
    }
    const now = FieldValue.serverTimestamp();
    tx.update(entry.ref, { rosterConfirmed: true, rosterConfirmedAt: now, updatedAt: now });
    writeAudit(deps, tx, cid, caller, 'confirmRoster', { enId, players: n });
  });
  return { cid, enId, rosterConfirmed: true };
}

// ── unconfirmRoster（代表取消確認名單；站長按鈕文字「名單取消確認」，賽事回饋 ⑤，顧問 §3.997、§3.1003）──
// 守門與 confirmRoster 相同：同一組賽事前提（assertRosterPhase，含名單已鎖定拒絕）、同一個代表判斷、同樣要已核准。
// 不檢查人數：取消確認不會讓名單變得不合格。
// 冪等：已是未確認就回 changed:false、不寫入、不寫稽核（照 syncRosterName／updateRosterNickname 的慣例；
// confirmRoster 重複呼叫會重寫並重記稽核，取消確認若照做會在畫面重送時灌稽核，故不沿用）。
// rosterConfirmedAt 不動：與 joinRoster／leaveRoster 等既有取消確認路徑一致，讀者一律以 rosterConfirmed 為準。
export async function unconfirmRoster(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'enId']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const enId = requireId(input.enId, ENID_RE, 'enId');
  const nowMs = nowMsOf(deps);
  let changed = false;
  await deps.db.runTransaction(async tx => {
    changed = false;
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    assertRosterPhase(comp, nowMs);
    const entry = await loadEntry(deps, tx, cid, enId);
    if (!(await isClubRep(deps, tx, entry.data.teamId, caller.uid)).ok) throw deny('NOT_CLUB_REP');
    if (entry.data.status !== 'approved') throw pre('ENTRY_NOT_APPROVED');
    if (entry.data.rosterConfirmed !== true) return;
    tx.update(entry.ref, { rosterConfirmed: false, updatedAt: FieldValue.serverTimestamp() });
    writeAudit(deps, tx, cid, caller, 'unconfirmRoster', { enId, players: entry.data.rosterCount ?? 0 });
    changed = true;
  });
  return { cid, enId, rosterConfirmed: false, changed };
}

// ── lockRosters（籤位模型 S2：鎖定＝抽籤補位，設計書 sched-slot §2.3；D1 先鎖再逐組補位）──────────
const intOr0 = (v: unknown): number => (typeof v === 'number' && Number.isInteger(v) ? v : 0);

/** slot 模式而且還沒有 draw（待補位）的組。 */
function slotPending(d: { get(field: string): unknown }): boolean {
  return d.get('schedule.mode') === 'slot' && d.get('schedule.draw') == null;
}

export async function lockRosters(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  // 階段 A：鎖定交易（未鎖定時才寫）。已鎖定＝接續補位，不再回 ROSTERS_LOCKED
  const a = await deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    if (!(await isHostOrCo(deps, tx, cid, comp, caller))) throw deny('NOT_HOST');
    // 已發布、下架只限管理員（roster-lock.ts）
    assertRostersLockable(comp, caller);
    const dvs = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/divisions`)
      .select('maxTeams', 'approvedCount', 'schedule').limit(LIMITS.divisionsMax));
    const sorted = [...dvs.docs].sort((x, y) => (x.id < y.id ? -1 : 1));
    const todo = sorted.filter(slotPending).map(d => d.id);
    if (comp.rostersLockedAt) return { lockedNow: false, todo };
    // Q4：還有待審報隊就不能鎖定（鎖定後審核被 assertRosterPhase 擋掉，會留下永遠待審的報隊）
    const pending = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/entries`)
      .where('status', '==', 'pending').select().limit(1));
    if (!pending.empty) throw pre('ENTRIES_PENDING');
    // Q2／D2：每一組核准數都要等於報隊上限（沒排賽程的組也一樣，否則鎖定後產生不了、又改不了上限）。
    // 顧問 §3.1132 採 A：「核准 0 隊而且沒有賽程」的組放行（招不滿又刪不掉的組不再卡住整個賽事；鎖定後這組產生賽程仍回 SLOTS_UNFILLED）。
    for (const d of sorted) {
      const approved = intOr0(d.get('approvedCount'));
      const slots = intOr0(d.get('maxTeams'));
      // 「有沒有賽程」和 host.ts 刪組／改上限、match-trigger 同一個判斷：schedule 整包存在（Fable 補審 P3-1）
      const emptyUnscheduled = approved === 0 && d.get('schedule') == null;
      if (approved !== slots && !emptyUnscheduled) throw pre('SLOTS_UNFILLED', { dvId: d.id, approved, slots });
    }
    const now = FieldValue.serverTimestamp();
    tx.update(deps.db.doc(`competitions/${cid}`), {
      rostersLockedAt: now,
      stateVersion: FieldValue.increment(1), updatedAt: now
    });
    writeAudit(deps, tx, cid, caller, 'lockRosters');
    return { lockedNow: true, todo };
  });

  // 階段 B：逐組補位（每組一筆交易，依 dvId 排序）。某組失敗就丟錯：前面的組已補好、賽事已鎖定，重按會接續
  const filled: string[] = [];
  for (const dvId of a.todo) {
    await deps.testHooks?.lockFill?.(dvId);
    // 抽籤 seed 在交易外取：交易重試時這組抽籤結果不變
    const seed = newDrawSeed();
    const r = await deps.db.runTransaction(async tx => {
      const comp = await loadComp(deps, tx, cid);
      if (!comp.rostersLockedAt) throw pre('ROSTERS_NOT_LOCKED');
      if (comp.deletingAt) throw pre('COMPETITION_DELETING');
      // 已不是 slot 模式或已有 draw（被別人補完）→ fillDivisionInTx 不寫、回 filled:false
      return fillDivisionInTx(deps, tx, cid, dvId, caller, seed);
    });
    if (r.filled) filled.push(dvId);
  }

  // 階段 C：刷新已核准隊伍的 teamLogo（顧問 §3.264④）。放在交易外分批寫：
  // 已核准上限＝組別 8 × 每組 64＝512 筆，放進鎖名單交易會超過單交易 500 寫入（Flash 初審 P2）。
  // 隊徽只是顯示用，刷新失敗不影響鎖定結果，與 syncMineIndex 同樣盡力而為。接續呼叫沒有補任何組時不刷新。
  if (a.lockedNow || filled.length > 0) {
    await refreshTeamLogos(deps, cid).catch((e: unknown) => {
      // Opus 終審 P3：不要靜默吞掉，留紀錄（只帶 cid 與錯誤類型，不帶個資）
      logger.warn('lockRosters refreshTeamLogos failed', { cid, error: (e as Error)?.name ?? 'Error', code: (e as { code?: unknown })?.code ?? null });
    });
  }
  // 走到這裡＝待補位的組都處理完（自己補好，或已被別人補好）；中途失敗會丟錯，前端看組別文件顯示「繼續抽籤」
  return { cid, locked: true, filled, pending: [] as string[] };
}

// ── unlockRosters（籤位模型 S2：解鎖＝只清隊伍，設計書 sched-slot §2.4；舊賽程照排賽程 1L 清空）──────────
/** 解鎖前提（現行 unlockRosters 閘門）；預檢、逐組交易、最後解鎖交易都重跑同一組。 */
async function assertUnlockGate(
  deps: CpDeps, tx: Tx | null, cid: string, comp: CompDoc, caller: Caller, gate: GateResult, nowMs: number
): Promise<void> {
  assertCompVisible(comp, gate);
  if (!(await isHostOrCo(deps, tx, cid, comp, caller))) throw deny('NOT_HOST');
  const admin = isAdmin(caller);
  if (!comp.rostersLockedAt) throw pre('ROSTERS_NOT_LOCKED');
  if (comp.status !== 'published') throw pre('COMPETITION_NOT_OPEN', { status: comp.status });
  if (comp.hidden && !admin) throw pre('COMPETITION_HIDDEN');
  if (!admin && nowMs >= comp.firstMatchAt.toMillis()) throw pre('COMPETITION_STARTED');
}

/** 清空賽程額外前提：與 cpHost clearSchedule 一致（刪除中不動、已結束只限管理員或確認寬限）。 */
function assertScheduleClearable(deps: CpDeps, comp: CompDoc, caller: Caller): void {
  if (comp.deletingAt) throw pre('COMPETITION_DELETING');
  assertNotEnded(deps, comp, caller);
}

const EDITABLE_MATCH_STATUSES = ['scheduled', 'postponed'];

/** 讀全部組別的 schedule.mode／schedule.draw（≤8）。 */
async function divisionModes(deps: CpDeps, tx: Tx | null, cid: string) {
  const dvs = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/divisions`)
    .select('schedule.mode', 'schedule.draw').limit(LIMITS.divisionsMax));
  const docs = [...dvs.docs].sort((x, y) => (x.id < y.id ? -1 : 1));
  return {
    dvIds: docs.map(d => d.id),
    slotIds: docs.filter(d => d.get('schedule.mode') === 'slot').map(d => d.id),
    drawn: docs.filter(d => d.get('schedule.mode') === 'slot' && d.get('schedule.draw') != null).map(d => d.id)
  };
}

/** 舊模式（非 slot）的組還有沒有場次：not-in slot 組別（≤8，未超過 not-in 上限 10），limit 1。 */
async function legacyMatchExists(deps: CpDeps, tx: Tx | null, cid: string, slotIds: string[]): Promise<boolean> {
  const col = deps.db.collection(`competitions/${cid}/matches`);
  const q = slotIds.length === 0 ? col.select().limit(1) : col.where('divisionId', 'not-in', slotIds).select().limit(1);
  return !(await readQuery(deps, tx, q)).empty;
}

export async function unlockRosters(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'reason', 'clearSchedule']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const reason = statusReasonOf(input.reason);
  // clearSchedule:true 只對舊賽程有意義（設計書 §2.4、§6）：舊模式組有場次時要帶才清空；slot 組一律只清隊伍
  if (input.clearSchedule != null && typeof input.clearSchedule !== 'boolean') throw bad('FIELD_TYPE', { field: 'clearSchedule' });
  const nowMs = nowMsOf(deps);
  let stage1: { unfilled: number; cleared: number } | null = null;

  // 階段 0：交易外唯讀預檢，擋掉最常見的失敗（已有結果、舊賽程沒帶旗標），什麼都不改
  const comp0 = await loadComp(deps, null, cid);
  await assertUnlockGate(deps, null, cid, comp0, caller, gate, nowMs);
  const any = await readQuery(deps, null, deps.db.collection(`competitions/${cid}/matches`).select().limit(1));
  if (!any.empty) {
    assertScheduleClearable(deps, comp0, caller);
    const done = await readQuery(deps, null, deps.db.collection(`competitions/${cid}/matches`)
      .where('status', 'not-in', EDITABLE_MATCH_STATUSES).select().limit(1));
    if (!done.empty) throw pre('RESULTS_EXIST');
    const modes = await divisionModes(deps, null, cid);
    const legacy = await legacyMatchExists(deps, null, cid, modes.slotIds);
    if (legacy && input.clearSchedule !== true) throw pre('SCHEDULE_EXISTS');
    await deps.testHooks?.unlockClear?.('afterPrecheck');
    // 階段 1：逐組一筆交易，賽事仍鎖定；交易內重驗閘門（含首場時間）、重讀組別決定清隊或清空
    // （避免預檢後有人在鎖定中重新產生，把舊模式組換成 slot 組）
    let unfilled = 0;
    let cleared = 0;
    for (const dvId of modes.dvIds) {
      const r = await deps.db.runTransaction(async tx => {
        const comp = await loadComp(deps, tx, cid);
        await assertUnlockGate(deps, tx, cid, comp, caller, gate, nowMsOf(deps));
        assertScheduleClearable(deps, comp, caller);
        const dv = await readDoc(deps, tx, deps.db.doc(`competitions/${cid}/divisions/${dvId}`));
        if (!dv.exists) return { unfilled: 0, removed: 0 };
        if (dv.get('schedule.mode') === 'slot') {
          const u = await unfillDivisionInTx(deps, tx, cid, dvId, caller);
          return { unfilled: u.unfilled ? 1 : 0, removed: 0 };
        }
        const c = await clearDivisionInTx(deps, tx, cid, dvId, caller, { via: 'unlockRosters', skipEmpty: true });
        return { unfilled: 0, removed: c.removed };
      });
      unfilled += r.unfilled;
      cleared += r.removed;
    }
    await deps.testHooks?.unlockClear?.('afterDivisions');
    stage1 = { unfilled, cleared };
  }

  // 階段 2：最後的解鎖交易。重驗閘門，確認每一組都沒有 draw、也沒有舊模式場次；
  // 不符合（途中有人鎖定中產生或接續補位）→ SCHEDULE_EXISTS，賽事維持鎖定，重按會接續
  const txNowMs = stage1 ? nowMsOf(deps) : nowMs;
  await deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    await assertUnlockGate(deps, tx, cid, comp, caller, gate, txNowMs);
    const modes = await divisionModes(deps, tx, cid);
    if (modes.drawn.length > 0) throw pre('SCHEDULE_EXISTS');
    if (await legacyMatchExists(deps, tx, cid, modes.slotIds)) throw pre('SCHEDULE_EXISTS');
    tx.update(deps.db.doc(`competitions/${cid}`), {
      rostersLockedAt: null,
      stateVersion: FieldValue.increment(1), updatedAt: FieldValue.serverTimestamp()
    });
    // unfilled＝這次清隊的組數；cleared＝這次從舊模式組刪除的場數（先前失敗那次已處理的不累計，各組明細在 unfillSlots／clearSchedule 稽核）
    writeAudit(deps, tx, cid, caller, 'unlockRosters', stage1 ? { reason, ...stage1 } : { reason });
  });
  return { cid, locked: false };
}

// ── setPaymentStatus（§8.4 支付接點：只主辦可改；站長 11-18「繳費標籤＋標示已繳費開關」，不接金流）──
export const PAYMENT_STATUSES = ['none', 'paid'] as const;
export async function setPaymentStatus(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'enId', 'paymentStatus']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const enId = requireId(input.enId, ENID_RE, 'enId');
  // pending／refunded 保留給未來線上支付模組（伺服器寫），手動只能切 none／paid
  const paymentStatus = requireEnum(input.paymentStatus, PAYMENT_STATUSES, 'paymentStatus');
  await deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    if (!(await isHostOrCo(deps, tx, cid, comp, caller))) throw deny('NOT_HOST');
    if (comp.hidden && !isAdmin(caller)) throw pre('COMPETITION_HIDDEN');
    // 報名費只限俱樂部主辦（顧問 §3.257）：個人主辦賽事沒有繳費，一律拒絕
    if (comp.hostType !== 'club') throw pre('PAYMENT_NOT_ALLOWED');
    const entry = await loadEntry(deps, tx, cid, enId);
    if (entry.data.status !== 'approved' && entry.data.status !== 'pending') throw pre('ENTRY_STATE', { status: entry.data.status });
    tx.update(deps.db.doc(`competitions/${cid}/entryPrivate/${enId}`), { paymentStatus, updatedAt: FieldValue.serverTimestamp() });
    writeAudit(deps, tx, cid, caller, 'setPaymentStatus', { enId, paymentStatus });
  });
  return { cid, enId, paymentStatus };
}

export const ENTRY_ACTIONS = {
  registerEntry, reviewEntry, withdrawEntry, joinRoster, addRosterByRep, leaveRoster, confirmRoster, unconfirmRoster, lockRosters, unlockRosters,
  updateRosterNickname, syncRosterName,
  setPaymentStatus,
  removeProxyPlayerData
} as const;

export async function handleCpEntry(deps: CpDeps, caller: Caller, data: unknown) {
  const input = asRecord(data);
  const action = input.action;
  if (typeof action !== 'string' || !Object.prototype.hasOwnProperty.call(ENTRY_ACTIONS, action)) {
    throw bad('UNKNOWN_ACTION');
  }
  const gate = await launchGate(deps, caller);
  return ENTRY_ACTIONS[action as keyof typeof ENTRY_ACTIONS](deps, caller, gate, input);
}
