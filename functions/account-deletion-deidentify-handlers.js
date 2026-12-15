"use strict";

const {
  DELETE_FIELD,
  DEIDENTIFY_STATUS,
  buildEventDeidentifyWrites,
  buildLegacyRecordDeidentifyWrite,
  LEGACY_RECORD_COLLECTIONS,
} = require("./account-deletion-deidentify");

const DEIDENTIFY_PAGE_SIZE = 20;
const DEIDENTIFY_EVENT_RECORD_LIMIT = 30;
const DEIDENTIFY_EVENT_READS_RESERVE = 1 + 4 * (DEIDENTIFY_EVENT_RECORD_LIMIT + 1);
const DEIDENTIFY_EVENT_WRITES_RESERVE = 1 + 4 * DEIDENTIFY_EVENT_RECORD_LIMIT;
const DEIDENTIFY_PAGE_RESERVE_MS = 15 * 1000;
const DEIDENTIFY_CONFIRM_READS = 2;
// 舊頂層集合單一文件（顧問 §3.1808 第 1 題 (b)）：交易內讀 1、寫 1
const DEIDENTIFY_LEGACY_READS_RESERVE = 1;
const DEIDENTIFY_LEGACY_WRITES_RESERVE = 1;

function deepFreeze(value) {
  if (!value || typeof value !== "object") return value;
  for (const key of Object.keys(value)) {
    deepFreeze(value[key]);
  }
  return Object.freeze(value);
}

const DEIDENTIFY_EVENT_LOCATIONS = deepFreeze({
  "main.activity-records": {
    specs: [
      {
        group: true,
        collection: "activityRecords",
        where: [["uid", "==", "{uid}"]],
      },
    ],
  },
  "main.attendance-records": {
    specs: [
      {
        group: true,
        collection: "attendanceRecords",
        where: [["uid", "==", "{uid}"]],
      },
    ],
  },
  "main.attendance-records.removed-by": {
    specs: [
      {
        group: true,
        collection: "attendanceRecords",
        where: [["removedByUid", "==", "{uid}"]],
      },
    ],
  },
  "main.events.host-closed": {
    specs: [
      {
        group: false,
        collection: "events",
        where: [
          ["creatorUid", "==", "{uid}"],
          // 顧問 §3.1807 第 1 題 (b)：步驟 ③ 略過的「已開始、狀態未收尾、沒有委託人」活動也要在這裡被撿到、等結束後處理（純函式回 WAIT），
          // 否則本位置會在活動收尾前判定完成而漏掉（取代原只查 ended／cancelled）
          ["status", "in", ["ended", "cancelled", "upcoming", "open", "full"]],
        ],
      },
    ],
  },
  "main.events.owner-captain": {
    specs: [
      {
        group: false,
        collection: "events",
        where: [["ownerUid", "==", "{uid}"]],
      },
      {
        group: false,
        collection: "events",
        where: [["captainUid", "==", "{uid}"]],
      },
    ],
  },
  "main.events.roster-snapshot-closed": {
    coveredBy: "main.registrations.closed",
  },
  "main.registrations.closed": {
    specs: [
      {
        group: true,
        collection: "registrations",
        where: [["userId", "==", "{uid}"]],
      },
    ],
  },
});

const DEIDENTIFY_WRITE_SUBCOLLECTIONS = Object.freeze([
  "registrations",
  "attendanceRecords",
  "activityRecords",
]);

// 寫入路徑邊界（顧問 §3.1806）：等於活動文件，或活動文件下 registrations／attendanceRecords／activityRecords 的單一文件
function isWritePathInEventScope(path, eventPath) {
  if (typeof path !== "string" || typeof eventPath !== "string" || eventPath === "") {
    return false;
  }
  if (path === eventPath) return true;
  const prefix = eventPath + "/";
  if (!path.startsWith(prefix)) return false;
  const rest = path.slice(prefix.length).split("/");
  return (
    rest.length === 2 &&
    DEIDENTIFY_WRITE_SUBCOLLECTIONS.includes(rest[0]) &&
    rest[1] !== ""
  );
}

// 舊頂層寫入路徑邊界（比照 §3.1806）：只准等於該份頂層文件，且集合限 registrations／attendanceRecords／activityRecords
function isWritePathInLegacyScope(path, docPath) {
  if (typeof path !== "string" || typeof docPath !== "string" || path !== docPath) {
    return false;
  }
  const segments = path.split("/");
  return (
    segments.length === 2 &&
    LEGACY_RECORD_COLLECTIONS.includes(segments[0]) &&
    segments[1] !== ""
  );
}

function makeError(code) {
  const error = new Error("deidentify handler failed");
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
  if (
    typeof code === "string" &&
    typeof uid === "string" &&
    uid.length > 0 &&
    code.includes(uid)
  ) {
    code = "internal";
  }
  const sanitized = new Error("deidentify handler failed");
  sanitized.code = code;
  return sanitized;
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

function canHandleDeidentifyEvent(entry) {
  if (!entry || entry.db !== "main") return false;
  if (typeof entry.id !== "string") return false;
  return Object.prototype.hasOwnProperty.call(DEIDENTIFY_EVENT_LOCATIONS, entry.id);
}

function normalizeCursor(raw, specCount) {
  const fallback = { v: 1, q: 0, after: null, waited: false };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fallback;
  if (raw.v !== 1) return fallback;
  if (!Number.isInteger(raw.q) || raw.q < 0) return fallback;
  if (raw.after !== null && typeof raw.after !== "string") return fallback;
  if (typeof raw.waited !== "boolean") return fallback;
  if (raw.q > specCount) return fallback;
  return { v: 1, q: raw.q, after: raw.after, waited: raw.waited };
}

function createDeidentifyEventHandler(deps) {
  const safeDeps = deps && typeof deps === "object" ? deps : {};
  for (const key of ["db", "FieldValue", "FieldPath", "now", "hashFn"]) {
    if (safeDeps[key] === undefined || safeDeps[key] === null) {
      throw new TypeError(`createDeidentifyEventHandler: missing ${key}`);
    }
  }
  const db = safeDeps.db;
  const FieldValue = safeDeps.FieldValue;
  const FieldPath = safeDeps.FieldPath;
  const now = safeDeps.now;
  const hashFn = safeDeps.hashFn;

  function buildQuery(spec, uid, after, limitN) {
    let query = spec.group
      ? db.collectionGroup(spec.collection)
      : db.collection(spec.collection);
    const whereItems = Array.isArray(spec.where) ? spec.where : [];
    for (const item of whereItems) {
      const field = item[0];
      const op = item[1];
      const rawValue = item[2];
      const value = rawValue === "{uid}" ? uid : rawValue;
      query = query.where(field, op, value);
    }
    query = query.orderBy(FieldPath.documentId());
    if (after !== null) query = query.startAfter(after);
    query = query.limit(limitN);
    return query;
  }

  async function processEvent(eventRef, uid, seed) {
    let txReads = 0;
    const result = await db.runTransaction(async (tx) => {
      txReads = 0;
      const eventSnap = await tx.get(eventRef);
      txReads += 1;
      if (!eventSnap || eventSnap.exists !== true) {
        return { outcome: "manual", code: "deidentify_event_missing", writeCount: 0 };
      }
      const eventData = eventSnap.data() || {};
      const limitPlusOne = DEIDENTIFY_EVENT_RECORD_LIMIT + 1;

      const readLimited = async (query) => {
        const snap = await tx.get(query.limit(limitPlusOne));
        const docs = snap && Array.isArray(snap.docs) ? snap.docs : [];
        txReads += Math.max(1, docs.length);
        return docs;
      };

      const regDocs = await readLimited(
        eventRef.collection("registrations").where("userId", "==", uid)
      );
      if (regDocs.length > DEIDENTIFY_EVENT_RECORD_LIMIT) {
        return { outcome: "manual", code: "deidentify_event_too_large", writeCount: 0 };
      }
      const attOwnDocs = await readLimited(
        eventRef.collection("attendanceRecords").where("uid", "==", uid)
      );
      if (attOwnDocs.length > DEIDENTIFY_EVENT_RECORD_LIMIT) {
        return { outcome: "manual", code: "deidentify_event_too_large", writeCount: 0 };
      }
      const attRemoverDocs = await readLimited(
        eventRef.collection("attendanceRecords").where("removedByUid", "==", uid)
      );
      if (attRemoverDocs.length > DEIDENTIFY_EVENT_RECORD_LIMIT) {
        return { outcome: "manual", code: "deidentify_event_too_large", writeCount: 0 };
      }
      const actDocs = await readLimited(
        eventRef.collection("activityRecords").where("uid", "==", uid)
      );
      if (actDocs.length > DEIDENTIFY_EVENT_RECORD_LIMIT) {
        return { outcome: "manual", code: "deidentify_event_too_large", writeCount: 0 };
      }

      const attendanceByPath = new Map();
      for (const doc of attOwnDocs) attendanceByPath.set(doc.ref.path, doc);
      for (const doc of attRemoverDocs) {
        if (!attendanceByPath.has(doc.ref.path)) attendanceByPath.set(doc.ref.path, doc);
      }
      const attendanceDocs = Array.from(attendanceByPath.values());

      const toItem = (doc) => ({ id: doc.id, data: doc.data() });

      let buildResult;
      try {
        buildResult = buildEventDeidentifyWrites({
          uid,
          seed,
          hashFn,
          nowMs: now(),
          event: { docId: eventRef.id, data: eventData },
          registrations: regDocs.map(toItem),
          attendanceRecords: attendanceDocs.map(toItem),
          activityRecords: actDocs.map(toItem),
        });
      } catch (error) {
        if (error instanceof TypeError) {
          return { outcome: "manual", code: "deidentify_invalid_input", writeCount: 0 };
        }
        throw error;
      }

      const status = buildResult && buildResult.status;
      const list = buildResult && Array.isArray(buildResult.writes) ? buildResult.writes : [];

      if (status === DEIDENTIFY_STATUS.READY || status === DEIDENTIFY_STATUS.WAIT) {
        // 顧問 §3.1806：寫入只限本場活動文件與其報名／簽到／活動紀錄文件；任一筆超出就整場零寫入、轉需人工
        if (!list.every((write) => isWritePathInEventScope(write && write.path, eventRef.path))) {
          return { outcome: "manual", code: "deidentify_path_out_of_scope", writeCount: 0 };
        }
        for (const write of list) {
          const patch = {};
          const data = write.data || {};
          for (const key of Object.keys(data)) {
            const value = data[key];
            patch[key] = value === DELETE_FIELD ? FieldValue.delete() : value;
          }
          tx.update(db.doc(write.path), patch);
        }
        if (status === DEIDENTIFY_STATUS.WAIT) {
          return { outcome: "wait", code: null, writeCount: list.length };
        }
        return { outcome: "ready", code: null, writeCount: list.length };
      }
      if (status === DEIDENTIFY_STATUS.NOOP) {
        return { outcome: "skip", code: null, writeCount: 0 };
      }
      return {
        outcome: "manual",
        code: "deidentify_" + buildResult.reason,
        writeCount: 0,
      };
    });
    return { txReads, result };
  }

  // 舊頂層集合單一文件：交易內重讀、確認仍是本人，以文件 eventId 為匿名範圍只換身分欄位（顧問 §3.1808 第 1 題 (b)）
  async function processLegacyDoc(docRef, collection, uid, seed) {
    let txReads = 0;
    const result = await db.runTransaction(async (tx) => {
      txReads = 0;
      const snap = await tx.get(docRef);
      txReads += 1;
      if (!snap || snap.exists !== true) {
        return { outcome: "skip", code: null, writeCount: 0 };
      }
      let buildResult;
      try {
        buildResult = buildLegacyRecordDeidentifyWrite({
          uid,
          seed,
          hashFn,
          collection,
          docId: docRef.id,
          data: snap.data() || {},
        });
      } catch (error) {
        if (error instanceof TypeError) {
          return { outcome: "manual", code: "deidentify_invalid_input", writeCount: 0 };
        }
        throw error;
      }
      const status = buildResult && buildResult.status;
      const list = buildResult && Array.isArray(buildResult.writes) ? buildResult.writes : [];
      if (status === DEIDENTIFY_STATUS.NOOP) {
        return { outcome: "skip", code: null, writeCount: 0 };
      }
      if (status !== DEIDENTIFY_STATUS.READY) {
        return { outcome: "manual", code: "deidentify_" + buildResult.reason, writeCount: 0 };
      }
      if (
        list.length !== 1 ||
        !list.every((write) => isWritePathInLegacyScope(write && write.path, docRef.path))
      ) {
        return { outcome: "manual", code: "deidentify_path_out_of_scope", writeCount: 0 };
      }
      const patch = {};
      const data = list[0].data || {};
      for (const key of Object.keys(data)) {
        const value = data[key];
        patch[key] = value === DELETE_FIELD ? FieldValue.delete() : value;
      }
      tx.update(db.doc(list[0].path), patch);
      return { outcome: "ready", code: null, writeCount: 1 };
    });
    return { txReads, result };
  }

  async function runHandle(ctx) {
    const safeCtx = ctx && typeof ctx === "object" ? ctx : {};
    const uid = safeCtx.uid;
    const seed = safeCtx.seed;
    const locationId = safeCtx.locationId;
    const scanCursor = safeCtx.scanCursor;
    const limits = safeCtx.limits && typeof safeCtx.limits === "object" ? safeCtx.limits : {};
    const maxReads = limits.maxReads;
    const maxWrites = limits.maxWrites;
    const deadlineMs = safeCtx.deadlineMs;

    if (!isValidUid(uid)) throw makeError("invalid_uid");
    if (typeof seed !== "string" || seed.length < 32) throw makeError("seed_missing");
    if (
      typeof locationId !== "string" ||
      !Object.prototype.hasOwnProperty.call(DEIDENTIFY_EVENT_LOCATIONS, locationId)
    ) {
      throw makeError("not_deidentify_location");
    }

    const config = DEIDENTIFY_EVENT_LOCATIONS[locationId];
    if (config && config.coveredBy) {
      return { done: true, reads: 0, writes: 0 };
    }
    const specs = config && Array.isArray(config.specs) ? config.specs : [];
    const cursor = normalizeCursor(scanCursor, specs.length);
    let reads = 0;
    let writes = 0;
    const processedEvents = new Set();
    let specIndex = cursor.q;

    while (specIndex < specs.length) {
      const spec = specs[specIndex];
      // collectionGroup 三集合的頁內可能有舊頂層文件（每份只需讀 1），頁大小改以舊頂層預留計算，
      // 才能讓單人最多約 226 份在 2 輪內處理完；子集合文件仍逐份以活動預留判斷，不夠就停在上一份（§3.1808 第 1 題 (b)）
      const minReserve =
        spec.group && LEGACY_RECORD_COLLECTIONS.includes(spec.collection)
          ? DEIDENTIFY_LEGACY_READS_RESERVE
          : DEIDENTIFY_EVENT_READS_RESERVE;
      const pageSize = Math.min(
        DEIDENTIFY_PAGE_SIZE,
        maxReads - reads - minReserve - DEIDENTIFY_CONFIRM_READS
      );
      if (pageSize < 1) {
        return {
          done: false,
          reads,
          writes,
          scanCursor: {
            v: 1,
            q: specIndex,
            after: cursor.after,
            waited: cursor.waited,
          },
        };
      }
      const snap = await buildQuery(spec, uid, cursor.after, pageSize).get();
      const docs = snap && Array.isArray(snap.docs) ? snap.docs : [];
      reads += Math.max(1, docs.length);

      for (const doc of docs) {
        const docKey = spec.group ? doc.ref.path : doc.ref.id;
        let eventRef;
        if (!spec.group && spec.collection === "events") {
          eventRef = doc.ref;
        } else {
          const segments = String(doc.ref.path).split("/");
          if (
            segments.length === 2 &&
            segments[0] === spec.collection &&
            LEGACY_RECORD_COLLECTIONS.includes(spec.collection)
          ) {
            if (
              now() + DEIDENTIFY_PAGE_RESERVE_MS >= deadlineMs ||
              maxReads - reads < DEIDENTIFY_LEGACY_READS_RESERVE + DEIDENTIFY_CONFIRM_READS ||
              maxWrites - writes < DEIDENTIFY_LEGACY_WRITES_RESERVE
            ) {
              return {
                done: false,
                reads,
                writes,
                scanCursor: {
                  v: 1,
                  q: specIndex,
                  after: cursor.after,
                  waited: cursor.waited,
                },
              };
            }
            const legacy = await processLegacyDoc(doc.ref, spec.collection, uid, seed);
            reads += legacy.txReads;
            writes += legacy.result.writeCount || 0;
            cursor.after = docKey;
            if (legacy.result.outcome === "manual") {
              throw makeError(legacy.result.code);
            }
            continue;
          }
          if (
            segments.length !== 4 ||
            segments[0] !== "events" ||
            segments[2] !== spec.collection
          ) {
            throw makeError("deidentify_legacy_path");
          }
          eventRef = doc.ref.parent.parent;
        }
        const eventPath = eventRef.path;
        if (processedEvents.has(eventPath)) {
          cursor.after = docKey;
          continue;
        }
        if (
          now() + DEIDENTIFY_PAGE_RESERVE_MS >= deadlineMs ||
          maxReads - reads < DEIDENTIFY_EVENT_READS_RESERVE + DEIDENTIFY_CONFIRM_READS ||
          maxWrites - writes < DEIDENTIFY_EVENT_WRITES_RESERVE
        ) {
          return {
            done: false,
            reads,
            writes,
            scanCursor: {
              v: 1,
              q: specIndex,
              after: cursor.after,
              waited: cursor.waited,
            },
          };
        }

        const processed = await processEvent(eventRef, uid, seed);
        reads += processed.txReads;
        writes += processed.result.writeCount || 0;
        cursor.after = docKey;
        processedEvents.add(eventPath);
        if (processed.result.outcome === "manual") {
          throw makeError(processed.result.code);
        }
        if (processed.result.outcome === "wait") {
          cursor.waited = true;
        }
      }

      if (docs.length < pageSize) {
        specIndex += 1;
        cursor.after = null;
      }
    }

    if (cursor.waited === true) {
      return { done: false, reads, writes, scanCursor: null };
    }
    if (maxReads - reads < specs.length) {
      return {
        done: false,
        reads,
        writes,
        scanCursor: { v: 1, q: specs.length, after: null, waited: false },
      };
    }
    for (const spec of specs) {
      const snap = await buildQuery(spec, uid, null, 1).get();
      const docs = snap && Array.isArray(snap.docs) ? snap.docs : [];
      reads += Math.max(1, docs.length);
      if (docs.length > 0) throw makeError("deidentify_residue");
    }
    return { done: true, reads, writes };
  }

  return async function handle(ctx) {
    try {
      return await runHandle(ctx);
    } catch (error) {
      const uid = ctx && typeof ctx === "object" ? ctx.uid : null;
      throw sanitizeError(error, uid);
    }
  };
}

module.exports = {
  DEIDENTIFY_EVENT_LOCATIONS,
  DEIDENTIFY_PAGE_SIZE,
  DEIDENTIFY_EVENT_RECORD_LIMIT,
  DEIDENTIFY_EVENT_READS_RESERVE,
  DEIDENTIFY_EVENT_WRITES_RESERVE,
  DEIDENTIFY_PAGE_RESERVE_MS,
  DEIDENTIFY_CONFIRM_READS,
  DEIDENTIFY_LEGACY_READS_RESERVE,
  DEIDENTIFY_LEGACY_WRITES_RESERVE,
  canHandleDeidentifyEvent,
  createDeidentifyEventHandler,
  isWritePathInEventScope,
  isWritePathInLegacyScope,
};
