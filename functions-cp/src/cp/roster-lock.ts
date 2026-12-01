/**
 * 名單鎖定的共用部分：鎖定前提與鎖定後刷新隊徽。
 * cpEntry lockRosters 與 cpHost generateSchedule（排賽程 1L：產生時一併鎖定）共用，
 * 放在獨立模組，避免 entry.ts 與 match-host.ts 互相 import（entry.ts 另外要用 match-host.ts 的 clearDivisionInTx）。
 * refreshTeamLogos 從 entry.ts 原封搬來，內容不變。
 */
import type { DocumentReference } from 'firebase-admin/firestore';
import { pre } from './errors.js';
import { FieldValue, TEAM_ID_RE, isAdmin, readDoc, readQuery, type Caller, type CompDoc, type CpDeps } from './context.js';
import { LIMITS, teamLogoOf } from './validate.js';

/**
 * 可鎖定名單的賽事狀態（lockRosters 的狀態前提）：已發布；下架時只有管理員。
 * 可見性與主辦判斷、「尚未鎖定」由呼叫端各自處理（lockRosters 回 ROSTERS_LOCKED；generateSchedule 已鎖定就不鎖）。
 */
export function assertRostersLockable(comp: CompDoc, caller: Caller): void {
  if (comp.status !== 'published') throw pre('COMPETITION_NOT_OPEN', { status: comp.status });
  if (comp.hidden && !isAdmin(caller)) throw pre('COMPETITION_HIDDEN');
}

/**
 * 依 cpClubs.image 刷新本賽事已核准報隊的 teamLogo。每支不同隊伍讀 1 次 cpClubs（同隊多組只讀一次），
 * 讀取上限＝已核准查詢筆數（≤ 各組 maxTeams 合計）＋去重隊數。每批 ≤ 400 筆寫入。
 */
export async function refreshTeamLogos(deps: CpDeps, cid: string): Promise<void> {
  const approved = await readQuery(deps, null, deps.db.collection(`competitions/${cid}/entries`)
    .where('status', '==', 'approved').limit(LIMITS.divisionsMax * LIMITS.teamsMax));
  const byTeam = new Map<string, DocumentReference[]>();
  for (const d of approved.docs) {
    const teamId = d.get('teamId');
    if (typeof teamId !== 'string' || !TEAM_ID_RE.test(teamId)) continue;
    const refs = byTeam.get(teamId) ?? [];
    refs.push(d.ref);
    byTeam.set(teamId, refs);
  }
  const updates: Array<[DocumentReference, string | null]> = [];
  const teams = [...byTeam.entries()];
  // Opus 終審 P3：每 50 隊並行讀（讀取數不變，仍經 readDoc 計數），避免 512 次依序 await 拉長回應
  for (let i = 0; i < teams.length; i += 50) {
    const chunk = teams.slice(i, i + 50);
    const clubs = await Promise.all(chunk.map(([teamId]) => readDoc(deps, null, deps.db.doc(`cpClubs/${teamId}`))));
    chunk.forEach(([, refs], k) => {
      const club = clubs[k];
      // cpClubs.image 由主站 onTeamWrittenForCompetitions 寫入；圖片變更也要寫入列 G4 待辦，不在本 codebase
      const teamLogo = teamLogoOf(club?.exists ? club.get('image') : null);
      for (const ref of refs) updates.push([ref, teamLogo]);
    });
  }
  for (let i = 0; i < updates.length; i += 400) {
    const b = deps.db.batch();
    for (const [ref, teamLogo] of updates.slice(i, i + 400)) b.update(ref, { teamLogo, updatedAt: FieldValue.serverTimestamp() });
    await b.commit();
  }
}
