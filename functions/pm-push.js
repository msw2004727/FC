"use strict";

/**
 * 私訊（一對一、群組）推播：訊息文件 onCreate → webPushQueue。
 * sendEnabled、inboxPush、pmPush 都嚴格 true 才入列；標題與內文固定，不帶對方名字、群組名稱、內容。
 * 送出前由兩支發送函式用 recheckPmQueue 再查成員、封鎖、收回、已讀、刪除中；查不到一律不送。
 */

const { edgeRefs, moderationConfigRef, evaluateBlock } = require("./block-edges");
const config = require("./web-push-config");
const { pmQueueIdOf, pmThreadKeyOf } = require("./web-push-validate");

const PM_PRIVATE_TRIGGER_OPTIONS = Object.freeze({
  document: "users/{userDocId}/pmThreads/{threadId}/messages/{messageId}",
  region: "asia-east1",
  minInstances: 0,
  maxInstances: 5,
  timeoutSeconds: 30,
  memory: "256MiB",
  retry: false,
});

const PM_GROUP_TRIGGER_OPTIONS = Object.freeze({
  document: "pmGroups/{groupId}/messages/{messageId}",
  region: "asia-east1",
  minInstances: 0,
  maxInstances: 5,
  timeoutSeconds: 30,
  memory: "256MiB",
  retry: false,
});

const BODY = "打開 ToosterX 查看詳情";
const MAX_AGE_MS = 10 * 60 * 1000;
const GROUP_MAX_RECIPIENTS = 20;
const GROUP_CONCURRENCY = 5;
const PRIVATE_TITLE = "你有一則新私訊";
const GROUP_TITLE = "群組有新訊息";

const SAFE_SEGMENT = /^[A-Za-z0-9_.:@-]{1,128}$/;

function isPlainObject(value) {
  return Object.prototype.toString.call(value) === "[object Object]";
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

function safeSegment(value) {
  return typeof value === "string" && value !== "." && value !== ".." && SAFE_SEGMENT.test(value);
}

function userRef(db, uid) {
  return db.collection("users").doc(uid);
}

function privateThreadRef(db, uid, threadId) {
  return userRef(db, uid).collection("pmThreads").doc(threadId);
}

function privateMessageRef(db, uid, threadId, messageId) {
  return privateThreadRef(db, uid, threadId).collection("messages").doc(messageId);
}

function groupRef(db, groupId) {
  return db.collection("pmGroups").doc(groupId);
}

function groupMessageRef(db, groupId, messageId) {
  return groupRef(db, groupId).collection("messages").doc(messageId);
}

function groupMemberRef(db, groupId, uid) {
  return groupRef(db, groupId).collection("members").doc(uid);
}

// 佇列只存這三個值；寄件人從訊息文件讀，成員位置由收件人推出，不多留別人的會員代號。
function parsePmRef(ref, recipientUid) {
  if (!isPlainObject(ref) || !safeSegment(recipientUid)) return null;
  if (ref.type !== "pm" && ref.type !== "pm_group") return null;
  if (!safeSegment(ref.conversationId) || !safeSegment(ref.messageId)) return null;
  return { type: ref.type, recipientUid, conversationId: ref.conversationId, messageId: ref.messageId };
}

async function blockStateOf(db, meUid, peerUid) {
  const refs = edgeRefs(db, meUid, peerUid);
  const [edgeOutSnap, edgeInSnap, moderationSnap] = await Promise.all([
    refs.out.get(),
    refs.in.get(),
    moderationConfigRef(db).get(),
  ]);
  return evaluateBlock({
    config: moderationSnap.exists ? moderationSnap.data() : null,
    edgeOut: edgeOutSnap.exists,
    edgeIn: edgeInSnap.exists,
  });
}

async function recheckPmQueue({ db, data, control }) {
  if (!data || data.kind !== "inbox_pm") return { ok: true };
  if (!control || control.sendEnabled !== true || control.inboxPush !== true || control.pmPush !== true) {
    return { ok: false, reason: "disabled" };
  }

  const ref = parsePmRef(data.pmRef, data.recipientUid);
  if (!ref) return { ok: false, reason: "bad_pm_ref" };

  try {
    if (ref.type === "pm") {
      const userSnap = await userRef(db, ref.recipientUid).get();
      if (!userSnap.exists) return { ok: false, reason: "no_user" };
      const user = userSnap.data() || {};
      if (user.accountDeletionPending === true || user.accountDeletionExecuting === true) {
        return { ok: false, reason: "account_unavailable" };
      }
      if (user.appNotify?.pm === false) return { ok: false, reason: "user_off" };

      const threadSnap = await privateThreadRef(db, ref.recipientUid, ref.conversationId).get();
      if (!threadSnap.exists) return { ok: false, reason: "no_conversation" };

      const messageSnap = await privateMessageRef(
        db, ref.recipientUid, ref.conversationId, ref.messageId
      ).get();
      if (!messageSnap.exists) return { ok: false, reason: "no_message" };
      const message = messageSnap.data() || {};
      if (message.status !== "active") return { ok: false, reason: "inactive" };
      if (!safeSegment(message.fromUid)) return { ok: false, reason: "no_message" };

      const blockState = await blockStateOf(db, ref.recipientUid, message.fromUid);
      if (blockState !== "none") return { ok: false, reason: "blocked" };

      if (message.read === true) return { ok: false, reason: "read" };
      return { ok: true };
    }

    const userSnap = await userRef(db, ref.recipientUid).get();
    if (!userSnap.exists) return { ok: false, reason: "no_user" };
    const user = userSnap.data() || {};
    if (user.accountDeletionPending === true || user.accountDeletionExecuting === true) {
      return { ok: false, reason: "account_unavailable" };
    }
    if (user.appNotify?.pm === false) return { ok: false, reason: "user_off" };

    const groupSnap = await groupRef(db, ref.conversationId).get();
    if (!groupSnap.exists) return { ok: false, reason: "group_unavailable" };
    const group = groupSnap.data() || {};
    if (group.status !== "active") return { ok: false, reason: "group_unavailable" };
    if (!Array.isArray(group.memberUids) || !group.memberUids.includes(ref.recipientUid)) {
      return { ok: false, reason: "not_member" };
    }

    const messageSnap = await groupMessageRef(db, ref.conversationId, ref.messageId).get();
    if (!messageSnap.exists) return { ok: false, reason: "no_message" };
    const message = messageSnap.data() || {};
    if (message.status !== "active" || message.type !== "text") {
      return { ok: false, reason: "inactive" };
    }
    const seq = Number(message.seq);
    if (!Number.isFinite(seq) || !safeSegment(message.fromUid)) return { ok: false, reason: "no_message" };

    const memberSnap = await groupMemberRef(db, ref.conversationId, ref.recipientUid).get();
    if (!memberSnap.exists) return { ok: false, reason: "not_member" };

    const blockState = await blockStateOf(db, ref.recipientUid, message.fromUid);
    if (blockState !== "none") return { ok: false, reason: "blocked" };

    const member = memberSnap.data() || {};
    if (member.readSeq !== undefined && !Number.isFinite(Number(member.readSeq))) {
      return { ok: false, reason: "error" };
    }
    if (Number(member.readSeq || 0) >= seq) return { ok: false, reason: "read" };
    return { ok: true };
  } catch {
    return { ok: false, reason: "error" };
  }
}

async function readPmControl(db, settings) {
  try {
    const snap = await db.collection(settings.WEB_PUSH_COLLECTIONS.control)
      .doc(settings.WEB_PUSH_CONTROL_DOC_ID).get();
    const flags = snap.exists ? snap.data() : null;
    return flags?.sendEnabled === true && flags?.inboxPush === true && flags?.pmPush === true;
  } catch {
    return false;
  }
}

async function hasPushTarget({ db, settings, recipientUid, nowMs, isUsableIosPushDevice }) {
  const devices = await db.collection("iosPushDevices").where("uid", "==", recipientUid).get();
  if (devices.docs.some((doc) => isUsableIosPushDevice(doc.data(), nowMs))) return true;

  const subs = await db.collection(settings.WEB_PUSH_COLLECTIONS.subscriptions)
    .where("uid", "==", recipientUid).limit(1).get();
  return subs.docs.length > 0;
}

async function createPmQueueDoc({
  db, FieldValue, settings, nowMs, recipientUid, conversationId, messageId, title, pmRef,
}) {
  const queueId = pmQueueIdOf({ recipientUid, conversationId, messageId });
  const threadKey = pmThreadKeyOf({ recipientUid, conversationId });

  try {
    await db.collection(settings.WEB_PUSH_COLLECTIONS.queue).doc(queueId).create({
      schema: 1,
      source: "inbox",
      kind: "inbox_pm",
      recipientUid,
      title,
      body: BODY,
      url: settings.WEB_PUSH_CLICK_URL,
      status: "pending",
      createdAt: FieldValue.serverTimestamp(),
      expireAt: new Date(nowMs + settings.WEB_PUSH_QUEUE_RETENTION_MS),
      threadKey,
      pmRef,
    });
    return "queued";
  } catch (error) {
    if (error?.code === 6 || error?.code === "already-exists") return "deduped";
    throw error;
  }
}

function createRunLog(logger, kind) {
  const buckets = new Map();

  function add(outcome, reason, count = 1) {
    const key = `${outcome}\u0000${reason}`;
    const current = buckets.get(key) || { outcome, reason, count: 0 };
    current.count += count;
    buckets.set(key, current);
  }

  function flush() {
    const rows = [...buckets.values()].sort((a, b) => (
      `${a.outcome}\u0000${a.reason}`.localeCompare(`${b.outcome}\u0000${b.reason}`)
    ));
    for (const row of rows) {
      try {
        if (logger && typeof logger.info === "function") {
          logger.info("[pmPush]", {
            kind,
            outcome: row.outcome,
            reason: row.reason,
            count: row.count,
          });
        }
      } catch {}
    }
  }

  return { add, flush };
}

function createPushPrivateMessageHandler({
  db,
  FieldValue,
  logger,
  now = () => Date.now(),
  settings = config,
  isUsableIosPushDevice,
}) {
  return async function pushPrivateMessage(event) {
    const logs = createRunLog(logger, "pm");

    try {
      const { userDocId, threadId, messageId } = event?.params || {};
      const data = event?.data?.data?.();

      if (!isPlainObject(data)) {
        logs.add("skipped", "bad_doc", 0);
        return;
      }

      if (data.direction !== "in") {
        // 寄件人自己那份每則都會觸發，不寫紀錄
        if (data.direction !== "out") logs.add("skipped", "bad_doc", 0);
        return;
      }

      if (data.status !== "active") {
        logs.add("skipped", "inactive", 0);
        return;
      }

      const createdAtMs = toMillis(data.createdAt);
      const nowMs = now();
      if (!Number.isFinite(createdAtMs) || nowMs - createdAtMs >= MAX_AGE_MS) {
        logs.add("skipped", "old", 1);
        return;
      }

      if (
        !safeSegment(userDocId) || !safeSegment(threadId) || !safeSegment(messageId)
        || !safeSegment(data.fromUid)
      ) {
        logs.add("skipped", "bad_doc", 1);
        return;
      }

      if (!(await readPmControl(db, settings))) {
        logs.add("skipped", "disabled", 1);
        return;
      }

      if (data.read === true) {
        logs.add("skipped", "read", 1);
        return;
      }

      const userSnap = await userRef(db, userDocId).get();
      if (!userSnap.exists) {
        logs.add("skipped", "no_user", 1);
        return;
      }
      const user = userSnap.data() || {};
      if (user.accountDeletionExecuting === true) {
        logs.add("skipped", "account_unavailable", 1);
        return;
      }

      const recipientUid = userDocId;
      if (!(await hasPushTarget({
        db, settings, recipientUid, nowMs, isUsableIosPushDevice,
      }))) {
        logs.add("skipped", "no_sub", 1);
        return;
      }

      const pmRef = { type: "pm", conversationId: threadId, messageId };

      const result = await createPmQueueDoc({
        db,
        FieldValue,
        settings,
        nowMs,
        recipientUid,
        conversationId: threadId,
        messageId,
        title: PRIVATE_TITLE,
        pmRef,
      });

      if (result === "deduped") logs.add("skipped", "deduped", 1);
      else logs.add("queued", "", 1);
    } catch {
      logs.add("failed", "error", 1);
    } finally {
      logs.flush();
    }
  };
}

function createPushGroupMessageHandler({
  db,
  FieldValue,
  logger,
  now = () => Date.now(),
  settings = config,
  isUsableIosPushDevice,
}) {
  return async function pushGroupMessage(event) {
    const logs = createRunLog(logger, "pm_group");

    try {
      const { groupId, messageId } = event?.params || {};
      const data = event?.data?.data?.();

      if (!isPlainObject(data)) {
        logs.add("skipped", "bad_doc", 0);
        return;
      }

      if (data.type !== "text") {
        logs.add("skipped", "non_text", 0);
        return;
      }

      if (data.status !== "active") {
        logs.add("skipped", "inactive", 0);
        return;
      }

      const createdAtMs = toMillis(data.createdAt);
      const nowMs = now();
      if (!Number.isFinite(createdAtMs) || nowMs - createdAtMs >= MAX_AGE_MS) {
        logs.add("skipped", "old", 0);
        return;
      }

      if (!safeSegment(groupId) || !safeSegment(messageId) || !safeSegment(data.fromUid)) {
        logs.add("skipped", "bad_doc", 0);
        return;
      }

      if (!(await readPmControl(db, settings))) {
        logs.add("skipped", "disabled", 0);
        return;
      }

      const groupSnap = await groupRef(db, groupId).get();
      if (!groupSnap.exists) {
        logs.add("skipped", "group_unavailable", 0);
        return;
      }

      const group = groupSnap.data() || {};
      if (group.status !== "active") {
        logs.add("skipped", "group_unavailable", 0);
        return;
      }

      const rawMembers = Array.isArray(group.memberUids) ? group.memberUids : [];
      const seen = new Set();
      const recipients = [];
      for (const uid of rawMembers) {
        if (!safeSegment(uid) || uid === data.fromUid || seen.has(uid)) continue;
        seen.add(uid);
        recipients.push(uid);
        if (recipients.length >= GROUP_MAX_RECIPIENTS) break;
      }

      if (recipients.length === 0) {
        logs.add("skipped", "no_recipients", 0);
        return;
      }

      async function processRecipient(recipientUid) {
        try {
          const userSnap = await userRef(db, recipientUid).get();
          if (!userSnap.exists) {
            logs.add("skipped", "no_user", 1);
            return;
          }
          const user = userSnap.data() || {};
          if (user.accountDeletionExecuting === true) {
            logs.add("skipped", "account_unavailable", 1);
            return;
          }

          const blockState = await blockStateOf(db, recipientUid, data.fromUid);
          if (blockState !== "none") {
            logs.add("skipped", "blocked", 1);
            return;
          }

          if (!(await hasPushTarget({
            db, settings, recipientUid, nowMs, isUsableIosPushDevice,
          }))) {
            logs.add("skipped", "no_sub", 1);
            return;
          }

          const pmRef = { type: "pm_group", conversationId: groupId, messageId };

          const result = await createPmQueueDoc({
            db,
            FieldValue,
            settings,
            nowMs,
            recipientUid,
            conversationId: groupId,
            messageId,
            title: GROUP_TITLE,
            pmRef,
          });

          if (result === "deduped") logs.add("skipped", "deduped", 1);
          else logs.add("queued", "", 1);
        } catch {
          logs.add("failed", "error", 1);
        }
      }

      let nextIndex = 0;
      async function worker() {
        while (true) {
          const index = nextIndex;
          nextIndex += 1;
          if (index >= recipients.length) return;
          await processRecipient(recipients[index]);
        }
      }

      const workers = Array.from(
        { length: Math.min(GROUP_CONCURRENCY, recipients.length) },
        () => worker()
      );
      const settled = await Promise.allSettled(workers);
      for (const item of settled) {
        if (item.status === "rejected") logs.add("failed", "error", 0);
      }
    } catch {
      logs.add("failed", "error", 0);
    } finally {
      logs.flush();
    }
  };
}

module.exports = {
  PM_PRIVATE_TRIGGER_OPTIONS,
  PM_GROUP_TRIGGER_OPTIONS,
  createPushPrivateMessageHandler,
  createPushGroupMessageHandler,
  recheckPmQueue,
};
