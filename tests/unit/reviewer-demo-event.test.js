/**
 * 3b 乙 D1：審查帳號示範活動報名（純函式與守門）
 *
 * 釘住常數、targetOf、交易內第二道檢查、報名／取消 payload、名額上限，
 * 以及 named 守門只對審查帳號才呼叫 targetOf、不給 targetOf 時 evaluate 參數形狀不變。
 */
'use strict';

const {
  REVIEWER_DEMO_EVENT_ID,
  REVIEWER_DEMO_EVENT_PATH,
  REVIEWER_DEMO_HOST_UID,
  REVIEWER_DEMO_MAX_REGISTRATIONS,
  REVIEWER_DEMO_MIN_LEAD_MS,
  REVIEWER_DEMO_RESET_NEEDED,
  REVIEWER_DEMO_ALERT_MARK,
  targetOfRegistration,
  evaluateReviewerDemoEvent,
  assertReviewerDemoEvent,
  assertReviewerRegistrationRoom,
  assertReviewerRegisterPayload,
  assertReviewerCancelPayload,
} = require('../../functions/reviewer-demo-event');
const {
  REVIEWER_DENIED_MESSAGE,
  createReviewerCallGuard,
} = require('../../functions/reviewer-call-guard');
const { evaluateReviewerGuard } = require('../../functions/reviewer-guard');

class HttpsError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

const NOW = Date.now();
const DAY = 24 * 60 * 60 * 1000;
const RESERVED_CREATOR_UID = `U${'0'.repeat(28)}0098`;
const NON_RESERVED_UID = `U${'1'.repeat(32)}`;

function validEventData(overrides = {}) {
  return {
    id: REVIEWER_DEMO_EVENT_ID,
    reviewerDemo: true,
    privateEvent: true,
    creatorUid: RESERVED_CREATOR_UID,
    delegateUids: [],
    ...overrides,
  };
}

function fakeEventDoc(path, data) {
  return { ref: { path }, data: () => data };
}

function captureThrow(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return err;
  }
}

describe('常數釘住', () => {
  test('示範活動 id、路徑、上限、30 天毫秒數', () => {
    expect(REVIEWER_DEMO_EVENT_ID).toBe('rv-demo-event-0001');
    expect(REVIEWER_DEMO_EVENT_PATH).toBe('events/rv-demo-event-0001');
    expect(REVIEWER_DEMO_MAX_REGISTRATIONS).toBe(200);
    expect(REVIEWER_DEMO_MIN_LEAD_MS).toBe(30 * 24 * 60 * 60 * 1000);
    expect(REVIEWER_DEMO_RESET_NEEDED).toBe('REVIEWER_DEMO_RESET_NEEDED');
    expect(REVIEWER_DEMO_ALERT_MARK).toBe('[reviewerDemo] alert');
  });

  test('正向案例的主辦就是示範主辦 uid（§3.1926 A3）', () => {
    expect(REVIEWER_DEMO_HOST_UID).toBe(RESERVED_CREATOR_UID);
  });
});

describe('targetOfRegistration', () => {
  test('示範活動 id → targetIsDemo true', () => {
    expect(targetOfRegistration({ data: { eventId: REVIEWER_DEMO_EVENT_ID } }))
      .toEqual({ targetIsDemo: true });
  });

  test.each([
    ['數字', 123],
    ['null', null],
    ['物件', {}],
    ['陣列', []],
    ['前後空白', ` ${REVIEWER_DEMO_EVENT_ID} `],
    ['尾端空白', `${REVIEWER_DEMO_EVENT_ID} `],
    ['大小寫不同', REVIEWER_DEMO_EVENT_ID.toUpperCase()],
    ['__proto__', '__proto__'],
  ])('非示範 id（%s）→ false', (_label, eventId) => {
    expect(targetOfRegistration({ data: { eventId } })).toEqual({ targetIsDemo: false });
  });

  test.each([
    ['data 為 null', { data: null }],
    ['data 為陣列', { data: [] }],
    ['缺 data', {}],
    ['缺 eventId', { data: {} }],
    ['request 為 null', null],
    ['request 為 undefined', undefined],
  ])('%s → false，不丟例外', (_label, request) => {
    expect(targetOfRegistration(request)).toEqual({ targetIsDemo: false });
  });

  test('繼承來的 eventId 不算（hasOwnProperty）', () => {
    const data = Object.create({ eventId: REVIEWER_DEMO_EVENT_ID });
    expect(targetOfRegistration({ data })).toEqual({ targetIsDemo: false });
  });
});

describe('evaluateReviewerDemoEvent', () => {
  const base = {
    docPath: REVIEWER_DEMO_EVENT_PATH,
    data: validEventData(),
    nowMs: NOW,
    startMs: NOW + 40 * DAY,
    requireLeadMs: REVIEWER_DEMO_MIN_LEAD_MS,
  };

  test('合格資料 → ok', () => {
    expect(evaluateReviewerDemoEvent(base)).toEqual({ ok: true });
  });

  test('路徑不符但 id 欄位相同 → path_mismatch', () => {
    expect(evaluateReviewerDemoEvent({ ...base, docPath: 'events/other-doc' }))
      .toEqual({ ok: false, code: REVIEWER_DENIED_MESSAGE, reason: 'path_mismatch' });
  });

  test('data 非一般物件 → data_invalid', () => {
    expect(evaluateReviewerDemoEvent({ ...base, data: null }))
      .toEqual({ ok: false, code: REVIEWER_DENIED_MESSAGE, reason: 'data_invalid' });
  });

  test('id 欄位不同 → id_mismatch', () => {
    expect(evaluateReviewerDemoEvent({ ...base, data: validEventData({ id: 'other-id' }) }))
      .toEqual({ ok: false, code: REVIEWER_DENIED_MESSAGE, reason: 'id_mismatch' });
  });

  test.each([
    ['缺 reviewerDemo', { reviewerDemo: undefined }, 'flag_missing'],
    ['reviewerDemo 為字串 true', { reviewerDemo: 'true' }, 'flag_missing'],
    ['privateEvent false', { privateEvent: false }, 'not_private'],
    ['主辦非保留區', { creatorUid: NON_RESERVED_UID }, 'creator_not_reserved'],
    // §3.1926 A3：其他保留 uid（符合保留格式但不是示範主辦）也拒絕
    ['主辦為審查帳號保留 uid 0091', { creatorUid: `U${'0'.repeat(28)}0091` }, 'creator_not_reserved'],
    ['主辦為審查保留區另一 uid 0099', { creatorUid: `U${'0'.repeat(28)}0099` }, 'creator_not_reserved'],
    ['主辦為 QA 保留 uid 0001', { creatorUid: `U${'0'.repeat(28)}0001` }, 'creator_not_reserved'],
    ['主辦為示範主辦 uid 加尾端空白', { creatorUid: `${RESERVED_CREATOR_UID} ` }, 'creator_not_reserved'],
    ['主辦缺欄位', { creatorUid: undefined }, 'creator_not_reserved'],
    ['delegateUids 有值', { delegateUids: ['x'] }, 'has_delegates'],
    ['delegates 有值', { delegates: [{}] }, 'has_delegates'],
  ])('%s → %s', (_label, overrides, reason) => {
    expect(evaluateReviewerDemoEvent({ ...base, data: validEventData(overrides) }))
      .toEqual({ ok: false, code: REVIEWER_DENIED_MESSAGE, reason });
  });

  test('lead：差 30 天整 → ok', () => {
    expect(evaluateReviewerDemoEvent({
      ...base, nowMs: NOW, startMs: NOW + REVIEWER_DEMO_MIN_LEAD_MS,
    })).toEqual({ ok: true });
  });

  test('lead：差 30 天減 1ms → RESET start_too_soon', () => {
    expect(evaluateReviewerDemoEvent({
      ...base, nowMs: NOW, startMs: NOW + REVIEWER_DEMO_MIN_LEAD_MS - 1,
    })).toEqual({ ok: false, code: REVIEWER_DEMO_RESET_NEEDED, reason: 'start_too_soon' });
  });

  test.each([
    ['startMs undefined', undefined],
    ['startMs NaN', NaN],
  ])('lead：%s → RESET start_too_soon', (_label, startMs) => {
    expect(evaluateReviewerDemoEvent({ ...base, startMs }))
      .toEqual({ ok: false, code: REVIEWER_DEMO_RESET_NEEDED, reason: 'start_too_soon' });
  });

  test('requireLeadMs 不給時不檢查日期', () => {
    const input = { ...base, startMs: undefined, nowMs: undefined };
    delete input.requireLeadMs;
    expect(evaluateReviewerDemoEvent(input)).toEqual({ ok: true });
  });
});

describe('assertReviewerDemoEvent', () => {
  test('路徑不符 → 拒絕（permission-denied）並帶告警標記', () => {
    const logger = { error: jest.fn(), warn: jest.fn() };
    const err = captureThrow(() => assertReviewerDemoEvent(fakeEventDoc('events/other', validEventData()), {
      HttpsError,
      logger,
      fn: 'registerForEvent',
      nowMs: NOW,
      startMs: NOW + 40 * DAY,
      requireLeadMs: REVIEWER_DEMO_MIN_LEAD_MS,
    }));
    expect(err).toBeInstanceOf(HttpsError);
    expect(err.code).toBe('permission-denied');
    expect(err.message).toBe(REVIEWER_DENIED_MESSAGE);
    expect(logger.error).toHaveBeenCalledWith(
      REVIEWER_DEMO_ALERT_MARK,
      expect.objectContaining({
        reviewerAlert: true, fn: 'registerForEvent', reason: 'path_mismatch', code: REVIEWER_DENIED_MESSAGE,
      })
    );
  });

  test('開賽太近 → RESET（failed-precondition）', () => {
    const logger = { error: jest.fn(), warn: jest.fn() };
    const err = captureThrow(() => assertReviewerDemoEvent(
      fakeEventDoc(REVIEWER_DEMO_EVENT_PATH, validEventData()),
      {
        HttpsError,
        logger,
        fn: 'registerForEvent',
        nowMs: NOW,
        startMs: NOW + REVIEWER_DEMO_MIN_LEAD_MS - 1,
        requireLeadMs: REVIEWER_DEMO_MIN_LEAD_MS,
      }
    ));
    expect(err).toBeInstanceOf(HttpsError);
    expect(err.code).toBe('failed-precondition');
    expect(err.message).toBe(REVIEWER_DEMO_RESET_NEEDED);
    expect(logger.error).toHaveBeenCalledWith(
      REVIEWER_DEMO_ALERT_MARK,
      expect.objectContaining({
        reviewerAlert: true, reason: 'start_too_soon', code: REVIEWER_DEMO_RESET_NEEDED,
      })
    );
  });

  test('logger.error 自己丟例外時仍丟原本的 HttpsError', () => {
    const logger = {
      error: jest.fn(() => { throw new Error('logger down'); }),
      warn: jest.fn(),
    };
    const err = captureThrow(() => assertReviewerDemoEvent(fakeEventDoc('events/other', validEventData()), {
      HttpsError,
      logger,
      fn: 'registerForEvent',
      nowMs: NOW,
      startMs: NOW + 40 * DAY,
      requireLeadMs: REVIEWER_DEMO_MIN_LEAD_MS,
    }));
    expect(err).toBeInstanceOf(HttpsError);
    expect(err.code).toBe('permission-denied');
    expect(err.message).toBe(REVIEWER_DENIED_MESSAGE);
  });

  test('通過時 logger 不被呼叫', () => {
    const logger = { error: jest.fn(), warn: jest.fn() };
    const err = captureThrow(() => assertReviewerDemoEvent(
      fakeEventDoc(REVIEWER_DEMO_EVENT_PATH, validEventData()),
      {
        HttpsError,
        logger,
        fn: 'registerForEvent',
        nowMs: NOW,
        startMs: NOW + 40 * DAY,
        requireLeadMs: REVIEWER_DEMO_MIN_LEAD_MS,
      }
    ));
    expect(err).toBeNull();
    expect(logger.error).not.toHaveBeenCalled();
  });
});

describe('assertReviewerRegistrationRoom', () => {
  test('199 通過', () => {
    const logger = { error: jest.fn(), warn: jest.fn() };
    const err = captureThrow(() => assertReviewerRegistrationRoom(199, {
      HttpsError, logger, fn: 'registerForEvent',
    }));
    expect(err).toBeNull();
    expect(logger.error).not.toHaveBeenCalled();
  });

  test('200 拒絕（RESET）並帶告警', () => {
    const logger = { error: jest.fn(), warn: jest.fn() };
    const err = captureThrow(() => assertReviewerRegistrationRoom(200, {
      HttpsError, logger, fn: 'registerForEvent',
    }));
    expect(err).toBeInstanceOf(HttpsError);
    expect(err.code).toBe('failed-precondition');
    expect(err.message).toBe(REVIEWER_DEMO_RESET_NEEDED);
    expect(logger.error).toHaveBeenCalledWith(
      REVIEWER_DEMO_ALERT_MARK,
      expect.objectContaining({
        reviewerAlert: true, reason: 'registrations_full', code: REVIEWER_DEMO_RESET_NEEDED,
      })
    );
  });

  test.each([-1, 1.5, '3'])('非法計數 %p 拒絕', (count) => {
    const err = captureThrow(() => assertReviewerRegistrationRoom(count, {
      HttpsError, logger: { error: jest.fn(), warn: jest.fn() }, fn: 'registerForEvent',
    }));
    expect(err).toBeInstanceOf(HttpsError);
    expect(err.code).toBe('failed-precondition');
    expect(err.message).toBe(REVIEWER_DEMO_RESET_NEEDED);
  });
});

describe('assertReviewerRegisterPayload', () => {
  test('合格（本人一人、無同行者／早鳥／俱樂部名額）→ 不丟例外', () => {
    const logger = { error: jest.fn(), warn: jest.fn() };
    const err = captureThrow(() => assertReviewerRegisterPayload({
      participants: [{ userId: 'U-normal' }],
      earlyBirdAccepted: false,
      preferredTeamReservationTeamId: '',
    }, { HttpsError, logger }));
    expect(err).toBeNull();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  test.each([
    ['2 人', { participants: [{}, {}] }, 'participants'],
    ['帶 companionId', { participants: [{ companionId: 'c1' }] }, 'companion'],
    ['earlyBirdAccepted true', { participants: [{}], earlyBirdAccepted: true }, 'early_bird'],
    ['帶 preferredTeamReservationTeamId', { participants: [{}], preferredTeamReservationTeamId: 'team-1' }, 'team_reservation'],
    ['data null', null, 'participants'],
  ])('%s → REVIEWER_DENIED（%s）', (_label, data, reason) => {
    const logger = { error: jest.fn(), warn: jest.fn() };
    const err = captureThrow(() => assertReviewerRegisterPayload(data, { HttpsError, logger }));
    expect(err).toBeInstanceOf(HttpsError);
    expect(err.code).toBe('permission-denied');
    expect(err.message).toBe(REVIEWER_DENIED_MESSAGE);
    expect(logger.warn).toHaveBeenCalledWith('[reviewerDemo] denied', { reason });
  });
});

describe('assertReviewerCancelPayload', () => {
  test('user_cancel 通過', () => {
    const logger = { error: jest.fn(), warn: jest.fn() };
    const err = captureThrow(() => assertReviewerCancelPayload(
      { reason: 'user_cancel' }, { HttpsError, logger }
    ));
    expect(err).toBeNull();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  test.each([
    ['manager_remove', { reason: 'manager_remove' }],
    ['capacity_change', { reason: 'capacity_change' }],
    ['缺 reason', {}],
    ['data null', null],
  ])('%s → REVIEWER_DENIED', (_label, data) => {
    const logger = { error: jest.fn(), warn: jest.fn() };
    const err = captureThrow(() => assertReviewerCancelPayload(data, { HttpsError, logger }));
    expect(err).toBeInstanceOf(HttpsError);
    expect(err.code).toBe('permission-denied');
    expect(err.message).toBe(REVIEWER_DENIED_MESSAGE);
    expect(logger.warn).toHaveBeenCalledWith('[reviewerDemo] denied', { reason: 'cancel_reason' });
  });
});

describe('守門 named：審查帳號示範活動 targetOf', () => {
  const REVIEWER_UID = `U${'0'.repeat(28)}0091`;
  const VALID_TOKEN = { reviewer: true, reviewerExpiresAt: NOW + 3600000 };

  function makeGuard(extra = {}) {
    return createReviewerCallGuard({
      onCall: (opts, handler) => handler,
      HttpsError,
      evaluate: evaluateReviewerGuard,
      now: () => NOW,
      ...extra,
    });
  }

  test.each([
    ['空 token', {}],
    ['reviewer false', { reviewer: false }],
  ])('一般使用者（%s）→ inner 執行、targetOf 一次都沒被呼叫', async (_label, token) => {
    const targetOf = jest.fn(() => ({ targetIsDemo: true }));
    const inner = jest.fn(async () => 'ran');
    const guard = makeGuard();
    const fn = guard.named('registerForEvent', {}, inner, { targetOf });
    await expect(fn({
      auth: { uid: 'U-normal', token },
      data: { eventId: REVIEWER_DEMO_EVENT_ID },
    })).resolves.toBe('ran');
    expect(inner).toHaveBeenCalledTimes(1);
    expect(targetOf).not.toHaveBeenCalled();
  });

  test('有效審查帳號＋targetOf 回 true → inner 執行', async () => {
    const targetOf = jest.fn(() => ({ targetIsDemo: true }));
    const inner = jest.fn(async () => 'ran');
    const guard = makeGuard();
    const fn = guard.named('registerForEvent', {}, inner, { targetOf });
    await expect(fn({
      auth: { uid: REVIEWER_UID, token: VALID_TOKEN },
      data: { eventId: REVIEWER_DEMO_EVENT_ID },
    })).resolves.toBe('ran');
    expect(inner).toHaveBeenCalledTimes(1);
    expect(targetOf).toHaveBeenCalledTimes(1);
  });

  test('有效審查帳號＋targetOf 回 false → permission-denied、inner 未執行', async () => {
    const targetOf = jest.fn(() => ({ targetIsDemo: false }));
    const inner = jest.fn(async () => 'ran');
    const guard = makeGuard();
    const fn = guard.named('registerForEvent', {}, inner, { targetOf });
    await expect(fn({
      auth: { uid: REVIEWER_UID, token: VALID_TOKEN },
      data: { eventId: 'ce_1800000000000_abc' },
    })).rejects.toMatchObject({ code: 'permission-denied', message: REVIEWER_DENIED_MESSAGE });
    expect(inner).not.toHaveBeenCalled();
  });

  test.each([
    ['丟例外', () => { throw new Error('boom'); }],
    ['回 null', () => null],
    ['回字串', () => 'yes'],
    ['targetIsDemo 為字串 true', () => ({ targetIsDemo: 'true' })],
  ])('targetOf %s → 拒絕、inner 未執行', async (_label, impl) => {
    const inner = jest.fn(async () => 'ran');
    const guard = makeGuard();
    const fn = guard.named('registerForEvent', {}, inner, { targetOf: jest.fn(impl) });
    await expect(fn({
      auth: { uid: REVIEWER_UID, token: VALID_TOKEN },
      data: { eventId: REVIEWER_DEMO_EVENT_ID },
    })).rejects.toMatchObject({ code: 'permission-denied', message: REVIEWER_DENIED_MESSAGE });
    expect(inner).not.toHaveBeenCalled();
  });

  test('namedOptions 非法 → TypeError', () => {
    const guard = makeGuard();
    const inner = async () => 'ran';
    expect(() => guard.named('x', {}, inner, { targetOf: 'nope' })).toThrow(TypeError);
    expect(() => guard.named('x', {}, inner, null)).toThrow(TypeError);
  });

  test('不給第 4 參數時，evaluate 的參數鍵恰好是 claims、nowMs、operation', async () => {
    const evaluate = jest.fn(() => ({ decision: 'deny', reason: 'x' }));
    const guard = createReviewerCallGuard({
      onCall: (opts, handler) => handler,
      HttpsError,
      evaluate,
      now: () => NOW,
    });
    const inner = jest.fn(async () => 'ran');
    const fn = guard.named('x', {}, inner);
    await expect(fn({ auth: { uid: REVIEWER_UID, token: VALID_TOKEN }, data: {} }))
      .rejects.toMatchObject({ code: 'permission-denied' });
    expect(Object.keys(evaluate.mock.calls[0][0]).sort())
      .toEqual(['claims', 'nowMs', 'operation']);
  });
});
