"use strict";

/**
 * 刪除帳號功能開關（W2）。
 * 開關只有 Admin SDK 可寫（落在主庫 Rules 全拒 catch-all），讀不到即關（顧問 §3.1736 第 4 點）。
 */

const ACCOUNT_DELETION_REQUESTS = "accountDeletionRequests";
const ACCOUNT_DELETION_CONFIG_COLLECTION = "accountDeletionConfig";
const ACCOUNT_DELETION_CONFIG_DOC = "runtime";
const CASE_ID_RE = /^DR-[0-9]{4}-[2-9A-HJ-NP-Z]{4}$/;
// 完成通知 LINE 推播的獨立開關（顧問 §3.1759）：只管這一種事件，與 enabled 無關；讀不到即關。其他 LINE 通知不受影響。
const COMPLETION_LINE_NOTICE_FLAG = "completionLineNoticeEnabled";
// 送出申請 LINE 通知的獨立開關（顧問 §3.1886 第一點，站長已同意）：預設開，只有明確設成 false 才關；讀取失敗視為關。
const SUBMIT_LINE_NOTICE_FLAG = "submitLineNoticeEnabled";
// 本人撤回 LINE 通知的獨立開關（顧問 §3.1889 補）：規則同送出通知；獨立是為了 LINE 額度吃緊時可只關其中一種。
const WITHDRAW_LINE_NOTICE_FLAG = "withdrawLineNoticeEnabled";

async function readAccountDeletionEnabled(db) {
  try {
    const snap = await db.collection(ACCOUNT_DELETION_CONFIG_COLLECTION).doc(ACCOUNT_DELETION_CONFIG_DOC).get();
    if (!snap || snap.exists !== true) return false;
    const data = snap.data();
    return Boolean(data && data.enabled === true);
  } catch (err) {
    return false;
  }
}

async function readCompletionLineNoticeEnabled(db) {
  try {
    const snap = await db.collection(ACCOUNT_DELETION_CONFIG_COLLECTION).doc(ACCOUNT_DELETION_CONFIG_DOC).get();
    if (!snap || snap.exists !== true) return false;
    const data = snap.data();
    return Boolean(data && data[COMPLETION_LINE_NOTICE_FLAG] === true);
  } catch (err) {
    return false;
  }
}

// 預設開的通知開關：只有明確設成 false 才關；讀取失敗視為關
async function readDefaultOnFlag(db, flag) {
  try {
    const snap = await db.collection(ACCOUNT_DELETION_CONFIG_COLLECTION).doc(ACCOUNT_DELETION_CONFIG_DOC).get();
    if (!snap || snap.exists !== true) return true;
    const data = snap.data();
    return !(data && data[flag] === false);
  } catch (err) {
    return false;
  }
}

function readSubmitLineNoticeEnabled(db) {
  return readDefaultOnFlag(db, SUBMIT_LINE_NOTICE_FLAG);
}

function readWithdrawLineNoticeEnabled(db) {
  return readDefaultOnFlag(db, WITHDRAW_LINE_NOTICE_FLAG);
}

module.exports = {
  ACCOUNT_DELETION_REQUESTS,
  ACCOUNT_DELETION_CONFIG_COLLECTION,
  ACCOUNT_DELETION_CONFIG_DOC,
  CASE_ID_RE,
  COMPLETION_LINE_NOTICE_FLAG,
  SUBMIT_LINE_NOTICE_FLAG,
  WITHDRAW_LINE_NOTICE_FLAG,
  readAccountDeletionEnabled,
  readCompletionLineNoticeEnabled,
  readSubmitLineNoticeEnabled,
  readWithdrawLineNoticeEnabled,
};
