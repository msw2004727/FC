"use strict";

// 有球隊保留席時的總量守衛：手動升補要看重建後的 current；退隊／入隊同步的保留席遞補不可讓實際正取超收。

const { createHarness, registration } = require("./event-roster-status-helpers");
const {
  FakeTimestamp, createFakeFirestore, loadFunctionsIndex,
} = require("./registration-callable-harness");

const reservation = (teamId, reservedSlots) => ({ teamId, teamName: teamId, reservedSlots, usedSlots: 0 });
const team = (teamId) => ({ teamReservationTeamId: teamId, teamReservationTeamName: teamId, teamSeatSource: "reserved" });

describe("手動升補的超額判斷（含保留席）", () => {
  function promoteHarness({ max = 2, summaries = [reservation("tm1", 1)], targetExtra = {} } = {}) {
    return createHarness({
      action: "promote",
      event: { max, teamReservationSummaries: summaries },
      regs: [
        registration("regA", "confirmed"),
        registration("regB", "waitlisted", { userId: "uidB", userName: "測試乙", ...targetExtra }),
      ],
      ars: [{ _docId: "arB", uid: "uidB", status: "waitlisted" }],
    });
  }

  test("上限 2、保留 1、A 正取：手動升 B 視為超額", async () => {
    const h = promoteHarness();
    await expect(h.invoke({ userId: "uidB" })).rejects.toMatchObject({ message: "CAPACITY_EXCEEDED" });
    expect(h.fake.get("events/evtA/registrations/regB").status).toBe("waitlisted");
  });

  test("允許超額時仍可升", async () => {
    const h = promoteHarness();
    const result = await h.invoke({ userId: "uidB", allowOverCapacity: true });
    expect(result).toMatchObject({ promoted: 1, current: 3 });
    expect(h.fake.get("events/evtA/registrations/regB").status).toBe("confirmed");
  });

  test("保留席成員升進自己的保留席、總數未超過：不算超額", async () => {
    const h = promoteHarness({ targetExtra: { teamReservationTeamId: "tm1", teamReservationTeamName: "tm1" } });
    const result = await h.invoke({ userId: "uidB" });
    expect(result).toMatchObject({ promoted: 1, current: 2 });
  });

  test.each([[2, false], [1, true]])("沒有保留席，上限 %i：超額判斷與以前一樣", async (max, over) => {
    const h = promoteHarness({ max, summaries: [] });
    const run = h.invoke({ userId: "uidB" });
    if (over) await expect(run).rejects.toMatchObject({ message: "CAPACITY_EXCEEDED" });
    else await expect(run).resolves.toMatchObject({ promoted: 1, current: 2 });
  });
});

describe("隊籍同步的保留席遞補", () => {
  const EVENT_PATH = "events/evtS";
  let fake;
  let internals;
  let harness;

  beforeAll(() => {
    const loaded = loadFunctionsIndex({
      exposeInternals: ["syncTeamReservationSeatsForUserEvent", "promoteWaitlistForAvailableSeats"],
    });
    internals = loaded.exports.__internals;
    harness = loaded.harness;
  });

  function setup({ max, summaries, regs }) {
    const rows = regs.map(([id, status, extra = {}], index) => [`${EVENT_PATH}/registrations/${id}`, {
      id, eventId: "evtS", userId: `u_${id}`, userName: `名${id}`, participantType: "self",
      status, promotionOrder: 0, registeredAt: new FakeTimestamp(1000 * (index + 1)), ...extra,
    }]);
    fake = createFakeFirestore({
      [EVENT_PATH]: {
        id: "evtS", title: "保留席測試", date: "2099/06/15 10:00~12:00", status: "open", max,
        teamReservationSummaries: summaries,
      },
      ...Object.fromEntries(rows),
    });
    harness.current = fake;
  }

  const sync = (uid, afterTeamIds) => internals.syncTeamReservationSeatsForUserEvent(
    fake.db.collection("events").doc("evtS"), new Set([uid]), new Set(afterTeamIds), new Set(["tm1"]),
  );
  const statusOf = (id) => fake.get(`${EVENT_PATH}/registrations/${id}`).status;

  const leaveState = () => ({
    max: 2,
    summaries: [reservation("tm1", 1)],
    regs: [["a", "confirmed"], ["b", "confirmed", team("tm1")], ["c", "waitlisted", team("tm1")]],
  });

  test("退隊後實際正取已滿：同隊候補不遞補", async () => {
    setup(leaveState());
    const result = await sync("u_b", []);
    expect(result).toMatchObject({ updatedRegistrations: 1, promoted: 0 });
    expect(statusOf("c")).toBe("waitlisted");
    expect(fake.get(EVENT_PATH)).toMatchObject({ realCurrent: 2, current: 3 });
  });

  test("實際正取未滿但遞補後仍超過上限：不遞補", async () => {
    setup({
      max: 3,
      summaries: [reservation("tm1", 1), reservation("tm2", 2)],
      regs: [["a", "confirmed"], ["b", "confirmed", team("tm1")], ["c", "waitlisted", team("tm1")]],
    });
    const result = await sync("u_b", []);
    expect(result).toMatchObject({ promoted: 0 });
    expect(statusOf("c")).toBe("waitlisted");
  });

  test("滿額但仍有合法保留席：照樣遞補", async () => {
    setup({
      max: 2,
      summaries: [reservation("tm1", 1)],
      regs: [["a", "confirmed"], ["c", "waitlisted"]],
    });
    const result = await sync("u_c", ["tm1"]);
    expect(result).toMatchObject({ promoted: 1 });
    expect(statusOf("c")).toBe("confirmed");
    expect(fake.get(EVENT_PATH)).toMatchObject({ realCurrent: 2, current: 2 });
  });

  test("不限人數：保留席遞補不受限", async () => {
    setup({ ...leaveState(), max: 0 });
    const result = await sync("u_b", []);
    expect(result).toMatchObject({ promoted: 1 });
    expect(statusOf("c")).toBe("confirmed");
  });

  test("其他呼叫端（未帶選項）行為不變：保留席仍優先遞補", () => {
    const regs = [
      { _docId: "a", status: "confirmed", userId: "u_a", userName: "甲" },
      { _docId: "b", status: "confirmed", userId: "u_b", userName: "乙" },
      { _docId: "c", status: "waitlisted", userId: "u_c", userName: "丙", teamReservationTeamId: "tm1" },
    ];
    const promoted = internals.promoteWaitlistForAvailableSeats(
      { max: 2, teamReservationSummaries: [reservation("tm1", 1)] }, regs,
    );
    expect(promoted.map((reg) => reg._docId)).toEqual(["c"]);
  });
});
