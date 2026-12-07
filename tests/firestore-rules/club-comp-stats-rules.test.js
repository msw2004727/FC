"use strict";

// 俱樂部賽事數據投影（計畫書 v2.1 §3.3；顧問 §3.1365 第 3 點）：
// clubCompStats 俱樂部層級所有人可 get；clubCompMembers 帳號→數字只有登入者可 get；兩份都不開 list、用戶端一律不可寫。

const fs = require("fs");
const path = require("path");
const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require("@firebase/rules-unit-testing");
const {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
} = require("firebase/firestore");

const PROJECT_ID = "demo-rules-test";
const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8080").split(":");
const TEAM = "tm_1777000000000_abcdef";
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

afterAll(async () => {
  await testEnv.cleanup();
});

beforeEach(async () => {
  await testEnv.clearFirestore();
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "clubCompStats", TEAM), { schema: 1, version: 1, club: { comps: 1 } });
    await setDoc(doc(db, "clubCompMembers", TEAM), { schema: 1, version: 1, members: { u1: { reg: 1 } } });
    await setDoc(doc(db, "users", "admin1"), { role: "super_admin" });
  });
});

const guest = () => testEnv.unauthenticatedContext().firestore();
const member = () => testEnv.authenticatedContext("u1").firestore();
const superAdmin = () => testEnv.authenticatedContext("admin1", { role: "super_admin" }).firestore();

describe("clubCompStats（俱樂部層級，所有人可讀）", () => {
  test("未登入、登入都可 get", async () => {
    await assertSucceeds(getDoc(doc(guest(), "clubCompStats", TEAM)));
    await assertSucceeds(getDoc(doc(member(), "clubCompStats", TEAM)));
  });
  test("不開 list", async () => {
    await assertFails(getDocs(collection(guest(), "clubCompStats")));
    await assertFails(getDocs(collection(superAdmin(), "clubCompStats")));
  });
  test("用戶端不可寫（含超級管理員）", async () => {
    for (const db of [guest(), member(), superAdmin()]) {
      await assertFails(setDoc(doc(db, "clubCompStats", "tm_new"), { club: {} }));
      await assertFails(updateDoc(doc(db, "clubCompStats", TEAM), { version: 2 }));
      await assertFails(deleteDoc(doc(db, "clubCompStats", TEAM)));
    }
  });
});

describe("clubCompMembers（帳號→數字，只有登入者可讀）", () => {
  test("未登入不可 get；登入可 get", async () => {
    await assertFails(getDoc(doc(guest(), "clubCompMembers", TEAM)));
    await assertSucceeds(getDoc(doc(member(), "clubCompMembers", TEAM)));
  });
  test("不開 list", async () => {
    await assertFails(getDocs(collection(member(), "clubCompMembers")));
    await assertFails(getDocs(collection(superAdmin(), "clubCompMembers")));
  });
  test("用戶端不可寫（含超級管理員）", async () => {
    for (const db of [guest(), member(), superAdmin()]) {
      await assertFails(setDoc(doc(db, "clubCompMembers", "tm_new"), { members: {} }));
      await assertFails(updateDoc(doc(db, "clubCompMembers", TEAM), { version: 2 }));
      await assertFails(deleteDoc(doc(db, "clubCompMembers", TEAM)));
    }
  });
});
