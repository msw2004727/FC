"use strict";

// 臨時取消記點補寫（A7）：取消交易內留待補、記點完成改 done、每週補寫、人工解除作廢。
const fs = require("fs");
const path = require("path");
const {
  FakeTimestamp,
  FieldValue,
  createFakeFirestore,
  loadFunctionsIndex,
} = require("./registration-callable-harness");
const lateCancel = require("../../functions/late-cancel");

const HOUR = 3600000;
const DAY = 86400000;
const U_SELF = `U${"1".repeat(32)}`;
const U_OTHER = `U${"2".repeat(32)}`;
const U_SUPER = `U${"9".repeat(32)}`;
const EVENT_ID = "ce_1800000000000_abc";
const EVENT_ID_2 = "ce_1800000000001_def";
const EVENT_ID_3 = "ce_1800000000002_ghi";
const MARK = `lateCancelMarks/${EVENT_ID}_${U_SELF}`;

const pad = (n) => String(n).padStart(2, "0");
function taipeiEventDate(ms) {
  const d = new Date(ms + 8 * HOUR);
  return `${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}~23:59`;
}
const ts = (ms) => new FakeTimestamp(ms);
const ago = (ms) => ts(Date.now() - ms);

function makeEvent(overrides = {}) {
  return {
    id: EVENT_ID, title: "測試活動", date: taipeiEventDate(Date.now() + HOUR), location: "台北", type: "activity",
    max: 10, status: "open", current: 1, realCurrent: 1, waitlist: 0, participants: [U_SELF],
    waitlistNames: [], participantsWithUid: [], waitlistWithUid: [], teamReservationSummaries: [],
    ...overrides,
  };
}
const makeReg = (id, overrides = {}) => ({
  id, userId: U_SELF, userName: "self", status: "confirmed", registeredAt: ts(1000), ...overrides,
});
const makeUser = (uid = U_SELF, overrides = {}) => ({ uid, name: "n", exp: 100, ...overrides });
const pendingMark = (overrides = {}) => ({
  eventId: EVENT_ID, eventDocId: EVENT_ID, uid: U_SELF, regDocIds: ["r1"],
  createdAt: ago(DAY), state: "pending", cancelledAt: ago(DAY), ...overrides,
});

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
  for (const method of ["log", "info", "warn", "error"]) jest.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

// 假 DB 不支援 collectionGroup：補一個空結果讓出席對帳可以跑完。
function emptyCollectionGroup() {
  const query = { where: () => query, select: () => query, get: async () => ({ docs: [] }) };
  return query;
}

function use(seed, { collectionGroup = emptyCollectionGroup, target = harness } = {}) {
  fake = createFakeFirestore(seed);
  fake.db.collectionGroup = collectionGroup;
  target.current = fake;
  return fake;
}

const weekly = () => fn.reconcileUserAttendanceStatsWeekly();
const cancel = (data, callable = fn) => callable.cancelRegistration({ auth: { uid: U_SELF }, data });
const cancelSeed = (overrides = {}) => ({
  [`events/${EVENT_ID}`]: makeEvent(),
  [`events/${EVENT_ID}/registrations/r1`]: makeReg("r1"),
  [`users/${U_SELF}`]: makeUser(),
  ...overrides,
});
// 第一個交易（取消）照常提交，第二個交易（記點）失敗。
function failMarkTransaction() {
  let count = 0;
  const hook = async () => {
    count += 1;
    if (count === 2) throw new Error("simulated mark failure");
    fake.state.beforeTransactionCommit = hook;
  };
  fake.state.beforeTransactionCommit = hook;
}

describe("取消交易內建立待補", () => {
  test("記點失敗後待補留下，cancelledAt 是取消當下，之後補寫以取消時間算到期日", async () => {
    use(cancelSeed());
    failMarkTransaction();
    const before = Date.now();
    const result = await cancel({ eventId: EVENT_ID, registrationIds: ["r1"], requestId: "a-1" });
    expect(result).toMatchObject({ success: true, lateCancelMarked: true });
    const mark = fake.get(MARK);
    expect(mark).toMatchObject({ eventId: EVENT_ID, eventDocId: EVENT_ID, uid: U_SELF, regDocIds: ["r1"], state: "pending" });
    expect(mark).not.toHaveProperty("level");
    expect(mark.cancelledAt.toMillis()).toBeGreaterThanOrEqual(before);
    expect(mark.cancelledAt.toMillis()).toBeLessThanOrEqual(Date.now());
    expect(fake.get(`users/${U_SELF}`)).not.toHaveProperty("lateCancelLevel");

    const cancelledAt = Date.now() - 3 * DAY;
    fake.put(MARK, { ...mark, cancelledAt: ts(cancelledAt) });
    await weekly();
    const user = fake.get(`users/${U_SELF}`);
    expect(user.lateCancelLevel).toBe("black");
    expect(user.lateCancelTotal).toBe(1);
    expect(user.lateCancelUntil.toMillis()).toBe(cancelledAt + 7 * DAY);
    expect(user.lateCancelRecent.map((t) => t.toMillis())).toEqual([cancelledAt]);
    expect(fake.get(MARK)).toMatchObject({ state: "done", level: "black" });
  });

  test("平常路徑：記點完成把待補改 done 並寫 level", async () => {
    use(cancelSeed());
    await cancel({ eventId: EVENT_ID, registrationIds: ["r1"], requestId: "a-2" });
    expect(fake.get(MARK)).toMatchObject({ state: "done", level: "black" });
    expect(fake.get(MARK).cancelledAt).toBeTruthy();
  });

  test("判定與 cancelledAt 用同一個時間值", async () => {
    const seen = [];
    const loaded = loadFunctionsIndex({
      stubs: {
        "./late-cancel": {
          ...lateCancel,
          evaluateLateCancel: (input) => {
            seen.push(input.nowMs);
            const result = lateCancel.evaluateLateCancel(input);
            const until = Date.now() + 5;
            while (Date.now() <= until) { /* 讓時鐘前進，兩次取時間會不同 */ }
            return result;
          },
        },
      },
    });
    use(cancelSeed(), { target: loaded.harness });
    await cancel({ eventId: EVENT_ID, registrationIds: ["r1"], requestId: "a-3" }, loaded.exports);
    expect(seen).toHaveLength(1);
    expect(fake.get(MARK).cancelledAt.toMillis()).toBe(seen[0]);
  });

  test.each([
    ["done", { state: "done", level: "black" }],
    ["superseded", { state: "superseded" }],
    ["voided", { state: "voided" }],
    ["skipped", { state: "skipped" }],
    ["沒有 state 的舊文件（視為已完成）", { level: "black" }],
  ])("同場再取消只記一次：既有文件 %s 不覆蓋、不記點", async (_label, existing) => {
    const old = { eventId: EVENT_ID, uid: U_SELF, ...existing };
    use(cancelSeed({ [MARK]: old }));
    const result = await cancel({ eventId: EVENT_ID, registrationIds: ["r1"], requestId: "a-4" });
    expect(result.lateCancelMarked).toBe(true);
    expect(fake.get(MARK)).toEqual(old);
    expect(fake.get(`users/${U_SELF}`)).not.toHaveProperty("lateCancelLevel");
  });

  test("同 requestId 重送與同場再取消只記一次", async () => {
    use(cancelSeed());
    const data = { eventId: EVENT_ID, registrationIds: ["r1"], requestId: "a-5" };
    await cancel(data);
    await cancel(data);
    fake.put(`events/${EVENT_ID}/registrations/r2`, makeReg("r2"));
    await cancel({ eventId: EVENT_ID, registrationIds: ["r2"], requestId: "a-6" });
    expect(fake.get(`users/${U_SELF}`).lateCancelTotal).toBe(1);
    expect(fake.list("lateCancelMarks")).toHaveLength(1);
  });

  test("未被判定臨時取消：不讀也不建立待補", async () => {
    use(cancelSeed({ [`events/${EVENT_ID}`]: makeEvent({ lateCancelHours: 0 }) }));
    await cancel({ eventId: EVENT_ID, registrationIds: ["r1"], requestId: "a-7" });
    expect(fake.list("lateCancelMarks")).toHaveLength(0);
    expect(fake.state.readLog.filter((r) => String(r.path || r.query).startsWith("lateCancelMarks"))).toEqual([]);
  });

  test("代號組不出來（buildLateCancelMarkId 回 null）：不建立，取消照常成功", async () => {
    const loaded = loadFunctionsIndex({
      stubs: { "./late-cancel": { ...lateCancel, buildLateCancelMarkId: () => null } },
    });
    use(cancelSeed(), { target: loaded.harness });
    const result = await cancel({ eventId: EVENT_ID, registrationIds: ["r1"], requestId: "a-8" }, loaded.exports);
    expect(result.success).toBe(true);
    expect(fake.list("lateCancelMarks")).toHaveLength(0);
  });

  test("有課程簽到寫入的取消仍成功（待補讀取排在第一個寫入之前）", async () => {
    // 課程活動本來不會被記點；這裡強制判定為記點，讓「待補讀取」與「課程簽到寫入」同時發生。
    const loaded = loadFunctionsIndex({
      stubs: {
        "./late-cancel": {
          ...lateCancel,
          evaluateLateCancel: () => ({ marked: true, markedRegDocIds: ["r1"], hours: 2 }),
        },
      },
    });
    const plan = "teams/t1/coursePlans/p1";
    const eventPath = "events/ce_course_1";
    use({
      "teams/t1": { id: "t1", name: "T1" },
      [plan]: { id: "p1", active: true },
      [`${plan}/sessions/s1`]: { date: "2099-01-10", studentIds: ["stu-x"] },
      [`${plan}/sessionEventLinks/s1`]: { eventId: "ce_course_1", courseLinkId: "link-1" },
      "teams/t1/students/stu-x": { id: "stu-x", name: "s", selfUid: U_SELF },
      [eventPath]: {
        id: "ce_course_1", title: "課", date: "2099/01/10 10:00~11:00", max: 10, status: "open",
        courseLinked: true, courseLinkSource: "eduCourseLesson", courseLinkId: "link-1",
        courseTeamId: "t1", coursePlanId: "p1", courseSessionId: "s1",
      },
      [`${eventPath}/registrations/r1`]: makeReg("r1", {
        source: "eduCourseLesson", courseLinkId: "link-1", courseTeamId: "t1",
        coursePlanId: "p1", courseSessionId: "s1", courseStudentId: "stu-x",
      }),
      [`users/${U_SELF}`]: makeUser(),
    }, { target: loaded.harness });
    const result = await cancel({ eventId: "ce_course_1", registrationIds: ["r1"], requestId: "a-9" }, loaded.exports);
    expect(result.success).toBe(true);
    expect(fake.state.writes.some((w) => w.path.startsWith("eduAttendance/"))).toBe(true);
    expect(fake.has(`lateCancelMarks/ce_course_1_${U_SELF}`)).toBe(true);
  });

  test("刪帳號流程的取消不建立待補", async () => {
    const loaded = loadFunctionsIndex({
      exposeInternals: ["cancelEventRegistrationsForAccountDeletion"],
      stubs: {
        // 即使判定函式回報記點，刪帳號路徑仍不建立
        "./late-cancel": {
          ...lateCancel,
          evaluateLateCancel: () => ({ marked: true, markedRegDocIds: ["r1"], hours: 2 }),
        },
      },
    });
    use(cancelSeed(), { target: loaded.harness });
    const result = await loaded.exports.__internals.cancelEventRegistrationsForAccountDeletion({ uid: U_SELF, eventId: EVENT_ID });
    expect(result.cancelledCount).toBe(1);
    expect(fake.list("lateCancelMarks")).toHaveLength(0);
  });
});

describe("交易重試", () => {
  test("取消交易重跑：只建立一份待補、次數只加一次", async () => {
    use(cancelSeed());
    fake.state.beforeTransactionCommit = async () => {
      fake.put(`events/${EVENT_ID}/registrations/r1`, makeReg("r1"));
    };
    await cancel({ eventId: EVENT_ID, registrationIds: ["r1"], requestId: "r-1" });
    expect(fake.state.writes.filter((w) => w.path === MARK && w.op === "create")).toHaveLength(1);
    expect(fake.get(`users/${U_SELF}`).lateCancelTotal).toBe(1);
  });

  test("取消交易重跑後不再符合：不留下前一次的判定", async () => {
    use(cancelSeed());
    fake.state.beforeTransactionCommit = async () => {
      fake.put(`events/${EVENT_ID}`, makeEvent({ lateCancelHours: 0 }));
    };
    const result = await cancel({ eventId: EVENT_ID, registrationIds: ["r1"], requestId: "r-2" });
    expect(result.lateCancelMarked).toBe(false);
    expect(fake.list("lateCancelMarks")).toHaveLength(0);
    expect(fake.get(`events/${EVENT_ID}/registrations/r1`)).not.toHaveProperty("lateCancel");
  });

  test("記點交易重跑不重複加次數", async () => {
    use({ [MARK]: pendingMark(), [`users/${U_SELF}`]: makeUser() });
    fake.state.beforeTransactionCommit = async () => { fake.put(`users/${U_SELF}`, makeUser()); };
    await weekly();
    expect(fake.get(`users/${U_SELF}`).lateCancelTotal).toBe(1);
    expect(fake.get(MARK).state).toBe("done");
  });
});

describe("平常記點（交易後）", () => {
  const marker = () => lateCancel.createLateCancelMarker({
    db: fake.db, FieldValue, Timestamp: FakeTimestamp, logger: { warn: jest.fn(), error: jest.fn() },
  });
  const run = (mark, eventDocId = EVENT_ID) => mark({
    eventDocId, eventId: eventDocId, operatorUid: U_SELF, regDocIds: ["r1"],
    loadOperatorUser: async () => ({ docId: U_SELF }),
  });

  test("兩場接連取消、記點先後顛倒：兩次都算（不套用後續處分規則）", async () => {
    use({
      [`users/${U_SELF}`]: makeUser(),
      [MARK]: pendingMark({ cancelledAt: ago(2 * HOUR) }),
      [`lateCancelMarks/${EVENT_ID_2}_${U_SELF}`]: pendingMark({ cancelledAt: ago(HOUR) }),
    });
    const mark = marker();
    await run(mark, EVENT_ID_2);
    await run(mark, EVENT_ID);
    expect(fake.get(`users/${U_SELF}`).lateCancelTotal).toBe(2);
    expect(fake.get(MARK).state).toBe("done");
  });

  test("待補文件不存在：記 log 後略過", async () => {
    use({ [`users/${U_SELF}`]: makeUser() });
    const warn = jest.fn();
    const mark = lateCancel.createLateCancelMarker({ db: fake.db, FieldValue, Timestamp: FakeTimestamp, logger: { warn, error: jest.fn() } });
    await expect(run(mark)).resolves.toEqual({ status: "skipped" });
    expect(warn).toHaveBeenCalledWith("[lateCancelMark] skipped", { reason: "PENDING_NOT_FOUND" });
    expect(fake.list("lateCancelMarks")).toHaveLength(0);
    expect(fake.get(`users/${U_SELF}`)).not.toHaveProperty("lateCancelLevel");
  });

  test.each([
    ["讀取失敗回 null", async () => null],
    ["找到的會員文件不存在", async () => ({ docId: "gone" })],
  ])("%s：待補不改，留給每週補寫", async (_label, loadOperatorUser) => {
    use({ [MARK]: pendingMark() });
    await marker()({ eventDocId: EVENT_ID, eventId: EVENT_ID, operatorUid: U_SELF, regDocIds: [], loadOperatorUser });
    expect(fake.get(MARK).state).toBe("pending");
  });
});

describe("每週補寫", () => {
  const otherMark = `lateCancelMarks/${EVENT_ID_2}_${U_SELF}`;

  test("期間有較晚的處分：不動會員，改 superseded", async () => {
    const user = makeUser(U_SELF, { lateCancelLevel: "black", lateCancelRecent: [ago(HOUR)], lateCancelTotal: 1, lateCancelUntil: ts(Date.now() + DAY), lateCancelReleaseAt: 3 });
    use({ [`users/${U_SELF}`]: user, [MARK]: pendingMark() });
    await weekly();
    expect(fake.get(MARK).state).toBe("superseded");
    expect(fake.get(`users/${U_SELF}`)).toEqual(user);
  });

  test("期間人工解除：不補回", async () => {
    use({
      [`users/${U_SELF}`]: makeUser(U_SELF, { lateCancelLevel: "red", lateCancelTotal: 3 }),
      [`users/${U_SUPER}`]: makeUser(U_SUPER, { role: "super_admin" }),
      [MARK]: pendingMark(),
    });
    await fn.clearLateCancelRed({ auth: { uid: U_SUPER }, data: { targetUid: U_SELF } });
    expect(fake.get(MARK).state).toBe("voided");
    await weekly();
    expect(fake.get(`users/${U_SELF}`).lateCancelLevel).toBeNull();
    expect(fake.get(`users/${U_SELF}`).lateCancelTotal).toBe(3);
  });

  test("同一會員多筆待補依 cancelledAt 由早到晚補，不互相誤判", async () => {
    // 文件代號順序與時間相反
    const early = Date.now() - 3 * DAY;
    const middle = Date.now() - 2 * DAY;
    const late = Date.now() - DAY;
    use({
      [`users/${U_SELF}`]: makeUser(),
      [MARK]: pendingMark({ cancelledAt: ts(late) }),
      [otherMark]: pendingMark({ cancelledAt: ts(middle) }),
      [`lateCancelMarks/${EVENT_ID_3}_${U_SELF}`]: pendingMark({ cancelledAt: ts(early) }),
    });
    await weekly();
    const user = fake.get(`users/${U_SELF}`);
    expect(user.lateCancelTotal).toBe(3);
    expect(user.lateCancelLevel).toBe("red");
    expect(user.lateCancelRecent.map((t) => t.toMillis())).toEqual([early, middle, late]);
    expect(fake.state.writes.filter((w) => w.path.startsWith("lateCancelMarks/")).map((w) => w.path))
      .toEqual([`lateCancelMarks/${EVENT_ID_3}_${U_SELF}`, otherMark, MARK]);
  });

  test("補寫時黑標已過期：只更新次數，不讓會員重新受限", async () => {
    const cancelledAt = Date.now() - 10 * DAY;
    use({ [`users/${U_SELF}`]: makeUser(U_SELF, { lateCancelTotal: 1 }), [MARK]: pendingMark({ cancelledAt: ts(cancelledAt) }) });
    await weekly();
    const user = fake.get(`users/${U_SELF}`);
    expect(user.lateCancelTotal).toBe(2);
    // 讀取端條件：level black 且 until > now 才算受限
    expect(user.lateCancelUntil.toMillis()).toBe(cancelledAt + 7 * DAY);
    expect(user.lateCancelUntil.toMillis()).toBeLessThan(Date.now());
    // 過期黑標的 releaseAt 不會讓下一次記點把它當成仍生效
    const next = lateCancel.computeLateCancelUserPatch({ userData: user, attendedCount: 0, nowMs: Date.now() });
    expect(next.lateCancelUntilMs).toBeLessThanOrEqual(Date.now() + 7 * DAY);
  });

  test("出席場數以補寫當下起算", async () => {
    use({ [`users/${U_SELF}`]: makeUser(), [MARK]: pendingMark(), [`userAttendanceStats/${U_SELF}`]: { uid: U_SELF, attendedCount: 4 } });
    await weekly();
    expect(fake.get(`users/${U_SELF}`).lateCancelReleaseAt).toBe(7);
  });

  test("10 分鐘內剛取消的略過", async () => {
    use({ [`users/${U_SELF}`]: makeUser(), [MARK]: pendingMark({ cancelledAt: ago(9 * 60000) }) });
    await weekly();
    expect(fake.get(MARK).state).toBe("pending");
    expect(fake.get(`users/${U_SELF}`)).not.toHaveProperty("lateCancelLevel");
  });

  test("舊文件沒有 state 視為已完成，不補", async () => {
    const old = { eventId: EVENT_ID, uid: U_SELF, level: "black" };
    use({ [`users/${U_SELF}`]: makeUser(), [MARK]: old });
    await weekly();
    expect(fake.get(MARK)).toEqual(old);
    expect(fake.get(`users/${U_SELF}`)).not.toHaveProperty("lateCancelLevel");
  });

  test("用既有會員查找語意：文件代號和 uid 不同也補得到", async () => {
    use({ "users/legacy-doc": makeUser(), [MARK]: pendingMark() });
    await weekly();
    expect(fake.get("users/legacy-doc").lateCancelTotal).toBe(1);
  });

  test("會員不存在：改 skipped", async () => {
    use({ [MARK]: pendingMark() });
    await weekly();
    expect(fake.get(MARK).state).toBe("skipped");
  });

  test("單筆出錯留著下次再補、其他照補，log 不含個資", async () => {
    use({
      [`users/${U_SELF}`]: makeUser(),
      [`users/${U_OTHER}`]: makeUser(U_OTHER),
      [MARK]: pendingMark({ cancelledAt: ago(2 * DAY) }),
      [`lateCancelMarks/${EVENT_ID}_${U_OTHER}`]: pendingMark({ uid: U_OTHER }),
    });
    fake.state.beforeTransactionCommit = async () => { throw new Error(`boom ${U_SELF}`); };
    await weekly();
    expect(fake.get(MARK).state).toBe("pending");
    expect(fake.get(`lateCancelMarks/${EVENT_ID}_${U_OTHER}`).state).toBe("done");
    const logs = harness.logs.filter((row) => String(row[1]).startsWith("[lateCancelBackfill]"));
    expect(logs.length).toBeGreaterThan(0);
    expect(JSON.stringify(logs)).not.toContain(U_SELF);
    expect(JSON.stringify(logs)).not.toContain(EVENT_ID);
  });

  test("一次最多 200 筆，超過寫 log", async () => {
    const seed = {};
    for (let i = 0; i < 201; i += 1) {
      seed[`lateCancelMarks/e${String(i).padStart(3, "0")}_x`] = pendingMark({ uid: `missing-${i}` });
    }
    use(seed);
    await weekly();
    const states = fake.list("lateCancelMarks").map((id) => fake.get(`lateCancelMarks/${id}`).state);
    expect(states.filter((s) => s === "skipped")).toHaveLength(200);
    expect(states.filter((s) => s === "pending")).toHaveLength(1);
    expect(harness.logs.some((row) => row[1] === "[lateCancelBackfill] over limit")).toBe(true);
  });

  test("查詢只用 state 一個等號條件並帶上限", async () => {
    use({});
    await weekly();
    expect(fake.state.readLog.filter((r) => r.query === "lateCancelMarks")).toEqual([
      { via: "direct", query: "lateCancelMarks", filters: [{ field: "state", op: "==", value: "pending" }], limit: 201 },
    ]);
  });

  test("補寫出錯不影響出席對帳", async () => {
    use({ [`userAttendanceStats/${U_SELF}`]: { uid: U_SELF } });
    const original = fake.db.collection;
    fake.db.collection = (name) => {
      if (name === "lateCancelMarks") throw new Error("query down");
      return original(name);
    };
    await expect(weekly()).resolves.toBeUndefined();
    expect(fake.has(`userAttendanceStatsQueue/${U_SELF}`)).toBe(true);
  });

  test("出席對帳出錯時補寫照跑，出席的錯誤照常拋出", async () => {
    use({ [`users/${U_SELF}`]: makeUser(), [MARK]: pendingMark() }, {
      collectionGroup: () => { throw new Error("attendance down"); },
    });
    await expect(weekly()).rejects.toThrow("attendance down");
    expect(fake.get(MARK).state).toBe("done");
  });
});

describe("人工解除把待補作廢", () => {
  const superUser = { [`users/${U_SUPER}`]: makeUser(U_SUPER, { role: "super_admin" }) };
  const clear = (targetUid) => fn.clearLateCancelRed({ auth: { uid: U_SUPER }, data: { targetUid } });

  test("文件代號和 uid 不同：兩個都查，全部改 voided；別人與已完成的不動", async () => {
    use({
      ...superUser,
      "users/legacy-doc": makeUser(U_SELF, { lateCancelLevel: "black" }),
      [MARK]: pendingMark(),
      [`lateCancelMarks/${EVENT_ID_2}_legacy-doc`]: pendingMark({ uid: "legacy-doc" }),
      [`lateCancelMarks/${EVENT_ID_3}_${U_SELF}`]: pendingMark({ state: "done" }),
      [`lateCancelMarks/${EVENT_ID}_${U_OTHER}`]: pendingMark({ uid: U_OTHER }),
    });
    await clear("legacy-doc");
    expect(fake.get(MARK).state).toBe("voided");
    expect(fake.get(`lateCancelMarks/${EVENT_ID_2}_legacy-doc`).state).toBe("voided");
    expect(fake.get(`lateCancelMarks/${EVENT_ID_3}_${U_SELF}`).state).toBe("done");
    expect(fake.get(`lateCancelMarks/${EVENT_ID}_${U_OTHER}`).state).toBe("pending");
  });

  test("文件代號和 uid 相同只查一次，查詢在寫入之前且是交易內讀取", async () => {
    use({ ...superUser, [`users/${U_SELF}`]: makeUser(U_SELF, { lateCancelLevel: "red" }), [MARK]: pendingMark() });
    await clear(U_SELF);
    const queries = fake.state.readLog.filter((r) => r.query === "lateCancelMarks");
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatchObject({
      via: "tx",
      filters: [{ field: "uid", op: "==", value: U_SELF }, { field: "state", op: "==", value: "pending" }],
    });
    expect(fake.get(MARK).state).toBe("voided");
  });

  test("會員沒有紅黑標：維持冪等回應、不寫入，待補不動", async () => {
    use({ ...superUser, [`users/${U_SELF}`]: makeUser(), [MARK]: pendingMark() });
    const writes = fake.state.writes.length;
    await expect(clear(U_SELF)).resolves.toEqual({ ok: true });
    expect(fake.state.writes.length).toBe(writes);
    expect(fake.get(MARK).state).toBe("pending");
  });
});

describe("接線", () => {
  test("週對帳的補寫由 index.js 以依賴注入傳入既有會員查找", () => {
    const source = fs.readFileSync(path.join(__dirname, "../../functions/index.js"), "utf8");
    expect(source).toMatch(/createLateCancelBackfill\(\{[^}]*findUserDoc: findUserDocByUidOrLineUserId/);
    expect(source).toMatch(/createUserAttendanceStatsExports\(\{[^}]*backfillLateCancelMarks/);
  });
});
