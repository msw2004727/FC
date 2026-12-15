"use strict";

const { FakeDb, FieldValue, Timestamp, FakeHttpsError } = require("./pm-group-fake-db");
const pmGroup = require("../../functions/pm-group");

const UID_RE = /^U[0-9a-f]{32}$/i;
const PM_BUILTIN_LEVELS = Object.freeze({
  user: 0,
  coach: 1,
  captain: 2,
  venue_owner: 3,
  admin: 4,
  super_admin: 5,
});

function uid(n) {
  const hex = Number(n).toString(16).padStart(2, "0");
  return `U${hex}${"a".repeat(30)}`;
}

function clientId(prefix, n) {
  return `${prefix}_${String(n).padStart(5, "0")}`;
}

function pmString(value, max = 1000) {
  return String(value || "").trim().slice(0, max);
}

function pmNormalizeRole(role) {
  const safeRole = pmString(role, 40);
  return Object.prototype.hasOwnProperty.call(PM_BUILTIN_LEVELS, safeRole) ? safeRole : "user";
}

function pmAssertLineUid(value) {
  const safe = pmString(value, 80);
  if (!UID_RE.test(safe)) throw new FakeHttpsError("invalid-argument", "uid invalid");
  return safe;
}

function pmBuildConversationId(uidA, uidB) {
  const a = pmAssertLineUid(uidA);
  const b = pmAssertLineUid(uidB);
  if (a === b) throw new FakeHttpsError("invalid-argument", "self pm denied");
  return `pm_${[a, b].sort().join("_")}`;
}

function pmParseConversationId(cId) {
  const raw = pmString(cId, 180);
  const match = raw.match(/^pm_(U[0-9a-f]{32})_(U[0-9a-f]{32})$/i);
  if (!match) return null;
  const uidA = match[1];
  const uidB = match[2];
  if (uidA === uidB) return null;
  if (pmBuildConversationId(uidA, uidB) !== raw) return null;
  return { uidA, uidB, participants: [uidA, uidB] };
}

function pmAssertConversationParticipant(cId, callerUid) {
  const parsed = pmParseConversationId(cId);
  const safeUid = pmAssertLineUid(callerUid);
  if (!parsed || !parsed.participants.includes(safeUid)) {
    throw new FakeHttpsError("permission-denied", "conversation denied");
  }
  return parsed;
}

function pmTaipeiDateKey(date = new Date()) {
  const offsetMs = 8 * 60 * 60 * 1000;
  const t = new Date(date.getTime() + offsetMs);
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}-${String(t.getUTCDate()).padStart(2, "0")}`;
}

function pmDisplayName(userData, fallbackUid) {
  return pmString(
    (userData && (userData.displayName || userData.name || userData.lineDisplayName)) || fallbackUid,
    80,
  );
}

function pmPictureUrl(userData) {
  return pmString(
    userData && (userData.pictureUrl || userData.photoURL || userData.avatar),
    500,
  );
}

function pmMessagePreview(body) {
  return pmString(body, 80);
}

function pmRetentionTimestamp(fromDate = new Date()) {
  return Timestamp.fromDate(new Date(fromDate.getTime() + 180 * 24 * 60 * 60 * 1000));
}

function makeDeps(db, overrides = {}) {
  const logger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  };
  const pmWriteAuditLog = jest.fn().mockResolvedValue(undefined);
  const deps = {
    db,
    FieldValue,
    Timestamp,
    HttpsError: FakeHttpsError,
    logger,
    onCall: (_options, handler) => handler,
    pmWriteAuditLog,
    pmNormalizeRole,
    pmParseConversationId,
    pmAssertConversationParticipant,
    pmTaipeiDateKey,
    pmDisplayName,
    pmPictureUrl,
    pmMessagePreview,
    pmRetentionTimestamp,
    ...overrides,
  };
  return { deps, logger, pmWriteAuditLog };
}

function setup(seed = {}, overrides = {}) {
  const db = new FakeDb(seed);
  const { deps, logger, pmWriteAuditLog } = makeDeps(db, overrides);
  const handler = pmGroup.createPmGroupActionCallable(deps);
  const reactHandler = pmGroup.createReactPrivateMessageCallable(deps);
  return { db, deps, handler, reactHandler, logger, pmWriteAuditLog };
}

function req(callerUid, data) {
  return { auth: { uid: callerUid }, data };
}

function seedGroupBase({
  owner,
  members,
  friends,
  userRoles = {},
  restricted = [],
  extraSeed = {},
}) {
  const seed = {
    "siteConfig/privateMessage": { allowPmGroups: true },
  };
  const allUsers = new Set([owner, ...members, ...restricted]);
  for (const u of allUsers) {
    seed[`users/${u}`] = { name: `N_${u.slice(1, 5)}`, role: userRoles[u] || "user" };
  }
  for (const u of restricted) {
    seed[`users/${u}`] = { ...(seed[`users/${u}`] || {}), isRestricted: true };
  }
  const friendList = friends === undefined ? members : friends;
  seed[`socialGraph/${owner}`] = {
    entries: Object.fromEntries(friendList.map((u) => [u, { fr: true }])),
  };
  return Object.assign(seed, extraSeed);
}

async function createGroup(handler, owner, members, options = {}) {
  const data = {
    action: "create",
    name: options.name || "測試群",
    memberUids: members,
    clientOpId: options.clientOpId || "op_00001",
  };
  const res = await handler(req(owner, data));
  return res.groupId;
}

function sendMsg(handler, callerUid, gid, clientMsgId, body = "hello") {
  return handler(req(callerUid, {
    action: "send",
    groupId: gid,
    body,
    clientMsgId,
  }));
}

function markRead(handler, callerUid, gid, seq) {
  return handler(req(callerUid, { action: "markRead", groupId: gid, seq }));
}

function react(reactHandler, callerUid, conversationId, messageId, reaction) {
  return reactHandler(req(callerUid, { conversationId, messageId, reaction }));
}

function groupPath(gid) {
  return `pmGroups/${gid}`;
}
function memberPath(gid, memberUid) {
  return `pmGroups/${gid}/members/${memberUid}`;
}
function messagePath(gid, messageId) {
  return `pmGroups/${gid}/messages/${messageId}`;
}
function threadPath(memberUid, gid) {
  return `users/${memberUid}/pmGroupThreads/${gid}`;
}
function statePath(memberUid) {
  return `users/${memberUid}/pmMeta/state`;
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe("pm-group 退修卡 G3 修正", () => {
  it("1:1 表情用 update 寫入 reactions 點號路徑，取消後移除", async () => {
    const a = uid(1);
    const b = uid(2);
    const cid = pmBuildConversationId(a, b);
    const mid = "m1";
    const seed = {
      [`users/${a}`]: { name: "A" },
      [`users/${b}`]: { name: "B" },
      [`users/${a}/pmThreads/${cid}/messages/${mid}`]: {
        id: mid, fromUid: a, status: "active", reactions: {},
      },
      [`users/${b}/pmThreads/${cid}/messages/${mid}`]: {
        id: mid, fromUid: a, status: "active", reactions: {},
      },
    };
    const ctx = setup(seed);

    await react(ctx.reactHandler, a, cid, mid, "like");
    const own = ctx.db.data(`users/${a}/pmThreads/${cid}/messages/${mid}`);
    const peer = ctx.db.data(`users/${b}/pmThreads/${cid}/messages/${mid}`);
    expect(own.reactions[a]).toBe("like");
    expect(peer.reactions[a]).toBe("like");
    expect(Object.keys(own).some((k) => k.includes("reactions."))).toBe(false);
    expect(Object.keys(peer).some((k) => k.includes("reactions."))).toBe(false);

    await react(ctx.reactHandler, a, cid, mid, null);
    const own2 = ctx.db.data(`users/${a}/pmThreads/${cid}/messages/${mid}`);
    const peer2 = ctx.db.data(`users/${b}/pmThreads/${cid}/messages/${mid}`);
    expect(own2.reactions[a]).toBeUndefined();
    expect(peer2.reactions[a]).toBeUndefined();
  });

  it("假庫 set 不拆點號，update 拆點號，delete 生效", async () => {
    const db = new FakeDb();
    const ref = db.doc("x/y");
    await ref.set({ "a.b": 1 }, { merge: true });
    expect(db.data("x/y")["a.b"]).toBe(1);
    expect(db.data("x/y").a).toBeUndefined();

    await ref.update({ "a.b": 2 });
    expect(db.data("x/y").a.b).toBe(2);
    expect(db.data("x/y")["a.b"]).toBe(1);

    await ref.update({ "a.b": FieldValue.delete() });
    expect(db.data("x/y").a.b).toBeUndefined();
  });

  it("create 超過人數上限在解析前擋下且讀取少", async () => {
    const owner = uid(1);
    const members = [];
    for (let i = 0; i < 20; i += 1) members.push(uid(10 + i));
    const seed = seedGroupBase({ owner, members, friends: [] });
    const ctx = setup(seed);
    let err;
    try {
      await ctx.handler(req(owner, {
        action: "create",
        name: "群",
        memberUids: members,
        clientOpId: "op_xxxxxx",
      }));
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(FakeHttpsError);
    expect(err.code).toBe("invalid-argument");
    expect(err.details.code).toBe("GROUP_FULL");
    expect(ctx.db.stats.txGets).toBeLessThanOrEqual(5);
  });

  it("addMembers 超過剩餘名額在讀被加者前擋下", async () => {
    const owner = uid(1);
    const members = [];
    for (let i = 0; i < 18; i += 1) members.push(uid(10 + i));
    const seed = seedGroupBase({ owner, members: [...members, uid(50), uid(51)] });
    const ctx = setup(seed);
    const gid = await createGroup(ctx.handler, owner, members);
    const extras = [uid(50), uid(51)];
    let err;
    try {
      await ctx.handler(req(owner, {
        action: "addMembers",
        groupId: gid,
        memberUids: extras,
      }));
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(FakeHttpsError);
    expect(err.code).toBe("failed-precondition");
    expect(err.details.code).toBe("GROUP_FULL");
  });

  it("非好友 create 丟 CANNOT_JOIN 且未讀該人 users", async () => {
    const owner = uid(1);
    const peer = uid(2);
    const seed = seedGroupBase({ owner, members: [], friends: [] });
    const ctx = setup(seed);
    let err;
    try {
      await ctx.handler(req(owner, {
        action: "create",
        name: "群",
        memberUids: [peer],
        clientOpId: "op_xxxxxx",
      }));
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(FakeHttpsError);
    expect(err.code).toBe("failed-precondition");
    expect(err.message).toBe("無法加入");
    expect(err.details.code).toBe("CANNOT_JOIN");
    expect(ctx.db.data(`users/${peer}`)).toBeUndefined();
  });

  it("addMembers 非好友整筆回 CANNOT_JOIN", async () => {
    const owner = uid(1);
    const member = uid(2);
    const peer = uid(3);
    const seed = seedGroupBase({ owner, members: [member], friends: [member] });
    const ctx = setup(seed);
    const gid = await createGroup(ctx.handler, owner, [member]);
    let err;
    try {
      await ctx.handler(req(owner, {
        action: "addMembers",
        groupId: gid,
        memberUids: [peer],
      }));
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(FakeHttpsError);
    expect(err.message).toBe("無法加入");
    expect(err.details.code).toBe("CANNOT_JOIN");
    expect(ctx.db.data(groupPath(gid)).memberUids).toEqual([owner, member]);
  });

  it("create 冪等先於額度", async () => {
    const owner = uid(1);
    const member = uid(2);
    const seed = seedGroupBase({ owner, members: [member], friends: [member] });
    const ctx = setup(seed);
    const data = {
      action: "create",
      name: "群",
      memberUids: [member],
      clientOpId: "op_xxxxxx",
    };
    const res1 = await ctx.handler(req(owner, data));
    const gid = res1.groupId;
    ctx.db.store.set(statePath(owner), { groupCount: 50, updatedAt: Timestamp.now() });
    const res2 = await ctx.handler(req(owner, data));
    expect(res2.deduped).toBe(true);
    expect(res2.groupId).toBe(gid);
  });

  it("send 冪等先於額度且零寫入", async () => {
    const owner = uid(1);
    const member = uid(2);
    const seed = seedGroupBase({ owner, members: [member], friends: [member] });
    const ctx = setup(seed);
    const gid = await createGroup(ctx.handler, owner, [member]);
    const cid = "send_00001";
    const res1 = await sendMsg(ctx.handler, owner, gid, cid, "hi");
    const dateKey = pmTaipeiDateKey(new Date());
    ctx.db.store.set(`users/${owner}/pmMeta/rateLimit_${dateKey}`, {
      dateKey, groupSent: 300, groupCreated: 0, groupAdded: 0, reactions: 0,
    });
    const before = { sets: ctx.db.stats.txSets, updates: ctx.db.stats.txUpdates, deletes: ctx.db.stats.txDeletes };
    const res2 = await sendMsg(ctx.handler, owner, gid, cid, "hi");
    expect(res2.deduped).toBe(true);
    expect(res2.messageId).toBe(res1.messageId);
    expect(ctx.db.stats.txSets).toBe(before.sets);
    expect(ctx.db.stats.txUpdates).toBe(before.updates);
    expect(ctx.db.stats.txDeletes).toBe(before.deletes);
  });

  it("名稱 21 字、缺 clientMsgId、memberUids 含數字都回 invalid-argument", async () => {
    const owner = uid(1);
    const peer = uid(2);
    const seed = seedGroupBase({ owner, members: [peer], friends: [peer] });
    const ctx = setup(seed);
    for (const data of [
      { action: "create", name: "a".repeat(21), memberUids: [peer], clientOpId: "op_x" },
      { action: "send", groupId: "pmg_00000000000000000000", body: "hi" },
      { action: "create", name: "ok", memberUids: [123], clientOpId: "op_y" },
    ]) {
      let err;
      try { await ctx.handler(req(owner, data)); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(FakeHttpsError);
      expect(err.code).toBe("invalid-argument");
    }
  });

  it("非群主 addMembers 回 NOT_OWNER", async () => {
    const owner = uid(1);
    const member = uid(2);
    const peer = uid(3);
    const seed = seedGroupBase({ owner, members: [member], friends: [member, peer] });
    const ctx = setup(seed);
    const gid = await createGroup(ctx.handler, owner, [member]);
    let err;
    try {
      await ctx.handler(req(member, {
        action: "addMembers",
        groupId: gid,
        memberUids: [peer],
      }));
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(FakeHttpsError);
    expect(err.code).toBe("permission-denied");
    expect(err.details.code).toBe("NOT_OWNER");
  });

  it("新成員加入後舊訊息仍可由寄件人編輯", async () => {
    const owner = uid(1);
    const member = uid(2);
    const newbie = uid(3);
    const seed = seedGroupBase({ owner, members: [member], friends: [member, newbie] });
    // 3b3c：找不到會員改為整筆拒絕，新成員要有 users 文件才真的加得進去。
    seed[`users/${newbie}`] = { name: "N", role: "user" };
    const ctx = setup(seed);
    const gid = await createGroup(ctx.handler, owner, [member]);
    const sent = await sendMsg(ctx.handler, owner, gid, "edit_00001", "old");
    const added = await ctx.handler(req(owner, { action: "addMembers", groupId: gid, memberUids: [newbie] }));
    expect(added.added).toEqual([newbie]);
    const res = await ctx.handler(req(owner, {
      action: "edit",
      groupId: gid,
      messageId: sent.messageId,
      body: "new",
    }));
    expect(res.ok).toBe(true);
    expect(res.status).toBe("edited");
  });

  it("markRead 兩份不一致時不倒退", async () => {
    const owner = uid(1);
    const member = uid(2);
    const seed = seedGroupBase({ owner, members: [member], friends: [member] });
    const ctx = setup(seed);
    const gid = await createGroup(ctx.handler, owner, [member]);
    ctx.db.store.set(groupPath(gid), { ...ctx.db.data(groupPath(gid)), seq: 6 });
    ctx.db.store.set(memberPath(gid, owner), { readSeq: 5, joinedSeq: 0, readAt: Timestamp.now() });
    ctx.db.store.set(threadPath(owner, gid), { readSeq: 3, joinedSeq: 0 });
    await markRead(ctx.handler, owner, gid, 4);
    expect(ctx.db.data(memberPath(gid, owner)).readSeq).toBe(5);
    expect(ctx.db.data(threadPath(owner, gid)).readSeq).toBe(4);
  });

  it("加人額度 groupAdded=45 再加 6 人回 RATE_ADD", async () => {
    const owner = uid(1);
    const member = uid(2);
    const newbies = [];
    for (let i = 0; i < 6; i += 1) newbies.push(uid(10 + i));
    const seed = seedGroupBase({ owner, members: [member, ...newbies] });
    const ctx = setup(seed);
    const gid = await createGroup(ctx.handler, owner, [member]);
    const dateKey = pmTaipeiDateKey(new Date());
    ctx.db.store.set(`users/${owner}/pmMeta/rateLimit_${dateKey}`, {
      dateKey, groupAdded: 45, groupSent: 0, groupCreated: 0, reactions: 0,
    });
    let err;
    try {
      await ctx.handler(req(owner, { action: "addMembers", groupId: gid, memberUids: newbies }));
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(FakeHttpsError);
    expect(err.code).toBe("resource-exhausted");
    expect(err.details.code).toBe("RATE_ADD");
  });

  it("全部受邀者停權回 CANNOT_JOIN 且不建群", async () => {
    const owner = uid(1);
    const peer = uid(2);
    const seed = seedGroupBase({ owner, members: [peer], friends: [peer], restricted: [peer] });
    const ctx = setup(seed);
    let err;
    try {
      await ctx.handler(req(owner, {
        action: "create",
        name: "群",
        memberUids: [peer],
        clientOpId: "op_xxxxxx",
      }));
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(FakeHttpsError);
    expect(err.code).toBe("failed-precondition");
    expect(err.details.code).toBe("CANNOT_JOIN");
    expect(ctx.db.paths("pmGroups/").length).toBe(0);
  });

  it("同名改名 noop 零寫入；messageId 含 / 回 invalid-argument；停權者 edit 被擋", async () => {
    const owner = uid(1);
    const member = uid(2);
    const seed = seedGroupBase({ owner, members: [member], friends: [member] });
    const ctx = setup(seed);
    const gid = await createGroup(ctx.handler, owner, [member], { name: "同名" });
    const before = { sets: ctx.db.stats.txSets, updates: ctx.db.stats.txUpdates, deletes: ctx.db.stats.txDeletes };
    const noop = await ctx.handler(req(owner, { action: "rename", groupId: gid, name: "同名" }));
    expect(noop.noop).toBe(true);
    expect(ctx.db.stats.txSets).toBe(before.sets);
    expect(ctx.db.stats.txUpdates).toBe(before.updates);
    expect(ctx.db.stats.txDeletes).toBe(before.deletes);

    const sent = await sendMsg(ctx.handler, owner, gid, "edit_00001", "body");
    let err1;
    try {
      await ctx.handler(req(owner, { action: "edit", groupId: gid, messageId: "../x", body: "b" }));
    } catch (e) { err1 = e; }
    expect(err1).toBeInstanceOf(FakeHttpsError);
    expect(err1.code).toBe("invalid-argument");

    ctx.db.store.set(`users/${owner}`, { ...ctx.db.data(`users/${owner}`), isRestricted: true });
    let err2;
    try {
      await ctx.handler(req(owner, { action: "edit", groupId: gid, messageId: sent.messageId, body: "b" }));
    } catch (e) { err2 = e; }
    expect(err2).toBeInstanceOf(FakeHttpsError);
    expect(err2.code).toBe("failed-precondition");
    expect(err2.details.code).toBe("RESTRICTED");
  });

  it("purge 會刪 pmGroupAudit/{gid}，稽核文件有 retentionDeleteAfter", async () => {
    const owner = uid(1);
    const member = uid(2);
    const seed = seedGroupBase({ owner, members: [member], friends: [member] });
    const ctx = setup(seed);
    const gid = await createGroup(ctx.handler, owner, [member]);
    const sent = await sendMsg(ctx.handler, owner, gid, "edit_00001", "body");
    await ctx.handler(req(owner, { action: "edit", groupId: gid, messageId: sent.messageId, body: "new" }));
    const audit = ctx.db.data(`pmGroupAudit/${gid}/messages/${sent.messageId}`);
    expect(audit).toBeTruthy();
    expect(audit.retentionDeleteAfter).toBeTruthy();

    ctx.db.store.set(`pmGroups/${gid}`, {
      ...ctx.db.data(`pmGroups/${gid}`),
      purgeAfter: Timestamp.fromMillis(0),
    });
    await pmGroup.purgeDeletedPmGroups({
      db: ctx.db,
      now: Timestamp.fromMillis(Date.now()),
      limit: 20,
      logger: ctx.logger,
    });
    expect(ctx.db.paths(`pmGroupAudit/${gid}/`).length).toBe(0);
  });

  it("進行中群組的稽核：上層文件帶保留期，到期後排程整包刪除、未到期保留", async () => {
    const owner = uid(1);
    const member = uid(2);
    const seed = seedGroupBase({ owner, members: [member], friends: [member] });
    const ctx = setup(seed);
    const gid = await createGroup(ctx.handler, owner, [member]);
    const sent = await sendMsg(ctx.handler, owner, gid, "edit_00002", "body");
    await ctx.handler(req(owner, { action: "edit", groupId: gid, messageId: sent.messageId, body: "new" }));
    const parent = ctx.db.data(`pmGroupAudit/${gid}`);
    expect(parent.retentionDeleteAfter).toBeTruthy();

    const notYet = await pmGroup.purgeDeletedPmGroups({ db: ctx.db, now: Timestamp.fromMillis(Date.now()), limit: 20, logger: ctx.logger });
    expect(notYet.auditsPurged).toBe(0);
    expect(ctx.db.data(`pmGroupAudit/${gid}/messages/${sent.messageId}`)).toBeTruthy();

    const later = Timestamp.fromMillis(Date.now() + 181 * 24 * 60 * 60 * 1000);
    const res = await pmGroup.purgeDeletedPmGroups({ db: ctx.db, now: later, limit: 20, logger: ctx.logger });
    expect(res.auditsPurged).toBe(1);
    expect(ctx.db.paths(`pmGroupAudit/${gid}`).length).toBe(0);
    expect(ctx.db.data(`pmGroups/${gid}`).status).toBe("active");
  });
  it("P3-1 差名額時非好友不佔名額：先回 CANNOT_JOIN 而非 GROUP_FULL；只邀好友可補滿", async () => {
    const owner = uid(1);
    const members = [];
    for (let i = 0; i < 17; i += 1) members.push(uid(10 + i));
    const f1 = uid(60);
    const f2 = uid(61);
    const stranger = uid(62);
    const seed = seedGroupBase({ owner, members: [...members, f1, f2], restricted: [stranger] });
    seed[`users/${stranger}`] = { name: "S", role: "user" };
    const ctx = setup(seed);
    const gid = await createGroup(ctx.handler, owner, members);
    let err;
    try {
      await ctx.handler(req(owner, { action: "addMembers", groupId: gid, memberUids: [f1, f2, stranger] }));
    } catch (e) { err = e; }
    expect(err.details.code).toBe("CANNOT_JOIN");
    expect(ctx.db.data(groupPath(gid)).memberCount).toBe(18);
    const res = await ctx.handler(req(owner, { action: "addMembers", groupId: gid, memberUids: [f1, f2] }));
    expect(res.added.sort()).toEqual([f1, f2].sort());
    expect(ctx.db.data(groupPath(gid)).memberCount).toBe(20);
  });

  it("P3-2 名單含自己與重複仍可建 19 人群；去重後超過 19 才擋", async () => {
    const owner = uid(1);
    const friends = [];
    for (let i = 0; i < 19; i += 1) friends.push(uid(10 + i));
    const ctx = setup(seedGroupBase({ owner, members: friends }));
    const gid = await createGroup(ctx.handler, owner, [owner, ...friends, friends[0]]);
    expect(ctx.db.data(groupPath(gid)).memberCount).toBe(20);
    const more = [...friends, uid(40)];
    const ctx2 = setup(seedGroupBase({ owner, members: more }));
    await expect(createGroup(ctx2.handler, owner, more)).rejects.toMatchObject({ code: "invalid-argument", details: { code: "GROUP_FULL" } });
  });

  it("P3-3 每日改名上限 20 次", async () => {
    const owner = uid(1);
    const member = uid(2);
    const ctx = setup(seedGroupBase({ owner, members: [member] }));
    const gid = await createGroup(ctx.handler, owner, [member]);
    const dateKey = pmTaipeiDateKey(new Date());
    ctx.db.store.set(`users/${owner}/pmMeta/rateLimit_${dateKey}`, {
      ...(ctx.db.data(`users/${owner}/pmMeta/rateLimit_${dateKey}`) || {}), groupRenamed: 19,
    });
    await ctx.handler(req(owner, { action: "rename", groupId: gid, name: "新名字" }));
    expect(ctx.db.data(`users/${owner}/pmMeta/rateLimit_${dateKey}`).groupRenamed).toBe(20);
    await expect(ctx.handler(req(owner, { action: "rename", groupId: gid, name: "再改" })))
      .rejects.toMatchObject({ code: "resource-exhausted", details: { code: "RATE_RENAME" } });
  });
});
