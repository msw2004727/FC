"use strict";

/**
 * 俱樂部最高職位鏡像（站長 12-11 選乙、12-13 確認設計 round6）：主站 teams 職位 → users/{uid}.clubRoleTop。
 *
 * 只給前端「以最高身分顯示」用（主席／經理／教練的專屬底色與標籤）；權限判斷一律不看這個欄位。
 * clubRoleTop：'captain'（主席）| 'leader'（經理）| 'coach'（教練）；沒有職位時刪除欄位。clubRoleTopAt：寫入時間。
 *
 * 職位解析與 FC-B src/features/clubs/data/team-detail-model.ts getTeamStaffIdentity 相同（俱樂部頁看到的職位）：
 *   - 主席：captainUid（非空字串）。不退回 creatorUid／ownerUid（那是賽事代表的定義，見 cp-club-mirror.js）。
 *   - 經理：leaderUids 是陣列就只用陣列（空陣列也不退回）；否則用 leaderUid。
 *   - 教練：coachUids 陣列。
 * 多個俱樂部取最高：主席 > 經理 > 教練。
 *
 * 觸發器 onTeamStaffMirror 與回填腳本 scripts/backfill-club-role-top.js 共用本檔純函式，全 repo 只有這一份。
 * 不依賴 users.teamIds（業務 id 不一定等於 teams 文件 id，R-ID 橋接）：從 teams 職位欄位出發、以 uid 反查。
 */

const REGION = "asia-east1";
const TEAMS_COLLECTION = "teams";
const USERS_COLLECTION = "users";
const ROLE_RANK = Object.freeze({ captain: 3, leader: 2, coach: 1 });
const CLUB_ROLES = Object.freeze(["captain", "leader", "coach"]);
// 一次職位變動最多處理的人數（正常一次 1～3 人；異常大量時記錯誤讓回填補）。
const MAX_AFFECTED_UIDS = 60;
// 平台重試超過這個時間的舊事件直接丟（現況以回填補），避免舊事件在很久之後重跑。
const MAX_EVENT_AGE_MS = 30 * 60 * 1000;
const UID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function cleanUid(v) {
  return typeof v === "string" && v.length > 0 && UID_RE.test(v) ? v : null;
}

/** 單一俱樂部的職位名單（與 getTeamStaffIdentity 相同規則）。 */
function staffFromTeam(teamData) {
  const data = teamData && typeof teamData === "object" ? teamData : {};
  const captain = new Set();
  const leader = new Set();
  const coach = new Set();
  const cap = cleanUid(data.captainUid);
  if (cap) captain.add(cap);
  if (Array.isArray(data.leaderUids)) {
    for (const v of data.leaderUids) {
      const uid = cleanUid(v);
      if (uid) leader.add(uid);
    }
  } else {
    const single = cleanUid(data.leaderUid);
    if (single) leader.add(single);
  }
  if (Array.isArray(data.coachUids)) {
    for (const v of data.coachUids) {
      const uid = cleanUid(v);
      if (uid) coach.add(uid);
    }
  }
  return { captain, leader, coach };
}

/** 某人在某俱樂部的職位（同一隊身兼多職取最高）；沒有回 null。 */
function roleInTeam(uid, teamData) {
  const staff = staffFromTeam(teamData);
  for (const role of CLUB_ROLES) {
    if (staff[role].has(uid)) return role;
  }
  return null;
}

/** 多個俱樂部取最高職位。 */
function topRoleOf(uid, teamDatas) {
  let best = null;
  for (const data of teamDatas || []) {
    const role = roleInTeam(uid, data);
    if (role && (!best || ROLE_RANK[role] > ROLE_RANK[best])) best = role;
  }
  return best;
}

/** 職位有變的人（上任、卸任、換職位）；職位以外的欄位改動回空陣列。 */
function affectedUids(beforeData, afterData) {
  const a = staffFromTeam(beforeData);
  const b = staffFromTeam(afterData);
  const out = new Set();
  for (const role of CLUB_ROLES) {
    for (const uid of a[role]) if (!b[role].has(uid)) out.add(uid);
    for (const uid of b[role]) if (!a[role].has(uid)) out.add(uid);
  }
  return [...out].sort();
}

/** 全部俱樂部 → uid 最高職位對照（回填用）。 */
function buildTopRoleMap(teamDatas) {
  const map = new Map();
  for (const data of teamDatas || []) {
    const staff = staffFromTeam(data);
    for (const role of CLUB_ROLES) {
      for (const uid of staff[role]) {
        const cur = map.get(uid);
        if (!cur || ROLE_RANK[role] > ROLE_RANK[cur]) map.set(uid, role);
      }
    }
  }
  return map;
}

/** 現有值 → 該不該寫、寫什麼。'set' 帶 role；'clear' 刪欄位；'none' 不動。 */
function planUserWrite(currentValue, nextRole) {
  const cur = CLUB_ROLES.includes(currentValue) ? currentValue : null;
  if (nextRole && nextRole !== cur) return { action: "set", role: nextRole };
  if (!nextRole && currentValue !== undefined && currentValue !== null) return { action: "clear" };
  return { action: "none" };
}

function maskUid(uid) {
  const s = String(uid || "");
  return s.length <= 6 ? "***" : `${s.slice(0, 4)}…${s.slice(-2)}`;
}

function eventAgeMs(event, nowMs) {
  const eventMs = Date.parse(String(event?.time || ""));
  return Number.isFinite(eventMs) ? Math.max(0, nowMs - eventMs) : 0;
}

/** 反查某人目前擔任職位的所有俱樂部文件（4 個單欄位查詢，自動索引）。 */
async function queryStaffTeams(tx, db, uid) {
  const col = db.collection(TEAMS_COLLECTION);
  const snaps = await Promise.all([
    tx.get(col.where("captainUid", "==", uid)),
    tx.get(col.where("leaderUids", "array-contains", uid)),
    tx.get(col.where("leaderUid", "==", uid)),
    tx.get(col.where("coachUids", "array-contains", uid)),
  ]);
  const byId = new Map();
  for (const snap of snaps) for (const doc of snap.docs) byId.set(doc.id, doc.data());
  return [...byId.values()];
}

/**
 * 觸發器 handler（可注入，供單元測試直接呼叫）。
 * 冪等：不信事件 payload 的職位，在 transaction 內重讀 users 與反查 teams 現況後決定；值相同不寫。
 * users 文件以 uid 定位；找不到時用 findUserDocId（主站 findUserDocByUidOrLineUserId）找舊資料，再找不到就略過（不建立 users）。
 */
function createOnTeamStaffMirrorHandler({ db, FieldValue, logger, findUserDocId = null, now = () => Date.now() }) {
  return async (event) => {
    const before = event?.data?.before;
    const after = event?.data?.after;
    const uids = affectedUids(before?.exists ? before.data() : null, after?.exists ? after.data() : null);
    if (uids.length === 0) return { status: "unchanged" };
    const ageMs = eventAgeMs(event, now());
    if (ageMs > MAX_EVENT_AGE_MS) {
      logger.warn("[onTeamStaffMirror] stale event dropped; resync with scripts/backfill-club-role-top.js", {
        ageMinutes: Math.round(ageMs / 60000),
        affected: uids.length,
      });
      return { status: "stale" };
    }
    if (uids.length > MAX_AFFECTED_UIDS) {
      logger.error("[onTeamStaffMirror] too many affected uids; resync with backfill", { affected: uids.length });
      return { status: "too-many" };
    }
    const counts = { set: 0, clear: 0, none: 0, missing: 0 };
    for (const uid of uids) {
      let userRef = db.collection(USERS_COLLECTION).doc(uid);
      const direct = await userRef.get();
      if (!direct.exists) {
        const docId = typeof findUserDocId === "function" ? await findUserDocId(uid) : null;
        if (!docId) {
          counts.missing += 1;
          continue;
        }
        userRef = db.collection(USERS_COLLECTION).doc(docId);
      }
      const plan = await db.runTransaction(async (tx) => {
        const userSnap = await tx.get(userRef);
        if (!userSnap.exists) return { action: "missing" };
        const teams = await queryStaffTeams(tx, db, uid);
        const next = planUserWrite(userSnap.get("clubRoleTop"), topRoleOf(uid, teams));
        if (next.action === "set") {
          tx.update(userRef, { clubRoleTop: next.role, clubRoleTopAt: FieldValue.serverTimestamp() });
        } else if (next.action === "clear") {
          tx.update(userRef, { clubRoleTop: FieldValue.delete(), clubRoleTopAt: FieldValue.serverTimestamp() });
        }
        return next;
      });
      counts[plan.action] = (counts[plan.action] || 0) + 1;
      if (plan.action === "set" || plan.action === "clear") {
        logger.info("[onTeamStaffMirror] clubRoleTop written", { uid: maskUid(uid), action: plan.action, role: plan.role || null });
      }
    }
    if (counts.missing > 0) logger.warn("[onTeamStaffMirror] user doc not found, skipped", { missing: counts.missing });
    return { status: "done", ...counts };
  };
}

const TRIGGER_OPTIONS = Object.freeze({
  region: REGION,
  document: `${TEAMS_COLLECTION}/{teamId}`,
  database: "(default)",
  memory: "256MiB",
  cpu: "gcf_gen1",
  timeoutSeconds: 60,
  maxInstances: 2,
  retry: true,
});

function createClubRoleTopMirrorExports({ onDocumentWritten, db, FieldValue, logger, findUserDocId }) {
  return {
    onTeamStaffMirror: onDocumentWritten(
      { ...TRIGGER_OPTIONS },
      createOnTeamStaffMirrorHandler({ db, FieldValue, logger, findUserDocId }),
    ),
  };
}

module.exports = {
  CLUB_ROLES,
  ROLE_RANK,
  MAX_AFFECTED_UIDS,
  MAX_EVENT_AGE_MS,
  staffFromTeam,
  roleInTeam,
  topRoleOf,
  affectedUids,
  buildTopRoleMap,
  planUserWrite,
  maskUid,
  createOnTeamStaffMirrorHandler,
  createClubRoleTopMirrorExports,
};
