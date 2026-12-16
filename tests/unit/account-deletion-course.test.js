"use strict";

// 3a 課程卡第 2 步：課程三列純函式（顧問 §3.1819）
const {
  COURSE_KIND,
  COURSE_PATCH_STATUS,
  HOLDER,
  attendanceDateKey,
  buildCourseDocPatch,
  classifyHolder,
} = require("../../functions/account-deletion-course");
const { DELETED_USER_DISPLAY_NAME: P } = require("../../functions/account-deletion-deidentify");

const UID = "U_course_me";
const OTHER = "U_course_other";
const ANON = "anon_0123456789abcdef0123456789abcdef";
const NOW = Date.UTC(2026, 11, 15, 2, 0, 0); // 台北 2026-12-15 10:00
const VALUES = Object.freeze({ serverTimestamp: "ST", cancelledAt: "CANCELLED_AT", removedAtIso: "2026-12-15T02:00:00.000Z" });

function build(kind, data, extra = {}) {
  return buildCourseDocPatch({ kind, data, uid: UID, anon: ANON, nowMs: NOW, values: VALUES, ...extra });
}

describe("classifyHolder（§3.1819 第 4 點）", () => {
  test("本人是 selfUid → 整份；本人是 parentUid 且 selfUid 空／已匿名 → 整份；selfUid 是別人 → 要確認", () => {
    expect(classifyHolder({ selfUid: UID, parentUid: OTHER }, UID).holder).toBe(HOLDER.FULL);
    expect(classifyHolder({ selfUid: null, parentUid: UID }, UID).holder).toBe(HOLDER.FULL);
    expect(classifyHolder({ selfUid: "", parentUid: UID }, UID).holder).toBe(HOLDER.FULL);
    expect(classifyHolder({ parentUid: UID }, UID).holder).toBe(HOLDER.FULL);
    expect(classifyHolder({ selfUid: "anon_x", parentUid: UID }, UID).holder).toBe(HOLDER.FULL);
    expect(classifyHolder({ selfUid: OTHER, parentUid: UID }, UID)).toEqual({ holder: HOLDER.CHECK_SELF, selfUid: OTHER });
    expect(classifyHolder({ selfUid: OTHER, parentUid: null }, UID).holder).toBe(HOLDER.NONE);
  });
});

describe("課程報名", () => {
  const plan = (endDate) => ({ exists: true, data: endDate === undefined ? {} : { endDate } });

  test("進行中＋審核中：照本人撤回申請寫入（status／cancelledAt／cancelledByUid／updatedAt），課程文件 occupancyTouchedAt", () => {
    const r = build(COURSE_KIND.ENROLLMENT, { selfUid: null, parentUid: UID, studentName: "小明", status: "pending", createdByUid: UID }, { plan: plan("2027-01-31") });
    expect(r.status).toBe(COURSE_PATCH_STATUS.READY);
    expect(r.patch).toEqual({
      parentUid: ANON,
      studentName: P,
      status: "cancelled",
      cancelledAt: "CANCELLED_AT",
      cancelledByUid: ANON,
      updatedAt: "ST",
    });
    expect(r.planPatch).toEqual({ occupancyTouchedAt: "ST", updatedAt: "ST" });
  });

  test("進行中＋已通過：照教練移除寫入（status／removedAt／removedByUid／removedByName／previousStatus／updatedAt）", () => {
    const r = build(COURSE_KIND.ENROLLMENT, { selfUid: UID, parentUid: null, studentName: "大明", status: "approved" }, { plan: plan() });
    expect(r.patch).toEqual({
      selfUid: ANON,
      studentName: P,
      status: "removed",
      removedAt: VALUES.removedAtIso,
      removedByUid: ANON,
      removedByName: P,
      previousStatus: "approved",
      updatedAt: "ST",
    });
    expect(r.planPatch).toEqual({ occupancyTouchedAt: "ST", updatedAt: "ST" });
  });

  test("沒有 endDate 算進行中；endDate 早於今天（台北）算已結束，只換身分欄位", () => {
    const data = { selfUid: UID, studentName: "大明", status: "approved" };
    expect(build(COURSE_KIND.ENROLLMENT, data, { plan: plan() }).patch.status).toBe("removed");
    expect(build(COURSE_KIND.ENROLLMENT, data, { plan: plan("2026-12-15") }).patch.status).toBe("removed");
    const ended = build(COURSE_KIND.ENROLLMENT, data, { plan: plan("2026-12-14") });
    expect(ended.patch).toEqual({ selfUid: ANON, studentName: P });
    expect(ended.planPatch).toBeNull();
  });

  test("課程文件不存在：只換身分欄位，不寫課程文件", () => {
    const r = build(COURSE_KIND.ENROLLMENT, { selfUid: UID, studentName: "大明", status: "approved" }, { plan: { exists: false } });
    expect(r.patch).toEqual({ selfUid: ANON, studentName: P });
    expect(r.planPatch).toBeNull();
  });

  test("已取消／已移除／被拒：狀態不動；cancelledByUid 是本人一起換", () => {
    for (const status of ["cancelled", "removed", "rejected"]) {
      const r = build(COURSE_KIND.ENROLLMENT, { parentUid: UID, studentName: "小明", status, cancelledByUid: UID }, { plan: plan() });
      expect(r.patch).toEqual({ parentUid: ANON, studentName: P, cancelledByUid: ANON });
      expect(r.planPatch).toBeNull();
    }
  });

  test("本人只是家長、學員本人另有有效帳號：只換 parentUid（與 cancelledByUid），不退出、不改名", () => {
    const data = { selfUid: OTHER, parentUid: UID, studentName: "小明", status: "approved", cancelledByUid: UID };
    const r = build(COURSE_KIND.ENROLLMENT, data, { selfAccountValid: true, plan: plan() });
    expect(r.patch).toEqual({ parentUid: ANON, cancelledByUid: ANON });
    expect(r.planPatch).toBeNull();
    const unverified = build(COURSE_KIND.ENROLLMENT, data, { selfAccountValid: false, plan: plan() });
    expect(unverified).toMatchObject({ status: COURSE_PATCH_STATUS.MANUAL, reason: "course_student_self_unverified" });
  });

  test("整份處理時報名層 coachNotes 一併清成 ''；已是空字串或沒有此欄不寫；只換家長時不動（§3.1822 第 2 項）", () => {
    const withNotes = build(COURSE_KIND.ENROLLMENT, { selfUid: UID, studentName: "大明", status: "approved", coachNotes: "膝蓋舊傷" }, { plan: plan("2026-12-01") });
    expect(withNotes.patch).toEqual({ selfUid: ANON, studentName: P, coachNotes: "" });
    const ongoing = build(COURSE_KIND.ENROLLMENT, { parentUid: UID, studentName: "小明", status: "pending", coachNotes: "怕水" }, { plan: plan() });
    expect(ongoing.patch.coachNotes).toBe("");
    expect(ongoing.patch.status).toBe("cancelled");
    expect(build(COURSE_KIND.ENROLLMENT, { selfUid: UID, studentName: "大明", status: "cancelled", coachNotes: "" }, { plan: plan() }).patch)
      .toEqual({ selfUid: ANON, studentName: P });
    expect(build(COURSE_KIND.ENROLLMENT, { selfUid: UID, studentName: "大明", status: "cancelled" }, { plan: plan() }).patch)
      .toEqual({ selfUid: ANON, studentName: P });
    const parentOnly = build(COURSE_KIND.ENROLLMENT, { selfUid: OTHER, parentUid: UID, studentName: "小明", status: "approved", coachNotes: "x" }, { selfAccountValid: true, plan: plan() });
    expect(parentOnly.patch).toEqual({ parentUid: ANON });
  });

  test("本人是學員、家長是別的帳號：家長欄原樣保留", () => {
    const r = build(COURSE_KIND.ENROLLMENT, { selfUid: UID, parentUid: OTHER, studentName: "大明", status: "cancelled" }, { plan: plan() });
    expect(r.patch).toEqual({ selfUid: ANON, studentName: P });
  });
});

describe("學員文件", () => {
  test("整份處理：名字、身分欄位、生日、性別、教練備註、位置標籤、enrollStatus inactive（附 updatedAt）；id、分組、入學日保留", () => {
    const r = build(COURSE_KIND.STUDENT, {
      id: "stu_1", name: "小明", birthday: "2015-01-01", gender: "male", parentUid: UID, selfUid: null,
      groupIds: ["g1"], groupNames: ["A 組"], coachNotes: "怕水", positionTags: ["前鋒"], enrollStatus: "active", enrolledAt: "2026-09-01",
    });
    expect(r.patch).toEqual({
      parentUid: ANON, name: P, birthday: null, gender: "", coachNotes: "", positionTags: [], enrollStatus: "inactive", updatedAt: "ST",
    });
  });

  test("已是 inactive：不再寫 enrollStatus／updatedAt；不存在的欄位不新增", () => {
    const r = build(COURSE_KIND.STUDENT, { name: "大明", selfUid: UID, enrollStatus: "inactive" });
    expect(r.patch).toEqual({ selfUid: ANON, name: P });
  });

  test("本人只是家長、學員本人另有有效帳號：只換 parentUid", () => {
    const r = build(COURSE_KIND.STUDENT, { name: "小華", selfUid: OTHER, parentUid: UID, enrollStatus: "active", coachNotes: "x" }, { selfAccountValid: true });
    expect(r.patch).toEqual({ parentUid: ANON });
  });
});

describe("出缺席紀錄", () => {
  test("今天以後、active 的請假／預報改 removed（附 updatedAt）；今天與過去只換身分欄位", () => {
    const base = { parentUid: UID, selfUid: null, studentName: "小明", status: "active", checkedInByUid: "U_coach" };
    expect(build(COURSE_KIND.ATTENDANCE, { ...base, kind: "leave", date: "2026-12-16" }).patch)
      .toEqual({ parentUid: ANON, studentName: P, status: "removed", updatedAt: "ST" });
    expect(build(COURSE_KIND.ATTENDANCE, { ...base, kind: "registered", date: "2027/1/3" }).patch.status).toBe("removed");
    expect(build(COURSE_KIND.ATTENDANCE, { ...base, kind: "leave", date: "2026-12-15" }).patch)
      .toEqual({ parentUid: ANON, studentName: P });
    expect(build(COURSE_KIND.ATTENDANCE, { ...base, kind: "leave", date: "2026-11-08" }).patch)
      .toEqual({ parentUid: ANON, studentName: P });
  });

  test("簽到、已撤銷、日期無法辨識：只換身分欄位；checkedInByUid 不在本列", () => {
    const base = { selfUid: UID, studentName: "大明", checkedInByUid: UID };
    expect(build(COURSE_KIND.ATTENDANCE, { ...base, date: "2027-01-10", status: "active" }).patch).toEqual({ selfUid: ANON, studentName: P });
    expect(build(COURSE_KIND.ATTENDANCE, { ...base, kind: "leave", date: "2027-01-10", status: "removed" }).patch).toEqual({ selfUid: ANON, studentName: P });
    expect(build(COURSE_KIND.ATTENDANCE, { ...base, kind: "leave", date: "下週", status: "active" }).patch).toEqual({ selfUid: ANON, studentName: P });
  });

  test("台北日界：UTC 12-15 16:30 已是台北 12-16，當天請假不算以後", () => {
    const r = buildCourseDocPatch({
      kind: COURSE_KIND.ATTENDANCE,
      data: { selfUid: UID, kind: "leave", date: "2026-12-16", status: "active" },
      uid: UID, anon: ANON, nowMs: Date.UTC(2026, 11, 15, 16, 30), values: VALUES,
    });
    expect(r.patch).toEqual({ selfUid: ANON });
  });

  test("attendanceDateKey 比照 normalizeEduDateKey 字串分支", () => {
    expect(attendanceDateKey("2026/1/5")).toBe("2026-01-05");
    expect(attendanceDateKey("2026-12-05 10:00")).toBe("2026-12-05");
    expect(attendanceDateKey("")).toBe("");
    expect(attendanceDateKey(null)).toBe("");
    expect(attendanceDateKey({ toDate: () => new Date(Date.UTC(2026, 11, 15, 17)) })).toBe("2026-12-16");
  });
});

// §3.1822 第 1 項：位置表 main.teams.enrollments.self 只靠 selfUid／parentUid 查詢，cancelledByUid 不另開列、不另建索引。
// 前提「cancelledByUid＝本人 ⇒ 該份報名 selfUid 或 parentUid 也是本人」以現有寫入端釘住：
// 唯一寫 cancelledByUid 的課程流程（cancelCourseEnrollment）先過 isStudentOwnedByUid 才寫；報名建立時 selfUid／parentUid 由學員文件複製。
describe("前提：課程報名 cancelledByUid 只會是學員本人或家長（§3.1822 第 1 項）", () => {
  const fs = require("fs");
  const path = require("path");
  const { isStudentOwnedByUid, buildCourseEnrollmentPayload } = require("../../functions/edu-course-enrollment-core");
  const indexSource = fs.readFileSync(path.join(__dirname, "../../functions/index.js"), "utf8");

  function callableSource(name) {
    const start = indexSource.indexOf(`exports.${name} = onCall(`);
    expect(start).toBeGreaterThanOrEqual(0);
    const end = indexSource.indexOf("\nexports.", start + 1);
    return indexSource.slice(start, end === -1 ? undefined : end);
  }

  test("cancelCourseEnrollment：先核 isStudentOwnedByUid(student, callerUid)，通過才寫 cancelledByUid: callerUid", () => {
    const source = callableSource("cancelCourseEnrollment");
    const guard = source.indexOf("if (!isStudentOwnedByUid(student, callerUid))");
    const throwForbidden = source.indexOf('createEduCourseHttpsError("STUDENT_FORBIDDEN"', guard);
    const write = source.indexOf("cancelledByUid: callerUid");
    expect(guard).toBeGreaterThan(0);
    expect(throwForbidden).toBeGreaterThan(guard);
    expect(write).toBeGreaterThan(throwForbidden);
    expect(source.split("cancelledByUid").length - 1).toBe(1);
  });

  test("Functions 與 A 前端寫 cancelledByUid 的地方只有兩處：課程 cancelCourseEnrollment、賽事報名審核（tournaments applications，非本列）", () => {
    const writers = indexSource.split("\n").filter((line) => /cancelledByUid\s*(:|=(?!=))/.test(line));
    expect(writers).toHaveLength(2);
    const tournamentStart = indexSource.indexOf("tournamentRef.collection(\"applications\")");
    expect(tournamentStart).toBeGreaterThan(0);
    const courseCallable = callableSource("cancelCourseEnrollment");
    expect(courseCallable).toContain("cancelledByUid: callerUid");
    const otherFiles = [];
    const walk = (dir) => {
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        if (fs.statSync(full).isDirectory()) {
          if (name !== "node_modules") walk(full);
        } else if (name.endsWith(".js") && full !== path.join(__dirname, "../../functions/index.js")) {
          if (/cancelledByUid\s*(:|=(?!=))/.test(fs.readFileSync(full, "utf8"))) otherFiles.push(path.relative(path.join(__dirname, "../.."), full).replace(/\\/g, "/"));
        }
      }
    };
    walk(path.join(__dirname, "../../functions"));
    walk(path.join(__dirname, "../../js"));
    // 刪除帳號本身寫的是匿名值，不是 callerUid
    expect(otherFiles).toEqual(["functions/account-deletion-course.js"]);
  });

  test("isStudentOwnedByUid：只有 selfUid 或 parentUid 等於本人才通過", () => {
    expect(isStudentOwnedByUid({ selfUid: UID, parentUid: OTHER }, UID)).toBe(true);
    expect(isStudentOwnedByUid({ selfUid: OTHER, parentUid: UID }, UID)).toBe(true);
    expect(isStudentOwnedByUid({ selfUid: OTHER, parentUid: "U_x" }, UID)).toBe(false);
    expect(isStudentOwnedByUid({ createdByUid: UID }, UID)).toBe(false);
  });

  test("報名建立時 selfUid／parentUid 由學員文件複製，所以本人取消的報名必被 selfUid 或 parentUid 查詢找到", () => {
    const payload = buildCourseEnrollmentPayload({ id: "e1", student: { id: "stu_1", name: "小明", selfUid: null, parentUid: UID }, callerUid: UID, nowIso: "2026-12-15T00:00:00.000Z" });
    expect(payload.parentUid).toBe(UID);
    expect(payload.selfUid).toBeNull();
    // 由此推得：cancelledByUid＝本人 → 取消當下學員 selfUid／parentUid 有本人 → 與報名上的 selfUid／parentUid 一致（學員事後被改家長才會例外，見位置表 note）
    const r = build(COURSE_KIND.ENROLLMENT, { ...payload, status: "cancelled", cancelledByUid: UID }, { plan: { exists: true, data: {} } });
    expect(r.patch.parentUid).toBe(ANON);
    expect(r.patch.cancelledByUid).toBe(ANON);
  });
});

describe("輸入", () => {
  test("不是本人 → NOOP；參數不合法丟 TypeError", () => {
    expect(build(COURSE_KIND.STUDENT, { selfUid: OTHER, parentUid: "U_x" }).status).toBe(COURSE_PATCH_STATUS.NOOP);
    expect(() => build("other", {})).toThrow(TypeError);
    expect(() => buildCourseDocPatch({ kind: COURSE_KIND.STUDENT, data: {}, uid: "a/b", anon: ANON, nowMs: NOW })).toThrow(TypeError);
    expect(() => buildCourseDocPatch({ kind: COURSE_KIND.STUDENT, data: {}, uid: UID, anon: "x", nowMs: NOW })).toThrow(TypeError);
    expect(() => buildCourseDocPatch({ kind: COURSE_KIND.STUDENT, data: {}, uid: UID, anon: ANON, nowMs: NaN })).toThrow(TypeError);
  });

  test("不修改傳入的 data", () => {
    const data = Object.freeze({ selfUid: UID, name: "大明", positionTags: Object.freeze(["x"]), enrollStatus: "active" });
    expect(() => build(COURSE_KIND.STUDENT, data)).not.toThrow();
  });
});
