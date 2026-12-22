"use strict";

const {
  USAGE_START_DATE,
  USAGE_COLLECTIONS,
  USAGE_HEALTH_DOC_ID,
  USAGE_SHARD_COUNT,
  USAGE_BACKFILL_DAYS,
  USAGE_WINDOW_DAYS,
  USAGE_STAFF_WINDOW,
  USAGE_RETENTION_DAYS,
} = require("./usage-config");
const { addDaysKey } = require("./ops-ltv-report");
const { enumerateDateKeys, resolveAsOf } = require("./ops-rollup-core");
const {
  emptyTotals,
  addTotals,
  pickMetrics,
  buildWindow,
  sumUnits,
  evaluateDataAlerts,
  evaluateStall,
} = require("./usage-rollup-core");
const { sendUsageAlert } = require("./usage-alert");

const DAY_MS = 86400000;
const MISSING_LOOKBACK_DAYS = 180;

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
    for (const snap of snaps) {
      if (snap && snap.exists) addTotals(totals, snap.data());
    }
    const dailyRef = db.collection(collections.daily).doc(key);
    const doc = {
      date: key,
      s: totals.s,
      t: totals.t,
      staff: totals.staff,
      expiresAt: dailyExpiresAt(key),
      computedAt: FieldValue.serverTimestamp(),
    };
    if (snaps.some((snap) => snap.exists)) await dailyRef.set(doc);
    // 沒有任何分片：寫全 0，但不蓋掉已算好的資料（例如分片被誤刪後重跑）
    else await createIfAbsent(dailyRef, doc);
  }

  const windows = USAGE_WINDOW_DAYS.map(days => ({
    days,
    curStart: addDaysKey(asOf, -(days - 1)),
    prevStart: addDaysKey(asOf, -(2 * days - 1)),
    prevEnd: addDaysKey(asOf, -days),
    cur: emptyTotals(),
    prev: emptyTotals(),
    curDays: 0,
    prevDays: 0,
    metrics: new Map(),
  }));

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

    const maxWindow = Math.max(...USAGE_WINDOW_DAYS);
    const backKey = addDaysKey(asOf, -(maxWindow * 2 - 1));
    const lower = backKey > startDate ? backKey : startDate;
    // 逐份讀、讀完就丟，不把全部文件留在記憶體。
    const readKeys = enumerateDateKeys(lower, asOf).reverse();
    for (const d of readKeys) {
      const snap = await db.collection(collections.daily).doc(d).get();
      const data = snap.exists ? snap.data() : null;
      const present = !!(data && data.missing !== true);
      const m = present ? pickMetrics(data) : null;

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
      if (!present) continue;

      for (const w of windows) {
        if (d >= w.curStart) {
          addTotals(w.cur, data);
          w.curDays += 1;
          w.metrics.set(d, m);
        } else if (d >= w.prevStart && d <= w.prevEnd) {
          addTotals(w.prev, data);
          w.prevDays += 1;
        }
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

    for (const w of windows) {
      const series = enumerateDateKeys(w.curStart, asOf).map(d => ({
        d,
        m: w.metrics.has(d) ? w.metrics.get(d) : null,
      }));
      const doc = buildWindow({
        days: w.days,
        asOf,
        cur: w.cur,
        prev: w.prev,
        curDays: w.curDays,
        prevDays: w.prevDays,
        series,
        includeStaff: w.days === USAGE_STAFF_WINDOW,
      });
      doc.computedAt = FieldValue.serverTimestamp();
      await db.collection(collections.windows).doc(`${w.days}d`).set(doc);
    }

    const recentBatches = enumerateDateKeys(recentStart, asOf).map(d => ({
      d,
      n: batchesByDay.has(d) ? batchesByDay.get(d) : null,
    }));

    // 三份區間都寫成功才推進 lastDate，失敗時下次重跑會補回。
    await healthRef.set(
      { lastDate: asOf, yesterday: yHealth, recentBatches },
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
