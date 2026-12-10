/**
 * 名單職務同步（模擬器）：公開名單 roster/{plId}.cpRoles。
 * 觸發器由測試直接呼叫處理函式（同 k3-trigger）：動作前後各讀一次 staff／rosterPrivate，當成 before／after 傳入。
 * 身分代號同 _cp.ts；m01、m02 是一鍵報名用的俱樂部成員。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions/v2';
import { adminDb } from '../test-rules/_harness.js';
import { ReadMeter } from '../src/cp/context.js';
import { handleCpEntry } from '../src/cp/entry.js';
import { handleCpHost } from '../src/cp/host.js';
import { handleCpParticipant } from '../src/cp/participant.js';
import { ANON_PLAYER } from '../src/cp/removal-plan.js';
import { requestMyDataRemoval } from '../src/cp/removal-actions.js';
import type { Handler } from '../src/cp/callable.js';
import {
  handleRosterPrivateWritten,
  handleStaffWritten,
  planRosterCpRolesBackfill,
  syncRosterCpRoles
} from '../src/cp/roster-roles.js';
import { DAY, MAIN, TESTER, TESTER2, TESTER3, call, createInput, makeDeps, ok, resetAll, type Who } from './_cp.js';

const MT = 'mt_' + 'a'.repeat(20);
type Data = Record<string, unknown> | null;

let cid = '';
let enId = '';

function matchBody(mtId: string, dvId: string) {
  return {
    matchId: mtId, divisionId: dvId, stageId: 'group', groupId: 'A', round: 1, matchNo: 1,
    status: 'scheduled', rev: 0, resetRev: 0, score: { home: 0, away: 0 },
    lock: { locked: false },
    clockBase: { startedAt: null, pausedSec: 0, running: false, period: 'pre' },
    home: { teamId: 'en_h', name: '主隊' }, away: { teamId: 'en_a', name: '客隊' },
    teamIds: ['en_h', 'en_a'], finishedAt: null, confirmedAt: null
  };
}

/** TESTER 建個人賽事（staff host）並發布、報隊 club_a；tester3 與 m01、m02 種成 club_a 成員。 */
async function setup() {
  await resetAll();
  const c = await ok<{ cid: string; dvIds: string[] }>(call(handleCpHost, TESTER, createInput({
    divisions: [{ name: '成人組', playersOnField: 5, maxTeams: 4, rosterMin: 1, rosterMax: 40 }]
  })));
  cid = c.cid;
  await ok(call(handleCpHost, TESTER, { action: 'publish', cid }));
  await adminDb().doc(`competitions/${cid}/matches/${MT}`).set(matchBody(MT, c.dvIds[0]!));
  enId = (await ok<{ enId: string }>(call(handleCpEntry, TESTER, {
    action: 'registerEntry', cid, dvId: c.dvIds[0], teamId: 'club_a', contactName: '聯絡人', contactPhone: '0912-000-000'
  }))).enId;
  const m = adminDb(MAIN);
  const b = m.batch();
  b.set(m.doc('users/tester3'), { displayName: '路人丁', birthday: '1993/03/03', teamIds: ['club_a'], teamId: 'club_a' });
  for (const u of ['m01', 'm02']) {
    b.set(m.doc(`users/${u}`), { displayName: `成員${u}`, lineDisplayName: `暱稱${u}`, birthday: '1990/01/01', teamIds: ['club_a'] });
  }
  await b.commit();
  const tb = adminDb().batch();
  for (const u of ['m01', 'm02']) tb.set(adminDb().doc(`cpConfig/launch/testers/${u}`), { addedAt: new Date() });
  await tb.commit();
}

const staffOf = async (uid: string): Promise<Data> => {
  const s = await adminDb().doc(`competitions/${cid}/staff/${uid}`).get();
  return s.exists ? s.data()! : null;
};
const rpOf = async (plId: string): Promise<Data> => {
  const s = await adminDb().doc(`competitions/${cid}/rosterPrivate/${plId}`).get();
  return s.exists ? s.data()! : null;
};
const rosterSnap = (plId: string) => adminDb().doc(`competitions/${cid}/roster/${plId}`).get();
const cpRolesOfRow = async (plId: string) => (await rosterSnap(plId)).get('cpRoles') as unknown;

/** 執行會寫 staff 的動作，然後對每個 uid 觸發 cpOnStaffWritten 處理函式；回傳寫入列數合計。 */
async function staffAction(uids: string[], run: () => Promise<unknown>): Promise<number> {
  const before = new Map<string, Data>();
  for (const u of uids) before.set(u, await staffOf(u));
  await run();
  let written = 0;
  for (const u of uids) written += await handleStaffWritten(makeDeps(), cid, u, before.get(u)!, await staffOf(u));
  return written;
}

/** 登錄名單後觸發 cpOnRosterPrivateWritten（新建：before null）。 */
async function joinAndFire(who: Who): Promise<{ plId: string; written: number }> {
  const { plId } = await ok<{ plId: string }>(call(handleCpEntry, who, {
    action: 'joinRoster', cid, enId, position: 'MF', privacyAck: true
  }));
  const written = await handleRosterPrivateWritten(makeDeps(), cid, plId, null, await rpOf(plId));
  return { plId, written };
}

const host = (data: Record<string, unknown>, who: Who = TESTER) => ok(call(handleCpHost, who, { cid, ...data }));

describe('名單職務同步：各寫入路徑', () => {
  beforeEach(setup);

  it('建賽 host＋先指派後登錄：順序固定 host、referee、scorer；指派時還沒登錄不寫（讀 1）', async () => {
    const meter = new ReadMeter();
    const before = await staffOf('tester');
    await host({ action: 'assignStaff', uid: 'tester', roles: ['scorer', 'referee'], matchIds: [MT] });
    expect(await handleStaffWritten(makeDeps(0, meter), cid, 'tester', before, await staffOf('tester'))).toBe(0);
    expect(meter.reads).toBe(1);
    const { plId, written } = await joinAndFire(TESTER);
    expect(written).toBe(1);
    expect(await cpRolesOfRow(plId)).toEqual(['host', 'referee', 'scorer']);
  });

  it('先登錄後指派：新增協辦→coHost；協辦本人退出→欄位刪除', async () => {
    const { plId, written } = await joinAndFire(TESTER2);
    expect(written).toBe(0);
    expect((await rosterSnap(plId)).data()).not.toHaveProperty('cpRoles');
    expect(await staffAction(['tester2'], () => host({ action: 'addCoHosts', uids: ['tester2'] }))).toBe(1);
    expect(await cpRolesOfRow(plId)).toEqual(['coHost']);
    expect(await staffAction(['tester2'], () => host({ action: 'leaveCoHost' }, TESTER2))).toBe(1);
    expect(await staffOf('tester2')).toBeNull();
    expect((await rosterSnap(plId)).data()).not.toHaveProperty('cpRoles');
  });

  it('接受邀請→scorer；主辦移除→欄位刪除', async () => {
    const { plId } = await joinAndFire(TESTER3);
    const iv = await host({ action: 'createInvite', roles: ['scorer'], matchIds: [MT] }) as { ivId: string; code: string };
    expect(await staffAction(['tester3'], () => ok(call(handleCpParticipant, TESTER3, {
      action: 'acceptInvite', cid, ivId: iv.ivId, code: iv.code
    })))).toBe(1);
    expect(await cpRolesOfRow(plId)).toEqual(['scorer']);
    expect(await staffAction(['tester3'], () => host({ action: 'removeStaff', uid: 'tester3', roles: ['scorer'] }))).toBe(1);
    expect((await rosterSnap(plId)).data()).not.toHaveProperty('cpRoles');
  });

  it('切換主辦為俱樂部：原主辦 host→coHost', async () => {
    const { plId } = await joinAndFire(TESTER);
    expect(await cpRolesOfRow(plId)).toEqual(['host']);
    expect(await staffAction(['tester'], () => host({ action: 'switchHostToClub', hostTeamId: 'club_a' }))).toBe(1);
    expect(await cpRolesOfRow(plId)).toEqual(['coHost']);
  });

  it('一鍵報名：有職務的成員寫入、沒職務的不寫（讀 5、寫 0）', async () => {
    await adminDb().doc(`competitions/${cid}/staff/m01`).set({ roles: ['referee'], matchIds: [], expiresAt: null });
    await ok(call(handleCpEntry, TESTER, {
      action: 'bulkAddRoster', cid, enId, uids: ['m01', 'm02'], source: 'bulk-club', privacyAck: true
    }));
    const rows = await adminDb().collection(`competitions/${cid}/rosterPrivate`).get();
    expect(rows.size).toBe(2);
    const byUid = new Map(rows.docs.map(d => [d.get('uid') as string, d]));
    expect(await handleRosterPrivateWritten(makeDeps(), cid, byUid.get('m01')!.id, null, byUid.get('m01')!.data())).toBe(1);
    const meter = new ReadMeter();
    expect(await handleRosterPrivateWritten(makeDeps(0, meter), cid, byUid.get('m02')!.id, null, byUid.get('m02')!.data())).toBe(0);
    // 加 clubRole 後多讀 comp（1）與俱樂部鏡像（1，teamId 有值）
    expect(meter.reads).toBe(5);
    expect(await cpRolesOfRow(byUid.get('m01')!.id)).toEqual(['referee']);
    expect((await rosterSnap(byUid.get('m02')!.id)).data()).not.toHaveProperty('cpRoles');
  });

  it('代填列 uid null：0 讀 0 寫', async () => {
    const { plId } = await ok<{ plId: string }>(call(handleCpEntry, TESTER, {
      action: 'addRosterByRep', cid, enId, realName: '代填戊', privacyAck: true
    }));
    const meter = new ReadMeter();
    expect(await handleRosterPrivateWritten(makeDeps(0, meter), cid, plId, null, await rpOf(plId))).toBe(0);
    expect(meter.reads).toBe(0);
    expect((await rosterSnap(plId)).data()).not.toHaveProperty('cpRoles');
  });

  it('白名單外與重複的職務值被過濾', async () => {
    const { plId } = await joinAndFire(TESTER2);
    await adminDb().doc(`competitions/${cid}/staff/tester2`).set({ roles: ['scorer', 'admin', 'x', 'scorer', 'host', 7] });
    expect(await syncRosterCpRoles(makeDeps(), cid, 'tester2')).toBe(1);
    expect(await cpRolesOfRow(plId)).toEqual(['host', 'scorer']);
  });
});

describe('C1：只寫 roster.cpRoles、不自我觸發、log 不帶 uid', () => {
  beforeEach(setup);
  afterEach(() => vi.restoreAllMocks());

  it('同步前後 staff／rosterPrivate 不變；roster 只多 cpRoles；重送 0 寫、roster 不再更新', async () => {
    const { plId } = await ok<{ plId: string }>(call(handleCpEntry, TESTER, {
      action: 'joinRoster', cid, enId, position: 'MF', privacyAck: true
    }));
    const staff0 = await adminDb().doc(`competitions/${cid}/staff/tester`).get();
    const rp0 = await adminDb().doc(`competitions/${cid}/rosterPrivate/${plId}`).get();
    const roster0 = await rosterSnap(plId);
    expect(await syncRosterCpRoles(makeDeps(), cid, 'tester')).toBe(1);
    const staff1 = await adminDb().doc(`competitions/${cid}/staff/tester`).get();
    const rp1 = await adminDb().doc(`competitions/${cid}/rosterPrivate/${plId}`).get();
    const roster1 = await rosterSnap(plId);
    expect(staff1.updateTime!.isEqual(staff0.updateTime!)).toBe(true);
    expect(rp1.updateTime!.isEqual(rp0.updateTime!)).toBe(true);
    const { cpRoles, ...rest } = roster1.data()!;
    expect(cpRoles).toEqual(['host']);
    expect(rest).toEqual(roster0.data());
    // 兩支觸發器重送都不寫
    expect(await syncRosterCpRoles(makeDeps(), cid, 'tester')).toBe(0);
    expect(await handleRosterPrivateWritten(makeDeps(), cid, plId, null, rp1.data()!)).toBe(0);
    expect(await handleStaffWritten(makeDeps(), cid, 'tester', null, staff1.data()!)).toBe(0);
    expect((await rosterSnap(plId)).updateTime!.isEqual(roster1.updateTime!)).toBe(true);
    // 同步沒有寫 audit
    const audits = await adminDb().collection(`competitions/${cid}/audits`).get();
    expect(audits.docs.every(d => d.get('action') !== 'syncRosterCpRoles')).toBe(true);
  });

  it('資料錯誤只記 cid 與原因，不記 uid；成功路徑不記 log', async () => {
    const spies = (['error', 'warn', 'info', 'log', 'debug'] as const).map(k => vi.spyOn(logger, k).mockImplementation(() => {}));
    const badUid = 'Secret/PlainUid';
    expect(await handleStaffWritten(makeDeps(), cid, badUid, null, { roles: ['host'] })).toBe(0);
    expect(await handleRosterPrivateWritten(makeDeps(), cid, 'pl_' + 'q'.repeat(20), null, { uid: badUid })).toBe(0);
    expect(await handleStaffWritten(makeDeps(), 'bad-cid', 'tester', null, { roles: ['host'] })).toBe(0);
    await joinAndFire(TESTER);
    const calls = spies.flatMap(s => s.mock.calls);
    expect(calls.length).toBe(3);
    const text = JSON.stringify(calls);
    expect(text).not.toContain('Secret');
    expect(text).not.toContain('PlainUid');
    expect(text).not.toContain('tester');
  });
});

describe('C2：rosterPrivate 只在 uid 有變時同步', () => {
  beforeEach(setup);

  it('改背號、備註（updateRosterPlayer）與真名、監護人同意等欄位：讀任何文件前就返回（0 讀）', async () => {
    const { plId } = await joinAndFire(TESTER2);
    const before = await rpOf(plId);
    await ok(call(handleCpEntry, TESTER, { action: 'updateRosterPlayer', cid, plId, number: 7, note: '左腳' }));
    const after = await rpOf(plId);
    expect(after).not.toEqual(before);
    const meter = new ReadMeter();
    const deps = makeDeps(0, meter);
    expect(await handleRosterPrivateWritten(deps, cid, plId, before, after)).toBe(0);
    expect(await handleRosterPrivateWritten(deps, cid, plId, after, { ...after, realName: '新名', guardianConsent: true, ageRuleVer: 2 })).toBe(0);
    expect(meter.reads).toBe(0);
  });

  it('uid 變 null、刪除：0 讀 0 寫；換 uid：依新 uid 同步', async () => {
    const { plId } = await joinAndFire(TESTER2);
    const cur = (await rpOf(plId))!;
    const meter = new ReadMeter();
    expect(await handleRosterPrivateWritten(makeDeps(0, meter), cid, plId, cur, { ...cur, uid: null })).toBe(0);
    expect(await handleRosterPrivateWritten(makeDeps(0, meter), cid, plId, cur, null)).toBe(0);
    expect(meter.reads).toBe(0);
    // 換 uid（現行沒有這條路徑，設計上仍支援）
    await adminDb().doc(`competitions/${cid}/staff/tester3`).set({ roles: ['referee'] });
    await adminDb().doc(`competitions/${cid}/rosterPrivate/${plId}`).update({ uid: 'tester3' });
    expect(await handleRosterPrivateWritten(makeDeps(), cid, plId, cur, await rpOf(plId))).toBe(1);
    expect(await cpRolesOfRow(plId)).toEqual(['referee']);
  });

  it('staff 只改顯示名等非職務欄位：0 讀', async () => {
    await joinAndFire(TESTER);
    const before = await staffOf('tester');
    await adminDb().doc(`competitions/${cid}/staff/tester`).update({ displayName: null, matchIds: [MT] });
    const meter = new ReadMeter();
    expect(await handleStaffWritten(makeDeps(0, meter), cid, 'tester', before, await staffOf('tester'))).toBe(0);
    expect(meter.reads).toBe(0);
  });
});

describe('C3：離隊、去識別的列不寫', () => {
  beforeEach(setup);

  it('離隊（leaveRoster 刪文件）後指派：查不到、不寫、不會把列寫回來', async () => {
    const { plId } = await joinAndFire(TESTER2);
    await ok(call(handleCpEntry, TESTER2, { action: 'leaveRoster', cid, plId }));
    expect(await staffAction(['tester2'], () => host({ action: 'addCoHosts', uids: ['tester2'] }))).toBe(0);
    expect((await rosterSnap(plId)).exists).toBe(false);
  });

  it('rosterPrivate 有 removedAt：不寫', async () => {
    const { plId } = await joinAndFire(TESTER2);
    await adminDb().doc(`competitions/${cid}/staff/tester2`).set({ roles: ['scorer'] });
    await adminDb().doc(`competitions/${cid}/rosterPrivate/${plId}`).update({ removedAt: Timestamp.now() });
    expect(await syncRosterCpRoles(makeDeps(), cid, 'tester2')).toBe(0);
    expect((await rosterSnap(plId)).data()).not.toHaveProperty('cpRoles');
  });

  it('公開名剛好是「球員」的一般列（未去識別）：照常寫入', async () => {
    const { plId } = await joinAndFire(TESTER2);
    await adminDb().doc(`competitions/${cid}/staff/tester2`).set({ roles: ['scorer'] });
    await adminDb().doc(`competitions/${cid}/roster/${plId}`).update({ displayName: ANON_PLAYER });
    expect(await syncRosterCpRoles(makeDeps(), cid, 'tester2')).toBe(1);
    expect((await rosterSnap(plId)).get('cpRoles')).toEqual(['scorer']);
  });
});

describe('C3：個資移除去識別會刪 cpRoles，之後不寫回', () => {
  const RCID = `cp_${'r'.repeat(20)}`;
  const PLID = `pl_${'b'.repeat(20)}`;
  const ENID = `en_${'c'.repeat(20)}`;
  const DVID = `dv_${'d'.repeat(20)}`;
  const reqRemoval: Handler = async (d, c, i) => requestMyDataRemoval(d, c, i as Record<string, unknown>);

  beforeEach(async () => {
    await resetAll({ isPublic: true });
    const db = adminDb();
    const now = Date.now();
    await db.doc(`competitions/${RCID}`).set({
      name: '【測試】職務同步盃', sport: 'football', hostType: 'personal', hostDisplay: '王主辦',
      visibility: 'public', status: 'published', hidden: false,
      regOpenAt: Timestamp.fromMillis(now - DAY), regCloseAt: Timestamp.fromMillis(now + 10 * DAY),
      firstMatchAt: Timestamp.fromMillis(now + 20 * DAY), lastMatchAt: Timestamp.fromMillis(now + 21 * DAY),
      endedAt: null, rostersLockedAt: null, notices: []
    });
    await db.doc(`competitions/${RCID}/roster/${PLID}`).set({ displayName: '小明', enId: ENID, dvId: DVID, number: 10, role: 'user', cpRoles: ['referee'], clubRole: 'captain' });
    await db.doc(`competitions/${RCID}/rosterPrivate/${PLID}`).set({
      uid: TESTER2.uid, realName: '王小明', enId: ENID, dvId: DVID, teamId: 'club_a', source: 'self', addedByUid: null
    });
    await db.doc(`competitions/${RCID}/entries/${ENID}`).set({ rosterCount: 1, rosterConfirmed: true });
    await db.doc(`cpMine/${TESTER2.uid}/items/${RCID}`).set({ cid: RCID, name: '【測試】職務同步盃', roles: ['player'], host: '王主辦' });
  });

  it('開賽後本人移除：公開名去識別、cpRoles 刪除；rosterPrivate 觸發 0 讀、staff 同步 0 寫', async () => {
    const before = (await adminDb().doc(`competitions/${RCID}/rosterPrivate/${PLID}`).get()).data()!;
    const r = await ok<{ status: string }>(call(reqRemoval, TESTER2, { confirm: 'REMOVE' }, makeDeps(21 * DAY)));
    expect(r.status).toBe('done');
    const roster = await adminDb().doc(`competitions/${RCID}/roster/${PLID}`).get();
    expect(roster.get('displayName')).toBe(ANON_PLAYER);
    expect(roster.data()).not.toHaveProperty('cpRoles');
    expect(roster.data()).not.toHaveProperty('role');
    expect(roster.data()).not.toHaveProperty('clubRole'); // 俱樂部職位一併刪除
    const after = (await adminDb().doc(`competitions/${RCID}/rosterPrivate/${PLID}`).get()).data()!;
    expect(after.uid).toBeNull();
    const meter = new ReadMeter();
    expect(await handleRosterPrivateWritten(makeDeps(0, meter), RCID, PLID, before, after)).toBe(0);
    expect(meter.reads).toBe(0);
    await adminDb().doc(`competitions/${RCID}/staff/${TESTER2.uid}`).set({ roles: ['referee'] });
    expect(await syncRosterCpRoles(makeDeps(), RCID, TESTER2.uid)).toBe(0);
    expect((await adminDb().doc(`competitions/${RCID}/roster/${PLID}`).get()).data()).not.toHaveProperty('cpRoles');
    // 去識別後鏡像仍有本人，也不寫回 clubRole（uid 已是 null 查不到）
    await adminDb().doc('cpClubs/club_a').set({ captainUids: [TESTER2.uid] });
    expect(await syncRosterCpRoles(makeDeps(), RCID, TESTER2.uid)).toBe(0);
    expect((await adminDb().doc(`competitions/${RCID}/roster/${PLID}`).get()).data()).not.toHaveProperty('clubRole');
  });
});

describe('回填（dry-run 不寫；apply 才寫）', () => {
  beforeEach(setup);

  it('觸發器沒跑過的既有指派：dry-run 只計數、apply 寫入、再 dry-run 為 0', async () => {
    // 先登錄、後指派，都不呼叫觸發器（模擬上線前的舊資料）
    const a = await ok<{ plId: string }>(call(handleCpEntry, TESTER, { action: 'joinRoster', cid, enId, position: 'MF', privacyAck: true }));
    const b = await ok<{ plId: string }>(call(handleCpEntry, TESTER2, { action: 'joinRoster', cid, enId, position: 'MF', privacyAck: true }));
    await host({ action: 'addCoHosts', uids: ['tester2'] });
    await adminDb().doc(`competitions/${cid}/staff/tester3`).set({ roles: ['scorer'] }); // 沒在名單
    const r0a = await rosterSnap(a.plId);

    const dry = await planRosterCpRolesBackfill(makeDeps(), { apply: false });
    expect(dry).toMatchObject({ apply: false, comps: 1, staffDocs: 3, staffWithRoles: 3, rows: 2 });
    expect(dry.reads).toBeGreaterThan(0);
    expect((await rosterSnap(a.plId)).updateTime!.isEqual(r0a.updateTime!)).toBe(true);
    expect((await rosterSnap(a.plId)).data()).not.toHaveProperty('cpRoles');

    const only = await planRosterCpRolesBackfill(makeDeps(), { apply: false, cids: [cid, 'cp_' + 'z'.repeat(20)] });
    expect(only).toMatchObject({ comps: 1, rows: 2 });

    const done = await planRosterCpRolesBackfill(makeDeps(), { apply: true });
    expect(done).toMatchObject({ apply: true, rows: 2 });
    expect(await cpRolesOfRow(a.plId)).toEqual(['host']);
    expect(await cpRolesOfRow(b.plId)).toEqual(['coHost']);
    expect((await planRosterCpRolesBackfill(makeDeps(), { apply: false })).rows).toBe(0);
  });
});
