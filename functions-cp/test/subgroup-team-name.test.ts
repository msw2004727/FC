/**
 * 小組隊名規則（顧問 §3.1197）：共用向量（FC-B 第三段前端要跑同一份）＋性質測試（極端長度）。
 * 性質（小組名皆已 trim，與主站 Rules 一致）：①結果 ≤ 30 碼點；②小組名 ≤ 27 碼點時一定完整出現在結尾；
 * ③同一俱樂部、不同小組名（≤ 27 碼點）→ 隊名一定不同，俱樂部名可含「…」；④不會切出半個 UTF-16 代理對。
 */
import { describe, expect, it } from 'vitest';
import vectors from './fixtures/subgroup-team-name-vectors.json';
import { SUBGROUP_TEAM_NAME_MAX, composeSubgroupTeamName } from '../src/cp/subgroup-team-name.js';

const cp = (s: string) => Array.from(s).length;

/** 決定性亂數（mulberry32），測試可重現。 */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
// 刻意包含會干擾的字元：省略號、半形／全形空白、替代字元、emoji（代理對）、中英文
const ALPHABET = ['甲', '乙', 'A', 'b', ' ', '…', '⋯', '.', '🏆', '組', '　', '-', '1'];
function randStr(r: () => number, len: number): string {
  let s = '';
  for (let i = 0; i < len; i++) s += ALPHABET[Math.floor(r() * ALPHABET.length)];
  return s;
}

describe('共用向量（後端與 FC-B 前端必須一字不差）', () => {
  for (const v of vectors.vectors) {
    it(v.name, () => {
      expect(composeSubgroupTeamName(v.club as string | null, v.subgroup)).toBe(v.expected);
    });
  }
  it('向量上限與程式常數一致', () => {
    expect(vectors.max).toBe(SUBGROUP_TEAM_NAME_MAX);
  });
});

describe('性質測試（極端長度）', () => {
  it('長度 ≤ 30、小組名完整在結尾、沒有孤立代理對（俱樂部 0～80 碼點 × 小組 1～27 碼點）', () => {
    const r = rng(20261203);
    for (let clubLen = 0; clubLen <= 80; clubLen++) {
      for (let subLen = 1; subLen <= 27; subLen++) {
        const club = randStr(r, clubLen);
        let sub = randStr(r, subLen).trim();
        if (!sub) sub = '組';
        const out = composeSubgroupTeamName(club, sub);
        expect(cp(out)).toBeLessThanOrEqual(SUBGROUP_TEAM_NAME_MAX);
        expect(out.endsWith(` ${sub}`)).toBe(true);
        expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(out)).toBe(false);
      }
    }
  });

  it('同一俱樂部（可含「…」）、不同小組名 → 隊名一定不同（每個俱樂部各 300 組小組名兩兩比較）', () => {
    const r = rng(1197);
    const clubs = [
      '', '甲', '甲… 乙', '… ', ' …… ', '甲'.repeat(28), '🏆'.repeat(40), '甲乙丙丁戊己庚 辛壬癸子丑寅卯辰巳午未申酉',
      ...Array.from({ length: 20 }, (_, i) => randStr(r, 5 + i * 4))
    ];
    for (const club of clubs) {
      const seen = new Map<string, string>();
      for (let i = 0; i < 300; i++) {
        const sub = randStr(r, 1 + Math.floor(r() * 27)).trim();
        if (!sub || cp(sub) > 27) continue;
        const out = composeSubgroupTeamName(club, sub);
        const prev = seen.get(out);
        if (prev !== undefined) expect(prev, `俱樂部「${club}」的小組「${prev}」與「${sub}」撞名：${out}`).toBe(sub);
        seen.set(out, sub);
      }
    }
  });

  it('窮舉：短字母表的所有小組名（長度 1～4）在三種俱樂部長度下都不撞名', () => {
    const letters = ['甲', ' ', '…', 'A'];
    const subs: string[] = [];
    const walk = (s: string) => {
      if (s.length > 0 && s.trim() === s) subs.push(s);
      if (Array.from(s).length < 4) for (const ch of letters) walk(s + ch);
    };
    walk('');
    for (const club of ['甲 乙', '甲… '.repeat(10), '甲'.repeat(27)]) {
      const outs = new Set(subs.map(sub => composeSubgroupTeamName(club, sub)));
      expect(outs.size).toBe(subs.length);
    }
  });

  it('PM 裁定的反例：俱樂部名含「… 」時兩個小組不再同名；俱樂部段不會出現原本的「…」', () => {
    const club = `${'甲'.repeat(8)}… 乙`;
    const a = composeSubgroupTeamName(club, '丙'.repeat(18));
    const b = composeSubgroupTeamName(club, `乙 ${'丙'.repeat(18)}`);
    expect(a).not.toBe(b);
    expect(a.startsWith(`${'甲'.repeat(8)}⋯ 乙`)).toBe(true);
    expect(b.indexOf('…')).toBe(8);
  });

  it('俱樂部名前後空白不影響結果；小組名 28 碼點只放小組名、超過 30 才截小組名', () => {
    expect(composeSubgroupTeamName('  甲隊 ', 'A 組')).toBe(composeSubgroupTeamName('甲隊', 'A 組'));
    expect(composeSubgroupTeamName('甲隊', '二'.repeat(28))).toBe('二'.repeat(28));
    expect(cp(composeSubgroupTeamName('甲隊', '二'.repeat(100)))).toBe(30);
  });
});
