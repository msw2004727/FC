"use strict";

/**
 * 本機假 Apple 主機：真的 HTTP/2（明文），前面放一個可以「斷線不通知」的 TCP 轉送。金鑰當場產生。
 */

const crypto = require("crypto");
const http2 = require("http2");
const net = require("net");

function makeKey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const keyText = JSON.stringify({
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }),
    keyId: "TESTKEY000",
    teamId: "TESTTEAM00",
  });
  return { keyText, publicKey };
}

/**
 * respond(request, stream) 決定回應：
 *   回 { status, reason, timestamp }、"hang"（不回）、"refuse"（REFUSED_STREAM）、"goaway"（GOAWAY，這則不算處理過）
 */
async function startFakeApns(initial = () => ({ status: 200 })) {
  const requests = [];
  const sessions = new Set();
  const sockets = new Set();
  const state = { respond: initial, sessionCount: 0, open: 0, maxOpen: 0 };
  const server = http2.createServer();
  server.on("session", (session) => {
    state.sessionCount += 1;
    sessions.add(session);
    session.on("error", () => {});
    session.on("close", () => sessions.delete(session));
  });
  server.on("stream", (stream, headers) => {
    stream.on("error", () => {});
    const chunks = [];
    state.open += 1;
    state.maxOpen = Math.max(state.maxOpen, state.open);
    stream.on("close", () => { state.open -= 1; });
    stream.on("data", (chunk) => chunks.push(chunk));
    stream.on("end", async () => {
      const request = { headers, body: Buffer.concat(chunks).toString("utf8"), stream };
      request.token = String(headers[":path"]).split("/").pop();
      requests.push(request);
      const answer = await state.respond(request, requests.length);
      if (stream.destroyed || stream.closed) return;
      if (answer === "hang") return;
      if (answer === "refuse") { stream.close(http2.constants.NGHTTP2_REFUSED_STREAM); return; }
      // 只處理到前一條串流（第一條串流無法這樣表示）
      if (answer === "goaway") { stream.session.goaway(http2.constants.NGHTTP2_NO_ERROR, stream.id - 2); return; }
      stream.respond({ ":status": answer.status });
      stream.end(answer.status === 200 ? "" : JSON.stringify({ reason: answer.reason, timestamp: answer.timestamp }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  const links = [];
  const proxy = net.createServer((client) => {
    const upstream = net.connect(server.address().port, "127.0.0.1");
    const link = { frozen: false };
    links.push(link);
    sockets.add(client);
    sockets.add(upstream);
    client.on("data", (chunk) => { if (!link.frozen) upstream.write(chunk); });
    upstream.on("data", (chunk) => { if (!link.frozen) client.write(chunk); });
    client.on("error", () => {});
    upstream.on("error", () => {});
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));

  return {
    origin: `http://127.0.0.1:${proxy.address().port}`,
    requests,
    state,
    // 目前所有連線之後的資料都丟掉（對方不會知道）
    freeze: () => links.forEach((link) => { link.frozen = true; }),
    async stop() {
      sessions.forEach((session) => session.destroy());
      sockets.forEach((socket) => socket.destroy());
      await Promise.all([proxy, server].map((item) => new Promise((resolve) => item.close(resolve))));
    },
  };
}

module.exports = { makeKey, startFakeApns };
