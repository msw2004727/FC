"use strict";

/**
 * updateMyTeamMatchData — 讓一般成員修改自己在本隊的背號與位置（寫入 teams/{teamId}.memberMatchData 內個人那一格）。
 *
 * 規則以 C1～C9 標註（顧問 §3.1323 條件）；輸入驗證順序見 handler 開頭。
 * 只寫 teams 文件一格，不動 notes／不寫 operationLogs、不動 users。
 * 讀取量：只改位置／背號沒變／改成空白時約 5～6 份（本人身分 1 文件＋2 查詢、teams、交易內 teams＋本人）；
 * 背號有變時另加現任成員查詢，約等於俱樂部人數＋1（每個查詢至少計 1 次）。
 * 已知限制：幹部前端仍可直寫 memberMatchData（Rules 幹部欄位白名單），與本 Callable 同時存檔時不互斥，仍可能產生重號。
 * 觸發器：teams/{teamId} 上的 onTeamUpdate 只看 name／image、onTeamWrittenForCompetitions 只看投影欄位，只改 memberMatchData 不會連動。
 */

const { isUserInTeam } = require("./team-member-count");
const { resolveStrictUserIdentity } = require("./team-role-promotion");
const {
  collectStaffUids,
  maskId,
  normalizeId,
  resolveMembershipTeamIds,
  resolveTeamSnapshot,
} = require("./team-membership-core");

// C7：R-QUERY-001 多抓一筆偵測超量，超量寧可擋存也不漏比對。
const ROSTER_LIMIT = 500;
const ROSTER_QUERY_LIMIT = ROSTER_LIMIT + 1;
const POSITION_MAX_LENGTH = 20;
const JERSEY_PATTERN = /^[0-9]{1,3}$/;

function isPlainObject(value) {
  return Object.prototype.toString.call(value) === "[object Object]";
}

// C6：解析別人格子裡的背號（與賽事端 parseJersey 規則一致）。
function parseJerseyValue(value) {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 0 && value <= 999 ? value : null;
  }
  if (typeof value === "string") {
    let text = value.normalize("NFKC").trim();
    if (text.startsWith("#")) text = text.slice(1).trim();
    if (!JERSEY_PATTERN.test(text)) return null;
    return parseInt(text, 10);
  }
  return null;
}

// 呼叫者輸入的背號：合法回傳正規化數字字串（"" 代表不要背號）；不合法回傳 null。
function normalizeJerseyInput(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (text === "") return "";
  if (!JERSEY_PATTERN.test(text)) return null;
  return String(parseInt(text, 10));
}

// C6：cell 內第一個有效背號原始值（與前端顯示順序相同）。
function readJerseyRaw(cell) {
  if (!isPlainObject(cell)) return undefined;
  for (const field of ["jerseyNumber", "jerseyNo", "shirtNumber", "number"]) {
    const raw = cell[field];
    if (raw === undefined || raw === null) continue;
    if (String(raw).trim() === "") continue;
    return raw;
  }
  return undefined;
}

// C4：在 memberMatchData 找本人那一格的 key（找不到回 ""）。
function findSelfCellKey(memberMatchData, orderedKeys) {
  if (!isPlainObject(memberMatchData)) return "";
  for (const key of orderedKeys) {
    if (isPlainObject(memberMatchData[key])) return key;
  }
  return "";
}

// C3：本人是否為本隊現任成員或職員（主席／經理／教練）。
function isCurrentMember(userData, selfKeys, team, membershipTeamIds) {
  if (membershipTeamIds.some((id) => isUserInTeam(userData, id))) return true;
  const staffUids = collectStaffUids(team);
  for (const uid of selfKeys) {
    if (staffUids.has(uid)) return true;
  }
  return false;
}

// C4/C5：依一份 team 快照計算本人那一格與「背號是否變動」。
// changed 只在 newJersey !== "" 且與現值不同時為 true；現值為 null（無格）視為有變。
function evaluateSelfCell(teamData, selfDocId, uidField, newKey, newJersey) {
  const memberMatchData = isPlainObject(teamData?.memberMatchData) ? teamData.memberMatchData : {};
  const orderedKeys = [];
  for (const key of [newKey, uidField, selfDocId]) {
    if (key && !orderedKeys.includes(key)) orderedKeys.push(key);
  }
  const found = findSelfCellKey(memberMatchData, orderedKeys);
  const writeKey = found || newKey;
  const cell = found ? memberMatchData[found] : undefined;
  const currentJersey = parseJerseyValue(readJerseyRaw(cell));
  const changed = newJersey !== "" && String(currentJersey) !== newJersey;
  return { writeKey, changed, memberMatchData };
}

// C7：現任成員鍵集合。查詢放在交易外，避免交易把整批 users 鎖進交易造成衝突重試。
// 代價是「剛離隊／剛存檔」之間有極短時間差，可接受（顧問指定）。
async function collectRosterKeys({ db, team, membershipTeamIds, logger, maskedTeamId, HttpsError }) {
  const roster = new Set();
  const usersRef = db.collection("users");
  for (const id of membershipTeamIds) {
    const [byArray, byField] = await Promise.all([
      usersRef.where("teamIds", "array-contains", id).limit(ROSTER_QUERY_LIMIT).get(),
      usersRef.where("teamId", "==", id).limit(ROSTER_QUERY_LIMIT).get(),
    ]);
    if (byArray.docs.length > ROSTER_LIMIT || byField.docs.length > ROSTER_LIMIT) {
      // 上限 500（多抓一筆偵測），超過寧可擋存也不漏比對。
      logger.warn?.("[updateMyTeamMatchData] roster too large", { teamId: maskedTeamId });
      throw new HttpsError("failed-precondition", "TEAM_ROSTER_TOO_LARGE");
    }
    for (const doc of [...byArray.docs, ...byField.docs]) {
      roster.add(doc.id);
      const uid = String((doc.data() || {}).uid || "").trim();
      if (uid) roster.add(uid);
    }
  }
  // 職員（主席／經理／教練）：如果該 uid 未出現在查詢結果裡，補讀 users 文件把
  // 文件代號與 uid 欄位（可能不同）加入；任何狀況都把 uid 本身加入。
  for (const staffUid of collectStaffUids(team)) {
    if (!roster.has(staffUid)) {
      const snap = await usersRef.doc(staffUid).get();
      if (snap.exists) {
        const sd = snap.data() || {};
        roster.add(snap.id);
        const sUid = String(sd.uid || "").trim();
        if (sUid) roster.add(sUid);
      }
    }
    roster.add(staffUid);
  }
  return roster;
}

function createUpdateMyTeamMatchDataHandler({
  db,
  HttpsError,
  FieldValue,
  FieldPath,
  logger = console,
  now = () => new Date(),
}) {
  return async function updateMyTeamMatchDataHandler(request) {
    // 輸入驗證（依序）
    const callerUid = request?.auth?.uid;
    if (!callerUid) throw new HttpsError("unauthenticated", "AUTH_REQUIRED");

    const data = request?.data;
    if (!isPlainObject(data)) {
      throw new HttpsError("invalid-argument", "INVALID_PAYLOAD");
    }

    const teamId = normalizeId(data.teamId);
    if (!teamId) throw new HttpsError("invalid-argument", "TEAM_ID_REQUIRED");

    const newJersey = normalizeJerseyInput(data.jerseyNumber);
    if (newJersey === null) {
      throw new HttpsError("invalid-argument", "INVALID_JERSEY");
    }

    const rawPosition = data.position === undefined ? "" : data.position;
    if (typeof rawPosition !== "string") {
      throw new HttpsError("invalid-argument", "INVALID_POSITION");
    }
    const position = rawPosition.trim();
    if (position.length > POSITION_MAX_LENGTH) {
      throw new HttpsError("invalid-argument", "INVALID_POSITION");
    }
    // 一律以 request.auth.uid 找本人，不讀 memberKey／uid 等參數。

    const maskedTeamId = maskId(teamId);

    try {
      // C1：本人身分（找不到／身分不明／停權 → permission-denied SELF_UNAVAILABLE）。
      let identity;
      try {
        identity = await resolveStrictUserIdentity({ db, targetUid: callerUid, HttpsError });
      } catch (error) {
        if (error instanceof HttpsError
          && (error.code === "not-found" || error.code === "failed-precondition")) {
          throw new HttpsError("permission-denied", "SELF_UNAVAILABLE");
        }
        throw error;
      }
      const selfDocId = identity.docId;
      const selfData = identity.data || {};
      if (selfData.isRestricted === true || selfData.restricted === true) {
        throw new HttpsError("permission-denied", "SELF_UNAVAILABLE");
      }
      const uidField = String(selfData.uid || "").trim();
      const selfKeys = new Set([callerUid, selfDocId, uidField].filter(Boolean));
      const newKey = uidField || selfDocId;

      // C2：俱樂部（含安全舊別名）。
      const teamSnap = await resolveTeamSnapshot(db, teamId, HttpsError);
      if (!teamSnap) throw new HttpsError("not-found", "TEAM_NOT_FOUND");
      const teamRef = teamSnap.ref;
      const membershipTeamIds = await resolveMembershipTeamIds(db, teamSnap);

      // C3：交易外先判定成員資格。
      const teamData = teamSnap.data() || {};
      if (!isCurrentMember(selfData, selfKeys, teamData, membershipTeamIds)) {
        throw new HttpsError("permission-denied", "NOT_TEAM_MEMBER");
      }

      // C5/C7：交易外先判斷「背號是否有變」，有變才查現任成員鍵集合。
      // 俱樂部 allowDupJersey（站長 12-07）：缺值＝允許，只有 false 才查同俱樂部撞號。
      const preCheck = evaluateSelfCell(teamData, selfDocId, uidField, newKey, newJersey);
      let roster = null;
      if (preCheck.changed && teamData.allowDupJersey === false) {
        roster = await collectRosterKeys({
          db, team: teamData, membershipTeamIds, logger, maskedTeamId, HttpsError,
        });
      }

      // C8：交易。第 1 次可能以交易外的資料判斷需要重查 roster；外層最多跑 2 次交易。
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const result = await db.runTransaction(async (tx) => {
          const freshTeamSnap = await tx.get(teamRef);
          if (!freshTeamSnap.exists) {
            throw new HttpsError("not-found", "TEAM_NOT_FOUND");
          }
          const freshTeam = freshTeamSnap.data() || {};

          const userSnap = await tx.get(db.collection("users").doc(selfDocId));
          if (!userSnap.exists) {
            throw new HttpsError("permission-denied", "SELF_UNAVAILABLE");
          }
          const freshUser = userSnap.data() || {};
          if (freshUser.isRestricted === true || freshUser.restricted === true) {
            throw new HttpsError("permission-denied", "SELF_UNAVAILABLE");
          }

          if (!isCurrentMember(freshUser, selfKeys, freshTeam, membershipTeamIds)) {
            throw new HttpsError("permission-denied", "NOT_TEAM_MEMBER");
          }

          // C4/C5：以交易內的資料重新決定寫入鍵與 changed。
          const inner = evaluateSelfCell(freshTeam, selfDocId, uidField, newKey, newJersey);

          // 俱樂部 allowDupJersey（站長 12-07）：缺值＝允許，只有 false 才查同俱樂部撞號。
          if (inner.changed && freshTeam.allowDupJersey === false && roster === null) {
            return { needRoster: true };
          }

          if (inner.changed && freshTeam.allowDupJersey === false) {
            const target = Number(newJersey);
            for (const [key, cell] of Object.entries(inner.memberMatchData)) {
              if (selfKeys.has(key)) continue; // 本人兩種鍵都排除
              if (!roster.has(key)) continue; // 已離隊／孤兒格的舊號不算
              const parsed = parseJerseyValue(readJerseyRaw(cell));
              if (parsed === null) continue; // 解析不出整數的跳過
              if (parsed === target) {
                throw new HttpsError("already-exists", "JERSEY_TAKEN", { reason: "JERSEY_TAKEN" });
              }
            }
          }

          // 只用 FieldPath 變長參數一次 tx.update；不碰 notes。
          tx.update(
            teamRef,
            new FieldPath("memberMatchData", inner.writeKey, "jerseyNumber"), newJersey,
            new FieldPath("memberMatchData", inner.writeKey, "position"), position,
            new FieldPath("memberMatchData", inner.writeKey, "updatedAt"), now().toISOString(),
            "updatedAt", FieldValue.serverTimestamp(),
          );
          return { ok: true };
        });

        if (result?.needRoster) {
          const snap = await teamRef.get();
          roster = await collectRosterKeys({
            db,
            team: snap.data() || {},
            membershipTeamIds,
            logger,
            maskedTeamId,
            HttpsError,
          });
          continue;
        }
        return { ok: true };
      }

      // 第 2 次一定帶集合，不會無限循環；保底。
      throw new HttpsError("internal", "UPDATE_MY_TEAM_MATCH_DATA_FAILED");
    } catch (error) {
      // C9：HttpsError 原樣丟；其他錯誤 log 後轉 internal。
      // log 不含 uid／名字／背號／位置，只放 maskId(teamId) 與 code/message。
      if (error instanceof HttpsError) {
        logger.warn?.("[updateMyTeamMatchData] rejected", {
          teamId: maskedTeamId,
          code: String(error?.code || ""),
          message: String(error?.message || ""),
        });
        throw error;
      }
      logger.error?.("[updateMyTeamMatchData] failed", {
        teamId: maskedTeamId,
        code: String(error?.code || "internal"),
      });
      throw new HttpsError("internal", "UPDATE_MY_TEAM_MATCH_DATA_FAILED");
    }
  };
}

function createUpdateMyTeamMatchDataCallable({ onCall, ...dependencies }) {
  return onCall(
    { region: "asia-east1", timeoutSeconds: 30 },
    createUpdateMyTeamMatchDataHandler(dependencies),
  );
}

module.exports = {
  createUpdateMyTeamMatchDataCallable,
  createUpdateMyTeamMatchDataHandler,
  parseJerseyValue,
  normalizeJerseyInput,
};
