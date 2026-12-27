/**
 * cpHost 第 3 步動作：排賽程、改期、主辦登錄比分、比分確認、棄權、重置、積分全量重算。
 * F1（§3.272）：取消單場、主辦手動結束、管理員恢復。取消場次同一筆交易發一則系統公告。
 * F2（§3.272）：單場改期可延後末場（原末場後 60 天）、撞期、整天順延、兩場對調。同交易發系統公告。
 * F3（§3.272）：同分裁定 resolveTie、撤銷 clearTieDecision、逐項比較 explainTie（唯讀，不寫稽核）。
 * F4（§3.272）：主辦公告 postNotice、刪除公告 deleteNotice（系統公告也可刪）。
 * 契約：docs/specs/tournament-research/cp-step3/contract.md（local-only）、.grok-input/contract.md §3.272。
 *
 * 原則
 * - 權限：launchGate（內部期）→ 交易內 loadComp → assertCompVisible → hostAccess（主辦、共同主辦、管理員；primaryOnly 時只限主辦或管理員）。
 * - 場次寫入一律 Admin SDK；公開場次文件不放 uid（操作者只進雜湊稽核）。
 * - rev 只增不退（§3.250-6）：每次伺服器改場次都 +1，讓離線的舊直寫在 Rules 被拒；resetMatch 另記 resetRev。
 * - 積分只算 confirmed／walkover（§6.3-7）；取消不計分。積分榜由觸發器重算（match-trigger.ts）。
 *   同分裁定在同一筆交易裡重算該組，失效規則在 buildStanding。
 *   賽事 endedBy 為 confirm 時，裁定與撤銷在同一筆交易重算 champions；其他欄位與回傳不變。
 * - 第 3 步只開單一組循環；多組與淘汰屬第 5 步。
 */
import { randomInt } from 'node:crypto';
import type { DocumentReference, DocumentSnapshot, Transaction } from 'firebase-admin/firestore';
import {
  buildStanding, civilYmd, computeRows, engineInputsOf, explainTie as explainTieCalc,
  matchResult, matchesPendingTie, resolveRules, scheduleDayWindow, standingPrevOf,
  tieDecisionView, tieOverrideFor, withTieDecision, withoutTieDecision,
  type ManualOverride, type MatchLike, type MatchResult, type StandingDoc, type StandingRow, type TieOverrides
} from '../engine/index.js';
import { AUTO_END_AFTER_MS } from '../engine/phase.js';
import { CpError, bad, deny, pre } from './errors.js';
import { assertNoWithdrawJob } from './withdraw-job.js';
import {
  CID_RE,
  DVID_RE,
  ENID_RE,
  FieldValue,
  Timestamp,
  assertCompVisible,
  hostAccess,
  isAdmin,
  loadComp,
  newId,
  readDoc,
  readQuery,
  requireId,
  ts,
  writeAudit,
  actorHash,
  type Caller,
  type CompDoc,
  type CpDeps,
  type GateResult
} from './context.js';
import { findBannedWord, requireLine } from './text.js';
import {
  highlightsInput, liveLinksInput, needsExpected, sameAsExpected, storedHighlights, storedLiveLinks
} from './live-platforms.js';
import { LIMITS, onlyKeys, requireEnum, statusReasonOf, teamLogoOf } from './validate.js';
import {
  canCancelMatch,
  canResetMatch,
  derivedScoreOf,
  drawSlots,
  matchSlotsOf,
  placeSlots,
  planRoundRobin,
  preSlotsOf,
  prunePreSlots,
  publicMatchDoc,
  slotOfPlanId,
  slotSides,
  slotTeams,
  standingMatchesOf,
  statusAfterReset,
  shiftBreaksDate,
  sortBreaks,
  type PlanDay,
  type StoredBreak,
  type SlotTeam,
  type VenueBusy
} from './schedule-plan.js';
import { correctedAtMs, summaryEntryOf, summaryShardIdOf } from './summary.js';
import { applyStanding, recomputeDivisionStandings, refreshConfirmChampions, standingRef, zeroStandingDoc } from './match-trigger.js';
import {
  NOTICE_ID_RE,
  appendSystemNotice,
  cancelNoticeText,
  noticeTextOf,
  noticesOf,
  pushNotice,
  removeNotice,
  type Notice
} from './notice.js';
import {
  DAY_MATCH_MAX,
  LOOKBACK_MIN,
  conflictWindowOfKickoff,
  findSlotConflict,
  firstMoveConflict,
  isYmd,
  kickoffOutOfRange,
  nextLastMatchDayStart,
  rescheduleNoticeText,
  shiftDayNoticeText,
  shiftKickoffToDate,
  slotEndMs,
  swapNoticeText,
  taipeiDayWindow,
  type ScheduleConflict,
  type SlotView
} from './schedule-flex.js';

export const MTID_RE = /^mt_[A-Za-z0-9]{20}$/;
export const SCHEDULE_LIMITS = Object.freeze({
  teamsMin: 2,
  teamsMax: 16,
  matchesMax: 200,
  daysMax: 14,
  scoreMax: 99,
  /** 末場確認自動結束後，主辦仍可改比分的寬限（之後只有管理員） */
  endedGraceMs: 3 * 86400_000
});
const UTC_OFFSET = '+08:00';
/** 取消、手動結束、恢復的原因上限（Unicode code point）。比 statusReason 的 200 更短。 */
const ACTION_REASON_MAX = 100;
/** 確認對帳時 timeline、voids 各最多讀 200 筆（與 Rules 的 rev - resetRev <= 200 相同）。查詢多帶 1 筆，用來分辨剛好滿額與超限。 */
const TIMELINE_MAX = 200;
const EDITABLE_SCHEDULE = ['scheduled', 'postponed'];

function int(v: unknown, field: string, min: number, max: number, dflt?: number): number {
  if (v == null && dflt !== undefined) return dflt;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw bad('FIELD_RANGE', { field, min, max });
  return v;
}

/** 官方賽期的日期標籤（台北日曆日）。午夜標記不能用 matchDayOf，否則會掉到前一個比賽日。 */
function taipeiYmd(ms: number): string {
  const d = new Date(ms + 8 * 3600_000);
  return d.toISOString().slice(0, 10);
}

/** 主辦判斷＋內部期閘門＋下架；回賽事文件。改規則與此共用，不另寫一份。 */
export async function hostComp(
  deps: CpDeps, tx: Transaction, caller: Caller, gate: GateResult, cid: string,
  opts?: { primaryOnly?: boolean }
): Promise<CompDoc> {
  const comp = await loadComp(deps, tx, cid);
  assertCompVisible(comp, gate);
  // 主辦判斷改用 hostAccess（一次同時得到「是不是主辦方」與「是不是主辦」，讀取次數不變）
  const access = await hostAccess(deps, tx, cid, comp, caller);
  if (opts?.primaryOnly && !access.primary) throw deny('NOT_PRIMARY_HOST');
  if (comp.hidden && !isAdmin(caller)) throw pre('COMPETITION_HIDDEN');
  if (comp.deletingAt) throw pre('COMPETITION_DELETING');
  assertNoWithdrawJob(comp);
  return comp;
}

/**
 * 已結束則擋下非管理員。
 * 寬限只給末場確認（endedBy:'confirm'）的 3 天。手動結束（host）與自動結束（auto）沒有寬限。
 * 管理員仍可改場次。重複手動結束不走這裡，由 endCompetition 另判。
 */
export function assertNotEnded(deps: CpDeps, comp: CompDoc, caller: Caller): void {
  if (!comp.endedAt || isAdmin(caller)) return;
  const graceOk = comp.endedBy === 'confirm'
    && deps.now().getTime() < comp.endedAt.toMillis() + SCHEDULE_LIMITS.endedGraceMs;
  if (!graceOk) throw pre('COMPETITION_ENDED');
}

/** 取消／結束／恢復的原因：既有單行清理，2～100 字，並走禁用詞。 */
function hostReasonOf(v: unknown, bannedWords: readonly string[]): string {
  const reason = requireLine(v, 'reason', 2, ACTION_REASON_MAX);
  if (findBannedWord(reason, bannedWords)) throw bad('BANNED_WORD', { field: 'reason' });
  return reason;
}

/**
 * 排賽程與清除賽程的前提：草稿或已發布。
 * 籤位模型 S2（設計書 §2.1、§2.2）拿掉「正式產生與清除必須已鎖定」（取代排賽程 1L 的 ROSTERS_NOT_LOCKED）：
 * 未鎖定產生的是待定場次，鎖定時才抽籤補位。
 */
function assertScheduleEditable(comp: CompDoc): void {
  if (!['draft', 'published'].includes(comp.status)) throw pre('STATUS_NOT_EDITABLE', { status: comp.status });
}

function assertResultEditable(comp: CompDoc): void {
  if (comp.status !== 'published') throw pre('STATUS_NOT_EDITABLE', { status: comp.status });
}

// ── 排賽程 ─────────────────────────────────────────────────────────────
function daysOf(v: unknown): PlanDay[] {
  if (!Array.isArray(v) || v.length < 1 || v.length > SCHEDULE_LIMITS.daysMax) {
    throw bad('FIELD_RANGE', { field: 'days', min: 1, max: SCHEDULE_LIMITS.daysMax });
  }
  return v.map((x, i) => {
    if (!x || typeof x !== 'object' || Array.isArray(x)) throw bad('FIELD_TYPE', { field: `days.${i}` });
    const o = x as Record<string, unknown>;
    onlyKeys(o, ['date', 'start', 'end']);
    for (const k of ['date', 'start', 'end'] as const) {
      if (typeof o[k] !== 'string') throw bad('FIELD_TYPE', { field: `days.${i}.${k}` });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(o.date as string)) throw bad('FIELD_FORMAT', { field: `days.${i}.date` });
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(o.start as string)) throw bad('FIELD_FORMAT', { field: `days.${i}.start` });
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(o.end as string)) throw bad('FIELD_FORMAT', { field: `days.${i}.end` });
    const day = { date: o.date as string, start: o.start as string, end: o.end as string };
    // 起點早於 05:00 一律拒。凌晨場請把前一天的 end 拉過午夜（end <= start）。
    // 前端文案留給 U7；這裡只在 details 帶 reason，錯誤代碼仍是 FIELD_RANGE。
    if (day.start < '05:00') {
      throw bad('FIELD_RANGE', { field: 'days', reason: 'startBeforeCutoff' });
    }
    // end <= start 視為隔天結束。總長不合、或起點已不早於隔天 05:00，回既有 FIELD_RANGE。
    // 窗可以晚於隔天 05:00 收（比賽可踢過切點）；開賽上限在 planRoundRobin 擋。
    if (civilYmd(day.date) && scheduleDayWindow(day.date, day.start, day.end) == null) {
      throw bad('FIELD_RANGE', { field: 'days' });
    }
    return day;
  });
}

function venueIdxOf(v: unknown, venueCount: number): number[] {
  if (!Array.isArray(v) || v.length < 1 || v.length > venueCount) throw bad('FIELD_RANGE', { field: 'venueIdx', min: 1, max: venueCount });
  const seen = new Set<number>();
  for (const x of v) {
    if (typeof x !== 'number' || !Number.isInteger(x) || x < 0 || x >= venueCount || seen.has(x)) {
      throw bad('FIELD_RANGE', { field: 'venueIdx', min: 0, max: venueCount - 1 });
    }
    seen.add(x);
  }
  return [...seen];
}

interface MatchRow { ref: DocumentReference; id: string; status: string; kickoffMs: number | null }

async function divisionMatches(deps: CpDeps, tx: Transaction, cid: string, dvId: string): Promise<MatchRow[]> {
  const snap = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/matches`)
    .where('divisionId', '==', dvId).select('status', 'kickoffAt').limit(SCHEDULE_LIMITS.matchesMax + 1));
  return snap.docs.map(d => ({
    ref: d.ref, id: d.id, status: String(d.get('status') ?? ''),
    kickoffMs: typeof d.get('kickoffAt')?.toMillis === 'function' ? d.get('kickoffAt').toMillis() : null
  }));
}

/** 讀出要改的摘要片（交易內先讀完），回傳「片 id → 目前條目表」。 */
async function readShards(deps: CpDeps, tx: Transaction, cid: string, ids: Iterable<string>) {
  const out = new Map<string, { ref: DocumentReference; m: Record<string, unknown> }>();
  for (const id of new Set(ids)) {
    const ref = deps.db.doc(`competitions/${cid}/summary/${id}`);
    const snap = await readDoc(deps, tx, ref);
    const m = snap.exists && snap.get('m') && typeof snap.get('m') === 'object' ? { ...(snap.get('m') as Record<string, unknown>) } : {};
    out.set(id, { ref, m });
  }
  return out;
}

function writeShards(tx: Transaction, shards: Map<string, { ref: DocumentReference; m: Record<string, unknown> }>): void {
  for (const { ref, m } of shards.values()) {
    if (Object.keys(m).length === 0) tx.delete(ref);
    else tx.set(ref, { m, updatedAt: FieldValue.serverTimestamp() });
  }
}

const SCHEDULE_KEYS = [
  'action', 'cid', 'dvId', 'legs', 'ranking', 'matchMinutes', 'bufferMinutes', 'minRestMinutes',
  'days', 'venueIdx', 'seed', 'dryRun', 'lockRosters', 'breakStart', 'breakEnd', 'breaks'
];

/** 休息／活動時段上限（站長 12-08）：每天 4 段、全部 20 段、名稱 1～10 字。 */
const BREAKS_PER_DAY_MAX = 4;
const BREAKS_MAX = 20;
const BREAK_LABEL_MAX = 10;

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** 午休（排賽程 1b，backend-design §3.1）：兩個都有或都沒有；格式同 days 的時間；開始要早於結束。 */
function breakOf(input: Record<string, unknown>): { breakStart: string; breakEnd: string } | null {
  const s = input.breakStart;
  const e = input.breakEnd;
  if (s == null && e == null) return null;
  if (s == null) throw bad('FIELD_REQUIRED', { field: 'breakStart' });
  if (e == null) throw bad('FIELD_REQUIRED', { field: 'breakEnd' });
  if (typeof s !== 'string') throw bad('FIELD_TYPE', { field: 'breakStart' });
  if (typeof e !== 'string') throw bad('FIELD_TYPE', { field: 'breakEnd' });
  if (!HHMM_RE.test(s)) throw bad('FIELD_FORMAT', { field: 'breakStart' });
  if (!HHMM_RE.test(e)) throw bad('FIELD_FORMAT', { field: 'breakEnd' });
  if (!(s < e)) throw bad('FIELD_RANGE', { field: 'break' });
  return { breakStart: s, breakEnd: e };
}

/**
 * 休息／活動時段（站長 12-08，design §1.1）：選填陣列，每段 { date, start, end, label }。
 * date 要是本次 days 之一；同日不重疊（首尾相接可以）；不必和當天比賽時段有交集（例如最後一場之後的頒獎）。
 * label 走單行清理＋禁用詞（公開賽程表會顯示）。空陣列等同沒給。回傳依日期、開始排序。
 */
function breaksOf(v: unknown, days: readonly PlanDay[], bannedWords: readonly string[]): StoredBreak[] {
  if (v == null) return [];
  if (!Array.isArray(v)) throw bad('FIELD_TYPE', { field: 'breaks' });
  if (v.length > BREAKS_MAX) throw bad('FIELD_RANGE', { field: 'breaks', max: BREAKS_MAX });
  const dates = new Set(days.map(d => d.date));
  const out = v.map((x, i): StoredBreak => {
    if (!x || typeof x !== 'object' || Array.isArray(x)) throw bad('FIELD_TYPE', { field: `breaks.${i}` });
    const o = x as Record<string, unknown>;
    onlyKeys(o, ['date', 'start', 'end', 'label']);
    for (const k of ['date', 'start', 'end'] as const) {
      if (typeof o[k] !== 'string') throw bad('FIELD_TYPE', { field: `breaks.${i}.${k}` });
    }
    const date = o.date as string;
    const start = o.start as string;
    const end = o.end as string;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw bad('FIELD_FORMAT', { field: `breaks.${i}.date` });
    if (!HHMM_RE.test(start)) throw bad('FIELD_FORMAT', { field: `breaks.${i}.start` });
    if (!HHMM_RE.test(end)) throw bad('FIELD_FORMAT', { field: `breaks.${i}.end` });
    if (!dates.has(date)) throw bad('FIELD_RANGE', { field: `breaks.${i}.date` });
    if (!(start < end)) throw bad('FIELD_RANGE', { field: `breaks.${i}` });
    const label = requireLine(o.label, `breaks.${i}.label`, 1, BREAK_LABEL_MAX);
    if (findBannedWord(label, bannedWords)) throw bad('BANNED_WORD', { field: `breaks.${i}.label` });
    return { date, start, end, label };
  });
  const sorted = sortBreaks(out);
  let count = 0;
  for (let i = 0; i < sorted.length; i += 1) {
    const cur = sorted[i]!;
    const prev = i > 0 ? sorted[i - 1]! : null;
    count = prev && prev.date === cur.date ? count + 1 : 1;
    if (count > BREAKS_PER_DAY_MAX) throw bad('FIELD_RANGE', { field: 'breaks', max: BREAKS_PER_DAY_MAX });
    if (prev && prev.date === cur.date && cur.start < prev.end) throw bad('FIELD_RANGE', { field: 'breaks', reason: 'overlap' });
  }
  return sorted;
}

/** dryRun 逐場清單上限（＝單組場次上限）。 */
const PREVIEW_ROWS_MAX = SCHEDULE_LIMITS.matchesMax;

export interface PreviewRow {
  no: number; r: number; at: number; vi: number;
  h: { sl: number; n?: string }; a: { sl: number; n?: string };
}

/**
 * dryRun 的逐場清單（schedule-plan 做法一）：只列已排進時段的場次，依開賽時間（同時再依場地、場次號）排序，最多 200 列。
 * names 有值（鎖定中、舊 draw 可沿用）才帶隊名 n；未補位只帶籤位 sl。
 */
function previewRows(matches: ReadonlyArray<{ matchNo: number; round: number; kickoffMs: number | null; venueIdx: number | null; home: { teamId: string }; away: { teamId: string } }>,
  names: ReadonlyMap<number, string> | null): PreviewRow[] {
  const rows: PreviewRow[] = [];
  for (const m of matches) {
    if (m.kickoffMs == null || m.venueIdx == null) continue;
    const a = slotOfPlanId(m.home.teamId);
    const b = slotOfPlanId(m.away.teamId);
    if (a == null || b == null) continue;
    const hn = names?.get(a);
    const an = names?.get(b);
    rows.push({
      no: m.matchNo, r: m.round, at: m.kickoffMs, vi: m.venueIdx,
      h: hn != null ? { sl: a, n: hn } : { sl: a },
      a: an != null ? { sl: b, n: an } : { sl: b }
    });
  }
  rows.sort((x, y) => x.at - y.at || x.vi - y.vi || x.no - y.no);
  return rows.slice(0, PREVIEW_ROWS_MAX);
}

/** 抽籤 seed：crypto.randomInt（設計書 sched-slot §2.3），範圍與排程 seed 相同。 */
export function newDrawSeed(): number {
  return randomInt(0, 2_147_483_647);
}

type RankingPreset = 'h2hFirst' | 'goalDiffFirst';
const rankingPresetOf = (v: unknown): RankingPreset => (v === 'goalDiffFirst' ? 'goalDiffFirst' : 'h2hFirst');

interface DrawDoc { seed: number; slots: string[]; drawnAt: unknown; by: 'lock' | 'generate' | 'shuffle'; fixed?: number[] }

/** 已存的 draw 是否可沿用（D3）：slots 是 n 個字串，集合等於目前核准報隊。 */
function reusableDraw(raw: unknown, n: number, teamIds: ReadonlySet<string>): DrawDoc | null {
  if (!raw || typeof raw !== 'object') return null;
  const d = raw as Record<string, unknown>;
  if (typeof d.seed !== 'number' || !Array.isArray(d.slots) || d.slots.length !== n) return null;
  const slots = d.slots as unknown[];
  if (!slots.every(id => typeof id === 'string' && teamIds.has(id))) return null;
  if (new Set(slots).size !== n) return null;
  return {
    seed: d.seed, slots: slots as string[], drawnAt: d.drawnAt ?? null, by: d.by === 'lock' || d.by === 'shuffle' ? d.by : 'generate',
    ...(Array.isArray(d.fixed) && d.fixed.every(x => Number.isInteger(x)) ? { fixed: d.fixed as number[] } : {})
  };
}

/** 交易內讀某組已核准報隊（limit n+1，投影 name、teamLogo），筆數必須等於 n，否則 SLOTS_UNFILLED。 */
async function approvedSlotTeams(deps: CpDeps, tx: Transaction, cid: string, dvId: string, n: number): Promise<SlotTeam[]> {
  const entries = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/entries`)
    .where('dvId', '==', dvId).where('status', '==', 'approved').select('name', 'teamLogo').limit(n + 1));
  if (entries.size !== n) throw pre('SLOTS_UNFILLED', { dvId, approved: entries.size, slots: n });
  // 隊徽在補位當下再跑 teamLogoOf（含白名單）。不合格寫 null。同一查詢多投影一欄，不加讀取。
  return entries.docs.map(d => ({
    enId: d.id,
    name: typeof d.get('name') === 'string' ? (d.get('name') as string) : '隊伍',
    logo: teamLogoOf(d.get('teamLogo'))
  }));
}

/** dryRun 用：鎖定中、舊 draw 集合仍等於目前核准報隊時，回「籤位 → 隊名」；不符合回 null（不丟錯）。 */
async function previewNames(deps: CpDeps, tx: Transaction, cid: string, dvId: string, n: number, rawDraw: unknown): Promise<Map<number, string> | null> {
  const entries = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/entries`)
    .where('dvId', '==', dvId).where('status', '==', 'approved').select('name').limit(n + 1));
  if (entries.size !== n) return null;
  const nameOf = new Map(entries.docs.map(d => [d.id, typeof d.get('name') === 'string' ? d.get('name') as string : '隊伍']));
  const prev = reusableDraw(rawDraw, n, new Set(nameOf.keys()));
  if (!prev) return null;
  return new Map(prev.slots.map((id, i) => [i + 1, nameOf.get(id)!]));
}

export async function generateSchedule(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, SCHEDULE_KEYS);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const dvId = requireId(input.dvId, DVID_RE, 'dvId');
  const legs = int(input.legs, 'legs', 1, 2) as 1 | 2;
  const ranking = requireEnum(input.ranking ?? 'h2hFirst', ['h2hFirst', 'goalDiffFirst'] as const, 'ranking');
  const matchMinutes = int(input.matchMinutes, 'matchMinutes', 5, 180);
  const bufferMinutes = int(input.bufferMinutes, 'bufferMinutes', 0, 60, 0);
  const minRestMinutes = int(input.minRestMinutes, 'minRestMinutes', 0, 240, 0);
  const days = daysOf(input.days);
  const seed = input.seed == null ? Math.floor(Math.random() * 2_147_483_647) : int(input.seed, 'seed', 0, 2_147_483_647);
  if (input.dryRun != null && typeof input.dryRun !== 'boolean') throw bad('FIELD_TYPE', { field: 'dryRun' });
  const dryRun = input.dryRun === true;
  // 籤位模型 S2：lockRosters 旗標忽略（產生不再鎖定），仍接受並驗型別，讓 S2 前的前端照常呼叫（設計書 §2.1）
  if (input.lockRosters != null && typeof input.lockRosters !== 'boolean') throw bad('FIELD_TYPE', { field: 'lockRosters' });
  // 抽籤 seed 在交易外取一次：交易重試時同一次呼叫的抽籤結果不變
  const drawSeed = dryRun ? 0 : newDrawSeed();
  const brk = breakOf(input);
  const breaks = breaksOf(input.breaks, days, gate.bannedWords);
  // 新舊兩種時段互斥：同時給拒絕（舊前端只送 breakStart／breakEnd，新前端只送 breaks）
  if (brk && breaks.length > 0) throw bad('FIELD_RANGE', { field: 'breaks', reason: 'exclusive' });

  return deps.db.runTransaction(async tx => {
    const comp = await hostComp(deps, tx, caller, gate, cid);
    assertNotEnded(deps, comp, caller);
    assertScheduleEditable(comp);
    const venues = Array.isArray(comp.venues) ? (comp.venues as Array<{ name?: unknown }>) : [];
    const venueIdx = venueIdxOf(input.venueIdx, venues.length);
    const firstYmd = taipeiYmd(comp.firstMatchAt.toMillis());
    const lastYmd = taipeiYmd(comp.lastMatchAt.toMillis());
    days.forEach((d, i) => {
      if (d.date < firstYmd || d.date > lastYmd) throw bad('SCHEDULE_OUT_OF_RANGE', { field: `days.${i}.date`, min: firstYmd, max: lastYmd });
    });

    const dvRef = deps.db.doc(`competitions/${cid}/divisions/${dvId}`);
    const dv = await readDoc(deps, tx, dvRef);
    if (!dv.exists) throw new CpError('not-found', 'DIVISION_NOT_FOUND');
    // 籤位數 N＝報隊上限 maxTeams（不再看核准數）；排程只支援 2～16（§3.1111 第 3 點）
    const rawMax = dv.get('maxTeams');
    const n = typeof rawMax === 'number' && Number.isInteger(rawMax) ? rawMax : 0;
    if (n < SCHEDULE_LIMITS.teamsMin || n > SCHEDULE_LIMITS.teamsMax) {
      throw pre('TEAMS_RANGE', { count: n, min: SCHEDULE_LIMITS.teamsMin, max: SCHEDULE_LIMITS.teamsMax });
    }
    const matchCount = legs * n * (n - 1) / 2;
    if (matchCount > SCHEDULE_LIMITS.matchesMax) throw pre('TOO_MANY_MATCHES', { count: matchCount, max: SCHEDULE_LIMITS.matchesMax });
    const old = await divisionMatches(deps, tx, cid, dvId);
    if (old.some(m => !EDITABLE_SCHEDULE.includes(m.status))) throw pre('RESULTS_EXIST');
    const approved = typeof dv.get('approvedCount') === 'number' ? dv.get('approvedCount') as number : 0;
    // 試算與正式產生都帶同一套占用
    const occupied = await venueBusyByOthers(deps, tx, cid, dvId, days, bufferMinutes, new Set(old.map(m => m.id)));

    let plan;
    try {
      plan = planRoundRobin({
        dvId, teams: slotTeams(n), legs, matchMinutes, bufferMinutes, minRestMinutes, days,
        venues: venueIdx.map(i => ({ venueIdx: i, name: String(venues[i]?.name ?? `場地 ${i + 1}`) })),
        playersOnField: Number(dv.get('playersOnField')) || 5, seed, utcOffset: UTC_OFFSET,
        ...(brk ?? {}),
        ...(breaks.length > 0 ? { breaks: breaks.map(({ date, start, end }) => ({ date, start, end })) } : {}),
        occupied
      });
    } catch (e) {
      if (e instanceof RangeError) throw bad('FIELD_RANGE', { field: e.message || 'schedule' });
      throw e;
    }
    const preview = {
      dvId, seed, matchCount: plan.matchCount, unplacedCount: plan.unplacedCount,
      daysUsed: plan.daysUsed, perTeam: legs * (n - 1), teamCount: n, approved
    };
    const prevSchedule = dv.get('schedule');
    if (dryRun) {
      // 鎖定中而且舊 draw 可沿用（D3）時，正式產生會沿用同一組籤位 → 清單帶隊名；其他情況只帶籤位。
      // 只有「鎖定中＋有舊 draw」才多讀一次核准報隊（≤17 讀），不合就不帶隊名、不回錯（正式產生時才判 SLOTS_UNFILLED）
      const names = comp.rostersLockedAt && prevSchedule?.draw ? await previewNames(deps, tx, cid, dvId, n, prevSchedule.draw) : null;
      return {
        ...preview, dryRun: true, perDay: plan.perDay, rows: previewRows(plan.matches, names),
        ...(breaks.length > 0 ? { breaks } : {})
      };
    }
    if (plan.unplacedCount > 0) throw pre('SCHEDULE_UNPLACED', { count: plan.unplacedCount });

    const now = FieldValue.serverTimestamp();
    // 已鎖定：同一筆交易直接補位（§2.1）。核准數必須等於 N；舊 draw 集合不變就沿用（D3），否則重抽
    const locked = !!comp.rostersLockedAt;
    let draw: DrawDoc | null = null;
    let drawReused = false;
    let order: SlotTeam[] = [];
    let drawIgnored: string[] = [];
    if (locked) {
      const teams = await approvedSlotTeams(deps, tx, cid, dvId, n);
      const byId = new Map(teams.map(t => [t.enId, t]));
      const prevDraw = reusableDraw(prevSchedule?.draw, n, new Set(byId.keys()));
      if (prevDraw) {
        draw = prevDraw;
        drawReused = true;
        order = prevDraw.slots.map(id => byId.get(id)!);
      } else {
        const placed = placeSlots(teams, dv.get('preSlots'), n, drawSeed);
        order = placed.order;
        draw = { seed: drawSeed, slots: order.map(t => t.enId), drawnAt: now, by: 'generate', ...(placed.fixed.length ? { fixed: placed.fixed } : {}) };
        drawIgnored = placed.ignored;
      }
    }
    const bySlot = locked ? new Map(order.map((t, i) => [i + 1, t])) : null;

    const docs = plan.matches.map(m => {
      const mtId = newId('mt');
      const a = slotOfPlanId(m.home.teamId);
      const b = slotOfPlanId(m.away.teamId);
      if (a == null || b == null) throw new Error('generateSchedule: plan side is not a slot');
      const { kickoffMs, ...rest } = publicMatchDoc(m, { mtId, dvId }) as Record<string, unknown> & { kickoffMs: number | null };
      return {
        mtId, kickoffMs,
        data: { ...rest, ...slotSides(a, b, bySlot), slots: [a, b], kickoffAt: kickoffMs == null ? null : ts(kickoffMs), updatedAt: now }
      };
    });
    const shardIds = [
      ...old.map(m => summaryShardIdOf(m.kickoffMs, UTC_OFFSET)),
      ...docs.map(d => summaryShardIdOf(d.kickoffMs, UTC_OFFSET))
    ];
    const shards = await readShards(deps, tx, cid, shardIds);
    // Firestore 單一交易最多 500 筆寫入：舊場次刪除＋新場次＋摘要片＋積分（建立或刪除）＋組別＋稽核＋賽事。
    // 改期把舊場次散到很多天後直接重排可能超過（Grok 審查 P1-1）→ 失敗關閉，請主辦先清除賽程再排。
    // 鎖定中直接補位不多寫：補好的隊伍直接寫進新建的場次（§2.1）
    const writeCount = old.length + docs.length + new Set(shardIds).size + 4;
    if (writeCount > 490) throw pre('SCHEDULE_REPLACE_TOO_LARGE', { writes: writeCount });
    const sRef = standingRef(deps, cid, dvId, 'group', 'A');
    const prevStanding = await readDoc(deps, tx, sRef);
    const prevStandingVersion = prevStanding.exists && typeof prevStanding.get('version') === 'number' ? prevStanding.get('version') as number : 0;

    // ── 寫入（交易內全部讀完之後）──
    for (const m of old) {
      tx.delete(m.ref);
      const s = shards.get(summaryShardIdOf(m.kickoffMs, UTC_OFFSET));
      if (s) delete s.m[m.id];
    }
    for (const d of docs) {
      tx.create(deps.db.doc(`competitions/${cid}/matches/${d.mtId}`), d.data);
      shards.get(summaryShardIdOf(d.kickoffMs, UTC_OFFSET))!.m[d.mtId] = summaryEntryOf(d.data, d.kickoffMs);
    }
    writeShards(tx, shards);
    const groups = draw ? [{ groupId: 'A', teamIds: [...draw.slots] }] : null;
    if (groups) {
      const names = Object.fromEntries(order.map(t => [t.enId, t.name]));
      const divisionName = typeof dv.get('name') === 'string' ? dv.get('name') as string : '';
      // 組別這筆交易已經讀過。零積分榜用這份文件解析，不再用 rankingRuleOf。不另讀。
      const divisionRaw = (dv.data() ?? {}) as Record<string, unknown>;
      tx.set(sRef, zeroStandingDoc(cid, dvId, groups[0].teamIds, names, divisionRaw, ranking, prevStandingVersion, divisionName));
    } else if (prevStanding.exists) {
      // 未補位不建積分榜（§1.4）；舊賽程留下的積分榜一併刪掉
      tx.delete(sRef);
    }
    // 末場確認造成的結束（例如另一組別先打完）在新排賽程時解除（Opus 終審 P1-1 (b)）
    // K3：同一筆更新清掉冠軍名，避免留下過期隊名。不另讀。
    if (comp.endedAt && comp.endedBy === 'confirm') {
      tx.update(deps.db.doc(`competitions/${cid}`), {
        endedAt: null, endedBy: null, champions: FieldValue.delete(), stateVersion: FieldValue.increment(1), updatedAt: now
      });
    }
    tx.update(dvRef, {
      schedule: {
        mode: 'slot', slotCount: n,
        format: 'roundRobin', legs, ranking, matchMinutes, bufferMinutes, minRestMinutes, seed,
        ...(brk ?? {}),
        ...(breaks.length > 0 ? { breaks } : {}),
        ...(groups && draw ? { groups, draw } : {}),
        matchCount: plan.matchCount,
        version: (typeof prevSchedule?.version === 'number' ? prevSchedule.version : 0) + 1,
        generatedAt: now
      },
      updatedAt: now
    });
    writeAudit(deps, tx, cid, caller, 'generateSchedule', {
      dvId, matchCount: plan.matchCount, replaced: old.length, seed, slotCount: n, filled: locked,
      // 三方審 P2-1：記下籤位順序（index 0＝籤位 1），解鎖刪掉 draw 後仍可事後核對抽籤
      ...(draw ? { drawSeed: draw.seed, drawReused, drawSlots: draw.slots } : {}),
      ...(draw?.fixed?.length ? { drawFixed: draw.fixed } : {}),
      ...(drawIgnored.length ? { drawIgnored } : {})
    });
    return { ...preview, dryRun: false, filled: locked };
    // 試算用唯讀交易（同 auto-end.ts）：報名期間也能試算，不對組別與報隊文件上寫鎖，結構上也保證不寫入（Opus 審 P3-1）
  }, dryRun ? { readOnly: true } : {});
}

/** 某組全部場次（完整文件；補位、清隊要改 home/away 與摘要）。上限 200＋1。 */
async function divisionMatchDocs(deps: CpDeps, tx: Transaction, cid: string, dvId: string) {
  const snap = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/matches`)
    .where('divisionId', '==', dvId).limit(SCHEDULE_LIMITS.matchesMax + 1));
  return snap.docs;
}

function slotScheduleOf(dv: DocumentSnapshot): { n: number; draw: unknown; ranking: RankingPreset } | null {
  const s = dv.get('schedule');
  if (!s || typeof s !== 'object' || (s as Record<string, unknown>).mode !== 'slot') return null;
  const o = s as Record<string, unknown>;
  const n = typeof o.slotCount === 'number' && Number.isInteger(o.slotCount) ? o.slotCount : 0;
  return { n, draw: o.draw ?? null, ranking: rankingPresetOf(o.ranking) };
}

/**
 * 籤位模型 §2.3 階段 B：一組補位（一筆交易，讀完再寫）。呼叫端已驗賽事已鎖定、未在刪除。
 * 不是 slot 模式、或已經有 draw（別人補完）→ 不寫任何東西，回 filled:false。
 * 預貼籤位（preSlots）先放、其餘抽籤；沒有預貼時與 drawSlots 相同。
 * 寫入：該組每場 home/away/teamIds（rev+1）、摘要片、零分積分榜、schedule.groups＋schedule.draw、稽核 fillSlots。
 * 寫入數 ≤ 200 場＋≤14 片＋3。
 */
export async function fillDivisionInTx(
  deps: CpDeps, tx: Transaction, cid: string, dvId: string, caller: Caller, seed: number
): Promise<{ dvId: string; filled: boolean }> {
  const dvRef = deps.db.doc(`competitions/${cid}/divisions/${dvId}`);
  const dv = await readDoc(deps, tx, dvRef);
  if (!dv.exists) return { dvId, filled: false };
  const sched = slotScheduleOf(dv);
  if (!sched || sched.draw) return { dvId, filled: false };
  const n = sched.n;
  if (n < SCHEDULE_LIMITS.teamsMin || n > SCHEDULE_LIMITS.teamsMax) {
    throw pre('TEAMS_RANGE', { count: n, min: SCHEDULE_LIMITS.teamsMin, max: SCHEDULE_LIMITS.teamsMax });
  }
  const ms = await divisionMatchDocs(deps, tx, cid, dvId);
  if (ms.some(m => !EDITABLE_SCHEDULE.includes(String(m.get('status') ?? '')))) throw pre('RESULTS_EXIST');
  const teams = await approvedSlotTeams(deps, tx, cid, dvId, n);
  const placed = placeSlots(teams, dv.get('preSlots'), n, seed);
  const order = placed.order;
  const bySlot = new Map(order.map((t, i) => [i + 1, t]));
  const shards = await readShards(deps, tx, cid, ms.map(m => summaryShardIdOf(kickoffMsOf(m), UTC_OFFSET)));
  const sRef = standingRef(deps, cid, dvId, 'group', 'A');
  const prevStanding = await readDoc(deps, tx, sRef);
  const prevStandingVersion = prevStanding.exists && typeof prevStanding.get('version') === 'number' ? prevStanding.get('version') as number : 0;

  const now = FieldValue.serverTimestamp();
  for (const m of ms) {
    const pair = matchSlotsOf(m.get('slots'), n);
    if (!pair) throw new Error('fillSlots: match without valid slots');
    const sides = slotSides(pair[0], pair[1], bySlot);
    tx.update(m.ref, { ...sides, rev: FieldValue.increment(1), updatedAt: now });
    const k = kickoffMsOf(m);
    const s = shards.get(summaryShardIdOf(k, UTC_OFFSET));
    if (s) s.m[m.id] = summaryEntryOf({ ...(m.data() ?? {}), ...sides }, k);
  }
  writeShards(tx, shards);
  const slots = order.map(t => t.enId);
  const names = Object.fromEntries(order.map(t => [t.enId, t.name]));
  const divisionName = typeof dv.get('name') === 'string' ? dv.get('name') as string : '';
  tx.set(sRef, {
    ...zeroStandingDoc(cid, dvId, slots, names, (dv.data() ?? {}) as Record<string, unknown>, sched.ranking, prevStandingVersion, divisionName),
    computedBy: 'cpEntry:lockRosters'
  });
  tx.update(dvRef, {
    'schedule.groups': [{ groupId: 'A', teamIds: slots }],
    'schedule.draw': { seed, slots, drawnAt: now, by: 'lock', ...(placed.fixed.length ? { fixed: placed.fixed } : {}) },
    updatedAt: now
  });
  writeAudit(deps, tx, cid, caller, 'fillSlots', { dvId, seed, slots, ...(placed.fixed.length ? { fixed: placed.fixed } : {}), ...(placed.ignored.length ? { ignored: placed.ignored } : {}) });
  return { dvId, filled: true };
}

/**
 * 籤位模型 §2.4 階段 1：一組清隊（一筆交易）。只清隊伍：場次 home/away 回到未補位、teamIds:[]（rev+1）、
 * 摘要片同步、刪積分榜、刪 schedule.groups 與 schedule.draw、稽核 unfillSlots。
 * 時間、場地、officials、staff 的 matchIds 都不動。不是 slot 模式或沒有 draw → 不寫，回 unfilled:false。
 */
export async function unfillDivisionInTx(
  deps: CpDeps, tx: Transaction, cid: string, dvId: string, caller: Caller
): Promise<{ dvId: string; unfilled: boolean; matches: number }> {
  const dvRef = deps.db.doc(`competitions/${cid}/divisions/${dvId}`);
  const dv = await readDoc(deps, tx, dvRef);
  if (!dv.exists) return { dvId, unfilled: false, matches: 0 };
  const sched = slotScheduleOf(dv);
  if (!sched || !sched.draw) return { dvId, unfilled: false, matches: 0 };
  const ms = await divisionMatchDocs(deps, tx, cid, dvId);
  if (ms.some(m => !EDITABLE_SCHEDULE.includes(String(m.get('status') ?? '')))) throw pre('RESULTS_EXIST');
  const shards = await readShards(deps, tx, cid, ms.map(m => summaryShardIdOf(kickoffMsOf(m), UTC_OFFSET)));

  const now = FieldValue.serverTimestamp();
  for (const m of ms) {
    const pair = matchSlotsOf(m.get('slots'), sched.n);
    if (!pair) throw new Error('unfillSlots: match without valid slots');
    const sides = slotSides(pair[0], pair[1], null);
    tx.update(m.ref, { ...sides, rev: FieldValue.increment(1), updatedAt: now });
    const k = kickoffMsOf(m);
    const s = shards.get(summaryShardIdOf(k, UTC_OFFSET));
    if (s) s.m[m.id] = summaryEntryOf({ ...(m.data() ?? {}), ...sides }, k);
  }
  writeShards(tx, shards);
  tx.delete(standingRef(deps, cid, dvId, 'group', 'A'));
  tx.update(dvRef, { 'schedule.groups': FieldValue.delete(), 'schedule.draw': FieldValue.delete(), updatedAt: now });
  // 三方審 P2-1：draw 這裡會被刪掉，稽核留下被丟掉的 seed 與籤位順序
  const dropped = sched.draw as { seed?: unknown; slots?: unknown };
  writeAudit(deps, tx, cid, caller, 'unfillSlots', {
    dvId, matches: ms.length,
    ...(typeof dropped.seed === 'number' ? { droppedSeed: dropped.seed } : {}),
    ...(Array.isArray(dropped.slots) ? { droppedSlots: dropped.slots.filter((x): x is string => typeof x === 'string') } : {})
  });
  return { dvId, unfilled: true, matches: ms.length };
}

/**
 * 清除一組賽程的交易本體（讀完再寫）：讀組別、該組場次（有結果就 RESULTS_EXIST）、摘要片；
 * 刪場次與摘要條目、刪 A 組積分榜、刪 divisions.schedule、寫 clearSchedule 稽核。
 * cpHost clearSchedule 與 cpEntry unlockRosters（清空賽程再解鎖，排賽程 1L）共用；閘門由呼叫端在呼叫前完成。
 * via：稽核多帶來源（只有 unlockRosters 帶）。skipEmpty：該組沒有場次就不寫任何東西（unlockRosters 重按時可接續）。
 */
export async function clearDivisionInTx(
  deps: CpDeps, tx: Transaction, cid: string, dvId: string, caller: Caller,
  opts: { via?: string; skipEmpty?: boolean } = {}
): Promise<{ dvId: string; removed: number }> {
  const dvRef = deps.db.doc(`competitions/${cid}/divisions/${dvId}`);
  const dv = await readDoc(deps, tx, dvRef);
  if (!dv.exists) throw new CpError('not-found', 'DIVISION_NOT_FOUND');
  const old = await divisionMatches(deps, tx, cid, dvId);
  if (old.some(m => !EDITABLE_SCHEDULE.includes(m.status))) throw pre('RESULTS_EXIST');
  if (opts.skipEmpty && old.length === 0) return { dvId, removed: 0 };
  const shards = await readShards(deps, tx, cid, old.map(m => summaryShardIdOf(m.kickoffMs, UTC_OFFSET)));
  for (const m of old) {
    tx.delete(m.ref);
    const s = shards.get(summaryShardIdOf(m.kickoffMs, UTC_OFFSET));
    if (s) delete s.m[m.id];
  }
  writeShards(tx, shards);
  tx.delete(standingRef(deps, cid, dvId, 'group', 'A'));
  tx.update(dvRef, { schedule: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() });
  writeAudit(deps, tx, cid, caller, 'clearSchedule', { dvId, removed: old.length, ...(opts.via ? { via: opts.via } : {}) });
  return { dvId, removed: old.length };
}

export async function clearSchedule(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'dvId']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const dvId = requireId(input.dvId, DVID_RE, 'dvId');
  return deps.db.runTransaction(async tx => {
    const comp = await hostComp(deps, tx, caller, gate, cid);
    assertNotEnded(deps, comp, caller);
    assertScheduleEditable(comp);
    return clearDivisionInTx(deps, tx, cid, dvId, caller);
  });
}

// ── 籤位模型 S3：對調籤位、改隊數 ──────────────────────────────────────
type TeamSide = { teamId: string; name: unknown; logo: unknown };

/**
 * cpHost swapSlots（設計書 sched-slot §2.5）：已鎖定、已補位的組，把籤位 a、b 的隊伍對調。
 * 籤位綁在場次上不變，所以只改隊伍欄位：有 a 或 b 的場次把該側換成另一隊；a 對 b 那一場主客隊伍互換，
 * 籤位與主客位置不變。時間、場地、officials 都不動（撞場鍵是籤位，不必重查）。
 * 牽涉兩籤位的每一場都要是 scheduled／postponed（否則 SLOT_HAS_RESULT）。version＝schedule.version 樂觀鎖。
 * 一併改 draw.slots、schedule.groups[0].teamIds、schedule.version+1，交易內重算該組積分榜（applyStanding，與觸發器同形狀），
 * 稽核 swapSlots {dvId, a, b}。寫入 ≤ 2·legs·(N−1) 場＋摘要片＋積分榜＋組別＋稽核。
 */
export async function swapSlots(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'dvId', 'slotA', 'slotB', 'version']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const dvId = requireId(input.dvId, DVID_RE, 'dvId');
  const a = int(input.slotA, 'slotA', 1, SCHEDULE_LIMITS.teamsMax);
  const b = int(input.slotB, 'slotB', 1, SCHEDULE_LIMITS.teamsMax);
  if (a === b) throw bad('FIELD_RANGE', { field: 'slotB' });
  const version = int(input.version, 'version', 0, 1_000_000);
  return deps.db.runTransaction(async tx => {
    const comp = await hostComp(deps, tx, caller, gate, cid);
    assertNotEnded(deps, comp, caller);
    assertScheduleEditable(comp);
    if (!comp.rostersLockedAt) throw pre('ROSTERS_NOT_LOCKED');
    const dvRef = deps.db.doc(`competitions/${cid}/divisions/${dvId}`);
    const dv = await readDoc(deps, tx, dvRef);
    if (!dv.exists) throw new CpError('not-found', 'DIVISION_NOT_FOUND');
    const sched = slotScheduleOf(dv);
    const draw = sched?.draw as { slots?: unknown } | null | undefined;
    const raw = Array.isArray(draw?.slots) ? (draw.slots as unknown[]) : null;
    if (!sched || !raw || raw.length !== sched.n || !raw.every(x => typeof x === 'string')) throw pre('SLOTS_NOT_FILLED');
    const slots = raw as string[];
    const curVersion = typeof dv.get('schedule.version') === 'number' ? dv.get('schedule.version') as number : 0;
    if (curVersion !== version) throw pre('SCHEDULE_CHANGED', { version: curVersion });
    if (a > sched.n || b > sched.n) throw bad('FIELD_RANGE', { field: a > sched.n ? 'slotA' : 'slotB', min: 1, max: sched.n });
    const ms = await divisionMatchDocs(deps, tx, cid, dvId);
    // 每個籤位目前的隊伍資料（取自場次；名稱與隊徽沿用補位時寫進場次的值）
    const sideOfSlot = new Map<number, TeamSide>();
    const touched: Array<{ m: DocumentSnapshot; pair: [number, number] }> = [];
    for (const m of ms) {
      const pair = matchSlotsOf(m.get('slots'), sched.n);
      // 三方審 B1：場次沒有合法籤位＝資料和 slot 模式不一致，照契約回 SLOTS_NOT_FILLED（不是 internal）
      if (!pair) throw pre('SLOTS_NOT_FILLED');
      for (const [k, side] of [[pair[0], 'home'], [pair[1], 'away']] as const) {
        const t = m.get(side) as Record<string, unknown> | undefined;
        if (!sideOfSlot.has(k) && t && typeof t.teamId === 'string') sideOfSlot.set(k, { teamId: t.teamId, name: t.name ?? null, logo: t.logo ?? null });
      }
      if (pair.includes(a) || pair.includes(b)) {
        if (!EDITABLE_SCHEDULE.includes(String(m.get('status') ?? ''))) throw pre('SLOT_HAS_RESULT', { mtId: m.id });
        touched.push({ m, pair });
      }
    }
    const ta = sideOfSlot.get(a);
    const tb = sideOfSlot.get(b);
    // I3：場次上的隊伍必須和 draw.slots 一致；不一致代表資料毀損，不動
    if (!ta || !tb || ta.teamId !== slots[a - 1] || tb.teamId !== slots[b - 1]) throw pre('SLOTS_NOT_FILLED');
    // 三方審 B1：要改寫的場次裡，對方籤位也必須有隊伍（資料毀損時不拋 TypeError）
    for (const t of touched) for (const k of t.pair) if (!sideOfSlot.has(k)) throw pre('SLOTS_NOT_FILLED');
    const swapped = (k: number): TeamSide => (k === a ? tb : k === b ? ta : sideOfSlot.get(k)!);
    const shards = await readShards(deps, tx, cid, touched.map(t => summaryShardIdOf(kickoffMsOf(t.m), UTC_OFFSET)));
    const sRef = standingRef(deps, cid, dvId, 'group', 'A');
    const prevStanding = await readDoc(deps, tx, sRef);

    // ── 寫入（交易內全部讀完之後）──
    const now = FieldValue.serverTimestamp();
    const newSlots = slots.map((id, i) => (i + 1 === a ? slots[b - 1] : i + 1 === b ? slots[a - 1] : id));
    const changed = new Map<string, Record<string, unknown>>();
    for (const { m, pair } of touched) {
      const h = swapped(pair[0]);
      const w = swapped(pair[1]);
      const sides = {
        home: { teamId: h.teamId, name: h.name, logo: h.logo, slot: pair[0] },
        away: { teamId: w.teamId, name: w.name, logo: w.logo, slot: pair[1] },
        teamIds: [h.teamId, w.teamId]
      };
      tx.update(m.ref, { ...sides, rev: FieldValue.increment(1), updatedAt: now });
      changed.set(m.id, sides);
      const k = kickoffMsOf(m);
      const sh = shards.get(summaryShardIdOf(k, UTC_OFFSET));
      if (sh) sh.m[m.id] = summaryEntryOf({ ...(m.data() ?? {}), ...sides }, k);
    }
    writeShards(tx, shards);
    // 積分榜：用對調後的場次重算。兩籤位的場次都未開賽、不計分；其他籤位已有結果時照算（不硬寫零分）。
    // 形狀與觸發器 recomputeStanding 相同（applyStanding），保留同分裁定。
    const all = ms.map(m => ({ matchId: m.id, ...(m.data() ?? {}), ...(changed.get(m.id) ?? {}) }) as unknown as MatchLike);
    const names: Record<string, string> = {};
    for (const t of sideOfSlot.values()) names[t.teamId] = typeof t.name === 'string' ? t.name : '';
    const prevData = prevStanding.exists ? (prevStanding.data() as Partial<StandingDoc>) : null;
    applyStanding(tx, sRef, {
      cid, dvId, stageId: 'group', groupId: 'A', teamIds: newSlots, matches: all,
      division: (dv.data() ?? {}) as Record<string, unknown>,
      divisionName: typeof dv.get('name') === 'string' ? dv.get('name') as string : '',
      computedBy: 'cpHost:swapSlots',
      prev: standingPrevOf(prevData),
      names
    });
    tx.update(dvRef, {
      'schedule.draw.slots': newSlots,
      'schedule.groups': [{ groupId: 'A', teamIds: newSlots }],
      'schedule.version': curVersion + 1,
      updatedAt: now
    });
    writeAudit(deps, tx, cid, caller, 'swapSlots', { dvId, a, b });
    return { dvId, version: curVersion + 1 };
  });
}

/**
 * cpHost shuffleSlots（賽程管理「隨機抽籤」，站長 12-09；時機選 A：本組沒有任何比賽結果就能抽）。
 * phase 是前端看到的階段（'pre'｜'drawn'），與名單鎖定狀態不符回 ROSTERS_LOCKED／ROSTERS_NOT_LOCKED。
 * 抽籤 seed 在交易外取（交易重試時結果不變），稽核記下 seed 與結果，事後可核對。
 * - 未鎖定：前提與 cpEntry assignSlot 相同（已發布、未下架、未結束、未鎖定、首場前、2～16 籤、slot 模式或還沒排賽程）。
 *   本組核准隊與空位一起洗牌，核准隊拿到的籤位整份覆寫 preSlots（核准不足 N 時其餘留未指定）、preSlotsVer+1。
 *   ver＝preSlotsVer（不符 PRESLOT_CHANGED）。不碰場次。
 * - 已鎖定、已補位：本組每場都要 scheduled／postponed（否則 RESULTS_EXIST）。重抽 draw（不看預貼），
 *   同交易改寫每場隊伍（rev+1）、摘要片、零分積分榜、schedule.groups／draw、schedule.version+1。
 *   ver＝schedule.version（不符 SCHEDULE_CHANGED）。寫入量與鎖定補位相同（≤200 場＋≤14 片＋3）。
 * - 已鎖定但還沒補位：SLOTS_NOT_FILLED（照舊在報隊管理繼續抽籤）。
 * 稽核 shuffleSlots {dvId, phase, seed, preSlots|slots}。
 */
export async function shuffleSlots(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'dvId', 'phase', 'ver']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const dvId = requireId(input.dvId, DVID_RE, 'dvId');
  // Opus 審 P2-1：前端看到的階段一起送。兩個版號都從小整數起算，只比 ver 會讓過期頁面在別人鎖定／解鎖後抽到另一個階段
  const phase = requireEnum(input.phase, ['pre', 'drawn'] as const, 'phase');
  const ver = int(input.ver, 'ver', 0, 1_000_000);
  const seed = newDrawSeed();
  return deps.db.runTransaction(async tx => {
    const comp = await hostComp(deps, tx, caller, gate, cid);
    assertNotEnded(deps, comp, caller);
    assertScheduleEditable(comp);
    const dvRef = deps.db.doc(`competitions/${cid}/divisions/${dvId}`);
    const dv = await readDoc(deps, tx, dvRef);
    if (!dv.exists) throw new CpError('not-found', 'DIVISION_NOT_FOUND');
    if (dv.get('removingAt') != null) throw pre('DIVISION_REMOVING');
    const now = FieldValue.serverTimestamp();

    if (phase === 'pre' && comp.rostersLockedAt) throw pre('ROSTERS_LOCKED');
    if (phase === 'drawn' && !comp.rostersLockedAt) throw pre('ROSTERS_NOT_LOCKED');
    if (!comp.rostersLockedAt) {
      // 與 assignSlot 的 assertRosterPhase 同一組前提（hidden、刪除中、退件工作已由 hostComp 擋）
      if (comp.status !== 'published') throw pre('COMPETITION_NOT_OPEN', { status: comp.status });
      if (comp.hidden) throw pre('COMPETITION_HIDDEN');
      if (comp.endedAt) throw pre('COMPETITION_CLOSED');
      if (deps.now().getTime() >= comp.firstMatchAt.toMillis()) throw pre('COMPETITION_STARTED');
      const maxTeams = dv.get('maxTeams');
      const n = typeof maxTeams === 'number' && Number.isInteger(maxTeams) ? maxTeams : 0;
      if (n < SCHEDULE_LIMITS.teamsMin || n > SCHEDULE_LIMITS.teamsMax) {
        throw pre('TEAMS_RANGE', { count: n, min: SCHEDULE_LIMITS.teamsMin, max: SCHEDULE_LIMITS.teamsMax });
      }
      const sched = dv.get('schedule');
      if (sched != null && (typeof sched !== 'object' || (sched as Record<string, unknown>).mode !== 'slot')) throw pre('SLOT_MODE_REQUIRED');
      const rawVer = dv.get('preSlotsVer');
      const curVer = typeof rawVer === 'number' && Number.isInteger(rawVer) ? rawVer : 0;
      if (curVer !== ver) throw pre('PRESLOT_CHANGED', { ver: curVer });
      const entries = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/entries`)
        .where('dvId', '==', dvId).where('status', '==', 'approved').select('dvId').limit(n + 1));
      if (entries.size > n) throw pre('SLOTS_UNFILLED', { dvId, approved: entries.size, slots: n });
      // 核准隊＋空位（enId 用不會撞到報隊 id 的 '~'）一起洗牌：第 i 個是籤位 i+1
      const pool = [
        ...entries.docs.map(d => ({ enId: d.id })),
        ...Array.from({ length: n - entries.size }, (_, i) => ({ enId: `~${String(i).padStart(2, '0')}` }))
      ];
      const next: Record<string, string> = {};
      drawSlots(pool, seed).forEach((t, i) => { if (!t.enId.startsWith('~')) next[String(i + 1)] = t.enId; });
      tx.update(dvRef, { preSlots: next, preSlotsVer: curVer + 1, updatedAt: now });
      writeAudit(deps, tx, cid, caller, 'shuffleSlots', { dvId, phase: 'pre', seed, preSlots: next });
      return { dvId, phase: 'pre' as const, preSlots: next, ver: curVer + 1 };
    }

    const sched = slotScheduleOf(dv);
    if (!sched || !sched.draw) throw pre('SLOTS_NOT_FILLED');
    const curVersion = typeof dv.get('schedule.version') === 'number' ? dv.get('schedule.version') as number : 0;
    if (curVersion !== ver) throw pre('SCHEDULE_CHANGED', { version: curVersion });
    const n = sched.n;
    if (n < SCHEDULE_LIMITS.teamsMin || n > SCHEDULE_LIMITS.teamsMax) {
      throw pre('TEAMS_RANGE', { count: n, min: SCHEDULE_LIMITS.teamsMin, max: SCHEDULE_LIMITS.teamsMax });
    }
    const ms = await divisionMatchDocs(deps, tx, cid, dvId);
    if (ms.some(m => !EDITABLE_SCHEDULE.includes(String(m.get('status') ?? '')))) throw pre('RESULTS_EXIST');
    const teams = await approvedSlotTeams(deps, tx, cid, dvId, n);
    const order = drawSlots(teams, seed);
    const bySlot = new Map(order.map((t, i) => [i + 1, t]));
    const shards = await readShards(deps, tx, cid, ms.map(m => summaryShardIdOf(kickoffMsOf(m), UTC_OFFSET)));
    const sRef = standingRef(deps, cid, dvId, 'group', 'A');
    const prevStanding = await readDoc(deps, tx, sRef);
    const prevStandingVersion = prevStanding.exists && typeof prevStanding.get('version') === 'number' ? prevStanding.get('version') as number : 0;

    for (const m of ms) {
      const pair = matchSlotsOf(m.get('slots'), n);
      if (!pair) throw pre('SLOTS_NOT_FILLED');
      const sides = slotSides(pair[0], pair[1], bySlot);
      tx.update(m.ref, { ...sides, rev: FieldValue.increment(1), updatedAt: now });
      const k = kickoffMsOf(m);
      const s = shards.get(summaryShardIdOf(k, UTC_OFFSET));
      if (s) s.m[m.id] = summaryEntryOf({ ...(m.data() ?? {}), ...sides }, k);
    }
    writeShards(tx, shards);
    const slots = order.map(t => t.enId);
    const names = Object.fromEntries(order.map(t => [t.enId, t.name]));
    const divisionName = typeof dv.get('name') === 'string' ? dv.get('name') as string : '';
    tx.set(sRef, {
      ...zeroStandingDoc(cid, dvId, slots, names, (dv.data() ?? {}) as Record<string, unknown>, sched.ranking, prevStandingVersion, divisionName),
      computedBy: 'cpHost:shuffleSlots'
    });
    tx.update(dvRef, {
      'schedule.groups': [{ groupId: 'A', teamIds: slots }],
      'schedule.draw': { seed, slots, drawnAt: now, by: 'shuffle' },
      'schedule.version': curVersion + 1,
      updatedAt: now
    });
    writeAudit(deps, tx, cid, caller, 'shuffleSlots', { dvId, phase: 'drawn', seed, slots });
    return { dvId, phase: 'drawn' as const, slots, ver: curVersion + 1 };
  });
}

/**
 * cpHost resizeDivision（設計書 sched-slot §2.8）：改一組的報隊上限（＝籤位數）。只在名單未鎖定時可用。
 * 有賽程時要帶 clearSchedule:true，同一筆交易 clearDivisionInTx(via:'resizeDivision') 再改 maxTeams；沒帶回 SCHEDULE_EXISTS。
 * 賽事根文件 stateVersion+1（與 host.ts update 改組別時相同，update 每次都 +1）；
 * cpMine 索引不同步（update 只在名稱、首場、分類變動時同步，maxTeams 不在索引裡）。
 */
export async function resizeDivision(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'dvId', 'maxTeams', 'clearSchedule']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const dvId = requireId(input.dvId, DVID_RE, 'dvId');
  const maxTeams = int(input.maxTeams, 'maxTeams', LIMITS.teamsMin, LIMITS.teamsMax);
  if (input.clearSchedule != null && typeof input.clearSchedule !== 'boolean') throw bad('FIELD_TYPE', { field: 'clearSchedule' });
  const clear = input.clearSchedule === true;
  return deps.db.runTransaction(async tx => {
    const comp = await hostComp(deps, tx, caller, gate, cid);
    // 與 host.ts update 改組別相同：已取消、已結束不能改（管理員也一樣）
    if (comp.status === 'cancelled' || comp.endedAt) throw pre('COMPETITION_CLOSED');
    if (comp.rostersLockedAt) throw pre('ROSTERS_LOCKED');
    const dvRef = deps.db.doc(`competitions/${cid}/divisions/${dvId}`);
    const dv = await readDoc(deps, tx, dvRef);
    if (!dv.exists) throw new CpError('not-found', 'DIVISION_NOT_FOUND');
    const from = typeof dv.get('maxTeams') === 'number' ? dv.get('maxTeams') as number : 0;
    const approvedCount = typeof dv.get('approvedCount') === 'number' ? dv.get('approvedCount') as number : 0;
    if (maxTeams < approvedCount) throw pre('DIVISION_BELOW_APPROVED', { field: 'maxTeams', approved: approvedCount });
    const schedule = dv.get('schedule');
    let cleared = 0;
    if (schedule != null) {
      if (!clear) {
        const mc = (schedule as { matchCount?: unknown }).matchCount;
        throw pre('SCHEDULE_EXISTS', { dvId, matches: typeof mc === 'number' ? mc : 0 });
      }
      assertScheduleEditable(comp);
      cleared = (await clearDivisionInTx(deps, tx, cid, dvId, caller, { via: 'resizeDivision' })).removed;
    }
    const pruned = prunePreSlots(preSlotsOf(dv.get('preSlots')), maxTeams);
    const now = FieldValue.serverTimestamp();
    tx.update(dvRef, { maxTeams, ...(pruned ? { preSlots: pruned, preSlotsVer: FieldValue.increment(1) } : {}), updatedAt: now });
    tx.update(deps.db.doc(`competitions/${cid}`), { stateVersion: FieldValue.increment(1), updatedAt: now });
    writeAudit(deps, tx, cid, caller, 'resizeDivision', { dvId, from, to: maxTeams, cleared, ...(pruned ? { preSlotsPruned: true } : {}) });
    return { dvId, maxTeams, cleared };
  });
}

// ── 單場 ───────────────────────────────────────────────────────────────
interface LoadedMatch { ref: DocumentReference; snap: DocumentSnapshot; status: string; rev: number; resetRev: number; kickoffMs: number | null }

async function loadMatch(deps: CpDeps, tx: Transaction, cid: string, mtId: string, expectedRev: number): Promise<LoadedMatch> {
  const ref = deps.db.doc(`competitions/${cid}/matches/${mtId}`);
  const snap = await readDoc(deps, tx, ref);
  if (!snap.exists) throw new CpError('not-found', 'MATCH_NOT_FOUND');
  const rev = snap.get('rev');
  if (typeof rev !== 'number' || !Number.isInteger(rev)) throw pre('MATCH_CORRUPT');
  if (rev !== expectedRev) throw pre('REV_CONFLICT', { rev });
  const k = snap.get('kickoffAt');
  return {
    ref, snap, status: String(snap.get('status') ?? ''), rev,
    resetRev: typeof snap.get('resetRev') === 'number' ? snap.get('resetRev') : 0,
    kickoffMs: k && typeof k.toMillis === 'function' ? k.toMillis() : null
  };
}

function matchIds(input: Record<string, unknown>) {
  return {
    cid: requireId(input.cid, CID_RE, 'cid'),
    mtId: requireId(input.mtId, MTID_RE, 'mtId'),
    expectedRev: int(input.expectedRev, 'expectedRev', 0, 1_000_000)
  };
}

function scoreInput(v: unknown): { home: number; away: number } {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw bad('FIELD_TYPE', { field: 'score' });
  const o = v as Record<string, unknown>;
  onlyKeys(o, ['home', 'away']);
  return {
    home: int(o.home, 'score.home', 0, SCHEDULE_LIMITS.scoreMax),
    away: int(o.away, 'score.away', 0, SCHEDULE_LIMITS.scoreMax)
  };
}

const CLEAR_CLOCK = { startedAt: null, pausedSec: 0, running: false, period: 'pre' };

// ── F2 賽程彈性 ────────────────────────────────────────────────────────
// 摘要片不在這裡搬。cpOnMatchWritten 看到 kickoffAt／venueName 變更會自己搬。
// 賽事根文件只透過 appendSystemNotice 的 patch 寫一次（末場延後與公告同一筆）。
// 撞期查整場賽事：場地跨組共用。組別只決定這場的比賽分鐘與緩衝。

interface SlotMinutes { match: number; buffer: number }

function forceOf(v: unknown): boolean {
  if (v == null) return false;
  if (typeof v !== 'boolean') throw bad('FIELD_TYPE', { field: 'force' });
  return v;
}

function ymdOf(v: unknown, field: string): string {
  if (v == null || v === '') throw bad('FIELD_REQUIRED', { field });
  if (typeof v !== 'string') throw bad('FIELD_TYPE', { field });
  if (!isYmd(v)) throw bad('FIELD_FORMAT', { field });
  return v;
}

/** 60 天上限的基準：還沒延後過就用目前末場。 */
function originLastMs(comp: CompDoc): number {
  const origin = comp.lastMatchOriginAt;
  if (origin && typeof origin.toMillis === 'function') return origin.toMillis();
  return comp.lastMatchAt.toMillis();
}

/** 新開賽的台北日比目前末場日更晚才延後。同一日或更早不改，也不能提前。 */
function extensionPatch(comp: CompDoc, kickoffs: readonly (number | null)[]): Record<string, unknown> {
  const day = nextLastMatchDayStart(comp.lastMatchAt.toMillis(), kickoffs);
  if (day == null) return {};
  const patch: Record<string, unknown> = {
    lastMatchAt: ts(day),
    stateVersion: FieldValue.increment(1)
  };
  if (!(comp.lastMatchOriginAt && typeof comp.lastMatchOriginAt.toMillis === 'function')) {
    patch.lastMatchOriginAt = comp.lastMatchAt;
  }
  return patch;
}

function assertKickoffInWindow(kickoffMs: number, comp: CompDoc, field: string): void {
  const range = kickoffOutOfRange(kickoffMs, comp.firstMatchAt.toMillis(), originLastMs(comp));
  if (range) throw bad('SCHEDULE_OUT_OF_RANGE', { field, min: range.min, max: range.max });
}

function kickoffMsOf(snap: DocumentSnapshot): number | null {
  const k = snap.get('kickoffAt') as { toMillis?: () => number } | null;
  return k && typeof k.toMillis === 'function' ? k.toMillis() : null;
}

function teamIdsOf(snap: DocumentSnapshot): string[] {
  const raw = snap.get('teamIds');
  if (Array.isArray(raw)) return raw.filter((id): id is string => typeof id === 'string' && id.length > 0);
  const ids = [snap.get('home.teamId'), snap.get('away.teamId')];
  return ids.filter((id): id is string => typeof id === 'string' && id.length > 0);
}

/**
 * 撞場鍵（籤位模型 §2.6）：場次有 slots 時一律用「組別#籤位」，沒有 slots（舊場次）才用 teamIds。
 * 籤位和隊伍在組內一對一，所以補位前後結果一樣；待定場次（teamIds 空）也照樣擋同籤位連場。
 */
function clashKeysOf(snap: DocumentSnapshot): string[] {
  const slots = snap.get('slots');
  if (Array.isArray(slots) && slots.length === 2 && slots.every(n => typeof n === 'number' && Number.isInteger(n) && n >= 1)) {
    const dv = divisionIdOf(snap);
    return slots.map(n => `${dv}#${n}`);
  }
  return teamIdsOf(snap);
}

/** 記結果、棄權、確認、取消只收兩邊都有隊伍的場次；待定場次（籤位未補）回 TEAMS_PENDING（籤位模型 §2.7）。 */
function assertTeamsSet(snap: DocumentSnapshot): void {
  if (teamIdsOf(snap).length !== 2) throw pre('TEAMS_PENDING');
}

function venueIdxOfSnap(snap: DocumentSnapshot): number | null {
  const v = snap.get('venueIdx');
  return typeof v === 'number' && Number.isInteger(v) ? v : null;
}

function venueNameOfSnap(snap: DocumentSnapshot): string | null {
  const name = snap.get('venueName');
  return typeof name === 'string' ? name : null;
}

function divisionIdOf(snap: DocumentSnapshot): string {
  const id = snap.get('divisionId');
  return typeof id === 'string' ? id : '';
}

function revOfSnap(snap: DocumentSnapshot): number {
  const rev = snap.get('rev');
  if (typeof rev !== 'number' || !Number.isInteger(rev)) throw pre('MATCH_CORRUPT');
  return rev;
}

function noticeBoard(deps: CpDeps, cid: string, comp: CompDoc, caller: Caller) {
  return {
    ref: deps.db.doc(`competitions/${cid}`),
    notices: comp.notices,
    at: Timestamp.fromMillis(deps.now().getTime()),
    by: actorHash(cid, caller.uid)
  };
}

function rejectConflict(hit: ScheduleConflict | null, force: boolean): void {
  if (hit && !force) throw pre('SCHEDULE_CONFLICT', { mtId: hit.mtId, type: hit.type });
}

/** 只有真的放行一筆衝突才寫進稽核。沒撞期不記 force。 */
function conflictAudit(hit: ScheduleConflict | null, force: boolean): Record<string, unknown> {
  if (!hit || !force) return {};
  return { force: true, conflictMtId: hit.mtId, conflictType: hit.type };
}

const SLOT_FALLBACK_MATCH_MIN = 180;
const SLOT_FALLBACK_BUFFER_MIN = 60;

async function divisionMinutes(deps: CpDeps, tx: Transaction, cid: string): Promise<Map<string, SlotMinutes>> {
  return minutesOfDivisions(await divisionDocs(deps, tx, cid));
}

/** 賽事全部組別（≤ divisionsMax）。 */
async function divisionDocs(deps: CpDeps, tx: Transaction, cid: string) {
  return (await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/divisions`).limit(LIMITS.divisionsMax))).docs;
}

function minutesOfDivisions(docs: readonly DocumentSnapshot[]): Map<string, SlotMinutes> {
  const map = new Map<string, SlotMinutes>();
  for (const doc of docs) {
    const raw = doc.get('schedule');
    const o = raw && typeof raw === 'object' ? raw as { matchMinutes?: unknown; bufferMinutes?: unknown } : {};
    // 缺分鐘設定時採保守值（不當 0，避免漏判撞期；Flash 初審 P2）。正常資料由 generateSchedule 寫入。
    const match = typeof o.matchMinutes === 'number' && Number.isInteger(o.matchMinutes) && o.matchMinutes > 0 ? o.matchMinutes : SLOT_FALLBACK_MATCH_MIN;
    const buffer = typeof o.bufferMinutes === 'number' && Number.isInteger(o.bufferMinutes) && o.bufferMinutes >= 0 ? o.bufferMinutes : SLOT_FALLBACK_BUFFER_MIN;
    map.set(doc.id, { match, buffer });
  }
  return map;
}

function occupySlot(
  mtId: string, startMs: number, divisionId: string, teamIds: readonly string[], venueIdx: number | null,
  durations: Map<string, SlotMinutes>
): SlotView {
  const dur = durations.get(divisionId) ?? { match: SLOT_FALLBACK_MATCH_MIN, buffer: SLOT_FALLBACK_BUFFER_MIN };
  return { mtId, startMs, endMs: slotEndMs(startMs, dur.match, dur.buffer), teamIds, venueIdx };
}

/** 當日（或撞期窗）場次。超過上限就失敗關閉，避免截斷後漏判撞期或只搬走一部分。 */
async function matchesInWindow(deps: CpDeps, tx: Transaction, cid: string, startMs: number, endMs: number) {
  const snap = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/matches`)
    .where('kickoffAt', '>=', ts(startMs)).where('kickoffAt', '<', ts(endMs)).limit(DAY_MATCH_MAX + 1));
  if (snap.size > DAY_MATCH_MAX) throw pre('SCHEDULE_DAY_TOO_LARGE', { count: snap.size, max: DAY_MATCH_MAX });
  return snap.docs;
}

function slotsOf(docs: readonly DocumentSnapshot[], durations: Map<string, SlotMinutes>, skip: ReadonlySet<string>): SlotView[] {
  const out: SlotView[] = [];
  const seen = new Set<string>();
  for (const doc of docs) {
    if (skip.has(doc.id) || seen.has(doc.id)) continue;
    if (doc.get('status') === 'cancelled') continue;
    const start = kickoffMsOf(doc);
    if (start == null) continue;
    seen.add(doc.id);
    out.push(occupySlot(doc.id, start, divisionIdOf(doc), clashKeysOf(doc), venueIdxOfSnap(doc), durations));
  }
  return out;
}

/**
 * 自動排程用：其他組別在這些比賽日已占的場地時段。skip＝本組會被取代的舊場次。
 * 往前多看 LOOKBACK_MIN，涵蓋前一天跨夜的場次；往後多看本組緩衝，與撞期判斷同一套半開區間。
 * 讀取：全部組別；其他組都還沒排賽程就不查場次，否則每個比賽日一次查詢（超過 DAY_MATCH_MAX 失敗關閉）。
 */
async function venueBusyByOthers(
  deps: CpDeps, tx: Transaction, cid: string, dvId: string, days: readonly PlanDay[], bufferMinutes: number, skip: ReadonlySet<string>
): Promise<VenueBusy[]> {
  const divs = await divisionDocs(deps, tx, cid);
  if (!divs.some(d => d.id !== dvId && d.get('schedule'))) return [];
  const docs: DocumentSnapshot[] = [];
  for (const day of days) {
    const win = scheduleDayWindow(day.date, day.start, day.end, UTC_OFFSET);
    if (!win) continue; // 日期不合法由 planRoundRobin 拒絕
    docs.push(...await matchesInWindow(deps, tx, cid, win.startMs - LOOKBACK_MIN * 60_000, win.endMs + bufferMinutes * 60_000));
  }
  return slotsOf(docs, minutesOfDivisions(divs), skip)
    .flatMap(s => (s.venueIdx == null ? [] : [{ venueIdx: s.venueIdx, startMs: s.startMs, endMs: s.endMs }]));
}

export async function rescheduleMatch(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'mtId', 'expectedRev', 'kickoffAt', 'venueIdx', 'force']);
  const { cid, mtId, expectedRev } = matchIds(input);
  const kickoffAt = input.kickoffAt == null ? null : int(input.kickoffAt, 'kickoffAt', 0, 8_640_000_000_000);
  const force = forceOf(input.force);
  return deps.db.runTransaction(async tx => {
    const comp = await hostComp(deps, tx, caller, gate, cid);
    assertNotEnded(deps, comp, caller);
    // 改期收緊為已發布。草稿回 STATUS_NOT_EDITABLE（原先 draft 也可以改）。
    assertResultEditable(comp);
    const venues = Array.isArray(comp.venues) ? (comp.venues as Array<{ name?: unknown }>) : [];
    if (input.venueIdx != null && venues.length === 0) throw bad('FIELD_RANGE', { field: 'venueIdx', min: 0, max: 0 });
    const venueIdx = input.venueIdx == null ? null : int(input.venueIdx, 'venueIdx', 0, venues.length - 1);
    const venueName = venueIdx == null ? null : String(venues[venueIdx]?.name ?? `場地 ${venueIdx + 1}`);
    // 超出時間窗在讀場次前拒絕，讓這條路徑少一次讀取。
    if (kickoffAt != null) assertKickoffInWindow(kickoffAt, comp, 'kickoffAt');
    const m = await loadMatch(deps, tx, cid, mtId, expectedRev);
    if (!EDITABLE_SCHEDULE.includes(m.status)) throw pre('MATCH_STATE', { status: m.status });
    // 待定不查撞期，也不改 lastMatchAt；仍發系統公告。
    let hit: ScheduleConflict | null = null;
    if (kickoffAt != null) {
      const durations = await divisionMinutes(deps, tx, cid);
      const win = conflictWindowOfKickoff(kickoffAt);
      const docs = await matchesInWindow(deps, tx, cid, win.start, win.end);
      const candidate = occupySlot(mtId, kickoffAt, divisionIdOf(m.snap), clashKeysOf(m.snap), venueIdx, durations);
      hit = findSlotConflict(candidate, slotsOf(docs, durations, new Set([mtId])));
      rejectConflict(hit, force);
    }
    const status = kickoffAt == null ? 'postponed' : 'scheduled';
    tx.update(m.ref, {
      kickoffAt: kickoffAt == null ? null : ts(kickoffAt),
      venueIdx, venueName,
      status, rev: m.rev + 1, updatedAt: FieldValue.serverTimestamp()
    });
    const notice = appendSystemNotice(tx, noticeBoard(deps, cid, comp, caller), {
      kind: 'system',
      text: rescheduleNoticeText({
        kickoffMs: m.kickoffMs,
        homeName: sideName(m.snap.get('home'), '主隊'),
        awayName: sideName(m.snap.get('away'), '客隊'),
        toMs: kickoffAt,
        venueName
      })
    }, extensionPatch(comp, [kickoffAt]));
    writeAudit(deps, tx, cid, caller, 'rescheduleMatch', { mtId, status, ...conflictAudit(hit, force) });
    return { mtId, status, rev: m.rev + 1, noticeId: notice.id };
  });
}

/**
 * 場次直播連結（站長 12-09）：links 是主辦貼的網址（字串或 { url, name? }）陣列，最多 10 筆，空陣列＝清除。
 * 只存 { p, id, n? }（live-platforms.ts），不存原始網址。
 * expected 是前端讀到時的清單，和現值不同回 LIVE_CHANGED；沒帶的舊前端只能覆寫它放得下的形狀（needsExpected）。
 * 不核也不加 rev：直播常在比賽中途補，避免和記分員的直寫（rev 遞增）互相衝突；live 不在記分直寫白名單內。
 * 已取消的場次不收；已結束的場次可補（賽後換成錄影連結）。assertResultEditable 沿用其「賽事須已發布」的限制。
 * 摘要片的 lv 由觸發器同步（WATCHED 含 live）。
 */
export async function setMatchLive(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'mtId', 'links', 'expected']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const mtId = requireId(input.mtId, MTID_RE, 'mtId');
  const links = liveLinksInput(input.links, gate.bannedWords);
  return deps.db.runTransaction(async tx => {
    const comp = await hostComp(deps, tx, caller, gate, cid);
    assertNotEnded(deps, comp, caller);
    assertResultEditable(comp);
    const ref = deps.db.doc(`competitions/${cid}/matches/${mtId}`);
    const snap = await readDoc(deps, tx, ref);
    if (!snap.exists) throw new CpError('not-found', 'MATCH_NOT_FOUND');
    const status = String(snap.get('status') ?? '');
    if (status === 'cancelled') throw pre('MATCH_STATE', { status });
    const current = storedLiveLinks(snap.get('live'));
    // null 視同沒帶（Callable 傳輸會把 undefined 變成 null）
    const stale = input.expected == null ? needsExpected(current) : !sameAsExpected(input.expected, current);
    if (stale) throw pre('LIVE_CHANGED');
    tx.update(ref, { live: links.length ? links : FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() });
    writeAudit(deps, tx, cid, caller, 'setMatchLive', { mtId, platforms: links.map(l => l.p) });
    return { mtId, live: links };
  });
}

/**
 * 場次精華（只收 YouTube，最多 12 筆）：items 空陣列＝清除。expected 必填，和現值不同回 LIVE_CHANGED。
 * 權限與 setMatchLive 相同；不套 assertNotEnded（整個賽事結束後仍可改）。已取消場次不收。
 * 不核也不加 rev。摘要片的 hn 由觸發器同步（WATCHED 含 hl）。
 */
export async function setMatchHighlights(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'mtId', 'items', 'expected']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const mtId = requireId(input.mtId, MTID_RE, 'mtId');
  const items = highlightsInput(input.items, gate.bannedWords);
  if (input.expected == null) throw bad('FIELD_REQUIRED', { field: 'expected' });
  return deps.db.runTransaction(async tx => {
    const comp = await hostComp(deps, tx, caller, gate, cid);
    assertResultEditable(comp);
    const ref = deps.db.doc(`competitions/${cid}/matches/${mtId}`);
    const snap = await readDoc(deps, tx, ref);
    if (!snap.exists) throw new CpError('not-found', 'MATCH_NOT_FOUND');
    const status = String(snap.get('status') ?? '');
    if (status === 'cancelled') throw pre('MATCH_STATE', { status });
    if (!sameAsExpected(input.expected, storedHighlights(snap.get('hl')))) throw pre('LIVE_CHANGED');
    tx.update(ref, { hl: items.length ? items : FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() });
    writeAudit(deps, tx, cid, caller, 'setMatchHighlights', { mtId, count: items.length });
    return { mtId, hl: items };
  });
}

/** 開賽 ms → 台北時鐘 HH:MM（比賽日從 05:00 起算，不能拿比賽日窗起點相減）。 */
function taipeiHhmm(ms: number): string {
  return new Date(ms + 8 * 3600_000).toISOString().slice(11, 16);
}

/**
 * 把 fromDate（台北日）上未開賽的場次平移到 toDate，時刻與場地不變。
 * 來源日是精確的一天；目標日的撞期窗含前 240 分鐘。
 * 被搬走的場次不跟自己的舊時段撞，也不互相比（相對時刻沒變）。
 */
export async function shiftMatchDay(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'fromDate', 'toDate', 'reason', 'force']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const fromDate = ymdOf(input.fromDate, 'fromDate');
  const toDate = ymdOf(input.toDate, 'toDate');
  // 「順延」只能往後（Flash 初審 P2）；YYYY-MM-DD 字串可直接比大小
  if (toDate <= fromDate) throw bad('FIELD_RANGE', { field: 'toDate' });
  const reason = hostReasonOf(input.reason, gate.bannedWords);
  const force = forceOf(input.force);
  const fromWin = taipeiDayWindow(fromDate);
  if (!fromWin) throw bad('FIELD_FORMAT', { field: 'fromDate' });
  return deps.db.runTransaction(async tx => {
    const comp = await hostComp(deps, tx, caller, gate, cid);
    assertNotEnded(deps, comp, caller);
    assertResultEditable(comp);
    const fromDocs = await matchesInWindow(deps, tx, cid, fromWin.start, fromWin.end);
    const movable: Array<{ ref: DocumentReference; id: string; rev: number; snap: DocumentSnapshot; next: number }> = [];
    for (const doc of fromDocs) {
      if (!EDITABLE_SCHEDULE.includes(String(doc.get('status') ?? ''))) continue;
      const kick = kickoffMsOf(doc);
      if (kick == null) continue;
      const next = shiftKickoffToDate(kick, fromDate, toDate);
      if (next == null) throw bad('FIELD_FORMAT', { field: 'toDate' });
      movable.push({ ref: doc.ref, id: doc.id, rev: revOfSnap(doc), snap: doc, next });
    }
    if (movable.length === 0) throw pre('NOTHING_TO_SHIFT');
    for (const m of movable) assertKickoffInWindow(m.next, comp, 'toDate');
    // 組別只讀一次：撞期用的分鐘數＋休息／活動時段平移（站長 12-08，PM 裁定待決 2）
    const dvDocs = await divisionDocs(deps, tx, cid);
    const durations = minutesOfDivisions(dvDocs);
    // 查詢窗：起點取最早那場的窗起點，終點取所有搬動場次最晚的窗終點（Opus 終審 P3：晚場跨午夜）
    const wins = movable.map(m => conflictWindowOfKickoff(m.next));
    const target = { start: Math.min(...wins.map(w => w.start)), end: Math.max(...wins.map(w => w.end)) };
    const movedIds = new Set(movable.map(m => m.id));
    const targetDocs = await matchesInWindow(deps, tx, cid, target.start, target.end);
    const moves = movable.map(m => occupySlot(m.id, m.next, divisionIdOf(m.snap), clashKeysOf(m.snap), venueIdxOfSnap(m.snap), durations));
    const hit = firstMoveConflict(moves, slotsOf(targetDocs, durations, movedIds));
    rejectConflict(hit, force);
    const now = FieldValue.serverTimestamp();
    for (const m of movable) {
      tx.update(m.ref, { kickoffAt: ts(m.next), status: 'scheduled', rev: m.rev + 1, updatedAt: now });
    }
    // 有場次被搬走的組：schedule.breaks 裡 fromDate 的段一起改到 toDate（時刻、名稱不變）。舊午休沒有日期，不用動。
    // 這組在 fromDate 有「已經開賽過、沒被搬走」的場次（上午已賽完、下午順延）時，只搬結束晚於最早被搬場次開賽的段（已過去的留原日）；
    // 取消、還沒到開賽時刻的場次不算（Opus 複審 P3-1）。最早被搬的是過午夜場（日曆日不是 fromDate）時，當天的段都已過去，全部留原日（複審 P3-2）。
    // 和 toDate 原有段衝突的也留原日。
    const firstMoved = new Map<string, number>();
    for (const m of movable) {
      const dv = divisionIdOf(m.snap);
      const k = kickoffMsOf(m.snap)!;
      firstMoved.set(dv, Math.min(firstMoved.get(dv) ?? k, k));
    }
    const nowMs = deps.now().getTime();
    const leftOn = new Set(fromDocs.filter(d => {
      if (movedIds.has(d.id) || d.get('status') === 'cancelled') return false;
      const k = kickoffMsOf(d);
      return k != null && k <= nowMs;
    }).map(d => divisionIdOf(d)));
    let breaksShifted = 0;
    let breaksKept = 0;
    for (const doc of dvDocs) {
      const first = firstMoved.get(doc.id);
      if (first == null) continue;
      const since = !leftOn.has(doc.id) ? null : taipeiYmd(first) === fromDate ? taipeiHhmm(first) : '24:00';
      const next = shiftBreaksDate(doc.get('schedule.breaks'), fromDate, toDate, BREAKS_PER_DAY_MAX, since);
      if (!next) continue;
      breaksKept += next.kept;
      if (next.moved === 0) continue;
      tx.update(doc.ref, { 'schedule.breaks': next.breaks, updatedAt: now });
      breaksShifted += next.moved;
    }
    const notice = appendSystemNotice(tx, noticeBoard(deps, cid, comp, caller), {
      kind: 'system', text: shiftDayNoticeText(fromDate, toDate)
    }, extensionPatch(comp, movable.map(m => m.next)));
    writeAudit(deps, tx, cid, caller, 'shiftMatchDay', {
      fromDate, toDate, reason, moved: movable.length, ...(breaksShifted > 0 ? { breaksShifted } : {}), ...(breaksKept > 0 ? { breaksKept } : {}), ...conflictAudit(hit, force)
    });
    return { fromDate, toDate, moved: movable.length, ...(breaksKept > 0 ? { breaksKept } : {}), noticeId: notice.id };
  });
}

/** 兩場都未開賽才對調開賽時間與場地。場地名稱照抄，不重查場地清單。 */
export async function swapMatches(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'mtIdA', 'mtIdB', 'expectedRevA', 'expectedRevB', 'reason', 'force']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const mtIdA = requireId(input.mtIdA, MTID_RE, 'mtIdA');
  const mtIdB = requireId(input.mtIdB, MTID_RE, 'mtIdB');
  if (mtIdA === mtIdB) throw bad('FIELD_RANGE', { field: 'mtIdB' });
  const expectedRevA = int(input.expectedRevA, 'expectedRevA', 0, 1_000_000);
  const expectedRevB = int(input.expectedRevB, 'expectedRevB', 0, 1_000_000);
  const reason = hostReasonOf(input.reason, gate.bannedWords);
  const force = forceOf(input.force);
  return deps.db.runTransaction(async tx => {
    const comp = await hostComp(deps, tx, caller, gate, cid);
    assertNotEnded(deps, comp, caller);
    assertResultEditable(comp);
    const a = await loadMatch(deps, tx, cid, mtIdA, expectedRevA);
    const b = await loadMatch(deps, tx, cid, mtIdB, expectedRevB);
    if (!EDITABLE_SCHEDULE.includes(a.status)) throw pre('MATCH_STATE', { status: a.status });
    if (!EDITABLE_SCHEDULE.includes(b.status)) throw pre('MATCH_STATE', { status: b.status });
    const kickA = b.kickoffMs;
    const kickB = a.kickoffMs;
    if (kickA != null) assertKickoffInWindow(kickA, comp, 'kickoffAt');
    if (kickB != null) assertKickoffInWindow(kickB, comp, 'kickoffAt');
    let hit: ScheduleConflict | null = null;
    if (kickA != null || kickB != null) {
      const durations = await divisionMinutes(deps, tx, cid);
      const found: DocumentSnapshot[] = [];
      // 每場各查自己的窗（Opus 終審 P3：原本同日去重只查第一場的窗，晚場跨午夜會漏）。
      // 不合併成一個區間：兩場可能相隔數十天，合併會一次查太多場而誤觸當日上限。重複的文件不影響撞期判斷。
      for (const kick of [kickA, kickB]) {
        if (kick == null) continue;
        const win = conflictWindowOfKickoff(kick);
        found.push(...await matchesInWindow(deps, tx, cid, win.start, win.end));
      }
      const moves: SlotView[] = [];
      if (kickA != null) moves.push(occupySlot(mtIdA, kickA, divisionIdOf(a.snap), clashKeysOf(a.snap), venueIdxOfSnap(b.snap), durations));
      if (kickB != null) moves.push(occupySlot(mtIdB, kickB, divisionIdOf(b.snap), clashKeysOf(b.snap), venueIdxOfSnap(a.snap), durations));
      const others = slotsOf(found, durations, new Set([mtIdA, mtIdB]));
      hit = firstMoveConflict(moves, [...others, ...moves]);
      rejectConflict(hit, force);
    }
    const now = FieldValue.serverTimestamp();
    tx.update(a.ref, {
      kickoffAt: kickA == null ? null : ts(kickA),
      venueIdx: venueIdxOfSnap(b.snap), venueName: venueNameOfSnap(b.snap),
      status: kickA == null ? 'postponed' : 'scheduled',
      rev: a.rev + 1, updatedAt: now
    });
    tx.update(b.ref, {
      kickoffAt: kickB == null ? null : ts(kickB),
      venueIdx: venueIdxOfSnap(a.snap), venueName: venueNameOfSnap(a.snap),
      status: kickB == null ? 'postponed' : 'scheduled',
      rev: b.rev + 1, updatedAt: now
    });
    const notice = appendSystemNotice(tx, noticeBoard(deps, cid, comp, caller), {
      kind: 'system',
      text: swapNoticeText(
        { kickoffMs: a.kickoffMs, homeName: sideName(a.snap.get('home'), '主隊'), awayName: sideName(a.snap.get('away'), '客隊') },
        { kickoffMs: b.kickoffMs, homeName: sideName(b.snap.get('home'), '主隊'), awayName: sideName(b.snap.get('away'), '客隊') }
      )
    }, extensionPatch(comp, [kickA, kickB]));
    writeAudit(deps, tx, cid, caller, 'swapMatches', { mtIdA, mtIdB, reason, ...conflictAudit(hit, force) });
    return { mtIdA, mtIdB, revA: a.rev + 1, revB: b.rev + 1, noticeId: notice.id };
  });
}

/** 負方點數只在這裡改。引擎 matchResult 仍把負方寫成 0，單元測試維持原樣。 */
function resultOf(score: { home: number; away: number }, points: { win: number; draw: number; loss: number }): MatchResult {
  const r = matchResult(score, null, { winPoints: points.win, drawPoints: points.draw });
  if (!r) throw bad('FIELD_RANGE', { field: 'score' });
  if (r.winner === 'home') r.awayPoints = points.loss;
  else if (r.winner === 'away') r.homePoints = points.loss;
  return r;
}

type TlEvent = { seq?: unknown; type?: unknown; side?: unknown; scored?: unknown };

/** 重置線之後、seq 最小的 pkStart。沒有就回 null。作廢標記不拿掉 pkStart。 */
function earliestPkStartSeq(events: TlEvent[], resetRev: number): number | null {
  let start: number | null = null;
  for (const ev of events) {
    if (ev == null || typeof ev !== 'object') continue;
    const seq = ev.seq;
    if (typeof seq !== 'number' || !Number.isInteger(seq) || !(seq > resetRev)) continue;
    if (ev.type !== 'pkStart') continue;
    if (start == null || seq < start) start = seq;
  }
  return start;
}

/**
 * 以 pk 事件重算 PK 比分。只算 pkStart 之後、seq 為整數、大於 resetRev、未作廢、scored === true 的 pk。
 * 沒有 pkStart 時回 {0,0,0}，確認時不因殘留的 pk 事件而 PENALTY_MISMATCH。
 * shots 含沒進與已作廢的 pk（仍須在 pkStart 之後），用來判斷「有沒有 pk 事件」。pkStart 本身不算。
 * side 只認 home／away。pkStart 之前的 pk 連 shots 都不計。
 */
export function derivedPenaltyOf(
  events: TlEvent[],
  voidedSeqs: Set<number>,
  resetRev: number
): { home: number; away: number; shots: number } {
  const start = earliestPkStartSeq(events, resetRev);
  if (start == null) return { home: 0, away: 0, shots: 0 };
  let home = 0;
  let away = 0;
  let shots = 0;
  for (const ev of events) {
    if (ev == null || typeof ev !== 'object') continue;
    const seq = ev.seq;
    if (typeof seq !== 'number' || !Number.isInteger(seq) || !(seq > start)) continue;
    if (ev.type !== 'pk') continue;
    shots += 1;
    if (voidedSeqs.has(seq) || ev.scored !== true) continue;
    if (ev.side === 'home') home += 1;
    else if (ev.side === 'away') away += 1;
  }
  return { home, away, shots };
}

/**
 * pkStart 之後是否有一般 goal。seq 必須是整數且大於最早的 pkStart（該 pkStart 本身已大於 resetRev）。
 * 已作廢的 goal 也算。用來讓 confirmMatchResult 一律回 SCORE_MISMATCH，不是只在數字對不上時才拒。
 */
export function goalAfterPkStart(events: TlEvent[], resetRev: number): boolean {
  const start = earliestPkStartSeq(events, resetRev);
  if (start == null) return false;
  for (const ev of events) {
    if (ev == null || typeof ev !== 'object') continue;
    const seq = ev.seq;
    if (typeof seq !== 'number' || !Number.isInteger(seq) || !(seq > start)) continue;
    if (ev.type === 'goal') return true;
  }
  return false;
}

/** null 與 {0,0} 不同。形狀不對視同沒有 PK 比分，讓對帳與事件重算不符。 */
function storedPenalty(raw: unknown): { home: number; away: number } | null {
  if (raw == null || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.home !== 'number' || !Number.isInteger(o.home)) return null;
  if (typeof o.away !== 'number' || !Number.isInteger(o.away)) return null;
  return { home: o.home, away: o.away };
}

/** 場次所屬組別。沒有組別時用缺值預設，與舊賽事 3／1／0、棄權 2:0 相同。 */
async function divisionRecord(deps: CpDeps, tx: Transaction, cid: string, snap: DocumentSnapshot): Promise<Record<string, unknown>> {
  const divisionId = snap.get('divisionId');
  if (typeof divisionId !== 'string' || divisionId.length === 0) return {};
  const dv = await readDoc(deps, tx, deps.db.doc(`competitions/${cid}/divisions/${divisionId}`));
  return dv.exists ? (dv.data() ?? {}) as Record<string, unknown> : {};
}

/** 場次重置線之後的事件與作廢序號。超過 TIMELINE_MAX 回 null，由呼叫端決定（不用截斷的明細判斷）。 */
async function readTimeline(deps: CpDeps, tx: Transaction, m: LoadedMatch): Promise<{ events: TlEvent[]; voided: Set<number> } | null> {
  const tl = await readQuery(deps, tx, m.ref.collection('timeline').where('seq', '>', m.resetRev).limit(TIMELINE_MAX + 1));
  // 作廢標記的 seq 是 void 事件的序號；重置線以下的標記不再參與對帳（K1 Opus P3-2，顧問 §3.322：K1b 前修）
  const vd = await readQuery(deps, tx, m.ref.collection('voids').where('seq', '>', m.resetRev).limit(TIMELINE_MAX + 1));
  if (tl.size > TIMELINE_MAX || vd.size > TIMELINE_MAX) return null;
  return {
    events: tl.docs.map(d => d.data()),
    voided: new Set<number>(vd.docs.map(d => Number(d.id)).filter(n => Number.isInteger(n)))
  };
}

/**
 * 主辦比分與進球紀錄不符的提醒，選填 checkGoals:true 才啟用；不帶（舊前端、主辦已確認後再送）行為照舊。
 * 不符時在任何寫入之前丟 SCORE_MISMATCH，params 帶進球紀錄推得的比分與 canOverride:true；
 * 前端給主辦確認後，用原本的 expectedRev、不帶 checkGoals 再送。沒有 canOverride 的 SCORE_MISMATCH 再送也不會過。
 */
function checkGoalsOf(v: unknown): boolean {
  if (v == null) return false;
  if (typeof v !== 'boolean') throw bad('FIELD_TYPE', { field: 'checkGoals' });
  return v;
}

/** 沒有有效進球、或 pkStart 之後混入一般進球（推不出正規比分）時不比，避免誤報。 */
function warnGoalsMismatch(t: { events: TlEvent[]; voided: Set<number> }, resetRev: number, score: { home: number; away: number }): void {
  const derived = derivedScoreOf(t.events, t.voided, resetRev);
  if (derived.goals === 0 || goalAfterPkStart(t.events, resetRev)) return;
  if (derived.home === score.home && derived.away === score.away) return;
  throw pre('SCORE_MISMATCH', { home: derived.home, away: derived.away, canOverride: true });
}

export async function recordResult(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'mtId', 'expectedRev', 'score', 'confirm', 'checkGoals']);
  const { cid, mtId, expectedRev } = matchIds(input);
  const score = scoreInput(input.score);
  if (typeof input.confirm !== 'boolean') throw bad('FIELD_TYPE', { field: 'confirm' });
  const confirm = input.confirm;
  const checkGoals = checkGoalsOf(input.checkGoals);
  return deps.db.runTransaction(async tx => {
    const comp = await hostComp(deps, tx, caller, gate, cid);
    assertNotEnded(deps, comp, caller);
    assertResultEditable(comp);
    const m = await loadMatch(deps, tx, cid, mtId, expectedRev);
    assertTeamsSet(m.snap);
    if (!['scheduled', 'finished'].includes(m.status)) throw pre('MATCH_STATE', { status: m.status });
    if (m.kickoffMs == null) throw pre('MATCH_NOT_SCHEDULED');
    if (deps.now().getTime() < m.kickoffMs) throw pre('MATCH_NOT_STARTED');
    if (checkGoals) {
      // 事件太多時射手榜本來就停算，沒有可比的明細，不擋主辦登錄
      const t = await readTimeline(deps, tx, m);
      if (t) warnGoalsMismatch(t, m.resetRev, score);
    }
    const points = resolveRules(await divisionRecord(deps, tx, cid, m.snap)).points;
    const status = confirm ? 'confirmed' : 'finished';
    const now = FieldValue.serverTimestamp();
    // 已有可 toMillis 的戳記才刷新。第一次登錄不寫。狀態仍只接受 scheduled／finished。
    const refreshCorrected = correctedAtMs(m.snap.get('scoreCorrectedAt')) != null;
    tx.update(m.ref, {
      score, status, lock: { locked: true },
      ...(m.snap.get('finishedAt') ? {} : { finishedAt: now }),
      confirmedAt: confirm ? now : null,
      result: resultOf(score, points), resultSource: 'host', walkoverSide: null,
      clockBase: { ...CLEAR_CLOCK, period: 'ft' },
      // 顧問 §3.335 P2：PK 只在正規比分平手時才有意義。主辦改成非平手就清掉 PK 比分（摘要的 p 由觸發器跟著拿掉）；
      // 平手則保留裁判記的 PK 比分。重置與棄權另有清除。
      ...(score.home !== score.away ? { penaltyScore: null } : {}),
      ...(refreshCorrected ? { scoreCorrectedAt: now } : {}),
      rev: m.rev + 1, updatedAt: now
    });
    // 主辦登錄後一律清掉目前記分者：否則記分者可在 finishedAt 後 3 分鐘內 undoFinish 撤回主辦的結果，
    // 且 resultSource=host 會讓之後的進球免對帳（Grok 審查 P1-2、Opus 終審 P3-1）。要再記分須重新接手。
    tx.delete(m.ref.collection('control').doc('scorer'));
    writeAudit(deps, tx, cid, caller, 'recordResult', { mtId, score, confirm });
    return { mtId, status, rev: m.rev + 1 };
  });
}

export async function confirmMatchResult(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'mtId', 'expectedRev', 'checkGoals']);
  const { cid, mtId, expectedRev } = matchIds(input);
  const checkGoals = checkGoalsOf(input.checkGoals);
  return deps.db.runTransaction(async tx => {
    const comp = await hostComp(deps, tx, caller, gate, cid);
    assertNotEnded(deps, comp, caller);
    assertResultEditable(comp);
    const m = await loadMatch(deps, tx, cid, mtId, expectedRev);
    assertTeamsSet(m.snap);
    if (m.status !== 'finished') throw pre('MATCH_STATE', { status: m.status });
    // §6.3-7 比分對帳：事件明細是真相。主辦親自登錄（resultSource=host）時以主辦裁定為準。
    // 讀全部事件才能對帳；超過上限時失敗關閉，不用截斷的明細確認（Grok 審查 P2-2）
    const timeline = await readTimeline(deps, tx, m);
    if (!timeline) throw pre('TIMELINE_TOO_LONG');
    const { events, voided } = timeline;
    const derived = derivedScoreOf(events, voided, m.resetRev);
    const score = { home: Number(m.snap.get('score.home')) || 0, away: Number(m.snap.get('score.away')) || 0 };
    // resultSource=host：比分、PK、以及下面的 pkStart 後 goal，都依主辦裁定略過。
    const hostRuling = m.snap.get('resultSource') === 'host';
    // 主辦先存比分、之後才確認：存的時候可能是舊前端（沒提醒過），確認前同樣提醒
    if (hostRuling && checkGoals) warnGoalsMismatch(timeline, m.resetRev, score);
    if (!hostRuling && derived.goals > 0
      && (derived.home !== score.home || derived.away !== score.away)) {
      throw pre('SCORE_MISMATCH', { home: derived.home, away: derived.away });
    }
    // 找到 pkStart 後，seq 更大的一般 goal 一律 SCORE_MISMATCH。
    // 「一律」指這種 goal 出現就拒：含已作廢的 goal，也含場上比分與事件重算相同的情況。
    // 不是只在數字對不上時才拒。主辦裁定（resultSource=host）與上面的比分對帳一樣略過。
    if (!hostRuling && goalAfterPkStart(events, m.resetRev)) {
      throw pre('SCORE_MISMATCH', { home: derived.home, away: derived.away });
    }
    // PK 對帳與正規比分同一批 timeline／voids。只計最早 pkStart 之後的 pk。沒有 pkStart 就不比。
    const derivedPk = derivedPenaltyOf(events, voided, m.resetRev);
    if (!hostRuling && derivedPk.shots > 0) {
      const stored = storedPenalty(m.snap.get('penaltyScore'));
      if (stored == null || stored.home !== derivedPk.home || stored.away !== derivedPk.away) {
        throw pre('PENALTY_MISMATCH', { home: derivedPk.home, away: derivedPk.away });
      }
    }
    const points = resolveRules(await divisionRecord(deps, tx, cid, m.snap)).points;
    const now = FieldValue.serverTimestamp();
    tx.update(m.ref, {
      status: 'confirmed', confirmedAt: now, lock: { locked: true }, result: resultOf(score, points),
      rev: m.rev + 1, updatedAt: now
    });
    writeAudit(deps, tx, cid, caller, 'confirmMatchResult', { mtId, score, derivedGoals: derived.goals });
    return { mtId, status: 'confirmed', rev: m.rev + 1 };
  });
}

export async function setWalkover(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'mtId', 'expectedRev', 'forfeitSide', 'reason']);
  const { cid, mtId, expectedRev } = matchIds(input);
  const forfeitSide = requireEnum(input.forfeitSide, ['home', 'away'] as const, 'forfeitSide');
  const reason = statusReasonOf(input.reason);
  return deps.db.runTransaction(async tx => {
    const comp = await hostComp(deps, tx, caller, gate, cid);
    assertNotEnded(deps, comp, caller);
    assertResultEditable(comp);
    const m = await loadMatch(deps, tx, cid, mtId, expectedRev);
    assertTeamsSet(m.snap);
    if (!['scheduled', 'postponed', 'finished'].includes(m.status)) throw pre('MATCH_STATE', { status: m.status });
    const wo = resolveRules(await divisionRecord(deps, tx, cid, m.snap)).walkover;
    const winSide = forfeitSide === 'home' ? 'away' : 'home';
    const score = { home: winSide === 'home' ? wo.scoreFor : wo.scoreAgainst, away: winSide === 'away' ? wo.scoreFor : wo.scoreAgainst };
    const now = FieldValue.serverTimestamp();
    tx.update(m.ref, {
      status: 'walkover', walkoverSide: forfeitSide, score, penaltyScore: null, lock: { locked: true },
      ...(m.snap.get('finishedAt') ? {} : { finishedAt: now }),
      confirmedAt: now, resultSource: 'host',
      result: {
        winner: winSide, method: 'walkover',
        homePoints: winSide === 'home' ? wo.awardPoints : wo.penaltyPoints,
        awayPoints: winSide === 'away' ? wo.awardPoints : wo.penaltyPoints
      },
      clockBase: CLEAR_CLOCK, rev: m.rev + 1, updatedAt: now
    });
    // 原因只進稽核（可能含個資），公開場次只放棄權方
    tx.delete(m.ref.collection('control').doc('scorer'));
    writeAudit(deps, tx, cid, caller, 'setWalkover', { mtId, forfeitSide, reason });
    return { mtId, status: 'walkover', rev: m.rev + 1 };
  });
}

export async function resetMatch(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'mtId', 'expectedRev', 'reason']);
  const { cid, mtId, expectedRev } = matchIds(input);
  const reason = statusReasonOf(input.reason);
  return deps.db.runTransaction(async tx => {
    const comp = await hostComp(deps, tx, caller, gate, cid);
    assertNotEnded(deps, comp, caller);
    if (!['published', 'postponed'].includes(comp.status)) throw pre('STATUS_NOT_EDITABLE', { status: comp.status });
    const m = await loadMatch(deps, tx, cid, mtId, expectedRev);
    if (!canResetMatch(m.status)) throw pre('NOTHING_TO_RESET');
    const rev = m.rev + 1;
    // 取消場回到未賽：有開賽時間為 scheduled，否則 postponed，並清掉取消欄位。
    const status = statusAfterReset(m.kickoffMs);
    const now = FieldValue.serverTimestamp();
    // 確認或棄權被重置才蓋 scoreCorrectedAt。尚未確認的場次不新增，也不刪已有戳記。
    const stampCorrected = m.status === 'confirmed' || m.status === 'walkover';
    tx.update(m.ref, {
      status, score: { home: 0, away: 0 }, penaltyScore: null, lock: { locked: false },
      finishedAt: null, confirmedAt: null, result: null, walkoverSide: null, resultSource: null,
      cancelReason: FieldValue.delete(), cancelledAt: FieldValue.delete(),
      clockBase: CLEAR_CLOCK, rev, resetRev: rev,
      ...(stampCorrected ? { scoreCorrectedAt: now } : {}),
      updatedAt: now
    });
    // 重置後要重新接手（§6.3-2）
    tx.delete(m.ref.collection('control').doc('scorer'));
    writeAudit(deps, tx, cid, caller, 'resetMatch', { mtId, from: m.status, reason });
    return { mtId, status, rev };
  });
}

export async function cancelMatch(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'mtId', 'expectedRev', 'reason']);
  const { cid, mtId, expectedRev } = matchIds(input);
  const reason = hostReasonOf(input.reason, gate.bannedWords);
  return deps.db.runTransaction(async tx => {
    const comp = await hostComp(deps, tx, caller, gate, cid);
    assertNotEnded(deps, comp, caller);
    // Flash 初審 P2：與登錄比分、重置同一套賽事狀態檢查（只有 published 可改場次結果）
    assertResultEditable(comp);
    const m = await loadMatch(deps, tx, cid, mtId, expectedRev);
    assertTeamsSet(m.snap);
    if (!canCancelMatch(m.status)) throw pre('MATCH_STATE', { status: m.status });
    const rev = m.rev + 1;
    const now = FieldValue.serverTimestamp();
    tx.update(m.ref, {
      // 取消待確認場次時解除鎖定，避免記分端仍以為比分鎖住（比分保留供稽核，不計分）
      status: 'cancelled', cancelReason: reason, cancelledAt: now, lock: { locked: false }, rev, updatedAt: now
    });
    // 系統公告不占手動 20 則。賽事根文件這筆交易已經讀過，不再讀。
    const notice = appendSystemNotice(tx, {
      ref: deps.db.doc(`competitions/${cid}`),
      notices: comp.notices,
      at: Timestamp.fromMillis(deps.now().getTime()),
      by: actorHash(cid, caller.uid)
    }, {
      kind: 'system',
      text: cancelNoticeText({
        kickoffMs: m.kickoffMs,
        homeName: sideName(m.snap.get('home'), '主隊'),
        awayName: sideName(m.snap.get('away'), '客隊'),
        reason
      })
    });
    writeAudit(deps, tx, cid, caller, 'cancelMatch', { mtId, from: m.status, reason });
    return { mtId, status: 'cancelled' as const, rev, noticeId: notice.id };
  });
}

function sideName(raw: unknown, fallback: string): string {
  if (raw && typeof raw === 'object' && typeof (raw as { name?: unknown }).name === 'string') {
    const name = (raw as { name: string }).name.trim();
    if (name) return name;
  }
  // 籤位模型：待定場次（有籤位、沒有隊伍）寫「待定」，不寫主隊／客隊
  if (raw && typeof raw === 'object') {
    const o = raw as { teamId?: unknown; slot?: unknown };
    if ((o.teamId == null || o.teamId === '') && typeof o.slot === 'number') return '待定';
  }
  return fallback;
}

export async function endCompetition(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'reason']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const reason = hostReasonOf(input.reason, gate.bannedWords);
  return deps.db.runTransaction(async tx => {
    // 手動結束只限主辦或管理員
    const comp = await hostComp(deps, tx, caller, gate, cid, { primaryOnly: true });
    if (comp.status !== 'published') throw pre('STATUS_NOT_EDITABLE', { status: comp.status });
    if (comp.endedAt) throw pre('COMPETITION_ENDED');
    // 沒排賽程也能手動結束（站長 11-23：只用來報名、不在系統排賽程的賽事）；取代原本「至少一組有賽程」的 SCHEDULE_REQUIRED。
    // 未確認場次留在原狀態，不在這裡改、也不計分。
    const now = FieldValue.serverTimestamp();
    tx.update(deps.db.doc(`competitions/${cid}`), {
      endedAt: now, endedBy: 'host', endReason: reason,
      stateVersion: FieldValue.increment(1), updatedAt: now
    });
    writeAudit(deps, tx, cid, caller, 'endCompetition', { reason });
    return { cid, endedBy: 'host' as const };
  });
}

export async function restoreCompetition(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'reason']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const reason = hostReasonOf(input.reason, gate.bannedWords);
  return deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    if (!isAdmin(caller)) throw deny('NOT_ADMIN');
    if (comp.deletingAt) throw pre('COMPETITION_DELETING');
    if (!comp.endedAt) throw pre('COMPETITION_NOT_ENDED');
    const endedBy = comp.endedBy;
    if (endedBy !== 'host' && endedBy !== 'auto') {
      throw pre('RESTORE_NOT_ALLOWED', { endedBy: typeof endedBy === 'string' ? endedBy : '' });
    }
    const now = FieldValue.serverTimestamp();
    tx.update(deps.db.doc(`competitions/${cid}`), {
      endedAt: null, endedBy: null, endReason: null,
      // 恢復後暫停自動結束 14 天，否則隔天 cpDaily 會馬上再結束（§3.835 裁定 3；host 與 auto 恢復都寫）
      autoEndHoldUntil: Timestamp.fromMillis(deps.now().getTime() + AUTO_END_AFTER_MS),
      stateVersion: FieldValue.increment(1), updatedAt: now
    });
    writeAudit(deps, tx, cid, caller, 'restoreCompetition', { reason, from: endedBy });
    return { cid, restored: true as const };
  });
}

export async function recalcStandings(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'dvId']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const dvId = requireId(input.dvId, DVID_RE, 'dvId');
  // 權限在交易外先判（全量重算本身各組各自交易）
  await deps.db.runTransaction(async tx => {
    await hostComp(deps, tx, caller, gate, cid);
    const dv = await readDoc(deps, tx, deps.db.doc(`competitions/${cid}/divisions/${dvId}`));
    if (!dv.exists) throw new CpError('not-found', 'DIVISION_NOT_FOUND');
    if (!dv.get('schedule')) throw pre('SCHEDULE_REQUIRED');
  });
  const written = await recomputeDivisionStandings(deps, cid, dvId);
  await deps.db.runTransaction(async tx => {
    writeAudit(deps, tx, cid, caller, 'recalcStandings', { dvId, standings: written });
  });
  return { dvId, standings: written };
}

/** 裁定原因：既有單行清理與禁用詞，1～200 字（空字串當缺欄位）。 */
const TIE_REASON_MAX = 200;
const GROUP_RE = /^[A-Za-z0-9]{1,8}$/;

function tieReasonOf(v: unknown, bannedWords: readonly string[]): string {
  const reason = requireLine(v, 'reason', 1, TIE_REASON_MAX);
  if (findBannedWord(reason, bannedWords)) throw bad('BANNED_WORD', { field: 'reason' });
  return reason;
}

function groupIdOf(v: unknown): string {
  if (v == null || v === '') return 'A';
  if (typeof v !== 'string' || !GROUP_RE.test(v)) throw bad('FIELD_FORMAT', { field: 'groupId' });
  return v;
}

function idListOf(v: unknown, field: string): string[] {
  if (!Array.isArray(v) || v.length < 2 || v.length > SCHEDULE_LIMITS.teamsMax) {
    throw bad('FIELD_RANGE', { field, min: 2, max: SCHEDULE_LIMITS.teamsMax });
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const x of v) {
    const id = requireId(x, ENID_RE, field);
    if (seen.has(id)) throw bad('FIELD_RANGE', { field, min: 2, max: SCHEDULE_LIMITS.teamsMax });
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

interface TieGroup {
  ref: DocumentReference;
  version: number;
  prev: Partial<StandingDoc> | null;
  teamIds: string[];
  matches: MatchLike[];
  /** 已讀組別解析出的計分輸入。不再讀一次。 */
  inputs: ReturnType<typeof engineInputsOf>;
  names: Record<string, string>;
  /** 組別文件已讀過的名稱。重寫積分榜時帶上，避免整份 set 把 divisionName 清掉。 */
  divisionName: string;
}

/** 交易內讀組別、積分榜、該組場次。expectedVersion 有帶且不符就 REV_CONFLICT（此時還沒讀場次）。 */
async function loadTieGroup(
  deps: CpDeps,
  tx: Transaction,
  cid: string,
  dvId: string,
  groupId: string,
  expectedVersion: number | null
): Promise<TieGroup> {
  const dv = await readDoc(deps, tx, deps.db.doc(`competitions/${cid}/divisions/${dvId}`));
  if (!dv.exists) throw new CpError('not-found', 'DIVISION_NOT_FOUND');
  const schedule = dv.get('schedule') as { ranking?: unknown; groups?: Array<{ groupId?: unknown; teamIds?: unknown }> } | undefined;
  const groups = Array.isArray(schedule?.groups) ? schedule.groups : [];
  const group = groups.find(g => g?.groupId === groupId);
  const teamIds = Array.isArray(group?.teamIds)
    ? group.teamIds.filter((id): id is string => typeof id === 'string')
    : [];
  if (!schedule || teamIds.length < 2) throw pre('SCHEDULE_REQUIRED');
  const ref = standingRef(deps, cid, dvId, 'group', groupId);
  const prevSnap = await readDoc(deps, tx, ref);
  if (!prevSnap.exists) throw new CpError('not-found', 'STANDING_NOT_FOUND');
  const prev = prevSnap.data() as Partial<StandingDoc>;
  const version = prev.version;
  if (typeof version !== 'number' || !Number.isInteger(version)) throw pre('STANDING_CORRUPT');
  if (expectedVersion != null && version !== expectedVersion) throw pre('REV_CONFLICT', { version });
  const snap = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/matches`)
    .where('divisionId', '==', dvId).where('stageId', '==', 'group').where('groupId', '==', groupId).limit(400));
  const all = snap.docs.map(d => ({ matchId: d.id, ...d.data() }) as MatchLike);
  const names: Record<string, string> = {};
  for (const m of all) {
    for (const side of ['home', 'away'] as const) {
      const t = m[side];
      if (t && typeof t.teamId === 'string' && typeof t.name === 'string') names[t.teamId] = t.name;
    }
  }
  const counted = standingMatchesOf(all);
  const divisionName = typeof dv.get('name') === 'string' ? dv.get('name') as string : '';
  return {
    ref, version, prev, teamIds, matches: counted, names, divisionName,
    inputs: engineInputsOf(resolveRules((dv.data() ?? {}) as Record<string, unknown>))
  };
}

function buildGroupStanding(
  cid: string,
  dvId: string,
  groupId: string,
  bundle: TieGroup,
  overrides: TieOverrides
): StandingDoc {
  const teamMeta = Object.fromEntries(Object.entries(bundle.names).map(([id, name]) => [id, { teamId: id, name }]));
  return buildStanding({
    competitionId: cid, divisionId: dvId, stageId: 'group', groupId,
    teamIds: bundle.teamIds, matches: bundle.matches,
    rule: bundle.inputs.rule,
    opts: { ...bundle.inputs.opts, teamMeta },
    prev: { version: bundle.version, ...overrides, rows: bundle.prev?.rows }
  });
}

function commitGroupStanding(tx: Transaction, bundle: TieGroup, doc: StandingDoc, computedBy: string): void {
  const now = FieldValue.serverTimestamp();
  tx.set(bundle.ref, { ...doc, divisionName: bundle.divisionName, computedBy, updatedAt: now });
}

function rankBrief(rows: StandingRow[]) {
  return rows.map(r => ({
    teamId: r.teamId,
    rank: typeof r.rank === 'number' ? r.rank : null,
    decidedBy: r.decidedBy === 'host' || r.decidedBy === 'drawLots' ? r.decidedBy : null
  }));
}

export async function resolveTie(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'dvId', 'groupId', 'order', 'method', 'reason', 'expectedVersion']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const dvId = requireId(input.dvId, DVID_RE, 'dvId');
  const groupId = groupIdOf(input.groupId);
  const order = idListOf(input.order, 'order');
  const method = requireEnum(input.method, ['host', 'drawLots'] as const, 'method');
  const reason = tieReasonOf(input.reason, gate.bannedWords);
  const expectedVersion = int(input.expectedVersion, 'expectedVersion', 0, 1_000_000);
  return deps.db.runTransaction(async tx => {
    const comp = await hostComp(deps, tx, caller, gate, cid);
    assertNotEnded(deps, comp, caller);
    const bundle = await loadTieGroup(deps, tx, cid, dvId, groupId, expectedVersion);
    // 用目前場次重算後的自然名次判斷，不沿用可能已過期的列。先不套用舊裁定。
    const teamMeta = Object.fromEntries(Object.entries(bundle.names).map(([id, name]) => [id, { teamId: id, name }]));
    const natural = buildStanding({
      competitionId: cid, divisionId: dvId, stageId: 'group', groupId,
      teamIds: bundle.teamIds, matches: bundle.matches,
      rule: bundle.inputs.rule,
      opts: { ...bundle.inputs.opts, teamMeta },
      prev: { version: bundle.version, manualOverride: { enabled: false, by: null, at: null, reason: null } }
    });
    if (!matchesPendingTie(natural.rows, order)) throw pre('TIE_NOT_PENDING');
    // 同一群重新裁定就取代；另一群的裁定移到 moreOverrides 照舊生效
    // （取代原本「只存一筆，另一群先撤銷才能裁定」：兩群各自同分時永遠裁不完）。
    const now = FieldValue.serverTimestamp();
    const override: ManualOverride = {
      enabled: true, by: actorHash(cid, caller.uid), at: now, reason, method, order, decidedAt: now
    };
    const doc = buildGroupStanding(cid, dvId, groupId, bundle, withTieDecision(standingPrevOf(bundle.prev), override));
    await refreshConfirmChampions(deps, tx, cid, comp, { divisionId: dvId, groupId, rows: doc.rows });
    commitGroupStanding(tx, bundle, doc, 'cpHost:resolveTie');
    writeAudit(deps, tx, cid, caller, 'resolveTie', { dvId, groupId, method, reason, order, fromVersion: bundle.version });
    return { dvId, groupId, version: doc.version, method, hasUnresolvedTie: doc.hasUnresolvedTie, rows: rankBrief(doc.rows) };
  });
}

export async function clearTieDecision(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'dvId', 'groupId', 'teamIds', 'reason', 'expectedVersion']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const dvId = requireId(input.dvId, DVID_RE, 'dvId');
  const groupId = groupIdOf(input.groupId);
  // 沒給 teamIds＝撤最近一次那筆（舊畫面看到的就是它）
  const teamIds = input.teamIds == null ? null : idListOf(input.teamIds, 'teamIds');
  const reason = tieReasonOf(input.reason, gate.bannedWords);
  const expectedVersion = int(input.expectedVersion, 'expectedVersion', 0, 1_000_000);
  return deps.db.runTransaction(async tx => {
    const comp = await hostComp(deps, tx, caller, gate, cid);
    assertNotEnded(deps, comp, caller);
    const bundle = await loadTieGroup(deps, tx, cid, dvId, groupId, expectedVersion);
    const left = withoutTieDecision(standingPrevOf(bundle.prev), teamIds);
    if (!left) throw pre('TIE_NO_DECISION');
    const doc = buildGroupStanding(cid, dvId, groupId, bundle, left);
    await refreshConfirmChampions(deps, tx, cid, comp, { divisionId: dvId, groupId, rows: doc.rows });
    commitGroupStanding(tx, bundle, doc, 'cpHost:clearTieDecision');
    writeAudit(deps, tx, cid, caller, 'clearTieDecision', { dvId, groupId, reason, ...(teamIds ? { teamIds } : {}), fromVersion: bundle.version });
    return { dvId, groupId, version: doc.version, hasUnresolvedTie: doc.hasUnresolvedTie, rows: rankBrief(doc.rows) };
  });
}

/**
 * 唯讀。查詢不寫稽核：紀錄只留在裁定與撤銷。
 * 放在 cpHost 是因為要比對主辦身分，而且讀取預算要能用 ReadMeter 斷言。
 * 逐項數字走引擎 explainTie（orderTied／miniTable），不在這裡重算一套排序。
 */
export async function explainTie(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'dvId', 'groupId', 'teamIds']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const dvId = requireId(input.dvId, DVID_RE, 'dvId');
  const groupId = groupIdOf(input.groupId);
  const teamIds = idListOf(input.teamIds, 'teamIds');
  return deps.db.runTransaction(async tx => {
    await hostComp(deps, tx, caller, gate, cid);
    const bundle = await loadTieGroup(deps, tx, cid, dvId, groupId, null);
    if (teamIds.some(id => !bundle.teamIds.includes(id))) throw pre('TEAM_NOT_IN_STANDING');
    const { rule, opts } = bundle.inputs;
    const meta = Object.fromEntries(Object.entries(bundle.names).map(([id, name]) => [id, { teamId: id, name }]));
    const tallyOpts = { ...opts, teamMeta: meta };
    // 列上的積分用全組場次。explainTie 自己再跑同一套 orderTied，這裡不先排名。
    const rows = computeRows(bundle.teamIds, bundle.matches, rule, tallyOpts);
    // Flash 初審 P2：只比較積分相同的隊伍，避免對任意子集重比而得出和全組名次不一致的說明
    const pts = new Set(rows.filter(r => teamIds.includes(r.teamId)).map(r => r.points));
    if (pts.size !== 1) throw pre('TIE_NOT_SAME_POINTS');
    const explained = explainTieCalc(rows, bundle.matches, rule, teamIds, tallyOpts);
    const stored = new Map((bundle.prev?.rows ?? []).map(r => [r.teamId, r]));
    const marks = teamIds.map(teamId => {
      const row = stored.get(teamId);
      const decidedBy = row?.decidedBy === 'host' || row?.decidedBy === 'drawLots' ? row.decidedBy : null;
      return { teamId, rank: typeof row?.rank === 'number' ? row.rank : null, decidedBy };
    });
    return {
      dvId, groupId,
      naturalOrder: explained.naturalOrder,
      steps: explained.steps,
      splits: explained.splits,
      decidedCriterion: explained.decidedCriterion,
      pending: explained.pending,
      pendingCriterion: explained.pendingCriterion,
      matchIds: explained.matchIds,
      decision: tieDecisionView(tieOverrideFor(standingPrevOf(bundle.prev), teamIds), bundle.prev?.rows ?? null),
      marks
    };
  });
}

// ── 公告（F4）──────────────────────────────────────────────────────────
function writeNotices(tx: Transaction, deps: CpDeps, cid: string, notices: Notice[]): void {
  tx.update(deps.db.doc(`competitions/${cid}`), { notices, updatedAt: FieldValue.serverTimestamp() });
}

export async function postNotice(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'text']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const text = noticeTextOf(input.text, gate.bannedWords);
  return deps.db.runTransaction(async tx => {
    const comp = await hostComp(deps, tx, caller, gate, cid);
    const notice: Notice = {
      id: newId('nt'),
      text,
      kind: 'host',
      at: Timestamp.fromMillis(deps.now().getTime()),
      by: actorHash(cid, caller.uid)
    };
    const notices = pushNotice(noticesOf(comp.notices), notice);
    writeNotices(tx, deps, cid, notices);
    writeAudit(deps, tx, cid, caller, 'postNotice', { noticeId: notice.id, kind: 'host', text });
    return { noticeId: notice.id, kind: 'host' as const };
  });
}

export async function deleteNotice(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'noticeId']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const noticeId = requireId(input.noticeId, NOTICE_ID_RE, 'noticeId');
  return deps.db.runTransaction(async tx => {
    const comp = await hostComp(deps, tx, caller, gate, cid);
    const { notices, removed } = removeNotice(noticesOf(comp.notices), noticeId);
    writeNotices(tx, deps, cid, notices);
    writeAudit(deps, tx, cid, caller, 'deleteNotice', { noticeId, kind: removed.kind, text: removed.text });
    return { noticeId, kind: removed.kind };
  });
}

export const MATCH_HOST_ACTIONS = {
  generateSchedule,
  clearSchedule,
  swapSlots,
  shuffleSlots,
  resizeDivision,
  rescheduleMatch,
  setMatchLive,
  setMatchHighlights,
  shiftMatchDay,
  swapMatches,
  recordResult,
  confirmMatchResult,
  setWalkover,
  resetMatch,
  cancelMatch,
  endCompetition,
  restoreCompetition,
  recalcStandings,
  resolveTie,
  clearTieDecision,
  explainTie,
  postNotice,
  deleteNotice
} as const;
