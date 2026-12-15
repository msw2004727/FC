// 檢舉／封鎖相關（2026-12-15）：伺服器專用集合客戶端一律拒絕；
// users/{uid}/pmMeta/blocks 只有本人可讀、客戶端一律不可寫。
const fs = require("fs");
const path = require("path");
const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require("@firebase/rules-unit-testing");
const {
  collection, doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc, query, where,
} = require("firebase/firestore");

const PROJECT_ID = "demo-moderation-rules";
const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8080").split(":");
const RULES_PATH = path.resolve(__dirname, "../..", "firestore.rules");
let testEnv;

jest.setTimeout(30000);

beforeAll(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { host, port: Number(port), rules: fs.readFileSync(RULES_PATH, "utf8") },
  });
});

beforeEach(async () => {
  await testEnv.clearFirestore();
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "users", "uidMe"), { role: "user" });
    await setDoc(doc(db, "users", "uidOther"), { role: "user" });
    await setDoc(doc(db, "users", "uidAdmin"), { role: "admin" });
    await setDoc(doc(db, "users", "uidSuper"), { role: "super_admin" });
    await setDoc(doc(db, "users", "uidReviewer"), { role: "reviewer" });
    await setDoc(doc(db, "blockEdges", "uidMe__uidOther"), {
      blockerUid: "uidMe", blockedUid: "uidOther", createdAt: 1,
    });
    await setDoc(doc(db, "reports", "r0000000000000000000000000000000000000001"), {
      reporterUid: "uidMe", reportedUid: "uidOther", targetKey: "user:uidOther",
      targetType: "user", source: "profile", reason: "other", createdAt: 1,
    });
    await setDoc(doc(db, "reportTargets", "t0000000000000000000000000000000000000001"), {
      targetKey: "user:uidOther", reportedUid: "uidOther", status: "open", count: 1,
    });
    await setDoc(doc(db, "reportThrottle", "uidMe"), { sentAtMs: [1] });
    await setDoc(doc(db, "reportThrottle", "_daily-20261215"), { stored: 1, notified: 1 });
    await setDoc(doc(db, "moderationConfig", "runtime"), { blockEnforcement: true, reportsEnabled: true });
    await setDoc(doc(db, "users", "uidMe", "pmMeta", "blocks"), {
      list: { uidOther: { n: "名稱", p: null, at: 1 } }, count: 1, updatedAt: 1,
    });
  });
});

afterAll(async () => {
  await testEnv.cleanup();
});

const me = () => testEnv.authenticatedContext("uidMe", { role: "user" }).firestore();
const other = () => testEnv.authenticatedContext("uidOther", { role: "user" }).firestore();
const admin = () => testEnv.authenticatedContext("uidAdmin", { role: "admin" }).firestore();
const superAdmin = () => testEnv.authenticatedContext("uidSuper", { role: "super_admin" }).firestore();
const reviewer = () => testEnv.authenticatedContext("uidReviewer", { role: "reviewer", reviewer: true }).firestore();
const guest = () => testEnv.unauthenticatedContext().firestore();

const IDENTITIES = [
  ["本人", me],
  ["他人", other],
  ["管理員", admin],
  ["超級管理員", superAdmin],
  ["審查員", reviewer],
  ["訪客", guest],
];

const SERVER_DOCS = [
  {
    label: "blockEdges",
    coll: "blockEdges",
    docId: "uidMe__uidOther",
    newId: "uidOther__uidMe",
    patch: { createdAt: 2 },
    newData: { blockerUid: "uidOther", blockedUid: "uidMe", createdAt: 1 },
  },
  {
    label: "reports",
    coll: "reports",
    docId: "r0000000000000000000000000000000000000001",
    newId: "r0000000000000000000000000000000000000001_new",
    patch: { reason: "x" },
    newData: {
      reporterUid: "uidOther", reportedUid: "uidMe", targetKey: "user:uidMe",
      targetType: "user", source: "profile", reason: "other", createdAt: 1,
    },
  },
  {
    label: "reportTargets",
    coll: "reportTargets",
    docId: "t0000000000000000000000000000000000000001",
    newId: "t0000000000000000000000000000000000000001_new",
    patch: { count: 2 },
    newData: { targetKey: "user:uidMe", reportedUid: "uidMe", status: "open", count: 1 },
  },
  {
    label: "reportThrottle（使用者）",
    coll: "reportThrottle",
    docId: "uidMe",
    newId: "uidMe_new",
    patch: { sentAtMs: [1, 2] },
    newData: { sentAtMs: [2] },
  },
  {
    label: "reportThrottle（每日）",
    coll: "reportThrottle",
    docId: "_daily-20261215",
    newId: "_daily-20261215_new",
    patch: { stored: 2 },
    newData: { stored: 1, notified: 1 },
  },
  {
    label: "moderationConfig",
    coll: "moderationConfig",
    docId: "runtime",
    newId: "runtime_new",
    patch: { blockEnforcement: false },
    newData: { blockEnforcement: true, reportsEnabled: true },
  },
];

describe.each(SERVER_DOCS)("伺服器專用集合 $label", (c) => {
  test.each(IDENTITIES)("%s 讀寫 " + c.label + "：一律拒絕", async (_l, db) => {
    const ctx = db();
    await assertFails(getDoc(doc(ctx, c.coll, c.docId)));
    await assertFails(getDocs(collection(ctx, c.coll)));
    await assertFails(setDoc(doc(ctx, c.coll, c.newId), c.newData));
    await assertFails(setDoc(doc(ctx, c.coll, c.docId), c.newData));
    await assertFails(updateDoc(doc(ctx, c.coll, c.docId), c.patch));
    await assertFails(deleteDoc(doc(ctx, c.coll, c.docId)));
  });
});

describe("當事人讀取亦拒絕", () => {
  test("封鎖者本人 get／list／delete 自己的 blockEdges：一律拒絕", async () => {
    await assertFails(getDoc(doc(me(), "blockEdges", "uidMe__uidOther")));
    await assertFails(getDocs(collection(me(), "blockEdges")));
    await assertFails(deleteDoc(doc(me(), "blockEdges", "uidMe__uidOther")));
  });
  test("被封鎖者 get 同一份 blockEdges：一律拒絕", async () => {
    await assertFails(getDoc(doc(other(), "blockEdges", "uidMe__uidOther")));
  });
  test("檢舉人本人 get 自己送出的 reports：一律拒絕", async () => {
    await assertFails(getDoc(doc(me(), "reports", "r0000000000000000000000000000000000000001")));
  });
  test("被檢舉者 get 同一份 reports：一律拒絕", async () => {
    await assertFails(getDoc(doc(other(), "reports", "r0000000000000000000000000000000000000001")));
  });
  test("本人 get 自己的 reportThrottle：一律拒絕", async () => {
    await assertFails(getDoc(doc(me(), "reportThrottle", "uidMe")));
  });
  test("本人以 where 查詢自己的 blockEdges、reports：一律拒絕", async () => {
    await assertFails(getDocs(query(
      collection(me(), "blockEdges"), where("blockerUid", "==", "uidMe"),
    )));
    await assertFails(getDocs(query(
      collection(me(), "reports"), where("reporterUid", "==", "uidMe"),
    )));
  });
});

describe("users/{uid}/pmMeta/blocks", () => {
  test("本人 get：allow", async () => {
    await assertSucceeds(getDoc(doc(me(), "users", "uidMe", "pmMeta", "blocks")));
  });
  test("本人 list users/uidMe/pmMeta：allow", async () => {
    await assertSucceeds(getDocs(collection(me(), "users", "uidMe", "pmMeta")));
  });
  test.each([
    ["他人", other],
    ["管理員", admin],
    ["超級管理員", superAdmin],
    ["訪客", guest],
  ])("%s get：deny（只有本人可讀）", async (_l, db) => {
    await assertFails(getDoc(doc(db(), "users", "uidMe", "pmMeta", "blocks")));
  });
  test("他人 list users/uidMe/pmMeta：deny", async () => {
    await assertFails(getDocs(collection(other(), "users", "uidMe", "pmMeta")));
  });
  test("本人 create／set／update／delete：一律拒絕", async () => {
    await assertFails(setDoc(doc(me(), "users", "uidMe", "pmMeta", "blocks2"), {
      list: {}, count: 0, updatedAt: 1,
    }));
    await assertFails(setDoc(doc(me(), "users", "uidMe", "pmMeta", "blocks"), {
      list: {}, count: 0, updatedAt: 1,
    }));
    await assertFails(updateDoc(doc(me(), "users", "uidMe", "pmMeta", "blocks"), { count: 0 }));
    await assertFails(deleteDoc(doc(me(), "users", "uidMe", "pmMeta", "blocks")));
  });
  test.each([["管理員", admin], ["超級管理員", superAdmin]])("%s set／update／delete：一律拒絕", async (_l, db) => {
    await assertFails(setDoc(doc(db(), "users", "uidMe", "pmMeta", "blocks"), {
      list: {}, count: 0, updatedAt: 1,
    }));
    await assertFails(updateDoc(doc(db(), "users", "uidMe", "pmMeta", "blocks"), { count: 0 }));
    await assertFails(deleteDoc(doc(db(), "users", "uidMe", "pmMeta", "blocks")));
  });
  test("他人嘗試寫自己路徑的 blocks：一律拒絕", async () => {
    await assertFails(setDoc(doc(other(), "users", "uidOther", "pmMeta", "blocks"), {
      list: {}, count: 0, updatedAt: 1,
    }));
  });
});
