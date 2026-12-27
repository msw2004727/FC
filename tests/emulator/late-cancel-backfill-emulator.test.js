"use strict";

/**
 * 臨時取消記點補寫（A7）的模擬器層測試：真查詢（兩個等號條件、state 單一條件）與真交易併發重試。
 *
 * index.js 用 registration-callable-harness 在 vm（主 realm）載入、接真的 firebase-admin/firestore；
 * late-cancel.js 與 user-attendance-stats.js 的交易 callback 也要在主 realm，才會被真 SDK 認得，所以一併用原生 require 載入。
 * 注意：Firestore 模擬器不檢查複合索引，本檔不能證明正式庫不需索引（兩個條件都是等號，靠單欄索引合併）。
 *
 * 只能在 Firestore 模擬器內執行：
 *   npx firebase emulators:exec --only firestore --project demo-late-cancel "npx jest tests/emulator/late-cancel-backfill-emulator.test.js --runInBand"
 * 沒有 FIRESTORE_EMULATOR_HOST 或 project id 不是 demo- 開頭時直接失敗（不跳過），避免連到正式專案。
 */

const path = require("path");
const vm = require("vm");

const { loadFunctionsIndex } = require("../unit/registration-callable-harness");

const FUNCTIONS_INDEX = path.resolve(__dirname, "..", "..", "functions", "index.js");
const nativeRequire = vm.runInThisContext("process").getBuiltinModule("module").createRequire(FUNCTIONS_INDEX);

const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || "";
const PROJECT_ID = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "";

const HOUR = 3600000;
const DAY = 86400000;
const U_SELF = `U${"a1".repeat(16)}`;
const U_SUPER = `U${"b2".repeat(16)}`;
const EVENT_ID = "ce_1800000000000_emu";

jest.setTimeout(120000);

let adminApp;
let adminFirestore;
let app;
let db;
let fn;

beforeAll(() => {
  if (!EMULATOR_HOST) throw new Error("FIRESTORE_EMULATOR_HOST 未設定：本檔只能在 firebase emulators:exec 內執行");
  if (!PROJECT_ID.startsWith("demo-")) throw new Error("project id 必須是 demo- 開頭，避免連到正式專案：" + PROJECT_ID);
  adminApp = nativeRequire("firebase-admin/app");
  adminFirestore = nativeRequire("firebase-admin/firestore");
  app = adminApp.initializeApp({ projectId: PROJECT_ID });
  db = adminFirestore.getFirestore(app);
  fn = loadFunctionsIndex({
    stubs: {
      "firebase-admin/app": { ...adminApp, initializeApp: () => app },
      "firebase-admin/firestore": adminFirestore,
      "./late-cancel": nativeRequire("./late-cancel"),
      "./user-attendance-stats": nativeRequire("./user-attendance-stats"),
    },
  }).exports;
});

afterAll(async () => {
  if (app) await adminApp.deleteApp(app);
});

beforeEach(async () => {
  const res = await fetch(
    `http://${EMULATOR_HOST}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    { method: "DELETE" }
  );
  if (!res.ok) throw new Error("清空 emulator 失敗：" + res.status);
});

async function seed(docs) {
  const batch = db.batch();
  for (const [docPath, data] of Object.entries(docs)) batch.set(db.doc(docPath), data);
  await batch.commit();
}
const read = async (docPath) => (await db.doc(docPath).get()).data();
const ago = (ms) => adminFirestore.Timestamp.fromMillis(Date.now() - ms);
const user = (uid, extra = {}) => ({ uid, lineUserId: uid, name: "n", role: "user", exp: 100, ...extra });
const mark = (uid, extra = {}) => ({
  eventId: EVENT_ID, eventDocId: EVENT_ID, uid, regDocIds: ["r1"],
  state: "pending", cancelledAt: ago(DAY), createdAt: ago(DAY), ...extra,
});

test("真查詢：文件代號與 uid 各查一次兩個等號條件，待補改 voided", async () => {
  await seed({
    [`users/${U_SUPER}`]: user(U_SUPER, { role: "super_admin" }),
    "users/legacy-doc": user(U_SELF, { lateCancelLevel: "red" }),
    "lateCancelMarks/m1": mark(U_SELF),
    "lateCancelMarks/m2": mark("legacy-doc"),
    "lateCancelMarks/m3": mark(U_SELF, { state: "done" }),
  });
  await fn.clearLateCancelRed({ auth: { uid: U_SUPER, token: {} }, data: { targetUid: "legacy-doc" } });
  expect((await read("lateCancelMarks/m1")).state).toBe("voided");
  expect((await read("lateCancelMarks/m2")).state).toBe("voided");
  expect((await read("lateCancelMarks/m3")).state).toBe("done");
});

test("真查詢與併發交易：兩次補寫同時跑，每筆只加一次", async () => {
  const early = Date.now() - 2 * DAY;
  await seed({
    [`users/${U_SELF}`]: user(U_SELF),
    "lateCancelMarks/z-early": mark(U_SELF, { cancelledAt: adminFirestore.Timestamp.fromMillis(early) }),
    "lateCancelMarks/a-late": mark(U_SELF),
  });
  await Promise.all([fn.reconcileUserAttendanceStatsWeekly(), fn.reconcileUserAttendanceStatsWeekly()]);
  const after = await read(`users/${U_SELF}`);
  expect(after.lateCancelTotal).toBe(2);
  expect(after.lateCancelRecent).toHaveLength(2);
  expect((await read("lateCancelMarks/z-early")).state).toBe("done");
  expect((await read("lateCancelMarks/a-late")).state).toBe("done");
});

test("併發取消（交易重試）：同場只建立一份、只加一次", async () => {
  const pad = (n) => String(n).padStart(2, "0");
  const start = new Date(Date.now() + HOUR + 8 * HOUR);
  const date = `${start.getUTCFullYear()}/${pad(start.getUTCMonth() + 1)}/${pad(start.getUTCDate())} ${pad(start.getUTCHours())}:${pad(start.getUTCMinutes())}~23:59`;
  const reg = (id) => ({ id, userId: U_SELF, userName: "self", status: "confirmed", participantType: "self" });
  await seed({
    [`users/${U_SELF}`]: user(U_SELF),
    [`events/${EVENT_ID}`]: {
      id: EVENT_ID, title: "t", date, location: "l", type: "play", status: "open", max: 10,
      current: 2, waitlist: 0, participants: [], waitlistNames: [],
    },
    [`events/${EVENT_ID}/registrations/r1`]: reg("r1"),
    [`events/${EVENT_ID}/registrations/r2`]: reg("r2"),
  });
  const cancel = (id) => fn.cancelRegistration({
    auth: { uid: U_SELF, token: {} },
    data: { eventId: EVENT_ID, registrationIds: [id], reason: "user_cancel", requestId: `emu-${id}` },
  });
  await Promise.all([cancel("r1"), cancel("r2")]);
  expect((await db.collection("lateCancelMarks").get()).size).toBe(1);
  expect((await read(`users/${U_SELF}`)).lateCancelTotal).toBe(1);
  expect((await read(`lateCancelMarks/${EVENT_ID}_${U_SELF}`)).state).toBe("done");
});
