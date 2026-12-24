"use strict";

// 接線後的一對一私訊送出與編輯（讀 index.js 原始碼執行）。詞庫用假詞：甲乙丙＝一級、戊己＝二級。

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { createMemoryFirestore, loadSendPrivateMessage, TestHttpsError } = require("./send-private-message-harness");
const { createContentGate } = require("../../functions/content-filter-gate");
const { createContentFilterSource } = require("../../functions/content-filter-words");

const UID_A = `U${"a".repeat(32)}`;
const UID_B = `U${"b".repeat(32)}`;

function gate(on) {
  const docs = {
    "moderationWords/level1": { zh: ["甲乙丙"], en: [], except: [] },
    "moderationWords/level2": { zh: ["戊己"], en: [], except: [] },
    ...(on ? { "moderationConfig/runtime": { contentFilterClientCheck: true } } : {}),
  };
  const db = { collection: (c) => ({ doc: (d) => ({ get: async () => ({ exists: !!docs[`${c}/${d}`], data: () => docs[`${c}/${d}`] }) }) }) };
  const logger = { warn: () => {} };
  return createContentGate({ source: createContentFilterSource({ db, logger }), logger });
}

function seeded() {
  const db = createMemoryFirestore();
  db.seed(`users/${UID_A}`, { uid: UID_A, displayName: "A", role: "admin" });
  db.seed(`users/${UID_B}`, { uid: UID_B, displayName: "B", role: "user" });
  return db;
}

const request = (body, extra = {}) => ({ auth: { uid: UID_A }, data: { toUid: UID_B, body, ...extra } });
const snapshot = (db) => JSON.stringify([...db._docs.keys()].sort().map((key) => [key, db.get(key)]));

test("一級：同時 12 次都擋下，零寫入、不扣額度", async () => {
  const db = seeded();
  const handler = loadSendPrivateMessage(db, { contentGate: gate(true) });
  const before = snapshot(db);
  const results = await Promise.allSettled(Array.from({ length: 12 }, () => handler(request("前甲乙丙後"))));
  expect(results.map((r) => r.reason?.details?.code)).toEqual(Array(12).fill("CONTENT_BLOCKED"));
  expect(snapshot(db)).toBe(before);
});

test("二級放行", async () => {
  const handler = loadSendPrivateMessage(seeded(), { contentGate: gate(true) });
  await expect(handler(request("前戊己後"))).resolves.toMatchObject({ ok: true });
});

test("關閉時寫入與沒接檢查相同", async () => {
  const run = async (contentGate) => {
    const db = seeded();
    const handler = loadSendPrivateMessage(db, contentGate ? { contentGate } : {});
    await handler(request("前甲乙丙後", { clientMsgId: "client_000001" }));
    return { docs: snapshot(db).replace(/pmlog_\d+_\w+/g, "log"), reads: db.readCount };
  };
  expect(await run(gate(false))).toEqual(await run(null));
});

test("開啟前已送出的訊息重送仍回 deduped", async () => {
  const db = seeded();
  const data = request("前甲乙丙後", { clientMsgId: "client_000002" });
  await loadSendPrivateMessage(db)(data);
  await expect(loadSendPrivateMessage(db, { contentGate: gate(true) })(data)).resolves.toMatchObject({ deduped: true });
});

test.each([["一級", "前甲乙丙後", false], ["二級", "前戊己後", true]])("編輯 %s", async (_label, body, allowed) => {
  const db = seeded();
  const sent = await loadSendPrivateMessage(db)(request("哈囉"));
  const source = fs.readFileSync(path.join(__dirname, "../../functions/index.js"), "utf8").replace(/\r\n/g, "\n");
  const slice = source.slice(source.indexOf("async function pmUpdateOwnMessage"), source.indexOf("exports.editPrivateMessage"));
  const sandbox = {
    db,
    HttpsError: TestHttpsError,
    contentGate: gate(true),
    Timestamp: { fromDate: (date) => date.getTime() },
    FieldValue: { delete: () => ({ __pmFieldDelete: true }) },
    pmAssertLineUid: (value) => value,
    pmAssertConversationParticipant: () => ({}),
    pmOtherParticipant: () => UID_B,
    pmBuildConversationId: () => sent.conversationId,
    pmString: (value) => String(value || "").trim(),
    pmMessagePreview: (value) => value,
    pmServerTimestampIso: () => "iso",
    pmRetentionTimestamp: () => 0,
    pmRunPrivateMessageTransaction: (_n, _c, fn) => db.runTransaction(fn),
    PM_MAX_BODY_LENGTH: 300,
  };
  vm.runInNewContext(`${slice}\nthis.update = pmUpdateOwnMessage;`, sandbox);
  const before = snapshot(db);
  const edit = sandbox.update({ auth: { uid: UID_A }, data: { conversationId: sent.conversationId, messageId: sent.messageId, body } }, "edit");
  if (allowed) {
    await expect(edit).resolves.toMatchObject({ status: "edited" });
  } else {
    await expect(edit).rejects.toMatchObject({ details: { code: "CONTENT_BLOCKED" } });
    expect(snapshot(db)).toBe(before);
  }
});

describe("index.js 接線", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../functions/index.js"), "utf8").replace(/\r\n/g, "\n");
  const block = (from, to) => {
    const start = source.indexOf(from);
    expect(start).toBeGreaterThan(-1);
    return source.slice(start, source.indexOf(to, start));
  };

  test("群組與建立俱樂部拿到同一個檢查", () => {
    expect(block("const PM_GROUP_DEPS = {", "};")).toMatch(/\bcontentGate,/);
    expect(block("exports.createUserTeam = ", ";\n")).toMatch(/\bcontentGate\b/);
  });

  test("留言、回覆的建立與更新觸發", () => {
    expect(block("exports.onEventCommentCreated = ", "\n);")).toContain("moderateContent: contentModerator.moderate,");
    expect(block("exports.onEventReplyCreated = ", "\n);")).toContain("moderate: contentModerator.moderate");
    for (const name of ["onEventCommentWritten", "onEventReplyWritten"]) {
      expect(block(`exports.${name} = `, "\n);")).toContain("createOnModeratedContentUpdatedHandler");
    }
  });

  test("兩支管理函式與稽核白名單", () => {
    expect(source).toContain("exports.saveModerationWords = createSaveModerationWordsCallable(");
    expect(source).toContain("exports.restoreModeratedContent = createRestoreModeratedContentCallable(");
    const actions = block("const SERVER_ONLY_AUDIT_ACTIONS = ", "]);");
    for (const action of ["moderation_words_update", "moderation_content_restore"]) expect(actions).toContain(action);
    const metaKeys = block("const ALLOWED_AUDIT_META_KEYS = ", "]);");
    for (const key of ["reportTargetId", "level", "version", "addedCount", "removedCount"]) {
      expect(metaKeys).toContain(`"${key}"`);
    }
  });
});
