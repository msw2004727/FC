"use strict";

const { createSubmitReportHandler } = require("../../functions/moderation");
const {
  buildTargetKey,
  dailyThrottleDocId,
  parseReportInput,
  reportDocId,
  reportTargetId,
  reportWindow,
} = require("../../functions/moderation-core");
const { taipeiDayKey } = require("../../functions/notification-fields");
const { FakeDb, FieldValue, Timestamp, FakeHttpsError } = require("./moderation-fake-db");

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const NOW = Date.UTC(2026, 2, 10, 4, 0, 0);

function makeUid(ch) {
  return "U" + ch.repeat(32);
}

const REPORTER = makeUid("a");
const R2 = makeUid("b");
const R3 = makeUid("c");
const TARGET = makeUid("d");
const TARGET2 = makeUid("g");
const ADMIN = makeUid("e");
const SA = makeUid("f");
const MISSING = makeUid("z");

const pmBuildConversationId = (a, b) => "pm_" + [a, b].sort().join("_");

const userReq = { targetType: "user", uid: TARGET, reason: "spam" };

function baseSeed() {
  return {
    ["users/" + SA]: { role: "super_admin" },
    ["users/" + ADMIN]: { role: "admin" },
  };
}

function makeHarness({ seed = {}, startNow = NOW } = {}) {
  const db = new FakeDb({ ...baseSeed(), ...seed });
  const logs = [];
  const logger = {
    info: (...args) => logs.push({ level: "info", args }),
    warn: (...args) => logs.push({ level: "warn", args }),
    error: (...args) => logs.push({ level: "error", args }),
  };
  let currentNow = startNow;
  const handler = createSubmitReportHandler({
    db,
    HttpsError: FakeHttpsError,
    FieldValue,
    Timestamp,
    logger,
    now: () => currentNow,
    pmBuildConversationId,
  });
  return {
    db,
    logs,
    handler,
    setNow: (value) => { currentNow = value; },
  };
}

function invoke(handler, uid, data) {
  return handler({ auth: { uid }, data });
}

function snapshot(db) {
  return JSON.stringify([...db.store.entries()]);
}

async function expectRejectedUnchanged(db, run, code, detailCode) {
  const before = snapshot(db);
  await expect(run()).rejects.toMatchObject({
    code,
    details: { code: detailCode },
  });
  expect(snapshot(db)).toBe(before);
}

function reportPath(uid, targetKey) {
  return "reports/" + reportDocId(uid, targetKey, reportWindow(NOW));
}

describe("submitReport 成功流程", () => {
  const cases = [
    {
      name: "user",
      uid: REPORTER,
      seed: { ["users/" + TARGET]: {} },
      data: { targetType: "user", uid: TARGET, reason: "harassment", detail: "細節" },
      targetKey: "user:" + TARGET,
      storedType: "user",
      source: "profile",
      reportedUid: TARGET,
    },
    {
      name: "pmPeer",
      uid: R2,
      seed: {
        ["users/" + TARGET]: {},
        ["users/" + R2 + "/pmThreads/" + pmBuildConversationId(R2, TARGET)]: {},
      },
      data: { targetType: "pmPeer", uid: TARGET, reason: "spam", detail: "pm" },
      targetKey: "user:" + TARGET,
      storedType: "user",
      source: "pm",
      reportedUid: TARGET,
    },
    {
      name: "comment",
      uid: REPORTER,
      seed: { ["events/e1/comments/c1"]: { authorUid: TARGET } },
      data: { targetType: "comment", eventId: "e1", commentId: "c1", reason: "spam" },
      targetKey: "comment:e1:c1",
      storedType: "comment",
      source: "comment",
      reportedUid: TARGET,
    },
    {
      name: "reply",
      uid: REPORTER,
      seed: { ["events/e1/comments/c1/replies/r1"]: { authorUid: TARGET } },
      data: {
        targetType: "reply",
        eventId: "e1",
        commentId: "c1",
        replyId: "r1",
        reason: "spam",
      },
      targetKey: "reply:e1:c1:r1",
      storedType: "reply",
      source: "comment",
      reportedUid: TARGET,
    },
    {
      name: "event",
      uid: REPORTER,
      seed: { ["events/e1"]: { creatorUid: TARGET, ownerUid: R3 } },
      data: { targetType: "event", eventId: "e1", reason: "fake" },
      targetKey: "event:e1",
      storedType: "event",
      source: "event",
      reportedUid: TARGET,
    },
    {
      name: "team",
      uid: REPORTER,
      seed: { ["teams/t1"]: { captainUid: TARGET, creatorUid: R3 } },
      data: { targetType: "team", teamId: "t1", reason: "fake" },
      targetKey: "team:t1",
      storedType: "team",
      source: "team",
      reportedUid: TARGET,
    },
  ];

  cases.forEach((item) => {
    it("六種對象成功：" + item.name, async () => {
      const h = makeHarness({ seed: item.seed });
      const result = await invoke(h.handler, item.uid, item.data);
      expect(result).toEqual({ ok: true });

      const parsed = parseReportInput(item.data);
      expect(parsed.ok).toBe(true);

      const report = h.db.data(reportPath(item.uid, item.targetKey));
      expect(report).toMatchObject({
        targetKey: item.targetKey,
        targetType: item.storedType,
        source: item.source,
        reporterUid: item.uid,
        reportedUid: item.reportedUid,
        reason: item.data.reason,
        detail: item.data.detail || "",
        cycle: 1,
        window: reportWindow(NOW),
      });
      expect(report.ids).toEqual(parsed.value.ids);

      const targetId = reportTargetId(item.targetKey);
      expect(h.db.data("reportTargets/" + targetId)).toMatchObject({
        status: "open",
        count: 1,
        cycle: 1,
        targetType: item.storedType,
        reportedUid: item.reportedUid,
      });

      expect(h.db.data("reportThrottle/" + item.uid).sentAtMs).toEqual([NOW]);
      expect(h.db.data("reportThrottle/" + dailyThrottleDocId(NOW)).stored).toBe(1);
    });
  });

  it("event 取 creatorUid，沒有時退 ownerUid；team 取 captainUid，沒有時退 creatorUid", async () => {
    const eventHarness = makeHarness({
      seed: { ["events/e2"]: { ownerUid: TARGET } },
    });
    await invoke(eventHarness.handler, REPORTER, {
      targetType: "event",
      eventId: "e2",
      reason: "fake",
    });
    expect(
      eventHarness.db.data(reportPath(REPORTER, "event:e2")).reportedUid,
    ).toBe(TARGET);

    const teamHarness = makeHarness({
      seed: { ["teams/t2"]: { creatorUid: TARGET } },
    });
    await invoke(teamHarness.handler, REPORTER, {
      targetType: "team",
      teamId: "t2",
      reason: "fake",
    });
    expect(
      teamHarness.db.data(reportPath(REPORTER, "team:t2")).reportedUid,
    ).toBe(TARGET);
  });

  it("pmPeer 與 user 共用同一份 reportTargets", async () => {
    const h = makeHarness({
      seed: {
        ["users/" + TARGET]: {},
        ["users/" + R2 + "/pmThreads/" + pmBuildConversationId(R2, TARGET)]: {},
      },
    });
    await invoke(h.handler, REPORTER, userReq);
    await invoke(h.handler, R2, {
      targetType: "pmPeer",
      uid: TARGET,
      reason: "spam",
    });

    const target = h.db.data("reportTargets/" + reportTargetId("user:" + TARGET));
    expect(target.count).toBe(2);
    expect(target.targetType).toBe("user");
    const reports = h.db.paths("reports").map((p) => h.db.data(p));
    expect(reports.some((r) => r.source === "pm" && r.targetType === "user")).toBe(true);
    expect(h.db.paths("users/" + SA + "/inbox")).toHaveLength(1);
  });

  it("同一人 30 天內重送同對象不寫入；跨窗後產生第二份 reports", async () => {
    const h = makeHarness({ seed: { ["users/" + TARGET]: {} } });
    expect(await invoke(h.handler, REPORTER, userReq)).toEqual({ ok: true });

    const before = snapshot(h.db);
    expect(await invoke(h.handler, REPORTER, userReq)).toEqual({ ok: true });
    expect(snapshot(h.db)).toBe(before);

    h.setNow(NOW + 30 * DAY_MS);
    expect(await invoke(h.handler, REPORTER, userReq)).toEqual({ ok: true });
    expect(h.db.paths("reports")).toHaveLength(2);
  });

  it("其他人檢舉同一使用者會累加 count；resolved 後重新開新 cycle", async () => {
    const h = makeHarness({ seed: { ["users/" + TARGET]: {} } });
    const targetKey = "user:" + TARGET;
    const targetId = reportTargetId(targetKey);
    const targetPath = "reportTargets/" + targetId;
    const msgBase = "rpt_" + targetId.slice(0, 16);

    await invoke(h.handler, REPORTER, userReq);
    expect(h.db.paths("users/" + SA + "/inbox")).toEqual([
      "users/" + SA + "/inbox/" + msgBase + "_1",
    ]);

    await invoke(h.handler, R2, userReq);
    expect(h.db.data(targetPath).count).toBe(2);
    expect(h.db.data(targetPath).status).toBe("open");
    expect(h.db.paths("users/" + SA + "/inbox")).toHaveLength(1);

    h.db.store.set(targetPath, { ...h.db.data(targetPath), status: "resolved" });
    await invoke(h.handler, R3, userReq);

    expect(h.db.data(targetPath)).toMatchObject({
      status: "open",
      cycle: 2,
      count: 1,
    });
    const inbox = h.db.paths("users/" + SA + "/inbox");
    expect(inbox).toHaveLength(2);
    expect(inbox).toContain("users/" + SA + "/inbox/" + msgBase + "_2");
  });
});

describe("submitReport 拒絕與限額", () => {
  it("未登入回 unauthenticated 且不寫入（Opus 審查補）", async () => {
    const h = makeHarness({ seed: { ["users/" + TARGET]: {} } });
    const before = snapshot(h.db);
    await expect(h.handler({ data: userReq })).rejects.toMatchObject({ code: "unauthenticated" });
    expect(snapshot(h.db)).toBe(before);
    expect(JSON.stringify(h.logs)).toContain("UNAUTHENTICATED");
  });

  it("參數錯誤回 REPORT_INVALID 且不寫入", async () => {
    const h = makeHarness({ seed: { ["users/" + TARGET]: {} } });

    await expectRejectedUnchanged(
      h.db,
      () => invoke(h.handler, REPORTER, { ...userReq, reportedUid: TARGET }),
      "invalid-argument",
      "REPORT_INVALID",
    );

    await expectRejectedUnchanged(
      h.db,
      () => invoke(h.handler, REPORTER, { ...userReq, reason: "fake" }),
      "invalid-argument",
      "REPORT_INVALID",
    );

    await expectRejectedUnchanged(
      h.db,
      () => invoke(h.handler, REPORTER, { targetType: "user", uid: TARGET, reason: "other" }),
      "invalid-argument",
      "REPORT_INVALID",
    );
  });

  it("對象不存在或 pmThread 不存在回 REPORT_TARGET_NOT_FOUND", async () => {
    const h = makeHarness({ seed: { ["users/" + TARGET]: {} } });

    await expectRejectedUnchanged(
      h.db,
      () => invoke(h.handler, REPORTER, { targetType: "user", uid: MISSING, reason: "spam" }),
      "not-found",
      "REPORT_TARGET_NOT_FOUND",
    );

    await expectRejectedUnchanged(
      h.db,
      () => invoke(h.handler, REPORTER, { targetType: "pmPeer", uid: TARGET, reason: "spam" }),
      "not-found",
      "REPORT_TARGET_NOT_FOUND",
    );
  });

  it("檢舉自己或自己的留言回 REPORT_SELF", async () => {
    const h = makeHarness({
      seed: {
        ["users/" + REPORTER]: {},
        ["events/e1/comments/c1"]: { authorUid: REPORTER },
      },
    });

    await expectRejectedUnchanged(
      h.db,
      () => invoke(h.handler, REPORTER, { targetType: "user", uid: REPORTER, reason: "spam" }),
      "failed-precondition",
      "REPORT_SELF",
    );

    await expectRejectedUnchanged(
      h.db,
      () => invoke(h.handler, REPORTER, {
        targetType: "comment",
        eventId: "e1",
        commentId: "c1",
        reason: "spam",
      }),
      "failed-precondition",
      "REPORT_SELF",
    );
  });

  it("reportsEnabled 為布林 false 時暫停；字串 false 時仍成功", async () => {
    const paused = makeHarness({
      seed: {
        ["users/" + TARGET]: {},
        ["moderationConfig/runtime"]: { reportsEnabled: false },
      },
    });
    await expectRejectedUnchanged(
      paused.db,
      () => invoke(paused.handler, REPORTER, userReq),
      "failed-precondition",
      "REPORTS_PAUSED",
    );

    const stringFalse = makeHarness({
      seed: {
        ["users/" + TARGET]: {},
        ["moderationConfig/runtime"]: { reportsEnabled: "false" },
      },
    });
    expect(await invoke(stringFalse.handler, REPORTER, userReq)).toEqual({ ok: true });
  });

  it("投稿人頻率或每日總量超限回 REPORT_RATE_LIMITED", async () => {
    const recentSeed = {
      ["users/" + TARGET]: {},
      ["reportThrottle/" + REPORTER]: {
        sentAtMs: [5, 4, 3, 2, 1].map((m) => NOW - m * 60 * 1000),
      },
    };
    const recentHarness = makeHarness({ seed: recentSeed });
    await expectRejectedUnchanged(
      recentHarness.db,
      () => invoke(recentHarness.handler, REPORTER, userReq),
      "resource-exhausted",
      "REPORT_RATE_LIMITED",
    );

    const daySeed = {
      ["users/" + TARGET]: {},
      ["reportThrottle/" + REPORTER]: {
        sentAtMs: Array.from({ length: 10 }, (_, i) => NOW - (i + 1) * HOUR_MS),
      },
    };
    const dayHarness = makeHarness({ seed: daySeed });
    await expectRejectedUnchanged(
      dayHarness.db,
      () => invoke(dayHarness.handler, REPORTER, userReq),
      "resource-exhausted",
      "REPORT_RATE_LIMITED",
    );

    const dailySeed = {
      ["users/" + TARGET]: {},
      ["reportThrottle/" + dailyThrottleDocId(NOW)]: { stored: 500 },
    };
    const dailyHarness = makeHarness({ seed: dailySeed });
    await expectRejectedUnchanged(
      dailyHarness.db,
      () => invoke(dailyHarness.handler, REPORTER, userReq),
      "resource-exhausted",
      "REPORT_RATE_LIMITED",
    );
  });
});

describe("submitReport 通知與交易", () => {
  it("通知只寄 super_admin，內文不含原因、detail、TARGET uid，且不寫 linePushQueue", async () => {
    const detail = "秘密細節XYZ";
    const h = makeHarness({ seed: { ["users/" + TARGET]: {} } });

    await invoke(h.handler, REPORTER, {
      targetType: "user",
      uid: TARGET,
      reason: "harassment",
      detail,
    });

    const targetId = reportTargetId("user:" + TARGET);
    const messageId = "rpt_" + targetId.slice(0, 16) + "_1";
    expect(h.db.paths("users/" + ADMIN + "/inbox")).toEqual([]);
    expect(h.db.paths("users/" + SA + "/inbox")).toEqual([
      "users/" + SA + "/inbox/" + messageId,
    ]);

    const inbox = h.db.data("users/" + SA + "/inbox/" + messageId);
    expect(inbox).toBeDefined();
    const text = JSON.stringify(inbox);
    expect(text).toContain("有新的檢舉待處理：使用者");
    expect(text).not.toContain("harassment");
    expect(text).not.toContain(detail);
    expect(text).not.toContain(TARGET);
    expect(h.db.paths("linePushQueue")).toEqual([]);
  });

  it("每日通知達上限後只寄一次 cap 通知", async () => {
    const h = makeHarness({
      seed: {
        ["users/" + TARGET]: {},
        ["users/" + TARGET2]: {},
        ["reportThrottle/" + dailyThrottleDocId(NOW)]: {
          stored: 10,
          notified: 30,
          capNoticeSent: false,
        },
      },
    });

    await invoke(h.handler, REPORTER, userReq);
    const capId = "rpt_cap_" + taipeiDayKey(NOW);
    expect(h.db.paths("users/" + SA + "/inbox")).toEqual([
      "users/" + SA + "/inbox/" + capId,
    ]);

    await invoke(h.handler, R2, {
      targetType: "user",
      uid: TARGET2,
      reason: "spam",
    });
    expect(h.db.paths("users/" + SA + "/inbox")).toHaveLength(1);
  });

  it("通知寫入失敗仍回 ok 且有 warn", async () => {
    const h = makeHarness({ seed: { ["users/" + TARGET]: {} } });
    h.db.failNextCreate("users/");

    const result = await invoke(h.handler, REPORTER, userReq);
    expect(result).toEqual({ ok: true });

    const warns = h.logs
      .filter((entry) => entry.level === "warn")
      .map((entry) => entry.args[0]);
    expect(warns).toContain("[submitReport] inbox write failed");
  });

  it("交易內只有一次 getAll，且讀取順序正確", async () => {
    const h = makeHarness({ seed: { ["users/" + TARGET]: {} } });
    await invoke(h.handler, REPORTER, userReq);

    expect(h.db.getAllCalls).toHaveLength(1);
    const paths = h.db.getAllCalls[0];
    expect(paths).toHaveLength(5);
    expect(paths[0]).toBe("moderationConfig/runtime");
    expect(paths[1]).toBe("reportThrottle/" + REPORTER);
    expect(paths[2].startsWith("reportThrottle/_daily-")).toBe(true);
    expect(paths[3]).toBe(reportPath(REPORTER, "user:" + TARGET));
    expect(paths[4]).toBe("reportTargets/" + reportTargetId("user:" + TARGET));
  });

  it("logger 不記錄敏感參數，且 done 次數等於呼叫次數", async () => {
    const secretDetail = "ZQX-秘密字串-777";
    const secretEvent = "evtSECRET123";
    const h = makeHarness({
      seed: {
        ["users/" + TARGET]: {},
        ["events/" + secretEvent + "/comments/c1"]: { authorUid: TARGET },
      },
    });

    await invoke(h.handler, REPORTER, {
      targetType: "comment",
      eventId: secretEvent,
      commentId: "c1",
      reason: "other",
      detail: secretDetail,
    });

    await expect(invoke(h.handler, REPORTER, {
      targetType: "user",
      uid: TARGET,
      reason: "not-a-reason",
    })).rejects.toMatchObject({
      code: "invalid-argument",
      details: { code: "REPORT_INVALID" },
    });

    await expect(invoke(h.handler, REPORTER, {
      targetType: "user",
      uid: MISSING,
      reason: "spam",
    })).rejects.toMatchObject({
      code: "not-found",
      details: { code: "REPORT_TARGET_NOT_FOUND" },
    });

    const serialized = JSON.stringify(h.logs);
    expect(serialized).not.toContain(secretDetail);
    expect(serialized).not.toContain(secretEvent);
    expect(serialized).not.toContain('"other"');
    expect(serialized).not.toContain('"harassment"');
    expect(serialized).not.toContain(REPORTER);
    expect(serialized).not.toContain(TARGET);

    const done = h.logs.filter(
      (entry) => entry.level === "info" && entry.args[0] === "[submitReport] done",
    );
    expect(done).toHaveLength(3);
  });

  it("交易例外轉成 internal／REPORT_FAILED，log 不洩漏原始錯誤", async () => {
    const h = makeHarness({ seed: { ["users/" + TARGET]: {} } });
    h.db.runTransaction = async () => {
      throw new Error("boom projects/x/databases/(default)/documents/reports/abc");
    };

    await expect(invoke(h.handler, REPORTER, userReq)).rejects.toMatchObject({
      code: "internal",
      details: { code: "REPORT_FAILED" },
    });

    const serialized = JSON.stringify(h.logs);
    expect(serialized).not.toContain("boom");
    expect(serialized).not.toContain("documents/");
  });
});

describe("系統過濾先開的項目", () => {
  const targetPath = "reportTargets/" + reportTargetId("comment:e1:c1");
  const data = { targetType: "comment", eventId: "e1", commentId: "c1", reason: "spam" };
  const harness = (target) => makeHarness({
    seed: { "events/e1/comments/c1": { authorUid: TARGET }, [targetPath]: target },
  });
  const systemItem = { status: "open", count: 0, cycle: 1, autoFilter: { level: 1 } };
  const notices = (db) => db.paths("users/" + SA + "/inbox/");

  test("第一位檢舉人通知一次，重送與第二位不再通知", async () => {
    const { db, handler } = harness(systemItem);
    await invoke(handler, REPORTER, data);
    expect(notices(db)).toHaveLength(1);
    db.store.delete(notices(db)[0]);
    await invoke(handler, REPORTER, data);
    await invoke(handler, R2, data);
    expect(notices(db)).toEqual([]);
    expect(db.data(targetPath)).toMatchObject({ count: 2, cycle: 1, autoFilter: { level: 1 } });
    expect(db.data("reportThrottle/" + dailyThrottleDocId(NOW)).notified).toBe(1);
  });

  test("多人同時送與重複送，只通知一次", async () => {
    const { db, handler } = harness(systemItem);
    await Promise.all([REPORTER, R2, R3, REPORTER, R2].map((uid) => invoke(handler, uid, data)));
    expect(db.data("reportThrottle/" + dailyThrottleDocId(NOW)).notified).toBe(1);
    expect(notices(db)).toHaveLength(1);
  });

  test("非系統的 open 項目維持原行為", async () => {
    const { db, handler } = harness({ status: "open", count: 0, cycle: 1 });
    await invoke(handler, REPORTER, data);
    expect(notices(db)).toEqual([]);
  });
});
