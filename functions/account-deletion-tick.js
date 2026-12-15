"use strict";

/**
 * 刪除帳號排程推進（W3）。每 15 分鐘掃描冷靜期、待處理職務、待確認三種狀態；
 * W4 起加上執行中（交給 account-deletion-execute 推進步驟 ①②）。
 */

const {
  ACCOUNT_DELETION_REQUESTS,
  CASE_ID_RE,
  readAccountDeletionEnabled,
} = require("./account-deletion-config");

const ACCOUNT_DELETION_TICK_OPTIONS = Object.freeze({
  region: "asia-east1",
  schedule: "every 15 minutes",
  timeZone: "Asia/Taipei",
  memory: "256MiB",
  timeoutSeconds: 300,
  minInstances: 0,
  maxInstances: 1,
  retryCount: 0,
});

// executing（W4）：交給執行器推進步驟 ①②；從 executing 進入的 manual_review 不在此列（只能站長續跑）
const TICK_STATES = Object.freeze(["cooling_off", "pending_duties", "awaiting_confirmation", "executing"]);
// manual_review 只為提醒而查，不走 transition、不交執行器（只能站長續跑的規則不變）
const TICK_QUERY_STATES = Object.freeze([...TICK_STATES, "manual_review"]);
const TICK_BATCH_LIMIT = 200;

let lazyModules = null;

function loadModules() {
  if (lazyModules !== null) return lazyModules;
  const state = require("./account-deletion-state");
  const locations = require("./account-deletion-locations");
  const snapshot = require("./account-deletion-snapshot");
  const reminders = require("./account-deletion-reminders");
  lazyModules = {
    RECORD_KEYS: state.RECORD_KEYS,
    validateRecord: state.validateRecord,
    transition: state.transition,
    getDeadlines: state.getDeadlines,
    loadLocationTable: locations.loadLocationTable,
    collectDeletionSnapshot: snapshot.collectDeletionSnapshot,
    buildSelfNotice: reminders.buildSelfNotice,
    isDutyFinalNoticeDue: reminders.isDutyFinalNoticeDue,
  };
  return lazyModules;
}

function createAccountDeletionTickHandler(deps = {}) {
  for (const key of ["db", "FieldPath", "logger", "now"]) {
    if (!deps[key]) throw new TypeError(`createAccountDeletionTickHandler: missing ${key}`);
  }
  const db = deps.db;
  const FieldPath = deps.FieldPath;
  const logger = deps.logger;
  const now = deps.now;
  const FieldValue = deps.FieldValue || null;
  const loadTable = typeof deps.loadTable === "function"
    ? deps.loadTable
    : () => loadModules().loadLocationTable();
  const collectSnapshot = typeof deps.collectSnapshot === "function"
    ? deps.collectSnapshot
    : (args) => loadModules().collectDeletionSnapshot(args);
  if (typeof deps.executeOne !== "function" && !(deps.authAdmin && deps.FieldValue)) {
    throw new TypeError("createAccountDeletionTickHandler: missing executeOne or authAdmin/FieldValue");
  }
  let executeOne = typeof deps.executeOne === "function" ? deps.executeOne : null;
  const getExecuteOne = () => {
    if (executeOne === null) {
      executeOne = require("./account-deletion-execute").createAccountDeletionExecutor({
        db, authAdmin: deps.authAdmin, FieldValue: deps.FieldValue, logger, now,
      });
    }
    return executeOne;
  };

  return async function handle() {
    const enabled = await readAccountDeletionEnabled(db);
    if (enabled !== true) {
      logger.info("[accountDeletionTick] disabled");
      return { skipped: "disabled" };
    }

    const mods = loadModules();
    const querySnap = await db.collection(ACCOUNT_DELETION_REQUESTS)
      .where("state", "in", TICK_QUERY_STATES)
      .limit(TICK_BATCH_LIMIT)
      .get();
    const docs = querySnap && Array.isArray(querySnap.docs) ? querySnap.docs : [];
    const table = loadTable();
    const allEntries = table && Array.isArray(table.entries) ? table.entries : [];
    const dutyEntries = allEntries.filter((entry) => entry.action === "blocking_duty");
    const dutyTable = { ...table, entries: dutyEntries };

    const scanned = docs.length;
    let advanced = 0;
    let unchanged = 0;
    let rejected = 0;
    let raced = 0;
    let invalid = 0;
    let failed = 0;
    let manual = 0;
    const outcomes = {};
    const execution = {};
    const reminders = {};

    for (const doc of docs) {
      const data = typeof doc.data === "function" ? (doc.data() || {}) : {};
      const record = {};
      for (const key of mods.RECORD_KEYS) record[key] = data[key];
      if (mods.validateRecord(record) !== null) {
        invalid += 1;
        continue;
      }

      if (record.state === "manual_review") {
        manual += 1;
        continue;
      }

      if (record.state === "executing") {
        let execOutcome;
        try {
          execOutcome = await getExecuteOne()(doc.ref);
        } catch (error) {
          execOutcome = "failed";
          logger.error("[accountDeletionTick] execute failed", {
            caseId: data.caseId !== undefined ? data.caseId : null,
            code: error && error.code !== undefined ? error.code : null,
          });
        }
        execution[execOutcome] = (execution[execOutcome] || 0) + 1;
        continue;
      }

      const nowMs = Number(now());
      let pendingDutyCount = 0;
      const deadlines = mods.getDeadlines(record);
      const needDutyCount = record.state === "pending_duties"
        || (record.state === "cooling_off" && deadlines !== null && nowMs >= deadlines.coolingEndsAt);

      if (needDutyCount) {
        try {
          const snapshot = await collectSnapshot({
            db,
            storage: null,
            FieldPath,
            uid: doc.id,
            table: dutyTable,
            projectId: "",
          });
          const counts = snapshot && snapshot.counts ? snapshot.counts : {};
          let total = 0;
          for (const entry of dutyEntries) {
            const value = Number(counts[entry.id]);
            if (Number.isFinite(value)) total += value;
          }
          pendingDutyCount = total;
        } catch (error) {
          failed += 1;
          logger.error("[accountDeletionTick] duty count failed", {
            caseId: data.caseId !== undefined ? data.caseId : null,
            locationId: error && error.locationId ? error.locationId : null,
          });
          continue;
        }
      }

      const tr = mods.transition({
        record,
        event: { type: "tick", pendingDutyCount },
        nowMs,
      });
      if (tr.ok !== true) {
        rejected += 1;
        continue;
      }
      if (tr.outcome === "no_change") {
        unchanged += 1;
        continue;
      }

      const ref = doc.ref;
      let txResult;
      try {
        txResult = await db.runTransaction(async (tx) => {
          const freshSnap = await tx.get(ref);
          if (!freshSnap || freshSnap.exists !== true) return { raced: true };
          const freshData = freshSnap.data() || {};
          if (freshData.caseId !== data.caseId || freshData.state !== record.state) {
            return { raced: true };
          }
          const updates = {};
          for (const key of mods.RECORD_KEYS) updates[key] = tr.record[key];
          tx.update(ref, updates);
          const result = { raced: false };
          if (tr.outcome === "duty_grace_expired"
            && FieldValue !== null
            && typeof data.caseId === "string"
            && CASE_ID_RE.test(data.caseId)) {
            const notice = mods.buildSelfNotice({
              kind: "duty_manual",
              caseId: data.caseId,
              nowMs,
              FieldValue,
            });
            tx.set(
              db.collection("users").doc(doc.id).collection("inbox").doc(notice.inboxId),
              notice.doc
            );
            result.dutyManualNotice = true;
          }
          return result;
        });
      } catch (error) {
        // 單筆寫入失敗只計數，不中斷其他申請（下一輪排程會重試）
        failed += 1;
        logger.error("[accountDeletionTick] advance failed", {
          caseId: data.caseId !== undefined ? data.caseId : null,
          code: error && error.code !== undefined ? error.code : null,
        });
        continue;
      }

      if (txResult && txResult.raced === true) {
        raced += 1;
      } else {
        advanced += 1;
        outcomes[tr.outcome] = (outcomes[tr.outcome] || 0) + 1;
        if (txResult && txResult.dutyManualNotice === true) {
          reminders.duty_manual = (reminders.duty_manual || 0) + 1;
        }
      }
    }

    // 第二輪：duty_final 提醒（只在有注入 FieldValue 時執行）
    if (FieldValue !== null) {
      for (const doc of docs) {
        const data = typeof doc.data === "function" ? (doc.data() || {}) : {};
        const record = {};
        for (const key of mods.RECORD_KEYS) record[key] = data[key];
        if (mods.validateRecord(record) !== null) continue;

        const nowMs = Number(now());
        if (!mods.isDutyFinalNoticeDue(data, record, nowMs)) continue;

        try {
          const sentResult = await db.runTransaction(async (tx) => {
            const freshSnap = await tx.get(doc.ref);
            if (!freshSnap || freshSnap.exists !== true) return { sent: false };
            const freshData = freshSnap.data() || {};
            if (freshData.caseId !== data.caseId) return { sent: false };
            const freshRecord = {};
            for (const key of mods.RECORD_KEYS) freshRecord[key] = freshData[key];
            if (!mods.isDutyFinalNoticeDue(freshData, freshRecord, nowMs)) {
              return { sent: false };
            }
            const notice = mods.buildSelfNotice({
              kind: "duty_final",
              caseId: freshData.caseId,
              nowMs,
              FieldValue,
            });
            tx.set(
              db.collection("users").doc(doc.id).collection("inbox").doc(notice.inboxId),
              notice.doc
            );
            tx.update(doc.ref, {
              dutyFinalNoticeCaseId: freshData.caseId,
              dutyFinalNoticeAt: nowMs,
            });
            return { sent: true };
          });
          if (sentResult && sentResult.sent === true) {
            reminders.duty_final = (reminders.duty_final || 0) + 1;
          }
        } catch (error) {
          reminders.failed = (reminders.failed || 0) + 1;
          logger.error("[accountDeletionTick] reminder failed", {
            caseId: data.caseId !== undefined ? data.caseId : null,
            kind: "duty_final",
            code: error && error.code !== undefined ? error.code : null,
          });
        }
      }
    }

    const summary = { scanned, advanced, unchanged, rejected, raced, invalid, failed, manual, outcomes, execution, reminders };
    logger.info("[accountDeletionTick] run", summary);
    return summary;
  };
}

module.exports = {
  ACCOUNT_DELETION_TICK_OPTIONS,
  TICK_STATES,
  TICK_QUERY_STATES,
  TICK_BATCH_LIMIT,
  createAccountDeletionTickHandler,
};
