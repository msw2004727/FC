"use strict";

const {
  createUsageBatchHandler,
  buildCatalogIndex,
  taipeiDateKey,
} = require("../../functions/usage-collect");
const { USAGE_LIMITS } = require("../../functions/usage-config");

const ORIGIN = "https://toosterx.com";
const COLLECTION = "usageShards";
const RETENTION = 35;
const T0 = Date.UTC(2025, 0, 15, 0, 0, 0); // 台北 2025-01-15 08:00
const DAY1 = "2025-01-15";
const DAY2 = "2025-01-16";

const catalog = {
  v: 1,
  events: {
    click: { n: "點擊", c: "general", s: false },
    view: { n: "瀏覽", c: "general", s: true },
    _batches: { n: "批次", c: "health", s: false },
  },
};

const inc = (n) => ({ __inc: n });
const FieldValue = { increment(n) { return { __inc: n }; } };
const Timestamp = { fromMillis(ms) { return { __ms: ms }; } };

function makeFakeDb() {
  const writes = [];
  let failError = null;
  return {
    writes,
    fail(err) { failError = err; },
    clearFail() { failError = null; },
    collection(name) {
      return {
        doc(id) {
          return {
            path: `${name}/${id}`,
            async set(data, opts) {
              if (failError) throw failError;
              writes.push({ path: `${name}/${id}`, data, merge: opts && opts.merge });
            },
          };
        },
      };
    },
    batch() {
      const ops = [];
      return {
        set(ref, data, opts) { ops.push({ path: ref.path, data, merge: opts && opts.merge }); },
        async commit() {
          if (failError) throw failError;
          for (const op of ops) writes.push(op);
        },
      };
    },
  };
}

function setup(opts = {}) {
  const db = makeFakeDb();
  const logs = [];
  const logger = { error: (...a) => logs.push(a) };
  let clock = opts.startMs !== undefined ? opts.startMs : T0;
  const handler = createUsageBatchHandler({
    db,
    FieldValue,
    Timestamp,
    collection: COLLECTION,
    retentionDays: RETENTION,
    allowedOrigin: ORIGIN,
    catalog,
    limits: opts.limits || USAGE_LIMITS,
    now: () => clock,
    random: opts.random || (() => 0),
    logger,
  });
  return { db, logs, handler, setClock: (v) => { clock = v; } };
}

function validBody() {
  return { v: 1, p: "web", w: "guest", n: { click: 1 } };
}

function toRaw(obj) {
  return Buffer.from(JSON.stringify(obj), "utf8");
}

function padBody(len) {
  const base = JSON.stringify(validBody());
  return Buffer.from(base + " ".repeat(len - base.length), "utf8");
}

function req(opts = {}) {
  const headers = {};
  if ("origin" in opts) {
    if (opts.origin !== undefined) headers.origin = opts.origin;
  } else {
    headers.origin = ORIGIN;
  }
  return {
    method: "method" in opts ? opts.method : "POST",
    headers,
    rawBody: "rawBody" in opts ? opts.rawBody : toRaw(validBody()),
  };
}

function res() {
  const r = {
    statusCode: null,
    sent: undefined,
    status(c) { r.statusCode = c; return r; },
    send(b) { r.sent = b; return r; },
  };
  return r;
}

async function run(handler, reqObj) {
  const r = res();
  await handler(reqObj, r);
  return r;
}

async function expectRejected(reqObj) {
  const { db, handler } = setup();
  const r = await run(handler, reqObj);
  expect(r.statusCode).toBe(204);
  expect(r.sent).toBe("");
  expect(db.writes).toHaveLength(0);
}

describe("taipeiDateKey", () => {
  test("以 UTC+8 計算台北日", () => {
    expect(taipeiDateKey(Date.UTC(2025, 0, 15, 15, 59, 59))).toBe("2025-01-15");
    expect(taipeiDateKey(Date.UTC(2025, 0, 15, 16, 0, 0))).toBe("2025-01-16");
  });
});

describe("buildCatalogIndex", () => {
  test("排除底線鍵並記錄是否分平台身分", () => {
    const idx = buildCatalogIndex({
      v: 1,
      events: {
        a: { n: "A", c: "x", s: true },
        b: { n: "B", c: "x", s: false },
        _z: { n: "Z", c: "x", s: true },
      },
    });
    expect(idx.get("a")).toBe(true);
    expect(idx.get("b")).toBe(false);
    expect(idx.has("_z")).toBe(false);
  });
});

describe("拒絕（回 204 且不寫入）", () => {
  test("GET", async () => {
    await expectRejected(req({ method: "GET" }));
  });
  test("缺 Origin", async () => {
    await expectRejected(req({ origin: undefined }));
  });
  test("Origin 是 https://toosterx.com.evil.com", async () => {
    await expectRejected(req({ origin: "https://toosterx.com.evil.com" }));
  });
  test("Origin 大小寫不同", async () => {
    await expectRejected(req({ origin: "https://ToosterX.com" }));
  });
  test("Origin 結尾多斜線", async () => {
    await expectRejected(req({ origin: "https://toosterx.com/" }));
  });
  test("空內容", async () => {
    await expectRejected(req({ rawBody: Buffer.alloc(0) }));
  });
  test("8193 位元組拒", async () => {
    await expectRejected(req({ rawBody: padBody(8193) }));
  });
  test("壞 JSON", async () => {
    await expectRejected(req({ rawBody: Buffer.from("{not json", "utf8") }));
  });
  test("v 是 2", async () => {
    await expectRejected(req({ rawBody: toRaw({ v: 2, p: "web", w: "guest", n: { click: 1 } }) }));
  });
  test("v 是 \"1\"", async () => {
    await expectRejected(req({ rawBody: toRaw({ v: "1", p: "web", w: "guest", n: { click: 1 } }) }));
  });
  test("p 不在清單", async () => {
    await expectRejected(req({ rawBody: toRaw({ v: 1, p: "desktop", w: "guest", n: { click: 1 } }) }));
  });
  test("w 不在清單", async () => {
    await expectRejected(req({ rawBody: toRaw({ v: 1, p: "web", w: "boss", n: { click: 1 } }) }));
  });
  test("n 是陣列", async () => {
    await expectRejected(req({ rawBody: toRaw({ v: 1, p: "web", w: "guest", n: [1] }) }));
  });
  test("n 是 null", async () => {
    await expectRejected(req({ rawBody: toRaw({ v: 1, p: "web", w: "guest", n: null }) }));
  });
  test("0 鍵", async () => {
    await expectRejected(req({ rawBody: toRaw({ v: 1, p: "web", w: "guest", n: {} }) }));
  });
  test("61 鍵拒", async () => {
    const n = {};
    for (let i = 0; i < 61; i++) n["k" + i] = 1;
    await expectRejected(req({ rawBody: toRaw({ v: 1, p: "web", w: "guest", n }) }));
  });
});

describe("接受與分類", () => {
  test("8192 位元組收", async () => {
    const { db, handler } = setup();
    const r = await run(handler, req({ rawBody: padBody(8192) }));
    expect(r.statusCode).toBe(204);
    expect(db.writes).toHaveLength(1);
  });

  test("沒有 content-length 照收", async () => {
    const { db, handler } = setup();
    const reqObj = req();
    expect(reqObj.headers["content-length"]).toBeUndefined();
    await run(handler, reqObj);
    expect(db.writes).toHaveLength(1);
  });

  test("分平台身分的鍵寫入 s.{p}.{w}", async () => {
    const { db, handler } = setup();
    await run(handler, req({ rawBody: toRaw({ v: 1, p: "web", w: "member", n: { view: 2 } }) }));
    const w = db.writes[0];
    expect(w.data.s).toEqual({ web: { member: { view: inc(2) } } });
    expect(w.data.t).toEqual({ _batches: inc(1) });
    expect(w.data.staff).toBeUndefined();
  });

  test("staff 只進 staff", async () => {
    const { db, handler } = setup();
    await run(handler, req({ rawBody: toRaw({ v: 1, p: "web", w: "staff", n: { click: 2, view: 3 } }) }));
    const w = db.writes[0];
    expect(w.data.staff).toEqual({ click: inc(2), view: inc(3) });
    expect(w.data.t).toEqual({ _batches: inc(1) });
    expect(w.data.s).toBeUndefined();
  });

  test("unknown 身分只進 s.{p}.unknown", async () => {
    const { db, handler } = setup();
    await run(handler, req({ rawBody: toRaw({ v: 1, p: "web", w: "unknown", n: { view: 1 } }) }));
    const w = db.writes[0];
    expect(w.data.s).toEqual({ web: { unknown: { view: inc(1) } } });
    expect(w.data.t).toEqual({ _batches: inc(1) });
  });

  test("不分平台的鍵進 t", async () => {
    const { db, handler } = setup();
    await run(handler, req({ rawBody: toRaw({ v: 1, p: "web", w: "guest", n: { click: 4 } }) }));
    const w = db.writes[0];
    expect(w.data.t).toEqual({ _batches: inc(1), click: inc(4) });
    expect(w.data.s).toBeUndefined();
  });

  test("全部鍵都無效仍寫 _batches 與 _unknown", async () => {
    const { db, handler } = setup();
    await run(handler, req({ rawBody: toRaw({ v: 1, p: "web", w: "guest", n: { k1: 1, k2: 2 } }) }));
    const w = db.writes[0];
    expect(w.data.t).toEqual({ _batches: inc(1), _unknown: inc(2) });
  });

  test("__proto__ 與 constructor 算 _unknown 且不污染原型", async () => {
    const { db, handler } = setup();
    const raw = Buffer.from(
      '{"v":1,"p":"web","w":"guest","n":{"__proto__":{"polluted":true},"constructor":5}}',
      "utf8"
    );
    await run(handler, req({ rawBody: raw }));
    const w = db.writes[0];
    expect(w.data.t).toEqual({ _batches: inc(1), _unknown: inc(2) });
    expect(({}).polluted).toBeUndefined();
  });

  test("0、501、1.5、\"3\"、-1 算 _bad", async () => {
    for (const bad of [0, 501, 1.5, "3", -1]) {
      const { db, handler } = setup();
      await run(handler, req({ rawBody: toRaw({ v: 1, p: "web", w: "guest", n: { click: bad } }) }));
      const w = db.writes[0];
      expect(w.data.t).toEqual({ _batches: inc(1), _bad: inc(1) });
    }
  });

  test("前端送 _batches 算 _unknown", async () => {
    const { db, handler } = setup();
    await run(handler, req({ rawBody: toRaw({ v: 1, p: "web", w: "guest", n: { _batches: 1 } }) }));
    const w = db.writes[0];
    expect(w.data.t).toEqual({ _batches: inc(1), _unknown: inc(1) });
  });

  test("到期時間依台北日與保留天數計算", async () => {
    const { db, handler } = setup();
    await run(handler, req({ rawBody: toRaw(validBody()) }));
    const w = db.writes[0];
    const expected = Date.parse(`${DAY1}T00:00:00+08:00`) + RETENTION * 86400000;
    expect(w.data.expiresAt).toEqual({ __ms: expected });
    expect(w.data.date).toBe(DAY1);
  });

  test("隨機值 0 選到 _0", async () => {
    const { db, handler } = setup({ random: () => 0 });
    await run(handler, req({ rawBody: toRaw(validBody()) }));
    expect(db.writes[0].path).toBe(`${COLLECTION}/${DAY1}_0`);
  });

  test("隨機值 0.999 選到 _9", async () => {
    const { db, handler } = setup({ random: () => 0.999 });
    await run(handler, req({ rawBody: toRaw(validBody()) }));
    expect(db.writes[0].path).toBe(`${COLLECTION}/${DAY1}_9`);
  });
});

describe("限流與丟棄數", () => {
  test("第 5 包被擋且下一秒恢復，丟棄數隨下一包寫入且只寫一次", async () => {
    const { db, handler, setClock } = setup();
    const body = { v: 1, p: "web", w: "guest", n: { click: 1 } };
    for (let i = 0; i < 4; i++) await run(handler, req({ rawBody: toRaw(body) }));
    expect(db.writes).toHaveLength(4);

    const r5 = await run(handler, req({ rawBody: toRaw(body) }));
    expect(r5.statusCode).toBe(204);
    expect(db.writes).toHaveLength(4);

    setClock(T0 + 1000);
    await run(handler, req({ rawBody: toRaw(body) }));
    expect(db.writes).toHaveLength(5);
    expect(db.writes[4].data.t._dropped).toEqual(inc(1));

    await run(handler, req({ rawBody: toRaw(body) }));
    expect(db.writes).toHaveLength(6);
    expect(db.writes[5].data.t._dropped).toBeUndefined();
  });

  test("每日上限觸發時立刻寫一次、之後每分鐘最多補寫一次、隔天恢復", async () => {
    const limits = { ...USAGE_LIMITS, perSecond: 100, perDay: 2 };
    const { db, handler, setClock } = setup({ limits });
    const body = { v: 1, p: "web", w: "guest", n: { click: 1 } };

    await run(handler, req({ rawBody: toRaw(body) }));
    await run(handler, req({ rawBody: toRaw(body) }));
    expect(db.writes).toHaveLength(2);

    await run(handler, req({ rawBody: toRaw(body) }));
    expect(db.writes).toHaveLength(3);
    const flush = db.writes[2];
    expect(flush.path).toBe(`${COLLECTION}/${DAY1}_0`);
    expect(flush.data.date).toBe(DAY1);
    expect(flush.data.t).toEqual({ _dropped: inc(1) });

    await run(handler, req({ rawBody: toRaw(body) }));
    expect(db.writes).toHaveLength(3);

    setClock(T0 + 59000);
    await run(handler, req({ rawBody: toRaw(body) }));
    expect(db.writes).toHaveLength(3);
    setClock(T0 + 60000);
    await run(handler, req({ rawBody: toRaw(body) }));
    expect(db.writes).toHaveLength(4);
    expect(db.writes[3].data.t).toEqual({ _dropped: inc(3) });
    await run(handler, req({ rawBody: toRaw(body) }));

    setClock(T0 + 86400000);
    await run(handler, req({ rawBody: toRaw(body) }));
    expect(db.writes).toHaveLength(6);
    expect(db.writes.some((w) => w.data.date === DAY2)).toBe(true);
  });

  test("跨日丟棄數寫回舊日期", async () => {
    const { db, handler, setClock } = setup();
    const body = { v: 1, p: "web", w: "guest", n: { click: 1 } };
    for (let i = 0; i < 4; i++) await run(handler, req({ rawBody: toRaw(body) }));
    await run(handler, req({ rawBody: toRaw(body) }));
    expect(db.writes).toHaveLength(4);

    setClock(T0 + 86400000);
    await run(handler, req({ rawBody: toRaw(body) }));
    expect(db.writes).toHaveLength(6);

    const oldWrite = db.writes.find(
      (w) => w.path === `${COLLECTION}/${DAY1}_0` && w.data.t && w.data.t._dropped
    );
    expect(oldWrite).toBeDefined();
    expect(oldWrite.data.date).toBe(DAY1);
    expect(oldWrite.data.t._dropped).toEqual(inc(1));

    const newWrite = db.writes.find((w) => w.path === `${COLLECTION}/${DAY2}_0`);
    expect(newWrite).toBeDefined();
    expect(newWrite.data.date).toBe(DAY2);
  });

  test("寫入失敗後丟棄數沒有遺失", async () => {
    const { db, handler, setClock } = setup();
    const body = { v: 1, p: "web", w: "guest", n: { click: 1 } };
    for (let i = 0; i < 4; i++) await run(handler, req({ rawBody: toRaw(body) }));
    await run(handler, req({ rawBody: toRaw(body) }));
    expect(db.writes).toHaveLength(4);

    const err = Object.assign(new Error("boom"), { code: "unavailable" });
    db.fail(err);
    setClock(T0 + 1000);
    await run(handler, req({ rawBody: toRaw(body) }));
    expect(db.writes).toHaveLength(4);

    db.clearFail();
    await run(handler, req({ rawBody: toRaw(body) }));
    expect(db.writes).toHaveLength(5);
    expect(db.writes[4].data.t._dropped).toEqual(inc(1));
  });

  test("寫入失敗仍回 204、60 秒內只記一行且不含請求內容", async () => {
    const { db, logs, handler } = setup();
    const err = Object.assign(new Error("boom"), { code: "unavailable" });
    db.fail(err);
    const body = { v: 1, p: "web", w: "guest", n: { click: 1 } };

    const r1 = await run(handler, req({ rawBody: toRaw(body) }));
    expect(r1.statusCode).toBe(204);
    expect(r1.sent).toBe("");
    expect(logs).toHaveLength(1);

    const r2 = await run(handler, req({ rawBody: toRaw(body) }));
    expect(r2.statusCode).toBe(204);
    expect(logs).toHaveLength(1);

    expect(logs[0][0]).toBe("[usageBatch]");
    expect(logs[0][1]).toBe(COLLECTION);
    expect(logs[0][2]).toBe("unavailable");

    const serialized = JSON.stringify(logs[0]);
    expect(serialized).not.toContain("toosterx");
    expect(serialized).not.toContain("click");
  });
});
