/**
 * 籤位模型 S3（排賽程 1b 併入）純函式：午休用佔用區段接進 planRoundRobin、perDay。
 * backend-design §3.2、§3.3、§5.1。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { planRoundRobin, slotTeams, type PlanInput, type PlanResult } from '../src/cp/schedule-plan.js';
import { GOLDEN_CASES } from './sched-s3-cases.js';

const golden = JSON.parse(readFileSync(new URL('./fixtures/s3-nobreak-golden.json', import.meta.url), 'utf8')) as Array<Omit<PlanResult, 'perDay'>>;

const withoutPerDay = (r: PlanResult) => {
  const { perDay: _p, ...rest } = r;
  return JSON.parse(JSON.stringify(rest));
};

const base = (over: Partial<PlanInput> = {}): PlanInput => ({
  dvId: 'dv_b', teams: slotTeams(8), legs: 1, matchMinutes: 30, bufferMinutes: 10, minRestMinutes: 0,
  days: [{ date: '2026-12-05', start: '09:00', end: '18:00' }, { date: '2026-12-06', start: '09:00', end: '18:00' }],
  venues: [{ venueIdx: 0, name: 'A' }, { venueIdx: 1, name: 'B' }], playersOnField: 5, seed: 77, utcOffset: '+08:00',
  ...over
});

const ms = (date: string, hhmm: string) => Date.parse(`${date}T${hhmm}:00+08:00`);

describe('S3 午休與 perDay', () => {
  it('沒給午休：與 S2 基底逐位元相同（5 個固定案例，含跨午夜、雙循環、排不下）', () => {
    expect(golden).toHaveLength(GOLDEN_CASES.length);
    GOLDEN_CASES.forEach((c, i) => {
      expect(withoutPerDay(planRoundRobin(c))).toEqual(golden[i]);
    });
  });

  it('沒給午休：perDay 只有 date、n，合計＝已排場數，依 daysUsed 順序', () => {
    for (const c of GOLDEN_CASES) {
      const r = planRoundRobin(c);
      expect(r.perDay.map(d => d.date)).toEqual(r.daysUsed);
      expect(r.perDay.reduce((n, d) => n + d.n, 0)).toBe(r.matchCount - r.unplacedCount);
      for (const d of r.perDay) expect(Object.keys(d).sort()).toEqual(['date', 'n']);
    }
  });

  it('有午休：沒有任何場次的比賽時間與午休重疊；上午最後一場在午休開始前踢完，下午第一場不早於午休結束', () => {
    const input = base({ breakStart: '12:00', breakEnd: '13:30' });
    const r = planRoundRobin(input);
    expect(r.unplacedCount).toBe(0);
    const span = input.matchMinutes * 60_000;
    let am = 0;
    let pm = 0;
    for (const m of r.matches) {
      const k = m.kickoffMs!;
      const date = new Date(k + 8 * 3600_000).toISOString().slice(0, 10);
      const bs = ms(date, '12:00');
      const be = ms(date, '13:30');
      expect(k + span <= bs || k >= be, `${m.matchNo} ${new Date(k).toISOString()}`).toBe(true);
      if (k < bs) am += 1; else pm += 1;
    }
    expect(am).toBeGreaterThan(0);
    expect(pm).toBeGreaterThan(0);
    // perDay 帶 am／pm，am+pm=n，合計＝場數
    let sumAm = 0;
    let sumPm = 0;
    for (const d of r.perDay) {
      expect(d.am! + d.pm!).toBe(d.n);
      sumAm += d.am!;
      sumPm += d.pm!;
    }
    expect([sumAm, sumPm]).toEqual([am, pm]);
    // 與沒午休的同 seed 結果不同（午休確實推了佔用）
    expect(withoutPerDay(r)).not.toEqual(withoutPerDay(planRoundRobin(base())));
  });

  it('午休與當天時段沒交集：排法與沒午休相同，perDay 不帶 am／pm（三方審 B3）', () => {
    const r = planRoundRobin(base({ breakStart: '19:00', breakEnd: '20:00' }));
    expect(withoutPerDay(r)).toEqual(withoutPerDay(planRoundRobin(base())));
    for (const d of r.perDay) expect(Object.keys(d).sort()).toEqual(['date', 'n']);
  });

  it('只有部分日子和午休有交集：有交集的日子帶 am／pm，沒交集的日子只有 n（三方審 B3）', () => {
    const r = planRoundRobin(base({
      breakStart: '12:00', breakEnd: '13:00',
      days: [{ date: '2026-12-05', start: '09:00', end: '18:00' }, { date: '2026-12-06', start: '18:00', end: '23:00' }],
    }));
    const d1 = r.perDay.find(d => d.date === '2026-12-05')!;
    const d2 = r.perDay.find(d => d.date === '2026-12-06')!;
    expect(d1.am! + d1.pm!).toBe(d1.n);
    // 上午＝開賽早於當天午休開始（12:00）的場數，直接從場次核對（突變 M16 要抓得到）
    const noon = ms('2026-12-05', '12:00');
    const dayEnd = ms('2026-12-05', '23:59');
    const placed = r.matches.filter(m => m.kickoffMs != null && m.kickoffMs < dayEnd && m.kickoffMs >= ms('2026-12-05', '00:00'));
    expect(d1.am).toBe(placed.filter(m => m.kickoffMs! < noon).length);
    expect(d1.am).toBeGreaterThan(0);
    expect(d1.pm).toBeGreaterThan(0);
    expect(Object.keys(d2).sort()).toEqual(['date', 'n']);
  });

  it('午休前後不留場間緩衝：比賽可以踢到午休開始，午休結束就開賽（站長 12-08）', () => {
    // 站長 12-13 那場：一個場地、4 隊單循環 6 場、45＋5 分，08:20～13:30，大合照 10:45～11:05 當午休
    const r = planRoundRobin(base({
      teams: slotTeams(4), matchMinutes: 45, bufferMinutes: 5, playersOnField: 11,
      days: [{ date: '2026-12-13', start: '08:20', end: '13:30' }], venues: [{ venueIdx: 0, name: 'A' }],
      breakStart: '10:45', breakEnd: '11:05'
    }));
    expect(r.unplacedCount).toBe(0);
    const at = r.matches.map(m => new Date(m.kickoffMs! + 8 * 3600_000).toISOString().slice(11, 16)).sort();
    expect(at).toEqual(['08:20', '09:10', '10:00', '11:05', '11:55', '12:45']);
    expect(r.perDay).toEqual([{ date: '2026-12-13', n: 6, am: 3, pm: 3 }]);
  });

  it('午休前後不留緩衝：兩個場地、每隊休息 10 分、午休不在 5 分格點上（11:43～12:47）、跨兩天只有第一天有午休', () => {
    const input = base({
      teams: slotTeams(8), matchMinutes: 30, bufferMinutes: 10, minRestMinutes: 10,
      days: [{ date: '2026-12-13', start: '09:03', end: '18:00' }, { date: '2026-12-14', start: '13:00', end: '18:00' }],
      breakStart: '11:43', breakEnd: '12:47'
    });
    const r = planRoundRobin(input);
    expect(r.unplacedCount).toBe(0);
    const bs = ms('2026-12-13', '11:43');
    const be = ms('2026-12-13', '12:47');
    const dur = input.matchMinutes * 60_000;
    const day1 = r.matches.filter(m => m.kickoffMs != null && m.kickoffMs < ms('2026-12-14', '00:00'));
    for (const m of day1) expect(m.kickoffMs! + dur <= bs || m.kickoffMs! >= be, new Date(m.kickoffMs!).toISOString()).toBe(true);
    // B 場 11:13 開賽、11:43（午休開始）剛好踢完，沒有多空 10 分間隔（改前最晚只能 11:03 開賽）
    expect(day1.filter(m => m.venueIdx === 1).map(m => m.kickoffMs)).toContain(ms('2026-12-13', '11:13'));
    // 兩個場地下午都在午休結束後第一個 5 分格點 12:48 開賽
    for (const v of [0, 1]) {
      const pm = day1.filter(m => m.venueIdx === v && m.kickoffMs! >= be).map(m => m.kickoffMs!);
      expect(Math.min(...pm)).toBe(ms('2026-12-13', '12:48'));
    }
    const d1 = r.perDay.find(d => d.date === '2026-12-13')!;
    expect(d1.am! + d1.pm!).toBe(d1.n);
    const d2 = r.perDay.find(d => d.date === '2026-12-14');
    if (d2) expect(Object.keys(d2).sort()).toEqual(['date', 'n']);
  });

  // 午休不長於場間緩衝時沿用整段佔用（午休前仍會多空一段緩衝，屬已知例外，見 schedule-plan 註解）
  it('午休不長於場間緩衝：整段午休仍不能開賽，也不能踢進午休', () => {
    const input = base({
      teams: slotTeams(4), matchMinutes: 30, bufferMinutes: 10,
      days: [{ date: '2026-12-13', start: '09:00', end: '18:00' }], venues: [{ venueIdx: 0, name: 'A' }],
      breakStart: '10:15', breakEnd: '10:20'
    });
    const r = planRoundRobin(input);
    const bs = ms('2026-12-13', '10:15');
    const be = ms('2026-12-13', '10:20');
    for (const m of r.matches) {
      const k = m.kickoffMs!;
      expect(k + input.matchMinutes * 60_000 <= bs || k >= be, new Date(k).toISOString()).toBe(true);
    }
  });

  it('午休參數不合：只給一個、格式錯、開始不早於結束 → RangeError(break)', () => {
    const bad: Array<Partial<PlanInput>> = [
      { breakStart: '12:00' }, { breakEnd: '13:00' }, { breakStart: '12:00', breakEnd: '12:00' },
      { breakStart: '13:00', breakEnd: '12:00' }, { breakStart: '24:00', breakEnd: '25:00' }, { breakStart: '1200', breakEnd: '1300' }
    ];
    for (const over of bad) {
      expect(() => planRoundRobin(base(over)), JSON.stringify(over)).toThrow(new RangeError('break'));
    }
  });
});
