"use strict";

const crypto = require("crypto");
const util = require("util");
const {
  APPLE_APP_ID, APPLE_TOKEN_URL, APPLE_REVOKE_URL, parseAppleSigninKey, createAppleTokenClient,
} = require("../../functions/apple-token-client");
const {
  NOW, NOW_S, KEY_ID, TEAM_ID, SIGNIN_PEM, SIGNIN_SECRET, signinPair, response,
} = require("./app-login-test-helpers");

const secretWith = (extra = {}) => JSON.stringify({ privateKey: SIGNIN_PEM, keyId: KEY_ID, teamId: TEAM_ID, ...extra });
const rejects = raw => expect(() => parseAppleSigninKey(raw)).toThrow("apple_config_invalid");

describe("parseAppleSigninKey", () => {
  test("換行正確的 PEM 原文可解析；CRLF、結尾換行有無都可以", () => {
    expect(SIGNIN_PEM).toContain("\n");
    for (const privateKey of [SIGNIN_PEM, SIGNIN_PEM.trim(), SIGNIN_PEM.replace(/\n/g, "\r\n")]) {
      expect(typeof parseAppleSigninKey(secretWith({ privateKey })).createClientSecret).toBe("function");
    }
  });

  test("換行被轉成字面反斜線 n 要拒絕", () => {
    const literal = SIGNIN_PEM.replace(/\n/g, "\\n");
    expect(literal).not.toContain("\n");
    rejects(secretWith({ privateKey: literal }));
  });

  test("換行整個不見要拒絕", () => {
    rejects(secretWith({ privateKey: SIGNIN_PEM.replace(/\n/g, "") }));
  });

  test("只收 PKCS#8 原文：SEC1 格式、前後夾其他文字要拒絕", () => {
    rejects(secretWith({ privateKey: signinPair.privateKey.export({ type: "sec1", format: "pem" }) }));
    rejects(secretWith({ privateKey: `note\n${SIGNIN_PEM}` }));
    rejects(secretWith({ privateKey: `${SIGNIN_PEM}note` }));
  });

  test.each(["privateKey", "keyId", "teamId"])("少了 %s 要拒絕", field => {
    const value = JSON.parse(SIGNIN_SECRET);
    delete value[field];
    rejects(JSON.stringify(value));
  });

  test("多一個欄位要拒絕", () => {
    rejects(secretWith({ extra: "x" }));
  });

  test.each([
    { keyId: KEY_ID.toLowerCase().replace(/[0-9]/g, "a") },
    { keyId: "ABC" },
    { teamId: `${TEAM_ID}0` },
    { teamId: 1234567890 },
  ])("代號格式不對 %p 拒絕", extra => {
    rejects(secretWith(extra));
  });

  test("不是 P-256 私鑰要拒絕", () => {
    const pem = pair => pair.privateKey.export({ type: "pkcs8", format: "pem" });
    rejects(secretWith({ privateKey: pem(crypto.generateKeyPairSync("rsa", { modulusLength: 2048 })) }));
    rejects(secretWith({ privateKey: pem(crypto.generateKeyPairSync("ec", { namedCurve: "secp384r1" })) }));
  });

  test("壞內容的錯誤不帶原文；解析結果列舉、序列化、inspect 都看不到金鑰與代號", () => {
    const raw = `{"privateKey":"${KEY_ID}`;
    let error;
    try { parseAppleSigninKey(raw); } catch (e) { error = e; }
    expect(util.inspect(error, { showHidden: true, depth: 5 })).not.toContain(KEY_ID);
    const parsed = parseAppleSigninKey(SIGNIN_SECRET);
    const shown = util.inspect(parsed, { showHidden: true, depth: 5 }) + JSON.stringify(parsed);
    expect(Object.keys(parsed)).toEqual(["createClientSecret"]);
    for (const secret of [KEY_ID, TEAM_ID, "PRIVATE KEY"]) expect(shown).not.toContain(secret);
  });

  test("模組只用內建 crypto 與本地檔案（存入腳本可直接引用）", () => {
    const fs = require("fs");
    const path = require("path");
    for (const file of ["apple-token-client.js", "login-http.js", "login-errors.js"]) {
      const source = fs.readFileSync(path.join(__dirname, "../../functions", file), "utf8");
      for (const [, target] of source.matchAll(/require\("([^"]+)"\)/g)) {
        expect(target === "crypto" || target.startsWith("./")).toBe(true);
      }
    }
  });
});

function client(reply) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, params: Object.fromEntries(new URLSearchParams(options.body)) });
    return reply(calls.length);
  };
  const instance = createAppleTokenClient({ fetchImpl, signinKey: parseAppleSigninKey(SIGNIN_SECRET), now: () => NOW });
  return { instance, calls };
}

describe("client_secret", () => {
  test("用公鑰驗得過、欄位與時效正確、簽章 64 位元組", () => {
    const token = parseAppleSigninKey(SIGNIN_SECRET).createClientSecret(NOW);
    const [header, claims, signature] = token.split(".");
    const read = part => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    expect(read(header)).toEqual({ alg: "ES256", kid: KEY_ID });
    expect(read(claims)).toEqual({
      iss: TEAM_ID, iat: NOW_S, exp: NOW_S + 300, aud: "https://appleid.apple.com", sub: "com.toosterx.app",
    });
    const bytes = Buffer.from(signature, "base64url");
    expect(bytes).toHaveLength(64);
    expect(crypto.verify("sha256", Buffer.from(`${header}.${claims}`),
      { key: signinPair.publicKey, dsaEncoding: "ieee-p1363" }, bytes)).toBe(true);
  });
});

describe("換權杖", () => {
  const ok = () => response(200, { id_token: "i", refresh_token: "r", access_token: "a" });

  test("欄位恰好四個（不帶 redirect_uri）", async () => {
    const { instance, calls } = client(ok);
    await expect(instance.exchangeCode("the-code")).resolves.toEqual({ idToken: "i", refreshToken: "r" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(APPLE_TOKEN_URL);
    expect(Object.keys(calls[0].params).sort()).toEqual(["client_id", "client_secret", "code", "grant_type"]);
    expect(calls[0].params).toMatchObject({ client_id: APPLE_APP_ID, code: "the-code", grant_type: "authorization_code" });
  });

  test("沒給更新權杖回 null", async () => {
    const { instance } = client(() => response(200, { id_token: "i" }));
    await expect(instance.exchangeCode("c")).resolves.toEqual({ idToken: "i", refreshToken: null });
  });

  test.each([
    ["invalid_grant", "code_rejected"],
    ["invalid_request", "apple_config_invalid"],
    ["invalid_client", "apple_config_invalid"],
    ["unauthorized_client", "apple_config_invalid"],
    ["unsupported_grant_type", "apple_config_invalid"],
    ["invalid_scope", "apple_config_invalid"],
  ])("Apple 回 %s → %s，不重試", async (error, code) => {
    const { instance, calls } = client(() => response(400, { error }));
    await expect(instance.exchangeCode("c")).rejects.toMatchObject({ code });
    expect(calls).toHaveLength(1);
  });

  test.each([
    ["500", () => response(500, { error: "invalid_grant" })],
    ["429", () => response(429, "")],
    ["400 沒列出的錯誤", () => response(400, { error: "something" })],
    ["200 不是 JSON", () => response(200, "<html>")],
    ["200 沒有身分權杖", () => response(200, { refresh_token: "r" })],
    ["更新權杖不是字串", () => response(200, { id_token: "i", refresh_token: 1 })],
    ["更新權杖過長", () => response(200, { id_token: "i", refresh_token: "r".repeat(4097) })],
    ["斷線", () => { throw new Error("reset"); }],
  ])("%s → upstream_unavailable，不重試", async (_, reply) => {
    const { instance, calls } = client(reply);
    await expect(instance.exchangeCode("c")).rejects.toMatchObject({ code: "upstream_unavailable" });
    expect(calls).toHaveLength(1);
  });

  test("逾時 6 秒", async () => {
    jest.useFakeTimers();
    try {
      const { instance } = client(() => new Promise(() => {}));
      let settled = false;
      const outcome = expect(instance.exchangeCode("c").finally(() => { settled = true; }))
        .rejects.toMatchObject({ code: "upstream_unavailable" });
      await jest.advanceTimersByTimeAsync(5999);
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      await outcome;
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("撤銷", () => {
  test("帶 token_type_hint；200 才算成功", async () => {
    const { instance, calls } = client(() => response(200, ""));
    await expect(instance.revoke("rt", 1000)).resolves.toBe(true);
    expect(calls[0].url).toBe(APPLE_REVOKE_URL);
    expect(Object.keys(calls[0].params).sort()).toEqual(["client_id", "client_secret", "token", "token_type_hint"]);
    expect(calls[0].params).toMatchObject({ token: "rt", token_type_hint: "refresh_token" });
  });

  test.each([
    ["204", () => response(204, "")],
    ["400", () => response(400, { error: "invalid_client" })],
    ["500", () => response(500, "")],
    ["斷線", () => { throw new Error("reset"); }],
  ])("%s 回 false，不丟錯", async (_, reply) => {
    await expect(client(reply).instance.revoke("rt", 1000)).resolves.toBe(false);
  });

  test("逾時回 false", async () => {
    await expect(client(() => new Promise(() => {})).instance.revoke("rt", 20)).resolves.toBe(false);
  });
});
