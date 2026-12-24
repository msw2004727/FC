"use strict";

// 模擬器測試用的操作。以 Node 原生 require 在主 realm 載入：真 Firestore SDK 只認主 realm 的交易 Promise。

const path = require("path");
const { createRequire } = require("module");

function assertEmulator(projectId) {
  if (!/^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || "")) {
    throw new Error("FIRESTORE_EMULATOR_HOST 未指向本機模擬器");
  }
  if (!String(projectId || "").startsWith("demo-")) throw new Error("project id 必須是 demo- 開頭");
}

function createOps(projectId) {
  assertEmulator(projectId);
  const fromFunctions = createRequire(path.resolve(__dirname, "..", "..", "functions", "index.js"));
  const adminApp = fromFunctions("firebase-admin/app");
  const adminFirestore = fromFunctions("firebase-admin/firestore");
  const { HttpsError } = fromFunctions("firebase-functions/v2/https");
  const { createIosAppConsent } = require("../../functions/ios-app-consent");
  const device = require("../../functions/ios-push-device");
  const { createAccountDeletionSelfHandler } = require("../../functions/account-deletion-self");

  const app = adminApp.initializeApp({ projectId }, "ios-push-device");
  const db = adminFirestore.getFirestore(app);
  const { FieldValue, FieldPath } = adminFirestore;
  const logger = { info() {}, warn() {}, error() {}, log() {} };
  const consent = createIosAppConsent({
    db, FieldValue, HttpsError, logger, listPushDeviceRefs: device.createListIosPushDeviceRefs(db),
  });
  const push = device.createIosPushDevice({
    db, FieldValue, HttpsError, logger, assertIosAppConsent: consent.assertIosAppConsent,
  });
  const crypto = require("crypto");
  // 真正的刪除申請流程（本卡不改它）；不注入 LINE 發送
  const deletion = createAccountDeletionSelfHandler({
    db,
    FieldValue,
    FieldPath,
    HttpsError,
    logger,
    now: () => Date.now(),
    randomBytes: crypto.randomBytes,
    randomInt: crypto.randomInt,
  });

  const call = (uid, data) => push.handler({ auth: uid ? { uid, token: {} } : null, data });

  return {
    db,
    call,
    withdrawConsent: (uid) => consent.handler({ auth: { uid, token: {} }, data: { action: "withdraw" } }),
    submitDeletion: (uid) => deletion({
      auth: { uid, token: {} }, data: { action: "submit", confirm: true, noticeVersion: "v2-20270115" },
    }),
    farewell: (uid) => device.markIosPushDevicesFarewell({ db, uid, logger }),
    close: () => adminApp.deleteApp(app),
  };
}

module.exports = { createOps, assertEmulator };
