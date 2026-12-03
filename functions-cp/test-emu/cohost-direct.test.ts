/**
 * 卡 BE2：協辦直接新增／退出（模擬器，vitest，Firestore 模擬器）
 * 呼叫一律走 call(handleCpHost, who, {...})；結果用 ok／fails。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import { adminDb, closeClients } from '../test-rules/_harness.js';
import { ReadMeter, actorHash } from '../src/cp/context.js';
import { handleCpHost } from '../src/cp/host.js';
import { requestMyDataRemoval, runRemovalJob, adminRemoveUserData } from '../src/cp/removal-actions.js';
import { removalJobId } from '../src/cp/removal-plan.js';
import { type Handler } from '../src/cp/callable.js';
import {
  ADMIN, DAY, MAIN, STRANGER, TESTER,
  call, createInput, fails, makeDeps, ok, resetAll, scanAll,
  type Who
} from './_cp.js';

const SUPER_ADMIN: Who = { uid: 'superadmin', role: 'super_admin' };

const reqRemovalHandler: Handler = async (d, c, i) =>
  requestMyDataRemoval(d, c, i as Record<string, unknown>);
const adminHandler: Handler = async (d, c, i) =>
  adminRemoveUserData(d, c, i as Record<string, unknown>);

async function setup(over: Record<string, unknown> = {}): Promise<string> {
  const created = await ok<{ cid: string }>(call(handleCpHost, TESTER, createInput(over)));
  const cid = created.cid;
  await ok(call(handleCpHost, TESTER, { action: 'publish', cid }));
  return cid;
}

const compDoc = async (cid: string) => (await adminDb().doc(`competitions/${cid}`).get()).data()!;
const staff = (cid: string, uid: string) => adminDb().doc(`competitions/${cid}/staff/${uid}`).get();

async function outboxDocs() {
  return (await adminDb().collection('cpOutbox').get()).docs.map(d => d.data());
}
async function auditsOf(cid: string, action: string) {
  return (await adminDb().collection(`competitions/${cid}/audits`).where('action', '==', action).get())
    .docs.map(d => d.data());
}

function add(cid: string, uids: unknown, who: Who = TESTER, deps = makeDeps()) {
  return call(handleCpHost, who, { action: 'addCoHosts', cid, uids }, deps);
}
function leave(cid: string, who: Who = TESTER, deps = makeDeps()) {
  return call(handleCpHost, who, { action: 'leaveCoHost', cid }, deps);
}

describe('卡 BE2：協辦直接新增／退出', () => {
  beforeEach(async () => {
    await resetAll({ isPublic: true });
    const m = adminDb(MAIN);
    const b = m.batch();
    for (let i = 1; i <= 12; i++) b.set(m.doc(`users/m${i}`), { displayName: `會員${i}` });
    await b.commit();
  });
  afterEach(() => closeClients());

  it('案例1：加 m1、m2 完整寫入（staff、cpMine、cpOutbox、稽核、cpHostQuota merge）', async () => {
    const cid = await setup();
    const res = await ok<{ cid: string; added: number; already: number; coHostCount: number }>(
      add(cid, ['m1', 'm2'])
    );
    expect(res).toEqual({ cid, added: 2, already: 0, coHostCount: 2 });

    const s1 = (await staff(cid, 'm1')).data()!;
    expect(s1.roles).toEqual(['coHost']);
    expect(s1.displayName).toBe('會員1');
    expect(s1.matchIds).toEqual([]);
    expect(s1.expiresAt).toBeNull();
    expect(s1.memberNo).toBe(2);

    const s2 = (await staff(cid, 'm2')).data()!;
    expect(s2.roles).toEqual(['coHost']);
    expect(s2.displayName).toBe('會員2');
    expect(s2.memberNo).toBe(3);

    const comp = await compDoc(cid);
    expect(comp.staffSeq).toBe(3);
    expect(comp.coHostCount).toBe(2);
    expect(comp.coHostAddSeq).toBe(2);

    const mine = await adminDb().doc(`cpMine/m1/items/${cid}`).get();
    expect(mine.get('roles')).toContain('coHost');

    const outbox = await outboxDocs();
    expect(outbox).toHaveLength(2);
    const toUids = outbox.map(o => o.toUid).sort();
    expect(toUids).toEqual(['m1', 'm2']);
    for (const o of outbox) {
      expect(o.kind).toBe('cpCoHostAdded');
      expect(o.channels).toEqual(['inbox']);
      expect(o.cid).toBe(cid);
      expect(o.compName).toBe('【測試】週末盃');
      expect(o.status).toBe('pending');
      // 沒有主辦 uid 或主辦顯示名外洩
      for (const v of Object.values(o)) {
        expect(v).not.toBe('tester');
        expect(v).not.toBe('代表乙');
      }
    }

    const audits = await auditsOf(cid, 'addCoHost');
    expect(audits).toHaveLength(2);
    const sortedTargets = audits.map(a => a.details.target).sort();
    expect(sortedTargets).toEqual([actorHash(cid, 'm1'), actorHash(cid, 'm2')].sort());
    for (const a of audits) expect(a.details.via).toBe('direct');

    const uidHits = await scanAll([`competitions/${cid}/audits`], (k, v) => v === 'm1' || v === 'm2');
    expect(uidHits).toEqual([]);

    const quota = (await adminDb().doc('cpHostQuota/tester').get()).data()!;
    expect(Array.isArray(quota.coHostAdds)).toBe(true);
    expect((quota.coHostAdds as unknown[]).length).toBe(2);
    expect(Array.isArray(quota.recentCreates)).toBe(true);
    expect((quota.recentCreates as unknown[]).length).toBe(1);
    expect(Array.isArray(quota.activeCids)).toBe(true);
    expect(quota.activeCids as string[]).toContain(cid);
  });

  it('案例2：協辦呼叫 addCoHosts NOT_PRIMARY_HOST；STRANGER NOT_HOST', async () => {
    const cid = await setup();
    await ok(add(cid, ['m1']));
    await fails(add(cid, ['m2'], { uid: 'm1' }), 'NOT_PRIMARY_HOST', 'permission-denied');
    await fails(add(cid, ['m2'], STRANGER), 'NOT_HOST');
  });

  it('案例3：俱樂部代表不可被加為協辦、加自己 COHOST_SELF', async () => {
    const created = await ok<{ cid: string }>(call(handleCpHost, TESTER,
      createInput({ hostType: 'club', hostTeamId: 'club_a', name: '【測試】俱樂部盃' })));
    const cid = created.cid;
    await ok(call(handleCpHost, TESTER, { action: 'publish', cid }));

    await ok(add(cid, ['m1']));

    await adminDb().doc('cpClubs/club_a').set({ repUids: ['tester', 'tester2'] }, { merge: true });

    const o1 = await add(cid, ['tester2']);
    expect(o1.ok).toBe(false);
    if (!o1.ok) {
      expect(o1.error.reason).toBe('COHOST_IS_HOST');
      expect(o1.error.code).toBe('failed-precondition');
      expect(o1.error.params).toEqual({ n: 1 });
    }

    await fails(add(cid, ['tester']), 'COHOST_SELF', 'invalid-argument');
  });

  it('案例4：對象不存在或 restricted 時完全不寫、params 不含 uid', async () => {
    const cid = await setup();

    const o = await add(cid, ['m1', 'nobody']);
    expect(o.ok).toBe(false);
    if (!o.ok) {
      expect(o.error.code).toBe('not-found');
      expect(o.error.reason).toBe('USER_NOT_FOUND');
      expect(o.error.params).toEqual({ n: 2 });
    }
    expect((await staff(cid, 'm1')).exists).toBe(false);
    const comp = await compDoc(cid);
    expect(comp.coHostCount === undefined || comp.coHostCount === 0).toBe(true);
    expect(await outboxDocs()).toHaveLength(0);
    expect(await auditsOf(cid, 'addCoHost')).toHaveLength(0);
    const q = await adminDb().doc('cpHostQuota/tester').get();
    expect(q.get('coHostAdds')).toBeUndefined();

    await adminDb(MAIN).doc('users/m3').set({ displayName: '會員3', isRestricted: true }, { merge: true });
    await adminDb(MAIN).doc('users/m4').set({ displayName: '會員4', restricted: true }, { merge: true });

    for (const uid of ['m3', 'm4']) {
      const r = await add(cid, [uid]);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.reason).toBe('USER_NOT_FOUND');
        expect(r.error.code).toBe('not-found');
        expect(JSON.stringify(r.error.params ?? {})).not.toContain(uid);
      }
    }
  });

  it('案例5：容量上限 4+2、剩餘逐次遞減', async () => {
    const cid = await setup();
    await ok(add(cid, ['m1', 'm2', 'm3', 'm4']));

    const o = await add(cid, ['m5', 'm6']);
    expect(o.ok).toBe(false);
    if (!o.ok) {
      expect(o.error.reason).toBe('COHOST_LIMIT');
      expect(o.error.code).toBe('resource-exhausted');
      expect(o.error.params).toEqual({ max: 5, remaining: 1 });
    }

    await ok(add(cid, ['m5']));
    expect((await compDoc(cid)).coHostCount).toBe(5);

    const o2 = await add(cid, ['m6']);
    expect(o2.ok).toBe(false);
    if (!o2.ok) {
      expect(o2.error.reason).toBe('COHOST_LIMIT');
      expect(o2.error.params).toEqual({ max: 5, remaining: 0 });
    }
  });

  it('案例6：已是協辦不重複寫入；混合 added/already 正確', async () => {
    const cid = await setup();
    await ok(add(cid, ['m1']));
    expect(await outboxDocs()).toHaveLength(1);
    expect(await auditsOf(cid, 'addCoHost')).toHaveLength(1);
    expect((await compDoc(cid)).coHostAddSeq).toBe(1);
    expect((await adminDb().doc('cpHostQuota/tester').get()).get('coHostAdds')).toHaveLength(1);

    const r = await ok<{ added: number; already: number; coHostCount: number }>(add(cid, ['m1']));
    expect(r.added).toBe(0);
    expect(r.already).toBe(1);
    expect(r.coHostCount).toBe(1);
    expect(await outboxDocs()).toHaveLength(1);
    expect(await auditsOf(cid, 'addCoHost')).toHaveLength(1);
    expect((await compDoc(cid)).coHostAddSeq).toBe(1);
    expect((await adminDb().doc('cpHostQuota/tester').get()).get('coHostAdds')).toHaveLength(1);

    const r2 = await ok<{ added: number; already: number }>(add(cid, ['m1', 'm2']));
    expect(r2.added).toBe(1);
    expect(r2.already).toBe(1);
    expect((await compDoc(cid)).coHostAddSeq).toBe(2);
  });

  it('案例7：24 小時速率擋下、管理員不受限、舊紀錄被濾掉', async () => {
    const cid = await setup();
    const ten = Array.from({ length: 10 }, () => Timestamp.fromMillis(Date.now() - 60_000));
    await adminDb().doc('cpHostQuota/tester').set({ coHostAdds: ten }, { merge: true });

    const o = await add(cid, ['m1']);
    expect(o.ok).toBe(false);
    if (!o.ok) {
      expect(o.error.reason).toBe('COHOST_ADD_RATE');
      expect(o.error.code).toBe('resource-exhausted');
      expect(o.error.params).toEqual({ max: 10 });
    }
    expect((await staff(cid, 'm1')).exists).toBe(false);
    expect(await outboxDocs()).toHaveLength(0);

    await ok(add(cid, ['m1'], ADMIN));
    expect((await staff(cid, 'm1')).exists).toBe(true);
    expect((await adminDb().doc('cpHostQuota/admin').get()).exists).toBe(false);

    const oldTen = Array.from({ length: 10 }, () => Timestamp.fromMillis(Date.now() - 25 * 3600_000));
    await adminDb().doc('cpHostQuota/tester').set({ coHostAdds: oldTen }, { merge: true });

    await ok(add(cid, ['m2']));
    const quota = (await adminDb().doc('cpHostQuota/tester').get()).data()!;
    expect(quota.coHostAdds).toHaveLength(1);
  });

  it('案例8：每場累計上限、管理員不受限、already 不計', async () => {
    const cid = await setup();
    await adminDb().doc(`competitions/${cid}`).update({ coHostAddSeq: 20 });

    const o = await add(cid, ['m1']);
    expect(o.ok).toBe(false);
    if (!o.ok) {
      expect(o.error.reason).toBe('COHOST_ADD_COMP_LIMIT');
      expect(o.error.code).toBe('resource-exhausted');
      expect(o.error.params).toEqual({ max: 20 });
    }

    await adminDb().doc(`competitions/${cid}`).update({ coHostAddSeq: 19 });
    const o2 = await add(cid, ['m1', 'm2']);
    expect(o2.ok).toBe(false);
    if (!o2.ok) expect(o2.error.reason).toBe('COHOST_ADD_COMP_LIMIT');

    await adminDb().doc(`competitions/${cid}`).update({ coHostAddSeq: 19 });
    await ok(add(cid, ['m1']));
    expect((await compDoc(cid)).coHostAddSeq).toBe(20);

    await ok(add(cid, ['m2'], ADMIN));
    expect((await compDoc(cid)).coHostAddSeq).toBe(21);

    // 已是協辦不算進累計
    await ok(add(cid, ['m1']));
    expect((await compDoc(cid)).coHostAddSeq).toBe(21);
  });

  it('案例9a：cpHostQuota merge（先建賽A→加協辦→建賽B 不洗掉 coHostAdds）', async () => {
    const cidA = await setup();
    await ok(add(cidA, ['m1']));
    let q = (await adminDb().doc('cpHostQuota/tester').get()).data()!;
    expect(q.coHostAdds).toHaveLength(1);
    expect(q.recentCreates).toHaveLength(1);
    expect(q.activeCids).toHaveLength(1);

    await setup({ name: '【測試】第二盃' });
    q = (await adminDb().doc('cpHostQuota/tester').get()).data()!;
    expect(q.coHostAdds).toHaveLength(1);
    expect(q.recentCreates).toHaveLength(2);
    expect(q.activeCids).toHaveLength(2);
  });

  it('案例9b：cpHostQuota merge（先建賽→加協辦 不洗掉 recentCreates/activeCids）', async () => {
    const cid = await setup();
    let q = (await adminDb().doc('cpHostQuota/tester').get()).data()!;
    expect(q.recentCreates).toHaveLength(1);
    expect(q.activeCids).toHaveLength(1);

    await ok(add(cid, ['m1']));
    q = (await adminDb().doc('cpHostQuota/tester').get()).data()!;
    expect(q.recentCreates).toHaveLength(1);
    expect(q.activeCids).toHaveLength(1);
    expect(q.coHostAdds).toHaveLength(1);
  });

  // 顧問補充條件 2（Opus 審 P2-1）：同一人建俱樂部賽與個人賽，兩個順序都斷言對方欄位還在。
  // 實際寫的是兩份不同文件（個人 cpHostQuota/{uid}、俱樂部 cpHostQuota/t_{teamId}），本案鎖住「互不影響」。
  const createClub = () => ok<{ cid: string }>(call(handleCpHost, TESTER, createInput({ hostType: 'club', hostTeamId: 'club_a', name: '【測試】俱樂部盃' })));
  const createPersonal = (name: string) => ok<{ cid: string }>(call(handleCpHost, TESTER, createInput({ name })));
  const quota = async (id: string) => (await adminDb().doc(`cpHostQuota/${id}`).get()).data();

  it('案例9c：先建個人賽再建俱樂部賽，個人配額 recentCreates／activeCids 保留、俱樂部配額有 lastCreateAt', async () => {
    const p = await createPersonal('【測試】個人盃');
    const before = (await quota('tester'))!;
    expect(before.recentCreates).toHaveLength(1);
    expect(before.activeCids).toEqual([p.cid]);

    await createClub();
    const after = (await quota('tester'))!;
    expect(after.recentCreates).toHaveLength(1);
    expect(after.recentCreates[0].toMillis()).toBe(before.recentCreates[0].toMillis());
    expect(after.activeCids).toEqual([p.cid]);
    expect(after.lastCreateAt).toBeUndefined();
    const club = (await quota('t_club_a'))!;
    expect(club.lastCreateAt).toBeInstanceOf(Timestamp);
    expect(club.recentCreates).toBeUndefined();
  });

  it('案例9d：先建俱樂部賽再建個人賽，俱樂部配額 lastCreateAt 保留、個人配額正常寫入', async () => {
    await createClub();
    const clubBefore = (await quota('t_club_a'))!;
    expect(clubBefore.lastCreateAt).toBeInstanceOf(Timestamp);

    const p = await createPersonal('【測試】個人盃');
    const clubAfter = (await quota('t_club_a'))!;
    expect(clubAfter.lastCreateAt.toMillis()).toBe(clubBefore.lastCreateAt.toMillis());
    expect(clubAfter.recentCreates).toBeUndefined();
    const mine = (await quota('tester'))!;
    expect(mine.recentCreates).toHaveLength(1);
    expect(mine.activeCids).toEqual([p.cid]);
  });

  it('案例10：原本是記分員保留 matchIds 與 memberNo', async () => {
    const cid = await setup();
    const mid = 'mt_' + 'a'.repeat(20);
    await adminDb().doc(`competitions/${cid}/staff/m1`).set({
      roles: ['scorer'], matchIds: [mid], expiresAt: null, memberNo: 4
    });
    await adminDb().doc(`cpMine/m1/items/${cid}`).set({ roles: ['scorer'] }, { merge: true });
    await adminDb().doc(`competitions/${cid}`).update({ staffSeq: 4 });

    await ok(add(cid, ['m1']));

    const s = (await staff(cid, 'm1')).data()!;
    expect(s.roles).toEqual(['coHost', 'scorer']);
    expect(s.matchIds).toEqual([mid]);
    expect(s.memberNo).toBe(4);
    expect((await compDoc(cid)).staffSeq).toBe(4);

    const mine = (await adminDb().doc(`cpMine/m1/items/${cid}`).get()).data()!;
    expect(mine.roles).toEqual(['coHost', 'scorer']);
  });

  it('案例11：已結束、刪除中', async () => {
    const cid = await setup();
    await adminDb().doc(`competitions/${cid}`).update({ endedAt: Timestamp.now() });

    const oT = await add(cid, ['m1']);
    expect(oT.ok).toBe(false);

    const oA = await add(cid, ['m1'], ADMIN);
    expect(oA.ok).toBe(false);
    if (!oA.ok) expect(oA.error.reason).toBe('COMPETITION_ENDED');

    const cid2 = await setup({ name: '【測試】刪除中' });
    await adminDb().doc(`competitions/${cid2}`).update({ deletingAt: Timestamp.now() });
    const oD = await add(cid2, ['m1']);
    expect(oD.ok).toBe(false);
    if (!oD.ok) expect(oD.error.reason).toBe('COMPETITION_DELETING');
  });

  it('案例12：內部期未登記為測試者 COHOST_TARGET_NO_ACCESS；testers 內可加', async () => {
    await resetAll();
    await adminDb(MAIN).doc('users/m1').set({ displayName: '會員1' });

    const cid = await setup();

    const o = await add(cid, ['m1']);
    expect(o.ok).toBe(false);
    if (!o.ok) {
      expect(o.error.reason).toBe('COHOST_TARGET_NO_ACCESS');
      expect(o.error.params).toEqual({ n: 1 });
    }

    await ok(add(cid, ['tester2']));
  });

  it('案例13a：leaveCoHost 完整寫入、撤銷他發出的協辦邀請', async () => {
    const cid = await setup();
    await ok(add(cid, ['m1']));

    const ivId = `iv_${'z'.repeat(20)}`;
    await adminDb().doc(`competitions/${cid}/invites/${ivId}`).set({
      status: 'open', issuer: 'coHost', createdBy: actorHash(cid, 'm1'),
      roles: ['scorer'], matchIds: [], codeHash: 'x',
      expiresAt: Timestamp.fromMillis(Date.now() + DAY)
    });

    const res = await ok<{ cid: string; roles: string[]; deleted: boolean; revokedInviteIds: string[] }>(
      leave(cid, { uid: 'm1' })
    );
    expect(res.cid).toBe(cid);
    expect(res.deleted).toBe(true);
    expect(res.revokedInviteIds).toContain(ivId);

    expect((await staff(cid, 'm1')).exists).toBe(false);
    expect((await compDoc(cid)).coHostCount).toBe(0);
    expect((await adminDb().doc(`competitions/${cid}/invites/${ivId}`).get()).get('status')).toBe('revoked');
    expect((await adminDb().doc(`cpMine/m1/items/${cid}`).get()).exists).toBe(false);

    const audits = await auditsOf(cid, 'leaveCoHost');
    expect(audits).toHaveLength(1);
    expect(audits[0].details.target).toBe(actorHash(cid, 'm1'));
    expect(audits[0].details.revokedInvites).toBe(1);
  });

  it('案例13b：原本記分員的協辦退出後 staff 保留、roles [scorer]、matchIds 不動', async () => {
    const cid = await setup();
    const mid = 'mt_' + 'b'.repeat(20);
    await adminDb().doc(`competitions/${cid}/staff/m2`).set({
      roles: ['scorer'], matchIds: [mid], expiresAt: null, memberNo: 3
    });
    await adminDb().doc(`competitions/${cid}`).update({ staffSeq: 3 });
    await ok(add(cid, ['m2']));

    const res = await ok<{ roles: string[]; deleted: boolean }>(leave(cid, { uid: 'm2' }));
    expect(res.deleted).toBe(false);
    expect(res.roles).toEqual(['scorer']);

    const s = (await staff(cid, 'm2')).data()!;
    expect(s.roles).toEqual(['scorer']);
    expect(s.matchIds).toEqual([mid]);
    expect(s.memberNo).toBe(3);
    expect((await compDoc(cid)).coHostCount).toBe(0);
  });

  it('案例14：下架、取消、結束仍可退出；deletingAt 擋下；非協辦 NOT_COHOST', async () => {
    const cid = await setup();

    await ok(add(cid, ['m1']));
    await adminDb().doc(`competitions/${cid}`).update({ hidden: true });
    await ok(leave(cid, { uid: 'm1' }));

    // 加入要在未下架、未取消、未結束時（openHost 擋），所以每輪先恢復再加、加完才改狀態。
    await adminDb().doc(`competitions/${cid}`).update({ hidden: false });
    await ok(add(cid, ['m1']));
    await adminDb().doc(`competitions/${cid}`).update({ status: 'cancelled' });
    await ok(leave(cid, { uid: 'm1' }));

    await adminDb().doc(`competitions/${cid}`).update({ status: 'published' });
    await ok(add(cid, ['m1']));
    await adminDb().doc(`competitions/${cid}`).update({ endedAt: Timestamp.now() });
    await ok(leave(cid, { uid: 'm1' }));

    // deletingAt → 擋
    await adminDb().doc(`competitions/${cid}`).update({ endedAt: null, deletingAt: Timestamp.now() });
    await fails(leave(cid, { uid: 'm1' }), 'COMPETITION_DELETING');

    // 恢復、非協辦 → NOT_COHOST
    await adminDb().doc(`competitions/${cid}`).update({ deletingAt: null });
    await fails(leave(cid, STRANGER), 'NOT_COHOST');
    await fails(leave(cid, { uid: 'm1' }), 'NOT_COHOST');
  });

  it('案例15：主辦 removeStaff 帶 roles [coHost] 移除直接加入的協辦', async () => {
    const cid = await setup();
    await ok(add(cid, ['m1']));
    expect((await staff(cid, 'm1')).exists).toBe(true);
    expect((await compDoc(cid)).coHostCount).toBe(1);

    await ok(call(handleCpHost, TESTER, {
      action: 'removeStaff', cid, uid: 'm1', roles: ['coHost']
    }));
    expect((await staff(cid, 'm1')).exists).toBe(false);
    expect((await compDoc(cid)).coHostCount).toBe(0);
  });

  it('案例16：ReadMeter 讀取量與耗時（加 5 人）', async () => {
    const cid = await setup();
    const meter = new ReadMeter();
    const t0 = performance.now();
    await ok(add(cid, ['m1', 'm2', 'm3', 'm4', 'm5'], TESTER, makeDeps(0, meter)));
    const elapsed = performance.now() - t0;
    console.log('[cohost] n=5 耗時 ms', Math.round(elapsed), 'reads', meter.reads);
    expect(meter.reads <= 19).toBe(true);
    expect(elapsed < 10_000).toBe(true);
  });

  it('案例17：個資刪除後協辦身分被假名化、稽核 target 已改假名', async () => {
    const cid = await setup();
    await ok(add(cid, ['m1']));

    const res = await ok<{ status: string }>(call(reqRemovalHandler, { uid: 'm1' }, { confirm: 'REMOVE' }));
    if (res.status === 'waiting') {
      await runRemovalJob(makeDeps(), removalJobId('m1'), { maxComps: 5, budgetMs: 40_000 });
    }

    const s = await staff(cid, 'm1');
    if (s.exists) {
      expect(s.get('displayName')).toBeNull();
    }

    const h = actorHash(cid, 'm1');
    const audits = await auditsOf(cid, 'addCoHost');
    // 稽核本身要還在（只改假名），避免清單為空時空泛通過
    expect(audits).toHaveLength(1);
    expect(audits.filter(a => a.details && a.details.target === h)).toHaveLength(0);
    expect(typeof audits[0]!.details.target).toBe('string');
  });

  it('案例18：帳號刪除 cpHostQuota/tester', async () => {
    const cid = await setup();
    await ok(add(cid, ['m1']));
    expect((await adminDb().doc('cpHostQuota/tester').get()).exists).toBe(true);

    await adminDb().doc('cpOwnerConfig/removal').set({ uids: [SUPER_ADMIN.uid] });

    const dr = await ok<{ confirmToken: string }>(
      call(adminHandler, ADMIN, { uid: 'tester', reasonCode: 'account_deleted', dryRun: true })
    );
    await ok(call(adminHandler, SUPER_ADMIN, {
      uid: 'tester', reasonCode: 'account_deleted', dryRun: false, confirmToken: dr.confirmToken
    }));
    expect((await adminDb().doc('cpHostQuota/tester').get()).exists).toBe(false);
  });

  it('案例19：COHOST_MAX 回退相容（count 6 → remaining 為 0、退出後遞減、removeStaff 正常）', async () => {
    const cid = await setup();
    await adminDb().doc(`competitions/${cid}`).update({ coHostCount: 6 });

    const o = await add(cid, ['m1']);
    expect(o.ok).toBe(false);
    if (!o.ok) {
      expect(o.error.reason).toBe('COHOST_LIMIT');
      expect(o.error.params).toEqual({ max: 5, remaining: 0 });
    }

    // 種一位協辦 m2，退出後 coHostCount 遞減
    await adminDb().doc(`competitions/${cid}/staff/m2`).set({
      roles: ['coHost'], matchIds: [], expiresAt: null, memberNo: 2
    });
    await adminDb().doc(`competitions/${cid}`).update({ staffSeq: 2 });
    await ok(leave(cid, { uid: 'm2' }));
    expect((await compDoc(cid)).coHostCount).toBe(5);

    // 主辦 removeStaff 也正常
    await adminDb().doc(`competitions/${cid}/staff/m3`).set({
      roles: ['coHost'], matchIds: [], expiresAt: null, memberNo: 3
    });
    await ok(call(handleCpHost, TESTER, {
      action: 'removeStaff', cid, uid: 'm3', roles: ['coHost']
    }));
    expect((await staff(cid, 'm3')).exists).toBe(false);
  });

  it('案例20：參數驗證 uids 形狀、重複、加自己、多帶欄位', async () => {
    const cid = await setup();
    await fails(add(cid, 'notarray'), 'FIELD_TYPE');
    await fails(add(cid, []), 'FIELD_RANGE');
    await fails(add(cid, ['m1', 'm2', 'm3', 'm4', 'm5', 'm6']), 'FIELD_RANGE');
    await fails(add(cid, ['a/b']), 'BAD_ID');
    await fails(add(cid, ['m1', 'm1']), 'FIELD_DUPLICATE');
    await fails(add(cid, ['tester']), 'COHOST_SELF', 'invalid-argument');

    const o = await call(handleCpHost, TESTER, {
      action: 'addCoHosts', cid, uids: ['m1'], extra: 1
    });
    expect(o.ok).toBe(false);
    if (!o.ok) expect(o.error.reason).toBe('UNKNOWN_FIELD');
  });
});
