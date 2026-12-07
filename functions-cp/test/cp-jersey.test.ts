import { describe, expect, it } from 'vitest';
import { numberInputOf, parseJersey, pickClubNumbers } from '../src/cp/jersey.js';
import { clubJerseyOf } from '../src/cp/main-profile.js';

const errOf = (fn: () => unknown): { reason?: string; params?: Record<string, unknown> } => {
  try {
    fn();
  } catch (e) {
    return e as { reason?: string; params?: Record<string, unknown> };
  }
  throw new Error('預期丟錯卻沒有');
};

const teamOf = (memberMatchData: unknown) => ({ memberMatchData }) as Record<string, unknown>;

describe('parseJersey', () => {
  const vectors: Array<[unknown, number | null]> = [
    ['', null],
    [' ', null],
    ['07', 7],
    ['007', 7],
    ['0', 0],
    ['00', 0],
    ['#', null],
    ['#7', 7],
    ['＃７', 7],
    ['7 ', 7],
    [' 7', 7],
    ['1000', null],
    ['7a', null],
    ['+7', null],
    ['7.0', null],
    ['７', 7],
    ['１０號', null],
    ['-1', null],
    [7, 7],
    [7.5, null]
  ];

  for (const [v, want] of vectors) {
    it(`${JSON.stringify(v)} → ${String(want)}`, () => {
      expect(parseJersey(v)).toBe(want);
    });
  }
});

describe('numberInputOf', () => {
  it('缺鍵 → undefined', () => {
    expect(numberInputOf({})).toBeUndefined();
  });

  it('null → null；空字串 → null', () => {
    expect(numberInputOf({ number: null })).toBeNull();
    expect(numberInputOf({ number: '' })).toBeNull();
  });

  it('0、999 → 原值', () => {
    expect(numberInputOf({ number: 0 })).toBe(0);
    expect(numberInputOf({ number: 999 })).toBe(999);
  });

  it('1000、-1、7.5、字串 7 → FIELD_RANGE 且 max 是 999', () => {
    for (const v of [1000, -1, 7.5, '7']) {
      const err = errOf(() => numberInputOf({ number: v }));
      expect(err.reason).toBe('FIELD_RANGE');
      expect(err.params?.max).toBe(999);
    }
  });
});

describe('clubJerseyOf', () => {
  it('uid 欄位優先於文件 id', () => {
    const td = teamOf({
      uidKey: { jerseyNumber: '7' },
      docId: { jerseyNumber: '8' }
    });
    expect(clubJerseyOf(td, 'uidKey', 'docId')).toBe(7);
  });

  it('命中第一個物件就停（即使解析失敗也不再找下一把鍵）', () => {
    const td = teamOf({
      uidKey: { jerseyNumber: 'abc' },
      docId: { jerseyNumber: '8' }
    });
    expect(clubJerseyOf(td, 'uidKey', 'docId')).toBeNull();
  });

  it('memberMatchData 非物件、鍵不存在、值是陣列都回 null', () => {
    expect(clubJerseyOf(null, 'u', 'd')).toBeNull();
    expect(clubJerseyOf({} as Record<string, unknown>, 'u', 'd')).toBeNull();
    expect(clubJerseyOf(teamOf([]), 'u', 'd')).toBeNull();
    expect(clubJerseyOf(teamOf('x'), 'u', 'd')).toBeNull();
    // PM 收件修正：uid 欄位鍵不存在時要退回文件 id（設計書 4.4 鍵順序）；兩把鍵都不存在才是 null
    expect(clubJerseyOf(teamOf({ d: { jerseyNumber: '7' } }), 'x', 'd')).toBe(7);
    expect(clubJerseyOf(teamOf({ d: { jerseyNumber: '7' } }), 'x', 'y')).toBeNull();
    expect(clubJerseyOf(teamOf({ d: ['x'] }), null, 'd')).toBeNull();
  });

  it('欄位順序 jerseyNumber → jerseyNo → shirtNumber → number', () => {
    expect(clubJerseyOf(teamOf({ d: { jerseyNumber: '7', jerseyNo: '8' } }), null, 'd')).toBe(7);
    expect(clubJerseyOf(teamOf({ d: { jerseyNo: '8', shirtNumber: '9' } }), null, 'd')).toBe(8);
    expect(clubJerseyOf(teamOf({ d: { shirtNumber: '9', number: '10' } }), null, 'd')).toBe(9);
    expect(clubJerseyOf(teamOf({ d: { number: '10' } }), null, 'd')).toBe(10);
  });

  it('第一個非空欄位解析失敗就回 null，不再往下找', () => {
    expect(clubJerseyOf(teamOf({ d: { jerseyNumber: 'x', jerseyNo: '8' } }), null, 'd')).toBeNull();
  });
});

describe('pickClubNumbers', () => {
  it('A、B 同號 7 → A 拿 7、B 拿 null', () => {
    const jerseyOf = (uid: string) => (uid === 'A' || uid === 'B' ? 7 : null);
    expect(pickClubNumbers(['A', 'B'], jerseyOf, new Set())).toEqual([7, null]);
  });

  it('null 不佔號', () => {
    const jerseyOf = (uid: string) => (uid === 'B' ? 7 : null);
    expect(pickClubNumbers(['A', 'B'], jerseyOf, new Set())).toEqual([null, 7]);
  });

  it('已被佔的號給 null', () => {
    expect(pickClubNumbers(['A'], () => 7, new Set([7]))).toEqual([null]);
  });

  it('allowDup=true：同號兩人都拿到號、used 內的號也照帶、null 仍是 null', () => {
    const jerseyOf = (uid: string) => (uid === 'A' || uid === 'B' ? 7 : uid === 'C' ? 9 : null);
    expect(pickClubNumbers(['A', 'B', 'C', 'D'], jerseyOf, new Set([9]), true)).toEqual([7, 7, 9, null]);
  });

  it('allowDup 省略時與既有案例相同：同號回 null', () => {
    const jerseyOf = (uid: string) => (uid === 'A' || uid === 'B' ? 7 : null);
    expect(pickClubNumbers(['A', 'B'], jerseyOf, new Set())).toEqual([7, null]);
  });
});
