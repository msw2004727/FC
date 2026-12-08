/**
 * 舊格式午休（breakStart／breakEnd）的固定案例。fixtures/legacy-break-golden.json 是用 28b40f168
 *（午休不留緩衝已上線版）的 schedule-plan.ts 跑出的完整結果（含 perDay）；多段時段改版後必須逐位元相同。
 */
import type { PlanInput } from '../src/cp/schedule-plan.js';
import { GOLDEN_CASES } from './sched-s3-cases.js';

const BREAKS: Array<[string, string]> = [['12:00', '13:00'], ['11:43', '12:47'], ['12:00', '12:05'], ['19:00', '20:30'], ['10:00', '10:30']];

export const LEGACY_BREAK_CASES: PlanInput[] = GOLDEN_CASES.flatMap((c, i) => [
  { ...c, breakStart: BREAKS[i]![0], breakEnd: BREAKS[i]![1] },
  { ...c, breakStart: '12:30', breakEnd: '14:00', bufferMinutes: 0 }
]);
