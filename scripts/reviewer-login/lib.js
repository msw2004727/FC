"use strict";

// 與 functions/reviewer-login-core.js 同步。腳本獨立執行，不 require functions/。
// 參數解析、目標判斷（預設只連模擬器）與 Admin 初始化沿用 QA 腳本的 lib。
// 這些腳本都不讀、不寫、不印任何密碼；密碼（Secret REVIEWER_LOGIN_PASSWORD）只由站長本人放入。

const {
  parseArgs,
  resolveTarget,
  initAdmin,
  maskUid,
  reasonCode,
} = require("../qa-test-mode/lib");

const REVIEWER_UID_RE = /^U0{28}009[0-9]$/;
const REVIEWER_UID = "U" + "0".repeat(28) + "0091";
const REVIEWER_AGENT_ID = "reviewer";
const REVIEWER_ROLE = "reviewer";
const REVIEWER_DISPLAY_NAME = "Demo Reviewer";
const REVIEWER_CONFIG_COLLECTION = "reviewerLogin";
const REVIEWER_CONFIG_DOC_ID = "config";
const REVIEWER_MAX_SESSION_HOURS = 12;
const REVIEWER_DAILY_SUCCESS_LIMIT = 30;
const REVIEWER_DEFAULT_THROTTLE = Object.freeze({
  perIp: Object.freeze({ maxFailures: 5, windowSec: 600, lockSec: 900 }),
  globalAlert: Object.freeze({ maxFailures: 100, windowSec: 600 }),
});

function isPlainObject(value) {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function intOr(value, min, max, fallback) {
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

// 保留既有設定；總開關只有帶 --enable 才會變 true，其餘情況維持原值（新建時為 false）。
function buildConfigDoc({ existing, enable } = {}) {
  const prev = isPlainObject(existing) ? existing : {};
  const prevThrottle = isPlainObject(prev.throttle) ? prev.throttle : {};
  const perIp = isPlainObject(prevThrottle.perIp) ? prevThrottle.perIp : {};
  const globalAlert = isPlainObject(prevThrottle.globalAlert) ? prevThrottle.globalAlert : {};
  const d = REVIEWER_DEFAULT_THROTTLE;
  const cap = prev.sessionCapHours;
  const accounts = {};
  if (isPlainObject(prev.accounts)) {
    for (const [key, account] of Object.entries(prev.accounts)) {
      accounts[key] = isPlainObject(account) ? { ...account } : account;
    }
  }
  if (!Object.prototype.hasOwnProperty.call(accounts, REVIEWER_AGENT_ID)) {
    accounts[REVIEWER_AGENT_ID] = {
      uid: REVIEWER_UID,
      enabled: true,
      dailySuccessLimit: REVIEWER_DAILY_SUCCESS_LIMIT,
    };
  }
  return {
    enabled: enable === true ? true : prev.enabled === true,
    clientIpXffFromRight: intOr(prev.clientIpXffFromRight, 1, 5, 1),
    sessionCapHours: typeof cap === "number" && Number.isFinite(cap) &&
      cap > 0 && cap <= REVIEWER_MAX_SESSION_HOURS ? cap : REVIEWER_MAX_SESSION_HOURS,
    throttle: {
      perIp: {
        maxFailures: intOr(perIp.maxFailures, 1, 1000, d.perIp.maxFailures),
        windowSec: intOr(perIp.windowSec, 1, 86400, d.perIp.windowSec),
        lockSec: intOr(perIp.lockSec, 1, 86400, d.perIp.lockSec),
      },
      globalAlert: {
        maxFailures: intOr(globalAlert.maxFailures, 1, 100000, d.globalAlert.maxFailures),
        windowSec: intOr(globalAlert.windowSec, 1, 86400, d.globalAlert.windowSec),
      },
    },
    accounts,
  };
}

function buildReviewerUserDoc({ uid = REVIEWER_UID, now } = {}) {
  if (!REVIEWER_UID_RE.test(uid)) throw new Error("審查帳號 UID 必須在 009x 保留區");
  return {
    uid,
    role: REVIEWER_ROLE,
    displayName: REVIEWER_DISPLAY_NAME,
    createdAt: now,
  };
}

// 回傳不符合不變量的項目（只回鍵名，不含任何資料內容）。
function describeInvariantProblems({ uid, userSnap, rolePermissionsSnap, customRoleSnap, grantSnap }) {
  const problems = [];
  if (!REVIEWER_UID_RE.test(uid)) problems.push("uid_out_of_range");
  if (rolePermissionsSnap && rolePermissionsSnap.exists) problems.push("rolePermissions/reviewer 存在");
  if (customRoleSnap && customRoleSnap.exists) problems.push("customRoles/reviewer 存在");
  if (grantSnap && grantSnap.exists) problems.push(`userPermissionGrants/${maskUid(uid)} 存在`);
  if (userSnap && userSnap.exists) {
    const data = userSnap.data() || {};
    if (data.uid !== uid || data.role !== REVIEWER_ROLE) problems.push("users 文件 uid 或 role 不符");
  }
  return problems;
}

module.exports = {
  REVIEWER_UID_RE,
  REVIEWER_UID,
  REVIEWER_AGENT_ID,
  REVIEWER_ROLE,
  REVIEWER_DISPLAY_NAME,
  REVIEWER_CONFIG_COLLECTION,
  REVIEWER_CONFIG_DOC_ID,
  REVIEWER_MAX_SESSION_HOURS,
  REVIEWER_DAILY_SUCCESS_LIMIT,
  REVIEWER_DEFAULT_THROTTLE,
  buildConfigDoc,
  buildReviewerUserDoc,
  describeInvariantProblems,
  parseArgs,
  resolveTarget,
  initAdmin,
  maskUid,
  reasonCode,
};
