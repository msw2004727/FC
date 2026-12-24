// iosAppConsents 只由 Functions（Admin SDK）讀寫，用戶端任何身分的讀、列、新增、覆寫、更新、刪除都要被拒。
// firestore.rules 不另加規則，靠檔尾預設拒絕（R-QA-008）。
const fs = require("fs");
const path = require("path");
const { initializeTestEnvironment, assertFails } = require("@firebase/rules-unit-testing");
const {
  collection, doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc, query, where,
} = require("firebase/firestore");

const PROJECT_ID = "demo-rules-test";
const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8080").split(":");
const OWNER_UID = `U${"a".repeat(32)}`;
const NEW_UID = `U${"b".repeat(32)}`;
const COLLECTION = "iosAppConsents";
let testEnv;

jest.setTimeout(30000);

// 本人＝登入代號等於文件 ID；角色同時放進登入標記與 users 文件
const IDENTITIES = [
  ["訪客", () => testEnv.unauthenticatedContext().firestore()],
  ["本人", (docId) => testEnv.authenticatedContext(docId, { role: "user" }).firestore()],
  ["admin", () => testEnv.authenticatedContext("uidAdmin", { role: "admin" }).firestore()],
  ["super_admin", () => testEnv.authenticatedContext("uidSuper", { role: "super_admin", admin: true }).firestore()],
];

beforeAll(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      host,
      port: Number(port),
      rules: fs.readFileSync(path.resolve(__dirname, "../..", "firestore.rules"), "utf8"),
    },
  });
});

beforeEach(async () => {
  await testEnv.clearFirestore();
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "users", OWNER_UID), { uid: OWNER_UID, role: "user" });
    await setDoc(doc(db, "users", NEW_UID), { uid: NEW_UID, role: "user" });
    await setDoc(doc(db, "users", "uidAdmin"), { role: "admin" });
    await setDoc(doc(db, "users", "uidSuper"), { role: "super_admin" });
    await setDoc(doc(db, COLLECTION, OWNER_UID), { schema: 1, versions: {} });
  });
});

afterAll(async () => {
  await testEnv.cleanup();
});

describe("iosAppConsents 用戶端一律拒絕", () => {
  test.each(IDENTITIES)("%s 不能讀單筆（存在與不存在）", async (_label, getDb) => {
    await assertFails(getDoc(doc(getDb(OWNER_UID), COLLECTION, OWNER_UID)));
    await assertFails(getDoc(doc(getDb(NEW_UID), COLLECTION, NEW_UID)));
  });

  test.each(IDENTITIES)("%s 不能列集合", async (_label, getDb) => {
    await assertFails(getDocs(collection(getDb(OWNER_UID), COLLECTION)));
    await assertFails(getDocs(query(collection(getDb(OWNER_UID), COLLECTION), where("schema", "==", 1))));
  });

  test.each(IDENTITIES)("%s 不能新增", async (_label, getDb) => {
    await assertFails(setDoc(doc(getDb(NEW_UID), COLLECTION, NEW_UID), { schema: 1, versions: {} }));
  });

  test.each(IDENTITIES)("%s 不能修改或覆寫", async (_label, getDb) => {
    await assertFails(updateDoc(doc(getDb(OWNER_UID), COLLECTION, OWNER_UID), { withdrawnAt: 1 }));
    await assertFails(setDoc(doc(getDb(OWNER_UID), COLLECTION, OWNER_UID), { schema: 1, versions: {} }));
  });

  test.each(IDENTITIES)("%s 不能刪除", async (_label, getDb) => {
    await assertFails(deleteDoc(doc(getDb(OWNER_UID), COLLECTION, OWNER_UID)));
  });
});
