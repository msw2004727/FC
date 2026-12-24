"use strict";

// 3a 組裝批：phaseHandlers 一次組裝、兩個虛擬位置各自單獨掛、completionFinalizer 注入 notifyCompletion（§3.1805、§3.1818、§3.1822）
const fs = require("fs");
const path = require("path");
const { createFakeFirestore, FieldValue, FieldPath } = require("./account-deletion-fake-db");
const {
  LOCATION_STEPS,
  createAccountDeletionPhaseHandlers,
  createAccountDeletionCompletionFinalizer,
} = require("../../functions/account-deletion-wiring");
const { EXEC_STEPS, EXEC_OUTCOMES, createAccountDeletionExecutor } = require("../../functions/account-deletion-execute");
const { cpRemovalJobId } = require("../../functions/account-deletion-cleanup");
const { RECEIPTS_COLLECTION } = require("../../functions/account-deletion-finalize-handlers");

const Timestamp = { fromMillis: (ms) => ({ __ts: ms }), now: () => ({ __ts: NOW }) };
const UID = "U0123456789abcdef0123456789abcdef";
const PEER = "U00000000000000000000000000000002";
const CASE_ID = "DR-1215-ABCD";
const NOW = Date.UTC(2026, 11, 15, 6, 0, 0);
const SEED = "s".repeat(64);

function makeLogger() {
  const logs = [];
  return {
    logs,
    info: (...a) => logs.push(["info", ...a]),
    warn: (...a) => logs.push(["warn", ...a]),
    error: (...a) => logs.push(["error", ...a]),
  };
}

function makeAuthAdmin(exists = true) {
  let alive = exists;
  return {
    deleted: () => !alive,
    async getUser(uid) {
      if (!alive) {
        const e = new Error("no user");
        e.code = "auth/user-not-found";
        throw e;
      }
      return { uid, disabled: true, customClaims: null };
    },
    async deleteUser() {
      alive = false;
    },
  };
}

function baseDeps(db, overrides = {}) {
  return {
    db,
    FieldValue,
    FieldPath,
    Timestamp,
    now: () => NOW,
    getFirestore: jest.fn(() => db),
    getStorage: jest.fn(() => ({ bucket: () => ({ getFiles: async () => [[]], file: () => ({ delete: async () => {} }) }) })),
    authAdmin: makeAuthAdmin(),
    cancelRegistrationsForEvent: jest.fn(async () => ({ cancelledCount: 0 })),
    writeAudit: jest.fn(async () => {}),
    formatTime: (ms) => `T:${ms}`,
    getSigninKey: jest.fn(() => { throw new Error("LINE 會員不該讀密鑰"); }),
    getKeyring: jest.fn(() => { throw new Error("LINE 會員不該讀密鑰"); }),
    fetchImpl: jest.fn(async () => { throw new Error("LINE 會員不該連外"); }),
    projectId: "demo-wiring",
    ...overrides,
  };
}

test("冷啟動：組裝模組頂層沒有 require，處理函式只在函式內載入", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../functions/account-deletion-wiring.js"), "utf8");
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const top = stripped.split("\n").filter((line) => /^\S/.test(line) && line.includes("require("));
  expect(top).toEqual([]);
});

test("phaseHandlers 一次組裝：鍵剛好是 EXEC_STEPS；建立時不載入位置表、不建 asia-main 與 Storage", () => {
  const db = createFakeFirestore({});
  const loadTable = jest.fn(() => { throw new Error("should not load"); });
  const deps = baseDeps(db, { loadTable });
  const handlers = createAccountDeletionPhaseHandlers(deps);
  expect(Object.keys(handlers).sort()).toEqual([...EXEC_STEPS].sort());
  expect([...LOCATION_STEPS, "residual_scan", "auth"].sort()).toEqual([...EXEC_STEPS].sort());
  expect(Object.isFrozen(handlers)).toBe(true);
  expect(loadTable).not.toHaveBeenCalled();
  expect(deps.getFirestore).not.toHaveBeenCalled();
  expect(deps.getStorage).not.toHaveBeenCalled();
  for (const key of ["db", "FieldValue", "FieldPath", "Timestamp", "now", "getFirestore", "getStorage", "authAdmin",
    "cancelRegistrationsForEvent", "writeAudit", "formatTime", "getSigninKey", "getKeyring", "fetchImpl"]) {
    expect(() => createAccountDeletionPhaseHandlers({ ...deps, [key]: undefined })).toThrow(TypeError);
  }
});

test("正式組裝（functions/index.js）建 phase handlers 一定注入 Timestamp（賽事庫排入文件靠它寫 confirmedAt／expireAt，§3.1843）", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../functions/index.js"), "utf8");
  const calls = source.match(/createAccountDeletionPhaseHandlers\(\{[^}]*\}\)/g) || [];
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatch(/[{,]\s*Timestamp\s*[,}]/);
});

test("位置步驟都走分派器（沒人認領丟 no_location_handler）；組裝失敗只回固定代碼", async () => {
  const db = createFakeFirestore({});
  const handlers = createAccountDeletionPhaseHandlers(baseDeps(db));
  for (const step of LOCATION_STEPS) {
    await expect(handlers[step]({ uid: UID, entry: { id: "x.none", db: "main", action: "none" }, locationId: "x.none" }))
      .rejects.toMatchObject({ code: "no_location_handler" });
  }
  const broken = createAccountDeletionPhaseHandlers(baseDeps(db, { loadTable: () => { throw new Error(`bad ${UID}`); } }));
  const error = await broken.auth({ uid: UID, locationId: "_auth", entry: null }).catch((e) => e);
  expect(error.code).toBe("handler_build_failed");
  expect(error.message).not.toContain(UID);
});

test("_residual_scan、_auth 各自單獨掛（entry＝null 不經分派器）", async () => {
  const db = createFakeFirestore({ [`userAttendanceStats/${UID}`]: { a: 1 } });
  const authAdmin = makeAuthAdmin();
  const handlers = createAccountDeletionPhaseHandlers(baseDeps(db, { authAdmin }));
  const residual = await handlers.residual_scan({
    uid: UID, caseId: CASE_ID, seed: SEED, step: "residual_scan", locationId: "_residual_scan", entry: null,
    scanCursor: null, limits: { maxReads: 300, maxWrites: 400 }, deadlineMs: NOW + 120000,
  });
  expect(residual.done).toBe(true);
  const auth = await handlers.auth({ uid: UID, caseId: CASE_ID, step: "auth", locationId: "_auth", entry: null });
  expect(auth).toEqual({ done: true, reads: 1, writes: 2 });
  expect(authAdmin.deleted()).toBe(true);
  expect(db.dump()[`userAttendanceStats/${UID}`]).toBeUndefined();
});

test("completionFinalizer：notifyCompletion 一定注入（不記 not injected）；開關關閉時不推播、不建 LINE 用戶端", async () => {
  const db = createFakeFirestore({
    [`accountDeletionRequests/${UID}`]: {
      state: "executing", requestedAt: NOW - 1000, summaryHash: "a".repeat(64), summaryIssuedAt: NOW - 900,
      executionStartedAt: NOW - 800, manualFrom: null, withdrawnBy: null, completedAt: null,
      caseId: CASE_ID, execCursor: "step3_ready", leaseUntil: 777,
    },
    // W9（§3.1832 第 6 題）：本件確認後由站長執行的刪帳號移除工作
    [`cpRemovalJobs/${cpRemovalJobId(UID)}`]: {
      status: "done", kind: "admin", reasonCode: "account_deleted", requestedAt: { toMillis: () => NOW - 700 },
    },
  });
  const logger = makeLogger();
  const getMessagingApi = jest.fn();
  const getChannelAccessToken = jest.fn(() => "token");
  const finalize = createAccountDeletionCompletionFinalizer({
    db, FieldValue, Timestamp, now: () => NOW, logger, getFirestore: () => db, getMessagingApi, getChannelAccessToken,
  });
  const ref = db.collection("accountDeletionRequests").doc(UID);
  const result = await finalize({ ref, uid: UID, caseId: CASE_ID, myLease: 777 });
  expect(result.outcome).toBe("completed");
  const dump = db.dump();
  expect(dump[`accountDeletionRequests/${UID}`]).toBeUndefined();
  expect(dump[`${RECEIPTS_COLLECTION}/${CASE_ID}`]).toMatchObject({ lineNoticeDelivered: false, cpDeferredCount: 0 });
  expect(JSON.stringify(logger.logs)).not.toContain("notifyCompletion not injected");
  expect(getMessagingApi).not.toHaveBeenCalled();
  expect(getChannelAccessToken).not.toHaveBeenCalled();
  expect(JSON.stringify(logger.logs)).not.toContain(UID);
});

test("completionFinalizer：開關開啟時以注入的 LINE 用戶端推播一次", async () => {
  const db = createFakeFirestore({
    "accountDeletionConfig/runtime": { completionLineNoticeEnabled: true },
    [`accountDeletionRequests/${UID}`]: {
      state: "executing", requestedAt: NOW - 1000, summaryHash: "a".repeat(64), summaryIssuedAt: NOW - 900,
      executionStartedAt: NOW - 800, manualFrom: null, withdrawnBy: null, completedAt: null,
      caseId: CASE_ID, execCursor: "step3_ready", leaseUntil: 777,
    },
  });
  const pushes = [];
  class MessagingApiClient {
    constructor(opts) { this.opts = opts; }
    async pushMessage(body) { pushes.push([this.opts.channelAccessToken, body.to]); }
  }
  const finalize = createAccountDeletionCompletionFinalizer({
    db, FieldValue, Timestamp, now: () => NOW, logger: makeLogger(), getFirestore: () => db,
    getMessagingApi: () => ({ MessagingApiClient }), getChannelAccessToken: () => "secret-value",
  });
  const ref = db.collection("accountDeletionRequests").doc(UID);
  const result = await finalize({ ref, uid: UID, caseId: CASE_ID, myLease: 777 });
  expect(result.outcome).toBe("completed");
  expect(pushes).toEqual([["secret-value", UID]]);
  expect(db.dump()[`${RECEIPTS_COLLECTION}/${CASE_ID}`].lineNoticeDelivered).toBe(true);
});

test("整體：執行器帶組裝好的 phaseHandlers＋completionFinalizer，從 step3_ready 跑到完成", async () => {
  const db = createFakeFirestore({
    [`accountDeletionRequests/${UID}`]: {
      state: "executing", requestedAt: NOW - 1000, summaryHash: "a".repeat(64), summaryIssuedAt: NOW - 900,
      executionStartedAt: NOW - 800, manualFrom: null, withdrawnBy: null, completedAt: null,
      caseId: CASE_ID, execCursor: "step3_ready", seed: SEED,
    },
    // W9（§3.1832 第 6 題）：本件確認後由站長執行的刪帳號移除工作
    [`cpRemovalJobs/${cpRemovalJobId(UID)}`]: {
      status: "done", kind: "admin", reasonCode: "account_deleted", requestedAt: { toMillis: () => NOW - 700 },
    },
    [`users/${UID}`]: { uid: UID, displayName: "本人" },
    [`users/${UID}/inbox/m1`]: { title: "x" },
    [`socialGraph/${UID}`]: { entries: { [PEER]: { t: 1 } } },
    [`socialGraph/${PEER}`]: { entries: { [UID]: { t: 1 } } },
    [`friendRequests/${PEER}__${UID}`]: { from: PEER, to: UID },
    [`userAttendanceStats/${UID}`]: { total: 3 },
  });
  const logger = makeLogger();
  const deps = baseDeps(db);
  const executor = createAccountDeletionExecutor({
    db, authAdmin: deps.authAdmin, FieldValue, logger, now: () => NOW,
    phaseHandlers: createAccountDeletionPhaseHandlers(deps),
    completionFinalizer: createAccountDeletionCompletionFinalizer({
      db, FieldValue, Timestamp, now: () => NOW, logger, getFirestore: () => db,
      getMessagingApi: jest.fn(), getChannelAccessToken: jest.fn(),
    }),
  });
  const ref = db.collection("accountDeletionRequests").doc(UID);
  let outcome = null;
  for (let round = 0; round < 60 && outcome !== EXEC_OUTCOMES.COMPLETED; round += 1) {
    outcome = await executor(ref);
    expect(outcome).not.toBe(EXEC_OUTCOMES.FAILED);
    const doc = db.dump()[`accountDeletionRequests/${UID}`];
    if (doc) expect(doc.state).toBe("executing");
  }
  expect(outcome).toBe(EXEC_OUTCOMES.COMPLETED);
  const dump = db.dump();
  const remaining = Object.entries(dump).filter(([key, value]) => key.includes(UID) || JSON.stringify(value).includes(UID));
  expect(remaining).toEqual([]);
  expect(dump[`socialGraph/${PEER}`]).toBeDefined();
  expect(dump[`${RECEIPTS_COLLECTION}/${CASE_ID}`]).toBeDefined();
  expect(deps.authAdmin.deleted()).toBe(true);
  expect(JSON.stringify(logger.logs)).not.toContain(UID);
});
