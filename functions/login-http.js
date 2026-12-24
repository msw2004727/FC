"use strict";

// 登入流程對 LINE、Apple 的表單 POST：有逾時、限制回應大小、不跟轉址。
// 任何連線問題都只回固定代碼，不帶原始錯誤。

const { LoginError } = require("./login-errors");

const MAX_RESPONSE_BYTES = 64 * 1024;

async function readLimitedText(response) {
  if (!response.body) return "";
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.length;
    if (total > MAX_RESPONSE_BYTES) throw new LoginError("upstream_unavailable");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// url 一律由呼叫端的常數提供。回傳 { status, text }；非 200 也照回，由呼叫端判斷。
async function postForm({ fetchImpl, url, params, timeoutMs }) {
  if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl is required");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new TypeError("timeoutMs is required");

  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new LoginError("upstream_unavailable"));
    }, timeoutMs);
  });
  const load = async () => {
    const response = await fetchImpl(url, {
      method: "POST",
      redirect: "error",
      signal: controller.signal,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params).toString(),
    });
    return { status: response.status, text: await readLimitedText(response) };
  };

  try {
    return await Promise.race([load(), timeout]);
  } catch (_) {
    throw new LoginError("upstream_unavailable");
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

// 解析成一般物件；不是的話回 null。解析器的原始錯誤一律丟棄。
function parseJsonObject(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch (_) {
    return null;
  }
}

module.exports = {
  MAX_RESPONSE_BYTES,
  postForm,
  parseJsonObject,
};
