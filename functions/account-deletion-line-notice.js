"use strict";

/**
 * 刪除帳號完成通知（LINE 推播）。
 * 本站 Firebase uid 即 LINE userId，收件人直接使用申請文件 id，不經既有收件人解析與佇列。
 */

const { CASE_ID_RE, readCompletionLineNoticeEnabled } = require("./account-deletion-config");
const { taipeiDayKey } = require("./notification-fields");

const LINE_NOTICE_DAILY_CAP = 50;
const LINE_USER_ID_RE = /^U[0-9a-f]{32}$/;
const LINE_NOTICE_OUTCOMES = Object.freeze({
  SENT: "sent",
  DISABLED: "disabled",
  DAILY_CAP: "daily_cap",
  INVALID_TARGET: "invalid_target",
  NOT_REACHABLE: "not_reachable",
  FAILED: "failed",
});
const LINE_NOTICE_COUNTER_PREFIX = "line-notice-";
const LINE_NOTICE_COUNTER_COLLECTION = "accountDeletionLimits";

function buildCompletionNoticeText(caseId) {
  return [
    "刪除帳號已完成",
    `案號 ${caseId}`,
    "進行中賽事的資料會在賽事結束後自動清除，不再另外通知。",
  ].join("\n");
}

function getPushErrorStatus(err) {
  if (!err) return null;
  const response = err.response;
  const originalError = err.originalError;
  const originalResponse = originalError && originalError.response;
  const candidates = [
    err.statusCode,
    err.status,
    response && response.status,
    originalResponse && originalResponse.status,
    originalError && originalError.status,
  ];
  for (const value of candidates) {
    if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  }
  return null;
}

function classifyPushError(err) {
  const status = getPushErrorStatus(err);
  if (status === 400 || status === 403 || status === 404) {
    return LINE_NOTICE_OUTCOMES.NOT_REACHABLE;
  }
  return LINE_NOTICE_OUTCOMES.FAILED;
}

function createLinePushText({ getMessagingApi, getChannelAccessToken }) {
  return async ({ to, text }) => {
    const MessagingApiClient = (getMessagingApi()).MessagingApiClient;
    const client = new MessagingApiClient({ channelAccessToken: getChannelAccessToken() });
    await client.pushMessage({
      to,
      messages: [{ type: "text", text }],
    });
  };
}

function createDeletionCompletedLineNotifier(deps) {
  const requiredKeys = ["db", "FieldValue", "logger", "now", "pushText"];
  for (const key of requiredKeys) {
    if (deps == null || deps[key] === undefined || deps[key] === null) {
      throw new TypeError(`createDeletionCompletedLineNotifier: missing ${key}`);
    }
  }

  const { db, FieldValue, logger, now, pushText } = deps;
  const {
    SENT,
    DISABLED,
    DAILY_CAP,
    INVALID_TARGET,
    NOT_REACHABLE,
    FAILED,
  } = LINE_NOTICE_OUTCOMES;

  function logSafely(method, ...args) {
    try {
      if (logger && typeof logger[method] === "function") {
        logger[method](...args);
      }
    } catch (err) {
      // logger 自身失敗不得影響通知流程
    }
  }

  function resolveNowMs() {
    const value = typeof now === "function" ? now() : now;
    return value instanceof Date ? value.getTime() : value;
  }

  function counterRefFor(nowMs) {
    const dayKey = taipeiDayKey(nowMs);
    return db
      .collection(LINE_NOTICE_COUNTER_COLLECTION)
      .doc(`${LINE_NOTICE_COUNTER_PREFIX}${dayKey}`);
  }

  async function incrementCounter(field, nowMs, caseId, outcome) {
    try {
      const ref = counterRefFor(nowMs);
      await ref.set({ [field]: FieldValue.increment(1) }, { merge: true });
    } catch (err) {
      logSafely("warn", "[accountDeletionLineNotice] counter update failed", { caseId, outcome });
    }
  }

  return async function notify(input) {
    const payload = input && typeof input === "object" ? input : {};
    const { uid, caseId } = payload;

    try {
      if (typeof caseId !== "string" || !CASE_ID_RE.test(caseId)) {
        const outcome = INVALID_TARGET;
        // 案號不合法時不記原值（避免呼叫端誤傳 uid 進 log）
        logSafely("info", "[accountDeletionLineNotice] result", { caseId: null, outcome });
        return { outcome, delivered: false };
      }

      let enabled = false;
      try {
        enabled = await readCompletionLineNoticeEnabled(db);
      } catch (err) {
        enabled = false;
      }
      if (enabled !== true) {
        const outcome = DISABLED;
        logSafely("info", "[accountDeletionLineNotice] result", { caseId, outcome });
        return { outcome, delivered: false };
      }

      const nowMs = resolveNowMs();

      if (typeof uid !== "string" || !LINE_USER_ID_RE.test(uid)) {
        const outcome = INVALID_TARGET;
        await incrementCounter("invalidTarget", nowMs, caseId, outcome);
        logSafely("info", "[accountDeletionLineNotice] result", { caseId, outcome });
        return { outcome, delivered: false };
      }

      const counterRef = counterRefFor(nowMs);
      let reservedSuccessfully = true;

      try {
        reservedSuccessfully = await db.runTransaction(async (tx) => {
          const snap = await tx.get(counterRef);
          const data = snap && snap.exists === true && typeof snap.data === "function"
            ? snap.data()
            : null;
          const reserved = Number((data && data.reserved) || 0);
          if (reserved >= LINE_NOTICE_DAILY_CAP) return false;
          await tx.set(counterRef, { reserved: FieldValue.increment(1) }, { merge: true });
          return true;
        });
      } catch (err) {
        logSafely("error", "[accountDeletionLineNotice] push failed", {
          caseId,
          status: getPushErrorStatus(err),
        });
        return { outcome: FAILED, delivered: false };
      }

      if (reservedSuccessfully === false) {
        logSafely("warn", "[accountDeletionLineNotice] daily cap", { caseId });
        return { outcome: DAILY_CAP, delivered: false };
      }

      try {
        await pushText({ to: uid, text: buildCompletionNoticeText(caseId) });
      } catch (err) {
        const outcome = classifyPushError(err);
        const status = getPushErrorStatus(err);
        if (outcome === NOT_REACHABLE) {
          await incrementCounter("notReachable", nowMs, caseId, outcome);
          logSafely("info", "[accountDeletionLineNotice] result", { caseId, outcome });
        } else {
          await incrementCounter("failed", nowMs, caseId, outcome);
          logSafely("error", "[accountDeletionLineNotice] push failed", { caseId, status });
        }
        return { outcome, delivered: false };
      }

      await incrementCounter("sent", nowMs, caseId, SENT);
      logSafely("info", "[accountDeletionLineNotice] result", { caseId, outcome: SENT });
      return { outcome: SENT, delivered: true };
    } catch (err) {
      logSafely("error", "[accountDeletionLineNotice] push failed", {
        caseId: typeof caseId === "string" ? caseId : null,
        status: getPushErrorStatus(err),
      });
      return { outcome: FAILED, delivered: false };
    }
  };
}

module.exports = {
  LINE_NOTICE_DAILY_CAP,
  LINE_USER_ID_RE,
  LINE_NOTICE_OUTCOMES,
  LINE_NOTICE_COUNTER_PREFIX,
  buildCompletionNoticeText,
  getPushErrorStatus,
  classifyPushError,
  createLinePushText,
  createDeletionCompletedLineNotifier,
};
