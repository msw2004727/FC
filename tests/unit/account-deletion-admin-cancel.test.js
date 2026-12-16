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
        // §3.1805：tick 改成 executing 單獨查詢後，其他狀態的 in 查詢不得再撿到 executing
        if (filter.op === "in" && !(Array.isArray(filter.value) && filter.value.includes(rawData[filter.field]))) {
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

  const cpDb = new FakeFirestore();
  if (options.cpOwner === null) {
    // 不放白名單文件
  } else if (options.cpOwner !== undefined) {
    cpDb.setByPath("cpOwnerConfig/removal", options.cpOwner);
  } else {
    cpDb.setByPath("cpOwnerConfig/removal", { uids: [CALLER_UID] });
  }

  let allowlistReadCount = 0;
  const cpDbForHandler = {
    collection(name) {
      const realColl = cpDb.collection(name);
      return {
        doc(id) {
          const realDoc = realColl.doc(id);
          if (name === "cpOwnerConfig" && id === "removal") {
            return {
              get: () => {
                allowlistReadCount += 1;
                if (options.cpReadError) {
                  return Promise.reject(Object.assign(new Error("boom U_TEST_alice001"), { code: "unavailable" }));
                }
                return realDoc.get();
              },
            };
          }
          return realDoc;
        },
      };
    },
  };

  const getFirestoreMock = jest.fn((id) => {
    if (id !== "asia-main") throw new Error("wrong database");
    return cpDbForHandler;
  });

  const executor = createAccountDeletionExecutor({
    db,
    authAdmin: auth,
    FieldValue,
    logger,
    now: () => clock.now,
  });

  const handlerDeps = {
    db,
    FieldPath: { documentId: () => "__name__" },
    HttpsError: FakeHttpsError,
    logger,
    getStorage: () => ({}),
    getAuth: () => auth,
    getCallerRole: async (req) => req.auth.token.role,
    getUserRole: async () => "user",
    getFirestore: getFirestoreMock,
    FieldValue,
    writeAudit,
    now: () => clock.now,
    loadTable: () => loadLocationTable(),
  };
  if (typeof options.executeOne === "function") {
    handlerDeps.executeOne = options.executeOne;
  }
  const handler = createAccountDeletionAdminHandler(handlerDeps);

  return {
    db,
    auth,
    logger,
    clock,
    writeAudit,
    executor,
    handler,
    cpDb,
    getFirestoreMock,
    allowlistReads: () => allowlistReadCount,
  };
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

const { createAccountDeletionTickHandler } = require("../../functions/account-deletion-tick");

function callResume(handler, role = "super_admin", extra = { reasonCode: "system_error" }) {
  return handler({
    auth: { uid: CALLER_UID, token: { role } },
    data: { action: "resume", caseId: CASE_ID, ...extra },
  });
}

function makeManual(overrides = {}) {
  return makeRecord({ state: "manual_review", manualFrom: "executing", cancelBlockedReason: "x", ...overrides });
}

describe("account-deletion-admin resume（卡 G，顧問 §3.1771）", () => {
  test("步驟 ① 沒有快照、開關開：續跑當場跑完步驟 ① 並寫入稽核", async () => {
    const env = makeEnv({
      request: makeManual({ execCursor: "step1_lockout" }),
      authUser: { disabled: false, customClaims: { role: "coach" } },
      hasGrants: true,
      grants: { permissions: ["event.create"], enabled: true },
      user: { displayName: "Alice", accountDeletionPending: true },
    });
    const before = env.db.snapshot(REQUEST_PATH).data();
    const result = await callResume(env.handler);
    expect(result).toMatchObject({
      resumed: true,
      resumeCursor: "step1_lockout",
      execOutcome: EXEC_OUTCOMES.LOCKOUT_DONE,
      state: "executing",
      execCursor: "step2_wait",
      cancellable: true,
    });
    expect(env.auth.users.get(UID).disabled).toBe(true);
    const data = env.db.snapshot(REQUEST_PATH).data();
    expect(data.resumedBy).toBe(CALLER_UID);
    expect(data.resumedAt).toBe(NOW);
    expect(data.resumeReasonCode).toBe("system_error");
    expect(data.resumeCursor).toBe("step1_lockout");
    expect(data.cancelBlockedReason).toBeUndefined();
    expect(data.requestedAt).toBe(before.requestedAt);
    expect(data.executionStartedAt).toBe(before.executionStartedAt);
    expect(data.lockoutRestore).toBeDefined();
    const success = env.writeAudit.mock.calls.filter((call) => call[0].result === "success");
    expect(success).toHaveLength(1);
    expect(success[0][0].meta).toEqual({
      reasonCode: "system_error",
      statusFrom: "manual_review",
      statusTo: "executing",
      actorUid: CALLER_UID,
      resumedAt: NOW,
      resumeCursor: "step1_lockout",
    });
  });

  test("總開關關閉的唯一例外：步驟 ① 無快照可續跑，排程停用，之後可取消還原", async () => {
    const env = makeEnv({
      request: makeManual({ execCursor: "step1_lockout" }),
      authUser: { disabled: false, customClaims: { role: "coach" } },
      hasGrants: true,
      grants: { permissions: ["event.create"], enabled: true },
      user: { displayName: "Alice", accountDeletionPending: true },
    });
    env.db.setByPath(CONFIG_PATH, { enabled: false });

    const result = await callResume(env.handler);
    expect(result).toMatchObject({
      execOutcome: EXEC_OUTCOMES.LOCKOUT_DONE,
      execCursor: "step2_wait",
      cancellable: true,
    });

    env.clock.now += 2 * HOUR_MS;
    const before = env.db.snapshot(REQUEST_PATH).data();
    const tick = createAccountDeletionTickHandler({
      db: env.db,
      FieldPath: { documentId: () => "__name__" },
      logger: env.logger,
      now: () => env.clock.now,
      executeOne: env.executor,
      loadTable: () => loadLocationTable(),
      collectSnapshot: async () => ({ counts: {} }),
    });
    const tickResult = await tick();
    expect(tickResult).toEqual({ skipped: "disabled", restore: {} });
    expect(env.db.snapshot(REQUEST_PATH).data()).toEqual(before);

    const cancelled = await callCancel(env.handler);
    expect(cancelled).toMatchObject({ cancelled: true, state: "withdrawn", restored: true });
    expect(env.auth.users.get(UID)).toEqual({ disabled: false, customClaims: { role: "coach" } });
    expect(env.db.snapshot(GRANTS_PATH).data()).toEqual({ permissions: ["event.create"], enabled: true });
  });

  test.each([
    ["步驟 ① 已有快照", { execCursor: "step1_lockout", lockoutRestore: makeRestoreSnapshot() }],
    ["步驟 ②", { execCursor: "step2_wait", lockoutDoneAt: NOW - HOUR_MS, lockoutRestore: makeRestoreSnapshot() }],
    ["步驟 ③", { execCursor: "step3_ready", lockoutDoneAt: NOW - HOUR_MS, lockoutRestore: makeRestoreSnapshot() }],
  ])("總開關關閉時，%s 一律拒絕且文件不變", async (_label, overrides) => {
    const env = makeEnv({
      request: makeManual(overrides),
      authUser: { disabled: false, customClaims: { role: "coach" } },
    });
    env.db.setByPath(CONFIG_PATH, { enabled: false });
    const before = env.db.snapshot(REQUEST_PATH).data();

    await expect(callResume(env.handler)).rejects.toMatchObject({
      code: "failed-precondition",
      message: ERROR_CODES.ACCOUNT_DELETION_DISABLED,
    });
    expect(env.db.snapshot(REQUEST_PATH).data()).toEqual(before);
    expect(env.auth.updateUser).not.toHaveBeenCalled();
  });

  test("開關開、步驟 ② 有快照：續跑成功但不呼叫 Auth", async () => {
    const env = makeEnv({
      request: makeManual({
        execCursor: "step2_wait",
        lockoutDoneAt: NOW - HOUR_MS,
        lockoutRestore: makeRestoreSnapshot(),
      }),
      authUser: { disabled: true, customClaims: null },
    });
    const result = await callResume(env.handler);
    expect(result).toMatchObject({
      resumed: true,
      execOutcome: null,
      state: "executing",
      execCursor: "step2_wait",
      cancellable: true,
    });
    expect(env.auth.updateUser).not.toHaveBeenCalled();
    expect(env.db.snapshot(REQUEST_PATH).data().lockoutDoneAt).toBe(NOW - HOUR_MS);
  });

  // 顧問 §3.1903：取消失敗或中斷過的案件可能解鎖過又鎖回，續跑步驟 ② 要從續跑當下重新等滿 65 分鐘
  test.each([
    ["cancel_interrupted", { cancelBlockedReason: "cancel_interrupted" }],
    ["restore_failed", { cancelBlockedReason: "restore_failed" }],
    ["cancel_commit_failed", { cancelBlockedReason: "cancel_commit_failed" }],
    ["lockUncertain", { cancelBlockedReason: "x", lockUncertain: true }],
  ])("步驟 ② 續跑（%s）：重設 lockoutDoneAt、刪 drainedAt，下一輪排程不得直接進步驟 ③", async (_label, extra) => {
    const env = makeEnv({
      request: makeManual({
        execCursor: "step2_wait",
        lockoutDoneAt: NOW - 2 * HOUR_MS,
        drainedAt: NOW - HOUR_MS,
        lockoutRestore: makeRestoreSnapshot(),
        ...extra,
      }),
      authUser: { disabled: true, customClaims: null },
    });
    const result = await callResume(env.handler);
    expect(result).toMatchObject({ resumed: true, state: "executing", execCursor: "step2_wait" });
    let data = env.db.snapshot(REQUEST_PATH).data();
    expect(data.lockoutDoneAt).toBe(NOW);
    expect(Object.prototype.hasOwnProperty.call(data, "drainedAt")).toBe(false);

    const ref = env.db.collection("accountDeletionRequests").doc(UID);
    env.clock.now += 15 * MINUTE_MS;
    await expect(env.executor(ref)).resolves.toBe(EXEC_OUTCOMES.WAITING);
    data = env.db.snapshot(REQUEST_PATH).data();
    expect(data.execCursor).toBe("step2_wait");

    env.clock.now += 51 * MINUTE_MS;
    await expect(env.executor(ref)).resolves.toBe(EXEC_OUTCOMES.DRAINED);
    expect(env.db.snapshot(REQUEST_PATH).data().execCursor).toBe("step3_ready");
  });

  test("步驟 ② 續跑（其他原因、沒有 lockUncertain）：lockoutDoneAt 不變，已等滿就直接進步驟 ③", async () => {
    const env = makeEnv({
      request: makeManual({
        execCursor: "step2_wait",
        lockoutDoneAt: NOW - 2 * HOUR_MS,
        lockoutRestore: makeRestoreSnapshot(),
      }),
      authUser: { disabled: true, customClaims: null },
    });
    await callResume(env.handler);
    expect(env.db.snapshot(REQUEST_PATH).data().lockoutDoneAt).toBe(NOW - 2 * HOUR_MS);
    const ref = env.db.collection("accountDeletionRequests").doc(UID);
    await expect(env.executor(ref)).resolves.toBe(EXEC_OUTCOMES.DRAINED);
  });

  test("開關開、步驟 ③：續跑成功但不可取消，取消回 CANCEL_TOO_LATE", async () => {
    const env = makeEnv({
      request: makeManual({
        execCursor: "step3_ready",
        lockoutDoneAt: NOW - HOUR_MS,
        lockoutRestore: makeRestoreSnapshot(),
        drainedAt: NOW - MINUTE_MS,
      }),
      authUser: { disabled: true, customClaims: null },
    });
    const result = await callResume(env.handler);
    expect(result).toMatchObject({ resumed: true, execOutcome: null, cancellable: false });

    const before = env.db.snapshot(REQUEST_PATH).data();
    await expect(callCancel(env.handler)).rejects.toMatchObject({
      code: "failed-precondition",
      message: ERROR_CODES.CANCEL_TOO_LATE,
    });
    expect(env.db.snapshot(REQUEST_PATH).data()).toEqual(before);
  });

  test.each([
    ["admin 角色", "admin", { reasonCode: "system_error" }, "permission-denied", ERROR_CODES.OWNER_ONLY],
    ["缺原因代碼", "super_admin", {}, "invalid-argument", ERROR_CODES.RESUME_REASON_INVALID],
    ["原因代碼無效", "super_admin", { reasonCode: "bogus" }, "invalid-argument", ERROR_CODES.RESUME_REASON_INVALID],
  ])("%s：拒絕且文件不變", async (_label, role, extra, code, message) => {
    const env = makeEnv({ request: makeManual({ execCursor: "step1_lockout" }) });
    const before = env.db.snapshot(REQUEST_PATH).data();
    await expect(callResume(env.handler, role, extra)).rejects.toMatchObject({ code, message });
    expect(env.db.snapshot(REQUEST_PATH).data()).toEqual(before);
  });

  test.each([
    ["執行中非需人工", () => makeRecord({ execCursor: "step1_lockout" })],
    ["需人工來自待處理職務", () => {
      const r = makeRecord({
        state: "manual_review",
        manualFrom: "pending_duties",
        executionStartedAt: null,
        execCursor: undefined,
      });
      delete r.execCursor;
      return r;
    }],
    ["已撤回", () => makeRecord({
      state: "withdrawn",
      withdrawnBy: "owner",
      executionStartedAt: null,
      summaryHash: null,
      summaryIssuedAt: null,
      manualFrom: null,
    })],
  ])("%s 狀態不符：RESUME_NOT_ALLOWED 且文件不變", async (_label, makeRequest) => {
    const env = makeEnv({ request: makeRequest() });
    const before = env.db.snapshot(REQUEST_PATH).data();
    await expect(callResume(env.handler)).rejects.toMatchObject({
      code: "failed-precondition",
      message: ERROR_CODES.RESUME_NOT_ALLOWED,
    });
    expect(env.db.snapshot(REQUEST_PATH).data()).toEqual(before);
  });

  test("租約寬限：5 分鐘前仍視為處理中，11 分鐘前可續跑且清除租約", async () => {
    const leasedEnv = makeEnv({
      request: makeManual({
        execCursor: "step2_wait",
        lockoutDoneAt: NOW - HOUR_MS,
        lockoutRestore: makeRestoreSnapshot(),
        leaseUntil: NOW - 5 * MINUTE_MS,
      }),
      authUser: { disabled: true, customClaims: null },
    });
    const before = leasedEnv.db.snapshot(REQUEST_PATH).data();
    await expect(callResume(leasedEnv.handler)).rejects.toMatchObject({
      code: "failed-precondition",
      message: ERROR_CODES.RESUME_LEASED,
    });
    expect(leasedEnv.db.snapshot(REQUEST_PATH).data()).toEqual(before);

    const staleEnv = makeEnv({
      request: makeManual({
        execCursor: "step2_wait",
        lockoutDoneAt: NOW - HOUR_MS,
        lockoutRestore: makeRestoreSnapshot(),
        leaseUntil: NOW - 11 * MINUTE_MS,
      }),
      authUser: { disabled: true, customClaims: null },
    });
    const result = await callResume(staleEnv.handler);
    expect(result.resumed).toBe(true);
    expect(staleEnv.db.snapshot(REQUEST_PATH).data().leaseUntil).toBeUndefined();
  });

  test.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])(
    "續跑 vs 排程（種子 %i）：恰好一邊完成步驟 ①",
    async (seed) => {
      const env = makeEnv({
        request: makeManual({ execCursor: "step1_lockout" }),
        authUser: { disabled: false, customClaims: { role: "coach" } },
        hasGrants: true,
        grants: { permissions: ["event.create"], enabled: true },
        user: { displayName: "Alice", accountDeletionPending: true },
      });
      const ref = env.db.collection("accountDeletionRequests").doc(UID);
      const execDelay = seed % 4;
      const resumeDelay = (seed * 3 + 1) % 4;

      const startExec = () => waitSetImmediates(execDelay).then(() => env.executor(ref));
      const startResume = () => waitSetImmediates(resumeDelay).then(() => callResume(env.handler));

      let resumePromise;
      let execPromise;
      if (seed % 2 === 0) {
        execPromise = startExec();
        resumePromise = startResume();
      } else {
        resumePromise = startResume();
        execPromise = startExec();
      }

      const [resumeSettled, execSettled] = await Promise.allSettled([resumePromise, execPromise]);
      expect(resumeSettled.status).toBe("fulfilled");
      const resumeResult = resumeSettled.value;
      expect(resumeResult.resumed).toBe(true);
      expect(execSettled.status).toBe("fulfilled");
      const execValue = execSettled.value;

      const lockoutCount = [resumeResult.execOutcome, execValue]
        .filter((v) => v === EXEC_OUTCOMES.LOCKOUT_DONE).length;
      expect(lockoutCount).toBe(1);

      const data = env.db.snapshot(REQUEST_PATH).data();
      expect(data.state).toBe("executing");
      expect(data.execCursor).toBe("step2_wait");
      expect(data.lockoutRestore).toBeDefined();
      expect(env.auth.users.get(UID).disabled).toBe(true);
    }
  );

  test.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])(
    "續跑 vs 取消（種子 %i）：取消成功且最終撤回",
    async (seed) => {
      const env = makeEnv({
        request: makeManual({
          execCursor: "step2_wait",
          lockoutDoneAt: NOW - HOUR_MS,
          lockoutRestore: makeRestoreSnapshot(),
        }),
        authUser: { disabled: true, customClaims: null },
        hasGrants: true,
        grants: { permissions: ["event.create"], enabled: true },
        user: { displayName: "Alice" },
      });
      const resumeDelay = seed % 4;
      const cancelDelay = (seed * 3 + 1) % 4;

      const startResume = () => waitSetImmediates(resumeDelay).then(() => callResume(env.handler));
      const startCancel = () => waitSetImmediates(cancelDelay).then(() => callCancel(env.handler));

      let resumePromise;
      let cancelPromise;
      if (seed % 2 === 0) {
        resumePromise = startResume();
        cancelPromise = startCancel();
      } else {
        cancelPromise = startCancel();
        resumePromise = startResume();
      }

      const [resumeSettled, cancelSettled] = await Promise.allSettled([resumePromise, cancelPromise]);
      expect(cancelSettled.status).toBe("fulfilled");
      expect(cancelSettled.value.cancelled).toBe(true);
      if (resumeSettled.status === "rejected") {
        expect([ERROR_CODES.RESUME_LEASED, ERROR_CODES.RESUME_NOT_ALLOWED])
          .toContain(resumeSettled.reason.message);
      } else {
        expect(resumeSettled.value.resumed).toBe(true);
      }

      const data = env.db.snapshot(REQUEST_PATH).data();
      expect(data.state).toBe("withdrawn");
      expect(data.leaseUntil).toBeUndefined();
      expect(env.auth.users.get(UID)).toEqual({ disabled: false, customClaims: { role: "coach" } });
    }
  );

  test("logger 不含 uid：續跑流程的 logger 與稽核參數皆不含目標 UID", async () => {
    const env1 = makeEnv({
      request: makeManual({ execCursor: "step1_lockout" }),
      authUser: { disabled: false, customClaims: { role: "coach" } },
      hasGrants: true,
      grants: { permissions: ["event.create"], enabled: true },
      user: { displayName: "Alice", accountDeletionPending: true },
    });
    await callResume(env1.handler);

    const env2 = makeEnv({
      request: makeManual({ execCursor: "step1_lockout" }),
      authUser: { disabled: false, customClaims: { role: "coach" } },
      hasGrants: true,
      grants: { permissions: ["event.create"], enabled: true },
      user: { displayName: "Alice", accountDeletionPending: true },
    });
    env2.db.setByPath(CONFIG_PATH, { enabled: false });
    await callResume(env2.handler);
    env2.clock.now += 2 * HOUR_MS;
    const tick = createAccountDeletionTickHandler({
      db: env2.db,
      FieldPath: { documentId: () => "__name__" },
      logger: env2.logger,
      now: () => env2.clock.now,
      executeOne: env2.executor,
      loadTable: () => loadLocationTable(),
      collectSnapshot: async () => ({ counts: {} }),
    });
    await tick();
    await callCancel(env2.handler);

    const calls = [
      ...env1.logger.info.mock.calls,
      ...env1.logger.warn.mock.calls,
      ...env1.logger.error.mock.calls,
      ...env2.logger.info.mock.calls,
      ...env2.logger.warn.mock.calls,
      ...env2.logger.error.mock.calls,
    ];
    expect(JSON.stringify(calls)).not.toContain(UID);

    const auditCalls = [
      ...env1.writeAudit.mock.calls,
      ...env2.writeAudit.mock.calls,
    ];
    expect(JSON.stringify(auditCalls)).not.toContain(UID);
  });
});

function snapshotAll(env) {
  return {
    main: [...env.db.store.entries()].map(([k, v]) => [k, structuredClone(v)]),
    cp: [...env.cpDb.store.entries()].map(([k, v]) => [k, structuredClone(v)]),
  };
}

function expectNoWrites(env, before) {
  expect(snapshotAll(env)).toEqual(before);
  expect(env.writeAudit).not.toHaveBeenCalled();
  expect(env.auth.updateUser).not.toHaveBeenCalled();
}

describe("T5 站長白名單（顧問 §3.1785）", () => {
  const rejectScenarios = [
    { label: "非 super_admin", role: "admin", envOptions: { cpOwner: { uids: [CALLER_UID] } }, expectZeroReads: true },
    { label: "文件不存在", role: "super_admin", envOptions: { cpOwner: null }, expectZeroReads: false },
    { label: "讀取失敗", role: "super_admin", envOptions: { cpReadError: true }, expectZeroReads: false },
    { label: "uids 不是陣列", role: "super_admin", envOptions: { cpOwner: { uids: CALLER_UID } }, expectZeroReads: false },
    { label: "呼叫者不在名單", role: "super_admin", envOptions: { cpOwner: { uids: ["someone-else"] } }, expectZeroReads: false },
  ];
  const rejectCases = [];
  for (const scenario of rejectScenarios) {
    rejectCases.push({
      ...scenario,
      action: "confirm",
      data: { action: "confirm", caseId: CASE_ID, summaryHash: "c".repeat(64) },
    });
    rejectCases.push({
      ...scenario,
      action: "resume",
      data: { action: "resume", caseId: CASE_ID, reasonCode: "system_error" },
    });
  }

  test.each(rejectCases)("拒絕情境：$label / $action", async (scenario) => {
    const env = makeEnv({
      request: makeManual({ execCursor: "step1_lockout" }),
      authUser: { disabled: false, customClaims: { role: "coach" } },
      ...scenario.envOptions,
    });
    const before = snapshotAll(env);
    await expect(env.handler({
      auth: { uid: CALLER_UID, token: { role: scenario.role } },
      data: scenario.data,
    })).rejects.toMatchObject({ code: "permission-denied", message: ERROR_CODES.OWNER_ONLY });
    expectNoWrites(env, before);
    if (scenario.expectZeroReads) {
      expect(env.allowlistReads()).toBe(0);
    }
  });

  test("讀取失敗時只記 action 與 code，不記 uid 與錯誤訊息", async () => {
    const env = makeEnv({
      request: makeManual({ execCursor: "step1_lockout" }),
      authUser: { disabled: false, customClaims: { role: "coach" } },
      cpReadError: true,
    });
    await expect(callResume(env.handler)).rejects.toMatchObject({
      code: "permission-denied",
      message: ERROR_CODES.OWNER_ONLY,
    });
    const errorCalls = env.logger.error.mock.calls.filter(([msg]) => msg === "[accountDeletionAdmin] owner allowlist read failed");
    expect(errorCalls.length).toBeGreaterThanOrEqual(1);
    expect(errorCalls[0][1]).toEqual({ action: "resume", code: "unavailable" });
    const allCalls = [
      ...env.logger.info.mock.calls,
      ...env.logger.warn.mock.calls,
      ...env.logger.error.mock.calls,
    ];
    expect(JSON.stringify(allCalls)).not.toContain(UID);
    expect(JSON.stringify(allCalls)).not.toContain("boom");
  });

  test("通過情境：白名單有呼叫者、開關開，resume 成功且讀一次白名單", async () => {
    const env = makeEnv({
      request: makeManual({ execCursor: "step1_lockout" }),
      authUser: { disabled: false, customClaims: { role: "coach" } },
      hasGrants: true,
      grants: { permissions: ["event.create"], enabled: true },
      user: { displayName: "Alice", accountDeletionPending: true },
    });
    const result = await callResume(env.handler);
    expect(result.resumed).toBe(true);
    expect(env.getFirestoreMock).toHaveBeenCalledWith("asia-main");
    expect(env.allowlistReads()).toBe(1);
  });

  test("不快取：同一個 env 連續兩次 resume 會讀兩次白名單", async () => {
    const env = makeEnv({
      request: makeManual({ execCursor: "step1_lockout" }),
      authUser: { disabled: false, customClaims: { role: "coach" } },
      hasGrants: true,
      grants: { permissions: ["event.create"], enabled: true },
      user: { displayName: "Alice", accountDeletionPending: true },
    });
    await callResume(env.handler);
    await callResume(env.handler).catch(() => {});
    expect(env.allowlistReads()).toBe(2);
  });

  test("總開關關閉時 resume 例外路徑仍先經過白名單", async () => {
    const env = makeEnv({
      request: makeManual({ execCursor: "step1_lockout" }),
      cpOwner: { uids: ["someone-else"] },
    });
    env.db.setByPath("accountDeletionConfig/runtime", { enabled: false });
    const before = snapshotAll(env);
    await expect(callResume(env.handler)).rejects.toMatchObject({
      code: "permission-denied",
      message: ERROR_CODES.OWNER_ONLY,
    });
    expectNoWrites(env, before);
  });

  test("cancel 不讀白名單：名單不存在仍可取消", async () => {
    const env = makeEnv({
      request: makeRecord({
        state: "cooling_off",
        execCursor: undefined,
        executionStartedAt: null,
        summaryHash: null,
        summaryIssuedAt: null,
      }),
      cpOwner: null,
    });
    const result = await callCancel(env.handler);
    expect(result.cancelled).toBe(true);
    expect(env.getFirestoreMock).not.toHaveBeenCalled();
  });

  test("dryRun 不讀白名單：名單不存在不得以 OWNER_ONLY 被拒", async () => {
    const env = makeEnv({
      request: makeRecord({
        state: "cooling_off",
        execCursor: undefined,
        executionStartedAt: null,
        summaryHash: null,
        summaryIssuedAt: null,
      }),
      cpOwner: null,
    });
    try {
      await env.handler({
        auth: { uid: CALLER_UID, token: { role: "admin" } },
        data: { action: "dryRun", caseId: CASE_ID },
      });
    } catch (error) {
      expect(error.message).not.toBe(ERROR_CODES.OWNER_ONLY);
    }
    expect(env.getFirestoreMock).not.toHaveBeenCalled();
  });
});

describe("resume 回傳 cancellable（卡 H，顧問 §3.1785）", () => {
  test.each([
    ["cooling_off", "cooling_off"],
    ["pending_duties", "pending_duties"],
    ["awaiting_confirmation", "awaiting_confirmation"],
    ["manual_review", "manual_review"],
  ])("執行前狀態 %s 時 cancellable 為 true", async (state, expectedState) => {
    const raw = makeRecord({
      state,
      manualFrom: state === "manual_review" ? "pending_duties" : null,
      execCursor: undefined,
      executionStartedAt: null,
    });
    const preExecRecord = {};
    for (const [key, value] of Object.entries(raw)) {
      if (value !== undefined) preExecRecord[key] = value;
    }
    const env = makeEnv({
      request: makeManual({ execCursor: "step1_lockout" }),
      authUser: { disabled: false, customClaims: { role: "coach" } },
      hasGrants: true,
      grants: { permissions: ["event.create"], enabled: true },
      user: { displayName: "Alice", accountDeletionPending: true },
      executeOne: async (ref) => {
        await ref.set(preExecRecord);
        return "noop";
      },
    });
    const result = await callResume(env.handler);
    expect(result.resumed).toBe(true);
    expect(result.state).toBe(expectedState);
    expect(result.cancellable).toBe(true);
  });
});

describe("W7 manualStep 與步驟 ③ 續跑（顧問 §3.1773）", () => {
  const { toManualStepCode, MANUAL_STEP_CODES } = require("../../functions/account-deletion-execute");

  test("步驟 ① 擷取快照失敗：manualStep 為 step1_lockout，文件不記錯誤原文與 UID", async () => {
    const env = makeEnv({
      request: makeRecord({ execCursor: "step1_lockout" }),
      authUser: { disabled: false, customClaims: { role: "coach" } },
    });
    env.auth.injectError("getUser", { code: "auth/internal-error" });
    const ref = env.db.collection("accountDeletionRequests").doc(UID);
    const outcome = await env.executor(ref);
    expect(outcome).toBe(EXEC_OUTCOMES.FAILED);
    const data = env.db.snapshot(REQUEST_PATH).data();
    expect(data.state).toBe("manual_review");
    expect(data.manualFrom).toBe("executing");
    expect(data.manualStep).toBe("step1_lockout");
    const serialized = JSON.stringify(data);
    expect(serialized).not.toContain("internal-error");
    expect(serialized).not.toContain(UID);
  });

  test("步驟 ② lockoutDoneAt 不合法：manualStep 為 step2_wait", async () => {
    const env = makeEnv({
      request: makeRecord({
        execCursor: "step2_wait",
        lockoutDoneAt: "bad",
        lockoutRestore: makeRestoreSnapshot(),
      }),
    });
    const ref = env.db.collection("accountDeletionRequests").doc(UID);
    const outcome = await env.executor(ref);
    expect(outcome).toBe(EXEC_OUTCOMES.FAILED);
    const data = env.db.snapshot(REQUEST_PATH).data();
    expect(data.state).toBe("manual_review");
    expect(data.manualFrom).toBe("executing");
    expect(data.manualStep).toBe("step2_wait");
  });

  test("游標不合法：manualStep 為 cursor", async () => {
    const env = makeEnv({
      request: makeRecord({ execCursor: "bogus" }),
    });
    const ref = env.db.collection("accountDeletionRequests").doc(UID);
    const outcome = await env.executor(ref);
    expect(outcome).toBe(EXEC_OUTCOMES.FAILED);
    const data = env.db.snapshot(REQUEST_PATH).data();
    expect(data.state).toBe("manual_review");
    expect(data.manualFrom).toBe("executing");
    expect(data.manualStep).toBe("cursor");
  });

  test("toManualStepCode 白名單與凍結", () => {
    expect(toManualStepCode("step1_lockout")).toBe("step1_lockout");
    expect(toManualStepCode("step2_wait")).toBe("step2_wait");
    expect(toManualStepCode("cursor")).toBe("cursor");
    expect(toManualStepCode("unknown")).toBe("unknown");
    expect(toManualStepCode("step9_x")).toBe("unknown");
    expect(toManualStepCode(undefined)).toBe("unknown");
    expect(toManualStepCode(null)).toBe("unknown");
    expect(toManualStepCode("auth/internal-error")).toBe("unknown");
    expect(toManualStepCode(123)).toBe("unknown");
    expect(Object.isFrozen(MANUAL_STEP_CODES)).toBe(true);
  });

  test("續跑成功後刪除 manualStep", async () => {
    const env = makeEnv({
      request: makeManual({
        execCursor: "step2_wait",
        lockoutDoneAt: NOW - HOUR_MS,
        lockoutRestore: makeRestoreSnapshot(),
        manualStep: "step2_wait",
      }),
      authUser: { disabled: true, customClaims: null },
    });
    const result = await callResume(env.handler);
    expect(result.resumed).toBe(true);
    const data = env.db.snapshot(REQUEST_PATH).data();
    expect(data.manualStep).toBeUndefined();
  });

  test("取消成功後刪除 manualStep", async () => {
    const env = makeEnv({
      request: makeManual({
        execCursor: "step2_wait",
        lockoutDoneAt: NOW - HOUR_MS,
        lockoutRestore: makeRestoreSnapshot(),
        manualStep: "step2_wait",
      }),
      authUser: { disabled: true, customClaims: null },
    });
    const result = await callCancel(env.handler);
    expect(result.cancelled).toBe(true);
    expect(result.state).toBe("withdrawn");
    const data = env.db.snapshot(REQUEST_PATH).data();
    expect(data.manualStep).toBeUndefined();
  });

  test("步驟 ③ 續跑後下一次排程一定會撿到", async () => {
    const env = makeEnv({
      request: makeManual({
        execCursor: "step3_ready",
        lockoutDoneAt: NOW - 2 * HOUR_MS,
        lockoutRestore: makeRestoreSnapshot(),
        drainedAt: NOW - HOUR_MS,
        manualStep: "cursor",
      }),
      authUser: { disabled: true, customClaims: null },
    });
    const executeOne = jest.fn((ref) => env.executor(ref));
    const tick = createAccountDeletionTickHandler({
      db: env.db,
      FieldPath: { documentId: () => "__name__" },
      logger: env.logger,
      now: () => env.clock.now,
      executeOne,
      loadTable: () => loadLocationTable(),
      collectSnapshot: async () => ({ counts: {} }),
    });

    await tick();
    expect(executeOne).not.toHaveBeenCalled();

    const resumed = await callResume(env.handler);
    expect(resumed.resumed).toBe(true);
    expect(resumed.state).toBe("executing");
    expect(resumed.execCursor).toBe("step3_ready");
    expect(resumed.cancellable).toBe(false);

    env.clock.now += 15 * MINUTE_MS;
    const run1 = await tick();
    expect(executeOne).toHaveBeenCalledTimes(1);
    expect(executeOne.mock.calls[0][0].path).toBe(REQUEST_PATH);
    const exec1 = run1.execution || {};
    const total1 = Object.values(exec1).reduce((acc, n) => acc + n, 0);
    expect(total1).toBe(1);

    env.clock.now += 15 * MINUTE_MS;
    await tick();
    expect(executeOne).toHaveBeenCalledTimes(2);
  });

  test("重按續跑冪等", async () => {
    const env = makeEnv({
      request: makeManual({
        execCursor: "step3_ready",
        lockoutDoneAt: NOW - 2 * HOUR_MS,
        lockoutRestore: makeRestoreSnapshot(),
        drainedAt: NOW - HOUR_MS,
        manualStep: "cursor",
      }),
      authUser: { disabled: true, customClaims: null },
    });
    const first = await callResume(env.handler);
    expect(first.resumed).toBe(true);
    const before = env.db.snapshot(REQUEST_PATH).data();
    await expect(callResume(env.handler)).rejects.toMatchObject({
      code: "failed-precondition",
      message: ERROR_CODES.RESUME_NOT_ALLOWED,
    });
    expect(env.db.snapshot(REQUEST_PATH).data()).toEqual(before);
    const successAudits = env.writeAudit.mock.calls.filter(
      (callArgs) => callArgs[0] && callArgs[0].result === "success"
    );
    expect(successAudits.length).toBe(1);
  });

  test("同時按兩次續跑只有一次成功", async () => {
    const env = makeEnv({
      request: makeManual({
        execCursor: "step3_ready",
        lockoutDoneAt: NOW - 2 * HOUR_MS,
        lockoutRestore: makeRestoreSnapshot(),
        drainedAt: NOW - HOUR_MS,
        manualStep: "cursor",
      }),
      authUser: { disabled: true, customClaims: null },
    });
    const results = await Promise.allSettled([
      callResume(env.handler),
      callResume(env.handler),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled.length).toBe(1);
    expect(fulfilled[0].value.resumed).toBe(true);
    expect(rejected.length).toBe(1);
    expect(rejected[0].reason.message).toBe(ERROR_CODES.RESUME_NOT_ALLOWED);
    const data = env.db.snapshot(REQUEST_PATH).data();
    expect(data.resumedAt).toBe(NOW);
    expect(data.state).toBe("executing");
    const successAudits = env.writeAudit.mock.calls.filter(
      (callArgs) => callArgs[0] && callArgs[0].result === "success"
    );
    expect(successAudits.length).toBe(1);
  });

  test("步驟 ③ 續跑保留位置進度，下一輪排程從同一位置與游標接續", async () => {
    const env = makeEnv({
      request: makeManual({
        execCursor: "step3_ready",
        lockoutDoneAt: NOW - 2 * HOUR_MS,
        lockoutRestore: makeRestoreSnapshot(),
        drainedAt: NOW - HOUR_MS,
        manualStep: "auth",
        manualLocation: "main.users",
        execDone: ["_residual_scan"],
        execStep: "auth",
        execLocation: "_auth",
        execScanCursor: "cur-1",
        leaseUntil: NOW - 20 * MINUTE_MS,
      }),
      authUser: { disabled: true, customClaims: null },
    });
    const authHandler = jest.fn(async () => ({
      done: false,
      reads: 1,
      writes: 0,
      scanCursor: "cur-2",
    }));
    const residualHandler = jest.fn(async () => {
      throw new Error("should not run");
    });
    const phaseHandlers = { residual_scan: residualHandler, auth: authHandler };
    const phaseExecutor = createAccountDeletionExecutor({
      db: env.db,
      authAdmin: env.auth,
      FieldValue,
      logger: env.logger,
      now: () => env.clock.now,
      phaseHandlers,
      loadTable: () => ({ version: "t", entries: [] }),
    });
    const executeOne = jest.fn((ref) => phaseExecutor(ref));
    const tick = createAccountDeletionTickHandler({
      db: env.db,
      FieldPath: { documentId: () => "__name__" },
      logger: env.logger,
      now: () => env.clock.now,
      executeOne,
      loadTable: () => ({ version: "t", entries: [] }),
      collectSnapshot: async () => ({ counts: {} }),
    });

    await tick();
    expect(executeOne).not.toHaveBeenCalled();

    const resumed = await callResume(env.handler);
    expect(resumed.resumed).toBe(true);
    expect(resumed.state).toBe("executing");
    expect(resumed.execCursor).toBe("step3_ready");
    expect(resumed.cancellable).toBe(false);

    const afterResume = env.db.snapshot(REQUEST_PATH).data();
    expect(afterResume.execDone).toEqual(["_residual_scan"]);
    expect(afterResume.execStep).toBe("auth");
    expect(afterResume.execLocation).toBe("_auth");
    expect(afterResume.execScanCursor).toBe("cur-1");
    expect(afterResume.leaseUntil).toBeUndefined();
    expect(afterResume.manualStep).toBeUndefined();
    expect(afterResume.manualLocation).toBeUndefined();

    env.clock.now += 15 * MINUTE_MS;
    const run1 = await tick();
    expect(run1.execution).toEqual({ [EXEC_OUTCOMES.PHASE_PROGRESS]: 1 });
    expect(authHandler).toHaveBeenCalledTimes(1);
    expect(authHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        step: "auth",
        locationId: "_auth",
        scanCursor: "cur-1",
      })
    );
    expect(residualHandler).not.toHaveBeenCalled();

    const afterRun1 = env.db.snapshot(REQUEST_PATH).data();
    expect(afterRun1.execScanCursor).toBe("cur-2");
    expect(afterRun1.execStep).toBe("auth");
    expect(afterRun1.execLocation).toBe("_auth");
    expect(afterRun1.execDone).toEqual(["_residual_scan"]);
    expect(afterRun1.leaseUntil).toBeUndefined();
    expect(afterRun1.state).toBe("executing");

    env.clock.now += 15 * MINUTE_MS;
    await tick();
    expect(authHandler).toHaveBeenCalledTimes(2);
    expect(authHandler.mock.calls[1][0].scanCursor).toBe("cur-2");
  });

  test("排程已推進後再按續跑：被拒、進度不倒退、稽核只一筆", async () => {
    const env = makeEnv({
      request: makeManual({
        execCursor: "step3_ready",
        lockoutDoneAt: NOW - 2 * HOUR_MS,
        lockoutRestore: makeRestoreSnapshot(),
        drainedAt: NOW - HOUR_MS,
        manualStep: "auth",
        manualLocation: "main.users",
        execDone: ["_residual_scan"],
        execStep: "auth",
        execLocation: "_auth",
        execScanCursor: "cur-1",
        leaseUntil: NOW - 20 * MINUTE_MS,
      }),
      authUser: { disabled: true, customClaims: null },
    });
    const authHandler = jest.fn(async () => ({
      done: false,
      reads: 1,
      writes: 0,
      scanCursor: "cur-2",
    }));
    const residualHandler = jest.fn(async () => {
      throw new Error("should not run");
    });
    const phaseHandlers = { residual_scan: residualHandler, auth: authHandler };
    const phaseExecutor = createAccountDeletionExecutor({
      db: env.db,
      authAdmin: env.auth,
      FieldValue,
      logger: env.logger,
      now: () => env.clock.now,
      phaseHandlers,
      loadTable: () => ({ version: "t", entries: [] }),
    });
    const executeOne = jest.fn((ref) => phaseExecutor(ref));
    const tick = createAccountDeletionTickHandler({
      db: env.db,
      FieldPath: { documentId: () => "__name__" },
      logger: env.logger,
      now: () => env.clock.now,
      executeOne,
      loadTable: () => ({ version: "t", entries: [] }),
      collectSnapshot: async () => ({ counts: {} }),
    });

    const resumed = await callResume(env.handler);
    expect(resumed.resumed).toBe(true);

    env.clock.now += 15 * MINUTE_MS;
    await tick();
    expect(authHandler).toHaveBeenCalledTimes(1);

    const before = env.db.snapshot(REQUEST_PATH).data();
    await expect(callResume(env.handler)).rejects.toMatchObject({
      code: "failed-precondition",
      message: ERROR_CODES.RESUME_NOT_ALLOWED,
    });
    expect(env.db.snapshot(REQUEST_PATH).data()).toEqual(before);
    expect(env.db.snapshot(REQUEST_PATH).data().execScanCursor).toBe("cur-2");

    const successAudits = env.writeAudit.mock.calls.filter(
      (callArgs) => callArgs[0] && callArgs[0].result === "success"
    );
    expect(successAudits.length).toBe(1);

    env.clock.now += 15 * MINUTE_MS;
    await tick();
    expect(authHandler).toHaveBeenCalledTimes(2);
    expect(authHandler.mock.calls[1][0].scanCursor).toBe("cur-2");
  });
});

// A14（顧問 §3.1860）：取消的交易內一併清掉 users 兩個旗標
describe("account-deletion-admin cancel：旗標與撤回同一交易（A14）", () => {
  function failNthTransaction(db, n) {
    const original = db.runTransaction.bind(db);
    let count = 0;
    db.runTransaction = async (fn) => {
      count += 1;
      if (count === n) {
        const error = new Error("tx down");
        error.code = "unavailable";
        throw error;
      }
      return original(fn);
    };
  }

  test("執行前取消：兩個旗標在交易內清掉；交易後寄站內信失敗也不殘留", async () => {
    const env = makeEnv({
      request: makeRecord({ state: "awaiting_confirmation", executionStartedAt: null, execCursor: undefined }),
      user: { displayName: "Alice", accountDeletionPending: true, accountDeletionExecuting: true },
    });
    const inboxCreate = jest.spyOn(FakeDocRef.prototype, "create").mockImplementation(async () => {
      throw Object.assign(new Error("inbox down"), { code: "unavailable" });
    });
    try {
      const result = await callCancel(env.handler);
      expect(result).toMatchObject({ cancelled: true, state: "withdrawn" });
    } finally {
      inboxCreate.mockRestore();
    }
    expect(env.db.snapshot(USER_PATH).data()).toEqual({ displayName: "Alice" });
    expect(env.db.snapshot(REQUEST_PATH).data().state).toBe("withdrawn");
  });

  test("執行前取消：交易失敗時申請與旗標都不變（不會只清一半）", async () => {
    const env = makeEnv({
      request: makeRecord({ state: "cooling_off", summaryHash: null, summaryIssuedAt: null, executionStartedAt: null, execCursor: undefined }),
      user: { displayName: "Alice", accountDeletionPending: true },
    });
    failNthTransaction(env.db, 1);
    await expect(callCancel(env.handler)).rejects.toMatchObject({ message: ERROR_CODES.CANCEL_FAILED });
    expect(env.db.snapshot(REQUEST_PATH).data().state).toBe("cooling_off");
    expect(env.db.snapshot(USER_PATH).data()).toEqual({ displayName: "Alice", accountDeletionPending: true });
  });

  test("執行中取消：還原後提交交易一併清旗標；users 文件不存在也能提交", async () => {
    for (const user of [{ displayName: "Alice", accountDeletionPending: true, accountDeletionExecuting: true }, undefined]) {
      const env = makeEnv({
        request: makeRecord({
          execCursor: "step2_wait",
          lockoutDoneAt: NOW - MINUTE_MS,
          lockoutRestore: makeRestoreSnapshot(),
        }),
        authUser: { disabled: true, customClaims: null },
        user,
      });
      const result = await callCancel(env.handler);
      expect(result).toMatchObject({ cancelled: true, state: "withdrawn", restored: true });
      if (user === undefined) {
        expect(env.db.store.has(USER_PATH)).toBe(false);
      } else {
        expect(env.db.snapshot(USER_PATH).data()).toEqual({ displayName: "Alice" });
      }
    }
  });

  test("執行中取消：提交交易失敗 → 轉人工、帳號重新鎖定、旗標維持（與申請狀態一致）", async () => {
    const env = makeEnv({
      request: makeRecord({
        execCursor: "step2_wait",
        lockoutDoneAt: NOW - MINUTE_MS,
        lockoutRestore: makeRestoreSnapshot(),
      }),
      authUser: { disabled: true, customClaims: null },
      user: { displayName: "Alice", accountDeletionPending: true, accountDeletionExecuting: true },
    });
    failNthTransaction(env.db, 2);
    const result = await callCancel(env.handler);
    expect(result).toMatchObject({ cancelled: false, reason: "cancel_commit_failed", state: "manual_review" });
    expect(env.db.snapshot(REQUEST_PATH).data().state).toBe("manual_review");
    expect(env.auth.users.get(UID).disabled).toBe(true);
    expect(env.db.snapshot(USER_PATH).data()).toEqual({
      displayName: "Alice", accountDeletionPending: true, accountDeletionExecuting: true,
    });
  });
});
// A5、A9（顧問 §3.1856）：重新鎖定失敗加寫 lockUncertain；轉人工的回傳狀態照實際讀到的
describe("account-deletion-admin cancel：lockUncertain 與實際狀態（A5、A9）", () => {
  function wrapTransactions(db, hooks) {
    const original = db.runTransaction.bind(db);
    let count = 0;
    db.runTransaction = async (fn) => {
      count += 1;
      const hook = hooks[count];
      if (hook === "fail") {
        throw Object.assign(new Error("tx down"), { code: "unavailable" });
      }
      if (typeof hook === "function") hook(db);
      return original(fn);
    };
  }

  function step2Env() {
    return makeEnv({
      request: makeRecord({
        execCursor: "step2_wait",
        lockoutDoneAt: NOW - MINUTE_MS,
        lockoutRestore: makeRestoreSnapshot(),
      }),
      authUser: { disabled: true, customClaims: null },
      user: { displayName: "Alice" },
    });
  }

  test("提交失敗後重新鎖定也失敗：轉人工並加寫 lockUncertain，回傳帶 lockUncertain", async () => {
    const env = step2Env();
    wrapTransactions(env.db, { 2: "fail" });
    // 還原時 updateUser 第一次（解除停用）成功；重新鎖定時第二次失敗
    const realUpdate = env.auth.updateUser.getMockImplementation();
    let calls = 0;
    env.auth.updateUser.mockImplementation(async (uid, updates) => {
      calls += 1;
      if (calls === 2) throw { code: "auth/internal-error" };
      return realUpdate(uid, updates);
    });

    const result = await callCancel(env.handler);

    expect(result).toEqual({
      caseId: CASE_ID,
      action: "cancel",
      cancelled: false,
      reason: "cancel_commit_failed",
      state: "manual_review",
      lockUncertain: true,
    });
    const data = env.db.snapshot(REQUEST_PATH).data();
    expect(data.state).toBe("manual_review");
    expect(data.lockUncertain).toBe(true);
    expect(data.cancelBlockedReason).toBe("cancel_commit_failed");
    // 帳號實際上是可登入的（這正是要標「不確定」的原因）
    expect(env.auth.users.get(UID).disabled).toBe(false);
  });

  test("重新鎖定成功時不寫 lockUncertain、回傳不帶這個欄位", async () => {
    const env = step2Env();
    wrapTransactions(env.db, { 2: "fail" });
    const result = await callCancel(env.handler);
    expect(result).toEqual({
      caseId: CASE_ID,
      action: "cancel",
      cancelled: false,
      reason: "cancel_commit_failed",
      state: "manual_review",
    });
    expect(env.db.snapshot(REQUEST_PATH).data().lockUncertain).toBeUndefined();
    expect(env.auth.users.get(UID).disabled).toBe(true);
  });

  test("轉人工交易也失敗：回 state_unknown（不再固定回 manual_review）", async () => {
    const env = step2Env();
    wrapTransactions(env.db, { 2: "fail", 3: "fail" });
    const result = await callCancel(env.handler);
    expect(result.state).toBe("state_unknown");
    expect(env.db.snapshot(REQUEST_PATH).data().state).toBe("executing");
  });

  test("轉人工時租約已不是自己的：不改狀態，回實際讀到的狀態；重新鎖定失敗仍加寫 lockUncertain", async () => {
    const env = step2Env();
    wrapTransactions(env.db, {
      2: "fail",
      3: (db) => {
        const cur = db.snapshot(REQUEST_PATH).data();
        db.setByPath(REQUEST_PATH, { ...cur, leaseUntil: NOW + 99 * MINUTE_MS });
      },
    });
    const realUpdate = env.auth.updateUser.getMockImplementation();
    let calls = 0;
    env.auth.updateUser.mockImplementation(async (uid, updates) => {
      calls += 1;
      if (calls === 2) throw { code: "auth/internal-error" };
      return realUpdate(uid, updates);
    });

    const result = await callCancel(env.handler);

    expect(result.state).toBe("executing");
    expect(result.lockUncertain).toBe(true);
    const data = env.db.snapshot(REQUEST_PATH).data();
    expect(data.state).toBe("executing");
    expect(data.lockUncertain).toBe(true);
    expect(data.cancelBlockedReason).toBeUndefined();
  });

  test("取消成功時清掉 lockUncertain", async () => {
    const env = makeEnv({
      request: makeRecord({
        state: "manual_review",
        manualFrom: "executing",
        execCursor: "step2_wait",
        lockoutDoneAt: NOW - HOUR_MS,
        lockoutRestore: makeRestoreSnapshot(),
        cancelBlockedReason: "cancel_commit_failed",
        lockUncertain: true,
      }),
      authUser: { disabled: false, customClaims: { role: "coach" } },
      user: { displayName: "Alice" },
    });
    const result = await callCancel(env.handler);
    expect(result).toMatchObject({ cancelled: true, state: "withdrawn" });
    expect(env.db.snapshot(REQUEST_PATH).data().lockUncertain).toBeUndefined();
  });
});
// A1（顧問 §3.1856）：站長取消在「還原之後、改成已撤回之前」中斷（程序被砍），排程不得照常推進到步驟 ③
describe("account-deletion-admin cancel：還原後中斷（A1）", () => {
  test.each([[5], [65]])("中斷後時鐘往前 %i 分鐘跑排程：不進步驟 ③、帳號最後停用、案件在人工", async (minutes) => {
    const env = makeEnv({
      request: makeRecord({
        execCursor: "step2_wait",
        lockoutDoneAt: NOW - 64 * MINUTE_MS,
        lockoutRestore: makeRestoreSnapshot(),
      }),
      authUser: { disabled: true, customClaims: null },
      user: { displayName: "Alice", accountDeletionExecuting: true },
    });
    // 第 2 個交易（改成已撤回）之前程序被砍：永遠不回來，後續的 catch／重新鎖定都不會跑
    const original = env.db.runTransaction.bind(env.db);
    let count = 0;
    env.db.runTransaction = (fn) => {
      count += 1;
      if (count === 2) return new Promise(() => {});
      return original(fn);
    };
    const pending = callCancel(env.handler);
    await waitSetImmediates(50);
    // 還原已做完：帳號可登入、claims 與授權都回來了
    expect(env.auth.users.get(UID)).toEqual({ disabled: false, customClaims: { role: "coach" } });
    expect(env.db.snapshot(REQUEST_PATH).data().leaseHolder).toBe("owner_cancel");
    env.db.runTransaction = original;

    env.clock.now += minutes * MINUTE_MS;
    const ref = env.db.collection("accountDeletionRequests").doc(UID);
    const first = await env.executor(ref);
    expect(first).toBe(EXEC_OUTCOMES.FAILED);

    env.clock.now += 65 * MINUTE_MS;
    const second = await env.executor(ref);
    expect(second).toBe(EXEC_OUTCOMES.RACED);

    const data = env.db.snapshot(REQUEST_PATH).data();
    expect(data.execCursor).toBe("step2_wait");
    expect(data.state).toBe("manual_review");
    expect(data.manualFrom).toBe("executing");
    expect(data.cancelBlockedReason).toBe("cancel_interrupted");
    expect(data.lockUncertain).toBeUndefined();
    expect(env.auth.users.get(UID)).toEqual({ disabled: true, customClaims: null });
    expect(env.db.store.has(GRANTS_PATH)).toBe(false);
    void pending;
  });

  test("中斷後站長重按取消：租約寬限過後可取消、帳號還原（救援路徑仍可用）", async () => {
    const env = makeEnv({
      request: makeRecord({
        execCursor: "step2_wait",
        lockoutDoneAt: NOW - 64 * MINUTE_MS,
        lockoutRestore: makeRestoreSnapshot(),
      }),
      authUser: { disabled: true, customClaims: null },
      user: { displayName: "Alice", accountDeletionExecuting: true },
    });
    const original = env.db.runTransaction.bind(env.db);
    let count = 0;
    env.db.runTransaction = (fn) => {
      count += 1;
      if (count === 2) return new Promise(() => {});
      return original(fn);
    };
    void callCancel(env.handler);
    await waitSetImmediates(50);
    env.db.runTransaction = original;

    env.clock.now += 5 * MINUTE_MS;
    await env.executor(env.db.collection("accountDeletionRequests").doc(UID));
    env.clock.now += 11 * MINUTE_MS;
    const result = await callCancel(env.handler);
    expect(result).toMatchObject({ cancelled: true, state: "withdrawn", restored: true });
    expect(env.auth.users.get(UID)).toEqual({ disabled: false, customClaims: { role: "coach" } });
    expect(env.db.snapshot(USER_PATH).data()).toEqual({ displayName: "Alice" });
  });
});
// A6（顧問 §3.1856）：撤回與執行器賽跑後的補還原失敗 → restorePending，排程每輪重試；連續失敗標 restoreStuck
describe("account-deletion-execute 補還原重試（A6）", () => {
  const { RESTORE_MAX_FAILS } = require("../../functions/account-deletion-execute");

  function makeTick(env) {
    return createAccountDeletionTickHandler({
      db: env.db,
      FieldPath: { documentId: () => "__name__" },
      logger: env.logger,
      now: () => env.clock.now,
      executeOne: env.executor,
      loadTable: () => loadLocationTable(),
      collectSnapshot: async () => ({ counts: {} }),
    });
  }

  // 執行器步驟 ① 做到一半時站長取消成功；執行器之後的補還原在 setCustomUserClaims 失敗
  async function raceWithFailedLateRestore(env) {
    const ref = env.db.collection("accountDeletionRequests").doc(UID);
    let cancelResult = null;
    env.auth.updateUser.mockImplementationOnce(async () => {
      env.clock.now += 16 * MINUTE_MS;
      cancelResult = await callCancel(env.handler);
      env.auth.users.get(UID).disabled = true;
    });
    const realClaims = env.auth.setCustomUserClaims.getMockImplementation();
    let claimCalls = 0;
    env.auth.setCustomUserClaims.mockImplementation(async (uid, claims) => {
      claimCalls += 1;
      if (claimCalls === 3) throw { code: "auth/internal-error" };
      return realClaims(uid, claims);
    });
    const execResult = await env.executor(ref);
    env.auth.setCustomUserClaims.mockImplementation(realClaims);
    return { execResult, cancelResult };
  }

  function raceEnv() {
    return makeEnv({
      request: makeRecord({ execCursor: "step1_lockout" }),
      authUser: { disabled: false, customClaims: { role: "coach" } },
      hasGrants: true,
      grants: { permissions: ["event.create"], enabled: true },
      user: { displayName: "Alice", accountDeletionPending: true },
    });
  }

  test("補還原失敗：申請記 restorePending（含快照）；下一輪排程重試成功 → 帳號還原、旗標與重試欄位都清掉", async () => {
    const env = raceEnv();
    const { execResult, cancelResult } = await raceWithFailedLateRestore(env);
    expect(execResult).toBe(EXEC_OUTCOMES.RACED);
    expect(cancelResult.cancelled).toBe(true);
    let data = env.db.snapshot(REQUEST_PATH).data();
    expect(data.state).toBe("withdrawn");
    expect(data.restorePending).toBe(true);
    expect(data.restoreFailCount).toBe(1);
    expect(data.restorePendingSnapshot).toMatchObject({ version: 1, authExists: true, disabled: false });
    expect(data.restoreStuck).toBeUndefined();
    expect(env.auth.users.get(UID).disabled).toBe(true);
    expect(env.db.snapshot(USER_PATH).data().accountDeletionExecuting).toBe(true);

    env.clock.now += 15 * MINUTE_MS;
    const summary = await makeTick(env)();
    expect(summary.restore).toEqual({ restored: 1 });

    data = env.db.snapshot(REQUEST_PATH).data();
    for (const key of ["restorePending", "restorePendingSnapshot", "restoreFailCount", "restoreStuck"]) {
      expect(Object.prototype.hasOwnProperty.call(data, key)).toBe(false);
    }
    expect(env.auth.users.get(UID)).toEqual({ disabled: false, customClaims: { role: "coach" } });
    expect(env.db.snapshot(GRANTS_PATH).data()).toEqual({ permissions: ["event.create"], enabled: true });
    expect(env.db.snapshot(USER_PATH).data()).toEqual({ displayName: "Alice" });
    const statsSnap = env.db.snapshot(`userAttendanceStatsQueue/${UID}`);
    expect(statsSnap.exists ? statsSnap.data().accountDeletionHold : undefined).toBeUndefined();

    // 再跑一輪：沒有待重試的申請，不再碰 Auth
    const calls = env.auth.updateUser.mock.calls.length;
    const again = await makeTick(env)();
    expect(again.restore).toEqual({});
    expect(env.auth.updateUser.mock.calls.length).toBe(calls);
  });

  // 顧問 §3.1903：總開關關閉時補還原仍要跑；其他推進一律不跑
  test("總開關關閉：restorePending 案件仍被還原，其他案件不推進、不交執行器", async () => {
    const env = raceEnv();
    await raceWithFailedLateRestore(env);
    expect(env.db.snapshot(REQUEST_PATH).data().restorePending).toBe(true);
    const otherPath = "accountDeletionRequests/U_other_exec";
    env.db.setByPath(otherPath, makeRecord({ execCursor: "step2_wait", lockoutDoneAt: env.clock.now - 2 * HOUR_MS }));
    const otherBefore = env.db.snapshot(otherPath).data();
    env.db.setByPath(CONFIG_PATH, { enabled: false });
    env.clock.now += 15 * MINUTE_MS;

    const executor = jest.fn(env.executor);
    executor.retryRestorePending = env.executor.retryRestorePending;
    const tick = createAccountDeletionTickHandler({
      db: env.db,
      FieldPath: { documentId: () => "__name__" },
      logger: env.logger,
      now: () => env.clock.now,
      executeOne: executor,
      loadTable: () => loadLocationTable(),
      collectSnapshot: async () => ({ counts: {} }),
    });
    const summary = await tick();

    expect(summary).toEqual({ skipped: "disabled", restore: { restored: 1 } });
    expect(executor).not.toHaveBeenCalled();
    const data = env.db.snapshot(REQUEST_PATH).data();
    expect(data.restorePending).toBeUndefined();
    expect(data.state).toBe("withdrawn");
    expect(env.auth.users.get(UID)).toEqual({ disabled: false, customClaims: { role: "coach" } });
    expect(env.db.snapshot(otherPath).data()).toEqual(otherBefore);
  });

  test(`重試連續失敗 ${RESTORE_MAX_FAILS} 次標 restoreStuck；之後仍每輪重試，成功就全部清掉`, async () => {
    const env = raceEnv();
    await raceWithFailedLateRestore(env);
    const tick = makeTick(env);
    env.auth.injectError("setCustomUserClaims", { code: "auth/internal-error" });
    env.auth.injectError("setCustomUserClaims", { code: "auth/internal-error" });
    env.clock.now += 15 * MINUTE_MS;
    expect((await tick()).restore).toEqual({ failed: 1 });
    expect(env.db.snapshot(REQUEST_PATH).data().restoreStuck).toBeUndefined();
    env.clock.now += 15 * MINUTE_MS;
    expect((await tick()).restore).toEqual({ failed: 1 });
    let data = env.db.snapshot(REQUEST_PATH).data();
    expect(data.restoreFailCount).toBe(RESTORE_MAX_FAILS);
    expect(data.restoreStuck).toBe(true);
    expect(data.restorePending).toBe(true);

    env.clock.now += 15 * MINUTE_MS;
    expect((await tick()).restore).toEqual({ restored: 1 });
    data = env.db.snapshot(REQUEST_PATH).data();
    expect(data.restoreStuck).toBeUndefined();
    expect(data.restorePending).toBeUndefined();
    expect(env.auth.users.get(UID).disabled).toBe(false);
  });

  test("重試前已重新申請進冷靜期：照樣還原帳號，但不清 accountDeletionPending", async () => {
    const env = raceEnv();
    await raceWithFailedLateRestore(env);
    const cur = env.db.snapshot(REQUEST_PATH).data();
    env.db.setByPath(REQUEST_PATH, {
      ...cur, state: "cooling_off", withdrawnBy: null, summaryHash: null, summaryIssuedAt: null, executionStartedAt: null,
    });
    env.db.applyUpdate(USER_PATH, { accountDeletionPending: true });
    env.clock.now += 15 * MINUTE_MS;
    expect((await makeTick(env)()).restore).toEqual({ restored: 1 });
    expect(env.auth.users.get(UID).disabled).toBe(false);
    expect(env.db.snapshot(USER_PATH).data()).toEqual({ displayName: "Alice", accountDeletionPending: true });
  });

  test("重試前申請已重新進入執行：不得還原，作廢 restorePending", async () => {
    const env = raceEnv();
    await raceWithFailedLateRestore(env);
    const cur = env.db.snapshot(REQUEST_PATH).data();
    env.db.setByPath(REQUEST_PATH, { ...makeRecord({ execCursor: "step2_wait", lockoutDoneAt: env.clock.now, leaseUntil: env.clock.now + HOUR_MS }), restorePending: true, restorePendingSnapshot: cur.restorePendingSnapshot, restoreFailCount: 1 });
    env.clock.now += 15 * MINUTE_MS;
    const updatesBefore = env.auth.updateUser.mock.calls.length;
    const summary = await makeTick(env)();
    expect(summary.restore).toEqual({ obsolete: 1 });
    expect(env.auth.updateUser.mock.calls.length).toBe(updatesBefore);
    expect(env.auth.users.get(UID).disabled).toBe(true);
    const data = env.db.snapshot(REQUEST_PATH).data();
    expect(data.restorePending).toBeUndefined();
    expect(data.state).toBe("executing");
  });
});