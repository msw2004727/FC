"use strict";

// 舊頂層集合（registrations／attendanceRecords／activityRecords 根集合）去識別處理函式（顧問 §3.1808 第 1 題 (b)）
const crypto = require("crypto");
const {
  createFakeFirestore,
  FieldValue,
  FieldPath,
} = require("./account-deletion-fake-db");
const { DELETED_USER_DISPLAY_NAME } = require("../../functions/account-deletion-deidentify");
const {
  createDeidentifyEventHandler,
  isWritePathInLegacyScope,
} = require("../../functions/account-deletion-deidentify-handlers");

const hashFn = (value) => crypto.createHash("sha256").update(value, "utf8").digest("hex");
const seed = "seed_TEST_legacyh_000000000000000001";
const uid = "Udeleted0000000000000000000000001";
const other = "Uother0000000000000000000000000001";
const DATE = "2026/11/25 19:00~21:00";
const NOW = Date.UTC(2026, 11, 20);

function makeHandler(db) {
  return createDeidentifyEventHandler({ db, FieldValue, FieldPath, now: () => NOW, hashFn });
}

function makeCtx(locationId, scanCursor) {
  return {
    uid,
    caseId: "case_legacy_1",
    seed,
    step: "deidentify",
    locationId,
    entry: null,
    scanCursor: scanCursor === undefined ? null : scanCursor,
    limits: { maxReads: 300, maxWrites: 400 },
    deadlineMs: NOW + 120000,
  };
}

async function runUntilDone(handle, locationId, maxRounds = 10) {
  const rounds = [];
  let scanCursor = null;
  for (let i = 0; i < maxRounds; i += 1) {
    const result = await handle(makeCtx(locationId, scanCursor));
    rounds.push(result);
    if (result.done) return rounds;
    scanCursor = result.scanCursor;
  }
  return rounds;
}

function scene() {
  return {
    // 同一場活動：子集合（新）與頂層（舊）各一份
    "events/eDoc": {
      id: "evt_pub_1", date: DATE, status: "ended", creatorUid: other,
      participantsWithUid: [], participants: [], waitlistWithUid: [], waitlistNames: [],
    },
    "events/eDoc/registrations/sr1": { eventId: "evt_pub_1", userId: uid, userName: "本人", status: "confirmed" },
    "events/eDoc/attendanceRecords/sa1": { eventId: "evt_pub_1", uid, userName: "本人", type: "checkin" },
    "events/eDoc/activityRecords/sc1": { eventId: "evt_pub_1", uid, status: "confirmed" },
    "registrations/lr1": {
      eventId: "evt_pub_1", userId: uid, userName: "本人", status: "confirmed", promotionOrder: 1,
      participantType: "self", registeredAt: "2025-03-01T10:00:00Z",
    },
    "registrations/lr2": {
      eventId: "evt_pub_1", userId: uid, participantType: "companion", companionName: "同行者", status: "confirmed",
    },
    "registrations/lr-other": { eventId: "evt_pub_1", userId: other, userName: "別人", status: "confirmed" },
    "attendanceRecords/la1": {
      eventId: "evt_pub_1", uid, userName: "本人", type: "checkin", note: "遲到", status: "present",
      createdAt: "2025-03-01T11:00:00Z",
    },
    "attendanceRecords/la-removed": { eventId: "evt_pub_1", uid: other, userName: "別人", removedByUid: uid, type: "checkin" },
    "activityRecords/lc1": { eventId: "evt_pub_1", uid, status: "confirmed", eventName: "舊活動" },
    "activityRecords/lc-old-event": { eventId: "evt_pub_2", uid, status: "cancelled" },
  };
}

describe("舊頂層集合去識別處理函式", () => {
  test("三個集合：只換身分欄位、與子集合同人同場同一匿名值、他人不動", async () => {
    const initial = scene();
    const db = createFakeFirestore(initial);
    const handle = makeHandler(db);
    for (const loc of [
      "main.registrations.closed",
      "main.attendance-records",
      "main.attendance-records.removed-by",
      "main.activity-records",
    ]) {
      const rounds = await runUntilDone(handle, loc);
      expect(rounds[rounds.length - 1].done).toBe(true);
    }
    const dump = db.dump();
    const E = dump["events/eDoc/registrations/sr1"].userId;
    expect(E.startsWith("anon_")).toBe(true);

    expect(dump["registrations/lr1"]).toEqual({
      ...initial["registrations/lr1"], userId: E, userName: DELETED_USER_DISPLAY_NAME,
    });
    expect(dump["registrations/lr2"].userId).toBe(E);
    expect(dump["registrations/lr2"].companionName).toBe(DELETED_USER_DISPLAY_NAME);
    expect(dump["registrations/lr2"].companionId.startsWith("anon_")).toBe(true);
    expect(dump["attendanceRecords/la1"]).toEqual({
      ...initial["attendanceRecords/la1"], uid: E, userName: DELETED_USER_DISPLAY_NAME, note: "",
    });
    expect(dump["attendanceRecords/la-removed"]).toEqual({ ...initial["attendanceRecords/la-removed"], removedByUid: E });
    expect(dump["activityRecords/lc1"]).toEqual({ ...initial["activityRecords/lc1"], uid: E });
    expect(dump["events/eDoc/attendanceRecords/sa1"].uid).toBe(E);
    expect(dump["events/eDoc/activityRecords/sc1"].uid).toBe(E);

    // 不同場活動：不同匿名值
    const E2 = dump["activityRecords/lc-old-event"].uid;
    expect(E2.startsWith("anon_")).toBe(true);
    expect(E2).not.toBe(E);

    expect(dump["registrations/lr-other"]).toEqual(initial["registrations/lr-other"]);

    // 殘留確認：所有位置都查不到本人
    expect(JSON.stringify(dump).includes(uid)).toBe(false);
  });

  test("冪等：重跑零寫入、資料不變、殘留確認通過", async () => {
    const db = createFakeFirestore(scene());
    const handle = makeHandler(db);
    const locs = ["main.registrations.closed", "main.attendance-records", "main.attendance-records.removed-by", "main.activity-records"];
    for (const loc of locs) await runUntilDone(handle, loc);
    const before = db.dump();
    for (const loc of locs) {
      const rounds = await runUntilDone(handle, loc);
      expect(rounds).toHaveLength(1);
      expect(rounds[0]).toMatchObject({ done: true, writes: 0 });
    }
    expect(db.dump()).toEqual(before);
  });

  test.each([
    ["缺 eventId", undefined],
    ["含斜線", "evt/1"],
    ["空字串", ""],
  ])("eventId 不合法（%s）：丟 deidentify_legacy_event_id、零寫入", async (_name, eventId) => {
    const data = { userId: uid, userName: "本人", status: "confirmed" };
    if (eventId !== undefined) data.eventId = eventId;
    const db = createFakeFirestore({ "registrations/bad1": data });
    const before = db.dump();
    await expect(makeHandler(db)(makeCtx("main.registrations.closed")))
      .rejects.toMatchObject({ code: "deidentify_legacy_event_id" });
    expect(db.dump()).toEqual(before);
  });

  test("寫入路徑邊界：isWritePathInLegacyScope 只准頂層三集合的該份文件", () => {
    expect(isWritePathInLegacyScope("registrations/r1", "registrations/r1")).toBe(true);
    expect(isWritePathInLegacyScope("attendanceRecords/a1", "attendanceRecords/a1")).toBe(true);
    expect(isWritePathInLegacyScope("activityRecords/c1", "activityRecords/c1")).toBe(true);
    expect(isWritePathInLegacyScope("registrations/r2", "registrations/r1")).toBe(false);
    expect(isWritePathInLegacyScope("users/u1", "users/u1")).toBe(false);
    expect(isWritePathInLegacyScope("events/e1/registrations/r1", "events/e1/registrations/r1")).toBe(false);
    expect(isWritePathInLegacyScope("registrations/", "registrations/")).toBe(false);
    expect(isWritePathInLegacyScope(null, "registrations/r1")).toBe(false);
  });

  test("純函式回傳範圍外寫入：零寫入、轉需人工 deidentify_path_out_of_scope", async () => {
    let handle;
    let db;
    jest.isolateModules(() => {
      const actual = jest.requireActual("../../functions/account-deletion-deidentify");
      jest.doMock("../../functions/account-deletion-deidentify", () => ({
        ...actual,
        buildLegacyRecordDeidentifyWrite: (input) => {
          const built = actual.buildLegacyRecordDeidentifyWrite(input);
          return { ...built, writes: built.writes.map((w) => ({ ...w, path: "users/" + other })) };
        },
      }));
      const isolated = require("../../functions/account-deletion-deidentify-handlers");
      db = createFakeFirestore({ "activityRecords/c1": { eventId: "evt_pub_1", uid, status: "confirmed" }, [`users/${other}`]: { name: "x" } });
      handle = isolated.createDeidentifyEventHandler({ db, FieldValue, FieldPath, now: () => NOW, hashFn });
    });
    jest.dontMock("../../functions/account-deletion-deidentify");
    const before = db.dump();
    await expect(handle(makeCtx("main.activity-records")))
      .rejects.toMatchObject({ code: "deidentify_path_out_of_scope" });
    expect(db.dump()).toEqual(before);
  });

  test("讀寫上限：單人 226 份頂層文件在 2 輪內處理完，每輪讀 ≤300、寫 ≤400", async () => {
    const initial = {};
    for (let i = 0; i < 226; i += 1) {
      initial[`attendanceRecords/la${String(i).padStart(3, "0")}`] = {
        eventId: `evt_${i % 40}`, uid, userName: "本人", type: "checkin",
      };
    }
    const db = createFakeFirestore(initial);
    const rounds = await runUntilDone(makeHandler(db), "main.attendance-records");
    expect(rounds.length).toBeLessThanOrEqual(2);
    expect(rounds[rounds.length - 1].done).toBe(true);
    for (const r of rounds) {
      expect(r.reads).toBeLessThanOrEqual(300);
      expect(r.writes).toBeLessThanOrEqual(400);
    }
    expect(JSON.stringify(db.dump()).includes(uid)).toBe(false);
  });

  test("頂層與子集合混在同一位置（頂層排在 events/ 前）：分輪後全部完成", async () => {
    const initial = {};
    for (let i = 0; i < 150; i += 1) {
      initial[`activityRecords/lc${String(i).padStart(3, "0")}`] = { eventId: `evt_${i}`, uid, status: "confirmed" };
    }
    for (let i = 0; i < 5; i += 1) {
      initial[`events/e${i}`] = {
        id: `evt_${i}`, date: DATE, status: "ended", creatorUid: other,
        participantsWithUid: [], participants: [], waitlistWithUid: [], waitlistNames: [],
      };
      initial[`events/e${i}/activityRecords/c${i}`] = { eventId: `evt_${i}`, uid, status: "confirmed" };
    }
    const db = createFakeFirestore(initial);
    const rounds = await runUntilDone(makeHandler(db), "main.activity-records");
    expect(rounds[rounds.length - 1].done).toBe(true);
    for (const r of rounds) expect(r.reads).toBeLessThanOrEqual(300);
    const dump = db.dump();
    expect(JSON.stringify(dump).includes(uid)).toBe(false);
    for (let i = 0; i < 5; i += 1) {
      expect(dump[`events/e${i}/activityRecords/c${i}`].uid)
        .toBe(dump[`activityRecords/lc${String(i).padStart(3, "0")}`].uid);
    }
  });

  test("R-STAT 讀取端：統計輸入載入只取子集合（R-REG-014），頂層去識別前後統計輸入一字不變", async () => {
    const { loadUserAttendanceStatsInput } = require("../../functions/user-attendance-stats");
    const db = createFakeFirestore(scene());
    const handle = makeHandler(db);

    // 去識別前：本人的統計輸入不含任何頂層文件
    const inputBefore = await loadUserAttendanceStatsInput({ db, uid });
    expect(inputBefore.registrations.map((r) => r._docId)).toEqual(["sr1"]);
    expect(inputBefore.attendanceRecords.map((r) => r._docId)).toEqual(["sa1"]);
    expect(inputBefore.activityRecords.map((r) => r._docId)).toEqual(["sc1"]);

    for (const loc of ["main.registrations.closed", "main.attendance-records", "main.attendance-records.removed-by", "main.activity-records"]) {
      await runUntilDone(handle, loc);
    }
    const E = db.dump()["events/eDoc/registrations/sr1"].userId;
    const inputAfter = await loadUserAttendanceStatsInput({ db, uid: E });
    const strip = (list) => list.map(({ _docId, eventId, status }) => ({ _docId, eventId, status }));
    expect(strip(inputAfter.registrations)).toEqual(strip(inputBefore.registrations));
    expect(strip(inputAfter.attendanceRecords)).toEqual(strip(inputBefore.attendanceRecords));
    expect(strip(inputAfter.activityRecords)).toEqual(strip(inputBefore.activityRecords));
  });
});
