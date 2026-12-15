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
    // 自動觸發（§3.1840 補強 3）：本件確認後排入、還在跑的工作帶 forCase，執行器看到就不再看排入文件（站長人工補跑後不會被 rejected 擋回）
    return isJobForThisCase(data, confirmedAtMs)
      ? { outcome: "pending", status: "queued", forCase: true }
      : { outcome: "pending", status: "queued" };
  }
  if (status === "error") {
    return { outcome: "error", status: "error" };
  }
  return { outcome: "unknown" };
}

// ── 自動觸發賽事庫移除：排入文件（顧問 §3.1840；設計頁 auto-trigger-design 第 1、5、6 題）──
// 主庫在 cp_removal 步驟往 asia-main 寫 cpRemovalRequests/{reqId}，functions-cp 的 cpOnRemovalRequest 接手排入工作。
const CP_REMOVAL_REQUESTS_COLLECTION = "cpRemovalRequests";
const CP_REMOVAL_REQUEST_VERSION = 1;
const CP_REMOVAL_REQUEST_SOURCE = "main_account_deletion";
const CP_REMOVAL_REQUEST_REASON = "account_deleted";
// 確認時間有效窗＝排入文件保存期：沿用完成期限 COMPLETION_DEADLINE_DAYS（account-deletion-state，30 天），不另訂天數。
// functions-cp 核對 confirmedAt 時用同一個值（30 天）；這裡同時當 expireAt（TTL 保底）。
const CP_REMOVAL_REQUEST_WINDOW_MS =
  require("./account-deletion-state").COMPLETION_DEADLINE_DAYS * 24 * 60 * 60 * 1000;
const CP_REMOVAL_REQUEST_FIELDS = Object.freeze([
  "v", "source", "reasonCode", "uid", "caseHash", "confirmedAt", "requestedAt", "status", "expireAt",
]);

function validateCaseId(caseId) {
  if (typeof caseId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(caseId)) {
    throw new TypeError("invalid caseId");
  }
}

/** 案號雜湊：sha256Hex("cpreq:v1:" + caseId + ":" + uid)，64 位小寫 hex（只雜湊案號可暴力回推，故帶 uid）。兩庫共用固定向量。 */
function cpRemovalRequestCaseHash(caseId, uid) {
  validateCaseId(caseId);
  validateUid(uid);
  return createHash("sha256").update("cpreq:v1:" + caseId + ":" + uid).digest("hex");
}

/** 排入文件 id：'ad_' + caseHash 前 32 碼（一件一份）。 */
function cpRemovalRequestId(caseHash) {
  if (typeof caseHash !== "string" || !/^[0-9a-f]{64}$/.test(caseHash)) {
    throw new TypeError("invalid caseHash");
  }
  return "ad_" + caseHash.slice(0, 32);
}

/** 排入文件內容：欄位恰好是白名單九個，不放名字、email、案號原文。 */
function buildCpRemovalRequestDoc({ uid, caseId, confirmedAtMs, nowMs, Timestamp, FieldValue }) {
  if (!Number.isSafeInteger(confirmedAtMs) || confirmedAtMs <= 0) throw new TypeError("invalid confirmedAtMs");
  if (!Number.isSafeInteger(nowMs) || nowMs <= 0) throw new TypeError("invalid nowMs");
  const caseHash = cpRemovalRequestCaseHash(caseId, uid);
  return {
    id: cpRemovalRequestId(caseHash),
    doc: {
      v: CP_REMOVAL_REQUEST_VERSION,
      source: CP_REMOVAL_REQUEST_SOURCE,
      reasonCode: CP_REMOVAL_REQUEST_REASON,
      uid,
      caseHash,
      confirmedAt: Timestamp.fromMillis(confirmedAtMs),
      requestedAt: FieldValue.serverTimestamp(),
      status: "requested",
      expireAt: Timestamp.fromMillis(nowMs + CP_REMOVAL_REQUEST_WINDOW_MS),
    },
  };
}

function isAlreadyExists(error) {
  const code = error && error.code;
  return code === 6 || code === "already-exists" || code === "ALREADY_EXISTS";
}

/**
 * 建排入文件，一律 create()（不用 set）。回傳 { outcome: "created" | "exists" | "failed", code? }，不丟錯。
 * ALREADY_EXISTS 視為已排入（不重寫、不重設時間）。
 */
async function createCpRemovalRequest(options = {}) {
  const { cpDb } = options;
  let built;
  try {
    built = buildCpRemovalRequestDoc(options);
  } catch (error) {
    return { outcome: "failed", code: "request_build_failed" };
  }
  try {
    await cpDb.collection(CP_REMOVAL_REQUESTS_COLLECTION).doc(built.id).create(built.doc);
    return { outcome: "created" };
  } catch (error) {
    if (isAlreadyExists(error)) return { outcome: "exists" };
    const code = extractErrorCode(error);
    return { outcome: "failed", code: code === null ? "request_write_failed" : code };
  }
}

/** 讀排入文件狀態，只回 status（requested／queued／rejected），其他一律 unknown；文件不存在回 missing。讀取失敗丟錯。 */
async function readCpRemovalRequestStatus(options = {}) {
  const { cpDb, uid, caseId } = options;
  const id = cpRemovalRequestId(cpRemovalRequestCaseHash(caseId, uid));
  let snapshot;
  try {
    snapshot = await cpDb.collection(CP_REMOVAL_REQUESTS_COLLECTION).doc(id).get();
  } catch (error) {
    const wrapped = new Error("cp_request_read_failed");
    wrapped.code = extractErrorCode(error);
    throw wrapped;
  }
  const exists =
    snapshot && (typeof snapshot.exists === "function" ? snapshot.exists() : snapshot.exists);
  if (!exists) return { outcome: "missing" };
  const data = typeof snapshot.data === "function" ? snapshot.data() : null;
  const status = data && typeof data === "object" ? data.status : undefined;
  if (status === "requested" || status === "queued" || status === "rejected") return { outcome: status };
  return { outcome: "unknown" };
}

/** 主庫完成時盡力刪掉排入文件的 uid（第 5 題 (a)）；不丟錯，文件不存在或失敗都只回 ok:false，另有 TTL 保底。 */
async function clearCpRemovalRequestUid(options = {}) {
  const { cpDb, uid, caseId, FieldValue } = options;
  try {
    const id = cpRemovalRequestId(cpRemovalRequestCaseHash(caseId, uid));
    await cpDb.collection(CP_REMOVAL_REQUESTS_COLLECTION).doc(id).update({ uid: FieldValue.delete() });
    return { ok: true };
  } catch (error) {
    return { ok: false };
  }
}

module.exports = {
  deleteStoragePrefixes,
  deleteAuthUserAndVerify,
  cpRemovalJobId,
  isJobForThisCase,
  readCpRemovalJobStatus,
  cpRemovalRequestCaseHash,
  cpRemovalRequestId,
  buildCpRemovalRequestDoc,
  createCpRemovalRequest,
  readCpRemovalRequestStatus,
  clearCpRemovalRequestUid,
  CP_REMOVAL_REQUESTS_COLLECTION,
  CP_REMOVAL_REQUEST_FIELDS,
  CP_REMOVAL_REQUEST_WINDOW_MS,
  CLEANUP_LIMITS,
};
