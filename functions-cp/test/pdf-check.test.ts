/**
 * 卡 RR-B2：PDF 純函式檢查（vitest，無模擬器）
 */
import { describe, expect, it } from 'vitest';
import { cleanPdfName, pdfHasKeyword, pdfHeadOk, pdfTailOk } from '../src/cp/pdf-check.js';

async function* gen(chunks: Buffer[]): AsyncIterable<Buffer> {
  for (const c of chunks) yield c;
}

describe('pdfHeadOk', () => {
  it('%PDF-1.7 開頭為真', () => {
    expect(pdfHeadOk(Buffer.from('%PDF-1.7', 'latin1'))).toBe(true);
  });
  it('%PDX- 開頭為假', () => {
    expect(pdfHeadOk(Buffer.from('%PDX-', 'latin1'))).toBe(false);
  });
  it('少於 5 bytes 為假', () => {
    expect(pdfHeadOk(Buffer.from('%PDF', 'latin1'))).toBe(false);
  });
});

describe('pdfTailOk', () => {
  it('含 %%EOF 為真', () => {
    expect(pdfTailOk(Buffer.from('%%EOF\n', 'latin1'))).toBe(true);
  });
  it('不含為假', () => {
    expect(pdfTailOk(Buffer.from('hello', 'latin1'))).toBe(false);
  });
});

describe('pdfHasKeyword', () => {
  it('沒有關鍵字回 false', async () => {
    expect(await pdfHasKeyword(gen([Buffer.from('hello world', 'latin1')]))).toBe(false);
  });
  for (const kw of ['/JavaScript', '/JS', '/Launch', '/EmbeddedFile', '/OpenAction']) {
    it(`含 ${kw} 回 true`, async () => {
      expect(await pdfHasKeyword(gen([Buffer.from(`x${kw}y`, 'latin1')]))).toBe(true);
    });
  }
  it('/Launch 跨兩塊', async () => {
    expect(await pdfHasKeyword(gen([
      Buffer.from('x.../La', 'latin1'),
      Buffer.from('unch...y', 'latin1')
    ]))).toBe(true);
  });
  it('/EmbeddedFile 跨兩塊', async () => {
    expect(await pdfHasKeyword(gen([
      Buffer.from('x/Embedded', 'latin1'),
      Buffer.from('Filey', 'latin1')
    ]))).toBe(true);
  });
});

describe('cleanPdfName', () => {
  it('補 .pdf', () => {
    expect(cleanPdfName('規則')).toBe('規則.pdf');
  });
  it('.PDF 大寫保留原樣', () => {
    expect(cleanPdfName('a.PDF')).toBe('a.PDF');
  });
  it('全空白回 null', () => {
    expect(cleanPdfName('  ')).toBe(null);
  });
  it('81 碼位回 null', () => {
    expect(cleanPdfName('a'.repeat(81))).toBe(null);
  });
  it('含換行變空白', () => {
    expect(cleanPdfName('a\nb')).toBe('a b.pdf');
  });
  it('非字串回 null', () => {
    expect(cleanPdfName(42)).toBe(null);
  });
});
