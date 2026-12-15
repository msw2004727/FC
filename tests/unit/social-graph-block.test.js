"use strict";

// socialAction 3c 封鎖相關行為測試。

const { FakeDb, FieldValue, Timestamp, FakeHttpsError } = require("./social-graph-fake-db");
const {
  createSocialActionHandler,
  SOCIAL_RATE_MINUTE_OPS,
  _resetPerfStateForTest,
} = require("../../functions/social-graph");

const A = "U" + "a".repeat(32);
const B = "U" + "b".repeat(32);
const C = "U" + "c".repeat(32);
// 2026-12-08 10:00 台北
const NOW = Date.UTC(2026, 11, 8, 2, 0, 0);

const silentLogger = () => {
  const calls = { info: [], warn: [], error: [] };
  return {
    calls,
    info: (...a) => calls.info.push(a),
    warn: (...a) => calls.warn.push(a),
    error: (...a) => calls.error.push(a),
  };
};

function profile(name, extra = {}) {
  return { displayName: name, pictureUrl: `https://img.example/${name}.png`, role: "user", ...extra };
}

function setup(seed = {}, opts = {}) {
  const db = new FakeDb({
    [`users/${A}`]: profile("阿明"),
    [`users/${B}`]: profile("小美"),
    [`users/${C}`]: profile("阿凱"),
    ...seed,
  });
  const logger = silentLogger();
  let clock = opts.now ?? NOW;
  let seq = 0;
  const handler = createSocialActionHandler({
    db, FieldValue, Timestamp, HttpsError: FakeHttpsError, logger,
    now: () => clock,
    newInboxId: () => `frq_test${String(++seq).padStart(18, "0")}`,
  });
  const call = (caller, data) => handler({ auth: caller ? { uid: caller } : null, data });
  return {
    db, logger, call,
    setNow: (ms) => { clock = ms; },
    graph: (u) => db.data(`socialGraph/${u}`),
    req: (from, to) => db.data(`friendRequests/${from}__${to}`),
    inbox: (u, id) => db.data(`users/${u}/inbox/${id}`),
    inboxIds: (u) => db.paths(`users/${u}/inbox/`).map((p) => p.split("/").pop()),
    blockList: (u) => db.data(`users/${u}/pmMeta/blocks`),
    edge: (blocker, blocked) => db.data(`blockEdges/${blocker}__${blocked}`),
  };
}

async function expectCode(promise, httpsCode, code) {
  await expect(promise).rejects.toMatchObject({ code: httpsCode, details: { code } });
}

async function captureError(promise) {
  try {
    await promise;
    throw new Error("預期 promise 應該 reject，但成功了");
  } catch (err) {
    return err;
  }
}

beforeEach(() => _resetPerfStateForTest());

describe("block 基本行為", () => {
  test("好友後 A block B：邊、名單、雙邊 graph、avatars 都更新", async () => {
    const env = setup();
    await env.call(A, { action: "request", peerUid: B });
    await env.call(B, { action: "accept", peerUid: A });
    // 兩位都已互相好友，avatar 對應都已寫入
    expect(env.graph(A).entries[B]).toMatchObject({ f: true, fr: true });
    expect(env.graph(B).entries[A]).toMatchObject({ f: true, fr: true });

    const res = await env.call(A, { action: "block", peerUid: B });
    expect(res).toEqual({ ok: true, entry: null, pendingOut: false, pendingIn: false, counts: { following: 0, friends: 0 }, blocked: true, blockCount: 1 });

    expect(env.edge(A, B)).toEqual({ blockerUid: A, blockedUid: B, createdAt: NOW });
    const list = env.blockList(A);
    expect(list.list[B]).toEqual({ n: "小美", p: "https://img.example/小美.png", at: NOW });
    expect(list.count).toBe(1);
    expect(list.updatedAt).toBe("SERVER_TS");

    expect(env.graph(A).entries[B]).toBeUndefined();
    expect(env.graph(A).counts).toEqual({ following: 0, friends: 0 });
    expect(env.graph(B).entries[A]).toBeUndefined();
    expect(env.graph(B).counts).toEqual({ following: 0, friends: 0 });

    expect(env.db.data(`socialGraph/${A}/meta/avatars`) || {}).not.toHaveProperty(B);
    expect(env.db.data(`socialGraph/${B}/meta/avatars`) || {}).not.toHaveProperty(A);
  });

  test("A→B 申請待處理時 A block B：申請 cancelled、B 收件匣 cancelled、B pendingIn 清掉", async () => {
    const env = setup();
    await env.call(A, { action: "request", peerUid: B });
    const msgId = env.req(A, B).inboxMsgId;
    expect(env.graph(B).pendingIn[A]).toBeDefined();

    await env.call(A, { action: "block", peerUid: B });
    expect(env.req(A, B).status).toBe("cancelled");
    expect(env.inbox(B, msgId).actionStatus).toBe("cancelled");
    expect(env.graph(B).pendingIn[A]).toBeUndefined();
  });

  test("B→A 申請待處理時 A block B：申請 cancelled、A 收件匣 cancelled、B pendingOut 清掉", async () => {
    const env = setup();
    await env.call(B, { action: "request", peerUid: A });
    const msgId = env.req(B, A).inboxMsgId;
    expect(env.graph(B).pendingOut[A]).toBeDefined();
    expect(env.graph(A).pendingIn[B]).toBeDefined();

    await env.call(A, { action: "block", peerUid: B });
    expect(env.req(B, A).status).toBe("cancelled");
    expect(env.inbox(A, msgId).actionStatus).toBe("cancelled");
    expect(env.graph(B).pendingOut[A]).toBeUndefined();
    expect(env.graph(A).pendingIn[B]).toBeUndefined();
  });

  test("收件匣那封已被刪：封鎖照樣成功（略過重跑）", async () => {
    const env = setup();
    await env.call(A, { action: "request", peerUid: B });
    const msgId = env.req(A, B).inboxMsgId;
    env.db.store.delete(`users/${B}/inbox/${msgId}`);
    const res = await env.call(A, { action: "block", peerUid: B });
    expect(res.blocked).toBe(true);
    expect(res.blockCount).toBe(1);
    expect(env.req(A, B).status).toBe("cancelled");
  });

  test("冪等：連封兩次，第二次不改任何文件", async () => {
    const env = setup();
    await env.call(A, { action: "block", peerUid: B });
    const snapshot = new Map([...env.db.store.entries()].map(([k, v]) => [k, JSON.stringify(v)]));
    const res = await env.call(A, { action: "block", peerUid: B });
    expect(res.blocked).toBe(true);
    expect(res.blockCount).toBe(1);
    // 第二次呼叫無任何寫入
    env.db.store.forEach((v, k) => {
      expect(JSON.stringify(v)).toBe(snapshot.get(k));
    });
    expect(env.db.store.size).toBe(snapshot.size);
  });

  test("名單已 500 人 → BLOCK_LIST_FULL；對方已在名單但邊遺失時仍可封鎖且人數不變", async () => {
    const list = {};
    for (let i = 0; i < 500; i += 1) {
      list["U" + String(i).padStart(32, "0")] = { n: `人${i}`, p: null, at: NOW };
    }
    const env = setup({
      [`users/${A}/pmMeta/blocks`]: { list, count: 500 },
    });
    await expectCode(env.call(A, { action: "block", peerUid: B }), "resource-exhausted", "BLOCK_LIST_FULL");
    expect(env.edge(A, B)).toBeUndefined();

    // 對方已在名單但邊遺失：可以封鎖且人數不變
    const env2 = setup({
      [`users/${A}/pmMeta/blocks`]: { list: { [B]: { n: "小美", p: null, at: 1 } }, count: 1 },
    });
    const res = await env2.call(A, { action: "block", peerUid: B });
    expect(res.blocked).toBe(true);
    expect(res.blockCount).toBe(1);
    expect(env2.blockList(A).count).toBe(1);
    expect(env2.edge(A, B)).toBeDefined();
  });

  test("siteConfig/social enabled:false：block、unblock 仍成功；follow 仍 SOCIAL_DISABLED", async () => {
    const env = setup({ "siteConfig/social": { enabled: false } });
    const res = await env.call(A, { action: "block", peerUid: B });
    expect(res.blocked).toBe(true);
    const res2 = await env.call(A, { action: "unblock", peerUid: B });
    expect(res2.blocked).toBe(false);
    await expectCode(env.call(A, { action: "follow", peerUid: B }), "failed-precondition", "SOCIAL_DISABLED");
  });

  test("呼叫者停權／無 users 文件皆可封鎖；對方停權可封鎖；對方不存在 → PEER_UNAVAILABLE", async () => {
    // 呼叫者停權
    const env1 = setup({ [`users/${A}`]: profile("阿明", { isRestricted: true }) });
    await expect(env1.call(A, { action: "block", peerUid: B })).resolves.toMatchObject({ blocked: true });

    // 呼叫者無 users 文件
    const env2 = setup({ [`users/${A}`]: undefined });
    env2.db.store.delete(`users/${A}`);
    await expect(env2.call(A, { action: "block", peerUid: B })).resolves.toMatchObject({ blocked: true });

    // 對方停權
    const env3 = setup({ [`users/${B}`]: profile("小美", { isRestricted: true }) });
    await expect(env3.call(A, { action: "block", peerUid: B })).resolves.toMatchObject({ blocked: true });

    // 對方不存在
    const env4 = setup();
    env4.db.store.delete(`users/${B}`);
    await expectCode(env4.call(A, { action: "block", peerUid: B }), "not-found", "PEER_UNAVAILABLE");
  });
});

describe("unblock", () => {
  test("刪邊、名單刪該列、count −1、回 blocked:false；好友不恢復", async () => {
    const env = setup();
    await env.call(A, { action: "request", peerUid: B });
    await env.call(B, { action: "accept", peerUid: A });
    await env.call(A, { action: "block", peerUid: B });
    expect(env.edge(A, B)).toBeDefined();
    expect(env.blockList(A).count).toBe(1);

    const res = await env.call(A, { action: "unblock", peerUid: B });
    expect(res.blocked).toBe(false);
    expect(res.blockCount).toBe(0);
    expect(env.edge(A, B)).toBeUndefined();
    expect(env.blockList(A).count).toBe(0);
    expect(env.blockList(A).list || {}).not.toHaveProperty(B);
    // 好友與關注不恢復
    expect(env.graph(A).entries[B]).toBeUndefined();
    expect(env.graph(B).entries[A]).toBeUndefined();
  });

  test("沒封鎖時 unblock 回 blocked:false/blockCount:0 且不寫任何文件", async () => {
    const env = setup();
    const before = env.db.store.size;
    const res = await env.call(A, { action: "unblock", peerUid: B });
    expect(res.blocked).toBe(false);
    expect(res.blockCount).toBe(0);
    expect(env.db.store.size).toBe(before);
    expect(env.edge(A, B)).toBeUndefined();
    expect(env.blockList(A)).toBeUndefined();
  });
});

describe("封鎖後的 follow/request/accept", () => {
  test("A block 後 A follow/request B → BLOCKED_BY_YOU", async () => {
    const env = setup();
    await env.call(A, { action: "block", peerUid: B });
    await expectCode(env.call(A, { action: "follow", peerUid: B }), "failed-precondition", "BLOCKED_BY_YOU");
    await expectCode(env.call(A, { action: "request", peerUid: B }), "failed-precondition", "BLOCKED_BY_YOU");
  });

  test("B follow/request A（被 A 封鎖）→ 與 A 停權時 B follow A 的錯誤完全相同", async () => {
    const env1 = setup();
    await env1.call(A, { action: "block", peerUid: B });
    const errFollow1 = await captureError(env1.call(B, { action: "follow", peerUid: A }));
    const errRequest1 = await captureError(env1.call(B, { action: "request", peerUid: A }));

    const env2 = setup({ [`users/${A}`]: profile("阿明", { isRestricted: true }) });
    const errFollow2 = await captureError(env2.call(B, { action: "follow", peerUid: A }));
    const errRequest2 = await captureError(env2.call(B, { action: "request", peerUid: A }));

    const pick = (e) => ({ code: e.code, message: e.message, details: e.details });
    expect(pick(errFollow1)).toEqual(pick(errFollow2));
    expect(pick(errRequest1)).toEqual(pick(errRequest2));
  });

  test("A accept 被 A 自己封鎖（A__B 邊存在）→ BLOCKED_BY_YOU；不被封鎖但被對方封鎖（B__A）→ PEER_UNAVAILABLE", async () => {
    const seedReq = () => ({
      [`friendRequests/${B}__${A}`]: {
        fromUid: B, toUid: A, status: "pending", createdAt: NOW, expiresAt: NOW + 1000,
        respondedAt: null, purgeAt: null, inboxMsgId: null, attempts: 1,
      },
    });

    const env1 = setup({
      ...seedReq(),
      [`blockEdges/${A}__${B}`]: { blockerUid: A, blockedUid: B, createdAt: 0 },
    });
    await expectCode(env1.call(A, { action: "accept", peerUid: B }), "failed-precondition", "BLOCKED_BY_YOU");
    expect(env1.req(B, A).status).toBe("pending");

    const env2 = setup({
      ...seedReq(),
      [`blockEdges/${B}__${A}`]: { blockerUid: B, blockedUid: A, createdAt: 0 },
    });
    await expectCode(env2.call(A, { action: "accept", peerUid: B }), "not-found", "PEER_UNAVAILABLE");
    expect(env2.req(B, A).status).toBe("pending");
  });
});

describe("封鎖開關", () => {
  test("blockEnforcement: false 時，有邊也能 follow", async () => {
    const env = setup({
      [`blockEdges/${A}__${B}`]: { blockerUid: A, blockedUid: B, createdAt: 0 },
      "moderationConfig/runtime": { blockEnforcement: false },
    });
    await expect(env.call(A, { action: "follow", peerUid: B })).resolves.toMatchObject({ ok: true });
  });

  test("blockEnforcement 錯誤型別仍視為開", async () => {
    const badTypes = ["false", 0, undefined];
    for (const val of badTypes) {
      const seed = {
        [`blockEdges/${A}__${B}`]: { blockerUid: A, blockedUid: B, createdAt: 0 },
      };
      if (val !== undefined) seed["moderationConfig/runtime"] = { blockEnforcement: val };
      const env = setup(seed);
      await expectCode(env.call(A, { action: "follow", peerUid: B }), "failed-precondition", "BLOCKED_BY_YOU");
    }
  });
});

describe("往返計數與讀取計畫", () => {
  test("block、unblock、被擋的 follow 皆 getAll 1 次、get 0、outside 0", async () => {
    const env = setup();
    let s0 = { ...env.db.stats };
    await env.call(A, { action: "block", peerUid: B });
    expect(env.db.stats.getAll - s0.getAll).toBe(1);
    expect(env.db.stats.get - s0.get).toBe(0);
    expect(env.db.stats.outside - s0.outside).toBe(0);

    s0 = { ...env.db.stats };
    await env.call(A, { action: "unblock", peerUid: B });
    expect(env.db.stats.getAll - s0.getAll).toBe(1);
    expect(env.db.stats.get - s0.get).toBe(0);
    expect(env.db.stats.outside - s0.outside).toBe(0);

    // 有邊時被擋的 follow（換個方向：B follow A，A block B 已 unblock 過，需重封）
    await env.call(A, { action: "block", peerUid: B });
    s0 = { ...env.db.stats };
    await expectCode(env.call(B, { action: "follow", peerUid: A }), "not-found", "PEER_UNAVAILABLE");
    expect(env.db.stats.getAll - s0.getAll).toBe(1);
    expect(env.db.stats.get - s0.get).toBe(0);
    expect(env.db.stats.outside - s0.outside).toBe(0);
  });

  test("block 讀取計畫順序正確", async () => {
    const env = setup();
    const paths = [];
    const orig = env.db.runTransaction.bind(env.db);
    env.db.runTransaction = async (fn) => orig(async (tx) => {
      const origGetAll = tx.getAll.bind(tx);
      tx.getAll = async (...refs) => {
        paths.push(...refs.map((r) => r.path));
        return origGetAll(...refs);
      };
      return fn(tx);
    });
    await env.call(A, { action: "block", peerUid: B });
    expect(paths).toEqual([
      "siteConfig/social",
      `users/${A}`,
      `socialGraph/${A}`,
      `users/${B}`,
      `socialGraph/${B}`,
      `friendRequests/${A}__${B}`,
      `friendRequests/${B}__${A}`,
      `users/${A}/pmMeta/blocks`,
      `blockEdges/${A}__${B}`,
    ]);
  });

  test("unblock 讀取計畫順序正確", async () => {
    const env = setup();
    const paths = [];
    const orig = env.db.runTransaction.bind(env.db);
    env.db.runTransaction = async (fn) => orig(async (tx) => {
      const origGetAll = tx.getAll.bind(tx);
      tx.getAll = async (...refs) => {
        paths.push(...refs.map((r) => r.path));
        return origGetAll(...refs);
      };
      return fn(tx);
    });
    await env.call(A, { action: "unblock", peerUid: B });
    expect(paths).toEqual([
      "siteConfig/social",
      `users/${A}`,
      `socialGraph/${A}`,
      `users/${A}/pmMeta/blocks`,
      `blockEdges/${A}__${B}`,
    ]);
  });

  test("follow 讀取計畫：原本五份後接 block 邊與 modConfig", async () => {
    const env = setup();
    const paths = [];
    const orig = env.db.runTransaction.bind(env.db);
    env.db.runTransaction = async (fn) => orig(async (tx) => {
      const origGetAll = tx.getAll.bind(tx);
      tx.getAll = async (...refs) => {
        paths.push(...refs.map((r) => r.path));
        return origGetAll(...refs);
      };
      return fn(tx);
    });
    await env.call(A, { action: "follow", peerUid: B });
    expect(paths).toEqual([
      "siteConfig/social",
      `users/${A}`,
      `socialGraph/${A}`,
      `users/${B}`,
      `users/${B}/inbox/flw_20261208`,
      `blockEdges/${A}__${B}`,
      `blockEdges/${B}__${A}`,
      "moderationConfig/runtime",
    ]);
  });
});

describe("每分鐘上限與往返", () => {
  test("同一分鐘已有 20 次操作 → block 回 RATE_MINUTE", async () => {
    const seed = {
      [`socialGraph/${A}`]: {
        rl: { minute: Math.floor(NOW / 60000), ops: SOCIAL_RATE_MINUTE_OPS },
      },
    };
    const env = setup(seed);
    await expectCode(env.call(A, { action: "block", peerUid: B }), "resource-exhausted", "RATE_MINUTE");
    expect(env.edge(A, B)).toBeUndefined();
  });

  test("解除封鎖後 B 可以再 follow A", async () => {
    const env = setup();
    await env.call(A, { action: "block", peerUid: B });
    await expectCode(env.call(B, { action: "follow", peerUid: A }), "not-found", "PEER_UNAVAILABLE");
    await env.call(A, { action: "unblock", peerUid: B });
    await expect(env.call(B, { action: "follow", peerUid: A })).resolves.toMatchObject({ ok: true });
  });
});

describe("log 遮蔽", () => {
  test("封鎖相關 logger 參數 JSON 不含完整 uid", async () => {
    const env = setup();
    await env.call(A, { action: "block", peerUid: B });
    await env.call(A, { action: "unblock", peerUid: B });
    await env.call(A, { action: "follow", peerUid: B });
    const all = [...env.logger.calls.info, ...env.logger.calls.warn, ...env.logger.calls.error];
    all.forEach((args) => {
      const s = JSON.stringify(args);
      expect(s).not.toContain(A);
      expect(s).not.toContain(B);
    });
  });
});
