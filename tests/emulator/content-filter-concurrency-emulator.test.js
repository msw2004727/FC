"use strict";

// 文字過濾對真 Firestore Emulator 的並行實測：記憶體替身把交易排隊執行，無法證明真實衝突重試。
// 詞庫一律用假詞：甲乙丙＝一級、戊己＝二級。
//
// 只能在 Firestore Emulator 內執行（不在 tests/unit/）：
//   npm run test:functions:emulator
// 沒有 FIRESTORE_EMULATOR_HOST 或 project id 不是 demo- 開頭時直接失敗，避免 Admin SDK 連到正式專案。

const path = require("path");

const FUNCTIONS_DIR = path.resolve(__dirname, "..", "..", "functions");
const DEPS_DIR = process.env.EMULATOR_FUNCTIONS_DEPS_DIR || FUNCTIONS_DIR;
const fromFunctions = (id) => require(require.resolve(id, { paths: [DEPS_DIR] }));
const { initializeApp, deleteApp } = fromFunctions("firebase-admin/app");
const { getFirestore, FieldValue, Timestamp } = fromFunctions("firebase-admin/firestore");
const { HttpsError } = fromFunctions("firebase-functions/v2/https");
const { createContentFilterSource } = require("../../functions/content-filter-words");
const { createContentModerator } = require("../../functions/content-filter-moderation");
const { createRestoreModeratedContentHandler } = require("../../functions/content-filter-restore");
const { createSubmitReportHandler } = require("../../functions/moderation");

const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || "";
const PROJECT_ID = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "demo-delete-event";
const RUNS = Array.from({ length: 10 }, (_, i) => i + 1);
const PARALLEL = 12;

jest.setTimeout(120000);

let app, db;
const quiet = { info() {}, warn() {}, error() {} };

beforeAll(async () => {
  if (!EMULATOR_HOST) throw new Error("FIRESTORE_EMULATOR_HOST 未設定：本檔只能在 firebase emulators:exec 內執行");
  if (!PROJECT_ID.startsWith("demo-")) throw new Error("project id 必須是 demo- 開頭，避免連到正式專案：" + PROJECT_ID);
  app = initializeApp({ projectId: PROJECT_ID }, "content-filter-emulator-" + Date.now());
  db = getFirestore(app);
});

afterAll(async () => { if (app) await deleteApp(app); });

async function reset() {
  for (const name of ["moderationOriginals", "reportTargets", "reportThrottle", "events", "users", "moderationWords", "moderationConfig"]) {
    await db.recursiveDelete(db.collection(name));
  }
  await db.doc("moderationConfig/runtime").set({ contentFilterMode: "enforce" });
  await db.doc("moderationWords/level1").set({ version: 1, zh: ["甲乙丙"], en: [], except: [] });
  await db.doc("moderationWords/level2").set({ version: 1, zh: ["戊己"], en: [], except: [] });
  await db.doc("events/ev1").set({ title: "測試活動" });
  await db.doc("users/superUid").set({ role: "super_admin" });
}

const moderator = () => createContentModerator({
  db,
  FieldValue,
  Timestamp,
  logger: quiet,
  source: createContentFilterSource({ db, logger: quiet }),
  // 固定在事後處理的日期下限之後。
  now: () => Date.parse("2027-02-01T10:00:00+08:00"),
});
const comment = (body) => ({ authorUid: "authorUid", authorName: "A", body, deleted: false, visibility: "public" });
// 建立時間取真實快照的 createTime，和觸發事件帶的是同一個值。
const createTimeOf = async (id) => (await db.doc(`events/ev1/comments/${id}`).get()).createTime;
const run = async (m, id, body, createTime) => m.moderate({
  type: "comment", eventDocId: "ev1", commentId: id, data: comment(body),
  createTime: createTime || await createTimeOf(id),
});
const size = async (name) => (await db.collection(name).get()).size;

test.each(RUNS)("第 %i 次：同一留言同時送達多次，只處理一次", async () => {
  await reset();
  await db.doc("events/ev1/comments/c1").set(comment("甲乙丙"));
  const m = moderator();
  const results = await Promise.all(Array.from({ length: PARALLEL }, () => run(m, "c1", "甲乙丙")));
  expect(results).toEqual(Array(PARALLEL).fill({ level: 1 }));
  expect(await size("moderationOriginals")).toBe(1);
  expect(await size("reportTargets")).toBe(1);
  expect((await db.collection("reportTargets").get()).docs[0].data()).toMatchObject({ count: 0, cycle: 1 });
  expect(await size("users/authorUid/inbox")).toBe(1);
  expect(await size("users/superUid/inbox")).toBe(1);
  expect((await db.collection("reportThrottle").get()).docs.map((d) => d.data().notified)).toEqual([1]);
});

test.each(RUNS)("第 %i 次：多則同時命中，全部建項目、管理員通知恰好 10 封", async () => {
  await reset();
  const ids = Array.from({ length: PARALLEL }, (_, i) => `c${i}`);
  await Promise.all(ids.map((id) => db.doc(`events/ev1/comments/${id}`).set(comment("甲乙丙"))));
  const m = moderator();
  await Promise.all(ids.map((id) => run(m, id, "甲乙丙")));
  expect(await size("moderationOriginals")).toBe(PARALLEL);
  expect(await size("reportTargets")).toBe(PARALLEL);
  expect(await size("users/superUid/inbox")).toBe(10);
});

test.each(RUNS)("第 %i 次：還原同時送多次只成功一次，內文與原本相同", async () => {
  await reset();
  await db.doc("events/ev1/comments/c1").set(comment("前戊己後"));
  expect(await run(moderator(), "c1", "前戊己後")).toEqual({ level: 2, maskedBody: "前＊＊後" });
  const targetId = (await db.collection("moderationOriginals").get()).docs[0].id;
  const handler = createRestoreModeratedContentHandler({
    db,
    HttpsError,
    FieldValue,
    logger: quiet,
    getCallerAccessContext: async () => ({ role: "super_admin" }),
    writeAuditEntry: async () => {},
  });
  const results = await Promise.allSettled(Array.from({ length: PARALLEL }, () => handler({
    auth: { uid: "superUid" }, data: { reportTargetId: targetId },
  })));
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect((await db.doc("events/ev1/comments/c1").get()).data()).toEqual(comment("前戊己後"));
  const originals = (await db.collection("moderationOriginals").get()).docs.map((d) => d.data());
  expect(originals).toEqual([expect.objectContaining({ restored: true })]);
  expect(originals[0]).not.toHaveProperty("body");
  // 建立事件重送：內容不再被改。
  const m = moderator();
  const resent = await Promise.all(Array.from({ length: PARALLEL }, () => run(m, "c1", "前戊己後")));
  expect(resent).toEqual(Array(PARALLEL).fill({ level: 1 }));
  expect((await db.doc("events/ev1/comments/c1").get()).data()).toEqual(comment("前戊己後"));
  expect(await size("moderationOriginals")).toBe(1);
});

test.each(RUNS)("第 %i 次：系統項目上多人同時檢舉、同一人重送，管理員只通知一次", async () => {
  await reset();
  for (const name of ["reports", "reportTargets", "reportThrottle"]) await db.recursiveDelete(db.collection(name));
  await db.doc("events/ev1/comments/c1").set(comment("甲乙丙"));
  await run(moderator(), "c1", "甲乙丙");
  for (const doc of (await db.collection("users/superUid/inbox").get()).docs) await doc.ref.delete();
  const submit = createSubmitReportHandler({
    db, HttpsError, FieldValue, Timestamp, logger: quiet, pmBuildConversationId: () => "c",
  });
  const uids = Array.from({ length: PARALLEL }, (_, i) => `reporter${i % (PARALLEL / 2)}`);
  const results = await Promise.all(uids.map((uid) => submit({
    auth: { uid }, data: { targetType: "comment", eventId: "ev1", commentId: "c1", reason: "spam" },
  })));
  expect(results).toEqual(Array(PARALLEL).fill({ ok: true }));
  expect((await db.collection("reportTargets").get()).docs[0].data()).toMatchObject({ count: PARALLEL / 2, cycle: 1 });
  expect(await size("users/superUid/inbox")).toBe(1);
});

test.each(RUNS)("第 %i 次：同代號同內文重建要重新處理，各自的重送只處理一次", async () => {
  await reset();
  const ref = db.doc("events/ev1/comments/c1");
  await ref.set(comment("甲乙丙"));
  const first = await createTimeOf("c1");
  const m = moderator();
  await run(m, "c1", "甲乙丙", first);
  await ref.delete();
  await ref.set(comment("甲乙丙"));
  const second = await createTimeOf("c1");
  expect(second.isEqual(first)).toBe(false);
  const results = await Promise.all(Array.from(
    { length: PARALLEL }, (_, i) => run(m, "c1", "甲乙丙", i % 2 ? second : first),
  ));
  expect(results).toEqual(Array(PARALLEL).fill({ level: 1 }));
  expect((await ref.get()).data()).toMatchObject({ deleted: true, body: "" });
  const originals = (await db.collection("moderationOriginals").get()).docs.map((d) => d.data());
  expect(originals).toHaveLength(2);
  expect(originals.filter((o) => o.contentCreateTime.isEqual(second))).toHaveLength(1);
  expect(originals.filter((o) => o.contentCreateTime.isEqual(first))).toHaveLength(1);
  expect(await size("users/authorUid/inbox")).toBe(2);
});
