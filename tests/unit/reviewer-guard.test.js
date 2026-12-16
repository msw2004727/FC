"use strict";

// 審查帳號白名單判斷（先行卡 ③A）單元測試：純函式、表格式案例，時間全部注入。

const fs = require("fs");
const path = require("path");
const {
  REVIEWER_FLAG_CLAIM,
  REVIEWER_EXPIRES_CLAIM,
  REVIEWER_ERROR_LOG_MAX_PER_HOUR,
  REVIEWER_ERROR_LOG_MAX_PER_DAY,
  DECISIONS,
  REASONS,
  REVIEWER_ALLOWLIST,
  evaluateReviewerGuard,
} = require("../../functions/reviewer-guard");

const NOW = 1_800_000_000_000;
const LATER = NOW + 60 * 60 * 1000;
const REVIEWER = Object.freeze({ [REVIEWER_FLAG_CLAIM]: true, [REVIEWER_EXPIRES_CLAIM]: LATER });

function guard(overrides) {
  return evaluateReviewerGuard({ claims: REVIEWER, nowMs: NOW, ...overrides });
}

const NA = { decision: DECISIONS.NOT_APPLICABLE, reason: REASONS.NOT_REVIEWER };
const deny = (reason) => ({ decision: DECISIONS.DENY, reason });
const allow = (reason) => ({ decision: DECISIONS.ALLOW, reason });
const demo = (reason) => ({ decision: DECISIONS.DEMO, reason });

describe("常數形狀", () => {
  test("claim 名稱與白名單明列內容固定", () => {
    expect(REVIEWER_FLAG_CLAIM).toBe("reviewer");
    expect(REVIEWER_EXPIRES_CLAIM).toBe("reviewerExpiresAt");
    expect(Object.keys(REVIEWER_ALLOWLIST).sort()).toEqual([
      "accountDeletionSelf",
      "cancelRegistration",
      "markInboxRead",
      "registerForEvent",
      "socialAction.block",
      "socialAction.unblock",
      "submitReport",
      "writeErrorLog",
    ]);
    expect(Object.isFrozen(REVIEWER_ALLOWLIST)).toBe(true);
    expect(Object.isFrozen(REASONS)).toBe(true);
  });

  test("白名單只有明列名稱：不含萬用字元、前綴或正則記號", () => {
    for (const name of Object.keys(REVIEWER_ALLOWLIST)) {
      expect(name).toMatch(/^[A-Za-z]+(\.[A-Za-z]+)?$/);
    }
  });

  test("原因碼值不重複", () => {
    const values = Object.values(REASONS);
    expect(new Set(values).size).toBe(values.length);
  });
});

describe("第一層 fail-closed：判斷不出是審查帳號 → not_applicable", () => {
  test.each([
    ["claims 為 null", null],
    ["claims 為 undefined", undefined],
    ["claims 為字串", "reviewer"],
    ["claims 為數字", 1],
    ["claims 為陣列", [true]],
    ["claims 為空物件", {}],
    ["缺審查旗標，只有到期", { [REVIEWER_EXPIRES_CLAIM]: LATER }],
    ["旗標為 false", { reviewer: false, [REVIEWER_EXPIRES_CLAIM]: LATER }],
    ["旗標名大小寫不同", { Reviewer: true, [REVIEWER_EXPIRES_CLAIM]: LATER }],
    ["旗標名帶空白", { " reviewer": true, [REVIEWER_EXPIRES_CLAIM]: LATER }],
    ["旗標只在原型鏈上", Object.assign(Object.create({ reviewer: true }), { [REVIEWER_EXPIRES_CLAIM]: LATER })],
  ])("%s", (_label, claims) => {
    expect(evaluateReviewerGuard({ claims, nowMs: NOW, operation: "deleteEvent" })).toEqual(NA);
  });

  test("一般使用者對任何動作都不適用（零影響），即使其他輸入全壞", () => {
    const normal = { uid: "x", admin: true };
    for (const operation of ["deleteEvent", "", undefined, "cpHost.anything", "registerForEvent"]) {
      expect(evaluateReviewerGuard({ claims: normal, nowMs: NaN, operation })).toEqual(NA);
    }
  });

  test.each([
    ["input 為 undefined", undefined],
    ["input 為 null", null],
    ["input 為字串", "x"],
  ])("%s → not_applicable", (_label, input) => {
    expect(evaluateReviewerGuard(input)).toEqual(NA);
  });
});

describe("旗標 key 存在但不是布林 → 拒絕（簽發寫錯不得變成不受約束）", () => {
  test.each([
    ["字串 'true'", "true"],
    ["字串 'false'", "false"],
    ["數字 1", 1],
    ["數字 0", 0],
    ["null", null],
    ["undefined（key 存在）", undefined],
    ["物件", { value: true }],
    ["陣列", [true]],
    ["空字串", ""],
  ])("旗標為 %s", (_label, flag) => {
    const claims = { reviewer: flag, [REVIEWER_EXPIRES_CLAIM]: LATER };
    for (const operation of ["registerForEvent", "deleteEvent", "accountDeletionSelf", "socialAction.block"]) {
      expect(evaluateReviewerGuard({ claims, nowMs: NOW, operation, targetIsDemo: true, targetIsSelf: true }))
        .toEqual(deny(REASONS.DENY_FLAG_INVALID));
    }
  });

  test("示範回應用獨立的 decision 值，永遠不是 allow", () => {
    expect(DECISIONS.DEMO).toBe("demo");
    for (const operation of ["accountDeletionSelf", "socialAction.block", "socialAction.unblock", "submitReport"]) {
      const out = guard({ operation, targetIsDemo: true, targetIsSelf: true });
      expect(out.decision).toBe(DECISIONS.DEMO);
      expect(out.decision).not.toBe(DECISIONS.ALLOW);
    }
  });

  test("allow 只會出現在真的可寫入的三種情況", () => {
    const allowReasons = Object.values(REASONS).filter((r) => r.startsWith("allow_")).sort();
    expect(allowReasons).toEqual(["allow_demo_target", "allow_self_target", "allow_within_quota"]);
  });
});

describe("第二層 fail-closed：審查帳號的到期判斷", () => {
  test.each([
    ["缺到期欄位", { reviewer: true }, REASONS.DENY_EXPIRY_INVALID],
    ["到期為字串數字", { reviewer: true, reviewerExpiresAt: String(LATER) }, REASONS.DENY_EXPIRY_INVALID],
    ["到期為 null", { reviewer: true, reviewerExpiresAt: null }, REASONS.DENY_EXPIRY_INVALID],
    ["到期為 NaN", { reviewer: true, reviewerExpiresAt: NaN }, REASONS.DENY_EXPIRY_INVALID],
    ["到期為 Infinity", { reviewer: true, reviewerExpiresAt: Infinity }, REASONS.DENY_EXPIRY_INVALID],
    ["到期為物件（Timestamp 形狀）", { reviewer: true, reviewerExpiresAt: { seconds: 1 } }, REASONS.DENY_EXPIRY_INVALID],
    ["到期等於現在 → 已過期", { reviewer: true, reviewerExpiresAt: NOW }, REASONS.DENY_EXPIRED],
    ["到期早於現在", { reviewer: true, reviewerExpiresAt: NOW - 1 }, REASONS.DENY_EXPIRED],
  ])("%s", (_label, claims, reason) => {
    expect(evaluateReviewerGuard({ claims, nowMs: NOW, operation: "registerForEvent", targetIsDemo: true }))
      .toEqual(deny(reason));
  });

  test("到期晚現在 1 毫秒 → 尚未過期", () => {
    const claims = { reviewer: true, reviewerExpiresAt: NOW + 1 };
    expect(evaluateReviewerGuard({ claims, nowMs: NOW, operation: "registerForEvent", targetIsDemo: true }))
      .toEqual(allow(REASONS.ALLOW_DEMO_TARGET));
  });

  test.each([
    ["缺 nowMs", undefined],
    ["nowMs 為字串", String(NOW)],
    ["nowMs 為 NaN", NaN],
    ["nowMs 為 Date 物件", new Date(NOW)],
  ])("%s → 拒絕", (_label, nowMs) => {
    expect(evaluateReviewerGuard({ claims: REVIEWER, nowMs, operation: "registerForEvent", targetIsDemo: true }))
      .toEqual(deny(REASONS.DENY_NOW_INVALID));
  });
});

describe("審查帳號：動作名嚴格比對、預設拒絕", () => {
  test.each([
    ["缺動作名", undefined, REASONS.DENY_OPERATION_INVALID],
    ["空字串", "", REASONS.DENY_OPERATION_INVALID],
    ["非字串", 123, REASONS.DENY_OPERATION_INVALID],
    ["String 物件", new String("registerForEvent"), REASONS.DENY_OPERATION_INVALID], // eslint-disable-line no-new-wrappers
    ["未知名稱", "noSuchFunction", REASONS.DENY_NOT_ALLOWLISTED],
    ["刪除帳號舊暫定名（§3.1924 已改實際匯出名）", "requestAccountDeletion", REASONS.DENY_NOT_ALLOWLISTED],
    ["刪除帳號後台", "accountDeletionAdmin", REASONS.DENY_NOT_ALLOWLISTED],
    ["全小寫", "registerforevent", REASONS.DENY_NOT_ALLOWLISTED],
    ["首字大寫", "RegisterForEvent", REASONS.DENY_NOT_ALLOWLISTED],
    ["前置空白", " registerForEvent", REASONS.DENY_NOT_ALLOWLISTED],
    ["後置空白", "registerForEvent ", REASONS.DENY_NOT_ALLOWLISTED],
    ["後置換行", "registerForEvent\n", REASONS.DENY_NOT_ALLOWLISTED],
    ["全形空白", "\u3000registerForEvent", REASONS.DENY_NOT_ALLOWLISTED],
    ["零寬字元", "register\u200BForEvent", REASONS.DENY_NOT_ALLOWLISTED],
    ["白名單名當前綴", "registerForEventX", REASONS.DENY_NOT_ALLOWLISTED],
    ["白名單名加 action 後綴", "registerForEvent.admin", REASONS.DENY_NOT_ALLOWLISTED],
    ["萬用字元", "*", REASONS.DENY_NOT_ALLOWLISTED],
    ["原型屬性 __proto__", "__proto__", REASONS.DENY_NOT_ALLOWLISTED],
    ["原型屬性 toString", "toString", REASONS.DENY_NOT_ALLOWLISTED],
    ["原型屬性 constructor", "constructor", REASONS.DENY_NOT_ALLOWLISTED],
    ["原型屬性 hasOwnProperty", "hasOwnProperty", REASONS.DENY_NOT_ALLOWLISTED],
  ])("%s", (_label, operation, reason) => {
    expect(guard({ operation, targetIsDemo: true, targetIsSelf: true })).toEqual(deny(reason));
  });

  // 既有主後端 Callable（抽樣；完整列舉測試另見設計說明）全部拒絕
  test.each([
    "deleteEvent", "createUserTeam", "deleteTeam", "deliverToInbox", "markPrivateConversationRead",
    "registerForEduCoursePlan", "cancelCourseEnrollment", "registerWebPushSubscription",
    "unregisterWebPushSubscription", "saveSportPrefs", "writeAuditLog", "recordUserLoginIp",
    "socialAction", "pmGroupAction", "sendPrivateMessage", "forcePromoteWaitlist", "clearLateCancelRed",
  ])("主後端 %s → 拒絕（即使目標是示範資料）", (operation) => {
    expect(guard({ operation, targetIsDemo: true, targetIsSelf: true })).toEqual(deny(REASONS.DENY_NOT_ALLOWLISTED));
  });

  // 賽事後端三支入口：本身與「入口.action」組合名全部拒絕（含加油）
  test.each([
    "cpHost", "cpEntry", "cpParticipant",
    "cpHost.create", "cpHost.update", "cpEntry.submit", "cpParticipant.cheer", "cpParticipant.score",
    "cpParticipant.registerForEvent", "cpHost.registerForEvent",
  ])("賽事後端 %s → 拒絕", (operation) => {
    expect(guard({ operation, targetIsDemo: true })).toEqual(deny(REASONS.DENY_NOT_ALLOWLISTED));
  });

  // 3c 新動作（A8）：只給示範回應；socialAction 其他 action 與相近名稱仍拒絕
  test.each([
    "socialAction.block", "socialAction.unblock", "submitReport",
  ])("3c 封鎖／檢舉 %s → 只給示範回應", (operation) => {
    expect(guard({ operation })).toEqual(demo(REASONS.DEMO_RESPONSE_ONLY));
  });

  test.each([
    "socialAction.follow", "socialAction.request", "socialAction.accept", "socialAction.Block",
    "socialAction.block ", "socialAction.blockX", "pmGroupAction.block", "block", "unblock", "submitReport.resolve",
  ])("3c 相近名稱 %s → 拒絕", (operation) => {
    expect(guard({ operation, targetIsDemo: true, targetIsSelf: true })).toEqual(deny(REASONS.DENY_NOT_ALLOWLISTED));
  });
});

describe("審查帳號：白名單內的附帶條件", () => {
  test.each([
    ["報名示範活動", "registerForEvent", { targetIsDemo: true }, allow(REASONS.ALLOW_DEMO_TARGET)],
    ["取消示範活動", "cancelRegistration", { targetIsDemo: true }, allow(REASONS.ALLOW_DEMO_TARGET)],
    ["報名一般活動", "registerForEvent", { targetIsDemo: false }, deny(REASONS.DENY_TARGET_NOT_DEMO)],
    ["取消一般活動", "cancelRegistration", { targetIsDemo: false }, deny(REASONS.DENY_TARGET_NOT_DEMO)],
    ["報名但缺示範標記", "registerForEvent", {}, deny(REASONS.DENY_TARGET_NOT_DEMO)],
    ["報名但示範標記為字串", "registerForEvent", { targetIsDemo: "true" }, deny(REASONS.DENY_TARGET_NOT_DEMO)],
    ["報名但示範標記為 1", "registerForEvent", { targetIsDemo: 1 }, deny(REASONS.DENY_TARGET_NOT_DEMO)],
    ["報名只給 targetIsSelf 不算", "registerForEvent", { targetIsSelf: true }, deny(REASONS.DENY_TARGET_NOT_DEMO)],
    ["自己的站內信標已讀", "markInboxRead", { targetIsSelf: true }, allow(REASONS.ALLOW_SELF_TARGET)],
    ["別人的站內信標已讀", "markInboxRead", { targetIsSelf: false }, deny(REASONS.DENY_TARGET_NOT_SELF)],
    ["站內信缺本人標記", "markInboxRead", {}, deny(REASONS.DENY_TARGET_NOT_SELF)],
    ["站內信只給示範標記不算", "markInboxRead", { targetIsDemo: true }, deny(REASONS.DENY_TARGET_NOT_SELF)],
    ["刪除帳號申請 → 只給示範回應", "accountDeletionSelf", {}, demo(REASONS.DEMO_RESPONSE_ONLY)],
  ])("%s", (_label, operation, extra, expected) => {
    expect(guard({ operation, ...extra })).toEqual(expected);
  });

  test("過期時即使是白名單動作且條件成立也拒絕", () => {
    const claims = { reviewer: true, reviewerExpiresAt: NOW };
    for (const [operation, extra] of [
      ["registerForEvent", { targetIsDemo: true }],
      ["markInboxRead", { targetIsSelf: true }],
      ["writeErrorLog", { errorLogCountLastHour: 0, errorLogCountToday: 0 }],
      ["accountDeletionSelf", {}],
      ["socialAction.block", {}],
      ["submitReport", {}],
    ]) {
      expect(evaluateReviewerGuard({ claims, nowMs: NOW, operation, ...extra })).toEqual(deny(REASONS.DENY_EXPIRED));
    }
  });
});

describe("審查帳號：錯誤紀錄上限", () => {
  const H = REVIEWER_ERROR_LOG_MAX_PER_HOUR;
  const D = REVIEWER_ERROR_LOG_MAX_PER_DAY;
  test.each([
    ["都是 0", 0, 0, allow(REASONS.ALLOW_WITHIN_QUOTA)],
    ["每小時差 1 筆到上限", H - 1, H - 1, allow(REASONS.ALLOW_WITHIN_QUOTA)],
    ["每小時剛好達上限", H, H, deny(REASONS.DENY_QUOTA_EXCEEDED)],
    ["每小時超過上限", H + 5, H + 5, deny(REASONS.DENY_QUOTA_EXCEEDED)],
    ["每日差 1 筆到上限", 0, D - 1, allow(REASONS.ALLOW_WITHIN_QUOTA)],
    ["每日剛好達上限（每小時未達）", 0, D, deny(REASONS.DENY_QUOTA_EXCEEDED)],
    ["缺每小時計數", undefined, 0, deny(REASONS.DENY_QUOTA_INVALID)],
    ["缺每日計數", 0, undefined, deny(REASONS.DENY_QUOTA_INVALID)],
    ["計數為負", -1, 0, deny(REASONS.DENY_QUOTA_INVALID)],
    ["計數為小數", 0.5, 0, deny(REASONS.DENY_QUOTA_INVALID)],
    ["計數為字串", "0", "0", deny(REASONS.DENY_QUOTA_INVALID)],
    ["計數為 NaN", NaN, 0, deny(REASONS.DENY_QUOTA_INVALID)],
    ["計數為 null", null, null, deny(REASONS.DENY_QUOTA_INVALID)],
  ])("%s", (_label, hour, day, expected) => {
    expect(guard({ operation: "writeErrorLog", errorLogCountLastHour: hour, errorLogCountToday: day }))
      .toEqual(expected);
  });

  test("上限常數合理：每日不小於每小時", () => {
    expect(Number.isInteger(H) && H > 0).toBe(true);
    expect(D >= H).toBe(true);
  });
});

describe("回傳形狀與純度", () => {
  test("任何輸入都只回 { decision, reason } 且值在列舉內", () => {
    const decisions = new Set(Object.values(DECISIONS));
    const reasons = new Set(Object.values(REASONS));
    const inputs = [
      undefined, null, {}, { claims: null },
      { claims: REVIEWER, nowMs: NOW, operation: "registerForEvent", targetIsDemo: true },
      { claims: REVIEWER, nowMs: NOW, operation: "deleteEvent" },
      { claims: REVIEWER, nowMs: NOW, operation: "writeErrorLog" },
      { claims: { reviewer: true }, nowMs: NOW, operation: "x" },
    ];
    for (const input of inputs) {
      const out = evaluateReviewerGuard(input);
      expect(Object.keys(out).sort()).toEqual(["decision", "reason"]);
      expect(decisions.has(out.decision)).toBe(true);
      expect(reasons.has(out.reason)).toBe(true);
    }
  });

  test("不改動傳入的 claims 與 input", () => {
    const claims = { reviewer: true, reviewerExpiresAt: LATER };
    const input = { claims, nowMs: NOW, operation: "registerForEvent", targetIsDemo: true };
    const snapshot = JSON.stringify(input);
    evaluateReviewerGuard(input);
    expect(JSON.stringify(input)).toBe(snapshot);
  });

  test("模組不 require 任何東西、不讀時間與環境變數、未被 index.js 接線", () => {
    const src = fs.readFileSync(path.join(__dirname, "../../functions/reviewer-guard.js"), "utf8");
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/\brequire\s*\(/);
    expect(code).not.toMatch(/\bDate\b/);
    expect(code).not.toMatch(/process\.env/);
    expect(code).not.toMatch(/\bimport\b/);
    const indexSrc = fs.readFileSync(path.join(__dirname, "../../functions/index.js"), "utf8");
    expect(indexSrc).not.toMatch(/reviewer-guard/);
  });
});
