"use strict";

// 公開文字送出前檢查。詞庫一律用假詞：甲乙丙＝一級、戊己＝二級。

const { createContentGate } = require("../../functions/content-filter-gate");
const { createContentFilterSource } = require("../../functions/content-filter-words");
const {
  createCheckPublicTextHandler, createCheckPublicTextCallable, KINDS,
} = require("../../functions/public-text-check");

const L1 = "甲乙丙";
const L2 = "戊己";
const UID = `U${"0".repeat(31)}1`;
const WORDS = {
  "moderationWords/level1": { version: 1, zh: [L1], en: [], except: [] },
  "moderationWords/level2": { version: 1, zh: [L2], en: [], except: [] },
};
const ON = { contentFilterClientCheck: true };

class FakeHttpsError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function setup({ config = ON, failing = [], words = WORDS } = {}) {
  const docs = { ...words, ...(config ? { "moderationConfig/runtime": config } : {}) };
  const reads = [];
  const writes = [];
  const db = {
    collection: (name) => ({
      doc: (id) => ({
        get: async () => {
          const path = `${name}/${id}`;
          reads.push(path);
          if (failing.includes(path)) throw Object.assign(new Error("boom"), { code: 14 });
          return { exists: docs[path] !== undefined, data: () => docs[path] };
        },
        set: async () => writes.push(id),
        update: async () => writes.push(id),
      }),
    }),
  };
  const logger = { info: jest.fn(), warn: jest.fn() };
  const clock = { ms: 1000000 };
  const source = createContentFilterSource({ db, logger, now: () => clock.ms });
  const contentGate = createContentGate({ source, logger });
  const screen = jest.spyOn(contentGate, "screen");
  const handler = createCheckPublicTextHandler({
    HttpsError: FakeHttpsError, contentGate, source, logger, now: () => clock.ms,
  });
  const call = (data, uid = UID) => handler({ auth: uid ? { uid } : undefined, data });
  const check = (texts, kind = "comment", uid = UID) => call({ kind, texts }, uid);
  const results = () => logger.info.mock.calls.map(([, entry]) => entry.result);
  return { call, check, results, reads, writes, logger, screen, clock };
}

const code = (promise) => promise.then(() => "resolved", (err) => `${err.code}|${err.message}`);

describe("判斷結果", () => {
  test.each([
    ["放行", ["今天天氣很好"], { ok: true }, "pass"],
    ["一級", [`前${L1}後`], { ok: false, code: "CONTENT_BLOCKED" }, "blocked"],
    ["二級", [`前${L2}後`], { ok: false, code: "CONTENT_REVISE" }, "revise"],
    ["多段中一段是二級", ["天氣", "很好", `前${L2}後`], { ok: false, code: "CONTENT_REVISE" }, "revise"],
    ["同時有兩級時回一級", [`前${L2}後`, `前${L1}後`], { ok: false, code: "CONTENT_BLOCKED" }, "blocked"],
  ])("%s", async (_name, texts, response, result) => {
    const t = setup();
    expect(await t.check(texts)).toEqual(response);
    expect(t.results()).toEqual([result]);
    expect(t.screen).toHaveBeenCalledWith(texts, expect.objectContaining({ rejectLevel2: true }));
    expect(t.writes).toEqual([]);
  });

  test.each(KINDS)("kind %s 可用", async (kind) => {
    expect(await setup().check([L1], kind)).toEqual({ ok: false, code: "CONTENT_BLOCKED" });
  });

  test.each([
    ["欄位沒有", {}],
    ["欄位為 false", { contentFilterClientCheck: false }],
  ])("開關關著（%s）：放行、不讀詞庫", async (_name, config) => {
    const t = setup({ config });
    expect(await t.check([L1])).toEqual({ ok: true });
    expect(t.results()).toEqual(["off"]);
    expect(t.reads).toEqual(["moderationConfig/runtime"]);
    expect(t.screen).not.toHaveBeenCalled();
  });
});

describe("檢查沒做完：照常放行並記 failed_open", () => {
  test.each([
    ["設定讀取失敗", { failing: ["moderationConfig/runtime"] }],
    ["設定文件不存在", { config: null }],
    ["詞庫讀取失敗", { failing: ["moderationWords/level1", "moderationWords/level2"] }],
    ["只有一份詞庫讀得到且沒命中", { failing: ["moderationWords/level2"] }],
    ["詞庫格式壞掉", { words: { "moderationWords/level1": { zh: "x" } } }],
  ])("%s", async (_name, options) => {
    const t = setup(options);
    expect(await t.check(["今天天氣很好"])).toEqual({ ok: true });
    expect(t.results()).toEqual(["failed_open"]);
  });

  test("讀得到的那份詞庫命中時仍擋下", async () => {
    const t = setup({ failing: ["moderationWords/level2"] });
    expect(await t.check([L1])).toEqual({ ok: false, code: "CONTENT_BLOCKED" });
    expect(t.results()).toEqual(["blocked"]);
  });

  test("檢查本身丟錯", async () => {
    const logger = { info: jest.fn(), warn: jest.fn() };
    const source = {
      getSettings: async () => ({ sendCheck: true }),
      getLists: async () => { throw new Error("x"); },
    };
    const handler = createCheckPublicTextHandler({
      HttpsError: FakeHttpsError, contentGate: createContentGate({ source, logger }), source, logger,
    });
    expect(await handler({ auth: { uid: UID }, data: { kind: "comment", texts: [L1] } })).toEqual({ ok: true });
    expect(logger.info.mock.calls[0][1].result).toBe("failed_open");
  });

  test("原有呼叫端不帶 onError 時行為不變", async () => {
    const source = { getSettings: async () => ({ sendCheck: true }), getLists: async () => ({ level1: null, level2: null }) };
    expect(await createContentGate({ source, logger: { warn: jest.fn() } }).screen([L1], { rejectLevel2: true })).toBeNull();
  });
});

describe("請求檢查", () => {
  test("未登入", async () => {
    const t = setup();
    expect(await code(t.call({ kind: "comment", texts: ["好"] }, null))).toBe("unauthenticated|sign in required");
    expect(await code(t.call({ warm: true }, null))).toBe("unauthenticated|sign in required");
    expect(t.reads).toEqual([]);
  });

  test.each([
    ["沒有資料", undefined],
    ["kind 不在清單", { kind: "other", texts: ["好"] }],
    ["沒有 kind", { texts: ["好"] }],
    ["texts 不是陣列", { kind: "comment", texts: "好" }],
    ["空陣列", { kind: "comment", texts: [] }],
    ["7 段", { kind: "comment", texts: Array(7).fill("好") }],
    ["含非字串", { kind: "comment", texts: ["好", 1] }],
    ["超過 2000 字", { kind: "comment", texts: ["好".repeat(2001)] }],
    ["暖機帶 texts", { warm: true, texts: ["好"] }],
    ["warm 型別錯", { warm: "true" }],
  ])("格式錯：%s", async (_name, data) => {
    const t = setup();
    expect(await code(t.call(data))).toBe("invalid-argument|invalid request");
    expect(t.reads).toEqual([]);
  });

  test("上限值可通過：6 段、每段 2000 字", async () => {
    expect(await setup().check(Array(6).fill("好".repeat(2000)))).toEqual({ ok: true });
  });
});

describe("頻率", () => {
  const LIMITED = "resource-exhausted|RATE_LIMITED";

  test("正式檢查每分鐘 30 次，每人分開，過一分鐘恢復", async () => {
    const t = setup();
    for (let i = 0; i < 30; i += 1) await t.check(["好"]);
    expect(await code(t.check(["好"]))).toBe(LIMITED);
    expect(t.results().at(-1)).toBe("rate_limited");
    expect(await t.check(["好"], "comment", "Uother")).toEqual({ ok: true });
    t.clock.ms += 60000;
    expect(await t.check(["好"])).toEqual({ ok: true });
  });

  test("暖機每分鐘 10 次，不占正式檢查的次數", async () => {
    const t = setup();
    for (let i = 0; i < 10; i += 1) expect(await t.call({ warm: true })).toEqual({ ok: true, warm: true });
    expect(await code(t.call({ warm: true }))).toBe(LIMITED);
    for (let i = 0; i < 30; i += 1) await t.check(["好"]);
    expect(await code(t.check(["好"]))).toBe(LIMITED);
  });
});

describe("暖機", () => {
  test("開關開著：讀設定與詞庫，不做比對", async () => {
    const t = setup();
    expect(await t.call({ warm: true })).toEqual({ ok: true, warm: true });
    expect(t.reads.sort()).toEqual(["moderationConfig/runtime", "moderationWords/level1", "moderationWords/level2"]);
    expect(t.screen).not.toHaveBeenCalled();
    expect(t.results()).toEqual(["warm"]);
  });

  test("開關關著：只讀設定", async () => {
    const t = setup({ config: {} });
    await t.call({ warm: true });
    expect(t.reads).toEqual(["moderationConfig/runtime"]);
  });

  test("讀不到不丟錯", async () => {
    const t = setup({ failing: ["moderationConfig/runtime"] });
    expect(await t.call({ warm: true })).toEqual({ ok: true, warm: true });
    const source = { getSettings: async () => { throw new Error("x"); } };
    const handler = createCheckPublicTextHandler({
      HttpsError: FakeHttpsError, contentGate: {}, source, logger: { info: jest.fn(), warn: jest.fn() },
    });
    expect(await handler({ auth: { uid: UID }, data: { warm: true } })).toEqual({ ok: true, warm: true });
  });
});

test("記錄只有 result、kind、ms，不含內文、長度、詞與使用者代號", async () => {
  const t = setup();
  await t.call({ warm: true });
  await t.check([`私人內容${L1}`], "nickname");
  await t.check([`私人內容${L2}`], "reply");
  await t.check(["私人內容"], "team");
  for (const [label, entry] of t.logger.info.mock.calls) {
    expect(label).toBe("[publicTextCheck]");
    expect(Object.keys(entry).sort()).toEqual(["kind", "ms", "result"]);
  }
  const all = JSON.stringify([t.logger.info.mock.calls, t.logger.warn.mock.calls]);
  for (const secret of ["私人內容", L1, L2, UID]) expect(all).not.toContain(secret);
});

test("函式設定", () => {
  const onCall = jest.fn((options, handler) => ({ options, handler }));
  const out = createCheckPublicTextCallable({ onCall, HttpsError: FakeHttpsError, contentGate: {}, source: {} });
  expect(out.options).toEqual({ region: "asia-east1", memory: "256MiB", timeoutSeconds: 20, minInstances: 0 });
  expect(typeof out.handler).toBe("function");
});
