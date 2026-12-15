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
    80
  );
}

function pmPictureUrl(userData) {
  return pmString(
    userData && (userData.pictureUrl || userData.photoURL || userData.avatar),
    500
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
  for (const userUid of allUsers) {
    seed[`users/${userUid}`] = {
      name: `N_${userUid.slice(1, 5)}`,
      role: userRoles[userUid] || "user",
    };
  }
  for (const userUid of restricted) {
    seed[`users/${userUid}`] = {
      ...(seed[`users/${userUid}`] || {}),
      isRestricted: true,
    };
  }
  const friendList = friends === undefined ? members : friends;
  seed[`socialGraph/${owner}`] = {
    entries: Object.fromEntries(friendList.map((userUid) => [userUid, { fr: true }])),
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

function react(reactHandler, callerUid, conversationId, messageId, reaction) {
  return reactHandler(req(callerUid, { conversationId, messageId, reaction }));
}

function groupPath(gid) {
  return `pmGroups/${gid}`;
}

function messagePath(gid, messageId) {
  return `pmGroups/${gid}/messages/${messageId}`;
}

function pmThreadMessagePath(userUid, cid, messageId) {
  return `users/${userUid}/pmThreads/${cid}/messages/${messageId}`;
}

function seedPmThreads({ a, b }) {
  const cid = `pm_${[a, b].sort().join("_")}`;
  const seed = {
    [`users/${a}`]: { name: "A", role: "user" },
  };
  seed[pmThreadMessagePath(a, cid, "m1")] = { status: "active", reactions: {} };
  seed[pmThreadMessagePath(b, cid, "m1")] = { status: "active", reactions: {} };
  return { seed, cid };
}

async function captureError(promise) {
  let error = null;
  try {
    await promise;
  } catch (err) {
    error = err;
  }
  if (!error) throw new Error("預期呼叫失敗但成功了");
  return {
    code: error.code,
    message: error.message,
    details: error.details,
  };
}

function recordTxReadPaths(db) {
  const paths = [];
  const originalRunTransaction = db.runTransaction.bind(db);
  db.runTransaction = async (callback) => originalRunTransaction(async (tx) => {
    const wrapped = Object.create(tx);
    wrapped.get = async (ref) => {
      paths.push(ref.path);
      return tx.get(ref);
    };
    wrapped.getAll = async (...refs) => {
      refs.forEach((ref) => paths.push(ref.path));
      return tx.getAll(...refs);
    };
    return callback(wrapped);
  });
  return paths;
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe("create 封鎖檢查", () => {
  test("任一方向封鎖都視為非好友，且不建立群組", async () => {
    const owner = uid(1);
    const b = uid(2);
    const c = uid(3);
    const expected = {
      code: "failed-precondition",
      message: "只能邀請好友",
      details: { code: "NOT_FRIEND" },
    };

    const nonFriendCtx = setup(seedGroupBase({ owner, members: [b], friends: [] }));
    const nonFriendError = await captureError(
      createGroup(nonFriendCtx.handler, owner, [b], { clientOpId: "op_00001" })
    );
    expect(nonFriendError).toEqual(expected);

    for (const direction of ["owner-block-b", "b-block-owner"]) {
      const seed = seedGroupBase({ owner, members: [b, c] });
      const blocker = direction === "owner-block-b" ? owner : b;
      const blocked = direction === "owner-block-b" ? b : owner;
      seed[`blockEdges/${blocker}__${blocked}`] = {
        blockerUid: blocker,
        blockedUid: blocked,
        createdAt: 0,
      };
      const { handler, db } = setup(seed);
      const error = await captureError(
        createGroup(handler, owner, [b, c], { clientOpId: "op_00001" })
      );
      expect(error).toEqual(expected);
      expect(error).toEqual(nonFriendError);
      expect(db.paths("pmGroups/")).toEqual([]);
    }
  });

  test("blockEnforcement=false 時有邊仍可建立，且不讀邊", async () => {
    const owner = uid(1);
    const b = uid(2);
    const seed = seedGroupBase({ owner, members: [b] });
    seed["moderationConfig/runtime"] = { blockEnforcement: false };
    seed[`blockEdges/${owner}__${b}`] = {
      blockerUid: owner,
      blockedUid: b,
      createdAt: 0,
    };
    const { handler, db } = setup(seed);
    const readPaths = recordTxReadPaths(db);

    const gid = await createGroup(handler, owner, [b], { clientOpId: "op_00001" });
    expect(gid).toMatch(/^pmg_/);
    expect(db.data(groupPath(gid))).toBeDefined();
    expect(readPaths.some((pathValue) => pathValue.startsWith("blockEdges/"))).toBe(false);
  });

  test("邀請 2 位好友且無邊時 moderationConfig/runtime 只讀一次", async () => {
    const owner = uid(1);
    const b = uid(2);
    const c = uid(3);
    const { handler, db } = setup(seedGroupBase({ owner, members: [b, c] }));
    const readPaths = recordTxReadPaths(db);

    const gid = await createGroup(handler, owner, [b, c], { clientOpId: "op_00002" });
    expect(gid).toMatch(/^pmg_/);
    expect(readPaths.filter((pathValue) => pathValue === "moderationConfig/runtime"))
      .toHaveLength(1);
  });
});

describe("addMembers 封鎖檢查", () => {
  test("封鎖任一方向 skipped not-friend，與非好友相同", async () => {
    const owner = uid(1);
    const existing = uid(2);
    const b = uid(3);
    const c = uid(4);
    const expectedSkip = { uid: b, reason: "not-friend" };

    const nonFriendSeed = seedGroupBase({
      owner,
      members: [existing],
      friends: [existing, c],
    });
    nonFriendSeed[`users/${b}`] = { name: "B", role: "user" };
    nonFriendSeed[`users/${c}`] = { name: "C", role: "user" };
    const nonFriendCtx = setup(nonFriendSeed);
    const nonFriendGid = await createGroup(
      nonFriendCtx.handler,
      owner,
      [existing],
      { clientOpId: "op_add00000" }
    );
    const nonFriendRes = await nonFriendCtx.handler(req(owner, {
      action: "addMembers",
      groupId: nonFriendGid,
      memberUids: [b, c],
    }));
    expect(nonFriendRes.added).toEqual([c]);
    expect(nonFriendRes.skipped).toEqual([expectedSkip]);

    for (const direction of ["owner-block-b", "b-block-owner"]) {
      const seed = seedGroupBase({
        owner,
        members: [existing],
        friends: [existing, b, c],
      });
      seed[`users/${b}`] = { name: "B", role: "user" };
      seed[`users/${c}`] = { name: "C", role: "user" };
      const blocker = direction === "owner-block-b" ? owner : b;
      const blocked = direction === "owner-block-b" ? b : owner;
      seed[`blockEdges/${blocker}__${blocked}`] = {
        blockerUid: blocker,
        blockedUid: blocked,
        createdAt: 0,
      };
      const { handler } = setup(seed);
      const gid = await createGroup(handler, owner, [existing], { clientOpId: "op_add10000" });
      const res = await handler(req(owner, {
        action: "addMembers",
        groupId: gid,
        memberUids: [b, c],
      }));

      expect(res.added).toEqual([c]);
      expect(res.skipped).toEqual([expectedSkip]);
      expect(res.skipped[0]).toEqual(nonFriendRes.skipped[0]);
    }
  });
});

describe("reactPrivateMessage 一對一封鎖檢查", () => {
  test.each([
    ["a 封鎖 b", "a-block-b"],
    ["b 封鎖 a", "b-block-a"],
  ])("任一方向封鎖被拒且不寫入（%s）", async (_label, direction) => {
    const a = uid(10);
    const b = uid(11);
    const { seed, cid } = seedPmThreads({ a, b });
    const blocker = direction === "a-block-b" ? a : b;
    const blocked = direction === "a-block-b" ? b : a;
    seed[`blockEdges/${blocker}__${blocked}`] = {
      blockerUid: blocker,
      blockedUid: blocked,
      createdAt: 0,
    };

    const { db, reactHandler } = setup(seed);
    const ownPath = pmThreadMessagePath(a, cid, "m1");
    const peerPath = pmThreadMessagePath(b, cid, "m1");
    const ownBefore = db.data(ownPath);
    const peerBefore = db.data(peerPath);

    const error = await captureError(react(reactHandler, a, cid, "m1", "like"));
    expect(error).toEqual({
      code: "permission-denied",
      message: "pm permission denied",
      details: undefined,
    });
    expect(db.data(ownPath)).toEqual(ownBefore);
    expect(db.data(peerPath)).toEqual(peerBefore);
    expect(db.paths(`users/${a}/pmMeta/`)).toEqual([]);
    expect(db.data(`users/${a}/pmMeta/rateLimit_${pmTaipeiDateKey(new Date())}`)).toBeUndefined();
  });

  test("blockEnforcement=false 時有邊仍成功", async () => {
    const a = uid(10);
    const b = uid(11);
    const { seed, cid } = seedPmThreads({ a, b });
    seed["moderationConfig/runtime"] = { blockEnforcement: false };
    seed[`blockEdges/${a}__${b}`] = {
      blockerUid: a,
      blockedUid: b,
      createdAt: 0,
    };
    const { db, reactHandler } = setup(seed);
    const dateKey = pmTaipeiDateKey(new Date());

    const result = await react(reactHandler, a, cid, "m1", "like");
    expect(result).toMatchObject({
      ok: true,
      changed: true,
      reaction: "like",
    });
    expect(db.data(pmThreadMessagePath(a, cid, "m1")).reactions[a]).toBe("like");
    expect(db.data(pmThreadMessagePath(b, cid, "m1")).reactions[a]).toBe("like");
    expect(db.data(`users/${a}/pmMeta/rateLimit_${dateKey}`).reactions).toBe(1);
  });

  test("沒有邊時照常成功", async () => {
    const a = uid(10);
    const b = uid(11);
    const { seed, cid } = seedPmThreads({ a, b });
    const { db, reactHandler } = setup(seed);
    const dateKey = pmTaipeiDateKey(new Date());

    const result = await react(reactHandler, a, cid, "m1", "like");
    expect(result).toMatchObject({
      ok: true,
      changed: true,
      reaction: "like",
    });
    expect(db.data(pmThreadMessagePath(a, cid, "m1")).reactions[a]).toBe("like");
    expect(db.data(pmThreadMessagePath(b, cid, "m1")).reactions[a]).toBe("like");
    expect(db.data(`users/${a}/pmMeta/rateLimit_${dateKey}`).reactions).toBe(1);
  });
});

test("群組表情不受成員封鎖邊影響", async () => {
  const owner = uid(1);
  const friend = uid(2);
  const { db, handler, reactHandler, gid } = await basicGroup({
    owner,
    members: [friend],
  });
  const sent = await sendMsg(handler, owner, gid, "msg_0001", "a");

  db.store.set(`blockEdges/${owner}__${friend}`, {
    blockerUid: owner,
    blockedUid: friend,
    createdAt: 0,
  });

  const result = await react(reactHandler, friend, gid, sent.messageId, "like");
  expect(result).toMatchObject({
    ok: true,
    changed: true,
    reaction: "like",
  });
  expect(db.data(messagePath(gid, sent.messageId)).reactions[friend]).toBe("like");
});
