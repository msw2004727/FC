"use strict";

/**
 * resetReportedProfile：依一筆待處理的使用者檢舉，把被檢舉的 Apple 會員暱稱改為預設值、清掉主頭像並刪檔。
 * 對象只從檢舉紀錄讀，請求只收 { reportTargetId }。需要 admin.reports.resolve，層級規則同後台停權。
 * 回應 { ok: true, filesDeleted }。錯誤 details.code：UNAUTHENTICATED、REPORT_FORBIDDEN、REPORT_INVALID、
 * REPORT_TARGET_NOT_FOUND、REPORT_ALREADY_RESOLVED、RESET_NOT_ALLOWED、RESET_FAILED。
 * 不自動結案。稽核只記操作者、時間與 reportTargetId；紀錄與稽核不含原暱稱、原圖網址，會員代號一律遮罩。
 */

const { decideAdminManageUser } = require("./admin-user-authz");
const { AUTH_SOURCES_COLLECTION, AUTH_SOURCE_APPLE, MEMBER_UID_RE } = require("./auth-source");
const { isDeletionRunning } = require("./ios-app-consent");
const { cleanupMainAvatars } = require("./main-identity-avatar");
const { maskUid } = require("./notification-fields");
const { createRoleGraphLoader } = require("./role-hierarchy");

const LOG = "[resetReportedProfile]";
const AUDIT_ACTION = "moderation_profile_reset";
const RESET_PERMISSION = "admin.reports.resolve";
const RESET_DISPLAY_NAME = "新會員";
const TARGET_ID_RE = /^[0-9a-f]{40}$/;

function createResetReportedProfileHandler({
  db,
  HttpsError,
  FieldValue,
  logger = console,
  getCallerAccessContext,
  writeAuditEntry,
  getStorageAdmin,
  builtinLevels,
}) {
  const fail = (status, code) => new HttpsError(status, code, { code });
  const notAllowed = ["failed-precondition", "RESET_NOT_ALLOWED"];
  const loadRoleGraph = createRoleGraphLoader({ db });

  // 對象、狀態與層級全部在同一筆交易裡判斷；讀取失敗整筆丟錯。
  function resetInTransaction({ access, callerUid, reportTargetId, roleGraph }) {
    const targetRef = db.collection("reportTargets").doc(reportTargetId);
    return db.runTransaction(async (tx) => {
      const targetSnap = await tx.get(targetRef);
      if (!targetSnap.exists) return { reject: ["not-found", "REPORT_TARGET_NOT_FOUND"] };
      const target = targetSnap.data() || {};
      if (target.targetType !== "user") return { reject: notAllowed };
      if (target.status !== "open") return { reject: ["failed-precondition", "REPORT_ALREADY_RESOLVED"] };
      const uid = target.reportedUid;
      // 代號格式不符就不拿去組文件路徑與資料夾前綴
      if (typeof uid !== "string" || !MEMBER_UID_RE.test(uid)) return { reject: notAllowed };

      const userRef = db.collection("users").doc(uid);
      const [userSnap, sourceSnap, requestSnap] = await tx.getAll(
        userRef,
        db.collection(AUTH_SOURCES_COLLECTION).doc(uid),
        db.collection("accountDeletionRequests").doc(uid),
      );
      if (!userSnap.exists) return { reject: notAllowed };
      const user = userSnap.data() || {};
      // 冷靜期內內容還看得到，可以重設；開始執行刪除後不再寫入
      if (isDeletionRunning(user, requestSnap.exists ? requestSnap.data() : null)) return { reject: notAllowed };
      if (!sourceSnap.exists || sourceSnap.data()?.provider !== AUTH_SOURCE_APPLE) return { reject: notAllowed };
      const decision = decideAdminManageUser({
        access,
        callerUid,
        resolvedTargetUid: uid,
        targetRole: user.role,
        roleGraph,
        restrictionUpdate: true,
        builtinLevels,
        permissionCodes: { restrict: RESET_PERMISSION },
      });
      if (!decision.ok) return { reject: notAllowed, reasonCode: decision.reasonCode };

      tx.update(userRef, {
        displayName: RESET_DISPLAY_NAME,
        pictureUrl: "",
        photoURL: FieldValue.delete(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      return { uid };
    });
  }

  return async function resetReportedProfileHandler(request) {
    const rawUid = request?.auth?.uid;
    const callerUid = typeof rawUid === "string" ? rawUid.trim() : "";
    if (!callerUid) throw fail("unauthenticated", "UNAUTHENTICATED");

    try {
      const access = await getCallerAccessContext(request);
      if (!access || typeof access.hasPermission !== "function" || !access.hasPermission(RESET_PERMISSION)) {
        throw fail("permission-denied", "REPORT_FORBIDDEN");
      }

      const data = request?.data;
      const reportTargetId = data?.reportTargetId;
      if (!data || Object.keys(data).some((key) => key !== "reportTargetId")
        || typeof reportTargetId !== "string" || !TARGET_ID_RE.test(reportTargetId)) {
        throw fail("invalid-argument", "REPORT_INVALID");
      }

      const roleGraph = await loadRoleGraph();
      const outcome = await resetInTransaction({ access, callerUid, reportTargetId, roleGraph });
      if (outcome.reject) {
        logger.warn(`${LOG} rejected`, {
          uid: maskUid(callerUid), reportTargetId, code: outcome.reject[1], reasonCode: outcome.reasonCode ?? null,
        });
        throw fail(...outcome.reject);
      }

      // 資料已重設；之後的刪檔與稽核失敗只記錄，不改變結果
      const { failed } = await cleanupMainAvatars({
        db, getStorageAdmin, logger, uid: outcome.uid, all: true,
      });
      try {
        await writeAuditEntry({
          actorUid: callerUid,
          actorRole: access.role,
          action: AUDIT_ACTION,
          targetType: "system",
          targetId: "",
          source: "cloud_function",
          meta: { reportTargetId },
        });
      } catch (error) {
        logger.error(`${LOG} audit failed`, {
          uid: maskUid(callerUid), reportTargetId, code: error?.code ?? null,
        });
      }
      return { ok: true, filesDeleted: failed === 0 };
    } catch (error) {
      if (error instanceof HttpsError) throw error;
      logger.error(`${LOG} failed`, { uid: maskUid(callerUid), code: error?.code ?? null });
      throw fail("internal", "RESET_FAILED");
    }
  };
}

function createResetReportedProfileCallable({ onCall, ...dependencies }) {
  if (typeof onCall !== "function") throw new TypeError("onCall is required");
  return onCall(
    { region: "asia-east1", timeoutSeconds: 20, memory: "256MiB", minInstances: 0, maxInstances: 2 },
    createResetReportedProfileHandler(dependencies),
  );
}

module.exports = {
  AUDIT_ACTION,
  RESET_DISPLAY_NAME,
  createResetReportedProfileHandler,
  createResetReportedProfileCallable,
};
