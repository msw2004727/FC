"use strict";

// 已結束／已取消的活動移除正取時不遞補（含不限人數的候補正規化）；取消本身與名單重建照舊。

const {
  FakeTimestamp,
  createFakeFirestore,
  loadFunctionsIndex,
} = require("./registration-callable-harness");

const U_HOST = `U${"1".repeat(32)}`;
const U_A = `U${"2".repeat(32)}`;
const U_B = `U${"3".repeat(32)}`;
const EVENT_ID = "ce_1800000000000_end";
const EVENT_PATH = `events/${EVENT_ID}`;

let fn;
let harness;
let fake;

beforeAll(() => {
  const loaded = loadFunctionsIndex();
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

afterEach(() => jest.restoreAllMocks());

function user(uid, extra = {}) {
  return { uid, lineUserId: uid, name: `name-${uid.slice(1, 3)}`, role: "user", exp: 100, ...extra };
}

function setup({ status, max }) {
  fake = createFakeFirestore({
    [`users/${U_HOST}`]: user(U_HOST, { role: "super_admin" }),
    [`users/${U_A}`]: user(U_A),
    [`users/${U_B}`]: user(U_B),
    [EVENT_PATH]: {
      id: EVENT_ID, title: "遞補測試活動", date: "2099/06/15 10:00~12:00", location: "測試場",
      type: "play", status, max, current: 1, waitlist: 1, participants: [], waitlistNames: [],
    },
    [`${EVENT_PATH}/registrations/r1`]: {
      id: "reg_r1", eventId: EVENT_ID, userId: U_A, userName: "甲", participantType: "self",
      status: "confirmed", promotionOrder: 0, registeredAt: new FakeTimestamp(1000),
    },
    [`${EVENT_PATH}/registrations/r2`]: {
      id: "reg_r2", eventId: EVENT_ID, userId: U_B, userName: "乙", participantType: "self",
      status: "waitlisted", promotionOrder: 0, registeredAt: new FakeTimestamp(2000),
    },
    [`${EVENT_PATH}/activityRecords/ar1`]: { uid: U_A, eventId: EVENT_ID, registrationId: "reg_r1", status: "registered" },
    [`${EVENT_PATH}/activityRecords/ar2`]: { uid: U_B, eventId: EVENT_ID, registrationId: "reg_r2", status: "waitlisted" },
  });
  harness.current = fake;
}

const remove = () => fn.cancelRegistration({
  auth: { uid: U_HOST, token: { role: "super_admin" } },
  data: { eventId: EVENT_ID, registrationIds: ["r1"], reason: "manager_remove", requestId: "term-01" },
});

function expectNoPromotion(result, status) {
  expect(result.promoted).toEqual([]);
  expect(fake.get(`${EVENT_PATH}/registrations/r1`).status).toBe("removed");
  expect(fake.get(`${EVENT_PATH}/registrations/r2`).status).toBe("waitlisted");
  expect(fake.get(`${EVENT_PATH}/activityRecords/ar1`).status).toBe("removed");
  expect(fake.get(`${EVENT_PATH}/activityRecords/ar2`).status).toBe("waitlisted");
  expect(fake.get(EVENT_PATH)).toMatchObject({ status, current: 0, waitlist: 1, waitlistNames: ["乙"] });
  expect(fake.list(`users/${U_B}/inbox`)).toHaveLength(0);
  expect(fake.get(`users/${U_B}`).exp).toBe(100);
}

describe("結束／取消的活動移除正取不遞補", () => {
  test("ended：移除正取不遞補、不通知、不加分", async () => {
    setup({ status: "ended", max: 1 });
    expectNoPromotion(await remove(), "ended");
  });

  test("cancelled：移除正取不遞補", async () => {
    setup({ status: "cancelled", max: 1 });
    expectNoPromotion(await remove(), "cancelled");
  });

  test("不限人數且已結束：不做候補正規化遞補", async () => {
    setup({ status: "ended", max: 0 });
    expectNoPromotion(await remove(), "ended");
  });

  test.each([["full", 1], ["open", 2]])("%s：移除正取仍遞補並通知", async (status, max) => {
    setup({ status, max });
    const result = await remove();
    expect(result.promoted.map((item) => item.docId)).toEqual(["r2"]);
    expect(fake.get(`${EVENT_PATH}/registrations/r2`).status).toBe("confirmed");
    expect(fake.get(`${EVENT_PATH}/activityRecords/ar2`).status).toBe("registered");
    expect(fake.list(`users/${U_B}/inbox`).length).toBeGreaterThanOrEqual(1);
  });
});
