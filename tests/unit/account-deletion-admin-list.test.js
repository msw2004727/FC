"use strict";

const fs = require("fs");
const path = require("path");
const {
  ADMIN_ACTIONS,
  READ_ROLES,
  CONFIRM_ROLES,
  ERROR_CODES,
  LIST_LIMIT,
  LIST_OPEN_STATES,
  LIST_ROW_KEYS,
  computeCancellable,
  createAccountDeletionAdminHandler,
} = require("../../functions/account-deletion-admin");
const {
  isValidRestoreSnapshot,
  EXEC_CURSORS,
} = require("../../functions/account-deletion-execute");

const NOW = 1700000000000;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const SEED_COMMITMENT = "a".repeat(64);
const SEED_VALUE = "b".repeat(64);
const SUMMARY_HASH = "f".repeat(64);
const ADMIN_SRC_PATH = path.resolve(__dirname, "../../functions/account-deletion-admin.js");
const INDEX_SRC_PATH = path.resolve(__dirname, "../../functions/index.js");

class FakeHttpsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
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

class DocRef {
  constructor(db, docPath) {
    this.db = db;
    this.path = docPath;
    const segments = docPath.split("/");
    this.id = segments[segments.length - 1];
  }
  async get() {
    return this.db._docGet(this.path);
  }
}

function makeDocSnapshot(db, docPath, selectFields) {
  const stored = db.store.get(docPath);
  const exists = stored !== undefined;
  const ref = new DocRef(db, docPath);
  let projected = stored;
  if (stored !== undefined && Array.isArray(selectFields) && selectFields.length > 0) {
    projected = {};
    for (const f of selectFields) {
      if (Object.prototype.hasOwnProperty.call(stored, f)) projected[f] = stored[f];
    }
  }
  return {
    exists,
    id: ref.id,
    ref,
    get(field) {
      if (!exists) return undefined;
      return getByPath(projected, field);
    },
    data() {
      return exists ? { ...projected } : undefined;
    },
  };
}

function matchesWhere(docPath, fields, clause) {
  let value;
  if (clause.field === "__name__") value = docPath.split("/").pop();
  else value = getByPath(fields, clause.field);
  if (clause.op === "==") return value === clause.value;
  if (clause.op === "in") return Array.isArray(clause.value) && clause.value.includes(value);
  return false;
}

class Query {
  constructor(db, spec) {
    this.db = db;
    this.spec = spec;
  }
  where(field, op, value) {
    return new Query(this.db, { ...this.spec, wheres: [...this.spec.wheres, { field, op, value }] });
  }
  select(...fields) {
    return new Query(this.db, { ...this.spec, selects: fields });
  }
  limit(n) {
    return new Query(this.db, { ...this.spec, limit: n });
  }
  async get() {
    return this.db._queryGet(this.spec);
  }
  doc(id) {
    return new DocRef(this.db, this.spec.path + "/" + id);
  }
}

function createFakeFirestore(initialData) {
  const store = new Map();
  for (const [p, fields] of Object.entries(initialData || {})) store.set(p, { ...fields });

  const db = {
    store,
    calls: [],
    queryFailure: null,
    getAllError: null,
    transactionCount: 0,
    collection(p) {
      return new Query(db, { path: p, wheres: [], selects: [], limit: null });
    },
    doc(p) {
      return new DocRef(db, p);
    },
    async getAll(...args) {
      const refs = [];
      let options = null;
      for (const arg of args) {
        if (arg && typeof arg.path === "string") refs.push(arg);
        else if (arg && typeof arg === "object" && !Array.isArray(arg)) options = arg;
      }
      const info = { type: "getAll", paths: refs.map((r) => r.path), options };
      db.calls.push(info);
      if (db.getAllError) throw db.getAllError;
      const fieldMask = options && Array.isArray(options.fieldMask) ? options.fieldMask : null;
      return refs.map((r) => makeDocSnapshot(db, r.path, fieldMask));
    },
    async runTransaction() {
      db.transactionCount += 1;
      throw new Error("runTransaction should not be called by list path");
    },
    _matchingPaths(spec) {
      const prefix = spec.path + "/";
      return [...store.keys()].sort().filter((p) => {
        if (!p.startsWith(prefix)) return false;
        if (p.slice(prefix.length).includes("/")) return false;
        const fields = store.get(p) || {};
        return spec.wheres.every((clause) => matchesWhere(p, fields, clause));
      });
    },
    async _queryGet(spec) {
      const info = {
        type: "query_get",
        collection: spec.path.split("/").pop(),
        wheres: spec.wheres,
        selects: spec.selects,
        limit: spec.limit,
      };
      db.calls.push(info);
      if (db.queryFailure && db.queryFailure.match(info)) throw db.queryFailure.error;
      let paths = db._matchingPaths(spec);
      if (spec.limit !== null && spec.limit !== undefined) paths = paths.slice(0, spec.limit);
      const docs = paths.map((p) => makeDocSnapshot(db, p, spec.selects.length > 0 ? spec.selects : null));
      return { docs, size: docs.length };
    },
    async _docGet(p) {
      const info = { type: "doc_get", path: p };
      db.calls.push(info);
      return makeDocSnapshot(db, p, null);
    },
  };
  return db;
}

function makeLogger() {
  const logger = {
    records: [],
    info(message, meta) { logger.records.push({ level: "info", message, meta }); },
    warn(message, meta) { logger.records.push({ level: "warn", message, meta }); },
    error(message, meta) { logger.records.push({ level: "error", message, meta }); },
  };
  return logger;
}

function baseRecord(overrides = {}) {
  return {
    caseId: "DR-1214-ABCD",
    seedCommitment: SEED_COMMITMENT,
    seed: SEED_VALUE,
    summary: { foo: 1 },
    uid: "U_TEST_someold",
    state: "awaiting_confirmation",
    requestedAt: NOW - 2 * DAY_MS,
    summaryHash: null,
    summaryIssuedAt: null,
    executionStartedAt: null,
    manualFrom: null,
    withdrawnBy: null,
    completedAt: null,
    ...overrides,
  };
}

function makeHarness(options = {}) {
  const data = {
    "accountDeletionConfig/runtime": { enabled: options.enabled !== undefined ? options.enabled : true },
    ...(options.data || {}),
  };
  if (options.removeConfig) delete data["accountDeletionConfig/runtime"];
  const db = createFakeFirestore(data);
  if (options.queryFailure) db.queryFailure = options.queryFailure;
  if (options.getAllError) db.getAllError = options.getAllError;
  const logger = makeLogger();
  const writeAudit = jest.fn();
  const role = options.callerRole !== undefined ? options.callerRole : "super_admin";
  const handler = createAccountDeletionAdminHandler({
    db,
    FieldPath: { documentId: () => "__name__" },
    FieldValue: { delete: () => "__delete__", serverTimestamp: () => "__ts__" },
    HttpsError: FakeHttpsError,
    logger,
    getStorage: () => ({}),
    getAuth: () => ({}),
    getCallerRole: async () => role,
    getUserRole: async () => "user",
    getFirestore: () => { throw new Error("list 不應讀賽事庫"); },
    writeAudit,
    now: () => NOW,
  });
  return { db, logger, handler, writeAudit };
}

async function call(handler, request) {
  try {
    const result = await handler(request);
    return { result, error: null };
  } catch (error) {
    return { result: null, error };
  }
}

const CASE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
function encodeSuffix(n) {
  let s = "";
  let v = n;
  for (let i = 0; i < 4; i++) {
    s = CASE_ALPHABET[v % 32] + s;
    v = Math.floor(v / 32);
  }
  return s;
}
function makeCaseId(i) {
  const year = 1214 + (i % 7000);
  return "DR-" + String(year).padStart(4, "0") + "-" + encodeSuffix(i);
}

describe("accountDeletionAdmin list action", () => {
  test("未登入 → unauthenticated，且無任何 accountDeletionRequests 查詢", async () => {
    const { db, handler } = makeHarness();
    const { error } = await call(handler, { data: { action: "list" } });
    expect(error).toBeInstanceOf(FakeHttpsError);
    expect(error.code).toBe("unauthenticated");
    expect(db.calls.filter((c) => c.collection === "accountDeletionRequests")).toHaveLength(0);
  });

  test("admin → permission-denied OWNER_ONLY", async () => {
    const { db, handler } = makeHarness({ callerRole: "admin" });
    const { error } = await call(handler, { auth: { uid: "U_TEST_admin001" }, data: { action: "list" } });
    expect(error.code).toBe("permission-denied");
    expect(error.message).toBe(ERROR_CODES.OWNER_ONLY);
    expect(db.calls.filter((c) => c.collection === "accountDeletionRequests")).toHaveLength(0);
  });

  test("reviewer → permission-denied ADMIN_ONLY", async () => {
    const { db, handler } = makeHarness({ callerRole: "reviewer" });
    const { error } = await call(handler, { auth: { uid: "U_TEST_rev001" }, data: { action: "list" } });
    expect(error.code).toBe("permission-denied");
    expect(error.message).toBe(ERROR_CODES.ADMIN_ONLY);
    expect(db.calls.filter((c) => c.collection === "accountDeletionRequests")).toHaveLength(0);
  });

  test("user → permission-denied", async () => {
    const { db, handler } = makeHarness({ callerRole: "user" });
    const { error } = await call(handler, { auth: { uid: "U_TEST_user001" }, data: { action: "list" } });
    expect(error.code).toBe("permission-denied");
    expect(db.calls.filter((c) => c.collection === "accountDeletionRequests")).toHaveLength(0);
  });

  test("總開關關閉（runtime 文件不存在）→ 照樣回清單 enabled: false", async () => {
    const { handler } = makeHarness({
      removeConfig: true,
      data: { "accountDeletionRequests/U_TEST_list001": baseRecord({ caseId: "DR-1214-ABCD" }) },
    });
    const { result, error } = await call(handler, { auth: { uid: "U_TEST_owner001" }, data: { action: "list" } });
    expect(error).toBeNull();
    expect(result.enabled).toBe(false);
  });

  test("總開關關閉（enabled: false）→ 照樣回清單 enabled: false", async () => {
    const { handler } = makeHarness({
      enabled: false,
      data: { "accountDeletionRequests/U_TEST_list001": baseRecord({ caseId: "DR-1214-ABCD" }) },
    });
    const { result, error } = await call(handler, { auth: { uid: "U_TEST_owner001" }, data: { action: "list" } });
    expect(error).toBeNull();
    expect(result.enabled).toBe(false);
  });

  test("總開關開啟 → enabled: true", async () => {
    const { handler } = makeHarness({
      enabled: true,
      data: { "accountDeletionRequests/U_TEST_list001": baseRecord({ caseId: "DR-1214-ABCD" }) },
    });
    const { result, error } = await call(handler, { auth: { uid: "U_TEST_owner001" }, data: { action: "list" } });
    expect(error).toBeNull();
    expect(result.enabled).toBe(true);
  });

  test.each([
    [123],
    [true],
    [{ x: 1 }],
    [["executing"]],
  ])("manualFrom 非字串（%p）→ 該列為 null", async (manualFrom) => {
    const { handler } = makeHarness({
      data: {
        "accountDeletionRequests/U_TEST_list001": baseRecord({ caseId: "DR-1214-ABCD", manualFrom }),
      },
    });
    const { result, error } = await call(handler, { auth: { uid: "U_TEST_owner001" }, data: { action: "list" } });
    expect(error).toBeNull();
    expect(result.items[0].manualFrom).toBeNull();
  });

  test("manualFrom 為字串 → 原樣回傳", async () => {
    const { handler } = makeHarness({
      data: {
        "accountDeletionRequests/U_TEST_list001": baseRecord({ caseId: "DR-1214-ABCD", manualFrom: "executing" }),
      },
    });
    const { result, error } = await call(handler, { auth: { uid: "U_TEST_owner001" }, data: { action: "list" } });
    expect(error).toBeNull();
    expect(result.items[0].manualFrom).toBe("executing");
  });

  test("只列未結案，查詢 where 是 state in 五個值", async () => {
    const { db, handler } = makeHarness({
      data: {
        "accountDeletionRequests/U_TC_list001": baseRecord({ caseId: "DR-1214-ABCD", state: "cooling_off" }),
        "accountDeletionRequests/U_TC_done001": baseRecord({
          caseId: "DR-1214-BCDE", state: "completed",
          summaryHash: SUMMARY_HASH, summaryIssuedAt: NOW - 9 * DAY_MS,
          executionStartedAt: NOW - 8 * DAY_MS, completedAt: NOW - 1 * DAY_MS,
        }),
        "accountDeletionRequests/U_TC_with001": baseRecord({
          caseId: "DR-1214-CDEF", state: "withdrawn", withdrawnBy: "self",
        }),
      },
    });
    const { result, error } = await call(handler, { auth: { uid: "U_TEST_owner001" }, data: { action: "list" } });
    expect(error).toBeNull();
    expect(result.items.map((r) => r.caseId)).toEqual(["DR-1214-ABCD"]);
    const queryCall = db.calls.find((c) => c.type === "query_get" && c.collection === "accountDeletionRequests");
    expect(queryCall.wheres).toEqual([
      { field: "state", op: "in", value: [...LIST_OPEN_STATES] },
    ]);
    expect(queryCall.selects).not.toContain("seed");
    expect(queryCall.selects).not.toContain("summary");
    expect(queryCall.selects).not.toContain("uid");
    expect(queryCall.selects).not.toContain("leaseUntil");
  });

  test("超過上限 → truncated: true，回傳上限筆數", async () => {
    const data = {};
    for (let i = 0; i < LIST_LIMIT + 1; i++) {
      data["accountDeletionRequests/U_TC_cap" + i] = baseRecord({ caseId: makeCaseId(i) });
    }
    const { db, logger, handler } = makeHarness({ data });
    const { result, error } = await call(handler, { auth: { uid: "U_TEST_owner001" }, data: { action: "list" } });
    expect(error).toBeNull();
    expect(result.items).toHaveLength(LIST_LIMIT);
    expect(result.truncated).toBe(true);
    const truncWarns = logger.records.filter((r) => r.level === "warn" && r.message === "[accountDeletionAdmin] list truncated");
    expect(truncWarns).toHaveLength(1);
    expect(JSON.stringify(truncWarns)).not.toContain("U_TC_cap");
    expect(JSON.stringify(truncWarns)).not.toContain("U_TEST_owner001");
    const queryCall = db.calls.find((c) => c.type === "query_get" && c.collection === "accountDeletionRequests");
    expect(queryCall.limit).toBe(LIST_LIMIT + 1);
  });

  test("剛好上限 → truncated: false", async () => {
    const data = {};
    for (let i = 0; i < LIST_LIMIT; i++) {
      data["accountDeletionRequests/U_TC_cap" + i] = baseRecord({ caseId: makeCaseId(i) });
    }
    const { logger, handler } = makeHarness({ data });
    const { result, error } = await call(handler, { auth: { uid: "U_TEST_owner001" }, data: { action: "list" } });
    expect(error).toBeNull();
    expect(result.items).toHaveLength(LIST_LIMIT);
    expect(result.truncated).toBe(false);
    expect(logger.records.filter((r) => r.message === "[accountDeletionAdmin] list truncated")).toHaveLength(0);
  });

  test("依 deadlineAt 排序，不合法排最後", async () => {
    const base = NOW - 10 * DAY_MS;
    const { handler } = makeHarness({
      data: {
        "accountDeletionRequests/U_TC_s1": baseRecord({ caseId: "DR-1214-ABCD", requestedAt: base }),
        "accountDeletionRequests/U_TC_s2": baseRecord({ caseId: "DR-1214-BCDE", requestedAt: base - 5 * DAY_MS }),
        "accountDeletionRequests/U_TC_s3": baseRecord({ caseId: "DR-1214-CDEF", requestedAt: base + 3 * DAY_MS }),
        "accountDeletionRequests/U_TC_s4": (() => {
          const r = baseRecord({ caseId: "DR-1214-DEFG", requestedAt: base });
          delete r.completedAt;
          return r;
        })(),
      },
    });
    const { result, error } = await call(handler, { auth: { uid: "U_TEST_owner001" }, data: { action: "list" } });
    expect(error).toBeNull();
    expect(result.items.map((r) => r.caseId)).toEqual([
      "DR-1214-BCDE", "DR-1214-ABCD", "DR-1214-CDEF", "DR-1214-DEFG",
    ]);
    expect(result.items[0].deadlineAt).toBe(base - 5 * DAY_MS + 30 * DAY_MS);
    expect(result.items[3].deadlineAt).toBeNull();
  });

  test("dayN：當天送出為 1，8 天前為 9", async () => {
    const { handler } = makeHarness({
      data: {
        "accountDeletionRequests/U_TC_day1": baseRecord({ caseId: "DR-1214-ABCD", requestedAt: NOW }),
        "accountDeletionRequests/U_TC_day9": baseRecord({ caseId: "DR-1214-BCDE", requestedAt: NOW - 8 * DAY_MS }),
      },
    });
    const { result, error } = await call(handler, { auth: { uid: "U_TEST_owner001" }, data: { action: "list" } });
    expect(error).toBeNull();
    const byId = Object.fromEntries(result.items.map((r) => [r.caseId, r.dayN]));
    expect(byId["DR-1214-ABCD"]).toBe(1);
    expect(byId["DR-1214-BCDE"]).toBe(9);
  });

  test("confirmationExpired：摘要過期 73 小時 → true；1 小時 → false；無摘要 → false", async () => {
    const { handler } = makeHarness({
      data: {
        "accountDeletionRequests/U_TC_exp1": baseRecord({
          caseId: "DR-1214-ABCD", state: "awaiting_confirmation",
          requestedAt: NOW - 5 * DAY_MS,
          summaryHash: SUMMARY_HASH, summaryIssuedAt: NOW - 73 * HOUR_MS,
        }),
        "accountDeletionRequests/U_TC_exp2": baseRecord({
          caseId: "DR-1214-BCDE", state: "awaiting_confirmation",
          requestedAt: NOW - 5 * DAY_MS,
          summaryHash: SUMMARY_HASH, summaryIssuedAt: NOW - 1 * HOUR_MS,
        }),
        "accountDeletionRequests/U_TC_exp3": baseRecord({
          caseId: "DR-1214-CDEF", state: "awaiting_confirmation",
          requestedAt: NOW - 5 * DAY_MS,
        }),
      },
    });
    const { result, error } = await call(handler, { auth: { uid: "U_TEST_owner001" }, data: { action: "list" } });
    expect(error).toBeNull();
    const byId = Object.fromEntries(result.items.map((r) => [r.caseId, r.confirmationExpired]));
    expect(byId["DR-1214-ABCD"]).toBe(true);
    expect(byId["DR-1214-BCDE"]).toBe(false);
    expect(byId["DR-1214-CDEF"]).toBe(false);
  });

  test("users 文件不存在 → displayName 為空字串，不丟錯", async () => {
    const { handler } = makeHarness({
      data: { "accountDeletionRequests/U_TC_miss001": baseRecord({ caseId: "DR-1214-ABCD" }) },
    });
    const { result, error } = await call(handler, { auth: { uid: "U_TEST_owner001" }, data: { action: "list" } });
    expect(error).toBeNull();
    expect(result.items).toHaveLength(1);
    expect(result.items[0].displayName).toBe("");
  });

  test("users 文件存在 → 回 displayName，getAll fieldMask 恰好 [\"displayName\"]", async () => {
    const { db, handler } = makeHarness({
      data: {
        "accountDeletionRequests/U_TC_name001": baseRecord({ caseId: "DR-1214-ABCD" }),
        "users/U_TC_name001": { displayName: "  測試名甲  " },
      },
    });
    const { result, error } = await call(handler, { auth: { uid: "U_TEST_owner001" }, data: { action: "list" } });
    expect(error).toBeNull();
    expect(result.items[0].displayName).toBe("測試名甲");
    const getAllCall = db.calls.find((c) => c.type === "getAll");
    expect(getAllCall).toBeTruthy();
    expect(getAllCall.options).toEqual({ fieldMask: ["displayName"] });
  });

  test("getAll 失敗 → 全部空字串、不丟錯、有 warn，meta 不含名字或 uid", async () => {
    const err = new Error("boom");
    err.code = "unavailable";
    const { logger, handler } = makeHarness({
      data: {
        "accountDeletionRequests/U_TC_g001": baseRecord({ caseId: "DR-1214-ABCD" }),
        "users/U_TC_g001": { displayName: "測試名乙" },
      },
      getAllError: err,
    });
    const { result, error } = await call(handler, { auth: { uid: "U_TEST_owner001" }, data: { action: "list" } });
    expect(error).toBeNull();
    expect(result.items[0].displayName).toBe("");
    const warns = logger.records.filter((r) => r.level === "warn");
    expect(warns.length).toBeGreaterThanOrEqual(1);
    const warnJson = JSON.stringify(warns);
    expect(warnJson).not.toContain("測試名乙");
    expect(warnJson).not.toContain("U_TC_g001");
  });

  test("key 白名單與不外洩", async () => {
    const { handler } = makeHarness({
      data: {
        "accountDeletionRequests/U_TC_safe001": baseRecord({
          caseId: "DR-1214-ABCD",
          lockoutRestore: { version: 1, authExists: true, disabled: false, customClaims: null, grantsExists: false, grantsData: null },
        }),
        "users/U_TC_safe001": { displayName: "測試名丙" },
      },
    });
    const { result, error } = await call(handler, { auth: { uid: "U_TEST_owner001" }, data: { action: "list" } });
    expect(error).toBeNull();
    expect(Object.keys(result)).toEqual(["action", "enabled", "truncated", "limit", "items"]);
    for (const row of result.items) {
      expect(Object.keys(row)).toEqual([...LIST_ROW_KEYS]);
    }
    const json = JSON.stringify(result);
    expect(json).not.toContain("U_TC_safe001");
    expect(json).not.toContain(SEED_VALUE);
    expect(json).not.toContain(SEED_COMMITMENT);
    expect(json).not.toContain("\"summary\"");
    expect(json).not.toContain("lockoutRestore");
    expect(json).not.toContain("\"version\"");
  });

  test("log/稽核：info 一筆、遮罩、meta 恰兩鍵、不寫稽核、不呼叫 runTransaction", async () => {
    const { db, logger, handler, writeAudit } = makeHarness({
      data: {
        "accountDeletionRequests/U_TC_log001": baseRecord({ caseId: "DR-1214-ABCD" }),
        "users/U_TC_log001": { displayName: "測試名丁" },
      },
    });
    const { error } = await call(handler, { auth: { uid: "U_TEST_owner001" }, data: { action: "list" } });
    expect(error).toBeNull();
    const infoRecords = logger.records.filter((r) => r.level === "info");
    expect(infoRecords).toHaveLength(1);
    expect(infoRecords[0].message).toBe("[accountDeletionAdmin] list");
    expect(Object.keys(infoRecords[0].meta)).toEqual(["caller", "count"]);
    expect(infoRecords[0].meta.caller).not.toBe("U_TEST_owner001");
    const logJson = JSON.stringify(logger.records);
    expect(logJson).not.toContain("測試名丁");
    expect(logJson).not.toContain("U_TEST_owner001");
    expect(writeAudit).not.toHaveBeenCalled();
    expect(db.transactionCount).toBe(0);
  });

  test("list 不需要 caseId", async () => {
    const { handler } = makeHarness({
      data: { "accountDeletionRequests/U_TC_nc001": baseRecord({ caseId: "DR-1214-ABCD" }) },
    });
    const { result, error } = await call(handler, { auth: { uid: "U_TEST_owner001" }, data: { action: "list" } });
    expect(error).toBeNull();
    expect(result.action).toBe("list");
  });

  test("查詢失敗 → internal / LIST_FAILED，error meta 只有 code", async () => {
    const err = new Error("boom");
    err.code = "unavailable";
    const { logger, handler } = makeHarness({
      queryFailure: {
        match: (info) => info.type === "query_get" && info.collection === "accountDeletionRequests",
        error: err,
      },
    });
    const { error } = await call(handler, { auth: { uid: "U_TEST_owner001" }, data: { action: "list" } });
    expect(error.code).toBe("internal");
    expect(error.message).toBe(ERROR_CODES.LIST_FAILED);
    const errorLogs = logger.records.filter((r) => r.level === "error");
    expect(errorLogs).toHaveLength(1);
    expect(Object.keys(errorLogs[0].meta)).toEqual(["code"]);
    expect(errorLogs[0].meta.code).toBe("unavailable");
  });

  describe("computeCancellable 表格", () => {
    const mods = { isValidRestoreSnapshot, EXEC_CURSORS };
    const validSnap = { version: 1, authExists: true, disabled: false, customClaims: null, grantsExists: false, grantsData: null };
    const cases = [
      ["cooling_off", {}, true],
      ["pending_duties", {}, true],
      ["awaiting_confirmation", {}, true],
      ["manual_review", { manualFrom: "pending_duties" }, true],
      ["executing", { execCursor: "step1_lockout" }, true],
      ["executing", { execCursor: "step1_lockout", lockoutRestore: validSnap }, true],
      ["executing", { execCursor: "step1_lockout", lockoutRestore: { version: 99 } }, false],
      ["executing", { execCursor: "step2_wait", lockoutRestore: validSnap }, true],
      ["executing", { execCursor: "step2_wait" }, false],
      ["executing", { execCursor: "step3_ready", lockoutRestore: validSnap }, false],
      ["manual_review", { manualFrom: "executing", execCursor: "step1_lockout" }, false],
      ["manual_review", { manualFrom: "executing", execCursor: "step1_lockout", lockoutRestore: validSnap }, true],
      ["manual_review", { manualFrom: "executing", execCursor: "step2_wait", lockoutRestore: validSnap }, true],
      ["manual_review", { manualFrom: "executing", execCursor: "step3_ready", lockoutRestore: validSnap }, false],
      ["withdrawn", {}, false],
      ["completed", {}, false],
    ];
    for (const [state, overrides, expected] of cases) {
      test("state=" + state + " overrides=" + JSON.stringify(Object.keys(overrides)) + " → " + expected, () => {
        const doc = { state, ...overrides };
        expect(computeCancellable(doc, mods)).toBe(expected);
      });
    }
    test("null → false", () => {
      expect(computeCancellable(null, mods)).toBe(false);
    });
    test("executing 無 execCursor 有合法快照 → 預設 step1、true", () => {
      expect(computeCancellable({ state: "executing", lockoutRestore: validSnap }, mods)).toBe(true);
    });
  });

  test("list 每筆 cancellable 與 computeCancellable 一致", async () => {
    const modsForCompute = { isValidRestoreSnapshot, EXEC_CURSORS };
    const validSnap = { version: 1, authExists: true, disabled: false, customClaims: null, grantsExists: false, grantsData: null };
    const docA = baseRecord({
      caseId: "DR-1214-ABCD", state: "executing", execCursor: "step1_lockout",
      requestedAt: NOW - 10 * DAY_MS, summaryHash: SUMMARY_HASH, summaryIssuedAt: NOW - 2 * DAY_MS,
      executionStartedAt: NOW - 1 * HOUR_MS,
    });
    const docB = baseRecord({
      caseId: "DR-1214-BCDE", state: "executing", execCursor: "step2_wait",
      lockoutRestore: validSnap, requestedAt: NOW - 10 * DAY_MS,
      summaryHash: SUMMARY_HASH, summaryIssuedAt: NOW - 2 * DAY_MS,
      executionStartedAt: NOW - 1 * HOUR_MS,
    });
    const { handler } = makeHarness({
      data: {
        "accountDeletionRequests/U_TC_cc001": docA,
        "accountDeletionRequests/U_TC_cc002": docB,
      },
    });
    const { result, error } = await call(handler, { auth: { uid: "U_TEST_owner001" }, data: { action: "list" } });
    expect(error).toBeNull();
    const byId = Object.fromEntries(result.items.map((r) => [r.caseId, r.cancellable]));
    expect(byId["DR-1214-ABCD"]).toBe(computeCancellable(docA, modsForCompute));
    expect(byId["DR-1214-BCDE"]).toBe(computeCancellable(docB, modsForCompute));
  });

  test("靜態：computeCancellable 出現在 handleResume 與 handleList 內，且不再有 execStarted &&", () => {
    const src = fs.readFileSync(ADMIN_SRC_PATH, "utf8");
    const matches = src.match(/computeCancellable\(/g) || [];
    expect(matches.length).toBeGreaterThanOrEqual(3);
    const resumeIdx = src.indexOf("async function handleResume");
    const listIdx = src.indexOf("async function handleList");
    expect(resumeIdx).toBeGreaterThan(0);
    expect(listIdx).toBeGreaterThan(resumeIdx);
    expect(src.slice(resumeIdx, listIdx)).toContain("computeCancellable(");
    expect(src.slice(listIdx)).toContain("computeCancellable(");
    expect(src).not.toContain("cancellable = execStarted &&");
  });

  test("await 靜態：getCallerRole( 與 readAccountDeletionEnabled(db) 都有 await", () => {
    const src = fs.readFileSync(ADMIN_SRC_PATH, "utf8");
    let m;
    let bad = 0;
    const callerRe = /(await\s+)?getCallerRole\(/g;
    while ((m = callerRe.exec(src)) !== null) {
      if (!m[1]) bad += 1;
    }
    expect(bad).toBe(0);
    let bad2 = 0;
    const enabledRe = /(await\s+)?readAccountDeletionEnabled\(db\)/g;
    while ((m = enabledRe.exec(src)) !== null) {
      if (!m[1]) bad2 += 1;
    }
    expect(bad2).toBe(0);
  });

  test("index.js 接線：accountDeletionAdmin 使用 getCallerRoleWithFallback，動作常數與角色表正確", () => {
    const src = fs.readFileSync(INDEX_SRC_PATH, "utf8");
    const lines = src.split("\n");
    const idx = lines.findIndex((line) => line.includes("exports.accountDeletionAdmin = "));
    expect(idx).toBeGreaterThan(-1);
    const block = lines.slice(idx, idx + 60).join("\n");
    expect(block).toContain("getCallerRole: getCallerRoleWithFallback");
    expect([...ADMIN_ACTIONS]).toEqual(["dryRun", "confirm", "cancel", "resume", "list"]);
    expect(READ_ROLES).not.toContain("reviewer");
    expect([...CONFIRM_ROLES]).toEqual(["super_admin"]);
  });
});

describe("list 的 manualStep（W7，顧問 §3.1773）", () => {
  const manualBase = (overrides) => baseRecord({
    state: "manual_review", manualFrom: "executing", summaryHash: SUMMARY_HASH,
    summaryIssuedAt: NOW - DAY_MS, executionStartedAt: NOW - HOUR_MS, execCursor: "step2_wait", ...overrides,
  });

  test("manual_review 且值在白名單內時回原值，查詢 selects 含 manualStep", async () => {
    const harness = makeHarness({
      data: {
        "accountDeletionRequests/U_TEST_list001": manualBase({ manualStep: "step2_wait" }),
      },
    });
    const { result } = await call(harness.handler, {
      auth: { uid: "U_TEST_owner001" },
      data: { action: "list" },
    });
    expect(result.items[0].manualStep).toBe("step2_wait");
    const queryGet = harness.db.calls.find(
      (c) => c.type === "query_get" && c.collection === "accountDeletionRequests"
    );
    expect(queryGet.selects).toContain("manualStep");
  });

  test.each(["auth/internal-error", 123, "", "step9_x"])(
    "manualStep 不合法值 %p 一律回 null",
    async (badValue) => {
      const harness = makeHarness({
        data: {
          "accountDeletionRequests/U_TEST_list001": manualBase({ manualStep: badValue }),
        },
      });
      const { result } = await call(harness.handler, {
        auth: { uid: "U_TEST_owner001" },
        data: { action: "list" },
      });
      expect(result.items[0].manualStep).toBeNull();
    }
  );

  test("state 非 manual_review（executing）時 manualStep 回 null", async () => {
    const harness = makeHarness({
      data: {
        "accountDeletionRequests/U_TEST_list001": baseRecord({
          state: "executing",
          summaryHash: SUMMARY_HASH,
          summaryIssuedAt: NOW - DAY_MS,
          executionStartedAt: NOW - HOUR_MS,
          execCursor: "step3_ready",
          manualStep: "step1_lockout",
        }),
      },
    });
    const { result } = await call(harness.handler, {
      auth: { uid: "U_TEST_owner001" },
      data: { action: "list" },
    });
    expect(result.items[0].manualStep).toBeNull();
  });
});

describe("list 的 lockUncertain（A5，顧問 §3.1856）", () => {
  const manualBase = (overrides) => baseRecord({
    state: "manual_review", manualFrom: "executing", summaryHash: SUMMARY_HASH,
    summaryIssuedAt: NOW - DAY_MS, executionStartedAt: NOW - HOUR_MS, execCursor: "step2_wait", ...overrides,
  });

  test("只有值為 true 才回 true，查詢 selects 含 lockUncertain", async () => {
    const harness = makeHarness({
      data: {
        "accountDeletionRequests/U_TEST_list001": manualBase({ caseId: "DR-1214-AAAA", lockUncertain: true }),
        "accountDeletionRequests/U_TEST_list002": manualBase({ caseId: "DR-1214-AAAB", lockUncertain: "true" }),
        "accountDeletionRequests/U_TEST_list003": manualBase({ caseId: "DR-1214-AAAC" }),
      },
    });
    const { result } = await call(harness.handler, {
      auth: { uid: "U_TEST_owner001" },
      data: { action: "list" },
    });
    const byCase = Object.fromEntries(result.items.map((row) => [row.caseId, row.lockUncertain]));
    expect(byCase).toEqual({ "DR-1214-AAAA": true, "DR-1214-AAAB": false, "DR-1214-AAAC": false });
    const queryGet = harness.db.calls.find(
      (c) => c.type === "query_get" && c.collection === "accountDeletionRequests"
    );
    expect(queryGet.selects).toContain("lockUncertain");
  });
});
describe("list 的 restoreStuck（A6，顧問 §3.1856）", () => {
  test("撤回後補還原卡住的申請（withdrawn＋restoreStuck）列進清單、帶 restoreStuck；只有 restorePending 的不列", async () => {
    const harness = makeHarness({
      data: {
        "accountDeletionRequests/U_TEST_list001": baseRecord({ caseId: "DR-1214-AAAA" }),
        "accountDeletionRequests/U_TEST_list002": baseRecord({
          caseId: "DR-1214-AAAB", state: "withdrawn", withdrawnBy: "owner", restorePending: true, restoreStuck: true,
        }),
        "accountDeletionRequests/U_TEST_list003": baseRecord({
          caseId: "DR-1214-AAAC", state: "withdrawn", withdrawnBy: "self", restorePending: true,
        }),
      },
    });
    const { result } = await call(harness.handler, { auth: { uid: "U_TEST_owner001" }, data: { action: "list" } });
    const byCase = Object.fromEntries(result.items.map((row) => [row.caseId, [row.state, row.restoreStuck]]));
    expect(byCase).toEqual({
      "DR-1214-AAAA": ["awaiting_confirmation", false],
      "DR-1214-AAAB": ["withdrawn", true],
    });
  });
});
describe("後台清單不帶查詢碼（§3.2217）", () => {
  test("申請文件有 statusCode：清單欄位、回應與紀錄都沒有", async () => {
    const code = "K7QM3XRP9TDH";
    const { db, logger, handler } = makeHarness({
      data: { "accountDeletionRequests/U_TC_code001": baseRecord({ caseId: "DR-1214-ABCD", statusCode: code }) },
    });
    const { result, error } = await call(handler, { auth: { uid: "U_TEST_owner001" }, data: { action: "list" } });
    expect(error).toBeNull();
    expect(result.items).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(code);
    expect(JSON.stringify(result)).not.toContain("statusCode");
    expect(JSON.stringify(logger.records)).not.toContain(code);
    for (const query of db.calls.filter((c) => c.type === "query_get")) expect(query.selects).not.toContain("statusCode");
    expect(LIST_ROW_KEYS).not.toContain("statusCode");
  });
});
