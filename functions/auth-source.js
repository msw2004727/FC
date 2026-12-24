"use strict";

/**
 * 會員登入來源（authSources/{會員代號}）。只讀；只有 Admin SDK 讀寫，前端一律拒絕（firestore.rules 檔尾預設拒絕）。
 * provider === "apple" 表示由 Apple 建立、沒有 LINE 帳號。不快取。
 */

const { maskUid } = require("./notification-fields");

const AUTH_SOURCES_COLLECTION = "authSources";
const AUTH_SOURCE_APPLE = "apple";
const MEMBER_UID_RE = /^U[0-9a-f]{32}$/;

// 嚴格版：讀取失敗會丟錯。登入、權限判斷用這支，不可自行改成放行。
async function isAppleMember(db, uid) {
  if (typeof uid !== "string" || !MEMBER_UID_RE.test(uid)) return false;
  const snap = await db.collection(AUTH_SOURCES_COLLECTION).doc(uid).get();
  if (!snap || snap.exists !== true) return false;
  const data = snap.data();
  return Boolean(data) && data.provider === AUTH_SOURCE_APPLE;
}

// 只給「要不要發 LINE」用：讀不到就當成 LINE 會員照發。
async function shouldSkipLineForAppleMember({ db, uid, logger, entry }) {
  try {
    return await isAppleMember(db, uid);
  } catch (err) {
    try {
      logger.warn("[authSource] read failed, LINE allowed", {
        entry, uid: maskUid(uid), code: err?.code ?? null,
      });
    } catch (_) { /* 記錄失敗不影響發送 */ }
    return false;
  }
}

module.exports = {
  AUTH_SOURCES_COLLECTION,
  AUTH_SOURCE_APPLE,
  MEMBER_UID_RE,
  isAppleMember,
  shouldSkipLineForAppleMember,
};
