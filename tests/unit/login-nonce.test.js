"use strict";

const crypto = require("crypto");

const { parseLoginKeyring } = require("../../functions/login-keyring");
const {
  LOGIN_NONCE_PURPOSES,
  LOGIN_NONCE_TTL_MS,
  LOGIN_NONCES_COLLECTION,
  ISSUE_LOGIN_NONCE_OPTIONS,
  issueLoginNonce,
  verifyLoginNonceTicket,
  consumeLoginNonce,
  createIssueLoginNonceHandler,
} = require("../../functions/login-nonce");

class FakeHttpsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const NOW = Date.UTC(2026, 11, 24, 3, 0, 0);
const KEY_1 = crypto.randomBytes(32).toString("base64url");
const KEY_2 = crypto.randomBytes(32).toString("base64url");
const keyringOf = (current, keys) => parseLoginKeyring(JSON.stringify({ current, keys }));
const keyring = keyringOf(1, { 1: KEY_1 });

const issue = (overrides = {}) => issueLoginNonce({
  purpose: "apple", keyring, nowMs: NOW, randomBytes: crypto.randomBytes, ...overrides,
});
const verify = (ticket, overrides = {}) => verifyLoginNonceTicket({
  ticket, purpose: "apple", keyring, nowMs: NOW, ...overrides,
});

function codeOf(fn) {
  try {
    fn();
  } catch (error) {
    return error.code;
  }
  return "accepted";
}

// 每個操作都先讓出一次執行權；create 的「檢查後寫入」本身不可被插隊。
function createFakeDb({ appleConfig, getError, createError } = {}) {
  const docs = new Map();
  const operations = [];
  if (appleConfig !== undefined) docs.set("appleAuthConfig/runtime", appleConfig);
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const ref = key => ({
    get: async () => {
      operations.push(["get", key]);
      await tick();
      if (getError) throw getError;
      const data = docs.get(key);
      return { exists: data !== undefined, data: () => data };
    },
    create: async data => {
      operations.push(["create", key]);
      await tick();
      if (createError) throw createError;
      if (docs.has(key)) throw Object.assign(new Error("already exists"), { code: 6 });
      docs.set(key, data);
    },
    set: async data => {
      operations.push(["set", key]);
      await tick();
      if (createError) throw createError;
      docs.set(key, data);
    },
  });
  return { docs, operations, collection: name => ({ doc: id => ref(`${name}/${id}`) }) };
}

describe("常數", () => {
  test("固定值", () => {
    expect(LOGIN_NONCE_PURPOSES).toEqual(["apple", "line"]);
    expect(LOGIN_NONCE_TTL_MS).toBe(15 * 60 * 1000);
    expect(LOGIN_NONCES_COLLECTION).toBe("loginNonces");
    expect(ISSUE_LOGIN_NONCE_OPTIONS).toEqual({
      region: "asia-east1", timeoutSeconds: 10, memory: "256MiB", maxInstances: 3,
    });
  });
});

describe("票券", () => {
  test("發出後驗得過，隨機值等於票券雜湊", () => {
    const issued = issue();
    const parts = issued.ticket.split(".");
    expect(parts).toHaveLength(6);
    expect(parts.slice(0, 4)).toEqual(["v1", "apple", "1", String(NOW + LOGIN_NONCE_TTL_MS)]);
    expect(Buffer.from(parts[4], "base64url")).toHaveLength(32);
    expect(Buffer.from(parts[5], "base64url")).toHaveLength(32);
    expect(issued.ticket.length).toBeLessThanOrEqual(200);
    expect(issued.nonce).toBe(crypto.createHash("sha256").update(issued.ticket).digest("hex"));
    expect(issued.expiresAtMs).toBe(NOW + LOGIN_NONCE_TTL_MS);
    expect(issued.ttlMs).toBe(LOGIN_NONCE_TTL_MS);
    expect(verify(issued.ticket)).toEqual({ nonce: issued.nonce, expiresAtMs: issued.expiresAtMs });
  });

  test("每次發出的票券都不同", () => {
    expect(issue().ticket).not.toBe(issue().ticket);
  });

  test("改任一段都拒絕", () => {
    const parts = issue().ticket.split(".");
    const flip = text => `${text[0] === "A" ? "B" : "A"}${text.slice(1)}`;
    const changes = {
      0: "v2",
      1: "line",
      2: "2",
      3: String(Number(parts[3]) - 1),
      4: flip(parts[4]),
      5: flip(parts[5]),
    };
    for (const [index, value] of Object.entries(changes)) {
      const altered = parts.slice();
      altered[index] = value;
      expect(codeOf(() => verify(altered.join(".")))).toBe("nonce_invalid");
    }
  });

  test("只改到期時間，簽章不符就拒絕", () => {
    const parts = issue().ticket.split(".");
    parts[3] = String(Number(parts[3]) + 1000);
    expect(codeOf(() => verify(parts.join(".")))).toBe("nonce_invalid");
  });

  test("別把金鑰簽的票券拒絕", () => {
    const other = keyringOf(1, { 1: KEY_2 });
    expect(codeOf(() => verify(issue({ keyring: other }).ticket))).toBe("nonce_invalid");
  });

  test.each([
    ["不是字串", 123],
    ["空字串", ""],
    ["五段", "v1.apple.1.1.x"],
    ["多一段", `${issue().ticket}.x`],
    ["尾端多字元", `${issue().ticket}A`],
    ["過長", "v".repeat(201)],
  ])("格式不符：%s", (_, ticket) => {
    expect(codeOf(() => verify(ticket))).toBe("nonce_invalid");
  });

  test("用途互換拒絕", () => {
    expect(codeOf(() => verify(issue({ purpose: "apple" }).ticket, { purpose: "line" }))).toBe("nonce_invalid");
    expect(codeOf(() => verify(issue({ purpose: "line" }).ticket, { purpose: "apple" }))).toBe("nonce_invalid");
    expect(codeOf(() => verify(issue().ticket, { purpose: undefined }))).toBe("nonce_invalid");
  });

  test("到期前一毫秒通過，剛好到期拒絕", () => {
    const { ticket, expiresAtMs } = issue();
    expect(codeOf(() => verify(ticket, { nowMs: expiresAtMs - 1 }))).toBe("accepted");
    expect(codeOf(() => verify(ticket, { nowMs: expiresAtMs }))).toBe("nonce_expired");
  });

  test("到期時間超出容許範圍拒絕", () => {
    const { ticket } = issue();
    expect(codeOf(() => verify(ticket, { nowMs: NOW - 60000 }))).toBe("accepted");
    expect(codeOf(() => verify(ticket, { nowMs: NOW - 60001 }))).toBe("nonce_invalid");
  });

  test("時間格式不對一律拒絕", () => {
    const { ticket } = issue();
    for (const nowMs of [undefined, null, NaN, "1", -1, 1.5]) {
      expect(codeOf(() => verify(ticket, { nowMs }))).toBe("invalid_input");
      expect(codeOf(() => issue({ nowMs }))).toBe("invalid_input");
    }
  });

  test("未列出的用途不發票券", () => {
    for (const purpose of [undefined, "google", "Apple", "apple.line"]) {
      expect(codeOf(() => issue({ purpose }))).toBe("invalid_input");
    }
  });

  test("未知金鑰版本拒絕", () => {
    const newer = keyringOf(2, { 1: KEY_1, 2: KEY_2 });
    expect(codeOf(() => verify(issue({ keyring: newer }).ticket))).toBe("nonce_invalid");
  });

  test("換目前版本後，舊票券在有效期內仍可用", () => {
    const old = issue();
    const rotated = keyringOf(2, { 1: KEY_1, 2: KEY_2 });
    expect(verify(old.ticket, { keyring: rotated }).nonce).toBe(old.nonce);
    expect(issue({ keyring: rotated }).ticket.split(".")[2]).toBe("2");
  });
});

describe("標記用過", () => {
  const nonce = () => crypto.randomBytes(32).toString("hex");
  const consume = (db, value, overrides = {}) =>
    consumeLoginNonce({ db, nonce: value, purpose: "apple", nowMs: NOW, ...overrides });

  test("第一次成功，文件只有三個欄位", async () => {
    const db = createFakeDb();
    const value = nonce();
    await expect(consume(db, value)).resolves.toBeUndefined();
    expect([...db.docs]).toEqual([[`loginNonces/${value}`, {
      purpose: "apple",
      usedAt: new Date(NOW),
      expiresAt: new Date(NOW + 24 * 60 * 60 * 1000),
    }]]);
    expect(db.operations).toEqual([["create", `loginNonces/${value}`]]);
  });

  test("第二次拒絕", async () => {
    const db = createFakeDb();
    const value = nonce();
    await consume(db, value);
    await expect(consume(db, value)).rejects.toMatchObject({ code: "nonce_replayed" });
  });

  test("兩個同時送只有一個成功，連跑 10 次", async () => {
    for (let round = 0; round < 10; round += 1) {
      const db = createFakeDb();
      const value = nonce();
      const results = await Promise.allSettled([consume(db, value), consume(db, value)]);
      expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
      expect(results.find(result => result.status === "rejected").reason.code).toBe("nonce_replayed");
    }
  });

  test.each([
    [6, "nonce_replayed"],
    ["already-exists", "nonce_replayed"],
    [14, "nonce_store_unavailable"],
    [undefined, "nonce_store_unavailable"],
  ])("資料庫錯誤碼 %s → %s", async (errorCode, expected) => {
    const db = createFakeDb({ createError: Object.assign(new Error("db"), { code: errorCode }) });
    const error = await consume(db, nonce()).catch(reason => reason);
    expect(error).toMatchObject({ name: "LoginError", code: expected, message: expected });
    expect(error.cause).toBeUndefined();
  });

  test("輸入格式不對不寫資料庫", async () => {
    const db = createFakeDb();
    for (const [value, overrides] of [
      ["a/b", {}], ["A".repeat(64), {}], [undefined, {}],
      [nonce(), { purpose: "other" }], [nonce(), { nowMs: undefined }],
    ]) {
      await expect(consume(db, value, overrides)).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(db.operations).toEqual([]);
  });
});

describe("發票券函式", () => {
  const request = (data, ip = "198.51.100.1") => ({ data, rawRequest: { headers: { "x-forwarded-for": ip } } });
  function setup(overrides = {}) {
    const db = overrides.db || createFakeDb({ appleConfig: { enabled: true } });
    const logger = { info: jest.fn() };
    const handler = createIssueLoginNonceHandler({
      HttpsError: FakeHttpsError, db, logger, getKeyring: () => keyring, now: () => NOW, ...overrides,
    });
    return { db, logger, handler };
  }

  test("Apple：讀一次開關、零寫入、回傳四個欄位", async () => {
    const { db, logger, handler } = setup();
    const result = await handler(request({ purpose: "apple" }));
    expect(Object.keys(result).sort()).toEqual(["expiresAtMs", "nonce", "ticket", "ttlMs"]);
    expect(result.ttlMs).toBe(15 * 60 * 1000);
    expect(result.expiresAtMs).toBe(NOW + result.ttlMs);
    expect(verify(result.ticket).nonce).toBe(result.nonce);
    expect(db.operations).toEqual([["get", "appleAuthConfig/runtime"]]);
    expect(logger.info.mock.calls).toEqual([["[issueLoginNonce]", { purpose: "apple", outcome: "ok" }]]);
  });

  test.each([
    ["關閉", { appleConfig: { enabled: false } }],
    ["不存在", {}],
    ["字串 true", { appleConfig: { enabled: "true" } }],
    ["讀取失敗", { appleConfig: { enabled: true }, getError: new Error("db") }],
  ])("Apple 開關%s → 拒絕", async (_, options) => {
    const { handler } = setup({ db: createFakeDb(options) });
    await expect(handler(request({ purpose: "apple" }))).rejects.toMatchObject({
      code: "failed-precondition", message: "APPLE_LOGIN_DISABLED",
    });
  });

  test("LINE 不讀資料庫，也不受 Apple 開關影響", async () => {
    const db = createFakeDb({ appleConfig: { enabled: false }, getError: new Error("db") });
    const { handler } = setup({ db });
    const result = await handler(request({ purpose: "line" }));
    expect(verify(result.ticket, { purpose: "line" }).nonce).toBe(result.nonce);
    expect(db.operations).toEqual([]);
  });

  test("回傳的有效時間不受注入時鐘影響", async () => {
    for (const time of [0, NOW - 3600000, NOW + 3600000]) {
      const { handler } = setup({ now: () => time });
      expect((await handler(request({ purpose: "line" }))).ttlMs).toBe(15 * 60 * 1000);
    }
  });

  test.each([
    ["沒有資料", undefined],
    ["null", null],
    ["陣列", ["apple"]],
    ["空物件", {}],
    ["多一個欄位", { purpose: "apple", extra: 1 }],
    ["錯的用途", { purpose: "google" }],
    ["用途不是字串", { purpose: ["apple"] }],
  ])("輸入%s → INVALID_REQUEST", async (_, data) => {
    const { db, handler } = setup();
    await expect(handler(request(data))).rejects.toMatchObject({ code: "invalid-argument", message: "INVALID_REQUEST" });
    expect(db.operations).toEqual([]);
  });

  test("本機開發來源拒絕", async () => {
    const { db, handler } = setup({ isLocalRequest: () => true });
    await expect(handler(request({ purpose: "apple" }))).rejects.toMatchObject({
      code: "failed-precondition", message: "LOCAL_DEVELOPMENT_ORIGIN_NOT_ALLOWED",
    });
    expect(db.operations).toEqual([]);
  });

  test("每個來源每分鐘 30 次", async () => {
    let time = NOW;
    const { logger, handler } = setup({ now: () => time });
    for (let i = 0; i < 30; i += 1) await handler(request({ purpose: "line" }));
    await expect(handler(request({ purpose: "line" }))).rejects.toMatchObject({
      code: "resource-exhausted", message: "TRY_LATER",
    });
    expect(logger.info.mock.calls.at(-1)[1]).toEqual({ purpose: "line", outcome: "throttled" });
    await expect(handler(request({ purpose: "line" }, "198.51.100.2"))).resolves.toBeDefined();
    time += 60000;
    await expect(handler(request({ purpose: "line" }))).resolves.toBeDefined();
  });

  test("金鑰設定壞掉回固定訊息", async () => {
    const { logger, handler } = setup({ getKeyring: () => parseLoginKeyring("bad") });
    await expect(handler(request({ purpose: "line" }))).rejects.toMatchObject({
      code: "internal", message: "LOGIN_UNAVAILABLE",
    });
    expect(logger.info.mock.calls.at(-1)[1]).toEqual({ purpose: "line", outcome: "keyring_invalid" });
  });

  test("紀錄失敗不影響回傳", async () => {
    const { handler } = setup({ logger: { info: () => { throw new Error("log"); } } });
    await expect(handler(request({ purpose: "line" }))).resolves.toBeDefined();
  });
});
