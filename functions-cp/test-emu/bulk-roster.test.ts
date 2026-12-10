/**
 * 一鍵報名（bulkAddRoster）模擬器測試：代表／教練批次加入名單、俱樂部背號帶入、跳過原因、站內信、稽核、權限、
 * 階段狀態、主站讀取 fail-closed、並發。
 * 身分代號（不含真實 uid）：tester（club_a 代表）、tester2（club_a 成員）、tester3（非 club_a 的測試者）、
 * coach／coach2（club_a 教練）、m01…（俱樂部成員，測試用 caller 一律種成內部期測試者）。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '../test-rules/_harness.js';
import { actorHash, type CpDeps } from '../src/cp/context.js';
import { handleCpEntry } from '../src/cp/entry.js';
import { handleCpHost } from '../src/cp/host.js';
import {
  ADMIN, DAY, MAIN, TESTER, TESTER2, TESTER3, call, createInput, fails, makeDeps, ok, resetAll, scanAll, setBannedWords, type Who
} from './_cp.js';

let cid = '';
let dvId = '';
let youthDv = '';
let dv2 = '';
let enId = '';

const GEN = 1764700000123;

async function setupComp() {
  const c = await ok<{ cid: string; dvIds: string[] }>(call(handleCpHost, ADMIN, createInput({
    divisions: [
      { name: '成人組', playersOnField: 5, maxTeams: 8, rosterMin: 1, rosterMax: 40 },
      { name: 'U16', playersOnField: 5, maxTeams: 8, rosterMin: 1, rosterMax: 40, minAge: 10, maxAge: 15 },
      { name: '第二組', playersOnField: 5, maxTeams: 8, rosterMin: 1, rosterMax: 40 }
    ]
  })));
  cid = c.cid;
  dvId = c.dvIds[0];
  youthDv = c.dvIds[1];
  dv2 = c.dvIds[2];
  await ok(call(handleCpHost, ADMIN, { action: 'publish', cid }));
}

/** 首場日期當天剛好 n 歲的生日（台北） */
function birthdayForAge(n: number, firstMatchMs: number) {
  const d = new Date(firstMatchMs + 8 * 3600_000);
  return `${d.getUTCFullYear() - n}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}`;
}

const firstMatchMs = async () =>
  (await adminDb().doc(`competitions/${cid}`).get()).get('firstMatchAt').toMillis() as number;

async function seedMembers(uids: string[]) {
  const m = adminDb(MAIN);
  const ub = m.batch();
  for (const uid of uids) {
    const suffix = uid.slice(1);
    ub.set(m.doc(`users/${uid}`), {
      displayName: `成員${suffix}`,
      lineDisplayName: `暱稱${suffix}`,
      birthday: '1990/01/01',
      teamIds: ['club_a']
    });
  }
  await ub.commit();
  const db = adminDb();
  const tb = db.batch();
  for (const uid of uids) tb.set(db.doc(`cpConfig/launch/testers/${uid}`), { addedAt: new Date() });
  await tb.commit();
}

async function seedCoaches() {
  const m = adminDb(MAIN);
  const b = m.batch();
  b.set(m.doc('users/coach'), { displayName: '教練甲', birthday: '1988/03/03' });
  b.set(m.doc('users/coach2'), { displayName: '教練乙', birthday: '1987/03/03' });
  await b.commit();
  const db = adminDb();
  const tb = db.batch();
  for (const uid of ['coach', 'coach2']) tb.set(db.doc(`cpConfig/launch/testers/${uid}`), { addedAt: new Date() });
  await tb.commit();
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

/** 主站讀取一律失敗的 deps（模擬跨庫讀取失敗）；asia-main 照常。 */
function mainDownDeps(): CpDeps {
  const base = makeDeps();
  const failing = {
    doc: () => ({ get: async () => { throw Object.assign(new Error('UNAVAILABLE: simulated'), { code: 14 }); } }),
    getAll: async () => { throw Object.assign(new Error('UNAVAILABLE: simulated'), { code: 14 }); }
  } as unknown as CpDeps['mainDb'];
  return { ...base, mainDb: failing };
}

const register = (who: Who = TESTER, dv = dvId) =>
  call(handleCpEntry, who, {
    action: 'registerEntry', cid, dvId: dv, teamId: 'club_a', contactName: '聯絡人', contactPhone: '0912-000-000'
  });

const join = (who: Who, number: number, targetEnId = enId) =>
  call(handleCpEntry, who, { action: 'joinRoster', cid, enId: targetEnId, number, position: 'MF', privacyAck: true });

const bulk = (
  uids: string[],
  opts: { source?: string; who?: Who; enId?: string; extra?: Record<string, unknown>; deps?: CpDeps } = {}
) =>
  call(handleCpEntry, opts.who ?? TESTER, {
    action: 'bulkAddRoster', cid, enId: opts.enId ?? enId,
    uids, source: opts.source ?? 'bulk-club', privacyAck: true, ...(opts.extra ?? {})
  }, opts.deps ?? makeDeps());

const entryOf = async (targetEnId = enId) =>
  (await adminDb().doc(`competitions/${cid}/entries/${targetEnId}`).get()).data() as any;

const entryPrivateOf = async (targetEnId = enId) =>
  (await adminDb().doc(`competitions/${cid}/entryPrivate/${targetEnId}`).get()).data() as any;

const rosterDocs = async () =>
  (await adminDb().collection(`competitions/${cid}/roster`).get()).docs.map(d => d.data()) as any[];

const rosterPrivs = async () =>
  (await adminDb().collection(`competitions/${cid}/rosterPrivate`).get()).docs.map(d => d.data()) as any[];

const plIdsOfUid = async (uid: string) =>
  (await adminDb().collection(`competitions/${cid}/rosterPrivate`).where('uid', '==', uid).get()).docs.map(d => d.id);

const bulkOutbox = async () =>
  (await adminDb().collection('cpOutbox').get()).docs.map(d => d.data()).filter(d => d.kind === 'cpBulkRosterAdded') as any[];

const auditsOf = async (action: string) =>
  (await adminDb().collection(`competitions/${cid}/audits`).where('action', '==', action).get()).docs.map(d => d.data()) as any[];

/** 回應不得帶年齡數字、組別年齡設定或生日（attn 代碼只說「要留意什麼」，不含數值）。 */
function expectNoAgeLeak(result: unknown) {
  const s = JSON.stringify(result);
  for (const w of ['minAge', 'maxAge', '"birthday"', '"age"', '1990/01/01']) expect(s).not.toContain(w);
  expect(s).not.toMatch(/\d{4}\/\d{2}\/\d{2}/);
}

describe('bulkAddRoster', () => {
  beforeEach(async () => {
    await resetAll();
    await setupComp();
    await seedMembers(Array.from({ length: 10 }, (_, i) => `m${String(i + 1).padStart(2, '0')}`));
    enId = (await ok<{ enId: string }>(register())).enId;
  });

  it('1. 代表全隊 10 人（bulk-club）成功：名單、cpMine、俱樂部背號帶入、站內信、稽核皆正確', async () => {
    // 這條要斷言稽核整份不含 uid 原文，uid 改用 18 碼的長字串：3 碼 uid（m01～m10）會撞到隨機 enId（例如 en_…m10…）
    // 而偶發誤判（2026-12-09 CI 分片實測重現，顧問 §3.1518 裁定換測試資料、斷言不放寬）。
    // 不用更長：顯示名「暱稱＋uid 第 2 碼起」會被截在 20 字，下面的 displayName 斷言要完整相等。
    const uids = Array.from({ length: 10 }, (_, i) => `m${String(i + 1).padStart(2, '0')}q7Zx3Lk9Vw2Rt8Yp`);
    await seedMembers(uids);
    const teamId = (await entryOf()).teamId;
    await adminDb(MAIN).doc(`teams/${teamId}`).set({
      memberMatchData: {
        [uids[0]]: { jerseyNumber: '7' },
        [uids[1]]: { jerseyNumber: '#10' },
        [uids[2]]: { jerseyNumber: '０８' }
      }
    }, { merge: true });

    const r = await ok<any>(bulk(uids));
    expect(r.mode).toBe('bulk');
    expect(r.added).toHaveLength(10);
    expect(r.skipped).toHaveLength(0);
    expect((await entryOf()).rosterCount).toBe(10);

    // 站內信：恰 10 筆，收件人集合等於 10 人
    const outbox = await bulkOutbox();
    expect(outbox).toHaveLength(10);
    expect(outbox.map(o => o.toUid).sort()).toEqual([...uids].sort());
    for (const o of outbox) {
      expect(o.kind).toBe('cpBulkRosterAdded');
      expect(o.channels).toEqual(['inbox']);
      expect(o.cid).toBe(cid);
      expect(o.compName).not.toBeNull();
      expect(o.entryName).not.toBeNull();
      expect(o.status).toBe('pending');
    }

    // cpMine：每人一份，roles 含 player、plIds 長度 1
    for (const uid of uids) {
      const mine = (await adminDb().doc(`cpMine/${uid}/items/${cid}`).get()).data()!;
      expect(mine.roles).toContain('player');
      expect(mine.plIds).toHaveLength(1);
    }

    // 背號：依俱樂部背號帶入；未給俱樂部背號的人是 null
    const byUid = new Map(r.added.map((a: any) => [a.uid, a.number]));
    expect(byUid.get(uids[0])).toBe(7);
    expect(byUid.get(uids[1])).toBe(10);
    expect(byUid.get(uids[2])).toBe(8);
    for (const uid of uids.slice(3)) expect(byUid.get(uid)).toBeNull();

    const privs = await rosterPrivs();
    const privByUid = new Map(privs.map(p => [p.uid, p]));
    for (const uid of uids.slice(0, 3)) expect(privByUid.get(uid)!.numberSource).toBe('club');
    for (const uid of uids.slice(3)) expect(privByUid.get(uid)!.numberSource).toBe('none');

    // roster 文件欄位與內容
    const rosterKeys = ['createdAt', 'displayName', 'dvId', 'enId', 'isMinor', 'nameSource', 'nickname', 'number', 'originalName', 'position', 'positionText', 'role'];
    for (const a of r.added) {
      const pub = (await adminDb().doc(`competitions/${cid}/roster/${a.plId}`).get()).data()!;
      expect(Object.keys(pub).sort()).toEqual(rosterKeys);
      expect(pub.displayName).toBe(`暱稱${a.uid.slice(1)}`);
      expect(pub.nameSource).toBe('line');
      expect(pub.position).toBeNull();
      expect(pub.positionText).toBeNull();
      expect(pub.nickname).toBeNull();
      const priv = (await adminDb().doc(`competitions/${cid}/rosterPrivate/${a.plId}`).get()).data()!;
      expect(priv).toMatchObject({
        realName: null, uid: a.uid, source: 'bulk-club', addedByUid: 'tester', ageEligible: true, guardianConsent: null
      });
    }

    // 稽核：details 只有 enId、source、added、skipped，且整份不含成員 uid 原文
    const audits = await auditsOf('bulkAddRoster');
    expect(audits).toHaveLength(1);
    const a = audits[0];
    expect(Object.keys(a.details).sort()).toEqual(['added', 'enId', 'skipped', 'source']);
    expect(a.details).toMatchObject({ enId, source: 'bulk-club', added: 10, skipped: 0 });
    const json = JSON.stringify(a);
    for (const uid of uids) expect(json).not.toContain(uid);
  });

  it('2. 已用 1、2、5；俱樂部背號 2、3、空 → 2 被佔寫 null、3、null', async () => {
    await ok(join({ uid: 'm01' }, 1));
    await ok(join({ uid: 'm02' }, 2));
    await ok(join({ uid: 'm03' }, 5));
    const teamId = (await entryOf()).teamId;
    await adminDb(MAIN).doc(`teams/${teamId}`).set({
      memberMatchData: { m04: { jerseyNumber: '2' }, m05: { jerseyNumber: '3' } }
    }, { merge: true });

    const r = await ok<any>(bulk(['m04', 'm05', 'm06']));
    const byUid = new Map(r.added.map((a: any) => [a.uid, a.number]));
    expect(byUid.get('m04')).toBeNull();
    expect(byUid.get('m05')).toBe(3);
    expect(byUid.get('m06')).toBeNull();

    const privByUid = new Map((await rosterPrivs()).map(p => [p.uid, p]));
    expect(privByUid.get('m04')!.numberSource).toBe('none');
    expect(privByUid.get('m05')!.numberSource).toBe('club');
    expect(privByUid.get('m06')!.numberSource).toBe('none');
    expect((await entryOf()).rosterCount).toBe(6);
  });

  it('3. 同批兩人的俱樂部背號都是 7：依 uids 順序前者拿 7、後者 null，整批成功', async () => {
    const teamId = (await entryOf()).teamId;
    await adminDb(MAIN).doc(`teams/${teamId}`).set({
      memberMatchData: { m01: { jerseyNumber: '7' }, m02: { jerseyNumber: '7' } }
    }, { merge: true });

    const r = await ok<any>(bulk(['m01', 'm02']));
    expect(r.added.map((a: any) => a.uid)).toEqual(['m01', 'm02']);
    expect(r.added.map((a: any) => a.number)).toEqual([7, null]);

    const privByUid = new Map((await rosterPrivs()).map(p => [p.uid, p]));
    expect(privByUid.get('m01')!.numberSource).toBe('club');
    expect(privByUid.get('m02')!.numberSource).toBe('none');
    expect((await entryOf()).rosterCount).toBe(2);
  });

  it('4. 無效俱樂部背號 1000、7a、- 都帶成 null；0 帶成 0', async () => {
    const teamId = (await entryOf()).teamId;
    await adminDb(MAIN).doc(`teams/${teamId}`).set({
      memberMatchData: {
        m01: { jerseyNumber: '1000' },
        m02: { jerseyNumber: '7a' },
        m03: { jerseyNumber: '-' },
        m04: { jerseyNumber: '0' }
      }
    }, { merge: true });

    const r = await ok<any>(bulk(['m01', 'm02', 'm03', 'm04']));
    expect(r.added.map((a: any) => a.uid)).toEqual(['m01', 'm02', 'm03', 'm04']);
    expect(r.added.map((a: any) => a.number)).toEqual([null, null, null, 0]);

    const privByUid = new Map((await rosterPrivs()).map(p => [p.uid, p]));
    expect(privByUid.get('m01')!.numberSource).toBe('none');
    expect(privByUid.get('m02')!.numberSource).toBe('none');
    expect(privByUid.get('m03')!.numberSource).toBe('none');
    expect(privByUid.get('m04')!.numberSource).toBe('club');
    expect((await entryOf()).rosterCount).toBe(4);
  });

  it('5. bulk-club 101 人 → BULK_TOO_MANY（params.max===100），什麼都不寫', async () => {
    const out = await bulk(Array.from({ length: 101 }, (_, i) => `u${i}`));
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.error.reason).toBe('BULK_TOO_MANY');
      expect(out.error.code).toBe('invalid-argument');
      expect((out.error.params as any)?.max).toBe(100);
    }
    expect((await rosterDocs()).length).toBe(0);
    expect((await bulkOutbox()).length).toBe(0);
    expect(await auditsOf('bulkAddRoster')).toHaveLength(0);
    expect((await entryOf()).rosterCount).toBe(0);
  });

  it('6. manual-pick 100 人成功（rosterMax 調 150），沒有俱樂部背號時 100 人全部是 null（不再 NUMBER_EXHAUSTED）', async () => {
    const uids = Array.from({ length: 100 }, (_, i) => `m${String(i + 1).padStart(3, '0')}`);
    await seedMembers(uids);
    await adminDb().doc(`competitions/${cid}/divisions/${dvId}`).update({ rosterMax: 150 });

    const r = await ok<any>(bulk(uids, { source: 'manual-pick' }));
    expect(r.mode).toBe('manual');
    expect(r.added).toHaveLength(100);
    expect((await entryOf()).rosterCount).toBe(100);
    expect(r.added.every((a: any) => a.number === null)).toBe(true);

    const privs = await rosterPrivs();
    expect(privs).toHaveLength(100);
    for (const p of privs) expect(p.numberSource).toBe('none');
  });

  it('7. 全隊超額整批不寫；剛好額滿可；超額 1 人也整批拒', async () => {
    await adminDb().doc(`competitions/${cid}/divisions/${dvId}`).update({ rosterMax: 5 });

    const out6 = await bulk(['m01', 'm02', 'm03', 'm04', 'm05', 'm06']);
    expect(out6.ok).toBe(false);
    if (!out6.ok) {
      expect(out6.error.reason).toBe('ROSTER_FULL');
      expect(out6.error.code).toBe('resource-exhausted');
      expect(out6.error.params as any).toMatchObject({ max: 5, requested: 6 });
    }
    expect((await rosterDocs()).length).toBe(0);

    await ok(join({ uid: 'm01' }, 1));
    await ok(join({ uid: 'm02' }, 2));

    const out4 = await bulk(['m03', 'm04', 'm05', 'm06']);
    expect(out4.ok).toBe(false);
    if (!out4.ok) {
      expect(out4.error.reason).toBe('ROSTER_FULL');
      expect(out4.error.params as any).toMatchObject({ max: 5, requested: 4 });
    }
    expect((await entryOf()).rosterCount).toBe(2);

    const r3 = await ok<any>(bulk(['m03', 'm04', 'm05']));
    expect(r3.added).toHaveLength(3);
    expect((await entryOf()).rosterCount).toBe(5);
  });

  it('8. manual 超額部分成功：前 3 個加入，其餘 ROSTER_FULL', async () => {
    await adminDb().doc(`competitions/${cid}/divisions/${dvId}`).update({ rosterMax: 5 });
    await ok(join({ uid: 'm01' }, 11));
    await ok(join({ uid: 'm02' }, 12));

    const r = await ok<any>(bulk(['m03', 'm04', 'm05', 'm06', 'm07'], { source: 'manual-pick' }));
    expect(r.added.map((a: any) => a.uid)).toEqual(['m03', 'm04', 'm05']);
    expect(r.skipped).toEqual([
      { uid: 'm06', reason: 'ROSTER_FULL' },
      { uid: 'm07', reason: 'ROSTER_FULL' }
    ]);
    expect((await entryOf()).rosterCount).toBe(5);
  });

  it('9a. 未成年（成人組）→ 照樣加入、attn minor；公開名遮字不帶原名、role user、待補真名與監護人同意', async () => {
    const fm = await firstMatchMs();
    await seedMembers(['x9a']);
    await adminDb(MAIN).doc('users/x9a').update({ birthday: birthdayForAge(15, fm), lineDisplayName: '林小傑', role: 'coach' });

    const r = await ok<any>(bulk(['x9a', 'm02']));
    expect(r.added.map((a: any) => [a.uid, a.attn])).toEqual([['x9a', ['minor']], ['m02', []]]);
    expect(r.skipped).toEqual([]);
    expectNoAgeLeak(r);
    const [plId] = await plIdsOfUid('x9a');
    const pub = (await adminDb().doc(`competitions/${cid}/roster/${plId}`).get()).data() as any;
    expect(pub.isMinor).toBe(true);
    expect(pub.role).toBe('user');
    expect(pub.displayName).not.toContain('小傑');
    expect(pub.displayName.startsWith('林')).toBe(true);
    expect('originalName' in pub).toBe(false);
    expect('nickname' in pub).toBe(false);
    const priv = (await adminDb().doc(`competitions/${cid}/rosterPrivate/${plId}`).get()).data() as any;
    expect(priv).toMatchObject({ isMinor: true, guardianConsent: false, realName: null, ageEligible: true });
    expect('ageUnknown' in priv).toBe(false);
    expect((await bulkOutbox()).map(o => o.toUid).sort()).toEqual(['m02', 'x9a']);
  });

  it('9b. U16 組：成人年齡不符照樣加入（ageMismatch、不保護），未成年符合者 minor', async () => {
    const youthEnId = (await ok<{ enId: string }>(register(TESTER, youthDv))).enId;
    const fm = await firstMatchMs();
    await seedMembers(['x9b', 'y9b']);
    await adminDb(MAIN).doc('users/y9b').update({ birthday: birthdayForAge(14, fm) });

    const r = await ok<any>(bulk(['x9b', 'y9b'], { enId: youthEnId }));
    const attnOf = new Map(r.added.map((a: any) => [a.uid, a.attn]));
    expect(attnOf.get('x9b')).toEqual(expect.arrayContaining(['ageMismatch']));
    expect(attnOf.get('x9b')).not.toContain('minor');
    expect(attnOf.get('y9b')).toEqual(expect.arrayContaining(['minor']));
    expect(attnOf.get('y9b')).not.toContain('ageMismatch');
    expectNoAgeLeak(r);
    const [px] = await plIdsOfUid('x9b');
    const privX = (await adminDb().doc(`competitions/${cid}/rosterPrivate/${px}`).get()).data() as any;
    expect(privX).toMatchObject({ isMinor: false, ageEligible: false, guardianConsent: null });
    expect((await entryOf(youthEnId)).rosterCount).toBe(2);
  });

  it('9b2. 年齡限制組別但不要求真名：成人年齡不符只標 ageMismatch', async () => {
    const youthEnId = (await ok<{ enId: string }>(register(TESTER, youthDv))).enId;
    await adminDb().doc(`competitions/${cid}/divisions/${youthDv}`).update({ requireRealName: false });
    await seedMembers(['x9f']);
    const r = await ok<any>(bulk(['x9f'], { enId: youthEnId }));
    expect(r.added.map((a: any) => [a.uid, a.attn])).toEqual([['x9f', ['ageMismatch']]]);
    expect(r.skipped).toEqual([]);
    expectNoAgeLeak(r);
    const [pl] = await plIdsOfUid('x9f');
    const pub = (await adminDb().doc(`competitions/${cid}/roster/${pl}`).get()).data() as any;
    expect(pub).toMatchObject({ isMinor: false, displayName: '暱稱9f', originalName: '暱稱9f' });
  });

  it('9c. 未填生日 → 照樣加入、attn birthdayMissing，比照未成年保護並記 ageUnknown', async () => {
    await adminDb(MAIN).doc('users/x9c').set({ displayName: '成員9c', lineDisplayName: '暱稱9c', teamIds: ['club_a'] });
    const r = await ok<any>(bulk(['x9c', 'm02']));
    expect(r.added.map((a: any) => [a.uid, a.attn])).toEqual([['x9c', ['birthdayMissing']], ['m02', []]]);
    expectNoAgeLeak(r);
    const [pl] = await plIdsOfUid('x9c');
    const pub = (await adminDb().doc(`competitions/${cid}/roster/${pl}`).get()).data() as any;
    expect(pub.isMinor).toBe(true);
    expect(pub.displayName).not.toBe('暱稱9c');
    expect('originalName' in pub).toBe(false);
    const priv = (await adminDb().doc(`competitions/${cid}/rosterPrivate/${pl}`).get()).data() as any;
    expect(priv).toMatchObject({ isMinor: true, guardianConsent: false, ageUnknown: true, ageEligible: null });
  });

  it('9d. 組別 requireRealName → 照樣加入、attn realName，realName 待補', async () => {
    await adminDb().doc(`competitions/${cid}/divisions/${dvId}`).update({ requireRealName: true });
    const r = await ok<any>(bulk(['m01', 'm02']));
    expect(r.added.map((a: any) => [a.uid, a.attn])).toEqual([['m01', ['realName']], ['m02', ['realName']]]);
    expect(r.skipped).toEqual([]);
    expectNoAgeLeak(r);
    expect((await rosterPrivs()).every(p => p.realName === null)).toBe(true);
  });

  it('9e. 沒有名字 → 照樣加入、attn noName，公開名「球員」', async () => {
    await adminDb(MAIN).doc('users/x9e').set({ birthday: '1990/01/01', teamIds: ['club_a'] });
    const r = await ok<any>(bulk(['x9e', 'm02']));
    expect(r.added.map((a: any) => [a.uid, a.attn])).toEqual([['x9e', ['noName']], ['m02', []]]);
    expectNoAgeLeak(r);
    const [pl] = await plIdsOfUid('x9e');
    const pub = (await adminDb().doc(`competitions/${cid}/roster/${pl}`).get()).data() as any;
    expect(pub).toMatchObject({ displayName: '球員', isMinor: false });
    expect('originalName' in pub).toBe(false);
  });

  it('10. 本隊成員而帳號停權（新舊欄位）→ ACCOUNT_UNAVAILABLE；不是本隊成員（不存在、停權或正常）一律 NOT_CLUB_MEMBER', async () => {
    await seedMembers(['xr1', 'xr2', 'xr3', 'xn4']);
    await adminDb(MAIN).doc('users/xr1').update({ isRestricted: true });
    await adminDb(MAIN).doc('users/xr2').update({ restricted: true });
    await adminDb(MAIN).doc('users/xr3').update({ restricted: true, teamIds: [] });
    await adminDb(MAIN).doc('users/xn4').update({ teamIds: [] });

    const r = await ok<any>(bulk(['xr1', 'xr2', 'nouser1', 'xr3', 'xn4', 'm02']));
    expect(r.added.map((a: any) => a.uid)).toEqual(['m02']);
    expect(r.skipped).toEqual([
      { uid: 'xr1', reason: 'NOT_MEMBER', detail: 'ACCOUNT_UNAVAILABLE' },
      { uid: 'xr2', reason: 'NOT_MEMBER', detail: 'ACCOUNT_UNAVAILABLE' },
      { uid: 'nouser1', reason: 'NOT_MEMBER', detail: 'NOT_CLUB_MEMBER' },
      { uid: 'xr3', reason: 'NOT_MEMBER', detail: 'NOT_CLUB_MEMBER' },
      { uid: 'xn4', reason: 'NOT_MEMBER', detail: 'NOT_CLUB_MEMBER' }
    ]);
  });

  it('11. 小組隊：只加 memberUids 內的人；幹部不在小組也是 NOT_MEMBER＋NOT_CLUB_MEMBER', async () => {
    await seedTeamWithSubgroup(['m01', 'm02'], []);
    const sgEnId = (await ok<{ enId: string }>(call(handleCpEntry, TESTER, {
      action: 'registerEntry', cid, dvId, teamId: 'club_a', subgroupId: 'sg01', subgroupGen: GEN
    }))).enId;

    const r = await ok<any>(bulk(['m01', 'm02', 'm03', 'tester'], { enId: sgEnId }));
    expect(r.added.map((a: any) => a.uid).sort()).toEqual(['m01', 'm02']);
    const skipped = new Map(r.skipped.map((s: any) => [s.uid, [s.reason, s.detail]]));
    expect(skipped.get('m03')).toEqual(['NOT_MEMBER', 'NOT_CLUB_MEMBER']);
    expect(skipped.get('tester')).toEqual(['NOT_MEMBER', 'NOT_CLUB_MEMBER']);
  });

  it('12. 同報隊已在名單 → ALREADY_JOINED', async () => {
    await ok(join({ uid: 'm01' }, 1));
    const r = await ok<any>(bulk(['m01', 'm02']));
    expect(r.added.map((a: any) => a.uid)).toEqual(['m02']);
    expect(r.skipped).toEqual([{ uid: 'm01', reason: 'ALREADY_JOINED' }]);
  });

  it('13. 已在別隊名單 → ALREADY_IN_ROSTER', async () => {
    const dv2EnId = (await ok<{ enId: string }>(register(TESTER, dv2))).enId;
    await ok(join({ uid: 'm05' }, 5, dv2EnId));

    const r = await ok<any>(bulk(['m05', 'm02']));
    expect(r.added.map((a: any) => a.uid)).toEqual(['m02']);
    expect(r.skipped).toEqual([{ uid: 'm05', reason: 'ALREADY_IN_ROSTER' }]);
  });

  it('14. 本人退出後：記 selfLeftHashes、再一鍵 SELF_LEFT、本人再 joinRoster 仍成功', async () => {
    await ok(bulk(['m01']));
    const plId = (await plIdsOfUid('m01'))[0];
    await ok(call(handleCpEntry, { uid: 'm01' }, { action: 'leaveRoster', cid, plId }));

    const ep = await entryPrivateOf();
    const hashes: string[] = ep.selfLeftHashes ?? [];
    const h = actorHash(cid, 'm01');
    expect(hashes).toContain(h);
    expect(h).toMatch(/^[0-9a-f]{16}$/);
    expect(hashes.join(',')).not.toContain('m01');

    const out1 = await bulk(['m01']);
    expect(out1.ok).toBe(true);
    if (out1.ok) {
      expect((out1.result as any).added).toHaveLength(0);
      expect((out1.result as any).skipped).toEqual([{ uid: 'm01', reason: 'SELF_LEFT' }]);
    }
    const out2 = await bulk(['m01'], { source: 'manual-pick' });
    expect(out2.ok).toBe(true);
    if (out2.ok) {
      expect((out2.result as any).skipped).toEqual([{ uid: 'm01', reason: 'SELF_LEFT' }]);
    }
    expect((await entryOf()).rosterCount).toBe(0);

    await ok(join({ uid: 'm01' }, 10));
    expect((await entryOf()).rosterCount).toBe(1);
  });

  it('14b. 本人退出後又自己回來報名：一鍵與手動勾選都歸「已在名單」，不是 SELF_LEFT', async () => {
    await ok(bulk(['m01']));
    const plId = (await plIdsOfUid('m01'))[0];
    await ok(call(handleCpEntry, { uid: 'm01' }, { action: 'leaveRoster', cid, plId }));
    await ok(join({ uid: 'm01' }, 10));
    const out1 = await bulk(['m01']);
    expect(out1.ok).toBe(true);
    if (out1.ok) expect((out1.result as any).skipped).toEqual([{ uid: 'm01', reason: 'ALREADY_JOINED' }]);
    const out2 = await bulk(['m01'], { source: 'manual-pick' });
    expect(out2.ok).toBe(true);
    if (out2.ok) expect((out2.result as any).skipped).toEqual([{ uid: 'm01', reason: 'ALREADY_JOINED' }]);
    expect((await entryOf()).rosterCount).toBe(1);
  });

  it('15. 代表移除他人後可再加入（不記 selfLeft）', async () => {
    await ok(bulk(['m02']));
    const plId = (await plIdsOfUid('m02'))[0];
    await ok(call(handleCpEntry, TESTER, { action: 'leaveRoster', cid, plId }));

    const ep = await entryPrivateOf();
    expect(ep.selfLeftHashes ?? []).not.toContain(actorHash(cid, 'm02'));

    const r = await ok<any>(bulk(['m02']));
    expect(r.added).toHaveLength(1);
    expect(r.added[0].uid).toBe('m02');
  });

  it('16. 站內信只寄一次；notifiedHashes 含雜湊不含原文', async () => {
    await ok(bulk(['m01', 'm02', 'm03']));
    const plId = (await plIdsOfUid('m02'))[0];
    await ok(call(handleCpEntry, TESTER, { action: 'leaveRoster', cid, plId }));
    await ok(bulk(['m02']));

    const outbox = await bulkOutbox();
    expect(outbox.filter(o => o.toUid === 'm02')).toHaveLength(1);
    expect(outbox.filter(o => o.toUid === 'm01')).toHaveLength(1);
    expect(outbox.filter(o => o.toUid === 'm03')).toHaveLength(1);

    const ep = await entryPrivateOf();
    const notified: string[] = ep.notifiedHashes ?? [];
    expect(notified).toContain(actorHash(cid, 'm02'));
    expect(notified.join(',')).not.toContain('m02');
  });

  it('17a. 非代表、非俱樂部測試者、manual-pick 都不能繞過權限', async () => {
    await fails(bulk(['m01'], { who: TESTER2 }), 'NOT_CLUB_REP', 'permission-denied');
    await fails(bulk(['m01'], { who: TESTER3 }), 'NOT_CLUB_REP', 'permission-denied');
    await fails(bulk(['m01'], { who: TESTER2, source: 'manual-pick' }), 'NOT_CLUB_REP', 'permission-denied');
  });

  it('17b. 教練報的隊：報隊教練可一鍵加人，另一位教練 NOT_ENTRY_MANAGER', async () => {
    const COACH: Who = { uid: 'coach' };
    const COACH2: Who = { uid: 'coach2' };
    await seedCoaches();
    await seedTeamWithSubgroup(['coach', 'm01', 'm02'], ['coach', 'coach2']);

    const coachEnId = (await ok<{ enId: string }>(call(handleCpEntry, COACH, {
      action: 'registerEntry', cid, dvId, teamId: 'club_a', subgroupId: 'sg01', subgroupGen: GEN
    }))).enId;

    const r = await ok<any>(bulk(['m01'], { who: COACH, enId: coachEnId }));
    expect(r.added.map((a: any) => a.uid)).toEqual(['m01']);
    await fails(bulk(['m02'], { who: COACH2, enId: coachEnId }), 'NOT_ENTRY_MANAGER', 'permission-denied');
  });

  it('18. 輸入檢查：多帶鍵、未帶 privacyAck、source 列舉、uids、enId、報隊不存在', async () => {
    await fails(bulk(['m01'], { extra: { foo: 1 } }), 'UNKNOWN_FIELD');
    await fails(call(handleCpEntry, TESTER, {
      action: 'bulkAddRoster', cid, enId, uids: ['m01'], source: 'bulk-club', privacyAck: false
    }), 'PRIVACY_ACK_REQUIRED');
    await fails(bulk(['m01'], { source: 'bad' }), 'FIELD_ENUM');
    await fails(bulk([]), 'BULK_EMPTY');
    await fails(bulk(['a/b']), 'FIELD_FORMAT');
    await fails(bulk(['m01'], { extra: { enId: 'a/b' } }), 'BAD_ID');
    await fails(bulk(['m01'], { extra: { enId: `en_${'z'.repeat(20)}` } }), 'ENTRY_NOT_FOUND', 'not-found');
  });

  it('19a. 名單已鎖定 → ROSTERS_LOCKED', async () => {
    await adminDb().doc(`competitions/${cid}`).update({ rostersLockedAt: Timestamp.fromMillis(Date.now()) });
    await fails(bulk(['m01']), 'ROSTERS_LOCKED', 'failed-precondition');
  });

  it('19b. 已開賽 → COMPETITION_STARTED', async () => {
    await fails(bulk(['m01'], { deps: makeDeps(25 * DAY) }), 'COMPETITION_STARTED');
  });

  it('19c. 報隊 withdrawn → ENTRY_STATE', async () => {
    await adminDb().doc(`competitions/${cid}/entries/${enId}`).update({ status: 'withdrawn' });
    await fails(bulk(['m01']), 'ENTRY_STATE');
  });

  it('19d. 已達 rosterMax 的報隊 → ROSTER_FULL', async () => {
    await adminDb().doc(`competitions/${cid}/divisions/${dvId}`).update({ rosterMax: 1 });
    await adminDb().doc(`competitions/${cid}/entries/${enId}`).update({ rosterCount: 1 });
    await fails(bulk(['m01']), 'ROSTER_FULL', 'resource-exhausted');
  });

  it('19e. entryPrivate 文件被刪 → ENTRY_STATE', async () => {
    await adminDb().doc(`competitions/${cid}/entryPrivate/${enId}`).delete();
    await fails(bulk(['m01']), 'ENTRY_STATE');
  });

  it('20. 主站讀取失敗 fail-closed：MAIN_DB_UNAVAILABLE 且完全沒寫', async () => {
    await fails(bulk(['m01'], { deps: mainDownDeps() }), 'MAIN_DB_UNAVAILABLE', 'unavailable');
    expect((await rosterDocs()).length).toBe(0);
    expect((await bulkOutbox()).length).toBe(0);
    expect(await auditsOf('bulkAddRoster')).toHaveLength(0);
    expect((await entryOf()).rosterCount).toBe(0);
  });

  it('21. N=0：全被跳過時回 added: []，不寫 entry、audit、cpOutbox', async () => {
    await ok(join({ uid: 'm01' }, 1));
    const before = await entryOf();
    const beforeUpdated = before.updatedAt.toMillis();

    const r = await ok<any>(bulk(['m01']));
    expect(r.added).toEqual([]);
    expect(r.skipped).toEqual([{ uid: 'm01', reason: 'ALREADY_JOINED' }]);

    const after = await entryOf();
    expect(after.rosterCount).toBe(before.rosterCount);
    expect(after.updatedAt.toMillis()).toBe(beforeUpdated);
    expect(await auditsOf('bulkAddRoster')).toHaveLength(0);
    expect((await bulkOutbox()).length).toBe(0);
  });

  it('22. 回應不含 uid 以外的個資：暱稱與生日字串', async () => {
    const r = await ok<any>(bulk(['m01', 'm02']));
    const s = JSON.stringify(r);
    expect(s).not.toContain('暱稱01');
    expect(s).not.toContain('暱稱02');
    expect(s).not.toContain('1990/01/01');
  });

  it('23. 生日不入庫：roster／rosterPrivate／audits／entryPrivate 找不到生日欄位或值', async () => {
    await ok(bulk(['m01', 'm02']));
    const hits = await scanAll(
      [`competitions/${cid}/roster`, `competitions/${cid}/rosterPrivate`, `competitions/${cid}/audits`, `competitions/${cid}/entryPrivate`],
      (k, v) => /birth/i.test(k) || v === '1990/01/01'
    );
    expect(hits).toEqual([]);
  });

  it('24. 並發 1：bulk 與本人 join 同 uid，rosterPrivate 最多一份、rosterCount 等於成功數', async () => {
    const uids = ['m01', 'm02', 'm03', 'm04', 'm05'];
    let success = 0;
    for (const uid of uids) {
      const [b, j] = await Promise.all([bulk([uid]), join({ uid }, 9)]);
      const bulkAdded = b.ok ? (b.result as any).added.length : 0;
      const joinAdded = j.ok ? 1 : 0;
      expect(bulkAdded + joinAdded).toBeLessThanOrEqual(1);
      if (bulkAdded + joinAdded === 1) success++;
      const privs = await adminDb().collection(`competitions/${cid}/rosterPrivate`).where('uid', '==', uid).get();
      expect(privs.size).toBeLessThanOrEqual(1);
    }
    expect(success).toBeGreaterThanOrEqual(1);
    expect((await entryOf()).rosterCount).toBe(success);
  });

  it('25. 並發 2：兩個 bulk 各 5 人同報隊 → 都成功、共 10 人、俱樂部背號不重複', async () => {
    const a = ['m01', 'm02', 'm03', 'm04', 'm05'];
    const b = ['m06', 'm07', 'm08', 'm09', 'm10'];
    const teamId = (await entryOf()).teamId;
    const memberMatchData: Record<string, unknown> = {};
    [...a, ...b].forEach((uid, i) => { memberMatchData[uid] = { jerseyNumber: String(i + 1) }; });
    await adminDb(MAIN).doc(`teams/${teamId}`).set({ memberMatchData }, { merge: true });

    const [ra, rb] = await Promise.all([bulk(a), bulk(b)]);
    expect(ra.ok).toBe(true);
    expect(rb.ok).toBe(true);
    expect((await entryOf()).rosterCount).toBe(10);
    const roster = await rosterDocs();
    expect(roster).toHaveLength(10);

    const nums = roster.map(d => d.number).filter((n: unknown) => n !== null);
    expect(nums).toHaveLength(10);
    expect(new Set(nums).size).toBe(10);
    const successCount = (ra.ok ? (ra.result as any).added.length : 0) + (rb.ok ? (rb.result as any).added.length : 0);
    expect(nums.length).toBe(successCount);
  });

  it('26. 並發 3：bulk 俱樂部背號 7 與代填 7 同時搶號 → 7 至多一人、人數與 rosterCount 一致', async () => {
    const teamId = (await entryOf()).teamId;
    await adminDb(MAIN).doc(`teams/${teamId}`).set({
      memberMatchData: { m01: { jerseyNumber: '7' } }
    }, { merge: true });

    const proxy = call(handleCpEntry, TESTER, {
      action: 'addRosterByRep', cid, enId, number: 7, realName: '代填七', privacyAck: true
    });
    // 模擬器偶發把落敗交易回成「Transaction is invalid or closed」（正式環境是 ABORTED、SDK 自動重試；
    // 先例見 host-switch.test.ts 的 settleEmuQuirk）：該方沒有寫入，重送一次再判斷，其他失敗照原樣斷言。
    const quirk = (out: Awaited<ReturnType<typeof call>>) => {
      const cause = (out as { cause?: { message?: unknown } }).cause;
      return !out.ok && out.error.reason === 'INTERNAL' && /Transaction is invalid or closed/.test(String(cause?.message ?? ''));
    };
    let [rb, rr] = await Promise.all([bulk(['m01']), proxy]);
    if (quirk(rb)) rb = await bulk(['m01']);
    if (quirk(rr)) rr = await call(handleCpEntry, TESTER, {
      action: 'addRosterByRep', cid, enId, number: 7, realName: '代填七', privacyAck: true
    });
    expect(rb.ok).toBe(true);
    if (!rr.ok) expect(rr.error.reason).toBe('NUMBER_TAKEN');

    const roster = await rosterDocs();
    expect(roster.filter(d => d.number === 7).length).toBeLessThanOrEqual(1);
    expect((await entryOf()).rosterCount).toBe(roster.length);
  });
});

describe('批量加入後補資料（updateRosterPlayer realName／guardianConsent、recheckRosterAge）', () => {
  beforeEach(async () => {
    await resetAll();
    await setupComp();
    await seedMembers(['m01', 'm02']);
    enId = (await ok<{ enId: string }>(register())).enId;
  });

  const fill = (plId: string, extra: Record<string, unknown>, who: Who = TESTER) =>
    call(handleCpEntry, who, { action: 'updateRosterPlayer', cid, plId, ...extra });
  const pubOf = async (plId: string) => (await adminDb().doc(`competitions/${cid}/roster/${plId}`).get()).data() as any;
  const privOf = async (plId: string) => (await adminDb().doc(`competitions/${cid}/rosterPrivate/${plId}`).get()).data() as any;

  async function addMinor(uid = 'k01') {
    const fm = await firstMatchMs();
    await seedMembers([uid]);
    await adminDb(MAIN).doc(`users/${uid}`).update({ birthday: birthdayForAge(12, fm) });
    await ok(bulk([uid]));
    return (await plIdsOfUid(uid))[0];
  }

  it('F1. 未成年列：代表補真名＋監護人同意 → 私密寫入、公開名改真名遮字、稽核只記欄位名', async () => {
    const plId = await addMinor();
    await ok(fill(plId, { realName: '王大明', guardianConsent: true }));
    const priv = await privOf(plId);
    expect(priv).toMatchObject({ realName: '王大明', guardianConsent: true, isMinor: true });
    const pub = await pubOf(plId);
    expect(pub.displayName).not.toContain('大明');
    expect(pub.displayName.startsWith('王')).toBe(true);
    const audits = await auditsOf('updateRosterPlayer');
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits[0])).not.toContain('王大明');
  });

  it('F2. 監護人同意要有真名；只收 true；成年列不收監護人同意', async () => {
    const plId = await addMinor();
    await fails(fill(plId, { guardianConsent: true }), 'REAL_NAME_REQUIRED');
    await fails(fill(plId, { guardianConsent: false }), 'FIELD_FORMAT');
    await ok(bulk(['m01']));
    const [adultPl] = await plIdsOfUid('m01');
    await fails(fill(adultPl, { realName: '陳成年', guardianConsent: true }), 'GUARDIAN_NOT_NEEDED');
  });

  it('F3. 成年列補真名：只寫私密，公開名不變（真名不進公開名單）', async () => {
    await adminDb().doc(`competitions/${cid}/divisions/${dvId}`).update({ requireRealName: true });
    await ok(bulk(['m01']));
    const [plId] = await plIdsOfUid('m01');
    const before = (await pubOf(plId)).displayName;
    await ok(fill(plId, { realName: '陳成年' }));
    expect((await privOf(plId)).realName).toBe('陳成年');
    expect((await pubOf(plId)).displayName).toBe(before);
    expect(JSON.stringify(await rosterDocs())).not.toContain('陳成年');
  });

  it('F4. 非批量加入的列（本人登錄）不得由代表補真名或同意', async () => {
    await ok(join({ uid: 'm02' }, 9));
    const [plId] = await plIdsOfUid('m02');
    await fails(fill(plId, { realName: '改寫' }), 'FILL_NOT_ALLOWED');
  });

  it('F5. 非報隊管理者不得補資料', async () => {
    const plId = await addMinor();
    await fails(fill(plId, { realName: '王大明' }, TESTER2), 'NOT_CLUB_REP');
  });

  it('F6. 真名禁詞與長度檢查', async () => {
    const plId = await addMinor();
    await fails(fill(plId, { realName: '' }), 'FIELD_REQUIRED');
    await fails(fill(plId, { realName: 'x'.repeat(41) }), 'FIELD_LENGTH');
    await setBannedWords();
    await fails(fill(plId, { realName: '官方代表' }), 'BANNED_WORD');
  });

  it('F8. 補真名與監護人同意只給代表或報隊教練：本人、該俱樂部其他教練、主辦、協辦、管理員都不得帶', async () => {
    const plId = await addMinor();
    await adminDb().doc('cpClubs/club_a').update({ coachUids: ['coachX'] });
    const db = adminDb();
    await db.doc(`competitions/${cid}/staff/hostP`).set({ roles: ['host'] });
    await db.doc(`competitions/${cid}/staff/coHostP`).set({ roles: ['coHost'] });
    for (const uid of ['coachX', 'hostP', 'coHostP']) {
      await adminDb(MAIN).doc(`users/${uid}`).set({ displayName: uid, birthday: '1990/01/01' }, { merge: true });
      await db.doc(`cpConfig/launch/testers/${uid}`).set({ addedAt: new Date() });
    }
    for (const who of [{ uid: 'k01' }, { uid: 'coachX' }, { uid: 'hostP' }, { uid: 'coHostP' }, ADMIN] as Who[]) {
      await fails(fill(plId, { realName: '王大明' }, who), 'NOT_CLUB_REP', 'permission-denied');
      await fails(fill(plId, { guardianConsent: true }, who), 'NOT_CLUB_REP', 'permission-denied');
      // 混在本人可改欄位裡也一樣
      await fails(fill(plId, { number: 5, realName: '王大明' }, who), 'NOT_CLUB_REP', 'permission-denied');
    }
    expect((await privOf(plId)).realName ?? null).toBeNull();
    // 這些人照樣能改背號（放寬的編輯權不受影響）
    await ok(fill(plId, { number: 5 }, { uid: 'k01' }));
    await ok(fill(plId, { number: 6 }, { uid: 'coachX' }));
  });

  it('F9. 未成年列補真名：已有暱稱維持暱稱；沒有暱稱才用真名遮字；同一次清空暱稱以新真名遮字', async () => {
    const plId = await addMinor();
    await ok(fill(plId, { nickname: '小飛' }));
    await ok(fill(plId, { realName: '王大明' }));
    expect((await pubOf(plId)).displayName).toBe('小飛');
    await ok(fill(plId, { nickname: '', realName: '李小華' }));
    const pub = await pubOf(plId);
    expect(pub.nickname ?? null).toBeNull();
    expect(pub.displayName.startsWith('李')).toBe(true);
    expect(pub.displayName).not.toContain('小華');
    const pl2 = await addMinor('k02');
    await ok(fill(pl2, { realName: '陳一二' }));
    expect((await pubOf(pl2)).displayName.startsWith('陳')).toBe(true);
  });

  it('F7. 已勾同意的未成年列改真名而沒一起勾 → 監護人同意改回待補；一起勾則維持', async () => {
    const plId = await addMinor();
    await ok(fill(plId, { realName: '王大明', guardianConsent: true }));
    await ok(fill(plId, { realName: '王小明' }));
    expect(await privOf(plId)).toMatchObject({ realName: '王小明', guardianConsent: false });
    await ok(fill(plId, { realName: '王中明', guardianConsent: true }));
    expect(await privOf(plId)).toMatchObject({ realName: '王中明', guardianConsent: true });
  });

  it('R1. 生日不明列：本人補成年生日後重新核對 → 解除保護、公開名改回本人名字', async () => {
    await adminDb(MAIN).doc('users/u01').set({ displayName: '成員u01', lineDisplayName: '暱稱u01', teamIds: ['club_a'] });
    await adminDb().doc('cpConfig/launch/testers/u01').set({ addedAt: new Date() });
    await ok(bulk(['u01']));
    const [plId] = await plIdsOfUid('u01');
    expect((await pubOf(plId)).isMinor).toBe(true);
    await adminDb(MAIN).doc('users/u01').update({ birthday: '1990/01/01' });
    const r = await ok<any>(call(handleCpEntry, TESTER, { action: 'recheckRosterAge', cid, enId }));
    expect(r.updated).toBe(1);
    expect(await pubOf(plId)).toMatchObject({ isMinor: false, displayName: '暱稱u01', originalName: '暱稱u01' });
    const priv = await privOf(plId);
    expect(priv).toMatchObject({ isMinor: false, guardianConsent: null, ageEligible: true });
    expect('ageUnknown' in priv).toBe(false);
  });

  it('R2. 生日不明列：補的是未成年生日 → 維持保護，只清 ageUnknown；還沒補 → 維持保護、不列入待代填', async () => {
    await adminDb(MAIN).doc('users/u02').set({ displayName: '成員u02', lineDisplayName: '暱稱u02', teamIds: ['club_a'] });
    await adminDb().doc('cpConfig/launch/testers/u02').set({ addedAt: new Date() });
    await ok(bulk(['u02']));
    const [plId] = await plIdsOfUid('u02');
    let r = await ok<any>(call(handleCpEntry, TESTER, { action: 'recheckRosterAge', cid, enId }));
    expect(r).toMatchObject({ updated: 0, needsProxy: [] });
    expect((await privOf(plId)).ageUnknown).toBe(true);
    const fm = await firstMatchMs();
    await adminDb(MAIN).doc('users/u02').update({ birthday: birthdayForAge(13, fm) });
    r = await ok<any>(call(handleCpEntry, TESTER, { action: 'recheckRosterAge', cid, enId }));
    expect(r.updated).toBe(1);
    expect((await pubOf(plId)).isMinor).toBe(true);
    expect((await pubOf(plId)).displayName).not.toBe('暱稱u02');
    const priv = await privOf(plId);
    expect(priv.isMinor).toBe(true);
    expect('ageUnknown' in priv).toBe(false);
  });

  it('R3. 批量加入的年齡不符列：組別年齡版號更新後重新核對 → 照實寫 ageEligible:false 並更新版號，不列入待代填', async () => {
    const youthEnId = (await ok<{ enId: string }>(register(TESTER, youthDv))).enId;
    await adminDb().doc(`competitions/${cid}/divisions/${youthDv}`).update({ requireRealName: false });
    await seedMembers(['x9r']);
    await ok(bulk(['x9r'], { enId: youthEnId }));
    const [pl] = await plIdsOfUid('x9r');
    await adminDb().doc(`competitions/${cid}/divisions/${youthDv}`).update({ ageRuleVer: 5 });
    const r = await ok<any>(call(handleCpEntry, TESTER, { action: 'recheckRosterAge', cid, enId: youthEnId }));
    expect(r).toMatchObject({ updated: 1, needsProxy: [] });
    expect(await privOf(pl)).toMatchObject({ ageEligible: false, ageRuleVer: 5 });
  });

  it('R4. 年齡限制組別的生日待補列：版號更新後重新核對 → 只更新版號，保護與 ageUnknown 不動，不列入待代填', async () => {
    const youthEnId = (await ok<{ enId: string }>(register(TESTER, youthDv))).enId;
    await adminDb().doc(`competitions/${cid}/divisions/${youthDv}`).update({ requireRealName: false });
    await adminDb(MAIN).doc('users/u03').set({ displayName: '成員u03', lineDisplayName: '暱稱u03', teamIds: ['club_a'] });
    await adminDb().doc('cpConfig/launch/testers/u03').set({ addedAt: new Date() });
    await ok(bulk(['u03'], { enId: youthEnId }));
    const [pl] = await plIdsOfUid('u03');
    await adminDb().doc(`competitions/${cid}/divisions/${youthDv}`).update({ ageRuleVer: 5 });
    const r = await ok<any>(call(handleCpEntry, TESTER, { action: 'recheckRosterAge', cid, enId: youthEnId }));
    expect(r).toMatchObject({ updated: 1, needsProxy: [] });
    expect(await privOf(pl)).toMatchObject({ ageUnknown: true, isMinor: true, ageRuleVer: 5 });
    expect((await pubOf(pl)).isMinor).toBe(true);
  });

  it('F10. 教練報的隊：報隊教練可補真名，該俱樂部另一位教練 NOT_ENTRY_MANAGER', async () => {
    const COACH: Who = { uid: 'coach' };
    await seedCoaches();
    const fm = await firstMatchMs();
    await seedMembers(['k05']);
    await adminDb(MAIN).doc('users/k05').update({ birthday: birthdayForAge(12, fm) });
    await seedTeamWithSubgroup(['coach', 'k05'], ['coach', 'coach2']);
    const coachEnId = (await ok<{ enId: string }>(call(handleCpEntry, COACH, {
      action: 'registerEntry', cid, dvId, teamId: 'club_a', subgroupId: 'sg01', subgroupGen: GEN
    }))).enId;
    await ok(bulk(['k05'], { who: COACH, enId: coachEnId }));
    const [plId] = await plIdsOfUid('k05');
    await fails(fill(plId, { realName: '王小五' }, { uid: 'coach2' }), 'NOT_ENTRY_MANAGER', 'permission-denied');
    await fails(fill(plId, { guardianConsent: true }, { uid: 'coach2' }), 'NOT_ENTRY_MANAGER', 'permission-denied');
    await ok(fill(plId, { realName: '王小五', guardianConsent: true }, COACH));
    expect(await privOf(plId)).toMatchObject({ realName: '王小五', guardianConsent: true });
  });
});
