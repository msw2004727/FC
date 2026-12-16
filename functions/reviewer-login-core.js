"use strict";

// 3b 審查專用登入（issueReviewerToken）的純函式。
// IP 取法、IP 雜湊與密碼比對直接沿用 QA 已審過的零件，不改 QA 檔。
const {
  QA_AGENT_ID_RE,
  matchQaPassword,
  resolveQaClientIp,
  hashQaIp,
  REVIEWER_RESERVED_UID_RE,
  REVIEWER_DEMO_HOST_UID,
} = require("./qa-test-mode-core");

// 審查保留區：U + 28 個 0 + 009x。與 QA 既有 0001～0003、0011、0012 不重疊。
// 直接用 QA core 的同一個 regex（QA 拒 009x、審查只收 009x，兩邊共用一份定義）。
const REVIEWER_UID_RE = REVIEWER_RESERVED_UID_RE;
const REVIEWER_ROLE = "reviewer";
const REVIEWER_DISPLAY_NAME = "Demo Reviewer";
const REVIEWER_SECRET_NAME = "REVIEWER_LOGIN_PASSWORD";
// 防列舉：除限流外，所有失敗一律回同一個錯誤碼與訊息。
const REVIEWER_PUBLIC_ERROR_CODE = "permission-denied";
const REVIEWER_PUBLIC_ERROR_MESSAGE = "Unable to sign in";
// 限流只透露「目前被限流」，不透露帳號是否存在。
const REVIEWER_THROTTLED_ERROR_CODE = "resource-exhausted";
const REVIEWER_THROTTLED_MESSAGE = "Please try again later";
const REVIEWER_CONFIG_COLLECTION = "reviewerLogin";
const REVIEWER_CONFIG_DOC_ID = "config";
const REVIEWER_THROTTLE_COLLECTION = "reviewerLoginThrottle";
const REVIEWER_GLOBAL_DOC_ID = "global";
const REVIEWER_PASSWORD_MIN_LENGTH = 16;
const REVIEWER_PASSWORD_MAX_LENGTH = 128;
const REVIEWER_INPUT_PASSWORD_MAX_LENGTH = 128;
const REVIEWER_MAX_SESSION_HOURS = 12;
const REVIEWER_MAX_EXPIRY_DAYS = 400;
// 站長已定：每帳號每日成功登入上限 30 次；設定只能調低，不能調高。
const REVIEWER_DAILY_SUCCESS_LIMIT = 30;
const REVIEWER_CLIENT_IP_XFF_FROM_RIGHT = 1;
const REVIEWER_RESERVATION_TTL_MS = 30000;
const REVIEWER_THROTTLE_TTL_MS = 24 * 60 * 60 * 1000;
const REVIEWER_DAILY_DOC_TTL_MS = 48 * 60 * 60 * 1000;
const REVIEWER_DAY_OFFSET_MS = 8 * 60 * 60 * 1000; // 以台灣日期切日
const REVIEWER_DEFAULT_THROTTLE = Object.freeze({
  perIp: Object.freeze({ maxFailures: 5, windowSec: 600, lockSec: 900 }),
  // 全域只告警、不鎖人（站長已定）。
  globalAlert: Object.freeze({ maxFailures: 100, windowSec: 600 }),
});
const REVIEWER_EXPIRY_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?(Z|[+-](\d{2}):(\d{2}))$/;

function isPlainObject(value) {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function isReviewerUid(uid) {
  return typeof uid === "string" && REVIEWER_UID_RE.test(uid) && uid !== REVIEWER_DEMO_HOST_UID;
}

function parseExpiry(expiry) {
  const match = REVIEWER_EXPIRY_RE.exec(expiry);
  if (!match) return NaN;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  const offsetHour = match[9] === undefined ? 0 : Number(match[9]);
  const offsetMinute = match[10] === undefined ? 0 : Number(match[10]);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthDays = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  // Date.parse 會自動進位，先驗原始日曆與時間。
  if (month < 1 || month > 12 || day < 1 || day > monthDays[month - 1] ||
      hour > 23 || minute > 59 || second > 59 ||
      offsetHour > 23 || offsetMinute > 59) {
    return NaN;
  }
  return Date.parse(expiry);
}

// Secret 每筆為 agentId:password 或 agentId:password|到期時間（ISO 8601，含時區）。
// 到期可省略；有寫就不得超過現在＋400 天，否則整筆無效。
// 重複 agentId：該 agentId 的所有筆數一律作廢；重複密碼：相同密碼的各筆一律作廢。
function parseReviewerSecret(rawText, { nowMs } = {}) {
  if (typeof rawText !== "string" || !rawText.trim() || !Number.isFinite(nowMs)) {
    return { entries: [], invalidCount: 0 };
  }
  const maxExpiryMs = nowMs + REVIEWER_MAX_EXPIRY_DAYS * 24 * 3600000;
  const candidates = [];
  const agentCounts = new Map();
  const passwordCounts = new Map();
  let invalidCount = 0;

  for (const rawLine of rawText.split(/[;\r\n]/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const colonIndex = line.indexOf(":");
    const agentId = colonIndex > 0 ? line.slice(0, colonIndex) : "";
    const fields = line.slice(colonIndex + 1).split("|");
    if (colonIndex < 1 || !QA_AGENT_ID_RE.test(agentId) ||
        (fields.length !== 1 && fields.length !== 2)) {
      invalidCount += 1;
      continue;
    }
    const [password, expiry] = fields;
    const expiresAtMs = fields.length === 2 ? parseExpiry(expiry) : Infinity;
    if (password.length < REVIEWER_PASSWORD_MIN_LENGTH ||
        password.length > REVIEWER_PASSWORD_MAX_LENGTH ||
        !/^[\x21-\x7E]+$/.test(password) || /[|;]/.test(password) ||
        Number.isNaN(expiresAtMs) ||
        (Number.isFinite(expiresAtMs) && expiresAtMs > maxExpiryMs)) {
      invalidCount += 1;
      continue;
    }
    agentCounts.set(agentId, (agentCounts.get(agentId) || 0) + 1);
    passwordCounts.set(password, (passwordCounts.get(password) || 0) + 1);
    candidates.push({ agentId, password, expiresAtMs });
  }

  const entries = [];
  for (const entry of candidates) {
    if (agentCounts.get(entry.agentId) !== 1 ||
        passwordCounts.get(entry.password) !== 1) {
      invalidCount += 1;
    } else {
      entries.push(entry);
    }
  }
  return { entries, invalidCount };
}

// 比對一律走完每一筆（沿用 QA 的 SHA-256＋timingSafeEqual），再核對帳號名。
// 帳號名不符與密碼不符回同一結果。
function matchReviewerCredential(entries, agentId, password, cryptoModule) {
  const matched = cryptoModule
    ? matchQaPassword(entries, password, cryptoModule)
    : matchQaPassword(entries, password);
  if (!matched || matched.agentId !== agentId) return null;
  return matched;
}

function normalizeInt(value, min, max, fallback) {
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

function normalizeReviewerConfig(raw) {
  const value = isPlainObject(raw) ? raw : {};
  const throttle = isPlainObject(value.throttle) ? value.throttle : {};
  const perIp = isPlainObject(throttle.perIp) ? throttle.perIp : {};
  const globalAlert = isPlainObject(throttle.globalAlert) ? throttle.globalAlert : {};
  const defaults = REVIEWER_DEFAULT_THROTTLE;
  const accounts = Object.create(null);
  let demoHostUidConfigured = false;

  if (isPlainObject(value.accounts)) {
    for (const [agentId, account] of Object.entries(value.accounts)) {
      // 示範主辦 uid 被設成審查帳號：整個通道關閉（呼叫端發告警）。
      if (isPlainObject(account) && account.uid === REVIEWER_DEMO_HOST_UID) {
        demoHostUidConfigured = true;
        continue;
      }
      if (!QA_AGENT_ID_RE.test(agentId) || !isPlainObject(account) ||
          !isReviewerUid(account.uid)) {
        continue;
      }
      accounts[agentId] = {
        uid: account.uid,
        enabled: account.enabled === true,
        dailySuccessLimit: normalizeInt(
          account.dailySuccessLimit, 1, REVIEWER_DAILY_SUCCESS_LIMIT,
          REVIEWER_DAILY_SUCCESS_LIMIT
        ),
      };
    }
  }

  const cap = value.sessionCapHours;
  return {
    enabled: value.enabled === true && !demoHostUidConfigured,
    clientIpXffFromRight: normalizeInt(
      value.clientIpXffFromRight, 1, 5, REVIEWER_CLIENT_IP_XFF_FROM_RIGHT
    ),
    sessionCapHours: typeof cap === "number" && Number.isFinite(cap) &&
      cap > 0 && cap <= REVIEWER_MAX_SESSION_HOURS ? cap : REVIEWER_MAX_SESSION_HOURS,
    throttle: {
      perIp: {
        maxFailures: normalizeInt(perIp.maxFailures, 1, 1000, defaults.perIp.maxFailures),
        windowSec: normalizeInt(perIp.windowSec, 1, 86400, defaults.perIp.windowSec),
        lockSec: normalizeInt(perIp.lockSec, 1, 86400, defaults.perIp.lockSec),
      },
      globalAlert: {
        maxFailures: normalizeInt(
          globalAlert.maxFailures, 1, 100000, defaults.globalAlert.maxFailures
        ),
        windowSec: normalizeInt(
          globalAlert.windowSec, 1, 86400, defaults.globalAlert.windowSec
        ),
      },
    },
    accounts,
    demoHostUidConfigured,
  };
}

function resolveReviewerAccount(config, agentId) {
  if (!config || !config.accounts ||
      !Object.prototype.hasOwnProperty.call(config.accounts, agentId)) {
    return null;
  }
  const account = config.accounts[agentId];
  if (!account || account.enabled !== true || !isReviewerUid(account.uid)) return null;
  return account;
}

// 不變量：users/{uid} 存在、uid 相符、role === 'reviewer'；
// rolePermissions/reviewer、customRoles/reviewer、userPermissionGrants/{uid} 三份都不存在。
function checkReviewerInvariants({ uid, userSnap, rolePermissionsSnap, customRoleSnap, grantSnap }) {
  if (!isReviewerUid(uid)) return { ok: false, reasonCode: "reviewer_uid_out_of_range" };
  const snaps = [userSnap, rolePermissionsSnap, customRoleSnap, grantSnap];
  if (snaps.some((snap) => !snap || typeof snap.exists !== "boolean")) {
    return { ok: false, reasonCode: "reviewer_invariant_unreadable" };
  }
  if (rolePermissionsSnap.exists) return { ok: false, reasonCode: "reviewer_role_permissions_exists" };
  if (customRoleSnap.exists) return { ok: false, reasonCode: "reviewer_custom_role_exists" };
  if (grantSnap.exists) return { ok: false, reasonCode: "reviewer_user_grant_exists" };
  if (!userSnap.exists) return { ok: false, reasonCode: "reviewer_user_missing" };
  const user = typeof userSnap.data === "function" ? userSnap.data() : null;
  if (!isPlainObject(user) || user.uid !== uid || user.role !== REVIEWER_ROLE) {
    return { ok: false, reasonCode: "reviewer_user_mismatch" };
  }
  return { ok: true };
}

// 到期 = min(現在＋上限小時, 該筆密碼到期)；上限小時硬性不超過 12。
function computeReviewerExpiresAt({ nowMs, sessionCapHours, entryExpiresAtMs }) {
  const hours = typeof sessionCapHours === "number" && Number.isFinite(sessionCapHours) &&
    sessionCapHours > 0 ? Math.min(sessionCapHours, REVIEWER_MAX_SESSION_HOURS)
    : REVIEWER_MAX_SESSION_HOURS;
  const cap = nowMs + Math.floor(hours * 3600000);
  return Number.isFinite(entryExpiresAtMs) ? Math.min(cap, entryExpiresAtMs) : cap;
}

// custom token 附加標記：綁這一次登入，續簽後值固定。reviewer 必為布林 true。
function buildReviewerTokenClaims({ expiresAtMs, agentId }) {
  return { reviewer: true, reviewerExpiresAt: expiresAtMs, reviewerAgent: agentId };
}

// Auth 自訂標記整組覆寫，只留 role，順手清掉任何殘留標記。
function buildReviewerAuthClaims() {
  return { role: REVIEWER_ROLE };
}

function reviewerDayKey(nowMs) {
  const d = new Date(nowMs + REVIEWER_DAY_OFFSET_MS);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
}

module.exports = {
  REVIEWER_UID_RE,
  REVIEWER_ROLE,
  REVIEWER_DISPLAY_NAME,
  REVIEWER_SECRET_NAME,
  REVIEWER_PUBLIC_ERROR_CODE,
  REVIEWER_PUBLIC_ERROR_MESSAGE,
  REVIEWER_THROTTLED_ERROR_CODE,
  REVIEWER_THROTTLED_MESSAGE,
  REVIEWER_CONFIG_COLLECTION,
  REVIEWER_CONFIG_DOC_ID,
  REVIEWER_THROTTLE_COLLECTION,
  REVIEWER_GLOBAL_DOC_ID,
  REVIEWER_PASSWORD_MIN_LENGTH,
  REVIEWER_PASSWORD_MAX_LENGTH,
  REVIEWER_INPUT_PASSWORD_MAX_LENGTH,
  REVIEWER_MAX_SESSION_HOURS,
  REVIEWER_MAX_EXPIRY_DAYS,
  REVIEWER_DAILY_SUCCESS_LIMIT,
  REVIEWER_CLIENT_IP_XFF_FROM_RIGHT,
  REVIEWER_RESERVATION_TTL_MS,
  REVIEWER_THROTTLE_TTL_MS,
  REVIEWER_DAILY_DOC_TTL_MS,
  REVIEWER_DEFAULT_THROTTLE,
  isReviewerUid,
  parseReviewerSecret,
  matchReviewerCredential,
  normalizeReviewerConfig,
  resolveReviewerAccount,
  checkReviewerInvariants,
  computeReviewerExpiresAt,
  buildReviewerTokenClaims,
  buildReviewerAuthClaims,
  reviewerDayKey,
  resolveQaClientIp,
  hashQaIp,
};
