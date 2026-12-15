"use strict";

/**
 * 刪除帳號執行器：只能全掃位置的處理函式（W7-6）。
 * W7-6b 補完 4 個位置與讀數上限。
 * §3.1802 第 4 項新增 applications、coursePlans 代點名兩個全掃位置（不建 collectionGroup 索引）。
 * §3.1802 第 6 項 entry-members 未結束移除、已結束匿名化（判定用 classifyEventTiming 賽事分支）。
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
const {
  DELETED_USER_DISPLAY_NAME,
  classifyEventTiming,
  EVENT_TIMING,
} = require("./account-deletion-deidentify");
const {
  recordAnonIndex,
  transformTournamentApplication,
  transformCoursePlanAgents,
} = require("./account-deletion-ref-handlers");

const SCAN_PAGE_SIZE = 300;
const SCAN_PAGE_RESERVE_MS = 15 * 1000;
const SCAN_READS_PER_DOC = Object.freeze({
  transform: 2,
  delete_doc_if_contains_uid: 2,
  delete_child_uid_doc: 3,
  move_child_uid_doc_to_anon: 4,
  manual_if_contains: 1,
});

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
  "main.tournaments.applications": {
    mode: "group",
    collection: "applications",
    path: ["tournaments", "*", "applications", "*"],
    op: "transform",
    transform: "tournamentApplication",
  },
  "main.teams.course-plans.agents": {
    mode: "group",
    collection: "coursePlans",
    path: ["teams", "*", "coursePlans", "*"],
    op: "transform",
    transform: "coursePlanAgents",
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
    mode: "group",
    collection: "messages",
    paths: [
      ["users", "!uid", "pmThreads", "*", "messages", "*"],
      ["pmGroups", "*", "messages", "*"],
    ],
    op: "transform",
    transform: "messageReactions",
  },
  "main.tournaments.entry-members": {
    mode: "group_parents",
    collection: "entries",
    path: ["tournaments", "*", "entries", "*"],
    child: "members",
    op: "move_child_uid_doc_to_anon",
  },
  "main.ops-participant-days": {
    mode: "collection",
    collection: "opsParticipantDays",
    op: "transform",
    transform: "opsParticipantDay",
  },
  "main.ops-daily-stats": {
    mode: "collection",
    collection: "opsDailyStats",
    op: "transform",
    transform: "opsDailyBrief",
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

function transformMessageReactions(data, env) {
  if (!isPlainObject(data) || !isPlainObject(data.reactions)) {
    return { skip: true };
  }
  const uid = env.uid;
  if (!Object.prototype.hasOwnProperty.call(data.reactions, uid)) {
    return { skip: true };
  }
  const nextReactions = {};
  for (const key of Object.keys(data.reactions)) {
    if (key === uid) continue;
    nextReactions[key] = data.reactions[key];
  }
  return { patch: { reactions: nextReactions } };
}

function transformOpsParticipantDay(data, env) {
  if (!isPlainObject(data) || !Array.isArray(data.events)) {
    return { skip: true };
  }
  const uid = env.uid;
  let changed = false;
  let anonValue = null;
  const nextEvents = data.events.map((item) => {
    if (!isPlainObject(item) || !Array.isArray(item.checkedInUids)) return item;
    let itemChanged = false;
    const nextUids = item.checkedInUids.map((candidate) => {
      if (candidate === uid) {
        if (anonValue === null) anonValue = env.anonRecord();
        itemChanged = true;
        return anonValue;
      }
      return candidate;
    });
    if (!itemChanged) return item;
    changed = true;
    return { ...item, checkedInUids: nextUids };
  });
  if (!changed) return { skip: true };
  return { patch: { events: nextEvents } };
}

function transformOpsDailyBrief(data, env) {
  if (!isPlainObject(data) || !Array.isArray(data.eventsBrief)) {
    return { skip: true };
  }
  const uid = env.uid;
  let changed = false;
  let anonValue = null;
  const nextBrief = data.eventsBrief.map((item) => {
    if (!isPlainObject(item) || item.creatorUid !== uid) return item;
    if (anonValue === null) anonValue = env.anonRecord();
    const nextItem = { ...item, creatorUid: anonValue };
    if (Object.prototype.hasOwnProperty.call(item, "creator")) {
      nextItem.creator = env.P;
    }
    changed = true;
    return nextItem;
  });
  if (!changed) return { skip: true };
  return { patch: { eventsBrief: nextBrief } };
}

const SCAN_TRANSFORMS = Object.freeze({
  blockedLog: transformBlockedLog,
  feedReactions: transformFeedReactions,
  feedComments: transformFeedComments,
  entriesRoster: transformEntriesRoster,
  socialGraphPeer: transformSocialGraphPeer,
  peerAvatars: transformPeerAvatars,
  messageReactions: transformMessageReactions,
  opsParticipantDay: transformOpsParticipantDay,
  opsDailyBrief: transformOpsDailyBrief,
  tournamentApplication: transformTournamentApplication,
  coursePlanAgents: transformCoursePlanAgents,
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

function pathMatchesDef(fullPath, def, uid) {
  if (Array.isArray(def.paths) && def.paths.length > 0) {
    return def.paths.some((pattern) => matchesPath(fullPath, pattern, uid));
  }
  if (def.path) {
    return matchesPath(fullPath, def.path, uid);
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
        (def.op === "transform" || def.op === "move_child_uid_doc_to_anon") &&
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
        if (def.mode === "group" || def.mode === "group_parents") {
          return doc.ref.path;
        }
        return doc.id;
      }

      while (true) {
        const factor = SCAN_READS_PER_DOC[def.op];
        if (
          now() + SCAN_PAGE_RESERVE_MS >= deadlineMs ||
          maxReads - reads < factor ||
          writes >= maxWrites
        ) {
          return partialResult(after);
        }

        const pageSize = Math.max(
          1,
          Math.min(SCAN_PAGE_SIZE, Math.floor((maxReads - reads) / factor))
        );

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
        } else if (def.mode === "group_parents") {
          query = db
            .collectionGroup(def.collection)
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
            if (!pathMatchesDef(doc.ref.path, def, uid)) {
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

            const docPath = doc.ref.path;
            const dryEnv = {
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
            const dryRun = transform(data, dryEnv);
            if (
              !dryRun ||
              dryRun.skip === true ||
              !dryRun.patch ||
              typeof dryRun.patch !== "object" ||
              Object.keys(dryRun.patch).length === 0
            ) {
              lastProcessed = cursorForDoc(doc);
              continue;
            }

            if (writes >= maxWrites) {
              return partialResult(lastProcessed);
            }

            let didWrite = false;

            let txReads = 0;
            await db.runTransaction(async (tx) => {
              txReads = 0;
              didWrite = false;
              const freshSnap = await tx.get(doc.ref);
              txReads += 1;
              if (!freshSnap || freshSnap.exists !== true) return;

              const freshData = freshSnap.data() || {};
              const txEnv = {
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

              const result = transform(freshData, txEnv);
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

            reads += txReads;
            if (didWrite) writes += 1;
            lastProcessed = cursorForDoc(doc);
          }
        } else if (def.op === "move_child_uid_doc_to_anon") {
          const matchedParents = [];
          const childRefs = [];
          for (const parentDoc of docs) {
            if (!pathMatchesDef(parentDoc.ref.path, def, uid)) continue;
            matchedParents.push(parentDoc);
            childRefs.push(
              db.doc(`${parentDoc.ref.path}/${def.child}/${uid}`)
            );
          }

          let childSnaps = [];
          if (childRefs.length > 0) {
            childSnaps = await db.getAll(...childRefs);
            reads += childRefs.length;
          }

          const childSnapByParent = new Map();
          for (let i = 0; i < matchedParents.length; i += 1) {
            childSnapByParent.set(matchedParents[i].ref.path, childSnaps[i]);
          }

          for (const parentDoc of docs) {
            const childSnap = childSnapByParent.get(parentDoc.ref.path);
            if (childSnap && childSnap.exists === true) {
              if (writes + 2 > maxWrites) {
                return partialResult(lastProcessed);
              }

              const oldChildPath = childSnap.ref.path;
              // 未結束／已結束以交易內重讀的上層賽事判定（每份最壞讀數：頁 1＋隊員 1＋交易內隊員與賽事 2）。
              const tournamentRef = parentDoc.ref.parent.parent;
              let txWrites = 0;
              let txReads = 0;
              await db.runTransaction(async (tx) => {
                txReads = 0;
                txWrites = 0;
                const freshChild = await tx.get(childSnap.ref);
                txReads += 1;
                let freshTourn = null;
                if (tournamentRef) {
                  freshTourn = await tx.get(tournamentRef);
                  txReads += 1;
                }
                if (!freshChild || freshChild.exists !== true) return;

                const freshTournData =
                  freshTourn && freshTourn.exists === true
                    ? freshTourn.data() || {}
                    : {};
                const timing = classifyEventTiming(freshTournData, now(), {
                  kind: "tournament",
                });

                if (timing.phase === EVENT_TIMING.ENDED) {
                  const oldData = freshChild.data() || {};
                  const anon = deriveAnonymousId({
                    seed: ctx.seed,
                    locationId,
                    index: recordAnonIndex(ctx.seed, oldChildPath, hashFn),
                    hashFn,
                  });

                  const newContent = { ...oldData };
                  delete newContent.note;
                  newContent.uid = anon;
                  if (Object.prototype.hasOwnProperty.call(oldData, "name")) {
                    newContent.name = DELETED_USER_DISPLAY_NAME;
                  }

                  const newRef = db.doc(
                    `${parentDoc.ref.path}/${def.child}/${anon}`
                  );
                  tx.set(newRef, newContent);
                  tx.delete(childSnap.ref);
                  txWrites = 2;
                } else {
                  tx.delete(childSnap.ref);
                  txWrites = 1;
                }
              });

              reads += txReads;
              if (txWrites > 0) writes += txWrites;
            }

            lastProcessed = parentDoc.ref.path;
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
  SCAN_READS_PER_DOC,
  FULL_SCAN_LOCATIONS,
  NOT_FULL_SCAN_LOCATIONS,
  SCAN_TRANSFORMS,
  canHandleScan,
  containsUidDeep,
  createScanLocationHandler,
};
