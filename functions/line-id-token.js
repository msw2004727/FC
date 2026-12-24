"use strict";

// 向 LINE 核對 ID token，回來後自己再比一次。任何一項不符或 LINE 異常都拒絕，沒有放行的路徑。

const { LoginError } = require("./login-errors");
const { postForm, parseJsonObject } = require("./login-http");

const LINE_APP_CHANNEL_ID = "2009084941";
const LINE_ISSUER = "https://access.line.me";
const LINE_VERIFY_URL = "https://api.line.me/oauth2/v2.1/verify";
const VERIFY_TIMEOUT_MS = 5000;
const MAX_TOKEN_LENGTH = 8192;
const CLOCK_SKEW_MS = 60 * 1000;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const SUB_PATTERN = /^U[0-9a-f]{32}$/;
const NONCE_PATTERN = /^[0-9a-f]{64}$/;
const REJECTED_STATUSES = Object.freeze([400, 401, 403]);

async function verifyLineIdToken({ idToken, clientId, nonce, fetchImpl, nowMs }) {
  if (typeof clientId !== "string" || !clientId || typeof nonce !== "string" || !NONCE_PATTERN.test(nonce)
    || !Number.isSafeInteger(nowMs)) {
    throw new LoginError("invalid_input");
  }
  // 不像權杖的不連 LINE。
  if (typeof idToken !== "string" || idToken.length > MAX_TOKEN_LENGTH || !TOKEN_PATTERN.test(idToken)) {
    throw new LoginError("identity_invalid");
  }

  const { status, text } = await postForm({
    fetchImpl,
    url: LINE_VERIFY_URL,
    params: { id_token: idToken, client_id: clientId, nonce },
    timeoutMs: VERIFY_TIMEOUT_MS,
  });
  if (REJECTED_STATUSES.includes(status)) throw new LoginError("identity_invalid");
  const claims = status === 200 ? parseJsonObject(text) : null;
  if (!claims) throw new LoginError("upstream_unavailable");

  if (claims.iss !== LINE_ISSUER
    || typeof claims.aud !== "string" || claims.aud !== clientId
    || claims.nonce !== nonce
    || !Number.isFinite(claims.exp) || !(nowMs < claims.exp * 1000 + CLOCK_SKEW_MS)
    || !Number.isFinite(claims.iat) || !(claims.iat * 1000 <= nowMs + CLOCK_SKEW_MS)
    || typeof claims.sub !== "string" || !SUB_PATTERN.test(claims.sub)) {
    throw new LoginError("identity_invalid");
  }

  return { sub: claims.sub, name: typeof claims.name === "string" ? claims.name : undefined };
}

module.exports = {
  LINE_APP_CHANNEL_ID,
  LINE_VERIFY_URL,
  VERIFY_TIMEOUT_MS,
  verifyLineIdToken,
};
