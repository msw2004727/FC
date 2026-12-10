/**
 * 組別編輯／收緊／鎖定（E8～E13、E22、附加驗證）。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { adminDb } from '../test-rules/_harness.js';
import { newId } from '../src/cp/context.js';
import { handleCpEntry } from '../src/cp/entry.js';
import { handleCpHost } from '../src/cp/host.js';
import { runWithdrawJob } from '../src/cp/withdraw-job.js';
import {
  ADMIN, DAY, MAIN, STRANGER, TESTER, TESTER2, alignQuota, call, createInput, makeDeps, ok, resetAll, scanAll,
} from './_cp.js';

function div(name: string, over: Record<string, unknown> = {}) {
  return { name, playersOnField: 5, maxTeams: 4, rosterMin: 1, rosterMax: 5, ...over };
}

function legalUpdate(d: any, over: Record<string, unknown> = {}) {
  const playersOnField = (over.playersOnField as number) ?? d.playersOnField ?? 5;
  const maxTeams = (over.maxTeams as number) ?? d.maxTeams ?? 4;
  const rosterMax = Math.max((over.rosterMax as number) ?? d.rosterMax ?? 5, playersOnField);
  const rosterMin = Math.min((over.rosterMin as number) ?? d.rosterMin ?? 1, rosterMax);
  return { ...d, ...over, playersOnField, maxTeams, rosterMin, rosterMax };
}

async function createComp(who: typeof ADMIN | typeof TESTER | typeof TESTER2 | typeof STRANGER, over: Record<string, unknown> = {}) {
  const c = await ok<{ cid: string; dvIds: string[] }>(call(handleCpHost, who, createInput(over)));
  await ok(call(handleCpHost, who, { action: 'publish', cid: c.cid }));
  return c;
}

async function divisionInputs(cid: string): Promise<any[]> {
  const snap = await adminDb().collection(`competitions/${cid}/divisions`).get();
  const docs = snap.docs.sort((a, b) => (a.get('order') ?? 0) - (b.get('order') ?? 0));
  return docs.map(d => ({
    dvId: d.id,
    name: d.get('name'),
    playersOnField: d.get('playersOnField'),
    maxTeams: d.get('maxTeams'),
    rosterMin: d.get('rosterMin'),
    rosterMax: d.get('rosterMax'),
    minAge: d.get('minAge') ?? null,
    maxAge: d.get('maxAge') ?? null,
    requireRealName: d.get('requireRealName') ?? false,
    feePerTeam: d.get('feePerTeam') ?? 0,
  }));
}

async function makeEntry(cid: string, dvId: string, entryOver: any = {}, privOver: any = {}) {
  const enId = newId('en');
  const now = new Date();
  const e = {
    dvId, teamId: 'club_a', name: 'A隊', teamLogo: null, status: 'approved',
    rosterCount: 1, rosterConfirmed: true, unitKey: 'club', regRole: 'rep',
    createdAt: now, updatedAt: now, ...entryOver,
  };
  await adminDb().doc(`competitions/${cid}/entries/${enId}`).set(e);
  const p = {
    dvId, teamId: 'club_a', registeredByUid: 'tester', regRole: 'rep',
    contactName: '聯絡人', contactPhone: '0912-000-000', paymentStatus: 'none', reviewNote: null, ...privOver,
  };
  await adminDb().doc(`competitions/${cid}/entryPrivate/${enId}`).set(p);
  return enId;
}

async function makeRoster(cid: string, dvId: string, enId: string, over: any = {}) {
  const plId = newId('pl');
  const base = {
    enId, dvId, teamId: 'club_a', uid: null, name: '球員', realName: null, isMinor: false,
    displayName: '球員', ageRuleVer: 0, ...over,
  };
  await adminDb().doc(`competitions/${cid}/roster/${plId}`).set(base);
  await adminDb().doc(`competitions/${cid}/rosterPrivate/${plId}`).set(base);
  return plId;
}

async function syncDivisionCounts(cid: string, dvId: string) {
  const entries = await adminDb().collection(`competitions/${cid}/entries`).where('dvId', '==', dvId).get();
  let entryCount = 0;
  let approvedCount = 0;
  entries.forEach(d => {
    entryCount++;
    if (d.get('status') === 'approved') approvedCount++;
  });
  await adminDb().doc(`competitions/${cid}/divisions/${dvId}`).update({ entryCount, approvedCount });
}

async function firstMatchMs(cid: string): Promise<number> {
  const d = await adminDb().doc(`competitions/${cid}`).get();
  return d.get('firstMatchAt').toMillis() as number;
}

function birthdayForAge(n: number, firstMatchMs: number) {
  const d = new Date(firstMatchMs + 8 * 3600_000);
  return `${d.getUTCFullYear() - n}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}`;
}

async function outboxDocs(): Promise<any[]> {
  const snap = await adminDb().collection('cpOutbox').get();
  return snap.docs.map(d => d.data());
}

async function withdrawJobs(cid: string): Promise<any[]> {
  const snap = await adminDb().collection('cpWithdrawJobs').where('cid', '==', cid).get();
  return snap.docs.map(d => d.data());
}

async function failsWith(p: Promise<any>, reason: string, params?: any, code?: string) {
  const out = await p;
  expect(out.ok, `預期 ${reason} 卻成功`).toBe(false);
  if (!out.ok) {
    expect(out.error.reason).toBe(reason);
    if (code) expect(out.error.code).toBe(code);
    if (params !== undefined) expect(out.error.params).toEqual(params);
  }
}

async function findUpdateAudit(cid: string): Promise<any | null> {
  const db = adminDb();
  const paths = [`competitions/${cid}/auditLogs`, `competitions/${cid}/audits`, `competitions/${cid}/audit`, 'cpAudit', 'auditLogs'];
  for (const p of paths) {
    const snap = await db.collection(p).get().catch(() => null);
    if (!snap) continue;
    for (const d of snap.docs) {
      const data = d.data() as any;
      const details = data.details ?? data.detail;
      if (details && Array.isArray(details.tightened)) return data;
    }
  }
  const compRef = db.doc(`competitions/${cid}`);
  const cols = await compRef.listCollections();
  for (const c of cols) {
    if (!/audit/i.test(c.id)) continue;
    const snap = await c.get();
    for (const d of snap.docs) {
      const data = d.data() as any;
      const details = data.details ?? data.detail;
      if (details && Array.isArray(details.tightened)) return data;
    }
  }
  return null;
}

describe('組別編輯／收緊／鎖定', () => {
  beforeEach(async () => {
    await resetAll();
    await adminDb().doc('cpConfig/launch').set({ ageNoLimitSkip: true }, { merge: true });
  });

  it('E8：收緊年齡 dryRun 預覽、ack 必填、成功後標記與通知', async () => {
    const { cid, dvIds } = await createComp(ADMIN, {
      divisions: [div('成人組'), div('其他組')],
    });
    const dv = dvIds[0];

    const enA = await makeEntry(cid, dv, { name: 'A隊', rosterCount: 3, rosterConfirmed: true, status: 'approved' }, { registeredByUid: 'tester' });
    const enB = await makeEntry(cid, dv, { name: 'B隊', rosterCount: 0, rosterConfirmed: false, status: 'approved' }, { registeredByUid: 'tester2' });
    await makeRoster(cid, dv, enA, { name: '王小明', realName: '王小明', uid: 'u1' });
    await makeRoster(cid, dv, enA, { name: '球員二', realName: '球員二', uid: 'u2' });
    await makeRoster(cid, dv, enA, { name: '球員三', realName: '球員三', uid: 'u3' });
    await syncDivisionCounts(cid, dv);

    const beforeDv = await adminDb().doc(`competitions/${cid}/divisions/${dv}`).get();
    const beforeMaxAge = beforeDv.get('maxAge') ?? null;

    let divs = await divisionInputs(cid);
    divs = divs.map(d => d.dvId === dv ? { ...d, minAge: null, maxAge: 15 } : d);

    const dry = await ok<any>(call(handleCpHost, ADMIN, { action: 'update', cid, divisions: divs, dryRun: true }));
    expect(dry.dryRun).toBe(true);
    expect(dry.affected).toHaveLength(1);
    expect(dry.affected[0]).toMatchObject({ dvId: dv, enId: enA, name: 'A隊', players: 3 });

    const afterDryDv = await adminDb().doc(`competitions/${cid}/divisions/${dv}`).get();
    expect(afterDryDv.get('maxAge') ?? null).toBe(beforeMaxAge);
    expect(afterDryDv.get('ageRuleVer') ?? 0).toBe(0);
    expect(await withdrawJobs(cid)).toHaveLength(0);
    expect((await adminDb().doc(`competitions/${cid}`).get()).get('withdrawJob')).toBeUndefined();
    expect(await outboxDocs()).toHaveLength(0);

    await failsWith(call(handleCpHost, ADMIN, { action: 'update', cid, divisions: divs }), 'TIGHTEN_ACK_REQUIRED', { teams: 1 });
    expect(await withdrawJobs(cid)).toHaveLength(0);
    expect((await adminDb().doc(`competitions/${cid}/divisions/${dv}`).get()).get('ageRuleVer') ?? 0).toBe(0);

    const res = await ok<any>(call(handleCpHost, ADMIN, { action: 'update', cid, divisions: divs, ackAffected: true }));
    expect(res.job?.done).toBe(true);

    const dvAfter = await adminDb().doc(`competitions/${cid}/divisions/${dv}`).get();
    expect(dvAfter.get('ageRuleVer')).toBe(1);
    expect(dvAfter.get('maxAge')).toBe(15);

    const eA = await adminDb().doc(`competitions/${cid}/entries/${enA}`).get();
    expect(eA.get('fixNeeded')).toBe(true);
    expect(eA.get('rosterConfirmed')).toBe(false);
    const eB = await adminDb().doc(`competitions/${cid}/entries/${enB}`).get();
    expect(eB.get('fixNeeded')).toBeUndefined();

    const outs = await outboxDocs();
    expect(outs).toHaveLength(1);
    expect(outs[0].kind).toBe('cpRosterNeedsFix');
    expect(outs[0].channels).toEqual(['inbox']);
    expect(outs[0].toUid).toBe('tester');
    expect(JSON.stringify(outs[0])).not.toContain('王小明');

    expect((await adminDb().doc(`competitions/${cid}`).get()).get('withdrawJob')).toBeUndefined();
    const jobs = await withdrawJobs(cid);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].status).toBe('done');

    const audit = await findUpdateAudit(cid);
    expect(audit).toBeTruthy();
    expect(audit.details.tightened).toContain(dv);
    expect(audit.details.affected).toBe(1);
  });

  it('E9：收緊後 confirmRoster／recheckRosterAge／代表移除後確認成功；生日不入庫', async () => {
    const { cid, dvIds } = await createComp(ADMIN, {
      divisions: [div('年齡組'), div('無限制組')],
    });
    const dvAge = dvIds[0];
    const dvFree = dvIds[1];

    let divs = await divisionInputs(cid);
    divs = divs.map(d => d.dvId === dvAge ? { ...d, minAge: 18, maxAge: 60 } : d);
    await ok(call(handleCpHost, ADMIN, { action: 'update', cid, divisions: divs }));
    expect((await adminDb().doc(`competitions/${cid}/divisions/${dvAge}`).get()).get('ageRuleVer')).toBe(1);

    const firstMs = await firstMatchMs(cid);
    const bOk = birthdayForAge(30, firstMs);
    const bMinor = birthdayForAge(10, firstMs);
    const bBad = birthdayForAge(70, firstMs);

    const en = await makeEntry(cid, dvAge, { name: '年齡隊', rosterCount: 4, rosterConfirmed: false, status: 'approved' }, { registeredByUid: 'tester' });
    await syncDivisionCounts(cid, dvAge);

    await adminDb(MAIN).doc('users/uAdultOk').set({ displayName: '符合者', birthday: bOk, teamIds: ['club_a'] }, { merge: true });
    await adminDb(MAIN).doc('users/uMinor').set({ displayName: '未成年', birthday: bMinor, teamIds: ['club_a'] }, { merge: true });
    await adminDb(MAIN).doc('users/uAdultBad').set({ displayName: '不符者', birthday: bBad, teamIds: ['club_a'] }, { merge: true });

    const plOk = await makeRoster(cid, dvAge, en, { uid: 'uAdultOk', name: '符合者', realName: '符合者', isMinor: false, ageRuleVer: 0 });
    const plMinor = await makeRoster(cid, dvAge, en, { uid: 'uMinor', name: '未成年', realName: '未成年', isMinor: false, ageRuleVer: 0 });
    const plBad = await makeRoster(cid, dvAge, en, { uid: 'uAdultBad', name: '不符者', realName: '不符者', isMinor: false, ageRuleVer: 0 });
    const plProxy = await makeRoster(cid, dvAge, en, { uid: null, name: '代填', realName: '代填', isMinor: false, ageRuleVer: 0 });

    await failsWith(call(handleCpEntry, TESTER, { action: 'confirmRoster', cid, enId: en }), 'ROSTER_NEEDS_FIX', { reason: 'age', players: 4 });
    await failsWith(call(handleCpEntry, TESTER2, { action: 'recheckRosterAge', cid, enId: en }), 'NOT_CLUB_REP', undefined, 'permission-denied');

    const rr = await ok<any>(call(handleCpEntry, TESTER, { action: 'recheckRosterAge', cid, enId: en }));
    expect(rr.updated).toBe(1);
    expect(rr.needsProxy).toHaveLength(3);
    expect(new Set(rr.needsProxy)).toEqual(new Set([plMinor, plBad, plProxy]));

    const privOk = await adminDb().doc(`competitions/${cid}/rosterPrivate/${plOk}`).get();
    expect(privOk.get('ageRuleVer')).toBe(1);
    expect(privOk.get('ageEligible')).toBe(true);

    const resText = JSON.stringify(rr);
    expect(resText).not.toContain(bOk);
    expect(resText).not.toContain(bMinor);
    expect(resText).not.toContain(bBad);

    const enFree = await makeEntry(cid, dvFree, { name: '無限制隊', rosterCount: 1, rosterConfirmed: true, status: 'approved' }, { registeredByUid: 'tester' });
    await syncDivisionCounts(cid, dvFree);
    await makeRoster(cid, dvFree, enFree, { uid: 'uFree', name: '自由球員', realName: '自由球員', isMinor: false, ageRuleVer: 0 });
    const rrFree = await ok<any>(call(handleCpEntry, TESTER, { action: 'recheckRosterAge', cid, enId: enFree }));
    expect(rrFree).toEqual({ cid, enId: enFree, updated: 0, needsProxy: [] });

    for (const plId of [plMinor, plBad, plProxy]) {
      await ok(call(handleCpEntry, TESTER, { action: 'leaveRoster', cid, plId }));
    }
    const eAfterLeave = await adminDb().doc(`competitions/${cid}/entries/${en}`).get();
    expect(eAfterLeave.get('rosterCount')).toBe(1);

    await ok(call(handleCpEntry, TESTER, { action: 'confirmRoster', cid, enId: en }));
    const eConfirmed = await adminDb().doc(`competitions/${cid}/entries/${en}`).get();
    expect(eConfirmed.get('fixNeeded')).toBe(false);
    expect(eConfirmed.get('rosterConfirmed')).toBe(true);

    const bMinorOk = birthdayForAge(20, firstMs);
    await adminDb(MAIN).doc('users/uMinorOk').set({ displayName: '未成年已同意', birthday: bMinorOk, teamIds: ['club_a'] }, { merge: true });
    const enMinorOk = await makeEntry(cid, dvAge, { name: '已同意隊', rosterCount: 1, rosterConfirmed: false, status: 'approved' }, { registeredByUid: 'tester' });
    await syncDivisionCounts(cid, dvAge);
    const plMinorOk = await makeRoster(cid, dvAge, enMinorOk, {
      uid: 'uMinorOk', name: '未成年已同意', realName: '王○明', isMinor: true, guardianConsent: true, ageRuleVer: 0,
    });
    const rrMinorOk = await ok<any>(call(handleCpEntry, TESTER, { action: 'recheckRosterAge', cid, enId: enMinorOk }));
    expect(rrMinorOk.updated).toBe(1);
    expect(rrMinorOk.needsProxy).toEqual([]);
    const privMinorOk = await adminDb().doc(`competitions/${cid}/rosterPrivate/${plMinorOk}`).get();
    expect(privMinorOk.get('ageRuleVer')).toBe(1);
    expect(privMinorOk.get('ageEligible')).toBe(true);

    const hits = await scanAll(
      [`competitions/${cid}/rosterPrivate`, `competitions/${cid}/roster`, `competitions/${cid}/entries`, 'cpOutbox'],
      (k, v) => /birth/i.test(k) || (typeof v === 'string' && [bOk, bMinor, bBad, bMinorOk].includes(v)),
    );
    expect(hits).toEqual([]);
  });

  it('E9c：recheckRosterAge 賽事庫讀取失敗 → INTERNAL，不被誤報成 MAIN_DB_UNAVAILABLE', async () => {
    const { cid, dvIds } = await createComp(ADMIN, { divisions: [div('年齡組')] });
    const en = await makeEntry(cid, dvIds[0], { name: '隊', rosterCount: 0, rosterConfirmed: false, status: 'approved' }, { registeredByUid: 'tester' });
    const base = makeDeps();
    const realDb = base.db;
    const brokenDb = new Proxy(realDb, {
      get(t, k, r) {
        if (k === 'collection') {
          return (path: string) => path.endsWith('/rosterPrivate')
            ? { where: () => ({ limit: () => ({ get: async () => { throw new Error('boom'); } }) }) }
            : t.collection(path);
        }
        const v = Reflect.get(t, k, t);
        return typeof v === 'function' ? v.bind(t) : v;
      }
    });
    const out = await call(handleCpEntry, TESTER, { action: 'recheckRosterAge', cid, enId: en }, { ...base, db: brokenDb as typeof realDb });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error.reason).not.toBe('MAIN_DB_UNAVAILABLE');
    if (!out.ok) expect(out.error.reason).toBe('INTERNAL');
  });

  it('E9d：收緊工作遇到組別文件已不存在 → 跳過該組，不用 rosterMax=0 誤標該組殘留報隊；後面的組照常處理', async () => {
    const { cid, dvIds } = await createComp(ADMIN, { divisions: [div('現存組')] });
    const dv = dvIds[0];
    const orphan = await makeEntry(cid, 'dv_gone_xxxxxxxxxxxx', { name: '孤兒隊', rosterCount: 3, rosterConfirmed: true, status: 'approved' }, { registeredByUid: 'tester' });
    const real = await makeEntry(cid, dv, { name: '現存隊', rosterCount: 9, rosterConfirmed: true, status: 'approved' }, { registeredByUid: 'tester' });
    await adminDb().doc(`competitions/${cid}/divisions/${dv}`).update({ rosterMax: 5 });
    const flags = { age: false, realName: false, rosterMax: true, rosterMin: false };
    const jobRef = adminDb().collection('cpWithdrawJobs').doc();
    await jobRef.set({
      cid, cause: 'rulesTightened', dvIds: ['dv_gone_xxxxxxxxxxxx', dv],
      tighten: { dv_gone_xxxxxxxxxxxx: flags, [dv]: flags },
      actor: 'stub', actorIsAdmin: false, status: 'running', cursor: null, dvIdx: 0, processed: 0,
      notifiedHashes: [], failCount: 0, lastFailAt: null, startedAt: new Date(), updatedAt: new Date()
    });
    await adminDb().doc(`competitions/${cid}`).update({ withdrawJob: { id: jobRef.id, cause: 'rulesTightened', dvIds: ['dv_gone_xxxxxxxxxxxx', dv], at: new Date() } });
    const r = await runWithdrawJob(makeDeps(), cid, jobRef.id, { deadlineMs: Date.now() + 20_000, bannedWords: [] });
    expect(r.done).toBe(true);
    const o = await adminDb().doc(`competitions/${cid}/entries/${orphan}`).get();
    expect(o.get('fixNeeded')).toBeUndefined();
    expect(o.get('rosterConfirmed')).toBe(true);
    const e = await adminDb().doc(`competitions/${cid}/entries/${real}`).get();
    expect(e.get('fixNeeded')).toBe(true);
  });

  it('E9b：新發現未成年但當初沒遮字（符合年齡限制）→ needsProxy 不放行；原本就是未成年已同意者放行（P8）', async () => {
    const { cid, dvIds } = await createComp(ADMIN, { divisions: [div('少年組')] });
    const dv = dvIds[0];
    let divs = await divisionInputs(cid);
    divs = divs.map(d => d.dvId === dv ? { ...d, minAge: 10, maxAge: 17 } : d);
    await ok(call(handleCpHost, ADMIN, { action: 'update', cid, divisions: divs }));
    const firstMs = await firstMatchMs(cid);
    const b12 = birthdayForAge(12, firstMs);
    await adminDb(MAIN).doc('users/uNewMinor').set({ displayName: '新發現未成年', birthday: b12, teamIds: ['club_a'] }, { merge: true });
    await adminDb(MAIN).doc('users/uOldMinor').set({ displayName: '原本已遮字', birthday: b12, teamIds: ['club_a'] }, { merge: true });
    const en = await makeEntry(cid, dv, { name: '少年隊', rosterCount: 2, rosterConfirmed: false, status: 'approved' }, { registeredByUid: 'tester' });
    await syncDivisionCounts(cid, dv);
    // 兩人年齡都符合（12 歲在 10～17）；差別只在當初有沒有當未成年登錄（遮字＋監護同意）
    const plNew = await makeRoster(cid, dv, en, { uid: 'uNewMinor', name: '新發現未成年', realName: '新發現未成年', isMinor: false, ageRuleVer: 0 });
    const plOld = await makeRoster(cid, dv, en, { uid: 'uOldMinor', name: '原本已遮字', realName: '原本已遮字', isMinor: true, guardianConsent: true, ageRuleVer: 0 });
    const rr = await ok<any>(call(handleCpEntry, TESTER, { action: 'recheckRosterAge', cid, enId: en }));
    expect(rr.updated).toBe(1);
    expect(rr.needsProxy).toEqual([plNew]);
    const privNew = await adminDb().doc(`competitions/${cid}/rosterPrivate/${plNew}`).get();
    expect(privNew.get('ageRuleVer') ?? 0).toBe(0);
    expect(privNew.get('isMinor')).toBe(false);
    const privOld = await adminDb().doc(`competitions/${cid}/rosterPrivate/${plOld}`).get();
    expect(privOld.get('ageRuleVer')).toBe(1);
    expect(privOld.get('ageEligible')).toBe(true);
  });

  it('E10：放寬或關閉年齡不收緊、不寫工作／通知，既有名單欄位不變', async () => {
    const { cid, dvIds } = await createComp(ADMIN, {
      divisions: [div('U16', { minAge: 10, maxAge: 15 })],
    });
    const dv = dvIds[0];
    const en = await makeEntry(cid, dv, { name: 'U16隊', rosterCount: 1, rosterConfirmed: true, status: 'approved' }, { registeredByUid: 'tester' });
    await syncDivisionCounts(cid, dv);
    await makeRoster(cid, dv, en, { uid: 'u10', name: '小華', realName: '小華', isMinor: true, displayName: '小華' });

    let divs = await divisionInputs(cid);
    divs = divs.map(d => d.dvId === dv ? { ...d, minAge: 8, maxAge: 17 } : d);
    const res = await ok<any>(call(handleCpHost, ADMIN, { action: 'update', cid, divisions: divs }));
    expect(res.cid).toBe(cid);
    expect(res.job).toBeUndefined();
    expect(await outboxDocs()).toHaveLength(0);
    expect(await withdrawJobs(cid)).toHaveLength(0);
    expect((await adminDb().doc(`competitions/${cid}`).get()).get('withdrawJob')).toBeUndefined();
    expect((await adminDb().doc(`competitions/${cid}/divisions/${dv}`).get()).get('ageRuleVer') ?? 0).toBe(0);

    const priv = await adminDb().doc(`competitions/${cid}/rosterPrivate/${(await adminDb().collection(`competitions/${cid}/rosterPrivate`).get()).docs[0].id}`).get();
    expect(priv.get('isMinor')).toBe(true);
    expect(priv.get('displayName')).toBe('小華');
    const rosterSnap = await adminDb().collection(`competitions/${cid}/roster`).get();
    expect(rosterSnap.docs[0].get('displayName')).toBe('小華');

    divs = await divisionInputs(cid);
    divs = divs.map(d => d.dvId === dv ? { ...d, minAge: null, maxAge: null } : d);
    const res2 = await ok<any>(call(handleCpHost, ADMIN, { action: 'update', cid, divisions: divs }));
    expect(res2.cid).toBe(cid);
    expect(res2.job).toBeUndefined();
    expect(await outboxDocs()).toHaveLength(0);
    expect(await withdrawJobs(cid)).toHaveLength(0);
    expect((await adminDb().doc(`competitions/${cid}/divisions/${dv}`).get()).get('ageRuleVer') ?? 0).toBe(0);
  });

  it('E11：有報隊改人制／費用被鎖，改年齡與 requireRealName 不再被擋', async () => {
    const { cid, dvIds } = await createComp(ADMIN, {
      divisions: [div('成人組')],
    });
    const dv = dvIds[0];
    await makeEntry(cid, dv, { name: '報名隊', rosterCount: 1, rosterConfirmed: true, status: 'approved' }, { registeredByUid: 'tester' });
    await syncDivisionCounts(cid, dv);
    expect((await adminDb().doc(`competitions/${cid}/divisions/${dv}`).get()).get('entryCount')).toBe(1);

    let divs = await divisionInputs(cid);
    divs = divs.map(d => d.dvId === dv ? legalUpdate(d, { playersOnField: 7 }) : d);
    await failsWith(call(handleCpHost, ADMIN, { action: 'update', cid, divisions: divs }), 'DIVISION_RULES_LOCKED');
    expect((await adminDb().doc(`competitions/${cid}/divisions/${dv}`).get()).get('playersOnField')).toBe(5);

    divs = await divisionInputs(cid);
    divs = divs.map(d => d.dvId === dv ? { ...d, maxAge: 20 } : d);
    await ok(call(handleCpHost, ADMIN, { action: 'update', cid, divisions: divs, ackAffected: true }));
    expect((await adminDb().doc(`competitions/${cid}/divisions/${dv}`).get()).get('maxAge')).toBe(20);

    divs = await divisionInputs(cid);
    divs = divs.map(d => d.dvId === dv ? { ...d, requireRealName: true } : d);
    await ok(call(handleCpHost, ADMIN, { action: 'update', cid, divisions: divs, ackAffected: true }));
    expect((await adminDb().doc(`competitions/${cid}/divisions/${dv}`).get()).get('requireRealName')).toBe(true);
  });

  it('E12：首場後改規則被擋，只改名稱／順序仍可', async () => {
    const { cid, dvIds } = await createComp(ADMIN, {
      divisions: [div('甲組'), div('乙組')],
    });
    const deps21 = makeDeps(21 * DAY);

    let divs = await divisionInputs(cid);
    divs = divs.map((d, i) => i === 0 ? legalUpdate(d, { rosterMax: 6 }) : d);
    await failsWith(call(handleCpHost, ADMIN, { action: 'update', cid, divisions: divs }, deps21), 'COMPETITION_STARTED', { field: 'divisions' });

    await ok(call(handleCpHost, ADMIN, { action: 'update', cid, name: '首場後改名' }, deps21));
    expect((await adminDb().doc(`competitions/${cid}`).get()).get('name')).toBe('首場後改名');

    const before = await adminDb().collection(`competitions/${cid}/divisions`).get();
    const beforeOrder = new Map<string, number>();
    before.docs.forEach(d => beforeOrder.set(d.id, d.get('order') ?? 0));
    divs = await divisionInputs(cid);
    const reversed = [...divs].reverse();
    await ok(call(handleCpHost, ADMIN, { action: 'update', cid, divisions: reversed }, deps21));
    const after = await adminDb().collection(`competitions/${cid}/divisions`).get();
    const firstAfter = after.docs.find(d => d.id === reversed[0].dvId)!;
    expect(firstAfter.get('order')).toBe(0);
    expect(after.size).toBe(2);
    expect(after.docs.map(d => d.id).sort()).toEqual(before.docs.map(d => d.id).sort());
  });

  it('E13：協辦不可省略空組／removeDivision；刪除中也先 NOT_PRIMARY_HOST；主辦可刪', async () => {
    await adminDb().doc('cpConfig/launch/testers/tester2').set({ addedAt: new Date() });
    await adminDb().doc('cpConfig/launch/testers/stranger').set({ addedAt: new Date() });
    const c1 = await createComp(TESTER, { divisions: [div('空組一'), div('空組二')] });
    await adminDb().doc(`competitions/${c1.cid}/staff/tester2`).set({ roles: ['coHost'] });
    const divs1 = await divisionInputs(c1.cid);

    await failsWith(
      call(handleCpHost, TESTER2, { action: 'update', cid: c1.cid, divisions: [divs1[0]] }),
      'NOT_PRIMARY_HOST', undefined, 'permission-denied',
    );
    await failsWith(
      call(handleCpHost, TESTER2, { action: 'removeDivision', cid: c1.cid, dvId: divs1[1].dvId, ack: true }),
      'NOT_PRIMARY_HOST', undefined, 'permission-denied',
    );
    await failsWith(
      call(handleCpHost, STRANGER, { action: 'removeDivision', cid: c1.cid, dvId: divs1[1].dvId, ack: true }),
      'NOT_PRIMARY_HOST', undefined, 'permission-denied',
    );

    await adminDb().doc(`competitions/${c1.cid}`).set({ deletingAt: new Date() }, { merge: true });
    await failsWith(
      call(handleCpHost, TESTER2, { action: 'removeDivision', cid: c1.cid, dvId: divs1[1].dvId, ack: true }),
      'NOT_PRIMARY_HOST', undefined, 'permission-denied',
    );

    const c2 = await createComp(TESTER, { divisions: [div('留組'), div('刪組')] });
    const divs2 = await divisionInputs(c2.cid);
    await ok(call(handleCpHost, TESTER, { action: 'update', cid: c2.cid, divisions: [divs2[0]] }));
    const left = await adminDb().collection(`competitions/${c2.cid}/divisions`).get();
    expect(left.size).toBe(1);
    expect(left.docs[0].id).toBe(divs2[0].dvId);
  });

  it('E22：lockRosters 擋 approved＋fixNeeded，確認後可鎖；rejected 殘留不擋', async () => {
    const { cid, dvIds } = await createComp(ADMIN, { divisions: [div('組')] });
    const dv = dvIds[0];
    const enA = await makeEntry(cid, dv, { name: 'A隊', rosterCount: 1, rosterConfirmed: true, fixNeeded: true, status: 'approved' }, { registeredByUid: 'tester' });
    const enB = await makeEntry(cid, dv, { name: 'B隊', rosterCount: 1, rosterConfirmed: false, fixNeeded: true, status: 'rejected' }, { registeredByUid: 'tester2' });
    await syncDivisionCounts(cid, dv);
    await alignQuota(cid);

    await failsWith(call(handleCpEntry, ADMIN, { action: 'lockRosters', cid }), 'ROSTERS_NEED_FIX', { teams: 1 });
    expect((await adminDb().doc(`competitions/${cid}`).get()).get('rostersLockedAt')).toBeNull();

    await ok(call(handleCpEntry, TESTER, { action: 'confirmRoster', cid, enId: enA }));
    expect((await adminDb().doc(`competitions/${cid}/entries/${enA}`).get()).get('fixNeeded')).toBe(false);

    await ok(call(handleCpEntry, ADMIN, { action: 'lockRosters', cid }));
    expect((await adminDb().doc(`competitions/${cid}`).get()).get('rostersLockedAt')).toBeTruthy();
    expect((await adminDb().doc(`competitions/${cid}/entries/${enB}`).get()).get('fixNeeded')).toBe(true);
  });

  it('附加：dryRun 缺 divisions → FIELD_REQUIRED；dryRun 非 boolean → FIELD_TYPE', async () => {
    const { cid } = await createComp(ADMIN, { divisions: [div('組')] });
    await failsWith(call(handleCpHost, ADMIN, { action: 'update', cid, dryRun: true }), 'FIELD_REQUIRED');
    const divs = await divisionInputs(cid);
    await failsWith(call(handleCpHost, ADMIN, { action: 'update', cid, dryRun: 'yes', divisions: divs }), 'FIELD_TYPE');
  });

  it('附加：realName 收緊只列缺真名的隊', async () => {
    const { cid, dvIds } = await createComp(ADMIN, { divisions: [div('組')] });
    const dv = dvIds[0];
    const enA = await makeEntry(cid, dv, { name: 'A隊', rosterCount: 1, rosterConfirmed: true, status: 'approved' }, { registeredByUid: 'tester' });
    const enB = await makeEntry(cid, dv, { name: 'B隊', rosterCount: 1, rosterConfirmed: true, status: 'approved' }, { registeredByUid: 'tester2' });
    await makeRoster(cid, dv, enA, { uid: 'uA', realName: null });
    await makeRoster(cid, dv, enB, { uid: 'uB', realName: '王大明' });
    await syncDivisionCounts(cid, dv);

    let divs = await divisionInputs(cid);
    divs = divs.map(d => d.dvId === dv ? { ...d, requireRealName: true } : d);
    const dry = await ok<any>(call(handleCpHost, ADMIN, { action: 'update', cid, divisions: divs, dryRun: true }));
    expect(dry.affected).toHaveLength(1);
    expect(dry.affected[0]).toMatchObject({ dvId: dv, enId: enA, name: 'A隊', players: 1 });
    expect(dry.affected.some((x: any) => x.enId === enB)).toBe(false);

    await ok(call(handleCpHost, ADMIN, { action: 'update', cid, divisions: divs, ackAffected: true }));
    expect((await adminDb().doc(`competitions/${cid}/entries/${enA}`).get()).get('fixNeeded')).toBe(true);
    expect((await adminDb().doc(`competitions/${cid}/entries/${enB}`).get()).get('fixNeeded')).toBeUndefined();
    const outs = await outboxDocs();
    expect(outs).toHaveLength(1);
    expect(outs[0].toUid).toBe('tester');
    // 缺真名只提醒（站長 12-10）：代表照樣能確認名單，確認後清掉 fixNeeded
    await ok(call(handleCpEntry, TESTER, { action: 'confirmRoster', cid, enId: enA }));
    const confirmed = (await adminDb().doc(`competitions/${cid}/entries/${enA}`).get()).data();
    expect(confirmed).toMatchObject({ rosterConfirmed: true, fixNeeded: false });
  });

  it('附加：TIGHTEN_SCAN_LIMIT 超過掃描上限', async () => {
    const { cid, dvIds } = await createComp(ADMIN, { divisions: [div('組')] });
    const dv = dvIds[0];
    const b = adminDb().batch();
    for (let i = 0; i < 129; i++) {
      const enId = newId('en');
      b.set(adminDb().doc(`competitions/${cid}/entries/${enId}`), {
        dvId: dv, status: 'pending', name: `隊${i}`, rosterCount: 1,
        rosterConfirmed: false, teamId: 'club_a', unitKey: 'club',
        createdAt: new Date(), updatedAt: new Date(),
      });
    }
    await b.commit();

    let divs = await divisionInputs(cid);
    divs = divs.map(d => d.dvId === dv ? { ...d, maxAge: 15 } : d);
    await failsWith(call(handleCpHost, ADMIN, { action: 'update', cid, divisions: divs }), 'TIGHTEN_SCAN_LIMIT', undefined, 'resource-exhausted');
  });
});
