/**
 * 刪除帳號（reasonCode account_deleted）的全站收尾（W9，顧問 §3.1832、§3.1828、§3.1833）。
 *
 * adminRemoveUserData 執行 account_deleted 時在 pending 尾端加虛擬鍵 GLOBAL_KEY；runRemovalJob 遇到它不走
 * processCompetition，改呼叫 purgeGlobals，結果沿用 applyCompResult／applyCompFailure（more → 移到尾端續跑；
 * 丟錯 → failed，失敗 3 次 → status error → 主庫轉人工）。self 與 subject_request 不加這個鍵，行為不變。
 *
 * 處理項目（每項都可重跑）：
 * 1. cpConfig/launch/testers/{uid}、cpLineThrottle/u_{actorHash('line',uid)}：刪除。
 * 2. 檢舉 competitions/{cid}/reports（CG reports where reporterUid==uid，需 asia-main 集合群組單欄索引）：
 *    已結案、未結案都把 reporterUid 設 null、記 reporterRemovedAt；detail 與文件 id 不改。依文件路徑游標翻頁（globalCursor.reportsAfter）。
 *    缺索引（FAILED_PRECONDITION）→ 丟 REPORTS_INDEX_MISSING（轉人工，不略過）。
 * 3. cpWithdrawJobs：依文件 id 全掃（游標存工作文件 globalCursor），比對 actor／notifiedHashes 是否為本人雜湊。
 *    不在執行中 → 刪除；執行中（status running，或賽事 withdrawJob 仍指向它）→ actor 換新假名、notifiedHashes 移除本人。
 *    讀取量＝集合份數；份數超過 WITHDRAW_SCAN_REVIEW_AT 時要改成按 actor 等值查詢（加欄位／索引），見設計頁。
 * 4. cpMine/{uid}/items 孤兒：賽事根不存在的 item 刪除（processCompetition 對不存在的賽事會略過不刪）。
 * 5. cpDeleteCleanup where uids array-contains uid：賽事根已不存在 → 刪 cpMine item、uids 移除本人；
 *    根還在（刪賽卡住）→ 丟 DELETE_STUCK（轉人工，請管理員重按刪除賽事）。
 * 2、5 的錯誤先記下，其餘項目照做，最後才丟錯；重跑時已處理的不會再查到。
 *
 * log、錯誤、回傳值不含 uid 原文。
 */
import { FieldPath, type DocumentReference } from 'firebase-admin/firestore';
import { FieldValue, actorHash, readDoc, readQuery, type CpDeps } from './context.js';
import { pre } from './errors.js';
import { newPseudonym } from './removal-plan.js';

/** pending 內的虛擬鍵；不符合 CID_RE，不會和賽事 id 撞名。 */
export const GLOBAL_KEY = '_global';

const REPORT_PAGE = 100;
const WITHDRAW_PAGE = 200;
const MINE_PAGE = 100;
const CLEANUP_PAGE = 100;
/** cpWithdrawJobs 份數到這個量級時，全掃改按 actor 查詢（設計頁「改做法門檻」）。只當文件註記，程式不分支。 */
export const WITHDRAW_SCAN_REVIEW_AT = 5_000;

export interface GlobalsResult {
  /** 時間用完、還有沒處理完的部分（工作文件 globalCursor 記續跑位置）。 */
  more: boolean;
}

interface GlobalCursor { reportsAfter?: string; reportsDone?: boolean; withdrawAfter?: string; withdrawDone?: boolean; mineAfter?: string; mineDone?: boolean }

function isFailedPrecondition(e: unknown): boolean {
  const code = (e as { code?: unknown })?.code;
  if (code === 9 || code === 'failed-precondition' || code === 'FAILED_PRECONDITION') return true;
  return String((e as { message?: unknown })?.message ?? e).includes('FAILED_PRECONDITION');
}

/** competitions/{cid}/reports/{rid} 才算賽事檢舉（避免同名集合）。 */
function isCompReport(path: string): boolean {
  const seg = path.split('/');
  return seg.length === 4 && seg[0] === 'competitions' && seg[2] === 'reports';
}

/**
 * 依文件路徑游標往後翻（orderBy 文件路徑＋startAfter），翻到底才算完成；游標存 globalCursor.reportsAfter。
 * 取代先前「改完再用同條件重查」：路徑不符的同名集合文件不會被改掉，塞滿一頁時會誤判完成（顧問 §3.1841 第 1 項）。
 */
async function purgeReports(
  deps: CpDeps, jobRef: DocumentReference, uid: string, cur: GlobalCursor, deadlineMs: number
): Promise<'done' | 'more'> {
  if (cur.reportsDone) return 'done';
  let after = cur.reportsAfter ?? null;
  for (;;) {
    if (deps.now().getTime() >= deadlineMs) {
      await jobRef.update({ 'globalCursor.reportsAfter': after ?? FieldValue.delete() });
      return 'more';
    }
    let q = deps.db.collectionGroup('reports').where('reporterUid', '==', uid).orderBy(FieldPath.documentId());
    if (after) q = q.startAfter(after);
    const snap = await readQuery(deps, null, q.limit(REPORT_PAGE));
    const docs = snap.docs.filter(d => isCompReport(d.ref.path) && d.get('reporterUid') === uid);
    if (docs.length > 0) {
      const batch = deps.db.batch();
      for (const d of docs) batch.update(d.ref, { reporterUid: null, reporterRemovedAt: FieldValue.serverTimestamp() });
      await batch.commit();
    }
    const last = snap.docs[snap.docs.length - 1];
    if (snap.size < REPORT_PAGE || !last) {
      await jobRef.update({ 'globalCursor.reportsDone': true, 'globalCursor.reportsAfter': FieldValue.delete() });
      return 'done';
    }
    after = last.ref.path;
  }
}

/** 一份退件工作：交易內重讀後決定刪除或換掉本人雜湊。 */
async function purgeOneWithdrawJob(deps: CpDeps, jobPath: string, uid: string): Promise<void> {
  await deps.db.runTransaction(async tx => {
    const ref = deps.db.doc(jobPath);
    const snap = await readDoc(deps, tx, ref);
    if (!snap.exists) return;
    const cid = snap.get('cid');
    if (typeof cid !== 'string' || !cid) return;
    const h = actorHash(cid, uid);
    const notified = snap.get('notifiedHashes');
    const inNotified = Array.isArray(notified) && notified.includes(h);
    const isActor = snap.get('actor') === h;
    if (!inNotified && !isActor) return;
    let running = snap.get('status') === 'running';
    if (!running) {
      // 賽事 withdrawJob 仍指向這份就當執行中，刪了會讓賽事一直卡在 WITHDRAW_IN_PROGRESS
      const comp = await readDoc(deps, tx, deps.db.doc(`competitions/${cid}`));
      const wj = comp.exists ? comp.get('withdrawJob') : null;
      running = !!wj && typeof wj === 'object' && (wj as { id?: unknown }).id === ref.id;
    }
    if (!running) {
      tx.delete(ref);
      return;
    }
    const updates: Record<string, unknown> = {};
    if (isActor) updates.actor = newPseudonym();
    if (inNotified) updates.notifiedHashes = FieldValue.arrayRemove(h);
    tx.update(ref, updates);
  });
}

async function purgeWithdrawJobs(
  deps: CpDeps, jobRef: DocumentReference, uid: string, cur: GlobalCursor, deadlineMs: number
): Promise<'done' | 'more'> {
  if (cur.withdrawDone) return 'done';
  let after = cur.withdrawAfter ?? null;
  for (;;) {
    if (deps.now().getTime() >= deadlineMs) {
      await jobRef.update({ 'globalCursor.withdrawAfter': after ?? FieldValue.delete() });
      return 'more';
    }
    let q = deps.db.collection('cpWithdrawJobs').orderBy(FieldPath.documentId());
    if (after) q = q.startAfter(after);
    const snap = await readQuery(deps, null, q.limit(WITHDRAW_PAGE));
    for (const d of snap.docs) {
      const cid = d.get('cid');
      if (typeof cid !== 'string' || !cid) continue;
      const h = actorHash(cid, uid);
      const notified = d.get('notifiedHashes');
      if (d.get('actor') === h || (Array.isArray(notified) && notified.includes(h))) {
        await purgeOneWithdrawJob(deps, d.ref.path, uid);
      }
    }
    const last = snap.docs[snap.docs.length - 1];
    if (snap.size < WITHDRAW_PAGE || !last) {
      await jobRef.update({ 'globalCursor.withdrawDone': true, 'globalCursor.withdrawAfter': FieldValue.delete() });
      return 'done';
    }
    after = last.id;
  }
}

async function purgeMineOrphans(
  deps: CpDeps, jobRef: DocumentReference, uid: string, cur: GlobalCursor, deadlineMs: number
): Promise<'done' | 'more'> {
  if (cur.mineDone) return 'done';
  let after = cur.mineAfter ?? null;
  for (;;) {
    if (deps.now().getTime() >= deadlineMs) {
      await jobRef.update({ 'globalCursor.mineAfter': after ?? FieldValue.delete() });
      return 'more';
    }
    let q = deps.db.collection(`cpMine/${uid}/items`).orderBy(FieldPath.documentId());
    if (after) q = q.startAfter(after);
    const snap = await readQuery(deps, null, q.limit(MINE_PAGE));
    const orphans: DocumentReference[] = [];
    for (const d of snap.docs) {
      const root = await readDoc(deps, null, deps.db.doc(`competitions/${d.id}`));
      if (!root.exists) orphans.push(d.ref);
    }
    if (orphans.length > 0) {
      const batch = deps.db.batch();
      for (const r of orphans) batch.delete(r);
      await batch.commit();
    }
    const last = snap.docs[snap.docs.length - 1];
    if (snap.size < MINE_PAGE || !last) {
      await jobRef.update({ 'globalCursor.mineDone': true, 'globalCursor.mineAfter': FieldValue.delete() });
      return 'done';
    }
    after = last.id;
  }
}

/** 回傳 'stuck' 表示有賽事根還在（刪賽卡住），其餘都處理完。 */
async function purgeDeleteCleanup(deps: CpDeps, uid: string, deadlineMs: number): Promise<'done' | 'more' | 'stuck'> {
  let after: string | null = null;
  let stuck = false;
  for (;;) {
    if (deps.now().getTime() >= deadlineMs) return 'more';
    let q = deps.db.collection('cpDeleteCleanup').where('uids', 'array-contains', uid).orderBy(FieldPath.documentId());
    if (after) q = q.startAfter(after);
    const snap = await readQuery(deps, null, q.limit(CLEANUP_PAGE));
    for (const d of snap.docs) {
      const cid = d.id;
      const root = await readDoc(deps, null, deps.db.doc(`competitions/${cid}`));
      if (root.exists) {
        stuck = true;
        continue;
      }
      const batch = deps.db.batch();
      batch.delete(deps.db.doc(`cpMine/${uid}/items/${cid}`));
      batch.update(d.ref, { uids: FieldValue.arrayRemove(uid), updatedAt: FieldValue.serverTimestamp() });
      await batch.commit();
    }
    const last = snap.docs[snap.docs.length - 1];
    if (snap.size < CLEANUP_PAGE || !last) return stuck ? 'stuck' : 'done';
    after = last.id;
  }
}

export async function purgeGlobals(
  deps: CpDeps, jobId: string, uid: string, opts: { deadlineMs: number }
): Promise<GlobalsResult> {
  const jobRef = deps.db.doc(`cpRemovalJobs/${jobId}`);
  const jobSnap = await readDoc(deps, null, jobRef);
  const raw = jobSnap.exists ? jobSnap.get('globalCursor') : null;
  const cur: GlobalCursor = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as GlobalCursor) : {};
  const errors: string[] = [];

  // 1. 測試者名單、檢舉推播計數
  const batch = deps.db.batch();
  batch.delete(deps.db.doc(`cpConfig/launch/testers/${uid}`));
  batch.delete(deps.db.doc(`cpLineThrottle/u_${actorHash('line', uid)}`));
  await batch.commit();

  // 2. 檢舉：缺索引要轉人工，不略過
  let more = false;
  try {
    if ((await purgeReports(deps, jobRef, uid, cur, opts.deadlineMs)) === 'more') more = true;
  } catch (e) {
    if (!isFailedPrecondition(e)) throw e;
    errors.push('REPORTS_INDEX_MISSING');
  }

  // 3、4：有游標的全掃
  if (!more && (await purgeWithdrawJobs(deps, jobRef, uid, cur, opts.deadlineMs)) === 'more') more = true;
  if (!more && (await purgeMineOrphans(deps, jobRef, uid, cur, opts.deadlineMs)) === 'more') more = true;

  // 5. 刪賽收尾名單
  if (!more) {
    const r = await purgeDeleteCleanup(deps, uid, opts.deadlineMs);
    if (r === 'more') more = true;
    else if (r === 'stuck') errors.push('DELETE_STUCK');
  }

  if (errors.length > 0) throw pre(errors[0]!, { codes: errors.join(',') });
  if (more) return { more: true };
  await jobRef.update({ globalCursor: FieldValue.delete() });
  return { more: false };
}
