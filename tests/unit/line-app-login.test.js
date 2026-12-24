"use strict";

const crypto = require("crypto");
const { setup } = require("./app-login-test-helpers");

const newSub = () => `U${crypto.randomBytes(16).toString("hex")}`;
const consentOf = (h, uid) => h.fake.get(`iosAppConsents/${uid}`);
const nonceDocs = h => h.fake.list("loginNonces");
const expired = { code: "failed-precondition", message: "LOGIN_EXPIRED" };
const deleting = { code: "permission-denied", message: "ACCOUNT_DELETION_IN_PROGRESS" };
const later = { code: "unavailable", message: "TRY_LATER" };

test("新會員：建登入帳號、寫同意、角色標記、簽發；不寫 users", async () => {
  const h = setup();
  const uid = newSub();
  await expect(h.line(h.lineRequest(uid))).resolves.toEqual({ customToken: "custom-token-for-1" });
  expect(h.auth.tokens).toEqual([uid]);
  expect(h.auth.users.get(uid).customClaims).toEqual({ role: "user" });
  expect(consentOf(h, uid).versions["ios-1"].via).toBe("line_login");
  expect(h.fake.has(`users/${uid}`)).toBe(false);
  expect(nonceDocs(h)).toHaveLength(1);
  expect(h.events).toEqual(["ensureAuthUser", ["name", "測試暱稱"]]);
});

test("老會員：角色照資料庫、保留既有標記", async () => {
  const uid = newSub();
  const h = setup({ seed: { [`users/${uid}`]: { role: "coach" } } });
  h.auth.users.set(uid, { disabled: false, customClaims: { keep: 1 } });
  await h.line(h.lineRequest(uid));
  expect(h.auth.users.get(uid).customClaims).toEqual({ keep: 1, role: "coach" });
});

test("冷靜期可以登入（才能撤回）", async () => {
  const uid = newSub();
  const h = setup({ seed: { [`accountDeletionRequests/${uid}`]: { state: "cooling" } } });
  h.auth.users.set(uid, { disabled: false });
  await expect(h.line(h.lineRequest(uid))).resolves.toBeDefined();
});

test.each([
  ["執行中", { state: "executing" }],
  ["執行中轉人工", { state: "manual_review", manualFrom: "executing" }],
])("登入帳號已刪、案件%s → 拒絕，不寫同意、不重建", async (_, request) => {
  const uid = newSub();
  const h = setup({ seed: { [`accountDeletionRequests/${uid}`]: request } });
  await expect(h.line(h.lineRequest(uid))).rejects.toMatchObject(deleting);
  expect(consentOf(h, uid)).toBeUndefined();
  expect(h.events).toEqual([]);
  expect(h.auth.users.has(uid)).toBe(false);
});

test("會員文件標了刪除執行中、沒有申請文件 → 拒絕，不寫同意、不重建", async () => {
  const uid = newSub();
  const h = setup({ seed: { [`users/${uid}`]: { role: "user", accountDeletionExecuting: true } } });
  await expect(h.line(h.lineRequest(uid))).rejects.toMatchObject(deleting);
  expect(consentOf(h, uid)).toBeUndefined();
  expect(h.events).toEqual([]);
  expect(h.auth.users.has(uid)).toBe(false);
});

test("停用的帳號拒絕，不寫同意", async () => {
  const uid = newSub();
  const h = setup();
  h.auth.users.set(uid, { disabled: true });
  await expect(h.line(h.lineRequest(uid))).rejects.toMatchObject(deleting);
  expect(consentOf(h, uid)).toBeUndefined();
  expect(h.auth.tokens).toHaveLength(0);
});

test("查登入帳號出其他錯 → TRY_LATER", async () => {
  const h = setup();
  h.auth.fail.getUser = Object.assign(new Error("x"), { code: "auth/internal-error" });
  const uid = newSub();
  await expect(h.line(h.lineRequest(uid))).rejects.toMatchObject(later);
  expect(consentOf(h, uid)).toBeUndefined();
});

test("LINE 拒絕或異常：票券沒用掉、什麼都不寫、不放行", async () => {
  for (const [status, expected] of [[400, { message: "LOGIN_REJECTED" }], [500, later]]) {
    const h = setup();
    const request = h.lineRequest(newSub());
    h.remote.line = () => ({ status, body: [] });
    await expect(h.line(request)).rejects.toMatchObject(expected);
    expect(h.fake.state.writes).toHaveLength(0);
    expect(h.auth.tokens).toHaveLength(0);
  }
});

test("LINE 逾時不放行", async () => {
  const h = setup();
  const request = h.lineRequest(newSub());
  h.remote.line = () => new Promise(() => {});
  jest.useFakeTimers();
  try {
    const outcome = expect(h.line(request)).rejects.toMatchObject(later);
    await jest.advanceTimersByTimeAsync(5000);
    await outcome;
  } finally {
    jest.useRealTimers();
  }
  expect(h.auth.tokens).toHaveLength(0);
});

test("同一份憑證送第二次：票券用過", async () => {
  const h = setup();
  const request = h.lineRequest(newSub());
  await h.line(request);
  await expect(h.line(request)).rejects.toMatchObject(expired);
  expect(h.auth.tokens).toHaveLength(1);
});

test("Apple 用途的票券不能走 LINE，且不連 LINE", async () => {
  const h = setup();
  const request = h.lineRequest(newSub());
  request.data.ticket = h.appleRequest("apple-sub").data.ticket;
  await expect(h.line(request)).rejects.toMatchObject({ message: "LOGIN_REJECTED" });
  expect(h.remote.count("line")).toBe(0);
});

test("同意寫入失敗 → 沒有登入憑證、沒有登入帳號", async () => {
  const h = setup({ overrides: { recordConsent: async () => { throw new Error("write failed"); } } });
  const uid = newSub();
  await expect(h.line(h.lineRequest(uid))).rejects.toMatchObject(later);
  expect(h.auth.tokens).toHaveLength(0);
  expect(h.auth.users.has(uid)).toBe(false);
});

test.each(["createUser", "setCustomUserClaims", "createCustomToken"])(
  "%s 中斷後重按，同一會員、只有一份同意",
  async method => {
    const h = setup();
    const uid = newSub();
    h.auth.fail[method] = new Error("interrupted");
    await expect(h.line(h.lineRequest(uid))).rejects.toMatchObject(later);
    const first = consentOf(h, uid).versions["ios-1"].acceptedAt;
    delete h.auth.fail[method];
    await h.line(h.lineRequest(uid));
    expect(h.auth.tokens).toEqual([uid]);
    expect(h.fake.list("iosAppConsents")).toEqual([uid]);
    expect(consentOf(h, uid).versions["ios-1"].acceptedAt).toEqual(first);
  },
);

test("紀錄與錯誤找不到權杖、票券、代號、名稱", async () => {
  const h = setup();
  const uid = newSub();
  const request = h.lineRequest(uid);
  await h.line(request);
  const error = await h.line(request).catch(e => e);
  const output = h.logger.lines.map(line => line.text).join("\n") + String(error.stack) + JSON.stringify(error);
  for (const secret of [uid, request.data.idToken, request.data.ticket, "測試暱稱"]) {
    expect(output).not.toContain(secret);
  }
});
