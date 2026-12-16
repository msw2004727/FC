"use strict";

// block-edges 純函式單元測試：路徑組裝與封鎖判斷矩陣。

const { FakeDb } = require("./social-graph-fake-db");
const {
  blockEdgeId,
  edgeRefs,
  moderationConfigRef,
  isBlockEnforcementOn,
  evaluateBlock,
} = require("../../functions/block-edges");

const A = "U" + "a".repeat(32);
const B = "U" + "b".repeat(32);

describe("block-edge path 組裝", () => {
  test("blockEdgeId 為 blocker__blocked 格式", () => {
    expect(blockEdgeId(A, B)).toBe(`${A}__${B}`);
    expect(blockEdgeId(B, A)).toBe(`${B}__${A}`);
  });

  test("edgeRefs 兩個方向的路徑", () => {
    const db = new FakeDb();
    const refs = edgeRefs(db, A, B);
    expect(refs.out.path).toBe(`blockEdges/${A}__${B}`);
    expect(refs.in.path).toBe(`blockEdges/${B}__${A}`);
  });

  test("moderationConfigRef 路徑", () => {
    const db = new FakeDb();
    expect(moderationConfigRef(db).path).toBe("moderationConfig/runtime");
  });
});

describe("isBlockEnforcementOn", () => {
  test("undefined／null／缺欄位／錯型別 → 一律視為開", () => {
    expect(isBlockEnforcementOn(undefined)).toBe(true);
    expect(isBlockEnforcementOn(null)).toBe(true);
    expect(isBlockEnforcementOn({})).toBe(true);
    expect(isBlockEnforcementOn({ blockEnforcement: true })).toBe(true);
    expect(isBlockEnforcementOn({ blockEnforcement: "false" })).toBe(true);
    expect(isBlockEnforcementOn({ blockEnforcement: 0 })).toBe(true);
    expect(isBlockEnforcementOn({ blockEnforcement: null })).toBe(true);
    expect(isBlockEnforcementOn({ blockEnforcement: "off" })).toBe(true);
    expect(isBlockEnforcementOn([])).toBe(true);
  });

  test("只有 { blockEnforcement: false } → 關閉", () => {
    expect(isBlockEnforcementOn({ blockEnforcement: false })).toBe(false);
  });
});

describe("evaluateBlock 矩陣", () => {
  const cases = [
    // edgeOut, edgeIn, 開關開啟時的預期
    [false, false, "none"],
    [true, false, "blocked_by_me"],
    [false, true, "blocked_by_peer"],
    [true, true, "blocked_by_me"], // 雙向都有時 blocked_by_me 優先
  ];

  test.each(cases)("關閉時 edgeOut=%s edgeIn=%s → none", (eo, ei) => {
    expect(evaluateBlock({ config: { blockEnforcement: false }, edgeOut: eo, edgeIn: ei })).toBe("none");
  });

  test.each(cases)("開啟時 edgeOut=%s edgeIn=%s → %s", (eo, ei, expected) => {
    expect(evaluateBlock({ config: { blockEnforcement: true }, edgeOut: eo, edgeIn: ei })).toBe(expected);
    expect(evaluateBlock({ config: null, edgeOut: eo, edgeIn: ei })).toBe(expected);
    expect(evaluateBlock({ config: {}, edgeOut: eo, edgeIn: ei })).toBe(expected);
  });
});
