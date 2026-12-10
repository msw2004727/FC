/**
 * 第 2 批：報隊審核流程。
 *   A 審核、拒絕（退回）、核准後退件、隊伍退出、取消核准／取消拒絕（revertReview）
 *   B 被拒後重報與次數上限（被拒＋退出累計 3 次就不能再報；系統退件不計）
 *   C 截止前後與鎖定後的差異
 *   D 首場後（名單沒鎖）：只能拒絕待審，其他審核動作都擋
 * 每個 describe 自己清庫重建。
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { adminDb, closeClients } from '../test-rules/_harness.js';
import { handleCpEntry } from '../src/cp/entry.js';
import { CLUBS, R, World, approve, clubId, createAndPublish, fillRoster, registerTeam, resetWorld } from './_world.js';
import { expectInvariants } from './_invariants.js';

afterEach(async () => { await closeClients(); });

const en = (w: World, i: number) => w.enIdOf[CLUBS[i]];

async function addProxy(w: World, i: number, n: number, at = w.t.reg) {
  const r = await w.entry<{ plId: string }>(R.cap(i), {
    action: 'addRosterByRep', enId: en(w, i), number: 30 + n, realName: `${CLUBS[i]}代填${n}`, position: 'DF', privacyAck: true
  }, at);
  w.playersOf[en(w, i)].push(r.plId);
}

async function rosterCount(w: World, i: number) {
  return (await adminDb().collection(`competitions/${w.cid}/roster`).where('enId', '==', en(w, i)).get()).size;
}

describe('A 審核、退回、退件、退出、取消核准', () => {
  const w = new World();
  beforeAll(async () => {
    await resetWorld(6);
    await createAndPublish(w, { maxTeams: 3 });
    for (let i = 0; i < 5; i++) await registerTeam(w, i);
  });

  it('1. 待審可先登錄名單；拒絕要寫原因；拒絕會清掉該隊名單、原因存在私密', async () => {
    await addProxy(w, 1, 1);
    expect(await rosterCount(w, 1)).toBe(1);
    await w.fails(handleCpEntry, R.host, { action: 'reviewEntry', cid: w.cid, enId: en(w, 1), decision: 'reject' }, w.t.reg, 'FIELD_REQUIRED');
    await w.entry(R.host, { action: 'reviewEntry', enId: en(w, 1), decision: 'reject', reason: '資料不完整' }, w.t.reg);
    expect((await w.entries()).find(e => e.id === en(w, 1))).toMatchObject({ status: 'rejected', rosterCount: 0 });
    expect(await rosterCount(w, 1)).toBe(0);
    expect((await adminDb().doc(`competitions/${w.cid}/entryPrivate/${en(w, 1)}`).get()).get('reviewNote')).toBe('資料不完整');
    // 已拒絕不能直接核准，也不能再拒絕
    await w.fails(handleCpEntry, R.host, { action: 'reviewEntry', cid: w.cid, enId: en(w, 1), decision: 'approve' }, w.t.reg, 'ENTRY_STATE');
    await w.fails(handleCpEntry, R.host, { action: 'reviewEntry', cid: w.cid, enId: en(w, 1), decision: 'reject', reason: '再拒一次' }, w.t.reg, 'ENTRY_STATE');
    await expectInvariants(w);
  });

  it('2. 取消拒絕：回到待審、原因清空、名單不會恢復；待審不能再取消', async () => {
    await w.entry(R.co, { action: 'revertReview', enId: en(w, 1) }, w.t.reg);
    expect((await w.entries()).find(e => e.id === en(w, 1))!.status).toBe('pending');
    expect((await adminDb().doc(`competitions/${w.cid}/entryPrivate/${en(w, 1)}`).get()).get('reviewNote')).toBeNull();
    expect(await rosterCount(w, 1)).toBe(0);
    await w.fails(handleCpEntry, R.host, { action: 'revertReview', cid: w.cid, enId: en(w, 1) }, w.t.reg, 'ENTRY_STATE');
    expect((await w.division()).entryCount).toBe(5);
    await expectInvariants(w);
  });

  it('3. 取消核准：已核准回待審，名單與確認狀態都保留、名額釋出', async () => {
    await approve(w, 0);
    await fillRoster(w, 0);
    expect((await w.entries()).find(e => e.id === en(w, 0))!.rosterConfirmed).toBe(true);
    await w.entry(R.host, { action: 'revertReview', enId: en(w, 0) }, w.t.reg);
    const e0 = (await w.entries()).find(e => e.id === en(w, 0))!;
    expect(e0).toMatchObject({ status: 'pending', rosterCount: 2, rosterConfirmed: true });
    expect((await w.division()).approvedCount).toBe(0);
    // 待審時不能確認名單（要先核准）
    await w.fails(handleCpEntry, R.cap(0), { action: 'confirmRoster', cid: w.cid, enId: en(w, 0) }, w.t.reg, 'ENTRY_NOT_APPROVED');
    await expectInvariants(w);
  });

  it('4. 核准後退件：名單清空、名額釋出；名額滿時不能再核准', async () => {
    for (const i of [0, 2, 3]) await approve(w, i);
    await w.fails(handleCpEntry, R.host, { action: 'reviewEntry', cid: w.cid, enId: en(w, 4), decision: 'approve' }, w.t.reg, 'DIVISION_APPROVED_FULL');
    await w.entry(R.host, { action: 'reviewEntry', enId: en(w, 0), decision: 'reject', reason: '球員資格不符' }, w.t.reg);
    expect((await w.entries()).find(e => e.id === en(w, 0))).toMatchObject({ status: 'rejected', rosterCount: 0, rosterConfirmed: false });
    expect(await rosterCount(w, 0)).toBe(0);
    expect((await w.division()).approvedCount).toBe(2);
    await approve(w, 4);
    expect((await w.division()).approvedCount).toBe(3);
    await expectInvariants(w);
  });

  it('5. 隊伍退出：只有該隊代表能退（主辦、別隊不行）；退出後名單清空、不能取消、可以重新報名', async () => {
    await fillRoster(w, 3);
    await w.fails(handleCpEntry, R.host, { action: 'withdrawEntry', cid: w.cid, enId: en(w, 3) }, w.t.reg, 'NOT_CLUB_REP');
    await w.fails(handleCpEntry, R.cap(2), { action: 'withdrawEntry', cid: w.cid, enId: en(w, 3) }, w.t.reg, 'NOT_CLUB_REP');
    await w.entry(R.cap(3), { action: 'withdrawEntry', enId: en(w, 3) }, w.t.reg);
    const old = en(w, 3);
    expect((await w.entries()).find(e => e.id === old)).toMatchObject({ status: 'withdrawn', rosterCount: 0 });
    expect((await adminDb().doc(`cpMine/${R.cap(3).uid}/items/${w.cid}`).get()).exists).toBe(false);
    await w.fails(handleCpEntry, R.host, { action: 'revertReview', cid: w.cid, enId: old }, w.t.reg, 'ENTRY_STATE');
    await w.fails(handleCpEntry, R.cap(3), { action: 'withdrawEntry', cid: w.cid, enId: old }, w.t.reg, 'ENTRY_STATE');
    const again = await registerTeam(w, 3);
    expect(again).not.toBe(old);
    await expectInvariants(w);
  });

  it('6. 取消拒絕被擋的情況：同隊已有待審或核准的報隊 → ENTRY_EXISTS', async () => {
    // 北區被退件後重報（待審），再對舊的那筆取消拒絕
    const oldRejected = en(w, 0);
    await registerTeam(w, 0);
    await w.fails(handleCpEntry, R.host, { action: 'revertReview', cid: w.cid, enId: oldRejected }, w.t.reg, 'ENTRY_EXISTS');
    await expectInvariants(w);
  });
});

describe('B 被拒後重報與次數上限', () => {
  const w = new World();
  beforeAll(async () => {
    await resetWorld(2);
    await createAndPublish(w, { maxTeams: 2 });
  });

  it('被拒後可立即重報（沒有時間冷卻）；被拒＋退出累計 3 次後 ENTRY_RETRY_LIMIT', async () => {
    const at = w.t.reg;
    await registerTeam(w, 0, { at });
    await w.entry(R.host, { action: 'reviewEntry', enId: en(w, 0), decision: 'reject', reason: '第一次' }, at);
    await registerTeam(w, 0, { at });
    await w.entry(R.host, { action: 'reviewEntry', enId: en(w, 0), decision: 'reject', reason: '第二次' }, at);
    await registerTeam(w, 0, { at });
    await w.entry(R.cap(0), { action: 'withdrawEntry', enId: en(w, 0) }, at);
    const out = await w.raw(handleCpEntry, R.cap(0), { action: 'registerEntry', cid: w.cid, dvId: w.dvId, teamId: clubId(0) }, at);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.error.reason).toBe('ENTRY_RETRY_LIMIT');
    expect(out.error.params).toMatchObject({ max: 3 });
    // 同時已有待審時重報 → ENTRY_EXISTS（另一隊）
    await registerTeam(w, 1, { at });
    await w.fails(handleCpEntry, R.cap(1), { action: 'registerEntry', cid: w.cid, dvId: w.dvId, teamId: clubId(1) }, at, 'ENTRY_EXISTS');
    // 達上限的隊伍：主辦對舊的被拒報隊取消拒絕仍可回到待審（取消拒絕不看次數上限）
    const rejected = (await w.entries()).filter(e => e.teamId === clubId(0) && e.status === 'rejected');
    expect(rejected).toHaveLength(2);
    await w.entry(R.host, { action: 'revertReview', enId: rejected[0].id }, at);
    expect((await w.entries()).filter(e => e.teamId === clubId(0) && e.status === 'pending')).toHaveLength(1);
    await expectInvariants(w);
  });

  it('系統退件（主辦退回籌備）不計入次數：退回籌備後再發布，達上限前的隊伍照樣能報', async () => {
    // 南區目前 1 筆待審；退回籌備 → 系統退件（withdrawCause 有值）
    await w.host(R.host, { action: 'unpublish', ack: true }, w.t.reg);
    await w.host(R.host, { action: 'publish' }, w.t.reg);
    const sys = (await w.entries()).filter(e => e.teamId === clubId(1));
    expect(sys.map(e => [e.status, e.withdrawCause])).toEqual([['withdrawn', 'unpublished']]);
    // 南區自己再退出 2 次（共 2 次計入）仍能報第 3 次
    for (let k = 0; k < 2; k++) {
      await registerTeam(w, 1);
      await w.entry(R.cap(1), { action: 'withdrawEntry', enId: en(w, 1) }, w.t.reg);
    }
    await registerTeam(w, 1);
    await expectInvariants(w);
  });
});

describe('C 截止前後與鎖定後', () => {
  const w = new World();
  beforeAll(async () => {
    await resetWorld(5);
    await createAndPublish(w, { maxTeams: 3 });
    for (let i = 0; i < 4; i++) await registerTeam(w, i);
    for (let i = 0; i < 2; i++) { await approve(w, i); await fillRoster(w, i); }
  });

  it('截止後：不能新報名；但仍可審核、取消核准、退出（直到鎖定）；有待審不能鎖定', async () => {
    const at = w.t.preMatch;
    await w.fails(handleCpEntry, R.cap(4), { action: 'registerEntry', cid: w.cid, dvId: w.dvId, teamId: clubId(4) }, at, 'REG_CLOSED');
    await w.fails(handleCpEntry, R.cap(4), { action: 'registerEntry', cid: w.cid, dvId: w.dvId, teamId: clubId(4) }, w.t.regOpenAt - w.t.T0 - 1000, 'REG_NOT_OPEN');
    await w.fails(handleCpEntry, R.host, { action: 'lockRosters', cid: w.cid }, at, 'ENTRIES_PENDING');
    await approve(w, 2, R.host, at);
    await fillRoster(w, 2, at);
    await w.entry(R.host, { action: 'revertReview', enId: en(w, 2) }, at);
    await approve(w, 2, R.host, at);
    await w.entry(R.cap(3), { action: 'withdrawEntry', enId: en(w, 3) }, at);
    await expectInvariants(w);
  });

  it('鎖定後：審核、取消核准、退出、改名單全部 ROSTERS_LOCKED', async () => {
    const at = w.t.preMatch;
    await w.entry(R.host, { action: 'lockRosters' }, at);
    await w.fails(handleCpEntry, R.host, { action: 'reviewEntry', cid: w.cid, enId: en(w, 0), decision: 'reject', reason: '鎖定後退件' }, at, 'ROSTERS_LOCKED');
    await w.fails(handleCpEntry, R.host, { action: 'revertReview', cid: w.cid, enId: en(w, 0) }, at, 'ROSTERS_LOCKED');
    await w.fails(handleCpEntry, R.cap(0), { action: 'withdrawEntry', cid: w.cid, enId: en(w, 0) }, at, 'ROSTERS_LOCKED');
    await w.fails(handleCpEntry, R.host, { action: 'revertReview', cid: w.cid, enId: en(w, 3) }, at, 'ROSTERS_LOCKED');
    expect((await w.division()).approvedCount).toBe(3);
    await expectInvariants(w);
  });
});

describe('D 首場後（名單沒鎖）', () => {
  const w = new World();
  beforeAll(async () => {
    await resetWorld(4);
    await createAndPublish(w, { maxTeams: 3 });
    for (let i = 0; i < 4; i++) await registerTeam(w, i);
    for (let i = 0; i < 2; i++) { await approve(w, i); await fillRoster(w, i); }
  });

  it('只能拒絕待審；核准、退件已核准、取消核准、退出都 COMPETITION_STARTED；縮小籤位後可鎖定', async () => {
    const at = w.t.matchDay;
    await w.fails(handleCpEntry, R.host, { action: 'reviewEntry', cid: w.cid, enId: en(w, 2), decision: 'approve' }, at, 'COMPETITION_STARTED');
    await w.fails(handleCpEntry, R.host, { action: 'reviewEntry', cid: w.cid, enId: en(w, 0), decision: 'reject', reason: '首場後退件' }, at, 'COMPETITION_STARTED');
    await w.fails(handleCpEntry, R.host, { action: 'revertReview', cid: w.cid, enId: en(w, 0) }, at, 'COMPETITION_STARTED');
    await w.fails(handleCpEntry, R.cap(0), { action: 'withdrawEntry', cid: w.cid, enId: en(w, 0) }, at, 'COMPETITION_STARTED');
    await w.entry(R.host, { action: 'reviewEntry', enId: en(w, 2), decision: 'reject', reason: '首場已開始' }, at);
    await w.entry(R.co, { action: 'reviewEntry', enId: en(w, 3), decision: 'reject', reason: '首場已開始' }, at);
    // 待審清空後：核准 2 隊、籤位 3 → 鎖定被籤位擋；主辦縮小籤位（首場後仍可）後即可鎖定
    await w.fails(handleCpEntry, R.host, { action: 'lockRosters', cid: w.cid }, at, 'SLOTS_UNFILLED');
    await w.host(R.host, { action: 'resizeDivision', dvId: w.dvId, maxTeams: 2 }, at);
    await w.entry(R.host, { action: 'lockRosters' }, at);
    expect((await w.comp()).rostersLockedAt).toBeTruthy();
    await expectInvariants(w);
  });
});
