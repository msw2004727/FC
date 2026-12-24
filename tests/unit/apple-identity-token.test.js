"use strict";

const crypto = require("crypto");

const {
  APPLE_ISSUER,
  APPLE_KEYS_URL,
  createAppleKeyStore,
  verifyAppleIdentityToken,
  verifyAppleExchangedIdentityToken,
} = require("../../functions/apple-identity-token");

const NOW = Date.UTC(2026, 11, 24, 3, 0, 0);
const NOW_S = NOW / 1000;
const AUDIENCE = "com.toosterx.app";
const NONCE = crypto.randomBytes(32).toString("hex");
const SUB = `sub.${crypto.randomBytes(16).toString("hex")}`;
const HOUR = 60 * 60 * 1000;

const pairA = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const pairB = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const smallPair = crypto.generateKeyPairSync("rsa", { modulusLength: 1024 });
const PUBLIC = { a: pairA.publicKey, b: pairB.publicKey };
const getKey = async kid => PUBLIC[kid] || PUBLIC.a;

const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
const rsaSign = privateKey => input => crypto.sign("RSA-SHA256", Buffer.from(input), privateKey);

function makeToken({ header = {}, claims = {}, sign = rsaSign(pairA.privateKey) } = {}) {
  const input = `${encode({ alg: "RS256", kid: "a", ...header })}.${encode({
    iss: APPLE_ISSUER, aud: AUDIENCE, sub: SUB, nonce: NONCE, iat: NOW_S, exp: NOW_S + 600,
    email: "person@example.test", ...claims,
  })}`;
  return `${input}.${sign(input).toString("base64url")}`;
}

const verify = (identityToken, overrides = {}) => verifyAppleIdentityToken({
  identityToken, audience: AUDIENCE, expectedNonce: NONCE, getKey, nowMs: NOW, ...overrides,
});
const verifyExchanged = (identityToken, overrides = {}) => verifyAppleExchangedIdentityToken({
  identityToken, audience: AUDIENCE, expectedSub: SUB, getKey, nowMs: NOW, ...overrides,
});
const expectRejected = promise => expect(promise).rejects.toMatchObject({
  name: "LoginError", code: "identity_invalid", message: "identity_invalid",
});

describe("身分權杖：通過", () => {
  test("正確權杖只回 sub", async () => {
    await expect(verify(makeToken())).resolves.toStrictEqual({ sub: SUB });
  });

  test("兩把公鑰依 kid 選對", async () => {
    const token = makeToken({ header: { kid: "b" }, sign: rsaSign(pairB.privateKey) });
    await expect(verify(token)).resolves.toEqual({ sub: SUB });
  });
});

describe("身分權杖：拒絕", () => {
  const validParts = () => makeToken().split(".");

  test("簽章錯", async () => {
    await expectRejected(verify(makeToken({ sign: rsaSign(pairB.privateKey) })));
  });

  test("內容被改", async () => {
    const [header, , signature] = validParts();
    const changed = encode({ iss: APPLE_ISSUER, aud: AUDIENCE, sub: "other", nonce: NONCE, iat: NOW_S, exp: NOW_S + 600 });
    await expectRejected(verify(`${header}.${changed}.${signature}`));
  });

  test("alg 為 none", async () => {
    const [, payload] = validParts();
    await expectRejected(verify(`${encode({ alg: "none", kid: "a" })}.${payload}.`));
    await expectRejected(verify(makeToken({ header: { alg: "none" }, sign: () => Buffer.from("x") })));
  });

  test("alg 為 HS256", async () => {
    const pem = PUBLIC.a.export({ type: "spki", format: "pem" });
    const token = makeToken({ header: { alg: "HS256" }, sign: input => crypto.createHmac("sha256", pem).update(input).digest() });
    await expectRejected(verify(token));
  });

  test.each(["ES256", "rs256", "RS512"])("alg 為 %s", async alg => {
    await expectRejected(verify(makeToken({ header: { alg } })));
  });

  test.each([
    ["有 crit", { header: { crit: ["exp"] } }],
    ["沒有 kid", { header: { kid: undefined } }],
    ["kid 格式不對", { header: { kid: "a/b" } }],
    ["簽發者錯", { claims: { iss: `${APPLE_ISSUER}/` } }],
    ["沒有簽發者", { claims: { iss: undefined } }],
    ["對象錯", { claims: { aud: "com.example.other" } }],
    ["對象是陣列", { claims: { aud: [AUDIENCE] } }],
    ["對象部分相符", { claims: { aud: `x.${AUDIENCE}` } }],
    ["沒有對象", { claims: { aud: undefined } }],
    ["過期", { claims: { exp: NOW_S - 3600 } }],
    ["沒有到期時間", { claims: { exp: undefined } }],
    ["到期時間是字串", { claims: { exp: String(NOW_S + 600) } }],
    ["未來簽發", { claims: { iat: NOW_S + 3600 } }],
    ["沒有簽發時間", { claims: { iat: undefined } }],
    ["簽發時間是字串", { claims: { iat: String(NOW_S) } }],
    ["沒有隨機值", { claims: { nonce: undefined } }],
    ["隨機值錯", { claims: { nonce: "0".repeat(64) } }],
    ["隨機值是陣列", { claims: { nonce: [NONCE] } }],
    ["標示不支援隨機值且沒帶", { claims: { nonce: undefined, nonce_supported: false } }],
    ["sub 空白", { claims: { sub: "" } }],
    ["sub 是空格", { claims: { sub: " " } }],
    ["sub 含非 ASCII", { claims: { sub: "使用者" } }],
    ["sub 過長", { claims: { sub: "s".repeat(256) } }],
    ["sub 不是字串", { claims: { sub: 1 } }],
  ])("%s", async (_, options) => {
    await expectRejected(verify(makeToken(options)));
  });

  test.each([
    ["不是字串", () => 5],
    ["兩段", () => makeToken().split(".").slice(0, 2).join(".")],
    ["四段", () => `${makeToken()}.x`],
    ["尾端多字元", () => `${makeToken()}=`],
    ["尾端換行", () => `${makeToken()}\n`],
    ["超長", () => makeToken({ claims: { pad: "p".repeat(8192) } })],
    ["標頭不是 JSON", () => `${Buffer.from("no").toString("base64url")}.${validParts()[1]}.${validParts()[2]}`],
    ["標頭是 null", () => `${encode(null)}.${validParts()[1]}.${validParts()[2]}`],
  ])("格式：%s", async (_, build) => {
    await expectRejected(verify(build()));
  });

  test("內容不是 JSON", async () => {
    const input = `${encode({ alg: "RS256", kid: "a" })}.${Buffer.from("no").toString("base64url")}`;
    await expectRejected(verify(`${input}.${rsaSign(pairA.privateKey)(input).toString("base64url")}`));
  });

  test("sub 255 字通過", async () => {
    const sub = "s".repeat(255);
    await expect(verify(makeToken({ claims: { sub } }))).resolves.toEqual({ sub });
  });
});

describe("時鐘邊界", () => {
  test("exp 過 59 秒通過，過 60 秒拒絕", async () => {
    const token = makeToken({ claims: { exp: NOW_S } });
    await expect(verify(token, { nowMs: NOW + 59000 })).resolves.toBeDefined();
    await expectRejected(verify(token, { nowMs: NOW + 60000 }));
  });

  test("iat 超前 60 秒通過，61 秒拒絕", async () => {
    await expect(verify(makeToken({ claims: { iat: NOW_S + 60 } }))).resolves.toBeDefined();
    await expectRejected(verify(makeToken({ claims: { iat: NOW_S + 61 } })));
  });
});

describe("少給參數", () => {
  test.each([
    [{ audience: undefined }],
    [{ audience: "" }],
    [{ expectedNonce: undefined }],
    [{ expectedNonce: "abc" }],
    [{ nowMs: undefined }],
    [{ getKey: undefined }],
  ])("%j 丟錯，不略過", async overrides => {
    await expect(verify(makeToken(), overrides)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(verify(makeToken({ claims: { aud: undefined, nonce: undefined } }), overrides))
      .rejects.toMatchObject({ code: "invalid_input" });
  });

  test("換回的權杖少給 expectedSub 丟錯", async () => {
    await expect(verifyExchanged(makeToken(), { expectedSub: undefined })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(verifyExchanged(makeToken(), { audience: undefined })).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("換回的權杖", () => {
  test("sub 相同通過，有沒有隨機值都不看", async () => {
    await expect(verifyExchanged(makeToken())).resolves.toBeUndefined();
    await expect(verifyExchanged(makeToken({ claims: { nonce: undefined } }))).resolves.toBeUndefined();
    await expect(verifyExchanged(makeToken({ claims: { nonce: "different" } }))).resolves.toBeUndefined();
  });

  test.each([
    ["sub 不同", { claims: { sub: "other" } }],
    ["對象錯", { claims: { aud: "com.example.other" } }],
    ["簽發者錯", { claims: { iss: "https://example.test" } }],
    ["過期", { claims: { exp: NOW_S - 61 } }],
    ["簽章錯", { sign: rsaSign(pairB.privateKey) }],
  ])("%s → 拒絕", async (_, options) => {
    await expectRejected(verifyExchanged(makeToken(options)));
  });
});

describe("公鑰", () => {
  const jwk = (pair, kid, extra = {}) => ({
    ...pair.publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig", ...extra,
  });
  const respond = (body, status = 200) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

  function setup(initialKeys = [jwk(pairA, "a")]) {
    const state = { time: NOW, keys: initialKeys };
    const fetchImpl = jest.fn(async () => respond({ keys: state.keys }));
    const store = createAppleKeyStore({ fetchImpl, now: () => state.time });
    return { state, fetchImpl, store };
  }
  const unavailable = promise => expect(promise).rejects.toMatchObject({ code: "identity_keys_unavailable" });

  test("只連寫死的網址、不跟轉址，快取 6 小時", async () => {
    const { state, fetchImpl, store } = setup();
    const key = await store.getKey("a");
    expect(key.asymmetricKeyType).toBe("rsa");
    expect(fetchImpl.mock.calls[0][0]).toBe(APPLE_KEYS_URL);
    expect(APPLE_KEYS_URL).toBe("https://appleid.apple.com/auth/keys");
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({ redirect: "error" });
    state.time = NOW + 6 * HOUR - 1;
    await store.getKey("a");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    state.time = NOW + 6 * HOUR;
    await store.getKey("a");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  test("可搭配身分權杖核對，不採用權杖內指定的金鑰來源", async () => {
    const { fetchImpl, store } = setup();
    const token = makeToken({ header: { jku: "https://example.test/keys", x5u: "https://example.test/cert" } });
    await expect(verify(token, { getKey: store.getKey })).resolves.toEqual({ sub: SUB });
    expect(fetchImpl.mock.calls.map(call => call[0])).toEqual([APPLE_KEYS_URL]);
  });

  test("10 個同時請求只連一次", async () => {
    const { fetchImpl, store } = setup();
    for (let round = 0; round < 10; round += 1) {
      const fresh = setup();
      const keys = await Promise.all(Array.from({ length: 10 }, () => fresh.store.getKey("a")));
      expect(new Set(keys).size).toBe(1);
      expect(fresh.fetchImpl).toHaveBeenCalledTimes(1);
    }
    await Promise.all(Array.from({ length: 10 }, () => store.getKey("a")));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test("未知 kid：確實重抓仍沒有是不符，一分鐘冷卻內不再抓並回暫時拿不到", async () => {
    const { state, fetchImpl, store } = setup();
    await store.getKey("a");
    await expect(store.getKey("x")).rejects.toMatchObject({ code: "identity_invalid" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    state.time = NOW + 59999;
    await unavailable(store.getKey("x"));
    await unavailable(store.getKey("y"));
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await expect(store.getKey("a")).resolves.toBeDefined();
    state.time = NOW + 60000;
    await expect(store.getKey("x")).rejects.toMatchObject({ code: "identity_invalid" });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  test("同時的未知 kid 共用同一次重抓", async () => {
    const { state, fetchImpl, store } = setup();
    await store.getKey("a");
    state.keys = [jwk(pairA, "a"), jwk(pairB, "b")];
    const results = await Promise.all([store.getKey("b"), store.getKey("b"), store.getKey("b")]);
    expect(results).toHaveLength(3);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  test("沒有快取時找不到 kid 是不符", async () => {
    const { store } = setup();
    await expect(store.getKey("x")).rejects.toMatchObject({ code: "identity_invalid" });
  });

  test("換鑰後新 kid 可用", async () => {
    const { state, store } = setup();
    await store.getKey("a");
    state.keys = [jwk(pairB, "b")];
    await expect(store.getKey("b")).resolves.toBeDefined();
  });

  test("快取過期且重抓失敗就拒絕，之後恢復可再用", async () => {
    const { state, fetchImpl, store } = setup();
    await store.getKey("a");
    state.time = NOW + 6 * HOUR;
    fetchImpl.mockImplementationOnce(async () => respond("down", 500));
    await unavailable(store.getKey("a"));
    await expect(store.getKey("a")).resolves.toBeDefined();
  });

  test.each([
    ["500", () => respond({ keys: [jwk(pairA, "a")] }, 500)],
    ["轉址狀態", () => respond({ keys: [jwk(pairA, "a")] }, 302)],
    ["超大內容", () => respond({ keys: [jwk(pairA, "a")], pad: "p".repeat(64 * 1024) })],
    ["壞 JSON", () => respond("{keys")],
    ["沒有清單", () => respond({})],
    ["空清單", () => respond({ keys: [] })],
    ["1024 位元", () => respond({ keys: [jwk(smallPair, "a")] })],
    ["用途不是簽章", () => respond({ keys: [jwk(pairA, "a", { use: "enc" })] })],
    ["演算法不符", () => respond({ keys: [jwk(pairA, "a", { alg: "RS512" })] })],
    ["類型不符", () => respond({ keys: [jwk(pairA, "a", { kty: "EC" })] })],
    ["kid 格式不符", () => respond({ keys: [jwk(pairA, "a b")] })],
    ["內容缺漏", () => respond({ keys: [jwk(pairA, "a", { n: undefined })] })],
    ["沒有內容", () => new Response(null, { status: 200 })],
  ])("抓取結果 %s → 拿不到公鑰", async (_, build) => {
    const store = createAppleKeyStore({ fetchImpl: async () => build(), now: () => NOW });
    const error = await store.getKey("a").catch(reason => reason);
    expect(error).toMatchObject({ code: "identity_keys_unavailable" });
    expect(error.cause).toBeUndefined();
  });

  test("不合格的公鑰略過，合格的照用", async () => {
    const { store } = setup([null, jwk(smallPair, "s"), jwk(pairA, "a")]);
    await expect(store.getKey("a")).resolves.toBeDefined();
    await expect(store.getKey("s")).rejects.toMatchObject({ code: "identity_invalid" });
  });

  test("連線失敗", async () => {
    const store = createAppleKeyStore({ fetchImpl: async () => { throw new TypeError("redirect"); }, now: () => NOW });
    await unavailable(store.getKey("a"));
  });

  test("逾時 3 秒", async () => {
    jest.useFakeTimers();
    try {
      let signal;
      const store = createAppleKeyStore({
        fetchImpl: (url, options) => {
          signal = options.signal;
          return new Promise(() => {});
        },
        now: () => NOW,
      });
      let settled = null;
      store.getKey("a").catch(error => { settled = error.code; });
      await jest.advanceTimersByTimeAsync(2999);
      expect(settled).toBeNull();
      await jest.advanceTimersByTimeAsync(1);
      expect(settled).toBe("identity_keys_unavailable");
      expect(signal.aborted).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});
