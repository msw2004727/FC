"use strict";

// 刪除完成查詢：查詢碼、本人回應、完成紀錄、免登入查詢、限流、紀錄內容（顧問 §3.2215 Q8、§3.2217）
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const lookupModule = require("../../functions/account-deletion-status-lookup");
const { createAccountDeletionSelfHandler, CASE_ID_CHARSET } = require("../../functions/account-deletion-self");
const { createCompletionFinalizer, RECEIPTS_COLLECTION } = require("../../functions/account-deletion-finalize-handlers");
const { loadLocationTable } = require("../../functions/account-deletion-locations");
const { createFakeFirestore, FieldValue } = require("./account-deletion-fake-db");

const {
  ACCOUNT_DELETION_STATUS_LOOKUP_OPTIONS,
  STATUS_LOOKUPS_COLLECTION,
  STATUS_LOOKUP_TTL_MS,
  generateStatusCode,
  isStatusCode,
  normalizeStatusCode,
  hashStatusCode,
  taipeiNoonMs,
  createAccountDeletionStatusLookupHandler,
} = lookupModule;

const DAY = 86400000;
const MINUTE = 60000;
const NOW = Date.UTC(2026, 11, 15, 2, 0, 0); // 台北 12/15 10:00
const UID = `U${"c".repeat(32)}`;
const CODE = "K7QM3XRP9TDH";
const CASE_ID = "DR-1215-ABCD";
const Timestamp = { fromMillis: (ms) => ({ toMillis: () => ms }) };
const NOT_FOUND = { status: "not_found" };

class FakeHttpsError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

function makeLogger() {
  const records = [];
  const push = (level) => (message, meta) => records.push({ level, message, meta });
  return { records, info: push("info"), warn: push("warn"), error: push("error") };
}

function request(state, overrides = {}) {
  return {
    state,
    requestedAt: NOW - 10 * DAY,
    summaryHash: "a".repeat(64),
    summaryIssuedAt: NOW - 9 * DAY,
    executionStartedAt: NOW - DAY,
    manualFrom: null,
    withdrawnBy: null,
    completedAt: null,
    caseId: CASE_ID,
    statusCode: CODE,
    ...overrides,
  };
}

const REQUEST_PATH = `accountDeletionRequests/${UID}`;
const lookupPath = (code = CODE) => `${STATUS_LOOKUPS_COLLECTION}/${hashStatusCode(code)}`;

function makeLookup(data = {}, options = {}) {
  const db = createFakeFirestore(data);
  const logger = makeLogger();
  const clock = { now: NOW };
  const handler = createAccountDeletionStatusLookupHandler({
    db, HttpsError: FakeHttpsError, logger, now: () => clock.now, ...options,
  });
  const ask = (code = CODE) => handler({ data: { code } });
  return { db, logger, clock, handler, ask };
}

function doneDoc(completedAt = NOW - DAY) {
  const day = taipeiNoonMs(completedAt);
  return { schemaVersion: 1, completedAt: day, expireAt: Timestamp.fromMillis(day + STATUS_LOOKUP_TTL_MS) };
}

function makeSelf(data = {}) {
  const db = createFakeFirestore({ "accountDeletionConfig/runtime": { enabled: true }, ...data });
  const logger = makeLogger();
  const clock = { now: NOW };
  const handler = createAccountDeletionSelfHandler({
    db, FieldValue, FieldPath: {}, HttpsError: FakeHttpsError, logger, now: () => clock.now,
    randomBytes: crypto.randomBytes, randomInt: crypto.randomInt, loadTable: () => loadLocationTable(),
  });
  const run = (action, uid = UID) => handler({
    auth: { uid, token: {} },
    data: action === "submit" ? { action, confirm: true, noticeVersion: "v1-20261215" } : { action },
  });
  return { db, logger, clock, run };
}

function finalizeSetup(requestOverrides = {}, extra = {}) {
  const db = createFakeFirestore({
    [REQUEST_PATH]: request("executing", { execCursor: "step3_ready", leaseUntil: 555, ...requestOverrides }),
    ...extra,
  });
  const logger = makeLogger();
  const finalize = createCompletionFinalizer({
    db, FieldValue, Timestamp, now: () => NOW, logger, notifyCompletion: async () => ({ delivered: false }),
  });
  const run = () => finalize({ ref: db.collection("accountDeletionRequests").doc(UID), uid: UID, caseId: CASE_ID, myLease: 555 });
  return { db, logger, run };
}

// 記下每筆交易寫了哪些路徑；failOnWrite 指定的路徑被寫到時，該筆交易在提交前失敗
function watchTransactions(db, failOnWrite = null) {
  const original = db.runTransaction.bind(db);
  const transactions = [];
  db.runTransaction = (fn) => original(async (tx) => {
    const writes = [];
    transactions.push(writes);
    const record = (op) => (ref, ...args) => { writes.push(`${op} ${ref.path}`); return tx[op](ref, ...args); };
    const result = await fn({
      get: (ref) => tx.get(ref), set: record("set"), create: record("create"), update: record("update"), delete: record("delete"),
    });
    if (failOnWrite && writes.some((item) => item.endsWith(failOnWrite))) throw new Error("commit failed");
    return result;
  });
  return transactions;
}

describe("查詢碼", () => {
  test("12 碼、字元同案號、每次不同", () => {
    const codes = Array.from({ length: 200 }, () => generateStatusCode(crypto.randomInt));
    for (const code of codes) {
      expect(code).toHaveLength(12);
      expect([...code].every((ch) => CASE_ID_CHARSET.includes(ch))).toBe(true);
    }
    expect(new Set(codes).size).toBe(codes.length);
    expect(CASE_ID_CHARSET).toHaveLength(32);
  });

  test("輸入不分大小寫、忽略空白與連字號；案號與怪值一律不收", () => {
    for (const raw of [CODE, "k7qm-3xrp-9tdh", " K7QM 3XRP\t9TDH ", "K7QM–3XRP—9TDH", "Ｋ７ＱＭ３ＸＲＰ９ＴＤＨ"]) {
      expect(normalizeStatusCode(raw)).toBe(CODE);
    }
    for (const raw of [CASE_ID, "DR-1215-ABCDEFGH", "K7QM3XRP9TD", `${CODE}A`, "K7QM3XRP9TD0", "K7QM3XRP9TDI",
      "K7QM_3XRP_9TDH", `${CODE}${" ".repeat(60)}`, "", null, undefined, 123456789012, {}]) {
      expect(normalizeStatusCode(raw)).toBeNull();
    }
    expect(isStatusCode("k7qm3xrp9tdh")).toBe(false);
  });

  test("日期只到日：台灣時間當天 00:00～23:59 都回當天 12:00", () => {
    const noon = Date.UTC(2026, 11, 15, 4, 0, 0);
    for (const ms of [Date.UTC(2026, 11, 14, 16, 0, 0), NOW, Date.UTC(2026, 11, 15, 15, 59, 59, 999)]) {
      expect(taipeiNoonMs(ms)).toBe(noon);
    }
    expect(taipeiNoonMs(Date.UTC(2026, 11, 15, 16, 0, 0))).toBe(noon + DAY);
  });
});

describe("本人回應（accountDeletionSelf）", () => {
  test("送出同一筆寫入查詢碼；submit 與 status 回給本人，別人看不到", async () => {
    const h = makeSelf({ [`users/${UID}`]: { displayName: "甲" } });
    const transactions = watchTransactions(h.db);
    const submitted = await h.run("submit");
    const stored = h.db.dump()[REQUEST_PATH];
    expect(isStatusCode(stored.statusCode)).toBe(true);
    expect(transactions[0]).toContain(`set ${REQUEST_PATH}`);
    expect(transactions).toHaveLength(1);
    expect(submitted.case.statusCode).toBe(stored.statusCode);
    expect(submitted.case.lineNotice).toBe(true);
    expect((await h.run("status")).statusCode).toBe(stored.statusCode);
    // 已有進行中的案件：不重建、不換碼
    const again = await h.run("submit");
    expect(again.created).toBe(false);
    expect(again.case.statusCode).toBe(stored.statusCode);
    const other = await h.run("status", `U${"d".repeat(32)}`);
    expect(other).not.toHaveProperty("statusCode");
    expect(other.status).toBe("none");
    expect(JSON.stringify(h.logger.records)).not.toContain(stored.statusCode);
    expect(JSON.stringify(h.db.dump()[`users/${UID}`])).not.toContain(stored.statusCode);
  });

  test("撤回後不回查詢碼、舊碼查不到；重新申請換新碼", async () => {
    const h = makeSelf({ [`users/${UID}`]: { displayName: "甲" } });
    await h.run("submit");
    const first = h.db.dump()[REQUEST_PATH].statusCode;
    const lookup = createAccountDeletionStatusLookupHandler({
      db: h.db, HttpsError: FakeHttpsError, logger: makeLogger(), now: () => h.clock.now,
    });
    expect((await lookup({ data: { code: first } })).status).toBe("pending");

    const withdrawn = await h.run("withdraw");
    expect(withdrawn.case).not.toHaveProperty("statusCode");
    expect(await h.run("status")).not.toHaveProperty("statusCode");
    expect(await lookup({ data: { code: first } })).toEqual(NOT_FOUND);

    h.clock.now += 2 * MINUTE;
    await h.run("submit");
    const second = h.db.dump()[REQUEST_PATH].statusCode;
    expect(second).not.toBe(first);
    expect(await lookup({ data: { code: first } })).toEqual(NOT_FOUND);
    expect((await lookup({ data: { code: second } })).status).toBe("pending");
  });

  test("舊申請沒有查詢碼或格式錯：不回這一欄", async () => {
    for (const statusCode of [undefined, "abc", 5]) {
      const record = request("cooling_off", { summaryHash: null, summaryIssuedAt: null, executionStartedAt: null });
      if (statusCode === undefined) delete record.statusCode;
      else record.statusCode = statusCode;
      const h = makeSelf({ [REQUEST_PATH]: record });
      const view = await h.run("status");
      expect(view.status).toBe("submitted");
      expect(view).not.toHaveProperty("statusCode");
    }
  });

  test("lineNotice：Apple 會員 false；LINE 會員與沒有來源文件 true", async () => {
    const apple = makeSelf({ [`authSources/${UID}`]: { provider: "apple" } });
    expect((await apple.run("status")).lineNotice).toBe(false);
    expect((await apple.run("submit")).case.lineNotice).toBe(false);
    expect((await apple.run("status")).lineNotice).toBe(false);
    for (const data of [{}, { [`authSources/${UID}`]: { provider: "line" } }]) {
      expect((await makeSelf(data).run("status")).lineNotice).toBe(true);
    }
  });

  test("lineNotice：來源讀取失敗回 true、記固定訊息，送出與查詢照常", async () => {
    const h = makeSelf();
    const original = h.db.collection.bind(h.db);
    h.db.collection = (name) => (name === "authSources"
      ? { doc: () => ({ get: async () => { throw Object.assign(new Error(`read ${UID}`), { code: 14 }); } }) }
      : original(name));
    const submitted = await h.run("submit");
    expect(submitted.created).toBe(true);
    expect(submitted.case.lineNotice).toBe(true);
    expect((await h.run("status")).lineNotice).toBe(true);
    const warns = h.logger.records.filter((r) => r.message === "[authSource] read failed, LINE allowed");
    expect(warns).toHaveLength(2);
    expect(warns[0].meta).toMatchObject({ entry: "accountDeletionSelf", code: 14 });
    expect(JSON.stringify(warns)).not.toContain(UID);
  });
});

describe("收尾交易寫完成紀錄", () => {
  test("收據、完成紀錄、刪申請在同一筆交易；完成紀錄只有三欄", async () => {
    const h = finalizeSetup();
    const transactions = watchTransactions(h.db);
    expect((await h.run()).outcome).toBe("completed");
    const last = transactions[transactions.length - 1];
    expect(last).toEqual(expect.arrayContaining([
      `create ${RECEIPTS_COLLECTION}/${CASE_ID}`, `set ${lookupPath()}`, `delete ${REQUEST_PATH}`,
    ]));
    const dump = h.db.dump();
    const done = dump[lookupPath()];
    expect(Object.keys(done).sort()).toEqual(["completedAt", "expireAt", "schemaVersion"]);
    expect(done.schemaVersion).toBe(1);
    expect(done.completedAt).toBe(taipeiNoonMs(NOW));
    expect(done.expireAt.toMillis()).toBe(taipeiNoonMs(NOW) + 90 * DAY);
    expect(dump[REQUEST_PATH]).toBeUndefined();
    expect(JSON.stringify(dump[`${RECEIPTS_COLLECTION}/${CASE_ID}`])).not.toContain(CODE);
    expect(JSON.stringify(dump[`${RECEIPTS_COLLECTION}/${CASE_ID}`])).not.toContain(hashStatusCode(CODE));
  });

  test("最後一筆交易提交失敗：收據、完成紀錄、刪申請全部不成立", async () => {
    const h = finalizeSetup();
    watchTransactions(h.db, `${RECEIPTS_COLLECTION}/${CASE_ID}`);
    await expect(h.run()).rejects.toMatchObject({ code: "finalize_transaction_failed" });
    const dump = h.db.dump();
    expect(dump[lookupPath()]).toBeUndefined();
    expect(dump[`${RECEIPTS_COLLECTION}/${CASE_ID}`]).toBeUndefined();
    expect(dump[REQUEST_PATH]).toBeDefined();
  });

  test("收據已存在：不寫完成紀錄", async () => {
    const h = finalizeSetup({}, { [`${RECEIPTS_COLLECTION}/${CASE_ID}`]: { marker: 1 } });
    await expect(h.run()).rejects.toMatchObject({ code: "finalize_receipt_exists" });
    expect(h.db.dump()[lookupPath()]).toBeUndefined();
  });

  test.each([
    ["缺少", undefined, "status_code_missing"],
    ["格式錯", "abc", "status_code_invalid"],
    ["型別錯", 12, "status_code_invalid"],
  ])("查詢碼%s：照常完成，只記固定代碼", async (_label, statusCode, code) => {
    const h = finalizeSetup();
    const record = h.db.dump()[REQUEST_PATH];
    if (statusCode === undefined) delete record.statusCode;
    else record.statusCode = statusCode;
    await h.db.collection("accountDeletionRequests").doc(UID).set(record);
    expect((await h.run()).outcome).toBe("completed");
    const dump = h.db.dump();
    expect(dump[REQUEST_PATH]).toBeUndefined();
    expect(dump[`${RECEIPTS_COLLECTION}/${CASE_ID}`]).toBeDefined();
    expect(Object.keys(dump).some((key) => key.startsWith(`${STATUS_LOOKUPS_COLLECTION}/`))).toBe(false);
    expect(h.logger.records).toContainEqual({
      level: "warn", message: "[accountDeletionFinalize] status lookup skipped", meta: { caseId: CASE_ID, code },
    });
  });

  test("紀錄不含查詢碼與雜湊", async () => {
    const h = finalizeSetup();
    await h.run();
    const text = JSON.stringify(h.logger.records);
    expect(text).not.toContain(CODE);
    expect(text).not.toContain(hashStatusCode(CODE));
  });
});

describe("免登入查詢", () => {
  test("函式設定：asia-east1、最多 2 個、最少 0、不綁密鑰；index.js 用預設包裝接線", () => {
    expect(ACCOUNT_DELETION_STATUS_LOOKUP_OPTIONS).toMatchObject({ region: "asia-east1", maxInstances: 2, minInstances: 0 });
    expect(ACCOUNT_DELETION_STATUS_LOOKUP_OPTIONS).not.toHaveProperty("secrets");
    const src = fs.readFileSync(path.join(__dirname, "../../functions/index.js"), "utf8");
    const line = src.split(/\r?\n/).find((item) => item.startsWith("exports.accountDeletionStatusLookup = "));
    expect(line).toContain("onCall({ ...ACCOUNT_DELETION_STATUS_LOOKUP_OPTIONS }, createAccountDeletionStatusLookupHandler(");
    expect(line).not.toContain("secrets");
  });

  test("已完成：只回狀態與日期；輸入可帶連字號與小寫", async () => {
    const h = makeLookup({ [lookupPath()]: doneDoc(NOW - DAY) });
    expect(await h.ask("k7qm-3xrp-9tdh")).toStrictEqual({ status: "completed", completedAt: taipeiNoonMs(NOW - DAY) });
  });

  test.each(["cooling_off", "pending_duties", "awaiting_confirmation", "manual_review", "executing"])(
    "%s：pending，只回狀態與期限日期", async (state) => {
      const h = makeLookup({ [REQUEST_PATH]: request(state) });
      expect(await h.ask()).toStrictEqual({ status: "pending", dueAt: taipeiNoonMs(NOW - 10 * DAY + 30 * DAY) });
    },
  );

  test("打錯、本人撤回、站方取消、過期、從未存在：回應完全相同", async () => {
    const cases = [
      [makeLookup({ [REQUEST_PATH]: request("executing") }), "ZZZZZZZZZZZZ"],
      [makeLookup({ [REQUEST_PATH]: request("withdrawn", { withdrawnBy: "self" }) }), CODE],
      [makeLookup({ [REQUEST_PATH]: request("withdrawn", { withdrawnBy: "owner" }) }), CODE],
      [makeLookup({ [lookupPath()]: doneDoc(NOW - 91 * DAY) }), CODE],
      [makeLookup({}), CODE],
    ];
    for (const [h, code] of cases) expect(await h.ask(code)).toStrictEqual(NOT_FOUND);
  });

  test("到期了但還沒被自動刪掉：查不到；到期前 1 毫秒仍查得到", async () => {
    const doc = doneDoc(NOW);
    const h = makeLookup({ [lookupPath()]: doc });
    h.clock.now = doc.expireAt.toMillis() - 1;
    expect((await h.ask()).status).toBe("completed");
    h.clock.now = doc.expireAt.toMillis();
    expect(await h.ask()).toStrictEqual(NOT_FOUND);
  });

  test("查申請落空後再讀一次完成紀錄：兩次讀取之間剛好完成仍查得到", async () => {
    const h = makeLookup({ [REQUEST_PATH]: request("executing", { execCursor: "step3_ready", leaseUntil: 555 }) });
    const finalize = createCompletionFinalizer({
      db: h.db, FieldValue, Timestamp, now: () => NOW, logger: makeLogger(), notifyCompletion: async () => ({ delivered: false }),
    });
    const ref = h.db.collection("accountDeletionRequests").doc(UID);
    const original = h.db.collection.bind(h.db);
    let finished = false;
    h.db.collection = (name) => {
      const collection = original(name);
      if (name !== "accountDeletionRequests") return collection;
      return {
        ...collection,
        doc: collection.doc,
        where: (...args) => ({
          limit: (n) => ({
            get: async () => {
              await finalize({ ref, uid: UID, caseId: CASE_ID, myLease: 555 });
              finished = true;
              return collection.where(...args).limit(n).get();
            },
          }),
        }),
      };
    };
    expect(await h.ask()).toStrictEqual({ status: "completed", completedAt: taipeiNoonMs(NOW) });
    expect(finished).toBe(true);
  });

  test("案號與格式錯：INVALID_ARGUMENT，不讀資料庫", async () => {
    const h = makeLookup();
    h.db.collection = jest.fn(() => { throw new Error("不應讀資料庫"); });
    for (const data of [{ code: CASE_ID }, { code: "1215-ABCD" }, { code: "" }, {}, null, undefined, "K7QM3XRP9TDH"]) {
      await expect(h.handler({ data })).rejects.toMatchObject({
        code: "invalid-argument", details: { code: "INVALID_ARGUMENT" },
      });
    }
    expect(h.db.collection).not.toHaveBeenCalled();
  });

  test("限流：每分鐘 120 次，超過回 RATE_LIMITED 且不讀資料庫；下一分鐘恢復；格式錯不占次數", async () => {
    const h = makeLookup();
    for (let i = 0; i < 50; i += 1) await expect(h.ask(CASE_ID)).rejects.toMatchObject({ code: "invalid-argument" });
    for (let i = 0; i < 120; i += 1) expect(await h.ask()).toStrictEqual(NOT_FOUND);
    const original = h.db.collection;
    h.db.collection = jest.fn(original);
    await expect(h.ask()).rejects.toMatchObject({ code: "resource-exhausted", details: { code: "RATE_LIMITED" } });
    expect(h.db.collection).not.toHaveBeenCalled();
    h.clock.now += MINUTE;
    expect(await h.ask()).toStrictEqual(NOT_FOUND);
  });

  test("讀取失敗：回 INTERNAL_ERROR；各種結果的紀錄只有類別或代碼", async () => {
    const broken = makeLookup();
    broken.db.collection = () => ({
      doc: () => ({ get: async () => { throw Object.assign(new Error(`${lookupPath()} ${CODE}`), { code: 14 }); } }),
    });
    await expect(broken.ask()).rejects.toMatchObject({ code: "internal", details: { code: "INTERNAL_ERROR" } });
    expect(broken.logger.records).toEqual([
      { level: "error", message: "[accountDeletionStatusLookup] read failed", meta: { code: 14 } },
    ]);

    const h = makeLookup({ [lookupPath()]: doneDoc() });
    await h.ask();
    await h.ask("ZZZZZZZZZZZZ");
    await expect(h.ask(CASE_ID)).rejects.toBeDefined();
    expect(h.logger.records.map((r) => r.meta)).toEqual([
      { outcome: "completed" }, { outcome: "not_found" }, { outcome: "invalid_argument" },
    ]);
    const text = JSON.stringify([h.logger.records, broken.logger.records]);
    expect(text).not.toContain(CODE);
    expect(text).not.toContain(hashStatusCode(CODE));
  });
});

describe("設定檔", () => {
  test("完成紀錄有自動過期；查申請用的 statusCode 單欄位索引沒有被關掉", () => {
    const overrides = JSON.parse(fs.readFileSync(path.join(__dirname, "../../firestore.indexes.json"), "utf8")).fieldOverrides;
    expect(overrides.find((item) => item.collectionGroup === STATUS_LOOKUPS_COLLECTION)).toMatchObject({
      fieldPath: "expireAt", ttl: true,
    });
    expect(overrides.filter((item) => item.collectionGroup === "accountDeletionRequests")).toEqual([]);
  });

  test("位置表有完成紀錄一列（action none）；使用統計有操作代號與三種結果", () => {
    expect(loadLocationTable().entries.find((item) => item.id === "main.account-deletion-status-lookups"))
      .toMatchObject({ action: "none", path: "accountDeletionStatusLookups/{codeHash}" });
    const catalog = require("../../functions/usage-catalog.json");
    expect(catalog.actionKeys.accountDeletionStatusLookup).toBe("delstatus_lookup");
    for (const suffix of ["ok", "rej", "err"]) expect(catalog.events[`ac_delstatus_lookup_${suffix}`]).toBeDefined();
  });
});
