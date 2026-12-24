/**
 * 賽事個資移除動作層（工程卡 PII-P3b）。
 *
 * - listRemovalTargets：合併 cpMine items 與 cpHostQuota.activeCids，給呼叫端列目標。
 * - acquireLease：交易取得工作文件租約（LEASE_MS），回傳隨機 holder 或 null（Opus 審 P2-1）。
 * - runRemovalJob：核心續跑；pseudo／ccKey／waiting／pending／counts 逐場落地。
 * - requestMyDataRemoval / removeProxyPlayerData / adminRemoveUserData：對外動作。
 * - buildDryRunSummary：管理員 dryRun 摘要（§4.8），digest 供確認碼比對。
 *
 * 原則：
 * - 讀取一律經 readDoc／readQuery。
 * - log、錯誤、回傳值不含 uid 原文；jobId、cid 可用。
 * - 任一場丟錯都收斂成 failed.{cid}，繼續下一場；全部結束才依 failed 是否為空判斷 done／error。
 */
import { FieldPath, type DocumentReference, type DocumentSnapshot, type Transaction } from 'firebase-admin/firestore';
import {
  CID_RE,
  FieldValue,
  PLID_RE,
  Timestamp,
  actorHash,
  assertCompVisible,
  isAdmin,
  isClubRep,
  isHostOrCo,
  loadComp,
  readCount,
  readDoc,
  readQuery,
  requireId,
  writeAudit,
  type Caller,
  type CompDoc,
  type CpDeps,
  type GateResult
} from './context.js';
import { CpError, bad, deny, notFound, pre } from './errors.js';
import { onlyKeys, requireEnum } from './validate.js';
import {
  processCompetition,
  pseudonymizeAudits,
  type CompCounts,
  type CompResult
} from './removal.js';
import { GLOBAL_KEY, purgeGlobals } from './removal-globals.js';
import { purgeFanLive } from './fan-live.js';
import {
  ANON_PLAYER,
  CALLABLE_BUDGET_MS,
  CALLABLE_MAX_COMPS,
  DRY_RUN_TTL_MS,
  LEASE_MS,
  PENDING_PAGE,
  REMOVAL_RATE_MS,
  checkConfirmToken,
  dryRunDigest,
  newConfirmToken,
  newContactKey,
  newPseudonym,
  removalJobId,
  type MineRole,
  type WaitReason
} from './removal-plan.js';

// ── 共用小工具 ───────────────────────────────────────────────────────
export const UID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const FAILED_MAX_ATTEMPTS = 3;
/** 完成的工作保留 30 天後由 asia-main TTL（cpRemovalJobs.expireAt）刪除（W9，顧問 §3.1832 第 3 項）。 */
const REMOVAL_JOB_KEEP_MS = 30 * 86400_000;
const SUMMARY_BUDGET_MS = 40_000;

function emptyCompCounts(): CompCounts {
  return {
    rosterDelete: 0, rosterDeidentify: 0, statsNameReplace: 0,
    entryRegistrantClear: 0, entryContactClear: 0, addedByClear: 0,
    staffNameClear: 0, staffDelete: 0, controlDelete: 0,
    hostDisplayReset: 0, publicByClear: 0, cpMineDelete: 0
  };
}

function accumulateCounts(existing: unknown, add: CompCounts): CompCounts {
  const base = emptyCompCounts();
  if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
    for (const k of Object.keys(base) as Array<keyof CompCounts>) {
      const v = (existing as Record<string, unknown>)[k];
      if (typeof v === 'number') base[k] = v;
    }
  }
  for (const k of Object.keys(add) as Array<keyof CompCounts>) {
    base[k] = (base[k] ?? 0) + add[k];
  }
  return base;
}

function waitingListOf(map: Record<string, WaitReason[]>): Array<{ cid: string; reason: WaitReason }> {
  const out: Array<{ cid: string; reason: WaitReason }> = [];
  for (const [cid, reasons] of Object.entries(map)) {
    if (Array.isArray(reasons) && reasons.length > 0) {
      out.push({ cid, reason: reasons[0]! });
    }
  }
  return out;
}

function parsePending(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((x): x is string => typeof x === 'string');
}

function parseWaitingMap(raw: unknown): Record<string, WaitReason[]> {
  const out: Record<string, WaitReason[]> = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (Array.isArray(v)) {
        out[k] = v.filter((r): r is WaitReason => typeof r === 'string') as WaitReason[];
      }
    }
  }
  return out;
}

function isFailedPreconditionError(e: unknown): boolean {
  const code = (e as { code?: unknown }).code;
  if (code === 9 || code === 'failed-precondition' || code === 'FAILED_PRECONDITION') return true;
  const msg = String((e as { message?: unknown })?.message ?? e);
  return msg.includes('FAILED_PRECONDITION');
}

/** 台北時區 ISO 8601（+08:00、秒級）。 */
function taipeiIso(ms: number): string {
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 19) + '+08:00';
}

/** waiting 原因轉文字（P2-6：staff_active→'指派到期'，rep_contact_active／host_active→'賽事結束'）。 */
function describeUntil(reasons: WaitReason[]): string {
  const texts: string[] = [];
  for (const r of reasons) {
    if (r === 'staff_active' && !texts.includes('指派到期')) texts.push('指派到期');
    else if ((r === 'rep_contact_active' || r === 'host_active') && !texts.includes('賽事結束')) texts.push('賽事結束');
    else if (r === 'invite_open' && !texts.includes('邀請到期')) texts.push('邀請到期');
  }
  return texts.join('、');
}

// ── 1. listRemovalTargets ─────────────────────────────────────────────
/**
 * 列出某 uid 的移除目標 cid。
 * 來源：cpMine/{uid}/items（limit PENDING_PAGE+1，超過就 truncated）＋cpHostQuota/{uid}.activeCids。
 * 合併去重；cpMine 超過 PENDING_PAGE 時只回 PENDING_PAGE 筆且 truncated=true（下一輪刪掉的會讓清單前進）。
 */
export async function listRemovalTargets(
  deps: CpDeps, uid: string
): Promise<{ cids: string[]; truncated: boolean }> {
  const itemsSnap = await readQuery(
    deps, null, deps.db.collection(`cpMine/${uid}/items`).limit(PENDING_PAGE + 1)
  );
  const truncated = itemsSnap.size > PENDING_PAGE;
  const cids = new Set<string>();
  for (let i = 0; i < Math.min(itemsSnap.docs.length, PENDING_PAGE); i += 1) {
    cids.add(itemsSnap.docs[i]!.id);
  }
  const quotaSnap = await readDoc(deps, null, deps.db.doc(`cpHostQuota/${uid}`));
  if (quotaSnap.exists) {
    const raw = quotaSnap.get('activeCids');
    if (Array.isArray(raw)) {
      for (const c of raw) if (typeof c === 'string') cids.add(c);
    }
  }
  return { cids: [...cids], truncated };
}

// ── 1b. purgeCheers（支持紀錄去識別）─────────────────────────────────
/** 支持紀錄（站長 12-10、顧問 §3.1588 第 9 點）：刪掉這個 uid 在各賽事的 cheerers；計數是匿名合計，不扣回。冪等。 */
export async function purgeCheers(deps: CpDeps, uid: string, opts: { dryRun: boolean }): Promise<number> {
  const PAGE = 200;
  const MAX_PAGES = 25;
  let total = 0;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const q = deps.db.collectionGroup('cheerers').where('u', '==', uid).limit(PAGE);
    const snap = await readQuery(deps, null, q);
    const docs = snap.docs.filter(d => d.ref.parent.id === 'cheerers' && d.get('u') === uid);
    if (opts.dryRun) return docs.length;
    if (docs.length === 0) break;
    const batch = deps.db.batch();
    for (const d of docs) batch.delete(d.ref);
    await batch.commit();
    total += docs.length;
    if (docs.length < PAGE) break;
  }
  return total;
}

// ── 2. acquireLease ──────────────────────────────────────────────────
/**
 * 交易取得工作租約。
 * （Opus 審 P2-1）產生隨機 holder，交易寫 leaseUntil＋leaseHolder；已被持有就回 null。
 * 續約／釋放時用 leaseHolder 確認是自己的租約才動。
 */
export async function acquireLease(deps: CpDeps, jobId: string, nowMs: number): Promise<string | null> {
  const holder = newPseudonym();
  return deps.db.runTransaction(async tx => {
    const ref = deps.db.doc(`cpRemovalJobs/${jobId}`);
    const snap = await readDoc(deps, tx, ref);
    // 工作文件不存在：同樣回 null，呼叫端會當成 busy 重試；平台重試有事件年齡上限。目前沒有任何路徑會刪掉工作文件（§3.1862）。
    if (!snap.exists) return null;
    const lease = snap.get('leaseUntil');
    if (lease && typeof (lease as { toMillis?: unknown }).toMillis === 'function') {
      // 租約被佔：回 null，呼叫端當成 busy 重試；平台重試有事件年齡上限（§3.1862）。
      if ((lease as { toMillis: () => number }).toMillis() > nowMs) return null;
    }
    tx.update(ref, {
      leaseUntil: Timestamp.fromMillis(nowMs + LEASE_MS),
      leaseHolder: holder
    });
    return holder;
  });
}

/** （Opus 審 P2-1）交易續約；leaseHolder 不是自己就回 false。 */
async function renewLease(deps: CpDeps, jobId: string, holder: string, nowMs: number): Promise<boolean> {
  return deps.db.runTransaction(async tx => {
    const ref = deps.db.doc(`cpRemovalJobs/${jobId}`);
    const snap = await readDoc(deps, tx, ref);
    if (!snap.exists) return false;
    if (snap.get('leaseHolder') !== holder) return false;
    tx.update(ref, { leaseUntil: Timestamp.fromMillis(nowMs + LEASE_MS) });
    return true;
  });
}

/** （Opus 審 P2-1）交易釋放租約；leaseHolder 不是自己就不動。 */
async function releaseLease(deps: CpDeps, jobId: string, holder: string): Promise<void> {
  await deps.db.runTransaction(async tx => {
    const ref = deps.db.doc(`cpRemovalJobs/${jobId}`);
    const snap = await readDoc(deps, tx, ref);
    if (!snap.exists) return;
    if (snap.get('leaseHolder') !== holder) return;
    tx.update(ref, { leaseUntil: null, leaseHolder: FieldValue.delete() });
  });
}

/**
 * （Opus 審 P2-1）交易「沒有才寫」pseudo.{cid}／ccKey.{cid}；已有就沿用。
 * 回傳兩個值；工作文件不存在回 null。
 */
async function ensurePseudoAndCcKey(
  deps: CpDeps, jobId: string, cid: string
): Promise<{ pseudo: string; ccKey: string } | null> {
  return deps.db.runTransaction(async tx => {
    const ref = deps.db.doc(`cpRemovalJobs/${jobId}`);
    const snap = await readDoc(deps, tx, ref);
    if (!snap.exists) return null;
    const pseudoNow = snap.get(`pseudo.${cid}`);
    const ccKeyNow = snap.get(`ccKey.${cid}`);
    let pseudo = typeof pseudoNow === 'string' && pseudoNow ? pseudoNow : '';
    let ccKey = typeof ccKeyNow === 'string' && ccKeyNow ? ccKeyNow : '';
    const updates: Record<string, unknown> = {};
    if (!pseudo) {
      pseudo = newPseudonym();
      updates[`pseudo.${cid}`] = pseudo;
    }
    if (!ccKey) {
      ccKey = newContactKey();
      updates[`ccKey.${cid}`] = ccKey;
    }
    if (Object.keys(updates).length > 0) tx.update(ref, updates);
    return { pseudo, ccKey };
  });
}

/**
 * （Opus 審 P2-1／P2-3）交易內套用單場結果：讀取工作文件最新 pending／waiting／counts → 套用差異 → 寫回。
 * - res.waiting 非空：cid 從 pending 移除、記 waiting.{cid}；保留 pseudo／ccKey。
 * - res.waiting 空且 res.more：cid 移到 pending 尾端；保留 pseudo／ccKey。
 * - 都空：cid 完成 → 從 pending 移除、刪 waiting／pseudo／ccKey。
 * - counts 以交易內讀到的最新值為基礎累加（不依賴記憶體快照）。
 * - 清掉 failed.{cid}。
 */
async function applyCompResult(
  deps: CpDeps, jobId: string, cid: string, res: CompResult
): Promise<void> {
  await deps.db.runTransaction(async tx => {
    const ref = deps.db.doc(`cpRemovalJobs/${jobId}`);
    const snap = await readDoc(deps, tx, ref);
    if (!snap.exists) return;
    const data = snap.data() as Record<string, unknown>;
    const pendingNow = parsePending(data.pending);
    const updates: Record<string, unknown> = {};

    if (res.waiting.length > 0) {
      updates.pending = pendingNow.filter(c => c !== cid);
      updates[`waiting.${cid}`] = res.waiting;
    } else if (res.more) {
      // 查滿還有剩：在同一個交易內把 cid 移到 pending 尾端（交易內讀到的是最新陣列，重組後整份寫回仍是原子）。
      // 取代先前「交易內移除、交易外 arrayUnion 加回」：兩步之間逾時會讓 cid 消失、工作被誤判完成（Opus 複審 P2-A）。
      updates.pending = [...pendingNow.filter(c => c !== cid), cid];
      updates[`waiting.${cid}`] = FieldValue.delete();
    } else {
      updates.pending = pendingNow.filter(c => c !== cid);
      updates[`waiting.${cid}`] = FieldValue.delete();
      updates[`pseudo.${cid}`] = FieldValue.delete();
      updates[`ccKey.${cid}`] = FieldValue.delete();
    }

    const newCounts = accumulateCounts(snap.get('counts'), res.counts);
    updates.counts = newCounts;
    updates[`failed.${cid}`] = FieldValue.delete();
    updates.lastRunAt = FieldValue.serverTimestamp();
    tx.update(ref, updates);
  });
}

/**
 * （Opus 審 P2-2）交易內登記一場失敗：failed.{cid} = { reason, attempts: 原值+1 }。
 * attempts < 3 → 移到 pending 尾端；≥ 3 → 從 pending 移除、留在 failed（不重試）。
 */
async function applyCompFailure(
  deps: CpDeps, jobId: string, cid: string, reason: string
): Promise<void> {
  const ref = deps.db.doc(`cpRemovalJobs/${jobId}`);
  await deps.db.runTransaction(async tx => {
    const snap = await readDoc(deps, tx, ref);
    if (!snap.exists) return;
    const data = snap.data() as Record<string, unknown>;
    const pendingNow = parsePending(data.pending);
    const failedNow = snap.get(`failed.${cid}`) as { attempts?: unknown } | undefined;
    const curAttempts = failedNow && typeof failedNow === 'object'
      && typeof (failedNow as { attempts?: unknown }).attempts === 'number'
      ? (failedNow as { attempts: number }).attempts
      : 0;
    const nextAttempts = curAttempts + 1;
    const updates: Record<string, unknown> = {
      [`failed.${cid}`]: { reason, attempts: nextAttempts },
      lastError: reason,
      lastRunAt: FieldValue.serverTimestamp()
    };
    const filtered = pendingNow.filter(c => c !== cid);
    // 未達上限：同一個交易內移到尾端（Opus 複審 P2-A，不再交易外 arrayUnion）；達上限：移出 pending、留在 failed。
    updates.pending = nextAttempts < FAILED_MAX_ATTEMPTS ? [...filtered, cid] : filtered;
    tx.update(ref, updates);
  });
}

/**
 * （Opus 審 P2-1／P2-2／P2-3）結束時依最新工作文件狀態判斷：
 * - pending 與 waiting 都空：failed 也空 → done（刪 uid／pseudo／ccKey）；failed 不空 → status 'error'（保留 uid，回傳 partial）。
 * - pending 空、waiting 非空 → status 'waiting'。
 * - pending 非空 → status 'queued'。
 * 只有 leaseHolder 仍是自己才釋放租約。
 */
async function finalizeJob(
  deps: CpDeps, jobId: string, holder: string, processed: number, fanFailed: boolean
): Promise<{ status: 'done' | 'partial' | 'waiting'; processed: number; waiting: Array<{ cid: string; reason: WaitReason }> }> {
  let result: { status: 'done' | 'partial' | 'waiting'; processed: number; waiting: Array<{ cid: string; reason: WaitReason }> } =
    { status: 'partial', processed, waiting: [] };
  try {
    await deps.db.runTransaction(async tx => {
      const ref = deps.db.doc(`cpRemovalJobs/${jobId}`);
      const snap = await readDoc(deps, tx, ref);
      if (!snap.exists) return;
      const data = snap.data() as Record<string, unknown>;
      if (snap.get('leaseHolder') !== holder) {
        result = { status: 'partial', processed, waiting: [] };
        return;
      }
      const pendingNow = parsePending(data.pending);
      const waitingNow = parseWaitingMap(data.waiting);
      const failedRaw = data.failed;
      const failedKeys: string[] = failedRaw && typeof failedRaw === 'object' && !Array.isArray(failedRaw)
        ? Object.keys(failedRaw as Record<string, unknown>)
        : [];
      const waitList = waitingListOf(waitingNow);

      if (fanFailed) {
        tx.update(ref, {
          status: 'queued',
          leaseUntil: null,
          leaseHolder: FieldValue.delete(),
          lastError: 'FAN_PURGE_FAILED',
          lastRunAt: FieldValue.serverTimestamp()
        });
        result = { status: 'partial', processed, waiting: waitList };
      } else if (pendingNow.length === 0 && Object.keys(waitingNow).length === 0) {
        if (failedKeys.length === 0) {
          tx.update(ref, {
            status: 'done',
            expireAt: Timestamp.fromMillis(deps.now().getTime() + REMOVAL_JOB_KEEP_MS),
            uid: FieldValue.delete(),
            pseudo: FieldValue.delete(),
            ccKey: FieldValue.delete(),
            doneAt: FieldValue.serverTimestamp(),
            leaseUntil: null,
            leaseHolder: FieldValue.delete(),
            lastRunAt: FieldValue.serverTimestamp(),
            lastError: null
          });
          result = { status: 'done', processed, waiting: [] };
        } else {
          // 有 failed：交管理員；保留 uid
          tx.update(ref, {
            status: 'error',
            leaseUntil: null,
            leaseHolder: FieldValue.delete(),
            lastRunAt: FieldValue.serverTimestamp()
          });
          result = { status: 'partial', processed, waiting: waitList };
        }
      } else if (pendingNow.length === 0) {
        tx.update(ref, {
          status: 'waiting',
          leaseUntil: null,
          leaseHolder: FieldValue.delete(),
          lastRunAt: FieldValue.serverTimestamp()
        });
        result = { status: 'waiting', processed, waiting: waitList };
      } else {
        tx.update(ref, {
          status: 'queued',
          leaseUntil: null,
          leaseHolder: FieldValue.delete(),
          lastRunAt: FieldValue.serverTimestamp()
        });
        result = { status: 'partial', processed, waiting: waitList };
      }
    });
  } catch {
    // 交易失敗：不往外丟，租約之後會自然過期；回目前進度
  }
  return result;
}

// ── 3. runRemovalJob ─────────────────────────────────────────────────
/**
 * 續跑一份工作。
 * - 先取得租約；開頭讀取與結尾寫入都包 try（Opus 審 P3-3）。
 * - 先處理 pending，再處理 waiting 中尚未在 pending 的 cid。
 * - 每場前先交易續約；leaseHolder 不是自己就停止（回目前進度 partial）。
 * - 每場先 ensurePseudoAndCcKey（交易內「沒有才寫」），再 processCompetition → pseudonymizeAudits。
 * - 每場結果在交易內套用（applyCompResult）；丟錯登記 failed 並繼續下一場（P2-2）。
 * - 達 maxComps 或 budgetMs 就停。
 */
export async function runRemovalJob(
  deps: CpDeps, jobId: string, opts: { maxComps: number; budgetMs: number }
): Promise<{ status: 'done' | 'partial' | 'waiting'; processed: number; waiting: Array<{ cid: string; reason: WaitReason }>; busy?: true }> {
  const jobRef = deps.db.doc(`cpRemovalJobs/${jobId}`);
  const startMs = deps.now().getTime();

  // busy：只在取不到租約（別人正在跑，或取租約失敗）時設，讓自動續跑分辨「沒跑」和「跑了沒完」（顧問 §3.1854 P1）。
  // Callable 回傳前會拿掉這個欄位，對外形狀不變；cpDaily 只用 processed。
  let holder: string | null;
  try {
    holder = await acquireLease(deps, jobId, deps.now().getTime());
  } catch {
    return { status: 'partial', processed: 0, waiting: [], busy: true };
  }
  if (!holder) return { status: 'partial', processed: 0, waiting: [], busy: true };

  let processed = 0;
  let fanFailed = false;

  try {
    const startSnap = await readDoc(deps, null, jobRef);
    if (!startSnap.exists) {
      await releaseLease(deps, jobId, holder).catch(() => undefined);
      return { status: 'partial', processed: 0, waiting: [] };
    }
    const startData = startSnap.data() as Record<string, unknown>;
    const uid = typeof startData.uid === 'string' ? startData.uid : '';
    if (!uid) {
      await releaseLease(deps, jobId, holder).catch(() => undefined);
      return { status: 'partial', processed: 0, waiting: [] };
    }

    // 支持紀錄與賽事無關，每次續跑都先清一次（冪等；失敗不擋各場移除）
    try {
      await purgeCheers(deps, uid, { dryRun: false });
    } catch { /* 盡力而為，下一輪排程會再清 */ }

    // 觀眾直播同樣每次續跑都清。暱稱是公開的，清不掉就不能把工作標成完成或只剩等待（finalizeJob 留在 queued 再跑）
    try {
      await purgeFanLive(deps, uid, { dryRun: false, keepBlocked: startData.reasonCode !== 'account_deleted' });
    } catch {
      fanFailed = true;
    }

    const startPending = parsePending(startData.pending);
    const startWaiting = parseWaitingMap(startData.waiting);

    const order: string[] = [...startPending];
    for (const c of Object.keys(startWaiting)) {
      if (!startPending.includes(c)) order.push(c);
    }

    for (const cid of order) {
      if (processed >= opts.maxComps) break;
      if (deps.now().getTime() - startMs >= opts.budgetMs) break;

      // （Opus 審 P2-1）每場前交易續約，leaseHolder 不是自己就停
      let renewed: boolean;
      try {
        renewed = await renewLease(deps, jobId, holder, deps.now().getTime());
      } catch {
        renewed = false;
      }
      if (!renewed) break;

      try {
        if (cid === GLOBAL_KEY) {
          // 刪除帳號的全站收尾（W9）：不是賽事，不寫 pseudo／ccKey；結果照單場套用（more → 尾端續跑）
          const g = await purgeGlobals(deps, jobId, uid, { deadlineMs: startMs + opts.budgetMs });
          await applyCompResult(deps, jobId, cid, {
            cid, skipped: false, roles: [], phase: 'ended', counts: emptyCompCounts(), waiting: [], more: g.more
          });
          processed += 1;
          continue;
        }
        const ctx = await ensurePseudoAndCcKey(deps, jobId, cid);
        if (!ctx) throw pre('JOB_GONE');
        const res: CompResult = await processCompetition(deps, uid, cid, {
          pseudo: ctx.pseudo, ccKey: ctx.ccKey, dryRun: false
        });
        const t2 = await pseudonymizeAudits(deps, cid, actorHash(cid, uid), ctx.pseudo, { dryRun: false });
        // 仍有開放未到期的邀請：這場進入等待，到期後排程再處理（Opus 複審 P2-D）
        const merged: CompResult = t2.inviteOpenRemaining > 0 && !res.waiting.includes('invite_open')
          ? { ...res, waiting: [...res.waiting, 'invite_open'] }
          : res;
        await applyCompResult(deps, jobId, cid, merged);
        processed += 1;
      } catch (e) {
        // （Opus 審 P2-2）一場失敗不卡整份：登記 failed、繼續下一場
        const reason = e instanceof CpError ? e.reason : 'INTERNAL';
        try {
          await applyCompFailure(deps, jobId, cid, reason);
        } catch { /* 盡力而為 */ }
        processed += 1;
      }
    }
  } catch {
    // （Opus 審 P3-3）任何未預期錯誤都回目前進度、不往外丟
    try {
      await releaseLease(deps, jobId, holder);
    } catch { /* 盡力而為 */ }
    return { status: 'partial', processed, waiting: [] };
  }

  return finalizeJob(deps, jobId, holder, processed, fanFailed);
}

// ── 4. requestMyDataRemoval ─────────────────────────────────────────
/** 本人移除。只有 confirm=='REMOVE'；60 秒內重按回 REMOVAL_RATE_LIMITED。 */
export async function requestMyDataRemoval(
  deps: CpDeps, caller: Caller, input: Record<string, unknown>
): Promise<{ status: 'done' | 'partial' | 'waiting'; processed: number; waiting: Array<{ cid: string; reason: WaitReason }> }> {
  onlyKeys(input, ['action', 'confirm']);
  if (input.confirm !== 'REMOVE') throw bad('CONFIRM_REQUIRED');

  const uid = caller.uid;
  const jobId = removalJobId(uid);
  const jobRef = deps.db.doc(`cpRemovalJobs/${jobId}`);
  const nowMs = deps.now().getTime();

  const snap = await readDoc(deps, null, jobRef);
  if (snap.exists) {
    const requestedAt = snap.get('requestedAt');
    if (requestedAt && typeof (requestedAt as { toMillis?: unknown }).toMillis === 'function') {
      if (nowMs - (requestedAt as { toMillis: () => number }).toMillis() < REMOVAL_RATE_MS) {
        throw new CpError('resource-exhausted', 'REMOVAL_RATE_LIMITED');
      }
    }
  }

  const targets = await listRemovalTargets(deps, uid);

  if (snap.exists) {
    // （Opus 審 P2-1）對既有工作只用 arrayUnion 加 pending，不整份覆寫 pending／waiting
    const updates: Record<string, unknown> = {
      kind: 'self',
      uid,
      status: 'queued',
      // 轉回 queued 要清掉到期時間，避免 TTL 刪掉進行中的工作（W9）
      expireAt: FieldValue.delete(),
      requestedAt: FieldValue.serverTimestamp()
    };
    if (targets.cids.length > 0) {
      updates.pending = FieldValue.arrayUnion(...targets.cids);
    }
    await jobRef.update(updates);
  } else {
    // 整份覆寫（不 merge）：就算並行間有人寫了 expireAt 也會一併清掉（W9）
    await jobRef.set({
      kind: 'self',
      uid,
      status: 'queued',
      pending: [...targets.cids],
      waiting: {},
      pseudo: {},
      ccKey: {},
      failed: {},
      leaseUntil: null,
      attempts: 0,
      lastError: null,
      requestedAt: FieldValue.serverTimestamp(),
      counts: emptyCompCounts()
    });
  }

  return withoutBusy(await runRemovalJob(deps, jobId, { maxComps: CALLABLE_MAX_COMPS, budgetMs: CALLABLE_BUDGET_MS }));
}

/** Callable 對外回傳不帶 busy（內部欄位，給自動續跑用），形狀與改前相同。 */
function withoutBusy<T extends { busy?: true }>(r: T): Omit<T, 'busy'> {
  const { busy: _busy, ...rest } = r;
  return rest;
}

// ── 5. removeProxyPlayerData ────────────────────────────────────────
/** 代表／主辦／管理員對「代填球員」去識別。冪等：已去識別過就回成功、不重寫。 */
export async function removeProxyPlayerData(
  deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>
): Promise<{ cid: string; plId: string; deidentified: true }> {
  onlyKeys(input, ['action', 'cid', 'plId', 'confirm']);
  if (input.confirm !== 'REMOVE') throw bad('CONFIRM_REQUIRED');
  const cid = requireId(input.cid, CID_RE, 'cid');
  const plId = requireId(input.plId, PLID_RE, 'plId');

  return deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);

    const rpRef = deps.db.doc(`competitions/${cid}/rosterPrivate/${plId}`);
    const rpSnap = await readDoc(deps, tx, rpRef);
    if (!rpSnap.exists) throw notFound('PLAYER_NOT_FOUND');
    if (rpSnap.get('source') !== 'rep') throw pre('NOT_PROXY_PLAYER');

    // 權限：管理員、球員所屬球隊的目前代表（rosterPrivate.teamId，同 entry.ts leaveRoster）、主辦或共同主辦。
    // 取代先前檢查主辦俱樂部代表（hostTeamId）：那等於只有主辦能用，球隊代表反而被拒（Opus 審 P2-5／複審 P2-C）。
    let allowed = isAdmin(caller);
    const teamId = rpSnap.get('teamId');
    if (!allowed && typeof teamId === 'string' && teamId) {
      allowed = (await isClubRep(deps, tx, teamId, caller.uid)).ok;
    }
    if (!allowed) {
      const hostOk = await isHostOrCo(deps, tx, cid, comp, caller);
      if (!hostOk) throw deny('NOT_ROSTER_OWNER');
    }

    const rosterRef = deps.db.doc(`competitions/${cid}/roster/${plId}`);
    const rosterSnap = await readDoc(deps, tx, rosterRef);
    const dvId = rpSnap.get('dvId');
    const curRealName = rpSnap.get('realName');
    const curDisplayName = rosterSnap.exists ? rosterSnap.get('displayName') : null;
    // 備註（代表寫、本人可見）也屬個資，去識別時一併清掉（顧問 §3.1282 條件 2）；已去識別但後來又被寫了備註的列，要再清一次
    const curNote = rpSnap.get('note');
    const alreadyDeid = curRealName === null && curDisplayName === ANON_PLAYER && (curNote === undefined || curNote === null);

    if (alreadyDeid) return { cid, plId, deidentified: true };

    // 讀 stats（dv 檔案）→ 找 m.*.{plId}.n 存在者
    let statsSnap: Awaited<ReturnType<typeof readDoc>> | null = null;
    let statsHits: string[] = [];
    if (rosterSnap.exists && typeof dvId === 'string' && dvId) {
      statsSnap = await readDoc(deps, tx, deps.db.doc(`competitions/${cid}/stats/${dvId}`));
      if (statsSnap.exists) {
        const m = statsSnap.get('m');
        if (m && typeof m === 'object' && !Array.isArray(m)) {
          for (const mtId of Object.keys(m as Record<string, unknown>)) {
            const row = (m as Record<string, unknown>)[mtId];
            if (row && typeof row === 'object' && !Array.isArray(row)) {
              const line = (row as Record<string, unknown>)[plId];
              if (line && typeof line === 'object' && 'n' in (line as Record<string, unknown>)) {
                statsHits.push(mtId);
              }
            }
          }
        }
      }
    }

    // 寫入（去識別：公開名、賽事職務 cpRoles、俱樂部職位 clubRole 都清）
    if (rosterSnap.exists) {
      tx.update(rosterRef, { displayName: ANON_PLAYER, cpRoles: FieldValue.delete(), clubRole: FieldValue.delete() });
    }
    tx.update(rpRef, {
      realName: null,
      addedByUid: null,
      note: null,
      ageAtBasis: null,
      ageChangedAt: null,
      removedAt: FieldValue.serverTimestamp()
    });
    if (statsSnap && statsSnap.exists && statsHits.length > 0) {
      const args: unknown[] = [];
      for (const mtId of statsHits) {
        args.push(new FieldPath('m', mtId, plId, 'n'));
        args.push(ANON_PLAYER);
      }
      const statsRef = deps.db.doc(`competitions/${cid}/stats/${dvId}`);
      const fn = tx.update.bind(tx) as (r: unknown, ...rest: unknown[]) => unknown;
      fn(statsRef, ...args);
    }
    writeAudit(deps, tx, cid, caller, 'removeProxyPlayerData', { plId });

    return { cid, plId, deidentified: true };
  });
}

// ── 6. adminRemoveUserData + buildDryRunSummary ─────────────────────

interface SummaryComp {
  cid: string;
  name: string;
  roles: MineRole[];
  phase: 'roster_open' | 'started' | 'ended';
  now: {
    rosterDelete: number; rosterDeidentify: number; statsNameReplace: number;
    entryRegistrantClear: number; entryContactClear: number; addedByClear: number;
    staffNameClear: number; staffDelete: number; controlDelete: number;
    hostDisplayReset: number; publicByClear: number;
    auditPseudonymize: number; scorerAuditRekey: number; invitePseudonymize: number;
    cpMineDelete: number;
  };
  later: { reasons: WaitReason[]; until: string } | null;
}

interface SummaryCollection { path: string; op: string; count: number }

interface DryRunSummary {
  competitions: SummaryComp[];
  collections: SummaryCollection[];
  totals: { competitions: number; writesNow: number; writesLater: number };
  irreversible: string[];
  notTouched: string[];
  estimatedReads: number;
  warnings: string[];
  /** （Opus 審 P2-6）digest 計算要包含 reasonCode。 */
  reasonCode: string;
}

/**
 * 管理員 dryRun 摘要。逐場跑 processCompetition / pseudonymizeAudits 的 dryRun（只讀不寫），
 * 依計數推估寫入量。摘要內容不含 uid 原文；查詢失敗記 warning 並續下一場。
 * 回傳物件不含 generatedAt／confirmToken／expiresAt，供 dryRunDigest 使用。
 *
 * （Opus 審 P3-4）加時間預算 40 秒（deps.now()）；用完就停、warnings 加 SUMMARY_TRUNCATED。
 * （Opus 審 P2-6）now 列出 counts 全部鍵＋auditPseudonymize／scorerAuditRekey／invitePseudonymize；
 *                later 給 { reasons, until }；collections 補 invites 與（account_deleted 時）cpHostQuota。
 */
export async function buildDryRunSummary(
  deps: CpDeps, uid: string, reasonCode: string
): Promise<DryRunSummary> {
  const readsStart = deps.meter?.reads ?? 0;
  const wallStart = deps.now().getTime();
  const deadline = wallStart + SUMMARY_BUDGET_MS;
  const targets = await listRemovalTargets(deps, uid);
  const competitions: SummaryComp[] = [];
  const warnings: string[] = [];
  const collMap = new Map<string, number>();

  const addColl = (path: string, op: string, count: number) => {
    if (count <= 0) return;
    const k = `${path}|${op}`;
    collMap.set(k, (collMap.get(k) ?? 0) + count);
  };

  // 支持紀錄（只算一頁，最多 200）
  try {
    addColl('competitions/*/cheerers', 'delete', await purgeCheers(deps, uid, { dryRun: true }));
  } catch { warnings.push('CHEERS_COUNT_FAILED'); }
  // 觀眾直播歸屬（只算一頁，最多 200）
  try {
    addColl('competitions/*/matches/*/fanOwners', 'delete', await purgeFanLive(deps, uid, { dryRun: true }));
  } catch { warnings.push('FAN_LIVE_COUNT_FAILED'); }

  for (const cid of targets.cids) {
    if (deps.now().getTime() >= deadline) {
      warnings.push('SUMMARY_TRUNCATED');
      break;
    }
    try {
      const res = await processCompetition(deps, uid, cid, { pseudo: 'dryrun', ccKey: 'dryrun', dryRun: true });
      const auditRes = await pseudonymizeAudits(deps, cid, actorHash(cid, uid), 'dryrun', { dryRun: true });

      const compSnap = await readDoc(deps, null, deps.db.doc(`competitions/${cid}`));
      const rawName = compSnap.exists ? compSnap.get('name') : null;
      const name = typeof rawName === 'string' ? [...rawName].slice(0, 30).join('') : '';

      const now = {
        rosterDelete: res.counts.rosterDelete,
        rosterDeidentify: res.counts.rosterDeidentify,
        statsNameReplace: res.counts.statsNameReplace,
        entryRegistrantClear: res.counts.entryRegistrantClear,
        entryContactClear: res.counts.entryContactClear,
        addedByClear: res.counts.addedByClear,
        staffNameClear: res.counts.staffNameClear,
        staffDelete: res.counts.staffDelete,
        controlDelete: res.counts.controlDelete,
        hostDisplayReset: res.counts.hostDisplayReset,
        publicByClear: res.counts.publicByClear,
        auditPseudonymize: auditRes.auditPseudonymize,
        scorerAuditRekey: auditRes.scorerAuditRekey,
        invitePseudonymize: auditRes.invitePseudonymize,
        cpMineDelete: res.counts.cpMineDelete
      };

      // 執行時有開放未到期的邀請會讓這場進入等待（invite_open），摘要也要列出，站長才不會以為能當場處理完（Opus 確認審 P3-1）
      const waiting: WaitReason[] = auditRes.inviteOpenRemaining > 0 && !res.waiting.includes('invite_open')
        ? [...res.waiting, 'invite_open']
        : res.waiting;
      if (waiting.length > 0) {
        competitions.push({
          cid, name, roles: res.roles, phase: res.phase, now,
          later: { reasons: waiting, until: describeUntil(waiting) }
        });
      } else {
        competitions.push({ cid, name, roles: res.roles, phase: res.phase, now, later: null });
      }

      const c = res.counts;
      if (c.rosterDelete > 0) {
        addColl('competitions/{cid}/roster', 'delete', c.rosterDelete);
        addColl('competitions/{cid}/rosterPrivate', 'delete', c.rosterDelete);
      }
      if (c.rosterDeidentify > 0) {
        addColl('competitions/{cid}/roster', 'update', c.rosterDeidentify);
        addColl('competitions/{cid}/rosterPrivate', 'update', c.rosterDeidentify);
      }
      if (c.addedByClear > 0) addColl('competitions/{cid}/rosterPrivate', 'update', c.addedByClear);
      if (c.statsNameReplace > 0) addColl('competitions/{cid}/stats', 'update', c.statsNameReplace);
      if (c.entryRegistrantClear > 0) addColl('competitions/{cid}/entryPrivate', 'update', c.entryRegistrantClear);
      if (c.entryContactClear > 0) addColl('competitions/{cid}/entryPrivate', 'update', c.entryContactClear);
      if (c.staffNameClear > 0) addColl('competitions/{cid}/staff', 'update', c.staffNameClear);
      if (c.staffDelete > 0) addColl('competitions/{cid}/staff', 'delete', c.staffDelete);
      if (c.controlDelete > 0) addColl('competitions/{cid}/matches/{mtId}/control', 'delete', c.controlDelete);
      if (c.hostDisplayReset > 0 || c.publicByClear > 0) addColl('competitions/{cid}', 'update', 1);
      if (c.cpMineDelete > 0) addColl('cpMine/{uid}/items', 'delete', c.cpMineDelete);
      if (auditRes.auditPseudonymize > 0) addColl('competitions/{cid}/audits', 'update', auditRes.auditPseudonymize);
      if (auditRes.scorerAuditRekey > 0) addColl('competitions/{cid}/audits', 'create+delete', auditRes.scorerAuditRekey);
      if (auditRes.invitePseudonymize > 0) addColl('competitions/{cid}/invites', 'update', auditRes.invitePseudonymize);
    } catch (e) {
      if (isFailedPreconditionError(e)) warnings.push(`INDEX_MISSING:${cid}`);
      else warnings.push(`QUERY_FAILED:${cid}`);
      continue;
    }
  }

  if (targets.truncated) warnings.push('PENDING_TRUNCATED');

  // （Opus 審 P2-6）account_deleted 另刪 cpHostQuota/{uid}——不綁迴圈，全域一筆
  if (reasonCode === 'account_deleted') addColl('cpHostQuota/{uid}', 'delete', 1);

  // 刪除帳號的全站收尾（W9）：只在 account_deleted 列；cpWithdrawJobs 是全掃，只列「掃描處理」不列筆數
  if (reasonCode === 'account_deleted') {
    try {
      if ((await readDoc(deps, null, deps.db.doc(`cpConfig/launch/testers/${uid}`))).exists) {
        addColl('cpConfig/launch/testers/{uid}', 'delete', 1);
      }
      if ((await readDoc(deps, null, deps.db.doc(`cpLineThrottle/u_${actorHash('line', uid)}`))).exists) {
        addColl('cpLineThrottle/u_{hash}', 'delete', 1);
      }
      addColl('cpDeleteCleanup', 'update', await readCount(deps, null,
        deps.db.collection('cpDeleteCleanup').where('uids', 'array-contains', uid).count()));
    } catch { warnings.push('GLOBAL_COUNT_FAILED'); }
    try {
      addColl('competitions/*/reports', 'update', await readCount(deps, null,
        deps.db.collectionGroup('reports').where('reporterUid', '==', uid).count()));
    } catch (e) {
      warnings.push(isFailedPreconditionError(e) ? 'INDEX_MISSING:reports' : 'QUERY_FAILED:reports');
    }
  }

  const collections: SummaryCollection[] = [];
  for (const [k, count] of collMap) {
    const sep = k.lastIndexOf('|');
    collections.push({ path: k.slice(0, sep), op: k.slice(sep + 1), count });
  }
  if (reasonCode === 'account_deleted') collections.push({ path: 'cpWithdrawJobs', op: 'scan', count: 0 });

  let writesNow = 0;
  for (const c of competitions) {
    for (const v of Object.values(c.now)) writesNow += v;
  }
  let writesLater = 0;
  for (const c of competitions) if (c.later) writesLater += 1;

  return {
    competitions,
    collections,
    totals: { competitions: competitions.length, writesNow, writesLater },
    // 站長看得懂的說法（顧問 §3.817：取代「稽核雜湊改假名」「邀請建立者雜湊改假名」等工程用語）
    irreversible: ['真名', '報隊聯絡資料', '記分員顯示名', '操作紀錄上的代碼換成無法對回本人的假名', '邀請紀錄上的發出人代碼換成無法對回本人的假名'],
    notTouched: ['比賽紀錄（timeline）', '檢舉紀錄（依 180 天規則另行處理）', '主站會員資料'],
    estimatedReads: (deps.meter?.reads ?? 0) - readsStart,
    warnings,
    reasonCode
  };
}

/**
 * 管理員排入（人工執行與刪帳號自動觸發共用，顧問 §3.1840）：交易內寫入，不在這裡讀。
 * - 作廢手上的確認碼（dryRun 刪除）、kind admin、寫 uid／reasonCode／adminActor、status queued、清 expireAt、requestedAt 伺服器時間。
 * - reasonCode 只升不降（第 2 題 (a)）：工作已是 account_deleted 且還沒 done 時，人工選 subject_request 仍維持 account_deleted
 *   （範圍涵蓋本人申請；否則主庫會判成不是本件、一路等到逾時）。done 之後是新的請求，照選的原因寫。
 * - account_deleted 在 pending 尾端加全站收尾鍵、作廢 globalCursor（W9，顧問 §3.1832）；self／subject_request 照舊只加賽事。
 * - 工作文件不存在就整份建立（比照 requestMyDataRemoval；自動路徑可能沒有試算過）。
 * 回傳實際寫入的 reasonCode。
 */
export function queueAccountDeletion(
  tx: Transaction, jobRef: DocumentReference, snap: DocumentSnapshot,
  p: { uid: string; reasonCode: 'account_deleted' | 'subject_request'; adminActor: string; cids: string[] }
): 'account_deleted' | 'subject_request' {
  const reasonCode = p.reasonCode === 'subject_request' && snap.exists
    && snap.get('reasonCode') === 'account_deleted' && snap.get('status') !== 'done'
    ? 'account_deleted' : p.reasonCode;
  const toQueue = reasonCode === 'account_deleted' ? [...p.cids, GLOBAL_KEY] : p.cids;
  if (!snap.exists) {
    tx.set(jobRef, {
      kind: 'admin',
      uid: p.uid,
      reasonCode,
      adminActor: p.adminActor,
      status: 'queued',
      pending: [...new Set(toQueue)],
      waiting: {},
      pseudo: {},
      ccKey: {},
      failed: {},
      leaseUntil: null,
      attempts: 0,
      lastError: null,
      requestedAt: FieldValue.serverTimestamp(),
      counts: emptyCompCounts()
    });
    return reasonCode;
  }
  const updates: Record<string, unknown> = {
    dryRun: FieldValue.delete(),
    kind: 'admin',
    uid: p.uid,
    reasonCode,
    adminActor: p.adminActor,
    status: 'queued',
    // 轉回 queued 要清掉到期時間，避免 TTL 刪掉進行中的工作（W9）
    expireAt: FieldValue.delete(),
    requestedAt: FieldValue.serverTimestamp()
  };
  if (toQueue.length > 0) {
    updates.pending = FieldValue.arrayUnion(...toQueue);
  }
  // 重新執行時全站收尾從頭掃（上次失敗留下的游標作廢）
  if (reasonCode === 'account_deleted') updates.globalCursor = FieldValue.delete();
  tx.update(jobRef, updates);
  return reasonCode;
}

/**
 * 管理員移除。
 * （Opus 審 P2-6／P3-6）
 * dryRun=true：工作文件只寫 dryRun: { token, issuedAtMs, digest, reasonCode }、kind:'admin'；不寫 uid。
 *             工作不存在就建立只含這些欄位與 status:'done'、pending:[] 的文件。
 * dryRun=false：先重算摘要與 digest；transaction 內比對 reasonCode、token、digest、消耗 dryRun、
 *            寫 uid／kind／reasonCode／adminActor／pending（arrayUnion）、status 'queued'。
 *            並行兩次只會有一次成功（另一次 DRY_RUN_REQUIRED）。
 *            truncated 的摘要（warnings 含 SUMMARY_TRUNCATED）不得拿來執行 → SUMMARY_TOO_LARGE。
 */
export async function adminRemoveUserData(
  deps: CpDeps, caller: Caller, input: Record<string, unknown>
): Promise<unknown> {
  onlyKeys(input, ['action', 'uid', 'reasonCode', 'dryRun', 'confirmToken']);
  if (!isAdmin(caller)) throw deny('ADMIN_ONLY');
  const uid = requireId(input.uid, UID_RE, 'uid');
  const reasonCode = requireEnum(input.reasonCode, ['account_deleted', 'subject_request'] as const, 'reasonCode');
  const dryRun = input.dryRun !== false;
  // 站長定案「人工刪除每件由站長本人確認」：試算（dryRun）任何管理員可做；真的執行只認最高管理員（claims role super_admin），
  // 由站長本人在管理頁按執行（顧問 §3.816 ①）。取代先前「任何管理員拿到確認碼都能執行」。
  if (!dryRun && caller.role !== 'super_admin') throw deny('SUPER_ADMIN_ONLY');
  // super_admin 可以不只一位（主站可把別人升為 super_admin），所以真的執行再對站長 uid 白名單（Opus 審 P11 P2）：
  // 白名單放伺服器專用文件 cpOwnerConfig/removal 的 uids（不放 repo 的 .env，避免 uid 進公開 repo）；
  // 文件不存在或不在名單 → 拒絕（fail-closed）。若有人被降級且同時從名單移除，也能擋掉 token 還沒更新的空窗（Opus 審 P12 P3）。
  if (!dryRun) {
    const owners = await readDoc(deps, null, deps.db.doc('cpOwnerConfig/removal'));
    const list = owners.exists ? owners.get('uids') : null;
    if (!Array.isArray(list) || !list.includes(caller.uid)) throw deny('OWNER_ONLY');
  }

  const jobId = removalJobId(uid);
  const jobRef = deps.db.doc(`cpRemovalJobs/${jobId}`);
  const nowMs = deps.now().getTime();

  if (dryRun) {
    const summary = await buildDryRunSummary(deps, uid, reasonCode);
    const digest = dryRunDigest(summary);
    const token = newConfirmToken();

    // 試算建檔／更新也寫到期時間（W9）：只有 status done 的工作才寫，進行中的不碰；交易內判斷，避免和轉回 queued 交錯
    const expireAt = Timestamp.fromMillis(nowMs + REMOVAL_JOB_KEEP_MS);
    await deps.db.runTransaction(async tx => {
      const snap = await readDoc(deps, tx, jobRef);
      if (snap.exists) {
        // 既有工作：只更新 dryRun 與 kind（不寫 uid）
        tx.update(jobRef, {
          kind: 'admin',
          dryRun: { token, issuedAtMs: nowMs, digest, reasonCode },
          ...(snap.get('status') === 'done' ? { expireAt } : {})
        });
      } else {
        // 工作不存在：建立只含 dryRun 相關欄位與 status done、pending [] 的文件
        tx.set(jobRef, {
          kind: 'admin',
          dryRun: { token, issuedAtMs: nowMs, digest, reasonCode },
          status: 'done',
          pending: [],
          expireAt
        });
      }
    });

    return {
      dryRun: true,
      subject: jobId.slice(0, 10),
      generatedAt: taipeiIso(nowMs),
      confirmToken: token,
      expiresAt: taipeiIso(nowMs + DRY_RUN_TTL_MS),
      // 已知限制要讓站長在確認前看到，免得以為已經清乾淨（顧問 §3.816）；不放進 digest（固定文字）
      limitations: [
        '只代填過球員、自己在賽事系統沒有任何紀錄的人，那幾場不會列在這裡，也不會被處理（系統找不到）。',
        '還開放中、未到期的邀請，發出人的代號要等邀請到期後才會換掉。'
      ],
      ...summary
    };
  }

  // dryRun=false
  if (typeof input.confirmToken !== 'string' || !input.confirmToken) {
    throw pre('DRY_RUN_REQUIRED');
  }
  const summary = await buildDryRunSummary(deps, uid, reasonCode);
  if (summary.warnings.includes('SUMMARY_TRUNCATED')) {
    // （Opus 審 P3-4）truncated 摘要不得拿來執行
    throw pre('SUMMARY_TOO_LARGE');
  }
  const digest = dryRunDigest(summary);
  const targets = await listRemovalTargets(deps, uid);
  const adminActor = actorHash('cpAdmin', caller.uid);

  // （Opus 審 P2-6）確認碼在交易內消耗；reasonCode／token／digest 都比對
  const effectiveReason = await deps.db.runTransaction(async tx => {
    const snap = await readDoc(deps, tx, jobRef);
    if (!snap.exists) throw pre('DRY_RUN_REQUIRED');
    const saved = snap.get('dryRun') as
      { token?: unknown; issuedAtMs?: unknown; digest?: unknown; reasonCode?: unknown }
      | null | undefined;
    if (!saved || typeof saved !== 'object') throw pre('DRY_RUN_REQUIRED');
    if (saved.reasonCode !== reasonCode) throw pre('DRY_RUN_STALE');
    const check = checkConfirmToken(saved, input.confirmToken, digest, deps.now().getTime());
    if (check === 'required') throw pre('DRY_RUN_REQUIRED');
    if (check === 'stale') throw pre('DRY_RUN_STALE');

    return queueAccountDeletion(tx, jobRef, snap, { uid, reasonCode, adminActor, cids: targets.cids });
  });

  if (effectiveReason === 'account_deleted') {
    try {
      await deps.db.doc(`cpHostQuota/${uid}`).delete();
    } catch { /* 盡力而為；不影響賽事資料移除 */ }
  }

  // 摘要重算已用掉一部分 Callable 時間（上限 60 秒），處理預算要扣掉（至少給 5 秒，做不完的交排程續跑；Opus 複審 P3-a）
  const usedMs = deps.now().getTime() - nowMs;
  const budgetMs = Math.max(5_000, CALLABLE_BUDGET_MS - usedMs);
  return withoutBusy(await runRemovalJob(deps, jobId, { maxComps: CALLABLE_MAX_COMPS, budgetMs }));
}
