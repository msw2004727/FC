"use strict";

// Apple 登入金鑰解析、client_secret 簽章、用授權碼換權杖、撤銷。
// parseAppleSigninKey 是純函式（只用內建 crypto），存入金鑰的腳本可以直接拿來互測。

const crypto = require("crypto");
const { LoginError } = require("./login-errors");
const { postForm, parseJsonObject } = require("./login-http");

const APPLE_APP_ID = "com.toosterx.app";
const APPLE_AUDIENCE = "https://appleid.apple.com";
const APPLE_TOKEN_URL = "https://appleid.apple.com/auth/token";
const APPLE_REVOKE_URL = "https://appleid.apple.com/auth/revoke";
const EXCHANGE_TIMEOUT_MS = 6000;
const CLIENT_SECRET_TTL_SECONDS = 5 * 60;
const SIGNATURE_BYTES = 64;
const MAX_SECRET_LENGTH = 4096;
const MAX_REFRESH_TOKEN_LENGTH = 4096;
const ID_PATTERN = /^[A-Z0-9]{10}$/;
// PEM 原文：頭尾兩行與內容之間必須是真正的換行；字面的反斜線 n 不在允許字元內。
const PEM_PATTERN = /^\s*-----BEGIN PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END PRIVATE KEY-----\s*$/;
// Apple 列出的錯誤裡，屬於我們自己設定或請求寫錯的幾種。
const CONFIG_ERRORS = Object.freeze([
  "invalid_request", "invalid_client", "unauthorized_client", "unsupported_grant_type", "invalid_scope",
]);

function encodePart(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

// 回傳的物件只有簽 client_secret 這一個方法；金鑰與兩個代號都留在閉包內。
function parseAppleSigninKey(raw) {
  if (typeof raw !== "string" || raw.length > MAX_SECRET_LENGTH) throw new LoginError("apple_config_invalid");

  const parsed = parseJsonObject(raw);
  if (!parsed || Object.keys(parsed).sort().join(",") !== "keyId,privateKey,teamId") {
    throw new LoginError("apple_config_invalid");
  }
  const { privateKey, keyId, teamId } = parsed;
  if (typeof keyId !== "string" || !ID_PATTERN.test(keyId)
    || typeof teamId !== "string" || !ID_PATTERN.test(teamId)
    || typeof privateKey !== "string" || !PEM_PATTERN.test(privateKey)) {
    throw new LoginError("apple_config_invalid");
  }

  let key;
  try {
    key = crypto.createPrivateKey(privateKey);
  } catch (_) {
    throw new LoginError("apple_config_invalid");
  }
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails.namedCurve !== "prime256v1") {
    throw new LoginError("apple_config_invalid");
  }

  return Object.freeze({
    createClientSecret(nowMs) {
      const issuedAt = Math.floor(nowMs / 1000);
      const body = `${encodePart({ alg: "ES256", kid: keyId })}.${encodePart({
        iss: teamId, iat: issuedAt, exp: issuedAt + CLIENT_SECRET_TTL_SECONDS, aud: APPLE_AUDIENCE, sub: APPLE_APP_ID,
      })}`;
      const signature = crypto.sign("sha256", Buffer.from(body), { key, dsaEncoding: "ieee-p1363" });
      if (signature.length !== SIGNATURE_BYTES) throw new LoginError("apple_config_invalid");
      return `${body}.${signature.toString("base64url")}`;
    },
  });
}

function createAppleTokenClient({ fetchImpl, signinKey, now }) {
  if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl is required");
  if (!signinKey || typeof signinKey.createClientSecret !== "function") throw new TypeError("signinKey is required");
  if (typeof now !== "function") throw new TypeError("now is required");

  const post = (url, params, timeoutMs) => postForm({
    fetchImpl,
    url,
    params: { client_id: APPLE_APP_ID, client_secret: signinKey.createClientSecret(now()), ...params },
    timeoutMs,
  });

  // 授權碼只能用一次，這裡不自動重試。原生 App 授權時沒帶 redirect_uri，所以不帶。
  async function exchangeCode(code) {
    const { status, text } = await post(APPLE_TOKEN_URL, { code, grant_type: "authorization_code" }, EXCHANGE_TIMEOUT_MS);
    const body = parseJsonObject(text);
    if (status === 200) {
      const refreshToken = body?.refresh_token;
      if (!body || typeof body.id_token !== "string"
        || (refreshToken !== undefined
          && (typeof refreshToken !== "string" || refreshToken.length > MAX_REFRESH_TOKEN_LENGTH))) {
        throw new LoginError("upstream_unavailable");
      }
      return { idToken: body.id_token, refreshToken: refreshToken || null };
    }
    if (status === 400 || status === 401) {
      if (body?.error === "invalid_grant") throw new LoginError("code_rejected");
      if (CONFIG_ERRORS.includes(body?.error)) throw new LoginError("apple_config_invalid");
    }
    throw new LoginError("upstream_unavailable");
  }

  // 只有 200 算成功；其他一律回 false，不丟錯。
  async function revoke(refreshToken, timeoutMs) {
    try {
      const { status } = await post(
        APPLE_REVOKE_URL, { token: refreshToken, token_type_hint: "refresh_token" }, timeoutMs,
      );
      return status === 200;
    } catch (_) {
      return false;
    }
  }

  return { exchangeCode, revoke };
}

module.exports = {
  APPLE_APP_ID,
  APPLE_TOKEN_URL,
  APPLE_REVOKE_URL,
  EXCHANGE_TIMEOUT_MS,
  parseAppleSigninKey,
  createAppleTokenClient,
};
