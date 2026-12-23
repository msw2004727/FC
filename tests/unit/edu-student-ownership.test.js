"use strict";

/**
 * 學員資料授權與歸屬判斷的行為測試。
 * 以 registration-callable-harness 載入整份 functions/index.js 正式原始碼，搭配記憶體 Firestore（含 transaction）。
 */

const { createFakeFirestore, loadFunctionsIndex } = require("./registration-callable-harness");

const TEAM = "teams/t1";
const PLAN = `${TEAM}/coursePlans/p1`;
const SESSION = `${PLAN}/sessions/s1`;
const STUDENTS = `${TEAM}/students`;
const EVENT = "events/ce_course_1";
const LINK_ID = "link-1";
const X = "stu-x";

let fn;
let harness;

beforeAll(() => {
  const loaded = loadFunctionsIndex();
  fn = loaded.exports;
  harness = loaded.harness;
});

const ACTORS = { 本人: "u-self", 家長: "u-parent", 無關: "u-stranger", 幹部: "u-coach" };
const ownerFields = (who) => (who === "家長" ? { parentUid: "u-parent" } : { selfUid: "u-self" });

// 資料形狀：mine 是受測歸屬人的學員，other 是別人的；unique 表示代號 X 只對到一份
const SHAPES = {
  "唯一（代號＝文件代號）": { unique: true, mineDoc: X, make: (owner) => ({ [X]: { id: X, ...owner } }) },
  "唯一（代號在 id 欄位）": { unique: true, mineDoc: "doc-9", make: (owner) => ({ "doc-9": { id: X, ...owner } }) },
};
const OTHER = { selfUid: "u-other" };
for (const [order, docId] of [["前", "a-doc"], ["後", "z-doc"]]) {
  SHAPES[`兩份（自己是文件代號，另一份排${order}）`] = {
    unique: false,
    make: (owner) => ({ [X]: { id: X, ...owner }, [docId]: { id: X, ...OTHER } }),
  };
  SHAPES[`兩份（別人是文件代號，自己排${order}）`] = {
    unique: false,
    make: (owner) => ({ [docId]: { id: X, ...owner }, [X]: { id: X, ...OTHER } }),
  };
  SHAPES[`兩份（id 欄位相同，自己排${order}）`] = {
    unique: false,
    make: (owner) => ({
      [docId]: { id: X, ...owner },
      "m-doc": { id: X, ...OTHER },
    }),
  };
}

SHAPES["兩份（另一份只有文件代號相同，自己在 id 欄位）"] = {
  unique: false,
  make: (owner) => ({ "a-doc": { id: X, ...owner }, [X]: { id: "else", ...OTHER } }),
};

const CASES = [];
for (const who of Object.keys(ACTORS)) {
  for (const shape of Object.keys(SHAPES)) CASES.push([who, shape]);
}

/** 本人／家長在唯一時成立；其餘不成立 */
const ownsUniquely = (who, shape) => (who === "本人" || who === "家長") && SHAPES[shape].unique;

function setup({ students, plan = {}, extra = {} }) {
  const fake = createFakeFirestore({
    [TEAM]: { id: "t1", name: "T1", coachUids: ["u-coach"] },
    [PLAN]: { id: "p1", active: true, allowSignup: true, planType: "weekly", weekdays: [], ...plan },
    [SESSION]: { date: "2099-01-10", studentIds: [X] },
    ...Object.fromEntries(Object.entries(students).map(([id, data]) => [`${STUDENTS}/${id}`, {
      name: `Name-${id}`, enrollStatus: "active", groupIds: [], ...data,
    }])),
    ...extra,
  });
  harness.current = fake;
  return fake;
}

const setupShape = (who, shape, options = {}) => setup({ students: SHAPES[shape].make(ownerFields(who)), ...options });

const call = (name, uid, data = {}) => fn[name]({ auth: { uid, token: {} }, data: { teamId: "t1", planId: "p1", ...data } });
const codeOf = (promise) => promise.then(() => "OK", (error) => error.message);
const writesUnder = (fake, prefix) => fake.state.writes.filter((w) => w.path.startsWith(prefix));

describe("歸屬判斷：getEduStudentAttendanceOverview", () => {
  test.each(CASES)("%s／%s", async (who, shape) => {
    setupShape(who, shape);
    const expected = who === "幹部" || ownsUniquely(who, shape) ? "OK" : "STUDENT_FORBIDDEN";
    expect(await codeOf(call("getEduStudentAttendanceOverview", ACTORS[who], { studentId: X }))).toBe(expected);
  });

  test("完全找不到仍是 STUDENT_NOT_FOUND", async () => {
    setup({ students: {} });
    expect(await codeOf(call("getEduStudentAttendanceOverview", "u-self", { studentId: X }))).toBe("STUDENT_NOT_FOUND");
  });

  test.each([["u-self", "STUDENT_FORBIDDEN"], ["u-coach", "OK"]])("學員的每個代號都要只對到自己：%s", async (uid, expected) => {
    setup({ students: { "doc-9": { id: X, selfUid: "u-self" }, "a-doc": { id: "doc-9", ...OTHER } } });
    expect(await codeOf(call("getEduStudentAttendanceOverview", uid, { studentId: X }))).toBe(expected);
  });

  test("幹部遇到兩份時沿用文件順序第一份", async () => {
    setup({ students: { "a-doc": { id: X, name: "First" }, [X]: { id: X, name: "Second" } } });
    const result = await call("getEduStudentAttendanceOverview", "u-coach", { studentId: X });
    expect(result.student.name).toBe("First");
  });
});

describe.each(["saveEduCourseSelfLeave", "saveEduCourseSelfAttendance"])("歸屬判斷：%s", (name) => {
  test.each(CASES)("%s／%s", async (who, shape) => {
    const fake = setupShape(who, shape);
    const expected = ownsUniquely(who, shape) ? "OK" : "STUDENT_FORBIDDEN";
    expect(await codeOf(call(name, ACTORS[who], { sessionId: "s1", studentId: X }))).toBe(expected);
    expect(writesUnder(fake, "eduAttendance/")).toHaveLength(expected === "OK" ? 1 : 0);
  });
});

describe("歸屬判斷：listEduCourseEnrollments 與摘要", () => {
  const enrollments = {
    [`${PLAN}/enrollments/e1`]: { studentId: X, status: "approved" },
  };

  test.each(CASES)("%s／%s", async (who, shape) => {
    setupShape(who, shape, { extra: enrollments });
    const result = await call("listEduCourseEnrollments", ACTORS[who]);
    const visible = who === "幹部" || ownsUniquely(who, shape);
    expect(result.enrollments.map((item) => item.studentId)).toEqual(visible ? [X] : []);
    expect(result.summary.viewerStudentIds).toEqual(ownsUniquely(who, shape) ? [X] : []);
    expect(result.summary.viewerStatuses).toEqual(ownsUniquely(who, shape) ? { [X]: "approved" } : {});
    expect(result.summary.approvedCount).toBe(1);

    const list = await call("listEduCourseEnrollmentSummaries", ACTORS[who], { planIds: ["p1"] });
    expect(list.summaries.p1.viewerStudentIds).toEqual(result.summary.viewerStudentIds);
    expect(list.summaries.p1.viewerStatuses).toEqual(result.summary.viewerStatuses);
    expect(list.summaries.p1.approvedCount).toBe(1);
  });

  test("報名文件自己的 selfUid／parentUid 是呼叫者時照樣看得到", async () => {
    setup({
      students: SHAPES["兩份（別人是文件代號，自己排前）"].make({ selfUid: "u-self" }),
      extra: {
        [`${PLAN}/enrollments/e1`]: { studentId: X, status: "pending", selfUid: "u-self" },
        [`${PLAN}/enrollments/e2`]: { studentId: X, status: "pending", parentUid: "u-self" },
        [`${PLAN}/enrollments/e3`]: { studentId: X, status: "pending", selfUid: "u-other" },
      },
    });
    const result = await call("listEduCourseEnrollments", "u-self");
    expect(result.enrollments.map((item) => item.id)).toEqual(["e1", "e2"]);
  });

  test("報名沒有學員代號時不對應任何學員", async () => {
    setup({
      students: { "doc-9": { id: 7, selfUid: "u-self" } },
      extra: { [`${PLAN}/enrollments/e1`]: { status: "pending" } },
    });
    expect((await call("listEduCourseEnrollments", "u-self")).enrollments).toEqual([]);
  });

  test("群組自動核准只標在唯一對到的學員", async () => {
    setup({
      plan: { groupId: "g1" },
      students: {
        "a-doc": { id: "dup", selfUid: "u-self", groupIds: ["g1"] },
        "b-doc": { id: "dup", selfUid: "u-other", groupIds: ["g1"] },
        "c-doc": { id: "solo", selfUid: "u-self", groupIds: ["g1"] },
      },
    });
    const { summary } = await call("listEduCourseEnrollments", "u-self");
    expect(summary.viewerStudentIds).toEqual(["solo"]);
    expect(summary.viewerStatuses).toEqual({ solo: "approved" });
    expect(summary.approvedCount).toBe(2);
  });
});

describe("歸屬判斷：cancelCourseEnrollment", () => {
  const extra = { [`${PLAN}/enrollments/e1`]: { studentId: X, status: "pending" } };

  test.each(CASES)("%s／%s", async (who, shape) => {
    const fake = setupShape(who, shape, { extra });
    const expected = ownsUniquely(who, shape) ? "OK" : "STUDENT_FORBIDDEN";
    expect(await codeOf(call("cancelCourseEnrollment", ACTORS[who], { studentIds: [X] }))).toBe(expected);
    expect(fake.get(`${PLAN}/enrollments/e1`).status).toBe(expected === "OK" ? "cancelled" : "pending");
  });

  test("找不到的代號照舊跳過", async () => {
    setup({ students: { mine: { id: "mine", selfUid: "u-self" } }, extra: {
      [`${PLAN}/enrollments/e1`]: { studentId: "mine", status: "pending" },
    } });
    const result = await call("cancelCourseEnrollment", "u-self", { studentIds: ["nobody", "mine"] });
    expect(result.skippedStudentIds).toEqual([{ studentId: "nobody", code: "STUDENT_NOT_FOUND" }]);
    expect(result.cancelledStudentIds).toEqual(["mine"]);
  });
});

describe("歸屬判斷：registerForEduCoursePlan", () => {
  test.each(CASES)("%s／%s", async (who, shape) => {
    const fake = setupShape(who, shape);
    // 幹部不受限；代號在 id 欄位時由 id 欄位對到
    const expected = who === "幹部" || ownsUniquely(who, shape) ? "OK" : "STUDENT_FORBIDDEN";
    expect(await codeOf(call("registerForEduCoursePlan", ACTORS[who], { studentIds: [X] }))).toBe(expected);
    expect(writesUnder(fake, `${PLAN}/enrollments/`)).toHaveLength(expected === "OK" ? 1 : 0);
  });

  test("幹部遇到兩份時沿用原挑法，歸屬欄位照抄", async () => {
    setup({ students: { "a-doc": { id: X, selfUid: "u-first" }, "z-doc": { id: X, selfUid: "u-last" } } });
    const result = await call("registerForEduCoursePlan", "u-coach", { studentIds: [X] });
    expect(result.enrollments[0].selfUid).toBe("u-last");
  });

  test("只剔除對到兩份的代號，名額計算不變", async () => {
    const students = {
      "a-doc": { id: "dup", selfUid: "u-self", groupIds: ["g1"] },
      "b-doc": { id: "dup", selfUid: "u-self", groupIds: ["g1"] },
      mine: { id: "mine", selfUid: "u-self" },
    };
    setup({ students, plan: { groupId: "g1", maxCapacity: 3 } });
    const result = await call("registerForEduCoursePlan", "u-self", { studentIds: ["dup", "mine"] });
    expect(result.rejectedStudentIds).toEqual([{ studentId: "dup", code: "STUDENT_FORBIDDEN" }]);
    expect(result.enrollments.map((item) => item.studentId)).toEqual(["mine"]);
    // 群組自動核准的 dup 仍計 1 個名額
    expect(result.approvedCount).toBe(1);

    setup({ students, plan: { groupId: "g1", maxCapacity: 1 } });
    expect(await codeOf(call("registerForEduCoursePlan", "u-self", { studentIds: ["mine"] }))).toBe("COURSE_FULL");
  });
});

describe("歸屬判斷：取消課程連動的活動報名", () => {
  const regSeed = (docId) => ({
    [EVENT]: {
      id: "ce_course_1", title: "課", date: "2099/01/10 10:00~11:00", max: 10, status: "open",
      courseLinked: true, courseLinkSource: "eduCourseLesson", courseLinkId: LINK_ID,
      courseTeamId: "t1", coursePlanId: "p1", courseSessionId: "s1",
    },
    [`${PLAN}/sessionEventLinks/s1`]: { eventId: "ce_course_1", courseLinkId: LINK_ID },
    [`${EVENT}/registrations/r1`]: {
      id: "r1", userId: "u-someone", userName: "s", status: "confirmed", source: "eduCourseLesson",
      courseLinkId: LINK_ID, courseTeamId: "t1", coursePlanId: "p1", courseSessionId: "s1",
      courseStudentId: X, ...(docId ? { courseStudentDocId: docId } : {}),
    },
    "users/u-super": { uid: "u-super", role: "super_admin" },
  });
  const cancel = (uid, reason) => fn.cancelRegistration({
    auth: { uid, token: {} },
    data: { eventId: "ce_course_1", registrationIds: ["r1"], reason },
  });
  const studentReads = (fake) => fake.state.readLog
    .filter((entry) => (entry.path || entry.query || "").startsWith(STUDENTS))
    .map((entry) => entry.path || `${entry.query}?${entry.filters.map((f) => f.value).join()}#${entry.limit}`);
  const leaveDocs = (fake) => writesUnder(fake, "eduAttendance/").map((w) => fake.get(w.path));

  test.each(CASES)("user_cancel %s／%s", async (who, shape) => {
    const fake = setupShape(who, shape, { extra: regSeed() });
    const expected = ownsUniquely(who, shape) ? "OK" : "PERMISSION_DENIED";
    expect(await codeOf(cancel(ACTORS[who], "user_cancel"))).toBe(expected);
    expect(fake.get(`${EVENT}/registrations/r1`).status).toBe(expected === "OK" ? "cancelled" : "confirmed");
    if (expected === "OK") expect(leaveDocs(fake)).toEqual([expect.objectContaining({ kind: "leave", ...ownerFields(who) })]);
    else expect(fake.txWrites()).toEqual([]);
  });

  test.each(Object.keys(SHAPES))("報名帶文件代號：%s", async (shape) => {
    const students = SHAPES[shape].make({ selfUid: "u-self" });
    const mineDoc = Object.keys(students).find((id) => students[id].selfUid === "u-self");
    setup({ students, extra: regSeed(mineDoc) });
    expect(await codeOf(cancel("u-self", "user_cancel")))
      .toBe(SHAPES[shape].unique ? "OK" : "PERMISSION_DENIED");
  });

  test("報名帶的文件代號指向另一份學員時視同不屬於呼叫者", async () => {
    setup({
      students: {
        "other-doc": { id: "other", selfUid: "u-self" },
        "real-doc": { id: X, selfUid: "u-other" },
      },
      extra: regSeed("other-doc"),
    });
    expect(await codeOf(cancel("u-self", "user_cancel"))).toBe("PERMISSION_DENIED");
  });

  test("呼叫者擁有代號對到的學員，但報名帶的是另一份文件：不放行", async () => {
    setup({
      students: {
        "other-doc": { id: "other", selfUid: "u-other" },
        "real-doc": { id: X, selfUid: "u-self" },
      },
      extra: regSeed("other-doc"),
    });
    expect(await codeOf(cancel("u-self", "user_cancel"))).toBe("PERMISSION_DENIED");
  });

  test("歸屬以實際文件為準，不採文件內自帶的 _docId", async () => {
    setup({
      students: {
        "mine-doc": { id: "mine", selfUid: "u-self", _docId: "real-doc" },
        "real-doc": { id: X, selfUid: "u-other" },
      },
      extra: regSeed("mine-doc"),
    });
    expect(await codeOf(cancel("u-self", "user_cancel"))).toBe("PERMISSION_DENIED");
  });

  test("代號含斜線的舊資料：本人仍可取消", async () => {
    const seed = regSeed("doc-slash");
    seed[`${EVENT}/registrations/r1`].courseStudentId = "old/7";
    const fake = setup({ students: { "doc-slash": { id: "old/7", selfUid: "u-self" } }, extra: seed });
    expect(await codeOf(cancel("u-self", "user_cancel"))).toBe("OK");
    // 含斜線的代號不可拿去當文件路徑（正式 SDK 會丟錯）
    expect(studentReads(fake)).toEqual([`${STUDENTS}/doc-slash`, `${STUDENTS}?old/7#2`]);
  });

  test("user_cancel 一般情形只多一次欄位查詢", async () => {
    const fake = setup({ students: { [X]: { id: X, selfUid: "u-self" } }, extra: regSeed() });
    await cancel("u-self", "user_cancel");
    expect(studentReads(fake)).toEqual([`${STUDENTS}/${X}`, `${STUDENTS}?${X}#2`]);
  });

  test.each(Object.keys(SHAPES))("manager_remove 不做唯一核對（%s）", async (shape) => {
    const students = SHAPES[shape].make({ selfUid: "u-self" });
    const fake = setup({ students, extra: regSeed() });
    expect(await codeOf(cancel("u-super", "manager_remove"))).toBe("OK");
    expect(studentReads(fake)).toEqual(students[X]
      ? [`${STUDENTS}/${X}`]
      : [`${STUDENTS}/${X}`, `${STUDENTS}?${X}#1`]);
    // 挑法同改前：文件代號優先，否則欄位查詢第一筆
    const picked = students[X] || students[Object.keys(students).sort()[0]];
    expect(leaveDocs(fake)).toEqual([expect.objectContaining({ selfUid: picked.selfUid })]);
  });
});
