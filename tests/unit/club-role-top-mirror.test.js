/**
 * 俱樂部最高職位鏡像（functions/club-role-top-mirror.js）：純函式＋觸發器 handler（記憶體替身）。
 * 職位解析必須與 FC-B getTeamStaffIdentity 相同：主席只認 captainUid、經理 leaderUids 是陣列就不退回 leaderUid、教練 coachUids。
 */
const {
  staffFromTeam,
  topRoleOf,
  affectedUids,
  buildTopRoleMap,
  planUserWrite,
  maskUid,
  createOnTeamStaffMirrorHandler,
  MAX_AFFECTED_UIDS,
} = require("../../functions/club-role-top-mirror");

const A = "Ua1111111111";
const B = "Ub2222222222";
const C = "Uc3333333333";

describe("staffFromTeam（與 FC-B getTeamStaffIdentity 相同）", () => {
  test("主席只認 captainUid，不退回 creatorUid／ownerUid", () => {
    expect([...staffFromTeam({ creatorUid: A, ownerUid: A }).captain]).toEqual([]);
    expect([...staffFromTeam({ captainUid: A }).captain]).toEqual([A]);
  });
  test("leaderUids 是陣列就只用陣列（空陣列也不退回 leaderUid）", () => {
    expect([...staffFromTeam({ leaderUids: [], leaderUid: A }).leader]).toEqual([]);
    expect([...staffFromTeam({ leaderUids: [B], leaderUid: A }).leader]).toEqual([B]);
    expect([...staffFromTeam({ leaderUid: A }).leader]).toEqual([A]);
  });
  test("非字串、空字串、怪字元一律忽略", () => {
    const s = staffFromTeam({ captainUid: "", coachUids: [null, 3, "", "a/b", C] });
    expect(s.captain.size).toBe(0);
    expect([...s.coach]).toEqual([C]);
  });
  test("壞輸入不丟錯", () => {
    expect(staffFromTeam(null).captain.size).toBe(0);
    expect(staffFromTeam("x").coach.size).toBe(0);
  });
});

describe("topRoleOf／buildTopRoleMap：多俱樂部取最高（主席 > 經理 > 教練）", () => {
  const teams = [
    { coachUids: [A, B] },
    { leaderUids: [A] },
    { captainUid: C, coachUids: [C] },
  ];
  test("topRoleOf", () => {
    expect(topRoleOf(A, teams)).toBe("leader");
    expect(topRoleOf(B, teams)).toBe("coach");
    expect(topRoleOf(C, teams)).toBe("captain");
    expect(topRoleOf("Unobody", teams)).toBeNull();
  });
  test("buildTopRoleMap 與 topRoleOf 一致", () => {
    const map = buildTopRoleMap(teams);
    expect(Object.fromEntries(map)).toEqual({ [A]: "leader", [B]: "coach", [C]: "captain" });
  });
});

describe("affectedUids：只算職位有變的人", () => {
  test("改名、加一般成員 → 空", () => {
    expect(affectedUids({ name: "x", captainUid: A, memberUids: [] }, { name: "y", captainUid: A, memberUids: [B] })).toEqual([]);
  });
  test("上任、卸任、換職位都算", () => {
    expect(affectedUids({ captainUid: A, coachUids: [B] }, { captainUid: C, leaderUids: [B] }).sort()).toEqual([A, B, C].sort());
  });
  test("建立與刪除", () => {
    expect(affectedUids(null, { captainUid: A })).toEqual([A]);
    expect(affectedUids({ coachUids: [B] }, null)).toEqual([B]);
  });
});

describe("planUserWrite", () => {
  test("值相同不寫；新職位寫；沒職位而有舊值就清", () => {
    expect(planUserWrite("leader", "leader")).toEqual({ action: "none" });
    expect(planUserWrite(undefined, "coach")).toEqual({ action: "set", role: "coach" });
    expect(planUserWrite("coach", "captain")).toEqual({ action: "set", role: "captain" });
    expect(planUserWrite("coach", null)).toEqual({ action: "clear" });
    expect(planUserWrite(undefined, null)).toEqual({ action: "none" });
    expect(planUserWrite("bogus", null)).toEqual({ action: "clear" });
  });
  test("maskUid 不露全碼", () => {
    expect(maskUid("U1234567890ab")).toBe("U123…ab");
    expect(maskUid("abc")).toBe("***");
  });
});

// ── 記憶體替身：teams 查詢（== 與 array-contains）、users get／update、transaction ──
function makeDb({ teams = {}, users = {} }) {
  const writes = [];
  const DELETE = Symbol("delete");
  const FieldValue = { delete: () => DELETE, serverTimestamp: () => "TS" };
  const mkSnap = (id, data) => ({ id, exists: data != null, data: () => data, get: (k) => (data ? data[k] : undefined) });
  const db = {
    collection(name) {
      const store = name === "teams" ? teams : users;
      return {
        doc: (id) => ({ _store: store, id, get: async () => mkSnap(id, store[id]) }),
        where: (field, op, value) => ({
          _query: true,
          run: () => Object.entries(store)
            .filter(([, d]) => (op === "==" ? d[field] === value : Array.isArray(d[field]) && d[field].includes(value)))
            .map(([id, d]) => mkSnap(id, d)),
        }),
      };
    },
    async runTransaction(fn) {
      const tx = {
        get: async (ref) => (ref._query ? { docs: ref.run() } : mkSnap(ref.id, ref._store[ref.id])),
        update: (ref, patch) => {
          const cur = { ...ref._store[ref.id] };
          for (const [k, v] of Object.entries(patch)) {
            if (v === DELETE) delete cur[k];
            else cur[k] = v;
          }
          ref._store[ref.id] = cur;
          writes.push({ id: ref.id, patch });
        },
      };
      return fn(tx);
    },
  };
  return { db, FieldValue, writes };
}
const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
const ev = (before, after, time = new Date().toISOString()) => ({
  time,
  params: { teamId: "t1" },
  data: {
    before: { exists: before != null, data: () => before },
    after: { exists: after != null, data: () => after },
  },
});

describe("onTeamStaffMirror handler", () => {
  test("職位以外的改動：0 讀 0 寫", async () => {
    const { db, FieldValue, writes } = makeDb({});
    const spy = jest.spyOn(db, "runTransaction");
    const h = createOnTeamStaffMirrorHandler({ db, FieldValue, logger });
    await expect(h(ev({ name: "a", captainUid: A }, { name: "b", captainUid: A }))).resolves.toEqual({ status: "unchanged" });
    expect(spy).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  test("任命經理 → 寫 leader；別隊已是主席的人維持 captain 不寫", async () => {
    const teams = { t1: { leaderUids: [A, B] }, t2: { captainUid: B } };
    const users = { [A]: { uid: A }, [B]: { uid: B, clubRoleTop: "captain" } };
    const { db, FieldValue, writes } = makeDb({ teams, users });
    const h = createOnTeamStaffMirrorHandler({ db, FieldValue, logger });
    const r = await h(ev({ leaderUids: [] }, teams.t1));
    expect(r).toEqual(expect.objectContaining({ status: "done", set: 1, none: 1 }));
    expect(users[A]).toEqual({ uid: A, clubRoleTop: "leader", clubRoleTopAt: "TS" });
    expect(writes.map((w) => w.id)).toEqual([A]);
  });

  test("卸任且沒有其他職位 → 刪欄位；重跑同一事件不再寫（冪等）", async () => {
    const teams = { t1: { coachUids: [] } };
    const users = { [A]: { uid: A, clubRoleTop: "coach" } };
    const { db, FieldValue, writes } = makeDb({ teams, users });
    const h = createOnTeamStaffMirrorHandler({ db, FieldValue, logger });
    const e = ev({ coachUids: [A] }, teams.t1);
    await h(e);
    expect(users[A]).toEqual({ uid: A, clubRoleTopAt: "TS" });
    await h(e);
    expect(writes).toHaveLength(1);
  });

  test("刪隊：前主席降回他在別隊的教練", async () => {
    const teams = { t2: { coachUids: [A] } };
    const users = { [A]: { uid: A, clubRoleTop: "captain" } };
    const { db, FieldValue } = makeDb({ teams, users });
    const h = createOnTeamStaffMirrorHandler({ db, FieldValue, logger });
    await h(ev({ captainUid: A }, null));
    expect(users[A].clubRoleTop).toBe("coach");
  });

  test("users 文件 id 不等於 uid（舊資料）：用 findUserDocId 找到再寫；找不到就略過、不建立", async () => {
    const teams = { t1: { captainUid: A, coachUids: [B] } };
    const users = { legacyDoc: { uid: A } };
    const { db, FieldValue } = makeDb({ teams, users });
    const findUserDocId = jest.fn(async (uid) => (uid === A ? "legacyDoc" : null));
    const h = createOnTeamStaffMirrorHandler({ db, FieldValue, logger, findUserDocId });
    const r = await h(ev(null, teams.t1));
    expect(users.legacyDoc.clubRoleTop).toBe("captain");
    expect(users[B]).toBeUndefined();
    expect(r).toEqual(expect.objectContaining({ set: 1, missing: 1 }));
  });

  test("舊事件（超過 30 分鐘）丟掉，提示用回填補", async () => {
    const { db, FieldValue, writes } = makeDb({ users: { [A]: { uid: A } } });
    const h = createOnTeamStaffMirrorHandler({ db, FieldValue, logger, now: () => Date.parse("2026-12-13T01:00:00Z") });
    await expect(h(ev(null, { captainUid: A }, "2026-12-13T00:00:00Z"))).resolves.toEqual({ status: "stale" });
    expect(writes).toEqual([]);
  });

  test(`一次超過 ${MAX_AFFECTED_UIDS} 人：不處理、記錯誤`, async () => {
    const many = Array.from({ length: MAX_AFFECTED_UIDS + 1 }, (_, i) => `Ux${String(i).padStart(6, "0")}`);
    const { db, FieldValue, writes } = makeDb({});
    const h = createOnTeamStaffMirrorHandler({ db, FieldValue, logger });
    await expect(h(ev(null, { coachUids: many }))).resolves.toEqual({ status: "too-many" });
    expect(writes).toEqual([]);
    expect(logger.error).toHaveBeenCalled();
  });
});
