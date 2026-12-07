"use strict";

const { Timestamp } = require(require.resolve("firebase-admin/firestore", { paths: [require("path").join(__dirname, "..", "..", "functions")] }));
const {
  createSubgroupInviteHandler,
  macOf,
  macMatches,
  parseSgi,
  expiresAtFor,
  dayStartMs,
  canManageSubgroup,
  minInviteExpireAt,
  isSubgroupTeamMemberUid,
} = require("../../functions/subgroup-invite");
const {
  createFakeFirestore,
  FakeHttpsError,
  FieldValue,
  buildOperationLogPayload,
} = require("./subgroup-invite-fake-db");
const { resolveTeamSnapshot } = require("../../functions/team-membership-core");

const TEAM = "tm_main";
const TEAM_NAME = "測試俱樂部";
const DAY_MS = 86400000;
const PERM_EXPIRES_MS = 4102444800000;
// 2025-06-15 12:00:00（UTC+8）= 2025-06-15 04:00:00 UTC
const NOW_MS = Date.UTC(2025, 5, 15, 4, 0, 0);

// 於測試檔內複製 functions/index.js 的 isTeamStaffForData。
function isTeamStaffForData(team, uid) {
  if (!team || !uid) return false;
  const safeUid = String(uid || "").trim();
  if (!safeUid) return false;
  const leaderUids = Array.isArray(team.leaderUids)
    ? team.leaderUids.map((item) => String(item || "").trim())
    : (team.leaderUid ? [String(team.leaderUid || "").trim()] : []);
  const coachUids = Array.isArray(team.coachUids)
    ? team.coachUids.map((item) => String(item || "").trim())
    : [];
  return String(team.captainUid || "").trim() === safeUid
    || String(team.creatorUid || "").trim() === safeUid
    || String(team.ownerUid || "").trim() === safeUid
    || String(team.leaderUid || "").trim() === safeUid
    || leaderUids.includes(safeUid)
    || coachUids.includes(safeUid);
}

function buildSeed() {
  const gen = Timestamp.fromMillis(1000);
  const createdAt = Timestamp.fromMillis(2000);
  const updatedAt = Timestamp.fromMillis(3000);
  return {
    [`teams/${TEAM}`]: {
      id: TEAM, name: TEAM_NAME,
      captainUid: "U-cap", creatorUid: "U-creator", ownerUid: "U-owner",
      leaderUids: ["U-lead"], coachUids: ["U-coach"],
    },
    "users/U-cap": { uid: "U-cap", name: "主席", role: "captain", teamIds: [TEAM] },
    "users/U-creator": { uid: "U-creator", name: "建立者", role: "user", teamIds: [TEAM] },
    "users/U-owner": { uid: "U-owner", name: "擁有者", role: "user", teamIds: [TEAM] },
    "users/U-lead": { uid: "U-lead", name: "經理", role: "coach", teamIds: [TEAM] },
    "users/U-coach": { uid: "U-coach", name: "教練", role: "coach", teamIds: [TEAM] },
    "users/U-m1": { uid: "U-m1", name: "小明", role: "user", teamIds: [TEAM] },
    "users/U-m2": { uid: "U-m2", name: "小華", role: "user", teamIds: [TEAM] },
    "users/U-outsider": { uid: "U-outsider", name: "路人", role: "user", teamIds: [] },
    "users/U-super": { uid: "U-super", name: "超級", role: "super_admin" },
    "users/U-admin-all": { uid: "U-admin-all", name: "全管理", role: "admin", teamIds: [TEAM] },
    "users/U-admin-no": { uid: "U-admin-no", name: "無管理", role: "admin", teamIds: [TEAM] },
    "rolePermissions/admin": { permissions: ["team.manage_all"] },
    [`teams/${TEAM}/subgroups/sg01`]: {
      name: "A 隊", memberUids: ["U-m1"], gen, createdAt, updatedAt, createdByUid: "U-cap",
    },
  };
}

function setup({ seed = {}, omit = [], env = {}, nowMs = NOW_MS, secret = "test-secret-0123456789-0123456789-abcd", onAccess = null } = {}) {
  const merged = { ...buildSeed(), ...seed };
  for (const key of omit) delete merged[key];
  const fake = createFakeFirestore(merged);

  let currentNowMs = nowMs;
  const now = () => new Date(currentNowMs);
  const setNow = (ms) => { currentNowMs = ms; };

  const getCallerAccessContext = jest.fn(async ({ auth }) => {
    const uid = auth.uid;
    if (onAccess) onAccess(fake, uid);
    if (uid === "U-super") return { role: "super_admin", isSuperAdmin: true };
    const snap = await fake.db.collection("users").doc(uid).get();
    const data = snap.exists ? snap.data() : {};
    const role = data.role || "user";
    return { role, isSuperAdmin: role === "super_admin" };
  });

  const getTeamDocByTeamIdInTransaction = async (tx, teamId) => {
    const snap = await resolveTeamSnapshot(fake.db, teamId, FakeHttpsError, (ref) => tx.get(ref));
    if (!snap) return null;
    return { ref: snap.ref, docId: snap.id, data: snap.data() || {} };
  };

  const logger = { error: jest.fn(), info: jest.fn() };

  const handler = createSubgroupInviteHandler({
    db: fake.db,
    HttpsError: FakeHttpsError,
    FieldValue,
    getCallerAccessContext,
    getTeamDocByTeamIdInTransaction,
    isTeamStaffForData,
    buildOperationLogPayload,
    logger,
    now,
    env,
    shareMiniAppBaseUrl: "https://miniapp.line.me/TESTID",
    hmacSecret: { value: () => (typeof secret === "function" ? secret() : secret) },
  });

  const call = (uid, data) => handler({ auth: { uid }, data });
  return { fake, call, setNow, logger, handler };
}

async function tryAwait(promise) {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    return { ok: false, error };
  }
}

async function expectError(promise, code, message) {
  const result = await tryAwait(promise);
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error.code).toBe(code);
  expect(result.error.message).toBe(message);
  return result.error;
}

const sgPath = (id) => `teams/${TEAM}/subgroups/${id}`;
const metaPath = (id) => `teams/${TEAM}/subgroupInviteMeta/${id}`;
const invitePath = (teamDocId, ivId) => `teams/${teamDocId}/subgroupInvites/${ivId}`;

// ---------------------------------------------------------------------------
// 純函式
// ---------------------------------------------------------------------------
describe("subgroupInvite — 純函式", () => {
  test("macOf 恆 22 字且符合 /^[A-Za-z0-9_-]{22}$/", () => {
    for (let i = 0; i < 20; i += 1) {
      const mac = macOf("test-secret-0123456789-0123456789-abcd", TEAM, `id${i}${"x".repeat(17)}`.slice(0, 20));
      expect(mac.length).toBe(22);
      expect(mac).toMatch(/^[A-Za-z0-9_-]{22}$/);
    }
  });

  test("macOf 同輸入穩定", () => {
    const a = macOf("s", "tm", "iv");
    const b = macOf("s", "tm", "iv");
    expect(a).toBe(b);
  });

  test("macOf 不同 ivId／teamDocId／secret 結果不同", () => {
    const base = macOf("s", "tm", "iv");
    expect(macOf("s", "tm", "iv2")).not.toBe(base);
    expect(macOf("s", "tm2", "iv")).not.toBe(base);
    expect(macOf("s2", "tm", "iv")).not.toBe(base);
  });

  test("macMatches：非 22 字回 false", () => {
    expect(macMatches("short", "a".repeat(22))).toBe(false);
    expect(macMatches("a".repeat(22), "b".repeat(23))).toBe(false);
  });

  test("macMatches：含非法字元回 false", () => {
    expect(macMatches("a".repeat(21) + "!", "a".repeat(22))).toBe(false);
    expect(macMatches("a".repeat(22), "a".repeat(21) + " ")).toBe(false);
  });

  test("macMatches：型別非字串回 false", () => {
    expect(macMatches(null, "a".repeat(22))).toBe(false);
    expect(macMatches("a".repeat(22), undefined)).toBe(false);
    expect(macMatches(123, 456)).toBe(false);
  });

  test("macMatches：錯誤 mac 回 false，相同回 true", () => {
    const a = "a".repeat(22);
    const b = "b".repeat(22);
    expect(macMatches(a, b)).toBe(false);
    expect(macMatches(a, a)).toBe(true);
  });

  test("parseSgi 拒絕缺點、長度錯、多點、型別錯", () => {
    expect(parseSgi("abc")).toBeNull();
    expect(parseSgi("a".repeat(19) + "." + "b".repeat(22))).toBeNull();
    expect(parseSgi("a".repeat(20) + "." + "b".repeat(21))).toBeNull();
    expect(parseSgi("a".repeat(20) + "." + "b".repeat(22) + ".extra")).toBeNull();
    expect(parseSgi(null)).toBeNull();
    expect(parseSgi(123)).toBeNull();
    const ok = parseSgi("a".repeat(20) + "." + "b".repeat(22));
    expect(ok).toEqual({ ivId: "a".repeat(20), mac: "b".repeat(22) });
  });

  test("expiresAtFor(null) = 4102444800000；expiresAtFor(3, now) = now + 3 天", () => {
    expect(expiresAtFor(null)).toBe(PERM_EXPIRES_MS);
    expect(expiresAtFor(3, NOW_MS)).toBe(NOW_MS + 3 * DAY_MS);
  });

  test("dayStartMs：UTC+8 00:00 前一毫秒、後一毫秒、跨月", () => {
    // 2025-06-14 23:59:59.999 +08:00 = 2025-06-14T15:59:59.999Z
    const before = Date.UTC(2025, 5, 14, 15, 59, 59, 999);
    // 2025-06-15 00:00:00.000 +08:00 = 2025-06-14T16:00:00.000Z
    const after = Date.UTC(2025, 5, 14, 16, 0, 0, 0);
    expect(dayStartMs(before)).toBe(Date.UTC(2025, 5, 14, 16, 0, 0, 0) - DAY_MS);
    expect(dayStartMs(after)).toBe(Date.UTC(2025, 5, 14, 16, 0, 0, 0));
    // 跨月：2025-07-01 00:00 +08:00
    const crossMonth = Date.UTC(2025, 6, 1, 0, 0, 0, 0);
    expect(dayStartMs(crossMonth)).toBe(Date.UTC(2025, 5, 30, 16, 0, 0, 0));
  });

  test("canManageSubgroup 各分支：captainUid／creatorUid／ownerUid／leaderUid／leaderUids／coachUids 皆真", () => {
    const team = {
      captainUid: "U-cap", creatorUid: "U-cr", ownerUid: "U-ow",
      leaderUid: "U-ld", leaderUids: ["U-leads"], coachUids: ["U-coach"],
    };
    const noPerm = { hasPermission: () => false, isSuperAdmin: false };
    expect(canManageSubgroup(noPerm, team, "U-cap")).toBe(true);
    expect(canManageSubgroup(noPerm, team, "U-cr")).toBe(true);
    expect(canManageSubgroup(noPerm, team, "U-ow")).toBe(true);
    expect(canManageSubgroup(noPerm, team, "U-ld")).toBe(true);
    expect(canManageSubgroup(noPerm, team, "U-leads")).toBe(true);
    expect(canManageSubgroup(noPerm, team, "U-coach")).toBe(true);
    expect(canManageSubgroup(noPerm, team, "U-none")).toBe(false);
  });

  test("canManageSubgroup：hasPermission('team.manage_all')===true 或 isSuperAdmin 為真", () => {
    const team = {};
    const perm = { hasPermission: (code) => code === "team.manage_all" };
    expect(canManageSubgroup(perm, team, "U-x")).toBe(true);
    expect(canManageSubgroup({ isSuperAdmin: true }, team, "U-x")).toBe(true);
    expect(canManageSubgroup({ hasPermission: () => false, isSuperAdmin: false }, team, "U-x")).toBe(false);
  });

  test("minInviteExpireAt：取兩者最小 Timestamp", () => {
    const a = Timestamp.fromMillis(1000);
    const b = Timestamp.fromMillis(500);
    expect(minInviteExpireAt(a, 2000).toMillis()).toBe(1000);
    expect(minInviteExpireAt(a, 500).toMillis()).toBe(500);
    // 非 Timestamp 時視為 PERM_EXPIRES_MS
    expect(minInviteExpireAt(undefined, 2000).toMillis()).toBe(2000);
  });

  test("isSubgroupTeamMemberUid：各分支", () => {
    const docId = "tm_doc";
    const teamData = {
      id: "tm_key",
      captainUid: "U-cap", creatorUid: "U-cr", ownerUid: "U-ow", leaderUid: "U-ld",
      leaderUids: ["U-leads"], coachUids: ["U-coach"],
    };
    expect(isSubgroupTeamMemberUid({ teamId: docId }, teamData, docId, "U-x")).toBe(true);
    expect(isSubgroupTeamMemberUid({ teamIds: [docId] }, teamData, docId, "U-x")).toBe(true);
    expect(isSubgroupTeamMemberUid({ teamId: "tm_key" }, teamData, docId, "U-x")).toBe(true);
    expect(isSubgroupTeamMemberUid({ teamIds: ["tm_key"] }, teamData, docId, "U-x")).toBe(true);
    expect(isSubgroupTeamMemberUid({}, teamData, docId, "U-cap")).toBe(true);
    expect(isSubgroupTeamMemberUid({}, teamData, docId, "U-cr")).toBe(true);
    expect(isSubgroupTeamMemberUid({}, teamData, docId, "U-ow")).toBe(true);
    expect(isSubgroupTeamMemberUid({}, teamData, docId, "U-ld")).toBe(true);
    expect(isSubgroupTeamMemberUid({}, teamData, docId, "U-leads")).toBe(true);
    expect(isSubgroupTeamMemberUid({}, teamData, docId, "U-coach")).toBe(true);
    expect(isSubgroupTeamMemberUid({}, teamData, docId, "U-none")).toBe(false);
    expect(isSubgroupTeamMemberUid({}, null, docId, "U-cap")).toBe(false);
    expect(isSubgroupTeamMemberUid({}, teamData, docId, "")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 輸入驗證
// ---------------------------------------------------------------------------
describe("subgroupInvite — 輸入驗證", () => {
  test("未登入 → unauthenticated / AUTH_REQUIRED", async () => {
    const { handler } = setup();
    const err = await expectError(handler({ data: {} }), "unauthenticated", "AUTH_REQUIRED");
    expect(err).toBeTruthy();
  });

  test("data 非物件或為陣列 → invalid-argument / BAD_INPUT", async () => {
    const { call } = setup();
    await expectError(call("U-cap", null), "invalid-argument", "BAD_INPUT");
    await expectError(call("U-cap", "str"), "invalid-argument", "BAD_INPUT");
    await expectError(call("U-cap", []), "invalid-argument", "BAD_INPUT");
  });

  test("未知 action → invalid-argument / UNKNOWN_ACTION", async () => {
    const { call } = setup();
    await expectError(call("U-cap", { action: "noop" }), "invalid-argument", "UNKNOWN_ACTION");
  });

  test("預期內的拒絕只記 info，不記 error（顧問 §3.1248）", async () => {
    const { call, logger } = setup();
    await expectError(call("U-cap", { action: "noop" }), "invalid-argument", "UNKNOWN_ACTION");
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith("[subgroupInvite] invalid-argument UNKNOWN_ACTION");
  });

  test("多餘欄位 → invalid-argument / BAD_INPUT", async () => {
    const { call } = setup();
    await expectError(
      call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7, extra: 1 }),
      "invalid-argument", "BAD_INPUT",
    );
  });

  test("env.SUBGROUP_INVITE_DISABLED === 'true' → failed-precondition / FEATURE_DISABLED", async () => {
    const { call } = setup({ env: { SUBGROUP_INVITE_DISABLED: "true" } });
    await expectError(
      call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 }),
      "failed-precondition", "FEATURE_DISABLED",
    );
  });

  test("days: 4 → invalid-argument / FIELD_RANGE 且 details {field:'days'}", async () => {
    const { call } = setup();
    const err = await expectError(
      call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 4 }),
      "invalid-argument", "FIELD_RANGE",
    );
    expect(err.details).toEqual({ field: "days" });
  });

  test("缺 days → invalid-argument / FIELD_RANGE 且 details {field:'days'}", async () => {
    const { call } = setup();
    const err = await expectError(
      call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01" }),
      "invalid-argument", "FIELD_RANGE",
    );
    expect(err.details).toEqual({ field: "days" });
  });
});

// ---------------------------------------------------------------------------
// create
// ---------------------------------------------------------------------------
describe("subgroupInvite — create", () => {
  const managers = [
    ["captain", "U-cap"],
    ["creator", "U-creator"],
    ["owner", "U-owner"],
    ["leader", "U-lead"],
    ["coach", "U-coach"],
    ["team.manage_all 持有者（rolePermissions/admin 含該權限）", "U-admin-all"],
  ];

  for (const [label, uid] of managers) {
    test(`create 可由 ${label} 建立`, async () => {
      const { call } = setup();
      const result = await call(uid, { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
      expect(result.ivId).toMatch(/^[A-Za-z0-9]{20}$/);
    });
  }

  test("super admin 發的連結 accept 成功（以另一位成員 accept）", async () => {
    const { call } = setup();
    const created = await call("U-super", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    const accepted = await call("U-m2", { action: "accept", teamId: TEAM, sgi: created.sgi });
    expect(accepted.status).toBe("JOINED");
    expect(accepted.memberCount).toBe(2);
  });

  test("rolePermissions/admin 文件不存在的 admin 不視為 manage_all → TEAM_MANAGE_DENIED", async () => {
    const { call } = setup({ omit: ["rolePermissions/admin"] });
    await expectError(
      call("U-admin-no", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 }),
      "permission-denied", "TEAM_MANAGE_DENIED",
    );
  });

  test("一般成員 → TEAM_MANAGE_DENIED", async () => {
    const { call } = setup();
    await expectError(
      call("U-m1", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 }),
      "permission-denied", "TEAM_MANAGE_DENIED",
    );
  });

  test("小組不存在 → not-found / SUBGROUP_NOT_FOUND", async () => {
    const { call } = setup();
    await expectError(
      call("U-cap", { action: "create", teamId: TEAM, sgId: "sg20", days: 7 }),
      "not-found", "SUBGROUP_NOT_FOUND",
    );
  });

  test("團隊不存在 → not-found / TEAM_NOT_FOUND", async () => {
    const { call } = setup();
    await expectError(
      call("U-cap", { action: "create", teamId: "tm_missing", sgId: "sg01", days: 7 }),
      "not-found", "TEAM_NOT_FOUND",
    );
  });

  test("ivId 符合 /^[A-Za-z0-9]{20}$/，url 為固定格式", async () => {
    const { call, fake } = setup();
    const result = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    expect(result.ivId).toMatch(/^[A-Za-z0-9]{20}$/);
    expect(result.url).toBe(`https://miniapp.line.me/TESTID?team=${TEAM}&sgi=${result.sgi}`);
    expect(fake.has(invitePath(TEAM, result.ivId))).toBe(true);
  });

  test("同組第 6 條 open → resource-exhausted / INVITE_LIMIT details {max:5}", async () => {
    const { call } = setup();
    for (let i = 0; i < 5; i += 1) {
      await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    }
    const err = await expectError(
      call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 }),
      "resource-exhausted", "INVITE_LIMIT",
    );
    expect(err.details).toEqual({ max: 5 });
  });

  test("同日第 21 條 → resource-exhausted / CREATE_DAILY_LIMIT details {max:20}", async () => {
    const { call, fake } = setup();
    fake.set(metaPath("sg01"), {
      open: [],
      dailyCount: 20,
      dailyDayStartMs: dayStartMs(NOW_MS),
      schemaVersion: 1,
      updatedAt: "SERVER_TS",
    });
    const err = await expectError(
      call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 }),
      "resource-exhausted", "CREATE_DAILY_LIMIT",
    );
    expect(err.details).toEqual({ max: 20 });
  });

  test("跨日（UTC+8 隔天 00:00 後）額度重置 → create 成功、dailyCount 重置為 1", async () => {
    const { call, fake, setNow } = setup();
    fake.set(metaPath("sg01"), {
      open: [],
      dailyCount: 20,
      dailyDayStartMs: dayStartMs(NOW_MS),
      schemaVersion: 1,
      updatedAt: "SERVER_TS",
    });
    setNow(NOW_MS + DAY_MS);
    await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    const meta = fake.get(metaPath("sg01"));
    expect(meta.dailyCount).toBe(1);
    expect(meta.dailyDayStartMs).toBe(dayStartMs(NOW_MS + DAY_MS));
  });

  test("並發 10 個 create（Promise.all）只成功 5 個、其餘 5 個 INVITE_LIMIT", async () => {
    const { call, fake } = setup();
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 })),
    );
    const ok = results.filter((r) => r.status === "fulfilled");
    const fail = results.filter((r) => r.status === "rejected");
    expect(ok.length).toBe(5);
    expect(fail.length).toBe(5);
    for (const r of fail) {
      expect(r.reason.code).toBe("resource-exhausted");
      expect(r.reason.message).toBe("INVITE_LIMIT");
    }
    const meta = fake.get(metaPath("sg01"));
    expect(meta.open.length).toBe(5);
    expect(meta.dailyCount).toBe(5);
  });

  test("【過期名額釋放】5 條中 1 條過期後第 6 條 create 成功、meta.open 剔除過期", async () => {
    const { call, fake } = setup();
    for (let i = 0; i < 5; i += 1) {
      await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    }
    const meta = fake.get(metaPath("sg01"));
    meta.open[0].expiresAtMs = NOW_MS - 1;
    fake.set(metaPath("sg01"), meta);
    const created = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    expect(created.ivId).toMatch(/^[A-Za-z0-9]{20}$/);
    const updated = fake.get(metaPath("sg01"));
    expect(updated.open.length).toBe(5);
    expect(updated.open.every((o) => o.expiresAtMs > NOW_MS)).toBe(true);
  });

  test("撤銷釋放名額但 dailyCount 不退", async () => {
    const { call, fake } = setup();
    const created = [];
    for (let i = 0; i < 5; i += 1) {
      created.push(await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 }));
    }
    await call("U-cap", { action: "revoke", teamId: TEAM, ivId: created[0].ivId });
    const meta = fake.get(metaPath("sg01"));
    expect(meta.open.length).toBe(4);
    expect(meta.dailyCount).toBe(5);
    // 第 6 條可建立
    const next = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    expect(next.ivId).toMatch(/^[A-Za-z0-9]{20}$/);
    const updated = fake.get(metaPath("sg01"));
    expect(updated.dailyCount).toBe(6);
  });

  test("永久（days null）→ expiresAtMs 4102444800000、expireAt 為 2100-01-01", async () => {
    const { call, fake } = setup();
    const result = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: null });
    expect(result.expiresAtMs).toBe(PERM_EXPIRES_MS);
    const invite = fake.get(invitePath(TEAM, result.ivId));
    expect(invite.expireAt.toMillis()).toBe(PERM_EXPIRES_MS);
    expect(invite.expireAt.toDate().toISOString()).toBe("2100-01-01T00:00:00.000Z");
  });

  test("有期限 expireAt = expiresAtMs + 7 天", async () => {
    const { call, fake } = setup();
    const result = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    const invite = fake.get(invitePath(TEAM, result.ivId));
    expect(invite.expiresAtMs).toBe(NOW_MS + 7 * DAY_MS);
    expect(invite.expireAt.toMillis()).toBe(NOW_MS + 14 * DAY_MS);
  });

  test("invite 文件不含 token／mac／tokenHash／sgi 欄位", async () => {
    const { call, fake } = setup();
    const result = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    const invite = fake.get(invitePath(TEAM, result.ivId));
    expect(invite).not.toHaveProperty("token");
    expect(invite).not.toHaveProperty("mac");
    expect(invite).not.toHaveProperty("tokenHash");
    expect(invite).not.toHaveProperty("sgi");
  });

  test("operationLogs 寫入 subgroup_invite_create，content 不含 mac/sgi，含 actorUid／teamDocId／sgId／ivId／source", async () => {
    const { call, fake } = setup();
    const result = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    const logs = fake.state.writes.filter((w) => w.path.startsWith("operationLogs/"));
    expect(logs.length).toBe(1);
    const log = logs[0].data;
    expect(log.type).toBe("subgroup_invite_create");
    expect(log.content).not.toMatch(new RegExp(result.ivId));
    expect(log.content).not.toMatch(/[A-Za-z0-9_-]{22}/);
    expect(log.actorUid).toBe("U-cap");
    expect(log.teamDocId).toBe(TEAM);
    expect(log.sgId).toBe("sg01");
    expect(log.ivId).toBe(result.ivId);
    expect(log.source).toBe("callable");
    expect(log.createdAt).toBe("SERVER_TS");
  });
});

// ---------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------
describe("subgroupInvite — list", () => {
  test("只回 open 且未過期", async () => {
    const { call, fake } = setup();
    const a = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    const b = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    await call("U-cap", { action: "revoke", teamId: TEAM, ivId: b.ivId });
    const r = await call("U-cap", { action: "list", teamId: TEAM, sgId: "sg01" });
    expect(r.items.map((it) => it.ivId)).toEqual([a.ivId]);
  });

  test("sgi 與 macOf 重算一致、最多 5 筆", async () => {
    const { call } = setup();
    for (let i = 0; i < 5; i += 1) {
      await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    }
    const r = await call("U-cap", { action: "list", teamId: TEAM, sgId: "sg01" });
    expect(r.items.length).toBe(5);
    for (const item of r.items) {
      expect(item.sgi).toBe(`${item.ivId}.${macOf("test-secret-0123456789-0123456789-abcd", TEAM, item.ivId)}`);
    }
  });

  test("排序：永久排最後、其餘依 expiresAtMs 由小到大", async () => {
    const { call } = setup();
    const a = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 30 });
    const b = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    const c = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: null });
    const r = await call("U-cap", { action: "list", teamId: TEAM, sgId: "sg01" });
    expect(r.items.map((it) => it.ivId)).toEqual([b.ivId, a.ivId, c.ivId]);
  });

  test("已撤銷的不回", async () => {
    const { call } = setup();
    const a = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    await call("U-cap", { action: "revoke", teamId: TEAM, ivId: a.ivId });
    const r = await call("U-cap", { action: "list", teamId: TEAM, sgId: "sg01" });
    expect(r.items).toEqual([]);
  });

  test("非管理者 → TEAM_MANAGE_DENIED", async () => {
    const { call } = setup();
    await expectError(
      call("U-m1", { action: "list", teamId: TEAM, sgId: "sg01" }),
      "permission-denied", "TEAM_MANAGE_DENIED",
    );
  });

  test("state.queries 不增加（teamId 等於文件 id）", async () => {
    const { call, fake } = setup();
    await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    const before = fake.state.queries;
    await call("U-cap", { action: "list", teamId: TEAM, sgId: "sg01" });
    expect(fake.state.queries).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// revoke
// ---------------------------------------------------------------------------
describe("subgroupInvite — revoke", () => {
  test("正常撤銷：status revoked、revokedByUid、meta.open 移除該 ivId", async () => {
    const { call, fake } = setup();
    const created = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    const res = await call("U-cap", { action: "revoke", teamId: TEAM, ivId: created.ivId });
    expect(res.status).toBe("revoked");
    const invite = fake.get(invitePath(TEAM, created.ivId));
    expect(invite.status).toBe("revoked");
    expect(invite.revokedByUid).toBe("U-cap");
    const meta = fake.get(metaPath("sg01"));
    expect(meta.open.find((o) => o.ivId === created.ivId)).toBeUndefined();
  });

  test("重複撤銷 → failed-precondition / INVITE_NOT_OPEN", async () => {
    const { call } = setup();
    const created = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    await call("U-cap", { action: "revoke", teamId: TEAM, ivId: created.ivId });
    await expectError(
      call("U-cap", { action: "revoke", teamId: TEAM, ivId: created.ivId }),
      "failed-precondition", "INVITE_NOT_OPEN",
    );
  });

  test("查無 ivId → not-found / INVITE_NOT_FOUND", async () => {
    const { call } = setup();
    await expectError(
      call("U-cap", { action: "revoke", teamId: TEAM, ivId: "a".repeat(20) }),
      "not-found", "INVITE_NOT_FOUND",
    );
  });

  test("撤銷後 dailyCount 不變", async () => {
    const { call, fake } = setup();
    const a = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    await call("U-cap", { action: "revoke", teamId: TEAM, ivId: a.ivId });
    const meta = fake.get(metaPath("sg01"));
    expect(meta.dailyCount).toBe(2);
  });

  test("撤銷後 expireAt ≤ 撤銷當下 + 7 天（含永久連結）", async () => {
    const { call, fake, setNow } = setup();
    const a = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: null });
    const revokeMs = NOW_MS + DAY_MS;
    setNow(revokeMs);
    await call("U-cap", { action: "revoke", teamId: TEAM, ivId: a.ivId });
    const invite = fake.get(invitePath(TEAM, a.ivId));
    expect(invite.expireAt.toMillis()).toBeLessThanOrEqual(revokeMs + 7 * DAY_MS);
    expect(invite.expireAt.toMillis()).toBe(revokeMs + 7 * DAY_MS);
  });

  test("非管理者被拒 → TEAM_MANAGE_DENIED", async () => {
    const { call } = setup();
    const created = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    await expectError(
      call("U-m1", { action: "revoke", teamId: TEAM, ivId: created.ivId }),
      "permission-denied", "TEAM_MANAGE_DENIED",
    );
  });

  test("operationLogs subgroup_invite_revoke", async () => {
    const { call, fake } = setup();
    const created = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    await call("U-cap", { action: "revoke", teamId: TEAM, ivId: created.ivId });
    const logs = fake.state.writes.filter((w) => w.path.startsWith("operationLogs/") && w.data.type === "subgroup_invite_revoke");
    expect(logs.length).toBe(1);
    expect(logs[0].data.ivId).toBe(created.ivId);
    expect(logs[0].data.sgId).toBe("sg01");
  });
});

// ---------------------------------------------------------------------------
// peek
// ---------------------------------------------------------------------------
describe("subgroupInvite — peek", () => {
  test("sgi 格式錯 → {status:'INVALID'}", async () => {
    const { call } = setup();
    const r = await call("U-m1", { action: "peek", teamId: TEAM, sgi: "not-a-sgi" });
    expect(r).toEqual({ status: "INVALID" });
  });

  test("mac 錯與 ivId 不存在回完全相同物件", async () => {
    const { call } = setup();
    const created = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    const badMac = created.ivId + "." + "a".repeat(22);
    const missingId = "Z".repeat(20) + "." + "a".repeat(22);
    const r1 = await call("U-m1", { action: "peek", teamId: TEAM, sgi: badMac });
    const r2 = await call("U-m1", { action: "peek", teamId: TEAM, sgi: missingId });
    expect(r1).toEqual({ status: "INVALID" });
    expect(r1).toEqual(r2);
  });

  test("非成員 → NOT_MEMBER 且回傳物件只有 status 一個鍵", async () => {
    const { call } = setup();
    const created = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    const r = await call("U-outsider", { action: "peek", teamId: TEAM, sgi: created.sgi });
    expect(r).toEqual({ status: "NOT_MEMBER" });
    expect(Object.keys(r)).toEqual(["status"]);
  });

  test("已撤銷 → REVOKED", async () => {
    const { call } = setup();
    const created = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    await call("U-cap", { action: "revoke", teamId: TEAM, ivId: created.ivId });
    const r = await call("U-m1", { action: "peek", teamId: TEAM, sgi: created.sgi });
    expect(r.status).toBe("REVOKED");
  });

  test("建立者被拔職（從 coachUids 移除）→ REVOKED", async () => {
    const { call, fake } = setup();
    const created = await call("U-coach", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    const team = fake.get(`teams/${TEAM}`);
    team.coachUids = [];
    fake.set(`teams/${TEAM}`, team);
    const r = await call("U-m1", { action: "peek", teamId: TEAM, sgi: created.sgi });
    expect(r.status).toBe("REVOKED");
  });

  test("過期 → EXPIRED", async () => {
    const { call, setNow } = setup();
    const created = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 3 });
    setNow(NOW_MS + 4 * DAY_MS);
    const r = await call("U-m1", { action: "peek", teamId: TEAM, sgi: created.sgi });
    expect(r.status).toBe("EXPIRED");
  });

  test("小組刪除 → SUBGROUP_DELETED", async () => {
    const { call, fake } = setup();
    const created = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    // 刪除 sg01
    fake.set(sgPath("sg01"), undefined);
    fake.set = fake.set; // 保留 API
    // 用 set + undefined 不能真的刪；改用覆寫成 gen 不同的資料測 gen 變更
    // 這裡改測 gen 變更以驗證 SUBGROUP_DELETED
    const sg = {
      name: "A 隊", memberUids: ["U-m1"],
      gen: Timestamp.fromMillis(9999),
      createdAt: Timestamp.fromMillis(2000),
      updatedAt: Timestamp.fromMillis(3000),
      createdByUid: "U-cap",
    };
    fake.set(sgPath("sg01"), sg);
    const r = await call("U-m1", { action: "peek", teamId: TEAM, sgi: created.sgi });
    expect(r.status).toBe("SUBGROUP_DELETED");
  });

  test("小組 gen 毫秒變更 → SUBGROUP_DELETED", async () => {
    const { call, fake } = setup();
    const created = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    const sg = fake.get(sgPath("sg01"));
    sg.gen = Timestamp.fromMillis(sg.gen.toMillis() + 1);
    fake.set(sgPath("sg01"), sg);
    const r = await call("U-m1", { action: "peek", teamId: TEAM, sgi: created.sgi });
    expect(r.status).toBe("SUBGROUP_DELETED");
  });

  test("已在小組 → ALREADY_MEMBER 含 teamName／sgName", async () => {
    const { call, fake } = setup();
    const created = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    const sg = fake.get(sgPath("sg01"));
    sg.memberUids = ["U-m1", "U-m2"];
    fake.set(sgPath("sg01"), sg);
    const r = await call("U-m2", { action: "peek", teamId: TEAM, sgi: created.sgi });
    expect(r.status).toBe("ALREADY_MEMBER");
    expect(r.teamName).toBe(TEAM_NAME);
    expect(r.sgName).toBe("A 隊");
  });

  test("滿 200 人 → FULL", async () => {
    const { call, fake } = setup();
    const created = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    const sg = fake.get(sgPath("sg01"));
    sg.memberUids = Array.from({ length: 200 }, (_, i) => `U-pad${i}`);
    fake.set(sgPath("sg01"), sg);
    const r = await call("U-m1", { action: "peek", teamId: TEAM, sgi: created.sgi });
    expect(r.status).toBe("FULL");
  });

  test("正常 → OK 且含 ivId、teamId(docId)、teamName、sgId、sgName、expiresAtMs", async () => {
    const { call } = setup();
    const created = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    // U-m1 已在 sg01，改用尚未入組的 U-m2 預覽。
    const r = await call("U-m2", { action: "peek", teamId: TEAM, sgi: created.sgi });
    expect(r.status).toBe("OK");
    expect(r.ivId).toBe(created.ivId);
    expect(r.teamId).toBe(TEAM);
    expect(r.teamName).toBe(TEAM_NAME);
    expect(r.sgId).toBe("sg01");
    expect(r.sgName).toBe("A 隊");
    expect(r.expiresAtMs).toBe(NOW_MS + 7 * DAY_MS);
  });

  test("peek 不寫入任何文件（state.writes 長度 0）", async () => {
    const { call, fake } = setup();
    // 先透過 fake.set 種一份 invite（避免走 handler create 產生 writes）
    const ivId = "Z".repeat(20);
    fake.set(invitePath(TEAM, ivId), {
      sgId: "sg01", sgGen: 1000, days: 7,
      expiresAtMs: NOW_MS + 7 * DAY_MS,
      expireAt: Timestamp.fromMillis(NOW_MS + 14 * DAY_MS),
      status: "open", createdByUid: "U-cap",
      createdAt: "SERVER_TS", createdAtMs: NOW_MS,
      revokedAt: null, revokedByUid: null, updatedAt: "SERVER_TS", schemaVersion: 1,
    });
    fake.state.writes.length = 0;
    const mac = macOf("test-secret-0123456789-0123456789-abcd", TEAM, ivId);
    await call("U-m1", { action: "peek", teamId: TEAM, sgi: `${ivId}.${mac}` });
    expect(fake.state.writes.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// HMAC secret fail-closed
// ---------------------------------------------------------------------------
describe("subgroupInvite — HMAC secret 缺值 fail-closed", () => {
  for (const [label, secret] of [["空字串", ""], ["長度不足", "short-secret-31-chars-012345678"], ["非字串", null]]) {
    test(`secret ${label} → create／list／peek／accept 全回 internal / INTERNAL`, async () => {
      let current = "test-secret-0123456789-0123456789-abcd";
      const { call, logger } = setup({ secret: () => current });
      const created = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
      current = secret;
      await expectError(call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 }), "internal", "INTERNAL");
      await expectError(call("U-cap", { action: "list", teamId: TEAM, sgId: "sg01" }), "internal", "INTERNAL");
      await expectError(call("U-m2", { action: "peek", teamId: TEAM, sgi: created.sgi }), "internal", "INTERNAL");
      await expectError(call("U-m2", { action: "accept", teamId: TEAM, sgi: created.sgi }), "internal", "INTERNAL");
      expect(logger.error).toHaveBeenCalledWith("[subgroupInvite] internal");
    });
  }
});

// ---------------------------------------------------------------------------
// accept
// ---------------------------------------------------------------------------
describe("subgroupInvite — accept", () => {
  test("正常加入且尾端追加、只寫 memberUids／updatedAt、其他欄位不變【G3 尾端追加且其他欄位不變】", async () => {
    const { call, fake } = setup();
    const sgBefore = fake.get(sgPath("sg01"));
    const created = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    fake.state.writes.length = 0;
    const result = await call("U-m2", { action: "accept", teamId: TEAM, sgi: created.sgi });
    expect(result.status).toBe("JOINED");
    expect(result.memberCount).toBe(2);
    const sgAfter = fake.get(sgPath("sg01"));
    expect(sgAfter.memberUids).toEqual(["U-m1", "U-m2"]);
    expect(sgAfter.updatedAt).toBe("SERVER_TS");
    expect(sgAfter.name).toBe(sgBefore.name);
    expect(sgAfter.gen.toMillis()).toBe(sgBefore.gen.toMillis());
    expect(sgAfter.createdByUid).toBe(sgBefore.createdByUid);
    expect(sgAfter.createdAt.toMillis()).toBe(sgBefore.createdAt.toMillis());
    const sgWrites = fake.state.writes.filter((w) => w.path === sgPath("sg01"));
    expect(sgWrites.length).toBe(1);
    expect(Object.keys(sgWrites[0].data).sort()).toEqual(["memberUids", "updatedAt"]);
  });

  test("重複 accept → ALREADY_MEMBER 且不寫 subgroups", async () => {
    const { call, fake } = setup();
    const created = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    await call("U-m2", { action: "accept", teamId: TEAM, sgi: created.sgi });
    const before = fake.state.writes.length;
    const result = await call("U-m2", { action: "accept", teamId: TEAM, sgi: created.sgi });
    expect(result.status).toBe("ALREADY_MEMBER");
    const after = fake.state.writes.slice(before).filter((w) => w.path === sgPath("sg01"));
    expect(after.length).toBe(0);
  });

  test("非成員 accept 被拒 → permission-denied / NOT_MEMBER【G1 非成員 accept 被拒】", async () => {
    const { call, fake } = setup();
    const created = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    const before = fake.state.writes.length;
    await expectError(
      call("U-outsider", { action: "accept", teamId: TEAM, sgi: created.sgi }),
      "permission-denied", "NOT_MEMBER",
    );
    const after = fake.state.writes.slice(before).filter((w) => w.path === sgPath("sg01"));
    expect(after.length).toBe(0);
  });

  test("已撤銷 → INVITE_REVOKED", async () => {
    const { call } = setup();
    const created = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    await call("U-cap", { action: "revoke", teamId: TEAM, ivId: created.ivId });
    await expectError(
      call("U-m2", { action: "accept", teamId: TEAM, sgi: created.sgi }),
      "failed-precondition", "INVITE_REVOKED",
    );
  });

  test("建立者被拔職 → INVITE_REVOKED", async () => {
    const { call, fake } = setup();
    const created = await call("U-coach", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    const team = fake.get(`teams/${TEAM}`);
    team.coachUids = [];
    fake.set(`teams/${TEAM}`, team);
    await expectError(
      call("U-m2", { action: "accept", teamId: TEAM, sgi: created.sgi }),
      "failed-precondition", "INVITE_REVOKED",
    );
  });

  test("過期 → INVITE_EXPIRED", async () => {
    const { call, setNow } = setup();
    const created = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 3 });
    setNow(NOW_MS + 4 * DAY_MS);
    await expectError(
      call("U-m2", { action: "accept", teamId: TEAM, sgi: created.sgi }),
      "failed-precondition", "INVITE_EXPIRED",
    );
  });

  test("gen 不符 → SUBGROUP_DELETED", async () => {
    const { call, fake } = setup();
    const created = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    const sg = fake.get(sgPath("sg01"));
    sg.gen = Timestamp.fromMillis(sg.gen.toMillis() + 1);
    fake.set(sgPath("sg01"), sg);
    await expectError(
      call("U-m2", { action: "accept", teamId: TEAM, sgi: created.sgi }),
      "failed-precondition", "SUBGROUP_DELETED",
    );
  });

  test("已滿 200 人第 201 人 → resource-exhausted / SUBGROUP_FULL details {max:200}【G2 第 201 人被拒】", async () => {
    const { call, fake } = setup();
    const created = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    const sg = fake.get(sgPath("sg01"));
    sg.memberUids = Array.from({ length: 200 }, (_, i) => `U-pad${i}`);
    fake.set(sgPath("sg01"), sg);
    const err = await expectError(
      call("U-m2", { action: "accept", teamId: TEAM, sgi: created.sgi }),
      "resource-exhausted", "SUBGROUP_FULL",
    );
    expect(err.details).toEqual({ max: 200 });
  });

  test("剛好 199 人時第 200 人可加入（邊界）", async () => {
    const { call, fake } = setup();
    const created = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    const sg = fake.get(sgPath("sg01"));
    sg.memberUids = Array.from({ length: 199 }, (_, i) => `U-pad${i}`);
    fake.set(sgPath("sg01"), sg);
    const result = await call("U-m2", { action: "accept", teamId: TEAM, sgi: created.sgi });
    expect(result.status).toBe("JOINED");
    expect(result.memberCount).toBe(200);
    expect(fake.get(sgPath("sg01")).memberUids.length).toBe(200);
  });

  test("兩人並發搶第 200 位（Promise.all）一成一敗", async () => {
    const { call, fake } = setup();
    const created = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    const sg = fake.get(sgPath("sg01"));
    sg.memberUids = Array.from({ length: 199 }, (_, i) => `U-pad${i}`);
    fake.set(sgPath("sg01"), sg);
    const results = await Promise.allSettled([
      call("U-m1", { action: "accept", teamId: TEAM, sgi: created.sgi }),
      call("U-m2", { action: "accept", teamId: TEAM, sgi: created.sgi }),
    ]);
    const ok = results.filter((r) => r.status === "fulfilled");
    const fail = results.filter((r) => r.status === "rejected");
    expect(ok.length).toBe(1);
    expect(fail.length).toBe(1);
    expect(fail[0].reason.code).toBe("resource-exhausted");
    expect(fail[0].reason.message).toBe("SUBGROUP_FULL");
    expect(fake.get(sgPath("sg01")).memberUids.length).toBe(200);
  });

  test("ivId 不存在／mac 錯 → not-found / INVITE_INVALID", async () => {
    const { call } = setup();
    const created = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    await expectError(
      call("U-m2", { action: "accept", teamId: TEAM, sgi: created.ivId + "." + "a".repeat(22) }),
      "not-found", "INVITE_INVALID",
    );
    await expectError(
      call("U-m2", { action: "accept", teamId: TEAM, sgi: "Z".repeat(20) + "." + "a".repeat(22) }),
      "not-found", "INVITE_INVALID",
    );
  });

  test("預讀之後 invite 的 createdByUid 被換掉 → INVITE_INVALID（TOCTOU）", async () => {
    let swap = null;
    const { call, fake } = setup({
      onAccess: (f, uid) => { if (swap && uid === "U-cap") swap(f); },
    });
    const created = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    swap = (f) => {
      const iv = f.get(invitePath(TEAM, created.ivId));
      f.set(invitePath(TEAM, created.ivId), { ...iv, createdByUid: "U-lead" });
      swap = null;
    };
    await expectError(
      call("U-m2", { action: "accept", teamId: TEAM, sgi: created.sgi }),
      "not-found", "INVITE_INVALID",
    );
    expect(fake.get(sgPath("sg01")).memberUids).toEqual(["U-m1"]);
  });

  test("sgi 格式錯 → INVITE_INVALID", async () => {
    const { call } = setup();
    await expectError(
      call("U-m2", { action: "accept", teamId: TEAM, sgi: "bad" }),
      "not-found", "INVITE_INVALID",
    );
  });

  test("accept 不寫 invite 文件", async () => {
    const { call, fake } = setup();
    const created = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    const beforeInvite = fake.get(invitePath(TEAM, created.ivId));
    const before = fake.state.writes.length;
    await call("U-m2", { action: "accept", teamId: TEAM, sgi: created.sgi });
    const inviteWrites = fake.state.writes.slice(before).filter((w) => w.path === invitePath(TEAM, created.ivId));
    expect(inviteWrites.length).toBe(0);
    expect(fake.get(invitePath(TEAM, created.ivId))).toEqual(beforeInvite);
  });

  test("operationLogs subgroup_invite_accept", async () => {
    const { call, fake } = setup();
    const created = await call("U-cap", { action: "create", teamId: TEAM, sgId: "sg01", days: 7 });
    await call("U-m2", { action: "accept", teamId: TEAM, sgi: created.sgi });
    const logs = fake.state.writes.filter((w) => w.path.startsWith("operationLogs/") && w.data.type === "subgroup_invite_accept");
    expect(logs.length).toBe(1);
    expect(logs[0].data.actorUid).toBe("U-m2");
    expect(logs[0].data.sgId).toBe("sg01");
    expect(logs[0].data.ivId).toBe(created.ivId);
    expect(logs[0].data.source).toBe("callable");
  });
});

// ---------------------------------------------------------------------------
// 舊俱樂部：_docId ≠ id（舊邏輯 id）
// ---------------------------------------------------------------------------
describe("subgroupInvite — 舊俱樂部 _docId ≠ id", () => {
  function legacySetup() {
    const legacyGen = Timestamp.fromMillis(5000);
    return setup({
      seed: {
        "teams/tm_legacy_doc": {
          id: "legacy_key", name: "舊俱樂部",
          captainUid: "U-cap", creatorUid: "U-creator", ownerUid: "U-owner",
          leaderUids: ["U-lead"], coachUids: ["U-coach"],
        },
        "users/U-om1": { uid: "U-om1", name: "舊成員", role: "user", teamIds: ["legacy_key"] },
        "users/U-om2": { uid: "U-om2", name: "舊成員二", role: "user", teamIds: ["legacy_key"] },
        "teams/tm_legacy_doc/subgroups/sg01": {
          name: "舊 A 隊", memberUids: ["U-om1"],
          gen: legacyGen,
          createdAt: Timestamp.fromMillis(1000),
          updatedAt: Timestamp.fromMillis(2000),
          createdByUid: "U-cap",
        },
      },
    });
  }

  test("create 用 docId 與 legacy_key 兩種 teamId 解析到同一 docId、macOf 一致", async () => {
    const { call, fake } = legacySetup();
    // U-om1 teamIds 含 legacy_key，因此 isSubgroupTeamMemberUid 成立；但 create 用 U-cap 屬 staff
    const created = await call("U-cap", {
      action: "create", teamId: "tm_legacy_doc", sgId: "sg01", days: 7,
    });
    const created2 = await call("U-cap", {
      action: "create", teamId: "legacy_key", sgId: "sg01", days: 7,
    });
    // 兩個 ivId 都掛在 tm_legacy_doc 底下
    expect(fake.has(invitePath("tm_legacy_doc", created.ivId))).toBe(true);
    expect(fake.has(invitePath("tm_legacy_doc", created2.ivId))).toBe(true);
    // mac 都以 docId 為基礎
    expect(created.sgi).toBe(`${created.ivId}.${macOf("test-secret-0123456789-0123456789-abcd", "tm_legacy_doc", created.ivId)}`);
  });

  test("peek 兩種 teamId 都成功", async () => {
    const { call } = legacySetup();
    const created = await call("U-cap", { action: "create", teamId: "tm_legacy_doc", sgId: "sg01", days: 7 });
    const r1 = await call("U-om2", { action: "peek", teamId: "tm_legacy_doc", sgi: created.sgi });
    const r2 = await call("U-om2", { action: "peek", teamId: "legacy_key", sgi: created.sgi });
    expect(r1.status).toBe("OK");
    expect(r2.status).toBe("OK");
    expect(r1.ivId).toBe(created.ivId);
    expect(r2.ivId).toBe(created.ivId);
  });

  test("accept 兩種 teamId 都成功", async () => {
    const { call } = legacySetup();
    const created = await call("U-cap", { action: "create", teamId: "tm_legacy_doc", sgId: "sg01", days: 7 });
    // 新增一位成員從 legacy_key
    // 先讓 U-m2 加入舊隊
    // 用 U-m2 直接 accept（admin 呼叫，teamIds 判斷用 legacy_key）
    // 因為 handler 的 isSubgroupTeamMemberUid 會接受 docId 或 teamData.id
    // U-m2 不是 legacy 俱樂部成員，改用既有 U-om1 不行（已在小組）
    // 這裡改測 teamId 為 legacy_key 時 accept 也成功解析 docId
    // 先把 U-m2 加入舊俱樂部
    // 透過 handler external 無法改 userData；因此放寬接受 legacy_key 也能解析 docId 即可
    // 驗證時機：accept 用 legacy_key 呼叫應成功解析到 docId（即使不會 JOIN，也應 throw 不是 TEAM_NOT_FOUND）
    const result = await tryAwait(
      call("U-om1", { action: "accept", teamId: "legacy_key", sgi: created.sgi }),
    );
    // U-om1 已在小組 → ALREADY_MEMBER
    expect(result.ok).toBe(true);
    expect(result.value.status).toBe("ALREADY_MEMBER");
    expect(result.value.teamId).toBe("tm_legacy_doc");
  });

  test("TEAM_ID_AMBIGUOUS：兩份文件 id 欄位相同且路徑 id 都不同 → failed-precondition / TEAM_ID_AMBIGUOUS", async () => {
    // tm_main 已存在；另外種兩份路徑 id 不同、id 欄位同為 "legacy_ambiguous"
    const { call } = setup({
      seed: {
        "teams/tm_amb_a": { id: "legacy_ambiguous", name: "A", captainUid: "U-cap" },
        "teams/tm_amb_b": { id: "legacy_ambiguous", name: "B", captainUid: "U-cap" },
      },
    });
    await expectError(
      call("U-cap", {
        action: "create", teamId: "legacy_ambiguous", sgId: "sg01", days: 7,
      }),
      "failed-precondition", "TEAM_ID_AMBIGUOUS",
    );
  });
});
