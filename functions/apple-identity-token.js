"use strict";

// Apple 公鑰快取與身分權杖核對。任何一項不符就拒絕；網址寫死，不採用權杖內指定的金鑰來源。

const crypto = require("crypto");
const { LoginError } = require("./login-errors");
const { decodeBase64Url } = require("./login-keyring");

const APPLE_ISSUER = "https://appleid.apple.com";
const APPLE_KEYS_URL = "https://appleid.apple.com/auth/keys";

const KEY_CACHE_MS = 6 * 60 * 60 * 1000;
const UNKNOWN_KID_COOLDOWN_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 3000;
const MAX_KEYS_BYTES = 64 * 1024;
const MIN_MODULUS_BITS = 2048;
const MAX_TOKEN_LENGTH = 8192;
const CLOCK_SKEW_MS = 60 * 1000;
const KID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const AUDIENCE_PATTERN = /^[A-Za-z0-9.-]{1,255}$/;
const NONCE_PATTERN = /^[0-9a-f]{64}$/;
const SUB_PATTERN = /^[\x21-\x7e]{1,255}$/;

async function readLimitedBody(response) {
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.length;
    if (total > MAX_KEYS_BYTES) throw new LoginError("identity_keys_unavailable");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function importAppleKeys(text) {
  const keys = new Map();
  for (const jwk of JSON.parse(text).keys) {
    if (jwk?.kty !== "RSA" || jwk.alg !== "RS256" || jwk.use !== "sig"
      || typeof jwk.kid !== "string" || !KID_PATTERN.test(jwk.kid)) {
      continue;
    }
    try {
      const key = crypto.createPublicKey({ key: { kty: jwk.kty, n: jwk.n, e: jwk.e }, format: "jwk" });
      if (key.asymmetricKeyDetails.modulusLength >= MIN_MODULUS_BITS) keys.set(jwk.kid, key);
    } catch (_) {
      // 匯入不了的公鑰略過。
    }
  }
  return keys;
}

async function fetchAppleKeys(fetchImpl) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new LoginError("identity_keys_unavailable"));
    }, FETCH_TIMEOUT_MS);
  });
  const load = async () => {
    const response = await fetchImpl(APPLE_KEYS_URL, { redirect: "error", signal: controller.signal });
    if (response.status !== 200) throw new LoginError("identity_keys_unavailable");
    const keys = importAppleKeys(await readLimitedBody(response));
    if (keys.size === 0) throw new LoginError("identity_keys_unavailable");
    return keys;
  };

  try {
    return await Promise.race([load(), timeout]);
  } catch (_) {
    // 連線或解析的原始錯誤一律不往外帶。
    throw new LoginError("identity_keys_unavailable");
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

function createAppleKeyStore({ fetchImpl, now }) {
  if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl is required");
  if (typeof now !== "function") throw new TypeError("now is required");

  let cache = null;
  let inflight = null;
  let lastUnknownKidFetchAt = null;

  // 同時多個請求只發一次連線，共用結果。
  function refresh() {
    if (!inflight) {
      inflight = fetchAppleKeys(fetchImpl)
        .then(keys => {
          cache = { keys, fetchedAt: now() };
          return keys;
        })
        .finally(() => {
          inflight = null;
        });
    }
    return inflight;
  }

  async function getKey(kid) {
    const time = now();
    if (cache && time - cache.fetchedAt < KEY_CACHE_MS) {
      const cached = cache.keys.get(kid);
      if (cached) return cached;
      if (!inflight) {
        if (lastUnknownKidFetchAt !== null && time - lastUnknownKidFetchAt < UNKNOWN_KID_COOLDOWN_MS) {
          // 冷卻中沒有真的重抓，不能斷定這把金鑰不存在。
          throw new LoginError("identity_keys_unavailable");
        }
        lastUnknownKidFetchAt = time;
      }
    }

    // 快取過期時必須重抓；重抓失敗就往外丟，不沿用過期內容。
    const key = (await refresh()).get(kid);
    if (!key) throw new LoginError("identity_invalid");
    return key;
  }

  return { getKey };
}

function parseSegment(bytes) {
  let value;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch (_) {
    throw new LoginError("identity_invalid");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new LoginError("identity_invalid");
  return value;
}

// 兩個對外函式共用的部分：格式、簽章、簽發者、對象、時間、使用者代號。
async function verifySignedClaims({ identityToken, audience, getKey, nowMs }) {
  if (typeof identityToken !== "string" || identityToken.length > MAX_TOKEN_LENGTH) {
    throw new LoginError("identity_invalid");
  }
  const parts = identityToken.split(".");
  if (parts.length !== 3) throw new LoginError("identity_invalid");
  const [headerBytes, payloadBytes, signature] = parts.map(decodeBase64Url);
  if (!headerBytes || !payloadBytes || !signature) throw new LoginError("identity_invalid");

  const header = parseSegment(headerBytes);
  if (header.alg !== "RS256" || typeof header.kid !== "string" || !KID_PATTERN.test(header.kid)
    || Object.prototype.hasOwnProperty.call(header, "crit")) {
    throw new LoginError("identity_invalid");
  }

  const key = await getKey(header.kid);
  let signed = false;
  try {
    signed = crypto.verify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), key, signature);
  } catch (_) {
    signed = false;
  }
  if (!signed) throw new LoginError("identity_invalid");

  // 驗章通過後才解析內容。
  const claims = parseSegment(payloadBytes);
  if (claims.iss !== APPLE_ISSUER) throw new LoginError("identity_invalid");
  if (typeof claims.aud !== "string" || claims.aud !== audience) throw new LoginError("identity_invalid");
  if (!Number.isFinite(claims.exp) || !(nowMs < claims.exp * 1000 + CLOCK_SKEW_MS)) {
    throw new LoginError("identity_invalid");
  }
  if (!Number.isFinite(claims.iat) || !(claims.iat * 1000 <= nowMs + CLOCK_SKEW_MS)) {
    throw new LoginError("identity_invalid");
  }
  if (typeof claims.sub !== "string" || !SUB_PATTERN.test(claims.sub)) throw new LoginError("identity_invalid");
  return claims;
}

function assertCommonInput({ audience, getKey, nowMs }) {
  if (typeof audience !== "string" || !AUDIENCE_PATTERN.test(audience)
    || typeof getKey !== "function" || !Number.isSafeInteger(nowMs)) {
    throw new LoginError("invalid_input");
  }
}

async function verifyAppleIdentityToken({ identityToken, audience, expectedNonce, getKey, nowMs }) {
  assertCommonInput({ audience, getKey, nowMs });
  if (typeof expectedNonce !== "string" || !NONCE_PATTERN.test(expectedNonce)) throw new LoginError("invalid_input");

  const claims = await verifySignedClaims({ identityToken, audience, getKey, nowMs });
  if (typeof claims.nonce !== "string" || claims.nonce !== expectedNonce) throw new LoginError("identity_invalid");
  return { sub: claims.sub };
}

// 只用在伺服器自己向 Apple 換回的權杖，不可用在 App 送來的權杖。
async function verifyAppleExchangedIdentityToken({ identityToken, audience, expectedSub, getKey, nowMs }) {
  assertCommonInput({ audience, getKey, nowMs });
  if (typeof expectedSub !== "string" || !SUB_PATTERN.test(expectedSub)) throw new LoginError("invalid_input");

  const claims = await verifySignedClaims({ identityToken, audience, getKey, nowMs });
  if (claims.sub !== expectedSub) throw new LoginError("identity_invalid");
}

module.exports = {
  APPLE_ISSUER,
  APPLE_KEYS_URL,
  createAppleKeyStore,
  verifyAppleIdentityToken,
  verifyAppleExchangedIdentityToken,
};
