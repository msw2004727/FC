/**
 * 示範活動常數與 named 守門形狀（3b 乙 D1 起；§3.2001／§3.2002 後審查帳號比照一般會員報名）
 *
 * §3.2002 起原「審查帳號只能報示範活動」的 targetOf、交易內第二道檢查、payload 與名額限制全部移除；
 * 本檔只釘住留下的常數，以及 named 守門不再接受第 4 參數（targetOf）、evaluate 參數形狀固定。
 */
'use strict';

const reviewerDemo = require('../../functions/reviewer-demo-event');
const {
  REVIEWER_DEMO_EVENT_ID,
  REVIEWER_DEMO_EVENT_PATH,
  REVIEWER_DEMO_HOST_UID,
} = reviewerDemo;
const { createReviewerCallGuard } = require('../../functions/reviewer-call-guard');
const { evaluateReviewerGuard } = require('../../functions/reviewer-guard');

class HttpsError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

const NOW = Date.now();
const RESERVED_CREATOR_UID = `U${'0'.repeat(28)}0098`;
const REVIEWER_UID = `U${'0'.repeat(28)}0091`;
const VALID_TOKEN = { reviewer: true, reviewerExpiresAt: NOW + 3600000 };

describe('常數釘住', () => {
  test('示範活動 id、路徑', () => {
    expect(REVIEWER_DEMO_EVENT_ID).toBe('rv-demo-event-0001');
    expect(REVIEWER_DEMO_EVENT_PATH).toBe('events/rv-demo-event-0001');
  });

  test('示範主辦 uid（§3.1926 A3）', () => {
    expect(REVIEWER_DEMO_HOST_UID).toBe(RESERVED_CREATOR_UID);
  });

  test('模組只匯出常數（審查專屬的判定與檢查已移除）', () => {
    expect(Object.keys(reviewerDemo).sort())
      .toEqual(['REVIEWER_DEMO_EVENT_ID', 'REVIEWER_DEMO_EVENT_PATH', 'REVIEWER_DEMO_HOST_UID']);
  });
});

describe('守門 named：形狀', () => {
  function makeGuard(extra = {}) {
    return createReviewerCallGuard({
      onCall: (opts, handler) => handler,
      HttpsError,
      evaluate: evaluateReviewerGuard,
      now: () => NOW,
      isReviewerEnabled: async () => true,
      ...extra,
    });
  }

  test('不再接受第 4 參數（原 targetOf）→ TypeError', () => {
    const guard = makeGuard();
    const inner = async () => 'ran';
    expect(() => guard.named('registerForEvent', {}, inner, { targetOf: () => ({ targetIsDemo: true }) })).toThrow(TypeError);
    expect(() => guard.named('x', {}, inner, null)).toThrow(TypeError);
  });

  test('有效審查帳號＋開關開著：報名任何活動 id 都執行 inner（比照一般會員）', async () => {
    const guard = makeGuard();
    for (const eventId of [REVIEWER_DEMO_EVENT_ID, 'ce_1800000000000_abc']) {
      const inner = jest.fn(async () => 'ran');
      const fn = guard.named('registerForEvent', {}, inner);
      await expect(fn({ auth: { uid: REVIEWER_UID, token: VALID_TOKEN }, data: { eventId } })).resolves.toBe('ran');
      expect(inner).toHaveBeenCalledTimes(1);
    }
  });

  test('evaluate 的參數鍵恰好是 claims、nowMs、operation', async () => {
    const evaluate = jest.fn(() => ({ decision: 'deny', reason: 'x' }));
    const guard = makeGuard({ evaluate });
    const inner = jest.fn(async () => 'ran');
    const fn = guard.named('x', {}, inner);
    await expect(fn({ auth: { uid: REVIEWER_UID, token: VALID_TOKEN }, data: {} }))
      .rejects.toMatchObject({ code: 'permission-denied' });
    expect(Object.keys(evaluate.mock.calls[0][0]).sort())
      .toEqual(['claims', 'nowMs', 'operation']);
  });
});
