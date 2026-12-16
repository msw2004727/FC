"use strict";

/**
 * 刪除帳號執行器：殘留掃描處理函式（W7-8，步驟 residual_scan 的虛擬位置 _residual_scan）。
 * 設計裁定出處：
 * - 顧問 §3.1788 第 1、4 點（重查為準、冪等、每位置每輪讀 300）
 * - 顧問 §3.1793（讚文件已不在但 recentLikers 仍有本人：殘留掃描只移除該元素、不動 likeCount）
 * - 顧問 §3.1796（teamReservationSummaries 殘留交 W7-8）
 * - 顧問 §3.1792 共通（一律不做顯示名稱比對，比對一律完全相等）
 *
 * 本檔不寫 log；錯誤只帶 code 與位置 id，不含 uid、路徑或文件 id。
 * 尚未接線（index.js 未接）。
 */

const { deriveAnonymousId } = require("./account-deletion-plan");
const {
  DELETED_USER_DISPLAY_NAME,
  hasCourseFields,
} = require("./account-deletion-deidentify");
const {
  transformRecentLikers,
  transformReservationSummaries,
  recordAnonIndex,
} = require("./account-deletion-ref-handlers");
const { ACTIVE_EVENT_STATUSES } = require("./account-deletion-duty-handlers");
const { createDeleteLocationHandler } = require("./account-deletion-delete-handlers");

const RESIDUAL_LOCATION_ID = "_residual_scan";
const RESIDUAL_READS_PER_DOC = 2;
const RESIDUAL_PAGE_SIZE = 300;
const RESIDUAL_PAGE_RESERVE_MS = 15 * 1000;

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) {
      deepFreeze(value[key]);
    }
  }
  return value;
}

const RESIDUAL_ITEMS = deepFreeze([
  {
    key: "recent_likers_comments",
    kind: "transform",
    mode: "group",
    collection: "comments",
    path: ["events", "*", "comments", "*"],
    transform: "recentLikers",
    manualLocation: "main.comments.recent-likers",
  },
  {
    key: "recent_likers_replies",
    kind: "transform",
    mode: "group",
    collection: "replies",
    path: ["events", "*", "comments", "*", "replies", "*"],
    transform: "recentLikers",
    manualLocation: "main.comments.recent-likers",
  },
  {
    key: "team_reservation_summaries",
    kind: "transform",
    mode: "collection",
    collection: "events",
    transform: "reservationSummaries",
    anonLocationId: "main.events.team-reservation-summaries",
    manualLocation: "main.events.team-reservation-summaries",
  },
  { key: "registrations", kind: "registrations_manual" },
  // §3.1850 加強版 C：位置表 users/{uid} 底下全部子集合再刪一輪並確認為空（刪除與確認沿用刪除類處理函式）
  { key: "user_subcollections_resweep", kind: "user_subcollections_resweep" },
  // §3.1854 小卡 1：users 根文件若被重建，刪掉再核一次；排在子集合再刪之後、Auth 之前，
  // 也排在舊格式 users 查詢之前（重建的根文件若帶 uid 欄位，先刪掉就不會被誤判成舊格式殘留）
  { key: "user_doc_recreated", kind: "user_doc_recreated", manualLocation: "main.users.doc" },
  { key: "users_legacy", kind: "legacy_users_manual", manualLocation: "main.users.legacy" },
  {
    key: "course_link_rebuilt",
    kind: "query_manual",
    collection: "management",
    field: "rebuiltByUid",
    manualLocation: "main.teams.session-event-links",
    code: "residual_course_link_unresolved",
  },
]);

// 加強版 C：同一個子集合最多重刪幾回合仍確認不了為空，就轉人工（跨輪累計，存在游標）
const RESWEEP_MAX_PASSES = 20;
const RESWEEP_CODE = "residual_user_subcollection_not_empty";
const USER_DOC_CODE = "residual_user_doc_recreated";

const ALLOWED_MANUAL_LOCATIONS = new Set([
  "main.comments.recent-likers",
  "main.events.team-reservation-summaries",
  "main.users.legacy",
  "main.registrations.active",
  "main.registrations.closed",
  "main.teams.session-event-links",
  "main.users.doc",
]);

/** 位置表裡 users/{uid} 底下的子集合列（action＝delete_user_subcollection），依 id 排序（同第 7 步順序：私訊訊息先於會話文件）。 */
function userSubcollectionEntries(table) {
  const entries = table && Array.isArray(table.entries) ? table.entries : [];
  return entries
    .filter((entry) =>
      entry &&
      entry.db === "main" &&
      entry.action === "delete_user_subcollection" &&
      typeof entry.path === "string" &&
      entry.path.startsWith("users/{uid}/"))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function isAllowedManualLocation(locationId, subEntryIds) {
  return ALLOWED_MANUAL_LOCATIONS.has(locationId) || subEntryIds.has(locationId);
}

function canHandleResidual(entry) {
  return entry === null || entry === undefined;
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

function makeResidualError(code, manualLocation) {
  const error = new Error("residual scan failed");
  error.code = code;
  if (manualLocation) {
    error.manualLocation = manualLocation;
  }
  return error;
}

function sanitizeError(error, uid, subEntryIds = new Set()) {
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
    uid &&
    code.includes(uid)
  ) {
    code = "internal";
  }
  const sanitized = new Error("residual scan failed");
  sanitized.code = code;
  if (
    error &&
    typeof error.manualLocation === "string" &&
    isAllowedManualLocation(error.manualLocation, subEntryIds)
  ) {
    sanitized.manualLocation = error.manualLocation;
  }
  return sanitized;
}

function parseCursor(scanCursor) {
  if (
    scanCursor &&
    typeof scanCursor === "object" &&
    !Array.isArray(scanCursor) &&
    scanCursor.v === 1 &&
    typeof scanCursor.item === "number" &&
    Number.isInteger(scanCursor.item) &&
    scanCursor.item >= 0 &&
    scanCursor.item < RESIDUAL_ITEMS.length &&
    (scanCursor.after === null || typeof scanCursor.after === "string")
  ) {
    const parsed = { v: 1, item: scanCursor.item, after: scanCursor.after };
    // 加強版 C 子集合再刪：sub＝第幾個子集合、passes＝該子集合已重刪回合數、subCursor＝刪除處理函式的游標
    if (
      Number.isInteger(scanCursor.sub) && scanCursor.sub >= 0 &&
      Number.isInteger(scanCursor.passes) && scanCursor.passes >= 0
    ) {
      parsed.sub = scanCursor.sub;
      parsed.passes = scanCursor.passes;
      if (
        scanCursor.subCursor &&
        typeof scanCursor.subCursor === "object" &&
        !Array.isArray(scanCursor.subCursor)
      ) {
        parsed.subCursor = { ...scanCursor.subCursor };
      }
    }
    return parsed;
  }
  return { v: 1, item: 0, after: null };
}

function matchesPattern(fullPath, pattern) {
  if (!Array.isArray(pattern)) return true;
  const segments = String(fullPath)
    .split("/")
    .filter((segment) => segment.length > 0);
  if (segments.length !== pattern.length) return false;
  for (let i = 0; i < pattern.length; i += 1) {
    if (pattern[i] === "*") continue;
    if (segments[i] !== pattern[i]) return false;
  }
  return true;
}

function cursorValueFor(doc, item) {
  if (item.mode === "group") return doc.ref.path;
  return doc.id;
}

function createResidualScanHandler(deps) {
  if (!deps || typeof deps !== "object") {
    throw new TypeError("createResidualScanHandler: missing deps");
  }
  for (const key of ["db", "FieldPath", "FieldValue", "now", "hashFn"]) {
    if (deps[key] === undefined || deps[key] === null) {
      throw new TypeError(`createResidualScanHandler: missing ${key}`);
    }
  }

  const db = deps.db;
  const FieldPath = deps.FieldPath;
  const FieldValue = deps.FieldValue;
  const now = deps.now;
  const hashFn = deps.hashFn;

  // 加強版 C：子集合列取自位置表（wiring 傳入的 table；沒傳就讀 repo 內位置表），刪除沿用刪除類處理函式
  let subEntries = null;
  let subEntryIds = new Set();
  function getSubEntries() {
    if (subEntries === null) {
      const table = deps.table || require("./account-deletion-locations").loadLocationTable();
      subEntries = userSubcollectionEntries(table);
      subEntryIds = new Set(subEntries.map((entry) => entry.id));
    }
    return subEntries;
  }
  const deleteHandler = createDeleteLocationHandler({ db, FieldValue, FieldPath, now });

  function makeTransformEnv(item, uid, seed, docPath) {
    if (item.transform === "recentLikers") {
      return { uid };
    }
    if (item.transform === "reservationSummaries") {
      return {
        uid,
        P: DELETED_USER_DISPLAY_NAME,
        anonRecord: () =>
          deriveAnonymousId({
            seed,
            locationId: item.anonLocationId,
            index: recordAnonIndex(seed, docPath, hashFn),
            hashFn,
          }),
      };
    }
    throw makeResidualError("internal");
  }

  return async function handle(ctxArg) {
    const ctx = ctxArg && typeof ctxArg === "object" ? ctxArg : {};
    const uidForSanitize = typeof ctx.uid === "string" ? ctx.uid : null;

    try {
      const uid = ctx.uid;
      if (!isValidUid(uid)) {
        throw makeResidualError("invalid_uid");
      }

      if (ctx.locationId !== RESIDUAL_LOCATION_ID) {
        throw makeResidualError("not_residual_location");
      }

      if (typeof ctx.seed !== "string" || ctx.seed.length < 32) {
        throw makeResidualError("seed_missing");
      }

      const limits =
        ctx.limits && typeof ctx.limits === "object" ? ctx.limits : {};
      const maxReads =
        typeof limits.maxReads === "number"
          ? limits.maxReads
          : RESIDUAL_PAGE_SIZE;
      const maxWrites =
        typeof limits.maxWrites === "number" ? limits.maxWrites : 400;
      const deadlineMs =
        typeof ctx.deadlineMs === "number" ? ctx.deadlineMs : Infinity;

      const cursor = parseCursor(ctx.scanCursor);
      let reads = 0;
      let writes = 0;

      function partialResult() {
        const scanCursor = { v: 1, item: cursor.item, after: cursor.after };
        if (Number.isInteger(cursor.sub)) {
          scanCursor.sub = cursor.sub;
          scanCursor.passes = cursor.passes;
          if (cursor.subCursor) scanCursor.subCursor = { ...cursor.subCursor };
        }
        return { done: false, reads, writes, scanCursor };
      }

      function nextItem() {
        cursor.item += 1;
        cursor.after = null;
        delete cursor.sub;
        delete cursor.passes;
        delete cursor.subCursor;
      }

      while (cursor.item < RESIDUAL_ITEMS.length) {
        const item = RESIDUAL_ITEMS[cursor.item];

        if (item.kind === "transform") {
          let transformFn = null;
          if (item.transform === "recentLikers") {
            transformFn = transformRecentLikers;
          } else if (item.transform === "reservationSummaries") {
            transformFn = transformReservationSummaries;
          }
          if (typeof transformFn !== "function") {
            throw makeResidualError("internal");
          }

          while (true) {
            if (
              now() + RESIDUAL_PAGE_RESERVE_MS >= deadlineMs ||
              maxReads - reads < RESIDUAL_READS_PER_DOC ||
              writes >= maxWrites
            ) {
              return partialResult();
            }

            const pageSize = Math.max(
              1,
              Math.min(
                RESIDUAL_PAGE_SIZE,
                Math.floor((maxReads - reads) / RESIDUAL_READS_PER_DOC)
              )
            );

            let query;
            if (item.mode === "group") {
              query = db
                .collectionGroup(item.collection)
                .orderBy(FieldPath.documentId());
            } else {
              query = db
                .collection(item.collection)
                .orderBy(FieldPath.documentId());
            }
            if (cursor.after !== null) {
              query = query.startAfter(cursor.after);
            }
            query = query.limit(pageSize);

            const snap = await query.get();
            const docs = snap && Array.isArray(snap.docs) ? snap.docs : [];
            reads += Math.max(1, docs.length);

            if (docs.length === 0) {
              break;
            }

            for (const doc of docs) {
              const docPath = doc.ref.path;

              if (item.path && !matchesPattern(docPath, item.path)) {
                cursor.after = cursorValueFor(doc, item);
                continue;
              }

              const data = doc.data() || {};
              const dryEnv = makeTransformEnv(item, uid, ctx.seed, docPath);
              const dryRun = transformFn(data, dryEnv);

              const wantsChange =
                dryRun &&
                dryRun.skip !== true &&
                dryRun.patch &&
                typeof dryRun.patch === "object" &&
                Object.keys(dryRun.patch).length > 0;

              if (!wantsChange) {
                cursor.after = cursorValueFor(doc, item);
                continue;
              }

              if (writes >= maxWrites) {
                return partialResult();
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
                const txEnv = makeTransformEnv(item, uid, ctx.seed, docPath);
                const result = transformFn(freshData, txEnv);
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
                  update[key] = result.patch[key];
                }

                tx.update(doc.ref, update);
                didWrite = true;
              });

              reads += txReads;
              if (didWrite) writes += 1;
              cursor.after = cursorValueFor(doc, item);
            }

            if (docs.length < pageSize) {
              break;
            }
          }

          cursor.item += 1;
          cursor.after = null;
          continue;
        }

        if (item.kind === "query_manual") {
          if (maxReads - reads < RESIDUAL_READS_PER_DOC) {
            return partialResult();
          }

          const snap = await db
            .collectionGroup(item.collection)
            .where(item.field, "==", uid)
            .limit(1)
            .get();
          reads += 1;

          const docs = snap && Array.isArray(snap.docs) ? snap.docs : [];
          if (docs.length > 0) {
            throw makeResidualError(item.code, item.manualLocation);
          }

          cursor.item += 1;
          cursor.after = null;
          continue;
        }

        if (item.kind === "registrations_manual") {
          // 本人課程報名與已取消／已移除報名由 W6 去識別（§3.1804 第 1、2 題）換掉 userId 後，這裡查不到就不再擋。
          if (maxReads - reads < RESIDUAL_READS_PER_DOC) {
            return partialResult();
          }

          const snap = await db
            .collectionGroup("registrations")
            .where("userId", "==", uid)
            .limit(1)
            .get();
          reads += 1;

          const docs = snap && Array.isArray(snap.docs) ? snap.docs : [];
          if (docs.length === 0) {
            cursor.item += 1;
            cursor.after = null;
            continue;
          }

          const regDoc = docs[0];
          const regData = regDoc.data() || {};

          let parentSnap = null;
          const parentRef = regDoc.ref.parent && regDoc.ref.parent.parent;
          if (parentRef) {
            parentSnap = await parentRef.get();
            reads += 1;
          }

          const parentData =
            parentSnap && parentSnap.exists === true
              ? parentSnap.data() || {}
              : null;
          const parentActive =
            parentData &&
            ACTIVE_EVENT_STATUSES.includes(parentData.status) === true;

          if (hasCourseFields(regData)) {
            throw makeResidualError(
              "residual_course_registration",
              parentActive
                ? "main.registrations.active"
                : "main.registrations.closed"
            );
          }
          if (parentActive) {
            throw makeResidualError(
              "residual_active_event_registration",
              "main.registrations.active"
            );
          }
          throw makeResidualError(
            "residual_registration",
            "main.registrations.closed"
          );
        }

        if (item.kind === "legacy_users_manual") {
          if (maxReads - reads < RESIDUAL_READS_PER_DOC) {
            return partialResult();
          }

          const snapUid = await db
            .collection("users")
            .where("uid", "==", uid)
            .limit(1)
            .get();
          reads += 1;
          const snapLine = await db
            .collection("users")
            .where("lineUserId", "==", uid)
            .limit(1)
            .get();
          reads += 1;

          const docsUid =
            snapUid && Array.isArray(snapUid.docs) ? snapUid.docs : [];
          const docsLine =
            snapLine && Array.isArray(snapLine.docs) ? snapLine.docs : [];

          if (docsUid.length > 0 || docsLine.length > 0) {
            throw makeResidualError(
              "residual_legacy_user",
              "main.users.legacy"
            );
          }

          cursor.item += 1;
          cursor.after = null;
          continue;
        }

        if (item.kind === "user_subcollections_resweep") {
          const list = getSubEntries();
          if (!Number.isInteger(cursor.sub)) {
            cursor.sub = 0;
            cursor.passes = 0;
          }
          while (cursor.sub < list.length) {
            if (
              now() + RESIDUAL_PAGE_RESERVE_MS >= deadlineMs ||
              maxReads - reads < RESIDUAL_READS_PER_DOC ||
              writes >= maxWrites
            ) {
              return partialResult();
            }
            const entry = list[cursor.sub];
            if (cursor.passes >= RESWEEP_MAX_PASSES) {
              throw makeResidualError(RESWEEP_CODE, entry.id);
            }
            const inner = await deleteHandler({
              uid,
              entry,
              scanCursor: cursor.subCursor || null,
              limits: { maxReads: maxReads - reads, maxWrites: maxWrites - writes },
              deadlineMs: deadlineMs - RESIDUAL_PAGE_RESERVE_MS,
            });
            reads += inner.reads;
            writes += inner.writes;
            if (inner.done === true) {
              cursor.sub += 1;
              cursor.passes = 0;
              delete cursor.subCursor;
              continue;
            }
            cursor.passes += 1;
            if (inner.scanCursor && typeof inner.scanCursor === "object") {
              cursor.subCursor = { ...inner.scanCursor };
            } else {
              delete cursor.subCursor;
            }
          }
          nextItem();
          continue;
        }

        if (item.kind === "user_doc_recreated") {
          if (maxReads - reads < 3 || writes >= maxWrites) {
            return partialResult();
          }
          const ref = db.collection("users").doc(uid);
          const first = await ref.get();
          reads += 1;
          if (first && first.exists === true) {
            await ref.delete();
            writes += 1;
            const second = await ref.get();
            reads += 1;
            if (second && second.exists === true) {
              throw makeResidualError(USER_DOC_CODE, item.manualLocation);
            }
          }
          nextItem();
          continue;
        }

        throw makeResidualError("internal");
      }

      return { done: true, reads, writes };
    } catch (error) {
      throw sanitizeError(error, uidForSanitize, subEntryIds);
    }
  };
}

module.exports = {
  RESIDUAL_LOCATION_ID,
  RESIDUAL_ITEMS,
  RESIDUAL_READS_PER_DOC,
  RESIDUAL_PAGE_SIZE,
  RESIDUAL_PAGE_RESERVE_MS,
  RESWEEP_MAX_PASSES,
  userSubcollectionEntries,
  canHandleResidual,
  createResidualScanHandler,
};
