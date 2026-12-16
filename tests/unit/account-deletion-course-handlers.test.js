"use strict";

// 3a 課程卡第 2 步：課程三列處理函式（顧問 §3.1819；寫入邊界比照 §3.1806）
const crypto = require("crypto");
const { createFakeFirestore, FieldValue, FieldPath } = require("./account-deletion-fake-db");
const { DELETED_USER_DISPLAY_NAME: P } = require("../../functions/account-deletion-deidentify");
const { deriveAnonymousId } = require("../../functions/account-deletion-plan");
const { recordAnonIndex, createRefLocationHandler } = require("../../functions/account-deletion-ref-handlers");
const { loadLocationTable } = require("../../functions/account-deletion-locations");
const {
  COURSE_LOCATIONS,
  canHandleCourse,
  createCourseLocationHandler,
  isCourseDocPath,
  isCourseWriteInScope,
} = require("../../functions/account-deletion-course-handlers");

const hashFn = (value) => crypto.createHash("sha256").update(String(value), "utf8").digest("hex");
const SEED = "seed_TEST_course_0000000000000000001";
const UID = "U_course_delete_me";
const OTHER = "U_course_other_parent";
const KID = "U_course_kid_account";
const NOW = Date.UTC(2026, 11, 15, 2, 0, 0); // 台北 2026-12-15
const Timestamp = Object.freeze({ fromMillis: (ms) => ({ __ts: ms }) });
const LOCS = ["main.edu-attendance.self", "main.teams.enrollments.self", "main.teams.students"];

function makeHandler(db) {
  return createCourseLocationHandler({ db, FieldValue, FieldPath, Timestamp, now: () => NOW, hashFn });
}

function ctx(locationId, scanCursor = null, limits = { maxReads: 300, maxWrites: 400 }) {
  return { uid: UID, caseId: "case_course_1", seed: SEED, step: "deidentify", locationId, entry: null, scanCursor, limits, deadlineMs: NOW + 120000 };
}

async function runUntilDone(handle, locationId, { maxRounds = 20, limits } = {}) {
  const rounds = [];
  let scanCursor = null;
  for (let i = 0; i < maxRounds; i += 1) {
    const result = await handle(ctx(locationId, scanCursor, limits));
    rounds.push(result);
    if (result.done) return rounds;
    scanCursor = result.scanCursor;
  }
  throw new Error("not done");
}

async function runAll(db) {
  const handle = makeHandler(db);
  for (const loc of LOCS) await runUntilDone(handle, loc);
}

function anonFor(locationId, path) {
  return deriveAnonymousId({ seed: SEED, locationId, index: recordAnonIndex(SEED, path, hashFn), hashFn });
}

const T = "teams/teamDoc1";

// 三種「誰的個資」＋進行中／已結束課程
function scene() {
  return {
    [T]: { id: "team1", name: "俱樂部" },
    ["users/" + KID]: { uid: KID, name: "孩子自己的帳號" },
    [`${T}/coursePlans/pOngoing`]: { name: "進行中", endDate: "2027-01-31", maxCapacity: 10 },
    [`${T}/coursePlans/pNoEnd`]: { name: "沒有結束日" },
    [`${T}/coursePlans/pEnded`]: { name: "已結束", endDate: "2026-11-30" },
    // 案 1：本人是 selfUid，家長是別的有效帳號
    [`${T}/students/stu_self`]: {
      id: "stu_self", name: "大明", birthday: "1990-01-01", gender: "male", selfUid: UID, parentUid: OTHER,
      groupIds: ["g1"], groupNames: ["A 組"], coachNotes: "膝蓋舊傷", positionTags: ["前鋒"], enrollStatus: "active", enrolledAt: "2026-09-01",
    },
    // 案 2：本人只是 parentUid，selfUid 是另一個仍有效的帳號
    [`${T}/students/stu_kid_own`]: {
      id: "stu_kid_own", name: "小華", birthday: "2012-02-02", gender: "female", selfUid: KID, parentUid: UID,
      groupIds: [], groupNames: [], coachNotes: "", positionTags: [], enrollStatus: "active", enrolledAt: "2026-09-01",
    },
    // 案 3：本人是 parentUid，selfUid 空
    [`${T}/students/stu_child`]: {
      id: "stu_child", name: "小明", birthday: "2015-03-03", gender: "male", selfUid: null, parentUid: UID,
      groupIds: ["g1"], groupNames: ["A 組"], coachNotes: "怕水", positionTags: ["後衛"], enrollStatus: "active", enrolledAt: "2026-09-01",
    },
    [`${T}/students/stu_stranger`]: { id: "stu_stranger", name: "別人", selfUid: null, parentUid: OTHER, enrollStatus: "active" },
    // 報名
    [`${T}/coursePlans/pOngoing/enrollments/e_self_appr`]: { id: "e_self_appr", studentId: "stu_self", studentName: "大明", selfUid: UID, parentUid: OTHER, status: "approved", createdByUid: UID, reviewerUid: "U_coach", reviewerName: "教練" },
    [`${T}/coursePlans/pOngoing/enrollments/e_child_pend`]: { id: "e_child_pend", studentId: "stu_child", studentName: "小明", selfUid: null, parentUid: UID, status: "pending", createdByUid: UID },
    [`${T}/coursePlans/pNoEnd/enrollments/e_child_appr`]: { id: "e_child_appr", studentId: "stu_child", studentName: "小明", selfUid: null, parentUid: UID, status: "approved", createdByUid: UID },
    [`${T}/coursePlans/pEnded/enrollments/e_child_old`]: { id: "e_child_old", studentId: "stu_child", studentName: "小明", selfUid: null, parentUid: UID, status: "approved", createdByUid: UID },
    [`${T}/coursePlans/pEnded/enrollments/e_child_cxl`]: { id: "e_child_cxl", studentId: "stu_child", studentName: "小明", selfUid: null, parentUid: UID, status: "cancelled", cancelledByUid: UID, createdByUid: UID },
    [`${T}/coursePlans/pOngoing/enrollments/e_kid_own`]: { id: "e_kid_own", studentId: "stu_kid_own", studentName: "小華", selfUid: KID, parentUid: UID, status: "approved", createdByUid: KID },
    [`${T}/coursePlans/pOngoing/enrollments/e_stranger`]: { id: "e_stranger", studentId: "stu_stranger", studentName: "別人", selfUid: null, parentUid: OTHER, status: "approved", createdByUid: OTHER },
    // 出缺席
    "eduAttendance/a_child_past": { id: "a_child_past", teamId: "team1", coursePlanId: "pOngoing", studentId: "stu_child", studentName: "小明", parentUid: UID, selfUid: null, checkedInByUid: "U_coach", date: "2026-11-01", status: "active" },
    "eduAttendance/a_child_future_leave": { id: "a_child_future_leave", teamId: "team1", coursePlanId: "pOngoing", studentId: "stu_child", studentName: "小明", parentUid: UID, selfUid: null, kind: "leave", date: "2027-01-10", status: "active" },
    "eduAttendance/a_self_future_reg": { id: "a_self_future_reg", teamId: "team1", coursePlanId: "pOngoing", studentId: "stu_self", studentName: "大明", parentUid: OTHER, selfUid: UID, kind: "registered", date: "2026-12-20", status: "active" },
    "eduAttendance/a_self_checked_by_me": { id: "a_self_checked_by_me", teamId: "team1", coursePlanId: "pOngoing", studentId: "stu_self", studentName: "大明", parentUid: OTHER, selfUid: UID, checkedInByUid: UID, date: "2026-11-02", status: "active" },
    "eduAttendance/a_kid_own_future": { id: "a_kid_own_future", teamId: "team1", coursePlanId: "pOngoing", studentId: "stu_kid_own", studentName: "小華", parentUid: UID, selfUid: KID, kind: "leave", date: "2027-01-10", status: "active" },
    "eduAttendance/a_stranger": { id: "a_stranger", teamId: "team1", studentId: "stu_stranger", studentName: "別人", parentUid: OTHER, selfUid: null, kind: "leave", date: "2027-01-10", status: "active" },
  };
}

describe("課程三列處理函式", () => {
  test("認領：只認三列、db 要是 main；路徑形狀與寫入邊界", () => {
    expect(Object.keys(COURSE_LOCATIONS).sort()).toEqual(LOCS);
    for (const id of LOCS) expect(canHandleCourse({ db: "main", id })).toBe(true);
    expect(canHandleCourse({ db: "cp", id: LOCS[0] })).toBe(false);
    expect(canHandleCourse({ db: "main", id: "main.teams.enrollments.reviewer" })).toBe(false);
    expect(canHandleCourse(null)).toBe(false);

    const enr = "teams/t/coursePlans/p/enrollments/e";
    expect(isCourseDocPath("enrollment", enr)).toBe(true);
    expect(isCourseDocPath("enrollment", "clubs/t/coursePlans/p/enrollments/e")).toBe(false);
    expect(isCourseDocPath("student", "teams/t/students/s")).toBe(true);
    expect(isCourseDocPath("student", "teams/t/students/s/x/y")).toBe(false);
    expect(isCourseDocPath("attendance", "eduAttendance/a")).toBe(true);
    expect(isCourseDocPath("attendance", "x/eduAttendance/a")).toBe(false);
    expect(isCourseDocPath("attendance", "eduAttendance/")).toBe(false);

    expect(isCourseWriteInScope({ kind: "enrollment", docPath: enr, writePath: enr, keys: ["status"] })).toBe(true);
    expect(isCourseWriteInScope({ kind: "enrollment", docPath: enr, writePath: "teams/t/coursePlans/p", keys: ["occupancyTouchedAt", "updatedAt"] })).toBe(true);
    expect(isCourseWriteInScope({ kind: "enrollment", docPath: enr, writePath: "teams/t/coursePlans/p", keys: ["occupancyTouchedAt", "name"] })).toBe(false);
    expect(isCourseWriteInScope({ kind: "enrollment", docPath: enr, writePath: "teams/t/coursePlans/p2", keys: ["updatedAt"] })).toBe(false);
    expect(isCourseWriteInScope({ kind: "enrollment", docPath: enr, writePath: "teams/t", keys: ["updatedAt"] })).toBe(false);
    expect(isCourseWriteInScope({ kind: "student", docPath: "teams/t/students/s", writePath: "teams/t", keys: ["updatedAt"] })).toBe(false);
    expect(isCourseWriteInScope({ kind: "attendance", docPath: "eduAttendance/a", writePath: "eduAttendance/b", keys: ["status"] })).toBe(false);
  });

  test("案 1：本人是 selfUid → 整份處理、退出進行中課程；家長（別的有效帳號）原樣保留", async () => {
    const db = createFakeFirestore(scene());
    await runAll(db);
    const d = db.dump();
    const stuAnon = anonFor("main.teams.students", `${T}/students/stu_self`);
    expect(d[`${T}/students/stu_self`]).toEqual({
      id: "stu_self", name: P, birthday: null, gender: "", selfUid: stuAnon, parentUid: OTHER,
      groupIds: ["g1"], groupNames: ["A 組"], coachNotes: "", positionTags: [], enrollStatus: "inactive", enrolledAt: "2026-09-01", updatedAt: 0,
    });
    const ePath = `${T}/coursePlans/pOngoing/enrollments/e_self_appr`;
    const eAnon = anonFor("main.teams.enrollments.reviewer", ePath);
    expect(d[ePath]).toEqual({
      id: "e_self_appr", studentId: "stu_self", studentName: P, selfUid: eAnon, parentUid: OTHER,
      status: "removed", removedAt: new Date(NOW).toISOString(), removedByUid: eAnon, removedByName: P, previousStatus: "approved",
      updatedAt: 0, createdByUid: UID, reviewerUid: "U_coach", reviewerName: "教練",
    });
    const aAnon = anonFor("main.edu-attendance.agent", "eduAttendance/a_self_future_reg");
    expect(d["eduAttendance/a_self_future_reg"]).toMatchObject({ selfUid: aAnon, parentUid: OTHER, studentName: P, status: "removed", updatedAt: 0, kind: "registered", date: "2026-12-20" });
    // 已過日期的簽到只換身分欄位；checkedInByUid 屬 agent 列、本卡不動
    expect(d["eduAttendance/a_self_checked_by_me"]).toEqual({
      ...scene()["eduAttendance/a_self_checked_by_me"],
      selfUid: anonFor("main.edu-attendance.agent", "eduAttendance/a_self_checked_by_me"),
      studentName: P,
    });
  });

  test("案 2：本人只是 parentUid、selfUid 是另一個有效帳號 → 只換 parentUid，不退出、不改名", async () => {
    const db = createFakeFirestore(scene());
    await runAll(db);
    const d = db.dump();
    const s0 = scene();
    expect(d[`${T}/students/stu_kid_own`]).toEqual({ ...s0[`${T}/students/stu_kid_own`], parentUid: anonFor("main.teams.students", `${T}/students/stu_kid_own`) });
    const ePath = `${T}/coursePlans/pOngoing/enrollments/e_kid_own`;
    expect(d[ePath]).toEqual({ ...s0[ePath], parentUid: anonFor("main.teams.enrollments.reviewer", ePath) });
    expect(d["eduAttendance/a_kid_own_future"]).toEqual({
      ...s0["eduAttendance/a_kid_own_future"],
      parentUid: anonFor("main.edu-attendance.agent", "eduAttendance/a_kid_own_future"),
    });
  });

  test("案 3：本人是 parentUid、selfUid 空 → 整份處理並退出：審核中撤回、已通過移除、已結束只換身分欄位", async () => {
    const db = createFakeFirestore(scene());
    await runAll(db);
    const d = db.dump();
    const s0 = scene();
    expect(d[`${T}/students/stu_child`]).toEqual({
      ...s0[`${T}/students/stu_child`], name: P, birthday: null, gender: "", coachNotes: "", positionTags: [],
      parentUid: anonFor("main.teams.students", `${T}/students/stu_child`), enrollStatus: "inactive", updatedAt: 0,
    });
    const pend = `${T}/coursePlans/pOngoing/enrollments/e_child_pend`;
    const pendAnon = anonFor("main.teams.enrollments.reviewer", pend);
    expect(d[pend]).toEqual({ ...s0[pend], studentName: P, parentUid: pendAnon, status: "cancelled", cancelledAt: { __ts: NOW }, cancelledByUid: pendAnon, updatedAt: 0 });
    const appr = `${T}/coursePlans/pNoEnd/enrollments/e_child_appr`;
    expect(d[appr]).toMatchObject({ status: "removed", previousStatus: "approved", removedByName: P, studentName: P });
    // 進行中／沒有結束日的課程文件都寫 occupancyTouchedAt；已結束課程不寫
    expect(d[`${T}/coursePlans/pOngoing`]).toEqual({ ...s0[`${T}/coursePlans/pOngoing`], occupancyTouchedAt: 0, updatedAt: 0 });
    expect(d[`${T}/coursePlans/pNoEnd`]).toEqual({ ...s0[`${T}/coursePlans/pNoEnd`], occupancyTouchedAt: 0, updatedAt: 0 });
    expect(d[`${T}/coursePlans/pEnded`]).toEqual(s0[`${T}/coursePlans/pEnded`]);
    const old = `${T}/coursePlans/pEnded/enrollments/e_child_old`;
    expect(d[old]).toEqual({ ...s0[old], studentName: P, parentUid: anonFor("main.teams.enrollments.reviewer", old) });
    const cxl = `${T}/coursePlans/pEnded/enrollments/e_child_cxl`;
    const cxlAnon = anonFor("main.teams.enrollments.reviewer", cxl);
    expect(d[cxl]).toEqual({ ...s0[cxl], studentName: P, parentUid: cxlAnon, cancelledByUid: cxlAnon });
    expect(d["eduAttendance/a_child_future_leave"]).toMatchObject({ status: "removed", studentName: P });
    expect(d["eduAttendance/a_child_past"]).toEqual({
      ...s0["eduAttendance/a_child_past"], studentName: P,
      parentUid: anonFor("main.edu-attendance.agent", "eduAttendance/a_child_past"),
    });
  });

  test("他人資料不動；dump 內不再含本人 uid（createdByUid、checkedInByUid 由 reviewer／agent 列處理後也沒有）", async () => {
    const db = createFakeFirestore(scene());
    await runAll(db);
    const table = loadLocationTable();
    const ref = createRefLocationHandler({ db, FieldValue, FieldPath, now: () => NOW, hashFn, table });
    for (const id of ["main.teams.enrollments.reviewer", "main.edu-attendance.agent"]) {
      const entry = table.entries.find((e) => e.id === id);
      const r = await ref({ uid: UID, seed: SEED, locationId: entry.id, entry, scanCursor: null, limits: { maxReads: 300, maxWrites: 400 }, deadlineMs: NOW + 120000 });
      expect(r.done).toBe(true);
    }
    const d = db.dump();
    const s0 = scene();
    for (const path of [`${T}/students/stu_stranger`, `${T}/coursePlans/pOngoing/enrollments/e_stranger`, "eduAttendance/a_stranger", "users/" + KID]) {
      expect(d[path]).toEqual(s0[path]);
    }
    expect(JSON.stringify(d)).not.toContain(UID);
  });

  test("匿名值一份文件一個：報名的 selfUid／parentUid／cancelledByUid／removedByUid 與 reviewer 列寫進同份 createdByUid 的值相同", async () => {
    const db = createFakeFirestore(scene());
    const table = loadLocationTable();
    const ref = createRefLocationHandler({ db, FieldValue, FieldPath, now: () => NOW, hashFn, table });
    const entry = table.entries.find((e) => e.id === "main.teams.enrollments.reviewer");
    // 執行器同步驟內依字母序：reviewer 先於 self
    await ref({ uid: UID, seed: SEED, locationId: entry.id, entry, scanCursor: null, limits: { maxReads: 300, maxWrites: 400 }, deadlineMs: NOW + 120000 });
    await runAll(db);
    const d = db.dump();
    const pend = d[`${T}/coursePlans/pOngoing/enrollments/e_child_pend`];
    expect(pend.createdByUid).toBe(pend.parentUid);
    expect(pend.cancelledByUid).toBe(pend.parentUid);
    const self = d[`${T}/coursePlans/pOngoing/enrollments/e_self_appr`];
    expect(self.createdByUid).toBe(self.selfUid);
    expect(self.removedByUid).toBe(self.selfUid);
    // 出缺席：本人自己簽到時 checkedInByUid（agent 列）與 selfUid 同值
    const agent = table.entries.find((e) => e.id === "main.edu-attendance.agent");
    await ref({ uid: UID, seed: SEED, locationId: agent.id, entry: agent, scanCursor: null, limits: { maxReads: 300, maxWrites: 400 }, deadlineMs: NOW + 120000 });
    const att = db.dump()["eduAttendance/a_self_checked_by_me"];
    expect(att.checkedInByUid).toBe(att.selfUid);
    // 不同文件不同值
    expect(pend.parentUid).not.toBe(d[`${T}/coursePlans/pNoEnd/enrollments/e_child_appr`].parentUid);
  });

  test("冪等：重跑每位置 1 輪、零寫入、資料不變", async () => {
    const db = createFakeFirestore(scene());
    await runAll(db);
    const before = db.dump();
    const handle = makeHandler(db);
    for (const loc of LOCS) {
      const rounds = await runUntilDone(handle, loc);
      expect(rounds).toHaveLength(1);
      expect(rounds[0].writes).toBe(0);
    }
    expect(db.dump()).toEqual(before);
  });

  test("學員本人帳號查不到（不是空、也不是匿名值）→ 轉需人工、零寫入", async () => {
    const s = scene();
    s[`${T}/students/stu_kid_own`].selfUid = "U_gone_account";
    const db = createFakeFirestore(s);
    const handle = makeHandler(db);
    const err = await handle(ctx("main.teams.students")).catch((e) => e);
    expect(err.code).toBe("course_student_self_unverified");
    expect(db.dump()[`${T}/students/stu_kid_own`]).toEqual(s[`${T}/students/stu_kid_own`]);
  });

  test("查到的文件路徑形狀不對 → course_unexpected_path、零寫入", async () => {
    const s = scene();
    s["clubs/x/students/odd"] = { selfUid: UID, name: "奇怪位置" };
    const db = createFakeFirestore(s);
    const err = await makeHandler(db)(ctx("main.teams.students")).catch((e) => e);
    expect(err.code).toBe("course_unexpected_path");
    expect(db.dump()["clubs/x/students/odd"]).toEqual(s["clubs/x/students/odd"]);
  });

  test("純函式回範圍外寫入 → course_path_out_of_scope、零寫入", async () => {
    jest.resetModules();
    jest.doMock("../../functions/account-deletion-course", () => {
      const actual = jest.requireActual("../../functions/account-deletion-course");
      return {
        ...actual,
        buildCourseDocPatch: (input) => {
          const r = actual.buildCourseDocPatch(input);
          return r.status === "ready" ? { ...r, planPatch: { occupancyTouchedAt: 1, name: "x" } } : r;
        },
      };
    });
    const { createCourseLocationHandler: create } = require("../../functions/account-deletion-course-handlers");
    const fake = require("./account-deletion-fake-db");
    const s = scene();
    const db = fake.createFakeFirestore(s);
    const handle = create({ db, FieldValue: fake.FieldValue, FieldPath: fake.FieldPath, Timestamp, now: () => NOW, hashFn });
    const err = await handle(ctx("main.teams.enrollments.self")).catch((e) => e);
    expect(err.code).toBe("course_path_out_of_scope");
    expect(db.dump()).toEqual(fake.createFakeFirestore(s).dump());
    jest.dontMock("../../functions/account-deletion-course");
    jest.resetModules();
  });

  test("上限：320 份出缺席分輪完成，每輪讀 ≤300、寫 ≤400；寫入上限小時也照停", async () => {
    const s = {};
    for (let i = 0; i < 320; i += 1) {
      const id = `a${String(i).padStart(4, "0")}`;
      s[`eduAttendance/${id}`] = { id, studentId: "stu_child", studentName: "小明", parentUid: UID, selfUid: null, date: "2026-10-01", status: "active" };
    }
    const db = createFakeFirestore(s);
    const rounds = await runUntilDone(makeHandler(db), "main.edu-attendance.self");
    expect(rounds.length).toBeGreaterThan(1);
    for (const r of rounds) {
      expect(r.reads).toBeLessThanOrEqual(300);
      expect(r.writes).toBeLessThanOrEqual(400);
    }
    expect(rounds.reduce((n, r) => n + r.writes, 0)).toBe(320);
    expect(JSON.stringify(db.dump())).not.toContain(UID);

    const db2 = createFakeFirestore(s);
    const rounds2 = await runUntilDone(makeHandler(db2), "main.edu-attendance.self", { maxRounds: 200, limits: { maxReads: 300, maxWrites: 5 } });
    for (const r of rounds2) expect(r.writes).toBeLessThanOrEqual(5);
    expect(JSON.stringify(db2.dump())).not.toContain(UID);
  });

  test("交易重試：讀寫計數只算最後一次嘗試", async () => {
    const db = createFakeFirestore(scene());
    const realRun = db.runTransaction.bind(db);
    db.runTransaction = async (fn) => {
      // 第一次嘗試跑完 callback 後視為衝突放棄（不套用寫入），再正式跑一次
      await realRun(async (tx) => {
        await fn(tx);
        throw Object.assign(new Error("aborted"), { code: 10 });
      }).catch(() => {});
      return realRun(fn);
    };
    const retried = await runUntilDone(makeHandler(db), "main.teams.enrollments.self");
    const plain = await runUntilDone(makeHandler(createFakeFirestore(scene())), "main.teams.enrollments.self");
    expect(retried.map((r) => [r.reads, r.writes])).toEqual(plain.map((r) => [r.reads, r.writes]));
    // 報名：進行中 3 份各寫 2（含課程文件）、其餘 3 份各寫 1
    expect(plain[0].writes).toBe(3 * 2 + 3);
  });

  test("殘留：結尾 limit(1) 重查仍查到（處理中途有人寫回）→ course_residue", async () => {
    const db = createFakeFirestore(scene());
    const handle = makeHandler(db);
    const realRun = db.runTransaction.bind(db);
    let injected = false;
    db.runTransaction = async (fn) => {
      const r = await realRun(fn);
      if (!injected) {
        injected = true;
        await db.doc("eduAttendance/zz_late").set({ selfUid: UID, studentName: "晚到" });
      }
      return r;
    };
    // 該頁在寫回前已讀完，寫回的文件要等結尾重查才看得到
    const err = await handle(ctx("main.edu-attendance.self")).catch((e) => e);
    expect(err.code).toBe("course_residue");
  });

  test("錯誤不帶 uid；參數不合法", async () => {
    const db = createFakeFirestore(scene());
    const handle = makeHandler(db);
    await expect(handle({ ...ctx(LOCS[0]), uid: "a/b" })).rejects.toMatchObject({ code: "invalid_uid" });
    await expect(handle({ ...ctx(LOCS[0]), seed: "short" })).rejects.toMatchObject({ code: "seed_missing" });
    await expect(handle(ctx("main.teams.enrollments.reviewer"))).rejects.toMatchObject({ code: "not_course_location" });
    await expect(handle({ ...ctx(LOCS[0]), limits: {} })).rejects.toMatchObject({ code: "invalid_limits" });
    db.failNext("runTransaction", `boom_${UID}`);
    const err = await handle(ctx(LOCS[0])).catch((e) => e);
    expect(err.code).toBe("internal");
    expect(String(err.message)).not.toContain(UID);
    expect(() => createCourseLocationHandler({ db, FieldValue, FieldPath, now: () => NOW, hashFn })).toThrow(TypeError);
  });
});
