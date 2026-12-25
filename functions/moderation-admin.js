"use strict";

/**
 * 後台檢舉管理：listReports、resolveReport。
 * 僅讀寫 Firestore；resolveReport 成功後 best-effort 寫稽核紀錄，不通知任何人。
 */

const { maskUid, stripControlChars } = require("./notification-fields");
const { ORIGINALS_COLLECTION } = require("./content-filter-moderation");
const { isRestorableMask } = require("./content-filter-restore");
const { AUTH_SOURCES_COLLECTION, AUTH_SOURCE_APPLE, MEMBER_UID_RE } = require("./auth-source");

const REPORT_TARGET_ID_RE = /^[a-f0-9]{40}$/;
const REPORT_OUTCOMES = Object.freeze(["dismissed", "content_removed", "warned", "restricted"]);
const RESOLVE_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOnlyKeys(obj, allowed) {
  const allowedSet = new Set(allowed);
  return Object.keys(obj).every((key) => allowedSet.has(key));
}

function millisOrNull(value) {
  if (value && typeof value.toMillis === "function") return value.toMillis();
  return null;
}

// 系統過濾與還原欄位：有才回傳。不回內容雜湊。
function filterFields(data) {
  const auto = data.autoFilter;
  const restoredAtMs = millisOrNull(data.contentRestoredAt);
  return {
    ...(auto ? { autoFilter: { level: auto.level ?? null, category: auto.category ?? null, atMs: millisOrNull(auto.at) } } : {}),
    ...(restoredAtMs === null ? {} : {
      contentRestoredAtMs: restoredAtMs,
      restoredPendingClose: data.status === "open" && data.contentRestoredCycle === data.cycle,
    }),
  };
}

function firstNonEmptyString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

function isKnownTargetType(type) {
  return type === "user"
    || type === "comment"
    || type === "reply"
    || type === "event"
    || type === "team";
}

function targetDocPath(data) {
  const type = data && data.targetType;
  const ids = data && data.ids && typeof data.ids === "object" ? data.ids : {};

  if (type === "user") {
    const targetUid = typeof ids.uid === "string" && ids.uid.length > 0
      ? ids.uid
      : (typeof data.reportedUid === "string" && data.reportedUid.length > 0 ? data.reportedUid : null);
    return targetUid ? `users/${targetUid}` : null;
  }
  if (type === "comment") {
    if (typeof ids.eventId !== "string" || ids.eventId.length === 0) return null;
    if (typeof ids.commentId !== "string" || ids.commentId.length === 0) return null;
    return `events/${ids.eventId}/comments/${ids.commentId}`;
  }
  if (type === "reply") {
    if (typeof ids.eventId !== "string" || ids.eventId.length === 0) return null;
    if (typeof ids.commentId !== "string" || ids.commentId.length === 0) return null;
    if (typeof ids.replyId !== "string" || ids.replyId.length === 0) return null;
    return `events/${ids.eventId}/comments/${ids.commentId}/replies/${ids.replyId}`;
  }
  if (type === "event") {
    if (typeof ids.eventId !== "string" || ids.eventId.length === 0) return null;
    return `events/${ids.eventId}`;
  }
  if (type === "team") {
    if (typeof ids.teamId !== "string" || ids.teamId.length === 0) return null;
    return `teams/${ids.teamId}`;
  }
  return null;
}

function parseListReportsInput(data) {
  if (!isPlainObject(data)) return { ok: false };
  const mode = data.mode;

  if (mode === "targets") {
    if (!hasOnlyKeys(data, ["mode", "status", "cursor", "limit"])) return { ok: false };
    if (data.status !== "open" && data.status !== "resolved") return { ok: false };

    let limit = 20;
    if (data.limit !== undefined) {
      if (!Number.isInteger(data.limit) || data.limit < 1 || data.limit > 30) return { ok: false };
      limit = data.limit;
    }

    let cursor = null;
    if (data.cursor !== undefined) {
      if (typeof data.cursor !== "string" || !REPORT_TARGET_ID_RE.test(data.cursor)) return { ok: false };
      cursor = data.cursor;
    }

    return { ok: true, value: { mode, status: data.status, cursor, limit } };
  }

  if (mode === "reports") {
    if (!hasOnlyKeys(data, ["mode", "reportTargetId", "cursor", "limit"])) return { ok: false };
    if (typeof data.reportTargetId !== "string" || !REPORT_TARGET_ID_RE.test(data.reportTargetId)) {
      return { ok: false };
    }

    let limit = 20;
    if (data.limit !== undefined) {
      if (!Number.isInteger(data.limit) || data.limit < 1 || data.limit > 50) return { ok: false };
      limit = data.limit;
    }

    let cursor = null;
    if (data.cursor !== undefined) {
      if (typeof data.cursor !== "string" || !REPORT_TARGET_ID_RE.test(data.cursor)) return { ok: false };
      cursor = data.cursor;
    }

    return {
      ok: true,
      value: { mode, reportTargetId: data.reportTargetId, cursor, limit },
    };
  }

  return { ok: false };
}

function parseResolveInput(data) {
  if (!isPlainObject(data)) return { ok: false };
  if (!hasOnlyKeys(data, ["reportTargetId", "outcome", "note"])) return { ok: false };
  if (typeof data.reportTargetId !== "string" || !REPORT_TARGET_ID_RE.test(data.reportTargetId)) {
    return { ok: false };
  }
  if (!REPORT_OUTCOMES.includes(data.outcome)) return { ok: false };

  let note = null;
  if (data.note !== undefined && data.note !== null) {
    if (typeof data.note !== "string" || data.note.length > 400) return { ok: false };
    const cleaned = stripControlChars(data.note).trim();
    if (Array.from(cleaned).length > 200) return { ok: false };
    note = cleaned.length > 0 ? cleaned : null;
  }

  return { ok: true, value: { reportTargetId: data.reportTargetId, outcome: data.outcome, note } };
}

function createListReportsHandler({
  db,
  HttpsError,
  FieldValue,
  Timestamp,
  logger = console,
  now = () => Date.now(),
  getCallerAccessContext,
  writeAuditEntry,
}) {
  return async function listReportsHandler(request) {
    const startedAt = Date.now();
    const rawUid = request?.auth?.uid;
    const uid = typeof rawUid === "string" ? rawUid.trim() : "";
    const requestData = request?.data;

    let result = "INTERNAL";
    let mode = null;
    let count = 0;

    if (isPlainObject(requestData) && (requestData.mode === "targets" || requestData.mode === "reports")) {
      mode = requestData.mode;
    }

    const makeInvalid = () => new HttpsError("invalid-argument", "REPORT_INVALID", {
      code: "REPORT_INVALID",
    });

    try {
      if (!uid) {
        result = "UNAUTHENTICATED";
        throw new HttpsError("unauthenticated", "UNAUTHENTICATED", {
          code: "UNAUTHENTICATED",
        });
      }

      const access = await getCallerAccessContext(request);
      if (!access || typeof access.hasPermission !== "function"
        || !access.hasPermission("admin.reports.entry")) {
        result = "REPORT_FORBIDDEN";
        throw new HttpsError("permission-denied", "REPORT_FORBIDDEN", {
          code: "REPORT_FORBIDDEN",
        });
      }

      const parsed = parseListReportsInput(requestData);
      if (!parsed.ok) {
        result = "REPORT_INVALID";
        throw makeInvalid();
      }

      const input = parsed.value;
      mode = input.mode;

      if (input.mode === "targets") {
        const baseQuery = db.collection("reportTargets")
          .where("status", "==", input.status)
          .orderBy("lastReportAt", "desc");

        let query = baseQuery;
        if (input.cursor) {
          const cursorSnap = await db.collection("reportTargets").doc(input.cursor).get();
          const cursorData = cursorSnap.exists && typeof cursorSnap.data === "function"
            ? (cursorSnap.data() || {})
            : null;
          if (!cursorSnap.exists || !cursorData || cursorData.status !== input.status) {
            result = "REPORT_INVALID";
            throw makeInvalid();
          }
          query = baseQuery.startAfter(cursorSnap);
        }

        const snap = await query.limit(input.limit).get();
        const docs = Array.isArray(snap?.docs) ? snap.docs : [];
        const rows = docs.map((doc) => ({
          doc,
          data: typeof doc.data === "function" ? (doc.data() || {}) : {},
        }));

        const refs = [];
        const seenPaths = new Set();
        const addRef = (path) => {
          if (typeof path !== "string" || path.length === 0 || seenPaths.has(path)) return;
          seenPaths.add(path);
          refs.push(db.doc(path));
        };

        rows.forEach(({ data }) => {
          if (typeof data.reportedUid === "string" && data.reportedUid.length > 0) {
            addRef(`users/${data.reportedUid}`);
          }
          addRef(targetDocPath(data));
        });
        // 留言與回覆多讀一次保存的原文，才分得出被遮過字。
        rows.forEach(({ doc, data }) => {
          if (data.targetType === "comment" || data.targetType === "reply") {
            addRef(`${ORIGINALS_COLLECTION}/${doc.id}`);
          }
        });

        // 待處理的使用者檢舉多讀一次登入來源，只決定畫面要不要給「重設暱稱與頭像」；真正的判斷在 resetReportedProfile。
        const authSourcePath = (data) => (input.status === "open" && data.targetType === "user"
          && typeof data.reportedUid === "string" && MEMBER_UID_RE.test(data.reportedUid)
          ? `${AUTH_SOURCES_COLLECTION}/${data.reportedUid}`
          : null);
        rows.forEach(({ data }) => addRef(authSourcePath(data)));

        const snapByPath = new Map();
        if (refs.length > 0) {
          const snaps = await db.getAll(...refs);
          refs.forEach((ref, index) => {
            snapByPath.set(ref.path, Array.isArray(snaps) ? snaps[index] : null);
          });
        }

        const items = rows.map(({ doc, data }) => {
          const display = {
            reportedName: null,
            reportedAvatar: null,
            title: null,
            excerpt: null,
            contentDeleted: false,
            cancelled: false,
          };
          let targetGone = false;

          const reportedUid = typeof data.reportedUid === "string" && data.reportedUid.length > 0
            ? data.reportedUid
            : null;
          if (reportedUid) {
            const userSnap = snapByPath.get(`users/${reportedUid}`);
            if (userSnap && userSnap.exists) {
              const userData = typeof userSnap.data === "function" ? (userSnap.data() || {}) : {};
              display.reportedName = firstNonEmptyString(userData.displayName, userData.name);
              display.reportedAvatar = firstNonEmptyString(userData.pictureUrl, userData.photoURL);
            }
          }

          const targetPath = targetDocPath(data);
          const targetType = data.targetType;
          if (targetPath) {
            const targetSnap = snapByPath.get(targetPath);
            const exists = !!(targetSnap && targetSnap.exists);

            if (targetType === "user") {
              targetGone = !exists;
            } else if (targetType === "comment" || targetType === "reply") {
              targetGone = !exists;
              if (exists) {
                const targetData = typeof targetSnap.data === "function" ? (targetSnap.data() || {}) : {};
                display.excerpt = typeof targetData.body === "string"
                  ? Array.from(targetData.body).slice(0, 80).join("")
                  : null;
                display.contentDeleted = targetData.deleted === true;
              }
            } else if (targetType === "event") {
              targetGone = !exists;
              if (exists) {
                const targetData = typeof targetSnap.data === "function" ? (targetSnap.data() || {}) : {};
                display.title = typeof targetData.title === "string" ? targetData.title : null;
                display.cancelled = targetData.status === "cancelled";
              }
            } else if (targetType === "team") {
              targetGone = !exists;
              if (exists) {
                const targetData = typeof targetSnap.data === "function" ? (targetSnap.data() || {}) : {};
                display.title = typeof targetData.name === "string" ? targetData.name : null;
              }
            }
          } else if (isKnownTargetType(targetType)) {
            targetGone = true;
          }

          return {
            reportTargetId: doc.id,
            targetType: data.targetType ?? null,
            ids: data.ids ?? null,
            reportedUid: data.reportedUid ?? null,
            status: data.status ?? null,
            count: data.count ?? null,
            cycle: data.cycle ?? null,
            lastReason: data.lastReason ?? null,
            firstReportAtMs: millisOrNull(data.firstReportAt),
            lastReportAtMs: millisOrNull(data.lastReportAt),
            outcome: data.outcome ?? null,
            resolvedAtMs: millisOrNull(data.resolvedAt),
            note: data.note ?? null,
            display,
            targetGone,
            ...filterFields(data),
            ...(snapByPath.get(authSourcePath(data))?.data()?.provider === AUTH_SOURCE_APPLE
              ? { canResetProfile: true } : {}),
            ...(isRestorableMask(
              snapByPath.get(targetPath), snapByPath.get(`${ORIGINALS_COLLECTION}/${doc.id}`), Number(now()),
            ) ? { filterMasked: true } : {}),
          };
        });

        const nextCursor = docs.length === input.limit ? docs[docs.length - 1].id : null;
        count = items.length;
        result = "ok";
        return { items, nextCursor };
      }

      const targetSnap = await db.collection("reportTargets").doc(input.reportTargetId).get();
      if (!targetSnap.exists) {
        result = "REPORT_TARGET_NOT_FOUND";
        throw new HttpsError("not-found", "REPORT_TARGET_NOT_FOUND", {
          code: "REPORT_TARGET_NOT_FOUND",
        });
      }

      const targetData = typeof targetSnap.data === "function" ? (targetSnap.data() || {}) : {};
      const baseQuery = db.collection("reports")
        .where("targetKey", "==", targetData.targetKey)
        .orderBy("createdAt", "desc");

      let query = baseQuery;
      if (input.cursor) {
        const cursorSnap = await db.collection("reports").doc(input.cursor).get();
        const cursorData = cursorSnap.exists && typeof cursorSnap.data === "function"
          ? (cursorSnap.data() || {})
          : null;
        if (!cursorSnap.exists || !cursorData || cursorData.targetKey !== targetData.targetKey) {
          result = "REPORT_INVALID";
          throw makeInvalid();
        }
        query = baseQuery.startAfter(cursorSnap);
      }

      const snap = await query.limit(input.limit).get();
      const docs = Array.isArray(snap?.docs) ? snap.docs : [];
      const items = docs.map((doc) => {
        const data = typeof doc.data === "function" ? (doc.data() || {}) : {};
        return {
          reason: data.reason ?? null,
          detail: data.detail ?? null,
          source: data.source ?? null,
          cycle: data.cycle ?? null,
          createdAtMs: millisOrNull(data.createdAt),
        };
      });
      const nextCursor = docs.length === input.limit ? docs[docs.length - 1].id : null;

      let masked = false;
      const detailPath = targetData.targetType === "comment" || targetData.targetType === "reply"
        ? targetDocPath(targetData)
        : null;
      if (detailPath) {
        const [contentSnap, originalSnap] = await db.getAll(
          db.doc(detailPath),
          db.doc(`${ORIGINALS_COLLECTION}/${input.reportTargetId}`),
        );
        masked = isRestorableMask(contentSnap, originalSnap, Number(now()));
      }

      count = items.length;
      result = "ok";
      return {
        currentCycle: targetData.cycle ?? null,
        items,
        nextCursor,
        ...filterFields(targetData),
        ...(masked ? { filterMasked: true } : {}),
      };
    } catch (err) {
      if (err instanceof HttpsError) {
        throw err;
      }
      result = "INTERNAL";
      logger.error("[listReports] failed", {
        stage: "handler",
        uid: maskUid(uid),
        code: err && err.code != null ? err.code : null,
      });
      throw new HttpsError("internal", "REPORT_FAILED", { code: "REPORT_FAILED" });
    } finally {
      logger.info("[listReports] done", {
        result,
        mode,
        count,
        uid: maskUid(uid),
        ms: Date.now() - startedAt,
      });
    }
  };
}

function createResolveReportHandler({
  db,
  HttpsError,
  FieldValue,
  Timestamp,
  logger = console,
  now = () => Date.now(),
  getCallerAccessContext,
  writeAuditEntry,
}) {
  return async function resolveReportHandler(request) {
    const startedAt = Date.now();
    const rawUid = request?.auth?.uid;
    const uid = typeof rawUid === "string" ? rawUid.trim() : "";
    const requestData = request?.data;

    let result = "INTERNAL";
    let outcomeLog = null;
    let attempts = 0;

    if (isPlainObject(requestData) && REPORT_OUTCOMES.includes(requestData.outcome)) {
      outcomeLog = requestData.outcome;
    }

    const makeInvalid = () => new HttpsError("invalid-argument", "REPORT_INVALID", {
      code: "REPORT_INVALID",
    });

    try {
      if (!uid) {
        result = "UNAUTHENTICATED";
        throw new HttpsError("unauthenticated", "UNAUTHENTICATED", {
          code: "UNAUTHENTICATED",
        });
      }

      const access = await getCallerAccessContext(request);
      if (!access || typeof access.hasPermission !== "function"
        || !access.hasPermission("admin.reports.resolve")) {
        result = "REPORT_FORBIDDEN";
        throw new HttpsError("permission-denied", "REPORT_FORBIDDEN", {
          code: "REPORT_FORBIDDEN",
        });
      }

      const parsed = parseResolveInput(requestData);
      if (!parsed.ok) {
        result = "REPORT_INVALID";
        throw makeInvalid();
      }

      const input = parsed.value;
      outcomeLog = input.outcome;

      // 在第一個 await 前取得，讓同一輪併發呼叫各自帶著呼叫當下的時鐘進入交易。
      const nowMs = Number(now());
      if (!Number.isFinite(nowMs)) {
        throw new Error("invalid now");
      }

      const targetRef = db.collection("reportTargets").doc(input.reportTargetId);

      const txResult = await db.runTransaction(async (tx) => {
        attempts += 1;
        const targetSnap = await tx.get(targetRef);
        if (!targetSnap.exists) return { reject: "notFound" };

        const targetData = typeof targetSnap.data === "function" ? (targetSnap.data() || {}) : {};
        if (targetData.status !== "open") return { reject: "resolved" };

        if (input.outcome === "content_removed") {
          const targetType = targetData.targetType;

          if (targetType === "user") return { reject: "mismatch" };

          if (targetType === "comment" || targetType === "reply") {
            const path = targetDocPath(targetData);
            if (!path) return { reject: "mismatch" };
            const snap = await tx.get(db.doc(path));
            const data = snap.exists && typeof snap.data === "function" ? (snap.data() || {}) : null;
            const removed = !snap.exists || !!(data && data.deleted === true);
            if (!removed) return { reject: "mismatch" };
          } else if (targetType === "event") {
            const path = targetDocPath(targetData);
            if (!path) return { reject: "mismatch" };
            const snap = await tx.get(db.doc(path));
            const data = snap.exists && typeof snap.data === "function" ? (snap.data() || {}) : null;
            const removed = !snap.exists || !!(data && data.status === "cancelled");
            if (!removed) return { reject: "mismatch" };
          } else if (targetType === "team") {
            const path = targetDocPath(targetData);
            if (!path) return { reject: "mismatch" };
            const snap = await tx.get(db.doc(path));
            if (snap.exists) return { reject: "mismatch" };
          } else {
            return { reject: "mismatch" };
          }
        } else if (input.outcome === "restricted") {
          const reportedUid = targetData.reportedUid;
          if (typeof reportedUid !== "string" || reportedUid.length === 0) {
            return { reject: "mismatch" };
          }
          const snap = await tx.get(db.collection("users").doc(reportedUid));
          const data = snap.exists && typeof snap.data === "function" ? (snap.data() || {}) : null;
          if (!snap.exists || !data || data.isRestricted !== true) {
            return { reject: "mismatch" };
          }
        }

        const lastReportAt = targetData.lastReportAt;
        const lastReportAtMs = lastReportAt && typeof lastReportAt.toMillis === "function"
          ? lastReportAt.toMillis()
          : nowMs;
        const baseMs = Number.isFinite(lastReportAtMs) ? Math.max(lastReportAtMs, nowMs) : nowMs;

        tx.update(targetRef, {
          status: "resolved",
          outcome: input.outcome,
          note: input.note,
          resolvedAt: Timestamp.fromMillis(nowMs),
          resolvedByUid: uid,
          expireAt: Timestamp.fromMillis(baseMs + RESOLVE_RETENTION_MS),
          updatedAt: FieldValue.serverTimestamp(),
        });

        return { reject: null };
      });

      if (txResult.reject === "notFound") {
        result = "REPORT_TARGET_NOT_FOUND";
        throw new HttpsError("not-found", "REPORT_TARGET_NOT_FOUND", {
          code: "REPORT_TARGET_NOT_FOUND",
        });
      }
      if (txResult.reject === "resolved") {
        result = "REPORT_ALREADY_RESOLVED";
        throw new HttpsError("failed-precondition", "REPORT_ALREADY_RESOLVED", {
          code: "REPORT_ALREADY_RESOLVED",
        });
      }
      if (txResult.reject === "mismatch") {
        result = "REPORT_OUTCOME_MISMATCH";
        throw new HttpsError("failed-precondition", "REPORT_OUTCOME_MISMATCH", {
          code: "REPORT_OUTCOME_MISMATCH",
        });
      }

      result = "ok";

      try {
        if (typeof writeAuditEntry === "function") {
          await writeAuditEntry({
            actorUid: uid,
            actorRole: access.role,
            action: "report_resolve",
            targetType: "system",
            targetId: "",
            source: "cloud_function",
            meta: {
              reportTargetId: input.reportTargetId,
              outcome: input.outcome,
            },
          });
        }
      } catch (err) {
        logger.warn("[resolveReport] audit failed", {
          stage: "audit",
          uid: maskUid(uid),
          code: err && err.code != null ? err.code : null,
        });
      }

      return { ok: true };
    } catch (err) {
      if (err instanceof HttpsError) {
        throw err;
      }
      result = "INTERNAL";
      logger.error("[resolveReport] failed", {
        stage: "handler",
        uid: maskUid(uid),
        code: err && err.code != null ? err.code : null,
      });
      throw new HttpsError("internal", "REPORT_FAILED", { code: "REPORT_FAILED" });
    } finally {
      logger.info("[resolveReport] done", {
        result,
        outcome: outcomeLog,
        uid: maskUid(uid),
        attempts,
        ms: Date.now() - startedAt,
      });
    }
  };
}

function createListReportsCallable({ onCall, ...dependencies }) {
  if (typeof onCall !== "function") throw new TypeError("onCall is required");
  return onCall(
    {
      region: "asia-east1",
      timeoutSeconds: 20,
      memory: "256MiB",
      minInstances: 0,
      maxInstances: 5,
    },
    createListReportsHandler(dependencies),
  );
}

function createResolveReportCallable({ onCall, ...dependencies }) {
  if (typeof onCall !== "function") throw new TypeError("onCall is required");
  return onCall(
    {
      region: "asia-east1",
      timeoutSeconds: 20,
      memory: "256MiB",
      minInstances: 0,
      maxInstances: 5,
    },
    createResolveReportHandler(dependencies),
  );
}

module.exports = {
  createListReportsHandler,
  createResolveReportHandler,
  createListReportsCallable,
  createResolveReportCallable,
};
