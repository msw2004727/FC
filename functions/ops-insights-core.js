"use strict";

// 營運儀表板新指標的純函式。不讀寫 Firestore。
// 不可引用 ops-rollup-core、ops-daily-rollup、usage-rollup-core（它們引用本檔）。

const { addDaysKey } = require("./ops-ltv-report");
const { isCompanionRecord } = require("./noshow-v2-core");
const { QA_UID_RE } = require("./qa-test-mode-core");
const { REGION_CITY_MAP, SPORT_CATALOG, SPORT_OTHER_TAG, normalizeCity } = require("./sport-catalog");
const { maskCount } = require("./dashboard-mask");

const OPS_ALL_START = "2026-02-26";
const HOUR_MS = 60 * 60 * 1000;
const COHORT_DAYS = 30;
const COHORT_MS = COHORT_DAYS * 24 * HOUR_MS;
const TAIPEI_OFFSET_MS = 8 * HOUR_MS;
const SUPPLY_MIN_EVENTS = 5;
const SUPPLY_TOP = 5;
const LOOSE_MIN_CAPACITY = 20;
const REFILL_MIN_DENOMINATOR = 20;
const SPORT_TAGS = new Set(SPORT_CATALOG.map((sport) => sport.tag));

function text(value) {
  return String(value == null ? "" : value).trim();
}

// 刪除帳號後的匿名值、測試帳號、空值都不算人
function isCountedUid(uid) {
  const value = text(uid);
  return !!value && !value.startsWith("anon_") && !QA_UID_RE.test(value);
}

function regionOfEvent(event) {
  if (event?.regionEnabled === false) return "";
  const region = text(event?.region);
  if (Object.prototype.hasOwnProperty.call(REGION_CITY_MAP, region)) return region;
  const found = new Set();
  (Array.isArray(event?.cities) ? event.cities : []).forEach((city) => {
    const name = normalizeCity(city);
    const match = Object.keys(REGION_CITY_MAP).find((key) => REGION_CITY_MAP[key].includes(name));
    if (match) found.add(match);
  });
  return found.size === 1 ? [...found][0] : "";
}

function slotOfStart(startMs) {
  if (startMs == null || !Number.isFinite(startMs)) return "";
  const local = new Date(startMs + TAIPEI_OFFSET_MS);
  const hour = local.getUTCHours();
  const day = local.getUTCDay();
  const period = hour >= 5 && hour < 12 ? "am" : (hour >= 12 && hour < 17 ? "pm" : "night");
  return `${day === 0 || day === 6 ? "we" : "wd"}.${period}`;
}

// 取消時間距開始幾小時：0＝72 以上、1＝24 以上、2＝2 以上、3＝開始前、-1＝不算
function cancelBucketOf(startMs, cancelledMs) {
  if (startMs == null || cancelledMs == null) return -1;
  const hours = (startMs - cancelledMs) / HOUR_MS;
  if (hours >= 72) return 0;
  if (hours >= 24) return 1;
  if (hours >= 2) return 2;
  return hours > 0 ? 3 : -1;
}

function getDay(dailyByDate, dateKey) {
  if (!dailyByDate) return null;
  return (dailyByDate instanceof Map ? dailyByDate.get(dateKey) : dailyByDate[dateKey]) || null;
}

function dateList(start, end) {
  const keys = [];
  for (let key = start; key && end && key <= end; key = addDaysKey(key, 1)) keys.push(key);
  return keys;
}

// dateKey 當天「第一場活動滿 30 天」的主辦人，以及其中 30 天內又辦了一場的人
function computeHostReturn(dailyByDate, dateKey) {
  const keys = dailyByDate instanceof Map ? [...dailyByDate.keys()] : Object.keys(dailyByDate || {});
  const hosts = new Map();
  keys.sort().forEach((key) => {
    // 回填與每晚讀的範圍不同，起點固定在這裡
    if (key < OPS_ALL_START || key > dateKey) return;
    (getDay(dailyByDate, key)?.eventsBrief || []).forEach((brief) => {
      const uid = text(brief.creatorUid);
      if (!uid || uid.startsWith("anon_")) return;
      const host = hosts.get(uid) || { first: key, events: new Set() };
      if (key <= addDaysKey(host.first, COHORT_DAYS)) host.events.add(text(brief.docId));
      hosts.set(uid, host);
    });
  });
  const target = addDaysKey(dateKey, -COHORT_DAYS);
  const result = { matured: 0, again: 0 };
  hosts.forEach((host) => {
    if (host.first !== target) return;
    result.matured += 1;
    if (host.events.size >= 2) result.again += 1;
  });
  return result;
}

// members：[{ createdMs, registrations: [{ collectionId, eventDocId, data }] }]
// toMs：讀時間用（有些是 ISO 字串），由呼叫端傳入
function countNewcomer({ members, toMs }) {
  const result = { matured: 0, first: 0, second: 0 };
  (Array.isArray(members) ? members : []).forEach((member) => {
    result.matured += 1;
    const createdMs = member.createdMs;
    if (createdMs == null) return;
    const deadline = createdMs + COHORT_MS;
    const events = new Set();
    (member.registrations || []).forEach(({ collectionId, eventDocId, data }) => {
      if (collectionId !== "events" || !data || isCompanionRecord(data)) return;
      const registeredMs = toMs(data.registeredAt);
      if (registeredMs == null || registeredMs < createdMs || registeredMs >= deadline) return;
      const status = text(data.status);
      if (status === "removed") return;
      if (status === "cancelled") {
        const cancelledMs = toMs(data.cancelledAt);
        if (cancelledMs == null || cancelledMs < deadline) return;
      }
      events.add(eventDocId);
    });
    if (events.size >= 1) result.first += 1;
    if (events.size >= 2) result.second += 1;
  });
  return result;
}

function sumCohort(dailyDocs, field, keys) {
  if (!dailyDocs.length || dailyDocs.some((daily) => !daily[field])) return null;
  const sum = Object.fromEntries(keys.map((key) => [key, 0]));
  dailyDocs.forEach((daily) => {
    keys.forEach((key) => { sum[key] += Number(daily[field][key] || 0); });
  });
  keys.forEach((key) => { sum[key] = maskCount(sum[key]); });
  return sum;
}

function buildSupply(briefs) {
  const cells = new Map();
  briefs.forEach((brief) => {
    const max = Number(brief.max || 0);
    if (max <= 0 || !brief.slot) return;
    const sport = SPORT_TAGS.has(brief.sportTag) ? brief.sportTag : SPORT_OTHER_TAG;
    const region = text(brief.region);
    const key = `${sport}|${region}|${brief.slot}`;
    const cell = cells.get(key) || { key, sport, region, slot: brief.slot, events: 0, waiting: 0, occupied: 0, max: 0 };
    cell.events += 1;
    cell.waiting += Number(brief.waitLeft || 0);
    cell.occupied += Number(brief.occupied || 0);
    cell.max += max;
    cells.set(key, cell);
  });
  const listed = [...cells.values()].filter((cell) => cell.events >= SUPPLY_MIN_EVENTS);
  const byKey = (a, b) => a.key.localeCompare(b.key);
  const short = listed
    .filter((cell) => cell.waiting >= 1)
    .sort((a, b) => b.waiting - a.waiting || b.events - a.events || byKey(a, b))
    .slice(0, SUPPLY_TOP)
    .map(({ sport, region, slot, events, waiting }) => ({ sport, region, slot, events, waiting: maskCount(waiting) }));
  const loose = listed
    .filter((cell) => cell.max >= LOOSE_MIN_CAPACITY && cell.occupied * 2 < cell.max)
    .sort((a, b) => a.occupied / a.max - b.occupied / b.max || b.max - a.max || byKey(a, b))
    .slice(0, SUPPLY_TOP)
    .map(({ sport, region, slot, events, occupied, max }) => ({
      sport, region, slot, events, fillPct: Math.floor((occupied * 100) / max),
    }));
  return { cells: listed.length, short, loose };
}

function buildCapacity(briefs) {
  const sum = { capped: 0, full: 0, waited: 0, promoted: 0 };
  briefs.forEach((brief) => {
    const max = Number(brief.max || 0);
    if (max > 0) {
      sum.capped += 1;
      if (Number(brief.occupied || 0) >= max) sum.full += 1;
    }
    sum.promoted += Number(brief.promoted || 0);
    sum.waited += Number(brief.promoted || 0) + Number(brief.waitLeft || 0);
  });
  return { capped: sum.capped, full: sum.full, waited: maskCount(sum.waited), promoted: maskCount(sum.promoted) };
}

function buildCancel(briefs) {
  const buckets = [0, 0, 0, 0];
  let fromFull = 0;
  let fromCapped = 0;
  briefs.forEach((brief) => {
    const max = Number(brief.max || 0);
    let count = 0;
    buckets.forEach((_, index) => {
      const value = Number(brief.cancelBuckets[index] || 0);
      buckets[index] += value;
      count += value;
    });
    if (max <= 0) return;
    fromCapped += count;
    if (Number(brief.occupied || 0) >= max) fromFull += count;
  });
  // 分子是 1～4 時不給百分比
  // 另一側（沒額滿的取消人次）是 1～4 時也一樣
  const hidden = fromCapped < REFILL_MIN_DENOMINATOR
    || maskCount(fromFull) === -1 || maskCount(fromCapped - fromFull) === -1;
  return {
    buckets: buckets.map(maskCount),
    refilledPct: hidden ? null : Math.round((fromFull * 100) / fromCapped),
  };
}

// dailyDocs：期間內有彙總的日子；briefs：這些日子的 eventsBrief。先加總與排序，最後才遮罩。
function buildInsights(briefs, dailyDocs) {
  const newcomer = sumCohort(dailyDocs, "newcomer", ["matured", "first", "second"]);
  const hosts = sumCohort(dailyDocs, "hostReturn", ["matured", "again"]);
  const complete = dailyDocs.length > 0 && briefs.every((brief) => Array.isArray(brief.cancelBuckets));
  return {
    newcomer,
    hosts,
    supply: complete ? buildSupply(briefs) : null,
    capacity: complete ? buildCapacity(briefs) : null,
    cancel: complete ? buildCancel(briefs) : null,
  };
}

function trendUnitOf(days) {
  if (days <= 31) return "day";
  return days <= 92 ? "week" : "month";
}

// 週從星期一、月從 1 日開始；頭尾被期間切短
function trendBuckets(start, end) {
  const keys = dateList(start, end);
  const unit = trendUnitOf(keys.length);
  const points = [];
  let current = "";
  keys.forEach((key) => {
    let group = key;
    if (unit === "month") group = key.slice(0, 7);
    if (unit === "week") {
      const weekday = new Date(`${key}T00:00:00Z`).getUTCDay();
      group = addDaysKey(key, -((weekday + 6) % 7));
    }
    if (group !== current) {
      current = group;
      points.push({ d: key, end: key });
    } else {
      points[points.length - 1].end = key;
    }
  });
  return { unit, points };
}

// 不重複的簽到人數（未遮罩）。沒有任何一天有名單回 null。
function uniqueJoined(participantDays) {
  const days = (Array.isArray(participantDays) ? participantDays : []).filter(Boolean);
  if (!days.length) return null;
  const uids = new Set();
  days.forEach((day) => {
    (day.events || []).forEach((event) => {
      (event.checkedInUids || []).forEach((uid) => {
        if (isCountedUid(uid)) uids.add(text(uid));
      });
    });
  });
  return uids.size;
}

const TREND_FIELDS = {
  newUsers: (daily) => daily.users?.newUsers,
  eventsHeld: (daily) => daily.events?.held,
  registrations: (daily) => daily.regs?.confirmed,
  completed: (daily) => daily.attend?.completed,
  counted: (daily) => daily.attend?.counted,
  countedEvents: (daily) => daily.attend?.countedEvents,
};

const NOSHOW_FIELDS = {
  noShow: (daily) => daily.attend?.noShow,
  counted: (daily) => daily.attend?.counted,
  countedEvents: (daily) => daily.attend?.countedEvents,
};

function sumPoint(daily, fields) {
  const out = {};
  Object.entries(fields).forEach(([name, read]) => {
    out[name] = daily.length ? daily.reduce((sum, item) => sum + Number(read(item) || 0), 0) : null;
  });
  return out;
}

function buildRangeTrend({ start, end, dailyByDate, participantByDate }) {
  const { unit, points } = trendBuckets(start, end);
  return {
    unit,
    points: points.map((point) => {
      const keys = dateList(point.d, point.end);
      const daily = keys.map((key) => getDay(dailyByDate, key)).filter(Boolean);
      const joined = daily.length ? uniqueJoined(keys.map((key) => getDay(participantByDate, key))) : null;
      return { ...point, ...sumPoint(daily, TREND_FIELDS), joined: maskCount(joined) };
    }),
  };
}

function buildRangeNoShowTrend({ start, end, dailyByDate }) {
  const { unit, points } = trendBuckets(start, end);
  return {
    unit,
    points: points.map((point) => {
      const daily = dateList(point.d, point.end).map((key) => getDay(dailyByDate, key)).filter(Boolean);
      return { ...point, ...sumPoint(daily, NOSHOW_FIELDS) };
    }),
  };
}

module.exports = {
  OPS_ALL_START,
  buildInsights,
  buildRangeNoShowTrend,
  buildRangeTrend,
  cancelBucketOf,
  computeHostReturn,
  countNewcomer,
  regionOfEvent,
  slotOfStart,
  trendBuckets,
  trendUnitOf,
  uniqueJoined,
};
