"use strict";

const { createFakeFirestore, FieldValue, FieldPath } = require("./account-deletion-fake-db");
const {
  createAccountDeletionTickHandler,
  TICK_QUERY_STATES,
  TICK_STATES,
} = require("../../functions/account-deletion-tick");
const {
  DUTY_FINAL_NOTICE_LEAD_MS,
  SELF_NOTICES,
} = require("../../functions/account-deletion-reminders");

const UID = "U_TEST_dora001";
const CASE_ID = "DR-1115-ABCD";
const NOW = 1700000000000;
const DAY_MS = 24 * 60 * 60 * 1000;
const PATH = `accountDeletionRequests/${UID}`;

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

function makeHarness({ data = {}, injectFieldValue = true } = {}) {
  const nowRef = { value: NOW };
  const db = createFakeFirestore({
    "accountDeletionConfig/runtime": { enabled: true },
    ...data,
  });
  const logs = [];
  const logger = {
    info: (message, meta) => logs.push(["info", message, meta]),
    warn: (message, meta) => logs.push(["warn", message, meta]),
    error: (message, meta) => logs.push(["error", message, meta]),
  };
  const collectSnapshot = jest.fn(async () => ({ counts: { d1: 1 } }));
  const executeOne = jest.fn(async () => "waiting");
  const deps = {
    db,
    FieldPath,
    logger,
    now: () => nowRef.value,
    loadTable: () => SMALL_TABLE,
    collectSnapshot,
    executeOne,
  };
  if (injectFieldValue) deps.FieldValue = FieldValue;
  const handler = createAccountDeletionTickHandler(deps);
  const run = async () => handler();
  return { db, nowRef, logs, collectSnapshot, executeOne, run };
}

function inboxKeysOf(db) {
  return Object.keys(db.dump()).filter((p) => p.startsWith(`users/${UID}/inbox/`));
}

function expectNoUidInLogs(logs) {
  expect(JSON.stringify(logs)).not.toContain(UID);
}

const inboxManualPath = `users/${UID}/inbox/acctdel_${CASE_ID}_duty_manual`;
const inboxFinalPath = `users/${UID}/inbox/acctdel_${CASE_ID}_duty_final`;

describe("W7-10 duty 提醒：手動與最終通知", () => {
  let h;
  let requestedAt;

  beforeAll(async () => {
    requestedAt = NOW - 21 * DAY_MS;
    h = makeHarness({
      data: {
        [PATH]: {
          ...makeRecord({ state: "pending_duties", requestedAt }),
          caseId: CASE_ID,
        },
      },
    });
    h.firstResult = await h.run();
  });

  test("案例 1：轉 manual_review 並寄 duty_manual", () => {
    expect(h.firstResult.reminders.duty_manual).toBe(1);
    const dumped = h.db.dump();
    expect(dumped[PATH].state).toBe("manual_review");
    expect(dumped[PATH].manualFrom).toBe("pending_duties");
    const inbox = dumped[inboxManualPath];
    expect(inbox).toBeDefined();
    expect(inbox.title).toBe(SELF_NOTICES.duty_manual.title);
    expect(inbox.body).toBe(SELF_NOTICES.duty_manual.body.replace("{caseId}", CASE_ID));
    // 文案逐字釘住（站長預覽併包 w7-10-copy.md）
    expect(inbox.title).toBe("刪除帳號申請改由站方處理");
    expect(inbox.body).toBe("案號 DR-1115-ABCD。職務移交期限已到，你仍有尚未移交的職務（例如俱樂部主席），申請已改由站方人工處理。你可以先把職務移交出去，或在刪除帳號頁撤回申請。");
    expect(JSON.stringify(inbox)).not.toContain(UID);
    expect(inbox.fromUid).toBe("system");
    expect(inbox.type).toBe("system");
    expect(inbox.meta).toEqual({ caseId: CASE_ID });
    expectNoUidInLogs(h.logs);
  });

  test("案例 2：重跑不重複處理、不重複寄", async () => {
    const r2 = await h.run();
    expect(r2.manual).toBe(1);
    expect(r2.reminders).toEqual({});
    expect(h.collectSnapshot).toHaveBeenCalledTimes(1);
    expect(h.executeOne).not.toHaveBeenCalled();
    const dumped = h.db.dump();
    expect(dumped[PATH].state).toBe("manual_review");
    expect(inboxKeysOf(h.db)).toEqual([inboxManualPath]);
    expect(dumped[inboxFinalPath]).toBeUndefined();
    expectNoUidInLogs(h.logs);
  });

  test("案例 3：最終期限前 3 天寄 duty_final，最多兩封", async () => {
    h.nowRef.value = requestedAt + 27 * DAY_MS - 1;
    await h.run();
    expect(h.db.dump()[inboxFinalPath]).toBeUndefined();
    expect(inboxKeysOf(h.db).length).toBe(1);

    h.nowRef.value = requestedAt + 27 * DAY_MS;
    const r3 = await h.run();
    expect(r3.reminders.duty_final).toBe(1);

    const finalDoc = h.db.dump()[inboxFinalPath];
    expect(finalDoc).toBeDefined();
    expect(finalDoc.title).toBe(SELF_NOTICES.duty_final.title);
    expect(finalDoc.body).toBe(SELF_NOTICES.duty_final.body.replace("{caseId}", CASE_ID));
    expect(finalDoc.title).toBe("刪除帳號申請仍在等待職務移交");
    expect(finalDoc.body).toBe("案號 DR-1115-ABCD。申請送出即將滿 30 天，你仍有尚未移交的職務（例如俱樂部主席），申請由站方人工處理中。你可以先把職務移交出去，或在刪除帳號頁撤回申請。");

    const reqDoc = h.db.dump()[PATH];
    expect(reqDoc.dutyFinalNoticeCaseId).toBe(CASE_ID);
    expect(reqDoc.dutyFinalNoticeAt).toBe(requestedAt + 27 * DAY_MS);

    await h.run();
    await h.run();
    expect(inboxKeysOf(h.db).length).toBe(2);
    expectNoUidInLogs(h.logs);
  });
});

test("案例 4：manualFrom executing 不寄任何站內信", async () => {
  const h = makeHarness({
    data: {
      [PATH]: {
        ...makeRecord({
          state: "manual_review",
          manualFrom: "executing",
          requestedAt: NOW - 28 * DAY_MS,
          summaryHash: "a".repeat(64),
          summaryIssuedAt: NOW - 20 * DAY_MS,
          executionStartedAt: NOW - 19 * DAY_MS,
        }),
        caseId: CASE_ID,
      },
    },
  });
  const r = await h.run();
  expect(inboxKeysOf(h.db).length).toBe(0);
  const dumped = h.db.dump();
  expect(Object.keys(dumped).length).toBe(2);
  expect(dumped[PATH].dutyFinalNoticeCaseId).toBeUndefined();
  expect(r.reminders).toEqual({});
  expectNoUidInLogs(h.logs);
});

test("案例 5：舊案標記不阻擋寄送，寄出後改新案號", async () => {
  const h = makeHarness({
    data: {
      [PATH]: {
        ...makeRecord({
          state: "manual_review",
          manualFrom: "pending_duties",
          requestedAt: NOW - 28 * DAY_MS,
        }),
        caseId: CASE_ID,
        dutyFinalNoticeCaseId: "DR-1101-WXYZ",
      },
    },
  });
  const r = await h.run();
  expect(r.reminders.duty_final).toBe(1);
  expect(h.db.dump()[inboxFinalPath]).toBeDefined();
  expect(h.db.dump()[PATH].dutyFinalNoticeCaseId).toBe(CASE_ID);
  expectNoUidInLogs(h.logs);
});

test("案例 6：caseId 不合法時不寫站內信", async () => {
  const h1 = makeHarness({
    data: {
      [PATH]: {
        ...makeRecord({ state: "pending_duties", requestedAt: NOW - 21 * DAY_MS }),
        caseId: "bad",
      },
    },
  });
  const r1 = await h1.run();
  expect(h1.db.dump()[PATH].state).toBe("manual_review");
  expect(h1.db.dump()[PATH].manualFrom).toBe("pending_duties");
  expect(inboxKeysOf(h1.db).length).toBe(0);
  expect(r1.reminders).toEqual({});
  expectNoUidInLogs(h1.logs);

  const h2 = makeHarness({
    data: {
      [PATH]: {
        ...makeRecord({
          state: "manual_review",
          manualFrom: "pending_duties",
          requestedAt: NOW - 28 * DAY_MS,
        }),
        caseId: "bad",
      },
    },
  });
  const r2 = await h2.run();
  expect(inboxKeysOf(h2.db).length).toBe(0);
  expect(r2.reminders).toEqual({});
  expectNoUidInLogs(h2.logs);
});

test("案例 7：未注入 FieldValue 時仍轉 manual_review，不寫站內信", async () => {
  const h = makeHarness({
    injectFieldValue: false,
    data: {
      [PATH]: {
        ...makeRecord({ state: "pending_duties", requestedAt: NOW - 21 * DAY_MS }),
        caseId: CASE_ID,
      },
    },
  });
  const r = await h.run();
  expect(h.db.dump()[PATH].state).toBe("manual_review");
  expect(h.db.dump()[PATH].manualFrom).toBe("pending_duties");
  expect(inboxKeysOf(h.db).length).toBe(0);
  expect(r.reminders).toEqual({});
  expectNoUidInLogs(h.logs);
});

test("案例 8：duty_final 交易失敗計數並於下次補寄", async () => {
  const h = makeHarness({
    data: {
      [PATH]: {
        ...makeRecord({
          state: "manual_review",
          manualFrom: "pending_duties",
          requestedAt: NOW - 28 * DAY_MS,
        }),
        caseId: CASE_ID,
      },
    },
  });
  h.db.failNext("runTransaction");
  const r1 = await h.run();
  expect(r1.reminders.failed).toBe(1);
  expect(h.db.dump()[inboxFinalPath]).toBeUndefined();
  const failedLogs = h.logs.filter(
    (entry) => entry[0] === "error" && entry[1] === "[accountDeletionTick] reminder failed"
  );
  expect(failedLogs.length).toBe(1);
  expect(failedLogs[0][2].caseId).toBe(CASE_ID);
  expect(failedLogs[0][2].kind).toBe("duty_final");
  expectNoUidInLogs(h.logs);

  const r2 = await h.run();
  expect(r2.reminders.duty_final).toBe(1);
  expect(h.db.dump()[inboxFinalPath]).toBeDefined();
  expect(h.db.dump()[PATH].dutyFinalNoticeCaseId).toBe(CASE_ID);
  expectNoUidInLogs(h.logs);
});

test("案例 10：查詢狀態常數", () => {
  expect(TICK_QUERY_STATES).toEqual([
    "cooling_off",
    "pending_duties",
    "awaiting_confirmation",
    "executing",
    "manual_review",
  ]);
  expect(Object.isFrozen(TICK_QUERY_STATES)).toBe(true);
  expect(TICK_STATES).toEqual([
    "cooling_off",
    "pending_duties",
    "awaiting_confirmation",
    "executing",
  ]);
  expect(DUTY_FINAL_NOTICE_LEAD_MS).toBe(3 * DAY_MS);
});
