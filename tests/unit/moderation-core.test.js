"use strict";

const core = require("../../functions/moderation-core");

const HOUR_MS = 60 * 60 * 1000;

describe("moderation-core 常數", () => {
  it("兩組原因代碼逐字相同", () => {
    expect(core.REPORT_REASONS_PEOPLE).toEqual([
      "harassment",
      "spam",
      "inappropriate",
      "impersonation",
      "privacy",
      "other",
    ]);
    expect(core.REPORT_REASONS_CONTENT).toEqual([
      "fake",
      "spam",
      "inappropriate",
      "impersonation",
      "privacy",
      "other",
    ]);
  });

  it("reasonsFor 回傳對應組別，未知型別回 null", () => {
    expect(core.reasonsFor("user")).toBe(core.REPORT_REASONS_PEOPLE);
    expect(core.reasonsFor("pmPeer")).toBe(core.REPORT_REASONS_PEOPLE);
    expect(core.reasonsFor("comment")).toBe(core.REPORT_REASONS_PEOPLE);
    expect(core.reasonsFor("reply")).toBe(core.REPORT_REASONS_PEOPLE);
    expect(core.reasonsFor("event")).toBe(core.REPORT_REASONS_CONTENT);
    expect(core.reasonsFor("team")).toBe(core.REPORT_REASONS_CONTENT);
    expect(core.reasonsFor("unknown")).toBeNull();
  });
});

describe("parseReportInput", () => {
  it("六種型別成功案例", () => {
    const cases = [
      {
        input: { targetType: "user", uid: "u_1", reason: "harassment", detail: "  bad  " },
        expectedIds: { uid: "u_1" },
        expectedDetail: "bad",
      },
      {
        input: { targetType: "pmPeer", uid: "u_1", reason: "spam" },
        expectedIds: { uid: "u_1" },
        expectedDetail: "",
      },
      {
        input: { targetType: "comment", eventId: "e_1", commentId: "c_1", reason: "spam" },
        expectedIds: { eventId: "e_1", commentId: "c_1" },
        expectedDetail: "",
      },
      {
        input: { targetType: "reply", eventId: "e_1", commentId: "c_1", replyId: "r_1", reason: "spam" },
        expectedIds: { eventId: "e_1", commentId: "c_1", replyId: "r_1" },
        expectedDetail: "",
      },
      {
        input: { targetType: "event", eventId: "e_1", reason: "fake" },
        expectedIds: { eventId: "e_1" },
        expectedDetail: "",
      },
      {
        input: { targetType: "team", teamId: "t_1", reason: "fake" },
        expectedIds: { teamId: "t_1" },
        expectedDetail: "",
      },
    ];

    cases.forEach(({ input, expectedIds, expectedDetail }) => {
      const result = core.parseReportInput(input);
      expect(result.ok).toBe(true);
      expect(result.value.targetType).toBe(input.targetType);
      expect(result.value.ids).toEqual(expectedIds);
      expect(result.value.reason).toBe(input.reason);
      expect(result.value.detail).toBe(expectedDetail);
    });
  });

  it("多任何一個 key 失敗（含 reportedUid）", () => {
    expect(core.parseReportInput({
      targetType: "user",
      uid: "u_1",
      reason: "spam",
      reportedUid: "u_2",
    })).toEqual({ ok: false });
    expect(core.parseReportInput({
      targetType: "user",
      uid: "u_1",
      reason: "spam",
      extra: true,
    })).toEqual({ ok: false });
  });

  it("型別帶錯 id key 失敗", () => {
    expect(core.parseReportInput({
      targetType: "user",
      uid: "u_1",
      eventId: "e_1",
      reason: "spam",
    })).toEqual({ ok: false });
    expect(core.parseReportInput({
      targetType: "event",
      eventId: "e_1",
      commentId: "c_1",
      reason: "fake",
    })).toEqual({ ok: false });
  });

  it("id 不合格失敗", () => {
    expect(core.parseReportInput({
      targetType: "user",
      uid: "bad id",
      reason: "spam",
    })).toEqual({ ok: false });
    expect(core.parseReportInput({
      targetType: "user",
      uid: "a".repeat(129),
      reason: "spam",
    })).toEqual({ ok: false });
  });

  it("原因不在該組失敗", () => {
    expect(core.parseReportInput({
      targetType: "event",
      eventId: "e_1",
      reason: "harassment",
    })).toEqual({ ok: false });
    expect(core.parseReportInput({
      targetType: "user",
      uid: "u_1",
      reason: "fake",
    })).toEqual({ ok: false });
  });

  it("other 無說明失敗、有說明成功", () => {
    expect(core.parseReportInput({
      targetType: "user",
      uid: "u_1",
      reason: "other",
    })).toEqual({ ok: false });
    expect(core.parseReportInput({
      targetType: "user",
      uid: "u_1",
      reason: "other",
      detail: "   ",
    })).toEqual({ ok: false });

    const result = core.parseReportInput({
      targetType: "user",
      uid: "u_1",
      reason: "other",
      detail: "說明",
    });
    expect(result.ok).toBe(true);
    expect(result.value.detail).toBe("說明");
  });

  it("說明 300 字（含 emoji）成功、301 失敗", () => {
    const okResult = core.parseReportInput({
      targetType: "user",
      uid: "u_1",
      reason: "spam",
      detail: "😀".repeat(300),
    });
    expect(okResult.ok).toBe(true);

    expect(core.parseReportInput({
      targetType: "user",
      uid: "u_1",
      reason: "spam",
      detail: "😀".repeat(301),
    })).toEqual({ ok: false });

    expect(core.parseReportInput({
      targetType: "user",
      uid: "u_1",
      reason: "spam",
      detail: "a".repeat(301),
    })).toEqual({ ok: false });
  });

  it("控制字元被去除後計算", () => {
    const result = core.parseReportInput({
      targetType: "user",
      uid: "u_1",
      reason: "spam",
      detail: "a".repeat(299) + "\u0001" + "b",
    });
    expect(result.ok).toBe(true);
    expect(result.value.detail).toBe("a".repeat(299) + "b");
  });

  it("非字串 detail 失敗", () => {
    expect(core.parseReportInput({
      targetType: "user",
      uid: "u_1",
      reason: "spam",
      detail: 123,
    })).toEqual({ ok: false });
  });
});

describe("key 與雜湊", () => {
  it("buildTargetKey 各型別，pmPeer 與 user 同 key", () => {
    expect(core.buildTargetKey("user", { uid: "u_1" })).toBe("user:u_1");
    expect(core.buildTargetKey("pmPeer", { uid: "u_1" })).toBe("user:u_1");
    expect(core.buildTargetKey("comment", { eventId: "e_1", commentId: "c_1" }))
      .toBe("comment:e_1:c_1");
    expect(core.buildTargetKey("reply", { eventId: "e_1", commentId: "c_1", replyId: "r_1" }))
      .toBe("reply:e_1:c_1:r_1");
    expect(core.buildTargetKey("event", { eventId: "e_1" })).toBe("event:e_1");
    expect(core.buildTargetKey("team", { teamId: "t_1" })).toBe("team:t_1");
  });

  it("storedTargetType 與 sourceFor", () => {
    expect(core.storedTargetType("pmPeer")).toBe("user");
    expect(core.storedTargetType("comment")).toBe("comment");

    expect(core.sourceFor("user")).toBe("profile");
    expect(core.sourceFor("pmPeer")).toBe("pm");
    expect(core.sourceFor("comment")).toBe("comment");
    expect(core.sourceFor("reply")).toBe("comment");
    expect(core.sourceFor("event")).toBe("event");
    expect(core.sourceFor("team")).toBe("team");
  });

  it("reportDocId 決定性且 40 碼，不同 window 不同", () => {
    const a = core.reportDocId("u_1", "user:u_2", 10);
    const b = core.reportDocId("u_1", "user:u_2", 10);
    const c = core.reportDocId("u_1", "user:u_2", 11);
    expect(a).toBe(b);
    expect(a).toHaveLength(40);
    expect(a).not.toBe(c);
  });

  it("reportWindow 邊界", () => {
    expect(core.reportWindow(core.REPORT_WINDOW_MS - 1)).toBe(0);
    expect(core.reportWindow(core.REPORT_WINDOW_MS)).toBe(1);
  });
});

describe("isReportsEnabled", () => {
  it("只有一般物件且 reportsEnabled === false 才為 false", () => {
    expect(core.isReportsEnabled({ reportsEnabled: false })).toBe(false);
    expect(core.isReportsEnabled({ reportsEnabled: "false" })).toBe(true);
    expect(core.isReportsEnabled({ reportsEnabled: 0 })).toBe(true);
    expect(core.isReportsEnabled({ reportsEnabled: null })).toBe(true);
    expect(core.isReportsEnabled({})).toBe(true);
    expect(core.isReportsEnabled(undefined)).toBe(true);
    expect(core.isReportsEnabled(null)).toBe(true);
  });
});

describe("evaluateReporterRate", () => {
  const nowMs = 1_000_000_000;

  it("1 小時內 4 筆可、5 筆拒", () => {
    const four = [nowMs - 1000, nowMs - 2000, nowMs - 3000, nowMs - 4000];
    const ok = core.evaluateReporterRate(four, nowMs);
    expect(ok.reject).toBe(false);
    expect(ok.sentAtMs).toHaveLength(5);

    const five = four.concat(nowMs - 5000);
    expect(core.evaluateReporterRate(five, nowMs)).toEqual({ reject: true });
  });

  it("24 小時內 9 筆可、10 筆拒（分散在 1 小時外）", () => {
    const nine = Array.from({ length: 9 }, (_, i) => nowMs - (2 * HOUR_MS + i * HOUR_MS));
    const ok = core.evaluateReporterRate(nine, nowMs);
    expect(ok.reject).toBe(false);
    expect(ok.sentAtMs).toHaveLength(10);

    const ten = nine.concat(nowMs - 11 * HOUR_MS);
    expect(core.evaluateReporterRate(ten, nowMs)).toEqual({ reject: true });
  });

  it("超過 24 小時的被丟掉、結果最多 10 個", () => {
    const old = nowMs - 24 * HOUR_MS - 1;
    const recent = nowMs - 1000;
    const result = core.evaluateReporterRate([old, recent], nowMs);
    expect(result.reject).toBe(false);
    expect(result.sentAtMs).toEqual([recent, nowMs]);

    const nine = Array.from({ length: 9 }, (_, i) => nowMs - (2 * HOUR_MS + i * HOUR_MS));
    const withOld = nine.concat(nowMs - 30 * HOUR_MS);
    const capped = core.evaluateReporterRate(withOld, nowMs);
    expect(capped.reject).toBe(false);
    expect(capped.sentAtMs).toHaveLength(10);
  });
});

describe("每日限額", () => {
  it("evaluateDailyStore 499 可、500 拒", () => {
    expect(core.evaluateDailyStore({ stored: 499 })).toEqual({ reject: false, stored: 500 });
    expect(core.evaluateDailyStore({ stored: 500 })).toEqual({ reject: true });
    expect(core.evaluateDailyStore(null)).toEqual({ reject: false, stored: 1 });
  });

  it("evaluateDailyNotify 29→message、30 且未發→notice、30 且已發→none、shouldNotify false→none", () => {
    expect(core.evaluateDailyNotify({ notified: 29, capNoticeSent: false }, true)).toEqual({
      notify: "message",
      notified: 30,
      capNoticeSent: false,
    });
    expect(core.evaluateDailyNotify({ notified: 30, capNoticeSent: false }, true)).toEqual({
      notify: "notice",
      notified: 30,
      capNoticeSent: true,
    });
    expect(core.evaluateDailyNotify({ notified: 30, capNoticeSent: true }, true)).toEqual({
      notify: "none",
      notified: 30,
      capNoticeSent: true,
    });
    expect(core.evaluateDailyNotify({ notified: 12, capNoticeSent: true }, false)).toEqual({
      notify: "none",
      notified: 12,
      capNoticeSent: true,
    });
  });
});

describe("nextTargetState", () => {
  const nowMs = 1000;
  const reason = "spam";

  it("不存在：新建、cycle 1、notify true", () => {
    expect(core.nextTargetState(null, { nowMs, reason })).toEqual({
      data: {
        status: "open",
        count: 1,
        cycle: 1,
        lastReason: reason,
        lastReportAtMs: nowMs,
        firstReportAtMs: nowMs,
        outcome: null,
        resolvedAt: null,
        resolvedByUid: null,
        note: null,
      },
      notify: true,
    });
  });

  it("open：count + 1、cycle 不變、notify false", () => {
    expect(core.nextTargetState({
      status: "open",
      count: 2,
      cycle: 3,
      firstReportAtMs: 500,
    }, { nowMs, reason })).toEqual({
      data: {
        status: "open",
        count: 3,
        cycle: 3,
        lastReason: reason,
        lastReportAtMs: nowMs,
        firstReportAtMs: 500,
      },
      notify: false,
    });
  });

  it("resolved：重開、cycle + 1、count 1、清空處理欄位、notify true", () => {
    expect(core.nextTargetState({
      status: "resolved",
      count: 5,
      cycle: 2,
      firstReportAtMs: 500,
    }, { nowMs, reason })).toEqual({
      data: {
        status: "open",
        count: 1,
        cycle: 3,
        lastReason: reason,
        lastReportAtMs: nowMs,
        firstReportAtMs: nowMs,
        outcome: null,
        resolvedAt: null,
        resolvedByUid: null,
        note: null,
      },
      notify: true,
    });
  });
});
