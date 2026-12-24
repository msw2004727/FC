/** 觀眾直播模擬器測試共用：建賽、會員、分享／撤回／移除的呼叫與讀資料。資料全部是代號。 */
import { adminDb, Timestamp } from '../test-rules/_harness.js';
import { handleCpHost } from '../src/cp/host.js';
import { handleCpParticipant } from '../src/cp/participant.js';
import type { CpDeps } from '../src/cp/context.js';
import { ADMIN, MAIN, call, makeDeps, ok, type Who } from './_cp.js';
import { generate, matchesOf, setupComp, type Comp } from './_step3.js';

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const ytId = (i: number) => `fan_${String(i).padStart(7, '0')}`;
export const yt = (i: number) => `https://youtu.be/${ytId(i)}`;
export const member = (i: number): Who => ({ uid: `member_${String(i).padStart(2, '0')}` });
export const HOST_PERSON: Who = { uid: 'tester' };

export async function seedMembers(n: number): Promise<void> {
  const b = adminDb(MAIN).batch();
  for (let i = 0; i < n; i++) {
    b.set(adminDb(MAIN).doc(`users/${member(i).uid}`), { lineDisplayName: `球迷${i}號`, displayName: `顯示${i}`, realName: `本名不可出現${i}` });
  }
  await b.commit();
}

export const matchPath = (cid: string, mtId: string) => `competitions/${cid}/matches/${mtId}`;
export const setKickoff = (cid: string, mtId: string, ms: number | null) =>
  adminDb().doc(matchPath(cid, mtId)).update({ kickoffAt: ms === null ? null : Timestamp.fromMillis(ms) });

/** 已發布、有賽程、第一場剛開賽的賽事。 */
export async function setupFan(members = 4, teams = ['甲', '乙', '丙', '丁']): Promise<Comp & { mt: string; mts: string[] }> {
  await seedMembers(members);
  const c = await setupComp(teams);
  await generate(c);
  const mts = (await matchesOf(c)).map(m => m.id);
  for (const mtId of mts) await setKickoff(c.cid, mtId, Date.now() - 60_000);
  return { ...c, mt: mts[0]!, mts };
}

export const depsAt = (ms: number, over: Partial<CpDeps> = {}): CpDeps => ({ ...makeDeps(), now: () => new Date(ms), ...over });

export const share = (cid: string, who: Who | null, mtId: string, url: string, deps: CpDeps = makeDeps()) =>
  call(handleCpParticipant, who, { action: 'shareFanLive', cid, mtId, url }, deps);
export const withdraw = (cid: string, who: Who, mtId: string, deps: CpDeps = makeDeps()) =>
  call(handleCpParticipant, who, { action: 'withdrawFanLive', cid, mtId }, deps);
export const report = (cid: string, who: Who, mtId: string, f: string, deps: CpDeps = makeDeps(), over: Record<string, unknown> = {}) =>
  call(handleCpParticipant, who, { action: 'reportFanLive', cid, mtId, f, reason: 'inappropriate', ...over }, deps);
export const remove = (cid: string, mtId: string, f: string, who: Who = ADMIN, deps: CpDeps = makeDeps()) =>
  call(handleCpHost, who, { action: 'removeFanLive', cid, mtId, f }, deps);
export const setOpen = (cid: string, open: boolean, who: Who = ADMIN, deps: CpDeps = makeDeps()) =>
  call(handleCpHost, who, { action: 'setFanLiveOpen', cid, open }, deps);

export interface Shared { mtId: string; f: string; id: string; n: string; count: number }
export const shared = (cid: string, who: Who, mtId: string, url: string, deps?: CpDeps) => ok<Shared>(share(cid, who, mtId, url, deps));

export interface Item { f: string; id: string; n: string; at: unknown }
export async function listOf(cid: string, mtId: string): Promise<Item[]> {
  const s = await adminDb().doc(`${matchPath(cid, mtId)}/media/fans`).get();
  return (s.get('items') as Item[] | undefined) ?? [];
}
export const ownerOf = async (cid: string, mtId: string, uid: string) =>
  (await adminDb().doc(`${matchPath(cid, mtId)}/fanOwners/${uid}`).get()).data();
export const fanCount = async (cid: string, mtId: string) =>
  (await adminDb().doc(matchPath(cid, mtId)).get()).get('fan') as number | undefined;
export async function entryOf(cid: string, mtId: string): Promise<Record<string, unknown> | undefined> {
  const shards = await adminDb().collection(`competitions/${cid}/summary`).get();
  for (const d of shards.docs) {
    const m = d.get('m') as Record<string, Record<string, unknown>> | undefined;
    if (m?.[mtId]) return m[mtId];
  }
  return undefined;
}
