"use strict";

// 審查帳號判斷（先行卡 ③A；§3.2001／§3.2002 起改為「未過期預設放行＋DENYLIST」）單元測試：純函式、表格式案例，時間全部注入。

const fs = require("fs");
const path = require("path");
const {
  REVIEWER_FLAG_CLAIM,
  REVIEWER_EXPIRES_CLAIM,
  DECISIONS,
  REASONS,
  REVIEWER_DENYLIST,
  evaluateReviewerGuard,
} = require("../../functions/reviewer-guard");

const NOW = 1_800_000_000_000;
const LATER = NOW + 60 * 60 * 1000;
const REVIEWER = Object.freeze({ [REVIEWER_FLAG_CLAIM]: true, [REVIEWER_EXPIRES_CLAIM]: LATER });

function guard(overrides) {
  return evaluateReviewerGuard({ claims: REVIEWER, nowMs: NOW, ...overrides });
}

const NA = { decision: DECISIONS.NOT_APPLICABLE, reason: REASONS.NOT_REVIEWER };
const ALLOW = { decision: DECISIONS.ALLOW, reason: REASONS.ALLOW_REVIEWER };
const DEMO = { decision: DECISIONS.DEMO, reason: REASONS.DEMO_RESPONSE_ONLY };
const deny = (reason) => ({ decision: DECISIONS.DENY, reason });

describe("常數形狀", () => {
  test("claim 名稱與 DENYLIST 明列內容固定（刪除帳號回示範、主頭像不寫入）", () => {
    expect(REVIEWER_FLAG_CLAIM).toBe("reviewer");
    expect(REVIEWER_EXPIRES_CLAIM).toBe("reviewerExpiresAt");
    expect({ ...REVIEWER_DENYLIST }).toEqual({
      accountDeletionSelf: DECISIONS.DEMO,
      commitMainIdentityAvatar: DECISIONS.DENY,
    });
    expect(Object.isFrozen(REVIEWER_DENYLIST)).toBe(true);
    expect(Object.isFrozen(REASONS)).toBe(true);
    expect(Object.isFrozen(DECISIONS)).toBe(true);
  });

  test("原因碼值不重複", () => {
    const values = Object.values(REASONS);
    expect(new Set(values).size).toBe(values.length);
  });
});

describe("第一層：判斷不出是審查帳號 → not_applicable", () => {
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
    expect(evaluateReviewerGuard({ claims, nowMs: NOW, operation: "accountDeletionSelf" })).toEqual(NA);
  });

  test("一般使用者對任何動作都不適用（零影響），即使其他輸入全壞", () => {
    const normal = { uid: "x", admin: true };
    for (const operation of ["deleteEvent", "", undefined, "accountDeletionSelf", "registerForEvent"]) {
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
    for (const operation of ["registerForEvent", "<default>", "accountDeletionSelf"]) {
      expect(evaluateReviewerGuard({ claims, nowMs: NOW, operation })).toEqual(deny(REASONS.DENY_FLAG_INVALID));
    }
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
    for (const operation of ["registerForEvent", "<default>", "accountDeletionSelf"]) {
      expect(evaluateReviewerGuard({ claims, nowMs: NOW, operation })).toEqual(deny(reason));
    }
  });

  test("到期晚現在 1 毫秒 → 尚未過期，放行", () => {
    const claims = { reviewer: true, reviewerExpiresAt: NOW + 1 };
    expect(evaluateReviewerGuard({ claims, nowMs: NOW, operation: "registerForEvent" })).toEqual(ALLOW);
  });

  test.each([
    ["缺 nowMs", undefined],
    ["nowMs 為字串", String(NOW)],
    ["nowMs 為 NaN", NaN],
    ["nowMs 為 Date 物件", new Date(NOW)],
  ])("%s → 拒絕", (_label, nowMs) => {
    expect(evaluateReviewerGuard({ claims: REVIEWER, nowMs, operation: "registerForEvent" }))
      .toEqual(deny(REASONS.DENY_NOW_INVALID));
  });
});

describe("未過期審查帳號：預設放行，只有 DENYLIST 例外", () => {
  test.each([
    "<default>", "registerForEvent", "cancelRegistration", "deleteEvent", "createUserTeam", "sendPrivateMessage",
    "socialAction", "submitReport", "markInboxRead", "enqueuePrivilegedLineNotification", "noSuchFunction",
    // 與 DENYLIST 名稱相近但不相等 → 不算條目
    "accountdeletionself", "AccountDeletionSelf", " accountDeletionSelf", "accountDeletionSelf ", "accountDeletionSelfX",
    "accountDeletionAdmin", "requestAccountDeletion",
    // 原型屬性不得被當成條目
    "__proto__", "toString", "constructor", "hasOwnProperty",
  ])("%s → allow", (operation) => {
    expect(guard({ operation })).toEqual(ALLOW);
  });

  test("刪除帳號（護欄 a）→ 只回示範，永遠不是 allow", () => {
    const out = guard({ operation: "accountDeletionSelf" });
    expect(out).toEqual(DEMO);
    expect(out.decision).not.toBe(DECISIONS.ALLOW);
  });

  test.each([
    ["缺動作名", undefined],
    ["空字串", ""],
    ["非字串", 123],
    ["String 物件", new String("registerForEvent")], // eslint-disable-line no-new-wrappers
  ])("%s → 拒絕", (_label, operation) => {
    expect(guard({ operation })).toEqual(deny(REASONS.DENY_OPERATION_INVALID));
  });

  test("過期時 DENYLIST 動作也是拒絕（不回示範）", () => {
    const claims = { reviewer: true, reviewerExpiresAt: NOW };
    expect(evaluateReviewerGuard({ claims, nowMs: NOW, operation: "accountDeletionSelf" }))
      .toEqual(deny(REASONS.DENY_EXPIRED));
  });
});

describe("回傳形狀與純度", () => {
  test("任何輸入都只回 { decision, reason } 且值在列舉內", () => {
    const decisions = new Set(Object.values(DECISIONS));
    const reasons = new Set(Object.values(REASONS));
    const inputs = [
      undefined, null, {}, { claims: null },
      { claims: REVIEWER, nowMs: NOW, operation: "registerForEvent" },
      { claims: REVIEWER, nowMs: NOW, operation: "accountDeletionSelf" },
      { claims: REVIEWER, nowMs: NOW, operation: "" },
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
    const input = { claims, nowMs: NOW, operation: "registerForEvent" };
    const snapshot = JSON.stringify(input);
    evaluateReviewerGuard(input);
    expect(JSON.stringify(input)).toBe(snapshot);
  });

  test("模組不 require 任何東西、不讀時間與環境變數、未被 index.js 直接接線", () => {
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
