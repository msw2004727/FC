/**
 * 俱樂部賽事數據的純函式（計畫書 v2.1 §3、§4；顧問 §3.1365）。不讀寫資料庫，單元測試直接呼叫。
 *
 * - computeContribution：由一場賽事的來源（賽事根、報隊、積分榜、射手榜、場次、私密名單）整段算出
 *   「這個俱樂部在這場賽事的貢獻」。賽事不計（不存在、刪除中、草稿／取消、下架、內部、友誼賽、上線前已結束）
 *   或沒有核准報隊 → null。
 * - applyContribution：正本（asia-main cpClubAgg）扣舊貢獻、加新貢獻。賽事層級資料（卡片）整份替換，成員數字用差值。
 * - buildProjection：正本 → 主庫兩份投影（俱樂部層級公開、成員只給登入者）；成員只收目前成員。
 * - 觸發器用的「欄位有沒有變」比對（0 讀判斷）。
 */
import { createHash } from 'node:crypto';
import {
  ACTIVE_LIST_MAX,
  CLUB_STATS_SINCE_MS,
  CLUB_SUM_CODES,
  COMPS_LIST_MAX,
  COMP_NAME_MAX,
  MEMBER_CODES,
  PROJECTION_SCHEMA
} from './club-stats-registry.js';
import { sportTagOf } from './validate.js';

export type Counts = Record<string, number>;

// ── 來源形狀（只取用得到的欄位；全部不信，逐欄檢查）────────────────────────
export interface CompSource {
  name?: unknown;
  status?: unknown;
  hidden?: unknown;
  visibility?: unknown;
  category?: unknown;
  sportTag?: unknown;
  endedAt?: unknown;
  deletingAt?: unknown;
  firstMatchAt?: unknown;
}
export interface EntrySource { enId: string; dvId?: unknown; status?: unknown; teamId?: unknown }
export interface StandingSource { divisionId?: unknown; rows?: unknown }
export interface StatsSource { m?: unknown; stalledAt?: unknown; stalledMt?: unknown }
export interface MatchSource {
  matchId: string;
  status?: unknown;
  home?: unknown;
  away?: unknown;
  score?: unknown;
}
export interface RosterSource { plId: string; uid?: unknown }

export interface Sources {
  comp: CompSource | null;
  /** 俱樂部的運動（主站 teams.sportTag）；沒填或俱樂部已刪為 null */
  clubSport: string | null;
  /** 這個俱樂部（entries.teamId == teamId）在這場賽事的全部報隊（不分狀態） */
  entries: EntrySource[];
  /** 相關組別的積分榜 */
  standings: StandingSource[];
  /** dvId → 射手榜文件（不存在就沒有這個鍵） */
  stats: Record<string, StatsSource>;
  /** enId → 該隊場次（teamIds array-contains enId） */
  matchesByEn: Record<string, MatchSource[]>;
  /** enId → 該隊私密名單（現行名單；只取 plId 與 uid） */
  rosterByEn: Record<string, RosterSource[]>;
}

export interface CompCard {
  name: string;
  st: 'active' | 'ended';
  /** 本俱樂部各隊在積分榜的最佳名次（只採計已出賽且未待裁定的隊）；都沒有為 null */
  rank: number | null;
  champ: 0 | 1;
  mp: number; w: number; d: number; l: number; gf: number; ga: number;
  /** 排序用：結束時間，沒結束用首場時間 */
  atMs: number;
  endedMs: number | null;
  /** 只有「運動和俱樂部不同、不計數據」的賽事才有：賽事的運動標籤，畫面只顯示它、不顯示戰績（站長 12-23） */
  sportTag?: string;
}

export interface Contribution {
  club: Counts;
  card: CompCard;
  /** 進行中（含已核准還沒開賽） */
  active: boolean;
  /** 射手榜停更（stats 超過 200KB）＝這場的球員數字不完整 */
  incomplete: 0 | 1;
  /** uid → 代號→數字。uid＝rosterPrivate.uid＝登入 uid＝主站 users 文件 id（R-ID-002）。 */
  members: Record<string, Counts>;
}

export type ExcludeReason =
  | 'NO_COMP' | 'DELETING' | 'NOT_LIVE' | 'HIDDEN' | 'INTERNAL' | 'FRIENDLY' | 'ENDED_BEFORE_SINCE';

function msOf(v: unknown): number | null {
  if (v && typeof (v as { toMillis?: unknown }).toMillis === 'function') {
    const ms = (v as { toMillis: () => number }).toMillis();
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const strictNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** 整場賽事不計的原因；計入回 null（計畫書 §3.6；友誼賽整場不計，站長定案）。 */
export function excludeReason(comp: CompSource | null, sinceMs = CLUB_STATS_SINCE_MS): ExcludeReason | null {
  if (!comp) return 'NO_COMP';
  if (comp.deletingAt) return 'DELETING';
  if (comp.status !== 'published' && comp.status !== 'postponed') return 'NOT_LIVE';
  if (comp.hidden === true) return 'HIDDEN';
  if (comp.visibility !== 'public') return 'INTERNAL';
  if (comp.category === 'friendly') return 'FRIENDLY';
  const ended = msOf(comp.endedAt);
  if (ended !== null && ended < sinceMs) return 'ENDED_BEFORE_SINCE';
  return null;
}

/** 俱樂部的運動：非空字串才算。沒填不當足球（站長 12-23）。 */
export function clubSportOf(team: Record<string, unknown> | null | undefined): string | null {
  const t = typeof team?.sportTag === 'string' ? team.sportTag.trim() : '';
  return t || null;
}

/** 賽事運動和俱樂部相同才計入數據；俱樂部沒填運動一律不計（站長 12-23）。 */
export function sportCounts(comp: CompSource, clubSport: string | null): boolean {
  return clubSport !== null && sportTagOf(comp) === clubSport;
}

function zeroCounts(codes: readonly string[]): Counts {
  const out: Counts = {};
  for (const c of codes) out[c] = 0;
  return out;
}

function sideOf(m: MatchSource, enId: string): 'home' | 'away' | null {
  const h = isObj(m.home) ? m.home.teamId : null;
  const a = isObj(m.away) ? m.away.teamId : null;
  if (h === enId && a !== enId) return 'home';
  if (a === enId && h !== enId) return 'away';
  return null;
}

/** confirmed 場次的正規比分（PK 不改勝負：PK 決勝仍是平手）。比分壞掉回 null（不計）。 */
function confirmedScore(m: MatchSource, enId: string): { gf: number; ga: number } | null {
  if (m.status !== 'confirmed') return null;
  const side = sideOf(m, enId);
  if (!side) return null;
  const sc = isObj(m.score) ? m.score : null;
  const h = strictNum(sc?.home);
  const a = strictNum(sc?.away);
  if (h === null || a === null) return null;
  return side === 'home' ? { gf: h, ga: a } : { gf: a, ga: h };
}

interface Row { teamId: string; rank: number | null; played: number; win: number; draw: number; loss: number; goalsFor: number; goalsAgainst: number; tie: boolean }
function rowsOf(st: StandingSource): Row[] {
  if (!Array.isArray(st.rows)) return [];
  const out: Row[] = [];
  for (const r of st.rows) {
    if (!isObj(r) || typeof r.teamId !== 'string') continue;
    out.push({
      teamId: r.teamId,
      rank: typeof r.rank === 'number' && Number.isInteger(r.rank) && r.rank >= 1 ? r.rank : null,
      played: num(r.played), win: num(r.win), draw: num(r.draw), loss: num(r.loss),
      goalsFor: num(r.goalsFor), goalsAgainst: num(r.goalsAgainst),
      tie: r.hasUnresolvedTie === true
    });
  }
  return out;
}

/** 這一隊是不是冠軍：賽事已結束、名次 1 恰好一隊、且未待裁定（同 champions.ts 的規則，但用 enId 對）。 */
function isChampionRow(rows: Row[], enId: string): boolean {
  const first = rows.filter(r => r.rank === 1);
  return first.length === 1 && first[0].teamId === enId && !first[0].tie;
}

interface StatLine { g: number; y: number; r: number; e: string | null }
function statLinesOf(stats: StatsSource | undefined): Map<string, StatLine> {
  // plId → 跨全部場次加總（射手榜只收 confirmed 場；離開 confirmed 會被刪掉）
  const out = new Map<string, StatLine>();
  const m = stats && isObj(stats.m) ? stats.m : null;
  if (!m) return out;
  for (const players of Object.values(m)) {
    if (!isObj(players)) continue;
    for (const [plId, line] of Object.entries(players)) {
      if (!isObj(line)) continue;
      const cur = out.get(plId) ?? { g: 0, y: 0, r: 0, e: null };
      cur.g += num(line.g);
      cur.y += num(line.y);
      cur.r += num(line.r);
      if (typeof line.e === 'string') cur.e = line.e;
      out.set(plId, cur);
    }
  }
  return out;
}

function clipName(v: unknown): string {
  const s = typeof v === 'string' ? v.trim() : '';
  return Array.from(s).slice(0, COMP_NAME_MAX).join('');
}

/**
 * 整段算出貢獻（計畫書 §4.1 定義）。
 * - 俱樂部：comps 1；mp／w／d／l／gf／ga 取積分榜（含棄權判定）；cs＝confirmed 場失球 0；
 *   champ＝冠軍組數；g／y／r＝本隊名單所有球員（含沒綁帳號者）加總，名單已刪的球員退回用射手榜的 e 對隊。
 * - 成員（有 uid 的現行名單球員）：comps 1；reg＝該隊 confirmed 場數（不含棄權、取消）；w／d／l＝這些場的結果；
 *   cs＝這些場中本隊失球 0 的場數（站長 12-07 六軸定案：零封率）；
 *   g／y／r＝自己的射手榜數字；champ＝所在隊是冠軍。
 * - 運動和俱樂部不同（或俱樂部沒填運動）：賽事仍列在清單，數字全 0、沒有名次與成員數字，卡片帶賽事的 sportTag。
 */
export function computeContribution(src: Sources, sinceMs = CLUB_STATS_SINCE_MS): Contribution | null {
  if (excludeReason(src.comp, sinceMs) !== null) return null;
  const comp = src.comp as CompSource;
  const approved = src.entries.filter(e => e.status === 'approved' && typeof e.dvId === 'string');
  if (approved.length === 0) return null;

  const endedMs = msOf(comp.endedAt);
  const ended = endedMs !== null;
  const club = zeroCounts(CLUB_SUM_CODES);
  const atMs = endedMs ?? msOf(comp.firstMatchAt) ?? 0;
  if (!sportCounts(comp, src.clubSport)) {
    return {
      club,
      card: {
        name: clipName(comp.name), st: ended ? 'ended' : 'active', rank: null, champ: 0,
        mp: 0, w: 0, d: 0, l: 0, gf: 0, ga: 0, atMs, endedMs, sportTag: sportTagOf(comp)
      },
      active: !ended,
      incomplete: 0,
      members: {}
    };
  }
  club.comps = 1;
  const members: Record<string, Counts> = {};
  let rank: number | null = null;
  let champAny = false;
  let incomplete: 0 | 1 = 0;

  for (const en of approved) {
    const dvId = en.dvId as string;
    // 積分榜：同一組可能有多張（目前只有小組 A）；找這隊那一列
    let row: Row | null = null;
    let rowsHere: Row[] = [];
    for (const st of src.standings) {
      if (st.divisionId !== dvId) continue;
      const rows = rowsOf(st);
      const hit = rows.find(r => r.teamId === en.enId);
      if (hit) { row = hit; rowsHere = rows; break; }
    }
    if (row) {
      club.mp += row.played; club.w += row.win; club.d += row.draw; club.l += row.loss;
      club.gf += row.goalsFor; club.ga += row.goalsAgainst;
      // 還沒出賽或待裁定的名次只是暫定順序，不採計；場次與勝負照算
      if (row.played > 0 && !row.tie && row.rank !== null && (rank === null || row.rank < rank)) rank = row.rank;
    }
    const isChamp = ended && row !== null && isChampionRow(rowsHere, en.enId);
    if (isChamp) { club.champ += 1; champAny = true; }

    // 場次：只算 confirmed（棄權不算個人場次，Q5）
    const confirmed: Array<{ gf: number; ga: number }> = [];
    for (const m of src.matchesByEn[en.enId] ?? []) {
      const sc = confirmedScore(m, en.enId);
      if (sc) confirmed.push(sc);
    }
    for (const sc of confirmed) if (sc.ga === 0) club.cs += 1;

    // 射手榜
    const stats = src.stats[dvId];
    if (stats && (stats.stalledAt != null || stats.stalledMt != null)) incomplete = 1;
    const lines = statLinesOf(stats);
    const roster = src.rosterByEn[en.enId] ?? [];
    const rosterPl = new Set(roster.map(p => p.plId));
    for (const [plId, line] of lines) {
      // 本隊：現行名單裡的球員；名單已刪的球員退回用射手榜的 e（enId）對隊（同組別的射手榜也有對手的球員）
      if (!rosterPl.has(plId) && line.e !== en.enId) continue;
      club.g += line.g; club.y += line.y; club.r += line.r;
    }

    const reg = confirmed.length;
    let w = 0, d = 0, l = 0, cs = 0;
    for (const sc of confirmed) {
      if (sc.gf > sc.ga) w += 1; else if (sc.gf < sc.ga) l += 1; else d += 1;
      if (sc.ga === 0) cs += 1;
    }
    for (const p of roster) {
      const uid = typeof p.uid === 'string' && p.uid.length > 0 ? p.uid : null;
      if (!uid) continue; // 沒綁帳號的球員只算進俱樂部總數（Q4）
      const mem = members[uid] ?? zeroCounts(MEMBER_CODES);
      mem.comps = 1; // 一場賽事最多算 1
      mem.reg += reg; mem.w += w; mem.d += d; mem.l += l; mem.cs += cs;
      const line = lines.get(p.plId);
      if (line) { mem.g += line.g; mem.y += line.y; mem.r += line.r; }
      if (isChamp) mem.champ = Math.max(mem.champ, 1);
      members[uid] = mem;
    }
  }

  return {
    club,
    card: {
      name: clipName(comp.name),
      st: ended ? 'ended' : 'active',
      rank,
      champ: champAny ? 1 : 0,
      mp: club.mp, w: club.w, d: club.d, l: club.l, gf: club.gf, ga: club.ga,
      atMs,
      endedMs
    },
    active: !ended,
    incomplete,
    members
  };
}

// ── 正本：扣舊加新 ────────────────────────────────────────────────────
export interface AggComp { club: Counts; card: CompCard; active: boolean; incomplete: 0 | 1 }
export interface Agg {
  version: number;
  comps: Record<string, AggComp>;
  members: Record<string, Counts>;
}

/** 正規化 JSON（鍵排序），比對與雜湊用。 */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (isObj(v)) return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}

export function sameContribution(a: Contribution | null, b: Contribution | null): boolean {
  return canonical(a) === canonical(b);
}

/**
 * 正本套用一場賽事的新貢獻（old → next）。純函式，回傳新正本與是否有改。
 * - 賽事卡片整份替換（next 為 null 就拿掉這場）。
 * - 成員數字逐代號加差值；結果全為 0 的成員拿掉。負值代表資料壞掉：夾到 0 並回報 negative（呼叫端記 log）。
 * - 有改才 version + 1（差值為 0 不 bump，計畫書 §3.4 統一 version 規則）。
 */
export function applyContribution(
  agg: Agg | null, cid: string, old: Contribution | null, next: Contribution | null
): { agg: Agg; changed: boolean; negative: boolean } {
  const base: Agg = agg
    ? { version: agg.version, comps: { ...agg.comps }, members: { ...agg.members } }
    : { version: 0, comps: {}, members: {} };
  if (sameContribution(old, next)) return { agg: base, changed: false, negative: false };
  if (next) base.comps[cid] = { club: next.club, card: next.card, active: next.active, incomplete: next.incomplete };
  else delete base.comps[cid];
  let negative = false;
  const uids = new Set([...Object.keys(old?.members ?? {}), ...Object.keys(next?.members ?? {})]);
  for (const uid of uids) {
    const cur: Counts = { ...zeroCounts(MEMBER_CODES), ...(base.members[uid] ?? {}) };
    for (const code of MEMBER_CODES) {
      const delta = num(next?.members[uid]?.[code]) - num(old?.members[uid]?.[code]);
      let v = num(cur[code]) + delta;
      if (v < 0) { negative = true; v = 0; }
      cur[code] = v;
    }
    if (MEMBER_CODES.every(c => cur[c] === 0)) delete base.members[uid];
    else base.members[uid] = cur;
  }
  base.version += 1;
  return { agg: base, changed: true, negative };
}

// ── 投影 ──────────────────────────────────────────────────────────────
export interface PublicProjection {
  schema: number;
  club: Counts;
  comps: Array<{ cid: string } & Omit<CompCard, 'atMs'>>;
  active: Array<{ cid: string; name: string }>;
  incomplete: 0 | 1;
}
export interface MembersProjection {
  schema: number;
  members: Record<string, Counts>;
}

/**
 * 正本 → 兩份投影。liveUids：目前成員（呼叫端在交易外讀 users／teams 判斷，顧問 §3.1365 第 1 點）。
 * 公開那份不放任何 uid、名字；成員那份只放目前成員的加總數字（不列個別賽事）。
 */
export function buildProjection(agg: Agg, liveUids: ReadonlySet<string>): { pub: PublicProjection; mem: MembersProjection } {
  const club = zeroCounts(CLUB_SUM_CODES);
  let best: number | null = null;
  let incomplete: 0 | 1 = 0;
  const entries = Object.entries(agg.comps);
  for (const [, c] of entries) {
    for (const code of CLUB_SUM_CODES) club[code] += num(c.club?.[code]);
    if (typeof c.card?.rank === 'number' && (best === null || c.card.rank < best)) best = c.card.rank;
    if (c.incomplete === 1) incomplete = 1;
  }
  if (best !== null) club.best = best;
  const sorted = entries.sort((a, b) => (b[1].card.atMs - a[1].card.atMs) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const comps = sorted.slice(0, COMPS_LIST_MAX).map(([cid, c]) => {
    const { atMs: _atMs, ...card } = c.card;
    return { cid, ...card };
  });
  const active = sorted.filter(([, c]) => c.active).slice(0, ACTIVE_LIST_MAX).map(([cid, c]) => ({ cid, name: c.card.name }));
  const members: Record<string, Counts> = {};
  for (const uid of Object.keys(agg.members).sort()) {
    if (liveUids.has(uid)) members[uid] = { ...agg.members[uid] };
  }
  return {
    pub: { schema: PROJECTION_SCHEMA, club, comps, active, incomplete },
    mem: { schema: PROJECTION_SCHEMA, members }
  };
}

export function contentHash(v: unknown): string {
  return createHash('sha256').update(canonical(v)).digest('hex').slice(0, 24);
}

/**
 * 投影寫入的先後（取代計畫書「version＋memberSetHash」：成員改在交易外讀，舊的一輪可能晚提交）：
 * 每輪帶 (正本 version, 投影標記 dirtyAt 微秒) 當戳記，字典序比主庫現有的大才寫。
 * 正本每次改版都同交易寫新投影標記，成員異動也寫新標記，所以最後一個標記那輪讀到的一定最新，且戳記最大。
 */
export function stampNewer(a: { version: number; stamp: number }, b: { version: number; stamp: number } | null): boolean {
  if (!b) return true;
  if (a.version !== b.version) return a.version > b.version;
  return a.stamp > b.stamp;
}

/** Firestore Timestamp → 微秒（同一秒內的 serverTimestamp 也分得出先後）。 */
export function tsMicros(v: unknown): number | null {
  if (!v || typeof v !== 'object') return null;
  const t = v as { seconds?: unknown; nanoseconds?: unknown };
  if (typeof t.seconds !== 'number' || typeof t.nanoseconds !== 'number') return null;
  return t.seconds * 1_000_000 + Math.floor(t.nanoseconds / 1000);
}

// ── 觸發器：0 讀判斷欄位有沒有變 ───────────────────────────────────────
const STANDING_ROW_FIELDS = ['played', 'win', 'draw', 'loss', 'goalsFor', 'goalsAgainst', 'rank', 'hasUnresolvedTie'] as const;

/** 積分榜：回傳有變的 enId（列新增、刪除、或關心的欄位有變）。 */
export function changedStandingEnIds(before: Record<string, unknown> | null, after: Record<string, unknown> | null): string[] {
  const pick = (d: Record<string, unknown> | null): Map<string, string> => {
    const out = new Map<string, string>();
    const rows = d && Array.isArray(d.rows) ? d.rows : [];
    for (const r of rows) {
      if (!isObj(r) || typeof r.teamId !== 'string') continue;
      out.set(r.teamId, canonical(STANDING_ROW_FIELDS.map(f => r[f] ?? null)));
    }
    return out;
  };
  const b = pick(before);
  const a = pick(after);
  const out: string[] = [];
  for (const id of new Set([...b.keys(), ...a.keys()])) if (b.get(id) !== a.get(id)) out.push(id);
  return out.sort();
}

/** 射手榜：回傳有變的場次 id，以及停更旗標有沒有變。 */
export function changedStatsMatches(
  before: Record<string, unknown> | null, after: Record<string, unknown> | null
): { mtIds: string[]; stallChanged: boolean } {
  const mOf = (d: Record<string, unknown> | null) => (d && isObj(d.m) ? d.m : {});
  const bm = mOf(before);
  const am = mOf(after);
  const mtIds: string[] = [];
  for (const k of new Set([...Object.keys(bm), ...Object.keys(am)])) {
    if (canonical(bm[k]) !== canonical(am[k])) mtIds.push(k);
  }
  const stalled = (d: Record<string, unknown> | null) => !!d && (d.stalledAt != null || d.stalledMt != null);
  return { mtIds: mtIds.sort(), stallChanged: stalled(before) !== stalled(after) };
}

/** 報隊：狀態進出 approved、俱樂部或組別改變、名單人數改變（名單增刪會同交易改 rosterCount）。 */
export function entryNeedsMark(before: Record<string, unknown> | null, after: Record<string, unknown> | null): boolean {
  const approved = (d: Record<string, unknown> | null) => !!d && d.status === 'approved';
  if (!approved(before) && !approved(after)) return false;
  if (!before || !after) return true;
  for (const f of ['status', 'teamId', 'dvId', 'rosterCount']) {
    if (canonical(before[f]) !== canonical(after[f])) return true;
  }
  return false;
}

const COMP_FIELDS = ['status', 'hidden', 'visibility', 'endedAt', 'deletingAt', 'name', 'category', 'firstMatchAt'] as const;
/** 賽事根：計不計、卡片顯示會變的欄位（含友誼賽分類 category、運動標籤）。stateVersion、公告等其他寫入 0 讀略過。 */
export function compNeedsMark(before: Record<string, unknown> | null, after: Record<string, unknown> | null): boolean {
  if (!before && !after) return false;
  if (!before || !after) return true;
  const norm = (v: unknown) => {
    const ms = msOf(v);
    return ms !== null ? { ms } : v ?? null;
  };
  if (sportTagOf(before) !== sportTagOf(after)) return true;
  return COMP_FIELDS.some(f => canonical(norm(before[f])) !== canonical(norm(after[f])));
}
