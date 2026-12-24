"use strict";

/**
 * 兩支登入函式共用的前段檢查與簽發。前段案例對 LINE、Apple 兩支各跑一次。
 */

const crypto = require("crypto");
const {
  APP_LOGIN_OPTIONS, createAppLoginHandler, issueMemberSession,
} = require("../../functions/login-session");
const { toPublicLoginError, LoginError } = require("../../functions/login-errors");
const { setup, makeAuth, HttpsError } = require("./app-login-test-helpers");

const sub = () => `U${crypto.randomBytes(16).toString("hex")}`;
const touched = h => h.fake.state.reads.tx + h.fake.state.reads.direct + h.fake.state.writes.length + h.remote.calls.length;

test("函式設定：asia-east1、30 秒、256MiB、最多 5 個、不常駐", () => {
  expect(APP_LOGIN_OPTIONS).toEqual({ region: "asia-east1", timeoutSeconds: 30, memory: "256MiB", maxInstances: 5 });
});

test.each([
  ["consent_required", "failed-precondition", "APP_CONSENT_REQUIRED"],
  ["account_deleting", "permission-denied", "ACCOUNT_DELETION_IN_PROGRESS"],
  ["apple_disabled", "failed-precondition", "APPLE_LOGIN_DISABLED"],
  ["rate_limited", "resource-exhausted", "TRY_LATER"],
  ["code_rejected", "failed-precondition", "LOGIN_EXPIRED"],
  ["upstream_unavailable", "unavailable", "TRY_LATER"],
  ["apple_config_invalid", "internal", "LOGIN_UNAVAILABLE"],
  ["identity_conflict", "internal", "LOGIN_UNAVAILABLE"],
])("新錯誤代碼 %s → %s / %s", (code, type, message) => {
  const result = toPublicLoginError(new LoginError(code), HttpsError);
  expect([result.code, result.message]).toEqual([type, message]);
});

describe.each([
  ["LINE", h => h.line, h => h.lineRequest(sub())],
  ["Apple", h => h.apple, h => h.appleRequest(`apple-${sub()}`, { createNew: true })],
])("%s 的前段檢查", (_, pick, build) => {
  async function expectStopped(mutate, expected) {
    const h = setup();
    const request = build(h);
    mutate(request);
    await expect(pick(h)(request)).rejects.toMatchObject(expected);
    expect(touched(h)).toBe(0);
    expect(h.auth.tokens).toHaveLength(0);
  }

  test("本機開發來源拒絕", () => expectStopped(
    request => { request.local = true; },
    { code: "failed-precondition", message: "LOCAL_DEVELOPMENT_ORIGIN_NOT_ALLOWED" },
  ));

  test.each(["name", "displayName", "email", "uid", "fullName"])("夾帶 %s 拒絕", field => expectStopped(
    request => { request.data[field] = "x"; },
    { message: "INVALID_REQUEST" },
  ));

  test.each([undefined, "", 1, {}, ["ios-1"], "ios-2"])("同意版本 %p → 零讀寫、零連外", version => expectStopped(
    request => { request.data.consentVersion = version; },
    { code: "failed-precondition", message: "APP_CONSENT_REQUIRED" },
  ));

  test.each([undefined, "", 1, "t".repeat(201)])("票券 %p 型別或長度不符", ticket => expectStopped(
    request => { request.data.ticket = ticket; },
    { message: "INVALID_REQUEST" },
  ));

  test.each([null, undefined, "x", []])("輸入 %p 拒絕", data => expectStopped(
    request => { request.data = data; },
    { message: "INVALID_REQUEST" },
  ));

  test("同一 IP 每分鐘第 31 次被擋", async () => {
    const h = setup();
    const request = build(h);
    request.data.ticket = "bad-ticket";
    for (let i = 0; i < 30; i += 1) {
      await expect(pick(h)(request)).rejects.toMatchObject({ message: "LOGIN_REJECTED" });
    }
    await expect(pick(h)(request)).rejects.toMatchObject({ code: "resource-exhausted", message: "TRY_LATER" });
  });

  test("不讀 request.auth", async () => {
    const h = setup();
    const request = build(h);
    Object.defineProperty(request, "auth", { get() { throw new Error("auth was read"); } });
    const result = await pick(h)(request);
    expect(result.customToken).toBeDefined();
  });

  test("紀錄只有步驟、結果代碼、毫秒", async () => {
    const h = setup();
    await pick(h)(build(h));
    const own = h.logger.lines.filter(line => line.text.includes("CustomToken]"));
    expect(own).toHaveLength(1);
    expect(own[0].level).toBe("info");
    expect(own[0].text).toContain("{ step: ");
    expect(own[0].text).toContain("outcome: 'ok', ms: 0 }");
  });
});

test("沒傳本機來源檢查就不建立處理函式", () => {
  expect(() => createAppLoginHandler({ name: "x", fields: [], checkFields: () => true, run: async () => ({}), HttpsError }))
    .toThrow("isLocalRequest is required");
  expect(() => setup({ overrides: { isLocalRequest: undefined } })).toThrow("isLocalRequest");
});

describe("issueMemberSession", () => {
  async function prepare(customClaims, disabled = false) {
    const auth = makeAuth();
    const uid = sub();
    auth.users.set(uid, { disabled, customClaims });
    return { auth, uid };
  }

  test("保留既有標記，角色與來源一次寫入", async () => {
    const { auth, uid } = await prepare({ role: "user", keep: "me" });
    await issueMemberSession({ authAdmin: auth, uid, role: "admin", extraClaims: { authSource: "apple" } });
    expect(auth.users.get(uid).customClaims).toEqual({ role: "admin", keep: "me", authSource: "apple" });
    expect(auth.claimWrites).toBe(1);
  });

  test("沒變就不寫", async () => {
    const { auth, uid } = await prepare({ role: "user", authSource: "apple" });
    await issueMemberSession({ authAdmin: auth, uid, role: "user", extraClaims: { authSource: "apple" } });
    expect(auth.claimWrites).toBe(0);
    expect(auth.tokens).toEqual([uid]);
  });

  test("停用不簽發、不寫標記", async () => {
    const { auth, uid } = await prepare({}, true);
    await expect(issueMemberSession({ authAdmin: auth, uid, role: "user" }))
      .rejects.toMatchObject({ code: "account_deleting" });
    expect(auth.claimWrites + auth.tokens.length).toBe(0);
  });

  test.each(["getUser", "setCustomUserClaims", "createCustomToken"])("%s 失敗 → upstream_unavailable", async method => {
    const { auth, uid } = await prepare({});
    auth.fail[method] = new Error("backend");
    await expect(issueMemberSession({ authAdmin: auth, uid, role: "user" }))
      .rejects.toMatchObject({ code: "upstream_unavailable" });
    expect(auth.tokens).toHaveLength(0);
  });

});
