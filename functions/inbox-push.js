"use strict";

const config = require("./web-push-config");
const { inboxQueueIdOf, truncateText } = require("./web-push-validate");
const { hasTimeOrPlaceChange } = require("./ios-push-event-notice");

const INBOX_PUSH_TRIGGER_OPTIONS = Object.freeze({
  document: "users/{userDocId}/inbox/{messageId}",
  region: "asia-east1",
  minInstances: 0,
  maxInstances: 5,
  timeoutSeconds: 30,
  memory: "256MiB",
  retry: false,
});

const BODY = "打開 ToosterX 查看詳情";
const MAX_AGE_MS = 10 * 60 * 1000;

// 站內信要不要略過 iPhone：這兩種已有專用通知（活動名稱與日期），判斷式和專用通知共用，避免兩邊都送或都不送。
function isIosPushBlocked({ source, data, isBroadcast }) {
  if (source === "template:event_cancelled") return true;
  if (source === "template:event_changed" && hasTimeOrPlaceChange(data?.eventChanges)) return true;
  if (isBroadcast && data?.noticeKind !== "notice") return true;
  return data?.noticeKind === "promo";
}

function classifyInboxMessage(messageId, data) {
  const id = typeof messageId === "string" ? messageId : "";
  const title = data?.title;

  if (id.startsWith("ned_")) return { category: "digest", title: "今天的新活動" };

  if (data?.type === "activity") {
    if (title === "候補遞補通知" || title === "報名已調整為候補") {
      return { category: "signup", title };
    }
    return { category: "activity", title: "你的活動有新消息" };
  }

  if ((id.startsWith("flw_") && title === "關注通知")
    || (id.startsWith("frq_") && title === "好友申請")) {
    return { category: "system", title };
  }

  return { category: "system", title: "你有一封新的站內信" };
}

function toMillis(value) {
  try {
    if (value instanceof Date) return value.getTime();
    if (typeof value?.toMillis === "function") return value.toMillis();
  } catch {
    return NaN;
  }
  return NaN;
}

function safeCode(code) {
  if (Number.isInteger(code) && code >= 0 && code <= 16) return String(code);

  return [
    "cancelled", "unknown", "invalid-argument", "deadline-exceeded",
    "not-found", "already-exists", "permission-denied",
    "resource-exhausted", "failed-precondition", "aborted",
    "out-of-range", "unimplemented", "internal", "unavailable",
    "data-loss", "unauthenticated",
  ].includes(code) ? code : "unknown";
}

function createPushInboxMessageHandler({
  db,
  FieldValue,
  logger,
  now = () => Date.now(),
  settings = config,
  isUsableIosPushDevice,
}) {
  const collections = settings.WEB_PUSH_COLLECTIONS;

  return async function pushInboxMessage(event) {
    let stage = "document";
    let category = "";
    let outcome = "skipped";
    let reason = "bad_doc";

    try {
      const { userDocId, messageId } = event?.params || {};
      const data = event?.data?.data?.();

      if (!data || typeof data !== "object" || Array.isArray(data)) return;

      const classified = classifyInboxMessage(messageId, data);
      category = classified.category;

      if (typeof data.title !== "string" || !data.title.trim()) return;

      const createdAtMs = toMillis(data.createdAt);
      if (!Number.isFinite(createdAtMs)) return;

      if (data.noPush === true) {
        reason = "no_push";
        return;
      }

      if (data.read === true) {
        reason = "read";
        return;
      }

      const nowMs = now();

      if (nowMs - createdAtMs >= MAX_AGE_MS) {
        reason = "old";
        return;
      }

      stage = "control_read";
      const control = await db.collection(collections.control)
        .doc(settings.WEB_PUSH_CONTROL_DOC_ID).get();
      const flags = control.exists ? control.data() : null;

      if (flags?.sendEnabled !== true || flags?.inboxPush !== true) {
        reason = "disabled";
        return;
      }

      stage = "user_read";
      const snap = await db.collection("users").doc(userDocId).get();

      if (!snap.exists) {
        reason = "no_user";
        return;
      }

      const user = snap.data() || {};

      if (user.accountDeletionExecuting === true) {
        reason = "account_unavailable";
        return;
      }

      const recipientUid = [user.uid, user.lineUserId, userDocId]
        .find((value) => typeof value === "string" && value.trim());

      const push = data.push;
      const registration = typeof push?.queueId === "string"
        && /^[0-9a-f]{32}$/.test(push.queueId)
        && settings.WEB_PUSH_SOURCE_KINDS.registration.includes(push.kind);

      // 報名通知共用原佇列，交由既有發送端決定裝置分流。
      if (!registration) {
        stage = "devices_read";
        const devices = await db.collection("iosPushDevices")
          .where("uid", "==", recipientUid).get();

        if (!devices.docs.some((doc) => isUsableIosPushDevice(doc.data(), nowMs))) {
          stage = "subscriptions_read";
          const subs = await db.collection(collections.subscriptions)
            .where("uid", "==", recipientUid).limit(1).get();

          if (!subs.docs.length) {
            reason = "no_sub";
            return;
          }
        }
      }

      stage = "queue_create";
      const queueId = registration
        ? push.queueId
        : inboxQueueIdOf({ userDocId, messageId });

      await db.collection(collections.queue).doc(queueId).create({
        schema: 1,
        source: registration ? "registration" : "inbox",
        kind: registration ? push.kind : `inbox_${category}`,
        recipientUid,
        title: truncateText(
          registration ? data.title : classified.title,
          settings.WEB_PUSH_TITLE_MAX
        ),
        body: BODY,
        ...(registration ? { appBody: BODY } : {}),
        ...(data.iosPush === false ? { noIos: true } : {}),
        url: settings.WEB_PUSH_CLICK_URL,
        status: "pending",
        createdAt: FieldValue.serverTimestamp(),
        expireAt: new Date(nowMs + settings.WEB_PUSH_QUEUE_RETENTION_MS),
      });

      outcome = "queued";
      reason = "";
    } catch (error) {
      const code = error?.code;

      if (stage === "queue_create" && (code === 6 || code === "already-exists")) {
        reason = "deduped";
      } else {
        if (stage === "control_read") {
          reason = "disabled";
        } else {
          outcome = "failed";
          reason = "error";
        }

        try {
          await logger.error("[inboxPush] error", {
            stage,
            code: safeCode(code),
          });
        } catch {}
      }
    } finally {
      try {
        await logger.info("[inboxPush]", { category, outcome, reason });
      } catch {}
    }
  };
}

module.exports = {
  INBOX_PUSH_TRIGGER_OPTIONS,
  isIosPushBlocked,
  classifyInboxMessage,
  createPushInboxMessageHandler,
};
