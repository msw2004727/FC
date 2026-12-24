"use strict";

/**
 * index.js 的 iPhone App 推播接線：整份 index.js 載入，確認匯出、選項、同意紀錄共用與撤回時刪裝置。
 */

const crypto = require("crypto");
const { loadFunctionsIndex, createFakeFirestore, FakeTimestamp, HttpsError } = require("./registration-callable-harness");
const { IOS_PUSH_CALLABLE_OPTIONS } = require("../../functions/ios-push-config");

const tagged = (...args) => Object.assign(args[args.length - 1], {
  __options: args.length > 1 ? args[0] : undefined,
});

const { exports: fnExports, harness } = loadFunctionsIndex({
  stubs: {
    "firebase-functions/v2/https": { onCall: tagged, onRequest: tagged, HttpsError },
    "firebase-functions/v2/scheduler": { onSchedule: tagged },
    "firebase-functions/v2/firestore": {
      onDocumentCreated: tagged,
      onDocumentWritten: tagged,
      onDocumentDeleted: tagged,
      onDocumentWrittenWithAuthContext: tagged,
    },
  },
});

const uid = `U${crypto.randomBytes(16).toString("hex")}`;
const call = (name, data, who = uid) => fnExports[name]({
  auth: who ? { uid: who, token: {} } : null, data, rawRequest: { headers: {}, ip: "203.0.113.9" },
});
const consent = { schema: 1, versions: { "ios-1": { acceptedAt: "t", via: "in_app" } }, updatedAt: "t" };
const registerData = () => ({
  action: "register",
  token: crypto.randomBytes(32).toString("hex"),
  releaseHash: crypto.randomBytes(32).toString("hex"),
});
const deviceKeys = (fake) => fake.state.writes.filter((w) => w.path.startsWith("iosPushDevices/"));

test("iosPushDevice 已匯出，選項照常數，不綁任何密鑰", () => {
  expect(fnExports.iosPushDevice.__options).toEqual({ ...IOS_PUSH_CALLABLE_OPTIONS });
  expect(fnExports.iosPushDevice.__options.secrets).toBeUndefined();
});

test("登記要先有後端的同意紀錄；撤回同意時本人裝置一起刪", async () => {
  harness.current = createFakeFirestore({
    "webPushControl/sender": { iosMode: "on" },
    [`users/${uid}`]: { role: "user" },
    "iosPushDevices/other": { uid: "U_TEST_other", mode: "normal" },
  });
  await expect(call("iosPushDevice", registerData())).rejects.toMatchObject({ message: "APP_CONSENT_REQUIRED" });
  expect(deviceKeys(harness.current)).toEqual([]);

  await call("iosAppConsent", { action: "accept", version: "ios-1" });
  await expect(call("iosPushDevice", registerData())).resolves.toEqual({ ok: true });
  const [written] = deviceKeys(harness.current);

  await call("iosAppConsent", { action: "withdraw" });
  expect(harness.current.has(written.path)).toBe(false);
  expect(harness.current.has("iosPushDevices/other")).toBe(true);
});

test("test 動作的角色取自會員文件", async () => {
  const seed = (role) => ({
    "webPushControl/sender": { iosMode: "test", iosTestUid: uid },
    [`users/${uid}`]: { role },
    [`iosAppConsents/${uid}`]: consent,
    "iosPushDevices/d1": { uid, token: "a".repeat(64), mode: "normal", expireAt: FakeTimestamp.fromMillis(Date.now() + 86400000) },
  });
  harness.current = createFakeFirestore(seed("admin"));
  await expect(call("iosPushDevice", { action: "test" })).rejects.toMatchObject({ message: "IOS_PUSH_TEST_DENIED" });
  harness.current = createFakeFirestore(seed("super_admin"));
  await expect(call("iosPushDevice", { action: "test" })).resolves.toEqual({ ok: true });
});

test("APNS_AUTH_KEY 只綁 sendIosPushFromQueue，用文字名稱、不經 defineSecret", () => {
  const holders = Object.keys(fnExports).filter((name) => (fnExports[name].__options?.secrets || [])
    .some((secret) => (typeof secret === "string" ? secret : secret.name) === "APNS_AUTH_KEY"));
  expect(holders).toEqual(["sendIosPushFromQueue"]);
  expect(fnExports.sendIosPushFromQueue.__options).toEqual({
    document: "iosPushQueue/{queueId}", region: "asia-east1", secrets: ["APNS_AUTH_KEY"], minInstances: 0,
    maxInstances: 2, cpu: 1, concurrency: 20, timeoutSeconds: 60, memory: "256MiB", retry: false,
  });
  const source = require("fs").readFileSync(require.resolve("../../functions/index.js"), "utf8");
  expect(source).not.toMatch(/defineSecret\(\s*["']APNS_AUTH_KEY/);
});
