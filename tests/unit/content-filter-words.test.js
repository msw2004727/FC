"use strict";

// 開關與詞庫讀取：暫存、讀不到時放行。詞庫一律用假詞。

const { checkText } = require("../../functions/content-filter-core");
const { CACHE_TTL_MS, RETRY_TTL_MS, createContentFilterSource } = require("../../functions/content-filter-words");

const LEVEL1 = "moderationWords/level1";
const LEVEL2 = "moderationWords/level2";
const CONFIG = "moderationConfig/runtime";
const words = (zh) => ({ version: 1, zh, en: [], except: [] });

function setup(initial = {}) {
  const docs = { ...initial };
  const failing = new Set();
  const reads = [];
  let nowMs = 1000;
  const db = {
    collection: (name) => ({
      doc: (id) => ({
        get: async () => {
          const path = `${name}/${id}`;
          reads.push(path);
          if (failing.has(path)) throw Object.assign(new Error("boom"), { code: 14 });
          const data = docs[path];
          return { exists: data !== undefined, data: () => data };
        },
      }),
    }),
  };
  const logger = { warn: jest.fn() };
  const source = createContentFilterSource({ db, logger, now: () => nowMs });
  const tick = (ms = CACHE_TTL_MS) => { nowMs += ms; };
  return { docs, failing, reads, logger, source, tick };
}

const levelOf = async (source, text) => checkText(text, await source.getLists()).level;

describe("詞庫", () => {
  test("5 分鐘內只讀一次，同時呼叫共用同一次讀取", async () => {
    const t = setup({ [LEVEL1]: words(["甲乙丙"]), [LEVEL2]: words(["戊己"]) });
    await Promise.all([t.source.getLists(), t.source.getLists()]);
    t.tick(CACHE_TTL_MS - 1);
    await t.source.getLists();
    expect(t.reads.sort()).toEqual([LEVEL1, LEVEL2]);
    t.tick(1);
    await t.source.getLists();
    expect(t.reads).toHaveLength(4);
  });

  test.each([
    ["讀取失敗", (t) => t.failing.add(LEVEL2)],
    ["文件不見", (t) => { delete t.docs[LEVEL2]; }],
    ["格式壞掉", (t) => { t.docs[LEVEL2] = { zh: "戊己" }; }],
  ])("%s：沿用上一份", async (_label, breakIt) => {
    const t = setup({ [LEVEL1]: words(["甲乙丙"]), [LEVEL2]: words(["戊己"]) });
    expect(await levelOf(t.source, "戊己")).toBe(2);
    breakIt(t);
    t.tick();
    expect(await levelOf(t.source, "戊己")).toBe(2);
    expect(t.logger.warn).toHaveBeenCalled();
  });

  test.each([
    ["讀取失敗", (t) => t.failing.add(LEVEL2), (t) => t.failing.clear()],
    ["文件不見", (t) => { delete t.docs[LEVEL2]; }, (t) => { t.docs[LEVEL2] = words(["戊己"]); }],
    ["格式壞掉", (t) => { t.docs[LEVEL2] = { zh: 1 }; }, (t) => { t.docs[LEVEL2] = words(["戊己"]); }],
  ])("%s：30 秒後重試，成功才暫存 5 分鐘", async (_label, breakIt, fix) => {
    const t = setup({ [LEVEL1]: words([]), [LEVEL2]: words(["戊己"]) });
    breakIt(t);
    const reads = () => t.reads.filter((path) => path === LEVEL2).length;
    expect(await levelOf(t.source, "戊己")).toBe(0);
    fix(t);
    t.tick(RETRY_TTL_MS - 1);
    expect(await levelOf(t.source, "戊己")).toBe(0);
    expect(reads()).toBe(1);
    t.tick(1);
    expect(await levelOf(t.source, "戊己")).toBe(2);
    expect(reads()).toBe(2);
    t.tick(CACHE_TTL_MS - 1);
    await t.source.getLists();
    expect(reads()).toBe(2);
  });

  test("沒有上一份就放行，另一級不受影響；修好後下一輪生效", async () => {
    const t = setup({ [LEVEL1]: words(["甲乙丙"]), [LEVEL2]: { zh: null } });
    expect(await levelOf(t.source, "戊己")).toBe(0);
    expect(await levelOf(t.source, "甲乙丙")).toBe(1);
    t.docs[LEVEL2] = words(["戊己"]);
    t.tick(RETRY_TTL_MS);
    expect(await levelOf(t.source, "戊己")).toBe(2);
  });

  test("空白詞庫是有效內容，會取代上一份", async () => {
    const t = setup({ [LEVEL1]: words([]), [LEVEL2]: words(["戊己"]) });
    expect(await levelOf(t.source, "戊己")).toBe(2);
    t.docs[LEVEL2] = words([]);
    t.tick();
    expect(await levelOf(t.source, "戊己")).toBe(0);
  });

  test("警示不含詞", async () => {
    const t = setup({ [LEVEL1]: words(["戊己"]), [LEVEL2]: words([]) });
    await t.source.getLists();
    expect(JSON.stringify(t.logger.warn.mock.calls)).not.toContain("戊己");
  });
});

describe("開關", () => {
  test.each([
    [undefined, "off"],
    [{}, "off"],
    [{ contentFilterMode: "of" }, "off"],
    [{ contentFilterMode: true }, "off"],
    [{ contentFilterMode: "off" }, "off"],
    [{ contentFilterMode: "observe" }, "observe"],
    [{ contentFilterMode: "enforce" }, "enforce"],
  ])("%j → %s", async (data, expected) => {
    const t = setup(data === undefined ? {} : { [CONFIG]: data });
    expect(await t.source.getMode()).toBe(expected);
  });

  test.each([
    ["讀取失敗", (t) => t.failing.add(CONFIG)],
    ["文件不見", (t) => { delete t.docs[CONFIG]; }],
  ])("%s：兩個開關都當關（不沿用上一份），30 秒後重試", async (_label, breakIt) => {
    const t = setup({ [CONFIG]: { contentFilterMode: "enforce", contentFilterClientCheck: true } });
    expect(await t.source.getSettings()).toEqual({ mode: "enforce", sendCheck: true });
    breakIt(t);
    t.tick();
    expect(await t.source.getSettings()).toEqual({ mode: "off", sendCheck: false });
    t.failing.clear();
    t.docs[CONFIG] = { contentFilterMode: "observe" };
    t.tick(RETRY_TTL_MS - 1);
    expect(await t.source.getMode()).toBe("off");
    t.tick(1);
    expect(await t.source.getMode()).toBe("observe");
  });

  test.each([
    [undefined, false],
    [{}, false],
    [{ contentFilterClientCheck: false }, false],
    [{ contentFilterClientCheck: "true" }, false],
    [{ contentFilterClientCheck: 1 }, false],
    [{ contentFilterMode: "enforce" }, false],
    [{ contentFilterClientCheck: true }, true],
  ])("送出前擋下開關 %j → %s，與 mode 分開", async (data, expected) => {
    const t = setup(data === undefined ? {} : { [CONFIG]: data });
    expect((await t.source.getSettings()).sendCheck).toBe(expected);
  });

  test("沒有上一份且讀不到為 off，30 秒後重試；關閉最慢 5 分鐘生效", async () => {
    const t = setup({ [CONFIG]: { contentFilterMode: "enforce" } });
    t.failing.add(CONFIG);
    expect(await t.source.getMode()).toBe("off");
    t.failing.clear();
    t.tick(RETRY_TTL_MS);
    expect(await t.source.getMode()).toBe("enforce");
    t.docs[CONFIG] = { contentFilterMode: "off" };
    t.tick(CACHE_TTL_MS - 1);
    expect(await t.source.getMode()).toBe("enforce");
    t.tick(1);
    expect(await t.source.getMode()).toBe("off");
  });
});
