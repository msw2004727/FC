/**
 * 自動排程要避開其他組別已占的場地（試算與正式產生同一套）。記憶體假資料庫，不連模擬器。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import { ReadMeter, type Caller, type CpDeps, type GateResult } from '../src/cp/context.js';
import { MATCH_HOST_ACTIONS } from '../src/cp/match-host.js';
import { planRoundRobin, slotTeams, type PlanInput } from '../src/cp/schedule-plan.js';
import { FakeDb, type Data } from './_fake-db.js';

const CID = `cp_${'a'.repeat(20)}`;
const DV_A = `dv_${'a'.repeat(20)}`;
const DV_B = `dv_${'b'.repeat(20)}`;
const MIN = 60_000;
const at = (s: string) => Date.parse(`${s}:00+08:00`);
const ts = (s: string) => Timestamp.fromMillis(at(s));
const NOW = at('2027-01-01T12:00');
const ADMIN: Caller = { uid: 'admin', role: 'admin' };
const GATE: GateResult = { isPublic: true, privileged: true, bannedWords: [], ageNoLimitSkip: false };

let db: FakeDb;
let meter: ReadMeter;
let deps: CpDeps;

const division = (maxTeams: number, schedule?: Data): Data =>
  ({ name: '組', maxTeams, playersOnField: 5, approvedCount: 0, ...(schedule ? { schedule } : {}) });

/** 別組已排的場次（場地占用＝比賽＋緩衝，分鐘看該組 schedule） */
function seedMatch(n: number, dvId: string, kickoff: string, venueIdx: number | null, over: Data = {}): void {
  db.seed(`competitions/${CID}/matches/mt_${String(n).padStart(20, '0')}`, {
    divisionId: dvId, stageId: 'group', groupId: 'A', status: 'scheduled', kickoffAt: ts(kickoff), venueIdx,
    slots: [1, 2], teamIds: [], home: { teamId: null, slot: 1 }, away: { teamId: null, slot: 2 }, ...over
  });
}

function run(over: Data = {}) {
  return MATCH_HOST_ACTIONS.generateSchedule(deps, ADMIN, GATE, {
    action: 'generateSchedule', cid: CID, dvId: DV_A, legs: 1, matchMinutes: 30, bufferMinutes: 0, seed: 7,
    days: [{ date: '2027-01-09', start: '09:00', end: '18:00' }], venueIdx: [0], ...over
  });
}
const hm = (ms: number) => new Date(ms + 8 * 3600_000).toISOString().slice(11, 16);
type Row = { at: number; vi: number };
const kickoffs = (r: unknown) => ((r as { rows: Row[] }).rows).map(x => `${hm(x.at)}@${x.vi}`);
const saved = (dvId: string) => db.list(`competitions/${CID}/matches`).filter(m => m.divisionId === dvId)
  .map(m => ({ start: (m.kickoffAt as Timestamp).toMillis(), vi: m.venueIdx as number }));

beforeEach(() => {
  db = new FakeDb(() => NOW);
  meter = new ReadMeter();
  deps = { db, mainDb: db, now: () => new Date(NOW), meter } as unknown as CpDeps;
  db.seed(`competitions/${CID}`, {
    status: 'published', visibility: 'public', hidden: false, hostType: 'personal', endedAt: null, rostersLockedAt: null,
    firstMatchAt: ts('2027-01-08T00:00'), lastMatchAt: ts('2027-01-10T00:00'), venues: [{ name: 'A 場' }, { name: 'B 場' }]
  });
  db.seed(`competitions/${CID}/divisions/${DV_A}`, division(3));
});

describe('自動排程避開其他組別已占的場地', () => {
  it('兩組比賽長度不同：依對方的比賽＋緩衝避開；試算與正式產生相同', async () => {
    db.seed(`competitions/${CID}/divisions/${DV_B}`, division(2, { matchMinutes: 50, bufferMinutes: 10 }));
    seedMatch(1, DV_B, '2027-01-09T09:00', 0);   // 占 09:00～10:00
    seedMatch(2, DV_B, '2027-01-09T10:30', 0);   // 占 10:30～11:30
    const preview = await run({ dryRun: true });
    expect(kickoffs(preview)).toEqual(['10:00@0', '11:30@0', '12:00@0']);
    await run();
    expect(saved(DV_A).map(m => hm(m.start)).sort()).toEqual(['10:00', '11:30', '12:00']);
  });

  it('只擋同一個場地；別組已取消、未定時間、未定場地的場次不占', async () => {
    db.seed(`competitions/${CID}/divisions/${DV_B}`, division(4, { matchMinutes: 60, bufferMinutes: 0 }));
    seedMatch(1, DV_B, '2027-01-09T09:00', 1);
    seedMatch(2, DV_B, '2027-01-09T09:00', 0, { status: 'cancelled' });
    seedMatch(3, DV_B, '2027-01-09T09:00', null);
    seedMatch(4, DV_B, '2027-01-09T09:00', 0, { status: 'postponed', kickoffAt: null });
    expect(kickoffs(await run({ dryRun: true }))).toEqual(['09:00@0', '09:30@0', '10:00@0']);
    expect(kickoffs(await run({ dryRun: true, venueIdx: [1] }))).toEqual(['10:00@1', '10:30@1', '11:00@1']);
  });

  it('前一天跨夜到當天清晨的場次也算占用', async () => {
    db.seed(`competitions/${CID}/divisions/${DV_B}`, division(2, { matchMinutes: 90, bufferMinutes: 0 }));
    seedMatch(1, DV_B, '2027-01-09T04:30', 0);   // 屬 1/8 比賽日，占到 06:00
    const r = await run({ dryRun: true, days: [{ date: '2027-01-09', start: '05:00', end: '12:00' }] });
    expect(kickoffs(r)).toEqual(['06:00@0', '06:30@0', '07:00@0']);
  });

  it('同組重排不被自己的舊賽程擋住', async () => {
    db.seed(`competitions/${CID}/divisions/${DV_B}`, division(2, { matchMinutes: 30, bufferMinutes: 0 }));
    seedMatch(9, DV_B, '2027-01-09T09:00', 0);
    await run();
    const first = saved(DV_A);
    expect(first.map(m => hm(m.start)).sort()).toEqual(['09:30', '10:00', '10:30']);
    await run();
    expect(saved(DV_A)).toHaveLength(3);
    expect(saved(DV_A).map(m => hm(m.start)).sort()).toEqual(['09:30', '10:00', '10:30']);
  });

  it('沒有其他已排賽程的組：結果與不帶占用時相同，也不多查場次', async () => {
    const plain = planRoundRobin({
      dvId: DV_A, teams: slotTeams(3), legs: 1, matchMinutes: 30, bufferMinutes: 0, minRestMinutes: 0,
      days: [{ date: '2027-01-09', start: '09:00', end: '18:00' }], venues: [{ venueIdx: 0, name: 'A 場' }], playersOnField: 5, seed: 7
    }).matches.map(m => `${hm(m.kickoffMs!)}@${m.venueIdx}`);
    expect(kickoffs(await run({ dryRun: true }))).toEqual(plain);
    const alone = meter.reads;
    expect(alone).toBe(4); // 賽事、組別、本組場次查詢（空的計 1）、全部組別 1
    db.seed(`competitions/${CID}/divisions/${DV_B}`, division(4));
    meter.reads = 0;
    expect(kickoffs(await run({ dryRun: true }))).toEqual(plain);
    expect(meter.reads).toBe(alone + 1);
  });

  it('被別組占滿排不下：試算回未排入場數，正式產生沿用 SCHEDULE_UNPLACED 且不寫入', async () => {
    db.seed(`competitions/${CID}/divisions/${DV_B}`, division(2, { matchMinutes: 60, bufferMinutes: 0 }));
    seedMatch(1, DV_B, '2027-01-09T09:00', 0);
    const days = [{ date: '2027-01-09', start: '09:00', end: '11:00' }];
    await expect(run({ dryRun: true, days })).resolves.toMatchObject({ matchCount: 3, unplacedCount: 1 });
    await expect(run({ days })).rejects.toMatchObject({ reason: 'SCHEDULE_UNPLACED', params: { count: 1 } });
    expect(db.writes).toEqual([]);
  });

  it('自己的緩衝也不能壓到別組的下一場；多天各自避開', async () => {
    db.seed(`competitions/${CID}/divisions/${DV_B}`, division(2, { matchMinutes: 30, bufferMinutes: 0 }));
    seedMatch(1, DV_B, '2027-01-09T09:35', 0);   // 占 09:35～10:05；本組 30＋10 分，09:00 開賽會壓到
    seedMatch(2, DV_B, '2027-01-10T09:00', 0);
    const r = await run({
      dryRun: true, bufferMinutes: 10,
      days: [{ date: '2027-01-09', start: '09:00', end: '11:20' }, { date: '2027-01-10', start: '09:00', end: '12:00' }]
    });
    expect((r as { rows: Row[] }).rows.map(x => new Date(x.at + 8 * 3600_000).toISOString().slice(8, 16)))
      .toEqual(['09T10:05', '09T10:45', '10T09:30']);
  });
});

describe('planRoundRobin 的 occupied', () => {
  const base = (over: Partial<PlanInput> = {}): PlanInput => ({
    dvId: 'dv', teams: slotTeams(4), legs: 1, matchMinutes: 20, bufferMinutes: 5, minRestMinutes: 0,
    days: [{ date: '2027-01-09', start: '09:00', end: '18:00' }],
    venues: [{ venueIdx: 2, name: 'C' }, { venueIdx: 5, name: 'F' }], playersOnField: 5, seed: 3, ...over
  });

  it('不給、空陣列、占用其他場地：結果逐位元相同', () => {
    const plain = planRoundRobin(base());
    expect(planRoundRobin(base({ occupied: [] }))).toEqual(plain);
    expect(planRoundRobin(base({ occupied: [{ venueIdx: 0, startMs: at('2027-01-09T09:00'), endMs: at('2027-01-09T18:00') }] }))).toEqual(plain);
  });

  it('場地用 venueIdx 對應，不是清單順序；沒有任何場次和占用重疊', () => {
    const occ = [{ venueIdx: 5, startMs: at('2027-01-09T09:00'), endMs: at('2027-01-09T10:00') }];
    const r = planRoundRobin(base({ occupied: occ }));
    expect(r.unplacedCount).toBe(0);
    for (const m of r.matches) {
      if (m.venueIdx === 5) expect(m.kickoffMs!).toBeGreaterThanOrEqual(occ[0]!.endMs);
    }
    expect(r.matches.some(m => m.venueIdx === 2 && m.kickoffMs! < at('2027-01-09T09:00') + 25 * MIN)).toBe(true);
  });
});
