"use strict";

const { addDaysKey } = require("../../functions/ops-ltv-report");
const {
  buildDayDocs,
  buildOpsSummaries,
  enumerateDateKeys,
  userInstantMs,
} = require("../../functions/ops-rollup-core");
const {
  OPS_ALL_START,
  buildInsights,
  buildRangeNoShowTrend,
  buildRangeTrend,
  cancelBucketOf,
  computeHostReturn,
  countNewcomer,
  regionOfEvent,
  slotOfStart,
  trendBuckets,
  trendUnitOf,
  uniqueJoined,
} = require("../../functions/ops-insights-core");

const DAY = 86400000;
const HOUR = 3600000;
const at = (date, time) => Date.parse(`${date}T${time}+08:00`);

describe("新會員 30 天內的報名", () => {
  const createdMs = at("2026-03-01", "12:00:00");
  const reg = (eventDocId, data, collectionId = "events") => ({
    collectionId, eventDocId, data: { status: "confirmed", registeredAt: createdMs + DAY, ...data },
  });
  const count = (...registrations) => countNewcomer({ members: [{ createdMs, registrations }], toMs: userInstantMs });
  const one = { matured: 1, first: 1, second: 0 };
  const none = { matured: 1, first: 0, second: 0 };

  test("30 天邊界：前一毫秒算、剛好 30 天不算、註冊前不算", () => {
    expect(count(reg("a", { registeredAt: createdMs + 30 * DAY - 1 }))).toEqual(one);
    expect(count(reg("a", { registeredAt: createdMs + 30 * DAY }))).toEqual(none);
    expect(count(reg("a", { registeredAt: createdMs }))).toEqual(one);
    expect(count(reg("a", { registeredAt: createdMs - 1 }))).toEqual(none);
  });

  test("取消看時間、removed 一律不算、候補算", () => {
    expect(count(reg("a", { status: "cancelled", cancelledAt: createdMs + 2 * DAY }))).toEqual(none);
    expect(count(reg("a", { status: "cancelled", cancelledAt: createdMs + 31 * DAY }))).toEqual(one);
    expect(count(reg("a", { status: "cancelled" }))).toEqual(none);
    expect(count(reg("a", { status: "removed" }))).toEqual(none);
    expect(count(reg("a", { status: "waitlisted" }))).toEqual(one);
  });

  test("同場兩筆算一場、兩場算第二段；同行者與非活動集合不算；ISO 字串時間", () => {
    expect(count(reg("a", {}), reg("a", {}))).toEqual(one);
    expect(count(reg("a", {}), reg("b", {}))).toEqual({ matured: 1, first: 1, second: 1 });
    expect(count(reg("a", { participantType: "companion" }), reg("b", { companionId: "c1" }))).toEqual(none);
    expect(count(reg("a", {}, "tournaments"))).toEqual(none);
    expect(count(reg("a", { registeredAt: "2026-03-02T04:00:00.000Z" }))).toEqual(one);
    expect(count(reg("a", { registeredAt: "無法解讀" }))).toEqual(none);
  });
});

describe("主辦人第一場之後 30 天", () => {
  const brief = (creatorUid, docId) => ({ creatorUid, docId });
  const first = "2026-03-01";
  const due = addDaysKey(first, 30);
  const compute = (map) => computeHostReturn(map, due);

  test("第 30 天算、第 31 天不算；同一天兩場算", () => {
    expect(compute({ [first]: { eventsBrief: [brief("h", "a")] }, [due]: { eventsBrief: [brief("h", "b")] } }))
      .toEqual({ matured: 1, again: 1 });
    expect(compute({ [first]: { eventsBrief: [brief("h", "a")] }, [addDaysKey(first, 31)]: { eventsBrief: [brief("h", "b")] } }))
      .toEqual({ matured: 1, again: 0 });
    expect(compute({ [first]: { eventsBrief: [brief("h", "a"), brief("h", "b")] } })).toEqual({ matured: 1, again: 1 });
    expect(compute({ [first]: { eventsBrief: [brief("h", "a")] } })).toEqual({ matured: 1, again: 0 });
  });

  test("匿名值與空代號不算；更早辦過的不算當天的第一場", () => {
    expect(compute({ [first]: { eventsBrief: [brief("anon_1", "a"), brief("", "b")] } })).toEqual({ matured: 0, again: 0 });
    expect(compute({
      [addDaysKey(first, -1)]: { eventsBrief: [brief("h", "z")] },
      [first]: { eventsBrief: [brief("h", "a")] },
    })).toEqual({ matured: 0, again: 0 });
  });
});

describe("單場欄位", () => {
  test("取消四段邊界", () => {
    const start = at("2026-03-20", "19:00:00");
    const bucket = (hours) => cancelBucketOf(start, start - hours * HOUR);
    expect([bucket(72), bucket(71.999), bucket(24), bucket(23.999), bucket(2), bucket(1.999), bucket(0.001), bucket(0), bucket(-1)])
      .toEqual([0, 1, 1, 2, 2, 3, 3, -1, -1]);
    expect(cancelBucketOf(start, null)).toBe(-1);
    expect(cancelBucketOf(null, start)).toBe(-1);
  });

  test("時段邊界與週末", () => {
    const slot = (date, time) => slotOfStart(at(date, `${time}:00`));
    // 2026-03-20 是星期五
    expect(["04:59", "05:00", "11:59", "12:00", "16:59", "17:00"].map((t) => slot("2026-03-20", t)))
      .toEqual(["wd.night", "wd.am", "wd.am", "wd.pm", "wd.pm", "wd.night"]);
    expect(slot("2026-03-21", "00:30")).toBe("we.night");
    expect(slot("2026-03-22", "13:00")).toBe("we.pm");
    expect(slotOfStart(null)).toBe("");
  });

  test("地區", () => {
    expect(regionOfEvent({ regionEnabled: false, region: "北部" })).toBe("");
    expect(regionOfEvent({ region: " 南部 " })).toBe("南部");
    expect(regionOfEvent({ region: "示意區", cities: ["臺中市"] })).toBe("中部");
    expect(regionOfEvent({ cities: ["台北市", "新北市"] })).toBe("北部");
    expect(regionOfEvent({ cities: ["台北市", "高雄市"] })).toBe("");
    expect(regionOfEvent({ cities: [] })).toBe("");
    expect(regionOfEvent({ region: "constructor" })).toBe("");
    expect(regionOfEvent({})).toBe("");
  });

  test("彙總時寫入地區、時段、遞補、候補中與取消分段", () => {
    const event = {
      _docId: "evt_example_1", id: "evt_example_1", status: "ended", title: "範例活動", creatorUid: "host_example_1",
      date: "2026/03/20 19:00~21:00", max: 2, realCurrent: 2, region: "北部", sportTag: "football",
    };
    const start = at("2026-03-20", "19:00:00");
    const reg = (userId, status, extra = {}) => ({ userId, status, eventId: "evt_example_1", ...extra });
    const day = buildDayDocs({
      dateKey: "2026-03-20",
      events: [event],
      registrationsByDocId: {
        evt_example_1: [
          reg("m1", "confirmed", { promotedAt: start - DAY }),
          reg("m2", "confirmed"),
          reg("m2", "waitlisted"),
          reg("m3", "waitlisted"),
          reg("m3", "waitlisted"),
          reg("m4", "cancelled", { cancelledAt: start - 72 * HOUR }),
          reg("m4", "cancelled", { cancelledAt: new Date(start - 24 * HOUR).toISOString() }),
          reg("m5", "cancelled", { cancelledAt: start - 2 * HOUR }),
          reg("m6", "cancelled", { cancelledAt: start - HOUR }),
          reg("m7", "cancelled", { cancelledAt: start + HOUR }),
          reg("m8", "cancelled", { cancelledAt: start - HOUR, courseAttendanceKind: "leave" }),
          reg("m9", "cancelled"),
          reg("m10", "removed", { cancelledAt: start - HOUR }),
          reg("m11", "cancelled", { cancelledAt: start - HOUR, participantType: "companion" }),
        ],
      },
    });
    expect(day.daily.eventsBrief[0]).toMatchObject({
      region: "北部", slot: "wd.night", promoted: 1, waitLeft: 1, cancelBuckets: [1, 1, 1, 1], confirmed: 2,
    });
  });
});

describe("期間指標", () => {
  const brief = (extra = {}) => ({
    sportTag: "football", region: "北部", slot: "wd.night", max: 10, occupied: 5, promoted: 0, waitLeft: 0,
    cancelBuckets: [0, 0, 0, 0], ...extra,
  });
  const many = (n, extra) => Array.from({ length: n }, () => brief(extra));
  const daily = (extra = {}) => ({ newcomer: { matured: 3, first: 2, second: 0 }, hostReturn: { matured: 3, again: 1 }, ...extra });

  test("先加總再遮罩", () => {
    const out = buildInsights(many(5, { waitLeft: 1, cancelBuckets: [1, 0, 0, 0] }), [daily(), daily()]);
    expect(out.newcomer).toEqual({ matured: 6, first: -1, second: 0 });
    expect(out.hosts).toEqual({ matured: 6, again: -1 });
    expect(out.supply.short).toEqual([{ sport: "football", region: "北部", slot: "wd.night", events: 5, waiting: 5 }]);
    expect(out.capacity).toEqual({ capped: 5, full: 0, waited: 5, promoted: 0 });
    expect(out.cancel.buckets).toEqual([5, 0, 0, 0]);
    const small = buildInsights([brief({ waitLeft: 1, promoted: 3 })], [daily()]);
    expect(small.capacity).toEqual({ capped: 1, full: 0, waited: -1, promoted: -1 });
  });

  test("供需：4 場不列、5 場列；填滿率 49.9% 顯示 49、50% 不列；各取 5 列", () => {
    expect(buildInsights(many(4, { waitLeft: 2 }), [daily()]).supply).toEqual({ cells: 0, short: [], loose: [] });
    expect(buildInsights(many(5, { max: 0, waitLeft: 2 }), [daily()]).supply.cells).toBe(0);
    expect(buildInsights(many(5, { slot: "" }), [daily()]).supply.cells).toBe(0);
    const ratio = (occupied) => buildInsights(many(5, { max: 1000, occupied }), [daily()]).supply.loose;
    expect(ratio(499)).toEqual([{ sport: "football", region: "北部", slot: "wd.night", events: 5, fillPct: 49 }]);
    expect(ratio(500)).toEqual([]);
    expect(buildInsights(many(5, { max: 3, occupied: 0 }), [daily()]).supply.loose).toEqual([]);
    const sports = ["football", "basketball", "tennis", "yoga", "dance", "badminton"];
    const out = buildInsights(sports.flatMap((sportTag, i) => many(5, { sportTag, waitLeft: i + 1, occupied: 1 })), [daily()]).supply;
    expect(out.cells).toBe(6);
    expect(out.short.map((row) => row.sport)).toEqual(["badminton", "dance", "yoga", "tennis", "basketball"]);
    expect(out.loose).toHaveLength(5);
    expect(out.loose.map((row) => row.sport)).not.toContain("yoga");
    expect(buildInsights(many(5, { sportTag: "示意運動", waitLeft: 1 }), [daily()]).supply.short[0].sport).toBe("other");
  });

  test("取消後補滿百分比：分母 19 不給、20 給；分子 1～4 不給", () => {
    const rows = (full, open) => [
      brief({ max: 2, occupied: 2, cancelBuckets: [full, 0, 0, 0] }),
      brief({ cancelBuckets: [open, 0, 0, 0] }),
      brief({ max: 0, cancelBuckets: [9, 0, 0, 0] }),
    ];
    const pct = (full, open) => buildInsights(rows(full, open), [daily()]).cancel.refilledPct;
    expect(pct(10, 9)).toBeNull();
    expect(pct(10, 10)).toBe(50);
    expect(pct(4, 16)).toBeNull();
    expect(pct(5, 15)).toBe(25);
    expect(pct(0, 20)).toBe(0);
  });

  test("缺欄位只影響那一組；沒有任何彙總全部 null；有彙總沒活動給 0", () => {
    const noNewcomer = buildInsights([brief()], [daily(), daily({ newcomer: undefined })]);
    expect(noNewcomer.newcomer).toBeNull();
    expect(noNewcomer.hosts).not.toBeNull();
    expect(noNewcomer.supply).not.toBeNull();
    const oldBrief = buildInsights([brief(), brief({ cancelBuckets: undefined })], [daily()]);
    expect([oldBrief.supply, oldBrief.capacity, oldBrief.cancel]).toEqual([null, null, null]);
    expect(oldBrief.newcomer).not.toBeNull();
    expect(Object.values(buildInsights([], []))).toEqual([null, null, null, null, null]);
    expect(buildInsights([], [daily()])).toMatchObject({
      supply: { cells: 0, short: [], loose: [] },
      capacity: { capped: 0, full: 0, waited: 0, promoted: 0 },
      cancel: { buckets: [0, 0, 0, 0], refilledPct: null },
    });
  });

  test("參加人數：跨日去重，匿名值與測試帳號不算；沒有名單回 null", () => {
    const qa = `U${"0".repeat(28)}0001`;
    const day = (...uids) => ({ events: [{ checkedInUids: uids }] });
    expect(uniqueJoined([day("m1"), day("m1", "anon_x", qa), day("m1")])).toBe(1);
    expect(uniqueJoined([])).toBeNull();
    expect(uniqueJoined([null])).toBeNull();
    expect(uniqueJoined([day()])).toBe(0);
  });

  test("趨勢單位與切點：31、32、92、93 天；跨年的週與月", () => {
    expect([31, 32, 92, 93].map(trendUnitOf)).toEqual(["day", "week", "week", "month"]);
    const weeks = trendBuckets("2026-12-22", "2027-01-31");
    expect(weeks.unit).toBe("week");
    expect(weeks.points.slice(0, 2)).toEqual([{ d: "2026-12-22", end: "2026-12-27" }, { d: "2026-12-28", end: "2027-01-03" }]);
    const months = trendBuckets("2026-11-15", "2027-02-20");
    expect(months.unit).toBe("month");
    expect(months.points).toEqual([
      { d: "2026-11-15", end: "2026-11-30" }, { d: "2026-12-01", end: "2026-12-31" },
      { d: "2027-01-01", end: "2027-01-31" }, { d: "2027-02-01", end: "2027-02-20" },
    ]);
  });

  test("趨勢：整段缺彙總是 null、部分缺用有的；參加人數逐點去重後遮罩", () => {
    const dailyByDate = { "2026-03-02": { users: { newUsers: 2 }, attend: { counted: 3, noShow: 1 } } };
    const participantByDate = { "2026-03-02": { events: [{ checkedInUids: ["m1"] }] } };
    const range = { start: "2026-03-02", end: "2026-04-12", dailyByDate };
    const trend = buildRangeTrend({ ...range, participantByDate });
    expect(trend.points[0]).toMatchObject({ d: "2026-03-02", end: "2026-03-08", newUsers: 2, eventsHeld: 0, counted: 3, joined: -1 });
    expect(trend.points[1]).toMatchObject({ newUsers: null, counted: null, countedEvents: null, joined: null });
    expect(buildRangeTrend({ ...range, participantByDate: null }).points[0].joined).toBeNull();
    expect(buildRangeNoShowTrend(range).points.slice(0, 2)).toEqual([
      { d: "2026-03-02", end: "2026-03-08", noShow: 1, counted: 3, countedEvents: 0 },
      { d: "2026-03-09", end: "2026-03-15", noShow: null, counted: null, countedEvents: null },
    ]);
  });
});

describe("全部期間與天數上限", () => {
  test("775、801、3,660 天正確；3,661 天丟錯", () => {
    const start = "2026-02-26";
    for (const days of [775, 801, 3660]) {
      const keys = enumerateDateKeys(start, addDaysKey(start, days - 1));
      expect(keys).toHaveLength(days);
      expect(keys[keys.length - 1]).toBe(addDaysKey(start, days - 1));
    }
    expect(() => enumerateDateKeys(start, addDaysKey(start, 3660))).toThrow("DATE_RANGE_TOO_LONG");
  });

  test("全部：沒有上一期、沒有活躍用戶；參加人數三天同一人算 1", () => {
    const dailyByDate = {};
    const participantByDate = {};
    for (let i = 0; i < 6; i += 1) {
      const date = addDaysKey("2026-03-01", i);
      dailyByDate[date] = { users: { newUsers: 1 }, events: { held: 1 }, eventsBrief: [] };
      participantByDate[date] = { events: [{ checkedInUids: ["m1", "m2", "m3", "m4", "m5"] }] };
    }
    const { latest, noshow } = buildOpsSummaries({ asOf: "2026-03-06", dailyByDate, participantByDate });
    const all = latest.periods.all;
    expect(all).toMatchObject({ start: OPS_ALL_START, end: "2026-03-06", prevStart: "", prevEnd: "", prevComplete: false });
    expect(all.kpi.activeUsers).toEqual({ cur: null, prev: null });
    expect(all.kpi.joined).toEqual({ cur: 5, prev: null });
    expect(all.kpi.newUsers).toEqual({ cur: 6, prev: null });
    expect(all.trend.unit).toBe("day");
    expect(noshow.periods.all).toMatchObject({ prevNoShow: 0, prevCounted: 0, prevCountedEvents: 0 });
    expect(noshow.periods.all.trend.points.map((p) => [p.d, p.end])).toEqual(all.trend.points.map((p) => [p.d, p.end]));
    for (const key of ["d7", "d30", "d60", "d90"]) expect(latest.periods[key]).toHaveProperty("insights");
    expect(latest.periods.m12).not.toHaveProperty("insights");
    expect(latest.periods.d30.kpi).not.toHaveProperty("joined");
  });

  test("最多列數的 latest 小於 200 KB，且不含參加者代號", () => {
    const asOf = "2029-03-31";
    const sports = ["football", "basketball", "tennis", "yoga", "dance", "badminton", "running"];
    const dailyByDate = {};
    const participantByDate = {};
    let i = 0;
    for (const date of enumerateDateKeys(OPS_ALL_START, asOf)) {
      i += 1;
      const eventsBrief = sports.map((sportTag, n) => ({
        docId: `evt_example_${i}_${n}`, title: "範例活動".repeat(10), creatorUid: `host_example_${(i + n) % 40}`,
        creator: "範例主辦".repeat(5), sportTag, region: "東部&外島", slot: "we.night", max: 20, occupied: 3 + n,
        confirmed: 6, counted: 6, completed: 5, noShow: 1, waitLeft: 3, promoted: 2, cancelBuckets: [2, 2, 2, 2],
      }));
      dailyByDate[date] = {
        users: { newUsers: 12345, activeSnapshot: { d7: 90000, d30: 90000, d60: 90000, d90: 90000, d365: 90000 } },
        events: { held: 12345 }, regs: { confirmed: 12345 },
        attend: { completed: 12345, counted: 12345, countedEvents: 12345, noShow: 123 },
        newcomer: { matured: 100, first: 50, second: 20 }, hostReturn: { matured: 10, again: 5 }, eventsBrief,
      };
      participantByDate[date] = { events: [{ checkedInUids: [`member_secretmark_${i}`] }] };
    }
    const lowFill = {
      upcomingLowFill: Array.from({ length: 40 }, (_, n) => ({ docId: `evt_example_low_${n}`, title: "範例活動".repeat(10), startMs: 1, max: 20, occupiedAtRun: 1 })),
      upcomingLowFillOverflow: 99,
    };
    const { latest } = buildOpsSummaries({ asOf, dailyByDate, participantByDate, lowFill });
    expect(latest.periods.all.insights.supply.short).toHaveLength(5);
    expect(latest.periods.all.trend.points.length).toBeGreaterThan(36);
    const json = JSON.stringify(latest);
    expect(Buffer.byteLength(json)).toBeLessThan(200 * 1024);
    expect(json).not.toContain("secretmark");
  });

  test("新指標算失敗時給 null，其他數字照常", () => {
    const steps = [];
    const dailyByDate = { "2026-03-01": { users: { newUsers: 2 }, eventsBrief: [null] } };
    const participantByDate = { get "2026-03-01"() { throw new Error("示意錯誤"); } };
    const { latest } = buildOpsSummaries({
      asOf: "2026-03-01", dailyByDate, participantByDate, onInsightsError: (step) => steps.push(step),
    });
    expect(latest.periods.all.insights).toBeNull();
    expect(latest.periods.all.kpi.joined).toEqual({ cur: null, prev: null });
    expect(latest.periods.all.trend).toBeNull();
    expect(latest.periods.all.kpi.newUsers.cur).toBe(2);
    expect(new Set(steps)).toEqual(new Set(["insights", "joined", "trend"]));
  });
});

describe("補滿百分比兩側都遮", () => {
  test.each([[19, 1, null], [1, 19, null], [20, 0, 100], [15, 5, 75]])("額滿 %i、未滿 %i → %s", (full, open, expected) => {
    const base = { sportTag: "football", region: "北部", slot: "wd.night", promoted: 0, waitLeft: 0 };
    const out = buildInsights([
      { ...base, max: 2, occupied: 2, cancelBuckets: [full, 0, 0, 0] },
      { ...base, max: 10, occupied: 5, cancelBuckets: [open, 0, 0, 0] },
    ], [{}]);
    expect(out.cancel.refilledPct).toBe(expected);
  });
});

describe("主辦人第一場只看固定起始日之後", () => {
  // 起始日前有一場；起始日後第一場是 03-01，滿 30 天是 03-31
  const dailyByDate = {
    "2026-02-20": { eventsBrief: [{ creatorUid: "h", docId: "z" }] },
    "2026-03-01": { eventsBrief: [{ creatorUid: "h", docId: "a" }] },
  };

  test("更早的活動不影響", () => {
    expect(computeHostReturn(dailyByDate, "2026-03-31")).toEqual({ matured: 1, again: 0 });
    expect(computeHostReturn(dailyByDate, "2026-03-22")).toEqual({ matured: 0, again: 0 });
  });
});
