"use strict";

const { addDaysKey } = require("./ops-ltv-report");
const { enumerateDateKeys, resolveAsOf } = require("./ops-rollup-core");
const { maskCount } = require("./dashboard-mask");

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const HEALTH_T_KEYS = new Set(["_batches", "_unknown", "_bad", "_dropped"]);
const HOUR_MS = 3600000;
const DAY_MS = 86400000;

function emptyTotals() {
  return { s: {}, t: {}, staff: {} };
}

function ownChild(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : (obj[key] = {});
}

function hasPositive(src) {
  if (!src || typeof src !== "object") return false;
  for (const k of Object.keys(src)) {
    if (UNSAFE_KEYS.has(k)) continue;
    const v = src[k];
    if (Number.isInteger(v) && v > 0) return true;
  }
  return false;
}

function addFlat(target, src) {
  if (!src || typeof src !== "object") return;
  for (const k of Object.keys(src)) {
    if (UNSAFE_KEYS.has(k)) continue;
    const v = src[k];
    if (!Number.isInteger(v) || v <= 0) continue;
    const prev = Object.prototype.hasOwnProperty.call(target, k) ? target[k] : 0;
    target[k] = prev + v;
  }
}

function addTotals(target, src) {
  if (!src || typeof src !== "object") return target;
  const srcS = src.s && typeof src.s === "object" ? src.s : {};
  for (const platform of Object.keys(srcS)) {
    if (UNSAFE_KEYS.has(platform)) continue;
    const idents = srcS[platform];
    if (!idents || typeof idents !== "object") continue;
    for (const ident of Object.keys(idents)) {
      if (UNSAFE_KEYS.has(ident)) continue;
      const counts = idents[ident];
      // 沒有任何可加的值時不要建出空殼 map，避免污染輸出文件。
      if (!hasPositive(counts)) continue;
      addFlat(ownChild(ownChild(target.s, platform), ident), counts);
    }
  }
  addFlat(target.t, src.t);
  addFlat(target.staff, src.staff);
  return target;
}

function pickMetrics(totals) {
  const s = (totals && totals.s) || {};
  const t = (totals && totals.t) || {};
  const metric = {
    dev_day: 0,
    visit: 0,
    dev_new: 0,
    page_views: 0,
    signup_view: 0,
    signup_ok: 0,
    login_start: 0,
    login_ok: 0,
    create_event_ok: 0,
    checkin_ok: 0,
    actions: 0,
    action_errors: 0,
  };
  for (const platform of Object.keys(s)) {
    const idents = s[platform];
    if (!idents || typeof idents !== "object") continue;
    for (const ident of Object.keys(idents)) {
      const counts = idents[ident];
      if (!counts || typeof counts !== "object") continue;
      for (const k of Object.keys(counts)) {
        const v = counts[k];
        if (!Number.isInteger(v) || v <= 0) continue;
        if (k === "dev_day") metric.dev_day += v;
        else if (k === "visit") metric.visit += v;
        else if (k === "dev_new") metric.dev_new += v;
        else if (k === "fl_signup_1") metric.signup_view += v;
        else if (k === "fl_signup_4") metric.signup_ok += v;
        else if (k === "fl_login_1") metric.login_start += v;
        else if (k === "fl_login_2") metric.login_ok += v;
        else if (k === "fl_create_event_5") metric.create_event_ok += v;
        else if (k === "fl_checkin_4") metric.checkin_ok += v;
        if (k.indexOf("pv_") === 0) metric.page_views += v;
      }
    }
  }
  for (const k of Object.keys(t)) {
    if (k.indexOf("ac_") !== 0) continue;
    const v = t[k];
    if (!Number.isInteger(v) || v <= 0) continue;
    metric.actions += v;
    if (k.slice(-4) === "_err") metric.action_errors += v;
  }
  return metric;
}

function computeP(s) {
  const p = {};
  for (const platform of Object.keys(s)) {
    const idents = s[platform];
    if (!idents || typeof idents !== "object") continue;
    const sum = {};
    for (const ident of Object.keys(idents)) {
      const counts = idents[ident];
      if (!counts || typeof counts !== "object") continue;
      for (const k of Object.keys(counts)) {
        if (UNSAFE_KEYS.has(k)) continue;
        const v = counts[k];
        if (!Number.isInteger(v) || v <= 0) continue;
        const prev = Object.prototype.hasOwnProperty.call(sum, k) ? sum[k] : 0;
        sum[k] = prev + v;
      }
    }
    if (Object.keys(sum).length) p[platform] = sum;
  }
  return p;
}

function computeAll(p) {
  const all = {};
  for (const platform of Object.keys(p)) {
    const counts = p[platform];
    for (const k of Object.keys(counts)) {
      if (UNSAFE_KEYS.has(k)) continue;
      const prev = Object.prototype.hasOwnProperty.call(all, k) ? all[k] : 0;
      all[k] = prev + counts[k];
    }
  }
  return all;
}

function maskMap(counts) {
  const out = {};
  if (!counts || typeof counts !== "object") return out;
  for (const k of Object.keys(counts)) {
    if (UNSAFE_KEYS.has(k)) continue;
    const v = counts[k];
    if (!Number.isInteger(v) || v <= 0) continue;
    out[k] = maskCount(v);
  }
  return out;
}

function maskS(s) {
  const out = {};
  for (const platform of Object.keys(s)) {
    const idents = s[platform];
    if (!idents || typeof idents !== "object") continue;
    const outIdents = {};
    for (const ident of Object.keys(idents)) {
      const masked = maskMap(idents[ident]);
      if (Object.keys(masked).length) outIdents[ident] = masked;
    }
    if (Object.keys(outIdents).length) out[platform] = outIdents;
  }
  return out;
}

function maskP(p) {
  const out = {};
  for (const platform of Object.keys(p)) {
    const masked = maskMap(p[platform]);
    if (Object.keys(masked).length) out[platform] = masked;
  }
  return out;
}

// t 只有 tb_ 開頭的鍵要遮罩（0 不寫鍵），其他照原值
function maskT(t) {
  const out = {};
  for (const k of Object.keys(t || {})) {
    if (UNSAFE_KEYS.has(k)) continue;
    const v = t[k];
    if (k.indexOf("tb_") !== 0) out[k] = v;
    else if (Number.isInteger(v) && v > 0) out[k] = maskCount(v);
  }
  return out;
}

const PUSH_SIDES = ["web", "iosApp"];

function maskPush(push) {
  const out = {};
  for (const side of PUSH_SIDES) {
    const value = push && push[side];
    out[side] = value ? { sent: maskCount(value.sent), accepted: maskCount(value.accepted) } : null;
  }
  return out.web || out.iosApp ? out : null;
}

// 把每日文件加總成一段本期與上一期。沒有上一期時 prevStart、prevEnd 傳空字串。
function accumulateWindow({ dailyByDate, curStart, curEnd, prevStart = "", prevEnd = "" }) {
  const present = (d) => {
    const data = dailyByDate.get(d);
    return data && data.missing !== true ? data : null;
  };
  const cur = emptyTotals();
  const prev = emptyTotals();
  const push = { web: null, iosApp: null };
  const series = [];
  let curDays = 0;
  let prevDays = 0;
  for (const d of enumerateDateKeys(curStart, curEnd)) {
    const data = present(d);
    series.push({ d, m: data ? pickMetrics(data) : null });
    if (!data) continue;
    addTotals(cur, data);
    curDays += 1;
    for (const side of PUSH_SIDES) {
      const value = data.push && data.push[side];
      if (!value) continue;
      const sum = push[side] || (push[side] = { sent: 0, accepted: 0 });
      sum.sent += value.sent || 0;
      sum.accepted += value.accepted || 0;
    }
  }
  if (prevStart && prevEnd) {
    for (const d of enumerateDateKeys(prevStart, prevEnd)) {
      const data = present(d);
      if (!data) continue;
      addTotals(prev, data);
      prevDays += 1;
    }
  }
  return { cur, prev, curDays, prevDays, series, push };
}

function buildWindow({
  days, asOf, cur, prev, curDays, prevDays, series, includeStaff,
  start, end, totalsOnly = false, push = null,
}) {
  const curTotals = cur || emptyTotals();
  const prevTotals = prev || emptyTotals();
  // p 與 all 必須先用未遮罩的數字算完，遮罩只影響輸出。
  const curP = computeP(curTotals.s || {});
  const prevP = computeP(prevTotals.s || {});
  const doc = {
    days,
    asOf,
    start,
    end,
    totalsOnly,
    curDays,
    prevDays,
    cur: {
      s: totalsOnly ? {} : maskS(curTotals.s || {}),
      p: totalsOnly ? {} : maskP(curP),
      all: computeAll(curP),
      t: maskT(curTotals.t),
    },
    prev: {
      s: totalsOnly ? {} : maskS(prevTotals.s || {}),
      p: totalsOnly ? {} : maskP(prevP),
      all: computeAll(prevP),
      t: maskT(prevTotals.t),
    },
    series,
    push: maskPush(push),
  };
  if (includeStaff) doc.staff = maskMap(curTotals.staff);
  return doc;
}

function sumUnits(totals) {
  if (!totals || typeof totals !== "object") return 0;
  let sum = 0;
  const s = totals.s || {};
  for (const platform of Object.keys(s)) {
    const idents = s[platform];
    if (!idents || typeof idents !== "object") continue;
    for (const ident of Object.keys(idents)) {
      const counts = idents[ident];
      if (!counts || typeof counts !== "object") continue;
      for (const k of Object.keys(counts)) {
        const v = counts[k];
        if (Number.isInteger(v) && v > 0) sum += v;
      }
    }
  }
  for (const map of [totals.t, totals.staff]) {
    if (!map || typeof map !== "object") continue;
    for (const k of Object.keys(map)) {
      if (HEALTH_T_KEYS.has(k)) continue;
      const v = map[k];
      if (Number.isInteger(v) && v > 0) sum += v;
    }
  }
  return sum;
}

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function evaluateDataAlerts({ recent, daysSinceStart, today } = {}) {
  const cur = today || {};
  const batches = cur.batches || 0;
  const dropped = cur.dropped || 0;
  const unknown = cur.unknown || 0;
  const bad = cur.bad || 0;
  const units = cur.units || 0;

  if (batches === 0) return ["昨天收到 0 包"];

  const lines = [];
  if (daysSinceStart >= 7 && Array.isArray(recent) && recent.length >= 5) {
    const med = median(recent);
    if (med > 0 && (batches < med * 0.5 || batches > med * 5)) {
      lines.push(`昨天收到 ${batches} 包，前 7 日中位數 ${med} 包`);
    }
    if (unknown + bad > (units + unknown + bad) * 0.01) {
      lines.push(`未知或格式錯誤 ${unknown + bad} 筆，超過 1%`);
    }
    if (dropped > (batches + dropped) * 0.01) {
      lines.push(`丟棄 ${dropped} 包，超過 1%`);
    }
  }
  return lines;
}

function toMillis(v) {
  if (v == null) return null;
  if (typeof v === "number") return v;
  if (typeof v.toMillis === "function") return v.toMillis();
  if (v instanceof Date) return v.getTime();
  return null;
}

function keyToMs(key) {
  return Date.parse(`${key}T00:00:00+08:00`);
}

function evaluateStall({ health, startDate, nowMs } = {}) {
  if (!health) return [];
  const lines = [];
  const lastRunAt = toMillis(health.lastRunAt);
  if (lastRunAt == null || nowMs - lastRunAt > 48 * HOUR_MS) {
    lines.push("每日彙總超過 48 小時沒有執行");
  }
  // 根本沒執行時，日期一定跟著落後，不必再說第二句
  if (startDate && lines.length === 0) {
    const yesterday = resolveAsOf(nowMs);
    const lastDate = health.lastDate || addDaysKey(startDate, -1);
    const lagDays = Math.round((keyToMs(yesterday) - keyToMs(lastDate)) / DAY_MS);
    if (lagDays > 2) lines.push(`每日彙總有執行但沒有成功，最後成功日期 ${lastDate}`);
  }
  return lines;
}

module.exports = {
  emptyTotals,
  addTotals,
  pickMetrics,
  accumulateWindow,
  buildWindow,
  sumUnits,
  evaluateDataAlerts,
  evaluateStall,
};
