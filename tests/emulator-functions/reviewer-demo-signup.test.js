"use strict";

// 審查帳號示範活動報名／取消：Functions＋Firestore＋Auth 模擬器整合測試（3b3c 修正批第 1 項）。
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
const OTHER_EVENT_ID = "ce_1800000000000_rvother";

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

async function activeRegistrations(eventId) {
  const snap = await db.collection("events").doc(eventId).collection("registrations")
    .where("userId", "==", REVIEWER_UID).get();
  return snap.docs.map((d) => ({ id: d.id, status: d.data().status }));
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
  await db.collection("events").doc(OTHER_EVENT_ID).set({
    id: OTHER_EVENT_ID,
    title: "other",
    status: "open",
    max: 10,
    current: 0,
    waitlist: 0,
    participants: [],
    waitlistNames: [],
  });

  await auth.createUser({ uid: REVIEWER_UID }).catch(() => undefined);
  await auth.setCustomUserClaims(REVIEWER_UID, { role: "reviewer" });
  token = await signIn(REVIEWER_UID, { reviewer: true, reviewerExpiresAt: Date.now() + 3600000 });
});

afterAll(async () => {
  await teardown();
});

describe("審查帳號：示範活動報名 → 取消（模擬器）", () => {
  test("報名示範活動成功，再取消成功", async () => {
    const reg = await call("registerForEvent", token, {
      eventId: REVIEWER_DEMO_EVENT_ID,
      participants: [{ userId: REVIEWER_UID, userName: "Reviewer" }],
      requestId: "rv_signup_" + Date.now(),
    });
    expect(reg).toMatchObject({ ok: true });

    const afterSignup = await activeRegistrations(REVIEWER_DEMO_EVENT_ID);
    const live = afterSignup.filter((r) => r.status === "confirmed" || r.status === "waitlisted");
    expect(live).toHaveLength(1);

    const cancel = await call("cancelRegistration", token, {
      eventId: REVIEWER_DEMO_EVENT_ID,
      registrationIds: [live[0].id],
      reason: "user_cancel",
      requestId: "rv_cancel_" + Date.now(),
    });
    expect(cancel).toMatchObject({ ok: true });

    const afterCancel = await activeRegistrations(REVIEWER_DEMO_EVENT_ID);
    expect(afterCancel.filter((r) => r.status === "confirmed" || r.status === "waitlisted")).toHaveLength(0);
  });

  test("非示範活動：伺服器回 REVIEWER_DENIED，不寫入", async () => {
    const reg = await call("registerForEvent", token, {
      eventId: OTHER_EVENT_ID,
      participants: [{ userId: REVIEWER_UID, userName: "Reviewer" }],
      requestId: "rv_other_" + Date.now(),
    });
    expect(reg).toMatchObject({ ok: false, status: "PERMISSION_DENIED", message: REVIEWER_DENIED_MESSAGE });
    expect(await activeRegistrations(OTHER_EVENT_ID)).toEqual([]);
  });
});
