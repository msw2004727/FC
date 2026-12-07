"use strict";

const promotion = require("../../functions/team-role-promotion");
const { createFakeFirestore } = require("./team-callable-fake-db");

const { getSavedTeamRoleExcludingTeam } = promotion;

function roleOf(teams, excludeTeamDocId, uid = "U-x") {
  const fake = createFakeFirestore(Object.fromEntries(
    Object.entries(teams).map(([id, data]) => [`teams/${id}`, data]),
  ));
  return getSavedTeamRoleExcludingTeam({ db: fake.db, uid, excludeTeamDocId });
}

describe("getSavedTeamRoleExcludingTeam（T-027 7b(A) 新增，deleteTeam 專用）", () => {
  test("既有 export 不變，只新增這一個", () => {
    expect(Object.keys(promotion).sort()).toEqual([
      "createAutoPromoteTeamRoleCallable",
      "createAutoPromoteTeamRoleHandler",
      "getRoleDecision",
      "getSavedTeamRoleExcludingTeam",
      "resolveStrictUserIdentity",
    ]);
  });

  test.each([
    ["只在被排除的隊當主席", { del: { captainUid: "U-x" } }, "user"],
    ["只在被排除的隊當教練", { del: { coachUids: ["U-x"] } }, "user"],
    ["只在被排除的隊當經理（leaderUids）", { del: { leaderUids: ["U-x"] } }, "user"],
    ["只在被排除的隊當經理（舊 leaderUid）", { del: { leaderUid: "U-x" } }, "user"],
    ["被排除的隊與別隊都是主席", { del: { captainUid: "U-x" }, other: { captainUid: "U-x" } }, "captain"],
    ["被排除的隊當主席、別隊當教練", { del: { captainUid: "U-x" }, other: { coachUids: ["U-x"] } }, "coach"],
    ["被排除的隊當主席、別隊當經理", { del: { captainUid: "U-x" }, other: { leaderUids: ["U-x"] } }, "coach"],
    ["被排除的隊當主席、別隊是舊 leaderUid 經理", { del: { captainUid: "U-x" }, other: { leaderUid: "U-x" } }, "coach"],
    ["別隊當主席", { del: {}, other: { captainUid: "U-x" } }, "captain"],
    ["別隊主席是別人", { del: { captainUid: "U-x" }, other: { captainUid: "U-y" } }, "user"],
  ])("%s → %s", async (_label, teams, expected) => {
    await expect(roleOf(teams, "del")).resolves.toBe(expected);
  });

  test("沒指定要排除的 team 時，行為等同「全部都算」（與 getSavedTeamRole 的查詢語意相同）", async () => {
    await expect(roleOf({ del: { captainUid: "U-x" } }, undefined)).resolves.toBe("captain");
    await expect(roleOf({ del: { coachUids: ["U-x"] } }, undefined)).resolves.toBe("coach");
    await expect(roleOf({ del: {} }, undefined)).resolves.toBe("user");
  });

  test("排除依據是「文件 id」：邏輯 id≠文件 id 的隊伍也能正確排除；傳邏輯 id 不會排除", async () => {
    const teams = { doc_x: { id: "tm_logic", captainUid: "U-x" } };
    await expect(roleOf(teams, "doc_x")).resolves.toBe("user");
    await expect(roleOf(teams, "tm_logic")).resolves.toBe("captain");
  });

  test("同一人在被排除隊的多個欄位都有職務，仍只算別隊", async () => {
    const teams = {
      del: { captainUid: "U-x", coachUids: ["U-x"], leaderUids: ["U-x"], leaderUid: "U-x" },
      other: { coachUids: ["U-x"] },
    };
    await expect(roleOf(teams, "del")).resolves.toBe("coach");
  });

  // T-090i：自建俱樂部（createdVia=='user_capability'）的職員欄位一律不算。
  test.each([
    ["只在自建隊當主席", { other: { createdVia: "user_capability", captainUid: "U-x" } }, "user"],
    ["只在自建隊當教練", { other: { createdVia: "user_capability", coachUids: ["U-x"] } }, "user"],
    ["只在自建隊當經理（leaderUids）", { other: { createdVia: "user_capability", leaderUids: ["U-x"] } }, "user"],
    ["只在自建隊當經理（舊 leaderUid）", { other: { createdVia: "user_capability", leaderUid: "U-x" } }, "user"],
    ["自建隊主席＋legacy 隊教練", { a: { createdVia: "user_capability", captainUid: "U-x" }, b: { coachUids: ["U-x"] } }, "coach"],
    ["createdVia 非精確標記視為 legacy", { other: { createdVia: "admin", captainUid: "U-x" } }, "captain"],
  ])("T-090i %s → %s", async (_label, teams, expected) => {
    await expect(roleOf(teams, "del")).resolves.toBe(expected);
    await expect(roleOf(teams, undefined)).resolves.toBe(expected);
  });

  test("T-090i 大量自建隊掛名不會擠掉同一人的 legacy 隊（分頁讀到底）", async () => {
    const teams = Object.fromEntries(Array.from({ length: 23 }, (_, i) => [
      `a${String(i).padStart(2, "0")}`, { createdVia: "user_capability", captainUid: "U-x" },
    ]));
    teams.z_legacy = { captainUid: "U-x" };
    await expect(roleOf(teams, "del")).resolves.toBe("captain");
    await expect(roleOf(teams, "z_legacy")).resolves.toBe("user");
  });
});
