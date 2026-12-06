/**
 * 退回籌備（cpHost unpublish）＋再次發布（publishedAt 保留、republishedAt）模擬器測試。
 * 依據：pm-notes/unpublish/review-opus.md「測試清單補強」、P1-1、P2-1 守衛順序；顧問 §3.1311（Q15 ageBasisAt、P2-8）。
 * 報隊資料用 admin SDK 直接造（與 division-remove.test.ts 相同做法），退件經共用工作（cause:'unpublished'）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '../test-rules/_harness.js';
import { newId } from '../src/cp/context.js';
import { handleCpHost } from '../src/cp/host.js';
import { handleCpEntry } from '../src/cp/entry.js';
import {
  ADMIN, DAY, TESTER, TESTER2, TESTER3,
  call, createInput, fails, makeDeps, ok, resetAll
} from './_cp.js';

let cid = '';
let dvId = '';
let dvId2 = '';

type JobOut = { id: string; done: boolean; processed: number } | null;
type UnpubOut = { cid: string; status: string; entries: number; job: JobOut };

const mtId = () => `mt_${Math.random().toString(36).slice(2, 22).padEnd(20, '0')}`;
const compRef = () => adminDb().doc(`competitions/${cid}`);
const comp = async () => (await compRef().get()).data()!;

async function setupHost(over: Record<string, unknown> = {}, who = TESTER) {
  const c = await ok<{ cid: string; dvIds: string[] }>(call(handleCpHost, who, createInput({
    divisions: [
      { name: '成人組', playersOnField: 5, maxTeams: 8, rosterMin: 1, rosterMax: 5 },
      { name: 'U16', playersOnField: 5, maxTeams: 8, rosterMin: 1, rosterMax: 5 }
    ],
    ...over
  })));
  cid = c.cid; dvId = c.dvIds[0]; dvId2 = c.dvIds[1];
  await ok(call(handleCpHost, who, { action: 'publish', cid }));
  return c;
}

type EntrySeed = {
  dvId: string; teamId: string; name?: string; status: 'pending' | 'approved';
  repUid: string; rosterCount?: number; players?: Array<{ uid?: string | null }>;
};

/** 造報隊＋私檔＋roster＋rosterPrivate＋cpMine，並把組別計數加上去。 */
async function seedEntries(specs: EntrySeed[]) {
  const db = adminDb();
  const now = Date.now();
  const firstMatchAt = Timestamp.fromMillis(now + 20 * DAY);
  const items: Array<{ path: string; data: Record<string, unknown> }> = [];
  const reps = new Map<string, string[]>();
  const players = new Map<string, string[]>();
  const counts = new Map<string, { k: number; a: number }>();
  const enIds: string[] = [];
  for (const s of specs) {
    const enId = newId('en');
    enIds.push(enId);
    const ps = s.players ?? [];
    items.push({ path: `competitions/${cid}/entries/${enId}`, data: {
      dvId: s.dvId, teamId: s.teamId, name: s.name ?? '隊伍', teamLogo: null, status: s.status,
      rosterCount: s.rosterCount ?? ps.length, rosterConfirmed: false, unitKey: 'club', regRole: 'rep',
      createdAt: Timestamp.fromMillis(now), updatedAt: Timestamp.fromMillis(now)
    } });
    items.push({ path: `competitions/${cid}/entryPrivate/${enId}`, data: {
      dvId: s.dvId, teamId: s.teamId, registeredByUid: s.repUid, regRole: 'rep',
      contactName: '聯絡人', contactPhone: '0912-000-000', paymentStatus: 'none', reviewNote: null
    } });
    reps.set(s.repUid, [...(reps.get(s.repUid) ?? []), enId]);
    ps.forEach((p, i) => {
      const plId = newId('pl');
      items.push({ path: `competitions/${cid}/roster/${plId}`, data: {
        dvId: s.dvId, enId, plId, displayName: '球員', number: i + 1, isMinor: false, createdAt: Timestamp.fromMillis(now)
      } });
      items.push({ path: `competitions/${cid}/rosterPrivate/${plId}`, data: {
        enId, dvId: s.dvId, teamId: s.teamId, uid: p.uid ?? null, realName: null, isMinor: false, ageEligible: true,
        guardianConsent: null, source: 'rep', addedByUid: null, createdAt: Timestamp.fromMillis(now)
      } });
      if (p.uid) players.set(p.uid, [...(players.get(p.uid) ?? []), plId]);
    });
    const c = counts.get(s.dvId) ?? { k: 0, a: 0 };
    c.k += 1; if (s.status === 'approved') c.a += 1;
    counts.set(s.dvId, c);
  }
  for (const [uid, entryIds] of reps) items.push({ path: `cpMine/${uid}/items/${cid}`, data: {
    cid, name: '賽事名稱', firstMatchAt, category: 'league', roles: ['rep'], host: false, entryIds, plIds: [], hidden: false
  } });
  for (const [uid, plIds] of players) items.push({ path: `cpMine/${uid}/items/${cid}`, data: {
    cid, name: '賽事名稱', firstMatchAt, category: 'league', roles: ['player'], host: false, entryIds: [], plIds, hidden: false
  } });
  for (let i = 0; i < items.length; i += 400) {
    const b = db.batch();
    for (const it of items.slice(i, i + 400)) b.set(db.doc(it.path), it.data);
    await b.commit();
  }
  for (const [d, c] of counts) {
    const s = await db.doc(`competitions/${cid}/divisions/${d}`).get();
    await s.ref.update({
      entryCount: ((s.get('entryCount') as number) ?? 0) + c.k,
      approvedCount: ((s.get('approvedCount') as number) ?? 0) + c.a
    });
  }
  return enIds;
}

async function outbox() {
  const snap = await adminDb().collection('cpOutbox').get();
  return snap.docs.map(d => d.data()).filter(o => o.kind === 'cpEntryWithdrawn');
}
async function audits(action?: string) {
  const snap = await adminDb().collection(`competitions/${cid}/audits`).get();
  return snap.docs.map(d => d.data()).filter(a => !action || a.action === action);
}

/** 失敗的呼叫不得寫任何文件：狀態不變、沒有 unpublish 稽核、沒有工作、報隊仍在。 */
async function expectUntouched(status = 'published', enIds: string[] = []) {
  const c = await comp();
  expect(c.status).toBe(status);
  expect(c.withdrawJob).toBeUndefined();
  expect(c.unpublishedAt).toBeUndefined();
  expect(await audits('unpublish')).toHaveLength(0);
  expect((await adminDb().collection('cpWithdrawJobs').get()).size).toBe(0);
  for (const enId of enIds) {
    expect((await adminDb().doc(`competitions/${cid}/entries/${enId}`).get()).get('status')).not.toBe('withdrawn');
  }
}

const unpub = (who = TESTER, deps = makeDeps(), extra: Record<string, unknown> = {}) =>
  call(handleCpHost, who, { action: 'unpublish', cid, ack: true, ...extra }, deps);

describe('退回籌備 unpublish', () => {
  beforeEach(async () => {
    await resetAll();
    await adminDb().doc('cpConfig/launch').set({ ageNoLimitSkip: true, bannedWords: [] }, { merge: true });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('U1：主辦退回 published → draft；報隊全退件（cause/jobId）、計數歸零、名單與私檔刪除、報隊者與球員 cpMine 移除、主辦 cpMine 保留；同一人多隊只一封信（P3-1）；稽核無 uid；ageBasisAt 清空', async () => {
    await setupHost();
    const firstPublishedAt = (await comp()).publishedAt;
    expect(firstPublishedAt).toBeTruthy();
    await compRef().update({ ageBasisAt: Timestamp.fromMillis(Date.now() + 20 * DAY) });
    const hostMineBefore = await adminDb().doc(`cpMine/${TESTER.uid}/items/${cid}`).get();
    expect(hostMineBefore.exists).toBe(true);
    const enIds = await seedEntries([
      { dvId, teamId: 'club_1', status: 'approved', repUid: 'rep1', players: [{ uid: 'puid_a' }, { uid: 'puid_b' }, { uid: null }] },
      { dvId: dvId2, teamId: 'club_2', status: 'pending', repUid: 'rep1' },
      { dvId, teamId: 'club_3', status: 'pending', repUid: 'rep2' }
    ]);

    const r = await ok<UnpubOut>(unpub());
    expect(r.cid).toBe(cid);
    expect(r.status).toBe('draft');
    expect(r.entries).toBe(3);
    expect(r.job?.done).toBe(true);

    const c = await comp();
    expect(c.status).toBe('draft');
    expect(c.statusReason).toBeNull();
    expect(c.unpublishedAt).toBeTruthy();
    expect(c.ageBasisAt).toBeNull();
    expect(c.withdrawJob).toBeUndefined();
    expect(c.publishedAt.toMillis()).toBe(firstPublishedAt.toMillis());

    for (const enId of enIds) {
      const e = (await adminDb().doc(`competitions/${cid}/entries/${enId}`).get()).data()!;
      expect(e.status).toBe('withdrawn');
      expect(e.withdrawCause).toBe('unpublished');
      expect(e.withdrawJobId).toBe(r.job!.id);
      expect(e.rosterCount).toBe(0);
    }
    for (const d of [dvId, dvId2]) {
      const dv = (await adminDb().doc(`competitions/${cid}/divisions/${d}`).get()).data()!;
      expect(dv.entryCount).toBe(0);
      expect(dv.approvedCount ?? 0).toBe(0);
      expect(dv.removingAt).toBeUndefined();
    }
    expect((await adminDb().collection(`competitions/${cid}/roster`).get()).size).toBe(0);
    expect((await adminDb().collection(`competitions/${cid}/rosterPrivate`).get()).size).toBe(0);
    for (const u of ['rep1', 'rep2', 'puid_a', 'puid_b']) {
      expect((await adminDb().doc(`cpMine/${u}/items/${cid}`).get()).exists, `${u} cpMine 應移除`).toBe(false);
    }
    expect((await adminDb().doc(`cpMine/${TESTER.uid}/items/${cid}`).get()).exists, '主辦 cpMine 應保留').toBe(true);

    const ob = await outbox();
    expect(ob).toHaveLength(2);
    expect(new Set(ob.map(o => o.toUid))).toEqual(new Set(['rep1', 'rep2']));
    for (const o of ob) {
      expect(o.cause).toBe('unpublished');
      expect(o.channels).toEqual(['inbox']);
      expect(o.cid).toBe(cid);
    }

    const un = await audits('unpublish');
    expect(un).toHaveLength(1);
    expect(un[0].details).toEqual({ from: 'published', entries: 3 });
    expect(un[0].actorIsAdmin).toBe(false);
    expect(un[0].expireAt).toBeTruthy();
    const done = await audits('withdrawJobDone');
    expect(done).toHaveLength(1);
    expect(done[0].details).toEqual({ cause: 'unpublished', processed: 3 });
    const json = JSON.stringify([...un, ...done].map(a => a.details));
    for (const u of ['rep1', 'rep2', 'puid_a', 'tester']) expect(json).not.toContain(u);

    // 完成後客戶端重送（P3-5）→ STATUS_TRANSITION from draft，不重寫
    const again = await unpub();
    expect(again.ok).toBe(false);
    if (!again.ok) {
      expect(again.error.reason).toBe('STATUS_TRANSITION');
      expect(again.error.params).toEqual({ from: 'draft', to: 'draft' });
    }
    expect(await outbox()).toHaveLength(2);
    expect(await audits('unpublish')).toHaveLength(1);

    // draft 期間不能報隊
    await fails(call(handleCpEntry, TESTER, {
      action: 'registerEntry', cid, dvId, teamId: 'club_a', contactName: '代表乙', contactPhone: '0912-000-000'
    }), 'COMPETITION_NOT_OPEN');
  });

  it('U2：沒有報隊 → 不建工作（job:null）、stateVersion +1、稽核 entries:0、沒有站內信', async () => {
    await setupHost();
    const before = (await comp()).stateVersion as number;
    const r = await ok<UnpubOut>(unpub());
    expect(r.job).toBeNull();
    expect(r.entries).toBe(0);
    const c = await comp();
    expect(c.status).toBe('draft');
    expect(c.stateVersion).toBe(before + 1);
    expect((await adminDb().collection('cpWithdrawJobs').get()).size).toBe(0);
    expect((await audits('unpublish'))[0].details).toEqual({ from: 'published', entries: 0 });
    expect(await outbox()).toHaveLength(0);
  });

  it('U3：延期中退回 → draft、statusReason 清空；再次發布直接變 published（P3-8，不回 postponed）；publishedAt 不變、有 republishedAt、稽核 republish:true', async () => {
    await setupHost();
    const c0 = await comp();
    expect(c0.republishedAt).toBeUndefined();
    const pub0 = await audits('publish');
    expect(pub0).toHaveLength(1);
    expect(pub0[0].details).toEqual({});
    await ok(call(handleCpHost, TESTER, { action: 'setStatus', cid, status: 'postponed', reason: '場地整修' }));
    await ok<UnpubOut>(unpub());
    const c1 = await comp();
    expect(c1.status).toBe('draft');
    expect(c1.statusReason).toBeNull();
    expect((await audits('unpublish'))[0].details).toEqual({ from: 'postponed', entries: 0 });

    await ok(call(handleCpHost, TESTER, { action: 'publish', cid }));
    const c2 = await comp();
    expect(c2.status).toBe('published');
    expect(c2.statusReason).toBeNull();
    expect(c2.publishedAt.toMillis()).toBe(c0.publishedAt.toMillis());
    expect(c2.republishedAt).toBeTruthy();
    const pubs = await audits('publish');
    expect(pubs).toHaveLength(2);
    expect(pubs.filter(a => (a.details as Record<string, unknown>).republish === true)).toHaveLength(1);
  });

  it('U4：再次發布時報名截止已過 → REG_CLOSED（publishedAt、status 不變）', async () => {
    await setupHost();
    await ok<UnpubOut>(unpub());
    await fails(call(handleCpHost, TESTER, { action: 'publish', cid }, makeDeps(11 * DAY)), 'REG_CLOSED');
    const c = await comp();
    expect(c.status).toBe('draft');
    expect(c.republishedAt).toBeUndefined();
  });

  it('U5：權限：協辦、外人、俱樂部前代表 → NOT_PRIMARY_HOST 且不寫任何文件；管理員可以', async () => {
    await setupHost();
    const enIds = await seedEntries([{ dvId, teamId: 'club_1', status: 'pending', repUid: 'rep1' }]);
    await adminDb().doc(`competitions/${cid}/staff/${TESTER2.uid}`).set({ roles: ['coHost'] });
    await fails(unpub(TESTER2), 'NOT_PRIMARY_HOST', 'permission-denied');
    await fails(unpub(TESTER3), 'NOT_PRIMARY_HOST', 'permission-denied');
    await expectUntouched('published', enIds);
    const r = await ok<UnpubOut>(unpub(ADMIN));
    expect(r.job?.done).toBe(true);
    const a = await audits('unpublish');
    expect(a[0].actorIsAdmin).toBe(true);
  });

  it('U5b：俱樂部賽事只認現任代表；換代表後原代表 → NOT_PRIMARY_HOST，新代表可以', async () => {
    const c = await ok<{ cid: string }>(call(handleCpHost, TESTER, createInput({ hostType: 'club', hostTeamId: 'club_a' })));
    cid = c.cid;
    await ok(call(handleCpHost, TESTER, { action: 'publish', cid }));
    await adminDb().doc('cpClubs/club_a').update({ repUids: [TESTER3.uid] });
    await fails(unpub(TESTER), 'NOT_PRIMARY_HOST');
    await expectUntouched();
    await ok<UnpubOut>(unpub(TESTER3));
    expect((await comp()).status).toBe('draft');
  });

  it('U6：名單已鎖定 → ROSTERS_LOCKED（P1-1，管理員也擋），不寫任何文件', async () => {
    await setupHost();
    const enIds = await seedEntries([{ dvId, teamId: 'club_1', status: 'approved', repUid: 'rep1' }]);
    await compRef().update({ rostersLockedAt: Timestamp.fromMillis(Date.now()) });
    await fails(unpub(), 'ROSTERS_LOCKED');
    await fails(unpub(ADMIN), 'ROSTERS_LOCKED');
    await expectUntouched('published', enIds);
  });

  it('U7：首場時間已到 → COMPETITION_STARTED（管理員也擋）', async () => {
    await setupHost();
    await fails(unpub(TESTER, makeDeps(20 * DAY + 60_000)), 'COMPETITION_STARTED');
    await fails(unpub(ADMIN, makeDeps(20 * DAY + 60_000)), 'COMPETITION_STARTED');
    await expectUntouched();
  });

  it('U8：有 live 場次 → COMPETITION_STARTED（管理員也擋）；只有 scheduled 場次可以退回', async () => {
    await setupHost();
    const live = mtId();
    await adminDb().doc(`competitions/${cid}/matches/${live}`).set({ divisionId: dvId, status: 'live' });
    await fails(unpub(), 'COMPETITION_STARTED');
    await fails(unpub(ADMIN), 'COMPETITION_STARTED');
    await expectUntouched();
    await adminDb().doc(`competitions/${cid}/matches/${live}`).update({ status: 'scheduled' });
    await ok<UnpubOut>(unpub());
  });

  it('U9：cancelled、draft（沒有工作）→ STATUS_TRANSITION；endedAt → COMPETITION_CLOSED', async () => {
    await setupHost();
    await ok(call(handleCpHost, TESTER, { action: 'setStatus', cid, status: 'cancelled', reason: '颱風' }));
    await fails(unpub(), 'STATUS_TRANSITION', 'failed-precondition');
    await expectUntouched('cancelled');

    const d = await ok<{ cid: string }>(call(handleCpHost, TESTER, createInput()));
    cid = d.cid;
    await fails(unpub(), 'STATUS_TRANSITION');
    await expectUntouched('draft');

    await setupHost();
    await compRef().update({ endedAt: Timestamp.fromMillis(Date.now()) });
    await fails(unpub(ADMIN), 'COMPETITION_CLOSED');
    await expectUntouched();
  });

  it('U10：下架中主辦 → COMPETITION_HIDDEN，管理員放行', async () => {
    await setupHost();
    await compRef().update({ hidden: true });
    await fails(unpub(), 'COMPETITION_HIDDEN');
    await expectUntouched();
    await ok<UnpubOut>(unpub(ADMIN));
    expect((await comp()).status).toBe('draft');
  });

  it('U11：刪除中 → COMPETITION_DELETING；其他 cause 的工作 → WITHDRAW_IN_PROGRESS；沒帶 ack／ack:false → ACK_REQUIRED', async () => {
    await setupHost();
    await fails(call(handleCpHost, TESTER, { action: 'unpublish', cid }), 'ACK_REQUIRED', 'invalid-argument');
    await fails(unpub(TESTER, makeDeps(), { ack: false }), 'ACK_REQUIRED', 'invalid-argument');
    await fails(call(handleCpHost, TESTER, { action: 'unpublish', cid, ack: true, extra: 1 }), 'UNKNOWN_FIELD');
    await expectUntouched();

    await compRef().update({ withdrawJob: { id: 'job_x', cause: 'divisionRemoved', dvIds: [dvId] } });
    await fails(unpub(), 'WITHDRAW_IN_PROGRESS');
    await compRef().update({ withdrawJob: { id: 'job_y', cause: 'unpublished', dvIds: [] } });
    // 賽事仍是 published 時，cause 相同也不當冪等（狀態不符）
    await fails(unpub(), 'WITHDRAW_IN_PROGRESS');

    await compRef().update({ withdrawJob: null, deletingAt: Timestamp.fromMillis(Date.now()) });
    await fails(unpub(), 'COMPETITION_DELETING');
  });

  it('U12：冪等續跑：第 2 批失敗 → done:false；工作中協辦仍只拿 NOT_PRIMARY_HOST、publish 被 WITHDRAW_IN_PROGRESS 擋；再按一次 unpublish 續跑完成，站內信不重不漏、unpublish 稽核只有一筆', async () => {
    await setupHost();
    const reps = ['rep1', 'rep2', 'rep3', 'rep4', 'rep1', 'rep2'];
    await seedEntries(reps.map((u, i) => ({ dvId, teamId: `club_${i}`, status: 'pending' as const, repUid: u, rosterCount: 40 })));
    const bad = { ...makeDeps(), testHooks: { withdrawBatch: async (n: number) => { if (n === 2) throw new Error('boom'); } } };
    const r1 = await ok<UnpubOut>(unpub(TESTER, bad));
    expect(r1.job?.done).toBe(false);
    const c1 = await comp();
    expect(c1.status).toBe('draft');
    expect(c1.withdrawJob?.cause).toBe('unpublished');
    const sv = c1.stateVersion;

    await adminDb().doc(`competitions/${cid}/staff/${TESTER2.uid}`).set({ roles: ['coHost'] });
    await fails(unpub(TESTER2), 'NOT_PRIMARY_HOST');
    await fails(call(handleCpHost, TESTER, { action: 'publish', cid }), 'WITHDRAW_IN_PROGRESS');
    expect((await comp()).stateVersion).toBe(sv);

    const r2 = await ok<UnpubOut>(unpub());
    expect(r2.job?.id).toBe(r1.job?.id);
    expect(r2.job?.done).toBe(true);
    const all = await adminDb().collection(`competitions/${cid}/entries`).get();
    for (const d of all.docs) expect(d.get('status')).toBe('withdrawn');
    const ob = await outbox();
    expect(ob).toHaveLength(4);
    expect(new Set(ob.map(o => o.toUid)).size).toBe(4);
    expect(await audits('unpublish')).toHaveLength(1);
    expect(await audits('withdrawJobDone')).toHaveLength(1);
    expect((await comp()).withdrawJob).toBeUndefined();
  });

  it('U13：多批：12 隊 × 40 人（有 uid）→ 多批完成、工作文件結束、名單與球員 cpMine 全清', async () => {
    await setupHost();
    const specs: EntrySeed[] = [];
    for (let i = 0; i < 12; i++) {
      specs.push({
        dvId: i % 2 ? dvId : dvId2, teamId: `club_${i}`, status: 'approved', repUid: `rep_${i}`,
        players: Array.from({ length: 40 }, (_, j) => ({ uid: j < 2 ? `p_${i}_${j}` : null }))
      });
    }
    await seedEntries(specs);
    const batches: number[] = [];
    const deps = { ...makeDeps(), testHooks: { withdrawBatch: async (n: number) => { batches.push(n); } } };
    const r = await ok<UnpubOut>(unpub(TESTER, deps));
    expect(r.job?.done).toBe(true);
    expect(r.job?.processed).toBe(12);
    // 每批預算 420（3×40+3=123 → 每批 3 隊）：4 批退件＋1 批收尾
    expect(batches.length).toBeGreaterThanOrEqual(5);
    expect((await adminDb().collection(`competitions/${cid}/rosterPrivate`).get()).size).toBe(0);
    expect((await adminDb().collection(`competitions/${cid}/roster`).get()).size).toBe(0);
    expect((await adminDb().doc(`cpMine/p_3_1/items/${cid}`).get()).exists).toBe(false);
    expect((await adminDb().doc(`cpWithdrawJobs/${r.job!.id}`).get()).get('status')).toBe('done');
    expect(await outbox()).toHaveLength(12);
  });

  it('U14：被退回籌備退件 3 次的隊，再次發布後重報不被 ENTRY_RETRY_LIMIT 擋', async () => {
    await setupHost();
    for (let round = 0; round < 3; round++) {
      await seedEntries([{ dvId, teamId: 'club_a', status: 'pending', repUid: TESTER.uid }]);
      await ok<UnpubOut>(unpub());
      await ok(call(handleCpHost, TESTER, { action: 'publish', cid }));
    }
    const withdrawn = await adminDb().collection(`competitions/${cid}/entries`).where('withdrawCause', '==', 'unpublished').get();
    expect(withdrawn.size).toBe(3);
    const r = await ok<{ enId: string }>(call(handleCpEntry, TESTER, {
      action: 'registerEntry', cid, dvId, teamId: 'club_a', contactName: '代表乙', contactPhone: '0912-000-000'
    }));
    expect(r.enId).toBeTruthy();
  });
});
