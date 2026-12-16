"use strict";

// 與 functions/reviewer-login-core.js 同步。示範活動的 id、路徑與主辦 uid 直接 require functions/ 的純函式檔（單一出處），其餘獨立定義。
// 參數解析、目標判斷（預設只連模擬器）與 Admin 初始化沿用 QA 腳本的 lib。
// 這些腳本都不讀、不寫、不印任何密碼；密碼（Secret REVIEWER_LOGIN_PASSWORD）只由站長本人放入。

const {
  parseArgs,
  resolveTarget,
  initAdmin,
  maskUid,
  reasonCode,
} = require("../qa-test-mode/lib");
const { REVIEWER_DEMO_HOST_UID } = require("../../functions/qa-test-mode-core");
const { REVIEWER_DEMO_EVENT_ID, REVIEWER_DEMO_EVENT_PATH } = require("../../functions/reviewer-demo-event");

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
const REVIEWER_PROFILE_DEFAULTS = Object.freeze({
  gender: "男",
  birthday: "1990/01/01",
  region: "台北市",
});
const REVIEWER_DEMO_HOST_NAME = "ToosterX Demo";
const REVIEWER_DEMO_TITLE = "[Demo] Reviewer demo event";
const REVIEWER_DEMO_MAX_DELETES = 2000;
const TAIPEI_OFFSET_MS = 8 * 3600000;
const DAY_MS = 86400000;
const REVIEWER_DEMO_LEAD_DAYS = 365;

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
  for (const key of Object.keys(accounts)) {
    if (accounts[key] && accounts[key].uid === REVIEWER_DEMO_HOST_UID) {
      throw new Error("示範主辦 uid 不得設為審查帳號");
    }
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
  if (uid === REVIEWER_DEMO_HOST_UID) throw new Error("示範主辦 uid 不得設為審查帳號");
  if (!REVIEWER_UID_RE.test(uid)) throw new Error("審查帳號 UID 必須在 009x 保留區");
  return {
    uid,
    role: REVIEWER_ROLE,
    displayName: REVIEWER_DISPLAY_NAME,
    gender: REVIEWER_PROFILE_DEFAULTS.gender,
    birthday: REVIEWER_PROFILE_DEFAULTS.birthday,
    region: REVIEWER_PROFILE_DEFAULTS.region,
    createdAt: now,
  };
}

function buildReviewerProfilePatch(data) {
  const source = data && typeof data === "object" ? data : {};
  const patch = {};
  for (const key of ["gender", "birthday", "region"]) {
    if (!source[key]) patch[key] = REVIEWER_PROFILE_DEFAULTS[key];
  }
  return patch;
}

function configHasDemoHost(configData) {
  const accounts = configData && configData.accounts;
  if (!isPlainObject(accounts)) return false;
  return Object.values(accounts).some((account) => account && account.uid === REVIEWER_DEMO_HOST_UID);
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

function parseScriptArgs(argv, { valued = [], bools = [] } = {}) {
  const source = Array.isArray(argv) ? argv.map((value) => String(value)) : [];
  let start = 0;
  if (source[0] && !source[0].startsWith("-") &&
      source[1] && !source[1].startsWith("-")) {
    start = 2;
  }
  const valuedSet = new Set(valued);
  const boolSet = new Set(bools);
  const extras = {};
  const rest = [];
  const camelCase = (flag) => flag.replace(/^--/, "").replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
  for (let index = start; index < source.length; index += 1) {
    const token = source[index];
    if (token === "--") {
      rest.push(token);
      break;
    }
    if (valuedSet.has(token)) {
      const value = source[index + 1];
      if (value == null || value.startsWith("--") || !value.trim()) {
        throw new Error(`旗標 ${token} 需要值`);
      }
      index += 1;
      extras[camelCase(token)] = value.trim();
      continue;
    }
    if (boolSet.has(token)) {
      extras[camelCase(token)] = true;
      continue;
    }
    rest.push(token);
  }
  const args = parseArgs(["node", "script", ...rest]);
  return { ...args, extras };
}

function taipeiSlot(startMs) {
  const shifted = new Date(startMs + TAIPEI_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const m = shifted.getUTCMonth();
  const d = shifted.getUTCDate();
  const mm = String(m + 1).padStart(2, "0");
  const dd = String(d).padStart(2, "0");
  return {
    date: `${y}/${mm}/${dd} 10:00~12:00`,
    startTimestamp: new Date(Date.UTC(y, m, d, 10 - 8, 0)),
    endTimestamp: new Date(Date.UTC(y, m, d, 12 - 8, 0)),
  };
}

function buildDemoSchedule(nowMs) {
  return taipeiSlot(nowMs + REVIEWER_DEMO_LEAD_DAYS * DAY_MS);
}

function buildDemoEventDoc({ nowMs, createdAt }) {
  return {
    id: REVIEWER_DEMO_EVENT_ID,
    clientRequestId: REVIEWER_DEMO_EVENT_ID,
    title: REVIEWER_DEMO_TITLE,
    type: "friendly",
    status: "open",
    location: "Demo venue (this is not a real event)",
    ...buildDemoSchedule(nowMs),
    max: 20,
    minAge: 0,
    notes: "This is a demo event for app review only. It is not a real event and nobody will attend.",
    sportTag: "football",
    regOpenTime: null,
    image: "",
    gradient: "linear-gradient(135deg,#0d9488,#065f46)",
    current: 0,
    realCurrent: 0,
    waitlist: 0,
    participants: [],
    waitlistNames: [],
    participantsWithUid: [],
    waitlistWithUid: [],
    contact: "",
    icon: "",
    countdown: "",
    creator: REVIEWER_DEMO_HOST_NAME,
    creatorName: REVIEWER_DEMO_HOST_NAME,
    creatorUid: REVIEWER_DEMO_HOST_UID,
    delegates: [],
    delegateUids: [],
    blockedUids: [],
    regionEnabled: false,
    region: "",
    cities: [],
    feeEnabled: false,
    fee: 0,
    teamOnly: false,
    isPublic: false,
    creatorTeamId: null,
    creatorTeamName: null,
    creatorTeamIds: [],
    creatorTeamNames: [],
    genderRestrictionEnabled: false,
    allowedGender: "",
    privateEvent: true,
    socialLinksEnabled: false,
    socialLinks: [],
    earlyBirdEnabled: false,
    earlyBirdCost: 0,
    earlyBirdPolicyVersion: null,
    teamReservationReleaseHours: 12,
    teamSplit: null,
    reviewerDemo: true,
    schemaVersion: 2,
    viewCount: 0,
    createdAt,
    updatedAt: createdAt,
  };
}

function assertDemoEventId(eventId) {
  if (eventId === undefined) return REVIEWER_DEMO_EVENT_ID;
  if (typeof eventId === "string" && eventId === REVIEWER_DEMO_EVENT_ID) return eventId;
  throw new Error("只能處理示範活動 " + REVIEWER_DEMO_EVENT_ID + "，已拒絕");
}

async function checkDemoHostAbsent({ db, auth }) {
  const problems = [];
  const userSnap = await db.doc("users/" + REVIEWER_DEMO_HOST_UID).get();
  if (userSnap.exists) problems.push("示範主辦 users 文件存在");
  try {
    await auth.getUser(REVIEWER_DEMO_HOST_UID);
    problems.push("示範主辦 Auth 使用者存在");
  } catch (err) {
    if (!err || err.code !== "auth/user-not-found") throw err;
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
  REVIEWER_PROFILE_DEFAULTS,
  REVIEWER_DEMO_HOST_NAME,
  REVIEWER_DEMO_TITLE,
  REVIEWER_DEMO_MAX_DELETES,
  TAIPEI_OFFSET_MS,
  DAY_MS,
  REVIEWER_DEMO_LEAD_DAYS,
  REVIEWER_DEMO_HOST_UID,
  REVIEWER_DEMO_EVENT_ID,
  REVIEWER_DEMO_EVENT_PATH,
  buildConfigDoc,
  buildReviewerUserDoc,
  buildReviewerProfilePatch,
  configHasDemoHost,
  describeInvariantProblems,
  parseScriptArgs,
  taipeiSlot,
  buildDemoSchedule,
  buildDemoEventDoc,
  assertDemoEventId,
  checkDemoHostAbsent,
  parseArgs,
  resolveTarget,
  initAdmin,
  maskUid,
  reasonCode,
};
