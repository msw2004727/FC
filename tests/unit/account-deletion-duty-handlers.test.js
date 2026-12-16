"use strict";

const { createFakeFirestore, FieldValue, FieldPath } = require("./account-deletion-fake-db");
const { loadFunctionsIndex } = require("./registration-callable-harness");
const locationTable = require("../../functions/account-deletion-locations.json");
const { ACTION_PHASE } = require("../../functions/account-deletion-plan");

const {
  DUTY_LOCATIONS,
  ACTIVE_EVENT_STATUSES,
  DUTY_PAGE_SIZE,
  DUTY_PAGE_RESERVE_MS,
  MAX_CANCEL_EVENTS_PER_ROUND,
  MAX_DELEGATE_CANDIDATES,
  MAX_CANCEL_NOTICE_RECIPIENTS,
  CP_REMOVAL_WAIT_LIMIT_MS,
  ACCOUNT_DELETION_ACTOR,
  EVENT_CANCELLED_TEMPLATE,
  canHandleDuty,
  pickFirstValidDelegate,
  buildHostTransferPatch,
  createDutyHandler,
  isCourseLinkedEventForCancel,
} = require("../../functions/account-deletion-duty-handlers");

const { exports: fnExports } = loadFunctionsIndex({
  exposeInternals: [
    "isEventOwnerForUid",
    "isEventDelegateForUid",
    "canManageScopedEventForAccess",
  ],
});
const {
  isEventOwnerForUid,
  isEventDelegateForUid,
  canManageScopedEventForAccess,
} = fnExports.__internals;

const UID = "U_TEST_alice001";
const D1 = "U_TEST_dele0001";
const D2 = "U_TEST_dele0002";
const D3 = "U_TEST_dele0003";
const CASE_ID = "case_0001";
const NOW = Date.UTC(2026, 11, 15);

function makeDeps(db, overrides = {}) {
  const cancelRegistrationsForEvent = jest.fn().mockResolvedValue({
    cancelledCount: 1,
    alreadyCancelledCount: 0,
    promotedCount: 1,
    noRegistration: false,
  });
  const writeAudit = jest.fn().mockResolvedValue(undefined);
  const deps = {
    db,
    FieldPath,
    FieldValue,
    now: () => NOW,
    cpDb: {},
    cancelRegistrationsForEvent,
    writeAudit,
    formatTime: (ms) => `T:${ms}`,
    ...overrides,
  };
  return { deps, cancelRegistrationsForEvent, writeAudit };
}

function makeCtx(overrides = {}) {
  return {
    uid: UID,
    caseId: CASE_ID,
    seed: "seed_0001",
    step: "cancel_future",
    locationId: "main.events.host-active",
    entry: { id: "main.events.host-active", db: "main" },
    scanCursor: null,
    limits: { maxReads: 300, maxWrites: 400 },
    deadlineMs: NOW + 120 * 1000,
    ...overrides,
  };
}

function makeCpDb({ exists, data }) {
  return {
    collection() {
      return {
        doc() {
          return {
            async get() {
              return {
                exists,
                data: () => data,
              };
            },
          };
        },
      };
    },
  };
}

function getEntries(table) {
  if (table && Array.isArray(table.entries)) return table.entries;
  if (Array.isArray(table)) return table;
  return [];
}

describe("account-deletion-duty-handlers", () => {
  test("常數凍結、canHandleDuty 位置表與 db 前綴", () => {
    expect(Object.isFrozen(DUTY_LOCATIONS)).toBe(true);
    expect(Object.isFrozen(ACTIVE_EVENT_STATUSES)).toBe(true);
    expect(DUTY_PAGE_SIZE).toBe(100);
    expect(DUTY_PAGE_RESERVE_MS).toBe(15000);
    expect(Number.isInteger(MAX_CANCEL_EVENTS_PER_ROUND)).toBe(true);
    expect(MAX_DELEGATE_CANDIDATES).toBe(30);
    expect(MAX_CANCEL_NOTICE_RECIPIENTS).toBe(200);
    expect(CP_REMOVAL_WAIT_LIMIT_MS).toBe(24 * 60 * 60 * 1000);
    expect(ACCOUNT_DELETION_ACTOR).toBe("system_account_deletion");

    const entries = getEntries(locationTable);
    const targetIds = [
      "main.registrations.active",
      "main.events.host-active",
      "cp.removal-job",
    ];
    for (const id of targetIds) {
      const entry = entries.find((item) => item && item.id === id);
      expect(entry).toBeTruthy();
      expect(canHandleDuty(entry)).toBe(true);
    }

    expect(
      canHandleDuty({ id: "main.registrations.active", db: "cp" })
    ).toBe(false);
    expect(canHandleDuty({ id: "main.events.host-active", db: "cp" })).toBe(false);
    expect(canHandleDuty({ id: "cp.removal-job", db: "main" })).toBe(false);
    expect(canHandleDuty({ id: "main.likes", db: "main" })).toBe(false);
    expect(canHandleDuty(null)).toBe(false);

    // 只看實際進執行清單的位置（賽事庫委派 cp_delegated 由賽事庫移除工作涵蓋，不進執行清單）
    const { buildExecutionLocations } = require("../../functions/account-deletion-phases");
    const byStep = buildExecutionLocations({ entries });
    // 接線預備：cancel_future、transfer_ownership、cp_removal 三步的位置全部由本檔認領（組裝批直接掛 createDutyHandler）
    const executed = [...byStep.cancel_future, ...byStep.transfer_ownership, ...byStep.cp_removal];
    expect(executed.sort()).toEqual([
      "cp.removal-job",
      "main.events.host-active",
      "main.pm-groups.owner",
      "main.registrations.active",
    ]);
    for (const id of executed) {
      const entry = entries.find((e) => e.id === id);
      expect(ACTION_PHASE[entry.action]).toBeTruthy();
      expect(canHandleDuty(entry)).toBe(true);
    }
  });

  test("pickFirstValidDelegate 依序跳過本人、不存在、停權、刪除流程中", () => {
    const usersByUid = {
      [D2]: { isRestricted: true },
      [D3]: { displayName: "  Dee  " },
    };
    const result = pickFirstValidDelegate({
      uid: UID,
      delegateUids: [UID, D1, D2, D3, ` ${D3} `],
      usersByUid,
    });
    expect(result.picked).toEqual({ uid: D3, name: "Dee" });
    expect(result.candidateCount).toBe(3);

    const restricted = pickFirstValidDelegate({
      uid: UID,
      delegateUids: [D1],
      usersByUid: { [D1]: { restricted: true } },
    });
    expect(restricted.picked).toBeNull();

    const pending = pickFirstValidDelegate({
      uid: UID,
      delegateUids: [D1],
      usersByUid: { [D1]: { accountDeletionPending: true } },
    });
    expect(pending.picked).toBeNull();

    const executing = pickFirstValidDelegate({
      uid: UID,
      delegateUids: [D1],
      usersByUid: { [D1]: { accountDeletionExecuting: true } },
    });
    expect(executing.picked).toBeNull();

    const allInvalid = pickFirstValidDelegate({
      uid: UID,
      delegateUids: [D1, D2, D3, D2, "   "],
      usersByUid: {
        [D2]: { isRestricted: true },
        [D3]: { accountDeletionPending: true },
      },
    });
    expect(allInvalid.picked).toBeNull();
    expect(allInvalid.candidateCount).toBe(3);

    const empty = pickFirstValidDelegate({
      uid: UID,
      delegateUids: [],
      usersByUid: {},
    });
    expect(empty.picked).toBeNull();
    expect(empty.candidateCount).toBe(0);
  });

  test("buildHostTransferPatch 欄位與委託人名單同一筆移除新主辦", () => {
    const eventData = {
      creatorUid: UID,
      ownerUid: UID,
      captainUid: "OTHER",
      creatorName: "Old",
      contact: "0900",
      delegateUids: [D1, D3, D2],
      delegates: [
        { uid: D1, name: "a" },
        { uid: D3, name: "c" },
        { uid: D2, name: "b" },
      ],
    };
    const patch = buildHostTransferPatch(eventData, UID, {
      uid: D3,
      name: "NewHost",
    });

    expect(patch.creatorUid).toBe(D3);
    expect(patch.ownerUid).toBe(D3);
    expect(Object.prototype.hasOwnProperty.call(patch, "captainUid")).toBe(false);
    expect(patch.creator).toBe("NewHost");
    expect(patch.creatorName).toBe("NewHost");
    expect(patch.contact).toBe("");
    expect(patch.delegateUids).toEqual([D1, D2]);
    expect(patch.delegates).toEqual([
      { uid: D1, name: "a" },
      { uid: D2, name: "b" },
    ]);

    const noDelegatesKey = buildHostTransferPatch(
      {
        creatorUid: UID,
        ownerUid: "OTHER",
        captainUid: UID,
        contact: "",
        delegateUids: [UID, D1],
      },
      UID,
      { uid: D3, name: "N" }
    );
    expect(noDelegatesKey.captainUid).toBe(D3);
    expect(Object.prototype.hasOwnProperty.call(noDelegatesKey, "ownerUid")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(noDelegatesKey, "creatorName")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(noDelegatesKey, "contact")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(noDelegatesKey, "delegates")).toBe(false);
    expect(noDelegatesKey.delegateUids).toEqual([D1]);
  });

  test("主辦移交：更新活動、通知新主辦、權限生效且重跑冪等", async () => {
    const db = createFakeFirestore({
      "events/e1": {
        creatorUid: UID,
        ownerUid: UID,
        status: "open",
        title: "活動一",
        date: "2026/12/20",
        delegateUids: [D1, D2],
        delegates: [
          { uid: D1, name: "a" },
          { uid: D2, name: "b" },
        ],
      },
      [`users/${D1}`]: { isRestricted: true },
      [`users/${D2}`]: { displayName: "Bob" },
    });
    const { deps, writeAudit } = makeDeps(db);
    const handler = createDutyHandler(deps);
    const ctx = makeCtx();

    const result = await handler(ctx);
    expect(result.done).toBe(true);
    expect(result.writes).toBe(2);
    expect(result.reads).toBeLessThanOrEqual(ctx.limits.maxReads);

    const dump = db.dump();
    const updated = dump["events/e1"];
    expect(updated.creatorUid).toBe(D2);
    expect(updated.ownerUid).toBe(D2);
    expect(updated.creator).toBe("Bob");
    expect(updated.delegateUids).toEqual([D1]);
    expect(updated.delegates).toEqual([{ uid: D1, name: "a" }]);

    const inboxKey = `users/${D2}/inbox/acctdel_${CASE_ID}_host_e1`;
    expect(dump[inboxKey]).toBeTruthy();
    expect(dump[inboxKey].body).toContain("活動一");
    expect(dump[inboxKey].body).not.toContain(UID);

    expect(writeAudit).toHaveBeenCalledTimes(1);
    const auditArg = writeAudit.mock.calls[0][0];
    expect(auditArg.action).toBe("event_host_transfer");
    expect(JSON.stringify(auditArg)).not.toContain(UID);
    expect(JSON.stringify(auditArg)).not.toContain(D2);

    expect(isEventOwnerForUid(updated, D2)).toBe(true);
    expect(isEventOwnerForUid(updated, UID)).toBe(false);
    expect(isEventDelegateForUid(updated, D2)).toBe(false);
    expect(canManageScopedEventForAccess(updated, UID)).toBe(false);
    expect(isEventDelegateForUid(updated, D1)).toBe(true);

    const inboxCountBefore = Object.keys(dump).filter((key) =>
      key.includes("/inbox/")
    ).length;
    const rerun = await handler(makeCtx({ scanCursor: null }));
    expect(rerun.done).toBe(true);
    expect(rerun.writes).toBe(0);
    expect(writeAudit).toHaveBeenCalledTimes(1);
    const inboxCountAfter = Object.keys(db.dump()).filter((key) =>
      key.includes("/inbox/")
    ).length;
    expect(inboxCountAfter).toBe(inboxCountBefore);
  });

  test("舊活動（_docId 與 data.id 不同）：資料欄位寫 public eventId，文件 id 用 _docId", async () => {
    const db = createFakeFirestore({
      "events/rnd_host": {
        id: "pub_host",
        creatorUid: UID,
        status: "open",
        title: "移交",
        date: "2026/12/20",
        delegateUids: [D2],
      },
      [`users/${D2}`]: { displayName: "Bob" },
      "events/rnd_cancel": {
        id: "pub_cancel",
        creatorUid: UID,
        status: "open",
        title: "取消",
        date: "2026/12/21",
        location: "L",
      },
      "events/rnd_cancel/registrations/r1": { userId: "BOB", status: "confirmed" },
      "events/rnd_cancel/activityRecords/a1": { uid: "CAROL", status: "cancelled" },
    });
    const { deps, writeAudit } = makeDeps(db);
    const result = await createDutyHandler(deps)(makeCtx());
    expect(result.done).toBe(true);

    const dump = db.dump();
    const hostInbox = dump[`users/${D2}/inbox/acctdel_${CASE_ID}_host_rnd_host`];
    expect(hostInbox.meta).toEqual({ eventId: "pub_host" });
    const cancelInbox = dump[`users/BOB/inbox/acctdel_${CASE_ID}_evc_rnd_cancel`];
    expect(cancelInbox.meta).toEqual({ eventId: "pub_cancel" });
    expect(dump[`operationLogs/acctdel_${CASE_ID}_evc_rnd_cancel`].eventId).toBe("pub_cancel");
    expect(dump["events/rnd_cancel/activityRecords/a1"]).toEqual({ uid: "CAROL", status: "cancelled" });
    const audits = writeAudit.mock.calls.map((call) => [call[0].action, call[0].targetId, call[0].meta.eventId]);
    expect(audits).toEqual([
      ["event_cancel", "pub_cancel", "pub_cancel"],
      ["event_host_transfer", "pub_host", "pub_host"],
    ]);
  });

  test("委託人全無效：轉需人工且不寫任何東西", async () => {
    const db = createFakeFirestore({
      "events/e1": {
        creatorUid: UID,
        status: "open",
        title: "活動一",
        delegateUids: [D1, D2],
      },
      [`users/${D2}`]: { accountDeletionPending: true },
    });
    const { deps, writeAudit } = makeDeps(db);
    const handler = createDutyHandler(deps);

    let error;
    try {
      await handler(makeCtx());
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeTruthy();
    expect(error.code).toBe("host_transfer_no_valid_delegate");
    const serialized = JSON.stringify(error);
    expect(serialized).not.toContain(UID);
    expect(serialized).not.toContain("e1");
    expect(error.message).not.toContain(UID);
    expect(error.message).not.toContain("e1");

    const dump = db.dump();
    expect(dump["events/e1"].creatorUid).toBe(UID);
    expect(dump["events/e1"].status).toBe("open");
    expect(writeAudit).not.toHaveBeenCalled();
    expect(Object.keys(dump).filter((key) => key.includes("/inbox/"))).toHaveLength(0);
  });

  test("主辦移交交易內讀候選人：刪除申請中與執行中都跳過，移交給下一位（§3.1809 第 4 項）", async () => {
    const db = createFakeFirestore({
      "events/e1": {
        creatorUid: UID,
        status: "open",
        title: "活動一",
        date: "2026/12/20",
        delegateUids: [D1, D2, D3],
      },
      [`users/${D1}`]: { displayName: "Pending", accountDeletionPending: true },
      [`users/${D2}`]: { displayName: "Executing", accountDeletionExecuting: true },
      [`users/${D3}`]: { displayName: "Ok" },
    });
    const { deps } = makeDeps(db);
    const result = await createDutyHandler(deps)(makeCtx());
    expect(result.done).toBe(true);
    const event = db.dump()["events/e1"];
    expect(event.creatorUid).toBe(D3);
    expect(event.creator).toBe("Ok");
  });

  test("沒有委託人：取消活動並通知已報名者；重跑不重發；超額轉需人工", async () => {
    const db = createFakeFirestore({
      "events/e2": {
        creatorUid: UID,
        status: "upcoming",
        title: "T",
        date: "2026/12/20",
        location: "L",
      },
      "events/e2/registrations/r1": { userId: "BOB", status: "confirmed" },
      "events/e2/registrations/r2": { userId: "CAROL", status: "waitlisted" },
      "events/e2/registrations/r3": { userId: "DAVE", status: "cancelled" },
      "events/e2/registrations/r4": { userId: UID, status: "confirmed" },
      "events/e2/registrations/r5": { userId: "BOB", status: "confirmed" },
    });
    const { deps, writeAudit } = makeDeps(db);
    const handler = createDutyHandler(deps);
    const ctx = makeCtx();

    const result = await handler(ctx);
    expect(result.done).toBe(true);
    expect(result.writes).toBe(4);
    expect(result.reads).toBeLessThanOrEqual(ctx.limits.maxReads);

    const dump = db.dump();
    expect(dump["events/e2"].status).toBe("cancelled");
    expect(dump["events/e2"].updatedAt).toBeDefined();

    const bobKey = `users/BOB/inbox/acctdel_${CASE_ID}_evc_e2`;
    const carolKey = `users/CAROL/inbox/acctdel_${CASE_ID}_evc_e2`;
    expect(dump[bobKey]).toBeTruthy();
    expect(dump[carolKey]).toBeTruthy();
    expect(dump[bobKey].body).toContain("T");
    expect(dump[bobKey].body).toContain("2026/12/20");
    expect(dump[bobKey].body).toContain("L");
    const expectedBody = EVENT_CANCELLED_TEMPLATE.body
      .split("{eventName}")
      .join("T")
      .split("{date}")
      .join("2026/12/20")
      .split("{location}")
      .join("L");
    expect(dump[bobKey].body).toBe(expectedBody);
    expect(dump[bobKey].type).toBe("activity");
    expect(dump[bobKey].typeName).toBe("活動");
    expect(dump[`users/DAVE/inbox/acctdel_${CASE_ID}_evc_e2`]).toBeUndefined();
    expect(dump[`users/${UID}/inbox/acctdel_${CASE_ID}_evc_e2`]).toBeUndefined();

    const logKey = `operationLogs/acctdel_${CASE_ID}_evc_e2`;
    expect(dump[logKey]).toBeTruthy();
    expect(dump[logKey].type).toBe("event_cancel");
    expect(JSON.stringify(dump[logKey])).not.toContain(UID);

    expect(writeAudit).toHaveBeenCalledTimes(1);
    expect(writeAudit.mock.calls[0][0].action).toBe("event_cancel");

    const inboxCount = Object.keys(dump).filter((key) =>
      key.includes("/inbox/")
    ).length;
    const rerun = await handler(makeCtx({ scanCursor: null }));
    expect(rerun.done).toBe(true);
    expect(rerun.writes).toBe(0);
    expect(writeAudit).toHaveBeenCalledTimes(1);
    expect(
      Object.keys(db.dump()).filter((key) => key.includes("/inbox/")).length
    ).toBe(inboxCount);

    const tooManyInitial = {
      "events/e3": {
        creatorUid: UID,
        status: "open",
        title: "TooMany",
        date: "2026/12/20",
        location: "L",
      },
    };
    for (let i = 0; i < 201; i += 1) {
      tooManyInitial[`events/e3/registrations/r${i}`] = {
        userId: `U${i}`,
        status: "confirmed",
      };
    }
    const tooManyDb = createFakeFirestore(tooManyInitial);
    const tooManyMade = makeDeps(tooManyDb);
    const tooManyHandler = createDutyHandler(tooManyMade.deps);

    let tooManyError;
    try {
      await tooManyHandler(makeCtx());
    } catch (caught) {
      tooManyError = caught;
    }
    expect(tooManyError).toBeTruthy();
    expect(tooManyError.code).toBe("event_cancel_too_many_recipients");
    expect(JSON.stringify(tooManyError)).not.toContain(UID);
    expect(JSON.stringify(tooManyError)).not.toContain("e3");
    expect(tooManyDb.dump()["events/e3"].status).toBe("open");
  });

  test.each([
    ["courseLinked", { courseLinked: true }],
    ["courseLinkId", { courseLinkId: "L1" }],
    ["source", { source: "eduCourseLesson" }],
  ])(
    "沒有委託人且課程轉化活動（%s）→ 需人工且零寫入",
    async (_name, extra) => {
      const db = createFakeFirestore({
        "events/e1": {
          creatorUid: UID,
          status: "upcoming",
          title: "T",
          date: "2026/12/20",
          location: "L",
          ...extra,
        },
      });
      const { deps, writeAudit } = makeDeps(db);
      const handler = createDutyHandler(deps);
      let error = null;
      try {
        await handler(makeCtx());
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeTruthy();
      expect(error.code).toBe("host_cancel_course_linked");
      expect(JSON.stringify(error)).not.toContain(UID);

      const dump = db.dump();
      expect(dump["events/e1"].status).toBe("upcoming");
      expect(Object.keys(dump).some((key) => key.includes("/inbox/"))).toBe(false);
      expect(
        Object.keys(dump).some((key) => key.startsWith("operationLogs/"))
      ).toBe(false);
      expect(writeAudit).not.toHaveBeenCalled();
    }
  );

  test("課程轉化活動但有有效委託人：照常移交", async () => {
    const db = createFakeFirestore({
      "events/e1": {
        creatorUid: UID,
        status: "upcoming",
        title: "T",
        date: "2026/12/20",
        location: "L",
        courseLinked: true,
        delegateUids: [D1],
      },
      [`users/${D1}`]: {
        uid: D1,
        name: "D1",
        displayName: "D1",
        deleted: false,
      },
    });
    const { deps, writeAudit } = makeDeps(db);
    const handler = createDutyHandler(deps);
    const result = await handler(makeCtx());
    expect(result.done).toBe(true);
    const dump = db.dump();
    expect(dump["events/e1"].creatorUid).toBe(D1);
    expect(dump[`users/${D1}/inbox/acctdel_${CASE_ID}_host_e1`]).toBeTruthy();
    expect(writeAudit).toHaveBeenCalledTimes(1);
  });

  test("isCourseLinkedEventForCancel 判定", () => {
    expect(isCourseLinkedEventForCancel({})).toBe(false);
    expect(isCourseLinkedEventForCancel({ courseLinkId: "  " })).toBe(false);
    expect(isCourseLinkedEventForCancel({ courseLinked: "true" })).toBe(false);
  });

  test("取消通知包含 registered 狀態；removed、cancelled 不收", async () => {
    const db = createFakeFirestore({
      "events/e2": {
        creatorUid: UID,
        status: "upcoming",
        title: "T",
        date: "2026/12/20",
        location: "L",
      },
      "events/e2/registrations/r1": { userId: "BOB", status: "confirmed" },
      "events/e2/registrations/r2": { userId: "CAROL", status: "waitlisted" },
      "events/e2/registrations/r3": { userId: "DAVE", status: "registered" },
      "events/e2/registrations/r4": { userId: "EVE", status: "removed" },
      "events/e2/registrations/r5": { userId: "FRANK", status: "cancelled" },
    });
    const { deps } = makeDeps(db);
    const result = await createDutyHandler(deps)(makeCtx());

    expect(result.done).toBe(true);
    expect(result.writes).toBe(5);
    const dump = db.dump();
    for (const recipient of ["BOB", "CAROL", "DAVE"]) {
      expect(
        dump[`users/${recipient}/inbox/acctdel_${CASE_ID}_evc_e2`]
      ).toBeTruthy();
    }
    for (const recipient of ["EVE", "FRANK"]) {
      expect(
        dump[`users/${recipient}/inbox/acctdel_${CASE_ID}_evc_e2`]
      ).toBeUndefined();
    }
  });

  test("取消通知自訂範本優先；body 空字串時退回內建", async () => {
    const db = createFakeFirestore({
      "notifTemplates/t1": {
        key: "event_cancelled",
        title: "自訂{eventName}",
        body: "內文{date}{location}",
      },
      "events/e2": {
        creatorUid: UID,
        status: "upcoming",
        title: "T",
        date: "2026/12/20",
        location: "L",
      },
      "events/e2/registrations/r1": { userId: "BOB", status: "confirmed" },
    });
    const { deps } = makeDeps(db);
    await createDutyHandler(deps)(makeCtx());

    let dump = db.dump();
    const bobKey = `users/BOB/inbox/acctdel_${CASE_ID}_evc_e2`;
    expect(dump[bobKey].title).toBe("自訂T");
    expect(dump[bobKey].body).toBe("內文2026/12/20L");

    const db2 = createFakeFirestore({
      "notifTemplates/t1": {
        key: "event_cancelled",
        title: "自訂{eventName}",
        body: "",
      },
      "events/e2": {
        creatorUid: UID,
        status: "upcoming",
        title: "T",
        date: "2026/12/20",
        location: "L",
      },
      "events/e2/registrations/r1": { userId: "BOB", status: "confirmed" },
    });
    const made2 = makeDeps(db2);
    await createDutyHandler(made2.deps)(makeCtx());

    dump = db2.dump();
    const expectedBody = EVENT_CANCELLED_TEMPLATE.body
      .split("{eventName}")
      .join("T")
      .split("{date}")
      .join("2026/12/20")
      .split("{location}")
      .join("L");
    expect(dump[bobKey].title).toBe("活動取消通知");
    expect(dump[bobKey].body).toBe(expectedBody);
  });

  test("取消活動不刪任何個人取消紀錄（對齊 FC-B cancelEvent，§3.1807）", async () => {
    const initial = {
      "events/e2": {
        creatorUid: UID,
        status: "upcoming",
        title: "T",
        date: "2026/12/20",
        location: "L",
      },
      "events/e2/registrations/r1": { userId: "BOB", status: "confirmed" },
      "events/e2/activityRecords/a3": { status: "registered" },
      "events/x/activityRecords/b1": { status: "cancelled" },
    };
    for (let i = 0; i < 150; i += 1) {
      initial[`events/e2/activityRecords/a${i}x`] = { uid: `U${i}`, status: "cancelled" };
    }
    const db = createFakeFirestore(initial);
    const before = db.dump();
    const { deps, writeAudit } = makeDeps(db);
    const ctx = makeCtx({ limits: { maxReads: 220, maxWrites: 400 } });
    const result = await createDutyHandler(deps)(ctx);

    expect(result.done).toBe(true);
    // 寫數＝活動 1＋站內信 1＋操作紀錄 1，沒有 activityRecords 刪除
    expect(result.writes).toBe(3);
    expect(result.reads).toBeLessThanOrEqual(220);
    expect(result.scanCursor).toBeUndefined();
    const dump = db.dump();
    expect(dump["events/e2"].status).toBe("cancelled");
    for (const key of Object.keys(before)) {
      if (key.includes("/activityRecords/")) {
        expect(dump[key]).toEqual(before[key]);
      }
    }
    expect(writeAudit).toHaveBeenCalledTimes(1);
  });

  test("舊格式游標（含 cleanup 欄位）只認 after，cleanup 一律忽略", async () => {
    const db = createFakeFirestore({
      "events/e1": {
        creatorUid: UID,
        status: "upcoming",
        title: "E1",
        date: "2026/12/21",
        location: "L1",
      },
      "events/e1/activityRecords/a1": { status: "cancelled" },
      "events/e2": {
        creatorUid: UID,
        status: "upcoming",
        title: "E2",
        date: "2026/12/22",
        location: "L2",
      },
    });
    const { deps, writeAudit } = makeDeps(db);
    const result = await createDutyHandler(deps)(
      makeCtx({
        scanCursor: { v: 1, after: "e1", cleanup: "e1" },
      })
    );

    expect(result.done).toBe(true);
    const dump = db.dump();
    expect(dump["events/e1"].status).toBe("upcoming");
    expect(dump["events/e1/activityRecords/a1"]).toBeTruthy();
    expect(dump["events/e2"].status).toBe("cancelled");
    expect(writeAudit).toHaveBeenCalledTimes(1);
  });

  test("已開始、狀態仍 open／full、沒有委託人：略過不取消，活動文件零寫入（§3.1807 第 1 題 b）", async () => {
    const initial = {
      // NOW＝2026-12-15 08:00（台北）：前一天的場次已開始（也已過結束時間），狀態尚未被收尾
      "events/s1": {
        creatorUid: UID,
        status: "open",
        title: "已開始一",
        date: "2026/12/14 19:00~21:00",
        location: "L",
      },
      "events/s1/registrations/r1": { userId: "BOB", status: "confirmed" },
      "events/s2": {
        creatorUid: UID,
        status: "full",
        title: "已開始二",
        date: "2026/12/15 07:00~09:00",
        location: "L",
        delegateUids: [],
      },
      // 已開始但有有效委託人：照常移交
      "events/s3": {
        creatorUid: UID,
        status: "open",
        title: "已開始有委託人",
        date: "2026/12/14 19:00~21:00",
        delegateUids: [D1],
      },
      [`users/${D1}`]: { displayName: "Dee" },
      // 尚未開始：照常取消
      "events/s4": {
        creatorUid: UID,
        status: "open",
        title: "未開始",
        date: "2026/12/15 19:00~21:00",
        location: "L",
      },
      "events/s4/registrations/r1": { userId: "BOB", status: "confirmed" },
    };
    const db = createFakeFirestore(initial);
    const { deps, writeAudit } = makeDeps(db);
    const result = await createDutyHandler(deps)(makeCtx());

    expect(result.done).toBe(true);
    const dump = db.dump();
    for (const id of ["s1", "s2"]) {
      expect(dump[`events/${id}`]).toEqual(initial[`events/${id}`]);
      expect(dump[`operationLogs/acctdel_${CASE_ID}_evc_${id}`]).toBeUndefined();
      expect(dump[`users/BOB/inbox/acctdel_${CASE_ID}_evc_${id}`]).toBeUndefined();
    }
    expect(dump["events/s1/registrations/r1"]).toEqual(initial["events/s1/registrations/r1"]);
    expect(dump["events/s3"].creatorUid).toBe(D1);
    expect(dump["events/s4"].status).toBe("cancelled");
    expect(writeAudit.mock.calls.map((call) => [call[0].action, call[0].targetId])).toEqual([
      ["event_host_transfer", "s3"],
      ["event_cancel", "s4"],
    ]);
    // 寫數只有 s3 移交 2＋s4 取消 3
    expect(result.writes).toBe(5);

    // 重跑：已開始的兩場仍略過、零寫入
    const rerun = await createDutyHandler(deps)(makeCtx());
    expect(rerun.done).toBe(true);
    expect(rerun.writes).toBe(0);
    expect(db.dump()["events/s1"]).toEqual(initial["events/s1"]);
    expect(db.dump()["events/s2"]).toEqual(initial["events/s2"]);
  });

  test("日期解析不出、沒有委託人：略過不取消，活動文件零寫入；去識別 host-closed 轉需人工 unparsable_date（§3.1809 第 1 項）", async () => {
    const initial = {
      "events/u1": {
        creatorUid: UID,
        status: "open",
        title: "日期壞掉",
        date: "時間未定",
        location: "L",
      },
      "events/u1/registrations/r1": { userId: "BOB", status: "confirmed" },
      "events/u2": {
        creatorUid: UID,
        status: "upcoming",
        title: "沒有日期",
        location: "L",
        delegateUids: [],
      },
      // 日期解析不出但有有效委託人：照常移交
      "events/u3": {
        creatorUid: UID,
        status: "open",
        title: "日期壞掉有委託人",
        date: "時間未定",
        delegateUids: [D1],
      },
      [`users/${D1}`]: { displayName: "Dee" },
    };
    const db = createFakeFirestore(initial);
    const { deps, writeAudit } = makeDeps(db);
    const result = await createDutyHandler(deps)(makeCtx());

    expect(result.done).toBe(true);
    const dump = db.dump();
    for (const id of ["u1", "u2"]) {
      expect(dump[`events/${id}`]).toEqual(initial[`events/${id}`]);
      expect(dump[`operationLogs/acctdel_${CASE_ID}_evc_${id}`]).toBeUndefined();
      expect(dump[`users/BOB/inbox/acctdel_${CASE_ID}_evc_${id}`]).toBeUndefined();
    }
    expect(dump["events/u1/registrations/r1"]).toEqual(initial["events/u1/registrations/r1"]);
    expect(dump["events/u3"].creatorUid).toBe(D1);
    expect(writeAudit.mock.calls.map((call) => [call[0].action, call[0].targetId])).toEqual([
      ["event_host_transfer", "u3"],
    ]);
    expect(result.writes).toBe(2);

    const rerun = await createDutyHandler(deps)(makeCtx());
    expect(rerun.writes).toBe(0);
    expect(db.dump()["events/u1"]).toEqual(initial["events/u1"]);

    // 交給去識別：host-closed 撿到後由純函式回 unparsable_date，轉需人工、零寫入
    const { createDeidentifyEventHandler } = require("../../functions/account-deletion-deidentify-handlers");
    const nodeCrypto = require("crypto");
    const deidentify = createDeidentifyEventHandler({
      db,
      FieldValue,
      FieldPath,
      now: () => NOW,
      hashFn: (s) => nodeCrypto.createHash("sha256").update(s, "utf8").digest("hex"),
    });
    const before = db.dump();
    await expect(deidentify({
      uid: UID,
      caseId: CASE_ID,
      seed: "seed_TEST_duty_unparsable_000000000001",
      step: "deidentify",
      locationId: "main.events.host-closed",
      entry: null,
      scanCursor: null,
      limits: { maxReads: 300, maxWrites: 400 },
      deadlineMs: NOW + 120000,
    })).rejects.toMatchObject({ code: "deidentify_unparsable_date" });
    expect(db.dump()).toEqual(before);
  });

  test("取消後、框架寫回游標前中斷：重跑從舊游標開始，已取消場次略過、零寫入、不重發（§3.1807 第 3 題）", async () => {
    const initial = {
      "events/e1": {
        creatorUid: UID,
        status: "ended",
        title: "已結束",
        date: "2026/12/01",
      },
      "events/e2": {
        creatorUid: UID,
        status: "open",
        title: "T",
        date: "2026/12/20",
        location: "L",
      },
      "events/e2/registrations/r1": { userId: "BOB", status: "confirmed" },
      "events/e2/activityRecords/a1": { uid: "CAROL", status: "cancelled" },
    };
    const db = createFakeFirestore(initial);
    const { deps, writeAudit } = makeDeps(db);
    const handler = createDutyHandler(deps);
    const oldCursor = { v: 1, after: "e1" };

    const first = await handler(makeCtx({ scanCursor: oldCursor }));
    expect(first.done).toBe(true);
    expect(db.dump()["events/e2"].status).toBe("cancelled");
    const afterFirst = db.dump();

    // 中斷：框架沒寫回本輪結果，下一輪仍以舊游標呼叫
    const rerun = await handler(makeCtx({ scanCursor: oldCursor }));
    expect(rerun.done).toBe(true);
    expect(rerun.writes).toBe(0);
    // 只讀一頁查詢（1 份文件），不另讀操作紀錄、範本或 activityRecords
    expect(rerun.reads).toBe(1);
    expect(db.dump()).toEqual(afterFirst);
    expect(db.dump()["events/e2/activityRecords/a1"]).toEqual(initial["events/e2/activityRecords/a1"]);
    expect(writeAudit).toHaveBeenCalledTimes(1);
  });

  test("已結束／已取消／別人的活動不動；低讀取上限分頁續跑直到全部移交", async () => {
    const db = createFakeFirestore({
      "events/ended": {
        creatorUid: UID,
        status: "ended",
        title: "Ended",
        delegateUids: [D3],
      },
      "events/cancelled": {
        creatorUid: UID,
        status: "cancelled",
        title: "Cancelled",
        delegateUids: [D3],
      },
      "events/other": {
        creatorUid: "OTHER",
        status: "open",
        title: "Other",
        delegateUids: [D3],
      },
      [`users/${D3}`]: { displayName: "Dee" },
    });
    const { deps, writeAudit } = makeDeps(db);
    const handler = createDutyHandler(deps);

    const skipResult = await handler(makeCtx());
    expect(skipResult.done).toBe(true);
    expect(skipResult.writes).toBe(0);
    expect(writeAudit).not.toHaveBeenCalled();
    const skipDump = db.dump();
    expect(skipDump["events/ended"].creatorUid).toBe(UID);
    expect(skipDump["events/cancelled"].creatorUid).toBe(UID);
    expect(skipDump["events/other"].creatorUid).toBe("OTHER");

    const initial = {};
    for (let i = 1; i <= 4; i += 1) {
      const id = `evt0${i}`;
      initial[`events/${id}`] = {
        creatorUid: UID,
        status: "open",
        title: `活動${i}`,
        date: "2026/12/20",
        delegateUids: [D3],
      };
    }
    initial[`users/${D3}`] = { displayName: "Dee" };

    const pageDb = createFakeFirestore(initial);
    const pageMade = makeDeps(pageDb);
    const pageHandler = createDutyHandler(pageMade.deps);

    let cursor = null;
    let rounds = 0;
    while (true) {
      const ctx = makeCtx({
        scanCursor: cursor,
        limits: { maxReads: 5, maxWrites: 400 },
      });
      const res = await pageHandler(ctx);
      expect(res.reads).toBeLessThanOrEqual(5);
      rounds += 1;
      if (res.done) break;
      cursor = res.scanCursor;
      expect(cursor).not.toBeNull();
      expect(rounds).toBeLessThan(20);
    }

    const pageDump = pageDb.dump();
    for (let i = 1; i <= 4; i += 1) {
      expect(pageDump[`events/evt0${i}`].creatorUid).toBe(D3);
    }
    expect(pageMade.writeAudit).toHaveBeenCalledTimes(4);
  });

  test("取消報名：呼叫注入外殼、略過已取消與非未結束活動、外殼錯誤轉碼", async () => {
    const db = createFakeFirestore({
      "events/a1": { status: "open" },
      "events/a1/registrations/r1": { userId: UID, status: "confirmed" },
      "events/a1/registrations/r2": { userId: UID, status: "confirmed" },
      "events/a2": { status: "ended" },
      "events/a2/registrations/r3": { userId: UID, status: "confirmed" },
      "events/a3": { status: "full" },
      "events/a3/registrations/r4": { userId: UID, status: "cancelled" },
      "events/a3/registrations/r5": { userId: UID, status: "waitlisted" },
      "registrations/r9": { userId: UID, status: "confirmed" },
      "events/a4": { status: "open" },
      "events/a4/registrations/r6": { userId: "OTHER", status: "confirmed" },
    });
    const { deps, cancelRegistrationsForEvent } = makeDeps(db);
    const handler = createDutyHandler(deps);
    const ctx = makeCtx({
      locationId: "main.registrations.active",
      entry: { id: "main.registrations.active", db: "main" },
    });

    const result = await handler(ctx);
    expect(result.done).toBe(true);
    expect(result.writes).toBe(4);
    expect(result.reads).toBeLessThanOrEqual(ctx.limits.maxReads);
    expect(cancelRegistrationsForEvent).toHaveBeenCalledTimes(2);
    expect(cancelRegistrationsForEvent.mock.calls.map((call) => call[0])).toEqual([
      { uid: UID, eventId: "a1" },
      { uid: UID, eventId: "a3" },
    ]);

    const errorDb = createFakeFirestore({
      "events/a1": { status: "open" },
      "events/a1/registrations/r1": { userId: UID, status: "confirmed" },
    });
    const errorMade = makeDeps(errorDb);
    errorMade.cancelRegistrationsForEvent.mockRejectedValueOnce(
      Object.assign(new Error("boom"), { code: "failed-precondition" })
    );
    const errorHandler = createDutyHandler(errorMade.deps);

    let thrown;
    try {
      await errorHandler(
        makeCtx({
          locationId: "main.registrations.active",
          entry: { id: "main.registrations.active", db: "main" },
        })
      );
    } catch (caught) {
      thrown = caught;
    }
    expect(thrown).toBeTruthy();
    expect(thrown.code).toBe("failed-precondition");
    expect(thrown.message).toBe("duty handler failed");
    expect(thrown.message).not.toContain(UID);
    expect(JSON.stringify(thrown)).not.toContain(UID);

    const count = MAX_CANCEL_EVENTS_PER_ROUND + 2;
    const limitInitial = {};
    for (let i = 1; i <= count; i += 1) {
      const id = `evt${String(i).padStart(2, "0")}`;
      limitInitial[`events/${id}`] = { status: "open" };
      limitInitial[`events/${id}/registrations/r1`] = {
        userId: UID,
        status: "confirmed",
      };
    }
    const limitDb = createFakeFirestore(limitInitial);
    const limitMade = makeDeps(limitDb);
    const limitHandler = createDutyHandler(limitMade.deps);

    const first = await limitHandler(
      makeCtx({
        locationId: "main.registrations.active",
        entry: { id: "main.registrations.active", db: "main" },
      })
    );
    expect(first.done).toBe(false);
    expect(first.reads).toBeLessThanOrEqual(300);
    expect(limitMade.cancelRegistrationsForEvent).toHaveBeenCalledTimes(
      MAX_CANCEL_EVENTS_PER_ROUND
    );

    const second = await limitHandler(
      makeCtx({
        locationId: "main.registrations.active",
        entry: { id: "main.registrations.active", db: "main" },
        scanCursor: first.scanCursor,
      })
    );
    expect(second.done).toBe(true);
    expect(second.reads).toBeLessThanOrEqual(300);
    expect(limitMade.cancelRegistrationsForEvent).toHaveBeenCalledTimes(count);

    const calledEventIds = limitMade.cancelRegistrationsForEvent.mock.calls.map(
      (call) => call[0].eventId
    );
    expect(new Set(calledEventIds).size).toBe(count);
    for (const id of calledEventIds) {
      expect(calledEventIds.filter((value) => value === id)).toHaveLength(1);
    }
  });

  test("取消報名：舊活動 _docId 與 data.id 不同時以 public eventId 呼叫取消核心", async () => {
    const db = createFakeFirestore({
      "events/rnd_doc_01": { id: "pub_evt_01", status: "open" },
      "events/rnd_doc_01/registrations/r1": { userId: UID, status: "confirmed" },
      "events/new_evt_02": { id: "new_evt_02", status: "open" },
      "events/new_evt_02/registrations/r2": { userId: UID, status: "waitlisted" },
      "events/no_id_03": { status: "open" },
      "events/no_id_03/registrations/r3": { userId: UID, status: "confirmed" },
    });
    const { deps, cancelRegistrationsForEvent } = makeDeps(db);
    const handler = createDutyHandler(deps);
    const result = await handler(
      makeCtx({
        locationId: "main.registrations.active",
        entry: { id: "main.registrations.active", db: "main" },
      })
    );
    expect(result.done).toBe(true);
    expect(
      cancelRegistrationsForEvent.mock.calls.map((call) => call[0].eventId).sort()
    ).toEqual(["new_evt_02", "no_id_03", "pub_evt_01"]);
  });

  test("取消報名：取消核心回活動已開始時略過該場（留給去識別），其他場照常取消", async () => {
    const db = createFakeFirestore({
      "events/s1": { id: "s1", status: "open" },
      "events/s1/registrations/r1": { userId: UID, status: "confirmed" },
      "events/s1/registrations/r2": { userId: UID, status: "confirmed", participantType: "companion" },
      "events/s2": { id: "s2", status: "open" },
      "events/s2/registrations/r3": { userId: UID, status: "confirmed" },
    });
    const { deps, cancelRegistrationsForEvent } = makeDeps(db);
    const started = Object.assign(new Error("EVENT_ALREADY_STARTED"), {
      code: "failed-precondition",
      details: "EVENT_ALREADY_STARTED",
    });
    cancelRegistrationsForEvent.mockImplementation(async ({ eventId }) => {
      if (eventId === "s1") throw started;
      return { cancelledCount: 1, alreadyCancelledCount: 0, promotedCount: 0, noRegistration: false };
    });
    const handler = createDutyHandler(deps);
    const ctx = makeCtx({
      locationId: "main.registrations.active",
      entry: { id: "main.registrations.active", db: "main" },
    });
    const before = JSON.stringify(db.dump());
    const result = await handler(ctx);
    expect(result).toEqual(expect.objectContaining({ done: true, writes: 1 }));
    expect(cancelRegistrationsForEvent.mock.calls.map((call) => call[0].eventId)).toEqual(["s1", "s2"]);
    // 本檔不直接寫資料（取消由注入的核心負責；mock 不寫）
    expect(JSON.stringify(db.dump())).toBe(before);

    // 其他 failed-precondition 仍轉需人工
    const other = makeDeps(createFakeFirestore({
      "events/s3": { id: "s3", status: "open" },
      "events/s3/registrations/r1": { userId: UID, status: "confirmed" },
    }));
    other.cancelRegistrationsForEvent.mockRejectedValueOnce(
      Object.assign(new Error("EVENT_NOT_FOUND"), { code: "not-found" })
    );
    await expect(createDutyHandler(other.deps)(ctx)).rejects.toMatchObject({ code: "not-found" });
  });

  test("賽事庫等待：ready、missing／queued 等待、逾時、錯誤與不合法游標", async () => {
    const cpCtx = (scanCursor = null) =>
      makeCtx({
        locationId: "cp.removal-job",
        entry: { id: "cp.removal-job", db: "cp" },
        scanCursor,
        confirmedAtMs: NOW - 60000,
      });
    // W9（§3.1832 第 6 題）：本件確認後由站長執行的刪帳號移除工作
    const OURS = { kind: "admin", reasonCode: "account_deleted", requestedAt: { toMillis: () => NOW - 1000 } };

    const db = createFakeFirestore({});
    const runWithCp = async (cpDb, scanCursor = null) => {
      const { deps } = makeDeps(db, { cpDb });
      const handler = createDutyHandler(deps);
      return handler(cpCtx(scanCursor));
    };

    const done = await runWithCp(
      makeCpDb({ exists: true, data: { ...OURS, status: "done" } })
    );
    expect(done).toEqual({ done: true, reads: 1, writes: 0 });

    const waiting = await runWithCp(
      makeCpDb({
        exists: true,
        data: { ...OURS, status: "waiting", waiting: { a: 1 } },
      })
    );
    expect(waiting).toEqual({ done: true, reads: 1, writes: 0 });

    const missing = await runWithCp(
      makeCpDb({ exists: false, data: undefined })
    );
    expect(missing.done).toBe(false);
    expect(missing.reads).toBe(1);
    expect(missing.writes).toBe(0);
    expect(missing.scanCursor).toEqual({ v: 1, waitingSince: NOW });

    const waitingSince = NOW - CP_REMOVAL_WAIT_LIMIT_MS + 1;
    const queued = await runWithCp(
      makeCpDb({ exists: true, data: { status: "queued" } }),
      { v: 1, waitingSince }
    );
    expect(queued.done).toBe(false);
    expect(queued.scanCursor).toEqual({ v: 1, waitingSince });

    let timeoutError;
    try {
      await runWithCp(
        makeCpDb({ exists: true, data: { status: "queued" } }),
        { v: 1, waitingSince: NOW - CP_REMOVAL_WAIT_LIMIT_MS }
      );
    } catch (caught) {
      timeoutError = caught;
    }
    expect(timeoutError).toBeTruthy();
    expect(timeoutError.code).toBe("cp_removal_timeout");
    expect(JSON.stringify(timeoutError)).not.toContain(UID);

    let statusError;
    try {
      await runWithCp(
        makeCpDb({ exists: true, data: { status: "error" } })
      );
    } catch (caught) {
      statusError = caught;
    }
    expect(statusError).toBeTruthy();
    expect(statusError.code).toBe("cp_removal_job_error");

    const futureCursor = await runWithCp(
      makeCpDb({ exists: true, data: { status: "queued" } }),
      { v: 1, waitingSince: NOW + 1 }
    );
    expect(futureCursor.done).toBe(false);
    expect(futureCursor.scanCursor).toEqual({ v: 1, waitingSince: NOW });

    const stringCursor = await runWithCp(
      makeCpDb({ exists: true, data: { status: "queued" } }),
      "x"
    );
    expect(stringCursor.done).toBe(false);
    expect(stringCursor.scanCursor).toEqual({ v: 1, waitingSince: NOW });
  });

  test("輸入與依賴錯誤：碼正確、訊息固定、不洩漏 uid", async () => {
    const db = createFakeFirestore({});
    const { deps } = makeDeps(db);
    const handler = createDutyHandler(deps);

    let uidError;
    try {
      await handler(makeCtx({ uid: "U_TEST_alice/001" }));
    } catch (caught) {
      uidError = caught;
    }
    expect(uidError).toBeTruthy();
    expect(uidError.code).toBe("invalid_uid");
    expect(uidError.message).toBe("duty handler failed");
    expect(JSON.stringify(uidError)).not.toContain("U_TEST_alice");

    let caseError;
    try {
      await handler(makeCtx({ caseId: "a/b" }));
    } catch (caught) {
      caseError = caught;
    }
    expect(caseError).toBeTruthy();
    expect(caseError.code).toBe("invalid_case_id");
    expect(JSON.stringify(caseError)).not.toContain(UID);

    let locationError;
    try {
      await handler(makeCtx({ locationId: "main.likes" }));
    } catch (caught) {
      locationError = caught;
    }
    expect(locationError).toBeTruthy();
    expect(locationError.code).toBe("not_duty_location");
    expect(JSON.stringify(locationError)).not.toContain(UID);

    for (const key of Object.keys(deps)) {
      const copy = { ...deps };
      delete copy[key];
      expect(() => createDutyHandler(copy)).toThrow(TypeError);
    }
  });
});
