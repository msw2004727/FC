"use strict";

/**
 * iPhone App 推播裝置登記：真 Firestore 模擬器上的併發（各情境連跑 10 次）。
 *
 *   npx firebase emulators:exec --only firestore --project demo-ios-push \
 *     "npx jest tests/emulator/ios-push-device-emulator.test.js --runInBand"
 * 沒有本機模擬器位址或 project id 不是 demo- 開頭時直接失敗（不跳過）。
 */

const path = require("path");
const vm = require("vm");
const crypto = require("crypto");
const {
  ACCOUNT_DELETION_CONFIG_COLLECTION, ACCOUNT_DELETION_CONFIG_DOC,
} = require("../../functions/account-deletion-config");

const OPS_FILE = path.resolve(__dirname, "ios-push-device-emulator-ops.js");
const nativeRequire = vm.runInThisContext("process").getBuiltinModule("module").createRequire(OPS_FILE);

const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || "";
const PROJECT_ID = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "";
const RUNS = Array.from({ length: 10 }, (_, index) => index + 1);
const tally = {};
const count = (label) => { tally[label] = (tally[label] || 0) + 1; };

const fakeUid = () => `U${crypto.randomBytes(16).toString("hex")}`;
const fakeHex = () => crypto.randomBytes(32).toString("hex");
const hashOf = (code) => crypto.createHash("sha256").update(Buffer.from(code, "hex")).digest("hex");
const idOf = (token) => crypto.createHash("sha256").update(token).digest("hex").slice(0, 32);

jest.setTimeout(60000);

let ops;
let UID_A;
let UID_B;

beforeAll(() => {
  if (!/^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(EMULATOR_HOST)) {
    throw new Error("FIRESTORE_EMULATOR_HOST 未指向本機模擬器");
  }
  if (!PROJECT_ID.startsWith("demo-")) throw new Error("project id 必須是 demo- 開頭");
  ops = nativeRequire(OPS_FILE).createOps(PROJECT_ID);
});

afterAll(async () => {
  process.stdout.write(`併發結果分布 ${JSON.stringify(tally)}\n`);
  if (ops) await ops.close();
});

beforeEach(async () => {
  const res = await fetch(
    `http://${EMULATOR_HOST}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    { method: "DELETE" },
  );
  if (!res.ok) throw new Error("清空 emulator 失敗：" + res.status);
  UID_A = fakeUid();
  UID_B = fakeUid();
  await ops.db.collection("webPushControl").doc("sender").set({ iosMode: "on" });
  await ops.db.collection(ACCOUNT_DELETION_CONFIG_COLLECTION).doc(ACCOUNT_DELETION_CONFIG_DOC).set({ enabled: true });
  for (const uid of [UID_A, UID_B]) {
    await ops.db.collection("users").doc(uid).set({ role: "user" });
    await ops.db.collection("iosAppConsents").doc(uid)
      .set({ schema: 1, versions: { "ios-1": { acceptedAt: "seed", via: "in_app" } } });
  }
});

const register = (uid, token, code) => ops.call(uid, { action: "register", token, releaseHash: hashOf(code) });
const release = (token, code) => ops.call(null, { action: "release", deviceId: idOf(token), releaseCode: code });
const devices = async () => (await ops.db.collection("iosPushDevices").get()).docs.map((doc) => ({ id: doc.id, ...doc.data() }));

// 奇偶次交換先後，另錯開幾毫秒，讓兩種交錯順序都出現
function race(run, first, second) {
  const delayed = (fn, ms) => new Promise((resolve, rejectRun) => {
    setTimeout(() => fn().then(resolve, rejectRun), ms);
  });
  const gap = [0, 0, 3, 3, 10, 10, 25, 25, 60, 60][run - 1];
  const swap = run % 2 === 0;
  return Promise.allSettled([delayed(first, swap ? gap : 0), delayed(second, swap ? 0 : gap)]);
}
const statuses = (results) => results.map((r) => r.status);

test.each(RUNS)("A 登記→B 登記→A 的舊碼刪不掉 B 第 %i 次", async (run) => {
  const token = fakeHex();
  const codeA = fakeHex();
  const codeB = fakeHex();
  await register(UID_A, token, codeA);
  const results = await race(run, () => register(UID_B, token, codeB), () => release(token, codeA));
  expect(statuses(results)).toEqual(["fulfilled", "fulfilled"]);
  count(results[1].value.removed ? "換手:舊碼先刪掉自己的" : "換手:舊碼晚到、刪不掉");
  const rows = await devices();
  expect(rows).toHaveLength(1);
  expect(rows[0].uid).toBe(UID_B);
  await expect(release(token, codeA)).resolves.toEqual({ removed: false });
  expect(await devices()).toHaveLength(1);
});

test.each(RUNS)("同代號兩人同時登記只剩一人 第 %i 次", async (run) => {
  const token = fakeHex();
  const codes = { [UID_A]: fakeHex(), [UID_B]: fakeHex() };
  const results = await race(run, () => register(UID_A, token, codes[UID_A]), () => register(UID_B, token, codes[UID_B]));
  expect(statuses(results)).toEqual(["fulfilled", "fulfilled"]);
  const rows = await devices();
  expect(rows).toHaveLength(1);
  const winner = rows[0].uid;
  const loser = winner === UID_A ? UID_B : UID_A;
  count(winner === UID_A ? "同代號:甲贏" : "同代號:乙贏");
  expect(rows[0].releaseHash).toBe(hashOf(codes[winner]));
  await expect(release(token, codes[loser])).resolves.toEqual({ removed: false });
  await expect(release(token, codes[winner])).resolves.toEqual({ removed: true });
});

test.each(RUNS)("登記（換新解除碼）與解除同時 第 %i 次", async (run) => {
  const token = fakeHex();
  const oldCode = fakeHex();
  const newCode = fakeHex();
  await register(UID_A, token, oldCode);
  const results = await race(run, () => register(UID_A, token, newCode), () => release(token, oldCode));
  expect(statuses(results)).toEqual(["fulfilled", "fulfilled"]);
  count(results[1].value.removed ? "解除:先刪後重建" : "解除:舊碼已換掉");
  const rows = await devices();
  expect(rows).toHaveLength(1);
  expect(rows[0].releaseHash).toBe(hashOf(newCode));
});

test.each(RUNS)("同一人同時登記多台仍不超過 5 台 第 %i 次", async () => {
  for (let i = 0; i < 4; i += 1) await register(UID_A, fakeHex(), fakeHex());
  const results = await Promise.allSettled([1, 2, 3].map(() => register(UID_A, fakeHex(), fakeHex())));
  expect(statuses(results)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
  expect(await devices()).toHaveLength(5);
});

test.each(RUNS)("登記與申請刪除同時：之後不留可用裝置 第 %i 次", async (run) => {
  const token = fakeHex();
  const results = await race(
    run,
    () => register(UID_A, token, fakeHex()),
    // 之後的接線：申請成立後呼叫 farewell
    () => ops.submitDeletion(UID_A).then(() => ops.farewell(UID_A)),
  );
  expect(results[1].status).toBe("fulfilled");
  const rows = await devices();
  if (results[0].status === "rejected") {
    count("刪除:登記被拒");
    expect(results[0].reason.message).toBe("ACCOUNT_NOT_ELIGIBLE");
    expect(rows).toHaveLength(0);
  } else {
    count("刪除:登記先成功、改 farewell");
    expect(rows.map((row) => row.mode)).toEqual(["farewell"]);
  }
  await expect(register(UID_A, fakeHex(), fakeHex())).rejects.toMatchObject({ message: "ACCOUNT_NOT_ELIGIBLE" });
});

test.each(RUNS)("登記與撤回同意同時：撤回後不留裝置 第 %i 次", async (run) => {
  const results = await race(run, () => register(UID_A, fakeHex(), fakeHex()), () => ops.withdrawConsent(UID_A));
  expect(results[1].status).toBe("fulfilled");
  if (results[0].status === "rejected") {
    count("撤回:登記被拒");
    expect(results[0].reason.message).toBe("APP_CONSENT_REQUIRED");
  } else {
    count("撤回:登記先成功後被刪");
  }
  expect(await devices()).toHaveLength(0);
});
