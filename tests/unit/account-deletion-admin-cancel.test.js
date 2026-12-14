"use strict";

const {
  ERROR_CODES,
  createAccountDeletionAdminHandler,
} = require("../../functions/account-deletion-admin");
const {
  EXEC_OUTCOMES,
  createAccountDeletionExecutor,
} = require("../../functions/account-deletion-execute");
const { loadLocationTable } = require("../../functions/account-deletion-locations");

const UID = "U_TEST_alice001";
const CALLER_UID = "admin-caller";
const CASE_ID = "DR-1214-ABCD";
const NOW = Date.UTC(2026, 11, 20, 2, 0, 0);
const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const CONFIG_PATH = "accountDeletionConfig/runtime";
const REQUEST_PATH = `accountDeletionRequests/${UID}`;
const GRANTS_PATH = `userPermissionGrants/${UID}`;
const USER_PATH = `users/${UID}`;
const INBOX_PATH = `users/${UID}/inbox/acctdel_${CASE_ID}_cancelled`;

const DELETE_SENTINEL = Object.freeze({ type: "fieldDelete" });
const SERVER_TS = "SERVER_TS";

const FieldValue = {
  delete: () => DELETE_SENTINEL,
  serverTimestamp: () => SERVER_TS,
  increment: (n) => ({ increment: n }),
};

class FakeHttpsError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "HttpsError";
    this.code = code;
  }
}

class FakeDocRef {
  constructor(db, pathValue) {
    this.db = db;
    this.path = pathValue;
    this.id = pathValue.slice(pathValue.lastIndexOf("/") + 1);
  }

  get() {
    return Promise.resolve(this.db.snapshot(this.path));
  }

  set(data, options) {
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

class FakeQuery {
  constructor(db, collectionName) {
    this.db = db;
    this.collectionName = collectionName;
    this.filters = [];
    this.limitValue = null;
  }

  where(field, op, value) {
    const next = new FakeQuery(this.db, this.collectionName);
    next.filters = this.filters.concat([{ field, op, value }]);
    next.limitValue = this.limitValue;
    return next;
  }

  limit(value) {
    const next = new FakeQuery(this.db, this.collectionName);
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
      const ref = new FakeDocRef(this.db, pathValue);
      const id = rest;
      const data = structuredClone(rawData);
      docs.push({ id, ref, data: () => structuredClone(data) });
    }
    const limited = this.limitValue === null ? docs : docs.slice(0, this.limitValue);
    return { docs: limited };
  }
}

class FakeFirestore {
  constructor() {
    this.store = new Map();
    this.versions = new Map();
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
        return new FakeDocRef(db, `${name}/${id}`);
      },
      where(field, op, value) {
        return new FakeQuery(db, name).where(field, op, value);
      },
      limit(value) {
        return new FakeQuery(db, name).limit(value);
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

class FakeAuth {
  constructor() {
    this.users = new Map();
    this.injections = new Map();

    this.getUser = jest.fn(async (uid) => {
      this.consumeInjection("getUser");
      const user = this.users.get(uid);
      if (!user) throw { code: "auth/user-not-found" };
      return {
        disabled: user.disabled,
        customClaims: user.customClaims === null ? null : structuredClone(user.customClaims),
      };
    });

    this.updateUser = jest.fn(async (uid, updates) => {
      this.consumeInjection("updateUser");
      const user = this.users.get(uid);
      if (!user) throw { code: "auth/user-not-found" };
      if (Object.prototype.hasOwnProperty.call(updates, "disabled")) {
        user.disabled = updates.disabled;
      }
    });

    this.setCustomUserClaims = jest.fn(async (uid, claims) => {
      this.consumeInjection("setCustomUserClaims");
      const user = this.users.get(uid);
      if (!user) throw { code: "auth/user-not-found" };
      user.customClaims = claims === null ? null : structuredClone(claims);
    });

    this.revokeRefreshTokens = jest.fn(async (uid) => {
      this.consumeInjection("revokeRefreshTokens");
      if (!this.users.has(uid)) throw { code: "auth/user-not-found" };
    });
  }

  setUser(uid, data) {
    this.users.set(uid, {
      disabled: data.disabled === true,
      customClaims: data.customClaims === undefined || data.customClaims === null
        ? null
        : structuredClone(data.customClaims),
    });
  }

  injectError(method, error) {
    const list = this.injections.get(method) || [];
    list.push(error);
    this.injections.set(method, list);
  }

  consumeInjection(method) {
    const list = this.injections.get(method);
    if (!list || list.length === 0) return;
    throw list.shift();
  }
}

function makeLogger() {
  return {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
}

function makeRecord(overrides = {}) {
  return {
    state: "executing",
    requestedAt: NOW - 10 * DAY_MS,
    summaryHash: "a".repeat(64),
    summaryIssuedAt: NOW - HOUR_MS,
    executionStartedAt: NOW - 5 * MINUTE_MS,
    manualFrom: null,
    withdrawnBy: null,
    completedAt: null,
    caseId: CASE_ID,
    seedCommitment: "b".repeat(64),
    execCursor: "step1_lockout",
    submitStamps: [NOW - DAY_MS],
    ...overrides,
  };
}

function makeRestoreSnapshot(overrides = {}) {
  return {
    version: 1,
    capturedAt: NOW - 10 * MINUTE_MS,
    authExists: true,
    disabled: false,
    customClaims: { role: "coach" },
    grantsExists: true,
    grantsData: { permissions: ["event.create"], enabled: true },
    ...overrides,
  };
}

function makeEnv(options = {}) {
  const db = new FakeFirestore();
  const auth = new FakeAuth();
  const logger = makeLogger();
  const clock = { now: options.now === undefined ? NOW : options.now };
  const writeAudit = jest.fn(async () => {});

  db.setByPath(CONFIG_PATH, { enabled: true });
  if (options.request !== undefined) db.setByPath(REQUEST_PATH, options.request);
  if (options.user !== undefined) db.setByPath(USER_PATH, options.user);
  if (options.hasGrants === true) db.setByPath(GRANTS_PATH, options.grants);
  if (options.authUser !== undefined) auth.setUser(UID, options.authUser);

  const executor = createAccountDeletionExecutor({
    db,
    authAdmin: auth,
    FieldValue,
    logger,
    now: () => clock.now,
  });

  const handler = createAccountDeletionAdminHandler({
    db,
    FieldPath: { documentId: () => "__name__" },
    HttpsError: FakeHttpsError,
    logger,
    getStorage: () => ({}),
    getAuth: () => auth,
    getCallerRole: async (req) => req.auth.token.role,
    getUserRole: async () => "user",
    FieldValue,
    writeAudit,
    now: () => clock.now,
    loadTable: () => loadLocationTable(),
  });

  return { db, auth, logger, clock, writeAudit, executor, handler };
}

// 顧問 §3.1767：三條取消路都必帶原因代碼；預設帶 other，測缺值時明確傳 {}
function callCancel(handler, role = "super_admin", extra = { reasonCode: "other" }) {
  return handler({
    auth: { uid: CALLER_UID, token: { role } },
    data: { action: "cancel", caseId: CASE_ID, ...extra },
  });
}

function waitSetImmediates(count) {
  let chain = Promise.resolve();
  for (let i = 0; i < count; i += 1) {
    chain = chain.then(() => new Promise((resolve) => setImmediate(resolve)));
  }
  return chain;
}

const observedWinners = new Set();

describe("account-deletion-admin cancel", () => {
  test("完整還原：鎖定後取消可還原 Auth、授權與使用者文件", async () => {
    const request = makeRecord({ execCursor: "step1_lockout" });
    const env = makeEnv({
      request,
      authUser: { disabled: false, customClaims: { role: "coach" } },
      hasGrants: true,
      grants: { permissions: ["event.create"], enabled: true, updatedBy: "x" },
      user: { displayName: "Alice", role: "coach", accountDeletionPending: true },
    });

    const ref = env.db.collection("accountDeletionRequests").doc(UID);
    const execResult = await env.executor(ref);
    expect(execResult).toBe(EXEC_OUTCOMES.LOCKOUT_DONE);
    expect(env.auth.users.get(UID)).toEqual({ disabled: true, customClaims: null });
    expect(env.db.store.has(GRANTS_PATH)).toBe(false);

    env.clock.now += MINUTE_MS;
    const result = await callCancel(env.handler);

    expect(result).toMatchObject({
      caseId: CASE_ID,
      action: "cancel",
      cancelled: true,
      state: "withdrawn",
      restored: true,
    });
    expect(env.auth.users.get(UID)).toEqual({ disabled: false, customClaims: { role: "coach" } });
    expect(env.db.snapshot(GRANTS_PATH).data()).toEqual({
      permissions: ["event.create"],
      enabled: true,
      updatedBy: "x",
    });
    expect(env.db.snapshot(USER_PATH).data()).toEqual({ displayName: "Alice", role: "coach" });

    const data = env.db.snapshot(REQUEST_PATH).data();
    expect(data.state).toBe("withdrawn");
    expect(data.withdrawnBy).toBe("owner");
    expect(data.executionStartedAt).toBeNull();
    expect(data.summaryHash).toBeNull();
    expect(data.summaryIssuedAt).toBeNull();
    expect(data.cancelledBy).toBe(CALLER_UID);
    expect(data.cancelledAt).toBe(env.clock.now);
    // 顧問 §3.1766：站方取消不計入個人限流，移除本案戳記（requestedAt）；非本案戳記保留
    expect(data.submitStamps).toEqual(request.submitStamps.filter((s) => s !== request.requestedAt));
    expect(Object.prototype.hasOwnProperty.call(data, "execCursor")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(data, "leaseUntil")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(data, "lockoutRestore")).toBe(false);

    const inbox = env.db.snapshot(INBOX_PATH);
    expect(inbox.exists).toBe(true);
    expect(inbox.data().id).toBe(`acctdel_${CASE_ID}_cancelled`);
    expect(inbox.data().title).toBe("刪除帳號申請已取消");
    expect(inbox.data().meta).toEqual({ caseId: CASE_ID });
    expect(inbox.data().createdAt).toBe(SERVER_TS);

    expect(env.writeAudit).toHaveBeenCalledTimes(1);
    expect(env.writeAudit.mock.calls[0][0]).toMatchObject({
      action: "admin_user_edit",
      targetType: "system",
      targetId: CASE_ID,
      result: "success",
    });
    expect(JSON.stringify(env.writeAudit.mock.calls)).not.toContain(UID);
  });

  test("鎖定前 grants 不存在、claims 為 null 時還原後仍不存在且為 null", async () => {
    const env = makeEnv({
      request: makeRecord(),
      authUser: { disabled: false, customClaims: null },
      hasGrants: false,
      user: { displayName: "Alice" },
    });
    const ref = env.db.collection("accountDeletionRequests").doc(UID);

    await env.executor(ref);
    env.clock.now += MINUTE_MS;
    const result = await callCancel(env.handler);

    expect(result.cancelled).toBe(true);
    expect(result.restored).toBe(true);
    expect(env.auth.users.get(UID)).toEqual({ disabled: false, customClaims: null });
    expect(env.db.store.has(GRANTS_PATH)).toBe(false);
  });

  test("游標 step1_lockout 且沒有快照時可取消，不還原 Auth", async () => {
    const env = makeEnv({
      request: makeRecord({ execCursor: "step1_lockout" }),
      authUser: { disabled: false, customClaims: { role: "coach" } },
      user: { displayName: "Alice", accountDeletionPending: true },
    });

    const result = await callCancel(env.handler);

    expect(result).toMatchObject({
      cancelled: true,
      state: "withdrawn",
      restored: false,
    });
    expect(env.auth.updateUser).not.toHaveBeenCalled();
    expect(env.auth.setCustomUserClaims).not.toHaveBeenCalled();
  });

  test("游標 step3_ready 時回 CANCEL_TOO_LATE 且文件不變", async () => {
    const env = makeEnv({
      request: makeRecord({ execCursor: "step3_ready" }),
      user: { displayName: "Alice" },
    });
    const before = env.db.snapshot(REQUEST_PATH).data();

    await expect(callCancel(env.handler)).rejects.toMatchObject({
      code: "failed-precondition",
      message: ERROR_CODES.CANCEL_TOO_LATE,
    });
    expect(env.db.snapshot(REQUEST_PATH).data()).toEqual(before);
  });

  test("排程租約未到期時回 CANCEL_LEASED 且文件不變", async () => {
    const env = makeEnv({
      request: makeRecord({
        execCursor: "step2_wait",
        lockoutDoneAt: NOW - MINUTE_MS,
        leaseUntil: NOW + MINUTE_MS,
      }),
      user: { displayName: "Alice" },
    });
    const before = env.db.snapshot(REQUEST_PATH).data();

    await expect(callCancel(env.handler)).rejects.toMatchObject({
      code: "failed-precondition",
      message: ERROR_CODES.CANCEL_LEASED,
    });
    expect(env.db.snapshot(REQUEST_PATH).data()).toEqual(before);
  });

  test("step2_wait 但沒有 lockoutRestore 時轉 manual_review", async () => {
    const env = makeEnv({
      request: makeRecord({
        execCursor: "step2_wait",
        lockoutDoneAt: NOW - MINUTE_MS,
      }),
      user: { displayName: "Alice" },
    });

    const result = await callCancel(env.handler);

    expect(result).toMatchObject({
      caseId: CASE_ID,
      action: "cancel",
      cancelled: false,
      reason: "restore_snapshot_invalid",
      state: "manual_review",
    });
    const data = env.db.snapshot(REQUEST_PATH).data();
    expect(data.state).toBe("manual_review");
    expect(data.manualFrom).toBe("executing");
    expect(data.cancelBlockedReason).toBe("restore_snapshot_invalid");
    expect(Object.prototype.hasOwnProperty.call(data, "leaseUntil")).toBe(false);
  });

  test("還原時 setCustomUserClaims 失敗會轉 manual_review 並清租約", async () => {
    const env = makeEnv({
      request: makeRecord({
        execCursor: "step2_wait",
        lockoutDoneAt: NOW - MINUTE_MS,
        lockoutRestore: makeRestoreSnapshot(),
      }),
      authUser: { disabled: true, customClaims: null },
      hasGrants: false,
      user: { displayName: "Alice" },
    });
    env.auth.injectError("setCustomUserClaims", { code: "auth/internal-error" });

    const result = await callCancel(env.handler);

    expect(result).toMatchObject({
      cancelled: false,
      reason: "restore_failed",
      state: "manual_review",
    });
    const data = env.db.snapshot(REQUEST_PATH).data();
    expect(data.state).toBe("manual_review");
    expect(data.manualFrom).toBe("executing");
    expect(data.cancelBlockedReason).toBe("restore_failed");
    expect(Object.prototype.hasOwnProperty.call(data, "leaseUntil")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(data, "leaseHolder")).toBe(false);
    // 還原失敗後帳號仍維持鎖定：停用、無 claims、無授權文件（Opus 審新增）
    expect(env.auth.users.get(UID)).toEqual({ disabled: true, customClaims: null });
    expect(env.db.store.has(GRANTS_PATH)).toBe(false);
    expect(env.db.snapshot(USER_PATH).data()).toEqual({ displayName: "Alice" });
  });

  test("非 super_admin 呼叫 cancel 回 OWNER_ONLY", async () => {
    const env = makeEnv();

    await expect(callCancel(env.handler, "admin")).rejects.toMatchObject({
      code: "permission-denied",
      message: ERROR_CODES.OWNER_ONLY,
    });
  });

  test("awaiting_confirmation 可取消並清摘要、使用者旗標與寄站內信", async () => {
    const env = makeEnv({
      request: makeRecord({
        state: "awaiting_confirmation",
        executionStartedAt: null,
        summaryHash: "c".repeat(64),
        summaryIssuedAt: NOW - MINUTE_MS,
      }),
      authUser: { disabled: false, customClaims: null },
      user: { displayName: "Alice", accountDeletionPending: true },
    });

    const result = await callCancel(env.handler, "super_admin", { reasonCode: "duplicate_case" });

    expect(result).toMatchObject({
      cancelled: true,
      state: "withdrawn",
      restored: false,
    });
    const data = env.db.snapshot(REQUEST_PATH).data();
    expect(data.state).toBe("withdrawn");
    expect(data.withdrawnBy).toBe("owner");
    expect(data.cancelReasonCode).toBe("duplicate_case");
    expect(data.summaryHash).toBeNull();
    expect(data.summaryIssuedAt).toBeNull();
    expect(env.db.snapshot(USER_PATH).data()).toEqual({ displayName: "Alice" });
    const inbox = env.db.snapshot(INBOX_PATH);
    expect(inbox.exists).toBe(true);
    expect(inbox.data().title).toBe("申請已由站方取消");
    expect(inbox.data().body).toContain("重複申請");
    expect(env.writeAudit).toHaveBeenCalledTimes(1);
    expect(env.writeAudit.mock.calls[0][0].meta).toEqual({
      reasonCode: "duplicate_case",
      statusFrom: "awaiting_confirmation",
      statusTo: "withdrawn",
      actorUid: CALLER_UID,
      cancelledAt: NOW,
    });
  });

  test.each([
    ["completed", {
      state: "completed",
      executionStartedAt: NOW - 5 * MINUTE_MS,
      completedAt: NOW - MINUTE_MS,
    }],
    ["withdrawn", {
      state: "withdrawn",
      executionStartedAt: null,
      summaryHash: null,
      summaryIssuedAt: null,
      withdrawnBy: "self",
    }],
  ])("狀態 %s 呼叫 cancel 回 CANCEL_NOT_ALLOWED", async (_name, overrides) => {
    const env = makeEnv({
      request: makeRecord(overrides),
      user: { displayName: "Alice" },
    });

    await expect(callCancel(env.handler)).rejects.toMatchObject({
      code: "failed-precondition",
      message: ERROR_CODES.CANCEL_NOT_ALLOWED,
    });
  });

  test.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])(
    "並行互斥（種子 %i）：排程推進與站長取消恰好一邊成功",
    async (seed) => {
      const env = makeEnv({
        request: makeRecord({
          execCursor: "step2_wait",
          lockoutDoneAt: NOW - 65 * MINUTE_MS,
          lockoutRestore: makeRestoreSnapshot({
            grantsData: { permissions: ["event.create"], enabled: true },
          }),
        }),
        authUser: { disabled: true, customClaims: null },
        hasGrants: true,
        grants: { permissions: ["event.create"], enabled: true },
        user: { displayName: "Alice", role: "coach" },
      });

      const ref = env.db.collection("accountDeletionRequests").doc(UID);
      const execDelay = seed % 4;
      const cancelDelay = (seed * 3 + 1) % 4;

      const startExec = () => waitSetImmediates(execDelay).then(() => env.executor(ref));
      const startCancel = () => waitSetImmediates(cancelDelay).then(() => callCancel(env.handler));

      let execPromise;
      let cancelPromise;
      if (seed % 2 === 0) {
        execPromise = startExec();
        cancelPromise = startCancel();
      } else {
        cancelPromise = startCancel();
        execPromise = startExec();
      }

      const [execSettled, cancelSettled] = await Promise.allSettled([execPromise, cancelPromise]);
      const data = env.db.snapshot(REQUEST_PATH).data();

      // executeOne 永不丟錯，以回傳值判斷；cancel 成功＝fulfilled 且 cancelled true（Opus 審修正）
      expect(execSettled.status).toBe("fulfilled");
      const execSucceeded = execSettled.value === EXEC_OUTCOMES.DRAINED;
      observedWinners.add(execSucceeded ? "exec" : "cancel");
      const cancelSucceeded = cancelSettled.status === "fulfilled" && cancelSettled.value.cancelled === true;
      expect(execSucceeded !== cancelSucceeded).toBe(true);

      if (execSucceeded) {
        expect(data.execCursor).toBe("step3_ready");
        expect(data.state).toBe("executing");
        expect(cancelSettled.status).toBe("rejected");
        expect(["CANCEL_TOO_LATE", "CANCEL_LEASED"]).toContain(cancelSettled.reason.message);
      } else {
        expect([EXEC_OUTCOMES.LEASED, EXEC_OUTCOMES.RACED]).toContain(execSettled.value);
        expect(data.state).toBe("withdrawn");
        expect(data.execCursor).toBeUndefined();
      }
    }
  );

  test("並行互斥的 10 個種子兩種結果都出現過（確認測試真的有交錯）", () => {
    expect([...observedWinners].sort()).toEqual(["cancel", "exec"]);
  });

  test("租約中的排程：取消遇到有效租約回 CANCEL_LEASED", async () => {
    const env = makeEnv({
      request: makeRecord({
        execCursor: "step1_lockout",
        leaseUntil: NOW + MINUTE_MS,
      }),
      user: { displayName: "Alice" },
    });
    const before = env.db.snapshot(REQUEST_PATH).data();

    await expect(callCancel(env.handler)).rejects.toMatchObject({
      code: "failed-precondition",
      message: ERROR_CODES.CANCEL_LEASED,
    });
    expect(env.db.snapshot(REQUEST_PATH).data()).toEqual(before);
  });

  test("取消持有租約時執行器回 leased，游標不變", async () => {
    const env = makeEnv({
      request: makeRecord({
        execCursor: "step2_wait",
        lockoutDoneAt: NOW - 65 * MINUTE_MS,
        lockoutRestore: makeRestoreSnapshot(),
      }),
      authUser: { disabled: true, customClaims: null },
      hasGrants: true,
      grants: { permissions: ["event.create"], enabled: true },
      user: { displayName: "Alice" },
    });
    const ref = env.db.collection("accountDeletionRequests").doc(UID);

    let execResult = null;
    let cursorDuring = null;
    env.auth.setCustomUserClaims.mockImplementationOnce(async () => {
      execResult = await env.executor(ref);
      cursorDuring = env.db.snapshot(REQUEST_PATH).data().execCursor;
    });

    const result = await callCancel(env.handler);

    expect(execResult).toBe(EXEC_OUTCOMES.LEASED);
    expect(cursorDuring).toBe("step2_wait");
    expect(result.cancelled).toBe(true);
  });

  test.each([
    ["缺少", {}],
    ["bogus", { reasonCode: "bogus" }],
    ["toString", { reasonCode: "toString" }],
  ])("執行前取消 reasonCode %s 回 CANCEL_REASON_INVALID 且文件不變", async (_label, extra) => {
    const env = makeEnv({
      request: makeRecord({
        state: "awaiting_confirmation",
        executionStartedAt: null,
        summaryHash: "c".repeat(64),
        summaryIssuedAt: NOW - MINUTE_MS,
      }),
      user: { displayName: "Alice" },
    });
    const before = env.db.snapshot(REQUEST_PATH).data();

    await expect(callCancel(env.handler, "super_admin", extra)).rejects.toMatchObject({
      code: "invalid-argument",
      message: ERROR_CODES.CANCEL_REASON_INVALID,
    });
    expect(env.db.snapshot(REQUEST_PATH).data()).toEqual(before);
  });

  test("執行前取消移除本案 submitStamp 且不動每日計數", async () => {
    const requestedAt = NOW - 2 * DAY_MS;
    const env = makeEnv({
      request: makeRecord({
        state: "cooling_off",
        requestedAt,
        executionStartedAt: null,
        summaryHash: null,
        summaryIssuedAt: null,
        submitStamps: [NOW - DAY_MS, requestedAt],
      }),
      user: { displayName: "Alice" },
    });
    env.db.setByPath("accountDeletionLimits/daily-20261220", { count: 5 });

    const result = await callCancel(env.handler, "super_admin", { reasonCode: "system_error" });

    expect(result.cancelled).toBe(true);
    const data = env.db.snapshot(REQUEST_PATH).data();
    expect(data.submitStamps).toEqual([NOW - DAY_MS]);
    expect(env.db.snapshot("accountDeletionLimits/daily-20261220").data()).toEqual({ count: 5 });
  });

  test("總開關關閉時 cancel 仍成功，dryRun 回 ACCOUNT_DELETION_DISABLED", async () => {
    const env = makeEnv({
      request: makeRecord({
        state: "awaiting_confirmation",
        executionStartedAt: null,
        summaryHash: "c".repeat(64),
        summaryIssuedAt: NOW - MINUTE_MS,
      }),
      user: { displayName: "Alice" },
    });
    env.db.setByPath(CONFIG_PATH, { enabled: false });

    const result = await callCancel(env.handler, "super_admin", { reasonCode: "duplicate_case" });
    expect(result.cancelled).toBe(true);

    await expect(env.handler({
      auth: { uid: CALLER_UID, token: { role: "super_admin" } },
      data: { action: "dryRun", caseId: CASE_ID },
    })).rejects.toMatchObject({
      code: "failed-precondition",
      message: ERROR_CODES.ACCOUNT_DELETION_DISABLED,
    });
  });

  test("租約寬限：過期 5 分鐘仍視為租約中，過期 11 分鐘可取消", async () => {
    const requestBase = makeRecord({
      execCursor: "step2_wait",
      lockoutDoneAt: NOW - HOUR_MS,
      lockoutRestore: makeRestoreSnapshot({
        grantsExists: false,
        grantsData: null,
      }),
    });
    const blockedEnv = makeEnv({
      request: { ...requestBase, leaseUntil: NOW - 5 * MINUTE_MS },
      authUser: { disabled: true, customClaims: null },
      hasGrants: false,
      user: { displayName: "Alice" },
    });
    const before = blockedEnv.db.snapshot(REQUEST_PATH).data();
    await expect(callCancel(blockedEnv.handler)).rejects.toMatchObject({
      code: "failed-precondition",
      message: ERROR_CODES.CANCEL_LEASED,
    });
    expect(blockedEnv.db.snapshot(REQUEST_PATH).data()).toEqual(before);

    const allowedEnv = makeEnv({
      request: { ...requestBase, leaseUntil: NOW - 11 * MINUTE_MS },
      authUser: { disabled: true, customClaims: null },
      hasGrants: false,
      user: { displayName: "Alice" },
    });
    const result = await callCancel(allowedEnv.handler);
    expect(result.cancelled).toBe(true);
    expect(allowedEnv.auth.users.get(UID)).toEqual({ disabled: false, customClaims: { role: "coach" } });
  });

  test("需人工（manualFrom executing）可取消並還原", async () => {
    const env = makeEnv({
      request: makeRecord({
        state: "manual_review",
        manualFrom: "executing",
        execCursor: "step2_wait",
        lockoutDoneAt: NOW - HOUR_MS,
        lockoutRestore: makeRestoreSnapshot({
          disabled: false,
          customClaims: { role: "coach" },
          grantsExists: false,
          grantsData: null,
        }),
      }),
      authUser: { disabled: true, customClaims: null },
      hasGrants: false,
      user: { displayName: "Alice", accountDeletionExecuting: true },
    });

    const result = await callCancel(env.handler);

    expect(result).toMatchObject({
      cancelled: true,
      state: "withdrawn",
      restored: true,
    });
    const data = env.db.snapshot(REQUEST_PATH).data();
    expect(data.state).toBe("withdrawn");
    expect(data.withdrawnBy).toBe("owner");
    expect(data.manualFrom).toBeNull();
    expect(Object.prototype.hasOwnProperty.call(data, "cancelBlockedReason")).toBe(false);
    expect(env.auth.users.get(UID)).toEqual({ disabled: false, customClaims: { role: "coach" } });
    expect(env.db.store.has(GRANTS_PATH)).toBe(false);
    const userData = env.db.snapshot(USER_PATH).data();
    expect(Object.prototype.hasOwnProperty.call(userData, "accountDeletionExecuting")).toBe(false);
  });

  test.each([
    ["version 2 快照", { execCursor: "step2_wait", lockoutDoneAt: NOW - HOUR_MS, lockoutRestore: { ...makeRestoreSnapshot(), version: 2 } }],
  ])("需人工取消快照無效（%s）時不改文件並回 restore_snapshot_invalid", async (_label, overrides) => {
    const env = makeEnv({
      request: makeRecord({
        state: "manual_review",
        manualFrom: "executing",
        ...overrides,
      }),
      authUser: { disabled: true, customClaims: null },
      hasGrants: false,
      user: { displayName: "Alice" },
    });
    const before = env.db.snapshot(REQUEST_PATH).data();

    const result = await callCancel(env.handler);

    expect(result).toMatchObject({
      cancelled: false,
      reason: "restore_snapshot_invalid",
      state: "manual_review",
    });
    expect(env.db.snapshot(REQUEST_PATH).data()).toEqual(before);
    expect(env.logger.error).toHaveBeenCalledWith(
      "[accountDeletionAdmin] cancel blocked: restore snapshot invalid",
      { caseId: CASE_ID },
    );
    expect(env.auth.updateUser).not.toHaveBeenCalled();
  });

  test("需人工但 execCursor step3_ready 回 CANCEL_TOO_LATE", async () => {
    const env = makeEnv({
      request: makeRecord({
        state: "manual_review",
        manualFrom: "executing",
        execCursor: "step3_ready",
        lockoutRestore: makeRestoreSnapshot(),
      }),
      authUser: { disabled: true, customClaims: null },
      hasGrants: false,
      user: { displayName: "Alice" },
    });

    await expect(callCancel(env.handler)).rejects.toMatchObject({
      code: "failed-precondition",
      message: ERROR_CODES.CANCEL_TOO_LATE,
    });
  });

  test("需人工取消還原失敗時維持 manual_review 並記 restore_failed", async () => {
    const env = makeEnv({
      request: makeRecord({
        state: "manual_review",
        manualFrom: "executing",
        execCursor: "step2_wait",
        lockoutDoneAt: NOW - HOUR_MS,
        lockoutRestore: makeRestoreSnapshot({
          grantsExists: false,
          grantsData: null,
        }),
      }),
      authUser: { disabled: true, customClaims: null },
      hasGrants: false,
      user: { displayName: "Alice" },
    });
    env.auth.injectError("setCustomUserClaims", { code: "auth/internal-error" });

    const result = await callCancel(env.handler);

    expect(result).toMatchObject({
      cancelled: false,
      reason: "restore_failed",
      state: "manual_review",
    });
    const data = env.db.snapshot(REQUEST_PATH).data();
    expect(data.state).toBe("manual_review");
    expect(data.manualFrom).toBe("executing");
    expect(data.cancelBlockedReason).toBe("restore_failed");
    expect(Object.prototype.hasOwnProperty.call(data, "leaseUntil")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(data, "leaseHolder")).toBe(false);
    expect(env.auth.users.get(UID)).toEqual({ disabled: true, customClaims: null });
  });

  test.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])(
    "乙層遲到停用（種子 %i）：取消後執行器還原帳號",
    async (seed) => {
      const env = makeEnv({
        request: makeRecord({ execCursor: "step1_lockout" }),
        authUser: { disabled: false, customClaims: { role: "coach" } },
        hasGrants: true,
        grants: { permissions: ["event.create"], enabled: true },
        user: { displayName: "Alice", accountDeletionPending: true },
      });
      const ref = env.db.collection("accountDeletionRequests").doc(UID);
      let cancelResult = null;

      env.auth.updateUser.mockImplementationOnce(async () => {
        env.clock.now += 16 * MINUTE_MS;
        await waitSetImmediates(seed % 3);
        cancelResult = await callCancel(env.handler);
        await waitSetImmediates(seed % 3);
        env.auth.users.get(UID).disabled = true;
      });

      const execResult = await env.executor(ref);

      expect(execResult).toBe(EXEC_OUTCOMES.RACED);
      expect(cancelResult && cancelResult.cancelled).toBe(true);
      expect(env.db.snapshot(REQUEST_PATH).data().state).toBe("withdrawn");
      expect(env.auth.users.get(UID)).toEqual({ disabled: false, customClaims: { role: "coach" } });
      expect(env.db.snapshot(GRANTS_PATH).data()).toEqual({
        permissions: ["event.create"],
        enabled: true,
      });
      const userData = env.db.snapshot(USER_PATH).data();
      expect(Object.prototype.hasOwnProperty.call(userData, "accountDeletionExecuting")).toBe(false);
      const statsSnap = env.db.snapshot(`userAttendanceStatsQueue/${UID}`);
      const statsData = statsSnap.exists ? statsSnap.data() : {};
      expect(Object.prototype.hasOwnProperty.call(statsData, "accountDeletionHold")).toBe(false);
      const lateWarnCalls = env.logger.warn.mock.calls
        .filter((call) => call[0] === "[accountDeletionExecute] late lockout restored");
      expect(lateWarnCalls).toEqual([["[accountDeletionExecute] late lockout restored", { caseId: CASE_ID }]]);
    }
  );

  test("乙層 performLockout 失敗但申請已取消時仍還原", async () => {
    const env = makeEnv({
      request: makeRecord({ execCursor: "step1_lockout" }),
      authUser: { disabled: false, customClaims: { role: "coach" } },
      hasGrants: true,
      grants: { permissions: ["event.create"], enabled: true },
      user: { displayName: "Alice", accountDeletionPending: true },
    });
    const ref = env.db.collection("accountDeletionRequests").doc(UID);
    let cancelResult = null;

    env.auth.updateUser.mockImplementationOnce(async () => {
      env.clock.now += 16 * MINUTE_MS;
      await waitSetImmediates(1);
      cancelResult = await callCancel(env.handler);
      throw { code: "auth/internal-error" };
    });

    const execResult = await env.executor(ref);

    expect(execResult).toBe(EXEC_OUTCOMES.FAILED);
    expect(cancelResult && cancelResult.cancelled).toBe(true);
    expect(env.db.snapshot(REQUEST_PATH).data().state).toBe("withdrawn");
    expect(env.auth.users.get(UID)).toEqual({ disabled: false, customClaims: { role: "coach" } });
    expect(env.db.snapshot(GRANTS_PATH).data()).toEqual({
      permissions: ["event.create"],
      enabled: true,
    });
  });

  test("乙層遲到停用情境的 logger 呼叫不含 uid", async () => {
    const env = makeEnv({
      request: makeRecord({ execCursor: "step1_lockout" }),
      authUser: { disabled: false, customClaims: { role: "coach" } },
      hasGrants: true,
      grants: { permissions: ["event.create"], enabled: true },
      user: { displayName: "Alice", accountDeletionPending: true },
    });
    const ref = env.db.collection("accountDeletionRequests").doc(UID);
    let cancelResult = null;

    env.auth.updateUser.mockImplementationOnce(async () => {
      env.clock.now += 16 * MINUTE_MS;
      await waitSetImmediates(1);
      cancelResult = await callCancel(env.handler);
      env.auth.users.get(UID).disabled = true;
    });

    const execResult = await env.executor(ref);
    expect(execResult).toBe(EXEC_OUTCOMES.RACED);
    expect(cancelResult && cancelResult.cancelled).toBe(true);

    const calls = [
      ...env.logger.info.mock.calls,
      ...env.logger.warn.mock.calls,
      ...env.logger.error.mock.calls,
    ];
    expect(JSON.stringify(calls)).not.toContain(UID);
  });

  test("執行中取消（§3.1766）移除本案 submitStamp、保留其他戳記，每日計數不動", async () => {
    const request = makeRecord({ submitStamps: [NOW - 10 * DAY_MS, NOW - DAY_MS] });
    const env = makeEnv({
      request,
      authUser: { disabled: false, customClaims: null },
      user: { displayName: "Alice" },
    });
    env.db.setByPath("accountDeletionLimits/daily-20261220", { count: 7 });

    const result = await callCancel(env.handler);

    expect(result.cancelled).toBe(true);
    expect(env.db.snapshot(REQUEST_PATH).data().submitStamps).toEqual([NOW - DAY_MS]);
    expect(env.db.snapshot("accountDeletionLimits/daily-20261220").data()).toEqual({ count: 7 });
  });

  test.each([
    ["revokeRefreshTokens"],
    ["setCustomUserClaims"],
  ])("步驟 ① 在 %s 失敗、統計封鎖標記尚未設上時，取消仍成功且標記移除冪等（§3.1766）", async (method) => {
    const env = makeEnv({
      request: makeRecord({ execCursor: "step1_lockout" }),
      authUser: { disabled: false, customClaims: { role: "coach" } },
      hasGrants: true,
      grants: { permissions: ["event.create"], enabled: true },
      user: { displayName: "Alice", accountDeletionPending: true },
    });
    const ref = env.db.collection("accountDeletionRequests").doc(UID);
    env.auth.injectError(method, { code: "auth/internal-error" });

    expect(await env.executor(ref)).toBe(EXEC_OUTCOMES.FAILED);
    const failed = env.db.snapshot(REQUEST_PATH).data();
    expect(failed.state).toBe("manual_review");
    expect(failed.manualFrom).toBe("executing");
    expect(env.db.store.has(`userAttendanceStatsQueue/${UID}`)).toBe(false);

    env.clock.now += MINUTE_MS;
    const result = await callCancel(env.handler);

    expect(result).toMatchObject({ cancelled: true, state: "withdrawn", restored: true });
    expect(env.auth.users.get(UID)).toEqual({ disabled: false, customClaims: { role: "coach" } });
    expect(env.db.snapshot(GRANTS_PATH).data()).toEqual({ permissions: ["event.create"], enabled: true });
    const queue = env.db.snapshot(`userAttendanceStatsQueue/${UID}`).data();
    expect(queue).not.toHaveProperty("accountDeletionHold");
    expect(queue.lastReason).toBe("account_deletion_cancelled");
    const holdErrors = env.logger.error.mock.calls
      .filter((call) => call[0] === "[accountDeletionAdmin] cancel stats hold release failed");
    expect(holdErrors).toEqual([]);
  });

  test.each([
    ["step1_lockout", { execCursor: "step1_lockout" }],
    ["step2_wait", { execCursor: "step2_wait", lockoutDoneAt: NOW - HOUR_MS }],
  ])("需人工沒有快照（%s）→ CANCEL_NO_SNAPSHOT、文件不變、logger.error（§3.1767）", async (_label, overrides) => {
    const env = makeEnv({
      request: makeRecord({ state: "manual_review", manualFrom: "executing", ...overrides }),
      authUser: { disabled: false, customClaims: null },
      user: { displayName: "Alice" },
    });
    const before = env.db.snapshot(REQUEST_PATH).data();

    await expect(callCancel(env.handler)).rejects.toMatchObject({
      code: "failed-precondition",
      message: ERROR_CODES.CANCEL_NO_SNAPSHOT,
    });
    expect(env.db.snapshot(REQUEST_PATH).data()).toEqual(before);
    expect(env.logger.error).toHaveBeenCalledWith(
      "[accountDeletionAdmin] cancel blocked: restore snapshot missing",
      { caseId: CASE_ID },
    );
    expect(env.auth.updateUser).not.toHaveBeenCalled();
  });

  test("沒有快照的需人工：取消被拒 → 續跑步驟 ① 重新擷取快照 → 取消成功、帳號還原（§3.1767）", async () => {
    const { transition, RECORD_KEYS } = require("../../functions/account-deletion-state");
    const env = makeEnv({
      request: makeRecord({ execCursor: "step1_lockout" }),
      authUser: { disabled: false, customClaims: { role: "coach" } },
      hasGrants: true,
      grants: { permissions: ["event.create"], enabled: true },
      user: { displayName: "Alice", accountDeletionPending: true },
    });
    const ref = env.db.collection("accountDeletionRequests").doc(UID);

    // 步驟 ① 擷取快照就失敗：轉需人工、沒有快照、帳號未被動到
    env.auth.injectError("getUser", { code: "auth/internal-error" });
    expect(await env.executor(ref)).toBe(EXEC_OUTCOMES.FAILED);
    let data = env.db.snapshot(REQUEST_PATH).data();
    expect(data.state).toBe("manual_review");
    expect(data.lockoutRestore).toBeUndefined();

    await expect(callCancel(env.handler)).rejects.toMatchObject({ message: ERROR_CODES.CANCEL_NO_SNAPSHOT });

    // 人工作業：續跑（manual_resume 回 executing），排程重跑步驟 ① 重新擷取快照
    const record = {};
    for (const key of RECORD_KEYS) record[key] = data[key];
    env.clock.now += MINUTE_MS;
    const resumed = transition({ record, event: { type: "manual_resume" }, nowMs: env.clock.now });
    expect(resumed.ok).toBe(true);
    await env.db.collection("accountDeletionRequests").doc(UID).update(resumed.record);
    expect(await env.executor(ref)).toBe(EXEC_OUTCOMES.LOCKOUT_DONE);
    data = env.db.snapshot(REQUEST_PATH).data();
    expect(data.lockoutRestore).toMatchObject({ authExists: true, disabled: false, customClaims: { role: "coach" } });

    env.clock.now += MINUTE_MS;
    const result = await callCancel(env.handler, "super_admin", { reasonCode: "user_request_via_support" });
    expect(result).toMatchObject({ cancelled: true, state: "withdrawn", restored: true });
    expect(env.auth.users.get(UID)).toEqual({ disabled: false, customClaims: { role: "coach" } });
    expect(env.db.snapshot(GRANTS_PATH).data()).toEqual({ permissions: ["event.create"], enabled: true });
  });

  test.each([
    ["執行前", { state: "awaiting_confirmation", executionStartedAt: null, summaryHash: "c".repeat(64), summaryIssuedAt: NOW - MINUTE_MS }],
    ["執行中", { execCursor: "step2_wait", lockoutDoneAt: NOW - HOUR_MS, lockoutRestore: makeRestoreSnapshot() }],
    ["需人工", { state: "manual_review", manualFrom: "executing", execCursor: "step2_wait", lockoutDoneAt: NOW - HOUR_MS, lockoutRestore: makeRestoreSnapshot() }],
  ])("%s取消：缺原因代碼被拒；帶原因時稽核欄位一致（§3.1767）", async (_label, overrides) => {
    const env = makeEnv({
      request: makeRecord(overrides),
      authUser: { disabled: true, customClaims: null },
      user: { displayName: "Alice" },
    });
    const before = env.db.snapshot(REQUEST_PATH).data();
    await expect(callCancel(env.handler, "super_admin", {})).rejects.toMatchObject({
      code: "invalid-argument",
      message: ERROR_CODES.CANCEL_REASON_INVALID,
    });
    expect(env.db.snapshot(REQUEST_PATH).data()).toEqual(before);

    const result = await callCancel(env.handler, "super_admin", { reasonCode: "legal_obligation" });
    expect(result.cancelled).toBe(true);
    expect(env.db.snapshot(REQUEST_PATH).data().cancelReasonCode).toBe("legal_obligation");
    const success = env.writeAudit.mock.calls.filter((call) => call[0].result === "success");
    expect(success).toHaveLength(1);
    expect(success[0][0].meta).toEqual({
      reasonCode: "legal_obligation",
      statusFrom: before.state,
      statusTo: "withdrawn",
      actorUid: CALLER_UID,
      cancelledAt: NOW,
    });
  });

  test("甲層寬限必須大於排程 timeout，且租約＋寬限也大於 timeout（§3.1767，數字取自程式常數）", () => {
    const { CANCEL_LEASE_GRACE_MS } = require("../../functions/account-deletion-admin");
    const { EXEC_LEASE_MS } = require("../../functions/account-deletion-execute");
    const { ACCOUNT_DELETION_TICK_OPTIONS } = require("../../functions/account-deletion-tick");
    const tickTimeoutMs = ACCOUNT_DELETION_TICK_OPTIONS.timeoutSeconds * 1000;
    expect(Number.isFinite(tickTimeoutMs)).toBe(true);
    expect(CANCEL_LEASE_GRACE_MS).toBeGreaterThan(tickTimeoutMs);
    expect(EXEC_LEASE_MS + CANCEL_LEASE_GRACE_MS).toBeGreaterThan(tickTimeoutMs);
  });

  test("logger 所有呼叫參數不含 uid", async () => {
    const successEnv = makeEnv({
      request: makeRecord(),
      authUser: { disabled: false, customClaims: { role: "coach" } },
      hasGrants: true,
      grants: { permissions: ["event.create"], enabled: true },
      user: { displayName: "Alice", accountDeletionPending: true },
    });
    const ref = successEnv.db.collection("accountDeletionRequests").doc(UID);
    await successEnv.executor(ref);
    successEnv.clock.now += MINUTE_MS;
    await callCancel(successEnv.handler);

    const failureEnv = makeEnv({
      request: makeRecord({
        execCursor: "step2_wait",
        lockoutDoneAt: NOW - MINUTE_MS,
        lockoutRestore: makeRestoreSnapshot(),
      }),
      authUser: { disabled: true, customClaims: null },
      hasGrants: false,
      user: { displayName: "Alice" },
    });
    failureEnv.auth.injectError("setCustomUserClaims", { code: "auth/internal-error" });
    await callCancel(failureEnv.handler);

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
});
