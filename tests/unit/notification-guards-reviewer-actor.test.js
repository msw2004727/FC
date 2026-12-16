/**
 * 審查帳號權限比照一般會員（§3.2001／§3.2002）：審查帳號觸發的 LINE 推播在 checkBeforePush 一律跳過，
 * 不寫去重文件、不扣全域池；一般使用者與系統推播照舊。
 */

const {
  TARGET, CALLER, DEDUPE_COLLECTION, COUNTER_COLLECTION, createGuardsEnv,
} = require('./notification-guards-test-helpers');

const OK = { skip: false, reason: '' };
const SKIP = { skip: true, reason: 'reviewer_actor' };
const reserved = (tail) => 'U' + '0'.repeat(28) + tail;

const push = (guards, queueId, requestedByUid) => guards.checkBeforePush({
  queueId,
  uid: TARGET,
  dedupeKey: 'k:' + queueId,
  requestedByUid,
  requestedByRole: 'user',
  source: 'template:event_changed',
});

describe('checkBeforePush：審查帳號觸發的推播跳過', () => {
  test.each(['0090', '0091', '0098', '0099'])('審查保留 UID …%s：跳過且不寫去重與計數', async (tail) => {
    const { guards, db } = createGuardsEnv();
    await expect(push(guards, 'q1', reserved(tail))).resolves.toEqual(SKIP);
    expect(db.paths(`${DEDUPE_COLLECTION}/`)).toHaveLength(0);
    expect(db.paths(`${COUNTER_COLLECTION}/`)).toHaveLength(0);
  });

  test.each([
    ['保留範圍外的 UID', reserved('0100')],
    ['QA 範圍 UID', reserved('0001')],
    ['一般使用者', CALLER],
    ['system', 'system'],
    ['空字串', ''],
    ['undefined', undefined],
    ['前後多字元', 'x' + reserved('0091')],
  ])('%s：不因本規則跳過', async (_label, requestedByUid) => {
    const { guards } = createGuardsEnv();
    await expect(push(guards, 'q1', requestedByUid)).resolves.toEqual(OK);
  });
});
