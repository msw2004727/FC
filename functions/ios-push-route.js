"use strict";

/**
 * 網頁推播佇列轉交給 iPhone App：收件人有可用裝置時，在同一筆交易認領網頁佇列、算每日上限、
 * 寫一筆 iosPushQueue。回 null＝沒有轉交（呼叫端照原本流程送網頁推播）。
 *
 * 只由 sendWebPushFromQueue 在總開關對這位收件人開著時呼叫；本檔不讀總開關、不持任何密鑰。
 */

const config = require("./ios-push-config");
const webPush = require("./web-push-config");
const { isValidThreadKey } = require("./web-push-validate");
const { isUsableIosPushDevice, hasIosPushConsent } = require("./ios-push-device");

const ANY_EVENT_PATH = /^\/events\/[A-Za-z0-9_-]{1,64}$/;
const FALLBACK_BODY = "打開 ToosterX 查看詳情";
const FALLBACK_SUFFIX = "_web";

// 通知只能開這幾種站內路徑
function safeIosPushPath(path) {
  if (path === "/inbox" || path === "/") return path;
  return typeof path === "string" && ANY_EVENT_PATH.test(path) ? path : "/";
}

// 鎖定畫面的內文：優先用入列端給的短內文；新活動的內文本來就只有時間。其他一律固定句，不拿長內文（含地點）。
function iosBodyOf(data) {
  if (webPush.WEB_PUSH_INBOX_KINDS.includes(data.kind)) return FALLBACK_BODY;
  if (typeof data.appBody === "string" && data.appBody) return data.appBody;
  if (data.kind === webPush.WEB_PUSH_NEW_EVENT_KIND) return data.body;
  return FALLBACK_BODY;
}

async function handOffToIosPush({
  db, FieldValue, queueRef, data, dailyRef, dailyLimit, nowMs, onError,
}) {
  let inboxWithDevice = false;
  try {
    const uid = data.recipientUid;
    const devices = await db.collection(config.IOS_PUSH_COLLECTIONS.devices).where("uid", "==", uid).get();
    if (!devices.docs.some((doc) => isUsableIosPushDevice(doc.data(), nowMs))) return null;
    inboxWithDevice = webPush.WEB_PUSH_INBOX_KINDS.includes(data.kind);
    if (inboxWithDevice) {
      if (data.noIos === true) return "ios_blocked";
      if (!(await hasIosPushConsent(db, uid, { latest: true }))) return "ios_notice_pending";
    } else if (!(await hasIosPushConsent(db, uid))) {
      return null;
    }

    const iosRef = db.collection(config.IOS_PUSH_COLLECTIONS.queue).doc(queueRef.id);
    const isNewEvent = data.kind === webPush.WEB_PUSH_NEW_EVENT_KIND;
    return await db.runTransaction(async (tx) => {
      const [queueSnap, dailySnap] = await tx.getAll(queueRef, dailyRef);
      if (!queueSnap.exists || (queueSnap.data() || {}).status !== "pending") return "already_claimed";
      const count = dailySnap.exists ? Number(dailySnap.data()?.count) || 0 : 0;
      tx.update(queueRef, { status: "claimed", claimedAt: FieldValue.serverTimestamp() });
      if (count >= dailyLimit) return "daily_limit";
      tx.set(dailyRef, {
        count: FieldValue.increment(1),
        updatedAt: FieldValue.serverTimestamp(),
        expireAt: new Date(nowMs + webPush.WEB_PUSH_DAILY_RETENTION_MS),
      }, { merge: true });
      tx.create(iosRef, config.buildIosPushQueueDoc({
        source: data.source,
        kind: data.kind,
        recipientUid: uid,
        title: data.title,
        body: iosBodyOf(data),
        path: safeIosPushPath(isNewEvent ? data.url : webPush.WEB_PUSH_CLICK_URL),
        createdAt: FieldValue.serverTimestamp(),
        nowMs,
        threadKey: data.kind === "inbox_pm" && isValidThreadKey(data.threadKey) ? data.threadKey : undefined,
        pmRef: data.kind === "inbox_pm" ? data.pmRef : undefined,
      }));
      return "ios_handoff";
    });
  } catch (error) {
    onError(error);
    return inboxWithDevice ? "ios_error" : null;
  }
}

// App 這邊確定全部沒收下時，補一筆網頁推播（同一則只補一次；標記不可再轉交）。
async function enqueueWebFallback({ db, queueId }) {
  const collection = db.collection(webPush.WEB_PUSH_COLLECTIONS.queue);
  const original = await collection.doc(queueId).get();
  if (!original.exists) return false;
  const data = original.data() || {};
  try {
    await collection.doc(`${queueId}${FALLBACK_SUFFIX}`).create({
      schema: data.schema,
      source: data.source,
      kind: data.kind,
      recipientUid: data.recipientUid,
      title: data.title,
      body: data.body,
      url: data.url,
      status: "pending",
      createdAt: data.createdAt,
      expireAt: data.expireAt,
      ...(data.kind === "inbox_pm" && isValidThreadKey(data.threadKey) ? { threadKey: data.threadKey } : {}),
      ...(data.kind === "inbox_pm" && data.pmRef && typeof data.pmRef === "object" && !Array.isArray(data.pmRef)
        ? { pmRef: data.pmRef } : {}),
      iosFallback: true,
    });
  } catch (error) {
    if (error?.code === 6 || error?.code === "already-exists") return false;
    throw error;
  }
  return true;
}

module.exports = {
  safeIosPushPath,
  iosBodyOf,
  handOffToIosPush,
  enqueueWebFallback,
};
