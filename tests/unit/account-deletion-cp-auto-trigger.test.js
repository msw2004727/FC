"use strict";

// 自動觸發賽事庫移除：主庫那一側（顧問 §3.1840；設計頁 auto-trigger-design 第 1、5、6 題＋施工卡補強 1、3）
const { createHash } = require("crypto");
const { createFakeFirestore, FieldValue, FieldPath } = require("./account-deletion-fake-db");
const {
  cpRemovalJobId,
  cpRemovalRequestCaseHash,
  cpRemovalRequestId,
  buildCpRemovalRequestDoc,
  createCpRemovalRequest,
  readCpRemovalRequestStatus,
  clearCpRemovalRequestUid,
  CP_REMOVAL_REQUESTS_COLLECTION,
  CP_REMOVAL_REQUEST_FIELDS,
  CP_REMOVAL_REQUEST_WINDOW_MS,
} = require("../../functions/account-deletion-cleanup");
const { COMPLETION_DEADLINE_DAYS } = require("../../functions/account-deletion-state");
const { createDutyHandler, CP_REMOVAL_WAIT_LIMIT_MS } = require("../../functions/account-deletion-duty-handlers");
const { createCompletionFinalizer, RECEIPTS_COLLECTION } = require("../../functions/account-deletion-finalize-handlers");
const { createAccountDeletionPhaseHandlers } = require("../../functions/account-deletion-wiring");
const { loadLocationTable } = require("../../functions/account-deletion-locations");

const UID = "U0123456789abcdef0123456789abcdef";
const CASE_ID = "DR-1215-ABCD";
const NOW = Date.UTC(2026, 11, 15, 6, 0, 0);
const DAY = 24 * 60 * 60 * 1000;
const CONFIRMED = NOW - 2 * 60 * 60 * 1000;
const Timestamp = { fromMillis: (ms) => ({ __ts: ms, toMillis: () => ms }) };

// 兩庫共用的固定向量（functions-cp 卡用同一組）：caseHash = sha256Hex("cpreq:v1:" + caseId + ":" + uid)；reqId = "ad_" + 前 32 碼
const CASE_HASH_VECTORS = [
  {
    caseId: "DR-1215-ABCD",
    uid: "U0123456789abcdef0123456789abcdef",
    caseHash: "f4bc3a8c7115207929676935364c48ee98f1b28226b2882c9e9919c4500dc604",
    reqId: "ad_f4bc3a8c7115207929676935364c48ee",
  },
  {
    caseId: "DR-0101-2345",
    uid: "test-uid-001",
    caseHash: "d69d87360c546cae906a48aa3a64a7b44aee127a317e16a59abb604b3aff9667",
    reqId: "ad_d69d87360c546cae906a48aa3a64a7b4",
  },
  {
    caseId: "DR-1231-ZZZZ",
    uid: "Ufedcba9876543210fedcba9876543210",
    caseHash: "169f25f0c569ed23a6c3dd0e392eca1d21e7d3936ff5e09de64d5d3b0faf9fef",
    reqId: "ad_169f25f0c569ed23a6c3dd0e392eca1d",
  },
];

const REQ_ID = cpRemovalRequestId(cpRemovalRequestCaseHash(CASE_ID, UID));
const REQ_PATH = `${CP_REMOVAL_REQUESTS_COLLECTION}/${REQ_ID}`;
const JOB_PATH = `cpRemovalJobs/${cpRemovalJobId(UID)}`;
const OURS = { kind: "admin", reasonCode: "account_deleted", requestedAt: Timestamp.fromMillis(CONFIRMED + 60000) };

/** 賽事庫假庫：記錄每次 get／create／set／update 的路徑與順序；create 遇已存在丟 code 6。 */
function makeCpDb({ docs = {}, createError = null, requestReadError = null } = {}) {
  const store = new Map(Object.entries(docs));
  const calls = [];
  return {
    store,
    calls,
    collection(name) {
      return {
        doc(id) {
          const path = `${name}/${id}`;
          return {
            async get() {
              calls.push(["get", path]);
              if (name === CP_REMOVAL_REQUESTS_COLLECTION && requestReadError) throw requestReadError;
              const data = store.get(path);
              return { exists: data !== undefined, data: () => data };
            },
            async create(data) {
              calls.push(["create", path, data]);
              if (createError) throw createError;
              if (store.has(path)) throw Object.assign(new Error("exists"), { code: 6 });
              store.set(path, data);
            },
            async set(data) {
              calls.push(["set", path, data]);
              store.set(path, data);
            },
            async update(data) {
              calls.push(["update", path, data]);
              if (!store.has(path)) throw Object.assign(new Error("missing"), { code: 5 });
              const next = { ...store.get(path) };
              for (const [k, v] of Object.entries(data)) {
                if (v && v.__fakeFieldValue === "delete") delete next[k];
                else next[k] = v;
              }
              store.set(path, next);
            },
          };
        },
      };
    },
  };
}

function makeHandler(cpDb, extra = {}) {
  const logs = [];
  const logger = { warn: (...a) => logs.push(["warn", ...a]), info() {}, error() {} };
  const handle = createDutyHandler({
    db: createFakeFirestore({}),
    FieldPath,
    FieldValue,
    Timestamp,
    now: () => NOW,
    cpDb,
    logger,
    cancelRegistrationsForEvent: jest.fn(),
    writeAudit: jest.fn(),
    formatTime: (ms) => `T:${ms}`,
    ...extra,
  });
  return { handle, logs };
}

function cpCtx(overrides = {}) {
  return {
    uid: UID,
    caseId: CASE_ID,
    seed: "s".repeat(64),
    step: "cp_removal",
    locationId: "cp.removal-job",
    entry: { id: "cp.removal-job", db: "cp" },
    scanCursor: null,
    confirmedAtMs: CONFIRMED,
    limits: { maxReads: 300, maxWrites: 400 },
    deadlineMs: NOW + 120000,
    ...overrides,
  };
}

describe("案號雜湊與排入文件 id", () => {
  test("固定向量（兩庫共用）", () => {
    for (const v of CASE_HASH_VECTORS) {
      expect(cpRemovalRequestCaseHash(v.caseId, v.uid)).toBe(v.caseHash);
      expect(cpRemovalRequestId(v.caseHash)).toBe(v.reqId);
      expect(createHash("sha256").update(`cpreq:v1:${v.caseId}:${v.uid}`).digest("hex")).toBe(v.caseHash);
    }
  });

  test("不合法輸入丟 TypeError", () => {
    expect(() => cpRemovalRequestCaseHash("DR/1", UID)).toThrow(TypeError);
    expect(() => cpRemovalRequestCaseHash(CASE_ID, "a/b")).toThrow(TypeError);
    expect(() => cpRemovalRequestId("ABC")).toThrow(TypeError);
  });

  test("有效窗＝完成期限同一常數（30 天）", () => {
    expect(COMPLETION_DEADLINE_DAYS).toBe(30);
    expect(CP_REMOVAL_REQUEST_WINDOW_MS).toBe(COMPLETION_DEADLINE_DAYS * DAY);
  });
});

describe("handleCpRemovalWait：寫排入文件", () => {
  test("還沒 requested：create 欄位恰好白名單、reqId／caseHash 正確、confirmedAt 正確，回 writes 1、requested、waitingSince 不變", async () => {
    const cpDb = makeCpDb();
    const { handle } = makeHandler(cpDb);
    const waitingSince = NOW - 3600000;
    const result = await handle(cpCtx({ scanCursor: { v: 1, waitingSince } }));
    expect(result).toEqual({ done: false, reads: 1, writes: 1, scanCursor: { v: 1, waitingSince, requested: true } });

    // 讀取順序固定：先讀工作文件，再寫排入文件
    expect(cpDb.calls.map(([op, path]) => [op, path])).toEqual([["get", JOB_PATH], ["create", REQ_PATH]]);
    const doc = cpDb.calls[1][2];
    expect(Object.keys(doc).sort()).toEqual([...CP_REMOVAL_REQUEST_FIELDS].sort());
    expect(doc).toEqual({
      v: 1,
      source: "main_account_deletion",
      reasonCode: "account_deleted",
      uid: UID,
      caseHash: CASE_HASH_VECTORS[0].caseHash,
      confirmedAt: expect.objectContaining({ __ts: CONFIRMED }),
      requestedAt: { __fakeFieldValue: "serverTimestamp" },
      status: "requested",
      expireAt: expect.objectContaining({ __ts: NOW + 30 * DAY }),
    });
    expect(REQ_ID).toBe(CASE_HASH_VECTORS[0].reqId);
    // 不放案號原文
    expect(JSON.stringify(doc)).not.toContain(CASE_ID);
    // 一律 create，不用 set／update
    expect(cpDb.calls.some(([op]) => op === "set" || op === "update")).toBe(false);
  });

  test("補強 1：確認時間超過 7 天、在 30 天內，照樣排入", async () => {
    const cpDb = makeCpDb();
    const { handle } = makeHandler(cpDb);
    const confirmedAtMs = NOW - 8 * DAY;
    const result = await handle(cpCtx({ confirmedAtMs }));
    expect(result.writes).toBe(1);
    expect(result.scanCursor.requested).toBe(true);
    expect(cpDb.store.get(REQ_PATH).confirmedAt.toMillis()).toBe(confirmedAtMs);
    expect(cpDb.store.get(REQ_PATH).expireAt.toMillis()).toBe(NOW + CP_REMOVAL_REQUEST_WINDOW_MS);
  });

  test("ALREADY_EXISTS 視為已排入：不重寫、不改既有內容，游標記 requested", async () => {
    const existing = { status: "queued", caseHash: "x", requestedAt: "earlier" };
    const cpDb = makeCpDb({ docs: { [REQ_PATH]: existing } });
    const { handle } = makeHandler(cpDb);
    const result = await handle(cpCtx());
    expect(result).toEqual({ done: false, reads: 1, writes: 0, scanCursor: { v: 1, waitingSince: NOW, requested: true } });
    expect(cpDb.store.get(REQ_PATH)).toBe(existing);
    for (const code of ["already-exists", "ALREADY_EXISTS"]) {
      const other = makeCpDb({ createError: Object.assign(new Error("x"), { code }) });
      const r = await makeHandler(other).handle(cpCtx());
      expect(r.scanCursor.requested).toBe(true);
      expect(r.writes).toBe(0);
    }
  });

  test("其他寫入錯誤：不丟錯、requested 維持 false、下一輪再寫；log 只帶案號與錯誤碼、不含 uid", async () => {
    const cpDb = makeCpDb({ createError: Object.assign(new Error(`denied for ${UID}`), { code: 7 }) });
    const { handle, logs } = makeHandler(cpDb);
    const result = await handle(cpCtx());
    expect(result).toEqual({ done: false, reads: 1, writes: 0, scanCursor: { v: 1, waitingSince: NOW } });
    expect(logs).toEqual([["warn", "[accountDeletionCpRemoval] request write failed", { caseId: CASE_ID, code: 7 }]]);
    expect(JSON.stringify(logs)).not.toContain(UID);

    // 下一輪（沿用上一輪游標）再寫一次
    const again = makeCpDb();
    const next = await makeHandler(again).handle(cpCtx({ scanCursor: result.scanCursor }));
    expect(next.writes).toBe(1);
    expect(next.scanCursor).toEqual({ v: 1, waitingSince: NOW, requested: true });

    // 沒注入 logger 也不丟錯
    const noLogger = await makeHandler(makeCpDb({ createError: new Error("x") }), { logger: undefined }).handle(cpCtx());
    expect(noLogger.writes).toBe(0);
  });

  test("ready 時 0 寫；確認時間缺漏、不合法或沒注入 Timestamp 時不寫", async () => {
    const ready = makeCpDb({ docs: { [JOB_PATH]: { ...OURS, status: "done" } } });
    expect(await makeHandler(ready).handle(cpCtx())).toEqual({ done: true, reads: 1, writes: 0 });
    expect(ready.calls).toEqual([["get", JOB_PATH]]);

    for (const bad of [undefined, null, 0, -1, 1.5, "1", NOW + 1]) {
      const cpDb = makeCpDb();
      const r = await makeHandler(cpDb).handle(cpCtx({ confirmedAtMs: bad }));
      expect(r).toEqual({ done: false, reads: 1, writes: 0, scanCursor: { v: 1, waitingSince: NOW } });
      expect(cpDb.calls.filter(([op]) => op !== "get")).toEqual([]);
    }
    const noTs = makeCpDb();
    const r = await makeHandler(noTs, { Timestamp: undefined }).handle(cpCtx());
    expect(r.writes).toBe(0);
    expect(noTs.calls.filter(([op]) => op !== "get")).toEqual([]);
  });

  test("已經 requested 時重跑 0 寫（讀排入文件，狀態 requested／queued／不存在都照常等待）", async () => {
    for (const request of [{ status: "requested" }, { status: "queued" }, undefined]) {
      const docs = request ? { [REQ_PATH]: request } : {};
      const cpDb = makeCpDb({ docs });
      const cursor = { v: 1, waitingSince: NOW - 1000, requested: true };
      const r = await makeHandler(cpDb).handle(cpCtx({ scanCursor: cursor }));
      expect(r).toEqual({ done: false, reads: 2, writes: 0, scanCursor: cursor });
      expect(cpDb.calls.map(([op, path]) => [op, path])).toEqual([["get", JOB_PATH], ["get", REQ_PATH]]);
    }
    // 排入文件讀取失敗：不丟錯，照常等待
    const failing = makeCpDb({ requestReadError: Object.assign(new Error("x"), { code: 14 }) });
    const r = await makeHandler(failing).handle(cpCtx({ scanCursor: { v: 1, waitingSince: NOW, requested: true } }));
    expect(r.done).toBe(false);
    expect(r.writes).toBe(0);
  });

  test("讀到 rejected 立刻丟 cp_request_rejected（不必等 24 小時）；24 小時逾時照舊優先", async () => {
    const cpDb = makeCpDb({ docs: { [REQ_PATH]: { status: "rejected" } } });
    const err = await makeHandler(cpDb).handle(cpCtx({ scanCursor: { v: 1, waitingSince: NOW - 1000, requested: true } })).catch((e) => e);
    expect(err.code).toBe("cp_request_rejected");
    expect(JSON.stringify(err)).not.toContain(UID);

    const timeout = await makeHandler(makeCpDb()).handle(cpCtx({ scanCursor: { v: 1, waitingSince: NOW - CP_REMOVAL_WAIT_LIMIT_MS, requested: true } })).catch((e) => e);
    expect(timeout.code).toBe("cp_removal_timeout");
    const timeoutNotRequested = makeCpDb();
    const t2 = await makeHandler(timeoutNotRequested).handle(cpCtx({ scanCursor: { v: 1, waitingSince: NOW - CP_REMOVAL_WAIT_LIMIT_MS } })).catch((e) => e);
    expect(t2.code).toBe("cp_removal_timeout");
    expect(timeoutNotRequested.calls.filter(([op]) => op === "create")).toEqual([]);
  });

  test("游標新形狀驗證：requested 只認 true；舊形狀、壞游標都當還沒排入", async () => {
    for (const cursor of [
      { v: 1, waitingSince: NOW - 10, requested: "yes" },
      { v: 1, waitingSince: NOW - 10, requested: 1 },
      { v: 1, waitingSince: NOW - 10 },
    ]) {
      const cpDb = makeCpDb();
      const r = await makeHandler(cpDb).handle(cpCtx({ scanCursor: cursor }));
      expect(r.writes).toBe(1);
      expect(r.scanCursor).toEqual({ v: 1, waitingSince: NOW - 10, requested: true });
    }
    for (const cursor of ["x", { v: 2, waitingSince: NOW - 10, requested: true }, { v: 1, waitingSince: NOW + 1, requested: true }]) {
      const cpDb = makeCpDb();
      const r = await makeHandler(cpDb).handle(cpCtx({ scanCursor: cursor }));
      expect(r.scanCursor).toEqual({ v: 1, waitingSince: NOW, requested: true });
      expect(cpDb.calls.filter(([op]) => op === "create")).toHaveLength(1);
    }
  });

  test("賽事庫工作 error 照舊轉人工，不寫排入文件", async () => {
    const cpDb = makeCpDb({ docs: { [JOB_PATH]: { status: "error" } } });
    const err = await makeHandler(cpDb).handle(cpCtx()).catch((e) => e);
    expect(err.code).toBe("cp_removal_job_error");
    expect(cpDb.calls).toEqual([["get", JOB_PATH]]);
  });

  test("補強 3：rejected → 轉人工 → 站長手動以帳號刪除執行 → 續跑通過", async () => {
    const cpDb = makeCpDb();
    const { handle } = makeHandler(cpDb);

    // 第 1 輪：寫排入文件
    const r1 = await handle(cpCtx());
    expect(r1.writes).toBe(1);
    // functions-cp 核對不合格，標 rejected
    cpDb.store.set(REQ_PATH, { ...cpDb.store.get(REQ_PATH), status: "rejected" });

    // 第 2 輪：讀到 rejected → 轉人工
    const e2 = await handle(cpCtx({ scanCursor: r1.scanCursor })).catch((e) => e);
    expect(e2.code).toBe("cp_request_rejected");

    // 站長在賽事後台以帳號刪除身分執行：工作排入（本件確認後），一輪跑不完仍 queued
    cpDb.store.set(JOB_PATH, { ...OURS, requestedAt: Timestamp.fromMillis(NOW - 1000), status: "queued" });
    cpDb.calls.length = 0;
    const r3 = await handle(cpCtx({ scanCursor: r1.scanCursor }));
    // 本件的 queued 不再看排入文件（不會被 rejected 擋回），照常等待
    expect(r3).toEqual({ done: false, reads: 1, writes: 0, scanCursor: r1.scanCursor });
    expect(cpDb.calls.map(([op, path]) => [op, path])).toEqual([["get", JOB_PATH]]);

    // 工作完成 → 往下走
    cpDb.store.set(JOB_PATH, { ...cpDb.store.get(JOB_PATH), status: "done" });
    expect(await handle(cpCtx({ scanCursor: r1.scanCursor }))).toEqual({ done: true, reads: 1, writes: 0 });

    // 對照：不是本件的 queued（例如站長選了 subject_request）仍會被 rejected 擋下
    cpDb.store.set(JOB_PATH, { kind: "admin", reasonCode: "subject_request", requestedAt: Timestamp.fromMillis(NOW - 1000), status: "queued" });
    const e4 = await handle(cpCtx({ scanCursor: r1.scanCursor })).catch((e) => e);
    expect(e4.code).toBe("cp_request_rejected");
  });

  test("排入文件被拒但工作已 ready：先讀工作文件，ready 就結束（不讀排入文件）", async () => {
    const cpDb = makeCpDb({ docs: { [JOB_PATH]: { ...OURS, status: "waiting", waiting: { c1: 1 } }, [REQ_PATH]: { status: "rejected" } } });
    const r = await makeHandler(cpDb).handle(cpCtx({ scanCursor: { v: 1, waitingSince: NOW, requested: true } }));
    expect(r).toEqual({ done: true, reads: 1, writes: 0 });
    expect(cpDb.calls).toEqual([["get", JOB_PATH]]);
  });
});

describe("輔助函式", () => {
  test("buildCpRemovalRequestDoc 拒絕不合法時間", () => {
    const base = { uid: UID, caseId: CASE_ID, confirmedAtMs: CONFIRMED, nowMs: NOW, Timestamp, FieldValue };
    expect(buildCpRemovalRequestDoc(base).id).toBe(REQ_ID);
    expect(() => buildCpRemovalRequestDoc({ ...base, confirmedAtMs: 0 })).toThrow(TypeError);
    expect(() => buildCpRemovalRequestDoc({ ...base, nowMs: "x" })).toThrow(TypeError);
  });

  test("createCpRemovalRequest 組文件失敗回 request_build_failed、不碰資料庫", async () => {
    const cpDb = makeCpDb();
    const r = await createCpRemovalRequest({ cpDb, uid: UID, caseId: "bad/case", confirmedAtMs: CONFIRMED, nowMs: NOW, Timestamp, FieldValue });
    expect(r).toEqual({ outcome: "failed", code: "request_build_failed" });
    expect(cpDb.calls).toEqual([]);
  });

  test("readCpRemovalRequestStatus：未知狀態回 unknown；讀取失敗丟 cp_request_read_failed", async () => {
    const cpDb = makeCpDb({ docs: { [REQ_PATH]: { status: "weird" } } });
    expect(await readCpRemovalRequestStatus({ cpDb, uid: UID, caseId: CASE_ID })).toEqual({ outcome: "unknown" });
    const failing = makeCpDb({ requestReadError: Object.assign(new Error(UID), { code: 14 }) });
    const err = await readCpRemovalRequestStatus({ cpDb: failing, uid: UID, caseId: CASE_ID }).catch((e) => e);
    expect(err.message).toBe("cp_request_read_failed");
    expect(err.code).toBe(14);
  });

  test("clearCpRemovalRequestUid：只刪 uid 欄；文件不存在或失敗不丟錯", async () => {
    const cpDb = makeCpDb({ docs: { [REQ_PATH]: { status: "queued", uid: UID, caseHash: "h" } } });
    expect(await clearCpRemovalRequestUid({ cpDb, uid: UID, caseId: CASE_ID, FieldValue })).toEqual({ ok: true });
    expect(cpDb.store.get(REQ_PATH)).toEqual({ status: "queued", caseHash: "h" });
    expect(await clearCpRemovalRequestUid({ cpDb: makeCpDb(), uid: UID, caseId: CASE_ID, FieldValue })).toEqual({ ok: false });
    expect(await clearCpRemovalRequestUid({ cpDb: {}, uid: UID, caseId: CASE_ID, FieldValue })).toEqual({ ok: false });
  });
});

describe("完成終結器：盡力刪排入文件的 uid（第 5 題 (a)）", () => {
  function setup(cpDocs) {
    const db = createFakeFirestore({
      [`accountDeletionRequests/${UID}`]: {
        state: "executing", requestedAt: NOW - 1000, summaryHash: "a".repeat(64), summaryIssuedAt: NOW - 900,
        executionStartedAt: CONFIRMED, manualFrom: null, withdrawnBy: null, completedAt: null,
        caseId: CASE_ID, execCursor: "step3_ready", leaseUntil: 777,
      },
    });
    const cpDb = makeCpDb({ docs: { [JOB_PATH]: { ...OURS, status: "done" }, ...cpDocs } });
    const finalize = createCompletionFinalizer({
      db, cpDb, FieldValue, Timestamp, now: () => NOW,
      logger: { info() {}, warn() {}, error() {} },
      notifyCompletion: async () => ({ delivered: false }),
    });
    const ref = db.collection("accountDeletionRequests").doc(UID);
    return { db, cpDb, finalize, ref };
  }

  test("完成後排入文件沒有 uid，其他欄位不動", async () => {
    const { db, cpDb, finalize, ref } = setup({ [REQ_PATH]: { status: "queued", uid: UID, caseHash: "h" } });
    expect(await finalize({ ref, uid: UID, caseId: CASE_ID, myLease: 777 })).toEqual({ outcome: "completed" });
    expect(cpDb.store.get(REQ_PATH)).toEqual({ status: "queued", caseHash: "h" });
    expect(db.dump()[`${RECEIPTS_COLLECTION}/${CASE_ID}`]).toBeTruthy();
  });

  test("排入文件不存在（或刪除失敗）不擋完成", async () => {
    const { db, finalize, ref } = setup({});
    expect(await finalize({ ref, uid: UID, caseId: CASE_ID, myLease: 777 })).toEqual({ outcome: "completed" });
    expect(db.dump()[`accountDeletionRequests/${UID}`]).toBeUndefined();
  });
});

describe("接線：cp_removal 步驟經分派器寫出排入文件（Timestamp 由 common 注入）", () => {
  test("真位置表 cp.removal-job", async () => {
    const cpDb = makeCpDb();
    const handlers = createAccountDeletionPhaseHandlers({
      db: createFakeFirestore({}),
      FieldValue,
      FieldPath,
      Timestamp,
      now: () => NOW,
      getFirestore: () => cpDb,
      getStorage: () => ({}),
      authAdmin: {},
      cancelRegistrationsForEvent: jest.fn(),
      writeAudit: jest.fn(),
      formatTime: (ms) => `T:${ms}`,
      getSigninKey: jest.fn(),
      getKeyring: jest.fn(),
      fetchImpl: jest.fn(),
      projectId: "demo",
    });
    const entry = loadLocationTable().entries.find((e) => e.id === "cp.removal-job");
    const r = await handlers.cp_removal(cpCtx({ entry }));
    expect(r).toEqual({ done: false, reads: 1, writes: 1, scanCursor: { v: 1, waitingSince: NOW, requested: true } });
    expect(cpDb.store.get(REQ_PATH).uid).toBe(UID);
  });
});
