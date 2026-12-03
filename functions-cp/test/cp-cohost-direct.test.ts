/**
 * 12-03 主辦直接新增協辦（addCoHosts）與協辦本人退出（leaveCoHost）純函式測試（不需模擬器）：
 * coHostUidsInput、recentCoHostAdds、coHostAddSeqOf、decideCoHostTarget、coHostCapacity、outboxCompName、常數。
 */
import { describe, expect, it } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import { CpError } from '../src/cp/errors.js';
import {
  COHOST_ADD_COMP_MAX,
  COHOST_ADD_DAILY_MAX,
  COHOST_ADD_WINDOW_MS,
  COHOST_MAX,
  coHostAddSeqOf,
  coHostCapacity,
  coHostUidsInput,
  decideCoHostTarget,
  outboxCompName,
  recentCoHostAdds
} from '../src/cp/staff-host.js';

const reasonOf = (fn: () => unknown) => {
  try { fn(); } catch (e) { return (e as CpError).reason; }
  return 'NO_ERROR';
};

describe('常數', () => {
  it('COHOST_MAX 由 3 改 5', () => {
    expect(COHOST_MAX).toBe(5);
  });
  it('COHOST_ADD_DAILY_MAX = 10', () => {
    expect(COHOST_ADD_DAILY_MAX).toBe(10);
  });
  it('COHOST_ADD_COMP_MAX = 20', () => {
    expect(COHOST_ADD_COMP_MAX).toBe(20);
  });
  it('COHOST_ADD_WINDOW_MS = 86400000', () => {
    expect(COHOST_ADD_WINDOW_MS).toBe(86400000);
  });
});

describe('coHostUidsInput', () => {
  const caller = 'caller1';
  it('非陣列 → FIELD_TYPE', () => {
    expect(reasonOf(() => coHostUidsInput('x', caller))).toBe('FIELD_TYPE');
    expect(reasonOf(() => coHostUidsInput(null, caller))).toBe('FIELD_TYPE');
    expect(reasonOf(() => coHostUidsInput({}, caller))).toBe('FIELD_TYPE');
  });
  it('空陣列 → FIELD_RANGE', () => {
    expect(reasonOf(() => coHostUidsInput([], caller))).toBe('FIELD_RANGE');
  });
  it('6 個 → FIELD_RANGE（超過上限 5）', () => {
    expect(reasonOf(() => coHostUidsInput(['a', 'b', 'c', 'd', 'e', 'f'], caller))).toBe('FIELD_RANGE');
  });
  it('非字串元素 → BAD_ID', () => {
    expect(reasonOf(() => coHostUidsInput([42], caller))).toBe('BAD_ID');
  });
  it("含 '/' → BAD_ID", () => {
    expect(reasonOf(() => coHostUidsInput(['a/b'], caller))).toBe('BAD_ID');
  });
  it('重複 → FIELD_DUPLICATE', () => {
    expect(reasonOf(() => coHostUidsInput(['a', 'a'], caller))).toBe('FIELD_DUPLICATE');
  });
  it('含呼叫者 → COHOST_SELF', () => {
    expect(reasonOf(() => coHostUidsInput([caller], caller))).toBe('COHOST_SELF');
  });
  it('合法 1 個回原順序', () => {
    expect(coHostUidsInput(['u1'], caller)).toEqual(['u1']);
  });
  it('合法 5 個回原順序', () => {
    expect(coHostUidsInput(['u1', 'u2', 'u3', 'u4', 'u5'], caller)).toEqual(['u1', 'u2', 'u3', 'u4', 'u5']);
  });
  it('BAD_ID 優先於 SELF', () => {
    expect(reasonOf(() => coHostUidsInput([caller, 'a/b'], caller))).toBe('BAD_ID');
  });
});

describe('recentCoHostAdds', () => {
  const now = 1_000_000_000_000;
  it('非陣列回 []', () => {
    expect(recentCoHostAdds(null, now)).toEqual([]);
    expect(recentCoHostAdds('x', now)).toEqual([]);
  });
  it('非 Timestamp 項目忽略', () => {
    expect(recentCoHostAdds([123, 'x', {}], now)).toEqual([]);
  });
  it('剛好 24 小時前排除', () => {
    const t = Timestamp.fromMillis(now - COHOST_ADD_WINDOW_MS);
    expect(recentCoHostAdds([t], now)).toEqual([]);
  });
  it('24 小時內保留', () => {
    const t = Timestamp.fromMillis(now - COHOST_ADD_WINDOW_MS + 1);
    expect(recentCoHostAdds([t], now)).toEqual([t]);
  });
  it('未來時間排除', () => {
    const t = Timestamp.fromMillis(now + 1);
    expect(recentCoHostAdds([t], now)).toEqual([]);
  });
});

describe('decideCoHostTarget', () => {
  const base = {
    userExists: true,
    restricted: false,
    userRole: 'user' as unknown,
    staffRoles: [] as readonly string[],
    clubRep: false,
    testerOk: true
  };
  it('正常 → add，coHost 放最前', () => {
    expect(decideCoHostTarget(base)).toEqual({ kind: 'add', roles: ['coHost'] });
  });
  it('add 時保留 scorer', () => {
    expect(decideCoHostTarget({ ...base, staffRoles: ['scorer'] }))
      .toEqual({ kind: 'add', roles: ['coHost', 'scorer'] });
  });
  it('不存在 → USER_NOT_FOUND', () => {
    expect(decideCoHostTarget({ ...base, userExists: false }))
      .toEqual({ kind: 'reject', reason: 'USER_NOT_FOUND' });
  });
  it('restricted → USER_NOT_FOUND', () => {
    expect(decideCoHostTarget({ ...base, restricted: true }))
      .toEqual({ kind: 'reject', reason: 'USER_NOT_FOUND' });
  });
  it('staffRoles 含 host → COHOST_IS_HOST', () => {
    expect(decideCoHostTarget({ ...base, staffRoles: ['host'] }))
      .toEqual({ kind: 'reject', reason: 'COHOST_IS_HOST' });
  });
  it('clubRep → COHOST_IS_HOST', () => {
    expect(decideCoHostTarget({ ...base, clubRep: true }))
      .toEqual({ kind: 'reject', reason: 'COHOST_IS_HOST' });
  });
  it('userRole admin → COHOST_IS_HOST', () => {
    expect(decideCoHostTarget({ ...base, userRole: 'admin' }))
      .toEqual({ kind: 'reject', reason: 'COHOST_IS_HOST' });
  });
  it('userRole super_admin → COHOST_IS_HOST', () => {
    expect(decideCoHostTarget({ ...base, userRole: 'super_admin' }))
      .toEqual({ kind: 'reject', reason: 'COHOST_IS_HOST' });
  });
  it('非測試者 → COHOST_TARGET_NO_ACCESS', () => {
    expect(decideCoHostTarget({ ...base, testerOk: false }))
      .toEqual({ kind: 'reject', reason: 'COHOST_TARGET_NO_ACCESS' });
  });
  it('已是 coHost → already', () => {
    expect(decideCoHostTarget({ ...base, staffRoles: ['coHost'] })).toEqual({ kind: 'already' });
  });
  it('順序：不存在又是 host → USER_NOT_FOUND', () => {
    expect(decideCoHostTarget({ ...base, userExists: false, staffRoles: ['host'] }))
      .toEqual({ kind: 'reject', reason: 'USER_NOT_FOUND' });
  });
  it('順序：host 又非測試者 → COHOST_IS_HOST', () => {
    expect(decideCoHostTarget({ ...base, staffRoles: ['host'], testerOk: false }))
      .toEqual({ kind: 'reject', reason: 'COHOST_IS_HOST' });
  });
  it('順序：非測試者又已是 coHost → COHOST_TARGET_NO_ACCESS', () => {
    expect(decideCoHostTarget({ ...base, staffRoles: ['coHost'], testerOk: false }))
      .toEqual({ kind: 'reject', reason: 'COHOST_TARGET_NO_ACCESS' });
  });
});

describe('coHostCapacity', () => {
  it('4+1 過', () => {
    expect(coHostCapacity(4, 1)).toEqual({ ok: true });
  });
  it('4+2 remaining 1', () => {
    expect(coHostCapacity(4, 2)).toEqual({ ok: false, max: 5, remaining: 1 });
  });
  it('5+1 remaining 0', () => {
    expect(coHostCapacity(5, 1)).toEqual({ ok: false, max: 5, remaining: 0 });
  });
  it('回退相容：5+1 max=3 → remaining 0（不得為負）', () => {
    expect(coHostCapacity(5, 1, 3)).toEqual({ ok: false, max: 3, remaining: 0 });
  });
  it('3+0 max=3 過', () => {
    expect(coHostCapacity(3, 0, 3)).toEqual({ ok: true });
  });
});

describe('outboxCompName', () => {
  it('非字串回 null', () => {
    expect(outboxCompName(null, [])).toBeNull();
    expect(outboxCompName(123, [])).toBeNull();
  });
  it('只有空白回 null', () => {
    expect(outboxCompName('   ', [])).toBeNull();
  });
  it('控制字元被清掉', () => {
    expect(outboxCompName('abc\u0000def', [])).toBe('abcdef');
  });
  it('超過 60 字截斷', () => {
    const long = 'a'.repeat(100);
    expect(outboxCompName(long, [])!.length).toBe(60);
  });
  it('命中禁用詞回 null', () => {
    expect(outboxCompName('官方賽事', ['官方'])).toBeNull();
  });
  it('清單空時原樣', () => {
    expect(outboxCompName('測試賽', [])).toBe('測試賽');
  });
});

describe('coHostAddSeqOf', () => {
  it('undefined → 0', () => {
    expect(coHostAddSeqOf(undefined)).toBe(0);
  });
  it('-1 → 0', () => {
    expect(coHostAddSeqOf(-1)).toBe(0);
  });
  it('1.5 → 0', () => {
    expect(coHostAddSeqOf(1.5)).toBe(0);
  });
  it('7 → 7', () => {
    expect(coHostAddSeqOf(7)).toBe(7);
  });
});
