"use strict";

const {
  createUpdateMyTeamMatchDataHandler,
  parseJerseyValue,
  normalizeJerseyInput,
} = require("../../functions/team-self-match-data");
const {
  FakeHttpsError,
  FieldValue,
  createFakeFirestore,
  createLogger,
} = require("./team-callable-fake-db");

const TEAM = "tm_main";
const TEAM_NAME = "測試";
const ISO_AT = "2026-10-27T08:00:00.000Z";

class FakeFieldPath {
  constructor(...segments) { this.segments = segments; }
}

// 把 handler 的變長 tx.update 包成對 fake db 友善的「深合併到 fake 目前值」再交給真實 tx.update。
function wrapTransaction(fake) {
  const updateCalls = [];
  const realRun = fake.db.runTransaction;
  fake.db.runTransaction = (cb) => realRun(async (tx) => {
    return cb({
      ...tx,
      update: (ref, ...args) => {
        updateCalls.push({
          ref: ref.path,
          args: args.map((a) => (a instanceof FakeFieldPath ? { segments: a.segments.slice() } : a)),
        });
        const base = fake.get(ref.path) || {};
        const merged = JSON.parse(JSON.stringify(base));
        for (let i = 0; i < args.length; i += 2) {
          const path = args[i];
          const value = args[i + 1];
          if (path instanceof FakeFieldPath) {
            let target = merged;
            for (let j = 0; j < path.segments.length - 1; j += 1) {
              const seg = path.segments[j];
              if (typeof target[seg] !== "object" || target[seg] === null) target[seg] = {};
              target = target[seg];
            }
            target[path.segments[path.segments.length - 1]] = value;
          } else if (typeof path === "string") {
            merged[path] = value;
          }
        }
        tx.update(ref, merged);
      },
    });
  });
  return updateCalls;
}

function setup({ seed = {}, callerUid = "U-m1", logger = createLogger(), now = () => new Date(ISO_AT) } = {}) {
  const fake = createFakeFirestore(seed);
  const updateCalls = wrapTransaction(fake);
  const handler = createUpdateMyTeamMatchDataHandler({
    db: fake.db,
    HttpsError: FakeHttpsError,
    FieldValue,
    FieldPath: FakeFieldPath,
    logger,
    now,
  });
  const call = (data, uid = callerUid) => handler({ auth: uid ? { uid } : undefined, data });
  return { fake, updateCalls, handler, call, logger };
}

async function rejection(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to be rejected");
}

function baseTeam(extra = {}) {
  return {
    id: TEAM,
    name: TEAM_NAME,
    captainUid: "U-cap",
    leaderUids: [],
    coachUids: [],
    memberMatchData: {},
    ...extra,
  };
}

function baseUser(uid, extra = {}) {
  return { uid, teamIds: [TEAM], teamId: TEAM, ...extra };
}

describe("updateMyTeamMatchData Callable", () => {
  test("C4/C8 本人改背號成功，寫回既有那格（uid 鍵）", async () => {
    const seed = {
      [`teams/${TEAM}`]: baseTeam({
        memberMatchData: { "U-m1": { jerseyNumber: "5", position: "FW", notes: "主席" } },
      }),
      "users/U-m1": baseUser("U-m1"),
    };
    const { fake, call } = setup({ seed });
    const result = await call({ teamId: TEAM, jerseyNumber: "10", position: "MF" });
    expect(result).toEqual({ ok: true });
    const cell = fake.get(`teams/${TEAM}`).memberMatchData["U-m1"];
    expect(cell.jerseyNumber).toBe("10");
    expect(cell.position).toBe("MF");
    expect(cell.notes).toBe("主席");
  });

  test("C4 舊資料：docId 與 uid 欄位不同，既有格在 docId → 寫回 docId", async () => {
    const seed = {
      [`teams/${TEAM}`]: baseTeam({
        memberMatchData: { "doc-legacy": { jerseyNumber: "5", position: "FW" } },
      }),
      "users/doc-legacy": { uid: "U-legacy", teamIds: [TEAM], teamId: TEAM },
    };
    const { fake, call } = setup({ seed, callerUid: "U-legacy" });
    await call({ teamId: TEAM, jerseyNumber: "10", position: "MF" });
    const team = fake.get(`teams/${TEAM}`);
    expect(team.memberMatchData["doc-legacy"].jerseyNumber).toBe("10");
    expect(team.memberMatchData["U-legacy"]).toBeUndefined();
  });

  test("C4 沒有任何格 → 新建，鍵＝uid 欄位", async () => {
    const seed = {
      [`teams/${TEAM}`]: baseTeam(),
      "users/U-m1": baseUser("U-m1"),
    };
    const { fake, call } = setup({ seed });
    await call({ teamId: TEAM, jerseyNumber: "10", position: "MF" });
    const team = fake.get(`teams/${TEAM}`);
    expect(team.memberMatchData["U-m1"].jerseyNumber).toBe("10");
    expect(team.memberMatchData["U-m1"].position).toBe("MF");
  });

  test("C4 無 uid 欄位（lineUserId 對應 auth uid 的舊文件）→ 鍵＝文件代號", async () => {
    const seed = {
      [`teams/${TEAM}`]: baseTeam(),
      "users/doc-X": { lineUserId: "LX", teamIds: [TEAM], teamId: TEAM },
    };
    const { fake, call } = setup({ seed, callerUid: "LX" });
    await call({ teamId: TEAM, jerseyNumber: "10", position: "MF" });
    const team = fake.get(`teams/${TEAM}`);
    expect(team.memberMatchData["doc-X"].jerseyNumber).toBe("10");
    expect(team.memberMatchData["LX"]).toBeUndefined();
  });

  test("C5 只改位置不查重號（現任成員舊重號也放行，且無額外 users 查詢）", async () => {
    const seed = {
      [`teams/${TEAM}`]: baseTeam({
        memberMatchData: {
          "U-m1": { jerseyNumber: "10", position: "FW" },
          "U-m2": { jerseyNumber: "10", position: "DF" },
        },
      }),
      "users/U-m1": baseUser("U-m1"),
      "users/U-m2": baseUser("U-m2"),
    };
    const { fake, call } = setup({ seed });
    const before = fake.state.queryPages;
    await call({ teamId: TEAM, jerseyNumber: "10", position: "MF" });
    const after = fake.state.queryPages;
    // resolveStrictUserIdentity 本身 2 次查詢；resolveTeamSnapshot 對直接存在的文件不查。
    expect(after - before).toBe(2);
    expect(fake.get(`teams/${TEAM}`).memberMatchData["U-m1"].position).toBe("MF");
  });

  test("C8 \"07\" 與現任成員 \"7\" 撞號 → JERSEY_TAKEN，未寫入", async () => {
    const seed = {
      [`teams/${TEAM}`]: baseTeam({
        allowDupJersey: false,
        memberMatchData: { "U-m2": { jerseyNumber: "7" } },
      }),
      "users/U-m1": baseUser("U-m1"),
      "users/U-m2": baseUser("U-m2"),
    };
    const { fake, call } = setup({ seed });
    const err = await rejection(call({ teamId: TEAM, jerseyNumber: "07", position: "" }));
    expect(err.code).toBe("already-exists");
    expect(err.message).toBe("JERSEY_TAKEN");
    expect(fake.writesTo("teams/")).toHaveLength(0);
  });

  test.each([
    ["#7", true],
    ["７", true],
    [7, true],
    ["abc", false],
    ["1000", false],
  ])("C6 別人背號 %p → 撞號 %p", async (value, taken) => {
    const seed = {
      [`teams/${TEAM}`]: baseTeam({
        allowDupJersey: false,
        memberMatchData: { "U-m2": { jerseyNumber: value } },
      }),
      "users/U-m1": baseUser("U-m1"),
      "users/U-m2": baseUser("U-m2"),
    };
    const { fake, call } = setup({ seed });
    if (taken) {
      const err = await rejection(call({ teamId: TEAM, jerseyNumber: "7", position: "" }));
      expect(err.code).toBe("already-exists");
      expect(err.message).toBe("JERSEY_TAKEN");
      expect(fake.writesTo("teams/")).toHaveLength(0);
    } else {
      const result = await call({ teamId: TEAM, jerseyNumber: "7", position: "" });
      expect(result).toEqual({ ok: true });
    }
  });

  test("顧問指定案例：離隊者留著 \"10\"，現任成員可以存 \"10\"", async () => {
    const seed = {
      [`teams/${TEAM}`]: baseTeam({
        allowDupJersey: false,
        memberMatchData: { "U-left": { jerseyNumber: "10" } },
      }),
      "users/U-m1": baseUser("U-m1"),
      "users/U-left": { uid: "U-left", teamIds: [] },
    };
    const { fake, call } = setup({ seed });
    const result = await call({ teamId: TEAM, jerseyNumber: "10", position: "" });
    expect(result).toEqual({ ok: true });
    expect(fake.get(`teams/${TEAM}`).memberMatchData["U-m1"].jerseyNumber).toBe("10");
  });

  test("鍵不在任何 users 文件的孤兒格留 \"10\" 也不擋", async () => {
    const seed = {
      [`teams/${TEAM}`]: baseTeam({
        allowDupJersey: false,
        memberMatchData: { "U-orphan": { jerseyNumber: "10" } },
      }),
      "users/U-m1": baseUser("U-m1"),
    };
    const { call } = setup({ seed });
    const result = await call({ teamId: TEAM, jerseyNumber: "10", position: "" });
    expect(result).toEqual({ ok: true });
  });

  test("本人另一種鍵（docId 格）留著舊 \"5\"，本人存 \"5\" 不算撞（兩種鍵都排除）", async () => {
    const seed = {
      [`teams/${TEAM}`]: baseTeam({
        allowDupJersey: false,
        memberMatchData: {
          "U-m1": { jerseyNumber: "10" },
          "doc-m1": { jerseyNumber: "5" },
        },
      }),
      "users/doc-m1": { uid: "U-m1", teamIds: [TEAM], teamId: TEAM },
    };
    const { fake, call } = setup({ seed, callerUid: "U-m1" });
    const result = await call({ teamId: TEAM, jerseyNumber: "5", position: "" });
    expect(result).toEqual({ ok: true });
    expect(fake.get(`teams/${TEAM}`).memberMatchData["U-m1"].jerseyNumber).toBe("5");
  });

  test.each([[""], ["  "]])("C5 空白背號 %p → 寫入 \"\"，不查重號", async (input) => {
    const seed = {
      [`teams/${TEAM}`]: baseTeam({
        memberMatchData: { "U-m2": { jerseyNumber: "10" } },
      }),
      "users/U-m1": baseUser("U-m1"),
      "users/U-m2": baseUser("U-m2"),
    };
    const { fake, call } = setup({ seed });
    const before = fake.state.queryPages;
    await call({ teamId: TEAM, jerseyNumber: input, position: "" });
    const after = fake.state.queryPages;
    expect(after - before).toBe(2);
    expect(fake.get(`teams/${TEAM}`).memberMatchData["U-m1"].jerseyNumber).toBe("");
  });

  test.each([["abc"], ["1000"], ["-1"], ["1.5"], [7]])(
    "C4 背號格式錯 %p → INVALID_JERSEY",
    async (input) => {
      const seed = { "users/U-m1": baseUser("U-m1") };
      const { fake, call } = setup({ seed });
      const err = await rejection(call({ teamId: TEAM, jerseyNumber: input, position: "" }));
      expect(err.code).toBe("invalid-argument");
      expect(err.message).toBe("INVALID_JERSEY");
      expect(fake.writesTo("teams/")).toHaveLength(0);
    },
  );

  test("C3 非成員（teamIds 不含本隊、也不是職員）→ NOT_TEAM_MEMBER", async () => {
    const seed = {
      [`teams/${TEAM}`]: baseTeam(),
      "users/U-m1": { uid: "U-m1", teamIds: ["tm_other"], teamId: "tm_other" },
    };
    const { call } = setup({ seed });
    const err = await rejection(call({ teamId: TEAM, jerseyNumber: "10", position: "" }));
    expect(err.code).toBe("permission-denied");
    expect(err.message).toBe("NOT_TEAM_MEMBER");
  });

  test("C3 職員（教練 teamIds 為空）可以存", async () => {
    const seed = {
      [`teams/${TEAM}`]: baseTeam({ coachUids: ["U-coach"] }),
      "users/U-coach": { uid: "U-coach", teamIds: [] },
    };
    const { fake, call } = setup({ seed, callerUid: "U-coach" });
    const result = await call({ teamId: TEAM, jerseyNumber: "10", position: "" });
    expect(result).toEqual({ ok: true });
    expect(fake.get(`teams/${TEAM}`).memberMatchData["U-coach"].jerseyNumber).toBe("10");
  });

  test("C1 停權（isRestricted: true）→ SELF_UNAVAILABLE", async () => {
    const seed = {
      [`teams/${TEAM}`]: baseTeam(),
      "users/U-m1": baseUser("U-m1", { isRestricted: true }),
    };
    const { call } = setup({ seed });
    const err = await rejection(call({ teamId: TEAM, jerseyNumber: "10", position: "" }));
    expect(err.code).toBe("permission-denied");
    expect(err.message).toBe("SELF_UNAVAILABLE");
  });

  test("C1 未登入 → AUTH_REQUIRED", async () => {
    const { call } = setup();
    const err = await rejection(call({ teamId: TEAM, jerseyNumber: "10", position: "" }, null));
    expect(err.code).toBe("unauthenticated");
    expect(err.message).toBe("AUTH_REQUIRED");
  });

  test.each([[""], ["a/b"], ["__x__"], [123], [null]])(
    "輸入 teamId %p 不合法 → TEAM_ID_REQUIRED",
    async (teamId) => {
      const { call } = setup();
      const err = await rejection(call({ teamId, jerseyNumber: "10", position: "" }));
      expect(err.code).toBe("invalid-argument");
      expect(err.message).toBe("TEAM_ID_REQUIRED");
    },
  );

  test("不存在的隊 → TEAM_NOT_FOUND", async () => {
    const seed = { "users/U-m1": baseUser("U-m1") };
    const { call } = setup({ seed });
    const err = await rejection(call({ teamId: "tm_missing", jerseyNumber: "10", position: "" }));
    expect(err.code).toBe("not-found");
    expect(err.message).toBe("TEAM_NOT_FOUND");
  });

  test("位置 21 字 → INVALID_POSITION", async () => {
    const { call } = setup();
    const err = await rejection(call({ teamId: TEAM, jerseyNumber: "", position: "a".repeat(21) }));
    expect(err.code).toBe("invalid-argument");
    expect(err.message).toBe("INVALID_POSITION");
  });

  test("位置 20 字可存、前後空白會 trim", async () => {
    const seed = {
      [`teams/${TEAM}`]: baseTeam(),
      "users/U-m1": baseUser("U-m1"),
    };
    const { fake, call } = setup({ seed });
    await call({ teamId: TEAM, jerseyNumber: "", position: `  ${"a".repeat(20)}  ` });
    expect(fake.get(`teams/${TEAM}`).memberMatchData["U-m1"].position).toBe("a".repeat(20));
  });

  test("C8 notes 保留、其他成員格不動、顶层 updatedAt SERVER_TS、格內 updatedAt ISO", async () => {
    const seed = {
      [`teams/${TEAM}`]: baseTeam({
        memberMatchData: {
          "U-m1": { jerseyNumber: "5", position: "FW", notes: "主席" },
          "U-m2": { jerseyNumber: "7", notes: "經理" },
        },
      }),
      "users/U-m1": baseUser("U-m1"),
      "users/U-m2": baseUser("U-m2"),
    };
    const { fake, call } = setup({ seed });
    await call({ teamId: TEAM, jerseyNumber: "10", position: "MF" });
    const team = fake.get(`teams/${TEAM}`);
    expect(team.updatedAt).toBe("SERVER_TS");
    expect(team.memberMatchData["U-m1"].notes).toBe("主席");
    expect(team.memberMatchData["U-m1"].updatedAt).toBe(ISO_AT);
    expect(team.memberMatchData["U-m2"]).toEqual({ jerseyNumber: "7", notes: "經理" });
  });

  test("C8 寫入的 FieldPath 只有指定段", async () => {
    const seed = {
      [`teams/${TEAM}`]: baseTeam(),
      "users/U-m1": baseUser("U-m1"),
    };
    const { updateCalls, call } = setup({ seed });
    await call({ teamId: TEAM, jerseyNumber: "10", position: "MF" });
    expect(updateCalls).toHaveLength(1);
    const { args } = updateCalls[0];
    const segments = args
      .filter((a) => a && typeof a === "object" && Array.isArray(a.segments))
      .map((a) => a.segments);
    expect(segments).toEqual(expect.arrayContaining([
      ["memberMatchData", "U-m1", "jerseyNumber"],
      ["memberMatchData", "U-m1", "position"],
      ["memberMatchData", "U-m1", "updatedAt"],
    ]));
    expect(segments).toHaveLength(3);
    const topKeys = args.filter((a) => typeof a === "string");
    expect(topKeys).toContain("updatedAt");
  });

  test("輸入帶 memberKey 被忽略，仍寫到本人的格", async () => {
    const seed = {
      [`teams/${TEAM}`]: baseTeam(),
      "users/U-m1": baseUser("U-m1"),
      "users/U-other": baseUser("U-other"),
    };
    const { fake, call } = setup({ seed });
    await call({
      teamId: TEAM, jerseyNumber: "10", position: "",
      memberKey: "U-other", uid: "U-other",
    });
    const team = fake.get(`teams/${TEAM}`);
    expect(team.memberMatchData["U-m1"].jerseyNumber).toBe("10");
    expect(team.memberMatchData["U-other"]).toBeUndefined();
  });

  test("C7 成員超過 500 且背號有變 → TEAM_ROSTER_TOO_LARGE", async () => {
    const seed = {
      [`teams/${TEAM}`]: baseTeam({ allowDupJersey: false }),
      "users/U-m1": baseUser("U-m1"),
    };
    for (let i = 1; i <= 501; i += 1) {
      seed[`users/U-extra-${i}`] = { uid: `U-extra-${i}`, teamIds: [TEAM] };
    }
    const { call } = setup({ seed });
    const err = await rejection(call({ teamId: TEAM, jerseyNumber: "99", position: "" }));
    expect(err.code).toBe("failed-precondition");
    expect(err.message).toBe("TEAM_ROSTER_TOO_LARGE");
  });

  test("C7 成員超過 500 但只改位置（背號空白）仍成功", async () => {
    const seed = {
      [`teams/${TEAM}`]: baseTeam(),
      "users/U-m1": baseUser("U-m1"),
    };
    for (let i = 1; i <= 501; i += 1) {
      seed[`users/U-extra-${i}`] = { uid: `U-extra-${i}`, teamIds: [TEAM] };
    }
    const { fake, call } = setup({ seed });
    const result = await call({ teamId: TEAM, jerseyNumber: "", position: "MF" });
    expect(result).toEqual({ ok: true });
    expect(fake.get(`teams/${TEAM}`).memberMatchData["U-m1"].position).toBe("MF");
  });

  test("C5 本人原本 \"7\"、送 \"07\" 正規化後沒變 → 不查重號（舊重號不擋），存成 \"7\"", async () => {
    const seed = {
      [`teams/${TEAM}`]: baseTeam({
        memberMatchData: {
          "U-m1": { jerseyNumber: "7" },
          "U-m2": { jerseyNumber: "7" },
        },
      }),
      "users/U-m1": baseUser("U-m1"),
      "users/U-m2": baseUser("U-m2"),
    };
    const { fake, call } = setup({ seed });
    const before = fake.state.queryPages;
    await expect(call({ teamId: TEAM, jerseyNumber: "07", position: "" })).resolves.toEqual({ ok: true });
    expect(fake.state.queryPages - before).toBe(2);
    expect(fake.get(`teams/${TEAM}`).memberMatchData["U-m1"].jerseyNumber).toBe("7");
  });

  test("C8 交易外看到沒變、交易內已變（並發改過本人格）→ 補查現任成員後重跑交易，仍擋重號", async () => {
    const seed = {
      [`teams/${TEAM}`]: baseTeam({
        allowDupJersey: false,
        memberMatchData: {
          "U-m1": { jerseyNumber: "10" },
          "U-m2": { jerseyNumber: "10" },
        },
      }),
      "users/U-m1": baseUser("U-m1"),
      "users/U-m2": baseUser("U-m2"),
    };
    const { fake, call } = setup({ seed });
    // 在第一次交易開始前，模擬幹部把本人背號改成 8（交易外的判斷已經做完）。
    const wrappedRun = fake.db.runTransaction;
    let runs = 0;
    fake.db.runTransaction = (cb) => {
      runs += 1;
      if (runs === 1) {
        fake.touch(`teams/${TEAM}`, {
          memberMatchData: { "U-m1": { jerseyNumber: "8" }, "U-m2": { jerseyNumber: "10" } },
        });
      }
      return wrappedRun(cb);
    };
    const err = await rejection(call({ teamId: TEAM, jerseyNumber: "10", position: "" }));
    expect(runs).toBe(2);
    expect(err.code).toBe("already-exists");
    expect(err.message).toBe("JERSEY_TAKEN");
    expect(fake.writesTo("teams/")).toHaveLength(0);
  });

  test("C9 logger 參數不含本人 uid 與背號字串（以 JERSEY_TAKEN 失敗案例檢查）", async () => {
    const logger = createLogger();
    const seed = {
      [`teams/${TEAM}`]: baseTeam({
        allowDupJersey: false,
        memberMatchData: { "U-m2": { jerseyNumber: "77" } },
      }),
      "users/U-m1": baseUser("U-m1"),
      "users/U-m2": baseUser("U-m2"),
    };
    const { call } = setup({ seed, logger });
    await rejection(call({ teamId: TEAM, jerseyNumber: "77", position: "" }));
    const calls = [
      ...logger.warn.mock.calls,
      ...logger.error.mock.calls,
      ...logger.info.mock.calls,
    ];
    expect(calls.length).toBeGreaterThan(0);
    for (const args of calls) {
      const json = JSON.stringify(args);
      expect(json).not.toContain("U-m1");
      expect(json).not.toContain("77");
    }
  });
});

describe("C6 純函式 parseJerseyValue", () => {
  test.each([
    [7, 7],
    [0, 0],
    [999, 999],
    [1000, null],
    [-1, null],
    [7.5, null],
    ["7", 7],
    ["007", 7],
    ["#7", 7],
    [" #7 ", 7],
    ["７", 7],
    ["7 ", 7],
    ["abc", null],
    ["", null],
    [null, null],
    [undefined, null],
    [true, null],
  ])("parseJerseyValue(%p) === %p", (input, expected) => {
    expect(parseJerseyValue(input)).toBe(expected);
  });
});

describe("normalizeJerseyInput", () => {
  test.each([
    ["7", "7"],
    ["07", "7"],
    ["000", "0"],
    ["", ""],
    ["  ", ""],
    ["1000", null],
    ["-1", null],
    ["1.5", null],
    ["abc", null],
    [7, null],
    [null, null],
    [undefined, null],
  ])("normalizeJerseyInput(%p) === %p", (input, expected) => {
    expect(normalizeJerseyInput(input)).toBe(expected);
  });
});

describe("updateMyTeamMatchData allowDupJersey（站長 12-07：缺值＝允許）", () => {
  test("欄位缺 → 改成其他現任成員已用的號也成功寫入，不丟 JERSEY_TAKEN", async () => {
    const seed = {
      [`teams/${TEAM}`]: baseTeam({
        memberMatchData: { "U-m2": { jerseyNumber: "7" } },
      }),
      "users/U-m1": baseUser("U-m1"),
      "users/U-m2": baseUser("U-m2"),
    };
    const { fake, call } = setup({ seed });
    const result = await call({ teamId: TEAM, jerseyNumber: "7", position: "" });
    expect(result).toEqual({ ok: true });
    expect(fake.get(`teams/${TEAM}`).memberMatchData["U-m1"].jerseyNumber).toBe("7");
  });

  test("allowDupJersey: true → 撞號也成功寫入", async () => {
    const seed = {
      [`teams/${TEAM}`]: baseTeam({
        allowDupJersey: true,
        memberMatchData: { "U-m2": { jerseyNumber: "7" } },
      }),
      "users/U-m1": baseUser("U-m1"),
      "users/U-m2": baseUser("U-m2"),
    };
    const { fake, call } = setup({ seed });
    const result = await call({ teamId: TEAM, jerseyNumber: "7", position: "" });
    expect(result).toEqual({ ok: true });
    expect(fake.get(`teams/${TEAM}`).memberMatchData["U-m1"].jerseyNumber).toBe("7");
  });

  test("allowDupJersey: false → 撞號丟 JERSEY_TAKEN（與既有案例同期望）", async () => {
    const seed = {
      [`teams/${TEAM}`]: baseTeam({
        allowDupJersey: false,
        memberMatchData: { "U-m2": { jerseyNumber: "7" } },
      }),
      "users/U-m1": baseUser("U-m1"),
      "users/U-m2": baseUser("U-m2"),
    };
    const { fake, call } = setup({ seed });
    const err = await rejection(call({ teamId: TEAM, jerseyNumber: "7", position: "" }));
    expect(err.code).toBe("already-exists");
    expect(err.message).toBe("JERSEY_TAKEN");
    expect(fake.writesTo("teams/")).toHaveLength(0);
  });

  test("欄位缺時不讀 roster：改成別的成員已用的號不增加 users 查詢", async () => {
    const seed = {
      [`teams/${TEAM}`]: baseTeam({
        memberMatchData: { "U-m2": { jerseyNumber: "7" } },
      }),
      "users/U-m1": baseUser("U-m1"),
      "users/U-m2": baseUser("U-m2"),
    };
    const { fake, call } = setup({ seed });
    const before = fake.state.queryPages;
    await call({ teamId: TEAM, jerseyNumber: "7", position: "" });
    const after = fake.state.queryPages;
    // resolveStrictUserIdentity 本身 2 次查詢；allowDupJersey 缺值時不查 roster，總數仍是 2。
    expect(after - before).toBe(2);
  });

  test("交易外讀到允許、交易內已改成不允許（主席剛關掉）→ 補查現任成員後重跑，仍擋重號", async () => {
    const seed = {
      [`teams/${TEAM}`]: baseTeam({
        memberMatchData: { "U-m2": { jerseyNumber: "7" } },
      }),
      "users/U-m1": baseUser("U-m1"),
      "users/U-m2": baseUser("U-m2"),
    };
    const { fake, call } = setup({ seed });
    const wrappedRun = fake.db.runTransaction;
    let runs = 0;
    fake.db.runTransaction = (cb) => {
      runs += 1;
      if (runs === 1) fake.touch(`teams/${TEAM}`, { allowDupJersey: false });
      return wrappedRun(cb);
    };
    const err = await rejection(call({ teamId: TEAM, jerseyNumber: "7", position: "" }));
    expect(runs).toBe(2);
    expect(err.code).toBe("already-exists");
    expect(err.message).toBe("JERSEY_TAKEN");
    expect(fake.writesTo("teams/")).toHaveLength(0);
  });

  test("交易外讀到不允許（已讀現任成員）、交易內已改成允許 → 依交易內的值放行，一次寫入（Opus 審查 P3-5）", async () => {
    const seed = {
      [`teams/${TEAM}`]: baseTeam({
        allowDupJersey: false,
        memberMatchData: { "U-m2": { jerseyNumber: "7" } },
      }),
      "users/U-m1": baseUser("U-m1"),
      "users/U-m2": baseUser("U-m2"),
    };
    const { fake, call } = setup({ seed });
    const wrappedRun = fake.db.runTransaction;
    let runs = 0;
    fake.db.runTransaction = (cb) => {
      runs += 1;
      if (runs === 1) fake.touch(`teams/${TEAM}`, { allowDupJersey: true });
      return wrappedRun(cb);
    };
    const result = await call({ teamId: TEAM, jerseyNumber: "7", position: "" });
    expect(result).toEqual({ ok: true });
    expect(runs).toBe(1);
    expect(fake.get(`teams/${TEAM}`).memberMatchData["U-m1"].jerseyNumber).toBe("7");
  });
});
