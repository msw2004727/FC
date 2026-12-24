"use strict";

/**
 * Apple 推播連線與權杖（只用 Node 內建 http2、crypto）。
 *
 * - 一個執行個體一條連線，同時只建立一條；閒置超過 60 秒先 PING，不回就重連。
 * - 權杖（ES256）只放記憶體，45 分鐘換一次。
 * - 新連線或新權杖在第一個請求成功前只放一個在途。
 * - send() 回 { result, status, reason, timestamp }：
 *     accepted  Apple 收下（200）
 *     rejected  確定沒收下（Apple 回其他狀態，或這則從沒交出去）
 *     unknown   交出去了但沒有回應
 *   最多重送一次，重送沿用同一個 collapse-id。
 * - 本檔不記任何紀錄；回傳與錯誤不含裝置代號、權杖、金鑰、Apple 原文。
 */

const crypto = require("crypto");
const http2 = require("http2");

const APNS_ORIGIN = "https://api.push.apple.com:443";
const APNS_TOPIC = "com.toosterx.app";
const TOKEN_REFRESH_MS = 45 * 60 * 1000;
const IDLE_PING_MS = 60 * 1000;
const PING_TIMEOUT_MS = 5 * 1000;
const CONNECT_TIMEOUT_MS = 10 * 1000;
const REQUEST_TIMEOUT_MS = 10 * 1000;
const EXPIRATION_SECONDS = 12 * 60 * 60;
const MAX_RESPONSE_BYTES = 4096;
const MAX_SECRET_LENGTH = 4096;
const ID_PATTERN = /^[A-Z0-9]{10}$/;

const invalidKey = () => new Error("APNS_KEY_INVALID");

// 密鑰內容：{ privateKey, keyId, teamId }。解析錯誤一律丟棄原文。
function parseApnsKey(raw) {
  if (typeof raw !== "string" || !raw || raw.length > MAX_SECRET_LENGTH) throw invalidKey();
  let parsed;
  let key;
  try {
    parsed = JSON.parse(raw);
    key = crypto.createPrivateKey(parsed.privateKey);
  } catch {
    throw invalidKey();
  }
  if (typeof parsed.keyId !== "string" || !ID_PATTERN.test(parsed.keyId)
    || typeof parsed.teamId !== "string" || !ID_PATTERN.test(parsed.teamId)
    || key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails.namedCurve !== "prime256v1") {
    throw invalidKey();
  }
  const { keyId, teamId } = parsed;
  return Object.freeze({
    createToken(nowMs) {
      const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const body = `${encode({ alg: "ES256", kid: keyId })}.${encode({ iss: teamId, iat: Math.floor(nowMs / 1000) })}`;
      const signature = crypto.sign("sha256", Buffer.from(body), { key, dsaEncoding: "ieee-p1363" });
      return `${body}.${signature.toString("base64url")}`;
    },
  });
}

const collapseIdOf = (id) => (Buffer.byteLength(id) <= 64
  ? id : crypto.createHash("sha256").update(id).digest("hex"));

function createApnsClient({
  key,
  origin = APNS_ORIGIN,
  topic = APNS_TOPIC,
  now = Date.now,
  connect = http2.connect,
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
  connectTimeoutMs = CONNECT_TIMEOUT_MS,
  pingTimeoutMs = PING_TIMEOUT_MS,
  idlePingMs = IDLE_PING_MS,
}) {
  let current = null; // 目前的連線
  let pending = null; // 建立中或檢查中的 Promise，避免同時開兩條
  let token = null; // { value, issuedAt }

  function bearer() {
    const nowMs = now();
    if (!token || nowMs - token.issuedAt >= TOKEN_REFRESH_MS) {
      token = { value: key.createToken(nowMs), issuedAt: nowMs };
    }
    return token.value;
  }

  function discard(conn) {
    if (!conn) return;
    conn.dead = true;
    if (current === conn) current = null;
    if (!conn.session.destroyed) conn.session.destroy();
  }

  function open() {
    return new Promise((resolve, reject) => {
      let session;
      try {
        session = connect(origin);
      } catch {
        reject(new Error("APNS_CONNECT_FAILED"));
        return;
      }
      const conn = {
        session, dead: false, goawayAfter: null, lastActiveAt: now(), provenToken: null, leader: null,
      };
      const fail = () => {
        clearTimeout(timer);
        discard(conn);
        reject(new Error("APNS_CONNECT_FAILED"));
      };
      const timer = setTimeout(fail, connectTimeoutMs);
      session.on("error", () => { conn.dead = true; fail(); });
      session.on("close", () => { conn.dead = true; fail(); });
      session.on("goaway", (_code, lastStreamId) => {
        conn.dead = true;
        conn.goawayAfter = lastStreamId;
        if (current === conn) current = null;
      });
      session.once("connect", () => {
        clearTimeout(timer);
        current = conn;
        resolve(conn);
      });
    });
  }

  function ping(conn) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), pingTimeoutMs);
      const done = (ok) => { clearTimeout(timer); resolve(ok); };
      try {
        if (!conn.session.ping((error) => done(!error))) done(false);
      } catch {
        done(false);
      }
    });
  }

  async function acquire() {
    for (;;) {
      if (pending) return pending;
      const conn = current;
      if (conn && !conn.dead && !conn.session.destroyed && !conn.session.closed) {
        if (now() - conn.lastActiveAt <= idlePingMs) return conn;
        pending = ping(conn).then((ok) => {
          if (ok && !conn.dead) {
            conn.lastActiveAt = now();
            return conn;
          }
          discard(conn);
          return open();
        }).finally(() => { pending = null; });
        return pending;
      }
      discard(conn);
      pending = open().finally(() => { pending = null; });
      return pending;
    }
  }

  // 一次請求。unprocessed＝這則確定沒有被處理（可換連線重送）。
  function exchange(conn, deviceToken, headers, payload, timeoutMs) {
    return new Promise((resolve) => {
      let stream;
      try {
        stream = conn.session.request({ ...headers, ":method": "POST", ":path": `/3/device/${deviceToken}` });
      } catch {
        resolve({ unprocessed: true });
        return;
      }
      let settled = false;
      let status = 0;
      let size = 0;
      const chunks = [];
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const lost = () => {
        const refused = stream.rstCode === http2.constants.NGHTTP2_REFUSED_STREAM;
        const beyondGoaway = conn.goawayAfter !== null && (stream.id === undefined || stream.id > conn.goawayAfter);
        finish(refused || beyondGoaway ? { unprocessed: true } : { uncertain: true });
      };
      const timer = setTimeout(() => {
        finish({ uncertain: true });
        stream.close(http2.constants.NGHTTP2_CANCEL);
      }, timeoutMs);
      stream.on("response", (responseHeaders) => { status = Number(responseHeaders[":status"]) || 0; });
      stream.on("data", (chunk) => {
        size += chunk.length;
        if (size <= MAX_RESPONSE_BYTES) chunks.push(chunk);
      });
      stream.on("end", () => {
        if (!status) return;
        let body = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8")) || {};
        } catch {
          // 200 沒有本文
        }
        finish({
          status,
          reason: typeof body.reason === "string" ? body.reason : "",
          timestamp: Number.isFinite(body.timestamp) ? body.timestamp : null,
        });
      });
      stream.on("error", () => {});
      stream.on("close", () => { if (status) finish({ status, reason: "", timestamp: null }); else lost(); });
      stream.end(payload);
    });
  }

  // 第一個請求成功前只放一個在途
  async function exchangeInTurn(deviceToken, baseHeaders, payload, deadlineMs) {
    for (;;) {
      let conn;
      try {
        conn = await acquire();
      } catch {
        return { unprocessed: true };
      }
      const auth = bearer();
      if (conn.provenToken !== auth && conn.leader) {
        await conn.leader;
        continue;
      }
      const remaining = deadlineMs - now();
      if (remaining <= 0) return { expired: true };
      const headers = { ...baseHeaders, authorization: `bearer ${auth}` };
      const running = exchange(conn, deviceToken, headers, payload, Math.min(requestTimeoutMs, remaining));
      const lead = conn.provenToken !== auth;
      if (lead) conn.leader = running;
      const outcome = await running;
      if (lead) conn.leader = null;
      conn.lastActiveAt = now();
      if (outcome.status === 200) conn.provenToken = auth;
      // 沒有回應：這條連線不再沿用
      if (outcome.uncertain || outcome.unprocessed) discard(conn);
      return { ...outcome, auth };
    }
  }

  async function send(deviceToken, { payload, collapseId, deadlineMs = Number.POSITIVE_INFINITY }) {
    const headers = {
      "apns-topic": topic,
      "apns-push-type": "alert",
      "apns-priority": "10",
      "apns-expiration": String(Math.floor(now() / 1000) + EXPIRATION_SECONDS),
      "apns-collapse-id": collapseIdOf(collapseId),
    };
    let maybeDelivered = false;
    const unsettled = () => ({ result: maybeDelivered ? "unknown" : "rejected", status: 0, reason: "", timestamp: null });
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const outcome = await exchangeInTurn(deviceToken, headers, payload, deadlineMs);
      if (outcome.expired) return unsettled();
      if (outcome.unprocessed) continue;
      if (outcome.uncertain) {
        maybeDelivered = true;
        continue;
      }
      const { status, reason, timestamp } = outcome;
      if (status === 403 && reason === "ExpiredProviderToken" && attempt === 1) {
        if (token && token.value === outcome.auth) token = null;
        continue;
      }
      if (status === 200) return { result: "accepted", status, reason: "", timestamp: null };
      return { result: maybeDelivered ? "unknown" : "rejected", status, reason, timestamp };
    }
    return unsettled();
  }

  function close() {
    discard(current);
  }

  return { send, close };
}

module.exports = {
  APNS_ORIGIN,
  APNS_TOPIC,
  TOKEN_REFRESH_MS,
  IDLE_PING_MS,
  REQUEST_TIMEOUT_MS,
  parseApnsKey,
  collapseIdOf,
  createApnsClient,
};
