"use strict";

// W9（顧問 §3.1832 設計通過；§3.1828、§3.1829）：刪除帳號保留列收尾（主庫部分）
const crypto = require("crypto");
const { createFakeFirestore, FieldValue, FieldPath } = require("./account-deletion-fake-db");
const ref = require("../../functions/account-deletion-ref-handlers");
const { loadLocationTable } = require("../../functions/account-deletion-locations");
const { createPhaseRunner } = require("../../functions/account-deletion-phases");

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

  test("只拿掉本人樣本、他人與相近 uid 保留；smokeUid 是本人：三份都改完才轉需人工；續跑零寫直接過", async () => {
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
    let err = null;
    try {
      await runRef(db, table, "main.ops-monitor");
    } catch (e) {
      err = e;
    }
    // §3.1836 B：監看帳號需重設 → 轉需人工；錯誤不帶 uid
    expect(err).toBeTruthy();
    expect(err.code).toBe("ops_monitor_smoke_reset");
    expect(JSON.stringify(err)).not.toContain(UID);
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

    // 站長續跑：資料已改完，零寫、不再轉人工
    const second = await runRef(db, table, "main.ops-monitor");
    expect(second).toMatchObject({ done: true, writes: 0 });
    expect(db.dump()).toEqual(dump);
  });

  test("只有樣本、監看帳號不是本人：改完直接過，不轉人工", async () => {
    const db = createFakeFirestore({
      "opsMonitorState/registrationCallableHealth": { recentErrors: [{ uid: UID }, { uid: BOB }] },
      "opsMonitorConfig/registrationSyntheticSmoke": { smokeUid: BOB },
    });
    const res = await runRef(db, table, "main.ops-monitor");
    expect(res).toMatchObject({ done: true, writes: 1, reads: 3 });
    expect(db.dump()["opsMonitorState/registrationCallableHealth"].recentErrors).toEqual([{ uid: BOB }]);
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

  test("執行框架：轉需人工時失敗位置記 main.ops-monitor、warn 不含 uid；續跑同一件直接完成", async () => {
    const caseRef = "accountDeletionRequests/c1";
    const db = createFakeFirestore({
      [caseRef]: { state: "executing", execCursor: "step3_ready", leaseUntil: 5, execDone: [] },
      "opsMonitorConfig/registrationSyntheticSmoke": { smokeUid: UID },
    });
    const warns = [];
    const logger = { warn: (...a) => warns.push(a), info: () => {}, error: () => {} };
    // 順序約束要求 error-logs 同表出現
    const entries = table.entries.filter((e) => e.id === "main.ops-monitor" || e.id === "main.error-logs");
    const refHandler = makeRefHandler(db, table);
    const handle = async (ctx) => (ctx.locationId === "main.ops-monitor"
      ? refHandler({ ...ctx, seed: SEED })
      : { done: true, reads: 1, writes: 0 });
    const runner = createPhaseRunner({
      db, FieldValue, logger, now: () => NOW,
      table: { entries },
      handlers: new Proxy({}, { get: () => handle }),
    });
    const args = { ref: db.doc(caseRef), uid: UID, caseId: "DR-0001-AAAA", myLease: 5, startedAtMs: NOW };
    const first = await runner(args);
    expect(first).toMatchObject({ outcome: "failed", code: "ops_monitor_smoke_reset", failedLocation: "main.ops-monitor" });
    expect(JSON.stringify(warns)).not.toContain(UID);
    expect(db.dump()["opsMonitorConfig/registrationSyntheticSmoke"]).toEqual({ smokeUid: "" });

    const second = await runner(args);
    expect(second.outcome).toBe("phases_done");
  });
});

const del = require("../../functions/account-deletion-delete-handlers");
const fs = require("fs");
const path = require("path");

async function runDelete(db, table, locationId) {
  const handler = del.createDeleteLocationHandler({ db, FieldValue, FieldPath, now: () => NOW });
  const entry = table.entries.find((e) => e.id === locationId);
  let scanCursor = null;
  for (let i = 0; i < 30; i += 1) {
    const res = await handler({
      uid: UID, seed: SEED, locationId, entry, scanCursor,
      limits: { maxReads: 300, maxWrites: 400 }, deadlineMs: NOW + 300000,
    });
    if (res.done) return res;
    scanCursor = res.scanCursor;
  }
  throw new Error("did not finish");
}

function hasCgIndex(group, field) {
  const overrides = JSON.parse(fs.readFileSync(path.join(__dirname, "../../firestore.indexes.json"), "utf8")).fieldOverrides;
  return overrides.some((item) => item.collectionGroup === group && item.fieldPath === field
    && item.indexes.some((idx) => idx.queryScope === "COLLECTION_GROUP" && idx.order === "ASCENDING")
    && item.indexes.filter((idx) => idx.queryScope === "COLLECTION").length === 3);
}

describe("W9 main.user-permission-grant-audit：對象側刪除、操作者側匿名", () => {
  const table = loadLocationTable();

  test("位置表與認領：對象側 delete_uid_keyed（collection 查詢、檢上層），操作者側 anonymize_author＋CG 索引", () => {
    const own = table.entries.find((e) => e.id === "main.user-permission-grant-audit");
    expect(own.action).toBe("delete_uid_keyed");
    expect(own.query).toEqual({ kind: "collection", path: "userPermissionGrantAudit/{uid}/entries" });
    expect(del.canHandleDelete(own)).toBe(true);
    expect(ref.canHandleRef(own)).toBe(false);
    expect(del.PARENT_DOC_CHECK["main.user-permission-grant-audit"]).toBe("userPermissionGrantAudit");

    const actor = table.entries.find((e) => e.id === "main.user-permission-grant-audit.actor");
    expect(actor).toMatchObject({ action: "anonymize_author", anonScope: "record" });
    expect(actor.query).toEqual({
      kind: "query", collection: "entries", group: true,
      where: [{ field: "actorUid", op: "==", value: "{uid}" }],
    });
    expect(ref.canHandleRef(actor)).toBe(true);
    expect(del.canHandleDelete(actor)).toBe(false);
    expect(hasCgIndex("entries", "actorUid")).toBe(true);
  });

  test("對象側：本人 entries 刪光、上層文件不存在；別人的不動；重跑仍 done", async () => {
    const db = createFakeFirestore({
      [`userPermissionGrantAudit/${UID}`]: { marker: 1 },
      [`userPermissionGrantAudit/${UID}/entries/a1`]: { targetUid: UID, targetName: "A", actorUid: BOB },
      [`userPermissionGrantAudit/${UID}/entries/a2`]: { targetUid: UID, targetName: "A", actorUid: UID },
      [`userPermissionGrantAudit/${BOB}/entries/b1`]: { targetUid: BOB, targetName: "B", actorUid: BOB },
      [`userPermissionGrantAudit/${NEAR}/entries/n1`]: { targetUid: NEAR, actorUid: BOB },
    });
    const res = await runDelete(db, table, "main.user-permission-grant-audit");
    expect(res.done).toBe(true);
    const dump = db.dump();
    expect(Object.keys(dump).filter((p) => p.startsWith(`userPermissionGrantAudit/${UID}/`) || p === `userPermissionGrantAudit/${UID}`)).toEqual([]);
    expect(dump[`userPermissionGrantAudit/${BOB}/entries/b1`]).toEqual({ targetUid: BOB, targetName: "B", actorUid: BOB });
    expect(dump[`userPermissionGrantAudit/${NEAR}/entries/n1`]).toEqual({ targetUid: NEAR, actorUid: BOB });
    expect((await runDelete(db, table, "main.user-permission-grant-audit")).writes).toBe(0);
  });

  test("操作者側：別人 entries 的 actorUid 換匿名值；本人自己那份、賽事 entries、相近 uid 都不碰；重跑零寫", async () => {
    const db = createFakeFirestore({
      [`userPermissionGrantAudit/${BOB}/entries/b1`]: { targetUid: BOB, targetName: "B", actorUid: UID, permissions: ["x"] },
      [`userPermissionGrantAudit/${BOB}/entries/b2`]: { targetUid: BOB, actorUid: NEAR },
      [`userPermissionGrantAudit/${UID}/entries/a1`]: { targetUid: UID, actorUid: UID },
      "tournaments/t1/entries/e1": { actorUid: UID, teamName: "T" },
    });
    const res = await runRef(db, table, "main.user-permission-grant-audit.actor");
    expect(res.done).toBe(true);
    const dump = db.dump();
    const b1 = dump[`userPermissionGrantAudit/${BOB}/entries/b1`];
    expect(b1.actorUid).toMatch(/^anon_/);
    expect(b1).toMatchObject({ targetUid: BOB, targetName: "B", permissions: ["x"] });
    expect(dump[`userPermissionGrantAudit/${BOB}/entries/b2`].actorUid).toBe(NEAR);
    expect(dump[`userPermissionGrantAudit/${UID}/entries/a1`].actorUid).toBe(UID);
    expect(dump["tournaments/t1/entries/e1"]).toEqual({ actorUid: UID, teamName: "T" });
    expect((await runRef(db, table, "main.user-permission-grant-audit.actor")).writes).toBe(0);
  });

  test("執行順序：操作者側（deidentify）早於對象側刪除（delete_uid_keyed）", () => {
    const { buildExecutionLocations } = require("../../functions/account-deletion-phases");
    const byStep = buildExecutionLocations(table);
    expect(byStep.deidentify).toContain("main.user-permission-grant-audit.actor");
    expect(byStep.delete_uid_keyed).toContain("main.user-permission-grant-audit");
  });
});

describe("權限設定的新位置：到期紀錄、憑證待補紀錄刪除；層級變更紀錄的操作者匿名", () => {
  const table = loadLocationTable();

  test.each([
    ["main.user-permission-grant-expiry", "userPermissionGrantExpiry"], ["main.role-claim-sync", "roleClaimSync"],
  ])("%s：只刪本人那份；重跑零寫", async (locationId, collection) => {
    const db = createFakeFirestore({
      [`${collection}/${UID}`]: { uid: UID }, [`${collection}/${NEAR}`]: { uid: NEAR },
    });
    expect((await runDelete(db, table, locationId)).done).toBe(true);
    expect(Object.keys(db.dump()).filter((p) => p.startsWith(collection))).toEqual([`${collection}/${NEAR}`]);
    expect((await runDelete(db, table, locationId)).writes).toBe(0);
  });

  test("層級變更紀錄：只把本人的 actorUid 換成匿名值，內容保留；重跑零寫", async () => {
    const id = "main.permission-config-history.actor";
    const db = createFakeFirestore({
      "permissionConfigHistory/h1": { roleKey: "coach", actorUid: UID }, "permissionConfigHistory/h2": { roleKey: "coach", actorUid: NEAR },
    });
    expect((await runRef(db, table, id)).done).toBe(true);
    const h1 = db.dump()["permissionConfigHistory/h1"];
    expect(h1).toMatchObject({ roleKey: "coach", actorUid: expect.stringMatching(/^anon_/) });
    expect(db.dump()["permissionConfigHistory/h2"].actorUid).toBe(NEAR);
    expect((await runRef(db, table, id)).writes).toBe(0);
  });
});

describe("W9 main.migration-backups：本人操作的備份刪除", () => {
  const table = loadLocationTable();

  test("位置表：delete_owned_docs、callerUid 單一集合查詢，由刪除處理函式認領，排在 delete_in_shared", () => {
    const entry = table.entries.find((e) => e.id === "main.migration-backups");
    expect(entry.action).toBe("delete_owned_docs");
    expect(entry.query).toEqual({
      kind: "query", collection: "_migrationBackups", group: false,
      where: [{ field: "callerUid", op: "==", value: "{uid}" }],
    });
    expect(del.canHandleDelete(entry)).toBe(true);
    expect(ref.canHandleRef(entry)).toBe(false);
    const { buildExecutionLocations } = require("../../functions/account-deletion-phases");
    expect(buildExecutionLocations(table).delete_in_shared).toContain("main.migration-backups");
  });

  test("只刪本人操作的；別人操作（changes 內含本人 uid）與相近 uid 保留；重跑零寫", async () => {
    const db = createFakeFirestore({
      "_migrationBackups/m1": { callerUid: UID, changes: [{ oldUid: "x", newUid: "y" }] },
      "_migrationBackups/m2": { callerUid: UID },
      "_migrationBackups/m3": { callerUid: BOB, changes: [{ oldUid: UID, newUid: "z" }] },
      "_migrationBackups/m4": { callerUid: NEAR },
    });
    const res = await runDelete(db, table, "main.migration-backups");
    expect(res).toMatchObject({ done: true, writes: 2 });
    const dump = db.dump();
    expect(dump["_migrationBackups/m1"]).toBeUndefined();
    expect(dump["_migrationBackups/m2"]).toBeUndefined();
    expect(dump["_migrationBackups/m3"]).toEqual({ callerUid: BOB, changes: [{ oldUid: UID, newUid: "z" }] });
    expect(dump["_migrationBackups/m4"]).toEqual({ callerUid: NEAR });
    expect((await runDelete(db, table, "main.migration-backups")).writes).toBe(0);
  });
});
describe("W9 main.legacy-messages.from：頂層舊站內信寄件人自動處理", () => {
  const table = loadLocationTable();
  const P = require("../../functions/account-deletion-deidentify").DELETED_USER_DISPLAY_NAME;

  test("位置表與清單：anonymize_author、fromUid／senderUid 兩條查詢、移出轉人工清單", () => {
    const entry = table.entries.find((e) => e.id === "main.legacy-messages.from");
    expect(entry.action).toBe("anonymize_author");
    expect(entry.query.queries.map((q) => [q.collection, q.group, q.where[0].field])).toEqual([
      ["messages", false, "fromUid"],
      ["messages", false, "senderUid"],
    ]);
    expect(ref.UNVERIFIED_WRITER_LOCATIONS).not.toContain("main.legacy-messages.from");
    expect(ref.REF_LOCATIONS["main.legacy-messages.from"].transform).toBe(ref.transformLegacyMessageFrom);
  });

  test("一般信：內文保留，寄件人換匿名值、名字換固定顯示名、頭像刪，頂層與 meta 值等於本人的一律換同一匿名值", async () => {
    const db = createFakeFirestore({
      "messages/m1": {
        fromUid: UID, senderUid: UID, toUid: BOB, senderName: "Alice", senderAvatar: "https://a/x.png",
        senderPictureUrl: "https://a/y.png", title: "通知", body: "內文 Alice", preview: "內文",
        reviewerName: "審核人", createdByUid: UID, nearUid: NEAR, readBy: [UID, BOB],
        meta: { teamId: "t1", requestedBy: UID, other: BOB, deep: { x: UID } },
      },
    });
    const res = await runRef(db, table, "main.legacy-messages.from");
    expect(res.done).toBe(true);
    const m1 = db.dump()["messages/m1"];
    expect(m1.fromUid).toMatch(/^anon_/);
    expect(m1.senderUid).toBe(m1.fromUid);
    expect(m1.createdByUid).toBe(m1.fromUid);
    expect(m1.meta.requestedBy).toBe(m1.fromUid);
    expect(m1.meta.other).toBe(BOB);
    // 只比對頂層與 meta 這一層；更深層、陣列不在本列（readBy 由 read-hidden 列處理）
    expect(m1.meta.deep).toEqual({ x: UID });
    expect(m1.readBy).toEqual([UID, BOB]);
    expect(m1.nearUid).toBe(NEAR);
    expect(m1.toUid).toBe(BOB);
    expect(m1.senderName).toBe(P);
    expect(m1.senderAvatar).toBeUndefined();
    expect(m1.senderPictureUrl).toBeUndefined();
    expect(m1).toMatchObject({ title: "通知", body: "內文 Alice", preview: "內文", reviewerName: "審核人" });
    expect((await runRef(db, table, "main.legacy-messages.from")).writes).toBe(0);
  });

  test("加入申請系統信（meta.applicantUid＝本人）整份刪；重跑零寫", async () => {
    const db = createFakeFirestore({
      "messages/j1": {
        fromUid: UID, toUid: BOB, senderName: "Alice", body: "Alice 申請加入",
        actionType: "team_join_request", meta: { applicantUid: UID, applicantName: "Alice", teamId: "t1" },
      },
      "messages/j2": { fromUid: BOB, toUid: "U_x", meta: { applicantUid: UID } },
    });
    const res = await runRef(db, table, "main.legacy-messages.from");
    expect(res).toMatchObject({ done: true, writes: 1 });
    const dump = db.dump();
    expect(dump["messages/j1"]).toBeUndefined();
    // 寄件人不是本人：不在本列查詢範圍
    expect(dump["messages/j2"]).toEqual({ fromUid: BOB, toUid: "U_x", meta: { applicantUid: UID } });
    expect((await runRef(db, table, "main.legacy-messages.from")).writes).toBe(0);
  });

  test("收件人是本人（toUid／targetUid／recipientUid）：本列跳過，交 .to 列刪；兩列不重疊", async () => {
    const seeds = {
      "messages/s1": { fromUid: UID, toUid: UID, body: "自寄自收" },
      "messages/s2": { senderUid: UID, targetUid: UID, meta: { applicantUid: UID } },
      "messages/s3": { fromUid: UID, recipientUid: UID },
    };
    const db = createFakeFirestore(seeds);
    const res = await runRef(db, table, "main.legacy-messages.from");
    expect(res).toMatchObject({ done: true, writes: 0 });
    expect(db.dump()).toEqual(seeds);
    const toRes = await runDelete(db, table, "main.legacy-messages.to");
    expect(toRes.done).toBe(true);
    expect(db.dump()).toEqual({});
  });

  test("他寄本人：本列不碰；別人寄的、相近 uid 不碰", async () => {
    const seeds = {
      "messages/o1": { fromUid: BOB, toUid: UID, senderName: "Bob" },
      "messages/o2": { fromUid: NEAR, toUid: BOB, senderName: "Near" },
    };
    const db = createFakeFirestore(seeds);
    const res = await runRef(db, table, "main.legacy-messages.from");
    expect(res).toMatchObject({ done: true, writes: 0 });
    expect(db.dump()).toEqual(seeds);
  });

  test("transform 不改傳入資料；deleteSelf 只開放給本列", () => {
    const env = { uid: UID, P, anonRecord: () => "anon_x", DELETE: { d: 1 } };
    const frozen = Object.freeze({ fromUid: UID, meta: Object.freeze({ k: UID }) });
    expect(ref.transformLegacyMessageFrom(frozen, env)).toEqual({ patch: { fromUid: "anon_x", meta: { k: "anon_x" } } });
    const allowed = Object.entries(ref.REF_LOCATIONS).filter(([, c]) => c.deleteSelfAllowed === true).map(([id]) => id);
    expect(allowed).toEqual(["main.legacy-messages.from"]);
  });
});
describe("W9 賽事庫移除工作完成判定：只認本件確認後排入的刪帳號移除（§3.1832 第 6 題）", () => {
  const { readCpRemovalJobStatus, cpRemovalJobId, isJobForThisCase } = require("../../functions/account-deletion-cleanup");
  const CONFIRMED = NOW - 3600 * 1000;
  const ts = (ms) => ({ toMillis: () => ms });
  const read = (job, ...rest) => {
    const cpDb = createFakeFirestore(job ? { [`cpRemovalJobs/${cpRemovalJobId(UID)}`]: job } : {});
    // 沒給第二個參數才用本件確認時間；明確傳 undefined 要保留成缺漏
    const confirmedAtMs = rest.length === 0 ? CONFIRMED : rest[0];
    return readCpRemovalJobStatus({ cpDb, uid: UID, confirmedAtMs });
  };

  test("案 1：只試算未執行（試算在沒有工作時建的 done 文件）→ 不算完成", async () => {
    const job = {
      kind: "admin", status: "done", pending: [],
      dryRun: { token: "t", issuedAtMs: NOW - 60000, digest: "d", reasonCode: "account_deleted" },
    };
    expect(await read(job)).toEqual({ outcome: "pending", status: "not_for_case" });
  });

  test("案 2：上一次刪除留下的 done（排入時間早於本件確認），本次又只試算 → 不算完成", async () => {
    const job = {
      kind: "admin", reasonCode: "account_deleted", status: "done", requestedAt: ts(CONFIRMED - 86400000),
      doneAt: ts(CONFIRMED - 86000000),
      dryRun: { token: "t", issuedAtMs: NOW - 60000, digest: "d", reasonCode: "account_deleted" },
    };
    expect(await read(job)).toEqual({ outcome: "pending", status: "not_for_case" });
    // 剛好等於確認時間也不算（必須晚於）
    expect(await read({ ...job, requestedAt: ts(CONFIRMED) })).toEqual({ outcome: "pending", status: "not_for_case" });
  });

  test("案 3：他種原因（本人自行清除）留下的 done／waiting → 不算完成（本人清除不改 reasonCode，靠 kind 擋）", async () => {
    const selfAfter = { kind: "self", status: "done", requestedAt: ts(CONFIRMED + 60000) };
    expect(await read(selfAfter)).toEqual({ outcome: "pending", status: "not_for_case" });
    const selfWithOldReason = { ...selfAfter, reasonCode: "account_deleted" };
    expect(await read(selfWithOldReason)).toEqual({ outcome: "pending", status: "not_for_case" });
    const selfWaiting = { ...selfWithOldReason, status: "waiting", waiting: { c1: ["invite_open"] } };
    expect(await read(selfWaiting)).toEqual({ outcome: "pending", status: "not_for_case" });
    // 站長以個資請求（subject_request）執行的也不算刪帳號
    const subject = { kind: "admin", reasonCode: "subject_request", status: "done", requestedAt: ts(CONFIRMED + 60000) };
    expect(await read(subject)).toEqual({ outcome: "pending", status: "not_for_case" });
  });

  test("案 4：本件確認後由站長執行（account_deleted）→ done／waiting 都算 ready", async () => {
    const ours = { kind: "admin", reasonCode: "account_deleted", requestedAt: ts(CONFIRMED + 60000) };
    expect(await read({ ...ours, status: "done", doneAt: ts(NOW) })).toEqual({ outcome: "ready", status: "done" });
    expect(await read({ ...ours, status: "waiting", waiting: { c1: ["x"], c2: ["y"] } }))
      .toEqual({ outcome: "ready", status: "waiting", waitingCount: 2 });
    // 確認後試算過一次（kind 仍 admin、requestedAt 不變）不影響
    expect(await read({ ...ours, status: "done", dryRun: { reasonCode: "account_deleted" } })).toEqual({ outcome: "ready", status: "done" });
  });

  test("確認時間缺漏或不合法：一律不算本件（fail-closed）；queued／error 判定不變", async () => {
    const ours = { kind: "admin", reasonCode: "account_deleted", requestedAt: ts(CONFIRMED + 60000), status: "done" };
    for (const bad of [undefined, null, 0, -1, 1.5, "1700000000000"]) {
      expect(await read(ours, bad)).toEqual({ outcome: "pending", status: "not_for_case" });
    }
    expect(isJobForThisCase({ ...ours, requestedAt: CONFIRMED + 60000 }, CONFIRMED)).toBe(false);
    // 自動觸發（§3.1840 補強 3）：本件的 queued 帶 forCase；不是本件的 queued 不帶
    expect(await read({ ...ours, status: "queued" })).toEqual({ outcome: "pending", status: "queued", forCase: true });
    expect(await read({ ...ours, status: "queued" }, undefined)).toEqual({ outcome: "pending", status: "queued" });
    expect(await read({ kind: "self", status: "error" })).toEqual({ outcome: "error", status: "error" });
    expect(await read(null)).toEqual({ outcome: "missing" });
  });

  test("執行框架把申請文件 executionStartedAt 當 confirmedAtMs 傳給處理函式", async () => {
    const caseRef = "accountDeletionRequests/c1";
    const db = createFakeFirestore({
      [caseRef]: { state: "executing", execCursor: "step3_ready", leaseUntil: 5, execDone: [], executionStartedAt: CONFIRMED },
    });
    const seen = [];
    const runner = createPhaseRunner({
      db, FieldValue, logger: { warn: () => {}, info: () => {}, error: () => {} }, now: () => NOW,
      table: { entries: [] },
      handlers: new Proxy({}, { get: () => async (ctx) => { seen.push(ctx.confirmedAtMs); return { done: true, reads: 0, writes: 0 }; } }),
    });
    await runner({ ref: db.doc(caseRef), uid: UID, caseId: "DR-0001-AAAA", myLease: 5, startedAtMs: NOW });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((v) => v === CONFIRMED)).toBe(true);
  });
});
describe("W9 位置表備註與既有列（§3.1829、§3.1833）", () => {
  const table = loadLocationTable();
  const byId = (id) => table.entries.find((e) => e.id === id);

  test("audit-entries／change-watch：正式 TTL ACTIVE、無缺欄位，不再寫待核；仍是 auto_expire", () => {
    for (const id of ["main.audit-entries", "main.change-watch"]) {
      const entry = byId(id);
      expect(entry.action).toBe("auto_expire");
      expect(entry.note).toContain("正式 TTL ACTIVE、無缺欄位");
      expect(entry.note).not.toContain("待核");
    }
  });

  test("teams.feed-field 維持掃描轉人工（§3.1833），備註寫正式 12-15 僅 1 筆", () => {
    const entry = byId("main.teams.feed-field");
    expect(entry.query).toEqual({ kind: "scan" });
    expect(entry.note).toContain("正式 12-15 僅 1 筆");
    const scan = require("../../functions/account-deletion-scan-handlers");
    expect(scan.FULL_SCAN_LOCATIONS["main.teams.feed-field"].op).toBe("manual_if_contains");
  });

  test("本卡改到的列都由恰好一個處理函式認領", () => {
    const ids = [
      "main.ops-monitor", "main.user-permission-grant-audit", "main.user-permission-grant-audit.actor",
      "main.migration-backups", "main.legacy-messages.from", "main.legacy-messages.to",
    ];
    for (const id of ids) {
      const entry = byId(id);
      const claims = [ref.canHandleRef(entry), del.canHandleDelete(entry)].filter(Boolean).length;
      expect([id, claims]).toEqual([id, 1]);
    }
  });
});
describe("W9 main.messages.audit-expire：群組訊息稽核各自到期（§3.1836 A）", () => {
  const table = loadLocationTable();
  const FakeTimestamp = { fromMillis: (ms) => ({ __ts: ms }) };
  const DAY = 24 * 60 * 60 * 1000;
  const runExpire = async (db, nowMs = NOW, deps = { Timestamp: FakeTimestamp }) => {
    const handler = ref.createRefLocationHandler({ db, FieldValue, FieldPath, now: () => nowMs, hashFn, table, ...deps });
    const entry = table.entries.find((e) => e.id === "main.messages.audit-expire");
    let scanCursor = null;
    let writes = 0;
    for (let i = 0; i < 30; i += 1) {
      const res = await handler({
        uid: UID, seed: SEED, locationId: "main.messages.audit-expire", entry, scanCursor,
        limits: { maxReads: 300, maxWrites: 400 }, deadlineMs: nowMs + 300000,
      });
      writes += res.writes;
      if (res.done) return { ...res, writes };
      scanCursor = res.scanCursor;
    }
    throw new Error("did not finish");
  };
  const seeds = () => ({
    "pmGroups/g1/messages/m1": { fromUid: UID, body: "a", status: "edited" },
    "pmGroupAudit/g1/messages/m1": { editHistory: [{ action: "edit", oldBody: "x", editedByUid: UID }], retentionDeleteAfter: { __ts: 1 } },
    // 本人訊息但沒編輯過：沒有稽核文件，不建
    "pmGroups/g1/messages/m2": { fromUid: UID, body: "b" },
    // 別人的訊息與稽核不碰
    "pmGroups/g1/messages/m3": { fromUid: BOB, body: "c" },
    "pmGroupAudit/g1/messages/m3": { editHistory: [{ editedByUid: BOB }] },
    // 相近 uid
    "pmGroups/g2/messages/n1": { fromUid: NEAR },
    "pmGroupAudit/g2/messages/n1": { editHistory: [] },
    // 私訊副本路徑對不到稽核（只收 pmGroups 底下）
    [`users/${BOB}/pmThreads/t1/messages/p1`]: { fromUid: UID },
    // 已有到期日：不改
    "pmGroups/g3/messages/k1": { fromUid: UID },
    "pmGroupAudit/g3/messages/k1": { editHistory: [], pmGroupAuditExpireAt: { __ts: 42 } },
  });

  test("位置表：不計數（§3.1838）、處理函式借 from-cg 查詢、deidentify 步驟排在 from-cg 前；TTL 是 messages.pmGroupAuditExpireAt", () => {
    const entry = table.entries.find((e) => e.id === "main.messages.audit-expire");
    expect(entry).toMatchObject({ action: "anonymize_author", anonScope: "record", query: { kind: "uncounted" } });
    expect(ref.REF_LOCATIONS["main.messages.audit-expire"].source).toBe("main.messages.from-cg");
    expect(ref.canHandleRef(entry)).toBe(true);
    expect(del.canHandleDelete(entry)).toBe(false);
    const { buildExecutionLocations } = require("../../functions/account-deletion-phases");
    const ids = buildExecutionLocations(table).deidentify;
    expect(ids.indexOf("main.messages.audit-expire")).toBeGreaterThanOrEqual(0);
    expect(ids.indexOf("main.messages.audit-expire")).toBeLessThan(ids.indexOf("main.messages.from-cg"));
    const overrides = JSON.parse(fs.readFileSync(path.join(__dirname, "../../firestore.indexes.json"), "utf8")).fieldOverrides;
    const ttl = overrides.filter((o) => o.fieldPath === "pmGroupAuditExpireAt");
    expect(ttl).toHaveLength(1);
    expect(ttl[0]).toMatchObject({ collectionGroup: "messages", ttl: true });
    expect(ttl[0].indexes.filter((i) => i.queryScope === "COLLECTION")).toHaveLength(3);
    expect(ref.PM_GROUP_AUDIT_EXPIRE_MS).toBe(180 * DAY);
  });

  test("只補本人群組訊息的稽核文件；逐份 update 保留其他欄位；其他文件不動", async () => {
    const db = createFakeFirestore(seeds());
    const before = db.dump();
    const res = await runExpire(db);
    expect(res).toMatchObject({ done: true, writes: 1 });
    const dump = db.dump();
    expect(dump["pmGroupAudit/g1/messages/m1"]).toEqual({
      ...before["pmGroupAudit/g1/messages/m1"],
      pmGroupAuditExpireAt: { __ts: NOW + 180 * DAY },
    });
    const changed = Object.keys(dump).filter((k) => JSON.stringify(dump[k]) !== JSON.stringify(before[k]));
    expect(changed).toEqual(["pmGroupAudit/g1/messages/m1"]);
    expect(dump["pmGroupAudit/g1/messages/m2"]).toBeUndefined();
  });

  test("冪等：晚一天重跑零寫，到期日不往後延", async () => {
    const db = createFakeFirestore(seeds());
    await runExpire(db);
    const again = await runExpire(db, NOW + DAY);
    expect(again.writes).toBe(0);
    expect(db.dump()["pmGroupAudit/g1/messages/m1"].pmGroupAuditExpireAt).toEqual({ __ts: NOW + 180 * DAY });
    expect(db.dump()["pmGroupAudit/g3/messages/k1"].pmGroupAuditExpireAt).toEqual({ __ts: 42 });
  });

  test("之後寫入端（pm-group.js 編輯／撤回）以 set merge 寫稽核文件，不會洗掉到期欄位", async () => {
    const db = createFakeFirestore(seeds());
    await runExpire(db);
    const auditRef = db.collection("pmGroupAudit").doc("g1").collection("messages").doc("m1");
    await auditRef.set({ editHistory: [{ action: "recall" }], updatedAt: { __ts: 9 }, retentionDeleteAfter: { __ts: 10 } }, { merge: true });
    expect(db.dump()["pmGroupAudit/g1/messages/m1"].pmGroupAuditExpireAt).toEqual({ __ts: NOW + 180 * DAY });
  });

  test("必須在 from-cg 匿名化之前：先匿名化就找不到（說明排序約束的理由）", async () => {
    const db = createFakeFirestore(seeds());
    await runRef(db, table, "main.messages.from-cg");
    expect(db.dump()["pmGroups/g1/messages/m1"].fromUid).not.toBe(UID);
    const res = await runExpire(db);
    expect(res.writes).toBe(0);
    expect(db.dump()["pmGroupAudit/g1/messages/m1"].pmGroupAuditExpireAt).toBeUndefined();
  });

  test("沒注入 Timestamp：轉需人工、不寫", async () => {
    const db = createFakeFirestore(seeds());
    await expect(runExpire(db, NOW, {})).rejects.toMatchObject({ code: "timestamp_missing" });
    expect(db.dump()["pmGroupAudit/g1/messages/m1"].pmGroupAuditExpireAt).toBeUndefined();
  });

  test("transform 不改傳入資料；對應路徑只收 pmGroups 四段", () => {
    const frozen = Object.freeze({ editHistory: Object.freeze([]) });
    expect(ref.transformPmGroupAuditExpire(frozen, { nowMs: 0, Timestamp: FakeTimestamp }))
      .toEqual({ patch: { pmGroupAuditExpireAt: { __ts: 180 * DAY } } });
    const db = createFakeFirestore({});
    expect(ref.pmGroupAuditMirrorRef(db.doc("pmGroups/g/messages/m"), db).path).toBe("pmGroupAudit/g/messages/m");
    expect(ref.pmGroupAuditMirrorRef(db.doc(`users/${UID}/pmThreads/t/messages/m`), db)).toBeNull();
    expect(ref.pmGroupAuditMirrorRef(db.doc("messages/m"), db)).toBeNull();
  });
});
describe("W9 main.messages.audit-expire 不計入「改成匿名」筆數（§3.1838 第 3 點）", () => {
  const { collectDeletionSnapshot } = require("../../functions/account-deletion-snapshot");
  const { buildDeletionPlan } = require("../../functions/account-deletion-plan");
  const full = loadLocationTable();
  const pick = (ids) => ({ version: full.version, storageBuckets: full.storageBuckets, entries: full.entries.filter((e) => ids.includes(e.id)) });

  test("位置表：query 是 uncounted，備註寫明實際動作是寫入到期日", () => {
    const entry = full.entries.find((e) => e.id === "main.messages.audit-expire");
    expect(entry.query).toEqual({ kind: "uncounted" });
    expect(entry.note).toContain("實際動作是寫入到期日（借用 anonymize_author 以排進 deidentify 步驟）");
    expect(entry.note).toContain("這一列不計數，所以寫入量不在試算的預估寫入與上限判斷內；最壞情況是每則本人編輯過的群組訊息多一次寫入");
  });

  test("試算計數 0、摘要 totalsByAction／anonymousIdCount 只算 from-cg、reviewCounts 不受影響", async () => {
    const db = createFakeFirestore({
      "pmGroups/g1/messages/m1": { fromUid: UID },
      "pmGroups/g1/messages/m2": { fromUid: UID },
      "pmGroupAudit/g1/messages/m1": { editHistory: [] },
      "pmGroupAudit/g1/messages/m2": { editHistory: [] },
      [`users/${UID}`]: { uid: UID },
    });
    const table = pick(["main.messages.from-cg", "main.messages.audit-expire", "main.users.doc"]);
    const snap = await collectDeletionSnapshot({ db, storage: null, FieldPath, uid: UID, table, projectId: "demo-test" });
    expect(snap.counts["main.messages.from-cg"]).toBe(2);
    expect(snap.counts["main.messages.audit-expire"]).toBe(0);
    expect(snap.uncountedLocationIds).toContain("main.messages.audit-expire");
    const withoutRow = await collectDeletionSnapshot({
      db, storage: null, FieldPath, uid: UID, table: pick(["main.messages.from-cg", "main.users.doc"]), projectId: "demo-test",
    });
    expect(snap.reviewCounts).toEqual(withoutRow.reviewCounts);

    const { toPlanTable } = require("../../functions/account-deletion-locations");
    const res = buildDeletionPlan({
      locationTable: toPlanTable(table),
      snapshot: { caseId: "DR-0001-AAAA", uid: UID, activePenaltyCount: 0, counts: snap.counts },
      seedCommitment: "a".repeat(64),
    });
    expect(res).toMatchObject({ ok: true });
    expect(res.plan.summary.totalsByAction.anonymize_author).toBe(2);
    expect(res.plan.summary.anonymousIdCount).toBe(2);
    expect(res.plan.steps.some((s) => s.locationId === "main.messages.audit-expire")).toBe(false);
  });

  test("執行不靠計數：計數 0 仍由執行器依位置表排進 deidentify、在 from-cg 之前", () => {
    const { buildExecutionLocations } = require("../../functions/account-deletion-phases");
    const ids = buildExecutionLocations(full).deidentify;
    expect(ids.indexOf("main.messages.audit-expire")).toBeLessThan(ids.indexOf("main.messages.from-cg"));
  });
});
describe("W9 main.messages.audit-expire 受每輪讀寫上限約束、分頁續跑（§3.1839）", () => {
  const table = loadLocationTable();
  const FakeTimestamp = { fromMillis: (ms) => ({ __ts: ms }) };
  const { PHASE_LIMITS } = require("../../functions/account-deletion-phases");
  const seedMany = (n) => {
    const data = {};
    for (let i = 0; i < n; i += 1) {
      const mid = "m" + String(i).padStart(4, "0");
      data[`pmGroups/g1/messages/${mid}`] = { fromUid: UID };
      data[`pmGroupAudit/g1/messages/${mid}`] = { editHistory: [] };
    }
    return data;
  };
  const runRounds = async (db, limits) => {
    const handler = ref.createRefLocationHandler({ db, FieldValue, FieldPath, now: () => NOW, hashFn, table, Timestamp: FakeTimestamp });
    const entry = table.entries.find((e) => e.id === "main.messages.audit-expire");
    const rounds = [];
    let scanCursor = null;
    for (let i = 0; i < 200; i += 1) {
      const res = await handler({
        uid: UID, seed: SEED, locationId: "main.messages.audit-expire", entry, scanCursor,
        limits, deadlineMs: NOW + 300000,
      });
      rounds.push(res);
      if (res.done) return rounds;
      expect(res.scanCursor).toBeTruthy();
      scanCursor = res.scanCursor;
    }
    throw new Error("did not finish");
  };
  const expiredCount = (db) => Object.entries(db.dump())
    .filter(([k, v]) => k.startsWith("pmGroupAudit/") && v.pmGroupAuditExpireAt).length;

  test("小上限：每輪寫入不超過 maxWrites、讀取不超過 maxReads，分多輪全部補完", async () => {
    const db = createFakeFirestore(seedMany(7));
    const rounds = await runRounds(db, { maxReads: 6, maxWrites: 2 });
    expect(rounds.length).toBeGreaterThan(1);
    for (const r of rounds) {
      expect(r.writes).toBeLessThanOrEqual(2);
      expect(r.reads).toBeLessThanOrEqual(6);
    }
    expect(rounds.reduce((s, r) => s + r.writes, 0)).toBe(7);
    expect(expiredCount(db)).toBe(7);
  });

  test("正式上限（每位置每輪讀 300／寫 400）：筆數超過單輪讀取上限時分多輪完成，每輪讀數不超過上限", async () => {
    const N = 320;
    const db = createFakeFirestore(seedMany(N));
    const limits = { maxReads: PHASE_LIMITS.maxReadsPerLocationRound, maxWrites: PHASE_LIMITS.maxWritesPerLocationRound };
    const rounds = await runRounds(db, limits);
    expect(rounds.length).toBeGreaterThan(1);
    for (const r of rounds) {
      expect(r.reads).toBeLessThanOrEqual(PHASE_LIMITS.maxReadsPerLocationRound);
      expect(r.writes).toBeLessThanOrEqual(PHASE_LIMITS.maxWritesPerLocationRound);
    }
    expect(rounds.reduce((s, r) => s + r.writes, 0)).toBe(N);
    expect(expiredCount(db)).toBe(N);
  });
});