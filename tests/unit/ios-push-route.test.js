"use strict";

/**
 * sendWebPushFromQueue 的 iPhone 分流：關閉時讀寫不變、轉交、每日上限、失敗照舊、補送。
 */

const crypto = require("crypto");
const config = require("../../functions/web-push-config");
const validate = require("../../functions/web-push-validate");
const { createSendWebPushFromQueueHandler } = require("../../functions/web-push-sender");
const { createSendIosPushFromQueueHandler } = require("../../functions/ios-push-sender");
const { iosBodyOf } = require("../../functions/ios-push-route");
const { taipeiDayKey } = require("../../functions/notification-fields");
const { createFakeFirestore, FakeTimestamp, FieldValue } = require("./registration-callable-harness");

const vapid = require("../../functions/node_modules/web-push").generateVAPIDKeys();
const SETTINGS = {
  ...config,
  WEB_PUSH_VAPID_PUBLIC_KEY: vapid.publicKey,
  WEB_PUSH_VAPID_KEY_ID: validate.computeVapidKeyId(vapid.publicKey),
};
const uid = `U${"5".repeat(32)}`;
const QUEUE_ID = "a".repeat(32);
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();
const dayPath = (prefix = "") => `webPushDaily/${prefix}${taipeiDayKey(NOW)}_${validate.uidHashOf(uid)}`;
const DEVICES_QUERY = "iosPushDevices";
const PRIVATE = "活動名稱：甲\n活動時間：乙\n活動地點：不可出現";

const queueDoc = (extra = {}) => ({
  schema: 1, source: "registration", kind: "signup", recipientUid: uid, title: "報名成功通知", body: PRIVATE,
  appBody: "報名結果：正取\n甲\n乙", url: "/inbox", status: "pending",
  createdAt: new FakeTimestamp(NOW), expireAt: new Date(NOW + 7 * DAY), ...extra,
});
const device = (extra = {}) => ({
  uid, token: crypto.randomBytes(32).toString("hex"), releaseHash: "c".repeat(64), mode: "normal",
  expireAt: FakeTimestamp.fromMillis(NOW + DAY), ...extra,
});
const consentDoc = () => ({ schema: 1, versions: { "ios-1": { acceptedAt: 1, via: "in_app" } } });
const sub = () => ({
  uid, endpoint: "https://fcm.googleapis.com/fcm/send/seed", keys: { p256dh: "p", auth: "a" },
  vapidKeyId: SETTINGS.WEB_PUSH_VAPID_KEY_ID,
});

function setup({
  control = { sendEnabled: true, iosMode: "on" }, queue = queueDoc(), devices = [device()], extra = {},
  privateKey = vapid.privateKey, queueId = QUEUE_ID, fake: given,
} = {}) {
  const seed = {
    [`webPushQueue/${queueId}`]: queue,
    "webPushControl/sender": control,
    [`iosAppConsents/${uid}`]: consentDoc(),
    "webPushSubscriptions/s1": sub(),
    ...extra,
  };
  devices.forEach((d, i) => { seed[`iosPushDevices/d${i}`] = d; });
  const fake = given || createFakeFirestore(seed);
  const logs = [];
  const sent = [];
  const logger = { info: (...a) => logs.push(a), warn: (...a) => logs.push(a), error: (...a) => logs.push(a) };
  const handler = createSendWebPushFromQueueHandler({
    db: fake.db,
    FieldValue,
    logger,
    now: () => NOW,
    getPrivateKey: () => privateKey,
    settings: SETTINGS,
    loadWebPush: () => ({
      generateRequestDetails: (subscription) => ({ endpoint: subscription.endpoint, headers: {}, body: null }),
    }),
    requestImpl: (url, _options, onResponse) => ({
      on() {},
      write() {},
      end() {
        sent.push(url);
        onResponse({ statusCode: 201, on() {}, resume() {} });
      },
    }),
  });
  const run = async (id = queueId) => handler({ data: await fake.db.collection("webPushQueue").doc(id).get() });
  const reasons = () => logs.filter((l) => l[0] === "[webPush] processed").map((l) => l[1].reason || l[1].outcome);
  return { fake, logs, sent, run, reasons, handler };
}

const targets = (fake) => fake.state.readLog.map((r) => r.path || r.query);
const writes = (fake) => fake.state.writes.map((w) => `${w.op} ${w.path}`);

describe("分流關閉：讀寫和沒有分流時相同", () => {
  // 沒有分流時的讀取順序（run 本身先讀一次佇列文件）與寫入
  const READS = [`webPushQueue/${QUEUE_ID}`, "webPushControl/sender", `users/${uid}`, "webPushSubscriptions",
    `webPushQueue/${QUEUE_ID}`, dayPath()];
  // 最後一筆是送出後的結果補寫（測試同步更新）
  const WRITES = [`update webPushQueue/${QUEUE_ID}`, `set ${dayPath()}`, `update webPushQueue/${QUEUE_ID}`];

  test.each([
    ["沒設 iosMode", {}], ["off", { iosMode: "off" }], ["大寫", { iosMode: "ON" }], ["布林", { iosMode: true }],
    ["test 但收件人是別人", { iosMode: "test", iosTestUid: "U_TEST_x" }], ["test 沒設收件人", { iosMode: "test" }],
  ])("%s", async (_label, ios) => {
    const { fake, run, sent } = setup({ control: { sendEnabled: true, ...ios } });
    await run();
    expect(targets(fake)).toEqual(READS);
    expect(writes(fake)).toEqual(WRITES);
    expect(sent).toHaveLength(1);
  });

  test("sendEnabled 不是 true：iosMode 開著也什麼都不做", async () => {
    const { fake, run, sent } = setup({ control: { sendEnabled: false, iosMode: "on" } });
    await run();
    expect(writes(fake)).toEqual([]);
    expect(targets(fake)).toEqual(READS.slice(0, 2));
    expect(sent).toEqual([]);
  });
});

describe("站內信分流與版本相容", () => {
  const consentPath = `iosAppConsents/${uid}`;
  const iosPath = `iosPushQueue/${QUEUE_ID}`;
  const latest = {
    [consentPath]: { schema: 1, versions: { "ios-2": { acceptedAt: 2, via: "in_app" } } },
  };
  const inbox = (patch = {}, options = {}) => setup({
    control: { sendEnabled: true, inboxPush: true, iosMode: "on" },
    queue: queueDoc({ source: "inbox", kind: "inbox_system", title: "佇列標題", url: "/events/x", ...patch }),
    ...options,
  });

  test.each(config.WEB_PUSH_INBOX_KINDS.filter((kind) => kind !== "inbox_pm"))("%s 只同意第一版，有裝置也不送兩端", async (kind) => {
    const { fake, run, reasons, sent } = inbox({ kind });
    await run();
    expect(reasons()).toEqual(["ios_notice_pending"]);
    expect(sent).toEqual([]);
    expect(writes(fake)).toEqual([]);
    expect(targets(fake)).toContain(consentPath);
    expect(targets(fake)).not.toContain("webPushSubscriptions");
  });

  // 站內信推播打開後，只同意第一版的會員原有通知不可變少：含由站內信觸發器先建立的那一份
  test.each([...config.WEB_PUSH_SOURCE_KINDS.registration, "new_event"])("%s 只同意第一版：站內信推播開著也照樣轉交", async (kind) => {
    const isNewEvent = kind === "new_event";
    const fields = isNewEvent ? { source: "newEvent", url: "/events/x" } : {};
    const { fake, run, reasons, sent } = setup({
      control: { sendEnabled: true, inboxPush: true, pmPush: true, iosMode: "on" }, queue: queueDoc({ kind, ...fields }),
    });
    await run();
    expect(reasons()).toEqual(["ios_handoff"]);
    expect(sent).toEqual([]);
    expect(fake.get(iosPath).kind).toBe(kind);
  });

  test("noIos 優先，連同意都不讀", async () => {
    const { fake, run, reasons, sent } = inbox({ noIos: true }, { extra: latest });
    await run();
    expect(reasons()).toEqual(["ios_blocked"]);
    expect(sent).toEqual([]);
    expect(writes(fake)).toEqual([]);
    expect(targets(fake)).not.toContain(consentPath);
    expect(targets(fake)).not.toContain("webPushSubscriptions");
  });

  test("第二版第 30 則轉交，只用佇列標題、固定內文及站內信路徑", async () => {
    const { fake, run, reasons, sent, logs } = inbox({}, {
      extra: { ...latest, [dayPath("in_")]: { count: 29 } },
    });
    await run();
    expect(reasons()).toEqual(["ios_handoff"]);
    expect(sent).toEqual([]);
    expect(writes(fake)).toEqual([
      `update webPushQueue/${QUEUE_ID}`, `set ${dayPath("in_")}`, `create ${iosPath}`,
    ]);
    expect(new Set(fake.state.writes.map((w) => w.commit)).size).toBe(1);
    expect(fake.get(dayPath("in_")).count).toBe(30);
    expect(fake.get(iosPath)).toMatchObject({
      source: "inbox", kind: "inbox_system", title: "佇列標題", body: "打開 ToosterX 查看詳情", path: "/inbox",
    });
    for (const value of [uid, "佇列標題", "不可出現", "報名結果", "打開 ToosterX 查看詳情"]) {
      expect(JSON.stringify(logs)).not.toContain(value);
    }
  });

  test("站內信已達 30 則，認領後不再轉交", async () => {
    const { fake, run, reasons, sent } = inbox({}, {
      extra: { ...latest, [dayPath("in_")]: { count: 30 } },
    });
    await run();
    expect(reasons()).toEqual(["daily_limit"]);
    expect(sent).toEqual([]);
    expect(writes(fake)).toEqual([`update webPushQueue/${QUEUE_ID}`]);
  });

  test("無可用裝置先於 noIos，走網頁計數", async () => {
    const { fake, run, sent } = inbox({ noIos: true }, {
      devices: [device({ mode: "farewell" })],
    });
    await run();
    expect(targets(fake)).toContain(DEVICES_QUERY);
    expect(targets(fake)).not.toContain(consentPath);
    expect(sent).toHaveLength(1);
    expect(fake.get(dayPath("in_")).count).toBe(1);
    expect(fake.has(iosPath)).toBe(false);
  });

  test("原有種類只同意第二版也轉交，忽略 noIos", async () => {
    const { fake, run, reasons, sent } = setup({
      extra: latest, queue: queueDoc({ noIos: true }),
    });
    await run();
    expect(reasons()).toEqual(["ios_handoff"]);
    expect(sent).toEqual([]);
    expect(fake.get(iosPath).kind).toBe("signup");
    expect(fake.get(dayPath()).count).toBe(1);
  });

  test.each([
    ["站內信查裝置", true, DEVICES_QUERY, "ios_error"],
    ["站內信查同意", true, "iosAppConsents", "ios_error"],
    ["原有種類查裝置", false, DEVICES_QUERY, "sent"],
    ["原有種類查同意", false, "iosAppConsents", "sent"],
  ])("%s 失敗", async (_label, isInbox, target, reason) => {
    const { fake, run, sent, reasons, logs } = isInbox ? inbox() : setup();
    const collection = fake.db.collection.bind(fake.db);
    const get = async () => { throw Object.assign(new Error(uid), { code: 14 }); };
    fake.db.collection = (name) => name === target
      ? { where: () => ({ get }), doc: () => ({ get }) }
      : collection(name);
    await run();
    expect(reasons()).toEqual([reason]);
    expect(logs).toContainEqual(["[webPush] error", {
      stage: "ios_handoff", code: "14", name: "Error",
    }]);
    expect(JSON.stringify(logs)).not.toContain(uid);
    expect(sent).toHaveLength(reason === "sent" ? 1 : 0);
    expect(fake.has(iosPath)).toBe(false);
    if (reason === "ios_error") expect(writes(fake)).toEqual([]);
  });

  test("確認裝置後交易失敗，不改送網頁", async () => {
    const { run, reasons, sent, logs } = inbox({}, {
      extra: { ...latest, [iosPath]: { status: "done" } },
    });
    await run();
    expect(reasons()).toEqual(["ios_error"]);
    expect(sent).toEqual([]);
    expect(logs).toContainEqual([
      "[webPush] error", expect.objectContaining({ stage: "ios_handoff" }),
    ]);
  });
});

describe("轉交", () => {
  test("有可用裝置：認領、計數、寫 iOS 佇列，不送網頁推播", async () => {
    const { fake, run, sent, reasons, logs } = setup();
    await run();
    expect(sent).toEqual([]);
    expect(reasons()).toEqual(["ios_handoff"]);
    expect(writes(fake)).toEqual([
      `update webPushQueue/${QUEUE_ID}`, `set ${dayPath()}`, `create iosPushQueue/${QUEUE_ID}`,
    ]);
    expect(new Set(fake.state.writes.map((w) => w.commit)).size).toBe(1);
    const ios = fake.get(`iosPushQueue/${QUEUE_ID}`);
    expect(Object.keys(ios).sort()).toEqual([
      "body", "createdAt", "expireAt", "kind", "path", "recipientUid", "schema", "source", "status", "title",
    ]);
    expect(ios).toMatchObject({ body: "報名結果：正取\n甲\n乙", path: "/inbox", status: "pending", kind: "signup" });
    expect(JSON.stringify(ios)).not.toContain("不可出現");
    expect(JSON.stringify(logs)).not.toContain(uid);
  });

  test("不需要網頁推播金鑰", async () => {
    const { fake, run } = setup({ privateKey: "" });
    await run();
    expect(fake.has(`iosPushQueue/${QUEUE_ID}`)).toBe(true);
  });

  test("沒有短內文：不拿長內文", () => {
    expect(iosBodyOf({ kind: "signup", body: PRIVATE })).toBe("打開 ToosterX 查看詳情");
    expect(iosBodyOf({ kind: "new_event", body: "12/25 10:00，點開看看" })).toBe("12/25 10:00，點開看看");
  });

  const newEventQueue = (url) => {
    const queue = queueDoc({ source: "newEvent", kind: "new_event", url });
    delete queue.appBody;
    return queue;
  };

  test("新活動：帶活動頁路徑、獨立計數", async () => {
    const { fake, run } = setup({ queue: newEventQueue("/events/ce_1") });
    await run();
    expect(fake.get(`iosPushQueue/${QUEUE_ID}`).path).toBe("/events/ce_1");
    expect(fake.has(dayPath("ne_"))).toBe(true);
  });

  test.each(["/admin", "https://evil.example/x"])("新活動網址 %s：分流前就擋掉", async (url) => {
    const { fake, run, sent, reasons } = setup({ queue: newEventQueue(url) });
    await run();
    expect(reasons()).toEqual(["bad_url"]);
    expect(sent).toEqual([]);
    expect(fake.state.writes).toEqual([]);
  });

  test("佇列已被認領（晚到的重複觸發，手上還是舊快照）：不再轉交、不計數", async () => {
    const { fake, handler, reasons, sent } = setup();
    const ref = fake.db.collection("webPushQueue").doc(QUEUE_ID);
    const stale = await ref.get();
    await ref.update({ status: "claimed" });
    const before = fake.state.writes.length;
    await handler({ data: stale });
    expect(reasons()).toEqual(["already_claimed"]);
    expect(fake.state.writes.slice(before)).toEqual([]);
    expect(sent).toEqual([]);
  });

  test("到每日上限：兩邊都不送", async () => {
    const { fake, run, sent, reasons } = setup({ extra: { [dayPath()]: { count: config.WEB_PUSH_DAILY_LIMIT_PER_UID } } });
    await run();
    expect(reasons()).toEqual(["daily_limit"]);
    expect(sent).toEqual([]);
    expect(fake.has(`iosPushQueue/${QUEUE_ID}`)).toBe(false);
  });

  test.each([
    ["沒有裝置", []], ["只有 farewell", [device({ mode: "farewell" })]],
    ["只有過期", [device({ expireAt: FakeTimestamp.fromMillis(NOW) })]], ["別人的", [device({ uid: "U_TEST_x" })]],
  ])("%s：照舊送網頁推播", async (_label, devices) => {
    const { fake, run, sent } = setup({ devices });
    await run();
    expect(sent).toHaveLength(1);
    expect(fake.has(`iosPushQueue/${QUEUE_ID}`)).toBe(false);
  });

  test.each([
    ["沒有同意紀錄", undefined],
    ["撤回同意", { ...consentDoc(), withdrawnAt: 2 }],
    ["同意的是別的版本", { schema: 1, versions: { "ios-0": {} } }],
  ])("%s：有裝置也不轉交，照舊送網頁推播", async (_label, consent) => {
    const { fake, run, sent } = setup({ extra: { [`iosAppConsents/${uid}`]: consent } });
    if (!consent) await fake.db.collection("iosAppConsents").doc(uid).delete();
    await run();
    expect(sent).toHaveLength(1);
    expect(fake.has(`iosPushQueue/${QUEUE_ID}`)).toBe(false);
  });

  test("查裝置失敗：照舊送網頁推播", async () => {
    const { fake, run, sent } = setup();
    const collection = fake.db.collection.bind(fake.db);
    fake.db.collection = (name) => (name === DEVICES_QUERY
      ? { where: () => ({ get: async () => { throw Object.assign(new Error("x"), { code: 14 }); } }) }
      : collection(name));
    await run();
    expect(sent).toHaveLength(1);
  });

  test("轉交交易失敗：照舊送網頁推播", async () => {
    // iOS 佇列已有同名文件 → create 失敗、整筆不成立
    const { fake, run, sent } = setup({ extra: { [`iosPushQueue/${QUEUE_ID}`]: { status: "done" } } });
    await run();
    expect(sent).toHaveLength(1);
    expect(fake.get(dayPath()).count).toBe(1);
  });

  test("同一份文件同時觸發兩次（連跑 10 次）：只轉交一次、計一次", async () => {
    for (let round = 0; round < 10; round += 1) {
      const { fake, run, sent } = setup();
      await Promise.all([run(), run()]);
      expect(fake.state.writes.filter((w) => w.path.startsWith("iosPushQueue/"))).toHaveLength(1);
      expect(fake.get(dayPath()).count).toBe(1);
      expect(sent).toEqual([]);
    }
  });

  test("App 全部沒收下 → 補送的那筆走網頁推播：不再轉交、不再計數", async () => {
    const { fake, run, sent } = setup({ extra: { [`users/${uid}`]: { role: "user" } } });
    await run();
    const ios = createSendIosPushFromQueueHandler({
      db: fake.db, FieldValue, logger: { info() {}, error() {} }, now: () => NOW, getKeyText: () => "",
    });
    await ios({ data: await fake.db.collection("iosPushQueue").doc(QUEUE_ID).get() });
    const before = fake.state.writes.length;
    await run(`${QUEUE_ID}_web`);
    expect(sent).toHaveLength(1);
    // 認領一次、送出後結果補寫一次（測試同步更新）
    expect(writes(fake).slice(before)).toEqual([`update webPushQueue/${QUEUE_ID}_web`, `update webPushQueue/${QUEUE_ID}_web`]);
    expect(fake.get(dayPath()).count).toBe(1);
    expect(fake.has(`iosPushQueue/${QUEUE_ID}_web`)).toBe(false);
  });
});
