/**
 * 第 1 批：三種設定（聯賽、盃賽、友誼賽）各跑一條完整流程。
 * 建立 → 發布 → 報名 → 核准 → 鎖定抽籤 → 產生賽程 → 指派 → 記分（含點球）→ 確認 → 積分 → 結束。
 *
 * 現況斷言（顧問 §3.1513 第 1 點）：
 * - 三種分類目前走同一條排程路徑（單組循環）。最後一段斷言三者賽程結構相同；
 *   之後做出淘汰賽時這條會紅燈，提醒補測，不要直接改成通過。
 * - 點球照現況：確認後勝負只看正規比分，點球贏的一方在積分榜仍記和局。不為劇本好看而繞過。
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { assertFails, closeClients } from '../test-rules/_harness.js';
import { handleCpHost } from '../src/cp/host.js';
import { handleCpEntry } from '../src/cp/entry.js';
import {
  CLUBS, DAY, R, World, approve, createAndPublish, fillRoster, generate, inviteStaff, registerTeam, resetWorld, scheduleInput,
  type Category, type MatchDoc
} from './_world.js';
import { ScorerPad } from './_scoring.js';
import { expectInvariants, type InvCtx } from './_invariants.js';

/** 三個劇本共用同一個 T0：比賽日、排程窗相同，賽程結構才可比 */
const T0 = Date.now();
const structures: Partial<Record<Category, string[]>> = {};

function structureOf(ms: MatchDoc[], firstMatchAt: number): string[] {
  return ms.map(m => [
    `no${m.matchNo}`, `r${m.round}`, m.stageId, m.groupId, `s${m.home.slot}-s${m.away.slot}`,
    `t+${(m.kickoffAt!.toMillis() - firstMatchAt) / 60000}m`, `v${m.venueIdx}`
  ].join(' '));
}

afterEach(async () => { await closeClients(); });

for (const category of ['league', 'cup', 'friendly'] as const) {
  describe(`完整流程：${category}`, () => {
    const w = new World(T0);
    const ctx = (): InvCtx => ({
      windows: scheduleInput(w).days as InvCtx['windows'], matchMinutes: 30, bufferMinutes: 10
    });

    beforeAll(async () => { await resetWorld(6); });

    it('1. 建立與發布：訪客不能建、路人不能發布；主辦建草稿、加協辦、發布', async () => {
      await w.fails(handleCpHost, null, { action: 'create', name: 'x' }, w.t.reg, 'SIGN_IN_REQUIRED');
      await createAndPublish(w, { category, maxTeams: 4 });
      const comp = await w.comp();
      expect(comp.category).toBe(category);
      await w.fails(handleCpHost, R.stranger, { action: 'publish', cid: w.cid }, w.t.reg);
      expect((await w.comp()).status).toBe('published');
    });

    it('2. 報名：5 隊報名；隊長不能報別隊；訪客不能報名；未核准不能確認名單', async () => {
      await w.fails(handleCpEntry, null, { action: 'registerEntry', cid: w.cid, dvId: w.dvId, teamId: 'club_0' }, w.t.reg, 'SIGN_IN_REQUIRED');
      await w.fails(handleCpEntry, R.cap(1), { action: 'registerEntry', cid: w.cid, dvId: w.dvId, teamId: 'club_0' }, w.t.reg);
      for (let i = 0; i < 5; i++) await registerTeam(w, i);
      await w.fails(handleCpEntry, R.cap(0), { action: 'confirmRoster', cid: w.cid, enId: w.enIdOf[CLUBS[0]] }, w.t.reg, 'ENTRY_NOT_APPROVED');
      expect((await w.entries()).filter(e => e.status === 'pending')).toHaveLength(5);
      await expectInvariants(w, ctx());
    });

    it('3. 核准：主辦核准 3 隊、協辦核准 1 隊、拒絕第 5 隊；名額滿後不能再核准', async () => {
      for (let i = 0; i < 3; i++) await approve(w, i);
      await approve(w, 3, R.co);
      await w.fails(handleCpEntry, R.host, { action: 'reviewEntry', cid: w.cid, enId: w.enIdOf[CLUBS[4]], decision: 'approve' }, w.t.reg, 'DIVISION_APPROVED_FULL');
      await w.fails(handleCpEntry, R.cap(4), { action: 'reviewEntry', cid: w.cid, enId: w.enIdOf[CLUBS[4]], decision: 'reject', reason: '自己拒絕' }, w.t.reg, 'NOT_HOST');
      await w.entry(R.host, { action: 'reviewEntry', enId: w.enIdOf[CLUBS[4]], decision: 'reject', reason: '名額已滿' }, w.t.reg);
      const dv = await w.division();
      expect(dv.approvedCount).toBe(4);
      // 核准後各隊登錄名單（隊長本人＋代填 1 人）並確認
      for (let i = 0; i < 4; i++) await fillRoster(w, i);
      await expectInvariants(w, ctx());
    });

    it('4. 鎖定名單（截止後）：路人不能鎖；主辦鎖定後隊長不能再改名單', async () => {
      await w.fails(handleCpEntry, R.stranger, { action: 'lockRosters', cid: w.cid }, w.t.preMatch);
      await w.entry(R.host, { action: 'lockRosters' }, w.t.preMatch);
      expect((await w.comp()).rostersLockedAt).toBeTruthy();
      await w.fails(handleCpEntry, R.cap(0), {
        action: 'addRosterByRep', cid: w.cid, enId: w.enIdOf[CLUBS[0]], number: 9, realName: '晚到', privacyAck: true
      }, w.t.preMatch, 'ROSTERS_LOCKED');
    });

    it('5. 抽籤產生賽程：先預覽再正式；4 隊單循環 6 場、全部排入；不變量全過', async () => {
      const { preview } = await generate(w);
      expect(preview.matchCount).toBe(6);
      const ms = await w.matches();
      expect(ms).toHaveLength(6);
      expect(ms.every(m => m.status === 'scheduled' && m.home.teamId && m.away.teamId)).toBe(true);
      // 現況：只有單組循環，stageId=group、groupId=A
      expect(new Set(ms.map(m => `${m.stageId}/${m.groupId}`))).toEqual(new Set(['group/A']));
      structures[category] = structureOf(ms, w.t.firstMatchAt);
      await expectInvariants(w, ctx());
    });

    it('6. 指派：記分員接第 1 場、裁判接第 2 場（邀請碼加入）；路人不能指派', async () => {
      const ms = await w.matches();
      await w.fails(handleCpHost, R.stranger, { action: 'createInvite', cid: w.cid, roles: ['scorer'], matchIds: [ms[0].id] }, w.t.preMatch);
      await inviteStaff(w, R.scorer, 'scorer', [ms[0].id]);
      await inviteStaff(w, R.referee, 'referee', [ms[1].id]);
    });

    it('7. 記分（含點球）：記分員記 1:1、點球 4:3、終場；主辦確認後積分照現況記和局', async () => {
      const m = (await w.matches())[0];
      const before = m as Record<string, unknown>;
      const pad = new ScorerPad(w, R.scorer, m.id);
      await pad.takeover();
      const hp = w.playersOf[String(m.home.teamId)];
      const ap = w.playersOf[String(m.away.teamId)];
      await pad.kickoff();
      await pad.goal('home', hp[0]);
      await pad.card('away', ap[1], 'yellow');
      await pad.halftime();
      await pad.resume();
      await pad.goal('away', ap[0]);
      await pad.pkStart();
      // 主隊 5 踢進 4、客隊 5 踢進 3
      for (let k = 0; k < 5; k++) {
        await pad.pk('home', k !== 2, hp[k % 2]);
        await pad.pk('away', k < 3, ap[k % 2]);
      }
      await pad.fulltime();
      await w.trigger(m.id, before, w.t.matchDay);
      const fin = await w.match(m.id);
      expect(fin.status).toBe('finished');
      expect(fin.score).toEqual({ home: 1, away: 1 });
      expect(fin.penaltyScore).toEqual({ home: 4, away: 3 });
      // 記分員不能確認比分（只有主辦方）
      await w.fails(handleCpHost, R.scorer, { action: 'confirmMatchResult', cid: w.cid, mtId: m.id, expectedRev: fin.rev }, w.t.matchDay);
      await w.matchAct(R.host, { action: 'confirmMatchResult', mtId: m.id, expectedRev: fin.rev }, w.t.matchDay);
      const done = await w.match(m.id);
      expect(done.status).toBe('confirmed');
      expect(done.penaltyScore).toEqual({ home: 4, away: 3 });
      // 現況：勝負只看正規比分（1:1）→ 和局，各得 1 分；點球勝方沒有多拿分
      expect(done.result).toMatchObject({ homePoints: 1, awayPoints: 1 });
      const st = await w.standing();
      const row = (enId: unknown) => st!.rows.find(r => r.teamId === enId)!;
      expect(row(m.home.teamId)).toMatchObject({ played: 1, draw: 1, win: 0, points: 1 });
      expect(row(m.away.teamId)).toMatchObject({ played: 1, draw: 1, loss: 0, points: 1 });
      await expectInvariants(w, ctx());
    });

    it('8. 裁判記第 2 場（2:0、黃牌）；協辦登錄並確認第 3 場；主辦登錄其餘場次', async () => {
      const ms = await w.matches();
      const m2 = ms[1];
      const pad = new ScorerPad(w, R.referee, m2.id, 'ref1');
      await pad.takeover();
      const hp = w.playersOf[String(m2.home.teamId)];
      await pad.kickoff();
      await pad.goal('home', hp[0]);
      await pad.goal('home', hp[1]);
      await pad.card('home', hp[0], 'yellow');
      await pad.fulltime();
      await w.trigger(m2.id, m2 as Record<string, unknown>, w.t.matchDay);
      await w.matchAct(R.host, { action: 'confirmMatchResult', mtId: m2.id, expectedRev: (await w.match(m2.id)).rev }, w.t.matchDay);
      // 記分員只被指派第 1 場：不能接手第 3 場（Rules）
      await assertFails(new ScorerPad(w, R.scorer, ms[2].id, 'scx').takeover());
      // 協辦登錄並確認第 3 場
      const m3 = ms[2];
      await w.matchAct(R.co, { action: 'recordResult', mtId: m3.id, expectedRev: m3.rev, score: { home: 0, away: 3 }, confirm: true }, w.t.matchDay);
      // 主辦：第 4 場先登錄、再確認；第 5 場直接確認
      const m4 = ms[3];
      await w.matchAct(R.host, { action: 'recordResult', mtId: m4.id, expectedRev: m4.rev, score: { home: 2, away: 2 }, confirm: false }, w.t.matchDay);
      await expectInvariants(w, ctx());
      await w.matchAct(R.host, { action: 'confirmMatchResult', mtId: m4.id, expectedRev: m4.rev + 1 }, w.t.matchDay);
      const m5 = ms[4];
      await w.matchAct(R.host, { action: 'recordResult', mtId: m5.id, expectedRev: m5.rev, score: { home: 1, away: 0 }, confirm: true }, w.t.matchDay);
      expect((await w.comp()).endedAt ?? null).toBeNull();
      await expectInvariants(w, ctx());
    });

    it('9. 末場確認 → 自動結束（endedBy=confirm、冠軍）；結束後不能再登錄比分', async () => {
      const m6 = (await w.matches())[5];
      await w.matchAct(R.host, { action: 'recordResult', mtId: m6.id, expectedRev: m6.rev, score: { home: 3, away: 1 }, confirm: true }, w.t.matchDay);
      const comp = await w.comp();
      expect(comp.endedAt).toBeTruthy();
      expect(comp.endedBy).toBe('confirm');
      const st = await w.standing();
      const first = st!.rows.find(r => r.rank === 1)!;
      expect(first.hasUnresolvedTie ?? false).toBe(false);
      expect(comp.champions).toEqual([{ dv: w.dvId, n: w.nameOf[first.teamId] }]);
      expect(st!.rows.reduce((s, r) => s + r.played, 0)).toBe(12);
      await w.fails(handleCpHost, R.host, { action: 'recordResult', cid: w.cid, mtId: m6.id, expectedRev: m6.rev + 1, score: { home: 0, away: 0 }, confirm: true }, w.t.matchDay + DAY);
      await expectInvariants(w, ctx());
    });
  });
}

describe('現況：三種分類賽程結構相同（淘汰賽未接後端）', () => {
  it('聯賽、盃賽、友誼賽的賽程結構逐場相同（做出淘汰賽後這條要紅燈並補測）', () => {
    expect(structures.league).toHaveLength(6);
    expect(structures.cup).toEqual(structures.league);
    expect(structures.friendly).toEqual(structures.league);
  });
});

