"use strict";

/**
 * 新活動通知排程＋站內信摘要模擬器測試。
 *
 * 只能在 Firestore Emulator 內執行（沒有 FIRESTORE_EMULATOR_HOST 或 project 不是 demo- 開頭就 throw，不 skip）。
 */

const path = require("path");

const FUNCTIONS_DIR = path.resolve(__dirname, "..", "..", "functions");
const fromFunctions = (id) => require(require.resolve(id, { paths: [FUNCTIONS_DIR] }));
const { initializeApp, deleteApp } = fromFunctions("firebase-admin/app");
const { getFirestore, FieldValue, Timestamp } = fromFunctions("firebase-admin/firestore");

const config = require("../../functions/web-push-config");
const core = require("../../functions/new-event-notify-core");
const {
  createDispatchNewEventNoticesHandler,
} = require("../../functions/new-event-notify");
const digest = require("../../functions/new-event-inbox-digest");

const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || "";
const PROJECT_ID = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "demo-sport-fav";

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const HOST = "U" + "h".repeat(32);
const U1 = "U" + "1".repeat(32);
const U2 = "U" + "2".repeat(32);
const U3 = "U" + "3".repeat(32);

const FIXED_NOW = Date.UTC(2026, 10, 27, 4, 0);
const FIXED_DAY_KEY = "20261127";

const T_2305 = Date.UTC(2026, 11, 14, 15, 5);
const DAY_START = Date.UTC(2026, 11, 13, 16, 0);
const DAY_KEY = "20261214";

const DIGEST_RUN_TAG = "[newEventInboxDigest] run";

const COLLECTIONS = [
  "events",
  "newEventPending",
  "sportNewEventDaily",
  "users",
  "webPushSubscriptions",
  "webPushQueue",
  "webPushDaily",
  "webPushControl",
];

jest.setTimeout(60000);

let app;
let db;

function makeLogger() {
  const logs = [];
  const logger = {
    info: (tag, fields) => logs.push({ level: "info", tag, fields: fields || {} }),
    warn: (tag, fields) => logs.push({ level: "warn", tag, fields: fields || {} }),
    error: (tag, fields) => logs.push({ level: "error", tag, fields: fields || {} }),
  };
  return { logs, logger };
}

function eventData(id, extra = {}) {
  return {
    creatorUid: HOST,
    sportTag: "football",
    status: "open",
    privateEvent: false,
    teamOnly: false,
    type: "play",
    regionEnabled: true,
    region: "北部",
    cities: ["台北市"],
    startTimestamp: Timestamp.fromMillis(FIXED_NOW + 2 * DAY),
    title: "種子活動標題-不可外洩",
    ...extra,
  };
}

beforeAll(() => {
  if (!EMULATOR_HOST) throw new Error("FIRESTORE_EMULATOR_HOST 未設定：本檔只能在 firebase emulators:exec 內執行");
  if (!PROJECT_ID.startsWith("demo-")) {
    throw new Error("project id 必須是 demo- 開頭，避免連到正式專案：" + PROJECT_ID);
  }
  app = initializeApp({ projectId: PROJECT_ID }, "new-event-digest-emulator-" + Date.now());
  db = getFirestore(app);
});

afterAll(async () => {
  if (app) await deleteApp(app);
});

beforeEach(async () => {
  for (const name of COLLECTIONS) {
    await db.recursiveDelete(db.collection(name));
  }
});

describe("new-event digest × Firestore Emulator", () => {
  test("T-EMU-D1 黑名單命中：讀報名名單子集合的 select 路徑（推播）", async () => {
    await db.collection("events").doc("ce_blk").set(eventData("ce_blk", {
      blockedUids: [U1, U2],
    }));
    await db.collection("events").doc("ce_blk").collection("registrations").doc("r1").set({
      userId: U1,
      status: "cancelled",
      eventId: "ce_blk",
    });
    await db.collection("newEventPending").doc("ce_blk").set({
      eventId: "ce_blk",
      createdAt: Timestamp.fromMillis(FIXED_NOW - 11 * MIN),
      expireAt: new Date(FIXED_NOW + DAY),
    });
    await db.collection("webPushControl").doc("sender").set({ sendEnabled: true, newEventEnabled: true });

    await db.collection("users").doc(U1).set({ favSports: ["football"], region: "台北市" });
    await db.collection("users").doc(U2).set({ favSports: ["football"], region: "台北市" });
    await db.collection("users").doc(U3).set({ favSports: ["football"], region: "台北市" });

    const subs = [
      { id: "s1", uid: U1, n: 1 },
      { id: "s2", uid: U2, n: 2 },
      { id: "s3", uid: U3, n: 3 },
    ];
    for (const { id, uid, n } of subs) {
      await db.collection("webPushSubscriptions").doc(id).set({
        uid,
        vapidKeyId: config.WEB_PUSH_VAPID_KEY_ID,
        endpoint: "https://fcm.googleapis.com/fcm/send/seed-" + n,
      });
    }

    const selSnap = await db.collection("events").doc("ce_blk").collection("registrations")
      .select("userId", "uid", "courseOwnerUids").get();
    expect(selSnap.size).toBe(1);
    expect(Object.keys(selSnap.docs[0].data())).toEqual(["userId"]);

    const { logs, logger } = makeLogger();
    const dispatch = createDispatchNewEventNoticesHandler({
      db,
      FieldValue,
      logger,
      now: () => FIXED_NOW,
    });
    await dispatch({});

    const queueRef = (uid) => db.collection("webPushQueue")
      .doc(core.queueIdOf({ dayKey: FIXED_DAY_KEY, sportTag: "football", uid }));
    expect((await queueRef(U1).get()).exists).toBe(true);
    expect((await queueRef(U2).get()).exists).toBe(false);
    expect((await queueRef(U3).get()).exists).toBe(true);
    expect((await db.collection("webPushQueue").get()).size).toBe(2);
    expect(logs.filter((l) => l.level === "error")).toHaveLength(0);
  });

  test("T-EMU-D2 摘要：events 範圍查詢（實際 where＋orderBy＋limit）與整條寫入", async () => {
    const seed = (id, i, createdAt) => db.collection("events").doc(id).set(eventData(id, {
      creatorUid: "creator_" + id,
      startTimestamp: Timestamp.fromMillis(T_2305 + 2 * DAY + i * HOUR),
      createdAt,
    }));

    await seed("in_a", 0, Timestamp.fromMillis(DAY_START - HOUR));
    await seed("in_b", 1, Timestamp.fromMillis(DAY_START + 23 * HOUR - 1));
    await seed("out_a", 2, Timestamp.fromMillis(DAY_START + 23 * HOUR));
    await seed("out_b", 3, Timestamp.fromMillis(DAY_START - HOUR - 1));

    await db.collection("events").doc("no_created").set(eventData("no_created", {
      creatorUid: "creator_no_created",
      startTimestamp: Timestamp.fromMillis(T_2305 + 2 * DAY + 4 * HOUR),
    }));

    const { fromMs, toMs } = digest.creationWindowOf(T_2305);
    const snap2 = await db.collection("events")
      .where("createdAt", ">=", new Date(fromMs))
      .where("createdAt", "<", new Date(toMs))
      .orderBy("createdAt", "asc")
      .limit(2)
      .get();
    expect(snap2.docs.map((d) => d.id)).toEqual(["in_a", "in_b"]);

    const snap1 = await db.collection("events")
      .where("createdAt", ">=", new Date(fromMs))
      .where("createdAt", "<", new Date(toMs))
      .orderBy("createdAt", "asc")
      .limit(1)
      .get();
    expect(snap1.docs.map((d) => d.id)).toEqual(["in_a"]);

    await db.collection("users").doc(U1).set({ favSports: ["football"], region: "台北市" });
    await db.collection("users").doc(U2).set({
      favSports: ["football"],
      region: "台北市",
      newEventNotify: false,
    });

    const { logs, logger } = makeLogger();
    const handler = digest.createNewEventInboxDigestHandler({
      db,
      FieldValue,
      logger,
      now: () => T_2305,
    });

    await handler({ scheduleTime: new Date(T_2305).toISOString() });

    const inboxId = "ned_" + DAY_KEY;
    const u1Inbox = await db.collection("users").doc(U1).collection("inbox").doc(inboxId).get();
    expect(u1Inbox.exists).toBe(true);
    const bulletLines = String(u1Inbox.data().body || "")
      .split("\n")
      .filter((line) => line.startsWith("・"));
    expect(bulletLines).toHaveLength(2);

    const u2Inbox = await db.collection("users").doc(U2).collection("inbox").doc(inboxId).get();
    expect(u2Inbox.exists).toBe(false);

    const runLogs = logs.filter((l) => l.tag === DIGEST_RUN_TAG);
    expect(runLogs).toHaveLength(1);
    expect(runLogs[0].fields.outcome).toBe("ok");
    expect(runLogs[0].fields.eventsRead).toBe(2);
    expect(runLogs[0].fields.eligibleEvents).toBe(2);
    expect(runLogs[0].fields.written).toBe(1);
    expect(logs.filter((l) => l.level === "error")).toHaveLength(0);

    await handler({ scheduleTime: new Date(T_2305).toISOString() });

    const runLogsAfter = logs.filter((l) => l.tag === DIGEST_RUN_TAG);
    expect(runLogsAfter).toHaveLength(2);
    expect(runLogsAfter[1].fields.written).toBe(0);
    expect(runLogsAfter[1].fields.deduped).toBe(1);
  });

  test("T-EMU-D3 摘要：黑名單命中時讀報名名單（真 SDK）", async () => {
    await db.collection("events").doc("blk").set(eventData("blk", {
      creatorUid: "creator_blk",
      startTimestamp: Timestamp.fromMillis(T_2305 + 2 * DAY),
      createdAt: Timestamp.fromMillis(DAY_START + 9 * HOUR),
      blockedUids: [U1, U2],
    }));
    await db.collection("events").doc("blk").collection("registrations").doc("r1").set({
      userId: U1,
      status: "cancelled",
    });

    await db.collection("users").doc(U1).set({ favSports: ["football"], region: "台北市" });
    await db.collection("users").doc(U2).set({ favSports: ["football"], region: "台北市" });

    const { logs, logger } = makeLogger();
    const handler = digest.createNewEventInboxDigestHandler({
      db,
      FieldValue,
      logger,
      now: () => T_2305,
    });

    await handler({ scheduleTime: new Date(T_2305).toISOString() });

    const inboxId = "ned_" + DAY_KEY;
    expect((await db.collection("users").doc(U1).collection("inbox").doc(inboxId).get()).exists).toBe(true);
    expect((await db.collection("users").doc(U2).collection("inbox").doc(inboxId).get()).exists).toBe(false);

    const runLogs = logs.filter((l) => l.tag === DIGEST_RUN_TAG);
    expect(runLogs).toHaveLength(1);
    expect(runLogs[0].fields.skippedBlocked).toBe(1);
    expect(runLogs[0].fields.registrationsReads).toBe(1);
  });

  async function seedDigestEvent() {
    await db.collection("events").doc("del").set(eventData("del", {
      creatorUid: "creator_del",
      startTimestamp: Timestamp.fromMillis(T_2305 + 2 * DAY),
      createdAt: Timestamp.fromMillis(DAY_START + 9 * HOUR),
    }));
  }

  async function runDigest() {
    const { logs, logger } = makeLogger();
    const handler = digest.createNewEventInboxDigestHandler({ db, FieldValue, logger, now: () => T_2305 });
    await handler({ scheduleTime: new Date(T_2305).toISOString() });
    return logs.filter((l) => l.tag === DIGEST_RUN_TAG);
  }

  test("T-EMU-D4 摘要：刪除帳號執行中的人收不到（§3.1850 A，真 SDK select）", async () => {
    await seedDigestEvent();
    await db.collection("users").doc(U1).set({
      favSports: ["football"], region: "台北市", accountDeletionExecuting: true, accountDeletionPending: true,
    });
    await db.collection("users").doc(U2).set({ favSports: ["football"], region: "台北市" });

    const runLogs = await runDigest();
    const inboxId = "ned_" + DAY_KEY;
    expect((await db.collection("users").doc(U1).collection("inbox").get()).size).toBe(0);
    expect((await db.collection("users").doc(U2).collection("inbox").doc(inboxId).get()).exists).toBe(true);
    expect(runLogs).toHaveLength(1);
    expect(runLogs[0].fields.skippedDeleting).toBe(1);
    expect(runLogs[0].fields.written).toBe(1);
  });

  test("T-EMU-D5 摘要：冷靜期（只有 Pending）照常收到（§3.1850 A）", async () => {
    await seedDigestEvent();
    await db.collection("users").doc(U1).set({
      favSports: ["football"], region: "台北市", accountDeletionPending: true,
    });
    await db.collection("users").doc(U2).set({
      favSports: ["football"], region: "台北市", accountDeletionExecuting: false,
    });

    const runLogs = await runDigest();
    const inboxId = "ned_" + DAY_KEY;
    expect((await db.collection("users").doc(U1).collection("inbox").doc(inboxId).get()).exists).toBe(true);
    expect((await db.collection("users").doc(U2).collection("inbox").doc(inboxId).get()).exists).toBe(true);
    expect(runLogs[0].fields.skippedDeleting).toBe(0);
    expect(runLogs[0].fields.written).toBe(2);
  });
});
