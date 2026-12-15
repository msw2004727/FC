"use strict";

const {
  calculateUserAttendanceSummary,
  createUserAttendanceStatsExports,
} = require("../../functions/user-attendance-stats");
const {
  buildCoEventDigest,
  computeUserAttendanceStats,
} = require("../../functions/user-attendance-stats-core");
const {
  EXEC_CURSORS,
  EXEC_OUTCOMES,
  buildStatsCleanupBatch,
  createAccountDeletionExecutor,
} = require("../../functions/account-deletion-execute");
const {
  createAccountDeletionAdminHandler,
} = require("../../functions/account-deletion-admin");
const {
  loadLocationTable,
} = require("../../functions/account-deletion-locations");

const HANDLER_UID = "U1234567890abcdef";
const EXEC_UID = "U_TEST_alice001";
const CALLER_UID = "admin-caller";
const CASE_ID = "DR-1214-ABCD";
const NOW = Date.parse("2026-11-12T10:00:00Z");
const NOW_MS = NOW;
const SERVER_TS = "SERVER_TS";

const isoAgo = (ms) => new Date(NOW - ms).toISOString();

// ============================================================================
// A) Handler fake DB (adapted from user-attendance-stats-retry-guard.test.js)
// ============================================================================

function matches(row, filter) {
  const value = row[filter.field];
  if (filter.op === "==") return value === filter.value;
  if (filter.op === "in") return filter.value.includes(value);
  throw new Error(`unsupported op ${filter.op}`);
}

function createHandlerFakeDb({
  queue = {},
  queueInTx = null,
  events = [],
  registrations = [],
  activityRecords = [],
  attendanceRecords = [],
} = {}) {
  const state = {
    queue: { ...queue },
    summaries: {},
  };
  const txQueue = queueInTx ? { ...queueInTx } : null;
  const calls = {
    collectionGroup: 0,
    queueReads: 0,
    batches: [],
    txSets: 0,
    txDeletes: 0,
  };
  const groups = { registrations, activityRecords, attendanceRecords };
  let inTx = false;

  function makeQuery(rowsFn, onGet) {
    const filters = [];
    const query = {
      where(field, op, value) {
        filters.push({ field, op, value });
        return query;
      },
      select() {
        return query;
      },
      async get() {
        if (onGet) onGet();
        const rows = rowsFn().filter((row) => filters.every((f) => matches(row.data, f)));
        return {
          docs: rows.map((row) => ({
            id: row.id,
            ref: { parent: { parent: {} } },
            data: () => row.data,
          })),
        };
      },
    };
    return query;
  }

  function queueRef(id) {
    return {
      kind: "queue",
      id,
      async get() {
        calls.queueReads += 1;
        const data = inTx && txQueue ? txQueue[id] : state.queue[id];
        return { exists: !!data, data: () => data };
      },
    };
  }

  const db = {
    collection(name) {
      if (name === "userAttendanceStatsQueue") return { doc: queueRef };
      if (name === "userAttendanceStats") {
        return { doc: (id) => ({ kind: "summary", id }) };
      }
      if (name === "events") {
        return makeQuery(() =>
          events.map((data, index) => ({ id: data._docId || `doc-${index}`, data })),
        );
      }
      if (name === "eventAttendanceFlags") return makeQuery(() => []);
      throw new Error(`unexpected collection ${name}`);
    },
    collectionGroup(name) {
      return makeQuery(
        () => (groups[name] || []).map((data, index) => ({ id: `${name}-${index}`, data })),
        () => {
          calls.collectionGroup += 1;
        },
      );
    },
    async runTransaction(fn) {
      const pending = [];
      inTx = true;
      try {
        await fn({
          get: (ref) => ref.get(),
          set: (ref, data) => {
            calls.txSets += 1;
            pending.push(() => {
              state.summaries[ref.id] = data;
            });
          },
          delete: (ref) => {
            calls.txDeletes += 1;
            pending.push(() => {
              delete state.queue[ref.id];
            });
          },
        });
      } finally {
        inTx = false;
      }
      pending.forEach((apply) => apply());
    },
    batch() {
      const ops = [];
      return {
        set: (ref, data, options) => ops.push({ id: ref.id, data, options }),
        commit: async () => {
          calls.batches.push(ops);
          for (const op of ops) {
            const current = state.queue[op.id];
            if (op.options && op.options.merge) {
              const next = current ? { ...current } : {};
              for (const [k, v] of Object.entries(op.data)) {
                if (v && typeof v === "object" && "inc" in v) {
                  next[k] = (typeof next[k] === "number" ? next[k] : 0) + v.inc;
                } else if (v && typeof v === "object" && "increment" in v) {
                  next[k] = (typeof next[k] === "number" ? next[k] : 0) + v.increment;
                } else {
                  next[k] = v;
                }
              }
              state.queue[op.id] = next;
            } else {
              state.queue[op.id] = { ...op.data };
            }
          }
        },
      };
    },
  };

  return { db, state, calls };
}

function buildStatsExports(db) {
  return createUserAttendanceStatsExports({
    db,
    FieldValue: { increment: (n) => ({ inc: n }), serverTimestamp: () => "ts" },
    Timestamp: { now: () => "now-ts" },
    onDocumentWritten: jest.fn((options, handler) => ({ options, handler })),
    onSchedule: jest.fn((options, handler) => ({ options, handler })),
  });
}

const handlerQueueEvent = (generation, time, extra = {}) => ({
  time,
  params: { uid: HANDLER_UID },
  data: {
    after: {
      exists: true,
      data: () => ({ generation, ...extra }),
    },
  },
});

const handlerFixture = () => ({
  events: [
    { id: "e1", _docId: "doc-e1", status: "ended" },
    { id: "e2", _docId: "doc-e2", status: "ended" },
    { id: "e3", _docId: "doc-e3", status: "ended" },
  ],
  registrations: ["e1", "e2", "e3"].map((eventId) => ({
    userId: HANDLER_UID,
    eventId,
    status: "confirmed",
    participantType: "self",
  })),
  activityRecords: [],
  attendanceRecords: ["e1", "e2"].map((eventId) => ({
    uid: HANDLER_UID,
    eventId,
    type: "checkin",
    status: "active",
  })),
});

describe("A. rebuildUserAttendanceStatsFromQueue respects hold flag", () => {
  let warnSpy;
  beforeEach(() => {
    jest.spyOn(Date, "now").mockReturnValue(NOW);
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  test("A1. payload hold → early return, no reads", async () => {
    const { db, state, calls } = createHandlerFakeDb({
      queue: { [HANDLER_UID]: { generation: 2, accountDeletionHold: true } },
      ...handlerFixture(),
    });
    const exportsMap = buildStatsExports(db);
    await expect(
      exportsMap.rebuildUserAttendanceStatsFromQueue.handler(
        handlerQueueEvent(2, isoAgo(1000), { accountDeletionHold: true }),
      ),
    ).resolves.toBeUndefined();
    expect(calls.queueReads).toBe(0);
    expect(calls.collectionGroup).toBe(0);
    expect(state.summaries).toEqual({});
    expect(state.queue[HANDLER_UID]).toEqual({
      generation: 2,
      accountDeletionHold: true,
    });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("A2. external queue has hold → return after 1 read", async () => {
    const { db, state, calls } = createHandlerFakeDb({
      queue: { [HANDLER_UID]: { generation: 2, accountDeletionHold: true } },
      ...handlerFixture(),
    });
    const exportsMap = buildStatsExports(db);
    await exportsMap.rebuildUserAttendanceStatsFromQueue.handler(
      handlerQueueEvent(2, isoAgo(1000)),
    );
    expect(calls.queueReads).toBe(1);
    expect(calls.collectionGroup).toBe(0);
    expect(state.summaries).toEqual({});
  });

  test("A3. tx queue has hold → calculate but no write/delete", async () => {
    const { db, state, calls } = createHandlerFakeDb({
      queue: { [HANDLER_UID]: { generation: 2 } },
      queueInTx: { [HANDLER_UID]: { generation: 2, accountDeletionHold: true } },
      ...handlerFixture(),
    });
    const exportsMap = buildStatsExports(db);
    await exportsMap.rebuildUserAttendanceStatsFromQueue.handler(
      handlerQueueEvent(2, isoAgo(1000)),
    );
    expect(calls.collectionGroup).toBeGreaterThan(0);
    expect(calls.txSets).toBe(0);
    expect(calls.txDeletes).toBe(0);
    expect(state.summaries).toEqual({});
    expect(state.queue[HANDLER_UID]).toEqual({ generation: 2 });
  });

  test("A4. 5 consecutive hold triggers → no retry storm", async () => {
    const { db, state, calls } = createHandlerFakeDb({
      queue: { [HANDLER_UID]: { generation: 2, accountDeletionHold: true } },
      ...handlerFixture(),
    });
    const exportsMap = buildStatsExports(db);
    for (let g = 2; g <= 6; g += 1) {
      await expect(
        exportsMap.rebuildUserAttendanceStatsFromQueue.handler(
          handlerQueueEvent(g, isoAgo(1000), { accountDeletionHold: true }),
        ),
      ).resolves.toBeUndefined();
    }
    expect(calls.queueReads).toBe(0);
    expect(calls.collectionGroup).toBe(0);
    expect(state.summaries).toEqual({});
    expect(state.queue[HANDLER_UID]).toEqual({
      generation: 2,
      accountDeletionHold: true,
    });
  });

  test("A5. hold=false or 'true' treated as not held", async () => {
    const results = [];
    for (const holdValue of [false, "true"]) {
      const { db, state } = createHandlerFakeDb({
        queue: { [HANDLER_UID]: { generation: 2, accountDeletionHold: holdValue } },
        ...handlerFixture(),
      });
      const exportsMap = buildStatsExports(db);
      await exportsMap.rebuildUserAttendanceStatsFromQueue.handler(
        handlerQueueEvent(2, isoAgo(1000), { accountDeletionHold: holdValue }),
      );
      expect(state.queue[HANDLER_UID]).toBeUndefined();
      expect(state.summaries[HANDLER_UID]).toBeDefined();
      results.push(state.summaries[HANDLER_UID]);
    }
    expect(results[0]).toEqual(results[1]);
  });

  test("A6. enqueue on held queue preserves hold after merge", async () => {
    const { db, state, calls } = createHandlerFakeDb({
      queue: { [HANDLER_UID]: { generation: 3, accountDeletionHold: true } },
    });
    const exportsMap = buildStatsExports(db);
    const result = await exportsMap.onUserAttendanceActivityWrite.handler({
      time: isoAgo(1000),
      params: { eventId: "evtDoc123456", recordId: HANDLER_UID.replace("U", "act_") },
      data: {
        before: { exists: false },
        after: { exists: true, data: () => ({ uid: HANDLER_UID }) },
      },
    });
    expect(result).toBe(1);
    expect(calls.batches).toHaveLength(1);
    expect(calls.batches[0][0].data).not.toHaveProperty("accountDeletionHold");
    expect(state.queue[HANDLER_UID].accountDeletionHold).toBe(true);
    expect(state.queue[HANDLER_UID].generation).toBe(4);
  });
});

// ============================================================================
// B/C/D) Executor & admin-cancel fakes (adapted from
//         account-deletion-execute.test.js / account-deletion-admin-cancel.test.js)
// ============================================================================

const DELETE_SENTINEL_EXEC = Symbol("fieldDelete");
const DELETE_SENTINEL = Object.freeze({ type: "fieldDelete" });

const REQUEST_PATH = `accountDeletionRequests/${EXEC_UID}`;
const GRANTS_PATH = `userPermissionGrants/${EXEC_UID}`;
const USER_PATH = `users/${EXEC_UID}`;
const QUEUE_PATH = `userAttendanceStatsQueue/${EXEC_UID}`;
const INBOX_PATH = `users/${EXEC_UID}/inbox/acctdel_${CASE_ID}_cancelled`;
const CONFIG_PATH = "accountDeletionConfig/runtime";

function execClone(value) {
  if (value === undefined || value === null) return value;
  return JSON.parse(JSON.stringify(value));
}

class ExecFakeDocRef {
  constructor(db, pathValue) {
    this.db = db;
    this.path = pathValue;
    this.id = pathValue.slice(pathValue.lastIndexOf("/") + 1);
  }
  get() {
    this.db.beforeOperation("get", this.path);
    return Promise.resolve(this.db.snapshot(this.path));
  }
  set(data, options) {
    this.db.beforeOperation("set", this.path);
    const merge = !!(options && options.merge);
    const current = this.db.store.get(this.path);
    const base = merge && current !== undefined ? execClone(current) : {};
    for (const [key, value] of Object.entries(data || {})) {
      if (value === DELETE_SENTINEL_EXEC) delete base[key];
      else base[key] = value;
    }
    this.db.store.set(this.path, base);
    return Promise.resolve();
  }
  update(data) {
    this.db.beforeOperation("update", this.path);
    this.db.applyUpdate(this.path, data);
    return Promise.resolve();
  }
  delete() {
    this.db.beforeOperation("delete", this.path);
    this.db.store.delete(this.path);
    return Promise.resolve();
  }
}

class ExecFakeFirestore {
  constructor() {
    this.store = new Map();
    this.failures = {
      get: new Map(),
      update: new Map(),
      delete: new Map(),
      set: new Map(),
    };
    this.onTransactionCommit = null;
    this.transactionCount = 0;
  }
  setDoc(pathValue, data) {
    this.store.set(pathValue, execClone(data));
  }
  getDoc(pathValue) {
    const data = this.store.get(pathValue);
    return data === undefined ? undefined : execClone(data);
  }
  removeDoc(pathValue) {
    this.store.delete(pathValue);
  }
  injectError(operation, pathValue, error) {
    this.failures[operation].set(pathValue, error);
  }
  beforeOperation(operation, pathValue) {
    const failure = this.failures[operation].get(pathValue);
    if (failure !== undefined) throw failure;
  }
  snapshot(pathValue) {
    const exists = this.store.has(pathValue);
    const data = exists ? execClone(this.store.get(pathValue)) : undefined;
    return { exists, data: () => data };
  }
  applyUpdate(pathValue, data) {
    const current = this.store.get(pathValue) || {};
    const next = execClone(current);
    for (const [key, value] of Object.entries(data)) {
      if (value === DELETE_SENTINEL_EXEC) delete next[key];
      else next[key] = value;
    }
    this.store.set(pathValue, next);
  }
  collection(name) {
    const db = this;
    return {
      doc(id) {
        return new ExecFakeDocRef(db, `${name}/${id}`);
      },
    };
  }
  async runTransaction(fn) {
    const pending = [];
    const tx = {
      get: async (ref) => {
        this.beforeOperation("get", ref.path);
        return this.snapshot(ref.path);
      },
      update: (ref, data) => {
        this.beforeOperation("update", ref.path);
        pending.push({ path: ref.path, data });
      },
    };
    const result = await fn(tx);
    for (const op of pending) {
      this.applyUpdate(op.path, op.data);
    }
    this.transactionCount += 1;
    if (typeof this.onTransactionCommit === "function") {
      this.onTransactionCommit(this.transactionCount);
    }
    return result;
  }
}

function makeExecRecord(overrides = {}) {
  return {
    state: "executing",
    requestedAt: NOW_MS - 10 * 24 * 60 * 60 * 1000,
    summaryHash: "a".repeat(64),
    summaryIssuedAt: NOW_MS - 60 * 60 * 1000,
    executionStartedAt: NOW_MS - 5 * 60 * 1000,
    manualFrom: null,
    withdrawnBy: null,
    completedAt: null,
    caseId: CASE_ID,
    ...overrides,
  };
}

function setupExecRequest(db, overrides = {}) {
  db.setDoc(REQUEST_PATH, { ...makeExecRecord(), ...overrides });
  db.setDoc(GRANTS_PATH, { role: "admin" });
  db.setDoc(USER_PATH, { displayName: "Alice" });
}

function makeExecEnv() {
  const db = new ExecFakeFirestore();
  const authAdmin = {
    getUser: jest.fn(async () => ({ disabled: false, customClaims: { role: "coach" } })),
    updateUser: jest.fn(async () => {}),
    setCustomUserClaims: jest.fn(async () => {}),
    revokeRefreshTokens: jest.fn(async () => {}),
  };
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const executeOne = createAccountDeletionExecutor({
    db,
    authAdmin,
    FieldValue: { delete: () => DELETE_SENTINEL_EXEC },
    logger,
    now: () => NOW_MS,
  });
  const ref = db.collection("accountDeletionRequests").doc(EXEC_UID);
  return { db, authAdmin, logger, executeOne, ref };
}

describe("B. executor step 1 sets hold flag", () => {
  test("B7. hold merged onto existing queue file (three keys present)", async () => {
    const { db, executeOne, ref } = makeExecEnv();
    setupExecRequest(db);
    db.setDoc(QUEUE_PATH, { generation: 3, lastReason: "x" });

    const result = await executeOne(ref);
    expect(result).toBe(EXEC_OUTCOMES.LOCKOUT_DONE);
    expect(db.getDoc(QUEUE_PATH)).toEqual({
      generation: 3,
      lastReason: "x",
      accountDeletionHold: true,
    });
  });

  test("B8. hold write failure → manual_review with manualFrom executing", async () => {
    const { db, executeOne, ref } = makeExecEnv();
    setupExecRequest(db);
    const error = Object.assign(new Error("queue down"), { code: "unavailable" });
    db.injectError("set", QUEUE_PATH, error);

    const result = await executeOne(ref);
    expect(result).toBe(EXEC_OUTCOMES.FAILED);
    const data = db.getDoc(REQUEST_PATH);
    expect(data.state).toBe("manual_review");
    expect(data.manualFrom).toBe("executing");
  });

  test("B9. rerun after cursor reset & expired lease is idempotent", async () => {
    const { db, executeOne, ref } = makeExecEnv();
    setupExecRequest(db);

    const first = await executeOne(ref);
    expect(first).toBe(EXEC_OUTCOMES.LOCKOUT_DONE);
    expect(db.getDoc(QUEUE_PATH)).toEqual({ accountDeletionHold: true });

    const current = db.getDoc(REQUEST_PATH);
    const reset = { ...current, execCursor: EXEC_CURSORS.STEP1_LOCKOUT };
    delete reset.leaseUntil;
    db.setDoc(REQUEST_PATH, reset);

    const second = await executeOne(ref);
    expect(second).toBe(EXEC_OUTCOMES.LOCKOUT_DONE);
    expect(db.getDoc(QUEUE_PATH)).toEqual({ accountDeletionHold: true });
  });
});

describe("C. buildStatsCleanupBatch", () => {
  test("C10. order and shape; invalid uid throws", () => {
    expect(buildStatsCleanupBatch("uabc")).toEqual([
      { op: "delete", path: "userAttendanceStats/uabc" },
      { op: "delete", path: "userAttendanceStatsQueue/uabc" },
    ]);
    expect(() => buildStatsCleanupBatch(123)).toThrow(TypeError);
    expect(() => buildStatsCleanupBatch("")).toThrow(TypeError);
    expect(() => buildStatsCleanupBatch("a/b")).toThrow(TypeError);
  });
});

// ------- Admin cancel fake -------

const FieldValueAdmin = {
  delete: () => DELETE_SENTINEL,
  serverTimestamp: () => SERVER_TS,
  increment: (n) => ({ increment: n }),
};

class AdminFakeHttpsError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "HttpsError";
    this.code = code;
  }
}

class AdminFakeDocRef {
  constructor(db, pathValue) {
    this.db = db;
    this.path = pathValue;
    this.id = pathValue.slice(pathValue.lastIndexOf("/") + 1);
  }
  get() {
    return Promise.resolve(this.db.snapshot(this.path));
  }
  set(data, options) {
    const error = this.db.setFailures.get(this.path);
    if (error) return Promise.reject(error);
    const merge = !!(options && options.merge);
    const current = this.db.store.get(this.path);
    const next = merge && current !== undefined ? structuredClone(current) : {};
    for (const [key, value] of Object.entries(data || {})) {
      if (value === DELETE_SENTINEL) delete next[key];
      else if (value && typeof value === "object" && "increment" in value) {
        const prev = typeof next[key] === "number" ? next[key] : 0;
        next[key] = prev + value.increment;
      } else {
        next[key] = structuredClone(value);
      }
    }
    this.db.setByPath(this.path, next);
    return Promise.resolve();
  }
  create(data) {
    if (this.db.store.has(this.path)) {
      const error = new Error("document already exists");
      error.code = 6;
      throw error;
    }
    this.db.setByPath(this.path, data);
    return Promise.resolve();
  }
  update(data) {
    this.db.applyUpdate(this.path, data);
    return Promise.resolve();
  }
  delete() {
    this.db.deleteByPath(this.path);
    return Promise.resolve();
  }
  collection(subName) {
    return this.db.collection(`${this.path}/${subName}`);
  }
}

class AdminFakeQuery {
  constructor(db, collectionName) {
    this.db = db;
    this.collectionName = collectionName;
    this.filters = [];
    this.limitValue = null;
  }
  where(field, op, value) {
    const next = new AdminFakeQuery(this.db, this.collectionName);
    next.filters = this.filters.concat([{ field, op, value }]);
    next.limitValue = this.limitValue;
    return next;
  }
  limit(value) {
    const next = new AdminFakeQuery(this.db, this.collectionName);
    next.filters = this.filters;
    next.limitValue = value;
    return next;
  }
  async get() {
    const prefix = `${this.collectionName}/`;
    const docs = [];
    for (const [pathValue, rawData] of this.db.store.entries()) {
      if (!pathValue.startsWith(prefix)) continue;
      const rest = pathValue.slice(prefix.length);
      if (rest.includes("/")) continue;
      let matched = true;
      for (const filter of this.filters) {
        if (filter.op === "==" && rawData[filter.field] !== filter.value) {
          matched = false;
          break;
        }
      }
      if (!matched) continue;
      const ref = new AdminFakeDocRef(this.db, pathValue);
      const data = structuredClone(rawData);
      docs.push({ id: rest, ref, data: () => structuredClone(data) });
    }
    const limited = this.limitValue === null ? docs : docs.slice(0, this.limitValue);
    return { docs: limited };
  }
}

class AdminFakeFirestore {
  constructor() {
    this.store = new Map();
    this.versions = new Map();
    this.setFailures = new Map();
  }
  injectSetError(pathValue, error) {
    this.setFailures.set(pathValue, error);
  }
  bump(pathValue) {
    this.versions.set(pathValue, (this.versions.get(pathValue) || 0) + 1);
  }
  setByPath(pathValue, data) {
    this.store.set(pathValue, structuredClone(data));
    this.bump(pathValue);
  }
  deleteByPath(pathValue) {
    if (!this.store.has(pathValue)) return;
    this.store.delete(pathValue);
    this.bump(pathValue);
  }
  applyUpdate(pathValue, data) {
    if (!this.store.has(pathValue)) {
      const error = new Error("document not found");
      error.code = "not-found";
      throw error;
    }
    const current = this.store.get(pathValue);
    const next = structuredClone(current);
    for (const [key, value] of Object.entries(data)) {
      if (value === DELETE_SENTINEL) delete next[key];
      else next[key] = structuredClone(value);
    }
    this.store.set(pathValue, next);
    this.bump(pathValue);
  }
  snapshot(pathValue) {
    const exists = this.store.has(pathValue);
    const data = exists ? structuredClone(this.store.get(pathValue)) : undefined;
    return {
      exists,
      data: () => (data === undefined ? undefined : structuredClone(data)),
    };
  }
  collection(name) {
    const db = this;
    return {
      doc(id) {
        return new AdminFakeDocRef(db, `${name}/${id}`);
      },
      where(field, op, value) {
        return new AdminFakeQuery(db, name).where(field, op, value);
      },
      limit(value) {
        return new AdminFakeQuery(db, name).limit(value);
      },
    };
  }
  batch() {
    const ops = [];
    return {
      set: (ref, data, options) => {
        ops.push({ ref, data, options });
      },
      commit: async () => {
        for (const op of ops) {
          await op.ref.set(op.data, op.options);
        }
      },
    };
  }
  async runTransaction(fn) {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const readVersions = new Map();
      const writes = [];
      const tx = {
        get: async (ref) => {
          await new Promise((resolve) => setImmediate(resolve));
          readVersions.set(ref.path, this.versions.get(ref.path) || 0);
          return this.snapshot(ref.path);
        },
        update: (ref, data) => {
          writes.push({ type: "update", path: ref.path, data });
        },
        set: (ref, data) => {
          writes.push({ type: "set", path: ref.path, data });
        },
      };
      const result = await fn(tx);
      let conflict = false;
      for (const [pathValue, version] of readVersions.entries()) {
        if ((this.versions.get(pathValue) || 0) !== version) {
          conflict = true;
          break;
        }
      }
      if (conflict) {
        await new Promise((resolve) => setImmediate(resolve));
        continue;
      }
      for (const write of writes) {
        if (write.type === "update") this.applyUpdate(write.path, write.data);
        else this.setByPath(write.path, write.data);
      }
      return result;
    }
    const error = new Error("transaction retries exhausted");
    error.code = "aborted";
    throw error;
  }
}

class AdminFakeAuth {
  constructor() {
    this.users = new Map();
    this.getUser = jest.fn(async (uid) => {
      const user = this.users.get(uid);
      if (!user) throw { code: "auth/user-not-found" };
      return {
        disabled: user.disabled,
        customClaims: user.customClaims === null ? null : structuredClone(user.customClaims),
      };
    });
    this.updateUser = jest.fn(async (uid, updates) => {
      const user = this.users.get(uid);
      if (!user) throw { code: "auth/user-not-found" };
      if (Object.prototype.hasOwnProperty.call(updates, "disabled")) {
        user.disabled = updates.disabled;
      }
    });
    this.setCustomUserClaims = jest.fn(async (uid, claims) => {
      const user = this.users.get(uid);
      if (!user) throw { code: "auth/user-not-found" };
      user.customClaims = claims === null ? null : structuredClone(claims);
    });
    this.revokeRefreshTokens = jest.fn(async (uid) => {
      if (!this.users.has(uid)) throw { code: "auth/user-not-found" };
    });
  }
  setUser(uid, data) {
    this.users.set(uid, {
      disabled: data.disabled === true,
      customClaims:
        data.customClaims === undefined || data.customClaims === null
          ? null
          : structuredClone(data.customClaims),
    });
  }
}

function makeAdminRecord(overrides = {}) {
  return {
    state: "executing",
    requestedAt: NOW_MS - 10 * 24 * 60 * 60 * 1000,
    summaryHash: "a".repeat(64),
    summaryIssuedAt: NOW_MS - 60 * 60 * 1000,
    executionStartedAt: NOW_MS - 5 * 60 * 1000,
    manualFrom: null,
    withdrawnBy: null,
    completedAt: null,
    caseId: CASE_ID,
    seedCommitment: "b".repeat(64),
    execCursor: "step1_lockout",
    submitStamps: [NOW_MS - 24 * 60 * 60 * 1000],
    ...overrides,
  };
}

function makeAdminEnv(options = {}) {
  const db = new AdminFakeFirestore();
  const auth = new AdminFakeAuth();
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const clock = { now: options.now === undefined ? NOW_MS : options.now };
  const writeAudit = jest.fn(async () => {});

  db.setByPath(CONFIG_PATH, { enabled: true });
  if (options.request !== undefined) db.setByPath(REQUEST_PATH, options.request);
  if (options.user !== undefined) db.setByPath(USER_PATH, options.user);
  if (options.hasGrants === true) db.setByPath(GRANTS_PATH, options.grants);
  if (options.authUser !== undefined) auth.setUser(EXEC_UID, options.authUser);

  const executor = createAccountDeletionExecutor({
    db,
    authAdmin: auth,
    FieldValue: FieldValueAdmin,
    logger,
    now: () => clock.now,
  });

  const handler = createAccountDeletionAdminHandler({
    db,
    FieldPath: { documentId: () => "__name__" },
    HttpsError: AdminFakeHttpsError,
    logger,
    getStorage: () => ({}),
    getAuth: () => auth,
    getCallerRole: async (req) => req.auth.token.role,
    getUserRole: async () => "user",
    getFirestore: () => { throw new Error("cancel 不應讀賽事庫"); },
    FieldValue: FieldValueAdmin,
    writeAudit,
    now: () => clock.now,
    loadTable: () => loadLocationTable(),
  });

  return { db, auth, logger, clock, writeAudit, executor, handler };
}

function callAdminCancel(handler, role = "super_admin", extra = { reasonCode: "other" }) {
  return handler({
    auth: { uid: CALLER_UID, token: { role } },
    data: { action: "cancel", caseId: CASE_ID, ...extra },
  });
}

describe("D. admin cancel releases hold", () => {
  test("D11. cancel after step 1 → hold removed, generation=1, lastReason=reason", async () => {
    const request = makeAdminRecord({ execCursor: "step1_lockout" });
    const env = makeAdminEnv({
      request,
      authUser: { disabled: false, customClaims: { role: "coach" } },
      hasGrants: true,
      grants: { permissions: ["event.create"], enabled: true },
      user: { displayName: "Alice" },
    });
    const ref = env.db.collection("accountDeletionRequests").doc(EXEC_UID);
    const execResult = await env.executor(ref);
    expect(execResult).toBe(EXEC_OUTCOMES.LOCKOUT_DONE);
    expect(env.db.snapshot(QUEUE_PATH).data()).toEqual({ accountDeletionHold: true });

    env.clock.now += 60 * 1000;
    const result = await callAdminCancel(env.handler);
    expect(result.cancelled).toBe(true);

    const queueData = env.db.snapshot(QUEUE_PATH).data();
    expect(queueData).not.toHaveProperty("accountDeletionHold");
    expect(queueData.generation).toBe(1);
    expect(queueData.lastReason).toBe("account_deletion_cancelled");
  });

  test("D12. cooling_off cancel does not create queue file", async () => {
    // Opus 審：冷靜期紀錄不得帶摘要與執行時間欄位，否則 validateRecord 會拒絕
    const request = makeAdminRecord({
      state: "cooling_off",
      summaryHash: null,
      summaryIssuedAt: null,
      executionStartedAt: null,
    });
    delete request.execCursor;
    const env = makeAdminEnv({
      request,
      authUser: { disabled: false, customClaims: null },
      hasGrants: false,
      user: { displayName: "Alice" },
    });
    // 卡 F（§3.1765）：執行前取消必帶原因代碼
    const result = await callAdminCancel(env.handler, "super_admin", { reasonCode: "other" });
    expect(result.cancelled).toBe(true);
    expect(env.db.store.has(QUEUE_PATH)).toBe(false);
  });

  test("D13. queue set failure → cancel still succeeds, error logged, no UID leak", async () => {
    const request = makeAdminRecord({ execCursor: "step1_lockout" });
    const env = makeAdminEnv({
      request,
      authUser: { disabled: false, customClaims: { role: "coach" } },
      hasGrants: true,
      grants: { permissions: ["event.create"], enabled: true },
      user: { displayName: "Alice" },
    });
    const ref = env.db.collection("accountDeletionRequests").doc(EXEC_UID);
    await env.executor(ref);

    const error = Object.assign(new Error("write down"), { code: "unavailable" });
    env.db.injectSetError(QUEUE_PATH, error);

    env.clock.now += 60 * 1000;
    const result = await callAdminCancel(env.handler);
    expect(result.cancelled).toBe(true);

    const failedCall = env.logger.error.mock.calls.find(
      ([msg]) => msg === "[accountDeletionAdmin] cancel stats hold release failed",
    );
    expect(failedCall).toBeDefined();
    expect(JSON.stringify(failedCall[1])).not.toContain(EXEC_UID);
  });
});

// ============================================================================
// E) Baseline
// ============================================================================

describe("E. baseline fixture", () => {
  let warnSpy;
  beforeEach(() => {
    jest.spyOn(Date, "now").mockReturnValue(NOW);
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  test("E14. baseline current_generation.summaries entry matches case 5 output", async () => {
    const baseline = require("./fixtures/user-attendance-stats-queue-baseline.json");
    const { db, state } = createHandlerFakeDb({
      queue: { [HANDLER_UID]: { generation: 2, accountDeletionHold: false } },
      ...handlerFixture(),
    });
    const exportsMap = buildStatsExports(db);
    await exportsMap.rebuildUserAttendanceStatsFromQueue.handler(
      handlerQueueEvent(2, isoAgo(1000), { accountDeletionHold: false }),
    );
    const written = state.summaries[HANDLER_UID];
    expect(written).toBeDefined();

    const summaries = baseline.current_generation.summaries;
    const entries = Array.isArray(summaries) ? summaries : Object.values(summaries);
    expect(entries).toHaveLength(1);
    expect(written).toEqual(entries[0]);
  });
});
