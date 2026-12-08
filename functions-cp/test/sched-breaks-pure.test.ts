/**
 * 休息／活動時段（站長 12-08，sched-named-breaks design §2）：多段、指定日期、名稱自填。
 * 舊午休（breakStart／breakEnd）路徑用 28b40f168 跑出的 golden 守逐位元相同。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  breakBlockStartMs, planRoundRobin, shiftBreaksDate, slotTeams, sortBreaks, type PlanInput, type PlanResult
} from '../src/cp/schedule-plan.js';
import { LEGACY_BREAK_CASES } from './sched-break-cases.js';

const legacyGolden = JSON.parse(readFileSync(new URL('./fixtures/legacy-break-golden.json', import.meta.url), 'utf8')) as PlanResult[];
const ms = (date: string, hhmm: string) => Date.parse(`${date}T${hhmm}:00+08:00`);
const hhmmOf = (k: number) => new Date(k + 8 * 3600_000).toISOString().slice(11, 16);
const ymdOf = (k: number) => new Date(k + 8 * 3600_000).toISOString().slice(0, 10);

/** 站長 12-13 那場：一天、一場地、4 隊單循環 6 場、45＋5 分，08:20～13:30。 */
const owner = (over: Partial<PlanInput> = {}): PlanInput => ({
  dvId: 'dv_o', teams: slotTeams(4), legs: 1, matchMinutes: 45, bufferMinutes: 5, minRestMinutes: 0,
  days: [{ date: '2026-12-13', start: '08:20', end: '13:30' }], venues: [{ venueIdx: 0, name: '西屯' }],
  playersOnField: 11, seed: 7, utcOffset: '+08:00', ...over
});

const base = (over: Partial<PlanInput> = {}): PlanInput => ({
  dvId: 'dv_b', teams: slotTeams(8), legs: 1, matchMinutes: 30, bufferMinutes: 10, minRestMinutes: 0,
  days: [{ date: '2026-12-05', start: '09:00', end: '18:00' }, { date: '2026-12-06', start: '09:00', end: '18:00' }],
  venues: [{ venueIdx: 0, name: 'A' }, { venueIdx: 1, name: 'B' }], playersOnField: 5, seed: 77, utcOffset: '+08:00',
  ...over
});

/** 每場比賽時間（不含緩衝）都不和任何段重疊。 */
function expectClear(r: PlanResult, input: PlanInput): void {
  const span = input.matchMinutes * 60_000;
  for (const m of r.matches) {
    if (m.kickoffMs == null) continue;
    const k = m.kickoffMs;
    for (const b of input.breaks ?? []) {
      if (b.date !== ymdOf(k)) continue;
      expect(k + span <= ms(b.date, b.start) || k >= ms(b.date, b.end), `${m.matchNo} ${hhmmOf(k)} vs ${b.start}-${b.end}`).toBe(true);
    }
  }
}

describe('休息／活動時段：排程', () => {
  it('舊午休 breakStart／breakEnd：與 28b40f168 逐位元相同（含 perDay am／pm；10 個案例）', () => {
    expect(legacyGolden).toHaveLength(LEGACY_BREAK_CASES.length);
    LEGACY_BREAK_CASES.forEach((c, i) => {
      expect(JSON.parse(JSON.stringify(planRoundRobin(c)))).toEqual(legacyGolden[i]);
    });
  });

  it('站長 12-13：大合照 10:45～11:05、頒獎 13:30～14:00 → 6 場正好是手排的時刻，頒獎在時段外不佔場地', () => {
    const input = owner({ breaks: [
      { date: '2026-12-13', start: '10:45', end: '11:05' },
      { date: '2026-12-13', start: '13:30', end: '14:00' }
    ] });
    const r = planRoundRobin(input);
    expect(r.unplacedCount).toBe(0);
    expect(r.matches.map(m => hhmmOf(m.kickoffMs!)).sort()).toEqual(['08:20', '09:10', '10:00', '11:05', '11:55', '12:45']);
    expect(r.perDay).toEqual([{ date: '2026-12-13', n: 6 }]);
    expectClear(r, input);
  });

  it('站長 12-13 沒有時段：6 場排得下但第 4 場起時刻不同（時段真的有作用）', () => {
    const r = planRoundRobin(owner());
    expect(r.unplacedCount).toBe(0);
    expect(r.matches.filter(m => m.kickoffMs != null).map(m => hhmmOf(m.kickoffMs!)).sort()).not.toEqual(['08:20', '09:10', '10:00', '11:05', '11:55', '12:45']);
  });

  it('時段全在比賽時段外：結果與沒給時段完全相同，perDay 只有 date、n', () => {
    const none = planRoundRobin(base());
    const outside = planRoundRobin(base({ breaks: [
      { date: '2026-12-05', start: '06:00', end: '08:00' },
      { date: '2026-12-06', start: '18:00', end: '19:00' }
    ] }));
    expect(outside).toEqual(none);
  });

  it('多段、只套在指定日期：兩天各不同的段，沒有比賽踢進任何段；另一天的段不影響這天', () => {
    const input = base({ breaks: [
      { date: '2026-12-05', start: '10:30', end: '10:50' },
      { date: '2026-12-05', start: '12:00', end: '13:00' },
      { date: '2026-12-06', start: '14:00', end: '14:45' }
    ] });
    const r = planRoundRobin(input);
    expect(r.unplacedCount).toBe(0);
    expectClear(r, input);
    // 12-05 兩段都有作用（與沒給段時排法不同）；段的日期不是任何比賽日時不影響排程
    expect(r.matches).not.toEqual(planRoundRobin(base()).matches);
    expect(planRoundRobin(base({ breaks: [{ date: '2026-12-07', start: '09:00', end: '18:00' }] }))).toEqual(planRoundRobin(base()));
    for (const d of r.perDay) expect(Object.keys(d).sort()).toEqual(['date', 'n']);
  });

  it('段前最後一場可以踢到段開始、段結束就開賽（與午休同語意）', () => {
    const input = owner({ breaks: [{ date: '2026-12-13', start: '09:05', end: '09:30' }] });
    const r = planRoundRobin(input);
    const ks = r.matches.filter(m => m.kickoffMs != null).map(m => hhmmOf(m.kickoffMs!)).sort();
    expect(ks.slice(0, 2)).toEqual(['08:20', '09:30']);
    expectClear(r, input);
  });

  it('段不長於場間緩衝：整段仍不能開賽，也不能踢進段內', () => {
    const input = owner({ bufferMinutes: 15, breaks: [{ date: '2026-12-13', start: '09:05', end: '09:15' }] });
    const r = planRoundRobin(input);
    expectClear(r, input);
    for (const m of r.matches) {
      const k = m.kickoffMs;
      if (k == null) continue;
      expect(k >= ms('2026-12-13', '09:05') && k < ms('2026-12-13', '09:15')).toBe(false);
    }
  });

  it('參數不合 → RangeError(breaks)：與舊午休同時給、日期錯、時刻錯、開始不早於結束、超過 20 段、不是陣列', () => {
    const one = { date: '2026-12-13', start: '10:00', end: '10:30' };
    const bad: Array<Partial<PlanInput>> = [
      { breakStart: '12:00', breakEnd: '13:00', breaks: [one] },
      { breaks: [{ ...one, date: '2026-13-01' }] },
      { breaks: [{ ...one, start: '24:00' }] },
      { breaks: [{ ...one, start: '10:30', end: '10:30' }] },
      { breaks: Array.from({ length: 21 }, () => one) },
      { breaks: 'x' as unknown as PlanInput['breaks'] }
    ];
    for (const over of bad) expect(() => planRoundRobin(owner(over)), JSON.stringify(over).slice(0, 60)).toThrow(new RangeError('breaks'));
    // 空陣列等同沒給
    expect(planRoundRobin(owner({ breaks: [] }))).toEqual(planRoundRobin(owner()));
  });
});

describe('休息／活動時段：共用小函式', () => {
  it('breakBlockStartMs：起點＝段開始＋緩衝；段不長於緩衝時用段開始', () => {
    const bw = { startMs: 1_000_000, endMs: 1_000_000 + 20 * 60_000 };
    expect(breakBlockStartMs(bw, 5)).toBe(1_000_000 + 5 * 60_000);
    expect(breakBlockStartMs(bw, 0)).toBe(1_000_000);
    expect(breakBlockStartMs(bw, 20)).toBe(1_000_000);
    expect(breakBlockStartMs(bw, 30)).toBe(1_000_000);
  });

  it('sortBreaks：依日期、開始、結束、名稱排序', () => {
    const list = [
      { date: '2026-12-14', start: '09:00', end: '10:00', label: 'b' },
      { date: '2026-12-13', start: '13:30', end: '14:00', label: '頒獎' },
      { date: '2026-12-13', start: '10:45', end: '11:05', label: '合照' }
    ];
    expect(sortBreaks(list).map(b => b.label)).toEqual(['合照', '頒獎', 'b']);
  });

  it('shiftBreaksDate：只搬 fromDate 的段（時刻、名稱不變）、結果重新排序；沒有段被搬或不是陣列回 null', () => {
    const raw = [
      { date: '2026-12-13', start: '10:45', end: '11:05', label: '合照' },
      { date: '2026-12-14', start: '09:00', end: '09:30', label: '開幕' },
      { date: '2026-12-13', start: '13:30', end: '14:00', label: '頒獎' }
    ];
    expect(shiftBreaksDate(raw, '2026-12-13', '2026-12-20', 4)).toEqual({ moved: 2, kept: 0, breaks: [
      { date: '2026-12-14', start: '09:00', end: '09:30', label: '開幕' },
      { date: '2026-12-20', start: '10:45', end: '11:05', label: '合照' },
      { date: '2026-12-20', start: '13:30', end: '14:00', label: '頒獎' }
    ] });
    expect(shiftBreaksDate(raw, '2026-12-15', '2026-12-20', 4)).toBeNull();
    expect(shiftBreaksDate(undefined, '2026-12-13', '2026-12-20', 4)).toBeNull();
    expect(shiftBreaksDate({ date: '2026-12-13' }, '2026-12-13', '2026-12-20', 4)).toBeNull();
  });

  it('shiftBreaksDate：和 toDate 原有段重疊、或 toDate 已滿每日上限的段留在原日；存檔仍不重疊（Opus P3-1、Flash P1）', () => {
    const raw = [
      { date: '2026-12-13', start: '10:45', end: '11:05', label: '合照' },
      { date: '2026-12-13', start: '13:30', end: '14:00', label: '頒獎' },
      { date: '2026-12-20', start: '10:30', end: '11:00', label: '開幕' }
    ];
    expect(shiftBreaksDate(raw, '2026-12-13', '2026-12-20', 4)).toEqual({ moved: 1, kept: 1, breaks: [
      { date: '2026-12-13', start: '10:45', end: '11:05', label: '合照' },
      { date: '2026-12-20', start: '10:30', end: '11:00', label: '開幕' },
      { date: '2026-12-20', start: '13:30', end: '14:00', label: '頒獎' }
    ] });
    // 首尾相接不算重疊
    expect(shiftBreaksDate([raw[0], { date: '2026-12-20', start: '10:00', end: '10:45', label: '開幕' }], '2026-12-13', '2026-12-20', 4)?.moved).toBe(1);
    // 目標日已滿上限：全部留原日 → moved 0、kept 1（呼叫端不寫、稽核記 breaksKept；Opus 複審 P3-3）
    const full = ['08', '09', '11', '12'].map(h => ({ date: '2026-12-20', start: `${h}:00`, end: `${h}:30`, label: '滿' }));
    const r0 = shiftBreaksDate([...full, { date: '2026-12-13', start: '15:00', end: '15:30', label: 'x' }], '2026-12-13', '2026-12-20', 4);
    expect(r0 && { moved: r0.moved, kept: r0.kept }).toEqual({ moved: 0, kept: 1 });
    // since 是 '24:00'（最早被搬的是過午夜場）：當天段都不搬、也不算 kept → null
    expect(shiftBreaksDate(raw, '2026-12-13', '2026-12-20', 4, '24:00')).toBeNull();
  });

  it('shiftBreaksDate：since（原日還有沒搬的場次）只搬結束晚於 since 的段；不合格式的段原樣留下（Opus P3-2、Flash P3）', () => {
    const raw = [
      { date: '2026-12-13', start: '10:45', end: '11:05', label: '合照' },
      { date: '2026-12-13', start: '12:00', end: '13:00', label: '午休' },
      { date: '2026-12-13', start: '17:00', end: '17:30', label: '頒獎' },
      { date: '2026-12-13', start: '09:00', label: '缺結束' }
    ];
    const r = shiftBreaksDate(raw, '2026-12-13', '2026-12-20', 4, '13:00')!;
    expect(r.moved).toBe(1);
    expect(r.breaks).toEqual([
      { date: '2026-12-13', start: '10:45', end: '11:05', label: '合照' },
      { date: '2026-12-13', start: '12:00', end: '13:00', label: '午休' },
      { date: '2026-12-20', start: '17:00', end: '17:30', label: '頒獎' },
      { date: '2026-12-13', start: '09:00', label: '缺結束' }
    ]);
  });
});
