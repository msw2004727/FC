"use strict";

// 刪除帳號執行計畫（先行卡 ③B）單元測試：純函式；資料位置表是 card-2 總表的代表性子集，uid 全為假值。

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const {
  BASES,
  EXECUTABLE_BASES,
  OPEN_DECISIONS,
  PHASES,
  PHASE_ORDER,
  ACTIONS,
  STEP_TYPES,
  STEP_KEYS,
  BLOCKING_REASONS,
  REASONS,
  buildDeletionPlan,
  isPlanExecutable,
  stableSerialize,
  computePlanDigest,
  deriveAnonymousId,
  deriveEventScopedAnonymousId,
  computeSeedCommitment,
  verifySeedCommitment,
} = require("../../functions/account-deletion-plan");
const { STATES, EVENTS, OUTCOMES, transition } = require("../../functions/account-deletion-state");

const UID = "U_TEST_alice001";
const CASE_ID = "case_TEST_0001";

function loc(id, db, p, action, basis, decisionRef = null) {
  return { id, db, path: p, action, basis, decisionRef };
}

// card-2 總表代表性子集（不含「未查到」項；未查到另案測）
const ENTRIES = Object.freeze([
  loc("main.users", "main", "users/{uid}", ACTIONS.DELETE_USER_DOC, BASES.OWN_DATA),
  loc("main.users.profile_private", "main", "users/{uid}/profilePrivate", ACTIONS.DELETE_USER_SUBCOLLECTION, BASES.OWN_DATA),
  loc("main.users.inbox", "main", "users/{uid}/inbox", ACTIONS.DELETE_USER_SUBCOLLECTION, BASES.OWN_DATA),
  loc("main.inbox.others_sender", "main", "users/{other}/inbox.fromUid", ACTIONS.ANONYMIZE_AUTHOR, BASES.OWNER_DECISION),
  loc("main.event_comments", "main", "events/{eid}/comments.authorUid", ACTIONS.ANONYMIZE_AUTHOR, BASES.OWNER_DECISION),
  loc("main.registrations.future", "main", "events/{eid}/registrations(未來)", ACTIONS.CANCEL_VIA_CORE, BASES.DESIGN_SECTION5),
  loc("main.registrations.ended", "main", "events/{eid}/registrations(已結束)", ACTIONS.DEIDENTIFY_PLACEHOLDER,
    BASES.DESIGN_SECTION5),
  loc("main.events.hosted_future", "main", "events.creatorUid(未來)", ACTIONS.TRANSFER_HOST_OR_CANCEL, BASES.OWNER_DECISION),
  loc("main.events.blocked_uids", "main", "events.blockedUids", ACTIONS.REMOVE_REFERENCE, BASES.OWNER_DECISION),
  loc("main.user_attendance_stats", "main", "userAttendanceStats/{uid}", ACTIONS.DELETE_UID_KEYED, BASES.OWNER_DECISION),
  loc("main.teams.chair", "main", "teams.captainUid", ACTIONS.BLOCKING_DUTY, BASES.OWNER_DECISION),
  loc("main.event_templates", "main", "eventTemplates.ownerUid", ACTIONS.DELETE_OWNED_DOCS, BASES.OWN_DATA),
  loc("main.club_comp_members", "main", "clubCompMembers.members", ACTIONS.RECOMPUTE_DERIVED, BASES.AUTO),
  loc("main.line_push_dedupe", "main", "linePushDedupe", ACTIONS.AUTO_EXPIRE, BASES.AUTO),
  loc("main.announcements", "main", "announcements", ACTIONS.NONE, BASES.AUTO),
  loc("main.test_pending_a", "main", "test/pendingA.uid", ACTIONS.PENDING_DECISION, BASES.PENDING_OWNER, "D98"),
  loc("main.test_pending_b", "main", "test/pendingB.uid", ACTIONS.PENDING_DECISION, BASES.PENDING_OWNER, "D99"),
  loc("main.pm_groups.owner", "main", "pmGroups.ownerUid", ACTIONS.TRANSFER_GROUP_OWNER, BASES.OWNER_DECISION),
  loc("main.inv_transactions", "main", "inv_transactions.uid", ACTIONS.MANUAL_OUT_OF_SCOPE, BASES.OWNER_DECISION),
  loc("cp.competitions", "cp", "competitions/*（adminRemoveUserData）", ACTIONS.CP_REMOVAL, BASES.EXISTING_CP_REMOVAL),
  loc("storage.event_template_images", "storage", "images/eventTemplates/{uid}_*", ACTIONS.DELETE_STORAGE, BASES.OWN_DATA),
]);

const TABLE = Object.freeze({ version: "card2-test-1", entries: ENTRIES });
const UNVERIFIED = loc("main.team_groups", "main", "teams/{tid}/groups", ACTIONS.PENDING_DECISION, BASES.UNVERIFIED);

// 可執行的快照：待定類別都是 0 筆、主席已移交
const CLEAN_COUNTS = Object.freeze({
  "main.users": 1,
  "main.users.profile_private": 1,
  "main.users.inbox": 4,
  "main.inbox.others_sender": 2,
  "main.event_comments": 3,
  "main.registrations.future": 1,
  "main.registrations.ended": 2,
  "main.events.hosted_future": 1,
  "main.events.blocked_uids": 1,
  "main.user_attendance_stats": 1,
  "main.teams.chair": 0,
  "main.event_templates": 0,
  "main.club_comp_members": 1,
  "main.line_push_dedupe": 5,
  "main.announcements": 0,
  "main.test_pending_a": 0,
  "main.test_pending_b": 0,
  "main.inv_transactions": 0,
  "main.pm_groups.owner": 0,
  "cp.competitions": 2,
  "storage.event_template_images": 0,
});

function snap(counts = {}, overrides = {}) {
  return { caseId: CASE_ID, uid: UID, counts: { ...CLEAN_COUNTS, ...counts }, activePenaltyCount: 0, ...overrides };
}

const sha256 = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");

// 測試用固定種子（不是真實值）
const SEED = "seed_TEST_fixed_000000000001";
const SEED2 = "seed_TEST_fixed_000000000002";
const COMMIT = computeSeedCommitment({ seed: SEED, hashFn: sha256 });

// 測試專用的假待定題號（正式清單已空），用來驗證「待定會擋執行」的機制不退步
const TEST_OPEN = Object.freeze(["D98", "D99"]);

function build(overrides = {}) {
  return buildDeletionPlan({
    locationTable: TABLE, snapshot: snap(), seedCommitment: COMMIT, openDecisions: TEST_OPEN, ...overrides,
  });
}

describe("常數", () => {
  test("站長 2026-12-14 已決定全部題目：正式待定題號清單為空", () => {
    expect(OPEN_DECISIONS).toEqual([]);
  });

  test("可執行依據不含待定與未查到", () => {
    expect([...EXECUTABLE_BASES].sort()).toEqual(
      ["auto", "design_section5", "existing_cp_removal", "own_data", "owner_decision"],
    );
  });

  test("階段順序：封鎖標記最先、Auth 在所有資料步驟之後、殘留掃描、移除封鎖標記最後", () => {
    expect(PHASE_ORDER[0]).toBe(PHASES.BLOCK_MARKER);
    expect(PHASE_ORDER.slice(-3)).toEqual([PHASES.AUTH, PHASES.RESIDUAL_SCAN, PHASES.UNBLOCK]);
    const idx = (p) => PHASE_ORDER.indexOf(p);
    expect(idx(PHASES.CANCEL_FUTURE)).toBeLessThan(idx(PHASES.TRANSFER_OWNERSHIP));
    // 群組擁有者移交（D8）在移除成員與任何刪除之前
    expect(idx(PHASES.TRANSFER_OWNERSHIP)).toBeLessThan(idx(PHASES.CP_REMOVAL));
    expect(idx(PHASES.TRANSFER_OWNERSHIP)).toBeLessThan(idx(PHASES.DELETE_IN_SHARED));
    expect(idx(PHASES.CANCEL_FUTURE)).toBeLessThan(idx(PHASES.CP_REMOVAL));
    expect(idx(PHASES.CP_REMOVAL)).toBeLessThan(idx(PHASES.DEIDENTIFY));
    expect(idx(PHASES.DEIDENTIFY)).toBeLessThan(idx(PHASES.DELETE_IN_SHARED));
    expect(idx(PHASES.DELETE_IN_SHARED)).toBeLessThan(idx(PHASES.DELETE_UID_KEYED));
    expect(idx(PHASES.DELETE_UID_KEYED)).toBeLessThan(idx(PHASES.DELETE_USER_SUBCOLLECTIONS));
    expect(idx(PHASES.DELETE_USER_SUBCOLLECTIONS)).toBeLessThan(idx(PHASES.DELETE_USER_DOC));
    expect(idx(PHASES.DELETE_USER_DOC)).toBeLessThan(idx(PHASES.STORAGE));
    expect(idx(PHASES.STORAGE)).toBeLessThan(idx(PHASES.RECOMPUTE));
  });
});

describe("可執行的計畫", () => {
  const r = build();
  const plan = r.plan;

  test("產出成功且可執行", () => {
    expect(r.ok).toBe(true);
    expect(plan.executable).toBe(true);
    expect(plan.blockingReasons).toEqual([]);
    expect(isPlanExecutable(plan)).toBe(true);
    expect(plan.caseId).toBe(CASE_ID);
    expect(plan.tableVersion).toBe("card2-test-1");
  });

  test("步驟順序固定（0 筆、none、auto_expire 不產生步驟）", () => {
    expect(plan.steps.map((s) => [s.seq, s.type, s.locationId])).toEqual([
      [1, STEP_TYPES.WRITE_BLOCK_MARKER, null],
      [2, STEP_TYPES.LOCATION_ACTION, "main.events.hosted_future"],
      [3, STEP_TYPES.LOCATION_ACTION, "main.registrations.future"],
      [4, STEP_TYPES.LOCATION_ACTION, "cp.competitions"],
      [5, STEP_TYPES.LOCATION_ACTION, "main.event_comments"],
      [6, STEP_TYPES.LOCATION_ACTION, "main.inbox.others_sender"],
      [7, STEP_TYPES.LOCATION_ACTION, "main.registrations.ended"],
      [8, STEP_TYPES.LOCATION_ACTION, "main.events.blocked_uids"],
      [9, STEP_TYPES.LOCATION_ACTION, "main.user_attendance_stats"],
      [10, STEP_TYPES.LOCATION_ACTION, "main.users.inbox"],
      [11, STEP_TYPES.LOCATION_ACTION, "main.users.profile_private"],
      [12, STEP_TYPES.LOCATION_ACTION, "main.users"],
      [13, STEP_TYPES.LOCATION_ACTION, "main.club_comp_members"],
      [14, STEP_TYPES.DELETE_AUTH_USER, null],
      [15, STEP_TYPES.RESIDUAL_SCAN, null],
      [16, STEP_TYPES.REMOVE_BLOCK_MARKER, null],
    ]);
  });

  test("每一步欄位固定", () => {
    for (const s of plan.steps) expect(Object.keys(s)).toEqual([...STEP_KEYS]);
  });

  test("殘留掃描涵蓋所有非 none、非 auto_expire 位置（含 0 筆與待定），賽事庫可延後", () => {
    const scan = plan.steps.find((s) => s.type === STEP_TYPES.RESIDUAL_SCAN);
    const ids = scan.targets.map((t) => t.locationId);
    expect(ids).toEqual([...ids].sort());
    expect(ids).toContain("main.event_templates");
    expect(ids).toContain("main.test_pending_a");
    expect(ids).toContain("storage.event_template_images");
    expect(ids).not.toContain("main.announcements");
    expect(ids).not.toContain("main.line_push_dedupe");
    expect(ids).not.toContain("main.inv_transactions");
    expect(ids).toContain("main.pm_groups.owner");
    expect(scan.targets.filter((t) => t.allowDeferred).map((t) => t.locationId)).toEqual(["cp.competitions"]);
  });

  test("去識別與作者匿名步驟只放筆數；計畫頂層放種子承諾值", () => {
    const anonSteps = plan.steps.filter((s) => [ACTIONS.ANONYMIZE_AUTHOR, ACTIONS.DEIDENTIFY_PLACEHOLDER].includes(s.action));
    expect(anonSteps.map((s) => [s.locationId, s.count])).toEqual([
      ["main.event_comments", 3],
      ["main.inbox.others_sender", 2],
      ["main.registrations.ended", 2],
    ]);
    expect(STEP_KEYS).not.toContain("anonymousIds");
    expect(plan.summary.anonymousIdCount).toBe(7);
    expect(plan.seedCommitment).toBe(COMMIT);
  });

  test("計畫序列化後不含種子與任何導出的匿名值", () => {
    const text = stableSerialize(plan);
    expect(text).not.toContain(SEED);
    for (const s of plan.steps.filter((x) => x.count !== null)) {
      for (let i = 0; i < s.count; i += 1) {
        expect(text).not.toContain(deriveAnonymousId({ seed: SEED, locationId: s.locationId, index: i, hashFn: sha256 }));
      }
    }
    expect(text).not.toContain("anon_");
  });

  test("試算摘要", () => {
    expect(plan.summary).toEqual({
      locationCount: ENTRIES.length,
      stepCount: 16,
      actionStepCount: 12,
      anonymousIdCount: 7,
      totalsByAction: {
        anonymize_author: 5,
        cancel_via_core: 1,
        cp_removal: 2,
        deidentify_placeholder: 2,
        delete_uid_keyed: 1,
        delete_user_doc: 1,
        delete_user_subcollection: 5,
        recompute_derived: 1,
        remove_reference: 1,
        transfer_host_or_cancel: 1,
      },
      totalsByBasis: { auto: 1, design_section5: 3, existing_cp_removal: 2, own_data: 6, owner_decision: 8 },
      totalsByDb: { cp: 2, main: 18 },
      pendingDecisions: [],
      autoExpire: [{ locationId: "main.line_push_dedupe", count: 5 }],
      manualOutOfScope: [{ locationId: "main.inv_transactions", count: 0 }],
      activePenaltyCount: 0,
    });
  });

  test("進行中處分筆數顯示在摘要（16.1），不影響可執行", () => {
    const p = build({ snapshot: snap({}, { activePenaltyCount: 2 }) }).plan;
    expect(p.summary.activePenaltyCount).toBe(2);
    expect(p.executable).toBe(true);
  });

  test("計畫與序列化不含 uid 原文", () => {
    expect(stableSerialize(plan)).not.toContain(UID);
    expect(stableSerialize(plan)).not.toContain("alice");
  });
});

describe("待定類別與職務：計畫照產但不可執行", () => {
  test("D1 有資料 → pending_decision 步驟、不可執行、摘要列出", () => {
    const r = build({ snapshot: snap({ "main.test_pending_a": 6 }) });
    expect(r.ok).toBe(true);
    expect(r.plan.executable).toBe(false);
    expect(r.plan.blockingReasons).toEqual([BLOCKING_REASONS.PENDING_DECISION]);
    expect(isPlanExecutable(r.plan)).toBe(false);
    const pending = r.plan.steps.filter((s) => s.type === STEP_TYPES.PENDING_DECISION);
    expect(pending.map((s) => [s.locationId, s.decisionRef, s.count, s.phase])).toEqual([
      ["main.test_pending_a", "D98", 6, PHASES.PENDING],
    ]);
    expect(r.plan.summary.pendingDecisions).toEqual([
      { locationId: "main.test_pending_a", basis: BASES.PENDING_OWNER, decisionRef: "D98", count: 6 },
    ]);
    // 待定項不計入處理統計
    expect(r.plan.summary.totalsByBasis.pending_owner).toBeUndefined();
  });

  test("多個待定題號依位置 id 排序", () => {
    const r = build({ snapshot: snap({ "main.test_pending_a": 1, "main.test_pending_b": 1 }) });
    expect(r.plan.summary.pendingDecisions.map((d) => d.decisionRef)).toEqual(["D98", "D99"]);
  });

  test("待定位置 0 筆 → 不擋（這個人不需要那一題的決定）", () => {
    expect(build().plan.executable).toBe(true);
  });

  test("未查到位置不論筆數一律擋", () => {
    const table = { version: "card2-test-1", entries: [...ENTRIES, UNVERIFIED] };
    const r = build({ locationTable: table, snapshot: snap({ "main.team_groups": 0 }) });
    expect(r.ok).toBe(true);
    expect(r.plan.executable).toBe(false);
    expect(r.plan.summary.pendingDecisions).toEqual([
      { locationId: "main.team_groups", basis: BASES.UNVERIFIED, decisionRef: null, count: 0 },
    ]);
  });

  test("主席未移交 → blocking_duty 步驟、不可執行", () => {
    const r = build({ snapshot: snap({ "main.teams.chair": 1 }) });
    expect(r.plan.executable).toBe(false);
    expect(r.plan.blockingReasons).toEqual([BLOCKING_REASONS.DUTY_UNRESOLVED]);
    expect(r.plan.steps[1].type).toBe(STEP_TYPES.BLOCKING_DUTY);
    expect(isPlanExecutable(r.plan)).toBe(false);
  });

  test("兩種原因並存時依字典序", () => {
    const r = build({ snapshot: snap({ "main.teams.chair": 1, "main.test_pending_a": 1 }) });
    expect(r.plan.blockingReasons).toEqual(["duty_unresolved", "pending_decision"]);
  });

  test("isPlanExecutable 對竄改或不完整的計畫回 false", () => {
    const plan = build({ snapshot: snap({ "main.test_pending_a": 1 }) }).plan;
    expect(isPlanExecutable({ ...plan, executable: true, blockingReasons: [] })).toBe(false);
    for (const bad of [null, undefined, {}, { executable: true }, { executable: "true", blockingReasons: [], steps: [] }]) {
      expect(isPlanExecutable(bad)).toBe(false);
    }
  });
});

describe("同輸入同輸出與雜湊", () => {
  test("同輸入兩次 → 完全相同、雜湊相同", () => {
    const a = build().plan;
    const b = build().plan;
    expect(a).toEqual(b);
    expect(computePlanDigest(a, sha256)).toBe(computePlanDigest(b, sha256));
    expect(computePlanDigest(a, sha256)).toMatch(/^[0-9a-f]{64}$/);
  });

  test("表的列順序不影響結果", () => {
    const reversed = { version: "card2-test-1", entries: [...ENTRIES].reverse() };
    expect(build({ locationTable: reversed }).plan).toEqual(build().plan);
  });

  test("快照筆數、案號、表版本、種子承諾值任一改變 → 雜湊不同", () => {
    const base = computePlanDigest(build().plan, sha256);
    const variants = [
      build({ snapshot: snap({ "cp.competitions": 0 }) }),
      build({ snapshot: snap({}, { caseId: "case_TEST_0002" }) }),
      build({ locationTable: { version: "card2-test-2", entries: ENTRIES } }),
      build({ seedCommitment: computeSeedCommitment({ seed: SEED2, hashFn: sha256 }) }),
    ];
    for (const v of variants) expect(computePlanDigest(v.plan, sha256)).not.toBe(base);
  });

  test("stableSerialize 與鍵順序無關；不支援的值丟錯", () => {
    expect(stableSerialize({ b: 1, a: [2, { d: null, c: "x" }] })).toBe('{"a":[2,{"c":"x","d":null}],"b":1}');
    expect(stableSerialize({ a: [2, { c: "x", d: null }], b: 1 })).toBe(stableSerialize({ b: 1, a: [2, { d: null, c: "x" }] }));
    for (const bad of [undefined, NaN, Infinity, () => 1, Symbol("s"), { a: undefined }, [1n]]) {
      expect(() => stableSerialize(bad)).toThrow(TypeError);
    }
  });

  test("computePlanDigest 要求注入的雜湊函式回 64 位小寫十六進位", () => {
    const plan = build().plan;
    expect(() => computePlanDigest(plan)).toThrow(TypeError);
    expect(() => computePlanDigest(plan, () => "ABC")).toThrow(TypeError);
    expect(() => computePlanDigest(plan, (s) => sha256(s).toUpperCase())).toThrow(TypeError);
  });

  test("與狀態機串接：冷靜期內資料變動（例如本人自清賽事資料）→ 確認時重算雜湊不符即作廢", () => {
    const T = 1_800_000_000_000;
    const issuedHash = computePlanDigest(build().plan, sha256);
    const awaiting = {
      state: STATES.AWAITING_CONFIRMATION, requestedAt: T, summaryHash: issuedHash, summaryIssuedAt: T + 1,
      executionStartedAt: null, manualFrom: null, withdrawnBy: null, completedAt: null,
    };
    const fresh = build({ snapshot: snap({ "cp.competitions": 0 }) }).plan;
    const r = transition({
      record: awaiting,
      event: {
        type: EVENTS.OWNER_CONFIRM, confirmedHash: issuedHash,
        currentPlanHash: computePlanDigest(fresh, sha256), planExecutable: isPlanExecutable(fresh),
      },
      nowMs: T + 2,
    });
    expect(r.outcome).toBe(OUTCOMES.SUMMARY_VOIDED_HASH_MISMATCH);
    expect(r.record.summaryHash).toBeNull();
    // 沒變動時可進入執行中
    const same = transition({
      record: awaiting,
      event: { type: EVENTS.OWNER_CONFIRM, confirmedHash: issuedHash, currentPlanHash: issuedHash, planExecutable: true },
      nowMs: T + 2,
    });
    expect(same.record.state).toBe(STATES.EXECUTING);
  });
});

describe("匿名值逐筆導出與種子承諾", () => {
  const derive = (locationId, index, seed = SEED) => deriveAnonymousId({ seed, locationId, index, hashFn: sha256 });

  test("同輸入同輸出、格式固定、不含 uid", () => {
    const v = derive("main.event_comments", 0);
    expect(v).toBe(derive("main.event_comments", 0));
    expect(v).toMatch(/^anon_[0-9a-f]{32}$/);
    expect(v).not.toContain(UID);
  });

  test("跨位置、跨序號、跨種子互不相同", () => {
    const ids = ["main.event_comments", "main.inbox.others_sender", "main.registrations.ended"];
    const all = [];
    for (const id of ids) for (let i = 0; i < 50; i += 1) all.push(derive(id, i));
    expect(new Set(all).size).toBe(all.length);
    expect(derive("main.event_comments", 0, SEED2)).not.toBe(derive("main.event_comments", 0));
  });

  test("長度前綴避免邊界混淆（位置 id 結尾數字與序號、種子與位置 id 的切分）", () => {
    expect(derive("a1", 23)).not.toBe(derive("a12", 3));
    expect(derive("main.x1", 0)).not.toBe(derive("main.x", 10));
    const seedA = "seed_TEST_aaaaaaaaaaaa";
    expect(deriveAnonymousId({ seed: `${seedA}b`, locationId: "cx", index: 0, hashFn: sha256 }))
      .not.toBe(deriveAnonymousId({ seed: seedA, locationId: "bcx", index: 0, hashFn: sha256 }));
  });

  test("承諾值與種子相符回 true；不符回 false", () => {
    expect(COMMIT).toMatch(/^[0-9a-f]{64}$/);
    expect(verifySeedCommitment({ seed: SEED, seedCommitment: COMMIT, hashFn: sha256 })).toBe(true);
    expect(verifySeedCommitment({ seed: SEED2, seedCommitment: COMMIT, hashFn: sha256 })).toBe(false);
    expect(verifySeedCommitment({ seed: SEED, seedCommitment: "0".repeat(64), hashFn: sha256 })).toBe(false);
    // 承諾值帶前綴：不等於直接以種子為輸入的雜湊
    expect(COMMIT).not.toBe(sha256(SEED));
  });

  test("參數型別錯一律丟 TypeError", () => {
    const ok = { seed: SEED, locationId: "main.event_comments", index: 0, hashFn: sha256 };
    const bads = [
      undefined, null, [],
      { ...ok, seed: undefined }, { ...ok, seed: "short" }, { ...ok, seed: 123 }, { ...ok, seed: "s".repeat(257) },
      { ...ok, locationId: "" }, { ...ok, locationId: "Upper" }, { ...ok, locationId: "a b" },
      { ...ok, locationId: "a\u3000b" }, { ...ok, locationId: "a\u200bb" },
      { ...ok, index: -1 }, { ...ok, index: 1.5 }, { ...ok, index: "0" }, { ...ok, index: NaN },
      { ...ok, hashFn: undefined }, { ...ok, hashFn: () => "ABC" }, { ...ok, hashFn: (s) => sha256(s).toUpperCase() },
    ];
    for (const bad of bads) expect(() => deriveAnonymousId(bad)).toThrow(TypeError);
    const vOk = { seed: SEED, seedCommitment: COMMIT, hashFn: sha256 };
    for (const bad of [undefined, null, { ...vOk, seed: "short" }, { ...vOk, seedCommitment: "x" },
      { ...vOk, seedCommitment: COMMIT.toUpperCase() }, { ...vOk, hashFn: null }]) {
      expect(() => verifySeedCommitment(bad)).toThrow(TypeError);
    }
    for (const bad of [undefined, { seed: "short", hashFn: sha256 }, { seed: SEED }]) {
      expect(() => computeSeedCommitment(bad)).toThrow(TypeError);
    }
  });

  test("計畫的 seedCommitment 缺漏或格式錯 → 拒絕", () => {
    for (const seedCommitment of [undefined, null, "", "x", COMMIT.toUpperCase(), COMMIT.slice(1), SEED, 1]) {
      expect(build({ seedCommitment })).toEqual({ ok: false, reason: REASONS.SEED_COMMITMENT_INVALID, detail: null });
    }
  });
});

describe("待定題號清單（openDecisions，C8）", () => {
  test("正式路徑（不傳 openDecisions）：表內 pending_owner 的題號不在空清單 → location_invalid", () => {
    expect(buildDeletionPlan({ locationTable: TABLE, snapshot: snap(), seedCommitment: COMMIT }))
      .toEqual({ ok: false, reason: REASONS.LOCATION_INVALID, detail: "main.test_pending_a" });
  });

  test("正式路徑：表內沒有 pending_owner 時正常產出且可執行", () => {
    const entries = ENTRIES.filter((e) => e.basis !== BASES.PENDING_OWNER);
    const counts = { ...CLEAN_COUNTS };
    delete counts["main.test_pending_a"];
    delete counts["main.test_pending_b"];
    const r = buildDeletionPlan({
      locationTable: { version: "card2-test-1", entries }, snapshot: snap({}, { counts }), seedCommitment: COMMIT,
    });
    expect(r.ok).toBe(true);
    expect(r.plan.executable).toBe(true);
  });

  test("傳入的題號不在清單內 → location_invalid", () => {
    expect(build({ openDecisions: ["D98"] }))
      .toEqual({ ok: false, reason: REASONS.LOCATION_INVALID, detail: "main.test_pending_b" });
  });

  test("openDecisions 格式錯或重複 → open_decisions_invalid", () => {
    for (const openDecisions of [null, "D98", {}, ["D98", "D98"], ["d98"], ["D"], ["D1000"], [" D98"], [98], ["D98", null]]) {
      expect(build({ openDecisions })).toEqual({ ok: false, reason: REASONS.OPEN_DECISIONS_INVALID, detail: null });
    }
  });

  test("openDecisions 不進計畫與雜湊（多列一個無關題號結果相同）", () => {
    const a = build().plan;
    const b = build({ openDecisions: ["D97", "D98", "D99"] }).plan;
    expect(b).toEqual(a);
    expect(computePlanDigest(b, sha256)).toBe(computePlanDigest(a, sha256));
  });
});

describe("站長決定不自動處理（manual_out_of_scope，C9）", () => {
  test("筆數 > 0 仍可執行、不產生步驟、不進殘留掃描、摘要有列", () => {
    const r = build({ snapshot: snap({ "main.inv_transactions": 4 }) });
    expect(r.ok).toBe(true);
    expect(r.plan.executable).toBe(true);
    expect(isPlanExecutable(r.plan)).toBe(true);
    expect(r.plan.steps.some((s) => s.locationId === "main.inv_transactions")).toBe(false);
    const scan = r.plan.steps.find((s) => s.type === STEP_TYPES.RESIDUAL_SCAN);
    expect(scan.targets.map((t) => t.locationId)).not.toContain("main.inv_transactions");
    expect(r.plan.summary.manualOutOfScope).toEqual([{ locationId: "main.inv_transactions", count: 4 }]);
    expect(r.plan.summary.totalsByAction.manual_out_of_scope).toBeUndefined();
    expect(r.plan.steps).toEqual(build().plan.steps);
  });

  test("序列化穩定；筆數改變雜湊就變", () => {
    const a = build({ snapshot: snap({ "main.inv_transactions": 4 }) }).plan;
    const b = build({ snapshot: snap({ "main.inv_transactions": 4 }) }).plan;
    expect(stableSerialize(a)).toBe(stableSerialize(b));
    expect(computePlanDigest(a, sha256)).not.toBe(computePlanDigest(build().plan, sha256));
    const c = build({ snapshot: snap({ "main.inv_transactions": 5 }) }).plan;
    expect(computePlanDigest(c, sha256)).not.toBe(computePlanDigest(a, sha256));
  });

  test("多個人工處理位置依 id 排序", () => {
    const extra = loc("main.inv_logs", "main", "inv_logs.uid", ACTIONS.MANUAL_OUT_OF_SCOPE, BASES.OWNER_DECISION);
    const r = build({
      locationTable: { version: "card2-test-1", entries: [...ENTRIES, extra] },
      snapshot: snap({ "main.inv_logs": 2, "main.inv_transactions": 1 }),
    });
    expect(r.plan.summary.manualOutOfScope).toEqual([
      { locationId: "main.inv_logs", count: 2 },
      { locationId: "main.inv_transactions", count: 1 },
    ]);
  });
});

describe("私訊群組擁有者移交（transfer_group_owner，D8）", () => {
  test("有擁有中的群組 → 移交步驟排在取消未來報名之後、賽事庫與所有刪除之前", () => {
    const r = build({ snapshot: snap({ "main.pm_groups.owner": 2 }) });
    expect(r.plan.executable).toBe(true);
    const order = r.plan.steps.map((s) => s.locationId);
    const at = order.indexOf("main.pm_groups.owner");
    const step = r.plan.steps[at];
    expect(step).toMatchObject({
      type: STEP_TYPES.LOCATION_ACTION, phase: PHASES.TRANSFER_OWNERSHIP,
      action: ACTIONS.TRANSFER_GROUP_OWNER, basis: BASES.OWNER_DECISION, count: 2,
    });
    expect(at).toBeGreaterThan(order.indexOf("main.registrations.future"));
    expect(at).toBeLessThan(order.indexOf("cp.competitions"));
    expect(at).toBeLessThan(order.indexOf("main.events.blocked_uids"));
    expect(at).toBeLessThan(order.indexOf("main.users"));
    expect(r.plan.summary.totalsByAction.transfer_group_owner).toBe(2);
  });

  test("0 筆不產生步驟，但仍進殘留掃描", () => {
    const plan = build().plan;
    expect(plan.steps.some((s) => s.action === ACTIONS.TRANSFER_GROUP_OWNER)).toBe(false);
  });
});

describe("fail-closed：表", () => {
  const withEntry = (entry) => ({ version: "card2-test-1", entries: [...ENTRIES, entry] });
  const tableFail = (table, reason, detail = null) => {
    expect(build({ locationTable: table, snapshot: snap() })).toEqual({ ok: false, reason, detail });
  };

  test("表本身不合法", () => {
    for (const bad of [undefined, null, [], {}, { version: "v1", entries: [] }, { version: "v1", entries: {} }]) {
      tableFail(bad, REASONS.TABLE_INVALID);
    }
    for (const version of [undefined, "", "有中文", "a b", 1]) {
      tableFail({ version, entries: ENTRIES }, REASONS.TABLE_VERSION_INVALID);
    }
  });

  test("位置列不合法", () => {
    const bad = [
      loc("x.pending_with_action", "main", "p", ACTIONS.DELETE_OWNED_DOCS, BASES.PENDING_OWNER, "D98"),
      loc("x.exec_basis_pending_action", "main", "p", ACTIONS.PENDING_DECISION, BASES.OWN_DATA),
      loc("x.d9", "main", "p", ACTIONS.PENDING_DECISION, BASES.PENDING_OWNER, "D9"),
      loc("x.d12", "main", "p", ACTIONS.PENDING_DECISION, BASES.PENDING_OWNER, "D12"),
      loc("x.ref_on_exec", "main", "p", ACTIONS.DELETE_OWNED_DOCS, BASES.OWN_DATA, "D98"),
      loc("x.ref_on_unverified", "main", "p", ACTIONS.PENDING_DECISION, BASES.UNVERIFIED, "D98"),
      loc("x.unknown_action", "main", "p", "delete_everything", BASES.OWN_DATA),
      loc("x.unknown_basis", "main", "p", ACTIONS.DELETE_OWNED_DOCS, "guess"),
      loc("x.unknown_db", "other", "p", ACTIONS.DELETE_OWNED_DOCS, BASES.OWN_DATA),
      loc("x.storage_on_main", "main", "p", ACTIONS.DELETE_STORAGE, BASES.OWN_DATA),
      loc("x.doc_on_storage", "storage", "p", ACTIONS.DELETE_OWNED_DOCS, BASES.OWN_DATA),
      loc("x.cp_on_main", "main", "p", ACTIONS.CP_REMOVAL, BASES.EXISTING_CP_REMOVAL),
      loc("x.user_doc_on_cp", "cp", "p", ACTIONS.DELETE_USER_DOC, BASES.OWN_DATA),
      loc("x.manual_not_owner", "main", "p", ACTIONS.MANUAL_OUT_OF_SCOPE, BASES.OWN_DATA),
      loc("x.manual_on_storage", "storage", "p", ACTIONS.MANUAL_OUT_OF_SCOPE, BASES.OWNER_DECISION),
      loc("x.manual_with_ref", "main", "p", ACTIONS.MANUAL_OUT_OF_SCOPE, BASES.OWNER_DECISION, "D98"),
      loc("x.empty_path", "main", "  ", ACTIONS.DELETE_OWNED_DOCS, BASES.OWN_DATA),
      { ...loc("x.extra_key", "main", "p", ACTIONS.DELETE_OWNED_DOCS, BASES.OWN_DATA), handler: "x" },
    ];
    for (const entry of bad) tableFail(withEntry(entry), REASONS.LOCATION_INVALID, entry.id);
    for (const id of ["", "Upper.case", "has space", "/slash", "__proto__"]) {
      tableFail(withEntry(loc(id, "main", "p", ACTIONS.DELETE_OWNED_DOCS, BASES.OWN_DATA)), REASONS.LOCATION_INVALID, id);
    }
    const missing = loc("x.missing_ref", "main", "p", ACTIONS.DELETE_OWNED_DOCS, BASES.OWN_DATA);
    delete missing.decisionRef;
    tableFail(withEntry(missing), REASONS.LOCATION_INVALID, "x.missing_ref");
    tableFail(withEntry(null), REASONS.LOCATION_INVALID, null);
  });

  test("位置 id 重複、缺 users 本體 → 拒絕", () => {
    tableFail(withEntry(ENTRIES[3]), REASONS.LOCATION_DUPLICATE, ENTRIES[3].id);
    tableFail({ version: "v1", entries: ENTRIES.filter((e) => e.action !== ACTIONS.DELETE_USER_DOC) },
      REASONS.TABLE_MISSING_USER_DOC);
  });
});

describe("fail-closed：快照與輸入", () => {
  const snapFail = (snapshot, reason, detail = null) => {
    expect(build({ snapshot })).toEqual({ ok: false, reason, detail });
  };

  test("輸入不是物件 → input_invalid", () => {
    for (const bad of [undefined, null, [], "x"]) {
      expect(buildDeletionPlan(bad)).toEqual({ ok: false, reason: REASONS.INPUT_INVALID, detail: null });
    }
  });

  test("缺任一位置筆數 → snapshot_incomplete；多出未知位置 → snapshot_unknown_location", () => {
    const counts = { ...CLEAN_COUNTS };
    delete counts["main.users"];
    snapFail({ ...snap(), counts }, REASONS.SNAPSHOT_INCOMPLETE, "main.users");
    snapFail(snap({ "main.not_in_table": 0 }), REASONS.SNAPSHOT_UNKNOWN_LOCATION, "main.not_in_table");
  });

  test("筆數不合法 → count_invalid", () => {
    for (const bad of [-1, 1.5, "1", null, NaN, Infinity]) {
      snapFail(snap({ "main.users": bad }), REASONS.COUNT_INVALID, "main.users");
    }
  });

  test("案號、uid、處分筆數不合法 → snapshot_invalid", () => {
    for (const caseId of [undefined, "", "abc", "case with space", "案號_000001"]) {
      snapFail(snap({}, { caseId }), REASONS.SNAPSHOT_INVALID, "caseId");
    }
    for (const uid of [undefined, "", "U_TEST/x", " U_TEST_x", "U_TEST_x\u3000", 123]) {
      snapFail(snap({}, { uid }), REASONS.SNAPSHOT_INVALID, "uid");
    }
    snapFail(snap({}, { activePenaltyCount: -1 }), REASONS.SNAPSHOT_INVALID, "activePenaltyCount");
    for (const bad of [null, [], { caseId: CASE_ID, uid: UID, activePenaltyCount: 0 }]) {
      snapFail(bad, REASONS.SNAPSHOT_INVALID);
    }
  });
});

describe("純函式與未接線", () => {
  test("沒有 require、Date、亂數、環境變數；index.js 沒有引用", () => {
    const src = fs.readFileSync(path.join(__dirname, "../../functions/account-deletion-plan.js"), "utf8");
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/\brequire\s*\(/);
    expect(code).not.toMatch(/\bDate\b/);
    expect(code).not.toMatch(/Math\.random/);
    expect(code).not.toMatch(/process\.env/);
    expect(code).not.toMatch(/\bimport\b/);
    const indexSrc = fs.readFileSync(path.join(__dirname, "../../functions/index.js"), "utf8");
    expect(indexSrc).not.toMatch(/account-deletion-plan/);
  });

  test("不修改輸入", () => {
    const table = JSON.parse(JSON.stringify(TABLE));
    const snapshot = snap();
    const before = JSON.stringify({ table, snapshot });
    buildDeletionPlan({ locationTable: table, snapshot, seedCommitment: COMMIT });
    expect(JSON.stringify({ table, snapshot })).toBe(before);
  });
});

describe("每人每場匿名值（T2，deriveEventScopedAnonymousId）", () => {
  const deriveEvt = (eventId, seed = SEED) => deriveEventScopedAnonymousId({ seed, eventId, hashFn: sha256 });

  test("同 seed＋同 eventId 同值、格式固定、不含 eventId 原文", () => {
    const value = deriveEvt("ce_TEST_0");
    expect(value).toBe(deriveEvt("ce_TEST_0"));
    expect(value).toMatch(/^anon_[0-9a-f]{32}$/);
    expect(value).not.toContain("ce_TEST_0");
  });

  test("同 seed、不同 eventId 互不相同；換種子後同 eventId 不同", () => {
    const values = [];
    for (let i = 0; i < 50; i += 1) values.push(deriveEvt(`ce_TEST_${i}`));
    expect(new Set(values).size).toBe(50);
    expect(deriveEvt("ce_TEST_0", SEED2)).not.toBe(deriveEvt("ce_TEST_0"));
  });

  test("與逐筆 deriveAnonymousId 不撞", () => {
    const recordValues = [];
    for (const locationId of ["main.registrations.closed", "main.attendance-records"]) {
      for (let index = 0; index <= 20; index += 1) {
        recordValues.push(deriveAnonymousId({ seed: SEED, locationId, index, hashFn: sha256 }));
      }
    }
    const eventValues = [];
    for (let index = 0; index <= 20; index += 1) eventValues.push(deriveEvt(`ce_TEST_${index}`));
    const eventSet = new Set(eventValues);
    expect(recordValues.filter((value) => eventSet.has(value))).toEqual([]);
  });

  test("長度前綴避免邊界混淆", () => {
    expect(deriveEvt("a1")).not.toBe(deriveEvt("a12"));
    const seedA = "seed_TEST_aaaaaaaaaaaa";
    expect(deriveEventScopedAnonymousId({ seed: `${seedA}b`, eventId: "cx", hashFn: sha256 }))
      .not.toBe(deriveEventScopedAnonymousId({ seed: seedA, eventId: "bcx", hashFn: sha256 }));
  });

  test("參數型別錯一律丟 TypeError", () => {
    const ok = { seed: SEED, eventId: "ce_TEST_0", hashFn: sha256 };
    const bads = [
      undefined,
      null,
      [],
      { ...ok, seed: undefined },
      { ...ok, seed: "short" },
      { ...ok, seed: 123 },
      { ...ok, eventId: "" },
      { ...ok, eventId: " ce_1" },
      { ...ok, eventId: "ce 1" },
      { ...ok, eventId: "a/b" },
      { ...ok, eventId: "a\u200bb" },
      { ...ok, eventId: "a\u0000b" },
      { ...ok, eventId: "x".repeat(201) },
      { ...ok, eventId: 123 },
      { ...ok, hashFn: undefined },
      { ...ok, hashFn: () => "ABC" },
      { ...ok, hashFn: (text) => sha256(text).toUpperCase() },
    ];
    for (const bad of bads) expect(() => deriveEventScopedAnonymousId(bad)).toThrow(TypeError);
  });
});
