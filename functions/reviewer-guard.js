"use strict";

/**
 * 審查帳號判斷（Android 上架審查專用登入；設計書 3b 第 4.3、4.7 節）
 *
 * §3.2001／§3.2002（審查帳號權限比照一般會員）起：已確定是未過期的審查帳號時**預設放行**，
 * 只有 REVIEWER_DENYLIST 明列的動作名例外（取代原「預設拒絕＋REVIEWER_ALLOWLIST 白名單」）。
 *
 * - 純函式：無 I/O、不 require firebase-admin／functions、不讀時間（現在時間由參數傳入）、不讀環境變數。
 *   立即開關（reviewerLogin/config.enabled）由 reviewer-call-guard.js 在放行前讀取，不在本檔。
 * - 回傳固定形狀 { decision, reason }：
 *     decision ∈ DECISIONS（not_applicable／allow／demo／deny），reason ∈ REASONS。
 *     allow 代表「照一般會員處理」；demo 代表「只回示範訊息、伺服器不得寫入任何資料」。
 *     呼叫端只認 allow 才執行 handler，其餘（含 demo、未知值）一律不執行。
 * - 兩層 fail-closed：
 *     ① claims 非物件、沒有審查旗標這個 key、或旗標為嚴格 false → 非審查帳號（not_applicable），
 *        守門對一般使用者零影響（一般使用者沒有這個 key）。
 *        旗標 key 存在但不是布林（"true"、1、null、物件等）→ 拒絕：簽發腳本寫錯時不得變成完全不受約束。
 *     ② 已確定是審查帳號 → 到期值不是有限數字、現在時間無效、已過期（nowMs >= reviewerExpiresAt）、
 *        動作名不是非空字串 → 拒絕；動作名在 REVIEWER_DENYLIST（嚴格相等，hasOwnProperty 查表）→ 依條目回 demo／deny；
 *        其餘放行。
 * - 動作名：一般 Callable 經 onCall 預設包裝時是 DEFAULT_OPERATION（"<default>"，見 reviewer-call-guard.js），
 *   要個別處理的 Callable 用 onCall.named 帶匯出名（目前只有 accountDeletionSelf 有條目）。
 * - LINE 綁定（§3.2002 Q3 維持擋）：目前沒有任何 Callable 負責 LINE 綁定（綁定是前端直寫 users.lineNotify，
 *   由 firestore.rules 的 isSafeSelfProfileUpdate 擋審查帳號），所以 DENYLIST 沒有 LINE 條目。
 *   日後若新增 LINE 綁定類 Callable，須改用 onCall.named 並在此加 DENY 條目。
 */

// ── claim 名稱 ──
const REVIEWER_FLAG_CLAIM = "reviewer";
const REVIEWER_EXPIRES_CLAIM = "reviewerExpiresAt";

const DECISIONS = Object.freeze({
  NOT_APPLICABLE: "not_applicable",
  ALLOW: "allow",
  DEMO: "demo",
  DENY: "deny",
});

const REASONS = Object.freeze({
  NOT_REVIEWER: "not_reviewer",
  ALLOW_REVIEWER: "allow_reviewer",
  DEMO_RESPONSE_ONLY: "demo_response_only",
  DENY_FLAG_INVALID: "deny_flag_invalid",
  DENY_EXPIRY_INVALID: "deny_expiry_invalid",
  DENY_NOW_INVALID: "deny_now_invalid",
  DENY_EXPIRED: "deny_expired",
  DENY_OPERATION_INVALID: "deny_operation_invalid",
  DENY_DENYLISTED: "deny_denylisted",
});

// ── 例外清單：明列動作名；不在清單內的動作照一般會員放行 ──
const REVIEWER_DENYLIST = Object.freeze({
  // 護欄 (a)：刪除帳號只回示範值，伺服器不寫任何資料（§3.1924、§3.2002）
  accountDeletionSelf: DECISIONS.DEMO,
  // 會員主頭像：審查帳號不寫入
  commitMainIdentityAvatar: DECISIONS.DENY,
});

function result(decision, reason) {
  return { decision, reason };
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * @param {object} input
 * @param {*} input.claims  token claims（decoded ID token）
 * @param {*} input.nowMs   現在時間（epoch 毫秒），由呼叫端傳入
 * @param {*} input.operation 動作名（Callable 匯出名，或預設包裝的 "<default>"）
 * @returns {{decision: string, reason: string}}
 */
function evaluateReviewerGuard(input) {
  const src = isPlainObject(input) ? input : {};
  const claims = src.claims;

  // 第一層：沒有審查旗標這個 key、或旗標為嚴格 false → 不適用（一般使用者）
  if (!isPlainObject(claims) || !Object.prototype.hasOwnProperty.call(claims, REVIEWER_FLAG_CLAIM)
    || claims[REVIEWER_FLAG_CLAIM] === false) {
    return result(DECISIONS.NOT_APPLICABLE, REASONS.NOT_REVIEWER);
  }
  // 旗標 key 存在但不是嚴格 true（寫錯型別）→ 拒絕，不得當成一般使用者放行
  if (claims[REVIEWER_FLAG_CLAIM] !== true) {
    return result(DECISIONS.DENY, REASONS.DENY_FLAG_INVALID);
  }

  // 第二層 fail-closed：已確定是審查帳號，以下任何不符都拒絕
  const expiresAt = Object.prototype.hasOwnProperty.call(claims, REVIEWER_EXPIRES_CLAIM)
    ? claims[REVIEWER_EXPIRES_CLAIM] : undefined;
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) {
    return result(DECISIONS.DENY, REASONS.DENY_EXPIRY_INVALID);
  }
  const nowMs = src.nowMs;
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) {
    return result(DECISIONS.DENY, REASONS.DENY_NOW_INVALID);
  }
  if (nowMs >= expiresAt) {
    return result(DECISIONS.DENY, REASONS.DENY_EXPIRED);
  }

  const operation = src.operation;
  if (typeof operation !== "string" || operation === "") {
    return result(DECISIONS.DENY, REASONS.DENY_OPERATION_INVALID);
  }
  // 嚴格相等查表；用 hasOwnProperty 避免 __proto__／toString 等原型屬性被當成條目
  if (Object.prototype.hasOwnProperty.call(REVIEWER_DENYLIST, operation)) {
    return REVIEWER_DENYLIST[operation] === DECISIONS.DEMO
      ? result(DECISIONS.DEMO, REASONS.DEMO_RESPONSE_ONLY)
      : result(DECISIONS.DENY, REASONS.DENY_DENYLISTED);
  }
  return result(DECISIONS.ALLOW, REASONS.ALLOW_REVIEWER);
}

module.exports = {
  REVIEWER_FLAG_CLAIM,
  REVIEWER_EXPIRES_CLAIM,
  DECISIONS,
  REASONS,
  REVIEWER_DENYLIST,
  evaluateReviewerGuard,
};
