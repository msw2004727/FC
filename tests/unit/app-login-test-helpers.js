"use strict";

/**
 * App 登入（LINE／Apple）與 Apple 帳號刪除測試的共用工具。
 * 金鑰與權杖全部當場產生；對外連線一律走假的 fetch。
 */

const crypto = require("crypto");
const util = require("util");
const { createFakeFirestore, FieldValue, HttpsError } = require("./registration-callable-harness");
const { parseLoginKeyring } = require("../../functions/login-keyring");
const { issueLoginNonce } = require("../../functions/login-nonce");
const { createIosAppConsent } = require("../../functions/ios-app-consent");
const { createLineAppCustomTokenHandler } = require("../../functions/line-app-login");
const { createAppleCustomTokenHandler } = require("../../functions/apple-login");

const NOW = Date.UTC(2026, 11, 24, 4, 0, 0);
const NOW_S = NOW / 1000;
const APP_ID = "com.toosterx.app";
const LINE_CHANNEL = "2009084941";
const randomId = () => crypto.randomBytes(5).toString("hex").toUpperCase();

const appleRsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const signinPair = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const KEY_ID = randomId();
const TEAM_ID = randomId();
const SIGNIN_PEM = signinPair.privateKey.export({ type: "pkcs8", format: "pem" });
const SIGNIN_SECRET = JSON.stringify({ privateKey: SIGNIN_PEM, keyId: KEY_ID, teamId: TEAM_ID });

function makeKeyring() {
  const text = crypto.randomBytes(32).toString("base64url");
  return parseLoginKeyring(JSON.stringify({ current: 1, keys: { 1: text } }));
}

const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");

function appleIdentityToken(claims) {
  const input = `${encode({ alg: "RS256", kid: "k1" })}.${encode({
    iss: "https://appleid.apple.com", aud: APP_ID, iat: NOW_S, exp: NOW_S + 600, ...claims,
  })}`;
  return `${input}.${crypto.sign("RSA-SHA256", Buffer.from(input), appleRsa.privateKey).toString("base64url")}`;
}

function response(status, body) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return { status, body: [Buffer.from(text)] };
}

// 假的 LINE 與 Apple。各端點的回應可逐測試覆寫。
function makeRemote() {
  const calls = [];
  const remote = {
    calls,
    line: null,
    token: null,
    revoke: () => response(200, ""),
    count: kind => calls.filter(call => call.kind === kind).length,
    fetchImpl: async (url, options = {}) => {
      const params = Object.fromEntries(new URLSearchParams(options.body || ""));
      if (url.endsWith("/auth/keys")) {
        calls.push({ kind: "keys", url });
        const jwk = appleRsa.publicKey.export({ format: "jwk" });
        return response(200, { keys: [{ ...jwk, kid: "k1", alg: "RS256", use: "sig" }] });
      }
      const kind = url.includes("line.me") ? "line" : url.endsWith("/auth/token") ? "token" : "revoke";
      calls.push({ kind, url, params, options });
      return remote[kind](params);
    },
  };
  return remote;
}

const notFound = () => Object.assign(new Error("no user"), { code: "auth/user-not-found" });

function makeAuth() {
  const users = new Map();
  const auth = {
    users,
    claimWrites: 0,
    tokens: [],
    tokenClaims: [],
    fail: {},
    async getUser(uid) {
      if (auth.fail.getUser) throw auth.fail.getUser;
      if (!users.has(uid)) throw notFound();
      return { uid, ...users.get(uid) };
    },
    async createUser({ uid }) {
      if (auth.fail.createUser) throw auth.fail.createUser;
      users.set(uid, { disabled: false });
      return { uid, disabled: false };
    },
    async setCustomUserClaims(uid, claims) {
      if (auth.fail.setCustomUserClaims) throw auth.fail.setCustomUserClaims;
      auth.claimWrites += 1;
      users.set(uid, { ...users.get(uid), customClaims: claims });
    },
    async createCustomToken(uid, claims) {
      if (auth.fail.createCustomToken) throw auth.fail.createCustomToken;
      auth.tokens.push(uid);
      auth.tokenClaims.push(claims);
      return `custom-token-for-${auth.tokens.length}`;
    },
  };
  return auth;
}

function makeLogger() {
  const lines = [];
  const logger = { lines };
  for (const level of ["log", "info", "warn", "error", "debug"]) {
    logger[level] = (...args) => lines.push({ level, text: util.inspect(args, { depth: 6, breakLength: 1000 }) });
  }
  return logger;
}

/** 組出兩支登入處理函式與它們的假相依。 */
function setup({ seed = {}, appleEnabled = true, overrides = {} } = {}) {
  const fake = createFakeFirestore({
    ...(appleEnabled ? { "appleAuthConfig/runtime": { enabled: true } } : {}),
    ...seed,
  });
  const auth = makeAuth();
  const remote = makeRemote();
  const logger = makeLogger();
  const keyring = makeKeyring();
  const events = [];
  const consentApi = createIosAppConsent({ db: fake.db, FieldValue, HttpsError, logger });

  const ensureAuthUser = async uid => {
    events.push("ensureAuthUser");
    try {
      return await auth.getUser(uid);
    } catch (error) {
      if (error.code !== "auth/user-not-found") throw error;
    }
    return auth.createUser({ uid });
  };

  const common = {
    HttpsError,
    db: fake.db,
    authAdmin: auth,
    getKeyring: () => keyring,
    isLocalRequest: request => request.local === true,
    recordConsent: consentApi.recordConsent,
    ensureAuthUser,
    fetchImpl: remote.fetchImpl,
    logger,
    now: () => NOW,
  };
  const lineDeps = {
    ...common,
    findUserDocForLogin: async uid => ({ role: fake.get(`users/${uid}`)?.role || "user", docId: uid }),
    syncLineDisplayName: async (login, name) => { events.push(["name", name]); },
    ...overrides,
  };
  const appleDeps = {
    ...common,
    FieldValue,
    getSigninKey: () => SIGNIN_SECRET,
    normalizeRole: role => (typeof role === "string" && role.trim()) || "user",
    ...overrides,
  };
  const line = createLineAppCustomTokenHandler(lineDeps);
  const apple = createAppleCustomTokenHandler(appleDeps);

  const issue = purpose => issueLoginNonce({ purpose, keyring, nowMs: NOW, randomBytes: crypto.randomBytes });

  // LINE：發票券、讓假 LINE 認得這張 ID token。
  const lineRequest = (sub, { claims = {}, data = {} } = {}) => {
    const { ticket, nonce } = issue("line");
    const idToken = `aaa.${crypto.randomBytes(12).toString("base64url")}.ccc`;
    const previous = remote.line;
    remote.line = params => (params.id_token === idToken
      ? response(200, {
        iss: "https://access.line.me", aud: LINE_CHANNEL, sub, nonce, exp: NOW_S + 600, iat: NOW_S,
        name: "測試暱稱", ...claims,
      })
      : previous ? previous(params) : response(400, { error: "invalid_request" }));
    return { data: { idToken, ticket, consentVersion: "ios-1", ...data }, rawRequest: { headers: {} } };
  };

  // Apple：發票券、簽身分權杖、讓假 Apple 認得這個授權碼。
  const appleRequest = (sub, { createNew, data = {}, exchange } = {}) => {
    const { ticket, nonce } = issue("apple");
    const code = `code-${crypto.randomBytes(12).toString("hex")}`;
    const refreshToken = `refresh-${crypto.randomBytes(24).toString("hex")}`;
    const previous = remote.token;
    remote.token = params => {
      if (params.code !== code) return previous ? previous(params) : response(400, { error: "invalid_grant" });
      if (exchange) return exchange(params);
      return response(200, { id_token: appleIdentityToken({ sub }), refresh_token: refreshToken });
    };
    const request = {
      data: {
        identityToken: appleIdentityToken({ sub, nonce }),
        authorizationCode: code,
        ticket,
        consentVersion: "ios-1",
        ...(createNew === undefined ? {} : { createNew }),
        ...data,
      },
      rawRequest: { headers: {} },
    };
    request.refreshToken = refreshToken;
    return request;
  };

  return {
    fake, auth, remote, logger, keyring, events, line, apple, lineRequest, appleRequest, consentApi,
  };
}

module.exports = {
  NOW,
  NOW_S,
  APP_ID,
  LINE_CHANNEL,
  KEY_ID,
  TEAM_ID,
  SIGNIN_PEM,
  SIGNIN_SECRET,
  signinPair,
  appleIdentityToken,
  response,
  makeKeyring,
  makeRemote,
  makeAuth,
  makeLogger,
  setup,
  HttpsError,
  FieldValue,
  createFakeFirestore,
};
