"use strict";

/**
 * 刪除帳號：課程三列（學員、課程報名、課程出缺席）的純函式（3a 課程卡第 2 步）。
 * 設計裁定出處：顧問 §3.1819；站長 12-14「進行中課程先退出、姓名刪除、已結束出席紀錄留匿名佔位」。
 *
 * 本檔只算「要寫什麼」，不讀寫資料庫、不寫 log。退出課程寫入的欄位一字不差照現有流程（出處見各函式註解）：
 * - 審核中報名撤回：functions/index.js cancelCourseEnrollment 交易內寫入（status／cancelledAt／cancelledByUid／updatedAt，
 *   課程文件 occupancyTouchedAt／updatedAt）
 * - 已通過報名移除：js/modules/education/edu-course-enrollment.js _removeApprovedCourseEnrollment
 *   （status／removedAt／removedByUid／removedByName／previousStatus，經 js/firebase-crud.js updateCourseEnrollment 加 updatedAt）；
 *   課程文件 occupancyTouchedAt 依 §3.1819 第 2 點，寫法同 cancelCourseEnrollment
 * - 學員退學：js/modules/education/edu-detail-withdraw.js _executeEduWithdraw（enrollStatus inactive，經 updateEduStudent 加 updatedAt）
 * - 出缺席撤銷：functions/index.js 本人撤銷請假（status removed、updatedAt）
 * 不新增上述流程沒有的欄位，也不發任何通知。
 */

const { DELETED_USER_DISPLAY_NAME } = require("./account-deletion-deidentify");
const { isCoursePlanEnded, dateStringInTimeZone } = require("./edu-course-enrollment-core");

const P = DELETED_USER_DISPLAY_NAME;
const ANON_PREFIX = "anon_";

const COURSE_KIND = Object.freeze({
  ENROLLMENT: "enrollment",
  STUDENT: "student",
  ATTENDANCE: "attendance",
});

// 誰的個資（§3.1819 第 4 點）
const HOLDER = Object.freeze({
  NONE: "none", // 本人不在 selfUid／parentUid
  FULL: "full", // 本人是 selfUid；或本人是 parentUid 且 selfUid 空（或已是匿名值）→ 整份處理＋退出
  CHECK_SELF: "check_self", // 本人是 parentUid、selfUid 是別的帳號 → 要先確認該帳號仍有效
});

const COURSE_PATCH_STATUS = Object.freeze({
  READY: "ready",
  NOOP: "noop",
  MANUAL: "manual",
});

const PLAN_PATCH_KEYS = Object.freeze(["occupancyTouchedAt", "updatedAt"]);
const ATTENDANCE_WITHDRAW_KINDS = Object.freeze(["leave", "registered"]);

function hasOwn(obj, key) {
  return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
}

function trimmed(value) {
  return String(value == null ? "" : value).trim();
}

function lower(value) {
  return trimmed(value).toLowerCase();
}

function isValidAccountUid(value) {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 128 &&
    !value.includes("/") &&
    value.trim() === value
  );
}

function classifyHolder(data, uid) {
  const d = data || {};
  const selfIsMe = d.selfUid === uid;
  const parentIsMe = d.parentUid === uid;
  if (!selfIsMe && !parentIsMe) return { holder: HOLDER.NONE };
  if (selfIsMe) return { holder: HOLDER.FULL };
  const selfUid = trimmed(d.selfUid);
  // selfUid 空，或該帳號已刪除（已換成匿名值）→ 學員只剩本人這位家長，整份處理
  if (!selfUid || selfUid.startsWith(ANON_PREFIX)) return { holder: HOLDER.FULL };
  return { holder: HOLDER.CHECK_SELF, selfUid: d.selfUid };
}

// eduAttendance.date 比照 index.js normalizeEduDateKey 的字串分支（"/" 換 "-"、月日補 0）；Timestamp 以台北日界換算
function attendanceDateKey(value) {
  if (value && typeof value.toDate === "function") {
    const date = value.toDate();
    if (date instanceof Date && !Number.isNaN(date.getTime())) return dateStringInTimeZone(date);
    return "";
  }
  if (typeof value !== "string") return "";
  const raw = value.trim().slice(0, 24).replace(/\//g, "-");
  const match = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!match) return "";
  return [match[1], String(Number(match[2])).padStart(2, "0"), String(Number(match[3])).padStart(2, "0")].join("-");
}

function swapIdentity(patch, d, uid, anon, { parentOnly }) {
  if (!parentOnly && d.selfUid === uid) patch.selfUid = anon;
  if (d.parentUid === uid) patch.parentUid = anon;
}

// 不拿 DELETED_USER_DISPLAY_NAME 做比較（顧問 §3.1762）：欄位存在就覆寫；重跑時本人欄位已換匿名值，查不到這份文件
function setName(patch, d, field) {
  if (hasOwn(d, field)) patch[field] = P;
}

/**
 * input: { kind, data, uid, anon, nowMs, selfAccountValid, plan, values }
 * - selfAccountValid：只在 classifyHolder 回 CHECK_SELF 時需要；true＝selfUid 是另一個仍有效的帳號
 * - plan：課程報名才用，{ exists, data }；處理函式在同一交易重讀
 * - values：{ serverTimestamp, cancelledAt, removedAtIso }，由處理函式注入（純函式不碰 FieldValue／Timestamp）
 * 回傳：{ status, patch, planPatch, reason }
 */
function buildCourseDocPatch(input) {
  const safe = input && typeof input === "object" ? input : {};
  const { kind, uid, anon, nowMs } = safe;
  const d = safe.data && typeof safe.data === "object" ? safe.data : {};
  const values = safe.values && typeof safe.values === "object" ? safe.values : {};
  if (!Object.values(COURSE_KIND).includes(kind)) throw new TypeError("buildCourseDocPatch: invalid kind");
  if (!isValidAccountUid(uid)) throw new TypeError("buildCourseDocPatch: invalid uid");
  if (typeof anon !== "string" || !anon.startsWith(ANON_PREFIX)) throw new TypeError("buildCourseDocPatch: invalid anon");
  if (!Number.isFinite(nowMs)) throw new TypeError("buildCourseDocPatch: invalid nowMs");

  const { holder } = classifyHolder(d, uid);
  if (holder === HOLDER.NONE) return { status: COURSE_PATCH_STATUS.NOOP, patch: {}, planPatch: null };

  let parentOnly = false;
  if (holder === HOLDER.CHECK_SELF) {
    if (safe.selfAccountValid === true) {
      parentOnly = true;
    } else {
      return { status: COURSE_PATCH_STATUS.MANUAL, reason: "course_student_self_unverified", patch: {}, planPatch: null };
    }
  }

  const patch = {};
  let planPatch = null;
  swapIdentity(patch, d, uid, anon, { parentOnly });

  if (kind === COURSE_KIND.ENROLLMENT) {
    // §3.1819 第 7 點：同一份報名的 cancelledByUid 一起換
    if (d.cancelledByUid === uid) patch.cancelledByUid = anon;
    if (!parentOnly) {
      setName(patch, d, "studentName");
      // §3.1822 第 2 項：報名層的教練備註可能寫著孩子的狀況，整份處理時與學員文件一致清成 ''（buildCourseEnrollmentPayload 初值）
      if (hasOwn(d, "coachNotes") && d.coachNotes !== "") patch.coachNotes = "";
      const plan = safe.plan && typeof safe.plan === "object" ? safe.plan : { exists: false };
      // §3.1819 第 1 點：一律沿用 isCoursePlanEnded（沒有 endDate 算進行中）；課程文件不存在時沒有名額可釋出，只換身分欄位
      const ongoing = plan.exists === true && !isCoursePlanEnded(plan.data || {}, new Date(nowMs));
      const status = lower(d.status);
      if (ongoing && status === "pending") {
        // index.js cancelCourseEnrollment：tx.update(enrollment, { status, cancelledAt, cancelledByUid, updatedAt })
        patch.status = "cancelled";
        patch.cancelledAt = values.cancelledAt;
        patch.cancelledByUid = anon;
        patch.updatedAt = values.serverTimestamp;
        planPatch = { occupancyTouchedAt: values.serverTimestamp, updatedAt: values.serverTimestamp };
      } else if (ongoing && status === "approved") {
        // A edu-course-enrollment.js _removeApprovedCourseEnrollment ＋ firebase-crud updateCourseEnrollment 的 updatedAt
        patch.status = "removed";
        patch.removedAt = values.removedAtIso;
        patch.removedByUid = anon;
        patch.removedByName = P;
        patch.previousStatus = "approved";
        patch.updatedAt = values.serverTimestamp;
        planPatch = { occupancyTouchedAt: values.serverTimestamp, updatedAt: values.serverTimestamp };
      }
    }
  } else if (kind === COURSE_KIND.STUDENT) {
    if (!parentOnly) {
      setName(patch, d, "name");
      if (hasOwn(d, "birthday") && d.birthday !== null) patch.birthday = null;
      if (hasOwn(d, "gender") && d.gender !== "") patch.gender = "";
      if (hasOwn(d, "coachNotes") && d.coachNotes !== "") patch.coachNotes = "";
      if (hasOwn(d, "positionTags") && !(Array.isArray(d.positionTags) && d.positionTags.length === 0)) {
        patch.positionTags = [];
      }
      // edu-detail-withdraw.js _executeEduWithdraw：enrollStatus inactive（updateEduStudent 加 updatedAt）
      if (d.enrollStatus !== "inactive") {
        patch.enrollStatus = "inactive";
        patch.updatedAt = values.serverTimestamp;
      }
    }
  } else if (kind === COURSE_KIND.ATTENDANCE) {
    if (!parentOnly) {
      setName(patch, d, "studentName");
      const todayKey = dateStringInTimeZone(new Date(nowMs));
      const dateKey = attendanceDateKey(d.date);
      // §3.1819 第 5 點：今天（台北）以後、active 的請假／預報改 removed；寫法同 index.js 本人撤銷請假
      if (
        lower(d.status) === "active" &&
        ATTENDANCE_WITHDRAW_KINDS.includes(lower(d.kind)) &&
        dateKey !== "" &&
        dateKey > todayKey
      ) {
        patch.status = "removed";
        patch.updatedAt = values.serverTimestamp;
      }
    }
  }

  if (Object.keys(patch).length === 0) return { status: COURSE_PATCH_STATUS.NOOP, patch: {}, planPatch: null };
  return { status: COURSE_PATCH_STATUS.READY, patch, planPatch };
}

module.exports = {
  COURSE_KIND,
  COURSE_PATCH_STATUS,
  HOLDER,
  PLAN_PATCH_KEYS,
  ATTENDANCE_WITHDRAW_KINDS,
  attendanceDateKey,
  buildCourseDocPatch,
  classifyHolder,
  isValidAccountUid,
};
