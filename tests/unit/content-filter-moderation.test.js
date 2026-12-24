"use strict";

// 留言／回覆的事後處理、通知銜接、作者自刪清理與還原。詞庫一律用假詞：甲乙丙＝一級、戊己＝二級。

const { createContentFilterSource } = require("../../functions/content-filter-words");
const {
  createContentModerator,
  createOnEventReplyCreatedHandler,
  createOnModeratedContentUpdatedHandler,
  contentHash,
  ORIGINAL_RETENTION_MS,
} = require("../../functions/content-filter-moderation");
const { createRestoreModeratedContentHandler } = require("../../functions/content-filter-restore");
const { createOnEventCommentCreatedHandler } = require("../../functions/event-comment-notify");
const { buildTargetKey, reportTargetId } = require("../../functions/moderation-core");
const { maskUid } = require("../../functions/notification-fields");
const { FakeDb, FieldValue, Timestamp, FakeHttpsError } = require("./moderation-fake-db");

const L1 = "甲乙丙";
const L2 = "戊己";
const NOW = Date.UTC(2027, 1, 1, 2, 0);
const AUTHOR = "authorUid01";
const HOST = "hostUid0001";
const SUPER = "superUid001";
const EVENT = "evDoc01";
const COMMENT_PATH = `events/${EVENT}/comments/c1`;
const REPLY_PATH = `${COMMENT_PATH}/replies/r1`;
const TARGET = reportTargetId(buildTargetKey("comment", { eventId: EVENT, commentId: "c1" }));
const REPLY_TARGET = reportTargetId(buildTargetKey("reply", { eventId: EVENT, commentId: "c1", replyId: "r1" }));
const ORIGINAL = `moderationOriginals/${TARGET}`;
const ITEM = `reportTargets/${TARGET}`;

const commentData = (body, extra = {}) => ({
  eventId: "ce_1", authorUid: AUTHOR, authorName: "小明", body, visibility: "public", deleted: false,
  createdAt: Timestamp.fromMillis(NOW), updatedAt: Timestamp.fromMillis(NOW), ...extra,
});

function seed({ config = { contentFilterMode: "enforce" }, body = `前${L1}後`, extra = {} } = {}) {
  return {
    ...(config ? { "moderationConfig/runtime": config } : {}),
    "moderationWords/level1": { version: 1, zh: [L1], en: [], except: [] },
    "moderationWords/level2": { version: 1, zh: [L2], en: [], except: [] },
    [`events/${EVENT}`]: { id: "ce_1", title: "週六友誼賽", status: "open", creatorUid: HOST },
    [`users/${SUPER}`]: { role: "super_admin", uid: SUPER },
    [COMMENT_PATH]: commentData(body),
    ...extra,
  };
}

// 快照的建立時間；同代號重建出的文件是另一個值。
const CT1 = { seconds: 1800000000, nanoseconds: 123456000 };
const CT2 = { seconds: 1800000000, nanoseconds: 123457000 };

// 事後處理的日期下限（台灣時間）。
const ENFORCE_FROM = Date.parse("2027-01-15T00:00:00+08:00");

function setup(options = {}) {
  const db = new FakeDb(seed(options));
  for (const path of db.paths("events/")) if (path.includes("/comments/")) db.createTimes.set(path, CT1);
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const source = createContentFilterSource({ db, logger });
  const categorize = options.categorize === null ? undefined : (options.categorize || (() => "threat"));
  const moderator = createContentModerator({
    db, FieldValue, Timestamp, source, logger, now: () => options.nowMs ?? NOW, ...(categorize ? { categorize } : {}),
  });
  const run = (body, overrides = {}) => moderator.moderate({
    type: "comment", eventDocId: EVENT, commentId: "c1", data: commentData(body), createTime: CT1, ...overrides,
  });
  return { db, logger, source, moderator, run, store: () => Object.fromEntries(db.store) };
}

const inbox = (db, uid) => db.paths(`users/${uid}/inbox/`);

describe("一級", () => {
  test("保存原文、清空隱藏、建立待處理項目、通知作者與最高管理員", async () => {
    const t = setup();
    expect(await t.run(`前${L1}後`)).toEqual({ level: 1 });

    expect(t.db.data(COMMENT_PATH)).toMatchObject({
      deleted: true, deletedByUid: "system", moderationHidden: true, body: "", authorName: "小明", authorUid: AUTHOR,
    });
    const original = t.db.data(ORIGINAL);
    expect(original).toMatchObject({
      targetType: "comment", ids: { eventId: EVENT, commentId: "c1" }, authorUid: AUTHOR,
      level: 1, category: "threat", body: `前${L1}後`,
    });
    expect(original.expireAt.toMillis()).toBe(NOW + ORIGINAL_RETENTION_MS);
    expect(ORIGINAL_RETENTION_MS).toBe(180 * 24 * 60 * 60 * 1000);

    const item = t.db.data(ITEM);
    expect(item).toMatchObject({
      status: "open", count: 0, cycle: 1, targetType: "comment", reportedUid: AUTHOR,
      autoFilter: { level: 1, category: "threat", contentHash: contentHash(`前${L1}後`) },
    });
    expect(item.expireAt.toMillis()).toBe(NOW + 180 * 24 * 60 * 60 * 1000);
    // 待處理項目與通知都不帶原文或命中的詞。
    expect(JSON.stringify(item)).not.toContain(L1);
    expect(t.db.paths("reports/")).toEqual([]);

    const [authorPath] = inbox(t.db, AUTHOR);
    expect(t.db.data(authorPath).body).toBe("你在「週六友誼賽」的留言因違反使用規範已隱藏。如有疑問，請聯絡客服。");
    const [adminPath] = inbox(t.db, SUPER);
    expect(t.db.data(adminPath).meta).toEqual({ reportTargetId: TARGET });
    expect(JSON.stringify([t.db.data(authorPath), t.db.data(adminPath)])).not.toContain(L1);
    expect(JSON.stringify([t.logger.warn.mock.calls, t.logger.error.mock.calls])).not.toContain(L1);
  });

  test("同一事件重送（含同時 12 次）：只有一份原文、一個項目、各一封信", async () => {
    const t = setup();
    const results = await Promise.all(Array.from({ length: 12 }, () => t.run(`前${L1}後`)));
    expect(results).toEqual(Array(12).fill({ level: 1 }));
    expect(t.db.paths("moderationOriginals/")).toHaveLength(1);
    expect(t.db.data(ITEM)).toMatchObject({ count: 0, cycle: 1 });
    expect(inbox(t.db, AUTHOR)).toHaveLength(1);
    expect(inbox(t.db, SUPER)).toHaveLength(1);
    expect(t.db.paths("reportThrottle/").map((p) => t.db.data(p).notified)).toEqual([1]);
  });

  test("作者通知第一次沒寫成：重送時補發，項目與次數不重複", async () => {
    const t = setup();
    t.db.failNextCreate(`users/${AUTHOR}/inbox/`);
    await t.run(`前${L1}後`);
    expect(inbox(t.db, AUTHOR)).toEqual([]);
    await t.run(`前${L1}後`);
    expect(inbox(t.db, AUTHOR)).toHaveLength(1);
    expect(t.db.data(ITEM)).toMatchObject({ count: 0, cycle: 1 });
    expect(inbox(t.db, SUPER)).toHaveLength(1);
  });

  test("重送期間詞庫改版：仍沿用處理當時的級別，不放出通知", async () => {
    const t = setup();
    await t.run(`前${L1}後`);
    t.db.store.set("moderationWords/level1", { zh: [], en: [], except: [] });
    t.db.store.set("moderationWords/level2", { zh: [L1], en: [], except: [] });
    const later = createContentModerator({
      db: t.db, FieldValue, Timestamp, logger: t.logger, now: () => NOW, categorize: () => "threat",
      source: createContentFilterSource({ db: t.db, logger: t.logger }),
    });
    expect(await later.moderate({
      type: "comment", eventDocId: EVENT, commentId: "c1", data: commentData(`前${L1}後`), createTime: CT1,
    })).toEqual({ level: 1 });
  });

  test("併發 12 則不同留言：項目 12 個，管理員通知每日上限 10，且和使用者檢舉分開計", async () => {
    const extra = {};
    for (let i = 0; i < 12; i += 1) extra[`events/${EVENT}/comments/m${i}`] = commentData(L1);
    const t = setup({ extra });
    await Promise.all(Array.from({ length: 12 }, (_, i) => t.run(L1, { commentId: `m${i}` })));
    expect(t.db.paths("reportTargets/")).toHaveLength(12);
    expect(inbox(t.db, SUPER)).toHaveLength(10);
    const daily = t.db.paths("reportThrottle/");
    expect(daily).toEqual([expect.stringMatching(/^reportThrottle\/_filter-/)]);
  });

  test("使用者已檢舉中的項目：併在同一列，不加人數、不再通知", async () => {
    const t = setup({ extra: { [ITEM]: { status: "open", count: 2, cycle: 3, firstReportAt: Timestamp.fromMillis(NOW - 1000) } } });
    await t.run(`前${L1}後`);
    const item = t.db.data(ITEM);
    expect(item).toMatchObject({ count: 2, cycle: 3, autoFilter: { level: 1 } });
    expect(item.firstReportAt.toMillis()).toBe(NOW - 1000);
    expect(inbox(t.db, SUPER)).toEqual([]);
  });

  test("管理員已結案且內容沒變：不重開", async () => {
    const resolved = {
      status: "resolved", outcome: "dismissed", cycle: 1,
      autoFilter: { contentHash: contentHash(`前${L1}後`), contentCreateTime: { seconds: 1800000000, nanoseconds: 123456000 } },
    };
    const t = setup({ extra: { [ITEM]: resolved } });
    await t.run(`前${L1}後`);
    expect(t.db.data(ITEM)).toEqual(resolved);
    expect(inbox(t.db, SUPER)).toEqual([]);
  });

  test("作者在處理前自刪：不寫回、不建項目、不發信，仍要求不通知", async () => {
    const deleted = commentData("", { deleted: true, deletedByUid: AUTHOR, authorName: "" });
    const t = setup({ extra: { [COMMENT_PATH]: deleted } });
    const before = t.store();
    expect(await t.run(`前${L1}後`)).toEqual({ level: 1 });
    expect(t.store()).toEqual(before);
  });
});

describe("二級", () => {
  test("保存原文、等長遮字，不建項目、不發信", async () => {
    const t = setup({ body: `前${L2}後` });
    expect(await t.run(`前${L2}後`)).toEqual({ level: 2, maskedBody: "前＊＊後" });
    expect(t.db.data(COMMENT_PATH)).toMatchObject({ body: "前＊＊後", deleted: false });
    expect(t.db.data(COMMENT_PATH).updatedAt.toMillis()).toBe(NOW);
    expect(t.db.data(ORIGINAL)).toMatchObject({ level: 2, body: `前${L2}後`, maskedHash: contentHash("前＊＊後") });
    expect(t.db.data(ITEM)).toBeUndefined();
    expect(inbox(t.db, AUTHOR)).toEqual([]);
    expect(inbox(t.db, SUPER)).toEqual([]);
    // 重送回同樣結果、不再寫。
    const before = t.store();
    expect(await t.run(`前${L2}後`)).toEqual({ level: 2, maskedBody: "前＊＊後" });
    expect(t.store()).toEqual(before);
  });
});

describe("不動作的情況", () => {
  test.each([
    ["沒有設定", { config: null }],
    ["off", { config: { contentFilterMode: "off" } }],
    ["observe（紀錄屬 F4）", { config: { contentFilterMode: "observe" } }],
    ["值不對", { config: { contentFilterMode: "ENFORCE" } }],
    ["只開送出前擋下", { config: { contentFilterClientCheck: true } }],
  ])("%s：零寫入、不讀詞庫", async (_label, options) => {
    const t = setup(options);
    const before = t.store();
    const spy = jest.spyOn(t.source, "getLists");
    expect(await t.run(`前${L1}後`)).toBeNull();
    expect(t.store()).toEqual(before);
    expect(t.db.stats.transactions).toBe(0);
    expect(spy).not.toHaveBeenCalled();
  });

  test.each([
    ["詞庫空白", { "moderationWords/level1": { zh: [], en: [], except: [] }, "moderationWords/level2": { zh: [], en: [], except: [] } }],
    ["詞庫格式壞", { "moderationWords/level1": { zh: 1 }, "moderationWords/level2": { zh: 1 } }],
  ])("%s：放行", async (_label, extra) => {
    const t = setup({ extra });
    const before = t.store();
    expect(await t.run(`前${L1}後`)).toBeNull();
    expect(t.store()).toEqual(before);
  });

  test.each([`前${L1}後`, `前${L2}後`])("日期下限前 1 毫秒（%s）：enforce 也不動作、不存原文", async (body) => {
    const t = setup({ body, nowMs: ENFORCE_FROM - 1 });
    const before = t.store();
    expect(await t.run(body)).toBeNull();
    expect(t.store()).toEqual(before);
    expect(t.db.stats.transactions).toBe(0);
  });

  test.each([[`前${L1}後`, 1], [`前${L2}後`, 2]])("剛好到日期下限（%s）：照常處理", async (body, level) => {
    const t = setup({ body, nowMs: ENFORCE_FROM });
    expect(await t.run(body)).toMatchObject({ level });
    expect(t.db.data(ORIGINAL)).toMatchObject({ level, body });
  });

  test("交易失敗：回 null、內容不動、log 不含原文", async () => {
    const t = setup();
    t.db.failCommits = 99;
    const before = t.store();
    expect(await t.run(`前${L1}後`)).toBeNull();
    expect(t.store()).toEqual(before);
    expect(t.logger.warn).toHaveBeenCalled();
    expect(JSON.stringify(t.logger.warn.mock.calls)).not.toContain(L1);
  });
});

test("回覆：路徑與代號用回覆自己的", async () => {
  const t = setup({ extra: { [REPLY_PATH]: commentData(L1, { commentId: "c1" }) } });
  const handler = createOnEventReplyCreatedHandler({ moderate: t.moderator.moderate });
  await handler({
    params: { eventId: EVENT, commentId: "c1", replyId: "r1" },
    data: { data: () => commentData(L1), createTime: CT1 },
  });
  expect(t.db.data(REPLY_PATH)).toMatchObject({ deleted: true, moderationHidden: true, body: "" });
  expect(t.db.data(COMMENT_PATH).body).toBe(`前${L1}後`);
  expect(t.db.data(`moderationOriginals/${REPLY_TARGET}`)).toMatchObject({ targetType: "reply", contentCreateTime: CT1 });
  expect(t.db.data(`reportTargets/${REPLY_TARGET}`)).toMatchObject({ targetType: "reply" });
});

// ─── 和留言通知接在一起 ───

function notifySetup({ config, body, wired = true }) {
  const t = setup({ config, body });
  const enqueueLineFromServer = jest.fn(async () => ({ queued: true }));
  const handler = createOnEventCommentCreatedHandler({
    db: t.db,
    FieldValue,
    logger: t.logger,
    enqueueLineFromServer,
    resolveLineNotificationRecipient: async ({ uid }) => ({ targetUid: uid }),
    parseEventEndDateInTaipei: () => null,
    getAuthUidFromUserDoc: (found) => found.data.uid,
    maskUid,
    now: () => NOW,
    ...(wired ? { moderateContent: t.moderator.moderate } : {}),
  });
  t.db.store.set("eventCommentNotify/_config", {
    enabled: true, lineEnabled: true, adminLineEnabled: true,
    caps: { globalPerDay: 15, authorPerDay: 3, recipientPerDay: 6 },
  });
  const fire = () => handler({
    params: { eventId: EVENT, commentId: "c1" }, data: { data: () => commentData(body), createTime: CT1 },
  });
  return { ...t, fire, enqueueLineFromServer };
}

describe("留言通知銜接", () => {
  test("一級：主辦與管理員收不到新留言通知（站內信與 LINE 都沒有）", async () => {
    const t = notifySetup({ config: { contentFilterMode: "enforce" }, body: `前${L1}後` });
    await t.fire();
    expect(t.db.data(ORIGINAL).contentCreateTime).toEqual(CT1);
    expect(inbox(t.db, HOST)).toEqual([]);
    expect(inbox(t.db, SUPER).every((path) => path.includes("/inbox/flt_"))).toBe(true);
    expect(t.enqueueLineFromServer).not.toHaveBeenCalled();
    expect(t.db.paths("eventCommentNotify/")).toEqual(["eventCommentNotify/_config"]);
  });

  test("二級：通知用遮過的內文", async () => {
    const t = notifySetup({ config: { contentFilterMode: "enforce" }, body: `前${L2}後` });
    await t.fire();
    const sent = t.enqueueLineFromServer.mock.calls.map(([args]) => args.body);
    expect(sent.length).toBeGreaterThan(0);
    for (const body of [...sent, t.db.data(inbox(t.db, HOST)[0]).body]) {
      expect(body).toContain("前＊＊後");
      expect(body).not.toContain(L2);
    }
  });

  test.each([
    ["沒有設定", null],
    ["off", { contentFilterMode: "off" }],
  ])("關閉時（%s）讀寫與沒接處理逐筆相同，只多讀一次設定", async (_label, config) => {
    const run = async (wired) => {
      const t = notifySetup({ config, body: `前${L1}後`, wired });
      await t.fire();
      const store = JSON.parse(JSON.stringify(t.store()));
      // 設定文件只有接線那組會被讀，內容兩組相同。
      return { store, stats: { ...t.db.stats }, lines: t.enqueueLineFromServer.mock.calls };
    };
    const off = await run(false);
    const on = await run(true);
    expect(on.store).toEqual(off.store);
    expect(on.lines).toEqual(off.lines);
    expect(on.stats).toEqual({ ...off.stats, outside: off.stats.outside + 1 });
  });

  test("處理丟例外：照原樣通知", async () => {
    const t = setup({ config: null });
    const enqueueLineFromServer = jest.fn(async () => ({ queued: true }));
    const handler = createOnEventCommentCreatedHandler({
      db: t.db,
      FieldValue,
      logger: t.logger,
      enqueueLineFromServer,
      resolveLineNotificationRecipient: async () => ({}),
      parseEventEndDateInTaipei: () => null,
      getAuthUidFromUserDoc: (found) => found.data.uid,
      maskUid,
      now: () => NOW,
      moderateContent: async () => { throw new Error("boom"); },
    });
    await handler({ params: { eventId: EVENT, commentId: "c1" }, data: { data: () => commentData("哈囉") } });
    expect(inbox(t.db, HOST)).toHaveLength(1);
  });
});

// ─── 作者自刪 ───

describe("作者自刪時的原文清理", () => {
  async function prepared(body) {
    const t = setup({ body });
    await t.run(body);
    const handler = createOnModeratedContentUpdatedHandler({ db: t.db, logger: t.logger });
    const update = (before, after) => handler({
      params: { eventId: EVENT, commentId: "c1" },
      data: { before: { data: () => before }, after: { data: () => after, createTime: CT1 } },
    });
    return { ...t, update };
  }
  const live = commentData("x");
  const selfDeleted = commentData("", { deleted: true, deletedByUid: AUTHOR });

  test("二級原文一起刪", async () => {
    const t = await prepared(`前${L2}後`);
    await t.update(live, selfDeleted);
    expect(t.db.data(ORIGINAL)).toBeUndefined();
  });

  test("一級原文保留", async () => {
    const t = await prepared(`前${L1}後`);
    await t.update(live, selfDeleted);
    expect(t.db.data(ORIGINAL)).toMatchObject({ level: 1 });
  });

  test.each([
    ["管理者刪除", live, commentData("", { deleted: true, deletedByUid: HOST })],
    ["系統隱藏", live, commentData("", { deleted: true, deletedByUid: "system" })],
    ["按讚更新", live, commentData("x", { likeCount: 1 })],
    ["已刪除後的其他更新", selfDeleted, selfDeleted],
    ["建立事件", undefined, live],
    ["刪除事件", live, undefined],
  ])("%s：不讀不寫", async (_label, before, after) => {
    const t = await prepared(`前${L2}後`);
    const transactions = t.db.stats.transactions;
    await t.update(before, after);
    expect(t.db.stats.transactions).toBe(transactions);
    expect(t.db.data(ORIGINAL)).toBeDefined();
  });
});

// ─── 還原 ───

describe("還原", () => {
  function restoreSetup(t, { role = "super_admin", now = () => NOW } = {}) {
    const writeAuditEntry = jest.fn(async () => {});
    const handler = createRestoreModeratedContentHandler({
      db: t.db, HttpsError: FakeHttpsError, FieldValue, logger: t.logger, now,
      getCallerAccessContext: async () => ({ role }), writeAuditEntry,
    });
    const restore = (data = { reportTargetId: TARGET }) => handler({ auth: { uid: SUPER }, data });
    return { restore, writeAuditEntry };
  }

  async function moderated(body) {
    const t = setup({ body });
    const before = t.db.data(COMMENT_PATH);
    await t.run(body);
    return { ...t, before };
  }

  test.each([`前${L1}後`, `前${L2}後`])("%s：內文與原本相同、原文換成不含內文的標記", async (body) => {
    const t = await moderated(body);
    const r = restoreSetup(t);
    await expect(r.restore()).resolves.toEqual({ ok: true });
    const after = t.db.data(COMMENT_PATH);
    expect(after.body).toBe(body);
    expect(after.deleted).toBe(false);
    for (const key of ["deletedByUid", "deletedAt", "moderationHidden"]) expect(after).not.toHaveProperty(key);
    expect(Object.keys(after).sort()).toEqual(Object.keys(t.before).sort());
    const marker = t.db.data(ORIGINAL);
    expect(Object.keys(marker).sort()).toEqual([
      "authorUid", "contentCreateTime", "contentHash", "createdAt", "expireAt", "ids", "level", "restored", "restoredAt",
      "targetKey", "targetType",
    ]);
    expect(marker).toMatchObject({ restored: true, authorUid: AUTHOR, contentHash: contentHash(body) });
    expect(marker.expireAt.toMillis()).toBe(NOW + ORIGINAL_RETENTION_MS);
    expect(JSON.stringify(marker)).not.toContain(body);
    expect(r.writeAuditEntry).toHaveBeenCalledWith(expect.objectContaining({ action: "moderation_content_restore" }));
    expect(JSON.stringify(r.writeAuditEntry.mock.calls)).not.toContain(body);
  });

  test.each([`前${L1}後`, `前${L2}後`])("%s：還原後建立事件重送，不寫入、不改內容、不發通知", async (body) => {
    const t = await moderated(body);
    await restoreSetup(t).restore();
    // 即使先前的通知已不在，也不補發。
    for (const path of [...inbox(t.db, AUTHOR), ...inbox(t.db, SUPER)]) t.db.store.delete(path);
    const before = t.store();
    const results = await Promise.all(Array.from({ length: 12 }, () => t.run(body)));
    // level 1 代表呼叫端不發新留言通知。
    expect(results).toEqual(Array(12).fill({ level: 1 }));
    expect(t.store()).toEqual(before);
    expect(t.db.data(COMMENT_PATH).body).toBe(body);
  });

  test.each([`前${L1}後`, `前${L2}後`])("%s：還原過的再還原回沒有原文", async (body) => {
    const t = await moderated(body);
    const r = restoreSetup(t);
    await r.restore();
    const before = t.store();
    await expect(r.restore()).rejects.toMatchObject({ message: "RESTORE_NO_ORIGINAL" });
    expect(t.store()).toEqual(before);
  });

  test.each([`前${L1}後`, `前${L2}後`])("%s：還原後作者自刪，標記一起刪", async (body) => {
    const t = await moderated(body);
    await restoreSetup(t).restore();
    const handler = createOnModeratedContentUpdatedHandler({ db: t.db, logger: t.logger });
    await handler({
      params: { eventId: EVENT, commentId: "c1" },
      data: {
        before: { data: () => commentData(body) },
        after: { data: () => commentData("", { deleted: true, deletedByUid: AUTHOR }), createTime: CT1 },
      },
    });
    expect(t.db.data(ORIGINAL)).toBeUndefined();
  });

  test("同時 12 次只成功一次", async () => {
    const t = await moderated(`前${L1}後`);
    const r = restoreSetup(t);
    const results = await Promise.allSettled(Array.from({ length: 12 }, () => r.restore()));
    expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(r.writeAuditEntry).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["作者已自刪（遮字後）", `前${L2}後`, { deleted: true, deletedByUid: AUTHOR, body: "", authorName: "" }],
    ["帳號刪除已清掉作者", `前${L1}後`, { authorName: "" }],
    ["管理者刪掉遮過的留言", `前${L2}後`, { deleted: true, deletedByUid: HOST }],
    ["內文被改過", `前${L2}後`, { body: "別的內容" }],
  ])("%s：不可還原、零寫入", async (_label, body, patch) => {
    const t = await moderated(body);
    t.db.store.set(COMMENT_PATH, { ...t.db.store.get(COMMENT_PATH), ...patch });
    const before = t.store();
    await expect(restoreSetup(t).restore()).rejects.toMatchObject({ message: "RESTORE_CONTENT_CHANGED" });
    expect(t.store()).toEqual(before);
  });

  test("留言已被移除、原文不存在或過期：拒絕", async () => {
    const gone = await moderated(`前${L1}後`);
    gone.db.store.delete(COMMENT_PATH);
    await expect(restoreSetup(gone).restore()).rejects.toMatchObject({ message: "RESTORE_CONTENT_CHANGED" });

    const none = setup();
    await expect(restoreSetup(none).restore()).rejects.toMatchObject({ message: "RESTORE_NO_ORIGINAL" });

    const expired = await moderated(`前${L1}後`);
    await expect(restoreSetup(expired, { now: () => NOW + ORIGINAL_RETENTION_MS }).restore())
      .rejects.toMatchObject({ message: "RESTORE_NO_ORIGINAL" });
  });

  test.each(["admin", "user", undefined])("角色 %s：拒絕", async (role) => {
    const t = await moderated(`前${L1}後`);
    const before = t.store();
    const r = restoreSetup(t, { role: role || "" });
    await expect(r.restore()).rejects.toMatchObject({ code: "permission-denied" });
    expect(t.store()).toEqual(before);
  });

  test.each([undefined, {}, { reportTargetId: "x" }, { reportTargetId: TARGET, extra: 1 }])("輸入 %j：拒絕", async (data) => {
    const t = setup();
    const handler = createRestoreModeratedContentHandler({
      db: t.db, HttpsError: FakeHttpsError, FieldValue, logger: t.logger,
      getCallerAccessContext: async () => ({ role: "super_admin" }), writeAuditEntry: async () => {},
    });
    await expect(handler({ auth: { uid: SUPER }, data })).rejects.toMatchObject({ message: "RESTORE_INVALID" });
  });
});

// ─── 分類 ───

describe("分類", () => {
  const words = (extra1 = {}, extra2 = {}) => ({
    "moderationWords/level1": { version: 1, zh: [L1], en: [], except: [], ...extra1 },
    "moderationWords/level2": { version: 1, zh: [L2], en: [], except: [], ...extra2 },
  });

  test.each([
    ["一級", `前${L1}後`, words({ categories: { drugs: [L1] } }), "drugs"],
    ["二級", `前${L2}後`, words({}, { categories: { insult: [L2] } }), "insult"],
  ])("%s：用詞庫的分類", async (_label, body, extra, expected) => {
    const t = setup({ body, extra, categorize: null });
    await t.run(body);
    expect(t.db.data(ORIGINAL).category).toBe(expected);
  });

  test.each([
    ["沒有分類欄位", undefined],
    ["認不得的分類鍵", { not_a_key: [L1] }],
    ["分類欄位格式不對", "drugs"],
    ["分類內容格式不對", { drugs: "x" }],
    ["詞沒被分到類", { drugs: ["別的詞"] }],
  ])("%s：照常處理，記 uncategorized", async (_label, categories) => {
    const t = setup({ extra: words(categories === undefined ? {} : { categories }), categorize: null });
    expect(await t.run(`前${L1}後`)).toEqual({ level: 1 });
    expect(t.db.data(ORIGINAL).category).toBe("uncategorized");
    expect(t.db.data(ITEM).autoFilter.category).toBe("uncategorized");
    expect(t.db.data(COMMENT_PATH)).toMatchObject({ deleted: true, body: "" });
  });

  test.each([
    ["丟例外", () => { throw new Error("boom"); }],
    ["回空值", () => null],
    ["回不認得的值", () => "test"],
  ])("categorize %s：照常處理，記 uncategorized", async (_label, categorize) => {
    for (const [body, level] of [[`前${L1}後`, 1], [`前${L2}後`, 2]]) {
      const t = setup({ body, categorize });
      expect(await t.run(body)).toMatchObject({ level });
      expect(t.db.data(ORIGINAL).category).toBe("uncategorized");
    }
  });
});

// ─── 還原後的待處理項目 ───

describe("還原後的待處理項目", () => {
  const restore = (t) => createRestoreModeratedContentHandler({
    db: t.db, HttpsError: FakeHttpsError, FieldValue, logger: t.logger, now: () => NOW,
    getCallerAccessContext: async () => ({ role: "super_admin" }), writeAuditEntry: async () => {},
  })({ auth: { uid: SUPER }, data: { reportTargetId: TARGET } });

  test("項目維持 open，只記還原時間與輪次", async () => {
    const t = setup();
    await t.run(`前${L1}後`);
    const before = t.db.data(ITEM);
    await restore(t);
    const after = t.db.data(ITEM);
    expect(after).toMatchObject({ status: "open", cycle: 1, count: before.count, contentRestoredCycle: 1 });
    expect(after.contentRestoredAt).toBeDefined();
    expect(after.autoFilter).toEqual(before.autoFilter);
  });

  test("沒有待處理項目的遮字還原：不建立項目", async () => {
    const t = setup({ body: `前${L2}後` });
    await t.run(`前${L2}後`);
    await restore(t);
    expect(t.db.paths("reportTargets/")).toEqual([]);
  });
});

// ─── 同代號重建 ───

describe("同代號、同內文重建的文件", () => {
  const ARCHIVE = `moderationOriginals/${TARGET}-${CT1.seconds}-${CT1.nanoseconds}`;
  const selfDeleted = commentData("", { deleted: true, deletedByUid: AUTHOR });

  function rebuild(t, body, createTime = CT2) {
    t.db.store.set(COMMENT_PATH, commentData(body));
    t.db.createTimes.set(COMMENT_PATH, createTime);
  }
  const restore = (t) => createRestoreModeratedContentHandler({
    db: t.db, HttpsError: FakeHttpsError, FieldValue, logger: t.logger, now: () => NOW,
    getCallerAccessContext: async () => ({ role: "super_admin" }), writeAuditEntry: async () => {},
  })({ auth: { uid: SUPER }, data: { reportTargetId: TARGET } });
  const cleanup = (t, createTime) => createOnModeratedContentUpdatedHandler({ db: t.db, logger: t.logger })({
    params: { eventId: EVENT, commentId: "c1" },
    data: { before: { data: () => commentData("x") }, after: { data: () => selfDeleted, createTime } },
  });

  test("重新處理：前一份原文另存、項目重開、作者與管理員重新通知", async () => {
    const t = setup();
    await t.run(`前${L1}後`);
    t.db.store.set(ITEM, { ...t.db.store.get(ITEM), status: "resolved", outcome: "content_removed" });
    rebuild(t, `前${L1}後`);
    expect(await t.run(`前${L1}後`, { createTime: CT2 })).toEqual({ level: 1 });
    expect(t.db.data(COMMENT_PATH)).toMatchObject({ deleted: true, moderationHidden: true, body: "" });
    expect(t.db.data(ORIGINAL).contentCreateTime).toEqual(CT2);
    expect(t.db.data(ARCHIVE)).toMatchObject({ level: 1, body: `前${L1}後`, contentCreateTime: CT1 });
    expect(t.db.data(ITEM)).toMatchObject({ status: "open", cycle: 2, autoFilter: { contentCreateTime: CT2 } });
    expect(inbox(t.db, AUTHOR)).toHaveLength(2);
    expect(inbox(t.db, SUPER)).toHaveLength(2);
    // 新這一份的重送仍只處理一次。
    const before = t.store();
    const results = await Promise.all(Array.from({ length: 12 }, () => t.run(`前${L1}後`, { createTime: CT2 })));
    expect(results).toEqual(Array(12).fill({ level: 1 }));
    expect(t.store()).toEqual(before);
  });

  test.each([`前${L1}後`, `前${L2}後`])("%s：還原後重建要重新處理", async (body) => {
    const t = setup({ body });
    await t.run(body);
    await restore(t);
    rebuild(t, body);
    await t.run(body, { createTime: CT2 });
    expect(t.db.data(COMMENT_PATH).body).not.toBe(body);
    expect(t.db.data(ORIGINAL)).toMatchObject({ body, contentCreateTime: CT2 });
    expect(t.db.data(ORIGINAL)).not.toHaveProperty("restored");
    // 還原標記沒有內文，不另存。
    expect(t.db.paths("moderationOriginals/")).toHaveLength(1);
  });

  test("沒結案的項目：前一份的還原紀錄不沿用", async () => {
    const t = setup();
    await t.run(`前${L1}後`);
    await restore(t);
    rebuild(t, `前${L1}後`);
    await t.run(`前${L1}後`, { createTime: CT2 });
    const item = t.db.data(ITEM);
    expect(item).toMatchObject({ status: "open", cycle: 1, count: 0 });
    expect(item).not.toHaveProperty("contentRestoredAt");
    expect(item).not.toHaveProperty("contentRestoredCycle");
  });

  test("前一份的事件晚到：不套到重建出的文件", async () => {
    const t = setup();
    rebuild(t, `前${L1}後`);
    const before = t.store();
    await t.run(`前${L1}後`);
    expect(t.store()).toEqual(before);
    // 只記固定原因代碼與內容類型。
    expect(t.logger.warn.mock.calls).toEqual([
      ["[contentModeration] skipped", { reason: "create_time_mismatch", type: "comment" }],
    ]);
  });

  test.each([
    ["內文已不同", { body: "別的內容" }],
    ["已刪除", { deleted: true, body: "" }],
  ])("%s 造成的略過不記警告", async (_label, patch) => {
    const t = setup();
    t.db.store.set(COMMENT_PATH, { ...t.db.store.get(COMMENT_PATH), ...patch });
    t.db.createTimes.set(COMMENT_PATH, CT2);
    await t.run(`前${L1}後`);
    expect(t.logger.warn).not.toHaveBeenCalled();
  });

  test.each([`前${L2}後`, `前${L1}後`])("%s：重建成系統留下的樣子，不能用前一份原文還原", async (body) => {
    const t = setup({ body });
    await t.run(body);
    t.db.createTimes.set(COMMENT_PATH, CT2);
    const before = t.store();
    await expect(restore(t)).rejects.toMatchObject({ message: "RESTORE_CONTENT_CHANGED" });
    expect(t.store()).toEqual(before);
  });

  test("原文沒有記建立時間：重送當新內容、不能還原、自刪不清", async () => {
    const t = setup({ body: `前${L2}後` });
    await t.run(`前${L2}後`);
    const { contentCreateTime, ...legacy } = t.db.store.get(ORIGINAL);
    t.db.store.set(ORIGINAL, legacy);
    await expect(restore(t)).rejects.toMatchObject({ message: "RESTORE_CONTENT_CHANGED" });
    await cleanup(t, CT1);
    expect(t.db.data(ORIGINAL)).toBeDefined();
    rebuild(t, `前${L2}後`, CT1);
    await t.run(`前${L2}後`);
    expect(t.db.data(COMMENT_PATH).body).toBe("前＊＊後");
    expect(t.db.data(ORIGINAL).contentCreateTime).toEqual(CT1);
  });

  test("重建那一份自刪：不清前一份的原文", async () => {
    const t = setup({ body: `前${L2}後` });
    await t.run(`前${L2}後`);
    await cleanup(t, CT2);
    expect(t.db.data(ORIGINAL)).toBeDefined();
  });

  test("前一份的清理晚到：只清另存的那一份", async () => {
    const t = setup({ body: `前${L2}後` });
    await t.run(`前${L2}後`);
    rebuild(t, `後${L2}前`);
    await t.run(`後${L2}前`, { createTime: CT2 });
    await cleanup(t, CT1);
    expect(t.db.data(ARCHIVE)).toBeUndefined();
    expect(t.db.data(ORIGINAL)).toMatchObject({ contentCreateTime: CT2 });
  });
});
