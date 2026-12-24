"use strict";

const crypto = require("crypto");
const {
  LINE_APP_CHANNEL_ID, LINE_VERIFY_URL, verifyLineIdToken,
} = require("../../functions/line-id-token");
const { NOW, NOW_S, response } = require("./app-login-test-helpers");

const NONCE = crypto.randomBytes(32).toString("hex");
const SUB = `U${crypto.randomBytes(16).toString("hex")}`;
const TOKEN = "aaa.bbb.ccc";
const good = (extra = {}) => ({
  iss: "https://access.line.me", aud: LINE_APP_CHANNEL_ID, sub: SUB, nonce: NONCE, exp: NOW_S + 600, iat: NOW_S, ...extra,
});

function run(reply, extra = {}) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, body: Object.fromEntries(new URLSearchParams(options.body)) });
    return reply();
  };
  const promise = verifyLineIdToken({
    idToken: TOKEN, clientId: LINE_APP_CHANNEL_ID, nonce: NONCE, fetchImpl, nowMs: NOW, ...extra,
  });
  return { promise, calls };
}

test("頻道固定為 2009084941；送出三個欄位；只回代號與名稱", async () => {
  expect(LINE_APP_CHANNEL_ID).toBe("2009084941");
  const { promise, calls } = run(() => response(200, good({ name: "暱稱", email: "a@example.test" })));
  await expect(promise).resolves.toEqual({ sub: SUB, name: "暱稱" });
  expect(calls).toEqual([{ url: LINE_VERIFY_URL, body: { id_token: TOKEN, client_id: "2009084941", nonce: NONCE } }]);
});

test("沒有名稱也可以", async () => {
  await expect(run(() => response(200, good())).promise).resolves.toEqual({ sub: SUB, name: undefined });
});

test.each(["iss", "aud", "sub", "nonce", "exp", "iat"])("缺少 %s 拒絕", async field => {
  const claims = good();
  delete claims[field];
  await expect(run(() => response(200, claims)).promise).rejects.toMatchObject({ code: "identity_invalid" });
});

test.each([
  ["iss 不同", { iss: "https://access.line.me/" }],
  ["aud 是正式 MINI App", { aud: "2009525300" }],
  ["aud 是審查頻道", { aud: "2009525299" }],
  ["aud 是開發頻道", { aud: "2009525298" }],
  ["aud 是陣列", { aud: [LINE_APP_CHANNEL_ID] }],
  ["nonce 不同", { nonce: "0".repeat(64) }],
  ["sub 大寫", { sub: `U${"A".repeat(32)}` }],
  ["sub 太短", { sub: "U1234" }],
  ["exp 是字串", { exp: String(NOW_S + 600) }],
  ["iat 是字串", { iat: String(NOW_S) }],
  ["過期 60 秒", { exp: NOW_S - 60 }],
  ["簽發時間超前 61 秒", { iat: NOW_S + 61 }],
])("%s 拒絕", async (_, extra) => {
  await expect(run(() => response(200, good(extra))).promise).rejects.toMatchObject({ code: "identity_invalid" });
});

test("時鐘誤差內通過", async () => {
  await expect(run(() => response(200, good({ exp: NOW_S - 59, iat: NOW_S + 60 }))).promise).resolves.toBeDefined();
});

test.each([400, 401, 403])("狀態 %i → 拒絕", async status => {
  await expect(run(() => response(status, good())).promise).rejects.toMatchObject({ code: "identity_invalid" });
});

test.each([
  ["429", () => response(429, good())],
  ["500", () => response(500, good())],
  ["503", () => response(503, "")],
  ["302", () => response(302, "")],
  ["201", () => response(201, good())],
  ["壞 JSON", () => response(200, "{")],
  ["不是物件", () => response(200, "[]")],
  ["過大", () => response(200, "a".repeat(70000))],
  ["轉址被擋", () => { throw new TypeError("redirect"); }],
])("LINE 異常（%s）一律拒絕", async (_, reply) => {
  await expect(run(reply).promise).rejects.toMatchObject({ code: "upstream_unavailable" });
});

test("LINE 不回應：5 秒後拒絕，不放行", async () => {
  jest.useFakeTimers();
  try {
    const { promise } = run(() => new Promise(() => {}));
    const outcome = expect(promise).rejects.toMatchObject({ code: "upstream_unavailable" });
    await jest.advanceTimersByTimeAsync(5000);
    await outcome;
  } finally {
    jest.useRealTimers();
  }
});

test.each([
  ["不是字串", 1],
  ["兩段", "aaa.bbb"],
  ["四段", "a.b.c.d"],
  ["有空白", "aaa.bb b.ccc"],
  ["超長", `a.${"b".repeat(8192)}.c`],
])("不像權杖（%s）不連 LINE", async (_, idToken) => {
  const { promise, calls } = run(() => response(200, good()), { idToken });
  await expect(promise).rejects.toMatchObject({ code: "identity_invalid" });
  expect(calls).toHaveLength(0);
});

test.each([{ nonce: undefined }, { clientId: "" }, { nowMs: undefined }])("少給參數 %p 丟錯，不是略過", async extra => {
  const { promise, calls } = run(() => response(200, good()), extra);
  await expect(promise).rejects.toMatchObject({ code: "invalid_input" });
  expect(calls).toHaveLength(0);
});
