// 登入相關集合只由 Functions（Admin SDK）讀寫，用戶端任何身分的讀、列、新增、覆寫、更新、刪除都要被拒。
// firestore.rules 不另加規則，靠檔尾預設拒絕（R-QA-008）。
const fs = require("fs");
const path = require("path");
const {
  initializeTestEnvironment,
  assertFails,
} = require("@firebase/rules-unit-testing");
const {
  collection, doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc, query, where,
} = require("firebase/firestore");

const PROJECT_ID = "demo-rules-test";
const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8080").split(":");
const OWNER_UID = `U${"a".repeat(32)}`;
const NEW_UID = `U${"b".repeat(32)}`;
let testEnv;

jest.setTimeout(30000);

// [集合, 既有文件 ID, 新文件 ID]
const COLLECTIONS = [
  ["authSources", OWNER_UID, NEW_UID],
  ["appleIdentities", OWNER_UID, NEW_UID],
  ["loginNonces", OWNER_UID, NEW_UID],
  ["appleAuthConfig", "runtime", "runtime-new"],
];

// 本人＝登入代號等於文件 ID；角色同時放進登入標記與 users 文件
const IDENTITIES = [
  ["訪客", () => testEnv.unauthenticatedContext().firestore()],
  ["本人", (docId) => testEnv.authenticatedContext(docId, { role: "user" }).firestore()],
  ["admin", () => testEnv.authenticatedContext("uidAdmin", { role: "admin" }).firestore()],
  ["super_admin", () => testEnv.authenticatedContext("uidSuper", { role: "super_admin", admin: true }).firestore()],
];

const CASES = COLLECTIONS.flatMap(([name, docId, newId]) => IDENTITIES.map(
  ([label, getDb]) => [name, label, getDb, docId, newId],
));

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
    for (const [, docId, newId] of COLLECTIONS) {
      await setDoc(doc(db, "users", docId), { uid: docId, role: "user" });
      await setDoc(doc(db, "users", newId), { uid: newId, role: "user" });
    }
    await setDoc(doc(db, "users", "uidAdmin"), { role: "admin" });
    await setDoc(doc(db, "users", "uidSuper"), { role: "super_admin" });
    for (const [name, docId] of COLLECTIONS) {
      await setDoc(doc(db, name, docId), { uid: docId, provider: "apple" });
    }
  });
});

afterAll(async () => {
  await testEnv.cleanup();
});

describe("登入相關集合：用戶端一律拒絕", () => {
  test.each(CASES)("%s：%s 不能讀單筆", async (name, _label, getDb, docId) => {
    await assertFails(getDoc(doc(getDb(docId), name, docId)));
  });

  test.each(CASES)("%s：%s 不能列集合", async (name, _label, getDb, docId) => {
    await assertFails(getDocs(collection(getDb(docId), name)));
  });

  test.each(CASES)("%s：%s 不能新增", async (name, _label, getDb, _docId, newId) => {
    await assertFails(setDoc(doc(getDb(newId), name, newId), { uid: newId, provider: "apple" }));
  });

  test.each(CASES)("%s：%s 不能覆寫", async (name, _label, getDb, docId) => {
    await assertFails(setDoc(doc(getDb(docId), name, docId), { uid: docId, provider: "line" }));
  });

  test.each(CASES)("%s：%s 不能更新", async (name, _label, getDb, docId) => {
    await assertFails(updateDoc(doc(getDb(docId), name, docId), { provider: "line" }));
  });

  test.each(CASES)("%s：%s 不能刪除", async (name, _label, getDb, docId) => {
    await assertFails(deleteDoc(doc(getDb(docId), name, docId)));
  });

  test.each(IDENTITIES)("appleIdentities：%s 不能用 uid 查詢", async (_label, getDb) => {
    const db = getDb(OWNER_UID);
    await assertFails(getDocs(query(collection(db, "appleIdentities"), where("uid", "==", OWNER_UID))));
  });
});
