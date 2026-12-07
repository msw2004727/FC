"use strict";

/**
 * T-090h 自建俱樂部轉移經理 Callable（transferUserTeam）。
 * 顧問裁定（§6.3.16）：只限 createdVia==='user_capability'；呼叫者須為 OWNER_FIELDS 本人；
 * 新經理須為現有成員（users.teamIds 含該隊）且非本人；直接轉移、不需新經理同意；舊經理降為一般成員（保留會籍）。
 * 同一個 transaction（先讀後寫）：去重文件、俱樂部、兩位使用者都在交易內讀，並發轉移只會成功一次。
 * users 形狀比照 reviewTeamJoin：teamIds 不變，teamId／teamName 空才補；不觸發角色自動升級（B5）。
 * 站內信在交易提交後發出，失敗不回滾轉移（R-CF-003）。
 * 2026-12-07 俱樂部統一（站長 Q3，取代上段「只限 user_capability、只限擁有者本人」）：
 *  - 所有俱樂部都能用；呼叫者須為 OWNER_FIELDS 本人，或 admin／super_admin／有效 team.manage_all（代轉）。
 *  - 代轉時「舊經理」＝文件 captainUid（可為空），降級與通知對象是舊經理，不是呼叫者。
 *  - 新經理的自建上限只在被轉的俱樂部是自建時檢查（防繞過 createUserTeam 上限）。
 *  - 會籍比對文件 id 或舊格式公開 id（teams.id 欄位）；users 主隊補值沿用比對到的那個 id。
 */

const { normalizeId, isUserCreatedTeam, ROLE_LABELS } = require("./team-membership-core");
const { hasEffectivePermission } = require("./team-permission");
const { buildInboxMessageDoc } = require("./inbox-message-doc");
const { formatTaipeiDateTime } = require("./notification-fields");
const { MAX_USER_CREATED_TEAMS } = require("./user-team-create");

// 與 team-member-removal.js／deleteTeam 的 OWNER_FIELDS 相同；轉移後三欄都改為新經理，舊經理才真正失去擁有者身分。
const OWNER_FIELDS = Object.freeze(["captainUid", "creatorUid", "ownerUid"]);
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
// 沿用 _regDedupe（已有 expiresAt TTL）；文件 id 含 callerUid，不同使用者同一 requestId 互不影響。
// 報名類 key 是客戶端給的任意 requestId，理論上可刻意填成 team_transfer_ 開頭；讀到時以 kind／callerUid／參數比對，
// 不符一律回 TRANSFER_REQUEST_ID_CONFLICT（fail-closed，不會誤判成已轉移）。
const DEDUPE_COLLECTION = "_regDedupe";
const DEDUPE_TTL_MS = 24 * 60 * 60 * 1000;

const isPlainObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isBlank = value => value === undefined || value === null || (typeof value === "string" && !value.trim());
const ADMIN_ROLES = new Set(["admin", "super_admin"]);

// 不分建立來源：OWNER_FIELDS 任一嚴格等於 uid（同 deleteTeam isTeamOwner）。
function isTeamOwnerAnySource(team, uid) {
  return typeof uid === "string" && uid.length > 0 && OWNER_FIELDS.some(field => team[field] === uid);
}

// 會籍 id：文件 id 優先；非自建俱樂部另認舊格式公開 id（teams.id 欄位），自建俱樂部只認文件 id（同通知本隊檢查 teamMemberIds）。
// 回傳 users.teamIds 中實際比對到的那個，查無回空字串。
function findMembershipId(userData, teamDocId, team) {
  // Opus 審 F3：非自建俱樂部另認單數 users.teamId（舊格式成員可能只有它，同 Rules isTeamMemberUid）；自建維持只認 teamIds。
  const ids = Array.isArray(userData?.teamIds) ? [...userData.teamIds] : [];
  if (!isUserCreatedTeam(team) && typeof userData?.teamId === "string" && userData.teamId) ids.push(userData.teamId);
  if (ids.includes(teamDocId)) return teamDocId;
  if (isUserCreatedTeam(team)) return "";
  const publicId = typeof team?.id === "string" ? team.id.trim() : "";
  return publicId && ids.includes(publicId) ? publicId : "";
}

function buildDedupeId(callerUid, requestId) {
  return `team_transfer_${callerUid}_${requestId}`;
}

// 寫入 Firestore 前把 undefined 換成 null（Admin SDK 預設遇 undefined 會拋錯）；FieldValue 等物件原樣保留。
function nullifyUndefined(data) {
  const out = {};
  for (const [key, value] of Object.entries(data)) {
    out[key] = value === undefined ? null
      : Array.isArray(value) ? value.map(item => item === undefined ? null : item) : value;
  }
  return out;
}

function hasForeignIdentity(userData, uid) {
  return ["uid", "lineUserId"].some(field => {
    const value = userData[field];
    return value !== undefined && value !== null && value !== "" && value !== uid;
  });
}

function displayNameOf(userData) {
  return String(userData?.displayName || userData?.name || "").trim();
}

// 同 A team-detail.js#_buildTeamStaffRemovalUpdates：依 uid 移除，名字陣列依索引成對移除；只回有變動的欄位。
function buildStaffRemoval(team, uid) {
  const updates = {};
  const removeUid = list => (Array.isArray(list) ? list : []).filter(value => value !== uid);
  const removePaired = (names, uids) => (Array.isArray(names) ? names : [])
    .filter((_, index) => !(Array.isArray(uids) && uids[index] === uid));

  const leaderUids = Array.isArray(team.leaderUids) ? team.leaderUids : [];
  if (leaderUids.includes(uid) || team.leaderUid === uid) {
    const nextLeaderUids = removeUid(leaderUids);
    const leaderNames = Array.isArray(team.leaders) ? team.leaders : (team.leader ? [team.leader] : []);
    const nextLeaderNames = removePaired(leaderNames, leaderUids);
    updates.leaderUids = nextLeaderUids;
    updates.leaders = nextLeaderNames;
    updates.leaderNames = Array.isArray(team.leaderNames)
      ? removePaired(team.leaderNames, leaderUids) : nextLeaderNames;
    if (team.leaderUid === uid || !nextLeaderUids.includes(team.leaderUid)) updates.leaderUid = nextLeaderUids[0] || null;
    if (!team.leader || !nextLeaderNames.includes(team.leader)) updates.leader = nextLeaderNames[0] || "";
  }
  const coachUids = Array.isArray(team.coachUids) ? team.coachUids : [];
  if (coachUids.includes(uid)) {
    const nextCoachNames = removePaired(team.coaches, coachUids);
    updates.coachUids = removeUid(coachUids);
    updates.coaches = nextCoachNames;
    updates.coachNames = Array.isArray(team.coachNames) ? removePaired(team.coachNames, coachUids) : nextCoachNames;
  }
  return updates;
}

// teamIds 不變；teamId 空時補成本隊（主隊），teamId 已是本隊但 teamName 空時只補名字（同 reviewTeamJoin 主隊語意）。
function buildPrimaryTeamFill(userData, teamId, teamName) {
  if (isBlank(userData.teamId)) return { teamId, teamName };
  if (userData.teamId === teamId && isBlank(userData.teamName)) return { teamName };
  return null;
}

function buildTransferNotices({ teamName, oldName, newName, byAdmin = false, actorName = "" }) {
  // 非經理本人的擁有者（舊格式俱樂部的 creatorUid／ownerUid）轉移時，以操作者名義通知。
  if (!byAdmin && actorName) {
    return {
      newOwner: {
        title: "俱樂部經理轉移",
        body: `「${actorName}」已將「${teamName}」俱樂部的經理轉移給您。`,
      },
      oldOwner: {
        title: "俱樂部經理轉移",
        body: `「${actorName}」已將「${teamName}」俱樂部的經理轉移給「${newName}」，您仍保留一般成員身分。`,
      },
    };
  }
  if (byAdmin) {
    return {
      newOwner: {
        title: "俱樂部經理轉移",
        body: `管理員已將「${teamName}」俱樂部的經理轉移給您。`,
      },
      oldOwner: {
        title: "俱樂部經理轉移",
        body: `管理員已將「${teamName}」俱樂部的經理轉移給「${newName}」，您仍保留一般成員身分。`,
      },
    };
  }
  return {
    newOwner: {
      title: "俱樂部經理轉移",
      body: `「${oldName}」已將「${teamName}」俱樂部的經理轉移給您。`,
    },
    oldOwner: {
      title: "俱樂部經理轉移",
      body: `您已將「${teamName}」俱樂部的經理轉移給「${newName}」，您仍保留一般成員身分。`,
    },
  };
}

// 交易提交後執行；失敗只記錄並反映在回傳摘要（不含 UID），不拋出。
async function sendTransferNotices({ db, FieldValue, logger, now }, notices) {
  const outcomes = await Promise.allSettled(notices.map(async ({ recipientUid, title, body, fromUid }) => {
    const ref = db.collection("users").doc(recipientUid).collection("inbox").doc();
    const doc = buildInboxMessageDoc({
      id: ref.id,
      title,
      body,
      preview: body.length > 40 ? body.slice(0, 40) + "..." : body,
      type: "system",
      typeName: "系統",
      time: formatTaipeiDateTime(now()),
      senderName: "系統",
      fromUid,
    }, { createdAt: FieldValue.serverTimestamp() });
    await ref.create(doc);
    return "written";
  }));
  const summary = {};
  notices.forEach(({ kind }, index) => {
    const outcome = outcomes[index];
    summary[kind] = outcome.status === "fulfilled" ? outcome.value : "failed";
    if (outcome.status === "rejected") {
      const code = outcome.reason?.code;
      logger.error("[transferUserTeam] notification failed", {
        function: "transferUserTeam", stage: "notify", kind,
        code: typeof code === "string" || typeof code === "number" ? code : null,
      });
    }
  });
  return summary;
}

function createTransferUserTeamHandler({
  db, HttpsError, FieldValue, buildOperationLogPayload, logger = console, now = Date.now,
  maxUserCreatedTeams = MAX_USER_CREATED_TEAMS,
}) {
  return async function transferUserTeamHandler(request) {
    let stage = "input";
    let attempts = 0;
    let committed = null;
    // 只有本模組固定的原因碼可以回給前端；SDK／底層錯誤一律不外洩。
    const safeErrors = new Set();
    const fail = (code, reason) => {
      const error = new HttpsError(code, reason);
      safeErrors.add(error);
      throw error;
    };
    try {
      const callerUid = request?.auth?.uid;
      if (typeof callerUid !== "string" || !callerUid) fail("unauthenticated", "AUTH_REQUIRED");
      if (normalizeId(callerUid) !== callerUid) fail("invalid-argument", "INVALID_CALLER_UID");
      const input = request?.data;
      if (!isPlainObject(input)) fail("invalid-argument", "TRANSFER_USER_TEAM_INVALID_INPUT");
      if (!Object.keys(input).every(key => ["teamId", "newOwnerUid", "requestId"].includes(key))) {
        fail("invalid-argument", "TRANSFER_USER_TEAM_UNKNOWN_FIELD");
      }
      const teamId = normalizeId(input.teamId);
      const newOwnerUid = normalizeId(input.newOwnerUid);
      // 只收原樣通過 normalizeId 的單一路徑段（不 trim 成另一個 id）。
      if (!teamId || teamId !== input.teamId || !newOwnerUid || newOwnerUid !== input.newOwnerUid) {
        fail("invalid-argument", "TRANSFER_USER_TEAM_INVALID_INPUT");
      }
      if (typeof input.requestId !== "string" || !REQUEST_ID_RE.test(input.requestId)) {
        fail("invalid-argument", "TRANSFER_USER_TEAM_INVALID_REQUEST_ID");
      }
      const requestId = input.requestId;
      if (newOwnerUid === callerUid) fail("invalid-argument", "TRANSFER_TO_SELF");

      const dedupeRef = db.collection(DEDUPE_COLLECTION).doc(buildDedupeId(callerUid, requestId));
      const teamRef = db.collection("teams").doc(teamId);
      const callerRef = db.collection("users").doc(callerUid);
      const newOwnerRef = db.collection("users").doc(newOwnerUid);
      const issuedAt = new Date(now());
      const opRef = db.collection("operationLogs")
        .doc(`op_${issuedAt.getTime()}_${Math.random().toString(36).slice(2, 8)}`);

      // 保留 SDK retry：交易內不得把 ABORTED 轉成 HttpsError。
      committed = await db.runTransaction(async tx => {
        attempts += 1;
        // 先全部讀（擁有者本人：4 次單文件讀；代轉另加角色權限、個別授權、舊經理各 1 次；自建俱樂部另加 1 次上限查詢；舊格式俱樂部的建立者／擁有者另加最多 2 份 users），再寫。
        stage = "dedupe";
        const dedupe = await tx.get(dedupeRef);
        // 冪等先於權限：已成功的請求重送時呼叫者已不是擁有者，仍回同一結果、不重寫、不重發通知。
        if (dedupe.exists) {
          const prior = dedupe.data() || {};
          if (prior.kind !== "team_transfer" || prior.callerUid !== callerUid
            || prior.teamId !== teamId || prior.newOwnerUid !== newOwnerUid) {
            fail("failed-precondition", "TRANSFER_REQUEST_ID_CONFLICT");
          }
          return { response: { ok: true, teamId, newOwnerUid, deduplicated: true }, notices: null };
        }
        stage = "team";
        const teamSnap = await tx.get(teamRef);
        if (!teamSnap.exists) fail("not-found", "TEAM_NOT_FOUND");
        const team = teamSnap.data() || {};
        // 12-07 俱樂部統一：不再拒絕 legacy 與管理端建立的俱樂部（站長 Q3）。
        const userCreated = isUserCreatedTeam(team);

        stage = "users";
        const callerSnap = await tx.get(callerRef);
        const callerData = callerSnap.exists ? callerSnap.data() || {} : {};
        if (hasForeignIdentity(callerData, callerUid)) fail("failed-precondition", "USER_IDENTITY_MISMATCH");
        const role = typeof callerData.role === "string" ? callerData.role.trim() : "";

        stage = "authorization";
        const callerIsOwner = isTeamOwnerAnySource(team, callerUid);
        let byAdmin = false;
        if (!callerIsOwner) {
          // 代轉：admin／super_admin，或 Rules 語意的有效 team.manage_all（只讀角色權限文件與個別授權，不回退預設權限）。
          if (!ADMIN_ROLES.has(role)) {
            const roleId = normalizeId(role);
            const roleDoc = roleId && role !== "user" ? await tx.get(db.collection("rolePermissions").doc(roleId)) : null;
            const grant = await tx.get(db.collection("userPermissionGrants").doc(callerUid));
            const sources = {
              role,
              roleDoc: roleDoc?.exists ? roleDoc.data() || {} : null,
              grantDoc: grant.exists ? grant.data() || {} : null,
            };
            if (!hasEffectivePermission(sources, "team.manage_all")) fail("permission-denied", "TEAM_TRANSFER_DENIED");
          }
          byAdmin = true;
        }
        // 舊經理＝文件 captainUid；captainUid 空時，擁有者本人轉移＝呼叫者，代轉＝無（只設新經理）。
        // （Flash 初審 #2：舊格式俱樂部的 creatorUid／ownerUid 可能不是 captainUid，不能把呼叫者當舊經理。）
        const oldOwnerUid = normalizeId(team.captainUid) || (callerIsOwner ? callerUid : "");
        if (newOwnerUid === oldOwnerUid) fail("invalid-argument", "TRANSFER_TO_SELF");

        const newOwnerSnap = await tx.get(newOwnerRef);
        if (!newOwnerSnap.exists) fail("not-found", "NEW_OWNER_NOT_FOUND");
        const newOwnerData = newOwnerSnap.data() || {};
        if (hasForeignIdentity(newOwnerData, newOwnerUid)) fail("failed-precondition", "NEW_OWNER_IDENTITY_MISMATCH");
        // 會籍認 users.teamIds 含文件 id 或舊格式公開 id。
        const newOwnerMemberId = findMembershipId(newOwnerData, teamSnap.id, team);
        if (!newOwnerMemberId) fail("failed-precondition", "NEW_OWNER_NOT_MEMBER");
        let oldOwnerSnap = null;
        if (oldOwnerUid && oldOwnerUid !== callerUid) {
          oldOwnerSnap = await tx.get(db.collection("users").doc(oldOwnerUid));
        }
        const oldOwnerData = oldOwnerUid === callerUid ? callerData
          : (oldOwnerSnap?.exists ? oldOwnerSnap.data() || {} : {});
        // 顧問 §3.1367 第 1 點（F2 採 a）：三欄一律改成新經理；被移除的建立者／擁有者（和舊經理、新經理不同人）也要通知。
        // 交易讀在寫之前：最多再讀 2 份 users 文件（舊格式俱樂部才會發生）。
        // 同一人同時是建立者與擁有者只讀一次、只發一則（Flash 初審 F2-#3）；normalizeId 已擋非法路徑段。
        stage = "formerHolders";
        const formerHolders = [];
        const seenHolders = new Set([oldOwnerUid, newOwnerUid]);
        for (const [kind, field] of [["formerCreator", "creatorUid"], ["formerOwner", "ownerUid"]]) {
          const uid = normalizeId(team[field]);
          if (!uid || seenHolders.has(uid)) continue;
          seenHolders.add(uid);
          const snap = uid === callerUid ? callerSnap : await tx.get(db.collection("users").doc(uid));
          if (snap.exists) formerHolders.push({ kind, uid });
        }
        // 審查 P2：轉移不得繞過 createUserTeam 的每人自建上限；只在被轉的是自建俱樂部時檢查（官方俱樂部不計入上限）。
        if (userCreated) {
          stage = "quota";
          const newOwnerOwned = await tx.get(db.collection("teams").where("creatorUid", "==", newOwnerUid)
            .where("createdVia", "==", "user_capability").limit(maxUserCreatedTeams + 1));
          if (newOwnerOwned.docs.length >= maxUserCreatedTeams) fail("resource-exhausted", "NEW_OWNER_TEAM_LIMIT");
        }

        const teamName = typeof team.name === "string" && team.name.trim() ? team.name.trim() : teamSnap.id;
        const newName = displayNameOf(newOwnerData);
        const oldName = displayNameOf(oldOwnerData) || "經理";
        const operator = String(callerData.displayName || "").trim() || ROLE_LABELS[role] || "系統";

        // 舊經理降為一般成員：三個擁有者欄位與經理名字改為新經理；舊經理與新經理若在領隊／教練名單一併移除
        // （新經理只剩經理身分，審查 P3）。代轉時呼叫者（管理員）不動。
        const oldRemoval = oldOwnerUid ? buildStaffRemoval(team, oldOwnerUid) : {};
        const afterOld = { ...team, ...oldRemoval };
        const teamUpdate = {
          ...oldRemoval,
          ...buildStaffRemoval(afterOld, newOwnerUid),
          ...Object.fromEntries(OWNER_FIELDS.map(field => [field, newOwnerUid])),
          captain: newName,
          captainName: newName,
          updatedAt: FieldValue.serverTimestamp(),
        };

        stage = "commit";
        tx.update(teamRef, nullifyUndefined(teamUpdate));
        const newOwnerFill = buildPrimaryTeamFill(newOwnerData, newOwnerMemberId, teamName);
        if (newOwnerFill) tx.update(newOwnerRef, nullifyUndefined(newOwnerFill));
        // 舊經理保留會籍：只在 users 文件存在且本來就是成員時補主隊（代轉時讀的是舊經理文件，不是呼叫者）。
        const oldOwnerExists = oldOwnerUid === callerUid ? callerSnap.exists : !!oldOwnerSnap?.exists;
        const oldOwnerMemberId = oldOwnerUid ? findMembershipId(oldOwnerData, teamSnap.id, team) : "";
        const oldOwnerFill = oldOwnerExists && oldOwnerMemberId
          ? buildPrimaryTeamFill(oldOwnerData, oldOwnerMemberId, teamName) : null;
        if (oldOwnerFill) tx.update(db.collection("users").doc(oldOwnerUid), nullifyUndefined(oldOwnerFill));
        tx.set(opRef, nullifyUndefined({
          ...buildOperationLogPayload({
            operator,
            type: "team_transfer",
            typeName: "轉移俱樂部經理",
            content: byAdmin || oldOwnerUid !== callerUid
              ? `${operator} 代為將「${teamName}」的經理由「${oldName}」轉移給「${newName || "成員"}」`
              : `${oldName} 將「${teamName}」的經理轉移給「${newName || "成員"}」`,
            now: issuedAt,
          }),
          actorUid: callerUid,
          targetUid: newOwnerUid,
          teamId: teamSnap.id,
          source: "callable",
          // 顧問 §3.1367：轉移前三個擁有者欄位原值，供管理員復原。
          // 存原始值（不 trim、不正規化；欄位不存在存 null），復原時照抄（Flash 初審 F2-#1）。
          previousOwners: {
            captainUid: team.captainUid === undefined ? null : team.captainUid,
            creatorUid: team.creatorUid === undefined ? null : team.creatorUid,
            ownerUid: team.ownerUid === undefined ? null : team.ownerUid,
          },
        }));
        tx.create(dedupeRef, nullifyUndefined({
          callerUid,
          kind: "team_transfer",
          teamId,
          newOwnerUid,
          createdAt: FieldValue.serverTimestamp(),
          expiresAt: new Date(now() + DEDUPE_TTL_MS),
        }));

        const actorName = !byAdmin && oldOwnerUid !== callerUid ? operator : "";
        const text = buildTransferNotices({ teamName, oldName, newName: newName || "成員", byAdmin, actorName });
        const notices = [{ kind: "newOwner", recipientUid: newOwnerUid, fromUid: callerUid, ...text.newOwner }];
        // 舊經理通知：代轉且原本沒有經理（captainUid 空）時不發；舊經理 users 文件不存在也不發。
        if (oldOwnerUid && oldOwnerExists) {
          notices.push({ kind: "oldOwner", recipientUid: oldOwnerUid, fromUid: callerUid, ...text.oldOwner });
        }
        for (const { kind, uid } of formerHolders) {
          notices.push({
            kind, recipientUid: uid, fromUid: callerUid,
            title: "俱樂部經理轉移",
            body: `「${teamName}」俱樂部的經理已轉移給「${newName || "成員"}」，您不再是這個俱樂部的建立者／擁有者。`,
          });
        }
        return {
          response: { ok: true, teamId: teamSnap.id, newOwnerUid, deduplicated: false },
          notices,
        };
      });
    } catch (error) {
      const aborted = error?.code === 10 || error?.code === "aborted" || error?.code === "ABORTED";
      const known = safeErrors.has(error);
      const code = known ? error.code : (aborted ? "aborted" : "internal");
      const reason = known ? error.message : (aborted ? "TRANSFER_USER_TEAM_RETRY" : "TRANSFER_USER_TEAM_FAILED");
      // 結構化 log 只留固定欄位，不寫 UID、teamId、requestId 或底層錯誤訊息。
      logger.error("[transferUserTeam] failed", { function: "transferUserTeam", stage, attempts, code, reason });
      throw new HttpsError(code, reason);
    }
    // 交易已提交：通知在 try 之外，失敗不會變成轉移失敗。
    const notification = committed.notices
      ? await sendTransferNotices({ db, FieldValue, logger, now }, committed.notices)
      : null;
    return { ...committed.response, notification };
  };
}

function createTransferUserTeamCallable({ onCall, ...dependencies }) {
  return onCall({ region: "asia-east1" }, createTransferUserTeamHandler(dependencies));
}

module.exports = {
  createTransferUserTeamCallable,
  createTransferUserTeamHandler,
  buildStaffRemoval,
  buildDedupeId,
  OWNER_FIELDS,
};
