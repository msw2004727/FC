"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const {
  createTransferUserTeamCallable, createTransferUserTeamHandler, buildStaffRemoval, buildDedupeId,
} = require("../../functions/team-transfer");
const { MAX_OWNED_TEAMS, createUserTeamHandler } = require("../../functions/user-team-create");

// T-090h transferUserTeam：記憶體版交易模型（同 user-team-create.test.js，非 emulator／真 SDK 驗收）。
// 修正前 functions/team-transfer.js 不存在、index.js 無 transferUserTeam 匯出，本檔全部失敗。
const indexSource = fs.readFileSync(path.join(__dirname, "../../functions/index.js"), "utf8");

class HttpsError extends Error {
  constructor(code, message, details) { super(message); this.code = code; if (details !== undefined) this.details = details; }
}
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const NOW = 1790000000000;
const TEAM_ID = "tm_1789000000000_abc123";
const TEAM = `teams/${TEAM_ID}`;
const OWNER = "users/owner";
const NEW = "users/newbie";
const call = (data = {}, uid = "owner") => ({ auth: { uid }, data: { teamId: TEAM_ID, newOwnerUid: "newbie", requestId: "req_000000001", ...data } });
const base = () => ({
  [TEAM]: {
    id: TEAM_ID, name: "雷霆隊", createdVia: "user_capability", creatorUid: "owner", ownerUid: "owner", captainUid: "owner",
    captain: "Owner", captainName: "Owner", leader: "", leaderUid: null, leaders: [], leaderUids: [], leaderNames: [],
    coaches: [], coachUids: [], coachNames: [], members: 2,
  },
  [OWNER]: { uid: "owner", role: "user", displayName: "Owner", teamIds: [TEAM_ID], teamNames: ["雷霆隊"], teamId: TEAM_ID, teamName: "雷霆隊" },
  [NEW]: { uid: "newbie", role: "user", displayName: "Newbie", teamIds: ["tm_other", TEAM_ID], teamNames: ["Other", "雷霆隊"], teamId: "tm_other", teamName: "Other" },
});

function harness(seed = base(), options = {}) {
  const store = new Map(Object.entries(clone(seed)));
  const versions = new Map([...store.keys()].map(key => [key, 1]));
  let serial = 1;
  let autoId = 0;
  const state = { attempts: 0, writes: [], reads: [], inboxWrites: [], beforeCommit: null, commitError: null, inboxError: null };
  const change = (key, patch) => { store.set(key, { ...(store.get(key) || {}), ...clone(patch) }); versions.set(key, ++serial); };
  const snap = key => ({ id: key.split("/").pop(), exists: store.has(key), data: () => clone(store.get(key)) });
  const doc = key => ({
    kind: "doc", path: key, id: key.split("/").pop(),
    collection: sub => ({ doc: id => doc(`${key}/${sub}/${id || "auto" + (autoId++)}`) }),
    create: async data => {
      if (state.inboxError) throw state.inboxError;
      if (store.has(key)) throw Object.assign(new Error("ALREADY_EXISTS"), { code: 6 });
      change(key, data); state.inboxWrites.push({ path: key, data: clone(data) });
    },
  });
  const query = (name, filters = [], cap = Infinity) => ({
    kind: "query", name, filters, cap,
    where: (field, op, value) => { if (op !== "==") throw new Error("op"); return query(name, [...filters, { field, value }], cap); },
    limit: value => query(name, filters, value),
  });
  const keysFor = q => [...store.keys()].filter(key => key.split("/").slice(0, -1).join("/") === q.name)
    .filter(key => q.filters.every(f => store.get(key)[f.field] === f.value)).sort().slice(0, q.cap);
  const fingerprint = t => t.kind === "doc" ? (versions.get(t.path) || 0)
    : options.phantomQueries ? "phantom" : JSON.stringify(keysFor(t).map(k => [k, versions.get(k)]));
  const db = {
    collection: name => ({ ...query(name), doc: id => doc(name + "/" + id) }),
    runTransaction: jest.fn(async callback => {
      for (let attempt = 1; attempt <= 5; attempt++) {
        state.attempts++;
        const reads = [], writes = [];
        try {
          const tx = {
            get: async target => {
              if (writes.length) throw new Error("Read after write");
              reads.push([target, fingerprint(target)]);
              if (target.kind === "query") {
                const keys = keysFor(target);
                state.reads.push({ attempt, path: `query:${target.name}`, documents: Math.max(1, keys.length), cap: target.cap });
                return { docs: keys.map(snap) };
              }
              state.reads.push({ attempt, path: target.path, documents: 1 });
              return snap(target.path);
            },
            create: (ref, data) => writes.push({ op: "create", path: ref.path, data: clone(data) }),
            update: (ref, data) => writes.push({ op: "update", path: ref.path, data: clone(data), raw: data }),
            set: (ref, data) => writes.push({ op: "set", path: ref.path, data: clone(data), raw: data }),
          };
          const result = await callback(tx);
          await state.beforeCommit?.({ attempt, writes });
          const failure = state.commitError?.(attempt);
          if (failure) throw failure;
          if (reads.some(([t, v]) => fingerprint(t) !== v)) throw Object.assign(new Error("ABORTED private"), { code: 10 });
          if (writes.some(w => w.op === "create" && store.has(w.path))) throw Object.assign(new Error("ALREADY_EXISTS"), { code: 6 });
          if (writes.some(w => w.op === "update" && !store.has(w.path))) throw new Error("NOT_FOUND");
          // 模擬 Admin SDK：值為 undefined 的欄位直接拋錯。
          if (writes.some(w => Object.values(w.raw || w.data || {}).some(v => v === undefined))) throw new Error("Cannot use undefined");
          writes.forEach(w => change(w.path, w.data));
          state.writes.push(...writes.map(w => ({ op: w.op, path: w.path, data: w.data, attempt })));
          return result;
        } catch (error) {
          if (error.code !== 10 || attempt === 5) throw error;
        }
      }
    }),
  };
  const logger = { error: jest.fn() };
  const FieldValue = { serverTimestamp: () => "SERVER_TS" };
  const buildOperationLogPayload = ({ operator, type, typeName, content, now }) => ({
    time: "fixed", operator, type, typeName, content, createdAt: "SERVER_TS", nowMs: now.getTime(),
  });
  const dependencies = { db, HttpsError, FieldValue, buildOperationLogPayload, logger, now: () => NOW };
  return {
    handler: createTransferUserTeamHandler(dependencies), dependencies, db, state, logger, change,
    get: k => clone(store.get(k)), keys: () => [...store.keys()],
  };
}

const opLogs = h => h.state.writes.filter(w => w.path.startsWith("operationLogs/"));
async function denied(h, req, code, reason) {
  const before = { team: h.get(TEAM), owner: h.get(OWNER), newbie: h.get(NEW) };
  await expect(h.handler(req)).rejects.toMatchObject({ code, message: reason });
  expect({ team: h.get(TEAM), owner: h.get(OWNER), newbie: h.get(NEW) }).toEqual(before);
  expect(h.state.writes).toEqual([]);
  expect(h.state.inboxWrites).toEqual([]);
  expect(h.logger.error).toHaveBeenCalledWith("[transferUserTeam] failed", expect.objectContaining({ function: "transferUserTeam", code, reason }));
  expect(JSON.stringify(h.logger.error.mock.calls)).not.toMatch(/owner"|newbie|tm_1789|req_000000001/);
}

// 兩個交易都讀完、都到提交前才放行（promise 互斥替身）；第 2 次以後的 attempt 不等待。
function commitBarrier(count) {
  let arrived = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  return async ({ attempt }) => { if (attempt !== 1) return; arrived += 1; if (arrived === count) release(); await gate; };
}
const errorOf = async promise => promise.then(() => null, error => error);
const NEW_GUARD = "teamOwnerGuards/newbie";

describe("transferUserTeam 正常轉移", () => {
  test("三個擁有者欄位改為新主席、舊主席降為一般成員、單一交易", async () => {
    const h = harness();
    const result = await h.handler(call());
    expect(result).toEqual({
      ok: true, teamId: TEAM_ID, newOwnerUid: "newbie", deduplicated: false,
      notification: { newOwner: "written", oldOwner: "written" },
    });
    expect(h.get(TEAM)).toMatchObject({
      captainUid: "newbie", creatorUid: "newbie", ownerUid: "newbie", captain: "Newbie", captainName: "Newbie",
      createdVia: "user_capability", leaderUids: [], coachUids: [], updatedAt: "SERVER_TS", members: 2,
    });
    // 舊主席保留會籍、users 不變；新主席 teamIds 不變、teamId 已有值不補。
    expect(h.get(OWNER)).toEqual(base()[OWNER]);
    expect(h.get(NEW)).toEqual(base()[NEW]);
    expect(new Set(h.state.writes.map(w => w.attempt)).size).toBe(1);
    expect(h.state.writes.map(w => `${w.op}:${w.path.split("/")[0]}`).sort())
      .toEqual(["create:_regDedupe", "set:operationLogs", "set:teamOwnerGuards", "update:teams"]);
    expect(h.get(NEW_GUARD)).toEqual({ updatedAt: "SERVER_TS", lastAction: "transfer_in", teamId: TEAM_ID });
    // 不觸發角色升級：users 沒有 role 寫入。
    expect(h.state.writes.some(w => w.path.startsWith("users/"))).toBe(false);
  });

  test("讀 6 次（去重＋俱樂部＋兩位使用者＋防護文件＋新主席主席查詢），查詢在所有寫入之前", async () => {
    const h = harness();
    await h.handler(call());
    expect(h.state.reads.map(r => r.path)).toEqual([
      `_regDedupe/${buildDedupeId("owner", "req_000000001")}`, TEAM, OWNER, NEW, NEW_GUARD, "query:teams",
    ]);
    expect(h.state.reads[5].cap).toBe(MAX_OWNED_TEAMS);
  });

  test("計費讀取：5 份單文件＋主席查詢 1 份", async () => {
    const h = harness();
    await h.handler(call());
    expect(h.state.reads.reduce((s, r) => s + r.documents, 0)).toBe(6);
  });

  test("新主席只是別隊的建立者／擁有者／經理／教練（不是主席）：可轉移", async () => {
    const h = harness();
    h.change("teams/tm_n1", { creatorUid: "newbie", ownerUid: "newbie", captainUid: "third" });
    h.change("teams/tm_n2", { leaderUids: ["newbie"], coachUids: ["newbie"], captainUid: "third" });
    await expect(h.handler(call())).resolves.toMatchObject({ ok: true, deduplicated: false });
    expect(h.get(TEAM).creatorUid).toBe("newbie");
  });

  test("新主席在教練／經理名單時也移出，只剩主席身分", async () => {
    const h = harness();
    h.change(TEAM, {
      leader: "Newbie", leaderUid: "newbie", leaders: ["Newbie", "L2"], leaderUids: ["newbie", "l2"], leaderNames: ["Newbie", "L2"],
      coaches: ["Owner", "Newbie", "C1"], coachUids: ["owner", "newbie", "c1"], coachNames: ["Owner", "Newbie", "C1"],
    });
    await h.handler(call());
    expect(h.get(TEAM)).toMatchObject({
      captainUid: "newbie", leader: "L2", leaderUid: "l2", leaders: ["L2"], leaderUids: ["l2"], leaderNames: ["L2"],
      coaches: ["C1"], coachUids: ["c1"], coachNames: ["C1"],
    });
  });

  test("舊主席 teamIds 不含本隊時不寫他的 users 文件（即使 teamId 空）", async () => {
    const h = harness();
    h.change(OWNER, { teamIds: ["tm_other"], teamNames: ["Other"], teamId: null, teamName: null });
    await expect(h.handler(call())).resolves.toMatchObject({ ok: true });
    expect(h.state.writes.some(w => w.path === OWNER)).toBe(false);
    expect(h.get(OWNER)).toMatchObject({ teamIds: ["tm_other"], teamId: null });
  });

  test("舊主席原本也在經理／教練名單時一併清掉，名字陣列成對移除", async () => {
    const h = harness();
    h.change(TEAM, {
      leader: "Owner", leaderUid: "owner", leaders: ["Owner", "L2"], leaderUids: ["owner", "l2"], leaderNames: ["Owner", "L2"],
      coaches: ["C1", "Owner"], coachUids: ["c1", "owner"], coachNames: ["C1", "Owner"],
    });
    await h.handler(call());
    expect(h.get(TEAM)).toMatchObject({
      leader: "L2", leaderUid: "l2", leaders: ["L2"], leaderUids: ["l2"], leaderNames: ["L2"],
      coaches: ["C1"], coachUids: ["c1"], coachNames: ["C1"],
    });
  });

  test("buildStaffRemoval 舊主席不在幹部名單時不動任何欄位", () => {
    expect(buildStaffRemoval({ leaderUids: ["x"], coachUids: ["y"], leaderUid: "x" }, "owner")).toEqual({});
  });

  test("teamId／teamName 空才補，teamIds 不變", async () => {
    const h = harness();
    h.change(NEW, { teamId: null, teamName: "" });
    h.change(OWNER, { teamName: "" });
    await h.handler(call());
    expect(h.get(NEW)).toMatchObject({ teamId: TEAM_ID, teamName: "雷霆隊", teamIds: ["tm_other", TEAM_ID] });
    expect(h.get(OWNER)).toMatchObject({ teamId: TEAM_ID, teamName: "雷霆隊", teamIds: [TEAM_ID] });
    const userWrites = h.state.writes.filter(w => w.path.startsWith("users/"));
    expect(userWrites.map(w => w.data)).toEqual(expect.arrayContaining([{ teamId: TEAM_ID, teamName: "雷霆隊" }, { teamName: "雷霆隊" }]));
    userWrites.forEach(w => expect(Object.keys(w.data).every(k => ["teamId", "teamName"].includes(k))).toBe(true));
  });

  test("轉移後新主席可再轉回（舊主席已無擁有者身分，不能再轉）", async () => {
    const h = harness();
    await h.handler(call());
    const writes = h.state.writes.length;
    await expect(h.handler(call({ requestId: "req_000000002", newOwnerUid: "newbie" })))
      .rejects.toMatchObject({ code: "permission-denied", message: "TEAM_TRANSFER_DENIED" });
    expect(h.state.writes).toHaveLength(writes);
    await expect(h.handler(call({ requestId: "req_back00001", newOwnerUid: "owner" }, "newbie"))).resolves.toMatchObject({ ok: true });
    expect(h.get(TEAM)).toMatchObject({ captainUid: "owner", creatorUid: "owner", ownerUid: "owner" });
  });
});

describe("transferUserTeam 稽核與通知", () => {
  test("operationLogs type team_transfer，內容不含 UID 以外的秘密", async () => {
    const h = harness();
    await h.handler(call());
    const [log] = opLogs(h);
    expect(log.op).toBe("set");
    expect(log.path).toMatch(new RegExp(`^operationLogs/op_${NOW}_[a-z0-9]+$`));
    expect(log.data).toEqual({
      time: "fixed", operator: "Owner", type: "team_transfer", typeName: "轉移俱樂部主席",
      content: "Owner 將「雷霆隊」的主席轉移給「Newbie」", createdAt: "SERVER_TS", nowMs: NOW,
      actorUid: "owner", targetUid: "newbie", teamId: TEAM_ID, source: "callable",
      // 顧問 §3.1367：轉移前三個擁有者欄位原值，供管理員復原。
      previousOwners: { captainUid: "owner", creatorUid: "owner", ownerUid: "owner" },
    });
  });

  test("operator 無 displayName 時用角色標籤", async () => {
    const h = harness(); h.change(OWNER, { displayName: "" , name: "本名" });
    await h.handler(call());
    expect(opLogs(h)[0].data).toMatchObject({ operator: "一般用戶", content: "本名 將「雷霆隊」的主席轉移給「Newbie」" });
  });

  test("兩封站內信：收件人、文案、系統寄件", async () => {
    const h = harness();
    await h.handler(call());
    expect(h.state.inboxWrites).toHaveLength(2);
    const byUser = Object.fromEntries(h.state.inboxWrites.map(w => [w.path.split("/")[1], w]));
    expect(byUser.newbie.path).toMatch(/^users\/newbie\/inbox\//);
    expect(byUser.newbie.data).toMatchObject({
      title: "俱樂部主席轉移", body: "「Owner」已將「雷霆隊」俱樂部的主席轉移給您。",
      type: "system", typeName: "系統", senderName: "系統", fromUid: "owner", read: false, createdAt: "SERVER_TS",
    });
    expect(byUser.newbie.data.id).toBe(byUser.newbie.path.split("/").pop());
    expect(byUser.owner.data).toMatchObject({
      title: "俱樂部主席轉移", body: "您已將「雷霆隊」俱樂部的主席轉移給「Newbie」，您仍保留一般成員身分。",
    });
  });

  test("通知失敗不回滾轉移，只記錄", async () => {
    const h = harness();
    h.state.inboxError = Object.assign(new Error("secret newbie"), { code: "unavailable" });
    const result = await h.handler(call());
    expect(result).toMatchObject({ ok: true, notification: { newOwner: "failed", oldOwner: "failed" } });
    expect(h.get(TEAM).captainUid).toBe("newbie");
    expect(h.logger.error).toHaveBeenCalledWith("[transferUserTeam] notification failed", expect.objectContaining({ stage: "notify", code: "unavailable" }));
    expect(JSON.stringify(h.logger.error.mock.calls)).not.toMatch(/secret|newbie/);
  });
});

describe("transferUserTeam 拒絕條件", () => {
  test("未登入", async () => {
    await expect(harness().handler({ data: call().data })).rejects.toMatchObject({ code: "unauthenticated", message: "AUTH_REQUIRED" });
  });
  test("非擁有者（一般成員）不能轉", async () => {
    const h = harness(); h.change("users/member", { uid: "member", teamIds: [TEAM_ID] });
    await denied(h, call({}, "member"), "permission-denied", "TEAM_TRANSFER_DENIED");
  });
  test("隊內教練／經理（非 OWNER_FIELDS）不能轉", async () => {
    const h = harness(); h.change(TEAM, { coachUids: ["coachy"], leaderUids: ["leady"] });
    await denied(h, call({}, "coachy"), "permission-denied", "TEAM_TRANSFER_DENIED");
    await denied(h, call({}, "leady"), "permission-denied", "TEAM_TRANSFER_DENIED");
  });
  test("新主席不是成員", async () => {
    const h = harness(); h.change(NEW, { teamIds: ["tm_other"], teamId: "tm_other" });
    await denied(h, call(), "failed-precondition", "NEW_OWNER_NOT_MEMBER");
  });
  test("只有 teamId 單值、teamIds 不含本隊也視為非成員", async () => {
    const h = harness(); h.change(NEW, { teamIds: [], teamId: TEAM_ID });
    await denied(h, call(), "failed-precondition", "NEW_OWNER_NOT_MEMBER");
  });
  test("新主席文件不存在／身分不符", async () => {
    const seed = base(); delete seed[NEW];
    await denied(harness(seed), call(), "not-found", "NEW_OWNER_NOT_FOUND");
    const h = harness(); h.change(NEW, { uid: "someone" });
    await denied(h, call(), "failed-precondition", "NEW_OWNER_IDENTITY_MISMATCH");
  });
  test("新主席在交易期間成為主席：重試時被拒", async () => {
    const h = harness(base(), { phantomQueries: true });
    h.state.beforeCommit = ({ attempt }) => {
      if (attempt === 1) { h.change("teams/tm_race", { captainUid: "newbie" }); h.change(NEW_GUARD, { lastAction: "create", teamId: "tm_race" }); }
    };
    await expect(h.handler(call())).rejects.toMatchObject({ code: "resource-exhausted", message: "NEW_OWNER_ALREADY_OWNS_TEAM" });
    expect(h.state.attempts).toBe(2);
    expect(h.get(TEAM).captainUid).toBe("owner");
  });
  test("新主席已是自建俱樂部主席：拒絕，不帶 details", async () => {
    const seed = base(); seed["teams/tm_mine"] = { name: "新主席的隊", captainUid: "newbie", createdVia: "user_capability" };
    const h = harness(seed);
    await denied(h, call(), "resource-exhausted", "NEW_OWNER_ALREADY_OWNS_TEAM");
    const error = await errorOf(harness(seed).handler(call()));
    expect(error.details).toBeUndefined();
    expect(JSON.stringify(h.logger.error.mock.calls)).not.toMatch(/新主席的隊/);
  });
  test("新主席已是官方俱樂部主席也被拒", async () => {
    const seed = base(); seed["teams/tm_official"] = { captainUid: "newbie" };
    await denied(harness(seed), call(), "resource-exhausted", "NEW_OWNER_ALREADY_OWNS_TEAM");
  });
  test("官方俱樂部被轉、新主席已是別隊主席也被拒", async () => {
    const seed = base(); delete seed[TEAM].createdVia;
    seed["teams/tm_mine"] = { captainUid: "newbie" };
    await denied(harness(seed), call(), "resource-exhausted", "NEW_OWNER_ALREADY_OWNS_TEAM");
  });
  test("防護文件 merge：保留新主席建立時的冪等欄位", async () => {
    const seed = base();
    seed[NEW_GUARD] = { createRequestId: "req_x_000001", createTeamId: "tm_1789000000000_zzzzzz", lastAction: "create", teamId: "tm_1789000000000_zzzzzz" };
    const h = harness(seed);
    await h.handler(call());
    expect(h.get(NEW_GUARD)).toEqual({ createRequestId: "req_x_000001", createTeamId: "tm_1789000000000_zzzzzz", lastAction: "transfer_in", teamId: TEAM_ID, updatedAt: "SERVER_TS" });
  });
  test("新主席＝自己", async () => {
    await denied(harness(), call({ newOwnerUid: "owner" }), "invalid-argument", "TRANSFER_TO_SELF");
  });
  // 12-07 俱樂部統一（站長 Q3）：取代「非自建俱樂部必拒」；非 user_capability（含變體）一律當官方俱樂部放行，且不查自建上限。
  test.each([
    ["無 createdVia（legacy）", undefined],
    ["管理端標記", "admin"],
    ["大小寫變體", "USER_CAPABILITY"],
    ["含空白變體", "user_capability "],
  ])("非自建俱樂部的擁有者可轉移，仍查新主席是否已是主席：%s", async (_label, createdVia) => {
    const seed = base();
    if (createdVia === undefined) delete seed[TEAM].createdVia; else seed[TEAM].createdVia = createdVia;
    const h = harness(seed);
    h.change("teams/tm_n0", { creatorUid: "newbie", createdVia: "user_capability", captainUid: "third" });
    await expect(h.handler(call())).resolves.toMatchObject({ ok: true, deduplicated: false });
    expect(h.get(TEAM)).toMatchObject({ captainUid: "newbie", creatorUid: "newbie", ownerUid: "newbie" });
    expect(h.state.reads.some(r => r.path === "query:teams")).toBe(true);
  });
  test("俱樂部不存在", async () => {
    await denied(harness(), call({ teamId: "tm_1789000000000_zzzzzz" }), "not-found", "TEAM_NOT_FOUND");
  });
  test.each([
    [{ createdVia: "user_capability" }], [{ captainUid: "x" }], [{ ownerUid: "owner" }], [{ team: {} }],
  ])("請求帶額外欄位（含偽造 createdVia／擁有者）一律拒絕：%j", async patch => {
    await denied(harness(), call(patch), "invalid-argument", "TRANSFER_USER_TEAM_UNKNOWN_FIELD");
  });
  test.each([
    [{ teamId: "" }], [{ teamId: `teams/${TEAM_ID}` }], [{ teamId: ` ${TEAM_ID}` }], [{ teamId: ".." }],
    [{ newOwnerUid: "" }], [{ newOwnerUid: "a/b" }], [{ newOwnerUid: 5 }], [{ newOwnerUid: " newbie" }],
  ])("不合格 id 拒絕：%j", async patch => {
    await denied(harness(), call(patch), "invalid-argument", "TRANSFER_USER_TEAM_INVALID_INPUT");
  });
  test.each([undefined, "", "short", "a/b/c/d/e", "x".repeat(65)])("不合格 requestId %p 拒絕", async requestId => {
    await denied(harness(), call({ requestId }), "invalid-argument", "TRANSFER_USER_TEAM_INVALID_REQUEST_ID");
  });
});

describe("transferUserTeam 提權攻擊", () => {
  test("轉給非成員（拉外人進來當主席）被拒", async () => {
    const h = harness(); h.change("users/outsider", { uid: "outsider", role: "user", teamIds: ["tm_other"] });
    await denied(h, call({ newOwnerUid: "outsider" }), "failed-precondition", "NEW_OWNER_NOT_MEMBER");
  });
  test("轉走他人的自建俱樂部被拒（即使自己是該隊成員）", async () => {
    const seed = base();
    seed[TEAM] = { ...seed[TEAM], creatorUid: "victim", ownerUid: "victim", captainUid: "victim" };
    seed["users/victim"] = { uid: "victim" };
    const h = harness(seed);
    await denied(h, call(), "permission-denied", "TEAM_TRANSFER_DENIED");
    // 另一位成員也不能把他人的隊轉給別人。
    await denied(h, call({ newOwnerUid: "owner" }, "newbie"), "permission-denied", "TEAM_TRANSFER_DENIED");
  });
  test("一般成員不能轉移 legacy 俱樂部（12-07 開放官方俱樂部後仍只限擁有者與管理員）", async () => {
    const seed = base(); delete seed[TEAM].createdVia;
    await denied(harness(seed), call({ newOwnerUid: "owner" }, "newbie"), "permission-denied", "TEAM_TRANSFER_DENIED");
  });
  test.each(["coach", "captain", "venue_owner", "user"])("角色 %s 沒有 team.manage_all 不能代轉別人的俱樂部", async role => {
    const seed = base();
    seed["users/other"] = { uid: "other", role, displayName: "Other" };
    seed[`rolePermissions/${role}`] = { permissions: ["team.manage_own", "team.manage_self", "team.review_join"] };
    const h = harness(seed);
    await denied(h, call({}, "other"), "permission-denied", "TEAM_TRANSFER_DENIED");
  });
  test("停用的個別授權（enabled:false）不能代轉", async () => {
    const seed = base();
    seed["users/other"] = { uid: "other", role: "user" };
    seed["userPermissionGrants/other"] = { permissions: ["team.manage_all"], enabled: false };
    await denied(harness(seed), call({}, "other"), "permission-denied", "TEAM_TRANSFER_DENIED");
  });
  test("user 角色的角色權限文件即使列了 team.manage_all 也不算（同 Rules hasPerm）", async () => {
    const seed = base();
    seed["users/other"] = { uid: "other", role: "user" };
    seed["rolePermissions/user"] = { permissions: ["team.manage_all"] };
    await denied(harness(seed), call({}, "other"), "permission-denied", "TEAM_TRANSFER_DENIED");
  });
});

describe("transferUserTeam 管理員代轉（12-07 俱樂部統一 Q3）", () => {
  const officialSeed = () => {
    const seed = base();
    delete seed[TEAM].createdVia;
    seed[TEAM].creatorUid = "founder";
    seed[TEAM].ownerUid = null;
    seed[TEAM].coachUids = ["owner"]; seed[TEAM].coaches = ["Owner"]; seed[TEAM].coachNames = ["Owner"];
    seed["users/boss"] = { uid: "boss", role: "admin", displayName: "Boss" };
    return seed;
  };
  test.each([
    ["admin", seed => seed],
    ["super_admin", seed => { seed["users/boss"].role = "super_admin"; return seed; }],
    ["rolePermissions 有 team.manage_all", seed => {
      seed["users/boss"].role = "staff_x"; seed["rolePermissions/staff_x"] = { permissions: ["team.manage_all"] }; return seed;
    }],
    ["個別授權有 team.manage_all", seed => {
      seed["users/boss"].role = "user"; seed["userPermissionGrants/boss"] = { permissions: ["team.manage_all"] }; return seed;
    }],
  ])("%s 可代轉：舊主席＝captainUid，降級與通知對象是舊主席", async (_label, tweak) => {
    const h = harness(tweak(officialSeed()));
    const result = await h.handler(call({}, "boss"));
    expect(result).toEqual({
      ok: true, teamId: TEAM_ID, newOwnerUid: "newbie", deduplicated: false,
      notification: { newOwner: "written", oldOwner: "written" },
    });
    expect(h.get(TEAM)).toMatchObject({
      captainUid: "newbie", creatorUid: "newbie", ownerUid: "newbie", captain: "Newbie", coachUids: [], coaches: [],
    });
    // 呼叫者（管理員）的 users 不動；舊主席保留會籍。
    expect(h.get("users/boss")).toEqual(tweak(officialSeed())["users/boss"]);
    expect(h.get(OWNER)).toEqual(base()[OWNER]);
    const inbox = h.state.inboxWrites.map(w => [w.path.split("/")[1], w.data.body]);
    expect(inbox).toEqual([
      ["newbie", "管理員已將「雷霆隊」俱樂部的主席轉移給您。"],
      ["owner", "管理員已將「雷霆隊」俱樂部的主席轉移給「Newbie」，您仍保留一般成員身分。"],
    ]);
    expect(opLogs(h)[0].data).toMatchObject({ actorUid: "boss", targetUid: "newbie", type: "team_transfer" });
    expect(opLogs(h)[0].data.content).toBe("Boss 代為將「雷霆隊」的主席由「Owner」轉移給「Newbie」");
    expect(h.state.reads.some(r => r.path === "query:teams")).toBe(false);
    expect(h.get(NEW_GUARD)).toMatchObject({ lastAction: "transfer_in", teamId: TEAM_ID });
  });
  test.each([
    ["admin", seed => seed],
    ["super_admin", seed => { seed["users/boss"].role = "super_admin"; return seed; }],
    ["rolePermissions 有 team.manage_all", seed => {
      seed["users/boss"].role = "staff_x"; seed["rolePermissions/staff_x"] = { permissions: ["team.manage_all"] }; return seed;
    }],
    ["個別授權有 team.manage_all", seed => {
      seed["users/boss"].role = "user"; seed["userPermissionGrants/boss"] = { permissions: ["team.manage_all"] }; return seed;
    }],
  ])("%s 代轉給已是別隊主席的人：成功", async (_label, tweak) => {
    const seed = tweak(officialSeed());
    seed["teams/tm_mine"] = { captainUid: "newbie" };
    const h = harness(seed);
    await expect(h.handler(call({}, "boss"))).resolves.toMatchObject({ ok: true });
    expect(h.get(TEAM).captainUid).toBe("newbie");
    expect(h.state.reads.some(r => r.path === "query:teams")).toBe(false);
    expect(h.get(NEW_GUARD)).toMatchObject({ lastAction: "transfer_in", teamId: TEAM_ID });
  });
  test("代轉給現任主席回 TRANSFER_TO_SELF", async () => {
    await denied(harness(officialSeed()), call({ newOwnerUid: "owner" }, "boss"), "invalid-argument", "TRANSFER_TO_SELF");
  });
  test("原本沒有主席（captainUid 空）時只設新主席、只通知新主席", async () => {
    const seed = officialSeed(); seed[TEAM].captainUid = ""; seed[TEAM].captain = "";
    const h = harness(seed);
    const result = await h.handler(call({}, "boss"));
    expect(result.notification).toEqual({ newOwner: "written" });
    expect(h.get(TEAM)).toMatchObject({ captainUid: "newbie", creatorUid: "newbie", ownerUid: "newbie" });
  });
  test("代轉自建俱樂部給已是主席的人：成功", async () => {
    const seed = base(); seed["users/boss"] = { uid: "boss", role: "admin" };
    const h = harness(seed);
    h.change("teams/tm_mine", { captainUid: "newbie" });
    await expect(h.handler(call({}, "boss"))).resolves.toMatchObject({ ok: true });
    expect(h.get(TEAM).captainUid).toBe("newbie");
  });
  test("代轉仍要求新主席是成員", async () => {
    const h = harness(officialSeed()); h.change("users/outsider", { uid: "outsider", role: "user", teamIds: ["tm_other"] });
    await denied(h, call({ newOwnerUid: "outsider" }, "boss"), "failed-precondition", "NEW_OWNER_NOT_MEMBER");
  });
  test("舊格式俱樂部：會籍比對公開 id 欄位，主隊補值用公開 id", async () => {
    const seed = officialSeed();
    seed[TEAM].id = "legacy_pub_1";
    seed[NEW] = { uid: "newbie", role: "user", displayName: "Newbie", teamIds: ["legacy_pub_1"], teamNames: ["雷霆隊"] };
    const h = harness(seed);
    await h.handler(call({}, "boss"));
    expect(h.get(NEW)).toMatchObject({ teamId: "legacy_pub_1", teamName: "雷霆隊" });
  });
  // Opus 審 F3：官方俱樂部新主席只有單數 teamId 也算成員（自建維持只認 teamIds，見「只有 teamId 單值」案例）。
  test("官方俱樂部：新主席只有單數 teamId 也算成員", async () => {
    const seed = officialSeed();
    seed[NEW] = { uid: "newbie", role: "user", displayName: "Newbie", teamIds: [], teamId: TEAM_ID };
    const result = await harness(seed).handler(call({}, "boss"));
    expect(result.ok).toBe(true);
  });
  // Flash 初審 #5：自建俱樂部只認文件 id（同通知本隊檢查），不認 teams.id 欄位。
  test("自建俱樂部：新主席只有公開 id 不算成員", async () => {
    const seed = base(); seed["users/boss"] = { uid: "boss", role: "admin" };
    seed[TEAM].id = "uc_pub_1";
    seed[NEW] = { uid: "newbie", role: "user", displayName: "Newbie", teamIds: ["uc_pub_1"] };
    await denied(harness(seed), call({}, "boss"), "failed-precondition", "NEW_OWNER_NOT_MEMBER");
  });
  // 顧問 §3.1371（站長 §3.1370 只認現任主席）：captainUid 有值時，建立者／擁有者不得自行發起轉移。
  test.each([
    ["建立者", seed => seed, "founder"],
    ["擁有者", seed => { seed[TEAM].ownerUid = "keeper"; return seed; }, "keeper"],
  ])("舊格式俱樂部的%s（非現任主席）不得發起轉移", async (_label, tweak, uid) => {
    const seed = tweak(officialSeed());
    seed[`users/${uid}`] = { uid, role: "user", displayName: "X", teamIds: [TEAM_ID] };
    const h = harness(seed);
    await denied(h, call({}, uid), "permission-denied", "TEAM_TRANSFER_DENIED");
    expect(h.get(TEAM)).toEqual(seed[TEAM]);
    expect(h.state.inboxWrites).toEqual([]);
  });
  test("captainUid 空時建立者可發起：舊主席＝發起人本人，發起人不會收到被移除通知", async () => {
    const seed = officialSeed();
    seed[TEAM].captainUid = ""; seed[TEAM].captain = ""; seed[TEAM].ownerUid = "keeper";
    seed["users/founder"] = { uid: "founder", role: "user", displayName: "Founder", teamIds: [TEAM_ID] };
    seed["users/keeper"] = { uid: "keeper", role: "user", displayName: "Keeper" };
    const h = harness(seed);
    const result = await h.handler(call({}, "founder"));
    expect(result.notification).toEqual({ newOwner: "written", oldOwner: "written", formerOwner: "written" });
    expect(h.get(TEAM)).toMatchObject({ captainUid: "newbie", creatorUid: "newbie", ownerUid: "newbie" });
    const inbox = h.state.inboxWrites.map(w => [w.path.split("/")[1], w.data.body]);
    expect(inbox).toEqual([
      ["newbie", "「Founder」已將「雷霆隊」俱樂部的主席轉移給您。"],
      ["founder", "您已將「雷霆隊」俱樂部的主席轉移給「Newbie」，您仍保留一般成員身分。"],
      ["keeper", "「雷霆隊」俱樂部的主席已轉移給「Newbie」，您不再是這個俱樂部的建立者／擁有者。"],
    ]);
    expect(inbox.filter(([uid, body]) => uid === "founder" && body.includes("不再是"))).toEqual([]);
    expect(opLogs(h)[0].data.content).toBe("Founder 將「雷霆隊」的主席轉移給「Newbie」");
  });
  // Opus 增量審 #2：鎖定 isTransferOwner 的正規化邊界。
  test.each([
    ["只有空白", "  "], ["數字", 42], ["null", null],
  ])("captainUid 為%s時改認建立者", async (_label, captain) => {
    const seed = officialSeed(); seed[TEAM].captainUid = captain;
    seed["users/founder"] = { uid: "founder", role: "user", displayName: "Founder", teamIds: [TEAM_ID] };
    expect((await harness(seed).handler(call({}, "founder"))).ok).toBe(true);
  });
  test("captainUid 前後帶空白時，本人也不得自行發起（嚴格比對，同 Rules）", async () => {
    const seed = officialSeed(); seed[TEAM].captainUid = " owner ";
    await denied(harness(seed), call({}, "owner"), "permission-denied", "TEAM_TRANSFER_DENIED");
  });
  test("captainUid 空時擁有者本人可發起", async () => {
    const seed = officialSeed();
    seed[TEAM].captainUid = ""; seed[TEAM].ownerUid = "keeper";
    seed["users/keeper"] = { uid: "keeper", role: "user", displayName: "Keeper", teamIds: [TEAM_ID] };
    const h = harness(seed);
    expect((await h.handler(call({}, "keeper"))).ok).toBe(true);
    expect(h.state.inboxWrites.filter(w => w.path.split("/")[1] === "keeper" && w.data.body.includes("不再是"))).toEqual([]);
  });
  test("captainUid 有值時，同時是管理員的建立者走代轉", async () => {
    const seed = officialSeed();
    seed["users/founder"] = { uid: "founder", role: "admin", displayName: "Founder", teamIds: [TEAM_ID] };
    const h = harness(seed);
    const result = await h.handler(call({}, "founder"));
    expect(result.notification).toEqual({ newOwner: "written", oldOwner: "written", formerCreator: "written" });
    expect(opLogs(h)[0].data.content).toBe("Founder 代為將「雷霆隊」的主席由「Owner」轉移給「Newbie」");
  });
  test("管理員代轉舊格式俱樂部：建立者與擁有者是另兩人時各收一則通知；不存在的 users 不發；與新主席同人不發", async () => {
    const seed = officialSeed();
    seed[TEAM].ownerUid = "keeper";
    seed["users/founder"] = { uid: "founder", role: "user", displayName: "Founder" };
    seed["users/keeper"] = { uid: "keeper", role: "user", displayName: "Keeper" };
    const h = harness(seed);
    const result = await h.handler(call({}, "boss"));
    expect(result.notification).toEqual({ newOwner: "written", oldOwner: "written", formerCreator: "written", formerOwner: "written" });
    expect(opLogs(h)[0].data.previousOwners).toEqual({ captainUid: "owner", creatorUid: "founder", ownerUid: "keeper" });
    const noDoc = officialSeed(); // founder 沒有 users 文件
    expect((await harness(noDoc).handler(call({}, "boss"))).notification).toEqual({ newOwner: "written", oldOwner: "written" });
    const same = officialSeed(); same[TEAM].creatorUid = "newbie";
    expect((await harness(same).handler(call({}, "boss"))).notification).toEqual({ newOwner: "written", oldOwner: "written" });
  });
  test("建立者與擁有者同一人：只發一則 formerCreator；previousOwners 存原始值", async () => {
    const seed = officialSeed();
    seed[TEAM].ownerUid = "founder";
    seed["users/founder"] = { uid: "founder", role: "user", displayName: "Founder" };
    const h = harness(seed);
    const result = await h.handler(call({}, "boss"));
    expect(result.notification).toEqual({ newOwner: "written", oldOwner: "written", formerCreator: "written" });
    expect(h.state.inboxWrites.filter(w => w.path.split("/")[1] === "founder")).toHaveLength(1);
    const raw = officialSeed(); delete raw[TEAM].ownerUid;
    const h2 = harness(raw);
    await h2.handler(call({}, "boss"));
    expect(opLogs(h2)[0].data.previousOwners).toEqual({ captainUid: "owner", creatorUid: "founder", ownerUid: null });
    // Opus 審 F2-#3：原值帶空白或非字串時照原樣保存；通知仍依正規化後的 uid 發。
    const odd = officialSeed(); odd[TEAM].creatorUid = " founder "; odd[TEAM].ownerUid = 42;
    odd["users/founder"] = { uid: "founder", role: "user", displayName: "Founder" };
    const h3 = harness(odd);
    const r3 = await h3.handler(call({}, "boss"));
    expect(r3.notification).toEqual({ newOwner: "written", oldOwner: "written", formerCreator: "written" });
    expect(opLogs(h3)[0].data.previousOwners).toEqual({ captainUid: "owner", creatorUid: " founder ", ownerUid: 42 });
  });
  test("管理員的 users 身分不符時 fail-closed", async () => {
    const h = harness(officialSeed()); h.change("users/boss", { lineUserId: "someone" });
    await denied(h, call({}, "boss"), "failed-precondition", "USER_IDENTITY_MISMATCH");
  });
  test("呼叫者 users 文件身分不符時 fail-closed", async () => {
    const h = harness(); h.change(OWNER, { lineUserId: "other" });
    await denied(h, call(), "failed-precondition", "USER_IDENTITY_MISMATCH");
  });
});

describe("transferUserTeam 冪等與並發", () => {
  test("同一 requestId 重送：回同一結果、不再寫、不再通知", async () => {
    const h = harness();
    await h.handler(call());
    const writes = h.state.writes.length;
    const second = await h.handler(call());
    expect(second).toEqual({ ok: true, teamId: TEAM_ID, newOwnerUid: "newbie", deduplicated: true, notification: null });
    expect(h.state.writes).toHaveLength(writes);
    expect(h.state.inboxWrites).toHaveLength(2);
    expect(h.get(`_regDedupe/${buildDedupeId("owner", "req_000000001")}`)).toMatchObject({
      callerUid: "owner", kind: "team_transfer", teamId: TEAM_ID, newOwnerUid: "newbie", createdAt: "SERVER_TS",
    });
  });
  test("同一 requestId 換參數重送被拒", async () => {
    const h = harness(); await h.handler(call());
    h.change("users/third", { uid: "third", teamIds: [TEAM_ID] });
    await expect(h.handler(call({ newOwnerUid: "third" }))).rejects.toMatchObject({ code: "failed-precondition", message: "TRANSFER_REQUEST_ID_CONFLICT" });
    expect(h.get(TEAM).captainUid).toBe("newbie");
  });
  test("去重 key 含 callerUid：他人同 requestId 不會撞到", () => {
    expect(buildDedupeId("a", "req_000000001")).not.toBe(buildDedupeId("b", "req_000000001"));
  });
  test("報名路徑刻意以同 id 種的去重文件（無 kind、callerUid 為他人）不會被當成已轉移", async () => {
    const h = harness();
    // registerForEvent 的 _regDedupe 文件形狀：{ callerUid, createdAt, expiresAt }，id＝客戶端 requestId。
    h.change(`_regDedupe/${buildDedupeId("owner", "req_000000001")}`, { callerUid: "attacker", createdAt: "x" });
    await denied(h, call(), "failed-precondition", "TRANSFER_REQUEST_ID_CONFLICT");
    h.change(`_regDedupe/${buildDedupeId("owner", "req_000000001")}`, { callerUid: "owner", teamId: TEAM_ID, newOwnerUid: "newbie" });
    await expect(h.handler(call())).rejects.toMatchObject({ message: "TRANSFER_REQUEST_ID_CONFLICT" });
  });
  test("並發兩次轉移（不同 requestId、不同新主席）只成功一次", async () => {
    const h = harness();
    h.change("users/third", { uid: "third", displayName: "Third", teamIds: [TEAM_ID] });
    // 第一個請求讀完、提交前，另一個轉移已先提交（交易內重讀 team 版本不同 → ABORTED → 重試時已非擁有者）。
    h.state.beforeCommit = ({ attempt }) => {
      if (attempt === 1) {
        h.state.beforeCommit = null;
        h.change(TEAM, { captainUid: "third", creatorUid: "third", ownerUid: "third" });
      }
    };
    await expect(h.handler(call())).rejects.toMatchObject({ code: "permission-denied", message: "TEAM_TRANSFER_DENIED" });
    expect(h.state.attempts).toBe(2);
    expect(h.get(TEAM)).toMatchObject({ captainUid: "third", ownerUid: "third", creatorUid: "third" });
    expect(opLogs(h)).toEqual([]);
  });
  test("並發同一 requestId：重試時看到去重文件，回 deduplicated", async () => {
    const h = harness();
    const dedupeKey = `_regDedupe/${buildDedupeId("owner", "req_000000001")}`;
    h.state.beforeCommit = ({ attempt }) => {
      if (attempt === 1) h.change(dedupeKey, { callerUid: "owner", kind: "team_transfer", teamId: TEAM_ID, newOwnerUid: "newbie" });
    };
    await expect(h.handler(call())).resolves.toMatchObject({ deduplicated: true, notification: null });
    expect(h.state.writes).toEqual([]);
  });
  test("新主席在交易期間離隊：重試時重讀而拒絕", async () => {
    const h = harness();
    h.state.beforeCommit = ({ attempt }) => { if (attempt === 1) h.change(NEW, { teamIds: ["tm_other"] }); };
    await expect(h.handler(call())).rejects.toMatchObject({ code: "failed-precondition", message: "NEW_OWNER_NOT_MEMBER" });
    expect(h.get(TEAM).captainUid).toBe("owner");
  });
  test("兩個不同俱樂部同時轉給同一人：只成功一個", async () => {
    const TEAM2_ID = "tm_1789000000000_def456";
    const seed = base();
    seed[`teams/${TEAM2_ID}`] = { ...base()[TEAM], id: TEAM2_ID, name: "第二隊", creatorUid: "owner2", ownerUid: "owner2", captainUid: "owner2", captain: "Owner2", captainName: "Owner2" };
    seed["users/owner2"] = { uid: "owner2", role: "user", displayName: "Owner2", teamIds: [TEAM2_ID], teamId: TEAM2_ID, teamName: "第二隊" };
    seed[NEW] = { ...base()[NEW], teamIds: ["tm_other", TEAM_ID, TEAM2_ID], teamNames: ["Other", "雷霆隊", "第二隊"] };
    const h = harness(seed, { phantomQueries: true });
    h.state.beforeCommit = commitBarrier(2);
    const results = await Promise.allSettled([
      h.handler(call()),
      h.handler(call({ teamId: TEAM2_ID, requestId: "req_000000002" }, "owner2")),
    ]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find(r => r.status === "rejected").reason).toMatchObject({ code: "resource-exhausted", message: "NEW_OWNER_ALREADY_OWNS_TEAM" });
    expect([h.get(TEAM).captainUid, h.get(`teams/${TEAM2_ID}`).captainUid].filter(uid => uid === "newbie")).toHaveLength(1);
  });
  test("管理員兩個代轉同時給同一人：都成功（不受限，但仍排隊）", async () => {
    const TEAM2_ID = "tm_1789000000000_def456";
    const seed = base();
    seed[`teams/${TEAM2_ID}`] = { ...base()[TEAM], id: TEAM2_ID, name: "第二隊", creatorUid: "owner2", ownerUid: "owner2", captainUid: "owner2", captain: "Owner2", captainName: "Owner2" };
    seed["users/owner2"] = { uid: "owner2", role: "user", displayName: "Owner2", teamIds: [TEAM2_ID], teamId: TEAM2_ID, teamName: "第二隊" };
    seed["users/boss"] = { uid: "boss", role: "admin", displayName: "Boss" };
    seed[NEW] = { ...base()[NEW], teamIds: ["tm_other", TEAM_ID, TEAM2_ID], teamNames: ["Other", "雷霆隊", "第二隊"] };
    const h = harness(seed, { phantomQueries: true });
    h.state.beforeCommit = commitBarrier(2);
    const results = await Promise.allSettled([
      h.handler(call({}, "boss")),
      h.handler(call({ teamId: TEAM2_ID, requestId: "req_000000002" }, "boss")),
    ]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(2);
    expect([h.get(TEAM).captainUid, h.get(`teams/${TEAM2_ID}`).captainUid]).toEqual(["newbie", "newbie"]);
    expect(h.state.attempts).toBe(3);
  });
  test.each([["建立先送", 0], ["轉移先送", 1]])("建立與轉入同送只成功一個：%s", async (_label, order) => {
    const h = harness(base(), { phantomQueries: true });
    const create = createUserTeamHandler({ ...h.dependencies, randomSuffix: () => "crt001" });
    h.state.beforeCommit = commitBarrier(2);
    const jobs = [
      () => create({ auth: { uid: "newbie" }, data: { requestId: "req_create_0001", team: { name: "新隊" } } }),
      () => h.handler(call()),
    ];
    if (order === 1) jobs.reverse();
    const results = await Promise.allSettled(jobs.map(job => job()));
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(["USER_TEAM_OWNER_LIMIT", "NEW_OWNER_ALREADY_OWNS_TEAM"])
      .toContain(results.find(r => r.status === "rejected").reason.message);
    expect(h.keys().filter(k => k.startsWith("teams/") && h.get(k).captainUid === "newbie")).toHaveLength(1);
  });
});

describe("transferUserTeam undefined 寫入與錯誤遮罩", () => {
  test("缺 displayName／leader 欄位不寫出 undefined", async () => {
    const seed = base();
    seed[NEW] = { uid: "newbie", teamIds: [TEAM_ID] };
    seed[TEAM] = { name: "雷霆隊", createdVia: "user_capability", captainUid: "owner", leaderUids: ["owner"], leaders: ["Owner"] };
    const h = harness(seed);
    await expect(h.handler(call())).resolves.toMatchObject({ ok: true });
    const update = h.state.writes.find(w => w.path === TEAM).data;
    expect(update).toMatchObject({ captain: "", captainName: "", leaderUids: [], leaders: [], leaderNames: [], leaderUid: null, leader: "" });
    expect(h.get(NEW)).toMatchObject({ teamId: TEAM_ID, teamName: "雷霆隊" });
    expect(opLogs(h)[0].data.content).toBe("Owner 將「雷霆隊」的主席轉移給「成員」");
  });
  test("呼叫者 users 文件不存在仍可轉，不寫呼叫者文件", async () => {
    const seed = base(); delete seed[OWNER];
    const h = harness(seed);
    await expect(h.handler(call())).resolves.toMatchObject({ ok: true });
    expect(h.state.writes.some(w => w.path === OWNER)).toBe(false);
    expect(opLogs(h)[0].data).toMatchObject({ operator: "系統", content: "主席 將「雷霆隊」的主席轉移給「Newbie」" });
  });
  test("ABORTED 用盡回固定 aborted", async () => {
    const h = harness(); h.state.commitError = () => Object.assign(new Error("secret owner"), { code: 10 });
    await denied(h, call(), "aborted", "TRANSFER_USER_TEAM_RETRY");
    expect(h.state.attempts).toBe(5);
  });
  test("非預期錯誤回 internal 不外洩", async () => {
    const h = harness(); h.state.commitError = () => new HttpsError("private-code", "private details");
    await denied(h, call(), "internal", "TRANSFER_USER_TEAM_FAILED");
    expect(JSON.stringify(h.logger.error.mock.calls)).not.toMatch(/private/);
  });
});

describe("transferUserTeam 匯出", () => {
  test("index 匯出走 factory 與既有 region", () => {
    const h = harness(), onCall = jest.fn((options, handler) => ({ options, handler }));
    const callable = createTransferUserTeamCallable({ onCall, ...h.dependencies });
    expect(callable.options).toEqual({ region: "asia-east1" });
    expect(indexSource).toContain('const { createTransferUserTeamCallable } = require("./team-transfer");');
    const scope = { exports: {}, createTransferUserTeamCallable: jest.fn(() => "callable"), onCall, ...h.dependencies };
    const start = indexSource.indexOf("exports.transferUserTeam =");
    vm.runInNewContext(indexSource.slice(start, indexSource.indexOf(");", start) + 2), scope);
    expect(scope.exports.transferUserTeam).toBe("callable");
    expect(scope.createTransferUserTeamCallable).toHaveBeenCalledWith(expect.objectContaining({
      onCall, HttpsError, db: h.db, FieldValue: h.dependencies.FieldValue,
      buildOperationLogPayload: h.dependencies.buildOperationLogPayload, logger: h.logger,
    }));
  });
});
