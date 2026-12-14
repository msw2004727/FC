"use strict";
/**
 * 操作／錯誤／經驗值紀錄滿 180 天自動刪除（隱私權政策承諾；顧問 §3.1732 做法丙）。
 *
 * - 範圍：operationLogs、errorLogs、expLogs、teamExpLogs（主庫）。依 createdAt（Timestamp）判斷是否到期。
 * - 模式寫死在 LOG_RETENTION_MODE：「count」只統計、「delete」真刪。切換＝改這個常數並另外部署一次；
 *   不讀任何正式環境的旗標或文件欄位。index.js 掛載時不得傳 mode（mode／now 參數只給單元測試）。
 * - 護欄：cutoff 必須早於 now − 179 天；每集合每次最多 LOG_RETENTION_MAX_PER_COLLECTION 筆；有時間預算；
 *   依 createdAt 由舊到新；查詢階段任何查詢失敗就整批不刪；log 只記計數與最舊日期。
 * - 只統計模式另回報 errorLogs 的 createdAt 型別分布（只計數，不記任何欄位值）。
 */

const LOG_RETENTION_MODE = "count";
const LOG_RETENTION_DAYS = 180;
const LOG_RETENTION_MIN_AGE_DAYS = 179;
const LOG_RETENTION_COLLECTIONS = Object.freeze(["operationLogs", "errorLogs", "expLogs", "teamExpLogs"]);
const LOG_RETENTION_MAX_PER_COLLECTION = 5000;
const LOG_RETENTION_PAGE_SIZE = 400;
const LOG_RETENTION_TIME_BUDGET_MS = 420 * 1000;
const ERROR_LOG_TYPE_SCAN_PAGE_SIZE = 500;
const ERROR_LOG_TYPE_SCAN_MAX = 20000;

const LOG_RETENTION_OPTIONS = Object.freeze({
  region: "asia-east1", schedule: "40 3 * * *", timeZone: "Asia/Taipei",
  memory: "256MiB", timeoutSeconds: 540, minInstances: 0, maxInstances: 1, retryCount: 0,
});

const DAY_MS = 24 * 60 * 60 * 1000;
const LOG_RUN = "[cleanupLogRetention] run";
const LOG_ABORT = "[cleanupLogRetention] aborted";

function safeErrorCode(error) {
  const code = error && error.code;
  if (typeof code === "number" && Number.isFinite(code)) return String(code);
  if (typeof code === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(code)) return code;
  return "unknown";
}

function computeCutoffMs(nowMs) {
  return nowMs - LOG_RETENTION_DAYS * DAY_MS;
}

/** cutoff 必須是有限數字，且早於 now − 179 天；否則丟錯（不查、不刪）。 */
function assertCutoffSafe(cutoffMs, nowMs) {
  const latestAllowed = nowMs - LOG_RETENTION_MIN_AGE_DAYS * DAY_MS;
  if (!Number.isFinite(cutoffMs) || !Number.isFinite(nowMs) || !(cutoffMs < latestAllowed)) {
    throw Object.assign(new Error("log retention cutoff guard"), { code: "cutoff_guard" });
  }
}

function classifyCreatedAt(value) {
  if (value === undefined) return "missing";
  if (typeof value === "string") return "string";
  if (typeof value === "number") return "number";
  if (value && typeof value.toMillis === "function") return "timestamp";
  return "other";
}

function utcDate(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : null;
}

function createCleanupLogRetentionHandler({ db, FieldPath, logger, now = () => Date.now(), mode = LOG_RETENTION_MODE }) {
  return async function cleanupLogRetention() {
    const startMs = now();
    const overBudget = () => now() - startMs >= LOG_RETENTION_TIME_BUDGET_MS;

    if (mode !== "count" && mode !== "delete") {
      logger.error(LOG_ABORT, { reason: "invalid_mode" });
      throw Object.assign(new Error("log retention invalid mode"), { code: "invalid_mode" });
    }
    const cutoffMs = computeCutoffMs(startMs);
    try {
      assertCutoffSafe(cutoffMs, startMs);
    } catch (err) {
      logger.error(LOG_ABORT, { reason: "cutoff_guard" });
      throw err;
    }
    const cutoffDate = new Date(cutoffMs);

    // ── 查詢階段：四個集合全部查完才進刪除；任何查詢失敗整批不刪 ──
    const collections = {};
    const selectedRefs = {};
    let budgetExhausted = false;
    for (const name of LOG_RETENTION_COLLECTIONS) {
      const stat = { eligible: 0, selected: 0, deleted: 0, skippedGuard: 0, capped: false, oldestDate: null };
      collections[name] = stat;
      selectedRefs[name] = [];
      try {
        const expired = db.collection(name).where("createdAt", "<", cutoffDate);
        stat.eligible = (await expired.count().get()).data().count;
        let last = null;
        while (selectedRefs[name].length < LOG_RETENTION_MAX_PER_COLLECTION) {
          if (overBudget()) { budgetExhausted = true; break; }
          const room = LOG_RETENTION_MAX_PER_COLLECTION - selectedRefs[name].length;
          let page = expired.orderBy("createdAt", "asc").select("createdAt")
            .limit(Math.min(LOG_RETENTION_PAGE_SIZE, room));
          if (last) page = page.startAfter(last);
          const snap = await page.get();
          if (!snap.docs.length) break;
          for (const docSnap of snap.docs) {
            const createdAt = (docSnap.data() || {}).createdAt;
            const ms = classifyCreatedAt(createdAt) === "timestamp" ? createdAt.toMillis() : NaN;
            if (!(ms < cutoffMs)) { stat.skippedGuard += 1; continue; }
            if (stat.oldestDate === null) stat.oldestDate = utcDate(ms);
            selectedRefs[name].push(docSnap.ref);
          }
          last = snap.docs[snap.docs.length - 1];
          if (snap.docs.length < Math.min(LOG_RETENTION_PAGE_SIZE, room)) break;
        }
        stat.selected = selectedRefs[name].length;
        stat.capped = stat.eligible > stat.selected;
      } catch (err) {
        logger.error(LOG_ABORT, { reason: "query_failed", collection: name, code: safeErrorCode(err) });
        throw err;
      }
    }

    // ── 只統計模式：errorLogs 的 createdAt 型別分布（只計數，不記任何欄位值） ──
    let errorLogsCreatedAt;
    if (mode === "count") {
      errorLogsCreatedAt = {
        scanned: 0, timestamp: 0, missing: 0, string: 0, number: 0, other: 0,
        nonTimestampWithClientTimeIso: 0, truncated: false, failed: false,
      };
      try {
        let last = null;
        for (;;) {
          if (errorLogsCreatedAt.scanned >= ERROR_LOG_TYPE_SCAN_MAX || overBudget()) {
            errorLogsCreatedAt.truncated = true;
            break;
          }
          let page = db.collection("errorLogs").orderBy(FieldPath.documentId())
            .select("createdAt", "clientTimeIso").limit(ERROR_LOG_TYPE_SCAN_PAGE_SIZE);
          if (last) page = page.startAfter(last);
          const snap = await page.get();
          for (const docSnap of snap.docs) {
            const data = docSnap.data() || {};
            const kind = classifyCreatedAt(data.createdAt);
            errorLogsCreatedAt[kind] += 1;
            errorLogsCreatedAt.scanned += 1;
            if (kind !== "timestamp" && data.clientTimeIso !== undefined) {
              errorLogsCreatedAt.nonTimestampWithClientTimeIso += 1;
            }
          }
          if (snap.docs.length < ERROR_LOG_TYPE_SCAN_PAGE_SIZE) break;
          last = snap.docs[snap.docs.length - 1];
        }
      } catch (err) {
        errorLogsCreatedAt.failed = true;
        logger.warn("[cleanupLogRetention] errorLogs type scan failed", { code: safeErrorCode(err) });
      }
    }

    // ── 真刪模式：依集合、每 LOG_RETENTION_PAGE_SIZE 筆一個 batch ──
    if (mode === "delete") {
      for (const name of LOG_RETENTION_COLLECTIONS) {
        const refs = selectedRefs[name];
        for (let i = 0; i < refs.length; i += LOG_RETENTION_PAGE_SIZE) {
          if (overBudget()) { budgetExhausted = true; break; }
          const chunk = refs.slice(i, i + LOG_RETENTION_PAGE_SIZE);
          const batch = db.batch();
          chunk.forEach((ref) => batch.delete(ref));
          try {
            await batch.commit();
          } catch (err) {
            logger.error(LOG_ABORT, {
              reason: "delete_failed",
              collection: name,
              code: safeErrorCode(err),
              deletedSoFar: Object.fromEntries(LOG_RETENTION_COLLECTIONS.map((n) => [n, collections[n].deleted])),
            });
            throw err;
          }
          collections[name].deleted += chunk.length;
        }
        if (budgetExhausted) break;
      }
    }

    const summary = {
      mode,
      retentionDays: LOG_RETENTION_DAYS,
      cutoffDate: utcDate(cutoffMs),
      collections,
      budgetExhausted,
      durationMs: now() - startMs,
    };
    if (errorLogsCreatedAt) summary.errorLogsCreatedAt = errorLogsCreatedAt;
    logger.info(LOG_RUN, summary);
    return summary;
  };
}

module.exports = {
  LOG_RETENTION_MODE,
  LOG_RETENTION_DAYS,
  LOG_RETENTION_MIN_AGE_DAYS,
  LOG_RETENTION_COLLECTIONS,
  LOG_RETENTION_MAX_PER_COLLECTION,
  LOG_RETENTION_PAGE_SIZE,
  LOG_RETENTION_TIME_BUDGET_MS,
  ERROR_LOG_TYPE_SCAN_MAX,
  LOG_RETENTION_OPTIONS,
  computeCutoffMs,
  assertCutoffSafe,
  classifyCreatedAt,
  createCleanupLogRetentionHandler,
};
