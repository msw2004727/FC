"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { EventEmitter } = require("events");
const { PassThrough } = require("stream");
const config = require("../../functions/web-push-config");
const validate = require("../../functions/web-push-validate");
const {
  PM_PRIVATE_TRIGGER_OPTIONS,
  PM_GROUP_TRIGGER_OPTIONS,
  createPushPrivateMessageHandler,
  createPushGroupMessageHandler,
} = require("../../functions/pm-push");
const { createSendWebPushFromQueueHandler } = require("../../functions/web-push-sender");
const { handOffToIosPush, enqueueWebFallback } = require("../../functions/ios-push-route");
const { createSendIosPushFromQueueHandler } = require("../../functions/ios-push-sender");
const { taipeiDayKey } = require("../../functions/notification-fields");
const {
  createFakeFirestore, FakeTimestamp, FieldValue,
} = require("./registration-callable-harness");
const { makeKey } = require("./ios-push-apns-fake");

const webpush = require("../../functions/node_modules/web-push");
const VAPID = webpush.generateVAPIDKeys();
const APNS_KEY = makeKey();

const NOW = Date.UTC(2026, 11, 20, 4);
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const F = `U${"f".repeat(32)}`;
const R1 = `U${"1".repeat(32)}`;
const R2 = `U${"2".repeat(32)}`;
const THREAD = `pm_${"a".repeat(24)}`;
const MID = `pmmsg_${"b".repeat(24)}`;
const GID = `pmg_${"c".repeat(20)}`;
const GMID = `pmgm_${"d".repeat(32)}`;

const SECRET_BODY = "私訊內容_SENTINEL";
const SECRET_PREVIEW = "私訊預覽_SENTINEL";
const SECRET_NAME = "對方名字_SENTINEL";
const SECRET_GROUP = "群組名稱_SENTINEL";
const SECRET_AVATAR = "https://avatar.example/SENTINEL";

const CONTROL = Object.freeze({ sendEnabled: true, inboxPush: true, pmPush: true });
const CONTROL_OFF_IOS = Object.freeze({ ...CONTROL, iosMode: "off" });
const WEB_SETTINGS = {
  ...config,
  WEB_PUSH_VAPID_PUBLIC_KEY: VAPID.publicKey,
  WEB_PUSH_VAPID_KEY_ID: validate.computeVapidKeyId(VAPID.publicKey),
};

const sha = (value, length) => crypto.createHash("sha256").update(value).digest("hex").slice(0, length);
const PRIVATE_THREAD_KEY = sha(`pmthread|${R1}|${THREAD}`, 24);
const PRIVATE_QID = sha(`wp1|inbox_pm|${R1}|${THREAD}|${MID}`, 32);
const GROUP_THREAD_KEY = sha(`pmthread|${R1}|${GID}`, 24);
const GROUP_QID = sha(`wp1|inbox_pm|${R1}|${GID}|${GMID}`, 32);

const recipientUid = (n) => `U${n.toString(16).padStart(32, "0")}`;

const userDoc = (uid, extra = {}) => ({ uid, ...extra });
const triggerDevice = (uid) => ({ uid, usable: true });
const iosDeviceDoc = (uid) => ({
  schema: 1,
  uid,
  token: crypto.randomBytes(32).toString("hex"),
  releaseHash: "c".repeat(64),
  mode: "normal",
  lastSeenAt: FakeTimestamp.fromMillis(NOW - HOUR),
  expireAt: FakeTimestamp.fromMillis(NOW + DAY),
});

const webSubDoc = (uid) => ({
  uid,
  endpoint: "https://fcm.googleapis.com/fcm/send/seed-1",
  keys: { p256dh: "p", auth: "a" },
  vapidKeyId: WEB_SETTINGS.WEB_PUSH_VAPID_KEY_ID,
});

function privatePmRef(threadId = THREAD, messageId = MID) {
  return { type: "pm", conversationId: threadId, messageId };
}

function groupPmRef(groupId = GID, messageId = GMID) {
  return { type: "pm_group", conversationId: groupId, messageId };
}

function privateData(extra = {}) {
  return {
    direction: "in",
    status: "active",
    fromUid: F,
    toUid: R1,
    body: SECRET_BODY,
    preview: SECRET_PREVIEW,
    senderName: SECRET_NAME,
    senderAvatar: SECRET_AVATAR,
    read: false,
    createdAt: new FakeTimestamp(NOW),
    ...extra,
  };
}

function groupData(extra = {}) {
  return {
    type: "text",
    status: "active",
    fromUid: F,
    seq: 5,
    body: SECRET_BODY,
    preview: SECRET_PREVIEW,
    senderName: SECRET_NAME,
    senderAvatar: SECRET_AVATAR,
    createdAt: new FakeTimestamp(NOW),
    ...extra,
  };
}

function triggerEnv({ seed = {}, control = CONTROL } = {}) {
  const initial = { ...seed };
  if (control !== null) initial["webPushControl/sender"] = control;
  const fake = createFakeFirestore(initial);
  const logs = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const deps = {
    db: fake.db,
    FieldValue,
    logger: logs,
    now: () => NOW,
    settings: config,
    isUsableIosPushDevice: (device) => device?.usable === true,
  };
  const privateHandler = createPushPrivateMessageHandler(deps);
  const groupHandler = createPushGroupMessageHandler(deps);

  return {
    fake,
    logs,
    runPrivate(data = privateData(), params = { userDocId: R1, threadId: THREAD, messageId: MID }) {
      return privateHandler({ params, data: { data: () => data } });
    },
    runGroup(data = groupData(), params = { groupId: GID, messageId: GMID }) {
      return groupHandler({ params, data: { data: () => data } });
    },
  };
}

const pmLogs = (env) => env.logs.info.mock.calls
  .filter(([label]) => label === "[pmPush]")
  .map(([, value]) => value);

const pathReads = (env, target) => env.fake.state.readLog
  .filter((entry) => entry.path === target).length;

function pmQueueDoc({ recipientUid: target = R1, title = "你有一則新私訊", threadKey, pmRef, extra = {} } = {}) {
  const doc = {
    schema: 1,
    source: "inbox",
    kind: "inbox_pm",
    recipientUid: target,
    title,
    body: "打開 ToosterX 查看詳情",
    url: "/inbox",
    status: "pending",
    createdAt: new FakeTimestamp(NOW),
    expireAt: new Date(NOW + 7 * DAY),
    ...extra,
  };
  if (threadKey !== undefined) doc.threadKey = threadKey;
  if (pmRef !== undefined) doc.pmRef = pmRef;
  return doc;
}

function iosPmQueueDoc({ threadKey, pmRef, title = "你有一則新私訊", extra = {} } = {}) {
  const doc = {
    schema: 1,
    source: "inbox",
    kind: "inbox_pm",
    recipientUid: R1,
    title,
    body: "打開 ToosterX 查看詳情",
    path: "/inbox",
    status: "pending",
    createdAt: new FakeTimestamp(NOW),
    expireAt: new Date(NOW + 7 * DAY),
    ...extra,
  };
  if (threadKey !== undefined) doc.threadKey = threadKey;
  if (pmRef !== undefined) doc.pmRef = pmRef;
  return doc;
}

function privateWebSeed({
  control = CONTROL_OFF_IOS,
  userExtra = {},
  messageExtra = {},
  extra = {},
  threadKey = PRIVATE_THREAD_KEY,
  pmRef = privatePmRef(),
} = {}) {
  return {
    "webPushControl/sender": control,
    [`users/${R1}`]: userDoc(R1, userExtra),
    [`users/${R1}/pmThreads/${THREAD}`]: {},
    [`users/${R1}/pmThreads/${THREAD}/messages/${MID}`]: {
      status: "active",
      direction: "in",
      read: false,
      fromUid: F,
      toUid: R1,
      body: SECRET_BODY,
      preview: SECRET_BODY,
      senderName: SECRET_NAME,
      createdAt: new FakeTimestamp(NOW),
      ...messageExtra,
    },
    "webPushSubscriptions/s1": webSubDoc(R1),
    [`webPushQueue/${PRIVATE_QID}`]: pmQueueDoc({ threadKey, pmRef }),
    ...extra,
  };
}

function groupWebSeed({
  control = CONTROL_OFF_IOS,
  memberReadSeq = 0,
  memberExists = true,
  groupStatus = "active",
  messageExtra = {},
  extra = {},
} = {}) {
  const seed = {
    "webPushControl/sender": control,
    [`users/${R1}`]: userDoc(R1),
    [`pmGroups/${GID}`]: { status: groupStatus, memberUids: [F, R1] },
    [`pmGroups/${GID}/messages/${GMID}`]: {
      status: "active",
      type: "text",
      seq: 5,
      fromUid: F,
      body: SECRET_BODY,
      preview: SECRET_BODY,
      senderName: SECRET_NAME,
      createdAt: new FakeTimestamp(NOW),
      ...messageExtra,
    },
    "webPushSubscriptions/s1": webSubDoc(R1),
    [`webPushQueue/${GROUP_QID}`]: pmQueueDoc({
      title: "群組有新訊息",
      threadKey: GROUP_THREAD_KEY,
      pmRef: groupPmRef(),
    }),
    ...extra,
  };
  if (memberExists) seed[`pmGroups/${GID}/members/${R1}`] = { readSeq: memberReadSeq };
  return seed;
}

function webSenderEnv({ seed = {}, settings = WEB_SETTINGS } = {}) {
  const fake = createFakeFirestore(seed);
  const logs = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const payloads = [];
  const requests = [];

  const requestImpl = (url, _options, onResponse) => {
    requests.push(url);
    const req = new EventEmitter();
    req.write = () => {};
    req.destroy = (error) => setImmediate(() => req.emit("error", error));
    req.end = () => {
      setImmediate(() => {
        const res = new PassThrough();
        res.statusCode = 201;
        onResponse(res);
        res.end();
      });
    };
    return req;
  };

  const handler = createSendWebPushFromQueueHandler({
    db: fake.db,
    FieldValue,
    logger: logs,
    now: () => NOW,
    getPrivateKey: () => VAPID.privateKey,
    settings,
    loadWebPush: () => ({
      generateRequestDetails: (subscription, payload) => {
        payloads.push(payload);
        return { endpoint: subscription.endpoint, headers: {}, body: Buffer.from(payload) };
      },
    }),
    requestImpl,
  });

  return {
    fake,
    logs,
    payloads,
    requests,
    run: async (queueId) => handler({
      data: await fake.db.collection("webPushQueue").doc(queueId).get(),
    }),
    processed: () => logs.info.mock.calls
      .filter(([label]) => label === "[webPush] processed")
      .map(([, value]) => value),
  };
}

function iosPrivateSeed({
  threadKey,
  userExtra = {},
  messageExtra = {},
  extra = {},
  consent = { schema: 1, versions: { "ios-2": { acceptedAt: 2, via: "in_app" } } },
} = {}) {
  return {
    "webPushControl/sender": { ...CONTROL, iosMode: "on" },
    [`users/${R1}`]: userDoc(R1, userExtra),
    [`users/${R1}/pmThreads/${THREAD}`]: {},
    [`users/${R1}/pmThreads/${THREAD}/messages/${MID}`]: {
      status: "active",
      direction: "in",
      read: false,
      fromUid: F,
      toUid: R1,
      body: SECRET_BODY,
      preview: SECRET_BODY,
      senderName: SECRET_NAME,
      createdAt: new FakeTimestamp(NOW),
      ...messageExtra,
    },
    [`iosAppConsents/${R1}`]: consent,
    "iosPushDevices/d1": iosDeviceDoc(R1),
    [`iosPushQueue/${PRIVATE_QID}`]: iosPmQueueDoc({
      threadKey,
      pmRef: privatePmRef(),
    }),
    // 原始網頁佇列要在，「不補送」才驗得出來
    [`webPushQueue/${PRIVATE_QID}`]: pmQueueDoc({
      threadKey, pmRef: privatePmRef(), extra: { status: "claimed" },
    }),
    "webPushSubscriptions/s1": webSubDoc(R1),
    ...extra,
  };
}

function iosSenderEnv({ seed = {}, result = "accepted" } = {}) {
  const fake = createFakeFirestore(seed);
  const logs = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const calls = [];
  const client = {
    send: async (token, options) => {
      calls.push({ token, options });
      return { result, status: result === "accepted" ? 200 : 400, reason: "", timestamp: null };
    },
    close() {},
  };

  const handler = createSendIosPushFromQueueHandler({
    db: fake.db,
    FieldValue,
    logger: logs,
    now: () => NOW,
    getKeyText: () => APNS_KEY.keyText,
    createClient: () => client,
  });

  return {
    fake,
    logs,
    calls,
    run: async (queueId = PRIVATE_QID) => handler({
      data: await fake.db.collection("iosPushQueue").doc(queueId).get(),
    }),
    processed: () => logs.info.mock.calls
      .filter(([label]) => label === "[iosPush] processed")
      .map(([, value]) => value),
  };
}

test("觸發選項與 index 接線都使用 onCreate", () => {
  expect(PM_PRIVATE_TRIGGER_OPTIONS).toEqual({
    document: "users/{userDocId}/pmThreads/{threadId}/messages/{messageId}",
    region: "asia-east1",
    minInstances: 0,
    maxInstances: 5,
    timeoutSeconds: 30,
    memory: "256MiB",
    retry: false,
  });
  expect(PM_GROUP_TRIGGER_OPTIONS).toEqual({
    document: "pmGroups/{groupId}/messages/{messageId}",
    region: "asia-east1",
    minInstances: 0,
    maxInstances: 5,
    timeoutSeconds: 30,
    memory: "256MiB",
    retry: false,
  });

  const index = fs.readFileSync(path.join(__dirname, "../../functions/index.js"), "utf8");
  expect(index).toMatch(/exports\.pushPrivateMessage = onDocumentCreated\(\s*\{ \.\.\.PM_PRIVATE_TRIGGER_OPTIONS \},\s*createPushPrivateMessageHandler\(\{ db, FieldValue, logger, isUsableIosPushDevice \}\)/);
  expect(index).toMatch(/exports\.pushGroupMessage = onDocumentCreated\(\s*\{ \.\.\.PM_GROUP_TRIGGER_OPTIONS \},\s*createPushGroupMessageHandler\(\{ db, FieldValue, logger, isUsableIosPushDevice \}\)/);
});

test("自己送出的副本 direction out 在任何讀取前結束", async () => {
  const env = triggerEnv({
    seed: { [`users/${F}`]: userDoc(F), [`iosPushDevices/d-${F}`]: triggerDevice(F) },
  });

  await env.runPrivate(privateData({ direction: "out", toUid: F }), {
    userDocId: F, threadId: THREAD, messageId: MID,
  });

  expect(env.fake.state.readLog).toEqual([]);
  expect(env.fake.list("webPushQueue")).toEqual([]);
  expect(pmLogs(env)).toEqual([]);
});

test("一對一收件副本入列，欄位固定且內容與名字不進佇列與 log", async () => {
  const env = triggerEnv({
    seed: { [`users/${R1}`]: userDoc(R1), [`iosPushDevices/d1`]: triggerDevice(R1) },
  });

  await env.runPrivate();

  const doc = env.fake.get(`webPushQueue/${PRIVATE_QID}`);
  expect(doc).toMatchObject({
    schema: 1,
    source: "inbox",
    kind: "inbox_pm",
    recipientUid: R1,
    title: "你有一則新私訊",
    body: "打開 ToosterX 查看詳情",
    url: "/inbox",
    status: "pending",
    threadKey: PRIVATE_THREAD_KEY,
  });
  expect(doc.pmRef).toStrictEqual(privatePmRef());
  expect(doc.expireAt.getTime()).toBe(NOW + config.WEB_PUSH_QUEUE_RETENTION_MS);
  expect(Object.keys(doc).sort()).toEqual([
    "body", "createdAt", "expireAt", "kind", "pmRef", "recipientUid",
    "schema", "source", "status", "threadKey", "title", "url",
  ].sort());
  expect(validate.inboxQueueIdOf({ userDocId: R1, messageId: MID })).not.toBe(PRIVATE_QID);
  expect(pmLogs(env)).toEqual([{ kind: "pm", outcome: "queued", reason: "", count: 1 }]);

  const queueText = JSON.stringify(doc);
  for (const secret of [SECRET_BODY, SECRET_PREVIEW, SECRET_NAME, SECRET_AVATAR]) {
    expect(queueText).not.toContain(secret);
  }
  const allLogs = JSON.stringify([env.logs.info.mock.calls, env.logs.error.mock.calls]);
  for (const secret of [R1, F, THREAD, MID, SECRET_BODY, SECRET_NAME, SECRET_AVATAR]) {
    expect(allLogs).not.toContain(secret);
  }
  expect(env.logs.error).not.toHaveBeenCalled();
});

test("只有網頁訂閱、沒有 iPhone 裝置也可入列", async () => {
  const env = triggerEnv({
    seed: {
      [`users/${R1}`]: userDoc(R1),
      "webPushSubscriptions/s1": { uid: R1 },
    },
  });

  await env.runPrivate();

  expect(env.fake.has(`webPushQueue/${PRIVATE_QID}`)).toBe(true);
});

test("沒有任何裝置與訂閱 → no_sub", async () => {
  const env = triggerEnv({ seed: { [`users/${R1}`]: userDoc(R1) } });

  await env.runPrivate();

  expect(env.fake.list("webPushQueue")).toEqual([]);
  expect(pmLogs(env)).toEqual([{ kind: "pm", outcome: "skipped", reason: "no_sub", count: 1 }]);
});

test.each([
  ["無效時間", "昨天"],
  ["剛好 10 分鐘", new FakeTimestamp(NOW - 10 * MINUTE)],
  ["超過 10 分鐘", new FakeTimestamp(NOW - 11 * MINUTE)],
])("一對一舊訊息（%s）不推且零讀取", async (_label, createdAt) => {
  const env = triggerEnv();

  await env.runPrivate(privateData({ createdAt }));

  expect(env.fake.state.readLog).toEqual([]);
  expect(env.fake.list("webPushQueue")).toEqual([]);
  expect(pmLogs(env)).toEqual([{ kind: "pm", outcome: "skipped", reason: "old", count: 1 }]);
});

test("群組舊訊息不推且零讀取", async () => {
  const env = triggerEnv();

  await env.runGroup(groupData({ createdAt: new FakeTimestamp(NOW - 10 * MINUTE) }));

  expect(env.fake.state.readLog).toEqual([]);
  expect(env.fake.list("webPushQueue")).toEqual([]);
  expect(pmLogs(env)).toEqual([{ kind: "pm_group", outcome: "skipped", reason: "old", count: 0 }]);
});

test.each([
  ["控制文件不存在", null],
  ["sendEnabled 缺", { inboxPush: true, pmPush: true }],
  ["sendEnabled 非布林", { sendEnabled: "true", inboxPush: true, pmPush: true }],
  ["inboxPush false", { sendEnabled: true, inboxPush: false, pmPush: true }],
  ["pmPush false", { sendEnabled: true, inboxPush: true, pmPush: false }],
  ["pmPush 缺", { sendEnabled: true, inboxPush: true }],
])("總開關不成立（%s）不推", async (_label, control) => {
  const env = triggerEnv({
    control,
    seed: { [`users/${R1}`]: userDoc(R1) },
  });

  await env.runPrivate();

  expect(env.fake.list("webPushQueue")).toEqual([]);
  expect(env.fake.state.readLog.filter((entry) => entry.path?.startsWith("users/"))).toEqual([]);
  expect(pmLogs(env)).toEqual([{ kind: "pm", outcome: "skipped", reason: "disabled", count: 1 }]);
});

test("總開關讀取失敗視為關閉", async () => {
  const env = triggerEnv({ seed: { [`users/${R1}`]: userDoc(R1) } });
  const original = env.fake.db.collection.bind(env.fake.db);
  env.fake.db.collection = (name) => (name === "webPushControl"
    ? { doc: () => ({ get: async () => { throw Object.assign(new Error("x"), { code: 14 }); } }) }
    : original(name));

  await env.runPrivate();

  expect(env.fake.list("webPushQueue")).toEqual([]);
  expect(pmLogs(env)).toEqual([{ kind: "pm", outcome: "skipped", reason: "disabled", count: 1 }]);
  expect(env.logs.error).not.toHaveBeenCalled();
});

test("一對一 read 判斷在控制文件之後", async () => {
  const env = triggerEnv({ seed: { [`users/${R1}`]: userDoc(R1) } });

  await env.runPrivate(privateData({ read: true }));

  expect(pathReads(env, "webPushControl/sender")).toBe(1);
  expect(env.fake.state.readLog.filter((entry) => entry.path?.startsWith("users/"))).toEqual([]);
  expect(env.fake.list("webPushQueue")).toEqual([]);
  expect(pmLogs(env)).toEqual([{ kind: "pm", outcome: "skipped", reason: "read", count: 1 }]);
});

test.each([
  ["no_user", null],
  ["account_unavailable", { uid: R1, accountDeletionExecuting: true }],
])("一對一會員略過：%s", async (reason, user) => {
  const seed = user ? { [`users/${R1}`]: user } : {};
  const env = triggerEnv({ seed });

  await env.runPrivate();

  expect(env.fake.list("webPushQueue")).toEqual([]);
  expect(pmLogs(env)).toEqual([{ kind: "pm", outcome: "skipped", reason, count: 1 }]);
});

test.each([
  ["系統訊息", { type: "system", status: "active" }, "non_text"],
  ["收回訊息", { type: "text", status: "recalled" }, "inactive"],
])("群組 %s 不推且零讀取", async (_label, patch, reason) => {
  const env = triggerEnv();

  await env.runGroup(groupData(patch));

  expect(env.fake.state.readLog).toEqual([]);
  expect(env.fake.list("webPushQueue")).toEqual([]);
  expect(pmLogs(env)).toEqual([{ kind: "pm_group", outcome: "skipped", reason, count: 0 }]);
});

test("一對一收回訊息在 onCreate 之後不重新觸發，handler 也直接略過", async () => {
  const env = triggerEnv();

  await env.runPrivate(privateData({ status: "recalled" }));

  expect(env.fake.state.readLog).toEqual([]);
  expect(env.fake.list("webPushQueue")).toEqual([]);
  expect(pmLogs(env)).toEqual([{ kind: "pm", outcome: "skipped", reason: "inactive", count: 0 }]);
});

test("群組 inactive 不送", async () => {
  const env = triggerEnv({
    seed: {
      [`pmGroups/${GID}`]: { status: "deleted", memberUids: [F, R1] },
    },
  });

  await env.runGroup();

  expect(env.fake.list("webPushQueue")).toEqual([]);
  expect(pmLogs(env)).toEqual([{ kind: "pm_group", outcome: "skipped", reason: "group_unavailable", count: 0 }]);
});

test("群組一則訊息只讀一次控制文件，扣掉寄件人、去重、最多 20 人", async () => {
  const members = Array.from({ length: 21 }, (_, index) => recipientUid(0x100 + index));
  const seed = {
    [`pmGroups/${GID}`]: { status: "active", memberUids: [F, members[0], ...members], name: SECRET_GROUP },
  };
  for (const uid of members) {
    seed[`users/${uid}`] = userDoc(uid);
    seed[`iosPushDevices/d-${uid}`] = triggerDevice(uid);
  }
  const env = triggerEnv({ seed });

  await env.runGroup();

  expect(pmLogs(env)).toEqual([{ kind: "pm_group", outcome: "queued", reason: "", count: 20 }]);
  const queueIds = env.fake.list("webPushQueue");
  expect(queueIds).toHaveLength(20);
  expect(pathReads(env, "webPushControl/sender")).toBe(1);
  expect(pathReads(env, `pmGroups/${GID}`)).toBe(1);
  expect(env.fake.state.readLog.filter((entry) => entry.query === "webPushSubscriptions")).toEqual([]);

  for (const uid of members.slice(0, 20)) {
    const queueId = validate.pmQueueIdOf({ recipientUid: uid, conversationId: GID, messageId: GMID });
    expect(env.fake.has(`webPushQueue/${queueId}`)).toBe(true);
    const doc = env.fake.get(`webPushQueue/${queueId}`);
    expect(doc).toMatchObject({
      source: "inbox",
      kind: "inbox_pm",
      recipientUid: uid,
      title: "群組有新訊息",
      body: "打開 ToosterX 查看詳情",
      threadKey: sha(`pmthread|${uid}|${GID}`, 24),
    });
    expect(doc.pmRef).toStrictEqual(groupPmRef());
  }
  expect(env.fake.has(`webPushQueue/${validate.pmQueueIdOf({
    recipientUid: members[20], conversationId: GID, messageId: GMID,
  })}`)).toBe(false);

  expect(pmLogs(env)).toEqual([{ kind: "pm_group", outcome: "queued", reason: "", count: 20 }]);

  const queueText = JSON.stringify(env.fake.get(`webPushQueue/${validate.pmQueueIdOf({
    recipientUid: members[0], conversationId: GID, messageId: GMID,
  })}`));
  for (const secret of [SECRET_BODY, SECRET_PREVIEW, SECRET_NAME, SECRET_AVATAR, SECRET_GROUP]) {
    expect(queueText).not.toContain(secret);
  }
  const logText = JSON.stringify(env.logs.info.mock.calls);
  for (const secret of [GID, GMID, ...members, SECRET_BODY, SECRET_NAME, SECRET_GROUP]) {
    expect(logText).not.toContain(secret);
  }
});

test.each([
  ["收件人封鎖寄件人", `blockEdges/${R1}__${F}`],
  ["寄件人封鎖收件人", `blockEdges/${F}__${R1}`],
])("群組封鎖任一方向不推：%s", async (_label, edgePath) => {
  const env = triggerEnv({
    seed: {
      [`pmGroups/${GID}`]: { status: "active", memberUids: [F, R1] },
      [`users/${R1}`]: userDoc(R1),
      [`iosPushDevices/d1`]: triggerDevice(R1),
      [edgePath]: {},
    },
  });

  await env.runGroup();

  expect(env.fake.list("webPushQueue")).toEqual([]);
  expect(pmLogs(env)).toEqual([{ kind: "pm_group", outcome: "skipped", reason: "blocked", count: 1 }]);
});

test("群組一位失敗，其他收件人照送", async () => {
  const env = triggerEnv({
    seed: {
      [`pmGroups/${GID}`]: { status: "active", memberUids: [F, R1, R2] },
      [`users/${R1}`]: userDoc(R1),
      [`users/${R2}`]: userDoc(R2),
      [`iosPushDevices/d-${R1}`]: triggerDevice(R1),
      [`iosPushDevices/d-${R2}`]: triggerDevice(R2),
    },
  });
  const original = env.fake.db.collection.bind(env.fake.db);
  env.fake.db.collection = (name) => {
    const collection = original(name);
    if (name !== "users") return collection;
    return {
      doc: (id) => (id === R1
        ? { get: async () => { throw Object.assign(new Error("x"), { code: 14 }); } }
        : collection.doc(id)),
    };
  };

  await env.runGroup();

  expect(env.fake.list("webPushQueue")).toEqual([
    validate.pmQueueIdOf({ recipientUid: R2, conversationId: GID, messageId: GMID }),
  ]);
  const logs = pmLogs(env);
  expect(logs).toHaveLength(2);
  expect(logs).toEqual(expect.arrayContaining([
    { kind: "pm_group", outcome: "failed", reason: "error", count: 1 },
    { kind: "pm_group", outcome: "queued", reason: "", count: 1 },
  ]));
});

test("群組收件人處理同時最多 5 人", async () => {
  const members = Array.from({ length: 20 }, (_, index) => recipientUid(0x200 + index));
  const seed = {
    [`pmGroups/${GID}`]: { status: "active", memberUids: [F, ...members] },
  };
  for (const uid of members) {
    seed[`users/${uid}`] = userDoc(uid);
    seed[`iosPushDevices/d-${uid}`] = triggerDevice(uid);
  }
  const env = triggerEnv({ seed });
  const original = env.fake.db.collection.bind(env.fake.db);
  let active = 0;
  let maxActive = 0;

  env.fake.db.collection = (name) => {
    const collection = original(name);
    if (name !== "users") return collection;
    return {
      doc: (id) => {
        const ref = collection.doc(id);
        return {
          ...ref,
          get: async () => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            await new Promise((resolve) => setTimeout(resolve, 5));
            try {
              return await ref.get();
            } finally {
              active -= 1;
            }
          },
        };
      },
    };
  };

  await env.runGroup();

  expect(env.fake.list("webPushQueue")).toHaveLength(20);
  expect(maxActive).toBeLessThanOrEqual(5);
  expect(maxActive).toBeGreaterThan(1);
});

test("重複觸發同一則私訊只建立一份", async () => {
  const env = triggerEnv({
    seed: { [`users/${R1}`]: userDoc(R1), "iosPushDevices/d1": triggerDevice(R1) },
  });

  await env.runPrivate();
  await env.runPrivate();

  expect(env.fake.list("webPushQueue")).toEqual([PRIVATE_QID]);
  expect(pmLogs(env)).toEqual([
    { kind: "pm", outcome: "queued", reason: "", count: 1 },
    { kind: "pm", outcome: "skipped", reason: "deduped", count: 1 },
  ]);
});

test("threadKey 合法時進網頁推播 tag，pmRef 不進 payload", async () => {
  const env = webSenderEnv({
    seed: privateWebSeed({ threadKey: PRIVATE_THREAD_KEY }),
  });

  await env.run(PRIVATE_QID);

  expect(env.requests).toHaveLength(1);
  const payload = JSON.parse(env.payloads[0]);
  expect(payload).toEqual({
    v: 1,
    title: "你有一則新私訊",
    body: "打開 ToosterX 查看詳情",
    url: "/inbox",
    tag: PRIVATE_THREAD_KEY,
  });
  expect(Object.keys(payload)).toEqual(["v", "title", "body", "url", "tag"]);
  for (const secret of [R1, F, THREAD, MID, "pmRef", SECRET_BODY, SECRET_NAME]) {
    expect(env.payloads[0]).not.toContain(secret);
  }
});

test.each([
  ["空值", null],
  ["太短", "abc"],
  ["大寫", "A".repeat(24)],
])("threadKey %s 時網頁 payload 維持原樣", async (_label, threadKey) => {
  const env = webSenderEnv({
    seed: privateWebSeed({ threadKey }),
  });

  await env.run(PRIVATE_QID);

  expect(env.requests).toHaveLength(1);
  expect(Object.keys(JSON.parse(env.payloads[0]))).toEqual(["v", "title", "body", "url"]);
});

test.each([
  [99, 1],
  [100, 0],
])("私訊每日上限 100 且使用 pm_ 前綴（既有 count=%i）", async (count, sent) => {
  const day = taipeiDayKey(NOW);
  const hash = validate.uidHashOf(R1);
  const pmPath = `webPushDaily/pm_${day}_${hash}`;
  const inboxPath = `webPushDaily/in_${day}_${hash}`;
  const normalPath = `webPushDaily/${day}_${hash}`;
  const env = webSenderEnv({
    seed: privateWebSeed({
      extra: {
        [pmPath]: { count },
        [inboxPath]: { count: 0 },
        [normalPath]: { count: 0 },
      },
    }),
  });

  await env.run(PRIVATE_QID);

  expect(env.requests).toHaveLength(sent);
  expect(env.processed()[0].reason).toBe(sent ? "" : "daily_limit");
  expect(env.fake.get(pmPath).count).toBe(100);
  expect(env.fake.get(inboxPath).count).toBe(0);
  expect(env.fake.get(normalPath).count).toBe(0);
});

test("appNotify.pm 嚴格 false 不送私訊", async () => {
  const env = webSenderEnv({
    seed: privateWebSeed({ userExtra: { appNotify: { pm: false } } }),
  });

  await env.run(PRIVATE_QID);

  expect(env.requests).toEqual([]);
  expect(env.processed()[0].reason).toBe("user_off");
});

test("只關 pmPush 不影響其他站內信", async () => {
  const queueId = "s".repeat(32);
  const env = webSenderEnv({
    seed: {
      "webPushControl/sender": {
        sendEnabled: true,
        inboxPush: true,
        pmPush: false,
        iosMode: "off",
      },
      [`users/${R1}`]: { uid: R1, appNotify: { pm: false } },
      "webPushSubscriptions/s1": webSubDoc(R1),
      [`webPushQueue/${queueId}`]: {
        schema: 1,
        source: "inbox",
        kind: "inbox_system",
        recipientUid: R1,
        title: "你有一封新的站內信",
        body: "打開 ToosterX 查看詳情",
        url: "/inbox",
        status: "pending",
        createdAt: new FakeTimestamp(NOW),
        expireAt: new Date(NOW + 7 * DAY),
      },
    },
  });

  await env.run(queueId);

  expect(env.requests).toHaveLength(1);
});

test.each([
  ["pmPush 關閉", () => privateWebSeed({
    control: { sendEnabled: true, inboxPush: true, pmPush: false, iosMode: "off" },
  }), "disabled"],
  ["帳號刪除中", () => privateWebSeed({
    userExtra: { accountDeletionExecuting: true },
  }), "account_unavailable"],
  ["訊息已讀", () => privateWebSeed({
    messageExtra: { read: true },
  }), "read"],
  ["訊息收回", () => privateWebSeed({
    messageExtra: { status: "recalled" },
  }), "inactive"],
  ["收件人封鎖寄件人", () => privateWebSeed({
    extra: { [`blockEdges/${R1}__${F}`]: {} },
  }), "blocked"],
  ["寄件人封鎖收件人", () => privateWebSeed({
    extra: { [`blockEdges/${F}__${R1}`]: {} },
  }), "blocked"],
])("網頁發送前再查：%s → 不送", async (_label, makeSeed, reason) => {
  const env = webSenderEnv({ seed: makeSeed() });

  await env.run(PRIVATE_QID);

  expect(env.requests).toEqual([]);
  expect(env.processed()[0].reason).toBe(reason);
  expect(env.fake.state.writes).toEqual([]);
});

test("封鎖資料讀取失敗時網頁發送端不送", async () => {
  const env = webSenderEnv({ seed: privateWebSeed() });
  const original = env.fake.db.collection.bind(env.fake.db);
  env.fake.db.collection = (name) => (name === "blockEdges"
    ? { doc: () => ({ get: async () => { throw Object.assign(new Error("x"), { code: 14 }); } }) }
    : original(name));

  await env.run(PRIVATE_QID);

  expect(env.requests).toEqual([]);
  expect(env.processed()[0].reason).toBe("error");
  expect(env.fake.state.writes).toEqual([]);
});

test.each([
  ["已讀", { memberReadSeq: 5 }, "read"],
  ["不再是成員", { memberExists: false }, "not_member"],
  ["群組停用", { groupStatus: "removed" }, "group_unavailable"],
  ["訊息收回", { messageExtra: { status: "recalled" } }, "inactive"],
  ["封鎖", { extra: { [`blockEdges/${R1}__${F}`]: {} } }, "blocked"],
])("群組網頁發送前再查：%s → 不送", async (_label, options, reason) => {
  const env = webSenderEnv({ seed: groupWebSeed(options) });

  await env.run(GROUP_QID);

  expect(env.requests).toEqual([]);
  expect(env.processed()[0].reason).toBe(reason);
  expect(env.fake.state.writes).toEqual([]);
});

test("iPhone 未同意最新版：不送 iPhone 也不改走網頁", async () => {
  const env = webSenderEnv({
    seed: privateWebSeed({
      control: { ...CONTROL, iosMode: "on" },
      extra: {
        [`iosPushDevices/d1`]: iosDeviceDoc(R1),
        [`iosAppConsents/${R1}`]: {
          schema: 1,
          versions: { "ios-1": { acceptedAt: 1, via: "in_app" } },
        },
      },
    }),
  });

  await env.run(PRIVATE_QID);

  expect(env.requests).toEqual([]);
  expect(env.processed()[0].reason).toBe("ios_notice_pending");
  expect(env.fake.list("iosPushQueue")).toEqual([]);
  expect(env.fake.list("webPushQueue").filter((id) => id.endsWith("_web"))).toEqual([]);
  expect(env.fake.state.writes).toEqual([]);
});

test("iPhone collapse id 使用 threadKey，payload 不含 pmRef", async () => {
  const env = iosSenderEnv({
    seed: iosPrivateSeed({ threadKey: PRIVATE_THREAD_KEY }),
  });

  await env.run();

  expect(env.calls).toHaveLength(1);
  expect(env.calls[0].options.collapseId).toBe(PRIVATE_THREAD_KEY);
  const payload = env.calls[0].options.payload;
  expect(JSON.parse(payload).aps.alert.title).toBe("你有一則新私訊");
  for (const secret of [R1, F, THREAD, MID, "pmRef", SECRET_BODY, SECRET_NAME]) {
    expect(payload).not.toContain(secret);
  }
});

test("沒有合法 threadKey 時 iPhone collapse id 維持 queueId", async () => {
  const env = iosSenderEnv({
    seed: iosPrivateSeed({ threadKey: undefined }),
  });

  await env.run();

  expect(env.calls).toHaveLength(1);
  expect(env.calls[0].options.collapseId).toBe(PRIVATE_QID);
});

test("iPhone 發送前再查：訊息已讀不送也不補網頁", async () => {
  const env = iosSenderEnv({
    seed: iosPrivateSeed({
      threadKey: PRIVATE_THREAD_KEY,
      messageExtra: { read: true },
    }),
  });

  await env.run();

  expect(env.calls).toEqual([]);
  expect(env.processed()[0].reason).toBe("read");
  expect(env.fake.has(`webPushQueue/${PRIVATE_QID}_web`)).toBe(false);
});

test("iPhone 發送前再查：pmPush 關閉不送也不補網頁", async () => {
  const env = iosSenderEnv({
    seed: iosPrivateSeed({
      threadKey: PRIVATE_THREAD_KEY,
      extra: {
        "webPushControl/sender": {
          sendEnabled: true,
          inboxPush: true,
          pmPush: false,
          iosMode: "on",
        },
      },
    }),
  });

  await env.run();

  expect(env.calls).toEqual([]);
  expect(env.processed()[0].reason).toBe("disabled");
  expect(env.fake.has(`webPushQueue/${PRIVATE_QID}_web`)).toBe(false);
});

test("iPhone 未同意最新版：iOS 發送端不送也不補網頁", async () => {
  const env = iosSenderEnv({
    seed: iosPrivateSeed({
      threadKey: PRIVATE_THREAD_KEY,
      consent: {
        schema: 1,
        versions: { "ios-1": { acceptedAt: 1, via: "in_app" } },
      },
    }),
  });

  await env.run();

  expect(env.calls).toEqual([]);
  expect(env.processed()[0].reason).toBe("no_consent");
  expect(env.fake.has(`webPushQueue/${PRIVATE_QID}_web`)).toBe(false);
});

test("群組名單已沒有這個人（成員文件還沒清掉）也不送", async () => {
  const env = webSenderEnv({
    seed: groupWebSeed({ extra: { [`pmGroups/${GID}`]: { status: "active", memberUids: [F] } } }),
  });

  await env.run(GROUP_QID);

  expect(env.requests).toEqual([]);
  expect(env.processed().map((row) => row.reason)).toEqual(["not_member"]);
});

test("轉交 iPhone、全部沒收下再補網頁，都帶著同一份 pmRef 與 threadKey", async () => {
  const env = webSenderEnv({
    seed: groupWebSeed({
      extra: {
        [`iosPushDevices/d1`]: iosDeviceDoc(R1),
        [`iosAppConsents/${R1}`]: { schema: 1, versions: { "ios-2": { acceptedAt: 1, via: "in_app" } } },
      },
    }),
  });
  const queueRef = env.fake.db.collection("webPushQueue").doc(GROUP_QID);
  const errors = [];
  const outcome = await handOffToIosPush({
    db: env.fake.db,
    FieldValue,
    queueRef,
    data: env.fake.get(`webPushQueue/${GROUP_QID}`),
    dailyRef: env.fake.db.collection("webPushDaily").doc("pm_x"),
    dailyLimit: 100,
    nowMs: NOW,
    onError: (error) => errors.push(error),
  });
  expect(errors).toEqual([]);
  expect(outcome).toBe("ios_handoff");
  const same = { kind: "inbox_pm", pmRef: groupPmRef(), threadKey: GROUP_THREAD_KEY };
  expect(env.fake.get(`iosPushQueue/${GROUP_QID}`)).toMatchObject(same);

  expect(await enqueueWebFallback({ db: env.fake.db, queueId: GROUP_QID })).toBe(true);
  expect(env.fake.get(`webPushQueue/${GROUP_QID}_web`)).toMatchObject({ ...same, iosFallback: true });
  expect(await enqueueWebFallback({ db: env.fake.db, queueId: GROUP_QID })).toBe(false);
});

test.each([["rejected", true], ["accepted", false], ["unknown", false]])(
  "iPhone 回 %s：補網頁推播＝%s", async (result, expected) => {
    const env = iosSenderEnv({ seed: iosPrivateSeed({ threadKey: PRIVATE_THREAD_KEY }), result });

    await env.run();

    expect(env.calls).toHaveLength(1);
    expect(env.fake.has(`webPushQueue/${PRIVATE_QID}_web`)).toBe(expected);
  }
);

test("轉交 iPhone 之後才關掉私訊通知：不送也不補網頁", async () => {
  const env = iosSenderEnv({
    seed: iosPrivateSeed({ threadKey: PRIVATE_THREAD_KEY, userExtra: { appNotify: { pm: false } } }),
  });

  await env.run();

  expect(env.calls).toEqual([]);
  expect(env.processed()[0].reason).toBe("user_off");
  expect(env.fake.has(`webPushQueue/${PRIVATE_QID}_web`)).toBe(false);
});

const LATEST_CONSENT = { schema: 1, versions: { "ios-2": { acceptedAt: 1, via: "in_app" } } };

const fallbackSeed = ({ consent = LATEST_CONSENT, userExtra } = {}) => privateWebSeed({
  userExtra,
  extra: {
    ...(consent ? { [`iosAppConsents/${R1}`]: consent } : {}),
    [`webPushQueue/${PRIVATE_QID}_web`]: pmQueueDoc({
      threadKey: PRIVATE_THREAD_KEY, pmRef: privatePmRef(), extra: { iosFallback: true },
    }),
  },
});

test.each([
  ["同意還在", {}, 1, ""],
  ["已撤回同意", { consent: null }, 0, "no_consent"],
  ["只剩舊版同意", { consent: { schema: 1, versions: { "ios-1": { acceptedAt: 1, via: "in_app" } } } }, 0, "no_consent"],
  ["關掉私訊通知", { userExtra: { appNotify: { pm: false } } }, 0, "user_off"],
])("補送網頁前再查：%s", async (_label, options, sent, reason) => {
  const env = webSenderEnv({ seed: fallbackSeed(options) });

  await env.run(`${PRIVATE_QID}_web`);

  expect(env.requests).toHaveLength(sent);
  expect(env.processed()[0].reason).toBe(reason);
  for (const payload of env.payloads) {
    expect(payload).not.toContain(SECRET_BODY);
    expect(payload).not.toContain(SECRET_NAME);
  }
});

test.each([["iosPushDevices", "ios_error"], ["iosAppConsents", "ios_error"]])(
  "轉交時 %s 讀取失敗：不改走網頁推播", async (collection, reason) => {
    const env = webSenderEnv({
      seed: privateWebSeed({
        control: { ...CONTROL, iosMode: "on" },
        extra: { "iosPushDevices/d1": iosDeviceDoc(R1), [`iosAppConsents/${R1}`]: LATEST_CONSENT },
      }),
    });
    const original = env.fake.db.collection.bind(env.fake.db);
    const fail = async () => { throw Object.assign(new Error("x"), { code: 14 }); };
    env.fake.db.collection = (name) => (name === collection
      ? { where: () => ({ get: fail }), doc: () => ({ get: fail }) }
      : original(name));

    await env.run(PRIVATE_QID);

    expect(env.requests).toEqual([]);
    expect(env.processed()[0].reason).toBe(reason);
  }
);
