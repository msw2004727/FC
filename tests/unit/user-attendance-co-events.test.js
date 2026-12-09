// 好友列表「一起參與」雜湊串（2026-12-09 站長定案做法 C＋定義甲；顧問 §3.1467 測試條件）。
const crypto = require('crypto');

const {
  CO_EVENT_HASH_LENGTH,
  CO_EVENT_MAX,
  buildCoEventDigest,
  coEventHash,
  computeUserAttendanceStats,
} = require('../../functions/user-attendance-stats-core');

const pad = (n) => String(n).padStart(2, '0');
// 第 i 場：2025-01-01 起每天一場，i 越大越新。
function eventAt(i) {
  const d = new Date(Date.UTC(2025, 0, 1 + i));
  return { id: `ce_${i}`, status: 'ended', date: `${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())} 19:00~21:00` };
}
const split = (s) => (s.match(new RegExp(`.{${CO_EVENT_HASH_LENGTH}}`, 'g')) || []);

describe('buildCoEventDigest', () => {
  test('hash is the first 6 base64url chars of SHA-256 of the public id', () => {
    expect(CO_EVENT_HASH_LENGTH).toBe(6);
    const expected = crypto.createHash('sha256').update('ce_1', 'utf8').digest('base64url').slice(0, 6);
    expect(coEventHash('ce_1')).toBe(expected);
    expect(coEventHash('ce_1')).toMatch(/^[A-Za-z0-9_-]{6}$/);
  });

  test('empty or missing input yields an empty string, not capped', () => {
    expect(buildCoEventDigest()).toEqual({ coEvents: '', coEventsCapped: false });
    expect(buildCoEventDigest({ eventIds: [] })).toEqual({ coEvents: '', coEventsCapped: false });
    expect(buildCoEventDigest({ eventIds: 'ce_1' })).toEqual({ coEvents: '', coEventsCapped: false });
  });

  test('duplicate, blank and non-string ids are ignored', () => {
    const out = buildCoEventDigest({ eventIds: ['ce_1', 'ce_1', ' ce_1 ', '', '  ', 3, null, undefined, {}, 'ce_2'] });
    expect(split(out.coEvents).sort()).toEqual([coEventHash('ce_1'), coEventHash('ce_2')].sort());
    expect(out.coEvents).toHaveLength(12);
    expect(out.coEventsCapped).toBe(false);
  });

  test('output order is fixed (sorted hashes) regardless of input order', () => {
    const ids = Array.from({ length: 30 }, (_, i) => `ce_${i}`);
    const events = ids.map((_, i) => eventAt(i));
    const a = buildCoEventDigest({ eventIds: ids, events });
    const b = buildCoEventDigest({ eventIds: [...ids].reverse(), events: [...events].reverse() });
    expect(a).toEqual(b);
    const parts = split(a.coEvents);
    expect(parts).toEqual([...parts].sort());
  });

  test('keeps only the most recent CO_EVENT_MAX events and marks capped', () => {
    expect(CO_EVENT_MAX).toBe(500);
    const total = CO_EVENT_MAX + 20;
    const ids = Array.from({ length: total }, (_, i) => `ce_${i}`);
    const events = ids.map((_, i) => eventAt(i));
    const out = buildCoEventDigest({ eventIds: ids, events });
    expect(out.coEventsCapped).toBe(true);
    const kept = new Set(split(out.coEvents));
    expect(kept.size).toBe(CO_EVENT_MAX);
    // 最舊的 20 場（ce_0～ce_19）被截掉，最新的一定在。
    for (let i = 0; i < 20; i += 1) expect(kept.has(coEventHash(`ce_${i}`))).toBe(false);
    expect(kept.has(coEventHash(`ce_${total - 1}`))).toBe(true);
    expect(kept.has(coEventHash('ce_20'))).toBe(true);
  });

  test('exactly CO_EVENT_MAX events is not capped', () => {
    const ids = Array.from({ length: CO_EVENT_MAX }, (_, i) => `ce_${i}`);
    const out = buildCoEventDigest({ eventIds: ids, events: ids.map((_, i) => eventAt(i)) });
    expect(out.coEventsCapped).toBe(false);
    expect(out.coEvents).toHaveLength(CO_EVENT_MAX * CO_EVENT_HASH_LENGTH);
  });

  test('events without a parsable date are dropped first when capping', () => {
    const dated = Array.from({ length: CO_EVENT_MAX }, (_, i) => `ce_${i}`);
    const ids = [...dated, 'legacy_no_date'];
    const events = [...dated.map((_, i) => eventAt(i)), { id: 'legacy_no_date', status: 'ended', date: '' }];
    const out = buildCoEventDigest({ eventIds: ids, events });
    expect(out.coEventsCapped).toBe(true);
    expect(split(out.coEvents)).not.toContain(coEventHash('legacy_no_date'));
  });

  test('uses public event id (event.id), not the Firestore doc id', () => {
    const result = computeUserAttendanceStats({
      uid: 'U-a',
      events: [{ id: 'pub_1', _docId: 'doc_random', status: 'ended', date: '2026/11/10 19:00~21:00' }],
      registrations: [{ userId: 'U-a', eventId: 'pub_1', status: 'confirmed', participantType: 'self' }],
      activityRecords: [],
      attendanceRecords: [],
    });
    const out = buildCoEventDigest({ eventIds: result.expectedEventIds, events: [] });
    expect(out.coEvents).toBe(coEventHash('pub_1'));
  });

  test('two users intersect on shared ended confirmed events only (definition A)', () => {
    const events = [
      { id: 'e1', status: 'ended', date: '2026/11/01 19:00~21:00' },
      { id: 'e2', status: 'ended', date: '2026/11/02 19:00~21:00' },
      { id: 'e3', status: 'open', date: '2026/12/30 19:00~21:00' },
    ];
    const reg = (userId, eventId, status = 'confirmed', extra = {}) => ({ userId, eventId, status, participantType: 'self', ...extra });
    const digestFor = (uid, registrations) => {
      const r = computeUserAttendanceStats({ uid, events, registrations, activityRecords: [], attendanceRecords: [] });
      return new Set(split(buildCoEventDigest({ eventIds: r.expectedEventIds, events }).coEvents));
    };
    const a = digestFor('U-a', [reg('U-a', 'e1'), reg('U-a', 'e2'), reg('U-a', 'e3')]);
    const b = digestFor('U-b', [reg('U-b', 'e1'), reg('U-b', 'e2', 'cancelled'), reg('U-b', 'e3')]);
    const common = [...a].filter((h) => b.has(h));
    expect(common).toEqual([coEventHash('e1')]);
  });
});

describe('buildSummaryPayload coEvents isolation', () => {
  const result = {
    sourceVersion: 3, expectedCount: 1, attendedCount: 1, completedCount: 0, attendRate: 100,
    participatedCount: 1, countedCount: 0, countedCompletedCount: 0, countedIncompleteCount: 0, countedNoShowCount: 0,
    countedSince: '2026-11-07', expectedEventIds: ['e1'],
  };

  test('writes coEvents fields next to unchanged counters', () => {
    const { buildSummaryPayload } = require('../../functions/user-attendance-stats');
    const payload = buildSummaryPayload('U-secret-uid', result, 'ts', []);
    expect(payload).toEqual({
      uid: 'U-secret-uid', sourceVersion: 3, expectedCount: 1, attendedCount: 1, completedCount: 0, attendRate: 100,
      participatedCount: 1, countedCount: 0, countedCompletedCount: 0, countedIncompleteCount: 0, countedNoShowCount: 0,
      countedSince: '2026-11-07', coEvents: coEventHash('e1'), coEventsCapped: false, updatedAt: 'ts',
    });
  });

  test('digest failure omits only coEvents fields and logs a warning without uid', () => {
    jest.isolateModules(() => {
      const realCore = jest.requireActual('../../functions/user-attendance-stats-core');
      jest.doMock('../../functions/user-attendance-stats-core', () => ({
        ...realCore,
        buildCoEventDigest: () => { throw new Error('boom'); },
      }));
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const { buildSummaryPayload } = require('../../functions/user-attendance-stats');
        const payload = buildSummaryPayload('U-secret-uid', result, 'ts', []);
        expect(payload).not.toHaveProperty('coEvents');
        expect(payload).not.toHaveProperty('coEventsCapped');
        expect(payload).toMatchObject({ uid: 'U-secret-uid', expectedCount: 1, attendedCount: 1, countedSince: '2026-11-07', updatedAt: 'ts' });
        expect(warn).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(warn.mock.calls)).not.toContain('U-secret-uid');
      } finally {
        warn.mockRestore();
        jest.dontMock('../../functions/user-attendance-stats-core');
      }
    });
  });
});
