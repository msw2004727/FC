"use strict";

/**
 * 刪除帳號收尾的 I/O 輔助函式（W7-2，顧問 §3.1773；設計書 3a-wiring-design 3.2 步驟 ④⑦⑩、2.2）。
 * 尚未接線：由之後的執行器卡呼叫。不寫 log、不讀時間；錯誤只帶 code（與 Storage 的 locationId），不帶 uid 或原錯誤訊息。
 */

const { createHash } = require("crypto");
const { bucketNames } = require("./account-deletion-locations");

const CLEANUP_LIMITS = Object.freeze({
  defaultMaxFilesPerBucket: 500,
  maxFilesPerBucketCap: 1000,
});

function validateUid(uid) {
  if (typeof uid !== "string") {
    throw new TypeError("invalid uid");
  }
  if (uid.length < 1 || uid.length > 128) {
    throw new TypeError("invalid uid");
  }
  if (uid.includes("/")) {
    throw new TypeError("invalid uid");
  }
  if (uid.trim() !== uid) {
    throw new TypeError("invalid uid");
  }
}

/** 取原錯誤的 code；只接受字串或數字，其餘一律 null。 */
function extractErrorCode(error) {
  if (error && (typeof error.code === "string" || typeof error.code === "number")) {
    return error.code;
  }
  return null;
}

/** Auth 錯誤碼可能在 error.code 或 error.errorInfo.code。 */
function extractAuthErrorCode(error) {
  if (!error) return null;
  if (typeof error.code === "string" || typeof error.code === "number") {
    return error.code;
  }
  if (
    error.errorInfo &&
    (typeof error.errorInfo.code === "string" || typeof error.errorInfo.code === "number")
  ) {
    return error.errorInfo.code;
  }
  return null;
}

function isAuthUserNotFound(error) {
  return extractAuthErrorCode(error) === "auth/user-not-found";
}

function createStorageCleanupError(locationId, cause) {
  const error = new Error("storage_cleanup_failed");
  error.locationId = locationId;
  error.code = extractErrorCode(cause);
  return error;
}

/**
 * 依位置表逐列走 Storage 前綴，刪除該 uid 的檔案。
 * 回傳 { deleted, more, byLocation }；任何 getFiles／delete 失敗丟 storage_cleanup_failed。
 */
async function deleteStoragePrefixes(options = {}) {
  const { storage, uid, table, projectId, maxFilesPerBucket } = options;

  validateUid(uid);

  const limit =
    maxFilesPerBucket === undefined
      ? CLEANUP_LIMITS.defaultMaxFilesPerBucket
      : maxFilesPerBucket;
  if (
    typeof limit !== "number" ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > CLEANUP_LIMITS.maxFilesPerBucketCap
  ) {
    throw new TypeError("invalid maxFilesPerBucket");
  }

  const names = bucketNames(projectId, table);
  const entries = table && Array.isArray(table.entries) ? table.entries : [];

  const rows = entries
    .filter(
      (entry) =>
        entry &&
        entry.db === "storage" &&
        entry.action === "delete_storage" &&
        entry.query &&
        entry.query.kind === "storage_prefix"
    )
    .slice()
    .sort((a, b) => {
      const left = String(a.id);
      const right = String(b.id);
      if (left < right) return -1;
      if (left > right) return 1;
      return 0;
    });

  // 先驗證所有前綴，表寫錯時不碰 Storage（防止刪到別人的檔）。
  const plans = rows.map((row) => {
    const template = row.query.prefix;
    if (typeof template !== "string") {
      throw new TypeError("invalid prefix");
    }
    const prefix = template.split("{uid}").join(uid);
    // uid 後面一定要接分隔字元（/ 或 _），避免前綴相近的別人 uid 被一起刪（Opus 審 P2）
    const safe =
      prefix.startsWith(uid + "/") ||
      prefix.startsWith(uid + "_") ||
      prefix.includes("/" + uid + "/") ||
      prefix.includes("/" + uid + "_");
    if (!safe) {
      throw new TypeError("invalid prefix");
    }
    return { id: row.id, prefix };
  });

  let deleted = 0;
  let more = false;
  const byLocation = {};

  for (const plan of plans) {
    let locationDeleted = 0;
    for (const bucketName of names) {
      let files = [];
      try {
        const response = await storage.bucket(bucketName).getFiles({
          prefix: plan.prefix,
          maxResults: limit,
          autoPaginate: false,
        });
        files = Array.isArray(response) && Array.isArray(response[0]) ? response[0] : [];
      } catch (error) {
        throw createStorageCleanupError(plan.id, error);
      }

      if (files.length >= limit) {
        more = true;
      }

      for (const file of files) {
        try {
          await file.delete({ ignoreNotFound: true });
        } catch (error) {
          throw createStorageCleanupError(plan.id, error);
        }
        deleted += 1;
        locationDeleted += 1;
      }
    }
    byLocation[plan.id] = (byLocation[plan.id] || 0) + locationDeleted;
  }

  return { deleted, more, byLocation };
}

/**
 * 刪 Auth 帳號並驗證確實已不存在；不丟錯（uid 不合法除外）。
 */
async function deleteAuthUserAndVerify(options = {}) {
  const { authAdmin, uid } = options;
  validateUid(uid);

  try {
    await authAdmin.deleteUser(uid);
  } catch (error) {
    if (!isAuthUserNotFound(error)) {
      return { ok: false, stage: "delete", code: extractAuthErrorCode(error) };
    }
  }

  try {
    await authAdmin.getUser(uid);
    return { ok: false, stage: "verify", code: "still_exists" };
  } catch (error) {
    if (isAuthUserNotFound(error)) {
      return { ok: true };
    }
    return { ok: false, stage: "verify", code: extractAuthErrorCode(error) };
  }
}

/** 與賽事庫 removalJobId 相同的演算法：'u_' + sha256('rm:' + uid) 前 24 碼 hex。 */
function cpRemovalJobId(uid) {
  validateUid(uid);
  return "u_" + createHash("sha256").update("rm:" + uid).digest("hex").slice(0, 24);
}

/**
 * W9（顧問 §3.1832 第 6 題加強版）：工作文件是不是「這一件申請確認之後」由站長執行的刪帳號移除。
 * 同一個 uid 的工作文件 id 固定，done／waiting 可能是只試算未執行（試算在沒有工作時會建 status done 的文件）、
 * 上一次刪除留下的，或本人自行清除留下的（本人清除不改 reasonCode），所以三項都要成立：
 * kind＝admin、reasonCode＝account_deleted、排入時間 requestedAt 晚於本件確認時間（executionStartedAt）。
 * 只比對主庫已有的確認時間，不需要賽事庫配合；確認時間缺漏一律視為不是本件（fail-closed）。
 */
function isJobForThisCase(data, confirmedAtMs) {
  if (!Number.isSafeInteger(confirmedAtMs) || confirmedAtMs <= 0) return false;
  if (!data || typeof data !== "object") return false;
  if (data.kind !== "admin" || data.reasonCode !== "account_deleted") return false;
  const requestedAt = data.requestedAt;
  if (!requestedAt || typeof requestedAt.toMillis !== "function") return false;
  const requestedAtMs = requestedAt.toMillis();
  return Number.isFinite(requestedAtMs) && requestedAtMs > confirmedAtMs;
}

/**
 * 讀 cpRemovalJobs 的工作狀態，僅回傳白名單欄位。
 * confirmedAtMs：本件申請的確認時間（申請文件 executionStartedAt）；done／waiting 必須是本件確認後排入的工作才算 ready，
 * 否則回 { outcome: "pending", status: "not_for_case" }（執行器照「尚未完成」等待，逾時轉需人工）。
 */
async function readCpRemovalJobStatus(options = {}) {
  const { cpDb, uid, confirmedAtMs } = options;
  validateUid(uid);

  const jobId = cpRemovalJobId(uid);
  let snapshot;
  try {
    snapshot = await cpDb.collection("cpRemovalJobs").doc(jobId).get();
  } catch (error) {
    const wrapped = new Error("cp_job_read_failed");
    wrapped.code = extractErrorCode(error);
    throw wrapped;
  }

  const exists =
    snapshot && (typeof snapshot.exists === "function" ? snapshot.exists() : snapshot.exists);
  if (!exists) {
    return { outcome: "missing" };
  }

  const data = typeof snapshot.data === "function" ? snapshot.data() : null;
  const status = data && typeof data === "object" ? data.status : undefined;

  if ((status === "done" || status === "waiting") && !isJobForThisCase(data, confirmedAtMs)) {
    return { outcome: "pending", status: "not_for_case" };
  }
  if (status === "done") {
    return { outcome: "ready", status: "done" };
  }
  if (status === "waiting") {
    const waiting = data.waiting;
    let waitingCount = 0;
    if (waiting && typeof waiting === "object" && !Array.isArray(waiting)) {
      waitingCount = Object.keys(waiting).length;
    }
    return { outcome: "ready", status: "waiting", waitingCount };
  }
  if (status === "queued") {
    return { outcome: "pending", status: "queued" };
  }
  if (status === "error") {
    return { outcome: "error", status: "error" };
  }
  return { outcome: "unknown" };
}

module.exports = {
  deleteStoragePrefixes,
  deleteAuthUserAndVerify,
  cpRemovalJobId,
  isJobForThisCase,
  readCpRemovalJobStatus,
  CLEANUP_LIMITS,
};
