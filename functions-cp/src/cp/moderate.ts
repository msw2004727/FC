/**
 * 管理員下架／恢復與檢舉處理（計畫書 §5.4：管理員下架 hidden 寫稽核、主辦看得到下架原因）。
 * 位置：計畫書 §6.1 原放主 codebase 的 cpAdminOps；2026-11-20 顧問同意改放賽事 codebase 的 cpHost（§6.5 的 cpAdminOps 屬目錄安排，搬回列待辦），
 * 因為只認 claims role admin／super_admin（與本 codebase 既有的管理員判斷相同，不涉及權限碼），部署不必動主站。
 *
 * moderate：{ cid, hidden: true, reason } 下架；{ cid, hidden: false } 恢復。
 *   - 只有管理員（NOT_ADMIN）。刪除中的賽事不能動（COMPETITION_DELETING：刪除流程本身會把 hidden 設 true）。
 *   - 狀態沒變（已下架再下架、未下架再恢復）回 NO_CHANGE，不寫。
 *   - 下架原因 2～200 字（statusReasonOf）寫在賽事根文件 hiddenReason：下架後一般人讀不到根文件
 *     （asia-main.rules isPubLike 要求 hidden == false），主辦、共同主辦、俱樂部代表與管理員讀得到。恢復時清成 null。
 *   - stateVersion +1（分享卡與 OG 依此失效）。稽核記下架原因全文（管理員寫給主辦看的說明，不含 uid）；恢復的稽核 details 為空。
 *   - 讀取：閘門（管理員 1）＋賽事 1。
 *   - 交易成功後（交易外）把 hidden 布林扇出到持有者的 cpMine（第 6 項設計書 §2.2 (c)）：只寫 hidden，不寫原因與時間；
 *     只 update 不建文件；扇出完再讀一次根文件，若已被並行的反向操作改掉，照根文件現值再扇一次（只重扇一次）。
 *     扇出錯誤不回錯給管理員（根文件已改好），只記 cid 與數量（不記 uid）。回傳多一個 mineSync: { targets, failed }。
 *     多出的讀取：staff＋rosterPrivate＋entryPrivate 查詢＋根文件 1（重扇時再加一輪查詢）。
 * reviewReport：{ cid, reportId, status: 'resolved' | 'dismissed' | 'open' } 管理員標記檢舉處理狀態，清掉 reopened。
 *   - 稽核 details 只記 status（不放 reportId，顧問 §3.1234）；管理員回查用 reports.reviewAuditIds（最近 20 筆）。
 *   - 讀取：閘門 1＋賽事 1＋檢舉 1。檢舉文件 id 形狀 rp_＋雜湊；不存在回 REPORT_NOT_FOUND；刪除中的賽事回 COMPETITION_DELETING
 *     （recursiveDelete 不保證順序，避免在已刪的 audits 留孤兒稽核；Opus 審 P3-2）。
 */
import type { Transaction } from 'firebase-admin/firestore';
import { bad, deny, notFound, pre } from './errors.js';
import { CID_RE, FieldValue, Timestamp, isAdmin, loadComp, readDoc, requireId, writeAudit, type Caller, type CpDeps, type GateResult } from './context.js';
import { onlyKeys, requireEnum, statusReasonOf } from './validate.js';
import { reportPurgeAtMs } from './removal-plan.js';
import { patchMineHolders } from './mine.js';
import { logger } from 'firebase-functions/v2';

const REPORT_ID_RE = /^rp_[A-Za-z0-9_-]{8,64}$/;
const REVIEW_STATUSES = ['open', 'resolved', 'dismissed'] as const;

function assertAdmin(caller: Caller): void {
  if (!isAdmin(caller)) throw deny('NOT_ADMIN');
}

export async function moderate(deps: CpDeps, caller: Caller, _gate: GateResult, input: Record<string, unknown>) {
  assertAdmin(caller);
  onlyKeys(input, ['action', 'cid', 'hidden', 'reason']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  if (typeof input.hidden !== 'boolean') throw bad('FIELD_TYPE', { field: 'hidden' });
  const hide = input.hidden;
  let reason: string | null = null;
  if (hide) reason = statusReasonOf(input.reason);
  else if (input.reason != null) throw bad('UNKNOWN_FIELD', { field: 'reason' });

  const result = await deps.db.runTransaction(async (tx: Transaction) => {
    const comp = await loadComp(deps, tx, cid);
    if (comp.deletingAt) throw pre('COMPETITION_DELETING');
    // 舊文件可能沒有 hidden 欄位：先轉布林（缺值＝未下架）再比，避免恢復時誤寫一筆稽核（顧問 11-20）
    if ((comp.hidden === true) === hide) throw pre('NO_CHANGE');
    const now = FieldValue.serverTimestamp();
    tx.update(deps.db.doc(`competitions/${cid}`), {
      hidden: hide,
      hiddenReason: reason,
      hiddenAt: hide ? now : null,
      stateVersion: FieldValue.increment(1),
      updatedAt: now
    });
    writeAudit(deps, tx, cid, caller, hide ? 'moderateHide' : 'moderateRestore', hide ? { reason } : {});
    return { cid, hidden: hide };
  });
  const mineSync = await syncMineHidden(deps, cid, hide);
  return { ...result, mineSync };
}

/**
 * 交易外扇出 hidden 到 cpMine，並做一次收斂檢查。永不拋錯。
 * targets／failed 取最後一輪（決定最終狀態的那一輪）；收集持有者或讀根文件拋錯時記 failed 1。
 */
export async function syncMineHidden(deps: CpDeps, cid: string, hide: boolean): Promise<{ targets: number; failed: number }> {
  let sync = { targets: 0, failed: 0 };
  try {
    let r = await patchMineHolders(deps, cid, { hidden: hide });
    sync = { targets: r.targets, failed: r.failed };
    // 收斂檢查：期間另一位管理員按了反向操作，兩支扇出可能交錯；照根文件現值重扇一次（最多一次）
    const root = await readDoc(deps, null, deps.db.doc(`competitions/${cid}`));
    if (root.exists && (root.get('hidden') === true) !== hide) {
      r = await patchMineHolders(deps, cid, { hidden: root.get('hidden') === true });
      sync = { targets: r.targets, failed: r.failed };
    }
  } catch (e) {
    sync = { targets: sync.targets, failed: sync.failed + 1 };
    // 只記一筆（Opus 審 P3-4）：cid、數量、錯誤類型；不記訊息（可能含帶 uid 的路徑）
    logger.warn('cp moderate mine sync', { cid, targets: sync.targets, failed: sync.failed, error: (e as Error)?.name ?? 'Error' });
    return sync;
  }
  if (sync.failed > 0) logger.warn('cp moderate mine sync', { cid, targets: sync.targets, failed: sync.failed });
  return sync;
}

/** reports 文件保留最近幾筆「處理檢舉」稽核 id（只有管理員可讀；管理員回查用）。 */
export const REVIEW_AUDIT_IDS_MAX = 20;

export async function reviewReport(deps: CpDeps, caller: Caller, _gate: GateResult, input: Record<string, unknown>) {
  assertAdmin(caller);
  onlyKeys(input, ['action', 'cid', 'reportId', 'status']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const reportId = requireId(input.reportId, REPORT_ID_RE, 'reportId');
  const status = requireEnum(input.status, REVIEW_STATUSES, 'status');

  return deps.db.runTransaction(async (tx: Transaction) => {
    const comp = await loadComp(deps, tx, cid);
    if (comp.deletingAt) throw pre('COMPETITION_DELETING');
    const ref = deps.db.doc(`competitions/${cid}/reports/${reportId}`);
    const snap = await readDoc(deps, tx, ref);
    if (!snap.exists) throw notFound('REPORT_NOT_FOUND');
    const purgeRef = deps.db.doc(`cpReportPurge/${cid}_${reportId}`);
    if (status === 'resolved' || status === 'dismissed') {
      tx.set(purgeRef, { cid, rid: reportId, purgeAt: Timestamp.fromMillis(reportPurgeAtMs(deps.now().getTime())) });
    } else {
      tx.delete(purgeRef);
    }
    // 稽核 details 不放 reportId（顧問 §3.1234，12-03 熱修）：reportId 是 rp_{actorHash(cid, 檢舉人)}，主辦／協辦讀得到 audits，
    // 會跟檢舉人在同賽事其他操作的 actor 對上。管理員回查改用 reports 文件的 reviewAuditIds（只有管理員可讀，最近 20 筆）。
    const auditId = writeAudit(deps, tx, cid, caller, 'reviewReport', { status });
    const prevReview = snap.get('reviewAuditIds');
    const reviewAuditIds = (Array.isArray(prevReview) ? prevReview.filter((x): x is string => typeof x === 'string') : [])
      .concat(auditId).slice(-REVIEW_AUDIT_IDS_MAX);
    tx.update(ref, { status, reopened: false, reviewedAt: FieldValue.serverTimestamp(), reviewAuditIds });
    return { cid, reportId, status };
  });
}

export const MODERATE_ACTIONS = { moderate, reviewReport } as const;
