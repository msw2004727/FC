/**
 * 場次直播連結的平台登記表（站長 12-09）。前端 FC-B `features/competitions/live-link/platforms.ts` 有同內容的一份，
 * 加平台＝兩邊各加一筆，並在兩邊的對照測試補上同一組網址。
 *
 * 安全：只收 https、無帳密、無埠號、網域完全相符（不收任意子網域）；
 * 寫進資料庫的只有 { p: 平台鍵, id: 解析出的 ID }，不存原始網址。
 * 前端用固定樣板把 ID 組回播放網址，主辦貼的字串不會進 iframe 或連結。
 */
import { bad } from './errors.js';

export type LivePlatformKey = 'youtube' | 'discord' | 'xbotgo';
export interface LiveLink { p: LivePlatformKey; id: string }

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

export const LIVE_LINKS_MAX = LIVE_PLATFORMS.length;
export const LIVE_URL_MAX = 300;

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

/** setMatchLive 的 links：字串陣列，0～平台數筆，每個平台最多一筆。空陣列＝清除。 */
export function liveLinksInput(v: unknown): LiveLink[] {
  if (!Array.isArray(v) || v.length > LIVE_LINKS_MAX) {
    throw bad('FIELD_RANGE', { field: 'links', min: 0, max: LIVE_LINKS_MAX });
  }
  const out: LiveLink[] = [];
  v.forEach((raw, i) => {
    const link = parseLiveUrl(raw);
    if (!link) throw bad('LIVE_LINK_NOT_ALLOWED', { field: `links.${i}` });
    if (out.some(x => x.p === link.p)) throw bad('LIVE_LINK_DUP', { field: `links.${i}` });
    out.push(link);
  });
  return out;
}

/** 讀取端（摘要）：文件來的值再驗一次，不合格的丟掉。 */
export function storedLiveLinks(raw: unknown): LiveLink[] {
  if (!Array.isArray(raw)) return [];
  const out: LiveLink[] = [];
  for (const x of raw.slice(0, LIVE_LINKS_MAX)) {
    if (!x || typeof x !== 'object') continue;
    const { p, id } = x as { p?: unknown; id?: unknown };
    const plat = platformOf(p);
    if (plat && typeof id === 'string' && plat.idOk(id) && !out.some(o => o.p === plat.key)) out.push({ p: plat.key, id });
  }
  return out;
}
