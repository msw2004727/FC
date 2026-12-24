"use strict";

/**
 * iPhone App 推播常數與總開關讀取。
 *
 * 總開關放在現有控制文件 webPushControl/sender 的兩個欄位：
 *   iosMode    "off"｜"test"｜"on"；沒設定、值不對、讀不到一律視為 "off"
 *   iosTestUid "test" 時唯一可登記的會員代號（不放環境變數檔）
 */

const webPush = require("./web-push-config");

const DAY_MS = 24 * 60 * 60 * 1000;

const IOS_PUSH_COLLECTIONS = Object.freeze({ devices: "iosPushDevices", queue: "iosPushQueue" });
const IOS_PUSH_MODES = Object.freeze(["off", "test", "on"]);
const IOS_PUSH_MAX_DEVICES_PER_UID = 5;
const IOS_PUSH_REGISTER_REFRESH_SKIP_MS = DAY_MS;
const IOS_PUSH_REGISTER_WRITES_PER_UID_PER_DAY = 20;
const IOS_PUSH_DEVICE_RETENTION_MS = 120 * DAY_MS;
// 每日寫入計數沿用 webPushDaily（已列入刪除帳號位置表的自動過期項），以前綴區分
const IOS_PUSH_REGISTER_COUNTER_PREFIX = "iosreg_";

const IOS_PUSH_CALLABLE_OPTIONS = Object.freeze({
  region: "asia-east1",
  timeoutSeconds: 10,
  memory: "256MiB",
  maxInstances: 3,
});

const CLOSED = Object.freeze({ mode: "off", testUid: null });

function parseIosPushSwitch(data) {
  const mode = data && typeof data === "object" ? data.iosMode : undefined;
  if (!IOS_PUSH_MODES.includes(mode) || mode === "off") return { ...CLOSED };
  const testUid = typeof data.iosTestUid === "string" && data.iosTestUid ? data.iosTestUid : null;
  return { mode, testUid };
}

async function loadIosPushSwitch(db, logger) {
  try {
    const snap = await db.collection(webPush.WEB_PUSH_COLLECTIONS.control)
      .doc(webPush.WEB_PUSH_CONTROL_DOC_ID).get();
    return snap.exists ? parseIosPushSwitch(snap.data()) : { ...CLOSED };
  } catch (error) {
    logger.error("[iosPush] switch read failed", {
      errorCode: typeof error?.code === "number" ? error.code : null,
    });
    return { ...CLOSED };
  }
}

function isRegistrationOpenFor(pushSwitch, uid) {
  if (pushSwitch.mode === "on") return true;
  return pushSwitch.mode === "test" && !!pushSwitch.testUid && pushSwitch.testUid === uid;
}

module.exports = {
  IOS_PUSH_COLLECTIONS,
  IOS_PUSH_MODES,
  IOS_PUSH_MAX_DEVICES_PER_UID,
  IOS_PUSH_REGISTER_REFRESH_SKIP_MS,
  IOS_PUSH_REGISTER_WRITES_PER_UID_PER_DAY,
  IOS_PUSH_DEVICE_RETENTION_MS,
  IOS_PUSH_REGISTER_COUNTER_PREFIX,
  IOS_PUSH_CALLABLE_OPTIONS,
  parseIosPushSwitch,
  loadIosPushSwitch,
  isRegistrationOpenFor,
};
