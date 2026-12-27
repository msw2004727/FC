/**
 * 賽程第 3 步純函式：單組循環排程、公開場次文件、積分計入、比分對帳。
 * 不讀時鐘、不用 Math.random、不碰 Firestore。抽籤只靠呼叫端給的 seed。
 */
import {
  RANKING_RULES,
  assignMatchNos,
  buildRoundRobinFormat,
  drawOrder,
  placeMatches,
  planGeneration,
  scheduleDayWindow,
  type RankingRule
} from '../engine/index.js';

export interface PlanTeam { enId: string; name: string; logo?: string | null }
export interface PlanDay { date: string; start: string; end: string }
export interface PlanVenue { venueIdx: number; name: string }
export interface PlanInput {
  dvId: string;
  teams: PlanTeam[];
  legs: 1 | 2;
  matchMinutes: number;
  bufferMinutes: number;
  minRestMinutes: number;
  days: PlanDay[];
  venues: PlanVenue[];
  playersOnField: number;
  seed: number;
  /** 預設 '+08:00'。只拿來換算開賽毫秒，不看執行環境時區。 */
  utcOffset?: string;
  /** 午休 HH:MM（籤位模型 S3＝排賽程 1b，backend-design §3.2）。兩個都有或都沒有；沒給時排法與原本逐位元相同。 */
  breakStart?: string;
  breakEnd?: string;
  /**
   * 休息／活動時段（站長 12-08）：每段指定日期，可多段。與 breakStart／breakEnd 互斥。
   * 和當天時段有交集的段才佔場地；完全在時段外的段（例如最後一場之後的頒獎）不影響排程。perDay 不帶 am／pm。
   */
  breaks?: PlanBreak[];
  /** 其他組別已占的場地時段（半開區間，結束含對方緩衝）。不給或空陣列時排法與原本逐位元相同。 */
  occupied?: readonly VenueBusy[];
}
export interface VenueBusy { venueIdx: number; startMs: number; endMs: number }
export interface PlanBreak { date: string; start: string; end: string }
export interface PlannedMatch {
  round: number;
  matchNo: number;
  kickoffMs: number | null;
  venueIdx: number | null;
  venueName: string | null;
  home: { teamId: string; name: string; logo: string | null };
  away: { teamId: string; name: string; logo: string | null };
}
export interface PlanResult {
  matches: PlannedMatch[];
  matchCount: number;
  unplacedCount: number;
  unplacedReasons: string[];
  daysUsed: string[];
  groups: Array<{ groupId: 'A'; teamIds: string[] }>;
  /** 每天已排場數，依 daysUsed 順序；有午休才帶 am／pm（開賽早於當天午休開始＝上午）。backend-design §3.3 */
  perDay: PerDay[];
}
export interface PerDay { date: string; n: number; am?: number; pm?: number }

const HHMM_RE = /^(\d{2}):(\d{2})$/;
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const OFFSET_RE = /^[+-]\d{2}:\d{2}$/;

function isInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

function fail(field: string): never {
  throw new RangeError(field);
}

function intBetween(field: string, value: unknown, min: number, max: number): number {
  if (!isInt(value) || value < min || value > max) fail(field);
  return value;
}

function validYmd(date: string): boolean {
  if (!YMD_RE.test(date)) return false;
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const day = Number(date.slice(8, 10));
  const utc = new Date(Date.UTC(year, month - 1, day));
  return utc.getUTCFullYear() === year && utc.getUTCMonth() === month - 1 && utc.getUTCDate() === day;
}

function validHhmm(value: string): boolean {
  const m = HHMM_RE.exec(value);
  if (!m) return false;
  return Number(m[1]) <= 23 && Number(m[2]) <= 59;
}

function assertTeams(teams: unknown): PlanTeam[] {
  if (!Array.isArray(teams) || teams.length < 2 || teams.length > 16) fail('teams');
  for (const raw of teams) {
    if (!raw || typeof raw !== 'object') fail('teams');
    const team = raw as PlanTeam;
    if (typeof team.enId !== 'string' || typeof team.name !== 'string') fail('teams');
  }
  return teams as PlanTeam[];
}

function assertDays(days: unknown): PlanDay[] {
  if (!Array.isArray(days) || days.length < 1 || days.length > 14) fail('days');
  let prev = '';
  for (const raw of days) {
    if (!raw || typeof raw !== 'object') fail('days');
    const day = raw as PlanDay;
    if (typeof day.date !== 'string' || !validYmd(day.date)) fail('days');
    if (typeof day.start !== 'string' || typeof day.end !== 'string') fail('days');
    if (!validHhmm(day.start) || !validHhmm(day.end)) fail('days');
    // end <= start 是隔天結束，不在這裡拒絕。
    // start 早於 05:00、總長不合、開賽不早於隔天 05:00，都由 scheduleDayWindow 回 null。
    if (prev && day.date <= prev) fail('days');
    prev = day.date;
  }
  return days as PlanDay[];
}

function assertVenues(venues: unknown): PlanVenue[] {
  if (!Array.isArray(venues) || venues.length < 1 || venues.length > 10) fail('venues');
  const seen = new Set<number>();
  for (const raw of venues) {
    if (!raw || typeof raw !== 'object') fail('venues');
    const venue = raw as PlanVenue;
    if (!isInt(venue.venueIdx) || typeof venue.name !== 'string') fail('venues');
    if (seen.has(venue.venueIdx)) fail('venues');
    seen.add(venue.venueIdx);
  }
  return venues as PlanVenue[];
}

function assertOffset(utcOffset: string | undefined): string {
  const offset = utcOffset ?? '+08:00';
  if (!OFFSET_RE.test(offset)) fail('utcOffset');
  const hours = Number(offset.slice(1, 3));
  const mins = Number(offset.slice(4, 6));
  if (hours > 23 || mins > 59) fail('utcOffset');
  return offset;
}

/** 午休：兩個都沒有回 null；只給一個、格式錯、開始不早於結束拋 RangeError('break')。 */
function assertBreak(start: unknown, end: unknown): { start: string; end: string } | null {
  if (start == null && end == null) return null;
  if (typeof start !== 'string' || typeof end !== 'string' || !validHhmm(start) || !validHhmm(end) || !(start < end)) fail('break');
  return { start, end };
}

/** 多段時段：最多 20 段；日期、時刻格式要對，開始早於結束。違規拋 RangeError('breaks')。 */
function assertBreaks(raw: unknown): PlanBreak[] {
  if (raw == null) return [];
  if (!Array.isArray(raw) || raw.length > 20) fail('breaks');
  for (const x of raw) {
    if (!x || typeof x !== 'object') fail('breaks');
    const b = x as PlanBreak;
    if (typeof b.date !== 'string' || !validYmd(b.date)) fail('breaks');
    if (typeof b.start !== 'string' || typeof b.end !== 'string' || !validHhmm(b.start) || !validHhmm(b.end) || !(b.start < b.end)) fail('breaks');
  }
  return raw as PlanBreak[];
}

/**
 * 時段佔用的起點：段開始＋場間緩衝（時段前最後一場踢到段開始即可，不另留緩衝；站長 12-08）。
 * 引擎用「比賽＋間隔」比對佔用，所以起點往後挪一段間隔；段不長於間隔時沿用整段（已知例外：這時段前仍多空一段間隔；
 * 不推起點大於終點的佔用，免得依賴引擎比對寫法）。單一午休與多段時段共用。
 */
export function breakBlockStartMs(bw: { startMs: number; endMs: number }, bufferMinutes: number): number {
  const shifted = bw.startMs + bufferMinutes * 60_000;
  return shifted < bw.endMs ? shifted : bw.startMs;
}

/** 某比賽日的午休毫秒區段（用當天日期換算）。 */
function breakWindow(date: string, brk: { start: string; end: string }, utcOffset: string): { startMs: number; endMs: number } | null {
  const startMs = Date.parse(`${date}T${brk.start}:00${utcOffset}`);
  const endMs = Date.parse(`${date}T${brk.end}:00${utcOffset}`);
  return Number.isFinite(startMs) && Number.isFinite(endMs) && startMs < endMs ? { startMs, endMs } : null;
}

/** 非空字串才留下。缺值、空字串、非字串都當 null。 */
function storedLogo(raw: unknown): string | null {
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

function sideOf(
  ref: { teamId?: string | null; name?: string | null } | null | undefined,
  logoByEnId: ReadonlyMap<string, string | null>
): { teamId: string; name: string; logo: string | null } {
  const teamId = ref?.teamId ?? '';
  return {
    teamId,
    name: ref?.name ?? '',
    logo: logoByEnId.get(teamId) ?? null
  };
}

/**
 * 單組循環。teams 2～16、legs 1 或 2。違規拋 RangeError，訊息是欄位名。
 * 抽籤順序 → buildRoundRobinFormat → planGeneration（division.code = 'D'）
 * → 逐日 placeMatches（前幾天放進 occupied）→ assignMatchNos（非 frozen）。
 */
export function planRoundRobin(input: PlanInput): PlanResult {
  const teams = assertTeams(input?.teams);
  if (input.legs !== 1 && input.legs !== 2) fail('legs');
  const matchMinutes = intBetween('matchMinutes', input.matchMinutes, 5, 180);
  const bufferMinutes = intBetween('bufferMinutes', input.bufferMinutes, 0, 60);
  const minRestMinutes = intBetween('minRestMinutes', input.minRestMinutes, 0, 240);
  const days = assertDays(input.days);
  const venues = assertVenues(input.venues);
  if (!isInt(input.seed)) fail('seed');
  const utcOffset = assertOffset(input.utcOffset);
  const brk = assertBreak(input.breakStart, input.breakEnd);
  const segs = assertBreaks(input.breaks);
  if (brk && segs.length > 0) fail('breaks');

  const ordered = drawOrder(teams, input.seed);
  // 隊徽依 enId 對照報名快照。引擎 orderedTeams 只帶 teamId／name，不帶 logo、也不讀 logoUrl。
  const logoByEnId = new Map(teams.map(t => [t.enId, storedLogo(t.logo)]));
  const generation = planGeneration({
    division: { divisionId: input.dvId, code: 'D' },
    orderedTeams: ordered.map(t => ({ teamId: t.enId, name: t.name })),
    format: buildRoundRobinFormat({ teamCount: teams.length, legs: input.legs })
  });

  // 9 人制只拒絕 5v5。fieldType 用 9v9，任何 playersOnField 都放得進去。
  const engineVenues = venues.map((v, i) => ({
    venueId: `v${v.venueIdx}`,
    name: v.name,
    fieldType: '9v9',
    order: i
  }));
  const venueIdxOf = new Map(venues.map(v => [`v${v.venueIdx}`, v.venueIdx]));
  const spanMs = (matchMinutes + bufferMinutes) * 60_000;

  let pending = generation.matches;
  const occupied: Array<{ venueId: string; startMs: number; endMs: number; teamIds: Array<string | null> }> =
    (input.occupied ?? []).map(o => ({ venueId: `v${o.venueIdx}`, startMs: o.startMs, endMs: o.endMs, teamIds: [] }));
  const placedRows: Array<{ match: (typeof pending)[number] & { kickoffMs: number; venueId: string; venueName: string }; date: string }> = [];
  let finalUnplaced: Array<{ reason: string }> = [];
  const breakStartOf = new Map<string, number>();

  for (const day of days) {
    // 隔天 05:00 之後仍可當結束時間（比賽可踢過切點），開賽必須早於切點。
    const win = scheduleDayWindow(day.date, day.start, day.end, utcOffset);
    if (!win) fail('days');
    // 午休：每個場地推一段佔用（不改引擎）。上午最後一場踢到午休開始即可、下午最早在午休結束開賽，午休前後都不另留場間緩衝
    // （站長 12-08 選定；取代原本「比賽＋間隔」都要在午休前結束）。引擎用「比賽＋間隔」比對佔用，所以佔用起點往後挪一段間隔；
    // 午休不長於間隔時沿用原本的整段佔用（已知例外：這時午休前仍多空一段間隔；不推起點大於終點的佔用，免得依賴引擎比對寫法）。與當天時段沒交集就當那天沒有午休。teamIds 空，不影響每隊休息判斷。
    if (brk) {
      const bw = breakWindow(day.date, brk, utcOffset);
      if (bw && bw.startMs < win.endMs && bw.endMs > win.startMs) {
        // 三方審 B3：只有和當天時段有交集才分上下午；沒交集的日子 perDay 不帶 am／pm
        breakStartOf.set(day.date, bw.startMs);
        const blockStart = breakBlockStartMs(bw, bufferMinutes);
        for (const v of engineVenues) occupied.push({ venueId: v.venueId, startMs: blockStart, endMs: bw.endMs, teamIds: [] });
      }
    }
    // 多段時段（站長 12-08）：同一套佔用做法，每段、每個場地各推一筆；不分上下午。
    for (const seg of segs) {
      if (seg.date !== day.date) continue;
      const bw = breakWindow(day.date, seg, utcOffset);
      if (!bw || bw.startMs >= win.endMs || bw.endMs <= win.startMs) continue;
      const blockStart = breakBlockStartMs(bw, bufferMinutes);
      for (const v of engineVenues) occupied.push({ venueId: v.venueId, startMs: blockStart, endMs: bw.endMs, teamIds: [] });
    }

    const { placed, unplaced } = placeMatches({
      matches: pending,
      occupied,
      venues: engineVenues,
      dayStartMs: win.startMs,
      dayEndMs: win.endMs,
      kickoffBeforeMs: win.kickoffBeforeMs,
      slotMin: 5,
      durationMin: matchMinutes,
      bufferMin: bufferMinutes,
      minRestMin: minRestMinutes,
      playersOnField: input.playersOnField
    });

    for (const m of placed) {
      placedRows.push({ match: m, date: day.date });
      occupied.push({
        venueId: m.venueId,
        startMs: m.kickoffMs,
        endMs: m.kickoffMs + spanMs,
        teamIds: m.teamIds ?? []
      });
    }
    finalUnplaced = unplaced;
    pending = unplaced.map(u => u.match);
    if (pending.length === 0) break;
  }

  const pool = [
    ...placedRows.map(r => r.match),
    ...pending.map(m => ({ ...m, kickoffMs: null as number | null }))
  ];
  const noOf = new Map(assignMatchNos(pool, { frozen: false }).map(row => [row.matchId, row.matchNo]));

  const placedById = new Map(placedRows.map(r => [r.match.matchId, r]));
  const matches: PlannedMatch[] = pool.map(m => {
    const hit = placedById.get(m.matchId);
    const venueIdx = hit ? venueIdxOf.get(hit.match.venueId) ?? null : null;
    return {
      round: m.round ?? 0,
      matchNo: noOf.get(m.matchId) ?? 0,
      kickoffMs: hit ? hit.match.kickoffMs : null,
      venueIdx,
      venueName: hit ? hit.match.venueName : null,
      home: sideOf(m.home, logoByEnId),
      away: sideOf(m.away, logoByEnId)
    };
  });
  matches.sort((a, b) => a.matchNo - b.matchNo);

  const daysUsed: string[] = [];
  for (const row of placedRows) {
    if (!daysUsed.includes(row.date)) daysUsed.push(row.date);
  }
  const perDay: PerDay[] = daysUsed.map(date => {
    const rows = placedRows.filter(r => r.date === date);
    const cut = breakStartOf.get(date);
    if (!brk || cut == null) return { date, n: rows.length };
    const am = rows.filter(r => r.match.kickoffMs < cut).length;
    return { date, n: rows.length, am, pm: rows.length - am };
  });
  const unplacedReasons: string[] = [];
  for (const row of finalUnplaced) {
    if (!unplacedReasons.includes(row.reason)) unplacedReasons.push(row.reason);
  }

  return {
    matches,
    matchCount: matches.length,
    unplacedCount: pending.length,
    unplacedReasons,
    daysUsed,
    groups: [{ groupId: 'A', teamIds: ordered.map(t => t.enId) }],
    perDay
  };
}

/** 契約 §1.2。kickoff 用毫秒數字 kickoffMs；不帶 kickoffAt、updatedAt、uid。 */
export function publicMatchDoc(m: PlannedMatch, ids: { mtId: string; dvId: string }): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    matchId: ids.mtId,
    divisionId: ids.dvId,
    stageId: 'group',
    groupId: 'A',
    round: m.round,
    matchNo: m.matchNo,
    label: null,
    matchKey: null,
    kickoffMs: m.kickoffMs,
    venueIdx: m.venueIdx,
    venueName: m.venueName,
    home: { teamId: m.home.teamId, name: m.home.name, logo: storedLogo(m.home.logo) },
    away: { teamId: m.away.teamId, name: m.away.name, logo: storedLogo(m.away.logo) },
    teamIds: [m.home.teamId, m.away.teamId],
    score: { home: 0, away: 0 },
    penaltyScore: null,
    status: 'scheduled',
    rev: 0,
    resetRev: 0,
    lock: { locked: false },
    clockBase: { startedAt: null, pausedSec: 0, running: false, period: 'pre' },
    finishedAt: null,
    confirmedAt: null,
    walkoverSide: null,
    result: null,
    resultSource: null
  };
  return doc;
}

// ── 籤位模型（設計書 sched-slot §1.2、§2.1、§2.3）──────────────────────────
/** 排程用的籤位假隊伍 id：`s{k}`（k＝1..N）。planRoundRobin 的 home/away.teamId 會是這個字串。 */
export function slotTeams(n: number): PlanTeam[] {
  return Array.from({ length: n }, (_, i) => ({ enId: `s${i + 1}`, name: `籤位 ${i + 1}` }));
}

/** `s{k}` → k；其他回 null。 */
export function slotOfPlanId(id: string): number | null {
  const m = /^s([1-9]\d*)$/.exec(id);
  return m ? Number(m[1]) : null;
}

export interface SlotTeam { enId: string; name: string; logo: string | null }

/**
 * 抽籤：報隊依 enId 排序後用引擎 drawOrder（mulberry32 洗牌）決定順序，回傳 index 0＝籤位 1。
 * 同一組報隊＋同一個 seed 結果固定（可重現、可稽核）；查詢順序不影響結果。
 */
export function drawSlots<T extends { enId: string }>(teams: readonly T[], seed: number): T[] {
  const sorted = [...teams].sort((a, b) => (a.enId < b.enId ? -1 : a.enId > b.enId ? 1 : 0));
  return drawOrder(sorted, seed);
}

/** 預貼籤位的鍵：'1'..'99' 的十進位字串（無前導 0）。上限由呼叫端用 n 判斷。 */
const PRESLOT_KEY_RE = /^[1-9]\d?$/;

/**
 * 讀組別文件的 preSlots（原始值）→ 乾淨的 { 籤位字串: enId }。不是物件回 {}；
 * 鍵不合格式、值不是非空字串的項目丟掉（不丟錯）。不檢查重複（placeSlots 會處理）。
 */
export function preSlotsOf(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (PRESLOT_KEY_RE.test(k) && typeof v === 'string' && v.length > 0) out[k] = v;
  }
  return out;
}

/** 依籤位號由小到大列出 [籤位, enId]（決定性順序）。 */
export function preSlotEntries(pre: Record<string, string>): Array<[number, string]> {
  return Object.entries(pre).map(([k, v]) => [Number(k), v] as [number, string]).sort((a, b) => a[0] - b[0]);
}

/** 把某隊從 preSlots 拿掉（可能因資料毀損有多個鍵，全拿掉）。回 { next, released }；released 是被拿掉的籤位（由小到大）。 */
export function withoutPreSlot(pre: Record<string, string>, enId: string): { next: Record<string, string>; released: number[] } {
  const next: Record<string, string> = {};
  const released: number[] = [];
  for (const [slot, id] of preSlotEntries(pre)) {
    if (id === enId) released.push(slot);
    else next[String(slot)] = id;
  }
  return { next, released };
}

/** 改報隊上限時修剪：拿掉籤位號 > n 的鍵。沒有要拿掉的回 null（呼叫端就不寫）。 */
export function prunePreSlots(pre: Record<string, string>, n: number): Record<string, string> | null {
  const next: Record<string, string> = {};
  let dropped = false;
  for (const [slot, id] of preSlotEntries(pre)) {
    if (slot > n) dropped = true;
    else next[String(slot)] = id;
  }
  return dropped ? next : null;
}

export interface PlaceSlotsResult<T> { order: T[]; fixed: number[]; ignored: string[] }

/**
 * 鎖定補位：先把有效的預貼籤位放好，其餘隊伍照 drawSlots（enId 排序＋drawOrder 洗牌）依籤位號由小到大填空位。
 * 有效預貼＝籤位 1..n、enId 是 teams 之一、同一隊只取籤位號最小的那一個；其他都進 ignored（記原始籤位鍵）。
 * 相容性保證（顧問 §3.1406 第 1 條）：沒有有效預貼時，order 與 drawSlots(teams, seed) 逐項相同。
 * teams.length 必須等於 n（呼叫端已用 approvedSlotTeams 保證），否則丟 Error。
 */
export function placeSlots<T extends { enId: string }>(teams: readonly T[], rawPre: unknown, n: number, seed: number): PlaceSlotsResult<T> {
  if (teams.length !== n) throw new Error('placeSlots: teams.length !== n');
  const byId = new Map(teams.map(t => [t.enId, t]));
  const pre = preSlotsOf(rawPre);
  const ignored: string[] = [];
  // 原始鍵中格式不合的也算 ignored（preSlotsOf 已丟掉，這裡補記）
  if (rawPre && typeof rawPre === 'object' && !Array.isArray(rawPre)) {
    for (const k of Object.keys(rawPre as Record<string, unknown>)) if (!Object.prototype.hasOwnProperty.call(pre, k)) ignored.push(k);
  }
  const bySlot = new Map<number, T>();
  const used = new Set<string>();
  for (const [slot, enId] of preSlotEntries(pre)) {
    const t = byId.get(enId);
    if (slot > n || !t || used.has(enId)) { ignored.push(String(slot)); continue; }
    bySlot.set(slot, t);
    used.add(enId);
  }
  const rest = drawSlots(teams.filter(t => !used.has(t.enId)), seed);
  const order: T[] = [];
  let r = 0;
  for (let k = 1; k <= n; k++) order.push(bySlot.get(k) ?? rest[r++]!);
  return { order, fixed: [...bySlot.keys()].sort((a, b) => a - b), ignored };
}

/**
 * 場次兩邊的隊伍欄位（依籤位）。bySlot 為 null（或缺該籤位）＝未補位：teamId/name/logo 為 null、teamIds 空陣列。
 * 補位後 teamIds＝[home, away]。籤位與主客位置永遠不變。
 */
export function slotSides(
  a: number, b: number, bySlot: ReadonlyMap<number, SlotTeam> | null
): { home: Record<string, unknown>; away: Record<string, unknown>; teamIds: string[] } {
  const h = bySlot?.get(a) ?? null;
  const w = bySlot?.get(b) ?? null;
  if (!h || !w) {
    return {
      home: { teamId: null, name: null, logo: null, slot: a },
      away: { teamId: null, name: null, logo: null, slot: b },
      teamIds: []
    };
  }
  return {
    home: { teamId: h.enId, name: h.name, logo: storedLogo(h.logo), slot: a },
    away: { teamId: w.enId, name: w.name, logo: storedLogo(w.logo), slot: b },
    teamIds: [h.enId, w.enId]
  };
}

/** 場次的 slots 欄位：兩個 1..n 的相異整數，否則 null。 */
export function matchSlotsOf(raw: unknown, n: number): [number, number] | null {
  if (!Array.isArray(raw) || raw.length !== 2) return null;
  const [a, b] = raw;
  const okSlot = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 1 && x <= n;
  if (!okSlot(a) || !okSlot(b) || a === b) return null;
  return [a, b];
}

export const COUNTED_STATUSES: readonly ['confirmed', 'walkover'] = Object.freeze(['confirmed', 'walkover']);

export function countedForStanding(m: { status?: string }): boolean {
  return m.status === 'confirmed' || m.status === 'walkover';
}

/** 只留計入場次。引擎 COMPLETED_STATUSES 已含 confirmed／walkover，不用改名。 */
export function standingMatchesOf<T extends { status?: string }>(ms: T[]): T[] {
  return ms.filter(countedForStanding);
}

/**
 * 已解決（可以自動結束賽事）：確認、棄權、取消。
 * 計分仍只看 COUNTED_STATUSES。取消算已解決、不計分。
 */
export const RESOLVED_STATUSES: readonly ['confirmed', 'walkover', 'cancelled'] =
  Object.freeze(['confirmed', 'walkover', 'cancelled']);

export function resolvedForEnd(m: { status?: string }): boolean {
  return (RESOLVED_STATUSES as readonly string[]).includes(m.status ?? '');
}

/** 可直接取消。confirmed／walkover 要先重置。 */
export const CANCELLABLE_STATUSES: readonly ['scheduled', 'postponed', 'finished'] =
  Object.freeze(['scheduled', 'postponed', 'finished']);

export function canCancelMatch(status: string): boolean {
  return (CANCELLABLE_STATUSES as readonly string[]).includes(status);
}

/** 未賽不能重置。其餘（含 cancelled）可以。 */
const RESET_BLOCKED: readonly ['scheduled', 'postponed'] = Object.freeze(['scheduled', 'postponed']);

export function canResetMatch(status: string): boolean {
  return !(RESET_BLOCKED as readonly string[]).includes(status);
}

/** 有開賽時間回 scheduled，否則 postponed（kickoffAt 為 null 時維持未排定）。 */
export function statusAfterReset(kickoffMs: number | null): 'scheduled' | 'postponed' {
  return kickoffMs == null ? 'postponed' : 'scheduled';
}

function cloneRule(criteria: RankingRule['criteria']): RankingRule {
  const src = RANKING_RULES.RR_FEDA_DEFAULT;
  return {
    rankingRuleId: src.rankingRuleId,
    name: src.name,
    points: { ...src.points },
    criteria: [...criteria],
    fairPlay: { ...src.fairPlay }
  };
}

/** 回新物件。h2hFirst 是 RR_FEDA_DEFAULT 的複本；goalDiffFirst 只換 criteria。 */
export function rankingRuleOf(preset: 'h2hFirst' | 'goalDiffFirst'): RankingRule {
  const src = RANKING_RULES.RR_FEDA_DEFAULT;
  if (preset === 'h2hFirst') return cloneRule([...src.criteria] as RankingRule['criteria']);
  if (preset === 'goalDiffFirst') {
    return cloneRule(['points', 'goalDiff', 'goalsFor', 'headToHeadPoints', 'manual']);
  }
  fail('ranking');
}

/**
 * 有效進球：seq 為整數且大於 resetRev、type 為 goal、seq 未作廢。
 * side 只認 home／away。goals 是兩邊合計。
 */
export function derivedScoreOf(
  events: Array<{ seq?: unknown; type?: unknown; side?: unknown }>,
  voidedSeqs: Set<number>,
  resetRev: number
): { home: number; away: number; goals: number } {
  let home = 0;
  let away = 0;
  for (const ev of events) {
    const seq = ev?.seq;
    if (typeof seq !== 'number' || !Number.isInteger(seq) || !(seq > resetRev)) continue;
    if (ev.type !== 'goal' || voidedSeqs.has(seq)) continue;
    if (ev.side === 'home') home += 1;
    else if (ev.side === 'away') away += 1;
  }
  return { home, away, goals: home + away };
}

// ── 休息／活動時段（站長 12-08）──────────────────────────────────────────
export interface StoredBreak { date: string; start: string; end: string; label: string }

/** 依日期、開始排序（決定性順序；同日同開始時看結束、名稱）。 */
export function sortBreaks<T extends PlanBreak & { label?: string }>(list: readonly T[]): T[] {
  const key = (b: T) => `${b.date} ${b.start} ${b.end} ${b.label ?? ''}`;
  return [...list].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

const STORED_YMD = /^\d{4}-\d{2}-\d{2}$/;
const STORED_HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const isStoredBreak = (x: unknown): x is StoredBreak => {
  const b = x as Partial<StoredBreak> | null;
  return !!b && typeof b === 'object' && typeof b.date === 'string' && STORED_YMD.test(b.date)
    && typeof b.start === 'string' && STORED_HHMM.test(b.start) && typeof b.end === 'string' && STORED_HHMM.test(b.end)
    && b.start < b.end && typeof b.label === 'string';
};

/**
 * 整天平移（shiftMatchDay）時，組別 schedule.breaks 裡 fromDate 的段改成 toDate，時刻、名稱不變。
 * - since（HH:MM）有值＝這組在 fromDate 還有沒搬走的場次（例如上午已賽完、下午順延）：只搬結束晚於最早被搬場次開賽的段，
 *   已經過去的段留在原日（Opus 交叉審 P3-2）。
 * - 搬過去會和 toDate 原有的段重疊、或 toDate 已滿每日上限時，那段留在原日不搬，存檔仍守「同日不重疊、每日上限」（Opus P3-1、Flash P1）。
 * - 不合格式的段原樣留下、不參與搬移。fromDate 沒有要搬的段時回 null；有但全部留原日時 moved＝0（呼叫端不寫、只記 kept）。
 */
export function shiftBreaksDate(raw: unknown, fromDate: string, toDate: string, perDayMax: number, since: string | null = null):
  { breaks: unknown[]; moved: number; kept: number } | null {
  if (!Array.isArray(raw)) return null;
  const ok = raw.filter(isStoredBreak);
  const bad = raw.filter(x => !isStoredBreak(x));
  const target = ok.filter(b => b.date === toDate);
  const rest: StoredBreak[] = [];
  let moved = 0;
  let kept = 0;
  for (const b of sortBreaks(ok)) {
    if (b.date !== fromDate || (since != null && !(b.end > since))) { if (b.date !== toDate) rest.push(b); continue; }
    if (target.length >= perDayMax || target.some(t => b.start < t.end && t.start < b.end)) { rest.push(b); kept += 1; continue; }
    target.push({ ...b, date: toDate });
    moved += 1;
  }
  if (moved === 0 && kept === 0) return null;
  return { breaks: [...sortBreaks([...rest, ...target]), ...bad], moved, kept };
}
