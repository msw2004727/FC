"use strict";

/**
 * 刪除帳號功能開關（W2）。
 * 開關只有 Admin SDK 可寫（落在主庫 Rules 全拒 catch-all），讀不到即關（顧問 §3.1736 第 4 點）。
 */

const ACCOUNT_DELETION_REQUESTS = "accountDeletionRequests";
const ACCOUNT_DELETION_CONFIG_COLLECTION = "accountDeletionConfig";
const ACCOUNT_DELETION_CONFIG_DOC = "runtime";
const CASE_ID_RE = /^DR-[0-9]{4}-[2-9A-HJ-NP-Z]{4}$/;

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

module.exports = {
  ACCOUNT_DELETION_REQUESTS,
  ACCOUNT_DELETION_CONFIG_COLLECTION,
  ACCOUNT_DELETION_CONFIG_DOC,
  CASE_ID_RE,
  readAccountDeletionEnabled,
};
