/**
 * 個資移除與保存期限每日排程（設計 §4.4）：續跑移除工作、等待項目到期、檢舉 180 天清除、
 * 稽核 expireAt 回填（含 cpAudits/del_、檢舉佇列）、賽事自動結束（§3.835）。
 * 全部唯讀或計數模式由 opts 控制；log 只記數量與 cid，不記 uid。所有讀取經 readDoc／readQuery。
 *
 * 第 5 項（§3.835）：published／live／autoEndDue 且無未解決場次 → endedBy:'auto'。
 * 預設只試算；正式寫入要 CP_DAILY_DRY_RUN='0' 且 CP_AUTO_END_DRY_RUN='0'。
 */
import { FieldPath, type DocumentReference } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions/v2';
import {
  FieldValue,
  Timestamp,
  readDoc,
  readCount,
  readQuery,
  type CpDeps
} from './context.js';
import { runRemovalJob } from './removal-actions.js';
import { runWithdrawJob } from './withdraw-job.js';
import { runClubStatsDaily, type ClubStatsDailyReport } from './club-stats-worker.js';
import { bannedWordsOf } from './text.js';
import {
  DAILY_MAX_JOBS,
  REPORT_PURGE_BATCH,
  auditExpireAtMs,
  deleteAuditExpireAtMs,
  reportPurgeAtMs
} from './removal-plan.js';
import {
  AUTO_END_MAX,
  AUTO_END_CHECK_MAX,
  AUTO_END_SCAN_PAGE,
  PHASE5_BUDGET_MS,
  emptySkipped,
  errCode,
  markAutoEndError,
  phase5AutoEnd,
  type AutoEndSkip
} from './auto-end.js';

// ── 預算與分頁常數（§4.4：1、2 合計 250 秒；3 60 秒；4 90 秒）───────────
const PHASE12_BUDGET_MS = 250_000;
const PHASE3_BUDGET_MS = 60_000;
const PHASE4_BUDGET_MS = 90_000;
const COMP_PAGE = 20;
const AUDIT_PAGE = 400;
const REPORT_PAGE = 400;
const MAX_COMPS_PER_JOB = 50;

export interface DailyOptions {
  /** true：只讀與計數，任何寫入都不做（含 runRemovalJob 不呼叫，只數工作數） */
  dryRun: boolean;
  /** 每項處理上限的總閘；正式第一次 D7 設 1 */
  max: number;
  /** 第 4 項稽核回填是否真的寫（D4 站長同意前 false）；false 時只計數 */
  auditBackfill: boolean;
  /** 檢舉佇列回填（D5）；false 時只計數 */
  reportBackfill: boolean;
  /** 自動結束專用試算（§3.835）；未給視為 true。正式寫入要 autoEndDryRun=false 且 dryRun=false。 */
  autoEndDryRun?: boolean;
  /** 自動結束每次上限；未給或不合法用 AUTO_END_MAX，最多 AUTO_END_MAX。 */
  autoEndMax?: number;
}

export interface DailyReport extends ClubStatsDailyReport {
  removalQueued: number;
  removalWaiting: number;
  removalProcessed: number;
  /** 卡在 error、要人工處理的移除工作筆數（Opus 複審 P3-c） */
  removalError: number;
  /** cpDaily 後備續跑的退件工作筆數（§5.4） */
  withdrawResumed: number;
  reportPurged: number;
  reportQueueDropped: number;
  auditBackfillComps: number;
  auditBackfillDocs: number;
  reportBackfillDocs: number;
  /** CP-DAILY-DRYRUN-FIELD：本次 cpDaily 的 opts.dryRun */
  dryRun: boolean;
  /** 自動結束實際是否只試算（autoEndDryRun 未給視為 true，或 dryRun 為 true） */
  autoEndDryRun: boolean;
  autoEndScanned: number;
  autoEndDue: number;
  autoEndWould: number;
  autoEnded: number;
  autoEndRemaining: number;
  autoEndSkipped: Record<AutoEndSkip, number>;
  /** 會結束／已結束的 cid（最多 AUTO_END_MAX 個） */
  autoEndCids: string[];
  /** 哪幾項因時間預算用完提早停 */
  stoppedEarly: string[];
}

/**
 * 由環境變數組 DailyOptions。預設安全：
 * - CP_DAILY_DRY_RUN 不是字串 '0' → dryRun=true
 * - CP_DAILY_MAX 正整數才採用，否則 DAILY_MAX_JOBS
 * - CP_AUDIT_BACKFILL／CP_REPORT_BACKFILL === '1' 才 true
 * - CP_AUTO_END_DRY_RUN 不是字串 '0' → autoEndDryRun=true
 * - CP_AUTO_END_MAX 正整數才採用，否則 AUTO_END_MAX（最多 AUTO_END_MAX）
 */
export function dailyOptionsFromEnv(env: Record<string, string | undefined>): DailyOptions {
  const dryRun = env.CP_DAILY_DRY_RUN !== '0';
  const maxRaw = env.CP_DAILY_MAX;
  const n = maxRaw !== undefined && /^\d+$/.test(maxRaw) ? Number(maxRaw) : NaN;
  const max = Number.isInteger(n) && n > 0 ? n : DAILY_MAX_JOBS;
  const autoEndDryRun = env.CP_AUTO_END_DRY_RUN !== '0';
  const autoMaxRaw = env.CP_AUTO_END_MAX;
  const an = autoMaxRaw !== undefined && /^\d+$/.test(autoMaxRaw) ? Number(autoMaxRaw) : NaN;
  const autoEndMax = Number.isInteger(an) && an > 0 ? Math.min(an, AUTO_END_MAX) : AUTO_END_MAX;
  return {
    dryRun,
    max,
    auditBackfill: env.CP_AUDIT_BACKFILL === '1',
    reportBackfill: env.CP_REPORT_BACKFILL === '1',
    autoEndDryRun,
    autoEndMax
  };
}

/**
 * cpDaily 後備（定稿 §5.4）：撿 15 分鐘以上沒更新的 running 工作續跑（每件上限 60 秒）。
 * 排程沒有 gate，bannedWords 從 cpConfig/launch 讀（比照 launchGate）。任何失敗只 warn，不影響後續階段。
 */
async function phase6WithdrawJobs(deps: CpDeps, opts: DailyOptions, report: DailyReport): Promise<void> {
  try {
    const now = deps.now().getTime();
    const snap = await readQuery(deps, null, deps.db.collection('cpWithdrawJobs')
      .where('status', '==', 'running').limit(10));
    const stale: Array<{ cid: string; id: string }> = [];
    for (const d of snap.docs) {
      const u = d.get('updatedAt') as { toMillis?: () => number } | undefined;
      if (!u || typeof u.toMillis !== 'function') continue;
      if (u.toMillis() >= now - 15 * 60 * 1000) continue;
      const cid = d.get('cid');
      if (typeof cid !== 'string' || !cid) continue;
      stale.push({ cid, id: d.id });
    }
    if (opts.dryRun) {
      report.withdrawResumed += stale.length;
      return;
    }
    const launch = stale.length > 0 ? await readDoc(deps, null, deps.db.doc('cpConfig/launch')) : null;
    const bannedWords = launch && launch.exists ? bannedWordsOf(launch.get('bannedWords')) : [];
    for (const s of stale) {
      await runWithdrawJob(deps, s.cid, s.id, {
        deadlineMs: now + 60_000,
        bannedWords,
        fromDaily: true
      });
      report.withdrawResumed += 1;
    }
  } catch (e) {
    logger.warn('cpDaily withdrawJobs', { error: (e as Error)?.name ?? 'Error' });
  }
}

export async function runDaily(deps: CpDeps, opts: DailyOptions): Promise<DailyReport> {
  const report: DailyReport = {
    removalQueued: 0,
    removalWaiting: 0,
    removalProcessed: 0,
    removalError: 0,
    withdrawResumed: 0,
    reportPurged: 0,
    reportQueueDropped: 0,
    auditBackfillComps: 0,
    auditBackfillDocs: 0,
    reportBackfillDocs: 0,
    dryRun: opts.dryRun,
    autoEndDryRun: true,
    autoEndScanned: 0,
    autoEndDue: 0,
    autoEndWould: 0,
    autoEnded: 0,
    autoEndRemaining: 0,
    autoEndSkipped: emptySkipped(),
    autoEndCids: [],
    stoppedEarly: [],
    clubStatsStaleMarkers: 0,
    clubStatsVersionLag: 0,
    clubStatsMemberCountDrift: 0,
    clubStatsMore: false
  };
  await phase12RemovalJobs(deps, opts, report);
  await phase6WithdrawJobs(deps, opts, report);
  await phase3ReportPurge(deps, opts, report);
  await phase4Backfill(deps, opts, report);
  const autoWrite = !(opts.autoEndDryRun ?? true) && !opts.dryRun;
  const autoMax = Math.min(opts.autoEndMax ?? AUTO_END_MAX, AUTO_END_MAX);
  try {
    await phase5AutoEnd(deps, autoWrite, report, {
      max: autoMax, checkMax: AUTO_END_CHECK_MAX, scanPage: AUTO_END_SCAN_PAGE, budgetMs: PHASE5_BUDGET_MS
    });
  } catch (e) {
    logger.error('cpDaily phase5 outer', { error: (e as Error)?.name ?? 'Error', code: errCode(e) });
    markAutoEndError(report);
  }
  report.autoEndDryRun = !autoWrite;
  // 俱樂部賽事數據對帳（計畫書 v2.1 §3.4-D）：殘留標記、版本落後、成員人數；dryRun 只計數。失敗只記 log、不影響其他項。
  try {
    Object.assign(report, await runClubStatsDaily(deps, opts.dryRun));
  } catch (e) {
    logger.error('cpDaily clubStats', { error: (e as Error)?.name ?? 'Error', code: errCode(e) });
  }
  return report;
}

// ── 第 1、2 項：續跑移除工作（1：queued、2：waiting；共用 250 秒）───────
async function phase12RemovalJobs(
  deps: CpDeps,
  opts: DailyOptions,
  report: DailyReport
): Promise<void> {
  const startMs = deps.now().getTime();
  const limitN = Math.min(opts.max, DAILY_MAX_JOBS);

  // 第 1 項：queued
  try {
    const snap = await readQuery(
      deps, null,
      deps.db.collection('cpRemovalJobs').where('status', '==', 'queued').limit(limitN)
    );
    if (opts.dryRun) {
      report.removalQueued = snap.size;
    } else {
      for (const doc of snap.docs) {
        const elapsed = deps.now().getTime() - startMs;
        if (elapsed >= PHASE12_BUDGET_MS) {
          if (!report.stoppedEarly.includes('removalQueued')) report.stoppedEarly.push('removalQueued');
          break;
        }
        report.removalQueued += 1;
        // （Opus 審 P3-3）每份工作包 try/catch，一份出錯不影響其他份
        try {
          const r = await runRemovalJob(deps, doc.id, {
            maxComps: MAX_COMPS_PER_JOB,
            budgetMs: Math.max(0, PHASE12_BUDGET_MS - elapsed)
          });
          report.removalProcessed += r.processed;
        } catch (e) {
          logger.error('cpDaily phase1 job', {
            job: doc.id.slice(0, 10),
            error: (e as Error)?.name ?? 'Error'
          });
        }
      }
    }
  } catch (e) {
    logger.error('cpDaily phase1 error', { error: (e as Error)?.name ?? 'Error' });
  }

  // 第 2 項：waiting。用 documentId 游標輪替（游標存 cpDailyState/waitingCursor），等值條件＋文件 id 排序只用自動單欄索引；
  // 取代固定拿前 limitN 份：等待可能長達整個賽期，第 limitN+1 份以後會永遠輪不到（Opus 複審 P2-B）。
  try {
    const cursorRef = deps.db.doc('cpDailyState/waitingCursor');
    const cursorSnap = await readDoc(deps, null, cursorRef);
    const after = cursorSnap.exists && typeof cursorSnap.get('after') === 'string' ? (cursorSnap.get('after') as string) : null;
    let q = deps.db.collection('cpRemovalJobs').where('status', '==', 'waiting').orderBy(FieldPath.documentId());
    if (after) q = q.startAfter(after);
    const snap = await readQuery(deps, null, q.limit(limitN));
    if (!opts.dryRun) {
      // 這一頁沒滿＝已到尾端，下次從頭；滿了就記最後一份，下次接著拿
      const last = snap.docs[snap.docs.length - 1];
      if (snap.size < limitN || !last) await cursorRef.set({ after: FieldValue.delete() }, { merge: true });
      else await cursorRef.set({ after: last.id }, { merge: true });
    }
    if (opts.dryRun) {
      report.removalWaiting = snap.size;
    } else {
      for (const doc of snap.docs) {
        const elapsed = deps.now().getTime() - startMs;
        if (elapsed >= PHASE12_BUDGET_MS) {
          if (!report.stoppedEarly.includes('removalWaiting')) report.stoppedEarly.push('removalWaiting');
          break;
        }
        report.removalWaiting += 1;
        // （Opus 審 P3-3）每份工作包 try/catch，一份出錯不影響其他份
        try {
          const r = await runRemovalJob(deps, doc.id, {
            maxComps: MAX_COMPS_PER_JOB,
            budgetMs: Math.max(0, PHASE12_BUDGET_MS - elapsed)
          });
          report.removalProcessed += r.processed;
        } catch (e) {
          logger.error('cpDaily phase2 job', {
            job: doc.id.slice(0, 10),
            error: (e as Error)?.name ?? 'Error'
          });
        }
      }
    }
  } catch (e) {
    logger.error('cpDaily phase2 error', { error: (e as Error)?.name ?? 'Error' });
  }

  // 卡在 error 的工作（單場失敗 3 次）要人工處理：每天回報筆數讓顧問看到（Opus 複審 P3-c）
  try {
    report.removalError = await readCount(
      deps, null, deps.db.collection('cpRemovalJobs').where('status', '==', 'error').count()
    );
  } catch (e) {
    logger.error('cpDaily error-count', { error: (e as Error)?.name ?? 'Error' });
  }
}

// ── 第 3 項：檢舉 180 天清除（設計 §4.7；60 秒）───────────────────────
async function phase3ReportPurge(
  deps: CpDeps,
  opts: DailyOptions,
  report: DailyReport
): Promise<void> {
  const startMs = deps.now().getTime();
  const limitN = Math.min(REPORT_PURGE_BATCH, opts.max);
  try {
    const snap = await readQuery(
      deps, null,
      deps.db.collection('cpReportPurge')
        .where('purgeAt', '<=', Timestamp.fromDate(deps.now()))
        .orderBy('purgeAt')
        .limit(limitN)
    );
    for (const doc of snap.docs) {
      if (deps.now().getTime() - startMs >= PHASE3_BUDGET_MS) {
        if (!report.stoppedEarly.includes('reportPurge')) report.stoppedEarly.push('reportPurge');
        break;
      }
      const cid = doc.get('cid');
      const rid = doc.get('rid');
      if (typeof cid !== 'string' || typeof rid !== 'string') {
        // 資料異常：只算 dropped；非 dryRun 時盡力清掉佇列
        report.reportQueueDropped += 1;
        if (!opts.dryRun) {
          try { await doc.ref.delete(); } catch (e) {
            logger.error('cpDaily phase3 badpurge delete', { error: (e as Error)?.name ?? 'Error' });
          }
        }
        continue;
      }
      const reportRef = deps.db.doc(`competitions/${cid}/reports/${rid}`);

      if (opts.dryRun) {
        // 只讀與計數：讀報告判斷 purged 或 dropped
        try {
          const rSnap = await readDoc(deps, null, reportRef);
          const st = rSnap.exists ? rSnap.get('status') : null;
          if (rSnap.exists && (st === 'resolved' || st === 'dismissed')) report.reportPurged += 1;
          else report.reportQueueDropped += 1;
        } catch (e) {
          logger.error('cpDaily phase3 dryRun', { cid, error: (e as Error)?.name ?? 'Error' });
        }
        continue;
      }

      // 交易內：讀報告＋佇列 → 依 status 清或只丟佇列 → 刪佇列（冪等）
      try {
        const result = await deps.db.runTransaction(async tx => {
          const rSnap = await readDoc(deps, tx, reportRef);
          const pSnap = await readDoc(deps, tx, doc.ref);
          if (!pSnap.exists) return null;
          let kind: 'purged' | 'dropped';
          if (rSnap.exists) {
            const st = rSnap.get('status');
            if (st === 'resolved' || st === 'dismissed') {
              tx.update(reportRef, {
                reporterUid: null,
                detail: null,
                piiClearedAt: FieldValue.serverTimestamp()
              });
              kind = 'purged';
            } else {
              kind = 'dropped';
            }
          } else {
            kind = 'dropped';
          }
          tx.delete(doc.ref);
          return kind;
        });
        if (result === 'purged') report.reportPurged += 1;
        else if (result === 'dropped') report.reportQueueDropped += 1;
      } catch (e) {
        logger.error('cpDaily phase3 error', { cid, error: (e as Error)?.name ?? 'Error' });
      }
    }
  } catch (e) {
    logger.error('cpDaily phase3 outer error', { error: (e as Error)?.name ?? 'Error' });
  }
}

// ── 第 4 項：回填（稽核 expireAt、cpAudits del_、檢舉佇列；共用 90 秒）───
async function phase4Backfill(
  deps: CpDeps,
  opts: DailyOptions,
  report: DailyReport
): Promise<void> {
  // （Opus 審 P3-10）auditBackfill 與 reportBackfill 都是 false 且非 dryRun → 直接略過（不掃描）
  if (!opts.dryRun && !opts.auditBackfill && !opts.reportBackfill) {
    return;
  }
  const startMs = deps.now().getTime();
  const writeAudits = !opts.dryRun && opts.auditBackfill;
  const writeReports = !opts.dryRun && opts.reportBackfill;
  await phase4AuditExpireAt(deps, report, startMs, writeAudits);
  await phase4DelAudits(deps, report, startMs, writeAudits);
  await phase4ReportQueue(deps, report, startMs, writeReports);
}

/**
 * 稽核 expireAt 回填：游標 cpDailyState/auditBackfill 欄位 after。
 * 逐場讀 competitions/{cid}/audits limit 400（分頁 documentId 游標），無 expireAt 者補值。
 * 到底就把 after 清空（下次從頭，已有欄位的會被跳過）。
 * dryRun 或 auditBackfill=false → 只計數、不動游標。
 */
async function phase4AuditExpireAt(
  deps: CpDeps,
  report: DailyReport,
  phase4Start: number,
  writeEnabled: boolean
): Promise<void> {
  const cursorRef = deps.db.doc('cpDailyState/auditBackfill');
  let after = '';
  try {
    const cur = await readDoc(deps, null, cursorRef);
    if (cur.exists && typeof cur.get('after') === 'string') after = cur.get('after') as string;
  } catch (e) {
    logger.error('cpDaily phase4a cursor', { error: (e as Error)?.name ?? 'Error' });
    return;
  }

  let lastScannedCid = after;
  let reachedEnd = false;
  let timeStopped = false;

  try {
    let q = deps.db.collection('competitions').orderBy(FieldPath.documentId()).limit(COMP_PAGE);
    if (after) q = q.startAfter(after);
    const compsSnap = await readQuery(deps, null, q);
    reachedEnd = compsSnap.size < COMP_PAGE;

    for (const compDoc of compsSnap.docs) {
      if (deps.now().getTime() - phase4Start >= PHASE4_BUDGET_MS) { timeStopped = true; break; }
      const cid = compDoc.id;
      const lastMatchAtRaw = compDoc.get('lastMatchAt');
      const lastMatchAtMs = lastMatchAtRaw && typeof (lastMatchAtRaw as { toMillis?: unknown }).toMillis === 'function'
        ? (lastMatchAtRaw as { toMillis(): number }).toMillis()
        : null;

      let compHadBackfill = false;
      let fullyProcessed = true;
      try {
        let auditAfter = '';
        while (true) {
          if (deps.now().getTime() - phase4Start >= PHASE4_BUDGET_MS) {
            timeStopped = true;
            fullyProcessed = false;
            break;
          }
          let aq = deps.db.collection(`competitions/${cid}/audits`)
            .orderBy(FieldPath.documentId()).limit(AUDIT_PAGE);
          if (auditAfter) aq = aq.startAfter(auditAfter);
          const aSnap = await readQuery(deps, null, aq);
          if (aSnap.empty) break;

          const updates: Array<{ ref: DocumentReference; expireAt: Timestamp }> = [];
          for (const aDoc of aSnap.docs) {
            if (aDoc.get('expireAt') != null) continue;
            const atRaw = aDoc.get('at');
            const atMs = atRaw && typeof (atRaw as { toMillis?: unknown }).toMillis === 'function'
              ? (atRaw as { toMillis(): number }).toMillis()
              : deps.now().getTime();
            report.auditBackfillDocs += 1;
            compHadBackfill = true;
            if (writeEnabled) {
              updates.push({
                ref: aDoc.ref,
                expireAt: Timestamp.fromMillis(auditExpireAtMs(atMs, lastMatchAtMs))
              });
            }
          }
          if (writeEnabled) {
            for (const u of updates) {
              try { await u.ref.update({ expireAt: u.expireAt }); } catch (e) {
                logger.error('cpDaily phase4a write', { cid, error: (e as Error)?.name ?? 'Error' });
              }
            }
          }
          const lastDoc = aSnap.docs[aSnap.docs.length - 1];
          if (lastDoc) auditAfter = lastDoc.id;
          if (aSnap.size < AUDIT_PAGE) break;
        }
      } catch (e) {
        fullyProcessed = false;
        logger.error('cpDaily phase4a audits', { cid, error: (e as Error)?.name ?? 'Error' });
      }

      if (fullyProcessed) {
        lastScannedCid = cid;
        if (compHadBackfill) report.auditBackfillComps += 1;
      }
      if (timeStopped) break;
    }
  } catch (e) {
    logger.error('cpDaily phase4a scan', { error: (e as Error)?.name ?? 'Error' });
  }

  if (timeStopped && !report.stoppedEarly.includes('auditBackfill')) {
    report.stoppedEarly.push('auditBackfill');
  }

  if (writeEnabled) {
    const update: Record<string, unknown> = {};
    if (timeStopped) {
      if (lastScannedCid) update.after = lastScannedCid;
    } else if (reachedEnd) {
      update.after = FieldValue.delete();
    } else if (lastScannedCid) {
      update.after = lastScannedCid;
    }
    if (Object.keys(update).length > 0) {
      try { await cursorRef.set(update, { merge: true }); } catch (e) {
        logger.error('cpDaily phase4a cursorwrite', { error: (e as Error)?.name ?? 'Error' });
      }
    }
  }
}

/**
 * cpAudits/del_ 回填：游標 cpDailyState/auditBackfill 欄位 delAfter。
 * 查 cpAudits 中 id 於 ['del_','dem_') 範圍、無 expireAt 者補 deleteAuditExpireAtMs(at)。
 * dryRun 或 auditBackfill=false → 只計數、不動游標。筆數累到 auditBackfillDocs。
 */
async function phase4DelAudits(
  deps: CpDeps,
  report: DailyReport,
  phase4Start: number,
  writeEnabled: boolean
): Promise<void> {
  const cursorRef = deps.db.doc('cpDailyState/auditBackfill');
  let delAfter = '';
  try {
    const cur = await readDoc(deps, null, cursorRef);
    if (cur.exists && typeof cur.get('delAfter') === 'string') delAfter = cur.get('delAfter') as string;
  } catch (e) {
    logger.error('cpDaily phase4b cursor', { error: (e as Error)?.name ?? 'Error' });
    return;
  }

  let lastScannedId = delAfter;
  let reachedEnd = false;
  let timeStopped = false;

  try {
    while (true) {
      if (deps.now().getTime() - phase4Start >= PHASE4_BUDGET_MS) { timeStopped = true; break; }
      let q = deps.db.collection('cpAudits')
        .where(FieldPath.documentId(), '>=', 'del_')
        .where(FieldPath.documentId(), '<', 'dem_')
        .orderBy(FieldPath.documentId())
        .limit(AUDIT_PAGE);
      if (lastScannedId) q = q.startAfter(lastScannedId);
      const snap = await readQuery(deps, null, q);
      if (snap.empty) { reachedEnd = true; break; }

      const updates: Array<{ ref: DocumentReference; expireAt: Timestamp }> = [];
      for (const d of snap.docs) {
        if (d.get('expireAt') != null) continue;
        const atRaw = d.get('at');
        const atMs = atRaw && typeof (atRaw as { toMillis?: unknown }).toMillis === 'function'
          ? (atRaw as { toMillis(): number }).toMillis()
          : deps.now().getTime();
        report.auditBackfillDocs += 1;
        if (writeEnabled) {
          updates.push({ ref: d.ref, expireAt: Timestamp.fromMillis(deleteAuditExpireAtMs(atMs)) });
        }
      }
      if (writeEnabled) {
        for (const u of updates) {
          try { await u.ref.update({ expireAt: u.expireAt }); } catch (e) {
            logger.error('cpDaily phase4b write', { error: (e as Error)?.name ?? 'Error' });
          }
        }
      }
      const lastDoc = snap.docs[snap.docs.length - 1];
      if (lastDoc) lastScannedId = lastDoc.id;
      if (snap.size < AUDIT_PAGE) { reachedEnd = true; break; }
    }
  } catch (e) {
    logger.error('cpDaily phase4b scan', { error: (e as Error)?.name ?? 'Error' });
  }

  if (timeStopped && !report.stoppedEarly.includes('auditBackfill')) {
    report.stoppedEarly.push('auditBackfill');
  }

  if (writeEnabled) {
    const update: Record<string, unknown> = {};
    if (timeStopped) {
      if (lastScannedId) update.delAfter = lastScannedId;
    } else if (reachedEnd) {
      update.delAfter = FieldValue.delete();
    } else if (lastScannedId) {
      update.delAfter = lastScannedId;
    }
    if (Object.keys(update).length > 0) {
      try { await cursorRef.set(update, { merge: true }); } catch (e) {
        logger.error('cpDaily phase4b cursorwrite', { error: (e as Error)?.name ?? 'Error' });
      }
    }
  }
}

/**
 * 檢舉佇列回填：游標 cpDailyState/reportBackfill 欄位 after。
 * 逐場讀 competitions/{cid}/reports 中 status in ['resolved','dismissed']，沒有對應 cpReportPurge 文件的補一份。
 * dryRun 或 reportBackfill=false → 只計數、不動游標。
 *
 * （Opus 審 P3-1）跳過已有 piiClearedAt 的報告（已清過就不再補回佇列，避免無限循環）；
 * 每場 reports 查詢改成 documentId 游標分頁（每頁 REPORT_PAGE）；整體受 phase4 時間預算限制。
 */
async function phase4ReportQueue(
  deps: CpDeps,
  report: DailyReport,
  phase4Start: number,
  writeEnabled: boolean
): Promise<void> {
  const cursorRef = deps.db.doc('cpDailyState/reportBackfill');
  let after = '';
  try {
    const cur = await readDoc(deps, null, cursorRef);
    if (cur.exists && typeof cur.get('after') === 'string') after = cur.get('after') as string;
  } catch (e) {
    logger.error('cpDaily phase4c cursor', { error: (e as Error)?.name ?? 'Error' });
    return;
  }

  let lastScannedCid = after;
  let reachedEnd = false;
  let timeStopped = false;

  try {
    let q = deps.db.collection('competitions').orderBy(FieldPath.documentId()).limit(COMP_PAGE);
    if (after) q = q.startAfter(after);
    const compsSnap = await readQuery(deps, null, q);
    reachedEnd = compsSnap.size < COMP_PAGE;

    for (const compDoc of compsSnap.docs) {
      if (deps.now().getTime() - phase4Start >= PHASE4_BUDGET_MS) { timeStopped = true; break; }
      const cid = compDoc.id;
      let fullyProcessed = true;
      let reportAfter = '';
      try {
        while (true) {
          if (deps.now().getTime() - phase4Start >= PHASE4_BUDGET_MS) {
            timeStopped = true;
            fullyProcessed = false;
            break;
          }
          // （Opus 審 P3-1）documentId 游標分頁
          let rq = deps.db.collection(`competitions/${cid}/reports`)
            .where('status', 'in', ['resolved', 'dismissed'])
            .orderBy(FieldPath.documentId())
            .limit(REPORT_PAGE);
          if (reportAfter) rq = rq.startAfter(reportAfter);
          const rSnap = await readQuery(deps, null, rq);
          if (rSnap.empty) break;

          for (const rDoc of rSnap.docs) {
            if (deps.now().getTime() - phase4Start >= PHASE4_BUDGET_MS) {
              timeStopped = true;
              fullyProcessed = false;
              break;
            }
            // （Opus 審 P3-1）已清過的報告跳過
            if (rDoc.get('piiClearedAt') != null) continue;
            const rid = rDoc.id;
            const purgeRef = deps.db.doc(`cpReportPurge/${cid}_${rid}`);
            let existsAlready = false;
            try {
              const pSnap = await readDoc(deps, null, purgeRef);
              existsAlready = pSnap.exists;
            } catch (e) {
              logger.error('cpDaily phase4c purgecheck', { cid, error: (e as Error)?.name ?? 'Error' });
              continue;
            }
            if (existsAlready) continue;

            report.reportBackfillDocs += 1;
            if (writeEnabled) {
              const reviewedAt = rDoc.get('reviewedAt') ?? rDoc.get('lastAt');
              const reviewedAtMs = reviewedAt && typeof (reviewedAt as { toMillis?: unknown }).toMillis === 'function'
                ? (reviewedAt as { toMillis(): number }).toMillis()
                : deps.now().getTime();
              try {
                await purgeRef.set(
                  { cid, rid, purgeAt: Timestamp.fromMillis(reportPurgeAtMs(reviewedAtMs)) },
                  { merge: true }
                );
              } catch (e) {
                logger.error('cpDaily phase4c write', { cid, error: (e as Error)?.name ?? 'Error' });
              }
            }
          }
          if (timeStopped) break;
          reportAfter = rSnap.docs[rSnap.docs.length - 1]!.id;
          if (rSnap.size < REPORT_PAGE) break;
        }
      } catch (e) {
        fullyProcessed = false;
        logger.error('cpDaily phase4c comp', { cid, error: (e as Error)?.name ?? 'Error' });
      }

      if (fullyProcessed) lastScannedCid = cid;
      if (timeStopped) break;
    }
  } catch (e) {
    logger.error('cpDaily phase4c scan', { error: (e as Error)?.name ?? 'Error' });
  }

  if (timeStopped && !report.stoppedEarly.includes('reportBackfill')) {
    report.stoppedEarly.push('reportBackfill');
  }

  if (writeEnabled) {
    const update: Record<string, unknown> = {};
    if (timeStopped) {
      // 被時間預算中斷：有往前掃才推進游標；一場都沒掃完就不動（拿掉沒人設定的 phase4cNoProgress 死碼，Opus 複審 P3-e）
      if (lastScannedCid && lastScannedCid !== after) update.after = lastScannedCid;
    } else if (reachedEnd) {
      update.after = FieldValue.delete();
    } else if (lastScannedCid) {
      update.after = lastScannedCid;
    }
    if (Object.keys(update).length > 0) {
      try { await cursorRef.set(update, { merge: true }); } catch (e) {
        logger.error('cpDaily phase4c cursorwrite', { error: (e as Error)?.name ?? 'Error' });
      }
    }
  }
}
