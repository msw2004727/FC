"use strict";

/**
 * 會員主頭像（Callable commitMainIdentityAvatar）。目前只給 Apple 會員用。
 *
 * 前端先把圖放到 images/users/{uid}/identities/main/avatar_{13 位毫秒}，再呼叫本支：
 * 後端核對身分、帳號狀態與檔案後寫 users/{uid}.pictureUrl，寫成功之後才清舊檔。
 *
 * 請求只收兩種形狀：{ clear: true }，或 { avatarUrl, avatarStoragePath, avatarStorageBucket }。
 * 回應：{ success: true, avatarUrl }（清除時為空字串）。
 * 錯誤 details.code：UNAUTHENTICATED、AVATAR_FORBIDDEN、AVATAR_INVALID、AVATAR_FILE_INVALID、AVATAR_FAILED。
 * 紀錄不寫網址與檔案路徑，會員代號一律遮罩。
 */

const { AUTH_SOURCES_COLLECTION, AUTH_SOURCE_APPLE, isAppleMember } = require("./auth-source");
const { isDeletionOpenOrRunning } = require("./ios-push-device");
const { bucketNames } = require("./account-deletion-locations");
const { maskUid } = require("./notification-fields");

const LOG = "[commitMainIdentityAvatar]";
const MAX_URL_LENGTH = 500; // 私訊頭像只留前 500 字，更長會變成壞網址
const MAX_BYTES = 2 * 1024 * 1024;
const ORPHAN_AGE_MS = 60 * 60 * 1000; // 上傳後還沒提交的檔，超過這個時間才清
const CONTENT_TYPES = Object.freeze(["image/jpeg", "image/png", "image/webp"]);
const FILE_NAME_RE = /^avatar_[0-9]{13}$/;
const URL_QUERY_RE = /^(?:alt|token)=[A-Za-z0-9._-]+(?:&(?:alt|token)=[A-Za-z0-9._-]+)*$/;
const COMMIT_KEYS = "avatarStorageBucket,avatarStoragePath,avatarUrl";

const mainAvatarPrefix = (uid) => `images/users/${uid}/identities/main/`;

// 可用的桶與刪除帳號位置表同一份；專案代號讀不到時丟錯
function mainAvatarBuckets() {
  return bucketNames(process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT || "");
}

/** 純函式：回 { clear: true } 或三欄；形狀或內容不符回 null。 */
function parseMainAvatarCommit(data, uid, buckets) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const keys = Object.keys(data).sort().join(",");
  if (keys === "clear") return data.clear === true ? { clear: true } : null;
  if (keys !== COMMIT_KEYS) return null;

  const { avatarUrl, avatarStoragePath, avatarStorageBucket } = data;
  if (typeof avatarUrl !== "string" || typeof avatarStoragePath !== "string") return null;
  if (!buckets.includes(avatarStorageBucket)) return null;

  const prefix = mainAvatarPrefix(uid);
  if (!avatarStoragePath.startsWith(prefix)) return null;
  if (!FILE_NAME_RE.test(avatarStoragePath.slice(prefix.length))) return null;

  if (avatarUrl.length > MAX_URL_LENGTH) return null;
  const head = `https://firebasestorage.googleapis.com/v0/b/${avatarStorageBucket}/o/`
    + `${encodeURIComponent(avatarStoragePath)}?`;
  if (!avatarUrl.startsWith(head) || !URL_QUERY_RE.test(avatarUrl.slice(head.length))) return null;

  return { avatarUrl, avatarStoragePath, avatarStorageBucket };
}

function decodedUrl(url) {
  try {
    return decodeURIComponent(url);
  } catch (_) {
    return url;
  }
}

/**
 * 清掉本人主頭像資料夾裡用不到的檔；不丟錯，回 { failed: 筆數 }。
 * 現用檔（users/{uid}.pictureUrl 指到的）一律不刪；其餘符合任一條才刪：
 * all 為真、是 previousUrl 指的檔、建立超過 1 小時。
 */
async function cleanupMainAvatars({
  db, getStorageAdmin, logger, uid, previousUrl = "", all = false, now = Date.now,
}) {
  let failed = 0;
  const note = (stage, error) => {
    failed += 1;
    logger.warn(`${LOG} cleanup failed`, { uid: maskUid(uid), stage, code: error?.code ?? null });
  };
  try {
    const snap = await db.collection("users").doc(uid).get();
    const current = decodedUrl(String((snap.exists && snap.data()?.pictureUrl) || ""));
    const previous = decodedUrl(String(previousUrl || ""));
    const storage = getStorageAdmin();
    const prefix = mainAvatarPrefix(uid);
    for (const bucketName of mainAvatarBuckets()) {
      try {
        const [files] = await storage.bucket(bucketName).getFiles({ prefix });
        for (const file of files) {
          if (current.includes(file.name)) continue;
          const replaced = previous.includes(`/b/${bucketName}/o/${file.name}?`);
          const stale = now() - Date.parse(file.metadata?.timeCreated) > ORPHAN_AGE_MS;
          if (!all && !replaced && !stale) continue;
          try {
            await file.delete({ ignoreNotFound: true });
          } catch (error) {
            note("delete", error);
          }
        }
      } catch (error) {
        note("list", error);
      }
    }
  } catch (error) {
    note("prepare", error);
  }
  return { failed };
}

function createMainIdentityAvatarHandler({
  db, FieldValue, HttpsError, logger, authAdmin, getStorageAdmin, now = Date.now,
}) {
  const fail = (status, code) => new HttpsError(status, code, { code });
  const forbidden = () => fail("permission-denied", "AVATAR_FORBIDDEN");
  const badFile = () => fail("failed-precondition", "AVATAR_FILE_INVALID");

  async function assertAuthUserActive(uid) {
    let record;
    try {
      record = await authAdmin.getUser(uid);
    } catch (error) {
      if (error?.code === "auth/user-not-found") throw forbidden();
      throw error;
    }
    if (!record || record.disabled === true) throw forbidden();
  }

  async function assertFileUsable(commit) {
    const file = getStorageAdmin().bucket(commit.avatarStorageBucket).file(commit.avatarStoragePath);
    let metadata;
    try {
      [metadata] = await file.getMetadata();
    } catch (error) {
      if (error?.code === 404 || error?.code === "404") throw badFile();
      throw error;
    }
    const size = Number(metadata?.size);
    if (!CONTENT_TYPES.includes(metadata?.contentType) || !(size >= 1 && size <= MAX_BYTES)) throw badFile();
  }

  // 回傳被換掉的舊網址
  async function writePicture(uid, pictureUrl) {
    const userRef = db.collection("users").doc(uid);
    const requestRef = db.collection("accountDeletionRequests").doc(uid);
    const sourceRef = db.collection(AUTH_SOURCES_COLLECTION).doc(uid);
    return db.runTransaction(async (tx) => {
      const [userSnap, requestSnap, sourceSnap] = await tx.getAll(userRef, requestRef, sourceRef);
      if (!userSnap.exists) throw forbidden();
      const user = userSnap.data() || {};
      if (!sourceSnap.exists || sourceSnap.data()?.provider !== AUTH_SOURCE_APPLE) throw forbidden();
      if (isDeletionOpenOrRunning(user, requestSnap.exists ? requestSnap.data() || {} : null)) throw forbidden();
      // 重送同一筆不重寫；還留著舊的 photoURL 時照寫，一併移除
      if (user.pictureUrl === pictureUrl && user.photoURL === undefined) return "";
      tx.update(userRef, {
        pictureUrl,
        photoURL: FieldValue.delete(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      return user.pictureUrl === pictureUrl ? "" : String(user.pictureUrl || "");
    });
  }

  return async function commitMainIdentityAvatar(request) {
    const uid = request.auth?.uid;
    if (!uid) throw fail("unauthenticated", "UNAUTHENTICATED");

    try {
      const data = request.data;
      // 清除不看桶；只有設定頭像時才需要桶清單
      const buckets = data && typeof data === "object" && "avatarUrl" in data ? mainAvatarBuckets() : [];
      const commit = parseMainAvatarCommit(data, uid, buckets);
      if (!commit) throw fail("invalid-argument", "AVATAR_INVALID");

      if (!(await isAppleMember(db, uid))) throw forbidden();
      await assertAuthUserActive(uid);
      if (!commit.clear) await assertFileUsable(commit);

      const avatarUrl = commit.clear ? "" : commit.avatarUrl;
      const previousUrl = await writePicture(uid, avatarUrl);
      // 寫入已完成；清舊檔失敗只記錄，不影響結果
      await cleanupMainAvatars({ db, getStorageAdmin, logger, uid, previousUrl, now });
      return { success: true, avatarUrl };
    } catch (error) {
      if (error instanceof HttpsError) throw error;
      logger.error(`${LOG} failed`, { uid: maskUid(uid), code: error?.code ?? null });
      throw fail("internal", "AVATAR_FAILED");
    }
  };
}

module.exports = {
  MAX_URL_LENGTH,
  MAX_BYTES,
  ORPHAN_AGE_MS,
  CONTENT_TYPES,
  mainAvatarPrefix,
  mainAvatarBuckets,
  parseMainAvatarCommit,
  cleanupMainAvatars,
  createMainIdentityAvatarHandler,
};
