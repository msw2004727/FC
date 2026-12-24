"use strict";

const {
  ADMIN_ACTIONS,
  CONFIRM_ROLES,
  WRITE_LIMIT,
  ERROR_CODES,
  createAccountDeletionAdminHandler,
} = require("../../functions/account-deletion-admin");
const { toPlanTable, loadLocationTable } = require("../../functions/account-deletion-locations");

const UID = "U_TEST_alice001";
const CASE_ID = "DR-1214-ABCD";
const SEED = "a".repeat(64);
const NOW = 1700000000000;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const PROJECT_ID = "demo-test";
const CALLER_UID = "admin-caller";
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
        get: async (ref) => {
          db._checkFailures({ type: "tx_get", path: ref.path });
          return makeDocSnapshot(db, ref.path);
        },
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
  const requestRecord = options.record !== undefined ? options.record : baseRequestRecord();
  const data = {
    "accountDeletionConfig/runtime": { enabled: true },
    ["accountDeletionRequests/" + UID]: requestRecord,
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
    now: options.now !== undefined ? options.now : NOW,
  };
  const getCallerRole = typeof options.getCallerRole === "function"
    ? options.getCallerRole
    : async () => state.callerRole;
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
    getCallerRole,
    getUserRole: async () => state.userRole,
    getFirestore: () => createFakeFirestore({ "cpOwnerConfig/removal": { uids: [CALLER_UID] } }),
    now: () => state.now,
    projectId: PROJECT_ID,
    loadTable: () => options.table || SMALL_TABLE,
  });
  return { db, logger, handler, state };
}

function makeRequest(data, withAuth = true) {
  return withAuth ? { auth: { uid: CALLER_UID }, data } : { data };
}

async function call(harness, request) {
  try {
    const result = await harness.handler(request);
    return { result, error: null };
  } catch (error) {
    return { result: null, error };
  }
}

async function issueSummary(harness) {
  const dry = await call(harness, makeRequest({ action: "dryRun", caseId: CASE_ID }));
  expect(dry.error).toBeNull();
  expect(dry.result.issued).toBe(true);
  expect(dry.result.summaryHash).toBe(dry.result.planDigest);
  return dry.result;
}

describe("站長後台 Callable：confirm", () => {
  test("super_admin 以正確摘要確認後進入 executing，寫入確認欄位且回應不洩漏", async () => {
    const h = makeHarness({ callerRole: "super_admin" });
    const dry = await issueSummary(h);
    const summaryHash = dry.summaryHash;
    const reqPath = "accountDeletionRequests/" + UID;
    const before = { ...h.db.store.get(reqPath) };
    const r = await call(h, makeRequest({ action: "confirm", caseId: CASE_ID, summaryHash }));

    expect(r.error).toBeNull();
    expect(r.result.confirmed).toBe(true);
    expect(r.result.reason).toBeNull();
    expect(r.result.action).toBe("confirm");
    expect(r.result.state).toBe("executing");
    expect(r.result.planDigest).toBe(dry.planDigest);
    expect(r.result.executable).toBe(true);
    expect(r.result.writeLimitExceeded).toBe(false);
    expect(r.result.countCapped).toBe(false);
    expect(r.result.estimatedWrites).toBe(dry.estimatedWrites);

    const after = h.db.store.get(reqPath);
    expect(after.state).toBe("executing");
    expect(after.executionStartedAt).toBe(NOW);
    expect(after.execCursor).toBe("step1_lockout");
    expect(after.confirmedPlanDigest).toBe(dry.planDigest);
    expect(after.confirmedBy).toBe(CALLER_UID);
    expect(after.confirmedTableVersion).toBe("test-loc-v1");
    expect(after.confirmedEstimatedWrites).toBe(dry.estimatedWrites);
    for (const key of ["requestedAt", "summaryHash", "summaryIssuedAt", "manualFrom", "withdrawnBy", "completedAt"]) {
      expect(after[key]).toEqual(before[key]);
    }

    expect(JSON.stringify(r.result)).not.toContain(UID);
    expect(JSON.stringify(r.result)).not.toContain(SEED);
    expect(r.result.confirmedBy).toBeUndefined();

    const rec = h.logger.records.find((item) => item.message === "[accountDeletionAdmin] confirm");
    expect(rec).toBeDefined();
    expect(rec.meta).toEqual({
      caseId: CASE_ID,
      confirmed: true,
      reason: null,
      planExecutable: true,
      estimatedWrites: dry.estimatedWrites,
    });
    expect(JSON.stringify(h.logger.records)).not.toContain(UID);
  });

  test("admin 不能 confirm，但 dryRun 仍可用", async () => {
    const h = makeHarness({ callerRole: "admin" });
    const reqPath = "accountDeletionRequests/" + UID;
    const before = { ...h.db.store.get(reqPath) };
    const r = await call(h, makeRequest({ action: "confirm", caseId: CASE_ID, summaryHash: SEED }));

    expect(r.error.code).toBe("permission-denied");
    expect(r.error.message).toBe(ERROR_CODES.OWNER_ONLY);
    expect(h.db.calls.length).toBe(0);
    expect(h.db.store.get(reqPath)).toEqual(before);

    const dry = await call(h, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expect(dry.error).toBeNull();
    expect(dry.result.issued).toBe(true);
  });

  test("summaryHash 格式錯或缺回 SUMMARY_HASH_INVALID 且不讀申請", async () => {
    for (const summaryHash of [undefined, "not-a-hash", "A".repeat(64), null]) {
      const h = makeHarness({ callerRole: "super_admin" });
      const data = { action: "confirm", caseId: CASE_ID };
      if (summaryHash !== undefined) data.summaryHash = summaryHash;
      const r = await call(h, makeRequest(data));
      expect(r.error.code).toBe("invalid-argument");
      expect(r.error.message).toBe(ERROR_CODES.SUMMARY_HASH_INVALID);
      expect(h.db.calls.filter((c) => c.type === "query_get").length).toBe(0);
      expect(h.db.calls.length).toBe(0);
    }
  });

  test("確認雜湊與紀錄不同時作廢摘要、狀態仍待確認", async () => {
    const h = makeHarness({ callerRole: "super_admin" });
    const dry = await issueSummary(h);
    const wrongHash = dry.summaryHash === "f".repeat(64) ? "e".repeat(64) : "f".repeat(64);
    const r = await call(h, makeRequest({ action: "confirm", caseId: CASE_ID, summaryHash: wrongHash }));

    expect(r.error).toBeNull();
    expect(r.result.confirmed).toBe(false);
    expect(r.result.reason).toBe("summary_voided_hash_mismatch");
    expect(r.result.state).toBe("awaiting_confirmation");

    const after = h.db.store.get("accountDeletionRequests/" + UID);
    expect(after.state).toBe("awaiting_confirmation");
    expect(after.summaryHash).toBeNull();
    expect(after.summaryIssuedAt).toBeNull();
  });

  test("摘要超過 72 小時後確認會作廢摘要", async () => {
    const h = makeHarness({ callerRole: "super_admin" });
    const dry = await issueSummary(h);
    h.state.now = NOW + 72 * HOUR_MS;
    const r = await call(h, makeRequest({ action: "confirm", caseId: CASE_ID, summaryHash: dry.summaryHash }));

    expect(r.error).toBeNull();
    expect(r.result.confirmed).toBe(false);
    expect(r.result.reason).toBe("summary_voided_expired");
    expect(r.result.state).toBe("awaiting_confirmation");

    const after = h.db.store.get("accountDeletionRequests/" + UID);
    expect(after.summaryHash).toBeNull();
    expect(after.summaryIssuedAt).toBeNull();
  });

  test("簽發後試算結果改變，舊雜湊確認會作廢摘要", async () => {
    const h = makeHarness({ callerRole: "super_admin" });
    const dry = await issueSummary(h);
    h.db.store.set("events/e_new", { creatorUid: UID, status: "open" });
    const r = await call(h, makeRequest({ action: "confirm", caseId: CASE_ID, summaryHash: dry.summaryHash }));

    expect(r.error).toBeNull();
    expect(r.result.confirmed).toBe(false);
    expect(r.result.reason).toBe("summary_voided_hash_mismatch");
    expect(r.result.planDigest).not.toBe(dry.planDigest);

    const after = h.db.store.get("accountDeletionRequests/" + UID);
    expect(after.summaryHash).toBeNull();
    expect(after.summaryIssuedAt).toBeNull();
    expect(after.state).toBe("awaiting_confirmation");
  });

  test("尚未簽發摘要時確認回 summary_missing 且不寫", async () => {
    const h = makeHarness({ callerRole: "super_admin" });
    const reqPath = "accountDeletionRequests/" + UID;
    const before = { ...h.db.store.get(reqPath) };
    const r = await call(h, makeRequest({ action: "confirm", caseId: CASE_ID, summaryHash: "b".repeat(64) }));

    expect(r.error).toBeNull();
    expect(r.result.confirmed).toBe(false);
    expect(r.result.reason).toBe("summary_missing");
    expect(r.result.state).toBe("awaiting_confirmation");
    expect(h.db.transactionCount).toBe(1);
    expect(h.db.store.get(reqPath)).toEqual(before);
  });

  test("計畫不可執行或預估寫入超量時確認回 plan_not_executable 且不寫", async () => {
    const h1 = makeHarness({ callerRole: "super_admin", data: { "teams/t1": { leaderUid: UID } } });
    const dry1 = await call(h1, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expect(dry1.error).toBeNull();
    expect(dry1.result.executable).toBe(false);
    const reqPath1 = "accountDeletionRequests/" + UID;
    h1.db.store.set(reqPath1, {
      ...h1.db.store.get(reqPath1),
      summaryHash: dry1.result.planDigest,
      summaryIssuedAt: NOW,
    });
    const before1 = { ...h1.db.store.get(reqPath1) };
    const r1 = await call(h1, makeRequest({
      action: "confirm",
      caseId: CASE_ID,
      summaryHash: dry1.result.planDigest,
    }));
    expect(r1.error).toBeNull();
    expect(r1.result.confirmed).toBe(false);
    expect(r1.result.reason).toBe("plan_not_executable");
    expect(h1.db.store.get(reqPath1)).toEqual(before1);

    const bigData = { ["users/" + UID]: { isRestricted: false } };
    for (let i = 0; i <= WRITE_LIMIT; i += 1) {
      bigData["events/e" + i] = { creatorUid: UID, status: "open" };
    }
    const h2 = makeHarness({ callerRole: "super_admin", data: bigData });
    const dry2 = await call(h2, makeRequest({ action: "dryRun", caseId: CASE_ID }));
    expect(dry2.error).toBeNull();
    expect(dry2.result.writeLimitExceeded).toBe(true);
    const reqPath2 = "accountDeletionRequests/" + UID;
    h2.db.store.set(reqPath2, {
      ...h2.db.store.get(reqPath2),
      summaryHash: dry2.result.planDigest,
      summaryIssuedAt: NOW,
    });
    const before2 = { ...h2.db.store.get(reqPath2) };
    const r2 = await call(h2, makeRequest({
      action: "confirm",
      caseId: CASE_ID,
      summaryHash: dry2.result.planDigest,
    }));
    expect(r2.error).toBeNull();
    expect(r2.result.confirmed).toBe(false);
    expect(r2.result.reason).toBe("plan_not_executable");
    expect(h2.db.store.get(reqPath2)).toEqual(before2);
  });

  test("已在執行中與目標管理員沿用既有拒絕", async () => {
    const executingRecord = baseRequestRecord({
      state: "executing",
      summaryHash: "b".repeat(64),
      summaryIssuedAt: NOW - 2 * DAY_MS,
      executionStartedAt: NOW - DAY_MS,
    });
    const h1 = makeHarness({ callerRole: "super_admin", record: executingRecord });
    const r1 = await call(h1, makeRequest({
      action: "confirm",
      caseId: CASE_ID,
      summaryHash: "b".repeat(64),
    }));
    expect(r1.error.code).toBe("failed-precondition");
    expect(r1.error.message).toBe(ERROR_CODES.DELETION_IN_PROGRESS);

    const h2 = makeHarness({ callerRole: "super_admin", userRole: "admin" });
    const r2 = await call(h2, makeRequest({ action: "confirm", caseId: CASE_ID, summaryHash: SEED }));
    expect(r2.error.code).toBe("failed-precondition");
    expect(r2.error.message).toBe(ERROR_CODES.TARGET_PRIVILEGED);
  });

  test("交易內發現 caseId 已變回 request_changed 且不寫", async () => {
    const h = makeHarness({ callerRole: "super_admin" });
    const dry = await issueSummary(h);
    const reqPath = "accountDeletionRequests/" + UID;
    const before = { ...h.db.store.get(reqPath) };
    h.db.onTransactionStart = (db) => {
      const doc = db.store.get(reqPath);
      doc.caseId = "DR-9999-XXXX";
    };
    const r = await call(h, makeRequest({ action: "confirm", caseId: CASE_ID, summaryHash: dry.summaryHash }));

    expect(r.error).toBeNull();
    expect(r.result.confirmed).toBe(false);
    expect(r.result.reason).toBe("request_changed");
    expect(h.db.transactionCount).toBe(2);

    const after = h.db.store.get(reqPath);
    expect(after.caseId).toBe("DR-9999-XXXX");
    expect(after.state).toBe(before.state);
    expect(after.summaryHash).toBe(before.summaryHash);
    expect(after.summaryIssuedAt).toBe(before.summaryIssuedAt);
    expect(after.confirmedBy).toBeUndefined();
  });

  test("交易丟錯回 CONFIRM_FAILED，log 有 caseId 且不含 uid", async () => {
    const h = makeHarness({ callerRole: "super_admin" });
    const dry = await issueSummary(h);
    h.db.transactionError = { code: "tx_fail", message: "含 " + UID };
    const r = await call(h, makeRequest({ action: "confirm", caseId: CASE_ID, summaryHash: dry.summaryHash }));

    expect(r.error.code).toBe("internal");
    expect(r.error.message).toBe(ERROR_CODES.CONFIRM_FAILED);
    const rec = h.logger.records.find((item) => item.message === "[accountDeletionAdmin] confirm failed");
    expect(rec).toBeDefined();
    expect(rec.meta.caseId).toBe(CASE_ID);
    expect(rec.meta.code).toBe("tx_fail");
    expect(JSON.stringify(h.logger.records)).not.toContain(UID);
  });

  test("getCallerRole 為回 Promise 的替身時仍正確拒絕 admin", async () => {
    let called = false;
    const h = makeHarness({
      getCallerRole: async () => {
        called = true;
        return Promise.resolve("admin");
      },
    });
    const r = await call(h, makeRequest({ action: "confirm", caseId: CASE_ID, summaryHash: SEED }));
    expect(called).toBe(true);
    expect(r.error.code).toBe("permission-denied");
    expect(r.error.message).toBe(ERROR_CODES.OWNER_ONLY);
    expect(h.db.calls.length).toBe(0);
  });

  test("ADMIN_ACTIONS 與 CONFIRM_ROLES 內容正確且凍結", () => {
    expect(ADMIN_ACTIONS).toEqual(["dryRun", "confirm", "cancel", "resume", "list"]);
    expect(CONFIRM_ROLES).toEqual(["super_admin"]);
    expect(Object.isFrozen(ADMIN_ACTIONS)).toBe(true);
    expect(Object.isFrozen(CONFIRM_ROLES)).toBe(true);
  });
});

describe("清空留言生效日 commentClearFrom（顧問 §3.2228、§3.2231）", () => {
  const REQ = "accountDeletionRequests/" + UID;
  const CONFIG = "accountDeletionConfig/runtime";
  const config = (commentClearFrom) => (commentClearFrom === undefined ? { enabled: true } : { enabled: true, commentClearFrom });
  const harness = (options = {}) => makeHarness({ callerRole: "super_admin", ...options });
  const dryRun = (h) => call(h, makeRequest({ action: "dryRun", caseId: CASE_ID }));
  const confirm = (h, summaryHash) => call(h, makeRequest({ action: "confirm", caseId: CASE_ID, summaryHash }));

  function commentTable() {
    const table = makeSmallTable();
    const extra = ["comments", "replies"].map((name) => ({
      id: `main.${name}.author`, db: "main", path: `${name}.authorUid`, action: "anonymize_author",
      basis: "owner_decision", decisionRef: null,
      query: { kind: "query", collection: name, group: true, where: [{ field: "authorUid", op: "==", value: "{uid}" }] },
    }));
    const entries = [...table.entries, ...extra];
    return { ...table, entries, planTable: toPlanTable({ version: "test-loc-v1", entries }) };
  }

  test.each([
    ["生效前一毫秒", NOW + 1, "keep"],
    ["剛好生效", NOW, "clear"],
    ["生效後一毫秒", NOW - 1, "clear"],
    ["沒有設定", undefined, "keep"],
  ])("%s：預覽與確認都是 %s → %s，確認時存進案件", async (_label, clearFrom, mode) => {
    const h = harness({ configDoc: config(clearFrom) });
    const dry = await issueSummary(h);
    expect(dry.commentClear).toEqual({
      mode,
      clearFrom: clearFrom === undefined ? null : clearFrom,
      count: 0,
      irreversible: mode === "clear",
      notice: clearFrom === undefined ? "尚未設定清空留言生效日" : null,
    });
    expect(dry.summary.commentMode).toBe(mode);
    expect(h.db.store.get(REQ).summary.commentMode).toBe(mode);
    const r = await confirm(h, dry.summaryHash);
    expect(r.error).toBeNull();
    expect(r.result.confirmed).toBe(true);
    expect(h.db.store.get(REQ).commentMode).toBe(mode);
    expect(h.db.store.get(REQ).executionStartedAt).toBe(NOW);
  });

  test("預覽筆數＝本人留言＋回覆（含已刪除）", async () => {
    const h = harness({
      table: commentTable(),
      configDoc: config(NOW),
      data: {
        "events/e1/comments/c1": { authorUid: UID },
        "events/e1/comments/c2": { authorUid: UID, deleted: true },
        "events/e1/comments/c1/replies/r1": { authorUid: UID },
        "events/e1/comments/c3": { authorUid: "U_other" },
      },
    });
    const dry = await dryRun(h);
    expect(dry.error).toBeNull();
    expect(dry.result.commentClear.count).toBe(3);
  });

  test("清空與保留的摘要雜湊不同", async () => {
    const a = await issueSummary(harness({ configDoc: config(NOW + 1) }));
    const b = await issueSummary(harness({ configDoc: config(NOW) }));
    expect(a.summaryHash).not.toBe(b.summaryHash);
  });

  test("預覽後跨過生效日：摘要作廢，重看後才能確認", async () => {
    const h = harness({ configDoc: config(NOW + 1000) });
    const dry = await issueSummary(h);
    expect(dry.commentClear.mode).toBe("keep");
    h.state.now = NOW + 1000;
    const r = await confirm(h, dry.summaryHash);
    expect(r.result).toMatchObject({ confirmed: false, reason: "summary_voided_hash_mismatch" });
    expect(h.db.store.get(REQ).state).toBe("awaiting_confirmation");
    expect(h.db.store.get(REQ).commentMode).toBeUndefined();
    const again = await issueSummary(h);
    expect(again.commentClear.mode).toBe("clear");
    expect((await confirm(h, again.summaryHash)).result.confirmed).toBe(true);
    expect(h.db.store.get(REQ).commentMode).toBe("clear");
  });

  test("預覽後改日期讓規則改變：摘要作廢；改日期但規則相同：照常確認", async () => {
    const h = harness({ configDoc: config(NOW - 1) });
    const dry = await issueSummary(h);
    h.db.store.set(CONFIG, config(NOW + 5000));
    expect((await confirm(h, dry.summaryHash)).result.reason).toBe("summary_voided_hash_mismatch");

    const same = harness({ configDoc: config(NOW + 5000) });
    const dry2 = await issueSummary(same);
    same.db.store.set(CONFIG, config(NOW + 9000));
    expect((await confirm(same, dry2.summaryHash)).result.confirmed).toBe(true);
    expect(same.db.store.get(REQ).commentMode).toBe("keep");
  });

  test("確認時用交易內讀到的設定", async () => {
    const h = harness({ configDoc: config(NOW + 5000) });
    const dry = await issueSummary(h);
    h.db.onTransactionStart = (db) => db.store.set(CONFIG, config(NOW));
    expect((await confirm(h, dry.summaryHash)).result.reason).toBe("summary_voided_hash_mismatch");
  });

  test("確認時讀設定失敗：這次確認失敗、什麼都不寫，重試可成功", async () => {
    const h = harness({ configDoc: config(NOW) });
    const dry = await issueSummary(h);
    const before = { ...h.db.store.get(REQ) };
    h.db.failures.push({ match: (i) => i.type === "tx_get" && i.path === CONFIG, error: new Error("boom") });
    const r = await confirm(h, dry.summaryHash);
    expect(r.error.message).toBe(ERROR_CODES.CONFIRM_FAILED);
    expect(h.db.store.get(REQ)).toEqual(before);
    h.db.failures.length = 0;
    expect((await confirm(h, dry.summaryHash)).result.confirmed).toBe(true);
    expect(h.db.store.get(REQ).commentMode).toBe("clear");
  });

  test("預覽時讀設定失敗：預覽失敗、不簽摘要", async () => {
    const h = harness({ configDoc: config(NOW) });
    let reads = 0;
    // 第一次讀是總開關，第二次是生效日
    h.db.failures.push({
      match: (i) => i.type === "doc_get" && i.path === CONFIG && (reads += 1) === 2,
      error: new Error("boom"),
    });
    const r = await dryRun(h);
    expect(r.error.message).toBe(ERROR_CODES.COMMENT_CLEAR_CONFIG_INVALID);
    expect(h.db.store.get(REQ).summaryHash).toBeNull();
  });

  test.each([
    ["null", null], ["字串", "1700000000000"], ["小數", NOW + 0.5], ["負數", -1], ["零", 0],
    ["秒而非毫秒", 1700000000], ["NaN", NaN], ["物件", {}], ["布林", true],
  ])("格式不對（%s）：預覽失敗、確認失敗、不寫", async (_label, bad) => {
    const h = harness({ configDoc: { enabled: true, commentClearFrom: bad } });
    const dry = await dryRun(h);
    expect(dry.error.message).toBe(ERROR_CODES.COMMENT_CLEAR_CONFIG_INVALID);
    expect(h.db.store.get(REQ).summaryHash).toBeNull();

    const later = harness({ configDoc: config(NOW) });
    const ok = await issueSummary(later);
    const before = { ...later.db.store.get(REQ) };
    later.db.store.set(CONFIG, { enabled: true, commentClearFrom: bad });
    const r = await confirm(later, ok.summaryHash);
    expect(r.error.message).toBe(ERROR_CODES.COMMENT_CLEAR_CONFIG_INVALID);
    expect(later.db.store.get(REQ)).toEqual(before);
  });

  test.each([
    ["沒有設定生效日", undefined, true],
    ["生效前一毫秒", NOW + 1, true],
    ["剛好生效", NOW, false],
    ["生效後", NOW - 1, false],
  ])("App 送出的案件（%s）", async (_label, clearFrom, blocked) => {
    const h = harness({ configDoc: config(clearFrom), record: baseRequestRecord({ fromIosApp: true }) });
    const dry = await issueSummary(h);
    expect(dry.fromIosApp).toBe(true);
    expect(dry.iosBlocked).toBe(blocked);
    const before = { ...h.db.store.get(REQ) };
    const r = await confirm(h, dry.summaryHash);
    if (blocked) {
      expect(r.error.code).toBe("failed-precondition");
      expect(r.error.message).toBe(ERROR_CODES.IOS_CASE_BEFORE_CLEAR_DATE);
      expect(h.db.store.get(REQ)).toEqual(before);
    } else {
      expect(r.result.confirmed).toBe(true);
      expect(h.db.store.get(REQ).commentMode).toBe("clear");
    }
  });

  test("網站案件與沒有來源欄位的舊案不受影響", async () => {
    for (const extra of [{}, { fromIosApp: false }]) {
      const h = harness({ record: baseRequestRecord(extra) });
      const dry = await issueSummary(h);
      expect(dry.fromIosApp).toBe(false);
      expect(dry.iosBlocked).toBe(false);
      expect((await confirm(h, dry.summaryHash)).result.confirmed).toBe(true);
      expect(h.db.store.get(REQ).commentMode).toBe("keep");
    }
  });
});
