"use strict";

/**
 * 通知發送授權強化（第 2 批）：R3／R4／R5 俱樂部關係查詢。
 * T-062 C2：舊格式改為文件 id 命中即用；查無才 where("id")，排除自建後恰好一筆才用。
 * 取代「id 欄位不一致或只有 where(id) 找得到即查無、不得用來授權」。
 */

const fs = require("fs");
const path = require("path");
const { createRelationQueries } = require("../../functions/notification-relation-queries");
const { decideRelation } = require("../../functions/notification-relation-decide");
const { createMemoryDb, createHelpers, makeCtx, bindReviewAccess } = require("./notification-relation-test-kit");

const boom = () => Object.assign(new Error("14 UNAVAILABLE"), { code: 14 });
const TEAM = {
  id: "t1",
  captainUid: "uidCap",
  creatorUid: "uidCre",
  ownerUid: "uidOwn",
  leaderUids: ["uidLead"],
  coachUids: ["uidCoach"],
};

function setup(seed = {}, faults = {}) {
  const db = createMemoryDb({ seed: { "teams/t1": TEAM, ...seed }, faults });
  const helpers = createHelpers({ db, legacyDefaults: {} });
  return { db, queries: createRelationQueries({ db, helpers }), review: bindReviewAccess(db) };
}

describe("callerIsApplicant", () => {
  const { queries } = setup();
  test("請求帶的申請人等於呼叫者：通過；不是呼叫者：拒絕", async () => {
    const base = { source: "team_join_request", keys: { teamId: "t1" }, callerUid: "uidA" };
    expect(await queries.callerIsApplicant(makeCtx({ ...base, extra: { applicantUid: "uidA" } }))).toBe(true);
    expect(await queries.callerIsApplicant(makeCtx({ ...base, extra: { applicantUid: "uidB" } }))).toBe(false);
    expect(await queries.callerIsApplicant(makeCtx({ ...base, keys: { teamId: "t1", applicantUid: "uidB" } }))).toBe(false);
  });
  test("請求沒帶申請人 uid：視為呼叫者本人發起（沒有申請文件可驗）；沒有呼叫者則拒絕", async () => {
    expect(await queries.callerIsApplicant(makeCtx({ source: "team_join_request", keys: { teamId: "t1" } }))).toBe(true);
    expect(await queries.callerIsApplicant(makeCtx({ source: "team_join_request", callerUid: "" }))).toBe(false);
  });
});

describe("recipientIsTeamStaff", () => {
  const ctxFor = (recipientUid, extra = {}) => makeCtx({ source: "team_join_request", keys: { teamId: "t1" }, recipientUid, ...extra });

  test.each(["uidCap", "uidCre", "uidOwn", "uidLead", "uidCoach"])("收件者 %s 是幹部：通過", async (uid) => {
    const { queries } = setup();
    expect(await queries.recipientIsTeamStaff(ctxFor(uid))).toBe(true);
  });

  test("舊欄位 leaderUid（沒有 leaderUids 陣列）也算", async () => {
    const { queries } = setup({ "teams/t1": { id: "t1", leaderUid: "uidOld" } });
    expect(await queries.recipientIsTeamStaff(ctxFor("uidOld"))).toBe(true);
  });

  test("一般成員、陌生人：拒絕", async () => {
    const { queries } = setup();
    expect(await queries.recipientIsTeamStaff(ctxFor("uidMember"))).toBe(false);
  });

  test("LINE 路徑：以 found 的 uid／文件 id 比對幹部欄位", async () => {
    const { queries } = setup();
    expect(await queries.recipientIsTeamStaff(ctxFor("Ulineid", { recipientFound: { docId: "doc1", data: { uid: "uidCap" } } }))).toBe(true);
    expect(await queries.recipientIsTeamStaff(ctxFor("uidCap", { recipientFound: { docId: "docX", data: { uid: "uidZ" } } }))).toBe(false);
  });

  test("隊伍不存在：拒絕", async () => {
    const { queries } = setup();
    expect(await queries.recipientIsTeamStaff(makeCtx({ keys: { teamId: "t404" }, recipientUid: "uidCap" }))).toBe(false);
  });

  // T-062 C2：取代「id 欄位不一致或只有 where(id) 即查無」。文件 id 命中即用；查無才接受唯一非自建舊 id。
  test("舊格式俱樂部：文件 id 命中（id 欄位不同）與唯一舊 id 都讀得到", async () => {
    const { queries, db } = setup({
      "teams/t2": { id: "tX", captainUid: "uidCap" },
      "teams/docOnly": { id: "t3", captainUid: "uidCap" },
    });
    expect(await queries.recipientIsTeamStaff(makeCtx({ keys: { teamId: "t2" }, recipientUid: "uidCap" }))).toBe(true);
    expect(db.reads.some((item) => item.startsWith("query:teams"))).toBe(false);
    expect(await queries.recipientIsTeamStaff(makeCtx({ keys: { teamId: "t3" }, recipientUid: "uidCap" }))).toBe(true);
    expect(db.reads.some((item) => item.startsWith("query:teams:id==t3"))).toBe(true);
  });

  test("teamId 含 / 或空：false，不丟 TypeError", async () => {
    const { queries } = setup();
    expect(await queries.recipientIsTeamStaff(makeCtx({ keys: { teamId: "a/b" }, recipientUid: "uidCap" }))).toBe(false);
    expect(await queries.recipientIsTeamStaff(makeCtx({ keys: {}, recipientUid: "uidCap" }))).toBe(false);
  });

  test("讀取丟錯：往外丟", async () => {
    const { queries } = setup({}, { get: (path) => (path === "teams/t1" ? boom() : null) });
    await expect(queries.recipientIsTeamStaff(ctxFor("uidCap"))).rejects.toThrow("UNAVAILABLE");
  });
});

describe("callerMayReviewJoin", () => {
  const ctxFor = (callerUid, extra = {}) => makeCtx({
    source: "team_join_review:approve", keys: { teamId: "t1", applicantUid: "uidB" }, callerUid, ...extra,
  });
  const captain = { "users/uidCap": { role: "captain" } };

  // club-unify §10.4 新語意（取代「幹部也要 team.review_join／team.manage.entry、自建擁有者例外」）：本隊幹部一律可審、不讀權限。
  test.each(["uidCap", "uidCre", "uidOwn", "uidLead", "uidCoach"])("[§10.4 新語意] 本隊幹部 %s 無任何權限碼：通過，不讀權限文件", async (uid) => {
    const { queries, db } = setup({ [`users/${uid}`]: { role: "user" }, "rolePermissions/user": { permissions: [] } });
    expect(await queries.callerMayReviewJoin(ctxFor(uid))).toBe(true);
    expect(db.readsOf("rolePermissions")).toEqual([]);
    expect(db.readsOf("userPermissionGrants")).toEqual([]);
  });

  test("[§10.4 新語意] 幹部的角色文件沒有任何審核碼：仍通過", async () => {
    const { queries } = setup({ ...captain, "rolePermissions/captain": { permissions: ["x.y"] } });
    expect(await queries.callerMayReviewJoin(ctxFor("uidCap", { callerRole: "captain" }))).toBe(true);
  });

  test.each(["team.review_join", "team.manage.entry"])("[§10.4 新語意] 非幹部只有 %s：拒絕", async (code) => {
    const { queries } = setup({ "users/uidX": { role: "captain" }, "rolePermissions/captain": { permissions: [code] } });
    expect(await queries.callerMayReviewJoin(ctxFor("uidX", { callerRole: "captain" }))).toBe(false);
  });

  test("[§10.4 新語意] 非幹部有 team.manage_all（角色文件或個別授權）：通過；個別授權 enabled false 不通過", async () => {
    const byRole = setup({ "users/uidX": { role: "captain" }, "rolePermissions/captain": { permissions: ["team.manage_all"] } });
    expect(await byRole.queries.callerMayReviewJoin(ctxFor("uidX", { callerRole: "captain" }))).toBe(true);
    const byGrant = setup({ "users/uidX": { role: "user" }, "userPermissionGrants/uidX": { permissions: ["team.manage_all"] } });
    expect(await byGrant.queries.callerMayReviewJoin(ctxFor("uidX"))).toBe(true);
    const off = setup({ "users/uidX": { role: "user" }, "userPermissionGrants/uidX": { permissions: ["team.manage_all"], enabled: false } });
    expect(await off.queries.callerMayReviewJoin(ctxFor("uidX"))).toBe(false);
  });

  test("admin 非幹部 allow（角色文件沒有審核碼也一樣）；隊伍必須存在", async () => {
    const { queries } = setup({ "users/uidX": { role: "admin" }, "rolePermissions/admin": { permissions: ["team.create"] } });
    expect(await queries.callerMayReviewJoin(ctxFor("uidX", { callerRole: "admin" }))).toBe(true);
    expect(await queries.callerMayReviewJoin(makeCtx({
      keys: { teamId: "t404" }, callerUid: "uidX", callerRole: "admin",
    }))).toBe(false);
  });

  test("super_admin 照舊 allow，且不讀 rolePermissions", async () => {
    const { queries, db } = setup({ "users/uidX": { role: "super_admin" } });
    expect(await queries.callerMayReviewJoin(ctxFor("uidX", { callerRole: "super_admin" }))).toBe(true);
    expect(db.readsOf("rolePermissions")).toEqual([]);
  });

  test("非幹部一般用戶：deny", async () => {
    const { queries } = setup({ "users/uidX": { role: "user" } });
    expect(await queries.callerMayReviewJoin(ctxFor("uidX", { callerRole: "user" }))).toBe(false);
  });

  test("非幹部讀權限文件丟錯：往外丟", async () => {
    const { queries } = setup({ "users/uidX": { role: "user" } }, { get: (path) => (path.startsWith("userPermissionGrants/") ? boom() : null) });
    await expect(queries.callerMayReviewJoin(ctxFor("uidX"))).rejects.toThrow("UNAVAILABLE");
  });

  test("index.js 注入 callableAccess，queries 檔不 require index.js", () => {
    const indexSource = fs.readFileSync(path.join(__dirname, "../../functions/index.js"), "utf8");
    const teamSource = fs.readFileSync(path.join(__dirname, "../../functions/notification-relation-queries-team.js"), "utf8");
    expect(indexSource).toContain("callableAccess: (ctx) => getCallerAccessContext({");
    expect(indexSource).toContain('uid: typeof ctx?.callerUid === "string" ? ctx.callerUid.trim() : ""');
    expect(indexSource).toContain('token: { role: typeof ctx?.callerRole === "string" ? ctx.callerRole : "" }');
    expect(teamSource).not.toContain("require(\"./index\")");
    expect(teamSource).not.toContain("require('./index')");
  });
});

describe("動作 vs 通知同答案", () => {
  const ctxFor = (callerUid, role, teamId = "t1") => makeCtx({
    source: "team_join_review:approve",
    keys: { teamId, applicantUid: "uidB" },
    callerUid,
    callerRole: role,
  });

  // 角色以 users 文件為準（與 getCallerAccessContext 相同）。隊伍 id 與文件 id 一致，避開另一張卡的讀法。
  // club-unify §10.4 新語意：幹部一律可審；非幹部只認 admin／super_admin／team.manage_all（取代「幹部也要審核碼」）。
  const CASES = [
    ["無 rolePermissions/captain、captain 幹部", { "users/uidCap": { role: "captain" } }, "uidCap", "captain", true],
    ["[§10.4 新語意] 幹部、角色文件沒有審核碼", {
      "users/uidCap": { role: "captain" },
      "rolePermissions/captain": { permissions: ["team.create"] },
    }, "uidCap", "captain", true],
    ["admin 無角色文件、非幹部", { "users/uidX": { role: "admin" } }, "uidX", "admin", true],
    ["[§10.4 新語意] admin 角色文件沒有審核碼", {
      "users/uidX": { role: "admin" },
      "rolePermissions/admin": { permissions: ["team.create"] },
    }, "uidX", "admin", true],
    ["super_admin 非幹部", { "users/uidX": { role: "super_admin" } }, "uidX", "super_admin", true],
    ["非幹部一般用戶", { "users/uidX": { role: "user" } }, "uidX", "user", false],
    ["[§10.4 新語意] 非幹部只有 team.review_join 個別授權", {
      "users/uidX": { role: "user" },
      "userPermissionGrants/uidX": { permissions: ["team.review_join"] },
    }, "uidX", "user", false],
    ["非幹部但有 team.manage.entry 個別授權", {
      "users/uidX": { role: "user" },
      "userPermissionGrants/uidX": { permissions: ["team.manage.entry"] },
    }, "uidX", "user", false],
    ["[§10.4 新語意] 非幹部有 team.manage_all 個別授權", {
      "users/uidX": { role: "user" },
      "userPermissionGrants/uidX": { permissions: ["team.manage_all"] },
    }, "uidX", "user", true],
    ["[§10.4 新語意] 非幹部 team.manage_all 個別授權 enabled false", {
      "users/uidX": { role: "user" },
      "userPermissionGrants/uidX": { permissions: ["team.manage_all"], enabled: false },
    }, "uidX", "user", false],
    ["自建俱樂部擁有者、無審核權限", {
      "teams/t1": { id: "t1", createdVia: "user_capability", ownerUid: "uidOwn", captainUid: "uidOwn" },
      "users/uidOwn": { role: "user" },
    }, "uidOwn", "user", true],
    ["[§10.4 新語意] 管理端俱樂部教練、無審核權限", {
      "teams/t1": { id: "t1", createdVia: "admin", captainUid: "uidCap", coachUids: ["uidCoach"] },
      "users/uidCoach": { role: "user" },
    }, "uidCoach", "user", true],
  ];

  test.each(CASES)("%s：可審核 ⇔ 通知 allow", async (_name, seed, uid, role, allow) => {
    const { queries, review } = setup(seed);
    const notified = await queries.callerMayReviewJoin(ctxFor(uid, role));
    const reviewed = await review.mayReviewAction(uid);
    expect(notified).toBe(allow);
    expect(reviewed).toBe(allow);
    expect(notified).toBe(reviewed);
  });
});

describe("recipientIsReviewTarget", () => {
  test("approve／reject：收件者等於 applicantUid 通過；不等於拒絕；沒有 applicantUid 拒絕", async () => {
    const { queries } = setup();
    const base = { source: "team_join_review:reject", keys: { teamId: "t1", applicantUid: "uidB" } };
    expect(await queries.recipientIsReviewTarget(makeCtx({ ...base, recipientUid: "uidB" }))).toBe(true);
    expect(await queries.recipientIsReviewTarget(makeCtx({ ...base, recipientUid: "uidC" }))).toBe(false);
    expect(await queries.recipientIsReviewTarget(makeCtx({ source: base.source, keys: { teamId: "t1" }, recipientUid: "uidB" }))).toBe(false);
  });

  test("approve：LINE 路徑用 found 的 uid 比對申請人", async () => {
    const { queries } = setup();
    const ctx = makeCtx({
      source: "team_join_review:approve",
      keys: { teamId: "t1", applicantUid: "uidB" },
      recipientUid: "Ulineid",
      recipientFound: { docId: "uidB", data: { uid: "uidB" } },
    });
    expect(await queries.recipientIsReviewTarget(ctx)).toBe(true);
  });

  test("broadcast：收件者是幹部且不是呼叫者通過；一般成員拒絕；呼叫者自己拒絕", async () => {
    const { queries } = setup();
    const base = { source: "team_join_review:broadcast:approve", keys: { teamId: "t1", applicantUid: "uidB" }, callerUid: "uidCap" };
    expect(await queries.recipientIsReviewTarget(makeCtx({ ...base, recipientUid: "uidLead" }))).toBe(true);
    expect(await queries.recipientIsReviewTarget(makeCtx({ ...base, recipientUid: "uidMember" }))).toBe(false);
    expect(await queries.recipientIsReviewTarget(makeCtx({ ...base, recipientUid: "uidCap" }))).toBe(false);
  });

  test("broadcast：隊伍不存在拒絕；讀取丟錯往外丟", async () => {
    const { queries } = setup();
    const base = { source: "team_join_review:broadcast:reject", callerUid: "uidCap", recipientUid: "uidLead" };
    expect(await queries.recipientIsReviewTarget(makeCtx({ ...base, keys: { teamId: "t404", applicantUid: "uidB" } }))).toBe(false);
    const broken = setup({}, { get: (path) => (path === "teams/t1" ? boom() : null) });
    await expect(broken.queries.recipientIsReviewTarget(makeCtx({ ...base, keys: { teamId: "t1", applicantUid: "uidB" } }))).rejects.toThrow("UNAVAILABLE");
  });
});

describe("callerMayAssignTeamRole", () => {
  const ctxFor = (callerUid, extra = {}) => makeCtx({ source: "team_role_assignment:coach", keys: { teamId: "t1" }, callerUid, ...extra });

  test("隊伍幹部（captain／creator／owner／leader／coach 欄位）通過", async () => {
    const { queries } = setup();
    for (const uid of ["uidCap", "uidCre", "uidOwn", "uidLead", "uidCoach"]) {
      expect(await queries.callerMayAssignTeamRole(ctxFor(uid))).toBe(true);
    }
  });

  test("非幹部：沒有 team.manage_all 拒絕；Rules 對齊有 team.manage_all 通過；super_admin 通過", async () => {
    const { queries } = setup({ "rolePermissions/admin": { permissions: ["team.manage_all"] } });
    expect(await queries.callerMayAssignTeamRole(ctxFor("uidX"))).toBe(false);
    expect(await queries.callerMayAssignTeamRole(ctxFor("uidX", { callerRole: "admin" }))).toBe(true);
    expect(await queries.callerMayAssignTeamRole(ctxFor("uidX", { callerRole: "super_admin" }))).toBe(true);
    const noDoc = setup();
    expect(await noDoc.queries.callerMayAssignTeamRole(ctxFor("uidX", { callerRole: "admin" }))).toBe(false);
  });

  // 俱樂部授權整理：與 canManageTeamRoles 對齊。
  test("非幹部：Rules 對齊有 team.manage_all 通過；team.create 與其他權限碼不通過", async () => {
    const { queries } = setup({ "userPermissionGrants/uidX": { permissions: ["team.manage_all"] } });
    expect(await queries.callerMayAssignTeamRole(ctxFor("uidX", { callerRole: "coach" }))).toBe(true);
    const other = setup({ "userPermissionGrants/uidX": { permissions: ["team.create", "team.create_event", "team.review_join"] } });
    expect(await other.queries.callerMayAssignTeamRole(ctxFor("uidX", { callerRole: "coach" }))).toBe(false);
    const missingTeam = setup({ "userPermissionGrants/uidX": { permissions: ["team.manage_all"] } });
    expect(await missingTeam.queries.callerMayAssignTeamRole(makeCtx({ keys: { teamId: "t404" }, callerUid: "uidX" }))).toBe(false);
  });

  test("隊伍不存在：即使有 team.manage_all 也拒絕", async () => {
    const { queries } = setup({ "rolePermissions/admin": { permissions: ["team.manage_all"] } });
    expect(await queries.callerMayAssignTeamRole(makeCtx({ keys: { teamId: "t404" }, callerUid: "uidX", callerRole: "admin" }))).toBe(false);
  });

  test("讀權限文件丟錯：往外丟", async () => {
    const { queries } = setup({}, { get: (path) => (path.startsWith("rolePermissions/") ? boom() : null) });
    await expect(queries.callerMayAssignTeamRole(ctxFor("uidX", { callerRole: "admin" }))).rejects.toThrow("UNAVAILABLE");
  });
});

describe("teamIsNotUserCreated", () => {
  test("管理端／legacy true；自建 false；查無 false；讀取丟錯往外丟", async () => {
    for (const createdVia of [undefined, "admin"]) {
      const { queries } = setup({ "teams/t1": { ...TEAM, createdVia } });
      expect(await queries.teamIsNotUserCreated(makeCtx({ keys: { teamId: "t1" } }))).toBe(true);
    }
    const own = setup({ "teams/t1": { ...TEAM, createdVia: "user_capability" } });
    expect(await own.queries.teamIsNotUserCreated(makeCtx({ keys: { teamId: "t1" } }))).toBe(false);
    const { queries } = setup();
    expect(await queries.teamIsNotUserCreated(makeCtx({ keys: { teamId: "t404" } }))).toBe(false);
    expect(await queries.teamIsNotUserCreated(makeCtx({ keys: {} }))).toBe(false);
    const broken = setup({}, { get: (path) => (path === "teams/t1" ? boom() : null) });
    await expect(broken.queries.teamIsNotUserCreated(makeCtx({ keys: { teamId: "t1" } }))).rejects.toThrow("UNAVAILABLE");
  });
});

// T-090b 審查 P1：前端補帶 teamId 後的 legacy 情境，以真的查詢＋決策跑（R5 常數為 log）。
describe("T-090b 補帶 teamId 後的指派通知（真查詢＋決策）", () => {
  const ASSIGN = ["captain", "leader", "coach"];
  const run = (queries, source, keys, ctx, inject = {}) => decideRelation({
    source, keys, ctx: makeCtx({ ...ctx }), queries, ...inject,
  });

  // 12-07 俱樂部統一（Q6 一律限本隊）：取代「legacy 主席轉移後舊主席 record 放行」——舊主席已不是幹部，
  // 範圍收斂先擋下（log／enforce 都成功略過，不送）。新站主席轉移改由 transferUserTeam 伺服器自行通知。
  test("主席本人轉移主席後（legacy）：舊主席已非幹部，captain 指派與 role_upgrade 成功略過，隊伍只讀一次", async () => {
    const { queries, db } = setup({ "teams/t1": { ...TEAM, captainUid: "uidNewCap", creatorUid: "uidNewCap", ownerUid: "uidNewCap" } });
    const ctx = { callerUid: "uidCap", callerRole: "captain", recipientUid: "uidNewCap" };
    const assign = await run(queries, "team_role_assignment:captain", { teamId: "t1" }, ctx);
    expect(assign).toMatchObject({ outcome: "skip", relationId: "R5", reason: "team_scope_not_member" });
    expect(db.readsOf("teams/")).toHaveLength(1);
    const upgrade = await run(queries, "template:role_upgrade", { teamId: "t1", assignmentRole: "captain" }, ctx);
    expect(upgrade).toMatchObject({ outcome: "skip", relationId: "R5", reason: "team_scope_not_member" });
  });

  test("同一情境 enforce：同樣成功略過（範圍收斂在呼叫者檢查之前）", async () => {
    const { queries } = setup({ "teams/t1": { ...TEAM, captainUid: "uidNewCap", creatorUid: "uidNewCap", ownerUid: "uidNewCap" } });
    const ctx = { callerUid: "uidCap", callerRole: "captain", recipientUid: "uidNewCap" };
    expect(await run(queries, "team_role_assignment:captain", { teamId: "t1" }, ctx, { modeOf: () => "enforce" }))
      .toMatchObject({ outcome: "skip", reason: "team_scope_not_member" });
  });

  test("非幹部只有 team.create：收件者是成員，三種指派與 role_upgrade 都略過；換成 team.manage_all 才 allow", async () => {
    const recipients = { captain: "uidCap", leader: "uidLead", coach: "uidCoach" };
    for (const role of ASSIGN) {
      const ctx = { callerUid: "uidX", callerRole: "coach", recipientUid: recipients[role] };
      const seedWith = (code) => ({
        "userPermissionGrants/uidX": { permissions: [code] },
        [`users/${recipients[role]}`]: { teamIds: ["t1"] },
      });
      const createOnly = setup(seedWith("team.create")).queries;
      expect(await run(createOnly, `team_role_assignment:${role}`, { teamId: "t1" }, ctx)).toMatchObject({ outcome: "skip" });
      expect(await run(createOnly, "template:role_upgrade", { teamId: "t1", assignmentRole: role }, ctx)).toMatchObject({ outcome: "skip" });
      const { queries } = setup(seedWith("team.manage_all"));
      expect(await run(queries, `team_role_assignment:${role}`, { teamId: "t1" }, ctx))
        .toMatchObject({ outcome: "allow", relationId: "R5" });
      expect(await run(queries, "template:role_upgrade", { teamId: "t1", assignmentRole: role }, ctx))
        .toMatchObject({ outcome: "allow", relationId: "R5" });
    }
  });

  test("自建俱樂部：team.create 持有者送給非成員仍略過；非職員送給成員略過；呼叫者不合仍 deny（log 也不放寬）", async () => {
    const OWN = { createdVia: "user_capability", ownerUid: "uidA", coachUids: ["uidCoach"] };
    const outsider = setup({ "teams/t1": OWN, "userPermissionGrants/uidX": { permissions: ["team.create"] }, "users/uidCoach": { teamIds: [] } });
    expect(await run(outsider.queries, "team_role_assignment:coach", { teamId: "t1" },
      { callerUid: "uidX", callerRole: "coach", recipientUid: "uidCoach" }))
      .toMatchObject({ outcome: "skip", reason: "team_scope_not_member" });
    const nonStaff = setup({ "teams/t1": OWN, "users/uidCoach": { teamIds: ["t1"] } });
    expect(await run(nonStaff.queries, "team_role_assignment:coach", { teamId: "t1" },
      { callerUid: "uidY", callerRole: "coach", recipientUid: "uidCoach" }))
      .toMatchObject({ outcome: "skip", reason: "team_scope_not_member" });
    // callerRole admin 但無 rolePermissions 文件：範圍收斂放行、指派權限不成立 → 自建俱樂部仍 deny。
    const adminNoDoc = setup({ "teams/t1": OWN, "users/uidCoach": { teamIds: ["t1"] } });
    expect(await run(adminNoDoc.queries, "team_role_assignment:coach", { teamId: "t1" },
      { callerUid: "uidZ", callerRole: "admin", recipientUid: "uidCoach" }))
      .toMatchObject({ outcome: "deny", reason: "caller_not_allowed" });
  });

  // Opus 審 F4：可管理所有俱樂部者（admin／super_admin／team.manage_all）可指派尚未入隊的人，通知不因「非成員」略過；team.create 不算。
  test("官方俱樂部：可管理所有俱樂部者指派非成員不因非成員略過；team.create 持有者仍略過", async () => {
    const OFF = { captainUid: "uidCap" };
    for (const [callerUid, callerRole, extra] of [
      ["uidAdm", "admin", {}],
      ["uidSup", "super_admin", {}],
      ["uidMgr", "coach", { "userPermissionGrants/uidMgr": { permissions: ["team.manage_all"] } }],
    ]) {
      const env = setup({ "teams/t1": OFF, "users/uidNew": { teamIds: [] }, ...extra });
      const out = await run(env.queries, "team_role_assignment:coach", { teamId: "t1" }, { callerUid, callerRole, recipientUid: "uidNew" });
      expect(out.reason).not.toBe("recipient_not_team_member");
      expect(out.outcome).not.toBe("skip");
    }
    const tc = setup({ "teams/t1": OFF, "users/uidNew": { teamIds: [] }, "userPermissionGrants/uidX": { permissions: ["team.create"] } });
    expect(await run(tc.queries, "team_role_assignment:coach", { teamId: "t1" }, { callerUid: "uidX", callerRole: "coach", recipientUid: "uidNew" }))
      .toMatchObject({ outcome: "skip", reason: "team_scope_not_member" });
  });

  test("legacy 隊伍不存在（帶了 teamId 但查無）：不 record 放行（反查命中幹部隊伍、收件者非成員則略過；是成員仍 deny）", async () => {
    const { queries } = setup();
    expect(await run(queries, "team_role_assignment:captain", { teamId: "t404" },
      { callerUid: "uidCap", callerRole: "captain", recipientUid: "uidCap" }))
      .toMatchObject({ outcome: "skip", reason: "team_scope_not_member" });
    const member = setup({ "users/uidCap": { teamIds: ["t1"] } });
    expect(await run(member.queries, "team_role_assignment:captain", { teamId: "t404" },
      { callerUid: "uidCap", callerRole: "captain", recipientUid: "uidCap" }))
      .toMatchObject({ outcome: "deny", reason: "caller_not_allowed" });
  });
});

describe("recipientMatchesAssignment", () => {
  // 12-07 俱樂部統一：被指派的人一律須為成員，所以收件者都種成員。
  const MEMBERS = Object.fromEntries(["uidCap", "uidOldLead", "uidCoach", "uidLead", "uidX"].map((uid) => [`users/${uid}`, { teamIds: ["t1"] }]));
  const { queries } = setup({ "teams/t1": { ...TEAM, leaderUids: undefined, leaderUid: "uidOldLead" }, ...MEMBERS });
  const ctxFor = (role, recipientUid, extra = {}) => makeCtx({ source: `team_role_assignment:${role}`, keys: { teamId: "t1" }, recipientUid, ...extra });

  test("captain 對 captainUid；leader 對 leaderUids／leaderUid；coach 對 coachUids", async () => {
    expect(await queries.recipientMatchesAssignment(ctxFor("captain", "uidCap"))).toBe(true);
    expect(await queries.recipientMatchesAssignment(ctxFor("leader", "uidOldLead"))).toBe(true);
    expect(await queries.recipientMatchesAssignment(ctxFor("coach", "uidCoach"))).toBe(true);
    const arr = setup(MEMBERS);
    expect(await arr.queries.recipientMatchesAssignment(ctxFor("leader", "uidLead"))).toBe(true);
  });

  test("不在對應欄位：拒絕（教練不能當經理收件者）", async () => {
    expect(await queries.recipientMatchesAssignment(ctxFor("captain", "uidCoach"))).toBe(false);
    expect(await queries.recipientMatchesAssignment(ctxFor("coach", "uidCap"))).toBe(false);
    expect(await queries.recipientMatchesAssignment(ctxFor("leader", "uidX"))).toBe(false);
  });

  test("member 或未知角色：false（本查詢不處理 member）", async () => {
    expect(await queries.recipientMatchesAssignment(ctxFor("member", "uidCap"))).toBe(false);
    expect(await queries.recipientMatchesAssignment(makeCtx({ source: "template:role_upgrade", keys: { teamId: "t1" }, recipientUid: "uidCap" }))).toBe(false);
  });

  test("template:role_upgrade 角色來自 assignmentRole（ctx 或 keys）", async () => {
    const base = { source: "template:role_upgrade", recipientUid: "uidCap" };
    expect(await queries.recipientMatchesAssignment(makeCtx({ ...base, keys: { teamId: "t1", assignmentRole: "captain" } }))).toBe(true);
    expect(await queries.recipientMatchesAssignment(makeCtx({ ...base, keys: { teamId: "t1" }, assignmentRole: "captain" }))).toBe(true);
  });

  test("LINE 路徑用 found 身分；隊伍不存在拒絕；讀取丟錯往外丟", async () => {
    expect(await queries.recipientMatchesAssignment(ctxFor("captain", "Ulineid", { recipientFound: { docId: "x", data: { uid: "uidCap", teamIds: ["t1"] } } }))).toBe(true);
    expect(await queries.recipientMatchesAssignment(makeCtx({ source: "team_role_assignment:captain", keys: { teamId: "t404" }, recipientUid: "uidCap" }))).toBe(false);
    const broken = setup({}, { get: (path) => (path === "teams/t1" ? boom() : null) });
    await expect(broken.queries.recipientMatchesAssignment(ctxFor("captain", "uidCap"))).rejects.toThrow("UNAVAILABLE");
  });

  test("12-07 俱樂部統一：官方俱樂部的被指派人不是成員也拒絕", async () => {
    const { queries: q } = setup({ "users/uidCap": { teamIds: [] } });
    expect(await q.recipientMatchesAssignment(ctxFor("captain", "uidCap"))).toBe(false);
  });
});

describe("T-090f 自建俱樂部通知成員守門", () => {
  const assignment = (extra = {}) => makeCtx({
    callerUid: "uidCap", recipientUid: "uidCoach", source: "team_role_assignment:coach",
    keys: { teamId: "t1" }, ...extra,
  });

  // 12-07 俱樂部統一：管理端／legacy 也要求被指派人是成員（取代原本這兩類 true）。
  test.each([
    ["user-created", "user_capability", false],
    ["management", "admin", false],
    ["legacy", undefined, false],
  ])("%s：非成員幹部通知 %s", async (_name, createdVia, allowed) => {
    const { queries, db } = setup({
      "teams/t1": { ...TEAM, createdVia },
      "users/uidCoach": { teamIds: [] },
    });
    const ctx = assignment({ extra: { createdVia: "admin", teamIds: ["t1"] } });
    expect(await queries.recipientMayReceiveTeamAssignment(ctx)).toBe(allowed);
    expect(await queries.recipientMatchesAssignment(ctx)).toBe(allowed);
    expect(db.readsOf("teams/")).toHaveLength(1);
    expect(db.readsOf("users/")).toHaveLength(1);
  });

  test("12-07 俱樂部統一：非自建俱樂部另認舊格式公開 id；自建俱樂部只認文件 id", async () => {
    const legacy = setup({ "teams/t1": { ...TEAM, id: "pub1" }, "users/uidCoach": { teamIds: ["pub1"] } });
    expect(await legacy.queries.recipientMayReceiveTeamAssignment(assignment())).toBe(true);
    const own = setup({ "teams/t1": { ...TEAM, id: "pub1", createdVia: "user_capability" }, "users/uidCoach": { teamIds: ["pub1"] } });
    expect(await own.queries.recipientMayReceiveTeamAssignment(assignment())).toBe(false);
  });

  test.each([
    ["empty", { teamIds: [] }, false],
    ["primary only", { teamId: "t1" }, false],
    ["wrong team", { teamIds: ["t2"] }, false],
    ["string instead of list", { teamIds: "t1" }, false],
    ["whitespace", { teamIds: [" t1 "] }, false],
    ["member", { teamIds: ["t1"] }, true],
  ])("只認文件 id 的 teamIds：%s", async (_name, member, allowed) => {
    const { queries } = setup({
      "teams/t1": { ...TEAM, createdVia: "user_capability" },
      "users/uidCoach": member,
    });
    expect(await queries.recipientMatchesAssignment(assignment())).toBe(allowed);
  });

  test.each([true, false])("LINE recipientFound 重用伺服器資料：成員 %s，零新增 users 讀取", async (member) => {
    const { queries, db } = setup({
      "teams/t1": { ...TEAM, createdVia: "user_capability" },
      "users/uidCoach": { teamIds: member ? [] : ["t1"] },
    });
    const ctx = assignment({ recipientUid: "Uline",
      recipientFound: { docId: "uidCoach", data: { uid: "uidCoach", teamIds: member ? ["t1"] : [] } } });
    expect(await queries.recipientMayReceiveTeamAssignment(ctx)).toBe(member);
    expect(await queries.recipientMatchesAssignment(ctx)).toBe(member);
    expect(db.readsOf("users/")).toHaveLength(0);
  });

  test("缺 users 文件靜默拒收；讀取錯誤仍往外丟，不能當通過", async () => {
    const seed = { "teams/t1": { ...TEAM, createdVia: "user_capability" } };
    expect(await setup(seed).queries.recipientMayReceiveTeamAssignment(assignment())).toBe(false);
    const broken = setup(seed, { get: (path) => path === "users/uidCoach" ? boom() : null });
    await expect(broken.queries.recipientMayReceiveTeamAssignment(assignment())).rejects.toThrow("UNAVAILABLE");
  });

  // club-unify §10.4 新語意（取代「只有自建擁有者免權限；僅教練／管理端／legacy 無權限仍拒絕」）：本隊幹部一律免權限讀取。
  test.each([
    ["captainUid", { createdVia: "user_capability", captainUid: "uidA" }],
    ["creatorUid", { createdVia: "user_capability", creatorUid: "uidA" }],
    ["ownerUid", { createdVia: "user_capability", ownerUid: "uidA" }],
    ["僅教練", { createdVia: "user_capability", coachUids: ["uidA"] }],
    ["管理端", { createdVia: "admin", ownerUid: "uidA" }],
    ["legacy", { ownerUid: "uidA" }],
  ])("[§10.4 新語意] 入隊審核通知：%s 本隊幹部免權限讀取", async (_name, team) => {
    const { queries, db } = setup({ "teams/t1": team });
    expect(await queries.callerMayReviewJoin(makeCtx({ keys: { teamId: "t1" } }))).toBe(true);
    expect(db.reads).toEqual(["get:teams/t1"]);
  });

  test("入隊審核通知：非本隊無權限仍拒絕，請求偽造 owner 無效", async () => {
    const { queries } = setup({ "teams/t1": { createdVia: "user_capability", ownerUid: "uidOther" } });
    expect(await queries.callerMayReviewJoin(makeCtx({
      keys: { teamId: "t1", ownerUid: "uidA", createdVia: "user_capability" },
      extra: { ownerUid: "uidA", createdVia: "user_capability" },
    }))).toBe(false);
  });
});

describe("T-090f B3 teamScopedDeliveryAllowed（伺服器端俱樂部範圍收斂）", () => {
  const OWN = { createdVia: "user_capability", ownerUid: "uidA", coachUids: ["uidCoach"] };
  const ctxOf = (extra = {}) => makeCtx({ source: "team_join_review:approve", keys: { teamId: "t1" }, ...extra });

  test.each([
    ["擁有者→成員", {}, { teamIds: ["t1"] }, true],
    ["擁有者→外人", {}, { teamIds: [] }, false],
    ["擁有者→別隊成員", {}, { teamIds: ["t2"] }, false],
    ["擁有者→查無使用者", {}, null, false],
    ["教練職員→成員", { callerUid: "uidCoach" }, { teamIds: ["t1"] }, true],
    ["非職員非擁有者→成員", { callerUid: "uidX" }, { teamIds: ["t1"] }, false],
  ])("自建俱樂部、一般層：%s", async (_name, extra, user, allowed) => {
    const seed = { "teams/t1": OWN };
    if (user) seed["users/uidB"] = user;
    const { queries, db } = setup(seed);
    expect(await queries.teamScopedDeliveryAllowed(ctxOf({ ...extra, extra: { createdVia: "admin" } }))).toBe(allowed);
    expect(db.readsOf("teams/")).toHaveLength(1);
  });

  test("請求帶的 source／applicantUid／createdVia 不影響：外人一律 false", async () => {
    const { queries } = setup({ "teams/t1": OWN, "users/uidOut": { teamIds: [] } });
    for (const source of ["team_role_assignment:member", "template:role_upgrade", "team_join_review:approve"]) {
      expect(await queries.teamScopedDeliveryAllowed(makeCtx({
        source, recipientUid: "uidOut",
        keys: { teamId: "t1", applicantUid: "uidOut", assignmentRole: "member" },
        extra: { createdVia: "admin", applicantUid: "uidOut" },
      }))).toBe(false);
    }
  });

  test("LINE recipientFound 重用，零 users 讀取；站內信至多 1 次 users 讀取且與成員查詢共用", async () => {
    const line = setup({ "teams/t1": OWN });
    expect(await line.queries.teamScopedDeliveryAllowed(ctxOf({
      recipientUid: "Uline", recipientFound: { docId: "uidB", data: { uid: "uidB", teamIds: ["t1"] } },
    }))).toBe(true);
    expect(line.db.readsOf("users/")).toHaveLength(0);
    const inbox = setup({ "teams/t1": OWN, "users/uidB": { teamIds: ["t1"] } });
    const ctx = ctxOf({ source: "team_role_assignment:coach" });
    expect(await inbox.queries.teamScopedDeliveryAllowed(ctx)).toBe(true);
    expect(await inbox.queries.recipientMayReceiveTeamAssignment(ctx)).toBe(true);
    expect(inbox.db.readsOf("users/")).toHaveLength(1);
  });

  // 12-07 俱樂部統一（Q6 一律限本隊）：取代「管理端／legacy 維持既有流程 true」。
  test.each([
    ["管理端", "admin"],
    ["legacy", undefined],
  ])("%s 俱樂部：與自建相同，非幹部或收件者非成員一律 false；幹部對成員 true", async (_name, createdVia) => {
    const team = { ...OWN, createdVia };
    const outsider = setup({ "teams/t1": team, "users/uidOut": { teamIds: [] } });
    expect(await outsider.queries.teamScopedDeliveryAllowed(ctxOf({ callerUid: "uidA", recipientUid: "uidOut" }))).toBe(false);
    const nonStaff = setup({ "teams/t1": team, "users/uidB": { teamIds: ["t1"] } });
    expect(await nonStaff.queries.teamScopedDeliveryAllowed(ctxOf({ callerUid: "uidX" }))).toBe(false);
    const ok = setup({ "teams/t1": team, "users/uidB": { teamIds: ["t1"] } });
    expect(await ok.queries.teamScopedDeliveryAllowed(ctxOf({ callerUid: "uidCoach" }))).toBe(true);
  });

  test("全站授權者維持既有流程：admin／super_admin、team.manage_all；team.create 不算", async () => {
    for (const role of ["admin", "super_admin"]) {
      const { queries } = setup({ "teams/t1": OWN });
      expect(await queries.teamScopedDeliveryAllowed(ctxOf({ callerUid: "uidX", callerRole: role, recipientUid: "uidOut" }))).toBe(true);
    }
    for (const [code, allowed] of [["team.manage_all", true], ["team.create", false]]) {
      const { queries } = setup({ "teams/t1": OWN, "userPermissionGrants/uidX": { permissions: [code] } });
      expect(await queries.teamScopedDeliveryAllowed(ctxOf({ callerUid: "uidX", recipientUid: "uidOut" }))).toBe(allowed);
    }
  });

  // T-090f 顧問改裁：缺 teamId 不再以角色推定，改以呼叫者反查自建俱樂部職員身分。
  describe("缺 teamId 或解不出隊伍：以呼叫者反查自建俱樂部職員", () => {
    const MISSING = [{}, { teamId: "t404" }, { teamId: "t1/students/forged" }, { teamId: ".." }];
    const UC = (extra) => ({ createdVia: "user_capability", ...extra });

    test.each([
      ["captainUid", UC({ captainUid: "uidA" })],
      ["coachUids", UC({ coachUids: ["uidA"] })],
      ["leaderUids", UC({ leaderUids: ["uidA"] })],
    ])("命中 %s：收件者非成員 false、是成員 true（不分呼叫者角色）", async (_field, teamData) => {
      for (const keys of MISSING) {
        for (const role of ["user", "coach", "captain", "venue_owner"]) {
          const out = setup({ "teams/tu": teamData, "users/uidB": { teamIds: ["t9"] } });
          expect(await out.queries.teamScopedDeliveryAllowed(makeCtx({ keys, callerRole: role }))).toBe(false);
          const member = setup({ "teams/tu": teamData, "users/uidB": { teamIds: ["tu"] } });
          expect(await member.queries.teamScopedDeliveryAllowed(makeCtx({ keys, callerRole: role }))).toBe(true);
        }
      }
    });

    // 12-07 俱樂部統一：反查不分來源，所以只有「呼叫者在任何俱樂部都不是幹部」才走舊路徑。
    test("反查查無（只有別人的俱樂部）：舊路徑 true，不讀權限與收件者文件", async () => {
      for (const keys of MISSING) {
        const { queries, db } = setup({
          "teams/t1": { ...TEAM },
          "teams/tl": { captainUid: "uidOther", createdVia: "admin" },
          "teams/tx": UC({ captainUid: "uidOther", coachUids: ["uidZ"] }),
          "users/uidB": { teamIds: [] },
        });
        for (const role of ["user", "coach", "captain", "admin", "super_admin"]) {
          expect(await queries.teamScopedDeliveryAllowed(makeCtx({ keys, callerRole: role }))).toBe(true);
        }
        expect(db.readsOf("Permission")).toHaveLength(0);
        expect(db.readsOf("users/")).toHaveLength(0);
      }
    });

    // 12-07 Flash 初審 #1：反查欄位與 isTeamStaffForData 同一組（六個單欄位查詢）。
    test("反查只用六個單欄位查詢（不再帶 createdVia）；有 teamId 解得出時不查", async () => {
      const { queries, db } = setup({ "teams/tu": UC({ captainUid: "uidA" }), "users/uidB": { teamIds: ["tu"] } });
      await queries.teamScopedDeliveryAllowed(makeCtx({ keys: {} }));
      expect(db.readsOf("query:teams").sort()).toEqual([
        "query:teams:captainUid==uidA",
        "query:teams:coachUidsarray-containsuidA",
        "query:teams:leaderUidsarray-containsuidA",
        "query:teams:creatorUid==uidA",
        "query:teams:ownerUid==uidA",
        "query:teams:leaderUid==uidA",
      ].sort());
    });

    test.each(["creatorUid", "ownerUid", "leaderUid"])("舊格式俱樂部只有 %s 是呼叫者：反查命中，外人 false、成員 true", async (field) => {
      const seed = { "teams/tl": { id: "tl", [field]: "uidA" }, "users/uidB": { teamIds: [] } };
      expect(await setup(seed).queries.teamScopedDeliveryAllowed(makeCtx({ keys: {} }))).toBe(false);
      expect(await setup({ ...seed, "users/uidB": { teamIds: ["tl"] } }).queries.teamScopedDeliveryAllowed(makeCtx({ keys: {} }))).toBe(true);
      const present = setup({ "teams/tu": UC({ captainUid: "uidA" }), "users/uidB": { teamIds: ["tu"] } });
      await present.queries.teamScopedDeliveryAllowed(makeCtx({ keys: { teamId: "tu" } }));
      expect(present.db.readsOf("query:")).toHaveLength(0);
    });

    test("12-07 俱樂部統一：反查命中官方俱樂部幹部身分也套用（非成員 false、成員 true；舊格式公開 id 也算）", async () => {
      for (const teamData of [{ captainUid: "uidA" }, { coachUids: ["uidA"], createdVia: "admin" }, { leaderUids: ["uidA"], id: "pubL" }]) {
        const out = setup({ "teams/tl": teamData, "users/uidB": { teamIds: ["t9"] } });
        expect(await out.queries.teamScopedDeliveryAllowed(makeCtx({ keys: {} }))).toBe(false);
        const memberId = teamData.id || "tl";
        const member = setup({ "teams/tl": teamData, "users/uidB": { teamIds: [memberId] } });
        expect(await member.queries.teamScopedDeliveryAllowed(makeCtx({ keys: {} }))).toBe(true);
      }
    });

    // Opus 審 F3：非自建俱樂部另認單數 users.teamId；自建維持只認 teamIds。
    test("有 teamId 的本隊檢查：官方俱樂部收件者只有單數 teamId 也算成員，自建不算", async () => {
      const official = setup({ "teams/tl": { id: "tl", captainUid: "uidA" }, "users/uidB": { teamIds: [], teamId: "tl" } });
      expect(await official.queries.teamScopedDeliveryAllowed(makeCtx({ keys: { teamId: "tl" } }))).toBe(true);
      const own = setup({ "teams/tl": UC({ id: "tl", captainUid: "uidA" }), "users/uidB": { teamIds: [], teamId: "tl" } });
      expect(await own.queries.teamScopedDeliveryAllowed(makeCtx({ keys: { teamId: "tl" } }))).toBe(false);
    });

    test("命中但呼叫者有全站授權（admin／super_admin、team.manage_all）：照舊 true；team.create 不算", async () => {
      for (const role of ["admin", "super_admin"]) {
        const { queries } = setup({ "teams/tu": UC({ captainUid: "uidA" }), "users/uidB": { teamIds: [] } });
        expect(await queries.teamScopedDeliveryAllowed(makeCtx({ keys: {}, callerRole: role }))).toBe(true);
      }
      for (const [code, allowed] of [["team.manage_all", true], ["team.create", false]]) {
        const { queries } = setup({
          "teams/tu": UC({ coachUids: ["uidA"] }), "users/uidB": { teamIds: [] },
          "userPermissionGrants/uidA": { permissions: [code] },
        });
        expect(await queries.teamScopedDeliveryAllowed(makeCtx({ keys: {} }))).toBe(allowed);
      }
    });

    test("LINE 重用 recipientFound，零 users 讀取；巢狀路徑不讀子集合；反查失敗往外丟", async () => {
      const { queries, db } = setup({ "teams/tu": UC({ leaderUids: ["uidA"] }), "teams/t1/students/forged": { ownerUid: "uidA" } });
      expect(await queries.teamScopedDeliveryAllowed(makeCtx({
        keys: { teamId: "t1/students/forged" }, recipientFound: { docId: "uidB", data: { teamIds: ["tu"] } },
      }))).toBe(true);
      expect(db.readsOf("users/")).toHaveLength(0);
      expect(db.reads.some((item) => item.includes("students"))).toBe(false);
      const failing = setup({}, { query: (path) => (path === "teams" ? boom() : null) });
      await expect(failing.queries.teamScopedDeliveryAllowed(makeCtx({ keys: {} }))).rejects.toThrow("UNAVAILABLE");
    });
  });

  test("讀取失敗往外丟（由決策層轉 deny）", async () => {
    const team = setup({ "teams/t1": OWN }, { get: (path) => (path === "teams/t1" ? boom() : null) });
    await expect(team.queries.teamScopedDeliveryAllowed(ctxOf())).rejects.toThrow("UNAVAILABLE");
    const user = setup({ "teams/t1": OWN }, { get: (path) => (path === "users/uidB" ? boom() : null) });
    await expect(user.queries.teamScopedDeliveryAllowed(ctxOf())).rejects.toThrow("UNAVAILABLE");
    const grants = setup({ "teams/t1": OWN }, { get: (path) => (path.startsWith("userPermissionGrants/") ? boom() : null) });
    await expect(grants.queries.teamScopedDeliveryAllowed(ctxOf())).rejects.toThrow("UNAVAILABLE");
  });
});

// 12-07 俱樂部統一（Q6 的 R4 例外）：入隊審核結果不要求收件者已是成員，但要有真實申請，仍擋任填外人。
describe("teamJoinReviewScopeAllowed", () => {
  const ctxOf = (extra = {}) => makeCtx({
    source: "team_join_review:reject", callerUid: "uidCap", recipientUid: "uidApply",
    keys: { teamId: "t1", applicantUid: "uidApply" }, ...extra,
  });
  const request = (teamId = "t1", applicantUid = "uidApply") => ({ actionType: "team_join_request", meta: { applicantUid, teamId } });

  test.each([
    ["官方", {}],
    ["自建", { createdVia: "user_capability" }],
  ])("%s俱樂部：幹部信箱有這人對本隊的申請 → 非成員也 true", async (_name, extraTeam) => {
    const { queries, db } = setup({ "teams/t1": { ...TEAM, ...extraTeam }, "users/uidCap/inbox/m1": request() });
    expect(await queries.teamJoinReviewScopeAllowed(ctxOf())).toBe(true);
    expect(db.readsOf("query:users/uidCap/inbox")).toEqual(["query:users/uidCap/inbox:meta.applicantUid==uidApply&actionType==team_join_request&meta.teamId==t1"]);
  });

  test("任填外人（沒有申請）、申請的是別隊、文件不是入隊申請：false", async () => {
    expect(await setup().queries.teamJoinReviewScopeAllowed(ctxOf())).toBe(false);
    expect(await setup({ "users/uidCap/inbox/m1": request("t2") }).queries.teamJoinReviewScopeAllowed(ctxOf())).toBe(false);
    expect(await setup({ "users/uidCap/inbox/m1": { ...request(), actionType: "system" } }).queries.teamJoinReviewScopeAllowed(ctxOf())).toBe(false);
  });

  test("收件者不是請求裡的申請人：false（不查信箱）", async () => {
    const { queries, db } = setup({ "users/uidCap/inbox/m1": request("t1", "uidOther") });
    expect(await queries.teamJoinReviewScopeAllowed(ctxOf({ keys: { teamId: "t1", applicantUid: "uidOther" } }))).toBe(false);
    expect(db.readsOf("inbox")).toHaveLength(0);
  });

  test("收件者已是成員（同意後）：true，不查信箱；非幹部：false", async () => {
    const member = setup({ "users/uidApply": { teamIds: ["t1"] } });
    expect(await member.queries.teamJoinReviewScopeAllowed(ctxOf({ source: "team_join_review:approve" }))).toBe(true);
    expect(member.db.readsOf("inbox")).toHaveLength(0);
    const nonStaff = setup({ "users/uidApply": { teamIds: ["t1"] }, "users/uidX/inbox/m1": request() });
    expect(await nonStaff.queries.teamJoinReviewScopeAllowed(ctxOf({ callerUid: "uidX" }))).toBe(false);
  });

  test("broadcast：幹部呼叫者即 true（收件者是否幹部由 recipientIsReviewTarget 把關）", async () => {
    const { queries } = setup();
    expect(await queries.teamJoinReviewScopeAllowed(ctxOf({ source: "team_join_review:broadcast:reject", recipientUid: "uidCoach" }))).toBe(true);
  });

  test("全站授權者 true；舊格式公開 id 的申請也算；隊伍解不出時沿用反查", async () => {
    const admin = setup();
    expect(await admin.queries.teamJoinReviewScopeAllowed(ctxOf({ callerUid: "uidZ", callerRole: "admin" }))).toBe(true);
    const legacy = setup({ "teams/t1": { ...TEAM, id: "pub1" }, "users/uidCap/inbox/m1": request("pub1") });
    expect(await legacy.queries.teamJoinReviewScopeAllowed(ctxOf())).toBe(true);
    const missing = setup({ "teams/t1": { ...TEAM, captainUid: "uidOther" } });
    expect(await missing.queries.teamJoinReviewScopeAllowed(ctxOf({ keys: { teamId: "t404", applicantUid: "uidApply" }, callerUid: "uidNobody" }))).toBe(true);
  });

  test("信箱查詢丟錯往外丟", async () => {
    const broken = setup({}, { query: (path) => (path.endsWith("/inbox") ? boom() : null) });
    await expect(broken.queries.teamJoinReviewScopeAllowed(ctxOf())).rejects.toThrow("UNAVAILABLE");
  });
});
