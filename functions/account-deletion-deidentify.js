"use strict";

const { deriveEventScopedAnonymousId } = require("./account-deletion-plan");
const { eventStartMillis } = require("./noshow-v2-core");

const DELETED_USER_DISPLAY_NAME = "已刪除的使用者";
const DELETE_FIELD = Object.freeze({ __accountDeletionDeleteField: true });
const DEIDENTIFY_STATUS = Object.freeze({
  READY: "ready",
  WAIT: "wait",
  MANUAL: "manual",
  BLOCKED: "blocked",
  NOOP: "noop",
});
const POST_END_GRACE_MS = 6 * 60 * 60 * 1000;
const IN_PROGRESS_MANUAL_MS = 7 * 24 * 60 * 60 * 1000;
const COURSE_RESIDUE_LOCATION_IDS = Object.freeze([
  "main.registrations.active",
  "main.registrations.closed",
  "main.registrations.course-owner",
  "main.attendance-records",
  "main.activity-records",
  "main.teams.enrollments.self",
  "main.teams.enrollments.reviewer",
  "main.teams.students",
  "main.teams.roster-snapshots",
  "main.teams.session-event-links",
  "main.teams.course-plans.agents", // §3.1792 Q15(a) 新增位置（課程代點名／負責人）
  "main.edu-attendance.self",
  "main.edu-attendance.agent",
  "main.events.management",
  "main.edu-course-migration-runs",
]);

const ANON_ID_PREFIX = "anon_";
const HASH_RE = /^[0-9a-f]{64}$/;
const TAIPEI_OFFSET_HOURS = 8;
const DAY_MS = 24 * 60 * 60 * 1000;

function text(value) {
  return String(value == null ? "" : value).trim();
}

function hasValue(value) {
  return value !== null && value !== undefined && String(value).trim() !== "";
}

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(obj, key) {
  return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
}

// 不拿 DELETED_USER_DISPLAY_NAME 做任何比較（顧問 §3.1762）；名字類欄位有值就覆寫。重跑時本人欄位已換成匿名值，不會再被選到。
function setIfChanged(patch, key, newValue, oldValue) {
  if (newValue !== oldValue) patch[key] = newValue;
}

function hashChecked(hashFn, input) {
  if (typeof hashFn !== "function") throw new TypeError("hashFn required");
  const digest = hashFn(input);
  if (typeof digest !== "string" || !HASH_RE.test(digest)) {
    throw new TypeError("hashFn must return 64 lowercase hex chars");
  }
  return digest;
}

function eventEndMillis(raw) {
  const start = eventStartMillis(raw);
  if (start == null) return null;
  const value = String(raw == null ? "" : raw).trim();
  const tildeIndex = value.indexOf("~");
  if (tildeIndex === -1) return start;
  const endTimeMatch = value.slice(tildeIndex + 1).trim().match(/^(\d{1,2}):(\d{2})/);
  if (!endTimeMatch) return start;
  const dateMatch = value.match(/^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})/);
  if (!dateMatch) return start;
  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const hour = Number(endTimeMatch[1]);
  const minute = Number(endTimeMatch[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return start;
  let end = Date.UTC(year, month - 1, day, hour - TAIPEI_OFFSET_HOURS, minute);
  if (end < start) end += DAY_MS;
  return end;
}

const EVENT_TIMING = Object.freeze({
  UNPARSABLE: "unparsable",
  BEFORE_START: "before_start",
  IN_PROGRESS: "in_progress",
  POST_END_GRACE: "post_end_grace",
  ENDED: "ended",
});

/**
 * 活動「已結束」判定單一出處（顧問 §3.1792 Q1(a)／Q13(a)）：W6 去識別與 W7-5 移除參照（委託人等）都呼叫這裡，不得另寫判定。
 * 由 buildEventDeidentifyWrites 原內嵌判斷原樣抽出（行為不變，W6 既有測試釘住）。
 * - unparsable：狀態非 ended／cancelled 且日期解析不出開始時間
 * - before_start：狀態非終止且尚未開始
 * - in_progress：狀態非終止且已開始（不論是否已過結束時間；狀態未收尾者照舊等待）
 * - post_end_grace：狀態已終止，但仍在開始～結束後 6 小時之間
 * - ended：其餘終止狀態
 */
function classifyEventTiming(eventData, nowMs, options) {
  const data = eventData && typeof eventData === "object" ? eventData : {};
  // W7-5d：舊友誼賽（主庫 tournaments）沒有 date／status，改用 ended 旗標；比照舊站 isTournamentEnded
  //（ended === true，或最後一個 matchDates 再過 24 小時）。只回 ended 或 in_progress（§3.1792 Q13(a)：未結束一律移除，不等待）。
  // 未帶 options 時行為與原本逐條相同（W6 既有測試釘住）。
  if (options && options.kind === "tournament") {
    let ended = data.ended === true;
    if (!ended && Array.isArray(data.matchDates) && data.matchDates.length > 0) {
      const last = new Date(data.matchDates[data.matchDates.length - 1]).getTime();
      ended = Number.isFinite(last) && nowMs > last + 24 * 60 * 60 * 1000;
    }
    return { phase: ended ? EVENT_TIMING.ENDED : EVENT_TIMING.IN_PROGRESS, start: null, end: null, terminal: ended };
  }
  const start = eventStartMillis(data.date);
  const end = eventEndMillis(data.date);
  const statusText = text(data.status);
  const terminal = statusText === "ended" || statusText === "cancelled";
  let phase;
  if (!terminal && start == null) phase = EVENT_TIMING.UNPARSABLE;
  else if (!terminal && nowMs < start) phase = EVENT_TIMING.BEFORE_START;
  else if (!terminal) phase = EVENT_TIMING.IN_PROGRESS;
  else if (start != null && end != null && start <= nowMs && nowMs < end + POST_END_GRACE_MS) {
    phase = EVENT_TIMING.POST_END_GRACE;
  } else phase = EVENT_TIMING.ENDED;
  return { phase, start, end, terminal };
}

function isCompanionRecord(data) {
  return !!data && (text(data.participantType) === "companion" || hasValue(data.companionId));
}

function companionOriginalKey(data) {
  const companionId = text(data && data.companionId);
  if (companionId) return companionId;
  const base = text(data && data.userId) || text(data && data.uid);
  const companionName = data && data.companionName != null ? String(data.companionName) : "";
  return `${base}_${companionName}`.trim();
}

function hasCourseFields(data) {
  if (!data) return false;
  return (
    hasValue(data.courseStudentId)
    || hasValue(data.courseStudentDocId)
    || hasValue(data.courseStudentName)
    || hasValue(data.courseLinkId)
    || hasValue(data.linkedAttendanceKey)
    || (Array.isArray(data.courseOwnerUids) && data.courseOwnerUids.length > 0)
  );
}

function isEmptyCounts() {
  return { events: 0, registrations: 0, attendanceRecords: 0, activityRecords: 0 };
}

function makeResult({
  status,
  reason = null,
  eventDocId,
  publicEventId,
  waitUntilMs = null,
  manualAfterMs = null,
  writes = [],
  counts = isEmptyCounts(),
}) {
  return {
    status,
    reason,
    eventDocId,
    publicEventId,
    waitUntilMs,
    manualAfterMs,
    writes,
    counts,
  };
}

function hasAnyRelated({ uid, eventData, registrations, attendanceRecords, activityRecords }) {
  if (eventData) {
    if (
      eventData.creatorUid === uid
      || eventData.captainUid === uid
      || eventData.ownerUid === uid
      || eventData.courseEventDetailsUpdatedByUid === uid
    ) return true;
    if (Array.isArray(eventData.delegateUids) && eventData.delegateUids.some((value) => value === uid)) return true;
    if (Array.isArray(eventData.delegates) && eventData.delegates.some((item) => item && item.uid === uid)) return true;
  }
  for (const item of registrations) {
    const data = item && item.data ? item.data : {};
    if (data.userId === uid || data.uid === uid || data.ownerUid === uid) return true;
    if (Array.isArray(data.courseOwnerUids) && data.courseOwnerUids.some((value) => value === uid)) return true;
  }
  for (const item of attendanceRecords) {
    const data = item && item.data ? item.data : {};
    if (data.uid === uid || data.removedByUid === uid) return true;
  }
  for (const item of activityRecords) {
    const data = item && item.data ? item.data : {};
    if (data.uid === uid) return true;
  }
  return false;
}

function collectCompanionKeys({ uid, registrations, attendanceRecords, activityRecords }) {
  const keys = new Set();
  const add = (data) => {
    if (!isCompanionRecord(data)) return;
    const key = companionOriginalKey(data);
    if (key) keys.add(key);
  };
  for (const item of registrations) {
    const data = item && item.data ? item.data : {};
    if (data.userId === uid || data.uid === uid || data.ownerUid === uid) add(data);
  }
  for (const item of attendanceRecords) {
    const data = item && item.data ? item.data : {};
    if (data.uid === uid) add(data);
  }
  for (const item of activityRecords) {
    const data = item && item.data ? item.data : {};
    if (data.uid === uid) add(data);
  }
  return keys;
}

function processRegistrations({
  uid,
  pathFor,
  registrations,
  E,
  companionAnon,
  courseAnon,
  partialBeforeStart,
  onlyCancelledOrRemoved = false,
  writes,
  counts,
}) {
  for (const item of registrations) {
    if (!item) continue;
    const data = item.data || {};
    const isOwn = data.userId === uid || data.uid === uid || data.ownerUid === uid;
    const status = text(data.status);
    const isCancelledOrRemoved = status === "cancelled" || status === "removed";
    const courseOwnerContains = Array.isArray(data.courseOwnerUids) && data.courseOwnerUids.some((value) => value === uid);

    if (onlyCancelledOrRemoved) {
      if (!(isOwn && isCancelledOrRemoved)) continue;
    } else if (partialBeforeStart) {
      if (!(isOwn && (isCancelledOrRemoved || hasCourseFields(data)))) continue;
    } else if (!isOwn && !courseOwnerContains) {
      continue;
    }

    const patch = {};
    if (isOwn) {
      if (data.userId === uid) setIfChanged(patch, "userId", E, data.userId);
      if (data.uid === uid) setIfChanged(patch, "uid", E, data.uid);
      if (data.ownerUid === uid) setIfChanged(patch, "ownerUid", E, data.ownerUid);
      if (hasValue(data.userName)) setIfChanged(patch, "userName", DELETED_USER_DISPLAY_NAME, data.userName);
      if (hasValue(data.name)) setIfChanged(patch, "name", DELETED_USER_DISPLAY_NAME, data.name);

      if (isPlainObject(data.identitySnapshot)) {
        const snapshot = data.identitySnapshot;
        const changed = hasOwn(snapshot, "avatarUrl") || hasValue(snapshot.displayName);
        if (changed) {
          const nextSnapshot = { ...snapshot };
          delete nextSnapshot.avatarUrl;
          if (hasValue(nextSnapshot.displayName)) nextSnapshot.displayName = DELETED_USER_DISPLAY_NAME;
          patch.identitySnapshot = nextSnapshot;
        }
      }

      if (isCompanionRecord(data)) {
        const key = companionOriginalKey(data);
        const cmp = companionAnon(key);
        patch.companionId = cmp;
        if (hasValue(data.companionName)) {
          setIfChanged(patch, "companionName", DELETED_USER_DISPLAY_NAME, data.companionName);
        }
      }

      if (hasOwn(data, "displayBadges")) patch.displayBadges = DELETE_FIELD;
      if (hasValue(data.requestId)) setIfChanged(patch, "requestId", E, data.requestId);

      if (hasValue(data.courseStudentName)) {
        setIfChanged(patch, "courseStudentName", DELETED_USER_DISPLAY_NAME, data.courseStudentName);
      }
      if (hasValue(data.courseStudentId)) setIfChanged(patch, "courseStudentId", courseAnon(data.courseStudentId), data.courseStudentId);
      if (hasValue(data.courseStudentDocId)) setIfChanged(patch, "courseStudentDocId", courseAnon(data.courseStudentDocId), data.courseStudentDocId);
      if (hasValue(data.linkedAttendanceKey)) {
        setIfChanged(patch, "linkedAttendanceKey", courseAnon(data.linkedAttendanceKey), data.linkedAttendanceKey);
      }
    }

    if (!partialBeforeStart && !onlyCancelledOrRemoved && courseOwnerContains) {
      let changed = false;
      const next = data.courseOwnerUids.map((value) => {
        if (value === uid) {
          changed = true;
          return E;
        }
        return value;
      });
      if (changed) patch.courseOwnerUids = next;
    }

    if (Object.keys(patch).length > 0) {
      writes.push({ path: pathFor("registrations", item.id), data: patch });
      counts.registrations += 1;
    }
  }
}

function processAttendanceRecords({
  uid,
  pathFor,
  attendanceRecords,
  E,
  companionAnon,
  courseAnon,
  partialBeforeStart,
  writes,
  counts,
}) {
  for (const item of attendanceRecords) {
    if (!item) continue;
    const data = item.data || {};
    const isOwn = data.uid === uid;
    const isRemover = data.removedByUid === uid;

    if (partialBeforeStart) {
      if (!isOwn) continue;
    } else if (!isOwn && !isRemover) {
      continue;
    }

    const patch = {};
    if (isOwn) {
      setIfChanged(patch, "uid", E, data.uid);
      if (hasValue(data.userName)) setIfChanged(patch, "userName", DELETED_USER_DISPLAY_NAME, data.userName);

      if (isCompanionRecord(data)) {
        const key = companionOriginalKey(data);
        patch.companionId = companionAnon(key);
        if (hasValue(data.companionName)) {
          setIfChanged(patch, "companionName", DELETED_USER_DISPLAY_NAME, data.companionName);
        }
      }

      if (hasValue(data.note)) setIfChanged(patch, "note", "", data.note);
      if (hasValue(data.courseStudentName)) {
        setIfChanged(patch, "courseStudentName", DELETED_USER_DISPLAY_NAME, data.courseStudentName);
      }
      if (hasValue(data.courseStudentId)) setIfChanged(patch, "courseStudentId", courseAnon(data.courseStudentId), data.courseStudentId);
      if (hasValue(data.courseStudentDocId)) setIfChanged(patch, "courseStudentDocId", courseAnon(data.courseStudentDocId), data.courseStudentDocId);
      if (hasValue(data.linkedAttendanceKey)) {
        setIfChanged(patch, "linkedAttendanceKey", courseAnon(data.linkedAttendanceKey), data.linkedAttendanceKey);
      }
    }

    if (isRemover) setIfChanged(patch, "removedByUid", E, data.removedByUid);

    if (Object.keys(patch).length > 0) {
      writes.push({ path: pathFor("attendanceRecords", item.id), data: patch });
      counts.attendanceRecords += 1;
    }
  }
}

function processActivityRecords({
  uid,
  pathFor,
  activityRecords,
  E,
  companionAnon,
  courseAnon,
  partialBeforeStart,
  writes,
  counts,
}) {
  for (const item of activityRecords) {
    if (!item) continue;
    const data = item.data || {};
    if (data.uid !== uid) continue;
    if (partialBeforeStart && text(data.status) !== "cancelled" && !hasCourseFields(data)) continue;

    const patch = {};
    setIfChanged(patch, "uid", E, data.uid);

    if (isCompanionRecord(data)) {
      const key = companionOriginalKey(data);
      patch.companionId = companionAnon(key);
      if (hasValue(data.companionName)) {
        setIfChanged(patch, "companionName", DELETED_USER_DISPLAY_NAME, data.companionName);
      }
    }

    if (hasValue(data.courseStudentName)) {
      setIfChanged(patch, "courseStudentName", DELETED_USER_DISPLAY_NAME, data.courseStudentName);
    }
    if (hasValue(data.courseStudentId)) setIfChanged(patch, "courseStudentId", courseAnon(data.courseStudentId), data.courseStudentId);
    if (hasValue(data.courseStudentDocId)) setIfChanged(patch, "courseStudentDocId", courseAnon(data.courseStudentDocId), data.courseStudentDocId);
    if (hasValue(data.linkedAttendanceKey)) {
      setIfChanged(patch, "linkedAttendanceKey", courseAnon(data.linkedAttendanceKey), data.linkedAttendanceKey);
    }

    if (Object.keys(patch).length > 0) {
      writes.push({ path: pathFor("activityRecords", item.id), data: patch });
      counts.activityRecords += 1;
    }
  }
}

function processEventDoc({
  uid,
  eventData,
  E,
  companionKeys,
  companionAnon,
}) {
  const patch = {};
  let misaligned = false;

  if (eventData.creatorUid === uid) {
    setIfChanged(patch, "creatorUid", E, eventData.creatorUid);
    if (hasValue(eventData.creator)) setIfChanged(patch, "creator", DELETED_USER_DISPLAY_NAME, eventData.creator);
    if (hasValue(eventData.creatorName)) setIfChanged(patch, "creatorName", DELETED_USER_DISPLAY_NAME, eventData.creatorName);
    if (hasValue(eventData.contact)) setIfChanged(patch, "contact", "", eventData.contact);
  }

  if (eventData.captainUid === uid) setIfChanged(patch, "captainUid", E, eventData.captainUid);
  if (eventData.ownerUid === uid) setIfChanged(patch, "ownerUid", E, eventData.ownerUid);
  if (eventData.courseEventDetailsUpdatedByUid === uid) {
    setIfChanged(patch, "courseEventDetailsUpdatedByUid", E, eventData.courseEventDetailsUpdatedByUid);
  }

  if (Array.isArray(eventData.delegateUids)) {
    let changed = false;
    const next = eventData.delegateUids.map((value) => {
      if (value === uid) {
        changed = true;
        return E;
      }
      return value;
    });
    if (changed) patch.delegateUids = next;
  }

  if (Array.isArray(eventData.delegates)) {
    let changed = false;
    const next = eventData.delegates.map((entry) => {
      if (!entry || text(entry.uid) !== uid) return entry;
      const updated = { ...entry };
      if (updated.uid !== E) {
        updated.uid = E;
        changed = true;
      }
      if (hasValue(entry.name)) {
        updated.name = DELETED_USER_DISPLAY_NAME;
        changed = true;
      }
      return changed ? updated : entry;
    });
    if (changed) patch.delegates = next;
  }

  const processWithUidArray = (withUidField, namesField) => {
    const withUid = eventData[withUidField];
    if (!Array.isArray(withUid)) return;
    let arrayChanged = false;
    let hasSelfOrCompanion = false;
    const matchedIndices = new Set();

    const nextWithUid = withUid.map((entry, index) => {
      if (!entry || typeof entry !== "object") return entry;
      const entryUid = text(entry.uid);
      let anonValue = null;

      if (entryUid === uid) {
        hasSelfOrCompanion = true;
        matchedIndices.add(index);
        anonValue = E;
      } else if (entryUid && companionKeys.has(entryUid)) {
        hasSelfOrCompanion = true;
        matchedIndices.add(index);
        anonValue = companionAnon(entryUid);
      }

      if (!anonValue) return entry;

      const updated = { ...entry };
      let entryChanged = false;
      if (updated.uid !== anonValue) {
        updated.uid = anonValue;
        entryChanged = true;
      }
      if (hasValue(entry.name)) {
        updated.name = DELETED_USER_DISPLAY_NAME;
        entryChanged = true;
      }
      if (entryChanged) {
        arrayChanged = true;
        return updated;
      }
      return entry;
    });

    if (arrayChanged) patch[withUidField] = nextWithUid;

    const names = eventData[namesField];
    if (Array.isArray(names)) {
      if (names.length !== withUid.length) {
        if (hasSelfOrCompanion) misaligned = true;
      } else if (matchedIndices.size > 0) {
        let namesChanged = false;
        const nextNames = names.map((value, index) => {
          if (matchedIndices.has(index)) {
            namesChanged = true;
            return DELETED_USER_DISPLAY_NAME;
          }
          return value;
        });
        if (namesChanged) patch[namesField] = nextNames;
      }
    }
  };

  processWithUidArray("participantsWithUid", "participants");
  processWithUidArray("waitlistWithUid", "waitlistNames");

  return { patch, misaligned };
}

function canMarkDeletionCompleted({ residueCounts } = {}) {
  const counts = residueCounts && typeof residueCounts === "object" ? residueCounts : {};
  const remaining = [];
  for (const locationId of COURSE_RESIDUE_LOCATION_IDS) {
    const value = hasOwn(counts, locationId) ? counts[locationId] : undefined;
    if (!(Number.isInteger(value) && value >= 0 && value === 0)) {
      remaining.push(locationId);
    }
  }
  return { ok: remaining.length === 0, remaining };
}

// 同行者／課程欄位的活動範圍匿名值（由 buildEventDeidentifyWrites 原閉包原樣抽出，舊頂層卡共用；子集合輸出不變，路徑快照釘住）
function makeEventScopedAnonymizers({ seed, publicEventId, hashFn }) {
  const companionCache = new Map();
  const companionAnon = (key) => {
    const safeKey = String(key == null ? "" : key);
    if (companionCache.has(safeKey)) return companionCache.get(safeKey);
    const input = `fc-anon-cmp-v1|${seed.length}:${seed}|evt:${publicEventId.length}:${publicEventId}|cmp:${safeKey.length}:${safeKey}`;
    const value = ANON_ID_PREFIX + hashChecked(hashFn, input).slice(0, 32);
    companionCache.set(safeKey, value);
    return value;
  };

  const courseCache = new Map();
  const courseAnon = (value) => {
    const original = String(value == null ? "" : value);
    if (courseCache.has(original)) return courseCache.get(original);
    const input = `fc-anon-crs-v1|${seed.length}:${seed}|evt:${publicEventId.length}:${publicEventId}|crs:${original.length}:${original}`;
    const anon = ANON_ID_PREFIX + hashChecked(hashFn, input).slice(0, 32);
    courseCache.set(original, anon);
    return anon;
  };
  return { companionAnon, courseAnon };
}

const LEGACY_RECORD_COLLECTIONS = Object.freeze(["registrations", "attendanceRecords", "activityRecords"]);
const LEGACY_EVENT_ID_MAX_LENGTH = 200;
const LEGACY_EVENT_ID_BAD_RE = /[\s\/\u0000-\u001f\u007f​-‍﻿]/;

function isValidLegacyEventId(value) {
  return (
    typeof value === "string"
    && value !== ""
    && value.length <= LEGACY_EVENT_ID_MAX_LENGTH
    && !LEGACY_EVENT_ID_BAD_RE.test(value)
  );
}

/**
 * 舊頂層集合（registrations／attendanceRecords／activityRecords 根集合，舊站 A）單一文件去識別（顧問 §3.1808 第 1 題 (b)）。
 * - 父活動不存在，位置表裁定一律算已結束：套用與子集合「已結束」完全相同的欄位規則（processRegistrations／processAttendanceRecords／processActivityRecords）。
 * - 匿名範圍用文件的 eventId（即 public eventId），同一人同一場活動與子集合得到同一匿名值。
 * - eventId 缺漏或不合法：MANUAL legacy_event_id，零寫入。
 * - 寫入路徑只會是 `{collection}/{docId}`。
 */
function buildLegacyRecordDeidentifyWrite({
  uid,
  seed,
  hashFn,
  collection,
  docId,
  data,
} = {}) {
  if (typeof uid !== "string" || uid.trim() === "") throw new TypeError("uid must be a non-empty string");
  if (!LEGACY_RECORD_COLLECTIONS.includes(collection)) throw new TypeError("collection must be a legacy record collection");
  if (typeof docId !== "string" || docId === "" || docId.includes("/")) throw new TypeError("docId must be a non-empty id");

  const record = data && typeof data === "object" ? data : {};
  const items = [{ id: docId, data: record }];
  const lists = {
    registrations: collection === "registrations" ? items : [],
    attendanceRecords: collection === "attendanceRecords" ? items : [],
    activityRecords: collection === "activityRecords" ? items : [],
  };

  if (!hasAnyRelated({ uid, eventData: null, ...lists })) {
    return makeResult({ status: DEIDENTIFY_STATUS.NOOP, eventDocId: null, publicEventId: null });
  }
  if (!isValidLegacyEventId(record.eventId)) {
    return makeResult({ status: DEIDENTIFY_STATUS.MANUAL, reason: "legacy_event_id", eventDocId: null, publicEventId: null });
  }

  const publicEventId = record.eventId;
  const E = deriveEventScopedAnonymousId({ seed, eventId: publicEventId, hashFn });
  const { companionAnon, courseAnon } = makeEventScopedAnonymizers({ seed, publicEventId, hashFn });
  const pathFor = (col, id) => `${col}/${id}`;
  const writes = [];
  const counts = isEmptyCounts();
  const common = { uid, pathFor, E, companionAnon, courseAnon, partialBeforeStart: false, writes, counts };
  if (collection === "registrations") processRegistrations({ ...common, registrations: lists.registrations });
  else if (collection === "attendanceRecords") processAttendanceRecords({ ...common, attendanceRecords: lists.attendanceRecords });
  else processActivityRecords({ ...common, activityRecords: lists.activityRecords });

  return makeResult({
    status: writes.length > 0 ? DEIDENTIFY_STATUS.READY : DEIDENTIFY_STATUS.NOOP,
    eventDocId: null,
    publicEventId,
    writes,
    counts,
  });
}

function buildEventDeidentifyWrites({
  uid,
  seed,
  hashFn,
  nowMs,
  event,
  registrations,
  attendanceRecords,
  activityRecords,
} = {}) {
  if (typeof uid !== "string" || uid.trim() === "") throw new TypeError("uid must be a non-empty string");
  if (!Number.isFinite(nowMs)) throw new TypeError("nowMs must be a finite number");
  if (!event || typeof event !== "object") throw new TypeError("event required");
  if (typeof event.docId !== "string" || event.docId.trim() === "") {
    throw new TypeError("event.docId must be a non-empty string");
  }
  if (!Array.isArray(registrations)) throw new TypeError("registrations must be an array");
  if (!Array.isArray(attendanceRecords)) throw new TypeError("attendanceRecords must be an array");
  if (!Array.isArray(activityRecords)) throw new TypeError("activityRecords must be an array");

  const eventDocId = event.docId;
  const eventData = event.data && typeof event.data === "object" ? event.data : {};
  const publicEventId = String(eventData.id || event.docId).trim();

  const E = deriveEventScopedAnonymousId({ seed, eventId: publicEventId, hashFn });

  if (!hasAnyRelated({ uid, eventData, registrations, attendanceRecords, activityRecords })) {
    return makeResult({
      status: DEIDENTIFY_STATUS.NOOP,
      eventDocId,
      publicEventId,
    });
  }

  const timing = classifyEventTiming(eventData, nowMs);
  const { end } = timing;

  if (timing.phase === EVENT_TIMING.UNPARSABLE) {
    return makeResult({
      status: DEIDENTIFY_STATUS.MANUAL,
      reason: "unparsable_date",
      eventDocId,
      publicEventId,
    });
  }

  const { companionAnon, courseAnon } = makeEventScopedAnonymizers({ seed, publicEventId, hashFn });
  const pathFor = (collection, docId) => `events/${eventDocId}/${collection}/${docId}`;

  let partialBeforeStart = false;

  if (timing.phase === EVENT_TIMING.BEFORE_START) {
    let hasActiveOwnRegistration = false;
    for (const item of registrations) {
      const data = item && item.data ? item.data : {};
      const isOwn = data.userId === uid || data.uid === uid || data.ownerUid === uid;
      if (!isOwn) continue;
      const status = text(data.status);
      if (status === "cancelled" || status === "removed") continue;
      if (hasCourseFields(data)) continue;
      hasActiveOwnRegistration = true;
      break;
    }
    if (hasActiveOwnRegistration) {
      return makeResult({
        status: DEIDENTIFY_STATUS.BLOCKED,
        reason: "active_registration_remaining",
        eventDocId,
        publicEventId,
      });
    }

    const hasNonCancelledActivity = activityRecords.some((item) => {
      const data = item && item.data ? item.data : {};
      return data.uid === uid && text(data.status) !== "cancelled" && !hasCourseFields(data);
    });
    if (hasNonCancelledActivity) {
      return makeResult({
        status: DEIDENTIFY_STATUS.BLOCKED,
        reason: "active_registration_remaining",
        eventDocId,
        publicEventId,
      });
    }

    partialBeforeStart = true;
  } else if (timing.phase === EVENT_TIMING.IN_PROGRESS) {
    const earlyWrites = [];
    const earlyCounts = isEmptyCounts();
    processRegistrations({
      uid,
      pathFor,
      registrations,
      E,
      companionAnon,
      courseAnon,
      onlyCancelledOrRemoved: true,
      writes: earlyWrites,
      counts: earlyCounts,
    });
    const manualAfterMs = end + IN_PROGRESS_MANUAL_MS;
    if (nowMs >= manualAfterMs) {
      return makeResult({
        status: DEIDENTIFY_STATUS.MANUAL,
        reason: "in_progress_overdue",
        eventDocId,
        publicEventId,
        manualAfterMs,
        writes: earlyWrites,
        counts: earlyCounts,
      });
    }
    return makeResult({
      status: DEIDENTIFY_STATUS.WAIT,
      reason: "in_progress",
      eventDocId,
      publicEventId,
      waitUntilMs: end + POST_END_GRACE_MS,
      manualAfterMs,
      writes: earlyWrites,
      counts: earlyCounts,
    });
  } else if (timing.phase === EVENT_TIMING.POST_END_GRACE) {
    const earlyWrites = [];
    const earlyCounts = isEmptyCounts();
    processRegistrations({
      uid,
      pathFor,
      registrations,
      E,
      companionAnon,
      courseAnon,
      onlyCancelledOrRemoved: true,
      writes: earlyWrites,
      counts: earlyCounts,
    });
    return makeResult({
      status: DEIDENTIFY_STATUS.WAIT,
      reason: "post_end_grace",
      eventDocId,
      publicEventId,
      waitUntilMs: end + POST_END_GRACE_MS,
      manualAfterMs: end + IN_PROGRESS_MANUAL_MS,
      writes: earlyWrites,
      counts: earlyCounts,
    });
  }

  const companionKeys = collectCompanionKeys({ uid, registrations, attendanceRecords, activityRecords });

  const writes = [];
  const counts = isEmptyCounts();

  if (!partialBeforeStart) {
    const eventResult = processEventDoc({
      uid,
      eventData,
      E,
      companionKeys,
      companionAnon,
    });
    if (eventResult.misaligned) {
      return makeResult({
        status: DEIDENTIFY_STATUS.MANUAL,
        reason: "roster_snapshot_misaligned",
        eventDocId,
        publicEventId,
      });
    }
    if (Object.keys(eventResult.patch).length > 0) {
      writes.push({ path: `events/${eventDocId}`, data: eventResult.patch });
      counts.events = 1;
    }
  }

  processRegistrations({
    uid,
    pathFor,
    registrations,
    E,
    companionAnon,
    courseAnon,
    partialBeforeStart,
    writes,
    counts,
  });

  processAttendanceRecords({
    uid,
    pathFor,
    attendanceRecords,
    E,
    companionAnon,
    courseAnon,
    partialBeforeStart,
    writes,
    counts,
  });

  processActivityRecords({
    uid,
    pathFor,
    activityRecords,
    E,
    companionAnon,
    courseAnon,
    partialBeforeStart,
    writes,
    counts,
  });

  return makeResult({
    status: DEIDENTIFY_STATUS.READY,
    eventDocId,
    publicEventId,
    writes,
    counts,
  });
}

module.exports = {
  DELETED_USER_DISPLAY_NAME,
  DELETE_FIELD,
  DEIDENTIFY_STATUS,
  POST_END_GRACE_MS,
  IN_PROGRESS_MANUAL_MS,
  COURSE_RESIDUE_LOCATION_IDS,
  buildEventDeidentifyWrites,
  buildLegacyRecordDeidentifyWrite,
  isValidLegacyEventId,
  LEGACY_RECORD_COLLECTIONS,
  eventEndMillis,
  EVENT_TIMING,
  classifyEventTiming,
  canMarkDeletionCompleted,
  hasCourseFields,
};
