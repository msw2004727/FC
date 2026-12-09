/**
 * 第 1 批支線劇本（只寫測試，不修程式）：
 *   A 取消整場賽事、整場延期再恢復
 *   B 中途改時間（單場改期、撞場被擋、延期到待定再排回、已確認不能改）
 *   C 鎖定前換隊（退出補隊）、截止後退隊只能縮小組別上限
 *   D 整天順延（整天搬到備用日、上午已賽下午順延、撞場被擋、不能往前）
 *   E 取消單場（不計分、仍算已解決，其餘確認後自動結束）
 *   F 棄權（預設 2:0、勝方 3 分）
 * 每個 describe 自己清庫重建，可以單獨跑。
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { adminDb, assertFails, closeClients } from '../test-rules/_harness.js';
import { handleCpHost } from '../src/cp/host.js';
import { handleCpEntry } from '../src/cp/entry.js';
import {
  CLUBS, DAY, R, World, approve, clubId, createAndPublish, fillRoster, generate, inviteStaff, registerTeam, resetWorld,
  setupScheduled, taipeiAt, taipeiYmd
} from './_world.js';
import { ScorerPad } from './_scoring.js';
import { expectInvariants } from './_invariants.js';

afterEach(async () => { await closeClients(); });

const WIN = (w: World) => [{ date: w.t.D1, start: '09:00', end: '18:00' }, { date: w.t.D2, start: '09:00', end: '18:00' }];

describe('A 取消整場賽事', () => {
  const w = new World();
  beforeAll(async () => { await resetWorld(6); await setupScheduled(w); });

  it('整場延期 → 期間不能登錄比分、不能記分 → 恢復發布後照常', async () => {
    await w.host(R.host, { action: 'setStatus', status: 'postponed', reason: '颱風' }, w.t.preMatch);
    const m = (await w.matches())[0];
    await w.fails(handleCpHost, R.host, { action: 'recordResult', cid: w.cid, mtId: m.id, expectedRev: m.rev, score: { home: 1, away: 0 }, confirm: true }, w.t.matchDay, 'STATUS_NOT_EDITABLE');
    await inviteStaff(w, R.scorer, 'scorer', [m.id]);
    await assertFails(new ScorerPad(w, R.scorer, m.id).takeover());
    await w.host(R.host, { action: 'setStatus', status: 'published' }, w.t.preMatch);
    await w.matchAct(R.host, { action: 'recordResult', mtId: m.id, expectedRev: m.rev, score: { home: 1, away: 0 }, confirm: true }, w.t.matchDay);
    await expectInvariants(w, { windows: WIN(w) });
  });

  it('取消整場：之後報名、排程、登錄比分、記分全部被擋，也不能改回發布', async () => {
    await w.host(R.host, { action: 'setStatus', status: 'cancelled', reason: '場地無法使用' }, w.t.matchDay);
    expect((await w.comp()).status).toBe('cancelled');
    const m = (await w.matches())[1];
    await w.fails(handleCpHost, R.host, { action: 'recordResult', cid: w.cid, mtId: m.id, expectedRev: m.rev, score: { home: 0, away: 0 }, confirm: true }, w.t.matchDay);
    await w.fails(handleCpHost, R.host, { action: 'setStatus', cid: w.cid, status: 'published' }, w.t.matchDay, 'STATUS_TRANSITION');
    await w.fails(handleCpEntry, R.cap(5), { action: 'registerEntry', cid: w.cid, dvId: w.dvId, teamId: clubId(5) }, w.t.reg);
    await w.fails(handleCpHost, R.host, { action: 'generateSchedule', cid: w.cid, dvId: w.dvId, legs: 1, matchMinutes: 30, days: [{ date: w.t.D1, start: '09:00', end: '18:00' }] }, w.t.preMatch);
    await assertFails(new ScorerPad(w, R.scorer, (await w.matches())[0].id).takeover());
    // 已確認的那場積分保留（取消不清積分）
    const st = await w.standing();
    expect(st!.rows.reduce((s, r) => s + r.played, 0)).toBe(2);
  });
});

describe('B 中途改時間', () => {
  const w = new World();
  beforeAll(async () => { await resetWorld(4); await setupScheduled(w); });

  it('單場改期到備用日空檔：狀態維持 scheduled、摘要片換日、不變量全過', async () => {
    const m = (await w.matches())[0];
    const before = await w.snapshotMatches();
    const to = taipeiAt(w.t.D3, '10:00');
    await w.matchAct(R.host, { action: 'rescheduleMatch', mtId: m.id, expectedRev: m.rev, kickoffAt: to, venueIdx: 0 }, w.t.preMatch);
    const after = await w.match(m.id);
    expect(after.status).toBe('scheduled');
    expect(after.kickoffAt!.toMillis()).toBe(to);
    expect(before.get(m.id)!.rev).toBe(m.rev);
    await expectInvariants(w, { windows: [...WIN(w), { date: w.t.D3, start: '09:00', end: '18:00' }] });
  });

  it('改到同場地同時段被擋（SCHEDULE_CONFLICT）；協辦也能改期', async () => {
    const ms = await w.matches();
    const a = ms[1], b = ms[2];
    await w.fails(handleCpHost, R.host, {
      action: 'rescheduleMatch', cid: w.cid, mtId: a.id, expectedRev: a.rev, kickoffAt: b.kickoffAt!.toMillis(), venueIdx: b.venueIdx
    }, w.t.preMatch, 'SCHEDULE_CONFLICT');
    await w.matchAct(R.co, { action: 'rescheduleMatch', mtId: a.id, expectedRev: a.rev, kickoffAt: taipeiAt(w.t.D3, '15:00'), venueIdx: 1 }, w.t.preMatch);
    await expectInvariants(w, { windows: [...WIN(w), { date: w.t.D3, start: '09:00', end: '18:00' }] });
  });

  it('改成待定（延期）→ 再排回；過期 rev 被擋', async () => {
    const m = (await w.matches())[3];
    await w.matchAct(R.host, { action: 'rescheduleMatch', mtId: m.id, expectedRev: m.rev, kickoffAt: null }, w.t.preMatch);
    const p = await w.match(m.id);
    expect(p.status).toBe('postponed');
    expect(p.kickoffAt ?? null).toBeNull();
    await w.fails(handleCpHost, R.host, { action: 'rescheduleMatch', cid: w.cid, mtId: m.id, expectedRev: m.rev, kickoffAt: taipeiAt(w.t.D3, '12:00'), venueIdx: 0 }, w.t.preMatch);
    await w.matchAct(R.host, { action: 'rescheduleMatch', mtId: m.id, expectedRev: p.rev, kickoffAt: taipeiAt(w.t.D3, '12:00'), venueIdx: 0 }, w.t.preMatch);
    expect((await w.match(m.id)).status).toBe('scheduled');
    await expectInvariants(w, { windows: [...WIN(w), { date: w.t.D3, start: '09:00', end: '18:00' }] });
  });

  it('已確認的場次不能改期', async () => {
    const m = (await w.matches())[4];
    await w.matchAct(R.host, { action: 'recordResult', mtId: m.id, expectedRev: m.rev, score: { home: 2, away: 1 }, confirm: true }, w.t.matchDay);
    const c = await w.match(m.id);
    await w.fails(handleCpHost, R.host, { action: 'rescheduleMatch', cid: w.cid, mtId: m.id, expectedRev: c.rev, kickoffAt: taipeiAt(w.t.D3, '16:00'), venueIdx: 0 }, w.t.matchDay, 'MATCH_STATE');
  });
});

describe('C 鎖定前換隊', () => {
  const w = new World();
  beforeAll(async () => { await resetWorld(6); });

  it('報名期內：已核准隊退出 → 名額釋出 → 補一隊核准 → 鎖定 → 賽程用補上的隊', async () => {
    await createAndPublish(w, { maxTeams: 4 });
    for (let i = 0; i < 4; i++) { await registerTeam(w, i); await approve(w, i); await fillRoster(w, i); }
    await w.entry(R.cap(3), { action: 'withdrawEntry', enId: w.enIdOf[CLUBS[3]] }, w.t.reg);
    expect((await w.division()).approvedCount).toBe(3);
    await expectInvariants(w);
    await registerTeam(w, 4);
    await approve(w, 4);
    await fillRoster(w, 4);
    await w.entry(R.host, { action: 'lockRosters' }, w.t.preMatch);
    await generate(w);
    const ids = new Set((await w.matches()).flatMap(m => [m.home.teamId, m.away.teamId]));
    expect(ids.has(w.enIdOf[CLUBS[4]])).toBe(true);
    expect(ids.has(w.enIdOf[CLUBS[3]])).toBe(false);
    await expectInvariants(w, { windows: WIN(w) });
  });

  it('截止後已核准隊退出：不能再報名補隊、鎖定卡 SLOTS_UNFILLED；只能把組別上限縮成 3 才鎖得了', async () => {
    const w2 = new World();
    await resetWorld(6);
    await createAndPublish(w2, { maxTeams: 4 });
    for (let i = 0; i < 4; i++) { await registerTeam(w2, i); await approve(w2, i); await fillRoster(w2, i); }
    await w2.entry(R.cap(2), { action: 'withdrawEntry', enId: w2.enIdOf[CLUBS[2]] }, w2.t.preMatch);
    await w2.fails(handleCpEntry, R.cap(4), { action: 'registerEntry', cid: w2.cid, dvId: w2.dvId, teamId: clubId(4) }, w2.t.preMatch);
    await w2.fails(handleCpEntry, R.host, { action: 'lockRosters', cid: w2.cid }, w2.t.preMatch, 'SLOTS_UNFILLED');
    await w2.host(R.host, { action: 'resizeDivision', dvId: w2.dvId, maxTeams: 3 }, w2.t.preMatch);
    await w2.entry(R.host, { action: 'lockRosters' }, w2.t.preMatch);
    await generate(w2);
    expect(await w2.matches()).toHaveLength(3);
    await expectInvariants(w2, { windows: WIN(w2) });
  });
});

describe('D 整天順延', () => {
  const w = new World();
  // 只排 D1、只用 A 場（6 場排成 10:00 起每 40 分鐘一場，中午前 3 場、中午後 3 場）；D2、D3 空著當順延日
  const days = (x: World) => [{ date: x.t.D1, start: '10:00', end: '18:00' }];
  beforeAll(async () => { await resetWorld(4); await setupScheduled(w, { schedule: { days: days(w), venueIdx: [0] } }); });

  it('不能往前或同日順延（FIELD_RANGE）', async () => {
    await w.fails(handleCpHost, R.host, { action: 'shiftMatchDay', cid: w.cid, fromDate: w.t.D2, toDate: w.t.D1, reason: '雨' }, w.t.preMatch, 'FIELD_RANGE');
    await w.fails(handleCpHost, R.host, { action: 'shiftMatchDay', cid: w.cid, fromDate: w.t.D1, toDate: w.t.D1, reason: '雨' }, w.t.preMatch, 'FIELD_RANGE');
  });

  it('比賽日當天中午：上午已賽完的場次留原日，下午未賽的整批順延到 D2（時刻、場地不變）', async () => {
    const noon = taipeiAt(w.t.D1, '12:00') - w.t.T0;
    const ms = await w.matches();
    const morning = ms.filter(m => m.kickoffAt!.toMillis() + 30 * 60_000 <= taipeiAt(w.t.D1, '12:00'));
    expect(morning.length).toBe(3);
    for (const m of morning) {
      await w.matchAct(R.host, { action: 'recordResult', mtId: m.id, expectedRev: m.rev, score: { home: 1, away: 1 }, confirm: true }, noon);
    }
    const before = await w.snapshotMatches();
    const r = await w.host<{ moved: number }>(R.host, { action: 'shiftMatchDay', fromDate: w.t.D1, toDate: w.t.D2, reason: '午後雷雨' }, noon);
    expect(r.moved).toBe(ms.length - morning.length);
    await w.triggerAll(noon, before);
    for (const m of await w.matches()) {
      const old = before.get(m.id) as { kickoffAt: { toMillis(): number }; venueIdx: number };
      if (morning.some(x => x.id === m.id)) {
        expect(taipeiYmd(m.kickoffAt!.toMillis())).toBe(w.t.D1);
      } else {
        expect(m.kickoffAt!.toMillis()).toBe(old.kickoffAt.toMillis() + DAY);
        expect(m.venueIdx).toBe(old.venueIdx);
      }
    }
    await expectInvariants(w, { windows: [{ date: w.t.D1, start: '10:00', end: '18:00' }, { date: w.t.D2, start: '10:00', end: '18:00' }] });
  });

  it('順延目標日已有場次佔用同場地同時段 → SCHEDULE_CONFLICT（D2 已有，再從 D2 搬回 D3 前先把一場改期到 D3 擋住）', async () => {
    const d2 = (await w.matches()).filter(m => taipeiYmd(m.kickoffAt!.toMillis()) === w.t.D2);
    const blocker = d2[0];
    // 把另一場（D2 的最後一場）改期到 D3，時刻、場地與 blocker 在 D3 的對應時段相同
    const other = d2[d2.length - 1];
    await w.matchAct(R.host, { action: 'rescheduleMatch', mtId: other.id, expectedRev: other.rev, kickoffAt: blocker.kickoffAt!.toMillis() + DAY, venueIdx: blocker.venueIdx }, w.t.preMatch);
    await w.fails(handleCpHost, R.host, { action: 'shiftMatchDay', cid: w.cid, fromDate: w.t.D2, toDate: w.t.D3, reason: '再順延' }, w.t.preMatch, 'SCHEDULE_CONFLICT');
  });
});

describe('E 取消單場', () => {
  const w = new World();
  beforeAll(async () => { await resetWorld(4); await setupScheduled(w); });

  it('取消一場：不計入積分、摘要顯示取消；其餘確認完賽事自動結束', async () => {
    const ms = await w.matches();
    const c = ms[2];
    await w.fails(handleCpHost, R.host, { action: 'cancelMatch', cid: w.cid, mtId: c.id, expectedRev: c.rev, reason: '' }, w.t.preMatch);
    await w.matchAct(R.host, { action: 'cancelMatch', mtId: c.id, expectedRev: c.rev, reason: '對方場地衝突' }, w.t.preMatch);
    expect((await w.match(c.id)).status).toBe('cancelled');
    for (const m of ms.filter(x => x.id !== c.id)) {
      await w.matchAct(R.host, { action: 'recordResult', mtId: m.id, expectedRev: m.rev, score: { home: 1, away: 0 }, confirm: true }, w.t.matchDay);
    }
    const st = await w.standing();
    expect(st!.rows.reduce((s, r) => s + r.played, 0)).toBe(10);
    const comp = await w.comp();
    expect(comp.endedBy).toBe('confirm');
    await expectInvariants(w, { windows: WIN(w) });
  });
});

describe('F 棄權', () => {
  const w = new World();
  beforeAll(async () => { await resetWorld(4); await setupScheduled(w); });

  it('主隊棄權：比分 0:2、客隊 3 分、主隊 0 分；摘要標棄權方；不變量全過', async () => {
    const m = (await w.matches())[0];
    await w.fails(handleCpHost, R.stranger, { action: 'setWalkover', cid: w.cid, mtId: m.id, expectedRev: m.rev, forfeitSide: 'home' }, w.t.matchDay);
    await w.matchAct(R.host, { action: 'setWalkover', mtId: m.id, expectedRev: m.rev, forfeitSide: 'home', reason: '人數不足' }, w.t.matchDay);
    const wo = await w.match(m.id);
    expect(wo.status).toBe('walkover');
    expect(wo.score).toEqual({ home: 0, away: 2 });
    expect(wo.result).toMatchObject({ homePoints: 0, awayPoints: 3 });
    const st = await w.standing();
    expect(st!.rows.find(r => r.teamId === m.home.teamId)).toMatchObject({ played: 1, loss: 1, points: 0, goalsAgainst: 2 });
    expect(st!.rows.find(r => r.teamId === m.away.teamId)).toMatchObject({ played: 1, win: 1, points: 3, goalsFor: 2 });
    const shard = (await adminDb().collection(`competitions/${w.cid}/summary`).get()).docs
      .map(d => (d.get('m') ?? {})[m.id]).find(Boolean);
    expect(shard).toMatchObject({ st: 'walkover', wo: 'home' });
    await expectInvariants(w, { windows: WIN(w) });
  });

  it('延期中的場次也能判棄權', async () => {
    const m = (await w.matches())[1];
    await w.matchAct(R.host, { action: 'rescheduleMatch', mtId: m.id, expectedRev: m.rev, kickoffAt: null }, w.t.preMatch);
    const p = await w.match(m.id);
    await w.matchAct(R.host, { action: 'setWalkover', mtId: m.id, expectedRev: p.rev, forfeitSide: 'away', reason: '未到場' }, w.t.matchDay);
    expect((await w.match(m.id)).status).toBe('walkover');
    await expectInvariants(w, { windows: WIN(w) });
  });
});
