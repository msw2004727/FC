/**
 * 場次直播連結（站長 12-09，模擬器）：setMatchLive 寫入、清除、不動 rev、摘要 lv、權限與狀態擋。
 * 觸發器由測試直接呼叫（同 step3.test.ts）。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { adminDb } from '../test-rules/_harness.js';
import { ReadMeter } from '../src/cp/context.js';
import { handleCpHost } from '../src/cp/host.js';
import { ADMIN, TESTER3, call, fails, makeDeps, resetAll } from './_cp.js';
import { LATER, act, generate, matchesOf, setupComp, type Comp } from './_step3.js';

async function entryOf(cid: string, mtId: string): Promise<Record<string, unknown> | undefined> {
  const shards = await adminDb().collection(`competitions/${cid}/summary`).get();
  for (const d of shards.docs) {
    const m = d.get('m') as Record<string, Record<string, unknown>> | undefined;
    if (m?.[mtId]) return m[mtId];
  }
  return undefined;
}

describe('場次直播連結 setMatchLive', () => {
  let c: Comp;
  beforeEach(async () => { await resetAll(); c = await setupComp(['甲', '乙']); await generate(c); });

  it('寫入只存 { p, id }、不動 rev、摘要帶 lv；空陣列清除', async () => {
    const [m] = await matchesOf(c);
    const meter = new ReadMeter();
    const r = await act<{ live: unknown }>(c, ADMIN, {
      action: 'setMatchLive', mtId: m!.id,
      links: ['https://www.youtube.com/live/4t4AQ15yj1M?feature=share', 'https://discord.gg/demo-cup']
    }, makeDeps(LATER, meter));
    const want = [{ p: 'youtube', id: '4t4AQ15yj1M' }, { p: 'discord', id: 'demo-cup' }];
    expect(r.live).toEqual(want);
    expect(meter.reads).toBeLessThanOrEqual(6); // 閘門 ≤2＋賽事 1＋主辦判斷 ≤2＋場次 1
    const doc = (await adminDb().doc(`competitions/${c.cid}/matches/${m!.id}`).get()).data()!;
    expect(doc.live).toEqual(want);
    expect(doc.rev).toBe(m!.rev);
    expect(JSON.stringify(doc)).not.toContain('feature=share');
    expect((await entryOf(c.cid, m!.id))?.lv).toEqual(want);

    await act(c, ADMIN, { action: 'setMatchLive', mtId: m!.id, links: [] });
    const cleared = (await adminDb().doc(`competitions/${c.cid}/matches/${m!.id}`).get()).data()!;
    expect('live' in cleared).toBe(false);
    expect((await entryOf(c.cid, m!.id)) ?? {}).not.toHaveProperty('lv');

    const audits = await adminDb().collection(`competitions/${c.cid}/audits`).get();
    const mine = audits.docs.filter(d => d.get('action') === 'setMatchLive');
    expect(mine.length).toBe(2);
    expect(JSON.stringify(mine.map(d => d.data()))).not.toContain('youtube.com');
  });

  it('不合格網址、同平台重複、多帶鍵都擋', async () => {
    const [m] = await matchesOf(c);
    const base = { action: 'setMatchLive', cid: c.cid, mtId: m!.id };
    await fails(call(handleCpHost, ADMIN, { ...base, links: ['https://example.com/live'] }, makeDeps(LATER)), 'LIVE_LINK_NOT_ALLOWED');
    await fails(call(handleCpHost, ADMIN, { ...base, links: ['javascript:alert(1)'] }, makeDeps(LATER)), 'LIVE_LINK_NOT_ALLOWED');
    await fails(call(handleCpHost, ADMIN, { ...base, links: ['https://youtu.be/aqz-KE-bpKQ', 'https://youtu.be/4t4AQ15yj1M'] }, makeDeps(LATER)), 'LIVE_LINK_DUP');
    await fails(call(handleCpHost, ADMIN, { ...base, links: [], expectedRev: m!.rev }, makeDeps(LATER)), 'UNKNOWN_FIELD');
    const doc = (await adminDb().doc(`competitions/${c.cid}/matches/${m!.id}`).get()).data()!;
    expect('live' in doc).toBe(false);
  });

  it('非主辦 NOT_HOST；已取消場次 MATCH_STATE', async () => {
    const [m] = await matchesOf(c);
    await fails(call(handleCpHost, TESTER3, { action: 'setMatchLive', cid: c.cid, mtId: m!.id, links: ['https://youtu.be/aqz-KE-bpKQ'] }, makeDeps(LATER)), 'NOT_HOST');
    await act(c, ADMIN, { action: 'cancelMatch', mtId: m!.id, expectedRev: m!.rev, reason: '場地淹水' });
    await fails(call(handleCpHost, ADMIN, { action: 'setMatchLive', cid: c.cid, mtId: m!.id, links: ['https://youtu.be/aqz-KE-bpKQ'] }, makeDeps(LATER)), 'MATCH_STATE');
  });
});
