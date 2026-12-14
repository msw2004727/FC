"use strict";
/**
 * 每日新活動的站內信合併通知（站長 2026-12-14：所有推播都要有站內信當最基礎的通知，避免推播故障時用戶完全沒收到；
 * 每日新活動選「一天合併一則」，收件人只限當天有收到新活動推播的人）。
 *
 * 做法：每晚 23:05（台北，新活動展開在 23:00 進入靜音時段後就停）讀當天建立的 webPushQueue，
 * 挑出 source=newEvent、kind=new_event 的佇列文件，依收件人合併成一封站內信 users/{uid}/inbox/ned_{dayKey}。
 * - 不改新活動展開流程（new-event-notify.js）與推播送出（web-push-sender.js）：推播成功、失敗、被略過都照樣寫站內信。
 * - 只用 createdAt 單欄位範圍查詢（不加複合索引），報名類佇列文件一起讀到後在記憶體濾掉。
 * - 文件 id 固定 ned_{dayKey} 並用 create()：同一天重跑只會撞號（ALREADY_EXISTS），不會寄兩封。
 * - 只寫 users/{uid}/inbox 新路徑（同 event-comment-notify），不寫舊 messages 集合。
 * - 「當天」以排程事件的 scheduleTime 為準（排程自己延遲跨日仍算預定那天）；讀佇列出錯整批不寫，當天 23:00～24:00 手動重跑即可補齊。
 *   手動執行若帶的是執行當下的 scheduleTime：隔天 23:00 前會被 too_early 擋下，23:00 後算的是隔天的份，補不到前一天。
 * - 寫入每批 100 人依序進行，並留時間預算，不會在 300 秒逾時被直接中斷而沒有 log（審查 P2-1）。
 */
const config = require("./web-push-config");
const { taipeiDayKey, formatTaipeiDateTime } = require("./notification-fields");
const { buildInboxMessageDoc } = require("./inbox-message-doc");

const LOG_RUN = "[newEventInboxDigest] run";
const LOG_ERROR = "[newEventInboxDigest] error";

const NEW_EVENT_INBOX_DIGEST_OPTIONS = Object.freeze({
  region: "asia-east1", schedule: "5 23 * * *", timeZone: "Asia/Taipei",
  memory: "256MiB", timeoutSeconds: 300, minInstances: 0, maxInstances: 1, retryCount: 0,
});

const PAGE_SIZE = 500;
// 佇列讀取上限：新活動每次展開最多 500 人、每人每天最多 5 則，加上報名類，正常一天遠低於此；超過就停讀並記 log。
const MAX_QUEUE_READS = 20000;
// 寫站內信每批人數（一批寫完才下一批，避免單一實例一次發出上萬個寫入）。
const WRITE_CHUNK = 100;
// 寫入時間預算：timeoutSeconds 300 秒扣掉讀取與收尾的餘裕；超過就停寫並記 log（剩下的人當天手動重跑可補）。
const WRITE_TIME_BUDGET_MS = 240 * 1000;
// 實際執行時刻比預定時刻晚這麼多，log 標 late（排程延遲或手動補跑）。
const LATE_AFTER_MS = 30 * 60 * 1000;
// 當天 23:00 前不寄（第二輪審查 P2-A）：新活動展開 23:00 才停，太早執行會先寄出不完整的 ned_{當天}，
// 晚上正式排程撞號後下午新增的行就補不回來。
const EARLIEST_RUN_OFFSET_MS = 23 * 60 * 60 * 1000;
const MAX_ITEMS_PER_DIGEST = 10;
const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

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

/** 台北當天 00:00 的 UTC 毫秒。 */
function taipeiDayStartMs(nowMs) {
  return Math.floor((nowMs + TAIPEI_OFFSET_MS) / DAY_MS) * DAY_MS - TAIPEI_OFFSET_MS;
}

function toMillis(v) {
  if (v && typeof v.toMillis === "function") return v.toMillis();
  if (v instanceof Date) return v.getTime();
  return NaN;
}

/**
 * 推播的一則（new-event-notify-core.buildNewEventNotice：「羽球有新活動囉！」／「12/16（二）19:00，點開看看」）
 * 轉成站內信的一行「・羽球　12/16（二）19:00」；格式對不上就原樣接起來（測試鎖住與 buildNewEventNotice 一致）。
 */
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
  db, FieldValue, logger, now = () => Date.now(), settings = config,
  maxQueueReads = MAX_QUEUE_READS, writeChunk = WRITE_CHUNK, writeTimeBudgetMs = WRITE_TIME_BUDGET_MS,
}) {
  async function dispatchNewEventInboxDigest(event) {
    const nowMs = now();
    // 審查 P3-1：用排程事件的預定時刻決定「當天」；沒有（手動測試呼叫）才用現在。
    const scheduledMs = Date.parse(event?.scheduleTime || "");
    const baseMs = Number.isFinite(scheduledMs) ? scheduledMs : nowMs;
    const dayKey = taipeiDayKey(baseMs);
    const startMs = taipeiDayStartMs(baseMs);
    const endMs = Math.min(nowMs, startMs + DAY_MS);
    const stats = {
      queueRead: 0, matched: 0, recipients: 0, written: 0, deduped: 0, failed: 0, skipped: 0,
      truncated: false, late: nowMs - baseMs > LATE_AFTER_MS,
    };
    const logRun = (outcome, reason) => logger.info(LOG_RUN, { outcome, reason: reason || "", ...stats });
    if (nowMs < startMs + EARLIEST_RUN_OFFSET_MS) {
      logRun("skipped", "too_early");
      return;
    }

    const linesByUid = new Map();
    try {
      let cursor = null;
      for (;;) {
        let query = db.collection(settings.WEB_PUSH_COLLECTIONS.queue)
          .where("createdAt", ">=", new Date(startMs))
          .where("createdAt", "<", new Date(endMs))
          .orderBy("createdAt", "asc")
          .limit(PAGE_SIZE);
        if (cursor) query = query.startAfter(cursor);
        const snap = await query.get();
        const docs = Array.isArray(snap.docs) ? snap.docs : [];
        for (const doc of docs) {
          const data = doc.data() || {};
          if (data.source !== settings.WEB_PUSH_NEW_EVENT_SOURCE || data.kind !== settings.WEB_PUSH_NEW_EVENT_KIND) continue;
          const uid = typeof data.recipientUid === "string" ? data.recipientUid : "";
          if (!uid || uid.includes("/") || uid === "." || uid === "..") continue;
          stats.matched += 1;
          const list = linesByUid.get(uid) || [];
          list.push({ line: digestLineOf(data.title, data.body), at: toMillis(data.createdAt) });
          linesByUid.set(uid, list);
        }
        stats.queueRead += docs.length;
        if (docs.length < PAGE_SIZE) break;
        cursor = docs[docs.length - 1];
        if (stats.queueRead >= maxQueueReads) {
          // 剛好讀滿上限時多看 1 筆，後面沒資料就不算截斷（多 1 次讀取）。
          const peek = await db.collection(settings.WEB_PUSH_COLLECTIONS.queue)
            .where("createdAt", ">=", new Date(startMs))
            .where("createdAt", "<", new Date(endMs))
            .orderBy("createdAt", "asc")
            .limit(1)
            .startAfter(cursor)
            .get();
          stats.truncated = Array.isArray(peek.docs) && peek.docs.length > 0;
          break;
        }
      }
    } catch (error) {
      // 審查 P2-2：讀到一半出錯就整批不寫。固定 id＋create() 下，先寄出不完整的信會讓之後重跑補不回缺的行；
      // 整批不寫時，當天在 Cloud Scheduler 手動重跑一次就能完整補上（推播本身不受影響）。
      logger.error(LOG_ERROR, { stage: "queue_read", code: safeErrorCode(error) });
      stats.recipients = linesByUid.size;
      logRun("failed", "queue_read");
      return;
    }

    stats.recipients = linesByUid.size;
    if (stats.recipients === 0) {
      logRun("ok", stats.truncated ? "truncated" : "empty");
      return;
    }

    // 顯示時間用預定時刻（排程延遲跨日也顯示預定那天）。
    const time = formatTaipeiDateTime(baseMs);
    // async：buildInboxMessageDoc 等同步丟錯也變成 rejected，allSettled 接得到，不會讓整批中斷。
    const writeDigest = async (uid, items) => {
      items.sort((a, b) => (a.at || 0) - (b.at || 0));
      const doc = buildInboxMessageDoc({
        id: `ned_${dayKey}`,
        title: DIGEST_TITLE,
        body: buildDigestBody(items.map((item) => item.line)),
        type: "activity",
        typeName: "活動",
        time,
        fromUid: "system",
      }, { createdAt: FieldValue.serverTimestamp() });
      return db.collection("users").doc(uid).collection("inbox").doc(doc.id).create(doc);
    };

    const entries = [...linesByUid.entries()];
    let timeUp = false;
    for (let i = 0; i < entries.length; i += writeChunk) {
      if (now() - nowMs > writeTimeBudgetMs) {
        timeUp = true;
        stats.skipped = entries.length - i;
        break;
      }
      const chunk = entries.slice(i, i + writeChunk);
      const outcomes = await Promise.allSettled(chunk.map(([uid, items]) => writeDigest(uid, items)));
      for (const outcome of outcomes) {
        if (outcome.status === "fulfilled") stats.written += 1;
        else if (isAlreadyExists(outcome.reason)) stats.deduped += 1;
        else stats.failed += 1;
      }
    }
    if (stats.failed > 0) logger.error(LOG_ERROR, { stage: "inbox_create", code: "partial", failed: stats.failed });
    const reason = timeUp ? "time_budget" : stats.truncated ? "truncated" : "";
    logRun(stats.failed > 0 || timeUp || stats.truncated ? "partial" : "ok", reason);
  }
  return dispatchNewEventInboxDigest;
}

module.exports = {
  NEW_EVENT_INBOX_DIGEST_OPTIONS,
  PAGE_SIZE,
  MAX_QUEUE_READS,
  WRITE_CHUNK,
  WRITE_TIME_BUDGET_MS,
  MAX_ITEMS_PER_DIGEST,
  DIGEST_TITLE,
  DIGEST_FOOTER,
  taipeiDayStartMs,
  digestLineOf,
  buildDigestBody,
  createNewEventInboxDigestHandler,
};
