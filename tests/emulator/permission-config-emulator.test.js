"use strict";

// 權限設定儲存、限時授權到期、刪隊幹部重算：交易寫法對真 Firestore Emulator 的實測。
// 補單元測試假庫無法證明的部分：交易內查詢（含分頁排序）、Timestamp 往返、多人同時操作。
//
// 只能在 Firestore Emulator 內執行：npm run test:functions:emulator
// 沒有 FIRESTORE_EMULATOR_HOST 或 project id 不是 demo- 開頭時直接失敗（不跳過），避免 Admin SDK 連到正式專案。

const path = require("path");

const FUNCTIONS_DIR = path.resolve(__dirname, "..", "..", "functions");
const DEPS_DIR = process.env.EMULATOR_FUNCTIONS_DEPS_DIR || FUNCTIONS_DIR;
const fromFunctions = (id) => require(require.resolve(id, { paths: [DEPS_DIR] }));
const { initializeApp, deleteApp } = fromFunctions("firebase-admin/app");
const { getFirestore, FieldPath, FieldValue, Timestamp } = fromFunctions("firebase-admin/firestore");
const { HttpsError } = fromFunctions("firebase-functions/v2/https");
const { createSavePermissionConfigHandler } = require("../../functions/permission-config");
const { createExpirePermissionGrantsHandler } = require("../../functions/permission-grant-expiry");
const { createDeleteTeamHandler } = require("../../functions/team-deletion");
const { createRoleClaimSync } = require("../../functions/role-claim-sync");

const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || "";
const PROJECT_ID = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "demo-delete-event";
const ROLE_LEVELS = { user: 0, coach: 1, captain: 2, venue_owner: 3, admin: 4, super_admin: 5 };
const DAY = 86400000;

jest.setTimeout(60000);

let app, db, nowMs, claims, claimFails, seq = 0;
const logger = { info() {}, warn() {}, error() {} };
const normalizeRole = (role) => (typeof role === "string" && role.trim() ? role.trim() : "user");
const findUserDoc = async (uid) => {
  const snap = await db.doc(`users/${uid}`).get();
  return snap.exists ? { docId: uid, data: snap.data() } : null;
};
const read = async (p) => (await db.doc(p).get()).data();
const count = async (name) => (await db.collection(name).get()).size;

beforeAll(() => {
  if (!EMULATOR_HOST) throw new Error("FIRESTORE_EMULATOR_HOST 未設定：本檔只能在 firebase emulators:exec 內執行");
  if (!PROJECT_ID.startsWith("demo-")) throw new Error("project id 必須是 demo- 開頭，避免連到正式專案：" + PROJECT_ID);
  app = initializeApp({ projectId: PROJECT_ID }, "permission-config-emulator-" + Date.now());
  db = getFirestore(app);
});
afterAll(async () => { if (app) await deleteApp(app); });

const seed = async (docs) => {
  const batch = db.batch();
  Object.entries(docs).forEach(([p, value]) => batch.set(db.doc(p), value));
  await batch.commit();
};

beforeEach(async () => {
  const res = await fetch(`http://${EMULATOR_HOST}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`, { method: "DELETE" });
  if (!res.ok) throw new Error("清空 emulator 失敗：" + res.status);
  nowMs = Date.now();
  claims = {};
  claimFails = false;
  await seed({
    "users/U_boss": { uid: "U_boss", role: "super_admin", displayName: "總管" },
    "users/U_m": { uid: "U_m", role: "user", displayName: "小明" },
    "rolePermissions/coach": { permissions: ["event.scan"], defaultPermissions: ["event.scan"], catalogVersion: "v0" },
  });
});

describe("權限設定", () => {
  const deps = () => ({
    db, FieldValue, Timestamp, normalizePermissionCode: (code) => code, logger, findUserDoc, now: () => nowMs,
    buildAuditWrite: ({ action }) => ({ ref: db.collection("auditEntries").doc(), data: { action } }),
  });
  const save = (data) => {
    seq += 1;
    return createSavePermissionConfigHandler({ ...deps(), HttpsError, normalizeRole })({
      auth: { uid: "U_boss", token: {} }, data: { requestId: `req_${String(seq).padStart(16, "0")}`, ...data },
    });
  };
  const before = { codes: ["event.scan"], disabledCodes: [], baseline: ["event.scan"], baselineDisabledCodes: [] };

  test("兩人同時改同一層級：只成立一筆，另一筆被擋；紀錄一份", async () => {
    const results = await Promise.allSettled(["event.manual_checkin", "event.create"].map((code) => save({
      action: "saveRoles", changes: [{ role: "coach", before, enable: [code] }],
    })));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected").reason.message).toBe("STALE");
    expect((await read("rolePermissions/coach")).permissions).toHaveLength(2);
    expect(await count("permissionConfigHistory")).toBe(1);
  });

  test("授權 1 天：到期前不收、到期後收回並清掉到期紀錄；重跑不重複", async () => {
    await save({ action: "saveGrant", uid: "U_m", before: { codes: null, enabled: true, expiry: {} }, enable: ["event.scan"], days: 1 });
    expect((await read("userPermissionGrants/U_m")).permissions).toEqual(["event.scan"]);
    expect((await read("userPermissionGrantExpiry/U_m")).nextExpiryAt.toMillis()).toBeGreaterThan(nowMs);
    const expire = createExpirePermissionGrantsHandler(deps());
    expect(await expire()).toMatchObject({ found: 0 });
    nowMs += DAY + 1000;
    expect(await expire()).toMatchObject({ found: 1, removed: 1, failed: 0 });
    expect((await read("userPermissionGrants/U_m")).permissions).toEqual([]);
    expect(await count("userPermissionGrantExpiry")).toBe(0);
    expect(await expire()).toMatchObject({ found: 0 });
  });
});

describe("刪除俱樂部", () => {
  const sync = () => createRoleClaimSync({
    db, findUserDoc, normalizeRole, logger, ensureAuthUser: async () => {},
    setRoleClaimMerged: async (uid, role) => {
      if (claimFails) throw new Error("auth down");
      claims[uid] = role;
    },
  });
  const remove = (uid) => createDeleteTeamHandler({
    db, HttpsError, FieldValue, FieldPath, roleLevels: ROLE_LEVELS, normalizeRole, logger,
    getCallerAccessContext: async () => ({ role: "captain", isSuperAdmin: false, permissions: [], hasPermission: () => false }),
    syncRoleClaim: sync().syncRoleClaim, defaultNotificationTemplates: [{ key: "role_upgrade", title: "t", body: "b" }],
    buildOperationLogPayload: ({ type }) => ({ type }),
  })({ auth: { uid }, data: { teamId: "tm_x" } });
  const roles = async () => Promise.all(["U_cap", "U_lead", "U_two"].map(async (uid) => (await read(`users/${uid}`)).role));

  beforeEach(() => seed({
    "teams/tm_x": { id: "tm_x", name: "甲隊", captainUid: "U_cap", leaderUids: ["U_lead"], coachUids: ["U_two"] },
    "teams/tm_y": { id: "tm_y", name: "乙隊", captainUid: "U_z", coachUids: ["U_two"] },
    "users/U_cap": { uid: "U_cap", role: "captain", teamIds: ["tm_x"], teamNames: ["甲隊"], teamId: "tm_x" },
    "users/U_lead": { uid: "U_lead", role: "coach" },
    "users/U_two": { uid: "U_two", role: "coach" },
  }));

  test("主席同時按兩次：只刪一次、各人只通知一次；在別隊任職的人不降", async () => {
    const results = await Promise.all([remove("U_cap"), remove("U_cap")]);
    expect(results.filter((r) => r.alreadyDeleted === false)).toHaveLength(1);
    expect(await read("teams/tm_x")).toBeUndefined();
    expect(await roles()).toEqual(["user", "user", "coach"]);
    expect(claims).toEqual({ U_cap: "user", U_lead: "user" });
    expect(await count("roleClaimSync")).toBe(0);
    expect((await db.collection("operationLogs").where("type", "==", "team_delete").get()).size).toBe(1);
    expect((await db.collection("operationLogs").where("type", "==", "role").get()).size).toBe(2);
    expect((await db.collection("users/U_lead/inbox").get()).size).toBe(1);
  });

  test("刪除途中主席被換 → 拒絕，俱樂部還在，沒有任何人被降", async () => {
    const run = db.runTransaction.bind(db);
    const spy = jest.spyOn(db, "runTransaction").mockImplementationOnce(async (callback) => {
      await db.doc("teams/tm_x").update({ captainUid: "U_lead" });
      return run(callback);
    });
    // 第一筆交易可能是成員清理；換人發生在刪隊之前即可。
    await expect(remove("U_cap")).rejects.toMatchObject({ message: "TEAM_OWNER_CHANGED" });
    spy.mockRestore();
    expect(await read("teams/tm_x")).toBeDefined();
    expect(await roles()).toEqual(["captain", "coach", "coach"]);
    expect(await count("roleClaimSync")).toBe(0);
  });

  test("憑證更新失敗：俱樂部仍刪除、待補紀錄留下；重試後補齊", async () => {
    claimFails = true;
    await expect(remove("U_cap")).resolves.toMatchObject({ ok: true, alreadyDeleted: false });
    expect(await count("roleClaimSync")).toBe(2);
    claimFails = false;
    expect(await sync().retryRoleClaimSync()).toEqual({ found: 2, done: 2, pending: 0 });
    expect(claims).toEqual({ U_cap: "user", U_lead: "user" });
    expect(await count("roleClaimSync")).toBe(0);
  });
});
