/**
 * 模擬器測試：年齡三條路徑（B）—— `ageNoLimitSkip` 上線開關與沒開組（無 minAge/maxAge）的行為。
 * 涵蓋定稿 9.2 的 E1 抽樣～E7 與 P12（一鍵不擴權）。生日一律不落地。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from '../test-rules/_harness.js';
import { handleCpEntry } from '../src/cp/entry.js';
import { handleCpHost } from '../src/cp/host.js';
import {
  ADMIN, MAIN, STRANGER, TESTER, TESTER2, TESTER3,
  call, createInput, fails, ok, resetAll, scanAll, type Who
} from './_cp.js';

let cid = '';
let adultDv = '';
let u16Dv = '';

/** 建兩組：成人組（無年齡限制）與 U16（10-15 歲）。 */
async function setupComp() {
  const c = await ok<{ cid: string; dvIds: string[] }>(call(handleCpHost, ADMIN, createInput({
    divisions: [
      { name: '成人組', playersOnField: 5, maxTeams: 8, rosterMin: 1, rosterMax: 40 },
      { name: 'U16', playersOnField: 5, maxTeams: 8, rosterMin: 1, rosterMax: 40, minAge: 10, maxAge: 15 }
    ]
  })));
  cid = c.cid;
  adultDv = c.dvIds[0];
  u16Dv = c.dvIds[1];
  await ok(call(handleCpHost, ADMIN, { action: 'publish', cid }));
}

/** 首場日期當天剛好 n 歲的生日（台北）。 */
function birthdayForAge(n: number, firstMatchMs: number) {
  const d = new Date(firstMatchMs + 8 * 3600_000);
  return `${d.getUTCFullYear() - n}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}`;
}

async function firstMatchMs(): Promise<number> {
  return (await adminDb().doc(`competitions/${cid}`).get()).get('firstMatchAt').toMillis() as number;
}

async function enableAgeNoLimitSkip() {
  await adminDb().doc('cpConfig/launch').set({ ageNoLimitSkip: true }, { merge: true });
}

async function setMainBirthday(uid: string, birthday: string | null) {
  const m = adminDb(MAIN);
  if (birthday === null) {
    await m.doc(`users/${uid}`).update({ birthday: FieldValue.delete() });
  } else {
    await m.doc(`users/${uid}`).set({ birthday }, { merge: true });
  }
}

async function seedClubMember(
  uid: string,
  opts: { birthday?: string | null; displayName?: string; lineDisplayName?: string } = {}
) {
  const m = adminDb(MAIN);
  const data: Record<string, unknown> = {
    displayName: opts.displayName ?? `成員${uid}`,
    lineDisplayName: opts.lineDisplayName ?? `暱稱${uid}`,
    teamIds: ['club_a']
  };
  if (opts.birthday === null) {
    await m.doc(`users/${uid}`).set(data, { merge: true });
    await m.doc(`users/${uid}`).update({ birthday: FieldValue.delete() });
  } else {
    if (opts.birthday !== undefined) data.birthday = opts.birthday;
    await m.doc(`users/${uid}`).set(data, { merge: true });
  }
  await adminDb().doc(`cpConfig/launch/testers/${uid}`).set({ addedAt: new Date() });
}

/** registerEntry（TESTER 代表 club_a），並將 entry 直接標記為 approved 供登錄名單使用。 */
async function registerAndApprove(dvId: string, who: Who = TESTER): Promise<string> {
  const enId = (await ok<{ enId: string }>(call(handleCpEntry, who, {
    action: 'registerEntry', cid, dvId, teamId: 'club_a',
    contactName: '聯絡人', contactPhone: '0912-000-000'
  }))).enId;
  await adminDb().doc(`competitions/${cid}/entries/${enId}`).update({ status: 'approved' });
  return enId;
}

function joinRoster(who: Who, enId: string, opts: {
  number?: number; realName?: string; guardianConsent?: boolean; nickname?: string
} = {}) {
  return call(handleCpEntry, who, {
    action: 'joinRoster', cid, enId, number: opts.number ?? 7, position: 'MF', privacyAck: true,
    ...(opts.realName !== undefined ? { realName: opts.realName } : {}),
    ...(opts.guardianConsent !== undefined ? { guardianConsent: opts.guardianConsent } : {}),
    ...(opts.nickname !== undefined ? { nickname: opts.nickname } : {})
  });
}

function addRosterByRep(enId: string, realName: string, opts: {
  number?: number; birthday?: string; nickname?: string; guardianConsent?: boolean
} = {}) {
  return call(handleCpEntry, TESTER, {
    action: 'addRosterByRep', cid, enId, realName, number: opts.number ?? 7, position: 'MF', privacyAck: true,
    ...(opts.birthday !== undefined ? { birthday: opts.birthday } : {}),
    ...(opts.nickname !== undefined ? { nickname: opts.nickname } : {}),
    ...(opts.guardianConsent !== undefined ? { guardianConsent: opts.guardianConsent } : {})
  });
}

function bulkAddRoster(enId: string, uids: string[]) {
  return call(handleCpEntry, TESTER, {
    action: 'bulkAddRoster', cid, enId, uids, source: 'bulk-club', privacyAck: true
  });
}

beforeEach(async () => {
  await resetAll();
  // STRANGER 預設不是內部期測試者；本檔的案例用它當一般成員登錄
  await adminDb().doc('cpConfig/launch/testers/stranger').set({ addedAt: new Date() });
  await setupComp();
});

// ── E2 ───────────────────────────────────────────────────────────────
describe('E2：開關開＋沒開組，joinRoster 忽略生日', () => {
  it('E2：主站無生日成功且 isMinor:false、ageEligible:true、ageRuleVer:0；主站 10 歲成功且不遮字', async () => {
    await enableAgeNoLimitSkip();
    const fm = await firstMatchMs();
    await setMainBirthday('tester2', null);
    await setMainBirthday('stranger', birthdayForAge(10, fm));
    const enId = await registerAndApprove(adultDv);

    // tester2（無生日）：成功，公開名為主站顯示名
    const r1 = await ok<{ plId: string; isMinor: boolean }>(joinRoster(TESTER2, enId, { number: 7 }));
    expect(r1.isMinor).toBe(false);
    const pl1 = await adminDb().doc(`competitions/${cid}/roster/${r1.plId}`).get();
    const pp1 = await adminDb().doc(`competitions/${cid}/rosterPrivate/${r1.plId}`).get();
    expect(pl1.get('isMinor')).toBe(false);
    expect(pl1.get('displayName')).toBe('球員丙');
    expect(pp1.get('isMinor')).toBe(false);
    expect(pp1.get('ageEligible')).toBe(true);
    expect(pp1.get('ageRuleVer')).toBe(0);

    // stranger（主站生日 10 歲）：成功，公開名不遮字、isMinor:false
    const r2 = await ok<{ plId: string; isMinor: boolean }>(joinRoster(STRANGER, enId, { number: 8 }));
    expect(r2.isMinor).toBe(false);
    const pl2 = await adminDb().doc(`competitions/${cid}/roster/${r2.plId}`).get();
    const pp2 = await adminDb().doc(`competitions/${cid}/rosterPrivate/${r2.plId}`).get();
    expect(pl2.get('isMinor')).toBe(false);
    expect(pl2.get('displayName')).toBe('陌生人');
    expect(pp2.get('isMinor')).toBe(false);
    expect(pp2.get('ageRuleVer')).toBe(0);
  });
});

// ── E3 ───────────────────────────────────────────────────────────────
describe('E3：開關開＋沒開組 addRosterByRep', () => {
  it('E3：帶非空生日 → BIRTHDAY_NOT_NEEDED（failed-precondition）且無 roster 文件', async () => {
    await enableAgeNoLimitSkip();
    const enId = await registerAndApprove(adultDv);
    await fails(
      addRosterByRep(enId, '王文', { number: 7, birthday: '2000/01/01' }),
      'BIRTHDAY_NOT_NEEDED', 'failed-precondition'
    );
    const rosters = await adminDb().collection(`competitions/${cid}/roster`).get();
    expect(rosters.docs).toHaveLength(0);
  });

  it('E3：不帶生日成功；公開名＝暱稱（有填）或真名（無暱稱）', async () => {
    await enableAgeNoLimitSkip();
    const enId = await registerAndApprove(adultDv);

    const r1 = await ok<{ plId: string }>(addRosterByRep(enId, '陳大文', { number: 7, nickname: '阿文' }));
    const pl1 = await adminDb().doc(`competitions/${cid}/roster/${r1.plId}`).get();
    expect(pl1.get('displayName')).toBe('阿文');
    expect(pl1.get('isMinor')).toBe(false);

    const r2 = await ok<{ plId: string }>(addRosterByRep(enId, '林美華', { number: 8 }));
    const pl2 = await adminDb().doc(`competitions/${cid}/roster/${r2.plId}`).get();
    expect(pl2.get('displayName')).toBe('林美華');
    expect(pl2.get('isMinor')).toBe(false);
  });
});

// ── E4 ───────────────────────────────────────────────────────────────
describe('E4：開關開＋沒開組 joinRoster 帶 guardianConsent', () => {
  it('E4：GUARDIAN_NOT_NEEDED，roster 為空、entry.rosterCount 仍 0', async () => {
    await enableAgeNoLimitSkip();
    const enId = await registerAndApprove(adultDv);
    await fails(joinRoster(TESTER2, enId, { number: 7, guardianConsent: true }), 'GUARDIAN_NOT_NEEDED');
    const rosters = await adminDb().collection(`competitions/${cid}/roster`).get();
    expect(rosters.docs).toHaveLength(0);
    const entry = await adminDb().doc(`competitions/${cid}/entries/${enId}`).get();
    expect(entry.get('rosterCount')).toBe(0);
  });
});

// ── E5（含 P12） ─────────────────────────────────────────────────────
describe('E5：開關開＋沒開組 bulkAddRoster（含 P12 一鍵不擴權）', () => {
  it('E5/P12：requireRealName:true 的沒開組，一鍵照樣加入、attn realName、真名待補（不擴權：公開名不含真名）', async () => {
    await enableAgeNoLimitSkip();
    await adminDb().doc(`competitions/${cid}/divisions/${adultDv}`).update({ requireRealName: true });
    await seedClubMember('m01');
    await seedClubMember('m02');
    const enId = await registerAndApprove(adultDv);

    const r = await ok<any>(bulkAddRoster(enId, ['m01', 'm02']));
    expect(r.skipped).toHaveLength(0);
    expect(r.added.map((a: any) => a.attn)).toEqual([['realName'], ['realName']]);
    const rps = await adminDb().collection(`competitions/${cid}/rosterPrivate`).get();
    expect(rps.docs.map(d => d.get('realName'))).toEqual([null, null]);
  });

  it('E5：requireRealName:false 的沒開組，主站 10 歲成員 → added、isMinor:false、ageRuleVer:0', async () => {
    await enableAgeNoLimitSkip();
    const fm = await firstMatchMs();
    await seedClubMember('m10', { birthday: birthdayForAge(10, fm) });
    const enId = await registerAndApprove(adultDv);

    const r = await ok<any>(bulkAddRoster(enId, ['m10']));
    expect(r.added).toHaveLength(1);
    expect(r.skipped).toHaveLength(0);

    const rps = await adminDb().collection(`competitions/${cid}/rosterPrivate`).where('uid', '==', 'm10').get();
    expect(rps.docs).toHaveLength(1);
    expect(rps.docs[0].get('isMinor')).toBe(false);
    expect(rps.docs[0].get('ageEligible')).toBe(true);
    expect(rps.docs[0].get('ageRuleVer')).toBe(0);
  });
});

// ── E6（開關關回歸） ────────────────────────────────────────────────
describe('E6：開關關，沒開組行為與改前相同（回歸）', () => {
  it('E6：joinRoster 主站無生日 → BIRTHDAY_REQUIRED', async () => {
    await setMainBirthday('tester2', null);
    const enId = await registerAndApprove(adultDv);
    await fails(joinRoster(TESTER2, enId, { number: 7 }), 'BIRTHDAY_REQUIRED');
  });

  it('E6：joinRoster 主站 10 歲 → 未帶真名 REAL_NAME_REQUIRED、帶真名未勾監護 GUARDIAN_CONSENT_REQUIRED、勾選成功且遮字 isMinor:true', async () => {
    const fm = await firstMatchMs();
    await setMainBirthday('tester2', birthdayForAge(10, fm));
    const enId = await registerAndApprove(adultDv);

    await fails(joinRoster(TESTER2, enId, { number: 7 }), 'REAL_NAME_REQUIRED');
    await fails(joinRoster(TESTER2, enId, { number: 7, realName: '王小明' }), 'GUARDIAN_CONSENT_REQUIRED');

    const r = await ok<{ plId: string; isMinor: boolean }>(
      joinRoster(TESTER2, enId, { number: 7, realName: '王小明', guardianConsent: true })
    );
    expect(r.isMinor).toBe(true);
    const pl = await adminDb().doc(`competitions/${cid}/roster/${r.plId}`).get();
    const pp = await adminDb().doc(`competitions/${cid}/rosterPrivate/${r.plId}`).get();
    expect(pl.get('isMinor')).toBe(true);
    expect(pl.get('displayName')).toBe('王O明');
    expect(pp.get('isMinor')).toBe(true);
    expect(pp.get('guardianConsent')).toBe(true);
  });

  it('E6：addRosterByRep 不帶生日成功；帶 10 歲生日且勾監護同意成功且遮字', async () => {
    const fm = await firstMatchMs();
    const enId = await registerAndApprove(adultDv);

    const r1 = await ok<{ plId: string }>(addRosterByRep(enId, '陳大文', { number: 7 }));
    const pl1 = await adminDb().doc(`competitions/${cid}/roster/${r1.plId}`).get();
    expect(pl1.get('isMinor')).toBe(false);
    expect(pl1.get('displayName')).toBe('陳大文');

    const r2 = await ok<{ plId: string }>(
      addRosterByRep(enId, '林美華', { number: 8, birthday: birthdayForAge(10, fm), guardianConsent: true })
    );
    const pl2 = await adminDb().doc(`competitions/${cid}/roster/${r2.plId}`).get();
    expect(pl2.get('isMinor')).toBe(true);
    expect(pl2.get('displayName')).toBe('林O華');
  });

  it('E6：bulkAddRoster 沒開組——無生日、10 歲照樣加入並保護（attn birthdayMissing／minor）；成年成員照常 added 且 ageRuleVer:0', async () => {
    const fm = await firstMatchMs();
    await seedClubMember('m_none', { birthday: null });
    await seedClubMember('m_kid', { birthday: birthdayForAge(10, fm) });
    await seedClubMember('m_adult', { birthday: birthdayForAge(30, fm) });
    const enId = await registerAndApprove(adultDv);

    const r = await ok<any>(bulkAddRoster(enId, ['m_none', 'm_kid', 'm_adult']));
    expect(r.skipped).toHaveLength(0);
    expect(r.added.map((a: any) => [a.uid, a.attn])).toEqual([['m_none', ['birthdayMissing']], ['m_kid', ['minor']], ['m_adult', []]]);
    const rps = await adminDb().collection(`competitions/${cid}/rosterPrivate`).get();
    const byUid = new Map(rps.docs.map(d => [d.get('uid'), d.data()]));
    expect(byUid.get('m_adult')).toMatchObject({ isMinor: false, ageRuleVer: 0 });
    expect(byUid.get('m_kid')).toMatchObject({ isMinor: true, guardianConsent: false });
    expect(byUid.get('m_none')).toMatchObject({ isMinor: true, ageUnknown: true });
  });
});

// ── E1 抽樣（有限制組） ──────────────────────────────────────────
describe('E1：有限制組（U16）抽樣，開關開也照舊', () => {
  it('E1：U16 joinRoster 沒生日 → BIRTHDAY_REQUIRED；12 歲需真名+監護同意、成功遮字 isMinor:true；20 歲 AGE_NOT_ELIGIBLE；rosterPrivate ageRuleVer=0', async () => {
    await enableAgeNoLimitSkip();
    const fm = await firstMatchMs();
    // tester3：加 club_a 且保持無生日
    await adminDb(MAIN).doc('users/tester3').set({ teamIds: ['club_a'] }, { merge: true });
    await setMainBirthday('tester2', birthdayForAge(12, fm));
    await setMainBirthday('stranger', birthdayForAge(20, fm));

    const enId = await registerAndApprove(u16Dv);

    // tester3 無生日 → BIRTHDAY_REQUIRED（有開限制＝不看開關）
    await fails(joinRoster(TESTER3, enId, { number: 7 }), 'BIRTHDAY_REQUIRED');

    // tester2 12 歲：需真名＋監護同意
    await fails(joinRoster(TESTER2, enId, { number: 8 }), 'REAL_NAME_REQUIRED');
    await fails(joinRoster(TESTER2, enId, { number: 8, realName: '王小明' }), 'GUARDIAN_CONSENT_REQUIRED');
    const okR = await ok<{ plId: string; isMinor: boolean }>(
      joinRoster(TESTER2, enId, { number: 8, realName: '王小明', guardianConsent: true })
    );
    expect(okR.isMinor).toBe(true);
    const pl = await adminDb().doc(`competitions/${cid}/roster/${okR.plId}`).get();
    const pp = await adminDb().doc(`competitions/${cid}/rosterPrivate/${okR.plId}`).get();
    expect(pl.get('isMinor')).toBe(true);
    expect(pl.get('displayName')).toBe('王O明');
    expect(pp.get('isMinor')).toBe(true);
    expect(pp.get('ageRuleVer')).toBe(0);

    // stranger 20 歲 → AGE_NOT_ELIGIBLE
    await fails(joinRoster(STRANGER, enId, { number: 9 }), 'AGE_NOT_ELIGIBLE');
  });

  it('E1：U16 addRosterByRep 沒生日 → FIELD_REQUIRED；帶 20 歲 → AGE_NOT_ELIGIBLE', async () => {
    await enableAgeNoLimitSkip();
    const fm = await firstMatchMs();
    const enId = await registerAndApprove(u16Dv);

    await fails(addRosterByRep(enId, '王五', { number: 7 }), 'FIELD_REQUIRED');
    await fails(addRosterByRep(enId, '趙六', { number: 8, birthday: birthdayForAge(20, fm) }), 'AGE_NOT_ELIGIBLE');
  });

  it('E1：U16 bulkAddRoster 12 歲 → 加入、attn minor；20 歲 → 加入、attn ageMismatch（站長 12-09：只提醒）', async () => {
    await enableAgeNoLimitSkip();
    const fm = await firstMatchMs();
    await seedClubMember('m12', { birthday: birthdayForAge(12, fm) });
    await seedClubMember('m20', { birthday: birthdayForAge(20, fm) });
    const enId = await registerAndApprove(u16Dv);

    const r = await ok<any>(bulkAddRoster(enId, ['m12', 'm20']));
    expect(r.skipped).toHaveLength(0);
    const attnOf = new Map(r.added.map((a: any) => [a.uid, a.attn]));
    expect(attnOf.get('m12')).toEqual(expect.arrayContaining(['minor']));
    expect(attnOf.get('m20')).toEqual(expect.arrayContaining(['ageMismatch']));
    expect(attnOf.get('m20')).not.toContain('minor');
  });
});

// ── E7：生日不落地 ──────────────────────────────────────────────────
describe('E7：生日不落地掃描', () => {
  it('E7：開關開，跑完三條路徑＋10 歲主站成員後，五個集合與 cpOutbox 皆無 birth 欄位、亦無生日格式字串值', async () => {
    await enableAgeNoLimitSkip();
    const fm = await firstMatchMs();
    await setMainBirthday('tester2', null);
    await setMainBirthday('stranger', birthdayForAge(10, fm));
    await seedClubMember('m20', { birthday: birthdayForAge(10, fm) });

    const enId = await registerAndApprove(adultDv);
    await ok(joinRoster(TESTER2, enId, { number: 7 }));
    await ok(joinRoster(STRANGER, enId, { number: 8 }));
    await ok(addRosterByRep(enId, '無名氏', { number: 9 }));
    await ok(bulkAddRoster(enId, ['m20']));

    const paths = [
      `competitions/${cid}/roster`,
      `competitions/${cid}/rosterPrivate`,
      `competitions/${cid}/entries`,
      `competitions/${cid}/entryPrivate`,
      `competitions/${cid}/audits`
    ];
    const dateRe = /^\d{4}[\/-]\d{1,2}[\/-]\d{1,2}$/;

    const fieldHits = await scanAll(paths, (k) => /birth/i.test(k));
    expect(fieldHits).toEqual([]);

    const valHits = await scanAll(paths, (_k, v) => typeof v === 'string' && dateRe.test(v));
    expect(valHits).toEqual([]);

    const outboxFieldHits = await scanAll(['cpOutbox'], (k) => /birth/i.test(k));
    expect(outboxFieldHits).toEqual([]);
    const outboxValHits = await scanAll(['cpOutbox'], (_k, v) => typeof v === 'string' && dateRe.test(v));
    expect(outboxValHits).toEqual([]);
  });
});
