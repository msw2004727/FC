/**
 * 預貼籤位的後端純函式（施工細規格 v1 §2）：相容性、有效預貼、ignored、順序、資料清洗。
 */
import { describe, expect, it } from 'vitest';
import {
  drawSlots,
  placeSlots,
  preSlotEntries,
  preSlotsOf,
  prunePreSlots,
  withoutPreSlot
} from '../src/cp/schedule-plan.js';

/** 產生 n 個亂序的唯一隊伍（en_ 開頭），用 (i*7919)%1000 保證唯一。 */
function makeTeams(n: number): { enId: string; name: string }[] {
  const out: { enId: string; name: string }[] = [];
  const seen = new Set<string>();
  let i = 1;
  while (out.length < n) {
    const k = (i * 7919) % 1000;
    const id = `en_${k}`;
    if (!seen.has(id)) {
      seen.add(id);
      out.push({ enId: id, name: id.toUpperCase() });
    }
    i++;
    if (i > 10000) throw new Error('makeTeams: too many attempts');
  }
  return out;
}

describe('placeSlots', () => {
  it('無效 pre（undefined/null/{}/[]/字串/壞鍵）時結果與 drawSlots 逐項相同、fixed 為空', () => {
    const invalids: unknown[] = [undefined, null, {}, [], 'x', { '0': 'en_a' }];
    const seeds = [0, 1, 12345, 2147483646, 987654];
    for (let n = 2; n <= 16; n++) {
      const teams = makeTeams(n);
      for (const pre of invalids) {
        for (const seed of seeds) {
          const got = placeSlots(teams, pre, n, seed);
          expect(got.order.map(t => t.enId)).toEqual(drawSlots(teams, seed).map(t => t.enId));
          expect(got.fixed).toEqual([]);
        }
      }
    }
  });

  it('有效預貼：指定隊在指定籤位，其餘隊依 drawSlots(rest, seed) 的順序填剩下的籤位', () => {
    const teams = makeTeams(6);
    const [a, b] = teams;
    const pre = { '3': a.enId, '5': b.enId };
    const got = placeSlots(teams, pre, 6, 42);
    expect(got.order[2]).toBe(a);
    expect(got.order[4]).toBe(b);
    expect(got.fixed).toEqual([3, 5]);
    const rest = teams.filter(t => t.enId !== a.enId && t.enId !== b.enId);
    const expectedRest = drawSlots(rest, 42);
    let r = 0;
    for (let k = 1; k <= 6; k++) {
      if (k === 3 || k === 5) continue;
      expect(got.order[k - 1].enId).toBe(expectedRest[r].enId);
      r++;
    }
  });

  it('同輸入結果固定；隊伍輸入順序不影響結果', () => {
    const teams = makeTeams(8);
    const pre = { '2': teams[1].enId, '7': teams[6].enId };
    const a = placeSlots(teams, pre, 8, 777);
    const b = placeSlots([...teams].reverse(), pre, 8, 777);
    expect(a.order.map(t => t.enId)).toEqual(b.order.map(t => t.enId));
  });

  it('無效指定全部進 ignored，不影響其他隊伍', () => {
    const teams = makeTeams(4);
    const pre: Record<string, unknown> = {
      '0': teams[0].enId,
      '01': teams[0].enId,
      'a': teams[0].enId,
      '5': teams[0].enId,
      '2': 'en_not_in_teams',
      'x': 42
    };
    const got = placeSlots(teams, pre, 4, 9);
    expect(got.fixed).toEqual([]);
    // '0' '01' 'a' 'x' 是格式不合的鍵；'5' 超出 n；'2' 的 enId 不在 teams → 全部 ignored
    expect(new Set(got.ignored)).toEqual(new Set(['0', '01', 'a', 'x', '5', '2']));
  });

  it('同一 enId 多個籤位：只留較小籤位，較大進 ignored', () => {
    const teams = makeTeams(4);
    const pre = { '4': teams[0].enId, '2': teams[0].enId };
    const got = placeSlots(teams, pre, 4, 11);
    expect(got.fixed).toEqual([2]);
    expect(got.order[1]).toBe(teams[0]);
    expect(got.ignored).toEqual(['4']);
  });

  it('全部 n 隊都指定：order 完全照指定、fixed 是 1..n', () => {
    const teams = makeTeams(5);
    const pre: Record<string, string> = {};
    teams.forEach((t, i) => { pre[String(i + 1)] = t.enId; });
    const got = placeSlots(teams, pre, 5, 0);
    teams.forEach((t, i) => expect(got.order[i]).toBe(t));
    expect(got.fixed).toEqual([1, 2, 3, 4, 5]);
  });

  it('只剩 1 隊未指定：放在唯一空位', () => {
    const teams = makeTeams(3);
    const pre = { '1': teams[0].enId, '3': teams[1].enId };
    const got = placeSlots(teams, pre, 3, 5);
    expect(got.order[1]).toBe(teams[2]);
    expect(got.fixed).toEqual([1, 3]);
  });

  it('teams.length !== n 丟 Error', () => {
    const teams = makeTeams(3);
    expect(() => placeSlots(teams, {}, 4, 0)).toThrow();
    expect(() => placeSlots(teams, {}, 2, 0)).toThrow();
  });
});

describe('preSlotsOf', () => {
  it('非物件回 {}', () => {
    expect(preSlotsOf(undefined)).toEqual({});
    expect(preSlotsOf(null)).toEqual({});
    expect(preSlotsOf([])).toEqual({});
    expect(preSlotsOf('x')).toEqual({});
    expect(preSlotsOf(42)).toEqual({});
  });
  it('丟掉壞鍵與壞值', () => {
    expect(preSlotsOf({
      '1': 'en_a',
      '0': 'en_b',
      '01': 'en_c',
      'a': 'en_d',
      '2': '',
      '3': 42,
      '4': null
    })).toEqual({ '1': 'en_a' });
  });
});

describe('withoutPreSlot', () => {
  it('拿掉該隊（含毀損時多個鍵），released 由小到大', () => {
    const pre = { '3': 'en_a', '5': 'en_a', '1': 'en_b', '2': 'en_c' };
    const rel = withoutPreSlot(pre, 'en_a');
    expect(rel.released).toEqual([3, 5]);
    expect(rel.next).toEqual({ '1': 'en_b', '2': 'en_c' });
  });
  it('沒有該隊時 released 空、next 內容相同', () => {
    const pre = { '1': 'en_a', '3': 'en_b' };
    const rel = withoutPreSlot(pre, 'en_x');
    expect(rel.released).toEqual([]);
    expect(rel.next).toEqual(pre);
  });
});

describe('prunePreSlots', () => {
  it('有 > n 的鍵回修剪後物件', () => {
    const pre = { '1': 'en_a', '5': 'en_b' };
    expect(prunePreSlots(pre, 3)).toEqual({ '1': 'en_a' });
  });
  it('沒有 > n 的鍵回 null', () => {
    expect(prunePreSlots({ '1': 'en_a', '2': 'en_b' }, 3)).toBeNull();
    expect(prunePreSlots({}, 3)).toBeNull();
  });
});

describe('preSlotEntries', () => {
  it('依籤位號由小到大排序', () => {
    expect(preSlotEntries({ '10': 'a', '2': 'b', '1': 'c' })).toEqual([[1, 'c'], [2, 'b'], [10, 'a']]);
  });
});
