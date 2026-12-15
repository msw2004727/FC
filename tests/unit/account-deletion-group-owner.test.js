"use strict";

const { createFakeFirestore, FieldValue, FieldPath } = require("./account-deletion-fake-db");
const locationTable = require("../../functions/account-deletion-locations.json");
const { buildExecutionLocations } = require("../../functions/account-deletion-phases");
const { createStepDispatcher } = require("../../functions/account-deletion-dispatch");
const {
  canHandleDuty,
  createDutyHandler,
} = require("../../functions/account-deletion-duty-handlers");

const ALICE = "U_TEST_alice001";
const BOB = "U_TEST_bob00002";
const CASE_ID = "case_0001";
const NOW = Date.UTC(2026, 11, 15);

function makeDeps(db, overrides = {}) {
  return {
    db,
    FieldPath,
    FieldValue,
    now: () => NOW,
    cpDb: {},
    cancelRegistrationsForEvent: jest.fn(),
    writeAudit: jest.fn().mockResolvedValue(undefined),
    formatTime: (ms) => `T:${ms}`,
    ...overrides,
  };
}

function makeCtx(overrides = {}) {
  const locationId = overrides.locationId || "main.pm-groups.owner";
  return {
    uid: ALICE,
    caseId: CASE_ID,
    seed: "seed_0001",
    step: "transfer_ownership",
    locationId,
    entry: { id: locationId, db: "main" },
    scanCursor: null,
    limits: { maxReads: 300, maxWrites: 400 },
    deadlineMs: NOW + 120 * 1000,
    ...overrides,
  };
}

function getEntries(table) {
  if (table && Array.isArray(table.entries)) return table.entries;
  if (Array.isArray(table)) return table;
  return [];
}

describe("account-deletion group owner manual handler", () => {
  test("A 擁有者：轉需人工且文件不變、錯誤不含本人 uid", async () => {
    const db = createFakeFirestore({
      "pmGroups/g1": {
        ownerUid: ALICE,
        memberUids: [ALICE, BOB],
      },
    });
    const before = db.dump();
    const handler = createDutyHandler(makeDeps(db));

    let caught = null;
    try {
      await handler(makeCtx());
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeTruthy();
    expect(caught.code).toBe("pm_group_owner_pending");
    expect(String(caught.message)).not.toContain(ALICE);
    expect(JSON.stringify(caught)).not.toContain(ALICE);
    expect(
      JSON.stringify({ code: caught.code, message: caught.message })
    ).not.toContain(ALICE);
    expect(db.dump()).toEqual(before);
  });

  test("B 只剩本人：丟 pm_group_last_member", async () => {
    const db = createFakeFirestore({
      "pmGroups/g2": {
        ownerUid: BOB,
        memberUids: [ALICE],
      },
    });
    const before = db.dump();
    const handler = createDutyHandler(makeDeps(db));

    let caught = null;
    try {
      await handler(makeCtx());
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeTruthy();
    expect(caught.code).toBe("pm_group_last_member");
    expect(db.dump()).toEqual(before);
  });

  test("C 一般成員：完成且冪等、不寫入", async () => {
    const db = createFakeFirestore({
      "pmGroups/g3": {
        ownerUid: BOB,
        memberUids: [ALICE, BOB],
      },
      "pmGroups/g4": {
        ownerUid: BOB,
        memberUids: [BOB],
      },
    });
    const before = db.dump();
    const handler = createDutyHandler(makeDeps(db));

    const first = await handler(makeCtx());
    expect(first.done).toBe(true);
    expect(first.writes).toBe(0);
    expect(db.dump()).toEqual(before);

    const second = await handler(makeCtx());
    expect(second).toEqual(first);
    expect(db.dump()).toEqual(before);
  });

  test("D 分頁：受限讀數下逐頁完成", async () => {
    const initial = {};
    for (let i = 1; i <= 25; i += 1) {
      const groupId = `g${String(i).padStart(2, "0")}`;
      initial[`pmGroups/${groupId}`] = {
        ownerUid: BOB,
        memberUids: [ALICE, BOB],
      };
    }
    const db = createFakeFirestore(initial);
    const before = db.dump();
    const handler = createDutyHandler(makeDeps(db));

    let cursor = null;
    let lastResult = null;
    for (let i = 0; i < 30; i += 1) {
      const result = await handler(
        makeCtx({
          scanCursor: cursor,
          limits: { maxReads: 6, maxWrites: 400 },
        })
      );
      expect(result.reads).toBeLessThanOrEqual(6);
      expect(result.writes).toBe(0);
      lastResult = result;
      if (result.done) break;
      cursor = result.scanCursor;
      expect(cursor).toBeTruthy();
    }

    expect(lastResult).toBeTruthy();
    expect(lastResult.done).toBe(true);
    expect(db.dump()).toEqual(before);
  });

  test("E 分派器：真位置表 transfer_ownership 全部可認領", async () => {
    const entries = getEntries(locationTable);
    const byStep = buildExecutionLocations({ entries });
    const rawLocations =
      byStep && Array.isArray(byStep.transfer_ownership)
        ? byStep.transfer_ownership
        : [];
    const ids = rawLocations
      .map((item) =>
        typeof item === "string" ? item : item && typeof item.id === "string" ? item.id : null
      )
      .filter(Boolean);

    expect(ids.length).toBeGreaterThan(0);

    const entryOf = (id) => entries.find((item) => item && item.id === id);
    const missing = ids.filter((id) => !canHandleDuty(entryOf(id)));
    expect(missing).toEqual([]);

    for (const id of ids) {
      const entry = entryOf(id);
      expect(entry).toBeTruthy();

      const db = createFakeFirestore({});
      const handler = createDutyHandler(makeDeps(db));
      const dispatch = createStepDispatcher([
        { canHandle: canHandleDuty, handle: handler },
      ]);

      const result = await dispatch(
        makeCtx({ locationId: id, entry, scanCursor: null })
      );
      expect(result).toMatchObject({ done: true, writes: 0 });
    }
  });
});
