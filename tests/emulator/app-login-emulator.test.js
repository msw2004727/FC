"use strict";

/**
 * App 登入在真 Firestore／Auth 模擬器上的併發（各情境連跑 10 次）。
 *
 *   npx firebase emulators:exec --only firestore,auth --project demo-app-login \
 *     "npx jest tests/emulator/app-login-emulator.test.js --runInBand"
 * 沒有本機模擬器位址、project id 不是 demo- 開頭、或設了 GOOGLE_APPLICATION_CREDENTIALS 時直接失敗（不跳過）。
 */

const crypto = require("crypto");
const path = require("path");
const vm = require("vm");

const OPS_FILE = path.resolve(__dirname, "app-login-emulator-ops.js");
const nativeRequire = vm.runInThisContext("process").getBuiltinModule("module").createRequire(OPS_FILE);

const LOCAL = /^(127\.0\.0\.1|localhost|\[::1\]):\d+$/;
const FIRESTORE_HOST = process.env.FIRESTORE_EMULATOR_HOST || "";
const AUTH_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || "";
const PROJECT_ID = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "";
const RUNS = 10;
const tally = {};

jest.setTimeout(120000);

let ops;

beforeAll(() => {
  if (!LOCAL.test(FIRESTORE_HOST)) throw new Error("FIRESTORE_EMULATOR_HOST 未指向本機模擬器");
  if (!LOCAL.test(AUTH_HOST)) throw new Error("FIREBASE_AUTH_EMULATOR_HOST 未指向本機模擬器");
  if (!PROJECT_ID.startsWith("demo-")) throw new Error("project id 必須是 demo- 開頭：" + PROJECT_ID);
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) throw new Error("請清空 GOOGLE_APPLICATION_CREDENTIALS 再跑（憑證隔離）");
  ops = nativeRequire(OPS_FILE).createOps(PROJECT_ID);
});

afterAll(async () => {
  process.stdout.write(`併發結果分布 ${JSON.stringify(tally)}\n`);
  if (ops) await ops.close();
});

async function reset() {
  for (const url of [
    `http://${FIRESTORE_HOST}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    `http://${AUTH_HOST}/emulator/v1/projects/${PROJECT_ID}/accounts`,
  ]) {
    const res = await fetch(url, { method: "DELETE" });
    if (!res.ok) throw new Error("清空 emulator 失敗：" + res.status);
  }
  await ops.db.collection("appleAuthConfig").doc("runtime").set({ enabled: true });
}

async function repeat(run) {
  for (let round = 0; round < RUNS; round += 1) {
    await reset();
    await run(round);
  }
}

const newSub = () => `001.${crypto.randomBytes(12).toString("hex")}`;
const newLineUid = () => `U${crypto.randomBytes(16).toString("hex")}`;
const count = label => { tally[label] = (tally[label] || 0) + 1; };
const messages = results => results.map(r => (r.status === "fulfilled" ? "ok" : r.reason.message)).sort();
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const gapOf = round => [0, 1, 5, 10, 20, 35, 50, 75, 110, 160][round];

async function assertOneMember() {
  const identities = await ops.list("appleIdentities");
  const sources = await ops.list("authSources");
  const consents = await ops.list("iosAppConsents");
  expect(identities).toHaveLength(1);
  expect(identities[0].state).toBe("active");
  expect(sources.map(doc => doc.id)).toEqual([identities[0].uid]);
  expect(consents.map(doc => doc.id)).toEqual([identities[0].uid]);
  const user = await ops.authUser(identities[0].uid);
  expect(user.customClaims).toEqual({ role: "user", authSource: "apple" });
  return identities[0].uid;
}

test("同一 Apple 身分兩個同時的首次登入", () => repeat(async () => {
  const sub = newSub();
  const results = await Promise.allSettled([1, 2].map(() => ops.apple(ops.appleRequest(sub, true))));
  expect(messages(results)).toEqual(["ok", "ok"]);
  await assertOneMember();
}));

test("同一票券同時送兩次只有一次成功（Apple）", () => repeat(async () => {
  const request = ops.appleRequest(newSub(), true);
  const results = await Promise.allSettled([ops.apple(request), ops.apple(request)]);
  expect(messages(results)).toEqual(["LOGIN_EXPIRED", "ok"]);
  await assertOneMember();
}));

test("同一票券同時送兩次只有一次成功（LINE）", () => repeat(async () => {
  const uid = newLineUid();
  const request = ops.lineRequest(uid);
  const results = await Promise.allSettled([ops.line(request), ops.line(request)]);
  expect(messages(results)).toEqual(["LOGIN_EXPIRED", "ok"]);
  expect((await ops.list("iosAppConsents")).map(doc => doc.id)).toEqual([uid]);
}));

test("分流後兩台裝置同時送 createNew → 同一代號", () => repeat(async () => {
  const sub = newSub();
  const devices = [ops.appleRequest(sub), ops.appleRequest(sub)];
  for (const request of devices) {
    await expect(ops.apple(request)).resolves.toEqual({ needsChoice: true });
    request.data.createNew = true;
  }
  const results = await Promise.allSettled(devices.map(request => ops.apple(request)));
  expect(messages(results)).toEqual(["ok", "ok"]);
  await assertOneMember();
}));

// 不論先後：案件進入執行之後寫下的同意紀錄會留著，所以結束時必須沒有任何同意紀錄。
test("登入與開始執行刪除同時（LINE）", () => repeat(async round => {
  const uid = newLineUid();
  await ops.line(ops.lineRequest(uid));
  const request = ops.lineRequest(uid);
  const [login, start] = await Promise.allSettled([
    wait(round % 2 ? gapOf(round) : 0).then(() => ops.line(request)),
    wait(round % 2 ? 0 : gapOf(round)).then(() => ops.startDeletion(uid)),
  ]);
  expect(start.status).toBe("fulfilled");
  count(`執行刪除×LINE:${messages([login])[0]}`);
  if (login.status === "rejected") expect(["ACCOUNT_DELETION_IN_PROGRESS"]).toContain(login.reason.message);
  expect(await ops.list("iosAppConsents")).toEqual([]);
  expect((await ops.authUser(uid)).disabled).toBe(true);
}));

test("登入與開始執行刪除同時（Apple）", () => repeat(async round => {
  const sub = newSub();
  await ops.apple(ops.appleRequest(sub, true));
  const uid = await assertOneMember();
  const request = ops.appleRequest(sub);
  const [login, start] = await Promise.allSettled([
    wait(round % 2 ? gapOf(round) : 0).then(() => ops.apple(request)),
    wait(round % 2 ? 0 : gapOf(round)).then(() => ops.startDeletion(uid)),
  ]);
  expect(start.status).toBe("fulfilled");
  count(`執行刪除×Apple:${messages([login])[0]}`);
  if (login.status === "rejected") expect(["ACCOUNT_DELETION_IN_PROGRESS"]).toContain(login.reason.message);
  expect(await ops.list("iosAppConsents")).toEqual([]);
  expect((await ops.authUser(uid)).disabled).toBe(true);
}));

test("登入與最後一筆交易同時（Apple）：被拒或全新會員，不留半套", () => repeat(async round => {
  const sub = newSub();
  await ops.apple(ops.appleRequest(sub, true));
  const oldUid = await assertOneMember();
  await ops.startDeletion(oldUid);
  await ops.auth.deleteUser(oldUid);

  const request = ops.appleRequest(sub, true);
  const [login, finish] = await Promise.allSettled([
    wait(round % 2 ? gapOf(round) : 0).then(() => ops.apple(request)),
    wait(round % 2 ? 0 : gapOf(round)).then(() => ops.finishDeletion(oldUid)),
  ]);
  expect(finish.status).toBe("fulfilled");
  count(`收尾×Apple:${messages([login])[0]}`);
  expect(await ops.authUser(oldUid)).toBeNull();
  if (login.status === "fulfilled") {
    expect(await assertOneMember()).not.toBe(oldUid);
  } else {
    expect(["ACCOUNT_DELETION_IN_PROGRESS", "LOGIN_EXPIRED", "TRY_LATER"]).toContain(login.reason.message);
    for (const collection of ["appleIdentities", "authSources", "iosAppConsents"]) {
      expect(await ops.list(collection)).toEqual([]);
    }
  }
}));

test("登入與最後一筆交易同時（LINE）：被拒，或完成後的全新登入", () => repeat(async round => {
  const uid = newLineUid();
  await ops.line(ops.lineRequest(uid));
  await ops.startDeletion(uid);
  await ops.auth.deleteUser(uid);

  const request = ops.lineRequest(uid);
  const [login, finish] = await Promise.allSettled([
    wait(round % 2 ? gapOf(round) : 0).then(() => ops.line(request)),
    wait(round % 2 ? 0 : gapOf(round)).then(() => ops.finishDeletion(uid)),
  ]);
  expect(finish.status).toBe("fulfilled");
  count(`收尾×LINE:${messages([login])[0]}`);
  const consents = await ops.list("iosAppConsents");
  if (login.status === "fulfilled") {
    expect(await ops.authUser(uid)).not.toBeNull();
    expect(consents.map(doc => doc.id)).toEqual([uid]);
  } else {
    expect(login.reason.message).toBe("ACCOUNT_DELETION_IN_PROGRESS");
    expect(await ops.authUser(uid)).toBeNull();
    expect(consents).toEqual([]);
  }
}));
