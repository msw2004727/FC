"use strict";

// 舊頂層集合去識別卡（顧問 §3.1808 第 1 題 (b)）前置：buildEventDeidentifyWrites 寫入路徑參數化之前，
// 先把既有子集合路徑（events/{docId}/registrations|attendanceRecords|activityRecords/{id}）的完整輸出拍成快照。
// 參數化之後本快照必須一字不變。只呼叫既有純函式，不改任何產品碼。

const crypto = require("crypto");
const { buildEventDeidentifyWrites } = require("../../functions/account-deletion-deidentify");

const hashFn = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");
const seed = "seed_TEST_pathsnap_000000000000001";
const uid = "Udeleted0000000000000000000000001";
const other = "Uother0000000000000000000000000001";

const BEFORE_START_NOW = Date.UTC(2026, 10, 20, 0, 0);
const IN_PROGRESS_NOW = Date.UTC(2026, 10, 25, 11, 30);
const ENDED_NOW = Date.UTC(2026, 11, 10, 0, 0);

function eventDoc(status, extra) {
  return {
    docId: "pathDoc",
    data: {
      id: "pathEvt",
      date: "2026/11/25 19:00~21:00",
      status,
      creatorUid: other,
      participantsWithUid: [{ uid, name: "本人" }, { uid: `${uid}_同行者`, name: "同行者" }, { uid: other, name: "別人" }],
      participants: ["本人", "同行者", "別人"],
      waitlistWithUid: [],
      waitlistNames: [],
      ...(extra || {}),
    },
  };
}

const registrations = [
  { id: "r-self", data: {
    eventId: "pathEvt", userId: uid, uid, userName: "本人", name: "本人", status: "confirmed",
    identitySnapshot: { displayName: "本人", avatarUrl: "https://example.invalid/a.jpg", identityId: "i1" },
    displayBadges: ["b1"], requestId: "req-1", promotionOrder: 1,
  } },
  { id: "r-companion", data: {
    eventId: "pathEvt", userId: uid, participantType: "companion", companionName: "同行者", status: "confirmed",
  } },
  { id: "r-course", data: {
    eventId: "pathEvt", userId: uid, ownerUid: uid, status: "cancelled", courseStudentId: "stu-1",
    courseStudentDocId: "stu-doc-1", courseStudentName: "學員", linkedAttendanceKey: "att-1",
  } },
  { id: "r-owner-list", data: {
    eventId: "pathEvt", userId: other, userName: "別人", status: "confirmed", courseOwnerUids: [other, uid],
  } },
  { id: "r-other", data: { eventId: "pathEvt", userId: other, userName: "別人", status: "confirmed" } },
];

const attendanceRecords = [
  { id: "a-self", data: { eventId: "pathEvt", uid, userName: "本人", type: "checkin", note: "備註" } },
  { id: "a-companion", data: {
    eventId: "pathEvt", uid, userName: "同行者", participantType: "companion", companionName: "同行者", type: "checkin",
  } },
  { id: "a-course", data: {
    eventId: "pathEvt", uid, courseStudentId: "stu-1", courseStudentName: "學員", courseStudentDocId: "stu-doc-1",
    linkedAttendanceKey: "att-1", type: "checkin",
  } },
  { id: "a-removed-by", data: { eventId: "pathEvt", uid: other, userName: "別人", removedByUid: uid, type: "checkin" } },
  { id: "a-other", data: { eventId: "pathEvt", uid: other, userName: "別人", type: "checkin" } },
];

const activityRecords = [
  { id: "ac-self", data: { eventId: "pathEvt", uid, status: "confirmed", action: "join" } },
  { id: "ac-cancelled", data: { eventId: "pathEvt", uid, status: "cancelled", action: "cancel" } },
  { id: "ac-companion", data: {
    eventId: "pathEvt", uid, participantType: "companion", companionName: "同行者", status: "confirmed",
  } },
  { id: "ac-course", data: { eventId: "pathEvt", uid, status: "confirmed", courseStudentId: "stu-1", courseStudentName: "學員" } },
  { id: "ac-other", data: { eventId: "pathEvt", uid: other, status: "confirmed" } },
];

const onlyCancelled = {
  registrations: [
    { id: "r-cancel", data: { eventId: "pathEvt", userId: uid, userName: "本人", status: "cancelled" } },
    { id: "r-course-active", data: { eventId: "pathEvt", userId: uid, status: "confirmed", courseStudentId: "stu-2" } },
  ],
  attendanceRecords: [{ id: "a-own", data: { eventId: "pathEvt", uid, userName: "本人", type: "checkin" } }],
  activityRecords: [
    { id: "ac-cancel", data: { eventId: "pathEvt", uid, status: "cancelled" } },
    { id: "ac-course", data: { eventId: "pathEvt", uid, status: "confirmed", courseStudentId: "stu-2" } },
  ],
};

const cases = [
  ["已結束：三類全部欄位", "ended", ENDED_NOW, { registrations, attendanceRecords, activityRecords }],
  ["已結束：本人主辦", "ended", ENDED_NOW, {
    registrations: [], attendanceRecords: [], activityRecords: [],
  }, { creatorUid: uid, creator: "本人", creatorName: "本人", contact: "0900", delegateUids: [uid, other] }],
  ["未開始：只有已取消與課程", "open", BEFORE_START_NOW, onlyCancelled],
  ["進行中：三類全部欄位", "open", IN_PROGRESS_NOW, { registrations, attendanceRecords, activityRecords }],
];

describe("buildEventDeidentifyWrites 子集合寫入路徑快照（舊頂層卡改動前）", () => {
  test.each(cases.map((c) => [c[0], c]))("%s", (_name, c) => {
    const [, status, nowMs, lists, extra] = c;
    const result = buildEventDeidentifyWrites({
      uid,
      seed,
      hashFn,
      nowMs,
      event: eventDoc(status, extra),
      registrations: lists.registrations,
      attendanceRecords: lists.attendanceRecords,
      activityRecords: lists.activityRecords,
    });
    expect(result).toMatchSnapshot();
  });
});
