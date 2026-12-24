"use strict";

const fs = require("fs");
const path = require("path");

const {
  readCompletionLineNoticeEnabled,
} = require("../../functions/account-deletion-config");
const {
  LINE_NOTICE_DAILY_CAP,
  LINE_NOTICE_OUTCOMES,
  LINE_NOTICE_COUNTER_PREFIX,
  buildCompletionNoticeText,
  createDeletionCompletedLineNotifier,
} = require("../../functions/account-deletion-line-notice");
const { taipeiDayKey } = require("../../functions/notification-fields");

const UID = `U${"0".repeat(31)}1`;
const CASE_ID = "DR-2025-ABCD";
const NOW_MS = Date.UTC(2026, 2, 10, 4, 0, 0);
const CONFIG_COLLECTION = "accountDeletionConfig";
const CONFIG_DOC = "runtime";
const LIMITS_COLLECTION = "accountDeletionLimits";

function createFakeFirestore() {
  const store = new Map();

  function applySet(key, data, options) {
    const merge = Boolean(options && options.merge);
    const next = merge && store.has(key) ? { ...store.get(key) } : {};
    for (const [field, value] of Object.entries(data || {})) {
      if (value && typeof value === "object" && Object.prototype.hasOwnProperty.call(value, "__inc")) {
        next[field] = Number(next[field] || 0) + value.__inc;
      } else {
        next[field] = value;
      }
    }
    store.set(key, next);
  }

  function createDocRef(collectionName, docId) {
    const key = `${collectionName}/${docId}`;
    return {
      async get() {
        const exists = store.has(key);
        const data = exists ? { ...store.get(key) } : undefined;
        return {
          exists,
          data: () => (data ? { ...data } : undefined),
        };
      },
      async set(data, options) {
        applySet(key, data, options || {});
      },
    };
  }

  const db = {
    collection(collectionName) {
      return {
        doc(docId) {
          return createDocRef(collectionName, docId);
        },
      };
    },
    async runTransaction(callback) {
      const tx = {
        async get(ref) {
          return ref.get();
        },
        async set(ref, data, options) {
          return ref.set(data, options);
        },
      };
      return callback(tx);
    },
  };

  Object.defineProperty(db, "__store", { value: store });
  return db;
}

function seedDoc(db, collectionName, docId, data) {
  db.__store.set(`${collectionName}/${docId}`, { ...data });
}

function readDoc(db, collectionName, docId) {
  return db.__store.get(`${collectionName}/${docId}`) || null;
}

const fakeFieldValue = {
  increment: (n) => ({ __inc: n }),
};

function createLogger() {
  return {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
}

function enableCompletionNotice(db, extra) {
  seedDoc(db, CONFIG_COLLECTION, CONFIG_DOC, {
    completionLineNoticeEnabled: true,
    ...(extra || {}),
  });
}

function createNotifier(options) {
  const opts = options || {};
  const db = opts.db || createFakeFirestore();
  const logger = opts.logger || createLogger();
  const pushText = opts.pushText || jest.fn().mockResolvedValue(undefined);
  const now = opts.now || (() => NOW_MS);
  const notifier = createDeletionCompletedLineNotifier({
    db,
    FieldValue: opts.FieldValue || fakeFieldValue,
    logger,
    now,
    pushText,
  });
  return { db, logger, pushText, notifier };
}

describe("account-deletion-line-notice", () => {
  test("完成通知獨立開關不存在、僅 enabled、或非布林 true 時皆為 DISABLED", async () => {
    const cases = [
      { name: "無設定文件", data: null },
      { name: "只有 enabled", data: { enabled: true } },
      { name: "字串 true", data: { completionLineNoticeEnabled: "true" } },
    ];

    for (const item of cases) {
      const db = createFakeFirestore();
      if (item.data) seedDoc(db, CONFIG_COLLECTION, CONFIG_DOC, item.data);
      const { notifier, pushText } = createNotifier({ db });

      const result = await notifier({ uid: UID, caseId: CASE_ID });

      expect(result).toEqual({ outcome: LINE_NOTICE_OUTCOMES.DISABLED, delivered: false });
      expect(pushText).not.toHaveBeenCalled();
    }
  });

  test("只開 completionLineNoticeEnabled 即 SENT，文字固定三行且不含 uid", async () => {
    const db = createFakeFirestore();
    enableCompletionNotice(db);
    const { notifier, pushText } = createNotifier({ db });

    const result = await notifier({ uid: UID, caseId: CASE_ID });

    expect(result).toEqual({ outcome: LINE_NOTICE_OUTCOMES.SENT, delivered: true });
    expect(pushText).toHaveBeenCalledTimes(1);
    expect(pushText).toHaveBeenCalledWith({
      to: UID,
      text: [
        "刪除帳號已完成",
        `案號 ${CASE_ID}`,
        "進行中賽事的資料會在賽事結束後自動處理，不再另外通知。",
      ].join("\n"),
    });
    const sentText = pushText.mock.calls[0][0].text;
    expect(sentText).toBe(buildCompletionNoticeText(CASE_ID));
    expect(sentText).not.toContain(UID);
  });

  test("每日上限以台北日切換：49 起第一次 SENT、第二次 DAILY_CAP，隔日再 SENT", async () => {
    const db = createFakeFirestore();
    enableCompletionNotice(db);
    let nowMs = NOW_MS;
    const dayKey = taipeiDayKey(nowMs);
    seedDoc(db, LIMITS_COLLECTION, `${LINE_NOTICE_COUNTER_PREFIX}${dayKey}`, { reserved: 49 });

    const { notifier, pushText, logger } = createNotifier({ db, now: () => nowMs });

    const first = await notifier({ uid: UID, caseId: CASE_ID });
    const second = await notifier({ uid: UID, caseId: CASE_ID });

    expect(first).toEqual({ outcome: LINE_NOTICE_OUTCOMES.SENT, delivered: true });
    expect(second).toEqual({ outcome: LINE_NOTICE_OUTCOMES.DAILY_CAP, delivered: false });
    expect(pushText).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "[accountDeletionLineNotice] daily cap",
      { caseId: CASE_ID }
    );

    nowMs += 24 * 60 * 60 * 1000;
    const third = await notifier({ uid: UID, caseId: CASE_ID });

    expect(third).toEqual({ outcome: LINE_NOTICE_OUTCOMES.SENT, delivered: true });
    expect(pushText).toHaveBeenCalledTimes(2);
  });

  test("連續 51 次呼叫：前 50 次 SENT，第 51 次 DAILY_CAP", async () => {
    const db = createFakeFirestore();
    enableCompletionNotice(db);
    const { notifier, pushText } = createNotifier({ db });

    const results = [];
    for (let i = 0; i < 51; i += 1) {
      results.push(await notifier({ uid: UID, caseId: CASE_ID }));
    }

    expect(results.slice(0, 50).every((item) => item.outcome === LINE_NOTICE_OUTCOMES.SENT)).toBe(true);
    expect(results[50].outcome).toBe(LINE_NOTICE_OUTCOMES.DAILY_CAP);
    expect(pushText).toHaveBeenCalledTimes(50);
  });

  test("400、403、404 推播錯誤歸類 NOT_REACHABLE，不告警且計數 notReachable", async () => {
    const errors = [
      { statusCode: 400 },
      { status: 403 },
      { originalError: { response: { status: 404 } } },
    ];

    for (const err of errors) {
      const db = createFakeFirestore();
      enableCompletionNotice(db);
      const pushText = jest.fn().mockRejectedValue(err);
      const { notifier, logger } = createNotifier({ db, pushText });

      const result = await notifier({ uid: UID, caseId: CASE_ID });

      expect(result).toEqual({ outcome: LINE_NOTICE_OUTCOMES.NOT_REACHABLE, delivered: false });
      expect(logger.error).not.toHaveBeenCalled();

      const counter = readDoc(
        db,
        LIMITS_COLLECTION,
        `${LINE_NOTICE_COUNTER_PREFIX}${taipeiDayKey(NOW_MS)}`
      );
      expect(counter.notReachable).toBe(1);
    }
  });

  test("500 與無 status 的錯誤歸類 FAILED、記錄錯誤且不往外丟", async () => {
    const cases = [
      { err: { statusCode: 500 }, expectedStatus: 500 },
      { err: new Error("push boom"), expectedStatus: null },
    ];

    for (const item of cases) {
      const db = createFakeFirestore();
      enableCompletionNotice(db);
      const pushText = jest.fn().mockRejectedValue(item.err);
      const { notifier, logger } = createNotifier({ db, pushText });

      const result = await notifier({ uid: UID, caseId: CASE_ID });

      expect(result).toEqual({ outcome: LINE_NOTICE_OUTCOMES.FAILED, delivered: false });
      expect(logger.error).toHaveBeenCalledWith(
        "[accountDeletionLineNotice] push failed",
        { caseId: CASE_ID, status: item.expectedStatus }
      );

      const counter = readDoc(
        db,
        LIMITS_COLLECTION,
        `${LINE_NOTICE_COUNTER_PREFIX}${taipeiDayKey(NOW_MS)}`
      );
      expect(counter.failed).toBe(1);
    }
  });

  test("uid 格式不符或 caseId 不合法皆為 INVALID_TARGET 且不推播", async () => {
    const invalidUids = ["abc", "", undefined];

    for (const uid of invalidUids) {
      const db = createFakeFirestore();
      enableCompletionNotice(db);
      const { notifier, pushText } = createNotifier({ db });

      const result = await notifier({ uid, caseId: CASE_ID });

      expect(result).toEqual({ outcome: LINE_NOTICE_OUTCOMES.INVALID_TARGET, delivered: false });
      expect(pushText).not.toHaveBeenCalled();
    }

    const db = createFakeFirestore();
    enableCompletionNotice(db);
    const { notifier, pushText } = createNotifier({ db });

    const result = await notifier({ uid: UID, caseId: "DR-2025-0000" });

    expect(result).toEqual({ outcome: LINE_NOTICE_OUTCOMES.INVALID_TARGET, delivered: false });
    expect(pushText).not.toHaveBeenCalled();
  });

  test("計數交易丟錯時回 FAILED、不推播且不往外丟", async () => {
    const db = createFakeFirestore();
    enableCompletionNotice(db);
    db.runTransaction = jest.fn().mockRejectedValue(new Error("tx failed"));
    const { notifier, pushText } = createNotifier({ db });

    const result = await notifier({ uid: UID, caseId: CASE_ID });

    expect(result).toEqual({ outcome: LINE_NOTICE_OUTCOMES.FAILED, delivered: false });
    expect(pushText).not.toHaveBeenCalled();
  });

  test("所有 logger 呼叫參數不含 uid，且只使用允許欄位", async () => {
    const logger = createLogger();

    const disabled = createNotifier({ logger });
    await disabled.notifier({ uid: UID, caseId: CASE_ID });

    const sentDb = createFakeFirestore();
    enableCompletionNotice(sentDb);
    const sent = createNotifier({ db: sentDb, logger });
    await sent.notifier({ uid: UID, caseId: CASE_ID });

    const capDb = createFakeFirestore();
    enableCompletionNotice(capDb);
    seedDoc(capDb, LIMITS_COLLECTION, `${LINE_NOTICE_COUNTER_PREFIX}${taipeiDayKey(NOW_MS)}`, {
      reserved: LINE_NOTICE_DAILY_CAP,
    });
    const capped = createNotifier({ db: capDb, logger });
    await capped.notifier({ uid: UID, caseId: CASE_ID });

    const reachDb = createFakeFirestore();
    enableCompletionNotice(reachDb);
    const unreachable = createNotifier({
      db: reachDb,
      logger,
      pushText: jest.fn().mockRejectedValue({ statusCode: 400 }),
    });
    await unreachable.notifier({ uid: UID, caseId: CASE_ID });

    const failedDb = createFakeFirestore();
    enableCompletionNotice(failedDb);
    const failed = createNotifier({
      db: failedDb,
      logger,
      pushText: jest.fn().mockRejectedValue({ statusCode: 500 }),
    });
    await failed.notifier({ uid: UID, caseId: CASE_ID });

    const invalid = createNotifier({ logger });
    await invalid.notifier({ uid: "abc", caseId: CASE_ID });

    const allCalls = [
      ...logger.info.mock.calls,
      ...logger.warn.mock.calls,
      ...logger.error.mock.calls,
    ];

    expect(allCalls.length).toBeGreaterThan(0);
    expect(JSON.stringify(allCalls)).not.toContain(UID);

    for (const call of allCalls) {
      const payload = call[1];
      expect(payload).toBeTruthy();
      for (const key of Object.keys(payload)) {
        expect(["caseId", "outcome", "status"]).toContain(key);
      }
    }
  });

  test("缺依賴丟 TypeError；結果常數凍結且每日上限為 50", () => {
    const base = {
      db: createFakeFirestore(),
      FieldValue: fakeFieldValue,
      logger: createLogger(),
      now: () => NOW_MS,
      pushText: jest.fn().mockResolvedValue(undefined),
    };

    for (const key of ["db", "FieldValue", "logger", "now", "pushText"]) {
      const deps = { ...base };
      delete deps[key];
      expect(() => createDeletionCompletedLineNotifier(deps)).toThrow(
        new TypeError(`createDeletionCompletedLineNotifier: missing ${key}`)
      );
    }

    expect(Object.isFrozen(LINE_NOTICE_OUTCOMES)).toBe(true);
    expect(LINE_NOTICE_DAILY_CAP).toBe(50);
  });

  test("冷啟動：模組原始碼的 require 只有 config、notification-fields 與 auth-source", () => {
    const filePath = path.join(__dirname, "../../functions/account-deletion-line-notice.js");
    const source = fs.readFileSync(filePath, "utf8");
    const requires = [...source.matchAll(/require\(\s*["']([^"']+)["']\s*\)/g)]
      .map((match) => match[1]);

    expect(requires).toEqual([
      "./account-deletion-config",
      "./notification-fields",
      "./auth-source",
    ]);
  });

  test("readCompletionLineNoticeEnabled：讀取丟錯回 false", async () => {
    const db = {
      collection() {
        return {
          doc() {
            return {
              async get() {
                throw new Error("read failed");
              },
            };
          },
        };
      },
    };

    await expect(readCompletionLineNoticeEnabled(db)).resolves.toBe(false);
  });
});

describe("完成通知：登入來源為 Apple 的會員", () => {
  const APPLE_UID = `U${"a".repeat(32)}`;
  const counterId = `${LINE_NOTICE_COUNTER_PREFIX}${taipeiDayKey(NOW_MS)}`;

  function setupDb() {
    const db = createFakeFirestore();
    enableCompletionNotice(db);
    seedDoc(db, "authSources", APPLE_UID, { provider: "apple" });
    return db;
  }

  test("不推播、不保留每日額度、不寫計數文件", async () => {
    const db = setupDb();
    const { notifier, pushText, logger } = createNotifier({ db });
    await expect(notifier({ uid: APPLE_UID, caseId: CASE_ID }))
      .resolves.toEqual({ outcome: "apple_member", delivered: false });
    expect(pushText).not.toHaveBeenCalled();
    expect(readDoc(db, LIMITS_COLLECTION, counterId)).toBeNull();
    expect(logger.info).toHaveBeenCalledWith(
      "[accountDeletionLineNotice] result",
      { caseId: CASE_ID, outcome: "apple_member" }
    );

    seedDoc(db, LIMITS_COLLECTION, counterId, { reserved: 5 });
    await notifier({ uid: APPLE_UID, caseId: CASE_ID });
    expect(readDoc(db, LIMITS_COLLECTION, counterId)).toEqual({ reserved: 5 });
  });

  test("同一份資料下 LINE 會員照常送達", async () => {
    const db = setupDb();
    const { notifier, pushText } = createNotifier({ db });
    await expect(notifier({ uid: UID, caseId: CASE_ID })).resolves.toEqual({ outcome: "sent", delivered: true });
    expect(pushText).toHaveBeenCalledTimes(1);
  });

  test("登入來源讀取失敗時照發並記警示", async () => {
    const db = setupDb();
    const original = db.collection;
    db.collection = (name) => {
      if (name !== "authSources") return original(name);
      return { doc: () => ({ get: async () => { throw new Error(`boom ${APPLE_UID}`); } }) };
    };
    const { notifier, pushText, logger } = createNotifier({ db });
    await expect(notifier({ uid: APPLE_UID, caseId: CASE_ID }))
      .resolves.toEqual({ outcome: "sent", delivered: true });
    expect(pushText).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith("[authSource] read failed, LINE allowed", {
      entry: "deletion_completed", uid: `Ua${"*".repeat(29)}aa`, code: null,
    });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(APPLE_UID);
  });
});
