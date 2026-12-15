"use strict";

/**
 * 刪除帳號執行器：只能全掃位置的處理函式（W7-6）。
 *
 * 本檔不 require 任何 firebase 套件；db、FieldPath、FieldValue、now、hashFn 全部由 deps 注入。
 * 契約：
 * - done: true 只能在掃到底時回傳。
 * - 沒做完回 done: false 並帶 scanCursor。
 * - 同一位置重跑必須冪等。
 * - 丟出的錯誤只帶 code，訊息與 code 不得含 uid、文件路徑或文件 id。
 * - 本檔不寫 log。
 */

const { deriveAnonymousId } = require("./account-deletion-plan");
const { DELETED_USER_DISPLAY_NAME } = require("./account-deletion-deidentify");
const { recordAnonIndex } = require("./account-deletion-ref-handlers");

const SCAN_PAGE_SIZE = 300;
const SCAN_PAGE_RESERVE_MS = 15 * 1000;

function deepFreeze(value) {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const key of Object.keys(value)) {
      const child = value[key];
      if (child && typeof child === "object" && !Object.isFrozen(child)) {
        deepFreeze(child);
      }
    }
  }
  return value;
}

const FULL_SCAN_LOCATIONS = deepFreeze({
  "main.teams.roster-snapshots": {
    mode: "group",
    collection: "rosterSnapshots",
    op: "delete_doc_if_contains_uid",
  },
  "main.shot-game-rankings": {
    mode: "parents",
    collection: "shotGameRankings",
    child: "entries",
    op: "delete_child_uid_doc",
  },
  "main.kick-game-rankings": {
    mode: "parents",
    collection: "kickGameRankings",
    child: "entries",
    op: "delete_child_uid_doc",
  },
  "main.events.blocked-log": {
    mode: "collection",
    collection: "events",
    op: "transform",
    transform: "blockedLog",
  },
  "main.events.blocked-log-by": {
    op: "covered",
    coveredBy: "main.events.blocked-log",
  },
  "main.teams.feed-reactions": {
    mode: "group",
    collection: "feed",
    path: ["teams", "*", "feed", "*"],
    op: "transform",
    transform: "feedReactions",
  },
  "main.teams.feed-comments": {
    mode: "group",
    collection: "feed",
    path: ["teams", "*", "feed", "*"],
    op: "transform",
    transform: "feedComments",
  },
  "main.tournaments.entries-roster": {
    mode: "group",
    collection: "entries",
    path: ["tournaments", "*", "entries", "*"],
    op: "transform",
    transform: "entriesRoster",
  },
  "main.social-graph.peers": {
    mode: "collection",
    collection: "socialGraph",
    op: "transform",
    transform: "socialGraphPeer",
    skipOwnDoc: true,
  },
  "main.social-graph.peer-avatars": {
    mode: "group",
    collection: "meta",
    path: ["socialGraph", "!uid", "meta", "avatars"],
    op: "transform",
    transform: "peerAvatars",
  },
  "main.teams.feed-field": {
    mode: "collection",
    collection: "teams",
    op: "manual_if_contains",
    field: "feed",
  },
  "main.share-items": {
    op: "noop",
  },
  "main.messages.reactions": {
    op: "pending",
  },
  "main.tournaments.entry-members": {
    op: "pending",
  },
  "main.ops-participant-days": {
    op: "pending",
  },
  "main.ops-daily-stats": {
    op: "pending",
  },
});

const NOT_FULL_SCAN_LOCATIONS = Object.freeze([
  "main.users.pm-thread-messages",
  "main.friend-requests.incoming",
  "main.ops-summary",
  "main.club-comp-members",
]);

const DELETE_SENTINEL = Symbol("scan-delete-field");

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function transformBlockedLog(data, env) {
  if (!isPlainObject(data) || !Array.isArray(data.blockedUidsLog)) {
    return { skip: true };
  }

  const uid = env.uid;
  let changed = false;
  let anonValue = null;
  const nextList = [];

  for (const item of data.blockedUidsLog) {
    if (isPlainObject(item) && item.uid === uid) {
      changed = true;
      continue;
    }

    let nextItem = item;
    if (isPlainObject(item) && item.by === uid) {
      if (anonValue === null) anonValue = env.anonRecord();
      nextItem = { ...item, by: anonValue };
      changed = true;
    }
    nextList.push(nextItem);
  }

  if (!changed) return { skip: true };
  return { patch: { blockedUidsLog: nextList } };
}

function transformFeedReactions(data, env) {
  if (!isPlainObject(data) || !isPlainObject(data.reactions)) {
    return { skip: true };
  }

  const uid = env.uid;
  let changed = false;
  const nextReactions = {};

  for (const key of Object.keys(data.reactions)) {
    const value = data.reactions[key];
    if (Array.isArray(value)) {
      const filtered = value.filter((item) => item !== uid);
      if (filtered.length !== value.length) {
        changed = true;
        nextReactions[key] = filtered;
      } else {
        nextReactions[key] = value;
      }
    } else {
      nextReactions[key] = value;
    }
  }

  if (!changed) return { skip: true };
  return { patch: { reactions: nextReactions } };
}

function transformFeedComments(data, env) {
  if (!isPlainObject(data) || !Array.isArray(data.comments)) {
    return { skip: true };
  }

  const uid = env.uid;
  let changed = false;
  let anonValue = null;

  const nextComments = data.comments.map((item) => {
    if (!isPlainObject(item) || item.uid !== uid) return item;

    if (anonValue === null) anonValue = env.anonRecord();
    const nextItem = { ...item, uid: anonValue };
    if (Object.prototype.hasOwnProperty.call(item, "name")) {
      nextItem.name = env.P;
    }
    changed = true;
    return nextItem;
  });

  if (!changed) return { skip: true };
  return { patch: { comments: nextComments } };
}

function transformEntriesRoster(data, env) {
  if (!isPlainObject(data) || !Array.isArray(data.memberRoster)) {
    return { skip: true };
  }

  const uid = env.uid;
  const nextRoster = data.memberRoster.filter(
    (item) => !(isPlainObject(item) && item.uid === uid)
  );

  if (nextRoster.length === data.memberRoster.length) {
    return { skip: true };
  }
  return { patch: { memberRoster: nextRoster } };
}

function transformSocialGraphPeer(data, env) {
  if (!isPlainObject(data)) return { skip: true };

  const uid = env.uid;
  const fields = ["entries", "pendingIn", "pendingOut", "reqDay", "fNoteDay"];
  const patch = {};
  let entriesChanged = false;

  for (const field of fields) {
    const value = data[field];
    if (
      isPlainObject(value) &&
      Object.prototype.hasOwnProperty.call(value, uid)
    ) {
      const nextValue = {};
      for (const key of Object.keys(value)) {
        if (key !== uid) nextValue[key] = value[key];
      }
      patch[field] = nextValue;
      if (field === "entries") entriesChanged = true;
    }
  }

  if (Object.keys(patch).length === 0) return { skip: true };

  if (entriesChanged) {
    const entries = patch.entries;
    let following = 0;
    let friends = 0;
    for (const key of Object.keys(entries)) {
      const item = entries[key];
      if (!isPlainObject(item)) continue;
      if (item.f === true) following += 1;
      if (item.fr === true) friends += 1;
    }
    patch.counts = { following, friends };
  }

  return { patch };
}

function transformPeerAvatars(data, env) {
  if (!isPlainObject(data)) return { skip: true };
  if (!Object.prototype.hasOwnProperty.call(data, env.uid)) {
    return { skip: true };
  }
  return { patch: { [env.uid]: env.DELETE } };
}

const SCAN_TRANSFORMS = Object.freeze({
  blockedLog: transformBlockedLog,
  feedReactions: transformFeedReactions,
  feedComments: transformFeedComments,
  entriesRoster: transformEntriesRoster,
  socialGraphPeer: transformSocialGraphPeer,
  peerAvatars: transformPeerAvatars,
});

function canHandleScan(entry) {
  if (!entry || typeof entry !== "object" || entry.db !== "main") return false;
  if (typeof entry.id !== "string") return false;
  if (!Object.prototype.hasOwnProperty.call(FULL_SCAN_LOCATIONS, entry.id)) {
    return false;
  }
  return FULL_SCAN_LOCATIONS[entry.id].op !== "pending";
}

function containsUidDeep(value, uid) {
  function visit(current, depth) {
    if (depth > 20) return false;
    if (typeof current === "string") return current === uid;
    if (current === null || typeof current !== "object") return false;

    if (Array.isArray(current)) {
      for (const item of current) {
        if (visit(item, depth + 1)) return true;
      }
      return false;
    }

    for (const key of Object.keys(current)) {
      if (key === uid) return true;
      if (visit(current[key], depth + 1)) return true;
    }
    return false;
  }

  return visit(value, 0);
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

function makeScanError(code) {
  const error = new Error("scan handler failed");
  error.code = code;
  return error;
}

function sanitizeError(error, uid) {
  let code = "internal";
  if (
    error &&
    (typeof error.code === "string" || typeof error.code === "number")
  ) {
    code = error.code;
  }
  if (typeof code === "string" && typeof uid === "string" && uid && code.includes(uid)) {
    code = "internal";
  }
  const sanitized = new Error("scan handler failed");
  sanitized.code = code;
  return sanitized;
}

function parseAfter(scanCursor) {
  if (
    scanCursor &&
    typeof scanCursor === "object" &&
    !Array.isArray(scanCursor) &&
    scanCursor.v === 1 &&
    typeof scanCursor.after === "string" &&
    scanCursor.after.length > 0
  ) {
    return scanCursor.after;
  }
  return null;
}

function makeCursor(after) {
  if (after === null || after === undefined) return null;
  return { v: 1, after };
}

function matchesPath(fullPath, pattern, uid) {
  if (!Array.isArray(pattern)) return true;
  const segments = String(fullPath).split("/").filter((segment) => segment.length > 0);
  if (segments.length !== pattern.length) return false;

  for (let i = 0; i < pattern.length; i += 1) {
    const expected = pattern[i];
    const actual = segments[i];
    if (expected === "*") continue;
    if (expected === "!uid") {
      if (actual === uid) return false;
      continue;
    }
    if (actual !== expected) return false;
  }
  return true;
}

function createScanLocationHandler(deps) {
  if (!deps || typeof deps !== "object") {
    throw new TypeError("createScanLocationHandler: missing deps");
  }
  for (const key of ["db", "FieldPath", "FieldValue", "now", "hashFn"]) {
    if (deps[key] === undefined || deps[key] === null) {
      throw new TypeError(`createScanLocationHandler: missing ${key}`);
    }
  }

  const db = deps.db;
  const FieldPath = deps.FieldPath;
  const FieldValue = deps.FieldValue;
  const now = deps.now;
  const hashFn = deps.hashFn;

  return async function handle(ctxArg) {
    const ctx = ctxArg && typeof ctxArg === "object" ? ctxArg : {};
    const uidForSanitize = typeof ctx.uid === "string" ? ctx.uid : null;

    try {
      const uid = ctx.uid;
      if (!isValidUid(uid)) {
        throw makeScanError("invalid_uid");
      }

      const locationId = ctx.locationId;
      if (
        typeof locationId !== "string" ||
        !Object.prototype.hasOwnProperty.call(FULL_SCAN_LOCATIONS, locationId)
      ) {
        throw makeScanError("not_full_scan_location");
      }

      const def = FULL_SCAN_LOCATIONS[locationId];

      if (def.op === "pending") {
        throw makeScanError("not_implemented");
      }
      if (def.op === "covered" || def.op === "noop") {
        return { done: true, reads: 0, writes: 0 };
      }

      if (
        def.op === "transform" &&
        (typeof ctx.seed !== "string" || ctx.seed.length < 32)
      ) {
        throw makeScanError("seed_missing");
      }

      const limits = ctx.limits && typeof ctx.limits === "object" ? ctx.limits : {};
      const maxReads =
        typeof limits.maxReads === "number"
          ? limits.maxReads
          : SCAN_PAGE_SIZE;
      const maxWrites =
        typeof limits.maxWrites === "number"
          ? limits.maxWrites
          : 400;
      const pageSize = Math.max(1, Math.min(SCAN_PAGE_SIZE, maxReads));
      const deadlineMs =
        typeof ctx.deadlineMs === "number" ? ctx.deadlineMs : Infinity;

      let after = parseAfter(ctx.scanCursor);
      let reads = 0;
      let writes = 0;

      function partialResult(cursorAfter) {
        return {
          done: false,
          reads,
          writes,
          scanCursor: makeCursor(cursorAfter),
        };
      }

      function cursorForDoc(doc) {
        if (def.mode === "group") return doc.ref.path;
        return doc.id;
      }

      while (true) {
        if (
          now() + SCAN_PAGE_RESERVE_MS >= deadlineMs ||
          reads + pageSize > maxReads ||
          writes >= maxWrites
        ) {
          return partialResult(after);
        }

        let query;
        if (def.mode === "group") {
          query = db
            .collectionGroup(def.collection)
            .orderBy(FieldPath.documentId());
          if (after !== null) query = query.startAfter(after);
          query = query.limit(pageSize);
        } else if (def.mode === "collection") {
          query = db
            .collection(def.collection)
            .orderBy(FieldPath.documentId());
          if (after !== null) query = query.startAfter(after);
          query = query.limit(pageSize);
        } else if (def.mode === "parents") {
          query = db
            .collection(def.collection)
            .orderBy(FieldPath.documentId())
            .select();
          if (after !== null) query = query.startAfter(after);
          query = query.limit(pageSize);
        } else {
          throw makeScanError("internal");
        }

        const snap = await query.get();
        const docs = snap && Array.isArray(snap.docs) ? snap.docs : [];
        reads += Math.max(1, docs.length);

        if (docs.length === 0) {
          return { done: true, reads, writes };
        }

        let lastProcessed = after;

        if (def.op === "delete_doc_if_contains_uid") {
          for (const doc of docs) {
            const data = doc.data() || {};
            if (containsUidDeep(data, uid)) {
              if (writes >= maxWrites) {
                return partialResult(lastProcessed);
              }

              const batch = db.batch();
              batch.delete(doc.ref);
              await batch.commit();
              writes += 1;

              const confirmSnap = await doc.ref.get();
              reads += 1;
              if (confirmSnap && confirmSnap.exists === true) {
                throw makeScanError("delete_not_confirmed");
              }
            }
            lastProcessed = cursorForDoc(doc);
          }
        } else if (def.op === "delete_child_uid_doc") {
          const childRefs = docs.map((parentDoc) =>
            db.doc(`${parentDoc.ref.path}/${def.child}/${uid}`)
          );
          let childSnaps = [];
          if (childRefs.length > 0) {
            childSnaps = await db.getAll(...childRefs);
            reads += childRefs.length;
          }

          for (let i = 0; i < docs.length; i += 1) {
            const parentDoc = docs[i];
            const childSnap = childSnaps[i];

            if (childSnap && childSnap.exists === true) {
              if (writes >= maxWrites) {
                return partialResult(lastProcessed);
              }

              const batch = db.batch();
              batch.delete(childSnap.ref);
              await batch.commit();
              writes += 1;

              const confirmSnap = await childSnap.ref.get();
              reads += 1;
              if (confirmSnap && confirmSnap.exists === true) {
                throw makeScanError("delete_not_confirmed");
              }
            }

            lastProcessed = parentDoc.id;
          }
        } else if (def.op === "transform") {
          const transform = SCAN_TRANSFORMS[def.transform];
          if (typeof transform !== "function") {
            throw makeScanError("internal");
          }

          for (const doc of docs) {
            if (def.path && !matchesPath(doc.ref.path, def.path, uid)) {
              lastProcessed = cursorForDoc(doc);
              continue;
            }
            if (def.skipOwnDoc && doc.id === uid) {
              lastProcessed = cursorForDoc(doc);
              continue;
            }

            const data = doc.data() || {};
            if (!containsUidDeep(data, uid)) {
              lastProcessed = cursorForDoc(doc);
              continue;
            }

            if (writes >= maxWrites) {
              return partialResult(lastProcessed);
            }

            let didWrite = false;
            const docPath = doc.ref.path;

            await db.runTransaction(async (tx) => {
              const freshSnap = await tx.get(doc.ref);
              reads += 1;
              if (!freshSnap || freshSnap.exists !== true) return;

              const freshData = freshSnap.data() || {};
              const env = {
                uid,
                P: DELETED_USER_DISPLAY_NAME,
                DELETE: DELETE_SENTINEL,
                anonRecord: () =>
                  deriveAnonymousId({
                    seed: ctx.seed,
                    locationId,
                    index: recordAnonIndex(ctx.seed, docPath, hashFn),
                    hashFn,
                  }),
              };

              const result = transform(freshData, env);
              if (
                !result ||
                result.skip === true ||
                !result.patch ||
                typeof result.patch !== "object"
              ) {
                return;
              }

              const patchKeys = Object.keys(result.patch);
              if (patchKeys.length === 0) return;

              const update = {};
              for (const key of patchKeys) {
                const value = result.patch[key];
                update[key] =
                  value === DELETE_SENTINEL ? FieldValue.delete() : value;
              }

              tx.update(doc.ref, update);
              didWrite = true;
            });

            if (didWrite) writes += 1;
            lastProcessed = cursorForDoc(doc);
          }
        } else if (def.op === "manual_if_contains") {
          for (const doc of docs) {
            const data = doc.data() || {};
            if (containsUidDeep(data[def.field], uid)) {
              throw makeScanError("unverified_writer_rows");
            }
            lastProcessed = cursorForDoc(doc);
          }
        } else {
          throw makeScanError("internal");
        }

        after = lastProcessed;

        if (docs.length < pageSize) {
          return { done: true, reads, writes };
        }
      }
    } catch (error) {
      throw sanitizeError(error, uidForSanitize);
    }
  };
}

module.exports = {
  SCAN_PAGE_SIZE,
  SCAN_PAGE_RESERVE_MS,
  FULL_SCAN_LOCATIONS,
  NOT_FULL_SCAN_LOCATIONS,
  SCAN_TRANSFORMS,
  canHandleScan,
  containsUidDeep,
  createScanLocationHandler,
};
