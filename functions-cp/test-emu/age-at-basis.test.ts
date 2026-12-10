/**
 * 登錄時固定年齡 ageAtBasis：本人報名、代表代填、批量新增、補資料不動固定值。
 * 身分代號（不含真實 uid）：tester（club_a 代表）、uAdult／uMinor／uUnknown／uSkip（測試用成員）。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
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

const GEN = 1764700000123;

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

/** 建主站 teams/club_a 與 subgroups/sg01，並同步鏡像 cpClubs/club_a 的教練清單。 */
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

const fill = (plId: string, extra: Record<string, unknown>, who: Who = TESTER) =>
  call(handleCpEntry, who, { action: 'updateRosterPlayer', cid, plId, ...extra });

async function plIdsOfUid(uid: string): Promise<string[]> {
  const snap = await adminDb().collection(`competitions/${cid}/rosterPrivate`).where('uid', '==', uid).get();
  return snap.docs.map(d => d.id);
}

const privOf = async (plId: string) =>
  (await adminDb().doc(`competitions/${cid}/rosterPrivate/${plId}`).get()).data() as any;

describe('登錄時固定年齡 ageAtBasis', () => {
  beforeEach(async () => {
    await resetAll({ isPublic: true });
    await setupComp();
    fm = await firstMatchMs();
    await seedMember('uAdult', birthdayForAge(30, fm));
    await seedMember('uMinor', birthdayForAge(12, fm));
    await seedMember('uUnknown');
    await seedMember('uSkip', birthdayForAge(30, fm));
    await seedTeamWithSubgroup(['uAdult', 'uMinor', 'uUnknown', 'uSkip'], []);
    enAdult = (await ok<{ enId: string }>(register(TESTER, dvAdultLimit))).enId;
    enYouth = (await ok<{ enId: string }>(register(TESTER, dvYouth))).enId;
    enFree = (await ok<{ enId: string }>(register(TESTER, dvFree))).enId;
  });

  it('本人報名與代表代填：有生日時寫入整數 ageAtBasis', async () => {
    const r1 = await ok<any>(join({ uid: 'uAdult' }, 9, enAdult));
    const priv1 = await privOf(r1.plId);
    expect(priv1.uid).toBe('uAdult');
    expect(priv1.ageAtBasis).toBe(30);

    const r2 = await ok<any>(addRep(TESTER, enAdult, {
      realName: '代填甲', birthday: birthdayForAge(30, fm)
    }));
    const priv2 = await privOf(r2.plId);
    expect(priv2.uid).toBeNull();
    expect(priv2.ageAtBasis).toBe(30);
  });

  it('批量新增：成年、已知未成年為整數；生日不明、skipAge 為 null', async () => {
    await ok(bulk(['uAdult'], enAdult));
    const [plAdult] = await plIdsOfUid('uAdult');
    expect((await privOf(plAdult)).ageAtBasis).toBe(30);

    await ok(bulk(['uMinor'], enYouth));
    const [plMinor] = await plIdsOfUid('uMinor');
    const privMinor = await privOf(plMinor);
    expect(privMinor.ageAtBasis).toBe(12);
    expect(privMinor.ageUnknown).toBeUndefined();

    await ok(bulk(['uUnknown'], enYouth));
    const [plUnknown] = await plIdsOfUid('uUnknown');
    const privUnknown = await privOf(plUnknown);
    expect(privUnknown.ageAtBasis).toBeNull();
    expect(privUnknown.ageUnknown).toBe(true);

    await adminDb().doc('cpConfig/launch').set({ ageNoLimitSkip: true }, { merge: true });
    await ok(bulk(['uSkip'], enFree));
    const [plSkip] = await plIdsOfUid('uSkip');
    expect((await privOf(plSkip)).ageAtBasis).toBeNull();
  });

  it('補真名或監護人同意前後，ageAtBasis 不變', async () => {
    await ok(bulk(['uMinor'], enYouth));
    const [plMinor] = await plIdsOfUid('uMinor');
    expect((await privOf(plMinor)).ageAtBasis).toBe(12);

    await ok(fill(plMinor, { realName: '王大明', guardianConsent: true }));
    expect((await privOf(plMinor)).ageAtBasis).toBe(12);
  });
});
