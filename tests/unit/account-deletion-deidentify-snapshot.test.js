"use strict";

// 3a W7（第十棒）前置：buildEventDeidentifyWrites 對「未開始／進行中／結束後寬限／已結束」各情境的行為快照
// （顧問 §3.1804 第 1、2 題要改報名去識別，屬 R-REG／R-STAT 鎖定域：先拍快照單獨 commit，改動後以快照差異證明只動到預期情境）。
// 只呼叫既有純函式，不改任何產品碼。

const crypto = require("crypto");
const { buildEventDeidentifyWrites } = require("../../functions/account-deletion-deidentify");

const hashFn = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");
const seed = "seed_TEST_snapshot_00000000001";
const uid = "Udeleted0000000000000000000000001";
const other = "Uother0000000000000000000000000001";

const BEFORE_START_NOW = Date.UTC(2026, 10, 20, 0, 0); // 活動前
const IN_PROGRESS_NOW = Date.UTC(2026, 10, 25, 11, 30); // 19:00~21:00（台北）進行中
const GRACE_NOW = Date.UTC(2026, 10, 25, 14, 0); // 結束後 1 小時
const ENDED_NOW = Date.UTC(2026, 11, 10, 0, 0);

function eventDoc(status) {
  return {
    docId: "snapDoc",
    data: {
      id: "snapEvt",
      date: "2026/11/25 19:00~21:00",
      status,
      max: 2,
      current: 2,
      creatorUid: "Uhost00000000000000000000000000001",
      participantsWithUid: [{ uid, name: "本人" }, { uid: other, name: "別人" }],
      participants: ["本人", "別人"],
      waitlistWithUid: [],
      waitlistNames: [],
    },
  };
}

function reg(id, data) {
  return { id, data: { eventId: "snapEvt", ...data } };
}

const ownCancelled = reg("r-cancelled", {
  userId: uid, userName: "本人", status: "cancelled", participantType: "self",
  identitySnapshot: { displayName: "本人", avatarUrl: "https://example.invalid/a.jpg" },
});
const ownRemoved = reg("r-removed", { userId: uid, userName: "本人", status: "removed", participantType: "self" });
const ownConfirmed = reg("r-confirmed", { userId: uid, userName: "本人", status: "confirmed", participantType: "self" });
const ownWaitlisted = reg("r-wait", { userId: uid, userName: "本人", status: "waitlisted", participantType: "self" });
const ownCourse = reg("r-course", {
  userId: uid, userName: "本人", status: "confirmed", participantType: "self",
  courseStudentId: "stu-1", courseStudentName: "本人", courseLinkId: "link-1", linkedAttendanceKey: "att-1",
});
const ownCourseCancelled = reg("r-course-cancelled", {
  userId: uid, userName: "本人", status: "cancelled", participantType: "self", courseStudentId: "stu-1",
});
const otherConfirmed = reg("r-other", { userId: other, userName: "別人", status: "confirmed", participantType: "self" });

const cases = [
  ["未開始：只有本人已取消", "open", BEFORE_START_NOW, [ownCancelled, ownRemoved, otherConfirmed]],
  ["未開始：本人一般報名仍有效", "open", BEFORE_START_NOW, [ownCancelled, ownConfirmed, otherConfirmed]],
  ["未開始：本人課程報名仍有效", "open", BEFORE_START_NOW, [ownCourse, otherConfirmed]],
  ["未開始：本人課程報名已取消", "open", BEFORE_START_NOW, [ownCourseCancelled, otherConfirmed]],
  ["進行中：已取消＋正取", "open", IN_PROGRESS_NOW, [ownCancelled, ownConfirmed, otherConfirmed]],
  ["進行中：已移除＋候補", "open", IN_PROGRESS_NOW, [ownRemoved, ownWaitlisted, otherConfirmed]],
  ["結束後寬限：已取消＋正取", "ended", GRACE_NOW, [ownCancelled, ownConfirmed, otherConfirmed]],
  ["已結束：全部", "ended", ENDED_NOW, [ownCancelled, ownConfirmed, ownCourse, otherConfirmed]],
];

describe("buildEventDeidentifyWrites 行為快照（§3.1804 改動前）", () => {
  test.each(cases)("%s", (_name, status, nowMs, registrations) => {
    const result = buildEventDeidentifyWrites({
      uid,
      seed,
      hashFn,
      nowMs,
      event: eventDoc(status),
      registrations,
      attendanceRecords: [],
      activityRecords: [],
    });
    expect(result).toMatchSnapshot();
  });
});
