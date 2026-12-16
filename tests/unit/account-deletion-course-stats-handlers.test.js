"use strict";

/**
 * 3a 課程卡第 2 步驗收：課程統計快照前後比對（R-STAT；用 7184d7e3e 的 harness 與同一組資料）。
 * - 情境一：課程都已結束 → 只換身分欄位，學員總覽與課堂名單完全不變；俱樂部人數因學員改 inactive 少 1。
 * - 情境二：一門進行中、一門已結束 → 「先退出」造成的變化逐項列出並釘住。
 */

const crypto = require("crypto");
const { createFakeFirestore, FieldValue, FieldPath } = require("./account-deletion-fake-db");
const {
  computeCourseStatsInputs,
  courseStatsFixture: fixture,
  COURSE_FIXTURE_UID: UID,
} = require("./account-deletion-course-stats-harness");
const { createCourseLocationHandler } = require("../../functions/account-deletion-course-handlers");
const { getApprovedStudentIdSet } = require("../../functions/edu-course-enrollment-core");

const hashFn = (value) => crypto.createHash("sha256").update(String(value), "utf8").digest("hex");
const SEED = "seed_TEST_course_stats_000000000000001";
const Timestamp = Object.freeze({ fromMillis: (ms) => ({ __ts: ms }) });
const T = "teams/teamDoc1";
const LOCS = ["main.edu-attendance.self", "main.teams.enrollments.self", "main.teams.students"];

function seedDb(planEndDates) {
  const f = fixture();
  const docs = { [T]: { ...f.team } };
  for (const user of f.users) docs[`users/${user.uid}`] = { ...user };
  for (const s of f.students) {
    const { _docId, ...data } = s;
    docs[`${T}/students/${_docId}`] = data;
  }
  for (const plan of f.plans) {
    docs[`${T}/coursePlans/${plan.id}`] = { id: plan.id, groupId: plan.groupId, endDate: planEndDates[plan.id] };
    for (const e of plan.enrollments) docs[`${T}/coursePlans/${plan.id}/enrollments/${e.id}`] = { ...e };
  }
  for (const a of f.attendance) docs[`eduAttendance/${a.id}`] = { ...a };
  return createFakeFirestore(docs);
}

function statsInputFromDb(db) {
  const f = fixture();
  const d = db.dump();
  const students = f.students.map((s) => ({ ...d[`${T}/students/${s._docId}`], _docId: s._docId }));
  const plans = f.plans.map((plan) => ({
    id: plan.id,
    groupId: d[`${T}/coursePlans/${plan.id}`].groupId,
    enrollments: plan.enrollments.map((e) => d[`${T}/coursePlans/${plan.id}/enrollments/${e.id}`]),
    sessions: plan.sessions,
  }));
  const attendance = f.attendance.map((a) => d[`eduAttendance/${a.id}`]);
  // users 固定用原清單：只看課程處理函式本身造成的差異（刪 users 文件是另一步）
  return { team: f.team, users: f.users, students, plans, attendance };
}

function approvedCounts(input) {
  const out = {};
  for (const plan of input.plans) {
    out[plan.id] = getApprovedStudentIdSet({ plan, enrollments: plan.enrollments, students: input.students, migrationCompleted: false }).size;
  }
  return out;
}

function diffPaths(a, b, prefix = "") {
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
  if (!isObj(a) || !isObj(b)) return [`${prefix}: ${JSON.stringify(a)} → ${JSON.stringify(b)}`];
  const keys = Array.from(new Set([...Object.keys(a), ...Object.keys(b)])).sort();
  return keys.flatMap((k) => diffPaths(a[k], b[k], prefix ? `${prefix}.${k}` : k));
}

async function runCourse(db, nowMs) {
  const handle = createCourseLocationHandler({ db, FieldValue, FieldPath, Timestamp, now: () => nowMs, hashFn });
  for (const locationId of LOCS) {
    let scanCursor = null;
    for (let i = 0; i < 10; i += 1) {
      const r = await handle({ uid: UID, seed: SEED, locationId, entry: null, scanCursor, limits: { maxReads: 300, maxWrites: 400 }, deadlineMs: nowMs + 120000 });
      if (r.done) break;
      scanCursor = r.scanCursor;
    }
  }
}

describe("課程統計快照前後比對（3a 課程卡第 2 步）", () => {
  test("情境一：課程都已結束 → 學員總覽、課堂名單完全不變；只有俱樂部人數 5 → 4", async () => {
    const now = Date.UTC(2027, 1, 15, 2); // 台北 2027-02-15
    const todayKey = "2027-02-15";
    const db = seedDb({ planA: "2027-01-31", planB: "2027-01-31" });
    const before = computeCourseStatsInputs({ ...statsInputFromDb(db), todayKey });
    await runCourse(db, now);
    const afterInput = statsInputFromDb(db);
    const after = computeCourseStatsInputs({ ...afterInput, todayKey });
    expect(after.overviewByStudent).toEqual(before.overviewByStudent);
    expect(after.roster).toEqual(before.roster);
    expect(diffPaths(before, after)).toEqual(["teamMembers: 5 → 4"]);
    // 報名狀態一筆都沒改（只換身分欄位）
    const statuses = (input) => input.plans.flatMap((p) => p.enrollments.map((e) => `${e.id}:${e.status}`));
    expect(statuses(afterInput)).toEqual(statuses(statsInputFromDb(seedDb({ planA: "2027-01-31", planB: "2027-01-31" }))));
    expect(JSON.stringify(afterInput.plans) + JSON.stringify(afterInput.attendance)).not.toContain(UID);
  });

  test("情境二：planA 進行中、planB 已結束 → 先退出造成的變化逐項列出", async () => {
    const now = Date.UTC(2026, 11, 15, 2); // 台北 2026-12-15
    const todayKey = "2026-12-15";
    const db = seedDb({ planA: "2027-01-31", planB: "2026-11-30" });
    const beforeInput = statsInputFromDb(db);
    const before = computeCourseStatsInputs({ ...beforeInput, todayKey });
    // 「前」就是第 1 步快照（7184d7e3e）的同一組資料、同一天
    expect(before).toEqual(computeCourseStatsInputs({ ...fixture(), todayKey: "2026-12-15" }));
    await runCourse(db, now);
    const afterInput = statsInputFromDb(db);
    const after = computeCourseStatsInputs({ ...afterInput, todayKey });
    expect(diffPaths(before, after)).toEqual([
      // a8（2027-01-10 本人孩子的請假）在今天之後 → removed，總覽與名單不再掛這筆請假；該堂仍是 upcoming
      'overviewByStudent.stu_child.byPlanDate.planA|2027-01-10: {"kind":"leave","recordId":"a8"} → undefined',
      'overviewByStudent.stu_child.bySession.planA|s4: {"kind":"leave","recordId":"a8"} → undefined',
      'roster.planA|s4.stu_child: "leave" → undefined',
      // 本人孩子、本人自己兩位學員改 inactive（本人自己與本人帳號去重，所以只少 1）
      "teamMembers: 5 → 4",
    ]);
    // 每堂出缺席判定與摘要（出席率等）不變
    for (const id of Object.keys(before.overviewByStudent)) {
      expect(after.overviewByStudent[id].perPlan).toEqual(before.overviewByStudent[id].perPlan);
    }
    // 名額：進行中 planA 已通過人數 2 → 1（本人孩子退出）；已結束 planB 不變
    expect(approvedCounts(beforeInput)).toEqual({ planA: 2, planB: 1 });
    expect(approvedCounts(afterInput)).toEqual({ planA: 1, planB: 1 });
    // 報名狀態：只有進行中課程的 e1 變 removed；planB 的 e3（已通過）、e4（審核中）因課程已結束不動
    const statuses = (input) => input.plans.flatMap((p) => p.enrollments.map((e) => `${e.id}:${e.status}`));
    expect(statuses(beforeInput)).toEqual(["e1:approved", "e2:approved", "e3:approved", "e4:pending"]);
    expect(statuses(afterInput)).toEqual(["e1:removed", "e2:approved", "e3:approved", "e4:pending"]);
    // 課程文件：planA 寫 occupancyTouchedAt，planB 不寫
    const d = db.dump();
    expect(d[`${T}/coursePlans/planA`]).toMatchObject({ occupancyTouchedAt: 0 });
    expect(d[`${T}/coursePlans/planB`]).not.toHaveProperty("occupancyTouchedAt");
  });
});
