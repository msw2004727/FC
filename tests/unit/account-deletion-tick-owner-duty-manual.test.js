"use strict";

const { createFakeFirestore, FieldValue, FieldPath } = require("./account-deletion-fake-db");
const {
  createAccountDeletionTickHandler,
} = require("../../functions/account-deletion-tick");
const {
  OWNER_DUTY_MANUAL_COPY,
  isOwnerDutyManualNoticeDue,
  buildOwnerDutyManualNotice,
} = require("../../functions/account-deletion-reminders");
const { taipeiDayKey } = require("../../functions/notification-fields");

const UID = "U_TEST_gina001";
const O1 = "U_OWNER_one001";
const O2 = "U_OWNER_two002";
const CASE_ID = "DR-1115-ABCD";
const NOW = 1700000000000;
const DAY_MS = 24 * 60 * 60 * 1000;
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

function makePendingFields(requestedAt, extra = {}) {
  return {
    caseId: CASE_ID,
    ...makeRecord({
      state: "pending_duties",
      requestedAt,
    }),
    ...extra,
  };
}

function makeManualPendingFields(requestedAt, extra = {}) {
  return {
    caseId: CASE_ID,
    ...makeRecord({
      state: "manual_review",
      manualFrom: "pending_duties",
      requestedAt,
    }),
    ...extra,
  };
}

function makeManualExecutingFields(requestedAt) {
  return {
    caseId: CASE_ID,
    ...makeRecord({
      state: "manual_review",
      manualFrom: "executing",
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

function ownerDutyManualPath(ownerUid, caseId = CASE_ID) {
  return `users/${ownerUid}/inbox/acctdel_${caseId}_owner_duty_manual`;
}

function ownerDailyPath(ownerUid, caseId = CASE_ID, key = dayKey) {
  return `users/${ownerUid}/inbox/acctdel_${caseId}_owner_${key}`;
}

function errorLogs(logs, message) {
  return logs.filter(([level, msg]) => level === "error" && msg === message);
}

function expectNoPiiInLogs(logs) {
  const text = JSON.stringify(logs);
  expect(text).not.toContain(UID);
  expect(text).not.toContain(O1);
  expect(text).not.toContain(O2);
}

describe("卡 B：職務逾期轉需人工時寄站長職務逾期信", () => {
  test("案例 1：pending_duties 逾期轉 manual_review 並寄本人信與站長職務逾期信", async () => {
    const h = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: makePendingFields(NOW - 21 * DAY_MS),
      },
    });
    const result = await h.run();
    const dump = h.db.dump();

    const req = dump[`accountDeletionRequests/${UID}`];
    expect(req.state).toBe("manual_review");
    expect(req.manualFrom).toBe("pending_duties");
    expect(dump[`users/${UID}/inbox/acctdel_${CASE_ID}_duty_manual`]).toBeTruthy();

    const p1 = ownerDutyManualPath(O1);
    const p2 = ownerDutyManualPath(O2);
    expect(dump[p1]).toBeTruthy();
    expect(dump[p2]).toBeTruthy();
    expect(dump[p1].title).toBe("刪除帳號申請轉需人工");
    expect(dump[p1].body).toBe(
      "案號 DR-1115-ABCD，狀態：需人工（職務逾期）。請到後台「刪除帳號申請」處理。"
    );
    expect(dump[p2].title).toBe("刪除帳號申請轉需人工");
    expect(dump[p2].body).toBe(dump[p1].body);
    expect(dump[p1].meta).toStrictEqual({ caseId: CASE_ID });
    expect(dump[p1].fromUid).toBe("system");
    expect(JSON.stringify(dump[p1])).not.toContain(UID);
    expect(JSON.stringify(dump[p2])).not.toContain(UID);

    expect(req.ownerDutyManualNoticeCaseId).toBe(CASE_ID);
    expect(req.ownerDutyManualNoticeAt).toBe(NOW);
    expect(result.reminders.owner_duty_manual).toBe(1);
    expect(req.ownerReminderKey).toBeUndefined();
    expectNoPiiInLogs(h.logs);
  });

  test("案例 2：同日重跑、前進 1 天、2 天都不重寄、不讀賽事庫", async () => {
    const h = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: makePendingFields(NOW - 21 * DAY_MS),
      },
    });
    const first = await h.run();
    expect(first.reminders.owner_duty_manual).toBe(1);

    const spy = jest.spyOn(h.cpDb, "collection");
    const r2 = await h.run();
    h.nowRef.value += DAY_MS;
    const r3 = await h.run();
    h.nowRef.value += DAY_MS;
    const r4 = await h.run();

    for (const result of [r2, r3, r4]) {
      expect(result.reminders.owner_duty_manual).toBeUndefined();
    }
    expect(spy).toHaveBeenCalledTimes(0);

    const dump = h.db.dump();
    const ownerInboxes = Object.keys(dump).filter((p) => p.startsWith("users/U_OWNER_"));
    expect(ownerInboxes.length).toBe(2);
    expectNoPiiInLogs(h.logs);
  });

  test("案例 3：白名單不可用先不寄，換正常白名單共用主庫再跑照寄", async () => {
    const h1 = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: makePendingFields(NOW - 21 * DAY_MS),
      },
      cpDb: createFakeFirestore(),
    });
    const r1 = await h1.run();
    const dump1 = h1.db.dump();
    expect(dump1[`accountDeletionRequests/${UID}`].state).toBe("manual_review");
    expect(dump1[`users/${UID}/inbox/acctdel_${CASE_ID}_duty_manual`]).toBeTruthy();
    expect(dump1[ownerDutyManualPath(O1)]).toBeUndefined();
    expect(dump1[ownerDutyManualPath(O2)]).toBeUndefined();
    expect(dump1[`accountDeletionRequests/${UID}`].ownerDutyManualNoticeCaseId).toBeUndefined();
    expect(r1.reminders.owner_skipped).toBe(1);
    const unavailable = errorLogs(h1.logs, "[accountDeletionTick] owner allowlist unavailable");
    expect(unavailable.length).toBe(1);
    expectNoPiiInLogs(h1.logs);

    const h2 = makeHarness({
      db: h1.db,
      cpDb: createFakeFirestore({ "cpOwnerConfig/removal": { uids: [O1, O2] } }),
    });
    const r2 = await h2.run();
    const dump2 = h2.db.dump();
    expect(dump2[ownerDutyManualPath(O1)]).toBeTruthy();
    expect(dump2[ownerDutyManualPath(O2)]).toBeTruthy();
    expect(r2.reminders.owner_duty_manual).toBe(1);
    expect(dump2[`accountDeletionRequests/${UID}`].ownerDutyManualNoticeCaseId).toBe(CASE_ID);
    expectNoPiiInLogs(h2.logs);
  });

  test("案例 4：沒注入 cpDb → 轉 manual_review、本人信有、站長職務逾期信沒有", async () => {
    const h = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: makePendingFields(NOW - 21 * DAY_MS),
      },
      injectCpDb: false,
    });
    const result = await h.run();
    const dump = h.db.dump();
    expect(dump[`accountDeletionRequests/${UID}`].state).toBe("manual_review");
    expect(dump[`users/${UID}/inbox/acctdel_${CASE_ID}_duty_manual`]).toBeTruthy();
    expect(dump[ownerDutyManualPath(O1)]).toBeUndefined();
    expect(dump[ownerDutyManualPath(O2)]).toBeUndefined();
    expect(dump[`accountDeletionRequests/${UID}`].ownerDutyManualNoticeCaseId).toBeUndefined();
    expect(result.reminders.owner_duty_manual).toBeUndefined();
    expectNoPiiInLogs(h.logs);
  });

  test("案例 5：manualFrom executing 不寄站長職務逾期信", async () => {
    const h = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: makeManualExecutingFields(NOW - 10 * DAY_MS),
      },
    });
    const result = await h.run();
    const dump = h.db.dump();
    expect(dump[ownerDutyManualPath(O1)]).toBeUndefined();
    expect(dump[ownerDutyManualPath(O2)]).toBeUndefined();
    expect(dump[`accountDeletionRequests/${UID}`].ownerDutyManualNoticeCaseId).toBeUndefined();
    expect(result.reminders.owner_duty_manual).toBeUndefined();
    expectNoPiiInLogs(h.logs);
  });

  test("案例 6：舊案號不擋新案號；同案號不寄且不讀賽事庫", async () => {
    const hOld = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: makeManualPendingFields(
          NOW - 22 * DAY_MS,
          { ownerDutyManualNoticeCaseId: "DR-1101-WXYZ" }
        ),
      },
    });
    const rOld = await hOld.run();
    const dumpOld = hOld.db.dump();
    expect(dumpOld[ownerDutyManualPath(O1)]).toBeTruthy();
    expect(dumpOld[ownerDutyManualPath(O2)]).toBeTruthy();
    expect(rOld.reminders.owner_duty_manual).toBe(1);
    expect(dumpOld[`accountDeletionRequests/${UID}`].ownerDutyManualNoticeCaseId).toBe(CASE_ID);
    expectNoPiiInLogs(hOld.logs);

    const hSame = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: makeManualPendingFields(
          NOW - 22 * DAY_MS,
          { ownerDutyManualNoticeCaseId: CASE_ID }
        ),
      },
    });
    const spy = jest.spyOn(hSame.cpDb, "collection");
    const rSame = await hSame.run();
    const dumpSame = hSame.db.dump();
    expect(spy).toHaveBeenCalledTimes(0);
    expect(dumpSame[ownerDutyManualPath(O1)]).toBeUndefined();
    expect(dumpSame[ownerDutyManualPath(O2)]).toBeUndefined();
    expect(rSame.reminders.owner_duty_manual).toBeUndefined();
    expect(dumpSame[`accountDeletionRequests/${UID}`].ownerDutyManualNoticeCaseId).toBe(CASE_ID);
    expectNoPiiInLogs(hSame.logs);
  });

  test("案例 7：第 25 天已寄過職務逾期信，仍照寄每日站長提醒", async () => {
    const h = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: makeManualPendingFields(
          NOW - 24 * DAY_MS,
          { ownerDutyManualNoticeCaseId: CASE_ID }
        ),
      },
    });
    const result = await h.run();
    const dump = h.db.dump();
    expect(dump[ownerDutyManualPath(O1)]).toBeUndefined();
    expect(dump[ownerDutyManualPath(O2)]).toBeUndefined();
    expect(dump[ownerDailyPath(O1)]).toBeTruthy();
    expect(result.reminders.owner).toBe(1);
    expect(result.reminders.owner_duty_manual).toBeUndefined();
    expectNoPiiInLogs(h.logs);
  });

  test("案例 8：站長職務逾期信交易失敗計 failed 並記 kind，重跑照寄", async () => {
    const h = makeHarness({
      data: {
        [`accountDeletionRequests/${UID}`]: makeManualPendingFields(NOW - 22 * DAY_MS),
      },
    });
    h.db.failNext("runTransaction");
    const r1 = await h.run();
    expect(r1.reminders.failed).toBe(1);

    const failureLogs = errorLogs(h.logs, "[accountDeletionTick] reminder failed");
    expect(failureLogs.length).toBe(1);
    expect(failureLogs[0][2].kind).toBe("owner_duty_manual");
    expect(failureLogs[0][2].caseId).toBe(CASE_ID);

    const dump1 = h.db.dump();
    expect(dump1[ownerDutyManualPath(O1)]).toBeUndefined();
    expect(dump1[`accountDeletionRequests/${UID}`].ownerDutyManualNoticeCaseId).toBeUndefined();
    expectNoPiiInLogs(h.logs);

    const r2 = await h.run();
    const dump2 = h.db.dump();
    expect(r2.reminders.owner_duty_manual).toBe(1);
    expect(dump2[ownerDutyManualPath(O1)]).toBeTruthy();
    expect(dump2[ownerDutyManualPath(O2)]).toBeTruthy();
    expect(dump2[`accountDeletionRequests/${UID}`].ownerDutyManualNoticeCaseId).toBe(CASE_ID);
    expectNoPiiInLogs(h.logs);
  });

  test("案例 9：純函式邊界、建構驗證與文案凍結", () => {
    const validRecord = { state: "manual_review", manualFrom: "pending_duties" };
    const validData = { caseId: CASE_ID };

    expect(isOwnerDutyManualNoticeDue(validData, validRecord)).toBe(true);
    expect(isOwnerDutyManualNoticeDue(null, validRecord)).toBe(false);
    expect(isOwnerDutyManualNoticeDue(validData, null)).toBe(false);
    expect(isOwnerDutyManualNoticeDue(validData, { state: "pending_duties", manualFrom: null })).toBe(false);
    expect(isOwnerDutyManualNoticeDue(validData, { state: "manual_review", manualFrom: "executing" })).toBe(false);
    expect(isOwnerDutyManualNoticeDue({ caseId: "bad" }, validRecord)).toBe(false);
    expect(isOwnerDutyManualNoticeDue(
      { caseId: CASE_ID, ownerDutyManualNoticeCaseId: CASE_ID },
      validRecord
    )).toBe(false);
    expect(isOwnerDutyManualNoticeDue(
      { caseId: CASE_ID, ownerDutyManualNoticeCaseId: "DR-1101-WXYZ" },
      validRecord
    )).toBe(true);

    expect(() => buildOwnerDutyManualNotice({
      caseId: "bad",
      nowMs: NOW,
      FieldValue,
    })).toThrow(TypeError);
    expect(() => buildOwnerDutyManualNotice({
      caseId: CASE_ID,
      nowMs: -1,
      FieldValue,
    })).toThrow(TypeError);
    expect(() => buildOwnerDutyManualNotice({
      caseId: CASE_ID,
      nowMs: NOW,
      FieldValue: null,
    })).toThrow(TypeError);

    const notice = buildOwnerDutyManualNotice({
      caseId: CASE_ID,
      nowMs: NOW,
      FieldValue,
    });
    expect(notice.inboxId).toBe(`acctdel_${CASE_ID}_owner_duty_manual`);
    expect(notice.doc.title).toBe("刪除帳號申請轉需人工");
    expect(notice.doc.body).toBe(
      "案號 DR-1115-ABCD，狀態：需人工（職務逾期）。請到後台「刪除帳號申請」處理。"
    );

    expect(Object.isFrozen(OWNER_DUTY_MANUAL_COPY)).toBe(true);
    expect(OWNER_DUTY_MANUAL_COPY.title).toBe("刪除帳號申請轉需人工");
    expect(OWNER_DUTY_MANUAL_COPY.body).toBe(
      "案號 {caseId}，狀態：需人工（職務逾期）。請到後台「刪除帳號申請」處理。"
    );
  });
});
