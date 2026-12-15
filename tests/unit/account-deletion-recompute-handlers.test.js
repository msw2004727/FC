"use strict";

const { createFakeFirestore, FieldPath } = require("./account-deletion-fake-db");
const {
  canHandleRecompute,
  createRecomputeHandler,
} = require("../../functions/account-deletion-recompute-handlers");
const {
  createStepDispatcher,
} = require("../../functions/account-deletion-dispatch");
const locations = require("../../functions/account-deletion-locations.json");

const UID = "U_TEST_alice001";
const OTHER = "U_TEST_bob00002";
const SIMILAR = "U_TEST_alice0012";
const BASE_NOW = 1700000000000;

function makeContext(scanCursor, overrides = {}) {
  return {
    uid: UID,
    caseId: "case_0001",
    locationId: "main.club-comp-members",
    entry: { id: "main.club-comp-members", db: "main" },
    scanCursor,
    limits: { maxReads: 300, maxWrites: 400 },
    deadlineMs: Infinity,
    ...overrides,
  };
}

function makeHandler(db, nowFn) {
  return createRecomputeHandler({
    db,
    FieldPath,
    now: nowFn,
  });
}

describe("account-deletion-recompute-handlers", () => {
  test("沒有本人鍵時一次 done、只讀不寫", async () => {
    const db = createFakeFirestore({
      "clubCompMembers/t1": {
        members: {
          [OTHER]: true,
          [SIMILAR]: true,
        },
      },
    });
    const handler = makeHandler(db, () => BASE_NOW);

    const result = await handler(makeContext(null));

    expect(result.done).toBe(true);
    expect(result.reads).toBeGreaterThanOrEqual(1);
    expect(result.writes).toBe(0);
  });

  test("記下本人所屬 teamIds 後等待，重算拿掉後縮小 remaining，最後 done", async () => {
    let now = BASE_NOW;
    const db = createFakeFirestore({
      "clubCompMembers/t1": { members: { [UID]: true, [OTHER]: true } },
      "clubCompMembers/t2": { members: { [OTHER]: true } },
      "clubCompMembers/t3": { members: { [UID]: true } },
    });
    const handler = makeHandler(db, () => now);

    const first = await handler(makeContext(null));

    expect(first.done).toBe(false);
    expect(first.writes).toBe(0);
    expect(first.scanCursor.phase).toBe("wait");
    expect(first.scanCursor.teamIds).toEqual(["t1", "t3"]);
    expect(first.scanCursor.waitingSince).toBe(now);

    await db.doc("clubCompMembers/t1").set({
      members: { [OTHER]: true },
    });
    now += 60 * 60 * 1000;

    const second = await handler(makeContext(first.scanCursor));

    expect(second.done).toBe(false);
    expect(second.writes).toBe(0);
    expect(second.scanCursor.phase).toBe("wait");
    expect(second.scanCursor.teamIds).toEqual(["t3"]);
    expect(second.scanCursor.waitingSince).toBe(first.scanCursor.waitingSince);

    await db.doc("clubCompMembers/t3").set({
      members: { [OTHER]: true },
    });

    const third = await handler(makeContext(second.scanCursor));

    expect(third.done).toBe(true);
    expect(third.writes).toBe(0);
  });

  test("等待 25 小時後仍存在才丟錯，且錯誤不含 uid", async () => {
    let now = BASE_NOW;
    const db = createFakeFirestore({
      "clubCompMembers/t1": { members: { [UID]: true } },
    });
    const handler = makeHandler(db, () => now);

    const first = await handler(makeContext(null));
    expect(first.done).toBe(false);
    expect(first.scanCursor.phase).toBe("wait");

    now += 25 * 60 * 60 * 1000 - 60 * 1000;
    const beforeTimeout = await handler(makeContext(first.scanCursor));
    expect(beforeTimeout.done).toBe(false);

    now += 60 * 1000;
    let caught;
    try {
      await handler(makeContext(beforeTimeout.scanCursor));
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeDefined();
    expect(caught.code).toBe("club_comp_members_not_recomputed");
    expect(caught.message).not.toContain(UID);
    expect(JSON.stringify(caught)).not.toContain(UID);
  });

  test("分頁掃描 700 份文件，每輪不超過讀數上限，最後找到 t0500", async () => {
    let now = BASE_NOW;
    const initial = {};
    for (let i = 0; i < 700; i += 1) {
      const id = `t${String(i).padStart(4, "0")}`;
      initial[`clubCompMembers/${id}`] = {
        members: i === 500 ? { [UID]: true } : { [OTHER]: true },
      };
    }
    const db = createFakeFirestore(initial);
    const handler = makeHandler(db, () => now);

    let cursor = null;
    let last;
    for (let i = 0; i < 10; i += 1) {
      last = await handler(
        makeContext(cursor, {
          limits: { maxReads: 300, maxWrites: 400 },
        })
      );

      expect(last.writes).toBe(0);
      expect(last.reads).toBeLessThanOrEqual(300);

      if (last.scanCursor && last.scanCursor.phase === "wait") break;
      expect(last.done).toBe(false);
      cursor = last.scanCursor;
    }

    expect(last.scanCursor).toBeDefined();
    expect(last.scanCursor.phase).toBe("wait");
    expect(last.scanCursor.teamIds).toEqual(["t0500"]);
  });

  test("壞游標與未來 waitingSince 都當成從 scan 開頭重來", async () => {
    let now = BASE_NOW;
    const db = createFakeFirestore({
      "clubCompMembers/t1": { members: { [UID]: true } },
    });
    const handler = makeHandler(db, () => now);

    const badTeamIds = await handler(
      makeContext({ v: 1, phase: "wait", teamIds: "x" })
    );

    expect(badTeamIds.done).toBe(false);
    expect(badTeamIds.scanCursor.phase).toBe("wait");
    expect(badTeamIds.scanCursor.teamIds).toEqual(["t1"]);

    const futureWaitingSince = await handler(
      makeContext({
        v: 1,
        phase: "scan",
        after: "t9999",
        teamIds: ["bogus"],
        waitingSince: now + 1000,
      })
    );

    expect(futureWaitingSince.done).toBe(false);
    expect(futureWaitingSince.scanCursor.phase).toBe("wait");
    expect(futureWaitingSince.scanCursor.teamIds).toEqual(["t1"]);
  });

  test("canHandleRecompute 與參數驗證", async () => {
    expect(
      canHandleRecompute({ id: "main.club-comp-members", db: "main" })
    ).toBe(true);
    expect(
      canHandleRecompute({ id: "main.ops-summary", db: "main" })
    ).toBe(false);
    expect(
      canHandleRecompute({ id: "main.club-comp-members", db: "cp" })
    ).toBe(false);

    const db = createFakeFirestore();
    const handler = makeHandler(db, () => BASE_NOW);

    await expect(
      handler(makeContext(null, { locationId: "main.ops-summary" }))
    ).rejects.toMatchObject({ code: "not_recompute_location" });

    await expect(
      handler(makeContext(null, { uid: "U_TEST_alice001/evil" }))
    ).rejects.toMatchObject({ code: "invalid_uid" });
  });

  test("分派器可將位置表的 club-comp-members 列交給 recompute 處理函式", async () => {
    const entry = locations.entries.find(
      (item) => item.id === "main.club-comp-members"
    );
    expect(entry).toBeDefined();

    const db = createFakeFirestore();
    const handler = makeHandler(db, () => BASE_NOW);
    const dispatch = createStepDispatcher([
      { canHandle: canHandleRecompute, handle: handler },
    ]);

    const result = await dispatch(makeContext(null, { entry }));

    expect(result.done).toBe(true);
    expect(result.writes).toBe(0);
  });
});
