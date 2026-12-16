"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const {
  DELETED_USER_DISPLAY_NAME,
  DELETE_FIELD,
  DEIDENTIFY_STATUS,
  POST_END_GRACE_MS,
  IN_PROGRESS_MANUAL_MS,
  COURSE_RESIDUE_LOCATION_IDS,
  buildEventDeidentifyWrites,
  eventEndMillis,
  canMarkDeletionCompleted,
} = require("../../functions/account-deletion-deidentify");
const { eventStartMillis, computeEventCountedCheckoutFlag } = require("../../functions/noshow-v2-core");
const { computeUserAttendanceStats } = require("../../functions/user-attendance-stats-core");
const { deriveEventScopedAnonymousId } = require("../../functions/account-deletion-plan");

const hashFn = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");
const seed = "seed_TEST_fixed_000000000001";
const uid = "Udeleted0000000000000000000000001";
const other1 = "Uother0000000000000000000000000001";
const other2 = "Uother0000000000000000000000000002";
const other3 = "Uother0000000000000000000000000003";
const other4 = "Uother0000000000000000000000000004";
const hostOther = "Uhost00000000000000000000000000001";
const nowAfterAll = Date.UTC(2026, 11, 10, 0, 0);

function deepCopy(value) {
  return JSON.parse(JSON.stringify(value));
}

function expectedE(publicEventId) {
  return deriveEventScopedAnonymousId({ seed, eventId: publicEventId, hashFn });
}

function expectedCmp(publicEventId, key) {
  const input = `fc-anon-cmp-v1|${seed.length}:${seed}|evt:${publicEventId.length}:${publicEventId}|cmp:${key.length}:${key}`;
  return "anon_" + hashFn(input).slice(0, 32);
}

function expectedCrs(publicEventId, value) {
  const original = String(value);
  const input = `fc-anon-crs-v1|${seed.length}:${seed}|evt:${publicEventId.length}:${publicEventId}|crs:${original.length}:${original}`;
  return "anon_" + hashFn(input).slice(0, 32);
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

function callBuild(scene, options = {}) {
  return buildEventDeidentifyWrites({
    uid,
    seed,
    hashFn,
    nowMs: options.nowMs == null ? nowAfterAll : options.nowMs,
    event: scene.event,
    registrations: scene.registrations || [],
    attendanceRecords: scene.attendanceRecords || [],
    activityRecords: scene.activityRecords || [],
  });
}

function makeFieldScene() {
  const publicId = "fieldEvt";
  const companionKeyA = "cmp-A";
  const companionKeyB = `${uid}_同行乙`;
  return {
    event: {
      docId: "fieldDoc",
      data: {
        id: publicId,
        date: "2026/11/25 19:00~21:00",
        status: "ended",
        creatorUid: uid,
        creator: "建立者",
        creatorName: "建立者",
        contact: "contact@example.com",
        captainUid: uid,
        ownerUid: uid,
        courseEventDetailsUpdatedByUid: uid,
        delegateUids: [uid, "Udelegate00000000000000000000001"],
        delegates: [
          { uid, name: "委託人姓名", role: "lead" },
          { uid: "Udelegate00000000000000000000002", name: "其他委託人" },
        ],
        participantsWithUid: [
          { uid, name: "本人姓名", teamKey: "teamA" },
          { uid: companionKeyA, name: "同行甲", teamKey: "teamB" },
          { uid: companionKeyB, name: "同行乙", teamKey: "teamC" },
          { uid: other1, name: "其他人", teamKey: "teamD" },
        ],
        participants: ["本人姓名", "同行甲", "同行乙", "其他人"],
        waitlistWithUid: [{ uid, name: "候補本人", teamKey: "waitA" }],
        waitlistNames: ["候補本人"],
        notes: "不要改",
        blockedUids: [uid],
        blockedUidsLog: [{ uid, reason: "x" }],
      },
    },
    registrations: [
      {
        id: "r-self",
        data: {
          eventId: publicId,
          userId: uid,
          uid,
          ownerUid: uid,
          userName: "本人姓名",
          name: "本人姓名",
          identitySnapshot: {
            identityId: "identity123",
            displayName: "本人姓名",
            avatarUrl: "https://example.invalid/avatar.jpg",
            extra: "keep",
          },
          displayBadges: ["badgeA"],
          requestId: "req-1",
          courseStudentName: "課程名稱",
          courseStudentId: "stu-1",
          courseStudentDocId: "stuDoc-1",
          linkedAttendanceKey: "att-key-1",
          courseLinkId: "link-1",
          status: "confirmed",
          participantType: "self",
        },
      },
      {
        id: "r-comp1",
        data: {
          eventId: publicId,
          userId: uid,
          participantType: "companion",
          companionId: companionKeyA,
          companionName: "同行甲",
          status: "confirmed",
        },
      },
      {
        id: "r-comp2",
        data: {
          eventId: publicId,
          userId: uid,
          participantType: "companion",
          companionName: "同行乙",
          status: "confirmed",
        },
      },
      {
        id: "r-other",
        data: {
          eventId: publicId,
          userId: other1,
          userName: "其他人",
          courseOwnerUids: ["Uother0000000000000000000000000009", uid],
          status: "confirmed",
        },
      },
    ],
    attendanceRecords: [
      {
        id: "a-self",
        data: {
          eventId: publicId,
          uid,
          userName: "本人姓名",
          type: "checkin",
          status: "active",
          note: "備註",
          courseStudentName: "課程名稱",
          courseStudentId: "stu-1",
          courseStudentDocId: "stuDoc-1",
          linkedAttendanceKey: "att-key-1",
          courseLinkId: "link-1",
        },
      },
      {
        id: "a-comp1",
        data: {
          eventId: publicId,
          uid,
          participantType: "companion",
          companionId: companionKeyA,
          companionName: "同行甲",
          type: "checkin",
          status: "active",
        },
      },
      {
        id: "a-comp2",
        data: {
          eventId: publicId,
          uid,
          participantType: "companion",
          companionName: "同行乙",
          type: "checkout",
          status: "active",
        },
      },
      {
        id: "a-removedBy",
        data: {
          eventId: publicId,
          uid: other1,
          removedByUid: uid,
          type: "checkout",
          status: "removed",
        },
      },
    ],
    activityRecords: [
      {
        id: "act-self",
        data: {
          eventId: publicId,
          uid,
          name: "活動標題不要改",
          status: "registered",
          courseStudentName: "課程名稱",
          courseStudentId: "stu-1",
        },
      },
      {
        id: "act-comp1",
        data: {
          eventId: publicId,
          uid,
          participantType: "companion",
          companionId: companionKeyA,
          companionName: "同行甲",
          name: "同行活動標題不要改",
          status: "registered",
        },
      },
      {
        id: "act-comp2",
        data: {
          eventId: publicId,
          uid,
          participantType: "companion",
          companionName: "同行乙",
          name: "同行二活動標題不要改",
          status: "registered",
        },
      },
    ],
  };
}

function walkJsFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules") continue;
      files.push(...walkJsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".js")) {
      files.push(full);
    }
  }
  return files;
}

function flatScene(scene) {
  const event = {
    ...deepCopy(scene.event.data),
    _docId: scene.event.docId,
  };
  return {
    event,
    registrations: (scene.registrations || []).map((item) => deepCopy(item.data)),
    attendanceRecords: (scene.attendanceRecords || []).map((item) => deepCopy(item.data)),
    activityRecords: (scene.activityRecords || []).map((item) => deepCopy(item.data)),
  };
}

function collectStatsInput(scenes) {
  const result = {
    events: [],
    registrations: [],
    attendanceRecords: [],
    activityRecords: [],
  };
  for (const scene of scenes) {
    const flat = flatScene(scene);
    result.events.push(flat.event);
    result.registrations.push(...flat.registrations);
    result.attendanceRecords.push(...flat.attendanceRecords);
    result.activityRecords.push(...flat.activityRecords);
  }
  return result;
}

function computeFlags(input) {
  const flags = new Map();
  for (const event of input.events) {
    const eventId = String(event.id);
    const registrations = input.registrations.filter((record) => String(record.eventId) === eventId);
    const attendanceRecords = input.attendanceRecords.filter((record) => String(record.eventId) === eventId);
    flags.set(
      event._docId,
      computeEventCountedCheckoutFlag({ event, registrations, attendanceRecords }),
    );
  }
  return flags;
}

function makeStatsScenes() {
  const scene1 = {
    event: {
      docId: "evt1doc",
      data: {
        id: "evt1",
        date: "2026/11/25 19:00~21:00",
        status: "ended",
        creatorUid: uid,
        delegateUids: [],
      },
    },
    registrations: [
      { id: "s1-self", data: { eventId: "evt1", userId: uid, userName: "本人", status: "confirmed" } },
      {
        id: "s1-comp1",
        data: {
          eventId: "evt1",
          userId: uid,
          participantType: "companion",
          companionId: "stats-cmp-1",
          companionName: "同行甲",
          status: "confirmed",
        },
      },
      {
        id: "s1-comp2",
        data: {
          eventId: "evt1",
          userId: uid,
          participantType: "companion",
          companionName: "同行乙",
          status: "confirmed",
        },
      },
      { id: "s1-other1", data: { eventId: "evt1", userId: other1, userName: "其他一", status: "confirmed" } },
      { id: "s1-other2", data: { eventId: "evt1", userId: other2, userName: "其他二", status: "confirmed" } },
      { id: "s1-other3", data: { eventId: "evt1", userId: other3, userName: "其他三", status: "confirmed" } },
    ],
    attendanceRecords: [
      { id: "s1-a-self-in", data: { eventId: "evt1", uid, type: "checkin", status: "active" } },
      { id: "s1-a-self-out", data: { eventId: "evt1", uid, type: "checkout", status: "active" } },
      {
        id: "s1-a-comp",
        data: {
          eventId: "evt1",
          uid,
          participantType: "companion",
          companionId: "stats-cmp-1",
          type: "checkin",
          status: "active",
        },
      },
      { id: "s1-a-other1-in", data: { eventId: "evt1", uid: other1, type: "checkin", status: "active" } },
      { id: "s1-a-other1-out", data: { eventId: "evt1", uid: other1, type: "checkout", status: "active" } },
      { id: "s1-a-other2-in", data: { eventId: "evt1", uid: other2, type: "checkin", status: "active" } },
    ],
    activityRecords: [],
  };

  const scene2 = {
    event: {
      docId: "evt2doc",
      data: {
        id: "evt2",
        date: "2026/11/26 19:00~21:00",
        status: "ended",
        creatorUid: uid,
        delegateUids: [],
      },
    },
    registrations: [],
    attendanceRecords: [],
    activityRecords: [],
  };

  const scene3 = {
    event: {
      docId: "evt3doc",
      data: {
        id: "evt3",
        date: "2026/11/27 19:00~21:00",
        status: "ended",
        creatorUid: hostOther,
        delegateUids: [],
      },
    },
    registrations: [
      { id: "s3-self", data: { eventId: "evt3", userId: uid, userName: "本人", status: "confirmed" } },
    ],
    attendanceRecords: [
      { id: "s3-a-in", data: { eventId: "evt3", uid, type: "checkin", status: "active" } },
      { id: "s3-a-out", data: { eventId: "evt3", uid, type: "checkout", status: "active" } },
    ],
    activityRecords: [],
  };

  return [scene1, scene2, scene3];
}

describe("account-deletion-deidentify", () => {
  test("常數與 DELETED_USER_DISPLAY_NAME 只在單一檔案出現一次且不作比較", () => {
    expect(DELETED_USER_DISPLAY_NAME).toBe("已刪除的使用者");
    const functionsDir = path.join(__dirname, "../../functions");
    const files = walkJsFiles(functionsDir);
    const occurrences = [];
    const compareRe = /[=!]==?\s*DELETED_USER_DISPLAY_NAME|DELETED_USER_DISPLAY_NAME\s*[=!]==?/;

    for (const file of files) {
      const content = fs.readFileSync(file, "utf8");
      const count = content.split("已刪除的使用者").length - 1;
      if (count > 0) occurrences.push({ file, count });
      expect(content).not.toMatch(compareRe);
    }

    expect(occurrences).toHaveLength(1);
    expect(path.basename(occurrences[0].file)).toBe("account-deletion-deidentify.js");
    expect(occurrences[0].count).toBe(1);
  });

  test("分類：NOOP、unparsable_date、未開始 BLOCKED（一般與課程優先）", () => {
    const noopScene = {
      event: {
        docId: "noopDoc",
        data: {
          id: "noopPub",
          date: "2026/11/25 19:00~21:00",
          status: "ended",
          creatorUid: "UotherHost000000000000000000001",
          delegateUids: [],
        },
      },
      registrations: [{ id: "r", data: { userId: other1, status: "confirmed", eventId: "noopPub" } }],
      attendanceRecords: [],
      activityRecords: [],
    };
    const noopResult = callBuild(noopScene);
    expect(noopResult.status).toBe(DEIDENTIFY_STATUS.NOOP);
    expect(noopResult.writes).toEqual([]);
    expect(noopResult.reason).toBeNull();

    const badDateScene = {
      event: {
        docId: "badDoc",
        data: {
          id: "badPub",
          date: "not-a-date",
          status: "active",
          creatorUid: uid,
          delegateUids: [],
        },
      },
      registrations: [],
      attendanceRecords: [],
      activityRecords: [],
    };
    const badDateResult = callBuild(badDateScene);
    expect(badDateResult.status).toBe(DEIDENTIFY_STATUS.MANUAL);
    expect(badDateResult.reason).toBe("unparsable_date");
    expect(badDateResult.writes).toEqual([]);

    const futureBase = {
      event: {
        docId: "futureDoc",
        data: {
          id: "futurePub",
          date: "2026/12/20 19:00~21:00",
          status: "active",
          creatorUid: uid,
          delegateUids: [],
        },
      },
      registrations: [{ id: "r", data: { userId: uid, status: "confirmed" } }],
      attendanceRecords: [],
      activityRecords: [],
    };
    const blockedNormal = callBuild(futureBase);
    expect(blockedNormal.status).toBe(DEIDENTIFY_STATUS.BLOCKED);
    expect(blockedNormal.reason).toBe("active_registration_remaining");

    const blockedCourseScene = deepCopy(futureBase);
    blockedCourseScene.registrations[0].data.courseStudentId = "stu-active";
    // §3.1804 第 1 題：未開始的本人課程報名不再擋，只匿名化身分欄位、不寫活動文件
    const courseResult = callBuild(blockedCourseScene);
    expect(courseResult.status).toBe(DEIDENTIFY_STATUS.READY);
    expect(courseResult.writes.map((w) => w.path)).toEqual(["events/futureDoc/registrations/r"]);
    expect(courseResult.writes[0].data.status).toBeUndefined();
  });

  test("分類：未開始 READY 只改已取消報名且不出 events 寫入", () => {
    const scene = {
      event: {
        docId: "partialDoc",
        data: {
          id: "partialPub",
          date: "2026/12/20 19:00~21:00",
          status: "active",
          creatorUid: uid,
          delegateUids: [],
        },
      },
      registrations: [
        { id: "r-cancel", data: { eventId: "partialPub", userId: uid, status: "cancelled" } },
      ],
      attendanceRecords: [
        { id: "a-own", data: { eventId: "partialPub", uid, type: "checkin", status: "active" } },
      ],
      activityRecords: [
        { id: "act-cancel", data: { eventId: "partialPub", uid, status: "cancelled" } },
        { id: "act-other-user", data: { eventId: "partialPub", uid: other1, status: "registered" } },
      ],
    };
    const result = callBuild(scene);
    expect(result.status).toBe(DEIDENTIFY_STATUS.READY);
    expect(result.counts.events).toBe(0);
    expect(result.writes.some((w) => w.path === "events/partialDoc")).toBe(false);
    expect(result.counts.registrations).toBe(1);
    expect(result.counts.attendanceRecords).toBe(1);
    expect(result.counts.activityRecords).toBe(1);
  });

  test("分類：in_progress WAIT、in_progress_overdue MANUAL、post_end_grace WAIT、terminal READY、cancelled 未開始 READY 完整處理", () => {
    const inProgressDate = "2026/12/10 10:00~12:00";
    const inProgressEnd = eventEndMillis(inProgressDate);
    const inProgressScene = {
      event: {
        docId: "ipDoc",
        data: {
          id: "ipPub",
          date: inProgressDate,
          status: "active",
          creatorUid: uid,
          delegateUids: [],
        },
      },
      registrations: [],
      attendanceRecords: [],
      activityRecords: [],
    };
    const ip = callBuild(inProgressScene, { nowMs: Date.UTC(2026, 11, 10, 3, 0) });
    expect(ip.status).toBe(DEIDENTIFY_STATUS.WAIT);
    expect(ip.reason).toBe("in_progress");
    expect(ip.waitUntilMs).toBe(inProgressEnd + POST_END_GRACE_MS);
    expect(ip.manualAfterMs).toBe(inProgressEnd + IN_PROGRESS_MANUAL_MS);

    const pastDate = "2026/11/25 19:00~21:00";
    const pastEnd = eventEndMillis(pastDate);
    const overdueScene = {
      event: {
        docId: "overDoc",
        data: {
          id: "overPub",
          date: pastDate,
          status: "active",
          creatorUid: uid,
          delegateUids: [],
        },
      },
      registrations: [],
      attendanceRecords: [],
      activityRecords: [],
    };
    const overdue = callBuild(overdueScene, { nowMs: pastEnd + IN_PROGRESS_MANUAL_MS });
    expect(overdue.status).toBe(DEIDENTIFY_STATUS.MANUAL);
    expect(overdue.reason).toBe("in_progress_overdue");
    expect(overdue.manualAfterMs).toBe(pastEnd + IN_PROGRESS_MANUAL_MS);

    const graceScene = deepCopy(inProgressScene);
    graceScene.event.data.docId = "graceDoc";
    graceScene.event.data.data = undefined;
    graceScene.event.data.status = "ended";
    const grace = callBuild(graceScene, { nowMs: inProgressEnd + 60 * 60 * 1000 });
    expect(grace.status).toBe(DEIDENTIFY_STATUS.WAIT);
    expect(grace.reason).toBe("post_end_grace");
    expect(grace.waitUntilMs).toBe(inProgressEnd + POST_END_GRACE_MS);
    expect(grace.manualAfterMs).toBe(inProgressEnd + IN_PROGRESS_MANUAL_MS);

    const terminalScene = {
      event: {
        docId: "termDoc",
        data: {
          id: "termPub",
          date: pastDate,
          status: "ended",
          creatorUid: uid,
          delegateUids: [],
        },
      },
      registrations: [],
      attendanceRecords: [],
      activityRecords: [],
    };
    const terminal = callBuild(terminalScene);
    expect(terminal.status).toBe(DEIDENTIFY_STATUS.READY);
    expect(terminal.counts.events).toBe(1);
    expect(terminal.writes.some((w) => w.path === "events/termDoc")).toBe(true);

    const cancelledFutureScene = {
      event: {
        docId: "cancelDoc",
        data: {
          id: "cancelPub",
          date: "2026/12/20 19:00~21:00",
          status: "cancelled",
          creatorUid: uid,
          delegateUids: [],
        },
      },
      registrations: [],
      attendanceRecords: [],
      activityRecords: [],
    };
    const cancelledFuture = callBuild(cancelledFutureScene);
    expect(cancelledFuture.status).toBe(DEIDENTIFY_STATUS.READY);
    expect(cancelledFuture.counts.events).toBe(1);
    expect(cancelledFuture.writes.some((w) => w.path === "events/cancelDoc")).toBe(true);
  });

  test("eventEndMillis 跨午夜與無 ~", () => {
    const crossMidnight = "2026/11/25 23:30~01:00";
    expect(eventEndMillis(crossMidnight) - eventStartMillis(crossMidnight)).toBe(90 * 60 * 1000);
    const noTilde = "2026/11/25 19:00";
    expect(eventEndMillis(noTilde)).toBe(eventStartMillis(noTilde));
    const noTime = "2026/11/25";
    expect(eventEndMillis(noTime)).toBe(eventStartMillis(noTime));
  });

  test("欄位處理：逐欄驗證第三節與同行者一致性", () => {
    const scene = makeFieldScene();
    const publicId = "fieldEvt";
    const E = expectedE(publicId);
    const cmpA = expectedCmp(publicId, "cmp-A");
    const cmpB = expectedCmp(publicId, `${uid}_同行乙`);
    const crsStu1 = expectedCrs(publicId, "stu-1");
    const crsStuDoc1 = expectedCrs(publicId, "stuDoc-1");
    const crsAttKey1 = expectedCrs(publicId, "att-key-1");

    const before = deepCopy(scene);
    const result = callBuild(scene);
    expect(result.status).toBe(DEIDENTIFY_STATUS.READY);
    expect(scene).toEqual(before);

    const applied = applyWrites(scene, result.writes);
    const ev = applied.event.data;

    expect(ev.creatorUid).toBe(E);
    expect(ev.creator).toBe(DELETED_USER_DISPLAY_NAME);
    expect(ev.creatorName).toBe(DELETED_USER_DISPLAY_NAME);
    expect(ev.contact).toBe("");
    expect(ev.captainUid).toBe(E);
    expect(ev.ownerUid).toBe(E);
    expect(ev.courseEventDetailsUpdatedByUid).toBe(E);
    expect(ev.delegateUids).toEqual([E, "Udelegate00000000000000000000001"]);
    expect(ev.delegates[0]).toEqual({ uid: E, name: DELETED_USER_DISPLAY_NAME, role: "lead" });
    expect(ev.delegates[1]).toEqual({ uid: "Udelegate00000000000000000000002", name: "其他委託人" });

    expect(ev.participantsWithUid[0]).toEqual({ uid: E, name: DELETED_USER_DISPLAY_NAME, teamKey: "teamA" });
    expect(ev.participantsWithUid[1]).toEqual({ uid: cmpA, name: DELETED_USER_DISPLAY_NAME, teamKey: "teamB" });
    expect(ev.participantsWithUid[2]).toEqual({ uid: cmpB, name: DELETED_USER_DISPLAY_NAME, teamKey: "teamC" });
    expect(ev.participantsWithUid[3]).toEqual({ uid: other1, name: "其他人", teamKey: "teamD" });
    expect(ev.participants).toEqual([
      DELETED_USER_DISPLAY_NAME,
      DELETED_USER_DISPLAY_NAME,
      DELETED_USER_DISPLAY_NAME,
      "其他人",
    ]);
    expect(ev.waitlistWithUid[0]).toEqual({ uid: E, name: DELETED_USER_DISPLAY_NAME, teamKey: "waitA" });
    expect(ev.waitlistNames).toEqual([DELETED_USER_DISPLAY_NAME]);
    expect(ev.notes).toBe("不要改");
    expect(ev.blockedUids).toEqual([uid]);
    expect(ev.blockedUidsLog).toEqual([{ uid, reason: "x" }]);

    const regSelf = applied.registrations.find((x) => x.id === "r-self").data;
    expect(regSelf.userId).toBe(E);
    expect(regSelf.uid).toBe(E);
    expect(regSelf.ownerUid).toBe(E);
    expect(regSelf.userName).toBe(DELETED_USER_DISPLAY_NAME);
    expect(regSelf.name).toBe(DELETED_USER_DISPLAY_NAME);
    expect(regSelf.identitySnapshot).toEqual({
      identityId: "identity123",
      displayName: DELETED_USER_DISPLAY_NAME,
      extra: "keep",
    });
    expect(Object.prototype.hasOwnProperty.call(regSelf.identitySnapshot, "avatarUrl")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(regSelf, "displayBadges")).toBe(false);
    expect(regSelf.requestId).toBe(E);
    expect(regSelf.courseStudentName).toBe(DELETED_USER_DISPLAY_NAME);
    expect(regSelf.courseStudentId).toBe(crsStu1);
    expect(regSelf.courseStudentDocId).toBe(crsStuDoc1);
    expect(regSelf.linkedAttendanceKey).toBe(crsAttKey1);
    expect(regSelf.courseLinkId).toBe("link-1");
    expect(regSelf.status).toBe("confirmed");

    const regComp1 = applied.registrations.find((x) => x.id === "r-comp1").data;
    expect(regComp1.companionId).toBe(cmpA);
    expect(regComp1.companionName).toBe(DELETED_USER_DISPLAY_NAME);

    const regComp2 = applied.registrations.find((x) => x.id === "r-comp2").data;
    expect(regComp2.companionId).toBe(cmpB);
    expect(regComp2.companionName).toBe(DELETED_USER_DISPLAY_NAME);

    const regOther = applied.registrations.find((x) => x.id === "r-other").data;
    expect(regOther.userId).toBe(other1);
    expect(regOther.courseOwnerUids).toEqual(["Uother0000000000000000000000000009", E]);

    const attSelf = applied.attendanceRecords.find((x) => x.id === "a-self").data;
    expect(attSelf.uid).toBe(E);
    expect(attSelf.userName).toBe(DELETED_USER_DISPLAY_NAME);
    expect(attSelf.note).toBe("");
    expect(attSelf.courseStudentName).toBe(DELETED_USER_DISPLAY_NAME);
    expect(attSelf.courseStudentId).toBe(crsStu1);
    expect(attSelf.courseStudentDocId).toBe(crsStuDoc1);
    expect(attSelf.linkedAttendanceKey).toBe(crsAttKey1);
    expect(attSelf.courseLinkId).toBe("link-1");
    expect(attSelf.type).toBe("checkin");

    const attComp1 = applied.attendanceRecords.find((x) => x.id === "a-comp1").data;
    expect(attComp1.companionId).toBe(cmpA);
    expect(attComp1.companionName).toBe(DELETED_USER_DISPLAY_NAME);
    expect(attComp1.uid).toBe(E);

    const attComp2 = applied.attendanceRecords.find((x) => x.id === "a-comp2").data;
    expect(attComp2.companionId).toBe(cmpB);
    expect(attComp2.companionName).toBe(DELETED_USER_DISPLAY_NAME);

    const attRemovedBy = applied.attendanceRecords.find((x) => x.id === "a-removedBy").data;
    expect(attRemovedBy.removedByUid).toBe(E);
    expect(attRemovedBy.uid).toBe(other1);

    const actSelf = applied.activityRecords.find((x) => x.id === "act-self").data;
    expect(actSelf.uid).toBe(E);
    expect(actSelf.name).toBe("活動標題不要改");
    expect(actSelf.courseStudentName).toBe(DELETED_USER_DISPLAY_NAME);
    expect(actSelf.courseStudentId).toBe(crsStu1);

    const actComp1 = applied.activityRecords.find((x) => x.id === "act-comp1").data;
    expect(actComp1.companionId).toBe(cmpA);
    expect(actComp1.companionName).toBe(DELETED_USER_DISPLAY_NAME);
    expect(actComp1.name).toBe("同行活動標題不要改");

    const actComp2 = applied.activityRecords.find((x) => x.id === "act-comp2").data;
    expect(actComp2.companionId).toBe(cmpB);
    expect(actComp2.companionName).toBe(DELETED_USER_DISPLAY_NAME);
    expect(actComp2.name).toBe("同行二活動標題不要改");

    const regSelfWrite = result.writes.find((w) => w.path === "events/fieldDoc/registrations/r-self");
    expect(regSelfWrite.data.displayBadges).toBe(DELETE_FIELD);

    expect(cmpA).not.toBe(cmpB);
    expect(attComp1.companionId).toBe(regComp1.companionId);
    expect(actComp1.companionId).toBe(regComp1.companionId);
    expect(ev.participantsWithUid[1].uid).toBe(regComp1.companionId);
    expect(attComp2.companionId).toBe(regComp2.companionId);
    expect(actComp2.companionId).toBe(regComp2.companionId);
    expect(ev.participantsWithUid[2].uid).toBe(regComp2.companionId);
  });

  test("同行者：兩位不同 CMP，且名單長度與不同 uid 數不變", () => {
    const scene = makeFieldScene();
    const publicId = "fieldEvt";
    const before = deepCopy(scene);
    const result = callBuild(scene);
    const applied = applyWrites(scene, result.writes);

    const cmpA = applied.registrations.find((x) => x.id === "r-comp1").data.companionId;
    const cmpB = applied.registrations.find((x) => x.id === "r-comp2").data.companionId;
    expect(cmpA).not.toBe(cmpB);

    const beforeArr = before.event.data.participantsWithUid;
    const afterArr = applied.event.data.participantsWithUid;
    expect(afterArr.length).toBe(beforeArr.length);
    expect(new Set(afterArr.map((x) => x.uid)).size).toBe(new Set(beforeArr.map((x) => x.uid)).size);
    expect(applied.event.data.participants.length).toBe(before.event.data.participants.length);
    expect(applied.event.data.waitlistWithUid.length).toBe(before.event.data.waitlistWithUid.length);
    expect(applied.event.data.waitlistNames.length).toBe(before.event.data.waitlistNames.length);
    expect(new Set(applied.event.data.waitlistWithUid.map((x) => x.uid)).size)
      .toBe(new Set(before.event.data.waitlistWithUid.map((x) => x.uid)).size);
  });

  test("roster_snapshot_misaligned", () => {
    const scene = makeFieldScene();
    scene.event.data.participants = ["本人姓名", "同行甲", "同行乙"];
    const result = callBuild(scene);
    expect(result.status).toBe(DEIDENTIFY_STATUS.MANUAL);
    expect(result.reason).toBe("roster_snapshot_misaligned");
    expect(result.writes).toEqual([]);
  });

  test("不改輸入、同輸入執行兩次相同、換場次 id 匿名值不同", () => {
    const scene = makeFieldScene();
    const snapshot = deepCopy(scene);
    const first = callBuild(scene);
    expect(scene).toEqual(snapshot);
    const second = callBuild(scene);
    expect(second).toEqual(first);

    const otherScene = deepCopy(scene);
    otherScene.event.docId = "fieldDoc2";
    otherScene.event.data.id = "fieldEvt2";
    const third = callBuild(otherScene);
    const firstEventWrite = first.writes.find((w) => w.path === "events/fieldDoc");
    const thirdEventWrite = third.writes.find((w) => w.path === "events/fieldDoc2");
    expect(firstEventWrite.data.creatorUid).not.toBe(thirdEventWrite.data.creatorUid);
  });

  test("統計不變：其他參加者完整結果相等，本人逐場數字相等", () => {
    const scenes = makeStatsScenes();
    const results = scenes.map((scene) => callBuild(scene));
    expect(results.map((r) => r.status)).toEqual([
      DEIDENTIFY_STATUS.READY,
      DEIDENTIFY_STATUS.READY,
      DEIDENTIFY_STATUS.READY,
    ]);

    const beforeInput = collectStatsInput(scenes);
    const afterScenes = scenes.map((scene, index) => applyWrites(scene, results[index].writes));
    const afterInput = collectStatsInput(afterScenes);

    const flagsBefore = computeFlags(beforeInput);
    const flagsAfter = computeFlags(afterInput);

    for (const event of beforeInput.events) {
      expect(flagsAfter.get(event._docId)).toBe(flagsBefore.get(event._docId));
    }
    // Opus 審：確認比對不是空的（有計入場次、有放鴿子），避免全 0 時恆等成立。
    expect(flagsBefore.get("evt1doc")).toBe(true);
    expect(flagsBefore.get("evt3doc")).toBe(true);
    const other3Before = computeUserAttendanceStats({
      uid: other3, ...beforeInput, attendanceFlags: flagsBefore,
    });
    expect(other3Before.countedNoShowCount).toBeGreaterThan(0);

    for (const otherUid of [other1, other2, other3]) {
      const before = computeUserAttendanceStats({
        uid: otherUid,
        events: beforeInput.events,
        registrations: beforeInput.registrations,
        activityRecords: beforeInput.activityRecords,
        attendanceRecords: beforeInput.attendanceRecords,
        attendanceFlags: flagsBefore,
      });
      const after = computeUserAttendanceStats({
        uid: otherUid,
        events: afterInput.events,
        registrations: afterInput.registrations,
        activityRecords: afterInput.activityRecords,
        attendanceRecords: afterInput.attendanceRecords,
        attendanceFlags: flagsAfter,
      });
      expect(after).toEqual(before);
    }

    const numericFields = [
      "expectedCount",
      "attendedCount",
      "completedCount",
      "countedCount",
      "countedCompletedCount",
      "countedIncompleteCount",
      "countedNoShowCount",
    ];

    for (let i = 0; i < scenes.length; i += 1) {
      const beforeSingle = collectStatsInput([scenes[i]]);
      const afterSingle = collectStatsInput([afterScenes[i]]);
      const beforeFlags = computeFlags(beforeSingle);
      const afterFlags = computeFlags(afterSingle);
      const publicId = scenes[i].event.data.id;
      const eventAnon = expectedE(publicId);

      const beforeStats = computeUserAttendanceStats({
        uid,
        events: beforeSingle.events,
        registrations: beforeSingle.registrations,
        activityRecords: beforeSingle.activityRecords,
        attendanceRecords: beforeSingle.attendanceRecords,
        attendanceFlags: beforeFlags,
      });
      const afterStats = computeUserAttendanceStats({
        uid: eventAnon,
        events: afterSingle.events,
        registrations: afterSingle.registrations,
        activityRecords: afterSingle.activityRecords,
        attendanceRecords: afterSingle.attendanceRecords,
        attendanceFlags: afterFlags,
      });

      for (const field of numericFields) {
        expect(afterStats[field]).toBe(beforeStats[field]);
      }
    }
  });

  test("canMarkDeletionCompleted", () => {
    const zeros = {};
    for (const id of COURSE_RESIDUE_LOCATION_IDS) zeros[id] = 0;
    expect(canMarkDeletionCompleted({ residueCounts: zeros })).toEqual({ ok: true, remaining: [] });

    const one = { ...zeros, "main.attendance-records": 1 };
    expect(canMarkDeletionCompleted({ residueCounts: one })).toEqual({
      ok: false,
      remaining: ["main.attendance-records"],
    });

    const missing = { ...zeros };
    delete missing["main.teams.students"];
    expect(canMarkDeletionCompleted({ residueCounts: missing })).toEqual({
      ok: false,
      remaining: ["main.teams.students"],
    });
  });

  test("COURSE_RESIDUE_LOCATION_IDS 與 account-deletion-locations.json 逐列核對", () => {
    const locationsPath = path.join(__dirname, "../../functions/account-deletion-locations.json");
    const json = JSON.parse(fs.readFileSync(locationsPath, "utf8"));
    const entries = json.entries;
    const entryIds = new Set(entries.map((entry) => entry.id));

    for (const id of COURSE_RESIDUE_LOCATION_IDS) {
      expect(entryIds.has(id)).toBe(true);
    }

    const riskRe = /course|student|enroll|eduAttendance|edu-attendance|edu-course|rosterSnapshots|roster-snapshots|sessionEventLinks|session-event|management/i;
    const riskyEntries = entries.filter((entry) => {
      const joined = `${entry.id || ""} ${entry.path || ""}`;
      return riskRe.test(joined) && entry.action !== "none";
    });
    for (const entry of riskyEntries) {
      expect(COURSE_RESIDUE_LOCATION_IDS).toContain(entry.id);
    }
  });
});

describe("classifyEventTiming（已結束判定單一出處，§3.1792 Q1(a)／Q13(a)）", () => {
  const { classifyEventTiming, EVENT_TIMING } = require("../../functions/account-deletion-deidentify");
  const date = "2026/12/10 10:00~12:00";
  const start = eventStartMillis(date);
  const HOUR = 60 * 60 * 1000;

  test("五種階段與 W6 原判定一致", () => {
    expect(classifyEventTiming({ status: "open", date: "亂寫" }, start).phase).toBe(EVENT_TIMING.UNPARSABLE);
    expect(classifyEventTiming({ status: "open", date }, start - 1).phase).toBe(EVENT_TIMING.BEFORE_START);
    expect(classifyEventTiming({ status: "open", date }, start).phase).toBe(EVENT_TIMING.IN_PROGRESS);
    expect(classifyEventTiming({ status: "open", date }, start + 30 * 24 * HOUR).phase).toBe(EVENT_TIMING.IN_PROGRESS);
    expect(classifyEventTiming({ status: "ended", date }, start + 2 * HOUR).phase).toBe(EVENT_TIMING.POST_END_GRACE);
    expect(classifyEventTiming({ status: "ended", date }, start + 8 * HOUR).phase).toBe(EVENT_TIMING.ENDED);
    expect(classifyEventTiming({ status: "cancelled", date }, start - 1).phase).toBe(EVENT_TIMING.ENDED);
    expect(classifyEventTiming({ status: "ended", date: "亂寫" }, start).phase).toBe(EVENT_TIMING.ENDED);
    expect(classifyEventTiming(null, start).phase).toBe(EVENT_TIMING.UNPARSABLE);
    expect(Object.isFrozen(EVENT_TIMING)).toBe(true);
  });

  test("W7-5d 舊友誼賽（kind tournament）：ended 旗標或最後比賽日過 24 小時為 ended，其餘 in_progress；不帶 options 行為不變", () => {
    const T = { kind: "tournament" };
    const day = Date.UTC(2026, 11, 10);
    expect(classifyEventTiming({ ended: true }, day, T)).toEqual({ phase: EVENT_TIMING.ENDED, start: null, end: null, terminal: true });
    expect(classifyEventTiming({ ended: false }, day, T).phase).toBe(EVENT_TIMING.IN_PROGRESS);
    expect(classifyEventTiming({}, day, T).phase).toBe(EVENT_TIMING.IN_PROGRESS);
    expect(classifyEventTiming(null, day, T).phase).toBe(EVENT_TIMING.IN_PROGRESS);
    const dates = { ended: false, matchDates: ["2026-12-01", "2026-12-09"] };
    expect(classifyEventTiming(dates, Date.UTC(2026, 11, 10) - 1, T).phase).toBe(EVENT_TIMING.IN_PROGRESS);
    expect(classifyEventTiming(dates, Date.UTC(2026, 11, 10) + 1, T).phase).toBe(EVENT_TIMING.ENDED);
    expect(classifyEventTiming({ matchDates: ["亂寫"] }, day, T).phase).toBe(EVENT_TIMING.IN_PROGRESS);
    // 不帶 options：ended 旗標不影響活動判定
    expect(classifyEventTiming({ ended: true, status: "open", date }, start).phase).toBe(EVENT_TIMING.IN_PROGRESS);
    expect(classifyEventTiming({ ended: true }, start, {}).phase).toBe(EVENT_TIMING.UNPARSABLE);
  });
});
