// 富文字格式 v1：嚴格驗證、文字清理、網址檢查（顧問 §3.1567 S4）。
import { describe, expect, it } from 'vitest';
import { checkRichDoc, checkRichUrl, cleanRichText, codePoints, RICH_LIMITS, spanKind } from '../src/cp/rich-text.js';

const ZWJ = String.fromCodePoint(0x200d);
const VS16 = String.fromCodePoint(0xfe0f);
const RLO = String.fromCodePoint(0x202e);
const ZWSP = String.fromCodePoint(0x200b);
const BOM = String.fromCodePoint(0xfeff);
const FAMILY = ['\u{1F468}', '\u{1F469}', '\u{1F467}'].join(ZWJ);
const HEART = `❤${VS16}`;

function doc(blocks: unknown[]): unknown {
  return { v: 1, blocks };
}
function p(...s: unknown[]): unknown {
  return { k: 'p', s };
}

describe('cleanRichText', () => {
  it('保留組合 emoji（ZWJ、變體選擇器）與國旗、全形字', () => {
    expect(cleanRichText(`${FAMILY} ${HEART} \u{1F1F9}\u{1F1FC} ＡＢＣ，`)).toBe(`${FAMILY} ${HEART} \u{1F1F9}\u{1F1FC} ＡＢＣ，`);
  });
  it('拿掉雙向控制、零寬空白、BOM、換行與 tab，連續空白壓成一個', () => {
    expect(cleanRichText(`a${RLO}b${ZWSP}c${BOM}d\n\te  f`)).toBe('abcd e f');
  });
  it('U+2028、U+2029 與換行一樣變半形空白', () => {
    expect(cleanRichText('a\u2028b\u2029c')).toBe('a b c');
  });
  it('非字串回 null', () => {
    expect(cleanRichText(1)).toBeNull();
    expect(cleanRichText(null)).toBeNull();
  });
});

describe('checkRichUrl', () => {
  it.each([
    'http://example.com',
    'javascript:alert(1)',
    'data:text/html,hi',
    'https://user:pw@example.com',
    'https://example.com:8443/a',
    'https://127.0.0.1/a',
    'https://0x7f.1/a',
    'https://2130706433/a',
    'https://[::1]/a',
    'https://localhost/a',
    'https://a.localhost/a',
    'https://nas.local/a',
    'https://svc.internal/a',
    'https://router.home.arpa/',
    'https://intranet/a',
    'https://example.123/a',
    'https://exa mple.com',
    '',
    `https://example.com/${'a'.repeat(RICH_LIMITS.urlChars)}`,
  ])('拒絕 %s', (url) => {
    expect(checkRichUrl(url)).toBeNull();
  });
  it('接受一般 https 網址並回正規化結果', () => {
    expect(checkRichUrl('https://Maps.Google.com/?q=示範')).toBe('https://maps.google.com/?q=%E7%A4%BA%E7%AF%84');
    expect(checkRichUrl('https://i.imgur.com/AbC.jpeg')).toBe('https://i.imgur.com/AbC.jpeg');
    expect(checkRichUrl('https://例子.台灣/')).not.toBeNull();
  });
});

describe('spanKind', () => {
  it('只有一種識別鍵才算數', () => {
    expect(spanKind({ t: 'a' })).toBe('text');
    expect(spanKind({ club: 'x', name: 'y' })).toBe('club');
    expect(spanKind({ img: 'https://a.com/x.png' })).toBe('image');
    expect(spanKind({ t: 'a', img: 'x' })).toBeNull();
    expect(spanKind({})).toBeNull();
    expect(spanKind([])).toBeNull();
  });
});

describe('checkRichDoc（嚴格）', () => {
  it('合格文件回清理後內容與字數', () => {
    const r = checkRichDoc(doc([
      { k: 'h', s: [{ t: `報到${ZWSP}` }] },
      { k: 'li', s: [{ t: '開賽前 ' }, { t: '30 分鐘', b: 1, c: 'red' }, { t: '地圖', href: 'https://maps.google.com/' }] },
      p({ t: '由 ' }, { club: 'tm_1', name: ' 藍鯨 ' }, { t: ' 主辦', i: 1, sz: 's', bg: 'orange' }),
      p({ img: 'https://i.imgur.com/x.jpeg' }),
    ]));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.doc.blocks[0]).toEqual({ k: 'h', s: [{ t: '報到' }] });
    expect(r.doc.blocks[2]?.s[1]).toEqual({ club: 'tm_1', name: '藍鯨' });
    expect(r.chars).toBe(codePoints('報到開賽前 30 分鐘地圖由  主辦'));
  });

  it.each([
    ['非物件', 'x', ''],
    ['多鍵', { v: 1, blocks: [p({ t: 'a' })], x: 1 }, ''],
    ['版本不對', { v: 2, blocks: [p({ t: 'a' })] }, ''],
    ['空文件', doc([]), 'blocks'],
    ['區塊種類', doc([{ k: 'h1', s: [{ t: 'a' }] }]), 'blocks.0'],
    ['區塊多鍵', doc([{ k: 'p', s: [{ t: 'a' }], style: 'x' }]), 'blocks.0'],
    ['空區塊', doc([{ k: 'p', s: [] }]), 'blocks.0.s'],
    ['b 不是 1', doc([p({ t: 'a', b: true })]), 'blocks.0.s.0.b'],
    ['色碼', doc([p({ t: 'a', c: '#ff0000' })]), 'blocks.0.s.0.c'],
    ['字級', doc([p({ t: 'a', sz: 'xl' })]), 'blocks.0.s.0.sz'],
    ['未知鍵 style', doc([p({ t: 'a', style: 'color:red' })]), 'blocks.0.s.0'],
    ['空白文字', doc([p({ t: '   ' })]), 'blocks.0.s.0.t'],
    ['連結 http', doc([p({ t: 'a', href: 'http://a.com' })]), 'blocks.0.s.0.href'],
    ['圖片不在獨立段', doc([p({ t: 'a' }, { img: 'https://a.com/x.png' })]), 'blocks.0.s.1'],
    ['圖片在清單', doc([{ k: 'li', s: [{ img: 'https://a.com/x.png' }] }]), 'blocks.0.s.0'],
    ['俱樂部 id', doc([p({ club: '../x', name: 'a' })]), 'blocks.0.s.0.club'],
    ['兩種識別鍵', doc([p({ t: 'a', club: 'x' })]), 'blocks.0.s.0'],
  ])('%s → 不合格', (_name, raw, field) => {
    const r = checkRichDoc(raw);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issue.field).toBe(field);
  });

  it('單段超過 2,000 字、全文超過 5,000 字', () => {
    const r1 = checkRichDoc(doc([p({ t: 'a'.repeat(RICH_LIMITS.spanChars + 1) })]));
    expect(r1.ok ? null : r1.issue.reason).toBe('FIELD_LENGTH');
    const big = Array.from({ length: 3 }, () => p({ t: 'a'.repeat(2000) }));
    const r2 = checkRichDoc(doc(big));
    expect(r2.ok ? null : r2.issue).toEqual({ field: 'blocks', reason: 'FIELD_LENGTH' });
  });

  it('區塊、Span、連結、圖片、俱樂部數量上限', () => {
    const many = (n: number, f: (i: number) => unknown) => Array.from({ length: n }, (_, i) => f(i));
    expect(checkRichDoc(doc(many(RICH_LIMITS.blocks + 1, () => p({ t: 'a' })))).ok).toBe(false);
    expect(checkRichDoc(doc([{ k: 'p', s: many(RICH_LIMITS.spansPerBlock + 1, () => ({ t: 'a' })) }])).ok).toBe(false);
    const links = checkRichDoc(doc([{ k: 'p', s: many(RICH_LIMITS.links + 1, () => ({ t: 'a', href: 'https://a.com/' })) }]));
    expect(links.ok ? null : links.issue).toEqual({ field: 'blocks', reason: 'TOO_MANY', kind: 'links' });
    const imgs = checkRichDoc(doc(many(RICH_LIMITS.images + 1, () => p({ img: 'https://a.com/x.png' }))));
    expect(imgs.ok ? null : imgs.issue.kind).toBe('images');
    const clubs = checkRichDoc(doc([{ k: 'p', s: many(RICH_LIMITS.clubs + 1, (i) => ({ club: `c${i}`, name: 'x' })) }]));
    expect(clubs.ok ? null : clubs.issue.kind).toBe('clubs');
  });
});

describe('審查修正：文字清理', () => {
  it('全形空白保留；NBSP 變半形空白；連續半形空白壓成一個', () => {
    expect(cleanRichText('甲\u3000乙')).toBe('甲\u3000乙');
    expect(cleanRichText('a\u00a0\u00a0 b')).toBe('a b');
  });

  it('落單的代理字元拿掉，成對的 emoji 保留', () => {
    expect(cleanRichText('a\ud800b😀')).toBe('ab😀');
  });

  it('清兩次結果一樣（先拿掉不可見字元再 NFC）', () => {
    const once = cleanRichText('e\u200b\u0301');
    expect(once).toBe('\u00e9');
    expect(cleanRichText(once)).toBe(once);
  });
});

describe('審查修正：上限邊界', () => {
  it('剛好 5,000 字（3 段各 ≤2,000）合格', () => {
    const doc = { v: 1, blocks: [{ k: 'p', s: [{ t: 'a'.repeat(2000) }] }, { k: 'p', s: [{ t: 'b'.repeat(2000) }] }, { k: 'p', s: [{ t: 'c'.repeat(1000) }] }] };
    const r = checkRichDoc(doc);
    expect(r.ok && r.chars).toBe(RICH_LIMITS.totalChars);
  });

  it('JSON 超過 64 KB 拒絕（字數未超過，但格式欄位很多）', () => {
    const blocks = Array.from({ length: 200 }, () => ({ k: 'li', s: Array.from({ length: 12 }, () => ({ t: '字', b: 1, i: 1, sz: 'l', c: 'red', bg: 'orange', href: `https://example.com/${'p'.repeat(20)}` })) }));
    const r = checkRichDoc({ v: 1, blocks });
    // 連結數先超過也會拒絕；這裡確認至少不是合格
    expect(r.ok).toBe(false);
    const plain = Array.from({ length: 200 }, () => ({ k: 'li', s: Array.from({ length: 25 }, () => ({ t: '字', b: 1, i: 1, sz: 'l', c: 'muted', bg: 'orange' })) }));
    const r2 = checkRichDoc({ v: 1, blocks: plain });
    expect(r2).toEqual({ ok: false, issue: { field: '', reason: 'FIELD_LENGTH' } });
  });
});
