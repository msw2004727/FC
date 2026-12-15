"use strict";

/**
 * 刪除帳號資料位置表的試算（W2）。
 * 只計數，不讀文件內容；每次後端呼叫計入 queryCount；任何失敗整筆失敗且不洩漏 uid。
 */

const { bucketNames } = require("./account-deletion-locations");

const SNAPSHOT_LIMITS = Object.freeze({
  concurrency: 8,
  splitMaxDocs: 2000,
  emptyFieldMaxDocs: 200,
  storageMaxResults: 1000,
});

const ACTIVE_EVENT_STATUSES = Object.freeze(["upcoming", "open", "full"]);
const SNAPSHOT_ERROR = "snapshot_query_failed";
const OPEN_REPORT_LOCATION_ID = "main.report-targets.reported";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function wrapError(locationId, err) {
  const wrapped = new Error(SNAPSHOT_ERROR);
  wrapped.locationId = locationId;
  const code = err && (typeof err.code === "string" || typeof err.code === "number") ? err.code : null;
  wrapped.code = code;
  return wrapped;
}

function isEmptyFieldValue(value) {
  return value === undefined || value === null || (typeof value === "string" && value.trim() === "");
}

function sortUnique(values) {
  return [...new Set(values)].sort();
}

async function collectDeletionSnapshot(params) {
  const { db, storage, FieldPath, uid, table, projectId } = params || {};

  if (typeof uid !== "string" || uid.length < 1 || uid.length > 128 || uid.includes("/") || uid.trim() !== uid) {
    throw new TypeError("invalid uid");
  }
  if (!table || !Array.isArray(table.entries)) {
    throw new TypeError("invalid table");
  }

  const replaceUid = (value) => {
    if (typeof value !== "string") return value;
    return value.split("{uid}").join(uid);
  };

  const replaceWhereValue = (value) => {
    if (Array.isArray(value)) return value.map((item) => replaceUid(item));
    return replaceUid(value);
  };

  let queryCount = 0;
  const bump = () => {
    queryCount += 1;
  };

  const counts = {};
  const scanIds = new Set();
  const uncountedIds = new Set();
  const delegatedIds = new Set();
  const cappedIds = new Set();

  const splitCache = new Map();

  const buildQuery = (queryCore) => {
    const collection = replaceUid(queryCore.collection);
    let query = queryCore.group ? db.collectionGroup(collection) : db.collection(collection);
    for (const clause of queryCore.where || []) {
      query = query.where(clause.field, clause.op, replaceWhereValue(clause.value));
    }
    return query;
  };

  const runCount = async (query) => {
    bump();
    const snap = await query.count().get();
    return snap.data().count;
  };

  const getSplitGroup = (query) => {
    const key = `${replaceUid(query.collection)}|${query.field}`;
    if (splitCache.has(key)) return splitCache.get(key);

    const promise = (async () => {
      const collection = replaceUid(query.collection);
      const queryRef = db.collectionGroup(collection)
        .where(query.field, "==", uid)
        .select()
        .limit(SNAPSHOT_LIMITS.splitMaxDocs + 1);
      bump();
      const snap = await queryRef.get();

      let docs = snap.docs || [];
      let capped = false;
      if (docs.length > SNAPSHOT_LIMITS.splitMaxDocs) {
        capped = true;
        docs = docs.slice(0, SNAPSHOT_LIMITS.splitMaxDocs);
      }

      const parentRefs = new Map();
      const parentPathByDoc = [];
      for (const doc of docs) {
        const parentDoc = doc.ref && doc.ref.parent ? doc.ref.parent.parent : null;
        const parentPath = parentDoc ? parentDoc.path : null;
        parentPathByDoc.push(parentPath);
        if (parentDoc && !parentRefs.has(parentPath)) parentRefs.set(parentPath, parentDoc);
      }

      const statusByPath = new Map();
      const refs = [...parentRefs.values()];
      for (let i = 0; i < refs.length; i += 100) {
        const batch = refs.slice(i, i + 100);
        bump();
        const snaps = await db.getAll(...batch, { fieldMask: ["status"] });
        for (const parentSnap of snaps) {
          const parentPath = parentSnap && parentSnap.ref ? parentSnap.ref.path : null;
          if (!parentPath) continue;
          statusByPath.set(parentPath, parentSnap.exists === true ? parentSnap.get("status") : undefined);
        }
      }

      let active = 0;
      let closed = 0;
      for (const parentPath of parentPathByDoc) {
        if (parentPath === null) {
          closed += 1;
          continue;
        }
        const status = statusByPath.get(parentPath);
        if (ACTIVE_EVENT_STATUSES.includes(status)) active += 1;
        else closed += 1;
      }
      return { active, closed, capped };
    })();

    splitCache.set(key, promise);
    return promise;
  };

  const computeEntry = async (entry) => {
    const query = entry.query;
    const kind = query.kind;

    if (kind === "none") return { count: 0 };
    if (kind === "scan") return { count: 1, scan: true };
    if (kind === "uncounted") return { count: 0, uncounted: true };
    if (kind === "cp_delegated") return { count: 0, delegated: true };
    if (kind === "constant") return { count: query.value };

    if (kind === "doc") {
      const replaced = replaceUid(query.path);
      const parts = replaced.split("/");
      const docId = parts.pop();
      const collectionPath = parts.join("/");
      const count = await runCount(db.collection(collectionPath).where(FieldPath.documentId(), "==", docId));
      return { count };
    }

    if (kind === "collection") {
      const count = await runCount(db.collection(replaceUid(query.path)));
      return { count };
    }

    if (kind === "query") {
      const count = await runCount(buildQuery(query));
      return { count };
    }

    if (kind === "query_sum") {
      let total = 0;
      for (const sub of query.queries || []) {
        total += await runCount(buildQuery(sub));
      }
      return { count: total };
    }

    if (kind === "doc_id_prefix") {
      const collection = replaceUid(query.collection);
      const prefix = replaceUid(query.prefix);
      const queryRef = db.collection(collection)
        .where(FieldPath.documentId(), ">=", prefix)
        .where(FieldPath.documentId(), "<", prefix + "\uf8ff");
      const count = await runCount(queryRef);
      return { count };
    }

    if (kind === "split_by_parent_event") {
      const data = await getSplitGroup(query);
      const count = query.bucket === "active" ? data.active : data.closed;
      return { count, capped: data.capped };
    }

    if (kind === "query_empty_field") {
      const emptyField = query.emptyField;
      const allDocs = [];
      let capped = false;
      for (const sub of query.queries || []) {
        const queryRef = buildQuery(sub).select(emptyField).limit(SNAPSHOT_LIMITS.emptyFieldMaxDocs + 1);
        bump();
        const snap = await queryRef.get();
        let docs = snap.docs || [];
        if (docs.length > SNAPSHOT_LIMITS.emptyFieldMaxDocs) {
          capped = true;
          docs = docs.slice(0, SNAPSHOT_LIMITS.emptyFieldMaxDocs);
        }
        allDocs.push(...docs);
      }

      const seen = new Set();
      let count = 0;
      for (const doc of allDocs) {
        const path = doc.ref.path;
        if (seen.has(path)) continue;
        seen.add(path);
        if (isEmptyFieldValue(doc.get(emptyField))) count += 1;
      }
      return { count, capped };
    }

    if (kind === "storage_prefix") {
      const prefix = replaceUid(query.prefix);
      const names = bucketNames(projectId, table);
      let total = 0;
      let capped = false;
      for (const name of names) {
        bump();
        const [files] = await storage.bucket(name).getFiles({
          prefix,
          maxResults: SNAPSHOT_LIMITS.storageMaxResults,
          autoPaginate: false,
        });
        const list = files || [];
        total += list.length;
        if (list.length >= SNAPSHOT_LIMITS.storageMaxResults) capped = true;
      }
      return { count: total, capped };
    }

    throw new Error("unknown kind");
  };

  const taskEntries = table.entries.filter((entry) => entry && entry.query && entry.query.kind !== "derived");
  let nextIndex = 0;
  let firstError = null;

  const worker = async () => {
    while (firstError === null) {
      const index = nextIndex;
      if (index >= taskEntries.length) return;
      nextIndex += 1;
      const entry = taskEntries[index];
      try {
        const result = await computeEntry(entry);
        counts[entry.id] = result.count;
        if (result.scan) scanIds.add(entry.id);
        if (result.uncounted) uncountedIds.add(entry.id);
        if (result.delegated) delegatedIds.add(entry.id);
        if (result.capped) cappedIds.add(entry.id);
      } catch (err) {
        if (firstError === null) firstError = wrapError(entry.id, err);
      }
    }
  };

  const workerCount = Math.min(SNAPSHOT_LIMITS.concurrency, taskEntries.length);
  const workers = [];
  for (let i = 0; i < workerCount; i += 1) workers.push(worker());
  await Promise.all(workers);
  if (firstError !== null) throw firstError;

  for (const entry of table.entries) {
    if (entry && entry.query && entry.query.kind === "derived") {
      counts[entry.id] = counts[entry.query.from];
    }
  }

  let activePenaltyCount = 0;
  let restricted = 0;
  try {
    bump();
    const snaps = await db.getAll(db.doc("users/" + uid), { fieldMask: ["isRestricted"] });
    const userSnap = snaps && snaps[0] ? snaps[0] : null;
    restricted = userSnap && userSnap.exists === true && userSnap.get("isRestricted") === true ? 1 : 0;
    const blocked = counts["main.events.blocked"] || 0;
    activePenaltyCount = restricted + blocked;
  } catch (err) {
    throw wrapError("activePenaltyCount", err);
  }

  // 站長確認畫面的四個計數（§3.1818 第 2 項、§3.1821）：只有數字、不列對象。
  // 未結檢舉＝被檢舉對象（reportTargets）仍 open 的份數；查詢沿用位置表該列條件再加 status，兩個等號條件由單欄自動索引合併，不需新索引。
  const countOf = (id) => (Object.prototype.hasOwnProperty.call(counts, id) ? counts[id] : null);
  let openReportCount = null;
  const reportEntry = table.entries.find((entry) => entry && entry.id === OPEN_REPORT_LOCATION_ID);
  if (reportEntry && reportEntry.query && reportEntry.query.kind === "query") {
    try {
      openReportCount = await runCount(buildQuery(reportEntry.query).where("status", "==", "open"));
    } catch (err) {
      throw wrapError("reviewCounts", err);
    }
  }
  const reviewCounts = {
    restricted: restricted === 1,
    blockedByCount: countOf("main.block-edges.blocked"),
    openReportCount,
    eventBlacklistCount: countOf("main.events.blocked"),
  };

  return {
    counts,
    activePenaltyCount,
    reviewCounts,
    scanLocationIds: sortUnique([...scanIds]),
    uncountedLocationIds: sortUnique([...uncountedIds]),
    delegatedLocationIds: sortUnique([...delegatedIds]),
    cappedLocationIds: sortUnique([...cappedIds]),
    queryCount,
  };
}

module.exports = {
  SNAPSHOT_LIMITS,
  ACTIVE_EVENT_STATUSES,
  SNAPSHOT_ERROR,
  OPEN_REPORT_LOCATION_ID,
  collectDeletionSnapshot,
};
