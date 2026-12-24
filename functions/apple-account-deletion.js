"use strict";

// 刪除帳號裡 Apple 會員多出的兩件事：撤銷 Apple 授權、讀出最後一筆交易要刪的文件。
// 紀錄只有案號與固定代碼。

const { decryptRefreshToken } = require("./apple-refresh-token-crypto");
const { parseAppleSigninKey, createAppleTokenClient } = require("./apple-token-client");
const { AUTH_SOURCES_COLLECTION } = require("./auth-source");

const APPLE_IDENTITIES_COLLECTION = "appleIdentities";
const DELETION_REVOKE_TIMEOUT_MS = 5000;
const MAX_REVOKE_FAILURES = 5;

function codedError(code) {
  const error = new Error("apple account deletion failed");
  error.code = code;
  return error;
}

function identitiesOf(db, uid) {
  return db.collection(APPLE_IDENTITIES_COLLECTION).where("uid", "==", uid);
}

function note(logger, level, caseId, outcome) {
  try {
    logger[level]("[appleAccountDeletion]", { caseId, outcome });
  } catch (_) {
    /* 紀錄失敗不影響刪除 */
  }
}

/**
 * 回傳 async ({ uid, caseId }) => { done, reads, writes }。
 * 一次呼叫代表一輪：每份對照最多撤銷一次、失敗次數最多加 1。done:false 時呼叫端回報「本輪未完成」，不可丟錯。
 * 沒有對照（LINE 會員）時不讀密鑰、不連 Apple。
 */
function createAppleRevocationStep({ db, getSigninKey, getKeyring, fetchImpl, logger = console, now = Date.now }) {
  if (!db || typeof db.collection !== "function") throw new TypeError("Firestore is required");
  for (const [name, value] of Object.entries({ getSigninKey, getKeyring, fetchImpl })) {
    if (typeof value !== "function") throw new TypeError(`${name} is required`);
  }

  // 兩把密鑰都要讀得到且格式正確；否則回 null，算這次撤銷失敗（不可當成解不開而直接略過）。
  async function loadKeys() {
    try {
      const signinKey = parseAppleSigninKey(await getSigninKey());
      const keyring = await getKeyring();
      if (!keyring) return null;
      return { keyring, client: createAppleTokenClient({ fetchImpl, signinKey, now }) };
    } catch (_) {
      return null;
    }
  }

  return async function revokeAppleAuthorizations({ uid, caseId }) {
    let found;
    try {
      found = await identitiesOf(db, uid).get();
    } catch (_) {
      throw codedError("apple_identity_read_failed");
    }
    if (found.empty) return { done: true, reads: 1, writes: 0 };

    const keys = await loadKeys();
    let writes = 0;
    let waiting = false;

    for (const doc of found.docs) {
      const data = doc.data() || {};
      if (typeof data.refreshTokenEnc !== "string" || !data.refreshTokenEnc) {
        note(logger, "warn", caseId, "apple_revoke_skipped");
        continue;
      }

      if (keys) {
        let refreshToken;
        try {
          refreshToken = decryptRefreshToken({
            refreshTokenEnc: data.refreshTokenEnc,
            keyVersion: data.keyVersion,
            identityDocId: doc.id,
            keyring: keys.keyring,
          });
        } catch (_) {
          // 密鑰沒問題但解不開：重試也不會好。
          note(logger, "warn", caseId, "apple_revoke_skipped");
          continue;
        }
        if (await keys.client.revoke(refreshToken, DELETION_REVOKE_TIMEOUT_MS)) continue;
      }

      const failures = (Number.isSafeInteger(data.revokeFailures) && data.revokeFailures > 0
        ? data.revokeFailures
        : 0) + 1;
      try {
        await doc.ref.update({ revokeFailures: failures });
      } catch (_) {
        throw codedError("apple_revoke_state_failed");
      }
      writes += 1;
      if (failures < MAX_REVOKE_FAILURES) waiting = true;
      else note(logger, "error", caseId, "apple_revoke_failed");
    }

    return { done: !waiting, reads: found.docs.length, writes };
  };
}

/**
 * 放在收尾交易的讀取階段：回傳要和收據、申請文件同一筆刪除的文件參照。
 * 查詢失敗直接往外丟，讓整筆不寫。authSources 不存在也照列。
 */
async function readAppleDeletionRefs(tx, { db, uid, caseId, logger = console }) {
  const found = await tx.get(identitiesOf(db, uid));
  if (found.docs.length > 1) note(logger, "warn", caseId, "apple_identity_multiple");
  return [...found.docs.map(doc => doc.ref), db.collection(AUTH_SOURCES_COLLECTION).doc(uid)];
}

module.exports = {
  APPLE_IDENTITIES_COLLECTION,
  DELETION_REVOKE_TIMEOUT_MS,
  MAX_REVOKE_FAILURES,
  createAppleRevocationStep,
  readAppleDeletionRefs,
};
