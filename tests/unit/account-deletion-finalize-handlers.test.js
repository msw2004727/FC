"use strict";

const assert = require("node:assert/strict");

const {
  canHandleStorage,
  createStorageStepHandler,
  canHandleAuth,
  createAuthStepHandler,
  buildReceipt,
  createCompletionFinalizer,
  RECEIPT_TTL_MS,
  RECEIPTS_COLLECTION,
  STORAGE_FILES_PER_ROUND,
} = require("../../functions/account-deletion-finalize-handlers");

const { createFakeFirestore, FieldValue } = require("./account-deletion-fake-db");
const { EXEC_STEPS, createAccountDeletionExecutor } = require("../../functions/account-deletion-execute");
const { cpRemovalJobId } = require("../../functions/account-deletion-cleanup");
const { SUMMARY_COLLECTION, QUEUE_COLLECTION } = require("../../functions/user-attendance-stats");

const Timestamp = { fromMillis: (ms) => ({ __ts: ms }) };

const UID = "U_TEST_alice001";
const OTHER_UID = "U_TEST_alice0010";
const CASE_ID = "DR-1214-ABCD";
// 非 Apple 會員時撤銷步驟的結果（真的撤銷步驟另在 account-deletion-apple-executor.test.js 測）
const NO_APPLE = async () => ({ done: true, reads: 0, writes: 0 });

function createLogger() {
  const logs = [];
  return {
    info: (...a) => logs.push(a),
    warn: (...a) => logs.push(a),
    error: (...a) => logs.push(a),
    _logs: logs,
  };
}

function makeFakeStorage(initialByBucket) {
  const buckets = {};
  for (const [name, files] of Object.entries(initialByBucket || {})) {
    buckets[name] = { files: files.map((name) => ({ name })) };
  }
  return {
    bucket(name) {
      const b = buckets[name] || (buckets[name] = { files: [] });
      return {
        async getFiles(options) {
          const { prefix, maxResults } = options || {};
          const matched = b.files.filter((f) => f.name.startsWith(String(prefix || "")));
          const limited = typeof maxResults === "number" ? matched.slice(0, maxResults) : matched;
          const refs = limited.map((entry) => ({
            name: entry.name,
            async delete() {
              const idx = b.files.indexOf(entry);
              if (idx >= 0) b.files.splice(idx, 1);
            },
          }));
          return [refs];
        },
      };
    },
    bucketFiles(name) {
      return buckets[name] ? buckets[name].files.slice() : [];
    },
  };
}

function makeRequest(overrides = {}) {
  return {
    state: "executing",
    requestedAt: 1000,
    summaryHash: "a".repeat(64),
    summaryIssuedAt: 1000,
    executionStartedAt: 1000,
    manualFrom: null,
    withdrawnBy: null,
    completedAt: null,
    caseId: CASE_ID,
    execCursor: "step3_ready",
    ...overrides,
  };
}

// ───────────────────────────── Storage ─────────────────────────────

test("Storage：只刪本人前綴，相近 uid 不受影響", async () => {
  const table = {
    storageBuckets: ["b1"],
    entries: [
      { id: "loc1", db: "storage", action: "delete_storage", query: { kind: "storage_prefix", prefix: "{uid}/" } },
    ],
  };
  const storage = makeFakeStorage({
    b1: [
      `${UID}/a.jpg`,
      `${UID}/b.jpg`,
      `${UID}/c.jpg`,
      `${OTHER_UID}/d.jpg`,
      `${OTHER_UID}/e.jpg`,
    ],
  });
  const handler = createStorageStepHandler({ storage, projectId: "proj", table });

  let last;
  for (let i = 0; i < 10; i += 1) {
    last = await handler({ entry: table.entries[0], uid: UID });
    if (last && last.done === true) break;
  }
  assert.equal(last.done, true);
  assert.equal(last.reads, 0);
  assert.equal(last.writes, 0);

  const remaining = storage.bucketFiles("b1");
  assert.equal(remaining.filter((f) => f.name.startsWith(`${UID}/`)).length, 0);
  assert.equal(remaining.filter((f) => f.name.startsWith(`${OTHER_UID}/`)).length, 2);
});

test("Storage：分輪刪除，第一輪 done:false；三輪後 done", async () => {
  const files = [];
  for (let i = 0; i < 250; i += 1) files.push(`${UID}/${i}.jpg`);
  const storage = makeFakeStorage({ b1: files });
  const table = {
    storageBuckets: ["b1"],
    entries: [
      { id: "loc1", db: "storage", action: "delete_storage", query: { kind: "storage_prefix", prefix: "{uid}/" } },
    ],
  };
  const handler = createStorageStepHandler({ storage, projectId: "proj", table });

  const r1 = await handler({ entry: table.entries[0], uid: UID });
  assert.equal(r1.done, false);
  assert.equal(r1.reads, 0);
  assert.equal(r1.writes, 0);
  assert.equal(storage.bucketFiles("b1").length, 150);

  const r2 = await handler({ entry: table.entries[0], uid: UID });
  assert.equal(r2.done, false);
  assert.equal(storage.bucketFiles("b1").length, 50);

  const r3 = await handler({ entry: table.entries[0], uid: UID });
  assert.equal(r3.done, true);
  assert.equal(r3.reads, 0);
  assert.equal(r3.writes, 0);
  assert.equal(storage.bucketFiles("b1").length, 0);
  assert.equal(STORAGE_FILES_PER_ROUND, 100);
});

test("Storage：前綴不合法 → storage_prefix_invalid、manualLocation 為該列 id；訊息不含 uid", async () => {
  const table = {
    storageBuckets: ["b1"],
    entries: [
      { id: "loc_bad", db: "storage", action: "delete_storage", query: { kind: "storage_prefix", prefix: "{uid}xyz" } },
    ],
  };
  const storage = makeFakeStorage({ b1: [] });
  const handler = createStorageStepHandler({ storage, projectId: "proj", table });

  let err;
  try {
    await handler({ entry: table.entries[0], uid: UID });
  } catch (e) { err = e; }
  assert.ok(err);
  assert.equal(err.code, "storage_prefix_invalid");
  assert.equal(err.manualLocation, "loc_bad");
  assert.equal(err.message, "finalize handler failed");
});

test("Storage：getFiles 丟錯 → storage_cleanup_failed；訊息不含 uid", async () => {
  const table = {
    storageBuckets: ["b1"],
    entries: [
      { id: "loc_bad", db: "storage", action: "delete_storage", query: { kind: "storage_prefix", prefix: "{uid}/" } },
    ],
  };
  const storage = {
    bucket() { return { async getFiles() { throw new Error("boom"); } }; },
  };
  const handler = createStorageStepHandler({ storage, projectId: "proj", table });

  let err;
  try {
    await handler({ entry: table.entries[0], uid: UID });
  } catch (e) { err = e; }
  assert.ok(err);
  assert.equal(err.code, "storage_cleanup_failed");
  assert.equal(err.manualLocation, "loc_bad");
  assert.ok(!err.message.includes(UID));
});

test("canHandleStorage：非 storage 或 action 回 false", () => {
  assert.equal(canHandleStorage(null), false);
  assert.equal(canHandleStorage({ db: "firestore", action: "delete_storage" }), false);
  assert.equal(canHandleStorage({ db: "storage", action: "delete_x" }), false);
  assert.equal(canHandleStorage({ db: "storage", action: "delete_storage" }), true);
});

// ───────────────────────────── Auth ─────────────────────────────

test("Auth：統計兩份文件被刪、別人的不動；delete + getUser not-found → done、writes 2", async () => {
  const db = createFakeFirestore({
    [`${SUMMARY_COLLECTION}/${UID}`]: { total: 1 },
    [`${QUEUE_COLLECTION}/${UID}`]: { hold: true },
    [`${SUMMARY_COLLECTION}/${OTHER_UID}`]: { total: 2 },
    [`${QUEUE_COLLECTION}/${OTHER_UID}`]: { hold: true },
  });
  let deleteCalled = false;
  const authAdmin = {
    async deleteUser() { deleteCalled = true; },
    async getUser() {
      const e = new Error("not found");
      e.code = "auth/user-not-found";
      throw e;
    },
  };
  const handler = createAuthStepHandler({ db, authAdmin, revokeApple: NO_APPLE });
  const result = await handler({ locationId: "_auth", uid: UID });

  assert.equal(result.done, true);
  assert.equal(result.reads, 0);
  assert.equal(result.writes, 2);
  assert.equal(deleteCalled, true);

  const dump = db.dump();
  assert.equal(`${SUMMARY_COLLECTION}/${UID}` in dump, false);
  assert.equal(`${QUEUE_COLLECTION}/${UID}` in dump, false);
  assert.equal(`${SUMMARY_COLLECTION}/${OTHER_UID}` in dump, true);
  assert.equal(`${QUEUE_COLLECTION}/${OTHER_UID}` in dump, true);
});

test("Auth：delete 後仍存在 → auth_delete_failed；統計先同批刪掉；訊息不含 uid", async () => {
  const db = createFakeFirestore({
    [`${SUMMARY_COLLECTION}/${UID}`]: { total: 1 },
    [`${QUEUE_COLLECTION}/${UID}`]: { hold: true },
  });
  const authAdmin = {
    async deleteUser() {},
    async getUser() { return { uid: UID }; },
  };
  const handler = createAuthStepHandler({ db, authAdmin, revokeApple: NO_APPLE });

  let err;
  try {
    await handler({ locationId: "_auth", uid: UID });
  } catch (e) { err = e; }
  assert.ok(err);
  assert.equal(err.code, "auth_delete_failed");
  assert.ok(!err.message.includes(UID));

  // 統計兩份文件已同批刪除（即使 auth 失敗）
  const dump = db.dump();
  assert.equal(`${SUMMARY_COLLECTION}/${UID}` in dump, false);
  assert.equal(`${QUEUE_COLLECTION}/${UID}` in dump, false);
});

test("canHandleAuth：null/undefined 回 true，其他回 false", () => {
  assert.equal(canHandleAuth(null), true);
  assert.equal(canHandleAuth(undefined), true);
  assert.equal(canHandleAuth({}), false);
});

// ───────────────────────────── 收據白名單 ─────────────────────────────

test("Receipt：白名單欄位、無 leak、totalsByAction 過濾、expireAt 正確", () => {
  const completedAt = 1700000000000;
  const data = {
    uid: UID,
    seed: "SEED_XYZ_UNIQUE_VALUE",
    seedCommitment: "a".repeat(64),
    summaryHash: "b".repeat(64),
    confirmedPlanDigest: "c".repeat(64),
    confirmedBy: "owner-x",
    requestedAt: 111,
    executionStartedAt: 222,
    confirmedTableVersion: "v1.2.3",
    lockoutRestore: { version: 1 },
    summary: {
      displayName: "Alice Display",
      totalsByAction: {
        delete_user_doc: 1,
        BadKey: 2,
        "1bad": 3,
        neg: -1,
        dec: 1.5,
        ok_2: 5,
      },
    },
  };

  const receipt = buildReceipt({
    caseId: CASE_ID,
    data,
    completedAt,
    cpDeferredCount: 3,
    lineNoticeDelivered: true,
    Timestamp,
  });

  assert.deepEqual(Object.keys(receipt).sort(), [
    "caseId",
    "completedAt",
    "cpDeferredCount",
    "executionStartedAt",
    "expireAt",
    "lineNoticeDelivered",
    "requestedAt",
    "schemaVersion",
    "tableVersion",
    "totalsByAction",
  ].sort());

  assert.equal(receipt.schemaVersion, 1);
  assert.equal(receipt.caseId, CASE_ID);
  assert.equal(receipt.requestedAt, 111);
  assert.equal(receipt.executionStartedAt, 222);
  assert.equal(receipt.completedAt, completedAt);
  assert.equal(receipt.cpDeferredCount, 3);
  assert.equal(receipt.lineNoticeDelivered, true);
  assert.equal(receipt.tableVersion, "v1.2.3");
  assert.equal(receipt.expireAt.__ts, completedAt + RECEIPT_TTL_MS);
  assert.deepEqual(receipt.totalsByAction, { delete_user_doc: 1, ok_2: 5 });

  const json = JSON.stringify(receipt);
  assert.ok(!json.includes(UID));
  assert.ok(!json.includes("SEED_XYZ_UNIQUE_VALUE"));
  assert.ok(!json.includes("Alice Display"));
  assert.ok(!/[0-9a-f]{64}/.test(json));
});

test("Receipt：completedAt 非安全整數 → TypeError；caseId 不合法 → TypeError", () => {
  assert.throws(() => buildReceipt({
    caseId: CASE_ID,
    data: {},
    completedAt: -1,
    Timestamp,
  }), TypeError);
  assert.throws(() => buildReceipt({
    caseId: "bad-case",
    data: {},
    completedAt: 0,
    Timestamp,
  }), TypeError);
});

// ───────────────────────────── 完成終結器 ─────────────────────────────

function makeFinalizerSetup(overrides = {}) {
  const cpDoc = overrides.cpDoc !== undefined
    ? overrides.cpDoc
    : { status: "waiting", waiting: { a: 1, b: 2, c: 3 } };
  const initial = {
    [`accountDeletionRequests/${UID}`]: makeRequest({
      leaseUntil: 555,
      caseId: CASE_ID,
      ...(overrides.requestOverrides || {}),
    }),
  };
  if (cpDoc !== null) {
    // W9（§3.1832 第 6 題）：預設是本件確認（executionStartedAt 1000）後由站長執行的刪帳號移除工作；cpDoc 可覆寫
    initial[`cpRemovalJobs/${cpRemovalJobId(UID)}`] = {
      kind: "admin",
      reasonCode: "account_deleted",
      requestedAt: { toMillis: () => 2000 },
      ...cpDoc,
    };
  }
  const db = createFakeFirestore(initial);
  const cpDb = overrides.cpDb || db;
  const logger = createLogger();
  const notifyCalls = [];
  const notifyCompletion = overrides.notifyCompletion || (async (args) => {
    notifyCalls.push(args);
    return { delivered: true };
  });
  const finalize = createCompletionFinalizer({
    db,
    cpDb,
    FieldValue,
    Timestamp,
    now: () => 1700000000000,
    logger,
    notifyCompletion,
  });
  const ref = db.collection("accountDeletionRequests").doc(UID);
  return { db, finalize, ref, notifyCalls, logger };
}

test("Finalizer：完整流程寫收據、刪申請文件、通知一次；lineNoticeDelivered 為 true", async () => {
  const { db, finalize, ref, notifyCalls } = makeFinalizerSetup();
  const result = await finalize({ ref, uid: UID, caseId: CASE_ID, myLease: 555 });

  assert.equal(result.outcome, "completed");
  assert.equal(notifyCalls.length, 1);
  assert.deepEqual(notifyCalls[0], { uid: UID, caseId: CASE_ID });

  const dump = db.dump();
  assert.equal(`accountDeletionRequests/${UID}` in dump, false);
  const receipt = dump[`${RECEIPTS_COLLECTION}/${CASE_ID}`];
  assert.ok(receipt);
  assert.equal(receipt.lineNoticeDelivered, true);
  assert.equal(receipt.cpDeferredCount, 3);
});

test.each([
  ["waiting 三筆", { status: "waiting", waiting: { a: 1, b: 2, c: 3 } }, 3],
  ["done", { status: "done" }, 0],
  // W9：確認前排入的工作（例如上一次刪除留下的 done）不算本件 → 不知道延後數
  ["確認前排入的 done", { status: "done", requestedAt: { toMillis: () => 999 } }, null],
])("Finalizer：cpDeferredCount %s", async (label, cpDoc, expected) => {
  const { db, finalize, ref } = makeFinalizerSetup({ cpDoc });
  const result = await finalize({ ref, uid: UID, caseId: CASE_ID, myLease: 555 });
  assert.equal(result.outcome, "completed");
  const receipt = db.dump()[`${RECEIPTS_COLLECTION}/${CASE_ID}`];
  assert.equal(receipt.cpDeferredCount, expected);
});

test("Finalizer：cpDb 讀取丟錯 → cpDeferredCount null", async () => {
  const badCpDb = {
    collection() {
      return {
        doc() {
          return { async get() { throw new Error("boom"); } };
        },
      };
    },
  };
  const { db, finalize, ref } = makeFinalizerSetup({ cpDoc: null, cpDb: badCpDb });
  const result = await finalize({ ref, uid: UID, caseId: CASE_ID, myLease: 555 });
  assert.equal(result.outcome, "completed");
  const receipt = db.dump()[`${RECEIPTS_COLLECTION}/${CASE_ID}`];
  assert.equal(receipt.cpDeferredCount, null);
});

test("Finalizer：預先 claimed + delivered → 不呼叫通知、收據 delivered 仍 true", async () => {
  const { db, finalize, ref, notifyCalls } = makeFinalizerSetup({
    requestOverrides: {
      completionNoticeClaimedAt: 100,
      completionNoticeDelivered: true,
    },
  });
  const result = await finalize({ ref, uid: UID, caseId: CASE_ID, myLease: 555 });
  assert.equal(result.outcome, "completed");
  assert.equal(notifyCalls.length, 0);
  const receipt = db.dump()[`${RECEIPTS_COLLECTION}/${CASE_ID}`];
  assert.equal(receipt.lineNoticeDelivered, true);
});

test("Finalizer：租約不符 → raced 且零寫入", async () => {
  const { db, finalize, ref, notifyCalls } = makeFinalizerSetup({
    requestOverrides: { leaseUntil: 999 },
  });
  const snapshot = JSON.stringify(db.dump());
  const result = await finalize({ ref, uid: UID, caseId: CASE_ID, myLease: 555 });
  assert.equal(result.outcome, "raced");
  assert.equal(notifyCalls.length, 0);
  assert.equal(JSON.stringify(db.dump()), snapshot);
});

test("Finalizer：state 不是 executing → raced", async () => {
  const { db, finalize, ref, notifyCalls } = makeFinalizerSetup({
    requestOverrides: { state: "manual_review" },
  });
  const result = await finalize({ ref, uid: UID, caseId: CASE_ID, myLease: 555 });
  assert.equal(result.outcome, "raced");
  assert.equal(notifyCalls.length, 0);
  assert.ok(`accountDeletionRequests/${UID}` in db.dump());
});

test("Finalizer：caseId 不合法 → receipt_case_invalid、零寫入", async () => {
  const { db, finalize, ref } = makeFinalizerSetup();
  const snapshot = JSON.stringify(db.dump());
  let err;
  try {
    await finalize({ ref, uid: UID, caseId: "BAD", myLease: 555 });
  } catch (e) { err = e; }
  assert.ok(err);
  assert.equal(err.code, "receipt_case_invalid");
  assert.equal(JSON.stringify(db.dump()), snapshot);
});

test("Finalizer：收據已存在 → finalize_receipt_exists、不覆寫收據、不刪申請文件（§3.1809 第 2 項）", async () => {
  const { db, finalize, ref } = makeFinalizerSetup();
  await db.collection(RECEIPTS_COLLECTION).doc(CASE_ID).set({ marker: "existing" });
  let err;
  try {
    await finalize({ ref, uid: UID, caseId: CASE_ID, myLease: 555 });
  } catch (e) { err = e; }
  assert.ok(err);
  assert.equal(err.code, "finalize_receipt_exists");
  const dump = db.dump();
  assert.deepEqual(dump[`${RECEIPTS_COLLECTION}/${CASE_ID}`], { marker: "existing" });
  assert.ok(`accountDeletionRequests/${UID}` in dump);
});

test("Finalizer：交易讀完後收據才被建立 → create 提交失敗、整筆回滾、申請文件仍在（§3.1809 第 2 項）", async () => {
  const { db, finalize, ref } = makeFinalizerSetup();
  const receiptPath = `${RECEIPTS_COLLECTION}/${CASE_ID}`;
  const originalRun = db.runTransaction.bind(db);
  let txCount = 0;
  db.runTransaction = async (fn) => originalRun(async (tx) => {
    txCount += 1;
    const out = await fn(tx);
    // 第三個交易（交易 C）回傳前，模擬另一處先建立了收據
    if (txCount === 3) await db.doc(receiptPath).set({ marker: "raced-in" });
    return out;
  });
  let err;
  try {
    await finalize({ ref, uid: UID, caseId: CASE_ID, myLease: 555 });
  } catch (e) { err = e; }
  assert.ok(err);
  assert.equal(err.code, "finalize_receipt_exists");
  const dump = db.dump();
  assert.deepEqual(dump[receiptPath], { marker: "raced-in" });
  assert.ok(`accountDeletionRequests/${UID}` in dump);
});

test("執行器＋真終結器：收據已存在 → manual_review、manualStep finalize、申請文件不刪、收據不變", async () => {
  const nowMs = 1700000000000;
  const db = createFakeFirestore({
    [`accountDeletionRequests/${UID}`]: makeRequest({ leaseUntil: 0, caseId: CASE_ID }),
    [`${RECEIPTS_COLLECTION}/${CASE_ID}`]: { marker: "existing" },
  });
  const completionFinalizer = createCompletionFinalizer({
    db, FieldValue, Timestamp, now: () => nowMs, logger: createLogger(),
    notifyCompletion: async () => ({ delivered: true }),
  });
  const execute = createAccountDeletionExecutor({
    db, authAdmin: { getUser: async () => ({ disabled: true }) }, FieldValue, logger: createLogger(), now: () => nowMs,
    phaseHandlers: makeExecutablePhases(),
    loadTable: () => ({ entries: [] }),
    completionFinalizer,
  });
  const outcome = await execute(db.collection("accountDeletionRequests").doc(UID));
  assert.equal(outcome, "failed");
  const dump = db.dump();
  const doc = dump[`accountDeletionRequests/${UID}`];
  assert.ok(doc);
  assert.equal(doc.state, "manual_review");
  assert.equal(doc.manualStep, "finalize");
  assert.deepEqual(dump[`${RECEIPTS_COLLECTION}/${CASE_ID}`], { marker: "existing" });
});

test("Finalizer：沒注入 notifyCompletion → 不寫認領；交易 C 中斷後換有注入的終結器重跑，仍會通知一次（§3.1809 第 3 項）", async () => {
  const { db, ref } = makeFinalizerSetup();
  const nowMs = 1700000000000;
  const bare = createCompletionFinalizer({ db, FieldValue, Timestamp, now: () => nowMs, logger: createLogger() });

  // 讓第一次的交易 C 失敗（模擬中斷），觀察交易 A 是否寫了認領
  const originalRun = db.runTransaction.bind(db);
  let txCount = 0;
  db.runTransaction = async (fn) => {
    txCount += 1;
    if (txCount === 2) throw new Error("interrupted");
    return originalRun(fn);
  };
  let err;
  try {
    await bare({ ref, uid: UID, caseId: CASE_ID, myLease: 555 });
  } catch (e) { err = e; }
  assert.equal(err && err.code, "finalize_transaction_failed");
  const afterBare = db.dump()[`accountDeletionRequests/${UID}`];
  assert.ok(afterBare);
  assert.equal("completionNoticeClaimedAt" in afterBare, false);
  db.runTransaction = originalRun;

  const notifyCalls = [];
  const wired = createCompletionFinalizer({
    db, FieldValue, Timestamp, now: () => nowMs, logger: createLogger(),
    notifyCompletion: async (args) => { notifyCalls.push(args); return { delivered: true }; },
  });
  const result = await wired({ ref, uid: UID, caseId: CASE_ID, myLease: 555 });
  assert.equal(result.outcome, "completed");
  assert.equal(notifyCalls.length, 1);
  assert.equal(db.dump()[`${RECEIPTS_COLLECTION}/${CASE_ID}`].lineNoticeDelivered, true);
});

test("Finalizer：沒注入 notifyCompletion 且一次完成 → 收據 lineNoticeDelivered false、未寫認領", async () => {
  const { db, ref } = makeFinalizerSetup();
  const bare = createCompletionFinalizer({ db, FieldValue, Timestamp, now: () => 1700000000000, logger: createLogger() });
  const result = await bare({ ref, uid: UID, caseId: CASE_ID, myLease: 555 });
  assert.equal(result.outcome, "completed");
  assert.equal(db.dump()[`${RECEIPTS_COLLECTION}/${CASE_ID}`].lineNoticeDelivered, false);
});

test("Finalizer：沒注入 notifyCompletion → 記一筆 logger.error，只帶案號（§3.1812 第 2 項）；有注入則不記", async () => {
  const errors = [];
  const levelLogger = { info: () => {}, warn: () => {}, error: (...a) => errors.push(a) };
  const { db, ref } = makeFinalizerSetup();
  const bare = createCompletionFinalizer({ db, FieldValue, Timestamp, now: () => 1700000000000, logger: levelLogger });
  const result = await bare({ ref, uid: UID, caseId: CASE_ID, myLease: 555 });
  assert.equal(result.outcome, "completed");
  assert.deepEqual(errors, [["[accountDeletionFinalize] notifyCompletion not injected", { caseId: CASE_ID }]]);
  assert.equal(JSON.stringify(errors).includes(UID), false);

  const injectedErrors = [];
  const setup = makeFinalizerSetup();
  const withNotify = createCompletionFinalizer({
    db: setup.db, FieldValue, Timestamp, now: () => 1700000000000,
    logger: { info: () => {}, warn: () => {}, error: (...a) => injectedErrors.push(a) },
    notifyCompletion: async () => ({ delivered: true }),
  });
  assert.equal((await withNotify({ ref: setup.ref, uid: UID, caseId: CASE_ID, myLease: 555 })).outcome, "completed");
  assert.deepEqual(injectedErrors, []);
});

// ───────────────────────────── 執行器串接 ─────────────────────────────

function makeExecutablePhases() {
  const handlers = {};
  for (const step of EXEC_STEPS) {
    handlers[step] = async () => ({ done: true, writes: 0, reads: 0 });
  }
  return handlers;
}

test("執行器：注入 completionFinalizer 回 completed → 結果 completed", async () => {
  const db = createFakeFirestore({
    [`accountDeletionRequests/${UID}`]: makeRequest({ leaseUntil: 0 }),
  });
  const nowMs = 1700000000000;
  let called = 0;
  const execute = createAccountDeletionExecutor({
    db, authAdmin: { getUser: async () => ({ disabled: true }) }, FieldValue, logger: createLogger(), now: () => nowMs,
    phaseHandlers: makeExecutablePhases(),
    loadTable: () => ({ entries: [] }),
    completionFinalizer: async () => { called += 1; return { outcome: "completed" }; },
  });
  const ref = db.collection("accountDeletionRequests").doc(UID);
  const outcome = await execute(ref);
  assert.equal(outcome, "completed");
  assert.equal(called, 1);
});

test("執行器：finalizer 丟 {code:'x'} → manual_review 且 manualStep === 'finalize'", async () => {
  const db = createFakeFirestore({
    [`accountDeletionRequests/${UID}`]: makeRequest({ leaseUntil: 0 }),
  });
  const nowMs = 1700000000000;
  const execute = createAccountDeletionExecutor({
    db, authAdmin: { getUser: async () => ({ disabled: true }) }, FieldValue, logger: createLogger(), now: () => nowMs,
    phaseHandlers: makeExecutablePhases(),
    loadTable: () => ({ entries: [] }),
    completionFinalizer: async () => { throw { code: "x" }; },
  });
  const ref = db.collection("accountDeletionRequests").doc(UID);
  const outcome = await execute(ref);
  assert.equal(outcome, "failed");
  const doc = db.dump()[`accountDeletionRequests/${UID}`];
  assert.equal(doc.state, "manual_review");
  assert.equal(doc.manualStep, "finalize");
});

test("執行器：不注入 finalizer → 仍回 phases_done", async () => {
  const db = createFakeFirestore({
    [`accountDeletionRequests/${UID}`]: makeRequest({ leaseUntil: 0 }),
  });
  const nowMs = 1700000000000;
  const execute = createAccountDeletionExecutor({
    db, authAdmin: { getUser: async () => ({ disabled: true }) }, FieldValue, logger: createLogger(), now: () => nowMs,
    phaseHandlers: makeExecutablePhases(),
    loadTable: () => ({ entries: [] }),
  });
  const ref = db.collection("accountDeletionRequests").doc(UID);
  const outcome = await execute(ref);
  assert.equal(outcome, "phases_done");
});

test("執行器：finalizer 回 raced → 仍走釋放租約並回 raced", async () => {
  const db = createFakeFirestore({
    [`accountDeletionRequests/${UID}`]: makeRequest({ leaseUntil: 0 }),
  });
  const nowMs = 1700000000000;
  const execute = createAccountDeletionExecutor({
    db, authAdmin: { getUser: async () => ({ disabled: true }) }, FieldValue, logger: createLogger(), now: () => nowMs,
    phaseHandlers: makeExecutablePhases(),
    loadTable: () => ({ entries: [] }),
    completionFinalizer: async () => ({ outcome: "raced" }),
  });
  const ref = db.collection("accountDeletionRequests").doc(UID);
  const outcome = await execute(ref);
  assert.equal(outcome, "raced");
  const doc = db.dump()[`accountDeletionRequests/${UID}`];
  assert.equal("leaseUntil" in doc, false);
});

test("順序：_residual_scan → _auth → finalize 才被呼叫", async () => {
  const db = createFakeFirestore({
    [`accountDeletionRequests/${UID}`]: makeRequest({ leaseUntil: 0 }),
  });
  const nowMs = 1700000000000;
  const order = [];
  const phaseHandlers = makeExecutablePhases();
  phaseHandlers.residual_scan = async () => {
    order.push("_residual_scan");
    return { done: true, writes: 0, reads: 0 };
  };
  phaseHandlers.auth = async () => {
    order.push("_auth");
    return { done: true, writes: 0, reads: 0 };
  };
  const execute = createAccountDeletionExecutor({
    db, authAdmin: { getUser: async () => ({ disabled: true }) }, FieldValue, logger: createLogger(), now: () => nowMs,
    phaseHandlers,
    loadTable: () => ({ entries: [] }),
    completionFinalizer: async () => {
      order.push("finalize");
      return { outcome: "completed" };
    },
  });
  const ref = db.collection("accountDeletionRequests").doc(UID);
  const outcome = await execute(ref);
  assert.equal(outcome, "completed");

  const iResidual = order.indexOf("_residual_scan");
  const iAuth = order.indexOf("_auth");
  const iFinalize = order.indexOf("finalize");
  assert.ok(iResidual >= 0, `order=${order.join(",")}`);
  assert.ok(iAuth > iResidual, `order=${order.join(",")}`);
  assert.ok(iFinalize > iAuth, `order=${order.join(",")}`);
});

// 第 ④ 批審查補測（§3.1807 B）：LINE secret 讀取失敗不中斷收尾；已認領未送達的中斷重跑不重發
test("Finalizer＋真通知器：LINE secret 讀取失敗 → 不往外丟、收據 lineNoticeDelivered false、申請文件刪除", async () => {
  const { createDeletionCompletedLineNotifier, createLinePushText } = require("../../functions/account-deletion-line-notice");
  const LINE_UID = "U" + "0123456789abcdef".repeat(2);
  const db = createFakeFirestore({
    [`accountDeletionRequests/${LINE_UID}`]: makeRequest({ leaseUntil: 555, caseId: CASE_ID }),
    "accountDeletionConfig/runtime": { completionLineNoticeEnabled: true },
  });
  const logger = createLogger();
  let messagingApiLoaded = 0;
  const pushText = createLinePushText({
    getMessagingApi: () => {
      messagingApiLoaded += 1;
      return { MessagingApiClient: function Client() { this.pushMessage = async () => {}; } };
    },
    getChannelAccessToken: () => {
      throw new Error("secret unavailable");
    },
  });
  const notifyCompletion = createDeletionCompletedLineNotifier({
    db,
    FieldValue,
    logger,
    now: () => 1700000000000,
    pushText,
  });
  const finalize = createCompletionFinalizer({
    db,
    cpDb: null,
    FieldValue,
    Timestamp,
    now: () => 1700000000000,
    logger,
    notifyCompletion,
  });
  const ref = db.collection("accountDeletionRequests").doc(LINE_UID);
  const result = await finalize({ ref, uid: LINE_UID, caseId: CASE_ID, myLease: 555 });

  assert.equal(result.outcome, "completed");
  assert.equal(messagingApiLoaded, 1);
  const dump = db.dump();
  assert.equal(`accountDeletionRequests/${LINE_UID}` in dump, false);
  assert.equal(dump[`${RECEIPTS_COLLECTION}/${CASE_ID}`].lineNoticeDelivered, false);
  assert.equal(JSON.stringify(dump[`${RECEIPTS_COLLECTION}/${CASE_ID}`]).includes(LINE_UID), false);
  assert.equal(JSON.stringify(logger._logs).includes(LINE_UID), false);
});

test("Finalizer：已認領但未寫 delivered（推播後中斷）→ 重跑不再通知、收據 delivered false", async () => {
  const { db, finalize, ref, notifyCalls } = makeFinalizerSetup({
    requestOverrides: { completionNoticeClaimedAt: 100 },
  });
  const result = await finalize({ ref, uid: UID, caseId: CASE_ID, myLease: 555 });
  assert.equal(result.outcome, "completed");
  assert.equal(notifyCalls.length, 0);
  assert.equal(db.dump()[`${RECEIPTS_COLLECTION}/${CASE_ID}`].lineNoticeDelivered, false);
});

test("Finalizer＋真通知器：登入來源為 Apple → 不推播、不保留額度，收尾照常完成", async () => {
  const { createDeletionCompletedLineNotifier } = require("../../functions/account-deletion-line-notice");
  const APPLE_UID = "U" + "a".repeat(32);
  const db = createFakeFirestore({
    [`accountDeletionRequests/${APPLE_UID}`]: makeRequest({ leaseUntil: 555, caseId: CASE_ID }),
    "accountDeletionConfig/runtime": { completionLineNoticeEnabled: true },
    [`authSources/${APPLE_UID}`]: { provider: "apple" },
  });
  const logger = createLogger();
  const pushed = [];
  const notifyCompletion = createDeletionCompletedLineNotifier({
    db,
    FieldValue,
    logger,
    now: () => 1700000000000,
    pushText: async (message) => { pushed.push(message); },
  });
  const finalize = createCompletionFinalizer({
    db,
    cpDb: null,
    FieldValue,
    Timestamp,
    now: () => 1700000000000,
    logger,
    notifyCompletion,
  });
  const ref = db.collection("accountDeletionRequests").doc(APPLE_UID);
  const result = await finalize({ ref, uid: APPLE_UID, caseId: CASE_ID, myLease: 555 });

  assert.equal(result.outcome, "completed");
  assert.equal(pushed.length, 0);
  const dump = db.dump();
  assert.equal(`accountDeletionRequests/${APPLE_UID}` in dump, false);
  assert.equal(dump[`${RECEIPTS_COLLECTION}/${CASE_ID}`].lineNoticeDelivered, false);
  assert.equal(Object.keys(dump).some((key) => key.startsWith("accountDeletionLimits/")), false);
});

// ───────────────────────────── Apple 會員 ─────────────────────────────

test("Auth：沒有給撤銷步驟就不建立", () => {
  assert.throws(() => createAuthStepHandler({ db: createFakeFirestore({}), authAdmin: {} }), TypeError);
});

test("Auth：撤銷未完成 → done:false、不清統計、不碰登入帳號；完成時併入讀寫數", async () => {
  const db = createFakeFirestore({
    [`${SUMMARY_COLLECTION}/${UID}`]: { total: 1 },
    [`${QUEUE_COLLECTION}/${UID}`]: { hold: true },
  });
  let authCalls = 0;
  const authAdmin = {
    async deleteUser() { authCalls += 1; },
    async getUser() { throw Object.assign(new Error("x"), { code: "auth/user-not-found" }); },
  };
  const seen = [];
  let done = false;
  const handler = createAuthStepHandler({
    db,
    authAdmin,
    revokeApple: async (args) => { seen.push(args); return { done, reads: 2, writes: 1 }; },
  });
  const ctx = { locationId: "_auth", uid: UID, caseId: CASE_ID };

  assert.deepEqual(await handler(ctx), { done: false, reads: 2, writes: 1, scanCursor: null });
  assert.equal(authCalls, 0);
  assert.equal(`${QUEUE_COLLECTION}/${UID}` in db.dump(), true);
  assert.equal(`${SUMMARY_COLLECTION}/${UID}` in db.dump(), true);

  done = true;
  assert.deepEqual(await handler(ctx), { done: true, reads: 2, writes: 3 });
  assert.equal(authCalls, 1);
  assert.deepEqual(seen, [{ uid: UID, caseId: CASE_ID }, { uid: UID, caseId: CASE_ID }]);
});

function appleSeed() {
  return {
    [`appleIdentities/${"a".repeat(64)}`]: { uid: UID },
    [`appleIdentities/${"b".repeat(64)}`]: { uid: UID },
    [`appleIdentities/${"c".repeat(64)}`]: { uid: OTHER_UID },
    [`authSources/${UID}`]: { provider: "apple" },
    [`authSources/${OTHER_UID}`]: { provider: "apple" },
  };
}

function appleFinalizer(extra = {}) {
  const db = createFakeFirestore({
    [`accountDeletionRequests/${UID}`]: makeRequest({ leaseUntil: 555 }),
    ...appleSeed(),
    ...extra,
  });
  const logger = createLogger();
  const finalize = createCompletionFinalizer({
    db, cpDb: null, FieldValue, Timestamp, now: () => 1700000000000, logger,
    notifyCompletion: async () => ({ delivered: false }),
  });
  const run = () => finalize({ ref: db.collection("accountDeletionRequests").doc(UID), uid: UID, caseId: CASE_ID, myLease: 555 });
  return { db, run };
}

const appleKeys = (db) => Object.keys(db.dump()).filter((key) => /^(appleIdentities|authSources)\//.test(key)).sort();

test("Finalizer：本人的 Apple 對照全部與登入來源和申請文件一起刪，別人的不動", async () => {
  const { db, run } = appleFinalizer();
  assert.deepEqual(await run(), { outcome: "completed" });
  assert.deepEqual(appleKeys(db), [`appleIdentities/${"c".repeat(64)}`, `authSources/${OTHER_UID}`]);
  assert.equal(`accountDeletionRequests/${UID}` in db.dump(), false);
});

test("Finalizer：收據已存在 → 整筆不寫，Apple 對照與登入來源留著", async () => {
  const { db, run } = appleFinalizer({ [`${RECEIPTS_COLLECTION}/${CASE_ID}`]: { caseId: CASE_ID } });
  await assert.rejects(run(), (error) => error.code === "finalize_receipt_exists");
  assert.equal(appleKeys(db).length, 5);
  assert.equal(`accountDeletionRequests/${UID}` in db.dump(), true);
});

test("Finalizer：查 Apple 對照失敗 → 整筆不寫", async () => {
  const { db, run } = appleFinalizer();
  const original = db.collection.bind(db);
  db.collection = (name) => (name === "appleIdentities"
    ? { where: () => ({ get: async () => { throw new Error("query failed"); } }) }
    : original(name));
  await assert.rejects(run(), (error) => error.code === "finalize_transaction_failed");
  assert.equal(`accountDeletionRequests/${UID}` in db.dump(), true);
  assert.equal(`${RECEIPTS_COLLECTION}/${CASE_ID}` in db.dump(), false);
  assert.equal(appleKeys(db).length, 5);
});

test("Finalizer：最後一筆交易沒有提交成功 → Apple 對照與登入來源和申請文件都還在", async () => {
  const { db, run } = appleFinalizer();
  const original = db.runTransaction.bind(db);
  db.runTransaction = (fn) => original(async (tx) => {
    let removingRequest = false;
    const wrapped = {};
    for (const name of ["get", "getAll", "create", "set", "update", "delete"]) {
      wrapped[name] = (...args) => {
        if (name === "delete" && args[0].path === `accountDeletionRequests/${UID}`) removingRequest = true;
        return tx[name](...args);
      };
    }
    const value = await fn(wrapped);
    if (removingRequest) throw new Error("commit failed");
    return value;
  });
  await assert.rejects(run(), (error) => error.code === "finalize_transaction_failed");
  assert.equal(appleKeys(db).length, 5);
  assert.equal(`accountDeletionRequests/${UID}` in db.dump(), true);
});
