"use strict";

// saveModerationWords 對真 Firestore Emulator 的並行實測：記憶體替身無法證明真實交易的衝突重試。
// 詞庫一律用假詞。
//
// 只能在 Firestore Emulator 內執行（不在 tests/unit/）：
//   npm run test:functions:emulator
// 沒有 FIRESTORE_EMULATOR_HOST 或 project id 不是 demo- 開頭時直接失敗，避免 Admin SDK 連到正式專案。

const path = require("path");

const FUNCTIONS_DIR = path.resolve(__dirname, "..", "..", "functions");
const DEPS_DIR = process.env.EMULATOR_FUNCTIONS_DEPS_DIR || FUNCTIONS_DIR;
const fromFunctions = (id) => require(require.resolve(id, { paths: [DEPS_DIR] }));
const { initializeApp, deleteApp } = fromFunctions("firebase-admin/app");
const { getFirestore, FieldValue } = fromFunctions("firebase-admin/firestore");
const { HttpsError } = fromFunctions("firebase-functions/v2/https");
const { createSaveModerationWordsHandler } = require("../../functions/content-filter-admin");

const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || "";
const PROJECT_ID = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "demo-delete-event";
const DOC = "moderationWords/level2";
const RUNS = Array.from({ length: 10 }, (_, i) => i + 1);

jest.setTimeout(120000);

let app, db;

beforeAll(() => {
  if (!EMULATOR_HOST) throw new Error("FIRESTORE_EMULATOR_HOST 未設定：本檔只能在 firebase emulators:exec 內執行");
  if (!PROJECT_ID.startsWith("demo-")) throw new Error("project id 必須是 demo- 開頭，避免連到正式專案：" + PROJECT_ID);
  app = initializeApp({ projectId: PROJECT_ID }, "moderation-words-emulator-" + Date.now());
  db = getFirestore(app);
});

afterAll(async () => { if (app) await deleteApp(app); });

test.each(RUNS)("第 %i 次：兩人帶同一版本同時送，只有一個成功", async () => {
  await db.doc(DOC).delete();
  const writeAuditEntry = jest.fn(async () => {});
  const handler = createSaveModerationWordsHandler({
    db,
    HttpsError,
    FieldValue,
    logger: { info() {}, warn() {}, error() {} },
    getCallerAccessContext: async () => ({ role: "super_admin" }),
    writeAuditEntry,
  });
  const call = (uid, zh) => handler({ auth: { uid }, data: { level: 2, expectedVersion: 0, zh: [zh], en: [], except: [] } });

  const results = await Promise.allSettled([call("uidA", "戊己"), call("uidB", "庚辛")]);

  const won = results.filter((r) => r.status === "fulfilled");
  const lost = results.filter((r) => r.status === "rejected");
  expect(won).toHaveLength(1);
  expect(lost).toHaveLength(1);
  expect(lost[0].reason).toMatchObject({ code: "aborted", message: "WORDS_CONFLICT" });
  expect((await db.doc(DOC).get()).data()).toMatchObject({ version: 1 });
  expect(writeAuditEntry).toHaveBeenCalledTimes(1);
});
