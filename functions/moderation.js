"use strict";

/**
 * 檢舉 submitReport Callable handler。
 * 交易外先讀被檢舉對象並推得 reportedUid；交易內一次 getAll 讀取五份文件後寫入。
 * 交易後通知只寫 super_admin 的站內信，best-effort，不影響回傳。
 */

const {
  REPORT_NOTIFY_QUERY_LIMIT,
  REPORT_RETENTION_MS,
  REPORT_THROTTLE_TTL_MS,
  REPORT_DAILY_TTL_MS,
  REPORT_TARGET_TYPES,
  dailyThrottleDocId,
  buildTargetKey,
  evaluateDailyNotify,
  evaluateDailyStore,
  evaluateReporterRate,
  isReportsEnabled,
  nextTargetState,
  parseReportInput,
  reportDocId,
  reportTargetId,
  reportWindow,
  sourceFor,
  storedTargetType,
} = require("./moderation-core");
const { formatTaipeiDateTime, maskUid, taipeiDayKey } = require("./notification-fields");
const { buildInboxMessageDoc } = require("./inbox-message-doc");

function firstNonEmptyString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

function isAlreadyExists(error) {
  return error?.code === 6
    || error?.code === "already-exists"
    || /ALREADY_EXISTS/.test(String(error?.message));
}

function categoryLabel(storedType) {
  if (storedType === "user") return "使用者";
  if (storedType === "comment" || storedType === "reply") return "留言";
  if (storedType === "event") return "活動";
  if (storedType === "team") return "俱樂部";
  return "";
}

async function notifySuperAdmins({
  db,
  FieldValue,
  logger,
  nowMs,
  uid,
  originalTargetType,
  outcome,
}) {
  try {
    const snap = await db.collection("users")
      .where("role", "==", "super_admin")
      .limit(REPORT_NOTIFY_QUERY_LIMIT)
      .get();
    const adminDocs = Array.isArray(snap?.docs) ? snap.docs : [];
    if (!adminDocs.length) {
      logger.warn("[submitReport] no super_admin", {
        stage: "notify",
        targetType: originalTargetType,
        uid: maskUid(uid),
        code: null,
      });
      return;
    }

    const noticeOnly = outcome.notify === "notice";
    const messageId = noticeOnly
      ? `rpt_cap_${taipeiDayKey(nowMs)}`
      : `rpt_${String(outcome.targetId).slice(0, 16)}_${outcome.cycle}`;
    const body = noticeOnly
      ? "今日檢舉通知已達上限，請到後台查看"
      : `有新的檢舉待處理：${categoryLabel(outcome.targetType)}`;
    const meta = noticeOnly ? {} : { reportTargetId: outcome.targetId };
    const inboxDoc = buildInboxMessageDoc({
      id: messageId,
      title: "檢舉通知",
      body,
      type: "system",
      typeName: "系統",
      time: formatTaipeiDateTime(nowMs),
      senderName: "系統",
      fromUid: "system",
      actionStatus: null,
      meta,
    }, { createdAt: FieldValue.serverTimestamp() });

    const results = await Promise.allSettled(adminDocs.map(async (adminDoc) => {
      try {
        await db.collection("users").doc(adminDoc.id).collection("inbox").doc(messageId).create(inboxDoc);
        return "written";
      } catch (err) {
        if (isAlreadyExists(err)) return "duplicate";
        throw err;
      }
    }));

    results.forEach((result) => {
      if (result.status !== "rejected") return;
      const err = result.reason;
      logger.warn("[submitReport] inbox write failed", {
        stage: "notify",
        targetType: originalTargetType,
        uid: maskUid(uid),
        code: err && err.code != null ? err.code : null,
      });
    });
  } catch (err) {
    logger.warn("[submitReport] notify failed", {
      stage: "notify",
      targetType: originalTargetType,
      uid: maskUid(uid),
      code: err && err.code != null ? err.code : null,
    });
  }
}

function createSubmitReportHandler({
  db,
  HttpsError,
  FieldValue,
  Timestamp,
  logger = console,
  now = () => Date.now(),
  pmBuildConversationId,
}) {
  return async function submitReportHandler(request) {
    const rawUid = request?.auth?.uid;
    const uid = typeof rawUid === "string" ? rawUid.trim() : "";
    const startedAt = Date.now();
    const requestData = request?.data;

    let result = "INTERNAL";
    let targetType = null;
    let attempts = 0;

    if (requestData && typeof requestData === "object" && !Array.isArray(requestData)) {
      const rawType = requestData.targetType;
      if (typeof rawType === "string" && REPORT_TARGET_TYPES.includes(rawType)) {
        targetType = rawType;
      }
    }

    try {
      if (!uid) {
        result = "UNAUTHENTICATED";
        throw new HttpsError("unauthenticated", "Authentication required");
      }

      // 在第一個 await 前取得，讓同一輪併發呼叫各自帶著呼叫當下的時鐘進入交易。
      const nowMs = Number(now());
      if (!Number.isFinite(nowMs)) {
        result = "INTERNAL";
        throw new HttpsError("internal", "REPORT_FAILED", { code: "REPORT_FAILED" });
      }

      const parsed = parseReportInput(requestData);
      if (!parsed.ok) {
        result = "REPORT_INVALID";
        throw new HttpsError("invalid-argument", "REPORT_INVALID", { code: "REPORT_INVALID" });
      }

      targetType = parsed.value.targetType;
      const { ids, reason, detail } = parsed.value;

      const failTargetNotFound = () => {
        result = "REPORT_TARGET_NOT_FOUND";
        return new HttpsError("not-found", "REPORT_TARGET_NOT_FOUND", {
          code: "REPORT_TARGET_NOT_FOUND",
        });
      };

      let reportedUid = null;

      if (targetType === "user") {
        const snap = await db.collection("users").doc(ids.uid).get();
        if (!snap.exists) throw failTargetNotFound();
        reportedUid = ids.uid;
      } else if (targetType === "pmPeer") {
        const userSnap = await db.collection("users").doc(ids.uid).get();
        if (!userSnap.exists) throw failTargetNotFound();

        let conversationId = null;
        try {
          conversationId = pmBuildConversationId(uid, ids.uid);
        } catch (err) {
          conversationId = null;
        }
        if (typeof conversationId !== "string" || conversationId.length === 0) {
          throw failTargetNotFound();
        }

        const threadSnap = await db.collection("users")
          .doc(uid)
          .collection("pmThreads")
          .doc(conversationId)
          .get();
        if (!threadSnap.exists) throw failTargetNotFound();
        reportedUid = ids.uid;
      } else if (targetType === "comment") {
        const snap = await db.collection("events")
          .doc(ids.eventId)
          .collection("comments")
          .doc(ids.commentId)
          .get();
        if (!snap.exists) throw failTargetNotFound();
        const data = typeof snap.data === "function" ? (snap.data() || {}) : {};
        reportedUid = typeof data.authorUid === "string" ? data.authorUid : null;
      } else if (targetType === "reply") {
        const snap = await db.collection("events")
          .doc(ids.eventId)
          .collection("comments")
          .doc(ids.commentId)
          .collection("replies")
          .doc(ids.replyId)
          .get();
        if (!snap.exists) throw failTargetNotFound();
        const data = typeof snap.data === "function" ? (snap.data() || {}) : {};
        reportedUid = typeof data.authorUid === "string" ? data.authorUid : null;
      } else if (targetType === "event") {
        const snap = await db.collection("events").doc(ids.eventId).get();
        if (!snap.exists) throw failTargetNotFound();
        const data = typeof snap.data === "function" ? (snap.data() || {}) : {};
        reportedUid = firstNonEmptyString(data.creatorUid, data.ownerUid);
      } else if (targetType === "team") {
        const snap = await db.collection("teams").doc(ids.teamId).get();
        if (!snap.exists) throw failTargetNotFound();
        const data = typeof snap.data === "function" ? (snap.data() || {}) : {};
        reportedUid = firstNonEmptyString(data.captainUid, data.creatorUid, data.ownerUid);
      }

      if (reportedUid === uid) {
        result = "REPORT_SELF";
        throw new HttpsError("failed-precondition", "REPORT_SELF", { code: "REPORT_SELF" });
      }

      const targetKey = buildTargetKey(targetType, ids);
      const targetId = reportTargetId(targetKey);
      const window = reportWindow(nowMs);
      const reportId = reportDocId(uid, targetKey, window);

      const configRef = db.collection("moderationConfig").doc("runtime");
      const throttleRef = db.collection("reportThrottle").doc(uid);
      const dailyRef = db.collection("reportThrottle").doc(dailyThrottleDocId(nowMs));
      const reportRef = db.collection("reports").doc(reportId);
      const targetRef = db.collection("reportTargets").doc(targetId);

      const outcome = await db.runTransaction(async (tx) => {
        attempts += 1;
        const snaps = await tx.getAll(configRef, throttleRef, dailyRef, reportRef, targetRef);
        const configSnap = snaps[0];
        const throttleSnap = snaps[1];
        const dailySnap = snaps[2];
        const reportSnap = snaps[3];
        const targetSnap = snaps[4];

        const configData = configSnap.exists && typeof configSnap.data === "function"
          ? configSnap.data()
          : null;
        if (!isReportsEnabled(configData)) {
          return { reject: "paused" };
        }

        if (reportSnap.exists) {
          return { reject: null, deduped: true };
        }

        const throttleData = throttleSnap.exists && typeof throttleSnap.data === "function"
          ? (throttleSnap.data() || {})
          : {};
        const rate = evaluateReporterRate(throttleData.sentAtMs, nowMs);
        if (rate.reject) return { reject: "rate" };

        const dailyData = dailySnap.exists && typeof dailySnap.data === "function"
          ? (dailySnap.data() || {})
          : {};
        const store = evaluateDailyStore(dailyData);
        if (store.reject) return { reject: "rate" };

        const targetRaw = targetSnap.exists && typeof targetSnap.data === "function"
          ? targetSnap.data()
          : null;
        let existingTarget = null;
        if (targetRaw && typeof targetRaw === "object") {
          existingTarget = { ...targetRaw };
          if (targetRaw.firstReportAt && typeof targetRaw.firstReportAt.toMillis === "function") {
            existingTarget.firstReportAtMs = targetRaw.firstReportAt.toMillis();
          } else if (typeof targetRaw.firstReportAtMs === "number") {
            existingTarget.firstReportAtMs = targetRaw.firstReportAtMs;
          }
        }

        const targetState = nextTargetState(existingTarget, { nowMs, reason });
        // 系統過濾先開的項目還沒有檢舉人（count 0）：第一位會員檢舉仍通知一次。
        const firstReporter = existingTarget?.status === "open" && !!existingTarget.autoFilter
          && !(existingTarget.count > 0);
        const notifyEval = evaluateDailyNotify(dailyData, targetState.notify || firstReporter);

        const targetData = { ...targetState.data };
        const lastReportAtMs = targetData.lastReportAtMs;
        const firstReportAtMs = targetData.firstReportAtMs;
        delete targetData.lastReportAtMs;
        delete targetData.firstReportAtMs;

        tx.set(reportRef, {
          targetKey,
          targetType: storedTargetType(targetType),
          source: sourceFor(targetType),
          ids,
          reporterUid: uid,
          reportedUid,
          reason,
          detail,
          cycle: targetState.data.cycle,
          window,
          createdAt: Timestamp.fromMillis(nowMs),
          expireAt: Timestamp.fromMillis(nowMs + REPORT_RETENTION_MS),
        });

        tx.set(targetRef, {
          ...targetData,
          targetKey,
          targetType: storedTargetType(targetType),
          ids,
          reportedUid,
          lastReportAt: Timestamp.fromMillis(lastReportAtMs),
          firstReportAt: Timestamp.fromMillis(firstReportAtMs),
          expireAt: Timestamp.fromMillis(nowMs + REPORT_RETENTION_MS),
          updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });

        tx.set(throttleRef, {
          sentAtMs: rate.sentAtMs,
          expireAt: Timestamp.fromMillis(nowMs + REPORT_THROTTLE_TTL_MS),
        });

        tx.set(dailyRef, {
          stored: store.stored,
          notified: notifyEval.notified,
          capNoticeSent: notifyEval.capNoticeSent,
          expireAt: Timestamp.fromMillis(nowMs + REPORT_DAILY_TTL_MS),
        });

        return {
          reject: null,
          notify: notifyEval.notify,
          targetId,
          cycle: targetState.data.cycle,
          targetType: storedTargetType(targetType),
        };
      });

      if (outcome.reject === "paused") {
        result = "REPORTS_PAUSED";
        throw new HttpsError("failed-precondition", "REPORTS_PAUSED", {
          code: "REPORTS_PAUSED",
        });
      }
      if (outcome.reject === "rate") {
        result = "REPORT_RATE_LIMITED";
        throw new HttpsError("resource-exhausted", "REPORT_RATE_LIMITED", {
          code: "REPORT_RATE_LIMITED",
        });
      }
      if (outcome.deduped) {
        result = "deduped";
        return { ok: true };
      }

      result = "ok";
      if (outcome.notify === "message" || outcome.notify === "notice") {
        await notifySuperAdmins({
          db,
          FieldValue,
          logger,
          nowMs,
          uid,
          originalTargetType: targetType,
          outcome,
        });
      }
      return { ok: true };
    } catch (err) {
      if (err instanceof HttpsError) {
        throw err;
      }
      result = "INTERNAL";
      logger.error("[submitReport] failed", {
        result: "INTERNAL",
        targetType,
        uid: maskUid(uid),
        code: err && err.code != null ? err.code : null,
      });
      throw new HttpsError("internal", "REPORT_FAILED", { code: "REPORT_FAILED" });
    } finally {
      logger.info("[submitReport] done", {
        result,
        targetType,
        uid: maskUid(uid),
        attempts,
        ms: Date.now() - startedAt,
      });
    }
  };
}

function createSubmitReportCallable({ onCall, ...dependencies }) {
  if (typeof onCall !== "function") throw new TypeError("onCall is required");
  return onCall(
    {
      region: "asia-east1",
      timeoutSeconds: 20,
      memory: "256MiB",
      minInstances: 0,
      maxInstances: 5,
    },
    createSubmitReportHandler(dependencies),
  );
}

module.exports = {
  createSubmitReportCallable,
  createSubmitReportHandler,
};
