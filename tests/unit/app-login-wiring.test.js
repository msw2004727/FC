"use strict";

/**
 * index.js 的 App 登入接線（§3.2245）：哪支函式綁哪把密鑰、三支登入函式接到哪些相依。
 * 整份 index.js 載入；密鑰、LINE 與 Apple 的回應全部是當場產生的假值，不對外連線。
 */

const crypto = require("crypto");
const vm = require("vm");
const { loadFunctionsIndex, createFakeFirestore } = require("./registration-callable-harness");
const helpers = require("./app-login-test-helpers");
const { issueLoginNonce } = require("../../functions/login-nonce");
const { parseLoginKeyring } = require("../../functions/login-keyring");

const KEYRING_TEXT = JSON.stringify({ current: 1, keys: { 1: crypto.randomBytes(32).toString("base64url") } });
const SECRET_VALUES = { LOGIN_KEYRING: KEYRING_TEXT, APPLE_SIGNIN_KEY: helpers.SIGNIN_SECRET };

// 密鑰綁定表：這裡沒列到的匯出，一把都不可以綁。
const SECRET_BINDINGS = {
  issueLoginNonce: ["LOGIN_KEYRING"],
  createLineAppCustomToken: ["LOGIN_KEYRING"],
  createAppleCustomToken: ["APPLE_SIGNIN_KEY", "LOGIN_KEYRING"],
  accountDeletionTick: ["APPLE_SIGNIN_KEY", "LOGIN_KEYRING"],
};

const tagged = (...args) => Object.assign(args[args.length - 1], {
  __options: args.length > 1 ? args[0] : undefined,
});

const auth = helpers.makeAuth();
const { exports: fnExports, harness } = loadFunctionsIndex({
  stubs: {
    "firebase-functions/params": {
      defineSecret: name => ({ name, value: () => SECRET_VALUES[name] || "" }),
    },
    "firebase-functions/v2/https": {
      onCall: tagged, onRequest: tagged, HttpsError: helpers.HttpsError,
    },
    "firebase-functions/v2/scheduler": { onSchedule: tagged },
    "firebase-functions/v2/firestore": {
      onDocumentCreated: tagged,
      onDocumentWritten: tagged,
      onDocumentDeleted: tagged,
      onDocumentWrittenWithAuthContext: tagged,
    },
    "firebase-admin/auth": { getAuth: () => auth },
  },
});

const exportNames = Object.keys(fnExports);
const boundSecrets = name => (fnExports[name].__options?.secrets || []).map(secret => secret.name);

describe("密鑰綁定表", () => {
  test("匯出清單有載入完整，表上的函式都存在", () => {
    expect(exportNames.length).toBeGreaterThan(100);
    for (const name of Object.keys(SECRET_BINDINGS)) expect(exportNames).toContain(name);
  });

  test.each(exportNames)("%s 綁的 App 登入密鑰和表一致", (name) => {
    const bound = boundSecrets(name).filter(secret => secret in SECRET_VALUES).sort();
    expect(bound).toEqual(SECRET_BINDINGS[name] || []);
  });

  test("LOGIN_KEYRING 剛好 4 支、APPLE_SIGNIN_KEY 剛好 2 支", () => {
    const holders = secret => exportNames.filter(name => boundSecrets(name).includes(secret)).sort();
    expect(holders("LOGIN_KEYRING")).toEqual([
      "accountDeletionTick", "createAppleCustomToken", "createLineAppCustomToken", "issueLoginNonce",
    ]);
    expect(holders("APPLE_SIGNIN_KEY")).toEqual(["accountDeletionTick", "createAppleCustomToken"]);
  });

  test("三支登入函式的選項：asia-east1、不常駐", () => {
    for (const name of ["issueLoginNonce", "createLineAppCustomToken", "createAppleCustomToken"]) {
      expect(fnExports[name].__options).toMatchObject({ region: "asia-east1", memory: "256MiB" });
      expect(fnExports[name].__options.minInstances).toBeUndefined();
    }
  });
});

const keyring = parseLoginKeyring(KEYRING_TEXT);
const newUid = () => `U${crypto.randomBytes(16).toString("hex")}`;
const ticketFor = purpose => issueLoginNonce({
  purpose, keyring, nowMs: Date.now(), randomBytes: crypto.randomBytes,
});
const call = (name, data, headers = {}) => fnExports[name]({ data, rawRequest: { headers, ip: "203.0.113.5" } });
const appleData = () => ({
  identityToken: "aaa.bbb.ccc",
  authorizationCode: "code",
  ticket: ticketFor("apple").ticket,
  consentVersion: "ios-1",
  createNew: true,
});

// index.js 在主 realm 執行，它看到的 fetch 要在主 realm 換掉。
const mainGlobal = vm.runInThisContext("globalThis");
const originalFetch = mainGlobal.fetch;
const remote = helpers.makeRemote();
beforeAll(() => { mainGlobal.fetch = (...args) => remote.fetchImpl(...args); });
afterAll(() => { mainGlobal.fetch = originalFetch; });

describe("本機開發來源三支都拒絕", () => {
  test.each([
    ["issueLoginNonce", () => ({ purpose: "line" })],
    ["createLineAppCustomToken", () => ({ idToken: "a.b.c", ticket: ticketFor("line").ticket, consentVersion: "ios-1" })],
    ["createAppleCustomToken", appleData],
  ])("%s", async (name, data) => {
    harness.current = createFakeFirestore({ "appleAuthConfig/runtime": { enabled: true } });
    await expect(call(name, data(), { origin: "http://localhost:5173" })).rejects.toMatchObject({
      code: "failed-precondition", message: "LOCAL_DEVELOPMENT_ORIGIN_NOT_ALLOWED",
    });
    expect(harness.current.state.writes).toEqual([]);
  });
});

describe("Apple 開關關閉", () => {
  test.each([
    ["沒有設定文件", {}],
    ["enabled 是 false", { "appleAuthConfig/runtime": { enabled: false } }],
    ["enabled 是字串", { "appleAuthConfig/runtime": { enabled: "true" } }],
  ])("%s：createAppleCustomToken 拒絕、零寫入、不連外、不建帳號", async (_, seed) => {
    harness.current = createFakeFirestore(seed);
    const callsBefore = remote.calls.length;
    await expect(call("createAppleCustomToken", appleData())).rejects.toMatchObject({
      code: "failed-precondition", message: "APPLE_LOGIN_DISABLED",
    });
    expect(harness.current.state.writes).toEqual([]);
    expect(remote.calls).toHaveLength(callsBefore);
    expect(auth.tokens).toEqual([]);
  });

  test("issueLoginNonce 的 apple 用途一併拒絕", async () => {
    harness.current = createFakeFirestore({});
    await expect(call("issueLoginNonce", { purpose: "apple" })).rejects.toMatchObject({ message: "APPLE_LOGIN_DISABLED" });
  });
});

describe("接線走得通", () => {
  test("發票券 → LINE 登入：同意紀錄、角色標記、LINE 暱稱都寫到", async () => {
    const uid = newUid();
    harness.current = createFakeFirestore({ [`users/${uid}`]: { uid, role: "coach" } });
    const { ticket, nonce } = await call("issueLoginNonce", { purpose: "line" });
    const nowS = Math.floor(Date.now() / 1000);
    remote.line = () => helpers.response(200, {
      iss: "https://access.line.me", aud: helpers.LINE_CHANNEL, sub: uid, nonce,
      iat: nowS, exp: nowS + 600, name: "接線測試",
    });

    const out = await call("createLineAppCustomToken", { idToken: "aaa.bbb.ccc", ticket, consentVersion: "ios-1" });

    expect(out.customToken).toEqual(expect.any(String));
    expect(auth.tokens.at(-1)).toBe(uid);
    expect(auth.users.get(uid).customClaims).toEqual({ role: "coach" });
    expect(auth.tokenClaims.at(-1)).toBeUndefined();
    expect(harness.current.get(`iosAppConsents/${uid}`)).toBeDefined();
    expect(harness.current.get(`users/${uid}`).lineDisplayName).toBe("接線測試");
  });

  test("Apple 開啟時建新會員：對照、來源、同意、帳號", async () => {
    harness.current = createFakeFirestore({ "appleAuthConfig/runtime": { enabled: true } });
    const sub = `001.${crypto.randomBytes(12).toString("hex")}`;
    const { ticket, nonce } = await call("issueLoginNonce", { purpose: "apple" });
    const nowS = Math.floor(Date.now() / 1000);
    const times = { iat: nowS, exp: nowS + 600 };
    remote.token = () => helpers.response(200, {
      id_token: helpers.appleIdentityToken({ sub, ...times }),
      refresh_token: crypto.randomBytes(24).toString("hex"),
    });

    const out = await call("createAppleCustomToken", {
      identityToken: helpers.appleIdentityToken({ sub, nonce, ...times }),
      authorizationCode: "code",
      ticket,
      consentVersion: "ios-1",
      createNew: true,
    });

    expect(out.customToken).toEqual(expect.any(String));
    const uid = auth.tokens.at(-1);
    expect(auth.users.get(uid).customClaims).toEqual({ role: "user", authSource: "apple" });
    expect(auth.tokenClaims.at(-1)).toEqual({ authSource: "apple" });
    expect(harness.current.get(`authSources/${uid}`)).toMatchObject({ provider: "apple" });
    expect(harness.current.get(`iosAppConsents/${uid}`)).toBeDefined();
  });
});
