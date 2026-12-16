"use strict";

/**
 * 審查帳號示範活動報名（3b 乙 D1；3b-demo-signup 設計書第二節 2.2、2.3，顧問 §3.1749【3】b、d）
 *
 * 用途：3b 乙 D1，審查帳號只能對示範活動 `events/rv-demo-event-0001` 報名／取消；
 * 本檔提供常數、目標判定與交易內第二道檢查。
 *
 * /review-login 路由任何人都到得了，防線是密碼與伺服器。
 *
 * 判斷以**文件路徑**為準（活動讀取有「where id ==」退路，別的文件 `id` 欄位寫成同字串也過不了路徑比對）。
 */

const { REVIEWER_DEMO_HOST_UID } = require("./qa-test-mode-core");
const { REVIEWER_DENIED_MESSAGE } = require("./reviewer-call-guard");

const REVIEWER_DEMO_EVENT_ID = "rv-demo-event-0001";
const REVIEWER_DEMO_EVENT_PATH = `events/${REVIEWER_DEMO_EVENT_ID}`;
const REVIEWER_DEMO_MAX_REGISTRATIONS = 200;
const REVIEWER_DEMO_MIN_LEAD_MS = 30 * 24 * 60 * 60 * 1000;
const REVIEWER_DEMO_RESET_NEEDED = "REVIEWER_DEMO_RESET_NEEDED";
const REVIEWER_DEMO_ALERT_MARK = "[reviewerDemo] alert";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function targetOfRegistration(request) {
  const data = request && request.data;
  if (!isPlainObject(data)) return { targetIsDemo: false };
  if (!Object.prototype.hasOwnProperty.call(data, "eventId")) return { targetIsDemo: false };
  if (typeof data.eventId !== "string") return { targetIsDemo: false };
  return { targetIsDemo: data.eventId === REVIEWER_DEMO_EVENT_ID };
}

function isEmptyDelegatesField(value) {
  return value === undefined || value === null || (Array.isArray(value) && value.length === 0);
}

function evaluateReviewerDemoEvent(input) {
  const { docPath, data, startMs, nowMs, requireLeadMs } = input && typeof input === "object" ? input : {};
  if (docPath !== REVIEWER_DEMO_EVENT_PATH) {
    return { ok: false, code: REVIEWER_DENIED_MESSAGE, reason: "path_mismatch" };
  }
  if (!isPlainObject(data)) {
    return { ok: false, code: REVIEWER_DENIED_MESSAGE, reason: "data_invalid" };
  }
  if (data.id !== REVIEWER_DEMO_EVENT_ID) {
    return { ok: false, code: REVIEWER_DENIED_MESSAGE, reason: "id_mismatch" };
  }
  if (data.reviewerDemo !== true) {
    return { ok: false, code: REVIEWER_DENIED_MESSAGE, reason: "flag_missing" };
  }
  if (data.privateEvent !== true) {
    return { ok: false, code: REVIEWER_DENIED_MESSAGE, reason: "not_private" };
  }
  // §3.1926 A3：主辦須嚴格等於示範主辦 uid（取代原「符合保留 uid 格式即可」）
  if (data.creatorUid !== REVIEWER_DEMO_HOST_UID) {
    return { ok: false, code: REVIEWER_DENIED_MESSAGE, reason: "creator_not_reserved" };
  }
  if (!isEmptyDelegatesField(data.delegateUids) || !isEmptyDelegatesField(data.delegates)) {
    return { ok: false, code: REVIEWER_DENIED_MESSAGE, reason: "has_delegates" };
  }
  if (requireLeadMs !== undefined) {
    const startValid = typeof startMs === "number" && Number.isFinite(startMs);
    const nowValid = typeof nowMs === "number" && Number.isFinite(nowMs);
    const leadValid = typeof requireLeadMs === "number" && Number.isFinite(requireLeadMs);
    if (!startValid || !nowValid || !leadValid || startMs - nowMs < requireLeadMs) {
      return { ok: false, code: REVIEWER_DEMO_RESET_NEEDED, reason: "start_too_soon" };
    }
  }
  return { ok: true };
}

function logAlert(logger, fn, reason, code) {
  try {
    if (logger && typeof logger.error === "function") {
      logger.error(REVIEWER_DEMO_ALERT_MARK, { reviewerAlert: true, fn, reason, code });
    }
  } catch (_) {
    // 記錄器故障不得改變結果
  }
}

function assertReviewerDemoEvent(eventDoc, deps) {
  const { HttpsError, logger, fn, nowMs, startMs, requireLeadMs } =
    deps && typeof deps === "object" ? deps : {};
  const docPath = eventDoc && eventDoc.ref ? eventDoc.ref.path : undefined;
  let data;
  try {
    data = eventDoc && typeof eventDoc.data === "function" ? eventDoc.data() : undefined;
  } catch (_) {
    data = undefined;
  }
  const out = evaluateReviewerDemoEvent({ docPath, data, startMs, nowMs, requireLeadMs });
  if (out.ok) return;

  logAlert(logger, fn, out.reason, out.code);

  if (out.code === REVIEWER_DEMO_RESET_NEEDED) {
    throw new HttpsError("failed-precondition", REVIEWER_DEMO_RESET_NEEDED, REVIEWER_DEMO_RESET_NEEDED);
  }
  throw new HttpsError("permission-denied", REVIEWER_DENIED_MESSAGE);
}

function assertReviewerRegistrationRoom(count, deps) {
  const { HttpsError, logger, fn } = deps && typeof deps === "object" ? deps : {};
  if (!Number.isInteger(count) || count < 0 || count >= REVIEWER_DEMO_MAX_REGISTRATIONS) {
    logAlert(logger, fn, "registrations_full", REVIEWER_DEMO_RESET_NEEDED);
    throw new HttpsError("failed-precondition", REVIEWER_DEMO_RESET_NEEDED, REVIEWER_DEMO_RESET_NEEDED);
  }
}

function denyReviewer(deps, reason) {
  const { HttpsError, logger } = deps && typeof deps === "object" ? deps : {};
  try {
    if (logger && typeof logger.warn === "function") {
      logger.warn("[reviewerDemo] denied", { reason });
    }
  } catch (_) {
    // 記錄器故障不得改變結果
  }
  throw new HttpsError("permission-denied", REVIEWER_DENIED_MESSAGE);
}

function assertReviewerRegisterPayload(data, deps) {
  if (!isPlainObject(data) || !Array.isArray(data.participants) || data.participants.length !== 1) {
    denyReviewer(deps, "participants");
  }
  const first = data.participants[0];
  if (!isPlainObject(first) || first.companionId) {
    denyReviewer(deps, "companion");
  }
  if (data.earlyBirdAccepted === true) {
    denyReviewer(deps, "early_bird");
  }
  if (data.preferredTeamReservationTeamId) {
    denyReviewer(deps, "team_reservation");
  }
}

function assertReviewerCancelPayload(data, deps) {
  if (!isPlainObject(data) || data.reason !== "user_cancel") {
    denyReviewer(deps, "cancel_reason");
  }
}

module.exports = {
  REVIEWER_DEMO_EVENT_ID,
  REVIEWER_DEMO_EVENT_PATH,
  REVIEWER_DEMO_HOST_UID,
  REVIEWER_DEMO_MAX_REGISTRATIONS,
  REVIEWER_DEMO_MIN_LEAD_MS,
  REVIEWER_DEMO_RESET_NEEDED,
  REVIEWER_DEMO_ALERT_MARK,
  targetOfRegistration,
  evaluateReviewerDemoEvent,
  assertReviewerDemoEvent,
  assertReviewerRegistrationRoom,
  assertReviewerRegisterPayload,
  assertReviewerCancelPayload,
  denyReviewer,
};
