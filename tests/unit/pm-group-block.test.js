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
      message: "無法加入",
      details: { code: "CANNOT_JOIN" },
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
  test("與擁有者任一方向封鎖整筆回 CANNOT_JOIN，與非好友相同", async () => {
    const owner = uid(1);
    const existing = uid(2);
    const b = uid(3);
    const c = uid(4);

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
    const nonFriendErr = await captureError(nonFriendCtx.handler(req(owner, {
      action: "addMembers",
      groupId: nonFriendGid,
      memberUids: [b, c],
    })));
    expect(nonFriendErr).toEqual({ code: "failed-precondition", message: "無法加入", details: { code: "CANNOT_JOIN" } });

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
      const { handler, db } = setup(seed);
      const gid = await createGroup(handler, owner, [existing], { clientOpId: "op_add10000" });
      const err = await captureError(handler(req(owner, {
        action: "addMembers",
        groupId: gid,
        memberUids: [b, c],
      })));

      expect(err).toEqual(nonFriendErr);
      expect(db.data(groupPath(gid)).memberUids).toEqual([owner, existing]);
    }
  });
});

describe("群組成員彼此封鎖檢查（3b3c 方案 A）", () => {
  const CANNOT_JOIN = {
    code: "failed-precondition",
    message: "無法加入",
    details: { code: "CANNOT_JOIN" },
  };
  const edge = (blocker, blocked) => ({ blockerUid: blocker, blockedUid: blocked, createdAt: 0 });
  const mentionsAnyUid = (err, uids) => uids.some((u) => JSON.stringify(err).includes(u));

  test.each([["b 封鎖 c", "b-c"], ["c 封鎖 b", "c-b"]])(
    "create：受邀者彼此封鎖（%s）整筆拒絕、訊息不帶任何人、不寫入",
    async (_label, direction) => {
      const owner = uid(1);
      const b = uid(2);
      const c = uid(3);
      const d = uid(4);
      const seed = seedGroupBase({ owner, members: [b, c, d] });
      const [blocker, blocked] = direction === "b-c" ? [b, c] : [c, b];
      seed[`blockEdges/${blocker}__${blocked}`] = edge(blocker, blocked);
      const { handler, db } = setup(seed);
      const error = await captureError(createGroup(handler, owner, [b, c, d]));
      expect(error).toEqual(CANNOT_JOIN);
      expect(mentionsAnyUid(error, [owner, b, c, d])).toBe(false);
      expect(db.paths("pmGroups/")).toEqual([]);
      // 只多一筆拒絕計數（§3.1870），沒有其他寫入。
      const rateKey = `users/${owner}/pmMeta/rateLimit_${pmTaipeiDateKey(new Date())}`;
      expect(db.paths(`users/${owner}/pmMeta/`)).toEqual([rateKey]);
      expect(db.data(rateKey).groupRejected).toBe(1);
    }
  );

  test("create：非好友、與建立者封鎖、找不到、停權、對方群組數已滿、受邀者彼此封鎖，六種拒絕完全相同", async () => {
    const owner = uid(1);
    const b = uid(2);
    const c = uid(3);
    const cases = {
      notFriend: (s) => { delete s[`socialGraph/${owner}`].entries[c]; },
      ownerBlock: (s) => { s[`blockEdges/${c}__${owner}`] = edge(c, owner); },
      notFound: (s) => { delete s[`users/${c}`]; },
      peerLimit: (s) => { s[`users/${c}/pmMeta/state`] = { groupCount: 50 }; },
      restricted: (s) => { s[`users/${c}`] = { ...s[`users/${c}`], isRestricted: true }; },
      peerBlock: (s) => { s[`blockEdges/${b}__${c}`] = edge(b, c); },
    };
    const errors = [];
    for (const mutate of Object.values(cases)) {
      const seed = seedGroupBase({ owner, members: [b, c] });
      mutate(seed);
      const { handler, db } = setup(seed);
      errors.push(await captureError(createGroup(handler, owner, [b, c])));
      expect(db.paths("pmGroups/")).toEqual([]);
    }
    for (const err of errors) expect(err).toEqual(CANNOT_JOIN);
  });

  test("create：受邀者之間沒有封鎖照常建立；邊一次讀完", async () => {
    const owner = uid(1);
    const members = [uid(2), uid(3), uid(4)];
    const { handler, db } = setup(seedGroupBase({ owner, members }));
    const readPaths = recordTxReadPaths(db);
    const gid = await createGroup(handler, owner, members);
    expect(db.data(groupPath(gid)).memberUids).toEqual([owner, ...members]);
    // 擁有者×3 各 2 筆＋受邀者兩兩 3 對各 2 筆
    expect(readPaths.filter((p) => p.startsWith("blockEdges/"))).toHaveLength(12);
  });

  test("create：受邀者之間有邊但 blockEnforcement=false 照常建立且不讀邊", async () => {
    const owner = uid(1);
    const b = uid(2);
    const c = uid(3);
    const seed = seedGroupBase({ owner, members: [b, c] });
    seed["moderationConfig/runtime"] = { blockEnforcement: false };
    seed[`blockEdges/${b}__${c}`] = edge(b, c);
    const { handler, db } = setup(seed);
    const readPaths = recordTxReadPaths(db);
    const gid = await createGroup(handler, owner, [b, c]);
    expect(db.data(groupPath(gid)).memberUids).toEqual([owner, b, c]);
    expect(readPaths.some((p) => p.startsWith("blockEdges/"))).toBe(false);
  });

  async function groupWithExisting(existing, invitees) {
    const owner = uid(1);
    const seed = seedGroupBase({ owner, members: existing, friends: [...existing, ...invitees] });
    for (const u of invitees) seed[`users/${u}`] = { name: `N_${u.slice(1, 5)}`, role: "user" };
    const ctx = setup(seed);
    const gid = await createGroup(ctx.handler, owner, existing, { clientOpId: "op_grp00001" });
    return { ...ctx, owner, gid };
  }

  test.each([["既有成員封鎖新成員", "e-b"], ["新成員封鎖既有成員", "b-e"]])(
    "addMembers：新成員與既有成員有封鎖（%s）整筆拒絕、群組不變",
    async (_label, direction) => {
      const e = uid(2);
      const b = uid(3);
      const c = uid(4);
      const { handler, db, owner, gid } = await groupWithExisting([e], [b, c]);
      const [blocker, blocked] = direction === "e-b" ? [e, b] : [b, e];
      db.store.set(`blockEdges/${blocker}__${blocked}`, edge(blocker, blocked));
      const before = db.data(groupPath(gid));
      const error = await captureError(handler(req(owner, { action: "addMembers", groupId: gid, memberUids: [b, c] })));
      expect(error).toEqual(CANNOT_JOIN);
      expect(mentionsAnyUid(error, [owner, e, b, c])).toBe(false);
      expect(db.data(groupPath(gid))).toEqual(before);
      expect(db.data(`pmGroups/${gid}/members/${b}`)).toBeUndefined();
      expect(db.data(`pmGroups/${gid}/members/${c}`)).toBeUndefined();
    }
  );

  test("addMembers：非好友、與擁有者封鎖、找不到、停權、對方群組數已滿、與既有成員封鎖，六種拒絕完全相同且群組不變", async () => {
    const e = uid(2);
    const b = uid(3);
    const cases = {
      notFriend: (db, owner) => {
        const g = db.data(`socialGraph/${owner}`);
        delete g.entries[b];
        db.store.set(`socialGraph/${owner}`, g);
      },
      ownerBlock: (db, owner) => db.store.set(`blockEdges/${b}__${owner}`, edge(b, owner)),
      notFound: (db) => db.store.delete(`users/${b}`),
      peerLimit: (db) => db.store.set(`users/${b}/pmMeta/state`, { groupCount: 50 }),
      restricted: (db) => db.store.set(`users/${b}`, { ...db.data(`users/${b}`), isRestricted: true }),
      memberBlock: (db) => db.store.set(`blockEdges/${e}__${b}`, edge(e, b)),
    };
    for (const mutate of Object.values(cases)) {
      const { handler, db, owner, gid } = await groupWithExisting([e], [b]);
      mutate(db, owner);
      const before = db.data(groupPath(gid));
      const err = await captureError(handler(req(owner, { action: "addMembers", groupId: gid, memberUids: [b] })));
      expect(err).toEqual(CANNOT_JOIN);
      expect(db.data(groupPath(gid))).toEqual(before);
    }
  });

  test("addMembers：一次加入的新成員彼此封鎖整筆拒絕", async () => {
    const e = uid(2);
    const b = uid(3);
    const c = uid(4);
    const { handler, db, owner, gid } = await groupWithExisting([e], [b, c]);
    db.store.set(`blockEdges/${c}__${b}`, edge(c, b));
    const error = await captureError(handler(req(owner, { action: "addMembers", groupId: gid, memberUids: [b, c] })));
    expect(error).toEqual(CANNOT_JOIN);
    expect(db.data(groupPath(gid)).memberUids).toEqual([owner, e]);
  });

  test("addMembers：只有既有成員彼此有封鎖時不影響加人，且不重查既有成員之間", async () => {
    const e1 = uid(2);
    const e2 = uid(3);
    const b = uid(4);
    const { handler, db, owner, gid } = await groupWithExisting([e1, e2], [b]);
    db.store.set(`blockEdges/${e1}__${e2}`, edge(e1, e2));
    const readPaths = recordTxReadPaths(db);
    const res = await handler(req(owner, { action: "addMembers", groupId: gid, memberUids: [b] }));
    expect(res.added).toEqual([b]);
    expect(db.data(groupPath(gid)).memberUids).toEqual([owner, e1, e2, b]);
    expect(readPaths).not.toContain(`blockEdges/${e1}__${e2}`);
    expect(readPaths).not.toContain(`blockEdges/${e2}__${e1}`);
  });
});

describe("CANNOT_JOIN 每日次數上限（3b3c §3.1870）", () => {
  const rateKey = (u) => `users/${u}/pmMeta/rateLimit_${pmTaipeiDateKey(new Date())}`;
  const edge = (blocker, blocked) => ({ blockerUid: blocker, blockedUid: blocked, createdAt: 0 });

  test("前 20 次回 CANNOT_JOIN 並計數；第 21 次起建群與加人都回 RATE 錯誤（即使本來會成功）", async () => {
    const owner = uid(1);
    const b = uid(2);
    const c = uid(3);
    const d = uid(4);
    const seed = seedGroupBase({ owner, members: [b, c, d] });
    seed[`blockEdges/${b}__${c}`] = edge(b, c);
    const { handler, db } = setup(seed);
    const gid = await createGroup(handler, owner, [d], { clientOpId: "op_ok000001" });
    for (let i = 1; i <= 20; i += 1) {
      const err = await captureError(createGroup(handler, owner, [b, c], { clientOpId: clientId("op_rj", i) }));
      expect(err.details).toEqual({ code: "CANNOT_JOIN" });
      expect(db.data(rateKey(owner)).groupRejected).toBe(i);
    }
    const create21 = await captureError(createGroup(handler, owner, [b], { clientOpId: "op_ok000002" }));
    expect(create21.code).toBe("resource-exhausted");
    expect(create21.details).toEqual({ code: "RATE_CREATE" });
    const add21 = await captureError(handler(req(owner, { action: "addMembers", groupId: gid, memberUids: [b] })));
    expect(add21.code).toBe("resource-exhausted");
    expect(add21.details).toEqual({ code: "RATE_ADD" });
    expect(db.data(rateKey(owner)).groupRejected).toBe(20);
    expect(db.data(rateKey(owner)).groupCreated).toBe(1);
    expect(db.data(groupPath(gid)).memberUids).toEqual([owner, d]);
  });

  test("成功的建群與加人不計入拒絕次數", async () => {
    const owner = uid(1);
    const b = uid(2);
    const c = uid(3);
    const seed = seedGroupBase({ owner, members: [b, c] });
    const { handler, db } = setup(seed);
    const gid = await createGroup(handler, owner, [b]);
    await handler(req(owner, { action: "addMembers", groupId: gid, memberUids: [c] }));
    const rate = db.data(rateKey(owner));
    expect(rate.groupCreated).toBe(1);
    expect(rate.groupAdded).toBe(1);
    expect(rate.groupRejected).toBeUndefined();
  });

  test("其他錯誤（例如人數上限）不計入拒絕次數", async () => {
    const owner = uid(1);
    const many = [];
    for (let i = 0; i < 20; i += 1) many.push(uid(10 + i));
    const { handler, db } = setup(seedGroupBase({ owner, members: many }));
    const err = await captureError(createGroup(handler, owner, many));
    expect(err.details).toEqual({ code: "GROUP_FULL" });
    expect(db.data(rateKey(owner))).toBeUndefined();
  });

  test("計數寫入失敗仍回 CANNOT_JOIN，只記一筆警告", async () => {
    const owner = uid(1);
    const b = uid(2);
    const c = uid(3);
    const seed = seedGroupBase({ owner, members: [b, c] });
    seed[`blockEdges/${c}__${b}`] = edge(c, b);
    const { handler, db, logger } = setup(seed);
    const proto = Object.getPrototypeOf(db.doc(rateKey(owner)));
    const spy = jest.spyOn(proto, "set").mockRejectedValueOnce(new Error("write down"));
    try {
      const err = await captureError(createGroup(handler, owner, [b, c]));
      expect(err).toEqual({ code: "failed-precondition", message: "無法加入", details: { code: "CANNOT_JOIN" } });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith("[pmGroupAction] reject count failed", expect.any(Object));
      expect(db.data(rateKey(owner))).toBeUndefined();
    } finally {
      spy.mockRestore();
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
