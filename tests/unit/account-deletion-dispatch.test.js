"use strict";

// W7 接線準備：delete_in_shared 依位置分派到刪除類、參照類或全掃類處理函式（index.js 尚未接）。

const { createStepDispatcher } = require("../../functions/account-deletion-dispatch");
const { canHandleDelete } = require("../../functions/account-deletion-delete-handlers");
const { canHandleRef } = require("../../functions/account-deletion-ref-handlers");
const {
  canHandleScan,
  FULL_SCAN_LOCATIONS,
  NOT_FULL_SCAN_LOCATIONS,
} = require("../../functions/account-deletion-scan-handlers");
const { ACTION_PHASE } = require("../../functions/account-deletion-plan");
const { loadLocationTable } = require("../../functions/account-deletion-locations");

function routesFor(calls) {
  return [
    { canHandle: canHandleDelete, handle: async (ctx) => { calls.push(["delete", ctx.locationId]); return { done: true, reads: 0, writes: 0 }; } },
    { canHandle: canHandleRef, handle: async (ctx) => { calls.push(["ref", ctx.locationId]); return { done: true, reads: 0, writes: 0 }; } },
    { canHandle: canHandleScan, handle: async (ctx) => { calls.push(["scan", ctx.locationId]); return { done: true, reads: 0, writes: 0 }; } },
  ];
}

describe("account-deletion-dispatch", () => {
  test("1. delete_in_shared 每個位置最多被一種處理函式認領，並送到正確的那一種", async () => {
    const table = loadLocationTable();
    const entries = table.entries.filter((e) => ACTION_PHASE[e.action] === "delete_in_shared" && e.db === "main");
    expect(entries.length).toBeGreaterThan(0);
    const calls = [];
    const dispatch = createStepDispatcher(routesFor(calls));
    const unclaimed = [];
    for (const entry of entries) {
      const owners = [canHandleDelete(entry), canHandleRef(entry), canHandleScan(entry)].filter(Boolean).length;
      expect(owners).toBeLessThanOrEqual(1);
      if (owners === 0) {
        unclaimed.push(entry.id);
        await expect(dispatch({ entry, locationId: entry.id })).rejects.toMatchObject({ code: "no_location_handler" });
        continue;
      }
      await dispatch({ entry, locationId: entry.id });
      const kind = calls[calls.length - 1][0];
      const expected = canHandleDelete(entry) ? "delete" : canHandleRef(entry) ? "ref" : "scan";
      expect(calls[calls.length - 1]).toEqual([expected, entry.id]);
      expect(kind).toBe(expected);
    }
    // delete_in_shared 已無缺處理函式的位置
    expect(unclaimed.sort()).toEqual([]);
  });

  test("2. 三類代表位置各自分到對的處理函式", async () => {
    const table = loadLocationTable();
    const byId = new Map(table.entries.map((e) => [e.id, e]));
    const calls = [];
    const dispatch = createStepDispatcher(routesFor(calls));
    await dispatch({ entry: byId.get("main.teams.feed-posts") || byId.get("main.pm-groups.member"), locationId: "a" });
    await dispatch({ entry: byId.get("main.shot-game-rankings"), locationId: "b" });
    await dispatch({ entry: byId.get("main.pm-groups.member-docs"), locationId: "c" });
    expect(calls.map((c) => c[0])).toEqual(["ref", "scan", "delete"]);
  });

  test("3. 被兩種認領丟 ambiguous_location_handler；沒有 entry 丟 no_location_handler；錯誤不含路徑", async () => {
    const dispatch = createStepDispatcher([
      { canHandle: () => true, handle: async () => ({ done: true, reads: 0, writes: 0 }) },
      { canHandle: () => true, handle: async () => ({ done: true, reads: 0, writes: 0 }) },
    ]);
    const err = await dispatch({ entry: { id: "main.x" }, locationId: "main.x" }).catch((e) => e);
    expect(err.code).toBe("ambiguous_location_handler");
    expect(err.message).not.toContain("main.x");
    const single = createStepDispatcher([{ canHandle: (e) => Boolean(e), handle: async () => ({}) }]);
    await expect(single({ entry: null })).rejects.toMatchObject({ code: "no_location_handler" });
  });

  test("4. 建構參數不合法丟 TypeError", () => {
    expect(() => createStepDispatcher([])).toThrow(TypeError);
    expect(() => createStepDispatcher([{ canHandle: () => true }])).toThrow(TypeError);
    expect(() => createStepDispatcher(null)).toThrow(TypeError);
  });

  test("5. 所有 scan 位置都有處理函式，且 FULL_SCAN_LOCATIONS 無 pending", () => {
    const table = loadLocationTable();
    const scanEntries = table.entries.filter(
      (e) => e.db === "main" && e.query && e.query.kind === "scan"
    );
    const notSet = new Set(NOT_FULL_SCAN_LOCATIONS);

    for (const entry of scanEntries) {
      const ok = canHandleScan(entry) || notSet.has(entry.id);
      expect(ok).toBe(true);
    }

    for (const def of Object.values(FULL_SCAN_LOCATIONS)) {
      expect(def.op).not.toBe("pending");
    }
  });
});
