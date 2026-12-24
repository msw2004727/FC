"use strict";

/**
 * Apple 推播連線與權杖：對本機假主機（真的 HTTP/2）。
 */

const crypto = require("crypto");
const apns = require("../../functions/ios-push-apns-client");
const { makeKey, startFakeApns } = require("./ios-push-apns-fake");

const { keyText, publicKey } = makeKey();
const tokenOf = () => crypto.randomBytes(32).toString("hex");
const OK = { status: 200 };

let server;
let client;
let nowOffset;

async function setup(respond, options = {}) {
  server = await startFakeApns(respond);
  nowOffset = 0;
  client = apns.createApnsClient({
    key: apns.parseApnsKey(keyText),
    origin: server.origin,
    now: () => Date.now() + nowOffset,
    requestTimeoutMs: 250,
    connectTimeoutMs: 1000,
    pingTimeoutMs: 150,
    ...options,
  });
  return { server, client };
}

afterEach(async () => {
  client?.close();
  await server?.stop();
  client = undefined;
  server = undefined;
});

const send = (extra = {}) => client.send(tokenOf(), { payload: "{}", collapseId: "c1", ...extra });
const bearerOf = (request) => request.headers.authorization.replace(/^bearer /, "");
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
const until = async (check) => {
  for (let i = 0; i < 200 && !check(); i += 1) await new Promise((r) => setTimeout(r, 5));
  expect(check()).toBe(true);
};

describe("金鑰", () => {
  const pem = JSON.parse(keyText).privateKey;
  const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
  test.each([
    ["空字串", ""], ["不是 JSON", "xx"], ["null", "null"],
    ["缺欄", JSON.stringify({ privateKey: pem, keyId: "TESTKEY000" })],
    ["代號長度不對", JSON.stringify({ privateKey: pem, keyId: "SHORT", teamId: "TESTTEAM00" })],
    ["不是 EC", JSON.stringify({ privateKey: rsa, keyId: "TESTKEY000", teamId: "TESTTEAM00" })],
  ])("%s → 固定錯誤、不帶原文", (_label, raw) => {
    expect(() => apns.parseApnsKey(raw)).toThrow(/^APNS_KEY_INVALID$/);
  });
});

describe("請求內容", () => {
  test("標頭、路徑、ES256 權杖", async () => {
    await setup(() => OK);
    const device = tokenOf();
    await expect(client.send(device, { payload: "{\"a\":1}", collapseId: "queue-1" }))
      .resolves.toMatchObject({ result: "accepted", status: 200 });
    const [request] = server.requests;
    expect(request.headers).toMatchObject({
      ":method": "POST",
      ":path": `/3/device/${device}`,
      "apns-topic": "com.toosterx.app",
      "apns-push-type": "alert",
      "apns-priority": "10",
      "apns-collapse-id": "queue-1",
    });
    const ttl = Number(request.headers["apns-expiration"]) - Math.floor(Date.now() / 1000);
    expect(ttl).toBeGreaterThan(12 * 3600 - 60);
    expect(ttl).toBeLessThanOrEqual(12 * 3600);
    expect(request.body).toBe("{\"a\":1}");
    const [head, body, signature] = bearerOf(request).split(".");
    expect(JSON.parse(Buffer.from(head, "base64url"))).toEqual({ alg: "ES256", kid: "TESTKEY000" });
    expect(JSON.parse(Buffer.from(body, "base64url")).iss).toBe("TESTTEAM00");
    expect(crypto.verify("sha256", Buffer.from(`${head}.${body}`), { key: publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(signature, "base64url"))).toBe(true);
  });

  test("collapse-id 超過 64 位元組改用雜湊", async () => {
    await setup(() => OK);
    await send({ collapseId: "x".repeat(65) });
    expect(server.requests[0].headers["apns-collapse-id"]).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("回應碼", () => {
  test.each([
    [400, "BadDeviceToken"], [400, "DeviceTokenNotForTopic"], [403, "InvalidProviderToken"],
    [404, "BadPath"], [413, "PayloadTooLarge"], [429, "TooManyRequests"], [500, "InternalServerError"],
    [503, "ServiceUnavailable"],
  ])("%i %s → rejected，不重送", async (status, reason) => {
    await setup(() => ({ status, reason }));
    await expect(send()).resolves.toMatchObject({ result: "rejected", status, reason });
    expect(server.requests).toHaveLength(1);
  });

  test("410 帶失效時間", async () => {
    await setup(() => ({ status: 410, reason: "Unregistered", timestamp: 1234567 }));
    await expect(send()).resolves.toEqual({ result: "rejected", status: 410, reason: "Unregistered", timestamp: 1234567 });
  });

  test("403 權杖過期：換權杖重送一次", async () => {
    await setup((_request, n) => (n === 1 ? { status: 403, reason: "ExpiredProviderToken" } : OK));
    let shift = 0;
    server.state.respond = (_request, n) => {
      if (n === 1) { nowOffset = shift += 2000; return { status: 403, reason: "ExpiredProviderToken" }; }
      return OK;
    };
    await expect(send()).resolves.toMatchObject({ result: "accepted" });
    expect(server.requests).toHaveLength(2);
    expect(bearerOf(server.requests[1])).not.toBe(bearerOf(server.requests[0]));
  });

  test("一直回權杖過期：只重送一次", async () => {
    await setup(() => ({ status: 403, reason: "ExpiredProviderToken" }));
    await expect(send()).resolves.toMatchObject({ result: "rejected", status: 403 });
    expect(server.requests).toHaveLength(2);
  });
});

describe("權杖與連線", () => {
  test("45 分鐘內沿用，過了就換", async () => {
    await setup(() => OK, { idlePingMs: 24 * 3600 * 1000 });
    await send();
    nowOffset = 44 * 60 * 1000;
    await send();
    nowOffset = 46 * 60 * 1000;
    await send();
    const [a, b, c] = server.requests.map(bearerOf);
    expect(b).toBe(a);
    expect(c).not.toBe(a);
    expect(server.state.sessionCount).toBe(1);
  });

  test("第一個請求成功前只有一個在途；之後並送，共用一條連線", async () => {
    const first = deferred();
    const rest = deferred();
    await setup(async (_request, n) => {
      await (n === 1 ? first.promise : rest.promise);
      return OK;
    }, { requestTimeoutMs: 3000 });
    const all = Promise.all([send(), send(), send(), send()]);
    await until(() => server.requests.length === 1);
    await new Promise((r) => setTimeout(r, 50));
    expect(server.requests).toHaveLength(1);
    first.resolve();
    await until(() => server.requests.length === 4);
    expect(server.state.maxOpen).toBe(3);
    rest.resolve();
    await expect(all).resolves.toHaveLength(4);
    expect(server.state.sessionCount).toBe(1);
  });

  test("第一則被拒：下一則接手當第一個，仍不並送", async () => {
    await setup((_request, n) => (n < 3 ? { status: 400, reason: "BadDeviceToken" } : OK));
    const results = await Promise.all([send(), send(), send(), send()]);
    expect(results.map((r) => r.result).sort()).toEqual(["accepted", "accepted", "rejected", "rejected"]);
    expect(server.requests).toHaveLength(4);
  });

  test("閒置超過 60 秒：PING 通過沿用原連線", async () => {
    await setup(() => OK);
    await send();
    nowOffset = 61 * 1000;
    await expect(send()).resolves.toMatchObject({ result: "accepted" });
    expect(server.state.sessionCount).toBe(1);
  });

  test("閒置後 PING 不回：重連再送", async () => {
    await setup(() => OK);
    await send();
    server.freeze();
    nowOffset = 61 * 1000;
    server.state.respond = () => ({ status: 500, reason: "InternalServerError" });
    // 先 PING 發現連線已死：這則從沒交給舊連線，所以是確定沒收下，不是不確定
    await expect(send()).resolves.toMatchObject({ result: "rejected", status: 500 });
    expect(server.state.sessionCount).toBe(2);
    expect(server.requests).toHaveLength(2);
  });

  test("GOAWAY 不含這一則：換連線重送一次", async () => {
    await setup((_request, n) => (n === 2 ? "goaway" : OK));
    await send();
    await expect(send()).resolves.toMatchObject({ result: "accepted" });
    expect(server.requests).toHaveLength(3);
    expect(server.state.sessionCount).toBe(2);
  });

  test("GOAWAY 之後重送被拒 → rejected（第一次確定沒被處理）", async () => {
    await setup((_request, n) => [OK, "goaway", { status: 500, reason: "InternalServerError" }][n - 1]);
    await send();
    await expect(send()).resolves.toMatchObject({ result: "rejected", status: 500 });
  });

  test("兩次都被拒絕串流 → rejected（確定沒收下）", async () => {
    await setup(() => "refuse");
    await expect(send()).resolves.toMatchObject({ result: "rejected", status: 0 });
    expect(server.requests).toHaveLength(2);
  });

  test("連不上 → rejected", async () => {
    await setup(() => OK);
    await server.stop();
    await expect(send()).resolves.toMatchObject({ result: "rejected", status: 0 });
    server = undefined;
  });

  test("逾時：同一個 collapse-id 重送一次", async () => {
    await setup((_request, n) => (n === 1 ? "hang" : OK));
    await expect(send({ collapseId: "same" })).resolves.toMatchObject({ result: "accepted" });
    expect(server.requests.map((r) => r.headers["apns-collapse-id"])).toEqual(["same", "same"]);
  });

  test("兩次逾時 → unknown，不再送", async () => {
    await setup(() => "hang");
    await expect(send()).resolves.toMatchObject({ result: "unknown" });
    expect(server.requests).toHaveLength(2);
  });

  test("逾時之後重送被拒：仍是 unknown（第一次可能已送達）", async () => {
    await setup((_request, n) => (n === 1 ? "hang" : { status: 500, reason: "InternalServerError" }));
    await expect(send()).resolves.toMatchObject({ result: "unknown", status: 500 });
  });

  test("超過期限：不送", async () => {
    await setup(() => OK);
    await expect(send({ deadlineMs: Date.now() - 1 })).resolves.toMatchObject({ result: "rejected" });
    expect(server.requests).toHaveLength(0);
  });
});
