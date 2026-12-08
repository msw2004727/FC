"use strict";

/**
 * club-unify §10：入隊申請（team_join_request）投遞改為交易。
 * 取代 deliverToInbox 原本「交易外驗證後 batch.create 一份副本」：同一個交易內重驗收件人是本隊幹部、
 * 建立信箱副本，並維護集中文件 teams/{文件代號}/joinRequests/{applicantUid}，
 * 讓成員頁能直接讀待審清單、讓 24 小時冷卻與「同一輪重送不重複」在伺服器端成立。
 * 集中文件只由 Admin SDK 寫（Rules 一律拒寫）；不存 applicantName、reviewerUid（§10.8 一、§10.10-4）。
 */

// 與 FC-B JOIN_REQUEST_COOLDOWN_MS 同值。
const COOLDOWN_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const MAX_PREVIOUS_GROUP_IDS = 5;
// 與 deliverToInbox 的 DELIVER_INBOX_TEAM_JOIN_GROUP_RE 相同。
const GROUP_ID_RE = /^tjr_\d{10,16}_[a-z0-9]{1,8}$/;

const toMillis = value => (value && typeof value.toMillis === "function" ? value.toMillis() : null);
const groupIdList = value => (Array.isArray(value) ? value.filter(id => typeof id === "string" && GROUP_ID_RE.test(id)) : []);
const uidList = value => (Array.isArray(value) ? value.filter(uid => typeof uid === "string" && uid) : []);

// 還要等幾小時：無條件進位、最少 1。時間欄位不是 Timestamp（壞資料）視為已滿 24 小時，回 0。
function remainingHours(since, nowMs) {
  const sinceMs = toMillis(since);
  if (sinceMs === null) return 0;
  const left = COOLDOWN_MS - (nowMs - sinceMs);
  return left > 0 ? Math.max(1, Math.ceil(left / HOUR_MS)) : 0;
}

function createTeamJoinRequestDelivery({
  db, HttpsError, Timestamp, getTeamDocByTeamIdInTransaction, isTeamStaffForData, now = Date.now,
}) {
  async function deliver({ targetUid, applicantUid, teamId, groupId, inboxRef, inboxMessage }) {
    // 交易內只丟 HttpsError；ABORTED 原樣往外，保留 SDK 重試。
    return db.runTransaction(async tx => {
      const nowMs = now();
      const team = await getTeamDocByTeamIdInTransaction(tx, teamId);
      if (!team) throw new HttpsError("permission-denied", "TEAM_NOT_FOUND");
      if (!isTeamStaffForData(team.data, targetUid)) throw new HttpsError("permission-denied", "RECIPIENT_NOT_TEAM_STAFF");

      const existing = await tx.get(inboxRef);
      if (existing.exists) throw new HttpsError("already-exists", "MESSAGE_ID_ALREADY_EXISTS");

      // 一律掛文件代號（§10.10-2），舊格式俱樂部送公開代號也落在同一份。
      const jrRef = db.collection("teams").doc(team.docId).collection("joinRequests").doc(applicantUid);
      const jrSnap = await tx.get(jrRef);
      const jr = jrSnap.exists ? (jrSnap.data() || {}) : null;

      const fresh = () => ({
        applicantUid,
        groupId,
        previousGroupIds: [],
        deliveredTo: [targetUid],
        status: "pending",
        requestedAt: Timestamp.fromMillis(nowMs),
        reviewedAt: null,
        reviewerName: null,
        expiresAt: null,
      });
      let write = null;
      if (jr && jr.status === "pending") {
        const deliveredTo = uidList(jr.deliveredTo);
        if (jr.groupId === groupId) {
          // 同一輪重送給同一位幹部：不寫任何東西（冪等，§10.10-3），也不建第二份副本。
          if (deliveredTo.includes(targetUid)) return { delivered: 0 };
          write = { kind: "update", data: { deliveredTo: [...deliveredTo, targetUid] } };
        } else {
          const retryAfterHours = remainingHours(jr.requestedAt, nowMs);
          if (retryAfterHours > 0) {
            throw new HttpsError("failed-precondition", "JOIN_REQUEST_PENDING", { retryAfterHours });
          }
          // 滿 24 小時換新一輪：舊輪次記進 previousGroupIds（去重、最多 5 輪），審核時一起結案。
          const previousGroupIds = [...new Set(groupIdList([jr.groupId, ...groupIdList(jr.previousGroupIds)]))]
            .slice(0, MAX_PREVIOUS_GROUP_IDS);
          write = { kind: "set", data: {
            ...jr, groupId, previousGroupIds, deliveredTo: [targetUid], requestedAt: Timestamp.fromMillis(nowMs),
          } };
        }
      } else if (jr && jr.status === "rejected") {
        const retryAfterHours = remainingHours(jr.reviewedAt, nowMs);
        if (retryAfterHours > 0) {
          throw new HttpsError("failed-precondition", "JOIN_REQUEST_COOLDOWN", { retryAfterHours });
        }
        // 被拒那輪副本已終結，不放進 previousGroupIds。
        write = { kind: "set", data: fresh() };
      } else {
        write = { kind: "set", data: fresh() };
      }

      tx.create(inboxRef, inboxMessage);
      if (write.kind === "update") tx.update(jrRef, write.data);
      else tx.set(jrRef, write.data);
      return { delivered: 1 };
    });
  }
  return { deliver };
}

module.exports = { createTeamJoinRequestDelivery, COOLDOWN_MS };
