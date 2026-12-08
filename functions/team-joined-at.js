"use strict";

/**
 * 俱樂部成員加入日期（club-joined-at，站長 12-08）：users/{uid}.teamJoinedAtByTeam.{teamKey} = serverTimestamp。
 * teamKey 一律用寫進 teamIds 的同一個字串（舊格式俱樂部是公開 id，新俱樂部是文件 id），
 * 與 FC-B getMemberJoinTime 讀的 team.id 一致。只由 Functions 寫；client Rules 白名單本來就寫不進。
 *
 * 寫法：與會籍放在同一個 update 物件，用點路徑 "teamJoinedAtByTeam.<key>"。
 * key 必須是單純字元（英數、底線、連字號），否則點路徑會被拆層：不合格只略過日期，不讓入隊或移除失敗。
 */

const JOINED_AT_FIELD = "teamJoinedAtByTeam";
const JOINED_AT_KEY_RE = /^[A-Za-z0-9_-]{1,128}$/;

function isJoinedAtKey(teamKey) {
  return typeof teamKey === "string" && JOINED_AT_KEY_RE.test(teamKey);
}

// 加入時：回傳 { "teamJoinedAtByTeam.<key>": serverTimestamp }；key 不合格或沒有 FieldValue 時回 {}。
function joinedAtSetFields(teamKey, FieldValue) {
  if (!isJoinedAtKey(teamKey) || typeof FieldValue?.serverTimestamp !== "function") return {};
  return { [`${JOINED_AT_FIELD}.${teamKey}`]: FieldValue.serverTimestamp() };
}

// 移除時：只刪現有 map 裡真的有的 key（沒有就不寫，map 型別不對也不碰）。
function joinedAtDeleteFields(userData, teamKeys, FieldValue) {
  const map = userData?.[JOINED_AT_FIELD];
  if (!map || typeof map !== "object" || Array.isArray(map) || typeof FieldValue?.delete !== "function") return {};
  const fields = {};
  for (const key of new Set(teamKeys || [])) {
    if (isJoinedAtKey(key) && Object.prototype.hasOwnProperty.call(map, key)) {
      fields[`${JOINED_AT_FIELD}.${key}`] = FieldValue.delete();
    }
  }
  return fields;
}

module.exports = {
  JOINED_AT_FIELD,
  isJoinedAtKey,
  joinedAtDeleteFields,
  joinedAtSetFields,
};
