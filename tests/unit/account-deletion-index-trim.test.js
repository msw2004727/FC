"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const {
  createFakeFirestore,
  FieldValue,
  FieldPath,
} = require("./account-deletion-fake-db");

const scan = require("../../functions/account-deletion-scan-handlers");
const ref = require("../../functions/account-deletion-ref-handlers");
const {
  loadLocationTable,
} = require("../../functions/account-deletion-locations");
const {
  deriveAnonymousId,
} = require("../../functions/account-deletion-plan");

const UID = "U_TEST_alice001";
const BOB = "U_TEST_bob00002";
const SEED = "s".repeat(64);

function hashFn(text) {
  return crypto
    .createHash("sha256")
    .update(String(text), "utf8")
    .digest("hex");
}

function createScanHandler(db) {
  return scan.createScanLocationHandler({
    db,
    FieldPath,
    FieldValue,
    now: () => 0,
    hashFn,
  });
}

async function runScanToDone(
  db,
  locationId,
  limits = { maxReads: 300, maxWrites: 400 },
  onRun = null
) {
  const handler = createScanHandler(db);
  let scanCursor = null;
  let totalReads = 0;
  let totalWrites = 0;

  for (let i = 0; i < 20; i += 1) {
    const result = await handler({
      uid: UID,
      seed: SEED,
      locationId,
      entry: null,
      scanCursor,
      limits,
      deadlineMs: Infinity,
    });
    if (typeof onRun === "function") onRun(result, scanCursor);
    totalReads += result.reads;
    totalWrites += result.writes;
    if (result.done) {
      return {
        done: true,
        reads: totalReads,
        writes: totalWrites,
        runs: i + 1,
      };
    }
    if (
      result.writes === 0 &&
      JSON.stringify(result.scanCursor) === JSON.stringify(scanCursor)
    ) {
      throw new Error("scan made no progress");
    }
    scanCursor = result.scanCursor;
  }
  throw new Error("scan did not finish");
}

async function runRefToDone(db, table, locationId) {
  const handler = ref.createRefLocationHandler({
    db,
    FieldValue,
    FieldPath,
    now: () => 0,
    hashFn,
    table,
  });
  const entry = table.entries.find((item) => item.id === locationId) || null;
  let scanCursor = null;
  let totalReads = 0;
  let totalWrites = 0;
  let last = null;

  for (let i = 0; i < 20; i += 1) {
    last = await handler({
      uid: UID,
      seed: SEED,
      locationId,
      entry,
      scanCursor,
      limits: { maxReads: 300, maxWrites: 400 },
      deadlineMs: Infinity,
    });
    totalReads += last.reads;
    totalWrites += last.writes;
    if (last.done) {
      return {
        ...last,
        reads: totalReads,
        writes: totalWrites,
      };
    }
    scanCursor = last.scanCursor;
  }
  throw new Error("ref location did not finish");
}

const { buildExecutionLocations } = require("../../functions/account-deletion-phases");

describe("account-deletion-index-trim", () => {
  test("a. coursePlans 全掃讀數、分頁進度與路徑限制", async () => {
    const initial = {};
    for (let i = 0; i < 650; i += 1) {
      const data = { marker: i };
      if (i % 3 === 0) data.rosterAgentUids = [UID, BOB];
      if (i % 17 === 1) data.responsibleAgentUid = UID;
      initial[`teams/t${i}/coursePlans/p${i}`] = data;
    }
    const mismatch = {
      "teams/x/other/p0": { rosterAgentUids: [UID] },
      "teams/x/other/p1": { rosterAgentUid: UID },
      "teams/x/other/p2": { responsibleAgentUids: [UID] },
      "clubs/c/coursePlans/p": { rosterAgentUid: UID },
    };
    Object.assign(initial, mismatch);

    const db = createFakeFirestore(initial);
    const result = await runScanToDone(
      db,
      "main.teams.course-plans.agents",
      { maxReads: 300, maxWrites: 400 },
      (run, oldCursor) => {
        expect(run.reads).toBeLessThanOrEqual(300);
        const changedCursor =
          JSON.stringify(run.scanCursor) !== JSON.stringify(oldCursor);
        expect(run.done || run.writes > 0 || changedCursor).toBe(true);
      }
    );
    expect(result.done).toBe(true);

    const dump = db.dump();
    for (let i = 0; i < 650; i += 1) {
      const d = dump[`teams/t${i}/coursePlans/p${i}`];
      expect(JSON.stringify(d)).not.toContain(UID);
    }
    for (const [docPath, original] of Object.entries(mismatch)) {
      expect(dump[docPath]).toEqual(original);
    }
  });

  test("b. applications 全掃三欄換匿名值、非 tournaments 不動、重跑零寫", async () => {
    const db = createFakeFirestore({
      "tournaments/t1/applications/a1": {
        requestedByUid: UID,
        requestedByName: "R",
      },
      "tournaments/t2/applications/a2": {
        reviewedByUid: UID,
        reviewedByName: "V",
      },
      "tournaments/t3/applications/a3": {
        removedByUid: UID,
        removedByName: "X",
      },
      "teams/t1/applications/a1": {
        requestedByUid: UID,
        note: "keep",
      },
    });

    await runScanToDone(db, "main.tournaments.applications");
    const dump = db.dump();
    expect(dump["tournaments/t1/applications/a1"].requestedByUid).toMatch(/^anon_/);
    expect(dump["tournaments/t2/applications/a2"].reviewedByUid).toMatch(/^anon_/);
    expect(dump["tournaments/t3/applications/a3"].removedByUid).toMatch(/^anon_/);
    expect(dump["teams/t1/applications/a1"].requestedByUid).toBe(UID);

    const second = await runScanToDone(db, "main.tournaments.applications");
    expect(second.writes).toBe(0);
  });

  test("c. sessionEventLinks 由 management courseLink 同一交易推導", async () => {
    const mapping = {
      teamId: "t1",
      planId: "p1",
      sessionId: "s1",
      createdByUid: BOB,
      rebuiltByUid: UID,
    };
    const db = createFakeFirestore({
      "events/e1/management/courseLink": { ...mapping },
      "teams/t1/coursePlans/p1/sessionEventLinks/s1": { ...mapping },
    });
    const table = loadLocationTable();
    const result = await runRefToDone(
      db,
      table,
      "main.events.management"
    );
    expect(result.done).toBe(true);
    expect(result.writes).toBe(2);

    const expected = deriveAnonymousId({
      seed: SEED,
      locationId: "main.events.management",
      index: ref.recordAnonIndex(
        SEED,
        "events/e1/management/courseLink",
        hashFn
      ),
      hashFn,
    });
    const dump = db.dump();
    const management = dump["events/e1/management/courseLink"];
    const link = dump["teams/t1/coursePlans/p1/sessionEventLinks/s1"];
    expect(management.rebuiltByUid).toBe(expected);
    expect(link.rebuiltByUid).toBe(expected);
    expect(management.createdByUid).toBe(BOB);
    expect(link.createdByUid).toBe(BOB);
  });

  test("d. 推導不越界：link 非本人、非 courseLink、link 不存在", async () => {
    const mapping = {
      teamId: "t1",
      planId: "p1",
      sessionId: "s1",
      createdByUid: BOB,
      rebuiltByUid: UID,
    };
    const table = loadLocationTable();

    const db1 = createFakeFirestore({
      "events/e1/management/courseLink": { ...mapping },
      "teams/t1/coursePlans/p1/sessionEventLinks/s1": {
        ...mapping,
        rebuiltByUid: BOB,
      },
    });
    const r1 = await runRefToDone(db1, table, "main.events.management");
    expect(r1.writes).toBe(1);
    const d1 = db1.dump();
    expect(d1["events/e1/management/courseLink"].rebuiltByUid).not.toBe(UID);
    expect(
      d1["teams/t1/coursePlans/p1/sessionEventLinks/s1"].rebuiltByUid
    ).toBe(BOB);

    const db2 = createFakeFirestore({
      "events/e2/management/other": { ...mapping },
      "teams/t1/coursePlans/p1/sessionEventLinks/s1": { ...mapping },
    });
    const r2 = await runRefToDone(db2, table, "main.events.management");
    expect(r2.writes).toBe(1);
    const d2 = db2.dump();
    expect(d2["events/e2/management/other"].rebuiltByUid).not.toBe(UID);
    expect(
      d2["teams/t1/coursePlans/p1/sessionEventLinks/s1"].rebuiltByUid
    ).toBe(UID);

    const db3 = createFakeFirestore({
      "events/e1/management/courseLink": { ...mapping },
    });
    const r3 = await runRefToDone(db3, table, "main.events.management");
    expect(r3.writes).toBe(0);
    const d3 = db3.dump();
    expect(d3["events/e1/management/courseLink"].rebuiltByUid).toBe(UID);
    expect(
      d3["teams/t1/coursePlans/p1/sessionEventLinks/s1"]
    ).toBeUndefined();
  });

  test("c2. courseLink 自訂 teamId 推導不到：只換 createdByUid、保留 rebuiltByUid、不寫 link", async () => {
    const db = createFakeFirestore({
      "events/e1/management/courseLink": {
        teamId: "custom-team",
        planId: "p1",
        sessionId: "s1",
        createdByUid: UID,
        rebuiltByUid: UID,
      },
      "teams/t1/coursePlans/p1/sessionEventLinks/s1": {
        rebuiltByUid: UID,
        marker: "other",
      },
    });
    const table = loadLocationTable();
    const result = await runRefToDone(db, table, "main.events.management");
    expect(result.done).toBe(true);
    const dump = db.dump();
    const management = dump["events/e1/management/courseLink"];
    expect(management.createdByUid).toMatch(/^anon_/);
    expect(management.rebuiltByUid).toBe(UID);
    expect(dump["teams/t1/coursePlans/p1/sessionEventLinks/s1"]).toEqual({
      rebuiltByUid: UID,
      marker: "other",
    });
    expect(
      dump["teams/custom-team/coursePlans/p1/sessionEventLinks/s1"]
    ).toBeUndefined();
  });

  test("e. firestore.indexes.json 已移除指定 collectionGroup 索引", () => {
    const overrides = JSON.parse(
      fs.readFileSync(
        path.join(__dirname, "../../firestore.indexes.json"),
        "utf8"
      )
    ).fieldOverrides;
    const has = (group, field) =>
      overrides.some(
        (item) =>
          item.collectionGroup === group && item.fieldPath === field
      );

    expect(has("applications", "reviewedByUid")).toBe(false);
    expect(has("applications", "removedByUid")).toBe(false);
    // §3.1808 第 4 題：孤兒索引（執行器改全掃後無 collectionGroup 查詢）
    expect(has("applications", "requestedByUid")).toBe(false);
    expect(has("sessionEventLinks", "rebuiltByUid")).toBe(false);
    expect(has("coursePlans", "rosterAgentUid")).toBe(false);
    expect(has("coursePlans", "responsibleAgentUid")).toBe(false);
    expect(has("coursePlans", "rosterAgentUids")).toBe(false);
    expect(has("coursePlans", "responsibleAgentUids")).toBe(false);
    expect(has("members", "addedByUid")).toBe(true);
  });

  test("f. applications 與 coursePlans 只由 scan 認領", () => {
    const table = loadLocationTable();
    const targets = [
      "main.tournaments.applications",
      "main.teams.course-plans.agents",
    ];
    for (const id of targets) {
      const entry = table.entries.find((item) => item.id === id);
      expect(entry).toBeDefined();
      expect(scan.canHandleScan(entry)).toBe(true);
      expect(ref.canHandleRef(entry)).toBe(false);
    }

    const built = buildExecutionLocations({ entries: table.entries });
    const ids = new Set([...built.delete_in_shared, ...built.deidentify]);
    for (const id of targets) {
      expect(ids.has(id)).toBe(true);
    }
  });
});
