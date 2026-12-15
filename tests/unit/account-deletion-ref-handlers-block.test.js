"use strict";

const crypto = require("crypto");
const {
  createFakeFirestore,
  FieldValue,
  FieldPath,
} = require("./account-deletion-fake-db");
const {
  REF_LOCATIONS,
  createRefLocationHandler,
  transformBlockEdgeBlocked,
  transformReportReporter,
} = require("../../functions/account-deletion-ref-handlers");
const {
  loadLocationTable,
} = require("../../functions/account-deletion-locations");

const UID = "U_TEST_alice001";
const BOB = "U_TEST_bob00002";
const NEAR = "U_TEST_alice0012";
const SEED = "a".repeat(64);

function hashFn(text) {
  return crypto
    .createHash("sha256")
    .update(String(text), "utf8")
    .digest("hex");
}

function loadTable() {
  return loadLocationTable();
}

function setupHandler(db, table, nowVal) {
  const handler = createRefLocationHandler({
    db,
    FieldValue,
    FieldPath,
    now: () => nowVal,
    hashFn,
    table,
  });
  return {
    handler,
    call(id, opts = {}) {
      const entry =
        opts.entry !== undefined
          ? opts.entry
          : table.entries.find((e) => e.id === id) || null;
      return handler({
        uid: opts.uid !== undefined ? opts.uid : UID,
        seed: opts.seed !== undefined ? opts.seed : SEED,
        locationId: id,
        entry,
        scanCursor:
          opts.scanCursor !== undefined ? opts.scanCursor : null,
        limits: opts.limits || { maxReads: 300, maxWrites: 400 },
        deadlineMs:
          opts.deadlineMs !== undefined
            ? opts.deadlineMs
            : nowVal + 300000,
      });
    },
  };
}

function docRef(db, path) {
  const segments = path.split("/");
  let ref = db.collection(segments[0]).doc(segments[1]);
  for (let i = 2; i < segments.length; i += 2) {
    ref = ref.collection(segments[i]).doc(segments[i + 1]);
  }
  return ref;
}

async function seed(db, path, data) {
  const ref = docRef(db, path);
  await ref.set(data);
  return ref;
}

async function readDoc(db, path) {
  const snap = await docRef(db, path).get();
  return snap && snap.exists === true ? snap.data() : null;
}

function deepFreeze(value) {
  if (
    value &&
    typeof value === "object" &&
    !Object.isFrozen(value)
  ) {
    Object.freeze(value);
    for (const key of Object.keys(value)) {
      deepFreeze(value[key]);
    }
  }
  return value;
}

describe("account-deletion-ref-handlers block/report additions", () => {
  test("1. 新位置在 REF_LOCATIONS、凍結、位置表存在且 action 一致", () => {
    const table = loadTable();
    const expectedActions = {
      "main.block-edges.blocked": "remove_reference",
      "main.block-lists.others": "remove_reference",
      "main.reports.reporter": "anonymize_author",
    };

    for (const id of Object.keys(expectedActions)) {
      expect(REF_LOCATIONS[id]).toBeDefined();
      expect(Object.isFrozen(REF_LOCATIONS[id])).toBe(true);
      const entry = table.entries.find((e) => e.id === id);
      expect(entry).toBeDefined();
      expect(entry.action).toBe(expectedActions[id]);
    }

    const covered = REF_LOCATIONS["main.block-lists.others"];
    expect(covered.coveredBy).toBe("main.block-edges.blocked");
    const target = REF_LOCATIONS["main.block-edges.blocked"];
    expect(target.target).toBe("self");
    expect(typeof target.pair).toBe("function");
  });

  test("2. block-edges.blocked 刪邊並同步刪除封鎖者名單", async () => {
    const db = createFakeFirestore();
    const table = loadTable();
    const nowVal = 1700000000000;

    await seed(db, `blockEdges/${BOB}__${UID}`, {
      blockerUid: BOB,
      blockedUid: UID,
      createdAt: 1,
    });
    await seed(db, `users/${BOB}/pmMeta/blocks`, {
      list: {
        [UID]: { n: "A", p: "x", at: 1 },
        [NEAR]: { n: "N", p: "", at: 2 },
      },
      count: 2,
    });
    await seed(db, `blockEdges/${UID}__${BOB}`, {
      blockerUid: UID,
      blockedUid: BOB,
      createdAt: 2,
    });
    await seed(db, `blockEdges/${NEAR}__${BOB}`, {
      blockerUid: NEAR,
      blockedUid: BOB,
      createdAt: 3,
    });

    const { call } = setupHandler(db, table, nowVal);
    const result = await call("main.block-edges.blocked");
    expect(result.done).toBe(true);

    expect(await readDoc(db, `blockEdges/${BOB}__${UID}`)).toBeNull();
    const blocks = await readDoc(db, `users/${BOB}/pmMeta/blocks`);
    expect(blocks.list).toEqual({
      [NEAR]: { n: "N", p: "", at: 2 },
    });
    expect(blocks.count).toBe(1);
    expect(await readDoc(db, `blockEdges/${UID}__${BOB}`)).toEqual({
      blockerUid: UID,
      blockedUid: BOB,
      createdAt: 2,
    });
    expect(await readDoc(db, `blockEdges/${NEAR}__${BOB}`)).toEqual({
      blockerUid: NEAR,
      blockedUid: BOB,
      createdAt: 3,
    });

    const rerun = await call("main.block-edges.blocked");
    expect(rerun.done).toBe(true);
    expect(rerun.writes).toBe(0);
  });

  test("3. 名單不存在或沒有本人鍵時只刪邊、不建立名單文件", async () => {
    const table = loadTable();
    const nowVal = 1700000000100;

    {
      const db = createFakeFirestore();
      await seed(db, `blockEdges/${BOB}__${UID}`, {
        blockerUid: BOB,
        blockedUid: UID,
        createdAt: 1,
      });
      const { call } = setupHandler(db, table, nowVal);
      await call("main.block-edges.blocked");
      expect(await readDoc(db, `blockEdges/${BOB}__${UID}`)).toBeNull();
      expect(await readDoc(db, `users/${BOB}/pmMeta/blocks`)).toBeNull();
    }

    {
      const db = createFakeFirestore();
      await seed(db, `blockEdges/${BOB}__${UID}`, {
        blockerUid: BOB,
        blockedUid: UID,
        createdAt: 1,
      });
      await seed(db, `users/${BOB}/pmMeta/blocks`, {
        list: { [NEAR]: { n: "N", p: "", at: 2 } },
        count: 1,
      });
      const { call } = setupHandler(db, table, nowVal);
      await call("main.block-edges.blocked");
      expect(await readDoc(db, `blockEdges/${BOB}__${UID}`)).toBeNull();
      expect(await readDoc(db, `users/${BOB}/pmMeta/blocks`)).toEqual({
        list: { [NEAR]: { n: "N", p: "", at: 2 } },
        count: 1,
      });
    }
  });

  test("4. count 不是數字時改用剩餘鍵數", async () => {
    const db = createFakeFirestore();
    const table = loadTable();
    const nowVal = 1700000000200;

    await seed(db, `blockEdges/${BOB}__${UID}`, {
      blockerUid: BOB,
      blockedUid: UID,
      createdAt: 1,
    });
    await seed(db, `users/${BOB}/pmMeta/blocks`, {
      list: {
        [UID]: { n: "A", p: "x", at: 1 },
        [NEAR]: { n: "N", p: "", at: 2 },
      },
      count: "not-a-number",
    });

    const { call } = setupHandler(db, table, nowVal);
    await call("main.block-edges.blocked");

    const blocks = await readDoc(db, `users/${BOB}/pmMeta/blocks`);
    expect(blocks.count).toBe(1);
    expect(blocks.list).toEqual({
      [NEAR]: { n: "N", p: "", at: 2 },
    });
  });

  test("5. 交易失敗時邊與名單都不變，錯誤不含 uid", async () => {
    const db = createFakeFirestore();
    const table = loadTable();
    const nowVal = 1700000000300;

    await seed(db, `blockEdges/${BOB}__${UID}`, {
      blockerUid: BOB,
      blockedUid: UID,
      createdAt: 1,
    });
    await seed(db, `users/${BOB}/pmMeta/blocks`, {
      list: {
        [UID]: { n: "A", p: "x", at: 1 },
        [NEAR]: { n: "N", p: "", at: 2 },
      },
      count: 2,
    });

    const { call } = setupHandler(db, table, nowVal);
    db.failNext("runTransaction");

    let error = null;
    try {
      await call("main.block-edges.blocked");
    } catch (e) {
      error = e;
    }
    expect(error).toBeTruthy();
    expect(String(error.message || "")).not.toContain(UID);
    expect(String(error.code || "")).not.toContain(UID);

    expect(await readDoc(db, `blockEdges/${BOB}__${UID}`)).toEqual({
      blockerUid: BOB,
      blockedUid: UID,
      createdAt: 1,
    });
    expect(await readDoc(db, `users/${BOB}/pmMeta/blocks`)).toEqual({
      list: {
        [UID]: { n: "A", p: "x", at: 1 },
        [NEAR]: { n: "N", p: "", at: 2 },
      },
      count: 2,
    });
  });

  test("6. block-lists.others 不讀不寫", async () => {
    const db = createFakeFirestore();
    const table = loadTable();
    const nowVal = 1700000000400;
    const { call } = setupHandler(db, table, nowVal);

    const beforeReads = db.stats.reads;
    const result = await call("main.block-lists.others");
    expect(result).toEqual({ done: true, reads: 0, writes: 0 });
    expect(db.stats.reads).toBe(beforeReads);
  });

  test("7. reports.reporter 只換 reporterUid，其他欄位與文件 ID 不變", async () => {
    const db = createFakeFirestore();
    const table = loadTable();
    const nowVal = 1700000000500;

    await seed(db, "reports/r1", {
      reporterUid: UID,
      reportedUid: BOB,
      reason: "spam",
      detail: "x",
      ids: ["a"],
      expireAt: 123,
    });
    await seed(db, "reports/r2", {
      reporterUid: BOB,
      reportedUid: UID,
      reason: "other",
      detail: "y",
    });

    const { call } = setupHandler(db, table, nowVal);
    const result = await call("main.reports.reporter");
    expect(result.done).toBe(true);

    const r1 = await readDoc(db, "reports/r1");
    expect(r1.reporterUid.startsWith("anon_")).toBe(true);
    expect(r1.reportedUid).toBe(BOB);
    expect(r1.reason).toBe("spam");
    expect(r1.detail).toBe("x");
    expect(r1.ids).toEqual(["a"]);
    expect(r1.expireAt).toBe(123);

    expect(await readDoc(db, "reports/r2")).toEqual({
      reporterUid: BOB,
      reportedUid: UID,
      reason: "other",
      detail: "y",
    });
  });

  test("8. 沒有 pair 的位置不會呼叫 tx.delete，文件仍在", async () => {
    const db = createFakeFirestore();
    const table = loadTable();
    const nowVal = 1700000000600;

    await seed(db, "reports/r_keep", {
      reporterUid: UID,
      reportedUid: BOB,
      reason: "spam",
      detail: "keep",
    });

    const { call } = setupHandler(db, table, nowVal);
    const result = await call("main.reports.reporter");
    expect(result.done).toBe(true);

    const doc = await readDoc(db, "reports/r_keep");
    expect(doc).not.toBeNull();
    expect(doc.detail).toBe("keep");
    expect(doc.reporterUid.startsWith("anon_")).toBe(true);
  });

  test("9. 新 transform 對不含本人資料 skip，深凍結輸入不丟錯", () => {
    const env = {
      uid: UID,
      P: "已刪除會員",
      anonRecord: () => "anon_abc",
    };

    const noSelfEdge = deepFreeze({
      blockedUid: BOB,
      blockerUid: NEAR,
    });
    expect(transformBlockEdgeBlocked(noSelfEdge, env)).toEqual({
      skip: true,
    });

    const edge = deepFreeze({
      blockedUid: UID,
      blockerUid: BOB,
    });
    const pairData = deepFreeze({
      list: {
        [UID]: { n: "A", p: "x", at: 1 },
        [NEAR]: { n: "N", p: "", at: 2 },
      },
      count: 2,
    });
    const edgeResult = transformBlockEdgeBlocked(
      edge,
      { ...env, pairData }
    );
    expect(edgeResult).toEqual({
      deleteSelf: true,
      pairPatch: {
        list: { [NEAR]: { n: "N", p: "", at: 2 } },
        count: 1,
      },
    });
    expect(pairData.list[UID]).toEqual({ n: "A", p: "x", at: 1 });

    const noSelfReport = deepFreeze({
      reporterUid: BOB,
      reportedUid: UID,
    });
    expect(transformReportReporter(noSelfReport, env)).toEqual({
      skip: true,
    });

    const report = deepFreeze({
      reporterUid: UID,
      reportedUid: BOB,
      reason: "spam",
      detail: "x",
    });
    expect(transformReportReporter(report, env)).toEqual({
      patch: { reporterUid: "anon_abc" },
    });
    expect(report.reporterUid).toBe(UID);
  });
});
