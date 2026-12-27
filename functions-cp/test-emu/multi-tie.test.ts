/**
 * 同組兩群各自同分（模擬器）：每條會重算或改寫積分榜的路徑都要留住兩筆裁定。
 * 取代 f3-tie「另一群裁定仍生效時不能覆蓋（TIE_DECISION_EXISTS）」：現在兩群可以同時有裁定。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { adminDb } from '../test-rules/_harness.js';
import { actorHash } from '../src/cp/context.js';
import { type Handler } from '../src/cp/callable.js';
import { handleCpHost } from '../src/cp/host.js';
import { recomputeDivisionStandings } from '../src/cp/match-trigger.js';
import { requestMyDataRemoval } from '../src/cp/removal-actions.js';
import { RULE_TEMPLATES } from '../src/engine/index.js';
import { ADMIN, DAY, TESTER, TESTER2, call, fails, makeDeps, ok, resetAll } from './_cp.js';
import { generate, record, setupComp, type Comp } from './_step3.js';

const removal: Handler = async (d, c, i) => requestMyDataRemoval(d, c, i as Record<string, unknown>);

let c: Comp;
let top: string[];
let bottom: string[];

const ref = () => adminDb().doc(`competitions/${c.cid}/standings/${c.dvId}__group__A`);
const doc = async () => (await ref().get()).data()!;
const orders = async () => {
  const d = await doc();
  return [d.manualOverride, ...(d.moreOverrides ?? [])].filter(o => o.enabled).map(o => o.order);
};
const teamOrder = async () => (await doc()).rows.map((r: { teamId: string }) => r.teamId);

async function resolve(who: typeof TESTER, order: string[], method = 'host') {
  return call(handleCpHost, who, {
    action: 'resolveTie', cid: c.cid, dvId: c.dvId, order, method, reason: '裁定', expectedVersion: (await doc()).version
  }, makeDeps(2 * DAY));
}
async function clear(extra: Record<string, unknown> = {}) {
  return call(handleCpHost, TESTER, {
    action: 'clearTieDecision', cid: c.cid, dvId: c.dvId, reason: '撤銷', expectedVersion: (await doc()).version, ...extra
  }, makeDeps(2 * DAY));
}

describe('同組兩群各自同分', () => {
  beforeEach(async () => {
    await resetAll();
    c = await setupComp(['甲', '乙', '丙', '丁'], { host: TESTER });
    await generate(c, TESTER);
    await adminDb().doc(`competitions/${c.cid}/staff/tester2`).set({ roles: ['coHost'], matchIds: [] });
    await record(c, '甲', '乙', 1, 1);
    await record(c, '丙', '丁', 1, 1);
    await record(c, '甲', '丙', 1, 0);
    await record(c, '甲', '丁', 1, 0);
    await record(c, '乙', '丙', 1, 0);
    await record(c, '乙', '丁', 1, 0);
    // 都跟隊號順序相反，才看得出是裁定的結果
    const byId = (a: string, b: string) => b.localeCompare(a);
    top = [c.enIdOf['甲'], c.enIdOf['乙']].sort(byId);
    bottom = [c.enIdOf['丙'], c.enIdOf['丁']].sort(byId);
    await ok(resolve(TESTER, top));
    await ok(resolve(TESTER2, bottom, 'drawLots'));
  });

  it('裁定：第二群不必先撤銷第一群，兩群名次都套上；同一群可改判', async () => {
    const d = await doc();
    expect(await teamOrder()).toEqual([...top, ...bottom]);
    expect(d.hasUnresolvedTie).toBe(false);
    expect(d.manualOverride).toMatchObject({ order: bottom, method: 'drawLots' });
    expect(d.moreOverrides).toHaveLength(1);
    expect(d.moreOverrides[0]).toMatchObject({ order: top, method: 'host', by: null });
    await ok(resolve(TESTER, [...top].reverse()));
    expect(await teamOrder()).toEqual([...[...top].reverse(), ...bottom]);
    expect(await orders()).toHaveLength(2);
  });

  it('撤銷：指定哪一群就只撤那一群；沒指定撤最近一次；都撤完回 TIE_NO_DECISION', async () => {
    await fails(clear({ teamIds: [top[0], bottom[0]] }), 'TIE_NO_DECISION');
    await ok(clear({ teamIds: [...top].reverse() }));
    expect(await orders()).toEqual([bottom]);
    expect(await teamOrder()).toEqual([...[...top].reverse(), ...bottom]);
    await ok(resolve(TESTER, top));
    await ok(clear());
    expect(await orders()).toEqual([bottom]);
    await ok(clear());
    expect(await orders()).toEqual([]);
    await fails(clear(), 'TIE_NO_DECISION');
  });

  it('查詢：各群拿到自己的裁定', async () => {
    const ask = (teamIds: string[]) => ok<{ decision: { method: string; active: boolean } }>(call(handleCpHost, TESTER, {
      action: 'explainTie', cid: c.cid, dvId: c.dvId, teamIds
    }, makeDeps(2 * DAY)));
    expect((await ask(top)).decision).toMatchObject({ method: 'host', active: true });
    expect((await ask(bottom)).decision).toMatchObject({ method: 'drawLots', active: true });
  });

  it('場次寫入後的重算：兩筆都還在', async () => {
    const before = (await doc()).version;
    await recomputeDivisionStandings(makeDeps(2 * DAY), c.cid, c.dvId);
    expect((await doc()).version).toBeGreaterThan(before);
    expect(await orders()).toEqual([bottom, top]);
    expect(await teamOrder()).toEqual([...top, ...bottom]);
  });

  it('改計分規則重算：兩筆都還在', async () => {
    const rules = structuredClone(RULE_TEMPLATES.five);
    rules.playersOnField = 5;
    rules.time = { periods: 1, halfMinutes: 20, halftime: { enabled: false, minutes: 0 }, note: null };
    rules.timeout = { enabled: false, per: 'half', count: 1, seconds: 60, stopsClock: true, extraTimeCount: 0, note: null };
    rules.points.win = 4;
    const r = await ok<{ recomputed: boolean }>(call(handleCpHost, ADMIN, {
      action: 'setDivisionRules', cid: c.cid, dvId: c.dvId, rules, reason: '勝分調整'
    }));
    expect(r.recomputed).toBe(true);
    expect(await orders()).toEqual([bottom, top]);
    expect(await teamOrder()).toEqual([...top, ...bottom]);
  });

  it('刪帳號：先裁定的人刪除後，文件裡沒有他的代號；之後遞補回來也沒有', async () => {
    const hash = actorHash(c.cid, TESTER.uid);
    await ok(call(removal, TESTER, { confirm: 'REMOVE' }));
    expect(JSON.stringify(await doc())).not.toContain(hash);
    expect(await orders()).toEqual([bottom, top]);
    await ok(call(handleCpHost, ADMIN, {
      action: 'clearTieDecision', cid: c.cid, dvId: c.dvId, teamIds: bottom, reason: '撤銷', expectedVersion: (await doc()).version
    }, makeDeps(2 * DAY)));
    const d = await doc();
    expect(d.manualOverride).toMatchObject({ order: top, by: null });
    expect(JSON.stringify(d)).not.toContain(hash);
  });
});
