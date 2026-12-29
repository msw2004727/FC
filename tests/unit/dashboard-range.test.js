"use strict";

// 後台自訂期間查詢：權限順序、輸入、暫存、遮罩與固定期間一致性。時間一律用假時鐘。
const { addDaysKey } = require("../../functions/ops-ltv-report");
const { buildOpsSummaries, dateKeyToDocId } = require("../../functions/ops-rollup-core");
// 案例的日期以 2027-01-15 為起始日寫成；正式起始日由 entry-results.test.js 固定。
jest.mock("../../functions/usage-config", () => ({
  ...jest.requireActual("../../functions/usage-config"),
  USAGE_ADS_START_DATE: "2027-01-15",
}));
const { runUsageRollup } = require("../../functions/usage-rollup");
const { createDashboardRangeHandler, DASHBOARD_RANGE_OPTIONS } = require("../../functions/dashboard-range");
const { buildSeed } = require("./fixtures/usage-windows-seed");
const { loadFunctionsIndex, createFakeFirestore, HttpsError } = require("./registration-callable-harness");

const DAY = 86400000;
const CALLER = "caller_example_1";
const PAGE_CODES = { ops: "admin.dashboard.entry", usage: "admin.usage.entry", ads: "admin.ads.entry" };
const PAGES = Object.keys(PAGE_CODES);
const ALL_CODES = [...Object.values(PAGE_CODES), "activity.view_noshow"];
const FIELD_PATH = { documentId: () => "__name__" };
// 台北時間指定日期的凌晨 3 點
const morningOf = (dateKey) => Date.parse(`${dateKey}T03:00:00+08:00`);

function createDb(seed = {}) {
  const store = new Map(Object.entries(seed).map(([name, docs]) => [name, new Map(Object.entries(docs))]));
  const ensure = (name) => store.get(name) || store.set(name, new Map()).get(name);
  const reads = [];
  const db = {
    reads,
    store: ensure,
    failOn: "",
    collection(name) {
      const project = (data, fields) => (fields && data
        ? Object.fromEntries(fields.filter((f) => f in data).map((f) => [f, data[f]])) : data);
      const query = (filters, fields = null) => ({
        select: (...names) => query(filters, names),
        where: (field, op, value) => query([...filters, { field, op, value }], fields),
        count: () => ({ get: async () => ({ data: () => ({ count: 0 }) }) }),
        get: async () => {
          if (db.failOn === name) throw Object.assign(new Error("範例讀取失敗 caller_example_1"), { code: 14 });
          const ids = [...ensure(name).keys()].sort().filter((id) => filters.every((f) => (
            f.field !== "__name__" || (f.op === ">=" ? id >= f.value : id <= f.value)
          )));
          reads.push({ name, docs: ids.length, ...(fields ? { fields } : {}) });
          return { size: ids.length, docs: ids.map((id) => ({ id, data: () => structuredCloneJson(project(ensure(name).get(id), fields)) })) };
        },
      });
      return {
        ...query([]),
        doc: (id) => ({
          get: async () => {
            const found = ensure(name).get(id);
            reads.push({ name, docs: 1 });
            return { exists: found != null, data: () => found };
          },
          set: async (data) => { ensure(name).set(id, { ...(ensure(name).get(id) || {}), ...data }); },
          create: async (data) => { ensure(name).set(id, data); },
        }),
      };
    },
  };
  return db;
}

function structuredCloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function opsDay(index, extra = {}) {
  const sports = ["football", "badminton", "yoga"];
  return {
    users: { newUsers: 1 + (index % 4) },
    events: { held: 3 },
    regs: { confirmed: 12 + (index % 3) },
    attend: { completed: 9, counted: 11, countedEvents: 3, noShow: index % 2 },
    newcomer: { matured: 1, first: index % 2, second: 0 },
    hostReturn: { matured: 1, again: index % 3 === 0 ? 1 : 0 },
    eventsBrief: sports.map((sportTag, n) => ({
      docId: `evt_example_${index}_${n}`, title: "範例活動", creatorUid: `host_example_${n}`, creator: "範例主辦",
      sportTag, region: "北部", slot: "wd.night", max: 10, occupied: n * 3 + (index % 4), confirmed: 4, counted: 4,
      completed: 3, noShow: 1, promoted: n, waitLeft: n, cancelBuckets: [n, 1, 0, 0],
    })),
    ...extra,
  };
}

function opsSeed({ first = "2026-02-26", last = "2027-05-31", lastDay = last } = {}) {
  const dailies = {};
  const participants = {};
  const byDate = {};
  const participantByDate = {};
  for (let date = first, i = 0; date <= last; date = addDaysKey(date, 1), i += 1) {
    byDate[date] = opsDay(i);
    participantByDate[date] = { events: [{ checkedInUids: [`member_secretmark_${i % 7}`] }] };
    dailies[dateKeyToDocId(date)] = byDate[date];
    participants[dateKeyToDocId(date)] = participantByDate[date];
  }
  return {
    byDate,
    participantByDate,
    seed: {
      opsSummary: { latest: { asOf: lastDay, generatedAt: { toMillis: () => 1000 } } },
      opsDailyStats: dailies,
      opsParticipantDays: participants,
    },
  };
}

const USAGE_FIRST = "2026-12-24";
function usageSeed(lastDay) {
  const docs = {};
  Object.values(buildSeed()).slice(0, 60).forEach((doc, i) => {
    const date = addDaysKey(USAGE_FIRST, i);
    if (date > lastDay) return;
    docs[date] = { ...doc, date, ...(i % 5 === 0 ? { push: { web: { sent: 3, accepted: 2 } } } : {}) };
  });
  return { usageDaily: docs, usageHealth: { latest: { lastDate: lastDay } } };
}

function setup({ seed = opsSeed().seed, codes = ALL_CODES, today = "2027-06-01", limiter } = {}) {
  const db = createDb(seed);
  const state = { now: morningOf(today), codes, accessError: null, accessCalls: 0 };
  const logs = [];
  const logger = {
    info: (...args) => logs.push(["info", ...args]),
    warn: (...args) => logs.push(["warn", ...args]),
    error: (...args) => logs.push(["error", ...args]),
  };
  const handler = createDashboardRangeHandler({
    db,
    FieldPath: FIELD_PATH,
    HttpsError,
    logger,
    now: () => state.now,
    limiter,
    getCallerAccessContext: async () => {
      state.accessCalls += 1;
      if (state.accessError) throw state.accessError;
      const mine = state.codes;
      return { hasPermission: (code) => mine.includes(code) };
    },
  });
  const call = (data, uid = CALLER) => handler({ auth: uid ? { uid } : null, data });
  const ops = (start, end, uid) => call({ page: "ops", start, end }, uid);
  const usage = (start, end, uid) => call({ page: "usage", start, end }, uid);
  const ads = (start, end, uid) => call({ page: "ads", start, end }, uid);
  return { db, state, logs, call, ops, usage, ads };
}

const reasonOf = async (promise) => {
  try {
    await promise;
  } catch (err) {
    return { code: err.code, ...(err.details || {}) };
  }
  throw new Error("應該要失敗");
};
const open = { hit: () => true };
const aggregateReads = (db) => db.reads.filter((r) => r.name === "opsDailyStats" || r.name === "usageDaily").length;

describe("權限", () => {
  test("沒登入：unauthenticated、零讀取", async () => {
    const t = setup();
    expect(await reasonOf(t.ops("2027-05-01", "2027-05-02", null))).toEqual({ code: "unauthenticated", reason: "sign_in" });
    expect(t.db.reads).toEqual([]);
    expect(t.state.accessCalls).toBe(0);
  });

  test.each(PAGES.flatMap((page) => [
    ...PAGES.filter((other) => other !== page).map((other) => [page, PAGE_CODES[other]]), [page, ""],
  ]))("%s 只有 %s 的人：拒絕且不讀資料", async (page, code) => {
    const t = setup({ codes: [code] });
    expect(await reasonOf(t.call({ page, start: "2027-05-01", end: "2027-05-02" })))
      .toEqual({ code: "permission-denied", reason: "no_permission" });
    expect(t.db.reads).toEqual([]);
  });

  test("沒有放鴿子權限：回傳沒有 noshow 這個鍵", async () => {
    const t = setup({ codes: ["admin.dashboard.entry"] });
    const out = await t.ops("2027-05-01", "2027-05-10");
    expect(Object.keys(out)).not.toContain("noshow");
    expect(JSON.stringify(out)).not.toContain("noShow");
  });

  test("命中暫存時權限已收回：拒絕且不讀彙總", async () => {
    const t = setup();
    await t.ops("2027-05-01", "2027-05-10");
    const before = t.db.reads.length;
    t.state.codes = ["activity.view_noshow"];
    expect((await reasonOf(t.ops("2027-05-01", "2027-05-10"))).reason).toBe("no_permission");
    expect(t.db.reads.length).toBe(before);
    expect(t.state.accessCalls).toBe(2);
  });

  test.each([[true, false], [false, true]])("命中暫存時放鴿子權限不同（先 %s 後 %s）", async (firstMay, secondMay) => {
    const t = setup();
    const codes = (may) => ["admin.dashboard.entry", ...(may ? ["activity.view_noshow"] : [])];
    t.state.codes = codes(firstMay);
    const a = await t.ops("2027-05-01", "2027-05-10", "caller_example_a");
    const read = aggregateReads(t.db);
    t.state.codes = codes(secondMay);
    const b = await t.ops("2027-05-01", "2027-05-10", "caller_example_b");
    expect(aggregateReads(t.db)).toBe(read);
    expect("noshow" in a).toBe(firstMay);
    expect("noshow" in b).toBe(secondMay);
  });

  test("權限查詢丟錯：internal，不放行，log 只有固定欄位", async () => {
    const t = setup();
    await t.ops("2027-05-01", "2027-05-10");
    const before = t.db.reads.length;
    t.state.accessError = Object.assign(new Error("範例失敗 caller_example_1"), { code: 8 });
    expect(await reasonOf(t.ops("2027-05-01", "2027-05-10"))).toEqual({ code: "internal", reason: "read_failed" });
    expect(t.db.reads.length).toBe(before);
    expect(t.logs[t.logs.length - 1]).toEqual(["error", "[dashboardRange]", { page: "ops", code: "8" }]);
  });
});

describe("經 index.js 接線", () => {
  const loaded = loadFunctionsIndex();
  const fn = loaded.exports.getDashboardRange;
  // handler 只建一次、有頻率限制：每次呼叫用不同的假代號
  let serial = 0;
  let uid = "";
  const request = (token = {}, page = "ops") => ({
    auth: { uid, token },
    data: { page, start: "2026-03-01", end: "2026-03-02" },
    rawRequest: { headers: {}, ip: "203.0.113.1" },
  });
  const run = async (seed, token, page) => {
    serial += 1;
    uid = `${CALLER}_${serial}`;
    const rename = ([path, data]) => [path.replaceAll(CALLER, uid), data.uid ? { ...data, uid } : data];
    loaded.harness.current = createFakeFirestore(Object.fromEntries(Object.entries(seed).map(rename)));
    return reasonOf(fn(request(token, page)));
  };
  const user = (role) => ({ [`users/${CALLER}`]: { uid: CALLER, role } });
  // 通過權限後停在哪裡：這段日期早於廣告成效的起始日；另外兩頁停在「還沒有彙總」
  const passed = (page) => (page === "ads" ? "before_data" : "not_ready");

  test("部署設定", () => {
    expect(fn.__options).toEqual({ ...DASHBOARD_RANGE_OPTIONS });
    expect(DASHBOARD_RANGE_OPTIONS).toEqual({
      region: "asia-east1", memory: "512MiB", timeoutSeconds: 60, minInstances: 0, maxInstances: 2, concurrency: 10,
    });
  });

  test.each(PAGES)("%s：最高管理員、角色權限碼、個人授權可通過；停用的授權與一般會員拒絕", async (page) => {
    const code = PAGE_CODES[page];
    expect((await run(user("super_admin"), {}, page)).reason).toBe(passed(page));
    expect((await run({ ...user("coach"), "rolePermissions/coach": { permissions: [code] } }, {}, page)).reason).toBe(passed(page));
    expect((await run({ ...user("user"), [`userPermissionGrants/${CALLER}`]: { permissions: [code] } }, {}, page)).reason).toBe(passed(page));
    expect((await run({ ...user("user"), [`userPermissionGrants/${CALLER}`]: { enabled: false, permissions: [code] } }, {}, page)).reason)
      .toBe("no_permission");
    expect((await run(user("user"), {}, page)).reason).toBe("no_permission");
  });

  test.each(PAGES)("只有 %s 權限的人（角色或個人授權）：另外兩頁都拒絕，且不讀彙總", async (page) => {
    const code = PAGE_CODES[page];
    for (const seed of [
      { ...user("admin"), "rolePermissions/admin": { permissions: [code] } },
      { ...user("user"), [`userPermissionGrants/${CALLER}`]: { permissions: [code] } },
    ]) {
      expect((await run(seed, {}, page)).reason).toBe(passed(page));
      for (const other of PAGES.filter((p) => p !== page)) {
        expect(await run(seed, {}, other)).toEqual({ code: "permission-denied", reason: "no_permission" });
        expect(JSON.stringify(loaded.harness.current.state.readLog)).not.toMatch(/usageHealth|usageDaily|opsSummary|opsDaily/);
      }
    }
  });

  test("審查帳號：未過期沒權限、已過期都拒絕", async () => {
    const seed = { ...user("user"), "reviewerLogin/config": { enabled: true } };
    const live = { reviewer: true, role: "reviewer", reviewerExpiresAt: Date.now() + DAY };
    expect((await run(seed, live)).reason).toBe("no_permission");
    const expired = await run(
      { ...seed, ...user("super_admin") },
      { ...live, reviewerExpiresAt: Date.now() - DAY },
    );
    expect(expired.code).toBe("permission-denied");
    expect(expired.reason).not.toBe(passed("ops"));
    expect(loaded.harness.current.state.readLog.some((r) => JSON.stringify(r).includes("opsSummary"))).toBe(false);
  });
});

describe("輸入", () => {
  test.each([
    null, [], "ops", 1,
    { page: "ops", start: "2027-05-01" },
    { page: "ops", start: "2027-05-01", end: "2027-05-02", extra: 1 },
    { page: "constructor", start: "2027-05-01", end: "2027-05-02" },
    { page: ["ops"], start: "2027-05-01", end: "2027-05-02" },
    { page: "ops", start: 20270501, end: "2027-05-02" },
  ])("bad_request：%j", async (data) => {
    const t = setup();
    expect(await reasonOf(t.call(data))).toEqual({ code: "invalid-argument", reason: "bad_request" });
    expect(t.state.accessCalls).toBe(0);
  });

  test.each(["2026-02-30", "2026-13-01", "2026-2-3", "", "2027-02-29"])("bad_date：%s", async (bad) => {
    const t = setup();
    expect((await reasonOf(t.ops(bad, "2027-05-02"))).reason).toBe("bad_date");
    expect((await reasonOf(t.ops("2027-05-01", bad))).reason).toBe("bad_date");
  });

  test("閏年、同一天、順序、未來、365 與 366 天", async () => {
    const t = setup({ limiter: open, today: "2028-03-02", seed: opsSeed({ last: "2028-03-01" }).seed });
    expect((await t.ops("2028-02-29", "2028-02-29")).block.start).toBe("2028-02-29");
    expect(await reasonOf(t.ops("2028-02-29", "2028-02-28"))).toEqual({ code: "out-of-range", reason: "order" });
    expect(await reasonOf(t.ops("2028-02-28", "2028-03-02"))).toEqual({ code: "out-of-range", reason: "future", lastDay: "2028-03-01" });
    expect((await t.ops(addDaysKey("2028-03-01", -364), "2028-03-01")).block.end).toBe("2028-03-01");
    expect(await reasonOf(t.ops(addDaysKey("2028-03-01", -365), "2028-03-01"))).toEqual({ code: "out-of-range", reason: "too_long" });
  });

  test("台北跨日：UTC 15:59 與 16:00 的昨天不同", async () => {
    const t = setup({ seed: opsSeed({ last: "2027-01-10" }).seed });
    t.state.now = Date.UTC(2027, 0, 10, 15, 59);
    expect(await reasonOf(t.ops("2027-01-10", "2027-01-10"))).toMatchObject({ reason: "future", lastDay: "2027-01-09" });
    t.state.now = Date.UTC(2027, 0, 10, 16, 0);
    expect((await t.ops("2027-01-10", "2027-01-10")).asOf).toBe("2027-01-10");
  });

  test("彙總還停在前天時查昨天：future 並帶前天", async () => {
    const t = setup({ today: "2027-05-10", seed: opsSeed({ last: "2027-05-08" }).seed });
    t.state.now = Date.parse("2027-05-10T01:00:00+08:00");
    expect(await reasonOf(t.ops("2027-05-09", "2027-05-09"))).toEqual({ code: "out-of-range", reason: "future", lastDay: "2027-05-08" });
  });

  test("還沒有彙總：not_ready", async () => {
    const t = setup({ seed: {} });
    for (const page of PAGES) {
      expect(await reasonOf(t.call({ page, start: "2027-05-01", end: "2027-05-02" })))
        .toEqual({ code: "failed-precondition", reason: "not_ready" });
    }
  });

  test("早於起始日：部分裁切、整段拒絕", async () => {
    const t = setup({ today: "2026-04-01", seed: opsSeed({ last: "2026-03-31" }).seed });
    const out = await t.ops("2026-02-01", "2026-03-05");
    expect(out).toMatchObject({ clamped: true, requested: { start: "2026-02-01", end: "2026-03-05" } });
    expect(out.block).toMatchObject({ start: "2026-02-26", prevStart: "", prevEnd: "" });
    expect(await reasonOf(t.ops("2026-02-01", "2026-02-25")))
      .toEqual({ code: "out-of-range", reason: "before_data", firstDay: "2026-02-26" });
  });

  test("使用分析超過保存期限：expired", async () => {
    const t = setup({ today: "2028-06-01", seed: usageSeed("2028-05-31") });
    const yesterday = "2028-05-31";
    const oldest = addDaysKey(yesterday, -398);
    expect((await t.usage(oldest, addDaysKey(oldest, 6))).window.start).toBe(oldest);
    expect(await reasonOf(t.usage(addDaysKey(oldest, -1), addDaysKey(oldest, 6))))
      .toEqual({ code: "out-of-range", reason: "expired" });
  });
});

describe("頻率與暫存", () => {
  test("第 11 次 rate、別人不受影響、60 秒後恢復；格式錯也計次", async () => {
    const t = setup();
    for (let i = 0; i < 10; i += 1) await reasonOf(t.call(null));
    expect(await reasonOf(t.ops("2027-05-01", "2027-05-02"))).toEqual({ code: "resource-exhausted", reason: "rate" });
    expect((await t.ops("2027-05-01", "2027-05-02", "caller_example_b")).v).toBe(1);
    t.state.now += 59999;
    expect((await reasonOf(t.ops("2027-05-01", "2027-05-02"))).reason).toBe("rate");
    t.state.now += 1;
    expect((await t.ops("2027-05-01", "2027-05-02")).v).toBe(1);
  });

  test("命中只讀版本；10 分鐘後與版本改變後重算", async () => {
    const t = setup({ limiter: open });
    const query = () => t.ops("2027-05-01", "2027-05-10");
    const readsDuring = async () => {
      const before = t.db.reads.length;
      await query();
      return t.db.reads.length - before;
    };
    expect(await readsDuring()).toBe(3);
    expect(await readsDuring()).toBe(1);
    expect(t.logs[t.logs.length - 1][2]).toMatchObject({ hit: true, reads: 1 });
    t.state.now += 10 * 60000 - 1;
    expect(await readsDuring()).toBe(1);
    t.state.now += 1;
    expect(await readsDuring()).toBe(3);
    t.db.store("opsSummary").set("latest", { asOf: "2027-05-31", generatedAt: { toMillis: () => 2000 } });
    expect(await readsDuring()).toBe(3);
  });

  test("第 21 筆擠掉最久沒用的", async () => {
    const t = setup({ limiter: open });
    const query = async (i) => {
      const date = addDaysKey("2027-04-01", i);
      await t.ops(date, date);
      return t.logs[t.logs.length - 1][2].hit;
    };
    for (let i = 0; i < 20; i += 1) await query(i);
    expect(await query(0)).toBe(true);
    expect(await query(20)).toBe(false);
    expect(await query(0)).toBe(true);
    expect(await query(1)).toBe(false);
  });

  test("失敗的結果不進暫存", async () => {
    const t = setup();
    t.db.failOn = "opsDailyStats";
    expect(await reasonOf(t.ops("2027-05-01", "2027-05-02"))).toEqual({ code: "internal", reason: "read_failed" });
    t.db.failOn = "";
    expect((await t.ops("2027-05-01", "2027-05-02")).block.kpi.newUsers.cur).toBeGreaterThan(0);
    expect(t.logs[t.logs.length - 1][2].hit).toBe(false);
  });

  test("改動第一次回傳的物件不影響第二次", async () => {
    const t = setup();
    const first = await t.ops("2027-05-01", "2027-05-10");
    const copy = JSON.parse(JSON.stringify(first));
    first.block.kpi.newUsers.cur = -999;
    first.noshow.trend.points.length = 0;
    first.requested.start = "x";
    expect(await t.ops("2027-05-01", "2027-05-10")).toEqual(copy);
  });
});

describe("數字", () => {
  test("自訂剛好等於近 30 天時，和固定期間相同", async () => {
    const data = opsSeed({ first: "2027-03-01", last: "2027-05-31" });
    const t = setup({ seed: data.seed });
    const { latest, noshow } = buildOpsSummaries({
      asOf: "2027-05-31", dailyByDate: data.byDate, participantByDate: data.participantByDate,
    });
    const fixed = latest.periods.d30;
    const out = await t.ops(addDaysKey("2027-05-31", -29), "2027-05-31");
    for (const key of ["start", "end", "prevStart", "prevEnd", "topEvents", "topHosts", "insights"]) {
      expect(out.block[key]).toEqual(fixed[key]);
    }
    for (const key of ["newUsers", "eventsHeld", "registrations", "attend"]) {
      expect(out.block.kpi[key]).toEqual(fixed.kpi[key]);
    }
    expect(out.block.kpi.activeUsers).toEqual({ cur: null, prev: null });
    const { trend, ...totals } = out.noshow;
    expect(totals).toEqual(noshow.periods.d30);
    expect(trend.points).toHaveLength(30);
  });

  test("使用分析自訂 30 天和 30d 區間相同（不含管理員與寫入時間）", async () => {
    const asOf = addDaysKey(USAGE_FIRST, 59);
    const db = createDb(usageSeed(asOf));
    await runUsageRollup({
      db,
      FieldValue: { serverTimestamp: () => "ts", increment: (n) => n },
      Timestamp: { fromMillis: (ms) => ms },
      nowMs: morningOf(addDaysKey(asOf, 1)),
      pushStartDate: "",
      logger: { log() {}, info() {}, warn() {}, error() {} },
    });
    const { computedAt, staff, ...fixed } = db.store("usageWindows").get("30d");
    const t = setup({ today: addDaysKey(asOf, 1), seed: usageSeed(asOf) });
    const out = await t.usage(addDaysKey(asOf, -29), asOf);
    expect(out.window).toEqual(JSON.parse(JSON.stringify(fixed)));
    expect(out.window.prevDays).toBeGreaterThan(0);
    expect(out.window.push.web.sent).toBeGreaterThan(0);
  });

  test("同一人三天都簽到，參加人數算 1 人", async () => {
    const data = opsSeed({ first: "2027-05-01", last: "2027-05-31" });
    for (const [id, day] of Object.entries(data.seed.opsParticipantDays)) {
      data.seed.opsParticipantDays[id] = { events: [{ checkedInUids: ["m1", "m2", "m3", "m4", "m5"] }] };
      expect(day).toBeDefined();
    }
    const t = setup({ seed: data.seed });
    expect((await t.ops("2027-05-10", "2027-05-12")).block.kpi.joined).toEqual({ cur: 5, prev: 5 });
    for (const id of Object.keys(data.seed.opsParticipantDays)) {
      t.db.store("opsParticipantDays").set(id, { events: [{ checkedInUids: ["m1"] }] });
    }
    expect((await t.ops("2027-05-13", "2027-05-15")).block.kpi.joined).toEqual({ cur: -1, prev: -1 });
  });

  test("遮罩與百分比門檻；回傳不含參加者代號、呼叫者與未遮罩的小數字", async () => {
    const day = (cancelled) => opsDay(0, {
      newcomer: { matured: 5, first: 4, second: 3 }, hostReturn: { matured: 4, again: 2 },
      eventsBrief: [{
        docId: "evt_example_1", title: "範例活動", creatorUid: "host_example_1", creator: "範例主辦", sportTag: "football",
        slot: "wd.am", region: "", max: 4, occupied: 4, promoted: 4, waitLeft: 0, cancelBuckets: [cancelled, 0, 0, 0],
      }],
    });
    const t = setup({
      seed: {
        opsSummary: { latest: { asOf: "2027-05-31", generatedAt: { toMillis: () => 1 } } },
        opsDailyStats: { 20270510: day(19), 20270520: day(20) },
        opsParticipantDays: { 20270510: { events: [{ checkedInUids: ["member_secretmark_1", "member_secretmark_2"] }] } },
      },
    });
    const small = await t.ops("2027-05-10", "2027-05-10");
    expect(small.block.insights).toMatchObject({
      newcomer: { matured: 5, first: -1, second: -1 },
      hosts: { matured: -1, again: -1 },
      capacity: { waited: -1, promoted: -1 },
      cancel: { buckets: [19, 0, 0, 0], refilledPct: null },
    });
    expect(small.block.kpi.joined.cur).toBe(-1);
    expect((await t.ops("2027-05-20", "2027-05-20")).block.insights.cancel.refilledPct).toBe(100);
    const json = JSON.stringify(small);
    expect(json).not.toMatch(/secretmark|caller_example|checkedInUids|eventsBrief|hostReturn|waitLeft|cancelBuckets/);
  });

  test("使用分析 6 天只給總數、7 天有明細，都沒有 staff", async () => {
    const last = addDaysKey(USAGE_FIRST, 59);
    const t = setup({ today: addDaysKey(last, 1), seed: usageSeed(last) });
    const six = (await t.usage(addDaysKey(last, -5), last)).window;
    expect(six.totalsOnly).toBe(true);
    for (const side of [six.cur, six.prev]) expect([side.s, side.p]).toEqual([{}, {}]);
    const seven = (await t.usage(addDaysKey(last, -6), last)).window;
    expect(seven.totalsOnly).toBe(false);
    expect(Object.keys(seven.cur.s).length).toBeGreaterThan(0);
    for (const window of [six, seven]) {
      expect(window).not.toHaveProperty("staff");
      expect(window).not.toHaveProperty("computedAt");
    }
    const early = await t.usage(addDaysKey(USAGE_FIRST, -10), addDaysKey(USAGE_FIRST, 9));
    expect(early).toMatchObject({ clamped: true, window: { start: USAGE_FIRST, days: 10, prevDays: 0 } });
    expect((await reasonOf(t.usage("2026-12-01", "2026-12-23"))).firstDay).toBe(USAGE_FIRST);
  });

  test("31、32、92、93 天的趨勢單位，跨年的週與月", async () => {
    const t = setup({ limiter: open });
    const unit = async (days) => (await t.ops(addDaysKey("2027-05-31", -(days - 1)), "2027-05-31")).block.trend.unit;
    expect([await unit(31), await unit(32), await unit(92), await unit(93)]).toEqual(["day", "week", "week", "month"]);
    const weeks = (await t.ops("2026-12-20", "2027-01-31")).block.trend;
    expect(weeks.unit).toBe("week");
    expect(weeks.points[2]).toMatchObject({ d: "2026-12-28", end: "2027-01-03" });
    const months = (await t.ops("2026-11-01", "2027-02-10")).block.trend;
    expect(months.unit).toBe("month");
    expect(months.points.map((p) => p.d.slice(0, 7))).toEqual(["2026-11", "2026-12", "2027-01", "2027-02"]);
  });

  test("log 欄位剛好是 page、days、hit、reads、ms；參加名單讀不到時不帶識別資料", async () => {
    const t = setup();
    t.db.failOn = "opsParticipantDays";
    const out = await t.ops("2027-05-01", "2027-05-10");
    expect(out.block.kpi.joined).toEqual({ cur: null, prev: null });
    expect(t.logs).toEqual([
      ["warn", "[dashboardRange]", { page: "ops", step: "participants", code: "14" }],
      ["info", "[dashboardRange]", expect.any(Object)],
    ]);
    expect(Object.keys(t.logs[1][2])).toEqual(["page", "days", "hit", "reads", "ms"]);
    expect(t.logs[1][2]).toMatchObject({ page: "ops", days: 10, hit: false, ms: 0 });
    expect(JSON.stringify(t.logs)).not.toMatch(/caller_|host_|範例|2027-/);
  });
});

describe("廣告成效", () => {
  const FIRST = "2027-01-15";
  const adsSeed = (lastDay, { from = "2027-01-10", days = 40 } = {}) => {
    const docs = {};
    for (let i = 0; i < days; i += 1) {
      const date = addDaysKey(from, i);
      if (date > lastDay) break;
      docs[date] = {
        date, s: { web: { guest: { visit: 987654 } } }, t: { _batches: 876543 }, staff: { visit: 765432 },
        ads: { m01a_1: 10, m01a_2: 1, m01a_4: i === 6 ? 1 : 0, other_1: 1, junk_text: 5 },
      };
    }
    return { usageDaily: docs, usageHealth: { latest: { lastDate: lastDay } } };
  };
  const at = (today, seed) => setup({ today, seed, limiter: open });

  test("整段合計後遮罩；回應欄位固定，沒有使用分析的數字、逐日或代號以外的內容", async () => {
    const t = at("2027-01-25", adsSeed("2027-01-24"));
    const out = await t.ads("2027-01-15", "2027-01-18");
    expect(out).toEqual({
      v: 1, page: "ads", asOf: "2027-01-24", requested: { start: "2027-01-15", end: "2027-01-18" }, clamped: false,
      window: {
        start: "2027-01-15", end: "2027-01-18", days: 4, curDays: 4, total: [44, -1, 0, -1],
        creative: [
          { wave: "01", code: "a", counts: [40, -1, 0, -1] }, { wave: "other", code: "other", counts: [-1, 0, 0, 0] },
        ],
        wave: [{ code: "01", counts: [40, -1, 0, -1] }, { code: "other", counts: [-1, 0, 0, 0] }],
        source: [{ code: "m", counts: [40, -1, 0, -1] }, { code: "other", counts: [-1, 0, 0, 0] }],
      },
    });
    expect(t.db.reads).toEqual([
      { name: "usageHealth", docs: 1 }, { name: "usageDaily", docs: 4, fields: ["ads", "missing"] },
    ]);
  });

  test("沒有人進站：全 0、沒有列", async () => {
    const seed = adsSeed("2027-01-24");
    Object.values(seed.usageDaily).forEach((doc) => { delete doc.ads; });
    const out = await at("2027-01-25", seed).ads("2027-01-15", "2027-01-20");
    expect(out.window).toMatchObject({ days: 6, curDays: 6, total: [0, 0, 0, 0], creative: [], wave: [], source: [] });
  });

  test("缺資料的日子不算進有資料的天數：標記 missing、文件不存在；沒有 ads 欄才是 0 次", async () => {
    const seed = adsSeed("2027-01-24");
    // 標記 missing 的那天就算有數字也不加總
    seed.usageDaily["2027-01-16"] = { date: "2027-01-16", missing: true, ads: { m01a_1: 500 } };
    delete seed.usageDaily["2027-01-17"];
    delete seed.usageDaily["2027-01-18"].ads;
    const t = at("2027-01-25", seed);
    expect((await t.ads("2027-01-15", "2027-01-19")).window).toMatchObject({ days: 5, curDays: 3, total: [22, -1, 0, 0] });
    // 天數從起始日算，不含被裁掉的日子
    expect(await t.ads("2027-01-10", "2027-01-17")).toMatchObject({ clamped: true, window: { days: 3, curDays: 1 } });
    // 和使用分析同一段的天數一致
    const usage = (await t.usage("2027-01-15", "2027-01-19")).window;
    expect(usage).toMatchObject({ days: 5, curDays: 3 });
    expect(JSON.stringify(await t.ads("2027-01-16", "2027-01-17"))).not.toContain("500");
  });

  test("使用分析的回應不受每日文件的 ads 影響", async () => {
    const withAds = adsSeed("2027-02-10");
    const without = adsSeed("2027-02-10");
    Object.values(without.usageDaily).forEach((doc) => { delete doc.ads; });
    const range = ["2027-01-20", "2027-02-08"];
    const out = await at("2027-02-11", withAds).usage(...range);
    expect(out).toEqual(await at("2027-02-11", without).usage(...range));
    expect(JSON.stringify(out)).not.toMatch(/ads|m01a|other_1/);
  });

  test("起始日前整段拒絕、跨起始日裁切", async () => {
    const before = at("2027-01-15", adsSeed("2027-01-14"));
    expect(await reasonOf(before.ads("2027-01-01", "2027-01-14")))
      .toEqual({ code: "out-of-range", reason: "before_data", firstDay: FIRST });
    const t = at("2027-01-25", adsSeed("2027-01-24"));
    const out = await t.ads("2027-01-10", "2027-01-16");
    expect(out).toMatchObject({ clamped: true, window: { start: FIRST, end: "2027-01-16", total: [22, -1, 0, -1] } });
  });

  test("起始日前的期間不讀彙總進度；前面的檢查順序不變", async () => {
    const answer = { code: "out-of-range", reason: "before_data", firstDay: FIRST };
    const cases = [
      ["2027-01-14", adsSeed("2027-01-12"), "2027-01-13"], // 凌晨還沒彙總
      ["2027-01-14", { usageDaily: {} }, "2027-01-13"], // 沒有進度文件
      ["2027-01-10", adsSeed("2027-01-09"), "2027-01-14"],
    ];
    for (const [today, seed, end] of cases) {
      const t = at(today, seed);
      t.state.now = Date.parse(`${today}T01:00:00+08:00`);
      expect(await reasonOf(t.ads("2027-01-01", end))).toEqual(answer);
      expect(t.db.reads).toEqual([]);
      expect((await reasonOf(t.ads("2027-01-1", end))).reason).toBe("bad_date");
      expect((await reasonOf(t.ads(end, "2027-01-01"))).reason).toBe("order");
      expect((await reasonOf(t.ads("2027-01-01", end, null))).reason).toBe("sign_in");
      t.state.codes = [PAGE_CODES.usage];
      expect((await reasonOf(t.ads("2027-01-01", end))).reason).toBe("no_permission");
    }
    // 起始日當天起仍照原本：還沒彙總、沒有進度文件
    const first = at("2027-01-16", adsSeed("2027-01-14"));
    expect(await reasonOf(first.ads(FIRST, FIRST))).toMatchObject({ reason: "future", lastDay: "2027-01-14" });
    expect((await reasonOf(at("2027-01-16", { usageDaily: {} }).ads(FIRST, FIRST))).reason).toBe("not_ready");
    // 另外兩頁不變：仍先讀進度
    const other = at("2027-01-14", { usageDaily: {} });
    expect((await reasonOf(other.usage("2026-12-01", "2026-12-02"))).reason).toBe("not_ready");
    expect((await reasonOf(other.ops("2025-01-01", "2025-01-02"))).reason).toBe("not_ready");
  });

  test("還沒彙總、365 與 366 天、超過保存期限", async () => {
    const t = at("2027-01-25", adsSeed("2027-01-23"));
    expect(await reasonOf(t.ads("2027-01-20", "2027-01-24")))
      .toEqual({ code: "out-of-range", reason: "future", lastDay: "2027-01-23" });
    const yesterday = "2028-05-31";
    const later = at("2028-06-01", adsSeed(yesterday));
    expect((await later.ads(addDaysKey(yesterday, -364), yesterday)).window.end).toBe(yesterday);
    expect((await reasonOf(later.ads(addDaysKey(yesterday, -365), yesterday))).reason).toBe("too_long");
    const oldest = addDaysKey(yesterday, -398);
    expect((await later.ads(oldest, addDaysKey(oldest, 6))).window.start).toBe(oldest);
    expect((await reasonOf(later.ads(addDaysKey(oldest, -1), oldest))).reason).toBe("expired");
  });

  test("同一段期間先後查兩頁：暫存不互通；命中暫存後權限被收回也拒絕", async () => {
    const t = at("2027-01-25", adsSeed("2027-01-24"));
    const range = ["2027-01-15", "2027-01-24"];
    const ads = await t.ads(...range);
    const usage = await t.usage(...range);
    expect(ads.window).toHaveProperty("creative");
    expect(usage.window).not.toHaveProperty("creative");
    expect(await t.ads(...range)).toEqual(ads);
    expect(t.logs[t.logs.length - 1][2]).toMatchObject({ page: "ads", hit: true, reads: 1 });
    t.state.codes = [PAGE_CODES.usage];
    expect((await reasonOf(t.ads(...range))).reason).toBe("no_permission");
    t.state.codes = [PAGE_CODES.ads];
    expect((await reasonOf(t.usage(...range))).reason).toBe("no_permission");
  });
});

describe("算失敗的結果不進暫存", () => {
  const query = (t) => t.ops("2027-05-01", "2027-05-10");
  const lastHit = (t) => t.logs.filter((line) => line[0] === "info").pop()[2].hit;

  test("參加名單讀取失敗：這次給 null，恢復後重算", async () => {
    const t = setup();
    t.db.failOn = "opsParticipantDays";
    expect((await query(t)).block.kpi.joined.cur).toBeNull();
    t.db.failOn = "";
    expect((await query(t)).block.kpi.joined.cur).not.toBeNull();
    expect(lastHit(t)).toBe(false);
  });

  test("指標計算失敗：換成正常資料後重算", async () => {
    const t = setup();
    const id = "20270505";
    const good = t.db.store("opsDailyStats").get(id);
    t.db.store("opsDailyStats").set(id, { ...good, eventsBrief: [null] });
    expect((await query(t)).block.insights).toBeNull();
    t.db.store("opsDailyStats").set(id, good);
    expect((await query(t)).block.insights).not.toBeNull();
    expect(lastHit(t)).toBe(false);
  });

  test("資料本來就缺得到的 null 照常暫存；回應沒有 cacheable", async () => {
    const t = setup();
    const id = "20270505";
    const { newcomer, ...rest } = t.db.store("opsDailyStats").get(id);
    t.db.store("opsDailyStats").set(id, rest);
    const first = await query(t);
    expect(first.block.insights.newcomer).toBeNull();
    const second = await query(t);
    expect(lastHit(t)).toBe(true);
    for (const out of [first, second]) expect(JSON.stringify(out)).not.toContain("cacheable");
  });
});

describe("使用分析：上一期早於第一天就沒有上一期", () => {
  const last = addDaysKey(USAGE_FIRST, 59);
  const dailyDocsRead = (db) => db.reads.filter((r) => r.name === "usageDaily").reduce((n, r) => n + r.docs, 0);

  test("上一期剛好從第一天開始有上一期；早一天沒有，只讀本期", async () => {
    const t = setup({ today: addDaysKey(last, 1), seed: usageSeed(last) });
    const full = await t.usage(addDaysKey(USAGE_FIRST, 3), addDaysKey(USAGE_FIRST, 5));
    expect(full.window.prevDays).toBeGreaterThan(0);
    const before = dailyDocsRead(t.db);
    const short = await t.usage(addDaysKey(USAGE_FIRST, 2), addDaysKey(USAGE_FIRST, 4));
    expect(short.window.prevDays).toBe(0);
    expect(short.window.prev).toMatchObject({ all: {}, t: {} });
    expect(dailyDocsRead(t.db) - before).toBe(short.window.days);
  });
});
