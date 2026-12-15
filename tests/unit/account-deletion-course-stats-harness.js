"use strict";

/**
 * 課程出席統計輸入的行為快照工具（3a 課程卡，R-STAT 範疇）。
 *
 * 直接從 functions/index.js 取出「正式在用」的課程統計函式原始碼放進 vm 執行，不另寫一份：
 * - getEduStudentAttendanceOverview 用到的 setEduAttendanceMapValue／buildEduAttendanceLessonStatus／
 *   create／bump／finalizeEduAttendanceSummary、isEduStudentInPlan、getEduStudentPlanStartDate
 * - listEduCoursePublicRoster 用到的 assignEduRosterAttendanceRecord／mergeEduRosterAttendanceByStudentId
 * 另加俱樂部人數 countTeamMembers（functions/team-member-count.js，學員 selfUid 會進去重鍵）。
 *
 * 回傳值只放「統計結果」（不放 uid 或名字），去識別前後要完全相同。
 */

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { countTeamMembers } = require("../../functions/team-member-count");

const INDEX_PATH = path.join(__dirname, "..", "..", "functions", "index.js");

function sliceBetween(source, startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  if (start < 0) throw new Error(`course stats harness: missing ${startNeedle}`);
  const end = source.indexOf(endNeedle, start + startNeedle.length);
  if (end < 0) throw new Error(`course stats harness: missing ${endNeedle}`);
  return source.slice(start, end);
}

let cached = null;
function loadCourseStatsFunctions() {
  if (cached) return cached;
  const source = fs.readFileSync(INDEX_PATH, "utf8").replace(/\r\n/g, "\n");
  const code = [
    sliceBetween(source, "function sanitizeStr(val, maxLen)", "function normalizeBinaryGenderForRegistration"),
    sliceBetween(source, "function normalizeEduDateKey(value)", "exports.getEduStudentAttendanceOverview"),
    sliceBetween(source, "function assignEduRosterAttendanceRecord", "async function fetchEduRosterAttendanceByStudentId"),
    "this.fns = { setEduAttendanceMapValue, buildEduAttendanceLessonStatus, createEduAttendanceSummary,"
      + " bumpEduAttendanceSummary, finalizeEduAttendanceSummary, isEduStudentInPlan, getEduStudentPlanStartDate,"
      + " assignEduRosterAttendanceRecord, mergeEduRosterAttendanceByStudentId, normalizeEduDateKey, sanitizeStr };",
  ].join("\n");
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  cached = sandbox.fns;
  return cached;
}

function sortedObject(map) {
  const out = {};
  Array.from(map.keys()).sort().forEach((key) => { out[key] = map.get(key); });
  return out;
}

/**
 * attendance：eduAttendance 文件（含 id）；students：學員文件（含 id、_docId）；
 * plans：[{ id, groupId, enrollments: [...], sessions: [{ id, date }] }]；team：俱樂部文件（含 id）。
 */
function computeCourseStatsInputs({ attendance = [], students = [], plans = [], team = null, users = [], todayKey }) {
  const fns = loadCourseStatsFunctions();

  // 學員出缺席總覽（index.js getEduStudentAttendanceOverview：status 非 removed 才進來，依 studentId 查）
  const overviewByStudent = {};
  students.forEach((student) => {
    const aliases = [student.id, student._docId].filter(Boolean);
    const records = attendance
      .filter((record) => aliases.includes(fns.sanitizeStr(record.studentId, 100)))
      .filter((record) => fns.sanitizeStr(record.status, 32) !== "removed");
    const bySession = new Map();
    const byPlanDate = new Map();
    const byGroupDate = new Map();
    records.forEach((record) => {
      const date = fns.normalizeEduDateKey(record.date);
      const planId = fns.sanitizeStr(record.coursePlanId, 100);
      const sessionId = fns.sanitizeStr(record.sessionId, 100);
      const groupId = fns.sanitizeStr(record.groupId, 100);
      if (!date) return;
      if (planId && sessionId) fns.setEduAttendanceMapValue(bySession, `${planId}|${sessionId}`, record);
      if (planId) fns.setEduAttendanceMapValue(byPlanDate, `${planId}|${date}`, record);
      if (groupId) fns.setEduAttendanceMapValue(byGroupDate, `${groupId}|${date}`, record);
    });
    const kinds = (map) => {
      const out = new Map();
      map.forEach((value, key) => out.set(key, { kind: value.kind, recordId: value.record.id }));
      return sortedObject(out);
    };
    const perPlan = {};
    plans.forEach((plan) => {
      const summary = fns.createEduAttendanceSummary();
      const lessons = [];
      (plan.sessions || []).forEach((session) => {
        const date = fns.normalizeEduDateKey(session.date);
        const attendanceHit = bySession.get(`${plan.id}|${session.id}`)
          || byPlanDate.get(`${plan.id}|${date}`)
          || byGroupDate.get(`${plan.groupId || ""}|${date}`);
        const status = fns.buildEduAttendanceLessonStatus({ date, todayKey, attendance: attendanceHit });
        lessons.push(`${session.id}:${status}`);
        fns.bumpEduAttendanceSummary(summary, status);
      });
      perPlan[plan.id] = {
        inPlan: fns.isEduStudentInPlan(student, plan, plan.enrollments || []),
        startDate: fns.getEduStudentPlanStartDate(student, plan.enrollments || []),
        lessons,
        summary: { ...fns.finalizeEduAttendanceSummary(summary) },
      };
    });
    overviewByStudent[student.id] = {
      bySession: kinds(bySession),
      byPlanDate: kinds(byPlanDate),
      byGroupDate: kinds(byGroupDate),
      perPlan,
    };
  });

  // 課堂名單出缺席（index.js fetchEduRosterAttendanceByStudentId：同一課堂依 studentId 合併）
  const roster = {};
  plans.forEach((plan) => {
    (plan.sessions || []).forEach((session) => {
      const date = fns.normalizeEduDateKey(session.date);
      const legacy = {};
      const bySessionId = {};
      attendance
        .filter((record) => record.coursePlanId === plan.id)
        .forEach((record) => {
          const recordSessionId = fns.sanitizeStr(record.sessionId, 100);
          if (fns.normalizeEduDateKey(record.date) === date) {
            fns.assignEduRosterAttendanceRecord(recordSessionId ? bySessionId : legacy, record, session.id);
          }
          if (recordSessionId === session.id) fns.assignEduRosterAttendanceRecord(bySessionId, record, session.id);
        });
      const merged = fns.mergeEduRosterAttendanceByStudentId(legacy, bySessionId);
      const ordered = {};
      Object.keys(merged).sort().forEach((key) => { ordered[key] = merged[key]; });
      roster[`${plan.id}|${session.id}`] = ordered;
    });
  });

  const teamCount = team ? countTeamMembers({ team, users, students }) : null;
  return {
    overviewByStudent,
    roster,
    teamMembers: teamCount ? teamCount.members : null,
    teamNotes: teamCount ? teamCount.notes : null,
  };
}

// 第 1 步快照與課程處理函式測試共用的同一組資料
const UID = "U_parent_delete_me";
const OTHER = "U_other_parent";

function fixture() {
  const team = { id: "team1", captainUid: "U_captain" };
  const students = [
    // 本人的孩子（parentUid＝本人）
    { id: "stu_child", _docId: "stu_child", name: "小明", parentUid: UID, selfUid: null, groupIds: ["g1"], enrollStatus: "active", enrolledAt: "2026-09-01" },
    // 本人自己當學員（selfUid＝本人）
    { id: "stu_self", _docId: "stu_self", name: "大明", parentUid: null, selfUid: UID, groupIds: [], enrollStatus: "active", enrolledAt: "2026-10-01" },
    // 別人的孩子
    { id: "stu_other", _docId: "stu_other", name: "小華", parentUid: OTHER, selfUid: null, groupIds: ["g1"], enrollStatus: "active", enrolledAt: "2026-09-01" },
  ];
  const plans = [
    {
      id: "planA",
      groupId: "g1",
      enrollments: [
        { id: "e1", studentId: "stu_child", parentUid: UID, selfUid: null, studentName: "小明", status: "approved", reviewedAt: "2026-09-02" },
        { id: "e2", studentId: "stu_other", parentUid: OTHER, selfUid: null, studentName: "小華", status: "approved", reviewedAt: "2026-09-03" },
      ],
      sessions: [
        { id: "s1", date: "2026-11-01" },
        { id: "s2", date: "2026-11-08" },
        { id: "s3", date: "2026-11-15" },
        { id: "s4", date: "2027-01-10" },
      ],
    },
    {
      id: "planB",
      groupId: "",
      enrollments: [
        { id: "e3", studentId: "stu_self", parentUid: null, selfUid: UID, studentName: "大明", status: "approved", reviewedAt: "2026-10-02" },
        { id: "e4", studentId: "stu_child", parentUid: UID, selfUid: null, studentName: "小明", status: "pending" },
      ],
      sessions: [
        { id: "t1", date: "2026-11-02" },
        { id: "t2", date: "2026-11-09" },
      ],
    },
  ];
  const base = { teamId: "team1", groupId: "", time: "10:00", createdAt: "x", updatedAt: "x" };
  const attendance = [
    { ...base, id: "a1", coursePlanId: "planA", sessionId: "s1", studentId: "stu_child", studentName: "小明", parentUid: UID, selfUid: null, checkedInByUid: "U_coach", date: "2026-11-01", status: "active" },
    { ...base, id: "a2", coursePlanId: "planA", sessionId: "s2", studentId: "stu_child", studentName: "小明", parentUid: UID, selfUid: null, kind: "leave", date: "2026-11-08", status: "active" },
    { ...base, id: "a3", coursePlanId: "planA", sessionId: "s2", studentId: "stu_child", studentName: "小明", parentUid: UID, selfUid: null, checkedInByUid: "U_coach", date: "2026-11-08", status: "active" },
    { ...base, id: "a4", coursePlanId: "planA", sessionId: "s3", studentId: "stu_child", studentName: "小明", parentUid: UID, selfUid: null, kind: "leave", date: "2026-11-15", status: "removed" },
    { ...base, id: "a5", coursePlanId: "planA", sessionId: "", groupId: "g1", studentId: "stu_other", studentName: "小華", parentUid: OTHER, selfUid: null, checkedInByUid: "U_coach", date: "2026-11-01", status: "active" },
    { ...base, id: "a6", coursePlanId: "planB", sessionId: "t1", studentId: "stu_self", studentName: "大明", parentUid: null, selfUid: UID, kind: "registered", date: "2026-11-02", status: "active" },
    { ...base, id: "a7", coursePlanId: "planB", sessionId: "t2", studentId: "stu_self", studentName: "大明", parentUid: null, selfUid: UID, checkedInByUid: "U_coach", date: "2026-11-09", status: "active" },
    { ...base, id: "a8", coursePlanId: "planA", sessionId: "s4", studentId: "stu_child", studentName: "小明", parentUid: UID, selfUid: null, kind: "leave", date: "2027-01-10", status: "active" },
  ];
  const users = [{ uid: UID, teamIds: ["team1"] }, { uid: OTHER, teamIds: ["team1"] }];
  return { team, students, plans, attendance, users };
}

module.exports = {
  computeCourseStatsInputs,
  loadCourseStatsFunctions,
  courseStatsFixture: fixture,
  COURSE_FIXTURE_UID: UID,
  COURSE_FIXTURE_OTHER_UID: OTHER,
};
