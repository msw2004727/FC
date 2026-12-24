"use strict";

/**
 * 群組私訊＋表情回應後端模組（施工卡 G1）
 *
 * 本檔只匯出契約指定的 API；onCall／HttpsError／db／FieldValue／Timestamp 等
 * 全部由 deps 注入，不 require index.js，也不 require firebase-functions。
 * 結構仿 social-graph.js：解析請求 → 讀取計畫 → 交易內先讀後寫 → 去識別化錯誤。
 * deps.contentGate（選用，content-filter-gate.js）：群組名稱與訊息在寫入前檢查用字。
 */

const crypto = require("crypto");
const { edgeRefs, moderationConfigRef, evaluateBlock, isBlockEnforcementOn } = require("./block-edges");

const PM_GROUP_MAX_MEMBERS = 20;
const PM_GROUP_NAME_MAX = 20;
const PM_GROUP_PALETTE_GENERAL = 24;
const PM_GROUP_ROLE_COLORS = Object.freeze({
  coach: [24, 25, 26],
  captain: [27, 28, 29],
  venue_owner: [30, 31, 32],
  admin: [33, 34, 35],
  super_admin: [36, 37],
});
const PM_REACTIONS = Object.freeze(["like", "dislike", "fire", "lol"]);
const PM_GROUP_RECALL_WINDOW_MS = 24 * 60 * 60 * 1000;
const PM_GROUP_MAX_PER_USER = 50;
const PM_GROUP_DAILY_SEND = 300;
const PM_GROUP_DAILY_CREATE = 5;
const PM_GROUP_DAILY_ADD = 50;
const PM_GROUP_DAILY_RENAME = 20;
// 3b3c（顧問 §3.1870）：建群／加人被回 CANNOT_JOIN 的每日次數上限；達到後當天建群與加人一律回 RATE 錯誤。
const PM_GROUP_DAILY_REJECTED = 20;
const PM_DAILY_REACTIONS = 500;
const PM_GROUP_PURGE_DAYS = 180;
const PM_GROUP_PURGE_MS = PM_GROUP_PURGE_DAYS * 24 * 60 * 60 * 1000;
const PM_MAX_BODY_LENGTH = 300;
const PM_GROUP_FREED_COLORS_MAX = 38;
const PM_GROUP_AUDIT_HISTORY_MAX = 5;

const PM_UID_RE = /^U[0-9a-f]{32}$/i;
const PM_GROUP_ID_RE = /^pmg_[0-9a-f]{20}$/;
const PM_CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

function isPlainObject(value) {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

function idHash(value) {
  return sha256Hex(value).slice(0, 12);
}

function makeInvalidError(message) {
  const err = new Error(message);
  err.code = "invalid-argument";
  return err;
}

function assertClientId(clientMsgId, label) {
  const value = typeof clientMsgId === "string" ? clientMsgId : "";
  if (!PM_CLIENT_ID_RE.test(value)) throw makeInvalidError(`invalid ${label || "clientMsgId"}`);
  return value;
}

function assertLineUid(uid) {
  const value = typeof uid === "string" ? uid : "";
  if (!PM_UID_RE.test(value)) throw makeInvalidError("invalid uid");
  return value;
}

function pmClientMessageId(fromUid, conversationId, clientMsgId) {
  const safe = assertClientId(clientMsgId, "clientMsgId");
  return `pmmsg_c_${sha256Hex([fromUid, conversationId, safe].join("|")).slice(0, 32)}`;
}

function pmGroupMessageId(groupId, uid, clientMsgId) {
  const safe = assertClientId(clientMsgId, "clientMsgId");
  return `pmgm_${sha256Hex([groupId, uid, safe].join("|")).slice(0, 32)}`;
}

function pmGroupIdFromOp(uid, clientOpId) {
  const safe = assertClientId(clientOpId, "clientOpId");
  return `pmg_${sha256Hex([uid, safe].join("|")).slice(0, 20)}`;
}

function normalizeGroupName(raw) {
  if (typeof raw !== "string") throw makeInvalidError("invalid group name");
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  const len = Array.from(cleaned).length;
  if (len < 1 || len > PM_GROUP_NAME_MAX) throw makeInvalidError("invalid group name");
  return cleaned;
}

function normalizeMessageBody(raw) {
  return typeof raw === "string" ? raw.trim() : "";
}

// 寫入前文字檢查用：格式不合回 null，錯誤由交易內的既有流程回報。
function groupNameOrNull(raw) {
  try {
    return normalizeGroupName(raw);
  } catch (_) {
    return null;
  }
}

// 寫入前文字檢查：比對的是整理後、將要寫入的值；群組名稱連二級也擋、訊息不擋。
const PM_GROUP_CONTENT_CHECKS = Object.freeze({
  create: Object.freeze({ read: (data) => groupNameOrNull(data.name), rejectLevel2: true }),
  rename: Object.freeze({ read: (data) => groupNameOrNull(data.name), rejectLevel2: true }),
  send: Object.freeze({ read: (data) => normalizeMessageBody(data.body), rejectLevel2: false }),
  edit: Object.freeze({ read: (data) => normalizeMessageBody(data.body), rejectLevel2: false }),
});

function pickMemberColor({ memberColors, freedColors, role, randomInt } = {}) {
  const colors = isPlainObject(memberColors) ? memberColors : {};
  const used = new Set(Object.values(colors).filter((n) => Number.isInteger(n)));
  const freed = Array.isArray(freedColors) ? freedColors.filter((n) => Number.isInteger(n)) : [];
  const draw = (arr) => {
    if (!arr.length) return null;
    let idx = 0;
    try {
      idx = typeof randomInt === "function" ? randomInt(arr.length) : crypto.randomInt(arr.length);
    } catch (_) {
      idx = 0;
    }
    if (!Number.isInteger(idx) || idx < 0 || idx >= arr.length) idx = 0;
    return arr[idx];
  };

  const roleColors = PM_GROUP_ROLE_COLORS[role];
  if (roleColors) {
    const availableRoleColors = roleColors.filter((n) => !used.has(n));
    if (availableRoleColors.length) return draw(availableRoleColors);
  }

  const general = [];
  for (let i = 0; i < PM_GROUP_PALETTE_GENERAL; i += 1) general.push(i);
  const neverUsed = general.filter((n) => !used.has(n) && !freed.includes(n));
  if (neverUsed.length) return draw(neverUsed);
  const freedAvailable = freed.filter((n) => !used.has(n));
  if (freedAvailable.length) return freedAvailable[0];
  throw new Error("no pm group color available");
}

function nowTimestamp(deps, now) {
  return deps.Timestamp.fromDate(now);
}

function safeLog(deps, level, message, fields) {
  try {
    const fn = deps.logger && typeof deps.logger[level] === "function" ? deps.logger[level].bind(deps.logger) : null;
    if (fn) fn(message, fields);
  } catch (_) {
    // log 失敗不影響結果
  }
}

function toHttpsError(deps, code, message, details) {
  return new deps.HttpsError(code, message, details);
}

function assertNotRestricted(userData, deps) {
  if (userData && (userData.isRestricted === true || userData.restricted === true)) {
    throw toHttpsError(deps, "failed-precondition", "帳號目前無法使用此功能", { code: "RESTRICTED" });
  }
}

function getData(snap) {
  return snap && snap.exists ? (snap.data() || {}) : {};
}

/** 3c 封鎖：交易內判斷兩人是否有任一方向封鎖；開關文件每個交易只讀一次，關閉時不讀邊。 */
function createBlockChecker(db, tx) {
  let config;
  const loadConfig = async () => {
    if (config === undefined) {
      const configSnap = await tx.get(moderationConfigRef(db));
      config = configSnap.exists ? getData(configSnap) : null;
    }
  };
  const isBlockedPair = async (uidA, uidB) => {
    await loadConfig();
    if (!isBlockEnforcementOn(config)) return false;
    const refs = edgeRefs(db, uidA, uidB);
    const [outSnap, inSnap] = await tx.getAll(refs.out, refs.in);
    return evaluateBlock({ config, edgeOut: outSnap.exists, edgeIn: inSnap.exists }) !== "none";
  };
  // 3b3c（顧問 §3.1862 方案 A）：新加入者與其他成員、新加入者彼此之間，任一配對有任一方向封鎖即回 true。
  // 既有成員彼此不重查；與擁有者的配對由呼叫端逐一檢查，不放進 otherUids。邊一次 getAll 讀完。
  isBlockedPair.anyAmong = async (newUids, otherUids) => {
    await loadConfig();
    if (!isBlockEnforcementOn(config)) return false;
    const refs = [];
    newUids.forEach((uid, i) => {
      for (const peer of [...otherUids, ...newUids.slice(i + 1)]) {
        if (peer === uid) continue;
        const pair = edgeRefs(db, uid, peer);
        refs.push(pair.out, pair.in);
      }
    });
    if (!refs.length) return false;
    const snaps = await tx.getAll(...refs);
    for (let i = 0; i < snaps.length; i += 2) {
      if (evaluateBlock({ config, edgeOut: snaps[i].exists, edgeIn: snaps[i + 1].exists }) !== "none") return true;
    }
    return false;
  };
  return isBlockedPair;
}

/** 群組成員之間有封鎖時的統一錯誤：不指出是誰、也不指出方向。 */
function cannotJoinError(deps) {
  return toHttpsError(deps, "failed-precondition", "無法加入", { code: "CANNOT_JOIN" });
}

function isCannotJoin(err) {
  return !!(err && err.details && err.details.code === "CANNOT_JOIN");
}

function rejectedLimitReached(rateData) {
  return Number(rateData.groupRejected || 0) >= PM_GROUP_DAILY_REJECTED;
}

function getMillis(ts) {
  if (!ts) return 0;
  if (typeof ts.toMillis === "function") return ts.toMillis();
  if (typeof ts.toDate === "function") return ts.toDate().getTime();
  if (Number.isFinite(ts.__ts)) return ts.__ts;
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : 0;
}

function groupRef(db, gid) {
  return db.collection("pmGroups").doc(gid);
}
function memberRef(db, gid, uid) {
  return db.collection("pmGroups").doc(gid).collection("members").doc(uid);
}
function messageRef(db, gid, mid) {
  return db.collection("pmGroups").doc(gid).collection("messages").doc(mid);
}
function threadRef(db, uid, gid) {
  return db.collection("users").doc(uid).collection("pmGroupThreads").doc(gid);
}
function stateRef(db, uid) {
  return db.collection("users").doc(uid).collection("pmMeta").doc("state");
}
function rateRef(db, uid, dateKey) {
  return db.collection("users").doc(uid).collection("pmMeta").doc(`rateLimit_${dateKey}`);
}
function auditMessageRef(db, gid, mid) {
  return db.collection("pmGroupAudit").doc(gid).collection("messages").doc(mid);
}

async function runAudits(deps, audits) {
  if (!Array.isArray(audits)) return;
  for (const item of audits) {
    try {
      if (deps.pmWriteAuditLog) await deps.pmWriteAuditLog(item.action, item.payload || {});
    } catch (err) {
      safeLog(deps, "warn", "[pmGroupAction] audit log failed", {
        action: item.action,
        error: String((err && err.message) || err).slice(0, 80),
      });
    }
  }
}

function parseRequest(deps, request, allowedActions) {
  const callerUid = request && request.auth && request.auth.uid;
  if (!callerUid) throw toHttpsError(deps, "unauthenticated", "請先登入");
  const data = isPlainObject(request.data) ? request.data : {};
  const action = data.action;
  if (!allowedActions.includes(action)) throw toHttpsError(deps, "invalid-argument", "invalid action");
  return { callerUid, action, data };
}

function createPmGroupActionHandler(deps) {
  const { db, FieldValue, Timestamp, logger } = deps;
  const allowed = ["create", "send", "edit", "recall", "markRead", "rename", "addMembers", "leave", "delete"];

  return async function pmGroupActionHandler(request) {
    let callerUid = "";
    let gidHash = "";
    let parsedAction = "";
    let rejectDateKey = "";
    let rejectNowTs = null;
    try {
      const parsed = parseRequest(deps, request, allowed);
      callerUid = parsed.callerUid;
      parsedAction = parsed.action;
      const data = parsed.data;
      const now = new Date();
      const nowTs = nowTimestamp(deps, now);
      const dateKey = deps.pmTaipeiDateKey(now);
      rejectDateKey = dateKey;
      rejectNowTs = nowTs;

      // 詞庫在交易外先比對；是否擋下放在交易內、既有檢查之後與第一筆寫入之前。
      const check = PM_GROUP_CONTENT_CHECKS[parsedAction];
      const blocked = check && deps.contentGate
        ? await deps.contentGate.screen([check.read(data)], { rejectLevel2: check.rejectLevel2 })
        : null;
      const assertContent = () => {
        if (blocked) throw toHttpsError(deps, blocked.code, blocked.message, blocked.details);
      };

      const result = await db.runTransaction(async (tx) => {
        const get = (ref) => tx.get(ref);
        const audits = [];
        let response = null;

        if (parsedAction === "create") {
          const name = normalizeGroupName(data.name);
          const rawMemberUids = Array.isArray(data.memberUids) ? data.memberUids : [];
          // 原始陣列只擋明顯過長（含自己與重複仍可容忍）；去重後再以 MAX-1 判斷（PM 終審 P3-2）。
          if (rawMemberUids.length > PM_GROUP_MAX_MEMBERS * 2) {
            throw toHttpsError(deps, "invalid-argument", "群組人數已達上限", { code: "GROUP_FULL" });
          }
          const memberUids = [];
          for (const raw of rawMemberUids) {
            const uid = assertLineUid(raw);
            if (uid !== callerUid && !memberUids.includes(uid)) memberUids.push(uid);
          }
          if (!memberUids.length) throw toHttpsError(deps, "invalid-argument", "請至少邀請一位好友", { code: "INVALID_MEMBERS" });
          if (memberUids.length > PM_GROUP_MAX_MEMBERS - 1) {
            throw toHttpsError(deps, "invalid-argument", "群組人數已達上限", { code: "GROUP_FULL" });
          }
          const clientOpId = assertClientId(data.clientOpId, "clientOpId");
          const gid = pmGroupIdFromOp(callerUid, clientOpId);
          gidHash = idHash(gid);

          const groupSnap = await get(groupRef(db, gid));
          if (groupSnap.exists) {
            const existing = getData(groupSnap);
            if (existing.ownerUid === callerUid) {
              return { response: { ok: true, action: "create", groupId: gid, deduped: true }, audits: [] };
            }
            throw toHttpsError(deps, "already-exists", "這個操作識別碼已被使用", { code: "OP_EXISTS" });
          }

          const settingsSnap = await get(db.collection("siteConfig").doc("privateMessage"));
          if (getData(settingsSnap).allowPmGroups !== true) {
            throw toHttpsError(deps, "failed-precondition", "群組私訊暫停中", { code: "PM_GROUPS_DISABLED" });
          }
          const callerUserSnap = await get(db.collection("users").doc(callerUid));
          if (!callerUserSnap.exists) throw toHttpsError(deps, "failed-precondition", "請重新登入後再試", { code: "NO_PROFILE" });
          const callerUser = getData(callerUserSnap);
          assertNotRestricted(callerUser, deps);
          const callerGraphSnap = await get(db.collection("socialGraph").doc(callerUid));
          const callerGraph = getData(callerGraphSnap);
          const callerStateSnap = await get(stateRef(db, callerUid));
          const callerState = getData(callerStateSnap);
          if (Number(callerState.groupCount || 0) >= PM_GROUP_MAX_PER_USER) {
            throw toHttpsError(deps, "failed-precondition", "你加入的群組已達上限", { code: "GROUP_LIMIT" });
          }
          const callerRateSnap = await get(rateRef(db, callerUid, dateKey));
          const callerRate = getData(callerRateSnap);
          if (Number(callerRate.groupCreated || 0) >= PM_GROUP_DAILY_CREATE || rejectedLimitReached(callerRate)) {
            throw toHttpsError(deps, "resource-exhausted", "今天建立群組次數已達上限", { code: "RATE_CREATE" });
          }

          const allowedMembers = [];
          const memberUsers = new Map();
          const isBlockedPair = createBlockChecker(db, tx);
          for (const uid of memberUids) {
            // 3b3c（顧問 §3.1866）：非好友、封鎖、找不到、對方群組數已滿、受邀者彼此封鎖一律回同一個 CANNOT_JOIN，
            // 外部分不出是哪一種（取代 3c 的 NOT_FRIEND／MEMBER_NOT_FOUND／MEMBER_GROUP_LIMIT）。
            const friendEntry = callerGraph.entries && callerGraph.entries[uid];
            if (!friendEntry || friendEntry.fr !== true) throw cannotJoinError(deps);
            if (await isBlockedPair(callerUid, uid)) throw cannotJoinError(deps);
            const userSnap = await get(db.collection("users").doc(uid));
            if (!userSnap.exists) throw cannotJoinError(deps);
            const userData = getData(userSnap);
            // 3b3c（顧問 §3.1870）：停權也併入 CANNOT_JOIN，不再列 skipped（取代 3c 的 restricted skipped）。
            if (userData.isRestricted === true || userData.restricted === true) throw cannotJoinError(deps);
            const peerStateSnap = await get(stateRef(db, uid));
            const peerState = getData(peerStateSnap);
            if (Number(peerState.groupCount || 0) >= PM_GROUP_MAX_PER_USER) throw cannotJoinError(deps);
            allowedMembers.push(uid);
            memberUsers.set(uid, userData);
          }
          const finalMemberUids = [callerUid, ...allowedMembers];
          if (finalMemberUids.length > PM_GROUP_MAX_MEMBERS) {
            throw toHttpsError(deps, "failed-precondition", "群組人數已達上限", { code: "GROUP_FULL" });
          }
          // 受邀者彼此之間有封鎖就整筆拒絕（建立者與各受邀者已在上面逐一檢查）。
          if (await isBlockedPair.anyAmong(allowedMembers, [])) throw cannotJoinError(deps);
          assertContent();

          const memberColors = {};
          const freedColors = [];
          const callerRole = deps.pmNormalizeRole(callerUser.role);
          memberColors[callerUid] = pickMemberColor({
            memberColors, freedColors, role: callerRole, randomInt: crypto.randomInt,
          });
          for (const uid of allowedMembers) {
            const userData = memberUsers.get(uid) || {};
            const role = deps.pmNormalizeRole(userData.role);
            const color = pickMemberColor({
              memberColors, freedColors, role, randomInt: crypto.randomInt,
            });
            memberColors[uid] = color;
          }

          const seq = 1;
          const mid = `pmgm_sys_${gid}_${seq}`;
          const callerName = deps.pmDisplayName(callerUser, callerUid);
          const callerAvatar = deps.pmPictureUrl(callerUser) || "";
          const preview = "建立了群組";
          tx.set(groupRef(db, gid), {
            v: 1,
            groupId: gid,
            name,
            ownerUid: callerUid,
            memberUids: finalMemberUids,
            memberCount: finalMemberUids.length,
            memberColors,
            freedColors,
            seq,
            lastMessageId: mid,
            lastMessagePreview: preview,
            lastMessageFromUid: callerUid,
            lastMessageFromName: callerName,
            lastMessageStatus: "system",
            lastMessageAt: nowTs,
            status: "active",
            createdAt: nowTs,
            updatedAt: nowTs,
          });

          for (const uid of finalMemberUids) {
            const userData = uid === callerUid ? callerUser : (memberUsers.get(uid) || {});
            const role = deps.pmNormalizeRole(userData.role);
            const displayName = deps.pmDisplayName(userData, uid);
            const avatar = deps.pmPictureUrl(userData) || "";
            const readSeq = uid === callerUid ? seq : 0;
            tx.set(memberRef(db, gid, uid), {
              uid,
              role: uid === callerUid ? "owner" : "member",
              siteRole: role,
              name: displayName,
              avatar,
              joinedAt: nowTs,
              joinedSeq: 0,
              readSeq,
              readAt: uid === callerUid ? nowTs : null,
              addedByUid: callerUid,
            });
            tx.set(threadRef(db, uid, gid), {
              groupId: gid,
              joinedSeq: 0,
              readSeq,
              updatedAt: nowTs,
            });
            tx.set(stateRef(db, uid), {
              groupCount: FieldValue.increment(1),
              updatedAt: nowTs,
            }, { merge: true });
          }

          tx.set(messageRef(db, gid, mid), {
            id: mid,
            messageId: mid,
            groupId: gid,
            seq,
            type: "system",
            systemAction: "create",
            fromUid: callerUid,
            senderName: callerName,
            senderAvatar: callerAvatar,
            body: "",
            preview,
            status: "active",
            reactions: {},
            clientMsgId: null,
            editedAt: null,
            editVersion: 0,
            recalledAt: null,
            recalledByUid: null,
            createdAt: nowTs,
            updatedAt: nowTs,
          });

          if (callerRateSnap.exists) {
            tx.update(rateRef(db, callerUid, dateKey), {
              groupCreated: FieldValue.increment(1),
              updatedAt: nowTs,
            });
          } else {
            tx.set(rateRef(db, callerUid, dateKey), {
              dateKey,
              groupCreated: 1,
              groupSent: 0,
              groupAdded: 0,
              reactions: 0,
              createdAt: nowTs,
              updatedAt: nowTs,
            });
          }

          audits.push({
            action: "group_create",
            payload: { actorUid: callerUid, conversationId: gid, messageId: mid, result: "success" },
          });
          response = { ok: true, action: "create", groupId: gid, skipped: [] };
        } else if (parsedAction === "send") {
          const gid = typeof data.groupId === "string" ? data.groupId : "";
          if (!PM_GROUP_ID_RE.test(gid)) throw toHttpsError(deps, "invalid-argument", "invalid groupId", { code: "INVALID_GROUP_ID" });
          gidHash = idHash(gid);
          const body = normalizeMessageBody(data.body);
          if (!body || Array.from(body).length > PM_MAX_BODY_LENGTH) {
            throw toHttpsError(deps, "invalid-argument", "訊息內容無效", { code: "INVALID_BODY" });
          }
          const clientMsgId = assertClientId(data.clientMsgId, "clientMsgId");
          const mid = pmGroupMessageId(gid, callerUid, clientMsgId);

          const groupSnap = await get(groupRef(db, gid));
          if (!groupSnap.exists || getData(groupSnap).status !== "active") {
            throw toHttpsError(deps, "failed-precondition", "群組不存在或已刪除", { code: "GROUP_UNAVAILABLE" });
          }
          const group = getData(groupSnap);
          const memberSnap = await get(memberRef(db, gid, callerUid));
          if (!memberSnap.exists) throw toHttpsError(deps, "permission-denied", "你不是群組成員", { code: "NOT_MEMBER" });
          const member = getData(memberSnap);

          const existingMsgSnap = await get(messageRef(db, gid, mid));
          if (existingMsgSnap.exists) {
            const existing = getData(existingMsgSnap);
            if (existing.fromUid !== callerUid) {
              throw toHttpsError(deps, "failed-precondition", "用戶端訊息識別碼重複使用", { code: "CLIENT_ID_REUSED" });
            }
            if (existing.body === body) {
              return { response: { ok: true, action: "send", groupId: gid, messageId: mid, seq: existing.seq, deduped: true }, audits: [] };
            }
            throw toHttpsError(deps, "failed-precondition", "用戶端訊息識別碼重複使用", { code: "CLIENT_ID_REUSED" });
          }

          const settingsSnap = await get(db.collection("siteConfig").doc("privateMessage"));
          if (getData(settingsSnap).allowPmGroups !== true) {
            throw toHttpsError(deps, "failed-precondition", "群組私訊暫停中", { code: "PM_GROUPS_DISABLED" });
          }
          const callerUserSnap = await get(db.collection("users").doc(callerUid));
          if (!callerUserSnap.exists) throw toHttpsError(deps, "failed-precondition", "請重新登入後再試", { code: "NO_PROFILE" });
          const callerUser = getData(callerUserSnap);
          assertNotRestricted(callerUser, deps);
          const callerRateSnap = await get(rateRef(db, callerUid, dateKey));
          const callerRate = getData(callerRateSnap);
          if (Number(callerRate.groupSent || 0) >= PM_GROUP_DAILY_SEND) {
            throw toHttpsError(deps, "resource-exhausted", "今天群組訊息次數已達上限", { code: "RATE_SEND" });
          }
          assertContent();

          const seq = Number(group.seq || 0) + 1;
          const callerName = deps.pmDisplayName(callerUser, callerUid);
          const callerAvatar = deps.pmPictureUrl(callerUser) || "";
          const preview = deps.pmMessagePreview(body);
          tx.set(messageRef(db, gid, mid), {
            id: mid,
            messageId: mid,
            groupId: gid,
            seq,
            type: "text",
            systemAction: null,
            fromUid: callerUid,
            senderName: callerName,
            senderAvatar: callerAvatar,
            body,
            preview,
            status: "active",
            reactions: {},
            clientMsgId,
            editedAt: null,
            editVersion: 0,
            recalledAt: null,
            recalledByUid: null,
            createdAt: nowTs,
            updatedAt: nowTs,
          });
          tx.set(groupRef(db, gid), {
            seq,
            lastMessageId: mid,
            lastMessagePreview: preview,
            lastMessageFromUid: callerUid,
            lastMessageFromName: callerName,
            lastMessageStatus: "active",
            lastMessageAt: nowTs,
            updatedAt: nowTs,
          }, { merge: true });
          tx.set(threadRef(db, callerUid, gid), {
            groupId: gid,
            joinedSeq: Number(member.joinedSeq || 0),
            readSeq: seq,
            updatedAt: nowTs,
          }, { merge: true });
          const callerRole = deps.pmNormalizeRole(callerUser.role);
          tx.set(memberRef(db, gid, callerUid), {
            readSeq: seq,
            readAt: nowTs,
            siteRole: member.siteRole === callerRole ? member.siteRole : callerRole,
            updatedAt: nowTs,
          }, { merge: true });
          if (callerRateSnap.exists) {
            tx.update(rateRef(db, callerUid, dateKey), {
              groupSent: FieldValue.increment(1),
              updatedAt: nowTs,
            });
          } else {
            tx.set(rateRef(db, callerUid, dateKey), {
              dateKey,
              groupSent: 1,
              groupCreated: 0,
              groupAdded: 0,
              reactions: 0,
              createdAt: nowTs,
              updatedAt: nowTs,
            });
          }
          response = { ok: true, action: "send", groupId: gid, messageId: mid, seq };
        } else if (parsedAction === "edit" || parsedAction === "recall") {
          const gid = typeof data.groupId === "string" ? data.groupId : "";
          if (!PM_GROUP_ID_RE.test(gid)) throw toHttpsError(deps, "invalid-argument", "invalid groupId", { code: "INVALID_GROUP_ID" });
          gidHash = idHash(gid);
          const mid = typeof data.messageId === "string" ? data.messageId : "";
          if (!/^[A-Za-z0-9_-]{1,80}$/.test(mid)) throw toHttpsError(deps, "invalid-argument", "invalid messageId", { code: "INVALID_MESSAGE_ID" });
          const nextBody = parsedAction === "edit" ? normalizeMessageBody(data.body) : "";
          if (parsedAction === "edit" && (!nextBody || Array.from(nextBody).length > PM_MAX_BODY_LENGTH)) {
            throw toHttpsError(deps, "invalid-argument", "訊息內容無效", { code: "INVALID_BODY" });
          }

          const groupSnap = await get(groupRef(db, gid));
          if (!groupSnap.exists || getData(groupSnap).status !== "active") {
            throw toHttpsError(deps, "failed-precondition", "群組不存在或已刪除", { code: "GROUP_UNAVAILABLE" });
          }
          const group = getData(groupSnap);
          const memberSnap = await get(memberRef(db, gid, callerUid));
          if (!memberSnap.exists) throw toHttpsError(deps, "permission-denied", "你不是群組成員", { code: "NOT_MEMBER" });
          const member = getData(memberSnap);
          const callerUserSnap = await get(db.collection("users").doc(callerUid));
          if (!callerUserSnap.exists) throw toHttpsError(deps, "failed-precondition", "請重新登入後再試", { code: "NO_PROFILE" });
          const callerUser = getData(callerUserSnap);
          assertNotRestricted(callerUser, deps);
          const msgSnap = await get(messageRef(db, gid, mid));
          if (!msgSnap.exists) throw toHttpsError(deps, "not-found", "訊息不存在", { code: "MESSAGE_NOT_FOUND" });
          const message = getData(msgSnap);
          if (Number(message.seq || 0) <= Number(member.joinedSeq || 0)) {
            throw toHttpsError(deps, "not-found", "訊息不存在", { code: "MESSAGE_NOT_FOUND" });
          }
          if (message.type === "system") {
            throw toHttpsError(deps, "failed-precondition", "系統訊息不可修改", { code: "SYSTEM_MESSAGE" });
          }
          if (message.status === "recalled") {
            throw toHttpsError(deps, "failed-precondition", "訊息已撤回", { code: "MESSAGE_RECALLED" });
          }
          if (message.fromUid !== callerUid) {
            throw toHttpsError(deps, "permission-denied", "只有寄件人可以操作", { code: "NOT_SENDER" });
          }
          if (parsedAction === "recall") {
            const createdMs = getMillis(message.createdAt);
            if (createdMs && Date.now() - createdMs > PM_GROUP_RECALL_WINDOW_MS) {
              throw toHttpsError(deps, "failed-precondition", "超過可撤回時間", { code: "RECALL_WINDOW" });
            }
          } else {
            const readSnap = await tx.get(
              db.collection("pmGroups").doc(gid).collection("members")
                .where("readSeq", ">=", message.seq)
                .limit(PM_GROUP_MAX_MEMBERS),
            );
            const hasOtherRead = (readSnap.docs || []).some((doc) => {
              if (doc.id === callerUid) return false;
              const d = getData(doc);
              if (Number(d.joinedSeq || 0) >= Number(message.seq || 0)) return false;
              return Number(d.readSeq || 0) >= Number(message.seq || 0);
            });
            if (hasOtherRead) {
              throw toHttpsError(deps, "failed-precondition", "已有其他成員讀取，無法編輯", { code: "ALREADY_READ" });
            }
          }

          assertContent();

          const auditSnap = await get(auditMessageRef(db, gid, mid));
          const audit = getData(auditSnap);
          const history = Array.isArray(audit.editHistory) ? audit.editHistory.slice(-(PM_GROUP_AUDIT_HISTORY_MAX - 1)) : [];
          const historyEntry = {
            action: parsedAction,
            oldBody: message.body || "",
            newBody: parsedAction === "edit" ? nextBody : "",
            editedAt: nowTs,
            editedByUid: callerUid,
          };
          if (parsedAction === "edit") {
            tx.set(messageRef(db, gid, mid), {
              body: nextBody,
              preview: deps.pmMessagePreview(nextBody),
              status: "edited",
              editedAt: nowTs,
              editVersion: Number(message.editVersion || 0) + 1,
              updatedAt: nowTs,
            }, { merge: true });
            if (group.lastMessageId === mid) {
              tx.set(groupRef(db, gid), {
                lastMessagePreview: deps.pmMessagePreview(nextBody),
                lastMessageStatus: "edited",
                updatedAt: nowTs,
              }, { merge: true });
            }
            audits.push({
              action: "group_edit",
              payload: { actorUid: callerUid, conversationId: gid, messageId: mid, result: "success" },
            });
            response = { ok: true, action: "edit", groupId: gid, messageId: mid, status: "edited" };
          } else {
            tx.set(messageRef(db, gid, mid), {
              body: "",
              preview: "訊息已撤回",
              status: "recalled",
              recalledAt: nowTs,
              recalledByUid: callerUid,
              reactions: FieldValue.delete(),
              updatedAt: nowTs,
            }, { merge: true });
            if (group.lastMessageId === mid) {
              tx.set(groupRef(db, gid), {
                lastMessagePreview: "訊息已撤回",
                lastMessageStatus: "recalled",
                updatedAt: nowTs,
              }, { merge: true });
            }
            audits.push({
              action: "group_recall",
              payload: { actorUid: callerUid, conversationId: gid, messageId: mid, result: "success" },
            });
            response = { ok: true, action: "recall", groupId: gid, messageId: mid, status: "recalled" };
          }
          tx.set(auditMessageRef(db, gid, mid), {
            editHistory: [...history, historyEntry],
            updatedAt: nowTs,
            retentionDeleteAfter: deps.pmRetentionTimestamp(now),
          }, { merge: true });
          // 上層文件帶保留期，讓每日排程能依期限整包刪除（同 1:1 pmAuditConversations；PM 終審補）。
          tx.set(db.collection("pmGroupAudit").doc(gid), {
            groupId: gid,
            updatedAt: nowTs,
            retentionDeleteAfter: deps.pmRetentionTimestamp(now),
          }, { merge: true });
        } else if (parsedAction === "markRead") {
          const gid = typeof data.groupId === "string" ? data.groupId : "";
          if (!PM_GROUP_ID_RE.test(gid)) throw toHttpsError(deps, "invalid-argument", "invalid groupId", { code: "INVALID_GROUP_ID" });
          gidHash = idHash(gid);
          const requestedSeq = Number(data.seq);
          if (!Number.isFinite(requestedSeq) || requestedSeq < 0) {
            throw toHttpsError(deps, "invalid-argument", "invalid seq", { code: "INVALID_SEQ" });
          }
          const groupSnap = await get(groupRef(db, gid));
          if (!groupSnap.exists || getData(groupSnap).status !== "active") {
            throw toHttpsError(deps, "failed-precondition", "群組不存在或已刪除", { code: "GROUP_UNAVAILABLE" });
          }
          const group = getData(groupSnap);
          const memberSnap = await get(memberRef(db, gid, callerUid));
          if (!memberSnap.exists) throw toHttpsError(deps, "permission-denied", "你不是群組成員", { code: "NOT_MEMBER" });
          const member = getData(memberSnap);
          const threadSnap = await get(threadRef(db, callerUid, gid));
          const thread = getData(threadSnap);
          const nextSeq = Math.min(Math.floor(requestedSeq), Number(group.seq || 0));
          const prevMemberSeq = Number(member.readSeq || 0);
          const prevThreadSeq = Number(thread.readSeq || 0);
          const memberNext = Math.max(prevMemberSeq, nextSeq);
          const threadNext = Math.max(prevThreadSeq, nextSeq);
          if (memberNext === prevMemberSeq && threadNext === prevThreadSeq) {
            response = { ok: true, action: "markRead", groupId: gid, readSeq: nextSeq };
          } else {
            const memberPatch = { readSeq: memberNext, updatedAt: nowTs };
            if (memberNext > prevMemberSeq) memberPatch.readAt = nowTs;
            tx.set(memberRef(db, gid, callerUid), memberPatch, { merge: true });
            tx.set(threadRef(db, callerUid, gid), {
              groupId: gid,
              joinedSeq: Number(member.joinedSeq || 0),
              readSeq: threadNext,
              updatedAt: nowTs,
            }, { merge: true });
            response = { ok: true, action: "markRead", groupId: gid, readSeq: Math.max(memberNext, threadNext) };
          }
        } else if (parsedAction === "rename") {
          const gid = typeof data.groupId === "string" ? data.groupId : "";
          if (!PM_GROUP_ID_RE.test(gid)) throw toHttpsError(deps, "invalid-argument", "invalid groupId", { code: "INVALID_GROUP_ID" });
          gidHash = idHash(gid);
          const name = normalizeGroupName(data.name);
          const groupSnap = await get(groupRef(db, gid));
          if (!groupSnap.exists || getData(groupSnap).status !== "active") {
            throw toHttpsError(deps, "failed-precondition", "群組不存在或已刪除", { code: "GROUP_UNAVAILABLE" });
          }
          const group = getData(groupSnap);
          const memberSnap = await get(memberRef(db, gid, callerUid));
          if (!memberSnap.exists) throw toHttpsError(deps, "permission-denied", "你不是群組成員", { code: "NOT_MEMBER" });
          const member = getData(memberSnap);
          if (member.role !== "owner") throw toHttpsError(deps, "permission-denied", "只有群組擁有者可改名", { code: "NOT_OWNER" });
          if (group.name === name) {
            return { response: { ok: true, action: "rename", groupId: gid, noop: true }, audits: [] };
          }
          const callerUserSnap = await get(db.collection("users").doc(callerUid));
          if (!callerUserSnap.exists) throw toHttpsError(deps, "failed-precondition", "請重新登入後再試", { code: "NO_PROFILE" });
          const callerUser = getData(callerUserSnap);
          assertNotRestricted(callerUser, deps);
          // 每日改名上限：每次改名都會產生系統訊息、增加所有人未讀（PM 終審 P3-3）。
          const callerRateSnap = await get(rateRef(db, callerUid, dateKey));
          const callerRate = getData(callerRateSnap);
          if (Number(callerRate.groupRenamed || 0) >= PM_GROUP_DAILY_RENAME) {
            throw toHttpsError(deps, "resource-exhausted", "今天改名次數已達上限", { code: "RATE_RENAME" });
          }
          assertContent();
          const seq = Number(group.seq || 0) + 1;
          const mid = `pmgm_sys_${gid}_${seq}`;
          const callerName = deps.pmDisplayName(callerUser, callerUid);
          const preview = `群組改名為「${name}」`;
          tx.set(groupRef(db, gid), {
            name,
            seq,
            lastMessageId: mid,
            lastMessagePreview: preview,
            lastMessageFromUid: callerUid,
            lastMessageFromName: callerName,
            lastMessageStatus: "system",
            lastMessageAt: nowTs,
            updatedAt: nowTs,
          }, { merge: true });
          tx.set(messageRef(db, gid, mid), {
            id: mid,
            messageId: mid,
            groupId: gid,
            seq,
            type: "system",
            systemAction: "rename",
            fromUid: callerUid,
            senderName: callerName,
            senderAvatar: deps.pmPictureUrl(callerUser) || "",
            body: "",
            preview,
            status: "active",
            reactions: {},
            clientMsgId: null,
            editedAt: null,
            editVersion: 0,
            recalledAt: null,
            recalledByUid: null,
            createdAt: nowTs,
            updatedAt: nowTs,
          });
          if (callerRateSnap.exists) {
            tx.update(rateRef(db, callerUid, dateKey), {
              groupRenamed: FieldValue.increment(1),
              updatedAt: nowTs,
            });
          } else {
            tx.set(rateRef(db, callerUid, dateKey), {
              dateKey,
              groupRenamed: 1,
              groupAdded: 0,
              groupSent: 0,
              groupCreated: 0,
              reactions: 0,
              createdAt: nowTs,
              updatedAt: nowTs,
            });
          }
          audits.push({
            action: "group_rename",
            payload: { actorUid: callerUid, conversationId: gid, messageId: mid, result: "success" },
          });
          response = { ok: true, action: "rename", groupId: gid };
        } else if (parsedAction === "addMembers") {
          const gid = typeof data.groupId === "string" ? data.groupId : "";
          if (!PM_GROUP_ID_RE.test(gid)) throw toHttpsError(deps, "invalid-argument", "invalid groupId", { code: "INVALID_GROUP_ID" });
          gidHash = idHash(gid);
          const rawMemberUids = Array.isArray(data.memberUids) ? data.memberUids : [];
          // 原始陣列只擋明顯過長（含自己與重複仍可容忍）；去重後再以 MAX-1 判斷（PM 終審 P3-2）。
          if (rawMemberUids.length > PM_GROUP_MAX_MEMBERS * 2) {
            throw toHttpsError(deps, "invalid-argument", "群組人數已達上限", { code: "GROUP_FULL" });
          }
          const requested = [];
          for (const raw of rawMemberUids) {
            const uid = assertLineUid(raw);
            if (uid !== callerUid && !requested.includes(uid)) requested.push(uid);
          }
          if (!requested.length) throw toHttpsError(deps, "invalid-argument", "請至少邀請一位好友", { code: "INVALID_MEMBERS" });
          if (requested.length > PM_GROUP_MAX_MEMBERS - 1) {
            throw toHttpsError(deps, "invalid-argument", "群組人數已達上限", { code: "GROUP_FULL" });
          }

          const settingsSnap = await get(db.collection("siteConfig").doc("privateMessage"));
          if (getData(settingsSnap).allowPmGroups !== true) {
            throw toHttpsError(deps, "failed-precondition", "群組私訊暫停中", { code: "PM_GROUPS_DISABLED" });
          }
          const groupSnap = await get(groupRef(db, gid));
          if (!groupSnap.exists || getData(groupSnap).status !== "active") {
            throw toHttpsError(deps, "failed-precondition", "群組不存在或已刪除", { code: "GROUP_UNAVAILABLE" });
          }
          const group = getData(groupSnap);
          const callerMemberSnap = await get(memberRef(db, gid, callerUid));
          if (!callerMemberSnap.exists) throw toHttpsError(deps, "permission-denied", "你不是群組成員", { code: "NOT_MEMBER" });
          const callerMember = getData(callerMemberSnap);
          if (callerMember.role !== "owner") {
            throw toHttpsError(deps, "permission-denied", "只有群組擁有者可邀請成員", { code: "NOT_OWNER" });
          }
          const callerUserSnap = await get(db.collection("users").doc(callerUid));
          if (!callerUserSnap.exists) throw toHttpsError(deps, "failed-precondition", "請重新登入後再試", { code: "NO_PROFILE" });
          const callerUser = getData(callerUserSnap);
          assertNotRestricted(callerUser, deps);
          const callerGraphSnap = await get(db.collection("socialGraph").doc(callerUid));
          const callerGraph = getData(callerGraphSnap);
          const callerRateSnap = await get(rateRef(db, callerUid, dateKey));
          const callerRate = getData(callerRateSnap);
          if (rejectedLimitReached(callerRate)) {
            throw toHttpsError(deps, "resource-exhausted", "今天邀請成員次數已達上限", { code: "RATE_ADD" });
          }

          const existingMemberUids = Array.isArray(group.memberUids) ? group.memberUids : [];
          // 只算「不在群內且是好友」的人；非好友稍後整筆回 CANNOT_JOIN，不佔名額（PM 終審 P3-1）。
          const toAdd = requested.filter((uid) => !existingMemberUids.includes(uid)
            && !!(callerGraph.entries && callerGraph.entries[uid] && callerGraph.entries[uid].fr === true));
          if (Number(group.memberCount || 0) + toAdd.length > PM_GROUP_MAX_MEMBERS) {
            throw toHttpsError(deps, "failed-precondition", "群組人數已達上限", { code: "GROUP_FULL" });
          }

          const added = [];
          const skipped = [];
          const candidateUsers = new Map();
          const isBlockedPair = createBlockChecker(db, tx);
          for (const uid of requested) {
            if (existingMemberUids.includes(uid)) {
              skipped.push({ uid, reason: "already-member" });
              continue;
            }
            // 3b3c（顧問 §3.1866、§3.1870）：非好友、與擁有者封鎖、找不到、停權、對方群組數已滿，改為整筆回 CANNOT_JOIN，
            // 與成員之間封鎖同一個回應（取代 3c 的 skipped not-friend／not-found／restricted／user-group-limit）。
            const friendEntry = callerGraph.entries && callerGraph.entries[uid];
            if (!friendEntry || friendEntry.fr !== true) throw cannotJoinError(deps);
            if (await isBlockedPair(callerUid, uid)) throw cannotJoinError(deps);
            const userSnap = await get(db.collection("users").doc(uid));
            if (!userSnap.exists) throw cannotJoinError(deps);
            const userData = getData(userSnap);
            if (userData.isRestricted === true || userData.restricted === true) throw cannotJoinError(deps);
            const peerStateSnap = await get(stateRef(db, uid));
            const peerState = getData(peerStateSnap);
            if (Number(peerState.groupCount || 0) >= PM_GROUP_MAX_PER_USER) throw cannotJoinError(deps);
            added.push(uid);
            candidateUsers.set(uid, userData);
          }
          if (!added.length) {
            return { response: { ok: true, action: "addMembers", groupId: gid, added: [], skipped }, audits: [] };
          }
          if (Number(callerRate.groupAdded || 0) + added.length > PM_GROUP_DAILY_ADD) {
            throw toHttpsError(deps, "resource-exhausted", "今天邀請成員次數已達上限", { code: "RATE_ADD" });
          }
          if (Number(group.memberCount || 0) + added.length > PM_GROUP_MAX_MEMBERS) {
            throw toHttpsError(deps, "failed-precondition", "群組人數已達上限", { code: "GROUP_FULL" });
          }
          // 新成員與其他既有成員、新成員彼此之間有封鎖就整筆拒絕（擁有者與各新成員已在上面逐一檢查）。
          if (await isBlockedPair.anyAmong(added, existingMemberUids.filter((uid) => uid !== callerUid))) {
            throw cannotJoinError(deps);
          }

          const memberColors = isPlainObject(group.memberColors) ? { ...group.memberColors } : {};
          let freedColors = Array.isArray(group.freedColors) ? group.freedColors.slice() : [];
          for (const uid of added) {
            const userData = candidateUsers.get(uid) || {};
            const role = deps.pmNormalizeRole(userData.role);
            let color;
            try {
              color = pickMemberColor({ memberColors, freedColors, role, randomInt: crypto.randomInt });
            } catch (_) {
              throw toHttpsError(deps, "failed-precondition", "群組顏色已用完", { code: "COLOR_EXHAUSTED" });
            }
            if (freedColors.includes(color) && !Object.values(memberColors).includes(color)) {
              freedColors = freedColors.filter((n) => n !== color);
            }
            memberColors[uid] = color;
          }

          const finalMemberUids = [...(Array.isArray(group.memberUids) ? group.memberUids : []), ...added];
          const seq = Number(group.seq || 0) + 1;
          const mid = `pmgm_sys_${gid}_${seq}`;
          const callerName = deps.pmDisplayName(callerUser, callerUid);
          const addedNames = added.map((uid) => deps.pmDisplayName(candidateUsers.get(uid) || {}, uid));
          const preview = `加入了 ${addedNames.join("、")}`;
          tx.set(groupRef(db, gid), {
            memberUids: finalMemberUids,
            memberCount: finalMemberUids.length,
            memberColors,
            freedColors,
            seq,
            lastMessageId: mid,
            lastMessagePreview: preview,
            lastMessageFromUid: callerUid,
            lastMessageFromName: callerName,
            lastMessageStatus: "system",
            lastMessageAt: nowTs,
            updatedAt: nowTs,
          }, { merge: true });
          for (const uid of added) {
            const userData = candidateUsers.get(uid) || {};
            const role = deps.pmNormalizeRole(userData.role);
            tx.set(memberRef(db, gid, uid), {
              uid,
              role: "member",
              siteRole: role,
              name: deps.pmDisplayName(userData, uid),
              avatar: deps.pmPictureUrl(userData) || "",
              joinedAt: nowTs,
              joinedSeq: seq,
              readSeq: seq,
              readAt: nowTs,
              addedByUid: callerUid,
            });
            tx.set(threadRef(db, uid, gid), {
              groupId: gid,
              joinedSeq: seq,
              readSeq: seq,
              updatedAt: nowTs,
            });
            tx.set(stateRef(db, uid), {
              groupCount: FieldValue.increment(1),
              updatedAt: nowTs,
            }, { merge: true });
          }
          tx.set(messageRef(db, gid, mid), {
            id: mid,
            messageId: mid,
            groupId: gid,
            seq,
            type: "system",
            systemAction: "add",
            fromUid: callerUid,
            senderName: callerName,
            senderAvatar: deps.pmPictureUrl(callerUser) || "",
            body: "",
            preview,
            status: "active",
            reactions: {},
            clientMsgId: null,
            editedAt: null,
            editVersion: 0,
            recalledAt: null,
            recalledByUid: null,
            createdAt: nowTs,
            updatedAt: nowTs,
          });
          if (callerRateSnap.exists) {
            tx.update(rateRef(db, callerUid, dateKey), {
              groupAdded: FieldValue.increment(added.length),
              updatedAt: nowTs,
            });
          } else {
            tx.set(rateRef(db, callerUid, dateKey), {
              dateKey,
              groupAdded: added.length,
              groupSent: 0,
              groupCreated: 0,
              reactions: 0,
              createdAt: nowTs,
              updatedAt: nowTs,
            });
          }
          audits.push({
            action: "group_add",
            payload: { actorUid: callerUid, conversationId: gid, messageId: mid, result: "success" },
          });
          response = { ok: true, action: "addMembers", groupId: gid, added, skipped };
        } else if (parsedAction === "leave") {
          const gid = typeof data.groupId === "string" ? data.groupId : "";
          if (!PM_GROUP_ID_RE.test(gid)) throw toHttpsError(deps, "invalid-argument", "invalid groupId", { code: "INVALID_GROUP_ID" });
          gidHash = idHash(gid);
          const groupSnap = await get(groupRef(db, gid));
          if (!groupSnap.exists || getData(groupSnap).status !== "active") {
            return { response: { ok: true, action: "leave", groupId: gid, noop: true }, audits: [] };
          }
          const group = getData(groupSnap);
          const memberSnap = await get(memberRef(db, gid, callerUid));
          if (!memberSnap.exists) {
            return { response: { ok: true, action: "leave", groupId: gid, noop: true }, audits: [] };
          }
          const member = getData(memberSnap);
          const callerUserSnap = await get(db.collection("users").doc(callerUid));
          const callerUser = getData(callerUserSnap);
          const callerName = deps.pmDisplayName(callerUser, callerUid);

          const currentMemberUids = Array.isArray(group.memberUids) ? group.memberUids.filter((uid) => uid !== callerUid) : [];
          const isLast = currentMemberUids.length === 0;
          if (isLast) {
            tx.set(groupRef(db, gid), {
              status: "deleted",
              memberUids: [],
              memberCount: 0,
              deletedAt: nowTs,
              purgeAfter: Timestamp.fromDate(new Date(now.getTime() + PM_GROUP_PURGE_MS)),
              updatedAt: nowTs,
            }, { merge: true });
            tx.delete(memberRef(db, gid, callerUid));
            tx.delete(threadRef(db, callerUid, gid));
            tx.set(stateRef(db, callerUid), {
              groupCount: FieldValue.increment(-1),
              updatedAt: nowTs,
            }, { merge: true });
            audits.push({
              action: "group_delete",
              payload: { actorUid: callerUid, conversationId: gid, result: "success" },
            });
            response = { ok: true, action: "leave", groupId: gid, deleted: true };
          } else {
            let newOwnerUid = group.ownerUid || "";
            if (member.role === "owner") {
              const membersSnap = await tx.get(
                db.collection("pmGroups").doc(gid).collection("members")
                  .orderBy("joinedSeq", "asc")
                  .limit(2),
              );
              const nextOwnerDoc = (membersSnap.docs || []).find((doc) => doc.id !== callerUid);
              if (!nextOwnerDoc) {
                throw toHttpsError(deps, "failed-precondition", "找不到可移交的成員", { code: "NO_OWNER" });
              }
              newOwnerUid = nextOwnerDoc.id;
              tx.set(memberRef(db, gid, newOwnerUid), { role: "owner", updatedAt: nowTs }, { merge: true });
            }
            const nextSeq = Number(group.seq || 0) + 1;
            const mid = `pmgm_sys_${gid}_${nextSeq}`;
            const preview = member.role === "owner"
              ? `${callerName} 退出群組，並將群組轉移給新擁有者`
              : `${callerName} 退出群組`;
            // set(merge) 會逐鍵合併 map，刪掉 key 不會生效；要用 FieldValue.delete() 才會真的移除（PM 終審修正）。
            const leftColor = isPlainObject(group.memberColors) ? group.memberColors[callerUid] : undefined;
            const memberColors = { [callerUid]: FieldValue.delete() };
            let freedColors = Array.isArray(group.freedColors) ? group.freedColors.slice() : [];
            if (Number.isInteger(leftColor)) {
              freedColors.push(leftColor);
              if (freedColors.length > PM_GROUP_FREED_COLORS_MAX) {
                freedColors = freedColors.slice(freedColors.length - PM_GROUP_FREED_COLORS_MAX);
              }
            }
            tx.set(groupRef(db, gid), {
              ownerUid: newOwnerUid || group.ownerUid,
              memberUids: currentMemberUids,
              memberCount: currentMemberUids.length,
              memberColors,
              freedColors,
              seq: nextSeq,
              lastMessageId: mid,
              lastMessagePreview: preview,
              lastMessageFromUid: callerUid,
              lastMessageFromName: callerName,
              lastMessageStatus: "system",
              lastMessageAt: nowTs,
              updatedAt: nowTs,
            }, { merge: true });
            tx.set(messageRef(db, gid, mid), {
              id: mid,
              messageId: mid,
              groupId: gid,
              seq: nextSeq,
              type: "system",
              systemAction: member.role === "owner" ? "owner_transfer" : "leave",
              fromUid: callerUid,
              senderName: callerName,
              senderAvatar: deps.pmPictureUrl(callerUser) || "",
              body: "",
              preview,
              status: "active",
              reactions: {},
              clientMsgId: null,
              editedAt: null,
              editVersion: 0,
              recalledAt: null,
              recalledByUid: null,
              createdAt: nowTs,
              updatedAt: nowTs,
            });
            tx.delete(memberRef(db, gid, callerUid));
            tx.delete(threadRef(db, callerUid, gid));
            tx.set(stateRef(db, callerUid), {
              groupCount: FieldValue.increment(-1),
              updatedAt: nowTs,
            }, { merge: true });
            audits.push({
              action: "group_leave",
              payload: { actorUid: callerUid, conversationId: gid, messageId: mid, result: "success" },
            });
            response = { ok: true, action: "leave", groupId: gid, ownerTransferredTo: member.role === "owner" ? newOwnerUid : null };
          }
        } else if (parsedAction === "delete") {
          const gid = typeof data.groupId === "string" ? data.groupId : "";
          if (!PM_GROUP_ID_RE.test(gid)) throw toHttpsError(deps, "invalid-argument", "invalid groupId", { code: "INVALID_GROUP_ID" });
          gidHash = idHash(gid);
          const groupSnap = await get(groupRef(db, gid));
          if (!groupSnap.exists || getData(groupSnap).status === "deleted") {
            return { response: { ok: true, action: "delete", groupId: gid, deleted: true, noop: true }, audits: [] };
          }
          const group = getData(groupSnap);
          const callerMemberSnap = await get(memberRef(db, gid, callerUid));
          if (!callerMemberSnap.exists) throw toHttpsError(deps, "permission-denied", "你不是群組成員", { code: "NOT_MEMBER" });
          const callerMember = getData(callerMemberSnap);
          if (callerMember.role !== "owner") throw toHttpsError(deps, "permission-denied", "只有群組擁有者可刪除群組", { code: "NOT_OWNER" });

          const membersSnap = await tx.get(
            db.collection("pmGroups").doc(gid).collection("members").limit(PM_GROUP_MAX_MEMBERS),
          );
          for (const memberDoc of membersSnap.docs || []) {
            const uid = memberDoc.id;
            tx.delete(memberRef(db, gid, uid));
            tx.delete(threadRef(db, uid, gid));
            tx.set(stateRef(db, uid), {
              groupCount: FieldValue.increment(-1),
              updatedAt: nowTs,
            }, { merge: true });
          }
          tx.set(groupRef(db, gid), {
            status: "deleted",
            memberUids: [],
            memberCount: 0,
            memberColors: {},
            freedColors: [],
            deletedAt: nowTs,
            purgeAfter: Timestamp.fromDate(new Date(now.getTime() + PM_GROUP_PURGE_MS)),
            updatedAt: nowTs,
          }, { merge: true });
          audits.push({
            action: "group_delete",
            payload: { actorUid: callerUid, conversationId: gid, result: "success" },
          });
          response = { ok: true, action: "delete", groupId: gid, deleted: true };
        }

        return { response, audits };
      });

      await runAudits(deps, result.audits);
      return result.response;
    } catch (err) {
      if (err instanceof deps.HttpsError) {
        // 3b3c（顧問 §3.1870）：交易已結束、確定回 CANNOT_JOIN 後才記一筆拒絕次數；記錄失敗只寫日誌，不改變回應。
        if (isCannotJoin(err) && rejectDateKey) {
          try {
            await rateRef(db, callerUid, rejectDateKey).set({
              dateKey: rejectDateKey,
              groupRejected: FieldValue.increment(1),
              updatedAt: rejectNowTs,
            }, { merge: true });
          } catch (countErr) {
            safeLog(deps, "warn", "[pmGroupAction] reject count failed", {
              uid: idHash(callerUid), action: parsedAction, error: String((countErr && countErr.message) || countErr).slice(0, 80),
            });
          }
        }
        throw err;
      }
      const fields = { uid: idHash(callerUid), gid: gidHash, action: parsedAction, error: String((err && err.message) || err).slice(0, 120) };
      if (err && err.code === "invalid-argument") {
        safeLog(deps, "warn", "[pmGroupAction] invalid input", fields);
        throw toHttpsError(deps, "invalid-argument", String((err && err.message) || "invalid input"), { code: "INVALID_INPUT" });
      }
      safeLog(deps, "error", "[pmGroupAction] failed", fields);
      throw toHttpsError(deps, "unavailable", "操作失敗，請稍後再試", { code: "UNAVAILABLE" });
    }
  };
}

function createReactPrivateMessageHandler(deps) {
  const { db, FieldValue, Timestamp } = deps;
  return async function reactPrivateMessageHandler(request) {
    let callerUid = "";
    let conversationHash = "";
    try {
      if (!request || !request.auth || !request.auth.uid) throw toHttpsError(deps, "unauthenticated", "請先登入");
      callerUid = assertLineUid(request.auth.uid);
      const data = isPlainObject(request.data) ? request.data : {};
      const conversationId = typeof data.conversationId === "string" ? data.conversationId : "";
      const messageId = typeof data.messageId === "string" ? data.messageId : "";
      const reaction = data.reaction === null ? null : data.reaction;
      if (!/^[A-Za-z0-9_-]{1,80}$/.test(messageId)) throw toHttpsError(deps, "invalid-argument", "invalid messageId", { code: "INVALID_MESSAGE_ID" });
      if (reaction !== null && !PM_REACTIONS.includes(reaction)) {
        throw toHttpsError(deps, "invalid-argument", "invalid reaction", { code: "INVALID_REACTION" });
      }
      const now = new Date();
      const nowTs = nowTimestamp(deps, now);
      const dateKey = deps.pmTaipeiDateKey(now);

      if (conversationId.startsWith("pmg_")) {
        if (!PM_GROUP_ID_RE.test(conversationId)) {
          throw toHttpsError(deps, "invalid-argument", "invalid conversationId", { code: "INVALID_CONVERSATION_ID" });
        }
        conversationHash = idHash(conversationId);
        const gid = conversationId;
        const result = await db.runTransaction(async (tx) => {
          const groupSnap = await tx.get(groupRef(db, gid));
          if (!groupSnap.exists || getData(groupSnap).status !== "active") {
            throw toHttpsError(deps, "failed-precondition", "群組不存在或已刪除", { code: "GROUP_UNAVAILABLE" });
          }
          const memberSnap = await tx.get(memberRef(db, gid, callerUid));
          if (!memberSnap.exists) throw toHttpsError(deps, "permission-denied", "你不是群組成員", { code: "NOT_MEMBER" });
          const member = getData(memberSnap);
          const callerUserSnap = await tx.get(db.collection("users").doc(callerUid));
          if (!callerUserSnap.exists) throw toHttpsError(deps, "failed-precondition", "請重新登入後再試", { code: "NO_PROFILE" });
          const callerUser = getData(callerUserSnap);
          assertNotRestricted(callerUser, deps);
          const msgSnap = await tx.get(messageRef(db, gid, messageId));
          if (!msgSnap.exists) throw toHttpsError(deps, "not-found", "訊息不存在", { code: "MESSAGE_NOT_FOUND" });
          const message = getData(msgSnap);
          if (Number(message.seq || 0) <= Number(member.joinedSeq || 0)) {
            throw toHttpsError(deps, "not-found", "訊息不存在", { code: "MESSAGE_NOT_FOUND" });
          }
          if (message.type === "system") {
            throw toHttpsError(deps, "failed-precondition", "系統訊息不可回應", { code: "SYSTEM_MESSAGE" });
          }
          if (message.status === "recalled") {
            throw toHttpsError(deps, "failed-precondition", "訊息已撤回", { code: "MESSAGE_RECALLED" });
          }
          const rateSnap = await tx.get(rateRef(db, callerUid, dateKey));
          const rate = getData(rateSnap);
          if (Number(rate.reactions || 0) >= PM_DAILY_REACTIONS) {
            throw toHttpsError(deps, "resource-exhausted", "今天表情回應次數已達上限", { code: "RATE_REACTIONS" });
          }
          const reactions = isPlainObject(message.reactions) ? message.reactions : {};
          const current = reactions[callerUid] || null;
          const next = reaction === null || reaction === current ? null : reaction;
          if (next === current) {
            return { ok: true, conversationId: gid, messageId, reaction: current, changed: false };
          }
          tx.update(messageRef(db, gid, messageId), {
            [`reactions.${callerUid}`]: next === null ? FieldValue.delete() : next,
          });
          if (rateSnap.exists) {
            tx.update(rateRef(db, callerUid, dateKey), {
              reactions: FieldValue.increment(1),
              updatedAt: nowTs,
            });
          } else {
            tx.set(rateRef(db, callerUid, dateKey), {
              dateKey,
              reactions: 1,
              groupSent: 0,
              groupCreated: 0,
              groupAdded: 0,
              createdAt: nowTs,
              updatedAt: nowTs,
            });
          }
          return { ok: true, conversationId: gid, messageId, reaction: next, changed: true };
        });
        return result;
      }

      // 1:1
      const parsed = deps.pmAssertConversationParticipant(conversationId, callerUid);
      const peerUid = parsed.participants.find((uid) => uid !== callerUid);
      conversationHash = idHash(conversationId);
      const result = await db.runTransaction(async (tx) => {
        const ownMsgRef = db.collection("users").doc(callerUid).collection("pmThreads").doc(conversationId).collection("messages").doc(messageId);
        const peerMsgRef = db.collection("users").doc(peerUid).collection("pmThreads").doc(conversationId).collection("messages").doc(messageId);
        const ownSnap = await tx.get(ownMsgRef);
        const peerSnap = await tx.get(peerMsgRef);
        if (!ownSnap.exists || !peerSnap.exists) throw toHttpsError(deps, "not-found", "訊息不存在", { code: "MESSAGE_NOT_FOUND" });
        const own = getData(ownSnap);
        const peer = getData(peerSnap);
        if (own.status === "recalled" || peer.status === "recalled") {
          throw toHttpsError(deps, "failed-precondition", "訊息已撤回", { code: "MESSAGE_RECALLED" });
        }
        const callerUserSnap = await tx.get(db.collection("users").doc(callerUid));
        if (!callerUserSnap.exists) throw toHttpsError(deps, "failed-precondition", "請重新登入後再試", { code: "NO_PROFILE" });
        const callerUser = getData(callerUserSnap);
        assertNotRestricted(callerUser, deps);
        // 3c 封鎖：一對一任一方向封鎖都不能按表情，回與私訊相同的錯誤。
        const blockRefs = edgeRefs(db, callerUid, peerUid);
        const [edgeOutSnap, edgeInSnap, moderationSnap] = await tx.getAll(blockRefs.out, blockRefs.in, moderationConfigRef(db));
        const blockState = evaluateBlock({
          config: moderationSnap.exists ? getData(moderationSnap) : null,
          edgeOut: edgeOutSnap.exists,
          edgeIn: edgeInSnap.exists,
        });
        if (blockState !== "none") throw toHttpsError(deps, "permission-denied", "pm permission denied");
        const rateSnap = await tx.get(rateRef(db, callerUid, dateKey));
        const rate = getData(rateSnap);
        if (Number(rate.reactions || 0) >= PM_DAILY_REACTIONS) {
          throw toHttpsError(deps, "resource-exhausted", "今天表情回應次數已達上限", { code: "RATE_REACTIONS" });
        }
        const current = isPlainObject(own.reactions) && own.reactions[callerUid] ? own.reactions[callerUid] : null;
        const next = reaction === null || reaction === current ? null : reaction;
        if (next === current) {
          return { ok: true, conversationId, messageId, reaction: current, changed: false };
        }
        const patch = { [`reactions.${callerUid}`]: next === null ? FieldValue.delete() : next };
        tx.update(ownMsgRef, patch);
        tx.update(peerMsgRef, patch);
        if (rateSnap.exists) {
          tx.update(rateRef(db, callerUid, dateKey), {
            reactions: FieldValue.increment(1),
            updatedAt: nowTs,
          });
        } else {
          tx.set(rateRef(db, callerUid, dateKey), {
            dateKey,
            reactions: 1,
            groupSent: 0,
            groupCreated: 0,
            groupAdded: 0,
            createdAt: nowTs,
            updatedAt: nowTs,
          });
        }
        return { ok: true, conversationId, messageId, reaction: next, changed: true };
      });
      return result;
    } catch (err) {
      if (err instanceof deps.HttpsError) throw err;
      if (err && err.code === "invalid-argument") {
        safeLog(deps, "warn", "[reactPrivateMessage] invalid input", {
          uid: idHash(callerUid),
          conversation: conversationHash,
          error: String((err && err.message) || err).slice(0, 120),
        });
        throw toHttpsError(deps, "invalid-argument", String((err && err.message) || "invalid input"), { code: "INVALID_INPUT" });
      }
      safeLog(deps, "error", "[reactPrivateMessage] failed", {
        uid: idHash(callerUid),
        conversation: conversationHash,
        error: String((err && err.message) || err).slice(0, 120),
      });
      throw toHttpsError(deps, "unavailable", "操作失敗，請稍後再試", { code: "UNAVAILABLE" });
    }
  };
}

function createPmGroupActionCallable(deps) {
  return deps.onCall(
    { region: "asia-east1", memory: "256MiB" },
    createPmGroupActionHandler(deps),
  );
}

function createReactPrivateMessageCallable(deps) {
  return deps.onCall(
    { region: "asia-east1", memory: "256MiB" },
    createReactPrivateMessageHandler(deps),
  );
}

async function purgeDeletedPmGroups({ db, now, limit = 20, logger } = {}) {
  let purged = 0;
  let failed = 0;
  try {
    const snap = await db.collection("pmGroups").where("purgeAfter", "<=", now).limit(limit).get();
    for (const doc of snap.docs || []) {
      try {
        await db.recursiveDelete(doc.ref);
        try {
          if (typeof db.recursiveDelete === "function") {
            await db.recursiveDelete(db.collection("pmGroupAudit").doc(doc.id));
          }
        } catch (auditErr) {
          // audit 刪除失敗不影響主流程；之後仍會被保留期清除接手（PM 終審 P3-5 補 log）。
          try {
            logger.error("[pmGroupPurge] deleted-group audit delete failed", {
              gidHash: idHash(doc.id),
              error: String((auditErr && auditErr.message) || auditErr).slice(0, 120),
            });
          } catch (_) {
            // ignore
          }
        }
        purged += 1;
      } catch (err) {
        failed += 1;
        try {
          logger.error("[pmGroupPurge] delete failed", {
            gidHash: idHash(doc.id),
            error: String((err && err.message) || err).slice(0, 120),
          });
        } catch (_) {
          // ignore
        }
      }
    }
  } catch (err) {
    try {
      logger.error("[pmGroupPurge] query failed", {
        error: String((err && err.message) || err).slice(0, 120),
      });
    } catch (_) {
      // ignore
    }
  }
  // 稽核保留期到期（最後一次編輯／撤回起算 180 天）的群組稽核整包刪除（PM 終審補）。
  let auditsPurged = 0;
  try {
    const auditSnap = await db.collection("pmGroupAudit").where("retentionDeleteAfter", "<=", now).limit(limit).get();
    for (const doc of auditSnap.docs || []) {
      try {
        await db.recursiveDelete(doc.ref);
        auditsPurged += 1;
      } catch (err) {
        failed += 1;
        try {
          logger.error("[pmGroupPurge] audit delete failed", {
            gidHash: idHash(doc.id),
            error: String((err && err.message) || err).slice(0, 120),
          });
        } catch (_) {
          // ignore
        }
      }
    }
  } catch (err) {
    try {
      logger.error("[pmGroupPurge] audit query failed", {
        error: String((err && err.message) || err).slice(0, 120),
      });
    } catch (_) {
      // ignore
    }
  }
  return { purged, failed, auditsPurged };
}

module.exports = {
  PM_GROUP_MAX_MEMBERS,
  PM_GROUP_NAME_MAX,
  PM_GROUP_PALETTE_GENERAL,
  PM_GROUP_ROLE_COLORS,
  PM_REACTIONS,
  PM_GROUP_RECALL_WINDOW_MS,
  pmClientMessageId,
  pmGroupMessageId,
  pmGroupIdFromOp,
  pickMemberColor,
  normalizeGroupName,
  createPmGroupActionCallable,
  createReactPrivateMessageCallable,
  purgeDeletedPmGroups,
};
