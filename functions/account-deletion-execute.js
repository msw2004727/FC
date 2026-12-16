"use strict";

/**
 * 刪除帳號執行步驟 ①②（W4）：登入鎖定，之後等滿 65 分鐘讓舊 ID token 失效。由 accountDeletionTick 逐輪呼叫。
 */

const EXEC_CURSORS = Object.freeze({
  STEP1_LOCKOUT: "step1_lockout",
  STEP2_WAIT: "step2_wait",
  STEP3_READY: "step3_ready",
});

// W7（顧問 §3.1773 第 3 點）：需人工時寫進申請文件的失敗步驟代碼；只記代碼，不記個資或錯誤原文。不在清單內一律記 "unknown"。
// 步驟 ③ 以後的執行步驟順序（設計書 3.2 的 ③～⑩；殘留掃描在 Auth 之前）。定義在這裡、由 account-deletion-phases 引用，
// 因為本檔頂層不得 require 任何模組（冷啟動測試釘住）。
const EXEC_STEPS = Object.freeze([
  "cancel_future",
  "transfer_ownership",
  "cp_removal",
  "deidentify",
  "delete_in_shared",
  "delete_uid_keyed",
  "delete_user_subcollections",
  "delete_user_doc",
  "storage",
  "recompute",
  "residual_scan",
  "auth",
]);

const MANUAL_STEP_CODES = Object.freeze([
  "step1_lockout",
  "step2_wait",
  "cursor",
  // A1（顧問 §3.1856）：步驟 ② 轉 ③ 前、第一次跑步驟 ③ 前重查帳號停用狀態失敗
  "auth_recheck",
  ...EXEC_STEPS,
  "finalize",
  "unknown",
]);

// 與 account-deletion-plan 的位置 id 格式相同（本檔頂層不 require 其他模組，冷啟動測試釘住，故另寫一份並以測試核對一致）
const MANUAL_LOCATION_RE = /^[a-z0-9][a-z0-9_.-]{0,99}$/;

function toManualStepCode(step) {
  return MANUAL_STEP_CODES.includes(step) ? step : "unknown";
}

// 賽事庫自清路徑與 Callable 也依賴這個值（Callable 不查撤銷，靠 ID token 60 分到期），不得調低（顧問 §3.1843）
const TOKEN_DRAIN_MS = 65 * 60 * 1000;
const EXEC_LEASE_MS = 5 * 60 * 1000;
const OWNER_CANCEL_LEASE_HOLDER = "owner_cancel";
// A1（顧問 §3.1856）：站長取消取了租約、還原做到一半就中斷（租約過期、持有者仍是站長取消）時寫進 cancelBlockedReason 的代碼
const CANCEL_INTERRUPTED_CODE = "cancel_interrupted";
// A6（顧問 §3.1856）：撤回與執行器賽跑後的補還原失敗，排程每輪重試；連續失敗這麼多次就標 restoreStuck 進後台人工清單（之後仍每輪重試）
const RESTORE_MAX_FAILS = 3;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidRestoreSnapshot(snapshot) {
  if (!isPlainObject(snapshot) || snapshot.version !== 1) return false;
  if (typeof snapshot.authExists !== "boolean") return false;
  if (snapshot.authExists) {
    if (typeof snapshot.disabled !== "boolean") return false;
    if (snapshot.customClaims !== null && !isPlainObject(snapshot.customClaims)) return false;
  } else if (snapshot.disabled !== null || snapshot.customClaims !== null) {
    return false;
  }
  if (typeof snapshot.grantsExists !== "boolean") return false;
  if (snapshot.grantsExists) {
    if (!isPlainObject(snapshot.grantsData)) return false;
  } else if (snapshot.grantsData !== null) {
    return false;
  }
  return true;
}

const LATE_RESTORE_STATES = Object.freeze([
  "withdrawn",
  "cooling_off",
  "pending_duties",
  "awaiting_confirmation",
]);

function isLateRestoreState(data) {
  if (!data || typeof data !== "object") return false;
  if (LATE_RESTORE_STATES.includes(data.state)) return true;
  return data.state === "manual_review" && data.manualFrom === "pending_duties";
}

const EXEC_OUTCOMES = Object.freeze({
  LOCKOUT_DONE: "lockout_done",
  WAITING: "waiting",
  DRAINED: "drained",
  ALREADY_READY: "already_ready",
  LEASED: "leased",
  RACED: "raced",
  FAILED: "failed",
  PHASES_DONE: "phases_done",
  PHASE_PROGRESS: "phase_progress",
  COMPLETED: "completed",
});

let lazyModules = null;

function loadModules() {
  if (lazyModules !== null) return lazyModules;
  const state = require("./account-deletion-state");
  const stats = require("./user-attendance-stats");
  lazyModules = {
    RECORD_KEYS: state.RECORD_KEYS,
    transition: state.transition,
    STATS_QUEUE_COLLECTION: stats.QUEUE_COLLECTION,
    STATS_SUMMARY_COLLECTION: stats.SUMMARY_COLLECTION,
    STATS_HOLD_FIELD: stats.ACCOUNT_DELETION_HOLD_FIELD,
    enqueueUserAttendanceStats: stats.enqueueUserAttendanceStats,
  };
  return lazyModules;
}

function isNonNegativeSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function getErrorCode(error) {
  if (error && error.code !== undefined) return error.code;
  return null;
}

function getAuthErrorCode(error) {
  if (error && error.code !== undefined) return error.code;
  if (error && error.errorInfo && error.errorInfo.code !== undefined) {
    return error.errorInfo.code;
  }
  return null;
}

function isUserNotFound(error) {
  return getAuthErrorCode(error) === "auth/user-not-found";
}

function createAccountDeletionExecutor(deps = {}) {
  for (const key of ["db", "authAdmin", "FieldValue", "logger", "now"]) {
    if (!deps[key]) {
      throw new TypeError(`createAccountDeletionExecutor: missing ${key}`);
    }
  }

  const db = deps.db;
  const authAdmin = deps.authAdmin;
  const FieldValue = deps.FieldValue;
  const logger = deps.logger;
  const now = deps.now;

  async function captureRestoreSnapshot(uid, nowMs) {
    let authExists;
    let disabled;
    let customClaims;
    try {
      const user = await authAdmin.getUser(uid);
      authExists = true;
      disabled = user.disabled === true;
      customClaims = (user.customClaims && typeof user.customClaims === "object")
        ? { ...user.customClaims }
        : null;
    } catch (error) {
      if (isUserNotFound(error)) {
        authExists = false;
        disabled = null;
        customClaims = null;
      } else {
        return { ok: false, code: getErrorCode(error) };
      }
    }

    let grantsExists;
    let grantsData;
    try {
      const snap = await db.collection("userPermissionGrants").doc(uid).get();
      grantsExists = snap.exists === true;
      grantsData = grantsExists ? (snap.data() || {}) : null;
    } catch (error) {
      return { ok: false, code: getErrorCode(error) };
    }

    return {
      ok: true,
      snapshot: {
        version: 1,
        capturedAt: nowMs,
        authExists,
        disabled,
        customClaims,
        grantsExists,
        grantsData,
      },
    };
  }

  async function performLockout(uid) {
    const authSteps = [
      () => authAdmin.updateUser(uid, { disabled: true }),
      () => authAdmin.setCustomUserClaims(uid, null),
      () => authAdmin.revokeRefreshTokens(uid),
    ];

    for (const step of authSteps) {
      try {
        await step();
      } catch (error) {
        if (isUserNotFound(error)) break;
        return { ok: false, step: "step1_lockout", code: getErrorCode(error) };
      }
    }

    try {
      await db.collection("userPermissionGrants").doc(uid).delete();
    } catch (error) {
      return { ok: false, step: "step1_lockout", code: getErrorCode(error) };
    }

    try {
      const userRef = db.collection("users").doc(uid);
      const snap = await userRef.get();
      if (snap && snap.exists === true) {
        await userRef.update({ accountDeletionExecuting: true });
      }
    } catch (error) {
      return { ok: false, step: "step1_lockout", code: getErrorCode(error) };
    }

    // 卡 C（顧問 §3.1764）：統計佇列封鎖標記在步驟 ① 設上（步驟 ③ 才開始改資料，中間至少 65 分鐘）；merge 寫入，重跑冪等。
    try {
      const mods = loadModules();
      await db.collection(mods.STATS_QUEUE_COLLECTION).doc(uid)
        .set({ [mods.STATS_HOLD_FIELD]: true }, { merge: true });
    } catch (error) {
      return { ok: false, step: "step1_lockout", code: getErrorCode(error) };
    }

    return { ok: true };
  }

  // A1：帳號是否仍在鎖定狀態（Auth 停用；帳號不存在也算）。讀取失敗回 ok: false，由呼叫端轉人工。
  async function readAuthLocked(uid) {
    try {
      const user = await authAdmin.getUser(uid);
      return { ok: true, locked: user.disabled === true };
    } catch (error) {
      if (isUserNotFound(error)) return { ok: true, locked: true };
      return { ok: false, code: getErrorCode(error) };
    }
  }

  // A1：持有自己租約時把游標改寫回步驟 ② 等待（重新鎖定後要再等滿 65 分鐘讓舊 token 失效）
  async function resetDrainAfterRelock(ref, myLease, expectCursor, nowMs) {
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap || snap.exists !== true) return false;
      const fresh = snap.data() || {};
      if (fresh.state !== "executing" || fresh.leaseUntil !== myLease
        || (fresh.execCursor || EXEC_CURSORS.STEP1_LOCKOUT) !== expectCursor) return false;
      tx.update(ref, {
        execCursor: EXEC_CURSORS.STEP2_WAIT,
        lockoutDoneAt: nowMs,
        drainedAt: FieldValue.delete(),
        leaseUntil: FieldValue.delete(),
        lockUncertain: FieldValue.delete(),
      });
      return true;
    });
  }

  // A1：重查帳號鎖定（步驟 ② 轉 ③ 前、第一次跑步驟 ③ 前）。
  // 回傳 { proceed: true } 表示確定仍鎖定、可往下；否則回傳本輪的結果（已轉人工或已重新鎖定並重設等待）。
  async function recheckLockBeforeStep3(ref, nowMs, caseId, myLease, expectCursor) {
    const check = await readAuthLocked(ref.id);
    if (check.ok !== true) {
      return { outcome: await markFailed(ref, nowMs, "auth_recheck", check.code, caseId) };
    }
    if (check.locked) return { proceed: true };
    logger.error("[accountDeletionExecute] account unlocked before step3", { caseId, cursor: expectCursor });
    const lockout = await performLockout(ref.id);
    if (lockout.ok !== true) {
      return {
        outcome: await markFailed(ref, nowMs, "auth_recheck", lockout.code, caseId, undefined, undefined,
          { lockUncertain: true }),
      };
    }
    try {
      const reset = await resetDrainAfterRelock(ref, myLease, expectCursor, nowMs);
      return { outcome: reset ? EXEC_OUTCOMES.LOCKOUT_DONE : EXEC_OUTCOMES.RACED };
    } catch (error) {
      return { outcome: await markFailed(ref, nowMs, "auth_recheck", getErrorCode(error), caseId) };
    }
  }

  // A1：站長取消中斷 → 交易 A 已轉需人工並取得租約；這裡重新鎖定帳號，鎖不回就加寫 lockUncertain
  // skipRelock：步驟 ① 沒有快照（沒有任何可還原的東西被還原過）→ 不鎖定，只轉人工並釋放租約
  async function relockAfterCancelInterrupted(ref, nowMs, caseId, myLease, { skipRelock = false } = {}) {
    let relocked = true;
    if (!skipRelock) {
      const lockout = await performLockout(ref.id);
      relocked = lockout.ok === true;
    }
    logger.error("[accountDeletionExecute] cancel interrupted", { caseId, relocked, skipRelock });
    try {
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap || snap.exists !== true) return;
        const fresh = snap.data() || {};
        if (fresh.leaseUntil !== myLease) return;
        tx.update(ref, {
          leaseUntil: FieldValue.delete(),
          lockUncertain: relocked ? FieldValue.delete() : true,
        });
      });
    } catch (error) {
      logger.error("[accountDeletionExecute] cancel interrupted release failed", {
        caseId,
        code: getErrorCode(error),
      });
    }
    return EXEC_OUTCOMES.FAILED;
  }

  // 回傳是否還原成功。clearPending：申請已是 withdrawn 時一併清 accountDeletionPending（A14；重新申請進冷靜期時不能清）
  async function restoreAfterCancel(uid, snapshot, caseId, nowMs, { clearPending = false } = {}) {
    if (snapshot === null || snapshot === undefined) {
      logger.error("[accountDeletionExecute] late lockout restore failed", {
        caseId,
        code: "snapshot_invalid",
      });
      return false;
    }
    try {
      const grantsRef = db.collection("userPermissionGrants").doc(uid);
      if (snapshot.grantsExists) {
        await grantsRef.set(snapshot.grantsData);
      } else {
        await grantsRef.delete();
      }

      if (snapshot.authExists) {
        try {
          await authAdmin.setCustomUserClaims(uid, snapshot.customClaims);
        } catch (error) {
          if (!isUserNotFound(error)) throw error;
        }
        try {
          await authAdmin.updateUser(uid, { disabled: snapshot.disabled });
        } catch (error) {
          if (!isUserNotFound(error)) throw error;
        }
      }

      const userRef = db.collection("users").doc(uid);
      const userSnap = await userRef.get();
      if (userSnap && userSnap.exists === true) {
        const flagUpdates = { accountDeletionExecuting: FieldValue.delete() };
        if (clearPending) flagUpdates.accountDeletionPending = FieldValue.delete();
        await userRef.update(flagUpdates);
      }

      const mods = loadModules();
      await db.collection(mods.STATS_QUEUE_COLLECTION).doc(uid)
        .set({ [mods.STATS_HOLD_FIELD]: FieldValue.delete() }, { merge: true });
      await mods.enqueueUserAttendanceStats({
        db,
        FieldValue,
        uids: [uid],
        reason: "account_deletion_cancelled",
      });
    } catch (error) {
      logger.error("[accountDeletionExecute] late lockout restore failed", {
        caseId,
        code: getErrorCode(error),
      });
      return false;
    }
    logger.warn("[accountDeletionExecute] late lockout restored", { caseId });
    return true;
  }

  // A6：補還原失敗 → 在申請文件記 restorePending（含要用的快照），失敗次數累計，達上限加 restoreStuck。
  // 只在申請仍是撤回／執行前狀態時寫（已重新進入執行就不得再還原）。
  async function markRestorePending(ref, snapshot, caseId) {
    try {
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap || snap.exists !== true) return;
        const fresh = snap.data() || {};
        if (!isLateRestoreState(fresh)) return;
        const count = (isNonNegativeSafeInteger(fresh.restoreFailCount) ? fresh.restoreFailCount : 0) + 1;
        const updates = {
          restorePending: true,
          restorePendingSnapshot: isValidRestoreSnapshot(snapshot) ? snapshot : null,
          restoreFailCount: count,
        };
        if (count >= RESTORE_MAX_FAILS) updates.restoreStuck = true;
        tx.update(ref, updates);
      });
    } catch (error) {
      logger.error("[accountDeletionExecute] restore pending mark failed", {
        caseId,
        code: getErrorCode(error),
      });
    }
  }

  async function restoreOrMarkPending(ref, snapshot, caseId, nowMs, state) {
    const ok = await restoreAfterCancel(ref.id, snapshot, caseId, nowMs, { clearPending: state === "withdrawn" });
    if (!ok) await markRestorePending(ref, snapshot, caseId);
    return ok;
  }

  // A6：排程每輪對 restorePending 的申請重試補還原（含清 users 旗標）
  async function retryRestorePending(ref) {
    let read;
    try {
      const snap = await ref.get();
      read = snap && snap.exists === true ? (snap.data() || {}) : null;
    } catch (error) {
      logger.error("[accountDeletionExecute] restore retry failed", { caseId: null, code: getErrorCode(error) });
      return "failed";
    }
    if (!read || read.restorePending !== true) return "skipped";
    const caseId = read.caseId !== undefined ? read.caseId : null;
    if (!isLateRestoreState(read)) {
      // 已重新進入執行（或完成）：不得再還原，舊旗標作廢
      try {
        await db.runTransaction(async (tx) => {
          const snap = await tx.get(ref);
          if (!snap || snap.exists !== true) return;
          const fresh = snap.data() || {};
          if (fresh.restorePending !== true || isLateRestoreState(fresh)) return;
          tx.update(ref, restorePendingClearUpdates());
        });
      } catch (error) {
        logger.error("[accountDeletionExecute] restore retry failed", { caseId, code: getErrorCode(error) });
      }
      return "obsolete";
    }
    const snapshot = isValidRestoreSnapshot(read.restorePendingSnapshot) ? read.restorePendingSnapshot : null;
    const ok = await restoreAfterCancel(ref.id, snapshot, caseId, Number(now()), { clearPending: read.state === "withdrawn" });
    if (!ok) {
      await markRestorePending(ref, snapshot, caseId);
      return "failed";
    }
    try {
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap || snap.exists !== true) return;
        const fresh = snap.data() || {};
        if (fresh.restorePending !== true) return;
        tx.update(ref, restorePendingClearUpdates());
      });
    } catch (error) {
      logger.error("[accountDeletionExecute] restore retry failed", { caseId, code: getErrorCode(error) });
      return "failed";
    }
    return "restored";
  }

  function restorePendingClearUpdates() {
    return {
      restorePending: FieldValue.delete(),
      restorePendingSnapshot: FieldValue.delete(),
      restoreFailCount: FieldValue.delete(),
      restoreStuck: FieldValue.delete(),
    };
  }

  async function markFailed(ref, nowMs, step, code, caseId, lateRestoreSnapshot, failedLocation, extraUpdates) {
    // W7-5e：位置代碼只收位置 id 格式（不含個資）；不符或沒有就刪掉舊值，避免殘留上一次的位置
    const manualLocation = typeof failedLocation === "string" && MANUAL_LOCATION_RE.test(failedLocation)
      ? failedLocation : null;
    logger.error("[accountDeletionExecute] step failed", { caseId, step, code, location: manualLocation });
    let shouldRestore = false;
    let lateState = null;
    try {
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap || snap.exists !== true) return;
        const data = snap.data() || {};
        if (isLateRestoreState(data)) {
          shouldRestore = true;
          lateState = data.state;
          return;
        }
        if (data.state !== "executing") return;
        const mods = loadModules();
        const record = {};
        for (const key of mods.RECORD_KEYS) record[key] = data[key];
        const tr = mods.transition({
          record,
          event: { type: "step_failed" },
          nowMs,
        });
        if (tr.ok !== true) return;
        const updates = {};
        for (const key of mods.RECORD_KEYS) updates[key] = tr.record[key];
        updates.leaseUntil = FieldValue.delete();
        updates.manualStep = toManualStepCode(step);
        updates.manualLocation = manualLocation || FieldValue.delete();
        if (extraUpdates) Object.assign(updates, extraUpdates);
        tx.update(ref, updates);
      });
    } catch (error) {
      logger.error("[accountDeletionExecute] mark failed", {
        caseId,
        code: getErrorCode(error),
      });
    }
    if (shouldRestore && lateRestoreSnapshot !== undefined) {
      await restoreOrMarkPending(ref, lateRestoreSnapshot, caseId, nowMs, lateState);
    }
    return EXEC_OUTCOMES.FAILED;
  }

  async function executeOne(ref) {
    let nowMs = 0;
    let caseId = null;
    let effectiveRestore;

    try {
      nowMs = Number(now());
    } catch (error) {
      logger.error("[accountDeletionExecute] step failed", {
        caseId: null,
        step: "step1_lockout",
        code: getErrorCode(error),
      });
      return EXEC_OUTCOMES.FAILED;
    }

    try {
      let txAResult;
      try {
        txAResult = await db.runTransaction(async (tx) => {
          const snap = await tx.get(ref);
          if (!snap || snap.exists !== true) return { outcome: EXEC_OUTCOMES.RACED };

          const data = snap.data() || {};
          if (data.state !== "executing") return { outcome: EXEC_OUTCOMES.RACED };

          const docCaseId = data.caseId !== undefined ? data.caseId : null;
          const cursor = data.execCursor || EXEC_CURSORS.STEP1_LOCKOUT;
          const validCursors = [
            EXEC_CURSORS.STEP1_LOCKOUT,
            EXEC_CURSORS.STEP2_WAIT,
            EXEC_CURSORS.STEP3_READY,
          ];

          if (!validCursors.includes(cursor)) {
            return { failedStep: "cursor", caseId: docCaseId };
          }

          // A1（顧問 §3.1856）：站長取消取了租約後中斷（還原可能已做一半、帳號可能已解鎖）。
          // 租約過期後不得照常推進：轉需人工（cancel_interrupted），同時取租約，交易外重新鎖定帳號。
          if ((cursor === EXEC_CURSORS.STEP1_LOCKOUT || cursor === EXEC_CURSORS.STEP2_WAIT)
            && data.leaseHolder === OWNER_CANCEL_LEASE_HOLDER
            && !(Number.isSafeInteger(data.leaseUntil) && data.leaseUntil > nowMs)) {
            const mods = loadModules();
            const record = {};
            for (const key of mods.RECORD_KEYS) record[key] = data[key];
            const tr = mods.transition({ record, event: { type: "step_failed" }, nowMs });
            if (tr.ok !== true) return { failedStep: cursor, caseId: docCaseId };
            const leaseUntil = nowMs + EXEC_LEASE_MS;
            const updates = {};
            for (const key of mods.RECORD_KEYS) updates[key] = tr.record[key];
            updates.manualStep = toManualStepCode(cursor);
            updates.manualLocation = FieldValue.delete();
            updates.cancelBlockedReason = CANCEL_INTERRUPTED_CODE;
            updates.leaseUntil = leaseUntil;
            updates.leaseHolder = FieldValue.delete();
            tx.update(ref, updates);
            // 顧問 §3.1903 P1：步驟 ① 且沒有快照 → 中斷的取消什麼都沒還原過，不得在這裡做鎖定（等同越權跑步驟 ①）
            const skipRelock = cursor === EXEC_CURSORS.STEP1_LOCKOUT && data.lockoutRestore === undefined;
            return { cancelInterrupted: true, caseId: docCaseId, leaseUntil, skipRelock };
          }

          if (cursor === EXEC_CURSORS.STEP3_READY) {
            if (deps.phaseHandlers === undefined) {
              return { outcome: EXEC_OUTCOMES.ALREADY_READY, caseId: docCaseId };
            }
            if (Number.isSafeInteger(data.leaseUntil) && data.leaseUntil > nowMs) {
              return { outcome: EXEC_OUTCOMES.LEASED, caseId: docCaseId };
            }
            const leaseUntil = nowMs + EXEC_LEASE_MS;
            tx.update(ref, { leaseUntil });
            return {
              doPhases: true,
              caseId: docCaseId,
              leaseUntil,
              needAuthCheck: !isNonNegativeSafeInteger(data.step3AuthCheckedAt),
            };
          }

          if (cursor === EXEC_CURSORS.STEP2_WAIT) {
            // 卡 A：站長取消持有租約期間不推進游標（與取消互斥）
            if (Number.isSafeInteger(data.leaseUntil) && data.leaseUntil > nowMs) {
              return { outcome: EXEC_OUTCOMES.LEASED, caseId: docCaseId };
            }
            if (!isNonNegativeSafeInteger(data.lockoutDoneAt)) {
              return { failedStep: "step2_wait", caseId: docCaseId };
            }
            if (nowMs - data.lockoutDoneAt >= TOKEN_DRAIN_MS) {
              // A1：轉步驟 ③ 前先在交易外重查帳號仍停用；先取租約，重查後才推進游標
              const leaseUntil = nowMs + EXEC_LEASE_MS;
              tx.update(ref, { leaseUntil });
              return { checkDrain: true, caseId: docCaseId, leaseUntil };
            }
            return { outcome: EXEC_OUTCOMES.WAITING, caseId: docCaseId };
          }

          if (Number.isSafeInteger(data.leaseUntil) && data.leaseUntil > nowMs) {
            return { outcome: EXEC_OUTCOMES.LEASED, caseId: docCaseId };
          }

          const updates = { leaseUntil: nowMs + EXEC_LEASE_MS };
          if (!isNonNegativeSafeInteger(data.pitrAnchorAt)) {
            updates.pitrAnchorAt = nowMs;
          }
          tx.update(ref, updates);
          return { doLockout: true, caseId: docCaseId, leaseUntil: updates.leaseUntil };
        });
      } catch (error) {
        // 交易 A 只讀游標、取租約，還沒做任何鎖定動作：不轉需人工，下一輪排程重試（Opus 審 P3）
        logger.error("[accountDeletionExecute] step failed", { caseId, step: "lease", code: getErrorCode(error) });
        return EXEC_OUTCOMES.FAILED;
      }

      if (txAResult && txAResult.outcome) return txAResult.outcome;
      if (txAResult && txAResult.caseId !== undefined) caseId = txAResult.caseId;
      if (txAResult && txAResult.failedStep) {
        return await markFailed(ref, nowMs, txAResult.failedStep, null, caseId);
      }

      if (txAResult && txAResult.cancelInterrupted === true) {
        return await relockAfterCancelInterrupted(ref, nowMs, caseId, txAResult.leaseUntil,
          { skipRelock: txAResult.skipRelock === true });
      }

      if (txAResult && txAResult.checkDrain === true) {
        const myLease = txAResult.leaseUntil;
        const recheck = await recheckLockBeforeStep3(ref, nowMs, caseId, myLease, EXEC_CURSORS.STEP2_WAIT);
        if (recheck.proceed !== true) return recheck.outcome;
        try {
          return await db.runTransaction(async (tx) => {
            const snap = await tx.get(ref);
            if (!snap || snap.exists !== true) return EXEC_OUTCOMES.RACED;
            const fresh = snap.data() || {};
            if (fresh.state !== "executing" || fresh.leaseUntil !== myLease
              || (fresh.execCursor || EXEC_CURSORS.STEP1_LOCKOUT) !== EXEC_CURSORS.STEP2_WAIT) {
              return EXEC_OUTCOMES.RACED;
            }
            tx.update(ref, {
              execCursor: EXEC_CURSORS.STEP3_READY,
              drainedAt: nowMs,
              leaseUntil: FieldValue.delete(),
              lockUncertain: FieldValue.delete(),
            });
            return EXEC_OUTCOMES.DRAINED;
          });
        } catch (error) {
          // 只差推進游標：不轉需人工，租約過期後下一輪重查重推
          logger.error("[accountDeletionExecute] step failed", { caseId, step: "drain", code: getErrorCode(error) });
          return EXEC_OUTCOMES.FAILED;
        }
      }

      if (txAResult && txAResult.doPhases === true) {
        const myLease = txAResult.leaseUntil;
        if (txAResult.needAuthCheck === true) {
          const recheck = await recheckLockBeforeStep3(ref, nowMs, caseId, myLease, EXEC_CURSORS.STEP3_READY);
          if (recheck.proceed !== true) return recheck.outcome;
          try {
            const marked = await db.runTransaction(async (tx) => {
              const snap = await tx.get(ref);
              if (!snap || snap.exists !== true) return false;
              const fresh = snap.data() || {};
              if (fresh.state !== "executing" || fresh.leaseUntil !== myLease) return false;
              tx.update(ref, { step3AuthCheckedAt: nowMs, lockUncertain: FieldValue.delete() });
              return true;
            });
            if (!marked) return EXEC_OUTCOMES.RACED;
          } catch (error) {
            logger.error("[accountDeletionExecute] step failed", { caseId, step: "auth_recheck_mark", code: getErrorCode(error) });
            return EXEC_OUTCOMES.FAILED;
          }
        }
        let phaseResult;
        try {
          const loadTable = deps.loadTable || require("./account-deletion-locations").loadLocationTable;
          const { createPhaseRunner } = require("./account-deletion-phases");
          const runner = createPhaseRunner({
            db,
            FieldValue,
            logger,
            now,
            table: loadTable(),
            handlers: deps.phaseHandlers,
          });
          phaseResult = await runner({
            ref,
            uid: ref.id,
            caseId,
            myLease,
            startedAtMs: nowMs,
          });
        } catch (error) {
          phaseResult = { outcome: "failed", failedStep: "unknown", code: getErrorCode(error) };
        }

        if (!phaseResult || phaseResult.outcome === "failed") {
          const failedStep = phaseResult && phaseResult.failedStep ? phaseResult.failedStep : "unknown";
          const failedCode = phaseResult ? phaseResult.code : null;
          const failedLocation = phaseResult ? phaseResult.failedLocation : null;
          return await markFailed(ref, nowMs, failedStep, failedCode, caseId, undefined, failedLocation);
        }

        let finalOutcome;
        if (phaseResult.outcome === "phases_done") {
          if (typeof deps.completionFinalizer === "function") {
            let fin;
            try {
              fin = await deps.completionFinalizer({ ref, uid: ref.id, caseId, myLease });
            } catch (error) {
              return await markFailed(ref, nowMs, "finalize", getErrorCode(error), caseId);
            }
            if (fin && fin.outcome === "completed") {
              logger.info("[accountDeletionExecute] completed", { caseId });
              return EXEC_OUTCOMES.COMPLETED;
            }
            if (fin && fin.outcome === "raced") {
              finalOutcome = EXEC_OUTCOMES.RACED;
            } else {
              return await markFailed(ref, nowMs, "finalize", null, caseId);
            }
          } else {
            finalOutcome = EXEC_OUTCOMES.PHASES_DONE;
          }
        } else if (
          phaseResult.outcome === "round_budget" ||
          phaseResult.outcome === "location_partial"
        ) {
          finalOutcome = EXEC_OUTCOMES.PHASE_PROGRESS;
        } else if (phaseResult.outcome === "raced") {
          finalOutcome = EXEC_OUTCOMES.RACED;
        } else {
          return await markFailed(ref, nowMs, "unknown", null, caseId);
        }

        try {
          await db.runTransaction(async (tx) => {
            const snap = await tx.get(ref);
            if (!snap || snap.exists !== true) return;
            const fresh = snap.data() || {};
            if (fresh.leaseUntil !== myLease) return;
            tx.update(ref, { leaseUntil: FieldValue.delete() });
          });
        } catch (error) {
          logger.warn("[accountDeletionExecute] release lease failed", {
            caseId,
            code: getErrorCode(error),
          });
        }

        return finalOutcome;
      }

      if (!txAResult || txAResult.doLockout !== true) {
        return EXEC_OUTCOMES.RACED;
      }

      const myLease = txAResult.leaseUntil;

      const captured = await captureRestoreSnapshot(ref.id, nowMs);
      if (captured.ok !== true) {
        return await markFailed(ref, nowMs, "step1_lockout", captured.code, caseId);
      }

      let snapshotResult;
      try {
        snapshotResult = await db.runTransaction(async (tx) => {
          const snap = await tx.get(ref);
          if (!snap || snap.exists !== true) {
            return { outcome: EXEC_OUTCOMES.RACED };
          }
          const fresh = snap.data() || {};
          if (fresh.state !== "executing") {
            return { outcome: EXEC_OUTCOMES.RACED };
          }
          const freshCursor = fresh.execCursor || EXEC_CURSORS.STEP1_LOCKOUT;
          if (freshCursor !== EXEC_CURSORS.STEP1_LOCKOUT || fresh.leaseUntil !== myLease) {
            return { outcome: EXEC_OUTCOMES.RACED };
          }
          let snapshotEffectiveRestore;
          if (fresh.lockoutRestore === undefined) {
            tx.update(ref, { lockoutRestore: captured.snapshot });
            snapshotEffectiveRestore = captured.snapshot;
          } else {
            snapshotEffectiveRestore = isValidRestoreSnapshot(fresh.lockoutRestore)
              ? fresh.lockoutRestore
              : null;
          }
          return { ok: true, effectiveRestore: snapshotEffectiveRestore };
        });
      } catch (error) {
        return await markFailed(ref, nowMs, "step1_lockout", getErrorCode(error), caseId);
      }
      if (!snapshotResult || snapshotResult.outcome === EXEC_OUTCOMES.RACED) {
        return EXEC_OUTCOMES.RACED;
      }
      effectiveRestore = snapshotResult.effectiveRestore;

      const lockout = await performLockout(ref.id);
      if (lockout.ok !== true) {
        return await markFailed(ref, nowMs, lockout.step, lockout.code, caseId, effectiveRestore);
      }

      let txBResult;
      try {
        txBResult = await db.runTransaction(async (tx) => {
          const snap = await tx.get(ref);
          if (!snap || snap.exists !== true) return { outcome: EXEC_OUTCOMES.RACED };

          const fresh = snap.data() || {};
          const freshCaseId = fresh.caseId !== undefined ? fresh.caseId : caseId;
          if (isLateRestoreState(fresh)) {
            return { outcome: EXEC_OUTCOMES.RACED, caseId: freshCaseId, lateRestore: true, lateState: fresh.state };
          }
          if (fresh.state !== "executing") return { outcome: EXEC_OUTCOMES.RACED };

          const freshCursor = fresh.execCursor || EXEC_CURSORS.STEP1_LOCKOUT;
          if (freshCursor !== EXEC_CURSORS.STEP1_LOCKOUT || fresh.leaseUntil !== myLease) {
            return { outcome: EXEC_OUTCOMES.RACED, caseId: freshCaseId };
          }

          tx.update(ref, {
            execCursor: EXEC_CURSORS.STEP2_WAIT,
            lockoutDoneAt: nowMs,
            leaseUntil: FieldValue.delete(),
            lockUncertain: FieldValue.delete(),
          });
          return { outcome: EXEC_OUTCOMES.LOCKOUT_DONE, caseId: freshCaseId };
        });
      } catch (error) {
        return await markFailed(ref, nowMs, "step1_lockout", getErrorCode(error), caseId, effectiveRestore);
      }

      if (txBResult && txBResult.caseId !== undefined) caseId = txBResult.caseId;
      if (txBResult && txBResult.lateRestore === true) {
        await restoreOrMarkPending(ref, effectiveRestore, caseId, nowMs, txBResult.lateState);
        return EXEC_OUTCOMES.RACED;
      }
      if (txBResult && txBResult.outcome === EXEC_OUTCOMES.LOCKOUT_DONE) {
        logger.info("[accountDeletionExecute] lockout done", { caseId });
        return EXEC_OUTCOMES.LOCKOUT_DONE;
      }
      return EXEC_OUTCOMES.RACED;
    } catch (error) {
      return await markFailed(ref, nowMs, "step1_lockout", getErrorCode(error), caseId, effectiveRestore);
    }
  }

  executeOne.retryRestorePending = retryRestorePending;
  return executeOne;
}

/**
 * 卡 C：刪除完成時清統計（供 W7 接線）。兩筆刪除要放在同一個 batch，且排在殘留掃描確認去識別完成之後：
 * 先刪統計文件、再刪帶封鎖標記的佇列文件；兩者同批提交，中間不會有「標記已消失、統計又被重算寫回」的空檔。
 */
function buildStatsCleanupBatch(uid) {
  if (typeof uid !== "string" || uid.length === 0 || uid.includes("/")) {
    throw new TypeError("buildStatsCleanupBatch: invalid uid");
  }
  const mods = loadModules();
  return [
    { op: "delete", path: `${mods.STATS_SUMMARY_COLLECTION}/${uid}` },
    { op: "delete", path: `${mods.STATS_QUEUE_COLLECTION}/${uid}` },
  ];
}

module.exports = {
  buildStatsCleanupBatch,
  isValidRestoreSnapshot,
  MANUAL_STEP_CODES,
  MANUAL_LOCATION_RE,
  EXEC_STEPS,
  toManualStepCode,
  EXEC_CURSORS,
  TOKEN_DRAIN_MS,
  EXEC_LEASE_MS,
  OWNER_CANCEL_LEASE_HOLDER,
  CANCEL_INTERRUPTED_CODE,
  RESTORE_MAX_FAILS,
  EXEC_OUTCOMES,
  createAccountDeletionExecutor,
};
