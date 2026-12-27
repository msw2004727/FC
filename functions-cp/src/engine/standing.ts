/**
 * 積分榜計算。純函式，不呼叫 Date.now()。
 * standing id 維持 `${divisionId}__${stageId}__${groupId}`，不帶 competitionId。
 * 參數與輸出欄位的 eventId 改名為 competitionId。
 */

import type { MatchLike, RankingRule, StandingDoc, StandingRow, TallyOpts, TeamInfo } from './types.js';
import {
  DEFAULT_POINTS, DEFAULT_WALKOVER, WITHDRAWAL_POLICY,
  effectiveScore, isCompleted, tallyMatches
} from './tally.js';
import { applyManualRanking, fairPlayByTeam, manualPinsOf, pendingTieGroups, rankRows } from './ranking.js';

export { applyManualRanking, manualPinsOf };
export { DEFAULT_POINTS, DEFAULT_WALKOVER, WITHDRAWAL_POLICY, isCompleted, effectiveScore };

const FORM_LIMIT = 5;

function orderOf(order: StandingDoc['manualOverride']['order']): order is string[] {
  return Array.isArray(order) && order.length >= 2 && order.every(id => typeof id === 'string') && new Set(order).size === order.length;
}

function sameMembers(group: readonly string[], order: readonly string[]): boolean {
  return group.length === order.length && order.every(id => group.includes(id));
}

type Override = StandingDoc['manualOverride'];

/** 積分榜文件上的裁定欄位。重算時一律用這個帶前一版，不要自己挑欄位（漏 moreOverrides 就會掉裁定）。 */
export interface StandingPrev {
  version?: number;
  manualOverride?: Override;
  moreOverrides?: Override[];
  rows?: StandingRow[];
}

export function standingPrevOf(data: Partial<StandingDoc> | null | undefined): StandingPrev | null {
  if (!data) return null;
  return { version: data.version, manualOverride: data.manualOverride, moreOverrides: data.moreOverrides, rows: data.rows };
}

/** 讀其他群的裁定。格式不對、或成員跟前面的重疊就略過那筆，不讓整張榜算不出來。 */
function moreOverridesOf(value: unknown, main: Override | null | undefined): Override[] {
  if (!Array.isArray(value)) return [];
  const used = new Set<string>(main?.enabled === true && orderOf(main.order) ? main.order : []);
  const out: Override[] = [];
  for (const item of value as Array<Override | null | undefined>) {
    if (!item || typeof item !== 'object' || item.enabled !== true || !orderOf(item.order)) continue;
    if (item.order.some(id => used.has(id))) continue;
    item.order.forEach(id => used.add(id));
    out.push({ ...item, by: null });
  }
  return out;
}

export interface TieOverrides {
  manualOverride: Override;
  moreOverrides: Override[];
}

/** 加上（或取代）一群的裁定。成員有重疊的舊筆拿掉，其餘移到 moreOverrides。 */
export function withTieDecision(prev: StandingPrev | null | undefined, next: Override): TieOverrides {
  const main = prev?.manualOverride;
  const members = new Set(next.order ?? []);
  const rest = [...(main?.enabled === true && orderOf(main.order) ? [main] : []), ...moreOverridesOf(prev?.moreOverrides, main)];
  return {
    manualOverride: next,
    moreOverrides: rest.filter(o => !(o.order ?? []).some(id => members.has(id))).map(o => ({ ...o, by: null }))
  };
}

/** 撤銷一群的裁定。沒給 teamIds 就撤 manualOverride 那筆，再遞補一筆。找不到回 null。 */
export function withoutTieDecision(prev: StandingPrev | null | undefined, teamIds?: readonly string[] | null): TieOverrides | null {
  const main = prev?.manualOverride;
  const more = moreOverridesOf(prev?.moreOverrides, main);
  const all = [...(main && tieDecisionView(main) ? [main] : []), ...more];
  const at = teamIds ? all.findIndex(o => orderOf(o.order) && sameMembers(teamIds, o.order)) : 0;
  if (at < 0 || !all[at]) return null;
  const rest = all.filter((_, i) => i !== at);
  return { manualOverride: rest[0] ?? clearedManualOverride(), moreOverrides: rest.slice(1) };
}

/** 查詢的隊伍裡有哪一群裁定過就回那筆；都沒有回 manualOverride。 */
export function tieOverrideFor(prev: StandingPrev | null | undefined, teamIds: readonly string[]): Override | null {
  const main = prev?.manualOverride ?? null;
  const all = [...(main ? [main] : []), ...moreOverridesOf(prev?.moreOverrides, main)];
  return all.find(o => orderOf(o.order) && o.order.every(id => teamIds.includes(id))) ?? main;
}

/** 撤銷裁定時寫回的空覆寫。多出來的鍵明示清掉，避免舊順序留在文件上。 */
export function clearedManualOverride(): StandingDoc['manualOverride'] {
  return { enabled: false, by: null, at: null, reason: null, method: null, order: null, decidedAt: null };
}

export interface TieDecisionView {
  active: boolean;
  method: 'host' | 'drawLots' | null;
  reason: string | null;
  decidedAt: unknown;
  order: string[];
  by: string | null;
}

/**
 * 積分榜上的裁定紀錄。沒有紀錄回 null。
 * 有傳 rows 時，active 還要這次名次真的套上（列上有 decidedBy）。
 * 沒傳 rows 時，active 只看 enabled 與 order。
 */
export function tieDecisionView(
  o: StandingDoc['manualOverride'] | null | undefined,
  rows?: Array<{ teamId?: string | null; decidedBy?: string | null }> | null
): TieDecisionView | null {
  if (!o) return null;
  const order = Array.isArray(o.order) ? o.order.filter((id): id is string => typeof id === 'string') : [];
  const method = o.method === 'host' || o.method === 'drawLots' ? o.method : null;
  const reason = typeof o.reason === 'string' && o.reason ? o.reason : null;
  const by = typeof o.by === 'string' && o.by ? o.by : null;
  const marked = !rows || order.every(id => {
    const row = rows.find(r => r.teamId === id);
    return row?.decidedBy === 'host' || row?.decidedBy === 'drawLots';
  });
  const active = o.enabled === true && order.length >= 2 && marked;
  if (o.enabled !== true && order.length === 0 && method == null && reason == null) return null;
  return { active, method, reason, decidedAt: o.decidedAt ?? o.at ?? null, order, by };
}

export function computeRows(
  teamIds: string[],
  matches: MatchLike[],
  rule: Pick<RankingRule, 'points'> | null | undefined,
  opts: TallyOpts = {}
): StandingRow[] {
  const tallyOpts: TallyOpts = { ...opts, points: { ...DEFAULT_POINTS, ...(rule?.points || {}) } };
  const { stats, countedMatchIds } = tallyMatches(teamIds, matches, tallyOpts);

  const cards = (opts.cardEvents || []).filter(c => c.matchId && countedMatchIds.has(c.matchId));
  const fp = fairPlayByTeam(cards, opts.fairPlay);

  const meta: Record<string, TeamInfo> = opts.teamMeta || {};
  const rows: StandingRow[] = [];
  for (const [teamId, st] of stats) {
    const f = fp.get(teamId) || { fairPlayPoints: 0, yellow: 0, red: 0 };
    const m = meta[teamId] || {};
    rows.push({
      teamId,
      name: m.name ?? null,
      abbr: m.abbr ?? null,
      logoUrl: m.logoUrl ?? null,
      seed: m.seed ?? null,
      played: st.played, win: st.win, draw: st.draw, loss: st.loss,
      goalsFor: st.goalsFor, goalsAgainst: st.goalsAgainst, goalDiff: st.goalDiff,
      points: st.points,
      yellow: f.yellow, red: f.red, fairPlayPoints: f.fairPlayPoints,
      form: st.form.slice(-FORM_LIMIT),
      tieBreakTrace: [],
      locked: false,
      note: ''
    });
  }
  return rows;
}

export function buildStanding({
  competitionId,
  divisionId,
  stageId,
  groupId,
  teamIds,
  matches,
  rule,
  opts = {},
  prev = null,
  manualPins = null
}: {
  competitionId: string;
  divisionId: string;
  stageId: string;
  groupId: string;
  teamIds: string[];
  matches: MatchLike[];
  rule: RankingRule;
  opts?: TallyOpts;
  prev?: StandingPrev | null;
  manualPins?: Array<{ teamId: string; rank: number }> | null;
}): StandingDoc {
  const raw = computeRows(teamIds, matches, rule, opts);
  let { rows, hasUnresolvedTie } = rankRows(raw, matches, rule, opts);

  // 先複製再決定要不要套用，避免改到呼叫端手上的前一版。
  const manualOverride: StandingDoc['manualOverride'] = prev?.manualOverride
    ? { ...prev.manualOverride }
    : { enabled: false, by: null, at: null, reason: null };
  const moreOverrides = moreOverridesOf(prev?.moreOverrides, manualOverride);
  const ordered = [manualOverride, ...moreOverrides].filter(o => o.enabled && orderOf(o.order));

  if (manualPins != null) {
    // 呼叫端明示釘名次（舊測試與舊路徑）。不在這裡判斷失效。
    if (manualPins.length) {
      rows = applyManualRanking(rows, manualPins);
      hasUnresolvedTie = rows.some(r => r.hasUnresolvedTie === true);
    }
  } else if (ordered.length) {
    const groups = pendingTieGroups(rows);
    const pins: Array<{ teamId: string; rank: number }> = [];
    const methodOf = new Map<string, 'host' | 'drawLots'>();
    for (const override of ordered) {
      const order = override.order as string[];
      const hit = groups.find(g => sameMembers(g, order));
      const start = hit ? rows.find(r => r.teamId === hit[0])?.rank : undefined;
      if (!hit || typeof start !== 'number') continue;
      // 成員與目前待裁定群完全相同才套用。名次帶跟這群現在的起始名次走，可以整段上移或下移。
      order.forEach((teamId, i) => {
        pins.push({ teamId, rank: start + i });
        methodOf.set(teamId, override.method === 'drawLots' ? 'drawLots' : 'host');
      });
    }
    if (pins.length) {
      // 各群一次套用：分次套會把前一群的 locked 洗掉
      rows = applyManualRanking(rows, pins).map(r => {
        const method = methodOf.get(r.teamId);
        return method ? { ...r, decidedBy: method } : r;
      });
      hasUnresolvedTie = rows.some(r => r.hasUnresolvedTie === true);
    }
    // 不再同分或成員變了：不套用。列是新算的，沒有 decidedBy。
    // 紀錄留在 manualOverride。之後若又是同一群人同分，會再套用。撤銷才把紀錄清掉。
  } else if (manualOverride.enabled) {
    // 舊資料沒有 order，仍用被鎖住的列撐過重算。
    const pins = manualPinsOf(prev);
    if (pins.length) {
      rows = applyManualRanking(rows, pins);
      hasUnresolvedTie = rows.some(r => r.hasUnresolvedTie === true);
    }
  }

  return {
    standingId: standingIdOf(divisionId, stageId, groupId),
    competitionId,
    divisionId,
    stageId,
    groupId,
    rows,
    computedBy: 'fn:recalcStanding',
    version: (prev?.version ?? 0) + 1,
    hasUnresolvedTie,
    manualOverride,
    ...(moreOverrides.length ? { moreOverrides } : {})
  };
}

/** id 格式：`${divisionId}__${stageId}__${groupId}`，不含 competitionId。 */
export function standingIdOf(divisionId: string, stageId: string, groupId: string): string {
  return `${divisionId}__${stageId}__${groupId}`;
}

export function isStaleWrite(
  current: { version?: number } | null | undefined,
  incoming: { version?: number } | null | undefined
): boolean {
  if (!current) return false;
  return (incoming?.version ?? 0) <= (current.version ?? 0);
}

export function diffRanking(
  before: { rows?: Array<{ teamId: string; rank?: number }> } | null | undefined,
  after: { rows?: Array<{ teamId: string; rank?: number }> } | null | undefined
): { changed: boolean; movedTeamIds: string[]; removedTeamIds: string[]; addedTeamIds: string[] } {
  const b = new Map((before?.rows || []).map(r => [r.teamId, r.rank]));
  const a = new Map((after?.rows || []).map(r => [r.teamId, r.rank]));
  const moved = [...a.keys()].filter(id => b.has(id) && b.get(id) !== a.get(id));
  const removed = [...b.keys()].filter(id => !a.has(id));
  const added = [...a.keys()].filter(id => !b.has(id));
  return {
    changed: moved.length + removed.length + added.length > 0,
    movedTeamIds: moved.sort(),
    removedTeamIds: removed.sort(),
    addedTeamIds: added.sort()
  };
}
