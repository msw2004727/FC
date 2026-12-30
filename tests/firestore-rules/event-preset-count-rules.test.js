"use strict";

// events.presetCount（已有人數）：建立時隨文件寫入；編輯時由 adjustEventCapacity 與 max 一起寫，
// 一般團主的編輯欄位白名單不含此欄。本檔固定這個分工；Rules 沒有為此修改。

const fs = require("fs");
const path = require("path");
const { initializeTestEnvironment, assertFails, assertSucceeds } = require("@firebase/rules-unit-testing");
const { doc, setDoc, updateDoc, deleteField, setLogLevel } = require("firebase/firestore");
const { fullEvent, profile, BASE_CAPS } = require("./t090a-fixtures");

const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8080").split(":");
const EVENT_ID = "ce_preset_001";
const payload = (overrides = {}) => ({ ...fullEvent(), id: EVENT_ID, clientRequestId: EVENT_ID, ...overrides });

jest.setTimeout(30000);
let env;

beforeAll(async () => {
  setLogLevel("error");
  env = await initializeTestEnvironment({
    projectId: "demo-event-preset-count-rules",
    firestore: {
      host, port: Number(port), rules: fs.readFileSync(path.resolve(__dirname, "../../firestore.rules"), "utf8"),
    },
  });
});
afterAll(async () => { if (env) await env.cleanup(); });
beforeEach(async () => { await env.clearFirestore(); });

async function seed(docs) {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    for (const [p, data] of Object.entries(docs)) await setDoc(doc(db, p), data);
  });
}
const as = (uid, role) => doc(env.authenticatedContext(uid, { role }).firestore(), "events", EVENT_ID);

const HOSTS = [
  ["一般用戶團主", "owner", "user"],
  ["一般用戶委託人", "other", "user"],
  ["教練團主", "coach1", "coach"],
];

describe.each(HOSTS)("%s", (_name, uid, role) => {
  beforeEach(async () => {
    await seed({
      ["users/" + uid]: profile(uid, { role }),
      "roleActivityCapabilities/user": { capabilities: BASE_CAPS },
      "rolePermissions/coach": { permissions: [] },
      ["events/" + EVENT_ID]: payload({ creatorUid: role === "coach" ? uid : "owner", presetCount: 3 }),
    });
  });

  test("直寫 max 允許", async () => {
    await assertSucceeds(updateDoc(as(uid, role), { max: 18 }));
  });

  test("直寫 presetCount 拒絕（單獨、與 max 一起、刪除）", async () => {
    await assertFails(updateDoc(as(uid, role), { presetCount: 2 }));
    await assertFails(updateDoc(as(uid, role), { max: 18, presetCount: 2 }));
    await assertFails(updateDoc(as(uid, role), { presetCount: deleteField() }));
  });
});

test("建立活動可帶 presetCount", async () => {
  await seed({
    "users/owner": profile("owner"),
    "roleActivityCapabilities/user": { capabilities: BASE_CAPS },
  });
  await assertSucceeds(setDoc(as("owner", "user"), payload({
    presetCount: 3, delegates: [], delegateUids: [], regionEnabled: false, region: "", cities: [],
  })));
});
