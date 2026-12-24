"use strict";

/**
 * 刪除完成查詢：查詢當下剛好完成（顧問 §3.2215 Q8、§3.2217）。真的 Firestore 模擬器、真的收尾交易。
 *   npx firebase emulators:exec --only firestore --project demo-acctdel-lookup "npx jest tests/emulator/account-deletion-status-lookup-emulator.test.js --runInBand"
 * 沒有 FIRESTORE_EMULATOR_HOST 或 project id 不是 demo- 開頭時直接失敗（不跳過），避免連到正式專案。
 */

const path = require("path");
const crypto = require("crypto");

const FUNCTIONS_DIR = path.resolve(__dirname, "..", "..", "functions");
const fromFunctions = (id) => require(require.resolve(id, { paths: [FUNCTIONS_DIR] }));
const { initializeApp, deleteApp } = fromFunctions("firebase-admin/app");
const { getFirestore, FieldValue, Timestamp } = fromFunctions("firebase-admin/firestore");

const {
  createAccountDeletionStatusLookupHandler,
  generateStatusCode,
  taipeiNoonMs,
} = require("../../functions/account-deletion-status-lookup");
const { generateCaseId } = require("../../functions/account-deletion-self");
const { createCompletionFinalizer } = require("../../functions/account-deletion-finalize-handlers");

const PROJECT_ID = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "";
const RUNS = 10;
const NOW = Date.now();
const DAY = 86400000;
const silent = { info: () => {}, warn: () => {}, error: () => {} };

class FakeHttpsError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

jest.setTimeout(120000);

let app;
let db;

beforeAll(() => {
  if (!process.env.FIRESTORE_EMULATOR_HOST || !PROJECT_ID.startsWith("demo-")) {
    throw new Error("只能在 demo 專案的 Firestore 模擬器執行");
  }
  app = initializeApp({ projectId: PROJECT_ID }, "status-lookup-emu");
  db = getFirestore(app);
});

afterAll(async () => {
  await deleteApp(app);
});

async function seed(label, index) {
  const uid = `U${String(index).padStart(2, "0")}${label.repeat(30)}`;
  const code = generateStatusCode(crypto.randomInt);
  const caseId = generateCaseId({ nowMs: NOW, randomInt: crypto.randomInt });
  const ref = db.collection("accountDeletionRequests").doc(uid);
  await ref.set({
    state: "executing", requestedAt: NOW - 10 * DAY, summaryHash: "a".repeat(64), summaryIssuedAt: NOW - 9 * DAY,
    executionStartedAt: NOW - DAY, manualFrom: null, withdrawnBy: null, completedAt: null,
    caseId, statusCode: code, execCursor: "step3_ready", leaseUntil: 555,
  });
  const finalize = createCompletionFinalizer({
    db, FieldValue, Timestamp, now: () => NOW, logger: silent, notifyCompletion: async () => ({ delivered: false }),
  });
  return { code, run: () => finalize({ ref, uid, caseId, myLease: 555 }) };
}

const lookupWith = (database) => createAccountDeletionStatusLookupHandler({
  db: database, HttpsError: FakeHttpsError, logger: silent, now: () => NOW,
});

test(`兩次讀取之間剛好完成：連跑 ${RUNS} 次都回已完成`, async () => {
  for (let i = 0; i < RUNS; i += 1) {
    const { code, run } = await seed("a", i);
    let outcome = null;
    const between = {
      collection: (name) => {
        const real = db.collection(name);
        if (name !== "accountDeletionRequests") return real;
        return {
          where: (...args) => ({
            limit: (n) => ({
              get: async () => {
                outcome = await run();
                return real.where(...args).limit(n).get();
              },
            }),
          }),
        };
      },
    };
    await expect(lookupWith(between)({ data: { code } })).resolves.toEqual({
      status: "completed", completedAt: taipeiNoonMs(NOW),
    });
    expect(outcome).toEqual({ outcome: "completed" });
  }
});

test(`查詢與收尾同時跑：連跑 ${RUNS} 次只會是處理中或已完成`, async () => {
  const lookup = lookupWith(db);
  const seen = {};
  for (let i = 0; i < RUNS; i += 1) {
    const { code, run } = await seed("b", i);
    expect((await lookup({ data: { code } })).status).toBe("pending");
    const finishing = run();
    const results = [];
    for (let k = 0; k < 6; k += 1) {
      results.push(lookup({ data: { code } }));
      await new Promise((resolve) => setTimeout(resolve, k * 3));
    }
    for (const result of await Promise.all(results)) {
      expect(["pending", "completed"]).toContain(result.status);
      seen[result.status] = (seen[result.status] || 0) + 1;
    }
    expect((await finishing).outcome).toBe("completed");
    expect((await lookup({ data: { code } })).status).toBe("completed");
  }
  process.stdout.write(`同時查詢結果分布：${JSON.stringify(seen)}\n`);
});
