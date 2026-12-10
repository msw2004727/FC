/**
 * 第 2 批：工作人員權限矩陣（主辦、協辦、記分員、裁判、路人）。
 * 一條時間線走完：審核 → 鎖定排程 → 指派 → 改時間 → 記分接手 → 確認結果 → 公告 → 只限主辦的動作。
 * 每一步先斷言「不能做的人」被擋，再由能做的人做。
 * 取消賽事、結束賽事不放在這個檔（另案處理）。
 * 記分員、裁判在報名期就以「不帶場次的邀請」加入（staff 存在但 matchIds 為空），之後再由協辦指派場次。
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { doc, getDoc } from 'firebase/firestore';
import { adminDb, assertFails, assertSucceeds, clientDb, closeClients } from '../test-rules/_harness.js';
import { handleCpHost } from '../src/cp/host.js';
import { handleCpEntry } from '../src/cp/entry.js';
import {
  CLUBS, R, World, approve, createAndPublish, fillRoster, generate, inviteStaff, registerTeam, resetWorld, scheduleInput, taipeiAt,
  type Who
} from './_world.js';
import { ScorerPad } from './_scoring.js';
import { expectInvariants } from './_invariants.js';

afterEach(async () => { await closeClients(); });

const STAFF_ONLY: Array<[string, Who]> = [['記分員', R.scorer], ['裁判', R.referee], ['路人', R.stranger]];

describe('工作人員權限矩陣', () => {
  const w = new World();
  const windows = () => [
    { date: w.t.D1, start: '09:00', end: '18:00' }, { date: w.t.D2, start: '09:00', end: '18:00' },
    { date: w.t.D3, start: '09:00', end: '18:00' }
  ];

  beforeAll(async () => {
    await resetWorld(6);
    await createAndPublish(w, { maxTeams: 4 });
    await inviteStaff(w, R.scorer, 'scorer', [], w.t.reg);
    await inviteStaff(w, R.referee, 'referee', [], w.t.reg);
    for (let i = 0; i < 6; i++) await registerTeam(w, i);
  });

  it('1. 審核：記分員、裁判、路人不能核准／退回／取消核准；主辦與協辦可以', async () => {
    const en = (i: number) => w.enIdOf[CLUBS[i]];
    for (const [, who] of STAFF_ONLY) {
      await w.fails(handleCpEntry, who, { action: 'reviewEntry', cid: w.cid, enId: en(0), decision: 'approve' }, w.t.reg, 'NOT_HOST');
      await w.fails(handleCpEntry, who, { action: 'reviewEntry', cid: w.cid, enId: en(0), decision: 'reject', reason: '不給過' }, w.t.reg, 'NOT_HOST');
    }
    await approve(w, 0);
    await approve(w, 1);
    await approve(w, 2, R.co);
    await approve(w, 3, R.co);
    await w.entry(R.co, { action: 'reviewEntry', enId: en(4), decision: 'reject', reason: '名額已滿' }, w.t.reg);
    for (const [, who] of STAFF_ONLY) {
      await w.fails(handleCpEntry, who, { action: 'revertReview', cid: w.cid, enId: en(4) }, w.t.reg, 'NOT_HOST');
      await w.fails(handleCpEntry, who, { action: 'revertReview', cid: w.cid, enId: en(0) }, w.t.reg, 'NOT_HOST');
    }
    // 協辦取消拒絕 → 回待審；主辦再拒絕；第 6 隊也拒絕（鎖定前不能留待審）
    await w.entry(R.co, { action: 'revertReview', enId: en(4) }, w.t.reg);
    await w.entry(R.host, { action: 'reviewEntry', enId: en(4), decision: 'reject', reason: '名額已滿' }, w.t.reg);
    await w.entry(R.host, { action: 'reviewEntry', enId: en(5), decision: 'reject', reason: '名額已滿' }, w.t.reg);
    // 工作人員也不能替隊伍撤隊
    await w.fails(handleCpEntry, R.scorer, { action: 'withdrawEntry', cid: w.cid, enId: en(0) }, w.t.reg, 'NOT_CLUB_REP');
    for (let i = 0; i < 4; i++) await fillRoster(w, i);
    // 報隊私密：協辦可讀、記分員與裁判不能讀（Rules）
    await assertSucceeds(getDoc(doc(clientDb(R.co), `competitions/${w.cid}/entryPrivate/${en(0)}`)));
    await assertFails(getDoc(doc(clientDb(R.scorer), `competitions/${w.cid}/entryPrivate/${en(0)}`)));
    await assertFails(getDoc(doc(clientDb(R.referee), `competitions/${w.cid}/entryPrivate/${en(0)}`)));
    await expectInvariants(w);
  });

  it('2. 鎖定與排賽程：記分員、裁判不能鎖定、不能排程；協辦可以', async () => {
    for (const [, who] of STAFF_ONLY) {
      await w.fails(handleCpEntry, who, { action: 'lockRosters', cid: w.cid }, w.t.preMatch, 'NOT_HOST');
      await w.fails(handleCpHost, who, { ...scheduleInput(w), cid: w.cid, dryRun: true }, w.t.preMatch, 'NOT_HOST');
    }
    await w.entry(R.co, { action: 'lockRosters' }, w.t.preMatch);
    await generate(w, R.co);
    expect(await w.matches()).toHaveLength(6);
    await expectInvariants(w, { windows: windows() });
  });

  it('3. 指派工作人員：記分員、裁判不能指派或發邀請；協辦可指派記分角色，但不能發協辦邀請、不能動主辦', async () => {
    const ms = await w.matches();
    for (const [, who] of STAFF_ONLY) {
      await w.fails(handleCpHost, who, { action: 'assignStaff', cid: w.cid, uid: R.scorer.uid, roles: ['scorer'], matchIds: [ms[2].id] }, w.t.preMatch, 'NOT_HOST');
      await w.fails(handleCpHost, who, { action: 'createInvite', cid: w.cid, roles: ['scorer'], matchIds: [ms[2].id] }, w.t.preMatch, 'NOT_HOST');
      await w.fails(handleCpHost, who, { action: 'removeStaff', cid: w.cid, uid: R.referee.uid }, w.t.preMatch, 'NOT_HOST');
    }
    await w.host(R.co, { action: 'assignStaff', uid: R.scorer.uid, roles: ['scorer'], matchIds: [ms[0].id] }, w.t.preMatch);
    await w.host(R.co, { action: 'assignStaff', uid: R.referee.uid, roles: ['referee'], matchIds: [ms[0].id, ms[1].id] }, w.t.preMatch);
    await w.fails(handleCpHost, R.co, { action: 'assignStaff', cid: w.cid, uid: R.host.uid, roles: ['scorer'], matchIds: [ms[0].id] }, w.t.preMatch, 'FORBIDDEN');
    await w.fails(handleCpHost, R.co, { action: 'createInvite', cid: w.cid, roles: ['coHost'] }, w.t.preMatch, 'NOT_PRIMARY_HOST');
    await w.fails(handleCpHost, R.co, { action: 'addCoHosts', cid: w.cid, uids: [R.stranger.uid] }, w.t.preMatch, 'NOT_PRIMARY_HOST');
    // 協辦可發記分邀請
    await w.host(R.co, { action: 'createInvite', roles: ['scorer'], matchIds: [ms[2].id] }, w.t.preMatch);
    const sc = (await adminDb().doc(`competitions/${w.cid}/staff/${R.scorer.uid}`).get()).data()!;
    const rf = (await adminDb().doc(`competitions/${w.cid}/staff/${R.referee.uid}`).get()).data()!;
    expect(sc).toMatchObject({ roles: ['scorer'], matchIds: [ms[0].id] });
    expect(rf).toMatchObject({ roles: ['referee'], matchIds: [ms[0].id, ms[1].id] });
  });

  it('4. 改時間：記分員、裁判不能改期；協辦可以', async () => {
    const m = (await w.matches())[3];
    const to = taipeiAt(w.t.D3, '10:00');
    for (const [, who] of STAFF_ONLY) {
      await w.fails(handleCpHost, who, { action: 'rescheduleMatch', cid: w.cid, mtId: m.id, expectedRev: m.rev, kickoffAt: to, venueIdx: 0 }, w.t.preMatch, 'NOT_HOST');
      await w.fails(handleCpHost, who, { action: 'shiftMatchDay', cid: w.cid, fromDate: w.t.D2, toDate: w.t.D3, reason: '下雨順延' }, w.t.preMatch, 'NOT_HOST');
    }
    await w.matchAct(R.co, { action: 'rescheduleMatch', mtId: m.id, expectedRev: m.rev, kickoffAt: to, venueIdx: 0 }, w.t.preMatch);
    expect((await w.match(m.id)).kickoffAt!.toMillis()).toBe(to);
    await expectInvariants(w, { windows: windows() });
  });

  it('5. 記分接手：只有本場被指派的記分員或裁判能接手；主辦、協辦、未指派者不能；被接手後原記分者不能再寫', async () => {
    const ms = await w.matches();
    const m = ms[0];
    const before = m as Record<string, unknown>;
    const sc = new ScorerPad(w, R.scorer, m.id, 'sc1');
    await sc.takeover();
    await assertFails(new ScorerPad(w, R.scorer, ms[2].id, 'sc2').takeover());
    await assertFails(new ScorerPad(w, R.host, m.id, 'host1').takeover());
    await assertFails(new ScorerPad(w, R.co, m.id, 'co1').takeover());
    await assertFails(new ScorerPad(w, R.stranger, m.id, 'st1').takeover());
    // 裁判也被指派本場：可以接手，接手後記分員寫不進去
    const rf = new ScorerPad(w, R.referee, m.id, 'rf1');
    await rf.takeover();
    await assertFails(sc.kickoff());
    const hp = w.playersOf[String(m.home.teamId)];
    await rf.kickoff();
    await rf.goal('home', hp[0]);
    await rf.fulltime();
    await w.trigger(m.id, before, w.t.matchDay);
    expect((await w.match(m.id))).toMatchObject({ status: 'finished', score: { home: 1, away: 0 } });
  });

  it('6. 確認結果：記分員、裁判不能確認、不能登錄比分；協辦確認、主辦登錄', async () => {
    const ms = await w.matches();
    const m0 = await w.match(ms[0].id);
    const m1 = ms[1];
    for (const [, who] of STAFF_ONLY) {
      await w.fails(handleCpHost, who, { action: 'confirmMatchResult', cid: w.cid, mtId: m0.id, expectedRev: m0.rev }, w.t.matchDay, 'NOT_HOST');
      await w.fails(handleCpHost, who, { action: 'recordResult', cid: w.cid, mtId: m1.id, expectedRev: m1.rev, score: { home: 2, away: 2 }, confirm: true }, w.t.matchDay, 'NOT_HOST');
    }
    await w.matchAct(R.co, { action: 'confirmMatchResult', mtId: m0.id, expectedRev: m0.rev }, w.t.matchDay);
    await w.matchAct(R.host, { action: 'recordResult', mtId: m1.id, expectedRev: m1.rev, score: { home: 2, away: 2 }, confirm: true }, w.t.matchDay);
    expect((await w.match(m0.id)).status).toBe('confirmed');
    expect((await w.match(m1.id)).status).toBe('confirmed');
    const st = await w.standing();
    expect(st!.rows.reduce((s, r) => s + r.played, 0)).toBe(4);
    await expectInvariants(w, { windows: windows() });
  });

  it('7. 公告：記分員、裁判不能發或刪；主辦、協辦都能發，也能刪對方的公告', async () => {
    for (const [, who] of STAFF_ONLY) {
      await w.fails(handleCpHost, who, { action: 'postNotice', cid: w.cid, text: '工作人員公告' }, w.t.matchDay, 'NOT_HOST');
    }
    const h = await w.host<{ noticeId: string }>(R.host, { action: 'postNotice', text: '主辦公告：場地改到 B 場' }, w.t.matchDay);
    const c = await w.host<{ noticeId: string }>(R.co, { action: 'postNotice', text: '協辦公告：請提早報到' }, w.t.matchDay);
    for (const [, who] of STAFF_ONLY) {
      await w.fails(handleCpHost, who, { action: 'deleteNotice', cid: w.cid, noticeId: h.noticeId }, w.t.matchDay, 'NOT_HOST');
    }
    await w.host(R.co, { action: 'deleteNotice', noticeId: h.noticeId }, w.t.matchDay);
    await w.host(R.host, { action: 'deleteNotice', noticeId: c.noticeId }, w.t.matchDay);
    const ids = ((await w.comp()).notices as Array<{ id: string }>).map(n => n.id);
    expect(ids).not.toContain(h.noticeId);
    expect(ids).not.toContain(c.noticeId);
  });

  it('8. 只限主辦（或管理員）的動作：協辦不能刪賽事、退回籌備、刪組別、恢復、下架；主辦移除協辦後協辦失去權限', async () => {
    await w.fails(handleCpHost, R.co, { action: 'delete', cid: w.cid }, w.t.preMatch, 'NOT_PRIMARY_HOST');
    await w.fails(handleCpHost, R.co, { action: 'unpublish', cid: w.cid, ack: true }, w.t.preMatch, 'NOT_PRIMARY_HOST');
    await w.fails(handleCpHost, R.co, { action: 'removeDivision', cid: w.cid, dvId: w.dvId, ack: true }, w.t.preMatch, 'NOT_PRIMARY_HOST');
    await w.fails(handleCpHost, R.co, { action: 'restoreCompetition', cid: w.cid, reason: '恢復一下' }, w.t.matchDay, 'NOT_ADMIN');
    await w.fails(handleCpHost, R.co, { action: 'moderate', cid: w.cid, hidden: true, reason: '下架一下' }, w.t.matchDay, 'NOT_ADMIN');
    await w.fails(handleCpHost, R.host, { action: 'moderate', cid: w.cid, hidden: true, reason: '下架一下' }, w.t.matchDay, 'NOT_ADMIN');
    // 協辦不能移除另一位協辦或主辦；主辦可以移除協辦
    await w.fails(handleCpHost, R.co, { action: 'removeStaff', cid: w.cid, uid: R.host.uid, roles: ['host'] }, w.t.matchDay);
    await w.host(R.host, { action: 'removeStaff', uid: R.co.uid, roles: ['coHost'] }, w.t.matchDay);
    await w.fails(handleCpHost, R.co, { action: 'postNotice', cid: w.cid, text: '還能發嗎' }, w.t.matchDay, 'NOT_HOST');
    const m = (await w.matches())[2];
    await w.fails(handleCpHost, R.co, { action: 'recordResult', cid: w.cid, mtId: m.id, expectedRev: m.rev, score: { home: 1, away: 0 }, confirm: true }, w.t.matchDay, 'NOT_HOST');
    await expectInvariants(w, { windows: windows() });
  });
});
