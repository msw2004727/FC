/**
 * 末場確認結束後，晚到的觸發器重算積分榜時要一併更正冠軍名。記憶體假資料庫（交易內寫後再讀會丟錯），不連模擬器。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import { ReadMeter, type CpDeps } from '../src/cp/context.js';
import { handleMatchWritten, recomputeStanding } from '../src/cp/match-trigger.js';
import { FakeDb, type Data } from './_fake-db.js';

const CID = `cp_${'a'.repeat(20)}`;
const DV_A = `dv_${'a'.repeat(20)}`;
const DV_B = `dv_${'b'.repeat(20)}`;
const NOW = Date.parse('2027-01-09T18:00:00+08:00');
const COMP = `competitions/${CID}`;
const en = (name: string) => `en_${name.repeat(20)}`;
const mt = (n: number) => `mt_${String(n).padStart(20, '0')}`;

let db: FakeDb;
let meter: ReadMeter;
let deps: CpDeps;

function seedDivision(dvId: string, groups: Record<string, string[]>): void {
  db.seed(`${COMP}/divisions/${dvId}`, {
    name: '組', approvedCount: 2, schedule: { groups: Object.entries(groups).map(([groupId, t]) => ({ groupId, teamIds: t.map(en) })) }
  });
}
function seedMatch(n: number, dvId: string, home: string, away: string, score: [number, number], over: Data = {}): void {
  db.seed(`${COMP}/matches/${mt(n)}`, {
    divisionId: dvId, stageId: 'group', groupId: 'A', status: 'finished', rev: 1, resetRev: 0, kickoffAt: Timestamp.fromMillis(NOW - 3600_000),
    home: { teamId: en(home), name: `${home}隊` }, away: { teamId: en(away), name: `${away}隊` }, teamIds: [en(home), en(away)],
    score: { home: score[0], away: score[1] }, ...over
  });
}
/** 改狀態，回傳寫入前內容（觸發事件的 before） */
function setStatus(n: number, status: string): Data {
  const path = `${COMP}/matches/${mt(n)}`;
  const before = db.at(path)!;
  db.seed(path, { ...before, status, rev: (before.rev as number) + 1 });
  return before;
}
const fire = (n: number, before: Data) => handleMatchWritten(deps, CID, mt(n), before, db.at(`${COMP}/matches/${mt(n)}`) ?? null);
const comp = () => db.at(COMP)!;

beforeEach(() => {
  db = new FakeDb(() => NOW);
  meter = new ReadMeter();
  deps = { db, mainDb: db, now: () => new Date(NOW), meter } as unknown as CpDeps;
  db.seed(COMP, { status: 'published', endedAt: null, endedBy: null, stateVersion: 1 });
});

describe('末場幾乎同時確認', () => {
  function twoDivisions(): void {
    seedDivision(DV_A, { A: ['a', 'b'] });
    seedDivision(DV_B, { A: ['c', 'd'] });
    seedMatch(1, DV_A, 'a', 'b', [0, 1]);
    seedMatch(2, DV_B, 'c', 'd', [0, 2]);
  }
  const BOTH = [{ dv: DV_A, n: 'b隊' }, { dv: DV_B, n: 'd隊' }];

  it('不同組末場同時確認：第一個觸發器先結束賽事，第二組的冠軍仍正確', async () => {
    twoDivisions();
    await recomputeStanding(deps, CID, DV_B, 'group', 'A'); // 未賽的積分榜（全 0、同分）
    const b1 = setStatus(1, 'confirmed');
    const b2 = setStatus(2, 'confirmed');
    expect((await fire(1, b1)).ended).toBe('set');
    const version = comp().stateVersion;
    await fire(2, b2);
    expect(comp()).toMatchObject({ endedBy: 'confirm', champions: BOTH, stateVersion: version });
  });

  it('同一組別的兩個小組末場同時確認', async () => {
    seedDivision(DV_A, { A: ['a', 'b'], B: ['c', 'd'] });
    seedMatch(1, DV_A, 'a', 'b', [2, 1]);
    seedMatch(2, DV_A, 'c', 'd', [0, 1], { groupId: 'B' });
    const b1 = setStatus(1, 'confirmed');
    const b2 = setStatus(2, 'confirmed');
    await fire(1, b1);
    await fire(2, b2);
    expect(comp().champions).toEqual([{ dv: DV_A, n: 'a隊' }, { dv: DV_A, n: 'd隊' }]);
  });

  it('同組末兩場：第一場重算後、判斷結束前，第二場才確認', async () => {
    seedDivision(DV_A, { A: ['a', 'b', 'c'] });
    seedMatch(1, DV_A, 'a', 'b', [1, 0], { status: 'confirmed' });
    seedMatch(2, DV_A, 'a', 'c', [1, 1]);
    seedMatch(3, DV_A, 'b', 'c', [0, 5]);
    const b2 = setStatus(2, 'confirmed');
    let b3: Data | null = null;
    db.onCommit = paths => {
      if (!b3 && paths.some(p => p.includes('/standings/'))) b3 = setStatus(3, 'confirmed');
    };
    expect((await fire(2, b2)).ended).toBe('set');
    expect(comp().champions).toEqual([{ dv: DV_A, n: 'a隊' }]); // 積分榜還沒算第三場：a 4 分、c 1 分
    await fire(3, b3!);
    expect(comp()).toMatchObject({ endedBy: 'confirm', champions: [{ dv: DV_A, n: 'c隊' }] }); // 同 4 分，c 淨勝球高
  });

  it('第二組的觸發器先重算、還沒結束時不寫賽事文件', async () => {
    twoDivisions();
    const b1 = setStatus(1, 'confirmed');
    db.writes = [];
    await fire(1, b1);
    expect(db.writes.map(w => w.path)).not.toContain(COMP);
    const b2 = setStatus(2, 'confirmed');
    expect((await fire(2, b2)).ended).toBe('set');
    expect(comp().champions).toEqual(BOTH);
  });

  it.each(['host', 'auto'])('%s 結束的賽事：重算積分榜不動冠軍，也不多讀', async endedBy => {
    twoDivisions();
    const champions = [{ dv: DV_A, n: '主辦指定' }];
    db.seed(COMP, { ...comp(), endedAt: Timestamp.fromMillis(NOW), endedBy, champions });
    const b2 = setStatus(2, 'confirmed');
    meter.reads = 0;
    await recomputeStanding(deps, CID, DV_B, 'group', 'A');
    expect(meter.reads).toBe(4); // 賽事、組別、前一版積分榜、該組場次 1
    await fire(2, b2);
    expect(comp()).toMatchObject({ endedBy, champions });
  });

  it('重複觸發：冠軍不變、不再寫賽事文件', async () => {
    twoDivisions();
    const b1 = setStatus(1, 'confirmed');
    const b2 = setStatus(2, 'confirmed');
    await fire(1, b1);
    await fire(2, b2);
    const settled = comp();
    expect(settled.champions).toEqual(BOTH);
    db.writes = [];
    await fire(2, b2);
    await fire(1, b1);
    expect(comp()).toEqual(settled);
    expect(db.writes.map(w => w.path)).not.toContain(COMP);
  });

  it('重置場次：照舊解除確認結束並清掉冠軍', async () => {
    twoDivisions();
    await fire(1, setStatus(1, 'confirmed'));
    await fire(2, setStatus(2, 'confirmed'));
    db.writes = [];
    expect((await fire(1, setStatus(1, 'scheduled'))).ended).toBe('cleared');
    expect(comp().endedBy).toBeNull();
    expect('champions' in comp()).toBe(false);
    expect(db.writes.filter(w => w.path === COMP)).toHaveLength(1);
  });
});
