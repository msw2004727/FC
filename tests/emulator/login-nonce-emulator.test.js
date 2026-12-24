"use strict";

// consumeLoginNonce 對真 Firestore Emulator 的實測：同時送只有一個成功，假資料庫無法證明這一點。
//
//   npx firebase emulators:exec --only firestore --project demo-login-nonce "npx jest --runInBand tests/emulator/login-nonce-emulator.test.js"
// 憑證隔離：沒有 FIRESTORE_EMULATOR_HOST、project id 不是 demo- 開頭、或設了 GOOGLE_APPLICATION_CREDENTIALS 時直接失敗（不跳過）。

const crypto = require("crypto");
const path = require("path");

const FUNCTIONS_DIR = path.resolve(__dirname, "..", "..", "functions");
const fromFunctions = (id) => require(require.resolve(id, { paths: [FUNCTIONS_DIR] }));
const { initializeApp, deleteApp } = fromFunctions("firebase-admin/app");
const { getFirestore } = fromFunctions("firebase-admin/firestore");
const { LOGIN_NONCES_COLLECTION, consumeLoginNonce } = require("../../functions/login-nonce");

const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || "";
const PROJECT_ID = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "demo-login-nonce";
const REPEAT = 10;
const NOW = Date.UTC(2026, 11, 24, 3, 0, 0);

jest.setTimeout(120000);

let app;
let db;

beforeAll(() => {
  if (!EMULATOR_HOST) throw new Error("FIRESTORE_EMULATOR_HOST 未設定：本檔只能對模擬器執行");
  if (!PROJECT_ID.startsWith("demo-")) throw new Error("project id 必須是 demo- 開頭：" + PROJECT_ID);
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) throw new Error("請清空 GOOGLE_APPLICATION_CREDENTIALS 再跑（憑證隔離）");
  app = initializeApp({ projectId: PROJECT_ID }, "login-nonce-emu-" + Date.now());
  db = getFirestore(app);
});

afterAll(async () => { if (app) await deleteApp(app); });

const newNonce = () => crypto.randomBytes(32).toString("hex");
const consume = (nonce) => consumeLoginNonce({ db, nonce, purpose: "apple", nowMs: NOW });

test("文件只有三個欄位，第二次拒絕", async () => {
  const nonce = newNonce();
  await consume(nonce);
  const snapshot = await db.collection(LOGIN_NONCES_COLLECTION).doc(nonce).get();
  expect(Object.keys(snapshot.data()).sort()).toEqual(["expiresAt", "purpose", "usedAt"]);
  expect(snapshot.data().purpose).toBe("apple");
  expect(snapshot.data().expiresAt.toMillis()).toBe(NOW + 24 * 60 * 60 * 1000);
  await expect(consume(nonce)).rejects.toMatchObject({ code: "nonce_replayed" });
});

test("同時送只有一個成功，連跑 10 次", async () => {
  for (let round = 0; round < REPEAT; round += 1) {
    const nonce = newNonce();
    const results = await Promise.allSettled([consume(nonce), consume(nonce), consume(nonce)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    for (const result of results.filter((item) => item.status === "rejected")) {
      expect(result.reason.code).toBe("nonce_replayed");
    }
  }
});
