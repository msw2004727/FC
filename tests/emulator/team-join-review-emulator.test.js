"use strict";

// club-unify §10：reviewTeamJoin 與入隊申請投遞對真 Firestore Emulator 的並行實測。
// 補 tests/unit/team-join-review.test.js 記憶體替身無法證明的部分：真實交易的讀寫衝突重試、
// collectionGroup 查詢、Timestamp 欄位、集中文件 joinRequests 與所有副本、會籍三者一致。
//
// 只能在 Firestore Emulator 內執行（不在 tests/unit/，`npm run test:unit` 不會收進來）：
//   npm run test:functions:emulator
// 沒有 FIRESTORE_EMULATOR_HOST 或 project id 不是 demo- 開頭時直接失敗（不跳過），避免 Admin SDK 連到正式專案。

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const FUNCTIONS_DIR = path.resolve(__dirname, "..", "..", "functions");
// 工作樹的 functions/node_modules 未安裝時，可用 EMULATOR_FUNCTIONS_DEPS_DIR 指向另一份同版本的 functions 目錄（唯讀取用）。
const DEPS_DIR = process.env.EMULATOR_FUNCTIONS_DEPS_DIR || FUNCTIONS_DIR;
const fromFunctions = (id) => require(require.resolve(id, { paths: [DEPS_DIR] }));
const { initializeApp, deleteApp } = fromFunctions("firebase-admin/app");
const { getFirestore, FieldValue, Timestamp } = fromFunctions("firebase-admin/firestore");
const { HttpsError } = fromFunctions("firebase-functions/v2/https");
const { createReviewTeamJoinHandler } = require("../../functions/team-join-review");
const { createTeamJoinRequestDelivery } = require("../../functions/team-join-request-delivery");
const { resolveTeamSnapshot } = require("../../functions/team-membership-core");

const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || "";
const PROJECT_ID = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "demo-delete-event";

// 與單元測試相同：取 functions/index.js 內實際的幹部判斷、角色正規化與操作紀錄 payload。
const indexSource = fs.readFileSync(path.join(FUNCTIONS_DIR, "index.js"), "utf8");
const helpers = {};
for (const [start, end] of [
  ["function isTeamStaffForData(", "function getEduCourseRosterAgentUids("],
  ["function normalizeRole(", "function normalizeBuiltInRole("],
]) vm.runInNewContext(indexSource.slice(indexSource.indexOf(start), indexSource.indexOf(end)), helpers);
const buildOperationLogPayload = vm.runInNewContext(
  ["getTaipeiAuditDateInfo", "normalizeAuditText", "formatOperationLogTime", "buildOperationLogPayload"]
    .map((name) => indexSource.match(new RegExp("\\nfunction " + name + "\\([\\s\\S]*?\\n\\}(?=\\r?\\n)"))[0]).join("\n")
    + "\nbuildOperationLogPayload", { Date, FieldValue },
);

const TEAM = "tm_emu_join";
const G1 = "tjr_1800000000000_emu1";
const G2 = "tjr_1800000100000_emu2";
const JR = `teams/${TEAM}/joinRequests/U_app`;
const COPIES = ["users/U_cap/inbox/r1", "users/U_coach/inbox/r1", "users/U_cap/inbox/r2", "users/U_coach/inbox/r2"];
const RUNS = Array.from({ length: 10 }, (_, i) => i + 1);

jest.setTimeout(120000);

let app, db;

beforeAll(() => {
  if (!EMULATOR_HOST) throw new Error("FIRESTORE_EMULATOR_HOST 未設定：本檔只能在 firebase emulators:exec 內執行");
  if (!PROJECT_ID.startsWith("demo-")) throw new Error("project id 必須是 demo- 開頭，避免連到正式專案：" + PROJECT_ID);
  app = initializeApp({ projectId: PROJECT_ID }, "team-join-review-emulator-" + Date.now());
  db = getFirestore(app);
});

afterAll(async () => { if (app) await deleteApp(app); });

const copy = (groupId) => ({
  actionType: "team_join_request", actionStatus: "pending", fromUid: "U_app",
  meta: { teamId: TEAM, applicantUid: "U_app", groupId },
});

beforeEach(async () => {
  const res = await fetch(`http://${EMULATOR_HOST}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`, { method: "DELETE" });
  if (!res.ok) throw new Error("清空 emulator 失敗：" + res.status);
  const batch = db.batch();
  // 重新申請情境：G1 舊一輪、G2 新一輪，兩位幹部各收到兩輪副本。
  Object.entries({
    [`teams/${TEAM}`]: { id: TEAM, name: "模擬俱樂部", captainUid: "U_cap", coachUids: ["U_coach"] },
    "users/U_cap": { uid: "U_cap", role: "user", displayName: "主席" },
    "users/U_coach": { uid: "U_coach", role: "user", displayName: "教練" },
    "users/U_app": { uid: "U_app", role: "user", teamIds: ["tm_old"], teamNames: ["Old"], teamId: "tm_old", teamName: "Old" },
    [COPIES[0]]: copy(G1), [COPIES[1]]: copy(G1), [COPIES[2]]: copy(G2), [COPIES[3]]: copy(G2),
    [JR]: {
      applicantUid: "U_app", groupId: G2, previousGroupIds: [G1], deliveredTo: ["U_cap", "U_coach"], status: "pending",
      requestedAt: Timestamp.fromMillis(Date.now() - 3600 * 1000), reviewedAt: null, reviewerName: null, expiresAt: null,
    },
  }).forEach(([p, value]) => batch.set(db.doc(p), value));
  await batch.commit();
});

const data = async (p) => { const s = await db.doc(p).get(); return s.exists ? s.data() : undefined; };

function makeHandler() {
  const attempts = { count: 0 };
  const wrapped = {
    collection: (name) => db.collection(name),
    collectionGroup: (name) => db.collectionGroup(name),
    runTransaction: (work, options) => db.runTransaction((tx) => { attempts.count += 1; return work(tx); }, options),
  };
  const handler = createReviewTeamJoinHandler({
    db: wrapped, HttpsError, isTeamStaffForData: helpers.isTeamStaffForData, normalizeRole: helpers.normalizeRole,
    logger: { error: jest.fn() }, FieldValue, Timestamp, buildOperationLogPayload,
    enqueueLineFromServer: jest.fn(async () => ({ queued: true })),
  });
  return { handler, attempts };
}

const review = (handler, uid, groupId, action) => handler({ auth: { uid }, data: { teamId: TEAM, applicantUid: "U_app", groupId, action } });

async function expectConsistent(winner, loser) {
  expect(winner).toBeDefined();
  expect(loser).toBeDefined();
  expect(loser).toMatchObject({ alreadyReviewed: true, actionStatus: winner.actionStatus, reviewerName: winner.reviewerName });
  for (const p of COPIES) expect(await data(p)).toMatchObject({ actionStatus: winner.actionStatus, reviewerName: winner.reviewerName });
  const jr = await data(JR);
  const applicant = await data("users/U_app");
  if (winner.actionStatus === "approved") {
    expect(jr).toBeUndefined();
    expect(applicant.teamIds).toEqual(["tm_old", TEAM]);
  } else {
    expect(jr).toMatchObject({ status: "rejected", reviewerName: winner.reviewerName, groupId: G2, previousGroupIds: [G1] });
    expect(jr.reviewedAt).toBeInstanceOf(Timestamp);
    expect(jr.expiresAt.toMillis() - jr.reviewedAt.toMillis()).toBe(30 * 24 * 3600 * 1000);
    expect(applicant.teamIds).toEqual(["tm_old"]);
  }
  const logs = (await db.collection("operationLogs").get()).docs.map((d) => d.data());
  expect(logs).toHaveLength(1);
  expect(logs[0]).toMatchObject({ type: "team_join_review", actorUid: expect.any(String), targetUid: "U_app", teamId: TEAM, source: "callable" });
}

test.each(RUNS)("兩位幹部同時同意（不同輪次）第 %i 次：只有一人生效、三者一致", async () => {
  const { handler } = makeHandler();
  const results = await Promise.all([review(handler, "U_cap", G1, "approve"), review(handler, "U_coach", G2, "approve")]);
  await expectConsistent(results.find((r) => !r.alreadyReviewed), results.find((r) => r.alreadyReviewed));
});

test.each(RUNS)("一人同意一人拒絕同時送出第 %i 次：只有一人生效、三者一致", async () => {
  const { handler } = makeHandler();
  const results = await Promise.all([review(handler, "U_cap", G2, "approve"), review(handler, "U_coach", G1, "reject")]);
  await expectConsistent(results.find((r) => !r.alreadyReviewed), results.find((r) => r.alreadyReviewed));
});

test("投遞交易：真實 Timestamp 與文件代號路徑；同一輪重送冪等；被拒後 24 小時內冷卻", async () => {
  await db.doc(JR).delete();
  const getTeamDocByTeamIdInTransaction = async (tx, teamId) => {
    const doc = await resolveTeamSnapshot(db, teamId, HttpsError, (ref) => tx.get(ref));
    return doc ? { ref: doc.ref, docId: doc.id, data: doc.data() || {} } : null;
  };
  const delivery = createTeamJoinRequestDelivery({
    db, HttpsError, Timestamp, getTeamDocByTeamIdInTransaction, isTeamStaffForData: helpers.isTeamStaffForData,
  });
  const send = (targetUid, id, groupId = "tjr_1800000200000_emu3") => delivery.deliver({
    targetUid, applicantUid: "U_app", teamId: TEAM, groupId,
    inboxRef: db.doc(`users/${targetUid}/inbox/${id}`), inboxMessage: copy(groupId),
  });
  const results = await Promise.all([send("U_cap", "n1"), send("U_coach", "n1")]);
  expect(results).toEqual([{ delivered: 1 }, { delivered: 1 }]);
  const jr = await data(JR);
  expect(jr.deliveredTo.sort()).toEqual(["U_cap", "U_coach"]);
  expect(jr.requestedAt).toBeInstanceOf(Timestamp);
  await expect(send("U_cap", "n2")).resolves.toEqual({ delivered: 0 });
  expect(await data("users/U_cap/inbox/n2")).toBeUndefined();

  const { handler } = makeHandler();
  await review(handler, "U_cap", "tjr_1800000200000_emu3", "reject");
  await expect(send("U_cap", "n3", "tjr_1800000300000_emu4")).rejects.toMatchObject({
    code: "failed-precondition", message: "JOIN_REQUEST_COOLDOWN", details: { retryAfterHours: 24 },
  });
});

// 退修 r2：舊前端（官方俱樂部直寫＋syncGroupActionStatus）結案後的集中文件對帳，真實交易與 Timestamp。
function makeDelivery() {
  const getTeamDocByTeamIdInTransaction = async (tx, teamId) => {
    const doc = await resolveTeamSnapshot(db, teamId, HttpsError, (ref) => tx.get(ref));
    return doc ? { ref: doc.ref, docId: doc.id, data: doc.data() || {} } : null;
  };
  return createTeamJoinRequestDelivery({
    db, HttpsError, Timestamp, getTeamDocByTeamIdInTransaction, isTeamStaffForData: helpers.isTeamStaffForData,
  });
}

test("[退修 r2] 舊路徑同意後再審：集中文件被清掉，不寫操作紀錄", async () => {
  for (const p of COPIES.slice(2)) await db.doc(p).update({ actionStatus: "approved", reviewerName: "主席" });
  const { handler } = makeHandler();
  await expect(review(handler, "U_coach", G2, "reject")).resolves.toMatchObject({
    alreadyReviewed: true, actionStatus: "approved", reviewerName: "主席", notification: null,
  });
  expect(await data(JR)).toBeUndefined();
  expect((await db.collection("operationLogs").get()).size).toBe(0);
});

test("[退修 r2] 舊路徑拒絕後再審：集中文件變 rejected，reviewedAt 取副本 rejectedAt，並有冷卻", async () => {
  const rejectedAt = Date.now() - 3600 * 1000;
  for (const p of COPIES.slice(2)) await db.doc(p).update({ actionStatus: "rejected", reviewerName: "主席", rejectedAt });
  const { handler } = makeHandler();
  await expect(review(handler, "U_coach", G2, "approve")).resolves.toMatchObject({ alreadyReviewed: true, actionStatus: "rejected" });
  const jr = await data(JR);
  expect(jr).toMatchObject({ status: "rejected", reviewerName: "主席", groupId: G2, previousGroupIds: [G1] });
  expect(jr.reviewedAt.toMillis()).toBe(rejectedAt);
  expect(jr.expiresAt.toMillis() - rejectedAt).toBe(30 * 24 * 3600 * 1000);
  const delivery = makeDelivery();
  await expect(delivery.deliver({
    targetUid: "U_cap", applicantUid: "U_app", teamId: TEAM, groupId: "tjr_1800000300000_emu4",
    inboxRef: db.doc("users/U_cap/inbox/n9"), inboxMessage: copy("tjr_1800000300000_emu4"),
  })).rejects.toMatchObject({ code: "failed-precondition", message: "JOIN_REQUEST_COOLDOWN", details: { retryAfterHours: 23 } });
});

test("[退修 r2/r3] syncGroupActionStatus 後對帳：approved 任一輪刪除、rejected 只認目前一輪、ignored 不動、輪次不含不動", async () => {
  const delivery = makeDelivery();
  const base = { teamId: TEAM, applicantUid: "U_app", reviewerName: "主席" };
  await expect(delivery.reconcileAfterGroupSync({ ...base, groupId: G1, newStatus: "ignored" })).resolves.toEqual({ reconciled: false });
  await expect(delivery.reconcileAfterGroupSync({ ...base, groupId: "tjr_1800000900000_none", newStatus: "rejected" }))
    .resolves.toEqual({ reconciled: false });
  expect(await data(JR)).toMatchObject({ status: "pending" });
  // 退修 r3：舊一輪（G1）被拒不動集中文件；只有目前這一輪（G2）被拒才改 rejected。
  await expect(delivery.reconcileAfterGroupSync({ ...base, groupId: G1, newStatus: "rejected" })).resolves.toEqual({ reconciled: false });
  expect(await data(JR)).toMatchObject({ status: "pending", groupId: G2 });
  await expect(delivery.reconcileAfterGroupSync({ ...base, groupId: G2, newStatus: "rejected" })).resolves.toEqual({ reconciled: true });
  const jr = await data(JR);
  expect(jr).toMatchObject({ status: "rejected", reviewerName: "主席", groupId: G2, previousGroupIds: [G1] });
  expect(jr.expiresAt.toMillis() - jr.reviewedAt.toMillis()).toBe(30 * 24 * 3600 * 1000);
  await db.doc(JR).update({ status: "pending" });
  // 同意：舊一輪也可觸發刪除。
  await expect(delivery.reconcileAfterGroupSync({ ...base, groupId: G1, newStatus: "approved" })).resolves.toEqual({ reconciled: true });
  expect(await data(JR)).toBeUndefined();
});

test("[退修 r2] 已是成員時同一輪再投遞：副本照常建立、集中文件不重建", async () => {
  await db.doc(JR).delete();
  const delivery = makeDelivery();
  await expect(delivery.deliver({
    targetUid: "U_coach", applicantUid: "U_app", teamId: TEAM, groupId: G2,
    inboxRef: db.doc("users/U_coach/inbox/late"), inboxMessage: copy(G2), applicantTeamIds: ["tm_old", TEAM],
  })).resolves.toEqual({ delivered: 1 });
  expect(await data("users/U_coach/inbox/late")).toMatchObject({ actionStatus: "pending" });
  expect(await data(JR)).toBeUndefined();
});
