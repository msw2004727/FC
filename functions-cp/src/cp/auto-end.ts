/**
 * 賽事自動結束（§3.835）：cpDaily 第 5 項。
 * 交易內重讀根文件＋查未解決場次；只有 published／live／autoEndDue 且無未解決場次才寫。
 * 試算（write=false）走同一個交易，只讀不寫。任何錯誤都不得影響 report。
 */
import { FieldPath } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions/v2';
import {
  FieldValue,
  Timestamp,
  readDoc,
  readQuery,
  rememberCompLastMatch,
  writeSystemAudit,
  type CompDoc,
  type CpDeps
} from './context.js';
import { deriveCompetitionPhase } from '../engine/phase.js';
import type { CompetitionDoc } from '../engine/types.js';
import { RESOLVED_STATUSES } from './schedule-plan.js';
import type { DailyReport } from './daily.js';

/** 每次結束上限（含試算「會結束」）。 */
export const AUTO_END_MAX = 20;
/** 每次最多檢查幾份候選（交易數）。 */
export const AUTO_END_CHECK_MAX = 60;
/** 掃描一頁。 */
export const AUTO_END_SCAN_PAGE = 300;
/** 單場賽事未解決場次讀取上限。 */
export const UNRESOLVED_READ_MAX = 400;
/** 第 5 項時間預算。 */
export const PHASE5_BUDGET_MS = 60_000;

export type AutoEndSkip =
  | 'live' | 'tbd' | 'future' | 'tooMany' | 'raced' | 'deleting'
  | 'hold' | 'status' | 'phase' | 'notDue' | 'gone' | 'error';
export type AutoEndOutcome = 'ended' | 'wouldEnd' | AutoEndSkip;

export interface AutoEndLimits { max: number; checkMax: number; scanPage: number; budgetMs: number }

/**
 * 錯誤代碼（§3.837）：Firestore 錯誤的 code（gRPC 數字，或 'failed-precondition' 之類字串），其他型別回 null。
 * 只記代碼、不記 message：缺索引時 name 只會是 Error，看不出原因；message 可能帶查詢內容。
 */
export function errCode(e: unknown): string | number | null {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' || typeof code === 'number' ? code : null;
}

/** 掃描失敗或第 5 項外層丟錯時標記在 stoppedEarly（§3.837），不重複。 */
export function markAutoEndError(report: DailyReport): void {
  if (!report.stoppedEarly.includes('autoEndError')) report.stoppedEarly.push('autoEndError');
}

/** 空白的 autoEndSkipped（每個 key 都是 0）。 */
export function emptySkipped(): Record<AutoEndSkip, number> {
  return {
    live: 0, tbd: 0, future: 0, tooMany: 0, raced: 0, deleting: 0,
    hold: 0, status: 0, phase: 0, notDue: 0, gone: 0, error: 0
  };
}

/** 純函式：未解決場次清單 → 要不要擋。順序：live 先、tbd 次、future 最後；都沒有回 null。 */
export function unresolvedBlock(
  ms: ReadonlyArray<{ status?: unknown; kickoffMs: number | null }>,
  nowMs: number
): 'live' | 'tbd' | 'future' | null {
  let hasLive = false;
  let hasTbd = false;
  let hasFuture = false;
  for (const m of ms) {
    if (m.status === 'live' || m.status === 'halftime') { hasLive = true; continue; }
    if (m.status === 'postponed' || m.kickoffMs == null) { hasTbd = true; continue; }
    if (m.kickoffMs > nowMs) { hasFuture = true; continue; }
  }
  if (hasLive) return 'live';
  if (hasTbd) return 'tbd';
  if (hasFuture) return 'future';
  return null;
}

/** 單場：交易內重讀＋判斷，write=false 時只讀不寫。 */
export async function autoEndOne(
  deps: CpDeps, cid: string, write: boolean
): Promise<{ outcome: AutoEndOutcome; unresolved: number }> {
  return deps.db.runTransaction(async tx => {
    const nowMs = deps.now().getTime();
    const compRef = deps.db.doc(`competitions/${cid}`);
    const compSnap = await readDoc(deps, tx, compRef);
    if (!compSnap.exists) return { outcome: 'gone' as const, unresolved: 0 };
    const data = compSnap.data() as CompDoc;
    const lastMatchRaw = data.lastMatchAt;
    const lastMatchMs = lastMatchRaw instanceof Timestamp ? lastMatchRaw.toMillis() : null;
    rememberCompLastMatch(tx, cid, lastMatchMs);

    // 守門（順序固定）
    if (data.status !== 'published') return { outcome: 'status' as const, unresolved: 0 };
    if (data.endedAt != null) return { outcome: 'raced' as const, unresolved: 0 };
    if (data.deletingAt) return { outcome: 'deleting' as const, unresolved: 0 };
    const holdRaw = data.autoEndHoldUntil;
    if (holdRaw instanceof Timestamp && nowMs < holdRaw.toMillis()) {
      return { outcome: 'hold' as const, unresolved: 0 };
    }

    // 用伺服器時間重算 phase
    let phaseInfo;
    try {
      phaseInfo = deriveCompetitionPhase(data as unknown as CompetitionDoc, nowMs);
    } catch {
      return { outcome: 'error' as const, unresolved: 0 };
    }
    if (phaseInfo.phase !== 'live') return { outcome: 'phase' as const, unresolved: 0 };
    if (!phaseInfo.autoEndDue) return { outcome: 'notDue' as const, unresolved: 0 };

    // 場次檢查（同一交易）
    const matchesSnap = await readQuery(
      deps, tx,
      deps.db.collection(`competitions/${cid}/matches`)
        .where('status', 'not-in', [...RESOLVED_STATUSES])
        .select('status', 'kickoffAt')
        .limit(UNRESOLVED_READ_MAX + 1)
    );
    if (matchesSnap.size > UNRESOLVED_READ_MAX) {
      return { outcome: 'tooMany' as const, unresolved: 0 };
    }
    const unresolved = matchesSnap.docs.map(d => {
      const status = d.get('status');
      const kickoffRaw = d.get('kickoffAt');
      const kickoffMs = kickoffRaw instanceof Timestamp ? kickoffRaw.toMillis() : null;
      return { status, kickoffMs };
    });
    const block = unresolvedBlock(unresolved, nowMs);
    if (block) return { outcome: block, unresolved: 0 };

    if (!write) return { outcome: 'wouldEnd' as const, unresolved: matchesSnap.size };

    const serverNow = FieldValue.serverTimestamp();
    tx.update(compRef, {
      endedAt: serverNow,
      endedBy: 'auto',
      endReason: null,
      stateVersion: FieldValue.increment(1),
      updatedAt: serverNow
    });
    writeSystemAudit(deps, tx, cid, 'autoEndCompetition', {
      reason: 'lastMatchAt+14d',
      lastMatchAt: lastMatchMs,
      unresolved: matchesSnap.size
    });
    return { outcome: 'ended' as const, unresolved: matchesSnap.size };
  // 試算只讀：用唯讀交易，不對根文件與場次上鎖（Opus 審 P3；設計 §2）
  }, write ? {} : { readOnly: true });
}

/** cpDaily 第 5 項。自己不得丟錯。 */
export async function phase5AutoEnd(
  deps: CpDeps, write: boolean, report: DailyReport, limits: AutoEndLimits
): Promise<void> {
  try {
    const startMs = deps.now().getTime();

    // 讀游標
    let after: string | null = null;
    try {
      const cursorRef = deps.db.doc('cpDailyState/autoEndCursor');
      const cursorSnap = await readDoc(deps, null, cursorRef);
      const raw = cursorSnap.exists ? cursorSnap.get('after') : null;
      if (typeof raw === 'string') after = raw;
    } catch (e) {
      logger.error('cpDaily phase5 cursor', { error: (e as Error)?.name ?? 'Error', code: errCode(e) });
    }

    // 掃描
    let snap;
    try {
      let q = deps.db.collection('competitions')
        .where('status', '==', 'published')
        .where('endedAt', '==', null)
        .orderBy(FieldPath.documentId())
        .select('status', 'endedAt', 'deletingAt', 'firstMatchAt', 'lastMatchAt', 'regOpenAt', 'regCloseAt', 'autoEndHoldUntil');
      if (after) q = q.startAfter(after);
      snap = await readQuery(deps, null, q.limit(limits.scanPage));
    } catch (e) {
      logger.error('cpDaily phase5 scan', { error: (e as Error)?.name ?? 'Error', code: errCode(e) });
      markAutoEndError(report);
      return;
    }
    report.autoEndScanned = snap.size;

    if (snap.size >= limits.scanPage) {
      if (!report.stoppedEarly.includes('autoEndScan')) report.stoppedEarly.push('autoEndScan');
    }

    // 記憶體過濾
    const nowMs = deps.now().getTime();
    type Cand = { id: string; lastMatchMs: number };
    const candidates: Cand[] = [];
    for (const d of snap.docs) {
      try {
        const phase = deriveCompetitionPhase(d.data() as unknown as CompetitionDoc, nowMs);
        if (phase.phase === 'live' && phase.autoEndDue) {
          // 恢復後暫停中（autoEndHoldUntil 未到）：不當候選，只計 hold（Opus 審 P3；交易內仍會再判一次）
          const hold = d.get('autoEndHoldUntil');
          if (hold instanceof Timestamp && nowMs < hold.toMillis()) {
            report.autoEndSkipped.hold += 1;
            continue;
          }
          const raw = d.get('lastMatchAt');
          const ms = raw instanceof Timestamp ? raw.toMillis() : 0;
          candidates.push({ id: d.id, lastMatchMs: ms });
        }
      } catch {
        report.autoEndSkipped.error += 1;
      }
    }
    candidates.sort((a, b) => {
      if (a.lastMatchMs !== b.lastMatchMs) return a.lastMatchMs - b.lastMatchMs;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    report.autoEndDue = candidates.length;

    // 逐份處理
    let endedCount = 0;
    let checked = 0;
    for (const c of candidates) {
      if (endedCount >= limits.max) break;
      if (checked >= limits.checkMax) break;
      if (deps.now().getTime() - startMs >= limits.budgetMs) {
        if (!report.stoppedEarly.includes('autoEnd')) report.stoppedEarly.push('autoEnd');
        break;
      }
      checked += 1;
      let result: { outcome: AutoEndOutcome; unresolved: number };
      try {
        result = await autoEndOne(deps, c.id, write);
      } catch (e) {
        logger.error('cpDaily phase5 comp', {
          cid: c.id.slice(0, 10),
          error: (e as Error)?.name ?? 'Error',
          code: errCode(e)
        });
        result = { outcome: 'error', unresolved: 0 };
      }
      if (result.outcome === 'ended') {
        report.autoEnded += 1;
        endedCount += 1;
        if (report.autoEndCids.length < AUTO_END_MAX) report.autoEndCids.push(c.id);
      } else if (result.outcome === 'wouldEnd') {
        report.autoEndWould += 1;
        endedCount += 1;
        if (report.autoEndCids.length < AUTO_END_MAX) report.autoEndCids.push(c.id);
      } else {
        report.autoEndSkipped[result.outcome as AutoEndSkip] += 1;
      }
    }
    report.autoEndRemaining = candidates.length - checked;

    // 游標（write=true 才寫）。這一頁的候選全部檢查過才推進；還有沒輪到的就不動，隔天重掃同一頁
    // （Opus 審 P3：取代「滿頁就直接跳到最後一份」，否則上限擋下的候選要等游標繞一圈才看得到）。
    if (write && checked === candidates.length) {
      try {
        const cursorRef = deps.db.doc('cpDailyState/autoEndCursor');
        const last = snap.docs[snap.docs.length - 1];
        if (snap.size < limits.scanPage || !last) {
          await cursorRef.set({ after: FieldValue.delete() }, { merge: true });
        } else {
          await cursorRef.set({ after: last.id }, { merge: true });
        }
      } catch (e) {
        logger.error('cpDaily phase5 cursor', { error: (e as Error)?.name ?? 'Error', code: errCode(e) });
      }
    }
  } catch (e) {
    logger.error('cpDaily phase5 outer', { error: (e as Error)?.name ?? 'Error', code: errCode(e) });
    markAutoEndError(report);
  }
}
