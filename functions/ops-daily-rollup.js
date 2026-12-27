"use strict";

// 營運儀表板排程的 Firestore 讀寫。計算在 ops-rollup-core.js。
// 重算日期先切成連續區段再查，避免卡住活動解除後從最小日掃到最大日。
// 失敗先寫結構化 log 再拋出，不寫 opsSummary，讓 generatedAt 停在上一份成功的彙總。

const {
  SUMMARY_LOOKBACK_DAYS,
  activeSnapshotSubtractingQa,
  applyPreservedUserSnapshot,
  buildCost,
  buildDayDocs,
  buildOpsSummaries,
  buildStuckAttention,
  classifyEvent,
  contiguousDateSegments,
  countUnparsableEvents,
  dateKeyToDocId,
  docIdToDateKey,
  eventDateQueryBounds,
  hasValidUserSnapshot,
  isQaUid,
  reconcileDateKeys,
  reconcileMismatch,
  recomputeDateKeys,
  resolveAsOf,
  resolveTodayKey,
  selectUpcomingLowFill,
  summarizeUserDirectory,
  taipeiStartMs,
  userCreatedDateKey,
  userInstantMs,
} = require("./ops-rollup-core");
const { OPS_ALL_START, computeHostReturn, countNewcomer } = require("./ops-insights-core");
const { normalizeEventDateKey } = require("./noshow-v2-core");
const { addDaysKey } = require("./ops-ltv-report");
const { WEB_PUSH_COLLECTIONS, WEB_PUSH_PLATFORMS } = require("./web-push-config");
const { buildSportRank } = require("./sport-catalog");

const SCHEDULE_BASE = Object.freeze({
  region: "asia-east1",
  timeZone: "Asia/Taipei",
  memory: "512MiB",
  timeoutSeconds: 300,
  maxInstances: 1,
  retryCount: 0,
});
const CHILD_CONCURRENCY = 8;
// 補算滿 30 天的兩組數字最多花這麼久，剩下的隔天補
const COHORT_BUDGET_MS = 60 * 1000;
const PARTICIPANT_TIMEOUT_MS = 30 * 1000;
const QA_ID_START = `U${"0".repeat(28)}0000`;
const QA_ID_END = `U${"0".repeat(28)}9999`;

function text(value) {
  return String(value == null ? "" : value).trim();
}

function emptyCounter() {
  return {
    total: 0,
    events: 0,
    registrations: 0,
    attendance: 0,
    flags: 0,
    users: 0,
    counts: 0,
    existing: 0,
    dailyStats: 0,
    participantDays: 0,
    usage: 0,
  };
}

function addReads(counter, kind, count) {
  const safe = Number(count) || 0;
  counter[kind] = (counter[kind] || 0) + safe;
  counter.total += safe;
}

function asEvent(doc) {
  const data = doc.data() || {};
  return { ...data, _docId: doc.id, id: text(data.id) || doc.id };
}

function childDocsInIdOrder(docs) {
  return docs
    .slice()
    .sort((a, b) => text(a.id).localeCompare(text(b.id)))
    .map((doc) => doc.data() || {});
}

// drain：任一個失敗後不再取新項目，等進行中的結束才丟錯。shouldStop：呼叫端已放棄，不再取新項目。
async function mapPool(items, limit, worker, { drain = false, shouldStop = () => false } = {}) {
  const results = new Array(items.length);
  let cursor = 0;
  let failed = false;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length && !(drain && failed) && !shouldStop()) {
      const index = cursor;
      cursor += 1;
      try {
        results[index] = await worker(items[index], index);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  });
  if (drain) {
    const settled = await Promise.allSettled(runners);
    const rejected = settled.find((item) => item.status === "rejected");
    if (rejected) throw rejected.reason;
  } else {
    await Promise.all(runners);
  }
  return results;
}

// 超過時限就丟 code=timeout；遲到的結果由呼叫端丟掉。計時器一定清掉。
function withTimeout(promise, ms) {
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("TIMEOUT"), { code: "timeout" })), ms);
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

async function loadEventsForDateKeys(db, dateKeys, counter) {
  const keys = new Set((dateKeys || []).filter(Boolean));
  const found = new Map();
  const segments = contiguousDateSegments([...keys]);
  const queried = new Set();
  for (const segment of segments) {
    const bounds = eventDateQueryBounds(segment.start, segment.end);
    for (const bound of bounds) {
      const boundKey = `${bound.start}|${bound.endExclusive}`;
      if (queried.has(boundKey)) continue;
      queried.add(boundKey);
      const snap = await db.collection("events")
        .where("date", ">=", bound.start)
        .where("date", "<", bound.endExclusive)
        .get();
      addReads(counter, "events", snap.size || 0);
      snap.docs.forEach((doc) => {
        const event = asEvent(doc);
        const dateKey = normalizeEventDateKey(event.date);
        if (keys.has(dateKey)) found.set(doc.id, event);
      });
    }
  }
  return [...found.values()];
}

// 已結束、非取消、非外部、非 QA 主辦才有報名與簽到可彙總。其餘不讀子集合。
function eventsNeedingRoster(events) {
  return (Array.isArray(events) ? events : []).filter((event) => classifyEvent(event).bucket === "held");
}

async function loadEventChildren(db, events, counter) {
  const registrationsByDocId = {};
  const attendanceByDocId = {};
  const targets = eventsNeedingRoster(events);
  await mapPool(targets, CHILD_CONCURRENCY, async (event) => {
    const ref = db.collection("events").doc(event._docId);
    const [regSnap, attendanceSnap] = await Promise.all([
      ref.collection("registrations").get(),
      ref.collection("attendanceRecords").get(),
    ]);
    addReads(counter, "registrations", regSnap.size || 0);
    addReads(counter, "attendance", attendanceSnap.size || 0);
    registrationsByDocId[event._docId] = childDocsInIdOrder(regSnap.docs);
    attendanceByDocId[event._docId] = childDocsInIdOrder(attendanceSnap.docs);
  });
  return { registrationsByDocId, attendanceByDocId };
}

async function loadFlagMap(db, eventIds, counter) {
  const flagsByDocId = {};
  await mapPool(eventIds, CHILD_CONCURRENCY, async (eventId) => {
    const snap = await db.collection("eventAttendanceFlags").doc(eventId).get();
    addReads(counter, "flags", 1);
    flagsByDocId[eventId] = !!(snap.exists && snap.data()?.hasCountedCheckout === true);
  });
  return flagsByDocId;
}

async function loadExistingDailies(db, dateKeys, counter) {
  const existing = {};
  await mapPool(dateKeys, CHILD_CONCURRENCY, async (dateKey) => {
    const snap = await db.collection("opsDailyStats").doc(dateKeyToDocId(dateKey)).get();
    addReads(counter, "existing", 1);
    if (snap.exists) existing[dateKey] = snap.data() || {};
  });
  return existing;
}

async function loadExistingParticipants(db, dateKeys, counter) {
  const existing = {};
  await mapPool(dateKeys, CHILD_CONCURRENCY, async (dateKey) => {
    const snap = await db.collection("opsParticipantDays").doc(dateKeyToDocId(dateKey)).get();
    addReads(counter, "existing", 1);
    if (snap.exists) existing[dateKey] = snap.data() || {};
  });
  return existing;
}

function stampComputed(doc, Timestamp, nowMs) {
  const next = { ...doc };
  delete next.computedAtMs;
  delete next.generatedAtMs;
  if (Object.prototype.hasOwnProperty.call(doc, "computedAtMs")) {
    next.computedAt = Timestamp.fromMillis(nowMs);
  }
  if (Object.prototype.hasOwnProperty.call(doc, "generatedAtMs")) {
    next.generatedAt = Timestamp.fromMillis(nowMs);
  }
  return next;
}

async function loadOpenEvents(db, counter) {
  const snap = await db.collection("events").where("status", "in", ["open", "full", "upcoming"]).get();
  addReads(counter, "events", snap.size || 0);
  return snap.docs.map(asEvent);
}

async function loadQaUsers(db, FieldPath, counter) {
  const snap = await db.collection("users")
    .where(FieldPath.documentId(), ">=", QA_ID_START)
    .where(FieldPath.documentId(), "<=", QA_ID_END)
    .get();
  addReads(counter, "users", snap.size || 0);
  return snap.docs
    .map((doc) => ({ id: doc.id, ...(doc.data() || {}) }))
    .filter((user) => isQaUid(user.id) || isQaUid(user.uid));
}

async function loadSnapshotCounts(db, Timestamp, asOf, counter) {
  const asOfEnd = taipeiStartMs(addDaysKey(asOf, 1));
  const windows = {
    d7: taipeiStartMs(addDaysKey(asOf, -6)),
    d30: taipeiStartMs(addDaysKey(asOf, -29)),
    d60: taipeiStartMs(addDaysKey(asOf, -59)),
    d90: taipeiStartMs(addDaysKey(asOf, -89)),
    d365: taipeiStartMs(addDaysKey(asOf, -364)),
  };
  const totalSnap = await db.collection("users").count().get();
  addReads(counter, "counts", 1);
  const raw = { total: totalSnap.data().count };
  const keys = Object.keys(windows);
  for (const key of keys) {
    const snap = await db.collection("users")
      .where("lastLogin", ">=", Timestamp.fromMillis(windows[key]))
      .where("lastLogin", "<", Timestamp.fromMillis(asOfEnd))
      .count()
      .get();
    addReads(counter, "counts", 1);
    raw[key] = snap.data().count;
  }
  return raw;
}

async function loadScheduledUserFacts(db, Timestamp, FieldPath, { asOf, dateKeys, includeSnapshot, counter }) {
  const byId = new Map();
  // 近 14 天是一段；解除卡住後補進來的歸屬日各自成段。不要用最小日～最大日一次掃過缺口。
  // joinDate 若是字串，Timestamp 範圍比不到（型別不同）。不另掃全表；整包解析只在回填腳本。
  const segments = contiguousDateSegments(dateKeys);
  for (const segment of segments) {
    const start = Timestamp.fromMillis(taipeiStartMs(segment.start));
    const end = Timestamp.fromMillis(taipeiStartMs(addDaysKey(segment.end, 1)));
    const [createdSnap, joinSnap] = await Promise.all([
      db.collection("users").where("createdAt", ">=", start).where("createdAt", "<", end).get(),
      db.collection("users").where("joinDate", ">=", start).where("joinDate", "<", end).get(),
    ]);
    addReads(counter, "users", (createdSnap.size || 0) + (joinSnap.size || 0));
    [...createdSnap.docs, ...joinSnap.docs].forEach((doc) => {
      byId.set(doc.id, { id: doc.id, ...(doc.data() || {}) });
    });
  }
  const partial = summarizeUserDirectory([...byId.values()], asOf);
  const facts = {
    newUsersByDate: partial.newUsersByDate,
    unknownCreated: 0,
    snapshot: null,
    totalUsers: null,
    qaUsers: null,
  };
  if (includeSnapshot) {
    const [raw, qaUsers] = await Promise.all([
      loadSnapshotCounts(db, Timestamp, asOf, counter),
      loadQaUsers(db, FieldPath, counter),
    ]);
    const snapshot = activeSnapshotSubtractingQa(raw, qaUsers, asOf);
    facts.snapshot = snapshot.snapshot;
    facts.totalUsers = snapshot.totalUsers;
    facts.qaUsers = snapshot.qaUsers;
  }
  return facts;
}

function mergeOpenEvents(datedEvents, openEvents, dateKeys) {
  const keys = new Set(dateKeys);
  const byId = new Map(datedEvents.map((event) => [event._docId, event]));
  openEvents.forEach((event) => {
    if (keys.has(normalizeEventDateKey(event.date))) byId.set(event._docId, event);
  });
  return [...byId.values()];
}

async function loadUsageCost(db, FieldPath, nowMs, counter) {
  const todayKey = resolveTodayKey(nowMs);
  const yesterdayKey = addDaysKey(todayKey, -1);
  const [todaySnap, yesterdaySnap] = await Promise.all([
    db.collection("usageMetrics").doc(dateKeyToDocId(todayKey)).get(),
    db.collection("usageMetrics").doc(dateKeyToDocId(yesterdayKey)).get(),
  ]);
  addReads(counter, "usage", 2);
  const metricOf = (snap) => {
    if (!snap.exists) return null;
    const data = snap.data() || {};
    const billing = data.billing || {};
    return {
      totalCost: billing.totalCost == null ? null : Number(billing.totalCost),
      currency: billing.currency || "USD",
      month: billing.billingPeriod || "",
      sourceDateKey: docIdToDateKey(snap.id) || docIdToDateKey(data.dateKey),
    };
  };
  const todayMetric = metricOf(todaySnap);
  const yesterdayMetric = metricOf(yesterdaySnap);
  const latest = todayMetric && todayMetric.totalCost != null ? todayMetric : (yesterdayMetric || todayMetric);
  const [year, month] = todayKey.split("-").map(Number);
  const prevLast = new Date(Date.UTC(year, month - 1, 0));
  const prevYear = prevLast.getUTCFullYear();
  const prevMonth = String(prevLast.getUTCMonth() + 1).padStart(2, "0");
  const prevDay = String(prevLast.getUTCDate()).padStart(2, "0");
  const prevSnap = await db.collection("usageMetrics")
    .where(FieldPath.documentId(), ">=", `${prevYear}${prevMonth}01`)
    .where(FieldPath.documentId(), "<=", `${prevYear}${prevMonth}${prevDay}`)
    .get();
  addReads(counter, "usage", prevSnap.size || 0);
  // 不用 orderBy(documentId, desc)：正式環境會要求 usageMetrics 的 __name__ 降序索引（11-10 03:00 首跑失敗）。上月最多 31 份，在記憶體取最後一份。
  const prevDoc = (prevSnap.docs || []).reduce((best, doc) => (!best || String(doc.id) > String(best.id) ? doc : best), null);
  const prevMetric = prevDoc ? metricOf(prevDoc) : null;
  if (!latest) return null;
  return buildCost({
    todayKey,
    monthToDate: latest.totalCost,
    currency: latest.currency,
    month: latest.month,
    sourceDateKey: latest.sourceDateKey,
    prevMonthTotal: prevMetric ? prevMetric.totalCost : null,
  });
}

function safeErrorCode(err) {
  const raw = err && err.code;
  const value = typeof raw === "number" && Number.isInteger(raw) ? String(raw) : (typeof raw === "string" ? raw : "");
  return /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : "unknown";
}

// W6：登記中的網頁推播訂閱數（每台裝置一筆），依 platform 各 count 一次。
// total 用各平台相加，不另 count 整個集合：註冊時 normalizePlatform 把 platform 收斂到 WEB_PUSH_PLATFORMS，
// 各平台相加就是整個集合；多 count 一次要多付讀取，且兩次查詢時間點不同可能對不上。
// 只用單一欄位等值 where，走自動單欄索引，不需複合索引。
// 這段失敗不讓整份彙總失敗：webPush 寫 null，log 只留固定 tag、mode 與錯誤 code（不含 uid、endpoint、金鑰、錯誤訊息）。
async function loadWebPushCounts(db, { mode, counter }) {
  try {
    // 依序查：中途失敗時，讀取計數只算已完成的那幾次。
    const subscriptions = db.collection(WEB_PUSH_COLLECTIONS.subscriptions);
    const webPush = {};
    let total = 0;
    for (const platform of WEB_PUSH_PLATFORMS) {
      const snap = await subscriptions.where("platform", "==", platform).count().get();
      addReads(counter, "counts", 1);
      webPush[platform] = Number(snap.data().count) || 0;
      total += webPush[platform];
    }
    webPush.total = total;
    return webPush;
  } catch (err) {
    console.warn(JSON.stringify({ tag: "[opsWebPushCount]", mode, code: safeErrorCode(err) }));
    return null;
  }
}

async function readSummaryWindow(db, FieldPath, asOf, counter) {
  // 取較早的：固定期間往回 730 天，「全部」從固定起始日
  const lookback = addDaysKey(asOf, -(SUMMARY_LOOKBACK_DAYS - 1));
  const fromId = dateKeyToDocId(lookback < OPS_ALL_START ? lookback : OPS_ALL_START);
  const toId = dateKeyToDocId(asOf);
  const snap = await db.collection("opsDailyStats")
    .where(FieldPath.documentId(), ">=", fromId)
    .where(FieldPath.documentId(), "<=", toId)
    .get();
  addReads(counter, "dailyStats", snap.size || 0);
  const dailyByDate = {};
  snap.docs.forEach((doc) => {
    const dateKey = docIdToDateKey(doc.id);
    if (dateKey) dailyByDate[dateKey] = doc.data() || {};
  });
  return dailyByDate;
}

async function loadParticipantDays(db, FieldPath, asOf, counter) {
  const snap = await db.collection("opsParticipantDays")
    .where(FieldPath.documentId(), ">=", dateKeyToDocId(OPS_ALL_START))
    .where(FieldPath.documentId(), "<=", dateKeyToDocId(asOf))
    .get();
  addReads(counter, "participantDays", snap.size || 0);
  const byDate = {};
  snap.docs.forEach((doc) => {
    const dateKey = docIdToDateKey(doc.id);
    if (dateKey) byDate[dateKey] = doc.data() || {};
  });
  return byDate;
}

// 某一天滿 30 天的新會員與他們的報名紀錄
async function loadNewcomer(db, Timestamp, dateKey, counter, { shouldStop } = {}) {
  const joinedKey = addDaysKey(dateKey, -30);
  const start = Timestamp.fromMillis(taipeiStartMs(joinedKey));
  const end = Timestamp.fromMillis(taipeiStartMs(addDaysKey(joinedKey, 1)));
  const [createdSnap, joinSnap] = await Promise.all([
    db.collection("users").where("createdAt", ">=", start).where("createdAt", "<", end).get(),
    db.collection("users").where("joinDate", ">=", start).where("joinDate", "<", end).get(),
  ]);
  addReads(counter, "users", (createdSnap.size || 0) + (joinSnap.size || 0));
  const byId = new Map();
  [...createdSnap.docs, ...joinSnap.docs].forEach((doc) => byId.set(doc.id, doc.data() || {}));
  const targets = [...byId.entries()].filter(([id, user]) => (
    userCreatedDateKey(user) === joinedKey && !isQaUid(id) && !isQaUid(user.uid)
  ));
  const members = await mapPool(targets, CHILD_CONCURRENCY, async ([id, user]) => {
    const snap = await db.collectionGroup("registrations").where("userId", "==", id).get();
    addReads(counter, "registrations", snap.size || 0);
    return {
      // 和 userCreatedDateKey 相同：先看 createdAt，讀不出才用 joinDate
      createdMs: userInstantMs(user.createdAt) ?? userInstantMs(user.joinDate),
      registrations: snap.docs.map((doc) => ({
        collectionId: doc.ref.parent.parent?.parent?.id,
        eventDocId: doc.ref.parent.parent?.id,
        data: doc.data() || {},
      })),
    };
  }, { drain: true, shouldStop });
  return countNewcomer({ members, toMs: userInstantMs });
}

function logInsightsFailure(step, err) {
  console.warn(JSON.stringify({ tag: "[opsInsights]", step, code: safeErrorCode(err) }));
}

// 缺少才算，由新到舊；只用 update 寫這兩個欄位。失敗就不寫，隔天自動補。
// 每一天的查詢與寫入合起來不可超過剩餘預算；逾時就整個停手，遲到的查詢結果不寫入、不改記憶體。
async function fillCohorts(db, Timestamp, { dateKeys, dailyByDate, counter, clock, budgetMs }) {
  const startedAt = clock();
  let days = 0;
  const targets = dateKeys
    .filter((key) => key >= OPS_ALL_START && dailyByDate[key]
      && !(dailyByDate[key].newcomer && dailyByDate[key].hostReturn))
    .sort()
    .reverse();
  for (const dateKey of targets) {
    const elapsed = clock() - startedAt;
    if (elapsed > budgetMs) break;
    let expired = false;
    const reads = { total: 0 };
    const fill = async () => {
      const fields = {};
      try {
        if (!dailyByDate[dateKey].newcomer) {
          fields.newcomer = await loadNewcomer(db, Timestamp, dateKey, reads, { shouldStop: () => expired });
        }
      } catch (err) {
        if (!expired) logInsightsFailure("cohorts", err);
      }
      if (expired) return null;
      try {
        if (!dailyByDate[dateKey].hostReturn) fields.hostReturn = computeHostReturn(dailyByDate, dateKey);
        if (!Object.keys(fields).length) return null;
        await db.collection("opsDailyStats").doc(dateKeyToDocId(dateKey)).update(fields);
        return fields;
      } catch (err) {
        if (!expired) logInsightsFailure("cohorts", err);
        return null;
      }
    };
    let fields = null;
    try {
      fields = await withTimeout(fill(), budgetMs - elapsed);
    } catch (err) {
      expired = true;
      logInsightsFailure("cohorts", err);
    }
    Object.entries(reads).forEach(([kind, count]) => {
      if (kind !== "total") addReads(counter, kind, count);
    });
    if (expired) break;
    if (fields) {
      dailyByDate[dateKey] = { ...dailyByDate[dateKey], ...fields };
      days += 1;
    }
  }
  return days;
}

async function writeDayPair(db, Timestamp, { dateKey, asOf, built, nowMs, counter }) {
  const docId = dateKeyToDocId(dateKey);
  const dailyRef = db.collection("opsDailyStats").doc(docId);
  const participantRef = db.collection("opsParticipantDays").doc(docId);
  await db.runTransaction(async (tx) => {
    const existingSnap = await tx.get(dailyRef);
    if (counter) addReads(counter, "existing", 1);
    const existing = existingSnap.exists ? (existingSnap.data() || {}) : null;
    const preserved = applyPreservedUserSnapshot(built.daily, existing, { dateKey, asOf });
    tx.set(dailyRef, stampComputed(preserved, Timestamp, nowMs));
    tx.set(participantRef, stampComputed(built.participant, Timestamp, nowMs));
  });
}

async function buildDaysForKeys({
  dateKeys,
  events,
  registrationsByDocId,
  attendanceByDocId,
  flagsByDocId,
  userFacts,
  asOf,
  runId,
  nowMs,
  unparsableCount,
  writeSnapshot,
}) {
  const built = {};
  dateKeys.forEach((dateKey) => {
    built[dateKey] = buildDayDocs({
      dateKey,
      events,
      registrationsByDocId,
      attendanceByDocId,
      flagsByDocId,
      userFacts,
      asOf,
      writeSnapshot: writeSnapshot && dateKey === asOf,
      countUnknown: false,
      runId,
      nowMs,
      unparsableCount: dateKey === asOf ? unparsableCount : 0,
    });
  });
  return built;
}

function logRollupFailure({ mode, asOf, step, err }) {
  console.error(JSON.stringify({
    tag: mode === "reconcile" ? "opsWeeklyReconcile" : "opsDailyRollup",
    mode,
    asOf,
    step,
    error: String((err && err.message) || err),
  }));
}

async function runOpsRollup({
  db, Timestamp, fieldPath, nowMs = Date.now(), mode = "daily", log = console.log, clock = Date.now,
  cohortBudgetMs = COHORT_BUDGET_MS, participantTimeoutMs = PARTICIPANT_TIMEOUT_MS,
} = {}) {
  const startedAt = clock();
  const FieldPath = fieldPath || require("firebase-admin/firestore").FieldPath;
  const counter = emptyCounter();
  const asOf = resolveAsOf(nowMs);
  let step = "init";
  try {
    const todayId = dateKeyToDocId(resolveTodayKey(nowMs));
    const runId = mode === "reconcile" ? `reconcile-${todayId}` : `daily-${todayId}`;
    step = "openEvents";
    const openEvents = await loadOpenEvents(db, counter);
    const stuckAttention = buildStuckAttention(openEvents, nowMs);
    const lowFill = selectUpcomingLowFill(openEvents, nowMs);
    step = "previousSummary";
    const previousSnap = await db.collection("opsSummary").doc("latest").get();
    addReads(counter, "existing", 1);
    const previous = previousSnap.exists ? (previousSnap.data() || {}) : null;
    const dateKeys = mode === "reconcile"
      ? reconcileDateKeys(asOf)
      : recomputeDateKeys({
        asOf,
        previousAttention: previous?.attention || [],
        stuckRefIds: new Set(stuckAttention.map((item) => item.refId)),
      });
    step = "loadEvents";
    const datedEvents = await loadEventsForDateKeys(db, dateKeys, counter);
    const events = mergeOpenEvents(datedEvents, openEvents, dateKeys);
    const unparsableCount = countUnparsableEvents([...openEvents, ...events]);
    const roster = eventsNeedingRoster(events);
    step = "loadChildren";
    const { registrationsByDocId, attendanceByDocId } = await loadEventChildren(db, roster, counter);
    step = "loadFlags";
    const flagsByDocId = await loadFlagMap(db, roster.map((event) => event._docId), counter);
    step = "loadUsers";
    const userFacts = await loadScheduledUserFacts(db, Timestamp, FieldPath, {
      asOf,
      dateKeys,
      includeSnapshot: mode !== "reconcile",
      counter,
    });
    const built = await buildDaysForKeys({
      dateKeys,
      events,
      registrationsByDocId,
      attendanceByDocId,
      flagsByDocId,
      userFacts,
      asOf,
      runId,
      nowMs,
      unparsableCount,
      writeSnapshot: mode !== "reconcile",
    });

    let mismatches = [];
    if (mode === "reconcile") {
      step = "reconcileRead";
      const [existingDaily, existingParticipant] = await Promise.all([
        loadExistingDailies(db, dateKeys, counter),
        loadExistingParticipants(db, dateKeys, counter),
      ]);
      const missing = [];
      dateKeys.forEach((dateKey) => {
        if (!existingDaily[dateKey] || !existingParticipant[dateKey]) {
          missing.push(dateKey);
          return;
        }
        if (reconcileMismatch(
          existingDaily[dateKey],
          built[dateKey].daily,
          existingParticipant[dateKey],
          built[dateKey].participant,
        )) mismatches.push(dateKey);
      });
      mismatches.sort();
      const toWrite = [...missing, ...mismatches].sort();
      step = "writeDays";
      for (const dateKey of toWrite) {
        await writeDayPair(db, Timestamp, { dateKey, asOf, built: built[dateKey], nowMs, counter });
      }
    } else {
      step = "writeDays";
      for (const dateKey of dateKeys) {
        await writeDayPair(db, Timestamp, { dateKey, asOf, built: built[dateKey], nowMs, counter });
      }
    }

    step = "summaryWindow";
    const dailyByDate = await readSummaryWindow(db, FieldPath, asOf, counter);
    step = "cohorts";
    let cohortDays = 0;
    try {
      cohortDays = await fillCohorts(db, Timestamp, {
        dateKeys, dailyByDate, counter, clock, budgetMs: cohortBudgetMs,
      });
    } catch (err) {
      logInsightsFailure("cohorts", err);
    }
    step = "participants";
    let participantByDate = null;
    try {
      // 讀取數先記在暫時的物件，逾時後才回來的不影響本次紀錄
      const reads = { total: 0 };
      participantByDate = await withTimeout(loadParticipantDays(db, FieldPath, asOf, reads), participantTimeoutMs);
      addReads(counter, "participantDays", reads.participantDays || 0);
    } catch (err) {
      logInsightsFailure("participants", err);
    }
    step = "loadCost";
    const cost = await loadUsageCost(db, FieldPath, nowMs, counter);
    const webPush = await loadWebPushCounts(db, { mode, counter });
    const integrity = mode === "reconcile"
      ? { lastReconcileAt: Timestamp.fromMillis(nowMs), lastMismatchDays: mismatches }
      : {
        lastReconcileAt: previous?.integrity?.lastReconcileAt ?? null,
        lastMismatchDays: previous?.integrity?.lastMismatchDays || [],
      };
    const summaries = buildOpsSummaries({
      asOf,
      nowMs,
      dailyByDate,
      stuckAttention,
      lowFill,
      cost,
      integrity,
      participantByDate,
      onInsightsError: logInsightsFailure,
    });
    step = "writeSummary";
    const batch = db.batch();
    // opsSummary/latest 整份覆寫，daily 與 reconcile 都要帶 webPush，否則週一對帳會把它洗掉。
    const latest = stampComputed({ ...summaries.latest, webPush }, Timestamp, nowMs);
    // 昨天沒有可用的會員快照時，latest 會把會員總數寫成 0；保留上一份，其他文件照寫。
    if (hasValidUserSnapshot(dailyByDate[asOf])) {
      batch.set(db.collection("opsSummary").doc("latest"), latest);
    } else {
      console.warn(JSON.stringify({ tag: "[opsSummaryLatestSkipped]", mode, asOf }));
    }
    batch.set(db.collection("opsSummary").doc("noshow"), stampComputed(summaries.noshow, Timestamp, nowMs));
    // 熱門排行（計畫書 §5.5）：用本來就讀到的 openEvents 計數，不另外掃資料；daily 與 reconcile 都寫（只多 1 筆寫入）
    const sportRank = buildSportRank(openEvents);
    batch.set(db.collection("siteConfig").doc("sportRank"), { order: sportRank, updatedAt: Timestamp.fromMillis(nowMs) });
    await batch.commit();
    log(JSON.stringify({
      tag: mode === "reconcile" ? "[opsWeeklyReconcile]" : "[opsDailyRollup]",
      mode,
      asOf,
      runId,
      days: dateKeys.length,
      mismatches,
      stuck: stuckAttention.length,
      lowFill: lowFill.upcomingLowFill.length,
      lowFillOverflow: lowFill.upcomingLowFillOverflow,
      sportRankSize: sportRank.length,
      reads: counter,
      ms: clock() - startedAt,
      cohortDays,
      latestBytes: JSON.stringify(latest).length,
    }));
    return { asOf, dateKeys, mismatches, counter };
  } catch (err) {
    logRollupFailure({ mode, asOf, step, err });
    throw err;
  }
}

// beforeDaily：使用統計的停擺檢查。排在營運彙總之前，營運彙總自己失敗時檢查仍有執行；它的錯誤一律吞掉。
function createOpsRollupExports({ db, Timestamp, onSchedule, beforeDaily }) {
  return {
    opsDailyRollup: onSchedule(
      { ...SCHEDULE_BASE, schedule: "0 3 * * *" },
      async () => {
        try {
          if (beforeDaily) await beforeDaily();
        } catch (err) {
          console.error("[opsDailyRollup] beforeDaily failed", err?.code || "");
        }
        return runOpsRollup({ db, Timestamp, mode: "daily" });
      },
    ),
    opsWeeklyReconcile: onSchedule(
      { ...SCHEDULE_BASE, schedule: "30 3 * * 1" },
      async () => runOpsRollup({ db, Timestamp, mode: "reconcile" }),
    ),
  };
}

module.exports = {
  loadNewcomer,
  SCHEDULE_BASE,
  createOpsRollupExports,
  eventsNeedingRoster,
  loadEventChildren,
  loadEventsForDateKeys,
  loadExistingDailies,
  loadFlagMap,
  runOpsRollup,
  stampComputed,
};
