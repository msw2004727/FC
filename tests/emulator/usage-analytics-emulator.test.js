"use strict";

// 端到端：送包 → 分片 → 每日 → 區間，逐鍵相符；並用滿欄位資料確認單份大小。只連模擬器。
const path = require("path");
const admin = require(path.resolve(__dirname, "../../functions/node_modules/firebase-admin"));
const catalog = require("../../functions/usage-catalog.json");
const { USAGE_PLATFORMS, USAGE_AUDIENCES } = require("../../functions/usage-config");
const { createUsageBatchHandler } = require("../../functions/usage-collect");
const { runUsageRollup } = require("../../functions/usage-rollup");

const { FieldValue, Timestamp } = admin.firestore;
const DAY = 86400000;
const START = "2027-02-01";
const startMs = Date.parse(`${START}T00:00:00+08:00`);
const COLLECTIONS = {
  shards: "e2eShards", shardsStg: "e2eShardsStg", daily: "e2eDaily", windows: "e2eWindows", health: "e2eHealth",
};
const quiet = { error() {}, warn() {}, log() {}, info() {} };
const WINDOW_IDS = ["7d", "28d", "30d", "60d", "90d", "all"];
let app;
let db;

jest.setTimeout(300000);

beforeAll(() => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("只能在模擬器執行");
  app = admin.initializeApp({ projectId: "demo-usage-e2e" }, "usage-e2e");
  db = app.firestore();
});
afterAll(async () => { await app.delete(); });

async function wipe() {
  for (const name of Object.values(COLLECTIONS)) await db.recursiveDelete(db.collection(name));
}

function sender(clock, extra = {}) {
  const handler = createUsageBatchHandler({
    db, FieldValue, Timestamp, catalog,
    collection: COLLECTIONS.shards, retentionDays: 35,
    allowedOrigin: "https://toosterx.com",
    now: () => clock.ms, logger: quiet, ...extra,
  });
  return async (body) => {
    clock.ms += 1000;
    let status = 0;
    await handler(
      { method: "POST", headers: { origin: "https://toosterx.com" }, rawBody: Buffer.from(JSON.stringify(body)) },
      { status(code) { status = code; return this; }, send() {} },
    );
    expect(status).toBe(204);
  };
}
const rollup = (nowMs) => runUsageRollup({
  db, FieldValue, Timestamp, nowMs, startDate: START, pushStartDate: "", collections: COLLECTIONS, logger: quiet,
});
const readWindow = async (id) => (await db.doc(`${COLLECTIONS.windows}/${id}`).get()).data();

describe("使用次數統計端到端（模擬器）", () => {
  beforeEach(wipe);

  test("三天的包逐鍵加總；先合計再遮罩；管理員只在 28d 與 30d；重跑結果相同", async () => {
    const clock = { ms: startMs };
    const send = sender(clock);
    for (let day = 0; day < 3; day += 1) {
      clock.ms = startMs + day * DAY + 3600000;
      await send({ v: 1, p: "line", w: "guest", n: { fl_signup_1: 1, st_unknown_key: 1 } });
      await send({ v: 1, p: "line", w: "member", n: { fl_signup_1: 1, fl_signup_4: 2, ac_register_for_event_ok: 1 } });
      await send({ v: 1, p: "web", w: "staff", n: { fl_signup_1: 2 } });
    }
    const nowMs = startMs + 3 * DAY + 3 * 3600000;
    await rollup(nowMs);
    const w7 = await readWindow("7d");
    expect(w7.curDays).toBe(3);
    expect(w7.cur.s.line.guest.fl_signup_1).toBe(-1);
    expect(w7.cur.s.line.member.fl_signup_1).toBe(-1);
    expect(w7.cur.p.line.fl_signup_1).toBe(6);
    expect(w7.cur.all).toMatchObject({ fl_signup_1: 6, fl_signup_4: 6 });
    expect(w7.cur.t._batches).toBe(9);
    expect(w7.staff).toBeUndefined();
    const w28 = await readWindow("28d");
    expect(w28.staff).toEqual({ fl_signup_1: 6 });
    expect(w28.series).toHaveLength(28);
    expect((await readWindow("30d")).staff).toEqual({ fl_signup_1: 6 });
    expect((await readWindow("60d")).staff).toBeUndefined();
    expect(await readWindow("all")).toMatchObject({ start: START, days: 3, curDays: 3, prevDays: 0, push: null });
    expect((await db.doc(`${COLLECTIONS.health}/latest`).get()).data()).toMatchObject({ lastDate: "2027-02-03" });

    const strip = ({ computedAt, ...rest }) => rest;
    const before = await Promise.all(WINDOW_IDS.map(readWindow));
    await rollup(nowMs + 60000);
    const after = await Promise.all(WINDOW_IDS.map(readWindow));
    expect(after.map(strip)).toEqual(before.map(strip));
  });

  test("廣告次數：同一份分片混收、彙總、查詢；使用分析的數字不變，資料庫沒有網址與原始參數", async () => {
    const { createDashboardRangeHandler } = require("../../functions/dashboard-range");
    class HttpsError extends Error { constructor(code, message, details) { super(message); Object.assign(this, { code, details }); } }
    const clock = { ms: startMs + 3600000 };
    // 固定寫同一份分片，確認只有廣告次數的包不會清掉已有的次數
    const send = sender(clock, { random: () => 0 });
    await send({ v: 1, p: "web", w: "guest", n: { dev_day: 2, ac_register_for_event_ok: 1 }, a: { m01a_1: 1 } });
    for (let i = 0; i < 5; i += 1) await send({ v: 1, p: "web", w: "guest", n: {}, a: { m01a_1: 1, m01a_2: 1 } });
    await send({ v: 1, p: "web", w: "member", n: { dev_day: 1 }, a: { m01a_3: 1, "https://toosterx.com/?fbclid=raw_click_value": 1 }, u: "?utm_source=raw_utm_value" });
    await send({ v: 1, p: "web", w: "staff", n: { dev_day: 1 }, a: { m01a_1: 1 } });
    const shard = (await db.doc(`${COLLECTIONS.shards}/${START}_0`).get()).data();
    expect(shard.ads).toEqual({ m01a_1: 6, m01a_2: 5, m01a_3: 1 });
    expect(shard.t).toEqual({ _batches: 3, ac_register_for_event_ok: 1 });
    expect(shard.s).toEqual({ web: { guest: { dev_day: 2 }, member: { dev_day: 1 } } });

    await rollup(startMs + DAY + 3 * 3600000);
    expect((await db.doc(`${COLLECTIONS.daily}/${START}`).get()).data().ads).toEqual(shard.ads);
    const w7 = await readWindow("7d");
    expect(w7.cur.t).toEqual(shard.t);
    expect(JSON.stringify(w7)).not.toMatch(/ads|m01a/);

    for (const name of Object.values(COLLECTIONS)) {
      const docs = (await db.collection(name).get()).docs.map((d) => d.data());
      expect(JSON.stringify(docs)).not.toMatch(/https?:|fbclid|utm_|raw_/);
    }

    // 查詢讀正式的集合名稱：把這天的文件放過去（模擬器專用專案）
    await db.doc(`usageDaily/${START}`).set((await db.doc(`${COLLECTIONS.daily}/${START}`).get()).data());
    // 隔天標成缺資料：有資料的天數只算 1 天，當天的數字不加總
    const nextDay = "2027-02-02";
    await db.doc(`usageDaily/${nextDay}`).set({ date: nextDay, missing: true, ads: { m01a_1: 500 } });
    await db.doc("usageHealth/latest").set({ lastDate: nextDay });
    try {
      const query = createDashboardRangeHandler({
        db, FieldPath: admin.firestore.FieldPath, HttpsError, logger: quiet, now: () => startMs + 2 * DAY + 4 * 3600000,
        getCallerAccessContext: async () => ({ hasPermission: (code) => code === "admin.ads.entry" }),
      });
      const ask = (page) => query({ auth: { uid: "caller_example" }, data: { page, start: START, end: nextDay } });
      expect((await ask("ads")).window).toEqual({
        start: START, end: nextDay, days: 2, curDays: 1, total: [6, 5, -1, 0],
        creative: [{ wave: "01", code: "a", counts: [6, 5, -1, 0] }],
        wave: [{ code: "01", counts: [6, 5, -1, 0] }], source: [{ code: "m", counts: [6, 5, -1, 0] }],
      });
      await expect(ask("usage")).rejects.toMatchObject({ code: "permission-denied" });
    } finally {
      await db.recursiveDelete(db.collection("usageDaily"));
      await db.recursiveDelete(db.collection("usageHealth"));
    }
  });

  test("推播送達與裝置數：佇列依完成時間查、每日文件逐邊合併", async () => {
    await db.recursiveDelete(db.collection("webPushQueue"));
    await db.recursiveDelete(db.collection("iosPushQueue"));
    const day = "2027-02-03";
    const at = (time) => new Date(`${day}T${time}+08:00`);
    for (let i = 0; i < 5; i += 1) {
      await db.doc(`webPushQueue/a${i}`).set({ outcome: "sent", finishedAt: at("10:00:00"), title: "範例標題" });
    }
    await db.doc("webPushQueue/next").set({ outcome: "sent", finishedAt: new Date(`2027-02-04T00:00:00+08:00`) });
    await db.doc("webPushQueue/none").set({ status: "claimed" });
    await db.doc("iosPushQueue/t").set({ outcome: "sent", kind: "test", finishedAt: at("11:00:00") });
    await db.doc(`${COLLECTIONS.daily}/${day}`).set({ date: day, s: {}, t: {}, staff: {} });
    await db.doc(`${COLLECTIONS.health}/latest`).set({ lastDate: day });
    await runUsageRollup({
      db, FieldValue, Timestamp, nowMs: startMs + 3 * DAY + 3 * 3600000,
      startDate: START, pushStartDate: START, collections: COLLECTIONS, logger: quiet,
    });
    expect((await db.doc(`${COLLECTIONS.daily}/${day}`).get()).data().push)
      .toEqual({ web: { sent: 5, accepted: 5 }, iosApp: { sent: 0, accepted: 0 } });
    expect((await readWindow("7d")).push).toEqual({ web: { sent: 5, accepted: 5 }, iosApp: { sent: 0, accepted: 0 } });
    expect((await db.doc(`${COLLECTIONS.health}/latest`).get()).data().devices.web).toEqual(
      { android: expect.any(Number), desktop: expect.any(Number), ios_pwa: expect.any(Number), other: expect.any(Number) },
    );
  });

  test("180 天滿欄位：彙總完成，單份區間文件小於 500 KB", async () => {
    const s = {};
    const t = {};
    const staff = {};
    for (const [key, item] of Object.entries(catalog.events)) {
      if (!key.startsWith("_")) staff[key] = 12345;
      if (!item.s) { t[key] = 12345; continue; }
      for (const p of USAGE_PLATFORMS) {
        for (const w of USAGE_AUDIENCES) {
          s[p] = s[p] || {};
          s[p][w] = s[p][w] || {};
          s[p][w][key] = 12345;
        }
      }
    }
    // 第二段約再加 340 個按鈕
    for (let i = 0; i < 340; i += 1) { t[`btn_placeholder_name_${i}`] = 12345; staff[`btn_placeholder_name_${i}`] = 12345; }
    const { enumerateDateKeys } = require("../../functions/ops-rollup-core");
    const { addDaysKey } = require("../../functions/ops-ltv-report");
    for (const date of enumerateDateKeys(START, addDaysKey(START, 179))) {
      await db.doc(`${COLLECTIONS.daily}/${date}`).set({ date, s, t, staff });
    }
    await db.doc(`${COLLECTIONS.health}/latest`).set({ lastDate: addDaysKey(START, 178) });
    await db.doc(`${COLLECTIONS.shards}/${addDaysKey(START, 179)}_0`).set({ date: addDaysKey(START, 179), s, t, staff });
    const heapBefore = process.memoryUsage().heapUsed;
    await rollup(startMs + 180 * DAY + 3 * 3600000);
    const heapMb = Math.round((process.memoryUsage().heapUsed - heapBefore) / 1048576);
    for (const id of WINDOW_IDS) {
      const data = await readWindow(id);
      expect(data.curDays).toBe(id === "all" ? 180 : Number(id.replace("d", "")));
      expect(data.prevDays).toBe(id === "all" ? 0 : Number(id.replace("d", "")));
      const { computedAt, ...rest } = data;
      const bytes = estimateBytes(rest);
      console.info(`[usage-e2e] ${id} ${Math.round(bytes / 1024)} KB, heap +${heapMb} MB`);
      expect(bytes).toBeLessThan(500 * 1024);
    }
  });
});

// Firestore 官方計法：字串 UTF-8 + 1、數字 8、null 1；map 為各欄名加值
function estimateBytes(value) {
  if (value === null || typeof value === "boolean") return 1;
  if (typeof value === "number") return 8;
  if (typeof value === "string") return Buffer.byteLength(value) + 1;
  if (Array.isArray(value)) return value.reduce((n, v) => n + estimateBytes(v), 0);
  return Object.entries(value).reduce((n, [k, v]) => n + Buffer.byteLength(k) + 1 + estimateBytes(v), 0);
}
