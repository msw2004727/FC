"use strict";

// W9（顧問 §3.1832 設計通過；§3.1828、§3.1829）：刪除帳號保留列收尾（主庫部分）
const crypto = require("crypto");
const { createFakeFirestore, FieldValue, FieldPath } = require("./account-deletion-fake-db");
const ref = require("../../functions/account-deletion-ref-handlers");
const { loadLocationTable } = require("../../functions/account-deletion-locations");
const { createPhaseRunner, PHASE_NOTICES } = require("../../functions/account-deletion-phases");

const UID = "U_TEST_alice001";
const BOB = "U_TEST_bob00002";
const NEAR = "U_TEST_alice0012";
const SEED = "w".repeat(64);
const NOW = 1700000000000;

function hashFn(text) {
  return crypto.createHash("sha256").update(String(text), "utf8").digest("hex");
}

function makeRefHandler(db, table) {
  return ref.createRefLocationHandler({ db, FieldValue, FieldPath, now: () => NOW, hashFn, table });
}

async function runRef(db, table, locationId, opts = {}) {
  const handler = makeRefHandler(db, table);
  const entry = table.entries.find((e) => e.id === locationId) || null;
  let scanCursor = null;
  let reads = 0;
  let writes = 0;
  for (let i = 0; i < 30; i += 1) {
    const res = await handler({
      uid: opts.uid || UID,
      seed: SEED,
      locationId,
      entry,
      scanCursor,
      limits: opts.limits || { maxReads: 300, maxWrites: 400 },
      deadlineMs: NOW + 300000,
    });
    reads += res.reads;
    writes += res.writes;
    if (res.done) return { ...res, reads, writes };
    scanCursor = res.scanCursor;
  }
  throw new Error("did not finish");
}

describe("W9 main.ops-monitor：監看狀態移除本人", () => {
  const table = loadLocationTable();

  test("位置表：remove_reference、不計數；由 ref 處理函式認領", () => {
    const entry = table.entries.find((e) => e.id === "main.ops-monitor");
    expect(entry.action).toBe("remove_reference");
    expect(entry.query).toEqual({ kind: "uncounted" });
    expect(ref.canHandleRef(entry)).toBe(true);
    expect(ref.OPS_MONITOR_DOC_PATHS).toEqual([
      "opsMonitorState/registrationCallableHealth",
      "opsMonitorState/registrationSyntheticSmoke",
      "opsMonitorConfig/registrationSyntheticSmoke",
    ]);
  });

  test("只拿掉本人樣本、他人與相近 uid 保留；smokeUid 是本人清空並回報 notice；重跑零寫", async () => {
    const db = createFakeFirestore({
      "opsMonitorState/registrationCallableHealth": {
        status: "ok",
        recentErrorCount: 3,
        recentErrors: [{ id: "e1", uid: UID }, { id: "e2", uid: BOB }, { id: "e3", uid: NEAR }],
      },
      "opsMonitorState/registrationSyntheticSmoke": {
        status: "ok",
        config: { enabled: true, mode: "dry_run", eventId: "ev1", smokeUid: UID },
      },
      "opsMonitorConfig/registrationSyntheticSmoke": { enabled: true, eventId: "ev1", smokeUid: UID },
      "opsMonitorState/other": { recentErrors: [{ uid: UID }] },
    });
    const first = await runRef(db, table, "main.ops-monitor");
    expect(first).toMatchObject({ done: true, writes: 3, notice: "ops_monitor_smoke_reset" });
    const dump = db.dump();
    expect(dump["opsMonitorState/registrationCallableHealth"].recentErrors).toEqual([
      { id: "e2", uid: BOB },
      { id: "e3", uid: NEAR },
    ]);
    expect(dump["opsMonitorState/registrationCallableHealth"].recentErrorCount).toBe(3);
    expect(dump["opsMonitorState/registrationSyntheticSmoke"].config).toEqual({
      enabled: true, mode: "dry_run", eventId: "ev1", smokeUid: "",
    });
    expect(dump["opsMonitorConfig/registrationSyntheticSmoke"]).toEqual({ enabled: true, eventId: "ev1", smokeUid: "" });
    // 固定三份以外的文件不碰
    expect(dump["opsMonitorState/other"]).toEqual({ recentErrors: [{ uid: UID }] });

    const second = await runRef(db, table, "main.ops-monitor");
    expect(second.writes).toBe(0);
    expect(second.notice).toBeUndefined();
  });

  test("smokeUid 是別人：不清、不回報 notice；文件不存在略過", async () => {
    const db = createFakeFirestore({
      "opsMonitorConfig/registrationSyntheticSmoke": { smokeUid: BOB },
    });
    const res = await runRef(db, table, "main.ops-monitor");
    expect(res).toMatchObject({ done: true, writes: 0, reads: 3 });
    expect(res.notice).toBeUndefined();
    expect(db.dump()["opsMonitorConfig/registrationSyntheticSmoke"]).toEqual({ smokeUid: BOB });
  });

  test("預算不足三份：不動任何文件、回 done:false", async () => {
    const db = createFakeFirestore({
      "opsMonitorConfig/registrationSyntheticSmoke": { smokeUid: UID },
    });
    const handler = makeRefHandler(db, table);
    const res = await handler({
      uid: UID, seed: SEED, locationId: "main.ops-monitor",
      entry: table.entries.find((e) => e.id === "main.ops-monitor"),
      scanCursor: null, limits: { maxReads: 2, maxWrites: 400 }, deadlineMs: NOW + 300000,
    });
    expect(res).toEqual({ done: false, reads: 0, writes: 0, scanCursor: null });
    expect(db.dump()["opsMonitorConfig/registrationSyntheticSmoke"]).toEqual({ smokeUid: UID });
  });

  test("transform 不改傳入資料", () => {
    const data = Object.freeze({ recentErrors: Object.freeze([Object.freeze({ uid: UID })]), smokeUid: UID });
    const out = ref.transformOpsMonitor(data, { uid: UID });
    expect(out).toEqual({ patch: { recentErrors: [], smokeUid: "" }, notice: "ops_monitor_smoke_reset" });
    expect(ref.transformOpsMonitor({ smokeUid: "" }, { uid: UID })).toEqual({ skip: true });
  });

  test("執行框架：notice 記 warn（不含 uid），白名單外的 notice 轉需人工", async () => {
    expect(PHASE_NOTICES).toEqual(["ops_monitor_smoke_reset"]);
    const caseRef = "accountDeletionRequests/c1";
    const makeDb = () => createFakeFirestore({
      [caseRef]: { state: "executing", execCursor: "step3_ready", leaseUntil: 5, execDone: [] },
    });
    const run = async (notice) => {
      const db = makeDb();
      const warns = [];
      const logger = { warn: (...a) => warns.push(a), info: () => {}, error: () => {} };
      // 順序約束要求 error-logs 同表出現
      const entries = table.entries.filter((e) => e.id === "main.ops-monitor" || e.id === "main.error-logs");
      const handle = async (ctx) => (ctx.locationId === "main.ops-monitor"
        ? { done: true, reads: 3, writes: 1, notice }
        : { done: true, reads: 1, writes: 0 });
      const runner = createPhaseRunner({
        db, FieldValue, logger, now: () => NOW,
        table: { entries },
        handlers: new Proxy({}, { get: () => handle }),
      });
      const out = await runner({ ref: db.doc(caseRef), uid: UID, caseId: "DR-0001-AAAA", myLease: 5, startedAtMs: NOW });
      return { out, warns, db };
    };
    const ok = await run("ops_monitor_smoke_reset");
    expect(ok.out.outcome).toBe("phases_done");
    const noticeLogs = ok.warns.filter((w) => w[0] === "[accountDeletionPhases] location notice");
    expect(noticeLogs).toHaveLength(1);
    expect(noticeLogs[0][1]).toMatchObject({ caseId: "DR-0001-AAAA", locationId: "main.ops-monitor", notice: "ops_monitor_smoke_reset" });
    expect(JSON.stringify(ok.warns)).not.toContain(UID);

    const bad = await run("other_notice");
    expect(bad.out).toMatchObject({ outcome: "failed", code: "bad_handler_result", failedLocation: "main.ops-monitor" });
  });
});
