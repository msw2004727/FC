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
const CAROL = "U_TEST_carol003";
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

function makeTransferDocs(carolUser) {
  const docs = {
    "pmGroups/g1": {
      name: "球友群",
      ownerUid: ALICE,
      memberUids: [ALICE, BOB, CAROL],
      status: "active",
    },
    [`pmGroups/g1/members/${ALICE}`]: {
      uid: ALICE,
      role: "owner",
      joinedSeq: 0,
    },
    [`pmGroups/g1/members/${BOB}`]: {
      uid: BOB,
      role: "member",
      joinedSeq: 5,
    },
    [`pmGroups/g1/members/${CAROL}`]: {
      uid: CAROL,
      role: "member",
      joinedSeq: 0,
    },
    [`users/${BOB}`]: { displayName: "Bob" },
  };
  if (carolUser !== undefined) {
    docs[`users/${CAROL}`] = carolUser;
  }
  return docs;
}

describe("account-deletion group owner handler", () => {
  test("A 擁有者移交：最早加入的有效成員接手、寄站內信、不寫系統訊息且冪等", async () => {
    const db = createFakeFirestore(makeTransferDocs({ displayName: "Carol" }));
    const deps = makeDeps(db);
    const handler = createDutyHandler(deps);

    const first = await handler(makeCtx());
    expect(first.done).toBe(true);

    const dump = db.dump();
    expect(dump["pmGroups/g1"].ownerUid).toBe(CAROL);
    expect(dump[`pmGroups/g1/members/${CAROL}`].role).toBe("owner");
    expect(dump["pmGroups/g1"].memberUids).toEqual([ALICE, BOB, CAROL]);

    const inboxPath = `users/${CAROL}/inbox/acctdel_${CASE_ID}_pmg_g1`;
    expect(dump[inboxPath]).toBeTruthy();
    expect(dump[inboxPath].body).toContain("球友群");

    expect(
      Object.keys(dump).filter((path) => path.startsWith("pmGroups/g1/messages/"))
    ).toEqual([]);

    expect(deps.writeAudit).toHaveBeenCalledTimes(1);
    expect(deps.writeAudit.mock.calls[0][0].action).toBe("pm_group_owner_transfer");

    const beforeSecond = db.dump();
    const second = await handler(makeCtx());
    expect(second.done).toBe(true);
    expect(second.writes).toBe(0);
    expect(db.dump()).toEqual(beforeSecond);
  });

  test.each([
    ["停權", { displayName: "Carol", isRestricted: true }],
    ["刪除流程中", { displayName: "Carol", accountDeletionPending: true }],
    ["刪除執行中", { displayName: "Carol", accountDeletionExecuting: true }],
    ["文件不存在", undefined],
  ])("B 跳過無效成員（%s）：改移交給 BOB", async (_label, carolUser) => {
    const db = createFakeFirestore(makeTransferDocs(carolUser));
    const handler = createDutyHandler(makeDeps(db));

    const result = await handler(makeCtx());
    expect(result.done).toBe(true);

    const dump = db.dump();
    expect(dump["pmGroups/g1"].ownerUid).toBe(BOB);
    expect(dump[`pmGroups/g1/members/${BOB}`].role).toBe("owner");
    expect(
      dump[`users/${BOB}/inbox/acctdel_${CASE_ID}_pmg_g1`]
    ).toBeTruthy();
  });

  test("C 找不到有效成員：丟 pm_group_no_valid_member 且資料不變、錯誤不含本人 uid", async () => {
    const docs = makeTransferDocs({
      displayName: "Carol",
      isRestricted: true,
    });
    docs[`users/${BOB}`] = { displayName: "Bob", isRestricted: true };
    const db = createFakeFirestore(docs);
    const before = db.dump();
    const handler = createDutyHandler(makeDeps(db));

    let caught = null;
    try {
      await handler(makeCtx());
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeTruthy();
    expect(caught.code).toBe("pm_group_no_valid_member");
    expect(String(caught.message)).not.toContain(ALICE);
    expect(JSON.stringify(caught)).not.toContain(ALICE);
    expect(db.dump()).toEqual(before);
  });

  test("C2 交易內重讀：頁查詢之後最早成員退出、另一位被停權，交易以重讀結果移交", async () => {
    const docs = makeTransferDocs({ displayName: "Carol" });
    const DAVE = "U_TEST_dave0004";
    docs["pmGroups/g1"].memberUids = [ALICE, BOB, CAROL, DAVE];
    docs[`pmGroups/g1/members/${DAVE}`] = { uid: DAVE, role: "member", joinedSeq: 9 };
    docs[`users/${DAVE}`] = { displayName: "Dave" };
    const db = createFakeFirestore(docs);
    const origRun = db.runTransaction.bind(db);
    let mutated = false;
    db.runTransaction = async (fn) => {
      if (!mutated) {
        mutated = true;
        const batch = db.batch();
        batch.update(db.collection("pmGroups").doc("g1"), { memberUids: [ALICE, BOB, DAVE] });
        batch.delete(db.collection("pmGroups").doc("g1").collection("members").doc(CAROL));
        batch.update(db.collection("users").doc(BOB), { isRestricted: true });
        await batch.commit();
      }
      return origRun(fn);
    };
    const handler = createDutyHandler(makeDeps(db));

    const result = await handler(makeCtx());
    expect(result.done).toBe(true);
    const dump = db.dump();
    expect(dump["pmGroups/g1"].ownerUid).toBe(DAVE);
    expect(dump[`pmGroups/g1/members/${DAVE}`].role).toBe("owner");
    expect(dump[`users/${DAVE}/inbox/acctdel_${CASE_ID}_pmg_g1`]).toBeTruthy();
    expect(dump[`users/${CAROL}/inbox/acctdel_${CASE_ID}_pmg_g1`]).toBeUndefined();
    expect(dump[`users/${BOB}/inbox/acctdel_${CASE_ID}_pmg_g1`]).toBeUndefined();
  });

  test("C3 移交與站內信同一交易：提交失敗時群組、新擁有者成員文件、站內信都不寫，重跑才完成", async () => {
    const db = createFakeFirestore(makeTransferDocs({ displayName: "Carol" }));
    const before = db.dump();
    const origRun = db.runTransaction.bind(db);
    let failOnce = true;
    db.runTransaction = async (fn) => {
      if (failOnce) {
        failOnce = false;
        return origRun(async (tx) => {
          await fn(tx);
          const error = new Error("commit aborted");
          error.code = "aborted";
          throw error;
        });
      }
      return origRun(fn);
    };
    const deps = makeDeps(db);
    const handler = createDutyHandler(deps);

    await expect(handler(makeCtx())).rejects.toMatchObject({ code: "aborted" });
    expect(db.dump()).toEqual(before);
    expect(deps.writeAudit).not.toHaveBeenCalled();

    const retry = await handler(makeCtx());
    expect(retry.done).toBe(true);
    const dump = db.dump();
    expect(dump["pmGroups/g1"].ownerUid).toBe(CAROL);
    expect(dump[`users/${CAROL}/inbox/acctdel_${CASE_ID}_pmg_g1`]).toBeTruthy();
  });

  test("C4 交易重試：讀數只計最後一次嘗試，與不重試時相同", async () => {
    const plainDb = createFakeFirestore(makeTransferDocs({ displayName: "Carol" }));
    const plain = await createDutyHandler(makeDeps(plainDb))(makeCtx());

    const db = createFakeFirestore(makeTransferDocs({ displayName: "Carol" }));
    const origRun = db.runTransaction.bind(db);
    db.runTransaction = async (fn) =>
      origRun(async (tx) => {
        const discard = {
          get: (ref) => tx.get(ref),
          set: () => {},
          update: () => {},
          delete: () => {},
          create: () => {},
        };
        await fn(discard);
        return fn(tx);
      });
    const retried = await createDutyHandler(makeDeps(db))(makeCtx());

    expect(retried.done).toBe(true);
    expect(retried.reads).toBe(plain.reads);
    expect(retried.writes).toBe(plain.writes);
    expect(db.dump()).toEqual(plainDb.dump());
  });

  test("D 只剩本人：分批刪除整組與子集合，不影響別人且不寄站內信", async () => {
    const initial = {
      "pmGroups/g2": {
        ownerUid: ALICE,
        memberUids: [ALICE],
        status: "active",
      },
      [`pmGroups/g2/members/${ALICE}`]: {
        uid: ALICE,
        role: "owner",
        joinedSeq: 0,
      },
      "pmGroups/g9": {
        ownerUid: BOB,
        memberUids: [BOB],
        status: "active",
      },
      "pmGroups/g9/messages/m001": {
        body: "別人的訊息",
      },
    };
    for (let i = 0; i < 250; i += 1) {
      const mid = `m${String(i).padStart(3, "0")}`;
      initial[`pmGroups/g2/messages/${mid}`] = { body: `訊息 ${i}` };
    }

    const db = createFakeFirestore(initial);
    const handler = createDutyHandler(makeDeps(db));

    let cursor = null;
    let lastResult = null;
    for (let i = 0; i < 20; i += 1) {
      const result = await handler(
        makeCtx({
          scanCursor: cursor,
          limits: { maxReads: 120, maxWrites: 120 },
        })
      );
      expect(result.reads).toBeLessThanOrEqual(120);
      expect(result.writes).toBeLessThanOrEqual(120);
      lastResult = result;
      if (result.done) break;
      cursor = result.scanCursor;
      expect(cursor).toBeTruthy();
    }

    expect(lastResult).toBeTruthy();
    expect(lastResult.done).toBe(true);

    const dump = db.dump();
    expect(
      Object.keys(dump).some(
        (path) => path === "pmGroups/g2" || path.startsWith("pmGroups/g2/")
      )
    ).toBe(false);
    expect(dump["pmGroups/g9"]).toEqual(initial["pmGroups/g9"]);
    expect(dump["pmGroups/g9/messages/m001"]).toEqual(
      initial["pmGroups/g9/messages/m001"]
    );
    expect(Object.keys(dump).some((path) => path.includes("/inbox/"))).toBe(false);
  });

  test("D2 整組刪除空窗有人被加入：交易內重讀後不刪群組、丟 pm_group_purge_raced 且不含本人 uid（§3.1815）", async () => {
    const db = createFakeFirestore({
      "pmGroups/g2": { ownerUid: ALICE, memberUids: [ALICE], status: "active" },
      [`pmGroups/g2/members/${ALICE}`]: { uid: ALICE, role: "owner", joinedSeq: 0 },
      "pmGroups/g2/messages/m1": { body: "a" },
    });
    const origRun = db.runTransaction.bind(db);
    let txCalls = 0;
    db.runTransaction = async (fn) => {
      txCalls += 1;
      if (txCalls === 1) {
        const batch = db.batch();
        batch.update(db.collection("pmGroups").doc("g2"), { memberUids: [ALICE, BOB] });
        batch.set(db.collection("pmGroups").doc("g2").collection("members").doc(BOB), {
          uid: BOB,
          role: "member",
          joinedSeq: 1,
        });
        await batch.commit();
      }
      return origRun(fn);
    };
    const handler = createDutyHandler(makeDeps(db));

    let caught = null;
    try {
      await handler(makeCtx());
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeTruthy();
    expect(caught.code).toBe("pm_group_purge_raced");
    expect(String(caught.code)).not.toContain(ALICE);
    expect(String(caught.message)).not.toContain(ALICE);
    expect(txCalls).toBe(1);
    const dump = db.dump();
    expect(dump["pmGroups/g2"].memberUids).toEqual([ALICE, BOB]);
    expect(dump["pmGroups/g2"].ownerUid).toBe(ALICE);
    expect(dump[`pmGroups/g2/members/${BOB}`]).toBeTruthy();
    expect(Object.keys(dump).some((path) => path.includes("/inbox/"))).toBe(false);
  });

  test("D3 整組刪除交易：群組文件已不存在時視為完成、不重複計寫入", async () => {
    const db = createFakeFirestore({
      "pmGroups/g2": { ownerUid: ALICE, memberUids: [ALICE], status: "active" },
    });
    const origRun = db.runTransaction.bind(db);
    db.runTransaction = async (fn) => {
      const batch = db.batch();
      batch.delete(db.collection("pmGroups").doc("g2"));
      await batch.commit();
      return origRun(fn);
    };
    const result = await createDutyHandler(makeDeps(db))(makeCtx());
    expect(result.done).toBe(true);
    expect(result.writes).toBe(0);
    expect(db.dump()["pmGroups/g2"]).toBeUndefined();
  });

  test("E2 軟刪除且擁有者是本人：owner 階段撿到並整組刪除", async () => {
    const db = createFakeFirestore({
      "pmGroups/g3": {
        ownerUid: ALICE,
        memberUids: [],
        status: "deleted",
      },
      "pmGroups/g3/messages/m1": { body: "a" },
      "pmGroups/g3/messages/m2": { body: "b" },
    });
    const handler = createDutyHandler(makeDeps(db));

    const result = await handler(makeCtx());
    expect(result.done).toBe(true);

    const dump = db.dump();
    expect(
      Object.keys(dump).some(
        (path) => path === "pmGroups/g3" || path.startsWith("pmGroups/g3/")
      )
    ).toBe(false);
  });

  test("F 一般成員：不動作、冪等", async () => {
    const db = createFakeFirestore({
      "pmGroups/g4": {
        ownerUid: BOB,
        memberUids: [ALICE, BOB],
      },
    });
    const before = db.dump();
    const handler = createDutyHandler(makeDeps(db));

    const first = await handler(makeCtx());
    expect(first.done).toBe(true);
    expect(first.writes).toBe(0);
    expect(db.dump()).toEqual(before);

    const second = await handler(makeCtx());
    expect(second.done).toBe(true);
    expect(second.writes).toBe(0);
    expect(db.dump()).toEqual(before);
  });

  test("G 分頁：低讀數上限下逐頁完成且資料不變", async () => {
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
    for (let i = 0; i < 40; i += 1) {
      const result = await handler(
        makeCtx({
          scanCursor: cursor,
          limits: { maxReads: 50, maxWrites: 400 },
        })
      );
      expect(result.reads).toBeLessThanOrEqual(50);
      lastResult = result;
      if (result.done) break;
      cursor = result.scanCursor;
      expect(cursor).toBeTruthy();
    }

    expect(lastResult).toBeTruthy();
    expect(lastResult.done).toBe(true);
    expect(db.dump()).toEqual(before);
  });

  test("H 舊格式游標：忽略舊 after，從頭開始並完成移交", async () => {
    const db = createFakeFirestore(makeTransferDocs({ displayName: "Carol" }));
    const handler = createDutyHandler(makeDeps(db));

    const result = await handler(
      makeCtx({ scanCursor: { v: 1, after: "zzz" } })
    );
    expect(result.done).toBe(true);
    expect(db.dump()["pmGroups/g1"].ownerUid).toBe(CAROL);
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
