"use strict";

// socialAction 對真 Firestore Emulator 的實測（build-spec B.10 第 8 點）：
// 單元測試的假 Firestore 無法覆蓋的部分——getAll、set merge＋FieldValue.delete、tx.update 遇已刪訊息回 NOT_FOUND
// 的退路、並發交易重試（同日多人併封、雙方同時申請）。
//:
//   npx firebase emulators:exec --only firestore --project demo-social-graph "npx jest --runInBand tests/emulator/social-graph-emulator.test.js"
// 憑證隔離：沒有 FIRESTORE_EMULATOR_HOST、project id 不是 demo- 開頭、或設了 GOOGLE_APPLICATION_CREDENTIALS 時直接失敗（不跳過）。

const path = require("path");

const FUNCTIONS_DIR = path.resolve(__dirname, "..", "..", "functions");
const fromFunctions = (id) => require(require.resolve(id, { paths: [FUNCTIONS_DIR] }));
const { initializeApp, deleteApp } = fromFunctions("firebase-admin/app");
const { getFirestore, FieldValue, Timestamp } = fromFunctions("firebase-admin/firestore");
const { createSocialActionHandler, socialDayKey } = require("../../functions/social-graph");

const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || "";
const PROJECT_ID = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "demo-social-graph";
const REPEAT = Number(process.env.SOCIAL_EMU_REPEAT || 10);
const logger = { log() {}, info() {}, warn() {}, error() {} };

class HttpsError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

const NOW = Date.UTC(2026, 11, 8, 2, 0, 0);
const DAY = socialDayKey(NOW);
const uid = (n) => "U" + n.toString(16).padStart(32, "0");
const A = uid(0xa);
const B = uid(0xb);

jest.setTimeout(120000);

let app;
let db;

beforeAll(() => {
  if (!EMULATOR_HOST) throw new Error("FIRESTORE_EMULATOR_HOST 未設定：本檔只能對模擬器執行");
  if (!PROJECT_ID.startsWith("demo-")) throw new Error("project id 必須是 demo- 開頭：" + PROJECT_ID);
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) throw new Error("請清空 GOOGLE_APPLICATION_CREDENTIALS 再跑（憑證隔離）");
  app = initializeApp({ projectId: PROJECT_ID }, "social-graph-emu-" + Date.now());
  db = getFirestore(app);
});

afterAll(async () => { if (app) await deleteApp(app); });

async function clearAll() {
  for (const name of ["users", "socialGraph", "friendRequests", "siteConfig"]) {
    await db.recursiveDelete(db.collection(name));
  }
}

async function seedUsers(n) {
  const batch = db.batch();
  for (let i = 0; i < n; i += 1) {
    batch.set(db.collection("users").doc(uid(0x100 + i)), { displayName: `人${i}`, pictureUrl: `https://img.example/${i}.png` });
  }
  batch.set(db.collection("users").doc(A), { displayName: "阿明", pictureUrl: "https://img.example/a.png" });
  batch.set(db.collection("users").doc(B), { displayName: "小美", pictureUrl: "https://img.example/b.png" });
  await batch.commit();
}

function handler(now = NOW) {
  let seq = 0;
  return createSocialActionHandler({
    db, FieldValue, Timestamp, HttpsError, logger, now: () => now,
    newInboxId: () => `frq_emu${Date.now().toString(36)}${(seq += 1)}`,
  });
}

const call = (h, caller, data) => h({ auth: { uid: caller }, data });
const read = async (p) => (await db.doc(p).get()).data();

beforeEach(async () => {
  await clearAll();
  await seedUsers(8);
});

test("follow：graph、avatars（merge）、flw_ 通知；unfollow 後 entry 與 avatars 鍵都刪除", async () => {
  const h = handler();
  await call(h, A, { action: "follow", peerUid: B });
  expect((await read(`socialGraph/${A}`)).entries[B]).toMatchObject({ f: true, n: "小美" });
  expect(await read(`socialGraph/${A}/meta/avatars`)).toEqual({ [B]: "https://img.example/b.png" });
  const notice = await read(`users/${B}/inbox/flw_${DAY}`);
  expect(notice).toMatchObject({ typeName: "關注", body: "阿明 關注了你", meta: { count: 1 } });
  expect(notice.createdAt).toBeTruthy();
  await call(h, A, { action: "unfollow", peerUid: B });
  expect((await read(`socialGraph/${A}`)).entries).toEqual({});
  expect(await read(`socialGraph/${A}/meta/avatars`)).toEqual({});
});

test("頭像變成不合法：set merge 搭 FieldValue.delete 移除該鍵", async () => {
  const h = handler();
  await call(h, A, { action: "follow", peerUid: B });
  await call(h, A, { action: "unfollow", peerUid: B });
  await db.collection("users").doc(B).set({ displayName: "小美", pictureUrl: "javascript:alert(1)" });
  await call(h, A, { action: "follow", peerUid: B });
  expect(await read(`socialGraph/${A}/meta/avatars`)).toEqual({});
});

test("收件匣訊息被刪後 cancel／accept：真 Firestore 回 NOT_FOUND，退路略過收件匣仍成功", async () => {
  const h = handler();
  await call(h, A, { action: "request", peerUid: B });
  const req = await read(`friendRequests/${A}__${B}`);
  await db.doc(`users/${B}/inbox/${req.inboxMsgId}`).delete();
  await expect(call(h, B, { action: "accept", peerUid: A })).resolves.toMatchObject({ entry: { f: true, fr: true } });
  expect((await read(`friendRequests/${A}__${B}`)).status).toBe("accepted");
  expect((await db.collection(`users/${B}/inbox`).get()).size).toBe(0);
});

test("收件匣訊息在：accept 只改 actionStatus，其他欄位不動", async () => {
  const h = handler();
  await call(h, A, { action: "request", peerUid: B });
  const req = await read(`friendRequests/${A}__${B}`);
  const before = await read(`users/${B}/inbox/${req.inboxMsgId}`);
  await call(h, B, { action: "accept", peerUid: A });
  const after = await read(`users/${B}/inbox/${req.inboxMsgId}`);
  expect(after).toEqual({ ...before, actionStatus: "approved" });
  expect(req.purgeAt).toBeInstanceOf(Timestamp);
});

describe(`並發（連跑 ${REPEAT} 次）`, () => {
  for (let round = 1; round <= REPEAT; round += 1) {
    test(`第 ${round} 輪：8 人同時關注同一人 → 一封通知、count 8、followers 8 人不重複`, async () => {
      const h = handler();
      const followers = Array.from({ length: 8 }, (_, i) => uid(0x100 + i));
      await Promise.all(followers.map((f) => call(h, f, { action: "follow", peerUid: B })));
      const notice = await read(`users/${B}/inbox/flw_${DAY}`);
      expect(notice.meta.count).toBe(8);
      expect(new Set(notice.meta.followers.map((f) => f.uid))).toEqual(new Set(followers));
      expect((await db.collection(`users/${B}/inbox`).get()).size).toBe(1);
    });

    test(`第 ${round} 輪：雙方同時申請 → 成為好友，兩邊 pending 清空`, async () => {
      const h = handler();
      const results = await Promise.allSettled([
        call(h, A, { action: "request", peerUid: B }),
        call(h, B, { action: "request", peerUid: A }),
      ]);
      expect(results.every((r) => r.status === "fulfilled")).toBe(true);
      const ga = await read(`socialGraph/${A}`);
      const gb = await read(`socialGraph/${B}`);
      expect(ga.entries[B]).toMatchObject({ f: true, fr: true });
      expect(gb.entries[A]).toMatchObject({ f: true, fr: true });
      expect(ga.pendingOut).toEqual({});
      expect(ga.pendingIn).toEqual({});
      expect(gb.pendingOut).toEqual({});
      expect(gb.pendingIn).toEqual({});
      const statuses = [(await read(`friendRequests/${A}__${B}`)).status, (await read(`friendRequests/${B}__${A}`)).status];
      expect(statuses).toEqual(["accepted", "accepted"]);
      // 先送出的那封申請訊息（在後到者的收件匣）要被標成 approved
      const inboxA = (await db.collection(`users/${A}/inbox`).get()).docs.map((d) => d.data().actionStatus);
      const inboxB = (await db.collection(`users/${B}/inbox`).get()).docs.map((d) => d.data().actionStatus);
      expect([...inboxA, ...inboxB]).toEqual(["approved"]);
    });
  }
});
