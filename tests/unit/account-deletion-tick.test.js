"use strict";

const {
  ACCOUNT_DELETION_TICK_OPTIONS,
  TICK_STATES,
  TICK_BATCH_LIMIT,
  createAccountDeletionTickHandler,
} = require("../../functions/account-deletion-tick");

const UID = "U_TEST_bob001";
const NOW = 1700000000000;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const PATH = `accountDeletionRequests/${UID}`;
const CASE_ID = "DR-1115-ABCD";

const FieldPath = { documentId: () => "__name__" };

function deepClone(value) {
  if (Array.isArray(value)) return value.map(deepClone);
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, val] of Object.entries(value)) out[key] = deepClone(val);
    return out;
  }
  return value;
}

function getByPath(obj, field) {
  if (obj === null || obj === undefined || field === undefined || field === null) return undefined;
  const parts = String(field).split(".");
  let cur = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = cur[part];
  }
  return cur;
}

function matchesWhere(store, docPath, clause) {
  const fields = store.get(docPath) || {};
  const value = getByPath(fields, clause.field);
  if (clause.op === "==") return value === clause.value;
  if (clause.op === "in") return Array.isArray(clause.value) && clause.value.includes(value);
  return false;
}

function makeDocSnapshot(db, docPath) {
  const fields = db.store.get(docPath);
  const exists = fields !== undefined;
  return {
    exists,
    id: docPath.split("/").pop(),
    ref: { path: docPath },
    data() {
      return exists ? deepClone(fields) : undefined;
    },
  };
}

class Query {
  constructor(db, spec) {
    this.db = db;
    this.spec = spec;
  }

  where(field, op, value) {
    return new Query(this.db, {
      ...this.spec,
      wheres: [...this.spec.wheres, { field, op, value }],
    });
  }

  limit(n) {
    return new Query(this.db, { ...this.spec, limit: n });
  }

  doc(id) {
    const docPath = `${this.spec.path}/${id}`;
    return { id, path: docPath, get: async () => this.db._docGet(docPath) };
  }

  async get() {
    return this.db._queryGet(this.spec);
  }
}

function createFakeFirestore(initialData) {
  const store = new Map();
  for (const [docPath, fields] of Object.entries(initialData || {})) {
    store.set(docPath, deepClone(fields));
  }
  const db = {
    store,
    writes: [],
    calls: [],
    transactionCount: 0,
    onTransactionStart: null,
  };

  db._matchingPaths = (spec) => {
    const all = [...store.keys()].sort();
    let paths;
    if (spec.kind === "collection") {
      const prefix = `${spec.path}/`;
      paths = all.filter((docPath) => {
        if (!docPath.startsWith(prefix)) return false;
        return !docPath.slice(prefix.length).includes("/");
      });
    } else {
      paths = all.filter((docPath) => {
        const segments = docPath.split("/");
        return segments.length >= 2 && segments[segments.length - 2] === spec.collection;
      });
    }
    return paths.filter((docPath) => spec.wheres.every((clause) => matchesWhere(store, docPath, clause)));
  };

  db._queryGet = async (spec) => {
    const info = {
      type: "query_get",
      collection: spec.kind === "collection" ? spec.path.split("/").pop() : spec.collection,
      path: spec.kind === "collection" ? spec.path : null,
      wheres: spec.wheres,
      limit: spec.limit,
    };
    db.calls.push(info);
    let paths = db._matchingPaths(spec);
    if (spec.limit !== null && spec.limit !== undefined) paths = paths.slice(0, spec.limit);
    return { docs: paths.map((docPath) => makeDocSnapshot(db, docPath)), size: paths.length };
  };

  db._docGet = async (docPath) => {
    db.calls.push({ type: "doc_get", path: docPath });
    return makeDocSnapshot(db, docPath);
  };

  db.collection = (collectionPath) => new Query(db, {
    kind: "collection",
    path: collectionPath,
    wheres: [],
    limit: null,
  });

  db.runTransaction = async (fn) => {
    db.transactionCount += 1;
    const pending = [];
    const tx = {
      get: async (ref) => makeDocSnapshot(db, ref.path),
      update: (ref, data) => {
        pending.push({ type: "update", path: ref.path, data });
      },
    };
    if (typeof db.onTransactionStart === "function") db.onTransactionStart(db);
    const result = await fn(tx);
    for (const op of pending) {
      const current = store.get(op.path);
      if (current === undefined) throw { code: "not-found", message: "missing doc" };
      store.set(op.path, { ...current, ...op.data });
      db.writes.push({ type: op.type, path: op.path, data: op.data });
    }
    return result;
  };

  return db;
}

const SMALL_TABLE = {
  version: "tick-test",
  entries: [
    { id: "d1", action: "blocking_duty", query: { collection: "teams" } },
    { id: "d2", action: "blocking_duty", query: { collection: "teams" } },
    { id: "other", action: "delete_user_doc", query: {} },
  ],
};

function makeRecord(overrides = {}) {
  return {
    state: "cooling_off",
    requestedAt: NOW - 8 * DAY_MS,
    summaryHash: null,
    summaryIssuedAt: null,
    executionStartedAt: null,
    manualFrom: null,
    withdrawnBy: null,
    completedAt: null,
    ...overrides,
  };
}

function createLogger() {
  const logger = {
    records: [],
    info(message, meta) { logger.records.push({ level: "info", message, meta }); },
    error(message, meta) { logger.records.push({ level: "error", message, meta }); },
  };
  return logger;
}

function makeHarness(options = {}) {
  const data = {
    "accountDeletionConfig/runtime": { enabled: true },
    ...(options.data || {}),
  };
  if (options.enabled === false) delete data["accountDeletionConfig/runtime"];
  const db = createFakeFirestore(data);
  const logger = createLogger();
  const loadTable = options.loadTable || (() => SMALL_TABLE);
  const collectSnapshot = options.collectSnapshot || jest.fn(async () => ({ counts: { d1: 0, d2: 0 } }));
  const executeOne = options.executeOne || jest.fn(async () => "waiting");
  const handler = createAccountDeletionTickHandler({
    db,
    FieldPath,
    logger,
    now: () => (options.now !== undefined ? options.now : NOW),
    loadTable,
    collectSnapshot,
    executeOne,
  });
  return { db, logger, handler, collectSnapshot, loadTable, executeOne };
}

async function run(harness) {
  try {
    const result = await harness.handler();
    return { result, error: null };
  } catch (error) {
    return { result: null, error };
  }
}

describe("刪除帳號排程推進", () => {
  test("開關關閉回 skipped 且不進交易", async () => {
    const h = makeHarness({ enabled: false });
    const r = await run(h);
    expect(r.error).toBeNull();
    expect(r.result).toEqual({ skipped: "disabled", restore: {} });
    expect(h.db.transactionCount).toBe(0);
    expect(h.logger.records.some((rec) => rec.message === "[accountDeletionTick] disabled")).toBe(true);
  });

  test("冷靜期未滿不呼叫計數、不改狀態", async () => {
    const h = makeHarness({
      data: {
        [PATH]: { ...makeRecord({ state: "cooling_off", requestedAt: NOW }), caseId: CASE_ID },
      },
    });
    const r = await run(h);
    expect(r.result.scanned).toBe(1);
    expect(r.result.unchanged).toBe(1);
    expect(r.result.advanced).toBe(0);
    expect(h.collectSnapshot).not.toHaveBeenCalled();
    expect(h.db.writes.length).toBe(0);
    expect(h.db.store.get(PATH).state).toBe("cooling_off");
  });

  test("冷靜期滿無職務轉待確認，且只傳 blocking_duty 列", async () => {
    const h = makeHarness({
      data: {
        [PATH]: {
          ...makeRecord({ state: "cooling_off", requestedAt: NOW - 7 * DAY_MS }),
          caseId: CASE_ID,
        },
      },
      collectSnapshot: jest.fn(async () => ({ counts: { d1: 0, d2: 0 } })),
    });
    const r = await run(h);
    expect(r.result.advanced).toBe(1);
    expect(r.result.outcomes).toEqual({ cooling_ended_awaiting: 1 });
    expect(h.collectSnapshot).toHaveBeenCalledTimes(1);
    const args = h.collectSnapshot.mock.calls[0][0];
    expect(args.uid).toBe(UID);
    expect(args.storage).toBeNull();
    expect(args.projectId).toBe("");
    expect(args.table.entries.map((entry) => entry.id)).toEqual(["d1", "d2"]);
    expect(args.table.entries.every((entry) => entry.action === "blocking_duty")).toBe(true);
    expect(h.db.store.get(PATH).state).toBe("awaiting_confirmation");
  });

  test("冷靜期滿有職務轉待處理職務", async () => {
    const h = makeHarness({
      data: {
        [PATH]: {
          ...makeRecord({ state: "cooling_off", requestedAt: NOW - 7 * DAY_MS }),
          caseId: CASE_ID,
        },
      },
      collectSnapshot: jest.fn(async () => ({ counts: { d1: 2, d2: 1 } })),
    });
    const r = await run(h);
    expect(r.result.advanced).toBe(1);
    expect(r.result.outcomes).toEqual({ cooling_ended_with_duties: 1 });
    expect(h.db.store.get(PATH).state).toBe("pending_duties");
  });

  test("待處理職務清零轉待確認", async () => {
    const h = makeHarness({
      data: {
        [PATH]: {
          ...makeRecord({ state: "pending_duties", requestedAt: NOW - 8 * DAY_MS }),
          caseId: CASE_ID,
        },
      },
      collectSnapshot: jest.fn(async () => ({ counts: { d1: 0, d2: 0 } })),
    });
    const r = await run(h);
    expect(r.result.advanced).toBe(1);
    expect(r.result.outcomes).toEqual({ duties_cleared: 1 });
    expect(h.db.store.get(PATH).state).toBe("awaiting_confirmation");
  });

  test("職務寬限逾期仍有職務轉需人工", async () => {
    const h = makeHarness({
      data: {
        [PATH]: {
          ...makeRecord({ state: "pending_duties", requestedAt: NOW - 21 * DAY_MS }),
          caseId: CASE_ID,
        },
      },
      collectSnapshot: jest.fn(async () => ({ counts: { d1: 1, d2: 0 } })),
    });
    const r = await run(h);
    expect(r.result.advanced).toBe(1);
    expect(r.result.outcomes).toEqual({ duty_grace_expired: 1 });
    const stored = h.db.store.get(PATH);
    expect(stored.state).toBe("manual_review");
    expect(stored.manualFrom).toBe("pending_duties");
  });

  test("待確認摘要超過 72 小時清空雜湊與時間", async () => {
    const h = makeHarness({
      data: {
        [PATH]: {
          ...makeRecord({
            state: "awaiting_confirmation",
            requestedAt: NOW - 10 * DAY_MS,
            summaryHash: "a".repeat(64),
            summaryIssuedAt: NOW - 73 * HOUR_MS,
          }),
          caseId: CASE_ID,
        },
      },
    });
    const r = await run(h);
    expect(r.result.advanced).toBe(1);
    expect(r.result.outcomes).toEqual({ summary_voided_expired: 1 });
    expect(h.collectSnapshot).not.toHaveBeenCalled();
    const stored = h.db.store.get(PATH);
    expect(stored.summaryHash).toBeNull();
    expect(stored.summaryIssuedAt).toBeNull();
  });

  test("計數失敗計 failed、不改狀態、log 有 caseId 與 locationId", async () => {
    const h = makeHarness({
      data: {
        [PATH]: {
          ...makeRecord({ state: "cooling_off", requestedAt: NOW - 7 * DAY_MS }),
          caseId: CASE_ID,
        },
      },
      collectSnapshot: jest.fn(async () => {
        throw { code: 14, locationId: "d1" };
      }),
    });
    const r = await run(h);
    expect(r.result.failed).toBe(1);
    expect(r.result.advanced).toBe(0);
    expect(r.result.unchanged).toBe(0);
    expect(h.db.writes.length).toBe(0);
    expect(h.db.store.get(PATH).state).toBe("cooling_off");
    const rec = h.logger.records.find((item) => item.message === "[accountDeletionTick] duty count failed");
    expect(rec).toBeDefined();
    expect(rec.meta.caseId).toBe(CASE_ID);
    expect(rec.meta.locationId).toBe("d1");
  });

  test("交易重讀時 state 已變計 raced 不寫", async () => {
    const h = makeHarness({
      data: {
        [PATH]: {
          ...makeRecord({ state: "cooling_off", requestedAt: NOW - 7 * DAY_MS }),
          caseId: CASE_ID,
        },
      },
      collectSnapshot: jest.fn(async () => ({ counts: { d1: 0, d2: 0 } })),
    });
    h.db.onTransactionStart = (db) => {
      const doc = db.store.get(PATH);
      doc.state = "pending_duties";
    };
    const r = await run(h);
    expect(r.result.raced).toBe(1);
    expect(r.result.advanced).toBe(0);
    expect(h.db.writes.length).toBe(0);
    expect(h.db.store.get(PATH).state).toBe("pending_duties");
  });

  test("不合法紀錄計 invalid 並略過", async () => {
    const bad = { ...makeRecord({ state: "cooling_off" }), caseId: CASE_ID };
    delete bad.requestedAt;
    const h = makeHarness({ data: { [PATH]: bad } });
    const r = await run(h);
    expect(r.result.scanned).toBe(1);
    expect(r.result.invalid).toBe(1);
    expect(r.result.advanced).toBe(0);
    expect(h.collectSnapshot).not.toHaveBeenCalled();
    expect(h.db.writes.length).toBe(0);
  });

  test("logger 紀錄不含 uid", async () => {
    const h = makeHarness({
      data: {
        [PATH]: {
          ...makeRecord({ state: "cooling_off", requestedAt: NOW - 7 * DAY_MS }),
          caseId: CASE_ID,
        },
      },
      collectSnapshot: jest.fn(async () => ({ counts: { d1: 0, d2: 0 } })),
    });
    await run(h);
    const logged = JSON.stringify(h.logger.records);
    expect(logged).not.toContain(UID);
  });

  test("單筆交易失敗只計 failed，不中斷其他筆", async () => {
    const UID2 = "U_TEST_carol01";
    const h = makeHarness({ data: { [PATH]: { ...makeRecord(), caseId: CASE_ID }, [`accountDeletionRequests/${UID2}`]: { ...makeRecord(), caseId: "DR-1115-BCDE" } } });
    const original = h.db.runTransaction;
    let calls = 0;
    h.db.runTransaction = async (fn) => {
      calls += 1;
      if (calls === 1) throw { code: 10, message: "aborted" };
      return original(fn);
    };
    const r = await run(h);
    expect(r.error).toBeNull();
    expect(r.result.failed).toBe(1);
    expect(r.result.advanced).toBe(1);
    expect(JSON.stringify(h.logger.records)).not.toContain(UID);
  });

  test("executing 交給執行器，不走 tick 計數與 transition（W4）", async () => {
    const h = makeHarness({
      data: {
        [PATH]: {
          ...makeRecord({
            state: "executing",
            requestedAt: NOW - 10 * DAY_MS,
            summaryHash: "b".repeat(64),
            summaryIssuedAt: NOW - 2 * DAY_MS,
            executionStartedAt: NOW - 1 * DAY_MS,
          }),
          caseId: CASE_ID,
        },
      },
    });
    const r = await run(h);
    expect(r.result.scanned).toBe(1);
    expect(h.executeOne).toHaveBeenCalledTimes(1);
    expect(h.collectSnapshot).not.toHaveBeenCalled();
    expect(r.result.execution).toEqual({ waiting: 1 });
    expect(r.result.advanced).toBe(0);
    // §3.1805／A2 甲案（§3.1903）：各狀態分開以單欄位 == 查詢，各自上限 200
    const queries = h.db.calls.filter((call) => call.type === "query_get" && call.collection === "accountDeletionRequests");
    expect(queries.map((query) => query.wheres)).toEqual(
      ["executing", "cooling_off", "pending_duties", "awaiting_confirmation", "manual_review"]
        .map((state) => [{ field: "state", op: "==", value: state }]),
    );
    expect(queries.every((query) => query.limit === 200)).toBe(true);
  });

  test("選項正確且凍結，缺依賴丟 TypeError", () => {
    expect(ACCOUNT_DELETION_TICK_OPTIONS).toEqual({
      region: "asia-east1",
      schedule: "every 15 minutes",
      timeZone: "Asia/Taipei",
      memory: "256MiB",
      timeoutSeconds: 300,
      minInstances: 0,
      maxInstances: 1,
      retryCount: 0,
    });
    expect(Object.isFrozen(ACCOUNT_DELETION_TICK_OPTIONS)).toBe(true);
    expect(TICK_STATES).toEqual(["cooling_off", "pending_duties", "awaiting_confirmation", "executing"]);
    expect(Object.isFrozen(TICK_STATES)).toBe(true);
    expect(TICK_BATCH_LIMIT).toBe(200);

    const full = {
      db: {},
      FieldPath,
      logger: createLogger(),
      now: () => NOW,
      executeOne: async () => "waiting",
    };
    expect(() => createAccountDeletionTickHandler(full)).not.toThrow();
    for (const key of Object.keys(full)) {
      const deps = { ...full };
      delete deps[key];
      expect(() => createAccountDeletionTickHandler(deps)).toThrow(TypeError);
    }
  });
});
