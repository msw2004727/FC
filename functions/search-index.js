"use strict";

/**
 * 首頁站內搜尋索引（計畫 pm-notes/home-search/plan.md §1、§2；站長 12-09 同意，已結束只保留 7 天）。
 *
 * 來源：(default) events、(default) teams、asia-main competitions → 一份公開索引 (default) searchIndex/public。
 * 條目是固定位置陣列（省流量，見 ENTRY 欄位說明），整份存成一個 JSON 字串；超過 PART_MAX_BYTES 拆成 public-2…。
 *
 * 安全邊界：
 *   - 只收「本來就公開讀得到」的資料：私密、俱樂部限定、草稿、內部賽、下架、刪除中一律不收（收錄條件見各 toXxxEntry）。
 *   - 條目不得含任何 UID、名單、聯絡方式；黑名單只留旗標 "b"（R-EVT-011／013 由前端以實際文件判斷）。
 *   - 活動 id 一律是 public eventId（R-ID-009／010：data.id 優先，沒有才用 docId；與 functions/index.js
 *     `eventData.id || eventDoc.id` 慣例相同，index.js 沒有可 require 的 helper，故在此寫同一式）。
 *
 * 文件形狀：searchIndex/public { v: 1, builtAt, parts, hot: string[], syn: '<JSON string[][]>', data: '<JSON 條目陣列>' }；
 *   多份時 searchIndex/public-2… { v: 1, builtAt, part: N, data }。syn 存 JSON 字串是因為 Firestore 不支援巢狀陣列。
 *
 * 觸發：
 *   - onSearchIndexEventWrite／onSearchIndexTeamWrite／onSearchIndexCompetitionWrite：前後各算一次條目，
 *     JSON 相同就結束（不讀不寫；報名改人數大多在這裡結束），不同才以交易讀改寫 searchIndex/public。
 *   - rebuildSearchIndexDaily：每天 04:30（台北）整份重建；新筆數 < 舊筆數 50% 且舊筆數 ≥ 20 → 不覆寫、logger.error（fail-closed）。
 */

const { sportLabelOf } = require("./sport-catalog");

const REGION = "asia-east1";
const CP_DATABASE_ID = "asia-main";
const INDEX_COLLECTION = "searchIndex";
const INDEX_DOC_ID = "public";
const INDEX_VERSION = 1;
const PART_MAX_BYTES = 600000;
const DAY_MS = 24 * 60 * 60 * 1000;
// 站長 12-09：已結束只保留 7 天（取代計畫原建議 30 天）。邊界含 7 天整（nowMs - endMs <= 7 天仍收）。
const ENDED_KEEP_MS = 7 * DAY_MS;
const HOT_MAX = 6;
// 對帳 fail-closed：舊筆數 ≥ 20 且新筆數少於舊筆數一半 → 不覆寫。
const REBUILD_MIN_OLD_COUNT = 20;
const REBUILD_MIN_RATIO = 0.5;

const NAME_MAX = 80;
const PLACE_MAX = 60;
const TAG_MAX = 20;
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
// 同 FC-B competition-share.ts CID_RE／isShareableCid
const CID_RE = /^cp_[A-Za-z0-9]{20}$/;

const KIND_EVENT = "e";
const KIND_COMPETITION = "c";
const KIND_CLUB = "k";
const KIND_VENUE = "v";
const KIND_ORDER = Object.freeze([KIND_EVENT, KIND_COMPETITION, KIND_CLUB, KIND_VENUE]);

// 條目狀態碼。前端把 ENDED_STATUSES 收在「已結束」區。
const STATUS = Object.freeze({
  OPEN: "open", // 報名中
  FULL: "full", // 已額滿
  UPCOMING: "upcoming", // 未開放（活動 status upcoming；賽事未到報名開始）
  CLOSED: "closed", // 賽事報名已截止、尚未開賽
  LIVE: "live", // 賽事進行中
  POSTPONED: "postponed", // 賽事延期
  ENDED: "ended",
  CANCELLED: "cancelled",
});
const ENDED_STATUSES = Object.freeze([STATUS.ENDED, STATUS.CANCELLED]);
const FLAG_BLOCKLIST = "b";

// 條目欄位位置：[kind, id, name, place, tags[], date('YYYY-MM-DD'|''), status, sport, count, flags]
const ENTRY = Object.freeze({ KIND: 0, ID: 1, NAME: 2, PLACE: 3, TAGS: 4, DATE: 5, STATUS: 6, SPORT: 7, COUNT: 8, FLAGS: 9 });

const DEFAULT_SYNONYMS = Object.freeze([
  Object.freeze(["比賽", "賽事", "盃", "聯賽", "錦標賽"]),
  Object.freeze(["新手", "入門", "初學", "新手團"]),
  Object.freeze(["足球", "踢球"]),
  Object.freeze(["羽球", "羽毛球"]),
  Object.freeze(["桌球", "乒乓球"]),
  Object.freeze(["籃球", "鬥牛"]),
]);

// 賽事分類（functions-cp validate.ts CATEGORIES；categoryOf 缺值視為 league）
const COMPETITION_CATEGORY_LABELS = Object.freeze({ league: "聯賽", cup: "盃賽", friendly: "友誼賽" });
// 賽事收錄（同 FC-B competition-share.ts isCompetitionShareable）
const SHAREABLE_COMPETITION_STATUSES = Object.freeze(["published", "postponed", "cancelled"]);

// 對帳只讀需要的欄位（.select 不減少讀取次數，只減少傳輸量）
const EVENT_SELECT_FIELDS = Object.freeze([
  "id", "title", "location", "date", "status", "sportTag", "type", "teamOnly", "privateEvent",
  "blockedUids", "max", "current", "deleted", "deletedAt",
]);
const TEAM_SELECT_FIELDS = Object.freeze(["id", "name", "region", "sportTag", "type", "members", "active"]);
const COMPETITION_SELECT_FIELDS = Object.freeze([
  "name", "sport", "sportTag", "category", "venues", "status", "hidden", "visibility", "deletingAt",
  "regOpenAt", "regCloseAt", "firstMatchAt", "lastMatchAt", "endedAt",
]);

const TRIGGER_BASE_OPTIONS = Object.freeze({
  region: REGION,
  memory: "256MiB",
  timeoutSeconds: 60,
  minInstances: 0,
  maxInstances: 2,
  cpu: "gcf_gen1", // 同 cp-club-mirror：觸發多半在比對後即結束，用較小 CPU 省費用
  // 寫失敗不重送：每日對帳會補回（避免 retry 重送舊事件覆蓋較新的條目）。
  retry: false,
});
const EVENT_TRIGGER_OPTIONS = Object.freeze({ ...TRIGGER_BASE_OPTIONS, document: "events/{docId}", database: "(default)" });
const TEAM_TRIGGER_OPTIONS = Object.freeze({ ...TRIGGER_BASE_OPTIONS, document: "teams/{teamId}", database: "(default)" });
const COMPETITION_TRIGGER_OPTIONS = Object.freeze({
  ...TRIGGER_BASE_OPTIONS, document: "competitions/{cid}", database: CP_DATABASE_ID,
});
const REBUILD_SCHEDULE_OPTIONS = Object.freeze({
  region: REGION,
  schedule: "30 4 * * *",
  timeZone: "Asia/Taipei",
  memory: "256MiB",
  timeoutSeconds: 120,
  minInstances: 0,
  maxInstances: 1,
  retryCount: 0,
});

/* ── 小工具 ─────────────────────────────────────── */

function toNowMs(now) {
  if (now instanceof Date) return now.getTime();
  const n = Number(now);
  return Number.isFinite(n) ? n : Date.now();
}

/** 單行文字：去控制字元、合併空白、trim、依字元（code point）截斷。非字串回 ""。 */
function cleanText(value, max) {
  if (typeof value !== "string") return "";
  // eslint-disable-next-line no-control-regex
  const s = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  const chars = Array.from(s);
  return chars.length > max ? chars.slice(0, max).join("") : s;
}

/** 同 functions-cp engine/util.ts toMillis（不同部署包、ESM TS，無法 require）。 */
function toMillis(v) {
  if (v == null) return null;
  if (typeof v === "object") {
    if (typeof v.toMillis === "function") return v.toMillis();
    if (typeof v.seconds === "number") return v.seconds * 1000;
  }
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.getTime();
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

function taipeiDateKey(ms) {
  const t = new Date(ms + 8 * 60 * 60 * 1000);
  const y = t.getUTCFullYear();
  const m = String(t.getUTCMonth() + 1).padStart(2, "0");
  const d = String(t.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * 解析活動 date（「2026/05/09 15:00~17:00」，台北時間）。
 * 與 functions/index.js parseEventStartDateInTaipei／parseEventEndDateInTaipei 同規則
 * （index.js 未拆模組、不能 require，故在此複寫；改那邊要同步這裡）：
 *   無時間 → 開始 00:00、結束 23:59；有「~」取後段為結束；結束時間壞掉退回開始時間。
 */
function parseEventDateRange(dateStr) {
  if (typeof dateStr !== "string") return null;
  const trimmed = dateStr.trim();
  if (!trimmed) return null;
  const [rawDatePart = "", rawTimePart = ""] = trimmed.split(/\s+/, 2);
  const parts = rawDatePart.split("/").map((p) => Number(p));
  if (parts.length < 3 || parts.some((p) => !Number.isFinite(p))) return null;
  const [year, month, day] = parts;
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  const hm = (text) => {
    const tp = String(text || "").split(":").map((p) => Number(p));
    if (tp.length >= 2 && Number.isFinite(tp[0]) && Number.isFinite(tp[1])) return [tp[0], tp[1]];
    return null;
  };
  const valid = ([h, mi]) => Number.isInteger(h) && Number.isInteger(mi) && h >= 0 && h <= 23 && mi >= 0 && mi <= 59;
  const toMs = ([h, mi]) => Date.UTC(year, month - 1, day, h - 8, mi, 0, 0);

  let start = [0, 0];
  let end = [23, 59];
  if (rawTimePart) {
    const s = hm(rawTimePart.split("~")[0]);
    if (s) start = s;
    const e = hm(rawTimePart.includes("~") ? rawTimePart.split("~")[1] : rawTimePart.split("~")[0]);
    end = e || start;
  }
  if (!valid(start) || !valid(end)) return null;
  const pad = (n) => String(n).padStart(2, "0");
  return { startMs: toMs(start), endMs: toMs(end), dateKey: `${year}-${pad(month)}-${pad(day)}` };
}

/** public eventId（R-ID-010）：data.id 優先，沒有才用 docId。 */
function publicEventId(doc, docId) {
  const fromData = typeof doc?.id === "string" ? doc.id.trim() : "";
  return fromData || String(docId || "").trim();
}

function isEndedStatus(status) {
  return ENDED_STATUSES.includes(status);
}

function hasNonEmptyArray(value) {
  return Array.isArray(value) && value.length > 0;
}

/* ── 條目 ───────────────────────────────────────── */

/**
 * 活動條目。不收：非物件、草稿、deleted === true、有 deletedAt、teamOnly === true、privateEvent === true、
 * 沒有名稱、date 無法解析、id 不合格式、已結束（status ended／cancelled 或結束時間已過）超過 7 天。
 * count 固定 0：人數每次報名都變，放進條目會讓每次報名都寫索引；只有額滿／恢復這類狀態翻轉才寫。
 */
function toEventEntry(doc, docId, now) {
  if (!doc || typeof doc !== "object") return null;
  const rawStatus = typeof doc.status === "string" ? doc.status.trim() : "";
  if (rawStatus === "draft") return null;
  if (doc.deleted === true || doc.deletedAt != null) return null;
  if (doc.teamOnly === true) return null;
  if (doc.privateEvent === true) return null;

  const id = publicEventId(doc, docId);
  if (!ID_RE.test(id)) return null;
  const name = cleanText(doc.title, NAME_MAX);
  if (!name) return null;
  const range = parseEventDateRange(doc.date);
  if (!range) return null;

  const nowMs = toNowMs(now);
  let status;
  if (rawStatus === "cancelled") status = STATUS.CANCELLED;
  else if (rawStatus === "ended" || range.endMs <= nowMs) status = STATUS.ENDED;
  else if (rawStatus === "upcoming") status = STATUS.UPCOMING;
  else {
    // 同 functions/index.js rebuildOccupancy：max > 0 且 current >= max 為額滿
    const max = Math.max(0, Number(doc.max || 0) || 0);
    const current = Number(doc.current || 0) || 0;
    status = rawStatus === "full" || (max > 0 && current >= max) ? STATUS.FULL : STATUS.OPEN;
  }
  if (isEndedStatus(status) && nowMs - range.endMs > ENDED_KEEP_MS) return null;

  const sport = cleanText(doc.sportTag, TAG_MAX);
  const tags = [sportLabelOf(sport), cleanText(doc.type, TAG_MAX)].filter(Boolean);
  const flags = hasNonEmptyArray(doc.blockedUids) ? FLAG_BLOCKLIST : "";
  return [KIND_EVENT, id, name, cleanText(doc.location, PLACE_MAX), tags, range.dateKey, status, sport, 0, flags];
}

/**
 * 俱樂部條目。收錄條件取最嚴：active === true（FC-B team-list-model.ts filterTeams 與 A getActiveTeams 用真值，
 * 這裡只認布林 true，避免對帳查詢 where('active','==',true) 與增量結果不一致）。Rules teams 讀取為公開。
 */
function toTeamEntry(doc, docId) {
  if (!doc || typeof doc !== "object") return null;
  if (doc.active !== true) return null;
  // 俱樂部 id 同一慣例：data.id 優先，沒有才用 docId（FC-B team.id ?? team._docId、functions/team-member-count.js）
  const id = publicEventId(doc, docId);
  if (!ID_RE.test(id)) return null;
  const name = cleanText(doc.name, NAME_MAX);
  if (!name) return null;
  const sport = cleanText(doc.sportTag, TAG_MAX);
  const tags = [sportLabelOf(sport)].filter(Boolean);
  const members = typeof doc.members === "number" && Number.isFinite(doc.members) ? Math.max(0, Math.floor(doc.members)) : 0;
  return [KIND_CLUB, id, name, cleanText(doc.region, PLACE_MAX), tags, "", "", sport, members, ""];
}

/** FC-B competition-share.ts isCompetitionShareable 同一條件。 */
function isCompetitionIndexable(doc, cid) {
  return !!doc && typeof doc === "object"
    && SHAREABLE_COMPETITION_STATUSES.includes(doc.status)
    && doc.hidden === false
    && doc.visibility === "public"
    && doc.deletingAt == null
    && CID_RE.test(String(cid || ""));
}

/**
 * 賽事條目。狀態推導同 functions-cp engine/phase.ts deriveCompetitionPhase：
 * cancelled → postponed → endedAt → 開賽前（未開放／報名中／報名截止）→ 進行中。
 * 已結束類（ended／cancelled）以 endedAt，沒有則 lastMatchAt、firstMatchAt 為結束時間，超過 7 天不收。
 */
function toCompetitionEntry(doc, cid, now) {
  if (!isCompetitionIndexable(doc, cid)) return null;
  const name = cleanText(doc.name, NAME_MAX);
  if (!name) return null;
  const first = toMillis(doc.firstMatchAt);
  if (first == null) return null;
  const nowMs = toNowMs(now);
  const endedAt = toMillis(doc.endedAt);

  let status;
  if (doc.status === "cancelled") status = STATUS.CANCELLED;
  else if (doc.status === "postponed") status = STATUS.POSTPONED;
  else if (doc.endedAt != null) status = STATUS.ENDED;
  else if (nowMs < first) {
    const regOpen = toMillis(doc.regOpenAt);
    const regClose = toMillis(doc.regCloseAt);
    if (regOpen != null && nowMs < regOpen) status = STATUS.UPCOMING;
    else if (regClose != null && nowMs < regClose) status = STATUS.OPEN;
    else status = STATUS.CLOSED;
  } else status = STATUS.LIVE;

  if (isEndedStatus(status)) {
    const endRef = endedAt ?? toMillis(doc.lastMatchAt) ?? first;
    if (nowMs - endRef > ENDED_KEEP_MS) return null;
  }

  const venues = Array.isArray(doc.venues) ? doc.venues : [];
  const place = cleanText(venues[0]?.name, PLACE_MAX);
  // 運動標籤優先；沒有就用記分規則的 sport（舊賽事都是足球）
  const sport = cleanText(doc.sportTag, TAG_MAX) || cleanText(doc.sport, TAG_MAX);
  const category = COMPETITION_CATEGORY_LABELS[doc.category] || COMPETITION_CATEGORY_LABELS.league;
  const tags = [sportLabelOf(sport), category, "賽事"].filter(Boolean);
  return [KIND_COMPETITION, String(cid), name, place, tags, taipeiDateKey(first), status, sport, 0, ""];
}

/* ── 場地、熱門、組裝 ─────────────────────────────── */

function venueKey(place) {
  return String(place || "").normalize("NFKC").toLowerCase().replace(/\s+/g, "");
}

/** 從活動、賽事條目的地點去重得出場地；count＝該地點已收錄的活動＋賽事數（含 7 天內已結束）。 */
function buildVenues(entries) {
  const map = new Map();
  for (const e of entries || []) {
    if (!Array.isArray(e) || (e[ENTRY.KIND] !== KIND_EVENT && e[ENTRY.KIND] !== KIND_COMPETITION)) continue;
    const place = e[ENTRY.PLACE];
    const key = venueKey(place);
    if (!key) continue;
    const found = map.get(key);
    if (found) found.count += 1;
    else map.set(key, { name: place, count: 1 });
  }
  return [...map.values()]
    .sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((v) => [KIND_VENUE, v.name, v.name, "", [], "", "", "", v.count, ""]);
}

/** 熱門：未結束活動中出現最多的運動名稱與場地名，合併排名取 HOT_MAX 個（不記任何人的搜尋字）。 */
function computeHot(entries) {
  const counts = new Map();
  const bump = (word) => {
    if (!word) return;
    counts.set(word, (counts.get(word) || 0) + 1);
  };
  for (const e of entries || []) {
    if (!Array.isArray(e) || e[ENTRY.KIND] !== KIND_EVENT || isEndedStatus(e[ENTRY.STATUS])) continue;
    const sport = e[ENTRY.SPORT];
    if (sport && sport !== "other") bump(sportLabelOf(sport));
    bump(e[ENTRY.PLACE]);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, HOT_MAX)
    .map(([word]) => word);
}

function compareEntries(a, b) {
  const ka = KIND_ORDER.indexOf(a[ENTRY.KIND]);
  const kb = KIND_ORDER.indexOf(b[ENTRY.KIND]);
  if (ka !== kb) return ka - kb;
  const ia = a[ENTRY.ID];
  const ib = b[ENTRY.ID];
  return ia < ib ? -1 : ia > ib ? 1 : 0;
}

/** 非場地條目去重（同 kind＋id 留最後一筆）、排序，再接上場地。 */
function assembleEntries(baseEntries) {
  const byKey = new Map();
  for (const e of baseEntries || []) {
    if (!Array.isArray(e) || e[ENTRY.KIND] === KIND_VENUE) continue;
    byKey.set(`${e[ENTRY.KIND]}\u0000${e[ENTRY.ID]}`, e);
  }
  const base = [...byKey.values()].sort(compareEntries);
  return [...base, ...buildVenues(base)];
}

/**
 * 同義詞表正規化。文件裡 syn 存成 JSON 字串（Firestore 不支援巢狀陣列，string[][] 無法直接寫入），
 * 所以這裡同時接受 string[][] 與其 JSON 字串；壞掉或全空退回預設表。
 */
function normalizeSynonyms(synonyms) {
  if (typeof synonyms === "string") {
    try {
      synonyms = JSON.parse(synonyms);
    } catch (_) {
      synonyms = null;
    }
  }
  if (!Array.isArray(synonyms)) return DEFAULT_SYNONYMS.map((g) => [...g]);
  const out = synonyms
    .filter(Array.isArray)
    .map((g) => g.map((w) => cleanText(w, TAG_MAX)).filter(Boolean))
    .filter((g) => g.length >= 2);
  return out.length ? out : DEFAULT_SYNONYMS.map((g) => [...g]);
}

/**
 * 整份建立。events／teams／competitions 是 [{ id: docId, data }]。
 * 回傳 { entries, hot, syn, count }；syn 是 string[][]（寫入文件時轉 JSON 字串）；count 不含場地（fail-closed 比較用）。
 */
function buildIndex({ events = [], teams = [], competitions = [], now, synonyms } = {}) {
  const base = [];
  for (const { id, data } of events) {
    const entry = toEventEntry(data, id, now);
    if (entry) base.push(entry);
  }
  for (const { id, data } of teams) {
    const entry = toTeamEntry(data, id);
    if (entry) base.push(entry);
  }
  for (const { id, data } of competitions) {
    const entry = toCompetitionEntry(data, id, now);
    if (entry) base.push(entry);
  }
  const entries = assembleEntries(base);
  return {
    entries,
    hot: computeHot(entries),
    syn: normalizeSynonyms(synonyms),
    count: entries.filter((e) => e[ENTRY.KIND] !== KIND_VENUE).length,
  };
}

function serializeIndex(entries) {
  return JSON.stringify(entries || []);
}

function utf8Bytes(text) {
  return Buffer.byteLength(text, "utf8");
}

/**
 * 把序列化後的條目陣列拆成每份 ≤ maxBytes（UTF-8）的 JSON 陣列字串。單一條目就超過 maxBytes 時丟錯。
 */
function splitParts(json, maxBytes = PART_MAX_BYTES) {
  const entries = JSON.parse(json);
  if (!Array.isArray(entries)) throw new TypeError("splitParts：json 必須是陣列");
  if (utf8Bytes(json) <= maxBytes) return [json];
  const parts = [];
  let current = [];
  let size = 2; // "[]"
  for (const entry of entries) {
    const piece = JSON.stringify(entry);
    const bytes = utf8Bytes(piece);
    if (bytes + 2 > maxBytes) throw new RangeError("splitParts：單一條目超過分片上限");
    const extra = current.length ? bytes + 1 : bytes;
    if (current.length && size + extra > maxBytes) {
      parts.push(`[${current.join(",")}]`);
      current = [];
      size = 2;
    }
    size += current.length ? bytes + 1 : bytes;
    current.push(piece);
  }
  if (current.length || !parts.length) parts.push(`[${current.join(",")}]`);
  return parts;
}

function partDocId(index) {
  return index === 0 ? INDEX_DOC_ID : `${INDEX_DOC_ID}-${index + 1}`;
}

function parseEntries(data) {
  if (typeof data !== "string") return null;
  try {
    const parsed = JSON.parse(data);
    return Array.isArray(parsed) ? parsed : null;
  } catch (_) {
    return null;
  }
}

/** 對帳 fail-closed：舊筆數 ≥ 20 且新筆數 < 舊筆數 50% → 不覆寫。 */
function shouldBlockRebuild(oldCount, newCount) {
  return oldCount >= REBUILD_MIN_OLD_COUNT && newCount < oldCount * REBUILD_MIN_RATIO;
}

/**
 * 增量：把舊條目換成新條目（任一可為 null）。回傳新 entries；不需改變時回 null。
 * 會同時移除 before／after 的 id（public id 改變時舊的要拿掉）。
 */
function applyEntryChange(entries, kind, beforeEntry, afterEntry) {
  const removeIds = new Set([beforeEntry?.[ENTRY.ID], afterEntry?.[ENTRY.ID]].filter(Boolean));
  const base = (entries || []).filter((e) => Array.isArray(e)
    && e[ENTRY.KIND] !== KIND_VENUE
    && !(e[ENTRY.KIND] === kind && removeIds.has(e[ENTRY.ID])));
  if (afterEntry) base.push(afterEntry);
  return assembleEntries(base);
}

/* ── 觸發器 ─────────────────────────────────────── */

const ENTRY_BUILDERS = Object.freeze({
  [KIND_EVENT]: (data, id, now) => toEventEntry(data, id, now),
  [KIND_CLUB]: (data, id) => toTeamEntry(data, id),
  [KIND_COMPETITION]: (data, id, now) => toCompetitionEntry(data, id, now),
});
const PARAM_KEYS = Object.freeze({ [KIND_EVENT]: "docId", [KIND_CLUB]: "teamId", [KIND_COMPETITION]: "cid" });

function snapData(snap) {
  if (!snap || snap.exists === false) return null;
  return typeof snap.data === "function" ? (snap.data() || null) : null;
}

/**
 * 增量觸發 handler。前後各算一次條目、JSON 相同就結束（不讀不寫）；不同才以交易讀改寫 searchIndex/public。
 * 例外：活動的原始 status 前後不同時一律進交易和索引現有條目比（時間已過後的自動結束，前後算出的條目相同，
 * 但索引裡可能還是舊狀態）；與索引相同就不寫。
 * 索引不存在、版本不認得、已分片或改完超過單份上限：記 log 後交給每日對帳，不在這裡重建。
 */
function createSearchIndexWriteHandler({ db, FieldValue, logger, kind, nowFn = () => Date.now() }) {
  const build = ENTRY_BUILDERS[kind];
  const paramKey = PARAM_KEYS[kind];
  const name = `[searchIndex:${kind}]`;
  return async (event) => {
    const docId = String(event?.params?.[paramKey] || "");
    const now = nowFn();
    const before = snapData(event?.data?.before);
    const after = snapData(event?.data?.after);
    const beforeEntry = build(before, docId, now);
    const afterEntry = build(after, docId, now);
    const statusChanged = kind === KIND_EVENT && !!before && !!after && before.status !== after.status
      && !!(beforeEntry || afterEntry);
    if (!statusChanged && JSON.stringify(beforeEntry) === JSON.stringify(afterEntry)) return { skipped: "unchanged" };

    const ref = db.collection(INDEX_COLLECTION).doc(INDEX_DOC_ID);
    try {
      return await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) {
          logger.warn(`${name} index missing; left for daily rebuild`, { kind });
          return { skipped: "missing" };
        }
        const current = snap.data() || {};
        if (current.v !== INDEX_VERSION) {
          logger.warn(`${name} unknown index version; left for daily rebuild`, { kind, v: current.v ?? null });
          return { skipped: "version" };
        }
        if (Number(current.parts || 1) > 1) {
          logger.error(`${name} index has multiple parts; incremental update skipped, daily rebuild will reconcile`, {
            kind, parts: current.parts,
          });
          return { skipped: "multipart" };
        }
        const entries = parseEntries(current.data);
        if (!entries) {
          logger.error(`${name} index data unreadable; left for daily rebuild`, { kind });
          return { skipped: "unreadable" };
        }
        const next = applyEntryChange(entries, kind, beforeEntry, afterEntry);
        const json = serializeIndex(next);
        if (json === current.data) return { skipped: "unchanged" };
        if (utf8Bytes(json) > PART_MAX_BYTES) {
          logger.error(`${name} index exceeds single part limit; left for daily rebuild to split`, {
            kind, bytes: utf8Bytes(json),
          });
          return { skipped: "oversize" };
        }
        tx.set(ref, {
          v: INDEX_VERSION,
          builtAt: FieldValue.serverTimestamp(),
          parts: 1,
          hot: computeHot(next),
          syn: JSON.stringify(normalizeSynonyms(current.syn)),
          data: json,
        });
        return { written: true };
      });
    } catch (err) {
      // 觸發是事後的，失敗不影響原本的報名／編輯；記錯後由每日對帳補（retry: false）。
      logger.error(`${name} incremental update failed; daily rebuild will reconcile`, {
        kind, code: err?.code ?? null, message: String(err?.message || "").slice(0, 200),
      });
      throw err;
    }
  };
}

/* ── 每日對帳 ───────────────────────────────────── */

/** 活動查詢下界：台北日期（now − 8 天）的「YYYY/MM/DD」。date 是補零字串時字典序 = 時間序（R-QUERY-002）。 */
function eventDateLowerBound(nowMs) {
  return taipeiDateKey(nowMs - ENDED_KEEP_MS - DAY_MS).replace(/-/g, "/");
}

async function readOldIndex(db) {
  const ref = db.collection(INDEX_COLLECTION).doc(INDEX_DOC_ID);
  const snap = await ref.get();
  if (!snap.exists) return { exists: false, parts: 0, count: 0, syn: null, reads: 1 };
  const data = snap.data() || {};
  const parts = Math.max(1, Number(data.parts || 1) || 1);
  let reads = 1;
  const all = parseEntries(data.data) || [];
  for (let i = 1; i < parts; i += 1) {
    const partSnap = await db.collection(INDEX_COLLECTION).doc(partDocId(i)).get();
    reads += 1;
    all.push(...(parseEntries(partSnap.exists ? partSnap.data()?.data : null) || []));
  }
  return {
    exists: true,
    parts,
    count: all.filter((e) => Array.isArray(e) && e[ENTRY.KIND] !== KIND_VENUE).length,
    syn: data.syn,
    reads,
  };
}

function createRebuildSearchIndexHandler({ db, getCpDb, FieldValue, logger, nowFn = () => Date.now() }) {
  return async () => {
    try {
      return await rebuildOnce();
    } catch (err) {
      logger.error("[rebuildSearchIndexDaily] rebuild failed; index left unchanged", {
        code: err?.code ?? null, message: String(err?.message || "").slice(0, 200),
      });
      throw err;
    }
  };

  async function rebuildOnce() {
    const nowMs = nowFn();
    const lower = eventDateLowerBound(nowMs);
    const [eventSnap, teamSnap, compSnap, old] = await Promise.all([
      db.collection("events").where("date", ">=", lower).select(...EVENT_SELECT_FIELDS).get(),
      db.collection("teams").where("active", "==", true).select(...TEAM_SELECT_FIELDS).get(),
      getCpDb().collection("competitions")
        .where("status", "in", [...SHAREABLE_COMPETITION_STATUSES])
        .select(...COMPETITION_SELECT_FIELDS).get(),
      readOldIndex(db),
    ]);
    const toList = (snap) => snap.docs.map((d) => ({ id: d.id, data: d.data() || {} }));
    const built = buildIndex({
      events: toList(eventSnap),
      teams: toList(teamSnap),
      competitions: toList(compSnap),
      now: nowMs,
      synonyms: old.syn,
    });
    const readStats = {
      events: eventSnap.size, teams: teamSnap.size, competitions: compSnap.size, indexDocs: old.reads,
    };

    if (shouldBlockRebuild(old.count, built.count)) {
      logger.error("[rebuildSearchIndexDaily] new count dropped below 50% of old; not overwriting (fail-closed)", {
        oldCount: old.count, newCount: built.count, reads: readStats,
      });
      return { blocked: true, oldCount: old.count, newCount: built.count };
    }

    const parts = splitParts(serializeIndex(built.entries));
    const batch = db.batch();
    const builtAt = FieldValue.serverTimestamp();
    parts.forEach((data, i) => {
      const ref = db.collection(INDEX_COLLECTION).doc(partDocId(i));
      if (i === 0) {
        batch.set(ref, { v: INDEX_VERSION, builtAt, parts: parts.length, hot: built.hot, syn: JSON.stringify(built.syn), data });
      } else {
        batch.set(ref, { v: INDEX_VERSION, builtAt, part: i + 1, data });
      }
    });
    for (let i = parts.length; i < old.parts; i += 1) {
      batch.delete(db.collection(INDEX_COLLECTION).doc(partDocId(i)));
    }
    await batch.commit();
    if (parts.length > 1) {
      logger.warn("[rebuildSearchIndexDaily] index split into multiple parts; incremental updates paused until it fits one part", {
        parts: parts.length,
      });
    }
    logger.log("[rebuildSearchIndexDaily] rebuilt", {
      count: built.count, entries: built.entries.length, parts: parts.length, oldCount: old.count, reads: readStats,
    });
    return { written: true, count: built.count, parts: parts.length };
  }
}

function createSearchIndexExports({ onDocumentWritten, onSchedule, db, getFirestore, FieldValue, logger }) {
  let cpDb = null;
  const getCpDb = () => {
    if (!cpDb) cpDb = getFirestore(CP_DATABASE_ID);
    return cpDb;
  };
  return {
    onSearchIndexEventWrite: onDocumentWritten(
      { ...EVENT_TRIGGER_OPTIONS },
      createSearchIndexWriteHandler({ db, FieldValue, logger, kind: KIND_EVENT }),
    ),
    onSearchIndexTeamWrite: onDocumentWritten(
      { ...TEAM_TRIGGER_OPTIONS },
      createSearchIndexWriteHandler({ db, FieldValue, logger, kind: KIND_CLUB }),
    ),
    onSearchIndexCompetitionWrite: onDocumentWritten(
      { ...COMPETITION_TRIGGER_OPTIONS },
      createSearchIndexWriteHandler({ db, FieldValue, logger, kind: KIND_COMPETITION }),
    ),
    rebuildSearchIndexDaily: onSchedule(
      { ...REBUILD_SCHEDULE_OPTIONS },
      createRebuildSearchIndexHandler({ db, getCpDb, FieldValue, logger }),
    ),
  };
}

module.exports = {
  CP_DATABASE_ID,
  COMPETITION_TRIGGER_OPTIONS,
  DEFAULT_SYNONYMS,
  ENDED_KEEP_MS,
  ENDED_STATUSES,
  ENTRY,
  EVENT_TRIGGER_OPTIONS,
  FLAG_BLOCKLIST,
  HOT_MAX,
  INDEX_COLLECTION,
  INDEX_DOC_ID,
  INDEX_VERSION,
  KIND_CLUB,
  KIND_COMPETITION,
  KIND_EVENT,
  KIND_VENUE,
  PART_MAX_BYTES,
  REBUILD_SCHEDULE_OPTIONS,
  STATUS,
  TEAM_TRIGGER_OPTIONS,
  applyEntryChange,
  buildIndex,
  buildVenues,
  computeHot,
  createRebuildSearchIndexHandler,
  createSearchIndexExports,
  createSearchIndexWriteHandler,
  eventDateLowerBound,
  isCompetitionIndexable,
  parseEventDateRange,
  partDocId,
  publicEventId,
  serializeIndex,
  shouldBlockRebuild,
  splitParts,
  toCompetitionEntry,
  toEventEntry,
  toTeamEntry,
};
