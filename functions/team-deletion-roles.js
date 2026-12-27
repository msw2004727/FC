"use strict";

/**
 * deleteTeam 的幹部層級重算＋站內信。
 *
 * 俱樂部授權整理：判斷與寫入全部在刪隊的同一筆交易裡，
 * 刪隊沒成立就沒有任何人被降。重跑時也不會漏發或重發。
 *  - 依 captainUid／leaderUid(s)／coachUids 的 UID 找人；交易內重讀俱樂部、使用者與別隊職務。
 *  - 只套用「降級」；仍在別隊任職或手動指定層級的人照 getRoleDecision 不受影響。
 *  - 呼叫者能走到這裡，代表已確認是該隊現任主席、總管，或有 team.manage_all。
 *    只靠主席身分的呼叫者另有兩個限制：
 *      自建俱樂部不降別人（幹部欄位由主席自填，本來就不會讓人升級）；
 *      對方目前層級高於他在本隊的職務所能給的層級時不動。
 *  - 登入憑證在交易成功後才更新，失敗由 role-claim-sync.js 補。
 *  - 只寫站內信，不發 LINE 推播。
 */

const { getRoleDecision, getSavedTeamRoleExcludingTeam, resolveStrictUserIdentity } = require("./team-role-promotion");
const { ROLE_LABELS, collectStaffUids, formatTaipeiDateTime, isUserCreatedTeam, normalizeId } = require("./team-membership-core");
const { stageRoleClaimSync } = require("./role-claim-sync");
const { buildInboxMessageDoc } = require("./inbox-message-doc");
const { maskUid } = require("./notification-fields");

const ROLE_UPGRADE_TEMPLATE_KEY = "role_upgrade";
// 每位幹部最多 4 筆寫入，全部要放進一筆交易（上限 500）；超過就在動資料前停下，不做一半。
const MAX_TEAM_DELETE_STAFF = 100;
// 字面值只留這一處；stage 用常數寫進文件。
const TEAM_DELETE_ROLE_CHANGE_ORIGIN = "team_delete_role_change";

function roleLabel(role) {
  return ROLE_LABELS[role] || role;
}

function renderTemplate(text, vars) {
  return String(text).replace(/\{(\w+)\}/g, (match, key) => (key in vars ? String(vars[key]) : match));
}

// 可管理所有俱樂部的人。
function canManageAllTeams(access) {
  return access?.isSuperAdmin === true || access?.hasPermission?.("team.manage_all") === true;
}

function assertStaffWithinLimit(team, HttpsError) {
  if (collectStaffUids(team).size > MAX_TEAM_DELETE_STAFF) {
    throw new HttpsError("failed-precondition", "TEAM_STAFF_LIMIT_EXCEEDED");
  }
}

// 與 A 相同：Firestore 的 notifTemplates/role_upgrade 優先，沒有才用內建預設，不新增文案。
async function loadRoleChangeTemplate({ db, defaultTemplates, logger }) {
  try {
    const snap = await db.collection("notifTemplates").doc(ROLE_UPGRADE_TEMPLATE_KEY).get();
    const data = snap?.exists ? snap.data() || {} : {};
    if (typeof data.title === "string" && data.title && typeof data.body === "string" && data.body) {
      return { title: data.title, body: data.body };
    }
  } catch (error) {
    logger.warn?.("[deleteTeam] role_upgrade template read failed, using default", {
      code: String(error?.code || "unknown"),
    });
  }
  const fallback = (defaultTemplates || []).find((item) => item.key === ROLE_UPGRADE_TEMPLATE_KEY);
  return fallback ? { title: fallback.title, body: fallback.body } : null;
}

function createStaffRoleRecalculator({
  db, HttpsError, FieldValue, roleLevels, normalizeRole, buildOperationLogPayload, defaultTemplates, logger,
  teamDocId, actor, issuedAt, access,
}) {
  /** 交易讀取階段：回傳 { changes, skips }。呼叫者本人排最後。 */
  async function plan(tx, team) {
    assertStaffWithinLimit(team, HttpsError);
    const read = (target) => tx.get(target);
    const manageAll = canManageAllTeams(access);
    const results = await Promise.all([...collectStaffUids(team)].map(async (staffUid) => {
      let target;
      try {
        target = await resolveStrictUserIdentity({ db, targetUid: staffUid, HttpsError, read });
      } catch (error) {
        if (!(error instanceof HttpsError)) throw error;
        // 查無使用者／身分模糊／受限帳號：沒有可安全改的對象，不阻擋刪隊，但要留 log 與回傳計數。
        return { skip: ["[deleteTeam] staff role recalculation skipped", { code: error.code }] };
      }
      const savedTeamRole = await getSavedTeamRoleExcludingTeam({ db, uid: target.uid, excludeTeamDocId: teamDocId, read });
      const decision = getRoleDecision({ targetData: target.data, savedTeamRole, roleLevels, normalizeRole });
      if (decision.skipped) return null;
      const oldRole = decision.currentRole;
      if (!(roleLevels[decision.newRole] < roleLevels[oldRole])) {
        return { skip: ["[deleteTeam] staff role upgrade ignored", { oldRole, newRole: decision.newRole }] };
      }
      if (target.uid !== actor.uid && !manageAll) {
        const teamRole = normalizeId(team.captainUid) === target.uid ? "captain" : "coach";
        if (isUserCreatedTeam(team) || roleLevels[oldRole] > roleLevels[teamRole]) {
          return { skip: ["[deleteTeam] demoting other staff is not permitted for this caller", { oldRole }] };
        }
      }
      const userName = String(target.data?.name || target.data?.displayName || "").trim() || "用戶";
      return { change: { target, decision, userName } };
    }));
    const changes = results.filter((item) => item?.change).map((item) => item.change);
    const isCaller = (change) => change.target.uid === actor.uid;
    return {
      changes: [...changes.filter((change) => !isCaller(change)), ...changes.filter(isCaller)],
      skips: results.filter((item) => item?.skip).map((item) => item.skip),
    };
  }

  /** 交易寫入階段：users.role＋站內信＋operationLog＋憑證待補紀錄。 */
  function stage(tx, { target, decision, userName }, template) {
    const newLabel = roleLabel(decision.newRole);
    tx.update(db.collection("users").doc(target.docId), {
      role: decision.newRole,
      updatedAt: FieldValue.serverTimestamp(),
    });
    if (template) {
      const vars = { userName, roleName: newLabel };
      // 收件匣只監聽 users/{auth.uid}/inbox，所以用邏輯 uid；id 每隊每人固定。
      const messageId = `msg_teamdel_${teamDocId}`;
      tx.set(db.collection("users").doc(target.uid).collection("inbox").doc(messageId), buildInboxMessageDoc({
        id: messageId,
        title: renderTemplate(template.title, vars),
        body: renderTemplate(template.body, vars),
        type: "private",
        typeName: "私訊",
        time: formatTaipeiDateTime(issuedAt),
        senderName: "系統",
        fromUid: "system",
        origin: TEAM_DELETE_ROLE_CHANGE_ORIGIN,
      }, { createdAt: FieldValue.serverTimestamp() }));
    }
    tx.set(db.collection("operationLogs").doc(`op_${issuedAt.getTime()}_${Math.random().toString(36).slice(2, 8)}`), {
      ...buildOperationLogPayload({
        operator: actor.operator,
        type: "role",
        typeName: "角色變更",
        content: `${userName} 自動調整為「${newLabel}」（原：${roleLabel(decision.currentRole)}）`,
        now: issuedAt,
      }),
      actorUid: actor.uid,
      source: "callable",
    });
    stageRoleClaimSync(tx, { db, FieldValue, uid: target.uid });
  }

  const loadTemplate = () => loadRoleChangeTemplate({ db, defaultTemplates, logger });
  const logSkips = (skips) => skips.forEach(([message, extra]) => {
    logger.warn?.(message, { callerUid: maskUid(actor.uid), ...extra });
  });
  return { loadTemplate, logSkips, plan, stage };
}

module.exports = { MAX_TEAM_DELETE_STAFF, assertStaffWithinLimit, createStaffRoleRecalculator };
