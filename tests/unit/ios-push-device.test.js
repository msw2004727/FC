"use strict";

/**
 * iPhone App 推播的裝置登記與解除（後端）：總開關、輸入驗證、資格檢查、上限、寫入節流、解除碼、刪除申請時的處理。
 * 假 Firestore 沿用 registration-callable-harness；併發另在 tests/emulator/ 以真模擬器驗。
 */

const crypto = require("crypto");
const {
  createFakeFirestore, FakeTimestamp, FieldValue, HttpsError,
} = require("./registration-callable-harness");
const config = require("../../functions/ios-push-config");
const validate = require("../../functions/ios-push-validate");
const device = require("../../functions/ios-push-device");
const { createIosAppConsent } = require("../../functions/ios-app-consent");

const NOW = Date.UTC(2026, 11, 24, 4, 0, 0); // 台北 2026-12-24 12:00
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

// 測試資料一律當場產生
const fakeUid = () => `U${crypto.randomBytes(16).toString("hex")}`;
const fakeToken = (bytes = 32) => crypto.randomBytes(bytes).toString("hex");
const fakeCode = () => crypto.randomBytes(32).toString("hex");
const hashOf = (code) => crypto.createHash("sha256").update(Buffer.from(code, "hex")).digest("hex");

const UID_A = fakeUid();
const UID_B = fakeUid();

const devicePath = (token) => `iosPushDevices/${validate.deviceIdOf(token)}`;
const controlPath = "webPushControl/sender";
const consentDoc = (extra = {}) => ({
  schema: 1, versions: { "ios-1": { acceptedAt: "t", via: "in_app" } }, updatedAt: "t", ...extra,
});
const eligible = (uid, userExtra = {}) => ({
  [`users/${uid}`]: { role: "user", ...userExtra },
  [`iosAppConsents/${uid}`]: consentDoc(),
});
const baseSeed = () => ({
  [controlPath]: { sendEnabled: true, iosMode: "on" },
  ...eligible(UID_A),
  ...eligible(UID_B),
});

function makeLogger() {
  const lines = [];
  const push = (...args) => lines.push(JSON.stringify(args));
  return { lines, info: push, warn: push, error: push, log: push };
}

function setup(seed = baseSeed()) {
  const fake = createFakeFirestore(seed);
  const logger = makeLogger();
  let nowMs = NOW;
  const consent = createIosAppConsent({ db: fake.db, FieldValue, HttpsError, logger, now: () => nowMs });
  const api = device.createIosPushDevice({
    db: fake.db,
    FieldValue,
    HttpsError,
    logger,
    now: () => nowMs,
    assertIosAppConsent: consent.assertIosAppConsent,
  });
  const call = (uid, data) => api.handler({ auth: uid ? { uid, token: {} } : null, data });
  const register = (uid, token, releaseCode = fakeCode(), extra = {}) => call(uid, {
    action: "register", token, releaseHash: hashOf(releaseCode), ...extra,
  });
  const release = (deviceId, releaseCode, uid = null) => call(uid, { action: "release", deviceId, releaseCode });
  return { fake, logger, api, call, register, release, setNow: (value) => { nowMs = value; } };
}

const reject = (code, message) => expect.objectContaining({ code, message });
const NOT_OPEN = reject("failed-precondition", "IOS_PUSH_NOT_OPEN");
const CONSENT = reject("failed-precondition", "APP_CONSENT_REQUIRED");
const NOT_ELIGIBLE = reject("failed-precondition", "ACCOUNT_NOT_ELIGIBLE");
const INVALID = reject("invalid-argument", "INVALID_REQUEST");
const writesTo = (fake, prefix) => fake.state.writes.filter((w) => w.path.startsWith(prefix));
const deviceWrites = (fake) => writesTo(fake, "iosPushDevices/");
const reads = (fake) => fake.state.reads.tx + fake.state.reads.direct;

describe("常數", () => {
  test("集合、上限、節流、保存期限、Callable 選項", () => {
    expect(config.IOS_PUSH_COLLECTIONS).toEqual({ devices: "iosPushDevices", queue: "iosPushQueue" });
    expect(config.IOS_PUSH_MAX_DEVICES_PER_UID).toBe(5);
    expect(config.IOS_PUSH_REGISTER_REFRESH_SKIP_MS).toBe(DAY);
    expect(config.IOS_PUSH_REGISTER_WRITES_PER_UID_PER_DAY).toBe(20);
    expect(config.IOS_PUSH_DEVICE_RETENTION_MS).toBe(120 * DAY);
    expect(config.IOS_PUSH_CALLABLE_OPTIONS).toEqual({
      region: "asia-east1", timeoutSeconds: 10, memory: "256MiB", maxInstances: 3,
    });
  });
});

describe("總開關讀取", () => {
  test.each([
    ["沒有文件", undefined], ["空物件", {}], ["大寫", { iosMode: "ON" }], ["布林", { iosMode: true }],
    ["數字", { iosMode: 1 }], ["前後空白", { iosMode: "on " }], ["陣列", { iosMode: ["on"] }], ["null", null],
  ])("%s → off", (_label, data) => {
    expect(config.parseIosPushSwitch(data).mode).toBe("off");
  });

  test("test 模式要有字串型的測試收件人；on 不需要", () => {
    expect(config.parseIosPushSwitch({ iosMode: "test", iosTestUid: UID_A })).toEqual({ mode: "test", testUid: UID_A });
    for (const bad of [undefined, "", 1, null, [UID_A]]) {
      const parsed = config.parseIosPushSwitch({ iosMode: "test", iosTestUid: bad });
      expect(config.isRegistrationOpenFor(parsed, UID_A)).toBe(false);
      expect(config.isRegistrationOpenFor(parsed, bad)).toBe(false);
    }
    expect(config.isRegistrationOpenFor({ mode: "on", testUid: null }, UID_A)).toBe(true);
    expect(config.isRegistrationOpenFor({ mode: "off", testUid: UID_A }, UID_A)).toBe(false);
  });

  test("讀取失敗 → off，紀錄只有固定代碼", async () => {
    const logger = makeLogger();
    const db = {
      collection: () => ({ doc: () => ({ get: async () => { throw Object.assign(new Error(`boom ${UID_A}`), { code: 14 }); } }) }),
    };
    await expect(config.loadIosPushSwitch(db, logger)).resolves.toEqual({ mode: "off", testUid: null });
    expect(logger.lines.join("")).not.toContain(UID_A);
  });

  test.each([
    ["沒有控制文件", undefined],
    ["沒有 iosMode", { sendEnabled: true }],
    ["off", { iosMode: "off" }],
    ["值不對", { iosMode: "yes" }],
    ["test 但收件人是別人", { iosMode: "test", iosTestUid: UID_B }],
  ])("register：%s → 拒絕，只讀總開關、不寫", async (_label, control) => {
    const seed = baseSeed();
    if (control === undefined) delete seed[controlPath];
    else seed[controlPath] = control;
    const { fake, register } = setup(seed);
    await expect(register(UID_A, fakeToken())).rejects.toEqual(NOT_OPEN);
    expect(fake.state.writes).toEqual([]);
    expect(reads(fake)).toBe(1);
  });

  test("register：test 模式且本人是測試收件人 → 寫入；沒同意照樣拒絕", async () => {
    const seed = { ...baseSeed(), [controlPath]: { iosMode: "test", iosTestUid: UID_A } };
    const token = fakeToken();
    const ok = setup(seed);
    await expect(ok.register(UID_A, token)).resolves.toEqual({ ok: true });
    expect(ok.fake.has(devicePath(token))).toBe(true);

    delete seed[`iosAppConsents/${UID_A}`];
    const no = setup(seed);
    await expect(no.register(UID_A, token)).rejects.toEqual(CONSENT);
    expect(deviceWrites(no.fake)).toEqual([]);
  });
});

describe("輸入驗證", () => {
  test("沒登入不能登記，零讀寫", async () => {
    const { fake, register } = setup();
    await expect(register(null, fakeToken())).rejects.toEqual(reject("unauthenticated", "UNAUTHENTICATED"));
    expect(reads(fake)).toBe(0);
  });

  const goodToken = fakeToken();
  const goodHash = hashOf(fakeCode());
  const reg = (patch) => ({ action: "register", token: goodToken, releaseHash: goodHash, ...patch });

  test.each([
    ["沒有資料", undefined], ["字串", "register"], ["未知動作", { action: "send" }],
    ["繼承屬性名", { action: "toString" }], ["缺代號", { action: "register", releaseHash: goodHash }],
    ["缺雜湊", { action: "register", token: goodToken }], ["夾帶會員代號", reg({ uid: UID_B })],
    ["代號大寫", reg({ token: goodToken.toUpperCase() })], ["代號奇數長", reg({ token: `${goodToken}a` })],
    ["代號太短", reg({ token: fakeToken(31) })], ["代號太長", reg({ token: fakeToken(101) })],
    ["代號非十六進位", reg({ token: "g".repeat(64) })], ["代號非字串", reg({ token: 12 })],
    ["雜湊長度不對", reg({ releaseHash: "a".repeat(62) })], ["雜湊大寫", reg({ releaseHash: goodHash.toUpperCase() })],
    ["版本含空白", reg({ appVersion: "1.0 x" })], ["版本太長", reg({ appVersion: "1".repeat(33) })],
    ["版本非字串", reg({ appVersion: 2 })],
    ["release 缺碼", { action: "release", deviceId: "a".repeat(32) }],
    ["release id 不對", { action: "release", deviceId: "a".repeat(31), releaseCode: "a".repeat(64) }],
    ["release id 含斜線", { action: "release", deviceId: `a/${"a".repeat(30)}`, releaseCode: "a".repeat(64) }],
    ["release 碼不對", { action: "release", deviceId: "a".repeat(32), releaseCode: "a".repeat(63) }],
    ["release 夾帶多餘欄位", { action: "release", deviceId: "a".repeat(32), releaseCode: "a".repeat(64), uid: UID_A }],
  ])("%s → INVALID_REQUEST，零讀寫", async (_label, data) => {
    const { fake, call } = setup();
    await expect(call(UID_A, data)).rejects.toEqual(INVALID);
    expect(reads(fake)).toBe(0);
    expect(fake.state.writes).toEqual([]);
  });

  test.each([32, 80, 100])("代號長度不寫死：%i 位元組可登記", async (bytes) => {
    const { fake, register } = setup();
    const token = fakeToken(bytes);
    await expect(register(UID_A, token)).resolves.toEqual({ ok: true });
    expect(fake.has(devicePath(token))).toBe(true);
  });
});

describe("登記", () => {
  test("文件 id 是代號雜湊前 32 碼；欄位固定；不存解除碼原文", async () => {
    const { fake, register } = setup();
    const token = fakeToken();
    const code = fakeCode();
    await expect(register(UID_A, token, code, { appVersion: "1.2.0" })).resolves.toEqual({ ok: true });
    expect(validate.deviceIdOf(token)).toBe(crypto.createHash("sha256").update(token).digest("hex").slice(0, 32));
    const doc = fake.get(devicePath(token));
    expect(Object.keys(doc).sort()).toEqual([
      "appVersion", "createdAt", "expireAt", "lastSeenAt", "mode", "releaseHash", "schema", "token", "uid",
    ]);
    expect(doc).toMatchObject({ schema: 1, uid: UID_A, token, releaseHash: hashOf(code), mode: "normal", appVersion: "1.2.0" });
    expect(new Date(doc.expireAt).getTime()).toBe(NOW + 120 * DAY);
    expect(JSON.stringify(doc)).not.toContain(code);
  });

  test.each([
    ["沒有 users 文件", (s) => { delete s[`users/${UID_A}`]; }],
    ["申請中旗標", (s) => { s[`users/${UID_A}`].accountDeletionPending = true; }],
    ["執行中旗標", (s) => { s[`users/${UID_A}`].accountDeletionExecuting = true; }],
    ["申請：冷靜期", (s) => { s[`accountDeletionRequests/${UID_A}`] = { state: "cooling_off" }; }],
    ["申請：待處理職務", (s) => { s[`accountDeletionRequests/${UID_A}`] = { state: "pending_duties" }; }],
    ["申請：待確認", (s) => { s[`accountDeletionRequests/${UID_A}`] = { state: "awaiting_confirmation" }; }],
    ["申請：執行中", (s) => { s[`accountDeletionRequests/${UID_A}`] = { state: "executing" }; }],
    ["申請：執行中轉人工", (s) => { s[`accountDeletionRequests/${UID_A}`] = { state: "manual_review", manualFrom: "executing" }; }],
    ["申請：職務階段轉人工", (s) => { s[`accountDeletionRequests/${UID_A}`] = { state: "manual_review", manualFrom: "pending_duties" }; }],
  ])("刪除帳號：%s → 拒絕且不寫", async (_label, patch) => {
    const seed = baseSeed();
    patch(seed);
    const { fake, register } = setup(seed);
    await expect(register(UID_A, fakeToken())).rejects.toEqual(NOT_ELIGIBLE);
    expect(fake.state.writes).toEqual([]);
  });

  test.each(["withdrawn", "completed"])("申請狀態 %s → 可以登記", async (state) => {
    const { register } = setup({ ...baseSeed(), [`accountDeletionRequests/${UID_A}`]: { state } });
    await expect(register(UID_A, fakeToken())).resolves.toEqual({ ok: true });
  });

  test.each([
    ["沒有紀錄", undefined],
    ["已撤回", consentDoc({ withdrawnAt: "w" })],
    ["只有別的版本", { schema: 1, versions: { "ios-9": { acceptedAt: "t", via: "in_app" } } }],
  ])("同意：%s → 拒絕且不寫", async (_label, data) => {
    const seed = baseSeed();
    if (data === undefined) delete seed[`iosAppConsents/${UID_A}`];
    else seed[`iosAppConsents/${UID_A}`] = data;
    const { fake, register } = setup(seed);
    await expect(register(UID_A, fakeToken())).rejects.toEqual(CONSENT);
    expect(fake.state.writes).toEqual([]);
  });

  test("同意檢查在「24 小時內相同」之前：撤回後同樣內容再登記會被拒", async () => {
    const { fake, register } = setup();
    const token = fakeToken();
    const code = fakeCode();
    await register(UID_A, token, code);
    await fake.db.collection("iosAppConsents").doc(UID_A).update({ withdrawnAt: "w" });
    await expect(register(UID_A, token, code)).rejects.toEqual(CONSENT);
  });

  test("24 小時內相同不寫；滿 24 小時、解除碼或版本改變才寫", async () => {
    const { fake, register, setNow } = setup();
    const token = fakeToken();
    const code = fakeCode();
    await register(UID_A, token, code);
    const first = fake.state.writes.length;
    setNow(NOW + DAY - 1);
    await expect(register(UID_A, token, code)).resolves.toEqual({ ok: true });
    expect(fake.state.writes).toHaveLength(first);

    // 假資料庫的伺服器時間是真實時鐘，這裡固定 lastSeenAt 以便驗滿 24 小時
    const { FakeTimestamp } = require("./registration-callable-harness");
    await fake.db.collection("iosPushDevices").doc(validate.deviceIdOf(token))
      .update({ lastSeenAt: FakeTimestamp.fromMillis(NOW) });
    setNow(NOW + DAY - 1);
    const before = deviceWrites(fake).length;
    await register(UID_A, token, code);
    expect(deviceWrites(fake)).toHaveLength(before);
    setNow(NOW + DAY);
    await register(UID_A, token, code);
    expect(deviceWrites(fake)).toHaveLength(before + 1);
    await register(UID_A, token, fakeCode());
    expect(deviceWrites(fake)).toHaveLength(before + 2);
  });

  test.each([
    ["badSince 記號", { badSince: "x" }],
    ["farewell", { mode: "farewell" }],
  ])("有 %s 時即使內容相同也重寫，清回正常", async (_label, patch) => {
    const { fake, register } = setup();
    const token = fakeToken();
    const code = fakeCode();
    await register(UID_A, token, code);
    await fake.db.collection("iosPushDevices").doc(validate.deviceIdOf(token)).update(patch);
    await register(UID_A, token, code);
    const doc = fake.get(devicePath(token));
    expect(doc.mode).toBe("normal");
    expect(doc).not.toHaveProperty("badSince");
  });

  test("同代號換人：同一筆蓋成新的人，舊解除碼刪不掉", async () => {
    const { fake, register, release } = setup();
    const token = fakeToken();
    const codeA = fakeCode();
    await register(UID_A, token, codeA);
    await register(UID_B, token);
    expect(fake.get(devicePath(token)).uid).toBe(UID_B);
    await expect(release(validate.deviceIdOf(token), codeA)).resolves.toEqual({ removed: false });
    expect(fake.get(devicePath(token)).uid).toBe(UID_B);
  });

  test("第 6 台擠掉最舊的那台，不動別人的", async () => {
    const { FakeTimestamp } = require("./registration-callable-harness");
    const seed = baseSeed();
    const mine = Array.from({ length: 5 }, () => fakeToken());
    mine.forEach((token, index) => {
      // 刻意讓最舊的不是第一筆
      const order = [3, 4, 0, 1, 2][index];
      seed[devicePath(token)] = { schema: 1, uid: UID_A, token, mode: "normal", lastSeenAt: FakeTimestamp.fromMillis(NOW - (10 - order) * HOUR) };
    });
    const other = fakeToken();
    seed[devicePath(other)] = { schema: 1, uid: UID_B, token: other, lastSeenAt: FakeTimestamp.fromMillis(NOW - 100 * HOUR) };
    const { fake, register } = setup(seed);
    const sixth = fakeToken();
    await register(UID_A, sixth);
    expect(fake.has(devicePath(mine[2]))).toBe(false);
    for (const token of [mine[0], mine[1], mine[3], mine[4], sixth, other]) expect(fake.has(devicePath(token))).toBe(true);
  });

  test("已有 5 台時更新其中一台不擠掉任何一台", async () => {
    const { fake, register } = setup();
    const tokens = Array.from({ length: 5 }, () => fakeToken());
    for (const token of tokens) await register(UID_A, token);
    await register(UID_A, tokens[0]);
    for (const token of tokens) expect(fake.has(devicePath(token))).toBe(true);
  });

  test("每人每日寫入 20 次；不寫的重複登記不計；隔天重算；別人不受影響", async () => {
    const { fake, register, setNow } = setup();
    const token = fakeToken();
    let code;
    for (let i = 0; i < 20; i += 1) {
      code = fakeCode();
      await register(UID_A, token, code);
    }
    const before = deviceWrites(fake).length;
    await expect(register(UID_A, token, code)).resolves.toEqual({ ok: true });
    await expect(register(UID_A, token)).rejects.toEqual(reject("resource-exhausted", "RATE_LIMITED"));
    expect(deviceWrites(fake)).toHaveLength(before);
    await expect(register(UID_B, fakeToken())).resolves.toEqual({ ok: true });
    setNow(NOW + DAY);
    await expect(register(UID_A, token)).resolves.toEqual({ ok: true });
    const counters = writesTo(fake, "webPushDaily/");
    expect(counters.every((w) => w.path.startsWith("webPushDaily/iosreg_") && !w.path.includes(UID_A))).toBe(true);
  });

  test("資料庫失敗 → TRY_LATER；紀錄與錯誤不含輸入內容", async () => {
    const { fake, logger, register } = setup();
    const token = fakeToken();
    fake.db.runTransaction = async () => { throw Object.assign(new Error(`failed ${token} ${UID_A}`), { code: 14 }); };
    const error = await register(UID_A, token).catch((e) => e);
    expect(error).toEqual(reject("unavailable", "TRY_LATER"));
    const text = logger.lines.join("") + error.message + JSON.stringify(error.details || null);
    expect(text).not.toContain(token);
    expect(text).not.toContain(UID_A);
  });
});

describe("解除", () => {
  test("不需登入；碼相符才刪", async () => {
    const { fake, register, release } = setup();
    const token = fakeToken();
    const code = fakeCode();
    await register(UID_A, token, code);
    const id = validate.deviceIdOf(token);
    await expect(release(id, fakeCode())).resolves.toEqual({ removed: false });
    expect(fake.has(devicePath(token))).toBe(true);
    await expect(release(id, code)).resolves.toEqual({ removed: true });
    expect(fake.has(devicePath(token))).toBe(false);
    await expect(release(id, code)).resolves.toEqual({ removed: false });
  });

  test("只登入本人但碼不對也刪不掉", async () => {
    const { fake, register, release } = setup();
    const token = fakeToken();
    await register(UID_A, token);
    await expect(release(validate.deviceIdOf(token), fakeCode(), UID_A)).resolves.toEqual({ removed: false });
    expect(fake.has(devicePath(token))).toBe(true);
  });

  test("總開關關閉、沒有同意、申請刪除中，一樣可以解除", async () => {
    const { fake, register, release } = setup();
    const token = fakeToken();
    const code = fakeCode();
    await register(UID_A, token, code);
    await fake.db.collection("webPushControl").doc("sender").set({ iosMode: "off" });
    await fake.db.collection("iosAppConsents").doc(UID_A).delete();
    await fake.db.collection("users").doc(UID_A).update({ accountDeletionExecuting: true });
    await expect(release(validate.deviceIdOf(token), code)).resolves.toEqual({ removed: true });
  });

  test("雜湊比對用固定時間比較；文件雜湊壞掉一律不刪", async () => {
    const code = fakeCode();
    const spy = jest.spyOn(crypto, "timingSafeEqual");
    expect(validate.isReleaseCodeMatch(hashOf(code), code)).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    for (const bad of [undefined, null, "", "zz".repeat(32), hashOf(code).slice(0, 62), `${hashOf(code)}00`, 7]) {
      expect(validate.isReleaseCodeMatch(bad, code)).toBe(false);
    }
  });
});

describe("刪除帳號流程用：改成 farewell，改不成就刪", () => {
  const seedDevices = () => {
    const tokens = [fakeToken(), fakeToken(), fakeToken()];
    return {
      tokens,
      seed: {
        [devicePath(tokens[0])]: { uid: UID_A, token: tokens[0], mode: "normal" },
        [devicePath(tokens[1])]: { uid: UID_A, token: tokens[1], mode: "normal" },
        [devicePath(tokens[2])]: { uid: UID_B, token: tokens[2], mode: "normal" },
      },
    };
  };

  test("只改本人的", async () => {
    const { tokens, seed } = seedDevices();
    const fake = createFakeFirestore(seed);
    const logger = makeLogger();
    await expect(device.markIosPushDevicesFarewell({ db: fake.db, uid: UID_A, logger }))
      .resolves.toEqual({ farewell: 2, removed: 0, failed: false });
    expect(fake.get(devicePath(tokens[0])).mode).toBe("farewell");
    expect(fake.get(devicePath(tokens[1])).mode).toBe("farewell");
    expect(fake.get(devicePath(tokens[2])).mode).toBe("normal");
  });

  test("改不成 → 刪掉本人的", async () => {
    const { tokens, seed } = seedDevices();
    const fake = createFakeFirestore(seed);
    const logger = makeLogger();
    const run = fake.db.runTransaction;
    let calls = 0;
    fake.db.runTransaction = async (fn) => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error(`no ${UID_A}`), { code: 4 });
      return run(fn);
    };
    await expect(device.markIosPushDevicesFarewell({ db: fake.db, uid: UID_A, logger }))
      .resolves.toEqual({ farewell: 0, removed: 2, failed: false });
    expect(fake.has(devicePath(tokens[0]))).toBe(false);
    expect(fake.has(devicePath(tokens[1]))).toBe(false);
    expect(fake.has(devicePath(tokens[2]))).toBe(true);
    expect(logger.lines.join("")).not.toContain(UID_A);
  });

  test("兩種都失敗 → 回 failed，不往外丟、紀錄不含代號", async () => {
    const logger = makeLogger();
    const db = {
      collection: () => ({ where: () => ({}) }),
      runTransaction: async () => { throw Object.assign(new Error(`no ${UID_A}`), { code: 14 }); },
    };
    await expect(device.markIosPushDevicesFarewell({ db, uid: UID_A, logger }))
      .resolves.toEqual({ farewell: 0, removed: 0, failed: true });
    expect(logger.lines.join("")).not.toContain(UID_A);
  });

  test.each([undefined, null, ""])("會員代號是 %p → 什麼都不做", async (uid) => {
    const fake = createFakeFirestore(seedDevices().seed);
    await expect(device.markIosPushDevicesFarewell({ db: fake.db, uid, logger: makeLogger() }))
      .resolves.toEqual({ farewell: 0, removed: 0, failed: true });
    expect(reads(fake)).toBe(0);
    expect(fake.state.writes).toEqual([]);
  });

  test("撤回同意用的參照清單：只回本人的", async () => {
    const { tokens, seed } = seedDevices();
    const fake = createFakeFirestore(seed);
    const refs = await fake.db.runTransaction((tx) => device.createListIosPushDeviceRefs(fake.db)(tx, UID_A));
    expect(refs.map((ref) => ref.path).sort()).toEqual([devicePath(tokens[0]), devicePath(tokens[1])].sort());
  });
});

describe("交易被資料庫關閉（兩筆互撞）：什麼都沒寫入，整筆重跑", () => {
  const closed = (message) => Object.assign(new Error(message), { code: 3 });
  const MESSAGES = [
    "3 INVALID_ARGUMENT: Transaction is invalid or closed.",
    "3 INVALID_ARGUMENT: The referenced transaction has expired or is no longer valid.",
  ];
  const failTimes = (fake, times, error) => {
    const run = fake.db.runTransaction;
    const calls = { n: 0 };
    fake.db.runTransaction = async (fn) => {
      calls.n += 1;
      if (calls.n <= times) throw error;
      return run(fn);
    };
    return calls;
  };

  test.each(MESSAGES)("register 重跑成功：%s", async (message) => {
    const { fake, register } = setup();
    const calls = failTimes(fake, 2, closed(message));
    await expect(register(UID_A, fakeToken())).resolves.toEqual({ ok: true });
    expect(calls.n).toBe(3);
  });

  test("連續三次仍被關閉 → TRY_LATER", async () => {
    const { fake, register } = setup();
    const calls = failTimes(fake, 99, closed(MESSAGES[0]));
    await expect(register(UID_A, fakeToken())).rejects.toEqual(reject("unavailable", "TRY_LATER"));
    expect(calls.n).toBe(3);
  });

  test("其他的 INVALID_ARGUMENT 是程式錯誤，不重跑", async () => {
    const { fake, register } = setup();
    const calls = failTimes(fake, 99, closed("3 INVALID_ARGUMENT: not a valid document"));
    await expect(register(UID_A, fakeToken())).rejects.toEqual(reject("unavailable", "TRY_LATER"));
    expect(calls.n).toBe(1);
  });

  test("release 與 farewell 同樣重跑（farewell 不會因此改成刪除）", async () => {
    const { fake, logger, register, release } = setup();
    const token = fakeToken();
    const code = fakeCode();
    await register(UID_A, token, code);
    failTimes(fake, 1, closed(MESSAGES[0]));
    await expect(device.markIosPushDevicesFarewell({ db: fake.db, uid: UID_A, logger }))
      .resolves.toEqual({ farewell: 1, removed: 0, failed: false });
    failTimes(fake, 1, closed(MESSAGES[0]));
    await expect(release(validate.deviceIdOf(token), code)).resolves.toEqual({ removed: true });
  });
});

describe("回傳與紀錄", () => {
  test("整段流程的回傳與紀錄搜不到代號、會員代號、文件 id、解除碼", async () => {
    const { fake, logger, register, release } = setup();
    const token = fakeToken();
    const code = fakeCode();
    const outputs = [];
    const keep = (promise) => promise.then((r) => outputs.push(r), (e) => outputs.push([e.message, e.details]));
    await keep(register(UID_A, token, code));
    await keep(register(UID_A, token, code));
    await keep(register(UID_B, token, code));
    await keep(release(validate.deviceIdOf(token), fakeCode()));
    await keep(release(validate.deviceIdOf(token), code));
    await keep(register(fakeUid(), token, code));
    await device.markIosPushDevicesFarewell({ db: fake.db, uid: UID_A, logger });
    const text = JSON.stringify(outputs) + logger.lines.join("");
    for (const secret of [token, code, hashOf(code), UID_A, UID_B, validate.deviceIdOf(token)]) {
      expect(text).not.toContain(secret);
    }
    expect(logger.lines.length).toBeGreaterThan(0);
  });
});

describe("測試推播（action test）", () => {
  const testSeed = (extra = {}) => ({
    ...baseSeed(),
    [controlPath]: { sendEnabled: true, iosMode: "test", iosTestUid: UID_A },
    "iosPushDevices/d1": { uid: UID_A, token: fakeToken(), mode: "normal", expireAt: FakeTimestamp.fromMillis(NOW + DAY) },
    ...extra,
  });
  const queued = (fake) => writesTo(fake, "iosPushQueue/");
  const DENIED = reject("permission-denied", "IOS_PUSH_TEST_DENIED");
  const NO_DEVICE = reject("failed-precondition", "IOS_PUSH_NO_DEVICE");

  function testSetup(seed = testSeed(), { role = "super_admin", noRole = false } = {}) {
    const base = setup(seed);
    const consent = createIosAppConsent({ db: base.fake.db, FieldValue, HttpsError, logger: base.logger, now: () => NOW });
    const api = device.createIosPushDevice({
      db: base.fake.db, FieldValue, HttpsError, logger: base.logger, now: () => NOW,
      assertIosAppConsent: consent.assertIosAppConsent,
      ...(noRole ? {} : { getCallerRole: async () => role }),
    });
    const send = (uid = UID_A, data = { action: "test" }) => api.handler({ auth: uid ? { uid, token: {} } : null, data });
    return { ...base, send };
  }

  test("本人＝測試收件人且最高管理員：寫一筆給自己的佇列，不含裝置代號", async () => {
    const { fake, logger, send } = testSetup();
    await expect(send()).resolves.toEqual({ ok: true });
    expect(queued(fake)).toHaveLength(1);
    const doc = fake.get(queued(fake)[0].path);
    expect(Object.keys(doc).sort()).toEqual([
      "body", "createdAt", "expireAt", "kind", "path", "recipientUid", "schema", "source", "status", "title",
    ]);
    expect(doc).toMatchObject({
      schema: 1, source: "test", kind: "test", recipientUid: UID_A, path: "/inbox", status: "pending",
      title: config.IOS_PUSH_TEST_NOTICE.title, body: config.IOS_PUSH_TEST_NOTICE.body,
    });
    expect(logger.lines.join("")).not.toContain(UID_A);
    expect(logger.lines.join("")).not.toContain(fake.get("iosPushDevices/d1").token);
  });

  test.each([
    ["別人（最高管理員但不是測試收件人）", testSeed(), {}, UID_B],
    ["一般管理員", testSeed(), { role: "admin" }, UID_A],
    ["沒有提供角色查詢", testSeed(), { noRole: true }, UID_A],
    ["沒設 iosTestUid", testSeed({ [controlPath]: { iosMode: "test" } }), {}, UID_A],
    ["全開但沒設 iosTestUid", testSeed({ [controlPath]: { iosMode: "on" } }), {}, UID_A],
    ["總開關關", testSeed({ [controlPath]: { iosMode: "off", iosTestUid: UID_A } }), {}, UID_A],
    ["沒設 iosMode", testSeed({ [controlPath]: { iosTestUid: UID_A } }), {}, UID_A],
  ])("%s → 拒絕且不寫", async (_label, seed, options, uid) => {
    const { fake, send } = testSetup(seed, options);
    await expect(send(uid)).rejects.toEqual(DENIED);
    expect(fake.state.writes).toEqual([]);
  });

  test("夾帶收件人 → INVALID_REQUEST，零讀寫", async () => {
    const { fake, send } = testSetup();
    for (const extra of [{ uid: UID_B }, { recipientUid: UID_B }, { title: "x" }]) {
      await expect(send(UID_A, { action: "test", ...extra })).rejects.toEqual(INVALID);
    }
    expect(reads(fake)).toBe(0);
    expect(fake.state.writes).toEqual([]);
  });

  test("沒登入 → 拒絕", async () => {
    const { send } = testSetup();
    await expect(send(null)).rejects.toEqual(reject("unauthenticated", "UNAUTHENTICATED"));
  });

  test.each([
    ["沒有裝置", { "iosPushDevices/d1": { uid: UID_B, token: "a".repeat(64), mode: "normal", expireAt: FakeTimestamp.fromMillis(NOW + DAY) } }],
    ["只剩 farewell", { "iosPushDevices/d1": { uid: UID_A, token: "a".repeat(64), mode: "farewell", expireAt: FakeTimestamp.fromMillis(NOW + DAY) } }],
    ["只剩過期", { "iosPushDevices/d1": { uid: UID_A, token: "a".repeat(64), mode: "normal", expireAt: FakeTimestamp.fromMillis(NOW) } }],
  ])("%s → IOS_PUSH_NO_DEVICE，不計次", async (_label, extra) => {
    const { fake, send } = testSetup(testSeed(extra));
    await expect(send()).rejects.toEqual(NO_DEVICE);
    expect(fake.state.writes).toEqual([]);
  });

  test("沒同意／刪除帳號申請中 → 拒絕", async () => {
    const seed = testSeed();
    delete seed[`iosAppConsents/${UID_A}`];
    await expect(testSetup(seed).send()).rejects.toEqual(CONSENT);
    const pending = testSetup(testSeed({ [`accountDeletionRequests/${UID_A}`]: { state: "cooling_off" } }));
    await expect(pending.send()).rejects.toEqual(NOT_ELIGIBLE);
  });

  test("每天最多 10 則", async () => {
    const { fake, send } = testSetup();
    for (let i = 0; i < 10; i += 1) await send();
    await expect(send()).rejects.toEqual(reject("resource-exhausted", "RATE_LIMITED"));
    expect(queued(fake)).toHaveLength(10);
  });
});

describe("查詢是否開放（action status）", () => {
  const status = (env, uid = UID_A, extra = {}) => env.call(uid, { action: "status", ...extra });
  const seedWith = (control) => {
    const seed = baseSeed();
    if (control === undefined) delete seed[controlPath];
    else seed[controlPath] = control;
    return seed;
  };

  test.each([
    ["on", { iosMode: "on" }, true],
    ["test 且是本人", { iosMode: "test", iosTestUid: UID_A }, true],
    ["test 但是別人", { iosMode: "test", iosTestUid: UID_B }, false],
    ["off", { iosMode: "off" }, false],
    ["沒設定欄位", {}, false],
    ["值不對", { iosMode: "ON" }, false],
    ["沒有控制文件", undefined, false],
  ])("%s", async (_name, control, open) => {
    const env = setup(seedWith(control));
    await expect(status(env)).resolves.toEqual({ open });
    expect(env.fake.state.writes).toEqual([]);
    expect(reads(env.fake)).toBe(1);
  });

  test("讀不到開關回 open:false", async () => {
    const env = setup();
    env.fake.db.collection = () => { throw Object.assign(new Error("x"), { code: 14 }); };
    await expect(status(env)).resolves.toEqual({ open: false });
  });

  test("要登入", async () => {
    const env = setup();
    await expect(status(env, null)).rejects.toEqual(reject("unauthenticated", "UNAUTHENTICATED"));
  });

  test.each([[{ uid: UID_B }], [{ token: "ab".repeat(32) }], [{ deviceId: "a".repeat(32) }]])(
    "多帶 %j 拒絕", async (extra) => {
      const env = setup();
      await expect(status(env, UID_A, extra)).rejects.toEqual(INVALID);
      expect(reads(env.fake)).toBe(0);
    },
  );
});
