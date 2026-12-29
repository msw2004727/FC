"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "../..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8").replace(/\r\n/g, "\n");
const catalog = JSON.parse(read("functions/usage-catalog.json"));
const config = require("../../functions/usage-config");
const { createOpsRollupExports } = require("../../functions/ops-daily-rollup");

// 與 FC-B 的目錄正本同一份；改目錄時兩個 repo 一起換這個值
const CATALOG_SHA256 = "fe41b629beeb748241a0130b7ec8709ca33e59d8465b40adaf49500bf7d4e5d3";

// 與 FC-B 的同名檔同一份；改格式時兩個 repo 一起換這個值
const ENTRY_FORMAT_SHA256 = "61f3f1f82d683e6cd848db5c556a970f5943a65c0fdfe031169e567ba2bc111c";

describe("使用次數統計接線", () => {
  test("廣告代號格式檔：雜湊；計次鍵不在使用分析的目錄裡", () => {
    expect(crypto.createHash("sha256").update(read("functions/entry-key-format.json")).digest("hex")).toBe(ENTRY_FORMAT_SHA256);
    const { ENTRY_KEYS } = require("../../functions/entry-results");
    expect(ENTRY_KEYS.filter((key) => key in catalog.events)).toEqual([]);
  });

  test("目錄：雜湊、鍵名格式、名稱齊全、分平台身分的鍵只有頁面／流程／裝置", () => {
    const canonical = JSON.stringify(Object.entries(catalog.events).sort(([a], [b]) => (a < b ? -1 : 1)));
    expect(crypto.createHash("sha256").update(canonical).digest("hex")).toBe(CATALOG_SHA256);
    for (const [key, item] of Object.entries(catalog.events)) {
      expect(key).toMatch(/^_?[a-z][a-z0-9_]{0,39}$/);
      expect(item.n).toBeTruthy();
      expect(item.s).toBe(["page", "flow", "device"].includes(item.c));
    }
  });

  test("主指標用到的鍵都在目錄裡", () => {
    for (const key of ["dev_day", "visit", "dev_new", "fl_signup_1", "fl_signup_4", "fl_login_1", "fl_login_2",
      "fl_create_event_5", "fl_checkin_4", "_batches", "_unknown", "_bad", "_dropped"]) {
      expect(catalog.events[key]).toBeDefined();
    }
  });

  test("區間設定：天數、管理員清單的區間、送達起始日", () => {
    expect(config.USAGE_WINDOW_DAYS).toEqual([7, 28, 30, 60, 90]);
    expect(config.USAGE_STAFF_WINDOWS).toEqual([28, 30]);
    expect(config.USAGE_PUSH_START_DATE).toBe("2026-12-27");
  });

  test("正式端點只在有起始日時匯出", () => {
    const targets = read("functions/index.js").match(/createUsageBatchExports\(\{[^}]*targets: (\[[^\]]*\])/)[1];
    expect(JSON.parse(targets).includes("usageBatch")).toBe(config.USAGE_START_DATE !== "");
    expect(JSON.parse(targets)).toContain("usageBatchStg");
  });

  test("兩個端點：來源與目的集合寫死、上限 2 個執行個體、不設 CORS", async () => {
    const { createUsageBatchExports } = require("../../functions/usage-collect");
    const writes = [];
    const db = { collection: (c) => ({ doc: (id) => ({ set: async () => { writes.push(`${c}/${id.slice(0, -2)}`); } }) }) };
    const FieldValue = { increment: (n) => n };
    const Timestamp = { fromMillis: (ms) => ms };
    const made = createUsageBatchExports({
      db, FieldValue, Timestamp, targets: ["usageBatch", "usageBatchStg"], onRequest: (options, handler) => ({ options, handler }),
    });
    const res = { status() { return this; }, send() {} };
    const rawBody = Buffer.from(JSON.stringify({ v: 1, p: "web", w: "guest", n: { dev_day: 1 } }));
    for (const name of Object.keys(made)) {
      expect(made[name].options).toMatchObject({ region: "asia-east1", minInstances: 0, maxInstances: 2 });
      expect(made[name].options.cors).toBeUndefined();
      for (const origin of ["https://toosterx.com", "https://next.toosterx.com"]) {
        await made[name].handler({ method: "POST", headers: { origin }, rawBody }, res);
      }
    }
    expect(writes.map((p) => p.split("/")[0])).toEqual(["usageShards", "usageShardsStg"]);
  });

  test("索引：16 條全部關閉索引，TTL 只在三個分片與每日集合", () => {
    const rows = JSON.parse(read("firestore.indexes.json")).fieldOverrides.filter((r) => /^usage/.test(r.collectionGroup));
    expect(rows).toHaveLength(16);
    rows.forEach((r) => expect(r.indexes).toEqual([]));
    expect(rows.filter((r) => r.ttl).map((r) => `${r.collectionGroup}.${r.fieldPath}`).sort())
      .toEqual(["usageDaily.expiresAt", "usageShards.expiresAt", "usageShardsStg.expiresAt"]);
  });

  test("停擺檢查排在營運彙總之前；彙總失敗時檢查已執行且原錯誤照常丟出；檢查丟錯不擋彙總", async () => {
    const boom = new Error("ops failed");
    const db = { collection: () => { throw boom; } };
    const handlers = {};
    const onSchedule = (options, handler) => { handlers[options.schedule] = handler; return handler; };
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const beforeDaily of [jest.fn(async () => {}), jest.fn(async () => { throw new Error("stall"); })]) {
        createOpsRollupExports({ db, Timestamp: {}, onSchedule, beforeDaily });
        await expect(handlers["0 3 * * *"]()).rejects.toBe(boom);
        expect(beforeDaily).toHaveBeenCalledTimes(1);
        await expect(handlers["30 3 * * 1"]()).rejects.toBe(boom);
        expect(beforeDaily).toHaveBeenCalledTimes(1);
      }
    } finally {
      spy.mockRestore();
    }
  });
});
