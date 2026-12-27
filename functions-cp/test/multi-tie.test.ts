/** 同組兩群各自同分：各自保存裁定、各自撤銷；舊單筆與壞資料都算得出來。 */
import { RANKING_RULES } from '../src/engine/formats.js';
import * as standing from '../src/engine/standing.js';
import { refreshAfterMatchChange } from '../src/engine/incremental.js';
import type { Format, ManualOverride, StandingDoc } from '../src/engine/types.js';
import { mkAll, order } from './_helpers.js';

const { buildStanding, standingPrevOf, tieDecisionView, tieOverrideFor, withTieDecision, withoutTieDecision } = standing;
const RULE = RANKING_RULES.RR_FEDA_DEFAULT;
const IDS = ['A', 'B', 'C', 'D'];
/** A、B 同分在前；C、D 同分在後。 */
const TWO = mkAll([
  ['m1', 'A', 'B', 1, 1], ['m2', 'C', 'D', 1, 1],
  ['m3', 'A', 'C', 1, 0], ['m4', 'A', 'D', 1, 0], ['m5', 'B', 'C', 1, 0], ['m6', 'B', 'D', 1, 0]
]);
/** m1 改成 A 勝：前面那群分出高下。 */
const TOP_SPLIT = TWO.map(m => (m.matchId === 'm1' ? { ...m, score: { home: 2, away: 0 } } : m));

const ruling = (ids: string[], by: string, method: 'host' | 'drawLots' = 'host'): ManualOverride => ({
  enabled: true, by, at: 't', reason: '裁定', method, order: ids, decidedAt: 't'
});
const build = (prev: Partial<StandingDoc> | null, matches = TWO) => buildStanding({
  competitionId: 'ev', divisionId: 'div', stageId: 'group', groupId: 'A', teamIds: IDS, matches, rule: RULE, prev: standingPrevOf(prev)
});
const rule2 = () => {
  const first = build({ ...build(null), ...withTieDecision(null, ruling(['B', 'A'], 'by-1')) });
  return build({ ...first, ...withTieDecision(standingPrevOf(first), ruling(['D', 'C'], 'by-2', 'drawLots')) });
};

describe('兩群各自裁定', () => {
  test('兩群都套用、標記各自方式、都鎖定；移到其他筆的不留裁定者', () => {
    const doc = rule2();
    expect(order(doc.rows)).toEqual(['B', 'A', 'D', 'C']);
    expect(doc.rows.map(r => r.decidedBy)).toEqual(['host', 'host', 'drawLots', 'drawLots']);
    expect(doc.rows.every(r => r.locked === true)).toBe(true);
    expect(doc.hasUnresolvedTie).toBe(false);
    expect(doc.manualOverride).toMatchObject({ by: 'by-2', order: ['D', 'C'] });
    expect(doc.moreOverrides).toEqual([{ ...ruling(['B', 'A'], 'by-1'), by: null }]);
  });

  test('只撤一群，另一群不變；沒指定就撤最近一次並遞補', () => {
    const doc = rule2();
    const noTop = build({ ...doc, ...withoutTieDecision(standingPrevOf(doc), ['A', 'B'])! });
    expect(order(noTop.rows)).toEqual(['A', 'B', 'D', 'C']);
    expect(noTop.rows.map(r => r.decidedBy ?? null)).toEqual([null, null, 'drawLots', 'drawLots']);
    expect(noTop.moreOverrides).toBeUndefined();

    const noLast = build({ ...doc, ...withoutTieDecision(standingPrevOf(doc))! });
    expect(order(noLast.rows)).toEqual(['B', 'A', 'C', 'D']);
    expect(noLast.manualOverride).toMatchObject({ enabled: true, order: ['B', 'A'], by: null });
    expect(noLast.moreOverrides).toBeUndefined();

    const none = withoutTieDecision(standingPrevOf(noLast))!;
    expect(none).toEqual({ manualOverride: standing.clearedManualOverride(), moreOverrides: [] });
    expect(withoutTieDecision(none)).toBeNull();
    expect(withoutTieDecision(standingPrevOf(doc), ['A', 'C'])).toBeNull();
  });

  test('一群不再同分就不套用，另一群照套；恢復同分又套回', () => {
    const split = build(rule2(), TOP_SPLIT);
    expect(order(split.rows)).toEqual(['A', 'B', 'D', 'C']);
    expect(split.rows.map(r => r.decidedBy ?? null)).toEqual([null, null, 'drawLots', 'drawLots']);
    expect(order(build(split).rows)).toEqual(['B', 'A', 'D', 'C']);
  });

  test('同一群重裁就取代；成員部分重疊的舊筆拿掉', () => {
    const prev = standingPrevOf(rule2());
    const redo = withTieDecision(prev, ruling(['A', 'B'], 'by-3'));
    expect(redo.manualOverride.order).toEqual(['A', 'B']);
    expect(redo.moreOverrides.map(o => o.order)).toEqual([['D', 'C']]);
    expect(withTieDecision(prev, ruling(['A', 'B', 'C'], 'by-3')).moreOverrides).toEqual([]);
  });

  test('查詢某一群拿到那一群的裁定，找不到才回最近一次', () => {
    const prev = standingPrevOf(rule2());
    expect(tieDecisionView(tieOverrideFor(prev, ['A', 'B']), prev!.rows)).toMatchObject({ active: true, method: 'host' });
    expect(tieOverrideFor(prev, ['C', 'D'])?.method).toBe('drawLots');
    expect(tieOverrideFor(prev, ['A', 'C'])?.order).toEqual(['D', 'C']);
  });
});

describe('舊資料與壞資料', () => {
  test('舊單筆重算後仍有效，而且不多寫欄位', () => {
    const one = build({ version: 3, manualOverride: ruling(['B', 'A'], 'by-1') });
    expect(order(one.rows).slice(0, 2)).toEqual(['B', 'A']);
    expect('moreOverrides' in one).toBe(false);
  });

  test('更舊、沒有 order 的裁定仍用鎖住的列', () => {
    const rows = build(null).rows.map(r => (r.teamId === 'D' ? { ...r, rank: 3, locked: true } : r));
    const doc = build({ version: 3, manualOverride: { enabled: true, by: 'x', at: 't', reason: '舊' }, rows });
    expect(doc.rows[2]).toMatchObject({ teamId: 'D', locked: true });
  });

  test.each([
    ['不是陣列', 'bad'],
    ['空物件陣列', [null, {}, 7]],
    ['order 不對', [{ ...ruling(['D', 'C'], 'x'), order: 'DC' }, { ...ruling(['D', 'D'], 'x') }]],
    ['沒啟用', [{ ...ruling(['D', 'C'], 'x'), enabled: false }]],
    ['成員與最近一次重疊', [ruling(['A', 'C'], 'x')]]
  ])('其他筆%s：略過，照常算出', (_label, more) => {
    const doc = build({ version: 3, manualOverride: ruling(['B', 'A'], 'by-1'), moreOverrides: more as ManualOverride[] });
    expect(order(doc.rows)).toEqual(['B', 'A', 'C', 'D']);
    expect(doc.moreOverrides).toBeUndefined();
  });

  test('壞的那筆略過，好的那筆照套', () => {
    const doc = build({
      version: 3, manualOverride: ruling(['B', 'A'], 'by-1'),
      moreOverrides: [null, ruling(['D', 'C'], 'x')] as ManualOverride[]
    });
    expect(order(doc.rows)).toEqual(['B', 'A', 'D', 'C']);
  });
});

test('增量重算把前一版整份帶進去：兩群裁定都還在', () => {
  const prev = { ...rule2(), standingId: 'div__group__A' };
  const result = refreshAfterMatchChange({
    format: { formatId: 'rr', stages: [{ stageId: 'group', type: 'roundRobin' }] } as unknown as Format,
    match: { divisionId: 'div', stageId: 'group', groupId: 'A', status: 'confirmed' },
    groups: [{ groupId: 'A', teamIds: IDS }],
    matches: TWO.map(m => ({ ...m, stageId: 'group', groupId: 'A' })),
    rule: RULE,
    prevStandings: { div__group__A: prev }
  });
  expect(order(result.standings[0]!.rows)).toEqual(['B', 'A', 'D', 'C']);
  expect(result.standings[0]!.moreOverrides).toHaveLength(1);
});
