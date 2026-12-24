"use strict";

/**
 * 站長後台 Callable 核心（W2）。提供 dryRun、confirm、cancel、resume、list。
 * 冷啟動規則：模組頂層只 require crypto 與 account-deletion-config；其他模組在第一次呼叫時才載入。
 */

const crypto = require("crypto");
const {
  ACCOUNT_DELETION_REQUESTS,
  ACCOUNT_DELETION_CONFIG_COLLECTION,
  ACCOUNT_DELETION_CONFIG_DOC,
  CASE_ID_RE,
  parseCommentClearFrom,
  commentModeFor,
  readAccountDeletionEnabled,
} = require("./account-deletion-config");

const ACCOUNT_DELETION_ADMIN_OPTIONS = Object.freeze({
  region: "asia-east1",
  minInstances: 0,
  maxInstances: 2,
  timeoutSeconds: 120,
  memory: "256MiB",
});

const WRITE_LIMIT = 5000;
const CP_DATABASE_ID = "asia-main";
const OWNER_ALLOWLIST_COLLECTION = "cpOwnerConfig";
const OWNER_ALLOWLIST_DOC = "removal";
const ADMIN_ACTIONS = Object.freeze(["dryRun", "confirm", "cancel", "resume", "list"]);
const READ_ROLES = Object.freeze(["admin", "super_admin"]);
const CONFIRM_ROLES = Object.freeze(["super_admin"]);
const PRIVILEGED_TARGET_ROLES = Object.freeze(["admin", "super_admin"]);

const ERROR_CODES = Object.freeze({
  UNAUTHENTICATED: "UNAUTHENTICATED",
  ADMIN_ONLY: "ADMIN_ONLY",
  UNKNOWN_ACTION: "UNKNOWN_ACTION",
  ACCOUNT_DELETION_DISABLED: "ACCOUNT_DELETION_DISABLED",
  INVALID_CASE_ID: "INVALID_CASE_ID",
  CASE_NOT_FOUND: "CASE_NOT_FOUND",
  CASE_AMBIGUOUS: "CASE_AMBIGUOUS",
  RESERVED_ACCOUNT: "RESERVED_ACCOUNT",
  REQUEST_RECORD_INVALID: "REQUEST_RECORD_INVALID",
  DELETION_IN_PROGRESS: "DELETION_IN_PROGRESS",
  REQUEST_CLOSED: "REQUEST_CLOSED",
  TARGET_PRIVILEGED: "TARGET_PRIVILEGED",
  AUTH_LOOKUP_FAILED: "AUTH_LOOKUP_FAILED",
  SNAPSHOT_FAILED: "SNAPSHOT_FAILED",
  PLAN_INVALID: "PLAN_INVALID",
  ISSUE_FAILED: "ISSUE_FAILED",
  OWNER_ONLY: "OWNER_ONLY",
  SUMMARY_HASH_INVALID: "SUMMARY_HASH_INVALID",
  CONFIRM_FAILED: "CONFIRM_FAILED",
  CANCEL_NOT_ALLOWED: "CANCEL_NOT_ALLOWED",
  CANCEL_TOO_LATE: "CANCEL_TOO_LATE",
  CANCEL_LEASED: "CANCEL_LEASED",
  CANCEL_UNAVAILABLE: "CANCEL_UNAVAILABLE",
  CANCEL_FAILED: "CANCEL_FAILED",
  CANCEL_REASON_INVALID: "CANCEL_REASON_INVALID",
  CANCEL_NO_SNAPSHOT: "CANCEL_NO_SNAPSHOT",
  RESUME_NOT_ALLOWED: "RESUME_NOT_ALLOWED",
  RESUME_LEASED: "RESUME_LEASED",
  RESUME_UNAVAILABLE: "RESUME_UNAVAILABLE",
  RESUME_FAILED: "RESUME_FAILED",
  RESUME_REASON_INVALID: "RESUME_REASON_INVALID",
  LIST_FAILED: "LIST_FAILED",
  COMMENT_CLEAR_CONFIG_INVALID: "COMMENT_CLEAR_CONFIG_INVALID",
  IOS_CASE_BEFORE_CLEAR_DATE: "IOS_CASE_BEFORE_CLEAR_DATE",
});

const CANCEL_REASON_LABELS = Object.freeze({
  user_request_via_support: "本人透過客服要求撤回",
  duplicate_case: "重複申請",
  identity_unverified: "無法確認本人",
  legal_obligation: "依法須保留",
  system_error: "系統異常",
  other: "其他",
});

const CANCEL_LEASE_GRACE_MS = 10 * 60 * 1000;
// A9：轉人工交易沒寫成功、又讀不到實際狀態時的回傳值
const STATE_UNKNOWN = "state_unknown";
// §3.1903：這些轉人工原因代表帳號可能解鎖過又鎖回，續跑步驟 ② 要重新等滿
const RELOCK_REWAIT_REASONS = Object.freeze(["cancel_interrupted", "restore_failed", "cancel_commit_failed"]);

// 卡 H（顧問 §3.1774）：後台申請清單
const LIST_LIMIT = 200;
const LIST_OPEN_STATES = Object.freeze(["cooling_off", "pending_duties", "awaiting_confirmation", "executing", "manual_review"]);
// 清單查詢只取這些欄位（不取 uid 以外的個資、seed、summary 等）；lockoutRestore 只用來算 hasValidSnapshot，不回傳
const LIST_SELECT_FIELDS = Object.freeze([
  "caseId", "state", "requestedAt", "summaryHash", "summaryIssuedAt", "executionStartedAt",
  "manualFrom", "withdrawnBy", "completedAt", "execCursor", "cancelBlockedReason", "lockoutRestore", "seedCommitment",
  "manualStep", "lockUncertain", "restoreStuck",
]);
// 每筆回傳的 key 白名單（測試斷言用）
const LIST_ROW_KEYS = Object.freeze([
  "caseId", "state", "manualFrom", "execCursor", "requestedAt", "cancelBlockedReason",
  "hasValidSnapshot", "cancellable", "deadlineAt", "dayN", "confirmationExpired", "manualStep", "displayName",
  "lockUncertain", "restoreStuck",
]);

const HASH_RE = /^[0-9a-f]{64}$/;

const COMMENT_CLEAR_DATE_UNSET_NOTICE = "尚未設定清空留言生效日";
const IOS_CASE_BLOCKED_MESSAGE = "這件申請是從 iPhone App 送出的，清空留言生效日之前（含尚未設定生效日）不能確認處理";

// 沒有這欄（舊案）＝網站；只有明確 false 才算網站
function isIosAppCase(data) {
  return data.fromIosApp !== undefined && data.fromIosApp !== false;
}

function sha256Hex(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

/**
 * 站長「取消」目前是否可能成功（卡 G resume 回傳值與卡 H list 共用，顧問 §3.1771、§3.1774）。
 * - 執行前（冷靜期、待處理職務、待確認、從待處理職務進入的需人工）：true。
 * - 執行開始後（executing、從執行中進入的需人工）：游標 step2_wait 且快照合法；或游標 step1_lockout 且
 *   快照合法（或狀態是 executing、還沒有快照）。step3_ready 以後一律 false。
 * - 排程租約是暫時狀態，不列入；取消仍可能回「處理中，請稍後再試」。
 * @param {object} doc 申請文件內容（只讀 state、manualFrom、execCursor、lockoutRestore）
 * @param {{isValidRestoreSnapshot: Function, EXEC_CURSORS: object}} mods
 */
function computeCancellable(doc, mods) {
  if (!doc || typeof doc !== "object") return false;
  const state = doc.state;
  if (state === "cooling_off" || state === "pending_duties" || state === "awaiting_confirmation"
    || (state === "manual_review" && doc.manualFrom === "pending_duties")) {
    return true;
  }
  const execStarted = state === "executing"
    || (state === "manual_review" && doc.manualFrom === "executing");
  if (!execStarted) return false;
  const cursor = doc.execCursor || mods.EXEC_CURSORS.STEP1_LOCKOUT;
  const validRestore = mods.isValidRestoreSnapshot(doc.lockoutRestore);
  return (cursor === mods.EXEC_CURSORS.STEP2_WAIT && validRestore)
    || (cursor === mods.EXEC_CURSORS.STEP1_LOCKOUT
      && (validRestore || (state === "executing" && doc.lockoutRestore === undefined)));
}

let lazyModules = null;

function loadModules() {
  if (lazyModules !== null) return lazyModules;
  const locations = require("./account-deletion-locations");
  const snapshot = require("./account-deletion-snapshot");
  const plan = require("./account-deletion-plan");
  const state = require("./account-deletion-state");
  const execute = require("./account-deletion-execute");
  const inbox = require("./inbox-message-doc");
  const notificationFields = require("./notification-fields");
  const stats = require("./user-attendance-stats");
  lazyModules = {
    isExcludedUid: locations.isExcludedUid,
    loadLocationTable: locations.loadLocationTable,
    collectDeletionSnapshot: snapshot.collectDeletionSnapshot,
    buildDeletionPlan: plan.buildDeletionPlan,
    computePlanDigest: plan.computePlanDigest,
    STEP_TYPES: plan.STEP_TYPES,
    RECORD_KEYS: state.RECORD_KEYS,
    validateRecord: state.validateRecord,
    transition: state.transition,
    isValidRestoreSnapshot: execute.isValidRestoreSnapshot,
    createAccountDeletionExecutor: execute.createAccountDeletionExecutor,
    EXEC_CURSORS: execute.EXEC_CURSORS,
    MANUAL_STEP_CODES: execute.MANUAL_STEP_CODES,
    EXEC_LEASE_MS: execute.EXEC_LEASE_MS,
    OWNER_CANCEL_LEASE_HOLDER: execute.OWNER_CANCEL_LEASE_HOLDER,
    buildInboxMessageDoc: inbox.buildInboxMessageDoc,
    formatTaipeiDateTime: notificationFields.formatTaipeiDateTime,
    maskUid: notificationFields.maskUid,
    getDeadlines: state.getDeadlines,
    DAY_MS: state.DAY_MS,
    STATS_QUEUE_COLLECTION: stats.QUEUE_COLLECTION,
    STATS_HOLD_FIELD: stats.ACCOUNT_DELETION_HOLD_FIELD,
    enqueueUserAttendanceStats: stats.enqueueUserAttendanceStats,
  };
  return lazyModules;
}

function createAccountDeletionAdminHandler(deps = {}) {
  // 依賴一律由接線端注入，缺任何一項就在建立時丟錯（不提供假的預設值，避免少接 Storage／Auth 時靜默少算或略過管理員檢查）。
  for (const key of ["db", "FieldPath", "HttpsError", "logger", "getStorage", "getAuth", "getCallerRole", "getUserRole", "getFirestore"]) {
    if (!deps[key]) throw new TypeError(`createAccountDeletionAdminHandler: missing ${key}`);
  }
  const { db, FieldPath, HttpsError, getStorage, getAuth, getCallerRole, getUserRole, getFirestore } = deps;
  const FieldValue = deps.FieldValue;
  const writeAudit = typeof deps.writeAudit === "function" ? deps.writeAudit : null;
  const log = deps.logger;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const hashFn = typeof deps.hashFn === "function" ? deps.hashFn : sha256Hex;
  const projectId = deps.projectId !== undefined
    ? deps.projectId
    : (process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT || "");
  const loadTable = typeof deps.loadTable === "function"
    ? deps.loadTable
    : () => loadModules().loadLocationTable();
  const injectedExecuteOne = typeof deps.executeOne === "function" ? deps.executeOne : null;
  let cachedExecuteOne = injectedExecuteOne;
  function getExecuteOne(mods) {
    if (cachedExecuteOne === null) {
      cachedExecuteOne = mods.createAccountDeletionExecutor({
        db,
        authAdmin: getAuth(),
        FieldValue,
        logger: log,
        now,
      });
    }
    return cachedExecuteOne;
  }

  let cpDb = null;
  const getCpDb = () => {
    if (!cpDb) cpDb = getFirestore(CP_DATABASE_ID);
    return cpDb;
  };

  async function assertOwnerAllowlisted(request, action) {
    let snap;
    try {
      snap = await getCpDb().collection(OWNER_ALLOWLIST_COLLECTION).doc(OWNER_ALLOWLIST_DOC).get();
    } catch (error) {
      const code = error && error.code !== undefined ? error.code : null;
      log.error("[accountDeletionAdmin] owner allowlist read failed", { action, code });
      throw new HttpsError("permission-denied", ERROR_CODES.OWNER_ONLY);
    }
    if (!snap || snap.exists !== true) {
      log.error("[accountDeletionAdmin] owner allowlist unavailable", { action, reason: "missing" });
      throw new HttpsError("permission-denied", ERROR_CODES.OWNER_ONLY);
    }
    const data = snap.data() || {};
    if (!Array.isArray(data.uids)) {
      log.error("[accountDeletionAdmin] owner allowlist unavailable", { action, reason: "invalid" });
      throw new HttpsError("permission-denied", ERROR_CODES.OWNER_ONLY);
    }
    const callerUid = request && request.auth ? request.auth.uid : null;
    const uidOk = typeof callerUid === "string" && callerUid.length > 0;
    if (!uidOk || !data.uids.includes(callerUid)) {
      log.warn("[accountDeletionAdmin] owner allowlist denied", { action });
      throw new HttpsError("permission-denied", ERROR_CODES.OWNER_ONLY);
    }
  }

  async function handleCancel({ request, caseId, uid, reqRef, record, mods }) {
    if (!FieldValue || typeof writeAudit !== "function") {
      throw new HttpsError("internal", ERROR_CODES.CANCEL_UNAVAILABLE);
    }

    const nowMs = now();
    const actorUid = request.auth.uid;
    const statusFrom = record.state;
    // 顧問 §3.1767：三條取消路都必帶原因代碼（handle() 已驗證為六選一）
    const cancelReasonCode = request.data.reasonCode;

    // A14（顧問 §3.1860）：users 兩個旗標與改成已撤回同一個交易清掉（原本交易後另寫、失敗只記 warn，旗標會殘留）
    const userRef = db.collection("users").doc(uid);
    function clearUserFlagsInTx(tx, userSnap) {
      if (!userSnap || userSnap.exists !== true) return;
      tx.update(userRef, {
        accountDeletionPending: FieldValue.delete(),
        accountDeletionExecuting: FieldValue.delete(),
      });
    }

    async function auditFailure(reasonCode) {
      try {
        await writeAudit({
          action: "admin_user_edit",
          targetType: "system",
          targetId: caseId,
          result: "failure",
          meta: { reasonCode },
          actorUid,
        });
      } catch (error) {
        log.warn("[accountDeletionAdmin] cancel audit failed", {
          caseId,
          code: error && error.code !== undefined ? error.code : null,
        });
      }
    }

    // A9（顧問 §3.1856）：回傳交易實際讀到的狀態（成功轉入就是 manual_review）；交易丟錯回 state_unknown，不再固定回 manual_review。
    // A5：lockUncertain 為 true（重新鎖定失敗）時，不論租約是否還是自己的，只要文件在就加寫 lockUncertain。
    async function moveToManual(reasonCode, myLease, { lockUncertain = false } = {}) {
      try {
        return await db.runTransaction(async (tx) => {
          const snap = await tx.get(reqRef);
          if (!snap || snap.exists !== true) return STATE_UNKNOWN;
          const fresh = snap.data() || {};
          const freshState = typeof fresh.state === "string" ? fresh.state : STATE_UNKNOWN;
          const uncertainOnly = () => {
            if (lockUncertain) tx.update(reqRef, { lockUncertain: true });
            return freshState;
          };
          if (fresh.state === "executing") {
            if (fresh.leaseUntil !== myLease) return uncertainOnly();
            const freshRecord = {};
            for (const key of mods.RECORD_KEYS) freshRecord[key] = fresh[key];
            const tr = mods.transition({
              record: freshRecord,
              event: { type: "step_failed" },
              nowMs,
            });
            if (tr.ok !== true) return uncertainOnly();
            const updates = {};
            for (const key of mods.RECORD_KEYS) updates[key] = tr.record[key];
            updates.cancelBlockedReason = reasonCode;
            updates.leaseUntil = FieldValue.delete();
            updates.leaseHolder = FieldValue.delete();
            if (lockUncertain) updates.lockUncertain = true;
            tx.update(reqRef, updates);
            return tr.record.state;
          }
          if (fresh.state === "manual_review"
            && fresh.manualFrom === "executing"
            && fresh.leaseUntil === myLease) {
            const updates = {
              cancelBlockedReason: reasonCode,
              leaseUntil: FieldValue.delete(),
              leaseHolder: FieldValue.delete(),
            };
            if (lockUncertain) updates.lockUncertain = true;
            tx.update(reqRef, updates);
            return freshState;
          }
          return uncertainOnly();
        });
      } catch (error) {
        log.warn("[accountDeletionAdmin] cancel manual transition failed", {
          caseId,
          code: error && error.code !== undefined ? error.code : null,
        });
        return STATE_UNKNOWN;
      }
    }

    async function finishSuccess({ releaseStatsHold = false, preExec = false } = {}) {
      // 卡 C（顧問 §3.1764）：執行中取消時移除統計佇列封鎖標記，並補排一次重算；執行前取消不曾設標記，不多寫。
      if (releaseStatsHold) {
        try {
          await db.collection(mods.STATS_QUEUE_COLLECTION).doc(uid)
            .set({ [mods.STATS_HOLD_FIELD]: FieldValue.delete() }, { merge: true });
          await mods.enqueueUserAttendanceStats({
            db,
            FieldValue,
            uids: [uid],
            reason: "account_deletion_cancelled",
          });
        } catch (error) {
          log.error("[accountDeletionAdmin] cancel stats hold release failed", {
            caseId,
            code: error && error.code !== undefined ? error.code : null,
          });
        }
      }

      // 顧問 §3.1767：三條取消路的成功稽核欄位一致（原因代碼、操作者、取消時間、狀態前後）
      try {
        await writeAudit({
          action: "admin_user_edit",
          targetType: "system",
          targetId: caseId,
          result: "success",
          meta: {
            reasonCode: cancelReasonCode,
            statusFrom,
            statusTo: "withdrawn",
            actorUid,
            cancelledAt: nowMs,
          },
          actorUid,
        });
      } catch (error) {
        log.warn("[accountDeletionAdmin] cancel audit failed", {
          caseId,
          code: error && error.code !== undefined ? error.code : null,
        });
      }

      try {
        const inboxId = `acctdel_${caseId}_cancelled`;
        const inboxRef = db.collection("users").doc(uid).collection("inbox").doc(inboxId);
        const title = preExec
          ? "申請已由站方取消"
          : "刪除帳號申請已取消";
        const body = preExec
          ? `案號 ${caseId} 的刪除帳號申請已由站方取消（原因：${CANCEL_REASON_LABELS[cancelReasonCode]}）。帳號照常使用；如仍要刪除，可以重新申請。網頁推播需要在裝置上重新開啟。`
          : `案號 ${caseId} 的刪除帳號申請已由站方取消，帳號已恢復，可以照常使用。網頁推播需要在裝置上重新開啟。`;
        const message = mods.buildInboxMessageDoc({
          id: inboxId,
          title,
          body,
          type: "system",
          typeName: "系統",
          time: mods.formatTaipeiDateTime(nowMs),
          senderName: "系統",
          fromUid: "system",
          actionStatus: null,
          meta: { caseId },
        }, { createdAt: FieldValue.serverTimestamp() });
        await inboxRef.create(message);
      } catch (error) {
        const code = error && error.code !== undefined ? error.code : null;
        if (code !== 6 && code !== "already-exists") {
          log.warn("[accountDeletionAdmin] cancel inbox failed", { caseId, code });
        }
      }

      log.info("[accountDeletionAdmin] cancel", {
        caseId,
        cancelled: true,
        reason: null,
        reasonCode: cancelReasonCode,
        statusFrom,
      });
    }

    const withdrawable = record.state === "cooling_off"
      || record.state === "pending_duties"
      || record.state === "awaiting_confirmation"
      || (record.state === "manual_review" && record.manualFrom === "pending_duties");

    if (withdrawable) {
      let txResult;
      try {
        txResult = await db.runTransaction(async (tx) => {
          const snap = await tx.get(reqRef);
          if (!snap || snap.exists !== true) {
            return { reason: "request_changed" };
          }
          const fresh = snap.data() || {};
          if (fresh.caseId !== caseId) {
            return { reason: "request_changed" };
          }
          const freshRecord = {};
          for (const key of mods.RECORD_KEYS) freshRecord[key] = fresh[key];
          const tr = mods.transition({
            record: freshRecord,
            event: { type: "owner_cancel" },
            nowMs,
          });
          if (tr.ok !== true) {
            return { error: ERROR_CODES.CANCEL_NOT_ALLOWED };
          }
          const userSnap = await tx.get(userRef);
          const updates = {};
          for (const key of mods.RECORD_KEYS) updates[key] = tr.record[key];
          updates.cancelledBy = actorUid;
          updates.cancelledAt = nowMs;
          updates.cancelReasonCode = cancelReasonCode;
          updates.submitStamps = (Array.isArray(fresh.submitStamps) ? fresh.submitStamps : [])
            .filter((stamp) => stamp !== fresh.requestedAt);
          tx.update(reqRef, updates);
          clearUserFlagsInTx(tx, userSnap);
          return { ok: true };
        });
      } catch (error) {
        log.error("[accountDeletionAdmin] cancel failed", {
          caseId,
          code: error && error.code !== undefined ? error.code : null,
        });
        throw new HttpsError("internal", ERROR_CODES.CANCEL_FAILED);
      }

      if (txResult && txResult.reason === "request_changed") {
        return {
          caseId,
          action: "cancel",
          cancelled: false,
          reason: "request_changed",
          state: record.state,
        };
      }
      if (!txResult || txResult.error) {
        throw new HttpsError("failed-precondition", ERROR_CODES.CANCEL_NOT_ALLOWED);
      }

      await finishSuccess({ preExec: true });
      return {
        caseId,
        action: "cancel",
        cancelled: true,
        state: "withdrawn",
        restored: false,
      };
    }

    if (record.state === "executing"
      || (record.state === "manual_review" && record.manualFrom === "executing")) {
      let txResult;
      try {
        txResult = await db.runTransaction(async (tx) => {
          const snap = await tx.get(reqRef);
          if (!snap || snap.exists !== true) {
            return { error: ERROR_CODES.CANCEL_NOT_ALLOWED };
          }
          const fresh = snap.data() || {};
          const isExecuting = fresh.state === "executing";
          const isManualFromExecuting = fresh.state === "manual_review"
            && fresh.manualFrom === "executing";
          if (fresh.caseId !== caseId || (!isExecuting && !isManualFromExecuting)) {
            return { error: ERROR_CODES.CANCEL_NOT_ALLOWED };
          }

          const cursor = fresh.execCursor || mods.EXEC_CURSORS.STEP1_LOCKOUT;
          if (cursor !== mods.EXEC_CURSORS.STEP1_LOCKOUT
            && cursor !== mods.EXEC_CURSORS.STEP2_WAIT) {
            return { error: ERROR_CODES.CANCEL_TOO_LATE };
          }

          if (Number.isSafeInteger(fresh.leaseUntil)
            && fresh.leaseUntil > nowMs - CANCEL_LEASE_GRACE_MS) {
            return { error: ERROR_CODES.CANCEL_LEASED };
          }

          const restore = fresh.lockoutRestore;
          const validRestore = mods.isValidRestoreSnapshot(restore);
          if (isManualFromExecuting) {
            // 顧問 §3.1767：沒有快照 → 明確代碼；人工處理方式是先續跑步驟 ① 重新擷取快照，再取消
            if (restore === undefined) return { noSnapshot: true };
            if (!validRestore) {
              return { manualInvalid: true };
            }
          } else {
            const invalidSnapshot = (cursor === mods.EXEC_CURSORS.STEP2_WAIT
              && (restore === undefined || !validRestore))
              || (cursor === mods.EXEC_CURSORS.STEP1_LOCKOUT
                && restore !== undefined && !validRestore);
            if (invalidSnapshot) {
              const freshRecord = {};
              for (const key of mods.RECORD_KEYS) freshRecord[key] = fresh[key];
              const tr = mods.transition({
                record: freshRecord,
                event: { type: "step_failed" },
                nowMs,
              });
              if (tr.ok !== true) {
                return { error: ERROR_CODES.CANCEL_NOT_ALLOWED };
              }
              const updates = {};
              for (const key of mods.RECORD_KEYS) updates[key] = tr.record[key];
              updates.cancelBlockedReason = "restore_snapshot_invalid";
              updates.leaseUntil = FieldValue.delete();
              tx.update(reqRef, updates);
              return { manual: true };
            }
          }

          const myLease = nowMs + mods.EXEC_LEASE_MS;
          tx.update(reqRef, {
            leaseUntil: myLease,
            leaseHolder: mods.OWNER_CANCEL_LEASE_HOLDER,
          });
          return {
            myLease,
            cursor,
            restore: restore === undefined ? null : restore,
          };
        });
      } catch (error) {
        log.error("[accountDeletionAdmin] cancel failed", {
          caseId,
          code: error && error.code !== undefined ? error.code : null,
        });
        throw new HttpsError("internal", ERROR_CODES.CANCEL_FAILED);
      }

      if (txResult && txResult.error) {
        if (txResult.error === ERROR_CODES.CANCEL_LEASED) {
          throw new HttpsError("failed-precondition", ERROR_CODES.CANCEL_LEASED, { message: "處理中，請稍後再試" });
        }
        throw new HttpsError("failed-precondition", txResult.error);
      }

      if (txResult && txResult.noSnapshot === true) {
        log.error("[accountDeletionAdmin] cancel blocked: restore snapshot missing", { caseId });
        await auditFailure("restore_snapshot_missing");
        throw new HttpsError("failed-precondition", ERROR_CODES.CANCEL_NO_SNAPSHOT);
      }

      if (txResult && txResult.manualInvalid === true) {
        log.error("[accountDeletionAdmin] cancel blocked: restore snapshot invalid", { caseId });
        await auditFailure("restore_snapshot_invalid");
        return {
          caseId,
          action: "cancel",
          cancelled: false,
          reason: "restore_snapshot_invalid",
          state: "manual_review",
        };
      }

      if (txResult && txResult.manual === true) {
        await auditFailure("restore_snapshot_invalid");
        return {
          caseId,
          action: "cancel",
          cancelled: false,
          reason: "restore_snapshot_invalid",
          state: "manual_review",
        };
      }

      const myLease = txResult.myLease;
      const restore = txResult.restore;

      // 還原失敗或改寫 withdrawn 失敗時，申請轉需人工；帳號要回到鎖定狀態，不能在需人工期間可登入。
      // 回傳是否確定鎖回（A5：失敗時轉人工要加寫 lockUncertain）
      async function relock(snapshot) {
        if (snapshot === null) return true;
        try {
          const auth = getAuth();
          await db.collection("userPermissionGrants").doc(uid).delete();
          if (snapshot.authExists) {
            await auth.updateUser(uid, { disabled: true });
            await auth.setCustomUserClaims(uid, null);
          }
          return true;
        } catch (relockError) {
          log.error("[accountDeletionAdmin] cancel relock failed", {
            caseId,
            code: relockError && relockError.code !== undefined ? relockError.code : null,
          });
          return false;
        }
      }

      async function failToManual(reasonCode) {
        const relocked = await relock(restore);
        const stateAfter = await moveToManual(reasonCode, myLease, { lockUncertain: !relocked });
        await auditFailure(reasonCode);
        const result = {
          caseId,
          action: "cancel",
          cancelled: false,
          reason: reasonCode,
          state: stateAfter,
        };
        if (!relocked) result.lockUncertain = true;
        return result;
      }

      // 還原順序：授權文件 → claims → 最後才解除停用。中途失敗時帳號仍是停用，不會在需人工期間被登入；
      // 已還原的授權與 claims 盡力收回成鎖定狀態（Opus 審：避免「轉需人工但帳號已可登入」）。
      try {
        if (restore !== null) {
          const auth = getAuth();
          const grantsRef = db.collection("userPermissionGrants").doc(uid);
          if (restore.grantsExists) {
            await grantsRef.set(restore.grantsData);
          } else {
            await grantsRef.delete();
          }
          if (restore.authExists) {
            await auth.setCustomUserClaims(uid, restore.customClaims);
            await auth.updateUser(uid, { disabled: restore.disabled });
          }
        }
      } catch (error) {
        log.warn("[accountDeletionAdmin] cancel restore failed", {
          caseId,
          code: error && error.code !== undefined ? error.code : null,
        });
        return await failToManual("restore_failed");
      }

      let commitOk = false;
      try {
        const commitResult = await db.runTransaction(async (tx) => {
          const snap = await tx.get(reqRef);
          if (!snap || snap.exists !== true) return { ok: false };
          const fresh = snap.data() || {};
          const isExecuting = fresh.state === "executing";
          const isManualFromExecuting = fresh.state === "manual_review"
            && fresh.manualFrom === "executing";
          if ((!isExecuting && !isManualFromExecuting) || fresh.leaseUntil !== myLease) {
            return { ok: false };
          }
          const freshCursor = fresh.execCursor || mods.EXEC_CURSORS.STEP1_LOCKOUT;
          if (freshCursor !== mods.EXEC_CURSORS.STEP1_LOCKOUT
            && freshCursor !== mods.EXEC_CURSORS.STEP2_WAIT) {
            return { ok: false };
          }
          const freshRecord = {};
          for (const key of mods.RECORD_KEYS) freshRecord[key] = fresh[key];
          const tr = mods.transition({
            record: freshRecord,
            event: {
              type: "owner_cancel",
              execCursor: freshCursor,
              restored: true,
            },
            nowMs,
          });
          if (tr.ok !== true) return { ok: false };
          const userSnap = await tx.get(userRef);
          const updates = {};
          for (const key of mods.RECORD_KEYS) updates[key] = tr.record[key];
          updates.cancelledBy = actorUid;
          updates.cancelledAt = nowMs;
          updates.cancelReasonCode = cancelReasonCode;
          updates.leaseUntil = FieldValue.delete();
          updates.leaseHolder = FieldValue.delete();
          updates.execCursor = FieldValue.delete();
          updates.lockoutDoneAt = FieldValue.delete();
          updates.drainedAt = FieldValue.delete();
          updates.lockoutRestore = FieldValue.delete();
          updates.cancelBlockedReason = FieldValue.delete();
          updates.manualStep = FieldValue.delete();
          updates.manualLocation = FieldValue.delete();
          updates.lockUncertain = FieldValue.delete();
          // 顧問 §3.1766：站方取消這次不計入本人個人限流（移除本案戳記）；全站每日計數不退回
          updates.submitStamps = (Array.isArray(fresh.submitStamps) ? fresh.submitStamps : [])
            .filter((stamp) => stamp !== fresh.requestedAt);
          tx.update(reqRef, updates);
          clearUserFlagsInTx(tx, userSnap);
          return { ok: true };
        });
        commitOk = !!(commitResult && commitResult.ok === true);
      } catch (error) {
        log.warn("[accountDeletionAdmin] cancel commit failed", {
          caseId,
          code: error && error.code !== undefined ? error.code : null,
        });
        commitOk = false;
      }

      if (!commitOk) {
        return await failToManual("cancel_commit_failed");
      }

      await finishSuccess({ releaseStatsHold: true });
      return {
        caseId,
        action: "cancel",
        cancelled: true,
        state: "withdrawn",
        restored: restore !== null,
      };
    }

    throw new HttpsError("failed-precondition", ERROR_CODES.CANCEL_NOT_ALLOWED);
  }

  async function handleResume({ request, caseId, reqRef, record, mods, enabled, seedCommitment }) {
    if (!FieldValue || typeof writeAudit !== "function") {
      throw new HttpsError("internal", ERROR_CODES.RESUME_UNAVAILABLE);
    }

    const nowMs = now();
    const actorUid = request.auth.uid;
    const resumeReasonCode = request.data.reasonCode;

    if (!(record.state === "manual_review" && record.manualFrom === "executing")) {
      throw new HttpsError("failed-precondition", ERROR_CODES.RESUME_NOT_ALLOWED);
    }

    let txResult;
    try {
      txResult = await db.runTransaction(async (tx) => {
        const snap = await tx.get(reqRef);
        if (!snap || snap.exists !== true) {
          return { reason: "request_changed" };
        }
        const fresh = snap.data() || {};
        if (fresh.caseId !== caseId || fresh.seedCommitment !== seedCommitment) {
          return { reason: "request_changed" };
        }
        if (!(fresh.state === "manual_review" && fresh.manualFrom === "executing")) {
          return { error: ERROR_CODES.RESUME_NOT_ALLOWED };
        }

        const cursor = fresh.execCursor || mods.EXEC_CURSORS.STEP1_LOCKOUT;
        if (cursor !== mods.EXEC_CURSORS.STEP1_LOCKOUT
          && cursor !== mods.EXEC_CURSORS.STEP2_WAIT
          && cursor !== mods.EXEC_CURSORS.STEP3_READY) {
          return { error: ERROR_CODES.RESUME_NOT_ALLOWED };
        }

        // 總開關關閉時唯一例外是步驟 ① 且沒有還原快照，續跑只做步驟 ①；排程在開關關閉時不執行，所以不會越過步驟 ①，站長接著可以取消。顧問 §3.1771
        if (enabled !== true
          && !(cursor === mods.EXEC_CURSORS.STEP1_LOCKOUT && fresh.lockoutRestore === undefined)) {
          return { error: ERROR_CODES.ACCOUNT_DELETION_DISABLED };
        }

        if (Number.isSafeInteger(fresh.leaseUntil)
          && fresh.leaseUntil > nowMs - CANCEL_LEASE_GRACE_MS) {
          return { error: ERROR_CODES.RESUME_LEASED };
        }

        const freshRecord = {};
        for (const key of mods.RECORD_KEYS) freshRecord[key] = fresh[key];
        const tr = mods.transition({
          record: freshRecord,
          event: { type: "manual_resume" },
          nowMs,
        });
        if (tr.ok !== true) {
          return { error: ERROR_CODES.RESUME_NOT_ALLOWED };
        }

        const updates = {};
        for (const key of mods.RECORD_KEYS) updates[key] = tr.record[key];
        updates.resumedBy = actorUid;
        updates.resumedAt = nowMs;
        updates.resumeReasonCode = resumeReasonCode;
        updates.resumeCursor = cursor;
        updates.cancelBlockedReason = FieldValue.delete();
        updates.manualStep = FieldValue.delete();
        updates.manualLocation = FieldValue.delete();
        updates.leaseUntil = FieldValue.delete();
        updates.leaseHolder = FieldValue.delete();
        // 顧問 §3.1903：取消失敗／中斷過的案件帳號可能解鎖過又鎖回（或鎖回不確定），續跑在步驟 ② 時從現在重新等滿 65 分鐘。
        // 放在續跑而不是鎖回當下：續跑一定晚於任何鎖回（含站長人工鎖回），從這裡起算的等待只會更長。
        if (cursor === mods.EXEC_CURSORS.STEP2_WAIT
          && (RELOCK_REWAIT_REASONS.includes(fresh.cancelBlockedReason) || fresh.lockUncertain === true)) {
          updates.lockoutDoneAt = nowMs;
          updates.drainedAt = FieldValue.delete();
        }
        tx.update(reqRef, updates);
        return { ok: true, cursor };
      });
    } catch (error) {
      log.error("[accountDeletionAdmin] resume failed", {
        caseId,
        code: error && error.code !== undefined ? error.code : null,
      });
      throw new HttpsError("internal", ERROR_CODES.RESUME_FAILED);
    }

    if (txResult && txResult.reason === "request_changed") {
      return {
        caseId,
        action: "resume",
        resumed: false,
        reason: "request_changed",
        state: record.state,
      };
    }
    if (txResult && txResult.error === ERROR_CODES.RESUME_LEASED) {
      throw new HttpsError("failed-precondition", ERROR_CODES.RESUME_LEASED, { message: "處理中，請稍後再試" });
    }
    if (txResult && txResult.error) {
      throw new HttpsError("failed-precondition", txResult.error);
    }

    const cursor = txResult.cursor;

    try {
      await writeAudit({
        action: "admin_user_edit",
        targetType: "system",
        targetId: caseId,
        result: "success",
        meta: {
          reasonCode: resumeReasonCode,
          statusFrom: "manual_review",
          statusTo: "executing",
          actorUid,
          resumedAt: nowMs,
          resumeCursor: cursor,
        },
        actorUid,
      });
    } catch (error) {
      log.warn("[accountDeletionAdmin] resume audit failed", {
        caseId,
        code: error && error.code !== undefined ? error.code : null,
      });
    }

    let execOutcome = null;
    if (cursor === mods.EXEC_CURSORS.STEP1_LOCKOUT) {
      // 步驟 ① 當場跑，總開關關閉時也只會跑到步驟 ①；執行器自己取租約，與排程互斥。
      try {
        const executeOne = getExecuteOne(mods);
        execOutcome = await executeOne(reqRef);
      } catch (error) {
        execOutcome = "failed";
        log.error("[accountDeletionAdmin] resume execute failed", {
          caseId,
          code: error && error.code !== undefined ? error.code : null,
        });
      }
    }

    let stateAfter = null;
    let cursorAfter = null;
    let cancellable = false;
    try {
      const snap = await reqRef.get();
      const after = snap && snap.exists === true ? (snap.data() || {}) : {};
      stateAfter = after.state !== undefined ? after.state : null;
      cursorAfter = after.execCursor || mods.EXEC_CURSORS.STEP1_LOCKOUT;
      cancellable = computeCancellable(after, mods);
    } catch (error) {
      stateAfter = null;
      cursorAfter = null;
      cancellable = false;
      log.warn("[accountDeletionAdmin] resume reread failed", {
        caseId,
        code: error && error.code !== undefined ? error.code : null,
      });
    }

    log.info("[accountDeletionAdmin] resume", {
      caseId,
      resumeCursor: cursor,
      execOutcome,
      cancellable,
    });

    return {
      caseId,
      action: "resume",
      resumed: true,
      resumeCursor: cursor,
      execOutcome,
      state: stateAfter,
      execCursor: cursorAfter,
      cancellable,
    };
  }

  async function handleList({ request, enabled }) {
    const mods = loadModules();
    const nowMs = now();

    // 不用 orderBy：state in + orderBy(requestedAt) 需要新複合索引（GATED 部署）。正常量遠小於上限；超過上限時 truncated: true，且截斷後的 200 筆不保證是最快到期的 200 筆。
    let snap;
    try {
      snap = await db.collection(ACCOUNT_DELETION_REQUESTS)
        .where("state", "in", [...LIST_OPEN_STATES])
        .select(...LIST_SELECT_FIELDS)
        .limit(LIST_LIMIT + 1)
        .get();
    } catch (error) {
      const code = error && error.code !== undefined ? error.code : null;
      log.error("[accountDeletionAdmin] list failed", { code });
      throw new HttpsError("internal", ERROR_CODES.LIST_FAILED);
    }

    const allDocs = snap && Array.isArray(snap.docs) ? snap.docs : [];
    const truncated = allDocs.length > LIST_LIMIT;
    const docs = allDocs.slice(0, LIST_LIMIT);

    // A6（顧問 §3.1856）：撤回後補還原連續失敗的申請（restoreStuck，狀態已是 withdrawn）也列進清單給站長人工處理；
    // 單欄位等值查詢不需新索引；這段查詢失敗只記 log，不影響主清單
    try {
      const stuckSnap = await db.collection(ACCOUNT_DELETION_REQUESTS)
        .where("restoreStuck", "==", true)
        .select(...LIST_SELECT_FIELDS)
        .limit(LIST_LIMIT)
        .get();
      const seen = new Set(docs.map((d) => d.id));
      for (const d of (stuckSnap && Array.isArray(stuckSnap.docs) ? stuckSnap.docs : [])) {
        if (!seen.has(d.id)) docs.push(d);
      }
    } catch (error) {
      const code = error && error.code !== undefined ? error.code : null;
      log.warn("[accountDeletionAdmin] list restore stuck failed", { code });
    }

    const nameMap = new Map();
    if (docs.length > 0) {
      for (let i = 0; i < docs.length; i += 100) {
        const batch = docs.slice(i, i + 100);
        const refs = batch.map((d) => db.collection("users").doc(d.id));
        try {
          const userSnaps = await db.getAll(...refs, { fieldMask: ["displayName"] });
          for (const userSnap of userSnaps) {
            let name = "";
            if (userSnap && userSnap.exists === true) {
              const uData = userSnap.data() || {};
              if (typeof uData.displayName === "string") name = uData.displayName.trim();
            }
            if (userSnap && userSnap.id) nameMap.set(userSnap.id, name);
          }
        } catch (error) {
          const code = error && error.code !== undefined ? error.code : null;
          log.warn("[accountDeletionAdmin] list names failed", { code });
          for (const d of batch) {
            if (!nameMap.has(d.id)) nameMap.set(d.id, "");
          }
        }
      }
    }

    const rows = [];
    for (const d of docs) {
      const data = d.data() || {};
      const record = {};
      for (const key of mods.RECORD_KEYS) record[key] = data[key];
      const recordValid = mods.validateRecord(record) === null
        && typeof data.seedCommitment === "string"
        && HASH_RE.test(data.seedCommitment);

      const deadlines = recordValid ? mods.getDeadlines(record) : null;
      const requestedAt = Number.isSafeInteger(data.requestedAt) ? data.requestedAt : null;
      const hasValidSnapshot = mods.isValidRestoreSnapshot(data.lockoutRestore) === true;
      const cancellable = recordValid && computeCancellable(data, mods);
      const deadlineAt = deadlines ? deadlines.completionDeadlineAt : null;
      const dayN = (requestedAt !== null && nowMs >= requestedAt)
        ? Math.floor((nowMs - requestedAt) / mods.DAY_MS) + 1
        : null;
      const confirmationExpired = !!(recordValid
        && deadlines
        && deadlines.summaryExpiresAt !== null
        && nowMs >= deadlines.summaryExpiresAt);

      rows.push({
        caseId: typeof data.caseId === "string" ? data.caseId : null,
        state: typeof data.state === "string" ? data.state : null,
        manualFrom: typeof data.manualFrom === "string" ? data.manualFrom : null,
        execCursor: typeof data.execCursor === "string" ? data.execCursor : null,
        requestedAt,
        cancelBlockedReason: typeof data.cancelBlockedReason === "string" ? data.cancelBlockedReason : null,
        hasValidSnapshot,
        cancellable,
        deadlineAt,
        dayN,
        confirmationExpired,
        // W7：只在需人工時回傳執行器寫入的步驟代碼，且必須在白名單內；其他一律 null
        manualStep: data.state === "manual_review" && mods.MANUAL_STEP_CODES.includes(data.manualStep)
          ? data.manualStep : null,
        displayName: nameMap.get(d.id) || "",
        // A5：帳號鎖定狀態不確定（取消失敗後重新鎖定也失敗）
        lockUncertain: data.lockUncertain === true,
        // A6：撤回後補還原連續失敗（帳號可能仍被鎖）
        restoreStuck: data.restoreStuck === true,
      });
    }

    rows.sort((a, b) => {
      const ad = a.deadlineAt;
      const bd = b.deadlineAt;
      if (ad === null && bd === null) return String(a.caseId || "").localeCompare(String(b.caseId || ""));
      if (ad === null) return 1;
      if (bd === null) return -1;
      if (ad !== bd) return ad - bd;
      return String(a.caseId || "").localeCompare(String(b.caseId || ""));
    });

    log.info("[accountDeletionAdmin] list", {
      caller: mods.maskUid(request.auth.uid),
      count: rows.length,
    });
    if (truncated) {
      log.warn("[accountDeletionAdmin] list truncated", { limit: LIST_LIMIT });
    }

    return { action: "list", enabled, truncated, limit: LIST_LIMIT, items: rows };
  }

  return async function handle(request) {
    if (!request || !request.auth) {
      throw new HttpsError("unauthenticated", ERROR_CODES.UNAUTHENTICATED);
    }

    const callerRole = await getCallerRole(request);
    if (!READ_ROLES.includes(callerRole)) {
      throw new HttpsError("permission-denied", ERROR_CODES.ADMIN_ONLY);
    }

    const data = request.data;
    if (data === null || typeof data !== "object" || Array.isArray(data)
      || !ADMIN_ACTIONS.includes(data.action)) {
      throw new HttpsError("invalid-argument", ERROR_CODES.UNKNOWN_ACTION);
    }

    if ((data.action === "confirm" || data.action === "cancel" || data.action === "resume" || data.action === "list")
      && !CONFIRM_ROLES.includes(callerRole)) {
      throw new HttpsError("permission-denied", ERROR_CODES.OWNER_ONLY);
    }
    if (data.action === "confirm" && (typeof data.summaryHash !== "string" || !HASH_RE.test(data.summaryHash))) {
      throw new HttpsError("invalid-argument", ERROR_CODES.SUMMARY_HASH_INVALID);
    }
    // 顧問 §3.1767：三條取消路（執行前、執行中、需人工）都必帶原因代碼，在讀任何文件前檢查
    if (data.action === "cancel" && (typeof data.reasonCode !== "string"
      || !Object.prototype.hasOwnProperty.call(CANCEL_REASON_LABELS, data.reasonCode))) {
      throw new HttpsError("invalid-argument", ERROR_CODES.CANCEL_REASON_INVALID);
    }
    if (data.action === "resume" && (typeof data.reasonCode !== "string"
      || !Object.prototype.hasOwnProperty.call(CANCEL_REASON_LABELS, data.reasonCode))) {
      throw new HttpsError("invalid-argument", ERROR_CODES.RESUME_REASON_INVALID);
    }

    // T5（顧問 §3.1785）：confirm 與 resume 在角色檢查之後、任何讀申請文件與寫入之前，核對賽事庫站長白名單；不快取，每次都讀。
    // cancel、list、dryRun 不加這道檢查。總開關關閉時 resume 的例外路徑一樣會先經過這裡。
    if (data.action === "confirm" || data.action === "resume") {
      await assertOwnerAllowlisted(request, data.action);
    }

    let enabled = null;
    if (data.action !== "cancel") {
      enabled = await readAccountDeletionEnabled(db);
      // 卡 G（顧問 §3.1771）：resume 在總開關關閉時有唯一例外（游標在步驟 ① 且沒有還原快照），要讀到申請文件才能判斷，交給 handleResume
      if (enabled !== true && data.action !== "resume" && data.action !== "list") {
        throw new HttpsError("failed-precondition", ERROR_CODES.ACCOUNT_DELETION_DISABLED);
      }
    }

    if (data.action === "list") {
      return handleList({ request, enabled: enabled === true });
    }

    const caseId = data.caseId;
    if (typeof caseId !== "string" || !CASE_ID_RE.test(caseId)) {
      throw new HttpsError("invalid-argument", ERROR_CODES.INVALID_CASE_ID);
    }

    const requestSnap = await db.collection(ACCOUNT_DELETION_REQUESTS)
      .where("caseId", "==", caseId)
      .limit(2)
      .get();
    const requestDocs = requestSnap && Array.isArray(requestSnap.docs) ? requestSnap.docs : [];
    if (requestDocs.length === 0) {
      throw new HttpsError("not-found", ERROR_CODES.CASE_NOT_FOUND);
    }
    if (requestDocs.length > 1) {
      throw new HttpsError("failed-precondition", ERROR_CODES.CASE_AMBIGUOUS);
    }

    const reqDoc = requestDocs[0];
    const uid = reqDoc.id;
    const reqRef = reqDoc.ref;
    const reqData = reqDoc.data() || {};
    const mods = loadModules();
    const table = loadTable();

    if (mods.isExcludedUid(uid, table)) {
      throw new HttpsError("failed-precondition", ERROR_CODES.RESERVED_ACCOUNT);
    }

    const record = {};
    for (const key of mods.RECORD_KEYS) record[key] = reqData[key];

    const seedCommitment = reqData.seedCommitment;
    if (mods.validateRecord(record) !== null
      || typeof seedCommitment !== "string"
      || !HASH_RE.test(seedCommitment)) {
      throw new HttpsError("failed-precondition", ERROR_CODES.REQUEST_RECORD_INVALID);
    }

    if (data.action === "cancel") {
      return handleCancel({ request, caseId, uid, reqRef, record, mods });
    }
    if (data.action === "resume") {
      return handleResume({ request, caseId, reqRef, record, mods, enabled: enabled === true, seedCommitment });
    }

    const state = record.state;
    if (state === "executing" || (state === "manual_review" && record.manualFrom === "executing")) {
      throw new HttpsError("failed-precondition", ERROR_CODES.DELETION_IN_PROGRESS);
    }
    if (state === "completed" || state === "withdrawn") {
      throw new HttpsError("failed-precondition", ERROR_CODES.REQUEST_CLOSED);
    }

    const targetRole = await getUserRole(uid);
    if (PRIVILEGED_TARGET_ROLES.includes(targetRole)) {
      throw new HttpsError("failed-precondition", ERROR_CODES.TARGET_PRIVILEGED);
    }

    let authUser = null;
    try {
      const auth = getAuth();
      authUser = await auth.getUser(uid);
    } catch (err) {
      if (err && err.code === "auth/user-not-found") {
        authUser = null;
      } else {
        throw new HttpsError("internal", ERROR_CODES.AUTH_LOOKUP_FAILED);
      }
    }
    if (authUser && authUser.customClaims
      && PRIVILEGED_TARGET_ROLES.includes(authUser.customClaims.role)) {
      throw new HttpsError("failed-precondition", ERROR_CODES.TARGET_PRIVILEGED);
    }

    let snapshot;
    try {
      snapshot = await mods.collectDeletionSnapshot({
        db,
        storage: getStorage(),
        FieldPath,
        uid,
        table,
        projectId,
      });
    } catch (err) {
      const errCode = err && err.code !== undefined && err.code !== null ? err.code : null;
      log.error("[accountDeletionAdmin] snapshot failed", {
        caseId,
        locationId: err && err.locationId ? err.locationId : null,
        code: errCode,
      });
      throw new HttpsError("internal", ERROR_CODES.SNAPSHOT_FAILED);
    }

    const configRef = db.collection(ACCOUNT_DELETION_CONFIG_COLLECTION).doc(ACCOUNT_DELETION_CONFIG_DOC);
    // 預覽用這一刻的設定算清空或保留；確認時另在交易內重讀重算，兩邊不同摘要就作廢
    let preview = null;
    if (data.action === "dryRun") {
      try {
        const clearFrom = parseCommentClearFrom(await configRef.get());
        preview = { clearFrom, mode: commentModeFor(clearFrom, now()) };
      } catch (err) {
        const errCode = err && err.code !== undefined && err.code !== null ? err.code : null;
        log.error("[accountDeletionAdmin] comment clear config failed", { caseId, code: errCode });
        throw new HttpsError("internal", ERROR_CODES.COMMENT_CLEAR_CONFIG_INVALID);
      }
    }

    const planFor = (commentMode) => mods.buildDeletionPlan({
      locationTable: table.planTable,
      snapshot: {
        caseId,
        uid,
        counts: snapshot.counts,
        activePenaltyCount: snapshot.activePenaltyCount,
      },
      seedCommitment,
      commentMode,
    });
    const planResult = planFor(preview === null ? undefined : preview.mode);

    if (!planResult || planResult.ok !== true) {
      const reason = planResult && planResult.reason ? planResult.reason : null;
      const detail = planResult && planResult.detail !== undefined ? planResult.detail : null;
      log.error("[accountDeletionAdmin] plan invalid", { caseId, reason, detail });
      throw new HttpsError("internal", ERROR_CODES.PLAN_INVALID);
    }

    const plan = planResult.plan;
    let planDigest = mods.computePlanDigest(plan, hashFn);
    let estimatedWrites = 0;
    for (const step of plan.steps) {
      if (step.type === mods.STEP_TYPES.LOCATION_ACTION && Number.isSafeInteger(step.count)) {
        estimatedWrites += step.count;
      }
    }
    const writeLimitExceeded = estimatedWrites > WRITE_LIMIT;

    let issued = false;
    let notIssuedReason = null;
    let summaryIssuedAtMs = null;
    let summaryExpiresAtMs = null;
    // 有位置筆數到達查詢上限（cappedLocationIds）時筆數只是下限，不簽發摘要，避免站長確認的數字偏低。
    const countCapped = snapshot.cappedLocationIds.length > 0;

    if (data.action === "confirm") {
      const planExecutable = plan.executable === true && !writeLimitExceeded && !countCapped;
      const nowMs = now();
      let confirmed = false;
      let reason = null;
      let errorCode = null;
      try {
        const txResult = await db.runTransaction(async (tx) => {
          const freshSnap = await tx.get(reqRef);
          if (!freshSnap || freshSnap.exists !== true) {
            return { confirmed: false, reason: "request_changed" };
          }
          const fresh = freshSnap.data() || {};
          if (fresh.caseId !== caseId || fresh.seedCommitment !== seedCommitment) {
            return { confirmed: false, reason: "request_changed" };
          }
          const freshRecord = {};
          for (const key of mods.RECORD_KEYS) freshRecord[key] = fresh[key];

          // 清空或保留：同一筆交易讀設定，用同一個開始時間（nowMs）決定
          const configSnap = await tx.get(configRef);
          let clearFrom;
          try {
            clearFrom = parseCommentClearFrom(configSnap);
          } catch (_) {
            return { confirmed: false, errorCode: ERROR_CODES.COMMENT_CLEAR_CONFIG_INVALID };
          }
          const commentMode = commentModeFor(clearFrom, nowMs);
          if (isIosAppCase(fresh) && commentMode !== "clear") {
            return { confirmed: false, errorCode: ERROR_CODES.IOS_CASE_BEFORE_CLEAR_DATE };
          }
          planDigest = mods.computePlanDigest(planFor(commentMode).plan, hashFn);

          const tr = mods.transition({
            record: freshRecord,
            event: {
              type: "owner_confirm",
              confirmedHash: data.summaryHash,
              currentPlanHash: planDigest,
              planExecutable,
            },
            nowMs,
          });
          if (tr.ok !== true) {
            return { confirmed: false, reason: tr.reason };
          }
          if (tr.outcome === "summary_voided_expired" || tr.outcome === "summary_voided_hash_mismatch") {
            tx.update(reqRef, { summaryHash: null, summaryIssuedAt: null });
            return { confirmed: false, reason: tr.outcome };
          }
          if (tr.outcome === "execution_started") {
            const recordUpdate = {};
            for (const key of mods.RECORD_KEYS) recordUpdate[key] = tr.record[key];
            tx.update(reqRef, {
              ...recordUpdate,
              execCursor: "step1_lockout",
              confirmedBy: request.auth.uid,
              commentMode,
              confirmedPlanDigest: planDigest,
              confirmedTableVersion: plan.tableVersion,
              confirmedEstimatedWrites: estimatedWrites,
            });
            return { confirmed: true, reason: null };
          }
          return { confirmed: false, reason: tr.outcome };
        });
        confirmed = !!(txResult && txResult.confirmed === true);
        reason = txResult && txResult.reason !== undefined ? txResult.reason : null;
        errorCode = txResult && txResult.errorCode ? txResult.errorCode : null;
      } catch (err) {
        const errCode = err && err.code !== undefined && err.code !== null ? err.code : null;
        log.error("[accountDeletionAdmin] confirm failed", { caseId, code: errCode });
        throw new HttpsError("internal", ERROR_CODES.CONFIRM_FAILED);
      }

      if (errorCode !== null) {
        log.info("[accountDeletionAdmin] confirm refused", { caseId, code: errorCode });
        throw new HttpsError("failed-precondition", errorCode,
          errorCode === ERROR_CODES.IOS_CASE_BEFORE_CLEAR_DATE
            ? { message: IOS_CASE_BLOCKED_MESSAGE } : undefined);
      }

      log.info("[accountDeletionAdmin] confirm", {
        caseId,
        confirmed,
        reason,
        planExecutable,
        estimatedWrites,
      });

      return {
        caseId,
        action: "confirm",
        confirmed,
        reason,
        state: confirmed ? "executing" : record.state,
        planDigest,
        executable: plan.executable,
        writeLimitExceeded,
        countCapped,
        estimatedWrites,
      };
    }

    const shouldIssue = record.state === "awaiting_confirmation"
      && plan.executable === true
      && !writeLimitExceeded
      && !countCapped;

    if (!shouldIssue) {
      if (record.state !== "awaiting_confirmation") {
        notIssuedReason = "state_not_awaiting_confirmation";
      } else if (plan.executable !== true) {
        notIssuedReason = "plan_not_executable";
      } else if (writeLimitExceeded) {
        notIssuedReason = "write_limit_exceeded";
      } else {
        notIssuedReason = "count_capped";
      }
    } else {
      try {
        const result = await db.runTransaction(async (tx) => {
          const freshSnap = await tx.get(reqRef);
          if (!freshSnap || freshSnap.exists !== true) {
            return { issued: false, reason: "request_changed" };
          }
          const fresh = freshSnap.data() || {};
          if (fresh.caseId !== caseId || fresh.seedCommitment !== seedCommitment) {
            return { issued: false, reason: "request_changed" };
          }
          const freshRecord = {};
          for (const key of mods.RECORD_KEYS) freshRecord[key] = fresh[key];

          const tr = mods.transition({
            record: freshRecord,
            event: { type: "summary_issued", summaryHash: planDigest },
            nowMs: now(),
          });
          if (!tr.ok) {
            return { issued: false, reason: tr.reason };
          }
          tx.update(reqRef, {
            summaryHash: tr.record.summaryHash,
            summaryIssuedAt: tr.record.summaryIssuedAt,
            summary: plan.summary,
            summaryTableVersion: plan.tableVersion,
            summaryEstimatedWrites: estimatedWrites,
          });
          // 到期時間與 confirm 判斷過期同一個來源（state.getDeadlines）
          return {
            issued: true,
            reason: null,
            issuedAtMs: tr.record.summaryIssuedAt,
            expiresAtMs: mods.getDeadlines(tr.record).summaryExpiresAt,
          };
        });

        if (result && result.issued === true) {
          issued = true;
          summaryIssuedAtMs = result.issuedAtMs;
          summaryExpiresAtMs = result.expiresAtMs;
        } else {
          issued = false;
          notIssuedReason = result && result.reason ? result.reason : "request_changed";
        }
      } catch (err) {
        const errCode = err && err.code !== undefined && err.code !== null ? err.code : null;
        log.error("[accountDeletionAdmin] issue failed", { caseId, code: errCode });
        throw new HttpsError("internal", ERROR_CODES.ISSUE_FAILED);
      }
    }

    log.info("[accountDeletionAdmin] dryRun", {
      caseId,
      executable: plan.executable,
      issued,
      estimatedWrites,
      stepCount: plan.steps.length,
      queryCount: snapshot.queryCount,
    });

    return {
      caseId,
      state: record.state,
      tableVersion: plan.tableVersion,
      executable: plan.executable,
      blockingReasons: plan.blockingReasons,
      issued,
      summaryHash: issued ? planDigest : null,
      // 清空留言（§3.2231）：後台顯示清空或保留、筆數、不可復原；fromIosApp 顯示來源
      commentClear: {
        mode: preview.mode,
        clearFrom: preview.clearFrom,
        count: (snapshot.counts["main.comments.author"] || 0) + (snapshot.counts["main.replies.author"] || 0),
        irreversible: preview.mode === "clear",
        notice: preview.clearFrom === null ? COMMENT_CLEAR_DATE_UNSET_NOTICE : null,
      },
      fromIosApp: isIosAppCase(reqData),
      iosBlocked: isIosAppCase(reqData) && preview.mode !== "clear",
      // 伺服器時間（epoch 毫秒，§3.1827 題 1）：只在回應、不進摘要雜湊；未簽發為 null
      summaryIssuedAtMs: issued ? summaryIssuedAtMs : null,
      summaryExpiresAtMs: issued ? summaryExpiresAtMs : null,
      planDigest,
      notIssuedReason: issued ? null : notIssuedReason,
      estimatedWrites,
      writeLimit: WRITE_LIMIT,
      writeLimitExceeded,
      summary: plan.summary,
      // 站長確認畫面四個計數（§3.1818 第 2 項、§3.1821）：只有數字；不進摘要雜湊
      reviewCounts: snapshot.reviewCounts,
      scanLocationIds: snapshot.scanLocationIds,
      uncountedLocationIds: snapshot.uncountedLocationIds,
      delegatedLocationIds: snapshot.delegatedLocationIds,
      cappedLocationIds: snapshot.cappedLocationIds,
    };
  };
}

module.exports = {
  ACCOUNT_DELETION_ADMIN_OPTIONS,
  WRITE_LIMIT,
  CP_DATABASE_ID,
  OWNER_ALLOWLIST_COLLECTION,
  OWNER_ALLOWLIST_DOC,
  ADMIN_ACTIONS,
  READ_ROLES,
  CONFIRM_ROLES,
  PRIVILEGED_TARGET_ROLES,
  ERROR_CODES,
  CANCEL_REASON_LABELS,
  CANCEL_LEASE_GRACE_MS,
  sha256Hex,
  LIST_LIMIT,
  LIST_OPEN_STATES,
  LIST_ROW_KEYS,
  computeCancellable,
  createAccountDeletionAdminHandler,
};
