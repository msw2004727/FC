"use strict";

/**
 * restoreModeratedContent：限最高管理員，把系統隱藏或遮字的留言／回覆從保存的原文寫回；
 * 原文文件換成不含內文的標記（保存期限不變），再次還原回 RESTORE_NO_ORIGINAL。
 * 只在內容仍是系統留下的樣子時寫回；作者已自刪、帳號刪除清掉內容或其他人改過的一律不寫。
 * 文件的建立時間要和原文記錄的相同（同代號重建的文件不寫）；原文沒有記建立時間的也不寫。
 * 回應、log 與稽核不含原文。
 */

const { maskUid } = require("./notification-fields");
const {
  ORIGINALS_COLLECTION, SYSTEM_ACTOR, contentHash, contentPath, sameCreateTime,
} = require("./content-filter-moderation");

const AUDIT_ACTION = "moderation_content_restore";
const TARGET_ID_RE = /^[0-9a-f]{40}$/;

function isUnchangedSinceFilter(contentSnap, original) {
  const content = contentSnap.data();
  if (!sameCreateTime(contentSnap.createTime, original.contentCreateTime)) return false;
  if (content.authorUid !== original.authorUid || !content.authorName) return false;
  if (original.level === 1) {
    return content.deleted === true && content.deletedByUid === SYSTEM_ACTOR
      && content.moderationHidden === true && content.body === "";
  }
  return content.deleted !== true && typeof content.body === "string"
    && contentHash(content.body) === original.maskedHash;
}

function createRestoreModeratedContentHandler({
  db,
  HttpsError,
  FieldValue,
  logger = console,
  now = () => Date.now(),
  getCallerAccessContext,
  writeAuditEntry,
}) {
  const fail = (code, reason) => new HttpsError(code, reason, { code: reason });

  return async function restoreModeratedContentHandler(request) {
    const rawUid = request?.auth?.uid;
    const uid = typeof rawUid === "string" ? rawUid.trim() : "";
    if (!uid) throw fail("unauthenticated", "UNAUTHENTICATED");

    try {
      const access = await getCallerAccessContext(request);
      if (!access || access.role !== "super_admin") throw fail("permission-denied", "RESTORE_FORBIDDEN");

      const data = request?.data;
      const targetId = data?.reportTargetId;
      if (!data || Object.keys(data).some((key) => key !== "reportTargetId")
        || typeof targetId !== "string" || !TARGET_ID_RE.test(targetId)) {
        throw fail("invalid-argument", "RESTORE_INVALID");
      }

      const originalRef = db.collection(ORIGINALS_COLLECTION).doc(targetId);
      const outcome = await db.runTransaction(async (tx) => {
        const originalSnap = await tx.get(originalRef);
        if (!originalSnap.exists) return { reject: ["not-found", "RESTORE_NO_ORIGINAL"] };
        const original = originalSnap.data();
        // 已還原的標記沒有內文；TTL 清除可能晚到：過期的原文視為不存在。
        if (original.restored === true
          || (original.expireAt?.toMillis && original.expireAt.toMillis() <= now())) {
          return { reject: ["not-found", "RESTORE_NO_ORIGINAL"] };
        }
        const contentRef = db.doc(contentPath(original.ids));
        const contentSnap = await tx.get(contentRef);
        const targetRef = db.collection("reportTargets").doc(targetId);
        const targetSnap = await tx.get(targetRef);
        if (!contentSnap.exists || !isUnchangedSinceFilter(contentSnap, original)) {
          return { reject: ["failed-precondition", "RESTORE_CONTENT_CHANGED"] };
        }
        if (original.level === 1) {
          tx.update(contentRef, {
            body: original.body,
            deleted: false,
            deletedByUid: FieldValue.delete(),
            deletedAt: FieldValue.delete(),
            moderationHidden: FieldValue.delete(),
            updatedAt: FieldValue.serverTimestamp(),
          });
        } else {
          tx.update(contentRef, { body: original.body });
        }
        // 整份覆寫：內文與遮字雜湊不留。
        const {
          targetKey, targetType, ids, authorUid, level, contentHash: hash, contentCreateTime, createdAt, expireAt,
        } = original;
        tx.set(originalRef, {
          restored: true, targetKey, targetType, ids, authorUid, level, contentHash: hash, contentCreateTime,
          createdAt, expireAt,
          restoredAt: FieldValue.serverTimestamp(),
        });
        // 待處理項目不自動結案，只記「哪一輪已還原」，由管理員手動結案。
        if (targetSnap.exists) {
          tx.update(targetRef, {
            contentRestoredAt: FieldValue.serverTimestamp(),
            contentRestoredCycle: targetSnap.data().cycle ?? null,
          });
        }
        return { level: original.level };
      });
      if (outcome.reject) throw fail(...outcome.reject);

      // 已寫回；稽核失敗不把成功回報成失敗。
      try {
        await writeAuditEntry({
          actorUid: uid,
          actorRole: access.role,
          action: AUDIT_ACTION,
          targetType: "system",
          targetId: "",
          source: "cloud_function",
          meta: { reportTargetId: targetId, level: outcome.level },
        });
      } catch (_) {
        logger.error("[restoreModeratedContent] audit failed", { uid: maskUid(uid), reportTargetId: targetId });
      }
      return { ok: true };
    } catch (err) {
      if (err instanceof HttpsError) throw err;
      logger.error("[restoreModeratedContent] failed", {
        uid: maskUid(uid),
        code: err && err.code != null ? err.code : null,
      });
      throw fail("internal", "RESTORE_FAILED");
    }
  };
}

function createRestoreModeratedContentCallable({ onCall, ...dependencies }) {
  if (typeof onCall !== "function") throw new TypeError("onCall is required");
  return onCall(
    { region: "asia-east1", timeoutSeconds: 20, memory: "256MiB", minInstances: 0, maxInstances: 2 },
    createRestoreModeratedContentHandler(dependencies),
  );
}

/** 這份內容目前是系統遮字後的樣子，且保存的原文還能還原。 */
function isRestorableMask(contentSnap, originalSnap, nowMs) {
  if (!contentSnap?.exists || !originalSnap?.exists) return false;
  const original = originalSnap.data();
  if (original.level !== 2 || original.restored === true) return false;
  if (original.expireAt?.toMillis && original.expireAt.toMillis() <= nowMs) return false;
  return isUnchangedSinceFilter(contentSnap, original);
}

module.exports = {
  isRestorableMask,
  AUDIT_ACTION,
  createRestoreModeratedContentHandler,
  createRestoreModeratedContentCallable,
};
