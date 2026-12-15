"use strict";

/**
 * 刪除帳號執行器：刪除類位置的處理函式。
 *
 * 本檔不 require 任何 firebase 套件；db、FieldValue、FieldPath、now 全部由 deps 注入。
 * 契約：
 * - done: true 只能在重新查詢後確定查不到本人資料時回傳。
 * - 同一位置重跑必須冪等。
 * - 丟出的錯誤只帶 code，訊息與 code 不得含 uid、文件路徑或文件 id。
 */

const DELETE_ACTIONS = Object.freeze([
  "delete_owned_docs",
  "delete_uid_keyed",
  "delete_user_subcollection",
  "delete_user_doc",
]);

const W7_6_SCAN_LOCATIONS = Object.freeze([
  "main.teams.roster-snapshots",
  "main.shot-game-rankings",
  "main.kick-game-rankings",
]);

const PARENT_DOC_CHECK = Object.freeze({
  "main.shot-game-scores": "shotGameScores",
  "main.kick-game-scores": "kickGameScores",
  // W9（§3.1832）：權限授予稽核 userPermissionGrantAudit/{uid}/entries 刪完，再確認上層文件不存在
  "main.user-permission-grant-audit": "userPermissionGrantAudit",
});

const ALLOWED_KINDS = Object.freeze([
  "doc",
  "collection",
  "query",
  "query_sum",
  "doc_id_prefix",
]);

const SPECIAL_LOCATION_IDS = Object.freeze([
  "main.likes",
  "main.users.pm-thread-messages",
  "main.pm-groups.member-docs",
  "main.friend-requests.incoming",
]);

// 讀數上限後半：每份按讚文件最壞讀數（取頁 1＋交易內按讚 1＋父留言 1），頁大小依它算，每輪讀數不超過上限
const LIKE_READS_PER_DOC = 3;

// pmThreadMessages 兩層游標：清單頁上限 100 及最少剩餘讀數
const PM_THREAD_LIST_PAGE_MAX = 100;
const PM_THREAD_MIN_READS = 3;

// pmGroups member-docs 分頁：清單頁上限 150 及最少剩餘讀數
const PM_GROUP_LIST_PAGE_MAX = 150;
const PM_GROUP_MIN_READS = 2;

const CURSOR_LOCATION_IDS = Object.freeze([
  "main.users.pm-thread-messages",
  "main.pm-groups.member-docs",
  "main.friend-requests.incoming",
]);

function canHandleDelete(entry) {
  if (!entry || typeof entry !== "object") return false;
  if (entry.db !== "main") return false;
  if (!DELETE_ACTIONS.includes(entry.action)) return false;
  if (W7_6_SCAN_LOCATIONS.includes(entry.id)) return false;
  if (SPECIAL_LOCATION_IDS.includes(entry.id)) return true;

  const kind = entry.query && entry.query.kind;
  return ALLOWED_KINDS.includes(kind);
}

function makeError(code) {
  const error = new Error("delete handler error");
  error.code = code;
  return error;
}

function isValidUid(uid) {
  return (
    typeof uid === "string" &&
    uid.length >= 1 &&
    uid.length <= 128 &&
    !uid.includes("/") &&
    uid.trim() === uid
  );
}

function getCursorAfter(scanCursor) {
  if (
    scanCursor &&
    typeof scanCursor === "object" &&
    typeof scanCursor.after === "string"
  ) {
    return scanCursor.after;
  }
  return null;
}

function cursorObject(after) {
  return after !== null && after !== undefined ? { after } : undefined;
}

function getPmThreadCursor(scanCursor) {
  let after = null;
  let thread = null;
  if (
    scanCursor &&
    typeof scanCursor === "object" &&
    !Array.isArray(scanCursor)
  ) {
    if (
      typeof scanCursor.after === "string" &&
      scanCursor.after.length > 0
    ) {
      after = scanCursor.after;
    }
    if (
      typeof scanCursor.thread === "string" &&
      scanCursor.thread.length > 0 &&
      !scanCursor.thread.includes("/")
    ) {
      thread = scanCursor.thread;
    }
  }
  return { after, thread };
}

function getPmGroupsCursor(scanCursor) {
  let source = "member_uids";
  let after = null;
  if (
    scanCursor &&
    typeof scanCursor === "object" &&
    !Array.isArray(scanCursor)
  ) {
    if (
      scanCursor.source === "member_uids" ||
      scanCursor.source === "group_threads"
    ) {
      source = scanCursor.source;
      if (
        typeof scanCursor.after === "string" &&
        scanCursor.after.length > 0
      ) {
        after = scanCursor.after;
      }
    }
  }
  return { source, after };
}

function isCursorLocation(locationId) {
  return CURSOR_LOCATION_IDS.includes(locationId);
}

function sanitizeError(error, uid) {
  let code = "internal";
  if (
    error &&
    (typeof error.code === "string" || typeof error.code === "number")
  ) {
    code = error.code;
  }
  if (typeof code === "string" && uid && code.includes(uid)) {
    code = "internal";
  }
  const sanitized = new Error("delete handler failed");
  sanitized.code = code;
  return sanitized;
}

function createDeleteLocationHandler(deps) {
  if (!deps || typeof deps !== "object") {
    throw new TypeError("createDeleteLocationHandler: missing deps");
  }
  for (const key of ["db", "FieldValue", "FieldPath", "now"]) {
    if (deps[key] === undefined || deps[key] === null) {
      throw new TypeError(`createDeleteLocationHandler: missing ${key}`);
    }
  }

  const db = deps.db;
  const FieldPath = deps.FieldPath;
  const now = deps.now;

  function subst(value, uid) {
    if (typeof value !== "string") return value;
    return value.split("{uid}").join(uid);
  }

  function substValue(value, uid) {
    if (Array.isArray(value)) {
      return value.map((item) => substValue(item, uid));
    }
    if (typeof value === "string") return subst(value, uid);
    return value;
  }

  function makeState(ctx) {
    const limits = ctx.limits || {};
    return {
      maxReads: limits.maxReads,
      maxWrites: limits.maxWrites,
      deadlineMs: ctx.deadlineMs,
      reads: 0,
      writes: 0,
    };
  }

  function overBudget(state) {
    return (
      state.reads >= state.maxReads ||
      state.writes >= state.maxWrites ||
      now() >= state.deadlineMs
    );
  }

  function baseN(state) {
    return Math.max(1, Math.min(state.maxReads, state.maxWrites));
  }

  function effectiveQueryLimit(state, base) {
    const remainingReads = state.maxReads - state.reads;
    const remainingWrites = state.maxWrites - state.writes;
    const limit = Math.min(base, remainingReads, remainingWrites);
    return limit >= 1 ? Math.floor(limit) : 0;
  }

  function addQueryRead(state, docs) {
    const count = Array.isArray(docs) ? docs.length : 0;
    state.reads += count > 0 ? count : 1;
  }

  async function deleteRefs(refs, state) {
    for (let i = 0; i < refs.length; i += 400) {
      const chunk = refs.slice(i, i + 400);
      const batch = db.batch();
      for (const ref of chunk) {
        batch.delete(ref);
      }
      await batch.commit();
      state.writes += chunk.length;
    }
  }

  async function deleteQueryToEmpty(makeQuery, state, deletedSet) {
    if (overBudget(state)) return { done: false, budget: true };

    const n = baseN(state);
    const limit = effectiveQueryLimit(state, n);
    if (limit < 1) return { done: false, budget: true };

    const snapshot = await makeQuery().select().limit(limit).get();
    const docs =
      snapshot && Array.isArray(snapshot.docs) ? snapshot.docs : [];
    addQueryRead(state, docs);

    const refs = [];
    for (const doc of docs) {
      const path = doc && doc.ref && doc.ref.path;
      if (!path) continue;
      if (deletedSet && deletedSet.has(path)) continue;
      if (deletedSet) deletedSet.add(path);
      refs.push(doc.ref);
    }

    if (refs.length > 0) {
      await deleteRefs(refs, state);
    }

    if (docs.length < limit) {
      if (overBudget(state)) return { done: false, budget: true };
      const confirmSnapshot = await makeQuery().select().limit(1).get();
      const confirmDocs =
        confirmSnapshot && Array.isArray(confirmSnapshot.docs)
          ? confirmSnapshot.docs
          : [];
      addQueryRead(state, confirmDocs);
      if (confirmDocs.length === 0) return { done: true };
      return { done: false };
    }

    return { done: false };
  }

  async function ensureDocAbsent(path, state) {
    if (overBudget(state)) return { done: false, budget: true };

    const ref = db.doc(path);
    const first = await ref.get();
    state.reads += 1;

    if (first && first.exists === true) {
      await deleteRefs([ref], state);
    }

    if (overBudget(state)) return { done: false, budget: true };

    const second = await ref.get();
    state.reads += 1;
    return { done: !(second && second.exists === true) };
  }

  function buildQueryFromSpec(spec, uid) {
    const collection = subst(spec.collection, uid);
    let query = spec.group
      ? db.collectionGroup(collection)
      : db.collection(collection);

    const whereList = Array.isArray(spec.where) ? spec.where : [];
    for (const clause of whereList) {
      if (!clause) continue;
      const value = substValue(clause.value, uid);
      query = query.where(clause.field, clause.op, value);
    }
    return query;
  }

  async function handleQuerySum(entry, state, uid) {
    const deletedSet = new Set();
    const queries =
      entry.query && Array.isArray(entry.query.queries)
        ? entry.query.queries
        : [];

    for (const spec of queries) {
      if (overBudget(state)) return { done: false };
      const result = await deleteQueryToEmpty(
        () => buildQueryFromSpec(spec, uid),
        state,
        deletedSet
      );
      if (!result.done) return { done: false };
    }

    return { done: true };
  }

  async function handleDocIdPrefix(entry, state, uid) {
    const collection = subst(entry.query.collection, uid);
    const prefix = subst(entry.query.prefix, uid);
    const makeQuery = () =>
      db
        .collection(collection)
        .where(FieldPath.documentId(), ">=", prefix)
        .where(FieldPath.documentId(), "<", prefix + "\uf8ff");

    const result = await deleteQueryToEmpty(makeQuery, state, new Set());
    return { done: result.done };
  }

  async function handleLikes(entry, state, uid) {
    if (state.maxReads - state.reads < LIKE_READS_PER_DOC) {
      return { done: false };
    }
    const m = Math.max(
      1,
      Math.min(
        Math.floor(Math.min(state.maxReads, state.maxWrites) / 2),
        Math.floor((state.maxReads - state.reads) / LIKE_READS_PER_DOC)
      )
    );

    if (overBudget(state)) return { done: false };

    // 查詢條件取位置表單一出處（main.likes：collectionGroup likes、uid == 本人）
    const makeQuery = () => buildQueryFromSpec(entry.query, uid);

    const snapshot = await makeQuery().select().limit(m).get();
    const docs =
      snapshot && Array.isArray(snapshot.docs) ? snapshot.docs : [];
    addQueryRead(state, docs);

    for (const doc of docs) {
      const likeRef = doc.ref;
      const parentRef =
        likeRef.parent && likeRef.parent.parent ? likeRef.parent.parent : null;

      let writesThis = 0;
      let txReads = 0;

      // 交易讀數只計最後一次嘗試；重試不重複累加（讀數上限後半）
      await db.runTransaction(async (tx) => {
        txReads = 0;
        const likeSnap = await tx.get(likeRef);
        const parentSnap = parentRef ? await tx.get(parentRef) : null;

        txReads += parentRef ? 2 : 1;

        if (!likeSnap || likeSnap.exists !== true) {
          writesThis = 0;
          return;
        }

        tx.delete(likeRef);
        writesThis = 1;

        if (parentSnap && parentSnap.exists === true) {
          const data = parentSnap.data() || {};
          const oldCount = data.likeCount;
          const likeCount =
            Number.isSafeInteger(oldCount) && oldCount >= 0
              ? Math.max(0, oldCount - 1)
              : 0;

          // W7-5 Q4(a)（顧問 §3.1792）：按讚者摘要 recentLikers 的本人元素與扣讚數、刪按讚同一交易；
          // 按讚文件已不存在時整筆不寫（上方提早 return），重跑不重複扣。
          const oldLikers = data.recentLikers;
          const recentLikers = Array.isArray(oldLikers)
            ? oldLikers.filter((item) => !(item && item.uid === uid))
            : oldLikers;
          const update = { likeCount };
          if (Array.isArray(oldLikers)) update.recentLikers = recentLikers;
          tx.update(parentRef, update);
          writesThis = 2;
        }
      });

      state.reads += txReads;
      state.writes += writesThis;
    }

    if (docs.length < m) {
      if (overBudget(state)) return { done: false };
      const confirmSnapshot = await makeQuery().select().limit(1).get();
      const confirmDocs =
        confirmSnapshot && Array.isArray(confirmSnapshot.docs)
          ? confirmSnapshot.docs
          : [];
      addQueryRead(state, confirmDocs);
      if (confirmDocs.length === 0) return { done: true };
      return { done: false };
    }

    return { done: false };
  }

  async function handlePmThreadMessages(state, uid, scanCursor) {
    const parsed = getPmThreadCursor(scanCursor);
    let after = parsed.after;
    let thread = parsed.thread;

    function makeCursor() {
      const obj = {};
      if (after !== null) obj.after = after;
      if (thread !== null) obj.thread = thread;
      return Object.keys(obj).length > 0 ? obj : undefined;
    }

    const collectionPath = `users/${uid}/pmThreads`;

    // 1. 剩餘讀數不足或超預算：游標原樣回傳
    if (
      state.maxReads - state.reads < PM_THREAD_MIN_READS ||
      overBudget(state)
    ) {
      return { done: false, scanCursor: makeCursor() };
    }

    // 2. 游標帶 thread：先對該 thread 刪到確認清空
    if (thread !== null) {
      const messagesPath = `users/${uid}/pmThreads/${thread}/messages`;
      const result = await deleteCollectionPath(messagesPath, state);
      if (!result.done) {
        return { done: false, scanCursor: makeCursor() };
      }
      after = thread;
      thread = null;
    }

    // 3. 清單分頁 + 逐 thread 刪訊息
    while (true) {
      if (
        state.maxReads - state.reads < PM_THREAD_MIN_READS ||
        overBudget(state)
      ) {
        return { done: false, scanCursor: makeCursor() };
      }

      const remainingReads = state.maxReads - state.reads;
      const pageSize = Math.max(
        1,
        Math.min(
          PM_THREAD_LIST_PAGE_MAX,
          Math.floor(remainingReads / 3)
        )
      );

      let query = db
        .collection(collectionPath)
        .orderBy(FieldPath.documentId());
      if (after !== null) query = query.startAfter(after);

      const snapshot = await query.select().limit(pageSize).get();
      const docs =
        snapshot && Array.isArray(snapshot.docs) ? snapshot.docs : [];
      addQueryRead(state, docs);

      for (const doc of docs) {
        if (overBudget(state)) {
          return { done: false, scanCursor: makeCursor() };
        }

        const threadId = doc.ref.id;
        const messagesPath = `users/${uid}/pmThreads/${threadId}/messages`;
        const result = await deleteCollectionPath(messagesPath, state);
        if (!result.done) {
          thread = threadId;
          return { done: false, scanCursor: makeCursor() };
        }

        after = threadId;
      }

      if (docs.length < pageSize) {
        return { done: true };
      }
    }
  }

  async function deleteCollectionPath(path, state) {
    return deleteQueryToEmpty(() => db.collection(path), state, new Set());
  }

  async function deleteMemberDocIfExists(groupId, state, uid) {
    if (overBudget(state)) return { budget: true, confirmed: false };

    const ref = db.doc(`pmGroups/${groupId}/members/${uid}`);
    const snapshot = await ref.get();
    state.reads += 1;

    if (snapshot && snapshot.exists === true) {
      await deleteRefs([ref], state);
    }

    return { budget: false, confirmed: true };
  }

  async function handlePmGroupsMemberDocs(state, uid, scanCursor) {
    const parsed = getPmGroupsCursor(scanCursor);
    let source = parsed.source;
    let after = parsed.after;

    const seenGroups = new Set();

    function makeCursor() {
      const obj = { source };
      if (after !== null) obj.after = after;
      return obj;
    }

    if (
      state.maxReads - state.reads < PM_GROUP_MIN_READS ||
      overBudget(state)
    ) {
      return { done: false, scanCursor: makeCursor() };
    }

    while (true) {
      if (
        state.maxReads - state.reads < PM_GROUP_MIN_READS ||
        overBudget(state)
      ) {
        return { done: false, scanCursor: makeCursor() };
      }

      const remainingReads = state.maxReads - state.reads;
      const pageSize = Math.max(
        1,
        Math.min(
          PM_GROUP_LIST_PAGE_MAX,
          Math.floor(remainingReads / 2)
        )
      );

      let query;
      if (source === "member_uids") {
        query = db
          .collection("pmGroups")
          .where("memberUids", "array-contains", uid)
          .orderBy(FieldPath.documentId());
      } else {
        query = db
          .collection(`users/${uid}/pmGroupThreads`)
          .orderBy(FieldPath.documentId());
      }
      if (after !== null) query = query.startAfter(after);

      const snapshot = await query.select().limit(pageSize).get();
      const docs =
        snapshot && Array.isArray(snapshot.docs) ? snapshot.docs : [];
      addQueryRead(state, docs);

      for (const doc of docs) {
        if (overBudget(state)) {
          return { done: false, scanCursor: makeCursor() };
        }

        const groupId = doc.ref.id;
        if (!seenGroups.has(groupId)) {
          seenGroups.add(groupId);
          const result = await deleteMemberDocIfExists(groupId, state, uid);
          if (result.budget) {
            return { done: false, scanCursor: makeCursor() };
          }
        }

        after = groupId;
      }

      if (docs.length < pageSize) {
        if (source === "member_uids") {
          source = "group_threads";
          after = null;
          continue;
        }
        return { done: true };
      }
    }
  }

  async function handleFriendRequestsIncoming(state, uid, scanCursor) {
    const after = getCursorAfter(scanCursor);

    if (overBudget(state)) {
      return { done: false, scanCursor: cursorObject(after) };
    }

    const socialRef = db.doc(`socialGraph/${uid}`);
    const socialSnap = await socialRef.get();
    state.reads += 1;

    if (!socialSnap || socialSnap.exists !== true) {
      return { done: true };
    }

    const data = socialSnap.data() || {};
    const peerSet = new Set();

    for (const mapName of ["entries", "pendingIn", "pendingOut"]) {
      const map = data[mapName];
      if (!map || typeof map !== "object" || Array.isArray(map)) continue;

      for (const key of Object.keys(map)) {
        if (
          typeof key === "string" &&
          key.length >= 1 &&
          key.length <= 128 &&
          !key.includes("/") &&
          !key.includes("__")
        ) {
          peerSet.add(key);
        }
      }
    }

    const peers = Array.from(peerSet)
      .sort()
      .filter((peer) => after === null || peer > after);

    let lastProcessed = after;

    for (const peer of peers) {
      if (overBudget(state)) {
        return { done: false, scanCursor: cursorObject(lastProcessed) };
      }

      const ref = db.doc(`friendRequests/${peer}__${uid}`);
      const snapshot = await ref.get();
      state.reads += 1;

      if (snapshot && snapshot.exists === true) {
        await deleteRefs([ref], state);
      }

      lastProcessed = peer;
    }

    return { done: true };
  }

  async function handle(ctx) {
    const uid = ctx && ctx.uid;

    try {
      if (!ctx || !canHandleDelete(ctx.entry)) {
        throw makeError("not_implemented");
      }
      if (!isValidUid(uid)) {
        throw makeError("invalid_uid");
      }

      const entry = ctx.entry;
      const state = makeState(ctx);

      if (overBudget(state)) {
        const result = { done: false, reads: 0, writes: 0 };
        if (
          isCursorLocation(entry.id) &&
          ctx.scanCursor &&
          typeof ctx.scanCursor === "object" &&
          !Array.isArray(ctx.scanCursor)
        ) {
          result.scanCursor = { ...ctx.scanCursor };
        }
        return result;
      }

      let outcome;

      if (entry.id === "main.likes") {
        outcome = await handleLikes(entry, state, uid);
      } else if (entry.id === "main.users.pm-thread-messages") {
        outcome = await handlePmThreadMessages(
          state,
          uid,
          ctx.scanCursor
        );
      } else if (entry.id === "main.pm-groups.member-docs") {
        outcome = await handlePmGroupsMemberDocs(
          state,
          uid,
          ctx.scanCursor
        );
      } else if (entry.id === "main.friend-requests.incoming") {
        outcome = await handleFriendRequestsIncoming(
          state,
          uid,
          ctx.scanCursor
        );
      } else {
        const kind = entry.query && entry.query.kind;

        if (kind === "doc") {
          const path = subst(entry.query.path, uid);
          const result = await ensureDocAbsent(path, state);
          outcome = { done: result.done };
        } else if (kind === "collection") {
          const path = subst(entry.query.path, uid);
          const result = await deleteCollectionPath(path, state);

          if (!result.done) {
            outcome = { done: false };
          } else {
            const parentCollection = PARENT_DOC_CHECK[entry.id];
            if (parentCollection) {
              const parentResult = await ensureDocAbsent(
                `${parentCollection}/${uid}`,
                state
              );
              outcome = { done: parentResult.done };
            } else {
              outcome = { done: true };
            }
          }
        } else if (kind === "query") {
          const result = await deleteQueryToEmpty(
            () => buildQueryFromSpec(entry.query, uid),
            state,
            new Set()
          );
          outcome = { done: result.done };
        } else if (kind === "query_sum") {
          outcome = await handleQuerySum(entry, state, uid);
        } else if (kind === "doc_id_prefix") {
          outcome = await handleDocIdPrefix(entry, state, uid);
        } else {
          throw makeError("not_implemented");
        }
      }

      const result = {
        done: outcome.done === true,
        reads: state.reads,
        writes: state.writes,
      };

      if (outcome.scanCursor !== undefined) {
        result.scanCursor = outcome.scanCursor;
      }

      return result;
    } catch (error) {
      throw sanitizeError(error, uid);
    }
  }

  return handle;
}

module.exports = {
  DELETE_ACTIONS,
  W7_6_SCAN_LOCATIONS,
  PARENT_DOC_CHECK,
  LIKE_READS_PER_DOC,
  PM_THREAD_LIST_PAGE_MAX,
  PM_THREAD_MIN_READS,
  PM_GROUP_LIST_PAGE_MAX,
  PM_GROUP_MIN_READS,
  canHandleDelete,
  createDeleteLocationHandler,
};
