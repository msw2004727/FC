"use strict";

// 登入用的一次性隨機值：發票券、驗票券（純計算）、標記用過，以及發票券的 Callable 處理函式。
// 票券格式 v1.{用途}.{金鑰版本}.{到期毫秒}.{隨機}.{簽章}；隨機值＝整張票券的 SHA-256。

const crypto = require("crypto");
const { LoginError, toPublicLoginError } = require("./login-errors");
const { KEY_LABEL_NONCE_MAC, decodeBase64Url } = require("./login-keyring");
const { createRateLimiter, getPlatformClientIp } = require("./line-login-handoff");

const LOGIN_NONCE_PURPOSES = Object.freeze(["apple", "line"]);
const LOGIN_NONCE_TTL_MS = 15 * 60 * 1000;
const LOGIN_NONCES_COLLECTION = "loginNonces";
const ISSUE_LOGIN_NONCE_OPTIONS = Object.freeze({
  region: "asia-east1",
  timeoutSeconds: 10,
  memory: "256MiB",
  maxInstances: 3,
});

const TICKET_VERSION = "v1";
const TICKET_MAX_LENGTH = 200;
const TICKET_RANDOM_BYTES = 32;
const SIGNATURE_BYTES = 32;
const CLOCK_SKEW_MS = 60 * 1000;
const USED_RETENTION_MS = 24 * 60 * 60 * 1000;
const ISSUE_LIMIT_PER_MINUTE = 30;
const KEY_VERSION_PATTERN = /^[1-9][0-9]{0,2}$/;
const EXPIRES_PATTERN = /^[1-9][0-9]{0,15}$/;
const NONCE_PATTERN = /^[0-9a-f]{64}$/;

function isValidTime(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function nonceFromTicket(ticket) {
  return crypto.createHash("sha256").update(ticket).digest("hex");
}

function signTicket(body, keyring, keyVersion) {
  const key = keyring.deriveKey(keyVersion, KEY_LABEL_NONCE_MAC);
  return crypto.createHmac("sha256", key).update(body).digest();
}

function issueLoginNonce({ purpose, keyring, nowMs, randomBytes }) {
  if (!LOGIN_NONCE_PURPOSES.includes(purpose) || !isValidTime(nowMs)) throw new LoginError("invalid_input");
  if (!keyring) throw new LoginError("keyring_invalid");

  const expiresAtMs = nowMs + LOGIN_NONCE_TTL_MS;
  const random = randomBytes(TICKET_RANDOM_BYTES).toString("base64url");
  const body = [TICKET_VERSION, purpose, keyring.current, expiresAtMs, random].join(".");
  const ticket = `${body}.${signTicket(body, keyring, keyring.current).toString("base64url")}`;

  return { ticket, nonce: nonceFromTicket(ticket), expiresAtMs, ttlMs: LOGIN_NONCE_TTL_MS };
}

function verifyLoginNonceTicket({ ticket, purpose, keyring, nowMs }) {
  if (!isValidTime(nowMs)) throw new LoginError("invalid_input");
  if (!keyring) throw new LoginError("keyring_invalid");

  if (typeof ticket !== "string" || ticket.length > TICKET_MAX_LENGTH) throw new LoginError("nonce_invalid");
  const parts = ticket.split(".");
  if (parts.length !== 6) throw new LoginError("nonce_invalid");

  const [version, ticketPurpose, keyVersionText, expiresText, randomText, signatureText] = parts;
  const random = decodeBase64Url(randomText);
  const signature = decodeBase64Url(signatureText);
  const expiresAtMs = Number(expiresText);
  if (version !== TICKET_VERSION
    || !LOGIN_NONCE_PURPOSES.includes(ticketPurpose)
    || !KEY_VERSION_PATTERN.test(keyVersionText)
    || !EXPIRES_PATTERN.test(expiresText) || !Number.isSafeInteger(expiresAtMs)
    || !random || random.length !== TICKET_RANDOM_BYTES
    || !signature || signature.length !== SIGNATURE_BYTES) {
    throw new LoginError("nonce_invalid");
  }

  const keyVersion = Number(keyVersionText);
  if (!keyring.has(keyVersion)) throw new LoginError("nonce_invalid");

  const expected = signTicket(parts.slice(0, 5).join("."), keyring, keyVersion);
  if (!crypto.timingSafeEqual(signature, expected)) throw new LoginError("nonce_invalid");
  if (ticketPurpose !== purpose) throw new LoginError("nonce_invalid");

  if (nowMs >= expiresAtMs) throw new LoginError("nonce_expired");
  if (expiresAtMs > nowMs + LOGIN_NONCE_TTL_MS + CLOCK_SKEW_MS) throw new LoginError("nonce_invalid");

  return { nonce: nonceFromTicket(ticket), expiresAtMs };
}

async function consumeLoginNonce({ db, nonce, purpose, nowMs }) {
  if (typeof nonce !== "string" || !NONCE_PATTERN.test(nonce)
    || !LOGIN_NONCE_PURPOSES.includes(purpose) || !isValidTime(nowMs)) {
    throw new LoginError("invalid_input");
  }

  try {
    // 只能用 create()：同一隨機值同時送兩次時，由資料庫保證只有一次成功。
    await db.collection(LOGIN_NONCES_COLLECTION).doc(nonce).create({
      purpose,
      usedAt: new Date(nowMs),
      expiresAt: new Date(nowMs + USED_RETENTION_MS),
    });
  } catch (error) {
    if (error?.code === 6 || error?.code === "already-exists") throw new LoginError("nonce_replayed");
    throw new LoginError("nonce_store_unavailable");
  }
}

async function isAppleLoginEnabled(db) {
  const snapshot = await db.collection("appleAuthConfig").doc("runtime").get();
  return snapshot.exists === true && snapshot.data()?.enabled === true;
}

function createIssueLoginNonceHandler({
  HttpsError,
  db,
  getKeyring,
  isLocalRequest = () => false,
  logger = console,
  limiter,
  now = Date.now,
  randomBytes = crypto.randomBytes,
}) {
  if (typeof HttpsError !== "function") throw new TypeError("HttpsError is required");
  if (!db || typeof db.collection !== "function") throw new TypeError("Firestore is required");
  if (typeof getKeyring !== "function") throw new TypeError("getKeyring is required");

  const bucket = limiter || createRateLimiter({ limit: ISSUE_LIMIT_PER_MINUTE, now });

  return async function issueLoginNonceHandler(request) {
    let purpose = null;
    let outcome = "error";

    try {
      if (isLocalRequest(request)) {
        outcome = "local_blocked";
        throw new HttpsError("failed-precondition", "LOCAL_DEVELOPMENT_ORIGIN_NOT_ALLOWED");
      }

      const data = request?.data;
      if (!data || typeof data !== "object" || Array.isArray(data)
        || Object.keys(data).join(",") !== "purpose" || !LOGIN_NONCE_PURPOSES.includes(data.purpose)) {
        outcome = "invalid";
        throw new HttpsError("invalid-argument", "INVALID_REQUEST");
      }
      purpose = data.purpose;

      if (!bucket.hit(getPlatformClientIp(request.rawRequest))) {
        outcome = "throttled";
        throw new HttpsError("resource-exhausted", "TRY_LATER");
      }

      if (purpose === "apple") {
        let enabled = false;
        let reason = "apple_disabled";
        try {
          enabled = await isAppleLoginEnabled(db);
        } catch (_) {
          reason = "config_unavailable";
        }
        if (!enabled) {
          outcome = reason;
          throw new HttpsError("failed-precondition", "APPLE_LOGIN_DISABLED");
        }
      }

      const issued = issueLoginNonce({ purpose, keyring: await getKeyring(), nowMs: now(), randomBytes });
      outcome = "ok";
      return issued;
    } catch (error) {
      if (error instanceof HttpsError) throw error;
      outcome = error instanceof LoginError ? error.code : "error";
      throw toPublicLoginError(error, HttpsError);
    } finally {
      // 紀錄只有用途與固定結果代碼；紀錄失敗不影響回傳。
      try {
        logger.info("[issueLoginNonce]", { purpose, outcome });
      } catch (_) {
        /* ignore */
      }
    }
  };
}

module.exports = {
  LOGIN_NONCE_PURPOSES,
  LOGIN_NONCE_TTL_MS,
  LOGIN_NONCES_COLLECTION,
  ISSUE_LOGIN_NONCE_OPTIONS,
  issueLoginNonce,
  verifyLoginNonceTicket,
  consumeLoginNonce,
  createIssueLoginNonceHandler,
};
