"use strict";

/**
 * 刪除完成查詢（設計裁定出處：顧問 §3.2215 Q8、§3.2217）。
 * 查詢碼原文只在申請文件與本人回應；完成後只留「碼的雜湊、完成日、到期時間」。紀錄只記固定代碼與結果類別。
 */

const crypto = require("crypto");
const { ACCOUNT_DELETION_REQUESTS } = require("./account-deletion-config");
const { CASE_ID_CHARSET, ACTIVE_STATES } = require("./account-deletion-self");
const { createRateLimiter } = require("./line-login-handoff");

const STATUS_LOOKUPS_COLLECTION = "accountDeletionStatusLookups";
const STATUS_CODE_LENGTH = 12;
const STATUS_CODE_RE = new RegExp(`^[${CASE_ID_CHARSET}]{${STATUS_CODE_LENGTH}}$`);
const RAW_CODE_MAX_LENGTH = 64;
const DAY_MS = 24 * 60 * 60 * 1000;
const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;
const STATUS_LOOKUP_TTL_MS = 90 * DAY_MS;
const DUE_AFTER_MS = 30 * DAY_MS;
const STATUS_LOOKUP_LIMIT_PER_MINUTE = 120;

const ACCOUNT_DELETION_STATUS_LOOKUP_OPTIONS = Object.freeze({
  region: "asia-east1",
  minInstances: 0,
  maxInstances: 2,
  timeoutSeconds: 10,
  memory: "256MiB",
});

function generateStatusCode(randomInt) {
  let code = "";
  for (let i = 0; i < STATUS_CODE_LENGTH; i += 1) {
    code += CASE_ID_CHARSET.charAt(randomInt(0, CASE_ID_CHARSET.length));
  }
  return code;
}

// 已存的查詢碼（大寫、無分隔）
function isStatusCode(value) {
  return typeof value === "string" && STATUS_CODE_RE.test(value);
}

// 使用者輸入：不分大小寫，忽略空白與連字號；格式不對回 null
function normalizeStatusCode(raw) {
  if (typeof raw !== "string" || raw.length > RAW_CODE_MAX_LENGTH) return null;
  const code = raw.normalize("NFKC").replace(/[\s\p{Pd}]/gu, "").toUpperCase();
  return isStatusCode(code) ? code : null;
}

function hashStatusCode(code) {
  return crypto.createHash("sha256").update(code).digest("hex");
}

// 日期只到日：該日台灣時間 12:00
function taipeiNoonMs(ms) {
  return Math.floor((ms + TAIPEI_OFFSET_MS) / DAY_MS) * DAY_MS - TAIPEI_OFFSET_MS + DAY_MS / 2;
}

// 完成紀錄只有三欄；完成時間只存到日，不留可和收據逐毫秒比對的值
function buildStatusLookup({ completedAt, Timestamp }) {
  const day = taipeiNoonMs(completedAt);
  return {
    schemaVersion: 1,
    completedAt: day,
    expireAt: Timestamp.fromMillis(day + STATUS_LOOKUP_TTL_MS),
  };
}

function createAccountDeletionStatusLookupHandler(deps = {}) {
  for (const key of ["db", "HttpsError", "logger", "now"]) {
    if (!deps[key]) throw new TypeError(`createAccountDeletionStatusLookupHandler: missing ${key}`);
  }
  const { db, HttpsError, logger, now } = deps;
  const bucket = deps.limiter || createRateLimiter({ limit: STATUS_LOOKUP_LIMIT_PER_MINUTE, now });

  function note(outcome) {
    logger.info("[accountDeletionStatusLookup]", { outcome });
  }

  function httpsError(kind, code) {
    return new HttpsError(kind, code, { code });
  }

  // 沒有這筆回 null；自動刪除會延遲，過期要自己比對
  async function readCompleted(ref, nowMs) {
    const snap = await ref.get();
    if (!snap || snap.exists !== true) return null;
    const data = snap.data() || {};
    const expireMs = data.expireAt && typeof data.expireAt.toMillis === "function"
      ? data.expireAt.toMillis()
      : null;
    if (!Number.isSafeInteger(data.completedAt) || expireMs === null || expireMs <= nowMs) {
      return { status: "not_found" };
    }
    return { status: "completed", completedAt: taipeiNoonMs(data.completedAt) };
  }

  async function readPending(code) {
    const snap = await db.collection(ACCOUNT_DELETION_REQUESTS)
      .where("statusCode", "==", code)
      .limit(1)
      .get();
    const doc = snap && Array.isArray(snap.docs) ? snap.docs[0] : undefined;
    const data = doc ? doc.data() || {} : null;
    if (!data || !ACTIVE_STATES.includes(data.state) || !Number.isSafeInteger(data.requestedAt)) return null;
    return { status: "pending", dueAt: taipeiNoonMs(data.requestedAt + DUE_AFTER_MS) };
  }

  async function lookup(code, nowMs) {
    const ref = db.collection(STATUS_LOOKUPS_COLLECTION).doc(hashStatusCode(code));
    const completed = await readCompleted(ref, nowMs);
    if (completed) return completed;
    const pending = await readPending(code);
    if (pending) return pending;
    // 兩次讀取之間可能剛好完成（申請已刪、紀錄剛寫入），再讀一次
    return (await readCompleted(ref, nowMs)) || { status: "not_found" };
  }

  return async function handle(request) {
    const data = request ? request.data : undefined;
    const code = data && typeof data === "object" ? normalizeStatusCode(data.code) : null;
    if (code === null) {
      note("invalid_argument");
      throw httpsError("invalid-argument", "INVALID_ARGUMENT");
    }
    if (!bucket.hit("all")) {
      note("rate_limited");
      throw httpsError("resource-exhausted", "RATE_LIMITED");
    }

    let result;
    try {
      result = await lookup(code, Number(now()));
    } catch (error) {
      // 原錯誤訊息可能帶文件路徑，只記代碼
      logger.error("[accountDeletionStatusLookup] read failed", {
        code: error && error.code !== undefined ? error.code : null,
      });
      throw httpsError("internal", "INTERNAL_ERROR");
    }
    note(result.status);
    return result;
  };
}

module.exports = {
  ACCOUNT_DELETION_STATUS_LOOKUP_OPTIONS,
  STATUS_LOOKUPS_COLLECTION,
  STATUS_LOOKUP_LIMIT_PER_MINUTE,
  STATUS_LOOKUP_TTL_MS,
  generateStatusCode,
  isStatusCode,
  normalizeStatusCode,
  hashStatusCode,
  taipeiNoonMs,
  buildStatusLookup,
  createAccountDeletionStatusLookupHandler,
};
