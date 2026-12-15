"use strict";

/**
 * 刪除帳號排程推進（W3）。每 15 分鐘掃描冷靜期、待處理職務、待確認三種狀態；
 * W4 起加上執行中（交給 account-deletion-execute 推進步驟 ①②）。
 */

const {
  ACCOUNT_DELETION_REQUESTS,
  ACCOUNT_DELETION_CONFIG_COLLECTION,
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
// A2 甲案（顧問 §3.1903）：各狀態分開以單欄位等值查詢（自動索引），每個狀態各自 200 筆、互不排擠；
// manual_review 只給第二輪提醒用，不佔推進名額。順序：執行中先推進
const TICK_SCAN_ORDER = Object.freeze(["executing", "cooling_off", "pending_duties", "awaiting_confirmation", "manual_review"]);
const TICK_LIMIT_STATE_LABELS = Object.freeze({
  executing: "執行中",
  cooling_off: "冷靜期",
  pending_duties: "待處理職務",
  awaiting_confirmation: "待站長確認",
  manual_review: "需人工",
});
// 撞上限紀錄：accountDeletionConfig/tickHealth（只有 Functions 寫，Rules 不開放前端）
const TICK_HEALTH_DOC = "tickHealth";
// A6（顧問 §3.1856）：每輪重試補還原的上限（restorePending 單欄位等值查詢，不需新索引）
const RESTORE_RETRY_LIMIT = 50;
const CP_DATABASE_ID = "asia-main";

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
    isOwnerDutyManualNoticeDue: reminders.isOwnerDutyManualNoticeDue,
    buildOwnerDutyManualNotice: reminders.buildOwnerDutyManualNotice,
    isOwnerAlertDue: reminders.isOwnerAlertDue,
    planOwnerAlertKinds: reminders.planOwnerAlertKinds,
    ownerReminderKey: reminders.ownerReminderKey,
    buildOwnerReminder: reminders.buildOwnerReminder,
    readOwnerUids: reminders.readOwnerUids,
    ALERT_LOG_MESSAGES: reminders.ALERT_LOG_MESSAGES,
    buildTickLimitLine: reminders.buildTickLimitLine,
    buildOwnerTickLimitNotice: reminders.buildOwnerTickLimitNotice,
    taipeiDayKey: require("./notification-fields").taipeiDayKey,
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
  // 賽事庫 asia-main（選填）；站長提醒信只在同時注入 FieldValue 與 cpDb（或 getFirestore）時寄。
  // 接線第 ① 批（§3.1805）：index.js 注入 getFirestore，第一次要讀白名單時才建立 asia-main 連線（比照 admin.js getCpDb），閒置輪不建立
  let cpDb = deps.cpDb || null;
  const getFirestoreFn = typeof deps.getFirestore === "function" ? deps.getFirestore : null;
  const hasCpDb = cpDb !== null || getFirestoreFn !== null;
  const getCpDb = () => {
    if (cpDb === null && getFirestoreFn !== null) {
      try {
        cpDb = getFirestoreFn(CP_DATABASE_ID);
      } catch (error) {
        // §3.1805：asia-main 連不上時留一筆 log（只帶錯誤碼），站長信不靜默不寄
        const code = error && (typeof error.code === "string" || typeof error.code === "number") ? error.code : null;
        logger.warn("[accountDeletionTick] cp db unavailable", { code });
        return null; // readOwnerUids(null) 回 null，照「白名單不可用」處理
      }
    }
    return cpDb;
  };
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
      // 步驟 ③ 以後的處理函式與收尾函式只在接線端注入時才轉交；沒注入時執行器停在 step3_ready（already_ready），不會跑到缺處理函式的步驟
      const executorDeps = { db, authAdmin: deps.authAdmin, FieldValue: deps.FieldValue, logger, now };
      if (deps.phaseHandlers !== undefined) executorDeps.phaseHandlers = deps.phaseHandlers;
      if (typeof deps.completionFinalizer === "function") executorDeps.completionFinalizer = deps.completionFinalizer;
      if (typeof deps.loadTable === "function") executorDeps.loadTable = deps.loadTable;
      executeOne = require("./account-deletion-execute").createAccountDeletionExecutor(executorDeps);
    }
    return executeOne;
  };

  // A6：撤回後補還原失敗的申請（restorePending）每輪重試；執行器由接線端注入、沒有重試方法時不查。
  // 顧問 §3.1903：總開關關閉時也要跑（關閉只停推進，不停把帳號還給使用者）
  async function runRestoreRetries(requests) {
    const restore = {};
    const executor = getExecuteOne();
    if (typeof executor.retryRestorePending !== "function") return restore;
    let pendingDocs = [];
    try {
      const pendingSnap = await requests
        .where("restorePending", "==", true)
        .limit(RESTORE_RETRY_LIMIT)
        .get();
      pendingDocs = pendingSnap && Array.isArray(pendingSnap.docs) ? pendingSnap.docs : [];
    } catch (error) {
      restore.query_failed = 1;
      logger.error("[accountDeletionTick] restore pending query failed", {
        code: error && error.code !== undefined ? error.code : null,
      });
    }
    for (const doc of pendingDocs) {
      let result;
      try {
        result = await executor.retryRestorePending(doc.ref);
      } catch (error) {
        result = "failed";
        logger.error("[accountDeletionTick] restore retry failed", {
          code: error && error.code !== undefined ? error.code : null,
        });
      }
      restore[result] = (restore[result] || 0) + 1;
    }
    return restore;
  }

  return async function handle() {
    const requests = db.collection(ACCOUNT_DELETION_REQUESTS);
    const enabled = await readAccountDeletionEnabled(db);
    if (enabled !== true) {
      const restore = await runRestoreRetries(requests);
      logger.info("[accountDeletionTick] disabled", { restore });
      return { skipped: "disabled", restore };
    }

    const mods = loadModules();
    // §3.1805／A2 甲案（§3.1903）：各狀態分開查，每個狀態各自上限，不需新索引
    const counts = {};
    const limitHitStates = [];
    const docsByState = {};
    for (const state of TICK_SCAN_ORDER) {
      const snap = await requests
        .where("state", "==", state)
        .limit(TICK_BATCH_LIMIT)
        .get();
      docsByState[state] = snap && Array.isArray(snap.docs) ? snap.docs : [];
      counts[state] = docsByState[state].length;
      if (counts[state] >= TICK_BATCH_LIMIT) limitHitStates.push(state);
    }
    let limitLine = null;
    let limitNoticeKey = null;
    const healthRef = db.collection(ACCOUNT_DELETION_CONFIG_COLLECTION).doc(TICK_HEALTH_DOC);
    if (limitHitStates.length > 0) {
      logger.warn("[accountDeletionTick] query limit reached", { counts, limitHit: limitHitStates });
      const limitHitDay = mods.taipeiDayKey(Number(now()));
      limitNoticeKey = `tickLimit_${limitHitDay}`;
      limitLine = mods.buildTickLimitLine(limitHitStates.map((state) => TICK_LIMIT_STATE_LABELS[state]));
      try {
        await healthRef.set({ limitHitDay, limitHitStates, counts }, { merge: true });
      } catch (error) {
        logger.error("[accountDeletionTick] tick health write failed", {
          code: error && error.code !== undefined ? error.code : null,
        });
      }
    }
    // 第一輪只推進；manual_review 只進第二輪提醒
    const docs = TICK_SCAN_ORDER.filter((state) => state !== "manual_review")
      .reduce((acc, state) => acc.concat(docsByState[state]), []);
    const reminderDocs = docs.concat(docsByState.manual_review);
    const table = loadTable();
    const allEntries = table && Array.isArray(table.entries) ? table.entries : [];
    const dutyEntries = allEntries.filter((entry) => entry.action === "blocking_duty");
    const dutyTable = { ...table, entries: dutyEntries };

    const scanned = reminderDocs.length;
    let advanced = 0;
    let unchanged = 0;
    let rejected = 0;
    let raced = 0;
    let invalid = 0;
    let failed = 0;
    let manual = 0;
    for (const doc of docsByState.manual_review) {
      const data = typeof doc.data === "function" ? (doc.data() || {}) : {};
      const record = {};
      for (const key of mods.RECORD_KEYS) record[key] = data[key];
      if (mods.validateRecord(record) !== null) invalid += 1;
      else manual += 1;
    }
    const outcomes = {};
    const execution = {};
    const reminders = {};
    const justDutyManual = new Set();

    for (const doc of docs) {
      const data = typeof doc.data === "function" ? (doc.data() || {}) : {};
      const record = {};
      for (const key of mods.RECORD_KEYS) record[key] = data[key];
      if (mods.validateRecord(record) !== null) {
        invalid += 1;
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
        if (tr.outcome === "duty_grace_expired") {
          justDutyManual.add(doc.id);
        }
        if (txResult && txResult.dutyManualNotice === true) {
          reminders.duty_manual = (reminders.duty_manual || 0) + 1;
        }
      }
    }

    // 第二輪：duty_final 提醒與站長提醒（只在有注入 FieldValue 時執行）
    if (FieldValue !== null) {
      // 站長白名單整輪只讀一次，第一次需要時 lazy 讀取
      let ownerAllowlistResolved = false;
      let ownerAllowlist = null;
      let ownerUnavailableLogged = false;
      // A2：本輪撞上限時，上限提醒一天只併一次（tickHealth.limitNoticeKey）
      let limitNoticePending = limitLine !== null;
      const resolveOwnerAllowlist = async () => {
        if (!ownerAllowlistResolved) {
          ownerAllowlist = await mods.readOwnerUids(getCpDb());
          ownerAllowlistResolved = true;
        }
        return ownerAllowlist;
      };
      for (const doc of reminderDocs) {
        const data = typeof doc.data === "function" ? (doc.data() || {}) : {};
        const record = {};
        for (const key of mods.RECORD_KEYS) record[key] = data[key];
        if (mods.validateRecord(record) !== null) continue;

        const nowMs = Number(now());

        // duty_final（不改既有行為；不成立時繼續往下處理站長提醒）
        if (mods.isDutyFinalNoticeDue(data, record, nowMs)) {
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

        // 站長職務逾期信：與每日站長提醒分開判斷，一案一封
        if (hasCpDb
          && (mods.isOwnerDutyManualNoticeDue(data, record)
            || justDutyManual.has(doc.id))) {
          if (!ownerAllowlistResolved) {
            ownerAllowlist = await mods.readOwnerUids(getCpDb());
            ownerAllowlistResolved = true;
          }
          if (ownerAllowlist === null) {
            if (!ownerUnavailableLogged) {
              ownerUnavailableLogged = true;
              logger.error("[accountDeletionTick] owner allowlist unavailable");
            }
            reminders.owner_skipped = (reminders.owner_skipped || 0) + 1;
          } else {
            try {
              const sentResult = await db.runTransaction(async (tx) => {
                const freshSnap = await tx.get(doc.ref);
                if (!freshSnap || freshSnap.exists !== true) return { sent: false };
                const freshData = freshSnap.data() || {};
                if (freshData.caseId !== data.caseId) return { sent: false };
                const freshRecord = {};
                for (const key of mods.RECORD_KEYS) freshRecord[key] = freshData[key];
                if (mods.validateRecord(freshRecord) !== null) return { sent: false };
                if (!mods.isOwnerDutyManualNoticeDue(freshData, freshRecord)) {
                  return { sent: false };
                }
                const notice = mods.buildOwnerDutyManualNotice({
                  caseId: freshData.caseId,
                  nowMs,
                  FieldValue,
                });
                for (const ownerUid of ownerAllowlist) {
                  tx.set(
                    db.collection("users").doc(ownerUid).collection("inbox").doc(notice.inboxId),
                    notice.doc
                  );
                }
                tx.update(doc.ref, {
                  ownerDutyManualNoticeCaseId: freshData.caseId,
                  ownerDutyManualNoticeAt: nowMs,
                });
                return { sent: true };
              });
              if (sentResult && sentResult.sent === true) {
                reminders.owner_duty_manual = (reminders.owner_duty_manual || 0) + 1;
              }
            } catch (error) {
              reminders.failed = (reminders.failed || 0) + 1;
              logger.error("[accountDeletionTick] reminder failed", {
                caseId: data.caseId !== undefined ? data.caseId : null,
                kind: "owner_duty_manual",
                code: error && error.code !== undefined ? error.code : null,
              });
            }
          }
        }

        // 站長提醒：只有 FieldValue 與 cpDb 都注入時才處理
        if (!hasCpDb) continue;
        if (!mods.isOwnerAlertDue(data, record, nowMs)) continue;

        if (!ownerAllowlistResolved) {
          ownerAllowlist = await mods.readOwnerUids(getCpDb());
          ownerAllowlistResolved = true;
        }
        if (ownerAllowlist === null) {
          if (!ownerUnavailableLogged) {
            ownerUnavailableLogged = true;
            logger.error("[accountDeletionTick] owner allowlist unavailable");
          }
          reminders.owner_skipped = (reminders.owner_skipped || 0) + 1;
          continue;
        }

        try {
          const sentResult = await db.runTransaction(async (tx) => {
            const freshSnap = await tx.get(doc.ref);
            if (!freshSnap || freshSnap.exists !== true) return { kinds: [] };
            const freshData = freshSnap.data() || {};
            if (freshData.caseId !== data.caseId) return { kinds: [] };
            // 讀取要排在寫入之前：上限提醒待併時先讀 tickHealth
            const healthSnap = limitNoticePending ? await tx.get(healthRef) : null;
            const freshRecord = {};
            for (const key of mods.RECORD_KEYS) freshRecord[key] = freshData[key];
            if (mods.validateRecord(freshRecord) !== null) return { kinds: [] };
            const kinds = mods.planOwnerAlertKinds(freshData, freshRecord, nowMs);
            if (kinds.length === 0) return { kinds: [] };
            if (freshData.ownerReminderKey === mods.ownerReminderKey(freshData.caseId, nowMs)) {
              return { kinds: [] };
            }
            const healthData = healthSnap && healthSnap.exists === true ? (healthSnap.data() || {}) : {};
            const withLimit = limitNoticePending && healthData.limitNoticeKey !== limitNoticeKey;
            const reminder = mods.buildOwnerReminder({
              caseId: freshData.caseId,
              record: freshRecord,
              nowMs,
              FieldValue,
              extraLine: withLimit ? limitLine : undefined,
            });
            if (withLimit) {
              tx.set(healthRef, { limitNoticeKey, limitNoticeAt: nowMs }, { merge: true });
            }
            for (const ownerUid of ownerAllowlist) {
              tx.set(
                db.collection("users").doc(ownerUid).collection("inbox").doc(reminder.inboxId),
                reminder.doc
              );
            }
            tx.update(doc.ref, {
              ownerReminderKey: mods.ownerReminderKey(freshData.caseId, nowMs),
              ownerReminderAt: nowMs,
            });
            return { kinds, limitHandled: limitNoticePending };
          });
          if (sentResult && sentResult.limitHandled === true) limitNoticePending = false;
          if (sentResult && Array.isArray(sentResult.kinds) && sentResult.kinds.length > 0) {
            for (const kind of sentResult.kinds) {
              logger.error(mods.ALERT_LOG_MESSAGES[kind], { caseId: data.caseId });
            }
            reminders.owner = (reminders.owner || 0) + 1;
          }
        } catch (error) {
          reminders.failed = (reminders.failed || 0) + 1;
          logger.error("[accountDeletionTick] reminder failed", {
            caseId: data.caseId !== undefined ? data.caseId : null,
            kind: "owner",
            code: error && error.code !== undefined ? error.code : null,
          });
        }
      }

      // A2：本輪撞上限、但沒有每日提醒可併 → 另寄一封只有上限這一行的站長信（一天一封）
      if (limitNoticePending && hasCpDb) {
        const allowlist = await resolveOwnerAllowlist();
        if (allowlist === null) {
          if (!ownerUnavailableLogged) {
            ownerUnavailableLogged = true;
            logger.error("[accountDeletionTick] owner allowlist unavailable");
          }
          reminders.owner_skipped = (reminders.owner_skipped || 0) + 1;
        } else {
          try {
            const nowMs = Number(now());
            const sent = await db.runTransaction(async (tx) => {
              const healthSnap = await tx.get(healthRef);
              const healthData = healthSnap && healthSnap.exists === true ? (healthSnap.data() || {}) : {};
              if (healthData.limitNoticeKey === limitNoticeKey) return false;
              const notice = mods.buildOwnerTickLimitNotice({ line: limitLine, nowMs, FieldValue });
              for (const ownerUid of allowlist) {
                tx.set(
                  db.collection("users").doc(ownerUid).collection("inbox").doc(notice.inboxId),
                  notice.doc
                );
              }
              tx.set(healthRef, { limitNoticeKey, limitNoticeAt: nowMs }, { merge: true });
              return true;
            });
            if (sent === true) reminders.tick_limit = (reminders.tick_limit || 0) + 1;
          } catch (error) {
            reminders.failed = (reminders.failed || 0) + 1;
            logger.error("[accountDeletionTick] reminder failed", {
              caseId: null,
              kind: "tick_limit",
              code: error && error.code !== undefined ? error.code : null,
            });
          }
        }
      }
    }

    const restore = await runRestoreRetries(requests);

    const summary = { scanned, advanced, unchanged, rejected, raced, invalid, failed, manual, outcomes, execution, reminders, restore };
    logger.info("[accountDeletionTick] run", summary);
    return summary;
  };
}

module.exports = {
  ACCOUNT_DELETION_TICK_OPTIONS,
  TICK_STATES,
  TICK_QUERY_STATES,
  TICK_BATCH_LIMIT,
  RESTORE_RETRY_LIMIT,
  createAccountDeletionTickHandler,
};
