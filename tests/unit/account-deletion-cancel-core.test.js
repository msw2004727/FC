"use strict";

const {
  FakeTimestamp,
  createFakeFirestore,
  loadFunctionsIndex,
} = require("./registration-callable-harness");

const U_SELF = `U${"1".repeat(32)}`;
const U_OTHER = `U${"2".repeat(32)}`;
const U_THIRD = `U${"3".repeat(32)}`;
const U_FOURTH = `U${"4".repeat(32)}`;
const EVENT_ID = "ce_1800000000000_abc";
const EVENT_PATH = `events/${EVENT_ID}`;
const FUTURE_DATE = "2099/06/15 10:00~12:00";

let fn;
let harness;
let fake;

beforeAll(() => {
  const loaded = loadFunctionsIndex({
    exposeInternals: ["cancelEventRegistrationsForAccountDeletion", "ACCOUNT_DELETION_CANCEL_REASON"],
  });
  fn = loaded.exports;
  harness = loaded.harness;
});

beforeEach(() => {
  harness.logs.length = 0;
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "info").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  fake = null;
  jest.restoreAllMocks();
});

function user(uid, extra = {}) {
  return {
    uid,
    lineUserId: uid,
    name: `name-${uid.slice(0, 4)}`,
    displayName: `user-${uid.slice(1, 3)}`,
    gender: "male",
    birthday: "1990-01-01",
    region: "taipei",
    role: "user",
    exp: 100,
    ...extra,
  };
}

function event(extra = {}) {
  const defined = Object.fromEntries(
    Object.entries(extra).filter(([, value]) => value !== undefined)
  );
  return {
    id: EVENT_ID,
    title: "W5 刪帳號取消活動",
    date: FUTURE_DATE,
    location: "河濱球場",
    type: "play",
    status: "open",
    max: 10,
    current: 0,
    waitlist: 0,
    participants: [],
    waitlistNames: [],
    ...defined,
  };
}

function reg(docId, data) {
  return {
    id: `reg_${docId}`,
    eventId: EVENT_ID,
    participantType: "self",
    companionId: null,
    companionName: null,
    promotionOrder: 0,
    ...data,
  };
}

function ar(docId, data) {
  return {
    eventId: EVENT_ID,
    participantType: "self",
    ...data,
  };
}

function taipeiEventDate(ms, endHour = "23:59") {
  const d = new Date(ms + 8 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}~${endHour}`;
}

function setup(extraSeed = {}) {
  const seed = {
    [`users/${U_SELF}`]: user(U_SELF),
    [`users/${U_OTHER}`]: user(U_OTHER),
    [`users/${U_THIRD}`]: user(U_THIRD),
    [`users/${U_FOURTH}`]: user(U_FOURTH),
    ...extraSeed,
  };
  fake = createFakeFirestore(seed);
  harness.current = fake;
  harness.logs.length = 0;
  return seed;
}

const del = (uid, eventId = EVENT_ID) => fn.__internals.cancelEventRegistrationsForAccountDeletion({ uid, eventId });

function case1Seed() {
  return {
    [`${EVENT_PATH}`]: event({ max: 3, current: 3, waitlist: 2 }),
    [`${EVENT_PATH}/registrations/r0`]: reg("r0", { userId: U_OTHER, status: "confirmed", registeredAt: new FakeTimestamp(500) }),
    [`${EVENT_PATH}/registrations/r1`]: reg("r1", { userId: U_SELF, status: "confirmed", registeredAt: new FakeTimestamp(1000) }),
    [`${EVENT_PATH}/registrations/r2`]: reg("r2", {
      userId: U_SELF, status: "confirmed", registeredAt: new FakeTimestamp(1000),
      participantType: "companion", companionId: "cmp1", companionName: "kid", userName: "kid",
    }),
    [`${EVENT_PATH}/registrations/r3`]: reg("r3", { userId: U_THIRD, status: "waitlisted", registeredAt: new FakeTimestamp(2000) }),
    [`${EVENT_PATH}/registrations/r4`]: reg("r4", { userId: U_FOURTH, status: "waitlisted", registeredAt: new FakeTimestamp(3000) }),
    [`${EVENT_PATH}/activityRecords/ar0`]: ar("ar0", { uid: U_OTHER, registrationId: "reg_r0", regDocId: "r0", status: "registered" }),
    [`${EVENT_PATH}/activityRecords/ar1`]: ar("ar1", { uid: U_SELF, registrationId: "reg_r1", regDocId: "r1", status: "registered" }),
    [`${EVENT_PATH}/activityRecords/ar3`]: ar("ar3", { uid: U_THIRD, registrationId: "reg_r3", regDocId: "r3", status: "waitlisted" }),
    [`${EVENT_PATH}/activityRecords/ar4`]: ar("ar4", { uid: U_FOURTH, registrationId: "reg_r4", regDocId: "r4", status: "waitlisted" }),
  };
}

describe("cancelEventRegistrationsForAccountDeletion", () => {
  test("1. 本人＋同行者取消、兩名候補遞補、不相干正取不動", async () => {
    const seed = setup(case1Seed());

    const result = await del(U_SELF);

    expect(result).toEqual({
      cancelledCount: 2,
      alreadyCancelledCount: 0,
      promotedCount: 2,
      noRegistration: false,
    });

    const r1 = fake.get(`${EVENT_PATH}/registrations/r1`);
    const r2 = fake.get(`${EVENT_PATH}/registrations/r2`);
    expect(r1.status).toBe("cancelled");
    expect(r2.status).toBe("cancelled");
    expect(r1.lateCancel).toBeUndefined();
    expect(r2.lateCancel).toBeUndefined();

    expect(fake.get(`${EVENT_PATH}/registrations/r0`).status).toBe("confirmed");
    expect(fake.get(`${EVENT_PATH}/registrations/r3`).status).toBe("confirmed");
    expect(fake.get(`${EVENT_PATH}/registrations/r4`).status).toBe("confirmed");

    expect(fake.get(`${EVENT_PATH}/activityRecords/ar1`).status).toBe("cancelled");
    expect(fake.get(`${EVENT_PATH}/activityRecords/ar3`).status).toBe("registered");
    expect(fake.get(`${EVENT_PATH}/activityRecords/ar4`).status).toBe("registered");

    expect(fake.get(`users/${U_SELF}`).exp).toBe(100);

    expect(fake.list(`users/${U_SELF}/inbox`).length).toBe(0);
    expect(fake.list(`users/${U_THIRD}/inbox`).length).toBeGreaterThanOrEqual(1);

    const seedPaths = new Set(Object.keys(seed));
    for (const p of fake.paths()) {
      if (p.startsWith("events/")) continue;
      if (seedPaths.has(p)) continue;
      expect(JSON.stringify(fake.get(p))).not.toContain(U_SELF);
    }

    expect(JSON.stringify(harness.logs)).not.toContain(U_SELF);
  });

  test("2. 臨時取消時段內也不記點", async () => {
    const startMs = Date.now() + 90 * 60 * 1000;
    const seed = setup({
      [`${EVENT_PATH}`]: event({ date: taipeiEventDate(startMs), max: 10, current: 1, waitlist: 0 }),
      [`${EVENT_PATH}/registrations/r1`]: reg("r1", { userId: U_SELF, status: "confirmed", registeredAt: new FakeTimestamp(1000) }),
      [`${EVENT_PATH}/activityRecords/ar1`]: ar("ar1", { uid: U_SELF, registrationId: "reg_r1", regDocId: "r1", status: "registered" }),
    });

    await del(U_SELF);

    const r1 = fake.get(`${EVENT_PATH}/registrations/r1`);
    expect(r1.status).toBe("cancelled");
    expect(r1.lateCancel).toBeUndefined();

    expect(fake.get(`users/${U_SELF}`)).toEqual(seed[`users/${U_SELF}`]);
    expect(fake.has(`userAttendanceStats/${U_SELF}`)).toBe(false);
  });

  test("3. 活動已開始：丟出 EVENT_ALREADY_STARTED，零寫入", async () => {
    const startMs = Date.now() - 30 * 60 * 1000;
    setup({
      [`${EVENT_PATH}`]: event({ date: taipeiEventDate(startMs), max: 10, current: 1, waitlist: 0 }),
      [`${EVENT_PATH}/registrations/r1`]: reg("r1", { userId: U_SELF, status: "confirmed", registeredAt: new FakeTimestamp(1000) }),
    });

    await expect(del(U_SELF)).rejects.toThrow("EVENT_ALREADY_STARTED");

    expect(fake.txWrites().length).toBe(0);
    expect(fake.get(`${EVENT_PATH}/registrations/r1`).status).toBe("confirmed");
  });

  test("4. 沒有報名：回傳 noRegistration true", async () => {
    setup({
      [`${EVENT_PATH}`]: event({ max: 3, current: 1, waitlist: 0 }),
      [`${EVENT_PATH}/registrations/r0`]: reg("r0", { userId: U_OTHER, status: "confirmed", registeredAt: new FakeTimestamp(500) }),
    });

    const result = await del(U_SELF);

    expect(result).toEqual({
      cancelledCount: 0,
      alreadyCancelledCount: 0,
      promotedCount: 0,
      noRegistration: true,
    });

    expect(fake.state.writes.length).toBe(0);
  });

  test("5. 重跑冪等：第二次不寫入", async () => {
    setup(case1Seed());

    await del(U_SELF);
    const afterFirst = fake.state.writes.length;

    const result = await del(U_SELF);

    expect(result).toEqual({
      cancelledCount: 0,
      alreadyCancelledCount: 2,
      promotedCount: 0,
      noRegistration: false,
    });

    expect(fake.state.writes.length).toBe(afterFirst);
  });

  test("6. 課程報名不動", async () => {
    setup({
      [`${EVENT_PATH}`]: event({ max: 3, current: 2, waitlist: 0 }),
      [`${EVENT_PATH}/registrations/r1`]: reg("r1", { userId: U_SELF, status: "confirmed", registeredAt: new FakeTimestamp(1000) }),
      [`${EVENT_PATH}/registrations/r5`]: reg("r5", {
        userId: U_SELF, status: "confirmed", registeredAt: new FakeTimestamp(1500),
        courseLinkId: "cl_1", coursePriority: true,
      }),
    });

    const result = await del(U_SELF);

    expect(result.cancelledCount).toBe(1);
    expect(fake.get(`${EVENT_PATH}/registrations/r1`).status).toBe("cancelled");
    expect(fake.get(`${EVENT_PATH}/registrations/r5`).status).toBe("confirmed");
  });

  test("7. 只有候補：不遞補", async () => {
    setup({
      [`${EVENT_PATH}`]: event({ max: 1, current: 1, waitlist: 1 }),
      [`${EVENT_PATH}/registrations/r0`]: reg("r0", { userId: U_OTHER, status: "confirmed", registeredAt: new FakeTimestamp(500) }),
      [`${EVENT_PATH}/registrations/r1`]: reg("r1", { userId: U_SELF, status: "waitlisted", registeredAt: new FakeTimestamp(1000) }),
    });

    const result = await del(U_SELF);

    expect(result.promotedCount).toBe(0);
    expect(fake.get(`${EVENT_PATH}/registrations/r1`).status).toBe("cancelled");
    expect(fake.get(`${EVENT_PATH}/registrations/r0`).status).toBe("confirmed");
  });

  test("8. 參數錯誤", async () => {
    setup({
      [`${EVENT_PATH}`]: event({ max: 1, current: 0, waitlist: 0 }),
    });

    await expect(del("")).rejects.toMatchObject({ code: "invalid-argument" });
    await expect(del("a/b")).rejects.toMatchObject({ code: "invalid-argument" });
    await expect(del(U_SELF, "")).rejects.toMatchObject({ code: "invalid-argument" });
  });

  test("9. 一般 callable 不接受專用原因碼", async () => {
    setup({
      [`${EVENT_PATH}`]: event({ max: 3, current: 1, waitlist: 0 }),
      [`${EVENT_PATH}/registrations/r0`]: reg("r0", { userId: U_OTHER, status: "confirmed", registeredAt: new FakeTimestamp(500) }),
    });

    await expect(fn.cancelRegistration({
      auth: { uid: U_SELF, token: {} },
      data: { eventId: EVENT_ID, registrationIds: ["r0"], reason: "account_deleted", requestId: "w5-09" },
    })).rejects.toThrow("PERMISSION_DENIED");

    expect(fake.get(`${EVENT_PATH}/registrations/r0`).status).toBe("confirmed");
  });

  test("10. 常數 EXPOSE", () => {
    expect(fn.__internals.ACCOUNT_DELETION_CANCEL_REASON).toBe("account_deleted");
  });
});
