"use strict";

const {
  countTeamMembers,
  createRecountTeamMembersHandler,
} = require("../../functions/team-member-count");

class MockHttpsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

describe("recountTeamMembers — pure function & callable", () => {
  describe("countTeamMembers (golden scenarios from team-member-count.test.js)", () => {
    test("counts active extra students and deduplicates linked user students", () => {
      const students = [
        { id: "stu-cache", name: "快取學員", enrollStatus: "active" },
        { id: "stu-linked", name: "正式隊員學員", selfUid: "member", enrollStatus: "active" },
        { id: "stu-pending", name: "待審核學員", enrollStatus: "pending" },
      ];
      const users = [
        { uid: "member", name: "正式隊員", teamId: "teamA" },
        { uid: "captain", name: "主席" },
      ];
      const team = {
        id: "teamA",
        captainUid: "captain",
        students: [
          { id: "stu-direct", name: "手動新增學員", enrollStatus: "active" },
          { id: "stu-removed", name: "移除學員", enrollStatus: "removed" },
        ],
      };

      const result = countTeamMembers({ team, users, students });
      expect(result.members).toBe(4);
      expect(result.notes).toEqual([]);
    });

    test("deduplicates staff across captainUid, leaderUids, coachUids and teamIds members", () => {
      const team = {
        id: "teamB",
        captainUid: "u_cap",
        leaderUids: ["u_lead1", "u_cap"],
        leaderUid: "u_legacy_ignored_when_array_present",
        coachUids: ["u_coach1", "u_lead1"],
      };
      const users = [
        { uid: "u_cap", teamIds: ["teamB"] },
        { uid: "u_lead1", teamIds: ["teamB"] },
        { uid: "u_member1", teamIds: ["teamB"] },
        { uid: "u_other", teamIds: ["teamC"] },
      ];

      const result = countTeamMembers({ team, users, students: [] });
      // u_cap, u_lead1, u_coach1, u_member1 = 4
      expect(result.members).toBe(4);
    });

    test("omits name-only fallback keys and reports in notes (R-ID-002)", () => {
      const team = {
        id: "teamC",
        captainUid: "u_cap",
      };
      const users = [
        { uid: "u_cap", name: "Captain" },
        { name: "LegacyNoUidUser", teamId: "teamC" },
      ];
      const students = [
        { name: "NameOnlyStudent", enrollStatus: "active" },
        { id: "stu_1", name: "ValidStudent", enrollStatus: "active" },
      ];

      const result = countTeamMembers({ team, users, students });
      // u_cap + stu_1 = 2
      expect(result.members).toBe(2);
      expect(result.notes).toHaveLength(2);
      expect(result.notes[0]).toMatch(/R-ID-002/);
      expect(result.notes[1]).toMatch(/R-ID-002/);
    });
  });

  describe("Callable handler: reads all sources and writes only members + updatedAt", () => {
    function createMockTeamDb({
      teamData = { id: "teamA", captainUid: "u_captain", coachUids: ["u_coach"] },
      teamIdsUsers = [],
      legacyTeamIdUsers = [],
      staffUsersByUid = {},
      students = [],
      updateError = null,
      markClubStatsProj,
    } = {}) {
      const updateCalls = [];
      const teamDocRef = {
        id: "teamA",
        path: "teams/teamA",
        collection: jest.fn((sub) => {
          if (sub !== "students") throw new Error(`Unexpected subcollection: ${sub}`);
          return {
            get: jest.fn(async () => ({
              docs: students.map((s, i) => ({ id: s._docId || s.id || `stu_${i}`, exists: true, data: () => s })),
            })),
          };
        }),
        update: jest.fn(async (payload) => {
          if (updateError) throw updateError;
          updateCalls.push(payload);
        }),
      };

      const teamSnap = {
        exists: true,
        id: "teamA",
        ref: teamDocRef,
        data: () => teamData,
      };

      const db = {
        collection: jest.fn((colName) => {
          if (colName === "teams") {
            return {
              doc: jest.fn(() => ({
                get: jest.fn(async () => teamSnap),
              })),
              where: jest.fn(() => ({
                limit: jest.fn(() => ({
                  get: jest.fn(async () => ({ docs: [teamSnap] })),
                })),
              })),
            };
          }
          if (colName === "users") {
            return {
              where: jest.fn((field, op, val) => ({
                get: jest.fn(async () => {
                  if (field === "teamIds" && op === "array-contains" && val === "teamA") {
                    return {
                      docs: teamIdsUsers.map((u) => ({ id: u._docId || u.uid, exists: true, data: () => u })),
                    };
                  }
                  if (field === "teamId" && op === "==" && val === "teamA") {
                    return {
                      docs: legacyTeamIdUsers.map((u) => ({ id: u._docId || u.uid, exists: true, data: () => u })),
                    };
                  }
                  return { docs: [] };
                }),
              })),
              doc: jest.fn((uid) => ({
                get: jest.fn(async () => {
                  const u = staffUsersByUid[uid];
                  return u
                    ? { id: uid, exists: true, data: () => u }
                    : { id: uid, exists: false, data: () => null };
                }),
              })),
            };
          }
          throw new Error(`Unexpected collection: ${colName}`);
        }),
      };

      const logger = { error: jest.fn() };
      const handler = createRecountTeamMembersHandler({
        HttpsError: MockHttpsError,
        db,
        FieldValue: { serverTimestamp: () => "SERVER_TS" },
        getCallerAccessContext: jest.fn(async () => ({
          role: "user",
          isSuperAdmin: false,
          hasPermission: () => false,
        })),
        logger,
        ...(markClubStatsProj ? { markClubStatsProj } : {}),
      });

      return { handler, updateCalls, logger };
    }

    test("rejects unauthenticated requests", async () => {
      const { handler } = createMockTeamDb();
      await expect(handler({ auth: null, data: { teamId: "teamA" } }))
        .rejects.toMatchObject({ code: "unauthenticated" });
    });

    test("queries teamIds, legacy teamId, staff users, and students subcollection, then writes only members and updatedAt", async () => {
      const { handler, updateCalls } = createMockTeamDb({
        teamData: {
          id: "teamA",
          name: "Alpha FC",
          captainUid: "u_captain",
          coachUids: ["u_coach"],
        },
        teamIdsUsers: [
          { uid: "u_m1", teamIds: ["teamA"] },
          { uid: "u_m2", teamIds: ["teamA"] },
        ],
        legacyTeamIdUsers: [
          { uid: "u_m2", teamId: "teamA" }, // 與 teamIds 重複
          { uid: "u_legacy", teamId: "teamA" },
        ],
        staffUsersByUid: {
          u_captain: { uid: "u_captain", name: "Cap" },
          u_coach: { uid: "u_coach", name: "Coach" },
        },
        students: [
          { id: "stu_1", enrollStatus: "active" },
          { id: "stu_2", selfUid: "u_m1", enrollStatus: "active" }, // 與正式隊員去重
          { id: "stu_3", enrollStatus: "pending" }, // 不計入
        ],
      });

      // 由剛退隊的一般成員觸發重算
      const res = await handler({
        auth: { uid: "u_just_left_member" },
        data: { teamId: "teamA" },
      });

      // u_captain, u_coach, u_m1, u_m2, u_legacy, stu_1 = 6
      expect(res).toEqual({
        success: true,
        members: 6,
      });

      expect(updateCalls).toHaveLength(1);
      expect(updateCalls[0]).toEqual({
        members: 6,
        updatedAt: "SERVER_TS",
      });
    });

    describe("俱樂部賽事數據投影標記（重算失敗或人數沒變時補寫）", () => {
      const req = { auth: { uid: "u_just_left_member" }, data: { teamId: "teamA" } };
      const twoMembers = {
        teamIdsUsers: [{ uid: "u_m1", teamIds: ["teamA"] }],
        staffUsersByUid: { u_captain: { uid: "u_captain" } },
      };

      test("人數有變：teams 觸發器會寫標記，這裡不重複寫", async () => {
        const mark = jest.fn(async () => 1);
        const { handler } = createMockTeamDb({
          ...twoMembers,
          teamData: { id: "teamA", captainUid: "u_captain", members: 3 },
          markClubStatsProj: mark,
        });
        await expect(handler(req)).resolves.toEqual({ success: true, members: 2 });
        expect(mark).not.toHaveBeenCalled();
      });

      test("人數沒變：補寫一筆標記，鍵是 teams 文件 id", async () => {
        const mark = jest.fn(async () => 1);
        const { handler, updateCalls } = createMockTeamDb({
          ...twoMembers,
          teamData: { id: "teamA", captainUid: "u_captain", members: 2 },
          markClubStatsProj: mark,
        });
        await expect(handler(req)).resolves.toEqual({ success: true, members: 2 });
        expect(updateCalls).toHaveLength(1);
        expect(mark).toHaveBeenCalledTimes(1);
        expect(mark).toHaveBeenCalledWith("teamA");
      });

      test("寫 teams 失敗：先補寫標記，再回 internal（不蓋掉原錯誤）", async () => {
        const mark = jest.fn(async () => 1);
        const { handler } = createMockTeamDb({
          ...twoMembers,
          teamData: { id: "teamA", captainUid: "u_captain", members: 3 },
          updateError: Object.assign(new Error("deadline"), { code: "deadline-exceeded" }),
          markClubStatsProj: mark,
        });
        await expect(handler(req)).rejects.toMatchObject({ code: "internal", message: "TEAM_RECOUNT_FAILED" });
        expect(mark).toHaveBeenCalledTimes(1);
        expect(mark).toHaveBeenCalledWith("teamA");
      });

      test("標記也寫失敗：只記錄，重算結果照常回傳", async () => {
        const mark = jest.fn(async () => { throw Object.assign(new Error("unavailable"), { code: 14 }); });
        const { handler, logger } = createMockTeamDb({
          ...twoMembers,
          teamData: { id: "teamA", captainUid: "u_captain", members: 2 },
          markClubStatsProj: mark,
        });
        await expect(handler(req)).resolves.toEqual({ success: true, members: 2 });
        const logged = logger.error.mock.calls.map((c) => JSON.parse(c[0]));
        expect(logged).toEqual([expect.objectContaining({ step: "clubStatsProjMark", reason: "unchanged", errorCode: 14 })]);
      });

      test("找不到俱樂部：不寫標記", async () => {
        const mark = jest.fn(async () => 1);
        const db = {
          collection: jest.fn(() => ({
            doc: jest.fn(() => ({ get: jest.fn(async () => ({ exists: false, data: () => null })) })),
            where: jest.fn(() => ({ limit: jest.fn(() => ({ get: jest.fn(async () => ({ docs: [] })) })) })),
          })),
        };
        const handler = createRecountTeamMembersHandler({
          HttpsError: MockHttpsError, db, FieldValue: {}, logger: { error: jest.fn() }, markClubStatsProj: mark,
        });
        await expect(handler(req)).rejects.toMatchObject({ code: "not-found" });
        expect(mark).not.toHaveBeenCalled();
      });

      test("文件 id 與邏輯 id 不同：標記用 teams 文件 id（同觸發器 event.params.teamId）", async () => {
        const mark = jest.fn(async () => 1);
        const teamRef = {
          id: "docX",
          collection: jest.fn(() => ({ get: jest.fn(async () => ({ docs: [] })) })),
          update: jest.fn(async () => {}),
        };
        const teamSnap = { exists: true, id: "docX", ref: teamRef, data: () => ({ id: "teamA", captainUid: "u_captain", members: 1 }) };
        const db = {
          collection: jest.fn((col) => {
            if (col === "teams") {
              return {
                doc: jest.fn(() => ({ get: jest.fn(async () => ({ exists: false, data: () => null })) })),
                where: jest.fn(() => ({ limit: jest.fn(() => ({ get: jest.fn(async () => ({ docs: [teamSnap] })) })) })),
              };
            }
            return {
              where: jest.fn(() => ({ get: jest.fn(async () => ({ docs: [] })) })),
              doc: jest.fn((uid) => ({ get: jest.fn(async () => ({ id: uid, exists: true, data: () => ({ uid }) })) })),
            };
          }),
        };
        const handler = createRecountTeamMembersHandler({
          HttpsError: MockHttpsError, db, FieldValue: {}, logger: { error: jest.fn() }, markClubStatsProj: mark,
        });
        await expect(handler(req)).resolves.toEqual({ success: true, members: 1 });
        expect(mark).toHaveBeenCalledWith("docX");
      });

      test("與 teams 觸發器互補：觸發器不寫時這裡才寫（undefined、null、字串、數字）", async () => {
        const { teamWriteNeedsProjMark } = require("../../functions/club-comp-stats-marks");
        for (const stored of [undefined, null, "2", 2, 3]) {
          const mark = jest.fn(async () => 1);
          const teamData = { id: "teamA", captainUid: "u_captain" };
          if (stored !== undefined) teamData.members = stored;
          const { handler } = createMockTeamDb({ ...twoMembers, teamData, markClubStatsProj: mark });
          await expect(handler(req)).resolves.toEqual({ success: true, members: 2 });
          const triggerMarks = teamWriteNeedsProjMark(true, teamData, true, { ...teamData, members: 2 });
          expect([stored, mark.mock.calls.length + (triggerMarks ? 1 : 0)]).toEqual([stored, 1]);
        }
      });

      test("標記寫入卡住：5 秒上限後只記錄，回傳不受影響", async () => {
        jest.useFakeTimers();
        try {
          const mark = jest.fn(() => new Promise(() => {}));
          const { handler, logger } = createMockTeamDb({
            ...twoMembers,
            teamData: { id: "teamA", captainUid: "u_captain", members: 2 },
            markClubStatsProj: mark,
          });
          const p = handler(req);
          await jest.advanceTimersByTimeAsync(5000);
          await expect(p).resolves.toEqual({ success: true, members: 2 });
          expect(JSON.parse(logger.error.mock.calls[0][0])).toMatchObject({ step: "clubStatsProjMark", errorCode: "mark-timeout" });
        } finally {
          jest.useRealTimers();
        }
      });

      test("未登入、缺 teamId：不寫標記", async () => {
        const mark = jest.fn(async () => 1);
        const { handler } = createMockTeamDb({ ...twoMembers, markClubStatsProj: mark });
        await expect(handler({ auth: null, data: { teamId: "teamA" } })).rejects.toMatchObject({ code: "unauthenticated" });
        await expect(handler({ auth: { uid: "u1" }, data: {} })).rejects.toMatchObject({ code: "invalid-argument" });
        expect(mark).not.toHaveBeenCalled();
      });

      test("teamId 形狀不符被略過（寫 0 筆）：留紀錄", async () => {
        const { handler, logger } = createMockTeamDb({
          ...twoMembers,
          teamData: { id: "teamA", captainUid: "u_captain", members: 2 },
          markClubStatsProj: jest.fn(async () => 0),
        });
        await expect(handler(req)).resolves.toEqual({ success: true, members: 2 });
        expect(JSON.parse(logger.error.mock.calls[0][0])).toMatchObject({ step: "clubStatsProjMark", errorCode: "bad-team-id" });
      });

      test("沒注入標記函式（舊呼叫端）：行為不變", async () => {
        const { handler } = createMockTeamDb({
          ...twoMembers,
          teamData: { id: "teamA", captainUid: "u_captain", members: 2 },
        });
        await expect(handler(req)).resolves.toEqual({ success: true, members: 2 });
      });
    });
  });
});
