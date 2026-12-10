/**
 * 一鍵報名（bulkAddRoster）純函式測試：輸入驗證、配號、逐人跳過判定。
 * 不需模擬器。
 */
import { describe, expect, it } from 'vitest';
import {
  BULK_MAX,
  BULK_SOURCES,
  bulkNotMemberDetail,
  bulkPublicName,
  bulkUidsInput,
  decideBulkAttn,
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



describe('decideBulkSkip', () => {
  const base = {
    profile: P(),
    isMember: true,
    selfLeft: false,
    existingPlayer: null as 'same' | 'other' | null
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

  it('全部 OK → null（年齡、真名、名字不再造成跳過）', () => {
    expect(decideBulkSkip(base)).toBeNull();
  });
});

describe('bulkNotMemberDetail', () => {
  it('本隊成員而帳號不存在或停權 → ACCOUNT_UNAVAILABLE（不區分兩者）', () => {
    expect(bulkNotMemberDetail(P({ exists: false }), true)).toBe('ACCOUNT_UNAVAILABLE');
    expect(bulkNotMemberDetail(P({ restricted: true }), true)).toBe('ACCOUNT_UNAVAILABLE');
  });
  it('不是本隊成員一律 NOT_CLUB_MEMBER，不論帳號狀態', () => {
    expect(bulkNotMemberDetail(P(), false)).toBe('NOT_CLUB_MEMBER');
    expect(bulkNotMemberDetail(P({ exists: false }), false)).toBe('NOT_CLUB_MEMBER');
    expect(bulkNotMemberDetail(P({ restricted: true }), false)).toBe('NOT_CLUB_MEMBER');
    expect(bulkNotMemberDetail(undefined, false)).toBe('NOT_CLUB_MEMBER');
  });
  it('本隊成員且帳號正常 → NOT_CLUB_MEMBER（不會走到這裡，保底）', () => {
    expect(bulkNotMemberDetail(P(), true)).toBe('NOT_CLUB_MEMBER');
  });
});

describe('decideBulkAttn', () => {
  const adult = { age: 29, isMinor: false, ageEligible: true };
  const names = { displayName: 'a', originalName: 'a', nickname: null, nameSource: 'line' as const };
  const base = { age: adult as typeof adult | null, skipAge: false, requireRealName: false, names: names as typeof names | null };

  it('成年、符合、有名字 → 無提醒、不保護', () => {
    expect(decideBulkAttn(base)).toEqual({ attn: [], protect: false });
  });
  it('未成年 → minor，保護', () => {
    expect(decideBulkAttn({ ...base, age: { age: 12, isMinor: true, ageEligible: true } })).toEqual({ attn: ['minor'], protect: true });
  });
  it('生日不明（要看年齡時）→ birthdayMissing，比照未成年保護', () => {
    expect(decideBulkAttn({ ...base, age: null })).toEqual({ attn: ['birthdayMissing'], protect: true });
  });
  it('不看年齡（開關開且沒開組）時 age 為成年結果 → 不提醒生日', () => {
    expect(decideBulkAttn({ ...base, skipAge: true, age: null })).toEqual({ attn: [], protect: false });
  });
  it('年齡不符組別 → ageMismatch（成年不保護）', () => {
    expect(decideBulkAttn({ ...base, age: { age: 29, isMinor: false, ageEligible: false } })).toEqual({ attn: ['ageMismatch'], protect: false });
  });
  it('組別要求真名 → realName', () => {
    expect(decideBulkAttn({ ...base, requireRealName: true })).toEqual({ attn: ['realName'], protect: false });
  });
  it('沒有可用名字（成年）→ noName；保護列不另標 noName', () => {
    expect(decideBulkAttn({ ...base, names: null })).toEqual({ attn: ['noName'], protect: false });
    expect(decideBulkAttn({ ...base, names: null, age: null })).toEqual({ attn: ['birthdayMissing'], protect: true });
  });
  it('多項同時成立依固定順序', () => {
    expect(decideBulkAttn({ ...base, age: { age: 9, isMinor: true, ageEligible: false }, requireRealName: true }))
      .toEqual({ attn: ['minor', 'ageMismatch', 'realName'], protect: true });
  });
});

describe('bulkPublicName', () => {
  it('不保護：用 selfAdultNames 的顯示名；沒有名字寫「球員」', () => {
    expect(bulkPublicName(false, '暱稱甲', '成員甲')).toBe('暱稱甲');
    expect(bulkPublicName(false, null, '成員甲')).toBe('成員甲');
    expect(bulkPublicName(false, null, null)).toBe('球員');
  });
  it('保護：一律遮字，不出現原名；遮不出來寫「球員」', () => {
    const masked = bulkPublicName(true, '林小傑', null);
    expect(masked).not.toBe('林小傑');
    expect(masked.startsWith('林')).toBe(true);
    expect(bulkPublicName(true, null, null)).toBe('球員');
    expect(bulkPublicName(true, '⚽⚽', null)).toBe('球員');
  });
});
