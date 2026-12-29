"use strict";

/**
 * 廣告進站次數：鍵名格式、收件挑選、加總與查詢輸出。純函式，不碰資料庫。
 *
 * - 鍵名＝代號＋步驟，例如 m01a_1；沒登記的代號前端一律送 other。
 * - 這裡只認格式，不認名稱；名稱與網址參數只在前端登記表。
 * - 次數放在分片與每日文件的獨立欄位 ads，和使用分析的 s、t、staff 互不加總。
 */

const format = require("./entry-key-format.json");
const { maskCount } = require("./dashboard-mask");

const MAX_KEYS = 8;
const MAX_COUNT = 5;

// 鍵名 → { source, wave, creative, step }。只查這張表，不用收到的字串去組欄位。
const KEYS = new Map();
function addCode(code, parts) {
  for (let step = 1; step <= format.steps; step += 1) {
    KEYS.set(`${code}_${step}`, Object.freeze({ ...parts, step }));
  }
}
for (const source of format.platforms) {
  for (let n = 1; n <= format.waves; n += 1) {
    const wave = String(n).padStart(2, "0");
    for (const creative of format.creatives) addCode(`${source}${wave}${creative}`, { source, wave, creative });
  }
}
addCode(format.other, { source: format.other, wave: format.other, creative: format.other });

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** 收件：挑出合格的 [鍵, 次數]。超過鍵數上限整份不收；不合格的鍵略過，不另外計數。 */
function pickEntries(raw) {
  if (!isPlainObject(raw)) return [];
  const keys = Object.keys(raw);
  if (keys.length > MAX_KEYS) return [];
  return keys
    .filter((key) => KEYS.has(key) && Number.isInteger(raw[key]) && raw[key] >= 1 && raw[key] <= MAX_COUNT)
    .map((key) => [key, raw[key]]);
}

/** 把一份文件的 ads 加進 target（鍵 → 次數）。壞鍵、壞值略過。 */
function addEntries(target, raw) {
  if (!isPlainObject(raw)) return target;
  for (const key of Object.keys(raw)) {
    const count = raw[key];
    if (!KEYS.has(key) || !Number.isInteger(count) || count <= 0) continue;
    target[key] = (target[key] || 0) + count;
  }
  return target;
}

/**
 * 查詢輸出：天數、總數、各素材、各波次、各平台。
 * 每一格各自用真實次數加總後才遮罩（1～4 → -1）；依代號排序，不透露被遮罩的大小。
 */
function buildEntryWindow({ start, end, days, curDays, entries }) {
  const zero = () => new Array(format.steps).fill(0);
  const total = zero();
  const groups = { creative: new Map(), wave: new Map(), source: new Map() };
  const bump = (map, id, head, index, count) => {
    if (!map.has(id)) map.set(id, { ...head, counts: zero() });
    map.get(id).counts[index] += count;
  };
  for (const [key, count] of Object.entries(addEntries({}, entries))) {
    const { source, wave, creative, step } = KEYS.get(key);
    const index = step - 1;
    total[index] += count;
    bump(groups.creative, `${wave}/${creative}`, { wave, code: creative }, index, count);
    bump(groups.wave, wave, { code: wave }, index, count);
    bump(groups.source, source, { code: source }, index, count);
  }
  const rows = (map) => [...map.keys()].sort().map((id) => {
    const row = map.get(id);
    return { ...row, counts: row.counts.map(maskCount) };
  });
  return {
    start,
    end,
    days,
    curDays,
    total: total.map(maskCount),
    creative: rows(groups.creative),
    wave: rows(groups.wave),
    source: rows(groups.source),
  };
}

module.exports = { ENTRY_KEYS: [...KEYS.keys()], MAX_COUNT, MAX_KEYS, addEntries, buildEntryWindow, pickEntries };
