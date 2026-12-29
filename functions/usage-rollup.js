"use strict";

const { addEntries } = require("./entry-results");
const {
  USAGE_ADS_START_DATE,
  USAGE_START_DATE,
  USAGE_COLLECTIONS,
  USAGE_HEALTH_DOC_ID,
  USAGE_SHARD_COUNT,
  USAGE_BACKFILL_DAYS,
  USAGE_WINDOW_DAYS,
  USAGE_STAFF_WINDOWS,
  USAGE_PUSH_START_DATE,
  USAGE_RETENTION_DAYS,
} = require("./usage-config");
const { addDaysKey } = require("./ops-ltv-report");
const { enumerateDateKeys, resolveAsOf } = require("./ops-rollup-core");
const {
  emptyTotals,
  addTotals,
  accumulateWindow,
  buildWindow,
  sumUnits,
  evaluateDataAlerts,
  evaluateStall,
} = require("./usage-rollup-core");
const { sendUsageAlert } = require("./usage-alert");
const { countDevices, countDelivery, safeCode } = require("./usage-push-stats");

const DAY_MS = 86400000;
const MISSING_LOOKBACK_DAYS = 180;
// 推播佇列只留 7 天：往回查 6 天（含 asOf），更早的佇列可能已被清掉一部分
const PUSH_LOOKBACK_DAYS = 6;
const PUSH_SIDES = ["web", "iosApp"];

function dayStartMs(key) {
  return Date.parse(`${key}T00:00:00+08:00`);
}

function positiveInt(v) {
  return Number.isInteger(v) && v > 0 ? v : 0;
}

async function runUsageRollup({
  db,
  FieldValue,
  Timestamp,
  nowMs = Date.now(),
  startDate = USAGE_START_DATE,
  pushStartDate = USAGE_PUSH_START_DATE,
  adsStartDate = USAGE_ADS_START_DATE,
  collections = USAGE_COLLECTIONS,
  logger = console,
} = {}) {
  const healthRef = db.collection(collections.health).doc(USAGE_HEALTH_DOC_ID);
  const healthSnap = await healthRef.get();
  const health = healthSnap.exists ? healthSnap.data() : {};
  await healthRef.set({ lastRunAt: FieldValue.serverTimestamp() }, { merge: true });

  const asOf = resolveAsOf(nowMs);
  // 未打開、昨天早於起始日、或 lastDate 已超過昨天都不做。
  if (!startDate || asOf < startDate) return;
  if (health.lastDate && health.lastDate > asOf) return;

  function dailyExpiresAt(key) {
    return Timestamp.fromMillis(dayStartMs(key) + USAGE_RETENTION_DAYS.daily * DAY_MS);
  }

  async function createIfAbsent(ref, doc) {
    try {
      await ref.create(doc);
    } catch (err) {
      // 已存在代表那天有資料，絕不可蓋掉。
      if (err && (err.code === 6 || err.code === "already-exists")) return;
      throw err;
    }
  }

  async function writeMissingDaily(key) {
    await createIfAbsent(db.collection(collections.daily).doc(key), {
      date: key,
      missing: true,
      expiresAt: dailyExpiresAt(key),
      computedAt: FieldValue.serverTimestamp(),
    });
  }

  async function aggregateDaily(key) {
    const refs = [];
    for (let i = 0; i < USAGE_SHARD_COUNT; i += 1) {
      refs.push(db.collection(collections.shards).doc(`${key}_${i}`));
    }
    const snaps = await db.getAll(...refs);
    const totals = emptyTotals();
    // 廣告進站次數另外加總、另存一欄，不進 totals
    const ads = {};
    for (const snap of snaps) {
      if (!snap || !snap.exists) continue;
      const data = snap.data();
      addTotals(totals, data);
      if (key >= adsStartDate) addEntries(ads, data.ads);
    }
    const dailyRef = db.collection(collections.daily).doc(key);
    const doc = {
      date: key,
      s: totals.s,
      t: totals.t,
      staff: totals.staff,
      ...(Object.keys(ads).length > 0 ? { ads } : {}),
      expiresAt: dailyExpiresAt(key),
      computedAt: FieldValue.serverTimestamp(),
    };
    if (snaps.some((snap) => snap.exists)) await dailyRef.set(doc);
    // 沒有任何分片：寫全 0，但不蓋掉已算好的資料（例如分片被誤刪後重跑）
    else await createIfAbsent(dailyRef, doc);
  }

  // 補算推播送達：只查缺的那邊；任何失敗都不影響彙總與 lastDate
  async function fillPushStats(dailyByDate) {
    if (!pushStartDate) return;
    for (const d of enumerateDateKeys(addDaysKey(asOf, -(PUSH_LOOKBACK_DAYS - 1)), asOf)) {
      const data = dailyByDate.get(d);
      if (d < pushStartDate || !data || data.missing === true) continue;
      for (const side of PUSH_SIDES) {
        if (data.push && data.push[side]) continue;
        let result = null;
        try {
          result = await countDelivery({ db, dateKey: d, side });
        } catch (err) {
          logger.warn("[usagePush]", side, safeCode(err));
        }
        try {
          await db.collection(collections.daily).doc(d).set({ push: { [side]: result } }, { merge: true });
          data.push = { ...data.push, [side]: result };
        } catch (err) {
          logger.warn("[usagePush]", side, safeCode(err));
        }
      }
    }
  }

  const recentStart = addDaysKey(asOf, -6);
  const alertStart = addDaysKey(asOf, -7);
  const alertEnd = addDaysKey(asOf, -1);
  const batchesByDay = new Map();
  const alertRecent = [];
  let yData = null;
  let yHealth = { batches: 0, dropped: 0, unknown: 0, bad: 0 };
  let yUnits = 0;

  try {
    const beginRaw = health.lastDate ? addDaysKey(health.lastDate, 1) : startDate;
    const begin = beginRaw > startDate ? beginRaw : startDate;
    if (begin <= asOf) {
      const recentCutoff = addDaysKey(asOf, -(USAGE_BACKFILL_DAYS - 1));
      const missingCutoff = addDaysKey(asOf, -MISSING_LOOKBACK_DAYS);
      for (const d of enumerateDateKeys(begin, asOf)) {
        if (d < recentCutoff) {
          if (d >= missingCutoff) await writeMissingDaily(d);
        } else {
          await aggregateDaily(d);
        }
      }
    }

    // 逐份讀。各區間與「全部」共用同一份讀到的內容。
    const dailyByDate = new Map();
    for (const d of enumerateDateKeys(startDate, asOf)) {
      const snap = await db.collection(collections.daily).doc(d).get();
      if (snap.exists) dailyByDate.set(d, snap.data());
    }
    await fillPushStats(dailyByDate);

    for (const [d, data] of dailyByDate) {
      const present = !!(data && data.missing !== true);
      if (d === asOf && present) {
        yData = data;
        yUnits = sumUnits(data);
      }
      if (d >= recentStart) {
        batchesByDay.set(d, present ? positiveInt(data.t && data.t._batches) : null);
      }
      if (d >= alertStart && d <= alertEnd && present) {
        alertRecent.push(positiveInt(data.t && data.t._batches));
      }
    }

    if (yData) {
      const t = yData.t || {};
      yHealth = {
        batches: positiveInt(t._batches),
        dropped: positiveInt(t._dropped),
        unknown: positiveInt(t._unknown),
        bad: positiveInt(t._bad),
      };
    }

    const windows = USAGE_WINDOW_DAYS.map(days => ({
      id: `${days}d`,
      days,
      curStart: addDaysKey(asOf, -(days - 1)),
      prevStart: addDaysKey(asOf, -(2 * days - 1)),
      prevEnd: addDaysKey(asOf, -days),
      includeStaff: USAGE_STAFF_WINDOWS.includes(days),
    }));

    // 「全部」從起始日算；最早的每日文件（含 missing）較晚時照實際的那天
    const earliest = [...dailyByDate.keys()].sort()[0];
    let allStart = startDate;
    if (earliest && earliest > startDate) {
      logger.error("[usageAllTruncated]", earliest);
      allStart = earliest;
    }
    windows.push({
      id: "all",
      days: enumerateDateKeys(allStart, asOf).length,
      curStart: allStart,
      prevStart: "",
      prevEnd: "",
      includeStaff: false,
    });

    for (const w of windows) {
      const sums = accumulateWindow({
        dailyByDate,
        curStart: w.curStart,
        curEnd: asOf,
        prevStart: w.prevStart,
        prevEnd: w.prevEnd,
      });
      const doc = buildWindow({
        ...sums,
        days: w.days,
        asOf,
        start: w.curStart,
        end: asOf,
        includeStaff: w.includeStaff,
      });
      doc.computedAt = FieldValue.serverTimestamp();
      await db.collection(collections.windows).doc(w.id).set(doc);
    }

    const devices = await countDevices({ db, logger });

    const recentBatches = enumerateDateKeys(recentStart, asOf).map(d => ({
      d,
      n: batchesByDay.has(d) ? batchesByDay.get(d) : null,
    }));

    // 區間文件都寫成功才推進 lastDate，失敗時下次重跑會補回。
    await healthRef.set(
      { lastDate: asOf, yesterday: yHealth, recentBatches, windows: windows.map(w => w.id), devices },
      { merge: true }
    );

    const daysSinceStart = Math.round((dayStartMs(asOf) - dayStartMs(startDate)) / DAY_MS);
    const lines = evaluateDataAlerts({
      recent: alertRecent,
      daysSinceStart,
      today: {
        batches: yHealth.batches,
        dropped: yHealth.dropped,
        unknown: yHealth.unknown,
        bad: yHealth.bad,
        units: yUnits,
      },
    });
    if (lines.length) {
      await sendUsageAlert({ db, FieldValue, nowMs, lines, logger });
    }
  } catch (err) {
    logger.error("usageRollup 失敗", err && err.code);
    throw err;
  }
}

async function checkUsageStall({
  db,
  FieldValue,
  nowMs = Date.now(),
  startDate = USAGE_START_DATE,
  collections = USAGE_COLLECTIONS,
  timeoutMs = 20000,
  logger = console,
} = {}) {
  // 內部自己吞錯，外層再用 timeout 包起來，確保永不丟錯也不無限等待。
  const work = (async () => {
    try {
      const snap = await db
        .collection(collections.health)
        .doc(USAGE_HEALTH_DOC_ID)
        .get();
      const health = snap.exists ? snap.data() : null;
      const lines = evaluateStall({ health, startDate, nowMs });
      if (lines.length) {
        await sendUsageAlert({ db, FieldValue, nowMs, lines, logger });
      }
    } catch (err) {
      logger.error("usageStall 失敗", err && err.code);
    }
  })();

  let timer = null;
  const timeout = new Promise(resolve => {
    timer = setTimeout(resolve, timeoutMs);
  });

  await Promise.race([work, timeout]);
  clearTimeout(timer);
}

function createUsageRollupExports({ db, FieldValue, Timestamp, onSchedule }) {
  return {
    usageRollup: onSchedule(
      {
        region: "asia-east1",
        timeZone: "Asia/Taipei",
        memory: "512MiB",
        timeoutSeconds: 300,
        maxInstances: 1,
        retryCount: 0,
        schedule: "20 3 * * *",
      },
      async () => runUsageRollup({ db, FieldValue, Timestamp })
    ),
  };
}

module.exports = { runUsageRollup, checkUsageStall, createUsageRollupExports };
