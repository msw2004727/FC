/**
 * 3b 審查專用登入：storage.rules 三條寫入的審查帳號判斷（站長 12-14；顧問 §3.1740）。
 * §3.2001／§3.2002 起：未過期審查帳號比照一般會員可以上傳；過期、或 reviewer 不是布林 true 時拒；
 * Storage 不讀主庫開關（只看到期時間）。沒有 reviewer key 的一般使用者照舊；公開讀取不變。
 * 只用本機模擬器（demo- 專案）。
 */
const fs = require("fs");
const path = require("path");
const { initializeTestEnvironment, assertFails, assertSucceeds } = require("@firebase/rules-unit-testing");
const { ref, uploadBytes, getMetadata } = require("firebase/storage");

const PROJECT_ID = "demo-3b-storage-reviewer";
const RULES_PATH = path.resolve(__dirname, "..", "..", "storage.rules");
const [host, port] = (process.env.FIREBASE_STORAGE_EMULATOR_HOST || "127.0.0.1:9199").split(":");
const PNG = new Uint8Array([137, 80, 78, 71]);
const PDF = new Uint8Array([37, 80, 68, 70]);
let env;
let seq = 0;

jest.setTimeout(60000);

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    storage: { host, port: Number(port), rules: fs.readFileSync(RULES_PATH, "utf8") },
  });
});
afterAll(async () => { if (env) await env.cleanup(); });

const live = () => ({ reviewer: true, reviewerExpiresAt: Date.now() + 3600e3, role: "reviewer" });
const expired = () => ({ reviewer: true, reviewerExpiresAt: Date.now() - 60e3, role: "reviewer" });
const st = (uid, claims) => env.authenticatedContext(uid, claims).storage();
const pdfName = () => ("A".repeat(14) + String(100000 + (++seq))).slice(-20) + ".pdf";

const UPLOADS = [
  ["第二身份頭像", uid => `images/users/${uid}/identities/secondary/a_${++seq}.png`, PNG, "image/png"],
  ["一般圖片", () => `images/events/rv_${++seq}.png`, PNG, "image/png"],
  ["補充規則 PDF 暫存", uid => `uploads/pdf/${uid}/${pdfName()}`, PDF, "application/pdf"],
];

describe.each(UPLOADS)("%s", (_label, name, bytes, contentType) => {
  test("沒有 reviewer key 的一般使用者可以上傳", async () => {
    await assertSucceeds(uploadBytes(ref(st("u_plain", {}), name("u_plain")), bytes, { contentType }));
  });
  test("reviewer 為 false 時當一般使用者", async () => {
    await assertSucceeds(uploadBytes(ref(st("u_false", { reviewer: false }), name("u_false")), bytes, { contentType }));
  });
  test("未過期的審查帳號可以上傳（比照一般會員）", async () => {
    await assertSucceeds(uploadBytes(ref(st("u_rv", live()), name("u_rv")), bytes, { contentType }));
  });
  test("過期的審查帳號不能上傳", async () => {
    await assertFails(uploadBytes(ref(st("u_rv_exp", expired()), name("u_rv_exp")), bytes, { contentType }));
  });
  test("reviewerExpiresAt 不是數字時不能上傳", async () => {
    await assertFails(uploadBytes(ref(st("u_rv_str", { ...live(), reviewerExpiresAt: String(Date.now() + 3600e3) }), name("u_rv_str")), bytes, { contentType }));
  });
  test("reviewer 為字串 \"true\" 也當審查帳號", async () => {
    await assertFails(uploadBytes(ref(st("u_rv2", { reviewer: "true" }), name("u_rv2")), bytes, { contentType }));
  });
});

test("主頭像路徑：審查帳號不適用，一般的 Apple 登入帳號可以上傳", async () => {
  const p = uid => `images/users/${uid}/identities/main/avatar_1760000000000`;
  const meta = { contentType: "image/png" };
  await assertSucceeds(uploadBytes(ref(st("u_main", { authSource: "apple" }), p("u_main")), PNG, meta));
  await assertFails(uploadBytes(ref(st("u_main_rv", { authSource: "apple", ...live() }), p("u_main_rv")), PNG, meta));
});

test("審查帳號仍可讀公開圖片（公開讀取不變）", async () => {
  const p = `images/events/pub_${++seq}.png`;
  await env.withSecurityRulesDisabled(async ctx => { await uploadBytes(ref(ctx.storage(), p), PNG, { contentType: "image/png" }); });
  await assertSucceeds(getMetadata(ref(st("u_rv3", live()), p)));
});
