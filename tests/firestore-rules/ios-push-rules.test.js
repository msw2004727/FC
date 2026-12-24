// iosPushDevices、iosPushQueue 只由 Functions（Admin SDK）讀寫，用戶端任何身分的讀、列、新增、覆寫、更新、刪除都要被拒。
// firestore.rules 不另加規則，靠檔尾預設拒絕（R-QA-008）。
const fs = require("fs");
const path = require("path");
const { initializeTestEnvironment, assertFails } = require("@firebase/rules-unit-testing");
const {
  collection, doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc, query, where,
} = require("firebase/firestore");

const PROJECT_ID = "demo-rules-test";
const HOST = process.env.FIRESTORE_EMULATOR_HOST || "";
const OWNER_UID = `U${"a".repeat(32)}`;
const OTHER_UID = `U${"b".repeat(32)}`;
const DOC_ID = "c".repeat(32);
let testEnv;

jest.setTimeout(30000);

const IDENTITIES = [
  ["訪客", () => testEnv.unauthenticatedContext().firestore()],
  ["本人", () => testEnv.authenticatedContext(OWNER_UID, { role: "user" }).firestore()],
  ["別人", () => testEnv.authenticatedContext(OTHER_UID, { role: "user" }).firestore()],
  ["admin", () => testEnv.authenticatedContext("uidAdmin", { role: "admin" }).firestore()],
  ["super_admin", () => testEnv.authenticatedContext("uidSuper", { role: "super_admin", admin: true }).firestore()],
];

beforeAll(async () => {
  if (!/^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(HOST)) {
    throw new Error("FIRESTORE_EMULATOR_HOST 未指向本機模擬器");
  }
  const [host, port] = [HOST.slice(0, HOST.lastIndexOf(":")), Number(HOST.slice(HOST.lastIndexOf(":") + 1))];
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { host, port, rules: fs.readFileSync(path.resolve(__dirname, "../..", "firestore.rules"), "utf8") },
  });
});

beforeEach(async () => {
  await testEnv.clearFirestore();
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "users", OWNER_UID), { uid: OWNER_UID, role: "user" });
    await setDoc(doc(db, "users", OTHER_UID), { uid: OTHER_UID, role: "user" });
    await setDoc(doc(db, "users", "uidAdmin"), { role: "admin" });
    await setDoc(doc(db, "users", "uidSuper"), { role: "super_admin" });
    await setDoc(doc(db, "iosPushDevices", DOC_ID), { schema: 1, uid: OWNER_UID, mode: "normal" });
    await setDoc(doc(db, "iosPushQueue", DOC_ID), { uid: OWNER_UID, recipientUid: OWNER_UID, status: "pending" });
  });
});

afterAll(async () => {
  if (testEnv) await testEnv.cleanup();
});

describe.each(["iosPushDevices", "iosPushQueue"])("%s 用戶端一律拒絕", (name) => {
  test.each(IDENTITIES)("%s 不能讀單筆（存在與不存在）", async (_label, getDb) => {
    await assertFails(getDoc(doc(getDb(), name, DOC_ID)));
    await assertFails(getDoc(doc(getDb(), name, "d".repeat(32))));
  });

  test.each(IDENTITIES)("%s 不能列集合", async (_label, getDb) => {
    await assertFails(getDocs(collection(getDb(), name)));
    await assertFails(getDocs(query(collection(getDb(), name), where("uid", "==", OWNER_UID))));
  });

  test.each(IDENTITIES)("%s 不能新增", async (_label, getDb) => {
    await assertFails(setDoc(doc(getDb(), name, "e".repeat(32)), { schema: 1, uid: OWNER_UID }));
  });

  test.each(IDENTITIES)("%s 不能修改或覆寫", async (_label, getDb) => {
    await assertFails(updateDoc(doc(getDb(), name, DOC_ID), { mode: "farewell" }));
    await assertFails(setDoc(doc(getDb(), name, DOC_ID), { schema: 1, uid: OWNER_UID }));
  });

  test.each(IDENTITIES)("%s 不能刪除", async (_label, getDb) => {
    await assertFails(deleteDoc(doc(getDb(), name, DOC_ID)));
  });
});
