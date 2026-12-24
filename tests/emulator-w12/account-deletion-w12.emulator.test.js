"use strict";

/**
 * 3a 刪除帳號 W12：模擬器全流程（顧問 §3.1818、§3.1822）。
 *
 * 從本人送出申請 → 冷靜期 → 待處理職務（本人自行處理）→ 站長試算／確認 → 排程 tick 推進步驟 ①～⑫ → 完成終結，
 * 全程跑在真的 Firestore（(default)＋asia-main）、Storage、Auth 模擬器上；步驟 ③ 以後直接用 account-deletion-wiring.js
 * 組好的 phaseHandlers 與 completionFinalizer（與 functions/index.js 同一組裝函式）。
 *
 * 注入替身（不在模擬器上跑、報告逐項寫明）：
 * - cancelRegistrationsForEvent：index.js 內部的取消核心（R-REG 鎖定域、未匯出），以最小替身改 status＝cancelled
 * - writeAudit：只記錄呼叫，不寫入
 * - 賽事庫 removal job：在確認當下直接寫 cpRemovalJobs/{jobId} status＝done（代表賽事庫既有 adminRemoveUserData 已完成）
 * - 既有重算觸發器：users 文件刪除後重寫 clubCompMembers、每日彙總重寫 opsSummary/noshow（Functions 模擬器不啟動）
 * - 需人工的位置：以「站長人工處理」動作改資料後呼叫 admin resume
 * - Callable 的 request 物件、站長角色判定（getCallerRole／getUserRole）
 *
 * 只能經由 tests/emulator-w12/run-w12.js 在模擬器內執行；不在 tests/unit/，`npm run test:unit` 不會收進來。
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const FUNCTIONS_DIR = path.resolve(__dirname, "..", "..", "functions");
const fromFunctions = (id) => require(require.resolve(id, { paths: [FUNCTIONS_DIR] }));
const { initializeApp, deleteApp } = fromFunctions("firebase-admin/app");
const { getFirestore, FieldValue, FieldPath, Timestamp } = fromFunctions("firebase-admin/firestore");
const { getStorage } = fromFunctions("firebase-admin/storage");
const { getAuth } = fromFunctions("firebase-admin/auth");
const { HttpsError } = fromFunctions("firebase-functions/v2/https");

const { createAccountDeletionSelfHandler } = require("../../functions/account-deletion-self");
const { createAccountDeletionAdminHandler } = require("../../functions/account-deletion-admin");
const { createAccountDeletionTickHandler } = require("../../functions/account-deletion-tick");
const {
  createAccountDeletionPhaseHandlers,
  createAccountDeletionCompletionFinalizer,
} = require("../../functions/account-deletion-wiring");
const { cpRemovalJobId } = require("../../functions/account-deletion-cleanup");
const { RECEIPTS_COLLECTION } = require("../../functions/account-deletion-finalize-handlers");
const { loadLocationTable } = require("../../functions/account-deletion-locations");
const { calculateUserAttendanceSummary } = require("../../functions/user-attendance-stats");
const { computeCourseStatsInputs } = require("../unit/account-deletion-course-stats-harness");
const seedMod = require("./account-deletion-w12-seed");

const { UID, NAME, P1, P2, P3, OWNER, CTRL, C2 } = seedMod;
const PROJECT_ID = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "";
const OUT_DIR = process.env.W12_OUT || path.join(__dirname, "out", "adhoc");
const T0 = Date.UTC(2026, 11, 15, 2, 0, 0); // 2026-12-15 10:00 台北
const DAY = 24 * 60 * 60 * 1000;
const TICK_MS = 15 * 60 * 1000;
const MAX_TICKS = 400;
const TODAY_KEY = "2026-12-15";
const BUCKETS = { default: `${PROJECT_ID}.firebasestorage.app`, asia: `${PROJECT_ID}-asia-east1` };

jest.setTimeout(25 * 60 * 1000);

// 設計上一有資料就轉需人工的位置；站長人工處理的模擬動作
const MANUAL_FIXES = {
  "main.trades": async (db) => db.doc("trades/trade1").delete(),
  "main.teams.feed-field": async (db) => {
    const ref = db.doc("teams/teamFeedField");
    const snap = await ref.get();
    const feed = (snap.data().feed || []).filter((item) => item.uid !== UID);
    await ref.update({ feed });
  },
};

let app;
let db;
let cpDb;
let storage;
let auth;
let clock = T0;
const now = () => clock;
const logs = [];
const logger = {
  info: (...a) => logs.push(["info", ...a]),
  warn: (...a) => logs.push(["warn", ...a]),
  error: (...a) => logs.push(["error", ...a]),
  debug: (...a) => logs.push(["debug", ...a]),
};
const timeline = [];
const mark = (event, extra = {}) => timeline.push({ at: new Date(clock).toISOString(), event, ...extra });

// ───────────────────────── 共用工具
function normalize(value) {
  if (value === null || value === undefined) return value;
  if (value instanceof Timestamp || (value && typeof value.toMillis === "function" && typeof value.seconds === "number")) {
    return { __ts: value.toMillis() };
  }
  if (Array.isArray(value)) return value.map(normalize);
  if (typeof value === "object") {
    if (value.constructor && value.constructor.name === "DocumentReference") return { __ref: value.path };
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = normalize(value[key]);
    return out;
  }
  return value;
}
const stable = (value) => JSON.stringify(normalize(value));

async function dumpDb(database) {
  const out = {};
  async function walkCollection(colRef) {
    const refs = await colRef.listDocuments();
    for (const ref of refs) {
      const snap = await ref.get();
      if (snap.exists) out[ref.path] = normalize(snap.data());
      for (const sub of await ref.listCollections()) await walkCollection(sub);
    }
  }
  for (const col of await database.listCollections()) await walkCollection(col);
  return out;
}

async function writeDocs(database, docs) {
  let batch = database.batch();
  let n = 0;
  for (const doc of docs) {
    if (doc.data === null) continue;
    batch.set(database.doc(doc.path), doc.data);
    n += 1;
    if (n % 400 === 0) {
      await batch.commit();
      batch = database.batch();
    }
  }
  await batch.commit();
}

function containsNeedle(value, needle) {
  return JSON.stringify(value === undefined ? null : value).includes(needle);
}

function stripKeep(data, keep) {
  if (!data || typeof data !== "object") return data;
  const copy = { ...data };
  for (const key of keep) delete copy[key];
  return copy;
}

function residualOf(docPath, data, keep) {
  const pathHit = docPath.includes(UID) && !keep.includes("__id__") && !keep.includes("__path__");
  const body = stripKeep(data, keep);
  return pathHit || containsNeedle(body, UID) || containsNeedle(body, NAME);
}

function diffObjects(before, after, prefix = "", out = []) {
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  for (const key of [...keys].sort()) {
    const a = before ? before[key] : undefined;
    const b = after ? after[key] : undefined;
    const p = prefix ? `${prefix}.${key}` : key;
    if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
      diffObjects(a, b, p, out);
    } else if (JSON.stringify(a) !== JSON.stringify(b)) {
      out.push({ path: p, before: a === undefined ? "(無)" : a, after: b === undefined ? "(無)" : b });
    }
  }
  return out;
}

function taipeiTime(ms) {
  return new Date(ms + 8 * 3600 * 1000).toISOString().replace(/^\d{4}-(\d{2})-(\d{2})T(\d{2}:\d{2}).*$/, "$1/$2 $3");
}

// ───────────────────────── 統計快照（R-STAT 與課程）
const STAT_UIDS = [P1, P2, P3, CTRL, C2];

async function userStatsSnapshot() {
  const out = {};
  for (const uid of [UID, ...STAT_UIDS]) {
    const payload = await calculateUserAttendanceSummary({ db, Timestamp, uid });
    const copy = normalize(payload);
    delete copy.updatedAt;
    delete copy.uid;
    out[uid === UID ? "本人" : uid] = copy;
  }
  return out;
}

function eventAggregates(dump) {
  const agg = {};
  for (const [p, data] of Object.entries(dump)) {
    const s = p.split("/");
    let key = null;
    let label = null;
    if (s.length === 4 && s[0] === "events" && ["registrations", "attendanceRecords", "activityRecords"].includes(s[2])) {
      key = `events/${s[1]}`;
      label = s[2];
    } else if (s.length === 2 && ["registrations", "attendanceRecords", "activityRecords"].includes(s[0])) {
      key = `(頂層)/${s[0]}`;
      label = s[0];
    }
    if (!key) continue;
    const bucket = (agg[key] = agg[key] || {});
    const tag = `${label}|${data.status || ""}|${data.type || ""}|${data.participantType || ""}`;
    bucket[tag] = (bucket[tag] || 0) + 1;
  }
  for (const [p, data] of Object.entries(dump)) {
    const s = p.split("/");
    if (s.length === 2 && s[0] === "events") {
      const bucket = (agg[p] = agg[p] || {});
      bucket["event.status"] = data.status;
      if (data.current !== undefined) bucket["event.current"] = data.current;
    }
  }
  return agg;
}

function courseInputsFrom(dump, teamId) {
  const prefix = `teams/${teamId}/`;
  const students = [];
  const plans = [];
  for (const [p, data] of Object.entries(dump)) {
    if (!p.startsWith(prefix)) continue;
    const s = p.split("/");
    if (s.length === 4 && s[2] === "students") students.push({ ...data, id: s[3], _docId: s[3] });
    if (s.length === 4 && s[2] === "coursePlans") {
      const enrollments = Object.entries(dump)
        .filter(([q]) => q.startsWith(`${p}/enrollments/`) && q.split("/").length === 6)
        .map(([q, d]) => ({ ...d, id: q.split("/")[5] }));
      plans.push({ id: s[3], groupId: data.groupId || "", enrollments, sessions: data.sessions || [] });
    }
  }
  const attendance = Object.entries(dump)
    .filter(([p, d]) => p.startsWith("eduAttendance/") && d.teamId === teamId)
    .map(([p, d]) => ({ ...d, id: p.split("/")[1] }));
  const users = Object.entries(dump)
    .filter(([p]) => p.split("/").length === 2 && p.startsWith("users/"))
    .map(([, d]) => d);
  const team = dump[`teams/${teamId}`] ? { ...dump[`teams/${teamId}`], id: teamId } : null;
  students.sort((a, b) => a.id.localeCompare(b.id));
  plans.sort((a, b) => a.id.localeCompare(b.id));
  attendance.sort((a, b) => a.id.localeCompare(b.id));
  return computeCourseStatsInputs({ attendance, students, plans, team, users, todayKey: TODAY_KEY });
}

// ───────────────────────── 注入替身
const cancelCalls = [];
async function cancelRegistrationsForEventStandIn({ uid, eventId }) {
  // 最小替身：取消本人（含同行者）在該活動尚未取消的報名、活動 current 扣回；不做遞補與通知（真實取消核心在 index.js，R-REG 鎖定域另有測試）
  cancelCalls.push({ eventId });
  const eventRef = db.collection("events").doc(eventId);
  return db.runTransaction(async (tx) => {
    const eventSnap = await tx.get(eventRef);
    if (!eventSnap.exists) return { cancelledCount: 0, alreadyCancelledCount: 0, promotedCount: 0, noRegistration: true };
    const regs = await tx.get(eventRef.collection("registrations").where("userId", "==", uid));
    let cancelled = 0;
    let already = 0;
    for (const doc of regs.docs) {
      const status = doc.data().status;
      if (status === "cancelled" || status === "removed") {
        already += 1;
        continue;
      }
      tx.update(doc.ref, { status: "cancelled", cancelReason: "account_deleted", cancelledAt: Timestamp.fromMillis(clock) });
      cancelled += 1;
    }
    if (cancelled > 0 && typeof eventSnap.data().current === "number") {
      tx.update(eventRef, { current: Math.max(0, eventSnap.data().current - cancelled) });
    }
    return { cancelledCount: cancelled, alreadyCancelledCount: already, promotedCount: 0, noRegistration: false };
  });
}
const auditCalls = [];
async function writeAuditStandIn(payload) {
  auditCalls.push(payload);
}

let simulatedTriggers = { clubComp: false, opsSummary: false };
async function simulateExistingTriggers() {
  const userSnap = await db.doc(`users/${UID}`).get();
  if (userSnap.exists) return;
  if (!simulatedTriggers.clubComp) {
    const ref = db.doc("clubCompMembers/teamLC");
    const snap = await ref.get();
    if (snap.exists) await ref.update(new FieldPath("members", UID), FieldValue.delete());
    simulatedTriggers.clubComp = true;
    mark("模擬 users 刪除觸發的人數重算（clubCompMembers）");
  }
  if (!simulatedTriggers.opsSummary) {
    const ref = db.doc("opsSummary/noshow");
    const snap = await ref.get();
    if (snap.exists) {
      const attention = (snap.data().attention || []).filter((item) => item.uid !== UID);
      await ref.set({ ...snap.data(), attention, generatedAtMs: clock });
    }
    simulatedTriggers.opsSummary = true;
    mark("模擬每日彙總重寫（opsSummary/noshow）");
  }
}

// 賽事庫自動觸發替身（W9 §3.1840 起主庫寫排入文件、由 functions-cp 觸發器排入並跑工作）：本檔只驗主庫流程、賽事庫資料保留，
// 所以看到 requested 的排入文件就寫「本件確認後排入、已完成」的工作（不帶 uid）並把排入文件改 queued、刪 uid。
// 真觸發器（Functions 模擬器跑 functions-cp）另見 account-deletion-w12-cp-trigger.emulator.test.js。
let cpStandInRuns = 0;
async function cpTriggerStandIn() {
  const snap = await cpDb.collection("cpRemovalRequests").where("status", "==", "requested").get();
  for (const doc of snap.docs) {
    const jobId = cpRemovalJobId(UID);
    await cpDb.doc(`cpRemovalJobs/${jobId}`).set({
      kind: "admin", reasonCode: "account_deleted", status: "done",
      requestedAt: Timestamp.fromMillis(clock), pending: [], waiting: {}, failed: {},
    });
    await doc.ref.update({ status: "queued", uid: FieldValue.delete(), jobId, round: 1 });
    cpStandInRuns += 1;
    mark("賽事庫自動觸發替身：排入並完成");
  }
}

// ───────────────────────── 主流程
const result = {
  passed: false,
  projectId: PROJECT_ID,
  isolation: null,
  timeline,
  failures: [],
  coverage: [],
  reviewCounts: null,
  manualStops: [],
  ticks: 0,
  execution: {},
  stats: null,
  courseStats: null,
  eventAggregates: null,
  controlChanged: [],
  unexpectedResiduals: [],
  allowedResiduals: [],
  storage: [],
  authAfter: null,
  standIns: null,
  loggerUidLeaks: 0,
};

function fail(message) {
  result.failures.push(message);
}

function assertIsolation() {
  const dirs = JSON.parse(process.env.W12_ISOLATION_DIRS || "null");
  const info = {
    projectId: PROJECT_ID,
    firestore: process.env.FIRESTORE_EMULATOR_HOST || null,
    storage: process.env.FIREBASE_STORAGE_EMULATOR_HOST || process.env.STORAGE_EMULATOR_HOST || null,
    auth: process.env.FIREBASE_AUTH_EMULATOR_HOST || null,
    CLOUDSDK_CONFIG: process.env.CLOUDSDK_CONFIG || null,
    APPDATA: process.env.APPDATA || null,
    LOCALAPPDATA: process.env.LOCALAPPDATA || null,
    GOOGLE_APPLICATION_CREDENTIALS: process.env.GOOGLE_APPLICATION_CREDENTIALS || null,
    credentialFileExists: process.env.GOOGLE_APPLICATION_CREDENTIALS ? fs.existsSync(process.env.GOOGLE_APPLICATION_CREDENTIALS) : null,
    matchesDriver: !!dirs && dirs.CLOUDSDK_CONFIG === process.env.CLOUDSDK_CONFIG
      && dirs.APPDATA === process.env.APPDATA && dirs.LOCALAPPDATA === process.env.LOCALAPPDATA,
  };
  result.isolation = info;
  const problems = [];
  if (!PROJECT_ID.startsWith("demo-")) problems.push("project 不是 demo-");
  if (!info.firestore || !info.storage || !info.auth) problems.push("模擬器環境變數不齊");
  for (const port of ["8080", "4000", "9099"]) {
    if ([info.firestore, info.storage, info.auth].some((h) => h && h.endsWith(`:${port}`))) problems.push(`用到禁用埠 ${port}`);
  }
  if (!info.matchesDriver) problems.push("隔離資料夾與驅動不一致");
  if (info.credentialFileExists !== false) problems.push("GOOGLE_APPLICATION_CREDENTIALS 指向存在的檔案");
  if (problems.length > 0) throw new Error("隔離檢查失敗：" + problems.join("；"));
}

beforeAll(async () => {
  assertIsolation();
  app = initializeApp({ projectId: PROJECT_ID, storageBucket: BUCKETS.default }, `w12-${Date.now()}`);
  db = getFirestore(app);
  cpDb = getFirestore(app, "asia-main");
  storage = getStorage(app);
  auth = getAuth(app);
});

afterAll(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  result.standIns = { cancelCalls: cancelCalls.length, auditCalls: auditCalls.length,
    auditPayloadsWithUid: auditCalls.filter((c) => containsNeedle(c, UID)).length };
  result.loggerUidLeaks = logs.filter((entry) => containsNeedle(entry, UID)).length;
  fs.writeFileSync(path.join(OUT_DIR, "result.json"), JSON.stringify(result, null, 2) + "\n", "utf8");
  fs.writeFileSync(path.join(OUT_DIR, "coverage.md"), renderCoverage(), "utf8");
  fs.writeFileSync(path.join(OUT_DIR, "logger.json"), JSON.stringify(logs, null, 1) + "\n", "utf8");
  if (app) await deleteApp(app);
});

function renderCoverage() {
  const lines = [
    `# W12 種子涵蓋表（${result.passed ? "通過" : "未通過"}）`,
    "",
    "| 位置 id | 動作 | 預期 | 種了幾份 | 跑完仍在 | 仍含本人 | 判定 |",
    "|---|---|---|---|---|---|---|",
  ];
  for (const row of result.coverage) {
    lines.push(`| ${row.id} | ${row.action} | ${row.expect} | ${row.seeded} | ${row.remaining} | ${row.residual} | ${row.ok ? "OK" : "NG"} |`);
  }
  lines.push("", `失敗：${result.failures.length}`, ...result.failures.map((f) => `- ${f}`), "");
  return lines.join("\n");
}

test("W12 刪除帳號全流程（申請 → 站長核准 → finalize 完成）", async () => {
  const table = loadLocationTable();
  const target = seedMod.buildTargetSeed();
  const control = seedMod.buildControlSeed();

  // ── 種子
  await db.doc("accountDeletionConfig/runtime").set({ enabled: true });
  await db.doc(`users/${OWNER}`).set({ uid: OWNER, displayName: "W12站長", role: "super_admin" });
  await cpDb.doc("cpOwnerConfig/removal").set({ uids: [OWNER] });
  await writeDocs(db, [...target.main, ...control.main]);
  await writeDocs(cpDb, [...target.cp, ...control.cp]);
  for (const item of [...target.storage, ...control.storage]) {
    await storage.bucket(BUCKETS[item.bucket]).file(item.path).save(Buffer.from("w12"), { resumable: false });
  }
  await auth.createUser({ uid: UID, displayName: NAME });
  await auth.createUser({ uid: CTRL, displayName: "W12對照" });
  mark("種子完成", { mainDocs: target.main.length + control.main.length, cpDocs: target.cp.length + control.cp.length });

  const beforeMain = await dumpDb(db);
  const beforeCp = await dumpDb(cpDb);
  const statsBefore = await userStatsSnapshot();
  const courseBefore = { target: courseInputsFrom(beforeMain, "teamCourse"), control: courseInputsFrom(beforeMain, "teamCourse_c") };
  const aggBefore = eventAggregates(beforeMain);

  // ── 組裝（與 functions/index.js 相同的兩個組裝函式）
  const getFirestoreFn = (id) => (id === "asia-main" ? cpDb : db);
  const apple = seedMod.makeAppleDeps();
  const phaseHandlers = createAccountDeletionPhaseHandlers({
    ...apple.deps,
    db, FieldValue, FieldPath, Timestamp, now, getFirestore: getFirestoreFn, getStorage: () => storage, authAdmin: auth,
    cancelRegistrationsForEvent: cancelRegistrationsForEventStandIn, writeAudit: writeAuditStandIn,
    formatTime: taipeiTime, projectId: PROJECT_ID,
  });
  const completionFinalizer = createAccountDeletionCompletionFinalizer({
    db, FieldValue, Timestamp, now, logger, getFirestore: getFirestoreFn,
    getMessagingApi: () => { throw new Error("LINE 不應被呼叫（開關預設關）"); },
    getChannelAccessToken: () => { throw new Error("LINE 不應被呼叫（開關預設關）"); },
  });
  const tick = createAccountDeletionTickHandler({
    db, FieldPath, FieldValue, authAdmin: auth, logger, now, getFirestore: getFirestoreFn, phaseHandlers, completionFinalizer,
  });
  const selfHandler = createAccountDeletionSelfHandler({
    db, FieldValue, FieldPath, HttpsError, logger, now, randomBytes: crypto.randomBytes, randomInt: crypto.randomInt,
  });
  const adminHandler = createAccountDeletionAdminHandler({
    db, FieldPath, FieldValue, HttpsError, logger, now, projectId: PROJECT_ID,
    getStorage: () => storage, getAuth: () => auth, getFirestore: getFirestoreFn,
    getCallerRole: async (request) => (request.auth.uid === OWNER ? "super_admin" : "user"),
    getUserRole: async () => "user",
    writeAudit: writeAuditStandIn,
  });
  const asOwner = (data) => adminHandler({ auth: { uid: OWNER, token: {} }, data });
  const reqRef = db.doc(`accountDeletionRequests/${UID}`);
  const reqData = async () => { const s = await reqRef.get(); return s.exists ? s.data() : null; };

  // ── 1. 本人申請
  const submitted = await selfHandler({
    auth: { uid: UID, token: { auth_time: Math.floor(clock / 1000) } },
    data: { action: "submit", confirm: true, noticeVersion: "v1-20261215" },
  });
  const caseId = (await reqData()).caseId;
  const statusCode = (await reqData()).statusCode;
  const codeHash = crypto.createHash("sha256").update(String(statusCode)).digest("hex");
  mark("本人送出申請", { state: (await reqData()).state, created: submitted && submitted.created });
  expect((await reqData()).state).toBe("cooling_off");

  // ── 2. 冷靜期 7 天後 tick：有擋申請的職務 → pending_duties
  clock += 7 * DAY + 60 * 1000;
  await tick();
  mark("冷靜期滿 tick", { state: (await reqData()).state });
  expect((await reqData()).state).toBe("pending_duties");

  // ── 3. 本人自行處理職務（模擬：主席交給同伴、隱性主席補主席、賽事結束）
  await db.doc("teams/teamChair").update({ captainUid: P1 });
  await db.doc("teams/teamImplicit").update({ captainUid: P1 });
  await db.doc("tournaments/tHost").update({ ended: true });
  clock += TICK_MS;
  await tick();
  mark("職務處理後 tick", { state: (await reqData()).state });
  expect((await reqData()).state).toBe("awaiting_confirmation");

  // ── 4. 站長試算 → 確認
  clock += 60 * 60 * 1000;
  const dry = await asOwner({ action: "dryRun", caseId });
  result.reviewCounts = dry.reviewCounts;
  mark("站長試算", { issued: dry.issued, executable: dry.executable, estimatedWrites: dry.estimatedWrites, notIssuedReason: dry.notIssuedReason });
  expect(dry.issued).toBe(true);
  clock += 5 * 60 * 1000;
  const confirmed = await asOwner({ action: "confirm", caseId, summaryHash: dry.summaryHash });
  mark("站長確認", { confirmed: confirmed.confirmed, reason: confirmed.reason });
  expect(confirmed.confirmed).toBe(true);

  // ── 5. 排程 tick 推進到完成
  // §3.1850 W12 案：信箱位置做完之後（刪本體之前），模擬其他寫入端往本人信箱插一封站內信；結束後信箱必須為空
  const LATE_INBOX_PATH = `users/${UID}/inbox/w12_late_after_inbox_done`;
  let lateInboxInserted = false;
  let completed = false;
  for (let i = 0; i < MAX_TICKS && !completed; i += 1) {
    clock += TICK_MS;
    const summary = await tick();
    result.ticks += 1;
    for (const [k, v] of Object.entries(summary.execution || {})) result.execution[k] = (result.execution[k] || 0) + v;
    await simulateExistingTriggers();
    await cpTriggerStandIn();
    const data = await reqData();
    if (data === null) {
      completed = true;
      mark("完成（申請文件已由終結器刪除）", { ticks: result.ticks });
      break;
    }
    if (!lateInboxInserted && Array.isArray(data.execDone) && data.execDone.includes("main.users.inbox")) {
      await db.doc(LATE_INBOX_PATH).set({
        id: "w12_late_after_inbox_done", title: "執行途中寫進來的站內信", body: "w12", type: "activity",
        read: false, fromUid: "system", createdAt: Timestamp.fromMillis(clock),
      });
      lateInboxInserted = true;
      mark("執行途中插入站內信（信箱位置已完成）", { usersDocDone: data.execDone.includes("main.users.doc") });
    }
    if (data.state === "manual_review") {
      const location = data.manualLocation || null;
      result.manualStops.push({ tick: result.ticks, step: data.manualStep || null, location });
      mark("轉需人工", { step: data.manualStep || null, location });
      if (!location || !MANUAL_FIXES[location]) {
        fail(`非預期轉需人工：step=${data.manualStep} location=${location}`);
        break;
      }
      await MANUAL_FIXES[location](db);
      clock += 11 * 60 * 1000;
      const resumed = await asOwner({ action: "resume", caseId, reasonCode: "other" });
      mark("站長人工處理後續跑", { location, resumed: resumed.resumed });
    }
  }
  if (!completed) fail(`未在 ${MAX_TICKS} 輪內完成`);
  if (!lateInboxInserted) fail("沒有插入執行途中的站內信（信箱位置一直沒完成）");
  const lateInbox = await db.collection(`users/${UID}/inbox`).listDocuments();
  result.lateInbox = { inserted: lateInboxInserted, remaining: lateInbox.length };
  if (lateInbox.length !== 0) fail(`結束後本人信箱仍有 ${lateInbox.length} 份`);

  // ── 6. 驗收
  const afterMain = await dumpDb(db);
  const afterCp = await dumpDb(cpDb);
  const receipt = afterMain[`${RECEIPTS_COLLECTION}/${caseId}`];
  if (!receipt) fail("缺完成收據");
  if (receipt && containsNeedle(receipt, UID)) fail("收據含本人 uid");

  // 刪除完成查詢（§3.2217）：完成紀錄只有三欄；稽核與紀錄不含查詢碼或雜湊
  expect(statusCode).toMatch(/^[2-9A-HJ-NP-Z]{12}$/);
  const lookupDoc = afterMain[`accountDeletionStatusLookups/${codeHash}`] || {};
  expect(Object.keys(lookupDoc).sort()).toEqual(["completedAt", "expireAt", "schemaVersion"]);
  for (const text of [JSON.stringify(logs), JSON.stringify(auditCalls)]) {
    expect(text).not.toContain(statusCode);
    expect(text).not.toContain(codeHash);
  }

  // 期望的人工處理位置都有停到
  const expectedManual = Object.keys(MANUAL_FIXES).sort();
  const gotManual = [...new Set(result.manualStops.map((m) => m.location))].sort();
  if (JSON.stringify(expectedManual) !== JSON.stringify(gotManual)) {
    fail(`轉需人工位置不符：預期 ${expectedManual.join(",")}，實際 ${gotManual.join(",")}`);
  }

  // 逐份文件判定
  const docVerdicts = new Map();
  const judge = (doc, before, after) => {
    const keep = doc.keep || [];
    const exists = after !== undefined;
    const residual = exists && residualOf(doc.path, after, keep);
    let ok;
    switch (doc.expect) {
      case "delete": ok = !exists; break;
      case "anon":
      case "duty":
      case "manual": ok = !residual && (doc.expect === "manual" || exists); break;
      case "retain": ok = exists && stable(before) === stable(after); break;
      default: ok = true;
    }
    return { exists, residual, ok };
  };
  const allTarget = [...target.main, ...target.cp.map((d) => ({ ...d, cp: true }))];
  for (const doc of allTarget) {
    const before = doc.cp ? beforeCp[doc.path] : beforeMain[doc.path];
    const after = doc.cp ? afterCp[doc.path] : afterMain[doc.path];
    const verdict = judge(doc, before, after);
    docVerdicts.set(`${doc.row}|${doc.path}`, verdict);
    if (doc.row && !verdict.ok) fail(`${doc.row} ${doc.expect} 不符：${doc.path}（exists=${verdict.exists} residual=${verdict.residual}）`);
  }
  // Apple 授權只撤銷本人那一份、剛好一次
  result.appleRevokes = apple.revoked.length;
  if (apple.revoked.length !== 1 || apple.revoked[0] !== seedMod.APPLE_TOKENS[""]) fail("Apple 撤銷次數或對象不符");

  // 特定設計檢查
  const peerThread = afterMain[`users/${P1}/pmThreads/${UID}__${P1}`];
  if (!peerThread || peerThread.peerDeleted !== true) fail("對方會話未標 peerDeleted");
  const hostActive = afterMain["events/evHostActive"];
  if (!hostActive || hostActive.creatorUid !== P1) fail("主辦未轉給第一位有效委託人");
  const hostActive2 = afterMain["events/evHostActive2"];
  if (!hostActive2 || hostActive2.status !== "cancelled") fail("無委託人的未結束活動未取消");
  const gOwned = afterMain["pmGroups/gOwned"];
  if (!gOwned || gOwned.ownerUid !== P1) fail("群組未移交給最早加入的成員");
  const auditMirror = afterMain["pmGroupAudit/g1/messages/gm1"];
  if (!auditMirror || !auditMirror.pmGroupAuditExpireAt) fail("本人群組訊息稽核文件未補 pmGroupAuditExpireAt");
  const regActive = afterMain["events/evFuture1/registrations/regActive"];
  if (!regActive || regActive.status !== "cancelled") fail("未來報名未取消");

  // Storage
  for (const item of [...target.storage, ...control.storage]) {
    const [exists] = await storage.bucket(BUCKETS[item.bucket]).file(item.path).exists();
    const ok = item.expect === "delete" ? !exists : exists;
    result.storage.push({ row: item.row, bucket: item.bucket, control: item.expect === "retain", exists, ok });
    if (!ok) fail(`Storage ${item.row} ${item.expect} 不符`);
  }

  // Auth
  let targetAuth = "exists";
  try { await auth.getUser(UID); } catch (e) { targetAuth = e.code; }
  let controlAuth = "exists";
  try { await auth.getUser(CTRL); } catch (e) { controlAuth = e.code; }
  result.authAfter = { target: targetAuth, control: controlAuth };
  if (targetAuth !== "auth/user-not-found") fail("本人 Auth 帳號未刪");
  if (controlAuth !== "exists") fail("對照帳號 Auth 被動到");

  // 對照組：每份文件完全不變
  for (const doc of [...control.main, ...control.cp.map((d) => ({ ...d, cp: true }))]) {
    if (doc.data === null) continue;
    const before = doc.cp ? beforeCp[doc.path] : beforeMain[doc.path];
    const after = doc.cp ? afterCp[doc.path] : afterMain[doc.path];
    if (stable(before) !== stable(after)) {
      result.controlChanged.push({ path: doc.path, diff: diffObjects(before, after).slice(0, 5) });
    }
  }
  if (result.controlChanged.length > 0) fail(`對照資料被動到 ${result.controlChanged.length} 份`);

  // 全庫殘留：跑完仍含本人 uid 或名字的文件，必須是種子標明保留或設計保留參照的文件
  const allowed = new Map();
  for (const doc of allTarget) {
    if (doc.expect === "retain") allowed.set(`${doc.cp ? "cp" : "main"}:${doc.path}`, `保留（${doc.row}：${doc.note}）`);
    if ((doc.keep || []).length > 0) allowed.set(`main:${doc.path}`, `設計保留參照（${doc.row}：${doc.note}）`);
  }
  const keepOf = new Map(allTarget.filter((d) => (d.keep || []).length > 0).map((d) => [d.path, d.keep]));
  for (const [dbName, dump] of [["main", afterMain], ["cp", afterCp]]) {
    for (const [p, data] of Object.entries(dump)) {
      const keep = keepOf.get(p) || [];
      const raw = p.includes(UID) || containsNeedle(data, UID) || containsNeedle(data, NAME);
      if (!raw) continue;
      if (keep.length > 0 && !residualOf(p, data, keep)) {
        result.allowedResiduals.push({ db: dbName, path: p, reason: `設計保留參照（${keep.filter((k) => !k.startsWith("__")).join(",") || "文件路徑"}）` });
        continue;
      }
      const reason = allowed.get(`${dbName}:${p}`);
      if (reason) result.allowedResiduals.push({ db: dbName, path: p, reason });
      else result.unexpectedResiduals.push({ db: dbName, path: p, sample: JSON.stringify(data).slice(0, 300) });
    }
  }
  if (result.unexpectedResiduals.length > 0) fail(`非預期殘留 ${result.unexpectedResiduals.length} 份`);

  // 涵蓋表：位置表每一列非 none 都要有種子
  const rowsSeeded = new Map();
  for (const doc of allTarget) {
    if (!doc.row) continue;
    const list = rowsSeeded.get(doc.row) || [];
    list.push(doc);
    rowsSeeded.set(doc.row, list);
  }
  for (const item of target.storage) {
    const list = rowsSeeded.get(item.row) || [];
    list.push({ storage: item });
    rowsSeeded.set(item.row, list);
  }
  for (const entry of table.entries) {
    if (entry.action === "none") continue;
    let docs = rowsSeeded.get(entry.id) || [];
    let expectLabel = [...new Set(docs.map((d) => (d.storage ? d.storage.expect : d.expect)))].join("／");
    let seeded = docs.length;
    let remaining = 0;
    let residual = 0;
    let ok = seeded > 0;
    for (const d of docs) {
      if (d.storage) {
        const s = result.storage.find((x) => x.row === entry.id && !x.control && x.bucket === d.storage.bucket);
        if (s && s.exists) { remaining += 1; residual += 1; }
        if (!s || !s.ok) ok = false;
        continue;
      }
      const v = docVerdicts.get(`${d.row}|${d.path}`);
      if (v.exists) remaining += 1;
      if (v.residual) residual += 1;
      if (!v.ok) ok = false;
    }
    if (entry.id === "cp.removal-job") {
      seeded = 1;
      expectLabel = "retain（替身寫入的工作文件）";
      remaining = afterCp[`cpRemovalJobs/${cpRemovalJobId(UID)}`] ? 1 : 0;
      ok = remaining === 1;
    }
    if (seeded === 0) fail(`位置沒有種子：${entry.id}`);
    result.coverage.push({ id: entry.id, action: entry.action, expect: expectLabel, seeded, remaining, residual, ok });
  }

  // 統計前後
  const statsAfter = await userStatsSnapshot();
  const courseAfter = { target: courseInputsFrom(afterMain, "teamCourse"), control: courseInputsFrom(afterMain, "teamCourse_c") };
  const aggAfter = eventAggregates(afterMain);
  result.stats = {};
  for (const key of Object.keys(statsBefore)) {
    result.stats[key] = { before: statsBefore[key], after: statsAfter[key], diff: diffObjects(statsBefore[key], statsAfter[key]) };
  }
  result.courseStats = {
    target: diffObjects(courseBefore.target, courseAfter.target),
    control: diffObjects(courseBefore.control, courseAfter.control),
  };
  result.eventAggregates = diffObjects(aggBefore, aggAfter);
  for (const key of [CTRL, C2]) {
    if (result.stats[key].diff.length > 0) fail(`對照帳號統計改變：${key}`);
  }
  if (result.courseStats.control.length > 0) fail("對照俱樂部課程統計改變");

  result.passed = result.failures.length === 0;
  expect(result.failures).toEqual([]);
});
