"use strict";

/**
 * 登入憑證裡的層級（role claim）補寫。
 *
 * 憑證不能放進資料庫交易：先在同一筆交易留一筆待補紀錄 roleClaimSync/{uid}，交易成功後才更新憑證並刪紀錄。
 * 更新失敗或行程中斷時紀錄還在，由每小時排程重試。一律以 users 文件當下的層級為準，重做多次結果相同。
 * 層級判斷本來就以 users 文件為準，憑證晚一點更新不會多出權限。
 */

const ROLE_CLAIM_SYNC_COLLECTION = "roleClaimSync";
const ROLE_CLAIM_SYNC_OPTIONS = Object.freeze({
  region: "asia-east1", schedule: "20 * * * *", timeZone: "Asia/Taipei",
  memory: "256MiB", timeoutSeconds: 300, minInstances: 0, maxInstances: 1, retryCount: 0,
});
const MAX_PER_RUN = 200;
const MAX_ROUNDS = 5;

function stageRoleClaimSync(tx, { db, FieldValue, uid }) {
  tx.set(db.collection(ROLE_CLAIM_SYNC_COLLECTION).doc(uid), { uid, createdAt: FieldValue.serverTimestamp() });
}

function createRoleClaimSync({ db, findUserDoc, normalizeRole, ensureAuthUser, setRoleClaimMerged, logger }) {
  // 回傳是否已處理完；失敗只記錯誤碼，不丟出（層級與刪隊都已成立，不能讓呼叫者以為失敗）。
  async function syncRoleClaim(uid) {
    try {
      // 寫完再讀一次層級：同一人同時被兩邊處理時，較慢的一方不能把舊層級留在憑證裡。
      let written = null;
      for (let round = 0; round < MAX_ROUNDS; round += 1) {
        const found = await findUserDoc(uid);
        if (found?.data?.accountDeletionExecuting === true) return false;
        const role = found ? normalizeRole(found.data?.role) : null;
        if (role === written) {
          await db.collection(ROLE_CLAIM_SYNC_COLLECTION).doc(uid).delete();
          return true;
        }
        await ensureAuthUser(uid);
        await setRoleClaimMerged(uid, role);
        written = role;
      }
      logger.warn("[roleClaimSync] role kept changing, kept for retry", {});
      return false;
    } catch (error) {
      logger.error("[roleClaimSync] failed, kept for retry", { code: String(error?.code || "internal") });
      return false;
    }
  }

  async function retryRoleClaimSync() {
    const snap = await db.collection(ROLE_CLAIM_SYNC_COLLECTION).limit(MAX_PER_RUN).get();
    let done = 0;
    for (const doc of snap.docs) if (await syncRoleClaim(doc.id)) done += 1;
    const summary = { found: snap.docs.length, done, pending: snap.docs.length - done };
    if (summary.pending) logger.warn("[roleClaimSync] still pending", summary);
    return summary;
  }

  return { syncRoleClaim, retryRoleClaimSync };
}

module.exports = { ROLE_CLAIM_SYNC_COLLECTION, ROLE_CLAIM_SYNC_OPTIONS, createRoleClaimSync, stageRoleClaimSync };
