"use strict";

/**
 * 帳號刪除執行器「活動與留言」參照處理器（W7-5b）。
 *
 * 依設計裁定 §3.1792（Q1(a) 已結束委託人換匿名、未結束移除；Q3(a) 官方分身留言一樣換成固定顯示名（DELETED_USER_DISPLAY_NAME）、
 * 徽章拿掉；Q4(a) recentLikers；Q5(a) 內文不改；Q13(a)／Q1(a) 已結束判定用同一個函式）
 * 與 §3.1788 第 1、4 點（重查為準、冪等、每輪讀上限）實作。
 *
 * 本檔不 require firebase；db、FieldValue、FieldPath、now、hashFn、table 全由 deps 注入。
 * 本檔不寫 log。
 */

const {
  deriveAnonymousId,
  deriveEventScopedAnonymousId,
} = require("./account-deletion-plan");
const {
  DELETED_USER_DISPLAY_NAME,
  IN_PROGRESS_MANUAL_MS,
  EVENT_TIMING,
  classifyEventTiming,
} = require("./account-deletion-deidentify");

const REF_PAGE_SIZE = 100;
const REF_PAGE_RESERVE_MS = 15 * 1000;
const P = DELETED_USER_DISPLAY_NAME;
const PM_GROUP_FREED_COLORS_MAX = 38;

// W9（§3.1829、§3.1832 第 2 題）：legacy-messages.from 移出，改自動匿名（transformLegacyMessageFrom）
const UNVERIFIED_WRITER_LOCATIONS = Object.freeze([
  "main.trades",
]);

// 刪欄位哨兵；本卡 transform 目前不需要用到，保留介面供未來擴充。
const DELETE_SENTINEL = Object.freeze({ __refDeleteSentinel: true });

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function extractOwnGraphPeers(data, uid) {
  if (!data || typeof data !== "object") return [];
  const keys = new Set();
  for (const field of ["entries", "fNoteDay"]) {
    const obj = data[field];
    if (isPlainObject(obj)) {
      for (const key of Object.keys(obj)) {
        keys.add(key);
      }
    }
  }
  const valid = /^[A-Za-z0-9_-]{1,128}$/;
  return Array.from(keys)
    .filter((key) => key !== uid && valid.test(key))
    .sort();
}

function idPrefixUpperBound(prefix) {
  if (typeof prefix !== "string" || prefix.length === 0) return prefix;
  const lastCode = prefix.charCodeAt(prefix.length - 1);
  return prefix.slice(0, -1) + String.fromCharCode(lastCode + 1);
}

function isOthersPeerThreadPath(path, uid) {
  const segments = typeof path === "string" ? path.split("/") : [];
  return (
    segments.length === 4 &&
    segments[0] === "users" &&
    segments[2] === "pmThreads" &&
    segments[1] !== uid
  );
}

function isMessageFromPath(path, uid) {
  const segments = typeof path === "string" ? path.split("/") : [];
  if (
    segments.length === 6 &&
    segments[0] === "users" &&
    segments[2] === "pmThreads" &&
    segments[4] === "messages" &&
    segments[1] !== uid
  ) {
    return true;
  }
  return (
    segments.length === 4 &&
    segments[0] === "pmGroups" &&
    segments[2] === "messages"
  );
}

function isOthersInboxPath(path, uid) {
  const segments = typeof path === "string" ? path.split("/") : [];
  return (
    segments.length === 4 &&
    segments[0] === "users" &&
    segments[2] === "inbox" &&
    segments[1] !== uid
  );
}

function isPmGroupMemberPath(path, uid) {
  const segments = typeof path === "string" ? path.split("/") : [];
  return (
    segments.length === 4 &&
    segments[0] === "pmGroups" &&
    segments[2] === "members" &&
    segments[3] !== uid
  );
}

function isTeamFeedPostPath(path) {
  const segments = typeof path === "string" ? path.split("/") : [];
  return (
    segments.length === 4 &&
    segments[0] === "teams" &&
    segments[2] === "feed"
  );
}

function isTeamSubgroupPath(path) {
  const segments = typeof path === "string" ? path.split("/") : [];
  return (
    segments.length === 4 &&
    segments[0] === "teams" &&
    segments[2] === "subgroups"
  );
}

function isTeamCoursePlanPath(path) {
  const segments = typeof path === "string" ? path.split("/") : [];
  return (
    segments.length === 4 &&
    segments[0] === "teams" &&
    segments[2] === "coursePlans"
  );
}

function isTeamSessionEventLinkPath(path) {
  const segments = typeof path === "string" ? path.split("/") : [];
  return (
    segments.length === 6 &&
    segments[0] === "teams" &&
    segments[2] === "coursePlans" &&
    segments[4] === "sessionEventLinks"
  );
}

function isTeamEnrollmentPath(path) {
  const segments = typeof path === "string" ? path.split("/") : [];
  return (
    segments.length === 6 &&
    segments[0] === "teams" &&
    segments[2] === "coursePlans" &&
    segments[4] === "enrollments"
  );
}

function isTeamSubgroupInvitePath(path) {
  const segments = typeof path === "string" ? path.split("/") : [];
  return (
    segments.length === 4 &&
    segments[0] === "teams" &&
    segments[2] === "subgroupInvites"
  );
}

function isTournamentApplicationPath(path) {
  const segments = typeof path === "string" ? path.split("/") : [];
  return (
    segments.length === 4 &&
    segments[0] === "tournaments" &&
    segments[2] === "applications"
  );
}

function isTournamentEntryPath(path) {
  const segments = typeof path === "string" ? path.split("/") : [];
  return (
    segments.length === 4 &&
    segments[0] === "tournaments" &&
    segments[2] === "entries"
  );
}

function isTournamentMatchPath(path) {
  const segments = typeof path === "string" ? path.split("/") : [];
  return (
    segments.length === 4 &&
    segments[0] === "tournaments" &&
    segments[2] === "matches"
  );
}

// W9：權限授予稽核的別人那份（本人那份在 delete_uid_keyed 步驟整份刪）；collectionGroup entries 與賽事 entries 同名
function isOthersGrantAuditEntryPath(path, uid) {
  const segments = typeof path === "string" ? path.split("/") : [];
  return (
    segments.length === 4 &&
    segments[0] === "userPermissionGrantAudit" &&
    segments[2] === "entries" &&
    segments[1] !== uid
  );
}

function makeError(code) {
  const error = new Error("ref handler error");
  error.code = code;
  return error;
}

function sanitizeError(error, uid) {
  let code = "internal";
  if (
    error &&
    (typeof error.code === "string" || typeof error.code === "number")
  ) {
    code = error.code;
  }
  if (typeof code === "string" && uid && code.includes(uid)) {
    code = "internal";
  }
  const sanitized = new Error("ref handler failed");
  sanitized.code = code;
  return sanitized;
}

/**
 * record 範圍匿名值的序號：路徑雜湊取 48 位元，雜湊輸入混入該案種子（顧問 §3.1796 第 2 題）。
 * 取代原本只對路徑做雜湊（fc-anon-idx-v1）的寫法：序號本身也不可由路徑單獨推得。
 */
function recordAnonIndex(seed, targetPath, hashFn) {
  const text = `fc-anon-idx-v2|${seed.length}:${seed}|${targetPath}`;
  return parseInt(String(hashFn(text)).slice(0, 12), 16);
}

function isValidUid(uid) {
  return (
    typeof uid === "string" &&
    uid.length >= 1 &&
    uid.length <= 128 &&
    !uid.includes("/") &&
    uid.trim() === uid
  );
}

// ============================================================
// transform 純函式（全部匯出，供測試）
// env = { uid, P, anonRecord(), anonEvent(), nowMs, DELETE }
// 回傳：{ patch: {...} } | { skip: true } | { wait: true } | { manual: "<code>" }
// 不得修改傳入的 data。
// ============================================================

function managementCourseLinkPair(targetRef, data, db) {
  if (!targetRef || targetRef.id !== "courseLink") return null;
  const d = data || {};
  const parts = [d.teamId, d.planId, d.sessionId];
  for (const part of parts) {
    if (
      typeof part !== "string" ||
      part.length < 1 ||
      part.length > 128 ||
      part.includes("/") ||
      part.trim() !== part
    ) {
      return null;
    }
  }
  return db
    .collection("teams")
    .doc(d.teamId)
    .collection("coursePlans")
    .doc(d.planId)
    .collection("sessionEventLinks")
    .doc(d.sessionId);
}

function transformManagement(data, env, targetPath) {
  const d = data || {};
  const matchCreated = d.createdByUid === env.uid;
  const matchRebuilt = d.rebuiltByUid === env.uid;
  if (!matchCreated && !matchRebuilt) return { skip: true };
  const anon = env.anonRecord();
  const patch = {};
  if (matchCreated) patch.createdByUid = anon;
  const targetLeaf = String(targetPath || "")
    .split("/")
    .filter((segment) => segment.length > 0)
    .pop();
  const leaveRebuilt =
    matchRebuilt &&
    targetLeaf === "courseLink" &&
    !(env.pairData && typeof env.pairData === "object");
  if (matchRebuilt && !leaveRebuilt) patch.rebuiltByUid = anon;
  if (leaveRebuilt && Object.keys(patch).length === 0) return { leave: true };
  const result = { patch };
  if (
    matchRebuilt &&
    !leaveRebuilt &&
    env.pairData &&
    typeof env.pairData === "object" &&
    env.pairData.rebuiltByUid === env.uid
  ) {
    result.pairPatch = { rebuiltByUid: anon };
  }
  return result;
}

function transformCourseOwner(data, env) {
  const d = data || {};
  let anon = null;
  let anonReady = false;
  const getAnon = () => {
    if (!anonReady) {
      anon = env.anonRecord();
      anonReady = true;
    }
    return anon;
  };
  const patch = {};
  let changed = false;
  if (Array.isArray(d.courseOwnerUids)) {
    let replaced = false;
    const arr = d.courseOwnerUids.map((x) => {
      if (x === env.uid) {
        replaced = true;
        return getAnon();
      }
      return x;
    });
    if (replaced) {
      patch.courseOwnerUids = arr;
      changed = true;
    }
  }
  if (d.coursePriorityDisplacedBy === env.uid) {
    patch.coursePriorityDisplacedBy = getAnon();
    changed = true;
  }
  return changed ? { patch } : { skip: true };
}

function transformTeamReservation(data, env) {
  const d = data || {};
  if (d.updatedByUid !== env.uid) return { skip: true };
  const patch = { updatedByUid: env.anonRecord() };
  if (hasOwn(d, "updatedByName")) {
    patch.updatedByName = env.P;
  }
  return { patch };
}

function transformReservationSummaries(data, env) {
  const d = data || {};
  if (!Array.isArray(d.teamReservationSummaries)) return { skip: true };
  let anon = null;
  let anonReady = false;
  const getAnon = () => {
    if (!anonReady) {
      anon = env.anonRecord();
      anonReady = true;
    }
    return anon;
  };
  let changed = false;
  const arr = d.teamReservationSummaries.map((item) => {
    if (item && typeof item === "object" && item.updatedByUid === env.uid) {
      changed = true;
      const next = { ...item, updatedByUid: getAnon() };
      if (hasOwn(item, "updatedByName")) {
        next.updatedByName = env.P;
      }
      return next;
    }
    return item;
  });
  return changed
    ? { patch: { teamReservationSummaries: arr } }
    : { skip: true };
}

// 留言與回覆（§3.2228、§3.2231）：依案件的 commentMode，clear 時內文與作者同一次寫入
// （作者換掉後就查不到了，分兩次寫中斷會漏清）；缺少或值不對一律轉人工，不猜。
// 只換內文，不標 deleted（別人的回覆照常顯示）；已刪除、被隱藏的也一樣清。
function makeCommentAuthorTransform(clearedBody) {
  return function transformAuthor(data, env) {
    const d = data || {};
    if (d.authorUid !== env.uid) return { skip: true };
    if (env.commentMode !== "clear" && env.commentMode !== "keep") {
      return { manual: "comment_mode_invalid" };
    }
    const patch = {
      authorUid: env.anonRecord(),
      authorName: env.P,
      authorPhoto: "",
    };
    if (hasOwn(d, "identitySnapshot")) {
      patch.identitySnapshot = {
        identityId: "main",
        displayName: env.P,
        avatarUrl: "",
      };
    }
    if (env.commentMode === "clear") patch.body = clearedBody;
    return { patch };
  };
}

const transformCommentAuthor = makeCommentAuthorTransform("留言已刪除");
const transformReplyAuthor = makeCommentAuthorTransform("回覆已刪除");

function transformDeletedBy(data, env) {
  const d = data || {};
  if (d.deletedByUid !== env.uid) return { skip: true };
  return { patch: { deletedByUid: env.anonRecord() } };
}

function transformEventDelegates(data, env) {
  const d = data || {};
  const t = classifyEventTiming(d, env.nowMs);

  if (t.phase === EVENT_TIMING.UNPARSABLE) {
    return { manual: "event_date_unparsable" };
  }

  if (
    t.phase === EVENT_TIMING.IN_PROGRESS ||
    t.phase === EVENT_TIMING.POST_END_GRACE
  ) {
    if (
      t.end !== null &&
      t.end !== undefined &&
      env.nowMs >= t.end + IN_PROGRESS_MANUAL_MS
    ) {
      return { manual: "event_in_progress_overdue" };
    }
    return { wait: true };
  }

  const patch = {};
  let changed = false;

  if (t.phase === EVENT_TIMING.ENDED) {
    let anonE = null;
    const getAnon = () => {
      if (anonE === null) anonE = env.anonEvent();
      return anonE;
    };
    if (Array.isArray(d.delegateUids)) {
      let replaced = false;
      const arr = d.delegateUids.map((x) => {
        if (x === env.uid) {
          replaced = true;
          return getAnon();
        }
        return x;
      });
      if (replaced) {
        patch.delegateUids = arr;
        changed = true;
      }
    }
    if (Array.isArray(d.delegates)) {
      let replaced = false;
      const arr = d.delegates.map((item) => {
        if (item && typeof item === "object" && item.uid === env.uid) {
          replaced = true;
          const next = { ...item, uid: getAnon() };
          if (hasOwn(item, "name")) {
            next.name = env.P;
          }
          return next;
        }
        return item;
      });
      if (replaced) {
        patch.delegates = arr;
        changed = true;
      }
    }
  } else if (t.phase === EVENT_TIMING.BEFORE_START) {
    if (Array.isArray(d.delegateUids)) {
      const arr = d.delegateUids.filter((x) => x !== env.uid);
      if (arr.length !== d.delegateUids.length) {
        patch.delegateUids = arr;
        changed = true;
      }
    }
    if (Array.isArray(d.delegates)) {
      const arr = d.delegates.filter(
        (item) => !(item && typeof item === "object" && item.uid === env.uid)
      );
      if (arr.length !== d.delegates.length) {
        patch.delegates = arr;
        changed = true;
      }
    }
  }

  return changed ? { patch } : { skip: true };
}

function transformEventBlocked(data, env) {
  const d = data || {};
  if (!Array.isArray(d.blockedUids)) return { skip: true };
  const arr = d.blockedUids.filter((x) => x !== env.uid);
  if (arr.length === d.blockedUids.length) return { skip: true };
  return { patch: { blockedUids: arr } };
}

function transformBlockEdgeBlocked(data, env) {
  const d = data || {};
  if (d.blockedUid !== env.uid) return { skip: true };

  let pairPatch = null;
  const pairData = env.pairData;
  if (
    isPlainObject(pairData) &&
    isPlainObject(pairData.list) &&
    hasOwn(pairData.list, env.uid)
  ) {
    const nextList = {};
    for (const key of Object.keys(pairData.list)) {
      if (key !== env.uid) nextList[key] = pairData.list[key];
    }
    const count =
      typeof pairData.count === "number" && Number.isFinite(pairData.count)
        ? Math.max(0, pairData.count - 1)
        : Object.keys(nextList).length;
    pairPatch = { list: nextList, count };
  }

  return { deleteSelf: true, pairPatch };
}

function transformReportReporter(data, env) {
  const d = data || {};
  if (d.reporterUid !== env.uid) return { skip: true };
  return { patch: { reporterUid: env.anonRecord() } };
}

function transformRecentLikers(data, env) {
  const d = data || {};
  if (!Array.isArray(d.recentLikers)) return { skip: true };
  const arr = d.recentLikers.filter(
    (item) => !(item && typeof item === "object" && item.uid === env.uid)
  );
  if (arr.length === d.recentLikers.length) return { skip: true };
  // 不動 likeCount：扣讚數由 main.likes 的交易負責。
  return { patch: { recentLikers: arr } };
}

function transformPmThreadPeer(data, env) {
  const d = data || {};
  const patch = {};
  if (d.peerName !== env.P) patch.peerName = env.P;
  if (d.peerAvatar !== "") patch.peerAvatar = "";
  if (d.peerDeleted !== true) patch.peerDeleted = true;
  return Object.keys(patch).length > 0 ? { patch } : { skip: true };
}

function transformMessageFrom(data, env, path) {
  const d = data || {};
  if (d.fromUid !== env.uid) return { skip: true };
  const segments = typeof path === "string" ? path.split("/") : [];
  const isPrivate =
    segments.length === 6 &&
    segments[0] === "users" &&
    segments[2] === "pmThreads" &&
    segments[4] === "messages";
  const isGroup =
    segments.length === 4 &&
    segments[0] === "pmGroups" &&
    segments[2] === "messages";
  if (!isPrivate && !isGroup) return { skip: true };

  const patch = {};
  if (isPrivate) {
    if (hasOwn(d, "senderName") && d.senderName !== env.P) {
      patch.senderName = env.P;
    }
    if (hasOwn(d, "senderAvatar") && d.senderAvatar !== "") {
      patch.senderAvatar = "";
    }
  } else {
    patch.fromUid = env.anonRecord();
    // 群組訊息只有寄件人能撤回，recalledByUid＝本人時換成同一個匿名值，否則 fromUid 匿名後仍留本人 uid（盤點表 from-cg 列）
    if (d.recalledByUid === env.uid) patch.recalledByUid = patch.fromUid;
    if (hasOwn(d, "senderName") && d.senderName !== env.P) {
      patch.senderName = env.P;
    }
    if (hasOwn(d, "senderAvatar") && d.senderAvatar !== "") {
      patch.senderAvatar = "";
    }
  }
  return Object.keys(patch).length > 0 ? { patch } : { skip: true };
}

function transformMessageTo(data, env) {
  const d = data || {};
  if (d.toUid !== env.uid) return { skip: true };
  const patch = {};
  if (hasOwn(d, "recipientName") && d.recipientName !== env.P) {
    patch.recipientName = env.P;
  }
  if (hasOwn(d, "recipientAvatar") && d.recipientAvatar !== "") {
    patch.recipientAvatar = "";
  }
  return Object.keys(patch).length > 0 ? { patch } : { skip: true };
}

function transformRateLimitPeer(data, env) {
  const d = data || {};
  const perPeer = d.perPeer;
  if (!isPlainObject(perPeer) || !hasOwn(perPeer, env.uid)) {
    return { skip: true };
  }
  const next = {};
  for (const key of Object.keys(perPeer)) {
    if (key !== env.uid) next[key] = perPeer[key];
  }
  return { patch: { perPeer: next } };
}

function transformInboxFrom(data, env) {
  const d = data || {};
  if (d.fromUid !== env.uid) return { skip: true };

  let anon = null;
  const getAnon = () => {
    if (anon === null) anon = env.anonRecord();
    return anon;
  };

  const patch = { fromUid: getAnon() };
  if (hasOwn(d, "senderName") && d.senderName !== env.P) {
    patch.senderName = env.P;
  }

  if (isPlainObject(d.meta)) {
    const meta = d.meta;
    let metaChanged = false;
    const nextMeta = { ...meta };
    if (meta.fromUid === env.uid) {
      nextMeta.fromUid = getAnon();
      metaChanged = true;
    }
    if (
      typeof meta.requestId === "string" &&
      meta.requestId.split("__").includes(env.uid)
    ) {
      nextMeta.requestId = getAnon();
      metaChanged = true;
    }
    if (metaChanged) {
      patch.meta = nextMeta;
    }
  }

  return { patch };
}

function transformInboxApplicant(data, env) {
  const d = data || {};
  if (!isPlainObject(d.meta) || d.meta.applicantUid !== env.uid) {
    return { skip: true };
  }
  const nextMeta = { ...d.meta, applicantUid: env.anonRecord() };
  if (hasOwn(d.meta, "applicantName")) {
    nextMeta.applicantName = env.P;
  }
  const patch = { meta: nextMeta };
  if (d.actionStatus === "pending") {
    patch.actionStatus = "expired";
  }
  return { patch };
}

function transformFollowNotice(data, env) {
  const d = data || {};
  const meta = d.meta;
  if (!isPlainObject(meta) || !Array.isArray(meta.followers)) {
    return { skip: true };
  }
  const followers = meta.followers;
  const filtered = followers.filter(
    (item) => !(item && typeof item === "object" && item.uid === env.uid)
  );
  if (filtered.length === followers.length) return { skip: true };
  const removed = followers.length - filtered.length;
  const base =
    typeof meta.count === "number" ? meta.count : followers.length;
  const count = Math.max(0, base - removed);
  return {
    patch: {
      meta: { ...meta, followers: filtered, count },
    },
  };
}

function transformPmGroupMember(data, env) {
  const d = data || {};
  if (!Array.isArray(d.memberUids) || !d.memberUids.includes(env.uid)) {
    return { skip: true };
  }
  if (d.ownerUid === env.uid) {
    return { manual: "pm_group_owner_pending" };
  }
  const filtered = d.memberUids.filter((x) => x !== env.uid);
  if (filtered.length === 0) {
    return { manual: "pm_group_last_member" };
  }

  const patch = {
    memberUids: filtered,
    memberCount: filtered.length,
  };

  if (isPlainObject(d.memberColors) && hasOwn(d.memberColors, env.uid)) {
    const nextColors = {};
    for (const key of Object.keys(d.memberColors)) {
      if (key !== env.uid) nextColors[key] = d.memberColors[key];
    }
    patch.memberColors = nextColors;

    const color = d.memberColors[env.uid];
    if (Number.isInteger(color)) {
      let freed = Array.isArray(d.freedColors) ? d.freedColors.slice() : [];
      freed.push(color);
      if (freed.length > PM_GROUP_FREED_COLORS_MAX) {
        freed = freed.slice(-PM_GROUP_FREED_COLORS_MAX);
      }
      patch.freedColors = freed;
    }
  }

  return { patch };
}

function transformPmGroupLastFrom(data, env) {
  const d = data || {};
  if (d.lastMessageFromUid !== env.uid) return { skip: true };
  const patch = { lastMessageFromUid: env.anonRecord() };
  if (
    hasOwn(d, "lastMessageFromName") &&
    d.lastMessageFromName !== env.P
  ) {
    patch.lastMessageFromName = env.P;
  }
  return { patch };
}

function transformMemberAddedBy(data, env) {
  const d = data || {};
  if (d.addedByUid !== env.uid) return { skip: true };
  return { patch: { addedByUid: env.anonRecord() } };
}

function transformLegacyReadHidden(data, env) {
  const d = data || {};
  const patch = {};
  let changed = false;

  if (Array.isArray(d.readBy)) {
    const next = d.readBy.filter((x) => x !== env.uid);
    if (next.length !== d.readBy.length) {
      patch.readBy = next;
      changed = true;
    }
  }

  if (Array.isArray(d.hiddenBy)) {
    const next = d.hiddenBy.filter((x) => x !== env.uid);
    if (next.length !== d.hiddenBy.length) {
      patch.hiddenBy = next;
      changed = true;
    }
  }

  return changed ? { patch } : { skip: true };
}

function transformAdminProcessing(data, env) {
  const d = data || {};
  if (d.processingBy !== env.uid) return { skip: true };
  return { patch: { processingBy: env.anonRecord() } };
}

function transformTeamCreatorOwner(data, env) {
  const d = data || {};
  const matchCreator = d.creatorUid === env.uid;
  const matchOwner = d.ownerUid === env.uid;
  if (!matchCreator && !matchOwner) return { skip: true };
  let anon = null;
  const getAnon = () => {
    if (anon === null) anon = env.anonRecord();
    return anon;
  };
  const patch = {};
  if (matchCreator) patch.creatorUid = getAnon();
  if (matchOwner) patch.ownerUid = getAnon();
  return { patch };
}

function transformTeamLeaderCoach(data, env) {
  const d = data || {};
  const uid = env.uid;
  const patch = {};
  const removeUid = (list) =>
    (Array.isArray(list) ? list : []).filter((value) => value !== uid);
  const removePaired = (names, uids) =>
    (Array.isArray(names) ? names : []).filter(
      (_, index) => !(Array.isArray(uids) && uids[index] === uid)
    );

  // 第 ⑥ 批審查 P2：舊格式只有 leaderUid／leader（沒有或空的 leaderUids）時，名字以 [leaderUid] 配對，
  // 否則本人的顯示名會留在 leader／leaders（取代原本與 buildStaffRemoval 完全同語意的寫法）。
  const leaderUids =
    Array.isArray(d.leaderUids) && d.leaderUids.length > 0
      ? d.leaderUids
      : typeof d.leaderUid === "string" && d.leaderUid
        ? [d.leaderUid]
        : [];
  if (leaderUids.includes(uid) || d.leaderUid === uid) {
    const nextLeaderUids = removeUid(leaderUids);
    const leaderNames = Array.isArray(d.leaders)
      ? d.leaders
      : d.leader
        ? [d.leader]
        : [];
    const nextLeaderNames = removePaired(leaderNames, leaderUids);
    patch.leaderUids = nextLeaderUids;
    patch.leaders = nextLeaderNames;
    patch.leaderNames = Array.isArray(d.leaderNames)
      ? removePaired(d.leaderNames, leaderUids)
      : nextLeaderNames;
    if (d.leaderUid === uid || !nextLeaderUids.includes(d.leaderUid)) {
      patch.leaderUid = nextLeaderUids[0] || null;
    }
    if (!d.leader || !nextLeaderNames.includes(d.leader)) {
      patch.leader = nextLeaderNames[0] || "";
    }
  }

  const coachUids = Array.isArray(d.coachUids) ? d.coachUids : [];
  if (coachUids.includes(uid)) {
    const nextCoachNames = removePaired(d.coaches, coachUids);
    patch.coachUids = removeUid(coachUids);
    patch.coaches = nextCoachNames;
    patch.coachNames = Array.isArray(d.coachNames)
      ? removePaired(d.coachNames, coachUids)
      : nextCoachNames;
  }

  return Object.keys(patch).length > 0 ? { patch } : { skip: true };
}

function transformTeamFeedPost(data, env) {
  const d = data || {};
  if (d.uid !== env.uid) return { skip: true };
  const allowed = new Set([
    "uid",
    "name",
    "authorName",
    "author",
    "text",
    "body",
    "content",
    "time",
    "createdAt",
    "updatedAt",
    "id",
    "reactions",
    "comments",
    "teamId",
    "image",
    "images",
    "pinned",
  ]);
  for (const key of Object.keys(d)) {
    if (!allowed.has(key)) {
      return { manual: "feed_post_unknown_fields" };
    }
  }
  const patch = { uid: env.anonRecord() };
  if (hasOwn(d, "name")) patch.name = env.P;
  if (hasOwn(d, "authorName")) patch.authorName = env.P;
  if (hasOwn(d, "author")) patch.author = env.P;
  return { patch };
}

function transformSubgroupMember(data, env) {
  const d = data || {};
  if (!Array.isArray(d.memberUids) || !d.memberUids.includes(env.uid)) {
    return { skip: true };
  }
  return {
    patch: {
      memberUids: d.memberUids.filter((x) => x !== env.uid),
    },
  };
}

function transformCreatedBy(data, env) {
  const d = data || {};
  if (d.createdByUid !== env.uid) return { skip: true };
  return { patch: { createdByUid: env.anonRecord() } };
}

function transformCoursePlanAgents(data, env) {
  const d = data || {};
  const patch = {};
  let changed = false;

  if (d.rosterAgentUid === env.uid) {
    patch.rosterAgentUid = env.DELETE;
    changed = true;
  }
  if (d.responsibleAgentUid === env.uid) {
    patch.responsibleAgentUid = env.DELETE;
    changed = true;
  }
  if (Array.isArray(d.rosterAgentUids)) {
    const next = d.rosterAgentUids.filter((x) => x !== env.uid);
    if (next.length !== d.rosterAgentUids.length) {
      patch.rosterAgentUids = next;
      changed = true;
    }
  }
  if (Array.isArray(d.responsibleAgentUids)) {
    const next = d.responsibleAgentUids.filter((x) => x !== env.uid);
    if (next.length !== d.responsibleAgentUids.length) {
      patch.responsibleAgentUids = next;
      changed = true;
    }
  }

  return changed ? { patch } : { skip: true };
}

function transformEnrollmentReviewer(data, env) {
  const d = data || {};
  const matchReviewer = d.reviewerUid === env.uid;
  const matchCreated = d.createdByUid === env.uid;
  if (!matchReviewer && !matchCreated) return { skip: true };
  let anon = null;
  const getAnon = () => {
    if (anon === null) anon = env.anonRecord();
    return anon;
  };
  const patch = {};
  if (matchReviewer) {
    patch.reviewerUid = getAnon();
    if (hasOwn(d, "reviewerName")) patch.reviewerName = env.P;
  }
  if (matchCreated) patch.createdByUid = getAnon();
  return { patch };
}

function transformSubgroupInvite(data, env) {
  const d = data || {};
  const matchCreated = d.createdByUid === env.uid;
  const matchRevoked = d.revokedByUid === env.uid;
  if (!matchCreated && !matchRevoked) return { skip: true };
  let anon = null;
  const getAnon = () => {
    if (anon === null) anon = env.anonRecord();
    return anon;
  };
  const patch = {};
  if (matchCreated) patch.createdByUid = getAnon();
  if (matchRevoked) patch.revokedByUid = getAnon();
  return { patch };
}

function transformTournamentHost(data, env) {
  const d = data || {};
  if (d.creatorUid !== env.uid) return { skip: true };
  const patch = { creatorUid: env.anonRecord() };
  if (hasOwn(d, "creatorName")) patch.creatorName = env.P;
  if (hasOwn(d, "organizer")) patch.organizer = env.P;
  if (hasOwn(d, "organizerDisplay")) {
    const raw =
      typeof d.hostTeamName === "string"
        ? d.hostTeamName
        : d.hostTeamName == null
          ? ""
          : String(d.hostTeamName);
    const trimmed = raw.trim();
    patch.organizerDisplay = trimmed || env.P;
  }
  return { patch };
}

function transformTournamentDelegates(data, env) {
  const d = data || {};
  const patch = {};
  let changed = false;

  if (Array.isArray(d.delegateUids)) {
    const next = d.delegateUids.filter((x) => x !== env.uid);
    if (next.length !== d.delegateUids.length) {
      patch.delegateUids = next;
      changed = true;
    }
  }
  if (Array.isArray(d.delegates)) {
    const next = d.delegates.filter(
      (item) => !(item && typeof item === "object" && item.uid === env.uid)
    );
    if (next.length !== d.delegates.length) {
      patch.delegates = next;
      changed = true;
    }
  }

  return changed ? { patch } : { skip: true };
}

function transformTournamentReferees(data, env) {
  const d = data || {};
  const t = classifyEventTiming(d, env.nowMs, { kind: "tournament" });
  const ended = t.phase === EVENT_TIMING.ENDED;
  const patch = {};
  let changed = false;
  let anonE = null;
  const getAnonE = () => {
    if (anonE === null) anonE = env.anonEvent();
    return anonE;
  };

  if (ended) {
    if (Array.isArray(d.refereeUids)) {
      let replaced = false;
      const arr = d.refereeUids.map((x) => {
        if (x === env.uid) {
          replaced = true;
          return getAnonE();
        }
        return x;
      });
      if (replaced) {
        patch.refereeUids = arr;
        changed = true;
      }
    }
    if (Array.isArray(d.referees)) {
      let replaced = false;
      const arr = d.referees.map((item) => {
        if (item && typeof item === "object" && item.uid === env.uid) {
          replaced = true;
          const next = { ...item, uid: getAnonE() };
          if (hasOwn(item, "name")) next.name = env.P;
          return next;
        }
        return item;
      });
      if (replaced) {
        patch.referees = arr;
        changed = true;
      }
    }
    if (d.refereeHeadUid === env.uid) {
      patch.refereeHeadUid = getAnonE();
      changed = true;
    }
    if (
      isPlainObject(d.refereeHead) &&
      d.refereeHead.uid === env.uid
    ) {
      const next = { ...d.refereeHead, uid: getAnonE() };
      if (hasOwn(d.refereeHead, "name")) next.name = env.P;
      patch.refereeHead = next;
      changed = true;
    }
  } else {
    if (Array.isArray(d.refereeUids)) {
      const arr = d.refereeUids.filter((x) => x !== env.uid);
      if (arr.length !== d.refereeUids.length) {
        patch.refereeUids = arr;
        changed = true;
      }
    }
    if (Array.isArray(d.referees)) {
      const arr = d.referees.filter(
        (item) => !(item && typeof item === "object" && item.uid === env.uid)
      );
      if (arr.length !== d.referees.length) {
        patch.referees = arr;
        changed = true;
      }
    }
    if (d.refereeHeadUid === env.uid) {
      patch.refereeHeadUid = "";
      changed = true;
    }
    if (
      isPlainObject(d.refereeHead) &&
      d.refereeHead.uid === env.uid
    ) {
      patch.refereeHead = null;
      changed = true;
    }
  }

  return changed ? { patch } : { skip: true };
}

function transformTournamentApplication(data, env) {
  const d = data || {};
  const fields = [
    ["requestedByUid", "requestedByName"],
    ["reviewedByUid", "reviewedByName"],
    ["removedByUid", "removedByName"],
  ];
  const patch = {};
  let changed = false;
  let anon = null;
  const getAnon = () => {
    if (anon === null) anon = env.anonRecord();
    return anon;
  };
  for (const [uidKey, nameKey] of fields) {
    if (d[uidKey] === env.uid) {
      patch[uidKey] = getAnon();
      if (hasOwn(d, nameKey)) patch[nameKey] = env.P;
      changed = true;
    }
  }
  return changed ? { patch } : { skip: true };
}

function transformTournamentEntry(data, env) {
  const d = data || {};
  if (d.approvedByUid !== env.uid) return { skip: true };
  const patch = { approvedByUid: env.anonRecord() };
  if (hasOwn(d, "approvedByName")) patch.approvedByName = env.P;
  return { patch };
}

function transformTournamentMatch(data, env) {
  const d = data || {};
  const patch = {};
  let changed = false;
  let anon = null;
  const getAnon = () => {
    if (anon === null) anon = env.anonRecord();
    return anon;
  };

  if (d.recordedByUid === env.uid) {
    patch.recordedByUid = getAnon();
    if (hasOwn(d, "recordedByName")) patch.recordedByName = env.P;
    changed = true;
  }

  const contextData = env.contextData || {};
  const t = classifyEventTiming(contextData, env.nowMs, {
    kind: "tournament",
  });
  const ended = t.phase === EVENT_TIMING.ENDED;
  const headWasOwner = d.refereeHeadUid === env.uid;
  let anonE = null;
  const getAnonE = () => {
    if (anonE === null) anonE = env.anonEvent();
    return anonE;
  };

  if (ended) {
    if (Array.isArray(d.refereeUids)) {
      let replaced = false;
      const arr = d.refereeUids.map((x) => {
        if (x === env.uid) {
          replaced = true;
          return getAnonE();
        }
        return x;
      });
      if (replaced) {
        patch.refereeUids = arr;
        changed = true;
      }
    }
    if (Array.isArray(d.referees)) {
      let replaced = false;
      const arr = d.referees.map((item) => {
        if (item && typeof item === "object" && item.uid === env.uid) {
          replaced = true;
          const next = { ...item, uid: getAnonE() };
          if (hasOwn(item, "name")) next.name = env.P;
          return next;
        }
        return item;
      });
      if (replaced) {
        patch.referees = arr;
        changed = true;
      }
    }
    if (headWasOwner) {
      patch.refereeHeadUid = getAnonE();
      changed = true;
      if (hasOwn(d, "refereeHeadName")) {
        patch.refereeHeadName = env.P;
        changed = true;
      }
      if (hasOwn(d, "refereeName")) {
        patch.refereeName = env.P;
        changed = true;
      }
    }
  } else {
    if (Array.isArray(d.refereeUids)) {
      const arr = d.refereeUids.filter((x) => x !== env.uid);
      if (arr.length !== d.refereeUids.length) {
        patch.refereeUids = arr;
        changed = true;
      }
    }
    if (Array.isArray(d.referees)) {
      const arr = d.referees.filter(
        (item) => !(item && typeof item === "object" && item.uid === env.uid)
      );
      if (arr.length !== d.referees.length) {
        patch.referees = arr;
        changed = true;
      }
    }
    if (headWasOwner) {
      patch.refereeHeadUid = "";
      changed = true;
      if (hasOwn(d, "refereeHeadName")) {
        patch.refereeHeadName = "";
        changed = true;
      }
      if (hasOwn(d, "refereeName")) {
        patch.refereeName = "";
        changed = true;
      }
    }
  }

  return changed ? { patch } : { skip: true };
}

function transformTournamentCardCreator(data, env) {
  const d = data || {};
  if (d.createdBy !== env.uid) return { skip: true };
  return { patch: { createdBy: env.anonRecord() } };
}

function transformExpDedupe(data, env) {
  const d = data || {};
  const matchCaller = d.callerUid === env.uid;
  const matchUser = d.userId === env.uid;
  if (!matchCaller && !matchUser) return { skip: true };
  const anon = env.anonRecord();
  const patch = {};
  if (matchCaller) patch.callerUid = anon;
  if (matchUser) patch.userId = anon;
  return { patch };
}

function transformCallerUid(data, env) {
  const d = data || {};
  if (d.callerUid !== env.uid) return { skip: true };
  return { patch: { callerUid: env.anonRecord() } };
}

function transformCheckedInBy(data, env) {
  const d = data || {};
  if (d.checkedInByUid !== env.uid) return { skip: true };
  return { patch: { checkedInByUid: env.anonRecord() } };
}

// W9（§3.1836 A）：群組訊息稽核文件各自到期。稽核文件 pmGroupAudit/{gid}/messages/{mid} 與群組訊息
// pmGroups/{gid}/messages/{mid} 同 id（functions/pm-group.js auditMessageRef；只有寄件人能編輯／撤回才會產生），
// 寫入端一律 set merge 且不碰本欄，故以專用欄位 pmGroupAuditExpireAt 配合 TTL（集合群組 messages）到期。
const PM_GROUP_AUDIT_EXPIRE_FIELD = "pmGroupAuditExpireAt";
const PM_GROUP_AUDIT_EXPIRE_MS = 180 * 24 * 60 * 60 * 1000;

function pmGroupAuditMirrorRef(sourceRef, db) {
  const segments = sourceRef && typeof sourceRef.path === "string" ? sourceRef.path.split("/") : [];
  if (segments.length !== 4 || segments[0] !== "pmGroups" || segments[2] !== "messages") return null;
  return db.collection("pmGroupAudit").doc(segments[1]).collection("messages").doc(segments[3]);
}

function isPmGroupAuditMessagePath(path) {
  const segments = typeof path === "string" ? path.split("/") : [];
  return segments.length === 4 && segments[0] === "pmGroupAudit" && segments[2] === "messages";
}

// 冪等：已有到期日就不改（重跑不會往後延）
function transformPmGroupAuditExpire(data, env) {
  const d = data || {};
  if (hasOwn(d, PM_GROUP_AUDIT_EXPIRE_FIELD)) return { skip: true };
  if (!env.Timestamp) return { manual: "timestamp_missing" };
  return { patch: { [PM_GROUP_AUDIT_EXPIRE_FIELD]: env.Timestamp.fromMillis(env.nowMs + PM_GROUP_AUDIT_EXPIRE_MS) } };
}

function transformGrantAuditActor(data, env) {
  const d = data || {};
  if (d.actorUid !== env.uid) return { skip: true };
  return { patch: { actorUid: env.anonRecord() } };
}

// 頂層 messages（舊站站內信）收件人欄位：任一是本人就整份交給 main.legacy-messages.to 刪除，本列不認領（兩列不重疊）
const LEGACY_MESSAGE_RECIPIENT_FIELDS = Object.freeze(["toUid", "targetUid", "recipientUid"]);
// 頭像欄位：現行寫入端都沒有，名稱是防禦性清單（W9 設計頁第 2 節）；有才刪
const LEGACY_MESSAGE_AVATAR_FIELDS = Object.freeze(["senderAvatar", "senderPictureUrl", "fromAvatar"]);

/**
 * W9（§3.1832 第 2 題）：頂層 messages 寄件人是本人（fromUid 或 senderUid）。
 * - 收件人是本人：跳過（交給 .to 列刪）。
 * - meta.applicantUid 是本人（加入申請系統範本信，內文嵌入申請人名字）：整份刪除。
 * - 其他：內文保留；頂層與 meta 這一層「值完全等於本人 uid」的字串一律換同一個匿名值（比對值、不猜欄位名）；
 *   senderName 換固定顯示名；頭像欄位刪除。reviewerName 等無對應 uid 的名字欄位不動（已知限制）。
 */
function transformLegacyMessageFrom(data, env) {
  const d = data || {};
  if (d.fromUid !== env.uid && d.senderUid !== env.uid) return { skip: true };
  if (LEGACY_MESSAGE_RECIPIENT_FIELDS.some((field) => d[field] === env.uid)) {
    return { skip: true };
  }
  if (isPlainObject(d.meta) && d.meta.applicantUid === env.uid) {
    return { deleteSelf: true };
  }

  let anon = null;
  const getAnon = () => {
    if (anon === null) anon = env.anonRecord();
    return anon;
  };
  const patch = {};
  for (const key of Object.keys(d)) {
    if (d[key] === env.uid) patch[key] = getAnon();
  }
  if (isPlainObject(d.meta)) {
    const nextMeta = { ...d.meta };
    let metaChanged = false;
    for (const key of Object.keys(d.meta)) {
      if (d.meta[key] === env.uid) {
        nextMeta[key] = getAnon();
        metaChanged = true;
      }
    }
    if (metaChanged) patch.meta = nextMeta;
  }
  if (hasOwn(d, "senderName") && d.senderName !== env.P) {
    patch.senderName = env.P;
  }
  for (const field of LEGACY_MESSAGE_AVATAR_FIELDS) {
    if (hasOwn(d, field)) patch[field] = env.DELETE;
  }
  return Object.keys(patch).length > 0 ? { patch } : { skip: true };
}

function transformManualIfAny() {
  return { manual: "unverified_writer_rows" };
}

// W9（顧問 §3.1832 第 5 題；§3.1836 B）：監看帳號 smokeUid 是本人時清空，處理函式以這個代碼轉需人工（監看帳號需重設）
const OPS_MONITOR_SMOKE_RESET_NOTICE = "ops_monitor_smoke_reset";

// 監看狀態與設定固定三份文件（functions/index.js opsMonitorState／opsMonitorConfig；免索引）。
// 設定文件排最後：notice 只會在這一輪內產生並回報。
const OPS_MONITOR_DOC_PATHS = Object.freeze([
  "opsMonitorState/registrationCallableHealth",
  "opsMonitorState/registrationSyntheticSmoke",
  "opsMonitorConfig/registrationSyntheticSmoke",
]);

// recentErrors 拿掉 uid＝本人的樣本（樣本 id 指向已刪的 errorLogs）；頂層 smokeUid 與狀態文件 config.smokeUid 是本人就清空
function transformOpsMonitor(data, env) {
  const d = data || {};
  const patch = {};
  let notice = null;
  if (Array.isArray(d.recentErrors)) {
    const kept = d.recentErrors.filter(
      (item) => !(isPlainObject(item) && item.uid === env.uid)
    );
    if (kept.length !== d.recentErrors.length) patch.recentErrors = kept;
  }
  if (d.smokeUid === env.uid) {
    patch.smokeUid = "";
    notice = OPS_MONITOR_SMOKE_RESET_NOTICE;
  }
  if (isPlainObject(d.config) && d.config.smokeUid === env.uid) {
    patch.config = { ...d.config, smokeUid: "" };
    notice = OPS_MONITOR_SMOKE_RESET_NOTICE;
  }
  if (Object.keys(patch).length === 0) return { skip: true };
  return notice ? { patch, notice } : { patch };
}

function childrenMessagesToPeer(sourceKeyInfo, uid) {
  return {
    collectionRef: sourceKeyInfo.ref.collection("messages"),
    where: [{ field: "toUid", op: "==", value: uid }],
    idPrefix: null,
  };
}

function childrenRateLimitPeer(sourceKeyInfo) {
  return {
    collectionRef: sourceKeyInfo.ref.parent.parent.collection("pmMeta"),
    where: [],
    idPrefix: "rateLimit_",
  };
}

function childrenFollowNotice(sourceKeyInfo, uid, db) {
  return {
    collectionRef: db
      .collection("users")
      .doc(sourceKeyInfo.peerUid)
      .collection("inbox"),
    where: [],
    idPrefix: "flw_",
  };
}

function blockEdgeBlockedPair(targetRef, data, db) {
  if (!data || typeof data !== "object") return null;
  const blockerUid = data.blockerUid;
  if (
    typeof blockerUid !== "string" ||
    blockerUid.length < 1 ||
    blockerUid.length > 128 ||
    blockerUid.includes("/")
  ) {
    return null;
  }
  return db
    .collection("users")
    .doc(blockerUid)
    .collection("pmMeta")
    .doc("blocks");
}

// ============================================================
// REF_LOCATIONS：清單寫死，不得由位置表動態產生
// source: "self" 代表用 ctx.entry.query；字串代表用 table 對應位置 id 的 query
// target: "self" 代表 source 文件本身；"parent.parent" 代表 source 文件的上兩層
// ============================================================

const REF_LOCATIONS = Object.freeze({
  "main.events.management": Object.freeze({
    source: "self",
    target: "self",
    clears: true,
    // §3.1804 第 3 題：courseLink 推導不到時刻意保留 rebuiltByUid，結尾確認跳過這個查詢，改由殘留掃描同一查詢轉需人工
    verifySkipFields: Object.freeze(["rebuiltByUid"]),
    pair: managementCourseLinkPair,
    transform: transformManagement,
  }),
  "main.registrations.course-owner": Object.freeze({
    source: "self",
    target: "self",
    clears: true,
    transform: transformCourseOwner,
  }),
  "main.events.team-reservations": Object.freeze({
    source: "self",
    target: "self",
    clears: true,
    transform: transformTeamReservation,
  }),
  "main.events.team-reservation-summaries": Object.freeze({
    source: "main.events.team-reservations",
    target: "parent.parent",
    clears: false,
    transform: transformReservationSummaries,
  }),
  "main.comments.author": Object.freeze({
    source: "self",
    target: "self",
    clears: true,
    transform: transformCommentAuthor,
  }),
  "main.replies.author": Object.freeze({
    source: "self",
    target: "self",
    clears: true,
    transform: transformReplyAuthor,
  }),
  "main.comments.deleted-by": Object.freeze({
    source: "self",
    target: "self",
    clears: true,
    transform: transformDeletedBy,
  }),
  "main.replies.deleted-by": Object.freeze({
    source: "self",
    target: "self",
    clears: true,
    transform: transformDeletedBy,
  }),
  "main.events.delegates": Object.freeze({
    source: "self",
    target: "self",
    clears: true,
    transform: transformEventDelegates,
  }),
  "main.events.blocked": Object.freeze({
    source: "self",
    target: "self",
    clears: true,
    transform: transformEventBlocked,
  }),
  "main.block-edges.blocked": Object.freeze({
    source: "self",
    target: "self",
    clears: true,
    pair: blockEdgeBlockedPair,
    transform: transformBlockEdgeBlocked,
  }),
  "main.block-lists.others": Object.freeze({
    coveredBy: "main.block-edges.blocked",
  }),
  "main.reports.reporter": Object.freeze({
    source: "self",
    target: "self",
    clears: true,
    transform: transformReportReporter,
  }),
  "main.comments.recent-likers": Object.freeze({
    source: "main.likes",
    target: "parent.parent",
    clears: false,
    transform: transformRecentLikers,
  }),
  "main.pm-threads.others-peer": Object.freeze({
    source: "self",
    target: "self",
    clears: false,
    pathFilter: isOthersPeerThreadPath,
    transform: transformPmThreadPeer,
  }),
  // W9（§3.1836 A）：借用 from-cg 的查詢，必須排在 from-cg 匿名化之前（LOCATION_SEQUENCE_CONSTRAINTS）
  "main.messages.audit-expire": Object.freeze({
    source: "main.messages.from-cg",
    target: "mapped",
    mapTarget: pmGroupAuditMirrorRef,
    clears: false,
    pathFilter: isPmGroupAuditMessagePath,
    transform: transformPmGroupAuditExpire,
  }),
  "main.messages.from-cg": Object.freeze({
    source: "self",
    target: "self",
    clears: false,
    pathFilter: isMessageFromPath,
    transform: transformMessageFrom,
  }),
  "main.messages.to-peer": Object.freeze({
    source: "main.pm-threads.others-peer",
    target: "children",
    clears: false,
    pathFilter: isOthersPeerThreadPath,
    children: childrenMessagesToPeer,
    transform: transformMessageTo,
  }),
  "main.pm-meta.rate-limit-peer": Object.freeze({
    source: "main.pm-threads.others-peer",
    target: "children",
    clears: false,
    pathFilter: isOthersPeerThreadPath,
    children: childrenRateLimitPeer,
    transform: transformRateLimitPeer,
  }),
  "main.inbox.others-from": Object.freeze({
    source: "self",
    target: "self",
    clears: false,
    pathFilter: isOthersInboxPath,
    transform: transformInboxFrom,
  }),
  "main.inbox.others-applicant": Object.freeze({
    source: "self",
    target: "self",
    clears: false,
    pathFilter: isOthersInboxPath,
    transform: transformInboxApplicant,
  }),
  "main.inbox.others-follow-notice": Object.freeze({
    source: "own-graph-peers",
    target: "children",
    clears: false,
    children: childrenFollowNotice,
    transform: transformFollowNotice,
  }),
  "main.pm-groups.member": Object.freeze({
    source: "self",
    target: "self",
    clears: true,
    transform: transformPmGroupMember,
  }),
  "main.pm-groups.last-from": Object.freeze({
    source: "self",
    target: "self",
    clears: true,
    transform: transformPmGroupLastFrom,
  }),
  "main.pm-groups.member-added-by": Object.freeze({
    source: "self",
    target: "self",
    clears: false,
    pathFilter: isPmGroupMemberPath,
    transform: transformMemberAddedBy,
  }),
  "main.legacy-messages.read-hidden": Object.freeze({
    source: "self",
    target: "self",
    clears: true,
    transform: transformLegacyReadHidden,
  }),
  "main.admin-messages.processing": Object.freeze({
    source: "self",
    target: "self",
    clears: true,
    transform: transformAdminProcessing,
  }),
  "main.teams.creator-owner": Object.freeze({
    source: "self",
    target: "self",
    clears: true,
    transform: transformTeamCreatorOwner,
  }),
  "main.teams.leader-coach": Object.freeze({
    source: "self",
    target: "self",
    clears: true,
    transform: transformTeamLeaderCoach,
  }),
  "main.teams.feed-posts": Object.freeze({
    source: "self",
    target: "self",
    clears: false,
    pathFilter: isTeamFeedPostPath,
    transform: transformTeamFeedPost,
  }),
  "main.teams.subgroups.member": Object.freeze({
    source: "self",
    target: "self",
    clears: false,
    pathFilter: isTeamSubgroupPath,
    transform: transformSubgroupMember,
  }),
  "main.teams.subgroups.creator": Object.freeze({
    source: "self",
    target: "self",
    clears: false,
    pathFilter: isTeamSubgroupPath,
    transform: transformCreatedBy,
  }),
  "main.teams.session-event-links": Object.freeze({
    source: "self",
    target: "self",
    clears: false,
    pathFilter: isTeamSessionEventLinkPath,
    transform: transformManagement,
  }),
  "main.teams.enrollments.reviewer": Object.freeze({
    source: "self",
    target: "self",
    clears: false,
    pathFilter: isTeamEnrollmentPath,
    transform: transformEnrollmentReviewer,
  }),
  "main.teams.subgroup-invites": Object.freeze({
    source: "self",
    target: "self",
    clears: false,
    pathFilter: isTeamSubgroupInvitePath,
    transform: transformSubgroupInvite,
  }),
  "main.tournaments.host-ended": Object.freeze({
    source: "self",
    target: "self",
    clears: true,
    transform: transformTournamentHost,
  }),
  "main.tournaments.delegates": Object.freeze({
    source: "self",
    target: "self",
    clears: true,
    transform: transformTournamentDelegates,
  }),
  "main.tournaments.referees": Object.freeze({
    source: "self",
    target: "self",
    clears: true,
    transform: transformTournamentReferees,
  }),
  "main.tournaments.entries": Object.freeze({
    source: "self",
    target: "self",
    clears: false,
    pathFilter: isTournamentEntryPath,
    transform: transformTournamentEntry,
  }),
  "main.tournaments.matches": Object.freeze({
    source: "self",
    target: "self",
    clears: false,
    contextRef: "parent.parent",
    pathFilter: isTournamentMatchPath,
    transform: transformTournamentMatch,
  }),
  "main.tournament-cards": Object.freeze({
    source: "self",
    target: "self",
    clears: true,
    transform: transformTournamentCardCreator,
  }),
  "main.exp-dedupe": Object.freeze({
    source: "self",
    target: "self",
    clears: true,
    transform: transformExpDedupe,
  }),
  "main.edu-course-migration-runs": Object.freeze({
    source: "self",
    target: "self",
    clears: true,
    transform: transformCallerUid,
  }),
  "main.edu-attendance.agent": Object.freeze({
    source: "self",
    target: "self",
    clears: true,
    transform: transformCheckedInBy,
  }),
  "main.trades": Object.freeze({
    source: "self",
    target: "self",
    clears: false,
    transform: transformManualIfAny,
  }),
  "main.legacy-messages.from": Object.freeze({
    source: "self",
    target: "self",
    // 收件人是本人的文件刻意跳過（留給 .to 列），結尾確認不能要求查不到
    clears: false,
    // 加入申請系統信整份刪（本列唯一允許沒有 pair 的 deleteSelf）
    deleteSelfAllowed: true,
    transform: transformLegacyMessageFrom,
  }),
  "main.user-permission-grant-audit.actor": Object.freeze({
    source: "self",
    target: "self",
    clears: false,
    pathFilter: isOthersGrantAuditEntryPath,
    transform: transformGrantAuditActor,
  }),
  "main.permission-config-history.actor": Object.freeze({
    source: "self",
    target: "self",
    clears: true,
    transform: transformGrantAuditActor,
  }),
  // W9：固定文件（不走查詢）；每份一筆交易重讀，重跑冪等
  "main.ops-monitor": Object.freeze({
    source: "fixed-docs",
    docs: OPS_MONITOR_DOC_PATHS,
    transform: transformOpsMonitor,
  }),
});

function canHandleRef(entry) {
  return Boolean(
    entry &&
      entry.db === "main" &&
      Object.prototype.hasOwnProperty.call(REF_LOCATIONS, entry.id)
  );
}

// ============================================================
// 查詢與游標工具
// ============================================================

function normalizeSingleQuery(q, uid) {
  if (!q || typeof q !== "object") return null;
  const whereIn = Array.isArray(q.where) ? q.where : [];
  const where = whereIn.map((w) => ({
    field: w.field,
    op: w.op,
    value: w.value === "{uid}" ? uid : w.value,
  }));
  return {
    collection: q.collection,
    group: Boolean(q.group),
    where,
  };
}

function resolveQuerySpecs(query, uid) {
  if (!query || typeof query !== "object") {
    throw makeError("unsupported_query");
  }
  if (query.kind === "query") {
    const spec = normalizeSingleQuery(query, uid);
    if (!spec) throw makeError("unsupported_query");
    return [spec];
  }
  if (query.kind === "query_sum") {
    if (!Array.isArray(query.queries)) throw makeError("unsupported_query");
    const out = [];
    for (const item of query.queries) {
      const spec = normalizeSingleQuery(item, uid);
      if (!spec) throw makeError("unsupported_query");
      out.push(spec);
    }
    return out;
  }
  throw makeError("unsupported_query");
}

function buildSourceQuery(db, FieldPath, spec) {
  let q = spec.group
    ? db.collectionGroup(spec.collection)
    : db.collection(spec.collection);
  for (const w of spec.where) {
    q = q.where(w.field, w.op, w.value);
  }
  q = q.orderBy(FieldPath.documentId());
  return q;
}

function normalizeCursor(raw) {
  const reset = {
    v: 1,
    q: 0,
    after: null,
    waited: false,
    child: null,
  };
  if (
    !raw ||
    typeof raw !== "object" ||
    raw.v !== 1 ||
    !Number.isSafeInteger(raw.q) ||
    raw.q < 0 ||
    !(raw.after === null || typeof raw.after === "string") ||
    typeof raw.waited !== "boolean"
  ) {
    return reset;
  }

  let child = null;
  if (raw.child !== undefined && raw.child !== null) {
    if (typeof raw.child !== "string") return reset;
    child = raw.child;
  }

  return {
    v: 1,
    q: raw.q,
    after: raw.after,
    waited: raw.waited,
    child,
  };
}

function formatCursor(config, cursor) {
  if (config && config.target === "children") {
    return {
      v: 1,
      q: cursor.q,
      after: cursor.after,
      waited: cursor.waited,
      child: cursor.child === undefined ? null : cursor.child,
    };
  }
  return {
    v: 1,
    q: cursor.q,
    after: cursor.after,
    waited: cursor.waited,
  };
}

// ============================================================
// refReadsPerDoc
// ============================================================

// 每份目標文件最壞讀數：取頁 1＋交易內目標 1＋pair 1（有設）＋上層 context 1（有設）
function refReadsPerDoc(config) {
  let n = 2;
  if (typeof config.pair === "function" && config.target === "self") n += 1;
  if (config.contextRef === "parent.parent") n += 1;
  return n;
}

// ============================================================
// createRefLocationHandler
// ============================================================

function createRefLocationHandler(deps) {
  if (!deps || typeof deps !== "object") {
    throw new TypeError("createRefLocationHandler: missing deps");
  }
  for (const key of ["db", "FieldValue", "FieldPath", "now", "hashFn", "table"]) {
    if (deps[key] === undefined || deps[key] === null) {
      throw new TypeError(`createRefLocationHandler: missing ${key}`);
    }
  }
  const db = deps.db;
  const FieldValue = deps.FieldValue;
  const FieldPath = deps.FieldPath;
  const now = deps.now;
  const hashFn = deps.hashFn;
  // W9（§3.1836 A）：TTL 欄位必須是 Timestamp；wiring 一定注入，缺就讓需要它的位置轉需人工
  const Timestamp = deps.Timestamp && typeof deps.Timestamp.fromMillis === "function" ? deps.Timestamp : null;
  const table = deps.table;

  const entriesById = new Map();
  const tableEntries =
    table && Array.isArray(table.entries) ? table.entries : [];
  for (const e of tableEntries) {
    if (e && typeof e.id === "string" && !entriesById.has(e.id)) {
      entriesById.set(e.id, e);
    }
  }

  // 固定文件位置（W9 main.ops-monitor）：份數固定且少，開頭檢查一次預算後逐份交易重讀、改寫，一輪做完。
  // transform 回報 notice（監看帳號是本人、已清空）時，三份都改完才丟該代碼轉需人工（§3.1836 B：取代原「只記 warn」），
  // 執行器把 manualLocation 記成目前位置 main.ops-monitor；站長重設監看帳號後續跑，資料已改完、不再有 notice，直接過（冪等）。
  async function runFixedDocs(config, uid, ctx) {
    const limits = ctx.limits || {};
    const maxReads = typeof limits.maxReads === "number" ? limits.maxReads : 0;
    const maxWrites = typeof limits.maxWrites === "number" ? limits.maxWrites : 0;
    if (
      now() + REF_PAGE_RESERVE_MS >= ctx.deadlineMs ||
      maxReads < config.docs.length ||
      maxWrites < config.docs.length
    ) {
      return { done: false, reads: 0, writes: 0, scanCursor: null };
    }
    let reads = 0;
    let writes = 0;
    let notice = null;
    for (const docPath of config.docs) {
      const targetRef = db.doc(docPath);
      let txReads = 0;
      const out = await db.runTransaction(async (tx) => {
        txReads = 0;
        const snap = await tx.get(targetRef);
        txReads += 1;
        if (!snap || snap.exists !== true) return { patched: false };
        const t = config.transform(snap.data() || {}, { uid, P }, docPath);
        if (!t || !t.patch) return { patched: false };
        tx.update(targetRef, t.patch);
        return { patched: true, notice: t.notice || null };
      });
      reads += txReads;
      if (out.patched) {
        writes += 1;
        if (out.notice) notice = out.notice;
      }
    }
    if (notice) throw makeError(notice);
    return { done: true, reads, writes };
  }

  async function runHandle(ctx) {
    if (!ctx || typeof ctx !== "object") throw makeError("invalid_uid");
    if (!isValidUid(ctx.uid)) throw makeError("invalid_uid");
    if (typeof ctx.seed !== "string" || ctx.seed.length < 32) {
      throw makeError("seed_missing");
    }
    const config = REF_LOCATIONS[ctx.locationId];
    if (!config) throw makeError("not_ref_location");
    if (config.coveredBy) {
      return { done: true, reads: 0, writes: 0 };
    }

    const uid = ctx.uid;
    const seed = ctx.seed;
    const locationId = ctx.locationId;

    if (config.source === "fixed-docs") {
      return runFixedDocs(config, uid, ctx);
    }

    let cursor = normalizeCursor(ctx.scanCursor);
    let querySpecs = [];
    let totalQueries = 0;

    if (config.source === "own-graph-peers") {
      totalQueries = 1;
      if (cursor.q >= totalQueries) {
        cursor = {
          v: 1,
          q: 0,
          after: null,
          waited: false,
          child: null,
        };
      }
    } else {
      let sourceQuery = null;
      if (config.source === "self") {
        sourceQuery = ctx.entry ? ctx.entry.query : undefined;
      } else {
        const srcEntry = entriesById.get(config.source);
        sourceQuery = srcEntry ? srcEntry.query : undefined;
      }
      querySpecs = resolveQuerySpecs(sourceQuery, uid);
      totalQueries = querySpecs.length;
      if (cursor.q >= totalQueries) {
        cursor = {
          v: 1,
          q: 0,
          after: null,
          waited: false,
          child: null,
        };
      }
    }

    const limits = ctx.limits || {};
    const maxReads =
      typeof limits.maxReads === "number" ? limits.maxReads : 0;
    const maxWrites =
      typeof limits.maxWrites === "number" ? limits.maxWrites : 0;
    const deadlineMs = ctx.deadlineMs;

    let reads = 0;
    let writes = 0;

    function overDeadline() {
      return now() + REF_PAGE_RESERVE_MS >= deadlineMs;
    }

    if (config.target === "children") {
      let allPeers = null;
      const childFactor = refReadsPerDoc(config);

      while (true) {
        if (
          config.source !== "own-graph-peers" &&
          cursor.q >= querySpecs.length
        ) {
          if (cursor.waited === true) {
            return { done: false, reads, writes, scanCursor: null };
          }
          return { done: true, reads, writes };
        }

        if (overDeadline()) {
          return {
            done: false,
            reads,
            writes,
            scanCursor: formatCursor(config, cursor),
          };
        }
        if (maxReads - reads < 1) {
          return {
            done: false,
            reads,
            writes,
            scanCursor: formatCursor(config, cursor),
          };
        }
        if (writes >= maxWrites) {
          return {
            done: false,
            reads,
            writes,
            scanCursor: formatCursor(config, cursor),
          };
        }

        let sourceItems = [];
        let pageSize = 0;
        let sourcePageFull = false;

        if (config.source === "own-graph-peers") {
          if (allPeers === null) {
            const graphSnap = await db
              .collection("socialGraph")
              .doc(uid)
              .get();
            reads += 1;
            allPeers = extractOwnGraphPeers(
              graphSnap && graphSnap.exists ? graphSnap.data() : null,
              uid
            );
          }

          const remainingReads = maxReads - reads;
          if (remainingReads < 1) {
            return {
              done: false,
              reads,
              writes,
              scanCursor: formatCursor(config, cursor),
            };
          }
          pageSize = Math.min(REF_PAGE_SIZE, remainingReads);
          const filteredPeers =
            cursor.after === null
              ? allPeers
              : allPeers.filter((peer) => peer > cursor.after);
          const slice = filteredPeers.slice(0, pageSize);
          sourceItems = slice.map((peer) => ({
            key: peer,
            path: null,
            ref: null,
            peerUid: peer,
            sourceKeyInfo: { ref: null, path: null, peerUid: peer },
          }));
          sourcePageFull = filteredPeers.length > slice.length;
          if (sourceItems.length === 0) {
            if (cursor.waited === true) {
              return { done: false, reads, writes, scanCursor: null };
            }
            return { done: true, reads, writes };
          }
        } else {
          const spec = querySpecs[cursor.q];
          const remainingReads = maxReads - reads;
          pageSize = Math.min(REF_PAGE_SIZE, remainingReads);
          let q = buildSourceQuery(db, FieldPath, spec);
          if (cursor.after !== null) {
            q = q.startAfter(cursor.after);
          }
          q = q.limit(pageSize);
          const snap = await q.get();
          const docs = snap && Array.isArray(snap.docs) ? snap.docs : [];
          reads += Math.max(1, docs.length);
          sourceItems = docs.map((doc) => {
            const docPath = doc && doc.ref ? doc.ref.path : null;
            const key = spec.group ? docPath : doc.ref.id;
            return {
              key,
              path: docPath,
              ref: doc.ref,
              peerUid: null,
              sourceKeyInfo: {
                ref: doc.ref,
                path: docPath,
                peerUid: null,
              },
            };
          });
          sourcePageFull = pageSize > 0 && docs.length === pageSize;
        }

        for (const item of sourceItems) {
          if (config.pathFilter && config.source !== "own-graph-peers") {
            if (!config.pathFilter(item.path, uid)) {
              cursor = { ...cursor, after: item.key, child: null };
              continue;
            }
          }

          const sourceKeyInfo = item.sourceKeyInfo;
          const childSpec = config.children(
            sourceKeyInfo,
            uid,
            db,
            FieldPath
          );
          let childCursor =
            cursor.child === undefined ? null : cursor.child;
          let childDone = false;

          while (!childDone) {
            if (overDeadline()) {
              cursor = { ...cursor, child: childCursor };
              return {
                done: false,
                reads,
                writes,
                scanCursor: formatCursor(config, cursor),
              };
            }
            if (maxReads - reads < childFactor) {
              cursor = { ...cursor, child: childCursor };
              return {
                done: false,
                reads,
                writes,
                scanCursor: formatCursor(config, cursor),
              };
            }
            if (writes >= maxWrites) {
              cursor = { ...cursor, child: childCursor };
              return {
                done: false,
                reads,
                writes,
                scanCursor: formatCursor(config, cursor),
              };
            }

            const childPageSize = Math.max(
              1,
              Math.min(
                REF_PAGE_SIZE,
                Math.floor((maxReads - reads) / childFactor)
              )
            );
            let cq = childSpec.collectionRef;
            const whereList = Array.isArray(childSpec.where)
              ? childSpec.where
              : [];
            for (const w of whereList) {
              cq = cq.where(w.field, w.op, w.value);
            }
            if (
              childSpec.idPrefix !== null &&
              childSpec.idPrefix !== undefined
            ) {
              cq = cq.where(
                FieldPath.documentId(),
                ">=",
                childSpec.idPrefix
              );
              cq = cq.where(
                FieldPath.documentId(),
                "<",
                idPrefixUpperBound(childSpec.idPrefix)
              );
            }
            cq = cq.orderBy(FieldPath.documentId());
            if (childCursor !== null) {
              cq = cq.startAfter(childCursor);
            }
            cq = cq.limit(childPageSize);
            const childSnap = await cq.get();
            const childDocs =
              childSnap && Array.isArray(childSnap.docs)
                ? childSnap.docs
                : [];
            reads += Math.max(1, childDocs.length);

            for (const childDoc of childDocs) {
              const targetRef = childDoc.ref;
              const targetPath = targetRef.path;
              let txReads = 0;
              // 交易讀數只計最後一次嘗試；重試不重複累加（讀數上限後半）
              const txResult = await db.runTransaction(async (tx) => {
                txReads = 0;
                const snapInTx = await tx.get(targetRef);
                txReads += 1;
                if (!snapInTx || snapInTx.exists !== true) {
                  return { outcome: "skip-missing" };
                }
                const data = snapInTx.data() || {};
                const targetId = targetRef.id;
                let contextData;
                let contextDocId = null;
                if (config.contextRef === "parent.parent") {
                  const contextRef =
                    targetRef.parent && targetRef.parent.parent;
                  if (contextRef) {
                    const contextSnap = await tx.get(contextRef);
                    txReads += 1;
                    contextDocId = contextRef.id;
                    contextData =
                      contextSnap && contextSnap.exists === true
                        ? contextSnap.data() || {}
                        : null;
                  } else {
                    contextData = null;
                  }
                }
                const env = {
                  uid,
                  P,
                  anonRecord: () => {
                    return deriveAnonymousId({
                      seed,
                      locationId,
                      index: recordAnonIndex(seed, targetPath, hashFn),
                      hashFn,
                    });
                  },
                  anonEvent: () => {
                    let eid;
                    if (config.contextRef) {
                      const fromContext =
                        contextData &&
                        typeof contextData.id === "string" &&
                        contextData.id.trim() !== ""
                          ? contextData.id.trim()
                          : null;
                      eid = fromContext || contextDocId || targetId;
                    } else {
                      eid =
                        typeof data.id === "string" &&
                        data.id.trim() !== ""
                          ? data.id.trim()
                          : targetId;
                    }
                    return deriveEventScopedAnonymousId({
                      seed,
                      eventId: eid,
                      hashFn,
                    });
                  },
                  contextData,
                  commentMode: ctx.commentMode,
                  nowMs: now(),
                  DELETE: DELETE_SENTINEL,
                };
                const t = config.transform(data, env, targetPath);
                if (t && hasOwn(t, "deleteSelf")) {
                  return { outcome: "shape" };
                }
                if (t && t.patch) {
                  const writePatch = {};
                  for (const key of Object.keys(t.patch)) {
                    writePatch[key] =
                      t.patch[key] === DELETE_SENTINEL
                        ? FieldValue.delete()
                        : t.patch[key];
                  }
                  tx.update(targetRef, writePatch);
                  return { outcome: "patched" };
                }
                if (t && t.skip) return { outcome: "skip" };
                if (t && t.wait) return { outcome: "wait" };
                if (t && t.manual) {
                  return { outcome: "manual", code: t.manual };
                }
                return { outcome: "skip" };
              });
              reads += txReads;

              if (txResult.outcome === "patched") {
                writes += 1;
                cursor = { ...cursor, child: targetRef.id };
              } else if (txResult.outcome === "shape") {
                throw makeError("transform_shape");
              } else if (txResult.outcome === "manual") {
                throw makeError(txResult.code);
              } else if (txResult.outcome === "wait") {
                cursor = {
                  ...cursor,
                  child: targetRef.id,
                  waited: true,
                };
              } else {
                cursor = { ...cursor, child: targetRef.id };
              }

              childCursor = targetRef.id;
              if (writes >= maxWrites) {
                cursor = { ...cursor, child: childCursor };
                return {
                  done: false,
                  reads,
                  writes,
                  scanCursor: formatCursor(config, cursor),
                };
              }
            }

            if (childDocs.length < childPageSize) {
              childDone = true;
              cursor = { ...cursor, after: item.key, child: null };
            }
          }
        }

        if (config.source === "own-graph-peers") {
          if (!sourcePageFull) {
            if (cursor.waited === true) {
              return { done: false, reads, writes, scanCursor: null };
            }
            return { done: true, reads, writes };
          }
        } else if (!sourcePageFull) {
          cursor = {
            ...cursor,
            q: cursor.q + 1,
            after: null,
            child: null,
          };
        }
      }
    }

    const factor = refReadsPerDoc(config);

    while (cursor.q < totalQueries) {
      if (overDeadline()) {
        return {
          done: false,
          reads,
          writes,
          scanCursor: formatCursor(config, cursor),
        };
      }
      if (maxReads - reads < factor) {
        return {
          done: false,
          reads,
          writes,
          scanCursor: formatCursor(config, cursor),
        };
      }
      if (writes >= maxWrites) {
        return { done: false, reads, writes, scanCursor: cursor };
      }

      const spec = querySpecs[cursor.q];
      const pageSize = Math.max(1, Math.min(REF_PAGE_SIZE, Math.floor((maxReads - reads) / factor)));

      let q = buildSourceQuery(db, FieldPath, spec);
      if (cursor.after !== null) {
        q = q.startAfter(cursor.after);
      }
      q = q.limit(pageSize);
      const snap = await q.get();
      const docs = snap && Array.isArray(snap.docs) ? snap.docs : [];
      reads += Math.max(1, docs.length);

      for (let i = 0; i < docs.length; i += 1) {
        const doc = docs[i];
        const docPath = doc && doc.ref ? doc.ref.path : null;
        if (!docPath) continue;
        // 游標：collectionGroup 依完整路徑排序、startAfter 給完整路徑；單一集合給文件 id（Opus 審查修正）
        const cursorKey = spec.group ? docPath : doc.ref.id;

        let targetRef = null;
        if (config.target === "self") {
          targetRef = doc.ref;
        } else if (config.target === "parent.parent") {
          const p1 = doc.ref.parent;
          const p2 = p1 && p1.parent;
          if (p2) targetRef = p2;
        } else if (config.target === "mapped" && typeof config.mapTarget === "function") {
          targetRef = config.mapTarget(doc.ref, db);
        }

        if (
          config.pathFilter &&
          (!targetRef || !config.pathFilter(targetRef.path, uid))
        ) {
          cursor = {
            v: 1,
            q: cursor.q,
            after: cursorKey,
            waited: cursor.waited,
          };
          continue;
        }

        let txResult = { outcome: "skip-missing" };
        let txReads = 0;
        if (targetRef) {
          txResult = await db.runTransaction(async (tx) => {
            txReads = 0;
            const targetSnap = await tx.get(targetRef);
            txReads += 1;
            if (!targetSnap || targetSnap.exists !== true) {
              return { outcome: "skip-missing" };
            }
            const data = targetSnap.data() || {};
            const targetPath = targetRef.path;
            const targetId = targetRef.id;
            let pairRef = null;
            let pairExists = false;
            let pairData = null;
            if (
              typeof config.pair === "function" &&
              config.target === "self"
            ) {
              pairRef = config.pair(targetRef, data, db);
              if (pairRef) {
                const pairSnap = await tx.get(pairRef);
                txReads += 1;
                pairExists = Boolean(pairSnap && pairSnap.exists === true);
                pairData = pairExists ? pairSnap.data() || {} : null;
              }
            }
            let contextData;
            let contextDocId = null;
            if (config.contextRef === "parent.parent") {
              const contextRef =
                targetRef.parent && targetRef.parent.parent;
              if (contextRef) {
                const contextSnap = await tx.get(contextRef);
                txReads += 1;
                contextDocId = contextRef.id;
                contextData =
                  contextSnap && contextSnap.exists === true
                    ? contextSnap.data() || {}
                    : null;
              } else {
                contextData = null;
              }
            }
            const env = {
              uid,
              P,
              anonRecord: () => {
                return deriveAnonymousId({
                  seed,
                  locationId,
                  index: recordAnonIndex(seed, targetPath, hashFn),
                  hashFn,
                });
              },
              anonEvent: () => {
                let eid;
                if (config.contextRef) {
                  const fromContext =
                    contextData &&
                    typeof contextData.id === "string" &&
                    contextData.id.trim() !== ""
                      ? contextData.id.trim()
                      : null;
                  eid = fromContext || contextDocId || targetId;
                } else {
                  eid =
                    typeof data.id === "string" &&
                    data.id.trim() !== ""
                      ? data.id.trim()
                      : targetId;
                }
                return deriveEventScopedAnonymousId({
                  seed,
                  eventId: eid,
                  hashFn,
                });
              },
              contextData,
              pairData,
              commentMode: ctx.commentMode,
              nowMs: now(),
              Timestamp,
              DELETE: DELETE_SENTINEL,
            };
            const t = config.transform(data, env, targetPath);
            if (t && hasOwn(t, "deleteSelf")) {
              if (
                (typeof config.pair !== "function" && config.deleteSelfAllowed !== true) ||
                t.deleteSelf !== true
              ) {
                return { outcome: "shape" };
              }
              tx.delete(targetRef);
              let pairUpdated = false;
              if (
                t.pairPatch !== null &&
                t.pairPatch !== undefined &&
                pairExists &&
                pairRef
              ) {
                const pairWritePatch = {};
                for (const key of Object.keys(t.pairPatch)) {
                  pairWritePatch[key] =
                    t.pairPatch[key] === DELETE_SENTINEL
                      ? FieldValue.delete()
                      : t.pairPatch[key];
                }
                tx.update(pairRef, pairWritePatch);
                pairUpdated = true;
              }
              return { outcome: "deleted", pairUpdated };
            }
            if (t && t.patch) {
              const writePatch = {};
              for (const key of Object.keys(t.patch)) {
                writePatch[key] =
                  t.patch[key] === DELETE_SENTINEL
                    ? FieldValue.delete()
                    : t.patch[key];
              }
              tx.update(targetRef, writePatch);
              let pairUpdated = false;
              if (
                t.pairPatch &&
                typeof t.pairPatch === "object" &&
                pairExists &&
                pairRef
              ) {
                const pairWritePatch = {};
                for (const key of Object.keys(t.pairPatch)) {
                  pairWritePatch[key] =
                    t.pairPatch[key] === DELETE_SENTINEL
                      ? FieldValue.delete()
                      : t.pairPatch[key];
                }
                tx.update(pairRef, pairWritePatch);
                pairUpdated = true;
              }
              return { outcome: "patched", pairUpdated };
            }
            if (t && t.leave) return { outcome: "leave" };
            if (t && t.skip) return { outcome: "skip" };
            if (t && t.wait) return { outcome: "wait" };
            if (t && t.manual) {
              return { outcome: "manual", code: t.manual };
            }
            return { outcome: "skip" };
          });
        }
        reads += txReads;

        if (
          txResult.outcome === "patched" ||
          txResult.outcome === "deleted"
        ) {
          writes +=
            txResult.outcome === "deleted"
              ? 1 + (txResult.pairUpdated ? 1 : 0)
              : 1 + (txResult.pairUpdated ? 1 : 0);
          cursor = {
            v: 1,
            q: cursor.q,
            after: cursorKey,
            waited: cursor.waited,
          };
        } else if (txResult.outcome === "shape") {
          throw makeError("transform_shape");
        } else if (txResult.outcome === "manual") {
          throw makeError(txResult.code);
        } else if (txResult.outcome === "wait") {
          cursor = { v: 1, q: cursor.q, after: cursorKey, waited: true };
        } else if (txResult.outcome === "leave") {
          cursor = {
            v: 1,
            q: cursor.q,
            after: cursorKey,
            waited: cursor.waited,
          };
        } else if (txResult.outcome === "skip") {
          cursor = {
            v: 1,
            q: cursor.q,
            after: cursorKey,
            waited: cursor.waited,
          };
          if (config.clears === true && config.target === "self") {
            throw makeError("transform_noop");
          }
        } else {
          // skip-missing：目標文件不存在，視為 skip
          cursor = {
            v: 1,
            q: cursor.q,
            after: cursorKey,
            waited: cursor.waited,
          };
        }

        if (writes >= maxWrites) {
          return {
            done: false,
            reads,
            writes,
            scanCursor: formatCursor(config, cursor),
          };
        }
      }

      if (docs.length < pageSize) {
        cursor = {
          v: 1,
          q: cursor.q + 1,
          after: null,
          waited: cursor.waited,
        };
      }
    }

    if (cursor.waited === true) {
      return { done: false, reads, writes, scanCursor: null };
    }
    if (config.clears === true) {
      for (const spec of querySpecs) {
        if (
          Array.isArray(config.verifySkipFields) &&
          spec.where.some((w) => config.verifySkipFields.includes(w.field))
        ) {
          continue;
        }
        if (overDeadline()) {
          return { done: false, reads, writes, scanCursor: null };
        }
        if (maxReads - reads < 1) {
          return { done: false, reads, writes, scanCursor: null };
        }
        let q = buildSourceQuery(db, FieldPath, spec);
        q = q.limit(1);
        const snap = await q.get();
        const docs = snap && Array.isArray(snap.docs) ? snap.docs : [];
        reads += Math.max(1, docs.length);
        if (docs.length > 0) {
          return { done: false, reads, writes, scanCursor: null };
        }
      }
      return { done: true, reads, writes };
    }
    return { done: true, reads, writes };
  }

  return async function handle(ctx) {
    try {
      return await runHandle(ctx);
    } catch (error) {
      throw sanitizeError(error, ctx && ctx.uid);
    }
  };
}

module.exports = {
  REF_PAGE_SIZE,
  REF_PAGE_RESERVE_MS,
  PM_GROUP_FREED_COLORS_MAX,
  REF_LOCATIONS,
  refReadsPerDoc,
  canHandleRef,
  recordAnonIndex,
  transformManagement,
  transformCourseOwner,
  transformTeamReservation,
  transformReservationSummaries,
  transformCommentAuthor,
  transformReplyAuthor,
  transformDeletedBy,
  transformEventDelegates,
  transformEventBlocked,
  transformBlockEdgeBlocked,
  transformReportReporter,
  transformRecentLikers,
  transformPmThreadPeer,
  transformMessageFrom,
  transformMessageTo,
  transformRateLimitPeer,
  transformInboxFrom,
  transformInboxApplicant,
  transformFollowNotice,
  transformPmGroupMember,
  transformPmGroupLastFrom,
  transformMemberAddedBy,
  transformLegacyReadHidden,
  transformAdminProcessing,
  transformTeamCreatorOwner,
  transformTeamLeaderCoach,
  transformTeamFeedPost,
  transformSubgroupMember,
  transformCreatedBy,
  transformCoursePlanAgents,
  transformEnrollmentReviewer,
  transformSubgroupInvite,
  transformTournamentHost,
  transformTournamentDelegates,
  transformTournamentReferees,
  transformTournamentApplication,
  transformTournamentEntry,
  transformTournamentMatch,
  transformTournamentCardCreator,
  transformExpDedupe,
  transformCallerUid,
  transformCheckedInBy,
  transformManualIfAny,
  transformOpsMonitor,
  transformGrantAuditActor,
  transformPmGroupAuditExpire,
  pmGroupAuditMirrorRef,
  PM_GROUP_AUDIT_EXPIRE_FIELD,
  PM_GROUP_AUDIT_EXPIRE_MS,
  transformLegacyMessageFrom,
  LEGACY_MESSAGE_RECIPIENT_FIELDS,
  LEGACY_MESSAGE_AVATAR_FIELDS,
  OPS_MONITOR_DOC_PATHS,
  OPS_MONITOR_SMOKE_RESET_NOTICE,
  UNVERIFIED_WRITER_LOCATIONS,
  createRefLocationHandler,
};
