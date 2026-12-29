"use strict";

// 後台營運、使用分析與廣告成效的期間查詢。只讀彙總文件，不寫任何資料。
// 順序固定：登入 → 頻率 → 輸入形狀 → 權限（每次都查）→ 日期 → 版本 → 暫存 → 計算。

const { addDaysKey } = require("./ops-ltv-report");
const { createRateLimiter } = require("./line-login-handoff");
const {
  buildPeriodBlock,
  dateKeyToDocId,
  decoratePeriod,
  docIdToDateKey,
  resolveAsOf,
} = require("./ops-rollup-core");
const { OPS_ALL_START } = require("./ops-insights-core");
const { accumulateWindow, buildWindow } = require("./usage-rollup-core");
const { addEntries, buildEntryWindow } = require("./entry-results");
const { safeCode } = require("./usage-push-stats");
const {
  USAGE_ADS_START_DATE,
  USAGE_COLLECTIONS,
  USAGE_HEALTH_DOC_ID,
  USAGE_RETENTION_DAYS,
  USAGE_START_DATE,
} = require("./usage-config");

const DASHBOARD_RANGE_OPTIONS = Object.freeze({
  region: "asia-east1",
  memory: "512MiB",
  timeoutSeconds: 60,
  minInstances: 0,
  maxInstances: 2,
  concurrency: 10,
});

const PAGES = Object.freeze({
  ops: "admin.dashboard.entry", usage: "admin.usage.entry", ads: "admin.ads.entry",
});
const FIRST_DAY = Object.freeze({ ops: OPS_ALL_START, usage: USAGE_START_DATE, ads: USAGE_ADS_START_DATE });
const NOSHOW = "activity.view_noshow";
const LIMIT_PER_MINUTE = 10;
const MAX_DAYS = 365;
const CACHE_MAX = 20;
const CACHE_TTL_MS = 10 * 60 * 1000;
const TOTALS_ONLY_BELOW_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

function isPlainObject(value) {
  if (!value || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isRealDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && addDaysKey(value, 0) === value;
}

function inclusiveDays(start, end) {
  return Math.round((Date.parse(end) - Date.parse(start)) / DAY_MS) + 1;
}

function createDashboardRangeHandler({
  db, FieldPath, HttpsError, getCallerAccessContext, logger, now = Date.now, limiter,
} = {}) {
  const bucket = limiter || createRateLimiter({ limit: LIMIT_PER_MINUTE, now });
  // 每個執行個體一份。只放遮罩後的結果（JSON 字串），不放呼叫者與權限。
  const cache = new Map();

  function fail(code, reason, extra = {}) {
    throw new HttpsError(code, reason, { reason, ...extra });
  }

  function cacheGet(key) {
    const entry = cache.get(key);
    if (!entry) return undefined;
    cache.delete(key);
    if (now() - entry.at >= CACHE_TTL_MS) return undefined;
    cache.set(key, entry);
    return entry;
  }

  function cacheSet(key, entry) {
    if (!cache.has(key) && cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(key, entry);
  }

  async function readVersion(page, counter) {
    const ref = page === "ops"
      ? db.collection("opsSummary").doc("latest")
      : db.collection(USAGE_COLLECTIONS.health).doc(USAGE_HEALTH_DOC_ID);
    const snap = await ref.get();
    counter.reads += 1;
    const data = snap.exists ? snap.data() || {} : {};
    const lastDay = page === "ops" ? data.asOf : data.lastDate;
    const version = page === "ops" ? data.generatedAt?.toMillis?.() : data.lastDate;
    if (!lastDay || !version) fail("failed-precondition", "not_ready");
    return { version, lastDay };
  }

  async function readRange(collection, fromId, toId, counter, fields = []) {
    const source = db.collection(collection);
    const snap = await (fields.length ? source.select(...fields) : source)
      .where(FieldPath.documentId(), ">=", fromId)
      .where(FieldPath.documentId(), "<=", toId)
      .get();
    counter.reads += snap.size || 0;
    return snap.docs;
  }

  async function computeOps(from, end, counter) {
    let prevStart = addDaysKey(from, -inclusiveDays(from, end));
    let prevEnd = addDaysKey(from, -1);
    if (prevStart < OPS_ALL_START) {
      prevStart = "";
      prevEnd = "";
    }
    const readByDate = async (collection) => {
      const docs = await readRange(collection, dateKeyToDocId(prevStart || from), dateKeyToDocId(end), counter);
      const byDate = {};
      docs.forEach((doc) => {
        const dateKey = docIdToDateKey(doc.id);
        if (dateKey) byDate[dateKey] = doc.data() || {};
      });
      return byDate;
    };
    // 任何一步算失敗：這次照給，但不進暫存，重查時重算。資料本來就缺的 null 不經過這裡。
    let failed = false;
    const onError = (step, err) => {
      failed = true;
      logger.warn("[dashboardRange]", { page: "ops", step, code: safeCode(err) });
    };
    const dailyByDate = await readByDate("opsDailyStats");
    let participantByDate = null;
    try {
      participantByDate = await readByDate("opsParticipantDays");
    } catch (err) {
      onError("participants", err);
    }
    const result = buildPeriodBlock({ dailyByDate, start: from, end, prevStart, prevEnd });
    decoratePeriod(result, { dailyByDate, participantByDate, withRange: true, onError });
    return { main: { block: result.block }, noshow: result.noshow, cacheable: !failed };
  }

  async function computeUsage(from, end, counter) {
    const days = inclusiveDays(from, end);
    let prevStart = addDaysKey(from, -days);
    let prevEnd = addDaysKey(from, -1);
    // 上一期早於第一天：和營運一樣，當作沒有上一期
    if (prevStart < USAGE_START_DATE) {
      prevStart = "";
      prevEnd = "";
    }
    const docs = await readRange(USAGE_COLLECTIONS.daily, prevStart || from, end, counter);
    const dailyByDate = new Map(docs.map((doc) => [doc.id, doc.data()]));
    const sums = accumulateWindow({
      dailyByDate, curStart: from, curEnd: end, prevStart, prevEnd,
    });
    const window = buildWindow({
      ...sums,
      days,
      asOf: end,
      start: from,
      end,
      includeStaff: false,
      totalsOnly: days < TOTALS_ONLY_BELOW_DAYS,
    });
    return { main: { window }, noshow: null };
  }

  // 只讀每日文件的 ads 與 missing 欄，使用分析的次數不載入；只回整段合計，不回逐日。
  // 天數寫法和使用分析相同：days＝整段天數，curDays＝有資料的天數；標記 missing 或文件不存在都不算有資料。
  async function computeAds(from, end, counter) {
    const docs = await readRange(USAGE_COLLECTIONS.daily, from, end, counter, ["ads", "missing"]);
    const present = docs.map((doc) => doc.data() || {}).filter((data) => data.missing !== true);
    const entries = {};
    present.forEach((data) => addEntries(entries, data.ads));
    const window = buildEntryWindow({
      start: from, end, days: inclusiveDays(from, end), curDays: present.length, entries,
    });
    return { main: { window }, noshow: null };
  }

  const COMPUTE = { ops: computeOps, usage: computeUsage, ads: computeAds };

  async function answer(request, page, start, end, startedAt) {
    // 每次都查，不快取；丟錯走下面的 internal，不可當成有權限
    const access = await getCallerAccessContext(request);
    if (access.hasPermission(PAGES[page]) !== true) fail("permission-denied", "no_permission");
    const mayNoShow = page === "ops" && access.hasPermission(NOSHOW) === true;

    if (!isRealDate(start) || !isRealDate(end)) fail("invalid-argument", "bad_date");
    if (start > end) fail("out-of-range", "order");
    const first = FIRST_DAY[page];
    // 廣告成效還沒開始計次的日子，不必看彙總到哪一天
    if (page === "ads" && end < first) fail("out-of-range", "before_data", { firstDay: first });
    const yesterday = resolveAsOf(now());
    if (end > yesterday) fail("out-of-range", "future", { lastDay: yesterday });
    if (inclusiveDays(start, end) > MAX_DAYS) fail("out-of-range", "too_long");

    const counter = { reads: 0 };
    const { version, lastDay } = await readVersion(page, counter);
    // 凌晨還沒彙總時，昨天還沒有資料
    if (end > lastDay) fail("out-of-range", "future", { lastDay });

    if (end < first) fail("out-of-range", "before_data", { firstDay: first });
    const from = start < first ? first : start;
    // 少留 1 天，避開 TTL 正在刪的那天
    if (page !== "ops" && from < addDaysKey(yesterday, -(USAGE_RETENTION_DAYS.daily - 2))) {
      fail("out-of-range", "expired");
    }

    // 權限通過才看暫存
    const key = `${page}_${start}_${end}_${version}`;
    let entry = cacheGet(key);
    const hit = entry !== undefined;
    if (!hit) {
      const computed = await COMPUTE[page](from, end, counter);
      entry = {
        at: now(),
        main: JSON.stringify({
          v: 1, page, asOf: lastDay, requested: { start, end }, clamped: from !== start, ...computed.main,
        }),
        noshow: computed.noshow ? JSON.stringify(computed.noshow) : null,
      };
      if (computed.cacheable !== false) cacheSet(key, entry);
    }
    logger.info("[dashboardRange]", {
      page, days: inclusiveDays(from, end), hit, reads: counter.reads, ms: now() - startedAt,
    });
    const response = JSON.parse(entry.main);
    if (mayNoShow && entry.noshow) response.noshow = JSON.parse(entry.noshow);
    return response;
  }

  // 審查帳號由外層 onCall 的預設包裝擋下，不會走到這裡
  return async function getDashboardRange(request) {
    const startedAt = now();
    const uid = request?.auth?.uid;
    if (!uid) fail("unauthenticated", "sign_in");
    // 格式錯的請求也計次
    if (!bucket.hit(uid)) fail("resource-exhausted", "rate");

    const data = request.data;
    if (!isPlainObject(data)) fail("invalid-argument", "bad_request");
    if (Object.keys(data).sort().join() !== "end,page,start") fail("invalid-argument", "bad_request");
    const { page, start, end } = data;
    if (typeof page !== "string" || !Object.hasOwn(PAGES, page)
      || typeof start !== "string" || typeof end !== "string") {
      fail("invalid-argument", "bad_request");
    }

    try {
      return await answer(request, page, start, end, startedAt);
    } catch (err) {
      if (err instanceof HttpsError) throw err;
      logger.error("[dashboardRange]", { page, code: safeCode(err) });
      return fail("internal", "read_failed");
    }
  };
}

module.exports = {
  DASHBOARD_RANGE_OPTIONS,
  createDashboardRangeHandler,
};
