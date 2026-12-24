"use strict";

/**
 * 刪除帳號完成通知（LINE 推播）。
 * 本站 Firebase uid 即 LINE userId，收件人直接使用申請文件 id，不經既有收件人解析與佇列。
 */

const {
  CASE_ID_RE,
  readCompletionLineNoticeEnabled,
  readSubmitLineNoticeEnabled,
  readWithdrawLineNoticeEnabled,
} = require("./account-deletion-config");
const { taipeiDayKey } = require("./notification-fields");
const { shouldSkipLineForAppleMember } = require("./auth-source");

const LINE_NOTICE_DAILY_CAP = 50;
const LINE_USER_ID_RE = /^U[0-9a-f]{32}$/;
const LINE_NOTICE_OUTCOMES = Object.freeze({
  SENT: "sent",
  DISABLED: "disabled",
  DAILY_CAP: "daily_cap",
  INVALID_TARGET: "invalid_target",
  NOT_REACHABLE: "not_reachable",
  FAILED: "failed",
  APPLE_MEMBER: "apple_member",
});
const LINE_NOTICE_COUNTER_PREFIX = "line-notice-";
const LINE_NOTICE_COUNTER_COLLECTION = "accountDeletionLimits";
// 本人 Callable 內同步推播的逾時（顧問 §3.1889 第 1 點）；排程用的完成通知不套用
const SUBMIT_PUSH_TIMEOUT_MS = 5000;

function buildCompletionNoticeText(caseId) {
  return [
    "刪除帳號已完成",
    `案號 ${caseId}`,
    "進行中賽事的資料會在賽事結束後自動處理，不再另外通知。",
  ].join("\n");
}

// 送出申請通知文字（顧問 §3.1886 第一點，§3.1889 補定稿）。
// {days} 由冷靜期天數（account-deletion-state COOLING_OFF_DAYS）代入，不寫死。
const SUBMITTED_NOTICE_TEMPLATE = "已收到你的刪除帳號申請，{days} 天後開始處理；"
  + "如果不是你本人操作，請立刻到 App 撤回，並私訊 @toosterx";
// 本人撤回通知文字（顧問 §3.1889 補，站長已同意）
const WITHDRAWN_NOTICE_TEXT = "已撤回你的刪除帳號申請，帳號照常使用。"
  + "如果不是你本人操作，請立刻私訊 @toosterx";

function buildSubmittedNoticeText(caseId, coolingOffDays) {
  return [
    SUBMITTED_NOTICE_TEMPLATE.replace("{days}", String(coolingOffDays)),
    `案號 ${caseId}`,
  ].join("\n");
}

function buildWithdrawnNoticeText(caseId) {
  return [WITHDRAWN_NOTICE_TEXT, `案號 ${caseId}`].join("\n");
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
    APPLE_MEMBER,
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

      // 沒有 LINE 的會員：在保留每日額度之前略過，不寫計數文件
      if (await shouldSkipLineForAppleMember({ db, uid, logger, entry: "deletion_completed" })) {
        logSafely("info", "[accountDeletionLineNotice] result", { caseId, outcome: APPLE_MEMBER });
        return { outcome: APPLE_MEMBER, delivered: false };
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

/**
 * 本人 Callable 內的 LINE 通知（送出申請 §3.1886 第一點、本人撤回 §3.1889 補）：同完成通知直接推播給本人（uid 即 LINE userId），
 * 不經 linePushQueue 與收件人解析，所以送出時清除本人待送佇列、以及收件人解析遇 accountDeletionPending 略過的守衛都不會攔到它。
 * 不另設每日計數：只在新建案件／撤回成立時各發一次，次數已受送出的每人限流與每日上限約束。永不丟錯；log 只記 caseId 與結果。
 * buildText(payload) 回 null 表示參數不合法（算 FAILED）。
 */
function createSelfLineNotifier(deps, { name, label, readEnabled, buildText }) {
  for (const key of ["db", "logger", "pushText"]) {
    if (deps == null || deps[key] === undefined || deps[key] === null) {
      throw new TypeError(`${name}: missing ${key}`);
    }
  }
  const { db, logger, pushText } = deps;
  const { SENT, DISABLED, INVALID_TARGET, NOT_REACHABLE, FAILED, APPLE_MEMBER } = LINE_NOTICE_OUTCOMES;
  const LABEL = label;

  function logSafely(method, ...args) {
    try {
      if (logger && typeof logger[method] === "function") logger[method](...args);
    } catch (err) {
      // logger 自身失敗不得影響通知流程
    }
  }

  return async function notify(input) {
    const payload = input && typeof input === "object" ? input : {};
    const { uid, caseId } = payload;
    try {
      if (typeof caseId !== "string" || !CASE_ID_RE.test(caseId)) {
        logSafely("info", `${LABEL} result`, { caseId: null, outcome: INVALID_TARGET });
        return { outcome: INVALID_TARGET, delivered: false };
      }
      const enabled = await readEnabled(db);
      if (enabled !== true) {
        logSafely("info", `${LABEL} result`, { caseId, outcome: DISABLED });
        return { outcome: DISABLED, delivered: false };
      }
      if (typeof uid !== "string" || !LINE_USER_ID_RE.test(uid)) {
        logSafely("info", `${LABEL} result`, { caseId, outcome: INVALID_TARGET });
        return { outcome: INVALID_TARGET, delivered: false };
      }
      if (await shouldSkipLineForAppleMember({ db, uid, logger, entry: "deletion_self" })) {
        logSafely("info", `${LABEL} result`, { caseId, outcome: APPLE_MEMBER });
        return { outcome: APPLE_MEMBER, delivered: false };
      }
      const text = buildText(payload);
      if (typeof text !== "string") {
        logSafely("error", `${LABEL} push failed`, { caseId, status: null });
        return { outcome: FAILED, delivered: false };
      }
      // 5 秒逾時（顧問 §3.1889 第 1 點）：LINE 不回應時不拖住 Callable；逾時一律算 FAILED，log 只記 caseId
      let timer = null;
      const timedOut = {};
      try {
        const result = await Promise.race([
          pushText({ to: uid, text }),
          new Promise((resolve) => { timer = setTimeout(() => resolve(timedOut), SUBMIT_PUSH_TIMEOUT_MS); }),
        ]);
        if (result === timedOut) {
          logSafely("error", `${LABEL} push timeout`, { caseId });
          return { outcome: FAILED, delivered: false };
        }
      } catch (err) {
        const outcome = classifyPushError(err);
        if (outcome === NOT_REACHABLE) {
          logSafely("info", `${LABEL} result`, { caseId, outcome });
        } else {
          logSafely("error", `${LABEL} push failed`, { caseId, status: getPushErrorStatus(err) });
        }
        return { outcome, delivered: false };
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
      logSafely("info", `${LABEL} result`, { caseId, outcome: SENT });
      return { outcome: SENT, delivered: true };
    } catch (err) {
      logSafely("error", `${LABEL} push failed`, {
        caseId: typeof caseId === "string" && CASE_ID_RE.test(caseId) ? caseId : null,
        status: getPushErrorStatus(err),
      });
      return { outcome: FAILED, delivered: false };
    }
  };
}

function createDeletionSubmittedLineNotifier(deps) {
  return createSelfLineNotifier(deps, {
    name: "createDeletionSubmittedLineNotifier",
    label: "[accountDeletionSubmitLineNotice]",
    readEnabled: readSubmitLineNoticeEnabled,
    buildText: ({ caseId, coolingOffDays }) => (Number.isSafeInteger(coolingOffDays) && coolingOffDays > 0
      ? buildSubmittedNoticeText(caseId, coolingOffDays)
      : null),
  });
}

// 本人撤回成立時通知（§3.1889 補）；站長取消不走這裡
function createDeletionWithdrawnLineNotifier(deps) {
  return createSelfLineNotifier(deps, {
    name: "createDeletionWithdrawnLineNotifier",
    label: "[accountDeletionWithdrawLineNotice]",
    readEnabled: readWithdrawLineNoticeEnabled,
    buildText: ({ caseId }) => buildWithdrawnNoticeText(caseId),
  });
}

module.exports = {
  LINE_NOTICE_DAILY_CAP,
  LINE_USER_ID_RE,
  LINE_NOTICE_OUTCOMES,
  LINE_NOTICE_COUNTER_PREFIX,
  SUBMITTED_NOTICE_TEMPLATE,
  WITHDRAWN_NOTICE_TEXT,
  SUBMIT_PUSH_TIMEOUT_MS,
  buildCompletionNoticeText,
  buildSubmittedNoticeText,
  buildWithdrawnNoticeText,
  createDeletionSubmittedLineNotifier,
  createDeletionWithdrawnLineNotifier,
  getPushErrorStatus,
  classifyPushError,
  createLinePushText,
  createDeletionCompletedLineNotifier,
};
