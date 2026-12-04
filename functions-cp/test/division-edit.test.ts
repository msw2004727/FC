/**
 * 定稿 9.1 U1～U5 單元測試（不需模擬器）：hasAgeLimit、tightenFlags、entryNeedsFix、
 * pickBatch、assertUnitFree；另附 assertNoWithdrawJob、ADULT_RESULT。
 */
import { describe, expect, it } from 'vitest';
import { ADULT_RESULT, hasAgeLimit } from '../src/cp/age.js';
import { anyTighten, entryNeedsFix, tightenFlags } from '../src/cp/division-tighten.js';
import { assertUnitFree } from '../src/cp/entry.js';
import { CpError } from '../src/cp/errors.js';
import {
  assertNoWithdrawJob, pickBatch, WITHDRAW_SCAN, WITHDRAW_WRITE_BUDGET
} from '../src/cp/withdraw-job.js';

const reasonOf = (fn: () => unknown) => {
  try { fn(); } catch (e) { return (e as CpError).reason; }
  return 'NO_ERROR';
};

// ── U1 ────────────────────────────────────────────────────────────────
describe('U1 hasAgeLimit（§4.3）', () => {
  it('只 min → true', () => {
    expect(hasAgeLimit({ minAge: 10 })).toBe(true);
    expect(hasAgeLimit({ minAge: 0 })).toBe(true);
    expect(hasAgeLimit({ minAge: 10, maxAge: undefined })).toBe(true);
    expect(hasAgeLimit({ minAge: 10, maxAge: null })).toBe(true);
  });
  it('只 max → true', () => {
    expect(hasAgeLimit({ maxAge: 30 })).toBe(true);
    expect(hasAgeLimit({ maxAge: 0 })).toBe(true);
    expect(hasAgeLimit({ minAge: undefined, maxAge: 30 })).toBe(true);
    expect(hasAgeLimit({ minAge: null, maxAge: 30 })).toBe(true);
  });
  it('兩者 → true', () => {
    expect(hasAgeLimit({ minAge: 10, maxAge: 30 })).toBe(true);
    expect(hasAgeLimit({ minAge: 0, maxAge: 0 })).toBe(true);
  });
  it('兩者 null／undefined → false', () => {
    expect(hasAgeLimit({})).toBe(false);
    expect(hasAgeLimit({ minAge: null })).toBe(false);
    expect(hasAgeLimit({ maxAge: null })).toBe(false);
    expect(hasAgeLimit({ minAge: null, maxAge: null })).toBe(false);
    expect(hasAgeLimit({ minAge: undefined, maxAge: undefined })).toBe(false);
  });
});

// ── U2 ────────────────────────────────────────────────────────────────
const SNAP_BASE = { minAge: null as number | null, maxAge: null as number | null, requireRealName: false, rosterMin: 1, rosterMax: 10 };

describe('U2 tightenFlags（§4.2）', () => {
  it('age 關→開 → true', () => {
    expect(tightenFlags(SNAP_BASE, { ...SNAP_BASE, minAge: 10 }).age).toBe(true);
    expect(tightenFlags(SNAP_BASE, { ...SNAP_BASE, maxAge: 30 }).age).toBe(true);
    expect(tightenFlags(SNAP_BASE, { ...SNAP_BASE, minAge: 10, maxAge: 30 }).age).toBe(true);
  });
  it('age 範圍縮（min 變大或 max 變小）→ true', () => {
    const b = { ...SNAP_BASE, minAge: 10, maxAge: 30 };
    expect(tightenFlags(b, { ...b, minAge: 12 }).age).toBe(true);
    expect(tightenFlags(b, { ...b, maxAge: 25 }).age).toBe(true);
    expect(tightenFlags(b, { ...b, minAge: 12, maxAge: 25 }).age).toBe(true);
    // 只加 max（原本無上限）也算收緊
    expect(tightenFlags({ ...SNAP_BASE, minAge: 10 }, { ...SNAP_BASE, minAge: 10, maxAge: 30 }).age).toBe(true);
  });
  it('age 範圍放寬 → false', () => {
    const b = { ...SNAP_BASE, minAge: 10, maxAge: 30 };
    expect(tightenFlags(b, { ...b, minAge: 8 }).age).toBe(false);
    expect(tightenFlags(b, { ...b, maxAge: 35 }).age).toBe(false);
    expect(tightenFlags(b, { ...b, minAge: 8, maxAge: 35 }).age).toBe(false);
  });
  it('age min 縮、max 放 → 仍 true（其一收緊）', () => {
    const b = { ...SNAP_BASE, minAge: 10, maxAge: 30 };
    expect(tightenFlags(b, { ...b, minAge: 12, maxAge: 35 }).age).toBe(true);
  });
  it('age 關閉 → false；不變 → false', () => {
    const b = { ...SNAP_BASE, minAge: 10, maxAge: 30 };
    expect(tightenFlags(b, SNAP_BASE).age).toBe(false);
    expect(tightenFlags(b, { ...b }).age).toBe(false);
  });
  it('realName 關→開 true；開→關 false；開→開 false', () => {
    expect(tightenFlags(SNAP_BASE, { ...SNAP_BASE, requireRealName: true }).realName).toBe(true);
    expect(tightenFlags({ ...SNAP_BASE, requireRealName: true }, SNAP_BASE).realName).toBe(false);
    expect(tightenFlags({ ...SNAP_BASE, requireRealName: true }, { ...SNAP_BASE, requireRealName: true }).realName).toBe(false);
  });
  it('rosterMax 降 true、升／不變 false', () => {
    expect(tightenFlags({ ...SNAP_BASE, rosterMax: 10 }, { ...SNAP_BASE, rosterMax: 8 }).rosterMax).toBe(true);
    expect(tightenFlags({ ...SNAP_BASE, rosterMax: 8 }, { ...SNAP_BASE, rosterMax: 10 }).rosterMax).toBe(false);
    expect(tightenFlags({ ...SNAP_BASE, rosterMax: 8 }, { ...SNAP_BASE, rosterMax: 8 }).rosterMax).toBe(false);
  });
  it('rosterMin 升 true、降／不變 false', () => {
    expect(tightenFlags({ ...SNAP_BASE, rosterMin: 3 }, { ...SNAP_BASE, rosterMin: 5 }).rosterMin).toBe(true);
    expect(tightenFlags({ ...SNAP_BASE, rosterMin: 5 }, { ...SNAP_BASE, rosterMin: 3 }).rosterMin).toBe(false);
    expect(tightenFlags({ ...SNAP_BASE, rosterMin: 3 }, { ...SNAP_BASE, rosterMin: 3 }).rosterMin).toBe(false);
  });
  it('anyTighten：任一旗標 true → true；全 false → false', () => {
    expect(anyTighten({ age: true, realName: false, rosterMax: false, rosterMin: false })).toBe(true);
    expect(anyTighten({ age: false, realName: true, rosterMax: false, rosterMin: false })).toBe(true);
    expect(anyTighten({ age: false, realName: false, rosterMax: true, rosterMin: false })).toBe(true);
    expect(anyTighten({ age: false, realName: false, rosterMax: false, rosterMin: true })).toBe(true);
    expect(anyTighten({ age: false, realName: false, rosterMax: false, rosterMin: false })).toBe(false);
  });
});

// ── U3 ────────────────────────────────────────────────────────────────
const FLAGS_OFF = { age: false, realName: false, rosterMax: false, rosterMin: false };
const NEXT = { rosterMin: 5, rosterMax: 8 };

describe('U3 entryNeedsFix（§4.2）', () => {
  it('rosterCount > rosterMax → true（不受旗標影響）', () => {
    expect(entryNeedsFix({ rosterCount: 9, rosterConfirmed: false }, FLAGS_OFF, NEXT, false)).toBe(true);
    expect(entryNeedsFix({ rosterCount: 9, rosterConfirmed: true }, FLAGS_OFF, NEXT, false)).toBe(true);
    expect(entryNeedsFix({ rosterCount: 9, rosterConfirmed: false }, FLAGS_OFF, NEXT, true)).toBe(true);
  });
  it('rosterMin 旗標只影響已確認者', () => {
    const f = { ...FLAGS_OFF, rosterMin: true };
    // 未確認且不足 → false
    expect(entryNeedsFix({ rosterCount: 3, rosterConfirmed: false }, f, NEXT, false)).toBe(false);
    // 已確認且不足 → true
    expect(entryNeedsFix({ rosterCount: 3, rosterConfirmed: true }, f, NEXT, false)).toBe(true);
    // 已確認且足 → false
    expect(entryNeedsFix({ rosterCount: 5, rosterConfirmed: true }, f, NEXT, false)).toBe(false);
  });
  it('age 旗標：count > 0 → true；count === 0 → false', () => {
    const f = { ...FLAGS_OFF, age: true };
    expect(entryNeedsFix({ rosterCount: 1, rosterConfirmed: false }, f, NEXT, false)).toBe(true);
    expect(entryNeedsFix({ rosterCount: 0, rosterConfirmed: false }, f, NEXT, false)).toBe(false);
  });
  it('realName 旗標看 missingRealName', () => {
    const f = { ...FLAGS_OFF, realName: true };
    expect(entryNeedsFix({ rosterCount: 3, rosterConfirmed: true }, f, NEXT, true)).toBe(true);
    expect(entryNeedsFix({ rosterCount: 3, rosterConfirmed: true }, f, NEXT, false)).toBe(false);
  });
  it('所有旗標關且人數合規 → false', () => {
    expect(entryNeedsFix({ rosterCount: 5, rosterConfirmed: true }, FLAGS_OFF, NEXT, false)).toBe(false);
    expect(entryNeedsFix({ rosterCount: 5, rosterConfirmed: true }, FLAGS_OFF, NEXT, true)).toBe(false);
  });
});

// ── U4 ────────────────────────────────────────────────────────────────
describe('U4 pickBatch（§5.1）', () => {
  it('常數值', () => {
    expect(WITHDRAW_WRITE_BUDGET).toBe(420);
    expect(WITHDRAW_SCAN).toBe(20);
  });
  it('空清單回 []', () => {
    expect(pickBatch([], 420)).toEqual([]);
    expect(pickBatch([], 0)).toEqual([]);
  });
  it('順序保持', () => {
    const rows = [
      { id: 'a', rosterCount: 0 }, // 3
      { id: 'b', rosterCount: 0 }, // 3
      { id: 'c', rosterCount: 0 }  // 3
    ];
    expect(pickBatch(rows, 100)).toEqual(['a', 'b', 'c']);
  });
  it('預算剛好等於 → 可取（不超過即可）', () => {
    // a(rc=0)=3, b(rc=5)=18，合計 21
    const rows = [{ id: 'a', rosterCount: 0 }, { id: 'b', rosterCount: 5 }];
    expect(pickBatch(rows, 21)).toEqual(['a', 'b']);
  });
  it('下一個超過預算 1 就停（保留已取的）', () => {
    const rows = [{ id: 'a', rosterCount: 0 }, { id: 'b', rosterCount: 5 }];
    // 3 + 18 = 21 > 20，第 2 隊不取
    expect(pickBatch(rows, 20)).toEqual(['a']);
  });
  it('單隊超預算仍取 1（首位不受預算限制）', () => {
    // 3*999+3 = 3000 遠超預算
    expect(pickBatch([{ id: 'x', rosterCount: 999 }], 10)).toEqual(['x']);
    // 首位必取，次位因超預算而停
    expect(pickBatch([{ id: 'x', rosterCount: 999 }, { id: 'y', rosterCount: 0 }], 5)).toEqual(['x']);
  });
});

// ── U5 ────────────────────────────────────────────────────────────────
describe('U5 assertUnitFree（§4.2 呼叫端）', () => {
  it('系統退件不計入重報上限、也不算有效報隊', () => {
    expect(() => assertUnitFree(['system', 'system', 'system', 'system'])).not.toThrow();
    expect(reasonOf(() => assertUnitFree(['system', 'system', 'system', 'system']))).toBe('NO_ERROR');
    expect(reasonOf(() => assertUnitFree(['system', 'withdrawn', 'withdrawn']))).toBe('NO_ERROR');
  });
  it('3 筆一般撤隊／被拒 → ENTRY_RETRY_LIMIT', () => {
    expect(reasonOf(() => assertUnitFree(['withdrawn', 'withdrawn', 'rejected']))).toBe('ENTRY_RETRY_LIMIT');
    expect(reasonOf(() => assertUnitFree(['withdrawn', 'withdrawn', 'withdrawn']))).toBe('ENTRY_RETRY_LIMIT');
    // 混入系統退件仍只計一般者
    expect(reasonOf(() => assertUnitFree(['system', 'withdrawn', 'rejected']))).toBe('NO_ERROR');
  });
  it('pending → ENTRY_EXISTS', () => {
    expect(reasonOf(() => assertUnitFree(['pending']))).toBe('ENTRY_EXISTS');
    expect(reasonOf(() => assertUnitFree(['system', 'pending']))).toBe('ENTRY_EXISTS');
  });
});

// ── 附：assertNoWithdrawJob ──────────────────────────────────────────
describe('assertNoWithdrawJob（§5.1）', () => {
  it('{}、{ withdrawJob: null }、{ withdrawJob: undefined } 通過', () => {
    expect(() => assertNoWithdrawJob({})).not.toThrow();
    expect(() => assertNoWithdrawJob({ withdrawJob: null })).not.toThrow();
    expect(() => assertNoWithdrawJob({ withdrawJob: undefined })).not.toThrow();
  });
  it('{ withdrawJob: { id } } 丟 CpError：WITHDRAW_IN_PROGRESS / failed-precondition', () => {
    let err: unknown = null;
    try { assertNoWithdrawJob({ withdrawJob: { id: 'x' } }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(CpError);
    const c = err as CpError & { code: string };
    expect(c.reason).toBe('WITHDRAW_IN_PROGRESS');
    expect(c.code).toBe('failed-precondition');
  });
});

// ── 附：ADULT_RESULT ─────────────────────────────────────────────────
describe('ADULT_RESULT', () => {
  it('值為 { isMinor: false, ageEligible: true }', () => {
    expect(ADULT_RESULT).toEqual({ isMinor: false, ageEligible: true });
    expect(ADULT_RESULT.isMinor).toBe(false);
    expect(ADULT_RESULT.ageEligible).toBe(true);
  });
});
