"use strict";

/**
 * 3a 刪除帳號 W12：賽事庫真觸發器（§3.1856 階段 3、§3.1862 必做項）。
 *
 * 模擬器起 Firestore＋Functions（只載 functions-cp 的 cp codebase，已 tsc 建置）＋Storage＋Auth。
 * 主庫端用 account-deletion-wiring 組出的真 cp_removal 步驟處理函式（與 functions/index.js 同一組裝），
 * 由它在 asia-main 寫排入文件；Functions 模擬器裡的 cpOnRemovalRequest 真觸發器核對主庫申請、排入工作、逐輪跑（每輪 5 場），
 * 超過 5 場會以 round 自我續跑。主庫端反覆呼叫處理函式（真時鐘）直到回 done。
 *
 * 種子形狀比照正式資料：competitions 文件、roster（公開名單）、rosterPrivate（含 uid）、entries、cpMine/{uid}/items/{cid}；
 * 每場另有一位對照球員，跑完必須原樣留著。
 *
 * 只能經由 tests/emulator-w12/run-w12.js 執行；不在 tests/unit/。
 */

const fs = require("fs");
const path = require("path");

const FUNCTIONS_DIR = path.resolve(__dirname, "..", "..", "functions");
const fromFunctions = (id) => require(require.resolve(id, { paths: [FUNCTIONS_DIR] }));
const { initializeApp, deleteApp } = fromFunctions("firebase-admin/app");
const { getFirestore, FieldValue, FieldPath, Timestamp } = fromFunctions("firebase-admin/firestore");
const { getStorage } = fromFunctions("firebase-admin/storage");
const { getAuth } = fromFunctions("firebase-admin/auth");

const { createAccountDeletionPhaseHandlers } = require("../../functions/account-deletion-wiring");
const { loadLocationTable } = require("../../functions/account-deletion-locations");
const { cpRemovalJobId } = require("../../functions/account-deletion-cleanup");

const PROJECT_ID = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "";
const OUT_DIR = process.env.W12_OUT || path.join(__dirname, "out", "adhoc-cp-trigger");
const UID = `U${"5e".repeat(16)}`;
const CTRL = `U${"6f".repeat(16)}`;
const CASE_ID = "DR-1215-CPTR";
const SEED = "t".repeat(64);
const COMP_COUNT = 7;
const FAN_SELF_NAME = "本人暱稱W12";
const DAY = 24 * 60 * 60 * 1000;
const POLL_MS = 2000;
const MAX_CALLS = 120;

jest.setTimeout(10 * 60 * 1000);

let app;
let db;
let cpDb;
const logs = [];
const logger = {
  info: (...a) => logs.push(["info", ...a]),
  warn: (...a) => logs.push(["warn", ...a]),
  error: (...a) => logs.push(["error", ...a]),
  debug: (...a) => logs.push(["debug", ...a]),
};
const result = { passed: false, projectId: PROJECT_ID, isolation: null, comps: COMP_COUNT, calls: 0, elapsedMs: 0, request: null, job: null, loggerUidLeaks: 0 };

const cidOf = (i) => `cp_${String.fromCharCode(97 + i).repeat(20)}`;

function assertIsolation() {
  const dirs = JSON.parse(process.env.W12_ISOLATION_DIRS || "null");
  const info = {
    projectId: PROJECT_ID,
    firestore: process.env.FIRESTORE_EMULATOR_HOST || null,
    hub: process.env.FIREBASE_EMULATOR_HUB || null,
    credentialFileExists: process.env.GOOGLE_APPLICATION_CREDENTIALS
      ? fs.existsSync(process.env.GOOGLE_APPLICATION_CREDENTIALS) : null,
    matchesDriver: !!dirs && dirs.CLOUDSDK_CONFIG === process.env.CLOUDSDK_CONFIG,
  };
  result.isolation = info;
  const problems = [];
  if (!PROJECT_ID.startsWith("demo-")) problems.push("project 不是 demo-");
  if (!info.firestore) problems.push("Firestore 模擬器環境變數不齊");
  if (info.firestore && info.firestore.endsWith(":8080")) problems.push("用到禁用埠 8080");
  if (!info.matchesDriver) problems.push("隔離資料夾與驅動不一致");
  if (info.credentialFileExists !== false) problems.push("GOOGLE_APPLICATION_CREDENTIALS 指向存在的檔案");
  if (problems.length > 0) throw new Error("隔離檢查失敗：" + problems.join("；"));
}

beforeAll(() => {
  assertIsolation();
  app = initializeApp({ projectId: PROJECT_ID }, `w12cp-${Date.now()}`);
  db = getFirestore(app);
  cpDb = getFirestore(app, "asia-main");
});

afterAll(async () => {
  result.loggerUidLeaks = logs.filter((entry) => JSON.stringify(entry).includes(UID)).length;
  if (result.loggerUidLeaks > 0) result.passed = false;
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, "result.json"), JSON.stringify(result, null, 2) + "\n", "utf8");
  if (app) await deleteApp(app);
});

async function seedComp(i) {
  const cid = cidOf(i);
  const nowMs = Date.now();
  const enId = `en_${"c".repeat(19)}${i}`;
  const enCtrl = `en_${"k".repeat(19)}${i}`;
  const dvId = `dv_${"d".repeat(20)}`;
  const plSelf = `pl_${"b".repeat(19)}${i}`;
  const plCtrl = `pl_${"m".repeat(19)}${i}`;
  await cpDb.doc(`competitions/${cid}`).set({
    name: `【W12】自動盃 ${i + 1}`, sport: "football", hostType: "personal", hostDisplay: "主辦人",
    visibility: "public", status: "published", hidden: false,
    regOpenAt: Timestamp.fromMillis(nowMs - DAY), regCloseAt: Timestamp.fromMillis(nowMs + 10 * DAY),
    firstMatchAt: Timestamp.fromMillis(nowMs + 20 * DAY), lastMatchAt: Timestamp.fromMillis(nowMs + 21 * DAY),
    endedAt: null, rostersLockedAt: null, notices: [],
  });
  await cpDb.doc(`competitions/${cid}/roster/${plSelf}`).set({ displayName: "小明", enId, dvId, number: 10 });
  await cpDb.doc(`competitions/${cid}/rosterPrivate/${plSelf}`).set({
    uid: UID, realName: "王小明", enId, dvId, teamId: "club_a", source: "self", addedByUid: null,
  });
  await cpDb.doc(`competitions/${cid}/entries/${enId}`).set({ rosterCount: 1, rosterConfirmed: true });
  await cpDb.doc(`competitions/${cid}/roster/${plCtrl}`).set({ displayName: "對照", enId: enCtrl, dvId, number: 7 });
  await cpDb.doc(`competitions/${cid}/rosterPrivate/${plCtrl}`).set({
    uid: CTRL, realName: "對照球員", enId: enCtrl, dvId, teamId: "club_b", source: "self", addedByUid: null,
  });
  await cpDb.doc(`competitions/${cid}/entries/${enCtrl}`).set({ rosterCount: 1, rosterConfirmed: true });
  await cpDb.doc(`cpMine/${UID}/items/${cid}`).set({ cid, name: `【W12】自動盃 ${i + 1}`, roles: ["player"], host: "主辦人" });
  await cpDb.doc(`cpMine/${CTRL}/items/${cid}`).set({ cid, name: `【W12】自動盃 ${i + 1}`, roles: ["player"], host: "主辦人" });
  const mtId = `mt_${"t".repeat(19)}${i}`;
  const matchRef = cpDb.doc(`competitions/${cid}/matches/${mtId}`);
  await matchRef.set({ fan: 2 });
  const mc = (await matchRef.get()).createTime;
  const at = Timestamp.fromMillis(nowMs);
  const mine = { f: `fself${i}`, id: "selfvideo01", n: FAN_SELF_NAME, at };
  const other = { f: `fctrl${i}`, id: "ctrlvideo01", n: "對照暱稱W12", at };
  await matchRef.collection("media").doc("fans").set({ items: [mine, other], mc });
  await matchRef.collection("fanOwners").doc(UID).set({ u: UID, cid, mc, f: mine.f, lf: mine.f, at, edits: 0, blocked: false });
  await matchRef.collection("fanOwners").doc(CTRL).set({ u: CTRL, cid, mc, f: other.f, lf: other.f, at, edits: 0, blocked: false });
  const otherBefore = {
    item: JSON.stringify(other),
    owner: JSON.stringify((await matchRef.collection("fanOwners").doc(CTRL).get()).data()),
  };
  return { cid, plSelf, plCtrl, mtId, otherBefore };
}

test("W12 賽事庫真觸發器：主庫寫排入文件 → cpOnRemovalRequest 逐輪跑完 7 場 → 主庫步驟回 done", async () => {
  const comps = [];
  for (let i = 0; i < COMP_COUNT; i += 1) comps.push(await seedComp(i));
  const confirmedAtMs = Date.now() - 2 * 60 * 60 * 1000;
  await db.doc(`accountDeletionRequests/${UID}`).set({
    caseId: CASE_ID, state: "executing", executionStartedAt: confirmedAtMs, execCursor: "phases",
  });

  const phaseHandlers = createAccountDeletionPhaseHandlers({
    db, FieldValue, FieldPath, Timestamp, now: () => Date.now(), logger,
    getFirestore: (id) => (id === "asia-main" ? cpDb : db),
    getStorage: () => getStorage(app), authAdmin: getAuth(app),
    cancelRegistrationsForEvent: async () => { throw new Error("不應被呼叫"); },
    writeAudit: async () => {}, formatTime: (ms) => new Date(ms).toISOString(), projectId: PROJECT_ID,
    getSigninKey: () => { throw new Error("不應讀密鑰"); }, getKeyring: () => { throw new Error("不應讀密鑰"); },
    fetchImpl: async () => { throw new Error("不應連外"); },
  });
  const entry = loadLocationTable().entries.find((row) => row.id === "cp.removal-job");
  expect(entry).toBeTruthy();

  const started = Date.now();
  let cursor = null;
  let out = null;
  for (let i = 0; i < MAX_CALLS; i += 1) {
    out = await phaseHandlers.cp_removal({
      uid: UID, caseId: CASE_ID, seed: SEED, confirmedAtMs, step: "cp_removal", locationId: entry.id, entry,
      scanCursor: cursor, limits: { maxReads: 300, maxWrites: 400 }, deadlineMs: Date.now() + 60 * 1000,
    });
    result.calls += 1;
    if (out.done === true) break;
    cursor = out.scanCursor || null;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  result.elapsedMs = Date.now() - started;
  expect(out && out.done).toBe(true);

  const reqSnap = await cpDb.collection("cpRemovalRequests").get();
  expect(reqSnap.size).toBe(1);
  const req = reqSnap.docs[0].data();
  result.request = { status: req.status, round: req.round, hasUid: Object.prototype.hasOwnProperty.call(req, "uid") };
  expect(req.status).toBe("queued");
  expect(req.uid).toBeUndefined();
  expect(req.round).toBeGreaterThanOrEqual(2);

  const job = (await cpDb.doc(`cpRemovalJobs/${cpRemovalJobId(UID)}`).get()).data();
  result.job = { status: job.status, kind: job.kind, reasonCode: job.reasonCode, pending: (job.pending || []).length };
  expect(job.status).toBe("done");
  expect(job.reasonCode).toBe("account_deleted");
  expect(job.requestedAt.toMillis()).toBeGreaterThan(confirmedAtMs);

  const fanProof = [];
  for (const { cid, mtId, otherBefore } of comps) {
    const matchRef = cpDb.doc(`competitions/${cid}/matches/${mtId}`);
    const list = (await matchRef.collection("media").doc("fans").get()).data();
    const selfOwner = await matchRef.collection("fanOwners").doc(UID).get();
    const otherOwner = (await matchRef.collection("fanOwners").doc(CTRL).get()).data();
    fanProof.push({
      listHasSelfName: JSON.stringify(list).includes(FAN_SELF_NAME),
      selfOwnerExists: selfOwner.exists,
      otherUnchanged: list.items.length === 1 && JSON.stringify(list.items[0]) === otherBefore.item
        && JSON.stringify(otherOwner) === otherBefore.owner,
      fan: (await matchRef.get()).data().fan,
    });
  }
  result.fanProof = fanProof;
  expect(fanProof).toEqual(comps.map(() => ({ listHasSelfName: false, selfOwnerExists: false, otherUnchanged: true, fan: 1 })));

  for (const { cid, plSelf, plCtrl } of comps) {
    expect((await cpDb.doc(`competitions/${cid}/rosterPrivate/${plSelf}`).get()).exists).toBe(false);
    expect((await cpDb.doc(`competitions/${cid}/rosterPrivate/${plCtrl}`).get()).data().uid).toBe(CTRL);
    expect((await cpDb.doc(`cpMine/${CTRL}/items/${cid}`).get()).exists).toBe(true);
  }
  expect((await cpDb.collection(`cpMine/${UID}/items`).get()).size).toBe(0);
  result.passed = true;
});
