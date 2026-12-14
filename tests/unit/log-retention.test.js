"use strict";

/**
 * 操作／錯誤／經驗值紀錄滿 180 天刪除（顧問 §3.1732 做法丙）。
 * 假 Firestore 只做本模組用到的：createdAt「<」範圍查詢（只配 Timestamp 型別，與 Firestore 型別排序一致）、
 * count()、orderBy＋select＋limit＋startAfter 分頁、依文件 id 排序的全集合掃描、batch.delete。
 */

const fs = require("fs");
const path = require("path");
const lr = require("../../functions/log-retention");
const { loadFunctionsIndex } = require("./registration-callable-harness");

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 14, 19, 40); // 台北 2026-12-15 03:40
const CUTOFF = NOW - 180 * DAY;
const COLLECTIONS = ["operationLogs", "errorLogs", "expLogs", "teamExpLogs"];
const DOC_ID = "__name__";

class Ts {
  constructor(ms) { this.ms = ms; }
  toMillis() { return this.ms; }
}

function fakeDb(data = {}, { failQueryOn = null, failCountOn = null, failCommitAt = -1, leak = {} } = {}) {
  const store = {};
  for (const name of COLLECTIONS) store[name] = new Map(Object.entries(data[name] || {}));
  const calls = { queries: [], batches: [], deletes: [], commits: 0 };

  function snapOf(name, id) {
    const doc = store[name].get(id);
    return { id, ref: { name, id }, data: () => doc };
  }

  function query(name, state) {
    return {
      where(field, op, value) {
        expect(field).toBe("createdAt");
        expect(op).toBe("<");
        expect(value).toBeInstanceOf(Date);
        return query(name, { ...state, lt: value.getTime() });
      },
      orderBy(field, dir) {
        if (field === DOC_ID) return query(name, { ...state, byId: true });
        expect(field).toBe("createdAt");
        expect(dir).toBe("asc");
        return query(name, { ...state, byCreatedAt: true });
      },
      select(...fields) { return query(name, { ...state, select: fields }); },
      limit(n) { return query(name, { ...state, limit: n }); },
      startAfter(docSnap) { return query(name, { ...state, after: docSnap.id }); },
      count() {
        return {
          async get() {
            if (failCountOn === name) throw Object.assign(new Error("count boom"), { code: 14 });
            return { data: () => ({ count: rows(state).length }) };
          },
        };
      },
      async get() {
        calls.queries.push({ name, ...state });
        if (failQueryOn === name) throw Object.assign(new Error("query boom /errorLogs/abc"), { code: 9 });
        let list = rows(state);
        if (state.after) list = list.slice(list.findIndex((r) => r.id === state.after) + 1);
        if (state.limit !== undefined) list = list.slice(0, state.limit);
        return { docs: list.map((r) => snapOf(name, r.id)) };
      },
    };

    function rows(s) {
      let list = [...store[name].entries()].map(([id, d]) => ({ id, d }));
      if (s.lt !== undefined) {
        list = list.filter(({ id, d }) => (d.createdAt instanceof Ts && d.createdAt.ms < s.lt) || (leak[name] || []).includes(id));
      }
      if (s.byCreatedAt) {
        const ms = (d) => (d.createdAt instanceof Ts ? d.createdAt.ms : Number.MAX_SAFE_INTEGER);
        list.sort((a, b) => ms(a.d) - ms(b.d) || a.id.localeCompare(b.id));
      } else {
        list.sort((a, b) => a.id.localeCompare(b.id));
      }
      return list;
    }
  }

  const db = {
    collection(name) {
      expect(COLLECTIONS).toContain(name);
      return query(name, {});
    },
    batch() {
      const ops = [];
      calls.batches.push(ops);
      return {
        delete(ref) { ops.push(ref); },
        async commit() {
          const index = calls.commits;
          calls.commits += 1;
          if (index === failCommitAt) throw Object.assign(new Error("commit boom"), { code: 4 });
          for (const ref of ops) {
            store[ref.name].delete(ref.id);
            calls.deletes.push(`${ref.name}/${ref.id}`);
          }
        },
      };
    },
  };
  return { db, store, calls };
}

const FieldPath = { documentId: () => DOC_ID };

function logger() {
  return { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
}

function docsAt(prefix, msList, extra = {}) {
  const out = {};
  msList.forEach((ms, i) => {
    out[`${prefix}${String(i).padStart(5, "0")}`] = { createdAt: new Ts(ms), reason: "secret-reason", uid: "Usecret", ...extra };
  });
  return out;
}

async function run(world, { mode, now = () => NOW } = {}) {
  const log = logger();
  const handler = lr.createCleanupLogRetentionHandler({ db: world.db, FieldPath, logger: log, now, mode });
  let error = null;
  let summary = null;
  try {
    summary = await handler({});
  } catch (err) {
    error = err;
  }
  return { log, error, summary };
}

describe("log-retention 常數與護欄", () => {
  test("模式寫死為只統計；180／179 天；每集合上限 5000；四個集合", () => {
    expect(lr.LOG_RETENTION_MODE).toBe("count");
    expect(lr.LOG_RETENTION_DAYS).toBe(180);
    expect(lr.LOG_RETENTION_MIN_AGE_DAYS).toBe(179);
    expect(lr.LOG_RETENTION_MAX_PER_COLLECTION).toBe(5000);
    expect(lr.LOG_RETENTION_PAGE_SIZE).toBeLessThanOrEqual(500);
    expect([...lr.LOG_RETENTION_COLLECTIONS]).toEqual(COLLECTIONS);
  });

  test("排程選項照既有排程：asia-east1、台北時區、單一實例、不重試、預算小於逾時", () => {
    expect(lr.LOG_RETENTION_OPTIONS).toMatchObject({
      region: "asia-east1", timeZone: "Asia/Taipei", minInstances: 0, maxInstances: 1, retryCount: 0,
    });
    expect(lr.LOG_RETENTION_TIME_BUDGET_MS).toBeLessThan(lr.LOG_RETENTION_OPTIONS.timeoutSeconds * 1000);
  });

  test("cutoff：180 天通過；179 天、更晚、NaN 一律中止", () => {
    expect(lr.computeCutoffMs(NOW)).toBe(CUTOFF);
    expect(() => lr.assertCutoffSafe(CUTOFF, NOW)).not.toThrow();
    expect(() => lr.assertCutoffSafe(NOW - 179 * DAY, NOW)).toThrow();
    expect(() => lr.assertCutoffSafe(NOW - 10 * DAY, NOW)).toThrow();
    expect(() => lr.assertCutoffSafe(NOW + DAY, NOW)).toThrow();
    expect(() => lr.assertCutoffSafe(NaN, NOW)).toThrow();
    expect(() => lr.assertCutoffSafe(CUTOFF, NaN)).toThrow();
  });

  test("createdAt 型別分類", () => {
    expect(lr.classifyCreatedAt(new Ts(1))).toBe("timestamp");
    expect(lr.classifyCreatedAt(undefined)).toBe("missing");
    expect(lr.classifyCreatedAt("2026-01-01")).toBe("string");
    expect(lr.classifyCreatedAt(1700000000000)).toBe("number");
    expect(lr.classifyCreatedAt(null)).toBe("other");
    expect(lr.classifyCreatedAt({ seconds: 1 })).toBe("other");
    expect(lr.classifyCreatedAt(true)).toBe("other");
  });

  test("now 不是數字（時鐘異常）時中止，不查詢", async () => {
    const world = fakeDb({ expLogs: docsAt("e", [CUTOFF - DAY]) });
    const { error, log } = await run(world, { now: () => NaN });
    expect(error).toBeTruthy();
    expect(world.calls.queries).toHaveLength(0);
    expect(log.error).toHaveBeenCalledWith("[cleanupLogRetention] aborted", { reason: "cutoff_guard" });
  });

  test("模式不是 count／delete 時中止，不查詢", async () => {
    const world = fakeDb({ expLogs: docsAt("e", [CUTOFF - DAY]) });
    const { error, log } = await run(world, { mode: "yes" });
    expect(error).toBeTruthy();
    expect(world.calls.queries).toHaveLength(0);
    expect(log.error).toHaveBeenCalledWith("[cleanupLogRetention] aborted", { reason: "invalid_mode" });
  });
});

describe("log-retention 只統計模式（預設）", () => {
  test("不建立任何 batch、不刪除；回報到期數、本次會選幾筆與最舊日期", async () => {
    const world = fakeDb({
      operationLogs: docsAt("o", [CUTOFF - 3 * DAY, CUTOFF - 1, CUTOFF, CUTOFF + DAY, NOW]),
      expLogs: docsAt("e", [Date.UTC(2025, 2, 1), CUTOFF - DAY]),
      errorLogs: docsAt("r", [NOW - DAY]),
    });
    const { error, summary, log } = await run(world);
    expect(error).toBeNull();
    expect(world.calls.batches).toHaveLength(0);
    expect(world.calls.deletes).toHaveLength(0);
    expect(world.store.operationLogs.size).toBe(5);
    expect(summary.mode).toBe("count");
    expect(summary.cutoffDate).toBe(new Date(CUTOFF).toISOString().slice(0, 10));
    expect(summary.collections.operationLogs).toEqual({
      eligible: 2, selected: 2, deleted: 0, skippedGuard: 0, capped: false,
      oldestDate: new Date(CUTOFF - 3 * DAY).toISOString().slice(0, 10),
    });
    expect(summary.collections.expLogs).toMatchObject({ eligible: 2, selected: 2, oldestDate: "2025-03-01" });
    expect(summary.collections.errorLogs).toMatchObject({ eligible: 0, selected: 0, oldestDate: null });
    expect(summary.collections.teamExpLogs).toMatchObject({ eligible: 0, selected: 0, oldestDate: null });
    expect(log.info).toHaveBeenCalledWith("[cleanupLogRetention] run", summary);
  });

  test("查詢條件：createdAt < cutoff、依 createdAt 由舊到新、只取 createdAt 欄位", async () => {
    const world = fakeDb({ expLogs: docsAt("e", [CUTOFF - DAY]) });
    await run(world);
    const q = world.calls.queries.find((c) => c.name === "expLogs");
    expect(q).toMatchObject({ lt: CUTOFF, byCreatedAt: true, select: ["createdAt"] });
    expect(q.limit).toBeLessThanOrEqual(lr.LOG_RETENTION_PAGE_SIZE);
  });

  test("errorLogs createdAt 型別分布與非 Timestamp 中帶 clientTimeIso 的筆數；log 不含任何欄位值或文件 id", async () => {
    const world = fakeDb({
      errorLogs: {
        a1: { createdAt: new Ts(CUTOFF - DAY), clientTimeIso: "2026-01-01T00:00:00Z" },
        a2: { createdAt: new Ts(NOW) },
        b1: { clientTimeIso: "2026-02-02T00:00:00Z", message: "secret-msg" },
        b2: { message: "secret-msg" },
        c1: { createdAt: "2026-03-03 10:00", clientTimeIso: "2026-03-03T02:00:00Z" },
        d1: { createdAt: 1700000000000 },
        e1: { createdAt: null, clientTimeIso: "2026-04-04T00:00:00Z" },
        e2: { createdAt: { seconds: 5 } },
      },
    });
    const { summary, log } = await run(world);
    expect(summary.errorLogsCreatedAt).toEqual({
      scanned: 8, timestamp: 2, missing: 2, string: 1, number: 1, other: 2,
      nonTimestampWithClientTimeIso: 3, truncated: false, failed: false,
    });
    const scan = world.calls.queries.find((c) => c.name === "errorLogs" && c.byId);
    expect(scan.select).toEqual(["createdAt", "clientTimeIso"]);
    const logged = JSON.stringify([log.info.mock.calls, log.warn.mock.calls, log.error.mock.calls]);
    for (const secret of ["2026-01-01T", "2026-02-02T", "2026-03-03", "1700000000000", "secret", "Usecret", "a1", "b1", "c1"]) {
      expect(logged).not.toContain(secret);
    }
  });

  test("errorLogs 型別掃描跨頁（超過一頁 500 筆）也全數計入", async () => {
    const many = {};
    for (let i = 0; i < 1203; i += 1) many[`x${String(i).padStart(5, "0")}`] = i % 3 ? { createdAt: new Ts(NOW) } : {};
    const world = fakeDb({ errorLogs: many });
    const { summary } = await run(world);
    expect(summary.errorLogsCreatedAt).toMatchObject({ scanned: 1203, timestamp: 802, missing: 401, truncated: false });
  });

  test("errorLogs 型別掃描失敗只標 failed，不影響其他統計、不丟錯", async () => {
    const world = fakeDb({ expLogs: docsAt("e", [CUTOFF - DAY]) });
    const realCollection = world.db.collection;
    world.db.collection = (name) => {
      const q = realCollection(name);
      if (name !== "errorLogs") return q;
      return { ...q, orderBy: (field, dir) => (field === DOC_ID ? { select: () => ({ limit: () => ({ get: async () => { throw Object.assign(new Error("x"), { code: 8 }); } }) }) } : q.orderBy(field, dir)) };
    };
    const { error, summary, log } = await run(world);
    expect(error).toBeNull();
    expect(summary.errorLogsCreatedAt.failed).toBe(true);
    expect(summary.collections.expLogs.selected).toBe(1);
    expect(log.warn).toHaveBeenCalledWith("[cleanupLogRetention] errorLogs type scan failed", { code: "8" });
  });
});

describe("log-retention 真刪模式（測試注入 mode）", () => {
  test("只刪 cutoff 以前；剛好等於 cutoff 與之後的保留；不做 errorLogs 型別掃描", async () => {
    const world = fakeDb({
      operationLogs: docsAt("o", [CUTOFF - 3 * DAY, CUTOFF - 1, CUTOFF, CUTOFF + 1, NOW]),
      errorLogs: { r1: { createdAt: new Ts(CUTOFF - DAY) }, r2: { message: "no createdAt" }, r3: { createdAt: "2020-01-01" } },
      expLogs: docsAt("e", [CUTOFF - DAY]),
      teamExpLogs: docsAt("t", [CUTOFF - DAY, NOW]),
    });
    const { error, summary } = await run(world, { mode: "delete" });
    expect(error).toBeNull();
    expect([...world.store.operationLogs.keys()].sort()).toEqual(["o00002", "o00003", "o00004"]);
    expect([...world.store.errorLogs.keys()].sort()).toEqual(["r2", "r3"]);
    expect(world.store.expLogs.size).toBe(0);
    expect([...world.store.teamExpLogs.keys()]).toEqual(["t00001"]);
    expect(summary.collections.operationLogs).toMatchObject({ eligible: 2, selected: 2, deleted: 2, capped: false });
    expect(summary.errorLogsCreatedAt).toBeUndefined();
    expect(world.calls.queries.some((c) => c.byId)).toBe(false);
  });

  test("每集合每次最多 5000 筆，由最舊開始刪；batch 不超過 400；capped 正確", async () => {
    const ms = [];
    for (let i = 0; i < 5205; i += 1) ms.push(CUTOFF - DAY - (5205 - i) * 1000);
    const world = fakeDb({ expLogs: docsAt("e", ms) });
    const { summary } = await run(world, { mode: "delete" });
    expect(summary.collections.expLogs).toMatchObject({ eligible: 5205, selected: 5000, deleted: 5000, capped: true });
    expect([...world.store.expLogs.keys()]).toEqual(
      Array.from({ length: 205 }, (_, i) => `e${String(5000 + i).padStart(5, "0")}`),
    );
    expect(Math.max(...world.calls.batches.map((b) => b.length))).toBeLessThanOrEqual(400);
    expect(world.calls.queries.filter((c) => c.name === "expLogs").every((c) => c.limit <= 400)).toBe(true);
  });

  test("時間預算用完就停：已選的照刪到預算為止，標 budgetExhausted", async () => {
    const ms = [];
    for (let i = 0; i < 2000; i += 1) ms.push(CUTOFF - DAY - i);
    const world = fakeDb({ operationLogs: docsAt("o", ms), expLogs: docsAt("e", ms) });
    let calls = 0;
    // 每次讀時鐘前進 25 秒：預算 420 秒，第 17 次讀時鐘起用完（查詢階段剛好讀完，刪除階段做到一半）
    const now = () => NOW + 25 * 1000 * (calls++);
    const { error, summary } = await run(world, { mode: "delete", now });
    expect(error).toBeNull();
    expect(summary.budgetExhausted).toBe(true);
    const totalSelected = summary.collections.operationLogs.selected + summary.collections.expLogs.selected;
    const totalDeleted = summary.collections.operationLogs.deleted + summary.collections.expLogs.deleted;
    expect(totalDeleted).toBeGreaterThan(0);
    expect(totalDeleted).toBeLessThan(totalSelected);
    expect(world.calls.deletes).toHaveLength(totalDeleted);
  });

  test.each(["errorLogs", "expLogs", "teamExpLogs"])("查詢 %s 失敗：四個集合整批不刪、丟錯、log 只記代碼", async (failOn) => {
    const world = fakeDb({
      operationLogs: docsAt("o", [CUTOFF - DAY]),
      errorLogs: docsAt("r", [CUTOFF - DAY]),
      expLogs: docsAt("e", [CUTOFF - DAY]),
      teamExpLogs: docsAt("t", [CUTOFF - DAY]),
    }, { failQueryOn: failOn });
    const { error, log } = await run(world, { mode: "delete" });
    expect(error).toBeTruthy();
    expect(world.calls.batches).toHaveLength(0);
    expect(world.calls.deletes).toHaveLength(0);
    expect(log.error).toHaveBeenCalledWith("[cleanupLogRetention] aborted", { reason: "query_failed", collection: failOn, code: "9" });
    expect(log.info).not.toHaveBeenCalled();
    expect(JSON.stringify(log.error.mock.calls)).not.toContain("/errorLogs/abc");
  });

  test("count 聚合失敗同樣整批不刪", async () => {
    const world = fakeDb({ operationLogs: docsAt("o", [CUTOFF - DAY]), expLogs: docsAt("e", [CUTOFF - DAY]) }, { failCountOn: "expLogs" });
    const { error, log } = await run(world, { mode: "delete" });
    expect(error).toBeTruthy();
    expect(world.calls.deletes).toHaveLength(0);
    expect(log.error).toHaveBeenCalledWith("[cleanupLogRetention] aborted", { reason: "query_failed", collection: "expLogs", code: "14" });
  });

  test("batch 刪除失敗：停止後續刪除、丟錯、記已刪筆數", async () => {
    const ms = [];
    for (let i = 0; i < 900; i += 1) ms.push(CUTOFF - DAY - i);
    const world = fakeDb({ operationLogs: docsAt("o", ms), expLogs: docsAt("e", ms) }, { failCommitAt: 1 });
    const { error, log } = await run(world, { mode: "delete" });
    expect(error).toBeTruthy();
    expect(world.calls.commits).toBe(2);
    expect(world.calls.deletes).toHaveLength(400);
    expect(world.store.expLogs.size).toBe(900);
    expect(log.error).toHaveBeenCalledWith("[cleanupLogRetention] aborted", {
      reason: "delete_failed", collection: "operationLogs", code: "4",
      deletedSoFar: { operationLogs: 400, errorLogs: 0, expLogs: 0, teamExpLogs: 0 },
    });
  });

  test("查詢結果混入非 Timestamp 或晚於 cutoff 的文件（防呆）：不刪，計入 skippedGuard", async () => {
    const world = fakeDb({
      expLogs: {
        ok1: { createdAt: new Ts(CUTOFF - DAY) },
        bad1: { createdAt: new Ts(NOW) },
        bad2: { createdAt: "2020-01-01" },
      },
    }, { leak: { expLogs: ["bad1", "bad2"] } });
    const { summary } = await run(world, { mode: "delete" });
    expect([...world.store.expLogs.keys()].sort()).toEqual(["bad1", "bad2"]);
    expect(summary.collections.expLogs).toMatchObject({ selected: 1, deleted: 1, skippedGuard: 2 });
  });
});

describe("log-retention 掛載與 backfillAutoExp 下架", () => {
  const indexSource = fs.readFileSync(path.join(__dirname, "..", "..", "functions", "index.js"), "utf8");

  test("index.js 匯出 cleanupLogRetention（選項照模組常數），不再匯出 backfillAutoExp", () => {
    const loaded = loadFunctionsIndex({
      stubs: {
        "firebase-functions/v2/scheduler": {
          onSchedule: (options, handler) => Object.assign(handler, { __options: options }),
        },
      },
    });
    expect(loaded.exports.cleanupLogRetention.__options).toEqual(lr.LOG_RETENTION_OPTIONS);
    expect(loaded.exports.backfillAutoExp).toBeUndefined();
    expect(indexSource).not.toMatch(/exports\.backfillAutoExp\b/);
  });

  test("掛載行不傳 mode（模式只能改常數再部署）", () => {
    const line = indexSource.split("\n").find((l) => l.includes("exports.cleanupLogRetention"));
    expect(line).toBeDefined();
    expect(line).toContain("createCleanupLogRetentionHandler({ db, FieldPath, logger })");
    expect(line).not.toMatch(/mode/);
  });

  test("functions 內沒有對四個集合不帶條件的整集合讀取", () => {
    const dir = path.join(__dirname, "..", "..", "functions");
    const offenders = [];
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".js"))) {
      const src = fs.readFileSync(path.join(dir, file), "utf8");
      if (/collection\(\s*["'](?:operationLogs|errorLogs|expLogs|teamExpLogs)["']\s*\)\s*\.get\(/.test(src)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });
});
