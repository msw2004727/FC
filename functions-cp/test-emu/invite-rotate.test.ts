/**
 * 12-08 站長：建賽時主辦 staff 寫入暱稱（F2）；未使用邀請「換新連結」rotateInvite（C）。
 * rotateInvite：同一張 open 邀請重發代碼、舊連結失效，不動 inviteSeq／額度。
 */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ReadMeter } from '../src/cp/context.js';
import { handleCpHost } from '../src/cp/host.js';
import { handleCpParticipant } from '../src/cp/participant.js';
import { INVITE_ROTATE_MAX } from '../src/cp/staff-host.js';
import { adminDb, closeClients } from '../test-rules/_harness.js';
import {
  ADMIN, MAIN, STRANGER, TESTER, TESTER2, TESTER3, call, createInput, fails, makeDeps, ok, resetAll, scanAll,
  setBannedWords, type Who
} from './_cp.js';

const MT = 'mt_' + 'a'.repeat(20);
type Created = { ivId: string; code: string; expiresAt: number };

function matchBody(dvId: string) {
  return {
    matchId: MT, divisionId: dvId, stageId: 'group', groupId: 'A', round: 1, matchNo: 1,
    status: 'scheduled', rev: 0, resetRev: 0, score: { home: 0, away: 0 },
    lock: { locked: false },
    clockBase: { startedAt: null, pausedSec: 0, running: false, period: 'pre' },
    home: { teamId: 'en_h', name: '主隊' }, away: { teamId: 'en_a', name: '客隊' },
    teamIds: ['en_h', 'en_a'], finishedAt: null, confirmedAt: null
  };
}

async function setup(over: Record<string, unknown> = {}, who: Who = TESTER) {
  const created = await ok<{ cid: string; dvIds: string[] }>(call(handleCpHost, who, createInput(over)));
  await ok(call(handleCpHost, who, { action: 'publish', cid: created.cid }));
  await adminDb().doc(`competitions/${created.cid}/matches/${MT}`).set(matchBody(created.dvIds[0]!));
  return created.cid;
}
const create = (cid: string, over: Record<string, unknown> = {}, who: Who = TESTER) =>
  call(handleCpHost, who, { action: 'createInvite', cid, roles: ['scorer'], matchIds: [MT], ...over });
const rotate = (cid: string, ivId: string, who: Who = TESTER, deps = makeDeps(), over: Record<string, unknown> = {}) =>
  call(handleCpHost, who, { action: 'rotateInvite', cid, ivId, ...over }, deps);
const accept = (cid: string, iv: { ivId: string; code: string }, who: Who = TESTER3) =>
  call(handleCpParticipant, who, { action: 'acceptInvite', cid, ivId: iv.ivId, code: iv.code });
const ivDoc = async (cid: string, ivId: string) => (await adminDb().doc(`competitions/${cid}/invites/${ivId}`).get()).data()!;
const compDoc = async (cid: string) => (await adminDb().doc(`competitions/${cid}`).get()).data()!;
const staff = async (cid: string, uid: string) => (await adminDb().doc(`competitions/${cid}/staff/${uid}`).get());
const sha = (code: string) => createHash('sha256').update(code).digest('hex');

describe('F2 建賽寫主辦暱稱', () => {
  beforeEach(() => resetAll());
  afterEach(() => closeClients());

  it('個人主辦：staff.displayName＝主庫暱稱；送了 hostDisplay 仍用主庫暱稱；memberNo 1', async () => {
    const cid = await setup();
    const s = (await staff(cid, 'tester')).data()!;
    expect(s.displayName).toBe('代表乙');
    expect(s.memberNo).toBe(1);
    expect(s.roles).toEqual(['host']);
    const cid2 = await setup({ name: '【測試】自訂盃', hostDisplay: '自訂主辦名' });
    expect((await compDoc(cid2)).hostDisplay).toBe('自訂主辦名');
    expect((await staff(cid2, 'tester')).get('displayName')).toBe('代表乙');
  });

  it('暱稱含禁用字、空白、超長、主庫無文件：禁用字與空 → null；超長截 30 字', async () => {
    // 個人主辦同時進行中上限 2 場，四種情況分給四個建立者。
    await setBannedWords(['官方']);
    await adminDb(MAIN).doc('users/tester').set({ displayName: '官 方主辦' });
    expect((await staff(await setup(), 'tester')).get('displayName')).toBeNull();
    await adminDb(MAIN).doc('users/tester2').set({ displayName: '   ' });
    expect((await staff(await setup({ name: '【測試】二盃' }, TESTER2), 'tester2')).get('displayName')).toBeNull();
    await adminDb(MAIN).doc('users/tester3').set({ displayName: '長'.repeat(40) });
    expect((await staff(await setup({ name: '【測試】三盃' }, TESTER3), 'tester3')).get('displayName')).toBe('長'.repeat(30));
    await adminDb(MAIN).doc('users/admin').delete();
    const s = await staff(await setup({ name: '【測試】四盃', hostDisplay: '甲' }, ADMIN), 'admin');
    expect(s.exists).toBe(true);
    expect(s.get('displayName')).toBeNull();
  });

  it('俱樂部主辦不寫 staff', async () => {
    const created = await ok<{ cid: string }>(call(handleCpHost, TESTER, createInput({ hostType: 'club', hostTeamId: 'club_a', name: '【測試】俱樂部盃' })));
    expect((await staff(created.cid, 'tester')).exists).toBe(false);
  });
});

describe('C 換新連結 rotateInvite', () => {
  let cid = '';
  beforeEach(async () => {
    await resetAll();
    cid = await setup();
  });
  afterEach(() => closeClients());

  it('主辦換新：新代碼、codeHash 換掉、舊代碼失效新代碼可接受；inviteSeq 與其他欄位不變；稽核無代碼', async () => {
    const iv = await ok<Created>(create(cid));
    const before = await ivDoc(cid, iv.ivId);
    const seq = (await compDoc(cid)).inviteSeq;
    const r = await ok<Created>(rotate(cid, iv.ivId));
    expect(r.ivId).toBe(iv.ivId);
    expect(r.code).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(r.code).not.toBe(iv.code);
    expect(r.expiresAt).toBe(iv.expiresAt);
    const after = await ivDoc(cid, iv.ivId);
    expect(after.codeHash).toBe(sha(r.code));
    expect(after.rotateCount).toBe(1);
    expect(after.status).toBe('open');
    for (const k of ['roles', 'matchIds', 'expiresAt', 'createdAt']) expect(after[k]).toEqual(before[k]);
    expect(Object.keys(after).sort()).toEqual([...Object.keys(before), 'rotateCount'].sort());
    expect((await compDoc(cid)).inviteSeq).toBe(seq);

    await fails(accept(cid, iv), 'INVITE_INVALID', 'not-found');
    await ok(accept(cid, { ivId: iv.ivId, code: r.code }));
    expect((await ivDoc(cid, iv.ivId)).status).toBe('used');

    const audits = await adminDb().collection(`competitions/${cid}/audits`).where('action', '==', 'rotateInvite').get();
    expect(audits.docs.map(d => d.get('details'))).toEqual([{ ivId: iv.ivId }]);
    const hits = await scanAll([`competitions/${cid}/invites`, `competitions/${cid}/audits`], (_k, v) =>
      typeof v === 'string' && (v.includes(iv.code) || v.includes(r.code)));
    expect(hits).toEqual([]);
  });

  it('授權：非主辦、記分員、別場主辦 NOT_HOST；內部期一般會員 INTERNAL_PERIOD；共同主辦可換記分員邀請、不可換共同主辦邀請；管理員可', async () => {
    const iv = await ok<Created>(create(cid));
    const co = await ok<Created>(create(cid, { roles: ['coHost'], matchIds: [] }));
    const hash0 = (await ivDoc(cid, iv.ivId)).codeHash;
    await fails(rotate(cid, iv.ivId, TESTER3), 'NOT_HOST', 'permission-denied');
    await adminDb().doc(`competitions/${cid}/staff/tester3`).set({ roles: ['scorer'], matchIds: [MT], expiresAt: null });
    await fails(rotate(cid, iv.ivId, TESTER3), 'NOT_HOST', 'permission-denied');
    await fails(rotate(cid, iv.ivId, STRANGER), 'INTERNAL_PERIOD', 'permission-denied');
    const other = await setup({ name: '【測試】另一盃' }, TESTER2);
    await fails(rotate(other, iv.ivId, TESTER), 'NOT_HOST', 'permission-denied');
    expect((await ivDoc(cid, iv.ivId)).codeHash).toBe(hash0);

    await adminDb().doc(`competitions/${cid}/staff/tester2`).set({ roles: ['coHost'], matchIds: [], expiresAt: null });
    const coHash = (await ivDoc(cid, co.ivId)).codeHash;
    await fails(rotate(cid, co.ivId, TESTER2), 'NOT_PRIMARY_HOST', 'permission-denied');
    expect((await ivDoc(cid, co.ivId)).codeHash).toBe(coHash);
    await ok(rotate(cid, iv.ivId, TESTER2));
    await ok(rotate(cid, co.ivId, TESTER));
    await ok(rotate(cid, iv.ivId, ADMIN));
    expect((await ivDoc(cid, iv.ivId)).rotateCount).toBe(2);
  });

  it('狀態：已使用、已撤銷 INVITE_NOT_OPEN；已過期 INVITE_EXPIRED；不存在、壞 id、多帶鍵；賽事已結束 COMPETITION_ENDED；都不改文件', async () => {
    const used = await ok<Created>(create(cid));
    await ok(accept(cid, used));
    await fails(rotate(cid, used.ivId), 'INVITE_NOT_OPEN', 'failed-precondition');
    const rv = await ok<Created>(create(cid));
    await ok(call(handleCpHost, TESTER, { action: 'revokeInvite', cid, ivId: rv.ivId }));
    await fails(rotate(cid, rv.ivId), 'INVITE_NOT_OPEN', 'failed-precondition');
    const ex = await ok<Created>(create(cid));
    await adminDb().doc(`competitions/${cid}/invites/${ex.ivId}`).update({ expiresAt: new Date(Date.now() - 1000) });
    await fails(rotate(cid, ex.ivId), 'INVITE_EXPIRED', 'failed-precondition');
    expect((await ivDoc(cid, ex.ivId)).rotateCount).toBeUndefined();
    await fails(rotate(cid, 'iv_' + 'n'.repeat(20)), 'INVITE_NOT_FOUND', 'not-found');
    await fails(rotate(cid, 'bad'), 'BAD_ID', 'invalid-argument');
    const live = await ok<Created>(create(cid));
    await fails(rotate(cid, live.ivId, TESTER, makeDeps(), { code: 'x' }), 'UNKNOWN_FIELD');
    await adminDb().doc(`competitions/${cid}`).update({ endedAt: new Date(), endedBy: 'confirm' });
    await fails(rotate(cid, live.ivId), 'COMPETITION_ENDED', 'failed-precondition');
    await fails(rotate(cid, live.ivId, ADMIN), 'COMPETITION_ENDED', 'failed-precondition');
    expect((await ivDoc(cid, live.ivId)).rotateCount).toBeUndefined();
  });

  it(`同一張最多換 ${INVITE_ROTATE_MAX} 次，之後 INVITE_ROTATE_LIMIT；其他邀請不受影響`, async () => {
    const iv = await ok<Created>(create(cid));
    let last = iv.code;
    for (let i = 0; i < INVITE_ROTATE_MAX; i++) last = (await ok<Created>(rotate(cid, iv.ivId))).code;
    const hash = (await ivDoc(cid, iv.ivId)).codeHash;
    await fails(rotate(cid, iv.ivId), 'INVITE_ROTATE_LIMIT', 'resource-exhausted');
    expect((await ivDoc(cid, iv.ivId)).codeHash).toBe(hash);
    expect(hash).toBe(sha(last));
    const other = await ok<Created>(create(cid));
    await ok(rotate(cid, other.ivId));
  });

  it('ReadMeter：閘門 2＋賽事 1＋主辦 1＋邀請 1 ＝ 5', async () => {
    const iv = await ok<Created>(create(cid));
    const m = new ReadMeter();
    await ok(rotate(cid, iv.ivId, TESTER, makeDeps(0, m)));
    expect(m.reads).toBe(5);
  });
});
