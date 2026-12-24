"use strict";

/**
 * 3a 刪除帳號 W12：單項情境案（顧問 §3.1856、§3.1860）。與主流程分開跑（各自一份空模擬器），避免互相污染全庫快照。
 *
 * - B1～B3（§3.1856，草稿見 early-review/verify-a13-a16-b.md）：去識別與職務處理函式直接建，跑在真 Firestore 模擬器上。
 *   B1-b、B2-b、B3-d 是「目前已知行為」的釘子（名稱寫明已知缺口／已知轉人工），顧問若裁定要堵，改斷言。
 * - Apple 會員（§3.2245）：撤銷成功的完整一輪（登入→申請→撤回→再申請→執行→完成→再登入是新代號），
 *   以及撤銷一直失敗時第 5 次之後仍完成。Apple 端是假回應，金鑰與權杖當場產生。
 * - A14（§3.1860）：本人撤回後兩個旗標同交易清掉 → 當晚新活動摘要收得到、別人刪帳號時可被選為接手主辦。
 * - A1（§3.1856）：站長取消在「還原完、寫撤回前」中斷 → 排程不得照常推進，轉需人工 cancel_interrupted 並重新鎖定；
 *   站長再取消可救回，旗標清掉、摘要與接手主辦都恢復（同時驗 A14 的站長取消路徑）。
 *
 * 只能經由 tests/emulator-w12/run-w12.js 在模擬器內執行（Firestore＋Storage＋Auth）；不在 tests/unit/。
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

const { createDeidentifyEventHandler } = require("../../functions/account-deletion-deidentify-handlers");
const { createDutyHandler } = require("../../functions/account-deletion-duty-handlers");
const { createResidualScanHandler } = require("../../functions/account-deletion-residual-handlers");
const { sha256Hex, createAccountDeletionAdminHandler } = require("../../functions/account-deletion-admin");
const { createAccountDeletionSelfHandler } = require("../../functions/account-deletion-self");
const { createAccountDeletionTickHandler } = require("../../functions/account-deletion-tick");
const {
  createAccountDeletionPhaseHandlers,
  createAccountDeletionCompletionFinalizer,
} = require("../../functions/account-deletion-wiring");
const digest = require("../../functions/new-event-inbox-digest");
const { cpRemovalJobId } = require("../../functions/account-deletion-cleanup");
const { issueLoginNonce } = require("../../functions/login-nonce");
const { createIosAppConsent } = require("../../functions/ios-app-consent");
const { createAppleCustomTokenHandler } = require("../../functions/apple-login");
const helpers = require("../unit/app-login-test-helpers");

const PROJECT_ID = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "";
const OUT_DIR = process.env.W12_OUT || path.join(__dirname, "out", "adhoc-cases");
const BUCKETS = { default: `${PROJECT_ID}.firebasestorage.app` };

const U_SELF = `U${"a1".repeat(16)}`;
const U_OTHER = `U${"b2".repeat(16)}`;
const U_HOST = `U${"c3".repeat(16)}`;
const OWNER = `U${"0f".repeat(16)}`;
const CASE_ID = "DR-1215-TEST";
const SEED = "s".repeat(64);
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 11, 15, 2, 0, 0); // 2026-12-15 10:00 台北
const ANON = "anon_";
const DELETED_NAME = "已刪除的使用者";

jest.setTimeout(10 * 60 * 1000);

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

const CASES = [
  "B1", "B1-b", "B2-a", "B2-b", "B3-a", "B3-b", "B3-c", "B3-d", "B3-e",
  "A14-本人撤回", "A1-取消中斷", "N1-舊登入送出",
  "Apple-撤銷成功", "Apple-撤銷失敗仍完成",
];
const result = { passed: false, projectId: PROJECT_ID, isolation: null, completed: [], notes: {}, loggerUidLeaks: 0 };

function assertIsolation() {
  const dirs = JSON.parse(process.env.W12_ISOLATION_DIRS || "null");
  const info = {
    projectId: PROJECT_ID,
    firestore: process.env.FIRESTORE_EMULATOR_HOST || null,
    storage: process.env.FIREBASE_STORAGE_EMULATOR_HOST || process.env.STORAGE_EMULATOR_HOST || null,
    auth: process.env.FIREBASE_AUTH_EMULATOR_HOST || null,
    credentialFileExists: process.env.GOOGLE_APPLICATION_CREDENTIALS
      ? fs.existsSync(process.env.GOOGLE_APPLICATION_CREDENTIALS) : null,
    matchesDriver: !!dirs && dirs.CLOUDSDK_CONFIG === process.env.CLOUDSDK_CONFIG,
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

beforeAll(() => {
  assertIsolation();
  app = initializeApp({ projectId: PROJECT_ID, storageBucket: BUCKETS.default }, `w12c-${Date.now()}`);
  db = getFirestore(app);
  cpDb = getFirestore(app, "asia-main");
  storage = getStorage(app);
  auth = getAuth(app);
});

beforeEach(async () => {
  clock = T0;
  for (const database of [db, cpDb]) {
    for (const col of await database.listCollections()) await database.recursiveDelete(col);
  }
  const listed = await auth.listUsers(1000);
  for (const user of listed.users) await auth.deleteUser(user.uid);
});

afterAll(async () => {
  result.passed = CASES.every((name) => result.completed.includes(name));
  result.loggerUidLeaks = logs.filter((entry) => JSON.stringify(entry).includes(U_SELF)).length;
  if (result.loggerUidLeaks > 0) result.passed = false;
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, "result.json"), JSON.stringify(result, null, 2) + "\n", "utf8");
  if (app) await deleteApp(app);
});

// ───────────────────────── 共用工具
async function residualPaths(needle = U_SELF) {
  const hits = [];
  function walk(value, where, docPath) {
    if (typeof value === "string") {
      if (value === needle) hits.push(`${docPath}#${where}`);
    } else if (Array.isArray(value)) {
      value.forEach((v, i) => walk(v, `${where}[${i}]`, docPath));
    } else if (value && typeof value === "object" && !(value instanceof Timestamp)) {
      for (const [k, v] of Object.entries(value)) walk(v, where ? `${where}.${k}` : k, docPath);
    }
  }
  for (const [label, database] of [["main", db], ["cp", cpDb]]) {
    const stack = [...(await database.listCollections())];
    while (stack.length > 0) {
      const col = stack.pop();
      for (const ref of await col.listDocuments()) {
        const snap = await ref.get();
        if (ref.path.includes(needle)) hits.push(`${label}:${ref.path}#__path__`);
        if (snap.exists) walk(snap.data(), "", `${label}:${ref.path}`);
        stack.push(...(await ref.listCollections()));
      }
    }
  }
  return hits;
}

const updateTimeOf = async (p) => (await db.doc(p).get()).updateTime.toMillis();
const data = async (p) => { const s = await db.doc(p).get(); return s.exists ? s.data() : null; };

const deidentify = () => createDeidentifyEventHandler({ db, FieldValue, FieldPath, now, hashFn: sha256Hex });
const ctxFor = (locationId, uid = U_SELF, scanCursor = null) => ({
  uid, caseId: CASE_ID, seed: SEED, locationId, scanCursor,
  limits: { maxReads: 300, maxWrites: 400 }, deadlineMs: clock + 60 * 1000,
});

async function runUntilDone(handler, locationId, uid = U_SELF, maxRounds = 20) {
  let cursor = null;
  for (let i = 0; i < maxRounds; i += 1) {
    const out = await handler(ctxFor(locationId, uid, cursor));
    if (out.done === true) return out;
    cursor = out.scanCursor || null;
  }
  throw new Error(`${locationId} 未在 ${maxRounds} 輪內完成`);
}

const auditCalls = [];
function dutyHandler() {
  return createDutyHandler({
    db, FieldPath, FieldValue, Timestamp, now, cpDb, logger,
    cancelRegistrationsForEvent: async () => ({ cancelledCount: 0, alreadyCancelledCount: 0, promotedCount: 0, noRegistration: true }),
    writeAudit: async (payload) => { auditCalls.push(payload); },
    formatTime: (ms) => new Date(ms).toISOString(),
  });
}

async function expectCode(promise, code) {
  let caught = null;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).not.toBeNull();
  expect(caught.code).toBe(code);
}

// 活動日期：台北「今天 10:00～12:00」（T0 當天）、2099 未來、兩天前
const TODAY_RANGE = "2026/12/15 10:00~12:00";
const TODAY_END = Date.UTC(2026, 11, 15, 4, 0, 0);
const FUTURE_RANGE = "2099/06/15 10:00~12:00";
const PAST_RANGE = "2026/12/13 10:00~12:00";

// ───────────────────────── B1
async function seedB1(variant) {
  await db.doc("events/ev1").set({
    id: "ev1", title: "B1 活動", date: TODAY_RANGE, status: "open", creatorUid: U_OTHER,
    participantsWithUid: variant === "b"
      ? [{ uid: U_OTHER, name: "對方" }, { uid: U_SELF, name: "本人" }]
      : [{ uid: U_OTHER, name: "對方" }],
    participants: variant === "b" ? ["對方", "本人"] : ["對方"],
  });
  await db.doc("events/ev1/registrations/r_self").set({ userId: U_SELF, status: "cancelled", userName: "本人" });
  if (variant !== "b") {
    await db.doc("events/ev1/activityRecords/a_self").set({ uid: U_SELF, status: "cancelled", eventId: "ev1" });
  }
}

async function b1EarlyPhase() {
  const handler = deidentify();
  clock = T0 + 30 * MIN;
  const first = await handler(ctxFor("main.registrations.closed"));
  expect(first.done).toBe(false);
  expect(first.scanCursor).toBeNull();
  const reg = await data("events/ev1/registrations/r_self");
  expect(reg.userId).not.toBe(U_SELF);
  expect(reg.userId.startsWith(ANON)).toBe(true);
  // 同一時間再跑：報名已匿名，查不到這場了（B1 描述的現象）
  const second = await handler(ctxFor("main.registrations.closed"));
  expect(second.done).toBe(true);
  return handler;
}

test("B1 已取消報名提前去識別後，活動結束由活動紀錄撿回整場處理（§3.1856 B1）", async () => {
  await seedB1("a");
  const handler = await b1EarlyPhase();
  expect((await data("events/ev1/activityRecords/a_self")).uid).toBe(U_SELF);

  await db.doc("events/ev1").update({ status: "ended" });
  clock = TODAY_END + 7 * HOUR;
  const out = await handler(ctxFor("main.activity-records"));
  expect(out.done).toBe(true);
  expect((await data("events/ev1/activityRecords/a_self")).uid.startsWith(ANON)).toBe(true);
  expect(await residualPaths()).toEqual([]);
  result.completed.push("B1");
});

test("B1-b 已知缺口：名單陣列殘留本人且沒有活動紀錄時，靜默留下（§3.1856 B1，未裁定前釘住現況）", async () => {
  await seedB1("b");
  const handler = await b1EarlyPhase();

  await db.doc("events/ev1").update({ status: "ended" });
  clock = TODAY_END + 7 * HOUR;
  for (const locationId of [
    "main.activity-records", "main.attendance-records", "main.events.host-closed",
    "main.events.owner-captain", "main.registrations.closed",
  ]) {
    const out = await handler(ctxFor(locationId));
    expect(out.done).toBe(true);
  }
  const ev = await data("events/ev1");
  expect(ev.participantsWithUid.some((e) => e.uid === U_SELF)).toBe(true);
  const residual = createResidualScanHandler({ db, FieldPath, FieldValue, now, hashFn: sha256Hex });
  const scanned = await runUntilDone(residual, "_residual_scan");
  expect(scanned.done).toBe(true);
  const left = await residualPaths();
  expect(left).toEqual(["main:events/ev1#participantsWithUid[1].uid"]);
  result.notes["B1-b"] = { leftPaths: left.length };
  result.completed.push("B1-b");
});

// ───────────────────────── B2
async function seedB2(withCompanionRecord) {
  await db.doc("events/ev2").set({
    id: "ev2", title: "B2 活動", date: TODAY_RANGE, status: "open", creatorUid: U_OTHER,
    participantsWithUid: [{ uid: U_SELF, name: "本人" }, { uid: "cmp_1", name: "同行甲" }],
    participants: ["本人", "同行甲"],
  });
  await db.doc("events/ev2/registrations/r_main").set({ userId: U_SELF, status: "confirmed", userName: "本人" });
  await db.doc("events/ev2/registrations/r_cmp").set({
    userId: U_SELF, participantType: "companion", companionId: "cmp_1", companionName: "同行甲", status: "cancelled",
  });
  if (withCompanionRecord) {
    await db.doc("events/ev2/activityRecords/a_cmp").set({
      uid: U_SELF, companionId: "cmp_1", participantType: "companion", status: "registered", eventId: "ev2",
    });
  }
}

async function b2Run() {
  const handler = deidentify();
  clock = T0 + 30 * MIN;
  const early = await handler(ctxFor("main.registrations.closed"));
  expect(early.done).toBe(false);
  const cmp = await data("events/ev2/registrations/r_cmp");
  expect(cmp.companionId.startsWith(ANON)).toBe(true);
  expect((await data("events/ev2/registrations/r_main")).userId).toBe(U_SELF);
  const cmpTime = await updateTimeOf("events/ev2/registrations/r_cmp");

  await db.doc("events/ev2").update({ status: "ended" });
  clock = TODAY_END + 7 * HOUR;
  const late = await handler(ctxFor("main.registrations.closed"));
  expect(late.done).toBe(true);
  // 冪等：已處理的同行者報名不會被改第二次
  expect(await updateTimeOf("events/ev2/registrations/r_cmp")).toBe(cmpTime);
  return data("events/ev2");
}

test("B2-a 同行者另有活動紀錄帶原 key：名單兩筆都換掉（§3.1856 B2）", async () => {
  await seedB2(true);
  const ev = await b2Run();
  expect(ev.participantsWithUid.map((e) => e.uid).every((u) => u.startsWith(ANON))).toBe(true);
  expect(ev.participantsWithUid.map((e) => e.name)).toEqual([DELETED_NAME, DELETED_NAME]);
  expect(ev.participants).toEqual([DELETED_NAME, DELETED_NAME]);
  result.completed.push("B2-a");
});

test("B2-b 已知缺口：同行者沒有其他紀錄時，名單裡同行者原 key 與名字留著（§3.1856 B2，未裁定前釘住現況）", async () => {
  await seedB2(false);
  const ev = await b2Run();
  expect(ev.participantsWithUid[0].uid.startsWith(ANON)).toBe(true);
  expect(ev.participantsWithUid[1]).toEqual({ uid: "cmp_1", name: "同行甲" });
  expect(ev.participants).toEqual([DELETED_NAME, "同行甲"]);
  result.completed.push("B2-b");
});

// ───────────────────────── B3
test("B3-a 建立者、沒有委託人、沒有報名：取消活動後去識別完成（§3.1856 B3）", async () => {
  clock = Date.now();
  await db.doc("events/ev3").set({ id: "ev3", title: "B3a", date: FUTURE_RANGE, status: "open", creatorUid: U_SELF, creator: "本人" });
  const duty = dutyHandler();
  const out = await runUntilDone(duty, "main.events.host-active");
  expect(out.done).toBe(true);
  expect((await data("events/ev3")).status).toBe("cancelled");
  const opLog = await data(`operationLogs/acctdel_${CASE_ID}_evc_ev3`);
  expect(opLog).not.toBeNull();
  expect(JSON.stringify(opLog)).not.toContain(U_SELF);

  const closed = await runUntilDone(deidentify(), "main.events.host-closed");
  expect(closed.done).toBe(true);
  expect((await data("events/ev3")).creatorUid.startsWith(ANON)).toBe(true);
  expect(await residualPaths()).toEqual([]);
  result.completed.push("B3-a");
});

test("B3-b 建立者兼擁有者、有一位有效委託人：移交後擁有者位置完成（§3.1856 B3）", async () => {
  clock = Date.now();
  await db.doc(`users/${U_OTHER}`).set({ uid: U_OTHER, displayName: "委託人" });
  await db.doc("events/ev4").set({
    id: "ev4", title: "B3b", date: FUTURE_RANGE, status: "open", creatorUid: U_SELF, ownerUid: U_SELF, delegateUids: [U_OTHER],
  });
  const out = await runUntilDone(dutyHandler(), "main.events.host-active");
  expect(out.done).toBe(true);
  const ev = await data("events/ev4");
  expect(ev.creatorUid).toBe(U_OTHER);
  expect(ev.ownerUid).toBe(U_OTHER);
  expect(ev.status).toBe("open");
  expect(await data(`users/${U_OTHER}/inbox/acctdel_${CASE_ID}_host_ev4`)).not.toBeNull();
  const oc = await runUntilDone(deidentify(), "main.events.owner-captain");
  expect(oc.done).toBe(true);
  result.completed.push("B3-b");
});

test("B3-c 委託人帶刪除執行中旗標：不被選為接手主辦，轉人工且活動零寫入（§3.1856 B3、A14 連帶）", async () => {
  clock = Date.now();
  await db.doc(`users/${U_OTHER}`).set({ uid: U_OTHER, displayName: "委託人", accountDeletionExecuting: true });
  await db.doc("events/ev4").set({
    id: "ev4", title: "B3c", date: FUTURE_RANGE, status: "open", creatorUid: U_SELF, ownerUid: U_SELF, delegateUids: [U_OTHER],
  });
  const before = await updateTimeOf("events/ev4");
  await expectCode(dutyHandler()(ctxFor("main.events.host-active")), "host_transfer_no_valid_delegate");
  expect(await updateTimeOf("events/ev4")).toBe(before);
  result.completed.push("B3-c");
});

test("B3-d 已知轉人工：只是未開始活動的隊長、沒有報名 → 擁有者位置 deidentify_residue（§3.1856 B3，正式 0 筆）", async () => {
  clock = Date.now();
  await db.doc("events/ev5").set({ id: "ev5", title: "B3d", date: FUTURE_RANGE, status: "open", creatorUid: U_OTHER, captainUid: U_SELF });
  const before = await updateTimeOf("events/ev5");
  const out = await runUntilDone(dutyHandler(), "main.events.host-active");
  expect(out.done).toBe(true);
  expect(await updateTimeOf("events/ev5")).toBe(before);
  await expectCode(deidentify()(ctxFor("main.events.owner-captain")), "deidentify_residue");
  expect(await updateTimeOf("events/ev5")).toBe(before);
  result.completed.push("B3-d");
});

test("B3-e 同 B3-d 但活動已結束：擁有者位置完成、隊長換成匿名值（§3.1856 B3）", async () => {
  clock = Date.now();
  await db.doc("events/ev5").set({ id: "ev5", title: "B3e", date: PAST_RANGE, status: "ended", creatorUid: U_OTHER, captainUid: U_SELF });
  const out = await runUntilDone(deidentify(), "main.events.owner-captain");
  expect(out.done).toBe(true);
  expect((await data("events/ev5")).captainUid.startsWith(ANON)).toBe(true);
  expect(await residualPaths()).toEqual([]);
  result.completed.push("B3-e");
});

// ───────────────────────── A14／A1 共用：摘要與接手主辦
const DIGEST_RUN = Date.UTC(2026, 11, 25, 15, 5); // 2026-12-25 23:05 台北
const DIGEST_DAY_START = Date.UTC(2026, 11, 24, 16, 0);
const DIGEST_INBOX = "ned_20261225";

async function runDigestFor(uid) {
  await db.doc("events/dg_new").set({
    creatorUid: `U${"9e".repeat(16)}`, sportTag: "football", status: "open", privateEvent: false, teamOnly: false,
    type: "play", regionEnabled: true, region: "北部", cities: ["台北市"],
    startTimestamp: Timestamp.fromMillis(DIGEST_RUN + 2 * DAY), createdAt: Timestamp.fromMillis(DIGEST_DAY_START + 9 * HOUR),
    title: "摘要用活動",
  });
  const run = [];
  const handler = digest.createNewEventInboxDigestHandler({
    db, FieldValue, now: () => DIGEST_RUN,
    logger: { info: (tag, f) => run.push(f), warn: () => {}, error: () => {} },
  });
  await handler({ scheduleTime: new Date(DIGEST_RUN).toISOString() });
  const received = (await db.doc(`users/${uid}/inbox/${DIGEST_INBOX}`).get()).exists;
  await db.doc("events/dg_new").delete();
  await db.doc(`users/${uid}/inbox/${DIGEST_INBOX}`).delete();
  return { received, skippedDeleting: run[0] ? run[0].skippedDeleting : null };
}

async function hostTakeoverPicks(uid) {
  clock = Math.max(clock, Date.now());
  await db.doc(`users/${U_HOST}`).set({ uid: U_HOST, displayName: "另一位刪帳號者" });
  await db.doc("events/ev_take").set({
    id: "ev_take", title: "接手測試", date: FUTURE_RANGE, status: "open", creatorUid: U_HOST, delegateUids: [uid],
  });
  const out = await runUntilDone(dutyHandler(), "main.events.host-active", U_HOST);
  expect(out.done).toBe(true);
  return (await data("events/ev_take")).creatorUid === uid;
}

// 沒有 Apple 對照的案件不該讀密鑰或連外
const NO_APPLE_DEPS = {
  getSigninKey: () => { throw new Error("不應讀密鑰"); },
  getKeyring: () => { throw new Error("不應讀密鑰"); },
  fetchImpl: async () => { throw new Error("不應連外"); },
};

function makeHandlers({ appleDeps = NO_APPLE_DEPS, getMessagingApi, getChannelAccessToken } = {}) {
  const getFirestoreFn = (id) => (id === "asia-main" ? cpDb : db);
  const phaseHandlers = createAccountDeletionPhaseHandlers({
    ...appleDeps,
    db, FieldValue, FieldPath, Timestamp, now, getFirestore: getFirestoreFn, getStorage: () => storage, authAdmin: auth,
    cancelRegistrationsForEvent: async () => ({ cancelledCount: 0, alreadyCancelledCount: 0, promotedCount: 0, noRegistration: true }),
    writeAudit: async () => {}, formatTime: (ms) => new Date(ms).toISOString(), projectId: PROJECT_ID,
  });
  const completionFinalizer = createAccountDeletionCompletionFinalizer({
    db, FieldValue, Timestamp, now, logger, getFirestore: getFirestoreFn,
    getMessagingApi: getMessagingApi || (() => { throw new Error("LINE 不應被呼叫"); }),
    getChannelAccessToken: getChannelAccessToken || (() => { throw new Error("LINE 不應被呼叫"); }),
  });
  const tick = createAccountDeletionTickHandler({
    db, FieldPath, FieldValue, authAdmin: auth, logger, now, getFirestore: getFirestoreFn, phaseHandlers, completionFinalizer,
  });
  const self = createAccountDeletionSelfHandler({
    db, FieldValue, FieldPath, HttpsError, logger, now, randomBytes: crypto.randomBytes, randomInt: crypto.randomInt,
  });
  const adminDeps = (database) => ({
    db: database, FieldPath, FieldValue, HttpsError, logger, now, projectId: PROJECT_ID,
    getStorage: () => storage, getAuth: () => auth, getFirestore: getFirestoreFn,
    getCallerRole: async (request) => (request.auth.uid === OWNER ? "super_admin" : "user"),
    getUserRole: async () => "user",
    writeAudit: async () => {},
  });
  const admin = createAccountDeletionAdminHandler(adminDeps(db));
  return { tick, self, admin, adminDeps };
}

async function seedPerson() {
  await db.doc("accountDeletionConfig/runtime").set({ enabled: true });
  await db.doc(`users/${OWNER}`).set({ uid: OWNER, displayName: "站長", role: "super_admin" });
  await cpDb.doc("cpOwnerConfig/removal").set({ uids: [OWNER] });
  await db.doc(`users/${U_SELF}`).set({
    uid: U_SELF, displayName: "本人", favSports: ["football"], region: "台北市",
  });
  await auth.createUser({ uid: U_SELF, displayName: "本人" });
}

const submitAs = (self) => self({
  auth: { uid: U_SELF, token: { auth_time: Math.floor(clock / 1000) } },
  data: { action: "submit", confirm: true, noticeVersion: "v1-20261215" },
});

// 取消送出前重新登入（§3.1983）：token 不帶 auth_time，或登入時間在 30 天前
const submitAsStaleAuth = (self, token) => self({
  auth: { uid: U_SELF, token },
  data: { action: "submit", confirm: true, noticeVersion: "v1-20261215" },
});

test("N1 登入時間很舊也能送出：建立案件、accountDeletionPending 為 true（§3.1983）", async () => {
  await seedPerson();
  const { self } = makeHandlers();
  const tokens = [{}, { auth_time: Math.floor(clock / 1000) - 30 * 24 * 3600 }];
  for (const [i, token] of tokens.entries()) {
    const out = await submitAsStaleAuth(self, token);
    expect(out.created).toBe(true);
    expect((await data(`accountDeletionRequests/${U_SELF}`)).state).toBe("cooling_off");
    expect((await data(`users/${U_SELF}`)).accountDeletionPending).toBe(true);
    if (i < tokens.length - 1) {
      // 撤回後隔 2 分鐘再送（避開 60 秒頻率限制）
      expect((await self({ auth: { uid: U_SELF, token }, data: { action: "withdraw" } })).withdrawn).toBe(true);
      clock += 2 * MIN;
    }
  }
  result.completed.push("N1-舊登入送出");
});

test("A14 本人撤回：兩個旗標同交易清掉，摘要收得到、可被選為接手主辦（§3.1860）", async () => {
  await seedPerson();
  const { self } = makeHandlers();
  await submitAs(self);
  // 模擬舊件殘留的執行中旗標（A14 修前只有站長取消會清）
  await db.doc(`users/${U_SELF}`).update({ accountDeletionExecuting: true });
  expect((await data(`users/${U_SELF}`)).accountDeletionPending).toBe(true);
  const pendingDigest = await runDigestFor(U_SELF);
  expect(pendingDigest.received).toBe(false);

  const out = await self({ auth: { uid: U_SELF, token: { auth_time: Math.floor(clock / 1000) } }, data: { action: "withdraw" } });
  expect(out.withdrawn).toBe(true);
  const user = await data(`users/${U_SELF}`);
  expect(user.accountDeletionPending).toBeUndefined();
  expect(user.accountDeletionExecuting).toBeUndefined();

  const after = await runDigestFor(U_SELF);
  expect(after.received).toBe(true);
  expect(await hostTakeoverPicks(U_SELF)).toBe(true);
  result.notes["A14-本人撤回"] = { digestBefore: pendingDigest.received, digestAfter: after.received };
  result.completed.push("A14-本人撤回");
});

test("A1 站長取消在還原後中斷：排程轉需人工 cancel_interrupted、重新鎖定；再取消救回後旗標清掉（§3.1856 A1、§3.1860 A14）", async () => {
  await seedPerson();
  const { tick, self, admin, adminDeps } = makeHandlers();
  const asOwner = (handler, payload) => handler({ auth: { uid: OWNER, token: {} }, data: payload });
  const reqRef = db.doc(`accountDeletionRequests/${U_SELF}`);
  const req = async () => (await reqRef.get()).data();

  await submitAs(self);
  const caseId = (await req()).caseId;
  clock += 7 * DAY + MIN;
  for (let i = 0; i < 3 && (await req()).state !== "awaiting_confirmation"; i += 1) {
    await tick();
    clock += 15 * MIN;
  }
  expect((await req()).state).toBe("awaiting_confirmation");
  const dry = await asOwner(admin, { action: "dryRun", caseId });
  expect(dry.issued).toBe(true);
  clock += 5 * MIN;
  expect((await asOwner(admin, { action: "confirm", caseId, summaryHash: dry.summaryHash })).confirmed).toBe(true);
  clock += 15 * MIN;
  await tick();
  expect((await req()).execCursor).toBe("step2_wait");
  expect((await auth.getUser(U_SELF)).disabled).toBe(true);
  expect((await data(`users/${U_SELF}`)).accountDeletionExecuting).toBe(true);

  // 站長取消：租約交易成功、帳號還原完成，寫撤回的交易沒有回來（程序中斷）
  clock += 16 * MIN;
  let txCalls = 0;
  const hangingDb = new Proxy(db, {
    get(target, prop) {
      if (prop === "runTransaction") {
        return (fn, opts) => {
          txCalls += 1;
          return txCalls === 1 ? target.runTransaction(fn, opts) : new Promise(() => {});
        };
      }
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const interrupted = createAccountDeletionAdminHandler(adminDeps(hangingDb));
  asOwner(interrupted, { action: "cancel", caseId, reasonCode: "other" }).catch(() => {});
  for (let i = 0; i < 100 && txCalls < 2; i += 1) await new Promise((r) => setTimeout(r, 50));
  expect(txCalls).toBe(2);
  expect((await auth.getUser(U_SELF)).disabled).toBe(false);
  expect((await req()).leaseHolder).toBe("owner_cancel");

  // 租約過期後排程：不得照常推進，轉需人工並重新鎖定
  clock += 6 * MIN;
  await tick();
  const manual = await req();
  expect(manual.state).toBe("manual_review");
  expect(manual.cancelBlockedReason).toBe("cancel_interrupted");
  expect(manual.execCursor).toBe("step2_wait");
  expect(manual.lockUncertain).toBeUndefined();
  expect((await auth.getUser(U_SELF)).disabled).toBe(true);
  // 期間摘要不寄
  expect((await runDigestFor(U_SELF)).received).toBe(false);

  // 站長再取消：救回
  clock += 11 * MIN;
  const rescued = await asOwner(admin, { action: "cancel", caseId, reasonCode: "other" });
  expect(rescued.cancelled).toBe(true);
  expect((await req()).state).toBe("withdrawn");
  expect((await auth.getUser(U_SELF)).disabled).toBe(false);
  const user = await data(`users/${U_SELF}`);
  expect(user.accountDeletionPending).toBeUndefined();
  expect(user.accountDeletionExecuting).toBeUndefined();
  expect((await runDigestFor(U_SELF)).received).toBe(true);
  expect(await hostTakeoverPicks(U_SELF)).toBe(true);
  result.notes["A1-取消中斷"] = { manualCode: manual.cancelBlockedReason };
  result.completed.push("A1-取消中斷");
});

// ───────────────────────── Apple 會員（§3.2245）
const TICK_MS = 15 * MIN;

function makeAppleWorld() {
  const keyring = helpers.makeKeyring();
  const remote = helpers.makeRemote();
  const sub = `001.${crypto.randomBytes(12).toString("hex")}`;
  const refreshToken = `refresh-${crypto.randomBytes(24).toString("hex")}`;
  const { recordConsent } = createIosAppConsent({ db, FieldValue, HttpsError, logger, now });
  const ensureAuthUser = async (uid) => {
    try {
      return await auth.getUser(uid);
    } catch (error) {
      if (error.code !== "auth/user-not-found") throw error;
    }
    return auth.createUser({ uid });
  };
  const login = createAppleCustomTokenHandler({
    HttpsError, db, FieldValue, authAdmin: auth, getKeyring: () => keyring,
    getSigninKey: () => helpers.SIGNIN_SECRET, isLocalRequest: () => false, recordConsent, ensureAuthUser,
    normalizeRole: (role) => role || "user", fetchImpl: remote.fetchImpl, logger, limiter: { hit: () => true }, now,
  });

  async function signIn(createNew) {
    const { ticket, nonce } = issueLoginNonce({ purpose: "apple", keyring, nowMs: clock, randomBytes: crypto.randomBytes });
    const times = { iat: Math.floor(clock / 1000), exp: Math.floor(clock / 1000) + 600 };
    remote.token = () => helpers.response(200, {
      id_token: helpers.appleIdentityToken({ sub, ...times }), refresh_token: refreshToken,
    });
    return login({
      data: {
        identityToken: helpers.appleIdentityToken({ sub, nonce, ...times }),
        authorizationCode: `code-${crypto.randomBytes(8).toString("hex")}`,
        ticket,
        consentVersion: "ios-1",
        ...(createNew ? { createNew: true } : {}),
      },
      rawRequest: { headers: {} },
    });
  }

  const messaging = [];
  const handlers = makeHandlers({
    appleDeps: { getSigninKey: () => helpers.SIGNIN_SECRET, getKeyring: () => keyring, fetchImpl: remote.fetchImpl },
    getMessagingApi: () => { messaging.push("api"); return { MessagingApiClient: class { async pushMessage() { messaging.push("push"); } } }; },
    getChannelAccessToken: () => { messaging.push("token"); return "unused"; },
  });
  return { remote, refreshToken, signIn, handlers, messaging };
}

async function onlyIdentity() {
  const snap = await db.collection("appleIdentities").get();
  expect(snap.size).toBe(1);
  return snap.docs[0].data();
}

async function seedAppleMember(world) {
  await db.doc("accountDeletionConfig/runtime").set({ enabled: true, completionLineNoticeEnabled: true });
  await db.doc("appleAuthConfig/runtime").set({ enabled: true });
  await db.doc(`users/${OWNER}`).set({ uid: OWNER, displayName: "站長", role: "super_admin" });
  await cpDb.doc("cpOwnerConfig/removal").set({ uids: [OWNER] });
  await world.signIn(true);
  const { uid } = await onlyIdentity();
  await db.doc(`users/${uid}`).set({ uid, displayName: "蘋果本人", role: "user" });
  await db.doc(`userAttendanceStats/${uid}`).set({ uid, expectedCount: 1 });
  return uid;
}

const asSelf = (world, uid, payload) => world.handlers.self({
  auth: { uid, token: { auth_time: Math.floor(clock / 1000) } }, data: payload,
});
const submitApple = (world, uid) => asSelf(world, uid, { action: "submit", confirm: true, noticeVersion: "v1-20261215" });

async function confirmCase(world, uid) {
  const { tick, admin } = world.handlers;
  const reqRef = db.doc(`accountDeletionRequests/${uid}`);
  clock += 7 * DAY + MIN;
  await tick();
  const request = (await reqRef.get()).data();
  expect(request.state).toBe("awaiting_confirmation");
  const asOwner = (payload) => admin({ auth: { uid: OWNER, token: {} }, data: payload });
  const dry = await asOwner({ action: "dryRun", caseId: request.caseId });
  expect(dry.issued).toBe(true);
  clock += 5 * MIN;
  expect((await asOwner({ action: "confirm", caseId: request.caseId, summaryHash: dry.summaryHash })).confirmed).toBe(true);
  return request.caseId;
}

/** tick 到申請文件被終結器刪除；每一輪記下撤銷次數與撤銷當下統計佇列標記還在不在。 */
async function driveApple(world, uid) {
  const rounds = [];
  let markPresent = null;
  const reply = world.remote.revoke;
  const marks = [];
  world.remote.revoke = async (params) => {
    markPresent = (await db.doc(`userAttendanceStatsQueue/${uid}`).get()).exists;
    marks.push(markPresent);
    return reply(params);
  };
  for (let i = 0; i < 400; i += 1) {
    clock += TICK_MS;
    const before = world.remote.count("revoke");
    await world.handlers.tick();
    const jobs = await cpDb.collection("cpRemovalRequests").where("status", "==", "requested").get();
    for (const doc of jobs.docs) {
      await cpDb.doc(`cpRemovalJobs/${cpRemovalJobId(uid)}`).set({
        kind: "admin", reasonCode: "account_deleted", status: "done",
        requestedAt: Timestamp.fromMillis(clock), pending: [], waiting: {}, failed: {},
      });
      await doc.ref.update({ status: "queued", uid: FieldValue.delete(), jobId: cpRemovalJobId(uid), round: 1 });
    }
    const revokes = world.remote.count("revoke") - before;
    if (revokes > 0) rounds.push(revokes);
    const request = await data(`accountDeletionRequests/${uid}`);
    if (request === null) return { rounds, marks };
    expect(request.state).toBe("executing");
  }
  throw new Error("未在 400 輪內完成");
}

async function expectAppleGone(world, uid, caseId) {
  for (const collection of ["appleIdentities", "authSources", "iosAppConsents"]) {
    expect((await db.collection(collection).get()).size).toBe(0);
  }
  await expectCode(auth.getUser(uid), "auth/user-not-found");
  expect(await residualPaths(uid)).toEqual([]);
  const receipt = await data(`accountDeletionReceipts/${caseId}`);
  expect(receipt.lineNoticeDelivered).toBe(false);
  expect(world.messaging).not.toContain("push");
  const output = JSON.stringify(logs);
  expect(output).not.toContain(uid);
  expect(output).not.toContain(world.refreshToken);
}

test("Apple 會員：登入→申請→撤回→再申請→執行→完成；再登入是新代號", async () => {
  const world = makeAppleWorld();
  const uid = await seedAppleMember(world);

  expect((await submitApple(world, uid)).created).toBe(true);
  expect((await asSelf(world, uid, { action: "withdraw" })).withdrawn).toBe(true);
  await world.signIn(false);
  expect((await onlyIdentity()).uid).toBe(uid);
  clock += 2 * MIN;
  expect((await submitApple(world, uid)).created).toBe(true);
  const caseId = await confirmCase(world, uid);

  const { rounds } = await driveApple(world, uid);
  expect(rounds).toEqual([1]);
  expect(world.remote.calls.find((call) => call.kind === "revoke").params.token).toBe(world.refreshToken);
  await expectAppleGone(world, uid, caseId);

  clock += MIN;
  await world.signIn(true);
  expect((await onlyIdentity()).uid).not.toBe(uid);
  result.notes["Apple-撤銷成功"] = { revokeRounds: rounds.length };
  result.completed.push("Apple-撤銷成功");
});

test("Apple 撤銷一直失敗：一輪一次，第 5 次之後仍完成；撤銷當下統計佇列標記都還在", async () => {
  const world = makeAppleWorld();
  world.remote.revoke = () => helpers.response(500, "");
  const uid = await seedAppleMember(world);
  await submitApple(world, uid);
  const caseId = await confirmCase(world, uid);

  const { rounds, marks } = await driveApple(world, uid);
  expect(rounds).toEqual([1, 1, 1, 1, 1]);
  expect(marks).toEqual([true, true, true, true, true]);
  await expectAppleGone(world, uid, caseId);
  result.notes["Apple-撤銷失敗仍完成"] = { revokeRounds: rounds.length, marks: marks.length };
  result.completed.push("Apple-撤銷失敗仍完成");
});
