/**
 * 一鍵報名（bulkAddRoster）純函式測試：輸入驗證、配號、逐人跳過判定。
 * 不需模擬器。
 */
import { describe, expect, it } from 'vitest';
import {
  BULK_MAX,
  BULK_NUMBER_START,
  BULK_SOURCES,
  assignBulkNumbers,
  bulkUidsInput,
  decideBulkSkip
} from '../src/cp/entry.js';

const errOf = (fn: () => unknown): { reason?: string; params?: Record<string, unknown> } => {
  try {
    fn();
  } catch (e) {
    return e as { reason?: string; params?: Record<string, unknown> };
  }
  throw new Error('預期丟錯卻沒有');
};

const P = (over: Record<string, unknown> = {}) =>
  ({
    exists: true,
    birthday: null,
    displayName: 'a',
    lineDisplayName: 'a',
    teamIds: [],
    role: 'user',
    restricted: false,
    ...over
  }) as any;

const uidList = (n: number, prefix = 'u') => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

describe('常數', () => {
  it('BULK_MAX 為 100', () => {
    expect(BULK_MAX).toBe(100);
  });
  it('BULK_NUMBER_START 為 1', () => {
    expect(BULK_NUMBER_START).toBe(1);
  });
  it('BULK_SOURCES 三個值', () => {
    expect(BULK_SOURCES).toHaveLength(3);
    expect([...BULK_SOURCES].sort()).toEqual(['bulk-club', 'bulk-group', 'manual-pick']);
  });
});

describe('bulkUidsInput', () => {
  it('非陣列 → FIELD_TYPE', () => {
    expect(errOf(() => bulkUidsInput('u1')).reason).toBe('FIELD_TYPE');
    expect(errOf(() => bulkUidsInput({ 0: 'u1' })).reason).toBe('FIELD_TYPE');
    expect(errOf(() => bulkUidsInput(null)).reason).toBe('FIELD_TYPE');
  });

  it('含非字串 → FIELD_FORMAT', () => {
    expect(errOf(() => bulkUidsInput(['u1', 2])).reason).toBe('FIELD_FORMAT');
    expect(errOf(() => bulkUidsInput([null])).reason).toBe('FIELD_FORMAT');
  });

  it('含斜線 → FIELD_FORMAT', () => {
    expect(errOf(() => bulkUidsInput(['a/b'])).reason).toBe('FIELD_FORMAT');
  });

  it('空字串 → FIELD_FORMAT', () => {
    expect(errOf(() => bulkUidsInput([''])).reason).toBe('FIELD_FORMAT');
  });

  it('129 字元 → FIELD_FORMAT；128 字元可', () => {
    expect(errOf(() => bulkUidsInput(['a'.repeat(129)])).reason).toBe('FIELD_FORMAT');
    expect(bulkUidsInput(['a'.repeat(128)])).toEqual(['a'.repeat(128)]);
  });

  it('空陣列 → BULK_EMPTY', () => {
    expect(errOf(() => bulkUidsInput([])).reason).toBe('BULK_EMPTY');
  });

  it('重複會去重並保留首次順序', () => {
    expect(bulkUidsInput(['a', 'b', 'a'])).toEqual(['a', 'b']);
    expect(bulkUidsInput(['b', 'a', 'b', 'c', 'a'])).toEqual(['b', 'a', 'c']);
  });

  it('去重後 100 筆可', () => {
    const uids = uidList(100);
    expect(bulkUidsInput(uids)).toEqual(uids);
  });

  it('101 筆 → BULK_TOO_MANY 且 params.max===100', () => {
    const err = errOf(() => bulkUidsInput(uidList(101)));
    expect(err.reason).toBe('BULK_TOO_MANY');
    expect(err.params?.max).toBe(100);
  });

  it('101 筆含重複、去重後 100 筆可', () => {
    const uids = [...uidList(100), 'u0'];
    expect(bulkUidsInput(uids)).toEqual(uidList(100));
  });

  it('形狀錯優先於筆數', () => {
    const uids = [...uidList(100), 'a/b'];
    expect(errOf(() => bulkUidsInput(uids)).reason).toBe('FIELD_FORMAT');
  });
});

describe('assignBulkNumbers', () => {
  const oneTo = (n: number) => new Set(Array.from({ length: n }, (_, i) => i + 1));

  it('空 used 取 3 個 → [1,2,3]', () => {
    expect(assignBulkNumbers(new Set(), 3)).toEqual([1, 2, 3]);
  });

  it('used {1,2,5} 取 3 個 → [3,4,6]', () => {
    expect(assignBulkNumbers(new Set([1, 2, 5]), 3)).toEqual([3, 4, 6]);
  });

  it('count 0 → []', () => {
    expect(assignBulkNumbers(new Set(), 0)).toEqual([]);
    expect(assignBulkNumbers(new Set([1, 2, 3]), 0)).toEqual([]);
  });

  it('used 含 1～99 且不含 0、取 1 個 → [0]', () => {
    expect(assignBulkNumbers(oneTo(99), 1)).toEqual([0]);
  });

  it('used 含 1～99 且含 0 → null', () => {
    expect(assignBulkNumbers(new Set([...oneTo(99), 0]), 1)).toBeNull();
  });

  it('used 含 1～98、取 2 個 → [99,0]', () => {
    expect(assignBulkNumbers(oneTo(98), 2)).toEqual([99, 0]);
  });

  it('used 含 1～98、取 3 個 → null', () => {
    expect(assignBulkNumbers(oneTo(98), 3)).toBeNull();
  });

  it('[0,…] 的 0 一定排在最後', () => {
    const out = assignBulkNumbers(oneTo(98), 2)!;
    expect(out.at(-1)).toBe(0);
    expect(out.slice(0, -1).every(n => n !== 0)).toBe(true);
  });
});

describe('decideBulkSkip', () => {
  const base = {
    profile: P(),
    isMember: true,
    selfLeft: false,
    existingPlayer: null as 'same' | 'other' | null,
    needsProxy: false
  };

  it('不存在又 selfLeft → NOT_MEMBER（不存在優先）', () => {
    expect(decideBulkSkip({ ...base, profile: P({ exists: false }), selfLeft: true })).toBe('NOT_MEMBER');
  });

  it('restricted → NOT_MEMBER', () => {
    expect(decideBulkSkip({ ...base, profile: P({ restricted: true }) })).toBe('NOT_MEMBER');
  });

  it('非成員又 selfLeft → NOT_MEMBER（非成員優先）', () => {
    expect(decideBulkSkip({ ...base, isMember: false, selfLeft: true })).toBe('NOT_MEMBER');
  });

  it('selfLeft 又已在名單（本人退出後自己回來報名）→ ALREADY_JOINED／ALREADY_IN_ROSTER（名單優先於 SELF_LEFT）', () => {
    expect(decideBulkSkip({ ...base, selfLeft: true, existingPlayer: 'same' })).toBe('ALREADY_JOINED');
    expect(decideBulkSkip({ ...base, selfLeft: true, existingPlayer: 'other' })).toBe('ALREADY_IN_ROSTER');
  });

  it('selfLeft 且不在任何名單 → SELF_LEFT', () => {
    expect(decideBulkSkip({ ...base, selfLeft: true })).toBe('SELF_LEFT');
  });

  it('已在同隊 → ALREADY_JOINED', () => {
    expect(decideBulkSkip({ ...base, existingPlayer: 'same' })).toBe('ALREADY_JOINED');
  });

  it('已在別隊 → ALREADY_IN_ROSTER', () => {
    expect(decideBulkSkip({ ...base, existingPlayer: 'other' })).toBe('ALREADY_IN_ROSTER');
  });

  it('已在名單又 needsProxy → ALREADY_JOINED／ALREADY_IN_ROSTER（名單優先）', () => {
    expect(decideBulkSkip({ ...base, existingPlayer: 'same', needsProxy: true })).toBe('ALREADY_JOINED');
    expect(decideBulkSkip({ ...base, existingPlayer: 'other', needsProxy: true })).toBe('ALREADY_IN_ROSTER');
  });

  it('只有 needsProxy → NEEDS_PROXY', () => {
    expect(decideBulkSkip({ ...base, needsProxy: true })).toBe('NEEDS_PROXY');
  });

  it('全部 OK → null', () => {
    expect(decideBulkSkip(base)).toBeNull();
  });
});
