"use strict";

/**
 * 刪除帳號提醒（W7-10，顧問 §3.1804、§3.1788 第 8 點）。
 * 本檔只判定與組裝站內信文件，不自己讀寫資料庫，由 account-deletion-tick 在交易內寫入。
 */

const { buildInboxMessageDoc } = require("./inbox-message-doc");
const { formatTaipeiDateTime, taipeiDayKey } = require("./notification-fields");
const { getDeadlines, DAY_MS, HOUR_MS, CONFIRMATION_VALID_HOURS } = require("./account-deletion-state");
const { CASE_ID_RE } = require("./account-deletion-config");

const DUTY_FINAL_NOTICE_LEAD_MS = 3 * DAY_MS;

// 賽事庫 asia-main，與 account-deletion-admin.js 確認／續跑核對的白名單同一份，§3.1804 不另立名單
const OWNER_ALLOWLIST_COLLECTION = "cpOwnerConfig";
const OWNER_ALLOWLIST_DOC = "removal";
const OWNER_REMINDER_MAX_RECIPIENTS = 10;
// §3.1788 第 8 點 (c)：第 25 天起每天告警
const DEADLINE_ALERT_FROM_DAY = 25;
const OPEN_STATES = Object.freeze([
  "cooling_off",
  "pending_duties",
  "awaiting_confirmation",
  "executing",
  "manual_review",
]);
const ALERT_LOG_MESSAGES = Object.freeze({
  deadline: "[accountDeletionAlert] deadline",
  confirmation_overdue: "[accountDeletionAlert] confirmation_overdue",
});
const OWNER_REMINDER_COPY = Object.freeze({
  title: "刪除帳號申請提醒",
  body: "案號 {caseId}，第 {dayN} 天，狀態：{state}。請到後台「刪除帳號申請」處理。",
});
const OWNER_DUTY_MANUAL_COPY = Object.freeze({
  title: "刪除帳號申請轉需人工",
  body: "案號 {caseId}，狀態：需人工（職務逾期）。請到後台「刪除帳號申請」處理。",
});
// A2 甲案（顧問 §3.1903）：排程查詢撞上限時，併進當天第一封每日站長提醒；當天沒有提醒可併時另寄一封只有這一行的信
const TICK_LIMIT_COPY = Object.freeze({
  title: "刪除帳號排程提醒",
  line: "排程查詢已達上限（狀態：{states}），部分案件可能延後處理。",
});

const SELF_NOTICES = Object.freeze({
  duty_manual: Object.freeze({
    title: "刪除帳號申請改由站方處理",
    body: "案號 {caseId}。職務移交期限已到，你仍有尚未移交的職務（例如俱樂部主席），申請已改由站方人工處理。你可以先把職務移交出去，或在刪除帳號頁撤回申請。",
  }),
  duty_final: Object.freeze({
    title: "刪除帳號申請仍在等待職務移交",
    body: "案號 {caseId}。申請送出即將滿 30 天，你仍有尚未移交的職務（例如俱樂部主席），申請由站方人工處理中。你可以先把職務移交出去，或在刪除帳號頁撤回申請。",
  }),
});

function buildSelfNotice({ kind, caseId, nowMs, FieldValue }) {
  if (!Object.prototype.hasOwnProperty.call(SELF_NOTICES, kind)) {
    throw new TypeError("buildSelfNotice: unknown kind");
  }
  if (typeof caseId !== "string" || !CASE_ID_RE.test(caseId)) {
    throw new TypeError("buildSelfNotice: invalid caseId");
  }
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    throw new TypeError("buildSelfNotice: invalid nowMs");
  }
  if (!FieldValue || typeof FieldValue.serverTimestamp !== "function") {
    throw new TypeError("buildSelfNotice: missing FieldValue.serverTimestamp");
  }

  const notice = SELF_NOTICES[kind];
  const inboxId = `acctdel_${caseId}_${kind}`;
  const body = notice.body.replace("{caseId}", caseId);
  const doc = buildInboxMessageDoc({
    id: inboxId,
    title: notice.title,
    body,
    type: "system",
    typeName: "系統",
    time: formatTaipeiDateTime(nowMs),
    senderName: "系統",
    fromUid: "system",
    actionStatus: null,
    meta: { caseId },
  }, { createdAt: FieldValue.serverTimestamp() });

  return { inboxId, doc };
}

function isDutyFinalNoticeDue(data, record, nowMs) {
  if (!data || !record) return false;
  if (record.state !== "manual_review" || record.manualFrom !== "pending_duties") {
    return false;
  }
  const deadlines = getDeadlines(record);
  if (deadlines === null) return false;
  if (!(nowMs >= deadlines.completionDeadlineAt - DUTY_FINAL_NOTICE_LEAD_MS)) {
    return false;
  }
  if (typeof data.caseId !== "string" || !CASE_ID_RE.test(data.caseId)) {
    return false;
  }
  if (data.dutyFinalNoticeCaseId === data.caseId) return false;
  return true;
}

function isOwnerDutyManualNoticeDue(data, record) {
  if (!data || !record) return false;
  if (record.state !== "manual_review") return false;
  if (record.manualFrom !== "pending_duties") return false;
  if (typeof data.caseId !== "string" || !CASE_ID_RE.test(data.caseId)) {
    return false;
  }
  if (data.ownerDutyManualNoticeCaseId === data.caseId) return false;
  return true;
}

// 送出當天為第 1 天，與後台清單 dayN 同算法
function computeDayN(requestedAt, nowMs) {
  if (!Number.isSafeInteger(requestedAt) || requestedAt < 0) return null;
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) return null;
  if (nowMs < requestedAt) return null;
  return Math.floor((nowMs - requestedAt) / DAY_MS) + 1;
}

function ownerStateLabel(record) {
  if (!record) return "未知";
  if (record.state === "cooling_off") return "冷靜期";
  if (record.state === "pending_duties") return "待處理職務";
  if (record.state === "awaiting_confirmation") return "待站長確認";
  if (record.state === "executing") return "執行中";
  if (record.state === "manual_review") {
    if (record.manualFrom === "pending_duties") return "需人工（職務逾期）";
    if (record.manualFrom === "executing") return "需人工（執行中斷）";
  }
  return "未知";
}

function isConfirmationOverdue(record, nowMs) {
  if (!record || record.state !== "awaiting_confirmation") return false;
  if (record.summaryIssuedAt === null) return true;
  return nowMs >= record.summaryIssuedAt + CONFIRMATION_VALID_HOURS * HOUR_MS;
}

// 依序 push 各類告警；deadline 固定在 confirmation_overdue 之前
function planOwnerAlertKinds(data, record, nowMs) {
  const kinds = [];
  if (!data || typeof data.caseId !== "string" || !CASE_ID_RE.test(data.caseId)) {
    return kinds;
  }
  if (!record || OPEN_STATES.indexOf(record.state) === -1) return kinds;
  if (getDeadlines(record) === null) return kinds;
  const dayN = computeDayN(record.requestedAt, nowMs);
  if (dayN !== null && dayN >= DEADLINE_ALERT_FROM_DAY) {
    kinds.push("deadline");
  }
  if (isConfirmationOverdue(record, nowMs)) {
    kinds.push("confirmation_overdue");
  }
  return kinds;
}

function ownerReminderKey(caseId, nowMs) {
  return `${caseId}_${taipeiDayKey(nowMs)}`;
}

function isOwnerAlertDue(data, record, nowMs) {
  const kinds = planOwnerAlertKinds(data, record, nowMs);
  if (kinds.length === 0) return false;
  return data.ownerReminderKey !== ownerReminderKey(data.caseId, nowMs);
}

function buildTickLimitLine(stateLabels) {
  const labels = Array.isArray(stateLabels) ? stateLabels.filter((label) => typeof label === "string") : [];
  return TICK_LIMIT_COPY.line.replace("{states}", labels.join("、"));
}

function buildOwnerTickLimitNotice({ line, nowMs, FieldValue }) {
  if (typeof line !== "string" || line.length === 0) {
    throw new TypeError("buildOwnerTickLimitNotice: invalid line");
  }
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    throw new TypeError("buildOwnerTickLimitNotice: invalid nowMs");
  }
  if (!FieldValue || typeof FieldValue.serverTimestamp !== "function") {
    throw new TypeError("buildOwnerTickLimitNotice: missing FieldValue.serverTimestamp");
  }
  const inboxId = `acctdel_tickLimit_${taipeiDayKey(nowMs)}`;
  const doc = buildInboxMessageDoc({
    id: inboxId,
    title: TICK_LIMIT_COPY.title,
    body: line,
    type: "system",
    typeName: "系統",
    time: formatTaipeiDateTime(nowMs),
    senderName: "系統",
    fromUid: "system",
    actionStatus: null,
    meta: null,
  }, { createdAt: FieldValue.serverTimestamp() });
  return { inboxId, doc };
}

function buildOwnerReminder({ caseId, record, nowMs, FieldValue, extraLine }) {
  if (typeof caseId !== "string" || !CASE_ID_RE.test(caseId)) {
    throw new TypeError("buildOwnerReminder: invalid caseId");
  }
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    throw new TypeError("buildOwnerReminder: invalid nowMs");
  }
  if (!FieldValue || typeof FieldValue.serverTimestamp !== "function") {
    throw new TypeError("buildOwnerReminder: missing FieldValue.serverTimestamp");
  }
  if (!record || typeof record !== "object") {
    throw new TypeError("buildOwnerReminder: invalid record");
  }
  const dayN = computeDayN(record.requestedAt, nowMs);
  if (dayN === null) {
    throw new TypeError("buildOwnerReminder: invalid dayN");
  }
  const inboxId = `acctdel_${caseId}_owner_${taipeiDayKey(nowMs)}`;
  const stateLabel = ownerStateLabel(record);
  // 每信只帶案號、第幾天、狀態；不得含被刪者 uid 或名字
  const title = OWNER_REMINDER_COPY.title;
  let body = OWNER_REMINDER_COPY.body
    .replace("{caseId}", caseId)
    .replace("{dayN}", String(dayN))
    .replace("{state}", stateLabel);
  if (typeof extraLine === "string" && extraLine.length > 0) body = `${body}\n${extraLine}`;
  const doc = buildInboxMessageDoc({
    id: inboxId,
    title,
    body,
    type: "system",
    typeName: "系統",
    time: formatTaipeiDateTime(nowMs),
    senderName: "系統",
    fromUid: "system",
    actionStatus: null,
    meta: { caseId },
  }, { createdAt: FieldValue.serverTimestamp() });
  return { inboxId, doc };
}

function buildOwnerDutyManualNotice({ caseId, nowMs, FieldValue }) {
  if (typeof caseId !== "string" || !CASE_ID_RE.test(caseId)) {
    throw new TypeError("buildOwnerDutyManualNotice: invalid caseId");
  }
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    throw new TypeError("buildOwnerDutyManualNotice: invalid nowMs");
  }
  if (!FieldValue || typeof FieldValue.serverTimestamp !== "function") {
    throw new TypeError("buildOwnerDutyManualNotice: missing FieldValue.serverTimestamp");
  }

  const inboxId = `acctdel_${caseId}_owner_duty_manual`;
  const body = OWNER_DUTY_MANUAL_COPY.body.replace("{caseId}", caseId);
  const doc = buildInboxMessageDoc({
    id: inboxId,
    title: OWNER_DUTY_MANUAL_COPY.title,
    body,
    type: "system",
    typeName: "系統",
    time: formatTaipeiDateTime(nowMs),
    senderName: "系統",
    fromUid: "system",
    actionStatus: null,
    meta: { caseId },
  }, { createdAt: FieldValue.serverTimestamp() });

  return { inboxId, doc };
}

async function readOwnerUids(cpDb) {
  try {
    const snap = await cpDb.collection(OWNER_ALLOWLIST_COLLECTION)
      .doc(OWNER_ALLOWLIST_DOC)
      .get();
    if (!snap || snap.exists !== true) return null;
    const data = snap.data() || {};
    if (!Array.isArray(data.uids)) return null;
    const seen = new Set();
    const result = [];
    for (const raw of data.uids) {
      if (typeof raw !== "string") continue;
      if (raw.length < 1 || raw.length > 128) continue;
      if (raw.indexOf("/") !== -1) continue;
      if (seen.has(raw)) continue;
      seen.add(raw);
      result.push(raw);
      if (result.length >= OWNER_REMINDER_MAX_RECIPIENTS) break;
    }
    if (result.length === 0) return null;
    return result;
  } catch (error) {
    return null;
  }
}

module.exports = {
  DUTY_FINAL_NOTICE_LEAD_MS,
  SELF_NOTICES,
  buildSelfNotice,
  isDutyFinalNoticeDue,
  OWNER_ALLOWLIST_COLLECTION,
  OWNER_ALLOWLIST_DOC,
  OWNER_REMINDER_MAX_RECIPIENTS,
  DEADLINE_ALERT_FROM_DAY,
  OPEN_STATES,
  ALERT_LOG_MESSAGES,
  OWNER_REMINDER_COPY,
  OWNER_DUTY_MANUAL_COPY,
  TICK_LIMIT_COPY,
  buildTickLimitLine,
  buildOwnerTickLimitNotice,
  computeDayN,
  ownerStateLabel,
  planOwnerAlertKinds,
  isConfirmationOverdue,
  ownerReminderKey,
  isOwnerAlertDue,
  buildOwnerReminder,
  isOwnerDutyManualNoticeDue,
  buildOwnerDutyManualNotice,
  readOwnerUids,
};
