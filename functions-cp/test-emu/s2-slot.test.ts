/**
 * 籤位模型 S2（設計書 sched-slot §2.1～2.4、§3.5、§8.1 S2-A1～A12）：
 * 產生不鎖定（待定場次）、鎖定＝抽籤補位（D1 先鎖再逐組補位、可接續）、解鎖＝只清隊伍、
 * 鎖定中產生直接補位（D3 沿用 draw）、編輯賽事擋 DIVISION_SCHEDULED。
 * 中途失敗用 deps.testHooks.lockFill 注入（正式環境不設定）。
 */
import { FieldValue } from 'firebase-admin/firestore';
import { beforeEach, describe, expect, it } from 'vitest';
import { adminDb } from '../test-rules/_harness.js';
import { handleCpEntry } from '../src/cp/entry.js';
import { handleCpHost } from '../src/cp/host.js';
import { pre } from '../src/cp/errors.js';
import type { CpDeps } from '../src/cp/context.js';
import { ADMIN, DAY, TESTER, call, createInput, fails, makeDeps, meetRosterMin, ok, resetAll, type Who } from './_cp.js';
import { act, later, scheduleInput, taipeiYmd, type Comp } from './_step3.js';

const REASON = '補登球員';
const db = () => adminDb();

interface S2 { cid: string; dvIds: string[]; byIdx: string[]; days: string[]; approvedOf: Record<string, string[]>; pendingOf: Record<string, string[]> }

/**
 * 已發布、未鎖定的賽事。divs[i]：max＝報隊上限、approve＝核准隊數、pending＝待審隊數。
 * byIdx 依輸入順序；dvIds 依 id 排序（＝階段 B 的處理順序）。
 */
async function setupS2(divs: Array<{ max: number; approve: number; pending?: number }>, host: Who = ADMIN): Promise<S2> {
  const total = divs.reduce((n, d) => n + d.approve + (d.pending ?? 0), 0);
  const b = db().batch();
  for (let i = 0; i < total; i++) b.set(db().doc(`cpClubs/club_s${i}`), { repUids: ['tester'], name: `籤隊${i}`, srcUpdatedAt: new Date() });
  await b.commit();
  const created = await ok<{ cid: string; dvIds: string[] }>(call(handleCpHost, host, createInput({
    name: '【測試】籤位盃',
    venues: [{ name: 'A 場', address: '台北市' }, { name: 'B 場', address: '台北市' }],
    divisions: divs.map((d, k) => ({ name: `第${k + 1}組`, playersOnField: 5, maxTeams: d.max, rosterMin: 1, rosterMax: 10 }))
  })));
  const { cid } = created;
  await ok(call(handleCpHost, host, { action: 'publish', cid }));
  const approvedOf: Record<string, string[]> = {};
  const pendingOf: Record<string, string[]> = {};
  let club = 0;
  for (let k = 0; k < divs.length; k++) {
    const dvId = created.dvIds[k];
    approvedOf[dvId] = [];
    pendingOf[dvId] = [];
    for (let j = 0; j < divs[k].approve + (divs[k].pending ?? 0); j++) {
      const r = await ok<{ enId: string }>(call(handleCpEntry, TESTER, { action: 'registerEntry', cid, dvId, teamId: `club_s${club++}` }));
      if (j < divs[k].approve) {
        await ok(call(handleCpEntry, ADMIN, { action: 'reviewEntry', cid, enId: r.enId, decision: 'approve' }));
        approvedOf[dvId].push(r.enId);
      } else {
        pendingOf[dvId].push(r.enId);
      }
    }
  }
  const comp = (await db().doc(`competitions/${cid}`).get()).data()!;
  const days = [taipeiYmd(comp.firstMatchAt.toMillis()), taipeiYmd(comp.lastMatchAt.toMillis())].filter((d, i, a) => a.indexOf(d) === i);
  return { cid, byIdx: [...created.dvIds], dvIds: [...created.dvIds].sort(), days, approvedOf, pendingOf };
}

const asComp = (s: S2, dvId: string): Comp => ({ cid: s.cid, dvId, enIdOf: {}, nameOf: {}, days: s.days });
const gen = (s: S2, dvId: string, over: Record<string, unknown> = {}, who: Who = ADMIN, deps?: CpDeps) =>
  call(handleCpHost, who, scheduleInput(asComp(s, dvId), over), deps);
// 名單人數下限不是這裡的主題：鎖定前把已核准報隊的人數補到下限（_cp.ts meetRosterMin）
const lock = async (s: S2, deps?: CpDeps, who: Who = ADMIN) => { await meetRosterMin(s.cid); return call(handleCpEntry, who, { action: 'lockRosters', cid: s.cid }, deps); };
const unlock = (s: S2, over: Record<string, unknown> = {}, deps?: CpDeps) =>
  call(handleCpEntry, ADMIN, { action: 'unlockRosters', cid: s.cid, reason: REASON, ...over }, deps);

const compData = async (cid: string) => (await db().doc(`competitions/${cid}`).get()).data()!;
const dvData = async (s: S2, dvId: string) => (await db().doc(`competitions/${s.cid}/divisions/${dvId}`).get()).data()!;
const standing = async (s: S2, dvId: string) => (await db().doc(`competitions/${s.cid}/standings/${dvId}__group__A`).get()).data();
async function matchesIn(s: S2, dvId: string) {
  const q = await db().collection(`competitions/${s.cid}/matches`).where('divisionId', '==', dvId).get();
  return q.docs.map(d => ({ id: d.id, ...d.data() }) as Record<string, any>).sort((a, b) => a.matchNo - b.matchNo);
}
async function summaryMap(cid: string): Promise<Record<string, any>> {
  const q = await db().collection(`competitions/${cid}/summary`).get();
  return Object.assign({}, ...q.docs.map(d => d.get('m') ?? {}));
}
async function auditsOf(cid: string, action: string) {
  const q = await db().collection(`competitions/${cid}/audits`).where('action', '==', action).get();
  return q.docs.map(d => d.get('details') as Record<string, unknown>);
}
const auditCount = async (cid: string) => (await db().collection(`competitions/${cid}/audits`).get()).size;

/** I1：一組場次全部未補位（沒有 draw）或全部依 draw 補位；摘要與場次一致。 */
async function expectI1(s: S2, dvId: string): Promise<'pending' | 'filled' | 'empty'> {
  const dv = await dvData(s, dvId);
  const ms = await matchesIn(s, dvId);
  const sum = await summaryMap(s.cid);
  if (ms.length === 0) return 'empty';
  const draw = dv.schedule?.draw as { slots: string[] } | undefined;
  for (const m of ms) {
    const [a, b] = m.slots as number[];
    expect(m.home.slot).toBe(a);
    expect(m.away.slot).toBe(b);
    const e = sum[m.id];
    expect(e.h.sl).toBe(a);
    expect(e.a.sl).toBe(b);
    if (draw) {
      expect(m.home.teamId).toBe(draw.slots[a - 1]);
      expect(m.away.teamId).toBe(draw.slots[b - 1]);
      expect(m.teamIds).toEqual([draw.slots[a - 1], draw.slots[b - 1]]);
      expect(e.h.id).toBe(m.home.teamId);
      expect(e.a.id).toBe(m.away.teamId);
    } else {
      expect(m.home).toEqual({ teamId: null, name: null, logo: null, slot: a });
      expect(m.away).toEqual({ teamId: null, name: null, logo: null, slot: b });
      expect(m.teamIds).toEqual([]);
      expect(e.h.id).toBe('');
      expect(e.a.id).toBe('');
    }
  }
  if (draw) {
    expect(dv.schedule.groups).toEqual([{ groupId: 'A', teamIds: draw.slots }]);
    expect(await standing(s, dvId)).toBeDefined();
  } else {
    expect(dv.schedule.groups).toBeUndefined();
    expect(await standing(s, dvId)).toBeUndefined();
  }
  return draw ? 'filled' : 'pending';
}

/** I3：draw.slots 集合＝目前核准報隊，數量＝N。 */
async function expectI3(s: S2, dvId: string) {
  const dv = await dvData(s, dvId);
  const approved = (await db().collection(`competitions/${s.cid}/entries`).where('dvId', '==', dvId).where('status', '==', 'approved').get()).docs.map(d => d.id);
  expect(dv.schedule.draw.slots).toHaveLength(dv.schedule.slotCount);
  expect([...dv.schedule.draw.slots].sort()).toEqual([...approved].sort());
}

describe('籤位模型 S2：產生、鎖定（抽籤補位）', () => {
  beforeEach(async () => { await resetAll(); });

  it('S2-A1 未鎖定產生：場次全部待定、沒有積分榜、組別沒有 groups 和 draw；dryRun 回 teamCount=N、approved', async () => {
    const s = await setupS2([{ max: 4, approve: 3 }]);
    const dvId = s.byIdx[0];
    const p = await ok(gen(s, dvId, { dryRun: true }));
    expect(p).toMatchObject({ dryRun: true, teamCount: 4, approved: 3, matchCount: 6, perTeam: 3 });
    const r = await ok(gen(s, dvId, { lockRosters: true }));  // 舊前端旗標忽略
    expect(r).toMatchObject({ dryRun: false, matchCount: 6, filled: false });
    expect(r).not.toHaveProperty('lockedRosters');
    expect((await compData(s.cid)).rostersLockedAt).toBeNull();
    const dv = await dvData(s, dvId);
    expect(dv.schedule).toMatchObject({ mode: 'slot', slotCount: 4, matchCount: 6 });
    expect(dv.schedule.draw).toBeUndefined();
    expect(await expectI1(s, dvId)).toBe('pending');
    const ms = await matchesIn(s, dvId);
    expect(new Set(ms.flatMap(m => m.slots))).toEqual(new Set([1, 2, 3, 4]));
    expect(await auditsOf(s.cid, 'generateSchedule')).toEqual([expect.objectContaining({ filled: false, slotCount: 4 })]);
    // 未鎖定也能清除（§2.2）
    expect(await ok(call(handleCpHost, ADMIN, { action: 'clearSchedule', cid: s.cid, dvId }))).toEqual({ dvId, removed: 6 });
  });

  it('TEAMS_RANGE：報隊上限 >16 排不了（§3.1111 第 3 點）', async () => {
    const s = await setupS2([{ max: 17, approve: 0 }]);
    const out = await gen(s, s.byIdx[0]);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error).toMatchObject({ reason: 'TEAMS_RANGE', params: { count: 17, min: 2, max: 16 } });
  });

  it('S2-A2 有待審報隊時鎖定 → ENTRIES_PENDING，什麼都沒寫', async () => {
    const s = await setupS2([{ max: 4, approve: 3, pending: 1 }]);
    await ok(gen(s, s.byIdx[0]));
    const before = await compData(s.cid);
    const audits = await auditCount(s.cid);
    await fails(lock(s), 'ENTRIES_PENDING');
    const after = await compData(s.cid);
    expect(after.rostersLockedAt).toBeNull();
    expect(after.stateVersion).toBe(before.stateVersion);
    expect(await auditCount(s.cid)).toBe(audits);
    expect(await expectI1(s, s.byIdx[0])).toBe('pending');
  });

  it('S2-A3 核准數少於 N → SLOTS_UNFILLED（含沒排賽程的組，D2），什麼都沒寫', async () => {
    const s = await setupS2([{ max: 3, approve: 3 }, { max: 4, approve: 3 }]);
    await ok(gen(s, s.byIdx[0]));  // 第 1 組有賽程且滿；第 2 組沒排賽程、3／4
    const before = await compData(s.cid);
    const audits = await auditCount(s.cid);
    const out = await lock(s);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error).toMatchObject({ reason: 'SLOTS_UNFILLED', params: { dvId: s.byIdx[1], approved: 3, slots: 4 } });
    expect((await compData(s.cid)).rostersLockedAt).toBeNull();
    expect((await compData(s.cid)).stateVersion).toBe(before.stateVersion);
    expect(await auditCount(s.cid)).toBe(audits);
    expect(await expectI1(s, s.byIdx[0])).toBe('pending');
  });

  it('S2-A3b 顧問 §3.1132：核准 0 隊而且沒有賽程的組放行；空組＋滿組可鎖、鎖定後空組產生回 SLOTS_UNFILLED', async () => {
    const s = await setupS2([{ max: 3, approve: 3 }, { max: 2, approve: 0 }]);
    await ok(gen(s, s.byIdx[0]));
    expect(await ok(lock(s))).toMatchObject({ locked: true, filled: [s.byIdx[0]] });
    expect(await expectI1(s, s.byIdx[0])).toBe('filled');
    expect((await dvData(s, s.byIdx[1])).schedule ?? null).toBeNull();
    const out = await gen(s, s.byIdx[1]);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error).toMatchObject({ reason: 'SLOTS_UNFILLED', params: { dvId: s.byIdx[1], approved: 0, slots: 2 } });
  });

  it('S2-A3d 放行的空組有出路：鎖定 → 解鎖 → 補核准到上限 → 再鎖 → 產生賽程並補位', async () => {
    const s = await setupS2([{ max: 3, approve: 3 }, { max: 2, approve: 0 }]);
    await ok(lock(s));
    await ok(unlock(s));
    // 空組補兩隊並核准
    for (let i = 0; i < 2; i++) {
      await db().doc(`cpClubs/club_extra${i}`).set({ repUids: ['tester'], name: `補報${i}`, srcUpdatedAt: new Date() });
      const r = await ok<{ enId: string }>(call(handleCpEntry, TESTER, { action: 'registerEntry', cid: s.cid, dvId: s.byIdx[1], teamId: `club_extra${i}` }));
      await ok(call(handleCpEntry, ADMIN, { action: 'reviewEntry', cid: s.cid, enId: r.enId, decision: 'approve' }));
    }
    await ok(lock(s));
    expect(await ok(gen(s, s.byIdx[1]))).toMatchObject({ filled: true });
    expect(await expectI1(s, s.byIdx[1])).toBe('filled');
  });

  it('S2-A3e 末場確認：鎖定中的空組（0 隊、沒有賽程）略過，滿組打完就結束並有冠軍；未鎖定時不略過（三方審 P2-1）', async () => {
    const s = await setupS2([{ max: 3, approve: 3 }, { max: 2, approve: 0 }]);
    const full = s.byIdx[0];
    await ok(gen(s, full));
    await ok(lock(s));
    const ms = await matchesIn(s, full);
    const confirmAll = async (list: typeof ms) => {
      for (const m of list) {
        const fresh = (await db().doc(`competitions/${s.cid}/matches/${m.id}`).get()).data()!;
        // 籤位小的一方獲勝：籤位 1 全勝，冠軍唯一（全部主隊勝會三隊同分、冠軍待定）
        const homeWins = fresh.home.slot < fresh.away.slot;
        await act(asComp(s, full), ADMIN, { action: 'recordResult', mtId: m.id, expectedRev: fresh.rev, score: homeWins ? { home: 1, away: 0 } : { home: 0, away: 1 }, confirm: true });
      }
    };
    // 反例：最後一場確認前把名單改成未鎖定（模擬狀態），空組不略過 → 不結束
    await confirmAll(ms.slice(0, -1));
    await db().doc(`competitions/${s.cid}`).update({ rostersLockedAt: null });
    await confirmAll(ms.slice(-1));
    expect((await compData(s.cid)).endedAt ?? null).toBeNull();
    // 正例：重新鎖定（直接寫回）後重置再確認最後一場 → 結束、endedBy confirm、有冠軍
    await db().doc(`competitions/${s.cid}`).update({ rostersLockedAt: FieldValue.serverTimestamp() });
    const last = ms[ms.length - 1]!;
    const before = (await db().doc(`competitions/${s.cid}/matches/${last.id}`).get()).data()!;
    await act(asComp(s, full), ADMIN, { action: 'resetMatch', mtId: last.id, expectedRev: before.rev, reason: '重新登錄' });
    await confirmAll([last]);
    const comp = await compData(s.cid);
    expect(comp.endedAt).not.toBeNull();
    expect(comp.endedBy).toBe('confirm');
    expect(Array.isArray(comp.champions) && comp.champions.length).toBe(1);
  });

  it('S2-A3c 空組有賽程不能鎖；核准 1 隊不能鎖（只放行「0 隊而且沒有賽程」）', async () => {
    const withSched = await setupS2([{ max: 3, approve: 3 }, { max: 2, approve: 0 }]);
    await ok(gen(withSched, withSched.byIdx[0]));
    await ok(gen(withSched, withSched.byIdx[1]));  // 未鎖定可以替空組產生待定賽程
    const a = await lock(withSched);
    expect(a.ok).toBe(false);
    if (!a.ok) expect(a.error).toMatchObject({ reason: 'SLOTS_UNFILLED', params: { dvId: withSched.byIdx[1], approved: 0, slots: 2 } });
    expect((await compData(withSched.cid)).rostersLockedAt).toBeNull();
    const one = await setupS2([{ max: 3, approve: 3 }, { max: 2, approve: 1 }]);
    const b = await lock(one);
    expect(b.ok).toBe(false);
    if (!b.ok) expect(b.error).toMatchObject({ reason: 'SLOTS_UNFILLED', params: { dvId: one.byIdx[1], approved: 1, slots: 2 } });
    expect((await compData(one.cid)).rostersLockedAt).toBeNull();
  });

  it('S2-A4 鎖定後每組都補好：draw＝核准集合、摘要與場次一致、有積分榜；沒排賽程的組不動', async () => {
    const s = await setupS2([{ max: 4, approve: 4 }, { max: 3, approve: 3 }, { max: 2, approve: 2 }]);
    await ok(gen(s, s.byIdx[0]));
    await ok(gen(s, s.byIdx[1]));
    const r = await ok<{ filled: string[]; pending: string[]; locked: boolean }>(lock(s));
    expect(r).toEqual({ cid: s.cid, locked: true, filled: [s.byIdx[0], s.byIdx[1]].sort(), pending: [] });
    expect((await compData(s.cid)).rostersLockedAt).not.toBeNull();
    for (const dvId of [s.byIdx[0], s.byIdx[1]]) {
      expect(await expectI1(s, dvId)).toBe('filled');
      await expectI3(s, dvId);
      const dv = await dvData(s, dvId);
      expect(dv.schedule.draw.by).toBe('lock');
      expect(await auditsOf(s.cid, 'fillSlots')).toContainEqual({ dvId, seed: dv.schedule.draw.seed, slots: dv.schedule.draw.slots });
      const st = await standing(s, dvId);
      expect(st!.rows.map((x: { teamId: string }) => x.teamId).sort()).toEqual([...dv.schedule.draw.slots].sort());
    }
    expect((await dvData(s, s.byIdx[2])).schedule).toBeUndefined();
    // 重按＝接續：沒有待補的組，不重抽、不再寫稽核
    const again = await ok(lock(s));
    expect(again).toMatchObject({ locked: true, filled: [], pending: [] });
    expect(await auditsOf(s.cid, 'fillSlots')).toHaveLength(2);
    expect(await auditsOf(s.cid, 'lockRosters')).toHaveLength(1);
  });

  it('S2-A5 第 2 組補位前失敗 → 已鎖定、第 1 組已補、第 2 組待定；重按補好第 2 組，第 1 組 seed 不變', async () => {
    const s = await setupS2([{ max: 3, approve: 3 }, { max: 3, approve: 3 }]);
    for (const dvId of s.dvIds) await ok(gen(s, dvId));
    const deps = makeDeps();
    deps.testHooks = { lockFill: async dvId => { if (dvId === s.dvIds[1]) throw pre('TEST_ABORT'); } };
    await fails(lock(s, deps), 'TEST_ABORT');
    expect((await compData(s.cid)).rostersLockedAt).not.toBeNull();
    expect(await expectI1(s, s.dvIds[0])).toBe('filled');
    expect(await expectI1(s, s.dvIds[1])).toBe('pending');
    const seed1 = (await dvData(s, s.dvIds[0])).schedule.draw.seed;
    const r = await ok(lock(s));
    expect(r).toMatchObject({ filled: [s.dvIds[1]], pending: [] });
    expect((await dvData(s, s.dvIds[0])).schedule.draw.seed).toBe(seed1);
    expect(await expectI1(s, s.dvIds[1])).toBe('filled');
    await expectI3(s, s.dvIds[1]);
    expect(await auditsOf(s.cid, 'lockRosters')).toHaveLength(1);
  });

  it('S2-A5b 階段 B 交易內重驗：補位前這組已被鎖定中產生補好 → 跳過、不重抽', async () => {
    const s = await setupS2([{ max: 3, approve: 3 }]);
    const dvId = s.byIdx[0];
    await ok(gen(s, dvId));
    const deps = makeDeps();
    // 階段 A 已鎖定、這組列在待補清單；補位交易開始前，鎖定中產生先把它補好（by:'generate'）
    deps.testHooks = { lockFill: async () => { await ok(gen(s, dvId)); } };
    expect(await ok(lock(s, deps))).toMatchObject({ filled: [], pending: [] });
    const dv = await dvData(s, dvId);
    expect(dv.schedule.draw.by).toBe('generate');
    expect(await auditsOf(s.cid, 'fillSlots')).toEqual([]);
    expect(await expectI1(s, dvId)).toBe('filled');
  });

  it('S2-A5c 階段 B 交易內重驗已鎖定：中斷後按繼續抽籤，同時有人解鎖成功 → ROSTERS_NOT_LOCKED，不在已解鎖的賽事補位（I2）', async () => {
    const s = await setupS2([{ max: 3, approve: 3 }, { max: 3, approve: 3 }]);
    for (const dvId of s.dvIds) await ok(gen(s, dvId));
    const abort = makeDeps();
    abort.testHooks = { lockFill: async dvId => { if (dvId === s.dvIds[1]) throw pre('TEST_ABORT'); } };
    await fails(lock(s, abort), 'TEST_ABORT');
    expect(await expectI1(s, s.dvIds[1])).toBe('pending');
    const fillsBefore = (await auditsOf(s.cid, 'fillSlots')).length;
    // 繼續抽籤：補第 2 組的交易開始前，另一人完整解鎖成功（清掉第 1 組的隊伍、最後解鎖）
    const race = makeDeps();
    race.testHooks = { lockFill: async dvId => { if (dvId === s.dvIds[1]) await ok(unlock(s)); } };
    await fails(lock(s, race), 'ROSTERS_NOT_LOCKED');
    expect((await compData(s.cid)).rostersLockedAt ?? null).toBeNull();
    expect(await expectI1(s, s.dvIds[0])).toBe('pending');
    expect(await expectI1(s, s.dvIds[1])).toBe('pending');
    expect((await auditsOf(s.cid, 'fillSlots')).length).toBe(fillsBefore);
  });

  it('S2-A7 鎖定前一定沒有待審；鎖定後報隊、審核都被擋（取代 deferred-audit 第 8 項）', async () => {
    const s = await setupS2([{ max: 3, approve: 3, pending: 1 }]);
    const dvId = s.byIdx[0];
    await fails(lock(s), 'ENTRIES_PENDING');
    const pendingEn = s.pendingOf[dvId][0];
    await ok(call(handleCpEntry, ADMIN, { action: 'reviewEntry', cid: s.cid, enId: pendingEn, decision: 'reject', reason: '名額已滿' }));
    await ok(lock(s));
    const pend = await db().collection(`competitions/${s.cid}/entries`).where('status', '==', 'pending').get();
    expect(pend.empty).toBe(true);
    await db().doc('cpClubs/club_extra').set({ repUids: ['tester'], name: '新隊', srcUpdatedAt: new Date() });
    await fails(call(handleCpEntry, TESTER, { action: 'registerEntry', cid: s.cid, dvId, teamId: 'club_extra' }), 'ROSTERS_LOCKED');
    await fails(call(handleCpEntry, ADMIN, { action: 'reviewEntry', cid: s.cid, enId: pendingEn, decision: 'approve' }), 'ROSTERS_LOCKED');
  });

  it('S2-A13 首場後、名單未鎖：只放行「拒絕待審」，拒絕完可以鎖定（顧問 §3.1140）', async () => {
    const s = await setupS2([{ max: 3, approve: 3, pending: 2 }]);
    const dvId = s.byIdx[0];
    const [penA, penB] = s.pendingOf[dvId];
    const appr = s.approvedOf[dvId][0];
    const started = makeDeps(20 * DAY + 3_600_000); // 首場＝現在＋20 天，過首場 1 小時、還沒到最後比賽日
    const review = (enId: string, decision: 'approve' | 'reject', deps?: CpDeps) =>
      call(handleCpEntry, ADMIN, { action: 'reviewEntry', cid: s.cid, enId, decision, ...(decision === 'reject' ? { reason: '名額已滿' } : {}) }, deps);
    await fails(lock(s, started), 'ENTRIES_PENDING');
    // 核准待審、拒絕已核准：照舊擋
    await fails(review(penA, 'approve', started), 'COMPETITION_STARTED');
    await fails(review(appr, 'reject', started), 'COMPETITION_STARTED');
    expect((await db().doc(`competitions/${s.cid}/entries/${appr}`).get()).get('status')).toBe('approved');
    // 拒絕待審：可以，計數同步
    expect(await ok(review(penA, 'reject', started))).toMatchObject({ status: 'rejected' });
    expect((await dvData(s, dvId))).toMatchObject({ entryCount: 4, approvedCount: 3 });
    // 拒絕過的再拒絕：狀態不是待審 → 照舊 COMPETITION_STARTED（不是 ENTRY_STATE）
    await fails(review(penA, 'reject', started), 'COMPETITION_STARTED');
    await fails(lock(s, started), 'ENTRIES_PENDING');
    await ok(review(penB, 'reject', started));
    // 拒絕完：首場後仍可鎖定
    await ok(lock(s, started));
    expect((await compData(s.cid)).rostersLockedAt).toBeTruthy();
    // 已鎖定：照舊 ROSTERS_LOCKED（核准、拒絕都一樣）
    await fails(review(appr, 'reject', started), 'ROSTERS_LOCKED');
    await fails(review(appr, 'approve', started), 'ROSTERS_LOCKED');
  });

  // 顧問 §3.1144：「首場後放行拒絕待審」只跳過首場那一道；其他賽事狀態照舊擋，報隊仍待審、計數不變。
  // 取消、延期走正式 setStatus；草稿、下架、結束、鎖定沒有「有待審時」的正式路徑，直接寫賽事文件造狀態。
  it.each([
    ['草稿（未發布）', 'COMPETITION_NOT_OPEN', async (cid: string) => { await db().doc(`competitions/${cid}`).update({ status: 'draft' }); }],
    ['已取消', 'COMPETITION_NOT_OPEN', async (cid: string) => { await ok(call(handleCpHost, ADMIN, { action: 'setStatus', cid, status: 'cancelled', reason: '場地無法使用' })); }],
    ['延期', 'COMPETITION_NOT_OPEN', async (cid: string) => { await ok(call(handleCpHost, ADMIN, { action: 'setStatus', cid, status: 'postponed', reason: '場地無法使用' })); }],
    ['下架', 'COMPETITION_HIDDEN', async (cid: string) => { await db().doc(`competitions/${cid}`).update({ hidden: true }); }],
    ['已結束', 'COMPETITION_CLOSED', async (cid: string) => { await db().doc(`competitions/${cid}`).update({ endedAt: FieldValue.serverTimestamp() }); }],
    ['已鎖定', 'ROSTERS_LOCKED', async (cid: string) => { await db().doc(`competitions/${cid}`).update({ rostersLockedAt: FieldValue.serverTimestamp() }); }],
  ] as const)('S2-A13b 首場後、%s：拒絕待審照舊擋 %s，報隊仍待審、計數不變', async (_label, reason, toState) => {
    const s = await setupS2([{ max: 3, approve: 1, pending: 1 }]);
    const dvId = s.byIdx[0];
    const pen = s.pendingOf[dvId][0];
    await toState(s.cid);
    const before = await dvData(s, dvId);
    const started = makeDeps(20 * DAY + 3_600_000);
    await fails(call(handleCpEntry, ADMIN, { action: 'reviewEntry', cid: s.cid, enId: pen, decision: 'reject', reason: '名額已滿' }, started), reason);
    expect((await db().doc(`competitions/${s.cid}/entries/${pen}`).get()).get('status')).toBe('pending');
    const after = await dvData(s, dvId);
    expect({ entryCount: after.entryCount, approvedCount: after.approvedCount }).toEqual({ entryCount: before.entryCount, approvedCount: before.approvedCount });
    expect(before).toMatchObject({ entryCount: 2, approvedCount: 1 });
  });

  it('S2-A11 鎖定中產生：直接補位、沿用舊 draw（D3）；清除後再產生改抽新籤；核准數不足 N → SLOTS_UNFILLED', async () => {
    const s = await setupS2([{ max: 4, approve: 4 }]);
    const dvId = s.byIdx[0];
    await ok(gen(s, dvId));
    await ok(lock(s));
    const draw1 = (await dvData(s, dvId)).schedule.draw;
    const r = await ok(gen(s, dvId, { seed: 99, lockRosters: false }));
    expect(r).toMatchObject({ filled: true, matchCount: 6 });
    const dv = await dvData(s, dvId);
    expect(dv.schedule.draw.seed).toBe(draw1.seed);
    expect(dv.schedule.draw.slots).toEqual(draw1.slots);
    expect(dv.schedule.draw.by).toBe('lock');
    expect(await expectI1(s, dvId)).toBe('filled');
    expect((await matchesIn(s, dvId))).toHaveLength(6);
    expect(await auditsOf(s.cid, 'generateSchedule')).toContainEqual(expect.objectContaining({ seed: 99, filled: true, drawSeed: draw1.seed, drawReused: true, drawSlots: draw1.slots }));

    await ok(call(handleCpHost, ADMIN, { action: 'clearSchedule', cid: s.cid, dvId }));
    expect((await dvData(s, dvId)).schedule).toBeUndefined();
    await ok(gen(s, dvId));
    const dv2 = await dvData(s, dvId);
    expect(dv2.schedule.draw.by).toBe('generate');
    expect(await expectI1(s, dvId)).toBe('filled');
    await expectI3(s, dvId);

    // 保險路徑：名單凍結後理論上不會少隊；硬改一隊狀態證明交易內有核對，什麼都沒寫
    const before = (await matchesIn(s, dvId)).map(m => m.id).sort();
    await db().doc(`competitions/${s.cid}/entries/${s.approvedOf[dvId][0]}`).update({ status: 'withdrawn' });
    const out = await gen(s, dvId);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error).toMatchObject({ reason: 'SLOTS_UNFILLED', params: { dvId, approved: 3, slots: 4 } });
    expect((await matchesIn(s, dvId)).map(m => m.id).sort()).toEqual(before);
  });
});

describe('籤位模型 S2：解鎖（只清隊伍）', () => {
  beforeEach(async () => { await resetAll(); });

  async function lockedTwo(): Promise<S2> {
    const s = await setupS2([{ max: 3, approve: 3 }, { max: 4, approve: 4 }]);
    for (const dvId of s.dvIds) await ok(gen(s, dvId));
    await ok(lock(s));
    return s;
  }

  it('S2-A6 解鎖後場次全部待定；時間、場地、staff matchIds 不變；積分榜刪除；再鎖定 draw.seed 不同（Q3）', async () => {
    const s = await lockedTwo();
    const before = new Map<string, { k: number; v: unknown; slots: number[] }>();
    for (const dvId of s.dvIds) for (const m of await matchesIn(s, dvId)) before.set(m.id, { k: m.kickoffAt.toMillis(), v: m.venueIdx, slots: m.slots });
    const ids = [...before.keys()];
    await db().doc(`competitions/${s.cid}/staff/scorer1`).set({ roles: ['scorer'], matchIds: ids.slice(0, 3) });
    const seeds = await Promise.all(s.dvIds.map(async d => (await dvData(s, d)).schedule.draw.seed));
    const drawSlots = await Promise.all(s.dvIds.map(async d => (await dvData(s, d)).schedule.draw.slots));
    // 三方審 P2-1：補位稽核記下籤位順序
    const fills = await auditsOf(s.cid, 'fillSlots');
    for (const [i, dvId] of s.dvIds.entries()) expect(fills.find(a => a.dvId === dvId)).toMatchObject({ seed: seeds[i], slots: drawSlots[i] });
    // 舊前端會帶 clearSchedule:true：slot 組一律只清隊伍
    expect(await ok(unlock(s, { clearSchedule: true }))).toEqual({ cid: s.cid, locked: false });
    // 解鎖刪掉 draw，稽核留下被丟掉的 seed 與籤位順序
    const unfills = await auditsOf(s.cid, 'unfillSlots');
    for (const [i, dvId] of s.dvIds.entries()) expect(unfills.find(a => a.dvId === dvId)).toMatchObject({ droppedSeed: seeds[i], droppedSlots: drawSlots[i] });
    expect((await compData(s.cid)).rostersLockedAt).toBeNull();
    for (const dvId of s.dvIds) {
      expect(await expectI1(s, dvId)).toBe('pending');
      const dv = await dvData(s, dvId);
      expect(dv.schedule.mode).toBe('slot');
      for (const m of await matchesIn(s, dvId)) {
        const b = before.get(m.id)!;
        expect(m.kickoffAt.toMillis()).toBe(b.k);
        expect(m.venueIdx).toBe(b.v);
        expect(m.slots).toEqual(b.slots);
      }
    }
    expect((await db().doc(`competitions/${s.cid}/staff/scorer1`).get()).get('matchIds')).toEqual(ids.slice(0, 3));
    expect(await auditsOf(s.cid, 'unlockRosters')).toEqual([{ reason: REASON, unfilled: 2, cleared: 0 }]);
    expect(await auditsOf(s.cid, 'unfillSlots')).toHaveLength(2);
    expect(await auditsOf(s.cid, 'clearSchedule')).toEqual([]);

    await ok(lock(s));
    for (const [i, dvId] of s.dvIds.entries()) {
      expect(await expectI1(s, dvId)).toBe('filled');
      expect((await dvData(s, dvId)).schedule.draw.seed).not.toBe(seeds[i]);
    }
  });

  it('S2-A6b 階段 2 重驗：清隊後有人鎖定中產生（又有 draw）→ SCHEDULE_EXISTS、仍鎖定，重按可接續解鎖', async () => {
    const s = await lockedTwo();
    const deps = makeDeps();
    deps.testHooks = { unlockClear: async stage => { if (stage === 'afterDivisions') await ok(gen(s, s.dvIds[0])); } };
    await fails(unlock(s, {}, deps), 'SCHEDULE_EXISTS');
    expect((await compData(s.cid)).rostersLockedAt).not.toBeNull();
    expect(await expectI1(s, s.dvIds[0])).toBe('filled');
    expect(await expectI1(s, s.dvIds[1])).toBe('pending');
    expect(await auditsOf(s.cid, 'unlockRosters')).toEqual([]);
    await ok(unlock(s));
    expect((await compData(s.cid)).rostersLockedAt).toBeNull();
    expect(await Promise.all(s.dvIds.map(d => expectI1(s, d)))).toEqual(['pending', 'pending']);
  });

  it('S2-A8 有結果時解鎖 → RESULTS_EXIST，什麼都沒動', async () => {
    const s = await lockedTwo();
    const ms = await matchesIn(s, s.dvIds[1]);
    await db().doc(`competitions/${s.cid}/matches/${ms[0].id}`).update({ status: 'confirmed' });
    const audits = await auditCount(s.cid);
    await fails(unlock(s), 'RESULTS_EXIST');
    expect((await compData(s.cid)).rostersLockedAt).not.toBeNull();
    expect(await auditCount(s.cid)).toBe(audits);
    expect(await expectI1(s, s.dvIds[0])).toBe('filled');
    expect((await dvData(s, s.dvIds[1])).schedule.draw).toBeDefined();
  });

  it('S2-A9 舊賽程：沒帶旗標 → SCHEDULE_EXISTS；帶旗標照 1L 清空；slot 組同時只清隊伍', async () => {
    const s = await lockedTwo();
    const legacy = s.dvIds[0];
    const slot = s.dvIds[1];
    // 模擬 S2 前產生的舊賽程：沒有 schedule.mode（場次形狀不影響判斷）
    await db().doc(`competitions/${s.cid}/divisions/${legacy}`).update({
      'schedule.mode': FieldValue.delete(), 'schedule.slotCount': FieldValue.delete(), 'schedule.draw': FieldValue.delete()
    });
    const nLegacy = (await matchesIn(s, legacy)).length;
    const audits = await auditCount(s.cid);
    await fails(unlock(s), 'SCHEDULE_EXISTS');
    await fails(unlock(s, { clearSchedule: false }), 'SCHEDULE_EXISTS');
    expect(await auditCount(s.cid)).toBe(audits);
    expect((await compData(s.cid)).rostersLockedAt).not.toBeNull();
    expect(await expectI1(s, slot)).toBe('filled');

    await ok(unlock(s, { clearSchedule: true }));
    expect((await compData(s.cid)).rostersLockedAt).toBeNull();
    expect(await matchesIn(s, legacy)).toEqual([]);
    expect((await dvData(s, legacy)).schedule).toBeUndefined();
    expect(await standing(s, legacy)).toBeUndefined();
    expect(await expectI1(s, slot)).toBe('pending');
    expect(await auditsOf(s.cid, 'clearSchedule')).toEqual([{ dvId: legacy, removed: nLegacy, via: 'unlockRosters' }]);
    expect(await auditsOf(s.cid, 'unlockRosters')).toEqual([{ reason: REASON, unfilled: 1, cleared: nLegacy }]);
  });

  it('沒有任何場次：解鎖與現行相同（稽核只有 reason）', async () => {
    const s = await setupS2([{ max: 2, approve: 2 }]);
    await ok(lock(s));
    await ok(unlock(s));
    expect(await auditsOf(s.cid, 'unlockRosters')).toEqual([{ reason: REASON }]);
  });
});

describe('籤位模型 S2-A10：編輯賽事擋 DIVISION_SCHEDULED（§3.5）', () => {
  beforeEach(async () => { await resetAll(); });

  it('有賽程的組改 maxTeams／playersOnField／刪組 → DIVISION_SCHEDULED；只改名稱可以', async () => {
    const s = await setupS2([{ max: 3, approve: 2 }, { max: 3, approve: 0 }]);
    const [d0, d1] = s.byIdx;
    await ok(gen(s, d0));
    await ok(gen(s, d1));
    const div = (dvId: string, name: string, over: Record<string, unknown> = {}) =>
      ({ dvId, name, playersOnField: 5, maxTeams: 3, rosterMin: 1, rosterMax: 10, ...over });
    const upd = (divisions: unknown[]) => call(handleCpHost, ADMIN, { action: 'update', cid: s.cid, divisions });
    const expectBlocked = async (divisions: unknown[], params: Record<string, unknown>) => {
      const out = await upd(divisions);
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.error).toMatchObject({ reason: 'DIVISION_SCHEDULED', params });
    };
    await expectBlocked([div(d0, '第1組', { maxTeams: 4 }), div(d1, '第2組')], { field: 'divisions.0', dvId: d0 });
    await expectBlocked([div(d0, '第1組'), div(d1, '第2組', { playersOnField: 7 })], { field: 'divisions.1', dvId: d1 });
    // 刪組：第 2 組沒有報隊，以前只看報隊會被刪掉
    await expectBlocked([div(d0, '第1組')], { field: 'divisions', dvId: d1 });
    expect((await dvData(s, d0)).maxTeams).toBe(3);
    await ok(upd([div(d0, '成人組'), div(d1, '第2組')]));
    expect((await dvData(s, d0)).name).toBe('成人組');
    // 清除賽程後就能改
    await ok(call(handleCpHost, ADMIN, { action: 'clearSchedule', cid: s.cid, dvId: d1 }));
    await ok(upd([div(d0, '成人組')]));
  });
});

describe('籤位模型 S2-A12：並發', () => {
  beforeEach(async () => { await resetAll(); });

  it('鎖定階段 B 與 generate 同時跑：交易衝突重試後 I1、I3 成立', async () => {
    const s = await setupS2([{ max: 4, approve: 4 }]);
    const dvId = s.byIdx[0];
    await ok(gen(s, dvId));
    const deps = makeDeps();
    let genP: ReturnType<typeof call> | null = null;
    // 階段 A 已提交（已鎖定）後、補位交易開始前，同時送出鎖定中產生
    deps.testHooks = { lockFill: async () => { genP = gen(s, dvId, { seed: 11 }); } };
    const [lockOut, genOut] = await Promise.all([lock(s, deps), (async () => { while (!genP) await new Promise(r => setTimeout(r, 5)); return genP; })()]);
    expect(lockOut.ok || genOut.ok).toBe(true);
    // 兩者擇一或都成功：最後一定是「已鎖定、這組已補位且一致」
    if (!lockOut.ok) await ok(lock(s));
    expect((await compData(s.cid)).rostersLockedAt).not.toBeNull();
    expect(await expectI1(s, dvId)).toBe('filled');
    await expectI3(s, dvId);
    expect(await matchesIn(s, dvId)).toHaveLength(6);
  });

  it('解鎖階段 1 與鎖定接續同時跑：最終「已解鎖且全待定」或「已鎖定」擇一，每組 I1 成立', async () => {
    const s = await setupS2([{ max: 3, approve: 3 }, { max: 3, approve: 3 }]);
    for (const dvId of s.dvIds) await ok(gen(s, dvId));
    const abort = makeDeps();
    abort.testHooks = { lockFill: async dvId => { if (dvId === s.dvIds[1]) throw pre('TEST_ABORT'); } };
    await fails(lock(s, abort), 'TEST_ABORT');  // 已鎖定、第 1 組已補、第 2 組待定
    const outs = await Promise.all([unlock(s), lock(s)]);
    const comp = await compData(s.cid);
    const states = await Promise.all(s.dvIds.map(d => expectI1(s, d)));
    if (comp.rostersLockedAt == null) {
      expect(states).toEqual(['pending', 'pending']);  // I2：已補位一定已鎖定
      expect(outs[0].ok).toBe(true);
    } else {
      expect(outs[1].ok || !outs[0].ok).toBe(true);
    }
    // 不管哪個結果，重按其中一個都能收斂
    if (comp.rostersLockedAt != null) {
      await ok(lock(s));
      expect(await Promise.all(s.dvIds.map(d => expectI1(s, d)))).toEqual(['filled', 'filled']);
    }
  });
});
