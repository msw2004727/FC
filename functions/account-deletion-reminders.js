"use strict";

/**
 * 刪除帳號提醒（W7-10，顧問 §3.1804、§3.1788 第 8 點）。
 * 本檔只判定與組裝站內信文件，不自己讀寫資料庫，由 account-deletion-tick 在交易內寫入。
 */

const { buildInboxMessageDoc } = require("./inbox-message-doc");
const { formatTaipeiDateTime } = require("./notification-fields");
const { getDeadlines, DAY_MS } = require("./account-deletion-state");
const { CASE_ID_RE } = require("./account-deletion-config");

const DUTY_FINAL_NOTICE_LEAD_MS = 3 * DAY_MS;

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

module.exports = {
  DUTY_FINAL_NOTICE_LEAD_MS,
  SELF_NOTICES,
  buildSelfNotice,
  isDutyFinalNoticeDue,
};
