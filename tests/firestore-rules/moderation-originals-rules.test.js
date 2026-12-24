"use strict";

// 過濾保存的原文是伺服器專用：任何前端身分都不能讀、列、寫。

const fs = require("fs");
const path = require("path");
const {
  initializeTestEnvironment,
  assertFails,
} = require("@firebase/rules-unit-testing");
const { doc, getDoc, setDoc, deleteDoc, getDocs, collection } = require("firebase/firestore");

const rules = fs.readFileSync(path.join(__dirname, "../../firestore.rules"), "utf8");
const DOC = "moderationOriginals/target1";

jest.setTimeout(60000);

let env;

beforeAll(async () => {
  env = await initializeTestEnvironment({ projectId: "demo-rules-test", firestore: { rules } });
});

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, DOC), { authorUid: "authorUid", body: "x" });
    for (const [uid, role] of [["authorUid", "user"], ["adminUid", "admin"], ["superUid", "super_admin"]]) {
      await setDoc(doc(db, `users/${uid}`), { uid, role });
    }
  });
});

afterAll(async () => { if (env) await env.cleanup(); });

test.each([
  ["未登入", null],
  ["作者本人", ["authorUid", "user"]],
  ["管理員", ["adminUid", "admin"]],
  ["最高管理員", ["superUid", "super_admin"]],
])("%s：讀、列、寫、刪全部拒絕", async (_label, identity) => {
  const context = identity
    ? env.authenticatedContext(identity[0], { role: identity[1] })
    : env.unauthenticatedContext();
  const db = context.firestore();
  await assertFails(getDoc(doc(db, DOC)));
  await assertFails(getDocs(collection(db, "moderationOriginals")));
  await assertFails(setDoc(doc(db, DOC), { body: "y" }));
  await assertFails(setDoc(doc(db, "moderationOriginals/new"), { body: "y" }));
  await assertFails(deleteDoc(doc(db, DOC)));
});
