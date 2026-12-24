"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const {
  ACCOUNT_DELETION_SELF_OPTIONS,
  SELF_ACTIONS,
  SUBMIT_LIMITS,
  NOTICE_VERSION_RE,
  ACCEPTED_NOTICE_VERSIONS,
  CASE_ID_CHARSET,
  ERROR_CODES,
  publicStatusOf,
  generateCaseId,
  evaluateSubmitRate,
  createAccountDeletionSelfHandler,
} = require("../../functions/account-deletion-self");
const {
  transition,
  RECORD_KEYS,
} = require("../../functions/account-deletion-state");
const { computeSeedCommitment } = require("../../functions/account-deletion-plan");
const { taipeiDayKey } = require("../../functions/notification-fields");
const { WEB_PUSH_COLLECTIONS } = require("../../functions/web-push-config");
const { loadLocationTable } = require("../../functions/account-deletion-locations");

const UID = "U_TEST_alice001";
const OTHER_UID = "U_TEST_other001";
const NOW = 1700000000000;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const NOW_SEC = NOW / 1000;
const DAY_KEY = taipeiDayKey(NOW);
const SEED = Buffer.alloc(32, 0xab).toString("hex");

const FIELD_VALUE = Symbol("fieldValue");
const FieldValue = {
  serverTimestamp() { return { [FIELD_VALUE]: "serverTimestamp" }; },
  increment(n) { return { [FIELD_VALUE]: "increment", n }; },
  delete() { return { [FIELD_VALUE]: "delete" }; },
};

class FakeHttpsError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

function deepClone(value) {
  if (Array.isArray(value)) return value.map(deepClone);
  if (value && typeof value === "object" && !value[FIELD_VALUE]) {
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

function applyFields(db, current, fields, merge) {
  const next = merge ? { ...current } : {};
  const source = fields || {};
  for (const [key, raw] of Object.entries(source)) {
    if (raw && typeof raw === "object" && raw[FIELD_VALUE]) {
      const kind = raw[FIELD_VALUE];
      if (kind === "delete") {
        delete next[key];
      } else if (kind === "increment") {
        const base = Number(next[key] || 0);
        next[key] = base + Number(raw.n);
      } else if (kind === "serverTimestamp") {
        next[key] = db.serverTimestampValue;
      }
      continue;
    }
    next[key] = deepClone(raw);
  }
  return next;
}

function matchesWhere(db, docPath, clause) {
  const fields = db.store.get(docPath) || {};
  const value = getByPath(fields, clause.field);
  if (clause.op === "==") return value === clause.value;
  if (clause.op === "in") return Array.isArray(clause.value) && clause.value.includes(value);
  if (clause.op === "array-contains") return Array.isArray(value) && value.includes(clause.value);
  return false;
}

class DocRef {
  constructor(db, docPath) {
    this.db = db;
    this.path = docPath;
    const segments = docPath.split("/");
    this.id = segments[segments.length - 1];
  }

  collection(name) {
    return new CollectionRef(this.db, `${this.path}/${name}`);
  }

  async get() {
    return this.db._docGet(this.path);
  }

  async update(data) {
    this.db._applyWrite({ type: "update", path: this.path, data });
  }

  async create(data) {
    this.db._applyWrite({ type: "create", path: this.path, data });
  }

  async delete() {
    this.db._applyWrite({ type: "delete", path: this.path });
  }

  async set(data, opts) {
    this.db._applyWrite({ type: "set", path: this.path, data, opts: opts || {} });
  }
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

  async get() {
    return this.db._queryGet(this.spec);
  }
}

class CollectionRef extends Query {
  constructor(db, collectionPath) {
    super(db, { kind: "collection", path: collectionPath, wheres: [], limit: null });
    this.collectionPath = collectionPath;
  }

  doc(id) {
    return new DocRef(this.db, `${this.collectionPath}/${id}`);
  }
}

function makeDocSnapshot(db, docPath) {
  const fields = db.store.get(docPath);
  const exists = fields !== undefined;
  const id = docPath.split("/").pop();
  const ref = new DocRef(db, docPath);
  return {
    exists,
    id,
    ref,
    data() {
      return exists ? deepClone(fields) : undefined;
    },
  };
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
    failures: [],
    transactionCount: 0,
    onTransactionStart: null,
    serverTimestampValue: NOW,
  };

  db._checkFailure = (info) => {
    for (const failure of db.failures) {
      if (failure.match(info)) throw failure.error;
    }
  };

  db._applyWrite = (op) => {
    const { type, path: docPath, data, opts } = op;
    if (type === "delete") {
      db._checkFailure({ type: "doc_delete", path: docPath });
      store.delete(docPath);
      db.writes.push({ type: "delete", path: docPath });
      return;
    }
    if (type === "update") {
      db._checkFailure({ type: "doc_update", path: docPath });
      if (!store.has(docPath)) {
        throw { code: "not-found", message: `No document to update: ${docPath}` };
      }
      const next = applyFields(db, store.get(docPath), data, true);
      store.set(docPath, next);
      db.writes.push({ type: "update", path: docPath, data });
      return;
    }
    if (type === "create") {
      db._checkFailure({ type: "doc_create", path: docPath });
      if (store.has(docPath)) throw { code: 6, message: "ALREADY_EXISTS" };
      const next = applyFields(db, {}, data, false);
      store.set(docPath, next);
      db.writes.push({ type: "create", path: docPath, data });
      return;
    }
    if (type === "set") {
      db._checkFailure({ type: "doc_set", path: docPath });
      const merge = Boolean(opts && opts.merge === true);
      const base = merge ? (store.get(docPath) || {}) : {};
      const next = applyFields(db, base, data, merge);
      store.set(docPath, next);
      db.writes.push({ type: "set", path: docPath, data, opts: opts || {} });
    }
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
    return paths.filter((docPath) => spec.wheres.every((clause) => matchesWhere(db, docPath, clause)));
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
    db._checkFailure(info);
    let paths = db._matchingPaths(spec);
    if (spec.limit !== null && spec.limit !== undefined) paths = paths.slice(0, spec.limit);
    const docs = paths.map((docPath) => makeDocSnapshot(db, docPath));
    return { docs, size: docs.length };
  };

  db._docGet = async (docPath) => {
    const info = { type: "doc_get", path: docPath };
    db.calls.push(info);
    db._checkFailure(info);
    return makeDocSnapshot(db, docPath);
  };

  db.collection = (collectionPath) => new CollectionRef(db, collectionPath);
  db.collectionGroup = (name) => new Query(db, {
    kind: "group",
    collection: name,
    wheres: [],
    limit: null,
  });

  db.batch = () => {
    const ops = [];
    return {
      set(ref, data, opts) { ops.push({ type: "set", path: ref.path, data, opts: opts || {} }); },
      delete(ref) { ops.push({ type: "delete", path: ref.path }); },
      update(ref, data) { ops.push({ type: "update", path: ref.path, data }); },
      async commit() {
        for (const op of ops) db._applyWrite(op);
      },
    };
  };

  db.runTransaction = async (fn) => {
    db.transactionCount += 1;
    const pending = [];
    const tx = {
      get: async (ref) => makeDocSnapshot(db, ref.path),
      set: (ref, data, opts) => {
        pending.push({ type: "set", path: ref.path, data, opts: opts || {} });
      },
      update: (ref, data) => {
        pending.push({ type: "update", path: ref.path, data });
      },
    };
    if (typeof db.onTransactionStart === "function") db.onTransactionStart(db);
    const result = await fn(tx);
    for (const op of pending) db._applyWrite(op);
    return result;
  };

  return db;
}

function makeRecord(overrides = {}) {
  return {
    state: "cooling_off",
    requestedAt: NOW - 100000,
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
    warn(message, meta) { logger.records.push({ level: "warn", message, meta }); },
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
  const randomValues = options.randomIntValues || [0, 1, 2, 3];
  let randomIndex = 0;
  const randomInt = jest.fn((min, max) => {
    const value = randomValues[randomIndex % randomValues.length];
    randomIndex += 1;
    return min + (value % (max - min));
  });
  const randomBytes = jest.fn(() => Buffer.alloc(32, 0xab));
  const loadTable = options.loadTable || (() => loadLocationTable());
  const clock = { now: NOW };
  const handler = createAccountDeletionSelfHandler({
    db,
    FieldValue,
    FieldPath: { documentId: () => "__name__" },
    HttpsError: FakeHttpsError,
    logger,
    now: () => clock.now,
    randomBytes,
    randomInt,
    loadTable,
    hashFn: (text) => crypto.createHash("sha256").update(text).digest("hex"),
  });
  return { db, logger, handler, randomInt, randomBytes, clock };
}

async function call(harness, request) {
  try {
    const result = await harness.handler(request);
    return { result, error: null };
  } catch (error) {
    return { result: null, error };
  }
}

function requestWith(uid, data, authTime = NOW_SEC) {
  return {
    auth: { uid, token: { auth_time: authTime } },
    data,
  };
}

function sha256Hex(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function expectNoUidOrSeed(value) {
  const text = JSON.stringify(value);
  expect(text).not.toContain(UID);
  expect(text).not.toContain(SEED);
}

describe("刪除帳號本人 Callable", () => {
  test("未登入、未知動作、保留與 QA 帳號、開關關閉", async () => {
    const h1 = makeHarness();
    let r = await call(h1, { data: { action: "status" } });
    expect(r.error.code).toBe("unauthenticated");
    expect(r.error.message).toBe(ERROR_CODES.UNAUTHENTICATED);
    expect(r.error.details.code).toBe(ERROR_CODES.UNAUTHENTICATED);

    r = await call(h1, requestWith(UID, { action: "nope" }));
    expect(r.error.code).toBe("invalid-argument");
    expect(r.error.message).toBe(ERROR_CODES.UNKNOWN_ACTION);

    const reservedUid = `U${"0".repeat(28)}0091`;
    const qaUid = `U${"0".repeat(28)}0007`;
    for (const uid of [reservedUid, qaUid]) {
      const h = makeHarness();
      const res = await call(h, requestWith(uid, { action: "status" }));
      expect(res.error.code).toBe("permission-denied");
      expect(res.error.message).toBe(ERROR_CODES.ACCOUNT_NOT_ELIGIBLE);
    }

    const off = makeHarness({ enabled: false });
    for (const action of ["submit", "listMyComments"]) {
      const res = await call(off, requestWith(UID, { action }));
      expect(res.error.code).toBe("unavailable");
      expect(res.error.message).toBe(ERROR_CODES.DISABLED);
    }
    const statusRes = await call(off, requestWith(UID, { action: "status" }));
    expect(statusRes.error).toBeNull();
    // 總開關關閉時本人仍可撤回
    const withdrawRes = await call(off, requestWith(UID, { action: "withdraw" }));
    expect(withdrawRes.error).toBeNull();
    expect(statusRes.result.status).toBe("none");
  });

  test("送出參數檢查（不再檢查登入時間，§3.1983）", async () => {
    const data = { action: "submit", confirm: true, noticeVersion: "v1-20261215" };
    expect(ERROR_CODES).not.toHaveProperty("REAUTH_REQUIRED");
    // 沒有 auth_time、30 天前登入、時間在未來：都直接建立案件
    for (const token of [{}, { auth_time: NOW_SEC - 30 * 24 * 3600 }, { auth_time: NOW_SEC + 61 }]) {
      const h = makeHarness({ data: { [`users/${UID}`]: { displayName: "Alice" } } });
      const r = await call(h, { auth: { uid: UID, token }, data });
      expect(r.error).toBeNull();
      expect(r.result.created).toBe(true);
      expect(h.db.store.get(`accountDeletionRequests/${UID}`).state).toBe("cooling_off");
      expect(h.db.store.get(`accountDeletionLimits/daily-${DAY_KEY}`).count).toBe(1);
      expect(h.db.store.get(`users/${UID}`).accountDeletionPending).toBe(true);
    }

    for (const bad of [{ ...data, confirm: "true" }, { ...data, confirm: undefined }]) {
      const h = makeHarness();
      const r = await call(h, requestWith(UID, bad));
      expect(r.error.code).toBe("invalid-argument");
      expect(r.error.message).toBe(ERROR_CODES.INVALID_ARGUMENT);
    }
    for (const version of ["1-20231115", "v1234-20231115", "v1-2023111"]) {
      const h = makeHarness();
      const r = await call(h, requestWith(UID, { ...data, noticeVersion: version }));
      expect(r.error.code).toBe("invalid-argument");
      expect(r.error.message).toBe(ERROR_CODES.INVALID_ARGUMENT);
    }
  });

  test("說明版本接受清單：清單內通過，格式正確但不在清單內拒絕且零寫入（§3.1881 第 1 點）", async () => {
    const base = { action: "submit", confirm: true };
    const okHarness = makeHarness({ data: { [`users/${UID}`]: { displayName: "Alice" } } });
    const ok = await call(okHarness, requestWith(UID, { ...base, noticeVersion: "v1-20261215" }));
    expect(ok.error).toBeNull();
    expect(ok.result.created).toBe(true);

    for (const version of ["v1-20231115", "v2-20261215", "v1-20261216"]) {
      expect(NOTICE_VERSION_RE.test(version)).toBe(true);
      const h = makeHarness({ data: { [`users/${UID}`]: { displayName: "Alice" } } });
      const r = await call(h, requestWith(UID, { ...base, noticeVersion: version }));
      expect(r.error.code).toBe("invalid-argument");
      expect(r.error.message).toBe(ERROR_CODES.INVALID_ARGUMENT);
      expect(h.db.writes.length).toBe(0);
    }
  });

  test("說明版本接受清單固定值：必須等於 ['v1-20261215', 'v2-20270115']，與 FC-B 前端固定值測試一致（§3.1881 第 1 點）", () => {
    expect(ACCEPTED_NOTICE_VERSIONS).toEqual(["v1-20261215", "v2-20270115"]);
    expect(Object.isFrozen(ACCEPTED_NOTICE_VERSIONS)).toBe(true);
    for (const version of ACCEPTED_NOTICE_VERSIONS) expect(NOTICE_VERSION_RE.test(version)).toBe(true);
  });

  test("送出成功：寫入申請、每日計數、旗標、刪訂閱與佇列、站內信", async () => {
    const h = makeHarness({
      data: {
        [`users/${UID}`]: { displayName: "Alice" },
        [`${WEB_PUSH_COLLECTIONS.subscriptions}/sub1`]: { uid: UID },
        [`${WEB_PUSH_COLLECTIONS.subscriptions}/sub2`]: { uid: UID },
        [`${WEB_PUSH_COLLECTIONS.subscriptions}/sub3`]: { uid: OTHER_UID },
        "linePushQueue/q1": { uid: UID, status: "pending" },
        "linePushQueue/q2": { uid: UID, status: "pending" },
        "linePushQueue/q3": { uid: UID, status: "sent" },
        "linePushQueue/q4": { uid: OTHER_UID, status: "pending" },
        "iosPushDevices/ios1": { uid: UID, mode: "normal" },
        "iosPushDevices/ios2": { uid: UID, mode: "farewell" },
        "iosPushDevices/ios3": { uid: OTHER_UID, mode: "normal" },
      },
    });
    const r = await call(h, requestWith(UID, {
      action: "submit",
      confirm: true,
      noticeVersion: "v1-20261215",
    }));
    expect(r.error).toBeNull();
    expect(r.result.created).toBe(true);

    const expectedRecord = transition({ record: null, event: { type: "submit" }, nowMs: NOW }).record;
    const stored = h.db.store.get(`accountDeletionRequests/${UID}`);
    for (const key of RECORD_KEYS) expect(stored[key]).toEqual(expectedRecord[key]);
    expect(stored.state).toBe("cooling_off");
    expect(stored.requestedAt).toBe(NOW);
    expect(stored.caseId).toMatch(/^DR-[0-9]{4}-[2-9A-HJ-NP-Z]{4}$/);
    expect(stored.caseId).toBe(`DR-${DAY_KEY.slice(4)}-2345`);
    expect(stored.seed).toBe(SEED);
    expect(stored.seedCommitment).toBe(computeSeedCommitment({ seed: SEED, hashFn: sha256Hex }));
    expect(stored.submitStamps).toEqual([NOW]);
    expect(stored.noticeVersion).toBe("v1-20261215");
    expect(stored.source).toBe("fcb");
    expect(stored.schemaVersion).toBe(1);

    expect(h.db.store.get(`accountDeletionLimits/daily-${DAY_KEY}`).count).toBe(1);
    expect(h.db.store.get(`users/${UID}`).accountDeletionPending).toBe(true);
    expect(h.db.store.has(`${WEB_PUSH_COLLECTIONS.subscriptions}/sub1`)).toBe(false);
    expect(h.db.store.has(`${WEB_PUSH_COLLECTIONS.subscriptions}/sub2`)).toBe(false);
    expect(h.db.store.has(`${WEB_PUSH_COLLECTIONS.subscriptions}/sub3`)).toBe(true);
    expect(h.db.store.has("linePushQueue/q1")).toBe(false);
    expect(h.db.store.has("linePushQueue/q2")).toBe(false);
    expect(h.db.store.has("linePushQueue/q3")).toBe(true);
    expect(h.db.store.has("linePushQueue/q4")).toBe(true);
    expect(h.db.store.has("iosPushDevices/ios1")).toBe(false);
    expect(h.db.store.has("iosPushDevices/ios2")).toBe(false);
    expect(h.db.store.has("iosPushDevices/ios3")).toBe(true);

    const inboxPath = `users/${UID}/inbox/acctdel_${stored.caseId}_submitted`;
    const inbox = h.db.store.get(inboxPath);
    expect(inbox).toBeDefined();
    expect(inbox.title).toBe("已收到刪除帳號申請");
    expect(inbox.meta).toEqual({ caseId: stored.caseId });

    expect(r.result.case.caseId).toBe(stored.caseId);
    expect(r.result.case.status).toBe("submitted");
    expect(r.result.case.canWithdraw).toBe(true);
    expect(r.result.case.submittedAt).toBe(NOW);
    expect(r.result.case.withdrawableUntil).toBe(NOW + 7 * DAY_MS);
    expect(r.result.case.dueAt).toBe(NOW + 30 * DAY_MS);
    expect(r.result.case.holdReason).toBeNull();
    expectNoUidOrSeed(r.result);
    expect(JSON.stringify(r.result)).not.toContain(stored.seedCommitment);
  });

  test("送出冪等：已有進行中案件不寫入", async () => {
    const existing = makeRecord({ state: "cooling_off", requestedAt: NOW - 100000 });
    const caseId = "DR-1115-2222";
    const h = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: {
          ...existing,
          caseId,
          seed: SEED,
          seedCommitment: computeSeedCommitment({ seed: SEED, hashFn: sha256Hex }),
          submitStamps: [NOW - 100000],
          noticeVersion: "v1-20261215",
          source: "fcb",
          schemaVersion: 1,
        },
        [`accountDeletionLimits/daily-${DAY_KEY}`]: { count: 1 },
      },
    });
    const r = await call(h, requestWith(UID, {
      action: "submit",
      confirm: true,
      noticeVersion: "v1-20261215",
    }));
    expect(r.error).toBeNull();
    expect(r.result.created).toBe(false);
    expect(r.result.case.caseId).toBe(caseId);
    expect(h.db.writes.length).toBe(0);
    expect(h.db.store.get(`accountDeletionLimits/daily-${DAY_KEY}`).count).toBe(1);
  });

  test("限流：60 秒、24 小時 3 次、過期戳記與每日上限", async () => {
    const base = {
      [`accountDeletionRequests/${UID}`]: {
        ...makeRecord({ state: "withdrawn", withdrawnBy: "self", requestedAt: NOW - 200000 }),
        caseId: "DR-1115-2222",
        submitStamps: [NOW - 30000],
      },
    };
    let h = makeHarness({ data: base });
    let r = await call(h, requestWith(UID, {
      action: "submit",
      confirm: true,
      noticeVersion: "v1-20261215",
    }));
    expect(r.error.code).toBe("resource-exhausted");
    expect(r.error.message).toBe(ERROR_CODES.RATE_LIMITED);
    expect(h.db.writes.length).toBe(0);

    h = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: {
          ...makeRecord({ state: "withdrawn", withdrawnBy: "self", requestedAt: NOW - 200000 }),
          caseId: "DR-1115-2222",
          submitStamps: [NOW - 3 * HOUR_MS, NOW - 2 * HOUR_MS, NOW - 1 * HOUR_MS],
        },
      },
    });
    r = await call(h, requestWith(UID, {
      action: "submit",
      confirm: true,
      noticeVersion: "v1-20261215",
    }));
    expect(r.error.message).toBe(ERROR_CODES.RATE_LIMITED);
    expect(h.db.writes.length).toBe(0);

    const oldStamp = NOW - 25 * HOUR_MS;
    const recentStamp = NOW - 2 * HOUR_MS;
    h = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: {
          ...makeRecord({ state: "withdrawn", withdrawnBy: "self", requestedAt: NOW - 3 * DAY_MS }),
          caseId: "DR-1115-2222",
          submitStamps: [oldStamp, recentStamp],
        },
      },
    });
    r = await call(h, requestWith(UID, {
      action: "submit",
      confirm: true,
      noticeVersion: "v1-20261215",
    }));
    expect(r.error).toBeNull();
    expect(r.result.created).toBe(true);
    const stored = h.db.store.get(`accountDeletionRequests/${UID}`);
    expect(stored.submitStamps).toEqual([recentStamp, NOW]);
    expect(stored.submitStamps).not.toContain(oldStamp);

    h = makeHarness({
      data: {
        [`accountDeletionLimits/daily-${DAY_KEY}`]: { count: SUBMIT_LIMITS.dailyCap },
      },
    });
    r = await call(h, requestWith(UID, {
      action: "submit",
      confirm: true,
      noticeVersion: "v1-20261215",
    }));
    expect(r.error.code).toBe("resource-exhausted");
    expect(r.error.message).toBe(ERROR_CODES.DAILY_CAP);
    expect(h.db.writes.length).toBe(0);
  });

  test("撤回後再送：新案號、整份覆寫、冷靜期重算", async () => {
    const oldCaseId = "DR-1115-2222";
    const h = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: {
          ...makeRecord({ state: "withdrawn", withdrawnBy: "self", requestedAt: NOW - 20 * HOUR_MS }),
          caseId: oldCaseId,
          seed: "cd".repeat(32),
          seedCommitment: computeSeedCommitment({ seed: "cd".repeat(32), hashFn: sha256Hex }),
          submitStamps: [NOW - 10 * HOUR_MS],
          summary: { old: true },
          summaryTableVersion: "old",
        },
      },
    });
    const r = await call(h, requestWith(UID, {
      action: "submit",
      confirm: true,
      noticeVersion: "v1-20261215",
    }));
    expect(r.error).toBeNull();
    expect(r.result.created).toBe(true);
    const stored = h.db.store.get(`accountDeletionRequests/${UID}`);
    expect(stored.caseId).toBe(`DR-${DAY_KEY.slice(4)}-2345`);
    expect(stored.caseId).not.toBe(oldCaseId);
    expect(stored.requestedAt).toBe(NOW);
    expect(stored.summary).toBeUndefined();
    expect(stored.summaryTableVersion).toBeUndefined();
    expect(stored.submitStamps).toEqual([NOW - 10 * HOUR_MS, NOW]);
    expect(stored.seed).toBe(SEED);
    for (const key of ["restorePending", "restorePendingSnapshot", "restoreFailCount", "restoreStuck"]) {
      expect(Object.prototype.hasOwnProperty.call(stored, key)).toBe(false);
    }
  });

  // 顧問 §3.1903：重送申請整份覆寫時，未完成的補還原（restorePending）四欄要帶進新文件
  test("撤回後再送：舊文件 restorePending 為 true 時保留四個補還原欄位", async () => {
    const pendingSnapshot = {
      version: 1,
      capturedAt: NOW - DAY_MS,
      authExists: true,
      disabled: false,
      customClaims: { role: "coach" },
      grantsExists: false,
      grantsData: null,
    };
    const h = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: {
          ...makeRecord({ state: "withdrawn", withdrawnBy: "owner", requestedAt: NOW - 20 * HOUR_MS }),
          caseId: "DR-1115-2222",
          submitStamps: [],
          restorePending: true,
          restorePendingSnapshot: pendingSnapshot,
          restoreFailCount: 3,
          restoreStuck: true,
        },
      },
    });
    const r = await call(h, requestWith(UID, {
      action: "submit",
      confirm: true,
      noticeVersion: "v1-20261215",
    }));
    expect(r.error).toBeNull();
    expect(r.result.created).toBe(true);
    const stored = h.db.store.get(`accountDeletionRequests/${UID}`);
    expect(stored.state).toBe("cooling_off");
    expect(stored.caseId).not.toBe("DR-1115-2222");
    expect(stored.restorePending).toBe(true);
    expect(stored.restorePendingSnapshot).toEqual(pendingSnapshot);
    expect(stored.restoreFailCount).toBe(3);
    expect(stored.restoreStuck).toBe(true);
  });

  test("撤回：可撤回狀態、執行中不可撤回、無文件與已撤回不寫", async () => {
    const withdrawable = [
      makeRecord({ state: "cooling_off", requestedAt: NOW - 100000 }),
      makeRecord({ state: "pending_duties", requestedAt: NOW - 8 * DAY_MS }),
      makeRecord({
        state: "awaiting_confirmation",
        requestedAt: NOW - 8 * DAY_MS,
        summaryHash: "c".repeat(64),
        summaryIssuedAt: NOW - 1 * DAY_MS,
      }),
      makeRecord({
        state: "manual_review",
        manualFrom: "pending_duties",
        requestedAt: NOW - 25 * DAY_MS,
      }),
    ];
    for (const record of withdrawable) {
      const caseId = "DR-1115-ABCD";
      const h = makeHarness({
        data: {
          [`accountDeletionRequests/${UID}`]: { ...record, caseId, submitStamps: [NOW - 3 * DAY_MS] },
          [`users/${UID}`]: { accountDeletionPending: true },
        },
      });
      const r = await call(h, requestWith(UID, { action: "withdraw" }));
      expect(r.error).toBeNull();
      expect(r.result.withdrawn).toBe(true);
      expect(r.result.case.status).toBe("withdrawn");
      expect(r.result.case.canWithdraw).toBe(false);
      expect(r.result.case.caseId).toBe(caseId);
      const stored = h.db.store.get(`accountDeletionRequests/${UID}`);
      expect(stored.state).toBe("withdrawn");
      expect(stored.withdrawnBy).toBe("self");
      expect(stored.manualFrom).toBeNull();
      expect(stored.summaryHash).toBeNull();
      expect(stored.summaryIssuedAt).toBeNull();
      expect(stored.requestedAt).toBe(record.requestedAt);
      expect(stored.caseId).toBe(caseId);
      expect(stored.submitStamps).toEqual([NOW - 3 * DAY_MS]);
      expect(h.db.store.get(`users/${UID}`).accountDeletionPending).toBeUndefined();
      expect(h.db.store.has(`users/${UID}/inbox/acctdel_${caseId}_withdrawn`)).toBe(true);
    }

    const processingRecords = [
      makeRecord({
        state: "executing",
        requestedAt: NOW - 10 * DAY_MS,
        summaryHash: "b".repeat(64),
        summaryIssuedAt: NOW - 2 * DAY_MS,
        executionStartedAt: NOW - 1 * DAY_MS,
      }),
      makeRecord({
        state: "manual_review",
        manualFrom: "executing",
        requestedAt: NOW - 10 * DAY_MS,
        summaryHash: "b".repeat(64),
        summaryIssuedAt: NOW - 2 * DAY_MS,
        executionStartedAt: NOW - 1 * DAY_MS,
      }),
    ];
    for (const record of processingRecords) {
      const h = makeHarness({
        data: {
          [`accountDeletionRequests/${UID}`]: { ...record, caseId: "DR-1115-ABCD" },
        },
      });
      const r = await call(h, requestWith(UID, { action: "withdraw" }));
      expect(r.error.code).toBe("failed-precondition");
      expect(r.error.message).toBe(ERROR_CODES.ALREADY_PROCESSING);
      expect(h.db.writes.length).toBe(0);
    }

    const empty = makeHarness();
    let r = await call(empty, requestWith(UID, { action: "withdraw" }));
    expect(r.error).toBeNull();
    expect(r.result.withdrawn).toBe(false);
    expect(r.result.case.status).toBe("none");
    expect(empty.db.writes.length).toBe(0);

    const already = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: {
          ...makeRecord({ state: "withdrawn", withdrawnBy: "self" }),
          caseId: "DR-1115-ABCD",
        },
      },
    });
    r = await call(already, requestWith(UID, { action: "withdraw" }));
    expect(r.result.withdrawn).toBe(false);
    expect(r.result.case.status).toBe("withdrawn");
    expect(r.result.case.caseId).toBe("DR-1115-ABCD");
    expect(already.db.writes.length).toBe(0);
  });

  test("副作用失敗不影響主結果，logger.warn 不含 UID 原文", async () => {
    const h = makeHarness({
      data: {
        [`users/${UID}`]: { displayName: "Alice" },
        [`${WEB_PUSH_COLLECTIONS.subscriptions}/sub1`]: { uid: UID },
      },
    });
    h.db.failures.push({
      match: (info) => info.type === "doc_update" && info.path === `users/${UID}`,
      error: { code: "boom", message: `fail ${UID}` },
    });
    h.db.failures.push({
      match: (info) => info.type === "query_get" && info.collection === WEB_PUSH_COLLECTIONS.subscriptions,
      error: { code: "boom", message: `fail ${UID}` },
    });
    const r = await call(h, requestWith(UID, {
      action: "submit",
      confirm: true,
      noticeVersion: "v1-20261215",
    }));
    expect(r.error).toBeNull();
    expect(r.result.created).toBe(true);
    expect(h.logger.records.some((rec) => rec.level === "warn")).toBe(true);
    const logged = JSON.stringify(h.logger.records);
    expect(logged).not.toContain(UID);
    expect(logged).toContain("U_");
  });

  test("status：狀態對照、期限與不寫入", async () => {
    let h = makeHarness();
    let r = await call(h, requestWith(UID, { action: "status" }));
    expect(r.result.status).toBe("none");
    expect(r.result.caseId).toBeNull();
    expect(r.result.canWithdraw).toBe(false);
    expect(h.db.writes.length).toBe(0);

    const cooling = makeRecord({ state: "cooling_off", requestedAt: NOW - 100000 });
    h = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: { ...cooling, caseId: "DR-1115-ABCD" },
      },
    });
    r = await call(h, requestWith(UID, { action: "status" }));
    expect(r.result.status).toBe("submitted");
    expect(r.result.canWithdraw).toBe(true);
    expect(r.result.withdrawableUntil).toBe(cooling.requestedAt + 7 * DAY_MS);
    expect(r.result.dueAt).toBe(cooling.requestedAt + 30 * DAY_MS);

    const pendingDuties = makeRecord({ state: "pending_duties", requestedAt: NOW - 8 * DAY_MS });
    h = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: { ...pendingDuties, caseId: "DR-1115-ABCD" },
      },
    });
    r = await call(h, requestWith(UID, { action: "status" }));
    expect(r.result.status).toBe("on_hold");
    expect(r.result.holdReason).toBe("duties_outstanding");

    const executing = makeRecord({
      state: "executing",
      requestedAt: NOW - 10 * DAY_MS,
      summaryHash: "b".repeat(64),
      summaryIssuedAt: NOW - 2 * DAY_MS,
      executionStartedAt: NOW - 1 * DAY_MS,
    });
    h = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: { ...executing, caseId: "DR-1115-ABCD" },
      },
    });
    r = await call(h, requestWith(UID, { action: "status" }));
    expect(r.result.status).toBe("processing");
    expect(r.result.canWithdraw).toBe(false);
    expect(h.db.writes.length).toBe(0);
  });

  test("listMyComments：僅本人留言與回覆、截斷、排序", async () => {
    const longBody = "字".repeat(100);
    const h = makeHarness({
      data: {
        "events/e1/comments/c1": {
          authorUid: UID,
          body: "  hello  ",
          createdAt: { toMillis: () => 1000 },
          deleted: false,
        },
        "events/e1/comments/c2": {
          authorUid: OTHER_UID,
          body: "not mine",
          createdAt: 2000,
        },
        "events/e1/comments/c1/replies/r1": {
          authorUid: UID,
          body: longBody,
          createdAt: 3000,
          deleted: true,
        },
        "events/e1/comments/c1/replies/r2": {
          authorUid: OTHER_UID,
          body: "not mine",
          createdAt: 4000,
        },
        "comments/c9": {
          authorUid: UID,
          body: "bad path",
          createdAt: 5000,
        },
        "events/e2/comments/c3": {
          authorUid: UID,
          body: "no time",
        },
      },
    });
    const r = await call(h, requestWith(UID, { action: "listMyComments" }));
    expect(r.error).toBeNull();
    expect(r.result.truncated).toBe(false);
    expect(r.result.items.length).toBe(3);
    const reply = r.result.items[0];
    expect(reply.kind).toBe("reply");
    expect(reply.eventId).toBe("e1");
    expect(reply.commentId).toBe("c1");
    expect(reply.replyId).toBe("r1");
    expect(reply.snippet.length).toBe(80);
    expect(reply.deleted).toBe(true);
    expect(reply.createdAtMs).toBe(3000);
    const comment = r.result.items[1];
    expect(comment.kind).toBe("comment");
    expect(comment.eventId).toBe("e1");
    expect(comment.commentId).toBe("c1");
    expect(comment.replyId).toBeNull();
    expect(comment.snippet).toBe("hello");
    expect(comment.createdAtMs).toBe(1000);
    expect(r.result.items[2].createdAtMs).toBeNull();

    const many = {};
    for (let i = 0; i < 101; i += 1) {
      many[`events/e${i}/comments/c${i}`] = {
        authorUid: UID,
        body: `body ${i}`,
        createdAt: i,
      };
    }
    const h2 = makeHarness({ data: many });
    const r2 = await call(h2, requestWith(UID, { action: "listMyComments" }));
    expect(r2.result.truncated).toBe(true);
    expect(r2.result.items.length).toBe(100);
    expect(r2.result.items[0].createdAtMs).toBe(100);
  });

  test("純函式：publicStatusOf、generateCaseId、evaluateSubmitRate", () => {
    expect(publicStatusOf(null)).toBe("none");
    expect(publicStatusOf({ state: "cooling_off" })).toBe("submitted");
    expect(publicStatusOf({ state: "pending_duties" })).toBe("on_hold");
    expect(publicStatusOf({ state: "awaiting_confirmation" })).toBe("reviewing");
    expect(publicStatusOf({ state: "manual_review", manualFrom: "pending_duties" })).toBe("on_hold");
    expect(publicStatusOf({ state: "manual_review", manualFrom: "executing" })).toBe("processing");
    expect(publicStatusOf({ state: "executing" })).toBe("processing");
    expect(publicStatusOf({ state: "withdrawn" })).toBe("withdrawn");
    expect(publicStatusOf({ state: "completed" })).toBe("none");
    expect(publicStatusOf({ state: "other" })).toBe("none");

    const values = [0, 1, 2, 3];
    let index = 0;
    const id = generateCaseId({
      nowMs: NOW,
      randomInt: () => {
        const v = values[index];
        index += 1;
        return v;
      },
    });
    expect(id).toBe(`DR-${DAY_KEY.slice(4)}-2345`);
    expect(id).toMatch(/^DR-[0-9]{4}-[2-9A-HJ-NP-Z]{4}$/);
    expect(CASE_ID_CHARSET.length).toBe(32);

    expect(evaluateSubmitRate({ stamps: [], nowMs: NOW })).toEqual({ ok: true, recent: [] });
    expect(evaluateSubmitRate({ stamps: [NOW - 25 * HOUR_MS, NOW - HOUR_MS], nowMs: NOW }))
      .toEqual({ ok: true, recent: [NOW - HOUR_MS] });
    expect(evaluateSubmitRate({ stamps: [NOW - 30000], nowMs: NOW }))
      .toEqual({ ok: false, code: "RATE_LIMITED" });
    expect(evaluateSubmitRate({ stamps: [NOW - 60000], nowMs: NOW }).ok).toBe(true);
    expect(evaluateSubmitRate({
      stamps: [NOW - 3 * HOUR_MS, NOW - 2 * HOUR_MS, NOW - HOUR_MS],
      nowMs: NOW,
    })).toEqual({ ok: false, code: "RATE_LIMITED" });
    expect(evaluateSubmitRate({ stamps: [NOW + 1000], nowMs: NOW }).recent).toEqual([]);
    expect(evaluateSubmitRate({ stamps: [NOW - 1000.5], nowMs: NOW }).recent).toEqual([]);
  });

  test("不洩漏：回應、錯誤與 logger 不含 UID 與 seed", async () => {
    const h = makeHarness();
    const r = await call(h, requestWith(UID, {
      action: "submit",
      confirm: true,
      noticeVersion: "v1-20261215",
    }));
    expectNoUidOrSeed(r.result);
    expectNoUidOrSeed(h.logger.records);

    const h2 = makeHarness();
    const bad = await call(h2, requestWith(UID, { action: "submit", confirm: false }));
    expectNoUidOrSeed({ code: bad.error.code, message: bad.error.message, details: bad.error.details });
    expectNoUidOrSeed(h2.logger.records);
  });

  test("冷啟動：頂層只 require crypto、account-deletion-config、notification-fields", () => {
    const source = fs.readFileSync(
      path.join(__dirname, "../../functions/account-deletion-self.js"),
      "utf8"
    );
    const stripped = source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    const requireLines = stripped.split("\n").filter((line) => line.includes("require("));
    const topLevel = requireLines.filter((line) => !/^\s/.test(line));
    expect(topLevel.length).toBe(3);
    for (const line of topLevel) {
      const allowed = line.includes('require("crypto")')
        || line.includes('require("./account-deletion-config")')
        || line.includes('require("./notification-fields")');
      expect(allowed).toBe(true);
    }
    const lazyModules = [
      "./account-deletion-state",
      "./account-deletion-plan",
      "./account-deletion-locations",
      "./inbox-message-doc",
      "./web-push-config",
    ];
    for (const mod of lazyModules) {
      const lines = requireLines.filter((line) => line.includes(`require("${mod}")`));
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) expect(/^\s/.test(line)).toBe(true);
    }
  });

  test("選項凍結、缺依賴建立時丟錯", () => {
    expect(ACCOUNT_DELETION_SELF_OPTIONS).toEqual({
      region: "asia-east1",
      minInstances: 0,
      maxInstances: 5,
      timeoutSeconds: 30,
      memory: "256MiB",
    });
    expect(Object.isFrozen(ACCOUNT_DELETION_SELF_OPTIONS)).toBe(true);
    expect(SELF_ACTIONS).toEqual(["status", "submit", "withdraw", "listMyComments"]);
    expect(Object.isFrozen(SELF_ACTIONS)).toBe(true);
    expect(SUBMIT_LIMITS).toEqual({ minIntervalMs: 60000, maxPer24h: 3, dailyCap: 50 });
    expect(Object.isFrozen(SUBMIT_LIMITS)).toBe(true);
    expect(NOTICE_VERSION_RE.test("v1-20231115")).toBe(true);
    expect(NOTICE_VERSION_RE.test("v1234-20231115")).toBe(false);

    const full = {
      db: {},
      FieldValue,
      FieldPath: { documentId: () => "__name__" },
      HttpsError: FakeHttpsError,
      logger: createLogger(),
      now: () => NOW,
      randomBytes: () => Buffer.alloc(32, 0xab),
      randomInt: () => 0,
    };
    expect(() => createAccountDeletionSelfHandler(full)).not.toThrow();
    for (const key of Object.keys(full)) {
      const deps = { ...full };
      delete deps[key];
      expect(() => createAccountDeletionSelfHandler(deps)).toThrow(TypeError);
    }
  });

  test("index.js 接線：accountDeletionSelf／accountDeletionTick 匯出；LINE 收件人遇申請中旗標略過", () => {
    const fs = require("fs");
    const path = require("path");
    const { loadFunctionsIndex } = require("./registration-callable-harness");
    const { ACCOUNT_DELETION_TICK_OPTIONS } = require("../../functions/account-deletion-tick");
    const loaded = loadFunctionsIndex({
      stubs: {
        "firebase-functions/v2/scheduler": { onSchedule: (options, handler) => Object.assign(handler, { __options: options }) },
        "firebase-functions/params": { defineSecret: (name) => ({ name, value: () => "" }) },
      },
    });
    // §3.1886 第一點起本人 Callable 另帶 LINE secret（送出申請通知），其餘選項不變
    const { secrets: selfSecrets, ...selfOptions } = loaded.exports.accountDeletionSelf.__options;
    expect(selfOptions).toEqual(ACCOUNT_DELETION_SELF_OPTIONS);
    expect(selfSecrets).toHaveLength(1);
    // 組裝批起 tick 另帶 LINE secret（完成通知）；App 登入批再帶兩把給 Apple 撤銷步驟，其餘選項不變
    const { secrets: tickSecrets, ...tickOptions } = loaded.exports.accountDeletionTick.__options;
    expect(tickOptions).toEqual(ACCOUNT_DELETION_TICK_OPTIONS);
    expect(tickSecrets.map((secret) => secret.name))
      .toEqual(["LINE_CHANNEL_ACCESS_TOKEN", "LOGIN_KEYRING", "APPLE_SIGNIN_KEY"]);
    const src = fs.readFileSync(path.join(__dirname, "..", "..", "functions", "index.js"), "utf8");
    const fnStart = src.indexOf("async function resolveLineNotificationRecipient(");
    const fnBody = src.slice(fnStart, src.indexOf("\n}\n", fnStart));
    expect(fnBody).toMatch(/accountDeletionPending === true\) return \{ skipped: "account_deletion_pending" \}/);
    const selfLine = src.split("\n").find((line) => line.startsWith("exports.accountDeletionSelf ="));
    expect(selfLine).toContain("secrets: [LINE_CHANNEL_ACCESS_TOKEN]");
    expect(selfLine).toContain("getMessagingApi,");
    expect(selfLine).toContain("getChannelAccessToken: () => LINE_CHANNEL_ACCESS_TOKEN.value()");
  });
});

// 送出申請 LINE 通知（顧問 §3.1886 第一點）
describe("送出申請 LINE 通知", () => {
  const {
    SUBMITTED_NOTICE_TEMPLATE,
    buildSubmittedNoticeText,
    createDeletionSubmittedLineNotifier,
  } = require("../../functions/account-deletion-line-notice");
  const { readSubmitLineNoticeEnabled, SUBMIT_LINE_NOTICE_FLAG } = require("../../functions/account-deletion-config");
  const { COOLING_OFF_DAYS } = require("../../functions/account-deletion-state");

  const LINE_UID = `U${"a1b2c3d4".repeat(4)}`;
  const SUBMIT = { action: "submit", confirm: true, noticeVersion: "v1-20261215" };

  function lineHarness({ config = { enabled: true }, extra = {}, pushImpl, omitPush = false } = {}) {
    const pushed = [];
    const pushText = jest.fn(async (msg) => {
      pushed.push({ ...msg, queueAtSend: [...db.store.keys()].filter((k) => k.startsWith("linePushQueue/")) });
      if (pushImpl) await pushImpl(msg);
    });
    const db = createFakeFirestore({
      "accountDeletionConfig/runtime": config,
      [`users/${LINE_UID}`]: { displayName: "Alice" },
      ...extra,
    });
    const logger = createLogger();
    const handler = createAccountDeletionSelfHandler({
      db,
      FieldValue,
      FieldPath: { documentId: () => "__name__" },
      HttpsError: FakeHttpsError,
      logger,
      now: () => NOW,
      randomBytes: () => Buffer.alloc(32, 0xab),
      randomInt: () => 0,
      loadTable: () => loadLocationTable(),
      ...(omitPush ? {} : { pushText }),
    });
    return { db, logger, handler, pushText, pushed };
  }

  function expectLogsWithoutUid(logger) {
    const text = JSON.stringify(logger.records);
    expect(text).not.toContain(LINE_UID);
    expect(text).not.toContain(LINE_UID.slice(1));
  }

  test("文字集中在常數、冷靜期天數讀設定不寫死", () => {
    expect(SUBMITTED_NOTICE_TEMPLATE).toContain("{days}");
    expect(SUBMITTED_NOTICE_TEMPLATE).not.toMatch(/[0-9]/);
    expect(buildSubmittedNoticeText("DR-1215-2345", COOLING_OFF_DAYS)).toBe(
      `已收到你的刪除帳號申請，${COOLING_OFF_DAYS} 天後開始處理；如果不是你本人操作，請立刻到 App 撤回，並私訊 @toosterx\n案號 DR-1215-2345`,
    );
    expect(buildSubmittedNoticeText("DR-1215-2345", 9)).toContain("9 天後開始處理");
  });

  test("新建案件時發一則給本人，在清除待送佇列之後送出，佇列清除不影響它", async () => {
    const h = lineHarness({
      extra: {
        "linePushQueue/q1": { uid: LINE_UID, status: "pending" },
        "linePushQueue/q2": { uid: OTHER_UID, status: "pending" },
      },
    });
    const r = await call(h, requestWith(LINE_UID, SUBMIT));
    expect(r.error).toBeNull();
    expect(r.result.created).toBe(true);
    expect(h.pushText).toHaveBeenCalledTimes(1);
    const caseId = h.db.store.get(`accountDeletionRequests/${LINE_UID}`).caseId;
    expect(h.pushed[0].to).toBe(LINE_UID);
    expect(h.pushed[0].text).toBe(buildSubmittedNoticeText(caseId, COOLING_OFF_DAYS));
    // 送出當下本人待送佇列已清（只剩別人的），且通知本身不寫進 linePushQueue
    expect(h.pushed[0].queueAtSend).toEqual(["linePushQueue/q2"]);
    expect(h.db.writes.some((w) => w.path.startsWith("linePushQueue/") && w.type !== "delete")).toBe(false);
    expect(h.logger.records).toContainEqual({
      level: "info",
      message: "[accountDeletionSubmitLineNotice] result",
      meta: { caseId, outcome: "sent" },
    });
    expectLogsWithoutUid(h.logger);
  });

  test("登入時間很舊（90 天前）也直接送出成功，照發站內信與 LINE 通知（§3.1983）", async () => {
    const h = lineHarness();
    const r = await call(h, requestWith(LINE_UID, SUBMIT, NOW_SEC - 90 * 24 * 3600));
    expect(r.error).toBeNull();
    expect(r.result.created).toBe(true);
    const caseId = h.db.store.get(`accountDeletionRequests/${LINE_UID}`).caseId;
    expect(h.db.store.has(`users/${LINE_UID}/inbox/acctdel_${caseId}_submitted`)).toBe(true);
    expect(h.pushText).toHaveBeenCalledTimes(1);
    expect(h.pushed[0].text).toBe(buildSubmittedNoticeText(caseId, COOLING_OFF_DAYS));
  });

  test("冷靜期狀態（accountDeletionPending 已設）下守衛不擋：直接推播、不經收件人解析", async () => {
    const h = lineHarness();
    const r = await call(h, requestWith(LINE_UID, SUBMIT));
    expect(r.result.created).toBe(true);
    expect(h.db.store.get(`accountDeletionRequests/${LINE_UID}`).state).toBe("cooling_off");
    expect(h.db.store.get(`users/${LINE_UID}`).accountDeletionPending).toBe(true);
    expect(h.pushText).toHaveBeenCalledTimes(1);
    // 守衛只存在於 index.js 收件人解析（resolveLineNotificationRecipient）；送出通知路徑完全不碰它與佇列
    const srcSelf = fs.readFileSync(path.join(__dirname, "..", "..", "functions", "account-deletion-self.js"), "utf8");
    expect(srcSelf).not.toMatch(/resolveLineNotificationRecipient|enqueuePrivilegedLineNotification|queueLineNotification/);

    // 執行中旗標（accountDeletionExecuting）已存在時通知器本身也不讀 users、照常推播
    const pushText = jest.fn(async () => {});
    const db = createFakeFirestore({
      "accountDeletionConfig/runtime": { enabled: true },
      [`users/${LINE_UID}`]: { accountDeletionPending: true, accountDeletionExecuting: true },
    });
    const notify = createDeletionSubmittedLineNotifier({ db, logger: createLogger(), pushText });
    await expect(notify({ uid: LINE_UID, caseId: "DR-1215-2345", coolingOffDays: COOLING_OFF_DAYS }))
      .resolves.toEqual({ outcome: "sent", delivered: true });
    expect(db.calls.some((c) => c.path && c.path.startsWith("users/"))).toBe(false);
  });

  test("重複送出（created:false）不發", async () => {
    const h = lineHarness({
      extra: {
        [`accountDeletionRequests/${LINE_UID}`]: {
          ...makeRecord(), caseId: "DR-1115-2222", submitStamps: [NOW - 100000],
        },
      },
    });
    const r = await call(h, requestWith(LINE_UID, SUBMIT));
    expect(r.result.created).toBe(false);
    expect(h.pushText).not.toHaveBeenCalled();
  });

  test("開關設成 false 不發；欄位不存在視為開；字串 \"false\" 不算關；讀取失敗視為關", async () => {
    const off = lineHarness({ config: { enabled: true, [SUBMIT_LINE_NOTICE_FLAG]: false } });
    const r = await call(off, requestWith(LINE_UID, SUBMIT));
    expect(r.result.created).toBe(true);
    expect(off.pushText).not.toHaveBeenCalled();
    expect(off.logger.records.some((x) => x.meta && x.meta.outcome === "disabled")).toBe(true);

    const strFalse = lineHarness({ config: { enabled: true, [SUBMIT_LINE_NOTICE_FLAG]: "false" } });
    await call(strFalse, requestWith(LINE_UID, SUBMIT));
    expect(strFalse.pushText).toHaveBeenCalledTimes(1);

    const dbErr = { collection: () => ({ doc: () => ({ get: async () => { throw new Error("boom"); } }) }) };
    await expect(readSubmitLineNoticeEnabled(dbErr)).resolves.toBe(false);
    const dbMissing = { collection: () => ({ doc: () => ({ get: async () => ({ exists: false }) }) }) };
    await expect(readSubmitLineNoticeEnabled(dbMissing)).resolves.toBe(true);
    expect(SUBMIT_LINE_NOTICE_FLAG).toBe("submitLineNoticeEnabled");
  });

  test("發送失敗（LINE 500、400 未加好友、開關讀取丟錯）申請仍成立，log 不含 uid", async () => {
    for (const err of [
      Object.assign(new Error(`boom ${LINE_UID}`), { statusCode: 500 }),
      Object.assign(new Error(`not friend ${LINE_UID}`), { status: 400 }),
    ]) {
      const h = lineHarness({ pushImpl: async () => { throw err; } });
      const r = await call(h, requestWith(LINE_UID, SUBMIT));
      expect(r.error).toBeNull();
      expect(r.result.created).toBe(true);
      expect(h.db.store.get(`accountDeletionRequests/${LINE_UID}`).state).toBe("cooling_off");
      expect(h.db.store.has(`users/${LINE_UID}/inbox/acctdel_${r.result.case.caseId}_submitted`)).toBe(true);
      expectLogsWithoutUid(h.logger);
    }

    // 開關讀取丟錯（錯誤訊息帶 uid）：視為關、不推，申請照常成立，log 不帶 uid
    const h = lineHarness();
    const original = h.db.collection;
    h.db.collection = (name) => {
      if (name === "accountDeletionConfig" && h.db.store.has(`accountDeletionRequests/${LINE_UID}`)) {
        throw new Error(`config read ${LINE_UID}`);
      }
      return original(name);
    };
    const r = await call(h, requestWith(LINE_UID, SUBMIT));
    expect(r.error).toBeNull();
    expect(r.result.created).toBe(true);
    expect(h.pushText).not.toHaveBeenCalled();
    expectLogsWithoutUid(h.logger);
  });

  test("pushText 一直不回應：5 秒逾時算 failed，申請仍回成功，log 只記 caseId（§3.1889 第 1 點）", async () => {
    const { SUBMIT_PUSH_TIMEOUT_MS } = require("../../functions/account-deletion-line-notice");
    expect(SUBMIT_PUSH_TIMEOUT_MS).toBe(5000);
    jest.useFakeTimers();
    try {
      const h = lineHarness({ pushImpl: () => new Promise(() => {}) });
      let settled = null;
      const pending = call(h, requestWith(LINE_UID, SUBMIT)).then((res) => { settled = res; });
      await jest.advanceTimersByTimeAsync(SUBMIT_PUSH_TIMEOUT_MS - 1);
      expect(settled).toBeNull();
      await jest.advanceTimersByTimeAsync(1);
      await pending;
      expect(settled.error).toBeNull();
      expect(settled.result.created).toBe(true);
      const caseId = settled.result.case.caseId;
      expect(h.db.store.get(`accountDeletionRequests/${LINE_UID}`).state).toBe("cooling_off");
      const timeoutLog = h.logger.records.find((x) => x.message === "[accountDeletionSubmitLineNotice] push timeout");
      expect(timeoutLog).toEqual({
        level: "error", message: "[accountDeletionSubmitLineNotice] push timeout", meta: { caseId },
      });
      expect(h.logger.records.some((x) => x.meta && x.meta.outcome === "sent")).toBe(false);
      expect(jest.getTimerCount()).toBe(0);
      expectLogsWithoutUid(h.logger);
    } finally {
      jest.useRealTimers();
    }
  });

  test("推播準時回來時清掉逾時計時器", async () => {
    jest.useFakeTimers();
    try {
      const h = lineHarness();
      const r = await call(h, requestWith(LINE_UID, SUBMIT));
      expect(r.result.created).toBe(true);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test("未注入推播依賴時不發、只記 not_configured；uid 非 LINE 格式時不推", async () => {
    const h = lineHarness({ omitPush: true });
    const r = await call(h, requestWith(LINE_UID, SUBMIT));
    expect(r.result.created).toBe(true);
    expect(h.logger.records.some((x) => x.meta && x.meta.outcome === "not_configured")).toBe(true);
    expectLogsWithoutUid(h.logger);

    // 通知區塊內意外丟錯：由 warnSideEffect 接住，uid 以遮罩值記錄
    const h2 = lineHarness({ omitPush: true });
    const info = h2.logger.info;
    h2.logger.info = (message, meta) => {
      if (message === "[accountDeletionSelf] submit line notice") throw new Error(`x ${LINE_UID}`);
      info(message, meta);
    };
    const r2 = await call(h2, requestWith(LINE_UID, SUBMIT));
    expect(r2.result.created).toBe(true);
    const warn = h2.logger.records.find((x) => x.message === "[accountDeletionSelf] submit line notice failed");
    expect(warn.level).toBe("warn");
    expect(warn.meta.caseId).toBe(r2.result.case.caseId);
    expectLogsWithoutUid(h2.logger);

    const pushText = jest.fn();
    const notify = createDeletionSubmittedLineNotifier({ db: createFakeFirestore({}), logger: createLogger(), pushText });
    await expect(notify({ uid: UID, caseId: "DR-1215-2345", coolingOffDays: 7 }))
      .resolves.toEqual({ outcome: "invalid_target", delivered: false });
    await expect(notify({ uid: LINE_UID, caseId: LINE_UID, coolingOffDays: 7 }))
      .resolves.toEqual({ outcome: "invalid_target", delivered: false });
    await expect(notify({ uid: LINE_UID, caseId: "DR-1215-2345", coolingOffDays: 0 }))
      .resolves.toEqual({ outcome: "failed", delivered: false });
    expect(pushText).not.toHaveBeenCalled();
    for (const key of ["db", "logger", "pushText"]) {
      const deps = { db: {}, logger: createLogger(), pushText };
      delete deps[key];
      expect(() => createDeletionSubmittedLineNotifier(deps)).toThrow(TypeError);
    }
  });

  test("getMessagingApi＋getChannelAccessToken 注入時用 LINE SDK 推播（第一次用到才建）", async () => {
    const pushMessage = jest.fn(async () => ({}));
    const getChannelAccessToken = jest.fn(() => "token-value");
    const getMessagingApi = jest.fn(() => ({
      MessagingApiClient: class { constructor(opts) { this.opts = opts; } pushMessage(body) { return pushMessage(body, this.opts); } },
    }));
    const db = createFakeFirestore({
      "accountDeletionConfig/runtime": { enabled: true },
      [`users/${LINE_UID}`]: { displayName: "Alice" },
    });
    const handler = createAccountDeletionSelfHandler({
      db, FieldValue, FieldPath: { documentId: () => "__name__" }, HttpsError: FakeHttpsError,
      logger: createLogger(), now: () => NOW, randomBytes: () => Buffer.alloc(32, 0xab), randomInt: () => 0,
      loadTable: () => loadLocationTable(), getMessagingApi, getChannelAccessToken,
    });
    expect(getMessagingApi).not.toHaveBeenCalled();
    const result = await handler(requestWith(LINE_UID, SUBMIT));
    expect(result.created).toBe(true);
    expect(pushMessage).toHaveBeenCalledTimes(1);
    expect(pushMessage.mock.calls[0][0].to).toBe(LINE_UID);
    expect(pushMessage.mock.calls[0][0].messages[0].type).toBe("text");
    expect(pushMessage.mock.calls[0][1]).toEqual({ channelAccessToken: "token-value" });
  });
});

// A14（顧問 §3.1860）：本人撤回在同一個交易清掉 users 兩個旗標（含 Executing）
describe("本人撤回：旗標與撤回同一交易（A14）", () => {
  const CASE = "DR-1115-ABCD";
  function seed() {
    return {
      [`accountDeletionRequests/${UID}`]: { ...makeRecord(), caseId: CASE, submitStamps: [NOW - 3 * DAY_MS] },
      [`users/${UID}`]: { displayName: "x", accountDeletionPending: true, accountDeletionExecuting: true },
    };
  }

  test("撤回後兩個旗標都清掉；之後寄站內信失敗也不殘留", async () => {
    const h = makeHarness({ data: seed() });
    h.db.failures.push({
      match: (info) => info.type === "doc_create" && info.path.startsWith(`users/${UID}/inbox/`),
      error: { code: "unavailable" },
    });
    const r = await call(h, requestWith(UID, { action: "withdraw" }));
    expect(r.error).toBeNull();
    expect(r.result.withdrawn).toBe(true);
    expect(h.db.store.get(`users/${UID}`)).toEqual({ displayName: "x" });
    const txWrites = h.db.writes.filter((w) => w.type === "update").map((w) => w.path);
    expect(txWrites).toEqual([`accountDeletionRequests/${UID}`, `users/${UID}`]);
  });

  test("users 文件不存在時照常撤回、不建立文件", async () => {
    const data = seed();
    delete data[`users/${UID}`];
    const h = makeHarness({ data });
    const r = await call(h, requestWith(UID, { action: "withdraw" }));
    expect(r.result.withdrawn).toBe(true);
    expect(h.db.store.has(`users/${UID}`)).toBe(false);
  });

  test("交易失敗時申請與旗標都不變（不會只清一半）", async () => {
    const h = makeHarness({ data: seed() });
    h.db.runTransaction = async () => { throw { code: "unavailable" }; };
    const r = await call(h, requestWith(UID, { action: "withdraw" }));
    expect(r.error.code).toBe("internal");
    expect(h.db.store.get(`accountDeletionRequests/${UID}`).state).toBe("cooling_off");
    expect(h.db.store.get(`users/${UID}`)).toEqual({
      displayName: "x", accountDeletionPending: true, accountDeletionExecuting: true,
    });
  });
});

// 本人撤回 LINE 通知（顧問 §3.1889 補）
describe("本人撤回 LINE 通知", () => {
  const {
    WITHDRAWN_NOTICE_TEXT,
    SUBMITTED_NOTICE_TEMPLATE,
    SUBMIT_PUSH_TIMEOUT_MS,
    buildWithdrawnNoticeText,
    createDeletionWithdrawnLineNotifier,
  } = require("../../functions/account-deletion-line-notice");
  const { WITHDRAW_LINE_NOTICE_FLAG, readWithdrawLineNoticeEnabled } = require("../../functions/account-deletion-config");

  const LINE_UID = `U${"0f1e2d3c".repeat(4)}`;
  const CASE = "DR-1215-WXYZ";

  function harness({ record = makeRecord(), config = { enabled: true }, pushImpl, extra = {} } = {}) {
    const db = createFakeFirestore({
      "accountDeletionConfig/runtime": config,
      [`accountDeletionRequests/${LINE_UID}`]: { ...record, caseId: CASE, submitStamps: [NOW - 3 * DAY_MS] },
      [`users/${LINE_UID}`]: { displayName: "x", accountDeletionPending: true },
      ...extra,
    });
    const logger = createLogger();
    const pushText = jest.fn(async (msg) => { if (pushImpl) await pushImpl(msg); });
    const handler = createAccountDeletionSelfHandler({
      db, FieldValue, FieldPath: { documentId: () => "__name__" }, HttpsError: FakeHttpsError, logger,
      now: () => NOW, randomBytes: () => Buffer.alloc(32, 0xab), randomInt: () => 0,
      loadTable: () => loadLocationTable(), pushText,
    });
    return { db, logger, handler, pushText };
  }

  function expectLogsWithoutUid(logger) {
    const text = JSON.stringify(logger.records);
    expect(text).not.toContain(LINE_UID);
    expect(text).not.toContain(LINE_UID.slice(1));
  }

  test("文字定稿：撤回文字＋案號；送出文字已無草稿字樣", () => {
    expect(buildWithdrawnNoticeText(CASE)).toBe(
      `已撤回你的刪除帳號申請，帳號照常使用。如果不是你本人操作，請立刻私訊 @toosterx\n案號 ${CASE}`,
    );
    expect(WITHDRAWN_NOTICE_TEXT).not.toContain("草稿");
    expect(SUBMITTED_NOTICE_TEMPLATE).not.toContain("草稿");
    const src = fs.readFileSync(path.join(__dirname, "..", "..", "functions", "account-deletion-line-notice.js"), "utf8");
    expect(src).not.toContain("草稿");
  });

  test("撤回成立時發一則給本人，不寫 linePushQueue，log 不含 uid", async () => {
    const h = harness();
    const r = await call(h, requestWith(LINE_UID, { action: "withdraw" }));
    expect(r.error).toBeNull();
    expect(r.result.withdrawn).toBe(true);
    expect(h.pushText).toHaveBeenCalledTimes(1);
    expect(h.pushText.mock.calls[0][0]).toEqual({ to: LINE_UID, text: buildWithdrawnNoticeText(CASE) });
    expect(h.db.writes.some((w) => w.path.startsWith("linePushQueue/"))).toBe(false);
    expect(h.logger.records).toContainEqual({
      level: "info", message: "[accountDeletionWithdrawLineNotice] result", meta: { caseId: CASE, outcome: "sent" },
    });
    expectLogsWithoutUid(h.logger);
  });

  test("重複撤回（已撤回）、沒有申請、不可撤回、交易失敗都不發", async () => {
    const again = harness({ record: makeRecord({ state: "withdrawn", withdrawnBy: "self" }) });
    let r = await call(again, requestWith(LINE_UID, { action: "withdraw" }));
    expect(r.result.withdrawn).toBe(false);
    expect(again.pushText).not.toHaveBeenCalled();

    const twice = harness();
    await call(twice, requestWith(LINE_UID, { action: "withdraw" }));
    r = await call(twice, requestWith(LINE_UID, { action: "withdraw" }));
    expect(r.result.withdrawn).toBe(false);
    expect(twice.pushText).toHaveBeenCalledTimes(1);

    const none = harness();
    none.db.store.delete(`accountDeletionRequests/${LINE_UID}`);
    r = await call(none, requestWith(LINE_UID, { action: "withdraw" }));
    expect(r.result.withdrawn).toBe(false);
    expect(none.pushText).not.toHaveBeenCalled();

    const executing = harness({ record: makeRecord({ state: "executing", executionStartedAt: NOW - 1000, summaryHash: "a".repeat(64), summaryIssuedAt: NOW - 2000 }) });
    r = await call(executing, requestWith(LINE_UID, { action: "withdraw" }));
    expect(r.error.message).toBe(ERROR_CODES.ALREADY_PROCESSING);
    expect(executing.pushText).not.toHaveBeenCalled();

    const txFail = harness();
    txFail.db.runTransaction = async () => { throw { code: "unavailable" }; };
    r = await call(txFail, requestWith(LINE_UID, { action: "withdraw" }));
    expect(r.error.code).toBe("internal");
    expect(txFail.pushText).not.toHaveBeenCalled();
  });

  test("站長取消路徑不發本人撤回通知（admin 模組不引用撤回通知器）", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "..", "functions", "account-deletion-admin.js"), "utf8");
    expect(src).not.toMatch(/createDeletionWithdrawnLineNotifier|account-deletion-line-notice/);
  });

  test("開關 withdrawLineNoticeEnabled：false 不發、預設開、讀取失敗視為關；與送出開關互不影響", async () => {
    expect(WITHDRAW_LINE_NOTICE_FLAG).toBe("withdrawLineNoticeEnabled");
    const off = harness({ config: { enabled: true, withdrawLineNoticeEnabled: false } });
    const r = await call(off, requestWith(LINE_UID, { action: "withdraw" }));
    expect(r.result.withdrawn).toBe(true);
    expect(off.pushText).not.toHaveBeenCalled();

    const submitOff = harness({ config: { enabled: true, submitLineNoticeEnabled: false } });
    await call(submitOff, requestWith(LINE_UID, { action: "withdraw" }));
    expect(submitOff.pushText).toHaveBeenCalledTimes(1);

    const dbErr = { collection: () => ({ doc: () => ({ get: async () => { throw new Error("boom"); } }) }) };
    await expect(readWithdrawLineNoticeEnabled(dbErr)).resolves.toBe(false);
    const dbMissing = { collection: () => ({ doc: () => ({ get: async () => ({ exists: false }) }) }) };
    await expect(readWithdrawLineNoticeEnabled(dbMissing)).resolves.toBe(true);
  });

  test("推播丟錯：撤回仍成立、旗標已清，log 不含 uid", async () => {
    for (const err of [
      Object.assign(new Error(`boom ${LINE_UID}`), { statusCode: 500 }),
      Object.assign(new Error(`not friend ${LINE_UID}`), { status: 400 }),
    ]) {
      const h = harness({ pushImpl: async () => { throw err; } });
      const r = await call(h, requestWith(LINE_UID, { action: "withdraw" }));
      expect(r.error).toBeNull();
      expect(r.result.withdrawn).toBe(true);
      expect(h.db.store.get(`accountDeletionRequests/${LINE_UID}`).state).toBe("withdrawn");
      expect(h.db.store.get(`users/${LINE_UID}`)).toEqual({ displayName: "x" });
      expectLogsWithoutUid(h.logger);
    }
  });

  test("推播一直不回應：5 秒逾時算 failed，撤回仍回成功，log 只記 caseId", async () => {
    jest.useFakeTimers();
    try {
      const h = harness({ pushImpl: () => new Promise(() => {}) });
      let settled = null;
      const pending = call(h, requestWith(LINE_UID, { action: "withdraw" })).then((res) => { settled = res; });
      await jest.advanceTimersByTimeAsync(SUBMIT_PUSH_TIMEOUT_MS - 1);
      expect(settled).toBeNull();
      await jest.advanceTimersByTimeAsync(1);
      await pending;
      expect(settled.error).toBeNull();
      expect(settled.result.withdrawn).toBe(true);
      expect(h.logger.records).toContainEqual({
        level: "error", message: "[accountDeletionWithdrawLineNotice] push timeout", meta: { caseId: CASE },
      });
      expect(jest.getTimerCount()).toBe(0);
      expectLogsWithoutUid(h.logger);
    } finally {
      jest.useRealTimers();
    }
  });

  test("logger 本身丟錯不影響撤回成立；通知器缺依賴丟 TypeError", async () => {
    const h = harness();
    const info = h.logger.info;
    h.logger.info = (message, meta) => {
      if (message === "[accountDeletionWithdrawLineNotice] result") throw new Error(`x ${LINE_UID}`);
      info(message, meta);
    };
    const r = await call(h, requestWith(LINE_UID, { action: "withdraw" }));
    expect(r.result.withdrawn).toBe(true);
    expectLogsWithoutUid(h.logger);

    const pushText = jest.fn();
    for (const key of ["db", "logger", "pushText"]) {
      const deps = { db: {}, logger: createLogger(), pushText };
      delete deps[key];
      expect(() => createDeletionWithdrawnLineNotifier(deps)).toThrow(
        new TypeError(`createDeletionWithdrawnLineNotifier: missing ${key}`),
      );
    }
  });
});

// 取消送出前重新登入後仍保留的檢查（§3.1983、§3.1988）
describe("取消重新登入後仍保留的檢查", () => {
  const { createReviewerCallGuard } = require("../../functions/reviewer-call-guard");
  const SUBMIT = { action: "submit", confirm: true, noticeVersion: "v1-20261215" };
  const STALE = NOW_SEC - 90 * 24 * 3600;

  test("未登入送出仍被拒（unauthenticated），零寫入", async () => {
    for (const request of [{ data: SUBMIT }, { auth: undefined, data: SUBMIT }, { auth: { token: { auth_time: NOW_SEC } }, data: SUBMIT }]) {
      const h = makeHarness();
      const r = await call(h, request);
      expect(r.error.code).toBe("unauthenticated");
      expect(r.error.details.code).toBe(ERROR_CODES.UNAUTHENTICATED);
      expect(h.db.writes.length).toBe(0);
    }
  });

  test("審查帳號經 reviewer-call-guard 仍回示範值，handler 不執行、零寫入", async () => {
    const h = makeHarness();
    const handler = jest.fn(h.handler);
    // §3.2002：審查帳號放行前讀立即開關；開著時刪除帳號仍只回示範值（護欄 a）
    const guard = createReviewerCallGuard({
      onCall: (_opts, fn) => fn, HttpsError: FakeHttpsError, now: () => NOW, isReviewerEnabled: async () => true,
    });
    const wrapped = guard.named("accountDeletionSelf", {}, handler);
    const reviewerToken = { reviewer: true, reviewerExpiresAt: NOW + HOUR_MS, auth_time: STALE };
    for (const data of [SUBMIT, { action: "withdraw" }, { action: "status" }]) {
      const out = await wrapped({ auth: { uid: `U${"0".repeat(28)}0091`, token: reviewerToken }, data });
      expect(out).toEqual({ reviewerDemo: true });
    }
    expect(handler).not.toHaveBeenCalled();
    expect(h.db.writes.length).toBe(0);
  });

  test("登入時間很舊時頻率限制與每日上限仍生效", async () => {
    let h = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: {
          ...makeRecord({ state: "withdrawn", withdrawnBy: "self", requestedAt: NOW - 200000 }),
          caseId: "DR-1115-2222",
          submitStamps: [NOW - 30000],
        },
      },
    });
    let r = await call(h, requestWith(UID, SUBMIT, STALE));
    expect(r.error.code).toBe("resource-exhausted");
    expect(r.error.message).toBe(ERROR_CODES.RATE_LIMITED);
    expect(h.db.writes.length).toBe(0);

    h = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: {
          ...makeRecord({ state: "withdrawn", withdrawnBy: "self", requestedAt: NOW - 200000 }),
          caseId: "DR-1115-2222",
          submitStamps: [NOW - 3 * HOUR_MS, NOW - 2 * HOUR_MS, NOW - 1 * HOUR_MS],
        },
      },
    });
    r = await call(h, requestWith(UID, SUBMIT, STALE));
    expect(r.error.message).toBe(ERROR_CODES.RATE_LIMITED);
    expect(h.db.writes.length).toBe(0);

    h = makeHarness({ data: { [`accountDeletionLimits/daily-${DAY_KEY}`]: { count: SUBMIT_LIMITS.dailyCap } } });
    r = await call(h, requestWith(UID, SUBMIT, STALE));
    expect(r.error.code).toBe("resource-exhausted");
    expect(r.error.message).toBe(ERROR_CODES.DAILY_CAP);
    expect(h.db.writes.length).toBe(0);
  });

  test("登入時間很舊時 status 與 withdraw 照常", async () => {
    const caseId = "DR-1115-ABCD";
    const h = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: { ...makeRecord(), caseId, submitStamps: [NOW - 100000] },
        [`users/${UID}`]: { accountDeletionPending: true },
      },
    });
    const status = await call(h, requestWith(UID, { action: "status" }, STALE));
    expect(status.error).toBeNull();
    expect(status.result.status).toBe("submitted");
    expect(status.result.caseId).toBe(caseId);
    expect(status.result.canWithdraw).toBe(true);
    expect(h.db.writes.length).toBe(0);

    const withdraw = await call(h, requestWith(UID, { action: "withdraw" }, STALE));
    expect(withdraw.error).toBeNull();
    expect(withdraw.result.withdrawn).toBe(true);
    expect(h.db.store.get(`accountDeletionRequests/${UID}`).state).toBe("withdrawn");
    expect(h.db.store.get(`users/${UID}`).accountDeletionPending).toBeUndefined();
  });
});

// 登入來源為 Apple 的會員沒有 LINE：送出與撤回照常成立，只是不推播
describe("本人送出／撤回：登入來源為 Apple 的會員", () => {
  const APPLE_UID = `U${"a".repeat(32)}`;
  const LINE_UID = `U${"b".repeat(32)}`;
  const CASE = "DR-1215-WXYZ";
  const SUBMIT = { action: "submit", confirm: true, noticeVersion: "v1-20261215" };
  const ACTIONS = [
    ["送出", SUBMIT, "[accountDeletionSubmitLineNotice] result", (uid) => ({ [`users/${uid}`]: { displayName: "x" } })],
    ["撤回", { action: "withdraw" }, "[accountDeletionWithdrawLineNotice] result", (uid) => ({
      [`users/${uid}`]: { displayName: "x", accountDeletionPending: true },
      [`accountDeletionRequests/${uid}`]: { ...makeRecord(), caseId: CASE, submitStamps: [NOW - 3 * DAY_MS] },
    })],
  ];

  function harness(seed) {
    const db = createFakeFirestore({
      "accountDeletionConfig/runtime": { enabled: true },
      [`authSources/${APPLE_UID}`]: { provider: "apple" },
      ...seed,
    });
    const logger = createLogger();
    const pushText = jest.fn(async () => {});
    const handler = createAccountDeletionSelfHandler({
      db, FieldValue, FieldPath: { documentId: () => "__name__" }, HttpsError: FakeHttpsError, logger,
      now: () => NOW, randomBytes: () => Buffer.alloc(32, 0xab), randomInt: () => 0,
      loadTable: () => loadLocationTable(), pushText,
    });
    return { db, logger, handler, pushText };
  }

  test.each(ACTIONS)("%s：Apple 會員不推播，申請狀態照常變更", async (name, data, label, seed) => {
    const h = harness(seed(APPLE_UID));
    const r = await call(h, requestWith(APPLE_UID, data));
    expect(r.error).toBeNull();
    expect(h.db.store.get(`accountDeletionRequests/${APPLE_UID}`).state)
      .toBe(name === "送出" ? "cooling_off" : "withdrawn");
    expect(h.pushText).not.toHaveBeenCalled();
    expect(h.logger.records).toContainEqual({
      level: "info", message: label, meta: { caseId: expect.any(String), outcome: "apple_member" },
    });
  });

  test.each(ACTIONS)("%s：LINE 會員照常推播", async (_name, data, _label, seed) => {
    const h = harness(seed(LINE_UID));
    const r = await call(h, requestWith(LINE_UID, data));
    expect(r.error).toBeNull();
    expect(h.pushText).toHaveBeenCalledTimes(1);
    expect(h.pushText.mock.calls[0][0].to).toBe(LINE_UID);
  });

  test.each(ACTIONS)("%s：登入來源讀取失敗時照發並記警示", async (_name, data, _label, seed) => {
    const h = harness(seed(APPLE_UID));
    h.db.failures.push({
      match: (info) => info.type === "doc_get" && info.path === `authSources/${APPLE_UID}`,
      error: { code: "unavailable" },
    });
    const r = await call(h, requestWith(APPLE_UID, data));
    expect(r.error).toBeNull();
    expect(h.pushText).toHaveBeenCalledTimes(1);
    expect(h.logger.records).toContainEqual({
      level: "warn", message: "[authSource] read failed, LINE allowed",
      meta: { entry: "deletion_self", uid: `Ua${"*".repeat(29)}aa`, code: "unavailable" },
    });
  });
});

describe("申請來源 fromIosApp 與新版說明版本（顧問 §3.2231）", () => {
  const APP_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 ToosterXiOS/1.0";
  const WEB_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Safari/604.1";
  const path = `accountDeletionRequests/${UID}`;
  const submit = (ua, noticeVersion = "v1-20261215") => ({
    ...requestWith(UID, { action: "submit", confirm: true, noticeVersion }),
    ...(ua === undefined ? {} : { rawRequest: { headers: { "user-agent": ua } } }),
  });
  const harness = () => makeHarness({ data: { [`users/${UID}`]: { displayName: "Alice" } } });

  test("依這次請求的瀏覽器識別字串記 fromIosApp", async () => {
    for (const [ua, expected] of [
      [APP_UA, true], [WEB_UA, false], [undefined, false], ["", false], ["ToosterXiOS", false], [["ToosterXiOS/1.0"], false],
    ]) {
      const h = harness();
      const r = await call(h, submit(ua));
      expect(r.error).toBeNull();
      expect(h.db.store.get(path).fromIosApp).toBe(expected);
    }
  });

  test("前端資料自帶的 fromIosApp 不採信", async () => {
    const h = harness();
    const request = submit(APP_UA);
    request.data.fromIosApp = false;
    await call(h, request);
    expect(h.db.store.get(path).fromIosApp).toBe(true);
  });

  test("撤回後從網站重送：來源重新判斷（反向亦同）", async () => {
    for (const [first, second, expected] of [[APP_UA, WEB_UA, false], [WEB_UA, APP_UA, true]]) {
      const h = harness();
      await call(h, submit(first));
      expect((await call(h, requestWith(UID, { action: "withdraw" }))).error).toBeNull();
      h.clock.now += 120000;
      const again = await call(h, submit(second));
      expect(again.result.created).toBe(true);
      expect(h.db.store.get(path).fromIosApp).toBe(expected);
    }
  });

  test("新舊兩個說明版本都能送出", async () => {
    for (const version of ["v1-20261215", "v2-20270115"]) {
      const h = harness();
      const r = await call(h, submit(WEB_UA, version));
      expect(r.error).toBeNull();
      expect(h.db.store.get(path).noticeVersion).toBe(version);
    }
  });
});
