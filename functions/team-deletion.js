"use strict";

/**
 * deleteTeam — 刪除俱樂部（取代舊站 A removeTeam 的前端 4 段接力，T-027 7b(A)）。
 *
 * 權限＝現任主席本人（isCurrentTeamOwner：captainUid；空時才認 creatorUid／ownerUid，12-07 §13.7），或既有 super_admin／team.manage_all 且 coach 以上；
 * 權限碼（team.manage_all）一律用 team-permission.js 的 Rules 對齊判斷：rolePermissions/{role} 文件不存在
 * 視為沒有該權限，不回退 getCallerAccessContext 的預設權限。成員歸屬以文件 id 與經跨隊衝突檢查的舊 id 為準。
 * 可重入、冪等，最後才刪 team 文件（任何階段失敗使用者可直接重試）：
 *   Phase 1 伺服器查成員集合 → 分批清 users 四欄（每批 ≤450，見 team-deletion-members.js）；
 *           清完後再查一次「仍含本隊」的人（recheck），有新加入者就再清，最多共 3 次 recheck；仍 >0 → TEAM_MEMBERS_CHURNING；
 *           有成員重試耗盡仍清不掉 → 回 partial、不進 Phase 2～4（team 文件與所有角色都沒動，呼叫者重跑即可）
 *   Phase 1b reauthorize 通過後清入隊申請集中文件 teams/{文件代號}/joinRequests（每批 400 筆 batch delete 到空）；失敗就拋，team 保留、可重跑
 *   Phase 2 同一個交易：重讀 team 重驗准入（擁有者已轉移 → TEAM_OWNER_CHANGED，T-090h P3），重算全部幹部層級
 *           （排除本隊，見 team-deletion-roles.js）＋站內信＋ operationLog ＋刪 team 文件（帶 exists 前置條件）。
 *           刪隊沒成立就沒有任何人被降（俱樂部授權整理）
 *   Phase 3 交易成功後更新登入憑證；失敗的留在 roleClaimSync，由排程補
 *   幹部人數超過一筆交易放得下的上限時，Phase 1 之前就停下
 * 刻意不處理（A 現況也沒有）：其他子集合、events.creatorTeamIds、tournaments.hostTeamId、teamExpLogs、入隊申請訊息、進行中活動／賽事檢查。
 * （club-unify §10.8，取代原「子集合一律不處理」：joinRequests 是本案新增的子集合，俱樂部刪除時一併清掉，見 Phase 1b。）
 */

const { isCoachPlusAccess } = require("./team-member-removal");
const { createRulesAlignedAccess } = require("./team-permission");
const { settleTeamMembers } = require("./team-deletion-members");
const { assertStaffWithinLimit, createStaffRoleRecalculator } = require("./team-deletion-roles");
const {
  isFirestoreError,
  maskId,
  normalizeId,
  readActorNames,
  resolveMembershipTeamIds,
  resolveTeamSnapshot,
  isCurrentTeamOwner,
} = require("./team-membership-core");
const { maskUid } = require("./notification-fields");

// club-unify §10.8：刪除俱樂部時清 joinRequests 的每批筆數（低於 batch 500 寫上限）。
const JOIN_REQUEST_DELETE_PAGE = 400;

// 12-07 §13.7：只認現任主席（取代 OWNER_FIELDS 任一）。
const isTeamOwner = (team, uid) => isCurrentTeamOwner(team, uid);

// A team-list-helpers.js#_canEditTeamByRoleOrCaptain 的 owner 欄位 ∨ team.manage_all；
// owner 欄位比對對齊 Rules isResourceOwnerByField（firestore.rules:485-490）：欄位必須是字串且與 uid 完全相等，
// 不 trim、不字串化（A 前端的 _isTeamOwnerUser 會 trim，這裡刻意更嚴，不比 Rules 放寬）。
function isFrontendTeamDeleter(team, uid, access) {
  if (!team) return false;
  if (access?.isSuperAdmin) return true;
  if (typeof access?.hasPermission === "function" && access.hasPermission("team.manage_all") === true) return true;
  return isTeamOwner(team, uid);
}

function createDeleteTeamHandler({
  db,
  HttpsError,
  FieldValue,
  FieldPath,
  roleLevels,
  normalizeRole,
  getCallerAccessContext,
  syncRoleClaim,
  buildOperationLogPayload,
  defaultNotificationTemplates,
  logger = console,
  now = () => new Date(),
}) {
  return async function deleteTeamHandler(request) {
    const callerUid = request?.auth?.uid;
    if (!callerUid) throw new HttpsError("unauthenticated", "AUTH_REQUIRED");
    const teamIdInput = normalizeId(request?.data?.teamId);
    if (!teamIdInput) throw new HttpsError("invalid-argument", "TEAM_ID_REQUIRED");
    // ctx 只給 log。授權、查詢、寫入仍用上面的 callerUid；teamId 維持 maskId。
    const ctx = { callerUid: maskUid(callerUid), teamId: maskId(teamIdInput) };
    let phase = "resolve";
    const progress = { cleanedMembers: 0, roleChanges: 0 };

    try {
      const teamSnap = await resolveTeamSnapshot(db, teamIdInput, HttpsError);
      if (!teamSnap) {
        // 與 deleteTournament 一致：查無即視為已刪（此時無資料可驗權限）；記下呼叫者，方便看出探測。
        logger.warn?.("[deleteTeam] team not found, treated as already deleted", ctx);
        return { ok: true, alreadyDeleted: true, skippedNotifies: 0 };
      }
      const teamData = teamSnap.data() || {};
      const teamDocId = teamSnap.id;

      phase = "authorize";
      const access = await createRulesAlignedAccess({
        db,
        access: await getCallerAccessContext(request),
        uid: callerUid,
      });
      if (!isFrontendTeamDeleter(teamData, callerUid, access)) {
        throw new HttpsError("permission-denied", "TEAM_DELETE_DENIED");
      }
      if (!isTeamOwner(teamData, callerUid) && !isCoachPlusAccess(access, roleLevels)) {
        throw new HttpsError("permission-denied", "COACH_PLUS_REQUIRED");
      }
      // 以同一份 access 對「重讀後的 team」套用與上面完全相同的准入判斷（自建隊與 legacy 一致，不另訂規則）；
      // 不再成立（例如擁有者已轉移）→ TEAM_OWNER_CHANGED，team 文件與呼叫者角色不動。
      const assertStillDeleter = (current) => {
        if (!isFrontendTeamDeleter(current, callerUid, access)
          || (!isTeamOwner(current, callerUid) && !isCoachPlusAccess(access, roleLevels))) {
          throw new HttpsError("failed-precondition", "TEAM_OWNER_CHANGED");
        }
      };

      assertStaffWithinLimit(teamData, HttpsError);
      const issuedAt = now();
      const actor = { uid: callerUid, ...(await readActorNames(db, callerUid, access.role)) };

      phase = "clean-members";
      const membershipTeamIds = await resolveMembershipTeamIds(db, teamSnap);
      const cleanup = await settleTeamMembers({
        db, FieldValue, FieldPath, HttpsError, teamDocId, teamData, membershipTeamIds, logger, ctx, progress,
      });
      if (cleanup.failed.length > 0) {
        // 有成員在重試上限內仍清不掉（持續與併發寫入衝突）：不進角色重算、不刪 team，讓呼叫者重跑。
        logger.error?.("[deleteTeam] partial: members left uncleaned, team kept", {
          ...ctx,
          ...progress,
          remaining: cleanup.failed.length,
        });
        return {
          ok: true,
          alreadyDeleted: false,
          cleanedMembers: progress.cleanedMembers,
          roleChanges: 0,
          roleSkipped: 0,
          roleChangedUids: [],
          partial: { remaining: cleanup.failed.length, memberIds: cleanup.failed, rerun: true },
          skippedNotifies: 0,
        };
      }

      // T-090h P3：Phase 1 期間擁有者可能已被 transferUserTeam 轉走；清入隊申請前先便宜地重讀一次（1 讀），
      // 真正的關卡在刪隊交易內再驗一次。查無 team 時交給刪隊交易走 alreadyDeleted。
      phase = "reauthorize";
      const beforeRoles = await teamSnap.ref.get();
      if (beforeRoles.exists) assertStillDeleter(beforeRoles.data() || {});

      // club-unify §10.8：刪入隊申請集中文件；每 400 份 1 讀 400 寫，一般俱樂部 0～數份。失敗直接拋（team 保留、可重跑）。
      // 退修 r1：排在 reauthorize 通過之後（取代「成員清完、reauthorize 之前」），途中失去刪除權時申請不會先被刪。
      phase = "clean-join-requests";
      const joinRequests = teamSnap.ref.collection("joinRequests");
      for (;;) {
        const page = await joinRequests.limit(JOIN_REQUEST_DELETE_PAGE).get();
        if (page.empty) break;
        const batch = db.batch();
        page.docs.forEach((doc) => batch.delete(doc.ref));
        await batch.commit();
      }

      const recalculator = createStaffRoleRecalculator({
        db, HttpsError, FieldValue, roleLevels, normalizeRole, buildOperationLogPayload,
        defaultTemplates: defaultNotificationTemplates, logger, teamDocId, actor, issuedAt, access,
      });
      phase = "delete-team";
      const teamName = typeof teamData.name === "string" && teamData.name ? teamData.name : "俱樂部";
      const opLogRef = db.collection("operationLogs").doc(`op_${issuedAt.getTime()}_${Math.random().toString(36).slice(2, 8)}`);
      // 不用 lastUpdateTime 前置條件：team 文件會被成員數重算等無關寫入改動而誤拒。
      const template = await recalculator.loadTemplate();
      let outcome = { changes: [], skips: [] };
      let teamGone = false;
      try {
        await db.runTransaction(async (tx) => {
          const current = await tx.get(teamSnap.ref);
          teamGone = !current.exists;
          if (teamGone) return;
          const currentTeam = current.data() || {};
          assertStillDeleter(currentTeam);
          outcome = await recalculator.plan(tx, currentTeam);
          outcome.changes.forEach((change) => recalculator.stage(tx, change, template));
          tx.set(opLogRef, {
            ...buildOperationLogPayload({
              operator: actor.operator,
              type: "team_delete",
              typeName: "刪除俱樂部",
              content: `刪除「${teamName}」`,
              now: issuedAt,
            }),
            actorUid: callerUid,
            source: "callable",
          });
          tx.delete(teamSnap.ref, { exists: true });
        });
      } catch (error) {
        if (error instanceof HttpsError) throw error;
        // 兩個呼叫同時進行時，後到的 delete 前置條件會失敗（整批不寫）；確認 team 已不在就視為已刪。
        if (isFirestoreError(error, "not-found") && !(await teamSnap.ref.get()).exists) teamGone = true;
        else throw error;
      }
      if (teamGone) {
        // 這次呼叫的層級變更跟刪隊在同一筆交易，沒有提交；由先完成的那次呼叫處理。
        logger.warn?.("[deleteTeam] team was deleted by a concurrent call", ctx);
        return { ok: true, alreadyDeleted: true, roleChangedUids: [], skippedNotifies: 0 };
      }
      recalculator.logSkips(outcome.skips);
      const roleSkipped = outcome.skips.length;
      const roleChangedUids = outcome.changes.map((change) => change.target.uid);
      progress.roleChanges = roleChangedUids.length;

      // syncRoleClaim 失敗會留下待補紀錄並記錯誤，不丟出：隊已刪、層級已改，不能回報失敗。
      phase = "sync-claims";
      await Promise.all(roleChangedUids.map((uid) => syncRoleClaim(uid)));

      logger.info?.("[deleteTeam] completed", { ...ctx, ...progress, roleSkipped });
      return {
        ok: true,
        alreadyDeleted: false,
        cleanedMembers: progress.cleanedMembers,
        roleChanges: progress.roleChanges,
        roleSkipped,
        roleChangedUids,
        // 通知與刪隊同一筆交易，不再有略過；欄位保留給舊版前端。
        skippedNotifies: 0,
      };
    } catch (error) {
      logger.error?.("[deleteTeam] failed", {
        ...ctx,
        phase,
        ...progress,
        code: String(error?.code || "internal"),
      });
      if (error instanceof HttpsError) throw error;
      throw new HttpsError("internal", "TEAM_DELETE_FAILED");
    }
  };
}

function createDeleteTeamCallable({ onCall, ...dependencies }) {
  return onCall(
    { region: "asia-east1", timeoutSeconds: 120 },
    createDeleteTeamHandler(dependencies),
  );
}

module.exports = {
  createDeleteTeamCallable,
  createDeleteTeamHandler,
  isFrontendTeamDeleter,
};
