"use strict";

const { createFakeFirestore, FieldValue, FieldPath } = require("./account-deletion-fake-db");
const {
  createAccountDeletionTickHandler,
} = require("../../functions/account-deletion-tick");
const {
  computeDayN,
  planOwnerAlertKinds,
  isConfirmationOverdue,
} = require("../../functions/account-deletion-reminders");
const { taipeiDayKey } = require("../../functions/notification-fields");

const UID = "U_TEST_erin001";
const UID2 = "U_TEST_fay0002";
const O1 = "U_OWNER_one001";
const O2 = "U_OWNER_two002";
const CASE_ID = "DR-1115-ABCD";
const CASE_ID2 = "DR-1115-BCDE";
const NOW = 1700000000000;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const dayKey = taipeiDayKey(NOW);

const SMALL_TABLE = {
  version: "t",
  entries: [{ id: "d1", action: "blocking_duty", query: { collection: "teams" } }],
};

function makeRecord(fields) {
  return {
    state: "cooling_off",
    requestedAt: NOW,
    summaryHash: null,
    summaryIssuedAt: null,
    executionStartedAt: null,
    manualFrom: null,
    withdrawnBy: null,
    completedAt: null,
    ...fields,
  };
}

function makeExecutingFields(requestedAt) {
  return {
    caseId: CASE_ID,
    ...makeRecord({
      state: "executing",
      requestedAt,
      executionStartedAt: NOW - 1000,
      summaryHash: "a".repeat(64),
      summaryIssuedAt: NOW - 2000,
    }),
  };
}

function makeHarness({ db = null, data = {}, injectFieldValue = true, cpDb, injectCpDb = true } = {}) {
  const nowRef = { value: NOW };
  const resolvedDb = db || createFakeFirestore({
    "accountDeletionConfig/runtime": { enabled: true },
    ...data,
  });
  const resolvedCpDb = cpDb !== undefined
    ? cpDb
    : createFakeFirestore({ "cpOwnerConfig/removal": { uids: [O1, O2] } });
  const logs = [];
  const logger = {
    info: (message, meta) => logs.push(["info", message, meta]),
    warn: (message, meta) => logs.push(["warn", message, meta]),
    error: (message, meta) => logs.push(["error", message, meta]),
  };
  const collectSnapshot = jest.fn(async () => ({ counts: { d1: 1 } }));
  const executeOne = jest.fn(async () => "waiting");
  const deps = {
    db: resolvedDb,
    FieldPath,
    logger,
    now: () => nowRef.value,
    loadTable: () => SMALL_TABLE,
    collectSnapshot,
    executeOne,
  };
  if (injectFieldValue) deps.FieldValue = FieldValue;
  if (injectCpDb && resolvedCpDb !== null) deps.cpDb = resolvedCpDb;
  const handler = createAccountDeletionTickHandler(deps);
  const run = async () => handler();
  return { db: resolvedDb, cpDb: resolvedCpDb, nowRef, logs, collectSnapshot, executeOne, run };
}

function inboxOwnerPath(ownerUid, caseId = CASE_ID, key = dayKey) {
  return `users/${ownerUid}/inbox/acctdel_${caseId}_owner_${key}`;
}

function errorLogs(logs, message) {
  return logs.filter(([level, msg]) => level === "error" && msg === message);
}

function expectNoPiiInLogs(logs) {
  const text = JSON.stringify(logs);
  expect(text).not.toContain(UID);
  expect(text).not.toContain(UID2);
  expect(text).not.toContain(O1);
  expect(text).not.toContain(O2);
}

describe("W7-10b 站長提醒與期限告警", () => {
  test("案例 1：executing 第 25 天寄站長信、寫防重複標記、記固定標記 error log", async () => {
    const h = makeHarness({
      data: { [`accountDeletionRequests/${UID}`]: makeExecutingFields(NOW - 24 * DAY_MS) },
    });
    const result = await h.run();
    const dump = h.db.dump();

    const p1 = inboxOwnerPath(O1);
    const p2 = inboxOwnerPath(O2);
    expect(dump[p1]).toBeTruthy();
    expect(dump[p2]).toBeTruthy();
    expect(dump[p1].title).toBe("刪除帳號申請提醒");
    expect(dump[p1].body).toBe(
      "案號 DR-1115-ABCD，第 25 天，狀態：執行中。請到後台「刪除帳號申請」處理。"
    );
    expect(dump[p2].title).toBe("刪除帳號申請提醒");
    expect(dump[p2].body).toBe(dump[p1].body);

    const req = dump[`accountDeletionRequests/${UID}`];
    expect(req.ownerReminderKey).toBe(`${CASE_ID}_${dayKey}`);
    expect(req.ownerReminderAt).toBe(NOW);

    const alerts = errorLogs(h.logs, "[accountDeletionAlert] deadline");
    expect(alerts.length).toBe(1);
    expect(alerts[0][2]).toStrictEqual({ caseId: CASE_ID });
    expect(result.reminders.owner).toBe(1);

    expect(JSON.stringify(dump[p1])).not.toContain(UID);
    expect(JSON.stringify(dump[p2])).not.toContain(UID);
    expectNoPiiInLogs(h.logs);
  });

  test("案例 2：第 24 天不寄、不寫、不讀賽事庫、無 alert", async () => {
    const h = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: makeExecutingFields(
          NOW - 24 * DAY_MS + 1
        ),
      },
    });
    const spy = jest.spyOn(h.cpDb, "collection");
    const result = await h.run();
    const dump = h.db.dump();

    expect(dump[inboxOwnerPath(O1)]).toBeUndefined();
    expect(dump[inboxOwnerPath(O2)]).toBeUndefined();
    const req = dump[`accountDeletionRequests/${UID}`];
    expect(req.ownerReminderKey).toBeUndefined();
    expect(spy).toHaveBeenCalledTimes(0);
    expect(errorLogs(h.logs, "[accountDeletionAlert] deadline").length).toBe(0);
    expect(result.reminders.owner).toBeUndefined();
    expectNoPiiInLogs(h.logs);
  });

  test("案例 3：同日重跑不重複；換日再寄並遞增告警數", async () => {
    const h = makeHarness({
      data: { [`accountDeletionRequests/${UID}`]: makeExecutingFields(NOW - 24 * DAY_MS) },
    });
    await h.run();
    await h.run();
    let alerts = errorLogs(h.logs, "[accountDeletionAlert] deadline");
    expect(alerts.length).toBe(1);

    // 隔天再跑：dayKey、dayN 皆變
    const nextDay = NOW + DAY_MS;
    h.nowRef.value = nextDay;
    const nextKey = taipeiDayKey(nextDay);
    const r2 = await h.run();
    alerts = errorLogs(h.logs, "[accountDeletionAlert] deadline");
    expect(alerts.length).toBe(2);

    const dump = h.db.dump();
    const p1Next = inboxOwnerPath(O1, CASE_ID, nextKey);
    const p2Next = inboxOwnerPath(O2, CASE_ID, nextKey);
    expect(dump[p1Next]).toBeTruthy();
    expect(dump[p2Next]).toBeTruthy();
    expect(dump[p1Next].body).toBe(
      "案號 DR-1115-ABCD，第 26 天，狀態：執行中。請到後台「刪除帳號申請」處理。"
    );
    expect(r2.reminders.owner).toBe(1);
    expectNoPiiInLogs(h.logs);
  });

  test("案例 4：兩案件同日到期，白名單只讀一次", async () => {
    const h = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: makeExecutingFields(NOW - 24 * DAY_MS),
        [`accountDeletionRequests/${UID2}`]: {
          caseId: CASE_ID2,
          ...makeRecord({
            state: "executing",
            requestedAt: NOW - 24 * DAY_MS,
            executionStartedAt: NOW - 1000,
            summaryHash: "a".repeat(64),
            summaryIssuedAt: NOW - 2000,
          }),
        },
      },
    });
    const spy = jest.spyOn(h.cpDb, "collection");
    const result = await h.run();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(result.reminders.owner).toBe(2);

    const dump = h.db.dump();
    expect(dump[inboxOwnerPath(O1)]).toBeTruthy();
    expect(dump[inboxOwnerPath(O2)]).toBeTruthy();
    expect(dump[inboxOwnerPath(O1, CASE_ID2)]).toBeTruthy();
    expect(dump[inboxOwnerPath(O2, CASE_ID2)]).toBeTruthy();
    expect(errorLogs(h.logs, "[accountDeletionAlert] deadline").length).toBe(2);
    expectNoPiiInLogs(h.logs);
  });

  test("案例 4b：停等中的案件（去識別等活動結束、賽事庫等移除工作）第 25 天照常寄期限告警（顧問 §3.1806）", async () => {
    const waitingFields = (caseId, execStep, execLocation, execScanCursor) => ({
      caseId,
      ...makeRecord({
        state: "executing",
        requestedAt: NOW - 24 * DAY_MS,
        executionStartedAt: NOW - 1000,
        summaryHash: "a".repeat(64),
        summaryIssuedAt: NOW - 2000,
      }),
      execCursor: "step3_ready",
      execStep,
      execLocation,
      execScanCursor,
    });
    const h = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: waitingFields(
          CASE_ID, "deidentify", "main.registrations.closed", { v: 1, q: 0, after: null, waited: true }
        ),
        [`accountDeletionRequests/${UID2}`]: waitingFields(
          CASE_ID2, "cp_removal", "cp.removal-job", { v: 1, waitingSince: NOW - HOUR_MS }
        ),
      },
    });
    // 執行器本輪只推進游標、仍在等（location_partial），不轉狀態
    h.executeOne.mockImplementation(async (ref) => {
      await ref.update({ execScanCursor: { v: 1, waitingSince: NOW - HOUR_MS, touched: true } });
      return "location_partial";
    });

    const result = await h.run();
    expect(h.executeOne).toHaveBeenCalledTimes(2);
    expect(result.execution).toEqual({ location_partial: 2 });
    expect(result.reminders.owner).toBe(2);

    const dump = h.db.dump();
    for (const caseId of [CASE_ID, CASE_ID2]) {
      expect(dump[inboxOwnerPath(O1, caseId)].body).toBe(
        `案號 ${caseId}，第 25 天，狀態：執行中。請到後台「刪除帳號申請」處理。`
      );
      expect(dump[inboxOwnerPath(O2, caseId)]).toBeTruthy();
    }
    expect(dump[`accountDeletionRequests/${UID}`].state).toBe("executing");
    expect(dump[`accountDeletionRequests/${UID}`].execStep).toBe("deidentify");
    expect(errorLogs(h.logs, "[accountDeletionAlert] deadline").length).toBe(2);
    expectNoPiiInLogs(h.logs);
  });

  test("案例 5：白名單不可用三種 → owner_skipped=2、log 一次、無寫；換好 cpDb 再跑照寄", async () => {
    const badCps = [
      createFakeFirestore(),
      createFakeFirestore({ "cpOwnerConfig/removal": { uids: "not-array" } }),
      {
        collection: () => ({
          doc: () => ({
            get: async () => { throw new Error("boom"); },
          }),
        }),
      },
    ];

    for (const badCpDb of badCps) {
      const h1 = makeHarness({
        data: {
          [`accountDeletionRequests/${UID}`]: makeExecutingFields(NOW - 24 * DAY_MS),
          [`accountDeletionRequests/${UID2}`]: {
            caseId: CASE_ID2,
            ...makeRecord({
              state: "executing",
              requestedAt: NOW - 24 * DAY_MS,
              executionStartedAt: NOW - 1000,
              summaryHash: "a".repeat(64),
              summaryIssuedAt: NOW - 2000,
            }),
          },
        },
        cpDb: badCpDb,
      });
      const r1 = await h1.run();
      expect(r1.reminders.owner_skipped).toBe(2);
      expect(r1.reminders.owner).toBeUndefined();

      const dump1 = h1.db.dump();
      expect(dump1[`accountDeletionRequests/${UID}`].ownerReminderKey).toBeUndefined();
      expect(dump1[`accountDeletionRequests/${UID2}`].ownerReminderKey).toBeUndefined();

      const unavailable = errorLogs(h1.logs, "[accountDeletionTick] owner allowlist unavailable");
      expect(unavailable.length).toBe(1);
      expect(unavailable[0][2]).toBeUndefined();

      expectNoPiiInLogs(h1.logs);

      // 換正常 cpDb，共用同一個主庫，照常寄出
      const h2 = makeHarness({ db: h1.db, cpDb: createFakeFirestore({ "cpOwnerConfig/removal": { uids: [O1, O2] } }) });
      const r2 = await h2.run();
      expect(r2.reminders.owner).toBe(2);
      const dump2 = h2.db.dump();
      expect(dump2[`accountDeletionRequests/${UID}`].ownerReminderKey).toBe(`${CASE_ID}_${dayKey}`);
      expect(dump2[`accountDeletionRequests/${UID2}`].ownerReminderKey).toBe(`${CASE_ID2}_${dayKey}`);
    }
  });

  test("案例 6：白名單過濾與截斷", async () => {
    const cp1 = createFakeFirestore({
      "cpOwnerConfig/removal": { uids: [O1, "", "a/b", 123, O1, O2] },
    });
    const h1 = makeHarness({
      data: { [`accountDeletionRequests/${UID}`]: makeExecutingFields(NOW - 24 * DAY_MS) },
      cpDb: cp1,
    });
    await h1.run();
    const dump1 = h1.db.dump();
    expect(dump1[inboxOwnerPath(O1)]).toBeTruthy();
    expect(dump1[inboxOwnerPath(O2)]).toBeTruthy();
    const ownerInboxes1 = Object.keys(dump1).filter((p) => p.startsWith("users/U_OWNER_"));
    expect(ownerInboxes1.length).toBe(2);

    // 12 個合法 uid → 只寄前 10
    const many = [];
    for (let i = 0; i < 12; i += 1) many.push(`U_OWNER_bulk${i}`);
    const cp2 = createFakeFirestore({ "cpOwnerConfig/removal": { uids: many } });
    const h2 = makeHarness({
      data: { [`accountDeletionRequests/${UID}`]: makeExecutingFields(NOW - 24 * DAY_MS) },
      cpDb: cp2,
    });
    await h2.run();
    const dump2 = h2.db.dump();
    const ownerInboxes2 = Object.keys(dump2).filter((p) => p.startsWith("users/U_OWNER_"));
    expect(ownerInboxes2.length).toBe(10);
    for (let i = 0; i < 10; i += 1) {
      expect(dump2[inboxOwnerPath(many[i])]).toBeTruthy();
    }
    expect(dump2[inboxOwnerPath(many[10])]).toBeUndefined();
    expect(dump2[inboxOwnerPath(many[11])]).toBeUndefined();
  });

  test("案例 7：沒注入 cpDb → 不寄、無 alert、無防重複標記", async () => {
    const h = makeHarness({
      data: { [`accountDeletionRequests/${UID}`]: makeExecutingFields(NOW - 24 * DAY_MS) },
      injectCpDb: false,
    });
    const result = await h.run();
    const dump = h.db.dump();
    expect(dump[`accountDeletionRequests/${UID}`].ownerReminderKey).toBeUndefined();
    expect(errorLogs(h.logs, "[accountDeletionAlert] deadline").length).toBe(0);
    expect(result.reminders.owner).toBeUndefined();
    expectNoPiiInLogs(h.logs);
  });

  test("案例 8：manual_review（executing）與 manual_review（pending_duties）狀態字", async () => {
    // manualFrom=executing 第 31 天 → 站長信狀態「需人工（執行中斷）」
    const h1 = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: {
          caseId: CASE_ID,
          ...makeRecord({
            state: "manual_review",
            manualFrom: "executing",
            requestedAt: NOW - 30 * DAY_MS,
            executionStartedAt: NOW - 31 * DAY_MS,
            summaryHash: "a".repeat(64),
            summaryIssuedAt: NOW - 31 * DAY_MS,
          }),
        },
      },
    });
    await h1.run();
    let dump1 = h1.db.dump();
    expect(dump1[inboxOwnerPath(O1)].body).toBe(
      "案號 DR-1115-ABCD，第 31 天，狀態：需人工（執行中斷）。請到後台「刪除帳號申請」處理。"
    );

    // manualFrom=pending_duties 第 28 天 → 本人 duty_final 與站長信都寄，狀態「需人工（職務逾期）」
    const h2 = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: {
          caseId: CASE_ID,
          ...makeRecord({
            state: "manual_review",
            manualFrom: "pending_duties",
            requestedAt: NOW - 27 * DAY_MS,
          }),
        },
      },
    });
    const r2 = await h2.run();
    const dump2 = h2.db.dump();
    // 本人 duty_final
    expect(dump2[`users/${UID}/inbox/acctdel_${CASE_ID}_duty_final`]).toBeTruthy();
    expect(r2.reminders.duty_final).toBe(1);
    // 站長信
    expect(dump2[inboxOwnerPath(O1)].body).toBe(
      "案號 DR-1115-ABCD，第 28 天，狀態：需人工（職務逾期）。請到後台「刪除帳號申請」處理。"
    );
    expect(r2.reminders.owner).toBe(1);
    expectNoPiiInLogs(h1.logs);
    expectNoPiiInLogs(h2.logs);
  });

  test("案例 9：ownerReminderKey 已是今天 → 不讀賽事庫；舊案件值 → 照寄", async () => {
    const h1 = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: {
          ...makeExecutingFields(NOW - 24 * DAY_MS),
          ownerReminderKey: `${CASE_ID}_${dayKey}`,
        },
      },
    });
    const spy = jest.spyOn(h1.cpDb, "collection");
    const r1 = await h1.run();
    expect(spy).toHaveBeenCalledTimes(0);
    expect(r1.reminders.owner).toBeUndefined();
    const dump1 = h1.db.dump();
    expect(dump1[inboxOwnerPath(O1)]).toBeUndefined();
    expectNoPiiInLogs(h1.logs);

    const h2 = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: {
          ...makeExecutingFields(NOW - 24 * DAY_MS),
          ownerReminderKey: `DR-1101-WXYZ_${dayKey}`,
        },
      },
    });
    const r2 = await h2.run();
    expect(r2.reminders.owner).toBe(1);
    const dump2 = h2.db.dump();
    expect(dump2[inboxOwnerPath(O1)]).toBeTruthy();
    expect(dump2[inboxOwnerPath(O2)]).toBeTruthy();
    expect(dump2[`accountDeletionRequests/${UID}`].ownerReminderKey).toBe(
      `${CASE_ID}_${dayKey}`
    );
    expectNoPiiInLogs(h2.logs);
  });

  test("案例 11：computeDayN 邊界與 planOwnerAlertKinds 非法 caseId", () => {
    // 送出當下 = 第 1 天
    expect(computeDayN(NOW, NOW)).toBe(1);
    // 未滿 1 天（差 1 毫秒）仍為第 1 天
    expect(computeDayN(NOW, NOW + DAY_MS - 1)).toBe(1);
    // 剛滿 1 天 → 第 2 天（差 1 毫秒越過邊界）
    expect(computeDayN(NOW, NOW + DAY_MS)).toBe(2);
    expect(computeDayN(NOW, NOW + DAY_MS + 1)).toBe(2);
    // now 早於 requestedAt → null
    expect(computeDayN(NOW, NOW - 1)).toBe(null);
    // 非法輸入 → null
    expect(computeDayN(NaN, NOW)).toBe(null);
    expect(computeDayN(NOW, Infinity)).toBe(null);
    expect(computeDayN(-1, NOW)).toBe(null);

    const record = makeRecord({
      state: "executing",
      requestedAt: NOW - 24 * DAY_MS,
      executionStartedAt: NOW - 1000,
      summaryHash: "a".repeat(64),
      summaryIssuedAt: NOW - 2000,
    });
    expect(planOwnerAlertKinds({ caseId: "bad" }, record, NOW)).toEqual([]);
    expect(planOwnerAlertKinds({ caseId: CASE_ID }, { ...record, state: "completed" }, NOW)).toEqual([]);
    expect(planOwnerAlertKinds({ caseId: CASE_ID }, record, NOW)).toEqual(["deadline"]);
    expect(
      planOwnerAlertKinds(
        { caseId: CASE_ID },
        { ...record, requestedAt: NOW - 23 * DAY_MS },
        NOW
      )
    ).toEqual([]);
  });
});

describe("W7-10 待確認逾期提醒（§3.1804 第 3 題）", () => {
  test("案例 1：待確認且無摘要 → 站長各一封、confirmation_overdue log", async () => {
    const h = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: {
          caseId: CASE_ID,
          ...makeRecord({
            state: "awaiting_confirmation",
            requestedAt: NOW - 9 * DAY_MS,
            summaryHash: null,
            summaryIssuedAt: null,
          }),
        },
      },
    });
    const result = await h.run();
    const dump = h.db.dump();

    const p1 = inboxOwnerPath(O1);
    const p2 = inboxOwnerPath(O2);
    expect(dump[p1]).toBeTruthy();
    expect(dump[p2]).toBeTruthy();
    expect(dump[p1].body).toBe(
      "案號 DR-1115-ABCD，第 10 天，狀態：待站長確認。請到後台「刪除帳號申請」處理。"
    );
    expect(dump[p2].body).toBe(dump[p1].body);
    expect(result.reminders.owner).toBe(1);

    const logs = errorLogs(h.logs, "[accountDeletionAlert] confirmation_overdue");
    expect(logs.length).toBe(1);
    expect(logs[0][2]).toStrictEqual({ caseId: CASE_ID });
    expect(errorLogs(h.logs, "[accountDeletionAlert] deadline").length).toBe(0);
    expect(h.logs.filter(([level]) => level === "error").length).toBe(1);
    expectNoPiiInLogs(h.logs);
  });

  test("案例 2：確認碼有效期內（71 小時）不提醒、不讀賽事庫", async () => {
    const h = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: {
          caseId: CASE_ID,
          ...makeRecord({
            state: "awaiting_confirmation",
            requestedAt: NOW - 9 * DAY_MS,
            summaryHash: "b".repeat(64),
            summaryIssuedAt: NOW - 71 * HOUR_MS,
          }),
        },
      },
    });
    const spy = jest.spyOn(h.cpDb, "collection");
    const result = await h.run();
    const dump = h.db.dump();

    expect(dump[inboxOwnerPath(O1)]).toBeUndefined();
    expect(dump[inboxOwnerPath(O2)]).toBeUndefined();
    expect(spy).toHaveBeenCalledTimes(0);
    expect(errorLogs(h.logs, "[accountDeletionAlert] confirmation_overdue").length).toBe(0);
    expect(result.reminders.owner).toBeUndefined();
    expectNoPiiInLogs(h.logs);
  });

  test("案例 3：剛好 72 小時 → 本輪作廢摘要且寄出提醒", async () => {
    const h = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: {
          caseId: CASE_ID,
          ...makeRecord({
            state: "awaiting_confirmation",
            requestedAt: NOW - 9 * DAY_MS,
            summaryHash: "b".repeat(64),
            summaryIssuedAt: NOW - 72 * HOUR_MS,
          }),
        },
      },
    });
    const result = await h.run();
    const dump = h.db.dump();
    const req = dump[`accountDeletionRequests/${UID}`];

    expect(req.summaryHash).toBe(null);
    expect(dump[inboxOwnerPath(O1)]).toBeTruthy();
    expect(dump[inboxOwnerPath(O2)]).toBeTruthy();
    expect(errorLogs(h.logs, "[accountDeletionAlert] confirmation_overdue").length).toBe(1);
    expect(result.reminders.owner).toBe(1);
    expectNoPiiInLogs(h.logs);
  });

  test("案例 4：期限告警與待確認逾期同日合併成一封，log 依序兩筆", async () => {
    const h = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: {
          caseId: CASE_ID,
          ...makeRecord({
            state: "awaiting_confirmation",
            requestedAt: NOW - 25 * DAY_MS,
            summaryHash: null,
            summaryIssuedAt: null,
          }),
        },
      },
    });
    const result = await h.run();
    const dump = h.db.dump();

    const ownerInboxKeys = Object.keys(dump).filter((p) => p.startsWith("users/U_OWNER_"));
    expect(ownerInboxKeys.length).toBe(2);
    expect(dump[inboxOwnerPath(O1)]).toBeTruthy();
    expect(dump[inboxOwnerPath(O2)]).toBeTruthy();
    expect(dump[`accountDeletionRequests/${UID}`].ownerReminderKey).toBe(
      `${CASE_ID}_${dayKey}`
    );
    expect(result.reminders.owner).toBe(1);

    const deadlineLogs = errorLogs(h.logs, "[accountDeletionAlert] deadline");
    const confirmLogs = errorLogs(h.logs, "[accountDeletionAlert] confirmation_overdue");
    expect(deadlineLogs.length).toBe(1);
    expect(confirmLogs.length).toBe(1);
    expect(deadlineLogs[0][2]).toStrictEqual({ caseId: CASE_ID });
    expect(confirmLogs[0][2]).toStrictEqual({ caseId: CASE_ID });

    const alertLogs = h.logs.filter(([, message]) => message.startsWith("[accountDeletionAlert] "));
    expect(alertLogs.map(([, message]) => message)).toEqual([
      "[accountDeletionAlert] deadline",
      "[accountDeletionAlert] confirmation_overdue",
    ]);

    await h.run();
    const dump2 = h.db.dump();
    const ownerInboxKeys2 = Object.keys(dump2).filter((p) => p.startsWith("users/U_OWNER_"));
    expect(ownerInboxKeys2.length).toBe(2);
    expect(errorLogs(h.logs, "[accountDeletionAlert] deadline").length).toBe(1);
    expect(errorLogs(h.logs, "[accountDeletionAlert] confirmation_overdue").length).toBe(1);
    expectNoPiiInLogs(h.logs);
  });

  test("案例 5：同日已有 ownerReminderKey → 待確認逾期也不再寄、不讀賽事庫", async () => {
    const h = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: {
          caseId: CASE_ID,
          ...makeRecord({
            state: "awaiting_confirmation",
            requestedAt: NOW - 24 * DAY_MS,
            summaryHash: null,
            summaryIssuedAt: null,
          }),
          ownerReminderKey: `${CASE_ID}_${dayKey}`,
        },
      },
    });
    const spy = jest.spyOn(h.cpDb, "collection");
    const result = await h.run();
    const dump = h.db.dump();

    expect(spy).toHaveBeenCalledTimes(0);
    expect(dump[inboxOwnerPath(O1)]).toBeUndefined();
    expect(dump[inboxOwnerPath(O2)]).toBeUndefined();
    expect(result.reminders.owner).toBeUndefined();
    expect(errorLogs(h.logs, "[accountDeletionAlert] deadline").length).toBe(0);
    expect(errorLogs(h.logs, "[accountDeletionAlert] confirmation_overdue").length).toBe(0);
    expectNoPiiInLogs(h.logs);
  });

  test("案例 6：isConfirmationOverdue 純函式邊界", () => {
    const base = makeRecord({
      state: "awaiting_confirmation",
      requestedAt: NOW - 9 * DAY_MS,
      summaryHash: null,
      summaryIssuedAt: null,
    });

    ["cooling_off", "pending_duties", "executing", "manual_review", "completed", "withdrawn"]
      .forEach((state) => {
        expect(isConfirmationOverdue({ ...base, state }, NOW)).toBe(false);
      });
    expect(isConfirmationOverdue({ ...base, summaryIssuedAt: null }, NOW)).toBe(true);
    expect(isConfirmationOverdue({
      ...base,
      summaryIssuedAt: NOW - 72 * HOUR_MS,
    }, NOW)).toBe(true);
    expect(isConfirmationOverdue({
      ...base,
      summaryIssuedAt: NOW - 72 * HOUR_MS + 1,
    }, NOW)).toBe(false);
  });

  test("案例 7：logger 紀錄不含 UID、O1、O2", async () => {
    const h = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: {
          caseId: CASE_ID,
          ...makeRecord({
            state: "awaiting_confirmation",
            requestedAt: NOW - 9 * DAY_MS,
            summaryHash: null,
            summaryIssuedAt: null,
          }),
        },
      },
    });
    await h.run();
    const text = JSON.stringify(h.logs);
    expect(text).not.toContain(UID);
    expect(text).not.toContain(O1);
    expect(text).not.toContain(O2);
    expectNoPiiInLogs(h.logs);
  });
});
