/**
 * 籤位模型 S2 純函式（設計書 sched-slot §1.2、§2.3）：抽籤可重現、場次兩邊依籤位、籤位欄位驗證。
 */
import { describe, expect, it } from 'vitest';
import { drawSlots, matchSlotsOf, slotOfPlanId, slotSides, slotTeams } from '../src/cp/schedule-plan.js';

const teams = ['en_c', 'en_a', 'en_d', 'en_b'].map(enId => ({ enId, name: enId.toUpperCase(), logo: null }));

describe('籤位模型 S2 純函式', () => {
  it('drawSlots：同一組報隊＋同 seed 結果固定，輸入順序不影響；不同 seed 通常不同', () => {
    const a = drawSlots(teams, 12345).map(t => t.enId);
    const b = drawSlots([...teams].reverse(), 12345).map(t => t.enId);
    expect(a).toEqual(b);
    expect([...a].sort()).toEqual(['en_a', 'en_b', 'en_c', 'en_d']);
    const seen = new Set([1, 2, 3, 4, 5, 6, 7, 8].map(s => drawSlots(teams, s).map(t => t.enId).join(',')));
    expect(seen.size).toBeGreaterThan(1);
  });

  it('slotTeams／slotOfPlanId：s1..sN 互轉，其他字串回 null', () => {
    expect(slotTeams(3).map(t => t.enId)).toEqual(['s1', 's2', 's3']);
    expect(slotOfPlanId('s12')).toBe(12);
    for (const bad of ['s0', 'S1', 'en_s1', 's', 's01', '']) expect(slotOfPlanId(bad)).toBeNull();
  });

  it('slotSides：未補位全 null＋teamIds 空；補位後依籤位帶隊伍，主客位置與籤位不變', () => {
    expect(slotSides(2, 3, null)).toEqual({
      home: { teamId: null, name: null, logo: null, slot: 2 },
      away: { teamId: null, name: null, logo: null, slot: 3 },
      teamIds: []
    });
    const bySlot = new Map(teams.map((t, i) => [i + 1, t]));
    expect(slotSides(2, 3, bySlot)).toEqual({
      home: { teamId: 'en_a', name: 'EN_A', logo: null, slot: 2 },
      away: { teamId: 'en_d', name: 'EN_D', logo: null, slot: 3 },
      teamIds: ['en_a', 'en_d']
    });
    // 缺一邊視為未補位（不寫半邊隊伍）
    expect(slotSides(1, 9, bySlot).teamIds).toEqual([]);
  });

  it('matchSlotsOf：兩個 1..n 相異整數才收', () => {
    expect(matchSlotsOf([1, 4], 4)).toEqual([1, 4]);
    for (const bad of [[1, 1], [0, 2], [1, 5], [1.5, 2], ['1', 2], [1], null, undefined]) expect(matchSlotsOf(bad, 4)).toBeNull();
  });
});
