"use strict";

/**
 * 個別授權到期收回：每小時跑一次，最晚晚 1 小時收回。
 *
 * - 只移除，不新增；不改授權文件的其他欄位。
 * - 每筆交易內重讀到期紀錄與授權文件，仍到期才收，重跑冪等。
 * - 授權被頁外改過仍照到期紀錄收回，並在紀錄標明。
 * - 刪除帳號申請中：照樣收回，但保留到期紀錄；取消刪除會照快照把授權寫回，留著紀錄才能再收一次，
 *   否則限時授權會變長期。到期紀錄由刪除帳號流程（main.user-permission-grant-expiry）刪。
 */

const {
  EXPIRY_COLLECTION, GRANT_AUDIT_COLLECTION, GRANTS_COLLECTION, buildExpiryDoc, uniqueStrings, viewExpiryItems,
} = require("./permission-config");

const GRANT_EXPIRY_OPTIONS = Object.freeze({
  region: "asia-east1", schedule: "5 * * * *", timeZone: "Asia/Taipei",
  memory: "256MiB", timeoutSeconds: 300, minInstances: 0, maxInstances: 1, retryCount: 0,
});
const MAX_PER_RUN = 200;

function createExpirePermissionGrantsHandler({
  db, FieldValue, Timestamp, findUserDoc, buildAuditWrite, logger, now = () => Date.now(),
}) {
  async function expireOne(expiryRef) {
    const uid = expiryRef.id;
    const found = await findUserDoc(uid);
    const userRef = db.collection("users").doc(found ? found.docId : uid);
    const grantRef = db.collection(GRANTS_COLLECTION).doc(uid);
    return db.runTransaction(async (tx) => {
      const [expirySnap, userSnap, grantSnap] = await Promise.all([tx.get(expiryRef), tx.get(userRef), tx.get(grantRef)]);
      if (!expirySnap.exists) return { removed: 0, held: false };
      const expiry = expirySnap.data() || {};
      const items = viewExpiryItems(expiry);
      const nowMs = now();
      const due = Object.keys(items).filter((code) => items[code] <= nowMs);
      const user = userSnap.exists ? userSnap.data() || {} : {};
      const held = user.accountDeletionPending === true || user.accountDeletionExecuting === true;

      const grant = grantSnap.exists ? grantSnap.data() || {} : null;
      const before = Array.isArray(grant?.permissions) ? uniqueStrings(grant.permissions) : [];
      // 只收到期紀錄寫明的那個名稱；同義的舊名稱沒有期限，是原本的長期授權，不可一起收走。
      const after = before.filter((raw) => !due.includes(raw));
      const removed = before.filter((raw) => !after.includes(raw));

      if (removed.length) {
        tx.update(grantRef, { permissions: after, updatedAt: FieldValue.serverTimestamp() });
        const enabled = grant.enabled !== false;
        const known = uniqueStrings(expiry.codesAfter);
        tx.set(db.collection(GRANT_AUDIT_COLLECTION).doc(uid).collection("entries").doc(), {
          targetUid: uid,
          targetName: String(user.displayName || user.name || "").trim().slice(0, 80),
          actorUid: "system",
          action: "expire",
          changedPermission: "",
          enabled,
          previousEnabled: enabled,
          permissions: after,
          previousPermissions: before,
          enabledCodes: [],
          disabledCodes: removed,
          expiry: Object.fromEntries(Object.entries(items).filter(([code]) => !due.includes(code))),
          previousExpiry: items,
          changedOutside: known.length !== before.length || known.some((code) => !before.includes(code)),
          reason: "",
          restoredFrom: null,
          at: FieldValue.serverTimestamp(),
        });
        const audit = buildAuditWrite({
          action: "permission_grant_expire", actor: { uid: "system", role: "system", name: "系統" },
          targetType: "user", targetId: uid, targetLabel: "", reason: "",
        });
        tx.set(audit.ref, audit.data);
      }
      if (!held && due.length) {
        due.forEach((code) => { delete items[code]; });
        if (Object.keys(items).length) {
          tx.set(expiryRef, buildExpiryDoc({ uid, items, codesAfter: after, Timestamp, FieldValue }));
        } else {
          tx.delete(expiryRef);
        }
      }
      return { removed: removed.length, held: held && due.length > 0 };
    });
  }

  return async function expirePermissionGrants() {
    const snap = await db.collection(EXPIRY_COLLECTION)
      .where("nextExpiryAt", "<=", Timestamp.fromMillis(now()))
      .orderBy("nextExpiryAt", "asc")
      .limit(MAX_PER_RUN)
      .get();
    const summary = { found: snap.docs.length, removed: 0, held: 0, failed: 0 };
    for (const doc of snap.docs) {
      try {
        const result = await expireOne(doc.ref);
        summary.removed += result.removed;
        if (result.held) summary.held += 1;
      } catch (error) {
        // 不記 uid；單筆失敗不擋其他人，整輪最後再報錯。
        summary.failed += 1;
        logger.error("[expirePermissionGrants] item failed", { code: String(error?.code || "internal") });
      }
    }
    if (summary.found === MAX_PER_RUN) logger.error("[expirePermissionGrants] run limit reached", summary);
    else logger.info("[expirePermissionGrants] run", summary);
    if (summary.failed) throw Object.assign(new Error("grant expiry failed"), { code: "grant_expiry_failed" });
    return summary;
  };
}

module.exports = { GRANT_EXPIRY_OPTIONS, MAX_PER_RUN, createExpirePermissionGrantsHandler };
