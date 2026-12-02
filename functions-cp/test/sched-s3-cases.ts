/**
 * 籤位模型 S3「沒給午休＝逐位元相同」的固定案例。
 * fixtures/s3-nobreak-golden.json 是用 S2 基底（5f7026343）的 schedule-plan.ts 對這些案例跑出的結果，
 * 改版後的 planRoundRobin 不帶午休時，除了新增的 perDay 以外必須與它完全相同。
 */
import { slotTeams, type PlanInput } from '../src/cp/schedule-plan.js';

const venues = (n: number) => Array.from({ length: n }, (_, i) => ({ venueIdx: i, name: `場地${i + 1}` }));

export const GOLDEN_CASES: PlanInput[] = [
  {
    dvId: 'dv_g1', teams: slotTeams(4), legs: 1, matchMinutes: 30, bufferMinutes: 10, minRestMinutes: 0,
    days: [{ date: '2026-12-05', start: '09:00', end: '18:00' }], venues: venues(2), playersOnField: 5, seed: 7, utcOffset: '+08:00'
  },
  {
    dvId: 'dv_g2', teams: slotTeams(8), legs: 1, matchMinutes: 40, bufferMinutes: 5, minRestMinutes: 30,
    days: [{ date: '2026-12-05', start: '08:00', end: '20:00' }, { date: '2026-12-06', start: '08:00', end: '20:00' }],
    venues: venues(2), playersOnField: 7, seed: 123456, utcOffset: '+08:00'
  },
  {
    dvId: 'dv_g3', teams: slotTeams(16), legs: 1, matchMinutes: 20, bufferMinutes: 5, minRestMinutes: 0,
    days: [{ date: '2026-12-05', start: '09:00', end: '21:00' }, { date: '2026-12-06', start: '09:00', end: '21:00' }, { date: '2026-12-07', start: '09:00', end: '21:00' }],
    venues: venues(3), playersOnField: 5, seed: 2_147_483_000, utcOffset: '+08:00'
  },
  {
    dvId: 'dv_g4', teams: slotTeams(6), legs: 2, matchMinutes: 45, bufferMinutes: 15, minRestMinutes: 60,
    days: [{ date: '2026-12-05', start: '18:00', end: '02:00' }, { date: '2026-12-06', start: '18:00', end: '02:00' }],
    venues: venues(1), playersOnField: 11, seed: 42, utcOffset: '+08:00'
  },
  {
    // 排不下（unplaced）的情形
    dvId: 'dv_g5', teams: slotTeams(10), legs: 2, matchMinutes: 60, bufferMinutes: 10, minRestMinutes: 0,
    days: [{ date: '2026-12-05', start: '09:00', end: '12:00' }], venues: venues(1), playersOnField: 5, seed: 9, utcOffset: '+08:00'
  }
];
