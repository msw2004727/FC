"use strict";

const { MAX_RESPONSE_BYTES, postForm, parseJsonObject } = require("../../functions/login-http");

const URL_UNDER_TEST = "https://example.invalid/verify";
const post = (fetchImpl, extra = {}) => postForm({
  fetchImpl, url: URL_UNDER_TEST, params: { a: "1 2", b: "&=" }, timeoutMs: 1000, ...extra,
});

test("表單編碼、POST、不跟轉址、帶中止訊號；非 200 照回", async () => {
  let seen;
  const result = await post(async (url, options) => {
    seen = { url, options };
    return { status: 400, body: [Buffer.from("x"), Buffer.from("y")] };
  });
  expect(result).toEqual({ status: 400, text: "xy" });
  expect(seen.url).toBe(URL_UNDER_TEST);
  expect(seen.options.method).toBe("POST");
  expect(seen.options.redirect).toBe("error");
  expect(seen.options.headers["content-type"]).toBe("application/x-www-form-urlencoded");
  expect(seen.options.body).toBe("a=1+2&b=%26%3D");
  expect(seen.options.signal).toBeDefined();
});

test("沒有內容的回應回空字串", async () => {
  await expect(post(async () => ({ status: 200, body: null }))).resolves.toEqual({ status: 200, text: "" });
});

test("剛好上限可收，超過一個位元組就拒絕", async () => {
  const at = async size => post(async () => ({ status: 200, body: [Buffer.alloc(size, 97)] }));
  await expect(at(MAX_RESPONSE_BYTES)).resolves.toMatchObject({ status: 200 });
  await expect(at(MAX_RESPONSE_BYTES + 1)).rejects.toMatchObject({ code: "upstream_unavailable" });
});

test("逾時：中止連線並回固定代碼", async () => {
  let aborted = false;
  const hang = (url, options) => new Promise(() => {
    options.signal.addEventListener("abort", () => { aborted = true; });
  });
  await expect(post(hang, { timeoutMs: 20 })).rejects.toMatchObject({ code: "upstream_unavailable" });
  expect(aborted).toBe(true);
});

test("連線錯誤不帶原始錯誤", async () => {
  const error = await post(async () => { throw new Error("secret-detail"); }).catch(e => e);
  expect(error.code).toBe("upstream_unavailable");
  expect(error.message).toBe("upstream_unavailable");
  expect(error.cause).toBeUndefined();
});

test("parseJsonObject 只收一般物件", () => {
  expect(parseJsonObject('{"a":1}')).toEqual({ a: 1 });
  for (const bad of ["", "[1]", "1", "null", '"a"', "{"]) expect(parseJsonObject(bad)).toBeNull();
});
