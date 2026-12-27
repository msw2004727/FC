"use strict";

/**
 * 3a 刪除帳號 W12 種子（顧問 §3.1818、§3.1822）：位置表每一列非 none 的位置都種資料，另外種一批「不能被動到」的對照資料。
 *
 * buildTargetSeed()：本人（UID）相關資料，每份文件標明所屬位置 id 與預期結果：
 *   delete   ─ 跑完文件不存在
 *   anon     ─ 跑完文件仍在，且不含本人 uid、本人名字（keep 列出的欄位是設計上保留 uid 參照，見各列 note）
 *   retain   ─ 跑完文件內容完全不變（自動到期、人工處理範圍外、委派賽事庫等不由主庫執行器處理的位置）
 *   duty     ─ 擋申請的職務；本人在冷靜期內自行處理（測試模擬），跑完不含本人 uid
 *   manual   ─ 設計上一有資料就轉需人工；測試模擬站長人工處理後續跑，跑完不含本人 uid
 * buildControlSeed()：對照帳號 CTRL 的同形資料（不含本人），跑完每份文件都必須完全不變。
 */

const crypto = require("crypto");
const { encryptRefreshToken } = require("../../functions/apple-refresh-token-crypto");
const { parseLoginKeyring } = require("../../functions/login-keyring");

// Apple 撤銷步驟用的金鑰與權杖：每次執行當場產生，不進檔案。
const APPLE_KEYRING = parseLoginKeyring(JSON.stringify({
  current: 1, keys: { 1: crypto.randomBytes(32).toString("base64url") },
}));
const APPLE_SIGNIN_SECRET = JSON.stringify({
  privateKey: crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey
    .export({ type: "pkcs8", format: "pem" }),
  keyId: crypto.randomBytes(5).toString("hex").toUpperCase(),
  teamId: crypto.randomBytes(5).toString("hex").toUpperCase(),
});
const appleDocId = (tag) => crypto.createHash("sha256").update(`w12-apple${tag}`).digest("hex");
const APPLE_TOKENS = {
  "": `w12-refresh-${crypto.randomBytes(16).toString("hex")}`,
  _c: `w12-refresh-${crypto.randomBytes(16).toString("hex")}`,
};

/** 撤銷步驟要的三個相依；Apple 一律回指定狀態碼，送出的權杖記在 revoked。 */
function makeAppleDeps({ revokeStatus = 200 } = {}) {
  const revoked = [];
  return {
    revoked,
    deps: {
      getSigninKey: () => APPLE_SIGNIN_SECRET,
      getKeyring: () => APPLE_KEYRING,
      fetchImpl: async (url, options) => {
        if (url !== "https://appleid.apple.com/auth/revoke") throw new Error("unexpected url");
        revoked.push(new URLSearchParams(options.body).get("token"));
        return { status: revokeStatus, body: [] };
      },
    },
  };
}

const UID = "Uw12target00000000000000000000001";
const NAME = "W12本人甲";
const P1 = "Uw12peer0000000000000000000000001";
const P2 = "Uw12peer0000000000000000000000002";
const P3 = "Uw12peer0000000000000000000000003";
const OWNER = "Uw12owner00000000000000000000001";
const CTRL = "Uw12control0000000000000000000001";
const C1 = "Uw12cpeer000000000000000000000001";
const C2 = "Uw12cpeer000000000000000000000002";
const C3 = "Uw12cpeer000000000000000000000003";

const PAST_DATE = "2026/11/20 10:00~12:00";
const FUTURE_DATE = "2027/01/20 10:00~12:00";

/**
 * 依 uid 與標籤產生同形種子；tag 讓對照組的文件 id 不和本人組相撞。
 * peers：[a, b, c] 三個相關的其他帳號。
 */
function buildSeed({ uid, name, peers, tag, withSingletons }) {
  const [A, B, C] = peers;
  const t = (id) => `${id}${tag}`;
  const docs = [];
  const put = (row, path, data, expect, opts = {}) => {
    docs.push({ row, path, data, expect, db: opts.db || "main", keep: opts.keep || [], note: opts.note || "" });
  };
  const evPast = t("evPast1");
  const evFuture = t("evFuture1");
  const teamLC = t("teamLC");
  const teamCourse = t("teamCourse");
  const planA = t("planA");
  const planOld = t("planOld");
  const tRef = t("tRef");
  const thread = `${uid}__${A}`;

  // ── 使用者文件（本人與相關帳號）
  put("main.users.doc", `users/${uid}`, {
    uid, displayName: name, lineUserId: uid, role: "user", teamIds: [teamLC, teamCourse], pictureUrl: "https://example.invalid/a.png",
  }, "delete");
  for (const [p, n] of [[A, `${tag}同伴一`], [B, `${tag}同伴二`], [C, `${tag}同伴三`]]) {
    docs.push({ row: null, path: `users/${p}`, data: { uid: p, displayName: n, role: "user" }, expect: "support", db: "main", keep: [] });
  }
  put("main.users.legacy", `users/${t("legacyUserDoc")}`, { uid, displayName: name, lineUserId: uid }, "delete");

  // ── 活動（主辦、委託人、黑名單）
  put("main.events.host-active", `events/${t("evHostActive")}`, {
    id: t("evHostActive"), title: "W12 主辦未結束（有委託人）", creatorUid: uid, creator: name, status: "open", date: FUTURE_DATE,
    delegateUids: [A], delegates: [{ uid: A, name: `${tag}同伴一` }], current: 0, max: 10,
  }, "anon", { note: "轉給第一位有效委託人" });
  put("main.events.host-active", `events/${t("evHostActive2")}`, {
    id: t("evHostActive2"), title: "W12 主辦未結束（無委託人）", creatorUid: uid, creator: name, status: "open", date: FUTURE_DATE,
    location: "W12 球場", current: 1, max: 10,
  }, "anon", { note: "沒有委託人改 status=cancelled，之後由 host-closed 去識別" });
  put("main.events.host-closed", `events/${t("evHostClosed")}`, {
    id: t("evHostClosed"), title: "W12 主辦已結束", creatorUid: uid, creator: name, creatorName: name, contact: "0900", status: "ended", date: PAST_DATE,
  }, "anon");
  put("main.events.owner-captain", `events/${t("evOwnerCap")}`, {
    id: t("evOwnerCap"), title: "W12 owner／captain", creatorUid: A, ownerUid: uid, captainUid: uid, status: "ended", date: PAST_DATE,
  }, "anon");
  put("main.events.delegates", `events/${t("evDelegFuture")}`, {
    id: t("evDelegFuture"), title: "W12 委託人未開始", creatorUid: A, status: "open", date: FUTURE_DATE,
    delegateUids: [uid, B], delegates: [{ uid, name }, { uid: B, name: `${tag}同伴二` }],
  }, "anon");
  put("main.events.delegates", `events/${t("evDelegPast")}`, {
    id: t("evDelegPast"), title: "W12 委託人已結束", creatorUid: A, status: "ended", date: PAST_DATE,
    delegateUids: [uid, B], delegates: [{ uid, name }, { uid: B, name: `${tag}同伴二` }],
  }, "anon");
  put("main.events.blocked", `events/${t("evBlocked")}`, {
    id: t("evBlocked"), title: "W12 活動黑名單", creatorUid: A, status: "open", date: FUTURE_DATE, blockedUids: [uid, C],
  }, "anon");
  put("main.events.blocked-log", `events/${t("evBlockedLog")}`, {
    id: t("evBlockedLog"), title: "W12 黑名單紀錄", creatorUid: A, status: "ended", date: PAST_DATE,
    blockedUidsLog: [{ uid, by: A, at: 1 }, { uid: C, by: A, at: 2 }],
  }, "anon");
  put("main.events.blocked-log-by", `events/${t("evBlockedLogBy")}`, {
    id: t("evBlockedLogBy"), title: "W12 黑名單操作者", creatorUid: A, status: "ended", date: PAST_DATE,
    blockedUidsLog: [{ uid: C, by: uid, at: 3 }],
  }, "anon");

  // 已結束活動 evPast：名單快照、報名、出席、留言、按讚、保留名額
  put("main.events.roster-snapshot-closed", `events/${evPast}`, {
    id: evPast, title: "W12 已結束活動", creatorUid: A, status: "ended", date: PAST_DATE,
    participantsWithUid: [{ uid, name }, { uid: B, name: `${tag}同伴二` }],
    waitlistWithUid: [],
    participants: [name, `${tag}同伴二`],
    waitlistNames: [],
    teamReservationSummaries: [{ teamId: teamLC, updatedByUid: uid, updatedByName: name, slots: 2 }],
  }, "anon", { note: "本文件同時是 team-reservation-summaries 的載體" });
  put("main.events.team-reservation-summaries", `events/${evPast}`, null, "anon", { note: "同 events/evPast1 文件" });
  put("main.registrations.closed", `events/${evPast}/registrations/${t("regClosed")}`, {
    eventId: evPast, userId: uid, userName: name, status: "confirmed", participantType: "self",
    identitySnapshot: { displayName: name, avatarUrl: "https://example.invalid/a.png" },
  }, "anon");
  put("main.registrations.closed", `events/${evPast}/registrations/${t("regClosedCmp")}`, {
    eventId: evPast, userId: uid, userName: name, status: "confirmed", participantType: "companion",
    companionId: t("cmp1"), companionName: `${tag}同行者`,
  }, "anon");
  put("main.registrations.closed", `registrations/${t("legacyReg1")}`, {
    eventId: t("evLegacyGone"), userId: uid, userName: name, status: "confirmed",
  }, "anon", { note: "舊頂層 registrations" });
  docs.push({ row: null, path: `events/${evPast}/registrations/${t("regPeer")}`, data: {
    eventId: evPast, userId: B, userName: `${tag}同伴二`, status: "confirmed", participantType: "self",
  }, expect: "support", db: "main", keep: [] });
  put("main.registrations.course-owner", `events/${evPast}/registrations/${t("regCourseOwner")}`, {
    eventId: evPast, userId: B, userName: `${tag}同伴二`, status: "confirmed", courseOwnerUids: [uid, A],
  }, "anon");
  put("main.events.team-reservations", `events/${evPast}/teamReservations/${teamLC}`, {
    teamId: teamLC, updatedByUid: uid, updatedByName: name, slots: 2,
  }, "anon");
  put("main.registration-locks", `events/${evPast}/registrationLocks/${uid}`, { userId: uid, at: 1 }, "delete");
  put("main.attendance-records", `events/${evPast}/attendanceRecords/${t("att1")}`, {
    eventId: evPast, uid, userName: name, type: "checkin", status: "active", note: "遲到",
  }, "anon");
  put("main.attendance-records", `events/${evPast}/attendanceRecords/${t("att1b")}`, {
    eventId: evPast, uid, userName: name, type: "checkout", status: "active",
  }, "anon");
  put("main.attendance-records", `attendanceRecords/${t("legacyAtt1")}`, {
    eventId: t("evLegacyGone"), uid, userName: name, type: "checkin", status: "active",
  }, "anon", { note: "舊頂層 attendanceRecords" });
  docs.push({ row: null, path: `events/${evPast}/attendanceRecords/${t("attPeer")}`, data: {
    eventId: evPast, uid: B, userName: `${tag}同伴二`, type: "checkin", status: "active",
  }, expect: "support", db: "main", keep: [] });
  put("main.attendance-records.removed-by", `events/${evPast}/attendanceRecords/${t("att2")}`, {
    eventId: evPast, uid: B, userName: `${tag}同伴二`, type: "checkout", status: "removed", removedByUid: uid,
  }, "anon");
  put("main.activity-records", `events/${evPast}/activityRecords/${t("act1")}`, {
    eventId: evPast, uid, status: "registered", participantType: "self",
  }, "anon");
  put("main.activity-records", `activityRecords/${t("legacyAct1")}`, {
    eventId: t("evLegacyGone"), uid, status: "registered",
  }, "anon", { note: "舊頂層 activityRecords" });
  put("main.comments.author", `events/${evPast}/comments/${t("c1")}`, {
    authorUid: uid, authorName: name, authorPhoto: "https://example.invalid/a.png", text: "W12 留言",
    identitySnapshot: { identityId: "main", displayName: name, avatarUrl: "https://example.invalid/a.png" },
  }, "anon");
  put("main.comments.deleted-by", `events/${evPast}/comments/${t("c2")}`, {
    authorUid: B, authorName: `${tag}同伴二`, text: "x", deletedByUid: uid,
  }, "anon");
  put("main.comments.recent-likers", `events/${evPast}/comments/${t("c3")}`, {
    authorUid: B, authorName: `${tag}同伴二`, text: "被按讚的留言", likeCount: 2,
    recentLikers: [{ uid, name }, { uid: A, name: `${tag}同伴一` }],
  }, "anon");
  put("main.likes", `events/${evPast}/comments/${t("c3")}/likes/${uid}`, { uid, at: 1 }, "delete");
  docs.push({ row: null, path: `events/${evPast}/comments/${t("c3")}/likes/${A}`, data: { uid: A, at: 2 }, expect: "support", db: "main", keep: [] });
  put("main.replies.author", `events/${evPast}/comments/${t("c3")}/replies/${t("r1")}`, {
    authorUid: uid, authorName: name, authorPhoto: "", text: "W12 回覆",
  }, "anon");
  put("main.replies.deleted-by", `events/${evPast}/comments/${t("c3")}/replies/${t("r2")}`, {
    authorUid: B, authorName: `${tag}同伴二`, text: "y", deletedByUid: uid,
  }, "anon");

  // 未來活動 evFuture：本人報名（取消核心）
  docs.push({ row: null, path: `events/${evFuture}`, data: {
    id: evFuture, title: "W12 未開始活動", creatorUid: A, status: "open", date: FUTURE_DATE, current: 2, max: 10,
  }, expect: "support", db: "main", keep: [] });
  put("main.registrations.active", `events/${evFuture}/registrations/${t("regActive")}`, {
    eventId: evFuture, userId: uid, userName: name, status: "confirmed", participantType: "self",
  }, "anon", { note: "取消核心改 cancelled，之後由 registrations.closed 的未開始分支去識別" });
  docs.push({ row: null, path: `events/${evFuture}/registrations/${t("regFuturePeer")}`, data: {
    eventId: evFuture, userId: B, userName: `${tag}同伴二`, status: "confirmed", participantType: "self",
  }, expect: "support", db: "main", keep: [] });
  docs.push({ row: null, path: `events/${t("evHostActive2")}/registrations/${t("regHA2")}`, data: {
    eventId: t("evHostActive2"), userId: B, userName: `${tag}同伴二`, status: "confirmed",
  }, expect: "support", db: "main", keep: [] });

  // 活動管理文件與課程連結
  put("main.events.management", `events/${evPast}/management/courseLink`, {
    teamId: teamCourse, planId: planA, sessionId: "s1", createdByUid: uid, rebuiltByUid: uid,
  }, "anon");
  put("main.events.management", `events/${evPast}/management/${t("mgmtOther")}`, { createdByUid: uid, kind: "note" }, "anon");
  put("main.teams.session-event-links", `teams/${teamCourse}/coursePlans/${planA}/sessionEventLinks/s1`, {
    eventId: evPast, createdByUid: uid, rebuiltByUid: uid,
  }, "anon");

  put("main.event-templates", `eventTemplates/${t("tpl1")}`, { ownerUid: uid, title: "W12 範本" }, "delete");

  // ── 本人子集合
  const sub = [
    ["main.users.identity-private", "identityPrivate", "main", { phone: "0900", realName: name }],
    ["main.users.profile-private", "profilePrivate", "main", { birthday: "2000-01-01" }],
    ["main.users.achievements", "achievements", "a1", { k: 1 }],
    ["main.users.auto-exp-tracking", "autoExpTracking", "d1", { n: 1 }],
    ["main.users.game", "game", "g1", { s: 1 }],
    ["main.users.game-public", "gamePublic", "g1", { s: 1 }],
    ["main.users.game-inbox", "gameInbox", "m1", { s: 1 }],
    ["main.users.inbox", "inbox", "m1", { title: "W12 信", fromUid: A }],
    ["main.users.pm-threads", "pmThreads", thread, { peerUid: A, peerName: `${tag}同伴一` }],
    ["main.users.pm-meta", "pmMeta", "blocks", { list: { [C]: { n: `${tag}同伴三` } }, count: 1 }],
    ["main.users.pm-group-threads", "pmGroupThreads", t("g1"), { groupId: t("g1") }],
  ];
  for (const [row, coll, id, data] of sub) put(row, `users/${uid}/${coll}/${id}`, data, "delete");
  // 本人所屬每個群組都有 pmGroupThreads 鏡像（member-docs 在 memberUids 已移除本人後靠這份清單找群組）
  for (const gid of [t("gOwned"), t("gSolo")]) {
    put("main.users.pm-group-threads", `users/${uid}/pmGroupThreads/${gid}`, { groupId: gid }, "delete");
  }
  put("main.user-permission-grants", `userPermissionGrants/${uid}`, { permissions: ["event.create"] }, "delete",
    { note: "步驟 ① 鎖定時就刪" });
  put("main.users.pm-thread-messages", `users/${uid}/pmThreads/${thread}/messages/${t("pm1")}`, {
    fromUid: uid, toUid: A, body: "嗨", senderName: name,
  }, "delete");

  // ── 他人私訊、信箱
  put("main.pm-threads.others-peer", `users/${A}/pmThreads/${thread}`, {
    peerUid: uid, peerName: name, peerAvatar: "https://example.invalid/a.png",
  }, "anon", { keep: ["peerUid", "__id__"], note: "設計保留 peerUid（clears:false），只換名字、清頭像、標 peerDeleted" });
  put("main.messages.from-cg", `users/${A}/pmThreads/${thread}/messages/${t("pm2")}`, {
    fromUid: uid, toUid: A, body: "本人寄出", senderName: name, senderAvatar: "https://example.invalid/a.png",
  }, "anon", { keep: ["fromUid", "__path__"], note: "私訊副本保留 fromUid，只換寄件人名字與頭像" });
  put("main.messages.to-peer", `users/${A}/pmThreads/${thread}/messages/${t("pm3")}`, {
    fromUid: A, toUid: uid, body: "寄給本人", recipientName: name, recipientAvatar: "https://example.invalid/a.png",
  }, "anon", { keep: ["toUid", "__path__"], note: "toUid 保留，只換收件人名字與頭像" });
  put("main.messages.reactions", `users/${A}/pmThreads/${thread}/messages/${t("pm4")}`, {
    fromUid: A, toUid: A, body: "表情", reactions: { [uid]: "like", [A]: "heart" },
  }, "anon", { keep: ["__path__"] });
  put("main.pm-meta.rate-limit-peer", `users/${A}/pmMeta/rateLimit_20261201`, {
    perPeer: { [uid]: 2, [C]: 1 },
  }, "anon");
  put("main.inbox.others-from", `users/${A}/inbox/${t("n1")}`, {
    fromUid: uid, senderName: name, title: "好友邀請", meta: { fromUid: uid, requestId: `${uid}__${A}` },
  }, "anon");
  put("main.inbox.others-applicant", `users/${A}/inbox/${t("n2")}`, {
    fromUid: "system", title: "入隊申請", actionStatus: "pending", meta: { applicantUid: uid, applicantName: name },
  }, "anon");
  put("main.inbox.others-follow-notice", `users/${A}/inbox/flw_20261201${tag}`, {
    title: "新的關注", body: "有新的人關注你", meta: { followers: [{ uid, name }, { uid: C, name: `${tag}同伴三` }], count: 2 },
  }, "anon");

  // ── 群組私訊
  const gOwned = t("gOwned");
  const gSolo = t("gSolo");
  const g1 = t("g1");
  put("main.pm-groups.owner", `pmGroups/${gOwned}`, {
    name: "W12 本人建立的群組", ownerUid: uid, memberUids: [uid, A, B], memberCount: 3,
  }, "anon", { note: "移交給最早加入的有效成員" });
  put("main.pm-groups.owner", `pmGroups/${gSolo}`, { name: "W12 只剩本人", ownerUid: uid, memberUids: [uid], memberCount: 1 }, "delete");
  put("main.pm-groups.owner", `pmGroups/${gSolo}/members/${uid}`, { joinedSeq: 1, role: "owner" }, "delete");
  put("main.pm-groups.owner", `pmGroups/${gSolo}/messages/${t("gsm1")}`, { fromUid: uid, body: "x", senderName: name }, "delete");
  put("main.pm-groups.member-docs", `pmGroups/${gOwned}/members/${uid}`, { joinedSeq: 1, role: "owner" }, "delete");
  docs.push({ row: null, path: `pmGroups/${gOwned}/members/${A}`, data: { joinedSeq: 2, role: "member" }, expect: "support", db: "main", keep: [] });
  docs.push({ row: null, path: `pmGroups/${gOwned}/members/${B}`, data: { joinedSeq: 3, role: "member" }, expect: "support", db: "main", keep: [] });
  put("main.pm-groups.member", `pmGroups/${g1}`, {
    name: "W12 別人的群組", ownerUid: A, memberUids: [A, uid, B], memberCount: 3,
    memberColors: { [A]: 1, [uid]: 3, [B]: 2 }, freedColors: [],
    lastMessageFromUid: uid, lastMessageFromName: name,
  }, "anon");
  put("main.pm-groups.last-from", `pmGroups/${g1}`, null, "anon", { note: "同 pmGroups/g1 文件" });
  put("main.pm-groups.member-docs", `pmGroups/${g1}/members/${uid}`, { joinedSeq: 2, role: "member" }, "delete");
  docs.push({ row: null, path: `pmGroups/${g1}/members/${A}`, data: { joinedSeq: 1, role: "owner" }, expect: "support", db: "main", keep: [] });
  put("main.pm-groups.member-added-by", `pmGroups/${g1}/members/${B}`, { joinedSeq: 3, role: "member", addedByUid: uid }, "anon");
  put("main.messages.from-cg", `pmGroups/${g1}/messages/${t("gm1")}`, {
    fromUid: uid, body: "群組訊息", senderName: name, senderAvatar: "https://example.invalid/a.png", recalledByUid: uid,
  }, "anon");
  put("main.messages.reactions", `pmGroups/${g1}/messages/${t("gm2")}`, {
    fromUid: A, body: "表情", reactions: { [uid]: "like", [B]: "ok" },
  }, "anon");
  put("main.pm-group-audit.messages", `pmGroupAudit/${g1}/messages/${t("pga1")}`, { fromUid: uid, action: "kick" }, "retain", { note: "auto_expire（180 天）" });
  // W9（§3.1836 A）：本人群組訊息 gm1 的稽核文件（同 id）補 pmGroupAuditExpireAt，內容不改
  put("main.messages.audit-expire", `pmGroupAudit/${g1}/messages/${t("gm1")}`, { fromUid: uid, body: "群組訊息原文" }, "anon",
    { keep: ["fromUid", "pmGroupAuditExpireAt"], note: "W9：只補到期日，稽核內容保留到 TTL" });

  // ── 俱樂部
  const teamChair = t("teamChair");
  const teamImplicit = t("teamImplicit");
  put("main.teams.chair", `teams/${teamChair}`, { name: "W12 本人主席", captainUid: uid, creatorUid: A, ownerUid: A }, "duty");
  put("main.teams.implicit-chair", `teams/${teamImplicit}`, { name: "W12 隱性主席", captainUid: "", creatorUid: uid, ownerUid: uid }, "duty");
  put("main.teams.creator-owner", `teams/${t("teamCreated")}`, { name: "W12 本人建立", captainUid: A, creatorUid: uid, ownerUid: uid }, "anon");
  put("main.teams.leader-coach", `teams/${teamLC}`, {
    name: "W12 俱樂部", captainUid: A, creatorUid: A, ownerUid: A,
    leaderUids: [uid, B], leaders: [name, `${tag}同伴二`], leaderNames: [name, `${tag}同伴二`], leaderUid: uid, leader: name,
    coachUids: [uid], coaches: [name], coachNames: [name],
    feed: [{ uid: B, text: "舊 feed 欄位（不含本人）" }],
  }, "anon");
  put("main.teams.feed-field", `teams/${t("teamFeedField")}`, {
    name: "W12 舊 feed 欄位含本人", captainUid: A, feed: [{ uid, name, text: "舊顯示用陣列" }],
  }, "manual", { note: "manual_if_contains：含本人即轉需人工，測試模擬站長人工移除本人元素" });
  put("main.teams.feed-posts", `teams/${teamLC}/feed/${t("post1")}`, { uid, name, text: "本人貼文", createdAt: 1 }, "anon");
  put("main.teams.feed-reactions", `teams/${teamLC}/feed/${t("post2")}`, {
    uid: B, name: `${tag}同伴二`, text: "別人的貼文", createdAt: 2,
    reactions: { like: [uid, A], heart: [B] },
    comments: [{ uid, name, text: "本人留言" }, { uid: A, name: `${tag}同伴一`, text: "別人留言" }],
  }, "anon");
  put("main.teams.feed-comments", `teams/${teamLC}/feed/${t("post2")}`, null, "anon", { note: "同 feed/post2 文件" });
  put("main.teams.subgroups.member", `teams/${teamLC}/subgroups/${t("sg1")}`, { name: "W12 小組", memberUids: [uid, B], createdByUid: uid }, "anon");
  put("main.teams.subgroups.creator", `teams/${teamLC}/subgroups/${t("sg1")}`, null, "anon", { note: "同 subgroups/sg1 文件" });
  put("main.teams.join-requests", `teams/${teamLC}/joinRequests/${t("jr1")}`, { uid, name, status: "pending" }, "delete");
  put("main.teams.subgroup-invites", `teams/${teamLC}/subgroupInvites/${t("inv1")}`, { createdByUid: uid, revokedByUid: uid, code: "x" }, "anon");
  put("main.teams.roster-snapshots", `sessions/${t("sess1")}/rosterSnapshots/${t("rs1")}`, { uids: [uid, B], names: [name, `${tag}同伴二`] }, "delete");
  docs.push({ row: null, path: `teams/${teamCourse}`, data: { name: "W12 課程俱樂部", captainUid: A, creatorUid: A, ownerUid: A }, expect: "support", db: "main", keep: [] });

  // ── 課程（三種「誰的個資」：本人是學員、本人是家長且孩子沒帳號、本人是家長而孩子有自己的帳號）
  put("main.teams.course-plans.agents", `teams/${teamCourse}/coursePlans/${planA}`, {
    name: "W12 進行中課程", groupId: "g1", startDate: "2026-09-01", endDate: "2027-06-30",
    rosterAgentUid: uid, responsibleAgentUids: [uid, A], rosterAgentUids: [uid], responsibleAgentUid: A,
    sessions: [{ id: "s1", date: "2026-11-01" }, { id: "s2", date: "2026-11-08" }, { id: "s4", date: "2027-01-10" }],
  }, "anon");
  docs.push({ row: null, path: `teams/${teamCourse}/coursePlans/${planOld}`, data: {
    name: "W12 已結束課程", groupId: "", startDate: "2026-01-01", endDate: "2026-06-30",
    sessions: [{ id: "o1", date: "2026-03-01" }],
  }, expect: "support", db: "main", keep: [] });
  put("main.teams.students", `teams/${teamCourse}/students/${t("stuChild")}`, {
    name: "W12孩子甲", parentUid: uid, selfUid: null, birthday: "2018-01-01", gender: "male", coachNotes: "怕水",
    positionTags: ["前鋒"], groupIds: ["g1"], enrollStatus: "active", enrolledAt: "2026-09-01",
  }, "anon", { note: "本人是家長、孩子沒帳號 → 整份處理＋退學" });
  put("main.teams.students", `teams/${teamCourse}/students/${t("stuSelf")}`, {
    name, parentUid: null, selfUid: uid, groupIds: [], enrollStatus: "active", enrolledAt: "2026-10-01",
  }, "anon", { note: "本人是學員 → 整份處理＋退學" });
  put("main.teams.students", `teams/${teamCourse}/students/${t("stuKid2")}`, {
    name: "W12孩子乙", parentUid: uid, selfUid: C, groupIds: ["g1"], enrollStatus: "active", enrolledAt: "2026-09-01",
  }, "anon", { note: "本人是家長、孩子有自己的帳號 → 只換家長欄位" });
  docs.push({ row: null, path: `teams/${teamCourse}/students/${t("stuOther")}`, data: {
    name: "W12別人孩子", parentUid: B, selfUid: null, groupIds: ["g1"], enrollStatus: "active", enrolledAt: "2026-09-01",
  }, expect: "support", db: "main", keep: [] });
  const enr = (id, data, row, expect, note) => put(row, `teams/${teamCourse}/coursePlans/${data.__plan || planA}/enrollments/${t(id)}`,
    (() => { const d = { ...data }; delete d.__plan; return d; })(), expect, { note });
  enr("e1", { studentId: t("stuChild"), parentUid: uid, selfUid: null, studentName: "W12孩子甲", status: "approved", reviewedAt: "2026-09-02", coachNotes: "備註" },
    "main.teams.enrollments.self", "anon", "進行中＋approved → removed");
  enr("e2", { studentId: t("stuSelf"), parentUid: null, selfUid: uid, studentName: name, status: "pending" },
    "main.teams.enrollments.self", "anon", "進行中＋pending → cancelled");
  enr("e3", { studentId: t("stuKid2"), parentUid: uid, selfUid: C, studentName: "W12孩子乙", status: "approved", reviewedAt: "2026-09-03" },
    "main.teams.enrollments.self", "anon", "孩子有帳號 → 只換家長");
  enr("e5", { __plan: planOld, studentId: t("stuChild"), parentUid: uid, selfUid: null, studentName: "W12孩子甲", status: "approved", reviewedAt: "2026-01-02" },
    "main.teams.enrollments.self", "anon", "已結束課程 → 只換身分與名字");
  enr("e4", { studentId: t("stuOther"), parentUid: B, selfUid: null, studentName: "W12別人孩子", status: "approved", reviewerUid: uid, reviewerName: name, createdByUid: uid },
    "main.teams.enrollments.reviewer", "anon", "審核者是本人");
  const att = (id, data, row, note) => put(row, `eduAttendance/${t(id)}`, {
    teamId: teamCourse, coursePlanId: planA, groupId: "", time: "10:00", ...data,
  }, "anon", { note });
  att("ea1", { sessionId: "s1", studentId: t("stuChild"), studentName: "W12孩子甲", parentUid: uid, selfUid: null, checkedInByUid: A, date: "2026-11-01", status: "active" }, "main.edu-attendance.self", "過去出席 → 只換身分");
  att("ea2", { sessionId: "s4", studentId: t("stuChild"), studentName: "W12孩子甲", parentUid: uid, selfUid: null, kind: "leave", date: "2027-01-10", status: "active" }, "main.edu-attendance.self", "未來請假 → removed");
  att("ea3", { sessionId: "s2", studentId: t("stuSelf"), studentName: name, parentUid: null, selfUid: uid, checkedInByUid: A, date: "2026-11-08", status: "active" }, "main.edu-attendance.self", "本人是學員");
  att("ea4", { sessionId: "s2", studentId: t("stuKid2"), studentName: "W12孩子乙", parentUid: uid, selfUid: C, checkedInByUid: A, date: "2026-11-08", status: "active" }, "main.edu-attendance.self", "孩子有帳號 → 只換家長");
  att("ea5", { sessionId: "s2", studentId: t("stuOther"), studentName: "W12別人孩子", parentUid: B, selfUid: null, checkedInByUid: uid, date: "2026-11-08", status: "active" }, "main.edu-attendance.agent", "代點名者是本人");

  // ── 賽事（主庫舊友誼賽）
  put("main.tournaments.host", `tournaments/${t("tHost")}`, { name: "W12 主辦中賽事", creatorUid: uid, creatorName: name, ended: false }, "duty");
  put("main.tournaments.host-ended", `tournaments/${t("tEnded")}`, {
    name: "W12 已結束賽事", creatorUid: uid, creatorName: name, organizer: name, organizerDisplay: name, hostTeamName: "W12 主辦隊", ended: true,
  }, "anon");
  put("main.tournaments.delegates", `tournaments/${t("tDeleg")}`, {
    name: "W12 委託賽事", creatorUid: A, ended: false, delegateUids: [uid, B], delegates: [{ uid, name }, { uid: B, name: `${tag}同伴二` }],
  }, "anon");
  put("main.tournaments.referees", `tournaments/${tRef}`, {
    name: "W12 裁判賽事", creatorUid: A, ended: true, refereeUids: [uid, B], referees: [{ uid, name }, { uid: B, name: `${tag}同伴二` }],
    refereeHeadUid: uid, refereeHead: { uid, name },
  }, "anon");
  put("main.tournaments.applications", `tournaments/${tRef}/applications/${t("ap1")}`, {
    requestedByUid: uid, requestedByName: name, reviewedByUid: uid, reviewedByName: name, teamId: teamLC,
  }, "anon");
  put("main.tournaments.entries", `tournaments/${tRef}/entries/${teamLC}`, {
    approvedByUid: uid, approvedByName: name, teamName: "W12 俱樂部",
    memberRoster: [{ uid, name }, { uid: B, name: `${tag}同伴二` }],
  }, "anon");
  put("main.tournaments.entries-roster", `tournaments/${tRef}/entries/${teamLC}`, null, "anon", { note: "同 entries 文件" });
  put("main.tournaments.entry-members", `tournaments/${tRef}/entries/${teamLC}/members/${uid}`, { name, number: 9 }, "delete",
    { note: "已結束賽事：本人文件移到匿名 id（原 id 文件不在）" });
  put("main.tournaments.matches", `tournaments/${tRef}/matches/${t("mt1")}`, {
    recordedByUid: uid, recordedByName: name, refereeUids: [uid], referees: [{ uid, name }], refereeHeadUid: uid, refereeHeadName: name, refereeName: name,
  }, "anon");

  // ── 舊頂層 messages、商店、管理訊息
  put("main.legacy-messages.to", `messages/${t("lm1")}`, { toUid: uid, body: "x" }, "delete");
  put("main.legacy-messages.to", `messages/${t("lm2")}`, { targetUid: uid, body: "x" }, "delete");
  put("main.legacy-messages.to", `messages/${t("lm3")}`, { recipientUid: uid, body: "x" }, "delete");
  put("main.legacy-messages.from", `messages/${t("lm4")}`, { fromUid: uid, toUid: A, body: "舊寄件" }, "anon",
    { note: "W9（§3.1829、§3.1832）改自動處理：寄件人換匿名值、內文保留" });
  put("main.legacy-messages.read-hidden", `messages/${t("lm5")}`, { fromUid: A, toUid: B, readBy: [uid, B], hiddenBy: [uid] }, "anon");
  const shopFields = ["sellerUid", "ownerUid", "creatorUid", "uid", "userId"];
  shopFields.forEach((field, i) => put("main.shop-items", `shopItems/${t("shop" + i)}`, { [field]: uid, title: "W12 商品" }, "delete"));
  put("main.trades", `trades/${t("trade1")}`, { fromUid: uid, toUid: A, item: "x" }, "manual",
    { note: "寫入者未查證（unverified_writer_rows）→ 轉需人工，測試模擬站長人工處理" });
  put("main.admin-messages.target", `adminMessages/${t("am1")}`, { targetUid: uid, body: "x" }, "delete");
  put("main.admin-messages.processing", `adminMessages/${t("am2")}`, { targetUid: B, processingBy: uid, body: "y" }, "anon");
  put("main.contact-messages", `contactMessages/${t("cm1")}`, { uid, body: "聯絡" }, "delete");
  put("main.contact-message-limits", `contactMessageLimits/${uid}`, { count: 1 }, "delete");
  put("main.tournament-cards", `tournamentCards/${t("tc1")}`, { createdBy: uid, title: "W12 卡" }, "anon");

  // ── 社交圖
  put("main.social-graph.own", `socialGraph/${uid}`, {
    entries: { [A]: { f: true, fr: true } }, pendingIn: { [C]: { t: 1 } }, counts: { following: 1, friends: 1 },
  }, "delete");
  put("main.social-graph.meta", `socialGraph/${uid}/meta/avatars`, { [A]: "https://example.invalid/b.png" }, "delete");
  put("main.social-graph.peers", `socialGraph/${A}`, {
    entries: { [uid]: { f: true, fr: true }, [B]: { f: true } }, counts: { following: 2, friends: 1 },
  }, "anon");
  put("main.social-graph.peers", `socialGraph/${C}`, { entries: {}, pendingOut: { [uid]: { t: 1 } }, counts: { following: 0, friends: 0 } }, "anon");
  put("main.social-graph.peer-avatars", `socialGraph/${A}/meta/avatars`, { [uid]: "https://example.invalid/a.png", [B]: "https://example.invalid/c.png" }, "anon");
  put("main.friend-requests.outgoing", `friendRequests/${uid}__${B}`, { from: uid, to: B }, "delete");
  put("main.friend-requests.incoming", `friendRequests/${C}__${uid}`, { from: C, to: uid }, "delete");
  put("main.profile-popularity", `profilePopularity/${uid}`, { views: 3 }, "delete");
  put("main.profile-popularity.viewers-own", `profilePopularity/${uid}/viewers/${A}`, { viewerUid: A }, "delete");
  put("main.profile-popularity.viewers-others", `profilePopularity/${A}/viewers/${uid}`, { viewerUid: uid }, "delete");
  put("main.shot-game-scores", `shotGameScores/${uid}/attempts/${t("at1")}`, { score: 3 }, "delete");
  put("main.shot-game-rankings", `shotGameRankings/${t("2026w50")}/entries/${uid}`, { score: 3, name }, "delete");
  docs.push({ row: null, path: `shotGameRankings/${t("2026w50")}`, data: { period: "2026w50" }, expect: "support", db: "main", keep: [] });
  put("main.kick-game-scores", `kickGameScores/${uid}/attempts/${t("at1")}`, { score: 4 }, "delete");
  put("main.kick-game-rankings", `kickGameRankings/${t("2026w50")}/entries/${uid}`, { score: 4, name }, "delete");
  docs.push({ row: null, path: `kickGameRankings/${t("2026w50")}`, data: { period: "2026w50" }, expect: "support", db: "main", keep: [] });

  // ── 紀錄類
  put("main.exp-logs", `expLogs/${t("x1")}`, { uid, amount: 10 }, "delete");
  put("main.team-exp-logs", `teamExpLogs/${t("x1")}`, { uid, amount: 10 }, "delete");
  put("main.error-logs", `errorLogs/${t("x1")}`, { uid, message: "err" }, "delete");
  put("main.operation-logs", `operationLogs/${t("ol1")}`, { actorUid: uid, type: "x" }, "retain", { note: "auto_expire" });
  put("main.audit-entries", `auditLogsByDay/2026-12-01/auditEntries/${t("ae1")}`, { actorUid: uid, action: "x" }, "retain", { note: "auto_expire" });
  put("main.pm-audit-logs", `pmAuditLogs/${t("pal1")}`, { actorUid: uid, targetUid: A }, "retain", { note: "auto_expire" });
  put("main.pm-audit-conversations", `pmAuditConversations/${t("pac1")}`, { uids: [uid, A] }, "retain", { note: "auto_expire（uncounted）" });
  put("main.user-permission-grant-audit", `userPermissionGrantAudit/${uid}`, { updatedAt: 1 }, "delete",
    { note: "W9（§3.1832）：entries 刪光後確認上層文件不存在" });
  put("main.user-permission-grant-audit", `userPermissionGrantAudit/${uid}/entries/${t("pg1")}`, { actorUid: OWNER, permission: "x" }, "delete");
  put("main.user-permission-grant-audit.actor", `userPermissionGrantAudit/${A}/entries/${t("pg2")}`, { actorUid: uid, permission: "x" }, "anon",
    { note: "W9（§3.1832）：本人是操作者，actorUid 換匿名值" });
  put("main.user-permission-grant-expiry", `userPermissionGrantExpiry/${uid}`, { uid, items: {}, codesAfter: [] }, "delete");
  put("main.role-claim-sync", `roleClaimSync/${uid}`, { uid }, "delete");
  put("main.permission-config-history.actor", `permissionConfigHistory/${t("pch1")}`, { actorUid: uid, role: "coach" }, "anon");
  put("main.change-watch", `changeWatchEntries/${t("cw1")}`, { actorId: uid }, "retain", { note: "auto_expire" });
  put("main.migration-backups", `_migrationBackups/${t("mb1")}`, { callerUid: uid }, "delete", { note: "W9（§3.1832）：本人操作的備份整份刪" });
  put("main.reg-dedupe", `_regDedupe/${uid}_${evPast}`, { at: 1 }, "retain", { note: "auto_expire（id 含 uid、有 TTL）" });
  put("main.exp-dedupe", `_expDedupe/${t("ed1")}`, { callerUid: uid, userId: uid }, "anon");
  put("main.exp-dedupe.id-autoexp", `_expDedupe/autoexp_${uid}_1`, { at: 1 }, "delete");
  put("main.exp-dedupe.id-regexp", `_expDedupe/regexp_${uid}_${evPast}`, { at: 1 }, "delete");
  put("main.edu-course-migration-runs", `_eduCourseMigrationRuns/${t("mr1")}`, { callerUid: uid }, "anon");
  put("main.user-corrections", `userCorrections/${uid}`, { c: 1 }, "delete");
  put("main.user-attendance-stats", `userAttendanceStats/${uid}`, { uid, expectedCount: 3 }, "delete");
  put("main.user-attendance-stats-queue", `userAttendanceStatsQueue/${uid}`, { generation: 1 }, "delete");
  put("main.late-cancel-marks", `lateCancelMarks/${t("lc1")}`, { uid, eventId: evPast }, "delete");
  put("main.team-owner-guards", `teamOwnerGuards/${uid}`, { teamId: teamLC }, "delete");
  put("main.line-push-queue", `linePushQueue/${t("lq1")}`, { uid, status: "sent", body: "x" }, "delete");
  put("main.notification-guard-counters", `notificationGuardCounters/${t("ngc1")}`, { n: 1 }, "retain", { note: "auto_expire（id 含雜湊）" });
  put("main.line-push-dedupe", `linePushDedupe/${t("lpd1")}`, { n: 1 }, "retain", { note: "auto_expire" });
  put("main.web-push-subscriptions", `webPushSubscriptions/${t("wps1")}`, { uid, endpoint: "https://example.invalid/p" }, "delete",
    { note: "送出申請時就刪（self.js）" });
  put("main.web-push-queue", `webPushQueue/${t("wpq1")}`, { recipientUid: uid }, "retain", { note: "auto_expire" });
  put("main.ios-push-devices", `iosPushDevices/${t("ipd1")}`, { uid, token: "0".repeat(64), mode: "normal" }, "delete",
    { note: "送出申請時就刪（self.js）" });
  put("main.ios-push-queue", `iosPushQueue/${t("ipq1")}`, { recipientUid: uid }, "retain", { note: "auto_expire" });
  put("main.web-push-daily", `webPushDaily/${t("wpd1")}`, { n: 1 }, "retain", { note: "auto_expire" });
  put("main.inventory", `inv_w12/${t("item1")}`, { uid, adminUids: [uid] }, "retain", { note: "manual_out_of_scope（D6 人工處理）" });
  put("main.block-edges.blocker", `blockEdges/${uid}__${A}`, { blockerUid: uid, blockedUid: A }, "delete");
  put("main.block-edges.blocked", `blockEdges/${B}__${uid}`, { blockerUid: B, blockedUid: uid }, "delete");
  put("main.block-lists.others", `users/${B}/pmMeta/blocks`, { list: { [uid]: { n: name, p: "" }, [C]: { n: `${tag}同伴三`, p: "" } }, count: 2 }, "anon");
  put("main.reports.reporter", `reports/${t("rp1")}`, { reporterUid: uid, reportedUid: B, reason: "x" }, "anon");
  put("main.reports.reported", `reports/${t("rp2")}`, { reporterUid: B, reportedUid: uid, reason: "y" }, "delete");
  put("main.report-targets.reported", `reportTargets/${t("rt1")}`, { reportedUid: uid, status: "open", count: 1 }, "delete");
  put("main.report-throttle", `reportThrottle/${uid}`, { n: 1 }, "delete");
  // 文字過濾：現用原文、另存的前一份、已還原標記、比對紀錄
  const original = { authorUid: uid, targetType: "comment", level: 2, category: "uncategorized", body: "x" };
  put("main.moderation-originals", `moderationOriginals/${t("mo1")}`, original, "delete");
  put("main.moderation-originals", `moderationOriginals/${t("mo1")}-100-5000`, original, "delete");
  put("main.moderation-originals", `moderationOriginals/${t("mo2")}`,
    { authorUid: uid, targetType: "comment", level: 1, restored: true }, "delete");
  put("main.moderation-observations", `moderationObservations/${t("mob1")}`, { subjectUid: uid, level: 2 }, "delete");
  put("main.ios-app-consents", `iosAppConsents/${uid}`, { schema: 1, versions: { "ios-1": { via: "in_app" } } }, "delete");
  put("main.apple-identities", `appleIdentities/${appleDocId(tag)}`, {
    uid, kind: "primary", state: "active",
    ...encryptRefreshToken({
      refreshToken: APPLE_TOKENS[tag], identityDocId: appleDocId(tag), keyring: APPLE_KEYRING,
      randomBytes: crypto.randomBytes,
    }),
  }, "delete");
  put("main.auth-sources", `authSources/${uid}`, { provider: "apple" }, "delete");
  put("main.ops-participant-days", `opsParticipantDays/2026-11-20${tag}`, {
    events: [{ eventId: evPast, checkedInUids: [uid, B] }],
  }, "anon");
  put("main.ops-daily-stats", `opsDailyStats/2026-11-20${tag}`, {
    eventsBrief: [{ eventId: evPast, creatorUid: uid, creator: name }, { eventId: t("evX"), creatorUid: A, creator: `${tag}同伴一` }],
  }, "anon");
  put("main.share-items", `participantQueryShares/${t("share1")}/shareItems/0001`, { userName: name, status: "confirmed" }, "retain",
    { note: "Q16 改為報表到期自動刪除（3a-retained-data.md），執行器 noop" });
  put("main.ops-monitor", `opsMonitorState/${t("state")}`, { recentErrors: [{ uid, code: "x" }] }, "retain", { note: "auto_expire（每次檢查整欄重寫）" });

  if (withSingletons) {
    put("main.ops-summary", "opsSummary/noshow", {
      attention: [{ uid, name, rate: 0.5 }, { uid: B, name: `${tag}同伴二`, rate: 0.4 }, { uid: CTRL, name: "W12對照", rate: 0.3 }],
      generatedAtMs: Date.UTC(2026, 11, 14, 0, 0, 0),
    }, "anon", { note: "等每日彙總重算（測試模擬每日排程重寫）" });
    put("main.club-comp-members", `clubCompMembers/${teamLC}`, {
      members: { [uid]: { n: name }, [B]: { n: `${tag}同伴二` } },
    }, "anon", { note: "等 users 文件刪除觸發的人數重算（測試模擬觸發器重寫）" });
  }

  return docs;
}

// 賽事庫 asia-main：cp_delegated 列不由主庫執行器處理（建表即排除），種在推定路徑驗證主庫流程不碰
function buildCpSeed({ uid, name, tag }) {
  const t = (id) => `${id}${tag}`;
  const docs = [];
  const put = (row, path, data, expect = "retain", note = "委派賽事庫 removal job，主庫流程不碰") => {
    docs.push({ row, path, data, expect, db: "cp", keep: [], note });
  };
  const comp = t("cW12");
  put("cp.testers", `cpConfig/main${tag}/testers/${uid}`, { uid });
  put("cp.competitions", `competitions/${comp}`, { hostUid: uid, hostDisplay: name, notices: [{ by: uid }] });
  put("cp.roster", `competitions/${comp}/roster/${t("pl1")}`, { uid, name });
  put("cp.standings", `competitions/${comp}/standings/${t("st1")}`, { manualOverride: { by: uid } });
  put("cp.stats", `competitions/${comp}/stats/${t("dv1")}`, { players: [{ uid, name }] });
  put("cp.entry-private", `competitions/${comp}/entryPrivate/${t("en1")}`, { registeredByUid: uid });
  put("cp.roster-private", `competitions/${comp}/rosterPrivate/${t("pl1")}`, { uid, phone: "0900" });
  put("cp.staff", `competitions/${comp}/staff/${uid}`, { role: "scorer" });
  put("cp.invites", `competitions/${comp}/invites/${t("iv1")}`, { uid });
  put("cp.audits", `competitions/${comp}/audits/${t("au1")}`, { actorUid: uid });
  put("cp.reports", `competitions/${comp}/reports/${t("rp1")}`, { reporterUid: uid });
  put("cp.cheerers", `competitions/${comp}/cheerers/${uid}`, { at: 1 });
  put("cp.fan_live_list", `competitions/${comp}/matches/${t("mt1")}/media/fans`, { items: [{ f: t("fan1"), id: "abcdefghijk", n: name, at: 1 }] });
  put("cp.fan_owners", `competitions/${comp}/matches/${t("mt1")}/fanOwners/${uid}`, { u: uid, cid: comp, f: t("fan1"), lf: t("fan1"), at: 1, edits: 0, blocked: false });
  put("cp.control", `competitions/${comp}/matches/${t("mt1")}/control/${t("ct1")}`, { scorer: { uid } });
  put("cp.mine", `cpMine/${uid}/items/${t("it1")}`, { k: 1 });
  put("cp.clubs", `cpClubs/${t("teamLC")}`, { memberUids: [uid] });
  put("cp.host-quota", `cpHostQuota/${uid}`, { n: 1 });
  put("cp.outbox", `cpOutbox/${t("ob1")}`, { toUid: uid, status: "pending" });
  put("cp.audits-top", `cpAudits/${t("cau1")}`, { actorUid: uid }, "retain", "auto_expire（365 天）");
  put("cp.line-throttle", `cpLineThrottle/${t("lt1")}`, { uid });
  put("cp.removal-jobs", `cpRemovalJobs/${t("oldJob")}`, { uid, status: "queued" });
  put("cp.report-purge", `cpReportPurge/${t("rpp1")}`, { uid });
  put("cp.club-contrib", `cpClubContrib/${t("cc1")}`, { uid });
  put("cp.club-agg", `cpClubAgg/${t("teamLC")}`, { uids: [uid] });
  put("cp.withdraw-jobs", `cpWithdrawJobs/${t("wj1")}`, { actorHash: "h" }, "retain", "auto_expire");
  put("cp.view-marks", `cpViewMarks/${t("vm1")}`, { uid }, "retain", "auto_expire");
  return docs;
}

function buildStorageSeed({ uid, tag }) {
  return [
    { row: "storage.identity-avatar", bucket: "default", path: `images/users/${uid}/avatar${tag}.png`, expect: "delete" },
    { row: "storage.identity-avatar", bucket: "asia", path: `images/users/${uid}/second${tag}.png`, expect: "delete" },
    { row: "storage.identity-avatar", bucket: "default", path: `images/users/${uid}/identities/main/avatar_1700000000000`, expect: "delete" },
    { row: "storage.identity-avatar", bucket: "asia", path: `images/users/${uid}/identities/main/avatar_1700000000001`, expect: "delete" },
    { row: "storage.event-template-images", bucket: "default", path: `images/eventTemplates/${uid}_tpl${tag}.png`, expect: "delete" },
    { row: "storage.pdf-uploads", bucket: "asia", path: `uploads/pdf/${uid}/rule${tag}.pdf`, expect: "delete" },
  ];
}

function buildTargetSeed() {
  return {
    main: buildSeed({ uid: UID, name: NAME, peers: [P1, P2, P3], tag: "", withSingletons: true }),
    cp: buildCpSeed({ uid: UID, name: NAME, tag: "" }),
    storage: buildStorageSeed({ uid: UID, tag: "" }),
  };
}

function buildControlSeed() {
  const main = buildSeed({ uid: CTRL, name: "W12對照", peers: [C1, C2, C3], tag: "_c", withSingletons: false });
  const cp = buildCpSeed({ uid: CTRL, name: "W12對照", tag: "_c" });
  const storage = buildStorageSeed({ uid: CTRL, tag: "_c" }).map((item) => ({ ...item, expect: "retain" }));
  for (const doc of [...main, ...cp]) doc.expect = "control";
  return { main, cp, storage };
}

module.exports = {
  UID, NAME, P1, P2, P3, OWNER, CTRL, C1, C2, C3, PAST_DATE, FUTURE_DATE,
  buildTargetSeed, buildControlSeed, makeAppleDeps, APPLE_TOKENS,
};
