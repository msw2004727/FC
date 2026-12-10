// 與 FC-B src/ui/rich-text/model.ts 同一套規則；改一邊另一邊要一起改。
// 富文字共用格式 v1（全站共用元件；賽事補充規則是第一個使用者，顧問 §3.1567）。
// 存成受限 JSON、不存 HTML；顯示一律由 RichTextView 組成 Preact 元素，不用 innerHTML。
// 伺服器（functions-cp）用同一套規則嚴格驗證；本檔的 checkRichDoc 給編輯器送出前先擋。
// viewRichDoc 顯示端不需要，後端不實作。

export type RichColor = 'red' | 'orange' | 'green' | 'blue' | 'muted';
export interface RichTextSpan {
  t: string;
  b?: 1;
  i?: 1;
  sz?: 's' | 'l';
  c?: RichColor;
  bg?: RichColor;
  href?: string;
}
export interface RichClubSpan {
  club: string;
  name: string;
}
export interface RichImageSpan {
  img: string;
}
export type RichSpan = RichTextSpan | RichClubSpan | RichImageSpan;
export type RichBlockKind = 'h' | 'p' | 'li';
export interface RichBlock {
  k: RichBlockKind;
  s: RichSpan[];
}
export interface RichDoc {
  v: 1;
  blocks: RichBlock[];
}
/** PDF 附件清單項（檔案本身由呼叫端的服務存放；這裡只管顯示）。 */
export interface RichFile {
  id: string;
  name: string;
  size: number;
  at: number;
}

export const RICH_COLORS: readonly RichColor[] = Object.freeze(['red', 'orange', 'green', 'blue', 'muted']);
export const RICH_LIMITS = Object.freeze({
  blocks: 200,
  spansPerBlock: 100,
  spanChars: 2000,
  totalChars: 5000,
  links: 30,
  images: 10,
  clubs: 20,
  urlChars: 500,
  clubNameChars: 60,
  jsonBytes: 64 * 1024,
});
/** 與 functions-cp TEAM_ID_RE 相同。 */
export const RICH_CLUB_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const BLOCK_KINDS: readonly string[] = ['h', 'p', 'li'];
const TEXT_KEYS: readonly string[] = ['t', 'b', 'i', 'sz', 'c', 'bg', 'href'];

// 不可見與雙向控制字元。刻意不含 U+200D（ZWJ）與 U+FE00～U+FE0F（變體選擇器）：組合 emoji 要靠它們。
// 換行、tab 等控制字元也一併拿掉（換行由區塊表示）。
const INVISIBLE_RE = /[\u0000-\u001f\u007f-\u009f\u200b\u200c\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\u00ad\u061c\u180e\ufeff\u115f\u1160\u3164\uffa0\u2800]/g;

/** 碼位長度（與伺服器相同口徑）。 */
export function codePoints(text: string): number {
  let n = 0;
  for (const _ of text) n += 1;
  return n;
}

/**
 * 清理一段文字（伺服器用同一套）：換行、tab、NBSP 變半形空白 → 拿掉不可見字元與落單的代理字元 → NFC（不用 NFKC，保留全形字）
 * → 連續半形空白壓成一個。全形空白 U+3000 保留。先拿掉不可見字元再 NFC，同一段文字清兩次結果才會一樣。非字串回 null。
 */
export function cleanRichText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  // 換行、tab 先變空白再拿掉其他控制字元，避免前後兩個字黏在一起；contenteditable 連打空白會產生 NBSP（\xa0）。
  return value.replace(/[\t\n\v\f\r\xa0\u2028\u2029]/g, ' ').replace(INVISIBLE_RE, '').replace(/\p{Cs}/gu, '').normalize('NFC').replace(/ {2,}/g, ' ');
}

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

/**
 * 連結與圖片共用的網址檢查（顧問 §3.1567 S4）：只收 https、無帳密、無 port，
 * 拒絕 IP 位址與 localhost 類主機名。合格回正規化後的網址，不合格回 null。
 */
export function checkRichUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > RICH_LIMITS.urlChars) return null;
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '') return null;
  const host = url.hostname.toLowerCase();
  // WHATWG URL 會把 0x7f.1、2130706433 這類寫法正規化成點分十進位，所以判這一種就夠。
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.startsWith('[')) return null;
  if (host === 'localhost' || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) return null;
  const labels = host.split('.');
  const tld = labels[labels.length - 1] ?? '';
  if (labels.length < 2 || !/^[a-z]{2,}$|^xn--[a-z0-9-]+$/.test(tld)) return null;
  if (url.href.length > RICH_LIMITS.urlChars) return null;
  return url.href;
}

export type RichSpanKind = 'text' | 'club' | 'image';

/** 依鍵判斷 Span 種類；同時像兩種或都不像回 null。 */
export function spanKind(span: unknown): RichSpanKind | null {
  if (!span || typeof span !== 'object' || Array.isArray(span)) return null;
  const has = (k: string) => Object.prototype.hasOwnProperty.call(span, k);
  const kinds = [has('t') ? 'text' : null, has('club') ? 'club' : null, has('img') ? 'image' : null].filter(Boolean);
  return kinds.length === 1 ? (kinds[0] as RichSpanKind) : null;
}

function onlyKeys(obj: object, keys: readonly string[]): boolean {
  return Object.keys(obj).every((k) => keys.includes(k));
}

function isColor(v: unknown): v is RichColor {
  return typeof v === 'string' && (RICH_COLORS as readonly string[]).includes(v);
}

export interface RichIssue {
  /** 不合格的位置，例 blocks.3.s.0.href。 */
  field: string;
  reason: 'RICH_INVALID' | 'FIELD_LENGTH' | 'URL_NOT_ALLOWED' | 'TOO_MANY';
  kind?: 'links' | 'images' | 'clubs';
}

interface Counter {
  chars: number;
  links: number;
  images: number;
  clubs: number;
}

/** 單一 Span：合格回清理後的新物件，不合格回 issue。 */
function checkSpan(raw: unknown, path: string, blockKind: RichBlockKind, blockSize: number, n: Counter): RichSpan | RichIssue {
  const kind = spanKind(raw);
  if (!kind) return { field: path, reason: 'RICH_INVALID' };
  const span = raw as Record<string, unknown>;
  if (kind === 'club') {
    if (!onlyKeys(span, ['club', 'name']) || typeof span.club !== 'string' || !RICH_CLUB_ID_RE.test(span.club)) {
      return { field: `${path}.club`, reason: 'RICH_INVALID' };
    }
    const name = cleanRichText(span.name)?.trim() ?? '';
    const len = codePoints(name);
    if (len < 1 || len > RICH_LIMITS.clubNameChars) return { field: `${path}.name`, reason: 'FIELD_LENGTH' };
    n.clubs += 1;
    return { club: span.club, name };
  }
  if (kind === 'image') {
    if (!onlyKeys(span, ['img'])) return { field: path, reason: 'RICH_INVALID' };
    if (blockKind !== 'p' || blockSize !== 1) return { field: path, reason: 'RICH_INVALID' };
    const img = checkRichUrl(span.img);
    if (!img) return { field: `${path}.img`, reason: 'URL_NOT_ALLOWED' };
    n.images += 1;
    return { img };
  }
  if (!onlyKeys(span, TEXT_KEYS)) return { field: path, reason: 'RICH_INVALID' };
  const t = cleanRichText(span.t);
  if (t == null) return { field: `${path}.t`, reason: 'RICH_INVALID' };
  const len = codePoints(t);
  if (len < 1 || len > RICH_LIMITS.spanChars || t.trim() === '') return { field: `${path}.t`, reason: 'FIELD_LENGTH' };
  const out: RichTextSpan = { t };
  if (span.b !== undefined) { if (span.b !== 1) return { field: `${path}.b`, reason: 'RICH_INVALID' }; out.b = 1; }
  if (span.i !== undefined) { if (span.i !== 1) return { field: `${path}.i`, reason: 'RICH_INVALID' }; out.i = 1; }
  if (span.sz !== undefined) { if (span.sz !== 's' && span.sz !== 'l') return { field: `${path}.sz`, reason: 'RICH_INVALID' }; out.sz = span.sz; }
  if (span.c !== undefined) { if (!isColor(span.c)) return { field: `${path}.c`, reason: 'RICH_INVALID' }; out.c = span.c; }
  if (span.bg !== undefined) { if (!isColor(span.bg)) return { field: `${path}.bg`, reason: 'RICH_INVALID' }; out.bg = span.bg; }
  if (span.href !== undefined) {
    const href = checkRichUrl(span.href);
    if (!href) return { field: `${path}.href`, reason: 'URL_NOT_ALLOWED' };
    out.href = href;
    n.links += 1;
  }
  n.chars += len;
  return out;
}

function isIssue(v: RichSpan | RichIssue): v is RichIssue {
  return 'reason' in v;
}

function countIssue(n: Counter): RichIssue | null {
  if (n.chars > RICH_LIMITS.totalChars) return { field: 'blocks', reason: 'FIELD_LENGTH' };
  if (n.links > RICH_LIMITS.links) return { field: 'blocks', reason: 'TOO_MANY', kind: 'links' };
  if (n.images > RICH_LIMITS.images) return { field: 'blocks', reason: 'TOO_MANY', kind: 'images' };
  if (n.clubs > RICH_LIMITS.clubs) return { field: 'blocks', reason: 'TOO_MANY', kind: 'clubs' };
  return null;
}

export type RichCheck = { ok: true; doc: RichDoc; chars: number } | { ok: false; issue: RichIssue };

/** 嚴格驗證（與伺服器同一套）：任一處不合格就回第一個 issue。合格回清理後的文件。 */
export function checkRichDoc(raw: unknown): RichCheck {
  const bad = (issue: RichIssue): RichCheck => ({ ok: false, issue });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return bad({ field: '', reason: 'RICH_INVALID' });
  const doc = raw as Record<string, unknown>;
  if (!onlyKeys(doc, ['v', 'blocks']) || doc.v !== 1 || !Array.isArray(doc.blocks)) return bad({ field: '', reason: 'RICH_INVALID' });
  if (doc.blocks.length < 1 || doc.blocks.length > RICH_LIMITS.blocks) return bad({ field: 'blocks', reason: 'FIELD_LENGTH' });
  const n: Counter = { chars: 0, links: 0, images: 0, clubs: 0 };
  const blocks: RichBlock[] = [];
  for (let bi = 0; bi < doc.blocks.length; bi += 1) {
    const path = `blocks.${bi}`;
    const block = doc.blocks[bi] as unknown;
    if (!block || typeof block !== 'object' || Array.isArray(block)) return bad({ field: path, reason: 'RICH_INVALID' });
    const b = block as Record<string, unknown>;
    if (!onlyKeys(b, ['k', 's']) || typeof b.k !== 'string' || !BLOCK_KINDS.includes(b.k) || !Array.isArray(b.s)) {
      return bad({ field: path, reason: 'RICH_INVALID' });
    }
    if (b.s.length < 1 || b.s.length > RICH_LIMITS.spansPerBlock) return bad({ field: `${path}.s`, reason: 'FIELD_LENGTH' });
    const k = b.k as RichBlockKind;
    const spans: RichSpan[] = [];
    for (let si = 0; si < b.s.length; si += 1) {
      const out = checkSpan(b.s[si], `${path}.s.${si}`, k, b.s.length, n);
      if (isIssue(out)) return bad(out);
      spans.push(out);
      // 數量一超過就停，不必把整份清完才拒絕
      const early = countIssue(n);
      if (early) return bad(early);
    }
    blocks.push({ k, s: spans });
  }
  const over = countIssue(n);
  if (over) return bad(over);
  const clean: RichDoc = { v: 1, blocks };
  if (new TextEncoder().encode(JSON.stringify(clean)).length > RICH_LIMITS.jsonBytes) return bad({ field: '', reason: 'FIELD_LENGTH' });
  return { ok: true, doc: clean, chars: n.chars };
}
