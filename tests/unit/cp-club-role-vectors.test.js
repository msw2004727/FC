"use strict";

// 賽事名單俱樂部職位共用向量：clubMirrorFromTeam → captainUids／leaderUids／coachUids 的優先序。
// 修改向量或鏡像欄位規則時，FC-B inviterRoleLabel 端要同步套用同一份向量。

const { clubMirrorFromTeam, needsWrite } = require("../../functions/cp-club-mirror");

const CASES = require("../fixtures/cp-club-role-vectors.json").cases;

function clubRoleOf(doc, uid) {
  if (Array.isArray(doc.captainUids) && doc.captainUids.includes(uid)) return "captain";
  if (Array.isArray(doc.leaderUids) && doc.leaderUids.includes(uid)) return "leader";
  if (Array.isArray(doc.coachUids) && doc.coachUids.includes(uid)) return "coach";
  return null;
}

describe("俱樂部職位共用向量（captainUids／leaderUids）", () => {
  test.each(CASES.map((c) => [c.name, c]))("%s", (_name, c) => {
    expect(clubRoleOf(clubMirrorFromTeam(c.team), c.uid)).toBe(c.expected);
  });

  test("沒有主席／經理／教練的 team，鏡像 key 集合與改前相同", () => {
    const doc = clubMirrorFromTeam({ name: "no optional" });
    expect(Object.keys(doc).sort()).toEqual(["image", "name", "repUids"]);
    expect(doc).not.toHaveProperty("captainUids");
    expect(doc).not.toHaveProperty("leaderUids");
  });

  test("needsWrite：既有鏡像少了 captainUids 回 true", () => {
    const planned = clubMirrorFromTeam({ captainUid: "cap" });
    const existing = { repUids: planned.repUids, name: planned.name, image: planned.image, srcUpdatedAt: 1 };
    expect(needsWrite(existing, planned)).toBe(true);
  });

  test("needsWrite：完全相同回 false", () => {
    const planned = clubMirrorFromTeam({ captainUid: "cap" });
    const existing = { ...planned, srcUpdatedAt: 1 };
    expect(needsWrite(existing, planned)).toBe(false);
  });

  test("needsWrite：既有多了 leaderUids 但計畫沒有回 true", () => {
    const planned = clubMirrorFromTeam({ captainUid: "cap" });
    const existing = { ...planned, leaderUids: ["extra"], srcUpdatedAt: 1 };
    expect(needsWrite(existing, planned)).toBe(true);
  });
});
