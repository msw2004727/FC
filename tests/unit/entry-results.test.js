"use strict";

// 廣告進站次數：收件、彙總與使用分析互不影響、輸出遮罩。時間一律用假時鐘。
const { ENTRY_KEYS, MAX_KEYS, addEntries, buildEntryWindow, pickEntries } = require("../../functions/entry-results");
const { createUsageBatchHandler } = require("../../functions/usage-collect");
const { runUsageRollup } = require("../../functions/usage-rollup");
const config = require("../../functions/usage-config");
const { addDaysKey } = require("../../functions/ops-ltv-report");
const { buildSeed } = require("./fixtures/usage-windows-seed");

const ORIGIN = "https://toosterx.com";
const START = config.USAGE_ADS_START_DATE;
const OPEN_MS = Date.parse(`${START}T00:00:00+08:00`);
const inc = (n) => ({ __inc: n });
const catalog = { events: { click: { s: false }, view: { s: true } } };

function collector(options = {}) {
  const writes = [];
  const clock = { ms: options.ms ?? OPEN_MS };
  const ref = (path) => ({ path, set: async (data) => { writes.push({ path, data }); } });
  const handler = createUsageBatchHandler({
    db: {
      collection: (name) => ({ doc: (id) => ref(`${name}/${id}`) }),
      batch: () => {
        const ops = [];
        return { set: (r, data) => ops.push({ path: r.path, data }), commit: async () => { writes.push(...ops); } };
      },
    },
    FieldValue: { increment: inc },
    Timestamp: { fromMillis: (ms) => ms },
    collection: "usageShards", retentionDays: 35, allowedOrigin: ORIGIN, catalog,
    now: () => clock.ms, random: () => 0, logger: { error() {} },
    ...options.deps,
  });
  const send = async (body) => {
    const before = writes.length;
    const rawBody = Buffer.from(typeof body === "string" ? body : JSON.stringify({ v: 1, p: "web", w: "guest", ...body }));
    let status = 0;
    await handler({ method: "POST", headers: { origin: ORIGIN }, rawBody }, { status(c) { status = c; return this; }, send() {} });
    expect(status).toBe(204);
    return writes.slice(before).map((w) => w.data);
  };
  return { send, clock };
}

describe("鍵名格式", () => {
  test("平台 m、24 波、12 個素材加上 other，各四步", () => {
    expect(ENTRY_KEYS).toHaveLength((24 * 12 + 1) * 4);
    expect(new Set(ENTRY_KEYS).size).toBe(ENTRY_KEYS.length);
    for (const key of ["m01a_1", "m24l_4", "other_1"]) expect(ENTRY_KEYS).toContain(key);
    for (const key of ENTRY_KEYS) expect(key).toMatch(/^(?:m\d\d[a-l]|other)_[1-4]$/);
  });
});

describe("收件：起始日與總閘", () => {
  const body = { n: { click: 1 }, a: { m01a_1: 1 } };

  test("起始日是隱私權政策更新日，總閘開著", () => {
    expect(START).toBe("2026-12-29");
    expect(config.USAGE_ADS_ACCEPT).toBe(true);
  });

  test("台北 1/14 23:59:59 不收、1/15 00:00:00 才收，一般次數兩邊都照收", async () => {
    const t = collector({ ms: OPEN_MS - 1000 });
    const [before] = await t.send(body);
    expect(before).not.toHaveProperty("ads");
    expect(before.t).toEqual({ _batches: inc(1), click: inc(1) });
    t.clock.ms = OPEN_MS;
    const [after] = await t.send(body);
    expect(after.ads).toEqual({ m01a_1: inc(1) });
    expect(after.t).toEqual(before.t);
  });

  test("起始日前只有廣告次數的包：完全不寫", async () => {
    expect(await collector({ ms: OPEN_MS - 1000 }).send({ n: {}, a: { m01a_1: 1 } })).toEqual([]);
  });

  test("總閘關閉：廣告次數不收，一般次數照收", async () => {
    const t = collector({ deps: { adsAccept: false } });
    const [data] = await t.send(body);
    expect(data).not.toHaveProperty("ads");
    expect(data.t).toEqual({ _batches: inc(1), click: inc(1) });
    expect(await t.send({ n: {}, a: { m01a_1: 1 } })).toEqual([]);
  });
});

describe("收件：內容", () => {
  test.each([
    ["格式不對", { x01a_1: 1, m00a_1: 1, m25a_1: 1, m01z_1: 1, m01a_0: 1, m01a_5: 1, M01A_1: 1, "m01a_1 ": 1, constructor: 1 }],
    ["次數不對", { m01a_1: 0, m01a_2: 6, m01a_3: 1.5, m01a_4: "1" }],
    ["網址或文字", { "https://toosterx.com/?fbclid=x": 1, utm_source: 1 }],
    ["不是物件", ["m01a_1"]],
    ["字串", "m01a_1"],
    ["空值", null],
  ])("%s：不寫 ads，也不影響使用分析的健康數字", async (_name, a) => {
    const [data] = await collector().send({ n: { click: 1 }, a });
    expect(data).not.toHaveProperty("ads");
    expect(data.t).toEqual({ _batches: inc(1), click: inc(1) });
  });

  test("__proto__ 不污染原型", async () => {
    const [data] = await collector().send('{"v":1,"p":"web","w":"guest","n":{"click":1},"a":{"__proto__":{"m01a_1":1}}}');
    expect(data).not.toHaveProperty("ads");
    expect({}.m01a_1).toBeUndefined();
  });

  test("最多 8 鍵：剛好 8 鍵收，9 鍵整份不收", () => {
    const of = (n) => Object.fromEntries(ENTRY_KEYS.slice(0, n).map((key) => [key, 5]));
    expect(pickEntries(of(MAX_KEYS))).toHaveLength(8);
    expect(pickEntries(of(MAX_KEYS + 1))).toEqual([]);
  });

  test("好壞混在一起：只留合格的，其他內容一律不寫進資料", async () => {
    const [data] = await collector().send({
      n: { click: 1 }, a: { m01a_1: 2, other_1: 1, bad: 1 }, u: "https://toosterx.com/create-event?fbclid=abc&utm_source=meta",
    });
    expect(data.ads).toEqual({ m01a_1: inc(2), other_1: inc(1) });
    expect(Object.keys(data).sort()).toEqual(["ads", "date", "expiresAt", "t"]);
    expect(JSON.stringify(data)).not.toMatch(/fbclid|utm_|https?:|bad/);
  });

  test("管理員：廣告次數不收，一般次數照舊", async () => {
    const t = collector();
    const [data] = await t.send({ w: "staff", n: { click: 1 }, a: { m01a_1: 1 } });
    expect(data).not.toHaveProperty("ads");
    expect(data.staff).toEqual({ click: inc(1) });
    expect(await t.send({ w: "staff", n: {}, a: { m01a_1: 1 } })).toEqual([]);
  });

  test("只有廣告次數的包：不加 _batches，也不帶空的 t", async () => {
    const [data] = await collector().send({ n: {}, a: { m01a_1: 1, m01a_2: 1 } });
    expect(data.ads).toEqual({ m01a_1: inc(1), m01a_2: inc(1) });
    expect(data).not.toHaveProperty("t");
  });

  test("沒有 n、n 與 a 都空、a 不合格：不寫", async () => {
    const t = collector();
    for (const body of [{ a: { m01a_1: 1 } }, { n: {} }, { n: {}, a: {} }, { n: {}, a: { bad: 1 } }]) {
      t.clock.ms += 1000;
      expect(await t.send(body)).toEqual([]);
    }
  });

  test("丟棄數仍會隨只有廣告次數的包補寫：同一天與跨日", async () => {
    for (const [gap, days] of [[1000, 1], [86400000, 2]]) {
      const t = collector();
      for (let i = 0; i < 5; i += 1) await t.send({ n: { click: 1 } });
      t.clock.ms += gap;
      const written = await t.send({ n: {}, a: { m01a_1: 1 } });
      expect(written).toHaveLength(days);
      expect(written[0].ads).toEqual({ m01a_1: inc(1) });
      expect(written.map((d) => d.t).filter(Boolean)).toEqual([{ _dropped: inc(1) }]);
    }
  });
});

describe("彙總：和使用分析分開", () => {
  // 使用分析的示範資料搬到廣告起始日前後，分片放在最後 20 天
  const seedDocs = Object.values(buildSeed()).slice(0, 60);
  const first = addDaysKey(START, -30);
  const last = addDaysKey(first, seedDocs.length - 1);

  function fakeDb(withAds) {
    const store = new Map();
    seedDocs.forEach((doc, i) => {
      const date = addDaysKey(first, i);
      const data = JSON.parse(JSON.stringify({ date, s: doc.s || {}, t: doc.t || {}, staff: doc.staff || {} }));
      store.set(`usageShards/${date}_3`, { ...data, ...(withAds ? { ads: { m01a_1: 3, other_2: 1, bad_key: 9 } } : {}) });
      if (withAds) store.set(`usageShards/${date}_4`, { date, ads: { m01a_1: 4 } });
    });
    const snap = (path) => ({ id: path.split("/").pop(), exists: store.has(path), data: () => store.get(path) });
    const ref = (path) => ({
      get: async () => snap(path),
      set: async (data, options) => { store.set(path, options?.merge ? { ...store.get(path), ...data } : data); },
      create: async (data) => { store.set(path, data); },
    });
    const query = { where: () => query, limit: () => query, select: () => query, get: async () => ({ docs: [] }),
      count: () => ({ get: async () => ({ data: () => ({ count: 0 }) }) }) };
    return {
      store,
      collection: (name) => ({ ...query, doc: (id = "auto") => ref(`${name}/${id}`) }),
      getAll: async (...refs) => Promise.all(refs.map((r) => r.get())),
    };
  }
  async function rollup(withAds) {
    const db = fakeDb(withAds);
    // 分兩次跑：一次最多補 30 天
    for (const day of [addDaysKey(first, 30), addDaysKey(last, 1)]) {
      await runUsageRollup({
        db, FieldValue: { serverTimestamp: () => "ts", increment: (n) => n }, Timestamp: { fromMillis: (ms) => ms },
        nowMs: Date.parse(`${day}T03:20:00+08:00`), startDate: first, pushStartDate: "",
        logger: { info() {}, warn() {}, error() {}, log() {} },
      });
    }
    return db.store;
  }
  const outside = (store) => Object.fromEntries([...store].filter(([path]) => !/^usage(Shards|Daily)\//.test(path)));

  test("有沒有廣告次數，區間、健康狀態與通知都逐字相同；每日文件只差 ads 一欄", async () => {
    const plain = await rollup(false);
    const mixed = await rollup(true);
    expect(outside(mixed)).toEqual(outside(plain));
    expect(Object.keys(outside(plain)).filter((path) => path.startsWith("usageWindows/"))).toHaveLength(6);
    expect(plain.get("usageWindows/30d").cur.t._batches).toBeGreaterThan(0);
    const daily = [...mixed].filter(([path]) => path.startsWith("usageDaily/"));
    expect(daily).toHaveLength(60);
    for (const [path, { ads, ...rest }] of daily) {
      expect(rest).toEqual(plain.get(path));
      // 起始日前就算分片裡有也不寫；壞鍵不寫；各分片加總
      expect(ads).toEqual(rest.date >= START ? { m01a_1: 7, other_2: 1 } : undefined);
    }
    for (const [path, data] of plain) if (path.startsWith("usageDaily/")) expect(data).not.toHaveProperty("ads");
  });
});

describe("輸出：先加總再遮罩", () => {
  const window = (entries) => buildEntryWindow({ start: "a", end: "b", entries });

  test("0、1～4、5 以上", () => {
    expect(window({}).total).toEqual([0, 0, 0, 0]);
    expect(window({ m01a_1: 1, m01a_2: 4, m01a_3: 5, m01a_4: 7 }).total).toEqual([-1, -1, 5, 7]);
  });

  test("素材連同波次分列；波次、平台、總數各自用真實次數加總", () => {
    expect(window({ m01a_1: 3, m02a_1: 3, m01b_1: 40, m01a_4: 2, m02a_4: 2, other_1: 2 })).toEqual({
      start: "a",
      end: "b",
      total: [48, 0, 0, -1],
      creative: [
        { wave: "01", code: "a", counts: [-1, 0, 0, -1] },
        { wave: "01", code: "b", counts: [40, 0, 0, 0] },
        { wave: "02", code: "a", counts: [-1, 0, 0, -1] },
        { wave: "other", code: "other", counts: [-1, 0, 0, 0] },
      ],
      wave: [
        { code: "01", counts: [43, 0, 0, -1] },
        { code: "02", counts: [-1, 0, 0, -1] },
        { code: "other", counts: [-1, 0, 0, 0] },
      ],
      source: [{ code: "m", counts: [46, 0, 0, -1] }, { code: "other", counts: [-1, 0, 0, 0] }],
    });
  });

  test("壞鍵與壞值略過", () => {
    expect(addEntries({}, { m01a_1: -1, m01a_2: "3", bad: 4, m01a_3: 2 })).toEqual({ m01a_3: 2 });
    expect(addEntries({}, null)).toEqual({});
  });
});
