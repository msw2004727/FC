"use strict";

const fs = require("fs");
const path = require("path");
const { initializeTestEnvironment, assertFails, assertSucceeds } = require("@firebase/rules-unit-testing");
const { collection, deleteDoc, doc, getDoc, getDocs, setDoc, updateDoc } = require("firebase/firestore");

const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8080").split(":");
const CODE = "admin.usage.entry";
const READABLE = [
  "usageWindows/7d", "usageWindows/28d", "usageWindows/90d",
  "usageWindows/30d", "usageWindows/60d", "usageWindows/all",
  "usageHealth/latest",
];
const HIDDEN = [
  "usageWindows/other",
  "usageWindows/365d",
  "usageWindows/ALL",
  "usageHealth/other",
  "usageDaily/2027-02-01",
  "usageShards/2027-02-01_0",
  "usageShardsStg/2027-02-01_0",
];
const COLLECTIONS = ["usageWindows", "usageHealth", "usageDaily", "usageShards", "usageShardsStg"];
let testEnv;

jest.setTimeout(60000);

beforeAll(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: "demo-rules-usage",
    firestore: {
      host,
      port: Number(port),
      rules: fs.readFileSync(path.resolve(__dirname, "../..", "firestore.rules"), "utf8"),
    },
  });
});
afterAll(async () => { await testEnv.cleanup(); });

beforeEach(async () => {
  await testEnv.clearFirestore();
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await Promise.all([...READABLE, ...HIDDEN].map((p) => setDoc(doc(db, p), { t: { a: 1 } })));
    await setDoc(doc(db, "rolePermissions/admin"), { permissions: ["admin.dashboard.entry"] });
    // 自訂情境：venue_owner 角色層級帶有權限碼
    await setDoc(doc(db, "rolePermissions/venue_owner"), { permissions: [CODE] });
    await setDoc(doc(db, "userPermissionGrants/granted"), { uid: "granted", permissions: [CODE], enabled: true });
    // 廣告成效只走後端查詢：有這個碼的人也不能直接讀統計文件
    await setDoc(doc(db, "userPermissionGrants/adsOnly"), { uid: "adsOnly", permissions: ["admin.ads.entry"], enabled: true });
    await setDoc(doc(db, "rolePermissions/captain"), { permissions: ["admin.ads.entry"] });
    await setDoc(doc(db, "userPermissionGrants/revoked"), { uid: "revoked", permissions: [CODE], enabled: false });
    // 審查登入開著：確認審查帳號仍因沒有權限碼而被拒
    await setDoc(doc(db, "reviewerLogin/config"), { enabled: true });
  });
});

const as = (uid, claims) => testEnv.authenticatedContext(uid, claims).firestore();
const readers = {
  總管: () => as("super1", { role: "super_admin" }),
  角色帶權限碼: () => as("owner1", { role: "venue_owner" }),
  "會員有個人授權": () => as("granted", { role: "user" }),
};
const denied = {
  未登入: () => testEnv.unauthenticatedContext().firestore(),
  會員: () => as("user1", { role: "user" }),
  教練: () => as("coach1", { role: "coach" }),
  領隊: () => as("captain1", { role: "captain" }),
  "管理員沒有權限碼": () => as("admin1", { role: "admin" }),
  "只有廣告成效的個人授權": () => as("adsOnly", { role: "user" }),
  "只有廣告成效的角色": () => as("captain2", { role: "captain" }),
  "個人授權已停用": () => as("revoked", { role: "user" }),
  審查帳號: () => as("U00000000000000000000000000000090", { role: "reviewer", reviewer: true, reviewerExpiresAt: Date.now() + 3600000 }),
  "審查資格已過期（角色為總管）": () => as("U00000000000000000000000000000091", { role: "super_admin", reviewer: true, reviewerExpiresAt: Date.now() - 1000 }),
};

async function expectNoWriteNoList(db) {
  for (const p of [...READABLE, ...HIDDEN]) {
    await assertFails(setDoc(doc(db, p), { t: { a: 2 } }));
    await assertFails(updateDoc(doc(db, p), { x: 1 }));
    await assertFails(deleteDoc(doc(db, p)));
  }
  for (const c of COLLECTIONS) {
    await assertFails(setDoc(doc(db, `${c}/new`), { t: { a: 1 } }));
    await assertFails(getDocs(collection(db, c)));
  }
}

describe("使用次數統計 Rules", () => {
  test.each(Object.keys(readers))("%s：可讀六個區間與健康狀態，其餘不可讀、不可列、不可寫", async (name) => {
    const db = readers[name]();
    for (const p of READABLE) await assertSucceeds(getDoc(doc(db, p)));
    for (const p of HIDDEN) await assertFails(getDoc(doc(db, p)));
    await expectNoWriteNoList(db);
  });

  test.each(Object.keys(denied))("%s：全部不可讀、不可列、不可寫", async (name) => {
    const db = denied[name]();
    for (const p of [...READABLE, ...HIDDEN]) await assertFails(getDoc(doc(db, p)));
    await expectNoWriteNoList(db);
  });

  test("對照：上面的審查帳號確實在有效期內、能讀一般登入者可讀的文件", async () => {
    await assertSucceeds(getDoc(doc(denied.審查帳號(), "rolePermissions/admin")));
  });

  test("個別授權：總管可以給 admin.usage.entry，管理員不行；不存在的碼不收", async () => {
    const grant = (uid, code) => ({ uid, permissions: [code], enabled: true });
    await assertSucceeds(setDoc(doc(readers.總管(), "userPermissionGrants/user1"), grant("user1", CODE)));
    await assertFails(setDoc(doc(denied["管理員沒有權限碼"](), "userPermissionGrants/user2"), grant("user2", CODE)));
    await assertFails(setDoc(doc(readers.總管(), "userPermissionGrants/user3"), grant("user3", "admin.usage.other")));
  });
});
