"use strict";

/**
 * 刪除帳號資料位置表的載入與驗證（W1）。
 * 純模組：只讀取位置表 JSON 與計畫模組，不讀時間、不讀環境變數、不寫 log、不做 I/O。
 */

const { ACTIONS, buildDeletionPlan } = require("./account-deletion-plan");
const rawTable = require("./account-deletion-locations.json");

const QUERY_KINDS = Object.freeze([
  "none",
  "doc",
  "collection",
  "query",
  "query_sum",
  "doc_id_prefix",
  "split_by_parent_event",
  "query_empty_field",
  "derived",
  "scan",
  "uncounted",
  "cp_delegated",
  "storage_prefix",
  "constant",
]);

const ANON_SCOPES = Object.freeze(["event", "record"]);
const RULES_FILES = Object.freeze(["main", "cp", "storage"]);

const ENTRY_KEYS = Object.freeze([
  "id",
  "db",
  "path",
  "action",
  "basis",
  "decisionRef",
  "rules",
  "query",
  "note",
]);
const ENTRY_KEYS_WITH_ANON = Object.freeze([...ENTRY_KEYS, "anonScope"]);
const PLAN_ENTRY_KEYS = Object.freeze(["id", "db", "path", "action", "basis", "decisionRef"]);

const META_REASONS = Object.freeze({
  TABLE_INVALID: "table_invalid",
  EXCLUSIONS_INVALID: "exclusions_invalid",
  BUCKETS_INVALID: "buckets_invalid",
  NON_DATA_INVALID: "non_data_invalid",
  ENTRY_KEYS: "entry_keys",
  ENTRY_DUPLICATE: "entry_duplicate",
  RULES_INVALID: "rules_invalid",
  QUERY_INVALID: "query_invalid",
  QUERY_ACTION_MISMATCH: "query_action_mismatch",
  ANON_SCOPE_INVALID: "anon_scope_invalid",
  NOTE_INVALID: "note_invalid",
});

const NON_DATA_KEYS = Object.freeze(["file", "match", "kind", "seeLocations"]);
const NON_DATA_KINDS = Object.freeze(["collection_group_read", "catch_all"]);
const RULE_KEYS = Object.freeze(["file", "match"]);
const WHERE_KEYS = Object.freeze(["field", "op", "value"]);
const QUERY_CORE_KEYS = Object.freeze(["collection", "group", "where"]);
const CP_QUERY_KINDS = Object.freeze(["none", "cp_delegated", "uncounted", "constant"]);

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(obj, keys) {
  if (!isPlainObject(obj)) return false;
  const actual = Object.keys(obj);
  if (actual.length !== keys.length) return false;
  return keys.every((key) => hasOwn(obj, key));
}

function invalid(reason, detail) {
  return { reason, detail: typeof detail === "string" ? detail : null };
}

function isCollectionId(value) {
  return typeof value === "string" && value.length > 0 && !value.includes("/");
}

function isUidPath(value, parity) {
  if (typeof value !== "string" || value.length === 0) return false;
  if (value.startsWith("/") || value.endsWith("/") || value.includes("//")) return false;
  if (!value.includes("{uid}")) return false;
  const segments = value.split("/");
  return segments.length % 2 === parity;
}

function validateWhereFields(clause) {
  if (typeof clause.field !== "string" || clause.field.length === 0) return false;
  // == 可比對布林旗標（3a W4：舊友誼賽主辦只擋 ended == false）；uid 條件仍限定恰好一個（見 validateCoreFields）
  if (clause.op === "==") return clause.value === "{uid}" || typeof clause.value === "boolean";
  if (clause.op === "array-contains") return clause.value === "{uid}";
  if (clause.op === "in") {
    if (!Array.isArray(clause.value) || clause.value.length < 1 || clause.value.length > 10) return false;
    return clause.value.every((value) => typeof value === "string");
  }
  return false;
}

function validateCoreFields(query) {
  if (!isCollectionId(query.collection)) return false;
  if (typeof query.group !== "boolean") return false;
  if (!Array.isArray(query.where) || query.where.length < 1 || query.where.length > 3) return false;
  let uidClauses = 0;
  for (const clause of query.where) {
    if (!isPlainObject(clause) || !hasExactKeys(clause, WHERE_KEYS)) return false;
    if (!validateWhereFields(clause)) return false;
    if (clause.value === "{uid}") uidClauses += 1;
  }
  return uidClauses === 1;
}

function isQueryCoreShape(query) {
  return isPlainObject(query) && hasExactKeys(query, QUERY_CORE_KEYS) && validateCoreFields(query);
}

function validateQuery(query, loc, byId) {
  if (!isPlainObject(query)) return false;
  const kind = query.kind;
  if (typeof kind !== "string" || !QUERY_KINDS.includes(kind)) return false;

  if (kind === "none" || kind === "scan" || kind === "uncounted" || kind === "cp_delegated") {
    return hasExactKeys(query, ["kind"]);
  }
  if (kind === "doc") {
    return hasExactKeys(query, ["kind", "path"]) && isUidPath(query.path, 0);
  }
  if (kind === "collection") {
    return hasExactKeys(query, ["kind", "path"]) && isUidPath(query.path, 1);
  }
  if (kind === "query") {
    if (!hasExactKeys(query, ["kind", "collection", "group", "where"])) return false;
    return validateCoreFields(query);
  }
  if (kind === "query_sum") {
    if (!hasExactKeys(query, ["kind", "queries"])) return false;
    if (!Array.isArray(query.queries) || query.queries.length < 1 || query.queries.length > 8) return false;
    return query.queries.every((item) => isQueryCoreShape(item));
  }
  if (kind === "doc_id_prefix") {
    if (!hasExactKeys(query, ["kind", "collection", "prefix"])) return false;
    if (!isCollectionId(query.collection)) return false;
    // §3.1792 Q14：允許「固定小寫字首_」在 {uid} 前（_expDedupe 的 regexp_／autoexp_），{uid} 後必須接 1～2 個底線，避免相近 uid 誤中
    // （取代原「必須以 {uid} 開頭」）
    return typeof query.prefix === "string" && /^(?:[a-z]{1,20}_)?\{uid\}_{1,2}$/.test(query.prefix);
  }
  if (kind === "split_by_parent_event") {
    if (!hasExactKeys(query, ["kind", "collection", "field", "bucket"])) return false;
    if (!isCollectionId(query.collection)) return false;
    if (typeof query.field !== "string") return false;
    return query.bucket === "active" || query.bucket === "closed";
  }
  if (kind === "query_empty_field") {
    if (!hasExactKeys(query, ["kind", "queries", "emptyField"])) return false;
    if (!Array.isArray(query.queries) || query.queries.length < 1 || query.queries.length > 4) return false;
    if (!query.queries.every((item) => isQueryCoreShape(item))) return false;
    return typeof query.emptyField === "string";
  }
  if (kind === "derived") {
    if (!hasExactKeys(query, ["kind", "from"])) return false;
    if (typeof query.from !== "string" || query.from.length === 0) return false;
    if (query.from === loc.id) return false;
    const target = byId.get(query.from);
    if (!target) return false;
    if (isPlainObject(target.query) && target.query.kind === "derived") return false;
    return true;
  }
  if (kind === "storage_prefix") {
    if (!hasExactKeys(query, ["kind", "prefix"])) return false;
    return typeof query.prefix === "string" && query.prefix.includes("{uid}");
  }
  if (kind === "constant") {
    if (!hasExactKeys(query, ["kind", "value"])) return false;
    return Number.isSafeInteger(query.value) && query.value >= 0;
  }
  return false;
}

/** 驗證資料位置表的 meta 欄位；遇到第一個錯回 { reason, detail }，全對回 null。 */
function validateLocationTableMeta(table) {
  if (!isPlainObject(table)) return invalid(META_REASONS.TABLE_INVALID, null);
  if (typeof table.version !== "string" || table.version.length === 0) {
    return invalid(META_REASONS.TABLE_INVALID, "version");
  }
  if (!Array.isArray(table.entries) || table.entries.length === 0) {
    return invalid(META_REASONS.TABLE_INVALID, "entries");
  }

  if (!isPlainObject(table.exclusions)) return invalid(META_REASONS.EXCLUSIONS_INVALID, "exclusions");
  const exclusions = table.exclusions;
  if (!Array.isArray(exclusions.reservedUidPatterns) || exclusions.reservedUidPatterns.length === 0
    || !exclusions.reservedUidPatterns.every((pattern) => typeof pattern === "string" && pattern.length > 0)) {
    return invalid(META_REASONS.EXCLUSIONS_INVALID, "reservedUidPatterns");
  }
  for (const pattern of exclusions.reservedUidPatterns) {
    try {
      new RegExp(pattern);
    } catch (err) {
      return invalid(META_REASONS.EXCLUSIONS_INVALID, "reservedUidPatterns");
    }
  }
  if (typeof exclusions.demoEventIdPrefix !== "string" || exclusions.demoEventIdPrefix.length === 0) {
    return invalid(META_REASONS.EXCLUSIONS_INVALID, "demoEventIdPrefix");
  }

  if (!Array.isArray(table.storageBuckets) || table.storageBuckets.length === 0
    || !table.storageBuckets.every((bucket) => typeof bucket === "string" && bucket.includes("{project}"))) {
    return invalid(META_REASONS.BUCKETS_INVALID, "storageBuckets");
  }

  const idSet = new Set();
  for (const loc of table.entries) {
    if (isPlainObject(loc) && typeof loc.id === "string") idSet.add(loc.id);
  }
  if (!Array.isArray(table.nonDataRulesMatches)) {
    return invalid(META_REASONS.NON_DATA_INVALID, "nonDataRulesMatches");
  }
  for (const item of table.nonDataRulesMatches) {
    if (!isPlainObject(item) || !hasExactKeys(item, NON_DATA_KEYS)) {
      return invalid(META_REASONS.NON_DATA_INVALID, "nonDataRulesMatches");
    }
    if (!RULES_FILES.includes(item.file)) return invalid(META_REASONS.NON_DATA_INVALID, "nonDataRulesMatches");
    if (typeof item.match !== "string" || item.match.length === 0) {
      return invalid(META_REASONS.NON_DATA_INVALID, "nonDataRulesMatches");
    }
    if (!NON_DATA_KINDS.includes(item.kind)) return invalid(META_REASONS.NON_DATA_INVALID, "nonDataRulesMatches");
    if (!Array.isArray(item.seeLocations) || !item.seeLocations.every((id) => typeof id === "string")) {
      return invalid(META_REASONS.NON_DATA_INVALID, "seeLocations");
    }
    if (!item.seeLocations.every((id) => idSet.has(id))) {
      return invalid(META_REASONS.NON_DATA_INVALID, "seeLocations");
    }
  }

  for (const loc of table.entries) {
    if (!isPlainObject(loc)) return invalid(META_REASONS.ENTRY_KEYS, null);
    const expectedKeys = hasOwn(loc, "anonScope") ? ENTRY_KEYS_WITH_ANON : ENTRY_KEYS;
    if (!hasExactKeys(loc, expectedKeys)) {
      return invalid(META_REASONS.ENTRY_KEYS, typeof loc.id === "string" ? loc.id : null);
    }
  }

  const seenIds = new Set();
  for (const loc of table.entries) {
    if (seenIds.has(loc.id)) {
      return invalid(META_REASONS.ENTRY_DUPLICATE, typeof loc.id === "string" ? loc.id : null);
    }
    seenIds.add(loc.id);
  }

  const byId = new Map();
  for (const loc of table.entries) {
    if (typeof loc.id === "string") byId.set(loc.id, loc);
  }

  for (const loc of table.entries) {
    const detail = typeof loc.id === "string" ? loc.id : null;
    if (!Array.isArray(loc.rules)) return invalid(META_REASONS.RULES_INVALID, detail);
    for (const rule of loc.rules) {
      if (!isPlainObject(rule) || !hasExactKeys(rule, RULE_KEYS)) {
        return invalid(META_REASONS.RULES_INVALID, detail);
      }
      if (!RULES_FILES.includes(rule.file)) return invalid(META_REASONS.RULES_INVALID, detail);
      if (typeof rule.match !== "string" || rule.match.length === 0) {
        return invalid(META_REASONS.RULES_INVALID, detail);
      }
      if (rule.file !== loc.db) return invalid(META_REASONS.RULES_INVALID, detail);
    }
  }

  for (const loc of table.entries) {
    const detail = typeof loc.id === "string" ? loc.id : null;
    if (!validateQuery(loc.query, loc, byId)) return invalid(META_REASONS.QUERY_INVALID, detail);
  }

  for (const loc of table.entries) {
    const detail = typeof loc.id === "string" ? loc.id : null;
    const action = loc.action;
    const kind = loc.query.kind;
    if ((action === ACTIONS.NONE) !== (kind === "none")) {
      return invalid(META_REASONS.QUERY_ACTION_MISMATCH, detail);
    }
    if (loc.db === "storage" && action !== ACTIONS.NONE && kind !== "storage_prefix") {
      return invalid(META_REASONS.QUERY_ACTION_MISMATCH, detail);
    }
    if (kind === "storage_prefix" && loc.db !== "storage") {
      return invalid(META_REASONS.QUERY_ACTION_MISMATCH, detail);
    }
    if (loc.db === "cp" && !CP_QUERY_KINDS.includes(kind)) {
      return invalid(META_REASONS.QUERY_ACTION_MISMATCH, detail);
    }
    if (loc.db === "main" && kind === "cp_delegated") {
      return invalid(META_REASONS.QUERY_ACTION_MISMATCH, detail);
    }
  }

  for (const loc of table.entries) {
    const detail = typeof loc.id === "string" ? loc.id : null;
    const needsScope = actionNeedsAnonScope(loc.action);
    const hasScope = hasOwn(loc, "anonScope");
    if (needsScope) {
      if (!hasScope || !ANON_SCOPES.includes(loc.anonScope)) {
        return invalid(META_REASONS.ANON_SCOPE_INVALID, detail);
      }
    } else if (hasScope) {
      return invalid(META_REASONS.ANON_SCOPE_INVALID, detail);
    }
  }

  for (const loc of table.entries) {
    const detail = typeof loc.id === "string" ? loc.id : null;
    if (typeof loc.note !== "string" || loc.note.length < 1 || loc.note.length > 300) {
      return invalid(META_REASONS.NOTE_INVALID, detail);
    }
  }

  return null;
}

function actionNeedsAnonScope(action) {
  return action === ACTIONS.DEIDENTIFY_PLACEHOLDER || action === ACTIONS.ANONYMIZE_AUTHOR;
}

/** 將完整位置表轉成 buildDeletionPlan 使用的位置表（每列只留 6 個 key）。 */
function toPlanTable(table) {
  return {
    version: table.version,
    entries: table.entries.map((loc) => {
      const entry = {};
      for (const key of PLAN_ENTRY_KEYS) entry[key] = loc[key];
      return entry;
    }),
  };
}

function deepFreeze(value) {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

let cachedTable = null;

/** 載入並驗證位置表；結果深凍結並在模組內快取。 */
function loadLocationTable() {
  if (cachedTable !== null) return cachedTable;

  const meta = validateLocationTableMeta(rawTable);
  if (meta !== null) {
    const detailSuffix = meta.detail === null ? "" : ` (${meta.detail})`;
    throw new Error(`account-deletion-locations: ${meta.reason}${detailSuffix}`);
  }

  const planTable = toPlanTable(rawTable);
  const counts = {};
  for (const entry of planTable.entries) counts[entry.id] = 0;

  const planResult = buildDeletionPlan({
    locationTable: planTable,
    snapshot: {
      caseId: "DR-0000-AAAA",
      uid: "load-check",
      counts,
      activePenaltyCount: 0,
    },
    seedCommitment: "0".repeat(64),
  });
  if (!planResult || planResult.ok !== true) {
    const reason = planResult && planResult.reason ? planResult.reason : "plan_invalid";
    const detail = planResult && planResult.detail !== null && planResult.detail !== undefined
      ? planResult.detail
      : null;
    const detailSuffix = detail === null ? "" : ` (${detail})`;
    throw new Error(`account-deletion-locations: ${reason}${detailSuffix}`);
  }

  const cloned = JSON.parse(JSON.stringify(rawTable));
  const table = {
    version: cloned.version,
    entries: cloned.entries,
    planTable: toPlanTable(cloned),
    exclusions: cloned.exclusions,
    storageBuckets: cloned.storageBuckets,
    nonDataRulesMatches: cloned.nonDataRulesMatches,
  };
  cachedTable = deepFreeze(table);
  return cachedTable;
}

/** uid 是否為保留（排除）uid；非字串一律 false。 */
function isExcludedUid(uid, table = loadLocationTable()) {
  if (typeof uid !== "string") return false;
  return table.exclusions.reservedUidPatterns.some((pattern) => new RegExp(pattern).test(uid));
}

/** 回傳把 {project} 換成 projectId 的 Storage bucket 名稱清單。 */
function bucketNames(projectId, table = loadLocationTable()) {
  if (typeof projectId !== "string" || !/^[a-z0-9-]{4,40}$/.test(projectId)) {
    throw new TypeError("bucketNames: invalid projectId");
  }
  return table.storageBuckets.map((bucket) => bucket.replace(/\{project\}/g, projectId));
}

module.exports = {
  QUERY_KINDS,
  ANON_SCOPES,
  RULES_FILES,
  ENTRY_KEYS,
  META_REASONS,
  validateLocationTableMeta,
  toPlanTable,
  loadLocationTable,
  isExcludedUid,
  bucketNames,
};
