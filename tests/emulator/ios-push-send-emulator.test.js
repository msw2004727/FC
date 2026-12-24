"use strict";

/**
 * iPhone App 推播發送與分流：真 Firestore 模擬器上的併發（各情境連跑 10 次）。
 *
 *   npx firebase emulators:exec --only firestore --project demo-ios-push \
 *     "npx jest tests/emulator/ios-push-send-emulator.test.js --runInBand"
 * 沒有本機模擬器位址或 project id 不是 demo- 開頭時直接失敗（不跳過）。
 */

const path = require("path");
const vm = require("vm");
const crypto = require("crypto");
const { taipeiDayKey } = require("../../functions/notification-fields");
const { uidHashOf } = require("../../functions/web-push-validate");

const OPS_FILE = path.resolve(__dirname, "ios-push-send-emulator-ops.js");
const nativeRequire = vm.runInThisContext("process").getBuiltinModule("module").createRequire(OPS_FILE);

const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || "";
const PROJECT_ID = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "";
const RUNS = Array.from({ length: 10 }, (_, index) => index + 1);
const DAY = 24 * 60 * 60 * 1000;

jest.setTimeout(60000);

let ops;
let uid;

beforeAll(() => {
  if (!/^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(EMULATOR_HOST)) {
    throw new Error("FIRESTORE_EMULATOR_HOST 未指向本機模擬器");
  }
  if (!PROJECT_ID.startsWith("demo-")) throw new Error("project id 必須是 demo- 開頭");
  ops = nativeRequire(OPS_FILE).createOps(PROJECT_ID);
});

afterAll(async () => {
  if (ops) await ops.close();
});

beforeEach(async () => {
  const res = await fetch(
    `http://${EMULATOR_HOST}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    { method: "DELETE" },
  );
  if (!res.ok) throw new Error("清空 emulator 失敗：" + res.status);
  ops.reset();
  uid = `U${crypto.randomBytes(16).toString("hex")}`;
  const later = ops.Timestamp.fromMillis(Date.now() + DAY);
  await ops.db.collection("webPushControl").doc("sender").set({ sendEnabled: true, iosMode: "on" });
  await ops.db.collection("users").doc(uid).set({ role: "user" });
  await ops.db.collection("iosAppConsents").doc(uid)
    .set({ schema: 1, versions: { "ios-1": { acceptedAt: "seed", via: "in_app" } } });
  await ops.db.collection("iosPushDevices").doc("d".repeat(32)).set({
    uid, token: "ab".repeat(32), releaseHash: "c".repeat(64), mode: "normal", expireAt: later,
  });
  await ops.db.collection("webPushSubscriptions").doc("s1").set({
    uid,
    endpoint: "https://fcm.googleapis.com/fcm/send/seed",
    keys: { p256dh: "p", auth: "a" },
    vapidKeyId: ops.settings.WEB_PUSH_VAPID_KEY_ID,
  });
});

const QUEUE_ID = "a".repeat(32);
const fields = () => ({
  schema: 1, source: "registration", kind: "signup", recipientUid: uid,
  title: "通知標題", body: "通知內文", status: "pending",
  createdAt: ops.Timestamp.now(), expireAt: ops.Timestamp.fromMillis(Date.now() + DAY),
});
const seedWeb = () => ops.db.collection("webPushQueue").doc(QUEUE_ID)
  .set({ ...fields(), appBody: "短內文", url: "/inbox" });
const ids = async (collection) => (await ops.db.collection(collection).get()).docs.map((doc) => doc.id).sort();
const dailyCount = async () => {
  const snap = await ops.db.collection("webPushDaily").doc(`${taipeiDayKey(Date.now())}_${uidHashOf(uid)}`).get();
  return snap.exists ? snap.data().count : 0;
};

// 兩次觸發用同一份快照；奇偶次交換先後並錯開幾毫秒
function together(run, first, second) {
  const gap = [0, 0, 3, 3, 10, 10, 25, 25, 60, 60][run - 1];
  const delayed = (fn, ms) => new Promise((resolve, rejectRun) => {
    setTimeout(() => fn().then(resolve, rejectRun), ms);
  });
  return Promise.all([delayed(first, run % 2 ? 0 : gap), delayed(second, run % 2 ? gap : 0)]);
}

test.each(RUNS)("同一份 iosPushQueue 同時觸發兩次只送一次 第 %i 次", async (run) => {
  await ops.db.collection("iosPushQueue").doc(QUEUE_ID).set({ ...fields(), path: "/inbox" });
  const first = await ops.iosTrigger(QUEUE_ID);
  const second = await ops.iosTrigger(QUEUE_ID);
  await together(run, first, second);
  expect(ops.counters.apple).toBe(1);
  expect((await ops.db.collection("iosPushQueue").doc(QUEUE_ID).get()).data())
    .toMatchObject({ status: "done", outcome: "sent" });
});

test.each(RUNS)("同一份 webPushQueue 同時觸發兩次只轉交一次、每日計數只加一 第 %i 次", async (run) => {
  await seedWeb();
  const first = await ops.webTrigger(QUEUE_ID);
  const second = await ops.webTrigger(QUEUE_ID);
  await together(run, first, second);
  expect(await ids("iosPushQueue")).toEqual([QUEUE_ID]);
  expect(await dailyCount()).toBe(1);
  expect(ops.counters.web).toBe(0);
});

test.each(RUNS)("App 全部沒收下時補送網頁只補一次 第 %i 次", async (run) => {
  ops.setAppleResult("rejected");
  await seedWeb();
  await (await ops.webTrigger(QUEUE_ID))();
  const first = await ops.iosTrigger(QUEUE_ID);
  const second = await ops.iosTrigger(QUEUE_ID);
  await together(run, first, second);
  expect(ops.counters.apple).toBe(1);
  expect(await ids("webPushQueue")).toEqual([QUEUE_ID, `${QUEUE_ID}_web`]);

  // 補送這一步本身被同時呼叫兩次，也只有一次寫得進去
  await ops.db.collection("webPushQueue").doc(`${QUEUE_ID}_web`).delete();
  const created = await together(run, () => ops.enqueueWebFallback(QUEUE_ID), () => ops.enqueueWebFallback(QUEUE_ID));
  expect(created.sort()).toEqual([false, true]);

  const webFirst = await ops.webTrigger(`${QUEUE_ID}_web`);
  const webSecond = await ops.webTrigger(`${QUEUE_ID}_web`);
  await together(run, webFirst, webSecond);
  expect(ops.counters.web).toBe(1);
  expect(await dailyCount()).toBe(1);
});

const seedEvent = (eventId) => ops.db.collection("events").doc(eventId)
  .set({ title: "假活動", date: "2030/01/02 19:00", location: "假球場", status: "cancelled" });

test.each(RUNS)("取消通知同時呼叫三次只成立一筆、計一次 第 %i 次", async () => {
  await seedEvent("e1");
  const outcomes = await Promise.all([1, 2, 3].map(() => ops.notifyCancelled(uid, "e1")));
  expect(outcomes.sort()).toEqual(["duplicate", "duplicate", "queued"]);
  expect(await ids("iosPushQueue")).toHaveLength(1);
  const counts = (await ops.db.collection("webPushDaily").get()).docs.map((doc) => doc.data().count);
  expect(counts).toEqual([1, 1]);
});

test.each(RUNS)("多場活動同時取消不超過每人每日上限 第 %i 次", async () => {
  const events = Array.from({ length: 12 }, (_, index) => `e${index}`);
  await Promise.all(events.map(seedEvent));
  const outcomes = await Promise.all(events.map((eventId) => ops.notifyCancelled(uid, eventId)));
  const queued = outcomes.filter((outcome) => outcome === "queued").length;
  expect(queued).toBeLessThanOrEqual(10);
  expect(await ids("iosPushQueue")).toHaveLength(queued);
  expect(queued).toBeGreaterThan(0);
});
