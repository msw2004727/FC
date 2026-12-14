"use strict";

/**
 * 檢舉提交的純函式核心（不碰 I/O）。
 * 負責參數驗證、目標 key 組成、頻率與每日限額判斷、目標狀態機。
 */

const crypto = require("crypto");
const { stripControlChars, taipeiDayKey } = require("./notification-fields");

const REPORT_REASONS_PEOPLE = Object.freeze([
  "harassment",
  "spam",
  "inappropriate",
  "impersonation",
  "privacy",
  "other",
]);
const REPORT_REASONS_CONTENT = Object.freeze([
  "fake",
  "spam",
  "inappropriate",
  "impersonation",
  "privacy",
  "other",
]);
const REPORT_TARGET_TYPES = Object.freeze([
  "user",
  "pmPeer",
  "comment",
  "reply",
  "event",
  "team",
]);

const REPORT_DETAIL_MAX = 300;
const REPORT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const REPORT_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;
const REPORT_RATE_HOUR = 5;
const REPORT_RATE_DAY = 10;
const REPORT_DAILY_STORE_LIMIT = 500;
const REPORT_DAILY_NOTIFY_LIMIT = 30;
const REPORT_THROTTLE_TTL_MS = 2 * 24 * 60 * 60 * 1000;
const REPORT_DAILY_TTL_MS = 3 * 24 * 60 * 60 * 1000;
const REPORT_NOTIFY_QUERY_LIMIT = 20;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
// 先擋原始字串長度，避免超長輸入被逐碼展開。
const REPORT_DETAIL_RAW_MAX = 600;

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const ID_KEYS = Object.freeze(["uid", "eventId", "commentId", "replyId", "teamId"]);
const TARGET_ID_FIELDS = Object.freeze({
  user: Object.freeze(["uid"]),
  pmPeer: Object.freeze(["uid"]),
  comment: Object.freeze(["eventId", "commentId"]),
  reply: Object.freeze(["eventId", "commentId", "replyId"]),
  event: Object.freeze(["eventId"]),
  team: Object.freeze(["teamId"]),
});
const ALLOWED_KEYS = new Set([
  "targetType",
  "uid",
  "eventId",
  "commentId",
  "replyId",
  "teamId",
  "reason",
  "detail",
]);
const PEOPLE_TARGET_TYPES = new Set(["user", "pmPeer", "comment", "reply"]);
const CONTENT_TARGET_TYPES = new Set(["event", "team"]);

function isPlainObject(value) {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function reasonsFor(targetType) {
  if (CONTENT_TARGET_TYPES.has(targetType)) return REPORT_REASONS_CONTENT;
  if (PEOPLE_TARGET_TYPES.has(targetType)) return REPORT_REASONS_PEOPLE;
  return null;
}

function parseReportInput(data) {
  if (!isPlainObject(data)) return { ok: false };

  const keys = Object.keys(data);
  for (const key of keys) {
    if (!ALLOWED_KEYS.has(key)) return { ok: false };
  }

  const targetType = data.targetType;
  if (typeof targetType !== "string" || !REPORT_TARGET_TYPES.includes(targetType)) {
    return { ok: false };
  }

  const requiredIdFields = TARGET_ID_FIELDS[targetType];
  for (const idKey of ID_KEYS) {
    const present = Object.prototype.hasOwnProperty.call(data, idKey);
    if (present && !requiredIdFields.includes(idKey)) return { ok: false };
  }

  const ids = {};
  for (const field of requiredIdFields) {
    const value = data[field];
    if (typeof value !== "string" || !ID_PATTERN.test(value)) return { ok: false };
    ids[field] = value;
  }

  const reasons = reasonsFor(targetType);
  if (!reasons || !reasons.includes(data.reason)) return { ok: false };
  const reason = data.reason;

  const rawDetail = data.detail;
  let detail = "";
  if (rawDetail !== undefined && rawDetail !== null) {
    if (typeof rawDetail !== "string") return { ok: false };
    if (rawDetail.length > REPORT_DETAIL_RAW_MAX) return { ok: false };
    detail = stripControlChars(rawDetail).trim();
    if (Array.from(detail).length > REPORT_DETAIL_MAX) return { ok: false };
  }
  if (reason === "other" && detail.length === 0) return { ok: false };

  return {
    ok: true,
    value: {
      targetType,
      ids,
      reason,
      detail,
    },
  };
}

function buildTargetKey(targetType, ids) {
  if (targetType === "user" || targetType === "pmPeer") return `user:${ids.uid}`;
  if (targetType === "comment") return `comment:${ids.eventId}:${ids.commentId}`;
  if (targetType === "reply") return `reply:${ids.eventId}:${ids.commentId}:${ids.replyId}`;
  if (targetType === "event") return `event:${ids.eventId}`;
  if (targetType === "team") return `team:${ids.teamId}`;
  return null;
}

function storedTargetType(targetType) {
  return targetType === "pmPeer" ? "user" : targetType;
}

function sourceFor(targetType) {
  if (targetType === "user") return "profile";
  if (targetType === "pmPeer") return "pm";
  if (targetType === "comment" || targetType === "reply") return "comment";
  if (targetType === "event") return "event";
  if (targetType === "team") return "team";
  return null;
}

function sha256Prefix(text, len = 40) {
  const hash = crypto.createHash("sha256").update(String(text), "utf8").digest("hex");
  return hash.slice(0, len);
}

function reportWindow(nowMs) {
  return Math.floor(nowMs / REPORT_WINDOW_MS);
}

function reportDocId(reporterUid, targetKey, window) {
  return sha256Prefix([reporterUid, targetKey, String(window)].join("|"));
}

function reportTargetId(targetKey) {
  return sha256Prefix(targetKey);
}

function dailyThrottleDocId(nowMs) {
  return `_daily-${taipeiDayKey(nowMs)}`;
}

function isReportsEnabled(configData) {
  if (isPlainObject(configData) && configData.reportsEnabled === false) return false;
  return true;
}

function evaluateReporterRate(sentAtMs, nowMs) {
  const list = Array.isArray(sentAtMs) ? sentAtMs : [];
  const recent = list
    .filter((value) => typeof value === "number" && Number.isFinite(value) && nowMs - value < DAY_MS)
    .sort((left, right) => left - right);
  const inHour = recent.filter((value) => nowMs - value < HOUR_MS).length;
  if (inHour >= REPORT_RATE_HOUR || recent.length >= REPORT_RATE_DAY) {
    return { reject: true };
  }
  const next = recent.concat(nowMs).sort((left, right) => left - right).slice(-REPORT_RATE_DAY);
  return { reject: false, sentAtMs: next };
}

function nonNegativeInt(value) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return 0;
  return value;
}

function evaluateDailyStore(dailyData) {
  const stored = nonNegativeInt(dailyData?.stored);
  if (stored >= REPORT_DAILY_STORE_LIMIT) return { reject: true };
  return { reject: false, stored: stored + 1 };
}

function evaluateDailyNotify(dailyData, shouldNotify) {
  const notified = nonNegativeInt(dailyData?.notified);
  const capNoticeSent = dailyData?.capNoticeSent === true;
  if (!shouldNotify) {
    return { notify: "none", notified, capNoticeSent };
  }
  if (notified < REPORT_DAILY_NOTIFY_LIMIT) {
    return { notify: "message", notified: notified + 1, capNoticeSent };
  }
  if (capNoticeSent !== true) {
    return { notify: "notice", notified, capNoticeSent: true };
  }
  return { notify: "none", notified, capNoticeSent };
}

function nextTargetState(existingData, { nowMs, reason }) {
  const baseData = {
    lastReason: reason,
    lastReportAtMs: nowMs,
  };

  if (!existingData || typeof existingData !== "object") {
    return {
      data: {
        status: "open",
        count: 1,
        cycle: 1,
        ...baseData,
        firstReportAtMs: nowMs,
        outcome: null,
        resolvedAt: null,
        resolvedByUid: null,
        note: null,
      },
      notify: true,
    };
  }

  if (existingData.status === "open") {
    const count = (Number.isFinite(existingData.count) ? existingData.count : 0) + 1;
    const cycle = Number.isFinite(existingData.cycle) ? existingData.cycle : 1;
    const firstReportAtMs = existingData.firstReportAtMs != null
      ? existingData.firstReportAtMs
      : nowMs;
    return {
      data: {
        status: "open",
        count,
        cycle,
        ...baseData,
        firstReportAtMs,
      },
      notify: false,
    };
  }

  const cycle = (Number.isFinite(existingData.cycle) ? existingData.cycle : 0) + 1;
  return {
    data: {
      status: "open",
      count: 1,
      cycle,
      ...baseData,
      firstReportAtMs: nowMs,
      outcome: null,
      resolvedAt: null,
      resolvedByUid: null,
      note: null,
    },
    notify: true,
  };
}

module.exports = {
  REPORT_REASONS_PEOPLE,
  REPORT_REASONS_CONTENT,
  REPORT_TARGET_TYPES,
  REPORT_DETAIL_MAX,
  REPORT_WINDOW_MS,
  REPORT_RETENTION_MS,
  REPORT_RATE_HOUR,
  REPORT_RATE_DAY,
  REPORT_DAILY_STORE_LIMIT,
  REPORT_DAILY_NOTIFY_LIMIT,
  REPORT_THROTTLE_TTL_MS,
  REPORT_DAILY_TTL_MS,
  REPORT_NOTIFY_QUERY_LIMIT,
  reasonsFor,
  parseReportInput,
  buildTargetKey,
  storedTargetType,
  sourceFor,
  sha256Prefix,
  reportWindow,
  reportDocId,
  reportTargetId,
  dailyThrottleDocId,
  isReportsEnabled,
  evaluateReporterRate,
  evaluateDailyStore,
  evaluateDailyNotify,
  nextTargetState,
};
