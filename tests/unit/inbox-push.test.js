"use strict";

const crypto = require("crypto");
const config = require("../../functions/web-push-config");
const { inboxQueueIdOf } = require("../../functions/web-push-validate");
const { dispatchRegistrationNotices } = require("../../functions/registration-notify");
const {
  INBOX_PUSH_TRIGGER_OPTIONS, classifyInboxMessage, createPushInboxMessageHandler, isIosPushBlocked,
} = require("../../functions/inbox-push");

const NOW = Date.UTC(2026, 11, 20, 4);
const DOC = "private_doc";
const UID = "private_uid";
const MID = "private_message";
const TITLE = "私人標題";
const BODY = "打開 ToosterX 查看詳情";
const OPEN = { sendEnabled: true, inboxPush: true };

const MAIL = {
  title: TITLE,
  body: "私人內文",
  senderName: "私人寄件人",
  eventId: "private_event",
  createdAt: { toMillis: () => NOW },
};

const GENERIC = "你有一封新的站內信";
const ACTIVITY = "你的活動有新消息";

const hash = (id) => crypto.createHash("sha256")
  .update(`wp1|inbox|${DOC}|${id}`).digest("hex").slice(0, 32);

test("觸發路徑、資源及接線", () => {
  const options = {
    document: "users/{userDocId}/inbox/{messageId}",
    region: "asia-east1",
    minInstances: 0,
    maxInstances: 5,
    timeoutSeconds: 30,
    memory: "256MiB",
    retry: false,
  };

  expect(INBOX_PUSH_TRIGGER_OPTIONS).toEqual(options);
  const index = require("fs").readFileSync(require("path").join(__dirname, "../../functions/index.js"), "utf8");
  expect(index).toMatch(/exports\.pushInboxMessage = onDocumentCreated\(\s*\{ \.\.\.INBOX_PUSH_TRIGGER_OPTIONS \},\s*createPushInboxMessageHandler\(\{ db, FieldValue, logger, isUsableIosPushDevice \}\)/);
});

test.each([
  ["ned_x", "activity", "候補遞補通知", { category: "digest", title: "今天的新活動" }],
  ["msg", "activity", "候補遞補通知", { category: "signup", title: "候補遞補通知" }],
  ["msg", "activity", "報名已調整為候補", { category: "signup", title: "報名已調整為候補" }],
  ["msg", "activity", TITLE, { category: "activity", title: ACTIVITY }],
  ["flw_x", "activity", "關注通知", { category: "activity", title: ACTIVITY }],
  ["flw_x", "system", "關注通知", { category: "system", title: "關注通知" }],
  ["frq_x", undefined, "好友申請", { category: "system", title: "好友申請" }],
  ["flw_x", "system", "好友申請", { category: "system", title: GENERIC }],
  ["frq_x", "system", "關注通知", { category: "system", title: GENERIC }],
  ["msg", "other", "候補遞補通知", { category: "system", title: GENERIC }],
  ["msg", undefined, "關注通知", { category: "system", title: GENERIC }],
])("分類 %s %s %s", (id, type, title, expected) => {
  const data = type === undefined ? { title } : { type, title };
  expect(classifyInboxMessage(id, data)).toStrictEqual(expected);
});

describe("伺服器決定站內信是否推到 iPhone", () => {
  const changed = "template:event_changed";

  test.each([
    ["template:event_cancelled", {}, false, true],
    [changed, { eventChanges: ["time"] }, false, true],
    [changed, { eventChanges: ["location"] }, false, true],
    [changed, { eventChanges: ["location", "time"] }, false, true],
    [changed, { eventChanges: ["time", "price"] }, false, false],
    [changed, { eventChanges: [] }, false, false],
    [changed, { eventChanges: "time" }, false, false],
    // 專用通知也不收重複值，兩邊要一致
    [changed, { eventChanges: ["time", "time", "time"] }, false, false],
    [changed, {}, false, false],
    ["other", { eventChanges: ["time"] }, false, false],
    ["other", { noticeKind: "notice" }, true, false],
    ["other", { noticeKind: "other" }, true, true],
    ["other", {}, "team", true],
    ["other", { noticeKind: "promo" }, false, true],
    ["other", { noticeKind: "promo" }, true, true],
    ["other", {}, false, false],
  ])("%s %j 群發 %p", (source, data, isBroadcast, blocked) => {
    expect(isIosPushBlocked({ source, data, isBroadcast })).toBe(blocked);
  });

  test.each([
    ["create", "other", {}, false],
    ["create", changed, { eventChanges: ["time"] }, true],
    ["set", "other", {}, true],
    ["set", "other", { noticeKind: "notice" }, false],
    ["join", "other", { noticeKind: "promo" }, true],
    ["join", "other", {}, false],
  ])("deliverToInbox %s %s %j 只接受伺服器判斷", async (route, source, data, blocked) => {
    const index = require("fs").readFileSync(require("path").join(__dirname, "../../functions/index.js"), "utf8");
    const code = index.match(/exports\.deliverToInbox = onCall\([\s\S]*?^\);/m)[0];
    const batch = { create: jest.fn(), set: jest.fn(), commit: jest.fn() };
    const deliver = jest.fn(async () => ({ delivered: 1 }));
    const users = {
      doc: () => ({
        get: async () => ({ exists: true, data: () => ({ role: "admin" }) }),
        collection: () => ({ doc: () => ({}) }),
      }),
      get: async () => [{ id: UID }],
    };
    const decide = jest.fn(isIosPushBlocked);
    const fns = {};
    require("vm").runInNewContext(code, {
      exports: fns, onCall: (_options, handler) => handler,
      require: (name) => {
        expect(name).toBe("./inbox-push");
        return { isIosPushBlocked: decide };
      },
      db: { collection: () => users, batch: () => batch },
      FieldValue: { serverTimestamp: () => "ts" },
      notificationGuards: {
        enforceCallerLimit: jest.fn(), logSafeSource: () => source,
        now: () => NOW, resolveInboxDisplayFields: () => null,
      },
      notificationRelation: { check: async () => ({ outcome: "allow" }) },
      sanitizeDeliverToInboxMessage: async () => ({
        actionType: route === "join" ? "team_join_request" : null,
        meta: { teamId: "team", groupId: "group", applicantUid: DOC },
      }),
      normalizeMembership: () => ({ ids: [] }),
      teamJoinRequestDelivery: { deliver },
      HttpsError: Error,
    });
    const message = {
      id: MID, title: TITLE, body: MAIL.body, source: "raw",
      iosPush: blocked, push: { kind: "signup", queueId: "a".repeat(32) }, noPush: true,
    };
    const target = route === "set" ? { targetType: "all" } : { targetUid: UID };
    await expect(fns.deliverToInbox({ auth: { uid: DOC }, data: { message, ...target, ...data } }))
      .resolves.toEqual({ success: true, delivered: 1 });
    expect(decide).toHaveBeenCalledWith({
      source, data: { message, ...target, ...data }, isBroadcast: route === "set",
    });
    expect(deliver).toHaveBeenCalledTimes(route === "join" ? 1 : 0);
    expect(batch.create).toHaveBeenCalledTimes(route === "create" ? 1 : 0);
    expect(batch.set).toHaveBeenCalledTimes(route === "set" ? 1 : 0);
    const doc = route === "join" ? deliver.mock.calls[0][0].inboxMessage : batch[route].mock.calls[0][1];
    expect(doc).toMatchObject({ id: MID, fromUid: DOC, body: MAIL.body });
    if (blocked) expect(doc.iosPush).toBe(false);
    else expect(doc).not.toHaveProperty("iosPush");
    expect(doc).not.toHaveProperty("push");
    expect(doc).not.toHaveProperty("noPush");
  });
});

function setup({
  control = OPEN,
  user = { uid: UID, lineUserId: "line" },
  devices = [],
  subs = [{}],
  fail,
  duplicate = 6,
  settings = config,
} = {}) {
  const queue = new Map();
  const reads = [];
  const logger = { info: jest.fn(), error: jest.fn() };
  const usable = jest.fn((device) => device.usable === true);

  const check = (name) => {
    if (name === fail) {
      throw Object.assign(new Error([DOC, UID, MID, TITLE].join(" ")), { code: 14 });
    }
  };

  const create = jest.fn(async (id, data) => {
    check("webPushQueue");
    if (queue.has(id)) {
      throw Object.assign(new Error("已存在"), { code: duplicate });
    }
    queue.set(id, data);
  });

  const db = {
    collection(name) {
      if (name === "webPushQueue") {
        return {
          doc: (id) => ({ create: (data) => create(id, data) }),
        };
      }

      if (name === "webPushControl" || name === "users") {
        const value = name === "users" ? user : control;
        return {
          doc: (id) => ({
            get: async () => {
              reads.push([name, id]);
              check(name);
              return { exists: value !== null, data: () => value };
            },
          }),
        };
      }

      return {
        where: (...args) => {
          let limit;
          return {
            limit(n) {
              limit = n;
              return this;
            },
            async get() {
              reads.push([name, ...args, limit]);
              check(name);
              const rows = name === "iosPushDevices" ? devices : subs;
              return {
                docs: rows.slice(0, limit).map((row) => ({ data: () => row })),
              };
            },
          };
        },
      };
    },
  };

  const handler = createPushInboxMessageHandler({
    db,
    FieldValue: { serverTimestamp: () => "ts" },
    logger,
    now: () => NOW,
    settings,
    isUsableIosPushDevice: usable,
  });

  const run = (data = MAIL, messageId = MID) => handler({
    params: { userDocId: DOC, messageId },
    data: { data: () => data },
  });

  return { run, queue, create, logger, reads, usable };
}

test.each([
  ["bad_doc", null, MID],
  ["bad_doc", "文字", MID],
  ["bad_doc", { ...MAIL, title: "  \t", noPush: true }, MID],
  ["bad_doc", { ...MAIL, title: 1 }, MID],
  ["bad_doc", { ...MAIL, createdAt: new Date(NaN) }, MID],
  ["bad_doc", { ...MAIL, createdAt: "昨天" }, MID],
  ["bad_doc", { ...MAIL, createdAt: { toMillis() { throw new Error(TITLE); } } }, MID],
  ["no_push", { ...MAIL, noPush: true, read: true }, MID],
  ["read", { ...MAIL, read: true, createdAt: new Date(0) }, MID],
  ["old", { ...MAIL, createdAt: new Date(NOW - 600000) }, "ned_x"],
])("略過 %s，零讀寫 %#", async (reason, data, id) => {
  const env = setup();

  await env.run(data, id);

  expect(env.reads).toEqual([]);
  expect(env.create).not.toHaveBeenCalled();
  expect(env.logger.info.mock.calls).toEqual([
    ["[inboxPush]", { category: expect.any(String), outcome: "skipped", reason }],
  ]);
});

test.each([
  ["disabled", { control: null }, 1],
  ["disabled", { fail: "webPushControl" }, 1],
  ["disabled", { control: { sendEnabled: true } }, 1],
  ["disabled", { control: { ...OPEN, sendEnabled: "true" } }, 1],
  ["disabled", { control: { ...OPEN, inboxPush: "true" } }, 1],
  ["disabled", { control: { ...OPEN, inboxPush: false } }, 1],
  ["no_user", { user: null }, 2],
  ["account_unavailable", { user: { accountDeletionExecuting: true } }, 2],
  ["no_sub", { subs: [] }, 4],
])("略過 %s，立即停止 %#", async (reason, options, count) => {
  const env = setup(options);

  await env.run();

  expect(env.reads).toHaveLength(count);
  expect(env.create).not.toHaveBeenCalled();
  expect(env.logger.info.mock.calls).toEqual([
    ["[inboxPush]", { category: "system", outcome: "skipped", reason }],
  ]);

  if (options.fail) {
    expect(env.logger.error.mock.calls).toEqual([
      ["[inboxPush] error", { stage: "control_read", code: "14" }],
    ]);
  }
});

test.each([undefined, true, false, 0])("有可用裝置直接入列，iosPush=%p", async (iosPush) => {
  const env = setup({ devices: [{}, { usable: true }], subs: [], fail: "webPushSubscriptions" });
  await env.run(iosPush === undefined ? MAIL : { ...MAIL, iosPush });
  expect(env.reads).toEqual([
    ["webPushControl", "sender"], ["users", DOC], ["iosPushDevices", "uid", "==", UID, undefined],
  ]);
  expect(env.usable).toHaveBeenLastCalledWith({ usable: true }, NOW);
  expect(env.create).toHaveBeenCalledTimes(1);
  const doc = env.queue.get(hash(MID));
  expect(doc).toMatchObject({ source: "inbox", kind: "inbox_system", title: GENERIC, body: BODY });
  if (iosPush === false) expect(doc.noIos).toBe(true);
  else expect(doc).not.toHaveProperty("noIos");
  expect(env.logger.info.mock.calls).toEqual([
    ["[inboxPush]", { category: "system", outcome: "queued", reason: "" }],
  ]);
  expect(env.logger.error).not.toHaveBeenCalled();
});

test("只有網頁訂閱也保留 noIos", async () => {
  const env = setup();
  await env.run({ ...MAIL, iosPush: false });
  expect(env.queue.get(hash(MID)).noIos).toBe(true);
});

test.each([
  ["users", "user_read"],
  ["iosPushDevices", "devices_read"],
  ["webPushSubscriptions", "subscriptions_read"],
  ["webPushQueue", "queue_create"],
])("錯誤不外拋，紀錄只含允許欄位 %s", async (fail, stage) => {
  const env = setup({ fail });

  await expect(env.run()).resolves.toBeUndefined();

  expect(env.queue.size).toBe(0);
  expect(env.logger.error.mock.calls).toEqual([
    ["[inboxPush] error", { stage, code: "14" }],
  ]);
  expect(env.logger.info.mock.calls).toEqual([
    ["[inboxPush]", { category: "system", outcome: "failed", reason: "error" }],
  ]);

  const logs = JSON.stringify([
    env.logger.info.mock.calls,
    env.logger.error.mock.calls,
  ]);

  for (const secret of [DOC, UID, MID, TITLE, MAIL.body, MAIL.senderName, MAIL.eventId]) {
    expect(logs).not.toContain(secret);
  }
});

test.each([
  [{ uid: UID, lineUserId: "line" }, UID, {}, "inbox_system", GENERIC],
  [{ uid: " ", lineUserId: "line" }, "line", { type: "activity" }, "inbox_activity", ACTIVITY],
  [{ uid: 1, lineUserId: "" }, DOC, { type: "activity", title: "候補遞補通知" }, "inbox_signup", "候補遞補通知"],
])("一般信 %s，查詢與佇列欄位精確比對", async (user, recipientUid, patch, kind, title) => {
  const env = setup({ user, devices: [{}] });

  await env.run({
    ...MAIL,
    ...patch,
    createdAt: new Date(NOW - 599999),
    read: "true",
    noPush: 1,
  });

  expect(env.reads).toEqual([
    ["webPushControl", "sender"],
    ["users", DOC],
    ["iosPushDevices", "uid", "==", recipientUid, undefined],
    ["webPushSubscriptions", "uid", "==", recipientUid, 1],
  ]);

  expect(inboxQueueIdOf({ userDocId: DOC, messageId: MID })).toBe(hash(MID));

  expect([...env.queue]).toStrictEqual([[hash(MID), {
    schema: 1,
    source: "inbox",
    kind,
    recipientUid,
    title,
    body: BODY,
    url: "/inbox",
    status: "pending",
    createdAt: "ts",
    expireAt: new Date(NOW + config.WEB_PUSH_QUEUE_RETENTION_MS),
  }]]);

  expect(env.logger.info.mock.calls).toEqual([
    ["[inboxPush]", { category: kind.slice(6), outcome: "queued", reason: "" }],
  ]);
});

test("整理信入列為 inbox_digest，標題固定", async () => {
  const env = setup();

  await env.run({ ...MAIL, type: "activity" }, "ned_x");

  expect(env.queue.get(hash("ned_x"))).toMatchObject({
    source: "inbox", kind: "inbox_digest", title: "今天的新活動", body: BODY,
  });
});

test.each([
  { queueId: "a".repeat(31), kind: "signup" },
  { queueId: "A".repeat(32), kind: "signup" },
  { queueId: ["a".repeat(32)], kind: "signup" },
  { queueId: "a".repeat(32), kind: "inbox_signup" },
])("無效記號走一般信，標題依設定截斷 %j", async (push) => {
  const env = setup({
    settings: { ...config, WEB_PUSH_TITLE_MAX: 3 },
  });

  await env.run({ ...MAIL, push });

  expect(env.queue.get(hash(MID))).toMatchObject({
    source: "inbox",
    kind: "inbox_system",
    title: "你有一",
  });
  expect(env.reads).toHaveLength(4);
});

test.each([6, "already-exists"])("同一事件重送 %s", async (duplicate) => {
  const env = setup({ duplicate });

  await env.run();
  await env.run();

  expect(env.queue.size).toBe(1);
  expect(env.create).toHaveBeenCalledTimes(2);
  expect(env.logger.info.mock.calls.map(([, result]) => result.reason))
    .toEqual(["", "deduped"]);
  expect(env.logger.error).not.toHaveBeenCalled();
});

test.each([
  ["佇列先", "signup", 1, 0, 0, ["deduped"]],
  ["觸發器先", "promoted", 0, 1, 0, [""]],
  ["入列失敗", "removed", 0, 0, 1, [""]],
  ["觸發器重送", "cancelled", 0, 1, 0, ["", "deduped"]],
])("報名共用同一鍵，%s", async (order, kind, queued, deduped, failed, reasons) => {
  const env = setup({ devices: [{ usable: true }], subs: [] });

  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let mail;
  let directId;

  // 刻意不傳 requestId，驗證兩條路共用同一次產生的隨機值。
  const pending = dispatchRegistrationNotices("cancelRegistration", [{
    kind,
    recipientUid: UID,
    title: TITLE,
    body: MAIL.body,
    appBody: "原短內文",
  }], {
    cancelledRegs: 0,
    promotedRegs: 0,
  }, {
    now: () => NOW,
    serverTimestamp: () => "ts",
    logger: { info: jest.fn(), warn: jest.fn() },

    createQueueDoc: async (id, data) => {
      directId = id;
      if (order === "入列失敗") throw new Error("入列失敗");
      if (order !== "佇列先") await gate;
      await env.create(id, data);
    },

    writeInboxNotification: async (input) => {
      mail = {
        ...MAIL,
        title: input.title,
        type: input.category,
        push: input.push,
      };
    },
  }, { eventId: MAIL.eventId });

  await Promise.resolve();

  expect(directId).toMatch(/^[0-9a-f]{32}$/);
  expect(mail.push).toStrictEqual({ queueId: directId, kind });

  await env.run(mail);
  if (order === "觸發器重送") await env.run(mail);

  release();

  expect(await pending).toMatchObject({
    pushQueued: queued,
    pushDeduped: deduped,
    pushFailed: failed,
    inboxFailed: 0,
  });

  expect(env.reads).toEqual(reasons.flatMap(() => [
    ["webPushControl", "sender"],
    ["users", DOC],
  ]));

  expect(env.logger.info.mock.calls.map(([, result]) => result.reason))
    .toEqual(reasons);

  expect([...env.queue]).toStrictEqual([[directId, {
    schema: 1,
    source: "registration",
    kind,
    recipientUid: UID,
    title: TITLE,
    body: queued ? MAIL.body : BODY,
    appBody: queued ? "原短內文" : BODY,
    url: "/inbox",
    status: "pending",
    createdAt: "ts",
    expireAt: new Date(NOW + config.WEB_PUSH_QUEUE_RETENTION_MS),
  }]]);
});
