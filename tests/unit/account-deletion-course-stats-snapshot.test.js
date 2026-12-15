"use strict";

/**
 * 3a 課程卡 第 1 步：課程出席統計的行為快照（R-STAT 範疇；改動前拍、單獨 commit）。
 * 之後課程處理函式的測試會用同一組資料、同一個 computeCourseStatsInputs 比對去識別前後，必須完全相同。
 */

const {
  computeCourseStatsInputs,
  courseStatsFixture: fixture,
  COURSE_FIXTURE_UID: UID,
} = require("./account-deletion-course-stats-harness");

describe("3a 課程卡：課程出席統計行為快照（改動前）", () => {
  test("學員總覽、課堂名單、俱樂部人數", () => {
    const result = computeCourseStatsInputs({ ...fixture(), todayKey: "2026-12-15" });
    expect(result).toMatchSnapshot();
  });

  test("快照結果不含本人 uid 與學員名字（只放統計值）", () => {
    const result = computeCourseStatsInputs({ ...fixture(), todayKey: "2026-12-15" });
    const text = JSON.stringify(result);
    expect(text).not.toContain(UID);
    expect(text).not.toContain("小明");
    expect(text).not.toContain("大明");
  });
});
