"use strict";

/**
 * 刪除帳號時清空留言（顧問 §3.2228、§3.2231）：模擬器上走完整流程（申請 → 冷靜期 → 試算／確認 → tick 到完成）。
 * 清空與保留、確認後改日期、中途失敗後續跑、commentMode 不對、App 案件生效前擋下、確認與改日期同時發生。
 * 生效日一律由設定帶入（相對測試時鐘），不寫死。只能經由 run-w12.js 在模擬器內執行。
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

const PROJECT_ID = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "";
const OUT_DIR = process.env.W12_OUT || path.join(__dirname, "out", "adhoc-comment-clear");
const BUCKETS = { default: `${PROJECT_ID}.firebasestorage.app` };
const OWNER = `U${"0f".repeat(16)}`;
const OTHER = `U${"b2".repeat(16)}`;
const APP_UA = "Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 ToosterXiOS/1.0";
const DAY = 24 * 60 * 60 * 1000;
const TICK_MS = 15 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 15, 2, 0, 0);
const CASES = ["clear-中斷續跑-改日期", "keep", "commentMode-不對", "app-生效前擋下", "確認與改日期併發"];

jest.setTimeout(20 * 60 * 1000);

let app;
let db;
let cpDb;
let storage;
let auth;
let clock = T0;
const now = () => clock;
const logger = { info() {}, warn() {}, error() {}, debug() {} };
const result = { passed: false, projectId: PROJECT_ID, completed: [], race: [] };

function assertIsolation() {
  const dirs = JSON.parse(process.env.W12_ISOLATION_DIRS || "null");
  const hosts = [process.env.FIRESTORE_EMULATOR_HOST, process.env.FIREBASE_AUTH_EMULATOR_HOST,
    process.env.FIREBASE_STORAGE_EMULATOR_HOST || process.env.STORAGE_EMULATOR_HOST];
  const problems = [];
  if (!PROJECT_ID.startsWith("demo-")) problems.push("project 不是 demo-");
  if (!hosts.every((h) => h && /(127\.0\.0\.1|localhost):\d+$/.test(h))) problems.push("模擬器位址不齊或不是本機");
  if (hosts.some((h) => h && /:(8080|4000|9099)$/.test(h))) problems.push("用到禁用埠");
  if (!dirs || dirs.CLOUDSDK_CONFIG !== process.env.CLOUDSDK_CONFIG) problems.push("隔離資料夾與驅動不一致");
  if (!process.env.GOOGLE_APPLICATION_CREDENTIALS || fs.existsSync(process.env.GOOGLE_APPLICATION_CREDENTIALS)) {
    problems.push("GOOGLE_APPLICATION_CREDENTIALS 指向存在的檔案");
  }
  if (problems.length > 0) throw new Error("隔離檢查失敗：" + problems.join("；"));
}

beforeAll(() => {
  assertIsolation();
  app = initializeApp({ projectId: PROJECT_ID, storageBucket: BUCKETS.default }, `w12cc-${Date.now()}`);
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
  await db.doc(`users/${OWNER}`).set({ uid: OWNER, displayName: "站長", role: "super_admin" });
  await cpDb.doc("cpOwnerConfig/removal").set({ uids: [OWNER] });
});

afterAll(async () => {
  result.passed = CASES.every((name) => result.completed.includes(name));
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, "result.json"), JSON.stringify(result, null, 2) + "\n", "utf8");
  if (app) await deleteApp(app);
});

const setClearFrom = (value) => db.doc("accountDeletionConfig/runtime")
  .set(value === undefined ? { enabled: true } : { enabled: true, commentClearFrom: value });
const read = async (p) => { const s = await db.doc(p).get(); return s.exists ? s.data() : undefined; };

const COMMENTS = "events/evC/comments";
const MINE = {
  [`${COMMENTS}/c1`]: "留言已刪除",
  [`${COMMENTS}/c-del`]: "留言已刪除",
  [`${COMMENTS}/c-hidden`]: "留言已刪除",
  [`${COMMENTS}/cb/replies/r1`]: "回覆已刪除",
};
const OTHERS = [`${COMMENTS}/cb`, `${COMMENTS}/c1/replies/rb`, `${COMMENTS}/c1/likes/${OTHER}`];

async function seedUser(uid) {
  await db.doc(`users/${uid}`).set({ uid, displayName: "清空測試", role: "user" });
  await db.doc(`users/${OTHER}`).set({ uid: OTHER, displayName: "別人", role: "user" });
  await auth.createUser({ uid });
  await db.doc("events/evC").set({ id: "evC", title: "留言活動", creatorUid: OTHER, status: "ended", date: "2026/12/10 10:00~12:00" });
  const mine = { authorUid: uid, authorName: "清空測試", authorPhoto: "" };
  const theirs = { authorUid: OTHER, authorName: "別人", authorPhoto: "" };
  const at = (n) => Timestamp.fromMillis(T0 - n * 1000);
  await db.doc(`${COMMENTS}/c1`).set({ ...mine, body: "我的電話 0900", deleted: false, likeCount: 1, replyCount: 1, recentLikers: [{ uid: OTHER, name: "別人" }], createdAt: at(1) });
  await db.doc(`${COMMENTS}/c-del`).set({ ...mine, body: "刪過但內文還在", deleted: true, createdAt: at(2) });
  await db.doc(`${COMMENTS}/c-hidden`).set({ ...mine, body: "被隱藏的內文", hidden: true, deleted: false, createdAt: at(3) });
  await db.doc(`${COMMENTS}/cb`).set({ ...theirs, body: "別人的留言", deleted: false, replyCount: 1, createdAt: at(4) });
  await db.doc(`${COMMENTS}/cb/replies/r1`).set({ ...mine, body: "我的回覆", deleted: false, createdAt: at(5) });
  await db.doc(`${COMMENTS}/c1/replies/rb`).set({ ...theirs, body: "別人回我的", deleted: false, createdAt: at(6) });
  await db.doc(`${COMMENTS}/c1/likes/${OTHER}`).set({ uid: OTHER });
}

const snapshotOf = async (paths) => {
  const out = {};
  for (const p of paths) out[p] = await read(p);
  return out;
};

function build(wrapPhaseHandlers, adminDb = db) {
  const getFirestoreFn = (id) => (id === "asia-main" ? cpDb : db);
  const base = createAccountDeletionPhaseHandlers({
    db, FieldValue, FieldPath, Timestamp, now, getFirestore: getFirestoreFn, getStorage: () => storage, authAdmin: auth,
    cancelRegistrationsForEvent: async () => { throw new Error("不應被呼叫"); }, writeAudit: async () => {},
    formatTime: (ms) => new Date(ms).toISOString(), projectId: PROJECT_ID,
    getSigninKey: () => { throw new Error("不應讀密鑰"); }, getKeyring: () => { throw new Error("不應讀密鑰"); },
    fetchImpl: async () => { throw new Error("不應連外"); },
  });
  const phaseHandlers = wrapPhaseHandlers ? wrapPhaseHandlers(base) : base;
  const completionFinalizer = createAccountDeletionCompletionFinalizer({
    db, FieldValue, Timestamp, now, logger, getFirestore: getFirestoreFn,
    getMessagingApi: () => { throw new Error("LINE 不應被呼叫"); },
    getChannelAccessToken: () => { throw new Error("LINE 不應被呼叫"); },
  });
  const tick = createAccountDeletionTickHandler({
    db, FieldPath, FieldValue, authAdmin: auth, logger, now, getFirestore: getFirestoreFn, phaseHandlers, completionFinalizer,
  });
  const self = createAccountDeletionSelfHandler({
    db, FieldValue, FieldPath, HttpsError, logger, now, randomBytes: crypto.randomBytes, randomInt: crypto.randomInt,
  });
  const admin = createAccountDeletionAdminHandler({
    db: adminDb, FieldPath, FieldValue, HttpsError, logger, now, projectId: PROJECT_ID,
    getStorage: () => storage, getAuth: () => auth, getFirestore: getFirestoreFn,
    getCallerRole: async () => "super_admin", getUserRole: async () => "user", writeAudit: async () => {},
  });
  const asOwner = (data) => admin({ auth: { uid: OWNER, token: {} }, data });
  return { tick, self, asOwner };
}

/** 交易讀到生效日之後、提交之前改日期（改的那筆不等它完成，交易提交後才會落地） */
function changeInsideConfirm(change, started) {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "runTransaction") {
        return (fn) => target.runTransaction((tx) => fn({
          get: async (ref) => {
            const snap = await tx.get(ref);
            if (ref.path === "accountDeletionConfig/runtime" && started.length === 0) {
              started.push(change());
              await new Promise((resolve) => setTimeout(resolve, 300));
            }
            return snap;
          },
          update: (ref, value) => tx.update(ref, value),
        }));
      }
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const submit = (h, uid, ua) => h.self({
  auth: { uid, token: {} },
  rawRequest: { headers: ua ? { "user-agent": ua } : {} },
  data: { action: "submit", confirm: true, noticeVersion: "v1-20261215" },
});

async function toAwaiting(h, uid, ua) {
  await submit(h, uid, ua);
  clock += 7 * DAY + 60 * 1000;
  await h.tick();
  const req = await read(`accountDeletionRequests/${uid}`);
  expect(req.state).toBe("awaiting_confirmation");
  return req.caseId;
}

async function cpStandIn(uid) {
  const snap = await cpDb.collection("cpRemovalRequests").where("status", "==", "requested").get();
  for (const doc of snap.docs) {
    await cpDb.doc(`cpRemovalJobs/${cpRemovalJobId(uid)}`).set({
      kind: "admin", reasonCode: "account_deleted", status: "done",
      requestedAt: Timestamp.fromMillis(clock), pending: [], waiting: {}, failed: {},
    });
    await doc.ref.update({ status: "queued", uid: FieldValue.delete(), jobId: cpRemovalJobId(uid), round: 1 });
  }
}

/** tick 到完成（申請文件被終結器刪除）或轉需人工；回傳 null＝完成，否則回傳需人工的申請資料 */
async function drive(h, uid) {
  for (let i = 0; i < 400; i += 1) {
    clock += TICK_MS;
    await h.tick();
    await cpStandIn(uid);
    const req = await read(`accountDeletionRequests/${uid}`);
    if (req === undefined) return null;
    if (req.state === "manual_review") return req;
  }
  throw new Error("未在 400 輪內完成");
}

test("clear：作者與內文一起清；確認後改日期不影響；清到一半失敗後續跑", async () => {
  const uid = `U${"a1".repeat(16)}`;
  await seedUser(uid);
  await setClearFrom(T0 + 3 * DAY);
  let calls = 0;
  const h = build((base) => ({
    ...base,
    deidentify: async (ctx) => {
      if (ctx.locationId !== "main.comments.author") return base.deidentify(ctx);
      calls += 1;
      // 第一輪只准寫一份、第二輪中斷，之後照常
      if (calls === 1) return base.deidentify({ ...ctx, limits: { ...ctx.limits, maxWrites: 1 } });
      if (calls === 2) { const error = new Error("boom"); error.code = "test_interrupt"; throw error; }
      return base.deidentify(ctx);
    },
  }));
  const caseId = await toAwaiting(h, uid);
  const before = await snapshotOf([...Object.keys(MINE), ...OTHERS]);
  const dry = await h.asOwner({ action: "dryRun", caseId });
  expect(dry.commentClear).toEqual({ mode: "clear", clearFrom: T0 + 3 * DAY, count: 4, irreversible: true, notice: null });
  expect((await h.asOwner({ action: "confirm", caseId, summaryHash: dry.summaryHash })).confirmed).toBe(true);
  // 確認後把生效日往後延、再拿掉：已確認的案件規則不變
  await setClearFrom(T0 + 900 * DAY);

  const stopped = await drive(h, uid);
  expect(stopped).not.toBeNull();
  expect(stopped.manualLocation).toBe("main.comments.author");
  const half = await snapshotOf(Object.keys(MINE).filter((p) => !p.includes("/replies/")));
  const done = Object.entries(half).filter(([, d]) => d.body === "留言已刪除");
  expect(done).toHaveLength(1);
  // 寫過的那份：作者與內文同時換掉；沒寫的兩份兩者都是原樣
  for (const [p, d] of Object.entries(half)) {
    expect(d.authorUid === uid).toBe(d.body === before[p].body);
  }
  await setClearFrom(undefined);
  clock += 11 * 60 * 1000;
  expect((await h.asOwner({ action: "resume", caseId, reasonCode: "other" })).resumed).toBe(true);
  expect(await drive(h, uid)).toBeNull();

  for (const [p, body] of Object.entries(MINE)) {
    const after = await read(p);
    expect(after.body).toBe(body);
    expect(after.authorUid).toMatch(/^anon_/);
    const { authorUid, authorName, authorPhoto, body: b, ...rest } = after;
    const { authorUid: u0, authorName: n0, authorPhoto: p0, body: b0, ...rest0 } = before[p];
    expect(rest).toEqual(rest0);
  }
  for (const p of OTHERS) expect(await read(p)).toEqual(before[p]);
  result.completed.push("clear-中斷續跑-改日期");
});

test("keep：沒有設定生效日，內文原樣、只換作者", async () => {
  const uid = `U${"a2".repeat(16)}`;
  await seedUser(uid);
  await setClearFrom(undefined);
  const h = build();
  const caseId = await toAwaiting(h, uid);
  const before = await snapshotOf([...Object.keys(MINE), ...OTHERS]);
  const dry = await h.asOwner({ action: "dryRun", caseId });
  expect(dry.commentClear.mode).toBe("keep");
  expect(dry.commentClear.notice).toBe("尚未設定清空留言生效日");
  expect((await h.asOwner({ action: "confirm", caseId, summaryHash: dry.summaryHash })).confirmed).toBe(true);
  await setClearFrom(T0);
  expect(await drive(h, uid)).toBeNull();
  for (const p of Object.keys(MINE)) {
    const after = await read(p);
    expect(after.body).toBe(before[p].body);
    expect(after.authorUid).toMatch(/^anon_/);
  }
  for (const p of OTHERS) expect(await read(p)).toEqual(before[p]);
  result.completed.push("keep");
});

test("commentMode 缺少或不對：轉人工，留言一份都不動", async () => {
  for (const [index, bad] of [undefined, "Clear"].entries()) {
    clock = T0;
    const uid = `U${String(index + 3).repeat(32)}`;
    await seedUser(uid);
    await setClearFrom(T0);
    const h = build();
    const caseId = await toAwaiting(h, uid);
    const before = await snapshotOf(Object.keys(MINE));
    const dry = await h.asOwner({ action: "dryRun", caseId });
    expect((await h.asOwner({ action: "confirm", caseId, summaryHash: dry.summaryHash })).confirmed).toBe(true);
    await db.doc(`accountDeletionRequests/${uid}`).update({ commentMode: bad === undefined ? FieldValue.delete() : bad });
    const stopped = await drive(h, uid);
    expect(stopped).not.toBeNull();
    expect(stopped.manualLocation).toBe("main.comments.author");
    expect(await snapshotOf(Object.keys(MINE))).toEqual(before);
    for (const col of await db.listCollections()) {
      if (col.id !== "users") await db.recursiveDelete(col);
    }
  }
  result.completed.push("commentMode-不對");
});

test("App 案件生效前確認被擋；撤回後從網站重送可確認", async () => {
  const uid = `U${"a5".repeat(16)}`;
  await seedUser(uid);
  await setClearFrom(T0 + 900 * DAY);
  const h = build();
  const caseId = await toAwaiting(h, uid, APP_UA);
  const dry = await h.asOwner({ action: "dryRun", caseId });
  expect(dry).toMatchObject({ fromIosApp: true, iosBlocked: true });
  await expect(h.asOwner({ action: "confirm", caseId, summaryHash: dry.summaryHash }))
    .rejects.toMatchObject({ code: "failed-precondition", message: "IOS_CASE_BEFORE_CLEAR_DATE" });
  expect((await read(`accountDeletionRequests/${uid}`)).state).toBe("awaiting_confirmation");

  await h.self({ auth: { uid, token: {} }, data: { action: "withdraw" } });
  clock += 2 * 60 * 1000;
  const again = await toAwaiting(h, uid);
  const dry2 = await h.asOwner({ action: "dryRun", caseId: again });
  expect(dry2).toMatchObject({ fromIosApp: false, iosBlocked: false });
  expect((await h.asOwner({ action: "confirm", caseId: again, summaryHash: dry2.summaryHash })).confirmed).toBe(true);
  result.completed.push("app-生效前擋下");
});

test("確認與改日期同時發生（連跑 10 次）：存下的規則一定和站長看過的一致", async () => {
  for (let i = 0; i < 10; i += 1) {
    clock = T0;
    const uid = `U${"c".repeat(30)}${String(i).padStart(2, "0")}`;
    await seedUser(uid);
    await setClearFrom(T0 + 900 * DAY);
    const started = [];
    // 偶數次：改日期和確認一起送出；奇數次：確認交易讀完生效日才改
    const inside = i % 2 === 1;
    const h = build(undefined, inside ? changeInsideConfirm(() => setClearFrom(T0), started) : db);
    const caseId = await toAwaiting(h, uid);
    started.length = 0;
    const dry = await h.asOwner({ action: "dryRun", caseId });
    expect(dry.commentClear.mode).toBe("keep");
    if (!inside) started.push(setClearFrom(T0));
    const out = await h.asOwner({ action: "confirm", caseId, summaryHash: dry.summaryHash });
    expect(started).toHaveLength(1);
    await started[0];
    if (inside) expect(out.confirmed).toBe(true);
    const req = await read(`accountDeletionRequests/${uid}`);
    result.race.push({ confirmed: out.confirmed, reason: out.reason, commentMode: req.commentMode || null });
    if (out.confirmed) {
      expect(req.commentMode).toBe("keep");
    } else {
      expect(out.reason).toBe("summary_voided_hash_mismatch");
      expect(req.commentMode).toBeUndefined();
      expect(req.state).toBe("awaiting_confirmation");
    }
    for (const col of await db.listCollections()) {
      if (col.id !== "users") await db.recursiveDelete(col);
    }
  }
  result.completed.push("確認與改日期併發");
});
