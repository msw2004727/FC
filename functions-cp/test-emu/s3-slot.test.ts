/**
 * 籤位模型 S3（設計書 sched-slot §2.5、§2.8、§8.1 S3 列；排賽程 1b 併入 generateSchedule）：
 * cpHost swapSlots（手動對調籤位）、cpHost resizeDivision（改隊數）、generateSchedule 午休／perDay／逐場清單 rows。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { adminDb } from '../test-rules/_harness.js';
import { handleCpEntry } from '../src/cp/entry.js';
import { handleCpHost } from '../src/cp/host.js';
import { ADMIN, TESTER, TESTER3, call, createInput, fails, meetRosterMin, ok, resetAll, type Who } from './_cp.js';
import { act, later, scheduleInput, taipeiYmd, type Comp } from './_step3.js';

const db = () => adminDb();

interface S3 { cid: string; dvIds: string[]; days: string[]; approvedOf: Record<string, string[]> }

/** 已發布、未鎖定。divs[i]：max＝報隊上限、approve＝核准隊數。 */
async function setup(divs: Array<{ max: number; approve: number }>, venues = 2): Promise<S3> {
  const total = divs.reduce((n, d) => n + d.approve, 0);
  const b = db().batch();
  for (let i = 0; i < total; i++) b.set(db().doc(`cpClubs/club_s${i}`), { repUids: ['tester'], name: `籤隊${i}`, srcUpdatedAt: new Date() });
  await b.commit();
  const created = await ok<{ cid: string; dvIds: string[] }>(call(handleCpHost, ADMIN, createInput({
    name: '【測試】籤位 S3 盃',
    venues: Array.from({ length: venues }, (_, i) => ({ name: `${'ABC'[i]} 場`, address: '台北市' })),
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

const asComp = (s: S3, dvId: string): Comp => ({ cid: s.cid, dvId, enIdOf: {}, nameOf: {}, days: s.days });
const gen = (s: S3, dvId: string, over: Record<string, unknown> = {}, who: Who = ADMIN) =>
  call(handleCpHost, who, scheduleInput(asComp(s, dvId), over));
// 名單人數下限不是這裡的主題：鎖定前把已核准報隊的人數補到下限（_cp.ts meetRosterMin）
const lock = async (s: S3) => { await meetRosterMin(s.cid); return call(handleCpEntry, ADMIN, { action: 'lockRosters', cid: s.cid }); };
const swap = (s: S3, dvId: string, slotA: number, slotB: number, version: number, who: Who = ADMIN, deps = later()) =>
  call(handleCpHost, who, { action: 'swapSlots', cid: s.cid, dvId, slotA, slotB, version }, deps);
const resize = (s: S3, dvId: string, maxTeams: number, over: Record<string, unknown> = {}) =>
  call(handleCpHost, ADMIN, { action: 'resizeDivision', cid: s.cid, dvId, maxTeams, ...over });

const compData = async (cid: string) => (await db().doc(`competitions/${cid}`).get()).data()!;
const dvData = async (s: S3, dvId: string) => (await db().doc(`competitions/${s.cid}/divisions/${dvId}`).get()).data()!;
const standing = async (s: S3, dvId: string) => (await db().doc(`competitions/${s.cid}/standings/${dvId}__group__A`).get()).data();
async function matchesIn(s: S3, dvId: string) {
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
async function expectFilledConsistent(s: S3, dvId: string) {
  const dv = await dvData(s, dvId);
  const slots = dv.schedule.draw.slots as string[];
  const sum = await summaryMap(s.cid);
  for (const m of await matchesIn(s, dvId)) {
    const [a, b] = m.slots as number[];
    expect(m.home.slot).toBe(a);
    expect(m.away.slot).toBe(b);
    expect(m.home.teamId).toBe(slots[a - 1]);
    expect(m.away.teamId).toBe(slots[b - 1]);
    expect(m.teamIds).toEqual([slots[a - 1], slots[b - 1]]);
    expect(sum[m.id].h).toMatchObject({ id: slots[a - 1], n: m.home.name, sl: a });
    expect(sum[m.id].a).toMatchObject({ id: slots[b - 1], n: m.away.name, sl: b });
  }
  expect(dv.schedule.groups).toEqual([{ groupId: 'A', teamIds: slots }]);
}

/** 已鎖定、已補位的單組（4 隊）。 */
async function lockedFilled(): Promise<{ s: S3; dvId: string }> {
  const s = await setup([{ max: 4, approve: 4 }]);
  const dvId = s.dvIds[0];
  await ok(gen(s, dvId));
  await ok(lock(s));
  return { s, dvId };
}

describe('籤位模型 S3：swapSlots', () => {
  beforeEach(async () => { await resetAll(); });

  it('S3-W1 對調籤位：a 對 b 那場主客隊伍互換（籤位與主客位置不變）、其他場換該側、時間場地不動；draw／groups／version／積分榜／摘要／稽核都同步', async () => {
    const { s, dvId } = await lockedFilled();
    const dv0 = await dvData(s, dvId);
    const slots0 = dv0.schedule.draw.slots as string[];
    const v0 = dv0.schedule.version as number;
    const ms0 = await matchesIn(s, dvId);
    const st0 = await standing(s, dvId);
    const out = await ok(swap(s, dvId, 1, 3, v0));
    expect(out).toEqual({ dvId, version: v0 + 1 });

    const dv1 = await dvData(s, dvId);
    expect(dv1.schedule.draw.slots).toEqual([slots0[2], slots0[1], slots0[0], slots0[3]]);
    expect(dv1.schedule.draw.seed).toBe(dv0.schedule.draw.seed);
    expect(dv1.schedule.version).toBe(v0 + 1);
    await expectFilledConsistent(s, dvId);

    const ms1 = await matchesIn(s, dvId);
    for (const m1 of ms1) {
      const m0 = ms0.find(x => x.id === m1.id)!;
      expect(m1.slots).toEqual(m0.slots);
      expect(m1.kickoffAt.toMillis()).toBe(m0.kickoffAt.toMillis());
      expect(m1.venueIdx).toBe(m0.venueIdx);
      expect(m1.venueName).toBe(m0.venueName);
      const touched = m0.slots.includes(1) || m0.slots.includes(3);
      expect(m1.rev).toBe(m0.rev + (touched ? 1 : 0));
      const [a, b] = m0.slots as number[];
      if ((a === 1 && b === 3) || (a === 3 && b === 1)) {
        // a 對 b 那一場：主客隊伍互換
        expect(m1.home).toEqual({ ...m0.away, slot: a });
        expect(m1.away).toEqual({ ...m0.home, slot: b });
      }
      if (!touched) {
        expect(m1.home).toEqual(m0.home);
        expect(m1.away).toEqual(m0.away);
      }
    }
    // 積分榜：同一份文件、版本往上、成員＝新 draw，computedBy swapSlots，全 0 分
    const st1 = await standing(s, dvId);
    expect(st1).toBeDefined();
    expect(st1!.version).toBeGreaterThan(st0!.version);
    expect(st1!.computedBy).toBe('cpHost:swapSlots');
    expect(st1!.rows.map((r: { teamId: string }) => r.teamId).sort()).toEqual([...slots0].sort());
    expect(st1!.rows.every((r: { points: number; played: number }) => r.points === 0 && r.played === 0)).toBe(true);
    expect(await auditsOf(s.cid, 'swapSlots')).toEqual([{ dvId, a: 1, b: 3 }]);
    // 再對調回來：版本再 +1，draw 回到原樣
    await ok(swap(s, dvId, 3, 1, v0 + 1));
    expect((await dvData(s, dvId)).schedule.draw.slots).toEqual(slots0);
    await expectFilledConsistent(s, dvId);
  });

  it('S3-W1b 對調籤位重算積分榜：兩群同分裁定都留著，其他筆不留裁定者', async () => {
    const { s, dvId } = await lockedFilled();
    const dv = await dvData(s, dvId);
    const [a, b, c, d] = dv.schedule.draw.slots as string[];
    const ruling = (order: string[], by: string | null) => ({ enabled: true, by, at: 1, reason: '裁定', method: 'host', order, decidedAt: 1 });
    await db().doc(`competitions/${s.cid}/standings/${dvId}__group__A`).update({
      manualOverride: ruling([a, b], 'hash'), moreOverrides: [ruling([c, d], null)]
    });
    await ok(swap(s, dvId, 1, 3, dv.schedule.version));
    const st = await standing(s, dvId);
    expect(st!.manualOverride).toMatchObject({ order: [a, b], by: 'hash' });
    expect(st!.moreOverrides).toEqual([ruling([c, d], null)]);
  });

  it('S3-W2 version 不一致 → SCHEDULE_CHANGED，什麼都沒動', async () => {
    const { s, dvId } = await lockedFilled();
    const dv0 = await dvData(s, dvId);
    const audits = await auditCount(s.cid);
    const out = await swap(s, dvId, 1, 2, dv0.schedule.version + 1);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error).toMatchObject({ reason: 'SCHEDULE_CHANGED', params: { version: dv0.schedule.version } });
    expect((await dvData(s, dvId)).schedule).toEqual(dv0.schedule);
    expect(await auditCount(s.cid)).toBe(audits);
  });

  it('S3-W3 牽涉籤位的場次已有結果 → SLOT_HAS_RESULT {mtId}；不牽涉的籤位可對調，積分榜照已有結果重算', async () => {
    const { s, dvId } = await lockedFilled();
    const ms = await matchesIn(s, dvId);
    const m12 = ms.find(m => m.slots.includes(1) && m.slots.includes(2))!;
    await act(asComp(s, dvId), ADMIN, { action: 'recordResult', mtId: m12.id, expectedRev: m12.rev, score: { home: 2, away: 0 }, confirm: true });
    const winner = m12.home.teamId as string;
    const v = (await dvData(s, dvId)).schedule.version as number;
    const blocked = await swap(s, dvId, 2, 4, v);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error).toMatchObject({ reason: 'SLOT_HAS_RESULT', params: { mtId: m12.id } });
    const before = await dvData(s, dvId);
    // 籤位 3、4 的場次都沒結果 → 可以對調
    await ok(swap(s, dvId, 3, 4, v));
    const after = await dvData(s, dvId);
    expect(after.schedule.draw.slots).toEqual([before.schedule.draw.slots[0], before.schedule.draw.slots[1], before.schedule.draw.slots[3], before.schedule.draw.slots[2]]);
    await expectFilledConsistent(s, dvId);
    const st = await standing(s, dvId);
    const row = (id: string) => st!.rows.find((r: { teamId: string }) => r.teamId === id);
    expect(row(winner)).toMatchObject({ points: 3, played: 1, win: 1 });
    expect(st!.rows.filter((r: { played: number }) => r.played === 1)).toHaveLength(2);
    expect(st!.rows[0].teamId).toBe(winner);
  });

  it('S3-W4 名單未鎖定 → ROSTERS_NOT_LOCKED；沒排賽程、舊賽程（沒有 mode） → SLOTS_NOT_FILLED', async () => {
    const s = await setup([{ max: 4, approve: 4 }, { max: 2, approve: 2 }]);
    const [dvId, dv2] = s.dvIds;
    await ok(gen(s, dvId));
    await fails(swap(s, dvId, 1, 2, 1), 'ROSTERS_NOT_LOCKED');
    await ok(lock(s));
    // 第 2 組沒排賽程
    await fails(swap(s, dv2, 1, 2, 0), 'SLOTS_NOT_FILLED');
    // 舊賽程：拿掉 mode（模擬 S2 前產生的賽程）
    const sched = (await dvData(s, dvId)).schedule;
    const { mode: _m, ...legacy } = sched;
    await db().doc(`competitions/${s.cid}/divisions/${dvId}`).update({ schedule: legacy });
    await fails(swap(s, dvId, 1, 2, sched.version), 'SLOTS_NOT_FILLED');
  });

  it('S3-W6 資料毀損（三方審 B1）：某場沒有合法籤位、或對方籤位沒有隊伍 → SLOTS_NOT_FILLED（不是 internal），什麼都沒動', async () => {
    const { s, dvId } = await lockedFilled();
    const v0 = (await dvData(s, dvId)).schedule.version as number;
    const ms0 = await matchesIn(s, dvId);
    const ref = (m: any) => db().doc(`competitions/${s.cid}/matches/${m.id ?? m.mtId}`);
    // ① 不牽涉 a、b 的場次籤位壞掉
    const other = ms0.find((m: any) => !m.slots.includes(1) && !m.slots.includes(2))!;
    await ref(other).update({ slots: ['x', 'y'] });
    await fails(swap(s, dvId, 1, 2, v0), 'SLOTS_NOT_FILLED');
    await ref(other).update({ slots: other.slots });
    // ② 籤位 3 在所有場次的隊伍都被清掉（毀損）；對調 1、2 會改寫含籤位 1 的「1 對 3」那場
    for (const m of ms0.filter((x: any) => x.slots.includes(3))) {
      await ref(m).update({ [m.slots[0] === 3 ? 'home.teamId' : 'away.teamId']: null });
    }
    await fails(swap(s, dvId, 1, 2, v0), 'SLOTS_NOT_FILLED');
    expect((await dvData(s, dvId)).schedule.version).toBe(v0);
  });

  it('S3-W5 參數：同籤位、超出籤位數、非整數 → FIELD_RANGE；非主辦 → permission-denied', async () => {
    const { s, dvId } = await lockedFilled();
    const v = (await dvData(s, dvId)).schedule.version as number;
    await fails(swap(s, dvId, 2, 2, v), 'FIELD_RANGE', 'invalid-argument');
    await fails(swap(s, dvId, 1, 5, v), 'FIELD_RANGE', 'invalid-argument');
    await fails(swap(s, dvId, 0, 1, v), 'FIELD_RANGE', 'invalid-argument');
    await fails(swap(s, dvId, 1.5, 2, v), 'FIELD_RANGE', 'invalid-argument');
    const out = await swap(s, dvId, 1, 2, v, TESTER3);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error.code).toBe('permission-denied');
    expect((await dvData(s, dvId)).schedule.version).toBe(v);
  });
});

describe('籤位模型 S3：resizeDivision', () => {
  beforeEach(async () => { await resetAll(); });

  it('S3-R1 名單已鎖定 → ROSTERS_LOCKED', async () => {
    const { s, dvId } = await lockedFilled();
    await fails(resize(s, dvId, 6, { clearSchedule: true }), 'ROSTERS_LOCKED');
    expect((await dvData(s, dvId)).maxTeams).toBe(4);
  });

  it('S3-R2 有賽程沒帶旗標 → SCHEDULE_EXISTS {dvId, matches}，什麼都沒動', async () => {
    const s = await setup([{ max: 4, approve: 2 }]);
    const dvId = s.dvIds[0];
    await ok(gen(s, dvId));
    const before = await compData(s.cid);
    const audits = await auditCount(s.cid);
    const out = await resize(s, dvId, 6);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error).toMatchObject({ reason: 'SCHEDULE_EXISTS', params: { dvId, matches: 6 } });
    expect((await dvData(s, dvId)).maxTeams).toBe(4);
    expect(await matchesIn(s, dvId)).toHaveLength(6);
    expect((await compData(s.cid)).stateVersion).toBe(before.stateVersion);
    expect(await auditCount(s.cid)).toBe(audits);
    // clearSchedule:false 也一樣
    await fails(resize(s, dvId, 6, { clearSchedule: false }), 'SCHEDULE_EXISTS');
  });

  it('S3-R3 帶 clearSchedule:true：同交易清空這組賽程（場次、摘要、schedule）再改 maxTeams；stateVersion+1；稽核兩筆', async () => {
    const s = await setup([{ max: 4, approve: 2 }, { max: 2, approve: 0 }]);
    const [dvId, other] = s.dvIds;
    await ok(gen(s, dvId));
    await ok(gen(s, other));
    const before = await compData(s.cid);
    const out = await ok(resize(s, dvId, 6, { clearSchedule: true }));
    expect(out).toEqual({ dvId, maxTeams: 6, cleared: 6 });
    const dv = await dvData(s, dvId);
    expect(dv.maxTeams).toBe(6);
    expect(dv.schedule).toBeUndefined();
    expect(await matchesIn(s, dvId)).toHaveLength(0);
    const sum = await summaryMap(s.cid);
    expect(Object.values(sum).filter((e: any) => e.dv === dvId)).toHaveLength(0);
    // 另一組不受影響
    expect(await matchesIn(s, other)).toHaveLength(1);
    expect((await compData(s.cid)).stateVersion).toBe(before.stateVersion + 1);
    expect(await auditsOf(s.cid, 'resizeDivision')).toEqual([{ dvId, from: 4, to: 6, cleared: 6 }]);
    expect(await auditsOf(s.cid, 'clearSchedule')).toEqual([{ dvId, removed: 6, via: 'resizeDivision' }]);
    // 改完可以重新產生（N＝6，15 場）
    expect(await ok(gen(s, dvId))).toMatchObject({ matchCount: 15, teamCount: 6 });
  });

  it('S3-R4 沒有賽程：直接改；cleared 0、稽核 cleared:0（三方審 B2：寫場數）；帶旗標也只是改值', async () => {
    const s = await setup([{ max: 4, approve: 2 }]);
    const dvId = s.dvIds[0];
    expect(await ok(resize(s, dvId, 3))).toEqual({ dvId, maxTeams: 3, cleared: 0 });
    expect(await ok(resize(s, dvId, 8, { clearSchedule: true }))).toEqual({ dvId, maxTeams: 8, cleared: 0 });
    expect((await dvData(s, dvId)).maxTeams).toBe(8);
    expect(await auditsOf(s.cid, 'resizeDivision')).toEqual(expect.arrayContaining([
      { dvId, from: 4, to: 3, cleared: 0 }, { dvId, from: 3, to: 8, cleared: 0 }
    ]));
  });

  it('S3-R5 低於核准數 → DIVISION_BELOW_APPROVED；超出 2～64 或型別錯 → invalid-argument', async () => {
    const s = await setup([{ max: 4, approve: 3 }]);
    const dvId = s.dvIds[0];
    await fails(resize(s, dvId, 2), 'DIVISION_BELOW_APPROVED', 'failed-precondition');
    expect(await ok(resize(s, dvId, 3))).toMatchObject({ maxTeams: 3 });
    await fails(resize(s, dvId, 1), 'FIELD_RANGE', 'invalid-argument');
    await fails(resize(s, dvId, 65), 'FIELD_RANGE', 'invalid-argument');
    await fails(resize(s, dvId, 4, { clearSchedule: 'yes' }), 'FIELD_TYPE', 'invalid-argument');
    expect(await ok(resize(s, dvId, 64))).toMatchObject({ maxTeams: 64 });
  });

  it('S3-R6 帶旗標但這組有場次已有結果 → RESULTS_EXIST，maxTeams 與賽程都沒動', async () => {
    const s = await setup([{ max: 4, approve: 2 }]);
    const dvId = s.dvIds[0];
    await ok(gen(s, dvId));
    const ms = await matchesIn(s, dvId);
    await db().doc(`competitions/${s.cid}/matches/${ms[0].id}`).update({ status: 'live' });
    await fails(resize(s, dvId, 6, { clearSchedule: true }), 'RESULTS_EXIST');
    expect((await dvData(s, dvId)).maxTeams).toBe(4);
    expect(await matchesIn(s, dvId)).toHaveLength(6);
  });
});

describe('籤位模型 S3：generateSchedule 午休、perDay、逐場清單', () => {
  beforeEach(async () => { await resetAll(); });

  // 6 籤位 15 場、單一場地、10:00 起每場 30＋10 分：上午排得到午休，午休才有作用
  const tight = (over: Record<string, unknown> = {}) => ({ venueIdx: [0], matchMinutes: 30, bufferMinutes: 10, seed: 4242, ...over });
  const withDays = (s: S3, start = '10:00', end = '20:00') => ({ days: s.days.map(date => ({ date, start, end })) });

  it('S3-G1 同 seed 對照：沒給午休與「午休不在時段內」結果相同；給午休後沒有場次的比賽時間落在午休內（午休前後不留間隔，站長 12-08），perDay 有 am／pm', async () => {
    const s = await setup([{ max: 6, approve: 0 }], 1);
    const dvId = s.dvIds[0];
    const none = await ok<any>(gen(s, dvId, tight({ ...withDays(s), dryRun: true })));
    const outside = await ok<any>(gen(s, dvId, tight({ ...withDays(s), dryRun: true, breakStart: '06:00', breakEnd: '07:00' })));
    const lunch = await ok<any>(gen(s, dvId, tight({ ...withDays(s), dryRun: true, breakStart: '12:00', breakEnd: '13:00' })));
    expect(outside.rows).toEqual(none.rows);
    expect(none.matchCount).toBe(15);
    expect(lunch.matchCount).toBe(15);
    expect(lunch.rows).not.toEqual(none.rows);
    const span = 30 * 60_000;
    for (const r of lunch.rows) {
      const date = new Date(r.at + 8 * 3600_000).toISOString().slice(0, 10);
      const bs = Date.parse(`${date}T12:00:00+08:00`);
      const be = Date.parse(`${date}T13:00:00+08:00`);
      expect(r.at + span <= bs || r.at >= be).toBe(true);
    }
    for (const d of none.perDay) expect(Object.keys(d).sort()).toEqual(['date', 'n']);
    for (const d of lunch.perDay) expect(d.am + d.pm).toBe(d.n);
    expect(lunch.perDay.reduce((n: number, d: any) => n + d.pm, 0)).toBeGreaterThan(0);
    expect(lunch.perDay.reduce((n: number, d: any) => n + d.n, 0)).toBe(15 - lunch.unplacedCount);
  });

  it('S3-G2 dryRun 帶 perDay、rows（頂層）；正式產生不帶；預覽 rows 與正式產生的場次一致；午休存進 divisions.schedule', async () => {
    const s = await setup([{ max: 6, approve: 2 }], 1);
    const dvId = s.dvIds[0];
    const input = tight({ ...withDays(s), breakStart: '12:00', breakEnd: '13:00' });
    const p = await ok<any>(gen(s, dvId, { ...input, dryRun: true }));
    expect(p).toMatchObject({ dryRun: true, matchCount: 15, teamCount: 6, approved: 2 });
    expect(Array.isArray(p.perDay)).toBe(true);
    expect(p.rows).toHaveLength(15 - p.unplacedCount);
    // 依開賽時間排序；未補位只帶籤位
    for (let i = 1; i < p.rows.length; i++) expect(p.rows[i].at).toBeGreaterThanOrEqual(p.rows[i - 1].at);
    for (const r of p.rows) {
      expect(Object.keys(r).sort()).toEqual(['a', 'at', 'h', 'no', 'r', 'vi']);
      expect(r.h).toEqual({ sl: expect.any(Number) });
      expect(r.a).toEqual({ sl: expect.any(Number) });
    }
    const g = await ok<any>(gen(s, dvId, input));
    expect(g).not.toHaveProperty('perDay');
    expect(g).not.toHaveProperty('rows');
    expect(g).toMatchObject({ dryRun: false, filled: false, matchCount: 15 });
    const ms = await matchesIn(s, dvId);
    const fromDocs = ms.map(m => ({ no: m.matchNo, r: m.round, at: m.kickoffAt.toMillis(), vi: m.venueIdx, h: { sl: m.home.slot }, a: { sl: m.away.slot } }))
      .sort((x, y) => x.at - y.at || x.vi - y.vi || x.no - y.no);
    expect(p.rows).toEqual(fromDocs);
    const dv = await dvData(s, dvId);
    expect(dv.schedule).toMatchObject({ breakStart: '12:00', breakEnd: '13:00' });
    // 沒給午休重新產生：schedule 不帶午休欄位
    await ok(gen(s, dvId, tight(withDays(s))));
    const dv2 = await dvData(s, dvId);
    expect(dv2.schedule.breakStart).toBeUndefined();
    expect(dv2.schedule.breakEnd).toBeUndefined();
  });

  it('S3-G3 鎖定中、舊 draw 可沿用時 rows 帶隊名 n（與正式產生後場次一致）；鎖定但沒有 draw 時只帶籤位', async () => {
    const s = await setup([{ max: 4, approve: 4 }]);
    const dvId = s.dvIds[0];
    await ok(gen(s, dvId));
    await ok(lock(s));
    const p = await ok<any>(gen(s, dvId, { dryRun: true, seed: 99 }));
    expect(p.rows).toHaveLength(6);
    for (const r of p.rows) {
      expect(typeof r.h.n).toBe('string');
      expect(typeof r.a.n).toBe('string');
    }
    await ok(gen(s, dvId, { seed: 99 }));
    const ms = await matchesIn(s, dvId);
    for (const r of p.rows) {
      const m = ms.find(x => x.matchNo === r.no)!;
      expect(r.h).toEqual({ sl: m.home.slot, n: m.home.name });
      expect(r.a).toEqual({ sl: m.away.slot, n: m.away.name });
    }
    // 清除賽程（鎖定中，draw 隨 schedule 刪掉）→ 預覽只帶籤位
    await ok(call(handleCpHost, ADMIN, { action: 'clearSchedule', cid: s.cid, dvId }));
    const q = await ok<any>(gen(s, dvId, { dryRun: true }));
    for (const r of q.rows) {
      expect(r.h).toEqual({ sl: expect.any(Number) });
      expect(r.a).toEqual({ sl: expect.any(Number) });
    }
  });

  it('S3-G4 午休參數驗證：只給一個 → FIELD_REQUIRED；格式錯 → FIELD_FORMAT；開始不早於結束 → FIELD_RANGE(break)', async () => {
    const s = await setup([{ max: 4, approve: 0 }]);
    const dvId = s.dvIds[0];
    const reason = async (over: Record<string, unknown>) => {
      const out = await gen(s, dvId, { dryRun: true, ...over });
      return out.ok ? 'OK' : `${out.error.reason}:${String(out.error.params?.field)}`;
    };
    expect(await reason({ breakStart: '12:00' })).toBe('FIELD_REQUIRED:breakEnd');
    expect(await reason({ breakEnd: '13:00' })).toBe('FIELD_REQUIRED:breakStart');
    expect(await reason({ breakStart: '12:00', breakEnd: 1300 })).toBe('FIELD_TYPE:breakEnd');
    expect(await reason({ breakStart: '1200', breakEnd: '13:00' })).toBe('FIELD_FORMAT:breakStart');
    expect(await reason({ breakStart: '12:00', breakEnd: '24:00' })).toBe('FIELD_FORMAT:breakEnd');
    expect(await reason({ breakStart: '13:00', breakEnd: '13:00' })).toBe('FIELD_RANGE:break');
    expect(await reason({ breakStart: '13:30', breakEnd: '12:00' })).toBe('FIELD_RANGE:break');
    expect(await reason({ breakStart: '12:00', breakEnd: '13:00' })).toBe('OK');
    expect(await reason({ expectTeams: 4 })).toBe('UNKNOWN_FIELD:expectTeams');
  });
});
