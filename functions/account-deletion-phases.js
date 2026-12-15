"use strict";

/**
 * 刪除帳號執行器「步驟 ③ 以後」的兩層游標框架。
 *
 * 本檔案只決定「現在該做哪一步、哪個位置」、呼叫注入的處理函式、把進度寫回申請文件、失敗轉需人工；
 * 不包含任何實際刪除／匿名邏輯。
 *
 * 契約：
 * - 處理函式回傳 `{ done: true }` 只能在「重新查詢後確定查不到本人資料」時使用，不能靠計數判斷。
 * - 同一位置重跑必須冪等。
 */

const { ACTION_PHASE } = require("./account-deletion-plan");

// 執行步驟順序定義在 account-deletion-execute（該檔頂層不得 require，冷啟動測試釘住）
const { EXEC_STEPS } = require("./account-deletion-execute");

// 這兩步沒有位置，用虛擬位置 id "_" + 步驟名
const NON_LOCATION_STEPS = Object.freeze(["residual_scan", "auth"]);

// 統計文件與帶封鎖標記的佇列文件不在 delete_uid_keyed 步驟刪：要排在殘留掃描之後由收尾同一批刪（卡 C buildStatsCleanupBatch），
// 否則佇列標記提早消失，延遲送達的觸發器會把統計重算寫回（W7-4）。
const FINALIZE_ONLY_LOCATIONS = Object.freeze([
  "main.user-attendance-stats",
  "main.user-attendance-stats-queue",
]);

// 位置先後約束（W7-5c，PM 指示）：對方私訊本體先標 peerDeleted、改匿名，之後才刪被刪者自己那一側的私訊副本與子集合。
// 私訊 Callable 只在標了 peerDeleted 之後才不寫被刪者路徑；若先刪後標，中間對方按已讀、撤回或表情會把資料寫回被刪者那側。
// 只要表上出現 after 任一列，before 就必須存在、且所在步驟嚴格早於 after 所在步驟，否則建表即丟錯（不靠同步驟內的字母排序）。
const LOCATION_ORDER_CONSTRAINTS = Object.freeze([
  Object.freeze({
    before: "main.pm-threads.others-peer",
    after: Object.freeze(["main.users.pm-threads", "main.users.pm-thread-messages", "main.users.pm-meta"]),
  }),
]);

const PHASE_LIMITS = Object.freeze({
  maxReadsPerLocationRound: 300, // §3.1788 第 4 點
  maxWritesPerLocationRound: 400, // 設計書 2.1「每批 ≤ 400 寫入」
  maxWritesPerRound: 400,
  roundBudgetMs: 120 * 1000, // 每輪最多 2 分鐘；必須小於執行租約 5 分鐘與排程 timeout 300 秒並留餘裕（測試釘住）
  minSafetyMarginMs: 60 * 1000,
});

function isNonNegativeSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function normalizeErrorCode(error) {
  if (!error) return null;
  const code = error.code;
  if (typeof code === "string" || typeof code === "number") return code;
  return null;
}

/**
 * 由位置表建立每個執行步驟的位置 id 清單。
 * 位置步驟取 table.entries 中 ACTION_PHASE[entry.action] === step 的列，
 * 但排除賽事庫委派項目（由賽事庫移除工作涵蓋）。
 */
function buildExecutionLocations(table) {
  const buckets = {};
  for (const step of EXEC_STEPS) buckets[step] = [];

  const entries = table && Array.isArray(table.entries) ? table.entries : [];
  for (const entry of entries) {
    if (!entry || typeof entry.id !== "string") continue;
    const query = entry.query;
    if (entry.db === "cp" && query && query.kind === "cp_delegated") continue;
    if (FINALIZE_ONLY_LOCATIONS.includes(entry.id)) continue;

    const phase = ACTION_PHASE[entry.action];
    if (!phase || !Object.prototype.hasOwnProperty.call(buckets, phase)) continue;
    buckets[phase].push(entry.id);
  }

  for (const step of NON_LOCATION_STEPS) {
    buckets[step] = ["_" + step];
  }

  const result = {};
  const stepIndexOf = new Map();
  EXEC_STEPS.forEach((step, index) => {
    const ids = buckets[step].slice().sort();
    result[step] = Object.freeze(ids);
    for (const id of ids) stepIndexOf.set(id, index);
  });
  for (const rule of LOCATION_ORDER_CONSTRAINTS) {
    for (const afterId of rule.after) {
      if (!stepIndexOf.has(afterId)) continue;
      if (!stepIndexOf.has(rule.before) || stepIndexOf.get(rule.before) >= stepIndexOf.get(afterId)) {
        throw new TypeError("buildExecutionLocations: location order constraint violated");
      }
    }
  }
  return Object.freeze(result);
}

/**
 * 依 EXEC_STEPS 順序找第一個尚未完成的位置。
 * 不靠索引或「上次位置的下一個」，位置表改了也不跳位置。
 */
function pickNext(locationsByStep, doneSet) {
  let done = doneSet;
  if (!done || typeof done.has !== "function") {
    done = new Set(Array.isArray(doneSet) ? doneSet : []);
  }

  for (const step of EXEC_STEPS) {
    const ids = (locationsByStep && Array.isArray(locationsByStep[step]))
      ? locationsByStep[step]
      : [];
    for (const locationId of ids) {
      if (!done.has(locationId)) return { step, locationId };
    }
  }
  return null;
}

function createPhaseRunner(deps = {}) {
  for (const key of ["db", "FieldValue", "logger", "now", "table"]) {
    if (deps[key] === undefined || deps[key] === null) {
      throw new TypeError(`createPhaseRunner: missing ${key}`);
    }
  }
  if (
    deps.handlers === null ||
    typeof deps.handlers !== "object" ||
    Array.isArray(deps.handlers)
  ) {
    throw new TypeError("createPhaseRunner: handlers must be an object");
  }

  const db = deps.db;
  const FieldValue = deps.FieldValue;
  const logger = deps.logger;
  const now = deps.now;
  const table = deps.table;
  const handlers = deps.handlers;

  const locationsByStep = buildExecutionLocations(table);

  const entryById = new Map();
  const tableEntries = table && Array.isArray(table.entries) ? table.entries : [];
  for (const entry of tableEntries) {
    if (entry && typeof entry.id === "string" && !entryById.has(entry.id)) {
      entryById.set(entry.id, entry);
    }
  }

  return async function runRound({ ref, uid, caseId, myLease, startedAtMs }) {
    const deadline = startedAtMs + PHASE_LIMITS.roundBudgetMs;

    const snap = await ref.get();
    const data = (snap && snap.exists === true) ? (snap.data() || {}) : {};

    let doneSet;
    if (Array.isArray(data.execDone) && data.execDone.every((id) => typeof id === "string")) {
      doneSet = new Set(data.execDone);
    } else {
      doneSet = new Set();
    }

    let currentStep = data.execStep;
    let currentLocation = data.execLocation;
    let currentScanCursor = data.execScanCursor;

    let totalWrites = 0;

    // W7-5e：失敗時一併回報位置代碼（位置 id 不含個資），由執行器寫進 manualLocation（§3.1792「manualStep 記位置代碼」）
    function fail(step, code, locationId) {
      logger.warn("[accountDeletionPhases] round failed", { caseId, step, code, locationId: locationId || null });
      return { outcome: "failed", failedStep: step, failedLocation: locationId || null, code };
    }

    while (true) {
      const next = pickNext(locationsByStep, doneSet);
      if (next === null) return { outcome: "phases_done" };

      if (now() >= deadline || totalWrites >= PHASE_LIMITS.maxWritesPerRound) {
        return { outcome: "round_budget" };
      }

      const handler = handlers[next.step];
      if (typeof handler !== "function") {
        return fail(next.step, "no_handler", next.locationId);
      }

      const entry = entryById.get(next.locationId) || null;
      const scanCursor =
        currentStep === next.step && currentLocation === next.locationId
          ? currentScanCursor
          : null;

      let handlerResult;
      try {
        handlerResult = await handler({
          uid,
          caseId,
          // W7-5：匿名值由申請文件的種子導出（設計書 3.2「由種子＋活動 id 決定，重跑得到同一個值」）；只傳給處理函式，不寫進任何文件或 log
          seed: typeof data.seed === "string" ? data.seed : null,
          step: next.step,
          locationId: next.locationId,
          entry,
          scanCursor,
          limits: {
            maxReads: PHASE_LIMITS.maxReadsPerLocationRound,
            maxWrites: PHASE_LIMITS.maxWritesPerLocationRound,
          },
          deadlineMs: deadline,
        });
      } catch (error) {
        // W7-8：殘留掃描等虛擬位置轉需人工時，錯誤可帶實際位置代碼 manualLocation；只收位置表裡有的 id，其他一律用目前位置
        const errorLocation =
          error && typeof error.manualLocation === "string" && entryById.has(error.manualLocation)
            ? error.manualLocation
            : null;
        return fail(next.step, normalizeErrorCode(error), errorLocation || next.locationId);
      }

      if (
        handlerResult === null ||
        typeof handlerResult !== "object" ||
        Array.isArray(handlerResult) ||
        typeof handlerResult.done !== "boolean" ||
        !isNonNegativeSafeInteger(handlerResult.writes) ||
        !isNonNegativeSafeInteger(handlerResult.reads)
      ) {
        return fail(next.step, "bad_handler_result", next.locationId);
      }

      // 讀數上限後半（PM 待裁第 7 項先照 (a)）：處理函式回報的讀數（含確認讀與交易重讀）超過每位置每輪上限即拒收，轉需人工
      if (handlerResult.reads > PHASE_LIMITS.maxReadsPerLocationRound) {
        return fail(next.step, "reads_over_limit", next.locationId);
      }

      let txResult;
      try {
        txResult = await db.runTransaction(async (tx) => {
          const freshSnap = await tx.get(ref);
          if (!freshSnap || freshSnap.exists !== true) {
            return { outcome: "raced" };
          }
          const fresh = freshSnap.data() || {};
          if (
            fresh.state !== "executing" ||
            fresh.execCursor !== "step3_ready" ||
            fresh.leaseUntil !== myLease
          ) {
            return { outcome: "raced" };
          }

          const updates = {};
          if (handlerResult.done) {
            updates.execDone = FieldValue.arrayUnion(next.locationId);
            updates.execStep = FieldValue.delete();
            updates.execLocation = FieldValue.delete();
            updates.execScanCursor = FieldValue.delete();
          } else {
            updates.execStep = next.step;
            updates.execLocation = next.locationId;
            if (handlerResult.scanCursor !== undefined) {
              updates.execScanCursor = handlerResult.scanCursor;
            } else {
              updates.execScanCursor = FieldValue.delete();
            }
          }

          tx.update(ref, updates);
          return { outcome: handlerResult.done ? "done_written" : "partial_written" };
        });
      } catch (error) {
        return fail(next.step, normalizeErrorCode(error), next.locationId);
      }

      if (!txResult || txResult.outcome === "raced") {
        return { outcome: "raced" };
      }

      if (txResult.outcome === "partial_written") {
        return { outcome: "location_partial" };
      }

      doneSet.add(next.locationId);
      totalWrites += handlerResult.writes;
      currentStep = undefined;
      currentLocation = undefined;
      currentScanCursor = undefined;
    }
  };
}

module.exports = {
  EXEC_STEPS,
  NON_LOCATION_STEPS,
  FINALIZE_ONLY_LOCATIONS,
  LOCATION_ORDER_CONSTRAINTS,
  PHASE_LIMITS,
  buildExecutionLocations,
  pickNext,
  createPhaseRunner,
};
