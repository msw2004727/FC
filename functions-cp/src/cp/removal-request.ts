/**
 * 刪帳號時由主庫自動觸發賽事庫移除（W9 追加，設計裁定：顧問 §3.1840；設計頁 auto-trigger-design.md 第 2～4 節）。
 *
 * 主庫執行器在 cp_removal 步驟寫 asia-main `cpRemovalRequests/{reqId}`（排入文件，一件一份），觸發器 cpOnRemovalRequest
 * 呼叫這裡的 handleRemovalRequest：核對格式與來源（含回查主庫申請文件），合格就用和管理員執行相同的
 * queueAccountDeletion 排入 cpRemovalJobs，並當場跑第一輪；跑不完就把排入文件 round 加 1 自我續跑，上限 AUTO_MAX_ROUNDS 輪。
 *
 * 重試原則（補強 2）：格式不合、來源不合、主庫回查不符一律標 rejected 後正常結束，不丟錯；只有讀寫失敗等暫時性錯誤才往外丟讓平台重試。
 * 重試整段冪等：排入文件已是 queued 就不再排入（工作 requestedAt 不變），已是 rejected 就直接結束。
 *
 * log、回傳值不含 uid、案號原文；reqId 只記前 10 碼。
 */
import { createHash } from 'node:crypto';
import { logger } from 'firebase-functions/v2';
import { FieldValue, Timestamp, readDoc, type CpDeps } from './context.js';
import { UID_RE, listRemovalTargets, queueAccountDeletion, runRemovalJob } from './removal-actions.js';
import { CALLABLE_MAX_COMPS, removalJobId } from './removal-plan.js';

/**
 * 自動排入寫進工作文件 adminActor 的系統代號（固定字串，不是雜湊，看得出是自動排入）。
 * 補強 4 查證（主庫端卡）：主庫、FC-B、functions-cp 都沒有任何地方讀 adminActor，非雜湊值不會壞。
 */
export const AUTO_ACTOR_PLACEHOLDER = 'sys:account_deletion';

/**
 * 確認時間有效窗 30 天（補強 1）：與主庫 COMPLETION_DEADLINE_DAYS 一致（functions/account-deletion-state.js；
 * 主庫 cleanup 匯出為 CP_REMOVAL_REQUEST_WINDOW_MS，同值也當排入文件 expireAt）。兩庫不同 codebase 不能共用常數，主庫改期限時這裡要一起改。
 */
export const CONFIRMED_AT_MAX_AGE_MS = 30 * 86400_000;
/** 自我續跑上限（第 1 題 (a)）：含當場第一輪共 12 輪，每輪最多 CALLABLE_MAX_COMPS 場。 */
export const AUTO_MAX_ROUNDS = 12;
/** 每輪處理時間預算（觸發器逾時 120 秒，留一半以上給交易與續跑寫入）。 */
export const AUTO_BUDGET_MS = 40_000;

export const REQUEST_SOURCE = 'main_account_deletion';
/** 排入文件欄位白名單（設計頁第 1 節），建立時必須剛好是這幾個。 */
export const REQUEST_FIELDS = ['caseHash', 'confirmedAt', 'expireAt', 'reasonCode', 'requestedAt', 'source', 'status', 'uid', 'v'] as const;

/** log 出口（測試用 spy 檢查內容不含 uid；firebase-functions 的 logger 匯出不能直接 spy）。 */
export const requestLog = {
  warn: (message: string, ctx: Record<string, unknown>): void => { logger.warn(message, ctx); }
};

const CASE_HASH_RE = /^[0-9a-f]{64}$/;
const JOB_ID_RE = /^u_[0-9a-f]{24}$/;

/** 案號雜湊：sha256("cpreq:v1:" + caseId + ":" + uid)，64 位小寫 hex（兩庫共用演算法）。 */
export function caseHashOf(caseId: string, uid: string): string {
  return createHash('sha256').update(`cpreq:v1:${caseId}:${uid}`).digest('hex');
}

/** 排入文件 id：'ad_' + caseHash 前 32 碼。 */
export function requestIdOf(caseHash: string): string {
  return `ad_${caseHash.slice(0, 32)}`;
}

export type RejectReason =
  | 'fields' | 'version' | 'source' | 'reason_code' | 'status' | 'case_hash' | 'req_id' | 'uid'
  | 'confirmed_at' | 'confirmed_future' | 'confirmed_expired' | 'timestamps'
  | 'main_missing' | 'main_state' | 'main_confirmed' | 'main_hash';

export type RequestOutcome =
  | { outcome: 'ignored' }
  | { outcome: 'rejected'; reason: RejectReason }
  | { outcome: 'ran'; queuedNow: boolean; status: 'done' | 'partial' | 'waiting'; continued: boolean };

interface Valid { uid: string; caseHash: string; confirmedMs: number }

function isTs(v: unknown): v is Timestamp {
  return v instanceof Timestamp;
}

/** 純格式檢查（0 讀）。合格回 Valid，不合格回原因碼。 */
export function checkRequestShape(reqId: string, data: Record<string, unknown>, nowMs: number): Valid | RejectReason {
  const keys = Object.keys(data).sort();
  if (keys.length !== REQUEST_FIELDS.length || keys.some((k, i) => k !== REQUEST_FIELDS[i])) return 'fields';
  if (data.v !== 1) return 'version';
  if (data.source !== REQUEST_SOURCE) return 'source';
  if (data.reasonCode !== 'account_deleted') return 'reason_code';
  if (data.status !== 'requested') return 'status';
  const caseHash = data.caseHash;
  if (typeof caseHash !== 'string' || !CASE_HASH_RE.test(caseHash)) return 'case_hash';
  if (reqId !== requestIdOf(caseHash)) return 'req_id';
  const uid = data.uid;
  if (typeof uid !== 'string' || !UID_RE.test(uid)) return 'uid';
  if (!isTs(data.requestedAt) || !isTs(data.expireAt)) return 'timestamps';
  if (!isTs(data.confirmedAt)) return 'confirmed_at';
  const confirmedMs = data.confirmedAt.toMillis();
  if (confirmedMs > nowMs) return 'confirmed_future';
  if (nowMs - confirmedMs > CONFIRMED_AT_MAX_AGE_MS) return 'confirmed_expired';
  return { uid, caseHash, confirmedMs };
}

/** 回查主庫申請文件 accountDeletionRequests/{uid}（1 讀；讀取失敗往外丟＝暫時性錯誤）。 */
async function checkMainCase(deps: CpDeps, v: Valid): Promise<RejectReason | null> {
  const snap = await readDoc(deps, null, deps.mainDb.doc(`accountDeletionRequests/${v.uid}`));
  if (!snap.exists) return 'main_missing';
  if (snap.get('state') !== 'executing') return 'main_state';
  const started = snap.get('executionStartedAt');
  if (!Number.isSafeInteger(started) || started !== v.confirmedMs) return 'main_confirmed';
  const caseId = snap.get('caseId');
  if (typeof caseId !== 'string' || caseHashOf(caseId, v.uid) !== v.caseHash) return 'main_hash';
  return null;
}

/** 標 rejected（只在仍是 requested 時；同時刪掉 uid）。 */
async function reject(deps: CpDeps, reqId: string, reason: RejectReason): Promise<RequestOutcome> {
  const ref = deps.db.doc(`cpRemovalRequests/${reqId}`);
  await deps.db.runTransaction(async tx => {
    const snap = await readDoc(deps, tx, ref);
    if (!snap.exists || snap.get('status') !== 'requested') return;
    tx.update(ref, { status: 'rejected', reason, uid: FieldValue.delete(), rejectedAt: FieldValue.serverTimestamp() });
  });
  requestLog.warn('cpOnRemovalRequest rejected', { req: reqId.slice(0, 10), reason });
  return { outcome: 'rejected', reason };
}

/** 本件確認後由管理員（人工或自動）以帳號刪除排入的工作：已有就不重寫。 */
function isJobForThisCase(job: Record<string, unknown> | undefined, confirmedMs: number): boolean {
  if (!job || job.kind !== 'admin' || job.reasonCode !== 'account_deleted') return false;
  const at = job.requestedAt;
  return isTs(at) && at.toMillis() > confirmedMs;
}

/** 工作租約被占（別人正在跑）：可重試，觸發器往外丟讓平台重送。 */
export class RemovalJobBusyError extends Error {
  constructor() {
    super('REMOVAL_JOB_BUSY');
    this.name = 'RemovalJobBusyError';
  }
}

/**
 * 跑一輪；還沒完成（工作仍 queued）且 round 未達上限就把 round 加 1，再觸發下一輪。
 * 續跑交易讀排入文件與工作文件各 1；交易失敗往外丟（平台重試，重跑一輪無害：租約擋並行）。
 */
async function runRound(deps: CpDeps, reqId: string, jobId: string): Promise<{ status: 'done' | 'partial' | 'waiting'; continued: boolean }> {
  const res = await runRemovalJob(deps, jobId, { maxComps: CALLABLE_MAX_COMPS, budgetMs: AUTO_BUDGET_MS });
  // 取不到租約＝這輪沒跑：不消耗輪數，丟可重試錯誤讓平台稍後重送同一事件（顧問 §3.1854 P1）
  if (res.busy) throw new RemovalJobBusyError();
  if (res.status !== 'partial') return { status: res.status, continued: false };
  const reqRef = deps.db.doc(`cpRemovalRequests/${reqId}`);
  const jobRef = deps.db.doc(`cpRemovalJobs/${jobId}`);
  const continued = await deps.db.runTransaction(async tx => {
    const req = await readDoc(deps, tx, reqRef);
    const job = await readDoc(deps, tx, jobRef);
    if (!req.exists || req.get('status') !== 'queued') return false;
    const round = req.get('round');
    if (typeof round !== 'number' || !Number.isSafeInteger(round) || round >= AUTO_MAX_ROUNDS) return false;
    if (!job.exists || job.get('status') !== 'queued') return false;
    tx.update(reqRef, { round: round + 1 });
    return true;
  });
  return { status: res.status, continued };
}

/**
 * 觸發器處理函式。只在兩種寫入做事（其餘 0 讀直接回）：
 * - 建立（before 不存在）：核對 → 排入 → 第一輪。
 * - round 增加且 status queued：續跑一輪。
 */
export async function handleRemovalRequest(
  deps: CpDeps, reqId: string, before: Record<string, unknown> | null, after: Record<string, unknown> | null
): Promise<RequestOutcome> {
  if (!after) return { outcome: 'ignored' };

  if (before) {
    // 只認 round 從數字增加：排入那筆 requested→queued（before 沒有 round）不算，否則會和第一輪搶租約空轉（顧問 §3.1854 P1）
    const roundUp = after.status === 'queued' && typeof after.round === 'number'
      && typeof before.round === 'number' && after.round > before.round;
    if (!roundUp) return { outcome: 'ignored' };
    const jobId = after.jobId;
    if (typeof jobId !== 'string' || !JOB_ID_RE.test(jobId)) return { outcome: 'ignored' };
    const r = await runRound(deps, reqId, jobId);
    return { outcome: 'ran', queuedNow: false, ...r };
  }

  const shape = checkRequestShape(reqId, after, deps.now().getTime());
  if (typeof shape === 'string') return reject(deps, reqId, shape);
  const mainBad = await checkMainCase(deps, shape);
  if (mainBad) return reject(deps, reqId, mainBad);

  const { uid, confirmedMs } = shape;
  const jobId = removalJobId(uid);
  const reqRef = deps.db.doc(`cpRemovalRequests/${reqId}`);
  const jobRef = deps.db.doc(`cpRemovalJobs/${jobId}`);
  const targets = await listRemovalTargets(deps, uid);

  const state = await deps.db.runTransaction(async tx => {
    const req = await readDoc(deps, tx, reqRef);
    if (!req.exists) return 'gone' as const;
    const status = req.get('status');
    if (status === 'queued') return 'already' as const;
    if (status !== 'requested') return 'gone' as const;
    const job = await readDoc(deps, tx, jobRef);
    if (!isJobForThisCase(job.exists ? job.data() : undefined, confirmedMs)) {
      queueAccountDeletion(tx, jobRef, job, {
        uid, reasonCode: 'account_deleted', adminActor: AUTO_ACTOR_PLACEHOLDER, cids: targets.cids
      });
    }
    tx.update(reqRef, {
      status: 'queued', uid: FieldValue.delete(), jobId, round: 1, queuedAt: FieldValue.serverTimestamp()
    });
    return 'queued' as const;
  });
  if (state === 'gone') return { outcome: 'ignored' };

  // 比照管理員執行（account_deleted 另刪開賽額度）；盡力而為、可重跑
  try {
    await deps.db.doc(`cpHostQuota/${uid}`).delete();
  } catch { /* 盡力而為；不影響賽事資料移除 */ }

  const r = await runRound(deps, reqId, jobId);
  return { outcome: 'ran', queuedNow: state === 'queued', ...r };
}
