/**
 * 第 2 批：俱樂部主辦。
 *   A 以俱樂部身分建立：誰能建（代表才行、俱樂部名稱未同步、主辦開關關閉）、誰能管（目前代表＝主辦、協辦照 staff）、
 *     代表換人後的效果（舊代表失去主辦權、新代表接手、協辦不受影響）、隊伍照常報名到排賽程。
 *   B 個人主辦改為俱樂部（switchHostToClub）：協辦與路人不能改、非代表不能改、首場後不能改；
 *     改完原主辦變協辦、cpMine 與配額跟著改、再送回 HOST_ALREADY_CLUB；代表換人後原主辦只剩協辦權。
 * 捷徑（另見 _world.ts 檔頭）：俱樂部鏡像 cpClubs 的代表與名稱直接改寫（正式由主站俱樂部變更經 cp-club-mirror 觸發器同步）；
 * 主辦開關 roleActivityCapabilities/user 直接寫主庫（正式由主站後台寫）。
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { doc, getDoc } from 'firebase/firestore';
import { adminDb, assertFails, assertSucceeds, clientDb, closeClients } from '../test-rules/_harness.js';
import { handleCpHost } from '../src/cp/host.js';
import { handleCpEntry } from '../src/cp/entry.js';
import { CLUBS, MAIN, R, World, approve, clubId, fillRoster, generate, registerTeam, resetWorld, type Who } from './_world.js';
import { expectInvariants } from './_invariants.js';

afterEach(async () => { await closeClients(); });

const WIN = (w: World) => [{ date: w.t.D1, start: '09:00', end: '18:00' }, { date: w.t.D2, start: '09:00', end: '18:00' }];
const NEW_REP: Who = { uid: 'sim_newrep' };
const HOST_CLUB = 'club_host';

/** 俱樂部主辦的建立參數（與 createAndPublish 同一份時程，只換 hostType） */
function clubCreateInput(w: World, hostTeamId: string, maxTeams = 4) {
  return {
    action: 'create', name: '【模擬】俱樂部盃', hostType: 'club', hostTeamId, sport: 'football', timezone: 'Asia/Taipei',
    category: 'league', regOpenAt: w.t.regOpenAt, regCloseAt: w.t.regCloseAt, firstMatchAt: w.t.firstMatchAt, lastMatchAt: w.t.lastMatchAt,
    venues: [{ name: 'A 場', address: '台北市' }, { name: 'B 場', address: '台北市' }],
    divisions: [{ name: '成人組', playersOnField: 5, maxTeams, rosterMin: 1, rosterMax: 10 }]
  };
}

/** 個人主辦建立（不發布）；B 劇本用 */
function personalCreateInput(w: World) {
  return { ...clubCreateInput(w, ''), name: '【模擬】個人盃', hostType: 'personal', hostTeamId: undefined };
}

async function setReps(teamId: string, reps: string[], name: string | null) {
  await adminDb().doc(`cpClubs/${teamId}`).set({ repUids: reps, ...(name ? { name } : {}), srcUpdatedAt: new Date() });
}

describe('A 以俱樂部身分建立與管理', () => {
  const w = new World();
  beforeAll(async () => {
    await resetWorld(5);
    await adminDb(MAIN).doc(`users/${NEW_REP.uid}`).set({ displayName: '新代表', birthday: '1986/02/02' });
    // 名稱還沒同步到鏡像的俱樂部
    await setReps('club_noname', [R.stranger.uid], null);
  });

  it('1. 誰能建：非代表 NOT_CLUB_REP、鏡像沒有名稱 CLUB_SYNC_PENDING、主辦開關關閉 HOST_DISABLED；代表可建', async () => {
    await w.fails(handleCpHost, R.stranger, clubCreateInput(w, clubId(0)), w.t.reg, 'NOT_CLUB_REP');
    await w.fails(handleCpHost, R.cap(1), clubCreateInput(w, clubId(0)), w.t.reg, 'NOT_CLUB_REP');
    await w.fails(handleCpHost, R.stranger, clubCreateInput(w, 'club_noname'), w.t.reg, 'CLUB_SYNC_PENDING');
    // 個人主辦欄位不能混用：俱樂部主辦不收 hostDisplay
    await w.fails(handleCpHost, R.cap(0), { ...clubCreateInput(w, clubId(0)), hostDisplay: '自訂名' }, w.t.reg, 'UNKNOWN_FIELD');
    // 一般用戶的主辦開關關閉：建立被擋
    await adminDb(MAIN).doc('roleActivityCapabilities/user').set({ disabledCodes: ['user.competition.host'] });
    await w.fails(handleCpHost, R.cap(0), clubCreateInput(w, clubId(0)), w.t.reg, 'HOST_DISABLED');
    await adminDb(MAIN).doc('roleActivityCapabilities/user').delete();

    const r = await w.ok<{ cid: string; dvIds: string[] }>(handleCpHost, R.cap(0), clubCreateInput(w, clubId(0)), w.t.reg);
    w.cid = r.cid;
    w.dvId = r.dvIds[0];
    const comp = await w.comp();
    expect(comp).toMatchObject({ hostType: 'club', hostTeamId: clubId(0), hostDisplay: CLUBS[0], status: 'draft' });
    // 俱樂部主辦不寫主辦 staff（只認目前代表），也不佔個人配額
    expect((await adminDb().doc(`competitions/${w.cid}/staff/${R.cap(0).uid}`).get()).exists).toBe(false);
    expect((await adminDb().doc(`cpHostQuota/${R.cap(0).uid}`).get()).exists).toBe(false);
    expect((await adminDb().doc(`cpHostQuota/t_${clubId(0)}`).get()).exists).toBe(true);
  });

  it('2. 誰能管：代表加協辦、協辦發布；協辦不能再加協辦；代表本人不能被加為協辦；路人不能發布', async () => {
    await w.fails(handleCpHost, R.stranger, { action: 'publish', cid: w.cid }, w.t.reg, 'NOT_HOST');
    await w.host(R.cap(0), { action: 'addCoHosts', uids: [R.co.uid] }, w.t.reg);
    await w.fails(handleCpHost, R.co, { action: 'addCoHosts', cid: w.cid, uids: [R.stranger.uid] }, w.t.reg, 'NOT_PRIMARY_HOST');
    await adminDb().doc(`cpClubs/${clubId(0)}`).update({ repUids: [R.cap(0).uid, NEW_REP.uid] });
    await w.fails(handleCpHost, R.cap(0), { action: 'addCoHosts', cid: w.cid, uids: [NEW_REP.uid] }, w.t.reg, 'COHOST_IS_HOST');
    await adminDb().doc(`cpClubs/${clubId(0)}`).update({ repUids: [R.cap(0).uid] });
    await w.host(R.co, { action: 'publish' }, w.t.reg);
    expect((await w.comp()).status).toBe('published');
    expect((await w.comp()).coHostCount).toBe(1);
  });

  it('3. 報名到排賽程照常：其他俱樂部報隊、代表與協辦審核、鎖定、排程', async () => {
    for (let i = 1; i <= 4; i++) await registerTeam(w, i);
    await approve(w, 1, R.cap(0));
    await approve(w, 2, R.cap(0));
    await approve(w, 3, R.co);
    await approve(w, 4, R.co);
    for (let i = 1; i <= 4; i++) await fillRoster(w, i);
    // 主辦代表看得到各隊私密（Rules：目前代表＝主辦）；別隊代表看不到
    const enId = w.enIdOf[CLUBS[1]];
    await assertSucceeds(getDoc(doc(clientDb(R.cap(0)), `competitions/${w.cid}/entryPrivate/${enId}`)));
    await assertFails(getDoc(doc(clientDb(R.cap(2)), `competitions/${w.cid}/entryPrivate/${enId}`)));
    await w.entry(R.cap(0), { action: 'lockRosters' }, w.t.preMatch);
    await generate(w, R.cap(0));
    expect(await w.matches()).toHaveLength(6);
    await expectInvariants(w, { windows: WIN(w) });
  });

  it('4. 代表換人：舊代表失去主辦權（動作與私密讀取都被擋）、新代表接手、協辦不受影響', async () => {
    await setReps(clubId(0), [NEW_REP.uid], CLUBS[0]);
    await w.fails(handleCpHost, R.cap(0), { action: 'postNotice', cid: w.cid, text: '舊代表公告' }, w.t.preMatch, 'NOT_HOST');
    await w.fails(handleCpHost, R.cap(0), { action: 'delete', cid: w.cid }, w.t.preMatch, 'NOT_PRIMARY_HOST');
    await w.fails(handleCpHost, R.cap(0), { action: 'update', cid: w.cid, name: '改名' }, w.t.preMatch, 'NOT_HOST');
    const enId = w.enIdOf[CLUBS[1]];
    await assertFails(getDoc(doc(clientDb(R.cap(0)), `competitions/${w.cid}/entryPrivate/${enId}`)));
    await assertSucceeds(getDoc(doc(clientDb(NEW_REP), `competitions/${w.cid}/entryPrivate/${enId}`)));
    // 新代表：公告、改名、加協辦都可以（主辦權跟著鏡像走）
    await w.host(NEW_REP, { action: 'postNotice', text: '新代表接手' }, w.t.preMatch);
    await w.host(NEW_REP, { action: 'update', name: '【模擬】俱樂部盃新版' }, w.t.preMatch);
    expect((await w.comp()).name).toBe('【模擬】俱樂部盃新版');
    // 協辦照 staff 判斷，代表換人不影響
    await w.host(R.co, { action: 'postNotice', text: '協辦公告' }, w.t.preMatch);
    // 舊代表回到代表名單 → 主辦權恢復
    await setReps(clubId(0), [NEW_REP.uid, R.cap(0).uid], CLUBS[0]);
    await w.host(R.cap(0), { action: 'postNotice', text: '舊代表回來' }, w.t.preMatch);
    // 俱樂部改名不會自動改賽事上的主辦名稱（建立時寫入，之後沒有同步路徑）
    await setReps(clubId(0), [NEW_REP.uid], '北區聯隊');
    expect((await w.comp()).hostDisplay).toBe(CLUBS[0]);
    await expectInvariants(w, { windows: WIN(w) });
  });
});

describe('B 個人主辦改為俱樂部（switchHostToClub）', () => {
  const w = new World();
  beforeAll(async () => {
    await resetWorld(4);
    await adminDb(MAIN).doc(`users/${NEW_REP.uid}`).set({ displayName: '新代表', birthday: '1986/02/02' });
    // 主辦本人是 club_host 的代表
    await setReps(HOST_CLUB, [R.host.uid], '主辦俱樂部');
    const r = await w.ok<{ cid: string; dvIds: string[] }>(handleCpHost, R.host, personalCreateInput(w), w.t.reg);
    w.cid = r.cid;
    w.dvId = r.dvIds[0];
    await w.host(R.host, { action: 'addCoHosts', uids: [R.co.uid] }, w.t.reg);
    await w.host(R.host, { action: 'publish' }, w.t.reg);
  });

  it('1. 協辦、路人、管理員不能改；主辦改到非代表的俱樂部 NOT_CLUB_REP；首場後 COMPETITION_STARTED', async () => {
    await w.fails(handleCpHost, R.co, { action: 'switchHostToClub', cid: w.cid, hostTeamId: HOST_CLUB }, w.t.reg, 'NOT_PRIMARY_HOST');
    await w.fails(handleCpHost, R.stranger, { action: 'switchHostToClub', cid: w.cid, hostTeamId: HOST_CLUB }, w.t.reg, 'NOT_PRIMARY_HOST');
    await w.fails(handleCpHost, R.admin, { action: 'switchHostToClub', cid: w.cid, hostTeamId: HOST_CLUB }, w.t.reg, 'NOT_PRIMARY_HOST');
    await w.fails(handleCpHost, R.host, { action: 'switchHostToClub', cid: w.cid, hostTeamId: clubId(0) }, w.t.reg, 'NOT_CLUB_REP');
    await w.fails(handleCpHost, R.host, { action: 'switchHostToClub', cid: w.cid, hostTeamId: HOST_CLUB }, w.t.matchDay, 'COMPETITION_STARTED');
    expect((await w.comp()).hostType).toBe('personal');
  });

  it('2. 改成功：主文件換成俱樂部、原主辦 staff 變協辦、cpMine 去掉 host、個人配額釋出；再送 HOST_ALREADY_CLUB', async () => {
    await registerTeam(w, 0);
    const before = await w.comp();
    expect(((await adminDb().doc(`cpHostQuota/${R.host.uid}`).get()).get('activeCids') as string[])).toContain(w.cid);
    const r = await w.host<{ hostType: string; hostDisplay: string }>(R.host, { action: 'switchHostToClub', hostTeamId: HOST_CLUB }, w.t.reg);
    expect(r).toMatchObject({ hostType: 'club', hostDisplay: '主辦俱樂部' });
    const comp = await w.comp();
    expect(comp).toMatchObject({ hostType: 'club', hostTeamId: HOST_CLUB, hostDisplay: '主辦俱樂部', coHostCount: Number(before.coHostCount) + 1 });
    expect((await adminDb().doc(`competitions/${w.cid}/staff/${R.host.uid}`).get()).get('roles')).toEqual(['coHost']);
    const mine = (await adminDb().doc(`cpMine/${R.host.uid}/items/${w.cid}`).get()).data()!;
    expect(mine.host).toBe(false);
    expect(mine.roles).toEqual(['coHost']);
    expect(((await adminDb().doc(`cpHostQuota/${R.host.uid}`).get()).get('activeCids') as string[])).not.toContain(w.cid);
    // 報隊不受影響
    expect((await w.entries()).map(e => e.status)).toEqual(['pending']);
    await w.fails(handleCpHost, R.host, { action: 'switchHostToClub', cid: w.cid, hostTeamId: HOST_CLUB }, w.t.reg, 'HOST_ALREADY_CLUB');
  });

  it('3. 改完後：原主辦仍是代表＝主辦（可審核）；代表換人後只剩協辦權（可審核、不能刪、不能加協辦），新代表可刪以外的主辦動作', async () => {
    await approve(w, 0, R.host);
    await setReps(HOST_CLUB, [NEW_REP.uid], '主辦俱樂部');
    await registerTeam(w, 1);
    await approve(w, 1, R.host);
    await w.fails(handleCpHost, R.host, { action: 'delete', cid: w.cid }, w.t.reg, 'NOT_PRIMARY_HOST');
    await w.fails(handleCpHost, R.host, { action: 'addCoHosts', cid: w.cid, uids: [R.stranger.uid] }, w.t.reg, 'NOT_PRIMARY_HOST');
    await w.fails(handleCpHost, R.host, { action: 'unpublish', cid: w.cid, ack: true }, w.t.reg, 'NOT_PRIMARY_HOST');
    await w.host(NEW_REP, { action: 'addCoHosts', uids: [R.stranger.uid] }, w.t.reg);
    expect((await w.comp()).coHostCount).toBe(3);
    await w.entry(NEW_REP, { action: 'reviewEntry', enId: w.enIdOf[CLUBS[1]], decision: 'reject', reason: '改由新代表處理' }, w.t.reg);
    expect((await w.division()).approvedCount).toBe(1);
    await w.fails(handleCpEntry, R.cap(2), { action: 'reviewEntry', cid: w.cid, enId: w.enIdOf[CLUBS[0]], decision: 'reject', reason: '路人' }, w.t.reg, 'NOT_HOST');
    await expectInvariants(w);
  });
});
