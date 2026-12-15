"use strict";

const fs = require("fs");
const path = require("path");

const {
  EXEC_CURSORS,
  TOKEN_DRAIN_MS,
  EXEC_OUTCOMES,
  createAccountDeletionExecutor,
} = require("../../functions/account-deletion-execute");

const UID = "U_TEST_alice001";
const NOW = Date.UTC(2026, 11, 20, 2, 0, 0);
const CASE_ID = "DR-1210-ABCD";
const REQUEST_PATH = `accountDeletionRequests/${UID}`;
const GRANTS_PATH = `userPermissionGrants/${UID}`;
const USER_PATH = `users/${UID}`;
const QUEUE_PATH = `userAttendanceStatsQueue/${UID}`;
const DELETE_SENTINEL = Symbol("fieldDelete");

const RECORD_KEYS = [
  "state",
  "requestedAt",
  "summaryHash",
  "summaryIssuedAt",
  "executionStartedAt",
  "manualFrom",
  "withdrawnBy",
  "completedAt",
];

function clone(value) {
  if (value === undefined || value === null) return value;
  return JSON.parse(JSON.stringify(value));
}

class FakeDocRef {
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
    const base = merge && current !== undefined ? clone(current) : {};
    for (const [key, value] of Object.entries(data || {})) {
      if (value === DELETE_SENTINEL) delete base[key];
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

class FakeFirestore {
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
    this.store.set(pathValue, clone(data));
  }

  getDoc(pathValue) {
    const data = this.store.get(pathValue);
    return data === undefined ? undefined : clone(data);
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
    const data = exists ? clone(this.store.get(pathValue)) : undefined;
    return {
      exists,
      data: () => data,
    };
  }

  applyUpdate(pathValue, data) {
    const current = this.store.get(pathValue) || {};
    const next = clone(current);
    for (const [key, value] of Object.entries(data)) {
      if (value === DELETE_SENTINEL) delete next[key];
      else next[key] = value;
    }
    this.store.set(pathValue, next);
  }

  collection(name) {
    const db = this;
    return {
      doc(id) {
        return new FakeDocRef(db, `${name}/${id}`);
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

function makeExecutingRecord(overrides = {}) {
  return {
    state: "executing",
    requestedAt: NOW - 10 * 24 * 60 * 60 * 1000,
    summaryHash: "a".repeat(64),
    summaryIssuedAt: NOW - 60 * 60 * 1000,
    executionStartedAt: NOW - 5 * 60 * 1000,
    manualFrom: null,
    withdrawnBy: null,
    completedAt: null,
    ...overrides,
  };
}

function setupRequest(db, overrides = {}) {
  db.setDoc(REQUEST_PATH, { ...makeExecutingRecord(), caseId: CASE_ID, ...overrides });
  db.setDoc(GRANTS_PATH, { role: "admin" });
  db.setDoc(USER_PATH, { displayName: "Alice" });
}

function makeEnv() {
  const db = new FakeFirestore();
  const authAdmin = {
    getUser: jest.fn(async () => ({ disabled: false, customClaims: { role: "coach" } })),
    updateUser: jest.fn(async () => {}),
    setCustomUserClaims: jest.fn(async () => {}),
    revokeRefreshTokens: jest.fn(async () => {}),
  };
  const logger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
  const executeOne = createAccountDeletionExecutor({
    db,
    authAdmin,
    FieldValue: { delete: () => DELETE_SENTINEL },
    logger,
    now: () => NOW,
  });
  const ref = db.collection("accountDeletionRequests").doc(UID);
  return { db, authAdmin, logger, executeOne, ref };
}

describe("account-deletion-execute", () => {
  test("第一次執行完成登入鎖定與游標推進", async () => {
    const { db, authAdmin, logger, executeOne, ref } = makeEnv();
    const initial = makeExecutingRecord();
    db.setDoc(REQUEST_PATH, { ...initial, caseId: CASE_ID });
    db.setDoc(GRANTS_PATH, { role: "admin" });
    db.setDoc(USER_PATH, { displayName: "Alice" });

    const result = await executeOne(ref);

    expect(result).toBe(EXEC_OUTCOMES.LOCKOUT_DONE);
    expect(authAdmin.updateUser).toHaveBeenCalledWith(UID, { disabled: true });
    expect(authAdmin.setCustomUserClaims).toHaveBeenCalledWith(UID, null);
    expect(authAdmin.revokeRefreshTokens).toHaveBeenCalledWith(UID);
    expect(authAdmin.updateUser.mock.invocationCallOrder[0])
      .toBeLessThan(authAdmin.setCustomUserClaims.mock.invocationCallOrder[0]);
    expect(authAdmin.setCustomUserClaims.mock.invocationCallOrder[0])
      .toBeLessThan(authAdmin.revokeRefreshTokens.mock.invocationCallOrder[0]);

    expect(db.getDoc(GRANTS_PATH)).toBeUndefined();
    expect(db.getDoc(USER_PATH)).toMatchObject({ accountDeletionExecuting: true });
    expect(db.getDoc(QUEUE_PATH)).toEqual({ accountDeletionHold: true });

    const data = db.getDoc(REQUEST_PATH);
    expect(data.execCursor).toBe(EXEC_CURSORS.STEP2_WAIT);
    expect(data.lockoutDoneAt).toBe(NOW);
    expect(data.pitrAnchorAt).toBe(NOW);
    expect(data.lockoutRestore).toEqual({
      version: 1,
      capturedAt: NOW,
      authExists: true,
      disabled: false,
      customClaims: { role: "coach" },
      grantsExists: true,
      grantsData: { role: "admin" },
    });
    expect(Object.prototype.hasOwnProperty.call(data, "leaseUntil")).toBe(false);
    for (const key of RECORD_KEYS) {
      expect(data[key]).toBe(initial[key]);
    }
    expect(logger.info).toHaveBeenCalledWith("[accountDeletionExecute] lockout done", { caseId: CASE_ID });
  });

  test("已有 lockoutRestore 時重跑不覆寫", async () => {
    const { db, executeOne, ref } = makeEnv();
    const existing = {
      version: 1,
      capturedAt: NOW - 1000,
      authExists: true,
      disabled: true,
      customClaims: null,
      grantsExists: false,
      grantsData: null,
    };
    setupRequest(db, { lockoutRestore: existing });

    const result = await executeOne(ref);

    expect(result).toBe(EXEC_OUTCOMES.LOCKOUT_DONE);
    expect(db.getDoc(REQUEST_PATH).lockoutRestore).toEqual(existing);
  });

  test("getUser 非 user-not-found 失敗時轉 manual_review 且不呼叫 updateUser", async () => {
    const { db, authAdmin, executeOne, ref } = makeEnv();
    setupRequest(db);
    authAdmin.getUser.mockRejectedValueOnce({ code: "auth/internal-error" });

    const result = await executeOne(ref);

    expect(result).toBe(EXEC_OUTCOMES.FAILED);
    expect(authAdmin.updateUser).not.toHaveBeenCalled();
    const data = db.getDoc(REQUEST_PATH);
    expect(data.state).toBe("manual_review");
    expect(data.manualFrom).toBe("executing");
  });

  test("step2_wait 且租約未到期時回 leased 且文件不變", async () => {
    const { db, executeOne, ref } = makeEnv();
    setupRequest(db, {
      execCursor: EXEC_CURSORS.STEP2_WAIT,
      lockoutDoneAt: NOW - TOKEN_DRAIN_MS,
      leaseUntil: NOW + 1,
    });
    const before = db.getDoc(REQUEST_PATH);

    const result = await executeOne(ref);

    expect(result).toBe(EXEC_OUTCOMES.LEASED);
    expect(db.getDoc(REQUEST_PATH)).toEqual(before);
  });

  test("已有合法 pitrAnchorAt 時不覆寫", async () => {
    const { db, executeOne, ref } = makeEnv();
    const older = NOW - 5000;
    setupRequest(db, { pitrAnchorAt: older });

    const result = await executeOne(ref);

    expect(result).toBe(EXEC_OUTCOMES.LOCKOUT_DONE);
    expect(db.getDoc(REQUEST_PATH).pitrAnchorAt).toBe(older);
  });

  test("users 文件不存在時不建立，仍完成鎖定", async () => {
    const { db, executeOne, ref } = makeEnv();
    setupRequest(db);
    db.removeDoc(USER_PATH);

    const result = await executeOne(ref);

    expect(result).toBe(EXEC_OUTCOMES.LOCKOUT_DONE);
    expect(db.getDoc(USER_PATH)).toBeUndefined();
  });

  test("updateUser 回使用者不存在時跳過其餘 Auth 步驟，仍完成鎖定", async () => {
    const { db, authAdmin, executeOne, ref } = makeEnv();
    setupRequest(db);
    authAdmin.updateUser.mockRejectedValueOnce({ code: "auth/user-not-found" });

    const result = await executeOne(ref);

    expect(result).toBe(EXEC_OUTCOMES.LOCKOUT_DONE);
    expect(authAdmin.updateUser).toHaveBeenCalledTimes(1);
    expect(authAdmin.setCustomUserClaims).not.toHaveBeenCalled();
    expect(authAdmin.revokeRefreshTokens).not.toHaveBeenCalled();
    expect(db.getDoc(GRANTS_PATH)).toBeUndefined();
    expect(db.getDoc(USER_PATH)).toMatchObject({ accountDeletionExecuting: true });
  });

  test("setCustomUserClaims 失敗時轉人工且不重新啟用", async () => {
    const { db, authAdmin, logger, executeOne, ref } = makeEnv();
    setupRequest(db, { execCursor: EXEC_CURSORS.STEP1_LOCKOUT });
    authAdmin.setCustomUserClaims.mockRejectedValueOnce({ code: "auth/internal-error" });

    const result = await executeOne(ref);

    expect(result).toBe(EXEC_OUTCOMES.FAILED);
    const data = db.getDoc(REQUEST_PATH);
    expect(data.state).toBe("manual_review");
    expect(data.manualFrom).toBe("executing");
    expect(Object.prototype.hasOwnProperty.call(data, "leaseUntil")).toBe(false);
    expect(data.execCursor).toBe(EXEC_CURSORS.STEP1_LOCKOUT);
    expect(authAdmin.updateUser).toHaveBeenCalledTimes(1);
    expect(authAdmin.updateUser).toHaveBeenCalledWith(UID, { disabled: true });
    const stepFailed = logger.error.mock.calls.find(([message]) => message === "[accountDeletionExecute] step failed");
    expect(stepFailed).toBeDefined();
    expect(stepFailed[1].step).toBe("step1_lockout");
  });

  test("租約未到期回 leased 不執行，租約過期則照常執行", async () => {
    {
      const { db, authAdmin, executeOne, ref } = makeEnv();
      setupRequest(db, { leaseUntil: NOW + 1 });
      const before = db.getDoc(REQUEST_PATH);

      const result = await executeOne(ref);

      expect(result).toBe(EXEC_OUTCOMES.LEASED);
      expect(authAdmin.updateUser).not.toHaveBeenCalled();
      expect(db.getDoc(REQUEST_PATH)).toEqual(before);
    }
    {
      const { db, authAdmin, executeOne, ref } = makeEnv();
      setupRequest(db, { leaseUntil: NOW - 1 });

      const result = await executeOne(ref);

      expect(result).toBe(EXEC_OUTCOMES.LOCKOUT_DONE);
      expect(authAdmin.updateUser).toHaveBeenCalledTimes(1);
    }
  });

  test("step2_wait 未滿 65 分鐘等待，滿 65 分鐘推進 step3_ready", async () => {
    {
      const { db, authAdmin, executeOne, ref } = makeEnv();
      setupRequest(db, {
        execCursor: EXEC_CURSORS.STEP2_WAIT,
        lockoutDoneAt: NOW - 64 * 60 * 1000,
      });
      const before = db.getDoc(REQUEST_PATH);

      const result = await executeOne(ref);

      expect(result).toBe(EXEC_OUTCOMES.WAITING);
      expect(authAdmin.updateUser).not.toHaveBeenCalled();
      expect(db.getDoc(REQUEST_PATH)).toEqual(before);
    }
    {
      const { db, authAdmin, executeOne, ref } = makeEnv();
      setupRequest(db, {
        execCursor: EXEC_CURSORS.STEP2_WAIT,
        lockoutDoneAt: NOW - TOKEN_DRAIN_MS,
      });
      authAdmin.getUser.mockResolvedValue({ disabled: true, customClaims: null });

      const result = await executeOne(ref);

      expect(result).toBe(EXEC_OUTCOMES.DRAINED);
      const data = db.getDoc(REQUEST_PATH);
      expect(data.execCursor).toBe(EXEC_CURSORS.STEP3_READY);
      expect(data.drainedAt).toBe(NOW);
      expect(authAdmin.updateUser).not.toHaveBeenCalled();
    }
  });

  test("step3_ready 回 already_ready，非 executing 或不存在的文件回 raced", async () => {
    {
      const { db, authAdmin, executeOne, ref } = makeEnv();
      setupRequest(db, { execCursor: EXEC_CURSORS.STEP3_READY });
      const before = db.getDoc(REQUEST_PATH);

      const result = await executeOne(ref);

      expect(result).toBe(EXEC_OUTCOMES.ALREADY_READY);
      expect(authAdmin.updateUser).not.toHaveBeenCalled();
      expect(db.getDoc(REQUEST_PATH)).toEqual(before);
    }
    for (const state of ["awaiting_confirmation", "manual_review"]) {
      const { db, authAdmin, executeOne, ref } = makeEnv();
      setupRequest(db, {
        state,
        manualFrom: state === "manual_review" ? "executing" : null,
      });
      const before = db.getDoc(REQUEST_PATH);

      const result = await executeOne(ref);

      expect(result).toBe(EXEC_OUTCOMES.RACED);
      expect(authAdmin.updateUser).not.toHaveBeenCalled();
      expect(db.getDoc(REQUEST_PATH)).toEqual(before);
    }
    {
      const { db, authAdmin, executeOne, ref } = makeEnv();

      const result = await executeOne(ref);

      expect(result).toBe(EXEC_OUTCOMES.RACED);
      expect(authAdmin.updateUser).not.toHaveBeenCalled();
      expect(db.getDoc(REQUEST_PATH)).toBeUndefined();
    }
  });

  test("游標不合法或 lockoutDoneAt 不合法時轉 manual_review", async () => {
    {
      const { db, logger, executeOne, ref } = makeEnv();
      setupRequest(db, { execCursor: "unknown" });

      const result = await executeOne(ref);

      expect(result).toBe(EXEC_OUTCOMES.FAILED);
      const data = db.getDoc(REQUEST_PATH);
      expect(data.state).toBe("manual_review");
      expect(data.manualFrom).toBe("executing");
      const stepFailed = logger.error.mock.calls.find(
        ([message]) => message === "[accountDeletionExecute] step failed"
      );
      expect(stepFailed).toBeDefined();
      expect(stepFailed[1].step).toBe("cursor");
    }
    {
      const { db, logger, executeOne, ref } = makeEnv();
      setupRequest(db, {
        execCursor: EXEC_CURSORS.STEP2_WAIT,
        lockoutDoneAt: null,
      });

      const result = await executeOne(ref);

      expect(result).toBe(EXEC_OUTCOMES.FAILED);
      const data = db.getDoc(REQUEST_PATH);
      expect(data.state).toBe("manual_review");
      expect(data.manualFrom).toBe("executing");
      const stepFailed = logger.error.mock.calls.find(
        ([message]) => message === "[accountDeletionExecute] step failed"
      );
      expect(stepFailed).toBeDefined();
      expect(stepFailed[1].step).toBe("step2_wait");
    }
  });

  test("交易 B 重讀時狀態已改為 manual_review 時回 raced 且不推進游標", async () => {
    const { db, executeOne, ref } = makeEnv();
    setupRequest(db, { execCursor: EXEC_CURSORS.STEP1_LOCKOUT });
    db.onTransactionCommit = (count) => {
      if (count !== 1) return;
      const current = db.getDoc(REQUEST_PATH);
      db.setDoc(REQUEST_PATH, {
        ...current,
        state: "manual_review",
        manualFrom: "executing",
      });
    };

    const result = await executeOne(ref);

    expect(result).toBe(EXEC_OUTCOMES.RACED);
    const data = db.getDoc(REQUEST_PATH);
    expect(data.state).toBe("manual_review");
    expect(data.execCursor).toBe(EXEC_CURSORS.STEP1_LOCKOUT);
  });

  test("失敗標記交易也丟錯時仍回 failed 且不往外丟", async () => {
    const { db, authAdmin, logger, executeOne, ref } = makeEnv();
    setupRequest(db, { execCursor: EXEC_CURSORS.STEP1_LOCKOUT });
    authAdmin.setCustomUserClaims.mockRejectedValueOnce({ code: "auth/internal-error" });
    db.onTransactionCommit = (count) => {
      if (count !== 1) return;
      const error = Object.assign(new Error("update down"), { code: "deadline-exceeded" });
      db.injectError("update", REQUEST_PATH, error);
    };

    await expect(executeOne(ref)).resolves.toBe(EXEC_OUTCOMES.FAILED);
    const markFailed = logger.error.mock.calls.find(
      ([message]) => message === "[accountDeletionExecute] mark failed"
    );
    expect(markFailed).toBeDefined();
  });

  test("交易 A 丟錯時回 failed、不轉需人工、不呼叫 Auth（下一輪重試）", async () => {
    const { db, authAdmin, logger, executeOne, ref } = makeEnv();
    setupRequest(db, { execCursor: EXEC_CURSORS.STEP1_LOCKOUT });
    db.injectError("get", REQUEST_PATH, Object.assign(new Error("read down"), { code: "unavailable" }));

    await expect(executeOne(ref)).resolves.toBe(EXEC_OUTCOMES.FAILED);
    expect(authAdmin.updateUser).not.toHaveBeenCalled();
    const stored = db.getDoc(REQUEST_PATH);
    expect(stored.state).toBe("executing");
    expect(stored.manualFrom).toBeNull();
    expect(stored.leaseUntil).toBeUndefined();
    const failedLog = logger.error.mock.calls.find(([, meta]) => meta && meta.step === "lease");
    expect(failedLog).toBeDefined();
  });

  test("logger 參數不洩漏 UID", async () => {
    const successEnv = makeEnv();
    setupRequest(successEnv.db);
    await successEnv.executeOne(successEnv.ref);

    const failureEnv = makeEnv();
    setupRequest(failureEnv.db, { execCursor: EXEC_CURSORS.STEP1_LOCKOUT });
    failureEnv.authAdmin.setCustomUserClaims.mockRejectedValueOnce({ code: "auth/internal-error" });
    await failureEnv.executeOne(failureEnv.ref);

    const calls = [
      ...successEnv.logger.info.mock.calls,
      ...successEnv.logger.warn.mock.calls,
      ...successEnv.logger.error.mock.calls,
      ...failureEnv.logger.info.mock.calls,
      ...failureEnv.logger.warn.mock.calls,
      ...failureEnv.logger.error.mock.calls,
    ];
    expect(JSON.stringify(calls)).not.toContain(UID);
  });

  test("依賴檢查、常數凍結與時間常數", () => {
    const base = {
      db: {},
      authAdmin: {},
      FieldValue: { delete: () => DELETE_SENTINEL },
      logger: {},
      now: () => 0,
    };
    for (const key of ["db", "authAdmin", "FieldValue", "logger", "now"]) {
      const deps = { ...base };
      delete deps[key];
      expect(() => createAccountDeletionExecutor(deps)).toThrow(TypeError);
      expect(() => createAccountDeletionExecutor(deps))
        .toThrow(`createAccountDeletionExecutor: missing ${key}`);
    }
    expect(Object.isFrozen(EXEC_CURSORS)).toBe(true);
    expect(Object.isFrozen(EXEC_OUTCOMES)).toBe(true);
    expect(TOKEN_DRAIN_MS).toBe(3900000);
  });

  test("TOKEN_DRAIN_MS 不得小於 65 分鐘：賽事庫 Callable 不查撤銷，靠 ID token 60 分到期（顧問 §3.1843）", () => {
    expect(TOKEN_DRAIN_MS).toBeGreaterThanOrEqual(65 * 60 * 1000);
  });

  test("冷啟動：頂層沒有 require，狀態機延遲載入", () => {
    const filePath = path.join(__dirname, "../../functions/account-deletion-execute.js");
    const source = fs.readFileSync(filePath, "utf8");
    const withoutBlock = source.replace(/\/\*[\s\S]*?\*\//g, "");
    const lines = withoutBlock.split("\n").map((line) => line.replace(/\/\/.*$/, ""));
    const topRequires = lines.filter((line) => /^\S/.test(line) && line.includes("require("));
    expect(topRequires).toHaveLength(0);
    expect(source).toContain('require("./account-deletion-state")');
  });
});

// A1（顧問 §3.1856）：站長取消中斷不得照常推進；轉步驟 ③ 前與第一次跑步驟 ③ 前重查帳號仍停用
describe("account-deletion-execute：取消中斷與轉步驟 ③ 前重查（A1）", () => {
  const { EXEC_STEPS, OWNER_CANCEL_LEASE_HOLDER, CANCEL_INTERRUPTED_CODE, MANUAL_STEP_CODES } =
    require("../../functions/account-deletion-execute");
  const { loadLocationTable } = require("../../functions/account-deletion-locations");
  const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

  function makePhaseEnv() {
    const env = makeEnv();
    const calls = [];
    const phaseHandlers = {};
    for (const step of EXEC_STEPS) {
      phaseHandlers[step] = async () => {
        calls.push(step);
        return { done: true, writes: 0, reads: 1 };
      };
    }
    env.executeOne = createAccountDeletionExecutor({
      db: env.db,
      authAdmin: env.authAdmin,
      FieldValue: { delete: () => DELETE_SENTINEL },
      logger: env.logger,
      now: () => NOW,
      phaseHandlers,
      loadTable: () => loadLocationTable(),
    });
    env.phaseCalls = calls;
    return env;
  }

  test("新代碼：cancel_interrupted 與 auth_recheck", () => {
    expect(CANCEL_INTERRUPTED_CODE).toBe("cancel_interrupted");
    expect(MANUAL_STEP_CODES).toContain("auth_recheck");
  });

  test.each([EXEC_CURSORS.STEP1_LOCKOUT, EXEC_CURSORS.STEP2_WAIT])(
    "游標 %s、有快照、站長取消的租約已過期：轉需人工 cancel_interrupted、重新鎖定、不推進",
    async (cursor) => {
      const { db, authAdmin, executeOne, ref } = makeEnv();
      setupRequest(db, {
        execCursor: cursor,
        lockoutDoneAt: NOW - 2 * TOKEN_DRAIN_MS,
        leaseUntil: NOW - 1,
        leaseHolder: OWNER_CANCEL_LEASE_HOLDER,
        lockoutRestore: {
          version: 1,
          capturedAt: NOW - 3 * TOKEN_DRAIN_MS,
          authExists: true,
          disabled: false,
          customClaims: null,
          grantsExists: true,
          grantsData: { role: "admin" },
        },
      });

      const result = await executeOne(ref);

      expect(result).toBe(EXEC_OUTCOMES.FAILED);
      const data = db.getDoc(REQUEST_PATH);
      expect(data.state).toBe("manual_review");
      expect(data.manualFrom).toBe("executing");
      expect(data.cancelBlockedReason).toBe("cancel_interrupted");
      expect(data.manualStep).toBe(cursor);
      expect(data.execCursor).toBe(cursor);
      expect(has(data, "leaseUntil")).toBe(false);
      expect(has(data, "leaseHolder")).toBe(false);
      expect(has(data, "lockUncertain")).toBe(false);
      expect(authAdmin.updateUser).toHaveBeenCalledWith(UID, { disabled: true });
      expect(authAdmin.setCustomUserClaims).toHaveBeenCalledWith(UID, null);
      expect(db.getDoc(GRANTS_PATH)).toBeUndefined();
    },
  );

  // 顧問 §3.1903 P1：步驟 ① 沒有快照 → 中斷的取消什麼都沒還原過，不得呼叫鎖定；照樣轉人工、釋放租約
  test("游標 step1_lockout、沒有快照、站長取消的租約已過期：不鎖定、轉人工 cancel_interrupted、釋放租約", async () => {
    const { db, authAdmin, executeOne, ref } = makeEnv();
    setupRequest(db, {
      execCursor: EXEC_CURSORS.STEP1_LOCKOUT,
      leaseUntil: NOW - 1,
      leaseHolder: OWNER_CANCEL_LEASE_HOLDER,
    });

    await expect(executeOne(ref)).resolves.toBe(EXEC_OUTCOMES.FAILED);
    const data = db.getDoc(REQUEST_PATH);
    expect(data.state).toBe("manual_review");
    expect(data.manualFrom).toBe("executing");
    expect(data.cancelBlockedReason).toBe("cancel_interrupted");
    expect(data.execCursor).toBe(EXEC_CURSORS.STEP1_LOCKOUT);
    expect(has(data, "lockoutRestore")).toBe(false);
    expect(has(data, "leaseUntil")).toBe(false);
    expect(has(data, "leaseHolder")).toBe(false);
    expect(has(data, "lockUncertain")).toBe(false);
    expect(authAdmin.updateUser).not.toHaveBeenCalled();
    expect(authAdmin.setCustomUserClaims).not.toHaveBeenCalled();
    expect(authAdmin.revokeRefreshTokens).not.toHaveBeenCalled();
    expect(db.getDoc(GRANTS_PATH)).toEqual({ role: "admin" });
    expect(db.getDoc(USER_PATH)).toEqual({ displayName: "Alice" });
    expect(db.getDoc(QUEUE_PATH)).toBeUndefined();
  });

  test("取消中斷且重新鎖定失敗：仍在人工，加寫 lockUncertain", async () => {
    const { db, authAdmin, executeOne, ref } = makeEnv();
    setupRequest(db, {
      execCursor: EXEC_CURSORS.STEP2_WAIT,
      lockoutDoneAt: NOW - TOKEN_DRAIN_MS,
      leaseUntil: NOW - 1,
      leaseHolder: OWNER_CANCEL_LEASE_HOLDER,
    });
    authAdmin.updateUser.mockRejectedValueOnce({ code: "auth/internal-error" });

    await expect(executeOne(ref)).resolves.toBe(EXEC_OUTCOMES.FAILED);
    const data = db.getDoc(REQUEST_PATH);
    expect(data.state).toBe("manual_review");
    expect(data.cancelBlockedReason).toBe("cancel_interrupted");
    expect(data.lockUncertain).toBe(true);
    expect(has(data, "leaseUntil")).toBe(false);
  });

  test("站長取消的租約還沒過期：回 leased、文件不變、不碰 Auth", async () => {
    const { db, authAdmin, executeOne, ref } = makeEnv();
    setupRequest(db, {
      execCursor: EXEC_CURSORS.STEP2_WAIT,
      lockoutDoneAt: NOW - TOKEN_DRAIN_MS,
      leaseUntil: NOW + 1,
      leaseHolder: OWNER_CANCEL_LEASE_HOLDER,
    });
    const before = db.getDoc(REQUEST_PATH);
    await expect(executeOne(ref)).resolves.toBe(EXEC_OUTCOMES.LEASED);
    expect(db.getDoc(REQUEST_PATH)).toEqual(before);
    expect(authAdmin.getUser).not.toHaveBeenCalled();
    expect(authAdmin.updateUser).not.toHaveBeenCalled();
  });

  test("轉步驟 ③ 前帳號仍停用（或帳號不存在）：推進 step3_ready、清租約", async () => {
    for (const getUser of [
      async () => ({ disabled: true, customClaims: null }),
      async () => { throw { code: "auth/user-not-found" }; },
    ]) {
      const { db, authAdmin, executeOne, ref } = makeEnv();
      setupRequest(db, { execCursor: EXEC_CURSORS.STEP2_WAIT, lockoutDoneAt: NOW - TOKEN_DRAIN_MS, lockUncertain: true });
      authAdmin.getUser.mockImplementation(getUser);
      await expect(executeOne(ref)).resolves.toBe(EXEC_OUTCOMES.DRAINED);
      const data = db.getDoc(REQUEST_PATH);
      expect(data.execCursor).toBe(EXEC_CURSORS.STEP3_READY);
      expect(data.drainedAt).toBe(NOW);
      expect(has(data, "leaseUntil")).toBe(false);
      expect(has(data, "lockUncertain")).toBe(false);
      expect(authAdmin.updateUser).not.toHaveBeenCalled();
    }
  });

  test("轉步驟 ③ 前帳號已被解除停用：重新鎖定、lockoutDoneAt 重設為現在、留在步驟 ②", async () => {
    const { db, authAdmin, executeOne, ref } = makeEnv();
    setupRequest(db, { execCursor: EXEC_CURSORS.STEP2_WAIT, lockoutDoneAt: NOW - TOKEN_DRAIN_MS });
    authAdmin.getUser.mockResolvedValue({ disabled: false, customClaims: { role: "coach" } });

    await expect(executeOne(ref)).resolves.toBe(EXEC_OUTCOMES.LOCKOUT_DONE);
    const data = db.getDoc(REQUEST_PATH);
    expect(data.state).toBe("executing");
    expect(data.execCursor).toBe(EXEC_CURSORS.STEP2_WAIT);
    expect(data.lockoutDoneAt).toBe(NOW);
    expect(has(data, "leaseUntil")).toBe(false);
    expect(authAdmin.updateUser).toHaveBeenCalledWith(UID, { disabled: true });
    expect(authAdmin.revokeRefreshTokens).toHaveBeenCalledWith(UID);
    expect(db.getDoc(GRANTS_PATH)).toBeUndefined();
  });

  test("轉步驟 ③ 前重查本身失敗：轉需人工 auth_recheck，不推進", async () => {
    const { db, authAdmin, executeOne, ref } = makeEnv();
    setupRequest(db, { execCursor: EXEC_CURSORS.STEP2_WAIT, lockoutDoneAt: NOW - TOKEN_DRAIN_MS });
    authAdmin.getUser.mockRejectedValue({ code: "auth/internal-error" });

    await expect(executeOne(ref)).resolves.toBe(EXEC_OUTCOMES.FAILED);
    const data = db.getDoc(REQUEST_PATH);
    expect(data.state).toBe("manual_review");
    expect(data.manualStep).toBe("auth_recheck");
    expect(data.execCursor).toBe(EXEC_CURSORS.STEP2_WAIT);
    expect(has(data, "leaseUntil")).toBe(false);
  });

  test("轉步驟 ③ 前帳號已解鎖且重新鎖定失敗：轉需人工 auth_recheck＋lockUncertain", async () => {
    const { db, authAdmin, executeOne, ref } = makeEnv();
    setupRequest(db, { execCursor: EXEC_CURSORS.STEP2_WAIT, lockoutDoneAt: NOW - TOKEN_DRAIN_MS });
    authAdmin.getUser.mockResolvedValue({ disabled: false, customClaims: null });
    authAdmin.updateUser.mockRejectedValueOnce({ code: "auth/internal-error" });

    await expect(executeOne(ref)).resolves.toBe(EXEC_OUTCOMES.FAILED);
    const data = db.getDoc(REQUEST_PATH);
    expect(data.state).toBe("manual_review");
    expect(data.manualStep).toBe("auth_recheck");
    expect(data.lockUncertain).toBe(true);
    expect(data.execCursor).toBe(EXEC_CURSORS.STEP2_WAIT);
  });

  test("第一次跑步驟 ③：帳號仍停用 → 記 step3AuthCheckedAt 後照常進入階段；已記過就不再重查", async () => {
    const env = makePhaseEnv();
    setupRequest(env.db, { execCursor: EXEC_CURSORS.STEP3_READY, lockoutDoneAt: NOW - 2 * TOKEN_DRAIN_MS, drainedAt: NOW - 1 });
    env.authAdmin.getUser.mockResolvedValue({ disabled: true, customClaims: null });

    await env.executeOne(env.ref);
    expect(env.authAdmin.getUser).toHaveBeenCalledTimes(1);
    expect(env.db.getDoc(REQUEST_PATH).step3AuthCheckedAt).toBe(NOW);
    expect(env.phaseCalls[0]).toBe("cancel_future");

    const again = makePhaseEnv();
    setupRequest(again.db, {
      execCursor: EXEC_CURSORS.STEP3_READY, lockoutDoneAt: NOW - 2 * TOKEN_DRAIN_MS, drainedAt: NOW - 1, step3AuthCheckedAt: NOW - 1,
    });
    await again.executeOne(again.ref);
    expect(again.authAdmin.getUser).not.toHaveBeenCalled();
    expect(again.phaseCalls[0]).toBe("cancel_future");
  });

  test("第一次跑步驟 ③：帳號已被解除停用 → 重新鎖定、游標退回步驟 ② 重新等待，不跑任何階段", async () => {
    const env = makePhaseEnv();
    setupRequest(env.db, { execCursor: EXEC_CURSORS.STEP3_READY, lockoutDoneAt: NOW - 2 * TOKEN_DRAIN_MS, drainedAt: NOW - 1 });
    env.authAdmin.getUser.mockResolvedValue({ disabled: false, customClaims: { role: "coach" } });

    await expect(env.executeOne(env.ref)).resolves.toBe(EXEC_OUTCOMES.LOCKOUT_DONE);
    expect(env.phaseCalls).toEqual([]);
    const data = env.db.getDoc(REQUEST_PATH);
    expect(data.execCursor).toBe(EXEC_CURSORS.STEP2_WAIT);
    expect(data.lockoutDoneAt).toBe(NOW);
    expect(has(data, "drainedAt")).toBe(false);
    expect(has(data, "step3AuthCheckedAt")).toBe(false);
    expect(has(data, "leaseUntil")).toBe(false);
    expect(env.authAdmin.updateUser).toHaveBeenCalledWith(UID, { disabled: true });
  });

  test("第一次跑步驟 ③：重查失敗 → 轉需人工 auth_recheck，不跑任何階段", async () => {
    const env = makePhaseEnv();
    setupRequest(env.db, { execCursor: EXEC_CURSORS.STEP3_READY, lockoutDoneAt: NOW - 2 * TOKEN_DRAIN_MS, drainedAt: NOW - 1 });
    env.authAdmin.getUser.mockRejectedValue({ code: "auth/internal-error" });

    await expect(env.executeOne(env.ref)).resolves.toBe(EXEC_OUTCOMES.FAILED);
    expect(env.phaseCalls).toEqual([]);
    const data = env.db.getDoc(REQUEST_PATH);
    expect(data.state).toBe("manual_review");
    expect(data.manualStep).toBe("auth_recheck");
  });
});