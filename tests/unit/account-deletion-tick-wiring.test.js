"use strict";

const fs = require("fs");
const path = require("path");
const { createFakeFirestore, FieldValue, FieldPath } = require("./account-deletion-fake-db");
const {
  createAccountDeletionTickHandler,
} = require("../../functions/account-deletion-tick");
const { EXEC_OUTCOMES } = require("../../functions/account-deletion-execute");
const { taipeiDayKey } = require("../../functions/notification-fields");
const { ACCOUNT_DELETION_REQUESTS } = require("../../functions/account-deletion-config");

const UID = "U_TEST_hana001";
const O1 = "U_OWNER_one001";
const O2 = "U_OWNER_two002";
const CASE_ID = "DR-1115-ABCD";
const NOW = 1700000000000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const SMALL_TABLE = { version: "t", entries: [] };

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

function makeExecutingFields(requestedAt, extra) {
  return {
    caseId: CASE_ID,
    ...makeRecord({
      state: "executing",
      requestedAt,
      executionStartedAt: NOW - 1000,
      summaryHash: "a".repeat(64),
      summaryIssuedAt: NOW - 2000,
    }),
    ...extra,
  };
}

function makeLogger() {
  const logs = [];
  return {
    logs,
    logger: {
      info: (message, meta) => logs.push(["info", message, meta]),
      warn: (message, meta) => logs.push(["warn", message, meta]),
      error: (message, meta) => logs.push(["error", message, meta]),
    },
  };
}

function makeDb(fields) {
  return createFakeFirestore({
    "accountDeletionConfig/runtime": { enabled: true },
    [`${ACCOUNT_DELETION_REQUESTS}/${UID}`]: fields,
  });
}

function requestPath() {
  return `${ACCOUNT_DELETION_REQUESTS}/${UID}`;
}

function ownerInboxPath(ownerUid, key) {
  return `users/${ownerUid}/inbox/acctdel_${CASE_ID}_owner_${key}`;
}

function baseDeps(db, logger, overrides = {}) {
  return {
    db,
    FieldPath,
    FieldValue,
    logger,
    now: () => NOW,
    loadTable: () => SMALL_TABLE,
    collectSnapshot: jest.fn(async () => ({ counts: {} })),
    ...overrides,
  };
}

function expectNoPiiInLogs(logs) {
  const text = JSON.stringify(logs);
  expect(text).not.toContain(UID);
  expect(text).not.toContain(O1);
  expect(text).not.toContain(O2);
}

test("接線第 ① 批：getFirestore 延遲呼叫、只建一次連線並快取", async () => {
  const cp = createFakeFirestore({ "cpOwnerConfig/removal": { uids: [O1, O2] } });
  const db = makeDb(makeExecutingFields(NOW - 24 * DAY_MS));
  const { logs, logger } = makeLogger();
  const nowRef = { value: NOW };
  const getFirestore = jest.fn(() => cp);

  const handler = createAccountDeletionTickHandler(baseDeps(db, logger, {
    now: () => nowRef.value,
    executeOne: jest.fn(async () => "waiting"),
    getFirestore,
  }));

  const summary = await handler();
  expect(getFirestore).toHaveBeenCalledTimes(1);
  expect(getFirestore).toHaveBeenCalledWith("asia-main");
  const dayKey = taipeiDayKey(NOW);
  expect(db.dump()[ownerInboxPath(O1, dayKey)]).toBeDefined();
  expect(summary.reminders.owner).toBe(1);

  nowRef.value = NOW + DAY_MS;
  const nextDayKey = taipeiDayKey(NOW + DAY_MS);
  expect(nextDayKey).not.toBe(dayKey);
  const summary2 = await handler();
  expect(db.dump()[ownerInboxPath(O1, nextDayKey)]).toBeDefined();
  expect(getFirestore).toHaveBeenCalledTimes(1);
  expect(summary2.reminders.owner).toBe(1);

  expectNoPiiInLogs(logs);
});

test("接線第 ① 批：閒置輪不建立 asia-main 連線、不讀白名單", async () => {
  const db = makeDb(makeExecutingFields(NOW - 5 * DAY_MS));
  const { logs, logger } = makeLogger();
  const getFirestore = jest.fn();

  const handler = createAccountDeletionTickHandler(baseDeps(db, logger, {
    executeOne: jest.fn(async () => "waiting"),
    getFirestore,
  }));

  const summary = await handler();
  expect(getFirestore).not.toHaveBeenCalled();
  expect(summary.reminders).toEqual({});

  expectNoPiiInLogs(logs);
});

test("接線第 ① 批：getFirestore 丟錯時當白名單不可用且不中斷", async () => {
  const db = makeDb(makeExecutingFields(NOW - 24 * DAY_MS));
  const { logs, logger } = makeLogger();
  const getFirestore = jest.fn(() => {
    throw new Error("boom");
  });

  const handler = createAccountDeletionTickHandler(baseDeps(db, logger, {
    executeOne: jest.fn(async () => "waiting"),
    getFirestore,
  }));

  const summary = await handler();
  expect(summary.reminders.owner_skipped).toBe(1);

  const errorLogs = logs.filter(
    ([level, message]) => level === "error"
      && message === "[accountDeletionTick] owner allowlist unavailable"
  );
  expect(errorLogs).toHaveLength(1);

  const dump = db.dump();
  const ownerPaths = Object.keys(dump).filter((p) => p.startsWith("users/U_OWNER_"));
  expect(ownerPaths).toEqual([]);
  expect(dump[requestPath()].ownerReminderKey).toBeUndefined();

  expectNoPiiInLogs(logs);
});

test("§3.1805：getFirestore 丟錯時記一筆 cp db unavailable，只帶錯誤碼", async () => {
  const db = makeDb(makeExecutingFields(NOW - 24 * DAY_MS));
  const { logs, logger } = makeLogger();
  const getFirestore = jest.fn(() => {
    const error = new Error(`connect failed for ${UID}`);
    error.code = "unavailable";
    throw error;
  });

  const handler = createAccountDeletionTickHandler(baseDeps(db, logger, {
    executeOne: jest.fn(async () => "waiting"),
    getFirestore,
  }));

  await handler();
  const cpLogs = logs.filter(([, message]) => message === "[accountDeletionTick] cp db unavailable");
  expect(cpLogs).toEqual([["warn", "[accountDeletionTick] cp db unavailable", { code: "unavailable" }]]);

  getFirestore.mockImplementation(() => {
    throw new Error("no code");
  });
  const handler2 = createAccountDeletionTickHandler(baseDeps(db, logger, {
    now: () => NOW + DAY_MS,
    executeOne: jest.fn(async () => "waiting"),
    getFirestore,
  }));
  await handler2();
  const cpLogs2 = logs.filter(([, message]) => message === "[accountDeletionTick] cp db unavailable");
  expect(cpLogs2[1]).toEqual(["warn", "[accountDeletionTick] cp db unavailable", { code: null }]);

  expectNoPiiInLogs(logs);
});

test("接線第 ① 批：同時給 cpDb 與 getFirestore 時以 cpDb 為準", async () => {
  const cpDb = createFakeFirestore({ "cpOwnerConfig/removal": { uids: [O1, O2] } });
  const db = makeDb(makeExecutingFields(NOW - 24 * DAY_MS));
  const { logs, logger } = makeLogger();
  const getFirestore = jest.fn();

  const handler = createAccountDeletionTickHandler(baseDeps(db, logger, {
    executeOne: jest.fn(async () => "waiting"),
    cpDb,
    getFirestore,
  }));

  const summary = await handler();
  expect(getFirestore).not.toHaveBeenCalled();
  expect(summary.reminders.owner).toBe(1);
  expect(db.dump()[ownerInboxPath(O1, taipeiDayKey(NOW))]).toBeDefined();

  expectNoPiiInLogs(logs);
});

test("接線第 ① 批：自行建立執行器時轉交 phaseHandlers", async () => {
  const db = makeDb(makeExecutingFields(NOW - 10 * DAY_MS, {
    execCursor: "step3_ready",
    lockoutDoneAt: NOW - 3 * 60 * MINUTE_MS,
    drainedAt: NOW - 60 * MINUTE_MS,
  }));
  const { logs, logger } = makeLogger();
  const residualScan = jest.fn(async () => ({ done: true, reads: 0, writes: 0 }));
  const auth = jest.fn(async () => ({ done: false, reads: 1, writes: 0, scanCursor: "c1" }));

  const handler = createAccountDeletionTickHandler(baseDeps(db, logger, {
    authAdmin: { getUser: async () => ({ disabled: true }) },
    phaseHandlers: { residual_scan: residualScan, auth },
  }));

  const summary = await handler();
  expect(summary.execution).toEqual({ [EXEC_OUTCOMES.PHASE_PROGRESS]: 1 });
  expect(residualScan).toHaveBeenCalledTimes(1);
  expect(residualScan.mock.calls[0][0]).toEqual(
    expect.objectContaining({ locationId: "_residual_scan" })
  );
  expect(auth).toHaveBeenCalledTimes(1);
  expect(auth.mock.calls[0][0]).toEqual(
    expect.objectContaining({ locationId: "_auth" })
  );

  const doc = db.dump()[requestPath()];
  expect(doc.execDone).toEqual(["_residual_scan"]);
  expect(doc.execScanCursor).toBe("c1");
  expect(doc.leaseUntil).toBeUndefined();

  expectNoPiiInLogs(logs);
});

test("接線第 ① 批：自行建立執行器時轉交 completionFinalizer", async () => {
  const db = makeDb(makeExecutingFields(NOW - 10 * DAY_MS, {
    execCursor: "step3_ready",
    lockoutDoneAt: NOW - 3 * 60 * MINUTE_MS,
    drainedAt: NOW - 60 * MINUTE_MS,
  }));
  const { logs, logger } = makeLogger();
  const residualScan = jest.fn(async () => ({ done: true, reads: 0, writes: 0 }));
  const auth = jest.fn(async () => ({ done: true, reads: 0, writes: 2 }));
  const completionFinalizer = jest.fn(async () => ({ outcome: "completed" }));

  const handler = createAccountDeletionTickHandler(baseDeps(db, logger, {
    authAdmin: { getUser: async () => ({ disabled: true }) },
    phaseHandlers: { residual_scan: residualScan, auth },
    completionFinalizer,
  }));

  const summary = await handler();
  expect(summary.execution).toEqual({ [EXEC_OUTCOMES.COMPLETED]: 1 });
  expect(completionFinalizer).toHaveBeenCalledTimes(1);
  expect(completionFinalizer.mock.calls[0][0]).toEqual(
    expect.objectContaining({
      uid: UID,
      caseId: CASE_ID,
      myLease: expect.any(Number),
    })
  );

  expectNoPiiInLogs(logs);
});

test("接線第 ① 批：沒給 phaseHandlers 時執行器停在 step3_ready", async () => {
  const db = makeDb(makeExecutingFields(NOW - 10 * DAY_MS, {
    execCursor: "step3_ready",
    lockoutDoneAt: NOW - 3 * 60 * MINUTE_MS,
    drainedAt: NOW - 60 * MINUTE_MS,
  }));
  const { logs, logger } = makeLogger();

  const handler = createAccountDeletionTickHandler(baseDeps(db, logger, {
    authAdmin: { getUser: async () => ({ disabled: true }) },
  }));

  const summary = await handler();
  expect(summary.execution).toEqual({ [EXEC_OUTCOMES.ALREADY_READY]: 1 });

  const doc = db.dump()[requestPath()];
  expect(doc.state).toBe("executing");
  expect(doc.execCursor).toBe("step3_ready");
  expect(doc.execDone).toBeUndefined();

  expectNoPiiInLogs(logs);
});

test("組裝批（§3.1805、§3.1822）：index.js tick 注入 getFirestore、phaseHandlers、completionFinalizer，並帶 LINE secret", () => {
  const src = fs.readFileSync(path.join(__dirname, "../../functions/index.js"), "utf8");
  const lines = src.split(/\r?\n/);
  const tickLine = lines.find((line) => line.includes("exports.accountDeletionTick = "));
  expect(tickLine).toBeDefined();
  expect(tickLine).toContain("getFirestore");
  expect(tickLine).toContain("{ ...ACCOUNT_DELETION_TICK_OPTIONS, secrets: [LINE_CHANNEL_ACCESS_TOKEN] }");
  expect(tickLine).toContain("phaseHandlers: accountDeletionPhaseHandlers");
  expect(tickLine).toContain("completionFinalizer: accountDeletionCompletionFinalizer");
  const phaseLine = lines.find((line) => line.startsWith("const accountDeletionPhaseHandlers = createAccountDeletionPhaseHandlers("));
  expect(phaseLine).toBeDefined();
  expect(phaseLine).toContain("cancelRegistrationsForEvent: cancelEventRegistrationsForAccountDeletion");
  expect(phaseLine).toContain("getStorage: getStorageAdmin");
  expect(phaseLine).toContain("writeAudit: writeAuditEntryInternal");
  const finalizerLine = lines.find((line) => line.startsWith("const accountDeletionCompletionFinalizer = createAccountDeletionCompletionFinalizer("));
  expect(finalizerLine).toBeDefined();
  expect(finalizerLine).toContain("getMessagingApi");
  expect(finalizerLine).toContain("getChannelAccessToken: () => LINE_CHANNEL_ACCESS_TOKEN.value()");
  // 組裝只發生一次，admin 不接執行器步驟 ③ 以後
  expect(src.split("createAccountDeletionPhaseHandlers(").length - 1).toBe(1);
  expect(src.split("createAccountDeletionCompletionFinalizer(").length - 1).toBe(1);
  const adminLine = lines.find((line) => line.includes("exports.accountDeletionAdmin = "));
  expect(adminLine).not.toContain("phaseHandlers");

  const names = new Set();
  const re = /exports\.(accountDeletion[A-Za-z0-9_]*)\s*=/g;
  let match;
  while ((match = re.exec(src)) !== null) {
    names.add(match[1]);
  }
  expect(Array.from(names).sort()).toEqual([
    "accountDeletionAdmin",
    "accountDeletionSelf",
    "accountDeletionTick",
  ]);
});

function makeManyRequestsDb(otherCount, executingCount) {
  const initial = { "accountDeletionConfig/runtime": { enabled: true } };
  for (let i = 0; i < otherCount; i += 1) {
    const key = String(i).padStart(4, "0");
    initial[`${ACCOUNT_DELETION_REQUESTS}/A_cool_${key}`] = {
      caseId: `DR-1115-C${key}`,
      ...makeRecord({ state: "cooling_off", requestedAt: NOW }),
    };
  }
  for (let i = 0; i < executingCount; i += 1) {
    const key = String(i).padStart(4, "0");
    initial[`${ACCOUNT_DELETION_REQUESTS}/Z_exec_${key}`] = makeExecutingFields(NOW - 10 * DAY_MS, {
      caseId: `DR-1115-E${key}`,
    });
  }
  return createFakeFirestore(initial);
}

test("§3.1805：open 狀態超過 200 筆時 executing 仍撿得到，並記上限 WARNING（只有計數）", async () => {
  const db = makeManyRequestsDb(205, 1);
  const { logs, logger } = makeLogger();
  const executeOne = jest.fn(async () => "waiting");

  const handler = createAccountDeletionTickHandler(baseDeps(db, logger, { executeOne }));
  const summary = await handler();

  expect(executeOne).toHaveBeenCalledTimes(1);
  expect(summary.scanned).toBe(201);
  const limitLogs = logs.filter(([, message]) => message === "[accountDeletionTick] query limit reached");
  expect(limitLogs).toEqual([["warn", "[accountDeletionTick] query limit reached", { executing: 1, others: 200 }]]);
  expect(JSON.stringify(logs)).not.toContain("A_cool_");
  expect(JSON.stringify(logs)).not.toContain("Z_exec_");
});

test("§3.1805：executing 打滿 200 上限時記 WARNING；都未打滿時不記", async () => {
  const db = makeManyRequestsDb(3, 200);
  const { logs, logger } = makeLogger();
  const executeOne = jest.fn(async () => "waiting");

  const handler = createAccountDeletionTickHandler(baseDeps(db, logger, { executeOne }));
  await handler();
  expect(executeOne).toHaveBeenCalledTimes(200);
  const limitLogs = logs.filter(([, message]) => message === "[accountDeletionTick] query limit reached");
  expect(limitLogs).toEqual([["warn", "[accountDeletionTick] query limit reached", { executing: 200, others: 3 }]]);

  const db2 = makeManyRequestsDb(3, 2);
  const { logs: logs2, logger: logger2 } = makeLogger();
  const handler2 = createAccountDeletionTickHandler(baseDeps(db2, logger2, { executeOne: jest.fn(async () => "waiting") }));
  await handler2();
  expect(logs2.filter(([, message]) => message === "[accountDeletionTick] query limit reached")).toEqual([]);
});