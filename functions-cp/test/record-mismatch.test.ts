/**
 * 主辦比分與進球紀錄不符的提醒（checkGoals）。記憶體假資料庫，不連模擬器。
 * 新前端第一次帶 checkGoals:true；主辦確認後不帶、用原本的 expectedRev 再送。舊前端不帶，行為照舊。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import { ReadMeter, type Caller, type CpDeps, type GateResult } from '../src/cp/context.js';
import { MATCH_HOST_ACTIONS } from '../src/cp/match-host.js';
import { FakeDb, type Data } from './_fake-db.js';

const CID = `cp_${'a'.repeat(20)}`;
const DV = `dv_${'a'.repeat(20)}`;
const MT = `mt_${'m'.repeat(20)}`;
const NOW = Date.parse('2027-01-09T18:00:00+08:00');
const COMP = `competitions/${CID}`;
const MATCH = `${COMP}/matches/${MT}`;
const ADMIN: Caller = { uid: 'admin', role: 'admin' };
const GATE: GateResult = { isPublic: true, privileged: true, bannedWords: [], ageNoLimitSkip: false };
const MISMATCH = { code: 'failed-precondition', reason: 'SCORE_MISMATCH', params: { home: 2, away: 1, canOverride: true } };

let db: FakeDb;
let meter: ReadMeter;
let deps: CpDeps;

function seedMatch(over: Data = {}): void {
  db.seed(MATCH, {
    divisionId: DV, stageId: 'group', groupId: 'A', status: 'finished', rev: 5, resetRev: 0, kickoffAt: Timestamp.fromMillis(NOW - 3600_000),
    home: { teamId: `en_${'a'.repeat(20)}`, name: '甲' }, away: { teamId: `en_${'b'.repeat(20)}`, name: '乙' },
    teamIds: [`en_${'a'.repeat(20)}`, `en_${'b'.repeat(20)}`], score: { home: 2, away: 1 }, penaltyScore: null, resultSource: null, ...over
  });
}
function events(list: Array<Data & { seq: number }>): void {
  for (const e of list) db.seed(`${MATCH}/timeline/ev_${e.seq}`, e);
}
const goal = (seq: number, side: string) => ({ seq, type: 'goal', side });
const GOALS = [goal(1, 'home'), goal(2, 'away'), goal(3, 'home')]; // 2:1

const record = (home: number, away: number, over: Data = {}) => MATCH_HOST_ACTIONS.recordResult(deps, ADMIN, GATE, {
  action: 'recordResult', cid: CID, mtId: MT, expectedRev: 5, score: { home, away }, confirm: true, ...over
});
const confirmResult = (over: Data = {}) => MATCH_HOST_ACTIONS.confirmMatchResult(deps, ADMIN, GATE, {
  action: 'confirmMatchResult', cid: CID, mtId: MT, expectedRev: 5, ...over
});

beforeEach(() => {
  db = new FakeDb(() => NOW);
  meter = new ReadMeter();
  deps = { db, mainDb: db, now: () => new Date(NOW), meter } as unknown as CpDeps;
  db.seed(COMP, { status: 'published', visibility: 'public', hidden: false, hostType: 'personal', endedAt: null, lastMatchAt: Timestamp.fromMillis(NOW) });
  db.seed(`${COMP}/divisions/${DV}`, { name: '組' });
  seedMatch();
});

describe('recordResult checkGoals', () => {
  it.each([true, false])('不符：回 SCORE_MISMATCH 與進球紀錄比分，一筆都不寫（confirm=%s）', async confirm => {
    events(GOALS);
    const before = db.at(MATCH);
    await expect(record(3, 1, { checkGoals: true, confirm })).rejects.toMatchObject(MISMATCH);
    expect(db.writes).toEqual([]);
    expect(db.at(MATCH)).toEqual(before);
  });

  it('主辦確認後帶原本的 expectedRev 再送：照主辦的比分寫入', async () => {
    events(GOALS);
    await expect(record(3, 1, { checkGoals: true })).rejects.toMatchObject(MISMATCH);
    await expect(record(3, 1, { checkGoals: false })).resolves.toEqual({ mtId: MT, status: 'confirmed', rev: 6 });
    expect(db.at(MATCH)).toMatchObject({ score: { home: 3, away: 1 }, resultSource: 'host', status: 'confirmed', rev: 6 });
  });

  it('提醒期間有人改過：再送回既有的 REV_CONFLICT，不寫入', async () => {
    events(GOALS);
    await expect(record(3, 1, { checkGoals: true })).rejects.toMatchObject(MISMATCH);
    seedMatch({ rev: 6, score: { home: 2, away: 2 } });
    await expect(record(3, 1)).rejects.toMatchObject({ reason: 'REV_CONFLICT', params: { rev: 6 } });
    expect(db.writes).toEqual([]);
  });

  it('舊前端（不帶 checkGoals）：不符也照舊存入，讀取量不變', async () => {
    events(GOALS);
    await expect(record(3, 1)).resolves.toEqual({ mtId: MT, status: 'confirmed', rev: 6 });
    expect(meter.reads).toBe(3); // 賽事、場次、組別
  });

  it('相符、沒有進球紀錄、進球全部作廢、重置前的進球：不提醒', async () => {
    events(GOALS);
    await expect(record(2, 1, { checkGoals: true })).resolves.toMatchObject({ rev: 6 });

    db.docs.forEach((_, p) => { if (p.includes('/timeline/')) db.docs.delete(p); });
    seedMatch();
    meter.reads = 0;
    await expect(record(4, 0, { checkGoals: true })).resolves.toMatchObject({ rev: 6 });
    expect(meter.reads).toBe(5); // 多空的 timeline、voids 各 1

    seedMatch();
    events([goal(1, 'home'), { seq: 2, type: 'card', side: 'away' }]);
    db.seed(`${MATCH}/voids/1`, { seq: 3 });
    await expect(record(4, 0, { checkGoals: true })).resolves.toMatchObject({ rev: 6 });

    seedMatch({ status: 'scheduled', resetRev: 4 });
    events(GOALS);
    await expect(record(4, 0, { checkGoals: true })).resolves.toMatchObject({ rev: 6 });
  });

  it('PK：只比正規比分；pkStart 之後混入一般進球時無法推算，不提醒', async () => {
    seedMatch({ score: { home: 1, away: 1 }, penaltyScore: { home: 1, away: 0 } });
    events([goal(1, 'home'), goal(2, 'away'), { seq: 3, type: 'pkStart' }, { seq: 4, type: 'pk', side: 'home', scored: true }]);
    await expect(record(1, 1, { checkGoals: true })).resolves.toMatchObject({ rev: 6 });
    seedMatch({ score: { home: 1, away: 1 } });
    await expect(record(2, 1, { checkGoals: true })).rejects.toMatchObject({ params: { home: 1, away: 1, canOverride: true } });
    events([goal(5, 'home')]);
    await expect(record(1, 1, { checkGoals: true })).resolves.toMatchObject({ rev: 6 });
  });

  it('型別不對回 FIELD_TYPE', async () => {
    await expect(record(1, 0, { checkGoals: 'yes' })).rejects.toMatchObject({ reason: 'FIELD_TYPE', params: { field: 'checkGoals' } });
    await expect(confirmResult({ checkGoals: 1 })).rejects.toMatchObject({ reason: 'FIELD_TYPE', params: { field: 'checkGoals' } });
  });
});

describe('先存比分再確認（confirmMatchResult checkGoals）', () => {
  it('主辦存過的比分不符：先提醒且零寫入，確認後再送才確認', async () => {
    events(GOALS);
    seedMatch({ score: { home: 3, away: 1 }, resultSource: 'host' });
    await expect(confirmResult({ checkGoals: true })).rejects.toMatchObject(MISMATCH);
    expect(db.writes).toEqual([]);
    await expect(confirmResult()).resolves.toEqual({ mtId: MT, status: 'confirmed', rev: 6 });
  });

  it('提醒期間有人改過：REV_CONFLICT；相符：直接確認', async () => {
    events(GOALS);
    seedMatch({ rev: 6, score: { home: 3, away: 1 }, resultSource: 'host' });
    await expect(confirmResult()).rejects.toMatchObject({ reason: 'REV_CONFLICT' });
    seedMatch({ resultSource: 'host' });
    await expect(confirmResult({ checkGoals: true })).resolves.toMatchObject({ status: 'confirmed' });
  });

  it('記分員的比分不符：照舊一律拒絕，沒有 canOverride（再送也不會過）', async () => {
    events(GOALS);
    seedMatch({ score: { home: 3, away: 1 } });
    for (const over of [{}, { checkGoals: true }]) {
      const e = await confirmResult(over).then(() => null, (x: { reason: string; params: Data }) => x);
      expect(e).toMatchObject({ reason: 'SCORE_MISMATCH' });
      expect(e!.params).toEqual({ home: 2, away: 1 });
    }
  });
});
