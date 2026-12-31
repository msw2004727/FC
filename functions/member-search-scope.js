"use strict";

/**
 * 「搜尋所有會員」開關：決定找人時回全部會員，或只回好友與關注。
 *
 * 真值表與 functions-cp/src/cp/host-permission.ts 相同（預設開、只記關）：
 * - disabledCodes 不存在 → 開
 * - 陣列且不含 code（含 []）→ 開；陣列含 code → 關
 * - 其他型別 → 關，並標示讀不到（unavailable），畫面顯示載入失敗而不是已關閉
 * 內建角色的文件不存在 → 開；非內建角色的文件不存在 → 關。總管固定全部。
 *
 * 本檔不 require firebase；依賴由呼叫端注入。
 */

const MEMBER_SEARCH_CODE = "member.search_all";
const USER_MEMBER_SEARCH_CODE = "user.member.search_all";
const MAX_CONNECTIONS = 500;
const MAX_UID_LENGTH = 128;
const BUILTIN_ROLES = new Set(["user", "coach", "captain", "venue_owner", "admin", "super_admin"]);

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function isUsableDocId(value) {
  return typeof value === "string" && value !== "" && !value.includes("/")
    && value !== "." && value !== ".." && !/^__.*__$/.test(value)
    && Buffer.byteLength(value, "utf8") <= 1500;
}

/** 依角色決定看哪份文件的哪個碼；null＝沒有可讀的來源，當成關閉。 */
function memberSearchSource(role) {
  const key = role || "user";
  if (key === "super_admin") return { always: true };
  // 審查帳號比照一般會員。
  if (key === "user" || key === "reviewer") {
    return { collection: "roleActivityCapabilities", docId: "user", code: USER_MEMBER_SEARCH_CODE, openWhenMissing: true };
  }
  if (!isUsableDocId(key)) return null;
  return { collection: "rolePermissions", docId: key, code: MEMBER_SEARCH_CODE, openWhenMissing: BUILTIN_ROLES.has(key) };
}

/** 每次都讀最新值，不快取。 */
function createMemberSearchScopeResolver({ db, getCallerRole, logger = console }) {
  if (!db || typeof db.collection !== "function") throw new TypeError("db.collection is required");
  if (typeof getCallerRole !== "function") throw new TypeError("getCallerRole is required");

  return async function resolveMemberSearchScope(request) {
    let operation = "caller-role";
    try {
      const source = memberSearchSource(await getCallerRole(request));
      if (source?.always) return { scope: "all", unavailable: false };
      if (!source) return { scope: "connections", unavailable: false };
      operation = "switch";
      const snapshot = await db.collection(source.collection).doc(source.docId).get();
      const disabledRaw = snapshot.exists ? snapshot.data()?.disabledCodes : undefined;
      if (disabledRaw !== undefined && !Array.isArray(disabledRaw)) {
        logger?.error?.("[memberSearchScope] switch value is malformed", { docId: source.docId });
        return { scope: "connections", unavailable: true };
      }
      const open = snapshot.exists ? !(disabledRaw || []).includes(source.code) : source.openWhenMissing;
      return { scope: open ? "all" : "connections", unavailable: false };
    } catch (error) {
      // 只記錯誤代碼：訊息可能帶有會員代號。
      logger?.error?.("[memberSearchScope] failed to resolve search scope", {
        operation, code: String(error?.code || "unknown"),
      });
      return { scope: "connections", unavailable: true };
    }
  };
}

/** socialGraph 文件 → 好友在前、只關注的在後，最多 MAX_CONNECTIONS 人。 */
function selectConnectionUids(graphData, callerUid) {
  const entries = isPlainObject(graphData?.entries) ? graphData.entries : {};
  const friends = [];
  const following = [];
  for (const [uid, entry] of Object.entries(entries)) {
    if (uid === callerUid || !isPlainObject(entry)) continue;
    if (!isUsableDocId(uid) || uid.length > MAX_UID_LENGTH) continue;
    if (entry.fr === true) friends.push(uid);
    else if (entry.f === true) following.push(uid);
  }
  const all = [...friends, ...following];
  return { uids: all.slice(0, MAX_CONNECTIONS), truncated: all.length > MAX_CONNECTIONS };
}

module.exports = {
  MEMBER_SEARCH_CODE,
  USER_MEMBER_SEARCH_CODE,
  MAX_CONNECTIONS,
  createMemberSearchScopeResolver,
  memberSearchSource,
  selectConnectionUids,
};
