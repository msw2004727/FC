/**
 * cpHost shuffleSlots（賽程管理「隨機抽籤」，站長 12-09；時機 A：本組沒有任何比賽結果就能抽）：
 * 未鎖定重排預貼籤位 preSlots；已鎖定、已補位重抽 draw 並同步場次、摘要、積分榜。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { adminDb } from '../test-rules/_harness.js';
import { handleCpEntry } from '../src/cp/entry.js';
import { handleCpHost } from '../src/cp/host.js';
import { ADMIN, TESTER, TESTER3, call, createInput, fails, meetRosterMin, ok, resetAll, type Who } from './_cp.js';
import { act, later, scheduleInput, taipeiYmd, type Comp } from './_step3.js';

const db = () => adminDb();

interface S { cid: string; dvIds: string[]; days: string[]; approvedOf: Record<string, string[]> }

/** 已發布、未鎖定。divs[i]：max＝報隊上限、approve＝核准隊數。 */
async function setup(divs: Array<{ max: number; approve: number }>): Promise<S> {
  const total = divs.reduce((n, d) => n + d.approve, 0);
  const b = db().batch();
  for (let i = 0; i < total; i++) b.set(db().doc(`cpClubs/club_s${i}`), { repUids: ['tester'], name: `籤隊${i}`, srcUpdatedAt: new Date() });
  await b.commit();
  const created = await ok<{ cid: string; dvIds: string[] }>(call(handleCpHost, ADMIN, createInput({
    name: '【測試】隨機抽籤盃',
    venues: [{ name: 'A 場', address: '台北市' }, { name: 'B 場', address: '台北市' }],
    divisions: divs.map((d, k) => ({ name: `第${k + 1}組`, playersOnField: 5, maxTeams: d.max, rosterMin: 1, rosterMax: 10 }))
  })));
  const { cid } = created;
  await ok(call(handleCpHost, ADMIN, { action: 'publish', cid }));
  const approvedOf: Record<string, string[]> = {};
  let club = 0;
  for (let k = 0; k < divs.length; k++) {
    const dvId = created.dvIds[k];
    approvedOf[dvId] = [];
    for (let j = 0; j < divs[k].approve; j++) {
      const r = await ok<{ enId: string }>(call(handleCpEntry, TESTER, { action: 'registerEntry', cid, dvId, teamId: `club_s${club++}` }));
      await ok(call(handleCpEntry, ADMIN, { action: 'reviewEntry', cid, enId: r.enId, decision: 'approve' }));
      approvedOf[dvId].push(r.enId);
    }
  }
  const comp = (await db().doc(`competitions/${cid}`).get()).data()!;
  const days = [taipeiYmd(comp.firstMatchAt.toMillis()), taipeiYmd(comp.lastMatchAt.toMillis())].filter((d, i, a) => a.indexOf(d) === i);
  return { cid, dvIds: [...created.dvIds], days, approvedOf };
}

const asComp = (s: S, dvId: string): Comp => ({ cid: s.cid, dvId, enIdOf: {}, nameOf: {}, days: s.days });
const gen = (s: S, dvId: string) => call(handleCpHost, ADMIN, scheduleInput(asComp(s, dvId), {}));
// 名單人數下限不是這裡的主題：鎖定前把已核准報隊的人數補到下限（_cp.ts meetRosterMin）
const lock = async (s: S) => { await meetRosterMin(s.cid); return call(handleCpEntry, ADMIN, { action: 'lockRosters', cid: s.cid }); };
const shuffleAt = (phase: 'pre' | 'drawn') => (s: S, dvId: string, ver: number, who: Who = ADMIN, deps?: Parameters<typeof call>[3]) =>
  call(handleCpHost, who, { action: 'shuffleSlots', cid: s.cid, dvId, phase, ver }, deps);
const shufflePre = shuffleAt('pre');
const shuffleDrawn = shuffleAt('drawn');

const dvData = async (s: S, dvId: string) => (await db().doc(`competitions/${s.cid}/divisions/${dvId}`).get()).data()!;
const standing = async (s: S, dvId: string) => (await db().doc(`competitions/${s.cid}/standings/${dvId}__group__A`).get()).data();
async function matchesIn(s: S, dvId: string) {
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

/** 已補位組：場次隊伍＝draw.slots[籤位-1]，摘要一致，groups＝draw.slots。 */
async function expectFilledConsistent(s: S, dvId: string) {
  const dv = await dvData(s, dvId);
  const slots = dv.schedule.draw.slots as string[];
  const sum = await summaryMap(s.cid);
  for (const m of await matchesIn(s, dvId)) {
    const [a, b] = m.slots as number[];
    expect(m.home).toMatchObject({ teamId: slots[a - 1], slot: a });
    expect(m.away).toMatchObject({ teamId: slots[b - 1], slot: b });
    expect(m.teamIds).toEqual([slots[a - 1], slots[b - 1]]);
    expect(sum[m.id].h).toMatchObject({ id: slots[a - 1], n: m.home.name, sl: a });
    expect(sum[m.id].a).toMatchObject({ id: slots[b - 1], n: m.away.name, sl: b });
  }
  expect(dv.schedule.groups).toEqual([{ groupId: 'A', teamIds: slots }]);
}

async function lockedFilled(max = 4): Promise<{ s: S; dvId: string }> {
  const s = await setup([{ max, approve: max }]);
  const dvId = s.dvIds[0];
  await ok(gen(s, dvId));
  await ok(lock(s));
  return { s, dvId };
}

type PreOut = { dvId: string; phase: 'pre'; preSlots: Record<string, string>; ver: number };
type DrawnOut = { dvId: string; phase: 'drawn'; slots: string[]; ver: number };

/** 並行案例跑 10 輪（記憶「連跑才算數」），每輪重建賽事。 */
const PARALLEL_TIMEOUT = 180_000;

describe('shuffleSlots：鎖定前（預貼籤位）', () => {
  beforeEach(async () => { await resetAll(); });

  it('P1 核准 3／籤位 4：3 隊各拿一個不重複籤位、一格留空；preSlotsVer+1；稽核記 seed；場次不動', async () => {
    const s = await setup([{ max: 4, approve: 3 }]);
    const dvId = s.dvIds[0];
    await ok(gen(s, dvId));
    const ms0 = await matchesIn(s, dvId);
    const out = await ok<PreOut>(shufflePre(s, dvId, 0));
    expect(out.phase).toBe('pre');
    expect(out.ver).toBe(1);
    const keys = Object.keys(out.preSlots).map(Number);
    expect(keys).toHaveLength(3);
    expect(keys.every(k => k >= 1 && k <= 4)).toBe(true);
    expect(Object.values(out.preSlots).sort()).toEqual([...s.approvedOf[dvId]].sort());
    const dv = await dvData(s, dvId);
    expect(dv.preSlots).toEqual(out.preSlots);
    expect(dv.preSlotsVer).toBe(1);
    const audits = await auditsOf(s.cid, 'shuffleSlots');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ dvId, phase: 'pre', preSlots: out.preSlots });
    expect(typeof audits[0].seed).toBe('number');
    const ms1 = await matchesIn(s, dvId);
    expect(ms1.map(m => [m.id, m.rev, m.home, m.away])).toEqual(ms0.map(m => [m.id, m.rev, m.home, m.away]));
  });

  it('P2 蓋掉既有手動預貼、接 assignSlot 的版本；沒排賽程也能抽；再抽一次 ver 再 +1', async () => {
    const s = await setup([{ max: 4, approve: 4 }]);
    const dvId = s.dvIds[0];
    const [A] = s.approvedOf[dvId];
    await ok(call(handleCpEntry, ADMIN, { action: 'assignSlot', cid: s.cid, dvId, enId: A, slot: 2, ver: 0 }));
    const out = await ok<PreOut>(shufflePre(s, dvId, 1));
    expect(out.ver).toBe(2);
    expect(Object.keys(out.preSlots).sort()).toEqual(['1', '2', '3', '4']);
    const again = await ok<PreOut>(shufflePre(s, dvId, 2));
    expect(again.ver).toBe(3);
  });

  it('P3 抽完鎖定：draw 照抽到的籤位排入（全部都是預貼）', async () => {
    const s = await setup([{ max: 4, approve: 4 }]);
    const dvId = s.dvIds[0];
    await ok(gen(s, dvId));
    const out = await ok<PreOut>(shufflePre(s, dvId, 0));
    await ok(lock(s));
    const dv = await dvData(s, dvId);
    expect(dv.schedule.draw.slots).toEqual([1, 2, 3, 4].map(k => out.preSlots[String(k)]));
    expect(dv.schedule.draw.fixed).toEqual([1, 2, 3, 4]);
    await expectFilledConsistent(s, dvId);
  });

  it('P4 版本不符 → PRESLOT_CHANGED {ver}，什麼都沒動；首場已開始 → COMPETITION_STARTED；非主辦 → permission-denied', async () => {
    const s = await setup([{ max: 4, approve: 2 }]);
    const dvId = s.dvIds[0];
    const audits = await auditCount(s.cid);
    const r = await shufflePre(s, dvId, 5);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatchObject({ reason: 'PRESLOT_CHANGED', params: { ver: 0 } });
    expect((await dvData(s, dvId)).preSlotsVer ?? 0).toBe(0);
    expect(await auditCount(s.cid)).toBe(audits);
    await fails(shufflePre(s, dvId, 0, ADMIN, later()), 'COMPETITION_STARTED');
    const denied = await shufflePre(s, dvId, 0, TESTER3);
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error.code).toBe('permission-denied');
  });

  it('P5 參數：多欄位、ver 非整數或負數 → invalid-argument；舊賽程（沒有 mode）→ SLOT_MODE_REQUIRED', async () => {
    const s = await setup([{ max: 4, approve: 4 }]);
    const dvId = s.dvIds[0];
    for (const bad of [{ phase: 'pre', ver: 1.5 }, { phase: 'pre', ver: -1 }, { phase: 'pre', ver: '0' }, { phase: 'pre', ver: 0, extra: 1 }, { ver: 0 }, { phase: 'x', ver: 0 }]) {
      const r = await call(handleCpHost, ADMIN, { action: 'shuffleSlots', cid: s.cid, dvId, ...bad });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('invalid-argument');
    }
    await ok(gen(s, dvId));
    const sched = (await dvData(s, dvId)).schedule;
    const { mode: _m, ...legacy } = sched;
    await db().doc(`competitions/${s.cid}/divisions/${dvId}`).update({ schedule: legacy });
    await fails(shufflePre(s, dvId, 0), 'SLOT_MODE_REQUIRED');
  });

  it('P6 並行（10 輪）：兩個主辦同時抽同一版本，只有一個成功，另一個 PRESLOT_CHANGED；結果是完整的一份', async () => {
    for (let round = 0; round < 10; round++) {
      await resetAll();
      const s = await setup([{ max: 4, approve: 4 }]);
      const dvId = s.dvIds[0];
      const [x, y] = await Promise.all([shufflePre(s, dvId, 0), shufflePre(s, dvId, 0)]);
      const oks = [x, y].filter(r => r.ok);
      expect(oks).toHaveLength(1);
      const bad = [x, y].find(r => !r.ok)!;
      if (!bad.ok) expect(bad.error).toMatchObject({ reason: 'PRESLOT_CHANGED' });
      const dv = await dvData(s, dvId);
      expect(dv.preSlotsVer).toBe(1);
      expect(Object.values(dv.preSlots).sort()).toEqual([...s.approvedOf[dvId]].sort());
    }
  }, PARALLEL_TIMEOUT);
});

describe('shuffleSlots：鎖定後（已補位）', () => {
  beforeEach(async () => { await resetAll(); });

  it('D1 重抽：draw 換新 seed、by shuffle、version+1；每場 rev+1、時間場地不動；摘要、groups、零分積分榜、稽核同步', async () => {
    const { s, dvId } = await lockedFilled();
    const dv0 = await dvData(s, dvId);
    const v0 = dv0.schedule.version as number;
    const ms0 = await matchesIn(s, dvId);
    const st0 = await standing(s, dvId);
    const out = await ok<DrawnOut>(shuffleDrawn(s, dvId, v0));
    expect(out.phase).toBe('drawn');
    expect(out.ver).toBe(v0 + 1);
    expect([...out.slots].sort()).toEqual([...s.approvedOf[dvId]].sort());
    const dv1 = await dvData(s, dvId);
    expect(dv1.schedule.draw.slots).toEqual(out.slots);
    expect(dv1.schedule.draw.by).toBe('shuffle');
    expect(dv1.schedule.version).toBe(v0 + 1);
    await expectFilledConsistent(s, dvId);
    const ms1 = await matchesIn(s, dvId);
    for (const m1 of ms1) {
      const m0 = ms0.find(x => x.id === m1.id)!;
      expect(m1.slots).toEqual(m0.slots);
      expect(m1.kickoffAt.toMillis()).toBe(m0.kickoffAt.toMillis());
      expect(m1.venueIdx).toBe(m0.venueIdx);
      expect(m1.rev).toBe(m0.rev + 1);
    }
    const st1 = await standing(s, dvId);
    expect(st1!.version).toBeGreaterThan(st0!.version);
    expect(st1!.computedBy).toBe('cpHost:shuffleSlots');
    expect(st1!.rows.every((r: { points: number; played: number }) => r.points === 0 && r.played === 0)).toBe(true);
    const audits = await auditsOf(s.cid, 'shuffleSlots');
    expect(audits).toEqual([{ dvId, phase: 'drawn', seed: dv1.schedule.draw.seed, slots: out.slots }]);
  });

  it('D2 連抽 10 次會出現不同順序（真的有洗牌），每次都一致', async () => {
    const { s, dvId } = await lockedFilled();
    let v = (await dvData(s, dvId)).schedule.version as number;
    const seen = new Set<string>();
    for (let i = 0; i < 10; i++) {
      const out = await ok<DrawnOut>(shuffleDrawn(s, dvId, v));
      v = out.ver;
      seen.add(out.slots.join(','));
    }
    expect(seen.size).toBeGreaterThan(1);
    await expectFilledConsistent(s, dvId);
  });

  it('D3 本組有一場結果 → RESULTS_EXIST，什麼都沒動', async () => {
    const { s, dvId } = await lockedFilled();
    const ms = await matchesIn(s, dvId);
    await act(asComp(s, dvId), ADMIN, { action: 'recordResult', mtId: ms[0].id, expectedRev: ms[0].rev, score: { home: 1, away: 0 }, confirm: true });
    const dv0 = await dvData(s, dvId);
    const audits = await auditCount(s.cid);
    await fails(shuffleDrawn(s, dvId, dv0.schedule.version), 'RESULTS_EXIST');
    expect((await dvData(s, dvId)).schedule).toEqual(dv0.schedule);
    expect(await auditCount(s.cid)).toBe(audits);
  });

  it('D4 版本不符 → SCHEDULE_CHANGED；鎖定但沒排賽程（沒補位）→ SLOTS_NOT_FILLED', async () => {
    const s = await setup([{ max: 4, approve: 4 }, { max: 2, approve: 2 }]);
    const [dvId, dv2] = s.dvIds;
    await ok(gen(s, dvId));
    await ok(lock(s));
    const v = (await dvData(s, dvId)).schedule.version as number;
    const r = await shuffleDrawn(s, dvId, v + 3);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatchObject({ reason: 'SCHEDULE_CHANGED', params: { version: v } });
    await fails(shuffleDrawn(s, dv2, 0), 'SLOTS_NOT_FILLED');
  });

  it('D7 時機 A：鎖定後、首場已開賽但本組還沒有結果 → 可以抽', async () => {
    const { s, dvId } = await lockedFilled();
    const v = (await dvData(s, dvId)).schedule.version as number;
    const out = await ok<DrawnOut>(shuffleDrawn(s, dvId, v, ADMIN, later()));
    expect(out.ver).toBe(v + 1);
    await expectFilledConsistent(s, dvId);
  });

  it('D8 階段不符（Opus 審 P2-1）：鎖定後送 pre → ROSTERS_LOCKED；鎖定前送 drawn → ROSTERS_NOT_LOCKED；版號剛好相等也不會抽到另一階段', async () => {
    const s = await setup([{ max: 4, approve: 4 }]);
    const dvId = s.dvIds[0];
    await ok(gen(s, dvId));
    const [A] = s.approvedOf[dvId];
    await ok(call(handleCpEntry, ADMIN, { action: 'assignSlot', cid: s.cid, dvId, enId: A, slot: 1, ver: 0 }));
    const dv0 = await dvData(s, dvId);
    await fails(shuffleDrawn(s, dvId, dv0.schedule.version ?? 0), 'ROSTERS_NOT_LOCKED');
    await ok(lock(s));
    const dv1 = await dvData(s, dvId);
    const audits = await auditCount(s.cid);
    // 過期的鎖定前頁面：preSlotsVer＝1，與 schedule.version 相同也要擋
    await fails(shufflePre(s, dvId, dv1.preSlotsVer), 'ROSTERS_LOCKED');
    expect((await dvData(s, dvId)).schedule).toEqual(dv1.schedule);
    expect(await auditCount(s.cid)).toBe(audits);
  });

  it('D5 重抽後再產生賽程：沿用新 draw（不再洗回舊順序）', async () => {
    const { s, dvId } = await lockedFilled();
    const v = (await dvData(s, dvId)).schedule.version as number;
    const out = await ok<DrawnOut>(shuffleDrawn(s, dvId, v));
    await ok(gen(s, dvId));
    const dv = await dvData(s, dvId);
    expect(dv.schedule.draw.slots).toEqual(out.slots);
    expect(dv.schedule.draw.by).toBe('shuffle');
    await expectFilledConsistent(s, dvId);
  });

  it('D6 並行（10 輪）：重抽與對調同時送同一版本，只有一個成功；資料一致', async () => {
    for (let round = 0; round < 10; round++) {
      await resetAll();
      const { s, dvId } = await lockedFilled();
      const v = (await dvData(s, dvId)).schedule.version as number;
      const [x, y] = await Promise.all([
        shuffleDrawn(s, dvId, v),
        call(handleCpHost, ADMIN, { action: 'swapSlots', cid: s.cid, dvId, slotA: 1, slotB: 2, version: v })
      ]);
      expect([x, y].filter(r => r.ok)).toHaveLength(1);
      const bad = [x, y].find(r => !r.ok)!;
      if (!bad.ok) expect(bad.error).toMatchObject({ reason: 'SCHEDULE_CHANGED' });
      expect((await dvData(s, dvId)).schedule.version).toBe(v + 1);
      await expectFilledConsistent(s, dvId);
    }
  }, PARALLEL_TIMEOUT);
});
