"use strict";

/** 權限設定儲存與限時授權到期：從 functions/index.js 的正式匯出跑，資料庫為記憶體假庫。 */

const { createFakeFirestore, loadFunctionsIndex, FakeTimestamp } = require("./registration-callable-harness");

const { exports: fns, harness } = loadFunctionsIndex();
const ADMIN = "U" + "a".repeat(32);
const MEMBER = "U" + "b".repeat(32);
const DAY = 86400000;
let fake;
let seq = 0;

const COACH = ["event.scan", "team.view_old", "event.view_registrations"];
const USER_CAPS = ["user.activity.basic_create", "user.activity.team_create"];

function seed(extra = {}) {
  fake = createFakeFirestore({
    [`users/${ADMIN}`]: { uid: ADMIN, role: "super_admin", displayName: "總管" },
    [`users/${MEMBER}`]: { uid: MEMBER, role: "coach", displayName: "小明" },
    "rolePermissions/coach": { permissions: COACH, defaultPermissions: ["event.scan"], catalogVersion: "v0" },
    "rolePermissions/admin": { permissions: ["event.scan"], defaultPermissions: [], catalogVersion: "v0" },
    "roleActivityCapabilities/user": { capabilities: USER_CAPS, catalogVersion: "c0", updatedBy: "legacy" },
    ...extra,
  });
  harness.current = fake;
  harness.logs.length = 0;
}
beforeEach(() => seed());

const requestId = () => { seq += 1; return `req_${String(seq).padStart(16, "0")}`; };
const call = (data, uid = ADMIN) => fns.savePermissionConfig({ auth: uid ? { uid, token: {} } : null, data });
const viewRole = (role) => {
  const doc = fake.get(role === "user" ? "roleActivityCapabilities/user" : `rolePermissions/${role}`) || {};
  const list = role === "user" ? doc.capabilities : doc.permissions;
  const base = role === "user" ? doc.defaultCapabilities : doc.defaultPermissions;
  return {
    codes: list ?? null,
    disabledCodes: doc.disabledCodes === undefined || Array.isArray(doc.disabledCodes) ? doc.disabledCodes || [] : "invalid",
    baseline: base ?? null,
    baselineDisabledCodes: doc.defaultDisabledCodes || [],
  };
};
const saveRoles = (changes, extra = {}) => call({
  action: "saveRoles", requestId: requestId(),
  changes: changes.map((change) => ({ before: viewRole(change.role), ...change })), ...extra,
});
const viewGrant = () => {
  const grant = fake.get(`userPermissionGrants/${MEMBER}`);
  const items = fake.get(`userPermissionGrantExpiry/${MEMBER}`)?.items || {};
  return {
    codes: grant ? grant.permissions : null,
    enabled: grant?.enabled !== false,
    expiry: Object.fromEntries(Object.entries(items).map(([code, ts]) => [code, ts.toMillis()])),
  };
};
const saveGrant = (patch) => call({ action: "saveGrant", requestId: requestId(), uid: MEMBER, before: viewGrant(), ...patch });
const entries = () => fake.list(`userPermissionGrantAudit/${MEMBER}/entries`).map((id) => ({ id, ...fake.get(`userPermissionGrantAudit/${MEMBER}/entries/${id}`) }));
const fails = (promise, code, message) => expect(promise).rejects.toMatchObject({ code, message });
const auditCount = () => fake.paths().filter((p) => p.includes("/auditEntries/")).length;

describe("誰可以儲存", () => {
  test("沒登入、一般層級、管理員都擋下，且沒有任何寫入", async () => {
    fake.put(`users/${MEMBER}`, { uid: MEMBER, role: "admin" });
    await fails(call({ action: "saveRoles" }, null), "unauthenticated", "AUTH_REQUIRED");
    await fails(call({ action: "saveRoles" }, MEMBER), "permission-denied", "SUPER_ADMIN_REQUIRED");
    expect(fake.state.writes).toEqual([]);
  });

  test("只看 users 文件：憑證寫總管、文件不是或不存在，仍擋下", async () => {
    for (const uid of [MEMBER, "U" + "z".repeat(32)]) {
      await fails(fns.savePermissionConfig({ auth: { uid, token: { role: "super_admin" } }, data: { action: "saveRoles" } }),
        "permission-denied", "SUPER_ADMIN_REQUIRED");
    }
  });
});

describe("層級權限", () => {
  test("開一項、關一項：保留未知碼與其他欄位，紀錄與稽核同一筆交易", async () => {
    const res = await saveRoles([{ role: "coach", enable: ["event.manual_checkin"], disable: ["event.scan"] }], { reason: " 夏季 " });
    expect(res.ok).toBe(true);
    const doc = fake.get("rolePermissions/coach");
    expect(doc.permissions).toEqual(["team.view_old", "event.view_registrations", "event.manual_checkin"]);
    expect(doc.defaultPermissions).toEqual(["event.scan"]);
    expect(doc.catalogVersion).toBe("v0");
    expect(JSON.stringify(doc)).not.toContain(ADMIN);
    const [id] = fake.list("permissionConfigHistory");
    expect(fake.get(`permissionConfigHistory/${id}`)).toMatchObject({
      role: "coach", actorUid: ADMIN, reason: "夏季", enabled: ["event.manual_checkin"], disabled: ["event.scan"],
      before: { codes: COACH }, baselineChanged: false,
    });
    expect(auditCount()).toBe(1);
    expect(new Set(fake.state.writes.map((item) => item.commit)).size).toBe(1);
  });

  test("看到的內容已過期就擋下，不寫入", async () => {
    const before = viewRole("coach");
    fake.put("rolePermissions/coach", { ...fake.get("rolePermissions/coach"), permissions: ["event.scan"] });
    await fails(call({ action: "saveRoles", requestId: requestId(), changes: [{ role: "coach", before, enable: ["event.create"] }] }),
      "failed-precondition", "STALE");
    expect(fake.state.writes).toEqual([]);
  });

  test("交易中途被別人改掉：重跑後以最新內容判斷並擋下", async () => {
    fake.state.beforeTransactionCommit = () => fake.put("rolePermissions/coach", { permissions: [], defaultPermissions: ["event.scan"] });
    await fails(saveRoles([{ role: "coach", enable: ["event.create"] }]), "failed-precondition", "STALE");
    expect(fake.get("rolePermissions/coach").permissions).toEqual([]);
  });

  test("高風險要逐層級逐項確認，少一層都擋下", async () => {
    const changes = [{ role: "coach", enable: ["event.edit_all"] }, { role: "admin", enable: ["event.edit_all"] }];
    await expect(saveRoles(changes, { confirmed: [{ role: "coach", code: "event.edit_all" }] })).rejects.toMatchObject({
      message: "HIGH_RISK_UNCONFIRMED", details: { missing: [{ role: "admin", code: "event.edit_all" }] },
    });
    expect(fake.state.writes).toEqual([]);
    await saveRoles(changes, { confirmed: changes.map(({ role }) => ({ role, code: "event.edit_all" })) });
    const history = fake.list("permissionConfigHistory").map((id) => fake.get(`permissionConfigHistory/${id}`));
    expect(history).toHaveLength(2);
    expect(new Set(history.map((item) => item.batchId)).size).toBe(1);
    expect(auditCount()).toBe(1);
  });

  test("已經開著的高風險不必再確認；關閉也不必", async () => {
    fake.put("rolePermissions/admin", { permissions: ["event.edit_all"], defaultPermissions: [] });
    await saveRoles([{ role: "admin", enable: ["event.edit_all", "event.scan"] }]);
    await saveRoles([{ role: "admin", disable: ["event.edit_all"] }]);
    expect(fake.get("rolePermissions/admin").permissions).toEqual(["event.scan"]);
  });

  test("多層級其中一個過期，全部都不寫", async () => {
    await fails(saveRoles([
      { role: "coach", enable: ["event.create"] },
      { role: "admin", enable: ["event.create"], before: { ...viewRole("admin"), codes: [] } },
    ]), "failed-precondition", "STALE");
    expect(fake.state.writes).toEqual([]);
  });

  test("擋下的輸入：總管、審查層級、未知碼、沒入口的碼、跨範圍的碼、同時開關、沒有變更", async () => {
    const cases = [
      [{ role: "super_admin", enable: ["event.scan"] }, "ROLE_INVALID"],
      [{ role: "reviewer", enable: ["event.scan"] }, "ROLE_INVALID"],
      [{ role: "coach", enable: ["no.such"] }, "CODE_UNKNOWN"],
      [{ role: "coach", enable: ["__proto__"] }, "CODE_UNKNOWN"],
      [{ role: "coach", enable: ["admin.exp.entry"] }, "CODE_NOT_ENABLEABLE"],
      [{ role: "admin", enable: ["admin.reports.resolve"] }, "CODE_NOT_ENABLEABLE"],
      [{ role: "coach", enable: ["user.activity.team_create"] }, "CODE_UNKNOWN"],
      [{ role: "user", enable: ["event.edit_all"] }, "CODE_UNKNOWN"],
      [{ role: "coach", enable: ["event.scan"], disable: ["event.scan"] }, "CODE_IN_BOTH_LISTS"],
      [{ role: "coach", enable: ["event.scan"] }, "NO_CHANGES"],
    ];
    for (const [change, message] of cases) await expect(saveRoles([change])).rejects.toMatchObject({ message });
    await expect(saveRoles([{ role: "coach", enable: ["event.create"] }], { reason: "字".repeat(101) })).rejects.toMatchObject({ message: "REASON_TOO_LONG" });
    expect(fake.state.writes).toEqual([]);
  });

  test("沒入口但仍有效的碼可以關", async () => {
    fake.put("rolePermissions/admin", { permissions: ["admin.exp.entry", "event.scan"] });
    await saveRoles([{ role: "admin", disable: ["admin.exp.entry"] }]);
    expect(fake.get("rolePermissions/admin").permissions).toEqual(["event.scan"]);
  });

  test("主辦賽事只寫 disabledCodes；壞值視為關閉，開啟後修正", async () => {
    // 測試同步更新：壞值開啟一項後，同範圍另一項仍是關閉。
    await saveRoles([{ role: "coach", disable: ["competition.host"] }]);
    expect(fake.get("rolePermissions/coach")).toMatchObject({ permissions: COACH, disabledCodes: ["competition.host"] });
    fake.put("rolePermissions/coach", { permissions: COACH, disabledCodes: "bad" });
    await saveRoles([{ role: "coach", enable: ["competition.host"] }]);
    expect(fake.get("rolePermissions/coach")).toMatchObject({ permissions: COACH });
    expect(fake.get("rolePermissions/coach").disabledCodes).toEqual(["member.search_all"]);
  });

  test.each([
    ["coach", "member.search_all", "competition.host", "rolePermissions/coach"],
    ["user", "user.member.search_all", "user.competition.host", "roleActivityCapabilities/user"],
  ])("搜尋所有會員（%s）：可開關，歷史需確認的項目不含它", async (role, searchCode, hostCode, path) => {
    await saveRoles([{ role, disable: [searchCode] }]);
    expect(fake.get(path).disabledCodes).toEqual([searchCode]);
    await saveRoles([{ role, enable: [searchCode] }]);
    expect(fake.get(path).disabledCodes).toEqual([]);
    const history = fake.list("permissionConfigHistory").map((id) => fake.get(`permissionConfigHistory/${id}`));
    expect(history.map((item) => [item.enabled, item.disabled]).sort()).toEqual([[[], [searchCode]], [[searchCode], []]]);
    expect(history.find((item) => item.enabled.length).before.disabledCodes).toEqual([searchCode]);
    expect(history.find((item) => item.enabled.length).after.disabledCodes).toEqual([]);
    expect(auditCount()).toBe(2);

    // 不認得的碼在改其他項目時原樣保留
    fake.put(path, { ...fake.get(path), disabledCodes: ["future.code"] });
    await saveRoles([{ role, disable: [hostCode] }]);
    expect(fake.get(path).disabledCodes).toEqual(["future.code", hostCode]);
    await saveRoles([{ role, disable: [searchCode] }]);
    await saveRoles([{ role, enable: [hostCode] }]);
    expect(fake.get(path).disabledCodes).toEqual(["future.code", searchCode]);
  });

  test.each([
    ["coach", "competition.host", "member.search_all", "rolePermissions/coach"],
    ["coach", "member.search_all", "competition.host", "rolePermissions/coach"],
    ["user", "user.competition.host", "user.member.search_all", "roleActivityCapabilities/user"],
    ["user", "user.member.search_all", "user.competition.host", "roleActivityCapabilities/user"],
  ])("壞值時 %s 開啟 %s，%s 仍關閉", async (role, enabled, stillOff, path) => {
    fake.put(path, { ...fake.get(path), disabledCodes: "bad" });
    await saveRoles([{ role, enable: [enabled] }]);
    expect(fake.get(path).disabledCodes).toEqual([stillOff]);
  });

  test("同一個 requestId 重送不重做；別人的 requestId 擋下", async () => {
    const data = { action: "saveRoles", requestId: requestId(), changes: [{ role: "coach", before: viewRole("coach"), enable: ["event.create"] }] };
    await call(data);
    const writes = fake.state.writes.length;
    expect(await call(data)).toEqual({ ok: true, duplicate: true });
    expect(fake.state.writes).toHaveLength(writes);
    const other = "U" + "c".repeat(32);
    fake.put(`users/${other}`, { uid: other, role: "super_admin" });
    await fails(call(data, other), "invalid-argument", "REQUEST_ID_REUSED");
  });

  test("同一個 requestId 但內容不同：擋下，不會假裝已儲存（層級與個別授權）", async () => {
    const role = { action: "saveRoles", requestId: requestId(), changes: [{ role: "coach", before: viewRole("coach"), enable: ["event.create"] }] };
    await call(role);
    await fails(call({ ...role, reason: "改過" }), "invalid-argument", "REQUEST_ID_REUSED");
    const grant = { action: "saveGrant", requestId: requestId(), uid: MEMBER, before: viewGrant(), enable: ["event.scan"] };
    await call(grant);
    expect(await call(grant)).toEqual({ ok: true, duplicate: true });
    await fails(call({ ...grant, enable: ["event.create"] }), "invalid-argument", "REQUEST_ID_REUSED");
  });

  test("沒有權限資料的層級：要明確補建整份才寫", async () => {
    await fails(saveRoles([{ role: "venue_owner", enable: ["event.scan"] }]), "failed-precondition", "ROLE_DOC_MISSING");
    await saveRoles([{ role: "venue_owner", createMissing: true, enable: ["event.scan", "event.create"] }]);
    expect(fake.get("rolePermissions/venue_owner")).toEqual({ permissions: ["event.scan", "event.create"], catalogVersion: "20260519a" });
    await fails(saveRoles([{ role: "coach", createMissing: true, enable: ["event.create"] }]), "failed-precondition", "ROLE_DOC_EXISTS");
  });
});

describe("基本款", () => {
  test("只存基本款：不動目前權限，保留基本款原有的非開關碼", async () => {
    fake.put("rolePermissions/coach", { permissions: COACH, defaultPermissions: ["event.create", "admin.seo.entry"], disabledCodes: ["competition.host"] });
    const res = await saveRoles([{ role: "coach", saveBaseline: true }]);
    const doc = fake.get("rolePermissions/coach");
    expect(doc.permissions).toEqual(COACH);
    expect(doc.defaultPermissions).toEqual(["event.scan", "admin.seo.entry"]);
    expect(doc.defaultDisabledCodes).toEqual(["competition.host"]);
    expect(res.roles[0].baseline).toEqual(doc.defaultPermissions);
    expect(fake.get(`permissionConfigHistory/${fake.list("permissionConfigHistory")[0]}`)).toMatchObject({ baselineChanged: true, enabled: [], disabled: [] });
  });

  test("一般用戶同時改權限與基本款，操作者不寫進公開文件", async () => {
    await saveRoles([{ role: "user", disable: ["user.activity.team_create"], saveBaseline: true }]);
    expect(fake.get("roleActivityCapabilities/user")).toMatchObject({
      capabilities: ["user.activity.basic_create"], defaultCapabilities: ["user.activity.basic_create"], updatedBy: "", catalogVersion: "c0",
    });
  });

  test("還原一次修改：權限與基本款都回到修改前；別的層級的紀錄不能用", async () => {
    await saveRoles([{ role: "coach", enable: ["event.create"], disable: ["event.scan"], saveBaseline: true }]);
    const [from] = fake.list("permissionConfigHistory");
    await saveRoles([{ role: "coach", enable: ["event.scan"], disable: ["event.create"], restoreBaseline: true }], { restoredFrom: from });
    const doc = fake.get("rolePermissions/coach");
    expect([...doc.permissions].sort()).toEqual([...COACH].sort());
    expect(doc.defaultPermissions).toEqual(["event.scan"]);
    await fails(saveRoles([{ role: "admin", enable: ["event.create"] }], { restoredFrom: from }), "invalid-argument", "RESTORE_SOURCE_INVALID");
  });

  test("還原也要確認高風險", async () => {
    fake.put("rolePermissions/admin", { permissions: ["event.edit_all"], defaultPermissions: [] });
    await saveRoles([{ role: "admin", disable: ["event.edit_all"] }]);
    const [from] = fake.list("permissionConfigHistory");
    await fails(saveRoles([{ role: "admin", enable: ["event.edit_all"] }], { restoredFrom: from }), "failed-precondition", "HIGH_RISK_UNCONFIRMED");
  });
});

describe("個別授權", () => {
  test("長期授權：文件只有 Rules 允許的四個欄位，沒有到期紀錄", async () => {
    await saveGrant({ enable: ["event.scan"] });
    const doc = fake.get(`userPermissionGrants/${MEMBER}`);
    expect(Object.keys(doc).sort()).toEqual(["enabled", "permissions", "uid", "updatedAt"]);
    expect(fake.has(`userPermissionGrantExpiry/${MEMBER}`)).toBe(false);
    expect(entries()[0]).toMatchObject({ actorUid: ADMIN, targetName: "小明", permissions: ["event.scan"], previousPermissions: [] });
  });

  test("期限只套用在新開的項目，原本的長期不變", async () => {
    await saveGrant({ enable: ["event.scan"] });
    const start = Date.now();
    await saveGrant({ enable: ["event.scan", "event.manual_checkin"], days: 7 });
    const { expiry } = viewGrant();
    expect(Object.keys(expiry)).toEqual(["event.manual_checkin"]);
    expect(expiry["event.manual_checkin"]).toBeGreaterThanOrEqual(start + 7 * DAY);
  });

  test("只有限時的項目能延長；延長高風險要確認", async () => {
    await saveGrant({ enable: ["event.scan"] });
    await fails(saveGrant({ renew: ["event.scan"], days: 7 }), "failed-precondition", "RENEW_NOT_LIMITED");
    await saveGrant({ enable: ["event.edit_all"], days: 1, confirmed: ["event.edit_all"] });
    await fails(saveGrant({ renew: ["event.edit_all"], days: 30 }), "failed-precondition", "HIGH_RISK_UNCONFIRMED");
    await saveGrant({ renew: ["event.edit_all"], confirmed: ["event.edit_all"] });
    expect(viewGrant().expiry).toEqual({});
    expect(viewGrant().codes).toContain("event.edit_all");
  });

  test("停用不要求確認；重新啟用含高風險的授權要確認", async () => {
    await saveGrant({ enable: ["event.edit_all"], confirmed: ["event.edit_all"] });
    await saveGrant({ setEnabled: false });
    await fails(saveGrant({ setEnabled: true }), "failed-precondition", "HIGH_RISK_UNCONFIRMED");
    await saveGrant({ setEnabled: true, confirmed: ["event.edit_all"] });
    expect(viewGrant().enabled).toBe(true);
  });

  test("擋下的對象與輸入", async () => {
    const cases = [
      [{ uid: "U" + "0".repeat(28) + "0091", enable: ["event.scan"] }, "TARGET_RESERVED"],
      [{ uid: ADMIN, enable: ["event.scan"] }, "TARGET_RESERVED"],
      [{ uid: "nobody", enable: ["event.scan"] }, "TARGET_NOT_FOUND"],
      [{ enable: ["competition.host"] }, "CODE_NOT_GRANTABLE"],
      [{ enable: ["member.search_all"] }, "CODE_NOT_GRANTABLE"],
      [{ enable: ["event.scan"], days: 3 }, "DAYS_INVALID"],
      [{ enable: ["event.edit_all"] }, "HIGH_RISK_UNCONFIRMED"],
      [{}, "NO_CHANGES"],
    ];
    for (const [patch, message] of cases) await expect(saveGrant(patch)).rejects.toMatchObject({ message });
    fake.put(`users/${MEMBER}`, { uid: MEMBER, role: "coach", accountDeletionPending: true });
    await fails(saveGrant({ enable: ["event.scan"] }), "failed-precondition", "TARGET_CLOSE_ONLY");
    expect(fake.state.writes).toEqual([]);
  });

  test("別人剛改過授權或期限就擋下", async () => {
    await saveGrant({ enable: ["event.scan"], days: 1 });
    await fails(saveGrant({ disable: ["event.scan"], before: { ...viewGrant(), expiry: {} } }), "failed-precondition", "STALE");
  });

  test("還原：舊頁面的紀錄沒有期限欄位，只移除時可以還原；要重開時擋下", async () => {
    fake.put(`userPermissionGrants/${MEMBER}`, { uid: MEMBER, permissions: ["event.scan"], enabled: true });
    fake.put(`userPermissionGrantAudit/${MEMBER}/entries/old1`, { previousPermissions: ["event.create"], permissions: ["event.scan"] });
    await fails(saveGrant({ enable: ["event.create"], disable: ["event.scan"], restoredFrom: "old1" }), "failed-precondition", "RESTORE_SOURCE_INVALID");
    await saveGrant({ disable: ["event.scan"], restoredFrom: "old1" });
    expect(fake.get(`userPermissionGrants/${MEMBER}`).permissions).toEqual([]);
    await fails(saveGrant({ enable: ["event.scan"], restoredFrom: "missing" }), "failed-precondition", "RESTORE_SOURCE_INVALID");
  });

  test("還原：未到期帶回原期限，已到期擋下", async () => {
    await saveGrant({ enable: ["event.scan"], days: 7 });
    const until = viewGrant().expiry["event.scan"];
    await saveGrant({ disable: ["event.scan"] });
    const from = entries().find((item) => item.disabledCodes.length).id;
    await saveGrant({ enable: ["event.scan"], restoredFrom: from });
    expect(viewGrant().expiry).toEqual({ "event.scan": until });
    await saveGrant({ disable: ["event.scan"] });
    const path = `userPermissionGrantAudit/${MEMBER}/entries/${from}`;
    fake.put(path, { ...fake.get(path), previousExpiry: { "event.scan": Date.now() - 1 } });
    await fails(saveGrant({ enable: ["event.scan"], restoredFrom: from }), "failed-precondition", "RESTORE_EXPIRED");
  });
});

describe("個別授權名單", () => {
  const list = (extra = {}, uid) => call({ action: "listGrants", ...extra }, uid);

  test("回傳姓名、層級、期限與後端清單；不寫入；非總管被拒", async () => {
    await saveGrant({ enable: ["event.scan"], days: 7 });
    const writes = fake.state.writes.length;
    const result = await list();
    expect(result.more).toBe(false);
    expect(result.items).toEqual([{ uid: MEMBER, name: expect.any(String), role: "coach", deleting: false, canClose: false,
      codes: ["event.scan"], enabled: true, expiry: viewGrant().expiry }]);
    expect(result.catalog).toContain("event.edit_all|live|1");
    expect(fake.state.writes).toHaveLength(writes);
    await fails(list({}, MEMBER), "permission-denied", "SUPER_ADMIN_REQUIRED");
  });

  test("指定會員：沒授權過也回一筆空的，形狀可以直接當成 before 儲存", async () => {
    const { items: [item] } = await list({ uid: MEMBER });
    expect(item).toMatchObject({ uid: MEMBER, codes: null, enabled: true, expiry: {} });
    await call({ action: "saveGrant", requestId: requestId(), uid: MEMBER, enable: ["event.scan"],
      before: { codes: item.codes, enabled: item.enabled, expiry: item.expiry } });
    await fails(list({ uid: "a/b" }), "invalid-argument", "UID_INVALID");
  });
});

const putGrant = (permissions, expiry = {}, enabled = false) => {
  fake.put(`userPermissionGrants/${MEMBER}`, { uid: MEMBER, permissions, enabled });
  if (!Object.keys(expiry).length) return;
  const items = Object.fromEntries(Object.entries(expiry).map(([code, ms]) => [code, FakeTimestamp.fromMillis(ms)]));
  const at = FakeTimestamp.fromMillis(Math.min(...Object.values(expiry)));
  fake.put(`userPermissionGrantExpiry/${MEMBER}`, { uid: MEMBER, items, nextExpiryAt: at, codesAfter: permissions });
};

describe("廣告成效權限碼", () => {
  const CODE = "admin.ads.entry";

  test("層級：可以單獨開與關，不動其他權限", async () => {
    const before = [...fake.get("rolePermissions/admin").permissions];
    await saveRoles([{ role: "admin", enable: [CODE] }]);
    expect(fake.get("rolePermissions/admin").permissions).toEqual([...before, CODE]);
    await saveRoles([{ role: "admin", disable: [CODE] }]);
    expect(fake.get("rolePermissions/admin").permissions).toEqual(before);
  });

  test("個別授權：可以開、設期限、到期收回、關閉", async () => {
    await saveGrant({ enable: [CODE], days: 7 });
    expect(viewGrant()).toMatchObject({ codes: [CODE], enabled: true });
    expect(Object.keys(viewGrant().expiry)).toEqual([CODE]);
    putGrant([CODE, "event.scan"], { [CODE]: Date.now() - 1000 }, true);
    await fns.expirePermissionGrants();
    expect(viewGrant()).toEqual({ codes: ["event.scan"], enabled: true, expiry: {} });
    await saveGrant({ enable: [CODE] });
    await saveGrant({ disable: [CODE] });
    expect(viewGrant().codes).toEqual(["event.scan"]);
  });
});

describe("恢復授權", () => {
  test("已到期與新站不能開的項目不帶回；未到期帶回原期限；清單外的碼保留；紀錄列出移除項", async () => {
    const until = Date.now() + DAY;
    putGrant(["event.scan", "event.create", "event.manual_checkin", "admin.exp.entry", "event.publish", "custom.unknown"],
      { "event.scan": Date.now() - 1000, "event.create": until });
    const res = await saveGrant({ setEnabled: true });
    const kept = ["event.create", "event.manual_checkin", "custom.unknown"];
    expect(res.codes).toEqual(kept);
    expect(viewGrant()).toEqual({ codes: kept, enabled: true, expiry: { "event.create": until } });
    expect(entries()[0]).toMatchObject({ enabledCodes: [], previousEnabled: false, enabled: true });
    expect([...entries()[0].disabledCodes].sort()).toEqual(["admin.exp.entry", "event.publish", "event.scan"]);
  });

  test("同次續期：已到期但有續期的留下；新站沒入口的即使續期也不帶回", async () => {
    putGrant(["event.scan", "admin.exp.entry"], { "event.scan": Date.now() - 1000, "admin.exp.entry": Date.now() + DAY });
    await saveGrant({ setEnabled: true, renew: ["event.scan", "admin.exp.entry"], days: 7 });
    const { codes, expiry } = viewGrant();
    expect(codes).toEqual(["event.scan"]);
    expect(Object.keys(expiry)).toEqual(["event.scan"]);
    expect(expiry["event.scan"]).toBeGreaterThan(Date.now() + 6 * DAY);
  });

  test("舊名稱沒有期限：長期保留", async () => {
    putGrant(["event.scan_qr", "event.scan"], { "event.scan": Date.now() - 1000 });
    await saveGrant({ setEnabled: true });
    expect(viewGrant()).toEqual({ codes: ["event.scan_qr"], enabled: true, expiry: {} });
  });

  test("同一次重新開啟已到期的項目算新開，套用這次的期限", async () => {
    putGrant(["event.scan", "event.create"], { "event.scan": Date.now() - 1000 });
    const start = Date.now();
    await saveGrant({ setEnabled: true, enable: ["event.scan"], days: 7 });
    const { codes, expiry } = viewGrant();
    expect(codes).toEqual(["event.create", "event.scan"]);
    expect(expiry["event.scan"]).toBeGreaterThanOrEqual(start + 7 * DAY);
    expect(entries()[0]).toMatchObject({ enabledCodes: ["event.scan"], disabledCodes: [] });
  });

  test("不帶回的高風險項目不要求確認", async () => {
    putGrant(["event.edit_all", "admin.exp.entry", "event.scan"], { "event.edit_all": Date.now() - 1000 });
    await saveGrant({ setEnabled: true });
    expect(viewGrant()).toEqual({ codes: ["event.scan"], enabled: true, expiry: {} });
  });

  test("暫停再恢復：未到期的項目與期限原樣回來", async () => {
    await saveGrant({ enable: ["event.scan"], days: 7 });
    await saveGrant({ enable: ["event.create"] });
    const before = viewGrant();
    await saveGrant({ setEnabled: false });
    await saveGrant({ setEnabled: true });
    expect(viewGrant()).toEqual(before);
  });

  test("從紀錄還原造成的恢復同樣處理", async () => {
    await saveGrant({ enable: ["event.scan", "event.create"], days: 7 });
    await saveGrant({ setEnabled: false });
    const from = entries().find((item) => item.enabled === false).id;
    const { expiry } = viewGrant();
    putGrant(["event.scan", "event.create"], { ...expiry, "event.scan": Date.now() - 1000 });
    await saveGrant({ setEnabled: true, restoredFrom: from });
    expect(viewGrant()).toEqual({ codes: ["event.create"], enabled: true, expiry: { "event.create": expiry["event.create"] } });
  });

  test("沒有恢復動作時不移除任何項目（原本啟用、或維持暫停）", async () => {
    const codes = ["event.scan", "event.publish", "event.create"];
    for (const [enabled, patch] of [[true, { setEnabled: true }], [true, {}], [false, {}], [false, { setEnabled: false }]]) {
      seed();
      putGrant(codes, { "event.scan": Date.now() - 1000 }, enabled);
      await saveGrant({ disable: ["event.create"], ...patch });
      expect(viewGrant().codes).toEqual(["event.scan", "event.publish"]);
      expect(entries()[0].disabledCodes).toEqual(["event.create"]);
    }
  });
});

describe("帳號刪除流程中的授權", () => {
  const flag = (patch) => fake.put(`users/${MEMBER}`, { uid: MEMBER, role: "coach", ...patch });

  test("申請刪除中：可以關閉、暫停、還原成較少的內容、全部關閉", async () => {
    await saveGrant({ enable: ["event.scan", "event.create", "event.manual_checkin"] });
    await saveGrant({ enable: ["team.create"] });
    const from = entries().find((item) => item.enabledCodes.includes("team.create")).id;
    flag({ accountDeletionPending: true });
    await saveGrant({ disable: ["team.create"], restoredFrom: from });
    await saveGrant({ disable: ["event.scan"] });
    await saveGrant({ setEnabled: false });
    expect(viewGrant()).toMatchObject({ codes: ["event.create", "event.manual_checkin"], enabled: false });
    await saveGrant({ disable: ["event.create", "event.manual_checkin"] });
    expect(viewGrant().codes).toEqual([]);
  });

  test("申請刪除中：開啟、續期、恢復都擋下，且沒有任何寫入", async () => {
    putGrant(["event.scan"], { "event.scan": Date.now() + DAY });
    flag({ accountDeletionPending: true });
    const cases = [
      { enable: ["event.create"] }, { renew: ["event.scan"], days: 7 }, { setEnabled: true },
      { setEnabled: true, disable: ["event.scan"] },
    ];
    for (const patch of cases) await fails(saveGrant(patch), "failed-precondition", "TARGET_CLOSE_ONLY");
    expect(fake.state.writes).toEqual([]);
  });

  test("刪除執行中：全部擋下", async () => {
    putGrant(["event.scan"], {}, true);
    for (const patch of [{ accountDeletionExecuting: true }, { accountDeletionPending: true, accountDeletionExecuting: true }]) {
      flag(patch);
      await fails(saveGrant({ disable: ["event.scan"] }), "failed-precondition", "TARGET_DELETING");
      await fails(saveGrant({ setEnabled: false }), "failed-precondition", "TARGET_DELETING");
    }
    expect(fake.state.writes).toEqual([]);
  });

  test.each([
    [{}, false, false],
    [{ accountDeletionPending: true }, true, true],
    [{ accountDeletionExecuting: true }, true, false],
    [{ accountDeletionPending: true, accountDeletionExecuting: true }, true, false],
  ])("名單：%j → deleting=%s、canClose=%s", async (patch, deleting, canClose) => {
    flag(patch);
    const { items: [item] } = await call({ action: "listGrants", uid: MEMBER });
    expect(item).toMatchObject({ deleting, canClose });
  });
});

describe("舊名稱", () => {
  test("個別授權已有舊名稱（長期）：再開同一權限 1 天不算新開，不掛期限；混在一起開時也一樣", async () => {
    fake.put(`userPermissionGrants/${MEMBER}`, { uid: MEMBER, permissions: ["event.scan_qr"], enabled: true });
    await fails(saveGrant({ enable: ["event.scan"], days: 1 }), "failed-precondition", "NO_CHANGES");
    await saveGrant({ enable: ["event.scan", "event.create"], days: 1 });
    expect(fake.get(`userPermissionGrants/${MEMBER}`).permissions).toEqual(["event.scan_qr", "event.create"]);
    expect(Object.keys(viewGrant().expiry)).toEqual(["event.create"]);
  });

  test("還原：修改前是舊名稱的長期授權，用現行名稱還原成長期", async () => {
    fake.put(`userPermissionGrants/${MEMBER}`, { uid: MEMBER, permissions: ["event.scan_qr"], enabled: true });
    await saveGrant({ disable: ["event.scan"] });
    await saveGrant({ enable: ["event.scan"], restoredFrom: entries()[0].id });
    expect(viewGrant()).toEqual({ codes: ["event.scan"], enabled: true, expiry: {} });
  });

  test("新舊名稱並存、只有新名稱有期限：到期只收新名稱，長期的舊名稱留著", async () => {
    fake.put(`userPermissionGrants/${MEMBER}`, { uid: MEMBER, permissions: ["event.scan_qr", "event.scan"], enabled: true });
    const at = FakeTimestamp.fromMillis(Date.now() - 1000);
    fake.put(`userPermissionGrantExpiry/${MEMBER}`, { uid: MEMBER, items: { "event.scan": at }, nextExpiryAt: at, codesAfter: ["event.scan_qr", "event.scan"] });
    await fns.expirePermissionGrants();
    expect(fake.get(`userPermissionGrants/${MEMBER}`).permissions).toEqual(["event.scan_qr"]);
  });

  test("層級已有舊名稱：開啟同一權限不重複加碼；關閉時新舊一起移除", async () => {
    fake.put("rolePermissions/coach", { permissions: ["event.scan_qr"], defaultPermissions: [] });
    await fails(saveRoles([{ role: "coach", enable: ["event.scan"] }]), "failed-precondition", "NO_CHANGES");
    await saveRoles([{ role: "coach", enable: ["event.scan", "event.create"] }]);
    expect(fake.get("rolePermissions/coach").permissions).toEqual(["event.scan_qr", "event.create"]);
    await saveRoles([{ role: "coach", disable: ["event.scan"] }]);
    expect(fake.get("rolePermissions/coach").permissions).toEqual(["event.create"]);
  });

  test("存基本款時換成現行名稱；已關閉的權限不會因基本款裡的舊名稱留下", async () => {
    fake.put("rolePermissions/coach", { permissions: ["event.scan_qr"], defaultPermissions: ["event.edit_own", "team.view_old"] });
    await saveRoles([{ role: "coach", saveBaseline: true }]);
    expect(fake.get("rolePermissions/coach")).toMatchObject({ permissions: ["event.scan_qr"], defaultPermissions: ["event.scan", "team.view_old"] });
  });
});

describe("到期收回", () => {
  const seedExpiry = (items, patch = {}) => {
    const ts = Object.fromEntries(Object.entries(items).map(([code, ms]) => [code, FakeTimestamp.fromMillis(ms)]));
    fake.put(`userPermissionGrantExpiry/${MEMBER}`, {
      uid: MEMBER, items: ts, nextExpiryAt: FakeTimestamp.fromMillis(Math.min(...Object.values(items))),
      codesAfter: ["event.scan", "event.create", "event.manual_checkin"], ...patch,
    });
  };
  const run = () => fns.expirePermissionGrants();
  const past = () => Date.now() - 1000;
  const future = () => Date.now() + DAY;

  beforeEach(() => {
    fake.put(`userPermissionGrants/${MEMBER}`, { uid: MEMBER, permissions: ["event.scan", "event.create", "event.manual_checkin"], enabled: false });
  });

  test("只收到期的，長期與未到期保留，不改啟用狀態；再跑一次不重做", async () => {
    seedExpiry({ "event.scan": past(), "event.create": future() });
    expect(await run()).toEqual({ found: 1, removed: 1, held: 0, failed: 0 });
    expect(fake.get(`userPermissionGrants/${MEMBER}`)).toMatchObject({ permissions: ["event.create", "event.manual_checkin"], enabled: false });
    expect(Object.keys(viewGrant().expiry)).toEqual(["event.create"]);
    expect(entries()).toHaveLength(1);
    expect(entries()[0]).toMatchObject({ actorUid: "system", action: "expire", disabledCodes: ["event.scan"], changedOutside: false });
    expect(await run()).toEqual({ found: 0, removed: 0, held: 0, failed: 0 });
    expect(entries()).toHaveLength(1);
  });

  test("沒到期的不動", async () => {
    seedExpiry({ "event.scan": future() });
    expect((await run()).found).toBe(0);
    expect(fake.state.writes).toEqual([]);
  });

  test("交易讀到剛延長的期限就不收", async () => {
    seedExpiry({ "event.scan": past() });
    fake.state.beforeTransactionCommit = () => seedExpiry({ "event.scan": future() });
    expect((await run()).removed).toBe(0);
    expect(viewGrant().codes).toContain("event.scan");
  });

  test("頁外改過仍收回並標明；授權文件不存在時只清到期紀錄", async () => {
    fake.put(`userPermissionGrants/${MEMBER}`, { uid: MEMBER, permissions: ["event.scan", "admin.usage.entry"], enabled: true });
    seedExpiry({ "event.scan": past() });
    await run();
    expect(viewGrant().codes).toEqual(["admin.usage.entry"]);
    expect(entries()[0].changedOutside).toBe(true);
    seed();
    seedExpiry({ "event.scan": past() });
    expect((await run()).removed).toBe(0);
    expect(fake.has(`userPermissionGrants/${MEMBER}`)).toBe(false);
    expect(fake.has(`userPermissionGrantExpiry/${MEMBER}`)).toBe(false);
  });

  test.each(["accountDeletionPending", "accountDeletionExecuting"])("%s：收回但留著到期紀錄，取消刪除還原授權後再收一次", async (flag) => {
    fake.put(`users/${MEMBER}`, { uid: MEMBER, role: "coach", [flag]: true });
    const snapshot = fake.get(`userPermissionGrants/${MEMBER}`);
    seedExpiry({ "event.scan": past() });
    expect(await run()).toMatchObject({ removed: 1, held: 1 });
    expect(await run()).toMatchObject({ removed: 0, held: 1 });
    expect(entries()).toHaveLength(1);
    fake.put(`userPermissionGrants/${MEMBER}`, snapshot);
    fake.put(`users/${MEMBER}`, { uid: MEMBER, role: "coach" });
    expect(await run()).toMatchObject({ removed: 1, held: 0 });
    expect(viewGrant().codes).not.toContain("event.scan");
    expect(fake.has(`userPermissionGrantExpiry/${MEMBER}`)).toBe(false);
  });

  test("停權會員與審查保留帳號照樣收回", async () => {
    const reviewer = "U" + "0".repeat(28) + "0091";
    fake.put(`users/${MEMBER}`, { uid: MEMBER, role: "coach", isRestricted: true });
    seedExpiry({ "event.scan": past() });
    fake.put(`userPermissionGrants/${reviewer}`, { uid: reviewer, permissions: ["event.scan"], enabled: true });
    fake.put(`userPermissionGrantExpiry/${reviewer}`, { uid: reviewer, items: { "event.scan": FakeTimestamp.fromMillis(past()) }, nextExpiryAt: FakeTimestamp.fromMillis(past()) });
    expect((await run()).removed).toBe(2);
    expect(fake.get(`userPermissionGrants/${reviewer}`).permissions).toEqual([]);
  });

  test("到期時間壞掉視為已到期；單筆失敗不擋別人，最後報錯", async () => {
    seedExpiry({ "event.scan": past() });
    fake.put(`userPermissionGrantExpiry/${MEMBER}`, { ...fake.get(`userPermissionGrantExpiry/${MEMBER}`), items: { "event.scan": "bad" } });
    await run();
    expect(viewGrant().codes).not.toContain("event.scan");

    seed();
    const bad = "A" + "1".repeat(32);
    for (const uid of [bad, MEMBER]) {
      fake.put(`userPermissionGrants/${uid}`, { uid, permissions: ["event.scan"], enabled: true });
      fake.put(`userPermissionGrantExpiry/${uid}`, { uid, items: { "event.scan": FakeTimestamp.fromMillis(past()) }, nextExpiryAt: FakeTimestamp.fromMillis(past()), codesAfter: ["event.scan"] });
    }
    const original = fake.db.runTransaction;
    let first = true;
    fake.db.runTransaction = (...args) => { if (first) { first = false; return Promise.reject(Object.assign(new Error("x"), { code: 14 })); } return original(...args); };
    await expect(run()).rejects.toMatchObject({ code: "grant_expiry_failed" });
    expect(viewGrant().codes).toEqual([]);
    const errors = harness.logs.filter(([level]) => level === "error");
    expect(errors).toHaveLength(1);
    expect(JSON.stringify(errors)).not.toContain(bad);
  });
});
