"use strict";

// 送出前擋下（群組、建立俱樂部、檢查本身）。詞庫一律用假詞：甲乙丙＝一級、戊己＝二級。

const { createContentGate } = require("../../functions/content-filter-gate");
const { createContentFilterSource } = require("../../functions/content-filter-words");
const pmGroup = require("../../functions/pm-group");
const { createUserTeamHandler } = require("../../functions/user-team-create");
const { FakeDb, FieldValue, Timestamp, FakeHttpsError } = require("./pm-group-fake-db");

const L1 = "甲乙丙";
const L2 = "戊己";
const BLOCKED_1 = { code: "failed-precondition", message: "這則內容無法送出。", details: { code: "CONTENT_BLOCKED" } };
const BLOCKED_2 = { code: "failed-precondition", message: "內容含有不適當的字詞，請修改後再送出。", details: { code: "CONTENT_REVISE" } };

const WORDS = {
  "moderationWords/level1": { version: 1, zh: [L1], en: [], except: [] },
  "moderationWords/level2": { version: 1, zh: [L2], en: [], except: [] },
};
const ON = { contentFilterClientCheck: true };

// 詞庫與開關用獨立的計數替身，動作本身的資料庫統計就能和沒接檢查時逐項比較。
function filterSetup(config = ON, { failing = [], words = WORDS } = {}) {
  const docs = { ...words, ...(config ? { "moderationConfig/runtime": config } : {}) };
  const reads = [];
  const db = {
    collection: (name) => ({
      doc: (id) => ({
        get: async () => {
          const path = `${name}/${id}`;
          reads.push(path);
          if (failing.includes(path)) throw Object.assign(new Error("boom"), { code: 14 });
          return { exists: docs[path] !== undefined, data: () => docs[path] };
        },
      }),
    }),
  };
  const logger = { warn: jest.fn() };
  const source = createContentFilterSource({ db, logger });
  return { gate: createContentGate({ source, logger }), reads, logger };
}

describe("檢查本身", () => {
  test.each([
    [`前${L1}後`, false, BLOCKED_1],
    [`前${L1}後`, true, BLOCKED_1],
    [`前${L2}後`, false, null],
    [`前${L2}後`, true, BLOCKED_2],
    ["今天天氣很好", true, null],
  ])("%s rejectLevel2=%s", async (text, rejectLevel2, expected) => {
    expect(await filterSetup().gate.screen([text], { rejectLevel2 })).toEqual(expected);
  });

  test("多段文字分開比對，不跨段相接；任一段一級優先", async () => {
    const { gate } = filterSetup();
    expect(await gate.screen(["甲乙", "丙丁"], { rejectLevel2: true })).toBeNull();
    expect(await gate.screen([L2, L1], { rejectLevel2: true })).toEqual(BLOCKED_1);
  });

  test.each([
    ["沒有設定文件", null],
    ["沒有欄位", {}],
    ["明確關閉", { contentFilterClientCheck: false }],
    ["值不是布林", { contentFilterClientCheck: "true" }],
    ["只開事後處理", { contentFilterMode: "enforce" }],
  ])("%s：放行，且只讀設定、不讀詞庫", async (_label, config) => {
    const t = filterSetup(config);
    expect(await t.gate.screen([L1], { rejectLevel2: true })).toBeNull();
    expect(t.reads).toEqual(["moderationConfig/runtime"]);
  });

  test.each([
    ["設定讀取失敗", { failing: ["moderationConfig/runtime"] }],
    ["詞庫讀取失敗", { failing: ["moderationWords/level1", "moderationWords/level2"] }],
    ["詞庫格式壞掉", { words: { "moderationWords/level1": { zh: 1 }, "moderationWords/level2": { zh: "x" } } }],
  ])("%s：放行", async (_label, options) => {
    expect(await filterSetup(ON, options).gate.screen([L1], { rejectLevel2: true })).toBeNull();
  });

  test("比對丟例外也放行", async () => {
    const logger = { warn: jest.fn() };
    const gate = createContentGate({
      source: { getSettings: async () => { throw new Error("x"); } },
      logger,
    });
    expect(await gate.screen([L1])).toBeNull();
    expect(logger.warn).toHaveBeenCalled();
  });

  test("擋下時不記 log", async () => {
    const t = filterSetup();
    await t.gate.screen([L1]);
    expect(t.logger.warn).not.toHaveBeenCalled();
  });
});

// ─── 群組 ───

const uid = (n) => `U${String(n).padStart(2, "0")}${"a".repeat(30)}`;
const OWNER = uid(1);
const MEMBER = uid(2);
const NOW_MS = Date.UTC(2026, 11, 24, 2, 0);

function groupDeps(db, contentGate) {
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  const pmWriteAuditLog = jest.fn(async () => {});
  const deps = {
    db,
    FieldValue,
    Timestamp,
    HttpsError: FakeHttpsError,
    logger,
    onCall: (_options, handler) => handler,
    pmWriteAuditLog,
    pmNormalizeRole: () => "user",
    pmTaipeiDateKey: () => "2026-12-24",
    pmDisplayName: (data) => data.name,
    pmPictureUrl: () => "",
    pmMessagePreview: (body) => body.slice(0, 80),
    pmRetentionTimestamp: () => Timestamp.fromMillis(NOW_MS),
    ...(contentGate ? { contentGate } : {}),
  };
  return { handler: pmGroup.createPmGroupActionCallable(deps), pmWriteAuditLog, logger };
}

const groupSeed = () => ({
  "siteConfig/privateMessage": { allowPmGroups: true },
  [`users/${OWNER}`]: { name: "Owner", role: "user" },
  [`users/${MEMBER}`]: { name: "Member", role: "user" },
  [`socialGraph/${OWNER}`]: { entries: { [MEMBER]: { fr: true } } },
});

const call = (handler, data) => handler({ auth: { uid: OWNER }, data });
const createData = (name, op = "op_000001") => ({ action: "create", name, memberUids: [MEMBER], clientOpId: op });

// 先在沒接檢查的情況建好一個群組，回傳可重複使用的初始資料。
async function seededGroup() {
  const db = new FakeDb(groupSeed());
  const { handler } = groupDeps(db);
  const { groupId } = await call(handler, createData("測試群"));
  const sent = await call(handler, { action: "send", groupId, body: "哈囉", clientMsgId: "msg_000001" });
  // 讓編輯不被「已讀」擋下：擁有者自己的已讀不算。
  return { seed: Object.fromEntries(db.store), groupId, messageId: sent.messageId };
}

const writeStats = (db) => ({
  txSets: db.stats.txSets, txUpdates: db.stats.txUpdates, txDeletes: db.stats.txDeletes, txCreates: db.stats.txCreates,
});

describe("群組：擋下時沒有任何寫入與稽核", () => {
  test.each([
    ["建立（一級名稱）", () => createData(`${L1}群`, "op_000002"), BLOCKED_1],
    ["建立（二級名稱）", () => createData(`${L2}群`, "op_000002"), BLOCKED_2],
    ["改名（一級）", (g) => ({ action: "rename", groupId: g, name: L1 }), BLOCKED_1],
    ["改名（二級）", (g) => ({ action: "rename", groupId: g, name: L2 }), BLOCKED_2],
    ["傳訊（一級）", (g) => ({ action: "send", groupId: g, body: L1, clientMsgId: "msg_000002" }), BLOCKED_1],
    ["編輯（一級）", (g, m) => ({ action: "edit", groupId: g, messageId: m, body: L1 }), BLOCKED_1],
  ])("%s", async (_label, data, expected) => {
    const base = await seededGroup();
    const db = new FakeDb(base.seed);
    const { handler, pmWriteAuditLog } = groupDeps(db, filterSetup().gate);
    const before = Object.fromEntries(db.store);

    await expect(call(handler, data(base.groupId, base.messageId))).rejects.toMatchObject(expected);

    expect(Object.fromEntries(db.store)).toEqual(before);
    expect(writeStats(db)).toEqual({ txSets: 0, txUpdates: 0, txDeletes: 0, txCreates: 0 });
    expect(db.stats.outside).toBe(0);
    expect(pmWriteAuditLog).not.toHaveBeenCalled();
  });

  test.each([
    ["傳訊", (g) => ({ action: "send", groupId: g, body: L2, clientMsgId: "msg_000002" })],
    ["編輯", (g, m) => ({ action: "edit", groupId: g, messageId: m, body: L2 })],
  ])("二級訊息放行：%s", async (_label, data) => {
    const base = await seededGroup();
    const db = new FakeDb(base.seed);
    const { handler } = groupDeps(db, filterSetup().gate);
    await expect(call(handler, data(base.groupId, base.messageId))).resolves.toMatchObject({ ok: true });
  });

  // 比對的是整理後、將要寫入的值：群組名稱去控制字元與前後空白，訊息去前後空白。
  const PAD = " ".repeat(2100);
  const CTRL = "甲\u0001乙丙";
  test.each([
    ["建立（名稱前後大量空白）", () => createData(`${L1}${PAD}`, "op_000002"), BLOCKED_1],
    ["建立（名稱含控制字元）", () => createData(CTRL, "op_000002"), BLOCKED_1],
    ["改名（名稱前後大量空白）", (g) => ({ action: "rename", groupId: g, name: `${PAD}${L2}` }), BLOCKED_2],
    ["改名（名稱含控制字元）", (g) => ({ action: "rename", groupId: g, name: CTRL }), BLOCKED_1],
    ["傳訊（內文前後大量空白）", (g) => ({ action: "send", groupId: g, body: `${L1}${PAD}`, clientMsgId: "msg_000002" }), BLOCKED_1],
    ["編輯（內文前後大量空白）", (g, m) => ({ action: "edit", groupId: g, messageId: m, body: `${PAD}${L1}` }), BLOCKED_1],
  ])("%s：擋下且零寫入", async (_label, data, expected) => {
    const base = await seededGroup();
    const db = new FakeDb(base.seed);
    const { handler } = groupDeps(db, filterSetup().gate);
    const before = Object.fromEntries(db.store);
    await expect(call(handler, data(base.groupId, base.messageId))).rejects.toMatchObject(expected);
    expect(Object.fromEntries(db.store)).toEqual(before);
  });

  test.each([
    ["建立（名稱過長）", () => createData(`${L1}${"字".repeat(30)}`, "op_000002"), { message: "invalid group name" }],
    ["改名（名稱非字串）", (g) => ({ action: "rename", groupId: g, name: [L1] }), { message: "invalid group name" }],
    ["傳訊（內文過長）", (g) => ({ action: "send", groupId: g, body: `${L1}${"字".repeat(300)}`, clientMsgId: "msg_000002" }), { details: { code: "INVALID_BODY" } }],
    ["編輯（內文過長）", (g, m) => ({ action: "edit", groupId: g, messageId: m, body: `${L1}${"字".repeat(300)}` }), { details: { code: "INVALID_BODY" } }],
  ])("%s：回既有的格式錯誤", async (_label, data, expected) => {
    const base = await seededGroup();
    const { handler } = groupDeps(new FakeDb(base.seed), filterSetup().gate);
    await expect(call(handler, data(base.groupId, base.messageId))).rejects.toMatchObject({ code: "invalid-argument", ...expected });
  });

  test("同時 12 次傳訊與 12 次建立都擋下，零寫入", async () => {
    const base = await seededGroup();
    const db = new FakeDb(base.seed);
    const { handler } = groupDeps(db, filterSetup().gate);
    const before = Object.fromEntries(db.store);
    const results = await Promise.allSettled([
      ...Array.from({ length: 12 }, (_, i) => call(handler, {
        action: "send", groupId: base.groupId, body: L1, clientMsgId: `msg_c${String(i).padStart(5, "0")}`,
      })),
      ...Array.from({ length: 12 }, (_, i) => call(handler, createData(L2, `op_c${String(i).padStart(5, "0")}`))),
    ]);
    expect(results.map((r) => r.reason?.message)).toEqual([
      ...Array(12).fill(BLOCKED_1.message), ...Array(12).fill(BLOCKED_2.message),
    ]);
    expect(Object.fromEntries(db.store)).toEqual(before);
  });

  test("開啟前已送出的訊息重送仍回 deduped，不因詞庫擋下", async () => {
    const db = new FakeDb(groupSeed());
    const off = groupDeps(db);
    const { groupId } = await call(off.handler, createData("測試群"));
    const data = { action: "send", groupId, body: L1, clientMsgId: "msg_000009" };
    await call(off.handler, data);
    const on = groupDeps(db, filterSetup().gate);
    await expect(call(on.handler, data)).resolves.toMatchObject({ deduped: true });
  });

  test("非成員仍回原本的權限錯誤（檢查排在既有檢查之後）", async () => {
    const base = await seededGroup();
    const db = new FakeDb(base.seed);
    const { handler } = groupDeps(db, filterSetup().gate);
    await expect(handler({ auth: { uid: uid(9) }, data: { action: "send", groupId: base.groupId, body: L1, clientMsgId: "msg_000003" } }))
      .rejects.toMatchObject({ details: { code: "NOT_MEMBER" } });
  });

  test.each([
    ["沒有設定", null],
    ["明確關閉", { contentFilterClientCheck: false }],
  ])("關閉時（%s）四個動作的讀寫與沒接檢查逐筆相同，只多讀一次設定", async (_label, config) => {
    const run = async (contentGate) => {
      const db = new FakeDb(groupSeed());
      const { handler } = groupDeps(db, contentGate);
      const { groupId } = await call(handler, createData(`${L1}群`));
      const { messageId } = await call(handler, { action: "send", groupId, body: L1, clientMsgId: "msg_000001" });
      await call(handler, { action: "edit", groupId, messageId, body: `${L1}。` });
      await call(handler, { action: "rename", groupId, name: L2 });
      // 時間戳是實際時鐘、成員顏色是隨機挑的，兩次執行不同；只抹掉這兩類的值。
      const store = JSON.parse(JSON.stringify(Object.fromEntries(db.store), (key, value) => (
        key === "__ts" || /color/i.test(key) && typeof value !== "object" || /^U\d{2}a+$/.test(key) && typeof value === "number" ? 0 : value
      )));
      return { store, stats: db.stats };
    };
    const filter = filterSetup(config);
    expect(await run(filter.gate)).toEqual(await run(null));
    expect(filter.reads).toEqual(["moderationConfig/runtime"]);
  });
});

// ─── 建立俱樂部 ───

const teamSeed = () => ({ "users/me": { uid: "me", role: "user", displayName: "Creator" } });

function teamSetup(contentGate, seed = teamSeed()) {
  const db = new FakeDb({ ...seed, "roleActivityCapabilities/user": { capabilities: ["user.activity.team_create"] } });
  const logger = { error: jest.fn() };
  const handler = createUserTeamHandler({
    db,
    HttpsError: FakeHttpsError,
    FieldValue,
    logger,
    now: () => 1790000000000,
    randomSuffix: () => "abc123",
    ...(contentGate ? { contentGate } : {}),
  });
  const create = (team = {}, requestId = "req_000000001") => handler({
    auth: { uid: "me" },
    data: { requestId, team: { name: "雷霆隊", sportTag: "football", type: "none", ...team } },
  });
  return { db, logger, create };
}

describe("建立俱樂部", () => {
  test.each([
    ["名稱一級", { name: L1 }, BLOCKED_1],
    ["名稱二級", { name: L2 }, BLOCKED_2],
    ["英文名二級", { nameEn: L2 }, BLOCKED_2],
    ["簡介一級", { bio: `我們是${L1}` }, BLOCKED_1],
    ["簡介二級", { bio: `我們是${L2}` }, BLOCKED_2],
  ])("%s：擋下，沒有寫入也不記 log", async (_label, team, expected) => {
    const t = teamSetup(filterSetup().gate);
    const before = Object.fromEntries(t.db.store);
    await expect(t.create(team)).rejects.toMatchObject(expected);
    expect(Object.fromEntries(t.db.store)).toEqual(before);
    expect(writeStats(t.db)).toEqual({ txSets: 0, txUpdates: 0, txDeletes: 0, txCreates: 0 });
    expect(t.logger.error).not.toHaveBeenCalled();
  });

  test("比對的是整理後的值：欄位前後大量空白一樣擋下", async () => {
    const t = teamSetup(filterSetup().gate);
    const before = Object.fromEntries(t.db.store);
    await expect(t.create({ bio: `${L1}${" ".repeat(2100)}` })).rejects.toMatchObject(BLOCKED_1);
    expect(Object.fromEntries(t.db.store)).toEqual(before);
  });

  test("同時 12 次都擋下，零寫入", async () => {
    const t = teamSetup(filterSetup().gate);
    const before = Object.fromEntries(t.db.store);
    const results = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => t.create({ name: L2 }, `req_0000000${i + 10}`)));
    expect(results.map((r) => r.reason?.details?.code)).toEqual(Array(12).fill("CONTENT_REVISE"));
    expect(Object.fromEntries(t.db.store)).toEqual(before);
  });

  test("開啟前已建立的請求重送仍回原結果", async () => {
    const off = teamSetup();
    await off.create({ name: L2 });
    const on = teamSetup(filterSetup().gate, Object.fromEntries(off.db.store));
    await expect(on.create({ name: L2 })).resolves.toMatchObject({ created: false });
  });

  test("其他錯誤照舊記 log", async () => {
    const t = teamSetup(filterSetup().gate, {});
    await expect(t.create()).rejects.toMatchObject({ message: "USER_PROFILE_NOT_FOUND" });
    expect(t.logger.error).toHaveBeenCalledTimes(1);
  });

  test("關閉時讀寫與沒接檢查逐筆相同，只多讀一次設定", async () => {
    const filter = filterSetup(null);
    const on = teamSetup(filter.gate);
    const off = teamSetup();
    expect(await on.create({ name: L1, bio: L2 })).toEqual(await off.create({ name: L1, bio: L2 }));
    expect(Object.fromEntries(on.db.store)).toEqual(Object.fromEntries(off.db.store));
    expect(on.db.stats).toEqual(off.db.stats);
    expect(filter.reads).toEqual(["moderationConfig/runtime"]);
  });
});
