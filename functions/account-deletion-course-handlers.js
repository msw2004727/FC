"use strict";

/**
 * 刪除帳號執行器 deidentify 步驟：課程三列處理函式（3a 課程卡第 2 步；index.js 尚未注入）。
 * 設計裁定出處：顧問 §3.1819（站長 12-14「進行中課程先退出、姓名刪除、已結束出席紀錄留匿名佔位」）；
 * 寫入邊界比照 §3.1806；交易重試歸零比照 d050d3b53。
 *
 * - 每份文件一個交易、交易內重讀；寫入只落在查到的那份文件（課程報名另含其所屬課程文件的
 *   occupancyTouchedAt／updatedAt 兩欄，§3.1819 第 2 點），超出就零寫入、轉需人工。
 * - 每輪讀 ≤ limits.maxReads、寫 ≤ limits.maxWrites；結尾以 limit(1) 重查兩個查詢，查不到才回 done。
 * - 匿名值一份文件一個：課程報名沿用 main.teams.enrollments.reviewer 列的值（§3.1819 第 6 點），
 *   出缺席沿用 main.edu-attendance.agent 列的值（同一份文件的 checkedInByUid 也是本人時兩者相同）。
 * - 錯誤只帶 code，不含 uid、路徑或文件 id；本檔不寫 log。
 */

const { deriveAnonymousId } = require("./account-deletion-plan");
const { recordAnonIndex } = require("./account-deletion-ref-handlers");
const {
  COURSE_KIND,
  COURSE_PATCH_STATUS,
  HOLDER,
  PLAN_PATCH_KEYS,
  buildCourseDocPatch,
  classifyHolder,
  isValidAccountUid,
} = require("./account-deletion-course");

const COURSE_PAGE_SIZE = 50;
const COURSE_PAGE_RESERVE_MS = 15 * 1000;
// 每份文件交易內最多讀 2（文件＋課程文件，或文件＋另一位帳號），寫最多 2（文件＋課程文件）
const COURSE_DOC_READS_RESERVE = 2;
const COURSE_DOC_WRITES_RESERVE = 2;
const COURSE_CONFIRM_READS = 2;

function deepFreeze(value) {
  if (!value || typeof value !== "object") return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

const COURSE_LOCATIONS = deepFreeze({
  "main.teams.enrollments.self": {
    kind: COURSE_KIND.ENROLLMENT,
    group: true,
    collection: "enrollments",
    anonLocationId: "main.teams.enrollments.reviewer",
  },
  "main.teams.students": {
    kind: COURSE_KIND.STUDENT,
    group: true,
    collection: "students",
    anonLocationId: "main.teams.students",
  },
  "main.edu-attendance.self": {
    kind: COURSE_KIND.ATTENDANCE,
    group: false,
    collection: "eduAttendance",
    anonLocationId: "main.edu-attendance.agent",
  },
});

const COURSE_QUERY_FIELDS = Object.freeze(["selfUid", "parentUid"]);

// 文件路徑形狀：學員 teams/{t}/students/{s}；報名 teams/{t}/coursePlans/{p}/enrollments/{e}；出缺席 eduAttendance/{id}
function isCourseDocPath(kind, path) {
  if (typeof path !== "string") return false;
  const s = path.split("/");
  if (s.some((segment) => segment === "")) return false;
  if (kind === COURSE_KIND.STUDENT) return s.length === 4 && s[0] === "teams" && s[2] === "students";
  if (kind === COURSE_KIND.ENROLLMENT) {
    return s.length === 6 && s[0] === "teams" && s[2] === "coursePlans" && s[4] === "enrollments";
  }
  if (kind === COURSE_KIND.ATTENDANCE) return s.length === 2 && s[0] === "eduAttendance";
  return false;
}

function coursePlanPathOf(enrollmentPath) {
  return String(enrollmentPath).split("/").slice(0, 4).join("/");
}

// 寫入邊界（比照 §3.1806）：文件本身；課程報名另可寫其課程文件，且只限 occupancyTouchedAt／updatedAt
function isCourseWriteInScope({ kind, docPath, writePath, keys }) {
  if (!isCourseDocPath(kind, docPath) || typeof writePath !== "string") return false;
  if (writePath === docPath) return true;
  if (kind !== COURSE_KIND.ENROLLMENT || writePath !== coursePlanPathOf(docPath)) return false;
  return Array.isArray(keys) && keys.length > 0 && keys.every((key) => PLAN_PATCH_KEYS.includes(key));
}

function makeError(code) {
  const error = new Error("course handler failed");
  error.code = code;
  return error;
}

function sanitizeError(error, uid) {
  let code = "internal";
  if (error && (typeof error.code === "string" || typeof error.code === "number")) code = error.code;
  if (typeof code === "string" && typeof uid === "string" && uid.length > 0 && code.includes(uid)) {
    code = "internal";
  }
  const sanitized = new Error("course handler failed");
  sanitized.code = code;
  return sanitized;
}

function canHandleCourse(entry) {
  if (!entry || entry.db !== "main" || typeof entry.id !== "string") return false;
  return Object.prototype.hasOwnProperty.call(COURSE_LOCATIONS, entry.id);
}

function normalizeCursor(raw) {
  const fallback = { v: 1, q: 0, after: null };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fallback;
  if (raw.v !== 1 || !Number.isInteger(raw.q) || raw.q < 0 || raw.q > COURSE_QUERY_FIELDS.length) return fallback;
  if (raw.after !== null && typeof raw.after !== "string") return fallback;
  return { v: 1, q: raw.q, after: raw.after };
}

function createCourseLocationHandler(deps) {
  const safeDeps = deps && typeof deps === "object" ? deps : {};
  for (const key of ["db", "FieldValue", "FieldPath", "Timestamp", "now", "hashFn"]) {
    if (safeDeps[key] === undefined || safeDeps[key] === null) {
      throw new TypeError(`createCourseLocationHandler: missing ${key}`);
    }
  }
  const { db, FieldValue, FieldPath, Timestamp, now, hashFn } = safeDeps;

  function buildQuery(config, field, uid, after, limitN) {
    let query = config.group ? db.collectionGroup(config.collection) : db.collection(config.collection);
    query = query.where(field, "==", uid).orderBy(FieldPath.documentId());
    if (after !== null) query = query.startAfter(after);
    return query.limit(limitN);
  }

  async function processDoc(docRef, config, uid, seed) {
    let txReads = 0;
    let writeCount = 0;
    const result = await db.runTransaction(async (tx) => {
      // 交易重試時讀寫計數歸零（比照 d050d3b53），只計最後一次嘗試
      txReads = 0;
      writeCount = 0;
      const snap = await tx.get(docRef);
      txReads += 1;
      if (!snap || snap.exists !== true) return { outcome: "skip" };
      const data = snap.data() || {};
      const { holder, selfUid } = classifyHolder(data, uid);
      if (holder === HOLDER.NONE) return { outcome: "skip" };

      let selfAccountValid = false;
      if (holder === HOLDER.CHECK_SELF) {
        if (!isValidAccountUid(selfUid)) return { outcome: "manual", code: "course_student_self_unverified" };
        const userSnap = await tx.get(db.collection("users").doc(selfUid));
        txReads += 1;
        selfAccountValid = !!userSnap && userSnap.exists === true;
      }

      let plan = { exists: false };
      const planRef = config.kind === COURSE_KIND.ENROLLMENT ? docRef.parent.parent : null;
      const status = String(data.status == null ? "" : data.status).trim().toLowerCase();
      if (
        planRef &&
        holder === HOLDER.FULL &&
        (status === "pending" || status === "approved")
      ) {
        const planSnap = await tx.get(planRef);
        txReads += 1;
        plan = planSnap && planSnap.exists === true ? { exists: true, data: planSnap.data() || {} } : { exists: false };
      }

      const nowMs = now();
      const anon = deriveAnonymousId({
        seed,
        locationId: config.anonLocationId,
        index: recordAnonIndex(seed, docRef.path, hashFn),
        hashFn,
      });
      let built;
      try {
        built = buildCourseDocPatch({
          kind: config.kind,
          data,
          uid,
          anon,
          nowMs,
          selfAccountValid,
          plan,
          values: {
            serverTimestamp: FieldValue.serverTimestamp(),
            cancelledAt: Timestamp.fromMillis(nowMs),
            removedAtIso: new Date(nowMs).toISOString(),
          },
        });
      } catch (error) {
        if (error instanceof TypeError) return { outcome: "manual", code: "course_invalid_input" };
        throw error;
      }
      if (built.status === COURSE_PATCH_STATUS.NOOP) return { outcome: "skip" };
      if (built.status !== COURSE_PATCH_STATUS.READY) return { outcome: "manual", code: built.reason };

      const writes = [{ path: docRef.path, data: built.patch }];
      if (built.planPatch) writes.push({ path: planRef ? planRef.path : null, data: built.planPatch });
      const inScope = writes.every((write) =>
        isCourseWriteInScope({
          kind: config.kind,
          docPath: docRef.path,
          writePath: write.path,
          keys: Object.keys(write.data || {}),
        })
      );
      if (!inScope) return { outcome: "manual", code: "course_path_out_of_scope" };
      for (const write of writes) {
        tx.update(db.doc(write.path), write.data);
        writeCount += 1;
      }
      return { outcome: "ready" };
    });
    return { txReads, writeCount, result };
  }

  async function runHandle(ctx) {
    const safeCtx = ctx && typeof ctx === "object" ? ctx : {};
    const { uid, seed, locationId, scanCursor, deadlineMs } = safeCtx;
    const limits = safeCtx.limits && typeof safeCtx.limits === "object" ? safeCtx.limits : {};
    const maxReads = limits.maxReads;
    const maxWrites = limits.maxWrites;

    if (!isValidAccountUid(uid)) throw makeError("invalid_uid");
    if (typeof seed !== "string" || seed.length < 32) throw makeError("seed_missing");
    if (typeof locationId !== "string" || !Object.prototype.hasOwnProperty.call(COURSE_LOCATIONS, locationId)) {
      throw makeError("not_course_location");
    }
    if (!Number.isInteger(maxReads) || !Number.isInteger(maxWrites)) throw makeError("invalid_limits");

    const config = COURSE_LOCATIONS[locationId];
    const cursor = normalizeCursor(scanCursor);
    let reads = 0;
    let writes = 0;
    const partial = () => ({ done: false, reads, writes, scanCursor: { v: 1, q: cursor.q, after: cursor.after } });

    while (cursor.q < COURSE_QUERY_FIELDS.length) {
      const perDoc = 1 + COURSE_DOC_READS_RESERVE;
      const pageSize = Math.min(COURSE_PAGE_SIZE, Math.floor((maxReads - reads - COURSE_CONFIRM_READS) / perDoc));
      if (pageSize < 1) return partial();
      const snap = await buildQuery(config, COURSE_QUERY_FIELDS[cursor.q], uid, cursor.after, pageSize).get();
      const docs = snap && Array.isArray(snap.docs) ? snap.docs : [];
      reads += Math.max(1, docs.length);

      for (const doc of docs) {
        if (!isCourseDocPath(config.kind, doc.ref.path)) throw makeError("course_unexpected_path");
        if (
          now() + COURSE_PAGE_RESERVE_MS >= deadlineMs ||
          maxReads - reads < COURSE_DOC_READS_RESERVE + COURSE_CONFIRM_READS ||
          maxWrites - writes < COURSE_DOC_WRITES_RESERVE
        ) {
          return partial();
        }
        const processed = await processDoc(doc.ref, config, uid, seed);
        reads += processed.txReads;
        writes += processed.writeCount;
        cursor.after = config.group ? doc.ref.path : doc.ref.id;
        if (processed.result.outcome === "manual") throw makeError(processed.result.code);
      }

      if (docs.length < pageSize) {
        cursor.q += 1;
        cursor.after = null;
      }
    }

    if (maxReads - reads < COURSE_QUERY_FIELDS.length) {
      return { done: false, reads, writes, scanCursor: { v: 1, q: COURSE_QUERY_FIELDS.length, after: null } };
    }
    for (const field of COURSE_QUERY_FIELDS) {
      const snap = await buildQuery(config, field, uid, null, 1).get();
      const docs = snap && Array.isArray(snap.docs) ? snap.docs : [];
      reads += Math.max(1, docs.length);
      if (docs.length > 0) throw makeError("course_residue");
    }
    return { done: true, reads, writes };
  }

  return async function handle(ctx) {
    try {
      return await runHandle(ctx);
    } catch (error) {
      throw sanitizeError(error, ctx && typeof ctx === "object" ? ctx.uid : null);
    }
  };
}

module.exports = {
  COURSE_LOCATIONS,
  COURSE_PAGE_SIZE,
  COURSE_DOC_READS_RESERVE,
  COURSE_DOC_WRITES_RESERVE,
  COURSE_CONFIRM_READS,
  canHandleCourse,
  coursePlanPathOf,
  createCourseLocationHandler,
  isCourseDocPath,
  isCourseWriteInScope,
};
