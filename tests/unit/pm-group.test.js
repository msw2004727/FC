"use strict";

const vm = require("vm");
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

async function basicGroup({ owner, members, userRoles = {}, restricted = [], extraSeed = {} }) {
  const seed = seedGroupBase({ owner, members, userRoles, restricted, extraSeed });
  const ctx = setup(seed);
  const gid = await createGroup(ctx.handler, owner, members);
  return { ...ctx, gid, owner, members };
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

describe("pickMemberColor 純函式", () => {
  it("一般色不重複，會挑未被使用的一般色", () => {
    const color = pmGroup.pickMemberColor({
      memberColors: { [uid(1)]: 0, [uid(2)]: 1 },
      freedColors: [],
      role: "user",
      randomInt: () => 0,
    });
    expect(color).toBe(2);
  });

  it("身分色優先：coach 拿到 24..26", () => {
    const color = pmGroup.pickMemberColor({
      memberColors: {},
      freedColors: [],
      role: "coach",
      randomInt: () => 0,
    });
    expect(color).toBe(24);
  });

  it("同身分超過階數改發一般色", () => {
    const color = pmGroup.pickMemberColor({
      memberColors: { a: 24, b: 25, c: 26 },
      freedColors: [],
      role: "coach",
      randomInt: () => 0,
    });
    expect(color).toBe(0);
  });

  it("先用從未用過的一般色，再用 freedColors 最舊的", () => {
    const first = pmGroup.pickMemberColor({
      memberColors: { a: 0, b: 1, c: 2, d: 3 },
      freedColors: [5, 6],
      role: "user",
      randomInt: () => 0,
    });
    expect(first).toBe(4);

    const usedAll = {};
    for (let i = 0; i < 24; i += 1) if (i !== 5 && i !== 6) usedAll[`u${i}`] = i;
    const fromFreed = pmGroup.pickMemberColor({
      memberColors: usedAll,
      freedColors: [5, 6],
      role: "user",
      randomInt: () => 0,
    });
    expect(fromFreed).toBe(5);
  });

  it("一般色用完丟錯", () => {
    const usedAll = {};
    for (let i = 0; i < 24; i += 1) usedAll[`u${i}`] = i;
    expect(() => pmGroup.pickMemberColor({
      memberColors: usedAll,
      freedColors: [],
      role: "user",
      randomInt: () => 0,
    })).toThrow("no pm group color available");
  });

  it("team_leader 與自訂身分用一般色", () => {
    expect(pmGroup.pickMemberColor({
      memberColors: {},
      freedColors: [],
      role: "team_leader",
      randomInt: () => 0,
    })).toBe(0);
    expect(pmGroup.pickMemberColor({
      memberColors: {},
      freedColors: [],
      role: "custom_role",
      randomInt: () => 0,
    })).toBe(0);
  });
});

describe("message id / group id 純函式", () => {
  it("pmClientMessageId 決定性與格式", () => {
    const a = pmGroup.pmClientMessageId(uid(1), "pm_x", "msg_0001");
    const b = pmGroup.pmClientMessageId(uid(1), "pm_x", "msg_0001");
    const c = pmGroup.pmClientMessageId(uid(2), "pm_x", "msg_0001");
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^pmmsg_c_[0-9a-f]{32}$/);
  });

  it("pmGroupMessageId 決定性與格式", () => {
    const gid = "pmg_0123456789abcdef0123";
    const a = pmGroup.pmGroupMessageId(gid, uid(1), "msg_0001");
    const b = pmGroup.pmGroupMessageId(gid, uid(1), "msg_0001");
    expect(a).toBe(b);
    expect(a).toMatch(/^pmgm_[0-9a-f]{32}$/);
  });

  it("pmGroupIdFromOp 格式與決定性", () => {
    const a = pmGroup.pmGroupIdFromOp(uid(1), "op_00001");
    const b = pmGroup.pmGroupIdFromOp(uid(1), "op_00001");
    expect(a).toBe(b);
    expect(a).toMatch(/^pmg_[0-9a-f]{20}$/);
  });

  it("非法 clientMsgId 丟錯", () => {
    expect(() => pmGroup.pmClientMessageId(uid(1), "pm_x", "short")).toThrow(/invalid/);
    expect(() => pmGroup.pmClientMessageId(uid(1), "pm_x", "bad char!")).toThrow(/invalid/);
    expect(() => pmGroup.pmGroupMessageId("pmg_x", uid(1), null)).toThrow(/invalid/);
    expect(() => pmGroup.pmGroupIdFromOp(uid(1), "bad char!")).toThrow(/invalid/);
  });
});

describe("normalizeGroupName", () => {
  it("去空白與控制字元", () => {
    expect(pmGroup.normalizeGroupName("  a\u0001b  ")).toBe("ab");
  });

  it("0 字與 21 字被拒，20 字可", () => {
    expect(() => pmGroup.normalizeGroupName("   ")).toThrow();
    expect(() => pmGroup.normalizeGroupName("字".repeat(21))).toThrow();
    expect(pmGroup.normalizeGroupName("字".repeat(20))).toBe("字".repeat(20));
  });
});

describe("create", () => {
  it("好友可建立，寫入 member/thread/state 與系統訊息 seq=1，memberColors 每人不同", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const { db, handler, pmWriteAuditLog } = setup(seedGroupBase({ owner, members: [friend] }));
    const gid = await createGroup(handler, owner, [friend]);

    const group = db.data(groupPath(gid));
    expect(group.memberUids).toEqual([owner, friend]);
    expect(group.memberCount).toBe(2);
    expect(new Set(Object.values(group.memberColors)).size).toBe(2);
    expect(db.data(memberPath(gid, owner))).toBeDefined();
    expect(db.data(memberPath(gid, friend))).toBeDefined();
    expect(db.data(threadPath(owner, gid))).toBeDefined();
    expect(db.data(threadPath(friend, gid))).toBeDefined();
    expect(db.data(statePath(owner)).groupCount).toBe(1);
    expect(db.data(statePath(friend)).groupCount).toBe(1);

    const sys = db.data(messagePath(gid, group.lastMessageId));
    expect(sys.seq).toBe(1);
    expect(sys.type).toBe("system");
    expect(sys.systemAction).toBe("create");
    expect(pmWriteAuditLog).toHaveBeenCalledWith("group_create", expect.objectContaining({
      conversationId: gid,
    }));
  });

  it("非好友被拒", async () => {
    const owner = uid(1);
    const outsider = uid(2);
    const { handler } = setup(seedGroupBase({ owner, members: [outsider], friends: [] }));
    await expect(createGroup(handler, owner, [outsider])).rejects.toMatchObject({
      code: "failed-precondition",
      message: "無法加入",
      details: { code: "CANNOT_JOIN" },
    });
  });

  it("受邀者含停權者整筆回 CANNOT_JOIN 且不建群", async () => {
    const owner = uid(1);
    const restricted = uid(2);
    const friend = uid(3);
    const { handler, db } = setup(seedGroupBase({
      owner,
      members: [restricted, friend],
      restricted: [restricted],
    }));
    await expect(handler(req(owner, {
      action: "create",
      name: "停權測試",
      memberUids: [restricted, friend],
      clientOpId: "op_00002",
    }))).rejects.toMatchObject({ code: "failed-precondition", message: "無法加入", details: { code: "CANNOT_JOIN" } });
    expect(db.paths("pmGroups/")).toEqual([]);
    const res = await handler(req(owner, {
      action: "create",
      name: "停權測試",
      memberUids: [friend],
      clientOpId: "op_00003",
    }));
    expect(res.skipped).toEqual([]);
    expect(res.groupId).toMatch(/^pmg_/);
  });

  it("超過 19 位成員被拒", async () => {
    const owner = uid(1);
    const friends = Array.from({ length: 20 }, (_, i) => uid(10 + i));
    const { handler } = setup(seedGroupBase({ owner, members: friends }));
    await expect(createGroup(handler, owner, friends)).rejects.toMatchObject({
      code: "invalid-argument",
      details: { code: "GROUP_FULL" },
    });
  });

  it("clientOpId 重送 deduped 且零寫入", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const { db, handler } = setup(seedGroupBase({ owner, members: [friend] }));
    const data = {
      action: "create",
      name: "重送",
      memberUids: [friend],
      clientOpId: "op_dedup1",
    };
    const first = await handler(req(owner, data));
    const snapshot = JSON.stringify([...db.store.entries()]);
    const sets = db.stats.txSets;
    const second = await handler(req(owner, data));
    expect(second.groupId).toBe(first.groupId);
    expect(second.deduped).toBe(true);
    expect(JSON.stringify([...db.store.entries()])).toBe(snapshot);
    expect(db.stats.txSets).toBe(sets);
  });

  it("allowPmGroups 關閉被拒", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const seed = seedGroupBase({ owner, members: [friend] });
    seed["siteConfig/privateMessage"] = { allowPmGroups: false };
    const { handler } = setup(seed);
    await expect(createGroup(handler, owner, [friend])).rejects.toMatchObject({
      code: "failed-precondition",
      details: { code: "PM_GROUPS_DISABLED" },
    });
  });

  it("呼叫者停權被拒", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const seed = seedGroupBase({ owner, members: [friend] });
    seed[`users/${owner}`].isRestricted = true;
    const { handler } = setup(seed);
    await expect(createGroup(handler, owner, [friend])).rejects.toMatchObject({
      code: "failed-precondition",
      details: { code: "RESTRICTED" },
    });
  });

  it("跨 realm 的 request.data 可被接受", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const { handler } = setup(seedGroupBase({ owner, members: [friend] }));
    const data = vm.runInNewContext(`({
      action: "create",
      name: "跨領域",
      memberUids: ["${friend}"],
      clientOpId: "op_vm_0001"
    })`);
    const res = await handler({ auth: { uid: owner }, data });
    expect(res.ok).toBe(true);
    expect(res.groupId).toMatch(/^pmg_/);
  });
});

describe("send", () => {
  it("非成員被拒", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const outsider = uid(9);
    const { handler, gid } = await basicGroup({ owner, members: [friend] });
    await expect(sendMsg(handler, outsider, gid, "msg_0001")).rejects.toMatchObject({
      code: "permission-denied",
      details: { code: "NOT_MEMBER" },
    });
  });

  it("群組已刪除被拒", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const { handler, gid } = await basicGroup({ owner, members: [friend] });
    await handler(req(owner, { action: "delete", groupId: gid }));
    await expect(sendMsg(handler, owner, gid, "msg_0001")).rejects.toMatchObject({
      code: "failed-precondition",
      details: { code: "GROUP_UNAVAILABLE" },
    });
  });

  it("超過 300 字被拒", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const { handler, gid } = await basicGroup({ owner, members: [friend] });
    await expect(sendMsg(handler, owner, gid, "msg_0001", "字".repeat(301))).rejects.toMatchObject({
      code: "invalid-argument",
      details: { code: "INVALID_BODY" },
    });
  });

  it("seq 遞增，最後一句與寄件人 readSeq 更新", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const { db, handler, gid } = await basicGroup({ owner, members: [friend] });
    const r1 = await sendMsg(handler, owner, gid, "msg_0001", "hi");
    const r2 = await sendMsg(handler, owner, gid, "msg_0002", "yo");
    expect(r1.seq).toBe(2);
    expect(r2.seq).toBe(3);
    const group = db.data(groupPath(gid));
    expect(group.seq).toBe(3);
    expect(group.lastMessageId).toBe(r2.messageId);
    expect(group.lastMessagePreview).toBe("yo");
    expect(db.data(memberPath(gid, owner)).readSeq).toBe(3);
    expect(db.data(threadPath(owner, gid)).readSeq).toBe(3);
  });

  it("clientMsgId 重送 deduped 零寫入不扣速率", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const dateKey = pmTaipeiDateKey(new Date());
    const { db, handler, gid } = await basicGroup({ owner, members: [friend] });
    const data = { action: "send", groupId: gid, body: "same", clientMsgId: "msg_same1" };
    const first = await handler(req(owner, data));
    const ratePath = `users/${owner}/pmMeta/rateLimit_${dateKey}`;
    expect(db.data(ratePath).groupSent).toBe(1);
    const sets = db.stats.txSets;
    const second = await handler(req(owner, data));
    expect(second.deduped).toBe(true);
    expect(second.messageId).toBe(first.messageId);
    expect(db.data(ratePath).groupSent).toBe(1);
    expect(db.stats.txSets).toBe(sets);
  });

  it("每日上限 resource-exhausted", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const dateKey = pmTaipeiDateKey(new Date());
    const extraSeed = {
      [`users/${owner}/pmMeta/rateLimit_${dateKey}`]: {
        dateKey,
        groupSent: 300,
        groupCreated: 0,
        groupAdded: 0,
        reactions: 0,
      },
    };
    const { handler, gid } = await basicGroup({ owner, members: [friend], extraSeed });
    await expect(sendMsg(handler, owner, gid, "msg_0001")).rejects.toMatchObject({
      code: "resource-exhausted",
      details: { code: "RATE_SEND" },
    });
  });

  it("身分改變時 member.siteRole 更新但 memberColors 不變", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const { db, handler, gid } = await basicGroup({ owner, members: [friend] });
    const oldColor = db.data(groupPath(gid)).memberColors[owner];
    await db.doc(`users/${owner}`).update({ role: "coach" });
    await sendMsg(handler, owner, gid, "msg_0001");
    expect(db.data(memberPath(gid, owner)).siteRole).toBe("coach");
    expect(db.data(groupPath(gid)).memberColors[owner]).toBe(oldColor);
  });
});

describe("併發 send", () => {
  it("兩個 send 同時呼叫，seq 不重複不跳號", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const { db, handler, gid } = await basicGroup({ owner, members: [friend] });
    const [r1, r2] = await Promise.all([
      sendMsg(handler, owner, gid, "msg_0001", "a"),
      sendMsg(handler, owner, gid, "msg_0002", "b"),
    ]);
    expect([r1.seq, r2.seq].sort((a, b) => a - b)).toEqual([2, 3]);
    expect(db.data(groupPath(gid)).seq).toBe(3);
    const texts = db.paths(`pmGroups/${gid}/messages/`)
      .map((p) => db.data(p))
      .filter((m) => m && m.type === "text");
    expect(new Set(texts.map((m) => m.seq)).size).toBe(2);
  });

  it("交易 ABORTED 一次後可重試成功", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const { db, handler, gid } = await basicGroup({ owner, members: [friend] });
    const commitsBefore = db.stats.commits;
    db.failCommits = 1;
    const res = await sendMsg(handler, owner, gid, "msg_0001");
    expect(res.seq).toBe(2);
    expect(db.stats.attempts).toBeGreaterThanOrEqual(2);
    expect(db.stats.commits - commitsBefore).toBe(1);
  });
});

describe("edit", () => {
  it("只有寄件人可編輯", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const { handler, gid } = await basicGroup({ owner, members: [friend] });
    const sent = await sendMsg(handler, owner, gid, "msg_0001", "a");
    await expect(handler(req(friend, {
      action: "edit",
      groupId: gid,
      messageId: sent.messageId,
      body: "b",
    }))).rejects.toMatchObject({ code: "permission-denied", details: { code: "NOT_SENDER" } });
  });

  it("有其他成員 readSeq >= msg.seq 時 failed-precondition", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const { handler, gid } = await basicGroup({ owner, members: [friend] });
    const sent = await sendMsg(handler, owner, gid, "msg_0001", "a");
    await markRead(handler, friend, gid, sent.seq);
    await expect(handler(req(owner, {
      action: "edit",
      groupId: gid,
      messageId: sent.messageId,
      body: "b",
    }))).rejects.toMatchObject({
      code: "failed-precondition",
      details: { code: "ALREADY_READ" },
    });
  });

  it("無人讀可改並寫 pmGroupAudit", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const { db, handler, pmWriteAuditLog, gid } = await basicGroup({ owner, members: [friend] });
    const sent = await sendMsg(handler, owner, gid, "msg_0001", "a");
    const res = await handler(req(owner, {
      action: "edit",
      groupId: gid,
      messageId: sent.messageId,
      body: "b",
    }));
    expect(res.status).toBe("edited");
    expect(db.data(messagePath(gid, sent.messageId)).body).toBe("b");
    const audit = db.data(`pmGroupAudit/${gid}/messages/${sent.messageId}`);
    expect(audit.editHistory).toHaveLength(1);
    expect(audit.editHistory[0].action).toBe("edit");
    expect(pmWriteAuditLog).toHaveBeenCalledWith("group_edit", expect.objectContaining({
      conversationId: gid,
      messageId: sent.messageId,
    }));
  });

  it("撤回後不可編輯", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const { handler, gid } = await basicGroup({ owner, members: [friend] });
    const sent = await sendMsg(handler, owner, gid, "msg_0001", "a");
    await handler(req(owner, {
      action: "recall",
      groupId: gid,
      messageId: sent.messageId,
    }));
    await expect(handler(req(owner, {
      action: "edit",
      groupId: gid,
      messageId: sent.messageId,
      body: "b",
    }))).rejects.toMatchObject({
      code: "failed-precondition",
      details: { code: "MESSAGE_RECALLED" },
    });
  });
});

describe("recall", () => {
  it("只有寄件人可撤回", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const { handler, gid } = await basicGroup({ owner, members: [friend] });
    const sent = await sendMsg(handler, owner, gid, "msg_0001", "a");
    await expect(handler(req(friend, {
      action: "recall",
      groupId: gid,
      messageId: sent.messageId,
    }))).rejects.toMatchObject({ code: "permission-denied", details: { code: "NOT_SENDER" } });
  });

  it("已讀仍可撤回（24h 內），body 清空、reactions 刪除、寫稽核", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const { db, handler, reactHandler, pmWriteAuditLog, gid } = await basicGroup({
      owner,
      members: [friend],
    });
    const sent = await sendMsg(handler, owner, gid, "msg_0001", "a");
    await react(reactHandler, owner, gid, sent.messageId, "like");
    await markRead(handler, friend, gid, sent.seq);
    const res = await handler(req(owner, {
      action: "recall",
      groupId: gid,
      messageId: sent.messageId,
    }));
    expect(res.status).toBe("recalled");
    const msg = db.data(messagePath(gid, sent.messageId));
    expect(msg.body).toBe("");
    expect(msg.status).toBe("recalled");
    expect(msg.reactions).toBeUndefined();
    const audit = db.data(`pmGroupAudit/${gid}/messages/${sent.messageId}`);
    expect(audit.editHistory.some((item) => item.action === "recall")).toBe(true);
    expect(pmWriteAuditLog).toHaveBeenCalledWith("group_recall", expect.objectContaining({
      conversationId: gid,
      messageId: sent.messageId,
    }));
  });

  it("超過 24h failed-precondition", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const { db, handler, gid } = await basicGroup({ owner, members: [friend] });
    const sent = await sendMsg(handler, owner, gid, "msg_0001", "a");
    const msg = db.data(messagePath(gid, sent.messageId));
    msg.createdAt = Timestamp.fromMillis(Date.now() - 25 * 60 * 60 * 1000);
    db.store.set(messagePath(gid, sent.messageId), msg);
    await expect(handler(req(owner, {
      action: "recall",
      groupId: gid,
      messageId: sent.messageId,
    }))).rejects.toMatchObject({
      code: "failed-precondition",
      details: { code: "RECALL_WINDOW" },
    });
  });
});

describe("markRead", () => {
  it("前進、回退 no-op 零寫入、超過 group.seq 被夾住", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const { db, handler, gid } = await basicGroup({ owner, members: [friend] });
    await sendMsg(handler, owner, gid, "msg_0001", "a");
    await sendMsg(handler, owner, gid, "msg_0002", "b");

    const forward = await markRead(handler, friend, gid, 2);
    expect(forward.readSeq).toBe(2);
    expect(db.data(memberPath(gid, friend)).readSeq).toBe(2);
    expect(db.data(threadPath(friend, gid)).readSeq).toBe(2);

    const sets = db.stats.txSets;
    const back = await markRead(handler, friend, gid, 1);
    expect(back.readSeq).toBe(1);
    expect(db.data(memberPath(gid, friend)).readSeq).toBe(2);
    expect(db.stats.txSets).toBe(sets);

    const capped = await markRead(handler, friend, gid, 999);
    expect(capped.readSeq).toBe(3);
    expect(db.data(memberPath(gid, friend)).readSeq).toBe(3);
  });
});

describe("群組表情", () => {
  it("設定、換一種、同一種再按取消、null 取消、結果不變零寫入", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const { db, handler, reactHandler, gid } = await basicGroup({ owner, members: [friend] });
    const sent = await sendMsg(handler, owner, gid, "msg_0001", "a");

    const r1 = await react(reactHandler, owner, gid, sent.messageId, "like");
    expect(r1.changed).toBe(true);
    expect(db.data(messagePath(gid, sent.messageId)).reactions[owner]).toBe("like");

    await react(reactHandler, owner, gid, sent.messageId, "fire");
    expect(db.data(messagePath(gid, sent.messageId)).reactions[owner]).toBe("fire");

    const r3 = await react(reactHandler, owner, gid, sent.messageId, "fire");
    expect(r3.reaction).toBe(null);
    expect(db.data(messagePath(gid, sent.messageId)).reactions[owner]).toBeUndefined();

    await react(reactHandler, owner, gid, sent.messageId, "like");
    await react(reactHandler, owner, gid, sent.messageId, null);
    expect(db.data(messagePath(gid, sent.messageId)).reactions[owner]).toBeUndefined();

    const sets = db.stats.txSets;
    const r5 = await react(reactHandler, owner, gid, sent.messageId, null);
    expect(r5.changed).toBe(false);
    expect(db.stats.txSets).toBe(sets);
  });

  it("加入前訊息 not-found", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const newcomer = uid(3);
    const { db, handler, reactHandler, gid } = await basicGroup({ owner, members: [friend] });
    const sent = await sendMsg(handler, owner, gid, "msg_0001", "a");
    db.store.set(`users/${newcomer}`, { name: "新手", role: "user" });
    const graphPath = `socialGraph/${owner}`;
    const graph = db.data(graphPath);
    graph.entries[newcomer] = { fr: true };
    db.store.set(graphPath, graph);
    await handler(req(owner, {
      action: "addMembers",
      groupId: gid,
      memberUids: [newcomer],
    }));
    await expect(react(reactHandler, newcomer, gid, sent.messageId, "like")).rejects.toMatchObject({
      code: "not-found",
      details: { code: "MESSAGE_NOT_FOUND" },
    });
  });

  it("系統訊息與撤回訊息 failed-precondition", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const { handler, reactHandler, gid } = await basicGroup({ owner, members: [friend] });
    const sysId = `pmgm_sys_${gid}_1`;
    await expect(react(reactHandler, owner, gid, sysId, "like")).rejects.toMatchObject({
      code: "failed-precondition",
      details: { code: "SYSTEM_MESSAGE" },
    });

    const sent = await sendMsg(handler, owner, gid, "msg_0001", "a");
    await handler(req(owner, { action: "recall", groupId: gid, messageId: sent.messageId }));
    await expect(react(reactHandler, owner, gid, sent.messageId, "like")).rejects.toMatchObject({
      code: "failed-precondition",
      details: { code: "MESSAGE_RECALLED" },
    });
  });

  it("非成員 permission-denied", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const outsider = uid(9);
    const { handler, reactHandler, gid } = await basicGroup({ owner, members: [friend] });
    const sent = await sendMsg(handler, owner, gid, "msg_0001", "a");
    await expect(react(reactHandler, outsider, gid, sent.messageId, "like")).rejects.toMatchObject({
      code: "permission-denied",
      details: { code: "NOT_MEMBER" },
    });
  });
});

describe("1:1 表情", () => {
  function seedPmThreads({ a, b, ownExists = true, peerExists = true, status = "active" }) {
    const cid = `pm_${[a, b].sort().join("_")}`;
    const seed = {
      [`users/${a}`]: { name: "A", role: "user" },
    };
    const msg = { status, reactions: {} };
    if (ownExists) seed[`users/${a}/pmThreads/${cid}/messages/m1`] = { ...msg };
    if (peerExists) seed[`users/${b}/pmThreads/${cid}/messages/m1`] = { ...msg };
    return { seed, cid };
  }

  it("兩份副本都更新且一致", async () => {
    const a = uid(10);
    const b = uid(11);
    const { seed, cid } = seedPmThreads({ a, b });
    const { db, reactHandler } = setup(seed);
    await react(reactHandler, a, cid, "m1", "like");
    const own = db.data(`users/${a}/pmThreads/${cid}/messages/m1`);
    const peer = db.data(`users/${b}/pmThreads/${cid}/messages/m1`);
    expect(own.reactions[a]).toBe("like");
    expect(peer.reactions[a]).toBe("like");
  });

  it("只有一份副本存在被拒", async () => {
    const a = uid(10);
    const b = uid(11);
    const { seed, cid } = seedPmThreads({ a, b, peerExists: false });
    const { reactHandler } = setup(seed);
    await expect(react(reactHandler, a, cid, "m1", "like")).rejects.toMatchObject({
      code: "not-found",
      details: { code: "MESSAGE_NOT_FOUND" },
    });
  });

  it("非參與者被拒", async () => {
    const a = uid(10);
    const b = uid(11);
    const outsider = uid(12);
    const { seed, cid } = seedPmThreads({ a, b });
    const { reactHandler } = setup(seed);
    await expect(react(reactHandler, outsider, cid, "m1", "like")).rejects.toMatchObject({
      code: "permission-denied",
    });
  });

  it("撤回訊息被拒", async () => {
    const a = uid(10);
    const b = uid(11);
    const { seed, cid } = seedPmThreads({ a, b, status: "recalled" });
    const { reactHandler } = setup(seed);
    await expect(react(reactHandler, a, cid, "m1", "like")).rejects.toMatchObject({
      code: "failed-precondition",
      details: { code: "MESSAGE_RECALLED" },
    });
  });
});

describe("rename", () => {
  it("只有 owner 可改名，並寫系統訊息", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const { db, handler, gid } = await basicGroup({ owner, members: [friend] });
    await expect(handler(req(friend, {
      action: "rename",
      groupId: gid,
      name: "成員改名",
    }))).rejects.toMatchObject({ code: "permission-denied", details: { code: "NOT_OWNER" } });

    const res = await handler(req(owner, { action: "rename", groupId: gid, name: "新群名" }));
    expect(res.ok).toBe(true);
    const group = db.data(groupPath(gid));
    expect(group.name).toBe("新群名");
    expect(group.seq).toBe(2);
    const sys = db.data(messagePath(gid, group.lastMessageId));
    expect(sys.type).toBe("system");
    expect(sys.systemAction).toBe("rename");
    expect(sys.preview).toContain("新群名");
  });
});

describe("addMembers", () => {
  it("只有 owner；已在群者 skipped、非好友整筆拒絕；新成員 joinedSeq 與新色號", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const friend2 = uid(3);
    const outsider = uid(4);
    const { db, handler, gid } = await basicGroup({ owner, members: [friend] });
    db.store.set(`users/${friend2}`, { name: "好友二", role: "user" });
    db.store.set(`users/${outsider}`, { name: "非好友", role: "user" });
    const graphPath = `socialGraph/${owner}`;
    const graph = db.data(graphPath);
    graph.entries[friend2] = { fr: true };
    db.store.set(graphPath, graph);

    await expect(handler(req(owner, {
      action: "addMembers",
      groupId: gid,
      memberUids: [friend, outsider, friend2],
    }))).rejects.toMatchObject({ code: "failed-precondition", details: { code: "CANNOT_JOIN" } });
    expect(db.data(memberPath(gid, friend2))).toBeUndefined();

    const res = await handler(req(owner, {
      action: "addMembers",
      groupId: gid,
      memberUids: [friend, friend2],
    }));
    expect(res.added).toEqual([friend2]);
    expect(res.skipped).toEqual([{ uid: friend, reason: "already-member" }]);
    const group = db.data(groupPath(gid));
    const member = db.data(memberPath(gid, friend2));
    expect(member.joinedSeq).toBe(group.seq);
    expect(db.data(threadPath(friend2, gid)).joinedSeq).toBe(group.seq);
    expect(group.memberColors[friend2]).toBeDefined();
    expect(group.memberColors[friend2]).not.toBe(group.memberColors[owner]);
  });

  it("人數上限 failed-precondition", async () => {
    const owner = uid(1);
    const friends = Array.from({ length: 19 }, (_, i) => uid(10 + i));
    const newcomer = uid(40);
    const seed = seedGroupBase({ owner, members: friends });
    seed[`users/${newcomer}`] = { name: "新好友", role: "user" };
    seed[`socialGraph/${owner}`].entries[newcomer] = { fr: true };
    const { handler } = setup(seed);
    const gid = await createGroup(handler, owner, friends);
    await expect(handler(req(owner, {
      action: "addMembers",
      groupId: gid,
      memberUids: [newcomer],
    }))).rejects.toMatchObject({
      code: "failed-precondition",
      details: { code: "GROUP_FULL" },
    });
  });
});

describe("leave", () => {
  it("一般成員退出後 member/thread 刪除、色號進 freedColors、系統訊息", async () => {
    const owner = uid(1);
    const m1 = uid(2);
    const m2 = uid(3);
    const { db, handler, gid } = await basicGroup({ owner, members: [m1, m2] });
    const oldColor = db.data(groupPath(gid)).memberColors[m1];
    const res = await handler(req(m1, { action: "leave", groupId: gid }));
    expect(res.ownerTransferredTo).toBeNull();
    const group = db.data(groupPath(gid));
    expect(group.memberUids).not.toContain(m1);
    expect(group.memberColors[m1]).toBeUndefined();
    expect(group.freedColors).toContain(oldColor);
    expect(db.data(memberPath(gid, m1))).toBeUndefined();
    expect(db.data(threadPath(m1, gid))).toBeUndefined();
    const sys = db.data(messagePath(gid, group.lastMessageId));
    expect(sys.systemAction).toBe("leave");
  });

  it("owner 退出移交最早加入者", async () => {
    const owner = uid(1);
    const m1 = uid(2);
    const m2 = uid(3);
    const { db, handler, gid } = await basicGroup({ owner, members: [m1, m2] });
    const res = await handler(req(owner, { action: "leave", groupId: gid }));
    expect([m1, m2]).toContain(res.ownerTransferredTo);
    const group = db.data(groupPath(gid));
    expect(group.ownerUid).toBe(res.ownerTransferredTo);
    expect(group.ownerUid).not.toBe(owner);
    expect(db.data(memberPath(gid, res.ownerTransferredTo)).role).toBe("owner");
    const sys = db.data(messagePath(gid, group.lastMessageId));
    expect(sys.systemAction).toBe("owner_transfer");
  });

  it("最後一人退出等同 delete", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const { db, handler, gid } = await basicGroup({ owner, members: [friend] });
    await handler(req(friend, { action: "leave", groupId: gid }));
    const res = await handler(req(owner, { action: "leave", groupId: gid }));
    expect(res.deleted).toBe(true);
    const group = db.data(groupPath(gid));
    expect(group.status).toBe("deleted");
    expect(group.memberUids).toEqual([]);
    expect(group.purgeAfter).toBeDefined();
    expect(db.data(memberPath(gid, owner))).toBeUndefined();
    expect(db.data(threadPath(owner, gid))).toBeUndefined();
  });
});

describe("delete", () => {
  it("只有 owner；刪除狀態、清空成員、purgeAfter、刪 member/thread、groupCount 遞減；之後 send 被拒", async () => {
    const owner = uid(1);
    const friend = uid(2);
    const { db, handler, gid } = await basicGroup({ owner, members: [friend] });
    await expect(handler(req(friend, { action: "delete", groupId: gid }))).rejects.toMatchObject({
      code: "permission-denied",
      details: { code: "NOT_OWNER" },
    });

    const res = await handler(req(owner, { action: "delete", groupId: gid }));
    expect(res.deleted).toBe(true);
    const group = db.data(groupPath(gid));
    expect(group.status).toBe("deleted");
    expect(group.memberUids).toEqual([]);
    expect(group.memberCount).toBe(0);
    expect(group.purgeAfter).toBeDefined();
    expect(db.paths(`pmGroups/${gid}/members/`)).toHaveLength(0);
    expect(db.data(threadPath(owner, gid))).toBeUndefined();
    expect(db.data(threadPath(friend, gid))).toBeUndefined();
    expect(db.data(statePath(owner)).groupCount).toBe(0);
    expect(db.data(statePath(friend)).groupCount).toBe(0);

    await expect(sendMsg(handler, owner, gid, "msg_0001")).rejects.toMatchObject({
      code: "failed-precondition",
      details: { code: "GROUP_UNAVAILABLE" },
    });
  });
});

describe("purgeDeletedPmGroups", () => {
  it("只處理 purgeAfter <= now，遵守 limit", async () => {
    const now = Timestamp.fromMillis(Date.now());
    const seed = {
      "pmGroups/g1": { purgeAfter: Timestamp.fromMillis(now.toMillis() - 1000) },
      "pmGroups/g2": { purgeAfter: Timestamp.fromMillis(now.toMillis() - 2000) },
      "pmGroups/g3": { purgeAfter: Timestamp.fromMillis(now.toMillis() + 1000) },
    };
    const db = new FakeDb(seed);
    const logger = { error: jest.fn() };
    const res = await pmGroup.purgeDeletedPmGroups({ db, now, limit: 2, logger });
    expect(res).toMatchObject({ purged: 2, failed: 0 });
    expect(db.data("pmGroups/g3")).toBeDefined();
    expect(db.paths("pmGroups/").filter((p) => p === "pmGroups/g1" || p === "pmGroups/g2")).toHaveLength(0);
  });

  it("recursiveDelete 失敗時記 log 並計入 failed", async () => {
    const now = Timestamp.fromMillis(Date.now());
    const seed = {
      "pmGroups/g1": { purgeAfter: Timestamp.fromMillis(now.toMillis() - 1000) },
      "pmGroups/g2": { purgeAfter: Timestamp.fromMillis(now.toMillis() - 2000) },
      "pmGroups/g3": { purgeAfter: Timestamp.fromMillis(now.toMillis() - 3000) },
    };
    const db = new FakeDb(seed);
    const original = db.recursiveDelete.bind(db);
    db.recursiveDelete = async (ref) => {
      if (ref.path === "pmGroups/g1") throw new Error("boom");
      return original(ref);
    };
    const logger = { error: jest.fn() };
    const res = await pmGroup.purgeDeletedPmGroups({ db, now, limit: 3, logger });
    expect(res.purged).toBe(2);
    expect(res.failed).toBe(1);
    expect(logger.error).toHaveBeenCalledWith(
      "[pmGroupPurge] delete failed",
      expect.objectContaining({ gidHash: expect.stringMatching(/^[0-9a-f]{12}$/) }),
    );
    const fields = logger.error.mock.calls[0][1];
    expect(fields.gidHash).not.toContain("g1");
  });
});

describe("錯誤去識別化", () => {
  it("格式錯誤的 uid 回 invalid-argument（G3），logger 只記 warn 且不含明文 uid", async () => {
    const owner = uid(1);
    const { handler, logger } = setup({});
    await expect(handler(req(owner, {
      action: "create",
      name: "x",
      memberUids: ["bad"],
      clientOpId: "op_00001",
    }))).rejects.toMatchObject({ code: "invalid-argument" });
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();
    const fields = logger.warn.mock.calls[0][1];
    expect(fields.uid).not.toBe(owner);
    expect(fields.uid).toMatch(/^[0-9a-f]{12}$/);
    expect(fields.error).toContain("invalid uid");
  });
});
