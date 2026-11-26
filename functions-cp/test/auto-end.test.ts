/**
 * 純函式單元測試：unresolvedBlock、dailyOptionsFromEnv（CP_AUTO_END_* 解析）。不連 Firestore。
 */
import { describe, expect, test } from 'vitest';
import { errCode, markAutoEndError, unresolvedBlock } from '../src/cp/auto-end.js';
import { dailyOptionsFromEnv } from '../src/cp/daily.js';

const DAY = 86400_000;
const NOW = Date.parse('2026-06-15T12:00:00Z');

describe('unresolvedBlock', () => {
  test('空清單 → null', () => {
    expect(unresolvedBlock([], NOW)).toBeNull();
  });
  test('過去 scheduled → null', () => {
    expect(unresolvedBlock([{ status: 'scheduled', kickoffMs: NOW - DAY }], NOW)).toBeNull();
  });
  test('過去 finished → null', () => {
    expect(unresolvedBlock([{ status: 'finished', kickoffMs: NOW - DAY }], NOW)).toBeNull();
  });
  test('live → live', () => {
    expect(unresolvedBlock([{ status: 'live', kickoffMs: NOW - DAY }], NOW)).toBe('live');
  });
  test('halftime → live', () => {
    expect(unresolvedBlock([{ status: 'halftime', kickoffMs: NOW - DAY }], NOW)).toBe('live');
  });
  test('postponed → tbd', () => {
    expect(unresolvedBlock([{ status: 'postponed', kickoffMs: null }], NOW)).toBe('tbd');
  });
  test('kickoffMs:null 的 scheduled → tbd', () => {
    expect(unresolvedBlock([{ status: 'scheduled', kickoffMs: null }], NOW)).toBe('tbd');
  });
  test('未來 scheduled → future', () => {
    expect(unresolvedBlock([{ status: 'scheduled', kickoffMs: NOW + DAY }], NOW)).toBe('future');
  });
  test('kickoffMs === nowMs → null', () => {
    expect(unresolvedBlock([{ status: 'scheduled', kickoffMs: NOW }], NOW)).toBeNull();
  });
  test('同時有 future＋tbd＋live → live', () => {
    expect(unresolvedBlock([
      { status: 'scheduled', kickoffMs: NOW + DAY },
      { status: 'postponed', kickoffMs: null },
      { status: 'live', kickoffMs: NOW - DAY }
    ], NOW)).toBe('live');
  });
  test('future＋tbd → tbd', () => {
    expect(unresolvedBlock([
      { status: 'scheduled', kickoffMs: NOW + DAY },
      { status: 'postponed', kickoffMs: null }
    ], NOW)).toBe('tbd');
  });
});

describe('dailyOptionsFromEnv — autoEnd*', () => {
  test('CP_AUTO_END_DRY_RUN=0 → false', () => {
    expect(dailyOptionsFromEnv({ CP_AUTO_END_DRY_RUN: '0' }).autoEndDryRun).toBe(false);
  });
  test('CP_AUTO_END_DRY_RUN=1、未設、false、空 → true', () => {
    expect(dailyOptionsFromEnv({ CP_AUTO_END_DRY_RUN: '1' }).autoEndDryRun).toBe(true);
    expect(dailyOptionsFromEnv({}).autoEndDryRun).toBe(true);
    expect(dailyOptionsFromEnv({ CP_AUTO_END_DRY_RUN: 'false' }).autoEndDryRun).toBe(true);
    expect(dailyOptionsFromEnv({ CP_AUTO_END_DRY_RUN: '' }).autoEndDryRun).toBe(true);
  });
  test('CP_AUTO_END_MAX：未設 → 20；1 → 1；25 → 20；0 → 20；abc → 20；-3 → 20', () => {
    expect(dailyOptionsFromEnv({}).autoEndMax).toBe(20);
    expect(dailyOptionsFromEnv({ CP_AUTO_END_MAX: '1' }).autoEndMax).toBe(1);
    expect(dailyOptionsFromEnv({ CP_AUTO_END_MAX: '25' }).autoEndMax).toBe(20);
    expect(dailyOptionsFromEnv({ CP_AUTO_END_MAX: '0' }).autoEndMax).toBe(20);
    expect(dailyOptionsFromEnv({ CP_AUTO_END_MAX: 'abc' }).autoEndMax).toBe(20);
    expect(dailyOptionsFromEnv({ CP_AUTO_END_MAX: '-3' }).autoEndMax).toBe(20);
  });
  test('CP_DAILY_DRY_RUN 既有行為不變', () => {
    expect(dailyOptionsFromEnv({ CP_DAILY_DRY_RUN: '0' }).dryRun).toBe(false);
    expect(dailyOptionsFromEnv({ CP_DAILY_DRY_RUN: '1' }).dryRun).toBe(true);
    expect(dailyOptionsFromEnv({ CP_DAILY_DRY_RUN: 'false' }).dryRun).toBe(true);
    expect(dailyOptionsFromEnv({}).dryRun).toBe(true);
  });
});

describe('§3.837 errCode', () => {
  test('數字與字串代碼照回，其他回 null', () => {
    expect(errCode(Object.assign(new Error('x'), { code: 9 }))).toBe(9);
    expect(errCode(Object.assign(new Error('x'), { code: 'failed-precondition' }))).toBe('failed-precondition');
    expect(errCode(new Error('x'))).toBeNull();
    expect(errCode({ code: { a: 1 } })).toBeNull();
    expect(errCode(null)).toBeNull();
    expect(errCode(undefined)).toBeNull();
  });
});

describe('§3.837 markAutoEndError', () => {
  test('同一份報告標兩次只出現一次，不動其他項目', () => {
    const r = { stoppedEarly: ['reportPurge'] } as unknown as Parameters<typeof markAutoEndError>[0];
    markAutoEndError(r);
    markAutoEndError(r);
    expect(r.stoppedEarly).toEqual(['reportPurge', 'autoEndError']);
  });
});
