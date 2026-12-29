"use strict";

const { pickEntries } = require("./entry-results");
const {
  USAGE_ADS_ACCEPT,
  USAGE_ADS_START_DATE,
  USAGE_COLLECTIONS,
  USAGE_ORIGINS,
  USAGE_RETENTION_DAYS,
  USAGE_LIMITS,
  USAGE_PLATFORMS,
  USAGE_AUDIENCES,
  USAGE_STAFF,
  USAGE_SHARD_COUNT,
} = require("./usage-config");

const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const CAP_FLUSH_MS = 60 * 1000;

function taipeiDateKey(ms) {
  return new Date(ms + TAIPEI_OFFSET_MS).toISOString().slice(0, 10);
}

function buildCatalogIndex(catalog) {
  const index = new Map();
  const events = (catalog && catalog.events) || {};
  for (const key of Object.keys(events)) {
    if (key.startsWith("_")) continue;
    index.set(key, Boolean(events[key] && events[key].s));
  }
  return index;
}

function createUsageBatchHandler(options) {
  const {
    db,
    FieldValue,
    Timestamp,
    collection,
    retentionDays,
    allowedOrigin,
    catalog,
    limits = USAGE_LIMITS,
    adsStartDate = USAGE_ADS_START_DATE,
    adsAccept = USAGE_ADS_ACCEPT,
    now = Date.now,
    random = Math.random,
    logger = console,
  } = options;

  const index = buildCatalogIndex(catalog);

  let secKey = -1;
  let secCount = 0;
  let dayKey = "";
  let dayCount = 0;
  let lastCapFlushMs = -Infinity;
  let droppedDate = "";
  let droppedCount = 0;
  let lastLogMs = -Infinity;

  // 每 60 秒最多一行，只帶固定標籤與代碼，不外洩請求內容
  function logError(err) {
    const ms = now();
    if (ms - lastLogMs >= 60000) {
      lastLogMs = ms;
      logger.error("[usageBatch]", collection, err && err.code);
    }
  }

  function expiresAtFor(day) {
    const start = Date.parse(`${day}T00:00:00+08:00`);
    return Timestamp.fromMillis(start + retentionDays * DAY_MS);
  }

  function shardRef(day) {
    const n = Math.floor(random() * USAGE_SHARD_COUNT);
    return db.collection(collection).doc(`${day}_${n}`);
  }

  function restoreDropped(pending) {
    if (droppedCount === 0) droppedDate = pending.date;
    droppedCount += pending.count;
  }

  async function flushDropped(pending) {
    const data = {
      date: pending.date,
      expiresAt: expiresAtFor(pending.date),
      t: { _dropped: FieldValue.increment(pending.count) },
    };
    await shardRef(pending.date).set(data, { merge: true });
  }

  async function handle(req) {
    const ms = now();
    const day = taipeiDateKey(ms);
    const sec = Math.floor(ms / 1000);

    if (sec !== secKey) { secKey = sec; secCount = 0; }
    if (day !== dayKey) { dayKey = day; dayCount = 0; }

    // 1. 限流（無效請求也算在內）
    let blockedBy = null;
    if (dayCount >= limits.perDay) blockedBy = "day";
    else if (secCount >= limits.perSecond) blockedBy = "second";

    if (blockedBy) {
      if (droppedCount === 0) droppedDate = day;
      droppedCount += 1;
      // 達每日上限後要等隔天才有成功的包可以順便帶，所以每分鐘補寫一次；否則執行個體被回收就整段漏計
      if (blockedBy === "day" && ms - lastCapFlushMs >= CAP_FLUSH_MS) {
        lastCapFlushMs = ms;
        const pending = { date: droppedDate, count: droppedCount };
        droppedCount = 0;
        droppedDate = "";
        try {
          await flushDropped(pending);
        } catch (err) {
          restoreDropped(pending);
          throw err;
        }
      }
      return;
    }

    secCount += 1;
    dayCount += 1;

    // 2. 方法、來源、原始主體大小
    if (req.method !== "POST") return;
    const origin = req.headers && req.headers.origin;
    if (origin !== allowedOrigin) return;
    const rawBody = req.rawBody;
    if (!Buffer.isBuffer(rawBody)) return;
    if (rawBody.length < 1 || rawBody.length > limits.maxBytes) return;

    // 3. 內容結構
    let body;
    try {
      body = JSON.parse(rawBody.toString("utf8"));
    } catch (e) {
      return;
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return;
    if (body.v !== 1) return;
    const p = body.p;
    const w = body.w;
    if (!USAGE_PLATFORMS.includes(p)) return;
    if (!(USAGE_AUDIENCES.includes(w) || w === USAGE_STAFF)) return;
    const n = body.n;
    if (!n || typeof n !== "object" || Array.isArray(n)) return;
    const nKeys = Object.keys(n);
    if (nKeys.length > limits.maxKeys) return;
    // 廣告進站次數：總閘開著、伺服器的台北日已到、不是管理員才收；不合格的略過，不影響 n
    const adsOpen = adsAccept === true && day >= adsStartDate && w !== USAGE_STAFF;
    const adsEntries = adsOpen ? pickEntries(body.a) : [];
    if (nKeys.length < 1 && adsEntries.length < 1) return;

    // 4. 分類；未知鍵先判斷，避免用未驗證的鍵寫入而污染原型
    // 只有廣告次數的包不算進 _batches，使用分析的包數不受影響
    const t = nKeys.length > 0 ? { _batches: FieldValue.increment(1) } : {};
    const staffEntries = {};
    const sEntries = {};
    let unknown = 0;
    let bad = 0;

    for (const key of nKeys) {
      if (!index.has(key)) { unknown += 1; continue; }
      const cnt = n[key];
      if (!Number.isInteger(cnt) || cnt < 1 || cnt > limits.maxCount) { bad += 1; continue; }
      if (w === USAGE_STAFF) {
        staffEntries[key] = FieldValue.increment(cnt);
      } else if (index.get(key)) {
        sEntries[key] = FieldValue.increment(cnt);
      } else {
        t[key] = FieldValue.increment(cnt);
      }
    }

    if (unknown > 0) t._unknown = FieldValue.increment(unknown);
    if (bad > 0) t._bad = FieldValue.increment(bad);

    const data = {
      date: day,
      expiresAt: expiresAtFor(day),
    };
    if (adsEntries.length > 0) {
      data.ads = Object.fromEntries(adsEntries.map(([key, count]) => [key, FieldValue.increment(count)]));
    }
    if (Object.keys(staffEntries).length > 0) data.staff = staffEntries;
    if (Object.keys(sEntries).length > 0) data.s = { [p]: { [w]: sEntries } };

    // 5. 取出待寫丟棄數，失敗要還原
    let pending = null;
    if (droppedCount > 0) {
      pending = { date: droppedDate, count: droppedCount };
      droppedCount = 0;
      droppedDate = "";
    }

    try {
      if (pending && pending.date === day) {
        t._dropped = FieldValue.increment(pending.count);
      }
      // t 是空的就不寫這欄：merge 寫入空 map 會把同一份分片已有的次數清掉
      if (Object.keys(t).length > 0) data.t = t;
      if (pending && pending.date === day) {
        await shardRef(day).set(data, { merge: true });
      } else if (pending) {
        const batch = db.batch();
        batch.set(shardRef(day), data, { merge: true });
        batch.set(shardRef(pending.date), {
          date: pending.date,
          expiresAt: expiresAtFor(pending.date),
          t: { _dropped: FieldValue.increment(pending.count) },
        }, { merge: true });
        await batch.commit();
      } else {
        await shardRef(day).set(data, { merge: true });
      }
    } catch (err) {
      if (pending) restoreDropped(pending);
      throw err;
    }
  }

  return async (req, res) => {
    try {
      await handle(req);
    } catch (err) {
      try { logError(err); } catch (e) { /* 記錄本身失敗不得外洩 */ }
    }
    try {
      res.status(204).send("");
    } catch (e) { /* 回應失敗不得外洩 */ }
  };
}

// staging 與正式各一支，來源與目的集合寫死，不能由請求決定
const BATCH_TARGETS = Object.freeze({
  usageBatch: { origin: USAGE_ORIGINS.prod, collection: USAGE_COLLECTIONS.shards, retentionDays: USAGE_RETENTION_DAYS.shards },
  usageBatchStg: { origin: USAGE_ORIGINS.stg, collection: USAGE_COLLECTIONS.shardsStg, retentionDays: USAGE_RETENTION_DAYS.shardsStg },
});
const BATCH_OPTIONS = Object.freeze({
  region: "asia-east1",
  memory: "256MiB",
  timeoutSeconds: 10,
  minInstances: 0,
  maxInstances: 2,
  concurrency: 20,
});

function createUsageBatchExports({ db, FieldValue, Timestamp, onRequest, targets }) {
  const catalog = require("./usage-catalog.json");
  return Object.fromEntries(targets.map((name) => {
    const { origin, collection, retentionDays } = BATCH_TARGETS[name];
    return [name, onRequest({ ...BATCH_OPTIONS }, createUsageBatchHandler({
      db, FieldValue, Timestamp, catalog, collection, retentionDays, allowedOrigin: origin,
    }))];
  }));
}

module.exports = { createUsageBatchExports, createUsageBatchHandler, buildCatalogIndex, taipeiDateKey };
