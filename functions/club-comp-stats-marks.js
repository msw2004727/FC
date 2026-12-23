"use strict";

/**
 * 俱樂部賽事數據：主 codebase 寫「只重做投影」標記（計畫書 v2.1 §3.5、§3.7、§3.8；顧問 §3.1365 第 2 點）。
 *
 * - 標記位置 asia-main cpClubDirty/{teamId}__proj（functions-cp 工作者 cpOnClubDirty 處理）；欄位與鍵格式同
 *   functions-cp/src/cp/club-stats-registry.ts（projKey、DIRTY_COLLECTION），共用向量
 *   functions-cp/test/fixtures/club-stats-vectors.json 兩邊都驗。
 * - teams：不另開觸發器（teams 每次瀏覽都會寫）。併進既有鏡像觸發器 onTeamWrittenForCompetitions 的處理函式：
 *   先比「成員判斷會用到的欄位」，沒變 0 讀 0 寫；有變（或俱樂部被刪）才盲寫一筆標記。
 * - users：只聽刪除事件（onDocumentDeleted；一般寫入不會觸發，不增加呼叫數）。刪帳號 → 對他所屬的每一隊寫標記，
 *   投影時這個 uid 已無 users 文件 → 公開投影立刻拿掉（賽事庫資料仍由站長用 adminRemoveUserData 逐件確認）。
 */

const { isDeepStrictEqual } = require("util");

const CP_DATABASE_ID = "asia-main";
const DIRTY_COLLECTION = "cpClubDirty";
const PROJ_SUFFIX = "__proj";
const SPORT_SUFFIX = "__sport";
// 與 functions-cp/src/cp/context.ts TEAM_ID_RE 相同
const TEAM_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
// 成員判斷（functions-cp main-profile.ts isLiveClubMember）會用到的 teams 欄位：人數、自訂 id、幹部
const MEMBER_FIELDS = Object.freeze(["members", "id", "captainUid", "creatorUid", "ownerUid", "leaderUid", "leaderUids", "coachUids"]);
// 刪帳號時找他擔任幹部的俱樂部（users.teamIds 不一定含幹部隊）
const STAFF_STRING_FIELDS = Object.freeze(["captainUid", "creatorUid", "ownerUid", "leaderUid"]);
const STAFF_LIST_FIELDS = Object.freeze(["leaderUids", "coachUids"]);
const STAFF_SCAN = 20;
// 單一 batch 寫入上限 500；留餘裕
const MARK_BATCH = 400;

function projKey(teamId) {
  return `${teamId}${PROJ_SUFFIX}`;
}

function sportKey(teamId) {
  return `${teamId}${SPORT_SUFFIX}`;
}

function pickMemberFields(data) {
  const out = {};
  if (!data || typeof data !== "object") return out;
  for (const f of MEMBER_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(data, f)) out[f] = data[f];
  }
  return out;
}

/**
 * teams 寫入要不要寫投影標記：建立不寫（還沒有任何賽事數據）；刪除要寫；更新時成員判斷欄位有變才寫。
 */
function teamWriteNeedsProjMark(beforeExists, beforeData, afterExists, afterData) {
  if (!beforeExists) return false;
  if (!afterExists) return true;
  return !isDeepStrictEqual(pickMemberFields(beforeData), pickMemberFields(afterData));
}

/**
 * 俱樂部改運動要重算每場賽事（站長 12-23：只計相同運動）：只看更新；正規化同 functions-cp clubSportOf。
 */
function teamWriteNeedsSportMark(beforeExists, beforeData, afterExists, afterData) {
  if (!beforeExists || !afterExists) return false;
  const sportOf = (d) => (typeof d?.sportTag === "string" ? d.sportTag.trim() : "");
  return sportOf(beforeData) !== sportOf(afterData);
}

/** 主站 users 有效隊伍清單（規則 E，同 functions-cp main-profile.ts teamIdsOfMainUser）。 */
function teamIdsOfUser(data) {
  if (!data || typeof data !== "object") return [];
  if (Array.isArray(data.teamIds) && data.teamIds.length > 0) {
    return data.teamIds.filter((t) => typeof t === "string" && t.length > 0);
  }
  return typeof data.teamId === "string" && data.teamId.length > 0 ? [data.teamId] : [];
}

/** 盲寫投影標記（0 讀）。teamId 形狀不對的略過。回傳寫了幾筆。 */
async function writeProjMarks(cpDb, FieldValue, teamIds) {
  const ids = [...new Set(teamIds)].filter((t) => typeof t === "string" && TEAM_ID_RE.test(t)).sort();
  if (ids.length === 0) return 0;
  for (let i = 0; i < ids.length; i += MARK_BATCH) {
    const batch = cpDb.batch();
    for (const teamId of ids.slice(i, i + MARK_BATCH)) {
      batch.set(cpDb.collection(DIRTY_COLLECTION).doc(projKey(teamId)), {
        kind: "proj",
        teamId,
        dirtyAt: FieldValue.serverTimestamp(),
      });
    }
    await batch.commit();
  }
  return ids.length;
}

/** 盲寫一筆運動標記（0 讀）；整份覆寫會清掉上一輪的游標，從頭重算。回傳寫了幾筆。 */
async function writeSportMark(cpDb, FieldValue, teamId) {
  if (typeof teamId !== "string" || !TEAM_ID_RE.test(teamId)) return 0;
  await cpDb.collection(DIRTY_COLLECTION).doc(sportKey(teamId)).set({
    kind: "sport",
    teamId,
    dirtyAt: FieldValue.serverTimestamp(),
  });
  return 1;
}

function maskUid(uid) {
  const s = String(uid || "");
  return s.length <= 6 ? "***" : `${s.slice(0, 3)}***`;
}

/** 錯誤訊息可能帶查詢值（uid 原文）：一律換成遮罩。 */
function maskUidInText(text, uid) {
  if (typeof uid !== "string" || uid.length === 0) return text;
  return text.split(uid).join(maskUid(uid));
}

/** users 刪除事件處理函式（可注入，供單元測試）。失敗重拋讓平台重試（標記盲寫，冪等）。 */
function createOnUserDeletedForClubStatsHandler({ db, getCpDb, FieldValue, logger }) {
  return async (event) => {
    const uid = event?.params?.uid;
    const before = event?.data;
    const data = before && typeof before.data === "function" ? before.data() : null;
    const teamIds = new Set(teamIdsOfUser(data));
    try {
      if (typeof uid === "string" && uid.length > 0) {
        const queries = [
          ...STAFF_STRING_FIELDS.map((f) => db.collection("teams").where(f, "==", uid).limit(STAFF_SCAN + 1)),
          ...STAFF_LIST_FIELDS.map((f) => db.collection("teams").where(f, "array-contains", uid).limit(STAFF_SCAN + 1)),
        ];
        const snaps = await Promise.all(queries.map((q) => q.get()));
        // 多抓一筆偵測超量（R-QUERY-001）：超量仍全部寫標記，另記 error 讓人工看到
        if (snaps.some((s) => s.size > STAFF_SCAN)) {
          logger.error("[onUserDeletedForClubStats] staff team query overflow", { uid: maskUid(uid) });
        }
        for (const s of snaps) s.docs.forEach((d) => teamIds.add(d.id));
      }
      const written = await writeProjMarks(getCpDb(), FieldValue, [...teamIds]);
      if (written > 0) logger.info("[onUserDeletedForClubStats] proj marks written", { uid: maskUid(uid), count: written });
      return { written };
    } catch (err) {
      logger.error("[onUserDeletedForClubStats] failed; will retry", {
        uid: maskUid(uid),
        code: err?.code ?? null,
        message: maskUidInText(
          String(err?.message || err).replace(/projects\/[^\s"'`]*?\/documents\/[^\s"'`]+/g, "<doc-path>"),
          uid,
        ).slice(0, 300),
      });
      throw err;
    }
  };
}

const USER_DELETED_TRIGGER_OPTIONS = Object.freeze({
  region: "asia-east1",
  document: "users/{uid}",
  database: "(default)",
  memory: "256MiB",
  cpu: "gcf_gen1",
  timeoutSeconds: 60,
  maxInstances: 2,
  retry: true,
});

function createClubCompStatsMarkExports({ onDocumentDeleted, db, getFirestore, FieldValue, logger }) {
  let cpDb = null;
  const getCpDb = () => {
    if (!cpDb) cpDb = getFirestore(CP_DATABASE_ID);
    return cpDb;
  };
  return {
    onUserDeletedForClubStats: onDocumentDeleted(
      { ...USER_DELETED_TRIGGER_OPTIONS },
      createOnUserDeletedForClubStatsHandler({ db, getCpDb, FieldValue, logger }),
    ),
  };
}

module.exports = {
  CP_DATABASE_ID,
  DIRTY_COLLECTION,
  MEMBER_FIELDS,
  PROJ_SUFFIX,
  USER_DELETED_TRIGGER_OPTIONS,
  createClubCompStatsMarkExports,
  createOnUserDeletedForClubStatsHandler,
  pickMemberFields,
  SPORT_SUFFIX,
  projKey,
  sportKey,
  teamIdsOfUser,
  teamWriteNeedsProjMark,
  teamWriteNeedsSportMark,
  writeProjMarks,
  writeSportMark,
};
