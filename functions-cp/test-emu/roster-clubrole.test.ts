/**
 * 名單職務 clubRole 同步（模擬器）：asia-main 鏡像 cpClubs/{teamId} → roster/{plId}.clubRole。
 * 觸發器由測試直接呼叫處理函式（同 roster-roles.test）：動作前後各讀一次 rosterPrivate，當成 before／after 傳入。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '../test-rules/_harness.js';
import { ReadMeter } from '../src/cp/context.js';
import { handleCpEntry } from '../src/cp/entry.js';
import { handleCpHost } from '../src/cp/host.js';
import {
  handleClubMirrorWritten,
  handleRosterPrivateWritten,
  planRosterClubRoleBackfill,
  syncRosterCpRoles
} from '../src/cp/roster-roles.js';
import { MAIN, TESTER, TESTER2, call, createInput, makeDeps, ok, resetAll, type Who } from './_cp.js';

const MT = 'mt_' + 'a'.repeat(20);
type Data = Record<string, unknown> | null;

let cid = '';
let dvId = '';
let enId = '';

function matchBody(mtId: string, dv: string) {
  return {
    matchId: mtId, divisionId: dv, stageId: 'group', groupId: 'A', round: 1, matchNo: 1,
    status: 'scheduled', rev: 0, resetRev: 0, score: { home: 0, away: 0 },
    lock: { locked: false },
    clockBase: { startedAt: null, pausedSec: 0, running: false, period: 'pre' },
    home: { teamId: 'en_h', name: '主隊' }, away: { teamId: 'en_a', name: '客隊' },
    teamIds: ['en_h', 'en_a'], finishedAt: null, confirmedAt: null
  };
}

/** TESTER 建個人賽事並發布；TESTER2 種成 club_a 成員；club_a 報隊。 */
async function setup() {
  await resetAll();
  const c = await ok<{ cid: string; dvIds: string[] }>(call(handleCpHost, TESTER, createInput({
    divisions: [{ name: '成人組', playersOnField: 5, maxTeams: 4, rosterMin: 1, rosterMax: 40 }]
  })));
  cid = c.cid;
  dvId = c.dvIds[0]!;
  await ok(call(handleCpHost, TESTER, { action: 'publish', cid }));
  await adminDb().doc(`competitions/${cid}/matches/${MT}`).set(matchBody(MT, dvId));
  enId = (await ok<{ enId: string }>(call(handleCpEntry, TESTER, {
    action: 'registerEntry', cid, dvId, teamId: 'club_a', contactName: '聯絡人', contactPhone: '0912-000-000'
  }))).enId;
  const m = adminDb(MAIN);
  await m.doc('users/tester2').set({ displayName: '路人乙', birthday: '1992/02/02', teamIds: ['club_a'], teamId: 'club_a' });
  await adminDb().doc(`cpConfig/launch/testers/tester2`).set({ addedAt: new Date() });
}

async function seedClub(data: Record<string, unknown> | null) {
  const ref = adminDb().doc('cpClubs/club_a');
  if (data === null) await ref.delete();
  else await ref.set(data);
}

const rpOf = async (plId: string): Promise<Data> => {
  const s = await adminDb().doc(`competitions/${cid}/rosterPrivate/${plId}`).get();
  return s.exists ? s.data()! : null;
};
const rosterSnap = (plId: string) => adminDb().doc(`competitions/${cid}/roster/${plId}`).get();

/** 登錄名單後觸發 cpOnRosterPrivateWritten（新建：before null）。 */
async function joinAndFire(who: Who): Promise<{ plId: string; written: number }> {
  const { plId } = await ok<{ plId: string }>(call(handleCpEntry, who, {
    action: 'joinRoster', cid, enId, position: 'MF', privacyAck: true
  }));
  const written = await handleRosterPrivateWritten(makeDeps(), cid, plId, null, await rpOf(plId));
  return { plId, written };
}

describe('clubRole 同步：syncRosterCpRoles', () => {
  beforeEach(setup);

  it('live 時 cpRoles 與 clubRole 一起寫入', async () => {
    await seedClub({ captainUids: ['tester2'] });
    await adminDb().doc(`competitions/${cid}/staff/tester2`).set({ roles: ['referee'] });
    const { plId } = await joinAndFire(TESTER2);
    const row = (await rosterSnap(plId)).data()!;
    expect(row.cpRoles).toEqual(['referee']);
    expect(row.clubRole).toBe('captain');
  });

  it('賽事 endedAt 有值：clubRole 保留、cpRoles 照常同步', async () => {
    await seedClub({ captainUids: ['tester2'] });
    await adminDb().doc(`competitions/${cid}/staff/tester2`).set({ roles: ['referee'] });
    const { plId } = await joinAndFire(TESTER2);
    expect((await rosterSnap(plId)).get('clubRole')).toBe('captain');
    await seedClub({ leaderUids: ['tester2'] });
    await adminDb().doc(`competitions/${cid}/staff/tester2`).update({ roles: ['scorer'] });
    await adminDb().doc(`competitions/${cid}`).update({ endedAt: Timestamp.now() });
    const written = await syncRosterCpRoles(makeDeps(), cid, 'tester2');
    expect(written).toBe(1);
    expect((await rosterSnap(plId)).get('cpRoles')).toEqual(['scorer']);
    expect((await rosterSnap(plId)).get('clubRole')).toBe('captain');
  });

  it('deletingAt 有值：clubRole 保留、cpRoles 照常', async () => {
    await seedClub({ captainUids: ['tester2'] });
    await adminDb().doc(`competitions/${cid}/staff/tester2`).set({ roles: ['referee'] });
    const { plId } = await joinAndFire(TESTER2);
    await seedClub({ leaderUids: ['tester2'] });
    await adminDb().doc(`competitions/${cid}`).update({ deletingAt: Timestamp.now() });
    const written = await syncRosterCpRoles(makeDeps(), cid, 'tester2');
    expect(written).toBe(0);
    expect((await rosterSnap(plId)).get('clubRole')).toBe('captain');
  });

  it('teamId 非法不寫 clubRole', async () => {
    await seedClub({ captainUids: ['tester2'] });
    await adminDb().doc(`competitions/${cid}/staff/tester2`).set({ roles: ['referee'] });
    const { plId } = await joinAndFire(TESTER2);
    expect((await rosterSnap(plId)).get('clubRole')).toBe('captain');
    await adminDb().doc(`competitions/${cid}/rosterPrivate/${plId}`).update({ teamId: 'bad/team' });
    await seedClub({ leaderUids: ['tester2'] });
    const written = await syncRosterCpRoles(makeDeps(), cid, 'tester2');
    expect(written).toBe(0);
    expect((await rosterSnap(plId)).get('clubRole')).toBe('captain');
  });

  it('removedAt 列略過', async () => {
    await seedClub({ captainUids: ['tester2'] });
    await adminDb().doc(`competitions/${cid}/staff/tester2`).set({ roles: ['referee'] });
    const { plId } = await joinAndFire(TESTER2);
    await adminDb().doc(`competitions/${cid}/rosterPrivate/${plId}`).update({ removedAt: Timestamp.now() });
    await seedClub({ leaderUids: ['tester2'] });
    const written = await syncRosterCpRoles(makeDeps(), cid, 'tester2');
    expect(written).toBe(0);
  });

  it('鏡像沒有本人：clubRole 欄位被刪', async () => {
    await seedClub({ captainUids: ['tester2'] });
    await adminDb().doc(`competitions/${cid}/staff/tester2`).set({ roles: ['referee'] });
    const { plId } = await joinAndFire(TESTER2);
    expect((await rosterSnap(plId)).get('clubRole')).toBe('captain');
    await seedClub({ coachUids: [] });
    const written = await syncRosterCpRoles(makeDeps(), cid, 'tester2');
    expect(written).toBe(1);
    expect((await rosterSnap(plId)).data()).not.toHaveProperty('clubRole');
  });
});

describe('clubRole 同步：handleClubMirrorWritten', () => {
  beforeEach(setup);

  it('差集為空：0 讀、pairs 0', async () => {
    const meter = new ReadMeter();
    const r = await handleClubMirrorWritten(makeDeps(0, meter), 'club_a', { captainUids: ['u1'] }, { captainUids: ['u1'] });
    expect(r).toEqual({ pairs: 0, rows: 0, capped: false });
    expect(meter.reads).toBe(0);
  });

  it('升職後名單 clubRole 從 coach 變 leader', async () => {
    await seedClub({ coachUids: ['tester2'] });
    await adminDb().doc(`cpMine/tester2/items/${cid}`).set({ cid, roles: ['player'] });
    await adminDb().doc(`competitions/${cid}/staff/tester2`).set({ roles: ['referee'] });
    const { plId } = await joinAndFire(TESTER2);
    expect((await rosterSnap(plId)).get('clubRole')).toBe('coach');
    await seedClub({ leaderUids: ['tester2'] });
    const r = await handleClubMirrorWritten(makeDeps(), 'club_a', { coachUids: ['tester2'] }, { leaderUids: ['tester2'] });
    expect(r.pairs).toBe(1);
    expect(r.rows).toBe(1);
    expect((await rosterSnap(plId)).get('clubRole')).toBe('leader');
  });

  it('已結束賽事不改', async () => {
    await seedClub({ coachUids: ['tester2'] });
    await adminDb().doc(`cpMine/tester2/items/${cid}`).set({ cid, roles: ['player'] });
    await adminDb().doc(`competitions/${cid}/staff/tester2`).set({ roles: ['referee'] });
    const { plId } = await joinAndFire(TESTER2);
    await adminDb().doc(`competitions/${cid}`).update({ endedAt: Timestamp.now() });
    await seedClub({ leaderUids: ['tester2'] });
    const r = await handleClubMirrorWritten(makeDeps(), 'club_a', { coachUids: ['tester2'] }, { leaderUids: ['tester2'] });
    expect(r.pairs).toBe(0);
    expect((await rosterSnap(plId)).get('clubRole')).toBe('coach');
  });

  it('超過 50 個 uid：capped true、只查 50 次', async () => {
    const uids = Array.from({ length: 51 }, (_, i) => `u${String(i).padStart(2, '0')}`);
    const meter = new ReadMeter();
    const r = await handleClubMirrorWritten(makeDeps(0, meter), 'club_a', { coachUids: uids }, null);
    expect(r.capped).toBe(true);
    expect(r.pairs).toBe(0);
    expect(meter.reads).toBe(50);
  });
});

describe('clubRole 回填（planRosterClubRoleBackfill）', () => {
  beforeEach(setup);

  it('dry-run 不寫、計數正確；apply 後再 dry-run 為 0', async () => {
    await seedClub({ captainUids: ['tester2'] });
    // TESTER2 是 club_a 成員（setup 種）；TESTER 不是成員，不能自己登錄
    const b = await ok<{ plId: string }>(call(handleCpEntry, TESTER2, { action: 'joinRoster', cid, enId, position: 'MF', privacyAck: true }));

    const dry = await planRosterClubRoleBackfill(makeDeps(), { apply: false });
    expect(dry).toMatchObject({ apply: false, comps: 1, liveComps: 1, rowsScanned: 1 });
    expect(dry.rows).toBeGreaterThan(0);
    expect((await rosterSnap(b.plId)).data()).not.toHaveProperty('clubRole');

    await planRosterClubRoleBackfill(makeDeps(), { apply: true });
    expect((await rosterSnap(b.plId)).get('clubRole')).toBe('captain');

    const again = await planRosterClubRoleBackfill(makeDeps(), { apply: false });
    expect(again.rows).toBe(0);
  });
});
