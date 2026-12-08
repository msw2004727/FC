/**
 * 協辦方／指導單位／贊助商（站長 12-08）純函式：orgsOf 的清空、清理、去重、筆數與冠名上限、禁用詞、型別。
 */
import { describe, expect, it } from 'vitest';
import { CpError } from '../src/cp/errors.js';
import { SUGGESTED_BANNED_WORDS } from '../src/cp/text.js';
import { LIMITS, orgsOf } from '../src/cp/validate.js';

const W = SUGGESTED_BANNED_WORDS;
const errOf = (fn: () => unknown): { reason: string; field?: unknown; max?: unknown } => {
  try { fn(); return { reason: 'NO_ERROR' }; } catch (e) {
    const err = e as CpError;
    const d = (err.params ?? {}) as Record<string, unknown>;
    return { reason: err.reason, field: d.field, max: d.max };
  }
};
const names = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);

describe('orgsOf', () => {
  it('缺值、null、三類都空 → null（清空）', () => {
    expect(orgsOf(undefined, [])).toBeNull();
    expect(orgsOf(null, [])).toBeNull();
    expect(orgsOf({}, [])).toBeNull();
    expect(orgsOf({ co: [], guide: [], sponsors: [] }, [])).toBeNull();
  });

  it('清理空白與全形、同類重複只留第一筆、各類順序照送來的', () => {
    const out = orgsOf({
      co: ['  新北市足球委員會 ', '三重　運動中心', '新北市足球委員會'],
      guide: ['ＡＢＣ體育署'],
      sponsors: [{ name: '台灣大飲料', tier: 'title' }, { name: '晨光', tier: 'major' }, { name: '北風' }, { name: '北風', tier: 'major' }, { name: '海風', tier: null }],
    }, []);
    expect(out).toEqual({
      co: ['新北市足球委員會', '三重 運動中心'],
      guide: ['ABC體育署'],
      sponsors: [{ name: '台灣大飲料', tier: 'title' }, { name: '晨光', tier: 'major' }, { name: '北風' }, { name: '海風' }],
    });
    // 同名在不同類別不算重複
    expect(orgsOf({ co: ['甲'], guide: ['甲'], sponsors: [{ name: '甲' }] }, [])).toEqual({ co: ['甲'], guide: ['甲'], sponsors: [{ name: '甲' }] });
  });

  it('筆數上限：協辦 10、指導 10、贊助 40、冠名 3（剛好上限通過）', () => {
    expect(LIMITS.orgsCoMax).toBe(10);
    expect(LIMITS.orgsGuideMax).toBe(10);
    expect(LIMITS.orgsSponsorsMax).toBe(40);
    expect(LIMITS.orgsTitleMax).toBe(3);
    const full = orgsOf({
      co: names('協', 10), guide: names('指', 10),
      sponsors: [...names('冠', 3).map(name => ({ name, tier: 'title' })), ...names('贊', 37).map(name => ({ name }))],
    }, []);
    expect(full?.sponsors).toHaveLength(40);
    expect(errOf(() => orgsOf({ co: names('協', 11) }, []))).toMatchObject({ reason: 'FIELD_RANGE', field: 'orgs.co', max: 10 });
    expect(errOf(() => orgsOf({ guide: names('指', 11) }, []))).toMatchObject({ reason: 'FIELD_RANGE', field: 'orgs.guide', max: 10 });
    expect(errOf(() => orgsOf({ sponsors: names('贊', 41).map(name => ({ name })) }, []))).toMatchObject({ reason: 'FIELD_RANGE', field: 'orgs.sponsors', max: 40 });
    expect(errOf(() => orgsOf({ sponsors: names('冠', 4).map(name => ({ name, tier: 'title' })) }, [])))
      .toMatchObject({ reason: 'FIELD_RANGE', field: 'orgs.sponsors.title', max: 3 });
    // 筆數算送來的（去重前）：11 筆重複名稱仍超過
    expect(errOf(() => orgsOf({ co: Array(11).fill('同名') }, []))).toMatchObject({ reason: 'FIELD_RANGE' });
  });

  it('名稱：1～30 字、單行、禁用詞；欄位路徑指到第幾筆', () => {
    expect(orgsOf({ co: ['名'.repeat(30)] }, [])?.co[0]).toHaveLength(30);
    expect(errOf(() => orgsOf({ co: ['名'.repeat(31)] }, []))).toMatchObject({ reason: 'FIELD_LENGTH', field: 'orgs.co.0' });
    expect(errOf(() => orgsOf({ co: ['甲', '   '] }, []))).toMatchObject({ reason: 'FIELD_REQUIRED', field: 'orgs.co.1' });
    expect(errOf(() => orgsOf({ guide: ['第一行\n第二行'] }, []))).toMatchObject({ reason: 'FIELD_FORMAT', field: 'orgs.guide.0' });
    expect(errOf(() => orgsOf({ sponsors: [{ name: '甲\r\n乙' }] }, []))).toMatchObject({ reason: 'FIELD_FORMAT', field: 'orgs.sponsors.0.name' });
    expect(errOf(() => orgsOf({ sponsors: [{ name: '官方贊助' }] }, W))).toMatchObject({ reason: 'BANNED_WORD', field: 'orgs.sponsors.0.name' });
    expect(errOf(() => orgsOf({ co: ['官方協辦'] }, W))).toMatchObject({ reason: 'BANNED_WORD', field: 'orgs.co.0' });
  });

  it('型別與未知鍵', () => {
    expect(errOf(() => orgsOf('甲', []))).toMatchObject({ reason: 'FIELD_TYPE', field: 'orgs' });
    expect(errOf(() => orgsOf([], []))).toMatchObject({ reason: 'FIELD_TYPE', field: 'orgs' });
    expect(errOf(() => orgsOf({ co: '甲' }, []))).toMatchObject({ reason: 'FIELD_TYPE', field: 'orgs.co' });
    expect(errOf(() => orgsOf({ co: [1] }, []))).toMatchObject({ reason: 'FIELD_TYPE', field: 'orgs.co.0' });
    expect(errOf(() => orgsOf({ sponsors: ['甲'] }, []))).toMatchObject({ reason: 'FIELD_TYPE', field: 'orgs.sponsors.0' });
    expect(errOf(() => orgsOf({ logos: [] }, []))).toMatchObject({ reason: 'UNKNOWN_FIELD', field: 'logos' });
    expect(errOf(() => orgsOf({ sponsors: [{ name: '甲', url: 'https://x.example' }] }, []))).toMatchObject({ reason: 'UNKNOWN_FIELD', field: 'url' });
    expect(errOf(() => orgsOf({ sponsors: [{ name: '甲', tier: 'gold' }] }, []))).toMatchObject({ field: 'orgs.sponsors.0.tier' });
  });
});
