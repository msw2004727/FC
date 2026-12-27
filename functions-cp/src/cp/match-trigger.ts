/**
 * 觸發器 cpOnMatchWritten 的處理函式（§6.2）＋積分重算共用。
 * - 每次都讀「目前」狀態重算，不信觸發事件內容：亂序、重送都冪等（同輸入同輸出，版本只會往上）。
 * - 積分只算 confirmed／walkover；只重建該場所在的組（增量），stageId／groupId 一律取場次文件（§3.250-4）。
 * - 全量重算（recomputeDivisionStandings）走同一個 recomputeStanding，逐組重建；主辦／管理員對帳鈕用。
 * - 摘要片：條目沒變就不寫；開賽日期改了從舊片移除。狀態改成 cancelled 時 st 一併變成 cancelled。
 * - 全部場次已解決（confirmed／walkover／cancelled）後寫 endedAt（endedBy:'confirm'）。
 *   已解決場次回到未解決（含取消恢復成未賽）就清掉這次確認結束。手動結束（host）與自動結束（auto）不在這裡清。
 * - K3：進入或離開 confirmed 時更新射手榜。確認結束的同一筆寫入冠軍名，解除時刪除。
 *   進行中的進球、牌、換人、改期只寫摘要（afterHint 有值且兩邊都未計分、未解決時不重讀）。
 *   只改直播連結／精華／觀眾直播數（linksOnlyChange）不論場次狀態都只寫摘要。
 * - 場次被刪除時清掉它的觀眾直播清單與歸屬（fan-live.ts cleanupFanLive）。
 *   確認結束後，重算積分榜（recomputeStanding）與 match-host 的同分裁定、撤銷都經 refreshConfirmChampions 更正冠軍名：
 *   末兩場幾乎同時確認時，先跑的觸發器可能用另一場還沒算進去的積分榜結束賽事。
 */
import { LIMITS } from './validate.js';
import type { DocumentData, DocumentReference, Transaction } from 'firebase-admin/firestore';
import {
  buildStanding, engineInputsOf, resolveRules, standingIdOf, standingPrevOf,
  type MatchLike, type StandingDoc, type StandingPrev
} from '../engine/index.js';
import { championsFromStandings, type Champion, type ChampionStanding } from './champions.js';
import { DVID_RE, FieldValue, readCount, readDoc, readQuery, type CpDeps } from './context.js';
import { RESOLVED_STATUSES, countedForStanding, resolvedForEnd, standingMatchesOf } from './schedule-plan.js';
import { syncMatchStats } from './stats.js';
import { cleanupFanLive } from './fan-live.js';
import { sameEntry, summaryEntryOf, summaryShardIdOf, type SummaryEntry } from './summary.js';

const UTC_OFFSET = '+08:00';

export function standingRef(deps: CpDeps, cid: string, dvId: string, stageId: string, groupId: string): DocumentReference {
  return deps.db.doc(`competitions/${cid}/standings/${standingIdOf(dvId, stageId, groupId)}`);
}

type RankingPreset = 'h2hFirst' | 'goalDiffFirst';

function teamMetaOf(names: Record<string, string>) {
  return Object.fromEntries(Object.entries(names).map(([id, name]) => [id, { teamId: id, name }]));
}

/**
 * 產生賽程這筆要寫的 ranking 疊進已讀的組別，不改呼叫端手上的物件，也不再讀。
 * 沒有 rules 時解析才看 schedule.ranking，結果才與原本的捷徑相同。
 */
function divisionWithRanking(division: Record<string, unknown>, ranking: RankingPreset): Record<string, unknown> {
  const prev = division.schedule;
  const schedule = prev && typeof prev === 'object' && !Array.isArray(prev)
    ? { ...(prev as Record<string, unknown>) }
    : {};
  schedule.ranking = ranking;
  return { ...division, schedule };
}

interface StandingArgs {
  cid: string;
  dvId: string;
  stageId: string;
  groupId: string;
  teamIds: string[];
  matches: MatchLike[];
  division: Record<string, unknown>;
  divisionName: string;
  computedBy: string;
  prev: StandingPrev | null;
  names: Record<string, string>;
}

/** 只算不寫。需要先用新的列再讀其他資料時（冠軍名）用。 */
function standingOf(args: StandingArgs): StandingDoc {
  const { rule, opts } = engineInputsOf(resolveRules(args.division));
  return buildStanding({
    competitionId: args.cid, divisionId: args.dvId, stageId: args.stageId, groupId: args.groupId,
    teamIds: args.teamIds,
    matches: standingMatchesOf(args.matches),
    rule,
    opts: { ...opts, teamMeta: teamMetaOf(args.names) },
    prev: args.prev
  });
}

function writeStanding(tx: Transaction, ref: DocumentReference, args: StandingArgs, doc: StandingDoc): void {
  tx.set(ref, { ...doc, divisionName: args.divisionName, computedBy: args.computedBy, updatedAt: FieldValue.serverTimestamp() });
}

/**
 * 交易內寫一張積分榜。呼叫端要先讀完組別、場次、前一版，這裡不再讀。
 * 規則用傳入的組別文件：觸發器傳剛讀到的文件；setDivisionRules 傳記憶體裡的新規則，
 * 不能再讀磁碟，否則同一筆交易會看到舊規則。
 */
export function applyStanding(tx: Transaction, ref: DocumentReference, args: StandingArgs): StandingDoc {
  const doc = standingOf(args);
  writeStanding(tx, ref, args, doc);
  return doc;
}

/**
 * 產生賽程時的全 0 積分榜（名次照抽籤順序，畫面在全部 0 場時不顯示同分標記）。
 * prevVersion：重排時沿用舊版本 +1，避免版本倒退被 isStaleWrite 當成舊資料。
 * divisionName：組別文件上的名稱（呼叫端已讀過，這裡不再讀）。
 * 排序用 engineInputsOf(resolveRules(division))。ranking 是這筆要寫進 schedule 的值，疊在已讀文件上，不另讀。
 * 沒有 rules 時與原本的 rankingRuleOf(ranking) 相同。有 rules 時以解析結果為準。
 * 文件帶 rankingRuleId、criteria，給這張全 0 表對得上解析結果。下次重算整份 set 會蓋掉這兩欄。
 */
export function zeroStandingDoc(
  cid: string, dvId: string, teamIds: string[], names: Record<string, string>,
  division: Record<string, unknown>, ranking: RankingPreset,
  prevVersion = 0, divisionName = ''
) {
  const { rule, opts } = engineInputsOf(resolveRules(divisionWithRanking(division, ranking)));
  const doc = buildStanding({
    competitionId: cid, divisionId: dvId, stageId: 'group', groupId: 'A', teamIds, matches: [],
    rule, opts: { ...opts, teamMeta: teamMetaOf(names) }, prev: { version: prevVersion }
  });
  return {
    ...doc,
    rankingRuleId: rule.rankingRuleId,
    criteria: [...rule.criteria],
    divisionName,
    computedBy: 'cpHost:generateSchedule',
    updatedAt: FieldValue.serverTimestamp()
  };
}

function kickoffMsOf(d: DocumentData | null | undefined): number | null {
  const k = d?.kickoffAt;
  if (k && typeof k.toMillis === 'function') return k.toMillis();
  return null;
}

/** 重建一組積分榜（交易內讀組別設定、該組場次、前一版）。賽程已清除時刪除積分榜。回傳是否寫入。 */
export async function recomputeStanding(deps: CpDeps, cid: string, dvId: string, stageId: string, groupId: string): Promise<boolean> {
  return deps.db.runTransaction(async tx => {
    const ref = standingRef(deps, cid, dvId, stageId, groupId);
    // 刪除賽事進行中（recursiveDelete 與觸發器競速）不重建積分榜（Opus 終審 P3-5）
    const comp = await readDoc(deps, tx, deps.db.doc(`competitions/${cid}`));
    if (!comp.exists || comp.get('deletingAt')) return false;
    const dv = await readDoc(deps, tx, deps.db.doc(`competitions/${cid}/divisions/${dvId}`));
    const schedule = dv.exists ? dv.get('schedule') : null;
    const group = Array.isArray(schedule?.groups)
      ? (schedule.groups as Array<{ groupId?: unknown; teamIds?: unknown }>).find(g => g.groupId === groupId)
      : undefined;
    const prev = await readDoc(deps, tx, ref);
    if (!group || !Array.isArray(group.teamIds)) {
      if (prev.exists) tx.delete(ref);
      return prev.exists;
    }
    const snap = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/matches`)
      .where('divisionId', '==', dvId).where('stageId', '==', stageId).where('groupId', '==', groupId).limit(400));
    const all = snap.docs.map(d => ({ matchId: d.id, ...d.data() }) as Record<string, unknown> & { matchId: string; status?: string });
    const names: Record<string, string> = {};
    for (const m of all) {
      for (const side of ['home', 'away'] as const) {
        const t = m[side] as { teamId?: unknown; name?: unknown } | null | undefined;
        if (typeof t?.teamId === 'string' && typeof t.name === 'string') names[t.teamId] = t.name;
      }
    }
    const prevData = prev.exists ? (prev.data() as Partial<StandingDoc>) : null;
    // 組別文件這筆交易已經讀過，名稱與規則直接帶上，不再讀。整份 set 會蓋掉舊欄位，所以一定要寫。
    const divisionName = typeof dv.get('name') === 'string' ? dv.get('name') as string : '';
    const division = dv.exists ? (dv.data() as Record<string, unknown>) : {};
    const args: StandingArgs = {
      cid, dvId, stageId, groupId,
      teamIds: group.teamIds as string[],
      matches: all as MatchLike[],
      division, divisionName, computedBy: 'cpOnMatchWritten',
      prev: standingPrevOf(prevData),
      names
    };
    const doc = standingOf(args);
    // 這組還有未解決場次時不更正：確認結束等一下就會由 syncEnded 解除
    if (stageId === 'group' && all.every(resolvedForEnd)) {
      await refreshConfirmChampions(deps, tx, cid, { endedBy: comp.get('endedBy'), champions: comp.get('champions') },
        { divisionId: dvId, groupId, rows: doc.rows });
    }
    writeStanding(tx, ref, args, doc);
    return true;
  });
}

/** 全量重算一個組別的全部組（對帳路徑）。回傳寫入（或刪除）的積分榜數。 */
export async function recomputeDivisionStandings(deps: CpDeps, cid: string, dvId: string): Promise<number> {
  const dv = await readDoc(deps, null, deps.db.doc(`competitions/${cid}/divisions/${dvId}`));
  const groups = Array.isArray(dv.get('schedule')?.groups) ? (dv.get('schedule').groups as Array<{ groupId: string }>) : [];
  let n = 0;
  for (const g of groups.length ? groups : [{ groupId: 'A' }]) {
    if (await recomputeStanding(deps, cid, dvId, 'group', g.groupId)) n += 1;
  }
  return n;
}

async function syncSummary(deps: CpDeps, cid: string, mtId: string, before: DocumentData | null): Promise<boolean> {
  let attempts = 0;
  try {
    return await deps.db.runTransaction(async tx => {
      attempts += 1;
      return await syncSummaryTx(deps, tx, cid, mtId, before);
    });
  } finally {
    if (deps.summaryTxAttempts) deps.summaryTxAttempts.count += attempts;
  }
}

async function syncSummaryTx(
  deps: CpDeps, tx: Transaction, cid: string, mtId: string, before: DocumentData | null
): Promise<boolean> {
  const ref = deps.db.doc(`competitions/${cid}/matches/${mtId}`);
  const cur = await readDoc(deps, tx, ref);
  const after = cur.exists ? cur.data()! : null;
  const newId = after ? summaryShardIdOf(kickoffMsOf(after), UTC_OFFSET) : null;
  const oldId = before ? summaryShardIdOf(kickoffMsOf(before), UTC_OFFSET) : null;
  let wrote = false;
  const ops: Array<() => void> = [];
  if (newId && after) {
    const shardRef = deps.db.doc(`competitions/${cid}/summary/${newId}`);
    const shard = await readDoc(deps, tx, shardRef);
    const entry = summaryEntryOf(after, kickoffMsOf(after));
    const curEntry = shard.exists ? (shard.get('m')?.[mtId] as SummaryEntry | undefined) : undefined;
    if (!sameEntry(curEntry, entry)) {
      // 片已存在時用 update 的欄位路徑整筆取代這一場（Opus 終審 P2）：set+merge 會逐層合併巢狀 map，
      // 取消→重置後舊的 cr 會殘留，之後每次都判成不同而多寫。
      if (shard.exists) ops.push(() => tx.update(shardRef, { [`m.${mtId}`]: entry, updatedAt: FieldValue.serverTimestamp() }));
      else ops.push(() => tx.set(shardRef, { m: { [mtId]: entry }, updatedAt: FieldValue.serverTimestamp() }, { merge: true }));
    }
  }
  if (oldId && oldId !== newId) {
    const oldRef = deps.db.doc(`competitions/${cid}/summary/${oldId}`);
    const old = await readDoc(deps, tx, oldRef);
    const m = old.exists ? (old.get('m') as Record<string, unknown> | undefined) : undefined;
    if (m && Object.prototype.hasOwnProperty.call(m, mtId)) {
      if (Object.keys(m).length === 1) ops.push(() => tx.delete(oldRef));
      else ops.push(() => tx.update(oldRef, { [`m.${mtId}`]: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() }));
    }
  }
  for (const op of ops) { op(); wrote = true; }
  return wrote;
}

const GROUP_ID_RE = /^[A-Za-z0-9]{1,8}$/;

type ChampionRow = NonNullable<ChampionStanding['rows']>[number];

/**
 * 只讀小組（stageId group）積分榜，再交給 championsFromStandings。
 * 組 id 不合形狀的略過。呼叫端已先讀完組別文件。
 * fresh：同一筆交易剛算好、尚未寫入的那一組。交易讀不到自己未提交的寫入，
 * 所以仍讀該組積分榜（讀數與沒帶 fresh 相同），讀完後用這份列取代磁碟上的舊列。
 */
export async function loadChampions(
  deps: CpDeps,
  tx: Transaction,
  cid: string,
  divs: ReadonlyArray<{ id: string; get(field: string): unknown }>,
  fresh?: { divisionId: string; groupId: string; rows: readonly ChampionRow[] }
): Promise<Champion[]> {
  const items: ChampionStanding[] = [];
  let usedFresh = !fresh;
  const docs = [...divs].sort((a, b) => a.id.localeCompare(b.id));
  for (const dv of docs) {
    if (!DVID_RE.test(dv.id)) continue;
    const schedule = dv.get('schedule');
    const groups = schedule && typeof schedule === 'object'
      ? (schedule as { groups?: unknown }).groups
      : undefined;
    const groupIds = [...new Set(
      (Array.isArray(groups) ? groups : [])
        .map(g => (g && typeof g === 'object' && typeof (g as { groupId?: unknown }).groupId === 'string'
          ? (g as { groupId: string }).groupId : ''))
        .filter(id => GROUP_ID_RE.test(id))
    )].sort();
    for (const groupId of groupIds) {
      const snap = await readDoc(deps, tx, standingRef(deps, cid, dv.id, 'group', groupId));
      const stored = snap.exists ? snap.get('rows') : [];
      if (fresh && dv.id === fresh.divisionId && groupId === fresh.groupId) {
        usedFresh = true;
        items.push({ divisionId: dv.id, groupId, rows: [...fresh.rows] });
      } else {
        items.push({ divisionId: dv.id, groupId, rows: Array.isArray(stored) ? stored : [] });
      }
    }
  }
  if (fresh && !usedFresh) {
    items.push({ divisionId: fresh.divisionId, groupId: fresh.groupId, rows: [...fresh.rows] });
  }
  return championsFromStandings(items);
}

function sameChampions(prev: unknown, next: readonly { dv: string; n: string }[]): boolean {
  if (!Array.isArray(prev) || prev.length !== next.length) return false;
  return next.every((item, i) => {
    const row = prev[i];
    if (!row || typeof row !== 'object') return false;
    const o = row as Record<string, unknown>;
    return o.dv === item.dv && o.n === item.n;
  });
}

/**
 * 末場確認（endedBy === 'confirm'）之後，裁定、撤銷或觸發器重算積分榜，都在同一筆交易重算冠軍名。
 * 先讀完冠軍所需資料才更新賽事文件，所以呼叫端要在自己的寫入之前呼叫。
 * 組別集合的讀法與 syncEnded 相同，各組積分榜走 loadChampions（與確認結束共用 championsFromStandings）。
 * 本組用剛算好的列，因為交易讀不到自己還沒寫出去的積分榜。
 * 其他 endedBy 不讀、不寫。名單與目前相同就不寫，不改賽事文件的其他欄位。
 */
export async function refreshConfirmChampions(
  deps: CpDeps,
  tx: Transaction,
  cid: string,
  comp: { endedBy?: unknown; champions?: unknown },
  fresh: { divisionId: string; groupId: string; rows: readonly ChampionRow[] }
): Promise<void> {
  if (comp.endedBy !== 'confirm') return;
  const divs = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/divisions`).limit(LIMITS.divisionsMax));
  const champions = await loadChampions(deps, tx, cid, divs.docs, {
    divisionId: fresh.divisionId,
    groupId: fresh.groupId,
    rows: fresh.rows
  });
  if (sameChampions(comp.champions, champions)) return;
  tx.update(deps.db.doc(`competitions/${cid}`), { champions });
}

async function syncEnded(deps: CpDeps, cid: string, wasResolved: boolean, isResolved: boolean): Promise<'set' | 'cleared' | null> {
  return deps.db.runTransaction(async tx => {
    const compRef = deps.db.doc(`competitions/${cid}`);
    const comp = await readDoc(deps, tx, compRef);
    if (!comp.exists) return null;
    const matches = deps.db.collection(`competitions/${cid}/matches`);
    // 只在「未解決 → 已解決」的那次轉換才判斷結束（Flash 初審 P2）：管理員恢復手動結束後，
    // 已解決場次的其他欄位更新不會把賽事又自動結束成 endedBy:'confirm'（主辦會多拿到寬限）。
    if (isResolved && !wasResolved && !comp.get('endedAt')) {
      // 多組別：每個組別都要已排賽程才可能結束（Opus 終審 P1-1：只看既有場次時，
      // 先打完的組別會讓整場賽事被判結束）。沒排賽程的組別（隊數不足等）交給每日自動結束（§7）。
      // 已解決＝confirmed／walkover／cancelled。最後一場是被取消的，也會走到這裡。
      const divs = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/divisions`).limit(LIMITS.divisionsMax));
      // 籤位模型 S2（顧問 §3.1132 採 A 的配套，三方審 P2-1）：名單已鎖定時，「核准 0 隊而且沒有賽程」的組
      // 鎖定時被放行、之後也補不了隊，視為不參賽、略過；否則這類賽事永遠不會因末場確認而結束、也沒有冠軍。
      // 未鎖定時不略過（空組還在報名，可能之後才排賽程）。
      const locked = !!comp.get('rostersLockedAt');
      // 只認明確寫著 0 的核准計數；欄位缺漏時保守不略過（外部 AI 補審 P1）
      const playing = divs.docs.filter(d => !(locked && d.get('approvedCount') === 0 && !d.get('schedule')));
      if (playing.length === 0 || playing.some(d => !d.get('schedule'))) return null;
      const remaining = await readCount(deps, tx, matches.where('status', 'not-in', [...RESOLVED_STATUSES]).count());
      if (remaining > 0) return null;
      const total = await readCount(deps, tx, matches.count());
      if (total === 0) return null;
      // 尚未確定會結束之前不讀積分榜（還有未解決場次的取消必須維持原讀數）。
      // 只取小組第 1 名。淘汰賽冠軍不在這一步。
      const champions = await loadChampions(deps, tx, cid, playing);
      tx.update(compRef, {
        endedAt: FieldValue.serverTimestamp(), endedBy: 'confirm', champions,
        stateVersion: FieldValue.increment(1), updatedAt: FieldValue.serverTimestamp()
      });
      return 'set';
    }
    // 已解決場次回到未解決（重置確認／棄權，或把取消恢復成未賽）就解除末場確認造成的結束。
    // 手動結束（host）與自動結束（auto）不在這裡清。
    // 新排的場次不會走到這裡（before 為 null、after 未解決）：由 generateSchedule 同交易解除。
    if (wasResolved && !isResolved && comp.get('endedAt') && comp.get('endedBy') === 'confirm') {
      tx.update(compRef, {
        endedAt: null, endedBy: null, champions: FieldValue.delete(),
        stateVersion: FieldValue.increment(1), updatedAt: FieldValue.serverTimestamp()
      });
      return 'cleared';
    }
    return null;
  });
}

// live、hl：直播連結與精華（setMatchLive、setMatchHighlights 不動 rev，要單獨監看才會更新摘要 lv、hn）
// fan：觀眾直播數量（分享、撤回、移除不動 rev，同上，對應摘要 fn）
const WATCHED = ['status', 'score', 'penaltyScore', 'rev', 'kickoffAt', 'venueName', 'home', 'away', 'walkoverSide', 'matchNo', 'round', 'live', 'hl', 'fan'] as const;

/** §6.4：只在這些欄位變動時處理（時鐘、其他欄位變動直接返回）。penaltyScore 變了要重寫摘要的 p。 */
export function watchedChanged(before: DocumentData | null, after: DocumentData | null): boolean {
  if (!before || !after) return before !== after;
  return WATCHED.some(k => JSON.stringify(before[k] ?? null) !== JSON.stringify(after[k] ?? null));
}

type EventSnap = { exists: boolean; data(): DocumentData | undefined };
export const MATCH_EVENT_INCOMPLETE = 'CP_MATCH_EVENT_INCOMPLETE';

/**
 * 觸發器事件 → handleMatchWritten 的前後內容。after 只有「刪除前有文件、刪除後沒有」才是 null（明確刪除）；
 * 事件內容缺漏時是 undefined（不知道，只重讀不清理），並以固定代碼警示（不帶任何代號與內容）。
 */
export function matchEventHints(
  change: { before?: EventSnap; after?: EventSnap } | undefined, warn: (code: string) => void
): { before: DocumentData | null; after: DocumentData | null | undefined } {
  const b = change?.before;
  const a = change?.after;
  const before = b?.exists ? b.data() ?? null : null;
  const after = !b || !a ? undefined : a.exists ? a.data() : b.exists ? null : undefined;
  if (after === undefined || (b?.exists === true && before === null)) warn(MATCH_EVENT_INCOMPLETE);
  return { before, after };
}

/** 連結欄位與觀眾直播數量，加上寫它們時一起更新的時間戳。 */
const LINK_ONLY_FIELDS: ReadonlySet<string> = new Set(['live', 'hl', 'fan', 'updatedAt']);

/**
 * 這次寫入是否只動直播連結／精華：前後都存在，且其他欄位（不限 WATCHED）全部相同。
 * 比整份文件而不列欄位，避免漏掉影響重算的欄位（divisionId、groupId、resetRev 等）。
 */
export function linksOnlyChange(before: DocumentData | null, after: DocumentData | null): boolean {
  if (!before || !after) return false;
  return Object.keys({ ...before, ...after }).every(
    k => LINK_ONLY_FIELDS.has(k) || JSON.stringify(before[k] ?? null) === JSON.stringify(after[k] ?? null));
}

function countsOrResolves(d: DocumentData | null): boolean {
  return !!d && (countedForStanding(d) || resolvedForEnd(d));
}

/**
 * 計分或結束相關才重讀場次、重算積分、判斷結束、更新射手榜。
 * 進行中的進球、牌、換人、改期、只改點球比分為 false。
 */
export function matchNeedsServerFollowUp(before: DocumentData | null, after: DocumentData | null): boolean {
  return countsOrResolves(before) || countsOrResolves(after);
}

function isConfirmed(d: DocumentData | null | undefined): boolean {
  return !!d && d.status === 'confirmed';
}

export interface MatchWrittenResult { summary: boolean; standing: boolean; ended: 'set' | 'cleared' | null }

/**
 * 觸發器本體。before＝觸發事件的寫入前資料（只用來找舊摘要片與「原本是否計入」）；寫入後一律重讀目前文件。
 */
export async function handleMatchWritten(
  deps: CpDeps, cid: string, mtId: string, before: DocumentData | null, afterHint?: DocumentData | null
): Promise<MatchWrittenResult> {
  if (afterHint !== undefined && !watchedChanged(before, afterHint)) return { summary: false, standing: false, ended: null };
  const summary = await syncSummary(deps, cid, mtId, before);
  // 場次被刪掉（清除賽程、重排）時，子文件不會自己消失。afterHint 為 null＝事件明確表示已刪除；沒傳＝不知道，只重讀、不清理。
  // 同代號可能已重建，所以不能只看場次在不在；由 cleanupFanLive 逐份比對目前的場次，重送或亂序都安全。
  if (before && afterHint === null) await cleanupFanLive(deps, cid, mtId);
  // afterHint 為 null 或未傳：維持重讀目前文件（測試用 null 表示不信事件內容）。
  // 只改連結：摘要寫完就好，不重算積分（重算會讓版本加一）。同時發生的確認等事件由它自己那次觸發重算。
  if (afterHint != null && (linksOnlyChange(before, afterHint) || !matchNeedsServerFollowUp(before, afterHint))) {
    return { summary, standing: false, ended: null };
  }
  const cur = await readDoc(deps, null, deps.db.doc(`competitions/${cid}/matches/${mtId}`));
  const after = cur.exists ? cur.data()! : null;
  const wasCounted = !!before && countedForStanding(before);
  const isCounted = !!after && countedForStanding(after);
  const wasResolved = !!before && resolvedForEnd(before);
  const isResolved = !!after && resolvedForEnd(after);
  let standing = false;
  if (wasCounted || isCounted) {
    const src = (after ?? before)!;
    const dvId = String(src.divisionId ?? '');
    const stageId = String(src.stageId ?? '');
    const groupId = String(src.groupId ?? '');
    if (dvId && stageId && groupId) {
      standing = await recomputeStanding(deps, cid, dvId, stageId, groupId);
      // 換組（理論上不會；保險）：舊組也重建
      if (before && after && (before.groupId !== after.groupId || before.stageId !== after.stageId)) {
        await recomputeStanding(deps, cid, String(before.divisionId), String(before.stageId), String(before.groupId));
      }
    }
  }
  const ended = (wasResolved || isResolved) ? await syncEnded(deps, cid, wasResolved, isResolved) : null;
  // 以重讀後的狀態為準，不信 hint：確認與重置亂序時，仍是 confirmed 才重建，否則刪掉該場。
  if (isConfirmed(before) !== isConfirmed(after)) {
    await syncMatchStats(deps, cid, mtId, before);
  }
  return { summary, standing, ended };
}
