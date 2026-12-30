"use strict";

// adjustEventCapacity 新請求形狀 capacity: { max, presetCount }（已有人數）。
// 名單演算法直接取 functions/index.js 的真 helper；真 Firestore 與併發另見
// tests/emulator-functions/event-capacity-preset.test.js，權限與 Rules 的對照見
// tests/emulator/event-capacity-permission-parity-emulator.test.js。

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { createAdjustEventCapacityHandler } = require("../../functions/event-capacity");
const { createFakeFirestore, FakeHttpsError } = require("./team-callable-fake-db");
const { loadHelpers, registration } = require("./event-roster-status-helpers");
const {
  createShareOgFakeDb, loadShareOgHandlers, createShareOgRequest, runShareOgHandler,
} = require("./share-og-test-harness");

class HttpsError extends FakeHttpsError {
  constructor(code, message, details) {
    super(code, message);
    this.details = details;
  }
}

const DELETE = "DELETE_FIELD";
const FieldValue = { serverTimestamp: () => "SERVER_TS", delete: () => DELETE };
const EVENT_PATH = "events/evtA";

function regs(confirmed, waitlisted = 0) {
  return Array.from({ length: confirmed + waitlisted }, (_, i) => registration(
    `r${String(i).padStart(2, "0")}`,
    i < confirmed ? "confirmed" : "waitlisted",
    { userId: `u${i}`, userName: `會員${i}`, registeredAt: new Date(Date.UTC(2026, 9, 1, 0, i)).toISOString() },
  ));
}

function harness({ event = {}, registrations = [], canEdit = true, canManageRoster = true } = {}) {
  const fake = createFakeFirestore({
    [EVENT_PATH]: { id: "evtA", title: "測試活動", status: "open", max: 10, creatorUid: "host", ...event },
    ...Object.fromEntries(registrations.map((r) => [`${EVENT_PATH}/registrations/${r._docId}`, r])),
    ...Object.fromEntries(registrations.map((r) => [`${EVENT_PATH}/activityRecords/ar_${r._docId}`, {
      uid: r.userId, eventId: "evtA", status: r.status === "confirmed" ? "registered" : "waitlisted",
    }])),
  });
  const helpers = loadHelpers(fake.db);
  const canEditEventCapacityForAccess = jest.fn(() => canEdit);
  const canManageSingleEventRosterForAccess = jest.fn(() => canManageRoster);
  const getEventCapacityEditAccess = jest.fn(async () => ({ from: "edit" }));
  const handler = createAdjustEventCapacityHandler({
    ...helpers,
    HttpsError,
    db: fake.db,
    FieldValue,
    getCallerAccessContext: jest.fn(async () => ({ from: "caller" })),
    getEventCapacityEditAccess,
    canEditEventCapacityForAccess,
    canManageSingleEventRosterForAccess,
    demoteConfirmedRegistrationsToCapacity: () => { throw new Error("新形狀不得降候補"); },
    logger: { error: jest.fn() },
  });
  return {
    fake,
    getEventCapacityEditAccess,
    canEditEventCapacityForAccess,
    canManageSingleEventRosterForAccess,
    invoke: (data) => handler({ auth: { uid: "host" }, data: { eventId: "evtA", ...data } }),
    save: (max, presetCount) => handler({
      auth: { uid: "host" }, data: { eventId: "evtA", capacity: { max, presetCount } },
    }),
    event: () => fake.get(EVENT_PATH),
  };
}

async function expectZeroWrite(h, promise, expected) {
  await expect(promise).rejects.toMatchObject(expected);
  expect(h.fake.state.writes).toEqual([]);
}

describe("請求檢查", () => {
  test.each([
    ["兩種形狀並存", { newMax: 8, capacity: { max: 8, presetCount: 2 } }],
    ["newMax 為 null 仍算並存", { newMax: null, capacity: { max: 8, presetCount: 2 } }],
    ["capacity 為 null 仍算並存", { newMax: 8, capacity: null }],
    ["兩種形狀都沒有", {}],
    ["capacity 不是物件", { capacity: 8 }],
    ["capacity 是陣列", { capacity: [8, 2] }],
    ["缺 max", { capacity: { presetCount: 2 } }],
    ["缺 presetCount", { capacity: { max: 8 } }],
    ["presetCount null", { capacity: { max: 8, presetCount: null } }],
    ["presetCount 字串", { capacity: { max: 8, presetCount: "2" } }],
    ["presetCount 小數", { capacity: { max: 8, presetCount: 1.5 } }],
    ["presetCount 負數", { capacity: { max: 8, presetCount: -1 } }],
    ["presetCount 1000", { capacity: { max: 8, presetCount: 1000 } }],
    ["presetCount Infinity", { capacity: { max: 8, presetCount: Infinity } }],
    ["presetCount NaN", { capacity: { max: 8, presetCount: NaN } }],
    ["max 字串", { capacity: { max: "8", presetCount: 2 } }],
    ["max 小數", { capacity: { max: 8.5, presetCount: 2 } }],
    ["max 負數", { capacity: { max: -1, presetCount: 2 } }],
    ["max 10001", { capacity: { max: 10001, presetCount: 2 } }],
    ["max Infinity", { capacity: { max: Infinity, presetCount: 2 } }],
    ["max 0 帶已有人數", { capacity: { max: 0, presetCount: 2 } }],
  ])("%s → invalid-argument、零寫入", async (_name, data) => {
    const h = harness();
    await expectZeroWrite(h, h.invoke(data), { code: "invalid-argument" });
    expect(h.getEventCapacityEditAccess).not.toHaveBeenCalled();
  });

  test("上下界可用：max 1／10000、presetCount 0／999", async () => {
    await expect(harness().save(1, 0)).resolves.toMatchObject({ max: 1, presetCount: 0 });
    await expect(harness().save(10000, 999)).resolves.toMatchObject({ max: 10000, presetCount: 999 });
  });

  test("max 0 只在目前已是不限人數時接受", async () => {
    const limited = harness({ event: { max: 10 } });
    await expectZeroWrite(limited, limited.save(0, 0), { code: "invalid-argument" });

    const unlimited = harness({ event: { max: 0, presetCount: 5 }, registrations: regs(3) });
    await expect(unlimited.save(0, 0)).resolves.toMatchObject({ max: 0, presetCount: 0, current: 3 });
    expect(unlimited.event()).toMatchObject({ max: 0, presetCount: DELETE });
  });
});

describe("寫入", () => {
  test("名額與已有人數同一次提交，回應帶兩個目標值", async () => {
    const h = harness({ registrations: regs(3) });
    await expect(h.save(8, 2)).resolves.toEqual({
      success: true, promoted: 0, demoted: 0, current: 3, waitlist: 0, max: 8, presetCount: 2,
    });
    expect(h.fake.state.writes).toHaveLength(1);
    expect(h.fake.state.writes[0]).toMatchObject({
      path: EVENT_PATH, via: "tx", data: { max: 8, presetCount: 2, current: 3, status: "open" },
    });
  });

  test("重送同一請求結果相同", async () => {
    const h = harness({ registrations: regs(3) });
    const first = await h.save(8, 2);
    const afterFirst = h.event();
    await expect(h.save(8, 2)).resolves.toEqual(first);
    expect(h.event()).toEqual(afterFirst);
  });

  test("presetCount 0 刪除欄位", async () => {
    const h = harness({ event: { presetCount: 4 } });
    await expect(h.save(10, 0)).resolves.toMatchObject({ presetCount: 0 });
    expect(h.event().presetCount).toBe(DELETE);
  });

  test("名額變多：遞補的報名、活動紀錄、活動文件與已有人數同一次提交", async () => {
    const h = harness({ event: { max: 2, presetCount: 3, status: "full" }, registrations: regs(2, 2) });
    await expect(h.save(3, 2)).resolves.toMatchObject({ promoted: 1, demoted: 0, current: 3, waitlist: 1 });
    expect(h.fake.state.writes.map((w) => [w.path, w.commit])).toEqual([
      [`${EVENT_PATH}/registrations/r02`, 1],
      [`${EVENT_PATH}/activityRecords/ar_r02`, 1],
      [EVENT_PATH, 1],
    ]);
    expect(h.event()).toMatchObject({ max: 3, presetCount: 2, current: 3, waitlist: 1, status: "full" });
  });

  test("尚未開放的活動保留 upcoming", async () => {
    const h = harness({ event: { status: "upcoming" } });
    await h.save(8, 2);
    expect(h.event().status).toBe("upcoming");
  });

  test("舊形狀不讀編輯權限、不寫 presetCount、回應不多欄位", async () => {
    const h = harness({ event: { presetCount: 4 }, registrations: regs(2) });
    await expect(h.invoke({ newMax: 12 })).resolves.toEqual({
      success: true, promoted: 0, demoted: 0, current: 2, waitlist: 0,
    });
    expect(h.getEventCapacityEditAccess).not.toHaveBeenCalled();
    expect(h.event()).toMatchObject({ max: 12, presetCount: 4 });
  });
});

describe("占用邊界", () => {
  test("剛好等於占用：寫入並變額滿", async () => {
    const h = harness({ registrations: regs(8) });
    await expect(h.save(8, 2)).resolves.toMatchObject({ current: 8, demoted: 0 });
    expect(h.event()).toMatchObject({ max: 8, presetCount: 2, status: "full" });
  });

  test("比占用少 1：拒絕、零寫入、帶占用與要求的名額", async () => {
    const h = harness({ registrations: regs(8) });
    await expectZeroWrite(h, h.save(7, 3), {
      code: "failed-precondition", message: "CAPACITY_BELOW_OCCUPIED", details: { occupied: 8, max: 7 },
    });
  });

  test("占用含團隊預留未用席，拒絕時預留不變", async () => {
    const summaries = [{ teamId: "tm_1", teamName: "甲隊", reservedSlots: 4, usedSlots: 0, remainingSlots: 4 }];
    const h = harness({ event: { teamReservationSummaries: summaries }, registrations: regs(4) });
    await expectZeroWrite(h, h.save(7, 3), { details: { occupied: 8, max: 7 } });
    await expect(h.save(8, 2)).resolves.toMatchObject({ current: 8 });
    expect(h.event().teamReservationSummaries).toEqual([
      expect.objectContaining({ teamId: "tm_1", reservedSlots: 4, remainingSlots: 4 }),
    ]);
  });

  test("文件上的 current 過期時以最新名單為準", async () => {
    const h = harness({ event: { current: 1 }, registrations: regs(8) });
    await expectZeroWrite(h, h.save(7, 3), { details: { occupied: 8 } });
  });

  test("早已超收：max 不變或變多可存且不遞補，變少拒絕", async () => {
    const setup = () => harness({ event: { max: 5 }, registrations: regs(8, 1) });
    await expect(setup().save(5, 2)).resolves.toMatchObject({ promoted: 0, demoted: 0, current: 8 });
    await expect(setup().save(6, 2)).resolves.toMatchObject({ promoted: 0, demoted: 0, current: 8 });
    const less = setup();
    await expectZeroWrite(less, less.save(4, 2), { message: "CAPACITY_BELOW_OCCUPIED" });
  });

  test("不限人數改成有限：低於占用拒絕，足夠就寫入", async () => {
    const setup = () => harness({ event: { max: 0 }, registrations: regs(4) });
    const below = setup();
    await expectZeroWrite(below, below.save(3, 2), { details: { occupied: 4, max: 3 } });
    await expect(setup().save(4, 2)).resolves.toMatchObject({ current: 4, demoted: 0 });
  });
});

describe("已結束／已取消", () => {
  test.each(["ended", "cancelled"])("%s：只更正兩個數字，不遞補、不改狀態與名單投影", async (status) => {
    const h = harness({ event: { status, max: 2, current: 2 }, registrations: regs(2, 2) });
    await expect(h.save(5, 1)).resolves.toMatchObject({ promoted: 0, demoted: 0, max: 5, presetCount: 1 });
    expect(h.fake.state.writes).toEqual([
      expect.objectContaining({ path: EVENT_PATH, data: { max: 5, presetCount: 1 } }),
    ]);
    expect(h.event()).toMatchObject({ status, current: 2 });
  });

  test("低於占用仍拒絕", async () => {
    const h = harness({ event: { status: "ended" }, registrations: regs(8) });
    await expectZeroWrite(h, h.save(7, 0), { message: "CAPACITY_BELOW_OCCUPIED" });
  });
});

describe("權限分流", () => {
  test("沒有編輯權限 → permission-denied、零寫入", async () => {
    const h = harness({ canEdit: false });
    await expectZeroWrite(h, h.save(8, 2), { code: "permission-denied", message: "PERMISSION_DENIED" });
    expect(h.canEditEventCapacityForAccess).toHaveBeenCalledWith(
      { from: "edit" }, expect.objectContaining({ id: "evtA" }), "host",
    );
  });

  test("沒有報名，或名額不變：不要求名單權限", async () => {
    const empty = harness({ canManageRoster: false });
    await expect(empty.save(8, 2)).resolves.toMatchObject({ max: 8 });
    const sameMax = harness({ canManageRoster: false, registrations: regs(3, 1) });
    await expect(sameMax.save(10, 2)).resolves.toMatchObject({ presetCount: 2 });
    expect(empty.canManageSingleEventRosterForAccess).not.toHaveBeenCalled();
    expect(sameMax.canManageSingleEventRosterForAccess).not.toHaveBeenCalled();
  });

  test.each([["正取", 1, 0], ["候補", 0, 1]])("有%s而且名額會變：另要名單權限", async (_n, confirmed, waitlisted) => {
    const h = harness({ canManageRoster: false, registrations: regs(confirmed, waitlisted) });
    await expectZeroWrite(h, h.save(8, 2), { code: "permission-denied" });
    expect(h.canManageSingleEventRosterForAccess.mock.calls[0][0]).toEqual({ from: "caller" });
  });

  test("只剩已取消的報名不算有人", async () => {
    const h = harness({ canManageRoster: false, registrations: [registration("r1", "cancelled")] });
    await expect(h.save(8, 2)).resolves.toMatchObject({ current: 0 });
  });

  test("課程連動活動拒絕", async () => {
    const h = harness({ event: { courseLinked: true, courseLinkSource: "eduCourseLesson" } });
    await expectZeroWrite(h, h.save(8, 2), {
      code: "failed-precondition", message: "COURSE_LINKED_EVENT_CAPACITY_LOCKED",
    });
  });
});

describe("角色層級只認已登記的角色", () => {
  const source = fs.readFileSync(path.resolve(__dirname, "../../functions/index.js"), "utf8").replace(/\r\n/g, "\n");
  const code = [
    /^const ROLE_LEVELS = Object\.freeze\(\{[\s\S]*?^\}\);/m,
    /^function canEditEventCapacityForAccess\([\s\S]*?^\}/m,
  ].map((re) => source.match(re)[0]).join("\n");
  const canEdit = vm.runInNewContext(`${code}\ncanEditEventCapacityForAccess`);
  const access = (role, ...permissions) => ({
    role, isSuperAdmin: false, hasPermission: (c) => permissions.includes(c), hasActivityCapability: () => false,
  });

  test.each(["constructor", "toString", "hasOwnProperty", "valueOf", "__proto__", "helper_role"])("%s 視為沒有層級", (role) => {
    const privateEvent = { creatorUid: "host", delegateUids: ["helper"], privateEvent: true };
    expect(canEdit(access(role, "event.edit_all"), privateEvent, "other")).toBe(false);
    expect(canEdit(access(role), privateEvent, "helper")).toBe(false);
  });

  test("已登記的角色照舊", () => {
    const privateEvent = { creatorUid: "host", delegateUids: ["helper"], privateEvent: true };
    expect(canEdit(access("admin", "event.edit_all"), privateEvent, "other")).toBe(true);
    expect(canEdit(access("captain", "event.edit_all"), privateEvent, "other")).toBe(false);
    expect(canEdit(access("coach"), privateEvent, "helper")).toBe(true);
  });
});

describe("分享描述的人數", () => {
  async function headcount(event) {
    const handlers = loadShareOgHandlers({
      db: createShareOgFakeDb({ events: { ev: { id: "ev", title: "測試", ...event } } }),
      consoleImpl: { log() {}, warn() {}, error() {} },
    });
    const res = await runShareOgHandler(
      handlers.eventShareOg, createShareOgRequest({ path: "/ev", userAgent: "facebookexternalhit/1.1" }),
    );
    return res.body;
  }

  test("有值：分子分母都加", async () => {
    expect(await headcount({ max: 8, current: 3, presetCount: 2 })).toContain("5/10 人");
    expect(await headcount({ max: 8, presetCount: 999 })).toContain("999/1007 人");
  });

  test.each([undefined, null, 0, -1, 1.5, 1000, "2", Infinity, NaN, {}, true])(
    "無值或壞值（%p）：整頁與沒有此欄時逐字相同", async (presetCount) => {
      const base = { max: 8, current: 3 };
      const body = await headcount({ ...base, presetCount });
      expect(body).toBe(await headcount(base));
      expect(body).toContain("3/8 人");
    },
  );

  test("沒有名額上限時照舊不顯示人數", async () => {
    expect(await headcount({ max: 0, current: 3, presetCount: 2 })).toBe(await headcount({ max: 0, current: 3 }));
  });
});
