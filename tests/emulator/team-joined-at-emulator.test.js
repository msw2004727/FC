"use strict";

// club-joined-at（站長 12-08）：加入日期點路徑寫入／刪除對真 Firestore Emulator 的實測。
// 補 tests/unit/team-joined-at.test.js 假 Firestore（淺合併、點路徑變字面 key）無法證明的部分：
// "teamJoinedAtByTeam.<key>" 在 Admin SDK update 會寫成巢狀 map、值是 Timestamp、不覆蓋其他隊的 key、刪除只刪那一個 key。
//
// 只能在 Firestore Emulator 內執行：npm run test:functions:emulator
// 沒有 FIRESTORE_EMULATOR_HOST 或 project id 不是 demo- 開頭時直接失敗（不跳過），避免 Admin SDK 連到正式專案。

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const FUNCTIONS_DIR = path.resolve(__dirname, "..", "..", "functions");
const DEPS_DIR = process.env.EMULATOR_FUNCTIONS_DEPS_DIR || FUNCTIONS_DIR;
const fromFunctions = (id) => require(require.resolve(id, { paths: [DEPS_DIR] }));
const { initializeApp, deleteApp } = fromFunctions("firebase-admin/app");
const { getFirestore, FieldValue, Timestamp } = fromFunctions("firebase-admin/firestore");
const { HttpsError } = fromFunctions("firebase-functions/v2/https");
const { createReviewTeamJoinHandler } = require("../../functions/team-join-review");
const { createRemoveTeamMemberHandler } = require("../../functions/team-member-removal");
const { cleanMemberships } = require("../../functions/team-deletion-members");
const { joinedAtDeleteFields, joinedAtSetFields } = require("../../functions/team-joined-at");

const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || "";
const PROJECT_ID = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "demo-delete-event";

const indexSource = fs.readFileSync(path.join(FUNCTIONS_DIR, "index.js"), "utf8");
const helpers = {};
for (const [start, end] of [
  ["function isTeamStaffForData(", "function getEduCourseRosterAgentUids("],
  ["function normalizeRole(", "function normalizeBuiltInRole("],
]) vm.runInNewContext(indexSource.slice(indexSource.indexOf(start), indexSource.indexOf(end)), helpers);
const buildOperationLogPayload = ({ operator, type, typeName, content, now }) => ({
  time: now.toISOString(), operator, type, typeName, content, createdAt: FieldValue.serverTimestamp(),
});

const TEAM = "tm_emu_joined";
const OTHER = "tm_emu_other";
const GROUP = "tjr_1800000000000_joined";
const EARLIER = Timestamp.fromMillis(Date.UTC(2026, 0, 1));

jest.setTimeout(60000);

let app, db;

beforeAll(() => {
  if (!EMULATOR_HOST) throw new Error("FIRESTORE_EMULATOR_HOST 未設定：本檔只能在 firebase emulators:exec 內執行");
  if (!PROJECT_ID.startsWith("demo-")) throw new Error("project id 必須是 demo- 開頭，避免連到正式專案：" + PROJECT_ID);
  app = initializeApp({ projectId: PROJECT_ID }, "team-joined-at-emulator-" + Date.now());
  db = getFirestore(app);
});

afterAll(async () => { if (app) await deleteApp(app); });

beforeEach(async () => {
  const res = await fetch(`http://${EMULATOR_HOST}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`, { method: "DELETE" });
  if (!res.ok) throw new Error("清空 emulator 失敗：" + res.status);
  const batch = db.batch();
  Object.entries({
    [`teams/${TEAM}`]: { id: TEAM, name: "模擬俱樂部", captainUid: "U_cap" },
    [`teams/${OTHER}`]: { id: OTHER, name: "別隊" },
    "users/U_cap": { uid: "U_cap", role: "captain", displayName: "主席", teamIds: [TEAM], teamNames: ["模擬俱樂部"], teamId: TEAM, teamName: "模擬俱樂部" },
    "users/U_app": {
      uid: "U_app", role: "user", teamIds: [OTHER], teamNames: ["別隊"], teamId: OTHER, teamName: "別隊",
      teamJoinedAtByTeam: { [OTHER]: EARLIER },
    },
    "users/U_cap/inbox/r1": {
      actionType: "team_join_request", actionStatus: "pending", fromUid: "U_app",
      meta: { teamId: TEAM, applicantUid: "U_app", groupId: GROUP },
    },
  }).forEach(([p, value]) => batch.set(db.doc(p), value));
  await batch.commit();
});

const data = async (p) => { const s = await db.doc(p).get(); return s.exists ? s.data() : undefined; };

test("reviewTeamJoin 核准：teamJoinedAtByTeam 成為巢狀 map、本隊是 Timestamp、別隊日期不變、沒有字面點 key", async () => {
  const handler = createReviewTeamJoinHandler({
    db, HttpsError, isTeamStaffForData: helpers.isTeamStaffForData, normalizeRole: helpers.normalizeRole,
    logger: { error: jest.fn(), warn: jest.fn() }, FieldValue, Timestamp, buildOperationLogPayload,
    enqueueLineFromServer: jest.fn(async () => ({ queued: true })),
  });
  const before = Date.now();
  const result = await handler({ auth: { uid: "U_cap" }, data: { teamId: TEAM, applicantUid: "U_app", groupId: GROUP, action: "approve" } });
  expect(result).toMatchObject({ ok: true, membershipAdded: true });
  const user = await data("users/U_app");
  expect(user.teamIds).toEqual([OTHER, TEAM]);
  expect(user.teamJoinedAtByTeam[TEAM]).toBeInstanceOf(Timestamp);
  expect(user.teamJoinedAtByTeam[TEAM].toMillis()).toBeGreaterThanOrEqual(before - 5000);
  expect(user.teamJoinedAtByTeam[OTHER].isEqual(EARLIER)).toBe(true);
  expect(Object.keys(user).filter((k) => k.includes("."))).toEqual([]);

  // 同一輪再送一次（alreadyReviewed 路徑）不覆寫日期；已是成員（alreadyMember）不寫由 tests/unit/team-join-review.test.js 驗。
  const first = user.teamJoinedAtByTeam[TEAM];
  await handler({ auth: { uid: "U_cap" }, data: { teamId: TEAM, applicantUid: "U_app", groupId: GROUP, action: "approve" } });
  expect((await data("users/U_app")).teamJoinedAtByTeam[TEAM].isEqual(first)).toBe(true);
});

test("removeTeamMember：同一次更新刪本隊 key，別隊 key 保留", async () => {
  await db.doc("users/U_app").set({
    teamIds: [TEAM, OTHER], teamNames: ["模擬俱樂部", "別隊"], teamId: TEAM, teamName: "模擬俱樂部",
    teamJoinedAtByTeam: { [TEAM]: EARLIER, [OTHER]: EARLIER },
  }, { merge: true });
  const handler = createRemoveTeamMemberHandler({
    db, HttpsError, FieldValue, roleLevels: { user: 0, coach: 1, captain: 2, venue_owner: 3, admin: 4, super_admin: 5 },
    getCallerAccessContext: async () => ({ role: "captain", isSuperAdmin: false, permissions: [], hasPermission: () => true }),
    buildOperationLogPayload, logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() }, now: () => new Date(),
  });
  await expect(handler({ auth: { uid: "U_cap" }, data: { teamId: TEAM, memberUid: "U_app" } })).resolves.toMatchObject({ ok: true });
  const user = await data("users/U_app");
  expect(user.teamIds).toEqual([OTHER]);
  expect(user.teamJoinedAtByTeam).toEqual({ [OTHER]: EARLIER });
});

test("deleteTeam 成員清理（批次＋lastUpdateTime 前置條件）：刪本隊 key", async () => {
  await db.doc("users/U_app").set({
    teamIds: [TEAM, OTHER], teamNames: ["模擬俱樂部", "別隊"], teamId: TEAM, teamName: "模擬俱樂部",
    teamJoinedAtByTeam: { [TEAM]: EARLIER, [OTHER]: EARLIER },
  }, { merge: true });
  const memberDocs = [await db.doc("users/U_app").get()];
  await expect(cleanMemberships({
    db, FieldValue, memberDocs, teamDocId: TEAM, logger: { error: jest.fn(), warn: jest.fn() }, ctx: {}, progress: { cleanedMembers: 0 },
  })).resolves.toEqual({ failed: [] });
  expect((await data("users/U_app")).teamJoinedAtByTeam).toEqual({ [OTHER]: EARLIER });
});

test("helper 直寫：舊欄位不是 map（字串）時加入會改成 map；刪除對非 map 不動", async () => {
  await db.doc("users/U_app").set({ teamJoinedAtByTeam: "2025/01/01" }, { merge: true });
  expect(joinedAtDeleteFields(await data("users/U_app"), [TEAM], FieldValue)).toEqual({});
  await db.doc("users/U_app").update(joinedAtSetFields(TEAM, FieldValue));
  const user = await data("users/U_app");
  expect(Object.keys(user.teamJoinedAtByTeam)).toEqual([TEAM]);
  expect(user.teamJoinedAtByTeam[TEAM]).toBeInstanceOf(Timestamp);
});
