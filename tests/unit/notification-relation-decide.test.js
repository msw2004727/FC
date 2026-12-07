"use strict";

/**
 * 通知發送授權強化（第 2 批）：關係決策 decideRelation。
 * 查詢用 jest.fn 替身，分類與模式用真的 classifyRelation／relationMode（需要時注入 modeOf 驗證 enforce）。
 */

const { decideRelation } = require("../../functions/notification-relation-decide");
const { classifyRelation } = require("../../functions/notification-relation-table");
const { RELATION_ENFORCEMENT } = require("../../functions/notification-relation-enforcement");
const { memoByCtx } = require("../../functions/notification-relation-queries-shared");

const QUERY_NAMES = [
  "callerIsAuthenticated", "recipientIsCaller", "callerMayManageEvent", "recipientHasActiveRegistration",
  "callerIsApplicant", "recipientIsTeamStaff", "callerMayReviewJoin", "recipientIsReviewTarget",
  "callerMayAssignTeamRole", "recipientMatchesAssignment", "callerHasBroadcastPermission",
  "recipientRoleIsAdmin", "callerMatchesTournamentSource", "recipientInTournamentAudience",
  "callerBroadcastPermissionGap", "recipientMayReceiveTeamAssignment", "teamScopedDeliveryAllowed",
  "teamIsNotUserCreated", "teamJoinReviewScopeAllowed",
];
// 12-07 俱樂部統一：R4 改走 teamJoinReviewScopeAllowed，R5／R6 仍走 teamScopedDeliveryAllowed。
const scopeQueryOf = (source) => (String(source).startsWith("team_join_review") ? "teamJoinReviewScopeAllowed" : "teamScopedDeliveryAllowed");

// 預設：除了 gap 以外全部成立；overrides 以 true／false／Error 指定。
function makeQueries(overrides = {}) {
  const queries = {};
  QUERY_NAMES.forEach((name) => {
    const answer = Object.prototype.hasOwnProperty.call(overrides, name)
      ? overrides[name]
      : name !== "callerBroadcastPermissionGap";
    queries[name] = jest.fn(async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    });
  });
  return queries;
}

// 一般（非暫時性）查詢錯誤：用 gRPC 7。14／4／10 是 C4 白名單，會重試，另有專門測試。
const boom = () => Object.assign(new Error("7 PERMISSION_DENIED"), { code: 7 });
const enforceAll = () => "enforce";
const ctxBase = { callerUid: "uidA", callerRole: "user", recipientUid: "uidB", recipientFound: null, extra: {} };

function decide(source, keys, queries, options = {}) {
  return decideRelation({ source, keys, ctx: { ...ctxBase, ...(options.ctx || {}) }, queries, ...(options.inject || {}) });
}

function calledNames(queries) {
  return QUERY_NAMES.filter((name) => queries[name].mock.calls.length > 0);
}

describe("decideRelation 結果形狀", () => {
  test("每種結果都有 outcome／relationId／gate／reason／flags，gate 與 outcome 對應", async () => {
    const cases = [
      [await decide("template:welcome", {}, makeQueries()), "allow", null],
      [await decide("template:event_changed", {}, makeQueries()), "missing_key", "relation_missing_key"],
      [await decide("template:welcome", {}, makeQueries({ recipientIsCaller: false })), "deny", "relation_denied"],
      [await decide("target:all", {}, makeQueries({ callerHasBroadcastPermission: false, callerBroadcastPermissionGap: true })), "gap", "relation_permission_gap"],
      [await decide("template:waitlist_promoted", {}, makeQueries()), "record", "relation_missing_key"],
    ];
    cases.forEach(([result, outcome, gate]) => {
      expect(Object.keys(result).sort()).toEqual(["flags", "gate", "outcome", "reason", "relationId"]);
      expect(result.outcome).toBe(outcome);
      expect(result.gate).toBe(gate);
      expect(typeof result.reason).toBe("string");
      expect(typeof result.flags).toBe("object");
    });
  });

  test("結果不含關聯鍵的值、uid 值（flags 只有有沒有鍵）", async () => {
    const keys = { eventId: "ev-secret-123" };
    const queries = makeQueries({ callerMayManageEvent: false });
    const result = await decide("template:event_changed", keys, queries);
    const text = JSON.stringify(result);
    expect(text).not.toContain("ev-secret-123");
    expect(text).not.toContain("uidA");
    expect(text).not.toContain("uidB");
    expect(result.flags).toEqual({ hasEventId: true });
  });
});

describe("decideRelation 未知 source", () => {
  test("classify 回 null：record、reason unknown_source、relationId null、gate relation_missing_key，不查詢", async () => {
    const queries = makeQueries();
    const result = await decide("brand_new_source", {}, queries);
    expect(result).toEqual({
      outcome: "record",
      relationId: null,
      gate: "relation_missing_key",
      reason: "unknown_source",
      flags: {},
    });
    expect(calledNames(queries)).toEqual([]);
  });

  test("空白或非字串 source 也是 record／unknown_source（classify 回 null，行為仍照送）", async () => {
    const expected = {
      outcome: "record",
      relationId: null,
      gate: "relation_missing_key",
      reason: "unknown_source",
      flags: {},
    };
    expect(await decide("", {}, makeQueries())).toEqual(expected);
    expect(await decide(undefined, {}, makeQueries())).toEqual(expected);
  });
});

describe("decideRelation R0／R7（正式 enforce，沒有關聯鍵）", () => {
  const R0_SOURCES = ["client:line-push", "template:welcome", "template:signup_success", "template:cancel_signup", "event_cancel_signup:legacy"];

  test.each(R0_SOURCES)("R0 %s：呼叫者已登入且收件者是本人：allow，先查呼叫者再查收件者", async (source) => {
    const queries = makeQueries();
    const result = await decide(source, {}, queries);
    expect(result).toMatchObject({ outcome: "allow", relationId: "R0", gate: null });
    expect(calledNames(queries)).toEqual(["callerIsAuthenticated", "recipientIsCaller"]);
  });

  test("R0 收件者不是本人：deny（relation_denied）", async () => {
    const result = await decide("template:welcome", {}, makeQueries({ recipientIsCaller: false }));
    expect(result).toMatchObject({ outcome: "deny", relationId: "R0", gate: "relation_denied" });
  });

  test("R0 呼叫者條件不成立：deny，且不再查收件者", async () => {
    const queries = makeQueries({ callerIsAuthenticated: false });
    const result = await decide("client:line-push", {}, queries);
    expect(result.outcome).toBe("deny");
    expect(queries.recipientIsCaller).not.toHaveBeenCalled();
  });

  test("R0 查詢丟錯：deny，不是放行", async () => {
    const result = await decide("template:welcome", {}, makeQueries({ recipientIsCaller: boom() }));
    expect(result).toMatchObject({ outcome: "deny", relationId: "R0", gate: "relation_denied", reason: "query_error" });
  });

  test("查詢丟錯：flags.errCode 是固定格式短代碼（小寫與底線），不含錯誤訊息；gRPC 數字碼只收 14／4／10，其他數字為 unknown", async () => {
    const coded = (code) => Object.assign(new Error("secret detail uidSecret123"), { code });
    const cases = [["unavailable", "unavailable"], ["permission-denied", "permission_denied"], ["DEADLINE_EXCEEDED", "deadline_exceeded"], [14, "unavailable"], [4, "deadline_exceeded"], [10, "aborted"], [7, "unknown"], ["", "unknown"], ["12345", "unknown"]];
    for (const [code, expected] of cases) {
      const result = await decide("template:welcome", {}, makeQueries({ recipientIsCaller: coded(code) }));
      expect(result).toMatchObject({ outcome: "deny", reason: "query_error", flags: { errCode: expected } });
      expect(JSON.stringify(result)).not.toContain("secret detail");
    }
    const noCode = await decide("template:welcome", {}, makeQueries({ recipientIsCaller: new Error("x") }));
    expect(noCode.flags.errCode).toBe("unknown");
    const longCode = await decide("template:welcome", {}, makeQueries({ recipientIsCaller: coded("a-very-long-error-code-that-keeps-going-forever") }));
    expect(longCode.flags.errCode.length).toBeLessThanOrEqual(24);
  });

  test("errCode 經 relation log 輸出（符合 flags 的固定格式白名單）", () => {
    const { createRelationLogger } = require("../../functions/notification-relation-log");
    const logger = { warn: jest.fn() };
    const log = createRelationLogger({ logger, now: () => 1700000000000 });
    log({ gate: "relation_denied", relationId: "R0", reason: "query_error", flags: { errCode: "permission_denied" } }, { kind: "enqueue", callerUid: "uidA-long-uid-0001", source: "template:welcome" });
    expect(logger.warn).toHaveBeenCalledWith("[notificationGuards] gate triggered", expect.objectContaining({ gate: "relation_denied", reason: "query_error", errCode: "permission_denied" }));
  });

  test("R7 收件者不是 admin：deny；是 admin：allow", async () => {
    for (const source of ["template:role_application", "template:role_application:admins"]) {
      expect(await decide(source, {}, makeQueries({ recipientRoleIsAdmin: false }))).toMatchObject({ outcome: "deny", relationId: "R7" });
      expect(await decide(source, {}, makeQueries())).toMatchObject({ outcome: "allow", relationId: "R7" });
    }
  });

  test("R7 查詢丟錯：deny", async () => {
    const result = await decide("template:role_application", {}, makeQueries({ recipientRoleIsAdmin: boom() }));
    expect(result).toMatchObject({ outcome: "deny", relationId: "R7", reason: "query_error" });
  });

  test("template:event_cancelled 不走 R0（沒有 eventId 時是 R1 的缺鍵，不是 R0 的收件者檢查）", async () => {
    const queries = makeQueries({ recipientIsCaller: false });
    const result = await decide("template:event_cancelled", {}, queries);
    expect(result).toMatchObject({ outcome: "missing_key", relationId: "R1" });
    expect(queries.recipientIsCaller).not.toHaveBeenCalled();
  });
});

describe("客戶端欄位不參與（mode／pool 等）", () => {
  test("payload 帶 mode: log，R0 收件者不是本人仍 deny", async () => {
    const keys = { mode: "log", enforcement: "log", relationMode: "log", pool: "staff" };
    const result = await decide("template:welcome", keys, makeQueries({ recipientIsCaller: false }), {
      ctx: { mode: "log", extra: { mode: "log", enforcement: "log" } },
    });
    expect(result.outcome).toBe("deny");
  });

  test("payload 帶 mode: enforce，R1 缺 eventId 仍只是 missing_key", async () => {
    const result = await decide("template:event_changed", { mode: "enforce" }, makeQueries(), {
      ctx: { mode: "enforce", extra: { mode: "enforce", enforcement: "enforce" } },
    });
    expect(result.outcome).toBe("missing_key");
  });

  test("decideRelation 的頂層參數即使多塞 mode／enforcement 也不改變結果", async () => {
    const result = await decideRelation({
      source: "template:event_changed", keys: {}, ctx: ctxBase, queries: makeQueries(), mode: "enforce", enforcement: "enforce",
    });
    expect(result.outcome).toBe("missing_key");
  });

  test("模式只來自 modeOf(relationId)：以分類 id 呼叫，正式常數與 relationMode 一致", async () => {
    const modeOf = jest.fn(() => "log");
    await decide("template:event_changed", {}, makeQueries(), { inject: { modeOf } });
    expect(modeOf).toHaveBeenCalledWith("R1");
    expect(RELATION_ENFORCEMENT.R1).toBe("log");
  });

  test("modeOf 回傳 enforce 以外的值（含大小寫不同、undefined）一律當 log", async () => {
    for (const odd of ["ENFORCE", undefined, null, 1]) {
      const result = await decide("template:event_changed", {}, makeQueries(), { inject: { modeOf: () => odd } });
      expect(result.outcome).toBe("missing_key");
    }
  });

  test("關聯鍵只取自身屬性：原型上的 eventId 不算有帶鍵", async () => {
    const keys = Object.create({ eventId: "ev1" });
    const result = await decide("template:event_changed", keys, makeQueries());
    expect(result.outcome).toBe("missing_key");
  });

  test("非字串、空白的鍵值當缺鍵", async () => {
    for (const bad of [123, "   ", null, {}, ["ev1"]]) {
      const result = await decide("template:event_changed", { eventId: bad }, makeQueries());
      expect(result.outcome).toBe("missing_key");
    }
  });
});

describe("decideRelation R1（log：缺鍵放行；enforce：缺鍵拒絕）", () => {
  const SOURCES = ["template:event_changed", "template:event_cancelled", "template:event_relisted", "template:waitlist_demoted"];
  const keys = { eventId: "ev1" };

  test.each(SOURCES)("%s 常數 log、缺 eventId：missing_key，gate relation_missing_key，不查詢", async (source) => {
    const queries = makeQueries();
    const result = await decide(source, {}, queries);
    expect(result).toMatchObject({ outcome: "missing_key", relationId: "R1", gate: "relation_missing_key" });
    expect(result.flags).toEqual({ hasEventId: false });
    expect(calledNames(queries)).toEqual([]);
  });

  test("注入常數 enforce：R1 缺 eventId 變 deny", async () => {
    const result = await decide("template:event_changed", {}, makeQueries(), { inject: { modeOf: enforceAll } });
    expect(result).toMatchObject({ outcome: "deny", gate: "relation_denied", reason: "missing_key" });
  });

  test("鍵齊、呼叫者與收件者都成立：allow", async () => {
    const queries = makeQueries();
    const result = await decide("template:event_changed", keys, queries);
    expect(result).toMatchObject({ outcome: "allow", relationId: "R1", gate: null });
    expect(result.flags).toEqual({ hasEventId: true });
    expect(calledNames(queries)).toEqual(["callerMayManageEvent", "recipientHasActiveRegistration"]);
  });

  test("鍵齊、呼叫者不是管理者：兩種 mode 都 deny，不查收件者", async () => {
    for (const inject of [{}, { modeOf: enforceAll }]) {
      const queries = makeQueries({ callerMayManageEvent: false });
      const result = await decide("template:event_changed", keys, queries, { inject });
      expect(result).toMatchObject({ outcome: "deny", gate: "relation_denied", reason: "caller_not_allowed" });
      expect(queries.recipientHasActiveRegistration).not.toHaveBeenCalled();
    }
  });

  test("鍵齊、收件者沒有有效報名：兩種 mode 都 deny", async () => {
    for (const inject of [{}, { modeOf: enforceAll }]) {
      const result = await decide("template:event_changed", keys, makeQueries({ recipientHasActiveRegistration: false }), { inject });
      expect(result).toMatchObject({ outcome: "deny", reason: "recipient_not_in_relation" });
    }
  });

  test("鍵齊、查詢丟錯（呼叫者或收件者那一步）：兩種 mode 都 deny", async () => {
    for (const inject of [{}, { modeOf: enforceAll }]) {
      for (const name of ["callerMayManageEvent", "recipientHasActiveRegistration"]) {
        const result = await decide("template:event_changed", keys, makeQueries({ [name]: boom() }), { inject });
        expect(result).toMatchObject({ outcome: "deny", gate: "relation_denied", reason: "query_error" });
      }
    }
  });

  test("查詢收到的 ctx 帶有 source 與已清理的 keys，不含客戶端多塞的欄位", async () => {
    const queries = makeQueries();
    await decide("template:event_changed", { eventId: "ev1", junk: "x", mode: "log" }, queries);
    const received = queries.callerMayManageEvent.mock.calls[0][0];
    expect(received.source).toBe("template:event_changed");
    expect(received.keys).toEqual({ eventId: "ev1" });
    expect(received.callerUid).toBe("uidA");
  });
});

describe("decideRelation R3／R4／R8（log 缺鍵放行、鍵齊查無拒絕）", () => {
  test("R3 缺 teamId：missing_key；鍵齊：允許、呼叫者不合 deny、收件者不在 deny", async () => {
    expect(await decide("team_join_request", {}, makeQueries())).toMatchObject({ outcome: "missing_key", relationId: "R3" });
    const keys = { teamId: "t1" };
    expect(await decide("team_join_request", keys, makeQueries())).toMatchObject({ outcome: "allow", relationId: "R3" });
    expect(await decide("team_join_request", keys, makeQueries({ callerIsApplicant: false }))).toMatchObject({ outcome: "deny", reason: "caller_not_allowed" });
    expect(await decide("team_join_request", keys, makeQueries({ recipientIsTeamStaff: false }))).toMatchObject({ outcome: "deny", reason: "recipient_not_in_relation" });
    expect(await decide("team_join_request", keys, makeQueries({ recipientIsTeamStaff: boom() }))).toMatchObject({ outcome: "deny", reason: "query_error" });
  });

  // T-090f 顧問改裁 (a)：缺 applicantUid 不分模式成功略過、不查詢；只缺 teamId 時過俱樂部範圍（反查）後走舊路徑 missing_key。
  test("R4 缺 applicantUid：成功略過不查詢；有 applicantUid 缺 teamId：收斂通過後 missing_key", async () => {
    const source = "team_join_review:approve";
    for (const inject of [{}, { modeOf: enforceAll }]) {
      for (const keys of [{}, { teamId: "t1" }, { teamId: "t1", applicantUid: "  " }]) {
        const queries = makeQueries();
        expect(await decide(source, keys, queries, { inject }))
          .toMatchObject({ outcome: "skip", relationId: "R4", reason: "missing_applicant_uid" });
        expect(calledNames(queries)).toEqual([]);
      }
    }
    const noTeam = makeQueries();
    expect(await decide(source, { applicantUid: "uidB" }, noTeam)).toMatchObject({ outcome: "missing_key", relationId: "R4" });
    expect(calledNames(noTeam)).toEqual(["teamJoinReviewScopeAllowed"]);
    expect(await decide(source, { applicantUid: "uidB" }, makeQueries({ teamJoinReviewScopeAllowed: false })))
      .toMatchObject({ outcome: "skip", relationId: "R4", reason: "team_scope_not_member" });
    const full = { teamId: "t1", applicantUid: "uidB" };
    expect(await decide(source, full, makeQueries())).toMatchObject({ outcome: "allow", relationId: "R4" });
    expect(await decide(source, full, makeQueries({ callerMayReviewJoin: false }))).toMatchObject({ outcome: "deny" });
    expect(await decide(source, full, makeQueries({ recipientIsReviewTarget: false }))).toMatchObject({ outcome: "deny" });
    expect((await decide(source, {}, makeQueries())).flags).toEqual({ hasTeamId: false, hasApplicantUid: false });
  });

  test("R4 四個 source 都歸 R4", async () => {
    for (const source of ["team_join_review:approve", "team_join_review:reject", "team_join_review:broadcast:approve", "team_join_review:broadcast:reject"]) {
      expect((await decide(source, {}, makeQueries())).relationId).toBe("R4");
    }
  });

  test("R8 缺 tournamentId：missing_key；申請類另需 teamId", async () => {
    expect(await decide("tournament_review:approve", {}, makeQueries())).toMatchObject({ outcome: "missing_key", relationId: "R8" });
    expect(await decide("tournament_register_request", { tournamentId: "tr1" }, makeQueries())).toMatchObject({ outcome: "missing_key", relationId: "R8" });
    expect(await decide("tournament_register_request", { tournamentId: "tr1", teamId: "t1" }, makeQueries())).toMatchObject({ outcome: "allow" });
    expect(await decide("tournament_review:approve", { tournamentId: "tr1" }, makeQueries())).toMatchObject({ outcome: "allow" });
  });

  test("R8 呼叫者不合、收件者不在受眾、查詢丟錯：deny", async () => {
    const keys = { tournamentId: "tr1" };
    expect(await decide("tournament_review:approve", keys, makeQueries({ callerMatchesTournamentSource: false }))).toMatchObject({ outcome: "deny", relationId: "R8" });
    expect(await decide("tournament_review:approve", keys, makeQueries({ recipientInTournamentAudience: false }))).toMatchObject({ outcome: "deny" });
    expect(await decide("tournament_review:approve", keys, makeQueries({ callerMatchesTournamentSource: boom() }))).toMatchObject({ outcome: "deny", reason: "query_error" });
  });

  test("R3／R4／R8 注入 enforce 後缺鍵變 deny", async () => {
    for (const [source, keys] of [["team_join_request", {}], ["team_join_review:reject", { applicantUid: "uidB" }], ["tournament_review:approve", {}]]) {
      expect(await decide(source, keys, makeQueries(), { inject: { modeOf: enforceAll } })).toMatchObject({ outcome: "deny", gate: "relation_denied" });
    }
  });
});

describe("decideRelation R5", () => {
  const SOURCES = ["captain", "leader", "coach"].map((role) => `team_role_assignment:${role}`);
  const keys = { teamId: "t1" };

  // 測試同步更新（T-090f 顧問改裁，取代「R5 缺鍵一律略過」）：缺 teamId 先過俱樂部範圍（查詢層反查）；
  // 不通過略過，通過走舊路徑（log missing_key 放行、enforce deny）。
  test.each(SOURCES)("%s 缺 teamId：只查俱樂部範圍；不通過 skip，通過 log missing_key／enforce deny", async (source) => {
    for (const teamId of [undefined, null, "", "  ", 7, {}]) {
      const blocked = makeQueries({ teamScopedDeliveryAllowed: false });
      expect(await decide(source, { teamId }, blocked))
        .toMatchObject({ outcome: "skip", relationId: "R5", reason: "team_scope_not_member" });
      expect(calledNames(blocked)).toEqual(["teamScopedDeliveryAllowed"]);
      const legacy = makeQueries();
      expect(await decide(source, { teamId }, legacy))
        .toMatchObject({ outcome: "missing_key", relationId: "R5", reason: "missing_key" });
      expect(calledNames(legacy)).toEqual(["teamScopedDeliveryAllowed"]);
      expect(await decide(source, { teamId }, makeQueries(), { inject: { modeOf: enforceAll } }))
        .toMatchObject({ outcome: "deny", relationId: "R5", reason: "missing_key" });
    }
  });

  test.each(SOURCES)("%s 鍵齊、收件者在欄位：allow", async (source) => {
    const result = await decide(source, keys, makeQueries());
    expect(result).toMatchObject({ outcome: "allow", relationId: "R5", gate: null });
  });

  test.each(SOURCES)("%s 鍵齊但收件者不在欄位、常數 log：record（放行），relation_missing_key + fieldMismatch，不是 relation_denied", async (source) => {
    const result = await decide(source, keys, makeQueries({ recipientMatchesAssignment: false }));
    expect(result).toMatchObject({ outcome: "record", relationId: "R5", gate: "relation_missing_key", reason: "field_mismatch" });
    expect(result.flags.fieldMismatch).toBe(true);
  });

  test.each(SOURCES)("%s 同一事實注入 enforce：deny", async (source) => {
    const result = await decide(source, keys, makeQueries({ recipientMatchesAssignment: false }), { inject: { modeOf: enforceAll } });
    expect(result).toMatchObject({ outcome: "deny", gate: "relation_denied" });
  });

  // 測試同步更新（T-090b 審查 P1，取代「R5 呼叫者不是幹部：兩種 mode 都 deny」）：
  // log 模式下非自建俱樂部改 record（與 field_mismatch 一致）；自建俱樂部、enforce、查詢缺失仍 deny。
  test("R5 呼叫者不是幹部：enforce 一律 deny；log 自建俱樂部 deny、非自建 record（callerNotAllowed）；查詢丟錯 deny", async () => {
    for (const legacy of [true, false]) {
      const result = await decide(SOURCES[0], keys,
        makeQueries({ callerMayAssignTeamRole: false, teamIsNotUserCreated: legacy }), { inject: { modeOf: enforceAll } });
      expect(result).toMatchObject({ outcome: "deny", reason: "caller_not_allowed" });
    }
    const enforced = makeQueries({ callerMayAssignTeamRole: false });
    await decide(SOURCES[0], keys, enforced, { inject: { modeOf: enforceAll } });
    expect(enforced.teamIsNotUserCreated).not.toHaveBeenCalled();
    for (const source of SOURCES) {
      const own = makeQueries({ callerMayAssignTeamRole: false, teamIsNotUserCreated: false });
      expect(await decide(source, keys, own)).toMatchObject({ outcome: "deny", gate: "relation_denied", reason: "caller_not_allowed" });
      const legacy = makeQueries({ callerMayAssignTeamRole: false });
      const result = await decide(source, keys, legacy);
      expect(result).toMatchObject({ outcome: "record", relationId: "R5", gate: "relation_missing_key", reason: "caller_not_allowed" });
      expect(result.flags.callerNotAllowed).toBe(true);
      expect(legacy.recipientMatchesAssignment).not.toHaveBeenCalled();
    }
    expect(await decide(SOURCES[1], keys, makeQueries({ recipientMatchesAssignment: boom() }))).toMatchObject({ outcome: "deny", reason: "query_error" });
  });

  test("R5 log 呼叫者不合：非自建判斷丟錯 deny、查詢缺失 fail closed、truthy 非 true 不算", async () => {
    expect(await decide(SOURCES[0], keys, makeQueries({ callerMayAssignTeamRole: false, teamIsNotUserCreated: boom() })))
      .toMatchObject({ outcome: "deny", reason: "query_error" });
    const missing = makeQueries({ callerMayAssignTeamRole: false });
    delete missing.teamIsNotUserCreated;
    expect(await decide(SOURCES[0], keys, missing)).toMatchObject({ outcome: "deny", reason: "caller_not_allowed" });
    expect(await decide(SOURCES[0], keys, makeQueries({ callerMayAssignTeamRole: false, teamIsNotUserCreated: "yes" })))
      .toMatchObject({ outcome: "deny", reason: "caller_not_allowed" });
  });

  test("R3／R4 呼叫者不合不套用非自建 record（只限 R5）", async () => {
    const r3 = makeQueries({ callerIsApplicant: false });
    expect(await decide("team_join_request", { teamId: "t1" }, r3)).toMatchObject({ outcome: "deny", reason: "caller_not_allowed" });
    const r4 = makeQueries({ callerMayReviewJoin: false });
    expect(await decide("team_join_review:approve", { teamId: "t1", applicantUid: "uidB" }, r4))
      .toMatchObject({ outcome: "deny", reason: "caller_not_allowed" });
    expect(r3.teamIsNotUserCreated).not.toHaveBeenCalled();
    expect(r4.teamIsNotUserCreated).not.toHaveBeenCalled();
  });

  test("決策把指派角色放進 ctx.assignmentRole 交給查詢", async () => {
    const queries = makeQueries();
    await decide("team_role_assignment:leader", keys, queries);
    expect(queries.recipientMatchesAssignment.mock.calls[0][0].assignmentRole).toBe("leader");
  });

  // T-090f B3：取代「鍵齊即 record、不查詢」；member 鍵齊也要先過俱樂部範圍收斂，不查指派欄位。
  test("member：缺 teamId 收斂不通過略過、通過走舊路徑；鍵齊只查俱樂部範圍收斂，通過 record、不通過 skip", async () => {
    for (const inject of [{}, { modeOf: enforceAll }]) {
      const missing = makeQueries({ teamScopedDeliveryAllowed: false });
      expect(await decide("team_role_assignment:member", {}, missing, { inject }))
        .toMatchObject({ outcome: "skip", relationId: "R5", reason: "team_scope_not_member" });
      expect(calledNames(missing)).toEqual(["teamScopedDeliveryAllowed"]);
      expect(await decide("team_role_assignment:member", {}, makeQueries(), { inject }))
        .toMatchObject(inject.modeOf ? { outcome: "deny", reason: "missing_key" } : { outcome: "missing_key" });
      for (const scoped of [true, false]) {
        const queries = makeQueries({
          callerMayAssignTeamRole: false, recipientMatchesAssignment: false, teamScopedDeliveryAllowed: scoped,
        });
        const result = await decide("team_role_assignment:member", keys, queries, { inject });
        expect(result).toMatchObject(scoped
          ? { outcome: "record", relationId: "R5", gate: "relation_missing_key" }
          : { outcome: "skip", relationId: "R5", reason: "team_scope_not_member" });
        if (scoped) expect(result.flags.memberQuery).toBe("unverified");
        expect(calledNames(queries)).toEqual(["teamScopedDeliveryAllowed"]);
      }
    }
  });

  test("template:role_upgrade 有 teamId 走 R5；assignmentRole 缺或無效當缺鍵（舊路徑 missing_key）；member 為 record", async () => {
    const source = "template:role_upgrade";
    expect(await decide(source, { teamId: "t1" }, makeQueries())).toMatchObject({ outcome: "missing_key", relationId: "R5" });
    expect((await decide(source, { teamId: "t1" }, makeQueries())).flags).toEqual({ hasTeamId: true, hasAssignmentRole: false });
    expect(await decide(source, { teamId: "t1", assignmentRole: "king" }, makeQueries())).toMatchObject({ outcome: "missing_key" });
    expect(await decide(source, { teamId: "t1" }, makeQueries({ teamScopedDeliveryAllowed: false })))
      .toMatchObject({ outcome: "skip", reason: "team_scope_not_member" });
    expect(await decide(source, { teamId: "t1", assignmentRole: "captain" }, makeQueries())).toMatchObject({ outcome: "allow", relationId: "R5" });
    expect(await decide(source, { teamId: "t1", assignmentRole: "coach" }, makeQueries({ recipientMatchesAssignment: false }))).toMatchObject({ outcome: "record" });
    expect(await decide(source, { teamId: "t1", assignmentRole: "member" }, makeQueries())).toMatchObject({ outcome: "record" });
  });
});

describe("decideRelation R6", () => {
  const source = "target:all";

  test("Rules 對齊成立：allow，不查差距", async () => {
    const queries = makeQueries();
    const result = await decide(source, {}, queries);
    expect(result).toMatchObject({ outcome: "allow", relationId: "R6", gate: null });
    expect(queries.callerBroadcastPermissionGap).not.toHaveBeenCalled();
  });

  test("舊路徑會過、對齊不會過：gap（放行），gate relation_permission_gap", async () => {
    const queries = makeQueries({ callerHasBroadcastPermission: false, callerBroadcastPermissionGap: true });
    const result = await decide(source, {}, queries);
    expect(result).toMatchObject({ outcome: "gap", relationId: "R6", gate: "relation_permission_gap" });
  });

  test("兩者都不成立（文件有清單但沒有該碼）：log 放行且不是 gap", async () => {
    const queries = makeQueries({ callerHasBroadcastPermission: false, callerBroadcastPermissionGap: false });
    const result = await decide(source, {}, queries);
    expect(result).toMatchObject({ outcome: "allow", relationId: "R6", gate: null });
  });

  test("注入 enforce：對齊不成立時 deny（有無差距都拒）", async () => {
    for (const gap of [true, false]) {
      const queries = makeQueries({ callerHasBroadcastPermission: false, callerBroadcastPermissionGap: gap });
      const result = await decide(source, {}, queries, { inject: { modeOf: enforceAll } });
      expect(result).toMatchObject({ outcome: "deny", gate: "relation_denied" });
    }
    expect((await decide(source, {}, makeQueries(), { inject: { modeOf: enforceAll } })).outcome).toBe("allow");
  });

  test("讀權限文件丟錯（對齊或差距那一步）：deny，不放行", async () => {
    expect(await decide(source, {}, makeQueries({ callerHasBroadcastPermission: boom() }))).toMatchObject({ outcome: "deny", reason: "query_error" });
    const gapErr = makeQueries({ callerHasBroadcastPermission: false, callerBroadcastPermissionGap: boom() });
    expect(await decide(source, {}, gapErr)).toMatchObject({ outcome: "deny", reason: "query_error" });
  });

  test("target:* 任意後綴都歸 R6", async () => {
    expect((await decide("target:team", {}, makeQueries())).relationId).toBe("R6");
  });

  describe("template:role_upgrade 三種情況", () => {
    const roleUpgrade = "template:role_upgrade";

    test("有 teamId：走 R5（不走 R6）", async () => {
      const queries = makeQueries();
      const result = await decide(roleUpgrade, { teamId: "t1", assignmentRole: "captain" }, queries);
      expect(result.relationId).toBe("R5");
      expect(queries.callerHasBroadcastPermission).not.toHaveBeenCalled();
    });

    test("無 teamId、admin.users.change_role 對齊成立：R6 allow", async () => {
      const result = await decide(roleUpgrade, {}, makeQueries());
      expect(result).toMatchObject({ outcome: "allow", relationId: "R6" });
    });

    test("無 teamId、權限碼不成立、俱樂部範圍（反查）通過：record（relation_missing_key 放行），不是 gap，不查差距", async () => {
      const queries = makeQueries({ callerHasBroadcastPermission: false, callerBroadcastPermissionGap: true });
      const result = await decide(roleUpgrade, {}, queries);
      expect(result).toMatchObject({ outcome: "record", relationId: "R6", gate: "relation_missing_key" });
      expect(calledNames(queries)).toEqual(["callerHasBroadcastPermission", "teamScopedDeliveryAllowed"]);
    });

    test("無 teamId、權限碼不成立、R6 注入 enforce：deny", async () => {
      const queries = makeQueries({ callerHasBroadcastPermission: false });
      expect(await decide(roleUpgrade, {}, queries, { inject: { modeOf: enforceAll } })).toMatchObject({ outcome: "deny" });
    });
  });
});

describe("decideRelation R2／R9／client:unknown／unclassified（只記錄）", () => {
  test("R2 template:waitlist_promoted：record，不查詢；注入 enforce 才 deny", async () => {
    const queries = makeQueries();
    const result = await decide("template:waitlist_promoted", {}, queries);
    expect(result).toMatchObject({ outcome: "record", relationId: "R2", gate: "relation_missing_key" });
    expect(calledNames(queries)).toEqual([]);
    expect(await decide("template:waitlist_promoted", {}, makeQueries(), { inject: { modeOf: enforceAll } })).toMatchObject({ outcome: "deny" });
  });

  test.each(["edu_checkin", "edu_reminder", "edu_report", "edu_student_review:approve", "edu_student_review:reject"])(
    "R9 %s：record，不查詢；注入 enforce 才 deny",
    async (source) => {
      const queries = makeQueries({ callerIsAuthenticated: false });
      expect(await decide(source, {}, queries)).toMatchObject({ outcome: "record", relationId: "R9" });
      expect(calledNames(queries)).toEqual([]);
      expect(await decide(source, {}, makeQueries(), { inject: { modeOf: enforceAll } })).toMatchObject({ outcome: "deny", relationId: "R9" });
    },
  );

  test("client:unknown 收件者不是本人：record + clientUnknown，放行；是本人：allow", async () => {
    const other = await decide("client:unknown", {}, makeQueries({ recipientIsCaller: false }));
    expect(other).toMatchObject({ outcome: "record", relationId: "client_unknown", gate: "relation_missing_key" });
    expect(other.flags).toEqual({ clientUnknown: true });
    const self = await decide("client:unknown", {}, makeQueries());
    expect(self).toMatchObject({ outcome: "allow", relationId: "client_unknown", gate: null });
  });

  test("client:unknown 不進 R0：即使 R0 是 enforce 也不拒絕；查詢丟錯也只記錄", async () => {
    const result = await decide("client:unknown", {}, makeQueries({ recipientIsCaller: false }), { inject: { modeOf: enforceAll } });
    expect(result.outcome).toBe("record");
    expect((await decide("client:unknown", {}, makeQueries({ recipientIsCaller: boom() }))).outcome).toBe("record");
  });

  test("unclassified（已知格式但表裡沒有）：record，不查詢", async () => {
    expect(classifyRelation("template:welcome:admins", {})?.id).toBe("unclassified");
    const queries = makeQueries();
    expect(await decide("template:welcome:admins", {}, queries)).toMatchObject({ outcome: "record", relationId: "unclassified" });
    expect(calledNames(queries)).toEqual([]);
  });
});

describe("decideRelation fail-closed 邊界", () => {
  test("查詢物件缺少需要的函式：deny", async () => {
    const queries = makeQueries();
    delete queries.recipientIsCaller;
    expect(await decide("template:welcome", {}, queries)).toMatchObject({ outcome: "deny", reason: "query_missing" });
    expect(await decide("template:welcome", {}, undefined)).toMatchObject({ outcome: "deny" });
  });

  test("查詢函式只在原型鏈上（不是自身屬性）也視為缺失", async () => {
    const queries = Object.create(makeQueries());
    expect(await decide("template:welcome", {}, queries)).toMatchObject({ outcome: "deny", reason: "query_missing" });
  });

  test("查詢回傳 truthy 但不是 true（例如物件、字串）不算成立", async () => {
    expect(await decide("template:welcome", {}, makeQueries({ recipientIsCaller: "yes" }))).toMatchObject({ outcome: "deny" });
    expect(await decide("template:welcome", {}, makeQueries({ callerIsAuthenticated: {} }))).toMatchObject({ outcome: "deny" });
    expect(await decide("target:all", {}, makeQueries({ callerHasBroadcastPermission: 1, callerBroadcastPermissionGap: false }))).toMatchObject({ outcome: "allow", reason: "not_aligned_log_mode" });
  });

  test("classify 或 modeOf 丟例外：deny（不是放行）", async () => {
    const boomFn = () => { throw new Error("bug"); };
    expect(await decide("template:welcome", {}, makeQueries(), { inject: { classify: boomFn } })).toMatchObject({ outcome: "deny", relationId: null });
    expect(await decide("template:welcome", {}, makeQueries(), { inject: { modeOf: boomFn } })).toMatchObject({ outcome: "deny", relationId: "R0" });
  });

  test("ctx 缺失也不丟例外；沒有呼叫者資訊時由查詢決定（這裡查詢回 false → deny）", async () => {
    const queries = makeQueries({ callerIsAuthenticated: false });
    const result = await decideRelation({ source: "template:welcome", keys: undefined, ctx: undefined, queries });
    expect(result.outcome).toBe("deny");
  });
});

describe("T-090f R5 非成員靜默略過", () => {
  test.each(["log", "enforce"])("模式 %s 都略過，不走 log-only 放行", async (mode) => {
    const queries = makeQueries({ recipientMayReceiveTeamAssignment: false });
    expect(await decide("team_role_assignment:coach", { teamId: "t1" }, queries,
      { inject: { modeOf: () => mode } })).toMatchObject({
      outcome: "skip", reason: "recipient_not_team_member", relationId: "R5",
    });
    expect(queries.recipientMatchesAssignment).not.toHaveBeenCalled();
  });
  test("成員查詢失敗仍 deny；查詢缺失 fail closed", async () => {
    expect(await decide("team_role_assignment:captain", { teamId: "t1" },
      makeQueries({ recipientMayReceiveTeamAssignment: boom() }))).toMatchObject({
      outcome: "deny", reason: "query_error",
    });
    const queries = makeQueries();
    delete queries.recipientMayReceiveTeamAssignment;
    expect(await decide("team_role_assignment:captain", { teamId: "t1" }, queries)).toMatchObject({
      outcome: "deny", reason: "query_missing",
    });
  });
});

describe("T-090f B3 俱樂部範圍收斂（不信 source／template 分類）", () => {
  const notScoped = () => makeQueries({ teamScopedDeliveryAllowed: false, teamJoinReviewScopeAllowed: false });
  test.each([
    ["team_role_assignment:member", { teamId: "t1" }],
    ["team_role_assignment:coach", { teamId: "t1" }],
    ["template:role_upgrade", { teamId: "t1", assignmentRole: "member" }],
    ["team_join_review:approve", { teamId: "t1", applicantUid: "uidB" }],
    ["team_join_review:reject", { teamId: "t1", applicantUid: "uidB" }],
    ["team_join_review:broadcast:approve", { teamId: "t1", applicantUid: "uidB" }],
    ["team_join_review:approve", { applicantUid: "uidB" }],
    ["team_role_assignment:coach", {}],
  ])("%s %j 收斂不通過：成功略過，不查原關係", async (source, keys) => {
    const queries = notScoped();
    expect(await decide(source, keys, queries)).toMatchObject({ outcome: "skip", reason: "team_scope_not_member" });
    expect(calledNames(queries)).toEqual([scopeQueryOf(source)]);
  });
  test("template:role_upgrade 省略 teamId、無 change_role：收斂不通過略過；通過照舊 record；change_role 對齊 allow", async () => {
    const skipped = makeQueries({ callerHasBroadcastPermission: false, teamScopedDeliveryAllowed: false });
    expect(await decide("template:role_upgrade", {}, skipped))
      .toMatchObject({ outcome: "skip", relationId: "R6", reason: "team_scope_unconfirmed" });
    const legacy = makeQueries({ callerHasBroadcastPermission: false });
    expect(await decide("template:role_upgrade", {}, legacy))
      .toMatchObject({ outcome: "record", relationId: "R6", reason: "role_upgrade_no_permission" });
    expect(await decide("template:role_upgrade", {}, makeQueries({ teamScopedDeliveryAllowed: false })))
      .toMatchObject({ outcome: "allow", relationId: "R6" });
  });
  // T-090f 顧問改裁：決策層不看呼叫者角色；缺 teamId 的結果只由俱樂部範圍查詢（反查）決定，不再有「教練以上推定」。
  test.each(["user", "coach", "captain", "admin", "super_admin"])("呼叫者角色 %s 缺 teamId：結果只看收斂查詢", async (role) => {
    const ctx = { callerRole: role };
    for (const [source, keys, legacyOutcome] of [
      ["team_join_review:reject", { applicantUid: "uidB" }, "missing_key"],
      ["team_role_assignment:coach", {}, "missing_key"],
      ["team_role_assignment:member", {}, "missing_key"],
    ]) {
      const blocked = makeQueries({ teamScopedDeliveryAllowed: false, teamJoinReviewScopeAllowed: false });
      expect(await decide(source, keys, blocked, { ctx })).toMatchObject({ outcome: "skip", reason: "team_scope_not_member" });
      expect(calledNames(blocked)).toEqual([scopeQueryOf(source)]);
      expect(await decide(source, keys, makeQueries(), { ctx })).toMatchObject({ outcome: legacyOutcome });
    }
    const noApplicant = makeQueries();
    expect(await decide("team_join_review:broadcast:approve", {}, noApplicant, { ctx }))
      .toMatchObject({ outcome: "skip", reason: "missing_applicant_uid" });
    expect(calledNames(noApplicant)).toEqual([]);
  });
  test("收斂通過時 R4／R5 結果與原本一致", async () => {
    expect(await decide("team_join_review:approve", { teamId: "t1", applicantUid: "uidB" }, makeQueries()))
      .toMatchObject({ outcome: "allow", relationId: "R4" });
    expect(await decide("team_join_review:approve", { applicantUid: "uidB" }, makeQueries()))
      .toMatchObject({ outcome: "missing_key", relationId: "R4" });
    expect(await decide("team_role_assignment:coach", { teamId: "t1" }, makeQueries()))
      .toMatchObject({ outcome: "allow", relationId: "R5" });
  });
  test("收斂查詢丟錯 deny；查詢缺失 fail closed；R3 不套用", async () => {
    expect(await decide("team_join_review:approve", { teamId: "t1", applicantUid: "uidB" },
      makeQueries({ teamJoinReviewScopeAllowed: boom() }))).toMatchObject({ outcome: "deny", reason: "query_error" });
    // R4 查詢缺失也 fail closed。
    const noJoinScope = makeQueries(); delete noJoinScope.teamJoinReviewScopeAllowed;
    expect(await decide("team_join_review:reject", { teamId: "t1", applicantUid: "uidB" }, noJoinScope))
      .toMatchObject({ outcome: "deny", reason: "query_missing" });
    for (const [source, keys] of [["team_role_assignment:member", { teamId: "t1" }], ["template:role_upgrade", {}]]) {
      const queries = makeQueries({ callerHasBroadcastPermission: false });
      delete queries.teamScopedDeliveryAllowed;
      expect(await decide(source, keys, queries)).toMatchObject({ outcome: "deny", reason: "query_missing" });
    }
    const r3 = notScoped();
    expect(await decide("team_join_request", { teamId: "t1" }, r3)).toMatchObject({ outcome: "allow", relationId: "R3" });
    expect(r3.teamScopedDeliveryAllowed).not.toHaveBeenCalled();
  });
});

describe("decideRelation query_error 暫時性重試（顧問 §3.180）", () => {
  const source = "template:event_changed";
  const keys = { eventId: "ev1" };
  const TRANSIENT = ["unavailable", "deadline_exceeded", "aborted"];

  function queryError(code) {
    return Object.assign(new Error("query failed"), { code });
  }

  // 查詢函式本身用 memoByCtx。reads 是內層真正執行的次數；沿用同一個 ctx 時不會增加。
  function memoizedQuery(run) {
    const seen = [];
    let reads = 0;
    const fn = memoByCtx(async (got) => {
      reads += 1;
      seen.push(got);
      return run(reads, got);
    });
    return { fn, seen, reads: () => reads };
  }

  function installCaller(queries, run) {
    const probe = memoizedQuery(run);
    queries.callerMayManageEvent = probe.fn;
    return probe;
  }

  describe("log 模式（R1 常數）", () => {
    test.each(TRANSIENT)("%s 兩次：record、reason query_error、errCode、retried，不是 missing_key", async (code) => {
      const queries = makeQueries();
      const probe = installCaller(queries, () => { throw queryError(code); });
      const result = await decide(source, keys, queries);
      expect(result).toEqual({
        outcome: "record",
        relationId: "R1",
        gate: "relation_missing_key",
        reason: "query_error",
        flags: { errCode: code, retried: true },
      });
      expect(result.reason).not.toBe("missing_key");
      expect(probe.reads()).toBe(2);
      expect(probe.seen[0]).not.toBe(probe.seen[1]);
      expect(queries.recipientHasActiveRegistration).not.toHaveBeenCalled();
    });

    test.each(TRANSIENT)("%s 一次後查詢成功：照重試結果 allow", async (code) => {
      const queries = makeQueries();
      const probe = installCaller(queries, (reads) => {
        if (reads === 1) throw queryError(code);
        return true;
      });
      const result = await decide(source, keys, queries);
      expect(result).toMatchObject({ outcome: "allow", relationId: "R1", gate: null, reason: "ok" });
      expect(result.flags).toEqual({ hasEventId: true });
      expect(probe.reads()).toBe(2);
      expect(probe.seen[0]).not.toBe(probe.seen[1]);
      expect(queries.recipientHasActiveRegistration).toHaveBeenCalledTimes(1);
    });

    test("unavailable 一次後呼叫者不合：照重試結果 deny，不是 record", async () => {
      const queries = makeQueries();
      const probe = installCaller(queries, (reads) => {
        if (reads === 1) throw queryError("unavailable");
        return false;
      });
      const result = await decide(source, keys, queries);
      expect(result).toMatchObject({ outcome: "deny", relationId: "R1", reason: "caller_not_allowed" });
      expect(probe.reads()).toBe(2);
      expect(queries.recipientHasActiveRegistration).not.toHaveBeenCalled();
    });

    test("DEADLINE-EXCEEDED 經 errCodeOf 正規化後也會重試", async () => {
      const queries = makeQueries();
      const probe = installCaller(queries, () => { throw queryError("DEADLINE-EXCEEDED"); });
      const result = await decide(source, keys, queries);
      expect(result).toMatchObject({
        outcome: "record", reason: "query_error", flags: { errCode: "deadline_exceeded", retried: true },
      });
      expect(probe.reads()).toBe(2);
    });

    test("permission-denied：deny 且只查一次", async () => {
      const queries = makeQueries();
      queries.recipientHasActiveRegistration = jest.fn(async () => { throw queryError("permission-denied"); });
      const result = await decide(source, keys, queries);
      expect(result).toEqual({
        outcome: "deny",
        relationId: "R1",
        gate: "relation_denied",
        reason: "query_error",
        flags: { errCode: "permission_denied" },
      });
      expect(queries.callerMayManageEvent).toHaveBeenCalledTimes(1);
      expect(queries.recipientHasActiveRegistration).toHaveBeenCalledTimes(1);
    });

    test.each([[14, "unavailable"], [4, "deadline_exceeded"], [10, "aborted"]])(
      "gRPC 數字碼 %s（Admin SDK 形狀）兩次：record，errCode %s、retried", async (num, code) => {
        const queries = makeQueries();
        const probe = installCaller(queries, () => { throw queryError(num); });
        const result = await decide(source, keys, queries);
        expect(result).toMatchObject({ outcome: "record", reason: "query_error", flags: { errCode: code, retried: true } });
        expect(probe.reads()).toBe(2);
      });

    test("未知錯誤（沒有 code、白名單外數字 7／2、firestore/unavailable）：deny 且只查一次", async () => {
      for (const error of [new Error("x"), queryError(7), queryError(2), queryError("firestore/unavailable")]) {
        const queries = makeQueries();
        queries.recipientHasActiveRegistration = jest.fn(async () => { throw error; });
        const result = await decide(source, keys, queries);
        expect(result.outcome).toBe("deny");
        expect(result.reason).toBe("query_error");
        expect(result.flags.retried).toBeUndefined();
        expect(queries.callerMayManageEvent).toHaveBeenCalledTimes(1);
        expect(queries.recipientHasActiveRegistration).toHaveBeenCalledTimes(1);
      }
    });

    test("第一次 unavailable、第二次 permission-denied：deny，不 record", async () => {
      const queries = makeQueries();
      const probe = installCaller(queries, (reads) => {
        if (reads === 1) throw queryError("unavailable");
        throw queryError("permission-denied");
      });
      const result = await decide(source, keys, queries);
      expect(result).toEqual({
        outcome: "deny",
        relationId: "R1",
        gate: "relation_denied",
        reason: "query_error",
        flags: { errCode: "permission_denied" },
      });
      expect(probe.reads()).toBe(2);
    });
  });

  describe("enforce 模式", () => {
    const inject = { modeOf: enforceAll };

    test.each(TRANSIENT)("%s 兩次：deny，不是 record", async (code) => {
      const queries = makeQueries();
      const probe = installCaller(queries, () => { throw queryError(code); });
      const result = await decide(source, keys, queries, { inject });
      expect(result).toEqual({
        outcome: "deny",
        relationId: "R1",
        gate: "relation_denied",
        reason: "query_error",
        flags: { errCode: code, retried: true },
      });
      expect(probe.reads()).toBe(2);
      expect(probe.seen[0]).not.toBe(probe.seen[1]);
    });

    test.each(TRANSIENT)("%s 一次後成功：allow", async (code) => {
      const queries = makeQueries();
      const probe = installCaller(queries, (reads) => {
        if (reads === 1) throw queryError(code);
        return true;
      });
      const result = await decide(source, keys, queries, { inject });
      expect(result).toMatchObject({ outcome: "allow", relationId: "R1", gate: null, reason: "ok" });
      expect(probe.reads()).toBe(2);
    });

    test("非暫時性 permission-denied：deny 且不重試", async () => {
      const queries = makeQueries();
      queries.recipientHasActiveRegistration = jest.fn(async () => { throw queryError("permission-denied"); });
      const result = await decide(source, keys, queries, { inject });
      expect(result).toMatchObject({ outcome: "deny", reason: "query_error", flags: { errCode: "permission_denied" } });
      expect(result.flags.retried).toBeUndefined();
      expect(queries.callerMayManageEvent).toHaveBeenCalledTimes(1);
      expect(queries.recipientHasActiveRegistration).toHaveBeenCalledTimes(1);
    });

    test("未知錯誤：deny 且不重試", async () => {
      const queries = makeQueries();
      queries.recipientHasActiveRegistration = jest.fn(async () => { throw new Error("x"); });
      const result = await decide(source, keys, queries, { inject });
      expect(result).toMatchObject({ outcome: "deny", reason: "query_error", flags: { errCode: "unknown" } });
      expect(queries.callerMayManageEvent).toHaveBeenCalledTimes(1);
      expect(queries.recipientHasActiveRegistration).toHaveBeenCalledTimes(1);
    });
  });

  test("重試用新 ctx：memo 不會回放第一次的失敗 promise（內層計數＝2）", async () => {
    const queries = makeQueries();
    const probe = installCaller(queries, (reads) => {
      if (reads === 1) throw queryError("unavailable");
      return true;
    });
    const result = await decide(source, keys, queries);
    expect(result.outcome).toBe("allow");
    expect(probe.reads()).toBe(2);
    expect(probe.seen).toHaveLength(2);
    expect(probe.seen[0]).not.toBe(probe.seen[1]);
  });

  describe("relationId null／R0／R7 維持 deny，不重試", () => {
    test("R0 unavailable：即使第二次會成功也 deny，只查一次", async () => {
      let reads = 0;
      const queries = makeQueries();
      queries.recipientIsCaller = jest.fn(async () => {
        reads += 1;
        if (reads === 1) throw queryError("unavailable");
        return true;
      });
      const result = await decide("template:welcome", {}, queries);
      expect(result).toEqual({
        outcome: "deny",
        relationId: "R0",
        gate: "relation_denied",
        reason: "query_error",
        flags: { errCode: "unavailable" },
      });
      expect(reads).toBe(1);
      expect(queries.callerIsAuthenticated).toHaveBeenCalledTimes(1);
    });

    test("R0 即使 modeOf 注入成 log，暫時性錯誤仍 deny 且不重試", async () => {
      let reads = 0;
      const queries = makeQueries();
      queries.recipientIsCaller = jest.fn(async () => {
        reads += 1;
        throw queryError("aborted");
      });
      const result = await decide("template:welcome", {}, queries, { inject: { modeOf: () => "log" } });
      expect(result).toMatchObject({ outcome: "deny", relationId: "R0", reason: "query_error" });
      expect(result.outcome).not.toBe("record");
      expect(reads).toBe(1);
    });

    test("R7 unavailable：不重試，仍 deny", async () => {
      let reads = 0;
      const queries = makeQueries();
      queries.recipientRoleIsAdmin = jest.fn(async () => {
        reads += 1;
        if (reads === 1) throw queryError("deadline_exceeded");
        return true;
      });
      const result = await decide("template:role_application", {}, queries);
      expect(result).toMatchObject({ outcome: "deny", relationId: "R7", reason: "query_error", flags: { errCode: "deadline_exceeded" } });
      expect(result.flags.retried).toBeUndefined();
      expect(reads).toBe(1);
    });

    test("classify 丟暫時性錯誤：relationId null，deny，不重試", async () => {
      let reads = 0;
      const classify = () => {
        reads += 1;
        throw queryError("unavailable");
      };
      const queries = makeQueries();
      const result = await decide("template:welcome", {}, queries, { inject: { classify } });
      expect(result).toEqual({
        outcome: "deny",
        relationId: null,
        gate: "relation_denied",
        reason: "query_error",
        flags: { errCode: "unavailable" },
      });
      expect(reads).toBe(1);
      expect(calledNames(queries)).toEqual([]);
    });
  });

  test("log 的 reason 是 query_error，和 missing_key 分開；gate 仍相同，同分鐘同呼叫者因 reason 不同各寫一筆，同 reason 第二筆仍節流", async () => {
    const queries = makeQueries();
    const probe = installCaller(queries, () => { throw queryError("unavailable"); });
    const recorded = await decide(source, keys, queries);
    expect(probe.reads()).toBe(2);
    expect(recorded.reason).toBe("query_error");
    expect(recorded.outcome).toBe("record");
    expect(recorded.gate).toBe("relation_missing_key");

    const missing = await decide(source, {}, makeQueries());
    expect(missing).toMatchObject({ outcome: "missing_key", gate: "relation_missing_key", reason: "missing_key" });

    const { createRelationLogger } = require("../../functions/notification-relation-log");
    const logger = { warn: jest.fn() };
    const log = createRelationLogger({ logger, now: () => 1700000000000 });
    const meta = { kind: "enqueue", source };
    expect(log(recorded, { ...meta, callerUid: "uid-query-error-0001" })).toBe(true);
    expect(log(missing, { ...meta, callerUid: "uid-missing-key-0001" })).toBe(true);
    expect(logger.warn.mock.calls.map((call) => call[1].reason)).toEqual(["query_error", "missing_key"]);
    expect(logger.warn.mock.calls[0][1]).toEqual(expect.objectContaining({
      gate: "relation_missing_key",
      reason: "query_error",
      errCode: "unavailable",
      retried: true,
    }));

    const shared = { warn: jest.fn() };
    const logShared = createRelationLogger({ logger: shared, now: () => 1700000000000 });
    expect(logShared(missing, { ...meta, callerUid: "uid-same-caller-0001" })).toBe(true);
    expect(logShared(recorded, { ...meta, callerUid: "uid-same-caller-0001" })).toBe(true);
    expect(logShared(recorded, { ...meta, callerUid: "uid-same-caller-0001" })).toBe(false);
    expect(shared.warn).toHaveBeenCalledTimes(2);
    expect(shared.warn.mock.calls.map((call) => call[1].reason)).toEqual(["missing_key", "query_error"]);
  });
});
