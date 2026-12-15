"use strict";

// 全表每一列剛好被一種處理函式認領，不留例外（顧問 §3.1818 第 1 題 (a)、§3.1819）
const { loadLocationTable } = require("../../functions/account-deletion-locations");
const {
  EXEC_STEPS,
  buildExecutionLocations,
  FINALIZE_ONLY_LOCATIONS,
  NON_LOCATION_STEPS,
} = require("../../functions/account-deletion-phases");
const { ACTION_PHASE } = require("../../functions/account-deletion-plan");
const { buildStatsCleanupBatch } = require("../../functions/account-deletion-execute");
const { createStepDispatcher } = require("../../functions/account-deletion-dispatch");
const { canHandleDelete } = require("../../functions/account-deletion-delete-handlers");
const { canHandleRef } = require("../../functions/account-deletion-ref-handlers");
const { canHandleScan } = require("../../functions/account-deletion-scan-handlers");
const { canHandleDuty } = require("../../functions/account-deletion-duty-handlers");
const { canHandleDeidentifyEvent } = require("../../functions/account-deletion-deidentify-handlers");
const { canHandleCourse } = require("../../functions/account-deletion-course-handlers");
const { canHandleRecompute } = require("../../functions/account-deletion-recompute-handlers");
const { canHandleStorage, canHandleAuth } = require("../../functions/account-deletion-finalize-handlers");
const { canHandleResidual } = require("../../functions/account-deletion-residual-handlers");

const CLAIMERS = Object.freeze({
  delete: canHandleDelete,
  ref: canHandleRef,
  scan: canHandleScan,
  duty: canHandleDuty,
  deidentify: canHandleDeidentifyEvent,
  course: canHandleCourse,
  recompute: canHandleRecompute,
  storage: canHandleStorage,
});

function claimersOf(entry) {
  return Object.keys(CLAIMERS).filter((name) => CLAIMERS[name](entry) === true);
}

describe("全表每列剛好被一種處理函式認領", () => {
  const table = loadLocationTable();
  const byStep = buildExecutionLocations(table);
  const stepOf = new Map();
  for (const [step, ids] of Object.entries(byStep)) for (const id of ids) stepOf.set(id, step);

  test("執行器會排到的每一列：剛好一種 canHandle 認領；收尾列由 Auth 收尾刪；其餘列不寫入、沒人認領", () => {
    const problems = [];
    let executed = 0;
    let finalizeRows = 0;
    for (const entry of table.entries) {
      const owners = claimersOf(entry);
      const step = stepOf.get(entry.id);
      if (step) {
        executed += 1;
        if (owners.length !== 1) problems.push(`${entry.id}: ${owners.join(",") || "none"}`);
        continue;
      }
      if (FINALIZE_ONLY_LOCATIONS.includes(entry.id)) {
        // 不進位置步驟（buildExecutionLocations 排除），唯一處理者是 Auth 步驟收尾的 buildStatsCleanupBatch（同一批刪兩份）
        finalizeRows += 1;
        continue;
      }
      // 不進任何執行步驟的列：處理方式沒有對應步驟（none／auto_expire／manual_out_of_scope）、
      // 步驟不在執行器內（blocking_duty／pending_decision 由執行前的擋件檢查處理，不寫入），或賽事庫委派
      const phase = ACTION_PHASE[entry.action];
      const outsideExecutor = !phase || !EXEC_STEPS.includes(phase);
      const cpDelegated = entry.db === "cp" && entry.query && entry.query.kind === "cp_delegated";
      if (!(outsideExecutor || cpDelegated)) problems.push(`${entry.id}: not executed`);
      if (owners.length !== 0) problems.push(`${entry.id}: claimed without step (${owners.join(",")})`);
    }
    expect(problems).toEqual([]);
    expect(executed).toBeGreaterThan(0);
    expect(finalizeRows).toBe(FINALIZE_ONLY_LOCATIONS.length);
    expect(buildStatsCleanupBatch("U_claim_test").map((op) => op.op)).toEqual(["delete", "delete"]);
    expect(buildStatsCleanupBatch("U_claim_test")).toHaveLength(finalizeRows);
    // 兩個虛擬位置各自單獨掛（entry 為 null），不被任何位置處理函式認領
    for (const step of NON_LOCATION_STEPS) expect(byStep[step]).toEqual(["_" + step]);
    expect(claimersOf(null)).toEqual([]);
    expect(canHandleAuth(null)).toBe(true);
    expect(canHandleResidual(null)).toBe(true);
  });

  test("課程三列由課程處理函式認領，並經 deidentify 步驟的 dispatcher 分到它", async () => {
    const calls = [];
    const route = (name) => ({
      canHandle: CLAIMERS[name],
      handle: async (ctx) => {
        calls.push([name, ctx.locationId]);
        return { done: true, reads: 0, writes: 0 };
      },
    });
    const dispatch = createStepDispatcher(Object.keys(CLAIMERS).map(route));
    for (const id of byStep.deidentify) {
      const entry = table.entries.find((e) => e.id === id);
      await dispatch({ entry, locationId: id });
      expect(calls[calls.length - 1]).toEqual([claimersOf(entry)[0], id]);
    }
    const courseIds = calls.filter((c) => c[0] === "course").map((c) => c[1]).sort();
    expect(courseIds).toEqual(["main.edu-attendance.self", "main.teams.enrollments.self", "main.teams.students"]);
  });
});
