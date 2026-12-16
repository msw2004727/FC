"use strict";

/**
 * 3a 刪除帳號：取消核心 cancelEventRegistrationsForAccountDeletion 的模擬器層測試（顧問 §3.1826 第 4 項、§3.1828 題 4）。
 *
 * 用 tests/unit/registration-callable-harness.js 的 loadFunctionsIndex 在 vm 內載入整份 functions/index.js，
 * 以 exposeInternals 取出未匯出的真函式；與單元測試不同處：firebase-admin/firestore 換回真套件，
 * getFirestore() 直接連 Firestore 模擬器，交易、查詢、FieldValue 都是真的（產品程式不改、不匯出）。
 * 其餘外部模組（https、logger、params、auth、storage）沿用 harness 的替身，不會對外連線。
 *
 * 三案：
 *  1. 本人＋同行者一起取消、兩名候補遞補；不相干正取不動；current／統計欄位正確；log 與新寫入文件不含本人 uid。
 *  2. 活動已開始：丟 EVENT_ALREADY_STARTED，零寫入（前後全庫快照逐位元組相同，含每份文件 updateTime）。
 *  3. 重跑冪等：第二、三次執行沒有任何寫入，回傳相同。
 *
 * 只能在 Firestore 模擬器內執行（不在 tests/unit/，`npm run test:unit` 不會收進來）：
 *   npm run test:functions:emulator
 * 或單跑本檔：
 *   npx firebase emulators:exec --only firestore --project demo-acctdel-cancel "npx jest tests/emulator/account-deletion-cancel-core-emulator.test.js --runInBand"
 * 沒有 FIRESTORE_EMULATOR_HOST 或 project id 不是 demo- 開頭時直接失敗（不跳過），避免連到正式專案。
 */

const path = require("path");
const vm = require("vm");

const { loadFunctionsIndex } = require("../unit/registration-callable-harness");

const FUNCTIONS_INDEX = path.resolve(__dirname, "..", "..", "functions", "index.js");
// index.js 由 harness 以 vm.runInThisContext 在主 realm 執行，它的 async 交易 callback 回傳主 realm 的 Promise；
// 真 Firestore SDK 必須也在主 realm 載入，才認得那個 Promise（jest 的 require／Module.createRequire 會載進沙箱 realm）。
// 因此用主 realm 的 process.getBuiltinModule 取得 Node 原生 createRequire。
const nativeRequire = vm.runInThisContext("process").getBuiltinModule("module").createRequire(FUNCTIONS_INDEX);
const adminApp = nativeRequire("firebase-admin/app");
const adminFirestore = nativeRequire("firebase-admin/firestore");
const { Timestamp } = adminFirestore;

const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || "";
const PROJECT_ID = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "";

const U_SELF = `U${"a1".repeat(16)}`;
const U_OTHER = `U${"b2".repeat(16)}`;
const U_THIRD = `U${"c3".repeat(16)}`;
const U_FOURTH = `U${"d4".repeat(16)}`;
const EVENT_ID = "ce_1800000000000_emu";
const EVENT_PATH = `events/${EVENT_ID}`;
const FUTURE_DATE = "2099/06/15 10:00~12:00";

jest.setTimeout(120000);

let app;
let db;
let fn;
let harness;

// 主 realm 的 process／console：index.js 的子模組（例如 firebase-functions logger）寫到這裡
const mainProcess = vm.runInThisContext("process");
const mainConsole = vm.runInThisContext("console");
const captured = [];
let restoreCapture = null;

function startCapture() {
  const originals = [];
  for (const stream of [mainProcess.stdout, mainProcess.stderr]) {
    const original = stream.write;
    originals.push([stream, "write", original]);
    stream.write = function patchedWrite(chunk, ...rest) {
      captured.push(String(chunk));
      return original.call(this, chunk, ...rest);
    };
  }
  for (const method of ["log", "info", "warn", "error", "debug"]) {
    const original = mainConsole[method];
    originals.push([mainConsole, method, original]);
    mainConsole[method] = (...args) => {
      captured.push(args.map((a) => (typeof a === "string" ? a : safeJson(a))).join(" "));
    };
  }
  restoreCapture = () => {
    for (const [target, key, original] of originals.reverse()) target[key] = original;
    restoreCapture = null;
  };
}

function safeJson(value) {
  try {
    return JSON.stringify(value, (_k, v) => (v instanceof Error ? { message: v.message, code: v.code } : v));
  } catch (_) {
    return String(value);
  }
}

function allLogText() {
  return safeJson(harness.logs) + "\n" + captured.join("\n");
}

beforeAll(() => {
  if (!EMULATOR_HOST) throw new Error("FIRESTORE_EMULATOR_HOST 未設定：本檔只能在 firebase emulators:exec 內執行");
  if (!PROJECT_ID.startsWith("demo-")) throw new Error("project id 必須是 demo- 開頭，避免連到正式專案：" + PROJECT_ID);
  // 預設 app 由測試建立（只給 projectId，不讀任何憑證）；index.js 的 initializeApp() 換成空函式
  app = adminApp.initializeApp({ projectId: PROJECT_ID });
  db = adminFirestore.getFirestore(app);
  const loaded = loadFunctionsIndex({
    exposeInternals: ["cancelEventRegistrationsForAccountDeletion", "ACCOUNT_DELETION_CANCEL_REASON"],
    stubs: {
      "firebase-admin/app": { ...adminApp, initializeApp: () => app },
      "firebase-admin/firestore": adminFirestore,
    },
  });
  fn = loaded.exports;
  harness = loaded.harness;
});

afterAll(async () => {
  if (restoreCapture) restoreCapture();
  if (app) await adminApp.deleteApp(app);
});

beforeEach(async () => {
  const res = await fetch(
    `http://${EMULATOR_HOST}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    { method: "DELETE" }
  );
  if (!res.ok) throw new Error("清空 emulator 失敗：" + res.status);
  harness.logs.length = 0;
  captured.length = 0;
});

afterEach(() => {
  if (restoreCapture) restoreCapture();
});

// ── 種子資料 ──

function user(uid, name) {
  return {
    uid,
    lineUserId: uid,
    name,
    displayName: name,
    gender: "male",
    birthday: "1990-01-01",
    region: "taipei",
    role: "user",
    exp: 100,
  };
}

function event(extra = {}) {
  return {
    id: EVENT_ID,
    title: "刪帳號取消核心模擬器",
    date: FUTURE_DATE,
    location: "河濱球場",
    type: "play",
    status: "open",
    max: 10,
    current: 0,
    waitlist: 0,
    participants: [],
    waitlistNames: [],
    ...extra,
  };
}

function reg(docId, data) {
  return {
    id: `reg_${docId}`,
    eventId: EVENT_ID,
    participantType: "self",
    companionId: null,
    companionName: null,
    promotionOrder: 0,
    ...data,
  };
}

function ar(data) {
  return { eventId: EVENT_ID, participantType: "self", ...data };
}

function taipeiEventDate(ms, endHour = "23:59") {
  const d = new Date(ms + 8 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}~${endHour}`;
}

function baseUsers() {
  return {
    [`users/${U_SELF}`]: user(U_SELF, "SelfName"),
    [`users/${U_OTHER}`]: user(U_OTHER, "OtherName"),
    [`users/${U_THIRD}`]: user(U_THIRD, "ThirdName"),
    [`users/${U_FOURTH}`]: user(U_FOURTH, "FourthName"),
  };
}

function case1Seed() {
  return {
    ...baseUsers(),
    [EVENT_PATH]: event({
      max: 3,
      current: 3,
      waitlist: 2,
      participants: ["OtherName", "SelfName", "kid"],
      waitlistNames: ["ThirdName", "FourthName"],
    }),
    [`${EVENT_PATH}/registrations/r0`]: reg("r0", { userId: U_OTHER, userName: "OtherName", status: "confirmed", registeredAt: Timestamp.fromMillis(500) }),
    [`${EVENT_PATH}/registrations/r1`]: reg("r1", { userId: U_SELF, userName: "SelfName", status: "confirmed", registeredAt: Timestamp.fromMillis(1000) }),
    [`${EVENT_PATH}/registrations/r2`]: reg("r2", {
      userId: U_SELF, userName: "SelfName", status: "confirmed", registeredAt: Timestamp.fromMillis(1000),
      participantType: "companion", companionId: "cmp1", companionName: "kid",
    }),
    [`${EVENT_PATH}/registrations/r3`]: reg("r3", { userId: U_THIRD, userName: "ThirdName", status: "waitlisted", registeredAt: Timestamp.fromMillis(2000) }),
    [`${EVENT_PATH}/registrations/r4`]: reg("r4", { userId: U_FOURTH, userName: "FourthName", status: "waitlisted", registeredAt: Timestamp.fromMillis(3000) }),
    [`${EVENT_PATH}/activityRecords/ar0`]: ar({ uid: U_OTHER, registrationId: "reg_r0", regDocId: "r0", status: "registered" }),
    [`${EVENT_PATH}/activityRecords/ar1`]: ar({ uid: U_SELF, registrationId: "reg_r1", regDocId: "r1", status: "registered" }),
    [`${EVENT_PATH}/activityRecords/ar3`]: ar({ uid: U_THIRD, registrationId: "reg_r3", regDocId: "r3", status: "waitlisted" }),
    [`${EVENT_PATH}/activityRecords/ar4`]: ar({ uid: U_FOURTH, registrationId: "reg_r4", regDocId: "r4", status: "waitlisted" }),
  };
}

async function seed(docs) {
  const batch = db.batch();
  for (const [p, data] of Object.entries(docs)) batch.set(db.doc(p), data);
  await batch.commit();
}

// ── 全庫快照：遞迴列出所有集合與文件（含子集合），鍵排序、Timestamp 轉成秒＋奈秒，附 createTime／updateTime ──

function normalize(value) {
  if (value === null || value === undefined) return value;
  if (value instanceof Timestamp) return { __ts: [value.seconds, value.nanoseconds] };
  if (Array.isArray(value)) return value.map(normalize);
  if (typeof value === "object") {
    if (typeof value.path === "string" && typeof value.firestore === "object") return { __ref: value.path };
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = normalize(value[key]);
    return out;
  }
  return value;
}

async function collectDocs(collectionRef, out) {
  const refs = await collectionRef.listDocuments();
  for (const ref of refs) {
    const snap = await ref.get();
    if (snap.exists) {
      out[ref.path] = {
        createTime: normalize(snap.createTime),
        updateTime: normalize(snap.updateTime),
        data: normalize(snap.data()),
      };
    }
    for (const sub of await ref.listCollections()) await collectDocs(sub, out);
  }
}

async function dumpAll() {
  const out = {};
  for (const col of await db.listCollections()) await collectDocs(col, out);
  const sorted = {};
  for (const key of Object.keys(out).sort()) sorted[key] = out[key];
  return { docs: sorted, bytes: Buffer.from(JSON.stringify(sorted), "utf8") };
}

const del = (uid, eventId = EVENT_ID) => fn.__internals.cancelEventRegistrationsForAccountDeletion({ uid, eventId });
const data = async (p) => (await db.doc(p).get()).data();

describe("cancelEventRegistrationsForAccountDeletion（Firestore 模擬器）", () => {
  test("1. 本人＋同行者取消、兩名候補遞補、不相干正取不動、新寫入與 log 不含本人 uid", async () => {
    await seed(case1Seed());
    const before = await dumpAll();

    startCapture();
    const result = await del(U_SELF);
    restoreCapture();

    expect(result).toEqual({ cancelledCount: 2, alreadyCancelledCount: 0, promotedCount: 2, noRegistration: false });

    const after = await dumpAll();

    // 本人與同行者 → cancelled，不記臨時取消
    for (const id of ["r1", "r2"]) {
      const r = await data(`${EVENT_PATH}/registrations/${id}`);
      expect(r.status).toBe("cancelled");
      expect(r.cancelledAt).toBeInstanceOf(Timestamp);
      expect(r.lateCancel).toBeUndefined();
    }
    // 兩名候補依序遞補
    for (const id of ["r3", "r4"]) {
      const r = await data(`${EVENT_PATH}/registrations/${id}`);
      expect(r.status).toBe("confirmed");
      expect(r.promotedAt).toBeInstanceOf(Timestamp);
    }
    // 不相干正取（報名與 activityRecord）逐位元組不變，連 updateTime 也相同
    for (const p of [`${EVENT_PATH}/registrations/r0`, `${EVENT_PATH}/activityRecords/ar0`, `users/${U_OTHER}`]) {
      expect(JSON.stringify(after.docs[p])).toBe(JSON.stringify(before.docs[p]));
    }

    expect((await data(`${EVENT_PATH}/activityRecords/ar1`)).status).toBe("cancelled");
    expect((await data(`${EVENT_PATH}/activityRecords/ar3`)).status).toBe("registered");
    expect((await data(`${EVENT_PATH}/activityRecords/ar4`)).status).toBe("registered");

    // 活動 current／統計欄位
    const ev = await data(EVENT_PATH);
    expect(ev.current).toBe(3);
    expect(ev.realCurrent).toBe(3);
    expect(ev.waitlist).toBe(0);
    expect(ev.status).toBe("full");
    expect(ev.participants).toEqual(["OtherName", "ThirdName", "FourthName"]);
    expect(ev.waitlistNames).toEqual([]);
    expect(ev.participantsWithUid.map((x) => x.uid)).toEqual([U_OTHER, U_THIRD, U_FOURTH]);
    expect(ev.waitlistWithUid).toEqual([]);
    expect(ev.schemaVersion).toBe(2);
    expect(JSON.stringify(ev)).not.toContain(U_SELF);

    // 本人不扣 EXP、不記統計；遞補者照常 +10；不通知本人、通知遞補者
    expect(JSON.stringify(after.docs[`users/${U_SELF}`])).toBe(JSON.stringify(before.docs[`users/${U_SELF}`]));
    expect((await db.doc(`userAttendanceStats/${U_SELF}`).get()).exists).toBe(false);
    expect((await data(`users/${U_THIRD}`)).exp).toBe(110);
    expect((await data(`users/${U_FOURTH}`)).exp).toBe(110);
    expect((await db.collection(`users/${U_SELF}/inbox`).get()).size).toBe(0);
    expect((await db.collection(`users/${U_THIRD}/inbox`).get()).size).toBeGreaterThanOrEqual(1);
    expect((await db.collection(`users/${U_FOURTH}/inbox`).get()).size).toBeGreaterThanOrEqual(1);

    // 新寫入的文件（快照前不存在的路徑）都不含本人 uid，且確實有後置寫入
    const newPaths = Object.keys(after.docs).filter((p) => !before.docs[p]);
    expect(newPaths.length).toBeGreaterThan(0);
    expect(newPaths.some((p) => p.startsWith("operationLogs/"))).toBe(true);
    for (const p of newPaths) {
      expect(p).not.toContain(U_SELF);
      expect(JSON.stringify(after.docs[p])).not.toContain(U_SELF);
    }

    // log：後置操作沒有失敗，所有 log 都不含本人 uid
    const logText = allLogText();
    expect(logText).not.toContain("bestEffortPostCommitOps");
    expect(logText).not.toContain(U_SELF);
  });

  test("2. 活動已開始：丟 EVENT_ALREADY_STARTED，零寫入（全庫快照逐位元組相同）", async () => {
    const startMs = Date.now() - 30 * 60 * 1000;
    await seed({
      ...baseUsers(),
      [EVENT_PATH]: event({ date: taipeiEventDate(startMs), max: 1, current: 1, waitlist: 1, participants: ["SelfName"], waitlistNames: ["ThirdName"] }),
      [`${EVENT_PATH}/registrations/r1`]: reg("r1", { userId: U_SELF, userName: "SelfName", status: "confirmed", registeredAt: Timestamp.fromMillis(1000) }),
      [`${EVENT_PATH}/registrations/r3`]: reg("r3", { userId: U_THIRD, userName: "ThirdName", status: "waitlisted", registeredAt: Timestamp.fromMillis(2000) }),
      [`${EVENT_PATH}/activityRecords/ar1`]: ar({ uid: U_SELF, registrationId: "reg_r1", regDocId: "r1", status: "registered" }),
      [`${EVENT_PATH}/activityRecords/ar3`]: ar({ uid: U_THIRD, registrationId: "reg_r3", regDocId: "r3", status: "waitlisted" }),
    });
    const before = await dumpAll();

    startCapture();
    let caught = null;
    try {
      await del(U_SELF);
    } catch (error) {
      caught = error;
    }
    restoreCapture();

    expect(caught).not.toBeNull();
    expect(caught.message).toBe("EVENT_ALREADY_STARTED");
    expect(caught.code).toBe("failed-precondition");

    const after = await dumpAll();
    expect(Object.keys(before.docs).length).toBeGreaterThan(0);
    expect(after.bytes.equals(before.bytes)).toBe(true);
    expect(allLogText()).not.toContain(U_SELF);
  });

  test("3. 重跑冪等：第二、三次執行零寫入、回傳相同", async () => {
    await seed(case1Seed());

    startCapture();
    const first = await del(U_SELF);
    restoreCapture();
    expect(first).toEqual({ cancelledCount: 2, alreadyCancelledCount: 0, promotedCount: 2, noRegistration: false });
    const afterFirst = await dumpAll();

    startCapture();
    const second = await del(U_SELF);
    restoreCapture();
    const afterSecond = await dumpAll();

    startCapture();
    const third = await del(U_SELF);
    restoreCapture();
    const afterThird = await dumpAll();

    const idempotent = { cancelledCount: 0, alreadyCancelledCount: 2, promotedCount: 0, noRegistration: false };
    expect(second).toEqual(idempotent);
    expect(third).toEqual(second);
    expect(afterSecond.bytes.equals(afterFirst.bytes)).toBe(true);
    expect(afterThird.bytes.equals(afterFirst.bytes)).toBe(true);
    expect(allLogText()).not.toContain(U_SELF);
  });
});
