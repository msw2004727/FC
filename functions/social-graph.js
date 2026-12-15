"use strict";

/**
 * socialAction（好友／關注，2026-12-08 build-spec B 段）
 *
 * - 單一 Callable，action：follow／unfollow／request／cancel／accept／reject／unfriend／setPrefs／block／unblock。
 * - block／unblock（3c）：不受好友總開關影響；封鎖邊 blockEdges 是封鎖檢查唯一真相來源，users/{uid}/pmMeta/blocks 是本人封鎖名單（上限 500），兩者同一交易寫。
 * - 每次呼叫恰好 1 次 tx.getAll ＋ 1 次 commit；交易內不 tx.get、交易外不碰 Firestore（測試鎖住）。
 * - 台北日期鍵只用 socialDayKey()，handler 開頭算一次往下傳（顧問 §3.1429 第 8 點）。
 * - 收件匣訊息 ID（frq_）要讀申請文件才知道，不能和申請文件併進同一次 getAll；
 *   因此「狀態改寫」用 tx.update 直接寫（不先讀），訊息已被本人／管理員刪除時 commit 回 NOT_FOUND，
 *   整筆改用「略過收件匣」重跑一次（取代 build-spec B.5「收件匣訊息併進 getAll」，因為那需要第二趟讀取）。
 * - uid 只存在本人私有文件（socialGraph、收件匣）；log 一律 maskUid（顧問第 5 點）。
 * - graph 每次都整份 set（normalizeGraph → finalizeGraph → set）：normalizeGraph 沒列到的欄位寫回時會被丟掉。
 *   日後要在 socialGraph 加欄位，必須先加進 normalizeGraph（顧問 §3.1430 P3-2）。
 * - peerUid 只收 PEER_UID_RE（U＋32 碼十六進位，LINE userId 形狀）；驗收腳本與模擬器測試的帳號要用這個形狀（P3-3）。
 */

const crypto = require("crypto");
const { getTaipeiDayKey } = require("./event-view-count");
const { buildInboxMessageDoc } = require("./inbox-message-doc");
const { maskUid, formatTaipeiDateTime } = require("./notification-fields");
const { edgeRefs, moderationConfigRef, evaluateBlock } = require("./block-edges");

// ── 可調參數（同步 local-only docs/tunables.md）──
const SOCIAL_MAX_ENTRIES = 500;
const SOCIAL_MAX_PENDING_IN = 200;
const SOCIAL_RATE_MINUTE_OPS = 20;
const SOCIAL_RATE_DAY_REQUESTS = 30;
const SOCIAL_REQUEST_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const SOCIAL_PURGE_AFTER_MS = 90 * 24 * 60 * 60 * 1000;
const SOCIAL_NAME_MAX = 40;
const SOCIAL_AVATAR_MAX = 500;
const SOCIAL_FOLLOW_NOTICE_MAX_FOLLOWERS = 20;
const SOCIAL_FOLLOW_NOTICE_WARN_COUNTS = [100, 200];
const SOCIAL_TX_ATTEMPTS_WARN = 3;
const SOCIAL_OPID_MAX = 40;
const SOCIAL_BLOCK_LIST_MAX = 500;

const DAY_MS = 24 * 60 * 60 * 1000;
const PEER_UID_RE = /^U[0-9a-f]{32}$/i;
const OPID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const ACTIONS = ["follow", "unfollow", "request", "cancel", "accept", "reject", "unfriend", "setPrefs", "block", "unblock"];
// 增加關係的動作：呼叫者停權／無 users 文件、對方停權／不存在都要擋；其餘（減少關係）一律放行。
const GROWING_ACTIONS = new Set(["follow", "request", "accept"]);
const BLOCK_ACTIONS = new Set(["block", "unblock"]);

const MODULE_LOAD_MS = Date.now();
let PERF_FIRST_CALL_DONE = false;

/** 台北日期鍵 YYYYMMDD：flw_ 文件 ID、fNoteDay、reqDay、rl.day 四處只准用它。 */
function socialDayKey(nowMs) {
  return getTaipeiDayKey(nowMs).replace(/-/g, "");
}

class SocialError extends Error {
  constructor(httpsCode, code, message) {
    super(message || code);
    this.httpsCode = httpsCode;
    this.socialCode = code;
  }
}

const fail = (httpsCode, code, message) => { throw new SocialError(httpsCode, code, message); };

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cleanString(value, max) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, max);
}

function userDisplayName(userData) {
  if (!userData) return "";
  return cleanString(userData.displayName, SOCIAL_NAME_MAX)
    || cleanString(userData.name, SOCIAL_NAME_MAX)
    || cleanString(userData.lineDisplayName, SOCIAL_NAME_MAX);
}

function userAvatarUrl(userData) {
  if (!userData) return null;
  const raw = [userData.pictureUrl, userData.photoURL, userData.avatar].find((v) => typeof v === "string" && v.trim());
  if (!raw) return null;
  const url = raw.trim();
  if (url.length > SOCIAL_AVATAR_MAX || !/^https?:\/\//i.test(url)) return null;
  return url;
}

function isRestrictedUser(userData) {
  return !!userData && (userData.isRestricted === true || userData.restricted === true);
}

function cloneMap(value) {
  if (!isPlainObject(value)) return {};
  const out = {};
  Object.keys(value).forEach((k) => {
    out[k] = isPlainObject(value[k]) ? { ...value[k] } : value[k];
  });
  return out;
}

/** 讀到的 graph（可能不存在）→ 可修改的工作副本。 */
function normalizeGraph(data) {
  const d = isPlainObject(data) ? data : {};
  return {
    v: 2,
    entries: cloneMap(d.entries),
    pendingOut: cloneMap(d.pendingOut),
    pendingIn: cloneMap(d.pendingIn),
    reqDay: cloneMap(d.reqDay),
    fNoteDay: cloneMap(d.fNoteDay),
    rl: isPlainObject(d.rl) ? { ...d.rl } : {},
    counts: { following: 0, friends: 0 },
    prefs: isPlainObject(d.prefs) ? { ...d.prefs } : {},
    blocked: isPlainObject(d.blocked) ? { ...d.blocked } : {},
  };
}

function isLivePending(p, nowMs) {
  return isPlainObject(p) && Number.isFinite(p.exp) && p.exp >= nowMs;
}

/** 寫入前整理：清過期 pending、只留今天與昨天的日期鍵、刪空 entry、重算 counts。 */
function finalizeGraph(g, { nowMs, day, prevDay }) {
  ["pendingOut", "pendingIn"].forEach((key) => {
    Object.keys(g[key]).forEach((uid) => {
      if (!isLivePending(g[key][uid], nowMs)) delete g[key][uid];
    });
  });
  ["reqDay", "fNoteDay"].forEach((key) => {
    Object.keys(g[key]).forEach((uid) => {
      if (g[key][uid] !== day && g[key][uid] !== prevDay) delete g[key][uid];
    });
  });
  let following = 0;
  let friends = 0;
  Object.keys(g.entries).forEach((uid) => {
    const e = g.entries[uid];
    if (!isPlainObject(e) || (!e.f && !e.fr && !g.pendingOut[uid])) {
      delete g.entries[uid];
      return;
    }
    if (e.f) following += 1;
    if (e.fr) friends += 1;
  });
  g.counts = { following, friends };
  return g;
}

function entryCount(g) {
  return Object.keys(g.entries).length;
}

function ensureEntry(g, uid) {
  if (!isPlainObject(g.entries[uid])) g.entries[uid] = { f: false, fr: false };
  return g.entries[uid];
}

function setFollow(entry, nowMs) {
  if (!entry.f) entry.fAt = nowMs;
  entry.f = true;
}

function setFriend(entry, nowMs) {
  if (!entry.fr) entry.frAt = nowMs;
  entry.fr = true;
}

function setSnapshotName(entry, name) {
  if (name) entry.n = name;
}

function countLivePendingIn(g, nowMs, excludeUid) {
  return Object.keys(g.pendingIn).filter((uid) => uid !== excludeUid && isLivePending(g.pendingIn[uid], nowMs)).length;
}

function requestIsLivePending(req, nowMs) {
  return !!req && req.status === "pending" && Number.isFinite(req.expiresAt) && req.expiresAt >= nowMs;
}

function followNoticeBody(name, count) {
  const who = name || "會員";
  return count > 1 ? `${who} 等 ${count} 人關注了你` : `${who} 關注了你`;
}

function parseRequest(request) {
  const callerUid = request && request.auth && request.auth.uid;
  if (!callerUid) fail("unauthenticated", "UNAUTHENTICATED", "請先登入");
  const data = isPlainObject(request.data) ? request.data : {};
  const action = data.action;
  if (!ACTIONS.includes(action)) fail("invalid-argument", "INVALID_ACTION");
  let peerUid = null;
  if (data.peerUid !== undefined && data.peerUid !== null && data.peerUid !== "") {
    if (typeof data.peerUid !== "string" || !PEER_UID_RE.test(data.peerUid)) fail("invalid-argument", "INVALID_PEER");
    peerUid = data.peerUid;
    if (peerUid === callerUid) fail("invalid-argument", "SELF_TARGET");
  }
  let prefs = null;
  if (action === "setPrefs") {
    const raw = isPlainObject(data.prefs) ? data.prefs : {};
    prefs = {};
    if (typeof raw.openNotify === "boolean") prefs.openNotify = raw.openNotify;
    if (typeof raw.mute === "boolean") prefs.mute = raw.mute;
    if (!Object.keys(prefs).length) fail("invalid-argument", "INVALID_PREFS");
    if (prefs.mute !== undefined && !peerUid) fail("invalid-argument", "INVALID_PEER");
  } else if (!peerUid) {
    fail("invalid-argument", "INVALID_PEER");
  }
  const opId = typeof data.opId === "string" && OPID_RE.test(data.opId) ? data.opId.slice(0, SOCIAL_OPID_MAX) : null;
  return { callerUid, action, peerUid, prefs, opId };
}

/** 每個 action 這一次 getAll 要讀的文件（固定順序）。 */
function buildReadPlan(db, { action, callerUid, peerUid, day }) {
  const users = (uid) => db.collection("users").doc(uid);
  const graph = (uid) => db.collection("socialGraph").doc(uid);
  const reqDoc = (from, to) => db.collection("friendRequests").doc(`${from}__${to}`);
  const plan = [
    ["siteConfig", db.collection("siteConfig").doc("social")],
    ["callerUser", users(callerUid)],
    ["callerGraph", graph(callerUid)],
  ];
  switch (action) {
    case "follow":
      plan.push(["peerUser", users(peerUid)]);
      plan.push(["notice", users(peerUid).collection("inbox").doc(`flw_${day}`)]);
      plan.push(["edgeOut", edgeRefs(db, callerUid, peerUid).out]);
      plan.push(["edgeIn", edgeRefs(db, callerUid, peerUid).in]);
      plan.push(["modConfig", moderationConfigRef(db)]);
      break;
    case "request":
      plan.push(["peerUser", users(peerUid)], ["peerGraph", graph(peerUid)]);
      plan.push(["reqOut", reqDoc(callerUid, peerUid)], ["reqIn", reqDoc(peerUid, callerUid)]);
      plan.push(["edgeOut", edgeRefs(db, callerUid, peerUid).out]);
      plan.push(["edgeIn", edgeRefs(db, callerUid, peerUid).in]);
      plan.push(["modConfig", moderationConfigRef(db)]);
      break;
    case "cancel":
      plan.push(["peerGraph", graph(peerUid)], ["reqOut", reqDoc(callerUid, peerUid)]);
      break;
    case "accept":
      plan.push(["peerUser", users(peerUid)], ["peerGraph", graph(peerUid)], ["reqIn", reqDoc(peerUid, callerUid)]);
      plan.push(["edgeOut", edgeRefs(db, callerUid, peerUid).out]);
      plan.push(["edgeIn", edgeRefs(db, callerUid, peerUid).in]);
      plan.push(["modConfig", moderationConfigRef(db)]);
      break;
    case "reject":
      plan.push(["peerGraph", graph(peerUid)], ["reqIn", reqDoc(peerUid, callerUid)]);
      break;
    case "unfriend":
      plan.push(["peerGraph", graph(peerUid)]);
      break;
    case "block":
      plan.push(["peerUser", users(peerUid)]);
      plan.push(["peerGraph", graph(peerUid)]);
      plan.push(["reqOut", reqDoc(callerUid, peerUid)]);
      plan.push(["reqIn", reqDoc(peerUid, callerUid)]);
      plan.push(["blockList", users(callerUid).collection("pmMeta").doc("blocks")]);
      plan.push(["edgeOut", edgeRefs(db, callerUid, peerUid).out]);
      break;
    case "unblock":
      plan.push(["blockList", users(callerUid).collection("pmMeta").doc("blocks")]);
      plan.push(["edgeOut", edgeRefs(db, callerUid, peerUid).out]);
      break;
    default:
      break;
  }
  return plan;
}

/**
 * 純規劃：依讀到的文件決定寫入。回傳 { writes, graph, deferredError, noop, notice }。
 * writes：{ op: 'set'|'setMerge'|'create'|'update'|'delete', ref, data, inbox? }。
 */
function planSocialAction(ctx) {
  const {
    db, FieldValue, Timestamp, action, callerUid, peerUid, prefs, docs, nowMs, day, prevDay,
    skipInbox, newInboxId,
  } = ctx;
  const days = { nowMs, day, prevDay };
  const site = docs.siteConfig;
  if (!BLOCK_ACTIONS.has(action) && site.exists && site.data && site.data.enabled === false) {
    fail("failed-precondition", "SOCIAL_DISABLED", "好友功能暫停中");
  }
  const growing = GROWING_ACTIONS.has(action);
  const callerUser = docs.callerUser;
  if (growing) {
    if (!callerUser.exists) fail("failed-precondition", "CALLER_NO_PROFILE", "請重新登入後再試");
    if (isRestrictedUser(callerUser.data)) fail("permission-denied", "CALLER_RESTRICTED", "帳號目前無法使用此功能");
    const peerUser = docs.peerUser;
    if (!peerUser || !peerUser.exists || isRestrictedUser(peerUser.data)) {
      fail("not-found", "PEER_UNAVAILABLE", "目前無法對這位會員操作");
    }
    const blockState = evaluateBlock({
      config: docs.modConfig ? docs.modConfig.data : null,
      edgeOut: !!(docs.edgeOut && docs.edgeOut.exists),
      edgeIn: !!(docs.edgeIn && docs.edgeIn.exists),
    });
    if (blockState === "blocked_by_me") fail("failed-precondition", "BLOCKED_BY_YOU", "你已封鎖這位會員，解除封鎖後才能操作");
    // 被對方封鎖：與對方停權／不存在完全相同的錯誤，不透露封鎖。
    if (blockState === "blocked_by_peer") fail("not-found", "PEER_UNAVAILABLE", "目前無法對這位會員操作");
  }
  const callerName = userDisplayName(callerUser.data);
  const peerName = docs.peerUser ? userDisplayName(docs.peerUser.data) : "";
  const g = normalizeGraph(docs.callerGraph.data);
  // 動作前就在名單上的人：之後被移出名單時順手刪 meta/avatars 的鍵（Opus 審 P3-3，避免頭像文件只增不減）。
  const entriesBefore = Object.keys(g.entries);
  const peerGraphExists = !!(docs.peerGraph && docs.peerGraph.exists);
  const pg = docs.peerGraph ? normalizeGraph(docs.peerGraph.data) : null;
  const callerGraphRef = db.collection("socialGraph").doc(callerUid);
  const peerGraphRef = peerUid ? db.collection("socialGraph").doc(peerUid) : null;
  const inboxRef = (uid, id) => db.collection("users").doc(uid).collection("inbox").doc(id);
  const reqRef = (from, to) => db.collection("friendRequests").doc(`${from}__${to}`);
  const purgeAt = Timestamp.fromMillis(nowMs + SOCIAL_PURGE_AFTER_MS);
  const writes = [];
  let touchPeerGraph = false;
  let deferredError = null;
  let notice = null;
  let block = null;

  const noop = () => ({ noop: true, writes: [], graph: finalizeGraph(g, days) });
  const blockNoop = (blocked, count) => ({
    noop: true, writes: [], graph: finalizeGraph(g, days), block: { blocked, count },
  });
  // 頭像改成先收集、最後併成一筆 set merge（同一文件只寫一次）。
  const avatarPatch = {};
  const writeAvatar = () => {
    const url = userAvatarUrl(docs.peerUser && docs.peerUser.data);
    avatarPatch[peerUid] = url || FieldValue.delete();
  };
  const updateInboxStatus = (uid, msgId, actionStatus) => {
    if (skipInbox || typeof msgId !== "string" || !msgId) return;
    writes.push({ op: "update", inbox: true, ref: inboxRef(uid, msgId), data: { actionStatus } });
  };
  const makeFriends = (reqDocData) => {
    const mine = ensureEntry(g, peerUid);
    setFriend(mine, nowMs);
    setFollow(mine, nowMs);
    setSnapshotName(mine, peerName);
    delete g.pendingIn[peerUid];
    delete g.pendingOut[peerUid];
    if (pg) {
      const theirs = ensureEntry(pg, callerUid);
      setFriend(theirs, nowMs);
      setFollow(theirs, nowMs);
      setSnapshotName(theirs, callerName);
      delete pg.pendingOut[callerUid];
      delete pg.pendingIn[callerUid];
      touchPeerGraph = true;
    }
    writes.push({
      op: "setMerge",
      ref: reqRef(peerUid, callerUid),
      data: { status: "accepted", respondedAt: nowMs, purgeAt },
    });
    updateInboxStatus(callerUid, reqDocData && reqDocData.inboxMsgId, "approved");
    writeAvatar();
  };

  const entry = g.entries[peerUid];
  const blockListRef = db.collection("users").doc(callerUid).collection("pmMeta").doc("blocks");
  const blockListData = docs.blockList && docs.blockList.exists && isPlainObject(docs.blockList.data) ? docs.blockList.data : {};
  const blockList = isPlainObject(blockListData.list) ? blockListData.list : {};
  switch (action) {
    case "follow": {
      if (entry && entry.f) return noop();
      if (!entry && entryCount(g) >= SOCIAL_MAX_ENTRIES) fail("resource-exhausted", "GRAPH_FULL", "好友與關注已達上限");
      const e = ensureEntry(g, peerUid);
      setFollow(e, nowMs);
      setSnapshotName(e, peerName);
      writeAvatar();
      if (g.fNoteDay[peerUid] !== day) {
        g.fNoteDay[peerUid] = day;
        const ref = inboxRef(peerUid, `flw_${day}`);
        const old = docs.notice;
        const me = { uid: callerUid, n: callerName };
        if (old && old.exists) {
          const oldMeta = isPlainObject(old.data && old.data.meta) ? old.data.meta : {};
          const oldFollowers = Array.isArray(oldMeta.followers) ? oldMeta.followers : [];
          const count = (Number.isFinite(oldMeta.count) ? oldMeta.count : oldFollowers.length) + 1;
          const followers = [me, ...oldFollowers.filter((f) => isPlainObject(f) && f.uid !== callerUid)]
            .slice(0, SOCIAL_FOLLOW_NOTICE_MAX_FOLLOWERS);
          const body = followNoticeBody(callerName, count);
          writes.push({
            op: "setMerge",
            ref,
            data: {
              body, preview: body.slice(0, 43), read: false, readAt: null,
              time: formatTaipeiDateTime(nowMs), meta: { count, followers },
            },
          });
          notice = { count, created: false };
        } else {
          const body = followNoticeBody(callerName, 1);
          writes.push({
            op: "set",
            ref,
            data: buildInboxMessageDoc({
              id: `flw_${day}`, type: "system", typeName: "關注", title: "關注通知", body,
              time: formatTaipeiDateTime(nowMs), senderName: "系統", fromUid: "system",
              meta: { count: 1, followers: [me] },
            }, { createdAt: FieldValue.serverTimestamp() }),
          });
          notice = { count: 1, created: true };
        }
      }
      break;
    }
    case "unfollow": {
      if (!entry || !entry.f) return noop();
      entry.f = false;
      break;
    }
    case "request": {
      const reqOut = docs.reqOut.exists ? docs.reqOut.data : null;
      const reqIn = docs.reqIn.exists ? docs.reqIn.data : null;
      if (entry && entry.fr) return noop();
      // 對方已有有效申請給我：先於「我已有 pending」判斷，兩邊都 pending 時也直接成為好友。
      if (requestIsLivePending(reqIn, nowMs)) {
        // 雙方同時申請：直接成為好友，兩份申請都 accepted。
        if (!entry && entryCount(g) >= SOCIAL_MAX_ENTRIES) fail("resource-exhausted", "GRAPH_FULL", "好友與關注已達上限");
        makeFriends(reqIn);
        writes.push({
          op: "set",
          ref: reqRef(callerUid, peerUid),
          data: {
            fromUid: callerUid, toUid: peerUid, status: "accepted", createdAt: nowMs, expiresAt: nowMs,
            respondedAt: nowMs, purgeAt, inboxMsgId: null, attempts: ((reqOut && reqOut.attempts) || 0) + 1,
          },
        });
        if (requestIsLivePending(reqOut, nowMs)) updateInboxStatus(peerUid, reqOut.inboxMsgId, "approved");
        break;
      }
      if (requestIsLivePending(reqOut, nowMs)) return noop();
      if (g.reqDay[peerUid] === day) fail("resource-exhausted", "REQ_TODAY", "今天已送出過申請，明天再試");
      if (g.rl.day === day && (g.rl.req || 0) >= SOCIAL_RATE_DAY_REQUESTS) fail("resource-exhausted", "RATE_DAY", "今天的申請次數已達上限");
      if (!entry && entryCount(g) >= SOCIAL_MAX_ENTRIES) fail("resource-exhausted", "GRAPH_FULL", "好友與關注已達上限");
      if (pg && countLivePendingIn(pg, nowMs, callerUid) >= SOCIAL_MAX_PENDING_IN) {
        fail("not-found", "PEER_UNAVAILABLE", "目前無法對這位會員操作");
      }
      const exp = nowMs + SOCIAL_REQUEST_TTL_MS;
      const msgId = newInboxId();
      const requestId = `${callerUid}__${peerUid}`;
      writes.push({
        op: "set",
        ref: reqRef(callerUid, peerUid),
        data: {
          fromUid: callerUid, toUid: peerUid, status: "pending", createdAt: nowMs, expiresAt: exp,
          respondedAt: null, purgeAt: Timestamp.fromMillis(exp + SOCIAL_PURGE_AFTER_MS), inboxMsgId: msgId,
          attempts: ((reqOut && reqOut.attempts) || 0) + 1,
        },
      });
      const body = `${callerName || "會員"} 想加你為好友`;
      writes.push({
        op: "create",
        ref: inboxRef(peerUid, msgId),
        data: buildInboxMessageDoc({
          id: msgId, type: "system", typeName: "系統", title: "好友申請", body,
          time: formatTaipeiDateTime(nowMs), senderName: callerName || "會員", fromUid: callerUid,
          actionType: "friend_request", actionStatus: "pending",
          meta: { requestId, fromUid: callerUid, expiresAt: exp },
        }, { createdAt: FieldValue.serverTimestamp() }),
      });
      const e = ensureEntry(g, peerUid);
      setFollow(e, nowMs);
      setSnapshotName(e, peerName);
      g.pendingOut[peerUid] = { at: nowMs, exp };
      g.reqDay[peerUid] = day;
      g.rl.req = g.rl.day === day ? (g.rl.req || 0) + 1 : 1;
      g.rl.day = day;
      pg.pendingIn[callerUid] = { at: nowMs, exp, n: callerName };
      touchPeerGraph = true;
      writeAvatar();
      break;
    }
    case "cancel": {
      const reqOut = docs.reqOut.exists ? docs.reqOut.data : null;
      if (!reqOut || reqOut.status !== "pending") fail("failed-precondition", "NOT_PENDING", "這筆申請已處理");
      writes.push({
        op: "setMerge",
        ref: reqRef(callerUid, peerUid),
        data: { status: "cancelled", respondedAt: nowMs, purgeAt },
      });
      updateInboxStatus(peerUid, reqOut.inboxMsgId, "cancelled");
      delete g.pendingOut[peerUid];
      if (peerGraphExists && pg.pendingIn[callerUid]) {
        delete pg.pendingIn[callerUid];
        touchPeerGraph = true;
      }
      break;
    }
    case "accept": {
      const reqIn = docs.reqIn.exists ? docs.reqIn.data : null;
      if (!reqIn || reqIn.status !== "pending") fail("failed-precondition", "NOT_PENDING", "這筆申請已處理");
      if (reqIn.toUid !== callerUid || reqIn.fromUid !== peerUid) fail("permission-denied", "NOT_RECIPIENT", "這筆申請不是給你的");
      if (!requestIsLivePending(reqIn, nowMs)) {
        // 過期：改 expired、清兩邊 pending，commit 後再回錯誤。
        writes.push({
          op: "setMerge",
          ref: reqRef(peerUid, callerUid),
          data: { status: "expired", respondedAt: nowMs, purgeAt },
        });
        updateInboxStatus(callerUid, reqIn.inboxMsgId, "expired");
        delete g.pendingIn[peerUid];
        if (peerGraphExists && pg.pendingOut[callerUid]) {
          delete pg.pendingOut[callerUid];
          touchPeerGraph = true;
        }
        deferredError = new SocialError("failed-precondition", "EXPIRED", "這筆申請已過期");
        break;
      }
      if (!entry && entryCount(g) >= SOCIAL_MAX_ENTRIES) fail("resource-exhausted", "GRAPH_FULL", "好友與關注已達上限");
      makeFriends(reqIn);
      break;
    }
    case "reject": {
      const reqIn = docs.reqIn.exists ? docs.reqIn.data : null;
      if (!reqIn || reqIn.status !== "pending") fail("failed-precondition", "NOT_PENDING", "這筆申請已處理");
      writes.push({
        op: "setMerge",
        ref: reqRef(peerUid, callerUid),
        data: { status: "rejected", respondedAt: nowMs, purgeAt },
      });
      updateInboxStatus(callerUid, reqIn.inboxMsgId, "rejected");
      delete g.pendingIn[peerUid];
      if (peerGraphExists && pg.pendingOut[callerUid]) {
        delete pg.pendingOut[callerUid];
        touchPeerGraph = true;
      }
      break;
    }
    case "unfriend": {
      if (!entry || !entry.fr) return noop();
      // Q7（站長 12-08）：主動解除方同時取消關注；被解除方只清 fr、保留 f。不通知（Q9）。
      entry.fr = false;
      entry.f = false;
      if (peerGraphExists && isPlainObject(pg.entries[callerUid])) {
        pg.entries[callerUid].fr = false;
        touchPeerGraph = true;
      }
      break;
    }
    case "setPrefs": {
      if (prefs.mute !== undefined) {
        if (!entry) fail("invalid-argument", "NO_ENTRY", "名單裡沒有這位會員");
        entry.m = prefs.mute;
      }
      if (prefs.openNotify !== undefined) g.prefs.openNotify = prefs.openNotify;
      break;
    }
    case "block": {
      const currentCount = Object.keys(blockList).length;
      if (docs.edgeOut && docs.edgeOut.exists) {
        return blockNoop(true, currentCount);
      }
      if (!docs.peerUser || !docs.peerUser.exists) {
        fail("not-found", "PEER_UNAVAILABLE", "目前無法對這位會員操作");
      }
      const alreadyInList = !!blockList[peerUid];
      const newCount = alreadyInList ? currentCount : currentCount + 1;
      if (!alreadyInList && currentCount >= SOCIAL_BLOCK_LIST_MAX) {
        fail("resource-exhausted", "BLOCK_LIST_FULL", "封鎖名單已達上限");
      }
      writes.push({
        op: "set",
        ref: edgeRefs(db, callerUid, peerUid).out,
        data: { blockerUid: callerUid, blockedUid: peerUid, createdAt: nowMs },
      });
      writes.push({
        op: "setMerge",
        ref: blockListRef,
        data: {
          list: { [peerUid]: { n: peerName, p: userAvatarUrl(docs.peerUser.data), at: nowMs } },
          count: newCount,
          updatedAt: FieldValue.serverTimestamp(),
        },
      });
      delete g.entries[peerUid];
      delete g.pendingOut[peerUid];
      delete g.pendingIn[peerUid];
      if (peerGraphExists && pg) {
        let peerChanged = false;
        if (isPlainObject(pg.entries[callerUid]) && (pg.entries[callerUid].f || pg.entries[callerUid].fr)) {
          pg.entries[callerUid].f = false;
          pg.entries[callerUid].fr = false;
          peerChanged = true;
        }
        if (pg.pendingOut[callerUid]) { delete pg.pendingOut[callerUid]; peerChanged = true; }
        if (pg.pendingIn[callerUid]) { delete pg.pendingIn[callerUid]; peerChanged = true; }
        if (peerChanged) touchPeerGraph = true;
      }
      const reqOut = docs.reqOut && docs.reqOut.exists ? docs.reqOut.data : null;
      if (reqOut && reqOut.status === "pending") {
        writes.push({
          op: "setMerge",
          ref: reqRef(callerUid, peerUid),
          data: { status: "cancelled", respondedAt: nowMs, purgeAt },
        });
        updateInboxStatus(peerUid, reqOut.inboxMsgId, "cancelled");
      }
      const reqIn = docs.reqIn && docs.reqIn.exists ? docs.reqIn.data : null;
      if (reqIn && reqIn.status === "pending") {
        writes.push({
          op: "setMerge",
          ref: reqRef(peerUid, callerUid),
          data: { status: "cancelled", respondedAt: nowMs, purgeAt },
        });
        updateInboxStatus(callerUid, reqIn.inboxMsgId, "cancelled");
      }
      block = { blocked: true, count: newCount };
      break;
    }
    case "unblock": {
      const currentCount = Object.keys(blockList).length;
      if (!(docs.edgeOut && docs.edgeOut.exists)) {
        return blockNoop(false, currentCount);
      }
      writes.push({
        op: "delete",
        ref: edgeRefs(db, callerUid, peerUid).out,
      });
      const inList = !!blockList[peerUid];
      const newCount = inList ? currentCount - 1 : currentCount;
      writes.push({
        op: "setMerge",
        ref: blockListRef,
        data: {
          list: { [peerUid]: FieldValue.delete() },
          count: newCount,
          updatedAt: FieldValue.serverTimestamp(),
        },
      });
      block = { blocked: false, count: newCount };
      break;
    }
    default:
      fail("invalid-argument", "INVALID_ACTION");
  }

  // 每分鐘操作上限（所有會寫入的動作都算；過期回錯的 accept 也算）。
  const minute = Math.floor(nowMs / 60000);
  if (g.rl.minute === minute && (g.rl.ops || 0) >= SOCIAL_RATE_MINUTE_OPS) {
    fail("resource-exhausted", "RATE_MINUTE", "操作太頻繁，請稍後再試");
  }
  g.rl.ops = g.rl.minute === minute ? (g.rl.ops || 0) + 1 : 1;
  g.rl.minute = minute;

  finalizeGraph(g, days);
  writes.unshift({ op: "set", ref: callerGraphRef, data: { ...g, updatedAt: FieldValue.serverTimestamp() } });
  entriesBefore.forEach((uid) => {
    if (!g.entries[uid] && !(uid in avatarPatch)) avatarPatch[uid] = FieldValue.delete();
  });
  if (Object.keys(avatarPatch).length > 0) {
    writes.splice(1, 0, {
      op: "setMerge",
      ref: db.collection("socialGraph").doc(callerUid).collection("meta").doc("avatars"),
      data: avatarPatch,
    });
  }
  if (touchPeerGraph && pg) {
    const callerWasInPeer = isPlainObject(pg.entries[callerUid]);
    finalizeGraph(pg, days);
    writes.push({ op: "set", ref: peerGraphRef, data: { ...pg, updatedAt: FieldValue.serverTimestamp() } });
    // 對方名單裡的我因此被刪掉（例：對方只當好友沒關注、我解除好友）：對方 meta/avatars 的鍵一起刪（顧問 §3.1430 P3-1）。
    if (callerWasInPeer && !pg.entries[callerUid]) {
      writes.push({
        op: "setMerge",
        ref: peerGraphRef.collection("meta").doc("avatars"),
        data: { [callerUid]: FieldValue.delete() },
      });
    }
  }
  return { noop: false, writes, graph: g, deferredError, notice, block: block || undefined };
}

function buildResponse(g, peerUid, nowMs) {
  const entry = peerUid && isPlainObject(g.entries[peerUid]) ? { ...g.entries[peerUid] } : null;
  return {
    ok: true,
    entry,
    pendingOut: !!(peerUid && isLivePending(g.pendingOut[peerUid], nowMs)),
    pendingIn: !!(peerUid && isLivePending(g.pendingIn[peerUid], nowMs)),
    counts: { ...g.counts },
  };
}

function isNotFoundError(err) {
  return !!err && (err.code === 5 || err.code === "not-found" || err.code === "NOT_FOUND");
}

function emitLog(logger, fields) {
  try {
    const line = `[socialAction] ${JSON.stringify(fields)}`;
    if (fields.result === "error" && fields.code && fields.code.startsWith("INTERNAL")) logger.error(line);
    else logger.info(line);
  } catch (_) {
    // log 失敗不得影響結果
  }
}

function createSocialActionHandler({
  db, FieldValue, Timestamp, HttpsError, logger, now = Date.now,
  newInboxId = () => `frq_${crypto.randomBytes(16).toString("base64url")}`,
}) {
  return async function socialActionHandler(request) {
    const startMs = Date.now();
    const firstCall = !PERF_FIRST_CALL_DONE;
    PERF_FIRST_CALL_DONE = true;
    const logFields = {
      action: null, result: "error", code: null, peer: null, readMs: null, commitMs: null,
      attempts: 0, firstCallOnInstance: firstCall, msSinceModuleLoad: startMs - MODULE_LOAD_MS, opId: null,
    };
    try {
      const parsed = parseRequest(request);
      logFields.action = parsed.action;
      logFields.peer = parsed.peerUid ? maskUid(parsed.peerUid) : null;
      logFields.opId = parsed.opId;
      const nowMs = now();
      const day = socialDayKey(nowMs);
      const prevDay = socialDayKey(nowMs - DAY_MS);
      const readPlan = buildReadPlan(db, { ...parsed, day });

      const runOnce = (skipInbox) => db.runTransaction(async (tx) => {
        logFields.attempts += 1;
        const readStart = Date.now();
        const snaps = await tx.getAll(...readPlan.map(([, ref]) => ref));
        logFields.readMs = Date.now() - readStart;
        const docs = {};
        readPlan.forEach(([key], i) => {
          docs[key] = { exists: snaps[i].exists, data: snaps[i].exists ? snaps[i].data() : null };
        });
        const plan = planSocialAction({
          db, FieldValue, Timestamp, ...parsed, docs, nowMs, day, prevDay, skipInbox, newInboxId,
        });
        plan.writes.forEach((w) => {
          if (w.op === "set") tx.set(w.ref, w.data);
          else if (w.op === "setMerge") tx.set(w.ref, w.data, { merge: true });
          else if (w.op === "create") tx.create(w.ref, w.data);
          else if (w.op === "update") tx.update(w.ref, w.data);
          else if (w.op === "delete") tx.delete(w.ref);
        });
        logFields.commitStart = Date.now();
        return plan;
      });

      let plan;
      try {
        plan = await runOnce(false);
      } catch (err) {
        // 收件匣訊息已被刪除：tx.update 在 commit 回 NOT_FOUND，整筆不生效；略過收件匣重跑一次。
        if (!(err instanceof SocialError) && isNotFoundError(err)) {
          logFields.inboxSkipped = true;
          plan = await runOnce(true);
        } else {
          throw err;
        }
      }
      logFields.commitMs = logFields.commitStart ? Date.now() - logFields.commitStart : null;
      delete logFields.commitStart;

      if (logFields.attempts >= SOCIAL_TX_ATTEMPTS_WARN) {
        logger.warn("[socialAction] transaction retried", { action: parsed.action, attempts: logFields.attempts });
      }
      if (plan.notice && SOCIAL_FOLLOW_NOTICE_WARN_COUNTS.includes(plan.notice.count)) {
        logger.warn("[socialAction] follow notice high volume", { day, count: plan.notice.count, peer: maskUid(parsed.peerUid) });
      }
      if (plan.deferredError) throw plan.deferredError;
      logFields.result = plan.noop ? "noop" : "ok";
      const res = buildResponse(plan.graph, parsed.peerUid, nowMs);
      if (plan.block) {
        res.blocked = plan.block.blocked;
        res.blockCount = plan.block.count;
      }
      return res;
    } catch (err) {
      delete logFields.commitStart;
      if (err instanceof SocialError) {
        logFields.code = err.socialCode;
        throw new HttpsError(err.httpsCode, err.message, { code: err.socialCode });
      }
      logFields.code = "INTERNAL";
      // Firestore 錯誤訊息可能含完整文件路徑（含 uid）：先遮罩再記（Opus 審 P3-2）。
      const rawError = String((err && err.message) || err).replace(/U[0-9a-f]{32}/gi, (m) => maskUid(m));
      logger.error("[socialAction] failed", { action: logFields.action, peer: logFields.peer, error: rawError });
      throw new HttpsError("internal", "操作失敗，請稍後再試", { code: "INTERNAL" });
    } finally {
      emitLog(logger, logFields);
    }
  };
}

function createSocialActionCallable({ onCall, HttpsError, db, FieldValue, Timestamp, logger }) {
  return onCall(
    { region: "asia-east1", memory: "256MiB", timeoutSeconds: 30, maxInstances: 10 },
    createSocialActionHandler({ db, FieldValue, Timestamp, HttpsError, logger }),
  );
}

function _resetPerfStateForTest() {
  PERF_FIRST_CALL_DONE = false;
}

module.exports = {
  SOCIAL_MAX_ENTRIES,
  SOCIAL_MAX_PENDING_IN,
  SOCIAL_BLOCK_LIST_MAX,
  SOCIAL_RATE_MINUTE_OPS,
  SOCIAL_RATE_DAY_REQUESTS,
  SOCIAL_REQUEST_TTL_MS,
  SOCIAL_FOLLOW_NOTICE_MAX_FOLLOWERS,
  PEER_UID_RE,
  socialDayKey,
  planSocialAction,
  createSocialActionHandler,
  createSocialActionCallable,
  _resetPerfStateForTest,
};
