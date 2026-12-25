"use strict";

/**
 * 推播的兩種總數：登記中的裝置數、某一天的送達數。只回數量。
 * 裝置用 count()；送達只取佇列的 outcome 與 kind 兩欄。
 */

const { WEB_PUSH_COLLECTIONS, WEB_PUSH_PLATFORMS } = require("./web-push-config");
const { IOS_PUSH_COLLECTIONS } = require("./ios-push-config");

const DAY_MS = 86400000;
const QUEUE_BY_SIDE = Object.freeze({ web: WEB_PUSH_COLLECTIONS.queue, iosApp: IOS_PUSH_COLLECTIONS.queue });
const SENT = new Set(["sent", "partial", "failed"]);
const ACCEPTED = new Set(["sent", "partial"]);

async function countOf(query) {
  const snap = await query.count().get();
  return Number(snap.data().count) || 0;
}

function safeCode(err) {
  const value = String((err && err.code) ?? "");
  return /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : "unknown";
}

// 任一次失敗該邊回 null，不往外丟
async function countDevices({ db, logger }) {
  const devices = { web: null, iosApp: null };
  try {
    const subscriptions = db.collection(WEB_PUSH_COLLECTIONS.subscriptions);
    const web = {};
    for (const platform of WEB_PUSH_PLATFORMS) {
      web[platform] = await countOf(subscriptions.where("platform", "==", platform));
    }
    devices.web = web;
  } catch (err) {
    logger.warn("[usagePush]", "devices_web", safeCode(err));
  }
  try {
    devices.iosApp = await countOf(db.collection(IOS_PUSH_COLLECTIONS.devices).where("mode", "==", "normal"));
  } catch (err) {
    logger.warn("[usagePush]", "devices_iosApp", safeCode(err));
  }
  return devices;
}

// dateKey 是台北日期；查詢失敗往外丟，由呼叫端決定
async function countDelivery({ db, dateKey, side }) {
  const startMs = Date.parse(`${dateKey}T00:00:00+08:00`);
  const snap = await db.collection(QUEUE_BY_SIDE[side])
    .where("finishedAt", ">=", new Date(startMs))
    .where("finishedAt", "<", new Date(startMs + DAY_MS))
    .select("outcome", "kind")
    .get();
  const result = { sent: 0, accepted: 0 };
  for (const doc of snap.docs) {
    const { outcome, kind } = doc.data() || {};
    if (side === "iosApp" && kind === "test") continue;
    if (SENT.has(outcome)) result.sent += 1;
    if (ACCEPTED.has(outcome)) result.accepted += 1;
  }
  return result;
}

module.exports = { countDevices, countDelivery, safeCode };
