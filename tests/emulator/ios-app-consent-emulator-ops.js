"use strict";

// 模擬器測試用的併發操作。以 Node 原生 require 在主 realm 載入：真 Firestore SDK 只認主 realm 的交易 Promise。

const path = require("path");
const { createRequire } = require("module");

const fromFunctions = createRequire(path.resolve(__dirname, "..", "..", "functions", "index.js"));
const adminApp = fromFunctions("firebase-admin/app");
const adminFirestore = fromFunctions("firebase-admin/firestore");
const { HttpsError } = fromFunctions("firebase-functions/v2/https");
const { createIosAppConsent } = require("../../functions/ios-app-consent");

const DEVICES = "iosPushDevices";

function createOps(projectId) {
  const app = adminApp.initializeApp({ projectId });
  const db = adminFirestore.getFirestore(app);
  const logger = { info() {}, warn() {}, error() {}, log() {} };
  const api = createIosAppConsent({
    db,
    FieldValue: adminFirestore.FieldValue,
    HttpsError,
    logger,
    listPushDeviceRefs: async (tx, uid) => {
      const snap = await tx.get(db.collection(DEVICES).where("uid", "==", uid));
      return snap.docs.map((doc) => doc.ref);
    },
  });

  const call = (uid, data) => api.handler({ auth: { uid, token: {} }, data });

  return {
    db,
    call,
    close: () => adminApp.deleteApp(app),
    // 模擬之後的裝置登記：同一筆交易內先檢查同意、再寫代號
    registerDevice: (uid, id) => db.runTransaction(async (tx) => {
      await api.assertIosAppConsent(tx, uid);
      tx.set(db.collection(DEVICES).doc(id), { uid });
    }),
    // 模擬開始執行刪除：申請改執行中，接著（比正式流程的等待更嚴格地）立刻刪掉同意紀錄
    async executeDeletion(uid) {
      const requestRef = db.collection("accountDeletionRequests").doc(uid);
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(requestRef);
        tx.update(requestRef, { state: "executing", previous: snap.data().state });
      });
      await db.collection("users").doc(uid).update({ accountDeletionExecuting: true });
      await db.collection("iosAppConsents").doc(uid).delete();
    },
  };
}

module.exports = { createOps };
