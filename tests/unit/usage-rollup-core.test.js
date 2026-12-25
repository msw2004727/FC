"use strict";

const {
  emptyTotals,
  addTotals,
  pickMetrics,
  accumulateWindow,
  buildWindow,
  evaluateDataAlerts,
  evaluateStall,
} = require("../../functions/usage-rollup-core");

describe("usage-rollup-core", () => {
  test("emptyTotals 回三個空 map", () => {
    expect(emptyTotals()).toEqual({ s: {}, t: {}, staff: {} });
  });

  test("addTotals 只加正整數並略過危險鍵", () => {
    const target = emptyTotals();
    const src = JSON.parse(
      '{"s":{"web":{"guest":{"dev_day":2,"zero":0,"neg":-1,"frac":1.5,"__proto__":7,"constructor":7,"prototype":7}}},' +
        '"t":{"ac_x":3,"ac_zero":0},"staff":{"act":4}}'
    );
    addTotals(target, src);
    addTotals(target, {
      s: { web: { guest: { dev_day: 1 } } },
      t: { ac_x: 2 },
      staff: { act: 1 },
    });
    expect(target.s).toEqual({ web: { guest: { dev_day: 3 } } });
    expect(target.t).toEqual({ ac_x: 5 });
    expect(target.staff).toEqual({ act: 5 });
  });

  test("addTotals 略過危險的 platform 與 identity 鍵", () => {
    const target = emptyTotals();
    const src = JSON.parse(
      '{"s":{"__proto__":{"guest":{"dev_day":1}},"web":{"constructor":{"dev_day":1},"guest":{"dev_day":1}}},"t":{},"staff":{}}'
    );
    addTotals(target, src);
    expect(target.s).toEqual({ web: { guest: { dev_day: 1 } } });
  });

  test("pickMetrics 回 12 個主指標", () => {
    const totals = {
      s: {
        web: {
          guest: {
            dev_day: 1,
            visit: 2,
            dev_new: 3,
            pv_a: 4,
            pv_b: 5,
            fl_signup_1: 6,
            fl_signup_4: 7,
            fl_login_1: 8,
            fl_login_2: 9,
            fl_create_event_5: 10,
            fl_checkin_4: 11,
            other: 99,
          },
        },
        ios: { member: { dev_day: 1, pv_a: 1, fl_login_2: 1 } },
      },
      t: { ac_click: 7, ac_submit_err: 2, ac_errx: 3, _batches: 9 },
      staff: { act: 100 },
    };
    const m = pickMetrics(totals);
    expect(m).toEqual({
      dev_day: 2,
      visit: 2,
      dev_new: 3,
      page_views: 10,
      signup_view: 6,
      signup_ok: 7,
      login_start: 8,
      login_ok: 10,
      create_event_ok: 10,
      checkin_ok: 11,
      actions: 12,
      action_errors: 2,
    });
    expect(Object.keys(m)).toHaveLength(12);
  });

  test("buildWindow：先合計再遮罩，同平台 3＋3 → s 為 -1、p 為 6", () => {
    const cur = {
      s: {
        web: { guest: { dev_day: 3, pv_a: 1 }, member: { dev_day: 3 } },
        ios: { guest: { pv_a: 4 } },
      },
      t: { ac_click: 5, _batches: 9 },
      staff: { act: 1 },
    };
    const w = buildWindow({
      days: 7,
      asOf: "2025-03-14",
      cur,
      prev: emptyTotals(),
      curDays: 1,
      prevDays: 0,
      series: [],
      includeStaff: false,
    });
    expect(w.cur.s.web.guest.dev_day).toBe(-1);
    expect(w.cur.s.web.member.dev_day).toBe(-1);
    expect(w.cur.s.web.guest.pv_a).toBe(-1);
    expect(w.cur.p.web.dev_day).toBe(6);
    expect(w.cur.p.ios.pv_a).toBe(-1);
    expect(w.cur.all.dev_day).toBe(6);
    expect(w.cur.all.pv_a).toBe(5);
    expect(w.cur.t).toEqual({ ac_click: 5, _batches: 9 });
    expect(w.staff).toBeUndefined();
    expect(w.cur.staff).toBeUndefined();
  });

  test("buildWindow：界線 1、4、5 與 0，staff 只在 includeStaff", () => {
    const cur = {
      s: { web: { guest: { a: 1, b: 4, c: 5, d: 0 } } },
      t: {},
      staff: {},
    };
    const w = buildWindow({
      days: 28,
      asOf: "2025-03-14",
      cur,
      prev: emptyTotals(),
      curDays: 1,
      prevDays: 0,
      series: [],
      includeStaff: true,
    });
    expect(w.cur.s.web.guest).toEqual({ a: -1, b: -1, c: 5 });
    expect(w.cur.p.web).toEqual({ a: -1, b: -1, c: 5 });
    expect(w.cur.all).toEqual({ a: 1, b: 4, c: 5 });
    expect(w.staff).toEqual({});
    expect(w.prev.staff).toBeUndefined();
  });

  test("evaluateDataAlerts：收包 0 只回一條", () => {
    const lines = evaluateDataAlerts({
      recent: [10, 10, 10, 10, 10],
      daysSinceStart: 10,
      today: { batches: 0, dropped: 5, unknown: 50, bad: 50, units: 1000 },
    });
    expect(lines).toEqual(["昨天收到 0 包"]);
  });

  test("evaluateDataAlerts：未滿 7 天或樣本不足不判斷", () => {
    expect(
      evaluateDataAlerts({
        recent: [5, 5, 5, 5, 5],
        daysSinceStart: 6,
        today: { batches: 1, dropped: 0, unknown: 0, bad: 0, units: 1000 },
      })
    ).toEqual([]);
    expect(
      evaluateDataAlerts({
        recent: [5, 5, 5, 5],
        daysSinceStart: 30,
        today: { batches: 1, dropped: 0, unknown: 0, bad: 0, units: 1000 },
      })
    ).toEqual([]);
    expect(
      evaluateDataAlerts({
        recent: [5, 5, 5, 5, 5],
        daysSinceStart: 7,
        today: { batches: 1, dropped: 0, unknown: 0, bad: 0, units: 1000 },
      })
    ).toEqual([expect.stringMatching(/^昨天收到 \d+ 包，前 7 日中位數 \d+ 包$/)]);
  });

  test("evaluateDataAlerts：收包數高低界線（0.5 倍與 5 倍）", () => {
    const recent = [10, 10, 10, 10, 10];
    const base = { dropped: 0, unknown: 0, bad: 0, units: 1000 };
    expect(
      evaluateDataAlerts({ recent, daysSinceStart: 7, today: { ...base, batches: 4 } })
    ).toEqual([expect.stringMatching(/^昨天收到 \d+ 包，前 7 日中位數 \d+ 包$/)]);
    expect(
      evaluateDataAlerts({ recent, daysSinceStart: 7, today: { ...base, batches: 5 } })
    ).toEqual([]);
    expect(
      evaluateDataAlerts({ recent, daysSinceStart: 7, today: { ...base, batches: 51 } })
    ).toEqual([expect.stringMatching(/^昨天收到 \d+ 包，前 7 日中位數 \d+ 包$/)]);
    expect(
      evaluateDataAlerts({ recent, daysSinceStart: 7, today: { ...base, batches: 50 } })
    ).toEqual([]);
  });

  test("evaluateDataAlerts：中位數為 0 時略過收包數判斷", () => {
    expect(
      evaluateDataAlerts({
        recent: [0, 0, 0, 0, 0],
        daysSinceStart: 10,
        today: { batches: 3, dropped: 0, unknown: 0, bad: 0, units: 10 },
      })
    ).toEqual([]);
  });

  test("evaluateDataAlerts：未知或壞鍵比例界線", () => {
    const recent = [10, 10, 10, 10, 10];
    expect(
      evaluateDataAlerts({
        recent,
        daysSinceStart: 7,
        today: { batches: 10, dropped: 0, unknown: 0, bad: 2, units: 100 },
      })
    ).toEqual([expect.stringContaining("未知或格式錯誤")]);
    expect(
      evaluateDataAlerts({
        recent,
        daysSinceStart: 7,
        today: { batches: 10, dropped: 0, unknown: 0, bad: 1, units: 100 },
      })
    ).toEqual([]);
  });

  test("evaluateDataAlerts：丟棄比例界線", () => {
    const recent = [100, 100, 100, 100, 100];
    expect(
      evaluateDataAlerts({
        recent,
        daysSinceStart: 7,
        today: { batches: 100, dropped: 2, unknown: 0, bad: 0, units: 1000 },
      })
    ).toEqual([expect.stringMatching(/^丟棄 \d+ 包/)]);
    expect(
      evaluateDataAlerts({
        recent,
        daysSinceStart: 7,
        today: { batches: 100, dropped: 1, unknown: 0, bad: 0, units: 1000 },
      })
    ).toEqual([]);
  });

  test("evaluateStall：沒有健康文件不警示", () => {
    const nowMs = Date.parse("2025-03-15T10:00:00+08:00");
    expect(evaluateStall({ health: null, startDate: "2025-01-01", nowMs })).toEqual([]);
  });

  test("evaluateStall：47 小時不警示、49 小時警示", () => {
    const nowMs = Date.parse("2025-03-15T10:00:00+08:00");
    const hour = 3600000;
    expect(
      evaluateStall({
        health: { lastRunAt: nowMs - 47 * hour, lastDate: "2025-03-14" },
        startDate: "",
        nowMs,
      })
    ).toEqual([]);
    expect(
      evaluateStall({
        health: { lastRunAt: nowMs - 49 * hour, lastDate: "2025-03-14" },
        startDate: "",
        nowMs,
      })
    ).toEqual(["每日彙總超過 48 小時沒有執行"]);
  });

  test("evaluateStall：lastRunAt 為 Timestamp 物件時用 toMillis", () => {
    const nowMs = Date.parse("2025-03-15T10:00:00+08:00");
    const health = {
      lastRunAt: { toMillis: () => nowMs - 1000 },
      lastDate: "2025-03-14",
    };
    expect(evaluateStall({ health, startDate: "2025-01-01", nowMs })).toEqual([]);
  });

  test("evaluateStall：lastDate 落後 3 天警示、2 天不警示", () => {
    const nowMs = Date.parse("2025-03-15T10:00:00+08:00");
    expect(
      evaluateStall({
        health: { lastRunAt: nowMs, lastDate: "2025-03-11" },
        startDate: "2025-01-01",
        nowMs,
      })
    ).toEqual([expect.stringMatching(/最後成功日期 \d{4}-\d{2}-\d{2}$/)]);
    expect(
      evaluateStall({
        health: { lastRunAt: nowMs, lastDate: "2025-03-12" },
        startDate: "2025-01-01",
        nowMs,
      })
    ).toEqual([]);
  });

  test("evaluateStall：startDate 空時不看 lastDate", () => {
    const nowMs = Date.parse("2025-03-15T10:00:00+08:00");
    expect(
      evaluateStall({
        health: { lastRunAt: nowMs, lastDate: "2025-01-01" },
        startDate: "",
        nowMs,
      })
    ).toEqual([]);
  });

  test("evaluateStall：沒有 lastDate 時以 startDate 前一天判斷", () => {
    const nowMs = Date.parse("2025-03-15T10:00:00+08:00");
    expect(
      evaluateStall({
        health: { lastRunAt: nowMs },
        startDate: "2025-03-10",
        nowMs,
      })
    ).toEqual([expect.stringMatching(/最後成功日期 \d{4}-\d{2}-\d{2}$/)]);
  });
});

test("buildWindow：前期的 s 與 p 也遮罩，all 不遮罩", () => {
  const prev = { s: { web: { guest: { visit: 3 }, member: { visit: 1 } } }, t: {}, staff: { visit: 9 } };
  const w = buildWindow({ days: 28, asOf: "2025-03-14", cur: emptyTotals(), prev, curDays: 0, prevDays: 1, series: [], includeStaff: true });
  expect(w.prev).toEqual({ s: { web: { guest: { visit: -1 }, member: { visit: -1 } } }, p: { web: { visit: -1 } }, all: { visit: 4 }, t: {} });
  expect(w.staff).toEqual({});
});

describe("區間的新欄位", () => {
  const { maskCount } = require("../../functions/dashboard-mask");
  const base = { days: 7, asOf: "2025-03-14", start: "2025-03-08", end: "2025-03-14", curDays: 1, prevDays: 0, series: [] };
  const totals = () => addTotals(emptyTotals(), {
    s: { web: { guest: { dev_day: 3, visit: 9 } } },
    t: { tb_event: 4, tb_team: 5, tb_reply: 1, ac_x_ok: 4, rs_y: 1, _batches: 2 },
  });

  test("maskCount 邊界", () => {
    expect([null, undefined, 0, 1, 4, 5, 6].map(maskCount)).toEqual([null, null, 0, -1, -1, 5, 6]);
  });

  test("tb_ 遮罩、0 不寫鍵；ac_、rs_ 不變；all 不遮", () => {
    const cur = totals();
    cur.t.tb_message = 0;
    const doc = buildWindow({ ...base, cur, prev: totals() });
    const t = { tb_event: -1, tb_team: 5, tb_reply: -1, ac_x_ok: 4, rs_y: 1, _batches: 2 };
    expect(doc.cur.t).toEqual(t);
    expect(doc.prev.t).toEqual(t);
    expect(doc.cur.all).toEqual({ dev_day: 3, visit: 9 });
    expect(doc.cur.p.web).toEqual({ dev_day: -1, visit: 9 });
    expect(doc).toMatchObject({ start: "2025-03-08", end: "2025-03-14", totalsOnly: false, push: null });
  });

  test("totalsOnly：s 與 p 清空，all 與 t 照給", () => {
    const doc = buildWindow({ ...base, cur: totals(), prev: totals(), totalsOnly: true });
    expect(doc.totalsOnly).toBe(true);
    for (const side of [doc.cur, doc.prev]) {
      expect(side.s).toEqual({});
      expect(side.p).toEqual({});
      expect(side.all).toEqual({ dev_day: 3, visit: 9 });
    }
  });

  test("push：加總後逐欄遮罩；兩邊都沒有是 null", () => {
    expect(buildWindow({ ...base, push: { web: { sent: 5, accepted: 4 }, iosApp: null } }).push)
      .toEqual({ web: { sent: 5, accepted: -1 }, iosApp: null });
    expect(buildWindow({ ...base, push: { web: null, iosApp: null } }).push).toBeNull();
    expect(buildWindow({ ...base, push: { web: { sent: 0, accepted: 0 }, iosApp: null } }).push)
      .toEqual({ web: { sent: 0, accepted: 0 }, iosApp: null });
  });

  test("accumulateWindow：缺日與 missing 是 null；上一期分開；沒有上一期傳空字串", () => {
    const day = (n, sent) => ({ s: { web: { guest: { visit: n } } }, t: {}, push: { web: { sent, accepted: sent }, iosApp: null } });
    const dailyByDate = new Map([
      ["2025-03-01", day(1, 1)], ["2025-03-02", day(2, 2)], ["2025-03-03", { missing: true }], ["2025-03-04", day(4, 3)],
    ]);
    const sums = accumulateWindow({ dailyByDate, curStart: "2025-03-03", curEnd: "2025-03-05", prevStart: "2025-03-01", prevEnd: "2025-03-02" });
    expect(sums.curDays).toBe(1);
    expect(sums.prevDays).toBe(2);
    expect(sums.cur.s.web.guest.visit).toBe(4);
    expect(sums.prev.s.web.guest.visit).toBe(3);
    expect(sums.push).toEqual({ web: { sent: 3, accepted: 3 }, iosApp: null });
    expect(sums.series.map((x) => [x.d, x.m && x.m.visit])).toEqual([["2025-03-03", null], ["2025-03-04", 4], ["2025-03-05", null]]);
    expect(accumulateWindow({ dailyByDate, curStart: "2025-03-01", curEnd: "2025-03-02" }).prevDays).toBe(0);
  });
});
