"use strict";

/**
 * 活動留言與回覆建立後的處理（只在 contentFilterMode === "enforce" 時動作）。
 * 一級：保存原文、清空並標為系統刪除、建立後台待處理項目、通知作者。二級：保存原文、命中處換成＊。
 * 原文只存在 moderationOriginals/{目標代號}（伺服器專用）。任何錯誤都放行，不讓留言或通知失敗。
 * 紀錄一定帶分類；詞庫沒給或認不得的分類記 uncategorized，不影響是否處理。
 * ENFORCE_NOT_BEFORE_MS 之前一律不動作。
 * 還原後原文文件換成不含內文的標記（restored: true），同一事件重送時視為處理過。
 * 「同一事件重送」＝內容雜湊與觸發文件的建立時間（快照 createTime）都相同；任一邊沒有建立時間就不算。
 * 同一代號重建出的文件當新內容處理；前一則留下的原文另存為 {目標代號}-{建立時間}，不覆蓋。
 * onCall 以外的依賴全部注入；index.js 只接線。
 */

const { checkText, categorizeText, CATEGORY_KEYS, UNCATEGORIZED } = require("./content-filter-core");
const {
  buildTargetKey,
  reportTargetId,
  sha256Prefix,
  nextTargetState,
  REPORT_RETENTION_MS,
  REPORT_DAILY_TTL_MS,
  REPORT_NOTIFY_QUERY_LIMIT,
} = require("./moderation-core");
const { buildInboxMessageDoc } = require("./inbox-message-doc");
const { sanitizeCommentText } = require("./event-comment-notify");
const { maskUid, taipeiDayKey, formatTaipeiDateTime } = require("./notification-fields");

const ORIGINALS_COLLECTION = "moderationOriginals";
const ORIGINAL_RETENTION_MS = REPORT_RETENTION_MS;
const SYSTEM_ACTOR = "system";
// 條款生效日（台灣時間）：之前即使開關是 enforce 也不處理、不保存原文。
const ENFORCE_NOT_BEFORE_MS = Date.parse("2027-01-15T00:00:00+08:00");
// 自動項目的管理員通知每日上限，和使用者檢舉分開計。
const FILTER_DAILY_NOTIFY_LIMIT = 10;
const FILTER_DAILY_PREFIX = "_filter-";
// 與 nextTargetState 的必填 reason 對齊（檢舉原因清單內的值）。
const AUTO_REASON = "inappropriate";
const LABEL = "[contentModeration]";

function isDocId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && !value.includes("/");
}

function contentHash(body) {
  return sha256Prefix(body);
}

// 只比對快照的 createTime（伺服器產生），不用文件內的時間欄位。
function sameCreateTime(left, right) {
  return Boolean(left && right)
    && left.seconds === right.seconds && left.nanoseconds === right.nanoseconds;
}

function archivedOriginalId(targetId, createTime) {
  return `${targetId}-${createTime.seconds}-${createTime.nanoseconds}`;
}

function targetIds(type, { eventDocId, commentId, replyId }) {
  if (!isDocId(eventDocId) || !isDocId(commentId)) return null;
  if (type === "comment") return { eventId: eventDocId, commentId };
  if (type === "reply" && isDocId(replyId)) return { eventId: eventDocId, commentId, replyId };
  return null;
}

function contentPath(ids) {
  const base = `events/${ids.eventId}/comments/${ids.commentId}`;
  return ids.replyId ? `${base}/replies/${ids.replyId}` : base;
}

function millisOf(value) {
  return value && typeof value.toMillis === "function" ? value.toMillis() : undefined;
}

function isAlreadyExists(error) {
  return error?.code === 6 || error?.code === "already-exists" || /ALREADY_EXISTS/.test(String(error?.message));
}

function errorCode(error) {
  return error && error.code != null ? error.code : null;
}

function createContentModerator({
  db,
  FieldValue,
  Timestamp,
  source,
  logger = console,
  now = () => Date.now(),
  categorize = categorizeText,
}) {
  function categoryOf(body, level, lists) {
    try {
      const category = categorize(body, level, lists);
      return CATEGORY_KEYS.includes(category) ? category : UNCATEGORIZED;
    } catch (error) {
      logger.warn(`${LABEL} categorize failed`, { code: errorCode(error), level });
      return UNCATEGORIZED;
    }
  }

  async function createInbox(uid, doc) {
    try {
      await db.collection("users").doc(uid).collection("inbox").doc(doc.id).create(doc);
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
    }
  }

  function inboxDoc({ id, title, body, meta, nowMs }) {
    return buildInboxMessageDoc({
      id,
      title,
      body,
      type: "system",
      typeName: "系統",
      time: formatTaipeiDateTime(nowMs),
      senderName: "系統",
      fromUid: SYSTEM_ACTOR,
      actionStatus: null,
      meta,
    }, { createdAt: FieldValue.serverTimestamp() });
  }

  async function notifyAuthor({ authorUid, eventDocId, targetId, createTime, nowMs }) {
    try {
      if (!isDocId(authorUid)) return;
      const eventSnap = await db.collection("events").doc(eventDocId).get();
      const title = sanitizeCommentText(eventSnap.exists ? eventSnap.data()?.title : "", 30) || "活動";
      await createInbox(authorUid, inboxDoc({
        id: createTime
          ? `flt_hide_${targetId}_${createTime.seconds}_${createTime.nanoseconds}`
          : `flt_hide_${targetId}`,
        title: "系統通知",
        body: `你在「${title}」的留言因違反使用規範已隱藏。如有疑問，請聯絡客服。`,
        meta: { eventDocId },
        nowMs,
      }));
    } catch (error) {
      logger.warn(`${LABEL} author notice failed`, { code: errorCode(error) });
    }
  }

  async function notifyAdmins({ targetId, cycle, type, nowMs }) {
    try {
      const snap = await db.collection("users")
        .where("role", "==", "super_admin")
        .limit(REPORT_NOTIFY_QUERY_LIMIT)
        .get();
      const doc = inboxDoc({
        id: `flt_${targetId.slice(0, 16)}_${cycle}`,
        title: "檢舉通知",
        body: `有系統過濾的內容待處理：${type === "reply" ? "回覆" : "留言"}`,
        meta: { reportTargetId: targetId },
        nowMs,
      });
      const results = await Promise.allSettled(snap.docs.map((admin) => createInbox(admin.id, doc)));
      for (const result of results) {
        if (result.status === "rejected") {
          logger.warn(`${LABEL} admin notice failed`, { code: errorCode(result.reason) });
        }
      }
    } catch (error) {
      logger.warn(`${LABEL} admin notice failed`, { code: errorCode(error) });
    }
  }

  // 一筆交易內：重讀內容 → 保存原文 → 改內容 →（一級）待處理項目與管理員通知次數。
  function apply({ type, ids, body, masked, level, category, authorUid, createTime, nowMs }) {
    const targetKey = buildTargetKey(type, ids);
    const targetId = reportTargetId(targetKey);
    const hash = contentHash(body);
    const contentRef = db.doc(contentPath(ids));
    const originalRef = db.collection(ORIGINALS_COLLECTION).doc(targetId);
    const targetRef = db.collection("reportTargets").doc(targetId);
    const dailyRef = db.collection("reportThrottle").doc(`${FILTER_DAILY_PREFIX}${taipeiDayKey(nowMs)}`);

    return db.runTransaction(async (tx) => {
      const contentSnap = await tx.get(contentRef);
      const originalSnap = await tx.get(originalRef);
      const previous = originalSnap.exists ? originalSnap.data() : null;
      // 同一事件重送：已處理過，不再寫。
      if (previous && previous.contentHash === hash && sameCreateTime(previous.contentCreateTime, createTime)) {
        if (previous.restored === true) return { status: "restored", targetId };
        return { status: "done", level: previous.level, targetId };
      }
      const current = contentSnap.exists ? contentSnap.data() : null;
      // 作者已自刪、內容已不同，或現在的文件不是觸發的那一份：不寫回、不建項目。
      if (!current || current.deleted === true || current.body !== body) {
        return { status: "stale", level, targetId };
      }
      if (createTime && !sameCreateTime(contentSnap.createTime, createTime)) {
        return { status: "stale", level, targetId, reason: "create_time_mismatch" };
      }
      let targetSnap = null;
      let dailySnap = null;
      if (level === 1) {
        targetSnap = await tx.get(targetRef);
        dailySnap = await tx.get(dailyRef);
      }

      // 前一份內容的原文（還原標記沒有內文，不必留）。
      if (previous && previous.restored !== true) {
        const suffix = previous.contentCreateTime
          || { seconds: millisOf(previous.createdAt) || 0, nanoseconds: 0 };
        tx.set(db.collection(ORIGINALS_COLLECTION).doc(archivedOriginalId(targetId, suffix)), previous);
      }
      tx.set(originalRef, {
        targetKey,
        targetType: type,
        ids,
        authorUid,
        level,
        category,
        body,
        contentHash: hash,
        contentCreateTime: createTime || null,
        maskedHash: level === 2 ? contentHash(masked) : null,
        createdAt: Timestamp.fromMillis(nowMs),
        expireAt: Timestamp.fromMillis(nowMs + ORIGINAL_RETENTION_MS),
      });

      if (level === 2) {
        tx.update(contentRef, { body: masked });
        return { status: "applied", level, targetId };
      }

      tx.update(contentRef, {
        deleted: true,
        deletedByUid: SYSTEM_ACTOR,
        deletedAt: FieldValue.serverTimestamp(),
        moderationHidden: true,
        body: "",
        updatedAt: FieldValue.serverTimestamp(),
      });

      const existing = targetSnap.exists ? targetSnap.data() : null;
      // 同一份內容只送一次（含管理員已結案的）。
      if (existing?.autoFilter?.contentHash === hash
        && sameCreateTime(existing.autoFilter.contentCreateTime, createTime)) {
        return { status: "applied", level, targetId };
      }

      const state = nextTargetState(
        existing ? { ...existing, firstReportAtMs: millisOf(existing.firstReportAt) } : null,
        { nowMs, reason: AUTO_REASON },
      );
      const { firstReportAtMs, lastReportAtMs, ...data } = state.data;
      // count 是檢舉人數：系統項目不算人。
      if (existing?.status === "open") data.count = existing.count || 0;
      else data.count = 0;
      // 前一份內容的還原紀錄不沿用到這一份。
      if (existing?.contentRestoredAt !== undefined) {
        data.contentRestoredAt = FieldValue.delete();
        data.contentRestoredCycle = FieldValue.delete();
      }
      tx.set(targetRef, {
        ...data,
        targetKey,
        targetType: type,
        ids,
        reportedUid: authorUid,
        firstReportAt: Timestamp.fromMillis(firstReportAtMs),
        lastReportAt: Timestamp.fromMillis(lastReportAtMs),
        expireAt: Timestamp.fromMillis(nowMs + REPORT_RETENTION_MS),
        autoFilter: {
          level, category, at: Timestamp.fromMillis(nowMs), contentHash: hash, contentCreateTime: createTime || null,
        },
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });

      let adminCycle = null;
      const notified = dailySnap.exists ? Number(dailySnap.data().notified) || 0 : 0;
      if (state.notify && notified < FILTER_DAILY_NOTIFY_LIMIT) {
        adminCycle = data.cycle;
        tx.set(dailyRef, {
          notified: notified + 1,
          expireAt: Timestamp.fromMillis(nowMs + REPORT_DAILY_TTL_MS),
        });
      }
      return { status: "applied", level, targetId, adminCycle };
    });
  }

  /**
   * @param {{type: "comment"|"reply", eventDocId: string, commentId: string, replyId?: string, data: object,
   *   createTime?: object}} input
   *   data 是觸發當下的文件內容；createTime 是觸發快照的建立時間。
   * @returns {Promise<null|{level: 1}|{level: 2, maskedBody: string}>} null＝沒有處理，呼叫端照原樣繼續。
   */
  async function moderate({ type, eventDocId, commentId, replyId, data, createTime }) {
    try {
      const body = data?.body;
      if (typeof body !== "string" || !body || data.deleted === true || !isDocId(data.authorUid)) return null;
      if (now() < ENFORCE_NOT_BEFORE_MS) return null;
      const { mode } = await source.getSettings();
      if (mode !== "enforce") return null;
      const ids = targetIds(type, { eventDocId, commentId, replyId });
      if (!ids) return null;
      const lists = await source.getLists();
      const { level, masked } = checkText(body, lists);
      if (!level) return null;
      const category = categoryOf(body, level, lists);

      const nowMs = now();
      const outcome = await apply({
        type, ids, body, masked, level, category, authorUid: data.authorUid, createTime, nowMs,
      });
      // 內文相同只有建立時間對不上：留下紀錄（只放原因代碼與內容類型）。
      if (outcome.reason) logger.warn(`${LABEL} skipped`, { reason: outcome.reason, type });
      // 已還原：不寫、不改、不通知；回 level 1 讓呼叫端不發新留言通知。
      if (outcome.status === "restored") return { level: 1 };
      if (outcome.level === 1) {
        if (outcome.status !== "stale") {
          await notifyAuthor({
            authorUid: data.authorUid, eventDocId, targetId: outcome.targetId, createTime, nowMs,
          });
        }
        if (outcome.adminCycle) {
          await notifyAdmins({ targetId: outcome.targetId, cycle: outcome.adminCycle, type, nowMs });
        }
        return { level: 1 };
      }
      // 重送期間詞庫改版、算不出遮法時不外送內文。
      return masked ? { level: 2, maskedBody: masked } : { level: 1 };
    } catch (error) {
      logger.warn(`${LABEL} failed`, { type, code: errorCode(error), author: maskUid(data?.authorUid) });
      return null;
    }
  }

  return { moderate };
}

/** events/{eventId}/comments/{commentId}/replies/{replyId} 的建立觸發。 */
function createOnEventReplyCreatedHandler({ moderate }) {
  return async function onEventReplyCreated(event) {
    const data = event?.data?.data?.();
    if (!data) return;
    const { eventId, commentId, replyId } = event.params || {};
    await moderate({
      type: "reply", eventDocId: eventId, commentId, replyId, data, createTime: event.data.createTime,
    });
  };
}

/**
 * 留言與回覆的更新觸發：作者自己刪除時，這一份內容的二級原文與還原標記一起刪；一級原文保留到期滿。
 * 建立時間對不上（同代號的其他份內容）的原文不動。
 * 其他更新（按讚、管理者操作）不讀不寫。
 */
function createOnModeratedContentUpdatedHandler({ db, logger = console }) {
  return async function onModeratedContentUpdated(event) {
    const before = event?.data?.before?.data?.();
    const after = event?.data?.after?.data?.();
    if (!before || !after) return;
    const selfDeleted = before.deleted !== true && after.deleted === true
      && typeof after.deletedByUid === "string" && after.deletedByUid === after.authorUid;
    if (!selfDeleted) return;
    const { eventId, commentId, replyId } = event.params || {};
    const type = replyId ? "reply" : "comment";
    const ids = targetIds(type, { eventDocId: eventId, commentId, replyId });
    if (!ids) return;
    try {
      const createTime = event.data.after.createTime;
      if (!createTime) return;
      const targetId = reportTargetId(buildTargetKey(type, ids));
      // 清理晚到時，這一份的原文可能已被移到另存的代號。
      const refs = [targetId, archivedOriginalId(targetId, createTime)]
        .map((id) => db.collection(ORIGINALS_COLLECTION).doc(id));
      await db.runTransaction(async (tx) => {
        const snaps = await Promise.all(refs.map((ref) => tx.get(ref)));
        snaps.forEach((snap, index) => {
          if (!snap.exists) return;
          const original = snap.data();
          if (!sameCreateTime(original.contentCreateTime, createTime)) return;
          if (original.level === 2 || original.restored === true) tx.delete(refs[index]);
        });
      });
    } catch (error) {
      logger.error(`${LABEL} original cleanup failed`, { type, code: errorCode(error) });
    }
  };
}

module.exports = {
  ORIGINALS_COLLECTION,
  ORIGINAL_RETENTION_MS,
  ENFORCE_NOT_BEFORE_MS,
  SYSTEM_ACTOR,
  FILTER_DAILY_NOTIFY_LIMIT,
  contentHash,
  contentPath,
  sameCreateTime,
  createContentModerator,
  createOnEventReplyCreatedHandler,
  createOnModeratedContentUpdatedHandler,
};
