/**
 * 背號第四階段腳本純函式單元測試（不連模擬器）：inScope、planTeam、maskCid。
 */
import { describe, expect, it } from 'vitest';
import {
  BACKFILL_SOURCES,
  inScope,
  planTeam,
  maskCid,
  type TeamRow
} from '../src/cp/jersey-backfill.js';

const NOW = 1_700_000_000_000;

describe('BACKFILL_SOURCES', () => {
  it('三種來源齊備', () => {
    expect([...BACKFILL_SOURCES].sort()).toEqual(['bulk-club', 'bulk-group', 'manual-pick']);
  });
});

describe('inScope', () => {
  it('四種排除欄任一有值就排除；null 視同不存在', () => {
    expect(inScope({ source: 'bulk-club' })).toBe(true);
    expect(inScope({ source: 'bulk-group' })).toBe(true);
    expect(inScope({ source: 'manual-pick' })).toBe(true);
    expect(inScope({ source: 'club' })).toBe(false);
    expect(inScope({})).toBe(false);
    expect(inScope({ source: 'bulk-club', numberSource: 'club' })).toBe(false);
    expect(inScope({ source: 'bulk-club', numberEditedAt: new Date() })).toBe(false);
    expect(inScope({ source: 'bulk-club', numberBackfilledAt: new Date() })).toBe(false);
    expect(inScope({ source: 'bulk-club', removedAt: new Date() })).toBe(false);
    expect(inScope({ source: 'bulk-club', numberSource: null })).toBe(true);
    expect(inScope({ source: 'bulk-club', numberEditedAt: null, removedAt: null })).toBe(true);
    expect(inScope({ source: 'bulk-club', numberBackfilledAt: null })).toBe(true);
  });
});

describe('maskCid', () => {
  it('前 4 碼＋***', () => {
    expect(maskCid('cp_AAAAAAAAAAAAAAAAAAAA')).toBe('cp_A***');
    expect(maskCid('cp_Z')).toBe('cp_Z***');
  });
});

describe('planTeam', () => {
  const mk = (over: Partial<TeamRow> & { plId: string }): TeamRow => ({
    createdAtMs: NOW,
    number: null,
    inScope: true,
    edited: false,
    ...over
  });

  it('先到先得：A、B 同俱樂部背號 7 → A 拿 7、B 拿 null', () => {
    const A = mk({ plId: 'pl_A', createdAtMs: NOW + 1, number: 9 });
    const B = mk({ plId: 'pl_B', createdAtMs: NOW + 2, number: 10 });
    const m: Record<string, number | null> = { pl_A: 7, pl_B: 7 };
    const plan = planTeam([A, B], row => m[row.plId]);
    expect(plan.changes).toEqual([
      { plId: 'pl_A', from: 9, to: 7, numberSource: 'club' },
      { plId: 'pl_B', from: 10, to: null, numberSource: 'none' }
    ]);
    expect(plan.suspects).toEqual([]);
    expect(plan.skippedEdited).toEqual([]);
  });

  it('不在範圍列先佔號', () => {
    const X = mk({ plId: 'pl_X', number: 7, inScope: false });
    const A = mk({ plId: 'pl_A', createdAtMs: NOW + 1, number: 9 });
    const plan = planTeam([X, A], () => 7);
    expect(plan.changes).toEqual([{ plId: 'pl_A', from: 9, to: null, numberSource: 'none' }]);
  });

  it('edited 列不動且佔號', () => {
    const A = mk({ plId: 'pl_A', createdAtMs: NOW + 1, number: 9 });
    const B = mk({ plId: 'pl_B', createdAtMs: NOW + 2, number: 7, edited: true });
    const plan = planTeam([A, B], row => (row.plId === 'pl_A' ? 7 : 8));
    expect(plan.changes).toEqual([{ plId: 'pl_A', from: 9, to: null, numberSource: 'none' }]);
    expect(plan.skippedEdited).toEqual(['pl_B']);
  });

  it('俱樂部背號 null → 改 null', () => {
    const A = mk({ plId: 'pl_A', number: 5 });
    const plan = planTeam([A], () => null);
    expect(plan.changes).toEqual([{ plId: 'pl_A', from: 5, to: null, numberSource: 'none' }]);
  });

  it('新舊相同不列變更', () => {
    const A = mk({ plId: 'pl_A', number: 7 });
    const plan = planTeam([A], () => 7);
    expect(plan.changes).toEqual([]);
  });

  it('suspect：原號 150 或同隊重號 → 不改、不佔新號、原號算已佔', () => {
    const A = mk({ plId: 'pl_A', createdAtMs: NOW + 1, number: 150 });
    const B = mk({ plId: 'pl_B', createdAtMs: NOW + 2, number: 5 });
    const C = mk({ plId: 'pl_C', createdAtMs: NOW + 3, number: 5 });
    const plan = planTeam([A, B, C], row => ({ pl_A: 7, pl_B: 8, pl_C: 9 } as Record<string, number>)[row.plId] ?? null);
    expect(plan.suspects.slice().sort()).toEqual(['pl_A', 'pl_B', 'pl_C']);
    expect(plan.changes).toEqual([]);
  });

  it('同 createdAt 依 plId 字典序', () => {
    const A = mk({ plId: 'pl_b', number: 1, createdAtMs: NOW });
    const B = mk({ plId: 'pl_a', number: 2, createdAtMs: NOW });
    const plan = planTeam([A, B], row => (row.plId === 'pl_a' ? 7 : 8));
    expect(plan.changes).toEqual([
      { plId: 'pl_a', from: 2, to: 7, numberSource: 'club' },
      { plId: 'pl_b', from: 1, to: 8, numberSource: 'club' }
    ]);
  });
});
