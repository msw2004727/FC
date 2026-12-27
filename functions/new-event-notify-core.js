"use strict";
const crypto = require("crypto");
const catalog = require("./sport-catalog");
const validate = require("./web-push-validate");
const { isEventBlockedForCaller } = require("./registration-guards");

const NEW_EVENT_PENDING_COLLECTION = "newEventPending";
const SPORT_NEW_EVENT_DAILY_COLLECTION = "sportNewEventDaily";
const NEW_EVENT_PENDING_RETENTION_MS = 3 * 24 * 60 * 60 * 1000;
const SPORT_NEW_EVENT_DAILY_RETENTION_MS = 3 * 24 * 60 * 60 * 1000;
const NEW_EVENT_DELAY_MS = 10 * 60 * 1000;
const PENDING_MAX_AGE_MS = 12 * 60 * 60 * 1000;
// 查不到 iPhone 裝置時最多延後多久；超過就先發網頁推播（顧問 12-27 D4 保底）
const DEVICE_QUERY_WAIT_MS = 60 * 60 * 1000;
const PENDING_SCAN_LIMIT = 200;
const MAX_EXPANSIONS_PER_RUN = 10;
const RUN_TIME_BUDGET_MS = 200 * 1000;
const MAX_RECIPIENTS_PER_EXPANSION = 500;
const SUBSCRIPTION_IN_CHUNK = 30;
const CREATOR_EXPANSIONS_PER_DAY = 2;
const CREATOR_COUNTER_PREFIX = "nehost_";
const QUIET_START_HOUR = 23;
const QUIET_END_HOUR = 8;
const EVENT_DOC_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ELIGIBLE_STATUSES = Object.freeze(["open", "upcoming"]);
const WEEKDAY_ZH = "日一二三四五六";

function toMillis(v) {
  if (v && typeof v.toMillis === "function") return v.toMillis();
  if (Object.prototype.toString.call(v) === "[object Date]") return v.getTime();
  return NaN;
}

function sha256Hex32(text) {
  return crypto.createHash("sha256").update(String(text)).digest("hex").slice(0, 32);
}

function isQuietHour(nowMs) {
  const h = new Date(nowMs + 8 * 3600 * 1000).getUTCHours();
  return h >= QUIET_START_HOUR || h < QUIET_END_HOUR;
}

// 靜默時段不派送，過夜的待處理從當天 08:00 起算，才有重試的機會
function isDeviceWaitExpired(createdMs, nowMs) {
  const tzMs = 8 * 3600 * 1000;
  const dayMs = 24 * 3600 * 1000;
  const activeStartMs = Math.floor((nowMs + tzMs) / dayMs) * dayMs - tzMs + QUIET_END_HOUR * 3600 * 1000;
  return nowMs - Math.max(createdMs, activeStartMs) > DEVICE_QUERY_WAIT_MS;
}

function createTimeReason(data, eventId) {
  if (!EVENT_DOC_ID_RE.test(eventId)) return "bad_id";
  if (data && data.privateEvent === true) return "private";
  if (data && data.teamOnly === true) return "team_only";
  if (data && data.type === "external") return "external";
  if (!catalog.isFavSportTag(data && data.sportTag)) return "sport";
  return "";
}

function dispatchTimeReason(data, eventId, nowMs) {
  if (!data || typeof data !== "object") return "gone";
  const base = createTimeReason(data, eventId);
  if (base) return base;
  if (!ELIGIBLE_STATUSES.includes(data.status)) return "status";
  const startMs = toMillis(data.startTimestamp);
  if (!Number.isFinite(startMs) || startMs <= nowMs) return "started";
  if (typeof data.creatorUid !== "string" || !data.creatorUid) return "no_creator";
  return "";
}

function resolveTargetCities(data) {
  const input = data || {};
  if (input.regionEnabled === false) return [...catalog.TW_CITIES];
  const rawCities = Array.isArray(input.cities) ? input.cities : [];
  const cities = [...new Set(rawCities.map((city) => catalog.normalizeCity(city)).filter((city) => catalog.isKnownCity(city)))];
  if (cities.length > 0) return cities;
  const region = String(input.region || "").trim();
  const mapped = catalog.REGION_CITY_MAP[region];
  if (mapped) return [...mapped];
  return [...catalog.TW_CITIES];
}

function userMatchesCities(userRegion, citySet) {
  const c = catalog.normalizeCity(userRegion);
  if (!catalog.isKnownCity(c)) return true;
  return citySet.has(c);
}

function baseCandidates({ ev, users, citySet }) {
  const creatorUid = ev && ev.creatorUid;
  const list = Array.isArray(users) ? users : [];
  return list
    .filter((user) => user.notify && user.uid !== creatorUid && userMatchesCities(user.region, citySet))
    .map((user) => user.uid);
}

/**
 * 新活動通知的收件候選人（推播與每日站內信摘要共用）：個人開關未關、不是建立者、縣市相符，
 * 而且看得到這場活動（與 registration-guards.isEventBlockedForCaller 同一判斷）。
 * registrations 為該活動全部報名；只有 blockedCandidateUids 不為空時才需要讀，其餘情況傳 [] 即可。保留輸入順序。
 */
function selectNewEventCandidates({ ev, users, citySet, registrations }) {
  const regs = Array.isArray(registrations) ? registrations : [];
  return baseCandidates({ ev, users, citySet }).filter((uid) => !isEventBlockedForCaller(ev, uid, regs));
}

/** 其他條件都符合、且在活動 blockedUids 內的候選人；回傳空陣列表示不必讀報名名單。 */
function blockedCandidateUids({ ev, users, citySet }) {
  const blocked = new Set(Array.isArray(ev && ev.blockedUids) ? ev.blockedUids : []);
  if (blocked.size === 0) return [];
  return baseCandidates({ ev, users, citySet }).filter((uid) => blocked.has(uid));
}

function formatStartLabel(startMs) {
  const t = new Date(startMs + 8 * 3600 * 1000);
  const pad2 = (n) => String(n).padStart(2, "0");
  return `${t.getUTCMonth() + 1}/${t.getUTCDate()}（${WEEKDAY_ZH[t.getUTCDay()]}）${pad2(t.getUTCHours())}:${pad2(t.getUTCMinutes())}`;
}

function buildNewEventNotice({ sportTag, startMs, eventId }) {
  return {
    title: `${catalog.sportLabelOf(sportTag)}有新活動囉！`,
    body: `${formatStartLabel(startMs)}，點開看看`,
    url: `/events/${eventId}`,
  };
}

function queueIdOf({ dayKey, sportTag, uid }) {
  return `ne_${dayKey}_${sportTag}_${validate.uidHashOf(uid)}`;
}

function dailyMarkerIdOf({ dayKey, sportTag, city }) {
  return sha256Hex32(`${dayKey}|${sportTag}|${city}`);
}

function creatorCounterIdOf({ dayKey, uid }) {
  return `${CREATOR_COUNTER_PREFIX}${dayKey}_${validate.uidHashOf(uid)}`;
}

module.exports = {
  NEW_EVENT_PENDING_COLLECTION,
  SPORT_NEW_EVENT_DAILY_COLLECTION,
  NEW_EVENT_PENDING_RETENTION_MS,
  SPORT_NEW_EVENT_DAILY_RETENTION_MS,
  NEW_EVENT_DELAY_MS,
  PENDING_MAX_AGE_MS,
  PENDING_SCAN_LIMIT,
  MAX_EXPANSIONS_PER_RUN,
  RUN_TIME_BUDGET_MS,
  MAX_RECIPIENTS_PER_EXPANSION,
  SUBSCRIPTION_IN_CHUNK,
  CREATOR_EXPANSIONS_PER_DAY,
  CREATOR_COUNTER_PREFIX,
  QUIET_START_HOUR,
  QUIET_END_HOUR,
  EVENT_DOC_ID_RE,
  ELIGIBLE_STATUSES,
  WEEKDAY_ZH,
  toMillis,
  sha256Hex32,
  isQuietHour,
  isDeviceWaitExpired,
  createTimeReason,
  dispatchTimeReason,
  resolveTargetCities,
  userMatchesCities,
  selectNewEventCandidates,
  blockedCandidateUids,
  formatStartLabel,
  buildNewEventNotice,
  queueIdOf,
  dailyMarkerIdOf,
  creatorCounterIdOf,
};
