"use strict";

// 審查帳號報名／取消：Functions＋Firestore＋Auth 模擬器整合測試（3b3c 修正批第 1 項；§3.2001／§3.2002 改寫）。
// §3.2002 Q1 起：未過期審查帳號在立即開關（reviewerLogin/config.enabled === true）開著時報名真實活動比照一般會員；
// 開關關閉 → REVIEWER_DENIED；示範活動只開放審查帳號報名／取消（一般使用者照舊 EVENT_UNAVAILABLE，見單元測試）；刪除帳號仍只回示範值（護欄 a）。
// 執行方式（隔離：demo- 專案、自訂埠、空的 CLOUDSDK_CONFIG、不存在的 GOOGLE_APPLICATION_CREDENTIALS）：
//   node scripts/emu-isolated.js --only functions,firestore,auth --project demo-reviewer-signup \
//     --tag reviewer-signup --port-base 18590 --secret \
//     --cmd "npx jest --runInBand --ci tests/emulator-functions/reviewer-demo-signup.test.js"
//
// 審查帳號登入：用與 issueReviewerToken 相同的 claims（reviewer／reviewerExpiresAt 放 custom token，
// role 用 setCustomUserClaims）取得 ID token，再以 HTTP 打模擬器裡的 Callable。

const path = require("path");
const { setup, teardown, signIn, call } = require("./moderation-emu-helpers");

const FUNCTIONS_DIR = path.resolve(__dirname, "..", "..", "functions");
const fromFunctions = (id) => require(require.resolve(id, { paths: [FUNCTIONS_DIR] }));
const { FieldValue } = fromFunctions("firebase-admin/firestore");

const provisionDemo = require("../../scripts/reviewer-login/provision-demo-event");
const { REVIEWER_DEMO_EVENT_ID, REVIEWER_DEMO_EVENT_PATH } = require("../../functions/reviewer-demo-event");
const { REVIEWER_DENIED_MESSAGE } = require("../../functions/reviewer-call-guard");

jest.setTimeout(180000);

const REVIEWER_UID = "U" + "0".repeat(28) + "0091";
const REAL_EVENT_ID = "ce_1800000000000_rvreal";
const SWITCH = "reviewerLogin/config";

let db;
let auth;
let projectId;
let token;

function fakeAuth() {
  return {
    async getUser() {
      const err = new Error("no user");
      err.code = "auth/user-not-found";
      throw err;
    },
  };
}

async function liveRegistrations(eventId) {
  const snap = await db.collection("events").doc(eventId).collection("registrations")
    .where("userId", "==", REVIEWER_UID).get();
  return snap.docs.map((d) => ({ id: d.id, status: d.data().status }))
    .filter((r) => r.status === "confirmed" || r.status === "waitlisted");
}

function registerPayload(eventId, tag) {
  return {
    eventId,
    participants: [{ userId: REVIEWER_UID, userName: "Reviewer" }],
    requestId: `rv_${tag}_${Date.now()}`,
  };
}

beforeAll(async () => {
  const ctx = await setup();
  db = ctx.db;
  auth = ctx.auth;
  projectId = ctx.projectId;
  expect(projectId.startsWith("demo-")).toBe(true);

  await provisionDemo.run({
    db,
    auth: fakeAuth(),
    FieldValue,
    target: { mode: "emulator", projectId, write: true },
    log: () => {},
  });
  expect((await db.doc(REVIEWER_DEMO_EVENT_PATH).get()).exists).toBe(true);

  await db.collection("users").doc(REVIEWER_UID).set({
    uid: REVIEWER_UID,
    lineUserId: REVIEWER_UID,
    name: "Reviewer",
    displayName: "Reviewer",
    gender: "male",
    birthday: "1990-01-01",
    region: "taipei",
    role: "reviewer",
    exp: 0,
  });
  await db.collection("events").doc(REAL_EVENT_ID).set({
    id: REAL_EVENT_ID,
    title: "real event",
    date: "2099/06/15 10:00~12:00",
    location: "field",
    type: "play",
    status: "open",
    max: 10,
    current: 0,
    waitlist: 0,
    participants: [],
    waitlistNames: [],
  });
  await db.doc(SWITCH).set({ enabled: true });

  await auth.createUser({ uid: REVIEWER_UID }).catch(() => undefined);
  await auth.setCustomUserClaims(REVIEWER_UID, { role: "reviewer" });
  token = await signIn(REVIEWER_UID, { reviewer: true, reviewerExpiresAt: Date.now() + 3600000 });
});

afterAll(async () => {
  await teardown();
});

describe("審查帳號：開關開著比照一般會員（模擬器）", () => {
  test("報名真實活動成功，再取消成功", async () => {
    const reg = await call("registerForEvent", token, registerPayload(REAL_EVENT_ID, "signup"));
    expect(reg).toMatchObject({ ok: true });

    const live = await liveRegistrations(REAL_EVENT_ID);
    expect(live).toHaveLength(1);

    const cancel = await call("cancelRegistration", token, {
      eventId: REAL_EVENT_ID,
      registrationIds: [live[0].id],
      reason: "user_cancel",
      requestId: "rv_cancel_" + Date.now(),
    });
    expect(cancel).toMatchObject({ ok: true });
    expect(await liveRegistrations(REAL_EVENT_ID)).toHaveLength(0);
  });

  test("示範活動：審查帳號報名成功，再取消成功", async () => {
    const reg = await call("registerForEvent", token, registerPayload(REVIEWER_DEMO_EVENT_ID, "demo"));
    expect(reg).toMatchObject({ ok: true });

    const live = await liveRegistrations(REVIEWER_DEMO_EVENT_ID);
    expect(live).toHaveLength(1);

    const cancel = await call("cancelRegistration", token, {
      eventId: REVIEWER_DEMO_EVENT_ID,
      registrationIds: [live[0].id],
      reason: "user_cancel",
      requestId: "rv_demo_cancel_" + Date.now(),
    });
    expect(cancel).toMatchObject({ ok: true });
    expect(await liveRegistrations(REVIEWER_DEMO_EVENT_ID)).toHaveLength(0);
  });

  test("刪除帳號本人：只回示範值（護欄 a）", async () => {
    const out = await call("accountDeletionSelf", token, { action: "submit" });
    expect(out).toEqual({ ok: true, result: { reviewerDemo: true } });
  });
});

describe("審查帳號：開關關閉立即拒絕（模擬器）", () => {
  test("關閉後報名回 REVIEWER_DENIED，不寫入", async () => {
    await db.doc(SWITCH).set({ enabled: false });
    try {
      const reg = await call("registerForEvent", token, registerPayload(REAL_EVENT_ID, "off"));
      expect(reg).toMatchObject({ ok: false, status: "PERMISSION_DENIED", message: REVIEWER_DENIED_MESSAGE });
      expect(await liveRegistrations(REAL_EVENT_ID)).toEqual([]);
    } finally {
      await db.doc(SWITCH).set({ enabled: true });
    }
  });
});
