"use strict";

// club-joined-at（站長 12-08）：users/{uid}.teamJoinedAtByTeam.{teamKey} 的寫入與清除。
// 假 Firestore 的 update 是淺合併，點路徑在文件上會變成字面 key；真實巢狀語意由 tests/emulator/team-joined-at-emulator.test.js 驗證。

const {
  JOINED_AT_FIELD,
  isJoinedAtKey,
  joinedAtDeleteFields,
  joinedAtSetFields,
} = require("../../functions/team-joined-at");
const { createRemoveTeamMemberHandler } = require("../../functions/team-member-removal");
const { cleanMemberships } = require("../../functions/team-deletion-members");
const {
  FakeHttpsError,
  ROLE_LEVELS,
  buildOperationLogPayload,
  createAccess,
  createFakeFirestore,
  createLogger,
  mockCallerAccess,
  permissionDocsFor,
} = require("./team-callable-fake-db");

const TS = "SERVER_TS";
const DEL = "DELETE_SENTINEL";
const FieldValue = { serverTimestamp: () => TS, delete: () => DEL };

describe("team-joined-at helper", () => {
  test("欄位名稱固定為 teamJoinedAtByTeam（FC-B getMemberJoinTime 第一個讀的 map）", () => {
    expect(JOINED_AT_FIELD).toBe("teamJoinedAtByTeam");
  });

  test.each([
    ["tm_1772098773535_xwom46", true],
    ["G3WbDZAzmYADMvaCFc5g", true],
    ["a-b_c", true],
    ["x".repeat(128), true],
    ["x".repeat(129), false],
    ["", false],
    ["a.b", false],
    ["a/b", false],
    ["a b", false],
    ["`a`", false],
    [123, false],
    [null, false],
  ])("isJoinedAtKey(%j) = %s", (key, expected) => {
    expect(isJoinedAtKey(key)).toBe(expected);
  });

  test("joinedAtSetFields：合法 key 回點路徑＋serverTimestamp", () => {
    expect(joinedAtSetFields("tm_a", FieldValue)).toEqual({ "teamJoinedAtByTeam.tm_a": TS });
  });

  test("joinedAtSetFields：key 不合法、沒有 FieldValue 都回空物件（入隊照常、只略過日期）", () => {
    expect(joinedAtSetFields("a.b", FieldValue)).toEqual({});
    expect(joinedAtSetFields("tm_a", null)).toEqual({});
    expect(joinedAtSetFields("tm_a", {})).toEqual({});
  });

  test("joinedAtDeleteFields：只刪 map 內真的有的 key，去重、略過不合法 key", () => {
    const user = { teamJoinedAtByTeam: { tm_a: 1, tm_b: 2, "a.b": 3 } };
    expect(joinedAtDeleteFields(user, ["tm_a", "tm_a", "tm_c", "a.b"], FieldValue))
      .toEqual({ "teamJoinedAtByTeam.tm_a": DEL });
  });

  test.each([
    ["沒有 map", {}],
    ["map 是字串", { teamJoinedAtByTeam: "2026-01-01" }],
    ["map 是陣列", { teamJoinedAtByTeam: ["tm_a"] }],
    ["map 是 null", { teamJoinedAtByTeam: null }],
  ])("joinedAtDeleteFields：%s → 不寫", (_, user) => {
    expect(joinedAtDeleteFields(user, ["tm_a"], FieldValue)).toEqual({});
  });

  test("joinedAtDeleteFields：FieldValue 沒有 delete 時不寫", () => {
    expect(joinedAtDeleteFields({ teamJoinedAtByTeam: { tm_a: 1 } }, ["tm_a"], { serverTimestamp: () => TS })).toEqual({});
  });
});

describe("removeTeamMember 清加入日期（甲案）", () => {
  const TEAM = "tm_main";
  const seed = (memberExtra = {}) => ({
    [`teams/${TEAM}`]: { id: TEAM, name: "測試俱樂部", captainUid: "U-cap", leaderUids: [], coachUids: [] },
    "teams/tm_b": { id: "tm_b", name: "B 隊" },
    "users/U-cap": { uid: "U-cap", displayName: "主席", role: "captain", teamId: TEAM, teamName: "測試俱樂部", teamIds: [TEAM], teamNames: ["測試俱樂部"] },
    "users/U-m1": {
      uid: "U-m1", displayName: "小明", role: "user",
      teamId: TEAM, teamName: "測試俱樂部", teamIds: [TEAM, "tm_b"], teamNames: ["測試俱樂部", "B 隊"],
      ...memberExtra,
    },
  });
  const setup = (docs) => {
    const access = createAccess({ role: "captain" });
    const fake = createFakeFirestore({ ...permissionDocsFor(access, "U-cap"), ...docs });
    const handler = createRemoveTeamMemberHandler({
      db: fake.db, HttpsError: FakeHttpsError, FieldValue, roleLevels: ROLE_LEVELS,
      getCallerAccessContext: jest.fn(async () => mockCallerAccess(access)),
      buildOperationLogPayload, logger: createLogger(), now: () => new Date("2026-12-08T08:00:00Z"),
    });
    return { fake, call: (data) => handler({ auth: { uid: "U-cap" }, data }) };
  };

  test("有本隊日期：同一次 users 更新刪掉本隊 key，別隊 key 不動", async () => {
    const { fake, call } = setup(seed({ teamJoinedAtByTeam: { [TEAM]: "old", tm_b: "keep" } }));
    await expect(call({ teamId: TEAM, memberUid: "U-m1" })).resolves.toMatchObject({ ok: true });
    const userWrites = fake.writesTo("users/U-m1");
    expect(userWrites).toHaveLength(1);
    expect(userWrites[0].data).toMatchObject({ teamIds: ["tm_b"], [`teamJoinedAtByTeam.${TEAM}`]: DEL });
    expect(userWrites[0].data).not.toHaveProperty("teamJoinedAtByTeam.tm_b");
  });

  test("沒有日期 map：更新內容與原本相同，不多寫 key", async () => {
    const { fake, call } = setup(seed());
    await call({ teamId: TEAM, memberUid: "U-m1" });
    const [write] = fake.writesTo("users/U-m1");
    expect(Object.keys(write.data).filter((k) => k.startsWith("teamJoinedAtByTeam"))).toEqual([]);
  });
});

describe("deleteTeam 成員清理刪加入日期（甲案）", () => {
  const TEAM = "tm_main";
  const ctx = { teamId: "tm_m...ain" };
  const docsOf = (fake, uids) => Promise.all(uids.map((uid) => fake.db.collection("users").doc(uid).get()));

  test("一般格式（批次）：刪本隊 key、保留別隊 key；沒有 map 的成員不寫日期欄", async () => {
    const fake = createFakeFirestore({
      [`teams/${TEAM}`]: { id: TEAM, name: "主隊" },
      "teams/tm_b": { id: "tm_b", name: "B 隊" },
      "users/U-a": { uid: "U-a", teamId: TEAM, teamName: "主隊", teamIds: [TEAM, "tm_b"], teamNames: ["主隊", "B 隊"],
        teamJoinedAtByTeam: { [TEAM]: "t1", tm_b: "t2" } },
      "users/U-b": { uid: "U-b", teamId: TEAM, teamName: "主隊", teamIds: [TEAM], teamNames: ["主隊"] },
    });
    const progress = { cleanedMembers: 0 };
    const memberDocs = await docsOf(fake, ["U-a", "U-b"]);
    await expect(cleanMemberships({ db: fake.db, FieldValue, memberDocs, teamDocId: TEAM, logger: createLogger(), ctx, progress }))
      .resolves.toEqual({ failed: [] });
    const [a] = fake.writesTo("users/U-a");
    const [b] = fake.writesTo("users/U-b");
    expect(a.data).toMatchObject({ teamIds: ["tm_b"], [`teamJoinedAtByTeam.${TEAM}`]: DEL });
    expect(a.data).not.toHaveProperty("teamJoinedAtByTeam.tm_b");
    expect(Object.keys(b.data).filter((k) => k.startsWith("teamJoinedAtByTeam"))).toEqual([]);
    expect(progress.cleanedMembers).toBe(2);
  });

  test("舊格式（交易，含安全別名）：文件 id 與舊 id 兩個 key 都刪", async () => {
    const DOC = "docLegacy01";
    const LEGACY = "tm_legacy";
    const fake = createFakeFirestore({
      [`teams/${DOC}`]: { id: LEGACY, name: "舊隊" },
      "users/U-a": { uid: "U-a", teamId: LEGACY, teamName: "舊隊", teamIds: [LEGACY], teamNames: ["舊隊"],
        teamJoinedAtByTeam: { [LEGACY]: "t1", [DOC]: "t0", other: "t9" } },
    });
    const memberDocs = await docsOf(fake, ["U-a"]);
    await cleanMemberships({ db: fake.db, FieldValue, memberDocs, teamDocId: DOC, membershipTeamIds: [DOC, LEGACY],
      logger: createLogger(), ctx, progress: { cleanedMembers: 0 } });
    const [write] = fake.writesTo("users/U-a");
    expect(write.via).toBe("tx");
    expect(write.data).toMatchObject({ teamIds: [], [`teamJoinedAtByTeam.${LEGACY}`]: DEL, [`teamJoinedAtByTeam.${DOC}`]: DEL });
    expect(write.data).not.toHaveProperty("teamJoinedAtByTeam.other");
  });
});

// reviewTeamJoin 的核准／已是成員／teamId 含點三案放在 tests/unit/team-join-review.test.js（沿用該檔完整 harness）。
