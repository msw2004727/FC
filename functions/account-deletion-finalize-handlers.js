"use strict";

/**
 * 刪除帳號收尾處理函式（W7-9）：Storage 步驟、Auth 步驟、完成收據、完成通知、完成終結器。
 * 設計裁定出處：
 * - 顧問 §3.1804（收據照建議、收據不得含 uid 或可回推本人身分的值、LINE 完成通知改到殘留掃描通過之後）
 * - 顧問 §3.1759（完成通知卡 B）
 * - 顧問 §3.1764（卡 C 統計同批刪）
 * - 顧問 §3.1773 第 3 點（manualStep 只記代碼）
 *
 * 錯誤只帶 code；不寫含 uid 的 log。
 */

const {
  deleteStoragePrefixes,
  deleteAuthUserAndVerify,
  readCpRemovalJobStatus,
  clearCpRemovalRequestUid,
} = require("./account-deletion-cleanup");
const { CASE_ID_RE } = require("./account-deletion-config");
const { readAppleDeletionRefs } = require("./apple-account-deletion");
const {
  STATUS_LOOKUPS_COLLECTION,
  isStatusCode,
  hashStatusCode,
  buildStatusLookup,
} = require("./account-deletion-status-lookup");

const RECEIPTS_COLLECTION = "accountDeletionReceipts";
const RECEIPT_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const STORAGE_FILES_PER_ROUND = 100;

const TOTALS_KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;
const TABLE_VERSION_RE = /^[A-Za-z0-9._-]{1,64}$/;

function isValidUid(uid) {
  if (typeof uid !== "string") return false;
  if (uid.length < 1 || uid.length > 128) return false;
  if (uid.includes("/")) return false;
  if (uid.trim() !== uid) return false;
  return true;
}

function isNonNegativeSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function makeHandlerError(code, manualLocation) {
  const error = new Error("finalize handler failed");
  error.code = code;
  if (typeof manualLocation === "string") {
    error.manualLocation = manualLocation;
  }
  return error;
}

// ───────────────────────────── Storage 步驟 ─────────────────────────────

/** 判斷表列是否可交給 Storage 處理函式（僅 storage/delete_storage）。 */
function canHandleStorage(entry) {
  return (
    entry !== null &&
    typeof entry === "object" &&
    entry.db === "storage" &&
    entry.action === "delete_storage"
  );
}

/**
 * 建立 Storage 步驟處理函式（單列）。ctx 需有 entry / uid。
 * 每輪最多刪 STORAGE_FILES_PER_ROUND 個檔；未刪完回 done:false 由排程續跑。
 */
function createStorageStepHandler(options = {}) {
  const { storage, projectId, table } = options;
  if (!storage || !projectId || !table) {
    throw new TypeError("createStorageStepHandler: missing required argument");
  }

  return async function handle(ctx) {
    const entry = ctx && ctx.entry;
    if (!canHandleStorage(entry)) {
      throw makeHandlerError("not_storage_location");
    }
    const uid = ctx.uid;
    if (!isValidUid(uid)) {
      throw makeHandlerError("invalid_uid");
    }
    const manualLocation = typeof entry.id === "string" ? entry.id : undefined;

    // 單列最小表（僅本列），由 deleteStoragePrefixes 走前綴刪除流程
    const one = { storageBuckets: table.storageBuckets, entries: [entry] };

    try {
      const r = await deleteStoragePrefixes({
        storage,
        uid,
        table: one,
        projectId,
        maxFilesPerBucket: STORAGE_FILES_PER_ROUND,
      });

      // 本輪打滿 → 還有東西，回 done:false（Storage 刪除不算 Firestore 讀寫）
      if (r.more === true) {
        return { done: false, reads: 0, writes: 0, scanCursor: null };
      }

      // 本輪有刪但沒打滿 → 重查一次（1 檔確認是否真的空了）
      if (r.deleted > 0) {
        const r2 = await deleteStoragePrefixes({
          storage,
          uid,
          table: one,
          projectId,
          maxFilesPerBucket: 1,
        });
        if (r2.deleted > 0) {
          return { done: false, reads: 0, writes: 0, scanCursor: null };
        }
        return { done: true, reads: 0, writes: 0 };
      }

      // 沒刪到任何檔 → 空
      return { done: true, reads: 0, writes: 0 };
    } catch (error) {
      const code = error instanceof TypeError
        ? "storage_prefix_invalid"
        : "storage_cleanup_failed";
      throw makeHandlerError(code, manualLocation);
    }
  };
}

// ───────────────────────────── Auth 步驟 ─────────────────────────────

/** Auth 步驟的虛擬位置（與 entry 是否為 null/undefined 無關）。 */
function canHandleAuth(entry) {
  return entry === null || entry === undefined;
}

/**
 * 建立 Auth 步驟處理函式：先撤銷 Apple 授權（非 Apple 會員只多一次查詢），
 * 再同批刪統計兩份文件（卡 C），最後刪 Auth 並驗證。
 * 撤銷還要再試時回 done:false，本輪到此為止，統計與佇列標記不動。
 */
function createAuthStepHandler(options = {}) {
  const { db, authAdmin, revokeApple } = options;
  if (!db || !authAdmin || typeof revokeApple !== "function") {
    throw new TypeError("createAuthStepHandler: missing required argument");
  }

  return async function handle(ctx) {
    if (!ctx || ctx.locationId !== "_auth") {
      throw makeHandlerError("not_auth_location");
    }
    const uid = ctx.uid;
    if (!isValidUid(uid)) {
      throw makeHandlerError("invalid_uid");
    }

    // 必須排在清統計之前：停在這裡重試時，佇列封鎖標記還在。
    const apple = await revokeApple({ uid, caseId: ctx.caseId });
    if (apple.done !== true) {
      return { done: false, reads: apple.reads, writes: apple.writes, scanCursor: null };
    }

    // 統計兩份文件同批刪（卡 C）；文件不存在也照刪，冪等
    const { buildStatsCleanupBatch } = require("./account-deletion-execute");
    // 原錯誤可能帶含 uid 的文件路徑，只轉固定 code（Opus 審 P3）
    try {
      const batch = db.batch();
      const ops = buildStatsCleanupBatch(uid);
      for (const op of ops) {
        batch.delete(db.doc(op.path));
      }
      await batch.commit();
    } catch (error) {
      throw makeHandlerError("stats_cleanup_failed");
    }

    let res;
    try {
      res = await deleteAuthUserAndVerify({ authAdmin, uid });
    } catch (error) {
      res = { ok: false };
    }
    if (!res || res.ok !== true) {
      throw makeHandlerError("auth_delete_failed");
    }

    return { done: true, reads: apple.reads, writes: apple.writes + 2 };
  };
}

// ───────────────────────────── 完成收據 ─────────────────────────────

/**
 * 建構完成收據（純函式）。欄位只限白名單；不得含 uid、seed、任何 64 位 hex 等可反推本人的值。
 */
function buildReceipt(options = {}) {
  const { caseId, data, completedAt, cpDeferredCount, lineNoticeDelivered, Timestamp } = options;

  if (typeof caseId !== "string" || !CASE_ID_RE.test(caseId)) {
    throw new TypeError("buildReceipt: invalid caseId");
  }
  if (!isNonNegativeSafeInteger(completedAt)) {
    throw new TypeError("buildReceipt: invalid completedAt");
  }
  if (!Timestamp || typeof Timestamp.fromMillis !== "function") {
    throw new TypeError("buildReceipt: missing Timestamp");
  }

  const dataObj = data && typeof data === "object" ? data : {};

  const requestedAt = isNonNegativeSafeInteger(dataObj.requestedAt) ? dataObj.requestedAt : null;
  const executionStartedAt = isNonNegativeSafeInteger(dataObj.executionStartedAt)
    ? dataObj.executionStartedAt
    : null;

  const totalsByAction = {};
  const raw =
    dataObj.summary && typeof dataObj.summary === "object" ? dataObj.summary.totalsByAction : undefined;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const key of Object.keys(raw)) {
      if (TOTALS_KEY_RE.test(key) && isNonNegativeSafeInteger(raw[key])) {
        totalsByAction[key] = raw[key];
      }
    }
  }

  const cpCount = isNonNegativeSafeInteger(cpDeferredCount) ? cpDeferredCount : null;
  const delivered = lineNoticeDelivered === true;

  const tableVersion =
    typeof dataObj.confirmedTableVersion === "string" &&
    TABLE_VERSION_RE.test(dataObj.confirmedTableVersion)
      ? dataObj.confirmedTableVersion
      : null;

  return {
    schemaVersion: 1,
    caseId,
    requestedAt,
    executionStartedAt,
    completedAt,
    totalsByAction,
    cpDeferredCount: cpCount,
    lineNoticeDelivered: delivered,
    tableVersion,
    expireAt: Timestamp.fromMillis(completedAt + RECEIPT_TTL_MS),
  };
}

// ───────────────────────────── 完成終結器 ─────────────────────────────

function makeFinalizeError(code) {
  const error = new Error("finalize failed");
  error.code = code;
  return error;
}

function isReadyToFinalize(fresh, myLease) {
  return (
    fresh &&
    fresh.state === "executing" &&
    fresh.execCursor === "step3_ready" &&
    fresh.leaseUntil === myLease
  );
}

/**
 * 完成終結器：賽事庫延後數 → 交易 A（認領通知）→ 呼叫 LINE 通知 → 交易 B（寫 delivered）
 * → 交易 C（寫收據、刪申請文件）。最多一次 LINE 通知；租約／狀態不符時回 raced。
 */
function createCompletionFinalizer(options = {}) {
  const { db, cpDb, FieldValue, Timestamp, now, logger, notifyCompletion } = options;

  if (!db || !FieldValue || !Timestamp || !now || !logger) {
    throw new TypeError("createCompletionFinalizer: missing required argument");
  }

  return async function finalize({ ref, uid, caseId, myLease }) {
    if (typeof caseId !== "string" || !CASE_ID_RE.test(caseId)) {
      throw makeFinalizeError("receipt_case_invalid");
    }

    const nowMs = Number(now());
    const state = require("./account-deletion-state");
    const transition = state.transition;
    const RECORD_KEYS = state.RECORD_KEYS;

    // ── 步驟 1：賽事庫延後數（cpDb 有給才讀；錯誤一律吞掉 → null）
    let cpDeferredCount = null;
    if (cpDb) {
      try {
        // W9（§3.1832 第 6 題）：只認本件確認後排入的移除工作；確認時間取自申請文件
        const caseSnap = await ref.get();
        const caseData = caseSnap && caseSnap.exists === true ? caseSnap.data() || {} : {};
        const confirmedAtMs = Number.isSafeInteger(caseData.executionStartedAt) ? caseData.executionStartedAt : null;
        const status = await readCpRemovalJobStatus({ cpDb, uid, confirmedAtMs });
        if (status && status.outcome === "ready") {
          if (status.status === "waiting") {
            cpDeferredCount = status.waitingCount;
          } else if (status.status === "done") {
            cpDeferredCount = 0;
          }
        }
      } catch (error) {
        cpDeferredCount = null;
      }
    }

    // ── 步驟 2：交易 A（認領通知）
    let txAResult;
    try {
      txAResult = await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap || snap.exists !== true) return { raced: true };
        const fresh = snap.data() || {};
        if (!isReadyToFinalize(fresh, myLease)) return { raced: true };

        // 顧問 §3.1809 第 3 項：沒注入 notifyCompletion 時不認領（認領後就不會再送），留給之後有注入的一輪
        if (fresh.completionNoticeClaimedAt === undefined && typeof notifyCompletion === "function") {
          tx.update(ref, { completionNoticeClaimedAt: nowMs });
          return { raced: false, claimed: true };
        }
        return {
          raced: false,
          claimed: false,
          delivered: fresh.completionNoticeDelivered === true,
        };
      });
    } catch (error) {
      throw makeFinalizeError("finalize_transaction_failed");
    }
    if (txAResult.raced === true) return { outcome: "raced" };
    // 顧問 §3.1812 第 2 項：沒注入通知函式是組裝錯誤，記 error（只放案號）
    if (typeof notifyCompletion !== "function") {
      logger.error("[accountDeletionFinalize] notifyCompletion not injected", { caseId });
    }

    const claimed = txAResult.claimed === true;
    let delivered = claimed ? false : txAResult.delivered === true;

    // ── 步驟 3：若有認領且注入 notifyCompletion → 推播並由交易 B 寫 delivered
    if (claimed && typeof notifyCompletion === "function") {
      let r = null;
      try {
        r = await notifyCompletion({ uid, caseId });
      } catch (error) {
        r = null;
      }
      delivered = Boolean(r && r.delivered === true);

      try {
        await db.runTransaction(async (tx) => {
          const snap = await tx.get(ref);
          if (!snap || snap.exists !== true) return;
          const fresh = snap.data() || {};
          if (!isReadyToFinalize(fresh, myLease)) return;
          tx.update(ref, { completionNoticeDelivered: delivered });
        });
      } catch (error) {
        // 交易 B 失敗吞掉，交易 C 會再檢查一次
      }
    }

    // ── 步驟 4：交易 C（轉 completed、寫收據、刪申請文件）
    let txCResult;
    try {
      txCResult = await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap || snap.exists !== true) return { raced: true };
        const fresh = snap.data() || {};
        if (!isReadyToFinalize(fresh, myLease)) return { raced: true };

        const record = {};
        for (const key of RECORD_KEYS) record[key] = fresh[key];
        const tr = transition({
          record,
          event: { type: "execution_finished", residualCount: 0 },
          nowMs,
        });
        if (tr.ok !== true || tr.outcome !== "completed") {
          return { transitionRejected: true };
        }

        // 顧問 §3.1809 第 2 項：收據只建立不覆寫；已存在就整筆不寫（申請文件不刪），轉需人工
        const receiptRef = db.collection(RECEIPTS_COLLECTION).doc(caseId);
        const receiptSnap = await tx.get(receiptRef);
        if (receiptSnap && receiptSnap.exists === true) {
          return { receiptExists: true };
        }

        // 交易內最後一次讀取：Apple 身分對照與登入來源要和申請文件同一筆刪掉
        const appleRefs = await readAppleDeletionRefs(tx, { db, uid, caseId, logger });
        const receipt = buildReceipt({
          caseId,
          data: fresh,
          completedAt: tr.record.completedAt,
          cpDeferredCount,
          lineNoticeDelivered: delivered,
          Timestamp,
        });
        // create()：交易讀完到提交之間若有人先建了收據，提交以 ALREADY_EXISTS 失敗、刪除一併不生效
        tx.create(receiptRef, receipt);
        // 完成紀錄和收據、刪申請同一筆；查詢碼缺少或格式錯只略過這筆，不擋刪除
        let statusSkip = null;
        if (isStatusCode(fresh.statusCode)) {
          tx.set(
            db.collection(STATUS_LOOKUPS_COLLECTION).doc(hashStatusCode(fresh.statusCode)),
            buildStatusLookup({ completedAt: tr.record.completedAt, Timestamp }),
          );
        } else {
          statusSkip = fresh.statusCode === undefined ? "status_code_missing" : "status_code_invalid";
        }
        tx.delete(ref);
        for (const appleRef of appleRefs) tx.delete(appleRef);
        return { completed: true, statusSkip };
      });
    } catch (error) {
      const code = error && error.code;
      if (code === 6 || code === "already-exists" || code === "ALREADY_EXISTS") {
        throw makeFinalizeError("finalize_receipt_exists");
      }
      throw makeFinalizeError("finalize_transaction_failed");
    }

    if (txCResult.raced === true) return { outcome: "raced" };
    if (txCResult.receiptExists === true) {
      throw makeFinalizeError("finalize_receipt_exists");
    }
    if (txCResult.transitionRejected === true) {
      throw makeFinalizeError("finalize_transition_rejected");
    }

    // 自動觸發第 5 題 (a)：完成後盡力刪掉賽事庫排入文件的 uid；失敗不擋完成（另有 30 天 TTL 保底）
    if (cpDb) {
      await clearCpRemovalRequestUid({ cpDb, uid, caseId, FieldValue });
    }

    if (txCResult.statusSkip) {
      logger.warn("[accountDeletionFinalize] status lookup skipped", { caseId, code: txCResult.statusSkip });
    }
    logger.info("[accountDeletionFinalize] completed", { caseId });
    return { outcome: "completed" };
  };
}

module.exports = {
  canHandleStorage,
  createStorageStepHandler,
  canHandleAuth,
  createAuthStepHandler,
  buildReceipt,
  createCompletionFinalizer,
  RECEIPT_TTL_MS,
  RECEIPTS_COLLECTION,
  STORAGE_FILES_PER_ROUND,
};
