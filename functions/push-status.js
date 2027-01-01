"use strict";

// 後台「推播通知設定」顯示用：只回推播總開關的狀態，不含會員資料，不寫入。
const { WEB_PUSH_COLLECTIONS, WEB_PUSH_CONTROL_DOC_ID, WEB_PUSH_SENDER_ENABLED } = require("./web-push-config");
const { parseIosPushSwitch } = require("./ios-push-config");

const PUSH_STATUS_PERMISSION = "admin.notif.entry";
const PUSH_STATUS_OPTIONS = Object.freeze({
  region: "asia-east1",
  timeoutSeconds: 15,
  memory: "256MiB",
  minInstances: 0,
  maxInstances: 2,
});

function createGetPushStatusHandler({ db, HttpsError, getCallerAccessContext, logger }) {
  return async function getPushStatus(request) {
    if (!request?.auth?.uid) throw new HttpsError("unauthenticated", "sign_in");
    const access = await getCallerAccessContext(request);
    if (access.hasPermission(PUSH_STATUS_PERMISSION) !== true) throw new HttpsError("permission-denied", "no_permission");

    let data;
    try {
      const snap = await db.collection(WEB_PUSH_COLLECTIONS.control).doc(WEB_PUSH_CONTROL_DOC_ID).get();
      data = snap.exists ? snap.data() || {} : {};
    } catch {
      // 讀不到就說讀不到，不可回成「關」
      logger.error("[pushStatus] read failed");
      throw new HttpsError("unavailable", "TRY_LATER");
    }
    const app = WEB_PUSH_SENDER_ENABLED === true && data.sendEnabled === true;
    const inbox = app && data.inboxPush === true;
    return { app, inbox, pm: inbox && data.pmPush === true, ios: app ? parseIosPushSwitch(data).mode : "off" };
  };
}

module.exports = { PUSH_STATUS_OPTIONS, PUSH_STATUS_PERMISSION, createGetPushStatusHandler };
