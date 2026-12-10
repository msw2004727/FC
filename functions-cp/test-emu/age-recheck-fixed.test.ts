/**
 * recheckRosterAge 以登錄時固定年齡（ageAtBasis）為準：D5(a)／D4(a)、條件 4。
 * 對應設計 §2.2 (7)、顧問 §3.1570。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '../test-rules/_harness.js';
import { handleCpEntry } from '../src/cp/entry.js';
import { handleCpHost } from '../src/cp/host.js';
import {
  ADMIN, MAIN, TESTER, call, createInput, ok, resetAll, type Who
} from './_cp.js';

let cid = '';
let dvAdultLimit = '';
let dvYouth = '';
let dvFree = '';
let enAdult = '';
let enYouth = '';
let enFree = '';
let fm = 0;

const GEN = 1764700000124;

/** 首場日期當天剛好 n 歲的生日（台北） */
function birthdayForAge(n: number, firstMatchMs: number) {
  const d = new Date(firstMatchMs + 8 * 3600_000);
  return `${d.getUTCFullYear() - n}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}`;
}

const firstMatchMs = async () =>
  (await adminDb().doc(`competitions/${cid}`).get()).get('firstMatchAt').toMillis() as number;

async function setupComp() {
  const c = await ok<{ cid: string; dvIds: string[] }>(call(handleCpHost, ADMIN, createInput({
    divisions: [
      { name: '成人年齡組', playersOnField: 5, maxTeams: 8, rosterMin: 1, rosterMax: 40, minAge: 18, maxAge: 60 },
      { name: 'U16', playersOnField: 5, maxTeams: 8, rosterMin: 1, rosterMax: 40, minAge: 10, maxAge: 15 },
      { name: '無限制組', playersOnField: 5, maxTeams: 8, rosterMin: 1, rosterMax: 40 }
    ]
  })));
  cid = c.cid;
  dvAdultLimit = c.dvIds[0];
  dvYouth = c.dvIds[1];
  dvFree = c.dvIds[2];
  await ok(call(handleCpHost, ADMIN, { action: 'publish', cid }));
}

async function seedMember(uid: string, birthday?: string) {
  const m = adminDb(MAIN);
  await m.doc(`users/${uid}`).set({
    displayName: `成員${uid}`,
    lineDisplayName: `暱稱${uid}`,
    ...(birthday !== undefined ? { birthday } : {}),
    teamIds: ['club_a']
  }, { merge: true });
  await adminDb().doc(`cpConfig/launch/testers/${uid}`).set({ addedAt: new Date() });
}

async function seedTeamWithSubgroup(memberUids: string[], coachUids: string[]) {
  const m = adminDb(MAIN);
  const b = m.batch();
  b.set(m.doc('teams/club_a'), { name: '甲隊足球俱樂部', captainUid: 'tester', coachUids });
  b.set(m.doc('teams/club_a/subgroups/sg01'), {
    name: 'A 組', memberUids, gen: Timestamp.fromMillis(GEN), createdByUid: 'tester'
  });
  await b.commit();
  await adminDb().doc('cpClubs/club_a').set({
    repUids: ['tester'], coachUids, name: '甲隊足球俱樂部', srcUpdatedAt: new Date()
  });
}

const register = (who: Who = TESTER, dv = dvAdultLimit) =>
  call(handleCpEntry, who, {
    action: 'registerEntry', cid, dvId: dv, teamId: 'club_a', contactName: '聯絡人', contactPhone: '0912-000-000'
  });

const join = (who: Who, number: number, targetEnId = enAdult) =>
  call(handleCpEntry, who, { action: 'joinRoster', cid, enId: targetEnId, number, position: 'MF', realName: '本人甲', privacyAck: true });

const bulk = (uids: string[], targetEnId: string, opts: { source?: string; who?: Who } = {}) =>
  call(handleCpEntry, opts.who ?? TESTER, {
    action: 'bulkAddRoster', cid, enId: targetEnId,
    uids, source: opts.source ?? 'bulk-club', privacyAck: true
  });

const addRep = (who: Who, targetEnId: string, over: Record<string, unknown>) =>
  call(handleCpEntry, who, {
    action: 'addRosterByRep', cid, enId: targetEnId, number: 7, position: 'MF',
    realName: '代填員', privacyAck: true, ...over
  });

async function plIdsOfUid(uid: string): Promise<string[]> {
  const snap = await adminDb().collection(`competitions/${cid}/rosterPrivate`).where('uid', '==', uid).get();
  return snap.docs.map(d => d.id);
}

const privOf = async (plId: string) =>
  (await adminDb().doc(`competitions/${cid}/rosterPrivate/${plId}`).get()).data() as any;

/** 找最近一筆 recheckRosterAge 稽核（用於斷言 payload 帶 ageChanged）。 */
async function lastRecheckAudit() {
  const snap = await adminDb().collection(`competitions/${cid}/audits`)
    .where('action', '==', 'recheckRosterAge').get();
  if (snap.size === 0) return null;
  return snap.docs[snap.size - 1].data();
}

async function recheckAuditCount() {
  const snap = await adminDb().collection(`competitions/${cid}/audits`)
    .where('action', '==', 'recheckRosterAge').get();
  return snap.size;
}

describe('recheckRosterAge：以登錄時固定年齡判定（D5(a)／D4(a)）', () => {
  beforeEach(async () => {
    await resetAll({ isPublic: true });
    await setupComp();
    fm = await firstMatchMs();
    await seedMember('uAdult', birthdayForAge(30, fm));
    await seedMember('uMinor', birthdayForAge(12, fm));
    await seedMember('uUnknown');
    await seedTeamWithSubgroup(['uAdult', 'uMinor', 'uUnknown'], []);
    enAdult = (await ok<{ enId: string }>(register(TESTER, dvAdultLimit))).enId;
    enYouth = (await ok<{ enId: string }>(register(TESTER, dvYouth))).enId;
    enFree = (await ok<{ enId: string }>(register(TESTER, dvFree))).enId;
  });

  it('本人登錄後改主站生日 → 寫 ageChangedAt；第二次 recheck 不重複；組別收緊後固定值仍判合格', async () => {
    const r = await ok<any>(join({ uid: 'uAdult' }, 9, enAdult));
    const plId = r.plId;
    const p1 = await privOf(plId);
    expect(p1.ageAtBasis).toBe(30);
    expect(p1.ageChangedAt).toBeUndefined();
    expect(p1.ageEligible).toBe(true);

    // 本人改生日（adminDb 改 MAIN）
    await adminDb(MAIN).doc('users/uAdult').update({ birthday: birthdayForAge(50, fm) });

    // 第一次 recheck：A 比對 → 標記 ageChangedAt
    await ok<any>(call(handleCpEntry, TESTER, { action: 'recheckRosterAge', cid, enId: enAdult }));
    const p2 = await privOf(plId);
    expect(p2.ageChangedAt).toBeTruthy();
    expect(p2.ageAtBasis).toBe(30);
    expect(p2.ageEligible).toBe(true);
    const t2 = p2.ageChangedAt as Timestamp;

    // 第二次 recheck：ageChangedAt 已存在 → A 不再跑，不重複寫
    await ok<any>(call(handleCpEntry, TESTER, { action: 'recheckRosterAge', cid, enId: enAdult }));
    const p3 = await privOf(plId);
    const t3 = p3.ageChangedAt as Timestamp;
    expect(t3.toMillis()).toBe(t2.toMillis());

    // 收緊組別（25-35，固定值 30 仍合格）
    await adminDb().doc(`competitions/${cid}/divisions/${dvAdultLimit}`).update({
      minAge: 25, maxAge: 35, ageRuleVer: 5
    });
    await ok<any>(call(handleCpEntry, TESTER, { action: 'recheckRosterAge', cid, enId: enAdult }));
    const p4 = await privOf(plId);
    expect(p4.ageAtBasis).toBe(30);
    expect(p4.ageEligible).toBe(true);
    expect(p4.ageRuleVer).toBe(5);
  });

  it('組別收緊：固定值不合格的本人列 → needsProxy；isMinor 不變', async () => {
    const r = await ok<any>(join({ uid: 'uAdult' }, 9, enAdult));
    const plId = r.plId;
    const p1 = await privOf(plId);
    expect(p1.ageAtBasis).toBe(30);
    expect(p1.isMinor).toBe(false);

    // 收緊到 40-60（固定值 30 不合格）
    await adminDb().doc(`competitions/${cid}/divisions/${dvAdultLimit}`).update({
      minAge: 40, maxAge: 60, ageRuleVer: 5
    });
    const rr = await ok<any>(call(handleCpEntry, TESTER, { action: 'recheckRosterAge', cid, enId: enAdult }));
    expect(rr.needsProxy).toContain(plId);

    const p2 = await privOf(plId);
    expect(p2.isMinor).toBe(false);
    // B1 不合格進 needsProxy，不動 ageEligible／ageRuleVer
    expect(p2.ageEligible).toBe(true);
    expect(p2.ageRuleVer).toBe(0);
  });

  it('固定值成年、主站生日改成未成年 → isMinor 不變、有 ageChangedAt、不進 needsProxy', async () => {
    const r = await ok<any>(join({ uid: 'uAdult' }, 9, enAdult));
    const plId = r.plId;
    const p1 = await privOf(plId);
    expect(p1.ageAtBasis).toBe(30);
    expect(p1.isMinor).toBe(false);

    // 主站生日改成未成年（15 歲）
    await adminDb(MAIN).doc('users/uAdult').update({ birthday: birthdayForAge(15, fm) });
    // 組別有年齡限制且版號 +1（成人組 18-60，固定值 30 仍合格）
    await adminDb().doc(`competitions/${cid}/divisions/${dvAdultLimit}`).update({ ageRuleVer: 5 });

    const rr = await ok<any>(call(handleCpEntry, TESTER, { action: 'recheckRosterAge', cid, enId: enAdult }));
    expect(rr.needsProxy).not.toContain(plId);

    const p2 = await privOf(plId);
    expect(p2.isMinor).toBe(false);      // 不變
    expect(p2.ageChangedAt).toBeTruthy();
    expect(p2.ageEligible).toBe(true);   // 固定值 30 合格
    expect(p2.ageRuleVer).toBe(5);
  });

  it('D5a：代填有生日（uid 空，固定值數字）→ 以固定值判資格、不比對不標記', async () => {
    const r = await ok<any>(addRep(TESTER, enAdult, {
      realName: '代填甲', birthday: birthdayForAge(30, fm)
    }));
    const plId = r.plId;
    const p1 = await privOf(plId);
    expect(p1.uid).toBeNull();
    expect(p1.ageAtBasis).toBe(30);

    // 觸發 stale（版號更新）
    await adminDb().doc(`competitions/${cid}/divisions/${dvAdultLimit}`).update({ ageRuleVer: 5 });
    const rr = await ok<any>(call(handleCpEntry, TESTER, { action: 'recheckRosterAge', cid, enId: enAdult }));
    expect(rr.needsProxy).not.toContain(plId);

    const p2 = await privOf(plId);
    expect(p2.ageEligible).toBe(true);
    expect(p2.ageRuleVer).toBe(5);
    expect(p2.ageChangedAt).toBeUndefined();  // A 不比對
  });

  it('D5a：代填沒生日（ageAtBasis null）→ 照現行（uid 空進 needsProxy）', async () => {
    // 沒有年齡限制的組別才能代填不給生日；之後主辦加上年齡限制（版號 +1）
    const r = await ok<any>(addRep(TESTER, enFree, { realName: '代填乙' }));
    const plId = r.plId;
    const p1 = await privOf(plId);
    expect(p1.uid).toBeNull();
    expect(p1.ageAtBasis).toBeNull();

    await adminDb().doc(`competitions/${cid}/divisions/${dvFree}`).update({ maxAge: 40, ageRuleVer: 5 });
    const rr = await ok<any>(call(handleCpEntry, TESTER, { action: 'recheckRosterAge', cid, enId: enFree }));
    expect(rr.needsProxy).toContain(plId);
    const p2 = await privOf(plId);
    expect(p2.ageChangedAt).toBeUndefined();
  });

  it('D5a：主站帳號不存在 → 以固定值判資格、不標記', async () => {
    const r = await ok<any>(join({ uid: 'uAdult' }, 9, enAdult));
    const plId = r.plId;
    expect((await privOf(plId)).ageAtBasis).toBe(30);

    // 刪掉主站 users 文件
    await adminDb(MAIN).doc('users/uAdult').delete();

    await adminDb().doc(`competitions/${cid}/divisions/${dvAdultLimit}`).update({ ageRuleVer: 5 });
    const rr = await ok<any>(call(handleCpEntry, TESTER, { action: 'recheckRosterAge', cid, enId: enAdult }));
    expect(rr.needsProxy).not.toContain(plId);

    const p2 = await privOf(plId);
    expect(p2.ageEligible).toBe(true);
    expect(p2.ageRuleVer).toBe(5);
    expect(p2.ageChangedAt).toBeUndefined();
  });

  it('D4a：生日不明批量列補成年生日 → 解除 ageUnknown 並寫入 ageAtBasis', async () => {
    await ok(bulk(['uUnknown'], enYouth));
    const [plId] = await plIdsOfUid('uUnknown');
    const p1 = await privOf(plId);
    expect(p1.ageAtBasis).toBeNull();
    expect(p1.ageUnknown).toBe(true);

    // 補成年生日
    await adminDb(MAIN).doc('users/uUnknown').update({ birthday: birthdayForAge(25, fm) });
    await ok<any>(call(handleCpEntry, TESTER, { action: 'recheckRosterAge', cid, enId: enYouth }));

    const p2 = await privOf(plId);
    expect(p2.ageAtBasis).toBe(25);
    expect(p2.ageUnknown).toBeUndefined();
    expect(p2.isMinor).toBe(false);
    expect(p2.guardianConsent).toBeNull();
  });

  it('D4a：生日不明批量列補未成年生日 → 清掉 ageUnknown、寫入 ageAtBasis、isMinor 維持 true', async () => {
    await ok(bulk(['uUnknown'], enYouth));
    const [plId] = await plIdsOfUid('uUnknown');
    const p1 = await privOf(plId);
    expect(p1.ageAtBasis).toBeNull();
    expect(p1.ageUnknown).toBe(true);
    expect(p1.isMinor).toBe(true);

    // 補未成年生日（12 歲）
    await adminDb(MAIN).doc('users/uUnknown').update({ birthday: birthdayForAge(12, fm) });
    await ok<any>(call(handleCpEntry, TESTER, { action: 'recheckRosterAge', cid, enId: enYouth }));

    const p2 = await privOf(plId);
    expect(p2.ageAtBasis).toBe(12);
    expect(p2.ageUnknown).toBeUndefined();
    expect(p2.isMinor).toBe(true);
  });

  it('D4a：解除 ageUnknown 後再改生日 → recheck 標記 ageChangedAt；固定值不被覆寫', async () => {
    await ok(bulk(['uUnknown'], enYouth));
    const [plId] = await plIdsOfUid('uUnknown');
    await adminDb(MAIN).doc('users/uUnknown').update({ birthday: birthdayForAge(25, fm) });
    await ok<any>(call(handleCpEntry, TESTER, { action: 'recheckRosterAge', cid, enId: enYouth }));
    expect((await privOf(plId)).ageAtBasis).toBe(25);

    // 之後再改生日
    await adminDb(MAIN).doc('users/uUnknown').update({ birthday: birthdayForAge(30, fm) });
    await ok<any>(call(handleCpEntry, TESTER, { action: 'recheckRosterAge', cid, enId: enYouth }));

    const p = await privOf(plId);
    expect(p.ageAtBasis).toBe(25);           // 不覆寫
    expect(p.ageChangedAt).toBeTruthy();     // 標記
  });

  it('D4a：已有固定值的列不被覆寫（改生日不重寫 ageAtBasis）', async () => {
    const r = await ok<any>(join({ uid: 'uAdult' }, 9, enAdult));
    const plId = r.plId;
    expect((await privOf(plId)).ageAtBasis).toBe(30);

    await adminDb(MAIN).doc('users/uAdult').update({ birthday: birthdayForAge(35, fm) });
    await adminDb().doc(`competitions/${cid}/divisions/${dvAdultLimit}`).update({ ageRuleVer: 5 });
    await ok<any>(call(handleCpEntry, TESTER, { action: 'recheckRosterAge', cid, enId: enAdult }));

    const p = await privOf(plId);
    expect(p.ageAtBasis).toBe(30);           // 固定值不被覆寫
    expect(p.ageRuleVer).toBe(5);
  });

  it('removedAt 列：不比對、不標記、不重核', async () => {
    const r = await ok<any>(join({ uid: 'uAdult' }, 9, enAdult));
    const plId = r.plId;
    await adminDb().doc(`competitions/${cid}/rosterPrivate/${plId}`).update({
      removedAt: Timestamp.now()
    });
    await adminDb(MAIN).doc('users/uAdult').update({ birthday: birthdayForAge(50, fm) });
    await adminDb().doc(`competitions/${cid}/divisions/${dvAdultLimit}`).update({ ageRuleVer: 5 });

    const rr = await ok<any>(call(handleCpEntry, TESTER, { action: 'recheckRosterAge', cid, enId: enAdult }));
    expect(rr.updated).toBe(0);

    const p = await privOf(plId);
    expect(p.ageChangedAt).toBeUndefined();
    expect(p.ageRuleVer).toBe(0);   // 沒被重核
  });

  it('條件 4：無年齡限制、無 ageUnknown、無固定值（舊資料）→ 不寫任何文件、不寫稽核', async () => {
    // 用無限制組，先建一列有 ageAtBasis，再刪掉欄位造影舊資料
    const r = await ok<any>(join({ uid: 'uAdult' }, 9, enFree));
    const plId = r.plId;
    await adminDb().doc(`competitions/${cid}/rosterPrivate/${plId}`).update({
      ageAtBasis: FieldValue.delete()
    });

    const before = (await adminDb().doc(`competitions/${cid}/rosterPrivate/${plId}`).get()).data();
    const auditBefore = await recheckAuditCount();

    const rr = await ok<any>(call(handleCpEntry, TESTER, { action: 'recheckRosterAge', cid, enId: enFree }));
    expect(rr.updated).toBe(0);
    expect(rr.needsProxy).toEqual([]);

    const after = (await adminDb().doc(`competitions/${cid}/rosterPrivate/${plId}`).get()).data();
    expect(after).toEqual(before);
    const auditAfter = await recheckAuditCount();
    expect(auditAfter).toBe(auditBefore);
  });

  it('沒有年齡限制的組別：生日沒改不寫文件也不寫稽核；改了才標記並寫稽核', async () => {
    const r = await ok<any>(join({ uid: 'uAdult' }, 9, enFree));
    const plId = r.plId;
    const p1 = await privOf(plId);
    expect(p1.ageAtBasis).toBe(30);
    expect(p1.ageChangedAt).toBeUndefined();

    // 先 recheck 一次：稽核數不變、rosterPrivate 文件不變
    const auditBefore = await recheckAuditCount();
    const before = (await adminDb().doc(`competitions/${cid}/rosterPrivate/${plId}`).get()).data();
    const rr1 = await ok<any>(call(handleCpEntry, TESTER, { action: 'recheckRosterAge', cid, enId: enFree }));
    expect(rr1.updated).toBe(0);
    expect(rr1.needsProxy).toEqual([]);
    const after1 = (await adminDb().doc(`competitions/${cid}/rosterPrivate/${plId}`).get()).data();
    expect(after1).toEqual(before);
    expect((await privOf(plId)).ageChangedAt).toBeUndefined();
    expect(await recheckAuditCount()).toBe(auditBefore);

    // 改生日後再 recheck：有 ageChangedAt、稽核多一筆且 details.ageChanged === 1
    await adminDb(MAIN).doc('users/uAdult').update({ birthday: birthdayForAge(50, fm) });
    await ok<any>(call(handleCpEntry, TESTER, { action: 'recheckRosterAge', cid, enId: enFree }));
    const p2 = await privOf(plId);
    expect(p2.ageChangedAt).toBeTruthy();
    expect(await recheckAuditCount()).toBe(auditBefore + 1);
    const audit = await lastRecheckAudit();
    expect(audit!.details).toMatchObject({ ageChanged: 1 });
  });

  it('稽核 payload 有 ageChanged', async () => {
    const r = await ok<any>(join({ uid: 'uAdult' }, 9, enAdult));
    void r;
    await adminDb(MAIN).doc('users/uAdult').update({ birthday: birthdayForAge(50, fm) });
    await ok<any>(call(handleCpEntry, TESTER, { action: 'recheckRosterAge', cid, enId: enAdult }));

    const audit = await lastRecheckAudit();
    expect(audit).toBeTruthy();
    expect(audit!.details).toMatchObject({ ageChanged: 1 });
  });
});
