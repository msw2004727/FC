"use strict";

const crypto = require("crypto");

const {
  DELETE_FIELD,
  DEIDENTIFY_STATUS,
  POST_END_GRACE_MS,
  IN_PROGRESS_MANUAL_MS,
  buildEventDeidentifyWrites,
  eventEndMillis,
} = require("../../functions/account-deletion-deidentify");
const {
  computeEventCountedCheckoutFlag,
} = require("../../functions/noshow-v2-core");
const {
  loadFunctionsIndex,
} = require("./registration-callable-harness");

const { exports: fnExports } = loadFunctionsIndex({
  exposeInternals: ["rebuildOccupancy", "promoteWaitlistForAvailableSeats"],
});
const { rebuildOccupancy, promoteWaitlistForAvailableSeats } =
  fnExports.__internals;

const hashFn = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");
const seed = "seed_TEST_fixed_000000000001";
const seedOther = "seed_TEST_other_000000000002";
const uid = "Udeleted0000000000000000000000001";
const otherA = "Uother0000000000000000000000000001";
const otherB = "Uother0000000000000000000000000002";

const DATE = "2026/11/25 19:00~21:00";
const BEFORE_START_NOW = Date.UTC(2026, 10, 20, 0, 0);
const IN_PROGRESS_NOW = Date.UTC(2026, 10, 25, 11, 30);
const GRACE_NOW = Date.UTC(2026, 10, 25, 14, 0);
const OVERDUE_NOW = Date.UTC(2026, 11, 10, 0, 0);

const IDENTITY_KEYS = new Set([
  "userId",
  "uid",
  "ownerUid",
  "userName",
  "name",
  "identitySnapshot",
  "companionId",
  "companionName",
  "displayBadges",
  "requestId",
  "courseStudentName",
  "courseStudentId",
  "courseStudentDocId",
  "linkedAttendanceKey",
]);

function deepCopy(value) {
  return JSON.parse(JSON.stringify(value));
}

function applyPatch(obj, patch) {
  for (const [key, value] of Object.entries(patch)) {
    if (value === DELETE_FIELD) delete obj[key];
    else obj[key] = deepCopy(value);
  }
}

function applyWrites(scene, writes) {
  const next = deepCopy(scene);
  for (const write of writes) {
    const parts = write.path.split("/");
    if (parts[0] !== "events") throw new Error(`unexpected path ${write.path}`);
    const docId = parts[1];
    if (parts.length === 2) {
      if (next.event.docId !== docId) throw new Error(`unknown event ${docId}`);
      applyPatch(next.event.data, write.data);
      continue;
    }
    const collection = parts[2];
    const itemId = parts[3];
    const list = next[collection];
    if (!Array.isArray(list)) throw new Error(`unknown collection ${collection}`);
    const item = list.find((entry) => entry.id === itemId);
    if (!item) throw new Error(`unknown item ${collection}/${itemId}`);
    applyPatch(item.data, write.data);
  }
  return next;
}

function eventDoc(status) {
  return {
    docId: "regDoc",
    data: {
      id: "regEvt",
      date: DATE,
      status,
      max: 2,
      current: 2,
      creatorUid: "Uhost00000000000000000000000000001",
      participantsWithUid: [],
      participants: [],
      waitlistWithUid: [],
      waitlistNames: [],
    },
  };
}

function reg(id, data) {
  return { id, data: { eventId: "regEvt", ...data } };
}

function makeScene(status, registrations, extra = {}) {
  return {
    event: eventDoc(status),
    registrations,
    attendanceRecords: extra.attendanceRecords || [],
    activityRecords: extra.activityRecords || [],
  };
}

function callBuild(scene, options = {}) {
  return buildEventDeidentifyWrites({
    uid,
    seed: options.seed || seed,
    hashFn,
    nowMs: options.nowMs == null ? BEFORE_START_NOW : options.nowMs,
    event: scene.event,
    registrations: scene.registrations || [],
    attendanceRecords: scene.attendanceRecords || [],
    activityRecords: scene.activityRecords || [],
  });
}

function toOccRegs(scene) {
  return scene.registrations.map((item) => ({
    ...deepCopy(item.data),
    _docId: item.id,
  }));
}

function occSummary(eventData, regsData) {
  const out = rebuildOccupancy(deepCopy(eventData), deepCopy(regsData));
  return {
    current: out.current,
    realCurrent: out.realCurrent,
    waitlist: out.waitlist,
    status: out.status,
  };
}

function promoteResult(eventData, regsData) {
  return promoteWaitlistForAvailableSeats(
    deepCopy(eventData),
    deepCopy(regsData)
  );
}

function attendanceFlag(eventData, scene) {
  return computeEventCountedCheckoutFlag({
    event: deepCopy(eventData),
    registrations: scene.registrations.map((item) => deepCopy(item.data)),
    attendanceRecords: scene.attendanceRecords.map((item) => deepCopy(item.data)),
  });
}

function testScene1() {
  return makeScene("open", [
    reg("r-a", {
      userId: otherA,
      userName: "A",
      status: "confirmed",
      participantType: "self",
      registeredAt: "2026-11-01T10:00:00.000Z",
    }),
    reg("r-b", {
      userId: otherB,
      userName: "B",
      status: "waitlisted",
      participantType: "self",
      registeredAt: "2026-11-01T10:01:00.000Z",
    }),
    reg("r-course", {
      userId: uid,
      userName: "本人",
      status: "confirmed",
      participantType: "self",
      registeredAt: "2026-11-01T10:02:00.000Z",
      courseStudentId: "stu-1",
      courseStudentName: "本人",
      courseLinkId: "link-1",
      linkedAttendanceKey: "att-1",
    }),
    reg("r-cancelled", {
      userId: uid,
      userName: "本人",
      status: "cancelled",
      participantType: "self",
      registeredAt: "2026-11-01T10:03:00.000Z",
      identitySnapshot: {
        displayName: "本人",
        avatarUrl: "https://example.invalid/a.jpg",
      },
      displayBadges: ["badge"],
    }),
  ]);
}

describe("account-deletion-deidentify registrations（§3.1804）", () => {
  test("1. 未開始：課程 confirmed 與已取消一般報名可去識別，名額與遞補不變", () => {
    const scene = testScene1();
    const beforeOcc = occSummary(scene.event.data, toOccRegs(scene));
    const beforePromote = promoteResult(scene.event.data, toOccRegs(scene));

    const result = callBuild(scene, { nowMs: BEFORE_START_NOW });
    expect(result.status).toBe(DEIDENTIFY_STATUS.READY);
    expect(result.writes).toHaveLength(2);
    const paths = result.writes.map((write) => write.path).sort();
    expect(paths).toEqual([
      "events/regDoc/registrations/r-cancelled",
      "events/regDoc/registrations/r-course",
    ]);

    const next = applyWrites(scene, result.writes);
    for (let i = 0; i < scene.registrations.length; i += 1) {
      const beforeData = scene.registrations[i].data;
      const afterData = next.registrations[i].data;
      const keys = new Set([
        ...Object.keys(beforeData),
        ...Object.keys(afterData),
      ]);
      for (const key of keys) {
        if (
          JSON.stringify(beforeData[key]) !== JSON.stringify(afterData[key])
        ) {
          expect(IDENTITY_KEYS.has(key)).toBe(true);
        }
      }
      expect(afterData.status).toBe(beforeData.status);
    }

    const courseAfter = next.registrations.find(
      (item) => item.id === "r-course"
    ).data;
    expect(courseAfter.userId).not.toBe(uid);
    expect(courseAfter.courseLinkId).toBe("link-1");
    expect(courseAfter.status).toBe("confirmed");

    expect(occSummary(next.event.data, toOccRegs(next))).toEqual(beforeOcc);
    expect(
      JSON.stringify(promoteResult(next.event.data, toOccRegs(next)))
    ).toBe(JSON.stringify(beforePromote));

    // 名額放寬到 3：候補 B 實際遞補，前後遞補結果（含順序）仍相同（Opus 審補強）
    const roomy = { ...scene.event.data, max: 3 };
    const roomyBefore = promoteResult(roomy, toOccRegs(scene));
    expect(roomyBefore.length).toBeGreaterThan(0);
    expect(JSON.stringify(promoteResult({ ...next.event.data, max: 3 }, toOccRegs(next)))).toBe(
      JSON.stringify(roomyBefore)
    );
  });

  test("2. 未開始：本人一般報名 confirmed 仍有效 → BLOCKED", () => {
    const scene = makeScene("open", [
      reg("r-confirmed", {
        userId: uid,
        userName: "本人",
        status: "confirmed",
        participantType: "self",
        registeredAt: "2026-11-01T10:00:00.000Z",
      }),
      reg("r-cancelled", {
        userId: uid,
        userName: "本人",
        status: "cancelled",
        participantType: "self",
        registeredAt: "2026-11-01T10:01:00.000Z",
      }),
    ]);
    const result = callBuild(scene, { nowMs: BEFORE_START_NOW });
    expect(result.status).toBe(DEIDENTIFY_STATUS.BLOCKED);
    expect(result.reason).toBe("active_registration_remaining");
    expect(result.writes).toEqual([]);
  });

  test("3. 未開始：本人課程 activityRecord 不擋，uid 換匿名值", () => {
    const scene = makeScene(
      "open",
      [],
      {
        activityRecords: [
          {
            id: "a1",
            data: {
              eventId: "regEvt",
              uid,
              status: "registered",
              courseStudentId: "stu-act",
              courseStudentName: "本人",
            },
          },
        ],
      }
    );
    const result = callBuild(scene, { nowMs: BEFORE_START_NOW });
    expect(result.status).toBe(DEIDENTIFY_STATUS.READY);
    expect(result.writes).toHaveLength(1);
    expect(result.writes[0].path).toBe("events/regDoc/activityRecords/a1");
    expect(result.writes[0].data.uid).not.toBe(uid);
    expect(result.writes[0].data.uid).toMatch(/^anon_/);
  });

  test("4. 進行中：只寫本人 cancelled，confirmed／attendance／活動文件不寫", () => {
    const scene = makeScene(
      "open",
      [
        reg("r-a", {
          userId: otherA,
          userName: "A",
          status: "confirmed",
          participantType: "self",
          registeredAt: "2026-11-01T10:00:00.000Z",
        }),
        reg("r-cancelled", {
          userId: uid,
          userName: "本人",
          status: "cancelled",
          participantType: "self",
          registeredAt: "2026-11-01T10:01:00.000Z",
        }),
        reg("r-confirmed", {
          userId: uid,
          userName: "本人",
          status: "confirmed",
          participantType: "self",
          registeredAt: "2026-11-01T10:02:00.000Z",
        }),
      ],
      {
        attendanceRecords: [
          { id: "att1", data: { uid, userName: "本人", status: "present" } },
        ],
      }
    );
    scene.event.data.creatorUid = uid;

    const beforeFlag = attendanceFlag(scene.event.data, scene);
    const result = callBuild(scene, { nowMs: IN_PROGRESS_NOW });
    expect(result.status).toBe(DEIDENTIFY_STATUS.WAIT);
    expect(result.reason).toBe("in_progress");
    expect(result.waitUntilMs).toBe(
      eventEndMillis(scene.event.data.date) + POST_END_GRACE_MS
    );
    expect(result.writes).toHaveLength(1);
    expect(result.writes[0].path).toBe(
      "events/regDoc/registrations/r-cancelled"
    );
    expect(result.writes[0].data.status).toBeUndefined();

    const next = applyWrites(scene, result.writes);
    expect(attendanceFlag(next.event.data, next)).toEqual(beforeFlag);
  });

  test("5. 結束後寬限：只寫本人 removed，waitlisted 不寫", () => {
    const scene = makeScene("ended", [
      reg("r-removed", {
        userId: uid,
        userName: "本人",
        status: "removed",
        participantType: "self",
        registeredAt: "2026-11-01T10:00:00.000Z",
      }),
      reg("r-waitlisted", {
        userId: uid,
        userName: "本人",
        status: "waitlisted",
        participantType: "self",
        registeredAt: "2026-11-01T10:01:00.000Z",
      }),
    ]);
    const result = callBuild(scene, { nowMs: GRACE_NOW });
    expect(result.status).toBe(DEIDENTIFY_STATUS.WAIT);
    expect(result.reason).toBe("post_end_grace");
    expect(result.writes).toHaveLength(1);
    expect(result.writes[0].path).toBe(
      "events/regDoc/registrations/r-removed"
    );
  });

  test("6. 進行中逾期：MANUAL 仍帶 cancelled 寫入", () => {
    const scene = makeScene("open", [
      reg("r-cancelled", {
        userId: uid,
        userName: "本人",
        status: "cancelled",
        participantType: "self",
        registeredAt: "2026-11-01T10:00:00.000Z",
      }),
    ]);
    const result = callBuild(scene, { nowMs: OVERDUE_NOW });
    expect(result.status).toBe(DEIDENTIFY_STATUS.MANUAL);
    expect(result.reason).toBe("in_progress_overdue");
    expect(result.writes).toHaveLength(1);
    expect(result.writes[0].path).toBe(
      "events/regDoc/registrations/r-cancelled"
    );
    expect(result.manualAfterMs).toBe(
      eventEndMillis(scene.event.data.date) + IN_PROGRESS_MANUAL_MS
    );
  });

  test("7. 冪等：情境 1、4 套用後重跑寫入為空", () => {
    const scene1 = testScene1();
    const first1 = callBuild(scene1, { nowMs: BEFORE_START_NOW });
    const next1 = applyWrites(scene1, first1.writes);
    const second1 = callBuild(next1, { nowMs: BEFORE_START_NOW });
    expect(second1.writes).toEqual([]);

    const scene4 = makeScene("open", [
      reg("r-cancelled", {
        userId: uid,
        userName: "本人",
        status: "cancelled",
        participantType: "self",
        registeredAt: "2026-11-01T10:00:00.000Z",
      }),
      reg("r-confirmed", {
        userId: uid,
        userName: "本人",
        status: "confirmed",
        participantType: "self",
        registeredAt: "2026-11-01T10:01:00.000Z",
      }),
    ]);
    const first4 = callBuild(scene4, { nowMs: IN_PROGRESS_NOW });
    expect(first4.writes).toHaveLength(1);
    const next4 = applyWrites(scene4, first4.writes);
    const second4 = callBuild(next4, { nowMs: IN_PROGRESS_NOW });
    expect(second4.writes).toEqual([]);
  });

  test("8. 不同 seed 匿名值不同，同案重跑相同", () => {
    const scene = testScene1();
    const first = callBuild(scene, { nowMs: BEFORE_START_NOW });
    const again = callBuild(scene, { nowMs: BEFORE_START_NOW });
    expect(JSON.stringify(again.writes)).toBe(JSON.stringify(first.writes));

    const otherSeed = callBuild(scene, {
      nowMs: BEFORE_START_NOW,
      seed: seedOther,
    });
    const firstCourse = first.writes.find((write) =>
      write.path.includes("r-course")
    );
    const otherCourse = otherSeed.writes.find((write) =>
      write.path.includes("r-course")
    );
    expect(firstCourse.data.userId).not.toBe(otherCourse.data.userId);
  });
});
