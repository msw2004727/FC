"use strict";

// 舊頂層集合單一文件去識別純函式（顧問 §3.1808 第 1 題 (b)）
const crypto = require("crypto");
const {
  DELETED_USER_DISPLAY_NAME,
  DEIDENTIFY_STATUS,
  buildEventDeidentifyWrites,
  buildLegacyRecordDeidentifyWrite,
  isValidLegacyEventId,
} = require("../../functions/account-deletion-deidentify");

const hashFn = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");
const seed = "seed_TEST_legacy_0000000000000000001";
const uid = "Udeleted0000000000000000000000001";
const other = "Uother0000000000000000000000000001";
const ENDED_NOW = Date.UTC(2026, 11, 10, 0, 0);

function legacy(collection, docId, data) {
  return buildLegacyRecordDeidentifyWrite({ uid, seed, hashFn, collection, docId, data });
}

function applyWrite(data, write) {
  const next = { ...data };
  for (const [k, v] of Object.entries(write.data)) {
    if (v && v.__accountDeletionDeleteField) delete next[k];
    else next[k] = v;
  }
  return next;
}

describe("buildLegacyRecordDeidentifyWrite", () => {
  test("registrations：只換身分欄位，路徑是頂層該份文件", () => {
    const data = {
      eventId: "evt_pub_1", userId: uid, userName: "本人", status: "confirmed", promotionOrder: 3,
      identitySnapshot: { displayName: "本人", avatarUrl: "https://example.invalid/a.png", identityId: "i1" },
      displayBadges: ["b"], requestId: "req-1", registeredAt: "2025-01-01",
    };
    const result = legacy("registrations", "reg1", data);
    expect(result.status).toBe(DEIDENTIFY_STATUS.READY);
    expect(result.writes).toHaveLength(1);
    expect(result.writes[0].path).toBe("registrations/reg1");
    const patch = result.writes[0].data;
    expect(patch.userId.startsWith("anon_")).toBe(true);
    expect(patch.userName).toBe(DELETED_USER_DISPLAY_NAME);
    expect(patch.identitySnapshot).toEqual({ displayName: DELETED_USER_DISPLAY_NAME, identityId: "i1" });
    expect(patch.displayBadges.__accountDeletionDeleteField).toBe(true);
    expect(patch.requestId).toBe(patch.userId);
    expect(Object.keys(patch).sort()).toEqual(
      ["displayBadges", "identitySnapshot", "requestId", "userId", "userName"].sort()
    );
    expect(result.counts.registrations).toBe(1);
  });

  test("attendanceRecords：本人 uid／名字／備註，與 removedByUid", () => {
    const own = legacy("attendanceRecords", "att1", {
      eventId: "evt_pub_1", uid, userName: "本人", type: "checkin", note: "備註", status: "present",
    });
    expect(own.writes[0].path).toBe("attendanceRecords/att1");
    expect(Object.keys(own.writes[0].data).sort()).toEqual(["note", "uid", "userName"]);
    expect(own.writes[0].data.note).toBe("");

    const remover = legacy("attendanceRecords", "att2", {
      eventId: "evt_pub_1", uid: other, userName: "別人", removedByUid: uid, type: "checkin",
    });
    expect(Object.keys(remover.writes[0].data)).toEqual(["removedByUid"]);
    expect(remover.writes[0].data.removedByUid).toBe(own.writes[0].data.uid);
  });

  test("activityRecords：同行者與課程欄位", () => {
    const result = legacy("activityRecords", "act1", {
      eventId: "evt_pub_1", uid, status: "confirmed", participantType: "companion", companionName: "同行者",
      courseStudentId: "stu-1", courseStudentName: "學員",
    });
    const patch = result.writes[0].data;
    expect(result.writes[0].path).toBe("activityRecords/act1");
    expect(patch.companionId.startsWith("anon_")).toBe(true);
    expect(patch.companionName).toBe(DELETED_USER_DISPLAY_NAME);
    expect(patch.courseStudentId.startsWith("anon_")).toBe(true);
    expect(patch.courseStudentName).toBe(DELETED_USER_DISPLAY_NAME);
    expect(patch.status).toBeUndefined();
  });

  test("同一人同一場活動：頂層與子集合匿名值相同（本人、同行者、課程）", () => {
    const base = {
      eventId: "evt_same", uid, userId: uid, participantType: "companion", companionName: "同行者",
      courseStudentId: "stu-9",
    };
    const sub = buildEventDeidentifyWrites({
      uid, seed, hashFn, nowMs: ENDED_NOW,
      event: { docId: "legacyDocDiffers", data: { id: "evt_same", date: "2026/11/25 19:00~21:00", status: "ended" } },
      registrations: [{ id: "r", data: { ...base, status: "confirmed" } }],
      attendanceRecords: [{ id: "a", data: { ...base } }],
      activityRecords: [{ id: "c", data: { ...base, status: "confirmed" } }],
    });
    const subByPath = Object.fromEntries(sub.writes.map((w) => [w.path, w.data]));
    const pairs = [
      ["registrations", "events/legacyDocDiffers/registrations/r"],
      ["attendanceRecords", "events/legacyDocDiffers/attendanceRecords/a"],
      ["activityRecords", "events/legacyDocDiffers/activityRecords/c"],
    ];
    for (const [collection, subPath] of pairs) {
      const data = collection === "attendanceRecords" ? { ...base } : { ...base, status: "confirmed" };
      const top = legacy(collection, "x", data).writes[0].data;
      expect(top).toEqual(subByPath[subPath]);
    }
  });

  test("冪等：寫回後重跑為 NOOP、零寫入", () => {
    const data = { eventId: "evt_pub_1", userId: uid, uid, ownerUid: uid, userName: "本人", status: "confirmed" };
    const first = legacy("registrations", "reg1", data);
    const after = applyWrite(data, first.writes[0]);
    const second = legacy("registrations", "reg1", after);
    expect(second.status).toBe(DEIDENTIFY_STATUS.NOOP);
    expect(second.writes).toEqual([]);
  });

  test("不是本人的文件：NOOP", () => {
    const result = legacy("activityRecords", "act1", { eventId: "evt_pub_1", uid: other });
    expect(result.status).toBe(DEIDENTIFY_STATUS.NOOP);
    expect(result.writes).toEqual([]);
  });

  test.each([
    ["缺 eventId", undefined],
    ["空字串", ""],
    ["含斜線", "a/b"],
    ["前後空白", " evt "],
    ["零寬字元", "evt​1"],
    ["控制字元", "evt\u00011"],
    ["超長", "e".repeat(201)],
    ["非字串", 123],
  ])("eventId 不合法（%s）：MANUAL legacy_event_id、零寫入", (_name, eventId) => {
    const result = legacy("registrations", "reg1", { eventId, userId: uid, userName: "本人" });
    expect(result.status).toBe(DEIDENTIFY_STATUS.MANUAL);
    expect(result.reason).toBe("legacy_event_id");
    expect(result.writes).toEqual([]);
  });

  test("isValidLegacyEventId 接受一般 id 與 200 字上限", () => {
    expect(isValidLegacyEventId("ce_1734000000000_abcd")).toBe(true);
    expect(isValidLegacyEventId("e".repeat(200))).toBe(true);
  });

  test("輸入驗證：非三個集合、docId 含斜線丟 TypeError", () => {
    expect(() => legacy("events", "x", { eventId: "e", uid })).toThrow(TypeError);
    expect(() => legacy("registrations", "a/b", { eventId: "e", userId: uid })).toThrow(TypeError);
    expect(() => buildLegacyRecordDeidentifyWrite({ uid: "", seed, hashFn, collection: "registrations", docId: "x", data: {} }))
      .toThrow(TypeError);
  });
});
