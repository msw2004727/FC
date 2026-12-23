/**
 * @jest-environment jsdom
 */
"use strict";

/**
 * 學員資料授權：一般會員的三個學員寫入動作被拒時，舊站畫面的現行行為。
 */

const fs = require("fs");
const path = require("path");

const source = (name) => fs.readFileSync(path.join(__dirname, "..", "..", "js", "modules", "education", name), "utf8");

const denied = () => Object.assign(new Error("Missing or insufficient permissions."), { code: "permission-denied" });
const user = { uid: "u-self", displayName: "會員", birthday: "2000/01/01", gender: "男" };

function load(cache) {
  const App = {};
  const FirebaseService = {
    createEduStudent: jest.fn(async () => { throw denied(); }),
    updateEduStudent: jest.fn(async () => { throw denied(); }),
    registerForEduCoursePlan: jest.fn(),
  };
  const ApiService = {
    getCurrentUser: () => user,
    getTeam: () => ({ id: "t1", name: "T1" }),
    updateCurrentUser: jest.fn(),
  };
  const files = ["edu-helpers.js", "edu-student-join.js", "edu-course-enrollment.js", "edu-detail-withdraw.js"];
  for (const file of files) {
    new Function("App", "FirebaseService", "ApiService", "escapeHTML", "escapeJsAttr", source(file))(
      App, FirebaseService, ApiService, (v) => String(v), (v) => String(v),
    );
  }
  Object.assign(App, {
    showToast: jest.fn(),
    goBack: jest.fn(),
    isEducationClub: () => true,
    isEduClubStaff: () => false,
    calcAge: () => 26,
    autoMatchGroups: () => [],
    _eduStudentsCache: { t1: cache },
    _eduStudentsLoadFailedByTeam: {},
    _loadEduStudents: jest.fn(async () => App._eduStudentsCache.t1),
    _loadEduGroups: jest.fn(async () => []),
    getEduStudents: () => App._eduStudentsCache.t1,
    getEduCoursePlans: () => [{ id: "p1", name: "P", visibleOnTeamPage: true }],
    _loadCourseEnrollments: jest.fn(async () => []),
    _updateGroupMemberCounts: jest.fn(),
    _renderEduMemberSection: jest.fn(),
    renderEduGroupList: jest.fn(),
  });
  return { App, FirebaseService };
}

beforeEach(() => {
  document.body.innerHTML = "";
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

test("加入學員被拒：提示失敗、按鈕恢復、快取不變、不拋出", async () => {
  document.body.innerHTML = `
    <input id="edu-apply-team-id" value="t1"><input id="edu-apply-name" value="會員">
    <input id="edu-apply-birthday" value="2000-01-01"><input id="edu-apply-gender" value="male">
    <input id="edu-apply-relation" value="self">
    <button onclick="App.handleEduStudentApply()">送出申請</button>`;
  const cache = [];
  const { App, FirebaseService } = load(cache);
  const button = document.querySelector("button");

  await expect(App.handleEduStudentApply()).resolves.toBeUndefined();

  expect(FirebaseService.createEduStudent).toHaveBeenCalledTimes(1);
  expect(App.showToast.mock.calls).toEqual([["申請失敗：Missing or insufficient permissions."]]);
  expect(button.disabled).toBe(false);
  expect(button.textContent).toBe("送出申請");
  expect(App._eduApplySubmitting).toBe(false);
  expect(App._eduStudentsCache.t1).toBe(cache);
  expect(cache).toEqual([]);
  expect(App.goBack).not.toHaveBeenCalled();
});

test("課程報名自動建立本人被拒：按鈕恢復、快取不變；函式本身沒有攔截，錯誤往外拋", async () => {
  document.body.innerHTML = "<button>我要報名</button>";
  const cache = [];
  const { App, FirebaseService } = load(cache);
  const button = document.querySelector("button");

  await expect(App.applyCourseEnrollment("t1", "p1", button)).rejects.toMatchObject({ code: "permission-denied" });

  expect(App.showToast).not.toHaveBeenCalled();
  expect(button.disabled).toBe(false);
  expect(button.innerHTML).toBe("我要報名");
  expect(button.dataset.eduActionLoading).toBeUndefined();
  expect(cache).toEqual([]);
  expect(document.querySelector(".edu-info-overlay")).toBeNull();
  expect(FirebaseService.registerForEduCoursePlan).not.toHaveBeenCalled();
});

test("退學被拒：提示失敗、快取不變、不拋出", async () => {
  const cache = [{ id: "stu-x", selfUid: "u-self", enrollStatus: "active" }];
  const { App } = load(cache);

  await expect(App._executeEduWithdraw("t1", "stu-x", "會員")).resolves.toBeUndefined();

  expect(App.showToast.mock.calls).toEqual([["操作失敗：Missing or insufficient permissions."]]);
  expect(cache[0].enrollStatus).toBe("active");
  expect(App._renderEduMemberSection).not.toHaveBeenCalled();
});
