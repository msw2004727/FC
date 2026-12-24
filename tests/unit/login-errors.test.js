"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const util = require("util");

const FUNCTIONS_DIR = path.resolve(__dirname, "../../functions");
const { LoginError, toPublicLoginError } = require("../../functions/login-errors");
const { parseLoginKeyring } = require("../../functions/login-keyring");
const nonceModule = require("../../functions/login-nonce");
const identity = require("../../functions/apple-identity-token");
const tokenCrypto = require("../../functions/apple-refresh-token-crypto");
const memberUid = require("../../functions/apple-member-uid");

class FakeHttpsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const NEW_MODULES = [
  "login-errors.js",
  "login-keyring.js",
  "login-nonce.js",
  "apple-identity-token.js",
  "apple-refresh-token-crypto.js",
  "apple-member-uid.js",
];

describe("LoginError", () => {
  test("只帶固定代碼，多給的參數不會留在錯誤上", () => {
    const secret = crypto.randomBytes(16).toString("hex");
    const error = new LoginError("decrypt_failed", { cause: new Error(secret) });
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("LoginError");
    expect(error.code).toBe("decrypt_failed");
    expect(error.message).toBe("decrypt_failed");
    expect(error.cause).toBeUndefined();
    expect(util.inspect(error, { showHidden: true, depth: 5 })).not.toContain(secret);
  });
});

describe("toPublicLoginError", () => {
  test.each([
    ["invalid_input", "invalid-argument", "INVALID_REQUEST"],
    ["nonce_invalid", "unauthenticated", "LOGIN_REJECTED"],
    ["nonce_expired", "failed-precondition", "LOGIN_EXPIRED"],
    ["nonce_replayed", "failed-precondition", "LOGIN_EXPIRED"],
    ["nonce_store_unavailable", "unavailable", "TRY_LATER"],
    ["identity_invalid", "unauthenticated", "LOGIN_REJECTED"],
    ["identity_keys_unavailable", "unavailable", "TRY_LATER"],
    ["keyring_invalid", "internal", "LOGIN_UNAVAILABLE"],
    ["decrypt_failed", "internal", "LOGIN_UNAVAILABLE"],
    ["uid_exhausted", "internal", "LOGIN_UNAVAILABLE"],
  ])("%s → %s / %s", (code, type, message) => {
    const result = toPublicLoginError(new LoginError(code), FakeHttpsError);
    expect(result).toBeInstanceOf(FakeHttpsError);
    expect(result.code).toBe(type);
    expect(result.message).toBe(message);
  });

  test.each([
    ["一般錯誤", new Error("boom")],
    ["沒列出的代碼", new LoginError("something_else")],
    ["原型上的名稱", new LoginError("toString")],
    ["假冒代碼的一般錯誤", Object.assign(new Error("x"), { code: "identity_invalid" })],
    ["undefined", undefined],
  ])("%s → LOGIN_UNAVAILABLE", (_, input) => {
    const result = toPublicLoginError(input, FakeHttpsError);
    expect(result.code).toBe("internal");
    expect(result.message).toBe("LOGIN_UNAVAILABLE");
  });

  test("過期與用過對外相同", () => {
    const expired = toPublicLoginError(new LoginError("nonce_expired"), FakeHttpsError);
    const replayed = toPublicLoginError(new LoginError("nonce_replayed"), FakeHttpsError);
    expect([expired.code, expired.message]).toEqual([replayed.code, replayed.message]);
  });
});

describe("紀錄與錯誤不含敏感內容", () => {
  test("各種失敗路徑的錯誤與紀錄都找不到測試用的敏感值", async () => {
    const captured = [];
    const spies = ["log", "info", "warn", "error", "debug"].map(method =>
      jest.spyOn(console, method).mockImplementation((...args) => captured.push(util.inspect(args, { depth: 6 }))));
    const logger = {};
    for (const method of ["log", "info", "warn", "error", "debug"]) {
      logger[method] = (...args) => captured.push(util.inspect(args, { depth: 6 }));
    }

    const masterKey = crypto.randomBytes(32);
    const keyText = masterKey.toString("base64url");
    const keyring = parseLoginKeyring(JSON.stringify({ current: 1, keys: { 1: keyText } }));
    const sub = `sub-${crypto.randomBytes(12).toString("hex")}`;
    const email = `${crypto.randomBytes(8).toString("hex")}@example.test`;
    const refreshToken = `refresh-${crypto.randomBytes(24).toString("hex")}`;
    const uid = `U${crypto.randomBytes(16).toString("hex")}`;
    const ip = "203.0.113.77";
    const nowMs = Date.UTC(2026, 11, 24);
    const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const { ticket, nonce } = nonceModule.issueLoginNonce({
      purpose: "apple", keyring, nowMs, randomBytes: crypto.randomBytes,
    });
    const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
    const signingInput = `${encode({ alg: "RS256", kid: "k1" })}.${encode({
      iss: "https://appleid.apple.com", aud: "com.example.other", sub, email, nonce,
      iat: nowMs / 1000, exp: nowMs / 1000 + 600,
    })}`;
    const identityToken = `${signingInput}.${crypto.sign("RSA-SHA256", Buffer.from(signingInput), privateKey).toString("base64url")}`;
    const docId = memberUid.appleIdentityDocId(sub);
    const secrets = [keyText, masterKey.toString("hex"), sub, docId, email, refreshToken, uid, ticket, nonce,
      identityToken, signingInput, ip];
    const leaky = () => new Error(`${secrets.join(" ")}`);

    const errors = [];
    const attempt = async fn => {
      try {
        await fn();
      } catch (error) {
        errors.push(error);
        return;
      }
      throw new Error("expected a rejection");
    };

    await attempt(() => parseLoginKeyring(keyText));
    await attempt(() => parseLoginKeyring(`{"current":1,"keys":{"1":"${keyText}"},"x":1}`));
    await attempt(() => nonceModule.verifyLoginNonceTicket({ ticket: `${ticket}x`, purpose: "apple", keyring, nowMs }));
    await attempt(() => nonceModule.verifyLoginNonceTicket({ ticket, purpose: "line", keyring, nowMs }));
    const failingDb = { collection: () => ({ doc: () => ({ create: async () => { throw leaky(); }, get: async () => { throw leaky(); } }) }) };
    await attempt(() => nonceModule.consumeLoginNonce({ db: failingDb, nonce, purpose: "apple", nowMs }));
    await attempt(() => identity.verifyAppleIdentityToken({
      identityToken, audience: "com.toosterx.app", expectedNonce: nonce, getKey: async () => publicKey, nowMs,
    }));
    const store = identity.createAppleKeyStore({ fetchImpl: async () => { throw leaky(); }, now: () => nowMs });
    await attempt(() => store.getKey("k1"));
    await attempt(() => tokenCrypto.decryptRefreshToken({
      refreshTokenEnc: `g1.${refreshToken}.${refreshToken}.${refreshToken}`, keyVersion: 1, identityDocId: docId, keyring,
    }));
    await attempt(() => memberUid.generateAppleMemberUid({ randomBytes: () => Buffer.from(uid.slice(1), "hex"), isTaken: async () => true }));

    const request = data => ({ data, rawRequest: { headers: { "x-forwarded-for": ip } } });
    const handler = nonceModule.createIssueLoginNonceHandler({
      HttpsError: FakeHttpsError, db: failingDb, logger, getKeyring: () => { throw leaky(); },
    });
    await attempt(() => handler(request({ purpose: "apple" })));
    await attempt(() => handler(request({ purpose: "line" })));
    await attempt(() => handler(request({ purpose: ticket })));

    const okHandler = nonceModule.createIssueLoginNonceHandler({
      HttpsError: FakeHttpsError, db: failingDb, logger, getKeyring: () => keyring,
    });
    const issued = await okHandler(request({ purpose: "line" }));
    secrets.push(issued.ticket, issued.nonce);
    spies.forEach(spy => spy.mockRestore());

    const output = captured.concat(errors.map(error =>
      `${util.inspect(error, { showHidden: true, depth: 6 })} ${JSON.stringify(error)} ${error.stack}`)).join("\n");
    expect(captured.length).toBeGreaterThan(0);
    for (const error of errors) expect(error.cause).toBeUndefined();
    for (const secret of secrets) expect(output).not.toContain(secret);
  });
});

describe("範圍", () => {
  test("index.js 只透過處理函式接線", () => {
    const index = fs.readFileSync(path.join(FUNCTIONS_DIR, "index.js"), "utf8");
    const required = [...index.matchAll(/require\("\.\/((?:login|apple|line-app|line-id)[^"]*)"\)/g)].map(m => m[1]);
    expect(required.sort()).toEqual(["apple-login", "line-app-login", "login-keyring", "login-nonce", "login-session"]);
    expect(index).toContain('const { parseLoginKeyring } = require("./login-keyring");');
    expect(index).toContain('const { createIssueLoginNonceHandler, ISSUE_LOGIN_NONCE_OPTIONS } = require("./login-nonce");');
    expect(index).toContain('const { APP_LOGIN_OPTIONS } = require("./login-session");');
    for (const direct of ["apple-refresh-token-crypto", "apple-member-uid"]) expect(index).not.toContain(`./${direct}`);
  });

  test("新模組只引用內建 crypto 與本地檔案", () => {
    for (const file of NEW_MODULES) {
      const source = fs.readFileSync(path.join(FUNCTIONS_DIR, file), "utf8");
      for (const [, target] of source.matchAll(/require\("([^"]+)"\)/g)) {
        expect(target === "crypto" || target.startsWith("./")).toBe(true);
      }
    }
  });
});
