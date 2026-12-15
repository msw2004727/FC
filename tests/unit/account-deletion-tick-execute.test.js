"use strict";

const {
  TICK_STATES,
  createAccountDeletionTickHandler,
} = require("../../functions/account-deletion-tick");

const NOW = Date.UTC(2026, 11, 20, 2, 0, 0);
const UID_EXEC = "U_TEST_exec001";
const UID_EXEC2 = "U_TEST_exec002";
const UID_COOL = "U_TEST_cool001";
const UID_MANUAL = "U_TEST_manual001";
const CASE_ID = "DR-1210-ABCD";

function clone(value) {
  if (value === undefined || value === null) return value;
  return JSON.parse(JSON.stringify(value));
}

class FakeTickRef {
  constructor(db, pathValue) {
    this.db = db;
    this.path = pathValue;
    this.id = pathValue.slice(pathValue.lastIndexOf("/") + 1);
  }
}

class FakeTickDb {
  constructor() {
    this.store = new Map();
    this.enabled = true;
    this.lastQuery = null;
    this.lastLimit = null;
    this.transactionCount = 0;
  }

  setConfigEnabled(enabled) {
    this.enabled = enabled;
  }

  setDoc(collection, id, data) {
    this.store.set(`${collection}/${id}`, clone(data));
  }

  getDoc(collection, id) {
    const data = this.store.get(`${collection}/${id}`);
    return data === undefined ? undefined : clone(data);
  }

  collection(name) {
    const db = this;

    if (name === "accountDeletionConfig") {
      return {
        doc(id) {
          return {
            async get() {
              if (id !== "runtime") return { exists: false, data: () => undefined };
              return { exists: true, data: () => ({ enabled: db.enabled }) };
            },
          };
        },
      };
    }

    if (name === "accountDeletionRequests") {
      const query = {
        states: null,
        limitValue: null,
        where(field, op, value) {
          if (field === "state" && op === "in") {
            const states = Array.isArray(value) ? [...value] : [];
            db.lastQuery = { field, op, value: states };
            query.states = states;
          }
          // §3.1805：executing 改單獨以 == 查詢
          if (field === "state" && op === "==") {
            db.equalityQuery = { field, op, value };
            // A2 甲案（§3.1903）：各狀態分開以 == 查詢，記下每一次
            db.equalityQueries = [...(db.equalityQueries || []), value];
            query.states = [value];
          }
          return query;
        },
        limit(value) {
          query.limitValue = value;
          db.lastLimit = value;
          return query;
        },
        async get() {
          const docs = [];
          for (const [pathValue, data] of db.store.entries()) {
            if (!pathValue.startsWith("accountDeletionRequests/")) continue;
            const id = pathValue.slice("accountDeletionRequests/".length);
            if (query.states !== null && !query.states.includes(data.state)) continue;
            docs.push({
              id,
              ref: new FakeTickRef(db, pathValue),
              data: () => clone(data),
            });
          }
          if (query.limitValue !== null) docs.splice(query.limitValue);
          return { docs };
        },
      };
      return query;
    }

    return {
      doc(id) {
        return new FakeTickRef(db, `${name}/${id}`);
      },
    };
  }

  async runTransaction(fn) {
    const pending = [];
    const tx = {
      get: async (ref) => {
        const exists = this.store.has(ref.path);
        const data = exists ? clone(this.store.get(ref.path)) : undefined;
        return {
          exists,
          data: () => data,
        };
      },
      update: (ref, updates) => {
        pending.push({ path: ref.path, updates });
      },
    };
    const result = await fn(tx);
    for (const op of pending) {
      const current = this.store.get(op.path) || {};
      this.store.set(op.path, { ...clone(current), ...clone(op.updates) });
    }
    this.transactionCount += 1;
    return result;
  }
}

function makeRecord(state, overrides = {}) {
  const hasExecution = state === "executing" || state === "manual_review";
  return {
    state,
    requestedAt: NOW - 10 * 24 * 60 * 60 * 1000,
    summaryHash: hasExecution ? "a".repeat(64) : null,
    summaryIssuedAt: hasExecution ? NOW - 60 * 60 * 1000 : null,
    executionStartedAt: hasExecution ? NOW - 5 * 60 * 1000 : null,
    manualFrom: state === "manual_review" ? "executing" : null,
    withdrawnBy: null,
    completedAt: null,
    ...overrides,
  };
}

function baseDeps(db) {
  return {
    db,
    FieldPath: { documentId: () => "id" },
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    now: () => NOW,
    loadTable: () => ({ entries: [] }),
    collectSnapshot: jest.fn(async () => ({ counts: {} })),
  };
}

describe("account-deletion-tick executing", () => {
  test("查詢條件包含 executing", async () => {
    const db = new FakeTickDb();
    const handler = createAccountDeletionTickHandler({
      ...baseDeps(db),
      executeOne: jest.fn(async () => "lockout_done"),
    });

    await handler();

    expect(TICK_STATES).toEqual([
      "cooling_off",
      "pending_duties",
      "awaiting_confirmation",
      "executing",
    ]);
    // A2 甲案（§3.1903）：各狀態分開查，執行中第一個；不再用 in 查詢
    expect(db.equalityQueries).toEqual([
      "executing",
      "cooling_off",
      "pending_duties",
      "awaiting_confirmation",
      "manual_review",
    ]);
    expect(db.lastQuery).toBeNull();
  });

  test("executing 紀錄呼叫 executeOne 並跳過原本 tick 邏輯", async () => {
    const db = new FakeTickDb();
    db.setDoc("accountDeletionRequests", UID_EXEC, {
      ...makeRecord("executing"),
      caseId: CASE_ID,
    });
    const executeOne = jest.fn(async () => "lockout_done");
    const collectSnapshot = jest.fn(async () => ({ counts: {} }));
    const handler = createAccountDeletionTickHandler({
      ...baseDeps(db),
      executeOne,
      collectSnapshot,
    });

    const summary = await handler();

    expect(executeOne).toHaveBeenCalledTimes(1);
    const ref = executeOne.mock.calls[0][0];
    expect(ref.id).toBe(UID_EXEC);
    expect(collectSnapshot).not.toHaveBeenCalled();
    expect(summary.execution).toEqual({ lockout_done: 1 });
    expect(summary.advanced).toBe(0);
    expect(summary.unchanged).toBe(0);
    expect(summary.outcomes).toEqual({});
    expect(db.transactionCount).toBe(0);
  });

  test("execution 計數正確", async () => {
    const db = new FakeTickDb();
    db.setDoc("accountDeletionRequests", UID_EXEC, {
      ...makeRecord("executing"),
      caseId: CASE_ID,
    });
    db.setDoc("accountDeletionRequests", UID_EXEC2, {
      ...makeRecord("executing"),
      caseId: CASE_ID,
    });
    const executeOne = jest.fn(async (ref) => (ref.id === UID_EXEC ? "lockout_done" : "waiting"));
    const handler = createAccountDeletionTickHandler({
      ...baseDeps(db),
      executeOne,
    });

    const summary = await handler();

    expect(summary.execution).toEqual({
      lockout_done: 1,
      waiting: 1,
    });
    expect(summary.scanned).toBe(2);
  });

  test("executeOne 丟錯計 failed 且其他申請照常推進", async () => {
    const db = new FakeTickDb();
    db.setDoc("accountDeletionRequests", UID_EXEC, {
      ...makeRecord("executing"),
      caseId: CASE_ID,
    });
    db.setDoc("accountDeletionRequests", UID_COOL, {
      ...makeRecord("cooling_off"),
      caseId: CASE_ID,
    });
    const executeOne = jest.fn(async () => {
      throw new Error("execute down");
    });
    const collectSnapshot = jest.fn(async () => ({ counts: {} }));
    const handler = createAccountDeletionTickHandler({
      ...baseDeps(db),
      executeOne,
      collectSnapshot,
    });

    const summary = await handler();

    expect(summary.execution.failed).toBe(1);
    expect(summary.advanced).toBe(1);
    const cooled = db.getDoc("accountDeletionRequests", UID_COOL);
    expect(cooled.state).toBe("awaiting_confirmation");
  });

  test("開關關閉時不呼叫 executeOne", async () => {
    const db = new FakeTickDb();
    db.setConfigEnabled(false);
    const executeOne = jest.fn(async () => "lockout_done");
    const handler = createAccountDeletionTickHandler({
      ...baseDeps(db),
      executeOne,
    });

    const summary = await handler();

    expect(summary).toEqual({ skipped: "disabled", restore: {} });
    expect(executeOne).not.toHaveBeenCalled();
  });

  test("缺 executeOne 且缺 authAdmin 時丟 TypeError", () => {
    const db = new FakeTickDb();
    const deps = baseDeps(db);

    expect(() => createAccountDeletionTickHandler(deps)).toThrow(TypeError);
  });

  test("只給 authAdmin 與 FieldValue 時不丟錯", () => {
    const db = new FakeTickDb();
    const deps = {
      ...baseDeps(db),
      authAdmin: {},
      FieldValue: { delete: jest.fn() },
    };

    expect(() => createAccountDeletionTickHandler(deps)).not.toThrow();
  });

  // W7-10（顧問 §3.1804）：manual_review 改為只為提醒而查，仍不交執行器、不走 transition（取代「不在查詢狀態內」）
  test("manual_review（manualFrom executing）只為提醒而查，不交執行器", async () => {
    const db = new FakeTickDb();
    db.setDoc("accountDeletionRequests", UID_MANUAL, {
      ...makeRecord("manual_review"),
      caseId: CASE_ID,
    });
    const executeOne = jest.fn(async () => "lockout_done");
    const handler = createAccountDeletionTickHandler({
      ...baseDeps(db),
      executeOne,
    });

    const summary = await handler();

    expect(db.equalityQueries).toContain("manual_review");
    expect(summary.scanned).toBe(1);
    expect(summary.manual).toBe(1);
    expect(summary.advanced).toBe(0);
    expect(executeOne).not.toHaveBeenCalled();
  });
});
