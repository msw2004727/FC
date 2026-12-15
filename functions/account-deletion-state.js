"use strict";

/**
 * 刪除帳號申請的狀態機（Android 上架刪除帳號，先行卡 ③B；設計書 3a 第 5.2、5.9、13.1、13.4、十四節）
 *
 * - 純函式：無 I/O、不 require 任何套件、不讀時間（現在時間由參數 nowMs 傳入）、不讀環境變數、不用亂數。
 * - 本檔目前**沒有接線**：functions/index.js 沒有引用，不匯出成 Cloud Function，也不寫任何資料庫。
 * - 入口 transition({ record, event, nowMs })：
 *     成功 → { ok: true,  outcome, record }   record 為新物件（八個欄位固定齊全，不適用者為 null）
 *     拒絕 → { ok: false, reason,  state }    state 為目前狀態（無法辨識時為 null）
 *   fail-closed：未知狀態、未知事件、紀錄缺欄位或欄位不合法、時間不合法（非有限整數、早於紀錄內任一時間）
 *   一律拒絕，**不會預設前進**。呼叫端只能在 ok === true 時寫回 record。
 * - 狀態（STATES）：
 *     cooling_off（已申請／冷靜期）→ pending_duties（待處理職務）或 awaiting_confirmation（待站長確認）
 *     → executing（執行中）→ completed（完成）；任何步驟失敗、寬限逾期 → manual_review（需人工）；
 *     本人撤回或站長取消 → withdrawn（撤回）。
 *   「申請」是 SUBMIT 事件（沒有紀錄或上一筆已結束時建立新紀錄），不另設狀態。
 *   「作廢」指試算摘要作廢：摘要雜湊不符或確認碼逾時，清掉 summaryHash／summaryIssuedAt、狀態留在
 *   awaiting_confirmation 等重產（5.2「申請本身不失效」、13.4「整筆作廢重產」），所以不是申請的終態。
 *
 * 待確認假設（設計書未寫清楚，由本檔先定，送顧問裁定）：
 *   B1 時間一律 epoch 毫秒整數；邊界「等於」算已到期（同 ③A 的 A3）：nowMs >= 冷靜期結束 即冷靜期已過。
 *   B2 14 天處理職務從**冷靜期結束**起算（第十四節只寫「7 天冷靜期／14 天處理職務／30 天內完成」）；
 *      7 + 14 = 21 天，留 9 天給站長確認與執行，仍在 30 天內。
 *   B3 「待處理職務」只算**不處理就不能完成**的職務（目前只有俱樂部主席未移交，card-2 teams 列「不移交不能完成」）。
 *      （站長 2026-12-14 題 5 另定：進行中的舊友誼賽主辦也會卡住，同樣計入 pendingDutyCount；card-2-result.md 第十節。）
 *      主辦中的未來活動逾期會自動轉委託人或取消（第十四節），由執行計畫處理，不卡在這裡；進行中賽事主辦分兩段
 *      完成（第十四節），也不卡。職務筆數由呼叫端在 TICK／MANUAL_RESUME 傳入 pendingDutyCount。
 *   B4 14 天寬限逾期仍有職務 → manual_review（需人工），不自動前進、不自動撤回（設計書未寫逾期後怎麼辦）。
 *   B5 30 天完成期限逾期**不改狀態**（5.2「申請本身不失效」），只由 getDeadlines()／getCompletionStatus()
 *      提供期限與逾期天數給提醒用。
 *   B6 確認碼 72 小時從摘要產生（SUMMARY_ISSUED）起算；逾時或雜湊不符都回 ok:true 並作廢摘要（不是拒絕），
 *      因為作廢本身是要被寫回的狀態變化。OWNER_CONFIRM 要求「站長看到的雜湊」與「確認當下重算的雜湊」
 *      都等於紀錄上的 summaryHash。
 *   B7（顧問裁定）**執行開始前本人都可自助撤回**：cooling_off、pending_duties、awaiting_confirmation、
 *      從 pending_duties 進入的 manual_review 都可 WITHDRAW → withdrawn（self），並清掉摘要與 manualFrom。
 *      7 天冷靜期的意義是「這段期間站方不會開始處理」，不是撤回期限。站長取消可用的狀態與本人撤回相同。
 *      （取代第一版「冷靜期滿即不能自助撤回」。）
 *      執行中的站長取消（顧問 §3.1761 甲）：只在 executing、游標還在 step1_lockout／step2_wait，且呼叫端已照步驟 ①
 *      的快照還原完畢（event.restored === true、event.execCursor）時可取消 → withdrawn（owner），清掉 executionStartedAt。
 *      游標到 step3_ready 以後一律拒絕。本人撤回不適用（執行開始後仍不能自助撤回）。
 *      需人工之後能做什麼：
 *        - 從執行中進入（步驟失敗、殘留不為零）：可續跑（MANUAL_RESUME 回 executing）；本人不能撤回。
 *          游標仍在 step1_lockout／step2_wait 且已照快照還原（event.restored、event.execCursor）時，站長可取消
 *          → withdrawn（owner），條件與執行中相同（卡 F，顧問 §3.1765；取代「從執行中進入只能續跑」）。
 *        - 從待處理職務進入（14 天寬限逾期）：職務清零後可續跑回 awaiting_confirmation；可由站長取消；可由本人撤回。
 *   B8 執行中（或從執行中進入的需人工）本人登入回 login_deletion_in_progress、再次申請回 deletion_in_progress 拒絕，
 *      都不建立新紀錄（13.1 重建競態）。真正擋登入簽發的是封鎖標記，本函式只給判斷。
 *   B9 完成後再申請視為新申請（同一 uid 已是全新使用者，5.2）；撤回後再申請也是新申請，冷靜期重新計算。
 *   B10 摘要雜湊格式定為 64 位小寫十六進位（sha-256 hex）。
 *   B11 getCompletionStatus(record, nowMs)：回 { overdue, overdueDays, state, completionDeadlineAt }；
 *      逾期天數 = floor((nowMs − 期限) / 1 天)，nowMs 等於期限即算逾期（overdue = true、0 天）。
 *      已完成／已撤回回「不逾期」。紀錄或時間不合法回 null（同 getDeadlines()）。不改任何狀態。
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

// ── 站長決定的期限（第十四節：7 天冷靜期／14 天處理職務／30 天內完成）與 5.2 的確認碼時效 ──
const COOLING_OFF_DAYS = 7;
const DUTY_GRACE_DAYS = 14;
const COMPLETION_DEADLINE_DAYS = 30;
const CONFIRMATION_VALID_HOURS = 72;

const STATES = Object.freeze({
  COOLING_OFF: "cooling_off",
  PENDING_DUTIES: "pending_duties",
  AWAITING_CONFIRMATION: "awaiting_confirmation",
  EXECUTING: "executing",
  COMPLETED: "completed",
  WITHDRAWN: "withdrawn",
  MANUAL_REVIEW: "manual_review",
});

const EVENTS = Object.freeze({
  SUBMIT: "submit", // 本人送出申請
  LOGIN: "login", // 本人登入
  WITHDRAW: "withdraw", // 本人撤回
  OWNER_CANCEL: "owner_cancel", // 站長在確認前取消
  TICK: "tick", // 排程時間推進（需 pendingDutyCount）
  SUMMARY_ISSUED: "summary_issued", // 產生試算摘要（需 summaryHash）
  OWNER_CONFIRM: "owner_confirm", // 站長確認（需 confirmedHash、currentPlanHash、planExecutable）
  STEP_FAILED: "step_failed", // 執行中某一步失敗
  EXECUTION_FINISHED: "execution_finished", // 全部步驟跑完（需 residualCount）
  MANUAL_RESUME: "manual_resume", // 站長從需人工續跑
});

const OUTCOMES = Object.freeze({
  REQUEST_CREATED: "request_created",
  LOGIN_NORMAL: "login_normal",
  LOGIN_WITH_PENDING_NOTICE: "login_with_pending_notice",
  LOGIN_DELETION_IN_PROGRESS: "login_deletion_in_progress",
  LOGIN_AS_NEW_USER: "login_as_new_user",
  WITHDRAWN_BY_SELF: "withdrawn_by_self",
  CANCELLED_BY_OWNER: "cancelled_by_owner",
  NO_CHANGE: "no_change",
  COOLING_ENDED_WITH_DUTIES: "cooling_ended_with_duties",
  COOLING_ENDED_AWAITING: "cooling_ended_awaiting",
  DUTIES_CLEARED: "duties_cleared",
  DUTY_GRACE_EXPIRED: "duty_grace_expired",
  SUMMARY_ISSUED: "summary_issued",
  SUMMARY_VOIDED_EXPIRED: "summary_voided_expired",
  SUMMARY_VOIDED_HASH_MISMATCH: "summary_voided_hash_mismatch",
  EXECUTION_STARTED: "execution_started",
  EXECUTION_FAILED: "execution_failed",
  COMPLETED: "completed",
  RESIDUAL_NOT_ZERO: "residual_not_zero",
  RESUMED_EXECUTION: "resumed_execution",
  RESUMED_TO_CONFIRMATION: "resumed_to_confirmation",
});

const REASONS = Object.freeze({
  INPUT_INVALID: "input_invalid",
  EVENT_UNKNOWN: "event_unknown",
  STATE_UNKNOWN: "state_unknown",
  RECORD_INVALID: "record_invalid",
  REQUEST_NOT_FOUND: "request_not_found",
  NOW_INVALID: "now_invalid",
  TIME_BEFORE_RECORD: "time_before_record",
  TRANSITION_NOT_ALLOWED: "transition_not_allowed",
  ALREADY_REQUESTED: "already_requested",
  DELETION_IN_PROGRESS: "deletion_in_progress",
  DUTY_COUNT_INVALID: "duty_count_invalid",
  DUTIES_OUTSTANDING: "duties_outstanding",
  SUMMARY_HASH_INVALID: "summary_hash_invalid",
  SUMMARY_MISSING: "summary_missing",
  PLAN_NOT_EXECUTABLE: "plan_not_executable",
  RESIDUAL_COUNT_INVALID: "residual_count_invalid",
});

const WITHDRAWN_BY = Object.freeze({ SELF: "self", OWNER: "owner" });

// 紀錄固定欄位（缺任何一個 key 即拒絕；不適用者為 null）
const RECORD_KEYS = Object.freeze([
  "state",
  "requestedAt",
  "summaryHash",
  "summaryIssuedAt",
  "executionStartedAt",
  "manualFrom",
  "withdrawnBy",
  "completedAt",
]);

const TIME_KEYS = Object.freeze(["requestedAt", "summaryIssuedAt", "executionStartedAt", "completedAt"]);
const HASH_RE = /^[0-9a-f]{64}$/;
const STATE_VALUES = Object.freeze(Object.values(STATES));
const EVENT_VALUES = Object.freeze(Object.values(EVENTS));

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isTime(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isHash(value) {
  return typeof value === "string" && HASH_RE.test(value);
}

function ok(outcome, record) {
  return { ok: true, outcome, record };
}

function reject(reason, state) {
  return { ok: false, reason, state: STATE_VALUES.includes(state) ? state : null };
}

function emptyRecord() {
  return {
    state: null,
    requestedAt: null,
    summaryHash: null,
    summaryIssuedAt: null,
    executionStartedAt: null,
    manualFrom: null,
    withdrawnBy: null,
    completedAt: null,
  };
}

function withChanges(record, changes) {
  const next = emptyRecord();
  for (const key of RECORD_KEYS) next[key] = record[key];
  return Object.assign(next, changes);
}

/** 執行已開始（不可撤回、登入要擋）：executing，或從 executing 進入的 manual_review */
function isExecutionStarted(record) {
  return record.state === STATES.EXECUTING
    || (record.state === STATES.MANUAL_REVIEW && record.manualFrom === STATES.EXECUTING);
}

/**
 * 驗證紀錄形狀與各狀態必填欄位。回傳 null 表示合法，否則回拒絕原因。
 */
function validateRecord(record) {
  if (!isPlainObject(record)) return REASONS.RECORD_INVALID;
  for (const key of RECORD_KEYS) {
    if (!hasOwn(record, key)) return REASONS.RECORD_INVALID;
  }
  if (!STATE_VALUES.includes(record.state)) return REASONS.STATE_UNKNOWN;
  if (!isTime(record.requestedAt)) return REASONS.RECORD_INVALID;
  for (const key of TIME_KEYS) {
    if (record[key] !== null && !isTime(record[key])) return REASONS.RECORD_INVALID;
  }
  // 摘要雜湊與產生時間必須成對
  const hasSummary = record.summaryHash !== null || record.summaryIssuedAt !== null;
  if (hasSummary && (!isHash(record.summaryHash) || record.summaryIssuedAt === null)) {
    return REASONS.RECORD_INVALID;
  }
  const s = record.state;
  // 冷靜期與待處理職務不應有摘要
  if ((s === STATES.COOLING_OFF || s === STATES.PENDING_DUTIES) && hasSummary) return REASONS.RECORD_INVALID;
  // 執行開始時間：只有執行開始後才有，且執行中必有
  const execStarted = s === STATES.EXECUTING || s === STATES.COMPLETED
    || (s === STATES.MANUAL_REVIEW && record.manualFrom === STATES.EXECUTING);
  if (execStarted !== (record.executionStartedAt !== null)) return REASONS.RECORD_INVALID;
  if (execStarted && !hasSummary) return REASONS.RECORD_INVALID;
  // 需人工必須記錄從哪裡進來
  if (s === STATES.MANUAL_REVIEW) {
    if (record.manualFrom !== STATES.EXECUTING && record.manualFrom !== STATES.PENDING_DUTIES) {
      return REASONS.RECORD_INVALID;
    }
  } else if (record.manualFrom !== null) {
    return REASONS.RECORD_INVALID;
  }
  // 撤回者
  if (s === STATES.WITHDRAWN) {
    if (record.withdrawnBy !== WITHDRAWN_BY.SELF && record.withdrawnBy !== WITHDRAWN_BY.OWNER) {
      return REASONS.RECORD_INVALID;
    }
  } else if (record.withdrawnBy !== null) {
    return REASONS.RECORD_INVALID;
  }
  // 完成時間
  if ((s === STATES.COMPLETED) !== (record.completedAt !== null)) return REASONS.RECORD_INVALID;
  return null;
}

/** 各期限（epoch 毫秒）。紀錄不合法時回 null。 */
function getDeadlines(record) {
  if (validateRecord(record) !== null) return null;
  const coolingEndsAt = record.requestedAt + COOLING_OFF_DAYS * DAY_MS;
  return {
    coolingEndsAt,
    dutyDeadlineAt: coolingEndsAt + DUTY_GRACE_DAYS * DAY_MS,
    completionDeadlineAt: record.requestedAt + COMPLETION_DEADLINE_DAYS * DAY_MS,
    summaryExpiresAt: record.summaryIssuedAt === null
      ? null : record.summaryIssuedAt + CONFIRMATION_VALID_HOURS * HOUR_MS,
  };
}

/**
 * 30 天完成期限狀態（B11）：只回報、不改任何狀態（B5）。
 * @returns {{overdue: boolean, overdueDays: number, state: string, completionDeadlineAt: number}|null}
 *          紀錄或 nowMs 不合法、nowMs 早於紀錄內任一時間 → null
 */
function getCompletionStatus(record, nowMs) {
  const deadlines = getDeadlines(record);
  if (deadlines === null || !isTime(nowMs)) return null;
  for (const key of TIME_KEYS) {
    if (record[key] !== null && nowMs < record[key]) return null;
  }
  const settled = record.state === STATES.COMPLETED || record.state === STATES.WITHDRAWN;
  const overdue = !settled && nowMs >= deadlines.completionDeadlineAt;
  return {
    overdue,
    overdueDays: overdue ? Math.floor((nowMs - deadlines.completionDeadlineAt) / DAY_MS) : 0,
    state: record.state,
    completionDeadlineAt: deadlines.completionDeadlineAt,
  };
}

function newRequest(nowMs) {
  return ok(OUTCOMES.REQUEST_CREATED, withChanges(emptyRecord(), {
    state: STATES.COOLING_OFF,
    requestedAt: nowMs,
  }));
}

function handleSubmit(record, nowMs) {
  if (record === null || record.state === STATES.WITHDRAWN || record.state === STATES.COMPLETED) {
    return newRequest(nowMs);
  }
  if (isExecutionStarted(record)) return reject(REASONS.DELETION_IN_PROGRESS, record.state);
  return reject(REASONS.ALREADY_REQUESTED, record.state);
}

function handleLogin(record) {
  if (record === null) return ok(OUTCOMES.LOGIN_NORMAL, null);
  if (isExecutionStarted(record)) return ok(OUTCOMES.LOGIN_DELETION_IN_PROGRESS, record);
  switch (record.state) {
    case STATES.COMPLETED:
      return ok(OUTCOMES.LOGIN_AS_NEW_USER, record);
    case STATES.WITHDRAWN:
      return ok(OUTCOMES.LOGIN_NORMAL, record);
    default:
      // 冷靜期、待處理職務、待確認、從待處理職務進入的需人工：照常可用並提示（登入不自動撤回）
      return ok(OUTCOMES.LOGIN_WITH_PENDING_NOTICE, record);
  }
}

/** 執行開始前可撤回的狀態（B7）：冷靜期、待處理職務、待確認、從待處理職務進入的需人工 */
function isWithdrawable(record) {
  return !isExecutionStarted(record) && (record.state === STATES.COOLING_OFF
    || record.state === STATES.PENDING_DUTIES || record.state === STATES.AWAITING_CONFIRMATION
    || record.state === STATES.MANUAL_REVIEW);
}

function toWithdrawn(record, by, outcome) {
  return ok(outcome, withChanges(record, {
    state: STATES.WITHDRAWN,
    withdrawnBy: by,
    manualFrom: null,
    summaryHash: null,
    summaryIssuedAt: null,
    executionStartedAt: null,
  }));
}

// 顧問 §3.1761 甲：執行中、游標還沒到 step3_ready（只做過步驟 ① 登入鎖定）且呼叫端已照快照還原完畢，站長可取消。
const OWNER_CANCELLABLE_EXEC_CURSORS = Object.freeze(["step1_lockout", "step2_wait"]);

function handleWithdraw(record) {
  if (isExecutionStarted(record)) return reject(REASONS.DELETION_IN_PROGRESS, record.state);
  if (isWithdrawable(record)) return toWithdrawn(record, WITHDRAWN_BY.SELF, OUTCOMES.WITHDRAWN_BY_SELF);
  return reject(REASONS.TRANSITION_NOT_ALLOWED, record.state);
}

function handleOwnerCancel(record, event) {
  // 卡 F（顧問 §3.1765）：從執行中進入的需人工，游標仍在 step1／step2 且已照快照還原，同樣可取消（取代「只能續跑」）。
  if (isExecutionStarted(record) && event.restored === true
    && OWNER_CANCELLABLE_EXEC_CURSORS.includes(event.execCursor)) {
    return toWithdrawn(record, WITHDRAWN_BY.OWNER, OUTCOMES.CANCELLED_BY_OWNER);
  }
  if (isExecutionStarted(record)) return reject(REASONS.DELETION_IN_PROGRESS, record.state);
  if (isWithdrawable(record)) return toWithdrawn(record, WITHDRAWN_BY.OWNER, OUTCOMES.CANCELLED_BY_OWNER);
  return reject(REASONS.TRANSITION_NOT_ALLOWED, record.state);
}

function handleTick(record, event, nowMs, deadlines) {
  switch (record.state) {
    case STATES.COOLING_OFF: {
      if (nowMs < deadlines.coolingEndsAt) return ok(OUTCOMES.NO_CHANGE, record);
      if (!isCount(event.pendingDutyCount)) return reject(REASONS.DUTY_COUNT_INVALID, record.state);
      if (event.pendingDutyCount > 0) {
        return ok(OUTCOMES.COOLING_ENDED_WITH_DUTIES, withChanges(record, { state: STATES.PENDING_DUTIES }));
      }
      return ok(OUTCOMES.COOLING_ENDED_AWAITING, withChanges(record, { state: STATES.AWAITING_CONFIRMATION }));
    }
    case STATES.PENDING_DUTIES: {
      if (!isCount(event.pendingDutyCount)) return reject(REASONS.DUTY_COUNT_INVALID, record.state);
      if (event.pendingDutyCount === 0) {
        return ok(OUTCOMES.DUTIES_CLEARED, withChanges(record, { state: STATES.AWAITING_CONFIRMATION }));
      }
      if (nowMs >= deadlines.dutyDeadlineAt) {
        return ok(OUTCOMES.DUTY_GRACE_EXPIRED, withChanges(record, {
          state: STATES.MANUAL_REVIEW,
          manualFrom: STATES.PENDING_DUTIES,
        }));
      }
      return ok(OUTCOMES.NO_CHANGE, record);
    }
    case STATES.AWAITING_CONFIRMATION: {
      if (deadlines.summaryExpiresAt !== null && nowMs >= deadlines.summaryExpiresAt) {
        return ok(OUTCOMES.SUMMARY_VOIDED_EXPIRED, withChanges(record, {
          summaryHash: null,
          summaryIssuedAt: null,
        }));
      }
      return ok(OUTCOMES.NO_CHANGE, record);
    }
    default:
      // 執行中、需人工、完成、撤回：時間推進不改狀態（30 天逾期只提醒，B5）
      return ok(OUTCOMES.NO_CHANGE, record);
  }
}

function handleSummaryIssued(record, event, nowMs) {
  if (record.state !== STATES.AWAITING_CONFIRMATION) {
    return reject(isExecutionStarted(record) ? REASONS.DELETION_IN_PROGRESS : REASONS.TRANSITION_NOT_ALLOWED,
      record.state);
  }
  if (!isHash(event.summaryHash)) return reject(REASONS.SUMMARY_HASH_INVALID, record.state);
  return ok(OUTCOMES.SUMMARY_ISSUED, withChanges(record, {
    summaryHash: event.summaryHash,
    summaryIssuedAt: nowMs,
  }));
}

function handleOwnerConfirm(record, event, nowMs, deadlines) {
  if (record.state !== STATES.AWAITING_CONFIRMATION) {
    return reject(isExecutionStarted(record) ? REASONS.DELETION_IN_PROGRESS : REASONS.TRANSITION_NOT_ALLOWED,
      record.state);
  }
  if (!isHash(event.confirmedHash) || !isHash(event.currentPlanHash)) {
    return reject(REASONS.SUMMARY_HASH_INVALID, record.state);
  }
  if (record.summaryHash === null) return reject(REASONS.SUMMARY_MISSING, record.state);
  const voided = (outcome) => ok(outcome, withChanges(record, { summaryHash: null, summaryIssuedAt: null }));
  if (nowMs >= deadlines.summaryExpiresAt) return voided(OUTCOMES.SUMMARY_VOIDED_EXPIRED);
  if (event.confirmedHash !== record.summaryHash || event.currentPlanHash !== record.summaryHash) {
    return voided(OUTCOMES.SUMMARY_VOIDED_HASH_MISMATCH);
  }
  if (event.planExecutable !== true) return reject(REASONS.PLAN_NOT_EXECUTABLE, record.state);
  return ok(OUTCOMES.EXECUTION_STARTED, withChanges(record, {
    state: STATES.EXECUTING,
    executionStartedAt: nowMs,
  }));
}

function handleStepFailed(record) {
  if (record.state !== STATES.EXECUTING) return reject(REASONS.TRANSITION_NOT_ALLOWED, record.state);
  return ok(OUTCOMES.EXECUTION_FAILED, withChanges(record, {
    state: STATES.MANUAL_REVIEW,
    manualFrom: STATES.EXECUTING,
  }));
}

function handleExecutionFinished(record, event, nowMs) {
  if (record.state !== STATES.EXECUTING) return reject(REASONS.TRANSITION_NOT_ALLOWED, record.state);
  if (!isCount(event.residualCount)) return reject(REASONS.RESIDUAL_COUNT_INVALID, record.state);
  if (event.residualCount > 0) {
    return ok(OUTCOMES.RESIDUAL_NOT_ZERO, withChanges(record, {
      state: STATES.MANUAL_REVIEW,
      manualFrom: STATES.EXECUTING,
    }));
  }
  return ok(OUTCOMES.COMPLETED, withChanges(record, { state: STATES.COMPLETED, completedAt: nowMs }));
}

function handleManualResume(record, event) {
  if (record.state !== STATES.MANUAL_REVIEW) return reject(REASONS.TRANSITION_NOT_ALLOWED, record.state);
  if (record.manualFrom === STATES.EXECUTING) {
    return ok(OUTCOMES.RESUMED_EXECUTION, withChanges(record, { state: STATES.EXECUTING, manualFrom: null }));
  }
  // 從待處理職務進入：職務必須已清零才能回到待確認
  if (!isCount(event.pendingDutyCount)) return reject(REASONS.DUTY_COUNT_INVALID, record.state);
  if (event.pendingDutyCount > 0) return reject(REASONS.DUTIES_OUTSTANDING, record.state);
  return ok(OUTCOMES.RESUMED_TO_CONFIRMATION, withChanges(record, {
    state: STATES.AWAITING_CONFIRMATION,
    manualFrom: null,
  }));
}

/**
 * @param {object} input
 * @param {object|null} input.record 目前申請紀錄；沒有申請時明確傳 null（缺這個 key 即拒絕）
 * @param {object} input.event { type, ...事件參數 }
 * @param {number} input.nowMs 現在時間（epoch 毫秒整數），由呼叫端傳入
 */
function transition(input) {
  if (!isPlainObject(input) || !hasOwn(input, "record") || !hasOwn(input, "event") || !hasOwn(input, "nowMs")) {
    return reject(REASONS.INPUT_INVALID, null);
  }
  const { record, event, nowMs } = input;
  const currentState = isPlainObject(record) ? record.state : null;

  if (!isPlainObject(event) || typeof event.type !== "string" || !EVENT_VALUES.includes(event.type)) {
    return reject(REASONS.EVENT_UNKNOWN, currentState);
  }
  if (record !== null) {
    const invalid = validateRecord(record);
    if (invalid !== null) return reject(invalid, currentState);
  }
  if (!isTime(nowMs)) return reject(REASONS.NOW_INVALID, currentState);
  if (record !== null) {
    for (const key of TIME_KEYS) {
      if (record[key] !== null && nowMs < record[key]) return reject(REASONS.TIME_BEFORE_RECORD, currentState);
    }
  }

  if (event.type === EVENTS.SUBMIT) return handleSubmit(record, nowMs);
  if (event.type === EVENTS.LOGIN) return handleLogin(record);
  if (record === null) return reject(REASONS.REQUEST_NOT_FOUND, null);

  const deadlines = getDeadlines(record);
  switch (event.type) {
    case EVENTS.WITHDRAW: return handleWithdraw(record);
    case EVENTS.OWNER_CANCEL: return handleOwnerCancel(record, event);
    case EVENTS.TICK: return handleTick(record, event, nowMs, deadlines);
    case EVENTS.SUMMARY_ISSUED: return handleSummaryIssued(record, event, nowMs);
    case EVENTS.OWNER_CONFIRM: return handleOwnerConfirm(record, event, nowMs, deadlines);
    case EVENTS.STEP_FAILED: return handleStepFailed(record);
    case EVENTS.EXECUTION_FINISHED: return handleExecutionFinished(record, event, nowMs);
    case EVENTS.MANUAL_RESUME: return handleManualResume(record, event);
    default: return reject(REASONS.EVENT_UNKNOWN, currentState);
  }
}

module.exports = {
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
  WITHDRAWN_BY,
  RECORD_KEYS,
  validateRecord,
  getDeadlines,
  getCompletionStatus,
  transition,
};
