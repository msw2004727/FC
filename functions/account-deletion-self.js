"use strict";

/**
 * 刪除帳號本人 Callable（W3）。
 * 冷啟動規則：模組頂層只 require crypto、account-deletion-config、notification-fields；
 * 其他模組在第一次使用時才載入並快取。
 */

const crypto = require("crypto");
const {
  ACCOUNT_DELETION_REQUESTS,
  CASE_ID_RE,
  readAccountDeletionEnabled,
} = require("./account-deletion-config");
const { maskUid, taipeiDayKey, formatTaipeiDateTime } = require("./notification-fields");

const DAY_MS = 24 * 60 * 60 * 1000;

const ACCOUNT_DELETION_SELF_OPTIONS = Object.freeze({
  region: "asia-east1",
  minInstances: 0,
  maxInstances: 5,
  timeoutSeconds: 30,
  memory: "256MiB",
});

const SELF_ACTIONS = Object.freeze(["status", "submit", "withdraw", "listMyComments"]);
const SUBMIT_LIMITS = Object.freeze({
  minIntervalMs: 60000,
  maxPer24h: 3,
  dailyCap: 50,
});
const NOTICE_VERSION_RE = /^v[0-9]{1,3}-[0-9]{8}$/;
// 伺服器接受的刪除帳號說明版本（顧問 §3.1881 第 1 點）：格式對但不在清單內一律拒絕；改版時可暫時同時列新舊兩版。
// FC-B 前端有對應的固定值測試，兩邊必須一致。
const ACCEPTED_NOTICE_VERSIONS = Object.freeze(["v1-20261215", "v2-20270115"]);
// iPhone App 外殼在瀏覽器識別字串加的標記（§3.2231）；只用來記申請來源，不是安全邊界
const IOS_APP_UA_MARK = "ToosterXiOS/";
const CASE_ID_CHARSET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

const ERROR_CODES = Object.freeze({
  UNAUTHENTICATED: "UNAUTHENTICATED",
  UNKNOWN_ACTION: "UNKNOWN_ACTION",
  ACCOUNT_NOT_ELIGIBLE: "ACCOUNT_NOT_ELIGIBLE",
  DISABLED: "DISABLED",
  INVALID_ARGUMENT: "INVALID_ARGUMENT",
  RATE_LIMITED: "RATE_LIMITED",
  DAILY_CAP: "DAILY_CAP",
  SUBMIT_REJECTED: "SUBMIT_REJECTED",
  RECORD_INVALID: "RECORD_INVALID",
  ALREADY_PROCESSING: "ALREADY_PROCESSING",
  WITHDRAW_REJECTED: "WITHDRAW_REJECTED",
  INTERNAL_ERROR: "INTERNAL_ERROR",
});

const ACTIVE_STATES = Object.freeze([
  "cooling_off",
  "pending_duties",
  "awaiting_confirmation",
  "manual_review",
  "executing",
]);

function isFromIosApp(request) {
  const headers = request && request.rawRequest ? request.rawRequest.headers : null;
  const ua = headers ? headers["user-agent"] : null;
  return typeof ua === "string" && ua.includes(IOS_APP_UA_MARK);
}

function sha256Hex(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function publicStatusOf(record) {
  if (record === null || record === undefined) return "none";
  switch (record.state) {
    case "cooling_off":
      return "submitted";
    case "pending_duties":
      return "on_hold";
    case "awaiting_confirmation":
      return "reviewing";
    case "manual_review":
      if (record.manualFrom === "pending_duties") return "on_hold";
      if (record.manualFrom === "executing") return "processing";
      return "none";
    case "executing":
      return "processing";
    case "withdrawn":
      return "withdrawn";
    case "completed":
      return "none";
    default:
      return "none";
  }
}

function canWithdraw(record) {
  if (record === null || record === undefined) return false;
  if (record.state === "cooling_off"
    || record.state === "pending_duties"
    || record.state === "awaiting_confirmation") {
    return true;
  }
  return record.state === "manual_review" && record.manualFrom === "pending_duties";
}

function generateCaseId({ nowMs, randomInt }) {
  const mmdd = taipeiDayKey(nowMs).slice(4);
  let suffix = "";
  for (let i = 0; i < 4; i += 1) {
    const index = randomInt(0, CASE_ID_CHARSET.length);
    suffix += CASE_ID_CHARSET.charAt(index);
  }
  return `DR-${mmdd}-${suffix}`;
}

function evaluateSubmitRate({ stamps, nowMs }) {
  const dayAgo = nowMs - DAY_MS;
  const list = Array.isArray(stamps) ? stamps : [];
  const recent = list
    .filter((stamp) => Number.isSafeInteger(stamp) && stamp > dayAgo && stamp <= nowMs)
    .sort((left, right) => left - right);
  if (recent.length > 0) {
    const last = recent[recent.length - 1];
    if (nowMs - last < SUBMIT_LIMITS.minIntervalMs) {
      return { ok: false, code: "RATE_LIMITED" };
    }
  }
  if (recent.length >= SUBMIT_LIMITS.maxPer24h) {
    return { ok: false, code: "RATE_LIMITED" };
  }
  return { ok: true, recent };
}

function pickRecord(data, recordKeys) {
  const record = {};
  for (const key of recordKeys) record[key] = data ? data[key] : undefined;
  return record;
}

function caseView(record, data) {
  if (record === null || record === undefined
    || record.state === "completed" || record.state === "withdrawn") {
    const withdrawn = Boolean(record && record.state === "withdrawn");
    return {
      caseId: withdrawn && data ? (data.caseId !== undefined ? data.caseId : null) : null,
      status: withdrawn ? "withdrawn" : "none",
      canWithdraw: false,
      submittedAt: null,
      withdrawableUntil: null,
      dueAt: null,
      holdReason: null,
    };
  }
  const status = publicStatusOf(record);
  let holdReason = null;
  if (status === "on_hold") {
    holdReason = record.state === "pending_duties" ? "duties_outstanding" : "manual_review";
  }
  return {
    caseId: data && data.caseId !== undefined ? data.caseId : null,
    status,
    canWithdraw: canWithdraw(record),
    submittedAt: record.requestedAt,
    withdrawableUntil: record.requestedAt + 7 * DAY_MS,
    dueAt: record.requestedAt + 30 * DAY_MS,
    holdReason,
    // 查詢碼只回給本人；撤回後走上面的分支不回，舊申請沒有這一欄
    ...(data && loadModules().isStatusCode(data.statusCode) ? { statusCode: data.statusCode } : {}),
  };
}

function isAlreadyExists(error) {
  return Boolean(error)
    && (error.code === 6
      || error.code === "already-exists"
      || /ALREADY_EXISTS/.test(String(error.message)));
}

async function batchDelete(db, refs) {
  if (!Array.isArray(refs) || refs.length === 0) return;
  for (let i = 0; i < refs.length; i += 400) {
    const chunk = refs.slice(i, i + 400);
    if (chunk.length === 0) continue;
    if (typeof db.batch === "function") {
      const batch = db.batch();
      for (const ref of chunk) batch.delete(ref);
      await batch.commit();
    } else {
      for (const ref of chunk) await ref.delete();
    }
  }
}

let lazyModules = null;

function loadModules() {
  if (lazyModules !== null) return lazyModules;
  const state = require("./account-deletion-state");
  const plan = require("./account-deletion-plan");
  const locations = require("./account-deletion-locations");
  const inbox = require("./inbox-message-doc");
  const push = require("./web-push-config");
  const iosPush = require("./ios-push-config");
  const statusLookup = require("./account-deletion-status-lookup");
  const authSource = require("./auth-source");
  lazyModules = {
    RECORD_KEYS: state.RECORD_KEYS,
    COOLING_OFF_DAYS: state.COOLING_OFF_DAYS,
    validateRecord: state.validateRecord,
    transition: state.transition,
    computeSeedCommitment: plan.computeSeedCommitment,
    isExcludedUid: locations.isExcludedUid,
    loadLocationTable: locations.loadLocationTable,
    buildInboxMessageDoc: inbox.buildInboxMessageDoc,
    WEB_PUSH_COLLECTIONS: push.WEB_PUSH_COLLECTIONS,
    IOS_PUSH_COLLECTIONS: iosPush.IOS_PUSH_COLLECTIONS,
    generateStatusCode: statusLookup.generateStatusCode,
    isStatusCode: statusLookup.isStatusCode,
    shouldSkipLineForAppleMember: authSource.shouldSkipLineForAppleMember,
  };
  return lazyModules;
}

const REQUIRED_DEPS = Object.freeze([
  "db",
  "FieldValue",
  "FieldPath",
  "HttpsError",
  "logger",
  "now",
  "randomBytes",
  "randomInt",
]);

function createAccountDeletionSelfHandler(deps = {}) {
  for (const key of REQUIRED_DEPS) {
    if (!deps[key]) throw new TypeError(`createAccountDeletionSelfHandler: missing ${key}`);
  }
  const db = deps.db;
  const FieldValue = deps.FieldValue;
  const HttpsError = deps.HttpsError;
  const logger = deps.logger;
  const now = deps.now;
  const randomBytes = deps.randomBytes;
  const randomInt = deps.randomInt;
  const hashFn = typeof deps.hashFn === "function" ? deps.hashFn : sha256Hex;
  const loadTable = typeof deps.loadTable === "function"
    ? deps.loadTable
    : () => loadModules().loadLocationTable();

  function httpsError(kind, code) {
    return new HttpsError(kind, code, { code });
  }

  // 送出申請／本人撤回 LINE 通知（§3.1886 第一點、§3.1889 補）：選填 pushText（測試）或 getMessagingApi＋getChannelAccessToken（index.js），
  // 第一次用到才載入 line-notice 模組；兩者都沒注入時不發，只記 not_configured。
  let lineNotifiers = null;
  function getLineNotifiers() {
    if (lineNotifiers !== null) return lineNotifiers;
    const lineNotice = require("./account-deletion-line-notice");
    let pushText = typeof deps.pushText === "function" ? deps.pushText : null;
    if (pushText === null && typeof deps.getMessagingApi === "function"
      && typeof deps.getChannelAccessToken === "function") {
      pushText = lineNotice.createLinePushText({
        getMessagingApi: deps.getMessagingApi,
        getChannelAccessToken: deps.getChannelAccessToken,
      });
    }
    if (pushText === null) return null;
    lineNotifiers = {
      submit: lineNotice.createDeletionSubmittedLineNotifier({ db, logger, pushText }),
      withdraw: lineNotice.createDeletionWithdrawnLineNotifier({ db, logger, pushText }),
    };
    return lineNotifiers;
  }

  // 失敗只記 warn（uid 遮罩），不影響主結果
  async function sendSelfLineNotice(kind, uid, caseId, extra) {
    try {
      const notifiers = getLineNotifiers();
      if (notifiers === null) {
        logger.info(`[accountDeletionSelf] ${kind} line notice`, { caseId, outcome: "not_configured" });
        return;
      }
      await notifiers[kind]({ uid, caseId, ...extra });
    } catch (error) {
      warnSideEffect(`[accountDeletionSelf] ${kind} line notice failed`, uid, caseId, error);
    }
  }

  function warnSideEffect(message, uid, caseId, error) {
    logger.warn(message, {
      uid: maskUid(uid),
      caseId: caseId !== undefined ? caseId : null,
      code: error && error.code !== undefined ? error.code : null,
    });
  }

  // Apple 會員沒有 LINE，畫面不寫 LINE 通知；讀不到來源時照 true，不影響查詢與送出
  async function withLineNotice(uid, view, mods) {
    const apple = await mods.shouldSkipLineForAppleMember({ db, uid, logger, entry: "accountDeletionSelf" });
    return { ...view, lineNotice: !apple };
  }

  async function writeInbox(uid, caseId, suffix, title, body, nowMs, mods) {
    const messageId = `acctdel_${caseId}_${suffix}`;
    const inboxRef = db.collection("users").doc(uid).collection("inbox").doc(messageId);
    const doc = mods.buildInboxMessageDoc({
      id: messageId,
      title,
      body,
      type: "system",
      typeName: "系統",
      time: formatTaipeiDateTime(nowMs),
      senderName: "系統",
      fromUid: "system",
      actionStatus: null,
      meta: { caseId },
    }, { createdAt: FieldValue.serverTimestamp() });
    try {
      await inboxRef.create(doc);
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
    }
  }

  async function handleSubmit(uid, data, mods, nowMs, fromIosApp) {
    if (data.confirm !== true) {
      throw httpsError("invalid-argument", ERROR_CODES.INVALID_ARGUMENT);
    }
    if (typeof data.noticeVersion !== "string" || !NOTICE_VERSION_RE.test(data.noticeVersion)) {
      throw httpsError("invalid-argument", ERROR_CODES.INVALID_ARGUMENT);
    }
    if (!ACCEPTED_NOTICE_VERSIONS.includes(data.noticeVersion)) {
      throw httpsError("invalid-argument", ERROR_CODES.INVALID_ARGUMENT);
    }
    // 2026-12 §3.1983 站長決定取消送出前 5 分鐘重新登入（LIFF 下只能證明持有 LINE 權杖，且在 iOS／TWA 造成迴圈）；保護改由勾選、7 天冷靜期、可撤回、站內信與 LINE 通知、站長逐筆確認承擔

    const reqRef = db.collection(ACCOUNT_DELETION_REQUESTS).doc(uid);
    const dayKey = taipeiDayKey(nowMs);
    const dailyRef = db.collection("accountDeletionLimits").doc(`daily-${dayKey}`);

    let outcome;
    try {
      outcome = await db.runTransaction(async (tx) => {
        const reqSnap = await tx.get(reqRef);
        const dailySnap = await tx.get(dailyRef);

        let existingData = null;
        let record = null;
        if (reqSnap && reqSnap.exists === true) {
          existingData = reqSnap.data() || {};
          record = pickRecord(existingData, mods.RECORD_KEYS);
          if (mods.validateRecord(record) !== null) {
            return { reject: "RECORD_INVALID" };
          }
        }

        if (record !== null && ACTIVE_STATES.includes(record.state)) {
          return {
            created: false,
            case: caseView(record, existingData),
            caseId: existingData && existingData.caseId !== undefined ? existingData.caseId : null,
          };
        }

        const stamps = existingData && Array.isArray(existingData.submitStamps)
          ? existingData.submitStamps
          : [];
        const rate = evaluateSubmitRate({ stamps, nowMs });
        if (!rate.ok) return { reject: rate.code };

        const dailyCount = dailySnap && dailySnap.exists === true
          ? Number((dailySnap.data() || {}).count || 0)
          : 0;
        if (Number.isFinite(dailyCount) && dailyCount >= SUBMIT_LIMITS.dailyCap) {
          return { reject: "DAILY_CAP" };
        }

        const tr = mods.transition({ record, event: { type: "submit" }, nowMs });
        if (tr.ok !== true) return { reject: "SUBMIT_REJECTED" };

        const caseId = generateCaseId({ nowMs, randomInt });
        if (!CASE_ID_RE.test(caseId)) return { reject: "RECORD_INVALID" };

        const seed = randomBytes(32).toString("hex");
        const seedCommitment = mods.computeSeedCommitment({ seed, hashFn });
        const newRecord = tr.record;
        const newData = {
          state: newRecord.state,
          requestedAt: newRecord.requestedAt,
          summaryHash: newRecord.summaryHash,
          summaryIssuedAt: newRecord.summaryIssuedAt,
          executionStartedAt: newRecord.executionStartedAt,
          manualFrom: newRecord.manualFrom,
          withdrawnBy: newRecord.withdrawnBy,
          completedAt: newRecord.completedAt,
          caseId,
          statusCode: mods.generateStatusCode(randomInt),
          seed,
          seedCommitment,
          noticeVersion: data.noticeVersion,
          source: "fcb",
          fromIosApp,
          submitStamps: [...rate.recent, nowMs],
          schemaVersion: 1,
        };
        // 顧問 §3.1903：整份覆寫時保留未完成的補還原（restorePending），否則排程不再重試、帳號留在鎖定狀態
        if (existingData && existingData.restorePending === true) {
          for (const key of ["restorePending", "restorePendingSnapshot", "restoreFailCount", "restoreStuck"]) {
            if (existingData[key] !== undefined) newData[key] = existingData[key];
          }
        }
        tx.set(reqRef, newData);
        tx.set(dailyRef, { count: FieldValue.increment(1) }, { merge: true });
        return { created: true, case: caseView(newRecord, newData), caseId };
      });
    } catch (error) {
      if (error instanceof HttpsError) throw error;
      logger.error("[accountDeletionSelf] submit transaction failed", {
        uid: maskUid(uid),
        code: error && error.code !== undefined ? error.code : null,
      });
      throw httpsError("internal", ERROR_CODES.INTERNAL_ERROR);
    }

    if (outcome && outcome.reject) {
      if (outcome.reject === "RATE_LIMITED") {
        throw httpsError("resource-exhausted", ERROR_CODES.RATE_LIMITED);
      }
      if (outcome.reject === "DAILY_CAP") {
        throw httpsError("resource-exhausted", ERROR_CODES.DAILY_CAP);
      }
      if (outcome.reject === "SUBMIT_REJECTED") {
        throw httpsError("failed-precondition", ERROR_CODES.SUBMIT_REJECTED);
      }
      throw httpsError("internal", ERROR_CODES.RECORD_INVALID);
    }

    const caseId = outcome.caseId;
    if (outcome.created === true) {
      try {
        const userRef = db.collection("users").doc(uid);
        const userSnap = await userRef.get();
        if (userSnap && userSnap.exists === true) {
          await userRef.update({ accountDeletionPending: true });
        }
      } catch (error) {
        warnSideEffect("[accountDeletionSelf] user flag failed", uid, caseId, error);
      }

      try {
        const snap = await db.collection(mods.WEB_PUSH_COLLECTIONS.subscriptions)
          .where("uid", "==", uid)
          .get();
        const refs = snap && Array.isArray(snap.docs) ? snap.docs.map((doc) => doc.ref) : [];
        await batchDelete(db, refs);
      } catch (error) {
        warnSideEffect("[accountDeletionSelf] web push delete failed", uid, caseId, error);
      }

      // iPhone App 推播裝置：送出申請就刪
      try {
        const snap = await db.collection(mods.IOS_PUSH_COLLECTIONS.devices)
          .where("uid", "==", uid)
          .get();
        const refs = snap && Array.isArray(snap.docs) ? snap.docs.map((doc) => doc.ref) : [];
        await batchDelete(db, refs);
      } catch (error) {
        warnSideEffect("[accountDeletionSelf] ios push delete failed", uid, caseId, error);
      }

      try {
        const snap = await db.collection("linePushQueue")
          .where("uid", "==", uid)
          .where("status", "==", "pending")
          .get();
        const refs = snap && Array.isArray(snap.docs) ? snap.docs.map((doc) => doc.ref) : [];
        await batchDelete(db, refs);
      } catch (error) {
        warnSideEffect("[accountDeletionSelf] line queue delete failed", uid, caseId, error);
      }

      try {
        const body = `案號 ${caseId}。7 天冷靜期內與站方開始處理前都可以撤回；`
          + "30 天內完成並通知。如果不是你本人送出，請立即撤回。";
        await writeInbox(uid, caseId, "submitted", "已收到刪除帳號申請", body, nowMs, mods);
      } catch (error) {
        warnSideEffect("[accountDeletionSelf] inbox write failed", uid, caseId, error);
      }

      // 排在清除待送 linePushQueue 之後，且直接推播不入佇列：不會被上面的清除刪掉，也不經收件人解析的
      // accountDeletionPending 守衛；冷靜期照常送達。失敗只記 warn，不影響申請成立。
      await sendSelfLineNotice("submit", uid, caseId, { coolingOffDays: mods.COOLING_OFF_DAYS });
    }

    logger.info("[accountDeletionSelf] submit", {
      uid: maskUid(uid),
      caseId,
      created: outcome.created,
    });
    return { created: outcome.created, case: await withLineNotice(uid, outcome.case, mods) };
  }

  async function handleWithdraw(uid, nowMs, mods) {
    const reqRef = db.collection(ACCOUNT_DELETION_REQUESTS).doc(uid);
    let outcome;
    try {
      outcome = await db.runTransaction(async (tx) => {
        const snap = await tx.get(reqRef);
        if (!snap || snap.exists !== true) {
          return { withdrawn: false, case: caseView(null, null) };
        }
        const docData = snap.data() || {};
        const record = pickRecord(docData, mods.RECORD_KEYS);
        if (mods.validateRecord(record) !== null) return { reject: "RECORD_INVALID" };
        if (record.state === "withdrawn" || record.state === "completed") {
          return { withdrawn: false, case: caseView(record, docData) };
        }
        const tr = mods.transition({ record, event: { type: "withdraw" }, nowMs });
        if (tr.ok !== true) {
          const processing = record.state === "executing"
            || (record.state === "manual_review" && record.manualFrom === "executing");
          return { reject: processing ? "ALREADY_PROCESSING" : "WITHDRAW_REJECTED" };
        }
        // A14（顧問 §3.1860）：users 兩個旗標與撤回同一個交易清掉（原本交易後另寫、失敗只記 warn，旗標會殘留）；
        // Executing 也一併清（摘要 v2 與接手主辦候選都依它排除本人）
        const userRef = db.collection("users").doc(uid);
        const userSnap = await tx.get(userRef);
        const updates = {};
        for (const key of mods.RECORD_KEYS) updates[key] = tr.record[key];
        tx.update(reqRef, updates);
        if (userSnap && userSnap.exists === true) {
          tx.update(userRef, {
            accountDeletionPending: FieldValue.delete(),
            accountDeletionExecuting: FieldValue.delete(),
          });
        }
        return {
          withdrawn: true,
          case: caseView(tr.record, docData),
          caseId: docData && docData.caseId !== undefined ? docData.caseId : null,
        };
      });
    } catch (error) {
      if (error instanceof HttpsError) throw error;
      logger.error("[accountDeletionSelf] withdraw transaction failed", {
        uid: maskUid(uid),
        code: error && error.code !== undefined ? error.code : null,
      });
      throw httpsError("internal", ERROR_CODES.INTERNAL_ERROR);
    }

    if (outcome && outcome.reject) {
      if (outcome.reject === "ALREADY_PROCESSING") {
        throw httpsError("failed-precondition", ERROR_CODES.ALREADY_PROCESSING);
      }
      if (outcome.reject === "WITHDRAW_REJECTED") {
        throw httpsError("failed-precondition", ERROR_CODES.WITHDRAW_REJECTED);
      }
      throw httpsError("internal", ERROR_CODES.RECORD_INVALID);
    }

    if (outcome.withdrawn === true) {
      const caseId = outcome.caseId;
      try {
        const body = `案號 ${caseId} 已撤回，帳號照常使用。網頁推播需要在裝置上重新開啟。`;
        await writeInbox(uid, caseId, "withdrawn", "已撤回刪除帳號申請", body, nowMs, mods);
      } catch (error) {
        warnSideEffect("[accountDeletionSelf] withdraw inbox write failed", uid, caseId, error);
      }
      // 本人撤回 LINE 通知（§3.1889 補）：只在這次撤回真的成立時發；重複撤回、失敗、不可撤回都走不到這裡
      await sendSelfLineNotice("withdraw", uid, caseId, {});
    }

    return { withdrawn: outcome.withdrawn, case: outcome.case };
  }

  function parseMyCommentItem(doc, kind) {
    const refPath = doc && doc.ref && typeof doc.ref.path === "string" ? doc.ref.path : "";
    const segments = refPath.split("/");
    if (kind === "comment") {
      if (segments.length !== 4 || segments[0] !== "events" || segments[2] !== "comments") return null;
    } else {
      if (segments.length !== 6 || segments[0] !== "events" || segments[2] !== "comments"
        || segments[4] !== "replies") {
        return null;
      }
    }
    const data = typeof doc.data === "function" ? (doc.data() || {}) : {};
    const body = typeof data.body === "string" ? data.body.trim() : "";
    const snippet = Array.from(body).slice(0, 80).join("");
    let createdAtMs = null;
    const createdAt = data.createdAt;
    if (createdAt && typeof createdAt.toMillis === "function") {
      createdAtMs = createdAt.toMillis();
    } else if (typeof createdAt === "number") {
      createdAtMs = createdAt;
    }
    return {
      kind,
      eventId: segments[1],
      commentId: segments[3],
      replyId: kind === "reply" ? segments[5] : null,
      snippet,
      deleted: data.deleted === true,
      createdAtMs,
    };
  }

  function compareItems(left, right) {
    if (left.createdAtMs === null && right.createdAtMs === null) return 0;
    if (left.createdAtMs === null) return 1;
    if (right.createdAtMs === null) return -1;
    return right.createdAtMs - left.createdAtMs;
  }

  async function handleListMyComments(uid) {
    const commentsSnap = await db.collectionGroup("comments")
      .where("authorUid", "==", uid)
      .limit(101)
      .get();
    const repliesSnap = await db.collectionGroup("replies")
      .where("authorUid", "==", uid)
      .limit(101)
      .get();
    const commentsDocs = commentsSnap && Array.isArray(commentsSnap.docs) ? commentsSnap.docs : [];
    const repliesDocs = repliesSnap && Array.isArray(repliesSnap.docs) ? repliesSnap.docs : [];
    const truncated = commentsDocs.length > 100 || repliesDocs.length > 100;
    const items = [];
    for (const doc of commentsDocs.slice(0, 100)) {
      const item = parseMyCommentItem(doc, "comment");
      if (item) items.push(item);
    }
    for (const doc of repliesDocs.slice(0, 100)) {
      const item = parseMyCommentItem(doc, "reply");
      if (item) items.push(item);
    }
    items.sort(compareItems);
    return { items, truncated };
  }

  return async function handle(request) {
    const rawUid = request && request.auth ? request.auth.uid : undefined;
    const uid = typeof rawUid === "string" ? rawUid : "";
    if (!uid) {
      throw httpsError("unauthenticated", ERROR_CODES.UNAUTHENTICATED);
    }

    const data = request ? request.data : undefined;
    if (data === null || typeof data !== "object" || Array.isArray(data)
      || !SELF_ACTIONS.includes(data.action)) {
      throw httpsError("invalid-argument", ERROR_CODES.UNKNOWN_ACTION);
    }

    const mods = loadModules();
    const table = loadTable();
    if (mods.isExcludedUid(uid, table)) {
      throw httpsError("permission-denied", ERROR_CODES.ACCOUNT_NOT_ELIGIBLE);
    }

    const action = data.action;
    // 總開關只擋新申請與留言清單；查狀態與撤回永遠可用（關閉期間本人仍能撤回，設計書第四節）
    if (action === "submit" || action === "listMyComments") {
      const enabled = await readAccountDeletionEnabled(db);
      if (enabled !== true) {
        throw httpsError("unavailable", ERROR_CODES.DISABLED);
      }
    }

    const nowMs = Number(now());
    if (!Number.isFinite(nowMs)) {
      throw httpsError("internal", ERROR_CODES.INTERNAL_ERROR);
    }

    if (action === "status") {
      const snap = await db.collection(ACCOUNT_DELETION_REQUESTS).doc(uid).get();
      if (!snap || snap.exists !== true) {
        return withLineNotice(uid, caseView(null, null), mods);
      }
      const docData = snap.data() || {};
      const record = pickRecord(docData, mods.RECORD_KEYS);
      if (mods.validateRecord(record) !== null) {
        throw httpsError("internal", ERROR_CODES.RECORD_INVALID);
      }
      return withLineNotice(uid, caseView(record, docData), mods);
    }

    if (action === "submit") {
      return handleSubmit(uid, data, mods, nowMs, isFromIosApp(request));
    }
    if (action === "withdraw") {
      return handleWithdraw(uid, nowMs, mods);
    }
    return handleListMyComments(uid);
  };
}

module.exports = {
  ACCOUNT_DELETION_SELF_OPTIONS,
  SELF_ACTIONS,
  ACTIVE_STATES,
  SUBMIT_LIMITS,
  NOTICE_VERSION_RE,
  ACCEPTED_NOTICE_VERSIONS,
  CASE_ID_CHARSET,
  ERROR_CODES,
  publicStatusOf,
  generateCaseId,
  evaluateSubmitRate,
  createAccountDeletionSelfHandler,
};
