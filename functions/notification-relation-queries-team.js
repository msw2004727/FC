"use strict";

/**
 * 通知發送授權強化（第 2 批）：R3／R4／R5 俱樂部關係查詢。
 * T-062 C2：loadTeam 改接 readTeamById。
 * 取代「查無或 id 欄位不一致都回 false」。只改找到哪份文件，成員比對仍只認文件 id。
 * 每個函式 async (ctx) => boolean；讀取失敗直接丟出，由決策層轉 deny。
 * 2026-12-07 俱樂部統一（站長 Q6「一律限本隊」，取代 T-090f「只有自建俱樂部才檢查」）：
 *  本隊檢查（teamScopedDeliveryAllowed）、缺 teamId 的反查、指派收件人須為成員，一律不分建立來源。
 *  成員比對：非自建俱樂部另認舊格式公開 id（teams.id 欄位），避免官方舊格式俱樂部的成員被誤判為非成員；自建俱樂部仍只認文件 id。
 */

const { isUserCreatedTeam, normalizeId } = require("./team-membership-core");
// T-062 C2：改接 readTeamById。取代嚴格 readTeamByDocId（id 欄位不同即查無、不退回 where）。
const { str, memoByCtx, recipientIdentities, readTeamById } = require("./notification-relation-queries-shared");

const ASSIGNMENT_SOURCE_RE = /^team_role_assignment:(captain|leader|coach|member)$/;

function isBroadcastSource(source) {
  return typeof source === "string" && source.includes(":broadcast:");
}

// 指派角色：優先用決策層算好的 ctx.assignmentRole，其次 source 後綴，最後可選鍵 assignmentRole。
function assignmentRoleOf(ctx) {
  if (typeof ctx?.assignmentRole === "string" && ctx.assignmentRole) return ctx.assignmentRole;
  const match = ASSIGNMENT_SOURCE_RE.exec(typeof ctx?.source === "string" ? ctx.source : "");
  if (match) return match[1];
  return str(ctx?.keys?.assignmentRole);
}

function trimmedList(value) {
  return Array.isArray(value) ? value.map(str).filter(Boolean) : [];
}

function createTeamQueries({ db, helpers, readAccess }) {
  const loadTeam = memoByCtx((ctx) => readTeamById(db, ctx?.keys?.teamId));
  // LINE 重用伺服器已讀的 recipientFound；站內信至多多讀一份 users 文件（同一次決策內共用）。
  const loadRecipientData = memoByCtx(async (ctx) => {
    if (ctx?.recipientFound) return ctx.recipientFound.data || null;
    const uid = normalizeId(ctx?.recipientUid);
    if (!uid) return null;
    const snap = await db.collection("users").doc(uid).get();
    return snap?.exists ? snap.data() : null;
  });
  // 俱樂部的會籍 id：文件 id，加上非自建俱樂部的舊格式公開 id（teams.id 欄位，與文件 id 不同時）。
  // 自建俱樂部維持只認文件 id（T-062 C2）；非自建的 id 欄位只有管理員能寫（Rules 一般建立要求 id＝文件 id、一般更新禁改 id）。
  const teamMemberIds = (docId, data) => {
    const ids = [str(docId)];
    const publicId = isUserCreatedTeam(data) ? "" : str(data?.id);
    if (publicId && publicId !== ids[0]) ids.push(publicId);
    return ids.filter(Boolean);
  };
  // 收件者的會籍鍵：users.teamIds；非自建俱樂部另認單數 users.teamId（舊格式成員可能只有它，同 Rules isTeamMemberUid；Opus 審 F3）。
  // 自建俱樂部維持只認 teamIds（T-062 C2）。嚴格比對（不 trim），同原本 teamIds.includes(docId)。
  const recipientInTeamDoc = async (ctx, team) => {
    const userData = await loadRecipientData(ctx);
    const ids = teamMemberIds(team.docId, team.data);
    const keys = Array.isArray(userData?.teamIds) ? [...userData.teamIds] : [];
    if (!isUserCreatedTeam(team.data) && typeof userData?.teamId === "string" && userData.teamId) keys.push(userData.teamId);
    return keys.some((id) => ids.includes(id));
  };
  // 只在缺 teamId（或解不出隊伍）時查：六個單欄位查詢（等值或 array-contains），不需複合索引。
  // 12-07 俱樂部統一：拿掉 createdVia 條件，反查呼叫者在所有俱樂部的幹部身分（取代「只查自建俱樂部」）。
  // 沒有呼叫者無從反查，視為命中（空字串標記，任何收件者都不會是成員）＝略過。
  const loadCallerStaffTeamIds = memoByCtx(async (ctx) => {
    const caller = str(ctx?.callerUid);
    if (!caller) return [""];
    const teams = db.collection("teams");
    const snaps = await Promise.all([
      teams.where("captainUid", "==", caller).get(),
      teams.where("coachUids", "array-contains", caller).get(),
      teams.where("leaderUids", "array-contains", caller).get(),
      // Flash 初審 #1：與 isTeamStaffForData 同一組欄位（舊格式俱樂部可能只有這些）。
      teams.where("creatorUid", "==", caller).get(),
      teams.where("ownerUid", "==", caller).get(),
      teams.where("leaderUid", "==", caller).get(),
    ]);
    const ids = new Set();
    snaps.forEach((snap) => (snap?.docs || []).forEach((doc) => {
      teamMemberIds(doc.id, doc.data()).forEach((id) => ids.add(id));
    }));
    return [...ids];
  });
  // 同一次決策（同一個 ctx）只解析一次 Callable 權限（R4），失敗的 Promise 也快取。
  // C4 的暫時性錯誤重試會建新 ctx、因此會重新解析；這是預期行為，不靠本快取擋重試。
  const loadCallableAccess = memoByCtx(async (ctx) => {
    if (typeof helpers.callableAccess !== "function") {
      throw new TypeError("callableAccess helper is required");
    }
    return helpers.callableAccess(ctx);
  });
  // 12-07 俱樂部統一：被指派的人一律須為成員（取代「管理端／legacy 俱樂部不檢查」）。
  // 可管理所有俱樂部者豁免（Opus 審 F4）：Rules canManageAnyTeam 可指派尚未入隊的人，維持既有通知。
  // 只認 admin／super_admin／team.manage_all，不含 team.create（team.create 的全站豁免第 4 批收回，T-090b 測試鎖定）。
  const mayReceiveAssignment = memoByCtx(async (ctx) => {
    const team = await loadTeam(ctx);
    if (!team) return false;
    const role = str(ctx?.callerRole);
    if (role === "admin" || role === "super_admin") return true;
    if (str(ctx?.callerUid) && (await readAccess(ctx)).hasPermission("team.manage_all")) return true;
    return recipientInTeamDoc(ctx, team);
  });
  // 全站授權：admin／super_admin，或 Rules 對齊的 team.manage_all／team.create（與 canManageTeamRoles 同碼）。
  const callerHasGlobalTeamAuthority = memoByCtx(async (ctx) => {
    const role = str(ctx?.callerRole);
    if (role === "admin" || role === "super_admin") return true;
    if (!str(ctx?.callerUid)) return false;
    const access = await readAccess(ctx);
    return access.hasPermission("team.manage_all") || access.hasPermission("team.create");
  });

  // T-090f B3：不看 source／template 分類，只用伺服器讀到的隊伍文件、呼叫者角色與收件者 teamIds。
  // 12-07 俱樂部統一：不分建立來源（取代「管理端／legacy 隊伍維持既有流程 true」）。
  // 全站授權者照舊放行；其餘呼叫者必須是該隊幹部（isTeamStaffForData 已含 captainUid／creatorUid／ownerUid），
  // 收件者必須已是該隊成員，否則略過。
  // teamId 缺或解不出隊伍：以呼叫者反查所有俱樂部的幹部身分（同 isTeamStaffForData 六個欄位）。
  // 查無＝舊路徑（true）；命中時全站授權者照舊，其餘收件者須是任一命中隊伍的成員。
  // （Opus 審 F6 建議把全站授權判斷提前；未採用：admin／super_admin 本來就不讀文件，提前反而讓一般呼叫者每次多讀權限文件。）
  const teamScopedDeliveryAllowed = async (ctx) => {
    const team = await loadTeam(ctx);
    if (!team) {
      const staffTeamIds = await loadCallerStaffTeamIds(ctx);
      if (staffTeamIds.length === 0) return true;
      if (await callerHasGlobalTeamAuthority(ctx)) return true;
      const userData = await loadRecipientData(ctx);
      const teamIds = Array.isArray(userData?.teamIds) ? userData.teamIds : [];
      return staffTeamIds.some((id) => teamIds.includes(id));
    }
    if (await callerHasGlobalTeamAuthority(ctx)) return true;
    const caller = str(ctx?.callerUid);
    if (!caller) return false;
    if (helpers.isTeamStaffForData(team.data, caller) !== true) return false;
    return recipientInTeamDoc(ctx, team);
  };

  return {
    teamScopedDeliveryAllowed,


    // 12-07 俱樂部統一（站長 Q6 的 R4 例外，§4.1）：入隊審核結果不要求收件者已是成員（被拒的申請人一定不是），
    // 但仍擋「任填外人當申請人」（T-090f）：
    //  - 隊伍解不出：沿用 teamScopedDeliveryAllowed（反查幹部身分）。
    //  - 全站授權者放行；其餘呼叫者須是該隊幹部。
    //  - broadcast：收件者是否為該隊幹部由 recipientIsReviewTarget 把關，這裡不要求成員。
    //  - approve／reject：收件者須已是成員，或呼叫者信箱裡有這位申請人對本隊的入隊申請（每個會籍 id 一個全等值查詢）。
    async teamJoinReviewScopeAllowed(ctx) {
      const team = await loadTeam(ctx);
      if (!team) return teamScopedDeliveryAllowed(ctx);
      if (await callerHasGlobalTeamAuthority(ctx)) return true;
      const caller = normalizeId(ctx?.callerUid);
      if (!caller) return false;
      if (helpers.isTeamStaffForData(team.data, caller) !== true) return false;
      if (isBroadcastSource(ctx?.source)) return true;
      if (await recipientInTeamDoc(ctx, team)) return true;
      const applicant = normalizeId(ctx?.keys?.applicantUid);
      if (!applicant || !recipientIdentities(ctx).includes(applicant)) return false;
      const ids = teamMemberIds(team.docId, team.data);
      // Flash 初審 #4／Opus 審 F5：每個會籍 id（最多 2 個）一個全等值查詢（不需複合索引），limit 1，不會被別隊的申請截掉。
      const inbox = db.collection("users").doc(caller).collection("inbox");
      for (const id of ids) {
        const snap = await inbox.where("meta.applicantUid", "==", applicant)
          .where("actionType", "==", "team_join_request").where("meta.teamId", "==", id).limit(1).get();
        if ((snap?.docs || []).length > 0) return true;
      }
      return false;
    },

    // 申請人必須是呼叫者本人。請求（extra／keys）有帶申請人 uid 時必須等於呼叫者；
    // 沒帶則視為呼叫者本人發起（沒有申請文件可驗，見回報）。
    async callerIsApplicant(ctx) {
      const caller = str(ctx?.callerUid);
      if (!caller) return false;
      const applicant = str(ctx?.extra?.applicantUid) || str(ctx?.keys?.applicantUid);
      return applicant === "" || applicant === caller;
    },

    // 收件者是該隊幹部（captainUid／creatorUid／ownerUid／leaderUid(s)／coachUids）。
    async recipientIsTeamStaff(ctx) {
      const identities = recipientIdentities(ctx);
      if (identities.length === 0) return false;
      const team = await loadTeam(ctx);
      if (!team) return false;
      return identities.some((uid) => helpers.isTeamStaffForData(team.data, uid) === true);
    },

    // 原則：觸發動作由 Firestore Rules 把關者（R1 活動編輯）用 Rules 對齊權限；
    // 由 Callable 把關者（R4 入隊審核）用該 Callable 的權限函式。通知不比動作嚴，也不比動作寬。
    // 取代了什麼、為什麼（2026-11-16 顧問 §3.180）：取代 Rules 對齊的 createRulesAlignedAccess
    // （rolePermissions 不存在或沒有 permissions 欄位時不回退），改為 getCallerAccessContext.hasPermission
    // （同一情況回退 getDefaultRolePermissions，含個別授權）＋幹部或 isRoleAdminOrAbove。
    // club-unify §10.4（站長 12-07「本隊幹部＋管理員」，取代「自建俱樂部 OWNER_FIELDS 本人先放行；其餘要
    // team.review_join／team.manage.entry 且是幹部或 admin／super_admin」）：與 reviewTeamJoin、
    // assertCallerCanReviewGroupActionDocs 同一判斷。本隊幹部一律可審、不讀權限；非幹部只認 admin／super_admin
    // 或 team.manage_all（仍用 getCallerAccessContext 系，含預設權限回退）。
    async callerMayReviewJoin(ctx) {
      const caller = str(ctx?.callerUid);
      if (!caller) return false;
      const team = await loadTeam(ctx);
      if (!team) return false;
      if (helpers.isTeamStaffForData(team.data, caller) === true) return true;
      const access = await loadCallableAccess(ctx);
      const role = str(access.role);
      return role === "admin" || role === "super_admin" || !!access.hasPermission("team.manage_all");
    },

    // approve／reject：收件者等於 applicantUid。broadcast：收件者是該隊幹部且不是呼叫者。
    async recipientIsReviewTarget(ctx) {
      const identities = recipientIdentities(ctx);
      if (identities.length === 0) return false;
      if (!isBroadcastSource(ctx?.source)) {
        const applicant = str(ctx?.keys?.applicantUid);
        return applicant !== "" && identities.includes(applicant);
      }
      const caller = str(ctx?.callerUid);
      if (!caller || identities.includes(caller)) return false;
      const team = await loadTeam(ctx);
      if (!team) return false;
      return identities.some((uid) => helpers.isTeamStaffForData(team.data, uid) === true);
    },

    // 隊伍存在，且呼叫者是幹部，或 Rules 對齊具備 team.manage_all／team.create（與 canManageTeamRoles 同碼）。
    // （T-090b 審查 P1：取代原「只認 team.manage_all」，team.create 持有者在 A 建立自己不在職員欄位的俱樂部時會被拒。）
    async callerMayAssignTeamRole(ctx) {
      const caller = str(ctx?.callerUid);
      if (!caller) return false;
      const team = await loadTeam(ctx);
      if (!team) return false;
      if (helpers.isTeamStaffForData(team.data, caller) === true) return true;
      const access = await readAccess(ctx);
      return access.hasPermission("team.manage_all") || access.hasPermission("team.create");
    },

    // 隊伍存在且不是自建俱樂部（管理端／legacy）。重用同一次決策已讀的隊伍文件，不多讀。
    async teamIsNotUserCreated(ctx) {
      const team = await loadTeam(ctx);
      return !!team && !isUserCreatedTeam(team.data);
    },

    // 與指派欄位檢查分開，讓決策層在 R5 log 模式也能靜默略過非成員。
    recipientMayReceiveTeamAssignment: mayReceiveAssignment,

    // captain 對 captainUid；leader 對 leaderUids 或 leaderUid；coach 對 coachUids。member 不在此查（回 false）。
    async recipientMatchesAssignment(ctx) {
      const identities = recipientIdentities(ctx);
      if (identities.length === 0) return false;
      const role = assignmentRoleOf(ctx);
      if (role !== "captain" && role !== "leader" && role !== "coach") return false;
      const team = await loadTeam(ctx);
      if (!team) return false;
      if (!await mayReceiveAssignment(ctx)) return false;
      const data = team.data;
      let field = [];
      if (role === "captain") field = [str(data.captainUid)];
      else if (role === "leader") field = [...trimmedList(data.leaderUids), str(data.leaderUid)];
      else field = trimmedList(data.coachUids);
      const allowed = field.filter(Boolean);
      return identities.some((uid) => allowed.includes(uid));
    },
  };
}

module.exports = { createTeamQueries };
