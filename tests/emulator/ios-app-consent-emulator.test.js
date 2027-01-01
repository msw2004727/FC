"use strict";

/**
 * iPhone App 同意紀錄：真 Firestore 模擬器上的伺服器時間與併發（各情境連跑 10 次）。
 *
 *   npx firebase emulators:exec --only firestore --project demo-ios-consent \
 *     "npx jest tests/emulator/ios-app-consent-emulator.test.js --runInBand"
 * 沒有本機模擬器位址或 project id 不是 demo- 開頭時直接失敗（不跳過）。
 */

const path = require("path");
const vm = require("vm");

const OPS_FILE = path.resolve(__dirname, "ios-app-consent-emulator-ops.js");
const nativeRequire = vm.runInThisContext("process").getBuiltinModule("module").createRequire(OPS_FILE);

const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || "";
const PROJECT_ID = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "";
const UID = `U${"e1".repeat(16)}`;
const VERSION = "ios-1";
const LATEST = "ios-2";
const RUNS = Array.from({ length: 10 }, (_, index) => index + 1);
const tally = {};

jest.setTimeout(30000);

let ops;

beforeAll(() => {
  if (!/^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(EMULATOR_HOST)) {
    throw new Error("FIRESTORE_EMULATOR_HOST 未指向本機模擬器");
  }
  if (!PROJECT_ID.startsWith("demo-")) throw new Error("project id 必須是 demo- 開頭：" + PROJECT_ID);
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
  await ops.db.collection("users").doc(UID).set({ role: "user" });
});

const consentRef = () => ops.db.collection("iosAppConsents").doc(UID);
const consentData = async () => (await consentRef().get()).data();
const accept = () => ops.call(UID, { action: "accept", version: VERSION });
const withdraw = () => ops.call(UID, { action: "withdraw" });
const count = (label) => { tally[label] = (tally[label] || 0) + 1; };

// 奇偶次交換先後，另錯開幾毫秒，讓兩種交錯順序都出現
async function race(run, first, second) {
  const delayed = (fn, ms) => new Promise((resolve, rejectRun) => {
    setTimeout(() => fn().then(resolve, rejectRun), ms);
  });
  const gap = [0, 0, 3, 3, 10, 10, 25, 25, 60, 60][run - 1];
  const swap = run % 2 === 0;
  const results = await Promise.allSettled([delayed(first, swap ? gap : 0), delayed(second, swap ? 0 : gap)]);
  return results;
}

test("時間由伺服器寫入", async () => {
  const before = Date.now();
  await accept();
  const doc = await consentData();
  const acceptedAt = doc.versions[VERSION].acceptedAt.toMillis();
  expect(acceptedAt).toBeGreaterThanOrEqual(before - 5000);
  expect(acceptedAt).toBeLessThanOrEqual(Date.now() + 5000);
  expect(doc.updatedAt.toMillis()).toBe(acceptedAt);
});

test.each(RUNS)("撤回與同意同時（原本已同意）第 %i 次", async (run) => {
  await accept();
  const original = (await consentData()).versions[VERSION].acceptedAt.toMillis();
  const results = await race(run, withdraw, accept);
  expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
  const doc = await consentData();
  expect(Object.keys(doc.versions)).toEqual([VERSION]);
  const time = doc.versions[VERSION].acceptedAt.toMillis();
  if (doc.withdrawnAt) {
    count("已同意起點:最後已撤回");
    expect(time).toBe(original);
    expect(doc.writeQuota.count).toBe(2);
  } else {
    count("已同意起點:最後已同意");
    expect(time).toBeGreaterThan(original);
    expect(doc.writeQuota.count).toBe(3);
  }
});

test.each(RUNS)("撤回與裝置登記同時：撤回後不留代號 第 %i 次", async (run) => {
  await accept();
  const [withdrawn, registered] = await race(run, withdraw, () => ops.registerDevice(UID, "d1"));
  expect(withdrawn.status).toBe("fulfilled");
  if (registered.status === "rejected") {
    count("登記:被拒");
    expect(registered.reason.message).toBe("APP_CONSENT_REQUIRED");
  } else {
    count("登記:先成功後被撤回刪除");
  }
  expect((await consentData()).withdrawnAt).toBeDefined();
  expect((await ops.db.collection("iosPushDevices").get()).size).toBe(0);
});

test.each(RUNS)("兩支手機同時同意 第 %i 次", async (run) => {
  const results = await race(run, accept, accept);
  expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
  for (const result of results) {
    expect(result.value).toEqual({
      accepted: true, currentVersion: VERSION, latestVersion: LATEST, latestAccepted: false, latestDeferred: false,
    });
  }
  const doc = await consentData();
  expect(Object.keys(doc.versions)).toEqual([VERSION]);
  expect(doc.writeQuota.count).toBe(1);
  expect(doc.versions[VERSION].acceptedAt.toMillis()).toBe(doc.updatedAt.toMillis());
  count("兩支手機:只寫一次");
});

test.each(RUNS)("一支同意第一版、一支同意第二版：第二版有效，登入照樣有效 第 %i 次", async (run) => {
  const results = await race(run, accept, () => ops.call(UID, { action: "accept", version: LATEST }));
  expect(results.map((r) => [r.status, r.value?.accepted])).toEqual([["fulfilled", true], ["fulfilled", true]]);
  expect(results[1].value.latestAccepted).toBe(true);
  expect(Object.keys((await consentData()).versions)).toContain(LATEST);
  await expect(ops.call(UID, { action: "status" })).resolves.toMatchObject({ accepted: true, latestAccepted: true });
  count("兩版同時:第二版有效");
});

test.each(RUNS)("同意與執行刪除同時：最後沒有紀錄 第 %i 次", async (run) => {
  await ops.db.collection("accountDeletionRequests").doc(UID).set({ state: "awaiting_confirmation", manualFrom: null });
  const [accepted, executed] = await race(run, accept, () => ops.executeDeletion(UID));
  expect(executed.status).toBe("fulfilled");
  if (accepted.status === "rejected") {
    count("刪除:同意被拒");
    expect(accepted.reason.message).toBe("ACCOUNT_NOT_ELIGIBLE");
  } else {
    count("刪除:同意先成功後被刪");
  }
  expect((await consentRef().get()).exists).toBe(false);
  await expect(accept()).rejects.toMatchObject({ message: "ACCOUNT_NOT_ELIGIBLE" });
  expect((await consentRef().get()).exists).toBe(false);
});
