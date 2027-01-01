"use strict";

/**
 * sendIosPushFromQueue：假 Firestore＋本機假 Apple 主機（真的 HTTP/2）。
 */

const crypto = require("crypto");
const apns = require("../../functions/ios-push-apns-client");
const { createSendIosPushFromQueueHandler, buildIosPushPayload } = require("../../functions/ios-push-sender");
const { safeIosPushPath } = require("../../functions/ios-push-route");
const { createFakeFirestore, FakeTimestamp, FieldValue } = require("./registration-callable-harness");
const { makeKey, startFakeApns } = require("./ios-push-apns-fake");

const { keyText } = makeKey();
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const uid = `U${crypto.randomBytes(16).toString("hex")}`;
const QUEUE_ID = crypto.randomBytes(16).toString("hex");
const EVENT_TITLE = "種子活動";

let server;
let clients = [];

afterEach(async () => {
  clients.forEach((c) => c.close());
  clients = [];
  await server?.stop();
  server = undefined;
});

const device = (extra = {}) => ({
  schema: 1,
  uid,
  token: crypto.randomBytes(32).toString("hex"),
  releaseHash: crypto.randomBytes(32).toString("hex"),
  mode: "normal",
  lastSeenAt: FakeTimestamp.fromMillis(Date.now() - HOUR),
  expireAt: FakeTimestamp.fromMillis(Date.now() + DAY),
  ...extra,
});
const iosDoc = (extra = {}) => ({
  schema: 1, source: "registration", kind: "signup", recipientUid: uid, title: "報名成功通知",
  body: `報名結果：正取\n${EVENT_TITLE}`, path: "/inbox", status: "pending",
  createdAt: FakeTimestamp.fromMillis(Date.now()), ...extra,
});
const webDoc = () => ({
  schema: 1, source: "registration", kind: "signup", recipientUid: uid, title: "報名成功通知",
  body: "長內文", appBody: "短內文", url: "/inbox", status: "claimed",
  createdAt: FakeTimestamp.fromMillis(Date.now() - 1000), expireAt: new Date(Date.now() + DAY),
});

const WEB_ORIGINAL = `webPushQueue/${QUEUE_ID}`;
const WEB_FALLBACK = `webPushQueue/${QUEUE_ID}_web`;
const IOS_PATH = `iosPushQueue/${QUEUE_ID}`;
const devicePath = (n) => `iosPushDevices/d${n}`;

async function setup({
  respond, devices = [device()], doc = iosDoc(), control = { sendEnabled: true, iosMode: "on" },
  user = { role: "user" }, key = keyText, extra = {},
} = {}) {
  server = await startFakeApns(respond);
  const seed = {
    [IOS_PATH]: doc,
    [WEB_ORIGINAL]: webDoc(),
    [`iosAppConsents/${uid}`]: { schema: 1, versions: { "ios-1": { acceptedAt: 1, via: "in_app" } } },
    ...extra,
  };
  if (control) seed["webPushControl/sender"] = control;
  if (user) seed[`users/${uid}`] = user;
  devices.forEach((d, i) => { seed[devicePath(i)] = d; });
  const fake = createFakeFirestore(seed);
  const lines = [];
  const logger = { info: (...a) => lines.push(a), warn: (...a) => lines.push(a), error: (...a) => lines.push(a) };
  const handler = createSendIosPushFromQueueHandler({
    db: fake.db,
    FieldValue,
    logger,
    getKeyText: () => key,
    createClient: (options) => {
      const client = apns.createApnsClient({
        ...options, origin: server.origin, requestTimeoutMs: 200, connectTimeoutMs: 1000,
      });
      clients.push(client);
      return client;
    },
  });
  const run = async () => handler({ data: await fake.db.collection("iosPushQueue").doc(QUEUE_ID).get() });
  const processed = () => lines.filter((l) => l[0] === "[iosPush] processed").map((l) => l[1]);
  return { fake, lines, run, processed, handler };
}

const fallbackOf = (fake) => fake.get(WEB_FALLBACK);

describe("站內信送出前再查同意", () => {
  const kind = { source: "inbox", kind: "inbox_system" };
  const latest = { schema: 1, versions: { "ios-2": { acceptedAt: 2, via: "in_app" } } };
  const inbox = (consent, options = {}) => setup({
    doc: iosDoc(kind),
    extra: { [WEB_ORIGINAL]: { ...webDoc(), ...kind }, [`iosAppConsents/${uid}`]: consent },
    ...options,
  });

  test.each([
    ["只有第一版", { versions: { "ios-1": {} } }, {}],
    ["撤回後裝置還在", { ...latest, withdrawnAt: 3 }, {}],
    ["撤回時已刪裝置", { ...latest, withdrawnAt: 3 }, { devices: [] }],
    ["撤回且開關關閉", { ...latest, withdrawnAt: 3 }, { control: { sendEnabled: true, iosMode: "off" } }],
    ["撤回且沒有金鑰", { ...latest, withdrawnAt: 3 }, { key: "" }],
  ])("%s 不送也不補", async (_label, consent, options) => {
    const { fake, run, processed } = await inbox(consent, options);
    await run();
    expect(server.requests).toHaveLength(0);
    expect(processed()[0]).toMatchObject({
      reason: "no_consent", outcome: "skipped", fallback: false,
    });
    expect(fallbackOf(fake)).toBeUndefined();
  });

  test("讀同意失敗不補送", async () => {
    const { fake, run, processed, lines } = await inbox(latest);
    const collection = fake.db.collection.bind(fake.db);
    fake.db.collection = (name) => name === "iosAppConsents"
      ? { doc: () => ({ get: async () => { throw new Error(uid); } }) }
      : collection(name);
    await run();
    expect(processed()[0]).toMatchObject({ reason: "error", fallback: false });
    expect(server.requests).toHaveLength(0);
    expect(fallbackOf(fake)).toBeUndefined();
    expect(JSON.stringify(lines)).not.toContain(uid);
  });

  test("只有第二版即可送出", async () => {
    const { fake, run, processed } = await inbox(latest);
    await run();
    expect(server.requests).toHaveLength(1);
    expect(processed()[0]).toMatchObject({ outcome: "sent", fallback: false });
    expect(fallbackOf(fake)).toBeUndefined();
  });

  test.each([
    ["ios_off", { control: { sendEnabled: true, iosMode: "off" } }, 0],
    ["no_key", { key: "" }, 0],
    ["no_device", { devices: [] }, 0],
    ["", { respond: () => ({ status: 503, reason: "ServiceUnavailable" }) }, 1],
  ])("第二版可補送 %s，案例 %#", async (reason, options, rejected) => {
    const { fake, run, processed } = await inbox(latest, options);
    await run();
    expect(processed()[0]).toMatchObject({ reason, rejected, fallback: true });
    expect(fallbackOf(fake)).toMatchObject({ ...kind, iosFallback: true, status: "pending" });
    expect(fake.state.readLog.filter((r) => r.path === `iosAppConsents/${uid}`)).toHaveLength(1);
  });
});

describe("補充說明同意", () => {
  test.each([
    ["撤回同意", { schema: 1, versions: { "ios-1": {} }, withdrawnAt: 2 }],
    ["同意的是別的版本", { schema: 1, versions: { "ios-0": {} } }],
  ])("%s：不送 App，改補網頁推播", async (_label, consent) => {
    const { fake, run, processed } = await setup({ extra: { [`iosAppConsents/${uid}`]: consent } });
    await run();
    expect(server.requests).toHaveLength(0);
    expect(fallbackOf(fake)).toBeDefined();
    expect(processed()[0]).toMatchObject({ outcome: "skipped", reason: "no_consent", fallback: true });
  });
});

describe("送出", () => {
  test("兩台都收下：內容、紀錄、佇列結果", async () => {
    const devices = [device(), device()];
    const { fake, lines, run, processed } = await setup({ devices });
    await run();
    expect(server.requests).toHaveLength(2);
    for (const request of server.requests) {
      const sent = devices.find((d) => d.token === request.token);
      expect(JSON.parse(request.body)).toEqual({
        aps: { alert: { title: "報名成功通知", body: `報名結果：正取\n${EVENT_TITLE}` }, sound: "default" },
        tx: { v: 1, p: "/inbox", b: sent.releaseHash.slice(0, 16) },
      });
      expect(Buffer.byteLength(request.body)).toBeLessThanOrEqual(4096);
      expect(request.headers["apns-collapse-id"]).toBe(QUEUE_ID);
    }
    expect(fallbackOf(fake)).toBeUndefined();
    expect(fake.get(IOS_PATH)).toMatchObject({ status: "done", outcome: "sent" });
    expect(processed()).toEqual([expect.objectContaining({
      outcome: "sent", devices: 2, accepted: 2, codes: { 200: 2 }, fallback: false,
    })]);
    const text = JSON.stringify(lines);
    for (const secret of [uid, EVENT_TITLE, ...devices.map((d) => d.token), ...devices.map((d) => d.releaseHash)]) {
      expect(text).not.toContain(secret);
    }
  });

  test("最長的標題與內文仍在 4096 位元組內", () => {
    const payload = buildIosPushPayload({
      title: "𠮷".repeat(500), body: "𠮷".repeat(500), path: `/events/${"a".repeat(64)}`, releaseHash: "f".repeat(64),
    });
    expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(4096);
  });

  test.each([
    ["/inbox", "/inbox"], ["/", "/"], ["/events/ce_1-A", "/events/ce_1-A"],
    ["//evil.example", "/"], ["https://evil.example/inbox", "/"], ["/events/a/../b", "/"], ["/events/a?x=1", "/"],
    ["/events/a#x", "/"], ["/events/%2e", "/"], ["/admin", "/"], ["/events/", "/"], [undefined, "/"],
    [`/events/${"a".repeat(65)}`, "/"],
  ])("路徑檢查 %s → %s", (input, expected) => {
    expect(safeIosPushPath(input)).toBe(expected);
    expect(JSON.parse(buildIosPushPayload({ title: "t", body: "b", path: input })).tx.p).toBe(expected);
  });

  test("同一份文件觸發兩次只送一次（同時與先後）", async () => {
    for (let round = 0; round < 10; round += 1) {
      const { run } = await setup();
      await Promise.all([run(), run()]);
      await run();
      expect(server.requests).toHaveLength(1);
      clients.forEach((c) => c.close());
      await server.stop();
      server = undefined;
    }
  });

  test("只送本人、一般模式、未過期的裝置", async () => {
    const devices = [
      device(), device({ mode: "farewell" }), device({ expireAt: FakeTimestamp.fromMillis(Date.now() - 1) }),
      device({ uid: "U_TEST_other" }),
    ];
    const { run } = await setup({ devices });
    await run();
    expect(server.requests.map((r) => r.token)).toEqual([devices[0].token]);
  });

  test("測試通知：test 模式送給測試收件人", async () => {
    const { run } = await setup({
      doc: iosDoc({ source: "test", kind: "test" }), control: { sendEnabled: true, iosMode: "test", iosTestUid: uid },
    });
    await run();
    expect(server.requests).toHaveLength(1);
  });
});

describe("不送與改送網頁推播", () => {
  const cases = [
    ["總開關 off", { control: { sendEnabled: true, iosMode: "off" } }, true],
    ["沒設 iosMode", { control: { sendEnabled: true } }, true],
    ["test 模式但不是測試收件人", { control: { sendEnabled: true, iosMode: "test", iosTestUid: "U_TEST_x" } }, true],
    ["沒有金鑰", { key: "" }, true],
    ["金鑰格式不對", { key: "{}" }, true],
    ["沒有可用裝置", { devices: [] }, true],
    ["sendEnabled 不是 true", { control: { sendEnabled: false, iosMode: "on" } }, false],
    ["沒有控制文件", { control: null }, false],
    ["申請刪除中", { user: { accountDeletionPending: true } }, false],
    ["刪除執行中", { user: { accountDeletionExecuting: true } }, false],
    ["沒有 users 文件", { user: null }, false],
    ["超過 30 分鐘", { doc: iosDoc({ createdAt: FakeTimestamp.fromMillis(Date.now() - 31 * 60 * 1000) }) }, false],
  ];
  test.each(cases)("%s：不送 Apple", async (_label, options, fallback) => {
    const { fake, run } = await setup(options);
    await run();
    expect(server.requests).toHaveLength(0);
    expect(!!fallbackOf(fake)).toBe(fallback);
    expect(fake.get(IOS_PATH)).toMatchObject({ status: "done", outcome: "skipped" });
  });

  test("全部確定沒收下：補一筆網頁推播（沿用原內容與時間、標記不可再轉交）", async () => {
    const { fake, run, processed } = await setup({
      respond: () => ({ status: 503, reason: "ServiceUnavailable" }), devices: [device(), device()],
    });
    await run();
    const original = fake.get(WEB_ORIGINAL);
    expect(fallbackOf(fake)).toEqual({
      schema: 1, source: "registration", kind: "signup", recipientUid: uid, title: original.title,
      body: original.body, url: "/inbox", status: "pending", createdAt: original.createdAt,
      expireAt: original.expireAt, iosFallback: true,
    });
    expect(processed()[0]).toMatchObject({ outcome: "failed", rejected: 2, fallback: true });
  });

  test("有一台收下：不補", async () => {
    const devices = [device(), device()];
    const { fake, run } = await setup({
      respond: (request) => (request.token === devices[0].token ? { status: 200 } : { status: 500, reason: "x" }),
      devices,
    });
    await run();
    expect(fallbackOf(fake)).toBeUndefined();
    expect(fake.get(IOS_PATH).outcome).toBe("partial");
  });

  test("結果不確定：不補", async () => {
    const { fake, run, processed } = await setup({ respond: () => "hang" });
    await run();
    expect(processed()[0]).toMatchObject({ unknown: 1, rejected: 0 });
    expect(fallbackOf(fake)).toBeUndefined();
  });

  test("測試通知沒收下：不補", async () => {
    const { fake, run } = await setup({
      doc: iosDoc({ source: "test", kind: "test" }),
      control: { sendEnabled: true, iosMode: "test", iosTestUid: uid },
      respond: () => ({ status: 500, reason: "x" }),
    });
    await run();
    expect(fallbackOf(fake)).toBeUndefined();
  });

  test("送出前查裝置失敗：補網頁推播", async () => {
    const { fake, run } = await setup();
    const collection = fake.db.collection.bind(fake.db);
    fake.db.collection = (name) => (name === "iosPushDevices"
      ? { where: () => ({ get: async () => { throw Object.assign(new Error("x"), { code: 14 }); } }) }
      : collection(name));
    await run();
    expect(fallbackOf(fake)).toBeDefined();
  });

  test("不認得的種類或形狀 → 不認領、不讀", async () => {
    for (const doc of [iosDoc({ kind: "other" }), iosDoc({ source: "test" }), iosDoc({ recipientUid: "" })]) {
      const { fake, run } = await setup({ doc });
      await run();
      expect(fake.state.writes).toEqual([]);
      await server.stop();
      server = undefined;
    }
  });
});

describe("裝置代號失效", () => {
  const lastSeen = Date.now() - HOUR;
  const seen = () => device({ lastSeenAt: FakeTimestamp.fromMillis(lastSeen) });

  test.each([
    ["失效時間晚於最近登記 → 刪", lastSeen + 1000, false],
    ["失效時間早於最近登記（之後重新登記過）→ 留", lastSeen - 1000, true],
    ["沒附時間 → 留", undefined, true],
  ])("410：%s", async (_label, timestamp, kept) => {
    const { fake, run } = await setup({
      devices: [seen()], respond: () => ({ status: 410, reason: "Unregistered", timestamp }),
    });
    await run();
    expect(fake.has(devicePath(0))).toBe(kept);
  });

  test("送出期間換了人：不刪", async () => {
    const holder = {};
    const { fake, run } = await setup({
      devices: [seen()],
      respond: async () => {
        await holder.fake.db.collection("iosPushDevices").doc("d0").update({ uid: "U_TEST_new" });
        return { status: 410, reason: "Unregistered", timestamp: Date.now() };
      },
    });
    holder.fake = fake;
    await run();
    expect(fake.has(devicePath(0))).toBe(true);
  });

  const bad = () => ({ status: 400, reason: "BadDeviceToken" });

  test.each(["BadDeviceToken", "DeviceTokenNotForTopic"])("400 %s 第一次：只記時間", async (reason) => {
    const { fake, run } = await setup({ respond: () => ({ status: 400, reason }) });
    await run();
    expect(fake.has(devicePath(0))).toBe(true);
    expect(fake.get(devicePath(0)).badSince).toBeDefined();
  });

  test.each([
    ["不到 24 小時 → 留，時間不更新", 23 * HOUR, true],
    ["滿 24 小時 → 刪", 25 * HOUR, false],
  ])("400 第二次：%s", async (_label, age, kept) => {
    const badSince = FakeTimestamp.fromMillis(Date.now() - age);
    const { fake, run } = await setup({ respond: bad, devices: [device({ badSince })] });
    await run();
    expect(fake.has(devicePath(0))).toBe(kept);
    if (kept) expect(fake.get(devicePath(0)).badSince.toMillis()).toBe(badSince.toMillis());
  });

  test("之後成功：清掉記號", async () => {
    const { fake, run } = await setup({ devices: [device({ badSince: FakeTimestamp.fromMillis(1) })] });
    await run();
    expect(fake.get(devicePath(0))).not.toHaveProperty("badSince");
  });

  test.each([
    [400, "BadTopic"], [403, "InvalidProviderToken"], [429, "TooManyRequests"], [500, "InternalServerError"],
  ])("%i %s：裝置不動", async (status, reason) => {
    const { fake, run } = await setup({ respond: () => ({ status, reason }), devices: [device()] });
    await run();
    expect(fake.has(devicePath(0))).toBe(true);
    expect(fake.state.writes.filter((w) => w.path.startsWith("iosPushDevices/"))).toEqual([]);
  });
});
