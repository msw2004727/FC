"use strict";

/**
 * 活動取消、時間地點改變的 iPhone App 推播：走真的 enqueuePrivilegedLineNotification（整份 index.js）。
 */

const crypto = require("crypto");
const { loadFunctionsIndex, createFakeFirestore, FakeTimestamp, FieldValue } = require("./registration-callable-harness");
const { createSendIosPushFromQueueHandler } = require("../../functions/ios-push-sender");

const HOST = `U${"1".repeat(32)}`;
const MEMBER = `U${"2".repeat(32)}`;
const OTHER = `U${"3".repeat(32)}`;
const DAY = 24 * 60 * 60 * 1000;
const CLIENT_TITLE = "呼叫端標題";
const CLIENT_BODY = "呼叫端內文";

const user = (uid, extra = {}) => ({ uid, role: "user", ...extra });
const bound = (uid) => user(uid, { lineUserId: uid, lineNotify: { bound: true, settings: { activity: true } } });
const consent = (extra = {}) => ({ schema: 1, versions: { "ios-1": { acceptedAt: 1, via: "in_app" } }, ...extra });
const device = (uid, extra = {}) => ({
  uid, token: "ab".repeat(32), releaseHash: "c".repeat(64), mode: "normal",
  expireAt: FakeTimestamp.fromMillis(Date.now() + DAY), ...extra,
});
const event = (extra = {}) => ({
  id: "ce_demo", title: "假活動", date: "2030/01/02 19:00~21:00", location: "假球場",
  status: "cancelled", creatorUid: HOST, ...extra,
});

function setup({ control = { sendEnabled: true, iosMode: "on" }, ev = event(), extra = {}, drop = [] } = {}) {
  const seed = {
    [`users/${HOST}`]: bound(HOST),
    [`users/${MEMBER}`]: bound(MEMBER),
    "events/doc1": ev,
    "events/doc1/registrations/r1": { userId: MEMBER, status: "confirmed" },
    "webPushControl/sender": control,
    [`iosPushDevices/${"d".repeat(32)}`]: device(MEMBER),
    [`iosAppConsents/${MEMBER}`]: consent(),
    ...extra,
  };
  drop.forEach((path) => { delete seed[path]; });
  const index = loadFunctionsIndex();
  const fake = createFakeFirestore(seed);
  // 通知節流計數用的 db.getAll，假資料庫沒有
  fake.db.getAll = (...refs) => Promise.all(refs.map((ref) => ref.get()));
  index.harness.current = fake;
  const call = (data = {}, caller = HOST) => index.exports.enqueuePrivilegedLineNotification({
    auth: { uid: caller, token: { role: "user" } },
    data: {
      uid: MEMBER, title: CLIENT_TITLE, body: CLIENT_BODY, category: "activity",
      source: "template:event_cancelled", eventId: "ce_demo", ...data,
    },
  });
  const docs = async (collection) => (await fake.db.collection(collection).get()).docs
    .map((doc) => ({ id: doc.id, ...doc.data() }));
  const pushes = () => docs("iosPushQueue");
  return { fake, call, docs, pushes, logs: index.harness.logs };
}

const changed = (eventChanges, extra = {}) => ({ source: "template:event_changed", eventChanges, ...extra });
const openEvent = () => event({ status: "open" });
const readsOf = (fake) => fake.state.readLog.map((r) => r.path || r.query);

test.each([
  ["event_cancelled", event(), {}],
  ["event_changed", openEvent(), changed(["time"])],
])("%s 關閉活動通知就停止查詢，LINE 照送", async (kind, ev, data) => {
  const env = setup({
    ev,
    extra: {
      [`users/${MEMBER}`]: {
        ...bound(MEMBER),
        appNotify: { activity: false },
      },
    },
  });

  await expect(env.call(data)).resolves.toMatchObject({ queued: true });

  expect(env.logs.filter((l) => l[1] === "[iosPushEventNotice]")).toEqual([
    ["info", "[iosPushEventNotice]", { kind, outcome: "user_off" }],
  ]);

  expect(readsOf(env.fake).filter((p) =>
    p.startsWith("iosPushDevices") || p.startsWith("iosAppConsents")
  )).toEqual([]);

  expect(await env.pushes()).toHaveLength(0);
  expect(await env.docs("linePushQueue")).toHaveLength(1);
});

describe("送出的內容", () => {
  test("取消：App 寫一筆推播，LINE 照送；文字由後端產生、不含地點", async () => {
    const env = setup();
    await expect(env.call()).resolves.toMatchObject({ queued: true, skipped: false });
    const [push, ...rest] = await env.pushes();
    expect(rest).toHaveLength(0);
    expect(push).toMatchObject({
      schema: 1, source: "eventNotice", kind: "event_cancelled", recipientUid: MEMBER, status: "pending",
      title: "活動取消通知", body: "很抱歉通知您，以下活動因故取消：\n假活動\n2030/01/02 19:00~21:00",
      path: "/events/doc1",
    });
    expect(JSON.stringify(push)).not.toContain("假球場");
    expect(JSON.stringify(push)).not.toContain("呼叫端");
    expect(await env.docs("linePushQueue")).toHaveLength(1);
    expect(JSON.stringify(env.logs.filter((l) => l[1] === "[iosPushEventNotice]"))).not.toContain(MEMBER);
  });

  test.each([[["time"]], [["location"]], [["time", "location"]]])("改變 %j：送活動變更通知", async (changes) => {
    const env = setup({ ev: openEvent() });
    await env.call(changed(changes));
    const [push] = await env.pushes();
    expect(push).toMatchObject({
      kind: "event_changed", title: "活動變更通知",
      body: "您報名的活動資訊有所變更，請留意：\n假活動\n2030/01/02 19:00~21:00",
    });
  });

  test("沒綁 LINE 的人收得到 App，Callable 回傳和原本一樣", async () => {
    const env = setup({ extra: { [`users/${MEMBER}`]: user(MEMBER) } });
    await expect(env.call()).resolves.toEqual({ queued: false, skipped: true, reason: "not_bound" });
    expect(await env.pushes()).toHaveLength(1);
    expect(await env.docs("linePushQueue")).toHaveLength(0);
  });

  test("受託人可以；候補的人收得到", async () => {
    const env = setup({
      ev: event({ creatorUid: OTHER, delegateUids: [HOST] }),
      extra: { "events/doc1/registrations/r1": { userId: MEMBER, status: "waitlisted" } },
    });
    await env.call();
    expect(await env.pushes()).toHaveLength(1);
  });
});

describe("一律不推", () => {
  const nothing = async (env, data, caller) => {
    await env.call(data, caller).catch((error) => {
      if (error.code !== "permission-denied") throw error;
    });
    expect(await env.pushes()).toHaveLength(0);
  };

  test.each([
    ["沒有同意紀錄", { drop: [`iosAppConsents/${MEMBER}`] }],
    ["撤回同意", { extra: { [`iosAppConsents/${MEMBER}`]: consent({ withdrawnAt: 2 }) } }],
    ["同意的是別的版本", { extra: { [`iosAppConsents/${MEMBER}`]: { schema: 1, versions: { "ios-0": {} } } } }],
    ["申請刪除中", { extra: { [`users/${MEMBER}`]: { ...bound(MEMBER), accountDeletionPending: true } } }],
    ["執行刪除中", { extra: { [`users/${MEMBER}`]: { ...bound(MEMBER), accountDeletionExecuting: true } } }],
    ["裝置已移除", { drop: [`iosPushDevices/${"d".repeat(32)}`] }],
    ["裝置已過期", {
      extra: { [`iosPushDevices/${"d".repeat(32)}`]: device(MEMBER, { expireAt: FakeTimestamp.fromMillis(1) }) },
    }],
    ["裝置只留最後一則", { extra: { [`iosPushDevices/${"d".repeat(32)}`]: device(MEMBER, { mode: "farewell" }) } }],
    ["收件人沒報名", { drop: ["events/doc1/registrations/r1"] }],
    ["收件人已取消報名", { extra: { "events/doc1/registrations/r1": { userId: MEMBER, status: "cancelled" } } }],
    ["活動沒有取消", { ev: openEvent() }],
    ["總開關 off", { control: { sendEnabled: true, iosMode: "off" } }],
    ["沒有總開關欄位", { control: { sendEnabled: true } }],
    ["推播總停", { control: { sendEnabled: false, iosMode: "on" } }],
    ["測試階段、收件人不是測試者", { control: { sendEnabled: true, iosMode: "test", iosTestUid: HOST } }],
  ])("%s", async (_name, options) => {
    await nothing(setup(options));
  });

  test("呼叫者不能管理這場活動", async () => {
    await nothing(setup(), {}, OTHER);
  });

  test("呼叫端指名沒報名的人", async () => {
    const env = setup({
      extra: {
        [`users/${OTHER}`]: user(OTHER),
        [`iosAppConsents/${OTHER}`]: consent(),
        [`iosPushDevices/${"e".repeat(32)}`]: device(OTHER),
      },
    });
    await nothing(env, { uid: OTHER });
  });

  test("沒帶活動代號、代號查無", async () => {
    await nothing(setup(), { eventId: undefined });
    await nothing(setup(), { eventId: "ce_none" });
  });

  test("改時間地點但活動已取消", async () => {
    await nothing(setup(), changed(["time"]));
  });

  test.each([
    ["沒帶欄位", undefined], ["空陣列", []], ["其他欄位", ["notes"]], ["夾帶其他欄位", ["time", "fee"]],
    ["字串", "time"],
  ])("說明、費用等小改不推：%s（也不讀總開關）", async (_name, eventChanges) => {
    const env = setup({ ev: openEvent() });
    await nothing(env, changed(eventChanges));
    expect(readsOf(env.fake)).not.toContain("webPushControl/sender");
  });

  test("測試階段、收件人是測試者才推", async () => {
    const env = setup({ control: { sendEnabled: true, iosMode: "test", iosTestUid: MEMBER } });
    await env.call();
    expect(await env.pushes()).toHaveLength(1);
  });
});

describe("總開關關閉與失敗時，LINE 那條路不變", () => {
  // 節流計數文件的分片與分鐘是隨機／跟著時間走，比對前拿掉
  const shape = (writes) => writes.map((w) => `${w.op} ${w.path
    .replace(/linePushQueue\/.*/, "linePushQueue").replace(/_s\d+$/, "").replace(/\/m\d+_/, "/minute_")}`);
  const lineTrace = async (env) => ({
    reply: { ...(await env.call()), queueId: "" },
    writes: shape(env.fake.state.writes.filter((w) => !w.path.startsWith("iosPushQueue")
      && !/webPushDaily\/iosev/.test(w.path))),
  });

  test("off：只多讀一次控制文件，寫入與回傳相同；60 秒內第二次不再讀", async () => {
    const off = setup({ control: { sendEnabled: true } });
    const baseline = setup({ control: { sendEnabled: true } });
    const offTrace = await lineTrace(off);
    // 基準：改用不會走 App 路徑的來源
    const baselineTrace = {
      reply: { ...(await baseline.call({ source: "template:event_relisted" })), queueId: "" },
      writes: shape(baseline.fake.state.writes),
    };
    expect(offTrace).toEqual(baselineTrace);
    const extraReads = readsOf(off.fake).filter((path) => path === "webPushControl/sender"
      || path.startsWith("iosPush") || path.startsWith("iosAppConsents"));
    expect(extraReads).toEqual(["webPushControl/sender"]);
    await off.call();
    expect(readsOf(off.fake).filter((path) => path === "webPushControl/sender")).toHaveLength(1);
  });

  test("App 這段讀取失敗：LINE 照送、回傳不變", async () => {
    const env = setup();
    const realCollection = env.fake.db.collection.bind(env.fake.db);
    env.fake.db.collection = (name) => {
      if (name === "iosPushDevices") throw new Error("boom");
      return realCollection(name);
    };
    await expect(env.call()).resolves.toMatchObject({ queued: true });
    expect(await realCollection("linePushQueue").get()).toMatchObject({ size: 1 });
    expect(env.logs.some((l) => l[1] === "[iosPushEventNotice]" && l[2].outcome === "error")).toBe(true);
  });
});

describe("不重送與每日上限", () => {
  test("同一內容重複呼叫只成立一次", async () => {
    const env = setup();
    await env.call();
    await env.call();
    await env.call();
    expect(await env.pushes()).toHaveLength(1);
    const counters = (await env.docs("webPushDaily")).filter((d) => d.id.startsWith("iosev"));
    expect(counters.map((d) => d.count)).toEqual([1, 1]);
  });

  const moveEvent = (env, hour) => env.fake.db.collection("events").doc("doc1")
    .update({ date: `2030/01/02 ${hour}:00~23:00`, updatedAt: FieldValue.serverTimestamp() });

  test("同一人同一場每天最多 3 則", async () => {
    const env = setup({ ev: openEvent() });
    for (const hour of [10, 11, 12, 13, 14]) {
      await moveEvent(env, hour);
      await env.call(changed(["time"]));
    }
    expect(await env.pushes()).toHaveLength(3);
  });

  test("同一人每天最多 10 則，換一場也一樣", async () => {
    const extra = {};
    for (let i = 2; i <= 12; i += 1) {
      extra[`events/doc${i}`] = event({ id: `ce_${i}`, creatorUid: HOST });
      extra[`events/doc${i}/registrations/r1`] = { userId: MEMBER, status: "confirmed" };
    }
    const env = setup({ extra });
    // LINE 對同一收件人另有每日上限，超過時 Callable 會回 RATE_LIMITED（App 那段已先跑完）
    for (let i = 2; i <= 12; i += 1) {
      await env.call({ eventId: `ce_${i}` }).catch((error) => {
        if (error.code !== "resource-exhausted") throw error;
      });
    }
    expect(await env.pushes()).toHaveLength(10);
  });
});

describe("發送端", () => {
  const apnsKey = JSON.stringify({
    keyId: "K".repeat(10),
    teamId: "T".repeat(10),
    privateKey: crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" })
      .privateKey.export({ type: "pkcs8", format: "pem" }),
  });

  async function deliver(env, result = "accepted") {
    const sent = [];
    const handler = createSendIosPushFromQueueHandler({
      db: env.fake.db,
      FieldValue,
      logger: { info() {}, warn() {}, error() {} },
      getKeyText: () => apnsKey,
      createClient: () => ({
        async send(_token, { payload }) {
          sent.push(JSON.parse(payload));
          return { result, status: result === "accepted" ? 200 : 429, reason: "", timestamp: null };
        },
        close() {},
      }),
    });
    const [{ id }] = await env.pushes();
    await handler({ data: await env.fake.db.collection("iosPushQueue").doc(id).get() });
    const [done] = await env.pushes();
    return { sent, done };
  }

  // 假資料庫的伺服器時間是固定值；發送端只送 30 分鐘內的
  const freshen = async (env) => {
    const [{ id }] = await env.pushes();
    await env.fake.db.collection("iosPushQueue").doc(id).update({ createdAt: FakeTimestamp.fromMillis(Date.now()) });
  };

  test("取消通知送到 App，沒收下也不補網頁推播", async () => {
    const env = setup();
    await env.call();
    await freshen(env);
    const { sent, done } = await deliver(env, "rejected");
    expect(sent).toHaveLength(1);
    expect(sent[0].aps.alert.title).toBe("活動取消通知");
    expect(sent[0].tx.p).toBe("/events/doc1");
    expect(done.outcome).toBe("failed");
    expect(await env.docs("webPushQueue")).toHaveLength(0);
  });

  test("入列後才撤回同意：不送", async () => {
    const env = setup();
    await env.call();
    await freshen(env);
    await env.fake.db.collection("iosAppConsents").doc(MEMBER).update({ withdrawnAt: 2 });
    const { sent, done } = await deliver(env);
    expect(sent).toHaveLength(0);
    expect(done.outcome).toBe("skipped");
  });
});
