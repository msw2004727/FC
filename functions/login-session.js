"use strict";

// App 內兩種登入共用的部分：Callable 的前段檢查與紀錄，以及簽發登入權杖。

const { LoginError, toPublicLoginError } = require("./login-errors");
const { isAcceptedVersion } = require("./ios-app-consent");
const { createRateLimiter, getPlatformClientIp } = require("./line-login-handoff");

const APP_LOGIN_OPTIONS = Object.freeze({
  region: "asia-east1",
  timeoutSeconds: 30,
  memory: "256MiB",
  maxInstances: 5,
});
const APP_LOGIN_LIMIT_PER_MINUTE = 30;
// 這幾種代表我們自己的設定或資料壞了，用 error 等級記。
const SERVER_FAULT_CODES = Object.freeze(["keyring_invalid", "apple_config_invalid", "identity_conflict", "uid_exhausted"]);

function authErrorCode(error) {
  return error?.errorInfo?.code || error?.code || "";
}

// 資料庫與登入服務的錯誤一律換成固定代碼，原始錯誤不往外帶。
async function asUpstream(run) {
  try {
    return await run();
  } catch (error) {
    if (error instanceof LoginError) throw error;
    throw new LoginError("upstream_unavailable");
  }
}

/**
 * 組出登入 Callable 的處理函式。前段順序固定：本機來源 → 欄位清單 → 同意版本 → 型別長度 → 限流，
 * 任何一步失敗就停，之前不讀寫、不連外。紀錄只有步驟、固定結果代碼與毫秒數。
 * 不讀 request.auth。
 */
function createAppLoginHandler({
  name, fields, checkFields, run, HttpsError, isLocalRequest, logger, limiter, now,
}) {
  if (typeof HttpsError !== "function") throw new TypeError("HttpsError is required");
  // 沒傳本機來源檢查就不建立，避免預設放行。
  if (typeof isLocalRequest !== "function") throw new TypeError("isLocalRequest is required");

  const bucket = limiter || createRateLimiter({ limit: APP_LOGIN_LIMIT_PER_MINUTE, now });

  return async function appLoginHandler(request) {
    const startedAt = now();
    const progress = { step: "input", outcome: "error" };

    try {
      if (isLocalRequest(request)) {
        progress.outcome = "local_blocked";
        throw new HttpsError("failed-precondition", "LOCAL_DEVELOPMENT_ORIGIN_NOT_ALLOWED");
      }

      const data = request?.data;
      if (!data || typeof data !== "object" || Array.isArray(data)
        || !Object.keys(data).every(key => fields.includes(key))) {
        throw new LoginError("invalid_input");
      }
      if (!isAcceptedVersion(data.consentVersion)) throw new LoginError("consent_required");
      if (!checkFields(data)) throw new LoginError("invalid_input");
      if (!bucket.hit(getPlatformClientIp(request.rawRequest))) throw new LoginError("rate_limited");

      const result = await run(data, progress);
      progress.outcome = result.needsChoice ? "needs_choice" : "ok";
      return result;
    } catch (error) {
      if (error instanceof HttpsError) throw error;
      progress.outcome = error instanceof LoginError ? error.code : "error";
      throw toPublicLoginError(error, HttpsError);
    } finally {
      try {
        const level = SERVER_FAULT_CODES.includes(progress.outcome) ? "error" : "info";
        logger[level](`[${name}]`, { step: progress.step, outcome: progress.outcome, ms: now() - startedAt });
      } catch (_) {
        /* 紀錄失敗不影響回傳 */
      }
    }
  };
}

/**
 * 重讀登入帳號 → 停用就拒絕 → 合併既有標記 → 有變才寫 → 簽發。
 * 角色與來源一次寫入。不寫顯示名稱。
 * 登入憑證要另外帶 extraClaims：帳號上的標記不會出現在這種憑證裡，網站收下前會核對登入方式。
 */
async function issueMemberSession({ authAdmin, uid, role, extraClaims = {} }) {
  return asUpstream(async () => {
    const record = await authAdmin.getUser(uid);
    if (record.disabled === true) throw new LoginError("account_deleting");

    const current = record.customClaims && typeof record.customClaims === "object" ? record.customClaims : {};
    const wanted = { ...extraClaims, role };
    if (Object.keys(wanted).some(key => current[key] !== wanted[key])) {
      await authAdmin.setCustomUserClaims(uid, { ...current, ...wanted });
    }
    return Object.keys(extraClaims).length > 0
      ? authAdmin.createCustomToken(uid, extraClaims)
      : authAdmin.createCustomToken(uid);
  });
}

module.exports = {
  APP_LOGIN_OPTIONS,
  APP_LOGIN_LIMIT_PER_MINUTE,
  authErrorCode,
  asUpstream,
  createAppLoginHandler,
  issueMemberSession,
};
