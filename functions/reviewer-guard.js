"use strict";

/**
 * 審查帳號白名單判斷（Android 上架審查專用登入，先行卡 ③A；設計書 3b 第 4.3、4.7、11.2、11.4、11.5 節）
 *
 * - 純函式：無 I/O、不 require firebase-admin／functions、不讀時間（現在時間由參數傳入）、不讀環境變數。
 * - 本檔目前**沒有接線**：functions/index.js 與賽事後端都沒有引用，不匯出成 Cloud Function。
 * - 回傳固定形狀 { decision, reason }：
 *     decision ∈ DECISIONS（not_applicable／allow／demo／deny），reason ∈ REASONS。
 *     allow 只代表「可以照常寫入」；demo 代表「只回示範訊息、伺服器不得寫入任何資料」。
 *     呼叫端只認 allow 才寫入，其餘（含 demo、未知值）一律不寫——漏看 demo 的接線會自然走拒絕。
 * - 兩層 fail-closed：
 *     ① claims 非物件、沒有審查旗標這個 key、或旗標為嚴格 false → 非審查帳號（not_applicable），
 *        守門對一般使用者零影響（一般使用者沒有這個 key）。
 *        旗標 key 存在但不是布林（"true"、1、null、物件等）→ 拒絕：簽發腳本寫錯時不得變成完全不受約束。
 *     ② 已確定是審查帳號 → 預設拒絕；只有 REVIEWER_ALLOWLIST 明列的動作名（嚴格相等，不 trim、不轉小寫、
 *        不用前綴／正則／萬用字元）且附帶條件全部成立時才 allow。任何輸入缺漏或型別錯都走拒絕。
 * - 動作名格式：一般 Callable 用匯出名（例 registerForEvent）；以 action 分派的 Callable 用「Callable 名.action」
 *   組合名（例 socialAction.block、cpParticipant.cheer）。白名單內的組合名只有 3c 的 socialAction.block／unblock（A8），
 *   賽事後端全部拒絕、socialAction 其他 action 也拒絕。
 *
 * 待確認假設（設計書未寫清楚，由本檔先定，送顧問裁定）：
 *   A1 claim 名稱：審查旗標用 `reviewer`（嚴格 true 才算），到期時間用自訂 claim `reviewerExpiresAt`，
 *      單位為 epoch 毫秒。不用 Firebase 內建 `exp`，因為 ID token 每小時自動續簽，`exp` 擋不住 4.7 的 12 小時上限；
 *      自訂 claim 要由簽發腳本寫入，續簽後仍保留。Rules 端（11.3）須用同一 claim 與單位（request.time.toMillis()）。
 *   A2（顧問 §3.1711 定）旗標 key 不存在或嚴格 false → 不適用；嚴格 true → 審查帳號；key 存在且為其他任何值 → 拒絕
 *      （deny_flag_invalid）。Rules 端同步寫成「!= false」而不是「!= true」。
 *   A3 到期判斷：nowMs >= reviewerExpiresAt 即過期（等於現在也算過期）；到期值與 nowMs 須為有限數字，否則拒絕。
 *   A4 白名單內尚無對應 Callable 的兩個動作名是暫定名：markInboxRead、writeErrorLog。
 *      （§3.1924：原暫定名 requestAccountDeletion 改為實際匯出名 accountDeletionSelf，已以 onCall.named 接線。）
 *      站內信標已讀與錯誤紀錄（errorLogs）維持前端直寫 Firestore、由 Rules 管，**現況不經本函式**；這兩個動作名
 *      只留作規格參考。錯誤紀錄上限不設在 Rules，改靠 errorLogs 本身的欄位限制，數值留到接線卡再定（§3.1711）。
 *   A5 刪除帳號申請回 decision=demo（不是 allow）：呼叫端只能回示範訊息，**不得寫入任何資料**（11.4；§3.1711）。
 *   A6 錯誤紀錄上限數值未定稿（11.5「數值定稿時訂」），先用每小時 20、每日 100；計數為「本次寫入前已寫入的筆數」，
 *      達上限（>=）即拒絕；計數缺漏或非非負整數即拒絕。
 *   A7 站內信標已讀要求 targetIsSelf 嚴格 true（設計書寫「把自己的站內信」）；報名／取消要求 targetIsDemo 嚴格 true。
 *      「白名單內但目標不是示範資料 → 拒絕」對站內信與錯誤紀錄不適用（它們的目標本來就不是示範資料）。
 *   A8 3c 的封鎖／解除封鎖（socialAction.block／socialAction.unblock）與送出檢舉（暫定名 submitReport）照 3c 細部設計
 *      第六節列入白名單，但只給示範回應（decision=demo），呼叫端不得寫入任何資料（§3.1711 維持示範回應）。
 *      socialAction 的其他 action（follow、request 等）與 socialAction 本身仍拒絕。
 *   A9（§3.1711 定）讀取類 Callable 維持預設拒絕；審查流程真的需要的讀取 Callable 在接線卡逐支明列進白名單
 *      （先確認該支不寫任何資料、回傳不含他人個資），不用萬用規則。
 */

// ── claim 名稱（A1）──
const REVIEWER_FLAG_CLAIM = "reviewer";
const REVIEWER_EXPIRES_CLAIM = "reviewerExpiresAt";

// ── 錯誤紀錄上限（A6，暫定值）──
const REVIEWER_ERROR_LOG_MAX_PER_HOUR = 20;
const REVIEWER_ERROR_LOG_MAX_PER_DAY = 100;

const DECISIONS = Object.freeze({
  NOT_APPLICABLE: "not_applicable",
  ALLOW: "allow",
  DEMO: "demo",
  DENY: "deny",
});

const REASONS = Object.freeze({
  NOT_REVIEWER: "not_reviewer",
  ALLOW_DEMO_TARGET: "allow_demo_target",
  ALLOW_SELF_TARGET: "allow_self_target",
  ALLOW_WITHIN_QUOTA: "allow_within_quota",
  DEMO_RESPONSE_ONLY: "demo_response_only",
  DENY_FLAG_INVALID: "deny_flag_invalid",
  DENY_EXPIRY_INVALID: "deny_expiry_invalid",
  DENY_NOW_INVALID: "deny_now_invalid",
  DENY_EXPIRED: "deny_expired",
  DENY_OPERATION_INVALID: "deny_operation_invalid",
  DENY_NOT_ALLOWLISTED: "deny_not_allowlisted",
  DENY_TARGET_NOT_DEMO: "deny_target_not_demo",
  DENY_TARGET_NOT_SELF: "deny_target_not_self",
  DENY_QUOTA_INVALID: "deny_quota_invalid",
  DENY_QUOTA_EXCEEDED: "deny_quota_exceeded",
});

// 白名單附帶條件種類
const REQUIRE = Object.freeze({
  DEMO_TARGET: "demo_target",
  SELF_TARGET: "self_target",
  ERROR_LOG_QUOTA: "error_log_quota",
  DEMO_RESPONSE_ONLY: "demo_response_only",
});

// ── 白名單：明列動作名，預設拒絕（4.3、11.4、11.5；A4 為暫定名）──
const REVIEWER_ALLOWLIST = Object.freeze({
  registerForEvent: REQUIRE.DEMO_TARGET,
  cancelRegistration: REQUIRE.DEMO_TARGET,
  markInboxRead: REQUIRE.SELF_TARGET,
  writeErrorLog: REQUIRE.ERROR_LOG_QUOTA,
  accountDeletionSelf: REQUIRE.DEMO_RESPONSE_ONLY,
  // 3c 封鎖／解除封鎖／送出檢舉：只回示範訊息、伺服器不寫任何資料（3c 細部設計第六節）
  "socialAction.block": REQUIRE.DEMO_RESPONSE_ONLY,
  "socialAction.unblock": REQUIRE.DEMO_RESPONSE_ONLY,
  submitReport: REQUIRE.DEMO_RESPONSE_ONLY,
});

function result(decision, reason) {
  return { decision, reason };
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isCount(value) {
  return Number.isInteger(value) && value >= 0;
}

/**
 * @param {object} input
 * @param {*} input.claims  token claims（decoded ID token）
 * @param {*} input.nowMs   現在時間（epoch 毫秒），由呼叫端傳入
 * @param {*} input.operation 動作名（Callable 匯出名或「Callable 名.action」）
 * @param {*} [input.targetIsDemo] 目標是否為示範資料（伺服器端判定，嚴格 true 才算）
 * @param {*} [input.targetIsSelf] 目標是否為呼叫者本人（嚴格 true 才算）
 * @param {*} [input.errorLogCountLastHour] 該審查帳號近一小時已寫錯誤紀錄筆數
 * @param {*} [input.errorLogCountToday] 該審查帳號今日已寫錯誤紀錄筆數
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
  // 嚴格相等查表；用 hasOwnProperty 避免 __proto__／toString 等原型屬性被當成白名單
  if (!Object.prototype.hasOwnProperty.call(REVIEWER_ALLOWLIST, operation)) {
    return result(DECISIONS.DENY, REASONS.DENY_NOT_ALLOWLISTED);
  }

  switch (REVIEWER_ALLOWLIST[operation]) {
    case REQUIRE.DEMO_TARGET:
      return src.targetIsDemo === true
        ? result(DECISIONS.ALLOW, REASONS.ALLOW_DEMO_TARGET)
        : result(DECISIONS.DENY, REASONS.DENY_TARGET_NOT_DEMO);
    case REQUIRE.SELF_TARGET:
      return src.targetIsSelf === true
        ? result(DECISIONS.ALLOW, REASONS.ALLOW_SELF_TARGET)
        : result(DECISIONS.DENY, REASONS.DENY_TARGET_NOT_SELF);
    case REQUIRE.ERROR_LOG_QUOTA: {
      const hour = src.errorLogCountLastHour;
      const day = src.errorLogCountToday;
      if (!isCount(hour) || !isCount(day)) {
        return result(DECISIONS.DENY, REASONS.DENY_QUOTA_INVALID);
      }
      if (hour >= REVIEWER_ERROR_LOG_MAX_PER_HOUR || day >= REVIEWER_ERROR_LOG_MAX_PER_DAY) {
        return result(DECISIONS.DENY, REASONS.DENY_QUOTA_EXCEEDED);
      }
      return result(DECISIONS.ALLOW, REASONS.ALLOW_WITHIN_QUOTA);
    }
    case REQUIRE.DEMO_RESPONSE_ONLY:
      return result(DECISIONS.DEMO, REASONS.DEMO_RESPONSE_ONLY);
    default:
      // 白名單條目設定錯誤時仍拒絕
      return result(DECISIONS.DENY, REASONS.DENY_NOT_ALLOWLISTED);
  }
}

module.exports = {
  REVIEWER_FLAG_CLAIM,
  REVIEWER_EXPIRES_CLAIM,
  REVIEWER_ERROR_LOG_MAX_PER_HOUR,
  REVIEWER_ERROR_LOG_MAX_PER_DAY,
  DECISIONS,
  REASONS,
  REQUIRE,
  REVIEWER_ALLOWLIST,
  evaluateReviewerGuard,
};
