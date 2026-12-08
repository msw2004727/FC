"use strict";

// socialAction（好友／關注）單元測試：build-spec B.10 第 1～7 點。
// 假 Firestore 見 social-graph-fake-db.js；時間全部注入，不碰網路。

const fs = require("fs");
const path = require("path");
const { FakeDb, FieldValue, Timestamp, FakeHttpsError } = require("./social-graph-fake-db");
const {
  socialDayKey,
  createSocialActionHandler,
  SOCIAL_MAX_ENTRIES,
  SOCIAL_MAX_PENDING_IN,
  SOCIAL_RATE_MINUTE_OPS,
  SOCIAL_RATE_DAY_REQUESTS,
  SOCIAL_REQUEST_TTL_MS,
  _resetPerfStateForTest,
} = require("../../functions/social-graph");

const A = "U" + "a".repeat(32);
const B = "U" + "b".repeat(32);
const C = "U" + "c".repeat(32);
const uid = (n) => "U" + String(n).padStart(32, "0");
// 2026-12-08 10:00 台北
const NOW = Date.UTC(2026, 11, 8, 2, 0, 0);
const DAY = "20261208";
const DAY_MS = 24 * 60 * 60 * 1000;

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
  };
}

async function expectCode(promise, httpsCode, code) {
  await expect(promise).rejects.toMatchObject({ code: httpsCode, details: { code } });
}

beforeEach(() => _resetPerfStateForTest());

describe("socialDayKey（顧問第 8 點）", () => {
  test("台北午夜前後兩個時刻鍵不同", () => {
    expect(socialDayKey(Date.UTC(2026, 11, 7, 15, 59, 59, 999))).toBe("20261207");
    expect(socialDayKey(Date.UTC(2026, 11, 7, 16, 0, 0, 0))).toBe("20261208");
  });

  test("靜態守門：social-graph.js 不自己算台北日期", () => {
    const raw = fs.readFileSync(path.resolve(__dirname, "../../functions/social-graph.js"), "utf8");
    const src = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    ["Asia/Taipei", "getTaipeiDateKey", "pmTaipeiDateKey", "toISOString().slice"].forEach((needle) => {
      expect(src.includes(needle)).toBe(false);
    });
    // 除了 socialDayKey 定義本身，getTaipeiDayKey 只出現在 require 與定義內。
    expect(src.match(/getTaipeiDayKey\(/g)).toHaveLength(1);
    // 交易函式內不得重算日期鍵：socialDayKey( 只在 handler 開頭呼叫兩次（今天、昨天）＋定義。
    expect(src.match(/socialDayKey\(/g)).toHaveLength(3);
  });

  test("跨午夜的同一次呼叫：交易重試仍用同一個日期鍵", async () => {
    const env = setup({}, { now: Date.UTC(2026, 11, 7, 15, 59, 59, 999) });
    env.db.failCommits = 1;
    let calls = 0;
    const origFn = env.db.runTransaction.bind(env.db);
    env.db.runTransaction = (fn) => origFn(async (tx) => {
      calls += 1;
      if (calls === 2) env.setNow(Date.UTC(2026, 11, 7, 16, 0, 1));
      return fn(tx);
    });
    await env.call(A, { action: "follow", peerUid: B });
    expect(env.inboxIds(B)).toEqual(["flw_20261207"]);
    expect(env.graph(A).fNoteDay[B]).toBe("20261207");
  });
});

describe("輸入驗證", () => {
  test("未登入", async () => {
    const env = setup();
    await expectCode(env.call(null, { action: "follow", peerUid: B }), "unauthenticated", "UNAUTHENTICATED");
  });
  test.each([
    [{ action: "nope", peerUid: B }, "INVALID_ACTION"],
    [{ action: "follow" }, "INVALID_PEER"],
    [{ action: "follow", peerUid: "Ubad" }, "INVALID_PEER"],
    [{ action: "follow", peerUid: A }, "SELF_TARGET"],
    [{ action: "setPrefs", prefs: {} }, "INVALID_PREFS"],
    [{ action: "setPrefs", prefs: { mute: true } }, "INVALID_PEER"],
  ])("%j → %s", async (data, code) => {
    const env = setup();
    await expectCode(env.call(A, data), "invalid-argument", code);
    expect(env.db.stats.transactions).toBe(0);
  });
  test("fromUid 一律取 auth：data 帶 fromUid 也無效", async () => {
    const env = setup();
    await env.call(A, { action: "request", peerUid: B, fromUid: C });
    expect(env.req(A, B).fromUid).toBe(A);
    expect(env.req(C, B)).toBeUndefined();
  });
  test("peerUid 不分大小寫通過驗證（與私訊一致）", async () => {
    const env = setup({ [`users/${"U" + "D".repeat(32)}`]: profile("大寫") });
    await expect(env.call(A, { action: "follow", peerUid: "U" + "D".repeat(32) })).resolves.toMatchObject({ ok: true });
  });
});

describe("往返次數守門（B.10 第 2 點）", () => {
  const cases = [
    ["follow", {}, { action: "follow", peerUid: B }],
    ["unfollow", { [`socialGraph/${A}`]: { entries: { [B]: { f: true, fr: false } } } }, { action: "unfollow", peerUid: B }],
    ["request", {}, { action: "request", peerUid: B }],
    ["setPrefs", {}, { action: "setPrefs", prefs: { openNotify: false } }],
  ];
  test.each(cases)("%s：交易內 getAll 1 次、get 0 次、交易外 0 次", async (_l, seed, data) => {
    const env = setup(seed);
    await env.call(A, data);
    expect(env.db.stats).toMatchObject({ transactions: 1, getAll: 1, get: 0, outside: 0, commits: 1 });
  });
  test("cancel／accept／reject／unfriend 也各只 1 次 getAll", async () => {
    for (const action of ["cancel", "accept", "reject", "unfriend"]) {
      const env = setup();
      await env.call(A, { action: "request", peerUid: B });
      if (action === "unfriend") await env.call(B, { action: "accept", peerUid: A });
      env.db.stats = { transactions: 0, attempts: 0, getAll: 0, get: 0, outside: 0, commits: 0 };
      const caller = action === "cancel" || action === "unfriend" ? A : B;
      await env.call(caller, { action, peerUid: caller === A ? B : A });
      expect(env.db.stats).toMatchObject({ transactions: 1, getAll: 1, get: 0, outside: 0 });
    }
  });
});

describe("總開關 siteConfig/social（B.4 第 1 點）", () => {
  test("文件不存在視為開啟", async () => {
    const env = setup();
    await expect(env.call(A, { action: "follow", peerUid: B })).resolves.toMatchObject({ ok: true });
  });
  test("enabled:true 照常", async () => {
    const env = setup({ "siteConfig/social": { enabled: true } });
    await expect(env.call(A, { action: "follow", peerUid: B })).resolves.toMatchObject({ ok: true });
  });
  test.each(["follow", "unfollow", "reject"])("enabled:false → %s 回 SOCIAL_DISABLED、不寫", async (action) => {
    const env = setup({ "siteConfig/social": { enabled: false } });
    await expectCode(env.call(A, { action, peerUid: B }), "failed-precondition", "SOCIAL_DISABLED");
    expect(env.graph(A)).toBeUndefined();
  });
});

describe("呼叫者與對方狀態（plan-v2.1 §4.1.3、§4.1.4）", () => {
  test.each(["isRestricted", "restricted"])("呼叫者 %s：follow／request／accept 拒，unfollow／reject／cancel／unfriend 放行", async (field) => {
    const env = setup();
    await env.call(B, { action: "request", peerUid: A });
    await env.call(A, { action: "follow", peerUid: C });
    env.db.store.set(`users/${A}`, profile("阿明", { [field]: true }));
    await expectCode(env.call(A, { action: "follow", peerUid: B }), "permission-denied", "CALLER_RESTRICTED");
    await expectCode(env.call(A, { action: "request", peerUid: C }), "permission-denied", "CALLER_RESTRICTED");
    await expectCode(env.call(A, { action: "accept", peerUid: B }), "permission-denied", "CALLER_RESTRICTED");
    await expect(env.call(A, { action: "unfollow", peerUid: C })).resolves.toMatchObject({ ok: true });
    await expect(env.call(A, { action: "reject", peerUid: B })).resolves.toMatchObject({ ok: true });
    expect(env.req(B, A).status).toBe("rejected");
  });
  test("呼叫者沒有 users 文件：增加關係拒、減少關係放行", async () => {
    const env = setup({ [`socialGraph/${A}`]: { entries: { [B]: { f: true, fr: false } } } });
    env.db.store.delete(`users/${A}`);
    await expectCode(env.call(A, { action: "follow", peerUid: C }), "failed-precondition", "CALLER_NO_PROFILE");
    await expectCode(env.call(A, { action: "request", peerUid: C }), "failed-precondition", "CALLER_NO_PROFILE");
    await expect(env.call(A, { action: "unfollow", peerUid: B })).resolves.toMatchObject({ ok: true, entry: null });
  });
  test.each([["停權", (db) => db.store.set(`users/${B}`, profile("小美", { isRestricted: true }))],
    ["停權（restricted）", (db) => db.store.set(`users/${B}`, profile("小美", { restricted: true }))],
    ["不存在", (db) => db.store.delete(`users/${B}`)]])("對方%s：follow／request 回 PEER_UNAVAILABLE", async (_l, mutate) => {
    const env = setup();
    mutate(env.db);
    await expectCode(env.call(A, { action: "follow", peerUid: B }), "not-found", "PEER_UNAVAILABLE");
    await expectCode(env.call(A, { action: "request", peerUid: B }), "not-found", "PEER_UNAVAILABLE");
    expect(env.graph(A)).toBeUndefined();
  });
  test("對方帳號移除後 unfollow／unfriend 仍成功（只清自己這邊）", async () => {
    const env = setup();
    await env.call(A, { action: "request", peerUid: B });
    await env.call(B, { action: "accept", peerUid: A });
    await env.call(A, { action: "follow", peerUid: C });
    env.db.store.delete(`users/${B}`);
    env.db.store.delete(`socialGraph/${B}`);
    env.db.store.delete(`users/${C}`);
    await expect(env.call(A, { action: "unfriend", peerUid: B })).resolves.toMatchObject({ ok: true, entry: null });
    await expect(env.call(A, { action: "unfollow", peerUid: C })).resolves.toMatchObject({ ok: true, entry: null });
    expect(env.graph(A).entries).toEqual({});
    expect(env.graph(B)).toBeUndefined();
  });
  test("我自己沒有 graph、對方沒有 graph：request 都會建立", async () => {
    const env = setup();
    const res = await env.call(A, { action: "request", peerUid: B });
    expect(res).toMatchObject({ ok: true, pendingOut: true, pendingIn: false, counts: { following: 1, friends: 0 } });
    expect(env.graph(B).pendingIn[A]).toMatchObject({ at: NOW, exp: NOW + SOCIAL_REQUEST_TTL_MS, n: "阿明" });
  });
});

describe("follow／unfollow", () => {
  test("follow 寫我的 graph、avatars、對方 flw_ 通知；回傳最新 entry", async () => {
    const env = setup();
    const res = await env.call(A, { action: "follow", peerUid: B });
    expect(res).toEqual({
      ok: true, entry: { f: true, fr: false, fAt: NOW, n: "小美" }, pendingOut: false, pendingIn: false,
      counts: { following: 1, friends: 0 },
    });
    expect(env.db.data(`socialGraph/${A}/meta/avatars`)).toEqual({ [B]: "https://img.example/小美.png" });
    const notice = env.inbox(B, `flw_${DAY}`);
    expect(notice).toMatchObject({
      id: `flw_${DAY}`, type: "system", typeName: "關注", title: "關注通知", body: "阿明 關注了你",
      read: false, actionType: null, meta: { count: 1, followers: [{ uid: A, n: "阿明" }] },
    });
    expect(env.db.paths("messages/")).toHaveLength(0);
  });
  test("已關注 → 回現況不寫", async () => {
    const env = setup();
    await env.call(A, { action: "follow", peerUid: B });
    const before = env.graph(A);
    const res = await env.call(A, { action: "follow", peerUid: B });
    expect(res.entry.f).toBe(true);
    expect(env.graph(A)).toEqual(before);
  });
  test("unfollow：沒有 fr、沒有 pendingOut 就刪 entry；有 fr 只清 f", async () => {
    const env = setup();
    await env.call(A, { action: "follow", peerUid: B });
    await expect(env.call(A, { action: "unfollow", peerUid: B })).resolves.toMatchObject({ entry: null, counts: { following: 0 } });
    expect(env.graph(A).entries[B]).toBeUndefined();
    await env.call(A, { action: "request", peerUid: C });
    await env.call(C, { action: "accept", peerUid: A });
    await expect(env.call(A, { action: "unfollow", peerUid: C })).resolves.toMatchObject({ entry: { f: false, fr: true } });
  });
  test("取消關注時有 pendingOut：保留 entry（f=false）", async () => {
    const env = setup();
    await env.call(A, { action: "request", peerUid: B });
    const res = await env.call(A, { action: "unfollow", peerUid: B });
    expect(res).toMatchObject({ entry: { f: false, fr: false }, pendingOut: true });
  });
  test("未關注時 unfollow → 回現況", async () => {
    const env = setup();
    await expect(env.call(A, { action: "unfollow", peerUid: B })).resolves.toMatchObject({ ok: true, entry: null });
    expect(env.graph(A)).toBeUndefined();
  });
  test("follow 新增 entry 超過 500 → GRAPH_FULL；已存在的 entry 不受限", async () => {
    const entries = {};
    for (let i = 0; i < SOCIAL_MAX_ENTRIES - 1; i += 1) entries[uid(i)] = { f: true, fr: false };
    entries[C] = { f: false, fr: true };
    const env = setup({ [`socialGraph/${A}`]: { entries } });
    await expectCode(env.call(A, { action: "follow", peerUid: B }), "resource-exhausted", "GRAPH_FULL");
    await expect(env.call(A, { action: "follow", peerUid: C })).resolves.toMatchObject({ entry: { f: true, fr: true } });
  });
});

describe("關注通知 flw_（B.6）", () => {
  test("同日多人併成一封，新的在前，read 改回 false", async () => {
    const env = setup();
    await env.call(A, { action: "follow", peerUid: B });
    env.db.store.set(`users/${B}/inbox/flw_${DAY}`, { ...env.inbox(B, `flw_${DAY}`), read: true, readAt: "x" });
    await env.call(C, { action: "follow", peerUid: B });
    const notice = env.inbox(B, `flw_${DAY}`);
    expect(notice).toMatchObject({ body: "阿凱 等 2 人關注了你", preview: "阿凱 等 2 人關注了你", read: false, readAt: null });
    expect(notice.meta).toEqual({ count: 2, followers: [{ uid: C, n: "阿凱" }, { uid: A, n: "阿明" }] });
    expect(env.inboxIds(B)).toEqual([`flw_${DAY}`]);
  });
  test("同一人同日反覆關注只算一次", async () => {
    const env = setup();
    for (let i = 0; i < 3; i += 1) {
      await env.call(A, { action: "follow", peerUid: B });
      await env.call(A, { action: "unfollow", peerUid: B });
    }
    await env.call(A, { action: "follow", peerUid: B });
    expect(env.inbox(B, `flw_${DAY}`).meta.count).toBe(1);
  });
  test("跨日各一封", async () => {
    const env = setup();
    await env.call(A, { action: "follow", peerUid: B });
    await env.call(A, { action: "unfollow", peerUid: B });
    env.setNow(NOW + DAY_MS);
    await env.call(A, { action: "follow", peerUid: B });
    expect(env.inboxIds(B).sort()).toEqual(["flw_20261208", "flw_20261209"]);
  });
  test("request／accept 的自動關注不寄 flw_", async () => {
    const env = setup();
    await env.call(A, { action: "request", peerUid: B });
    await env.call(B, { action: "accept", peerUid: A });
    expect(env.inboxIds(A).filter((id) => id.startsWith("flw_"))).toHaveLength(0);
    expect(env.inboxIds(B).filter((id) => id.startsWith("flw_"))).toHaveLength(0);
  });
  test("被關注者刪掉當天通知後同日又被關注：重建一封、count 從 1 算（顧問第 3 點，接受）", async () => {
    const env = setup();
    await env.call(A, { action: "follow", peerUid: B });
    env.db.store.delete(`users/${B}/inbox/flw_${DAY}`);
    await env.call(C, { action: "follow", peerUid: B });
    expect(env.inbox(B, `flw_${DAY}`).meta).toEqual({ count: 1, followers: [{ uid: C, n: "阿凱" }] });
  });
  test("關注後同日取消，通知仍列著（顧問第 4 點，接受）", async () => {
    const env = setup();
    await env.call(A, { action: "follow", peerUid: B });
    await env.call(A, { action: "unfollow", peerUid: B });
    expect(env.inbox(B, `flw_${DAY}`).meta.followers).toEqual([{ uid: A, n: "阿明" }]);
  });
  test("followers 截 20 筆、count 照算；跨過 100 記 warn", async () => {
    const followers = Array.from({ length: 20 }, (_, i) => ({ uid: uid(i), n: `人${i}` }));
    const env = setup({ [`users/${B}/inbox/flw_${DAY}`]: { id: `flw_${DAY}`, meta: { count: 99, followers } } });
    await env.call(A, { action: "follow", peerUid: B });
    const meta = env.inbox(B, `flw_${DAY}`).meta;
    expect(meta.count).toBe(100);
    expect(meta.followers).toHaveLength(20);
    expect(meta.followers[0]).toEqual({ uid: A, n: "阿明" });
    expect(env.logger.calls.warn.map((c) => c[0])).toContain("[socialAction] follow notice high volume");
    expect(JSON.stringify(env.logger.calls.warn)).not.toContain(A);
  });
});

describe("request", () => {
  test("寫申請文件、對方收件匣 frq_、兩邊 graph", async () => {
    const env = setup();
    const res = await env.call(A, { action: "request", peerUid: B });
    expect(res).toMatchObject({ ok: true, entry: { f: true, fr: false, n: "小美" }, pendingOut: true });
    const req = env.req(A, B);
    expect(req).toMatchObject({
      fromUid: A, toUid: B, status: "pending", createdAt: NOW, expiresAt: NOW + SOCIAL_REQUEST_TTL_MS,
      respondedAt: null, attempts: 1,
    });
    expect(req.inboxMsgId).toMatch(/^frq_/);
    const msg = env.inbox(B, req.inboxMsgId);
    expect(msg).toMatchObject({
      type: "system", typeName: "系統", title: "好友申請", body: "阿明 想加你為好友", senderName: "阿明", fromUid: A,
      actionType: "friend_request", actionStatus: "pending",
      meta: { requestId: `${A}__${B}`, fromUid: A, expiresAt: NOW + SOCIAL_REQUEST_TTL_MS },
    });
    expect(msg.meta.groupId).toBeUndefined();
    expect(env.graph(A)).toMatchObject({ reqDay: { [B]: DAY }, rl: { day: DAY, req: 1 } });
    expect(env.graph(B).pendingIn[A]).toBeDefined();
  });
  test("已是好友／已有 pending → 回現況不寫", async () => {
    const env = setup();
    await env.call(A, { action: "request", peerUid: B });
    const ids = env.inboxIds(B);
    await expect(env.call(A, { action: "request", peerUid: B })).resolves.toMatchObject({ pendingOut: true });
    expect(env.inboxIds(B)).toEqual(ids);
    await env.call(B, { action: "accept", peerUid: A });
    await expect(env.call(A, { action: "request", peerUid: B })).resolves.toMatchObject({ entry: { fr: true } });
    expect(env.req(A, B).attempts).toBe(1);
  });
  test("每對每日一次：取消後同日再申請 → REQ_TODAY；隔天可以（不冷卻）", async () => {
    const env = setup();
    await env.call(A, { action: "request", peerUid: B });
    await env.call(A, { action: "cancel", peerUid: B });
    await expectCode(env.call(A, { action: "request", peerUid: B }), "resource-exhausted", "REQ_TODAY");
    env.setNow(NOW + DAY_MS);
    await expect(env.call(A, { action: "request", peerUid: B })).resolves.toMatchObject({ pendingOut: true });
    expect(env.req(A, B).attempts).toBe(2);
  });
  test("被拒後同日再申請 → REQ_TODAY；被拒不通知申請者", async () => {
    const env = setup();
    await env.call(A, { action: "request", peerUid: B });
    await env.call(B, { action: "reject", peerUid: A });
    expect(env.inboxIds(A)).toHaveLength(0);
    await expectCode(env.call(A, { action: "request", peerUid: B }), "resource-exhausted", "REQ_TODAY");
  });
  test("每日 30 次上限 → RATE_DAY", async () => {
    const env = setup({ [`socialGraph/${A}`]: { rl: { day: DAY, req: SOCIAL_RATE_DAY_REQUESTS } } });
    await expectCode(env.call(A, { action: "request", peerUid: B }), "resource-exhausted", "RATE_DAY");
    const env2 = setup({ [`socialGraph/${A}`]: { rl: { day: "20261207", req: SOCIAL_RATE_DAY_REQUESTS } } });
    await expect(env2.call(A, { action: "request", peerUid: B })).resolves.toMatchObject({ ok: true });
    expect(env2.graph(A).rl).toMatchObject({ day: DAY, req: 1 });
  });
  test("每日上限真的累加：對 30 個不同的人申請後第 31 次 → RATE_DAY（Opus 審 P3-4）", async () => {
    const seed = {};
    for (let i = 0; i <= SOCIAL_RATE_DAY_REQUESTS; i += 1) seed[`users/${uid(i)}`] = profile(`人${i}`);
    const env = setup(seed);
    for (let i = 0; i < SOCIAL_RATE_DAY_REQUESTS; i += 1) {
      env.setNow(NOW + i * 60000); // 每分鐘一次，避開每分鐘上限
      await env.call(A, { action: "request", peerUid: uid(i) });
    }
    expect(env.graph(A).rl.req).toBe(SOCIAL_RATE_DAY_REQUESTS);
    env.setNow(NOW + SOCIAL_RATE_DAY_REQUESTS * 60000);
    await expectCode(env.call(A, { action: "request", peerUid: uid(SOCIAL_RATE_DAY_REQUESTS) }), "resource-exhausted", "RATE_DAY");
  });
  test("同時申請路徑也檢查 500 上限：我已滿、對方先申請、我再申請 → GRAPH_FULL，對方申請維持 pending（Opus 審 P3-5）", async () => {
    const env = setup();
    await env.call(B, { action: "request", peerUid: A });
    const full = env.graph(A) || {};
    full.entries = full.entries || {};
    for (let i = 0; i < SOCIAL_MAX_ENTRIES; i += 1) full.entries[uid(i)] = { f: true, fr: false };
    env.db.store.set(`socialGraph/${A}`, full);
    await expectCode(env.call(A, { action: "request", peerUid: B }), "resource-exhausted", "GRAPH_FULL");
    expect(env.req(B, A).status).toBe("pending");
  });
  test("request 新增 entry 超過 500 → GRAPH_FULL", async () => {
    const entries = {};
    for (let i = 0; i < SOCIAL_MAX_ENTRIES; i += 1) entries[uid(i)] = { f: true, fr: false };
    const env = setup({ [`socialGraph/${A}`]: { entries } });
    await expectCode(env.call(A, { action: "request", peerUid: B }), "resource-exhausted", "GRAPH_FULL");
  });
  test("對方 pendingIn 已滿 200（未過期）→ PEER_UNAVAILABLE；有過期項不算", async () => {
    const live = {};
    for (let i = 0; i < SOCIAL_MAX_PENDING_IN; i += 1) live[uid(i)] = { at: NOW, exp: NOW + 1000 };
    const env = setup({ [`socialGraph/${B}`]: { pendingIn: live } });
    await expectCode(env.call(A, { action: "request", peerUid: B }), "not-found", "PEER_UNAVAILABLE");
    const stale = { ...live, [uid(0)]: { at: 1, exp: NOW - 1 } };
    const env2 = setup({ [`socialGraph/${B}`]: { pendingIn: stale } });
    await expect(env2.call(A, { action: "request", peerUid: B })).resolves.toMatchObject({ pendingOut: true });
    expect(env2.graph(B).pendingIn[uid(0)]).toBeUndefined();
  });
  test("前一筆過期視同可再申請（新的收件匣訊息、attempts+1）", async () => {
    const env = setup();
    await env.call(A, { action: "request", peerUid: B });
    const firstMsg = env.req(A, B).inboxMsgId;
    env.setNow(NOW + SOCIAL_REQUEST_TTL_MS + DAY_MS);
    await expect(env.call(A, { action: "request", peerUid: B })).resolves.toMatchObject({ pendingOut: true });
    expect(env.req(A, B)).toMatchObject({ status: "pending", attempts: 2 });
    expect(env.req(A, B).inboxMsgId).not.toBe(firstMsg);
  });
  test("雙方同時申請：直接成為好友、兩份申請 accepted、我收到的那封 approved", async () => {
    const env = setup();
    await env.call(B, { action: "request", peerUid: A });
    const bMsg = env.req(B, A).inboxMsgId;
    const res = await env.call(A, { action: "request", peerUid: B });
    expect(res).toMatchObject({ entry: { f: true, fr: true }, pendingOut: false, pendingIn: false, counts: { friends: 1 } });
    expect(env.req(B, A).status).toBe("accepted");
    expect(env.req(A, B).status).toBe("accepted");
    expect(env.inbox(A, bMsg).actionStatus).toBe("approved");
    expect(env.graph(B).entries[A]).toMatchObject({ f: true, fr: true });
    expect(env.graph(B).pendingOut).toEqual({});
    expect(env.graph(A).pendingIn).toEqual({});
    expect(env.inboxIds(B)).toHaveLength(0);
  });
  test("兩邊都已有有效 pending（防禦）：仍直接成為好友、兩封都 approved", async () => {
    const env = setup();
    await env.call(B, { action: "request", peerUid: A });
    // 人為造出 A→B 也 pending 的狀態
    env.db.store.set(`friendRequests/${A}__${B}`, { fromUid: A, toUid: B, status: "pending", expiresAt: NOW + 1000, inboxMsgId: "frq_seed" });
    env.db.store.set(`users/${B}/inbox/frq_seed`, { actionStatus: "pending" });
    await env.call(A, { action: "request", peerUid: B });
    expect(env.inbox(B, "frq_seed").actionStatus).toBe("approved");
    expect(env.inbox(A, env.req(B, A).inboxMsgId).actionStatus).toBe("approved");
  });
});

describe("cancel", () => {
  test("申請 cancelled、收件匣 cancelled、清兩邊 pending", async () => {
    const env = setup();
    await env.call(A, { action: "request", peerUid: B });
    const msgId = env.req(A, B).inboxMsgId;
    const res = await env.call(A, { action: "cancel", peerUid: B });
    expect(res).toMatchObject({ pendingOut: false, entry: { f: true } });
    expect(env.req(A, B)).toMatchObject({ status: "cancelled", respondedAt: NOW });
    expect(env.req(A, B).purgeAt.__ts).toBe(NOW + 90 * DAY_MS);
    expect(env.inbox(B, msgId).actionStatus).toBe("cancelled");
    expect(env.graph(B).pendingIn).toEqual({});
  });
  test("不是 pending → NOT_PENDING", async () => {
    const env = setup();
    await expectCode(env.call(A, { action: "cancel", peerUid: B }), "failed-precondition", "NOT_PENDING");
  });
  test("已取消／已被同意的申請再取消 → NOT_PENDING，不改狀態", async () => {
    const env = setup();
    await env.call(A, { action: "request", peerUid: B });
    await env.call(A, { action: "cancel", peerUid: B });
    await expectCode(env.call(A, { action: "cancel", peerUid: B }), "failed-precondition", "NOT_PENDING");
    env.setNow(NOW + DAY_MS);
    await env.call(A, { action: "request", peerUid: B });
    await env.call(B, { action: "accept", peerUid: A });
    await expectCode(env.call(A, { action: "cancel", peerUid: B }), "failed-precondition", "NOT_PENDING");
    expect(env.req(A, B).status).toBe("accepted");
  });
  test("收件匣訊息已被刪除：略過該筆、交易不失敗", async () => {
    const env = setup();
    await env.call(A, { action: "request", peerUid: B });
    env.db.store.delete(`users/${B}/inbox/${env.req(A, B).inboxMsgId}`);
    await expect(env.call(A, { action: "cancel", peerUid: B })).resolves.toMatchObject({ pendingOut: false });
    expect(env.req(A, B).status).toBe("cancelled");
    expect(env.inboxIds(B)).toHaveLength(0);
    expect(env.db.stats.get).toBe(0);
  });
});

describe("accept", () => {
  test("兩邊成為好友並互關（Q8）、申請 accepted、收件匣 approved", async () => {
    const env = setup();
    await env.call(A, { action: "request", peerUid: B });
    const msgId = env.req(A, B).inboxMsgId;
    const res = await env.call(B, { action: "accept", peerUid: A });
    expect(res).toMatchObject({ entry: { f: true, fr: true, n: "阿明", frAt: NOW }, pendingIn: false, counts: { following: 1, friends: 1 } });
    expect(env.graph(A).entries[B]).toMatchObject({ f: true, fr: true });
    expect(env.graph(A).pendingOut).toEqual({});
    expect(env.req(A, B)).toMatchObject({ status: "accepted", respondedAt: NOW });
    expect(env.inbox(B, msgId).actionStatus).toBe("approved");
  });
  test("沒有申請／已處理 → NOT_PENDING", async () => {
    const env = setup();
    await expectCode(env.call(B, { action: "accept", peerUid: A }), "failed-precondition", "NOT_PENDING");
    await env.call(A, { action: "request", peerUid: B });
    await env.call(B, { action: "reject", peerUid: A });
    await expectCode(env.call(B, { action: "accept", peerUid: A }), "failed-precondition", "NOT_PENDING");
  });
  test("申請者不能自己同意（鍵方向固定）", async () => {
    const env = setup();
    await env.call(A, { action: "request", peerUid: B });
    await expectCode(env.call(A, { action: "accept", peerUid: B }), "failed-precondition", "NOT_PENDING");
  });
  test("申請文件 toUid 與呼叫者不符 → NOT_RECIPIENT", async () => {
    const env = setup({ [`friendRequests/${A}__${B}`]: { fromUid: A, toUid: C, status: "pending", expiresAt: NOW + 1000 } });
    await expectCode(env.call(B, { action: "accept", peerUid: A }), "permission-denied", "NOT_RECIPIENT");
  });
  test("過期：回 EXPIRED，同時改 expired、清兩邊 pending（寫入有 commit）", async () => {
    const env = setup();
    await env.call(A, { action: "request", peerUid: B });
    const msgId = env.req(A, B).inboxMsgId;
    env.setNow(NOW + SOCIAL_REQUEST_TTL_MS + 1);
    await expectCode(env.call(B, { action: "accept", peerUid: A }), "failed-precondition", "EXPIRED");
    expect(env.req(A, B).status).toBe("expired");
    expect(env.inbox(B, msgId).actionStatus).toBe("expired");
    expect(env.graph(B).pendingIn).toEqual({});
    expect(env.graph(A).pendingOut).toEqual({});
    expect(env.graph(B).entries[A]).toBeUndefined();
  });
  test("同意者滿 500 → GRAPH_FULL，申請維持 pending；整理後同一份申請可同意", async () => {
    const env = setup();
    await env.call(A, { action: "request", peerUid: B });
    const full = env.graph(B);
    for (let i = 0; i < SOCIAL_MAX_ENTRIES; i += 1) full.entries[uid(i)] = { f: true, fr: false };
    env.db.store.set(`socialGraph/${B}`, full);
    await expectCode(env.call(B, { action: "accept", peerUid: A }), "resource-exhausted", "GRAPH_FULL");
    expect(env.req(A, B).status).toBe("pending");
    await env.call(B, { action: "unfollow", peerUid: uid(0) });
    await expect(env.call(B, { action: "accept", peerUid: A })).resolves.toMatchObject({ entry: { fr: true } });
  });
  test("申請者停權後不能被同意（PEER_UNAVAILABLE）", async () => {
    const env = setup();
    await env.call(A, { action: "request", peerUid: B });
    env.db.store.set(`users/${A}`, profile("阿明", { isRestricted: true }));
    await expectCode(env.call(B, { action: "accept", peerUid: A }), "not-found", "PEER_UNAVAILABLE");
  });
  test("收件匣訊息已被刪：照樣成為好友", async () => {
    const env = setup();
    await env.call(A, { action: "request", peerUid: B });
    env.db.store.delete(`users/${B}/inbox/${env.req(A, B).inboxMsgId}`);
    await expect(env.call(B, { action: "accept", peerUid: A })).resolves.toMatchObject({ entry: { fr: true } });
    expect(env.req(A, B).status).toBe("accepted");
    expect(env.inboxIds(B)).toHaveLength(0);
  });
});

describe("reject", () => {
  test("申請 rejected、收件匣 rejected、清申請者 pendingOut 與我的 pendingIn；不通知", async () => {
    const env = setup();
    await env.call(A, { action: "request", peerUid: B });
    const msgId = env.req(A, B).inboxMsgId;
    const res = await env.call(B, { action: "reject", peerUid: A });
    expect(res).toMatchObject({ pendingIn: false, entry: null });
    expect(env.req(A, B).status).toBe("rejected");
    expect(env.inbox(B, msgId).actionStatus).toBe("rejected");
    expect(env.graph(A).pendingOut).toEqual({});
    expect(env.graph(A).entries[B]).toMatchObject({ f: true, fr: false });
    expect(env.graph(B).pendingIn).toEqual({});
    expect(env.inboxIds(A)).toHaveLength(0);
  });
  test("不是 pending → NOT_PENDING", async () => {
    const env = setup();
    await expectCode(env.call(B, { action: "reject", peerUid: A }), "failed-precondition", "NOT_PENDING");
  });
  test("已同意的申請再拒絕 → NOT_PENDING，好友關係不變", async () => {
    const env = setup();
    await env.call(A, { action: "request", peerUid: B });
    await env.call(B, { action: "accept", peerUid: A });
    await expectCode(env.call(B, { action: "reject", peerUid: A }), "failed-precondition", "NOT_PENDING");
    expect(env.req(A, B).status).toBe("accepted");
  });
});

describe("unfriend（Q7 站長 12-08）", () => {
  test("主動方 fr=false、f=false（刪 entry）；被動方 fr=false、f 不變", async () => {
    const env = setup();
    await env.call(A, { action: "request", peerUid: B });
    await env.call(B, { action: "accept", peerUid: A });
    const res = await env.call(A, { action: "unfriend", peerUid: B });
    expect(res).toMatchObject({ entry: null, counts: { following: 0, friends: 0 } });
    expect(env.graph(A).entries[B]).toBeUndefined();
    expect(env.graph(B).entries[A]).toMatchObject({ f: true, fr: false });
    expect(env.graph(B).counts).toEqual({ following: 1, friends: 0 });
    expect(env.inboxIds(B).filter((id) => !id.startsWith("frq_"))).toHaveLength(0);
  });
  test("主動方原本對被動方有 pendingOut（防禦）：保留 entry、f=false", async () => {
    const env = setup({
      [`socialGraph/${A}`]: { entries: { [B]: { f: true, fr: true } }, pendingOut: { [B]: { at: NOW, exp: NOW + 1000 } } },
    });
    await expect(env.call(A, { action: "unfriend", peerUid: B })).resolves.toMatchObject({ entry: { f: false, fr: false } });
  });
  test("不是好友 → 回現況", async () => {
    const env = setup();
    await env.call(A, { action: "follow", peerUid: B });
    await expect(env.call(A, { action: "unfriend", peerUid: B })).resolves.toMatchObject({ entry: { f: true, fr: false } });
  });
  test("被動方名單裡的主動方因此被刪：被動方 avatars 的鍵一起刪；被動方還關注著就保留（顧問 §3.1430 P3-1）", async () => {
    const env = setup();
    await env.call(A, { action: "request", peerUid: B });
    await env.call(B, { action: "accept", peerUid: A });
    await env.call(A, { action: "request", peerUid: C });
    await env.call(C, { action: "accept", peerUid: A });
    expect(Object.keys(env.db.data(`socialGraph/${B}/meta/avatars`))).toContain(A);
    expect(Object.keys(env.db.data(`socialGraph/${C}/meta/avatars`))).toContain(A);
    // B 只當好友、不關注 A；C 仍關注 A
    await env.call(B, { action: "unfollow", peerUid: A });
    await env.call(A, { action: "unfriend", peerUid: B });
    await env.call(A, { action: "unfriend", peerUid: C });
    expect(env.graph(B).entries[A]).toBeUndefined();
    expect(env.db.data(`socialGraph/${B}/meta/avatars`)).not.toHaveProperty(A);
    expect(env.graph(C).entries[A]).toMatchObject({ f: true, fr: false });
    expect(env.db.data(`socialGraph/${C}/meta/avatars`)).toHaveProperty(A);
  });
});

describe("setPrefs", () => {
  test("openNotify 可單獨改；mute 只能設在已存在 entry", async () => {
    const env = setup();
    await env.call(A, { action: "setPrefs", prefs: { openNotify: false } });
    expect(env.graph(A).prefs).toEqual({ openNotify: false });
    await expectCode(env.call(A, { action: "setPrefs", peerUid: B, prefs: { mute: true } }), "invalid-argument", "NO_ENTRY");
    await env.call(A, { action: "follow", peerUid: B });
    await expect(env.call(A, { action: "setPrefs", peerUid: B, prefs: { mute: true } })).resolves.toMatchObject({ entry: { m: true } });
  });
});

describe("節流與清理", () => {
  test("每分鐘上限真的累加：同一分鐘第 21 次操作 → RATE_MINUTE（Opus 審 P3-4）", async () => {
    const env = setup();
    for (let i = 0; i < SOCIAL_RATE_MINUTE_OPS; i += 1) {
      await env.call(A, { action: i % 2 === 0 ? "follow" : "unfollow", peerUid: B });
    }
    expect(env.graph(A).rl.ops).toBe(SOCIAL_RATE_MINUTE_OPS);
    await expectCode(env.call(A, { action: "follow", peerUid: C }), "resource-exhausted", "RATE_MINUTE");
  });
  test("移出名單時刪 avatars 的鍵；同一次只寫一筆 avatars（Opus 審 P3-3）", async () => {
    const env = setup();
    await env.call(A, { action: "follow", peerUid: B });
    await env.call(A, { action: "follow", peerUid: C });
    expect(Object.keys(env.db.data(`socialGraph/${A}/meta/avatars`)).sort()).toEqual([B, C].sort());
    await env.call(A, { action: "unfollow", peerUid: B });
    expect(env.db.data(`socialGraph/${A}/meta/avatars`)).toEqual({ [C]: "https://img.example/阿凱.png" });
    // 好友解除（主動方 entry 刪除）也清
    await env.call(A, { action: "request", peerUid: C });
    await env.call(C, { action: "accept", peerUid: A });
    await env.call(A, { action: "unfriend", peerUid: C });
    expect(env.db.data(`socialGraph/${A}/meta/avatars`)).toEqual({});
  });
  test("每分鐘 20 次 → RATE_MINUTE；下一分鐘重算", async () => {
    const minute = Math.floor(NOW / 60000);
    const env = setup({ [`socialGraph/${A}`]: { rl: { minute, ops: SOCIAL_RATE_MINUTE_OPS } } });
    await expectCode(env.call(A, { action: "follow", peerUid: B }), "resource-exhausted", "RATE_MINUTE");
    await expectCode(env.call(A, { action: "setPrefs", prefs: { openNotify: true } }), "resource-exhausted", "RATE_MINUTE");
    env.setNow(NOW + 60000);
    await expect(env.call(A, { action: "follow", peerUid: B })).resolves.toMatchObject({ ok: true });
    expect(env.graph(A).rl).toMatchObject({ minute: minute + 1, ops: 1 });
  });
  test("寫入時清掉過期 pending、只留今天與昨天的 reqDay／fNoteDay", async () => {
    const env = setup({
      [`socialGraph/${A}`]: {
        entries: { [C]: { f: false, fr: false } },
        pendingOut: { [C]: { at: 1, exp: NOW - 1 } },
        pendingIn: { [uid(1)]: { at: 1, exp: NOW - 1 }, [uid(2)]: { at: 1, exp: NOW + 1 } },
        reqDay: { [uid(3)]: "20261206", [uid(4)]: "20261207", [uid(5)]: DAY },
        fNoteDay: { [uid(6)]: "20261201" },
      },
    });
    await env.call(A, { action: "setPrefs", prefs: { openNotify: true } });
    const g = env.graph(A);
    expect(g.entries).toEqual({});
    expect(g.pendingOut).toEqual({});
    expect(Object.keys(g.pendingIn)).toEqual([uid(2)]);
    expect(g.reqDay).toEqual({ [uid(4)]: "20261207", [uid(5)]: DAY });
    expect(g.fNoteDay).toEqual({});
  });
});

describe("log 與隱私（B.6.3、B.9）", () => {
  test("結構化 log 不含完整 uid；含 action／result／readMs／attempts／firstCallOnInstance", async () => {
    const env = setup();
    await env.call(A, { action: "follow", peerUid: B, opId: "op_123" });
    const line = env.logger.calls.info.map((c) => c[0]).find((s) => s.startsWith("[socialAction]"));
    const fields = JSON.parse(line.replace("[socialAction] ", ""));
    expect(fields).toMatchObject({ action: "follow", result: "ok", attempts: 1, firstCallOnInstance: true, opId: "op_123" });
    expect(typeof fields.readMs).toBe("number");
    expect(line).not.toContain(B);
    expect(line).not.toContain(A);
  });
  test("交易重試 ≥3 次記 warn", async () => {
    const env = setup();
    env.db.failCommits = 2;
    await env.call(A, { action: "follow", peerUid: B });
    expect(env.logger.calls.warn.map((c) => c[0])).toContain("[socialAction] transaction retried");
    expect(env.inbox(B, `flw_${DAY}`).meta.count).toBe(1);
  });
  test("error log 的錯誤訊息遮罩 uid（Opus 審 P3-2）", async () => {
    const env = setup();
    env.db.runTransaction = async () => { throw new Error(`ALREADY_EXISTS users/${B}/inbox/frq_x socialGraph/${A}`); };
    await expect(env.call(A, { action: "follow", peerUid: B })).rejects.toMatchObject({ code: "internal" });
    const logged = JSON.stringify(env.logger.calls.error);
    expect(logged).toContain("ALREADY_EXISTS");
    expect(logged).not.toContain(A);
    expect(logged).not.toContain(B);
  });
  test("只有 NOT_FOUND 才略過收件匣重跑；其他 commit 錯誤只跑一次、回 internal（Opus 審 P3-6）", async () => {
    const env = setup();
    await env.call(A, { action: "request", peerUid: B });
    const commitsBefore = env.db.stats.commits;
    const txBefore = env.db.stats.transactions;
    env.db.beforeCommit = async () => { const e = new Error("ALREADY_EXISTS x"); e.code = 6; throw e; };
    await expect(env.call(B, { action: "accept", peerUid: A })).rejects.toMatchObject({ code: "internal", details: { code: "INTERNAL" } });
    expect(env.db.stats.transactions - txBefore).toBe(1);
    expect(env.db.stats.commits).toBe(commitsBefore);
    expect(env.req(A, B).status).toBe("pending");
  });
  test("非預期錯誤包成 internal，不洩漏內部訊息", async () => {
    const env = setup();
    env.db.runTransaction = async () => { throw new Error("boom secret"); };
    await expect(env.call(A, { action: "follow", peerUid: B })).rejects.toMatchObject({ code: "internal", details: { code: "INTERNAL" } });
  });
});
