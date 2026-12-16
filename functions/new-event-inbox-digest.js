"use strict";
/**
 * 每日新活動的站內信合併通知 v2（站長 2026-12-14 決定，顧問 §3.1770／§3.1772 採乙）：
 * 收件人改為「喜好運動、地區、個人開關都符合就寄」，不管有沒有開推播；
 * 每晚 23:05 自己重算（讀當天建立的活動，再展開收件人），不讀推播佇列；
 * 推播總開關關閉時摘要照寄；只寫站內信 users/{uid}/inbox/ned_{dayKey}。
 * - 不改新活動展開流程（new-event-notify.js）與推播送出（web-push-sender.js）；
 *   收件人查詢與可見性判斷共用 new-event-notify-core／new-event-audience。
 * - 只用 createdAt 單欄位範圍查詢（不加複合索引）。
 * - 文件 id 固定 ned_{dayKey} 並用 create()：同一天重跑只會撞號（ALREADY_EXISTS），不會寄兩封。
 * - 「當天」以排程事件的 scheduleTime 為準；讀取（活動、使用者、報名）出錯整批不寫，
 *   當天 23:00～24:00 手動重跑即可補齊。
 * - 寫入每批 100 人依序進行，並留時間預算，不會在 300 秒逾時被直接中斷而沒有 log。
 * - 保留帳號（測試／審查帳號）不寄摘要；推播不排除（QA 推播測試仍需要）。
 */
const { taipeiDayKey, formatTaipeiDateTime } = require("./notification-fields");
const { buildInboxMessageDoc } = require("./inbox-message-doc");
const core = require("./new-event-notify-core");
const audience = require("./new-event-audience");
// 保留帳號先用 QA_UID_RE（已含審查帳號 ^U0{28}009[0-9]$）。
// 3b 合進 main 後改用共用常數：QA_UID_RE.test(uid) || REVIEWER_RESERVED_UID_RE.test(uid)。
const { QA_UID_RE } = require("./qa-test-mode-core");

const LOG_RUN = "[newEventInboxDigest] run";
const LOG_ERROR = "[newEventInboxDigest] error";
const LOG_WARN = "[newEventInboxDigest] truncated";

const NEW_EVENT_INBOX_DIGEST_OPTIONS = Object.freeze({
  region: "asia-east1", schedule: "5 23 * * *", timeZone: "Asia/Taipei",
  memory: "256MiB", timeoutSeconds: 300, minInstances: 0, maxInstances: 1, retryCount: 0,
});

const MAX_EVENT_READS = 500;
const MAX_USERS_PER_SPORT = 5000;
const MAX_DIGEST_WRITES_PER_RUN = 5000;
const WRITE_CHUNK = 100;
const WRITE_TIME_BUDGET_MS = 240 * 1000;
const LATE_AFTER_MS = 30 * 60 * 1000;
const EARLIEST_RUN_OFFSET_MS = 23 * 60 * 60 * 1000;
const MAX_ITEMS_PER_DIGEST = 10;
const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

const DIGEST_TITLE = "今天有符合你喜好的新活動";
const DIGEST_FOOTER = "到「活動」頁查看詳情。";
const NOTICE_TITLE_SUFFIX = "有新活動囉！";
const NOTICE_BODY_SUFFIX = "，點開看看";

const isAlreadyExists = (error) => error?.code === 6 || error?.code === "already-exists";

function safeErrorCode(error) {
  const code = error && error.code;
  if (typeof code === "number" && Number.isFinite(code)) return String(code);
  if (typeof code === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(code)) return code;
  return "unknown";
}

function taipeiDayStartMs(nowMs) {
  return Math.floor((nowMs + TAIPEI_OFFSET_MS) / DAY_MS) * DAY_MS - TAIPEI_OFFSET_MS;
}

function creationWindowOf(baseMs) {
  const dayStart = taipeiDayStartMs(baseMs);
  return { fromMs: dayStart - HOUR_MS, toMs: dayStart + 23 * HOUR_MS };
}

function isMailableUid(uid) {
  return typeof uid === "string" && uid.length > 0 && !uid.includes("/") && uid !== "." && uid !== "..";
}

function isReservedUid(uid) {
  return QA_UID_RE.test(uid);
}

function digestLineOf(title, body) {
  const t = String(title || "");
  const b = String(body || "");
  const sport = t.endsWith(NOTICE_TITLE_SUFFIX) ? t.slice(0, -NOTICE_TITLE_SUFFIX.length) : t;
  const when = b.endsWith(NOTICE_BODY_SUFFIX) ? b.slice(0, -NOTICE_BODY_SUFFIX.length) : b;
  return `・${sport}　${when}`.trim();
}

function buildDigestBody(lines) {
  const shown = lines.slice(0, MAX_ITEMS_PER_DIGEST);
  const more = lines.length - shown.length;
  const parts = [...shown];
  if (more > 0) parts.push(`還有 ${more} 項`);
  parts.push(DIGEST_FOOTER);
  return parts.join("\n");
}

function createNewEventInboxDigestHandler({
  db, FieldValue, logger, now = () => Date.now(),
  maxEventReads = MAX_EVENT_READS, maxUsersPerSport = MAX_USERS_PER_SPORT,
  maxWrites = MAX_DIGEST_WRITES_PER_RUN, writeChunk = WRITE_CHUNK,
  writeTimeBudgetMs = WRITE_TIME_BUDGET_MS,
}) {
  async function dispatchNewEventInboxDigest(event) {
    const nowMs = now();
    const scheduledMs = Date.parse(event?.scheduleTime || "");
    const baseMs = Number.isFinite(scheduledMs) ? scheduledMs : nowMs;
    const dayKey = taipeiDayKey(baseMs);
    const dayStart = taipeiDayStartMs(baseMs);
    const { fromMs, toMs } = creationWindowOf(baseMs);
    const stats = {
      eventsRead: 0, eligibleEvents: 0, ineligible: {},
      creatorLimit: 0, sports: 0, usersRead: 0, registrationsReads: 0,
      candidates: 0, recipients: 0,
      skippedReserved: 0, skippedBlocked: 0, skippedDeleting: 0,
      written: 0, deduped: 0, failed: 0,
      skippedByCap: 0, skippedByTime: 0,
      truncated: [], late: nowMs - baseMs > LATE_AFTER_MS,
    };
    const logRun = (outcome, reason) => logger.info(LOG_RUN, {
      outcome, reason: reason || "", ...stats,
      ineligible: { ...stats.ineligible },
      truncated: [...stats.truncated],
    });
    const markTruncated = (reason) => {
      if (!stats.truncated.includes(reason)) stats.truncated.push(reason);
    };

    if (nowMs < dayStart + EARLIEST_RUN_OFFSET_MS) {
      logRun("skipped", "too_early");
      return;
    }

    const itemsByUid = new Map();
    // 刪除帳號執行中（accountDeletionExecuting === true）的人不寄，避免刪完信箱後又寫進一封（§3.1850 修法 A）。
    // 只看 Executing、不看 Pending：冷靜期內照常收信。
    const deletingUids = new Set();
    let readStage = "events_read";
    try {
      const evSnap = await db.collection("events")
        .where("createdAt", ">=", new Date(fromMs))
        .where("createdAt", "<", new Date(toMs))
        .orderBy("createdAt", "asc")
        .limit(maxEventReads + 1)
        .get();
      const evDocs = Array.isArray(evSnap.docs) ? evSnap.docs : [];
      const eventsTruncated = evDocs.length > maxEventReads;
      const keptDocs = eventsTruncated ? evDocs.slice(0, maxEventReads) : evDocs;
      if (eventsTruncated) markTruncated("events_cap");
      stats.eventsRead = keptDocs.length;

      const creatorCounts = new Map();
      const eligible = [];
      for (const doc of keptDocs) {
        const data = doc.data() || {};
        const reason = core.dispatchTimeReason(data, doc.id, nowMs);
        if (reason) {
          stats.ineligible[reason] = (stats.ineligible[reason] || 0) + 1;
          continue;
        }
        const creator = data.creatorUid;
        const count = (creatorCounts.get(creator) || 0) + 1;
        creatorCounts.set(creator, count);
        if (count > core.CREATOR_EXPANSIONS_PER_DAY) {
          stats.creatorLimit += 1;
          continue;
        }
        eligible.push({ id: doc.id, ev: data, startMs: core.toMillis(data.startTimestamp) });
      }
      stats.eligibleEvents = eligible.length;

      const sportSet = new Set();
      const sportList = [];
      for (const e of eligible) {
        if (!sportSet.has(e.ev.sportTag)) {
          sportSet.add(e.ev.sportTag);
          sportList.push(e.ev.sportTag);
        }
      }
      stats.sports = sportList.length;

      readStage = "users_query";
      const usersBySport = new Map();
      for (const tag of sportList) {
        const result = await audience.fetchFavSportUsers(db, tag, {
          limit: maxUsersPerSport, withDeletionFlag: true,
        });
        stats.usersRead += result.users.length;
        if (result.truncated) markTruncated("users_cap");
        for (const u of result.users) if (u.deleting === true) deletingUids.add(u.uid);
        usersBySport.set(tag, result.users);
      }

      readStage = "registrations_read";
      for (const e of eligible) {
        const citySet = new Set(core.resolveTargetCities(e.ev));
        const users = usersBySport.get(e.ev.sportTag) || [];
        const r = await audience.resolveEventCandidates(db, {
          eventDocId: e.id, ev: e.ev, users, citySet,
        });
        stats.skippedBlocked += r.blocked;
        if (r.registrationsRead) stats.registrationsReads += 1;
        const notice = core.buildNewEventNotice({
          sportTag: e.ev.sportTag, startMs: e.startMs, eventId: e.id,
        });
        const line = digestLineOf(notice.title, notice.body);
        for (const uid of r.candidates) {
          if (!isMailableUid(uid)) continue;
          const list = itemsByUid.get(uid) || [];
          list.push({ line, startMs: e.startMs, id: e.id });
          itemsByUid.set(uid, list);
        }
      }
    } catch (error) {
      logger.error(LOG_ERROR, { stage: readStage, code: safeErrorCode(error) });
      logRun("failed", readStage);
      return;
    }

    stats.candidates = itemsByUid.size;
    for (const uid of [...itemsByUid.keys()]) {
      if (isReservedUid(uid)) {
        itemsByUid.delete(uid);
        stats.skippedReserved += 1;
      } else if (deletingUids.has(uid)) {
        itemsByUid.delete(uid);
        stats.skippedDeleting += 1;
      }
    }
    const uids = [...itemsByUid.keys()].sort();
    stats.recipients = uids.length;

    const warnBody = () => ({
      reasons: [...stats.truncated], eventsRead: stats.eventsRead,
      usersRead: stats.usersRead, recipients: stats.recipients,
      written: stats.written, skippedByCap: stats.skippedByCap,
      skippedByTime: stats.skippedByTime,
    });

    if (uids.length === 0) {
      if (stats.truncated.length) {
        logger.warn(LOG_WARN, warnBody());
        logRun("partial", stats.truncated[0]);
      } else {
        logRun("ok", "empty");
      }
      return;
    }

    const time = formatTaipeiDateTime(baseMs);
    const writeDigest = async (uid, items) => {
      const sorted = [...items].sort((a, b) =>
        (a.startMs - b.startMs) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const doc = buildInboxMessageDoc({
        id: `ned_${dayKey}`,
        title: DIGEST_TITLE,
        body: buildDigestBody(sorted.map((x) => x.line)),
        type: "activity", typeName: "活動",
        time, fromUid: "system",
      }, { createdAt: FieldValue.serverTimestamp() });
      return db.collection("users").doc(uid).collection("inbox").doc(doc.id).create(doc);
    };

    let i = 0;
    while (i < uids.length) {
      if (now() - nowMs > writeTimeBudgetMs) {
        stats.skippedByTime = uids.length - i;
        markTruncated("time_budget");
        break;
      }
      const room = maxWrites - stats.written;
      if (room <= 0) {
        stats.skippedByCap = uids.length - i;
        markTruncated("write_cap");
        break;
      }
      const chunkSize = Math.min(writeChunk, room);
      const chunk = uids.slice(i, i + chunkSize);
      const outcomes = await Promise.allSettled(
        chunk.map((uid) => writeDigest(uid, itemsByUid.get(uid)))
      );
      for (const outcome of outcomes) {
        if (outcome.status === "fulfilled") stats.written += 1;
        else if (isAlreadyExists(outcome.reason)) stats.deduped += 1;
        else stats.failed += 1;
      }
      i += chunk.length;
    }

    if (stats.failed > 0) {
      logger.error(LOG_ERROR, { stage: "inbox_create", code: "partial", failed: stats.failed });
    }
    if (stats.truncated.length) {
      logger.warn(LOG_WARN, warnBody());
    }
    const outcome = stats.failed > 0 || stats.truncated.length > 0 ? "partial" : "ok";
    const reason = stats.truncated[0] || "";
    logRun(outcome, reason);
  }
  return dispatchNewEventInboxDigest;
}

module.exports = {
  NEW_EVENT_INBOX_DIGEST_OPTIONS,
  MAX_EVENT_READS,
  MAX_USERS_PER_SPORT,
  MAX_DIGEST_WRITES_PER_RUN,
  WRITE_CHUNK,
  WRITE_TIME_BUDGET_MS,
  MAX_ITEMS_PER_DIGEST,
  DIGEST_TITLE,
  DIGEST_FOOTER,
  taipeiDayStartMs,
  creationWindowOf,
  isMailableUid,
  isReservedUid,
  digestLineOf,
  buildDigestBody,
  createNewEventInboxDigestHandler,
};
