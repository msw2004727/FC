// 好友／關注（2026-12-08 build-spec A.4）：socialGraph 只有本人可 get、客戶端不可寫；
// friendRequests 客戶端一律拒絕；收件匣 frq_／flw_ 連管理員也只能改已讀與刪除（R-QA-008 allow／deny 兩面）。
const fs = require("fs");
const path = require("path");
const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require("@firebase/rules-unit-testing");
const {
  collection, doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc,
} = require("firebase/firestore");

const PROJECT_ID = "demo-social-graph-rules";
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

const INBOX_IDS = ["frq_AbCdEfGhIjKlMnOpQrStUv", "flw_20261208"];
const LEGACY_ID = "msg_1730000000000_ab12";

beforeEach(async () => {
  await testEnv.clearFirestore();
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "users", "uidMe"), { role: "user" });
    await setDoc(doc(db, "users", "uidOther"), { role: "user" });
    await setDoc(doc(db, "users", "uidAdmin"), { role: "admin" });
    await setDoc(doc(db, "users", "uidSuper"), { role: "super_admin" });
    await setDoc(doc(db, "socialGraph", "uidMe"), { v: 2, entries: {} });
    await setDoc(doc(db, "socialGraph", "uidMe", "meta", "avatars"), { uidOther: "https://x/a.png" });
    await setDoc(doc(db, "socialGraph", "uidOther"), { v: 2, entries: {} });
    await setDoc(doc(db, "friendRequests", "uidMe__uidOther"), { status: "pending" });
    for (const id of [...INBOX_IDS, LEGACY_ID]) {
      await setDoc(doc(db, "users", "uidMe", "inbox", id), {
        type: "system", typeName: "好友", actionStatus: "pending", read: false, meta: { count: 1 },
      });
    }
  });
});

afterAll(async () => {
  await testEnv.cleanup();
});

const me = () => testEnv.authenticatedContext("uidMe", { role: "user" }).firestore();
const other = () => testEnv.authenticatedContext("uidOther", { role: "user" }).firestore();
const admin = () => testEnv.authenticatedContext("uidAdmin", { role: "admin" }).firestore();
const superAdmin = () => testEnv.authenticatedContext("uidSuper", { role: "super_admin" }).firestore();
const guest = () => testEnv.unauthenticatedContext().firestore();

describe("socialGraph", () => {
  test("本人 get 自己的 graph：allow", async () => {
    await assertSucceeds(getDoc(doc(me(), "socialGraph", "uidMe")));
  });
  test("他人 get：deny", async () => {
    await assertFails(getDoc(doc(other(), "socialGraph", "uidMe")));
  });
  test.each([["管理員", admin], ["超級管理員", superAdmin]])("%s get 別人的 graph：deny（Q3 只有本人）", async (_l, db) => {
    await assertFails(getDoc(doc(db(), "socialGraph", "uidMe")));
  });
  test("未登入 get：deny", async () => {
    await assertFails(getDoc(doc(guest(), "socialGraph", "uidMe")));
  });
  test.each([["本人", me], ["他人", other], ["管理員", admin], ["超級管理員", superAdmin]])("%s list：deny", async (_l, db) => {
    await assertFails(getDocs(collection(db(), "socialGraph")));
  });
  test("本人 create／update／delete：deny", async () => {
    await assertFails(setDoc(doc(me(), "socialGraph", "uidNew"), { v: 2 }));
    await assertFails(setDoc(doc(me(), "socialGraph", "uidMe"), { v: 2, entries: { x: { f: true } } }));
    await assertFails(updateDoc(doc(me(), "socialGraph", "uidMe"), { v: 3 }));
    await assertFails(deleteDoc(doc(me(), "socialGraph", "uidMe")));
  });
  test("管理員寫：deny", async () => {
    await assertFails(updateDoc(doc(admin(), "socialGraph", "uidMe"), { v: 3 }));
    await assertFails(deleteDoc(doc(superAdmin(), "socialGraph", "uidMe")));
  });
});

describe("socialGraph/{uid}/meta/avatars", () => {
  test("本人 get：allow", async () => {
    await assertSucceeds(getDoc(doc(me(), "socialGraph", "uidMe", "meta", "avatars")));
  });
  test("他人／管理員 get：deny", async () => {
    await assertFails(getDoc(doc(other(), "socialGraph", "uidMe", "meta", "avatars")));
    await assertFails(getDoc(doc(admin(), "socialGraph", "uidMe", "meta", "avatars")));
  });
  test("本人 list：deny", async () => {
    await assertFails(getDocs(collection(me(), "socialGraph", "uidMe", "meta")));
  });
  test("本人寫：deny", async () => {
    await assertFails(setDoc(doc(me(), "socialGraph", "uidMe", "meta", "avatars"), { a: "b" }));
    await assertFails(deleteDoc(doc(me(), "socialGraph", "uidMe", "meta", "avatars")));
  });
});

describe("friendRequests 客戶端一律拒絕", () => {
  const IDS = [["申請者", me], ["被申請者", other], ["管理員", admin], ["超級管理員", superAdmin], ["訪客", guest]];
  test.each(IDS)("%s get／list：deny", async (_l, db) => {
    await assertFails(getDoc(doc(db(), "friendRequests", "uidMe__uidOther")));
    await assertFails(getDocs(collection(db(), "friendRequests")));
  });
  test.each(IDS)("%s create／update／delete：deny", async (_l, db) => {
    await assertFails(setDoc(doc(db(), "friendRequests", "uidOther__uidMe"), { status: "pending" }));
    await assertFails(updateDoc(doc(db(), "friendRequests", "uidMe__uidOther"), { status: "accepted" }));
    await assertFails(deleteDoc(doc(db(), "friendRequests", "uidMe__uidOther")));
  });
});

describe.each(INBOX_IDS)("收件匣伺服器專用 ID %s", (msgId) => {
  const ref = (db, uid = "uidMe") => doc(db, "users", uid, "inbox", msgId);
  test("本人 create：deny", async () => {
    await assertFails(setDoc(doc(me(), "users", "uidMe", "inbox", msgId.slice(0, 4) + "new"), { read: false }));
  });
  test("本人只改 read、readAt：allow", async () => {
    await assertSucceeds(updateDoc(ref(me()), { read: true, readAt: new Date() }));
  });
  test.each([
    ["meta", { meta: { count: 99 } }],
    ["typeName", { typeName: "系統" }],
    ["actionStatus", { actionStatus: "approved" }],
    ["read＋meta", { read: true, meta: { count: 0 } }],
  ])("本人改 %s：deny", async (_l, patch) => {
    await assertFails(updateDoc(ref(me()), patch));
  });
  test("本人 delete：allow", async () => {
    await assertSucceeds(deleteDoc(ref(me())));
  });
  test.each([["管理員", admin], ["超級管理員", superAdmin]])("%s 改 meta／actionStatus／typeName：deny（新）", async (_l, db) => {
    await assertFails(updateDoc(ref(db()), { meta: { count: 99 } }));
    await assertFails(updateDoc(ref(db()), { actionStatus: "approved" }));
    await assertFails(updateDoc(ref(db()), { typeName: "系統" }));
  });
  test.each([["管理員", admin], ["超級管理員", superAdmin]])("%s 只改 read、readAt：allow", async (_l, db) => {
    await assertSucceeds(updateDoc(ref(db()), { read: true, readAt: new Date() }));
  });
  test("未登入讀／改已讀：deny", async () => {
    await assertFails(getDoc(ref(guest())));
    await assertFails(updateDoc(ref(guest()), { read: true, readAt: new Date() }));
  });
  test("管理員 create：deny", async () => {
    await assertFails(setDoc(doc(admin(), "users", "uidMe", "inbox", msgId.slice(0, 4) + "admin"), { read: false }));
  });
  test("管理員 delete：allow", async () => {
    await assertSucceeds(deleteDoc(ref(admin())));
  });
  test("他人讀／改已讀：deny", async () => {
    await assertFails(getDoc(ref(other())));
    await assertFails(updateDoc(ref(other()), { read: true, readAt: new Date() }));
  });
});

describe("收件匣一般訊息（回歸）", () => {
  test.each(["FRQ_Upper", "Flw_20261208"])("大寫前綴 %s 也算伺服器專用：管理員改 meta deny", async (id) => {
    await testEnv.withSecurityRulesDisabled(async (c) => {
      await setDoc(doc(c.firestore(), "users", "uidMe", "inbox", id), { read: false, meta: {} });
    });
    await assertFails(updateDoc(doc(admin(), "users", "uidMe", "inbox", id), { meta: { count: 1 } }));
  });
  test("管理員改一般訊息任意欄位：allow（既有行為不變）", async () => {
    await assertSucceeds(updateDoc(doc(admin(), "users", "uidMe", "inbox", LEGACY_ID), {
      actionStatus: "approved", meta: { count: 2 }, typeName: "系統",
    }));
  });
  test("本人改一般訊息 actionStatus：deny（既有行為不變）", async () => {
    await assertFails(updateDoc(doc(me(), "users", "uidMe", "inbox", LEGACY_ID), { actionStatus: "approved" }));
  });
  test.each(["frqx_1", "xfrq_1", "flwx"])("前綴不完全相符的 %s 不算伺服器專用：管理員可改", async (id) => {
    await testEnv.withSecurityRulesDisabled(async (c) => {
      await setDoc(doc(c.firestore(), "users", "uidMe", "inbox", id), { read: false, meta: {} });
    });
    await assertSucceeds(updateDoc(doc(admin(), "users", "uidMe", "inbox", id), { meta: { count: 1 } }));
  });
});
