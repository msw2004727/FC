/**
 * 場次直播連結的平台登記表（站長 12-09）。前端 FC-B `features/competitions/live-link/platforms.ts` 有同內容的一份，
 * 加平台＝兩邊各加一筆，並在兩邊的對照測試補上同一組網址。
 *
 * 場次的精華清單（hl，只收 YouTube）共用同一套解析。
 *
 * 安全：只收 https、無帳密、無埠號、網域完全相符（不收任意子網域）；
 * 寫進資料庫的只有 { p: 平台鍵, id: 解析出的 ID, n?: 名稱 }（精華沒有 p），不存原始網址。
 * 前端用固定樣板把 ID 組回播放網址，主辦貼的字串不會進 iframe 或連結。
 */
import { bad } from './errors.js';
import { findBannedWord, optionalLine } from './text.js';
import { onlyKeys } from './validate.js';

export type LivePlatformKey = 'youtube' | 'discord' | 'xbotgo';
export interface LiveLink { p: LivePlatformKey; id: string; n?: string }
export interface Highlight { id: string; n?: string }

interface LivePlatform {
  key: LivePlatformKey;
  hosts: readonly string[];
  parse: (u: URL) => string | null;
  idOk: (id: string) => boolean;
}

const YT_ID = /^[A-Za-z0-9_-]{11}$/;
const DISCORD_CODE = /^[A-Za-z0-9-]{2,32}$/;
// XbotGo 短網址 s.xbotgo.com/j/<code>（站長 12-13）：範例 6 碼英數、分大小寫；放寬 4～16 碼。
// cloud.xbotgo.net 長網址帶 userId 等參數，不收。
const XBOTGO_CODE = /^[A-Za-z0-9]{4,16}$/;

function segs(u: URL): string[] {
  return u.pathname.split('/').filter(Boolean);
}

export const LIVE_PLATFORMS: readonly LivePlatform[] = Object.freeze([
  {
    key: 'youtube',
    hosts: ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'],
    parse: (u: URL) => {
      const seg = segs(u);
      if (u.hostname === 'youtu.be') return seg.length === 1 ? seg[0]! : null;
      if (seg.length === 1 && seg[0] === 'watch') return u.searchParams.get('v');
      if (seg.length === 2 && ['live', 'shorts', 'embed'].includes(seg[0]!)) return seg[1]!;
      return null;
    },
    idOk: (id: string) => YT_ID.test(id)
  },
  {
    key: 'discord',
    hosts: ['discord.gg', 'discord.com', 'www.discord.com'],
    parse: (u: URL) => {
      const seg = segs(u);
      if (u.hostname === 'discord.gg') return seg.length === 1 ? seg[0]! : null;
      return seg.length === 2 && seg[0] === 'invite' ? seg[1]! : null;
    },
    idOk: (id: string) => DISCORD_CODE.test(id)
  },
  {
    key: 'xbotgo',
    hosts: ['s.xbotgo.com'],
    parse: (u: URL) => {
      const seg = segs(u);
      return seg.length === 2 && seg[0] === 'j' ? seg[1]! : null;
    },
    idOk: (id: string) => XBOTGO_CODE.test(id)
  }
]);

export const LIVE_LINKS_MAX = 10;
export const HIGHLIGHTS_MAX = 12;
export const LIVE_URL_MAX = 300;
/** 觀眾直播：每場最多幾筆。 */
export const FAN_LIVE_MAX = 20;
export const LINK_NAME_MAX = 20;
/** 沒帶 expected 的舊前端畫面最多放 3 筆（每平台一筆、沒有名稱）。 */
const PLAIN_LINKS_MAX = 3;

function platformOf(key: unknown): LivePlatform | null {
  return LIVE_PLATFORMS.find(p => p.key === key) ?? null;
}

/** 主辦貼的網址 → 已驗證連結；不合格回 null。 */
export function parseLiveUrl(raw: unknown): LiveLink | null {
  if (typeof raw !== 'string' || raw.length > LIVE_URL_MAX * 2) return null;
  const s = raw.normalize('NFKC').trim();
  if (!s || s.length > LIVE_URL_MAX) return null;
  let u: URL;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  const host = u.hostname.toLowerCase();
  const plat = LIVE_PLATFORMS.find(p => p.hosts.includes(host));
  if (!plat) return null;
  const id = plat.parse(u);
  return id && plat.idOk(id) ? { p: plat.key, id } : null;
}

/** 選填名稱：單行清理、最多 20 字、過禁用詞；空字串＝沒有名稱。 */
function linkNameOf(raw: unknown, field: string, bannedWords: readonly string[]): string | null {
  const n = optionalLine(raw, field, LINK_NAME_MAX);
  if (n && findBannedWord(n, bannedWords)) throw bad('BANNED_WORD', { field });
  return n;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * setMatchLive 的 links：0～10 筆，每筆是網址字串（舊前端）或 { url, name? }。
 * 平台可重複，同平台同 ID 不可重複。空陣列＝清除。
 */
export function liveLinksInput(v: unknown, bannedWords: readonly string[]): LiveLink[] {
  if (!Array.isArray(v) || v.length > LIVE_LINKS_MAX) {
    throw bad('FIELD_RANGE', { field: 'links', min: 0, max: LIVE_LINKS_MAX });
  }
  const out: LiveLink[] = [];
  v.forEach((raw, i) => {
    const entry: Record<string, unknown> = isRecord(raw) ? raw : { url: raw };
    onlyKeys(entry, ['url', 'name']);
    const link = parseLiveUrl(entry.url);
    if (!link) throw bad('LIVE_LINK_NOT_ALLOWED', { field: `links.${i}` });
    const n = linkNameOf(entry.name, `links.${i}.name`, bannedWords);
    if (out.some(x => x.p === link.p && x.id === link.id)) throw bad('LIVE_LINK_DUP', { field: `links.${i}` });
    out.push(n ? { ...link, n } : link);
  });
  return out;
}

/** setMatchHighlights 的 items：0～12 筆 { url, name? }，只收 YouTube。空陣列＝清除。 */
export function highlightsInput(v: unknown, bannedWords: readonly string[]): Highlight[] {
  if (!Array.isArray(v) || v.length > HIGHLIGHTS_MAX) {
    throw bad('FIELD_RANGE', { field: 'items', min: 0, max: HIGHLIGHTS_MAX });
  }
  const out: Highlight[] = [];
  v.forEach((raw, i) => {
    if (!isRecord(raw)) throw bad('FIELD_TYPE', { field: `items.${i}` });
    onlyKeys(raw, ['url', 'name']);
    const link = parseLiveUrl(raw.url);
    if (link?.p !== 'youtube') throw bad('LIVE_LINK_NOT_ALLOWED', { field: `items.${i}` });
    const n = linkNameOf(raw.name, `items.${i}.name`, bannedWords);
    if (out.some(x => x.id === link.id)) throw bad('LIVE_LINK_DUP', { field: `items.${i}` });
    out.push(n ? { id: link.id, n } : { id: link.id });
  });
  return out;
}

/** 文件上的名稱：非空且不超過上限才帶。 */
function storedName(raw: unknown): { n?: string } {
  return typeof raw === 'string' && raw !== '' && [...raw].length <= LINK_NAME_MAX ? { n: raw } : {};
}

/** 讀取端（摘要、expected 比對）：文件來的值再驗一次，不合格的丟掉。 */
export function storedLiveLinks(raw: unknown): LiveLink[] {
  if (!Array.isArray(raw)) return [];
  const out: LiveLink[] = [];
  for (const x of raw.slice(0, LIVE_LINKS_MAX)) {
    if (!x || typeof x !== 'object') continue;
    const { p, id, n } = x as { p?: unknown; id?: unknown; n?: unknown };
    const plat = platformOf(p);
    if (plat && typeof id === 'string' && plat.idOk(id) && !out.some(o => o.p === plat.key && o.id === id)) {
      out.push({ p: plat.key, id, ...storedName(n) });
    }
  }
  return out;
}

export function storedHighlights(raw: unknown): Highlight[] {
  if (!Array.isArray(raw)) return [];
  const out: Highlight[] = [];
  for (const x of raw.slice(0, HIGHLIGHTS_MAX)) {
    if (!x || typeof x !== 'object') continue;
    const { id, n } = x as { id?: unknown; n?: unknown };
    if (typeof id === 'string' && YT_ID.test(id) && !out.some(o => o.id === id)) out.push({ id, ...storedName(n) });
  }
  return out;
}

/** 場次文件上的觀眾直播數量（matches/{mt}.fan）；不合格當 0。 */
export function storedFanCount(raw: unknown): number {
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 && raw <= FAN_LIVE_MAX ? raw : 0;
}

/** 前端讀到時的清單（expected）是否和現值逐筆、依序相同。 */
export function sameAsExpected(expected: unknown, current: ReadonlyArray<{ p?: string; id: string; n?: string }>): boolean {
  if (!Array.isArray(expected)) throw bad('FIELD_TYPE', { field: 'expected' });
  return expected.length === current.length && current.every((c, i) => {
    const e: unknown = expected[i];
    return isRecord(e) && e.p === c.p && e.id === c.id && (e.n ?? '') === (c.n ?? '');
  });
}

/** 現值是舊前端畫面放不下的形狀：超過 3 筆、平台重複或帶名稱。 */
export function needsExpected(current: readonly LiveLink[]): boolean {
  return current.length > PLAIN_LINKS_MAX
    || new Set(current.map(x => x.p)).size < current.length
    || current.some(x => x.n !== undefined);
}
