"use strict";

/**
 * iPhone App 補充說明的同意紀錄（後端）：版本驗證、文件計算、Callable iosAppConsent、交易內共用函式。
 * 假 Firestore 沿用 registration-callable-harness；併發與伺服器時間另在 tests/emulator/ 以真模擬器驗。
 */

const {
  createFakeFirestore, loadFunctionsIndex, FieldValue, HttpsError,
} = require("./registration-callable-harness");
const consent = require("../../functions/ios-app-consent");
const { GUARD_MODE, MODES } = require("../../functions/reviewer-call-guard");

const UID_A = `U${"a".repeat(32)}`;
const UID_B = `U${"b".repeat(32)}`;
const REVIEWER_UID = `U${"0".repeat(28)}0091`;
const VERSION = "ios-1";
const NOW = Date.UTC(2026, 11, 24, 4, 0, 0); // 台北 2026-12-24 12:00
const DAY = 24 * 60 * 60 * 1000;
const pathOf = (uid) => `iosAppConsents/${uid}`;

const userSeed = (...uids) => Object.fromEntries(uids.map((uid) => [`users/${uid}`, { role: "user" }]));
const acceptedDoc = (extra = {}) => ({
  schema: 1,
  versions: { [VERSION]: { acceptedAt: "first-time", via: "line_login" } },
  updatedAt: "first-time",
  ...extra,
});

function makeLogger() {
  const lines = [];
  const push = (...args) => lines.push(JSON.stringify(args));
  return { lines, info: push, warn: push, error: push, log: push };
}

function setup(seed = userSeed(UID_A, UID_B), extra = {}) {
  const fake = createFakeFirestore(seed);
  const logger = makeLogger();
  let nowMs = NOW;
  const api = consent.createIosAppConsent({
    db: fake.db, FieldValue, HttpsError, logger, now: () => nowMs, ...extra,
  });
  const call = (uid, data) => api.handler({ auth: uid ? { uid, token: {} } : null, data });
  return { fake, logger, api, call, setNow: (value) => { nowMs = value; } };
}

const reads = (fake) => fake.state.reads.tx + fake.state.reads.direct;
const reject = (code, message) => expect.objectContaining({ code, message });
const REQUIRED = reject("failed-precondition", "APP_CONSENT_REQUIRED");
const NOT_ELIGIBLE = reject("failed-precondition", "ACCOUNT_NOT_ELIGIBLE");

describe("版本常數", () => {
  test("要求版本在收件清單內，清單每一版格式正確且有全文雜湊欄位", () => {
    expect(consent.ACCEPTED).toContain(consent.CURRENT);
    for (const version of consent.ACCEPTED) {
      expect(version).toMatch(/^ios-[1-9][0-9]{0,2}$/);
      expect(typeof consent.TEXT_SHA256[version]).toBe("string");
    }
    expect(Object.keys(consent.TEXT_SHA256).sort()).toEqual([...consent.ACCEPTED].sort());
  });

  test("可寫入的來源恰好三個、每日寫入上限 20", () => {
    expect([...consent.VIA]).toEqual(["line_login", "apple_login", "in_app"]);
    expect(consent.DAILY_WRITE_LIMIT).toBe(20);
  });

  test("未定稿檢查：佔位值、長度不足、大寫、缺欄位都列出；64 位小寫十六進位才過", () => {
    const find = (table) => consent.findUnfinalizedVersions(["ios-1", "ios-2"], table);
    expect(find({ "ios-1": "a".repeat(64), "ios-2": "b".repeat(64) })).toEqual([]);
    expect(find({ "ios-1": consent.TEXT_PENDING, "ios-2": "a".repeat(63) })).toEqual(["ios-1", "ios-2"]);
    expect(find({ "ios-1": "A".repeat(64) })).toEqual(["ios-1", "ios-2"]);
  });

  test.each([
    undefined, null, "", 1, {}, ["ios-1"], "ios-2", "IOS-1", "Ios-1", "ios-01", "ios-1 ", "ios-1000",
  ])("isAcceptedVersion 拒絕 %p", (value) => {
    expect(consent.isAcceptedVersion(value)).toBe(false);
  });
});

describe("純函式：判斷有效與計算下一份文件", () => {
  test("有效＝有要求的版本且沒有撤回", () => {
    expect(consent.isConsentValid(acceptedDoc(), VERSION)).toBe(true);
    expect(consent.isConsentValid(acceptedDoc({ withdrawnAt: "x" }), VERSION)).toBe(false);
    expect(consent.isConsentValid(acceptedDoc(), "ios-2")).toBe(false);
    for (const bad of [null, undefined, {}, { versions: null }, { versions: [] }, { versions: { [VERSION]: null } }]) {
      expect(consent.isConsentValid(bad, VERSION)).toBe(false);
    }
  });

  test("沒有文件 → 新文件；已有效 → null（不寫）", () => {
    expect(consent.buildAcceptedDoc({ existing: null, version: VERSION, via: "in_app", stamp: "T" })).toEqual({
      schema: 1, versions: { [VERSION]: { acceptedAt: "T", via: "in_app" } }, updatedAt: "T",
    });
    expect(consent.buildAcceptedDoc({ existing: acceptedDoc(), version: VERSION, via: "in_app", stamp: "T" })).toBeNull();
  });

  test("新版本不覆蓋舊版本的時間", () => {
    const next = consent.buildAcceptedDoc({ existing: acceptedDoc(), version: "ios-2", via: "in_app", stamp: "T2" });
    expect(next.versions[VERSION]).toEqual({ acceptedAt: "first-time", via: "line_login" });
    expect(next.versions["ios-2"]).toEqual({ acceptedAt: "T2", via: "in_app" });
  });

  test("撤回後再同意：清掉 withdrawnAt，該版本時間改新的，其他版本與寫入計數保留", () => {
    const existing = acceptedDoc({
      withdrawnAt: "W",
      writeQuota: { day: "20261224", count: 2 },
    });
    existing.versions["ios-9"] = { acceptedAt: "old", via: "apple_login" };
    const next = consent.buildAcceptedDoc({ existing, version: VERSION, via: "apple_login", stamp: "T3" });
    expect(next).not.toHaveProperty("withdrawnAt");
    expect(next.versions[VERSION]).toEqual({ acceptedAt: "T3", via: "apple_login" });
    expect(next.versions["ios-9"]).toEqual({ acceptedAt: "old", via: "apple_login" });
    expect(next.writeQuota).toEqual({ day: "20261224", count: 2 });
  });

  test("來源不在三個值內 → 丟錯", () => {
    expect(() => consent.buildAcceptedDoc({ existing: null, version: VERSION, via: "web", stamp: "T" })).toThrow();
  });
});

describe("Callable：輸入與身分", () => {
  test("未登入 → unauthenticated，零讀寫", async () => {
    const { fake, call } = setup();
    await expect(call(null, { action: "status" })).rejects.toEqual(reject("unauthenticated", "UNAUTHENTICATED"));
    expect(reads(fake)).toBe(0);
    expect(fake.state.writes).toEqual([]);
  });

  test.each([
    ["沒帶", { action: "accept" }],
    ["空字串", { action: "accept", version: "" }],
    ["數字", { action: "accept", version: 1 }],
    ["物件", { action: "accept", version: { v: "ios-1" } }],
    ["未知版本", { action: "accept", version: "ios-2" }],
    ["只差大小寫", { action: "accept", version: "IOS-1" }],
  ])("accept 版本%s → APP_CONSENT_REQUIRED，零讀寫", async (_label, data) => {
    const { fake, call } = setup();
    await expect(call(UID_A, data)).rejects.toEqual(REQUIRED);
    expect(reads(fake)).toBe(0);
    expect(fake.state.writes).toEqual([]);
  });

  test.each([
    ["沒有資料", undefined],
    ["陣列", []],
    ["未知動作", { action: "delete" }],
    ["夾帶別人的代號", { action: "accept", version: VERSION, uid: UID_B }],
    ["夾帶時間", { action: "accept", version: VERSION, acceptedAt: 1 }],
    ["status 夾帶代號", { action: "status", uid: UID_B }],
    ["withdraw 夾帶代號", { action: "withdraw", uid: UID_B }],
  ])("%s → INVALID_REQUEST，零讀寫", async (_label, data) => {
    const { fake, call } = setup();
    await expect(call(UID_A, data)).rejects.toEqual(reject("invalid-argument", "INVALID_REQUEST"));
    expect(reads(fake)).toBe(0);
    expect(fake.state.writes).toEqual([]);
  });
});

describe("Callable：status／accept／withdraw", () => {
  test("status：沒有紀錄 false、有紀錄 true、已撤回 false；各讀 1、不寫", async () => {
    for (const [doc, accepted] of [[null, false], [acceptedDoc(), true], [acceptedDoc({ withdrawnAt: "W" }), false]]) {
      const { fake, call } = setup(doc ? { [pathOf(UID_A)]: doc } : {});
      await expect(call(UID_A, { action: "status" })).resolves.toEqual({ accepted, currentVersion: VERSION });
      expect(reads(fake)).toBe(1);
      expect(fake.state.writes).toEqual([]);
    }
  });

  test("status 讀取失敗 → TRY_LATER，不回 accepted", async () => {
    const { fake, call } = setup();
    fake.db.collection = () => ({ doc: () => ({ get: async () => { throw Object.assign(new Error("x"), { code: 14 }); } }) });
    await expect(call(UID_A, { action: "status" })).rejects.toEqual(reject("unavailable", "TRY_LATER"));
  });

  test("accept 第一次：讀 3 寫 1，時間是伺服器時間、via＝in_app，不存其他資料", async () => {
    const { fake, call } = setup();
    await expect(call(UID_A, { action: "accept", version: VERSION }))
      .resolves.toEqual({ accepted: true, currentVersion: VERSION });
    expect(reads(fake)).toBe(3);
    expect(fake.state.writes.map((w) => w.path)).toEqual([pathOf(UID_A)]);
    const doc = fake.get(pathOf(UID_A));
    expect(Object.keys(doc).sort()).toEqual(["schema", "updatedAt", "versions", "writeQuota"]);
    expect(doc.versions[VERSION].via).toBe("in_app");
    expect(doc.versions[VERSION].acceptedAt).toEqual(FieldValue.serverTimestamp());
    expect(doc.writeQuota).toEqual({ day: "20261224", count: 1 });
  });

  test("accept 已有版本：不寫、不覆蓋時間", async () => {
    const { fake, call } = setup({ ...userSeed(UID_A), [pathOf(UID_A)]: acceptedDoc() });
    await expect(call(UID_A, { action: "accept", version: VERSION }))
      .resolves.toEqual({ accepted: true, currentVersion: VERSION });
    expect(fake.state.writes).toEqual([]);
    expect(fake.get(pathOf(UID_A))).toEqual(acceptedDoc());
  });

  test("withdraw：讀 1 寫 1，寫 withdrawnAt；版本紀錄留著；再撤一次不寫", async () => {
    const { fake, call } = setup({ ...userSeed(UID_A), [pathOf(UID_A)]: acceptedDoc() });
    await expect(call(UID_A, { action: "withdraw" }))
      .resolves.toEqual({ accepted: false, currentVersion: VERSION });
    expect(reads(fake)).toBe(1);
    const doc = fake.get(pathOf(UID_A));
    expect(doc.withdrawnAt).toBeDefined();
    expect(doc.versions).toEqual(acceptedDoc().versions);
    await call(UID_A, { action: "withdraw" });
    expect(fake.state.writes).toHaveLength(1);
  });

  test("withdraw 沒有紀錄：不建立文件", async () => {
    const { fake, call } = setup();
    await call(UID_A, { action: "withdraw" });
    expect(fake.state.writes).toEqual([]);
    expect(fake.has(pathOf(UID_A))).toBe(false);
  });

  test("撤回後再同意：清掉 withdrawnAt、時間換新", async () => {
    const { fake, call } = setup({ ...userSeed(UID_A), [pathOf(UID_A)]: acceptedDoc() });
    await call(UID_A, { action: "withdraw" });
    await call(UID_A, { action: "accept", version: VERSION });
    const doc = fake.get(pathOf(UID_A));
    expect(doc).not.toHaveProperty("withdrawnAt");
    expect(doc.versions[VERSION]).toEqual({ acceptedAt: FieldValue.serverTimestamp(), via: "in_app" });
  });

  test("之後接裝置代號：withdraw 在同一筆交易刪除傳回的參照", async () => {
    const seed = {
      ...userSeed(UID_A),
      [pathOf(UID_A)]: acceptedDoc(),
      "iosPushDevices/d1": { uid: UID_A },
      "iosPushDevices/d2": { uid: UID_B },
    };
    const fake = createFakeFirestore(seed);
    const listPushDeviceRefs = async (tx, uid) => {
      const snap = await tx.get(fake.db.collection("iosPushDevices").where("uid", "==", uid));
      return snap.docs.map((d) => d.ref);
    };
    const api = consent.createIosAppConsent({
      db: fake.db, FieldValue, HttpsError, logger: makeLogger(), now: () => NOW, listPushDeviceRefs,
    });
    await api.handler({ auth: { uid: UID_A }, data: { action: "withdraw" } });
    expect(fake.has("iosPushDevices/d1")).toBe(false);
    expect(fake.has("iosPushDevices/d2")).toBe(true);
    expect(new Set(fake.state.writes.map((w) => w.commit)).size).toBe(1);
  });

  test("換人：甲同意、乙沒有紀錄；乙同意記在乙名下，甲不變", async () => {
    const { fake, call } = setup();
    await call(UID_A, { action: "accept", version: VERSION });
    const before = fake.get(pathOf(UID_A));
    await expect(call(UID_B, { action: "status" })).resolves.toEqual({ accepted: false, currentVersion: VERSION });
    await call(UID_B, { action: "accept", version: VERSION });
    expect(fake.has(pathOf(UID_B))).toBe(true);
    expect(fake.get(pathOf(UID_A))).toEqual(before);
  });

  test("審查帳號：和一般人相同", async () => {
    const { call } = setup(userSeed(REVIEWER_UID));
    await expect(call(REVIEWER_UID, { action: "accept", version: VERSION }))
      .resolves.toEqual({ accepted: true, currentVersion: VERSION });
  });
});

describe("accept 的帳號與刪除狀態", () => {
  const request = (state, manualFrom = null) => ({ [`accountDeletionRequests/${UID_A}`]: { state, manualFrom } });

  test.each([
    ["users 文件不存在（刪除完成後）", {}],
    ["刪除完成後只剩申請紀錄", request("completed")],
    ["申請狀態執行中", { ...userSeed(UID_A), ...request("executing") }],
    ["執行中轉人工", { ...userSeed(UID_A), ...request("manual_review", "executing") }],
    ["users 帶執行中旗標", { [`users/${UID_A}`]: { accountDeletionExecuting: true } }],
  ])("%s → 拒絕且不寫", async (_label, seed) => {
    const { fake, call } = setup(seed);
    await expect(call(UID_A, { action: "accept", version: VERSION })).rejects.toEqual(NOT_ELIGIBLE);
    expect(fake.state.writes).toEqual([]);
    expect(fake.has(pathOf(UID_A))).toBe(false);
  });

  test.each([
    ["cooling_off", null],
    ["pending_duties", null],
    ["awaiting_confirmation", null],
    ["manual_review", "pending_duties"],
    ["withdrawn", null],
    ["completed", null],
  ])("申請狀態 %s（from %s）且 users 存在 → 可同意", async (state, manualFrom) => {
    const { call } = setup({ [`users/${UID_A}`]: { accountDeletionPending: true }, ...request(state, manualFrom) });
    await expect(call(UID_A, { action: "accept", version: VERSION }))
      .resolves.toEqual({ accepted: true, currentVersion: VERSION });
  });

  test("冷靜期可以撤回", async () => {
    const { call } = setup({
      [`users/${UID_A}`]: { accountDeletionPending: true },
      ...request("cooling_off"),
      [pathOf(UID_A)]: acceptedDoc(),
    });
    await expect(call(UID_A, { action: "withdraw" })).resolves.toEqual({ accepted: false, currentVersion: VERSION });
  });
});

describe("每日寫入上限", () => {
  const withQuota = (count, extra = {}) => ({
    ...userSeed(UID_A),
    [pathOf(UID_A)]: acceptedDoc({ withdrawnAt: "W", writeQuota: { day: "20261224", count }, ...extra }),
  });
  const limited = reject("resource-exhausted", "RATE_LIMITED");

  test("accept：計數 18 可寫、19 起拒絕（保留一格給撤回）", async () => {
    const ok = setup(withQuota(18));
    await ok.call(UID_A, { action: "accept", version: VERSION });
    expect(ok.fake.get(pathOf(UID_A)).writeQuota.count).toBe(19);
    const full = setup(withQuota(19));
    await expect(full.call(UID_A, { action: "accept", version: VERSION })).rejects.toEqual(limited);
    expect(full.fake.state.writes).toEqual([]);
  });

  test("同意與撤回輪流：一天最多 20 次寫入，撤回從不被擋", async () => {
    const { fake, call } = setup(userSeed(UID_A));
    let accepted = 0;
    for (let i = 0; i < 15; i += 1) {
      try {
        await call(UID_A, { action: "accept", version: VERSION });
        accepted += 1;
      } catch (error) {
        expect(error).toEqual(limited);
      }
      await call(UID_A, { action: "withdraw" });
    }
    expect(accepted).toBe(10);
    expect(fake.state.writes).toHaveLength(20);
  });

  test("換日歸零（台北日）", async () => {
    const { fake, call, setNow } = setup(withQuota(19));
    setNow(NOW + DAY);
    await call(UID_A, { action: "accept", version: VERSION });
    expect(fake.get(pathOf(UID_A)).writeQuota).toEqual({ day: "20261225", count: 1 });
  });

  test("不需要寫入的呼叫不受上限影響", async () => {
    const { call } = setup({
      ...userSeed(UID_A),
      [pathOf(UID_A)]: acceptedDoc({ writeQuota: { day: "20261224", count: 20 } }),
    });
    await expect(call(UID_A, { action: "accept", version: VERSION }))
      .resolves.toEqual({ accepted: true, currentVersion: VERSION });
  });
});

describe("共用函式：登入時寫入（recordConsent）", () => {
  test.each(["line_login", "apple_login", "in_app"])("via＝%s：讀 1、第一次寫 1、再次不寫", async (via) => {
    const { fake, api } = setup({});
    const run = () => fake.db.runTransaction((tx) => api.recordConsent(tx, { uid: UID_A, version: VERSION, via }));
    await expect(run()).resolves.toEqual({ written: true });
    expect(fake.get(pathOf(UID_A)).versions[VERSION].via).toBe(via);
    await expect(run()).resolves.toEqual({ written: false });
    expect(reads(fake)).toBe(2);
    expect(fake.state.writes).toHaveLength(1);
    expect(fake.get(pathOf(UID_A))).not.toHaveProperty("writeQuota");
  });

  test("版本不在清單或來源不合 → 丟錯，零讀寫", async () => {
    const { fake, api } = setup({});
    await expect(fake.db.runTransaction((tx) => api.recordConsent(tx, { uid: UID_A, version: "ios-2", via: "line_login" })))
      .rejects.toEqual(REQUIRED);
    await expect(fake.db.runTransaction((tx) => api.recordConsent(tx, { uid: UID_A, version: VERSION, via: "web" })))
      .rejects.toThrow();
    expect(reads(fake)).toBe(0);
    expect(fake.state.writes).toEqual([]);
  });

  test("讀取失敗 → 丟錯且不寫", async () => {
    const { api } = setup({});
    const set = jest.fn();
    const tx = { get: async () => { throw Object.assign(new Error("boom"), { code: 14 }); }, set };
    await expect(api.recordConsent(tx, { uid: UID_A, version: VERSION, via: "line_login" })).rejects.toThrow("boom");
    expect(set).not.toHaveBeenCalled();
  });
});

describe("共用函式：交易內檢查（assertIosAppConsent）", () => {
  const assert = (ctx) => ctx.fake.db.runTransaction((tx) => ctx.api.assertIosAppConsent(tx, UID_A));

  test("有要求的版本 → 通過，讀 1、不寫", async () => {
    const ctx = setup({ [pathOf(UID_A)]: acceptedDoc() });
    await expect(assert(ctx)).resolves.toBeUndefined();
    expect(reads(ctx.fake)).toBe(1);
    expect(ctx.fake.state.writes).toEqual([]);
  });

  test.each([
    ["沒有文件", null],
    ["只有別的版本", { versions: { "ios-9": { acceptedAt: 1, via: "in_app" } } }],
    ["已撤回", acceptedDoc({ withdrawnAt: "W" })],
  ])("%s → APP_CONSENT_REQUIRED", async (_label, doc) => {
    await expect(assert(setup(doc ? { [pathOf(UID_A)]: doc } : {}))).rejects.toEqual(REQUIRED);
  });

  test("讀取失敗 → APP_CONSENT_REQUIRED", async () => {
    const { api, logger } = setup({});
    const tx = { get: async () => { throw Object.assign(new Error(`${UID_A} unavailable`), { code: 14 }); } };
    await expect(api.assertIosAppConsent(tx, UID_A)).rejects.toEqual(REQUIRED);
    expect(logger.lines.join("")).not.toContain(UID_A);
  });

  test("交易衝突（ABORTED）原樣丟回，讓資料庫重跑", async () => {
    const { api } = setup({});
    const aborted = Object.assign(new Error("aborted"), { code: 10 });
    await expect(api.assertIosAppConsent({ get: async () => { throw aborted; } }, UID_A)).rejects.toBe(aborted);
  });
});

describe("紀錄與錯誤不含會員代號", () => {
  test("成功、拒絕、資料庫錯誤三種情況", async () => {
    const ok = setup(userSeed(UID_A));
    await ok.call(UID_A, { action: "accept", version: VERSION });
    await ok.call(UID_A, { action: "withdraw" });
    const denied = setup({});
    const deniedError = await denied.call(UID_A, { action: "accept", version: VERSION }).catch((e) => e);
    const broken = setup(userSeed(UID_A));
    broken.fake.db.runTransaction = async () => { throw Object.assign(new Error(`at ${pathOf(UID_A)}`), { code: 13 }); };
    const errors = [deniedError];
    for (const data of [{ action: "accept", version: VERSION }, { action: "withdraw" }]) {
      errors.push(await broken.call(UID_A, data).catch((e) => e));
    }
    for (const error of errors.slice(1)) expect(error).toEqual(reject("unavailable", "TRY_LATER"));
    const text = [...ok.logger.lines, ...denied.logger.lines, ...broken.logger.lines,
      ...errors.map((e) => `${e.message}${JSON.stringify(e.details || null)}`)].join("");
    expect(text).not.toContain(UID_A);
    expect(broken.logger.lines.length).toBeGreaterThan(0);
  });
});

describe("index.js 接線", () => {
  const callable = (...args) => ({ options: args.length > 1 ? args[0] : undefined, handler: args[args.length - 1] });

  test("iosAppConsent：預設守門包裝、asia-east1／256MiB／3 個執行個體，經守門可執行", async () => {
    const { exports: fns, harness } = loadFunctionsIndex({
      stubs: { "firebase-functions/v2/https": { onCall: callable, onRequest: callable, HttpsError } },
    });
    harness.current = createFakeFirestore(userSeed(UID_A));
    expect(fns.iosAppConsent.options).toEqual({
      region: "asia-east1", timeoutSeconds: 10, memory: "256MiB", maxInstances: 3,
    });
    expect(fns.iosAppConsent.handler[GUARD_MODE]).toEqual({ mode: MODES.DENY, name: null });
    await expect(fns.iosAppConsent.handler({ auth: { uid: UID_A, token: {} }, data: { action: "accept", version: VERSION } }))
      .resolves.toEqual({ accepted: true, currentVersion: VERSION });
    expect(harness.current.has(pathOf(UID_A))).toBe(true);
  });
});
