"use strict";

// 俱樂部賽事數據：主 codebase 寫投影標記（計畫書 v2.1 §3.5、§3.8；顧問 §3.1365 第 2 點）。
// - teams：併在既有鏡像觸發器處理函式，成員判斷欄位沒變 0 讀 0 寫（瀏覽數等寫入不觸發標記）。
// - users：只聽刪除事件。
// - 鍵格式與集合名對 functions-cp 共用向量檔。

const marks = require("../../functions/club-comp-stats-marks");
const { createOnTeamWrittenForCompetitionsHandler } = require("../../functions/cp-club-mirror");

const VECTORS = require("../../functions-cp/test/fixtures/club-stats-vectors.json");
const SERVER_TS = { __serverTimestamp: true };
const FieldValue = { serverTimestamp: () => SERVER_TS };
const TEAM_ID = "tm_1777000000000_abcdef";
const NOW = Date.parse("2026-12-07T12:00:00Z");

function fakeCpDb() {
  const commits = [];
  const db = {
    commits,
    collection: (name) => ({ doc: (id) => ({ path: `${name}/${id}` }) }),
    batch: () => {
      const ops = [];
      return {
        set: (ref, data) => ops.push({ path: ref.path, data }),
        commit: async () => { commits.push(ops); },
      };
    },
  };
  return db;
}

describe("共用向量：鍵格式與集合名", () => {
  test("投影標記鍵與 functions-cp 相同", () => {
    expect(marks.DIRTY_COLLECTION).toBe(VECTORS.paths.dirtyCollection);
    for (const v of VECTORS.paths.projKeys) expect(marks.projKey(v.teamId)).toBe(v.key);
  });
});

describe("teamWriteNeedsProjMark", () => {
  const team = { name: "隊", members: 3, captainUid: "U_cap", leaderUids: ["U_l"], viewCount: 10 };
  test("建立不寫；刪除要寫", () => {
    expect(marks.teamWriteNeedsProjMark(false, null, true, team)).toBe(false);
    expect(marks.teamWriteNeedsProjMark(true, team, false, null)).toBe(true);
  });
  test("瀏覽數、名稱等無關欄位 → 不寫", () => {
    expect(marks.teamWriteNeedsProjMark(true, team, true, { ...team, viewCount: 11, name: "新名" })).toBe(false);
  });
  test.each(["members", "id", "captainUid", "creatorUid", "ownerUid", "leaderUid", "leaderUids", "coachUids"])("%s 有變 → 寫", (f) => {
    expect(marks.teamWriteNeedsProjMark(true, team, true, { ...team, [f]: f === "members" ? 4 : ["x"] })).toBe(true);
  });
});

describe("teamIdsOfUser（規則 E）", () => {
  test("teamIds 非空只認 teamIds；否則 teamId；否則 []", () => {
    expect(marks.teamIdsOfUser({ teamIds: ["a", 1, ""], teamId: "b" })).toEqual(["a"]);
    expect(marks.teamIdsOfUser({ teamIds: [], teamId: "b" })).toEqual(["b"]);
    expect(marks.teamIdsOfUser({})).toEqual([]);
    expect(marks.teamIdsOfUser(null)).toEqual([]);
  });
});

describe("俱樂部改運動的標記（站長 12-23：只計相同運動）", () => {
  test("鍵格式同共用向量", () => {
    for (const v of VECTORS.paths.sportKeys) expect(marks.sportKey(v.teamId)).toBe(v.key);
  });
  test("只有更新且運動真的變了才寫；補填、清空都算變", () => {
    const need = marks.teamWriteNeedsSportMark;
    expect(need(true, { sportTag: "football" }, true, { sportTag: "basketball" })).toBe(true);
    expect(need(true, {}, true, { sportTag: "football" })).toBe(true);
    expect(need(true, { sportTag: "football" }, true, {})).toBe(true);
    expect(need(true, { sportTag: "football", viewCount: 1 }, true, { sportTag: " football ", viewCount: 2 })).toBe(false);
    expect(need(true, {}, true, { sportTag: "" })).toBe(false);
    expect(need(false, null, true, { sportTag: "football" })).toBe(false);
    expect(need(true, { sportTag: "football" }, false, null)).toBe(false);
  });
  test("盲寫整份覆寫一筆（清掉游標）；teamId 形狀不對不寫", async () => {
    const set = jest.fn().mockResolvedValue();
    const cpDb = { collection: (c) => ({ doc: (id) => ({ set: (...a) => set(`${c}/${id}`, ...a) }) }) };
    await expect(marks.writeSportMark(cpDb, FieldValue, TEAM_ID)).resolves.toBe(1);
    expect(set.mock.calls).toEqual([[`cpClubDirty/${TEAM_ID}__sport`, { kind: "sport", teamId: TEAM_ID, dirtyAt: SERVER_TS }]]);
    await expect(marks.writeSportMark(cpDb, FieldValue, "bad/id")).resolves.toBe(0);
    expect(set).toHaveBeenCalledTimes(1);
  });
});

describe("writeProjMarks", () => {
  test("盲寫、去重、略過形狀不對的 teamId", async () => {
    const cpDb = fakeCpDb();
    await expect(marks.writeProjMarks(cpDb, FieldValue, [TEAM_ID, TEAM_ID, "bad/id", ""])).resolves.toBe(1);
    expect(cpDb.commits).toEqual([[{ path: `cpClubDirty/${TEAM_ID}__proj`, data: { kind: "proj", teamId: TEAM_ID, dirtyAt: SERVER_TS } }]]);
  });
  test("超過單批上限分批 commit（每批 ≤ 400）", async () => {
    const cpDb = fakeCpDb();
    const ids = Array.from({ length: 401 }, (_, i) => `tm_${String(i).padStart(4, "0")}`);
    await expect(marks.writeProjMarks(cpDb, FieldValue, ids)).resolves.toBe(401);
    expect(cpDb.commits.map((c) => c.length)).toEqual([400, 1]);
  });
  test("沒有隊伍不 commit", async () => {
    const cpDb = fakeCpDb();
    await expect(marks.writeProjMarks(cpDb, FieldValue, [])).resolves.toBe(0);
    expect(cpDb.commits).toEqual([]);
  });
});

describe("onUserDeletedForClubStats", () => {
  function fakeMainDb(teamsByField) {
    const queries = [];
    return {
      queries,
      collection: () => ({
        where: (field, op, value) => ({
          limit: (n) => ({
            get: async () => {
              queries.push({ field, op, value, n });
              const docs = (teamsByField[field] || []).slice(0, n).map((id) => ({ id }));
              return { docs, size: docs.length };
            },
          }),
        }),
      }),
    };
  }
  const logger = () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() });

  test("觸發器設定：只聽 users 刪除、retry、asia-east1", () => {
    expect(marks.USER_DELETED_TRIGGER_OPTIONS).toMatchObject({ region: "asia-east1", document: "users/{uid}", database: "(default)", retry: true });
    expect(marks.USER_DELETED_TRIGGER_OPTIONS).not.toHaveProperty("minInstances");
  });

  test("刪帳號 → 所屬隊伍＋擔任幹部的隊伍都寫投影標記", async () => {
    const cpDb = fakeCpDb();
    const db = fakeMainDb({ captainUid: ["tm_cap"], coachUids: ["tm_coach", "tm_a"] });
    const handler = marks.createOnUserDeletedForClubStatsHandler({ db, getCpDb: () => cpDb, FieldValue, logger: logger() });
    const event = { params: { uid: "U1" }, data: { data: () => ({ teamIds: ["tm_a", "tm_b"] }) } };
    await expect(handler(event)).resolves.toEqual({ written: 4 });
    expect(cpDb.commits[0].map((o) => o.path)).toEqual([
      "cpClubDirty/tm_a__proj", "cpClubDirty/tm_b__proj", "cpClubDirty/tm_cap__proj", "cpClubDirty/tm_coach__proj",
    ]);
    expect(db.queries.map((q) => `${q.field} ${q.op}`)).toEqual([
      "captainUid ==", "creatorUid ==", "ownerUid ==", "leaderUid ==", "leaderUids array-contains", "coachUids array-contains",
    ]);
  });

  test("幹部查詢多抓一筆偵測超量（R-QUERY-001）：記 error（uid 遮罩），抓到的全部照寫", async () => {
    const cpDb = fakeCpDb();
    const many = Array.from({ length: 30 }, (_, i) => `tm_cap_${i}`);
    const db = fakeMainDb({ captainUid: many });
    const log = logger();
    const handler = marks.createOnUserDeletedForClubStatsHandler({ db, getCpDb: () => cpDb, FieldValue, logger: log });
    await expect(handler({ params: { uid: "U_secret_2" }, data: { data: () => ({}) } })).resolves.toEqual({ written: 21 });
    expect(db.queries.every((q) => q.n === 21)).toBe(true);
    expect(log.error).toHaveBeenCalledWith("[onUserDeletedForClubStats] staff team query overflow", expect.any(Object));
    expect(JSON.stringify(log.error.mock.calls)).not.toContain("U_secret_2");
  });

  test("錯誤訊息裡帶 uid 原文 → 遮罩後才記", async () => {
    const cpDb = fakeCpDb();
    cpDb.batch = () => ({ set: () => {}, commit: async () => { throw new Error("query where captainUid == U_secret_3 failed"); } });
    const log = logger();
    const handler = marks.createOnUserDeletedForClubStatsHandler({ db: fakeMainDb({}), getCpDb: () => cpDb, FieldValue, logger: log });
    await expect(handler({ params: { uid: "U_secret_3" }, data: { data: () => ({ teamId: "tm_a" }) } })).rejects.toThrow();
    expect(JSON.stringify(log.error.mock.calls)).not.toContain("U_secret_3");
    expect(log.error.mock.calls[0][1].message).toContain("U_s***");
  });

  test("寫入失敗 → 記錯誤（不含 uid 原文）並重拋讓平台重試", async () => {
    const cpDb = fakeCpDb();
    cpDb.batch = () => ({ set: () => {}, commit: async () => { throw Object.assign(new Error("denied"), { code: 7 }); } });
    const log = logger();
    const handler = marks.createOnUserDeletedForClubStatsHandler({ db: fakeMainDb({}), getCpDb: () => cpDb, FieldValue, logger: log });
    await expect(handler({ params: { uid: "U_secret_1" }, data: { data: () => ({ teamId: "tm_a" }) } })).rejects.toThrow("denied");
    expect(JSON.stringify(log.error.mock.calls)).not.toContain("U_secret_1");
  });
});

describe("onTeamWrittenForCompetitions：併入投影標記（不另開 teams 觸發器）", () => {
  function world(teams = {}) {
    const counters = { teamReads: 0, txReads: 0, sets: 0 };
    const db = { collection: (name) => ({ doc: (id) => ({ get: async () => { counters.teamReads += 1; return { exists: !!teams[id], data: () => teams[id] }; } }) }) };
    const cpDb = {
      collection: (name) => ({ doc: (id) => ({ path: `${name}/${id}` }) }),
      runTransaction: async (fn) => fn({
        get: async () => { counters.txReads += 1; return { exists: false, data: () => undefined }; },
        set: () => { counters.sets += 1; },
        delete: () => {},
      }),
    };
    return { counters, db, cpDb };
  }
  function handler(w, markClubStatsProj, markClubStatsSport) {
    return createOnTeamWrittenForCompetitionsHandler({
      db: w.db, getCpDb: () => w.cpDb, FieldValue, logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
      env: {}, now: () => NOW, markClubStatsProj, markClubStatsSport,
    });
  }
  const ev = (before, after) => ({
    params: { teamId: TEAM_ID },
    time: new Date(NOW - 1000).toISOString(),
    data: { before: { exists: before !== undefined, data: () => before }, after: { exists: after !== undefined, data: () => after } },
  });

  test("瀏覽數寫入：0 讀 0 寫、不寫標記", async () => {
    const w = world();
    const mark = jest.fn();
    const before = { captainUid: "U_cap", name: "隊", members: 3, viewCount: 1 };
    await expect(handler(w, mark)(ev(before, { ...before, viewCount: 2 }))).resolves.toEqual({ status: "unchanged" });
    expect(mark).not.toHaveBeenCalled();
    expect(w.counters.teamReads + w.counters.txReads).toBe(0);
  });

  test("改運動：只寫運動標記，鏡像照舊不寫；失敗重拋讓平台重試", async () => {
    const w = world();
    const proj = jest.fn();
    const sport = jest.fn().mockResolvedValue(1);
    const before = { captainUid: "U_cap", name: "隊", members: 3, sportTag: "football" };
    const event = ev(before, { ...before, sportTag: "tennis" });
    await expect(handler(w, proj, sport)(event)).resolves.toEqual({ status: "unchanged" });
    expect(sport.mock.calls).toEqual([[TEAM_ID]]);
    expect(proj).not.toHaveBeenCalled();
    expect(w.counters.teamReads + w.counters.txReads).toBe(0);
    await handler(w, proj, sport)(ev(before, { ...before, viewCount: 2 }));
    expect(sport).toHaveBeenCalledTimes(1);
    await expect(handler(w, proj, jest.fn().mockRejectedValue(new Error("x")))(event)).rejects.toThrow("x");
  });

  test("成員人數改變：寫標記，鏡像照舊不寫", async () => {
    const w = world();
    const mark = jest.fn().mockResolvedValue(1);
    const before = { captainUid: "U_cap", name: "隊", members: 3 };
    await expect(handler(w, mark)(ev(before, { ...before, members: 2 }))).resolves.toEqual({ status: "unchanged" });
    expect(mark).toHaveBeenCalledWith(TEAM_ID);
    expect(w.counters.teamReads + w.counters.txReads).toBe(0);
  });

  test("幹部改變：寫標記，鏡像也照常處理", async () => {
    const after = { captainUid: "U_new", name: "隊", members: 3 };
    const w = world({ [TEAM_ID]: after });
    const mark = jest.fn().mockResolvedValue(1);
    await handler(w, mark)(ev({ captainUid: "U_cap", name: "隊", members: 3 }, after));
    expect(mark).toHaveBeenCalledTimes(1);
    expect(w.counters.sets).toBe(1);
  });

  test("俱樂部刪除：寫標記；建立：不寫", async () => {
    const mark = jest.fn().mockResolvedValue(1);
    await handler(world(), mark)(ev({ captainUid: "U_cap", members: 1 }, undefined));
    expect(mark).toHaveBeenCalledTimes(1);
    const mark2 = jest.fn();
    await handler(world({ [TEAM_ID]: { captainUid: "U_cap" } }), mark2)(ev(undefined, { captainUid: "U_cap" }));
    expect(mark2).not.toHaveBeenCalled();
  });

  test("標記寫入失敗 → 重拋讓平台重試", async () => {
    const mark = jest.fn().mockRejectedValue(Object.assign(new Error("boom"), { code: 14 }));
    const before = { captainUid: "U_cap", members: 3 };
    await expect(handler(world(), mark)(ev(before, { ...before, members: 4 }))).rejects.toThrow("boom");
  });

  test("沒有注入標記函式（舊呼叫端）時行為不變", async () => {
    const w = world();
    const before = { captainUid: "U_cap", name: "隊", members: 3 };
    await expect(handler(w, null)(ev(before, { ...before, members: 2 }))).resolves.toEqual({ status: "unchanged" });
  });
});

describe("createCpClubMirrorExports 實際接上投影標記", () => {
  test("成員人數改變 → 寫 asia-main cpClubDirty/{teamId}__proj", async () => {
    const { createCpClubMirrorExports } = require("../../functions/cp-club-mirror");
    const cpDb = fakeCpDb();
    const onDocumentWritten = (opts, fn) => fn;
    const out = createCpClubMirrorExports({ onDocumentWritten, db: {}, getFirestore: () => cpDb, FieldValue, logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } });
    const before = { captainUid: "U_cap", name: "隊", members: 3 };
    const event = {
      params: { teamId: TEAM_ID },
      time: new Date().toISOString(),
      data: { before: { exists: true, data: () => before }, after: { exists: true, data: () => ({ ...before, members: 4 }) } },
    };
    await expect(out.onTeamWrittenForCompetitions(event)).resolves.toEqual({ status: "unchanged" });
    expect(cpDb.commits).toEqual([[{ path: `cpClubDirty/${TEAM_ID}__proj`, data: { kind: "proj", teamId: TEAM_ID, dirtyAt: SERVER_TS } }]]);
  });
});

describe("createClubCompStatsMarkExports", () => {
  test("用 onDocumentDeleted 包，連 asia-main", () => {
    const onDocumentDeleted = jest.fn((opts, fn) => ({ opts, fn }));
    const getFirestore = jest.fn(() => fakeCpDb());
    const out = marks.createClubCompStatsMarkExports({ onDocumentDeleted, db: {}, getFirestore, FieldValue, logger: {} });
    expect(Object.keys(out)).toEqual(["onUserDeletedForClubStats"]);
    expect(onDocumentDeleted.mock.calls[0][0]).toMatchObject({ document: "users/{uid}", retry: true });
  });
});
