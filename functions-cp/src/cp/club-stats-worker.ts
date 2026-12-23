/**
 * 俱樂部賽事數據的讀寫（計畫書 v2.1 §3.4、§3.5、§3.7；顧問 §3.1365 四點修正）。
 *
 * 流程：
 * 1. 四支輕觸發器（積分榜、射手榜、報隊、賽事根）先比欄位，無關變動 0 讀 return；有變才寫髒標記
 *    cpClubDirty/{teamId}__{cid}。個資移除（removal.ts）在既有交易內直接寫同一種標記。
 * 2. 工作者 cpOnClubDirty：
 *    A 重算（{teamId}__{cid}）：交易外讀來源整段算出新貢獻；asia-main 單一交易內「查標記（dirtyAt 不同就整筆放棄）、
 *      扣舊加新、刪本標記、寫投影標記」同一筆提交。
 *    B 投影（{teamId}__proj）：交易外讀正本、主站 teams 與成員 users（顧問第 1 點：不在交易內鎖 users）；
 *      主庫交易內只讀寫 clubCompStats/{teamId} 那一份比對戳記，同交易寫 clubCompMembers/{teamId}；
 *      最後 asia-main 交易「dirtyAt 沒變才刪標記」。
 *      沒有正本或俱樂部已刪：公開那份寫墓碑（deleted:true＋戳記，不含數字與 uid）、成員那份刪掉；
 *      從沒有正本也沒有投影的俱樂部（多數成員異動）0 寫。
 *    兩個工作者都先在交易外看一次標記：已被重寫或刪掉就不讀來源（正常輪多 1 讀，換掉過時輪的整段讀取）。
 *    C 俱樂部改運動（{teamId}__sport）：讀這個俱樂部已有的貢獻，每輪最多 SPORT_PAGE 場補重算標記；
 *      超過的把游標寫回同一筆標記接續。中途又改運動＝標記被重寫、游標歸零，舊的那輪放棄。
 * 3. 每日對帳（cpDaily 呼叫 runClubStatsDaily）：殘留標記重觸發、近 30 天正本與主庫版本比對、成員人數比對（已刪俱樂部的墓碑略過）。
 *
 * 不記 uid；log 只帶遮罩後的 teamId 與 cid。
 */
import { logger } from 'firebase-functions/v2';
import type { DocumentReference, DocumentSnapshot, Transaction } from 'firebase-admin/firestore';
import { FieldPath } from 'firebase-admin/firestore';
import { CID_RE, FieldValue, TEAM_ID_RE, readDoc, readQuery, type CpDeps } from './context.js';
import { isLiveClubMember, teamIdsOfMainUser } from './main-profile.js';
import {
  AGG_COLLECTION,
  CLUB_STATS_SINCE_MS,
  CONTRIB_COLLECTION,
  DIRTY_COLLECTION,
  MEMBERS_COLLECTION,
  PUBLIC_COLLECTION,
  parseDirtyKey,
  projKey,
  recomputeKey,
  sportKey
} from './club-stats-registry.js';
import {
  applyContribution,
  buildProjection,
  changedStandingEnIds,
  changedStatsMatches,
  clubSportOf,
  compNeedsMark,
  computeContribution,
  contentHash,
  entryNeedsMark,
  excludeReason,
  sportCounts,
  stampNewer,
  tsMicros,
  type Agg,
  type Contribution,
  type EntrySource,
  type MatchSource,
  type RosterSource,
  type Sources,
  type StandingSource,
  type StatsSource
} from './club-stats.js';

type Data = Record<string, unknown>;

/** 遮罩 teamId（同 functions/cp-club-mirror.js maskTeamId）。 */
export function maskTeamId(teamId: string): string {
  const id = String(teamId || '');
  return id.length <= 13 ? `${id.slice(0, 4)}…` : `${id.slice(0, 13)}…`;
}

/** 一個賽事最多幾支報隊屬於同一俱樂部（8 組 × 小組隊；保險上限，多抓一筆偵測超量）。 */
const ENTRY_SCAN = 40;
const MATCH_SCAN = 400;
const ROSTER_SCAN = 60;
const USERS_BATCH = 100;
const MARK_BATCH = 400;
/** 一場賽事的報隊上限（8 組 × 64 隊）；查詢多抓一筆偵測超量（R-QUERY-001）。 */
const COMP_ENTRIES_MAX = 512;
const DIV_ENTRIES_MAX = 64;
/** 一次 in 查詢（≤10 組）回來的積分榜上限；多抓一筆偵測超量（R-QUERY-001）。 */
const STANDINGS_SCAN = 64;
/** 正本／投影文件大小警戒（Firestore 單份上限 1 MiB；計畫書 §3.2）。 */
const DOC_SIZE_WARN = 800_000;
/** 俱樂部改運動時，一輪最多補幾場賽事的重算標記；其餘下一輪接續。 */
export const SPORT_PAGE = 50;

function approxSize(v: unknown): number {
  return Buffer.byteLength(JSON.stringify(v) ?? '', 'utf8');
}

/** 有筆數上限的查詢回滿：記 log（不含 uid），讓對帳與人工看得到（R-QUERY-001 ②）。 */
function warnOverflow(what: string, cid: string): void {
  logger.error('cpClubStats query overflow', { what, cid });
}

// ── 標記 ──────────────────────────────────────────────────────────────
/** 批次寫重算標記（盲寫，0 讀）。同一對重複只寫一次。 */
export async function markPairs(deps: CpDeps, pairs: Array<{ teamId: unknown; cid: string }>): Promise<number> {
  const seen = new Set<string>();
  const list: Array<{ teamId: string; cid: string }> = [];
  for (const p of pairs) {
    if (typeof p.teamId !== 'string' || !TEAM_ID_RE.test(p.teamId) || !CID_RE.test(p.cid)) continue;
    const k = recomputeKey(p.teamId, p.cid);
    if (seen.has(k)) continue;
    seen.add(k);
    list.push({ teamId: p.teamId, cid: p.cid });
  }
  for (let i = 0; i < list.length; i += MARK_BATCH) {
    const batch = deps.db.batch();
    for (const p of list.slice(i, i + MARK_BATCH)) {
      batch.set(deps.db.doc(`${DIRTY_COLLECTION}/${recomputeKey(p.teamId, p.cid)}`), {
        kind: 'cid', teamId: p.teamId, cid: p.cid, dirtyAt: FieldValue.serverTimestamp()
      });
    }
    await batch.commit();
  }
  return list.length;
}

/** 交易內寫重算標記（個資移除用；盲寫不讀）。 */
export function markPairInTx(deps: CpDeps, tx: Transaction, teamId: unknown, cid: string): boolean {
  if (typeof teamId !== 'string' || !TEAM_ID_RE.test(teamId) || !CID_RE.test(cid)) return false;
  tx.set(deps.db.doc(`${DIRTY_COLLECTION}/${recomputeKey(teamId, cid)}`), {
    kind: 'cid', teamId, cid, dirtyAt: FieldValue.serverTimestamp()
  });
  return true;
}

function projMarkerData(teamId: string) {
  return { kind: 'proj', teamId, dirtyAt: FieldValue.serverTimestamp() };
}

/** enId → teamId（getAll 讀報隊；不存在或 teamId 形狀不對就略過）。 */
async function teamIdsOfEntries(deps: CpDeps, cid: string, enIds: string[]): Promise<string[]> {
  if (enIds.length === 0) return [];
  const refs = enIds.map(id => deps.db.doc(`competitions/${cid}/entries/${id}`));
  const snaps = await deps.db.getAll(...refs);
  deps.meter?.add(snaps.length);
  const out: string[] = [];
  for (const s of snaps) {
    const t = s.exists ? s.get('teamId') : null;
    if (typeof t === 'string' && TEAM_ID_RE.test(t)) out.push(t);
  }
  return out;
}

// ── 輕觸發器處理函式（index.ts 包成 onDocumentWritten）────────────────
export async function onStandingWrittenForClubs(deps: CpDeps, cid: string, before: Data | null, after: Data | null): Promise<number> {
  const enIds = changedStandingEnIds(before, after);
  if (enIds.length === 0) return 0;
  const teamIds = await teamIdsOfEntries(deps, cid, enIds);
  return markPairs(deps, teamIds.map(teamId => ({ teamId, cid })));
}

export async function onStatsWrittenForClubs(deps: CpDeps, cid: string, dvId: string, before: Data | null, after: Data | null): Promise<number> {
  const { mtIds, stallChanged } = changedStatsMatches(before, after);
  if (mtIds.length === 0 && !stallChanged) return 0;
  const enIds = new Set<string>();
  if (stallChanged) {
    // 停更旗標影響整組：該組全部核准報隊
    const snap = await readQuery(deps, null, deps.db.collection(`competitions/${cid}/entries`)
      .where('dvId', '==', dvId).where('status', '==', 'approved').limit(DIV_ENTRIES_MAX + 1));
    if (snap.size > DIV_ENTRIES_MAX) warnOverflow('divEntries', cid);
    snap.docs.forEach(d => enIds.add(d.id));
  }
  const mtRefs = mtIds.filter(id => /^mt_[A-Za-z0-9]{20}$/.test(id)).map(id => deps.db.doc(`competitions/${cid}/matches/${id}`));
  if (mtRefs.length > 0) {
    const snaps = await deps.db.getAll(...mtRefs);
    deps.meter?.add(snaps.length);
    for (const s of snaps) {
      const ids = s.exists ? s.get('teamIds') : null;
      if (Array.isArray(ids)) ids.forEach(x => { if (typeof x === 'string') enIds.add(x); });
    }
  }
  const teamIds = await teamIdsOfEntries(deps, cid, [...enIds].sort());
  return markPairs(deps, teamIds.map(teamId => ({ teamId, cid })));
}

export async function onEntryWrittenForClubs(deps: CpDeps, cid: string, before: Data | null, after: Data | null): Promise<number> {
  if (!entryNeedsMark(before, after)) return 0;
  return markPairs(deps, [{ teamId: before?.teamId, cid }, { teamId: after?.teamId, cid }]);
}

export async function onCompWrittenForClubs(deps: CpDeps, cid: string, before: Data | null, after: Data | null): Promise<number> {
  if (!compNeedsMark(before, after)) return 0;
  // 已有貢獻的俱樂部（賽事被移出時要扣回）＋目前核准報隊的俱樂部（賽事被計入時要加上）
  const contrib = await readQuery(deps, null, deps.db.collection(CONTRIB_COLLECTION).where('cid', '==', cid).limit(COMP_ENTRIES_MAX + 1));
  if (contrib.size > COMP_ENTRIES_MAX) warnOverflow('contrib', cid);
  const pairs: Array<{ teamId: unknown; cid: string }> = contrib.docs.map(d => ({ teamId: d.get('teamId'), cid }));
  if (after) {
    const ents = await readQuery(deps, null, deps.db.collection(`competitions/${cid}/entries`)
      .where('status', '==', 'approved').limit(COMP_ENTRIES_MAX + 1));
    if (ents.size > COMP_ENTRIES_MAX) warnOverflow('compEntries', cid);
    ents.docs.forEach(d => pairs.push({ teamId: d.get('teamId'), cid }));
  }
  return markPairs(deps, pairs);
}

// ── 工作者 A：重算 ────────────────────────────────────────────────────
/** 交易外讀一場賽事的全部來源（只讀這個俱樂部的報隊與相關組別）。 */
export async function loadSources(deps: CpDeps, teamId: string, cid: string, sinceMs = CLUB_STATS_SINCE_MS): Promise<Sources> {
  const empty: Sources = { comp: null, clubSport: null, entries: [], standings: [], stats: {}, matchesByEn: {}, rosterByEn: {} };
  const compSnap = await readDoc(deps, null, deps.db.doc(`competitions/${cid}`));
  if (!compSnap.exists) return empty;
  const comp = compSnap.data() as Data;
  // 整場不計（友誼賽、下架、上線前已結束…）：不必讀其餘來源，結果一樣是 null（省讀取，R-CTX-008）
  if (excludeReason(comp as Parameters<typeof excludeReason>[0], sinceMs) !== null) return { ...empty, comp };
  const entSnap = await readQuery(deps, null, deps.db.collection(`competitions/${cid}/entries`)
    .where('teamId', '==', teamId).limit(ENTRY_SCAN + 1));
  if (entSnap.size > ENTRY_SCAN) throw new RangeError('CLUB_STATS_TOO_MANY_ENTRIES');
  const entries: EntrySource[] = entSnap.docs.map(d => ({ enId: d.id, dvId: d.get('dvId'), status: d.get('status'), teamId: d.get('teamId') }));
  const out: Sources = { ...empty, comp, entries };
  const approved = entries.filter(e => e.status === 'approved' && typeof e.dvId === 'string');
  if (approved.length === 0) return out;
  // 運動不同就不計：多讀 1 份俱樂部文件，但省下積分榜、射手榜、場次與名單
  const team = await readDoc(deps, null, deps.mainDb.doc(`teams/${teamId}`));
  out.clubSport = clubSportOf(team.exists ? (team.data() as Data) : null);
  if (!sportCounts(comp, out.clubSport)) return out;
  const dvIds = [...new Set(approved.map(e => e.dvId as string))].sort();
  for (let i = 0; i < dvIds.length; i += 10) {
    const st = await readQuery(deps, null, deps.db.collection(`competitions/${cid}/standings`)
      .where('divisionId', 'in', dvIds.slice(i, i + 10)).limit(STANDINGS_SCAN + 1));
    if (st.size > STANDINGS_SCAN) throw new RangeError('CLUB_STATS_TOO_MANY_STANDINGS');
    st.docs.forEach(d => out.standings.push(d.data() as StandingSource));
  }
  const statSnaps = await deps.db.getAll(...dvIds.map(dv => deps.db.doc(`competitions/${cid}/stats/${dv}`)));
  deps.meter?.add(statSnaps.length);
  for (const s of statSnaps) if (s.exists) out.stats[s.id] = s.data() as StatsSource;
  for (const e of approved) {
    const ms = await readQuery(deps, null, deps.db.collection(`competitions/${cid}/matches`)
      .where('teamIds', 'array-contains', e.enId).limit(MATCH_SCAN + 1));
    if (ms.size > MATCH_SCAN) throw new RangeError('CLUB_STATS_TOO_MANY_MATCHES');
    out.matchesByEn[e.enId] = ms.docs.map(d => ({
      matchId: d.id, status: d.get('status'), home: d.get('home'), away: d.get('away'), score: d.get('score')
    }) as MatchSource);
    const rs = await readQuery(deps, null, deps.db.collection(`competitions/${cid}/rosterPrivate`)
      .where('enId', '==', e.enId).limit(ROSTER_SCAN + 1));
    if (rs.size > ROSTER_SCAN) throw new RangeError('CLUB_STATS_TOO_MANY_ROSTER');
    out.rosterByEn[e.enId] = rs.docs.map(d => ({ plId: d.id, uid: d.get('uid') }) as RosterSource);
  }
  return out;
}

/** 交易外先看一次標記：已被重寫或已刪＝有較新那輪會處理，不必讀來源（省讀取；交易內仍會再查）。 */
async function markerStillCurrent(deps: CpDeps, ref: DocumentReference, startDirtyAt: unknown): Promise<boolean> {
  const s = await readDoc(deps, null, ref);
  return s.exists && sameTs(s.get('dirtyAt'), startDirtyAt);
}

function sameTs(a: unknown, b: unknown): boolean {
  const x = tsMicros(a);
  return x !== null && x === tsMicros(b);
}

function aggOf(snap: DocumentSnapshot): Agg | null {
  if (!snap.exists) return null;
  const d = snap.data() as Data;
  return {
    version: typeof d.version === 'number' ? d.version : 0,
    comps: (d.comps && typeof d.comps === 'object' ? d.comps : {}) as Agg['comps'],
    members: (d.members && typeof d.members === 'object' ? d.members : {}) as Agg['members']
  };
}

function contribOf(snap: DocumentSnapshot): Contribution | null {
  if (!snap.exists) return null;
  const d = snap.data() as Data;
  return { club: d.club, card: d.card, active: d.active, incomplete: d.incomplete, members: d.members } as Contribution;
}

export type RecomputeResult = 'superseded' | 'unchanged' | 'changed';

/**
 * A 重算。startDirtyAt＝觸發這輪的標記 dirtyAt。
 * 期間標記被重寫（來源又變了）→ 整筆放棄，交給較新那輪（計畫書 §3.4-A、審查 §5-1）。
 */
export async function recomputePair(
  deps: CpDeps, teamId: string, cid: string, startDirtyAt: unknown, sinceMs = CLUB_STATS_SINCE_MS
): Promise<RecomputeResult> {
  const markerRef = deps.db.doc(`${DIRTY_COLLECTION}/${recomputeKey(teamId, cid)}`);
  if (!(await markerStillCurrent(deps, markerRef, startDirtyAt))) return 'superseded';
  const src = await loadSources(deps, teamId, cid, sinceMs);
  const next = computeContribution(src, sinceMs);
  const contribRef = deps.db.doc(`${CONTRIB_COLLECTION}/${recomputeKey(teamId, cid)}`);
  const aggRef = deps.db.doc(`${AGG_COLLECTION}/${teamId}`);
  const projRef = deps.db.doc(`${DIRTY_COLLECTION}/${projKey(teamId)}`);
  let firstTime = false;
  const result = await deps.db.runTransaction(async tx => {
    const marker = await readDoc(deps, tx, markerRef);
    if (!marker.exists || !sameTs(marker.get('dirtyAt'), startDirtyAt)) return 'superseded' as const;
    const oldSnap = await readDoc(deps, tx, contribRef);
    const aggSnap = await readDoc(deps, tx, aggRef);
    const old = contribOf(oldSnap);
    firstTime = !oldSnap.exists && next !== null;
    const { agg, changed, negative } = applyContribution(aggOf(aggSnap), cid, old, next);
    tx.delete(markerRef);
    if (!changed) return 'unchanged' as const;
    if (negative) logger.warn('cpClubStats negative member count clamped', { teamId: maskTeamId(teamId), cid });
    if (approxSize(agg) > DOC_SIZE_WARN) logger.error('cpClubStats agg near size limit', { teamId: maskTeamId(teamId), cid });
    if (next) {
      tx.set(contribRef, {
        teamId, cid, club: next.club, card: next.card, active: next.active, incomplete: next.incomplete,
        members: next.members, uids: Object.keys(next.members).sort(), computedAt: FieldValue.serverTimestamp()
      });
    } else if (oldSnap.exists) {
      tx.delete(contribRef);
    }
    tx.set(aggRef, { teamId, version: agg.version, comps: agg.comps, members: agg.members, updatedAt: FieldValue.serverTimestamp() });
    // 投影交給下一輪 B；與正本同交易提交，正本提交後即使當機，投影標記也還在
    tx.set(projRef, projMarkerData(teamId));
    return 'changed' as const;
  });
  // 第一次計入：提交前若剛好改運動，展開輪（expandSportMarker）查不到這場就不會補標記。
  // 提交後再看一次俱樂部運動，和這輪用的不同就自己補；已有貢獻的賽事由展開輪負責，不必多讀。
  if (result === 'changed' && firstTime) {
    const team = await readDoc(deps, null, deps.mainDb.doc(`teams/${teamId}`));
    if (clubSportOf(team.exists ? (team.data() as Data) : null) !== src.clubSport) await markPairs(deps, [{ teamId, cid }]);
  }
  return result;
}

// ── 工作者 C：俱樂部改運動 ──────────────────────────────────────────────
export type SportResult = 'superseded' | 'done' | 'more';

/** 補標記在推進游標之前：中途當機由平台重試，同一頁重寫一次（冪等）。 */
export async function expandSportMarker(deps: CpDeps, teamId: string, startDirtyAt: unknown, page = SPORT_PAGE): Promise<SportResult> {
  const ref = deps.db.doc(`${DIRTY_COLLECTION}/${sportKey(teamId)}`);
  const marker = await readDoc(deps, null, ref);
  if (!marker.exists || !sameTs(marker.get('dirtyAt'), startDirtyAt)) return 'superseded';
  const after = marker.get('after');
  let q = deps.db.collection(CONTRIB_COLLECTION).where('teamId', '==', teamId).orderBy(FieldPath.documentId());
  if (typeof after === 'string' && after) q = q.startAfter(after);
  const snap = await readQuery(deps, null, q.select('cid').limit(page + 1));
  const docs = snap.docs.slice(0, page);
  await markPairs(deps, docs.map(d => ({ teamId, cid: String(d.get('cid')) })));
  return deps.db.runTransaction(async tx => {
    const cur = await readDoc(deps, tx, ref);
    if (!cur.exists || !sameTs(cur.get('dirtyAt'), startDirtyAt)) return 'superseded' as const;
    if (snap.size <= page) {
      tx.delete(ref);
      return 'done' as const;
    }
    tx.update(ref, { after: docs[docs.length - 1].id, dirtyAt: FieldValue.serverTimestamp() });
    return 'more' as const;
  });
}

// ── 工作者 B：投影 ────────────────────────────────────────────────────
export type ProjectResult = 'written' | 'stamp-only' | 'stale' | 'deleted' | 'none';

/** 交易外判斷目前成員：users 文件存在＋isLiveClubMember（R-ID-002：鍵＝users 文件 id）。 */
export async function liveMemberUids(deps: CpDeps, teamId: string, teamData: Data | null, uids: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  const valid = uids.filter(u => typeof u === 'string' && u.length > 0 && u.length <= 128 && !u.includes('/'));
  for (let i = 0; i < valid.length; i += USERS_BATCH) {
    const refs = valid.slice(i, i + USERS_BATCH).map(u => deps.mainDb.doc(`users/${u}`));
    const snaps = await deps.mainDb.getAll(...refs);
    deps.meter?.add(snaps.length);
    for (const s of snaps) {
      if (!s.exists) continue; // 帳號已刪：公開投影立刻拿掉（計畫書 §3.8）
      const teamIds = teamIdsOfMainUser(s.get('teamIds'), s.get('teamId'));
      if (isLiveClubMember(teamIds, teamId, teamData, s.id)) out.add(s.id);
    }
  }
  return out;
}

export async function projectClub(deps: CpDeps, teamId: string, startDirtyAt: unknown): Promise<ProjectResult> {
  const stamp = tsMicros(startDirtyAt) ?? 0;
  const pubRef = deps.mainDb.doc(`${PUBLIC_COLLECTION}/${teamId}`);
  const memRef = deps.mainDb.doc(`${MEMBERS_COLLECTION}/${teamId}`);
  if (!(await markerStillCurrent(deps, deps.db.doc(`${DIRTY_COLLECTION}/${projKey(teamId)}`), startDirtyAt))) return 'stale';
  const aggSnap = await readDoc(deps, null, deps.db.doc(`${AGG_COLLECTION}/${teamId}`));
  const agg = aggOf(aggSnap);
  const teamSnap = await readDoc(deps, null, deps.mainDb.doc(`teams/${teamId}`));
  const teamData = teamSnap.exists ? (teamSnap.data() as Data) : null;

  if (!agg || !teamData) {
    // 沒有正本（從沒計入過）或俱樂部已刪：主庫不該有數字。
    // 公開那份改寫成墓碑（只有戳記、不含數字與 uid），成員那份刪掉；墓碑讓較舊一輪晚提交時被戳記擋下，
    // 不會把已刪俱樂部的數字寫回來（Opus 審 F1；取代原本「整份刪除、不留戳記」）。
    const version = agg?.version ?? 0;
    return deps.mainDb.runTransaction(async tx => {
      const cur = await readDoc(deps, tx, pubRef);
      // 從沒寫過投影、也沒有正本：什麼都不寫（大多數俱樂部成員異動走這裡，0 寫）
      if (!cur.exists && !agg) return 'none' as const;
      if (!stampNewer({ version, stamp }, curStampOf(cur))) return 'stale' as const;
      if (cur.exists && cur.get('deleted') === true && Number(cur.get('version')) === version) {
        tx.update(pubRef, { stamp, updatedAt: FieldValue.serverTimestamp() });
        return 'stamp-only' as const;
      }
      tx.set(pubRef, { deleted: true, version, stamp, updatedAt: FieldValue.serverTimestamp() });
      tx.delete(memRef);
      return 'deleted' as const;
    });
  }

  const live = await liveMemberUids(deps, teamId, teamData, Object.keys(agg.members).sort());
  const { pub, mem } = buildProjection(agg, live);
  const pubHash = contentHash(pub);
  const memHash = contentHash(mem);
  const membersRaw = teamData.members;
  const memberCountAtProj = typeof membersRaw === 'number' && Number.isFinite(membersRaw) ? membersRaw : null;

  return deps.mainDb.runTransaction(async (tx: Transaction) => {
    // 主庫交易只讀寫這一份（顧問第 1 點）；成員那份同交易盲寫
    const cur = await readDoc(deps, tx, pubRef);
    if (!stampNewer({ version: agg.version, stamp }, curStampOf(cur))) return 'stale' as const;
    const meta = { version: agg.version, stamp, memberCountAtProj, updatedAt: FieldValue.serverTimestamp() };
    if (cur.exists && cur.get('pubHash') === pubHash && cur.get('memHash') === memHash) {
      // 內容相同只推進戳記，擋住更舊的一輪晚提交（見 stampNewer）
      tx.update(pubRef, meta);
      return 'stamp-only' as const;
    }
    if (approxSize(pub) > DOC_SIZE_WARN || approxSize(mem) > DOC_SIZE_WARN) logger.error('cpClubStats projection near size limit', { teamId: maskTeamId(teamId) });
    tx.set(pubRef, { ...pub, ...meta, pubHash, memHash, since: CLUB_STATS_SINCE_MS });
    tx.set(memRef, { ...mem, version: agg.version, stamp, updatedAt: FieldValue.serverTimestamp() });
    return 'written' as const;
  });
}

function curStampOf(cur: DocumentSnapshot): { version: number; stamp: number } | null {
  return cur.exists ? { version: Number(cur.get('version')) || 0, stamp: Number(cur.get('stamp')) || 0 } : null;
}

/** 刪標記：dirtyAt 沒變才刪（變了＝已觸發下一輪）。 */
async function clearMarker(deps: CpDeps, ref: DocumentReference, startDirtyAt: unknown): Promise<boolean> {
  return deps.db.runTransaction(async tx => {
    const s = await readDoc(deps, tx, ref);
    if (!s.exists || !sameTs(s.get('dirtyAt'), startDirtyAt)) return false;
    tx.delete(ref);
    return true;
  });
}

/**
 * 工作者進入點（index.ts 的 cpOnClubDirty）。刪除事件（after 不存在）0 讀 0 寫。
 * 失敗照拋讓平台重試（標記還在，冪等）。
 */
export async function handleClubDirty(deps: CpDeps, key: string, after: Data | null, sinceMs = CLUB_STATS_SINCE_MS): Promise<string> {
  if (!after) return 'deleted-event';
  const parsed = parseDirtyKey(key);
  if (!parsed) {
    logger.warn('cpOnClubDirty bad key', { key: key.slice(0, 20) });
    return 'bad-key';
  }
  const startDirtyAt = after.dirtyAt;
  if (tsMicros(startDirtyAt) === null) return 'no-dirtyAt'; // serverTimestamp 一定有值；沒有＝不是我們寫的
  if (parsed.kind === 'cid') return recomputePair(deps, parsed.teamId, parsed.cid, startDirtyAt, sinceMs);
  if (parsed.kind === 'sport') return expandSportMarker(deps, parsed.teamId, startDirtyAt);
  const res = await projectClub(deps, parsed.teamId, startDirtyAt);
  await clearMarker(deps, deps.db.doc(`${DIRTY_COLLECTION}/${projKey(parsed.teamId)}`), startDirtyAt);
  return res;
}

// ── 每日對帳（計畫書 §3.4-D）───────────────────────────────────────────
export interface ClubStatsDailyReport {
  clubStatsStaleMarkers: number;
  clubStatsVersionLag: number;
  clubStatsMemberCountDrift: number;
  /** 殘留標記或近期正本超過單次上限：剩下的明天續做（R-QUERY-001 ②，cpDaily log 看得到） */
  clubStatsMore: boolean;
}

const STALE_MARKER_MS = 10 * 60 * 1000;
const DAILY_MARKER_SCAN = 500;
const DAILY_AGG_SCAN = 300;
const DAILY_RECENT_MS = 30 * 86400_000;

/**
 * 1. 掃所有殘留標記（不論多久以前），dirtyAt 早於 10 分鐘前的重寫 dirtyAt 觸發重跑。
 * 2. 正本 30 天內更新過的俱樂部：主庫投影版本落後 → 寫投影標記。
 * 3. 主庫投影的 memberCountAtProj 與 teams.members 不同、或俱樂部已刪 → 寫投影標記。
 * dryRun 只計數不寫。
 */
export async function runClubStatsDaily(deps: CpDeps, dryRun: boolean): Promise<ClubStatsDailyReport> {
  const report: ClubStatsDailyReport = { clubStatsStaleMarkers: 0, clubStatsVersionLag: 0, clubStatsMemberCountDrift: 0, clubStatsMore: false };
  const nowMs = deps.now().getTime();
  // 最舊的先處理；超過上限的明天續做
  const marks = await readQuery(deps, null, deps.db.collection(DIRTY_COLLECTION)
    .where('dirtyAt', '<', new Date(nowMs - STALE_MARKER_MS)).orderBy('dirtyAt').limit(DAILY_MARKER_SCAN + 1));
  const staleDocs = marks.docs.slice(0, DAILY_MARKER_SCAN);
  if (marks.size > DAILY_MARKER_SCAN) report.clubStatsMore = true;
  report.clubStatsStaleMarkers = staleDocs.length;
  if (!dryRun && staleDocs.length > 0) {
    const b = deps.db.batch();
    // set merge：查詢後標記若已被工作者刪掉，update 會 NOT_FOUND 讓整批失敗；重建一次只多跑一輪（冪等）
    for (const d of staleDocs) b.set(d.ref, { dirtyAt: FieldValue.serverTimestamp() }, { merge: true });
    await b.commit();
  }

  // 最近更新的先比；超過上限的（較舊）明天續做
  const aggs = await readQuery(deps, null, deps.db.collection(AGG_COLLECTION)
    .where('updatedAt', '>=', new Date(nowMs - DAILY_RECENT_MS)).orderBy('updatedAt', 'desc').limit(DAILY_AGG_SCAN + 1));
  if (aggs.size > DAILY_AGG_SCAN) report.clubStatsMore = true;
  const toProj: string[] = [];
  for (const a of aggs.docs.slice(0, DAILY_AGG_SCAN)) {
    const teamId = a.id;
    if (!TEAM_ID_RE.test(teamId)) continue;
    const pub = await readDoc(deps, null, deps.mainDb.doc(`${PUBLIC_COLLECTION}/${teamId}`));
    const v = Number(a.get('version')) || 0;
    if (!pub.exists || (Number(pub.get('version')) || 0) < v) {
      report.clubStatsVersionLag += 1;
      toProj.push(teamId);
      continue;
    }
    const team = await readDoc(deps, null, deps.mainDb.doc(`teams/${teamId}`));
    if (!team.exists && pub.get('deleted') === true) continue; // 已刪俱樂部的墓碑：不必每天重寫
    const members = team.exists ? team.get('members') : undefined;
    const now = typeof members === 'number' && Number.isFinite(members) ? members : null;
    if (!team.exists || now !== (pub.get('memberCountAtProj') ?? null)) {
      report.clubStatsMemberCountDrift += 1;
      toProj.push(teamId);
    }
  }
  if (!dryRun && toProj.length > 0) {
    const b = deps.db.batch();
    for (const teamId of toProj) b.set(deps.db.doc(`${DIRTY_COLLECTION}/${projKey(teamId)}`), projMarkerData(teamId));
    await b.commit();
  }
  return report;
}
