"use strict";

const fs = require("fs");
const path = require("path");
const {
  ACCOUNT_DELETION_ADMIN_OPTIONS,
  WRITE_LIMIT,
  ERROR_CODES,
  createAccountDeletionAdminHandler,
} = require("../../functions/account-deletion-admin");
const { toPlanTable, loadLocationTable } = require("../../functions/account-deletion-locations");
const { CONFIRMATION_VALID_HOURS, HOUR_MS, getDeadlines } = require("../../functions/account-deletion-state");
// 同一組測試資料的 planDigest 固定值；回應的時間欄位不進摘要雜湊，值必須不變。
// §3.2231 起摘要多了 summary.commentMode（沒設定生效日＝keep）：原值 746f4c36…，拿掉 commentMode 仍會算回原值。
const GOLDEN_PLAN_DIGEST = "d1e55a93fe99e8c07f785f7517a08f50018f31967774b0fc27079bc7de8a59cf";

const UID = "U_TEST_alice001";
const CASE_ID = "DR-1214-ABCD";
const SEED = "a".repeat(64);
const NOW = 1700000000000;
const DAY_MS = 24 * 60 * 60 * 1000;
const PROJECT_ID = "demo-test";
const FieldPath = { documentId: () => "__name__" };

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
  constructor(db, path) {
    this.db = db;
    this.path = path;
    const segments = path.split("/");
    this.id = segments[segments.length - 1];
    this.parent = new CollectionRef(db, segments.slice(0, -1).join("/"));
  }

  async get() {
    return this.db._docGet(this.path);
  }
}

class CollectionRef {
  constructor(db, path) {
    this.db = db;
    this.path = path;
    const segments = path.split("/");
    this.id = segments[segments.length - 1];
    const parentPath = segments.slice(0, -1).join("/");
    this.parent = parentPath === "" ? null : new DocRef(db, parentPath);
  }
}

function makeDocSnapshot(db, path) {
  const fields = db.store.get(path);
  const exists = fields !== undefined;
  const ref = new DocRef(db, path);
  return {
    exists,
    id: ref.id,
    ref,
    get(field) {
      if (!exists) return undefined;
      return getByPath(fields, field);
    },
    data() {
      return exists ? { ...fields } : undefined;
    },
  };
}

function matchesWhere(db, docPath, clause) {
  const fields = db.store.get(docPath) || {};
  let value;
  if (clause.field === "__name__") value = docPath.split("/").pop();
  else value = getByPath(fields, clause.field);

  if (clause.op === "==") return value === clause.value;
  if (clause.op === "array-contains") return Array.isArray(value) && value.includes(clause.value);
  if (clause.op === "in") return Array.isArray(clause.value) && clause.value.includes(value);
  if (clause.op === ">=") return value >= clause.value;
  if (clause.op === "<") return value < clause.value;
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

  count() {
    return { get: async () => this.db._queryCount(this.spec) };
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
  for (const [docPath, fields] of Object.entries(initialData || {})) store.set(docPath, { ...fields });

  const db = {
    store,
    calls: [],
    failures: [],
    transactionCount: 0,
    transactionError: null,
    onTransactionStart: null,
    collection(p) {
      return new Query(db, { kind: "collection", path: p, wheres: [], selects: [], limit: null });
    },
    collectionGroup(name) {
      return new Query(db, { kind: "group", collection: name, wheres: [], selects: [], limit: null });
    },
    doc(p) {
      return new DocRef(db, p);
    },
    async getAll(...args) {
      const refs = [];
      for (const arg of args) {
        if (arg && typeof arg.path === "string") refs.push(arg);
      }
      const info = { type: "getAll", paths: refs.map((ref) => ref.path) };
      db.calls.push(info);
      db._checkFailures(info);
      return refs.map((ref) => makeDocSnapshot(db, ref.path));
    },
    async runTransaction(fn) {
      db.transactionCount += 1;
      if (db.transactionError) throw db.transactionError;
      if (typeof db.onTransactionStart === "function") db.onTransactionStart(db);
      const updates = [];
      const tx = {
        get: async (ref) => makeDocSnapshot(db, ref.path),
        update: (ref, fields) => { updates.push({ path: ref.path, fields }); },
      };
      const result = await fn(tx);
      for (const update of updates) {
        const current = store.get(update.path) || {};
        store.set(update.path, { ...current, ...update.fields });
      }
      return result;
    },
    _info(spec) {
      return {
        kind: spec.kind,
        path: spec.path || null,
        collection: spec.kind === "collection" ? spec.path.split("/").pop() : spec.collection,
        wheres: spec.wheres,
        limit: spec.limit,
        selects: spec.selects,
      };
    },
    _matchingPaths(spec) {
      const all = [...store.keys()].sort();
      let paths;
      if (spec.kind === "collection") {
        const prefix = spec.path + "/";
        paths = all.filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes("/"));
      } else {
        paths = all.filter((p) => {
          const segments = p.split("/");
          return segments.length >= 2 && segments[segments.length - 2] === spec.collection;
        });
      }
      return paths.filter((p) => spec.wheres.every((clause) => matchesWhere(db, p, clause)));
    },
    _checkFailures(info) {
      for (const failure of db.failures) {
        if (failure.match(info)) throw failure.error;
      }
    },
    async _queryCount(spec) {
      const info = { type: "count", ...db._info(spec) };
      db.calls.push(info);
      db._checkFailures(info);
      const paths = db._matchingPaths(spec);
      return { data: () => ({ count: paths.length }) };
    },
    async _queryGet(spec) {
      const info = { type: "query_get", ...db._info(spec) };
      db.calls.push(info);
      db._checkFailures(info);
      let paths = db._matchingPaths(spec);
      if (spec.limit !== null && spec.limit !== undefined) paths = paths.slice(0, spec.limit);
      const docs = paths.map((p) => makeDocSnapshot(db, p));
      return { docs, size: docs.length };
    },
    async _docGet(p) {
      const info = { type: "doc_get", path: p };
      db.calls.push(info);
      db._checkFailures(info);
      return makeDocSnapshot(db, p);
    },
  };

  return db;
}

function createFakeStorage(bucketFiles) {
  return {
    bucket(name) {
      return {
        async getFiles({ prefix, maxResults }) {
          const all = (bucketFiles[name] || []).filter((file) => file.startsWith(prefix));
          const limited = all.slice(0, maxResults);
          return [limited.map((fileName) => ({ name: fileName }))];
        },
      };
    },
  };
}

function makeSmallTable() {
  const real = loadLocationTable();
  const entries = [
    {
      id: "main.users.doc", db: "main", path: "users/{uid}", action: "delete_user_doc", basis: "own_data",
      decisionRef: null, query: { kind: "doc", path: "users/{uid}" },
    },
    {
      id: "main.events.host", db: "main", path: "events/{eventId}", action: "transfer_host_or_cancel",
      basis: "owner_decision", decisionRef: null,
      query: {
        kind: "query", collection: "events", group: false,
        where: [{ field: "creatorUid", op: "==", value: "{uid}" }],
      },
    },
    {
      id: "main.blocking_duty", db: "main", path: "teams/{teamId}", action: "blocking_duty",
      basis: "owner_decision", decisionRef: null,
      query: {
        kind: "query", collection: "teams", group: false,
        where: [{ field: "leaderUid", op: "==", value: "{uid}" }],
      },
    },
    {
      id: "main.scan", db: "main", path: "events/{eventId}.blockedUidsLog", action: "remove_reference",
      basis: "owner_decision", decisionRef: null, query: { kind: "scan" },
    },
    {
      id: "main.events.blocked", db: "main", path: "events/{eventId}.blockedUidsLog[]",
      action: "remove_reference", basis: "owner_decision", decisionRef: null,
      query: {
        kind: "query", collection: "events", group: false,
        where: [{ field: "blockedUid", op: "==", value: "{uid}" }],
      },
    },
    {
      id: "cp.removal", db: "cp", path: "cpRemovalJobs", action: "cp_removal",
      basis: "existing_cp_removal", decisionRef: null, query: { kind: "cp_delegated" },
    },
    {
      id: "main.none", db: "main", path: "accountDeletionReceipts/{caseId}", action: "none",
      basis: "owner_decision", decisionRef: null, query: { kind: "none" },
    },
    {
      id: "storage.files", db: "storage", path: "images/users/{uid}/", action: "delete_storage",
      basis: "own_data", decisionRef: null,
      query: { kind: "storage_prefix", prefix: "images/users/{uid}/" },
    },
  ];
  const planTable = toPlanTable({ version: "test-loc-v1", entries });
  return {
    version: "test-loc-v1",
    entries,
    planTable,
    exclusions: real.exclusions,
    storageBuckets: real.storageBuckets,
    nonDataRulesMatches: real.nonDataRulesMatches,
  };
}

const SMALL_TABLE = makeSmallTable();

function baseRequestRecord(overrides = {}) {
  return {
    caseId: CASE_ID,
    seedCommitment: SEED,
    state: "awaiting_confirmation",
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

function makeHarness(options = {}) {
  const data = {
    "accountDeletionConfig/runtime": { enabled: true },
    ["accountDeletionRequests/" + UID]: baseRequestRecord(),
    ["users/" + UID]: { isRestricted: false },
    ...(options.data || {}),
  };
  if (options.removeConfig) delete data["accountDeletionConfig/runtime"];
  if (options.configDoc) data["accountDeletionConfig/runtime"] = options.configDoc;
  const db = createFakeFirestore(data);
  const logger = {
    records: [],
    info(message, meta) { logger.records.push({ level: "info", message, meta }); },
    error(message, meta) { logger.records.push({ level: "error", message, meta }); },
  };
  const state = {
    callerRole: options.callerRole !== undefined ? options.callerRole : "admin",
    userRole: options.userRole !== undefined ? options.userRole : "user",
    authUser: options.authUser !== undefined ? options.authUser : { customClaims: {} },
    authError: options.authError || null,
  };
  const handler = createAccountDeletionAdminHandler({
    db,
    FieldPath,
    HttpsError: FakeHttpsError,
    logger,
    getStorage: () => createFakeStorage(options.storageData || {}),
    getAuth: () => ({
      getUser: async () => {
        if (state.authError) throw state.authError;
        return state.authUser;
      },
    }),
    getCallerRole: async () => state.callerRole,
    getUserRole: async () => state.userRole,
    getFirestore: () => createFakeFirestore({ "cpOwnerConfig/removal": { uids: ["admin-caller"] } }),
    now: typeof options.now === "function" ? options.now : () => NOW,
    projectId: PROJECT_ID,
    loadTable: () => SMALL_TABLE,
  });
  return { db, logger, handler, state };
}

function makeRequest(data, withAuth = true) {
  return withAuth ? { auth: { uid: "admin-caller" }, data } : { data };
}

async function call(harness, request) {
  try {
    const result = await harness.handler(request);
    return { result, error: null };
  } catch (error) {
    return { result: null, error };
  }
}

function expectNoUid(value) {
  expect(JSON.stringify(value)).not.toContain(UID);
}

describe("站長後台 Callable：dryRun", () => {
  test("未登入、角色不足與管理角色可通過權限檢查", async () => {
    const h1 = makeHarness();
    let r = await call(h1, makeRequest({ action: "dryRun", caseId: CASE_ID }, false));
    expect(r.error.code).toBe("unauthenticated");
    expect(r.error.message).toBe(ERROR_CODES.UNAUTHENTICATED);

    const h2 = makeHarness({ callerRole: "user" });
    r = await call(h2, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expect(r.error.code).toBe("permission-denied");
    expect(r.error.message).toBe(ERROR_CODES.ADMIN_ONLY);

    const h3 = makeHarness({ callerRole: "coach" });
    r = await call(h3, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expect(r.error.code).toBe("permission-denied");

    const h4 = makeHarness({ callerRole: "admin" });
    r = await call(h4, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expect(r.error).toBeNull();
    expect(r.result.issued).toBe(true);

    const h5 = makeHarness({ callerRole: "super_admin" });
    r = await call(h5, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expect(r.error).toBeNull();
    expect(r.result.issued).toBe(true);
  });

  test("action 缺、非 dryRun、data 為 null 都回 UNKNOWN_ACTION", async () => {
    const h = makeHarness();
    for (const data of [{}, { action: "execute" }, null]) {
      const r = await call(h, makeRequest(data));
      expect(r.error.code).toBe("invalid-argument");
      expect(r.error.message).toBe(ERROR_CODES.UNKNOWN_ACTION);
    }
  });

  test("開關關閉、型別不對、讀取失敗都回 ACCOUNT_DELETION_DISABLED 且沒有計數查詢", async () => {
    const h1 = makeHarness({ removeConfig: true });
    let r = await call(h1, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expect(r.error.code).toBe("failed-precondition");
    expect(r.error.message).toBe(ERROR_CODES.ACCOUNT_DELETION_DISABLED);
    expect(h1.db.calls.filter((c) => c.type === "count").length).toBe(0);

    const h2 = makeHarness({ configDoc: { enabled: "true" } });
    r = await call(h2, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expect(r.error.code).toBe("failed-precondition");
    expect(r.error.message).toBe(ERROR_CODES.ACCOUNT_DELETION_DISABLED);
    expect(h2.db.calls.filter((c) => c.type === "count").length).toBe(0);

    const h3 = makeHarness();
    h3.db.failures.push({
      match: (info) => info.type === "doc_get" && info.path === "accountDeletionConfig/runtime",
      error: { code: "boom", message: "含 " + UID + " 的錯誤" },
    });
    r = await call(h3, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expect(r.error.code).toBe("failed-precondition");
    expect(r.error.message).toBe(ERROR_CODES.ACCOUNT_DELETION_DISABLED);
    expect(h3.db.calls.filter((c) => c.type === "count").length).toBe(0);
  });

  test("caseId 格式錯、查無、重複", async () => {
    const h = makeHarness();
    for (const caseId of ["DR-1214-ABC0", "dr-1214-abcd", 123]) {
      const r = await call(h, makeRequest({ action: "dryRun", caseId }));
      expect(r.error.code).toBe("invalid-argument");
      expect(r.error.message).toBe(ERROR_CODES.INVALID_CASE_ID);
    }

    const h2 = makeHarness({ data: { ["accountDeletionRequests/" + UID]: undefined } });
    h2.db.store.delete("accountDeletionRequests/" + UID);
    let r = await call(h2, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expect(r.error.code).toBe("not-found");
    expect(r.error.message).toBe(ERROR_CODES.CASE_NOT_FOUND);

    const h3 = makeHarness({
      data: {
        "accountDeletionRequests/U_OTHER": baseRequestRecord(),
      },
    });
    r = await call(h3, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expect(r.error.code).toBe("failed-precondition");
    expect(r.error.message).toBe(ERROR_CODES.CASE_AMBIGUOUS);
  });

  test("保留 uid 回 RESERVED_ACCOUNT", async () => {
    const reservedUid = "U" + "0".repeat(28) + "0091";
    const h = makeHarness({
      data: {
        ["accountDeletionRequests/" + reservedUid]: baseRequestRecord(),
      },
    });
    h.db.store.delete("accountDeletionRequests/" + UID);
    const r = await call(h, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expect(r.error.code).toBe("failed-precondition");
    expect(r.error.message).toBe(ERROR_CODES.RESERVED_ACCOUNT);
  });

  test("紀錄不合法、執行中、已結束", async () => {
    const cases = [
      { removeRequestedAt: true, expected: ERROR_CODES.REQUEST_RECORD_INVALID },
      { seed: "A".repeat(64), expected: ERROR_CODES.REQUEST_RECORD_INVALID },
      {
        record: baseRequestRecord({
          state: "executing",
          summaryHash: "b".repeat(64),
          summaryIssuedAt: NOW - 2 * DAY_MS,
          executionStartedAt: NOW - DAY_MS,
        }),
        expected: ERROR_CODES.DELETION_IN_PROGRESS,
      },
      {
        record: baseRequestRecord({
          state: "manual_review",
          manualFrom: "executing",
          summaryHash: "b".repeat(64),
          summaryIssuedAt: NOW - 2 * DAY_MS,
          executionStartedAt: NOW - DAY_MS,
        }),
        expected: ERROR_CODES.DELETION_IN_PROGRESS,
      },
      {
        record: baseRequestRecord({
          state: "completed",
          summaryHash: "b".repeat(64),
          summaryIssuedAt: NOW - 2 * DAY_MS,
          executionStartedAt: NOW - DAY_MS,
          completedAt: NOW,
        }),
        expected: ERROR_CODES.REQUEST_CLOSED,
      },
      {
        record: baseRequestRecord({ state: "withdrawn", withdrawnBy: "self" }),
        expected: ERROR_CODES.REQUEST_CLOSED,
      },
    ];

    for (const item of cases) {
      const h = makeHarness();
      const reqPath = "accountDeletionRequests/" + UID;
      if (item.removeRequestedAt) {
        delete h.db.store.get(reqPath).requestedAt;
      } else if (item.seed) {
        h.db.store.get(reqPath).seedCommitment = item.seed;
      } else if (item.record) {
        h.db.store.set(reqPath, { ...item.record });
      }
      const r = await call(h, makeRequest({ action: "dryRun", caseId: CASE_ID }));
      expect(r.error.code).toBe("failed-precondition");
      expect(r.error.message).toBe(item.expected);
    }
  });

  test("目標管理員不試算，getUser 查無照常，其他錯回 AUTH_LOOKUP_FAILED", async () => {
    const h1 = makeHarness({ userRole: "admin" });
    let r = await call(h1, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expect(r.error.message).toBe(ERROR_CODES.TARGET_PRIVILEGED);
    expect(h1.db.calls.filter((c) => c.type === "count").length).toBe(0);

    const h2 = makeHarness({ authUser: { customClaims: { role: "super_admin" } } });
    r = await call(h2, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expect(r.error.message).toBe(ERROR_CODES.TARGET_PRIVILEGED);
    expect(h2.db.calls.filter((c) => c.type === "count").length).toBe(0);

    const h3 = makeHarness({ authError: { code: "auth/user-not-found" } });
    r = await call(h3, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expect(r.error).toBeNull();
    expect(r.result.issued).toBe(true);

    const h4 = makeHarness({ authError: { code: "auth/internal" } });
    r = await call(h4, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expect(r.error.code).toBe("internal");
    expect(r.error.message).toBe(ERROR_CODES.AUTH_LOOKUP_FAILED);
    expect(h4.db.calls.filter((c) => c.type === "count").length).toBe(0);
  });

  test("正常簽發摘要，申請文件只多五個欄位，重跑 planDigest 穩定", async () => {
    const h = makeHarness();
    const reqPath = "accountDeletionRequests/" + UID;
    const before = { ...h.db.store.get(reqPath) };
    const r = await call(h, makeRequest({ action: "dryRun", caseId: CASE_ID }));

    expect(r.error).toBeNull();
    expect(r.result.issued).toBe(true);
    expect(r.result.summaryHash).toBe(r.result.planDigest);
    expect(r.result.planDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(r.result.notIssuedReason).toBeNull();
    // 站長確認四個計數只在回應、不寫進申請文件（下方 added 只有五個摘要欄位）
    expect(Object.keys(r.result.reviewCounts).sort()).toEqual(["blockedByCount", "eventBlacklistCount", "openReportCount", "restricted"]);
    expect(typeof r.result.reviewCounts.restricted).toBe("boolean");

    const after = h.db.store.get(reqPath);
    expect(after.summaryHash).toBe(r.result.planDigest);
    expect(after.summaryIssuedAt).toBe(NOW);
    expect(after.summaryTableVersion).toBe("test-loc-v1");
    expect(after.summaryEstimatedWrites).toBe(r.result.estimatedWrites);
    expect(after.summary).toEqual(r.result.summary);
    const written = ["summary", "summaryEstimatedWrites", "summaryHash", "summaryIssuedAt", "summaryTableVersion"];
    for (const key of Object.keys(before)) if (!written.includes(key)) expect(after[key]).toEqual(before[key]);
    expect(before.summaryHash).toBeNull();
    const added = Object.keys(after).filter((key) => before[key] === undefined || before[key] === null).filter((key) => after[key] !== null).sort();
    expect(added).toEqual([
      "summary",
      "summaryEstimatedWrites",
      "summaryHash",
      "summaryIssuedAt",
      "summaryTableVersion",
    ]);

    const r2 = await call(h, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expect(r2.error).toBeNull();
    expect(r2.result.planDigest).toBe(r.result.planDigest);
  });

  test("簽發時回應帶伺服器時間（§3.1827 題 1）：與寫入文件一致、到期與 confirm 同算法、不進摘要雜湊", async () => {
    const issuedAt = NOW + 12345;
    const h = makeHarness({ now: () => issuedAt });
    const reqPath = "accountDeletionRequests/" + UID;
    const r = await call(h, makeRequest({ action: "dryRun", caseId: CASE_ID }));

    expect(r.error).toBeNull();
    expect(r.result.issued).toBe(true);
    // 雜湊與舊版相同：注入的時鐘不同也不影響 planDigest
    expect(r.result.planDigest).toBe(GOLDEN_PLAN_DIGEST);
    expect(r.result.summaryHash).toBe(GOLDEN_PLAN_DIGEST);

    expect(typeof r.result.summaryIssuedAtMs).toBe("number");
    expect(typeof r.result.summaryExpiresAtMs).toBe("number");
    expect(r.result.summaryExpiresAtMs - r.result.summaryIssuedAtMs)
      .toBe(CONFIRMATION_VALID_HOURS * HOUR_MS);

    const after = h.db.store.get(reqPath);
    expect(r.result.summaryIssuedAtMs).toBe(issuedAt);
    expect(after.summaryIssuedAt).toBe(r.result.summaryIssuedAtMs);
    expect(after.summaryHash).toBe(GOLDEN_PLAN_DIGEST);
    expect(r.result.summaryExpiresAtMs).toBe(getDeadlines(after).summaryExpiresAt);
    // 兩個欄位只在回應，不寫進申請文件
    expect(after.summaryIssuedAtMs).toBeUndefined();
    expect(after.summaryExpiresAtMs).toBeUndefined();

    // 未簽發時兩個欄位為 null
    const h2 = makeHarness();
    h2.db.store.set(reqPath, baseRequestRecord({ state: "cooling_off" }));
    const r2 = await call(h2, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expect(r2.result.issued).toBe(false);
    expect(r2.result.summaryIssuedAtMs).toBeNull();
    expect(r2.result.summaryExpiresAtMs).toBeNull();
  });

  test("不簽發：狀態不對、計畫不可執行、預估寫入超量", async () => {
    const h1 = makeHarness();
    h1.db.store.set("accountDeletionRequests/" + UID, baseRequestRecord({ state: "cooling_off" }));
    let r = await call(h1, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expect(r.result.issued).toBe(false);
    expect(r.result.notIssuedReason).toBe("state_not_awaiting_confirmation");
    expect(h1.db.store.get("accountDeletionRequests/" + UID).summaryHash).toBeNull();

    const h2 = makeHarness({ data: { "teams/t1": { leaderUid: UID } } });
    r = await call(h2, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expect(r.result.issued).toBe(false);
    expect(r.result.executable).toBe(false);
    expect(r.result.notIssuedReason).toBe("plan_not_executable");
    expect(h2.db.store.get("accountDeletionRequests/" + UID).summaryHash).toBeNull();

    const bigData = { ["users/" + UID]: { isRestricted: false } };
    for (let i = 0; i <= WRITE_LIMIT; i += 1) {
      bigData["events/e" + i] = { creatorUid: UID, status: "open" };
    }
    const h3 = makeHarness({ data: bigData });
    r = await call(h3, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expect(r.result.issued).toBe(false);
    expect(r.result.writeLimitExceeded).toBe(true);
    expect(r.result.notIssuedReason).toBe("write_limit_exceeded");
    expect(r.result.estimatedWrites).toBeGreaterThan(WRITE_LIMIT);
  });

  test("交易內重讀變更回 request_changed；交易丟錯回 ISSUE_FAILED", async () => {
    const h = makeHarness();
    const reqPath = "accountDeletionRequests/" + UID;
    h.db.onTransactionStart = (db) => {
      const doc = db.store.get(reqPath);
      doc.seedCommitment = "b".repeat(64);
    };
    let r = await call(h, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expect(r.result.issued).toBe(false);
    expect(r.result.notIssuedReason).toBe("request_changed");
    expect(h.db.transactionCount).toBe(1);

    const h2 = makeHarness();
    h2.db.transactionError = { code: "tx_fail" };
    r = await call(h2, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expect(r.error.code).toBe("internal");
    expect(r.error.message).toBe(ERROR_CODES.ISSUE_FAILED);
    expect(h2.logger.records.some((rec) => rec.message === "[accountDeletionAdmin] issue failed")).toBe(true);
  });

  test("計數失敗回 SNAPSHOT_FAILED，logger.error 有 caseId 與 locationId", async () => {
    const h = makeHarness();
    h.db.failures.push({
      match: (info) => info.type === "count" && info.collection === "teams",
      error: { code: 14, message: "含 " + UID + " 的錯誤" },
    });
    const r = await call(h, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expect(r.error.code).toBe("internal");
    expect(r.error.message).toBe(ERROR_CODES.SNAPSHOT_FAILED);
    const rec = h.logger.records.find((item) => item.message === "[accountDeletionAdmin] snapshot failed");
    expect(rec).toBeDefined();
    expect(rec.meta.caseId).toBe(CASE_ID);
    expect(rec.meta.locationId).toBe("main.blocking_duty");
    expect(rec.meta.code).toBe(14);
  });

  test("不洩漏 uid：成功、失敗與交易錯誤的回應與 logger 都不含 UID", async () => {
    const h1 = makeHarness();
    const ok = await call(h1, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expect(ok.result).not.toBeNull();
    expectNoUid(ok.result);
    expectNoUid(h1.logger.records);

    const h2 = makeHarness({ userRole: "admin" });
    const denied = await call(h2, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expectNoUid({ code: denied.error.code, message: denied.error.message });
    expectNoUid(h2.logger.records);

    const h3 = makeHarness();
    h3.db.failures.push({
      match: (info) => info.type === "count" && info.collection === "teams",
      error: { code: 14, message: "含 " + UID + " 的錯誤" },
    });
    const failed = await call(h3, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expectNoUid({ code: failed.error.code, message: failed.error.message });
    expectNoUid(h3.logger.records);

    const h4 = makeHarness();
    h4.db.transactionError = { code: "tx_fail", message: "含 " + UID };
    const txFailed = await call(h4, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expectNoUid({ code: txFailed.error.code, message: txFailed.error.message });
    expectNoUid(h4.logger.records);
  });

  test("冷啟動：頂層只 require crypto 與 account-deletion-config，其他模組只在函式內 require", () => {
    const source = fs.readFileSync(
      path.join(__dirname, "../../functions/account-deletion-admin.js"),
      "utf8"
    );
    const stripped = source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    const requireLines = stripped.split("\n").filter((line) => line.includes("require("));
    const topLevel = requireLines.filter((line) => !/^\s/.test(line));
    expect(topLevel.length).toBe(2);
    for (const line of topLevel) {
      const allowed = line.includes('require("crypto")')
        || line.includes('require("./account-deletion-config")');
      expect(allowed).toBe(true);
    }
    const lazyModules = [
      "./account-deletion-locations",
      "./account-deletion-snapshot",
      "./account-deletion-plan",
      "./account-deletion-state",
    ];
    for (const mod of lazyModules) {
      const lines = requireLines.filter((line) => line.includes('require("' + mod + '")'));
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) expect(/^\s/.test(line)).toBe(true);
    }
  });

  test("ACCOUNT_DELETION_ADMIN_OPTIONS 內容正確且凍結", () => {
    expect(ACCOUNT_DELETION_ADMIN_OPTIONS).toEqual({
      region: "asia-east1",
      minInstances: 0,
      maxInstances: 2,
      timeoutSeconds: 120,
      memory: "256MiB",
    });
    expect(Object.isFrozen(ACCOUNT_DELETION_ADMIN_OPTIONS)).toBe(true);
  });

  test("缺任何依賴就在建立時丟錯（不提供假的 Storage／Auth 預設值）", () => {
    const full = {
      db: {}, FieldPath, HttpsError: FakeHttpsError, logger: { info() {}, error() {} },
      getStorage: () => ({}), getAuth: () => ({}), getCallerRole: async () => "admin", getUserRole: async () => "user", getFirestore: () => ({}),
    };
    expect(() => createAccountDeletionAdminHandler(full)).not.toThrow();
    for (const key of Object.keys(full)) {
      const deps = { ...full };
      delete deps[key];
      expect(() => createAccountDeletionAdminHandler(deps)).toThrow(TypeError);
    }
  });

  test("筆數到達查詢上限時不簽發（count_capped），文件不寫", async () => {
    const files = [];
    for (let i = 0; i < 1000; i += 1) files.push("images/users/" + UID + "/f" + i);
    const h = makeHarness({ storageData: { "demo-test.firebasestorage.app": files } });
    const r = await call(h, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expect(r.error).toBeNull();
    expect(r.result.cappedLocationIds).toEqual(["storage.files"]);
    expect(r.result.issued).toBe(false);
    expect(r.result.notIssuedReason).toBe("count_capped");
    expect(h.db.store.get("accountDeletionRequests/" + UID).summaryHash).toBeNull();
  });

  test("index.js 接線：accountDeletionAdmin 用模組選項，且接線注入呼叫者角色、目標角色、Storage 與 Auth", () => {
    const { loadFunctionsIndex } = require("./registration-callable-harness");
    const loaded = loadFunctionsIndex();
    expect(loaded.exports.accountDeletionAdmin.__options).toEqual(ACCOUNT_DELETION_ADMIN_OPTIONS);
    const src = fs.readFileSync(path.join(__dirname, "..", "..", "functions", "index.js"), "utf8");
    const line = src.split("\n").find((l) => l.includes("createAccountDeletionAdminHandler({"));
    expect(line).toBeDefined();
    for (const dep of ["getCallerRole: getCallerRoleWithFallback", "getUserRole: getUserRoleFromFirestore", "getStorage: getStorageAdmin", "getAuth: () => authAdmin", "getFirestore"]) {
      expect(line).toContain(dep);
    }
  });
});
