// 刪除帳號設定 accountDeletionConfig（runtime 總開關、tickHealth 排程上限紀錄）只由 Functions（Admin SDK）讀寫，
// 用戶端任何身分的讀、列、建、改、刪都要被拒。firestore.rules 不另加規則，靠預設拒絕（R-QA-008）；顧問 §3.1903 A2。
const fs = require("fs");
const path = require("path");
const {
  initializeTestEnvironment,
  assertFails,
} = require("@firebase/rules-unit-testing");
const { collection, doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc } = require("firebase/firestore");

const PROJECT_ID = "demo-rules-test";
const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8080").split(":");
const DOCS = ["runtime", "tickHealth"];
let testEnv;

jest.setTimeout(30000);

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
    await setDoc(doc(db, "users", "uidUser"), { role: "user" });
    await setDoc(doc(db, "users", "uidSuper"), { role: "super_admin" });
    await setDoc(doc(db, "accountDeletionConfig", "runtime"), { enabled: true });
    await setDoc(doc(db, "accountDeletionConfig", "tickHealth"), {
      limitHitDay: "20261216",
      limitHitStates: ["cooling_off"],
      counts: { cooling_off: 200 },
    });
  });
});

afterAll(async () => {
  await testEnv.cleanup();
});

const IDENTITIES = [
  ["訪客", () => testEnv.unauthenticatedContext().firestore()],
  ["一般使用者", () => testEnv.authenticatedContext("uidUser", { role: "user" }).firestore()],
  ["super_admin", () => testEnv.authenticatedContext("uidSuper", { role: "super_admin", admin: true }).firestore()],
];

const CASES = IDENTITIES.flatMap(([label, getDb]) => DOCS.map((docId) => [label, docId, getDb]));

describe("accountDeletionConfig 用戶端一律拒絕", () => {
  test.each(CASES)("%s 不能讀 %s", async (_label, docId, getDb) => {
    await assertFails(getDoc(doc(getDb(), "accountDeletionConfig", docId)));
  });

  test.each(IDENTITIES)("%s 不能列集合", async (_label, getDb) => {
    await assertFails(getDocs(collection(getDb(), "accountDeletionConfig")));
  });

  test.each(CASES)("%s 不能建立／覆寫 %s", async (_label, docId, getDb) => {
    await assertFails(setDoc(doc(getDb(), "accountDeletionConfig", docId), { enabled: true }));
  });

  test.each(CASES)("%s 不能修改 %s", async (_label, docId, getDb) => {
    await assertFails(updateDoc(doc(getDb(), "accountDeletionConfig", docId), { limitNoticeKey: "x" }));
  });

  test.each(CASES)("%s 不能刪除 %s", async (_label, docId, getDb) => {
    await assertFails(deleteDoc(doc(getDb(), "accountDeletionConfig", docId)));
  });
});
