"use strict";

const crypto = require("crypto");

const {
  createFakeFirestore,
  FieldValue,
  FieldPath,
} = require("./account-deletion-fake-db");
const {
  DELETED_USER_DISPLAY_NAME,
} = require("../../functions/account-deletion-deidentify");
const {
  ACTION_PHASE,
} = require("../../functions/account-deletion-plan");
const locationsTable = require("../../functions/account-deletion-locations.json");
const {
  canHandleRef,
} = require("../../functions/account-deletion-ref-handlers");
const {
  canHandleScan,
} = require("../../functions/account-deletion-scan-handlers");
const {
  canHandleDelete,
} = require("../../functions/account-deletion-delete-handlers");
const {
  canHandleDuty,
} = require("../../functions/account-deletion-duty-handlers");
const {
  canHandleDeidentifyEvent,
  createDeidentifyEventHandler,
} = require("../../functions/account-deletion-deidentify-handlers");

const hashFn = (value) => crypto.createHash("sha256").update(value, "utf8").digest("hex");

const seed = "seed_TEST_fixed_0000000000000000000001";
const seedOther = "seed_TEST_other_0000000000000000000002";
const uid = "Udeleted0000000000000000000000001";
const otherA = "Uother0000000000000000000000000001";
const otherB = "Uother0000000000000000000000000002";

const DATE = "2026/11/25 19:00~21:00";
const NOW_ENDED = Date.UTC(2026, 11, 20);
const NOW_IN_PROGRESS = Date.UTC(2026, 10, 25, 11, 30);
const NOW_OVERDUE = Date.UTC(2026, 11, 10);
const NOW_ENDED_PLUS_7H = Date.UTC(2026, 10, 25, 20, 0);
const NOW_BEFORE_START = Date.UTC(2026, 10, 20, 0, 0);

function createClock(initial) {
  let current = initial;
  return {
    now: () => current,
    set: (value) => {
      current = value;
    },
  };
}

function makeHandler(db, clock) {
  return createDeidentifyEventHandler({
    db,
    FieldValue,
    FieldPath,
    now: clock ? clock.now : () => NOW_ENDED,
    hashFn,
  });
}

function makeCtx({ locationId, currentSeed, scanCursor, nowMs }) {
  return {
    uid,
    caseId: "case_test_1",
    seed: currentSeed === undefined ? seed : currentSeed,
    step: "deidentify",
    locationId,
    entry: null,
    scanCursor: scanCursor === undefined ? null : scanCursor,
    limits: { maxReads: 300, maxWrites: 400 },
    deadlineMs: nowMs + 120000,
  };
}

function makeFullScene(eventId, publicEventId) {
  const companionKey = `${uid}_同行者A`;
  const base = `events/${eventId}`;
  return {
    [base]: {
      id: publicEventId,
      date: DATE,
      status: "ended",
      max: 4,
      current: 3,
      creatorUid: otherA,
      creator: "他人",
      participantsWithUid: [
        { uid, name: "本人" },
        { uid: companionKey, name: "同行者A" },
        { uid: otherB, name: "其他參與者" },
      ],
      participants: ["本人", "同行者A", "其他參與者"],
      waitlistWithUid: [],
      waitlistNames: [],
    },
    [`${base}/registrations/r1`]: {
      eventId: publicEventId,
      userId: uid,
      userName: "本人",
      identitySnapshot: {
        displayName: "本人",
        avatarUrl: "https://example.com/a.png",
        identityId: "identity_1",
      },
      displayBadges: ["badge_a", "badge_b"],
      status: "confirmed",
      promotionOrder: 2,
    },
    [`${base}/registrations/r2`]: {
      eventId: publicEventId,
      userId: uid,
      participantType: "companion",
      companionName: "同行者A",
      status: "confirmed",
      promotionOrder: 1,
    },
    [`${base}/registrations/r3`]: {
      eventId: publicEventId,
      userId: otherB,
      userName: "其他參與者",
      status: "confirmed",
      promotionOrder: 3,
    },
    [`${base}/attendanceRecords/a1`]: {
      uid,
      userName: "本人",
      type: "checkin",
      note: "備註一",
    },
    [`${base}/attendanceRecords/a2`]: {
      uid,
      userName: "本人",
      type: "checkout",
    },
    [`${base}/attendanceRecords/a3`]: {
      uid,
      userName: "同行者A",
      participantType: "companion",
      companionName: "同行者A",
      type: "checkin",
    },
    [`${base}/attendanceRecords/a4`]: {
      uid: otherB,
      userName: "其他參與者",
      type: "checkin",
    },
    [`${base}/activityRecords/ac1`]: {
      uid,
      action: "join",
      status: "confirmed",
    },
  };
}

test("canHandleDeidentifyEvent 與 deidentify 位置認領數", () => {
  const locationIds = [
    "main.activity-records",
    "main.attendance-records",
    "main.attendance-records.removed-by",
    "main.events.host-closed",
    "main.events.owner-captain",
    "main.events.roster-snapshot-closed",
    "main.registrations.closed",
  ];
  for (const id of locationIds) {
    expect(canHandleDeidentifyEvent({ db: "main", id })).toBe(true);
  }
  expect(canHandleDeidentifyEvent(null)).toBe(false);
  expect(canHandleDeidentifyEvent({ db: "cp", id: "main.activity-records" })).toBe(false);
  expect(canHandleDeidentifyEvent({ db: "main", id: "main.users.profile" })).toBe(false);

  const unclaimed = new Set([
    "main.teams.enrollments.self",
    "main.teams.students",
    "main.edu-attendance.self",
  ]);
  const claimers = [
    canHandleRef,
    canHandleScan,
    canHandleDelete,
    canHandleDuty,
    canHandleDeidentifyEvent,
  ];
  const entries = Array.isArray(locationsTable.entries) ? locationsTable.entries : [];
  const deidentifyEntries = entries.filter(
    (entry) => entry && ACTION_PHASE[entry.action] === "deidentify"
  );
  expect(deidentifyEntries.length).toBeGreaterThan(0);
  for (const entry of deidentifyEntries) {
    const count = claimers.filter((fn) => fn(entry) === true).length;
    if (unclaimed.has(entry.id)) {
      expect(count).toBe(0);
    } else {
      expect(count).toBe(1);
    }
  }
});

test("已結束活動完整去識別且重跑冪等", async () => {
  const initial = makeFullScene("e1", "evt_public_1");
  const db = createFakeFirestore(initial);
  const clock = createClock(NOW_ENDED);
  const handle = makeHandler(db, clock);

  const result = await handle(makeCtx({
    locationId: "main.registrations.closed",
    nowMs: NOW_ENDED,
  }));
  expect(result.done).toBe(true);

  const dump = db.dump();
  const eventDoc = dump["events/e1"];
  const r1 = dump["events/e1/registrations/r1"];
  const r2 = dump["events/e1/registrations/r2"];
  const r3 = dump["events/e1/registrations/r3"];
  const a1 = dump["events/e1/attendanceRecords/a1"];
  const a2 = dump["events/e1/attendanceRecords/a2"];
  const a3 = dump["events/e1/attendanceRecords/a3"];
  const a4 = dump["events/e1/attendanceRecords/a4"];
  const ac1 = dump["events/e1/activityRecords/ac1"];

  const anonValues = [r1.userId, r2.userId, a1.uid, a2.uid, a3.uid, ac1.uid];
  const uniqueAnon = new Set(anonValues);
  expect(uniqueAnon.size).toBe(1);
  const anonId = anonValues[0];
  expect(anonId.startsWith("anon_")).toBe(true);

  expect(r1.userName).toBe(DELETED_USER_DISPLAY_NAME);
  expect(r1.identitySnapshot.displayName).toBe(DELETED_USER_DISPLAY_NAME);
  expect(r1.identitySnapshot.avatarUrl).toBeUndefined();
  expect(r1.identitySnapshot.identityId).toBe("identity_1");
  expect("displayBadges" in r1).toBe(false);
  expect(r1.status).toBe("confirmed");
  expect(r1.promotionOrder).toBe(2);

  expect(r2.userId).toBe(anonId);
  expect(r2.companionName).toBe(DELETED_USER_DISPLAY_NAME);
  expect(typeof r2.companionId).toBe("string");
  expect(r2.companionId.startsWith("anon_")).toBe(true);

  expect(a1.userName).toBe(DELETED_USER_DISPLAY_NAME);
  expect(a1.note).toBe("");
  expect(a2.userName).toBe(DELETED_USER_DISPLAY_NAME);
  expect(a3.companionName).toBe(DELETED_USER_DISPLAY_NAME);
  expect(ac1.uid).toBe(anonId);

  expect(r3).toEqual(initial["events/e1/registrations/r3"]);
  expect(a4).toEqual(initial["events/e1/attendanceRecords/a4"]);

  const eventWithoutRoster = { ...eventDoc };
  delete eventWithoutRoster.participantsWithUid;
  delete eventWithoutRoster.participants;
  const originalWithoutRoster = { ...initial["events/e1"] };
  delete originalWithoutRoster.participantsWithUid;
  delete originalWithoutRoster.participants;
  expect(eventWithoutRoster).toEqual(originalWithoutRoster);

  expect(eventDoc.participantsWithUid).toHaveLength(3);
  expect(eventDoc.participantsWithUid[0].uid).toBe(anonId);
  expect(eventDoc.participantsWithUid[0].name).toBe(DELETED_USER_DISPLAY_NAME);
  expect(eventDoc.participantsWithUid[1].uid.startsWith("anon_")).toBe(true);
  expect(eventDoc.participantsWithUid[1].name).toBe(DELETED_USER_DISPLAY_NAME);
  expect(eventDoc.participantsWithUid[2]).toEqual({ uid: otherB, name: "其他參與者" });
  expect(eventDoc.participants).toEqual([
    DELETED_USER_DISPLAY_NAME,
    DELETED_USER_DISPLAY_NAME,
    "其他參與者",
  ]);

  const beforeSecond = db.dump();
  const second = await handle(makeCtx({
    locationId: "main.registrations.closed",
    nowMs: NOW_ENDED,
  }));
  expect(second.done).toBe(true);
  expect(second.writes).toBe(0);
  expect(db.dump()).toEqual(beforeSecond);
});

test("同一份資料從 activity-records 先跑後其他位置不再寫入", async () => {
  const initial = makeFullScene("e1", "evt_public_1");
  const db = createFakeFirestore(initial);
  const clock = createClock(NOW_ENDED);
  const handle = makeHandler(db, clock);

  const first = await handle(makeCtx({
    locationId: "main.activity-records",
    nowMs: NOW_ENDED,
  }));
  expect(first.done).toBe(true);
  expect(first.writes).toBeGreaterThan(0);

  const second = await handle(makeCtx({
    locationId: "main.attendance-records",
    nowMs: NOW_ENDED,
  }));
  expect(second.done).toBe(true);
  expect(second.writes).toBe(0);

  const third = await handle(makeCtx({
    locationId: "main.registrations.closed",
    nowMs: NOW_ENDED,
  }));
  expect(third.done).toBe(true);
  expect(third.writes).toBe(0);
});

test("進行中活動先匿名取消報名，結束後再匿名 confirmed", async () => {
  const initial = {
    "events/e2": {
      id: "evt_public_2",
      date: DATE,
      status: "open",
      creatorUid: otherA,
      participantsWithUid: [],
      participants: [],
    },
    "events/e2/registrations/r1": {
      userId: uid,
      userName: "本人",
      status: "cancelled",
      promotionOrder: 1,
    },
    "events/e2/registrations/r2": {
      userId: uid,
      userName: "本人",
      status: "confirmed",
      promotionOrder: 2,
    },
  };
  const db = createFakeFirestore(initial);
  const clock = createClock(NOW_IN_PROGRESS);
  const handle = makeHandler(db, clock);

  const first = await handle(makeCtx({
    locationId: "main.registrations.closed",
    nowMs: NOW_IN_PROGRESS,
  }));
  expect(first.done).toBe(false);
  expect(first.scanCursor).toBeNull();

  const afterFirst = db.dump();
  const r1First = afterFirst["events/e2/registrations/r1"];
  const r2First = afterFirst["events/e2/registrations/r2"];
  expect(r1First.userId.startsWith("anon_")).toBe(true);
  expect(r1First.userId).not.toBe(uid);
  expect(r2First).toEqual(initial["events/e2/registrations/r2"]);

  await db.doc("events/e2").update({ status: "ended" });
  clock.set(NOW_ENDED_PLUS_7H);

  const second = await handle(makeCtx({
    locationId: "main.registrations.closed",
    nowMs: NOW_ENDED_PLUS_7H,
  }));
  expect(second.done).toBe(true);

  const afterSecond = db.dump();
  const r2Second = afterSecond["events/e2/registrations/r2"];
  expect(r2Second.userId.startsWith("anon_")).toBe(true);
  expect(r2Second.userId).not.toBe(uid);
  expect(r2Second.userId).toBe(r1First.userId);
});

test("進行中逾期丟 deidentify_in_progress_overdue 且不寫入", async () => {
  const initial = {
    "events/e2": {
      id: "evt_public_2",
      date: DATE,
      status: "open",
      creatorUid: otherA,
      participantsWithUid: [],
      participants: [],
    },
    "events/e2/registrations/r1": {
      userId: uid,
      userName: "本人",
      status: "cancelled",
    },
    "events/e2/registrations/r2": {
      userId: uid,
      userName: "本人",
      status: "confirmed",
    },
  };
  const db = createFakeFirestore(initial);
  const clock = createClock(NOW_OVERDUE);
  const handle = makeHandler(db, clock);
  const before = db.dump();
  await expect(
    handle(makeCtx({ locationId: "main.registrations.closed", nowMs: NOW_OVERDUE }))
  ).rejects.toMatchObject({ code: "deidentify_in_progress_overdue" });
  expect(db.dump()).toEqual(before);
});

test("非 events 底下、也非頂層的同名集合路徑仍丟 deidentify_legacy_path（顧問 §3.1808 第 1 題 (b) 只分流頂層）", async () => {
  const initial = {
    "clubs/c1/registrations/r1": {
      eventId: "evt_x",
      userId: uid,
      userName: "本人",
    },
  };
  const db = createFakeFirestore(initial);
  const clock = createClock(NOW_ENDED);
  const handle = makeHandler(db, clock);
  const before = db.dump();
  await expect(
    handle(makeCtx({ locationId: "main.registrations.closed", nowMs: NOW_ENDED }))
  ).rejects.toMatchObject({ code: "deidentify_legacy_path" });
  expect(db.dump()).toEqual(before);
});

test("父活動不存在丟 deidentify_event_missing", async () => {
  const initial = {
    "events/e404/registrations/r1": {
      userId: uid,
      userName: "本人",
    },
  };
  const db = createFakeFirestore(initial);
  const clock = createClock(NOW_ENDED);
  const handle = makeHandler(db, clock);
  const before = db.dump();
  await expect(
    handle(makeCtx({ locationId: "main.registrations.closed", nowMs: NOW_ENDED }))
  ).rejects.toMatchObject({ code: "deidentify_event_missing" });
  expect(db.dump()).toEqual(before);
});

test("活動內本人 attendanceRecords 超過 30 筆丟 deidentify_event_too_large", async () => {
  const initial = {
    "events/e1": {
      id: "evt_public_1",
      date: DATE,
      status: "ended",
      creatorUid: otherA,
      participantsWithUid: [],
      participants: [],
    },
  };
  for (let i = 1; i <= 31; i += 1) {
    const n = String(i).padStart(2, "0");
    initial[`events/e1/attendanceRecords/a${n}`] = {
      uid,
      userName: "本人",
    };
  }
  const db = createFakeFirestore(initial);
  const clock = createClock(NOW_ENDED);
  const handle = makeHandler(db, clock);
  const before = db.dump();
  await expect(
    handle(makeCtx({ locationId: "main.attendance-records", nowMs: NOW_ENDED }))
  ).rejects.toMatchObject({ code: "deidentify_event_too_large" });
  expect(db.dump()).toEqual(before);
});

test("removed-by 位置只匿名 removedByUid", async () => {
  const initial = {
    "events/e9": {
      id: "evt_public_9",
      date: DATE,
      status: "ended",
      creatorUid: otherB,
      participantsWithUid: [],
      participants: [],
    },
    "events/e9/attendanceRecords/a1": {
      uid: otherA,
      userName: "他人",
      removedByUid: uid,
      type: "checkin",
    },
  };
  const db = createFakeFirestore(initial);
  const clock = createClock(NOW_ENDED);
  const handle = makeHandler(db, clock);
  const result = await handle(makeCtx({
    locationId: "main.attendance-records.removed-by",
    nowMs: NOW_ENDED,
  }));
  expect(result.done).toBe(true);
  const dump = db.dump();
  const record = dump["events/e9/attendanceRecords/a1"];
  expect(record.removedByUid.startsWith("anon_")).toBe(true);
  expect(record.removedByUid).not.toBe(uid);
  expect(record.uid).toBe(otherA);
  expect(record.userName).toBe("他人");
  expect(record.type).toBe("checkin");
});

test("殘留轉人工 owner-captain 丟 deidentify_residue", async () => {
  const initial = {
    "events/e1": {
      id: "evt_public_1",
      date: DATE,
      status: "open",
      ownerUid: uid,
      participantsWithUid: [],
      participants: [],
    },
  };
  const db = createFakeFirestore(initial);
  const clock = createClock(NOW_BEFORE_START);
  const handle = makeHandler(db, clock);
  await expect(
    handle(makeCtx({ locationId: "main.events.owner-captain", nowMs: NOW_BEFORE_START }))
  ).rejects.toMatchObject({ code: "deidentify_residue" });
});

test("roster-snapshot-closed 由 registrations.closed 涵蓋且不讀取", async () => {
  const db = createFakeFirestore({});
  const clock = createClock(NOW_ENDED);
  const handle = makeHandler(db, clock);
  const beforeReads = db.stats.reads;
  const result = await handle(makeCtx({
    locationId: "main.events.roster-snapshot-closed",
    nowMs: NOW_ENDED,
  }));
  expect(result).toEqual({ done: true, reads: 0, writes: 0 });
  expect(db.stats.reads).toBe(beforeReads);
});

test("分頁與讀數上限", async () => {
  const initial = {};
  for (let i = 1; i <= 40; i += 1) {
    const n = String(i).padStart(2, "0");
    initial[`events/e${n}`] = {
      id: `evt_public_${n}`,
      date: DATE,
      status: "ended",
      creatorUid: otherA,
      participantsWithUid: [],
      participants: [],
    };
    initial[`events/e${n}/registrations/r${n}`] = {
      userId: uid,
      userName: "本人",
      status: "confirmed",
    };
  }
  const db = createFakeFirestore(initial);
  const clock = createClock(NOW_ENDED);
  const handle = makeHandler(db, clock);

  let scanCursor = null;
  let rounds = 0;
  let firstRound = null;
  let finalResult = null;
  while (rounds < 10) {
    rounds += 1;
    const result = await handle(makeCtx({
      locationId: "main.registrations.closed",
      scanCursor,
      nowMs: NOW_ENDED,
    }));
    if (rounds === 1) firstRound = result;
    expect(result.reads).toBeLessThanOrEqual(300);
    expect(result.writes).toBeLessThanOrEqual(400);
    if (result.done) {
      finalResult = result;
      break;
    }
    scanCursor = result.scanCursor;
  }

  expect(finalResult).not.toBeNull();
  expect(rounds).toBeLessThanOrEqual(10);
  expect(firstRound.done).toBe(false);
  expect(firstRound.reads).toBeLessThanOrEqual(300);
  expect(typeof firstRound.scanCursor.after).toBe("string");

  const dump = db.dump();
  for (let i = 1; i <= 40; i += 1) {
    const n = String(i).padStart(2, "0");
    const registration = dump[`events/e${n}/registrations/r${n}`];
    expect(registration.userId.startsWith("anon_")).toBe(true);
    expect(registration.userId).not.toBe(uid);
  }
});

test("驗證錯誤且錯誤訊息不包含 uid", async () => {
  const db = createFakeFirestore({});
  const clock = createClock(NOW_ENDED);
  const handle = makeHandler(db, clock);

  const errMissingSeed = await handle(makeCtx({
    locationId: "main.registrations.closed",
    currentSeed: null,
    nowMs: NOW_ENDED,
  })).catch((error) => error);
  expect(errMissingSeed.code).toBe("seed_missing");
  expect(errMissingSeed.message).toBe("deidentify handler failed");
  expect(errMissingSeed.code.includes(uid)).toBe(false);
  expect(errMissingSeed.message.includes(uid)).toBe(false);

  const uidWithSlash = "bad/uid000000000000000000000001";
  const slashCtx = makeCtx({
    locationId: "main.registrations.closed",
    nowMs: NOW_ENDED,
  });
  slashCtx.uid = uidWithSlash;
  const errSlash = await handle(slashCtx).catch((error) => error);
  expect(errSlash.code).toBe("invalid_uid");
  expect(errSlash.message).toBe("deidentify handler failed");
  expect(errSlash.code.includes(uidWithSlash)).toBe(false);
  expect(errSlash.message.includes(uidWithSlash)).toBe(false);

  const errLocation = await handle(makeCtx({
    locationId: "main.not-exist",
    nowMs: NOW_ENDED,
  })).catch((error) => error);
  expect(errLocation.code).toBe("not_deidentify_location");
  expect(errLocation.message).toBe("deidentify handler failed");
  expect(errLocation.code.includes(uid)).toBe(false);
  expect(errLocation.message.includes(uid)).toBe(false);
});

test("不同 seed 得到不同匿名值，同 seed 重建 handler 得到相同匿名值", async () => {
  function makeSimpleScene() {
    return {
      "events/e1": {
        id: "evt_public_1",
        date: DATE,
        status: "ended",
        creatorUid: otherA,
        participantsWithUid: [],
        participants: [],
      },
      "events/e1/registrations/r1": {
        userId: uid,
        userName: "本人",
        status: "confirmed",
      },
    };
  }

  async function runWithSeed(currentSeed) {
    const db = createFakeFirestore(makeSimpleScene());
    const clock = createClock(NOW_ENDED);
    const handle = makeHandler(db, clock);
    await handle(makeCtx({
      locationId: "main.registrations.closed",
      currentSeed,
      nowMs: NOW_ENDED,
    }));
    return db.dump()["events/e1/registrations/r1"].userId;
  }

  const first = await runWithSeed(seed);
  const second = await runWithSeed(seedOther);
  expect(first).not.toBe(second);

  const rebuilt = await runWithSeed(seed);
  expect(rebuilt).toBe(first);
});

test("createDeidentifyEventHandler 缺 hashFn 丟 TypeError", () => {
  const db = createFakeFirestore({});
  let thrown = null;
  try {
    createDeidentifyEventHandler({
      db,
      FieldValue,
      FieldPath,
      now: () => NOW_ENDED,
    });
  } catch (error) {
    thrown = error;
  }
  expect(thrown instanceof TypeError).toBe(true);
  expect(thrown.message).toBe("createDeidentifyEventHandler: missing hashFn");
});

// Opus 審查 P2 補測：處理函式層級的統計輸入不變（R-STAT-000）與同行者三處同值
test("統計輸入不變：本人統計搬到匿名值、他人統計不變、同行者三處同一匿名值", async () => {
  const { computeUserAttendanceStats } = require("../../functions/user-attendance-stats-core");
  const pub = "evt_public_stats";
  const initial = makeFullScene("es", pub);
  for (const path of Object.keys(initial)) {
    if (path.includes("/attendanceRecords/") || path.includes("/activityRecords/")) {
      initial[path] = { ...initial[path], eventId: pub };
    }
  }
  initial["events/es/attendanceRecords/a5"] = { uid: otherB, userName: "其他參與者", type: "checkout", eventId: pub };
  const db = createFakeFirestore(initial);
  const handle = makeHandler(db, createClock(NOW_ENDED));

  const statsFor = (dump, who) => {
    const pick = (segment) => Object.keys(dump)
      .filter((path) => path.startsWith(`events/es/${segment}/`))
      .map((path) => dump[path]);
    return computeUserAttendanceStats({
      uid: who,
      events: [dump["events/es"]],
      registrations: pick("registrations"),
      activityRecords: pick("activityRecords"),
      attendanceRecords: pick("attendanceRecords"),
      attendanceFlags: {},
      since: 0,
    });
  };

  const before = db.dump();
  const selfBefore = statsFor(before, uid);
  const otherBefore = statsFor(before, otherB);
  expect(selfBefore.expectedCount).toBe(1);
  expect(selfBefore.completedCount).toBe(1);

  const result = await handle(makeCtx({ locationId: "main.registrations.closed", nowMs: NOW_ENDED }));
  expect(result.done).toBe(true);

  const after = db.dump();
  const anonId = after["events/es/registrations/r1"].userId;
  expect(anonId.startsWith("anon_")).toBe(true);
  expect(statsFor(after, anonId)).toEqual(selfBefore);
  expect(statsFor(after, otherB)).toEqual(otherBefore);
  expect(statsFor(after, uid).expectedCount).toBe(0);

  const companionAnon = after["events/es/registrations/r2"].companionId;
  expect(after["events/es/attendanceRecords/a3"].companionId).toBe(companionAnon);
  expect(after["events/es"].participantsWithUid[1].uid).toBe(companionAnon);
  expect(companionAnon).not.toBe(anonId);
});
test("寫入路徑超出本場活動範圍：整場零寫入、轉需人工 deidentify_path_out_of_scope（顧問 §3.1806）", async () => {
  const { isWritePathInEventScope } = require("../../functions/account-deletion-deidentify-handlers");
  expect(isWritePathInEventScope("events/e1", "events/e1")).toBe(true);
  expect(isWritePathInEventScope("events/e1/registrations/r1", "events/e1")).toBe(true);
  expect(isWritePathInEventScope("events/e1/attendanceRecords/a1", "events/e1")).toBe(true);
  expect(isWritePathInEventScope("events/e1/activityRecords/x1", "events/e1")).toBe(true);
  expect(isWritePathInEventScope("events/e10/registrations/r1", "events/e1")).toBe(false);
  expect(isWritePathInEventScope("events/e1/likes/l1", "events/e1")).toBe(false);
  expect(isWritePathInEventScope("events/e1/registrations/r1/sub/x", "events/e1")).toBe(false);
  expect(isWritePathInEventScope("events/e1/registrations/", "events/e1")).toBe(false);
  expect(isWritePathInEventScope("users/u1", "events/e1")).toBe(false);
  expect(isWritePathInEventScope(null, "events/e1")).toBe(false);

  let handle;
  jest.isolateModules(() => {
    const actual = jest.requireActual("../../functions/account-deletion-deidentify");
    jest.doMock("../../functions/account-deletion-deidentify", () => ({
      ...actual,
      buildEventDeidentifyWrites: (input) => {
        const built = actual.buildEventDeidentifyWrites(input);
        return { ...built, writes: [...built.writes, { path: "users/" + otherB, data: { note: "x" } }] };
      },
    }));
    const isolated = require("../../functions/account-deletion-deidentify-handlers");
    const db = createFakeFirestore(makeFullScene("e1", "evt_public_1"));
    handle = { db, run: isolated.createDeidentifyEventHandler({ db, FieldValue, FieldPath, now: () => NOW_ENDED, hashFn }) };
  });
  jest.dontMock("../../functions/account-deletion-deidentify");

  const before = JSON.stringify(handle.db.dump());
  await expect(
    handle.run(makeCtx({ locationId: "main.registrations.closed", nowMs: NOW_ENDED }))
  ).rejects.toMatchObject({ code: "deidentify_path_out_of_scope" });
  expect(JSON.stringify(handle.db.dump())).toBe(before);
});
// 顧問 §3.1807 第 1 題 (b)：步驟 ③ 略過的「本人主辦、已開始、狀態仍 open、沒有委託人」活動，host-closed 要撿到並等活動收尾
test("host-closed：本人主辦、已開始但狀態仍 open → 等待且活動文件不動；收尾後才換主辦", async () => {
  const initial = {
    "events/eh": {
      id: "evt_public_h",
      date: DATE,
      status: "open",
      creatorUid: uid,
      creator: "本人",
      participantsWithUid: [],
      participants: [],
    },
  };
  const db = createFakeFirestore(initial);
  const clock = createClock(NOW_IN_PROGRESS);
  const handle = makeHandler(db, clock);

  for (const nowMs of [NOW_IN_PROGRESS, NOW_ENDED_PLUS_7H]) {
    // 進行中、以及已過結束時間但狀態尚未被自動收尾：都等待
    clock.set(nowMs);
    let cursor = null;
    for (let round = 0; round < 3; round += 1) {
      const result = await handle(makeCtx({ locationId: "main.events.host-closed", scanCursor: cursor, nowMs }));
      expect(result.done).toBe(false);
      expect(result.writes).toBe(0);
      cursor = result.scanCursor;
    }
    expect(db.dump()["events/eh"]).toEqual(initial["events/eh"]);
  }

  await db.collection("events").doc("eh").update({ status: "ended" });
  clock.set(NOW_ENDED);
  let done = false;
  let cursor = null;
  for (let round = 0; round < 5 && !done; round += 1) {
    const result = await handle(makeCtx({ locationId: "main.events.host-closed", scanCursor: cursor, nowMs: NOW_ENDED }));
    done = result.done;
    cursor = result.scanCursor;
  }
  expect(done).toBe(true);
  const after = db.dump()["events/eh"];
  expect(after.creatorUid).not.toBe(uid);
  expect(JSON.stringify(after)).not.toContain(uid);
  expect(after.status).toBe("ended");
});