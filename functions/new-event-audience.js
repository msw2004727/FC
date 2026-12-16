"use strict";
/**
 * 新活動通知的收件對象查詢（推播 dispatchNewEventNotices 與每日站內信摘要共用）。
 * core（new-event-notify-core.js）只放純函式、不收 db，所以需要 db 的查詢放這裡。
 */
const core = require("./new-event-notify-core");

/**
 * 喜好含 sportTag 的使用者；只取 favSports、newEventNotify、region 三個欄位。
 * limit 為正整數時多讀 1 筆判斷是否截斷（依文件 id 順序），回傳前 limit 筆；不給 limit 就不加上限（推播現況）。
 * withDeletionFlag 為 true 時多取 accountDeletionExecuting，回傳 deleting（欄位不存在視為 false）；
 * 只有站內信摘要用，推播查詢不變（§3.1850 修法 A）。
 * @returns {Promise<{ users: Array<{ uid: string, region: any, notify: boolean, deleting?: boolean }>, truncated: boolean }>}
 */
async function fetchFavSportUsers(db, sportTag, { limit, withDeletionFlag = false } = {}) {
  const fields = ["favSports", "newEventNotify", "region"];
  if (withDeletionFlag) fields.push("accountDeletionExecuting");
  let query = db.collection("users")
    .where("favSports", "array-contains", sportTag)
    .select(...fields);
  const capped = Number.isInteger(limit) && limit > 0;
  if (capped) query = query.limit(limit + 1);
  const snap = await query.get();
  const docs = Array.isArray(snap.docs) ? snap.docs : [];
  const truncated = capped && docs.length > limit;
  const kept = truncated ? docs.slice(0, limit) : docs;
  const users = kept.map((doc) => {
    const data = doc.data() || {};
    const row = { uid: doc.id, region: data.region, notify: data.newEventNotify !== false };
    if (withDeletionFlag) row.deleting = data.accountDeletionExecuting === true;
    return row;
  });
  return { users, truncated };
}

/**
 * 算一場活動的收件候選人：先看有沒有 blockedUids 命中；有才讀一次該活動全部報名（只取判斷本人用的欄位）。
 * 讀取失敗直接丟錯，由呼叫端決定略過或整批停。
 * @returns {Promise<{ candidates: string[], blocked: number, registrationsRead: boolean }>}
 */
async function resolveEventCandidates(db, { eventDocId, ev, users, citySet }) {
  const hits = core.blockedCandidateUids({ ev, users, citySet });
  let registrations = [];
  let registrationsRead = false;
  if (hits.length > 0) {
    const snap = await db.collection("events").doc(eventDocId).collection("registrations")
      .select("userId", "uid", "courseOwnerUids").get();
    registrations = (Array.isArray(snap.docs) ? snap.docs : []).map((doc) => doc.data() || {});
    registrationsRead = true;
  }
  const candidates = core.selectNewEventCandidates({ ev, users, citySet, registrations });
  const blocked = hits.filter((uid) => !candidates.includes(uid)).length;
  return { candidates, blocked, registrationsRead };
}

module.exports = { fetchFavSportUsers, resolveEventCandidates };
