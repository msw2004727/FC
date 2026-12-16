"use strict";

// 刪除帳號申請狀態機（先行卡 ③B）單元測試：純函式，時間全部注入。

const fs = require("fs");
const path = require("path");
const {
  DAY_MS,
  HOUR_MS,
  COOLING_OFF_DAYS,
  DUTY_GRACE_DAYS,
  COMPLETION_DEADLINE_DAYS,
  CONFIRMATION_VALID_HOURS,
  STATES,
  EVENTS,
  OUTCOMES,
  REASONS,
  RECORD_KEYS,
  getDeadlines,
  getCompletionStatus,
  transition,
} = require("../../functions/account-deletion-state");

const T0 = 1_800_000_000_000;
const COOL_END = T0 + 7 * DAY_MS;
const DUTY_END = COOL_END + 14 * DAY_MS;
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

function rec(overrides) {
  return {
    state: STATES.COOLING_OFF,
    requestedAt: T0,
    summaryHash: null,
    summaryIssuedAt: null,
    executionStartedAt: null,
    manualFrom: null,
    withdrawnBy: null,
    completedAt: null,
    ...overrides,
  };
}

const AWAITING = rec({ state: STATES.AWAITING_CONFIRMATION });
const ISSUED_AT = COOL_END + DAY_MS;
const AWAITING_WITH_SUMMARY = rec({
  state: STATES.AWAITING_CONFIRMATION, summaryHash: HASH_A, summaryIssuedAt: ISSUED_AT,
});
const EXECUTING = rec({
  state: STATES.EXECUTING, summaryHash: HASH_A, summaryIssuedAt: ISSUED_AT, executionStartedAt: ISSUED_AT + HOUR_MS,
});
const EXEC_T = ISSUED_AT + 2 * HOUR_MS;

function run(record, event, nowMs) {
  return transition({ record, event, nowMs });
}

const rejected = (reason, state) => ({ ok: false, reason, state });

describe("常數（第十四節站長決定與 5.2）", () => {
  test("期限數值固定", () => {
    expect(COOLING_OFF_DAYS).toBe(7);
    expect(DUTY_GRACE_DAYS).toBe(14);
    expect(COMPLETION_DEADLINE_DAYS).toBe(30);
    expect(CONFIRMATION_VALID_HOURS).toBe(72);
  });

  test("狀態與事件列舉固定", () => {
    expect(Object.values(STATES).sort()).toEqual([
      "awaiting_confirmation", "completed", "cooling_off", "executing", "manual_review", "pending_duties", "withdrawn",
    ]);
    expect(Object.values(EVENTS).sort()).toEqual([
      "execution_finished", "login", "manual_resume", "owner_cancel", "owner_confirm", "step_failed",
      "submit", "summary_issued", "tick", "withdraw",
    ]);
  });

  test("getDeadlines 依申請時間與摘要時間計算", () => {
    expect(getDeadlines(rec())).toEqual({
      coolingEndsAt: COOL_END,
      dutyDeadlineAt: DUTY_END,
      completionDeadlineAt: T0 + 30 * DAY_MS,
      summaryExpiresAt: null,
    });
    expect(getDeadlines(AWAITING_WITH_SUMMARY).summaryExpiresAt).toBe(ISSUED_AT + 72 * HOUR_MS);
    expect(getDeadlines({ state: "bogus" })).toBeNull();
  });

  test("原因碼不再含已撤銷的 self_withdraw_closed", () => {
    expect(Object.values(REASONS)).not.toContain("self_withdraw_closed");
  });
});

describe("30 天完成期限狀態（只回報、不改狀態）", () => {
  const DEADLINE = T0 + 30 * DAY_MS;
  const status = (overdue, overdueDays, state) => ({ overdue, overdueDays, state, completionDeadlineAt: DEADLINE });

  test("差 1 毫秒 → 未逾期、0 天", () => {
    expect(getCompletionStatus(AWAITING, DEADLINE - 1)).toEqual(status(false, 0, STATES.AWAITING_CONFIRMATION));
  });

  test("剛好等於期限 → 逾期、0 天", () => {
    expect(getCompletionStatus(AWAITING, DEADLINE)).toEqual(status(true, 0, STATES.AWAITING_CONFIRMATION));
  });

  test("逾期 1 天又 1 毫秒 → 1 天；逾期 2 天減 1 毫秒仍是 1 天", () => {
    expect(getCompletionStatus(AWAITING, DEADLINE + DAY_MS + 1)).toEqual(status(true, 1, STATES.AWAITING_CONFIRMATION));
    expect(getCompletionStatus(AWAITING, DEADLINE + 2 * DAY_MS - 1).overdueDays).toBe(1);
  });

  test("回報目前卡住的狀態（執行中、需人工、待處理職務）", () => {
    const m = { ...EXECUTING, state: STATES.MANUAL_REVIEW, manualFrom: STATES.EXECUTING };
    expect(getCompletionStatus(EXECUTING, DEADLINE).state).toBe(STATES.EXECUTING);
    expect(getCompletionStatus(m, DEADLINE).overdue).toBe(true);
    expect(getCompletionStatus(rec({ state: STATES.PENDING_DUTIES }), DEADLINE + 3 * DAY_MS))
      .toEqual(status(true, 3, STATES.PENDING_DUTIES));
  });

  test("已完成、已撤回 → 不逾期", () => {
    const done = { ...EXECUTING, state: STATES.COMPLETED, completedAt: EXEC_T };
    expect(getCompletionStatus(done, DEADLINE + 5 * DAY_MS)).toEqual(status(false, 0, STATES.COMPLETED));
    expect(getCompletionStatus(rec({ state: STATES.WITHDRAWN, withdrawnBy: "self" }), DEADLINE + 5 * DAY_MS))
      .toEqual(status(false, 0, STATES.WITHDRAWN));
  });

  test("紀錄或時間不合法、時間早於紀錄 → null；不修改紀錄", () => {
    for (const nowMs of [undefined, null, NaN, Infinity, -1, 1.5, "1", 2 ** 60]) {
      expect(getCompletionStatus(AWAITING, nowMs)).toBeNull();
    }
    for (const bad of [null, undefined, {}, rec({ state: "bogus" }), rec({ requestedAt: "x" })]) {
      expect(getCompletionStatus(bad, DEADLINE)).toBeNull();
    }
    expect(getCompletionStatus(AWAITING, T0 - 1)).toBeNull();
    const frozen = Object.freeze({ ...AWAITING });
    expect(getCompletionStatus(frozen, DEADLINE + DAY_MS).state).toBe(STATES.AWAITING_CONFIRMATION);
    expect(frozen).toEqual(AWAITING);
  });
});

describe("申請", () => {
  test("沒有紀錄 → 建立冷靜期紀錄，欄位齊全", () => {
    const r = run(null, { type: EVENTS.SUBMIT }, T0);
    expect(r.ok).toBe(true);
    expect(r.outcome).toBe(OUTCOMES.REQUEST_CREATED);
    expect(r.record).toEqual(rec());
    expect(Object.keys(r.record).sort()).toEqual([...RECORD_KEYS].sort());
  });

  test("冷靜期中再申請 → 已申請，不重建", () => {
    expect(run(rec(), { type: EVENTS.SUBMIT }, T0 + DAY_MS))
      .toEqual(rejected(REASONS.ALREADY_REQUESTED, STATES.COOLING_OFF));
  });

  test("撤回或完成後可重新申請，冷靜期重算", () => {
    for (const prior of [
      rec({ state: STATES.WITHDRAWN, withdrawnBy: "self" }),
      rec({ ...EXECUTING, state: STATES.COMPLETED, completedAt: EXEC_T }),
    ]) {
      const r = run(prior, { type: EVENTS.SUBMIT }, EXEC_T + DAY_MS);
      expect(r.ok).toBe(true);
      expect(r.record).toEqual(rec({ requestedAt: EXEC_T + DAY_MS }));
    }
  });
});

describe("冷靜期內登入與撤回", () => {
  test("冷靜期內登入 → 照常可用並提示，不自動撤回、狀態不變", () => {
    const r = run(rec(), { type: EVENTS.LOGIN }, T0 + DAY_MS);
    expect(r).toEqual({ ok: true, outcome: OUTCOMES.LOGIN_WITH_PENDING_NOTICE, record: rec() });
  });

  const WITHDRAWN_SELF = rec({ state: STATES.WITHDRAWN, withdrawnBy: "self" });

  test("冷靜期內本人撤回 → withdrawn（self）", () => {
    const r = run(rec(), { type: EVENTS.WITHDRAW }, COOL_END - 1);
    expect(r.ok).toBe(true);
    expect(r.outcome).toBe(OUTCOMES.WITHDRAWN_BY_SELF);
    expect(r.record).toEqual(WITHDRAWN_SELF);
  });

  test("冷靜期剛好滿 7 天（排程尚未推進）仍可撤回", () => {
    expect(run(rec(), { type: EVENTS.WITHDRAW }, COOL_END).record).toEqual(WITHDRAWN_SELF);
  });

  test("待處理職務 → 可自助撤回", () => {
    const r = run(rec({ state: STATES.PENDING_DUTIES }), { type: EVENTS.WITHDRAW }, COOL_END + DAY_MS);
    expect(r.outcome).toBe(OUTCOMES.WITHDRAWN_BY_SELF);
    expect(r.record).toEqual(WITHDRAWN_SELF);
  });

  test("待確認（已有摘要）→ 可自助撤回，摘要清掉", () => {
    const r = run(AWAITING_WITH_SUMMARY, { type: EVENTS.WITHDRAW }, ISSUED_AT + HOUR_MS);
    expect(r.outcome).toBe(OUTCOMES.WITHDRAWN_BY_SELF);
    expect(r.record).toEqual(WITHDRAWN_SELF);
    expect(r.record.summaryHash).toBeNull();
    expect(r.record.summaryIssuedAt).toBeNull();
  });

  test("從待處理職務進入的需人工 → 可自助撤回，manualFrom 清掉", () => {
    const m = rec({ state: STATES.MANUAL_REVIEW, manualFrom: STATES.PENDING_DUTIES });
    const r = run(m, { type: EVENTS.WITHDRAW }, DUTY_END);
    expect(r.outcome).toBe(OUTCOMES.WITHDRAWN_BY_SELF);
    expect(r.record).toEqual(WITHDRAWN_SELF);
  });

  test("撤回後再申請 → 新申請（冷靜期從新的申請時間起算）", () => {
    const w = run(AWAITING_WITH_SUMMARY, { type: EVENTS.WITHDRAW }, ISSUED_AT + HOUR_MS).record;
    const r = run(w, { type: EVENTS.SUBMIT }, ISSUED_AT + 2 * HOUR_MS);
    expect(r.outcome).toBe(OUTCOMES.REQUEST_CREATED);
    expect(r.record).toEqual(rec({ requestedAt: ISSUED_AT + 2 * HOUR_MS }));
  });

  test("站長取消：與本人撤回同樣的四種狀態皆可，摘要清掉", () => {
    for (const r0 of [
      rec(),
      rec({ state: STATES.PENDING_DUTIES }),
      AWAITING_WITH_SUMMARY,
      rec({ state: STATES.MANUAL_REVIEW, manualFrom: STATES.PENDING_DUTIES }),
    ]) {
      const c = run(r0, { type: EVENTS.OWNER_CANCEL }, DUTY_END);
      expect(c.outcome).toBe(OUTCOMES.CANCELLED_BY_OWNER);
      expect(c.record).toEqual(rec({ state: STATES.WITHDRAWN, withdrawnBy: "owner" }));
    }
  });

  test("撤回後登入 → 一般登入", () => {
    const w = rec({ state: STATES.WITHDRAWN, withdrawnBy: "self" });
    expect(run(w, { type: EVENTS.LOGIN }, COOL_END).outcome).toBe(OUTCOMES.LOGIN_NORMAL);
    expect(run(w, { type: EVENTS.WITHDRAW }, COOL_END)).toEqual(rejected(REASONS.TRANSITION_NOT_ALLOWED, STATES.WITHDRAWN));
  });

  test("沒有申請時登入 → 一般登入；其他事件 → 找不到申請", () => {
    expect(run(null, { type: EVENTS.LOGIN }, T0)).toEqual({ ok: true, outcome: OUTCOMES.LOGIN_NORMAL, record: null });
    expect(run(null, { type: EVENTS.WITHDRAW }, T0)).toEqual(rejected(REASONS.REQUEST_NOT_FOUND, null));
  });
});

describe("冷靜期結束與 14 天處理職務寬限", () => {
  test("冷靜期未滿 → 不變", () => {
    expect(run(rec(), { type: EVENTS.TICK, pendingDutyCount: 1 }, COOL_END - 1).outcome).toBe(OUTCOMES.NO_CHANGE);
  });

  test("冷靜期滿有職務 → 待處理職務；沒有 → 待確認", () => {
    expect(run(rec(), { type: EVENTS.TICK, pendingDutyCount: 2 }, COOL_END).record.state).toBe(STATES.PENDING_DUTIES);
    expect(run(rec(), { type: EVENTS.TICK, pendingDutyCount: 0 }, COOL_END).record.state)
      .toBe(STATES.AWAITING_CONFIRMATION);
  });

  test("冷靜期滿但職務筆數缺漏或型別錯 → 拒絕，不預設前進", () => {
    for (const bad of [undefined, null, -1, 1.5, "0", NaN]) {
      expect(run(rec(), { type: EVENTS.TICK, pendingDutyCount: bad }, COOL_END))
        .toEqual(rejected(REASONS.DUTY_COUNT_INVALID, STATES.COOLING_OFF));
    }
  });

  test("寬限內職務清零 → 待確認；寬限內仍有 → 不變", () => {
    const p = rec({ state: STATES.PENDING_DUTIES });
    expect(run(p, { type: EVENTS.TICK, pendingDutyCount: 0 }, DUTY_END - 1).outcome).toBe(OUTCOMES.DUTIES_CLEARED);
    expect(run(p, { type: EVENTS.TICK, pendingDutyCount: 1 }, DUTY_END - 1).outcome).toBe(OUTCOMES.NO_CHANGE);
  });

  test("14 天寬限逾期仍有職務 → 需人工（記錄從待處理職務進入）", () => {
    const r = run(rec({ state: STATES.PENDING_DUTIES }), { type: EVENTS.TICK, pendingDutyCount: 1 }, DUTY_END);
    expect(r.ok).toBe(true);
    expect(r.outcome).toBe(OUTCOMES.DUTY_GRACE_EXPIRED);
    expect(r.record).toEqual(rec({ state: STATES.MANUAL_REVIEW, manualFrom: STATES.PENDING_DUTIES }));
  });

  test("寬限逾期進需人工後：登入照常提示、站長可取消；職務清零才可續到待確認", () => {
    const m = rec({ state: STATES.MANUAL_REVIEW, manualFrom: STATES.PENDING_DUTIES });
    expect(run(m, { type: EVENTS.LOGIN }, DUTY_END).outcome).toBe(OUTCOMES.LOGIN_WITH_PENDING_NOTICE);
    expect(run(m, { type: EVENTS.OWNER_CANCEL }, DUTY_END).record.state).toBe(STATES.WITHDRAWN);
    expect(run(m, { type: EVENTS.MANUAL_RESUME, pendingDutyCount: 1 }, DUTY_END))
      .toEqual(rejected(REASONS.DUTIES_OUTSTANDING, STATES.MANUAL_REVIEW));
    const r = run(m, { type: EVENTS.MANUAL_RESUME, pendingDutyCount: 0 }, DUTY_END);
    expect(r.outcome).toBe(OUTCOMES.RESUMED_TO_CONFIRMATION);
    expect(r.record).toEqual(AWAITING);
  });

  test("30 天完成期限逾期不改狀態（申請本身不失效）", () => {
    const late = T0 + 31 * DAY_MS;
    expect(run(AWAITING, { type: EVENTS.TICK }, late)).toEqual({ ok: true, outcome: OUTCOMES.NO_CHANGE, record: AWAITING });
  });
});

describe("試算摘要與站長確認", () => {
  test("產生摘要 → 記下雜湊與時間；雜湊格式錯 → 拒絕", () => {
    const r = run(AWAITING, { type: EVENTS.SUMMARY_ISSUED, summaryHash: HASH_A }, ISSUED_AT);
    expect(r.record).toEqual(AWAITING_WITH_SUMMARY);
    for (const bad of [undefined, "", "A".repeat(64), "a".repeat(63), 123]) {
      expect(run(AWAITING, { type: EVENTS.SUMMARY_ISSUED, summaryHash: bad }, ISSUED_AT))
        .toEqual(rejected(REASONS.SUMMARY_HASH_INVALID, STATES.AWAITING_CONFIRMATION));
    }
  });

  test("雜湊相符且計畫可執行 → 執行中", () => {
    const r = run(AWAITING_WITH_SUMMARY, {
      type: EVENTS.OWNER_CONFIRM, confirmedHash: HASH_A, currentPlanHash: HASH_A, planExecutable: true,
    }, ISSUED_AT + HOUR_MS);
    expect(r.outcome).toBe(OUTCOMES.EXECUTION_STARTED);
    expect(r.record).toEqual(EXECUTING);
  });

  test("摘要雜湊不符（站長看到的或確認當下重算的）→ 作廢摘要、留在待確認等重產", () => {
    for (const [confirmedHash, currentPlanHash] of [[HASH_B, HASH_A], [HASH_A, HASH_B]]) {
      const r = run(AWAITING_WITH_SUMMARY, {
        type: EVENTS.OWNER_CONFIRM, confirmedHash, currentPlanHash, planExecutable: true,
      }, ISSUED_AT + HOUR_MS);
      expect(r.ok).toBe(true);
      expect(r.outcome).toBe(OUTCOMES.SUMMARY_VOIDED_HASH_MISMATCH);
      expect(r.record).toEqual(AWAITING);
    }
  });

  test("作廢後重產新摘要即可再確認", () => {
    const issued = run(AWAITING, { type: EVENTS.SUMMARY_ISSUED, summaryHash: HASH_B }, ISSUED_AT + 2 * HOUR_MS).record;
    const r = run(issued, {
      type: EVENTS.OWNER_CONFIRM, confirmedHash: HASH_B, currentPlanHash: HASH_B, planExecutable: true,
    }, ISSUED_AT + 3 * HOUR_MS);
    expect(r.record.state).toBe(STATES.EXECUTING);
  });

  test("確認碼 72 小時（等於即逾時）→ 作廢；排程推進也會作廢", () => {
    const expire = ISSUED_AT + 72 * HOUR_MS;
    const confirm = {
      type: EVENTS.OWNER_CONFIRM, confirmedHash: HASH_A, currentPlanHash: HASH_A, planExecutable: true,
    };
    expect(run(AWAITING_WITH_SUMMARY, confirm, expire - 1).record.state).toBe(STATES.EXECUTING);
    const r = run(AWAITING_WITH_SUMMARY, confirm, expire);
    expect(r.outcome).toBe(OUTCOMES.SUMMARY_VOIDED_EXPIRED);
    expect(r.record).toEqual(AWAITING);
    expect(run(AWAITING_WITH_SUMMARY, { type: EVENTS.TICK }, expire).outcome).toBe(OUTCOMES.SUMMARY_VOIDED_EXPIRED);
    expect(run(AWAITING_WITH_SUMMARY, { type: EVENTS.TICK }, expire - 1).outcome).toBe(OUTCOMES.NO_CHANGE);
  });

  test("計畫含待定項（不可執行）→ 拒絕確認", () => {
    for (const planExecutable of [false, undefined, "true", 1]) {
      expect(run(AWAITING_WITH_SUMMARY, {
        type: EVENTS.OWNER_CONFIRM, confirmedHash: HASH_A, currentPlanHash: HASH_A, planExecutable,
      }, ISSUED_AT + HOUR_MS)).toEqual(rejected(REASONS.PLAN_NOT_EXECUTABLE, STATES.AWAITING_CONFIRMATION));
    }
  });

  test("沒有摘要、雜湊格式錯、狀態不對 → 拒絕", () => {
    const confirm = { type: EVENTS.OWNER_CONFIRM, confirmedHash: HASH_A, currentPlanHash: HASH_A, planExecutable: true };
    expect(run(AWAITING, confirm, ISSUED_AT)).toEqual(rejected(REASONS.SUMMARY_MISSING, STATES.AWAITING_CONFIRMATION));
    expect(run(AWAITING_WITH_SUMMARY, { ...confirm, confirmedHash: "x" }, ISSUED_AT))
      .toEqual(rejected(REASONS.SUMMARY_HASH_INVALID, STATES.AWAITING_CONFIRMATION));
    expect(run(rec(), confirm, T0)).toEqual(rejected(REASONS.TRANSITION_NOT_ALLOWED, STATES.COOLING_OFF));
    expect(run(EXECUTING, confirm, EXEC_T)).toEqual(rejected(REASONS.DELETION_IN_PROGRESS, STATES.EXECUTING));
  });
});

describe("執行中與完成", () => {
  test("執行中本人登入 → 回「進行中」，不重建、不改紀錄", () => {
    const r = run(EXECUTING, { type: EVENTS.LOGIN }, EXEC_T);
    expect(r).toEqual({ ok: true, outcome: OUTCOMES.LOGIN_DELETION_IN_PROGRESS, record: EXECUTING });
  });

  test("執行中再申請、撤回、站長取消 → 進行中拒絕", () => {
    for (const type of [EVENTS.SUBMIT, EVENTS.WITHDRAW, EVENTS.OWNER_CANCEL]) {
      expect(run(EXECUTING, { type }, EXEC_T)).toEqual(rejected(REASONS.DELETION_IN_PROGRESS, STATES.EXECUTING));
    }
  });

  test("執行中站長取消（§3.1761 甲）：游標 step1／step2 且已還原 → withdrawn（owner）；其他一律拒絕", () => {
    for (const execCursor of ["step1_lockout", "step2_wait"]) {
      const r = run(EXECUTING, { type: EVENTS.OWNER_CANCEL, execCursor, restored: true }, EXEC_T);
      expect(r.ok).toBe(true);
      expect(r.outcome).toBe(OUTCOMES.CANCELLED_BY_OWNER);
      expect(r.record).toEqual({
        ...EXECUTING,
        state: STATES.WITHDRAWN,
        withdrawnBy: "owner",
        summaryHash: null,
        summaryIssuedAt: null,
        executionStartedAt: null,
      });
    }
    for (const event of [
      { execCursor: "step3_ready", restored: true },
      { execCursor: "step2_wait", restored: false },
      { execCursor: "step2_wait" },
      { restored: true },
    ]) {
      expect(run(EXECUTING, { type: EVENTS.OWNER_CANCEL, ...event }, EXEC_T))
        .toEqual(rejected(REASONS.DELETION_IN_PROGRESS, STATES.EXECUTING));
    }
    expect(run(EXECUTING, { type: EVENTS.WITHDRAW, execCursor: "step2_wait", restored: true }, EXEC_T))
      .toEqual(rejected(REASONS.DELETION_IN_PROGRESS, STATES.EXECUTING));
  });

  test("需人工（從執行中進入）站長取消（卡 F §3.1765）：游標 step1／step2 且已還原 → withdrawn（owner）；其他拒絕", () => {
    const m = run(EXECUTING, { type: EVENTS.STEP_FAILED }, EXEC_T).record;
    for (const execCursor of ["step1_lockout", "step2_wait"]) {
      const r = run(m, { type: EVENTS.OWNER_CANCEL, execCursor, restored: true }, EXEC_T);
      expect(r.ok).toBe(true);
      expect(r.outcome).toBe(OUTCOMES.CANCELLED_BY_OWNER);
      expect(r.record).toEqual({
        ...m,
        state: STATES.WITHDRAWN,
        withdrawnBy: "owner",
        manualFrom: null,
        summaryHash: null,
        summaryIssuedAt: null,
        executionStartedAt: null,
      });
    }
    for (const event of [
      { execCursor: "step3_ready", restored: true },
      { execCursor: "step2_wait", restored: false },
      { execCursor: "step1_lockout" },
      { restored: true },
    ]) {
      expect(run(m, { type: EVENTS.OWNER_CANCEL, ...event }, EXEC_T))
        .toEqual(rejected(REASONS.DELETION_IN_PROGRESS, STATES.MANUAL_REVIEW));
    }
    expect(run(m, { type: EVENTS.WITHDRAW, execCursor: "step2_wait", restored: true }, EXEC_T))
      .toEqual(rejected(REASONS.DELETION_IN_PROGRESS, STATES.MANUAL_REVIEW));
  });

  test("步驟失敗 → 需人工；需人工期間登入仍是進行中、不能撤回；續跑回執行中", () => {
    const m = run(EXECUTING, { type: EVENTS.STEP_FAILED }, EXEC_T).record;
    expect(m).toEqual({ ...EXECUTING, state: STATES.MANUAL_REVIEW, manualFrom: STATES.EXECUTING });
    expect(run(m, { type: EVENTS.LOGIN }, EXEC_T).outcome).toBe(OUTCOMES.LOGIN_DELETION_IN_PROGRESS);
    expect(run(m, { type: EVENTS.SUBMIT }, EXEC_T)).toEqual(rejected(REASONS.DELETION_IN_PROGRESS, STATES.MANUAL_REVIEW));
    expect(run(m, { type: EVENTS.OWNER_CANCEL }, EXEC_T))
      .toEqual(rejected(REASONS.DELETION_IN_PROGRESS, STATES.MANUAL_REVIEW));
    expect(run(m, { type: EVENTS.WITHDRAW }, EXEC_T))
      .toEqual(rejected(REASONS.DELETION_IN_PROGRESS, STATES.MANUAL_REVIEW));
    expect(run(m, { type: EVENTS.MANUAL_RESUME }, EXEC_T).record).toEqual(EXECUTING);
  });

  test("續跑不重置計時：隔 20 天續跑，requestedAt、executionStartedAt、摘要與各期限不變（§3.1771）", () => {
    const m = run(EXECUTING, { type: EVENTS.STEP_FAILED }, EXEC_T).record;
    const later = EXEC_T + 20 * DAY_MS;
    const r = run(m, { type: EVENTS.MANUAL_RESUME }, later);
    expect(r.ok).toBe(true);
    expect(r.record).toEqual(EXECUTING);
    expect(getDeadlines(r.record)).toEqual(getDeadlines(EXECUTING));
  });

  test("殘留為零 → 完成；殘留不為零 → 需人工；殘留筆數不合法 → 拒絕", () => {
    const done = run(EXECUTING, { type: EVENTS.EXECUTION_FINISHED, residualCount: 0 }, EXEC_T);
    expect(done.outcome).toBe(OUTCOMES.COMPLETED);
    expect(done.record).toEqual({ ...EXECUTING, state: STATES.COMPLETED, completedAt: EXEC_T });
    const left = run(EXECUTING, { type: EVENTS.EXECUTION_FINISHED, residualCount: 3 }, EXEC_T);
    expect(left.outcome).toBe(OUTCOMES.RESIDUAL_NOT_ZERO);
    expect(left.record.manualFrom).toBe(STATES.EXECUTING);
    expect(run(EXECUTING, { type: EVENTS.EXECUTION_FINISHED }, EXEC_T))
      .toEqual(rejected(REASONS.RESIDUAL_COUNT_INVALID, STATES.EXECUTING));
  });

  test("完成後登入 → 視為新使用者", () => {
    const done = { ...EXECUTING, state: STATES.COMPLETED, completedAt: EXEC_T };
    expect(run(done, { type: EVENTS.LOGIN }, EXEC_T).outcome).toBe(OUTCOMES.LOGIN_AS_NEW_USER);
  });

  test("執行中排程推進不改狀態；非執行中不能回報步驟失敗或完成", () => {
    expect(run(EXECUTING, { type: EVENTS.TICK }, T0 + 40 * DAY_MS).record).toEqual(EXECUTING);
    expect(run(AWAITING, { type: EVENTS.STEP_FAILED }, COOL_END))
      .toEqual(rejected(REASONS.TRANSITION_NOT_ALLOWED, STATES.AWAITING_CONFIRMATION));
    expect(run(AWAITING, { type: EVENTS.EXECUTION_FINISHED, residualCount: 0 }, COOL_END))
      .toEqual(rejected(REASONS.TRANSITION_NOT_ALLOWED, STATES.AWAITING_CONFIRMATION));
  });
});

describe("fail-closed", () => {
  test("輸入不是物件或缺 key → input_invalid", () => {
    for (const bad of [undefined, null, 1, "x", [], { event: { type: EVENTS.LOGIN }, nowMs: T0 },
      { record: null, nowMs: T0 }, { record: null, event: { type: EVENTS.LOGIN } }]) {
      expect(transition(bad)).toEqual(rejected(REASONS.INPUT_INVALID, null));
    }
  });

  test("未知事件 → event_unknown（含原型屬性名、大小寫、前後空白）", () => {
    for (const type of ["", "LOGIN", " login", "toString", "__proto__", "constructor", undefined, 1]) {
      expect(run(rec(), { type }, T0)).toEqual(rejected(REASONS.EVENT_UNKNOWN, STATES.COOLING_OFF));
    }
    expect(run(rec(), null, T0)).toEqual(rejected(REASONS.EVENT_UNKNOWN, STATES.COOLING_OFF));
  });

  test("未知狀態 → state_unknown，不預設前進", () => {
    for (const state of ["requested", "voided", "COOLING_OFF", "", null]) {
      expect(run(rec({ state }), { type: EVENTS.TICK, pendingDutyCount: 0 }, COOL_END))
        .toEqual(rejected(REASONS.STATE_UNKNOWN, null));
    }
  });

  test("紀錄缺欄位或欄位不合法 → record_invalid", () => {
    for (const key of RECORD_KEYS.filter((k) => k !== "state")) {
      const r = rec();
      delete r[key];
      expect(run(r, { type: EVENTS.LOGIN }, T0)).toEqual(rejected(REASONS.RECORD_INVALID, STATES.COOLING_OFF));
    }
    const bad = [
      rec({ requestedAt: "1800000000000" }),
      rec({ requestedAt: -1 }),
      rec({ requestedAt: 1.5 }),
      rec({ summaryHash: HASH_A, summaryIssuedAt: null, state: STATES.AWAITING_CONFIRMATION }),
      rec({ summaryHash: HASH_A, summaryIssuedAt: ISSUED_AT }), // 冷靜期不應有摘要
      rec({ state: STATES.EXECUTING }), // 缺執行開始時間與摘要
      rec({ state: STATES.MANUAL_REVIEW }), // 缺 manualFrom
      rec({ state: STATES.MANUAL_REVIEW, manualFrom: STATES.COOLING_OFF }),
      rec({ manualFrom: STATES.EXECUTING }),
      rec({ state: STATES.WITHDRAWN }), // 缺撤回者
      rec({ state: STATES.WITHDRAWN, withdrawnBy: "admin" }),
      rec({ withdrawnBy: "self" }),
      { ...EXECUTING, state: STATES.COMPLETED }, // 缺完成時間
      rec({ completedAt: T0 }),
    ];
    for (const r of bad) {
      expect(run(r, { type: EVENTS.LOGIN }, EXEC_T)).toEqual(rejected(REASONS.RECORD_INVALID, r.state));
    }
    expect(run([], { type: EVENTS.LOGIN }, T0)).toEqual(rejected(REASONS.RECORD_INVALID, null));
  });

  test("時間不合法 → now_invalid；早於紀錄時間 → time_before_record", () => {
    for (const nowMs of [undefined, null, NaN, Infinity, -1, 1.5, "1800000000000", 2 ** 60]) {
      expect(run(rec(), { type: EVENTS.WITHDRAW }, nowMs)).toEqual(rejected(REASONS.NOW_INVALID, STATES.COOLING_OFF));
    }
    expect(run(rec(), { type: EVENTS.WITHDRAW }, T0 - 1))
      .toEqual(rejected(REASONS.TIME_BEFORE_RECORD, STATES.COOLING_OFF));
    expect(run(EXECUTING, { type: EVENTS.LOGIN }, ISSUED_AT))
      .toEqual(rejected(REASONS.TIME_BEFORE_RECORD, STATES.EXECUTING));
    expect(run(null, { type: EVENTS.SUBMIT }, NaN)).toEqual(rejected(REASONS.NOW_INVALID, null));
  });

  test("不修改輸入紀錄", () => {
    const r = Object.freeze(rec());
    expect(() => run(r, { type: EVENTS.WITHDRAW }, T0 + 1)).not.toThrow();
    expect(r.state).toBe(STATES.COOLING_OFF);
  });
});

describe("純函式與未接線", () => {
  test("沒有 require、Date、亂數、環境變數；index.js 沒有引用", () => {
    const src = fs.readFileSync(path.join(__dirname, "../../functions/account-deletion-state.js"), "utf8");
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/\brequire\s*\(/);
    expect(code).not.toMatch(/\bDate\b/);
    expect(code).not.toMatch(/Math\.random/);
    expect(code).not.toMatch(/process\.env/);
    expect(code).not.toMatch(/\bimport\b/);
    const indexSrc = fs.readFileSync(path.join(__dirname, "../../functions/index.js"), "utf8");
    expect(indexSrc).not.toMatch(/account-deletion-state/);
  });
});
