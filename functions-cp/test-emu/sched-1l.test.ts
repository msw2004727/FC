/**
 * 排賽程 1L（模擬器）：產生賽程時一併鎖定名單（cpHost generateSchedule lockRosters:true）、
 * 解鎖名單時一併清空賽程（cpEntry unlockRosters clearSchedule:true）。
 * 籤位模型 S2（設計書 sched-slot §2.1、§2.4、§6）改語意：產生不再鎖定（lockRosters 旗標忽略），
 * 解鎖只清 slot 組的隊伍；「一併清空」只剩 S2 前的舊賽程（沒有 schedule.mode）。
 * 第二段起用 genLegacy 把產生的賽程改成舊形狀，續驗舊賽程的 1L 清空；新語意見 s2-slot.test.ts。
 * 案例編號對照設計書 sched-v2/backend-design.md §5.2。觸發器由測試直接呼叫（_step3.generate）。
 * 「兩階段之間」的並發用 deps.testHooks.unlockClear 注入（正式環境不設定）。
 */
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { beforeEach, describe, expect, it } from 'vitest';
import { adminDb } from '../test-rules/_harness.js';
import { handleCpEntry } from '../src/cp/entry.js';
import { handleCpHost } from '../src/cp/host.js';
import type { CpDeps } from '../src/cp/context.js';
import { ADMIN, DAY, TESTER, alignQuota, call, createInput, fails, makeDeps, meetRosterMin, ok, resetAll } from './_cp.js';
import { LATER, generate, matchesOf, scheduleInput, setupComp, standingOf, taipeiYmd, type Comp } from './_step3.js';

const TEAMS4 = ['甲', '乙', '丙', '丁'];
const REASON = '補登球員';

const compRef = (cid: string) => adminDb().doc(`competitions/${cid}`);
const compData = async (cid: string) => (await compRef(cid).get()).data()!;

async function auditsOf(cid: string, action: string) {
  const s = await adminDb().collection(`competitions/${cid}/audits`).where('action', '==', action).get();
  return s.docs.map(d => d.get('details') as Record<string, unknown>);
}

async function auditCount(cid: string): Promise<number> {
  return (await adminDb().collection(`competitions/${cid}/audits`).get()).size;
}

async function allMatches(cid: string) {
  return (await adminDb().collection(`competitions/${cid}/matches`).get()).docs;
}

const unlockClear = (cid: string, deps?: CpDeps, who = ADMIN) =>
  call(handleCpEntry, who, { action: 'unlockRosters', cid, reason: REASON, clearSchedule: true }, deps);

// ── 產生賽程時一併鎖定（籤位模型 S2 起旗標忽略、不再鎖定）──────────────────
describe('排賽程 1L→S2：generateSchedule 不再一併鎖定名單', () => {
  let c: Comp;
  beforeEach(async () => {
    await resetAll();
    c = await setupComp(TEAMS4);
    await ok(call(handleCpEntry, ADMIN, { action: 'unlockRosters', cid: c.cid, reason: REASON }));
  });

  it('1. 未鎖定＋dryRun（含帶 lockRosters:true）→ 成功，不鎖、不寫場次、不寫稽核', async () => {
    const before = await compData(c.cid);
    const audits = await auditCount(c.cid);
    const p = await ok<Record<string, unknown>>(call(handleCpHost, ADMIN, scheduleInput(c, { dryRun: true })));
    expect(p).toMatchObject({ dryRun: true, matchCount: 6, unplacedCount: 0 });
    await ok(call(handleCpHost, ADMIN, scheduleInput(c, { dryRun: true, lockRosters: true })));
    const after = await compData(c.cid);
    expect(after.rostersLockedAt).toBeNull();
    expect(after.stateVersion).toBe(before.stateVersion);
    expect((await matchesOf(c)).length).toBe(0);
    expect(await auditCount(c.cid)).toBe(audits);
  });

  // S2：原斷言 ROSTERS_NOT_LOCKED＋沒有寫入 → 改為正式產生成功（待定場次、filled:false）、不鎖定；型別錯仍 FIELD_TYPE
  it('2. 未鎖定＋正式產生、沒帶（或帶 false／null）lockRosters → 產生待定場次、不鎖定', async () => {
    const before = await compData(c.cid);
    const lockAudits = (await auditsOf(c.cid, 'lockRosters')).length;
    await fails(call(handleCpHost, ADMIN, scheduleInput(c, { lockRosters: 'true' })), 'FIELD_TYPE');
    for (const over of [{}, { lockRosters: false }, { lockRosters: null }]) {
      expect(await ok(call(handleCpHost, ADMIN, scheduleInput(c, over)))).toMatchObject({ dryRun: false, matchCount: 6, filled: false });
    }
    const after = await compData(c.cid);
    expect(after.rostersLockedAt).toBeNull();
    expect(after.stateVersion).toBe(before.stateVersion);
    expect((await matchesOf(c)).length).toBe(6);
    expect((await auditsOf(c.cid, 'lockRosters')).length).toBe(lockAudits);
  });

  // S2：原斷言「一併鎖定、stateVersion+1、lockRosters 稽核、刷新隊徽、回 lockedRosters:true」
  //     → 旗標忽略：不鎖定、stateVersion 不變、沒有鎖定稽核、不刷新隊徽、回 filled:false（不再帶 lockedRosters）
  it('3. 未鎖定＋lockRosters:true → 旗標忽略：只寫待定場次，不鎖定、不刷新隊徽', async () => {
    const db = adminDb();
    const entries = await db.collection(`competitions/${c.cid}/entries`).get();
    for (const d of entries.docs) await d.ref.update({ teamLogo: 'stale-logo' });
    const before = await compData(c.cid);
    const lockAudits = (await auditsOf(c.cid, 'lockRosters')).length;
    const r = await generate(c, ADMIN, { lockRosters: true });
    expect(r).toMatchObject({ dryRun: false, matchCount: 6, filled: false });
    expect(r).not.toHaveProperty('lockedRosters');
    expect((await matchesOf(c)).length).toBe(6);
    const after = await compData(c.cid);
    expect(after.rostersLockedAt).toBeNull();
    expect(after.stateVersion).toBe(before.stateVersion);
    expect((await auditsOf(c.cid, 'lockRosters')).length).toBe(lockAudits);
    const gens = await auditsOf(c.cid, 'generateSchedule');
    expect(gens).toEqual([expect.objectContaining({ dvId: c.dvId, matchCount: 6, replaced: 0, seed: 7, filled: false })]);
    expect((await db.collection(`competitions/${c.cid}/entries`).get()).docs.every(d => d.get('teamLogo') === 'stale-logo')).toBe(true);
  });

  it('4. 原子性：lockRosters:true 但排不下（SCHEDULE_UNPLACED）→ 沒鎖定、沒場次、沒稽核', async () => {
    const entriesRef = adminDb().collection(`competitions/${c.cid}/entries`);
    for (const d of (await entriesRef.get()).docs) await d.ref.update({ teamLogo: 'stale-logo' });
    const before = await compData(c.cid);
    const audits = await auditCount(c.cid);
    await fails(call(handleCpHost, ADMIN, scheduleInput(c, {
      lockRosters: true, days: [{ date: c.days[0], start: '08:00', end: '09:00' }], venueIdx: [0]
    })), 'SCHEDULE_UNPLACED');
    const after = await compData(c.cid);
    expect(after.rostersLockedAt).toBeNull();
    expect(after.stateVersion).toBe(before.stateVersion);
    expect((await matchesOf(c)).length).toBe(0);
    expect((await adminDb().collection(`competitions/${c.cid}/summary`).get()).size).toBe(0);
    expect(await standingOf(c)).toBeUndefined();
    expect(await auditCount(c.cid)).toBe(audits);
    // 隊徽也沒被刷新（交易沒提交就不刷新）
    expect((await entriesRef.get()).docs.every(d => d.get('teamLogo') === 'stale-logo')).toBe(true);
  });

  // S2：籤位數改看報隊上限 maxTeams（原本看核准數；核准 1 隊、上限 2 的賽事在 S2 鎖不了），改用 maxTeams=1 驗 TEAMS_RANGE
  it('5. 原子性：報隊上限 1（TEAMS_RANGE）→ 沒有任何寫入', async () => {
    await adminDb().doc(`competitions/${c.cid}/divisions/${c.dvId}`).update({ maxTeams: 1 });
    const audits = await auditCount(c.cid);
    const out = await call(handleCpHost, ADMIN, scheduleInput(c, { lockRosters: true }));
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error).toMatchObject({ reason: 'TEAMS_RANGE', params: { count: 1 } });
    expect((await compData(c.cid)).rostersLockedAt).toBeNull();
    expect((await matchesOf(c)).length).toBe(0);
    expect(await auditCount(c.cid)).toBe(audits);
  });

  // S2：原斷言「草稿＋旗標 → COMPETITION_NOT_OPEN、沒帶 → ROSTERS_NOT_LOCKED、管理員下架時產生會鎖定」
  //     → 產生不再鎖定，草稿也能產生待定場次；下架時主辦仍 COMPETITION_HIDDEN（hostComp）、管理員可產生但不鎖定
  it('6. 草稿賽事可產生待定場次（不鎖定）；下架主辦 → COMPETITION_HIDDEN、管理員可產生', async () => {
    const created = await ok<{ cid: string; dvIds: string[] }>(call(handleCpHost, ADMIN, createInput()));
    const comp = await compData(created.cid);
    const draft: Comp = {
      cid: created.cid, dvId: created.dvIds[0], enIdOf: {}, nameOf: {},
      days: [taipeiYmd(comp.firstMatchAt.toMillis())]
    };
    expect(await ok(call(handleCpHost, ADMIN, scheduleInput(draft, { lockRosters: true, venueIdx: [0] })))).toMatchObject({ filled: false });
    expect(await ok(call(handleCpHost, ADMIN, scheduleInput(draft, { venueIdx: [0] })))).toMatchObject({ filled: false });
    expect((await compData(created.cid)).rostersLockedAt ?? null).toBeNull();

    await resetAll();
    const mine = await setupComp(TEAMS4, { host: TESTER });
    await ok(call(handleCpEntry, TESTER, { action: 'unlockRosters', cid: mine.cid, reason: REASON }));
    await compRef(mine.cid).update({ hidden: true });
    await fails(call(handleCpHost, TESTER, scheduleInput(mine, { lockRosters: true })), 'COMPETITION_HIDDEN');
    expect((await compData(mine.cid)).rostersLockedAt).toBeNull();
    // 管理員在下架時仍可產生（不鎖定）
    expect(await generate(mine, ADMIN, { lockRosters: true })).toMatchObject({ filled: false });
    expect((await compData(mine.cid)).rostersLockedAt).toBeNull();
  });

  // S2：回傳 lockedRosters:false → filled:true（鎖定中直接補位）；稽核 lockedRosters:false → filled:true
  it('7. 已鎖定＋lockRosters:true → 照常產生（直接補位），不寫鎖定稽核、rostersLockedAt 不變', async () => {
    await meetRosterMin(c.cid);
    await ok(call(handleCpEntry, ADMIN, { action: 'lockRosters', cid: c.cid }));
    const before = await compData(c.cid);
    const lockAudits = (await auditsOf(c.cid, 'lockRosters')).length;
    const r = await generate(c, ADMIN, { lockRosters: true });
    expect(r).toMatchObject({ dryRun: false, matchCount: 6, filled: true });
    const after = await compData(c.cid);
    expect(after.rostersLockedAt.toMillis()).toBe(before.rostersLockedAt.toMillis());
    expect(after.stateVersion).toBe(before.stateVersion);
    expect((await auditsOf(c.cid, 'lockRosters')).length).toBe(lockAudits);
    expect(await auditsOf(c.cid, 'generateSchedule')).toEqual([expect.objectContaining({ filled: true })]);
  });

  // S2：原斷言「已鎖定」→ 不再鎖定（rostersLockedAt 維持 null）；賽事文件仍只更新一次
  it('8. 末場確認結束＋未鎖定 → 賽事文件只更新一次（stateVersion +1），結束解除、不鎖定', async () => {
    await compRef(c.cid).update({ endedAt: Timestamp.now(), endedBy: 'confirm', champions: [{ dv: c.dvId, n: '甲' }] });
    const before = await compData(c.cid);
    await generate(c, ADMIN, { lockRosters: true });
    const after = await compData(c.cid);
    expect(after.endedAt).toBeNull();
    expect(after.endedBy).toBeNull();
    expect(after.champions).toBeUndefined();
    expect(after.rostersLockedAt).toBeNull();
    expect(after.stateVersion).toBe(before.stateVersion + 1);
  });

  // 11. deps.meter 只計讀取、不計寫入，量不到寫入數；改用 490 上限邊界直接鎖住寫入數公式：
  //     舊場次 198 場散在 197 天（各自一個摘要片）＋新 90 場排在同一天（1 片）＋固定 4 筆＝490（剛好可以）。
  // S2：原本「一併鎖定多算 1 筆（491 拒絕）、先鎖再產生 490 成功」→ 產生不再鎖定，改成多 1 場舊場次（491）拒絕、刪掉後 490 成功
  it('11. 寫入上限 490 邊界（491 拒絕、490 成功）', async () => {
    await resetAll();
    const big = await setupComp(Array.from({ length: 10 }, (_, i) => `T${i}`));
    await ok(call(handleCpEntry, ADMIN, { action: 'unlockRosters', cid: big.cid, reason: REASON }));
    const db = adminDb();
    const first = (await compData(big.cid)).firstMatchAt.toMillis();
    const oldMatch = (i: number, day: number) => [db.doc(`competitions/${big.cid}/matches/mt_old${String(i).padStart(16, '0')}`), {
      divisionId: big.dvId, stageId: 'group', groupId: 'A', status: 'scheduled', rev: 0,
      kickoffAt: Timestamp.fromMillis(first - (day + 10) * DAY)
    }] as const;
    const b = db.batch();
    for (let i = 0; i < 198; i++) {
      const [ref, data] = oldMatch(i, Math.min(i, 196)); // 最後兩場同一天 → 197 個摘要片
      b.set(ref, data);
    }
    const [extraRef, extraData] = oldMatch(198, 196);  // 同一天再多 1 場（不多摘要片）→ 491
    b.set(extraRef, extraData);
    await b.commit();
    const input = { legs: 2, matchMinutes: 10, bufferMinutes: 0, days: [{ date: big.days[0], start: '08:00', end: '20:00' }] };
    const audits = await auditCount(big.cid);
    const out = await call(handleCpHost, ADMIN, scheduleInput(big, { ...input, lockRosters: true }));
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.error.reason).toBe('SCHEDULE_REPLACE_TOO_LARGE');
      expect(out.error.params).toMatchObject({ writes: 491 });
    }
    expect((await allMatches(big.cid)).length).toBe(199);
    expect(await auditCount(big.cid)).toBe(audits);
    await extraRef.delete();
    const r = await ok<Record<string, unknown>>(call(handleCpHost, ADMIN, scheduleInput(big, { ...input, lockRosters: true })));
    expect(r).toMatchObject({ matchCount: 90, filled: false });
    expect((await allMatches(big.cid)).length).toBe(90);
  });

  // 9.（並發：產生＋鎖定與 registerEntry／reviewEntry 同時）不做：模擬器無法造出確定的交錯時序，測了也只是偶發綠。
  //    安全性由讀集保證：registerEntry／reviewEntry／withdrawEntry 都在交易內讀賽事文件並檢查 rostersLockedAt，
  //    產生交易讀同一份賽事文件並寫 rostersLockedAt，兩者必定衝突重試（Opus 逐行審已確認）。

  // S2：原斷言 ROSTERS_NOT_LOCKED → 未鎖定也能清除（§2.2）
  it('10. clearSchedule 未鎖定也可以（0 場照舊寫稽核）', async () => {
    expect(await ok(call(handleCpHost, ADMIN, { action: 'clearSchedule', cid: c.cid, dvId: c.dvId }))).toEqual({ dvId: c.dvId, removed: 0 });
  });
});

// ── 解鎖名單時清空賽程 ──────────────────────────────────────────────────
interface Multi { cid: string; dvIds: string[]; days: string[] }

/** 已發布、每組核准 3 隊、名單已鎖定的多組賽事（主辦預設管理員）。 */
async function setupMulti(divisionCount: number, opts: { host?: typeof ADMIN; teamsPerDiv?: number } = {}): Promise<Multi> {
  const db = adminDb();
  const host = opts.host ?? ADMIN;
  const per = opts.teamsPerDiv ?? 3;
  const b = db.batch();
  for (let i = 0; i < divisionCount * per; i++) b.set(db.doc(`cpClubs/club_m${i}`), { repUids: ['tester'], name: `隊${i}`, srcUpdatedAt: new Date() });
  await b.commit();
  const created = await ok<{ cid: string; dvIds: string[] }>(call(handleCpHost, host, createInput({
    name: '【測試】排賽程 1L 盃',
    venues: [{ name: 'A 場', address: '台北市' }, { name: 'B 場', address: '台北市' }],
    // S2（D2）：鎖定要求核准數＝報隊上限，上限改成每組核准數（原 4；3 隊時場數同樣是 3）
    divisions: Array.from({ length: divisionCount }, (_, k) => ({ name: `第${k + 1}組`, playersOnField: 5, maxTeams: Math.max(2, per), rosterMin: 1, rosterMax: 10 }))
  })));
  const { cid, dvIds } = created;
  await ok(call(handleCpHost, host, { action: 'publish', cid }));
  if (per > 0) {
    for (let k = 0; k < divisionCount; k++) {
      for (let j = 0; j < per; j++) {
        const r = await ok<{ enId: string }>(call(handleCpEntry, TESTER, { action: 'registerEntry', cid, dvId: dvIds[k], teamId: `club_m${k * per + j}` }));
        await ok(call(handleCpEntry, ADMIN, { action: 'reviewEntry', cid, enId: r.enId, decision: 'approve' }));
      }
    }
  }
  if (per < 2) await alignQuota(cid);
  await meetRosterMin(cid);
  await ok(call(handleCpEntry, ADMIN, { action: 'lockRosters', cid }));
  const comp = await compData(cid);
  const days = [taipeiYmd(comp.firstMatchAt.toMillis()), taipeiYmd(comp.lastMatchAt.toMillis())].filter((d, i, a) => a.indexOf(d) === i);
  return { cid, dvIds: [...dvIds].sort(), days };
}

const asComp = (m: Multi, dvId: string): Comp => ({ cid: m.cid, dvId, enIdOf: {}, nameOf: {}, days: m.days });
const countOf = async (m: Multi, dvId: string) => (await matchesOf(asComp(m, dvId))).length;

/** 產生後把這組改成 S2 前的舊賽程（拿掉 schedule.mode／slotCount／draw），續驗舊賽程的 1L 清空（設計書 §6）。 */
async function genLegacy(m: Multi, dvId: string, who = ADMIN) {
  await generate(asComp(m, dvId), who);
  await adminDb().doc(`competitions/${m.cid}/divisions/${dvId}`).update({
    'schedule.mode': FieldValue.delete(), 'schedule.slotCount': FieldValue.delete(), 'schedule.draw': FieldValue.delete()
  });
}

describe('排賽程 1L：unlockRosters 一併清空賽程（S2 起只對舊賽程）', () => {
  let m: Multi;
  beforeEach(async () => {
    await resetAll();
    m = await setupMulti(2);
    for (const dvId of m.dvIds) await genLegacy(m, dvId);
  });

  it('13. 有賽程、沒帶旗標（或帶 false）→ SCHEDULE_EXISTS，什麼都沒動', async () => {
    const before = await allMatches(m.cid);
    await fails(call(handleCpEntry, ADMIN, { action: 'unlockRosters', cid: m.cid, reason: REASON }), 'SCHEDULE_EXISTS');
    await fails(call(handleCpEntry, ADMIN, { action: 'unlockRosters', cid: m.cid, reason: REASON, clearSchedule: false }), 'SCHEDULE_EXISTS');
    expect((await allMatches(m.cid)).length).toBe(before.length);
    expect((await compData(m.cid)).rostersLockedAt).not.toBeNull();
    expect(await auditsOf(m.cid, 'clearSchedule')).toEqual([]);
  });

  it('14. clearSchedule:true（2 組）→ 場次、摘要片、積分榜、divisions.schedule 全清；解鎖；稽核 2＋1', async () => {
    const n1 = await countOf(m, m.dvIds[0]);
    const n2 = await countOf(m, m.dvIds[1]);
    expect(n1).toBe(3);
    expect(n2).toBe(3);
    expect((await adminDb().collection(`competitions/${m.cid}/summary`).get()).size).toBeGreaterThan(0);
    const before = await compData(m.cid);
    expect(await ok(unlockClear(m.cid))).toEqual({ cid: m.cid, locked: false });
    expect((await allMatches(m.cid)).length).toBe(0);
    expect((await adminDb().collection(`competitions/${m.cid}/summary`).get()).size).toBe(0);
    for (const dvId of m.dvIds) {
      expect(await standingOf(asComp(m, dvId))).toBeUndefined();
      expect((await adminDb().doc(`competitions/${m.cid}/divisions/${dvId}`).get()).get('schedule')).toBeUndefined();
    }
    const after = await compData(m.cid);
    expect(after.rostersLockedAt).toBeNull();
    expect(after.stateVersion).toBe(before.stateVersion + 1);
    const clears = await auditsOf(m.cid, 'clearSchedule');
    expect(clears).toHaveLength(2);
    expect(clears).toEqual(expect.arrayContaining([
      { dvId: m.dvIds[0], removed: n1, via: 'unlockRosters' },
      { dvId: m.dvIds[1], removed: n2, via: 'unlockRosters' }
    ]));
    // S2：解鎖稽核 {reason, clearedSchedule:true, removed} → {reason, unfilled（清隊組數）, cleared（舊賽程刪除場數）}
    const unlocks = await auditsOf(m.cid, 'unlockRosters');
    expect(unlocks).toEqual([{ reason: REASON, unfilled: 0, cleared: n1 + n2 }]);
  });

  it('15. 有結果時拒絕：第 2 組有一場 confirmed → 預檢 RESULTS_EXIST，兩組都沒刪、仍鎖定', async () => {
    // 放在排序後的第 2 組：若沒有預檢，逐組交易會先清掉第 1 組才發現
    const ms2 = await matchesOf(asComp(m, m.dvIds[1]));
    await adminDb().doc(`competitions/${m.cid}/matches/${ms2[0].id}`).update({ status: 'confirmed' });
    await fails(unlockClear(m.cid), 'RESULTS_EXIST');
    expect(await countOf(m, m.dvIds[0])).toBe(3);
    expect(await countOf(m, m.dvIds[1])).toBe(3);
    expect((await compData(m.cid)).rostersLockedAt).not.toBeNull();
    expect(await auditsOf(m.cid, 'clearSchedule')).toEqual([]);
    expect(await auditsOf(m.cid, 'unlockRosters')).toEqual([]);
  });

  it('16. 原子性：預檢後第 2 組變 live → 第 1 組已清、第 2 組沒動、仍鎖定；改回後重按成功（可接續）', async () => {
    const ms2 = await matchesOf(asComp(m, m.dvIds[1]));
    const liveRef = adminDb().doc(`competitions/${m.cid}/matches/${ms2[0].id}`);
    const deps = makeDeps();
    deps.testHooks = {
      unlockClear: async stage => { if (stage === 'afterPrecheck') await liveRef.update({ status: 'live' }); }
    };
    await fails(unlockClear(m.cid, deps), 'RESULTS_EXIST');
    expect(await countOf(m, m.dvIds[0])).toBe(0);
    expect(await countOf(m, m.dvIds[1])).toBe(3);
    expect((await compData(m.cid)).rostersLockedAt).not.toBeNull();
    expect(await auditsOf(m.cid, 'clearSchedule')).toEqual([{ dvId: m.dvIds[0], removed: 3, via: 'unlockRosters' }]);
    expect(await auditsOf(m.cid, 'unlockRosters')).toEqual([]);

    await liveRef.update({ status: 'scheduled' });
    await ok(unlockClear(m.cid));
    expect((await allMatches(m.cid)).length).toBe(0);
    expect((await compData(m.cid)).rostersLockedAt).toBeNull();
    // 第 1 組第二次是 0 場直接略過，不再寫稽核
    const clears = await auditsOf(m.cid, 'clearSchedule');
    expect(clears).toHaveLength(2);
    expect(clears).toEqual(expect.arrayContaining([{ dvId: m.dvIds[1], removed: 3, via: 'unlockRosters' }]));
    expect(await auditsOf(m.cid, 'unlockRosters')).toEqual([{ reason: REASON, unfilled: 0, cleared: 3 }]);
  });

  // S2：鎖定中重新產生的是已補位的 slot 組（有 draw），階段 2 照樣 SCHEDULE_EXISTS
  it('19. 清完各組後有人重新產生（插入新場次）→ 階段 2 SCHEDULE_EXISTS、仍鎖定、新場次保留', async () => {
    const deps = makeDeps();
    deps.testHooks = {
      unlockClear: async stage => {
        if (stage === 'afterDivisions') await generate(asComp(m, m.dvIds[0]));
      }
    };
    await fails(unlockClear(m.cid, deps), 'SCHEDULE_EXISTS');
    expect(await countOf(m, m.dvIds[0])).toBe(3);
    expect(await countOf(m, m.dvIds[1])).toBe(0);
    expect((await compData(m.cid)).rostersLockedAt).not.toBeNull();
    expect(await auditsOf(m.cid, 'unlockRosters')).toEqual([]);
  });

  it('clearSchedule（cpHost）抽成 clearDivisionInTx 後回傳與稽核不變（不帶 via）', async () => {
    const r = await ok(call(handleCpHost, ADMIN, { action: 'clearSchedule', cid: m.cid, dvId: m.dvIds[0] }));
    expect(r).toEqual({ dvId: m.dvIds[0], removed: 3 });
    expect(await auditsOf(m.cid, 'clearSchedule')).toEqual([{ dvId: m.dvIds[0], removed: 3 }]);
    // 0 場再清一次照舊寫稽核（clearSchedule 不跳過空組，只有 unlockRosters 跳過）
    expect(await ok(call(handleCpHost, ADMIN, { action: 'clearSchedule', cid: m.cid, dvId: m.dvIds[0] }))).toEqual({ dvId: m.dvIds[0], removed: 0 });
    expect(await auditsOf(m.cid, 'clearSchedule')).toHaveLength(2);
    expect(await countOf(m, m.dvIds[1])).toBe(3);
  });

  it('22. not-in 預檢查詢在模擬器可執行', async () => {
    const q = adminDb().collection(`competitions/${m.cid}/matches`).where('status', 'not-in', ['scheduled', 'postponed']).select().limit(1);
    expect((await q.get()).empty).toBe(true);
    const ms = await matchesOf(asComp(m, m.dvIds[0]));
    await adminDb().doc(`competitions/${m.cid}/matches/${ms[1].id}`).update({ status: 'cancelled' });
    expect((await q.get()).size).toBe(1);
  });
});

describe('排賽程 1L：unlockRosters 清空的權限與時機', () => {
  beforeEach(async () => { await resetAll(); });

  it('17. 首場後主辦 → COMPETITION_STARTED、沒刪；首場後管理員且無結果 → 成功', async () => {
    const m = await setupMulti(1, { host: TESTER });
    await genLegacy(m, m.dvIds[0], TESTER);
    const later = makeDeps(LATER);
    await fails(unlockClear(m.cid, later, TESTER), 'COMPETITION_STARTED');
    expect(await countOf(m, m.dvIds[0])).toBe(3);
    await ok(unlockClear(m.cid, later, ADMIN));
    expect((await allMatches(m.cid)).length).toBe(0);
    expect((await compData(m.cid)).rostersLockedAt).toBeNull();
  });

  // 階段 1 逐組交易內重驗閘門：預檢通過後才變更狀態（afterPrecheck 掛勾），第 1 組交易就要擋下、兩組都不刪
  async function twoDivsByTester() {
    const m = await setupMulti(2, { host: TESTER });
    for (const dvId of m.dvIds) await genLegacy(m, dvId, TESTER);
    return m;
  }
  async function expectUntouched(m: Multi) {
    expect(await countOf(m, m.dvIds[0])).toBe(3);
    expect(await countOf(m, m.dvIds[1])).toBe(3);
    expect((await compData(m.cid)).rostersLockedAt).not.toBeNull();
    expect(await auditsOf(m.cid, 'clearSchedule')).toEqual([]);
  }

  it('17b. 預檢後被下架 → 逐組交易內 COMPETITION_HIDDEN，兩組場次都在、仍鎖定', async () => {
    const m = await twoDivsByTester();
    const deps = makeDeps();
    deps.testHooks = { unlockClear: async stage => { if (stage === 'afterPrecheck') await compRef(m.cid).update({ hidden: true }); } };
    await fails(unlockClear(m.cid, deps, TESTER), 'COMPETITION_HIDDEN');
    await expectUntouched(m);
  });

  it('17c. 預檢後時間過了首場 → 逐組交易內 COMPETITION_STARTED，兩組場次都在、仍鎖定', async () => {
    const m = await twoDivsByTester();
    let offset = 0;
    const deps: CpDeps = { ...makeDeps(), now: () => new Date(Date.now() + offset) };
    deps.testHooks = { unlockClear: async stage => { if (stage === 'afterPrecheck') offset = LATER; } };
    await fails(unlockClear(m.cid, deps, TESTER), 'COMPETITION_STARTED');
    await expectUntouched(m);
  });

  it('17d. 預檢後被主辦手動結束 → 逐組交易內 COMPETITION_ENDED（清空前提重驗），兩組場次都在、仍鎖定', async () => {
    const m = await twoDivsByTester();
    const deps = makeDeps();
    deps.testHooks = {
      unlockClear: async stage => { if (stage === 'afterPrecheck') await compRef(m.cid).update({ endedAt: Timestamp.now(), endedBy: 'host' }); }
    };
    await fails(unlockClear(m.cid, deps, TESTER), 'COMPETITION_ENDED');
    await expectUntouched(m);
  });

  it('18. 下架時主辦 → COMPETITION_HIDDEN，沒刪', async () => {
    const m = await setupMulti(1, { host: TESTER });
    await genLegacy(m, m.dvIds[0], TESTER);
    await compRef(m.cid).update({ hidden: true });
    await fails(unlockClear(m.cid, undefined, TESTER), 'COMPETITION_HIDDEN');
    expect(await countOf(m, m.dvIds[0])).toBe(3);
    expect((await compData(m.cid)).rostersLockedAt).not.toBeNull();
  });

  it('20. 沒有賽程＋clearSchedule:true → 與現行解鎖相同', async () => {
    const m = await setupMulti(1);
    const before = await compData(m.cid);
    await ok(unlockClear(m.cid));
    const after = await compData(m.cid);
    expect(after.rostersLockedAt).toBeNull();
    expect(after.stateVersion).toBe(before.stateVersion + 1);
    expect(await auditsOf(m.cid, 'unlockRosters')).toEqual([{ reason: REASON }]);
    expect(await auditsOf(m.cid, 'clearSchedule')).toEqual([]);
  });

  it('21. 每組 200 場、3 組共 600 場（超過單一交易 500 筆）→ 逐組清空成功並解鎖', async () => {
    const m = await setupMulti(3, { teamsPerDiv: 0 });
    const db = adminDb();
    const first = (await compData(m.cid)).firstMatchAt.toMillis();
    const docs: Array<[string, Record<string, unknown>]> = [];
    for (const dvId of m.dvIds) {
      for (let i = 0; i < 200; i++) {
        docs.push([`mt_${dvId.slice(3, 13)}${String(i).padStart(10, '0')}`, {
          divisionId: dvId, stageId: 'group', groupId: 'A', status: 'scheduled', rev: 0,
          kickoffAt: Timestamp.fromMillis(first + (i % 14) * DAY / 14 + i * 60_000)
        }]);
      }
    }
    for (let i = 0; i < docs.length; i += 400) {
      const b = db.batch();
      for (const [id, data] of docs.slice(i, i + 400)) b.set(db.doc(`competitions/${m.cid}/matches/${id}`), data);
      await b.commit();
    }
    expect((await allMatches(m.cid)).length).toBe(600);
    await ok(unlockClear(m.cid));
    expect((await allMatches(m.cid)).length).toBe(0);
    expect((await compData(m.cid)).rostersLockedAt).toBeNull();
    const clears = await auditsOf(m.cid, 'clearSchedule');
    expect(clears.map(d => d.removed)).toEqual([200, 200, 200]);
    expect(await auditsOf(m.cid, 'unlockRosters')).toEqual([{ reason: REASON, unfilled: 0, cleared: 600 }]);
  });
});
