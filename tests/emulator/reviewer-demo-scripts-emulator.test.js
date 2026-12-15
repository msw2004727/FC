"use strict";

/**
 * 審查帳號示範活動腳本模擬器測試。
 *
 * 執行方式：
 * npx firebase emulators:exec --only firestore --project demo-reviewer-demo "npx jest --runInBand tests/emulator/reviewer-demo-scripts-emulator.test.js"
 *
 * 只能在 Firestore Emulator 內執行（沒有 FIRESTORE_EMULATOR_HOST 或 project 不是 demo- 開頭就 throw，不 skip）。
 */

const path = require("path");

const FUNCTIONS_DIR = path.resolve(__dirname, "..", "..", "functions");
const fromFunctions = (id) => require(require.resolve(id, { paths: [FUNCTIONS_DIR] }));
const { initializeApp, deleteApp } = fromFunctions("firebase-admin/app");
const { getFirestore, FieldValue, Timestamp, FieldPath } = fromFunctions("firebase-admin/firestore");

const HOST = require("../../functions/qa-test-mode-core").REVIEWER_DEMO_HOST_UID;
const { REVIEWER_DEMO_EVENT_PATH } = require("../../functions/reviewer-demo-event");

const provision = require("../../scripts/reviewer-login/provision");
const provisionDemo = require("../../scripts/reviewer-login/provision-demo-event");
const rollDemo = require("../../scripts/reviewer-login/roll-demo-event");
const resetDemo = require("../../scripts/reviewer-login/reset-demo-event");
const teardownDemo = require("../../scripts/reviewer-login/teardown-demo-event");
const teardownAccount = require("../../scripts/reviewer-login/teardown-reviewer-account");

const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || "";
const PROJECT_ID = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "demo-reviewer-demo";
const REVIEWER_UID = "U" + "0".repeat(28) + "0091";
const DAY_MS = 86400000;

const W = { mode: "emulator", projectId: PROJECT_ID, write: true };
const DRY = { ...W, write: false };

jest.setTimeout(60000);

let app;
let db;

function fakeAuth(existing = []) {
  const set = new Set(existing);
  return {
    async getUser(uid) {
      if (set.has(uid)) return { uid };
      const err = new Error("no user");
      err.code = "auth/user-not-found";
      throw err;
    },
  };
}

function fakeAuthWithDelete(existing = []) {
  const set = new Set(existing);
  return {
    deleted: [],
    async getUser(uid) {
      if (set.has(uid)) return { uid };
      const err = new Error("no user");
      err.code = "auth/user-not-found";
      throw err;
    },
    async deleteUser(uid) {
      if (!set.has(uid)) {
        const e = new Error("no user");
        e.code = "auth/user-not-found";
        throw e;
      }
      set.delete(uid);
      this.deleted.push(uid);
    },
  };
}

function makeLog() {
  const logs = [];
  return {
    logs,
    log: (...args) => logs.push(args.map(String).join(" ")),
  };
}

async function clearAll() {
  for (const name of [
    "events",
    "users",
    "reviewerLogin",
    "userAttendanceStats",
    "userAttendanceStatsQueue",
    "reviewerLoginThrottle",
    "changeWatchByDay",
  ]) {
    await db.recursiveDelete(db.collection(name));
  }
}

async function seedChildren(eventPath) {
  const eventRef = db.doc(eventPath);
  await eventRef.collection("registrations").doc("r1").set({ status: "confirmed" });
  await eventRef.collection("registrations").doc("r2").set({ status: "cancelled" });
  await eventRef.collection("registrations").doc("r3").set({ status: "removed" });

  await eventRef.collection("registrationLocks").doc("l1").set({
    status: "active",
    registrationDocId: "r1",
  });
  await eventRef.collection("registrationLocks").doc("l2").set({
    status: "active",
    registrationDocId: "r2",
  });
  await eventRef.collection("registrationLocks").doc("l3").set({
    status: "released",
    registrationDocId: "r1",
  });

  await eventRef.collection("activityRecords").doc("a1").set({ status: "registered" });
  await eventRef.collection("activityRecords").doc("a2").set({ status: "cancelled" });

  const c1 = eventRef.collection("comments").doc("c1");
  await c1.set({ text: "comment" });
  await c1.collection("likes").doc("u1").set({ uid: "u1" });
  const p1 = c1.collection("replies").doc("p1");
  await p1.set({ text: "reply" });
  await p1.collection("likes").doc("u2").set({ uid: "u2" });
}

async function seedOtherEvent() {
  const otherRef = db.doc("events/other-event");
  await otherRef.set({ reviewerDemo: false, privateEvent: true, viewCount: 7 });
  await seedChildren("events/other-event");
}

function docPath(eventPath, childPath) {
  return eventPath + "/" + childPath;
}

beforeAll(() => {
  if (!EMULATOR_HOST) throw new Error("缺少 FIRESTORE_EMULATOR_HOST，請在 Firestore Emulator 內執行");
  if (!PROJECT_ID.startsWith("demo-")) throw new Error("project 必須是 demo- 開頭");
  app = initializeApp({ projectId: PROJECT_ID }, "reviewer-demo-scripts-emulator");
  db = getFirestore(app);
});

describe("teardown-reviewer-account", () => {
  async function seedBaseline() {
    await db.doc("reviewerLogin/config").set({
      enabled: false,
      accounts: {
        reviewer: { uid: REVIEWER_UID, enabled: true },
      },
    });
    await db.doc("users/" + REVIEWER_UID).set({
      uid: REVIEWER_UID,
      role: "reviewer",
      displayName: "Demo Reviewer",
    });
    await db.doc("reviewerLoginThrottle/daily_reviewer_20261214").set({ count: 1 });
    await db.doc("reviewerLoginThrottle/daily_reviewer_20261215").set({ count: 1 });
    await db.doc("reviewerLoginThrottle/ip_abc").set({ count: 1 });
    await db.doc("reviewerLoginThrottle/global").set({ count: 1 });
    await db.doc("reviewerLoginThrottle/daily_other_20261214").set({ count: 1 });
    // Opus 審後補：名稱以 reviewer_ 開頭的其他帳號不得被一起刪
    await db.doc("reviewerLoginThrottle/daily_reviewer_x_20261214").set({ count: 1 });
    await db.doc("changeWatchByDay/20261214/changeWatchEntries/w1").set({
      documentId: REVIEWER_UID,
    });
  }

  beforeEach(async () => {
    await clearAll();
    await seedBaseline();
  });

  test("DRY-RUN 回 planned 且不刪", async () => {
    const auth = fakeAuthWithDelete([REVIEWER_UID]);
    const { logs, log } = makeLog();
    const result = await teardownAccount.run({ db, auth, FieldPath, target: DRY, log });
    expect(result.action).toBe("planned");
    expect(result.counts).toEqual({ config: 1, user: 1, throttle: 2, authUser: 1 });
    expect((await db.doc("reviewerLogin/config").get()).exists).toBe(true);
    expect((await db.doc("users/" + REVIEWER_UID).get()).exists).toBe(true);
    expect((await db.doc("reviewerLoginThrottle/daily_reviewer_20261214").get()).exists).toBe(true);
    expect((await db.doc("reviewerLoginThrottle/daily_reviewer_20261215").get()).exists).toBe(true);
    expect(auth.deleted).toEqual([]);
    const output = logs.join("\n");
    expect(output).toContain("範圍上限：");
    expect(output).toContain("rollback：");
    expect(output).toContain("DRY-RUN：未寫入");
    expect(output).toContain("changeWatchEntries");
    expect(result.residuals).toContain("changeWatchEntries:1");
  });

  test("WRITE 刪 config、users、兩筆每日限流、Auth", async () => {
    const auth = fakeAuthWithDelete([REVIEWER_UID]);
    const result = await teardownAccount.run({ db, auth, FieldPath, target: W, log: () => {} });
    expect(result.action).toBe("deleted");
    expect(result.counts).toEqual({ config: 1, user: 1, throttle: 2, authUser: 1 });
    expect((await db.doc("reviewerLogin/config").get()).exists).toBe(false);
    expect((await db.doc("users/" + REVIEWER_UID).get()).exists).toBe(false);
    expect((await db.doc("reviewerLoginThrottle/daily_reviewer_20261214").get()).exists).toBe(false);
    expect((await db.doc("reviewerLoginThrottle/daily_reviewer_20261215").get()).exists).toBe(false);
    expect((await db.doc("reviewerLoginThrottle/ip_abc").get()).exists).toBe(true);
    expect((await db.doc("reviewerLoginThrottle/global").get()).exists).toBe(true);
    expect((await db.doc("reviewerLoginThrottle/daily_other_20261214").get()).exists).toBe(true);
    expect((await db.doc("reviewerLoginThrottle/daily_reviewer_x_20261214").get()).exists).toBe(true);
    expect((await db.doc("changeWatchByDay/20261214/changeWatchEntries/w1").get()).exists).toBe(true);
    expect(auth.deleted).toEqual([REVIEWER_UID]);

    const result2 = await teardownAccount.run({ db, auth, FieldPath, target: W, log: () => {} });
    expect(result2.counts).toEqual({ config: 0, user: 0, throttle: 0, authUser: 0 });
  });

  test("config enabled: true 拒絕", async () => {
    await db.doc("reviewerLogin/config").set({
      enabled: true,
      accounts: { reviewer: { uid: REVIEWER_UID, enabled: true } },
    });
    const auth = fakeAuthWithDelete([REVIEWER_UID]);
    await expect(teardownAccount.run({ db, auth, FieldPath, target: W, log: () => {} }))
      .rejects.toThrow(/revoke\.js/);
    expect((await db.doc("reviewerLogin/config").get()).exists).toBe(true);
    expect((await db.doc("users/" + REVIEWER_UID).get()).exists).toBe(true);
    expect(auth.deleted).toEqual([]);
  });

  test("示範活動存在時拒絕", async () => {
    await provisionDemo.run({ db, auth: fakeAuth(), FieldValue, target: W, log: () => {} });
    const auth = fakeAuthWithDelete([REVIEWER_UID]);
    await expect(teardownAccount.run({ db, auth, FieldPath, target: W, log: () => {} }))
      .rejects.toThrow(/teardown-demo-event/);
    expect((await db.doc("users/" + REVIEWER_UID).get()).exists).toBe(true);
    expect(auth.deleted).toEqual([]);
  });

  test("示範主辦有 users 文件時拒絕", async () => {
    await db.doc("users/" + HOST).set({ uid: HOST });
    const auth = fakeAuthWithDelete([REVIEWER_UID]);
    await expect(teardownAccount.run({ db, auth, FieldPath, target: W, log: () => {} }))
      .rejects.toThrow(/示範主辦不得/);
    expect((await db.doc("users/" + REVIEWER_UID).get()).exists).toBe(true);
    expect(auth.deleted).toEqual([]);
  });

  test("users 不是審查帳號時拒絕", async () => {
    await db.doc("users/" + REVIEWER_UID).set({ uid: REVIEWER_UID, role: "user" });
    const auth = fakeAuthWithDelete([REVIEWER_UID]);
    await expect(teardownAccount.run({ db, auth, FieldPath, target: W, log: () => {} }))
      .rejects.toThrow(/不是審查帳號/);
    expect((await db.doc("reviewerLogin/config").get()).exists).toBe(true);
    expect(auth.deleted).toEqual([]);
  });
});

afterAll(async () => {
  if (app) await deleteApp(app);
});

beforeEach(async () => {
  await clearAll();
});

describe("provision-demo-event", () => {
  test("DRY 不寫、W 建立、再跑不重寫，且不建立示範主辦", async () => {
    const dry = makeLog();
    const dryRes = await provisionDemo.run({
      db,
      auth: fakeAuth(),
      FieldValue,
      target: DRY,
      log: dry.log,
    });
    expect(dryRes.action).toBe("planned");
    expect((await db.doc(REVIEWER_DEMO_EVENT_PATH).get()).exists).toBe(false);
    const dryText = dry.logs.join("\n");
    expect(dryText).toContain("範圍上限：");
    expect(dryText).toContain("rollback：");
    expect(dryText).toContain("DRY-RUN：未寫入");

    const now = Date.now();
    const res = await provisionDemo.run({
      db,
      auth: fakeAuth(),
      FieldValue,
      target: W,
      log: makeLog().log,
    });
    expect(res.action).toBe("created");
    const snap = await db.doc(REVIEWER_DEMO_EVENT_PATH).get();
    expect(snap.exists).toBe(true);
    const data = snap.data();
    expect(data.creatorUid).toBe(HOST);
    expect(data.privateEvent).toBe(true);
    expect(data.reviewerDemo).toBe(true);
    expect(data.startTimestamp).toBeInstanceOf(Timestamp);
    const ms = data.startTimestamp.toMillis();
    expect(ms).toBeGreaterThan(now + 360 * DAY_MS);
    expect(ms).toBeLessThan(now + 370 * DAY_MS);

    const again = await provisionDemo.run({
      db,
      auth: fakeAuth(),
      FieldValue,
      target: W,
      log: makeLog().log,
    });
    expect(again.action).toBe("unchanged");
    expect((await db.doc("users/" + HOST).get()).exists).toBe(false);
    await expect(fakeAuth().getUser(HOST)).rejects.toThrow();
  });

  test("示範主辦 users 文件存在就拒絕", async () => {
    await db.doc("users/" + HOST).set({ uid: HOST });
    await expect(provisionDemo.run({
      db,
      auth: fakeAuth(),
      FieldValue,
      target: W,
      log: makeLog().log,
    })).rejects.toThrow();
    expect((await db.doc(REVIEWER_DEMO_EVENT_PATH).get()).exists).toBe(false);
  });

  test("示範主辦 Auth 使用者存在就拒絕", async () => {
    await expect(provisionDemo.run({
      db,
      auth: fakeAuth([HOST]),
      FieldValue,
      target: W,
      log: makeLog().log,
    })).rejects.toThrow();
    expect((await db.doc(REVIEWER_DEMO_EVENT_PATH).get()).exists).toBe(false);
  });

  test("config 把示範主辦設成審查帳號就拒絕", async () => {
    await db.doc("reviewerLogin/config").set({
      enabled: false,
      accounts: { demo: { uid: HOST } },
    });
    await expect(provisionDemo.run({
      db,
      auth: fakeAuth(),
      FieldValue,
      target: W,
      log: makeLog().log,
    })).rejects.toThrow("reviewerLogin/config");
    expect((await db.doc(REVIEWER_DEMO_EVENT_PATH).get()).exists).toBe(false);
  });
});

describe("provision（審查帳號 users）", () => {
  test("不存在時建立並含三欄", async () => {
    const res = await provision.run({
      db,
      auth: fakeAuth(),
      FieldValue,
      target: W,
      log: makeLog().log,
    });
    expect(res.action).toBe("created");
    const snap = await db.doc("users/" + REVIEWER_UID).get();
    expect(snap.exists).toBe(true);
    const data = snap.data();
    expect(data.role).toBe("reviewer");
    expect(data.gender).toBe("男");
    expect(data.birthday).toBe("1990/01/01");
    expect(data.region).toBe("台北市");
  });

  test("已存在但缺三欄時只補欄，其他欄不變", async () => {
    await db.doc("users/" + REVIEWER_UID).set({
      uid: REVIEWER_UID,
      role: "reviewer",
      displayName: "Demo Reviewer",
    });
    const res = await provision.run({
      db,
      auth: fakeAuth(),
      FieldValue,
      target: W,
      log: makeLog().log,
    });
    expect(res.action).toBe("patched");
    const data = (await db.doc("users/" + REVIEWER_UID).get()).data();
    expect(data.gender).toBe("男");
    expect(data.birthday).toBe("1990/01/01");
    expect(data.region).toBe("台北市");
    expect(data.displayName).toBe("Demo Reviewer");
  });

  test("三欄已齊時不重寫", async () => {
    await db.doc("users/" + REVIEWER_UID).set({
      uid: REVIEWER_UID,
      role: "reviewer",
      displayName: "Demo Reviewer",
      gender: "男",
      birthday: "1990/01/01",
      region: "台北市",
    });
    const res = await provision.run({
      db,
      auth: fakeAuth(),
      FieldValue,
      target: W,
      log: makeLog().log,
    });
    expect(res.action).toBe("unchanged");
    expect(res.patch).toEqual({});
  });

  test("config 含示範主辦 uid 時拒絕", async () => {
    await db.doc("reviewerLogin/config").set({
      enabled: false,
      accounts: { demo: { uid: HOST } },
    });
    await expect(provision.run({
      db,
      auth: fakeAuth(),
      FieldValue,
      target: W,
      log: makeLog().log,
    })).rejects.toThrow("reviewerLogin/config");
  });
});

describe("roll-demo-event", () => {
  test("DRY 不改，W 改三欄且 title、creatorUid 不變", async () => {
    await provisionDemo.run({
      db,
      auth: fakeAuth(),
      FieldValue,
      target: W,
      log: makeLog().log,
    });
    const oldDate = "2000/01/01 10:00~12:00";
    await db.doc(REVIEWER_DEMO_EVENT_PATH).update({
      date: oldDate,
      startTimestamp: Timestamp.fromMillis(0),
      endTimestamp: Timestamp.fromMillis(1),
    });

    const nowMs = Date.parse("2026-12-14T02:00:00Z");
    await rollDemo.run({
      db,
      auth: fakeAuth(),
      FieldValue,
      target: DRY,
      nowMs,
      log: makeLog().log,
    });
    let data = (await db.doc(REVIEWER_DEMO_EVENT_PATH).get()).data();
    expect(data.date).toBe(oldDate);
    expect(data.startTimestamp.toMillis()).toBe(0);

    const beforeTitle = data.title;
    const beforeCreator = data.creatorUid;
    const res = await rollDemo.run({
      db,
      auth: fakeAuth(),
      FieldValue,
      target: W,
      nowMs,
      log: makeLog().log,
    });
    expect(res.action).toBe("rolled");
    data = (await db.doc(REVIEWER_DEMO_EVENT_PATH).get()).data();
    expect(data.date).toBe("2027/12/14 10:00~12:00");
    expect(data.startTimestamp.toDate().toISOString()).toBe("2027-12-14T02:00:00.000Z");
    expect(data.endTimestamp.toDate().toISOString()).toBe("2027-12-14T04:00:00.000Z");
    expect(data.title).toBe(beforeTitle);
    expect(data.creatorUid).toBe(beforeCreator);
    expect(data.creatorUid).toBe(HOST);
  });
});

describe("reset-demo-event", () => {
  test("拒絕非示範活動 id、DRY 計數、W 刪除並保留 r1 與 other-event", async () => {
    await provisionDemo.run({
      db,
      auth: fakeAuth(),
      FieldValue,
      target: W,
      log: makeLog().log,
    });
    await seedChildren(REVIEWER_DEMO_EVENT_PATH);
    await db.doc(REVIEWER_DEMO_EVENT_PATH).update({ viewCount: 7 });
    await seedOtherEvent();

    for (const bad of ["other-event", "rv-demo-event-0002", " rv-demo-event-0001"]) {
      await expect(resetDemo.run({
        db,
        auth: fakeAuth(),
        FieldValue,
        target: W,
        extras: { eventId: bad },
        log: makeLog().log,
      })).rejects.toThrow();
      expect((await db.doc(docPath(REVIEWER_DEMO_EVENT_PATH, "registrations/r2")).get()).exists).toBe(true);
      expect((await db.doc(docPath(REVIEWER_DEMO_EVENT_PATH, "comments/c1")).get()).exists).toBe(true);
      expect((await db.doc(REVIEWER_DEMO_EVENT_PATH).get()).data().viewCount).toBe(7);
      expect((await db.doc(docPath("events/other-event", "comments/c1")).get()).exists).toBe(true);
    }

    const dry = await resetDemo.run({
      db,
      auth: fakeAuth(),
      FieldValue,
      target: DRY,
      extras: { eventId: "rv-demo-event-0001" },
      log: makeLog().log,
    });
    expect(dry.action).toBe("planned");
    expect(dry.counts).toEqual({
      registrations: 2,
      registrationLocks: 2,
      activityRecords: 1,
      comments: 1,
      replies: 1,
      likes: 2,
    });
    expect((await db.doc(docPath(REVIEWER_DEMO_EVENT_PATH, "registrations/r2")).get()).exists).toBe(true);
    expect((await db.doc(docPath(REVIEWER_DEMO_EVENT_PATH, "comments/c1")).get()).exists).toBe(true);
    expect((await db.doc(REVIEWER_DEMO_EVENT_PATH).get()).data().viewCount).toBe(7);

    const res = await resetDemo.run({
      db,
      auth: fakeAuth(),
      FieldValue,
      target: W,
      extras: { eventId: "rv-demo-event-0001" },
      log: makeLog().log,
    });
    expect(res.action).toBe("reset");
    expect(res.counts).toEqual(dry.counts);

    expect((await db.doc(docPath(REVIEWER_DEMO_EVENT_PATH, "registrations/r1")).get()).exists).toBe(true);
    expect((await db.doc(docPath(REVIEWER_DEMO_EVENT_PATH, "registrationLocks/l1")).get()).exists).toBe(true);
    expect((await db.doc(docPath(REVIEWER_DEMO_EVENT_PATH, "activityRecords/a1")).get()).exists).toBe(true);

    for (const gone of [
      "registrations/r2",
      "registrations/r3",
      "registrationLocks/l2",
      "registrationLocks/l3",
      "activityRecords/a2",
      "comments/c1",
      "comments/c1/likes/u1",
      "comments/c1/replies/p1",
      "comments/c1/replies/p1/likes/u2",
    ]) {
      expect((await db.doc(docPath(REVIEWER_DEMO_EVENT_PATH, gone)).get()).exists).toBe(false);
    }
    expect((await db.doc(REVIEWER_DEMO_EVENT_PATH).get()).data().viewCount).toBe(0);

    for (const kept of [
      "registrations/r1",
      "registrations/r2",
      "registrations/r3",
      "registrationLocks/l1",
      "registrationLocks/l2",
      "registrationLocks/l3",
      "activityRecords/a1",
      "activityRecords/a2",
      "comments/c1",
      "comments/c1/likes/u1",
      "comments/c1/replies/p1",
      "comments/c1/replies/p1/likes/u2",
    ]) {
      expect((await db.doc(docPath("events/other-event", kept)).get()).exists).toBe(true);
    }
  });
});

describe("teardown-demo-event", () => {
  test("config enabled=true 時拒絕", async () => {
    await provisionDemo.run({
      db,
      auth: fakeAuth(),
      FieldValue,
      target: W,
      log: makeLog().log,
    });
    await db.doc("reviewerLogin/config").set({ enabled: true });
    await expect(teardownDemo.run({
      db,
      auth: fakeAuth(),
      FieldValue,
      target: W,
      extras: { stage: "event" },
      log: makeLog().log,
    })).rejects.toThrow("revoke.js");
    expect((await db.doc(REVIEWER_DEMO_EVENT_PATH).get()).exists).toBe(true);
  });

  test("stats 在活動還在時拒絕；event 階段刪除；stats 階段刪兩筆統計", async () => {
    await provisionDemo.run({
      db,
      auth: fakeAuth(),
      FieldValue,
      target: W,
      log: makeLog().log,
    });
    await seedChildren(REVIEWER_DEMO_EVENT_PATH);
    await seedOtherEvent();
    await db.doc("reviewerLogin/config").set({ enabled: false });

    await expect(teardownDemo.run({
      db,
      auth: fakeAuth(),
      FieldValue,
      target: W,
      extras: { stage: "stats" },
      log: makeLog().log,
    })).rejects.toThrow("示範活動仍存在");

    const eventLog = makeLog();
    const eventRes = await teardownDemo.run({
      db,
      auth: fakeAuth(),
      FieldValue,
      target: W,
      extras: { stage: "event" },
      log: eventLog.log,
    });
    expect(eventRes.action).toBe("deleted");
    expect((await db.doc(REVIEWER_DEMO_EVENT_PATH).get()).exists).toBe(false);
    expect((await db.doc(docPath(REVIEWER_DEMO_EVENT_PATH, "registrations/r1")).get()).exists).toBe(false);
    expect((await db.doc(docPath(REVIEWER_DEMO_EVENT_PATH, "comments/c1")).get()).exists).toBe(false);
    expect(eventLog.logs.join("\n")).toContain("等觸發器跑完");

    for (const kept of [
      "registrations/r1",
      "comments/c1",
      "comments/c1/replies/p1/likes/u2",
    ]) {
      expect((await db.doc(docPath("events/other-event", kept)).get()).exists).toBe(true);
    }

    await db.doc("userAttendanceStats/" + REVIEWER_UID).set({ uid: REVIEWER_UID });
    await db.doc("userAttendanceStatsQueue/" + REVIEWER_UID).set({ uid: REVIEWER_UID });
    const statsLog = makeLog();
    const statsRes = await teardownDemo.run({
      db,
      auth: fakeAuth(),
      FieldValue,
      target: W,
      extras: { stage: "stats" },
      log: statsLog.log,
    });
    expect(statsRes.action).toBe("deleted");
    expect(statsRes.deleted).toEqual(expect.arrayContaining([
      "userAttendanceStats/" + REVIEWER_UID,
      "userAttendanceStatsQueue/" + REVIEWER_UID,
    ]));
    expect((await db.doc("userAttendanceStats/" + REVIEWER_UID).get()).exists).toBe(false);
    expect((await db.doc("userAttendanceStatsQueue/" + REVIEWER_UID).get()).exists).toBe(false);
    expect(statsLog.logs.join("\n")).toContain("_regDedupe");
  });

  test("有 attendanceRecords 時 stage event 拒絕且什麼都不刪", async () => {
    await provisionDemo.run({
      db,
      auth: fakeAuth(),
      FieldValue,
      target: W,
      log: makeLog().log,
    });
    await seedChildren(REVIEWER_DEMO_EVENT_PATH);
    await db.doc(docPath(REVIEWER_DEMO_EVENT_PATH, "attendanceRecords/att1")).set({ uid: "u1" });

    await expect(teardownDemo.run({
      db,
      auth: fakeAuth(),
      FieldValue,
      target: W,
      extras: { stage: "event" },
      log: makeLog().log,
    })).rejects.toThrow("attendanceRecords");
    expect((await db.doc(REVIEWER_DEMO_EVENT_PATH).get()).exists).toBe(true);
    expect((await db.doc(docPath(REVIEWER_DEMO_EVENT_PATH, "registrations/r1")).get()).exists).toBe(true);
    expect((await db.doc(docPath(REVIEWER_DEMO_EVENT_PATH, "attendanceRecords/att1")).get()).exists).toBe(true);
  });

  // Opus 審後補：未知子集合有文件時停下，不留孤兒
  test("有未知子集合時 stage event 拒絕且什麼都不刪", async () => {
    await provisionDemo.run({ db, auth: fakeAuth(), FieldValue, target: W, log: makeLog().log });
    await seedChildren(REVIEWER_DEMO_EVENT_PATH);
    await db.doc(docPath(REVIEWER_DEMO_EVENT_PATH, "mystery/m1")).set({ any: true });
    await expect(teardownDemo.run({
      db, auth: fakeAuth(), FieldValue, target: W, extras: { stage: "event" }, log: makeLog().log,
    })).rejects.toThrow("未知子集合 mystery");
    expect((await db.doc(REVIEWER_DEMO_EVENT_PATH).get()).exists).toBe(true);
    expect((await db.doc(docPath(REVIEWER_DEMO_EVENT_PATH, "registrations/r1")).get()).exists).toBe(true);
  });

  test("users/HOST 存在時拒絕", async () => {
    await db.doc("users/" + HOST).set({ uid: HOST });
    await expect(teardownDemo.run({
      db,
      auth: fakeAuth(),
      FieldValue,
      target: W,
      extras: { stage: "event" },
      log: makeLog().log,
    })).rejects.toThrow("示範主辦不得");
  });
});
