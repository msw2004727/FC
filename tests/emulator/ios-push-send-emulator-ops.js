"use strict";

// 模擬器測試用的發送端操作。以 Node 原生 require 在主 realm 載入：真 Firestore SDK 只認主 realm 的交易 Promise。
// 對外服務（Apple、網頁推播服務）一律用本檔的假件；金鑰當場產生、不落檔。

const path = require("path");
const crypto = require("crypto");
const { createRequire } = require("module");
const { assertEmulator } = require("./ios-push-device-emulator-ops");

function createOps(projectId) {
  assertEmulator(projectId);
  const fromFunctions = createRequire(path.resolve(__dirname, "..", "..", "functions", "index.js"));
  const adminApp = fromFunctions("firebase-admin/app");
  const adminFirestore = fromFunctions("firebase-admin/firestore");
  const webPushLibrary = fromFunctions("web-push");
  const config = require("../../functions/web-push-config");
  const validate = require("../../functions/web-push-validate");
  const { createSendWebPushFromQueueHandler } = require("../../functions/web-push-sender");
  const { createSendIosPushFromQueueHandler } = require("../../functions/ios-push-sender");
  const { enqueueWebFallback } = require("../../functions/ios-push-route");
  const { createIosPushEventNotice } = require("../../functions/ios-push-event-notice");

  const app = adminApp.initializeApp({ projectId }, "ios-push-send");
  const db = adminFirestore.getFirestore(app);
  const { FieldValue, Timestamp } = adminFirestore;

  const vapid = webPushLibrary.generateVAPIDKeys();
  const settings = {
    ...config,
    WEB_PUSH_VAPID_PUBLIC_KEY: vapid.publicKey,
    WEB_PUSH_VAPID_KEY_ID: validate.computeVapidKeyId(vapid.publicKey),
  };
  const apnsKey = JSON.stringify({
    keyId: "K".repeat(10),
    teamId: "T".repeat(10),
    privateKey: crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" })
      .privateKey.export({ type: "pkcs8", format: "pem" }),
  });

  const counters = { apple: 0, web: 0 };
  const errors = [];
  let appleResult = "accepted";
  const logger = { info() {}, warn() {}, log() {}, error: (...args) => errors.push(args) };

  const iosHandler = createSendIosPushFromQueueHandler({
    db,
    FieldValue,
    logger,
    getKeyText: () => apnsKey,
    createClient: () => ({
      async send() {
        counters.apple += 1;
        const rejected = appleResult === "rejected";
        return { result: appleResult, status: rejected ? 429 : 200, reason: "", timestamp: null };
      },
      close() {},
    }),
  });
  const webHandler = createSendWebPushFromQueueHandler({
    db,
    FieldValue,
    logger,
    settings,
    getPrivateKey: () => vapid.privateKey,
    loadWebPush: () => ({
      generateRequestDetails: (subscription) => ({ endpoint: subscription.endpoint, headers: {}, body: null }),
    }),
    requestImpl: (_url, _options, onResponse) => ({
      on() {},
      write() {},
      end() {
        counters.web += 1;
        onResponse({ statusCode: 201, on() {}, resume() {} });
      },
    }),
  });

  // 關係檢查另有單元測試；這裡固定放行，只看寫入端的去重與上限
  const eventNotice = createIosPushEventNotice({
    db,
    FieldValue,
    logger,
    decide: async () => ({ outcome: "allow" }),
    queries: {},
    findRecipient: async (uid) => ({ docId: uid, data: { uid } }),
    authUidOf: (found) => found.docId,
    getEvent: (eventId) => db.collection("events").doc(eventId).get(),
  });

  const trigger = async (handler, collection, id) => {
    const snap = await db.collection(collection).doc(id).get();
    return () => handler({ data: snap });
  };

  return {
    db,
    Timestamp,
    settings,
    counters,
    errors,
    reset() {
      counters.apple = 0;
      counters.web = 0;
      errors.length = 0;
      appleResult = "accepted";
    },
    setAppleResult(value) { appleResult = value; },
    iosTrigger: (id) => trigger(iosHandler, "iosPushQueue", id),
    webTrigger: (id) => trigger(webHandler, "webPushQueue", id),
    enqueueWebFallback: (queueId) => enqueueWebFallback({ db, queueId }),
    notifyCancelled: (recipientUid, eventId) => eventNotice.notify({
      source: "template:event_cancelled", data: { eventId }, callerUid: "host", callerRole: "user", recipientUid,
    }),
    close: () => adminApp.deleteApp(app),
  };
}

module.exports = { createOps };
