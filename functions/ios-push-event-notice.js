"use strict";

/**
 * 活動取消、時間或地點改變的 iPhone App 推播。由 enqueuePrivilegedLineNotification 對每位收件人呼叫一次，
 * 寫一筆 iosPushQueue；LINE 那條路不受影響，本檔任何情況都不丟錯。
 *
 * - 只認 template:event_cancelled、template:event_changed；後者要帶 eventChanges（"time"／"location"），沒帶就不做任何讀寫。
 * - 收件人只認後端讀到的資料：呼叫者能管理這場活動、收件人有有效報名（decideRelation 明確 allow 才算）、
 *   本人有可用裝置、同意目前版本的補充說明、沒有在申請或執行刪除帳號。
 * - 標題與內文由後端用活動資料產生，不使用呼叫端傳來的文字；內文不放地點。
 * - 同一內容同一天只成立一次；每人每場每天、每人每天各有上限。
 * - 總開關快取 60 秒（發送函式送出前會再讀一次）。
 *
 * 紀錄只有通知種類與固定結果代碼。
 */

const crypto = require("crypto");
const config = require("./ios-push-config");
const webPush = require("./web-push-config");
const { uidHashOf } = require("./web-push-validate");
const { taipeiDayKey } = require("./notification-fields");
const { relationKeysFromData } = require("./notification-relation-log");
const { isUsableIosPushDevice, hasIosPushConsent, runTx } = require("./ios-push-device");

const LOG = "[iosPushEventNotice]";
const KIND_BY_SOURCE = Object.freeze({
  "template:event_cancelled": "event_cancelled",
  "template:event_changed": "event_changed",
});
const CHANGE_NAMES = Object.freeze(["time", "location"]);
const TITLE_IN_BODY_MAX = 80;

const sha = (value) => crypto.createHash("sha256").update(value).digest("hex");
const str = (value) => (typeof value === "string" ? value.trim() : "");
const truncate = (value, max) => Array.from(value).slice(0, max).join("");

function hasTimeOrPlaceChange(changes) {
  return Array.isArray(changes) && changes.length > 0 && changes.length <= CHANGE_NAMES.length
    && changes.every((name) => CHANGE_NAMES.includes(name));
}

function createIosPushEventNotice({
  db,
  FieldValue,
  logger,
  // notification-relation-decide.js 的 decideRelation 與它用的查詢
  decide,
  queries,
  findRecipient,
  authUidOf,
  getEvent,
  now = () => Date.now(),
}) {
  let cached = null;

  async function readSwitch() {
    const nowMs = now();
    if (cached && nowMs - cached.atMs < config.IOS_PUSH_SWITCH_CACHE_MS) return cached.value;
    const snap = await db.collection(webPush.WEB_PUSH_COLLECTIONS.control)
      .doc(webPush.WEB_PUSH_CONTROL_DOC_ID).get();
    const control = snap.exists ? snap.data() || {} : {};
    // sendEnabled 是全部推播的總開關
    const value = control.sendEnabled === true ? config.parseIosPushSwitch(control) : config.parseIosPushSwitch(null);
    cached = { atMs: nowMs, value };
    return value;
  }

  async function enqueue({ kind, eventDocId, recipientUid, event }) {
    const title = str(event.title);
    const date = str(event.date);
    const content = sha(JSON.stringify([title, date, str(event.location), str(event.status)]));
    const notice = config.IOS_PUSH_EVENT_NOTICES[kind];
    return runTx(db, async (tx) => {
      const nowMs = now();
      const day = taipeiDayKey(nowMs);
      const uidHash = uidHashOf(recipientUid);
      const daily = db.collection(webPush.WEB_PUSH_COLLECTIONS.daily);
      const queueRef = db.collection(config.IOS_PUSH_COLLECTIONS.queue)
        .doc(`ev_${sha(JSON.stringify([kind, eventDocId, recipientUid, day, content])).slice(0, 32)}`);
      const perUidRef = daily.doc(`${config.IOS_PUSH_EVENT_COUNTER_PREFIX}${day}_${uidHash}`);
      const perEventRef = daily.doc(
        `${config.IOS_PUSH_PER_EVENT_COUNTER_PREFIX}${day}_${sha(eventDocId).slice(0, 16)}_${uidHash}`,
      );
      const [queueSnap, uidSnap, eventSnap] = await tx.getAll(queueRef, perUidRef, perEventRef);
      if (queueSnap.exists) return "duplicate";
      const countOf = (snap) => (snap.exists ? Number(snap.data()?.count) || 0 : 0);
      if (countOf(uidSnap) >= config.IOS_PUSH_EVENT_PER_UID_PER_DAY
        || countOf(eventSnap) >= config.IOS_PUSH_EVENT_PER_UID_PER_EVENT_PER_DAY) {
        return "daily_limit";
      }
      tx.create(queueRef, config.buildIosPushQueueDoc({
        source: config.IOS_PUSH_EVENT_SOURCE,
        kind,
        recipientUid,
        title: notice.title,
        body: [notice.lead, truncate(title, TITLE_IN_BODY_MAX), date].filter(Boolean).join("\n"),
        path: `/events/${eventDocId}`,
        createdAt: FieldValue.serverTimestamp(),
        nowMs,
      }));
      for (const ref of [perUidRef, perEventRef]) {
        tx.set(ref, {
          count: FieldValue.increment(1),
          updatedAt: FieldValue.serverTimestamp(),
          expireAt: new Date(nowMs + webPush.WEB_PUSH_DAILY_RETENTION_MS),
        }, { merge: true });
      }
      return "queued";
    });
  }

  async function run({ kind, source, data, callerUid, callerRole, recipientUid }) {
    const keys = relationKeysFromData(data);
    if (!keys.eventId) return "no_event";

    const pushSwitch = await readSwitch();
    if (pushSwitch.mode === "off") return null;

    const found = await findRecipient(recipientUid);
    if (!found) return "no_recipient";
    if (found.data?.appNotify?.activity === false) return "user_off";
    const uid = authUidOf(found, recipientUid);
    if (!config.isRegistrationOpenFor(pushSwitch, uid)) return null;

    const devices = await db.collection(config.IOS_PUSH_COLLECTIONS.devices).where("uid", "==", uid).get();
    if (!devices.docs.some((doc) => isUsableIosPushDevice(doc.data(), now()))) return "no_device";
    const user = found.data || {};
    if (user.accountDeletionPending === true || user.accountDeletionExecuting === true) return "account_unavailable";
    if (!(await hasIosPushConsent(db, uid))) return "no_consent";

    const decision = await decide({
      source,
      keys,
      ctx: { callerUid, callerRole, recipientUid, recipientFound: found, extra: {} },
      queries,
    });
    if (decision.outcome !== "allow") return "relation";

    const snap = await getEvent(keys.eventId);
    if (!snap || snap.exists === false) return "no_event";
    const event = snap.data() || {};
    const cancelled = event.status === "cancelled";
    if (cancelled !== (kind === "event_cancelled") || !str(event.title)) return "event_state";

    return enqueue({ kind, eventDocId: snap.id, recipientUid: uid, event });
  }

  // 回固定結果代碼（null＝總開關沒開，不記紀錄）
  async function notify(input) {
    const source = input?.source;
    const kind = Object.prototype.hasOwnProperty.call(KIND_BY_SOURCE, source) ? KIND_BY_SOURCE[source] : null;
    if (!kind) return null;
    if (kind === "event_changed" && !hasTimeOrPlaceChange(input.data?.eventChanges)) return null;
    try {
      const outcome = await run({ ...input, kind });
      if (outcome) logger.info(LOG, { kind, outcome });
      return outcome;
    } catch (error) {
      logger.error(LOG, { kind, outcome: "error", errorCode: typeof error?.code === "number" ? error.code : null });
      return "error";
    }
  }

  return { notify };
}

module.exports = { createIosPushEventNotice, hasTimeOrPlaceChange };
