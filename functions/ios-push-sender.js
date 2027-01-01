"use strict";

/**
 * iPhone App 推播發送函式 sendIosPushFromQueue 的處理器（iosPushQueue/{queueId} onCreate）。
 * - 全專案只有它綁 APNS_AUTH_KEY；沒有金鑰或格式不對就不送。
 * - 交易內 pending → claimed 才送（同一份文件第二次觸發不再送）。超過 30 分鐘不送。
 * - 送前再查總開關、本人可用裝置、是否申請刪除帳號、補充說明同意狀態。
 * - 活動取消、時間地點改變（source eventNotice）只有 App 推播，不補網頁推播。
 * - 站內信須先確認最新版同意才可發送或補送，其他網頁種類沿用原補送規則。
 * - 紀錄與佇列結果只有：成敗、固定原因、狀態碼、台數。
 */

const config = require("./ios-push-config");
const webPush = require("./web-push-config");
const apns = require("./ios-push-apns-client");
const { isUsableIosPushDevice, hasIosPushConsent } = require("./ios-push-device");
const { safeIosPushPath, enqueueWebFallback } = require("./ios-push-route");
const { isValidThreadKey } = require("./web-push-validate");
const { recheckPmQueue } = require("./pm-push");

const LOG_PROCESSED = "[iosPush] processed";
const LOG_ERROR = "[iosPush] error";
const BAD_TOKEN_REASONS = Object.freeze(["BadDeviceToken", "DeviceTokenNotForTopic"]);
const BAD_TOKEN_CONFIRM_MS = 24 * 60 * 60 * 1000;
// 函式上限 60 秒，留時間寫結果與改送
const SEND_BUDGET_MS = 40 * 1000;

const toMillis = (value) => {
  if (value && typeof value.toMillis === "function") return value.toMillis();
  return value instanceof Date ? value.getTime() : Number.NaN;
};
const safeCode = (raw) => {
  const text = typeof raw === "number" ? String(raw) : (typeof raw === "string" ? raw : "");
  return /^[A-Za-z0-9_-]{1,64}$/.test(text) ? text : "unknown";
};
const truncate = (value, max) => Array.from(String(value)).slice(0, max).join("");

function buildIosPushPayload({ title, body, path, releaseHash }) {
  return JSON.stringify({
    aps: {
      alert: {
        title: truncate(title, webPush.WEB_PUSH_TITLE_MAX),
        body: truncate(body, webPush.WEB_PUSH_BODY_MAX),
      },
      sound: "default",
    },
    tx: { v: 1, p: safeIosPushPath(path), b: String(releaseHash || "").slice(0, 16) },
  });
}

function createSendIosPushFromQueueHandler({
  db,
  FieldValue,
  logger,
  getKeyText,
  now = () => Date.now(),
  createClient = apns.createApnsClient,
}) {
  // 一個執行個體共用一個連線；金鑰換版才重建
  let cached = null;

  function clientFor(keyText) {
    if (cached?.keyText !== keyText) {
      const client = createClient({ key: apns.parseApnsKey(keyText), now });
      cached?.client.close();
      cached = { keyText, client };
    }
    return cached.client;
  }

  function logError(stage, error) {
    logger.error(LOG_ERROR, { stage, code: safeCode(error?.code), name: safeCode(error?.name) });
  }

  // 410：失效時間晚於最近登記才刪。400 代號不對：第一次只記時間，隔 24 小時以上再發生才刪。
  // 刪改前在交易內重讀，換了人或換了代號就不動。
  async function settleDevice(ref, sent, response) {
    const gone = response.status === 410;
    const bad = response.status === 400 && BAD_TOKEN_REASONS.includes(response.reason);
    const recovered = response.result === "accepted" && sent.badSince !== undefined;
    if (!gone && !bad && !recovered) return;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const data = snap.exists ? snap.data() || {} : null;
      if (!data || data.uid !== sent.uid || data.token !== sent.token) return;
      if (gone) {
        if (response.timestamp !== null && response.timestamp > toMillis(data.lastSeenAt)) tx.delete(ref);
      } else if (bad) {
        const since = toMillis(data.badSince);
        if (!Number.isFinite(since)) tx.update(ref, { badSince: new Date(now()) });
        else if (now() - since >= BAD_TOKEN_CONFIRM_MS) tx.delete(ref);
      } else {
        tx.update(ref, { badSince: FieldValue.delete() });
      }
    });
  }

  async function deliver(data, queueId, report, isInbox) {
    const createdAtMs = toMillis(data.createdAt);
    if (now() - createdAtMs > webPush.WEB_PUSH_STALE_MS) return { reason: "stale" };

    const controlSnap = await db.collection(webPush.WEB_PUSH_COLLECTIONS.control)
      .doc(webPush.WEB_PUSH_CONTROL_DOC_ID).get();
    const control = controlSnap.exists ? controlSnap.data() || {} : {};
    if (control.sendEnabled !== true) return { reason: "disabled" };

    // 撤回會一併刪除裝置，必須先判斷同意，才可走補送分支。
    if (isInbox) {
      if (!(await hasIosPushConsent(db, data.recipientUid, { latest: true }))) {
        return { reason: "no_consent", fallback: false };
      }
      report.inboxConsent = true;
    }
    const isPm = data.kind === "inbox_pm";
    if (isPm) {
      const pmCheck = await recheckPmQueue({ db, data, control });
      if (!pmCheck.ok) return { reason: pmCheck.reason, fallback: false };
    }
    if (!config.isRegistrationOpenFor(config.parseIosPushSwitch(control), data.recipientUid)) {
      return { reason: "ios_off", fallback: true };
    }

    const keyText = String((typeof getKeyText === "function" && getKeyText()) || "");
    let client;
    try {
      client = clientFor(keyText);
    } catch (error) {
      logger.error(LOG_ERROR, { stage: "key", code: "APNS_KEY_UNAVAILABLE", name: "ConfigError" });
      return { reason: "no_key", fallback: true };
    }

    const devicesSnap = await db.collection(config.IOS_PUSH_COLLECTIONS.devices)
      .where("uid", "==", data.recipientUid).get();
    const devices = devicesSnap.docs
      .map((doc) => ({ ref: doc.ref, device: doc.data() || {} }))
      .filter(({ device }) => isUsableIosPushDevice(device, now()));
    if (devices.length === 0) return { reason: "no_device", fallback: true };

    if (!isPm) {
      const userSnap = await db.collection("users").doc(data.recipientUid).get();
      const user = userSnap.exists ? userSnap.data() || {} : null;
      if (!user || user.accountDeletionPending === true || user.accountDeletionExecuting === true) {
        return { reason: "account_unavailable" };
      }
    }
    if (!isInbox && !(await hasIosPushConsent(db, data.recipientUid))) {
      return { reason: "no_consent", fallback: true };
    }

    report.devices = devices.length;
    const collapseId = isValidThreadKey(data.threadKey) ? data.threadKey : queueId;
    const deadlineMs = now() + SEND_BUDGET_MS;
    report.sendStarted = true;
    await Promise.all(devices.map(async ({ ref, device }) => {
      let response;
      try {
        response = await client.send(device.token, {
          payload: buildIosPushPayload({ ...data, releaseHash: device.releaseHash }),
          collapseId,
          deadlineMs,
        });
      } catch (error) {
        logError("send", error);
        response = { result: "unknown", status: 0, reason: "", timestamp: null };
      }
      report[response.result] += 1;
      const code = String(response.status);
      report.codes[code] = (report.codes[code] || 0) + 1;
      try {
        await settleDevice(ref, device, response);
      } catch (error) {
        logError("device_update", error);
      }
    }));
    return { reason: "", fallback: report.rejected === devices.length };
  }

  async function process(event) {
    const snap = event && event.data;
    const data = snap && typeof snap.data === "function" ? (snap.data() || {}) : {};
    const isWebKind = webPush.WEB_PUSH_KINDS.includes(data.kind)
      && !!webPush.WEB_PUSH_SOURCE_KINDS[data.source]?.includes(data.kind);
    const isTest = data.kind === "test" && data.source === "test";
    const isEventNotice = data.source === config.IOS_PUSH_EVENT_SOURCE
      && Object.prototype.hasOwnProperty.call(config.IOS_PUSH_EVENT_NOTICES, data.kind);
    const isKnownKind = isWebKind || isTest || isEventNotice;
    const createdAtMs = toMillis(data.createdAt);
    const report = {
      devices: 0, accepted: 0, rejected: 0, unknown: 0, codes: {}, sendStarted: false,
    };
    const log = (outcome, reason, fallback) => logger.info(LOG_PROCESSED, {
      kind: isKnownKind ? data.kind : "",
      outcome,
      reason,
      devices: report.devices,
      accepted: report.accepted,
      rejected: report.rejected,
      unknown: report.unknown,
      codes: report.codes,
      fallback,
      latencyMs: Number.isFinite(createdAtMs) ? Math.max(0, now() - createdAtMs) : 0,
    });

    if (
      !snap || data.schema !== 1 || !isKnownKind
      || typeof data.recipientUid !== "string" || !data.recipientUid
      || typeof data.title !== "string" || !data.title || typeof data.body !== "string" || !data.body
      || !Number.isFinite(createdAtMs)
    ) {
      log("skipped", "bad_doc", false);
      return;
    }

    const queueRef = snap.ref;
    const claimed = await db.runTransaction(async (tx) => {
      const current = await tx.get(queueRef);
      if (!current.exists || (current.data() || {}).status !== "pending") return false;
      tx.update(queueRef, { status: "claimed", claimedAt: FieldValue.serverTimestamp() });
      return true;
    });
    if (!claimed) {
      log("skipped", "already_claimed", false);
      return;
    }

    const isInbox = webPush.WEB_PUSH_INBOX_KINDS.includes(data.kind);
    let result;
    try {
      result = await deliver(data, snap.id, report, isInbox);
    } catch (error) {
      logError("deliver", error);
      const fallback = !report.sendStarted && (!isInbox || report.inboxConsent === true);
      result = { reason: "error", fallback };
    }

    let fellBack = false;
    if (result.fallback && isWebKind) {
      try {
        fellBack = await enqueueWebFallback({ db, queueId: snap.id });
      } catch (error) {
        logError("fallback", error);
      }
    }

    let outcome = "skipped";
    if (report.sendStarted) {
      if (report.accepted === report.devices) outcome = "sent";
      else outcome = report.accepted > 0 ? "partial" : "failed";
    }
    try {
      await queueRef.update({ status: "done", outcome, finishedAt: FieldValue.serverTimestamp() });
    } catch (error) {
      logError("finish", error);
    }
    log(outcome, result.reason, fellBack);
  }

  return async function sendIosPushFromQueue(event) {
    try {
      await process(event);
    } catch (error) {
      logError("unexpected", error);
    }
  };
}

module.exports = {
  createSendIosPushFromQueueHandler,
  buildIosPushPayload,
};
