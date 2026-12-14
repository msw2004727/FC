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

module.exports = {
  ACCOUNT_DELETION_REQUESTS,
  ACCOUNT_DELETION_CONFIG_COLLECTION,
  ACCOUNT_DELETION_CONFIG_DOC,
  CASE_ID_RE,
  COMPLETION_LINE_NOTICE_FLAG,
  readAccountDeletionEnabled,
  readCompletionLineNoticeEnabled,
};
