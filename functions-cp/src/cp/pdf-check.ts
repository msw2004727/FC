/**
 * PDF 附件檢查。關鍵字掃描是多一層檢查，壓縮物件流裡的內容可能抓不到，不保證檔案安全。
 */
import { cleanRichText, codePoints } from './rich-text.js';

export const PDF_MAX_BYTES = 10 * 1024 * 1024;
export const PDF_KEYWORDS: readonly string[] = ['/JavaScript', '/JS', '/Launch', '/EmbeddedFile', '/OpenAction'];

export function pdfHeadOk(head: Buffer): boolean {
  return head.length >= 5 && head.slice(0, 5).toString('latin1') === '%PDF-';
}

export function pdfTailOk(tail: Buffer): boolean {
  return tail.indexOf(Buffer.from('%%EOF', 'latin1')) !== -1;
}

export async function pdfHasKeyword(chunks: AsyncIterable<Buffer>): Promise<boolean> {
  const keywords = PDF_KEYWORDS.map((k) => Buffer.from(k, 'latin1'));
  let last: Buffer = Buffer.alloc(0);
  for await (const chunk of chunks) {
    if (chunk.length === 0) continue;
    const combined = last.length > 0 ? Buffer.concat([last, chunk]) : chunk;
    for (const kw of keywords) {
      if (combined.indexOf(kw) !== -1) return true;
    }
    // 尾巴取自合併後的內容：塊很小時，關鍵字可能跨三塊以上。
    last = combined.subarray(Math.max(0, combined.length - 16));
  }
  return false;
}

export function cleanPdfName(raw: unknown): string | null {
  const cleaned = cleanRichText(raw);
  if (cleaned === null) return null;
  let name = cleaned.trim();
  if (name.length === 0) return null;
  if (codePoints(name) > 80) return null;
  if (!/\.pdf$/i.test(name)) {
    name = name + '.pdf';
    if (codePoints(name) > 80) return null;
  }
  return name;
}
