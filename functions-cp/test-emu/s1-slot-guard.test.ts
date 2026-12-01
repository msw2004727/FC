/**
 * 籤位模型 S1（設計書 §2.6、§2.7、§1.3）：待定場次（有籤位、沒有隊伍）的後端守門。
 * S1 還不會真的產生待定場次，所以用 adminDb 把 1L 產生的場次改寫成籤位模型的形狀（§1.2）。
 */
import { FieldValue } from 'firebase-admin/firestore';
import { beforeEach, describe, expect, it } from 'vitest';
import { adminDb } from '../test-rules/_harness.js';
import { handleCpHost } from '../src/cp/host.js';
import { handleMatchWritten } from '../src/cp/match-trigger.js';
import { ADMIN, DAY, call, fails, resetAll, setBannedWords } from './_cp.js';
import { act, generate, later, matchesOf, setupComp, taipeiYmd, type Comp, type MatchDoc } from './_step3.js';

const TEAMS4 = ['甲', '乙', '丙', '丁'];

/** 籤位：照 enIdOf 的順序，甲＝1、乙＝2… */
function slotOf(c: Comp, enId: string): number {
  return Object.values(c.enIdOf).indexOf(enId) + 1;
}

/** pending=true：清掉隊伍（未補位）；false：保留隊伍、只加籤位（已補位）。 */
async function toSlotMode(c: Comp, pending: boolean): Promise<MatchDoc[]> {
  const ms = await matchesOf(c);
  const b = adminDb().batch();
  for (const m of ms) {
    const sa = slotOf(c, m.home.teamId);
    const sb = slotOf(c, m.away.teamId);
    const side = (s: MatchDoc['home'], slot: number) => (pending ? { teamId: null, name: null, logo: null, slot } : { ...s, slot });
    b.update(adminDb().doc(`competitions/${c.cid}/matches/${m.id}`), {
      slots: [sa, sb], home: side(m.home, sa), away: side(m.away, sb),
      teamIds: pending ? [] : [m.home.teamId, m.away.teamId]
    });
  }
  await b.commit();
  return matchesOf(c);
}

async function matchData(c: Comp, mtId: string) {
  return (await adminDb().doc(`competitions/${c.cid}/matches/${mtId}`).get()).data()!;
}

const slotsOfDoc = (m: MatchDoc) => m.slots as number[];

describe('籤位模型 S1：待定場次後端守門', () => {
  let c: Comp;
  beforeEach(async () => {
    await resetAll();
    await setBannedWords();
    c = await setupComp(TEAMS4);
    await generate(c);
  });

  it('記結果、棄權、確認、取消：待定場次一律 TEAMS_PENDING，場次不動', async () => {
    const ms = await toSlotMode(c, true);
    const m = ms[0]!;
    const before = await matchData(c, m.id);
    await fails(call(handleCpHost, ADMIN, { action: 'recordResult', cid: c.cid, mtId: m.id, expectedRev: m.rev, score: { home: 1, away: 0 }, confirm: true }, later()), 'TEAMS_PENDING');
    await fails(call(handleCpHost, ADMIN, { action: 'setWalkover', cid: c.cid, mtId: m.id, expectedRev: m.rev, forfeitSide: 'home', reason: '未到' }, later()), 'TEAMS_PENDING');
    await fails(call(handleCpHost, ADMIN, { action: 'cancelMatch', cid: c.cid, mtId: m.id, expectedRev: m.rev, reason: '下雨' }, later()), 'TEAMS_PENDING');
    // confirmMatchResult 只收 finished：硬改成 finished 證明守門在狀態檢查之前
    await adminDb().doc(`competitions/${c.cid}/matches/${m.id}`).update({ status: 'finished' });
    await fails(call(handleCpHost, ADMIN, { action: 'confirmMatchResult', cid: c.cid, mtId: m.id, expectedRev: m.rev }, later()), 'TEAMS_PENDING');
    const after = await matchData(c, m.id);
    expect(after.rev).toBe(before.rev);
    expect(after.score).toEqual(before.score);
    expect(after.result ?? null).toBeNull();
  });

  it('已補位（有籤位也有隊伍）：照常記結果', async () => {
    const ms = await toSlotMode(c, false);
    const m = ms[0]!;
    const r = await act<{ status: string }>(c, ADMIN, { action: 'recordResult', mtId: m.id, expectedRev: m.rev, score: { home: 2, away: 1 }, confirm: true });
    expect(r.status).toBe('confirmed');
  });

  it('改期：待定場次用籤位當撞場鍵，同籤位同時段被擋（SCHEDULE_CONFLICT team）', async () => {
    const ms = await toSlotMode(c, true);
    const a = ms[0]!;
    const shared = slotsOfDoc(a);
    const b = ms.find(x => x.id !== a.id && slotsOfDoc(x).some(s => shared.includes(s)))!;
    const bk = (b.kickoffAt as { toMillis(): number }).toMillis();
    const venueIdx = b.venueIdx === 0 ? 1 : 0;
    const p = call(handleCpHost, ADMIN, { action: 'rescheduleMatch', cid: c.cid, mtId: a.id, expectedRev: a.rev, kickoffAt: bk, venueIdx }, later());
    await fails(p, 'SCHEDULE_CONFLICT');
    const out = await call(handleCpHost, ADMIN, { action: 'rescheduleMatch', cid: c.cid, mtId: a.id, expectedRev: a.rev, kickoffAt: bk, venueIdx }, later());
    // 同輪兩場同一時刻：a 的兩個籤位可能各撞一場，回字典序最小的 mtId（id 隨機），所以只斷言在撞到的那幾場裡
    const hitIds = ms.filter(x => x.id !== a.id && (x.kickoffAt as { toMillis(): number }).toMillis() === bk && slotsOfDoc(x).some(s => shared.includes(s))).map(x => x.id);
    expect(out.ok ? null : out.error.params).toMatchObject({ type: 'team' });
    expect(hitIds).toContain(out.ok ? '' : out.error.params?.mtId);
    // 改期不擋待定場次：原時段原場地重存可以成功，系統公告寫「待定」不寫主隊客隊
    await act(c, ADMIN, { action: 'rescheduleMatch', mtId: a.id, expectedRev: a.rev, kickoffAt: (a.kickoffAt as { toMillis(): number }).toMillis(), venueIdx: a.venueIdx });
    const comp = (await adminDb().doc(`competitions/${c.cid}`).get()).data()!;
    const texts = ((comp.notices ?? []) as Array<{ text: string }>).map(n => n.text);
    expect(texts.some(t => t.includes('待定'))).toBe(true);
    expect(texts.some(t => t.includes('主隊') || t.includes('客隊'))).toBe(false);
  });

  it('換場：待定場次換到同籤位的時段被擋（SCHEDULE_CONFLICT team）', async () => {
    const ms = await toSlotMode(c, true);
    const k = (m: MatchDoc) => (m.kickoffAt as { toMillis(): number }).toMillis();
    let pick: { a: MatchDoc; x: MatchDoc } | null = null;
    for (const a of ms) {
      for (const x of ms) {
        if (x.id === a.id || k(x) === k(a)) continue;
        const partner = ms.find(y => y.id !== x.id && y.id !== a.id && k(y) === k(x));
        if (partner && slotsOfDoc(partner).some(s => slotsOfDoc(a).includes(s))) { pick = { a, x }; break; }
      }
      if (pick) break;
    }
    expect(pick).not.toBeNull();
    const { a, x } = pick!;
    const out = await call(handleCpHost, ADMIN, { action: 'swapMatches', cid: c.cid, mtIdA: a.id, mtIdB: x.id, expectedRevA: a.rev, expectedRevB: x.rev, reason: '調整' });
    expect(out.ok).toBe(false);
    expect(out.ok ? null : out.error.reason).toBe('SCHEDULE_CONFLICT');
    expect(out.ok ? null : out.error.params).toMatchObject({ type: 'team' });
  });

  it('整天平移：待定場次平移到同籤位已占的時段被擋（SCHEDULE_CONFLICT team）', async () => {
    const ms = await toSlotMode(c, true);
    const k = (m: MatchDoc) => (m.kickoffAt as { toMillis(): number }).toMillis();
    const y = ms[0]!;
    const a = ms.find(m => m.id !== y.id && k(m) !== k(y) && slotsOfDoc(m).some(s => slotsOfDoc(y).includes(s)))!;
    // a 先直接放到隔天、y 平移後的同一時刻（不同場地，排除場地撞期）
    await adminDb().doc(`competitions/${c.cid}/matches/${a.id}`).update({
      kickoffAt: new Date(k(y) + DAY), venueIdx: y.venueIdx === 0 ? 1 : 0
    });
    const out = await call(handleCpHost, ADMIN, { action: 'shiftMatchDay', cid: c.cid, fromDate: taipeiYmd(k(y)), toDate: taipeiYmd(k(y) + DAY), reason: '順延' });
    expect(out.ok).toBe(false);
    expect(out.ok ? null : out.error.reason).toBe('SCHEDULE_CONFLICT');
    expect(out.ok ? null : out.error.params).toMatchObject({ type: 'team' });
  });

  it('摘要：待定場次留在摘要裡，id 空字串並帶籤位 sl；舊場次不帶 sl', async () => {
    const legacy = (await matchesOf(c))[0]!;
    // 籤位模型 S2 起產生的場次都帶籤位：先改回 S2 前的舊形狀（沒有 slots／side.slot）再驗「舊場次不帶 sl」
    const genDoc = await matchData(c, legacy.id);
    await adminDb().doc(`competitions/${c.cid}/matches/${legacy.id}`).update({
      slots: FieldValue.delete(), 'home.slot': FieldValue.delete(), 'away.slot': FieldValue.delete()
    });
    await handleMatchWritten(later(), c.cid, legacy.id, genDoc, await matchData(c, legacy.id));
    const shardsBefore = await adminDb().collection(`competitions/${c.cid}/summary`).get();
    const legacyEntry = shardsBefore.docs.map(d => (d.get('m') as Record<string, Record<string, unknown>>)[legacy.id]).find(Boolean)!;
    expect(legacyEntry.h).not.toHaveProperty('sl');
    const beforeDoc = await matchData(c, legacy.id);
    await toSlotMode(c, true);
    const afterDoc = await matchData(c, legacy.id);
    await handleMatchWritten(later(), c.cid, legacy.id, beforeDoc, afterDoc);
    const shards = await adminDb().collection(`competitions/${c.cid}/summary`).get();
    const entry = shards.docs.map(d => (d.get('m') as Record<string, Record<string, unknown>>)[legacy.id]).find(Boolean)!;
    expect(entry.h).toMatchObject({ id: '', n: '', sl: (afterDoc.slots as number[])[0] });
    expect(entry.a).toMatchObject({ id: '', n: '', sl: (afterDoc.slots as number[])[1] });
  });
});
