/**
 * 賽事自動結束（CP-AUTO-END／§3.835）模擬器測試。
 * 全部 cid／mtId 為合規 `cp_`／`mt_` 前綴＋20 碼英數；不連真實 Firestore。
 * 觸發器由測試直接呼叫 handleMatchWritten。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logger } from 'firebase-functions/v2';
import { Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '../test-rules/_harness.js';
import { ADMIN, DAY, call, makeDeps, ok, resetAll } from './_cp.js';
import { handleCpHost } from '../src/cp/host.js';
import { handleMatchWritten } from '../src/cp/match-trigger.js';
import { autoEndOne, phase5AutoEnd, emptySkipped } from '../src/cp/auto-end.js';
import { runDaily, type DailyReport } from '../src/cp/daily.js';
import { setupComp, generate, matchesOf, later } from './_step3.js';

const cidOf = (n: number) => `cp_ae${String(n).padStart(18, '0')}`;
const mtOf = (n: number) => `mt_ae${String(n).padStart(18, '0')}`;

function emptyReport(over: Partial<DailyReport> = {}): DailyReport {
  return {
    removalQueued: 0, removalWaiting: 0, removalProcessed: 0, removalError: 0,
    withdrawResumed: 0,
    reportPurged: 0, reportQueueDropped: 0,
    auditBackfillComps: 0, auditBackfillDocs: 0, reportBackfillDocs: 0,
    dryRun: false, autoEndDryRun: false,
    autoEndScanned: 0, autoEndDue: 0, autoEndWould: 0, autoEnded: 0, autoEndRemaining: 0,
    autoEndSkipped: emptySkipped(),
    autoEndCids: [],
    stoppedEarly: [],
    ...over
  };
}

async function seedComp(cid: string, over: Record<string, unknown> = {}) {
  const now = Date.now();
  await adminDb().doc(`competitions/${cid}`).set({
    status: 'published', visibility: 'public', hidden: false, hostType: 'personal',
    hostDisplay: '測試主辦', name: '【測試】自動結束', sport: 'football',
    regOpenAt: Timestamp.fromMillis(now - 40 * DAY),
    regCloseAt: Timestamp.fromMillis(now - 35 * DAY),
    firstMatchAt: Timestamp.fromMillis(now - 30 * DAY),
    lastMatchAt: Timestamp.fromMillis(now - 15 * DAY),
    endedAt: null, endedBy: null, endReason: null, stateVersion: 1,
    rostersLockedAt: null, deletingAt: null,
    ...over
  });
}

async function seedMatch(cid: string, mtId: string, m: { status: string; kickoffAt: number | null }) {
  await adminDb().doc(`competitions/${cid}/matches/${mtId}`).set({
    status: m.status,
    kickoffAt: m.kickoffAt == null ? null : Timestamp.fromMillis(m.kickoffAt)
  });
}

describe('CP-AUTO-END 自動結束', () => {
  beforeEach(resetAll);
  afterEach(() => { vi.restoreAllMocks(); });

  it('1. 基本：finished 一場 → ended，根文件＋稽核', async () => {
    const now = Date.now();
    const cid = cidOf(1);
    const mtId = mtOf(1);
    await seedComp(cid);
    await seedMatch(cid, mtId, { status: 'finished', kickoffAt: now - 20 * DAY });
    const beforeMatch = (await adminDb().doc(`competitions/${cid}/matches/${mtId}`).get()).data();
    const res = await autoEndOne(makeDeps(), cid, true);
    expect(res).toEqual({ outcome: 'ended', unresolved: 1 });
    const comp = (await adminDb().doc(`competitions/${cid}`).get()).data()!;
    expect(comp.endedBy).toBe('auto');
    expect(comp.endReason).toBeNull();
    expect(comp.stateVersion).toBe(2);
    expect(comp.endedAt instanceof Timestamp).toBe(true);
    expect(comp.updatedAt instanceof Timestamp).toBe(true);
    expect(comp.champions).toBeUndefined();
    const afterMatch = (await adminDb().doc(`competitions/${cid}/matches/${mtId}`).get()).data();
    expect(afterMatch).toEqual(beforeMatch);
    const audits = await adminDb().collection(`competitions/${cid}/audits`).get();
    expect(audits.size).toBe(1);
    const audit = audits.docs[0].data();
    expect(audit.action).toBe('autoEndCompetition');
    expect(audit.actor).toBe('system');
    expect(audit.actorIsAdmin).toBe(false);
    expect(Object.keys(audit.details).sort()).toEqual(['lastMatchAt', 'reason', 'unresolved']);
    expect(audit.expireAt).toBeTruthy();
  });

  it('2. 剛好 14 天 → ended；少 1 毫秒 → notDue', async () => {
    const fixed = Date.parse('2026-06-15T12:00:00Z');
    const fixedDeps = { ...makeDeps(), now: () => new Date(fixed) };
    // 剛好 14 天
    await seedComp(cidOf(21), {
      regOpenAt: Timestamp.fromMillis(fixed - 40 * DAY),
      regCloseAt: Timestamp.fromMillis(fixed - 35 * DAY),
      firstMatchAt: Timestamp.fromMillis(fixed - 30 * DAY),
      lastMatchAt: Timestamp.fromMillis(fixed - 14 * DAY)
    });
    await seedMatch(cidOf(21), mtOf(21), { status: 'finished', kickoffAt: fixed - 20 * DAY });
    expect((await autoEndOne(fixedDeps, cidOf(21), true)).outcome).toBe('ended');
    // 少 1 毫秒
    await seedComp(cidOf(22), {
      regOpenAt: Timestamp.fromMillis(fixed - 40 * DAY),
      regCloseAt: Timestamp.fromMillis(fixed - 35 * DAY),
      firstMatchAt: Timestamp.fromMillis(fixed - 30 * DAY),
      lastMatchAt: Timestamp.fromMillis(fixed - 14 * DAY + 1)
    });
    await seedMatch(cidOf(22), mtOf(22), { status: 'finished', kickoffAt: fixed - 20 * DAY });
    expect((await autoEndOne(fixedDeps, cidOf(22), true)).outcome).toBe('notDue');
  });

  it('3. 改期到未來 → lastMatchAt 變大、autoEndOne 回 notDue（用舊 lastMatchAt+15 天）', async () => {
    const c = await setupComp(['甲', '乙', '丙']);
    await generate(c);
    const beforeComp = (await adminDb().doc(`competitions/${c.cid}`).get()).data()!;
    const oldLastMs = (beforeComp.lastMatchAt as Timestamp).toMillis();
    // 選第一場改到 30 天後中午
    const ms = await matchesOf(c);
    const m = ms[0];
    const tz = 8 * 3600_000;
    const newDayStart = Math.floor((oldLastMs + 30 * DAY + tz) / DAY) * DAY - tz;
    const newKickoff = newDayStart + 12 * 3600_000;
    await ok(call(handleCpHost, ADMIN, {
      cid: c.cid, action: 'rescheduleMatch', mtId: m.id, expectedRev: m.rev, kickoffAt: newKickoff
    }, makeDeps(25 * DAY)));
    const afterComp = (await adminDb().doc(`competitions/${c.cid}`).get()).data()!;
    const newLastMs = (afterComp.lastMatchAt as Timestamp).toMillis();
    expect(newLastMs).toBeGreaterThan(oldLastMs);
    const nowMs = oldLastMs + 15 * DAY;
    expect(nowMs).toBeLessThan(newLastMs + 14 * DAY);
    const autoDeps = makeDeps(nowMs - Date.now());
    expect((await autoEndOne(autoDeps, c.cid, true)).outcome).toBe('notDue');
    const r = emptyReport();
    await phase5AutoEnd(autoDeps, false, r, { max: 20, checkMax: 60, scanPage: 300, budgetMs: 60000 });
    expect(r.autoEndScanned).toBe(1);
    expect(r.autoEndDue).toBe(0);
  });

  it('4. 資料不一致：未來 scheduled → future', async () => {
    const now = Date.now();
    const cid = cidOf(4);
    await seedComp(cid);
    await seedMatch(cid, mtOf(4), { status: 'scheduled', kickoffAt: now + DAY });
    const res = await autoEndOne(makeDeps(), cid, true);
    expect(res.outcome).toBe('future');
    const comp = (await adminDb().doc(`competitions/${cid}`).get()).data()!;
    expect(comp.endedAt).toBeNull();
  });

  it('5. 時間待定：rescheduleMatch kickoffAt=null → lastMatchAt 不變 → tbd', async () => {
    const c = await setupComp(['甲', '乙', '丙']);
    await generate(c);
    const beforeComp = (await adminDb().doc(`competitions/${c.cid}`).get()).data()!;
    const oldLastMs = (beforeComp.lastMatchAt as Timestamp).toMillis();
    const ms = await matchesOf(c);
    const m = ms[0];
    await ok(call(handleCpHost, ADMIN, {
      cid: c.cid, action: 'rescheduleMatch', mtId: m.id, expectedRev: m.rev, kickoffAt: null
    }, makeDeps(25 * DAY)));
    const afterComp = (await adminDb().doc(`competitions/${c.cid}`).get()).data()!;
    expect((afterComp.lastMatchAt as Timestamp).toMillis()).toBe(oldLastMs);
    const nowMs = oldLastMs + 15 * DAY;
    const autoDeps = makeDeps(nowMs - Date.now());
    expect((await autoEndOne(autoDeps, c.cid, true)).outcome).toBe('tbd');
  });

  it('6. 進行中：live／halftime → live', async () => {
    const now = Date.now();
    await seedComp(cidOf(61));
    await seedMatch(cidOf(61), mtOf(61), { status: 'live', kickoffAt: now - 1 * DAY });
    expect((await autoEndOne(makeDeps(), cidOf(61), true)).outcome).toBe('live');
    await seedComp(cidOf(62));
    await seedMatch(cidOf(62), mtOf(62), { status: 'halftime', kickoffAt: now - 1 * DAY });
    expect((await autoEndOne(makeDeps(), cidOf(62), true)).outcome).toBe('live');
  });

  it('7. deletingAt → deleting', async () => {
    const cid = cidOf(7);
    await seedComp(cid, { deletingAt: Timestamp.now() });
    expect((await autoEndOne(makeDeps(), cid, true)).outcome).toBe('deleting');
  });

  /** 真實賽事 3 隊：前兩場確認，第三場 recordResult confirm=true 但不跑觸發器，回傳觸發器要用的 before／after。 */
  async function prepLastConfirm() {
    const c = await setupComp(['甲', '乙', '丙']);
    await generate(c);
    const ms = await matchesOf(c);
    const { record } = await import('./_step3.js');
    for (const m of ms.slice(0, 2)) await record(c, c.nameOf[m.home.teamId], c.nameOf[m.away.teamId], 1, 0);
    const mtId = ms[2].id;
    const ref = adminDb().doc(`competitions/${c.cid}/matches/${mtId}`);
    const before = (await ref.get()).data() ?? null;
    const cur = (await matchesOf(c)).find(x => x.id === mtId)!;
    await ok(call(handleCpHost, ADMIN, {
      cid: c.cid, action: 'recordResult', mtId, expectedRev: cur.rev, score: { home: 1, away: 0 }, confirm: true
    }, later()));
    const after = (await ref.get()).data() ?? null;
    const compSnap = await adminDb().doc(`competitions/${c.cid}`).get();
    const lastMatchAtMs = (compSnap.get('lastMatchAt') as Timestamp).toMillis();
    return {
      c, mtId, before, after,
      stateBefore: compSnap.get('stateVersion') as number,
      autoDeps: makeDeps(lastMatchAtMs + 15 * DAY - Date.now())
    };
  }

  it('8a. 末場確認先、自動結束後 → raced，維持 confirm 與冠軍', async () => {
    const p = await prepLastConfirm();
    const t = await handleMatchWritten(later(), p.c.cid, p.mtId, p.before, p.after);
    expect(t.ended).toBe('set');
    expect((await autoEndOne(p.autoDeps, p.c.cid, true)).outcome).toBe('raced');
    const comp = (await adminDb().doc(`competitions/${p.c.cid}`).get()).data()!;
    expect(comp.endedBy).toBe('confirm');
    expect(comp.champions).toBeTruthy();
    expect(comp.stateVersion).toBe(p.stateBefore + 1);
    expect((await adminDb().collection(`competitions/${p.c.cid}/audits`).where('action', '==', 'autoEndCompetition').get()).size).toBe(0);
  });

  it('8b. 自動結束先、末場確認後 → 觸發器不覆蓋，維持 auto 且沒有冠軍', async () => {
    const p = await prepLastConfirm();
    expect((await autoEndOne(p.autoDeps, p.c.cid, true)).outcome).toBe('ended');
    const t = await handleMatchWritten(later(), p.c.cid, p.mtId, p.before, p.after);
    expect(t.ended).toBeNull();
    const comp = (await adminDb().doc(`competitions/${p.c.cid}`).get()).data()!;
    expect(comp.endedBy).toBe('auto');
    expect(comp.champions).toBeUndefined();
    expect(comp.stateVersion).toBe(p.stateBefore + 1);
  });

  it('8. 與末場確認並行（不變式，迴圈 3 次）', async () => {
    for (let i = 0; i < 3; i++) {
      if (i > 0) await resetAll();
      const p = await prepLastConfirm();
      await Promise.all([
        handleMatchWritten(later(), p.c.cid, p.mtId, p.before, p.after),
        autoEndOne(p.autoDeps, p.c.cid, true)
      ]);
      const comp = (await adminDb().doc(`competitions/${p.c.cid}`).get()).data()!;
      expect(['auto', 'confirm']).toContain(comp.endedBy);
      expect(comp.stateVersion).toBe(p.stateBefore + 1);
      if (comp.endedBy === 'confirm') expect(comp.champions).toBeTruthy();
      else expect(comp.champions).toBeUndefined();
    }
  });

  it('9. 與手動結束並行：endedBy 只會 auto 或 host，stateVersion 只 +1', async () => {
    const now = Date.now();
    const cid = cidOf(9);
    await seedComp(cid);
    await seedMatch(cid, mtOf(9), { status: 'finished', kickoffAt: now - 20 * DAY });
    const stateBefore = 1;
    const [aRes, eRes] = await Promise.all([
      autoEndOne(makeDeps(), cid, true),
      call(handleCpHost, ADMIN, { action: 'endCompetition', cid, reason: '測試結束' })
    ]);
    const comp = (await adminDb().doc(`competitions/${cid}`).get()).data()!;
    expect(['auto', 'host']).toContain(comp.endedBy);
    expect(comp.stateVersion).toBe(stateBefore + 1);
    if (comp.endedBy === 'auto') {
      expect(aRes.outcome).toBe('ended');
      if (eRes.ok) throw new Error('兩邊都成功');
      expect((eRes as { error: { reason: string } }).error.reason).toBe('COMPETITION_ENDED');
    } else {
      expect(aRes.outcome).toBe('raced');
      expect(eRes.ok).toBe(true);
    }
  });

  it('9a. 手動結束先、自動結束後 → raced；9b. 自動先、手動後 → COMPETITION_ENDED', async () => {
    const now = Date.now();
    await seedComp(cidOf(91));
    await seedMatch(cidOf(91), mtOf(91), { status: 'finished', kickoffAt: now - 20 * DAY });
    await ok(call(handleCpHost, ADMIN, { action: 'endCompetition', cid: cidOf(91), reason: '測試結束' }));
    expect((await autoEndOne(makeDeps(), cidOf(91), true)).outcome).toBe('raced');
    expect((await adminDb().doc(`competitions/${cidOf(91)}`).get()).get('endedBy')).toBe('host');

    await seedComp(cidOf(92));
    await seedMatch(cidOf(92), mtOf(92), { status: 'finished', kickoffAt: now - 20 * DAY });
    expect((await autoEndOne(makeDeps(), cidOf(92), true)).outcome).toBe('ended');
    const out = await call(handleCpHost, ADMIN, { action: 'endCompetition', cid: cidOf(92), reason: '測試結束' });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error.reason).toBe('COMPETITION_ENDED');
    const comp = (await adminDb().doc(`competitions/${cidOf(92)}`).get()).data()!;
    expect(comp.endedBy).toBe('auto');
    expect(comp.stateVersion).toBe(2);
  });

  it('10. 上限續跑：25 份到期 → 第一次 20、剩 5；第二輪 5、剩 0', async () => {
    const now = Date.now();
    for (let i = 1; i <= 25; i++) {
      const cid = cidOf(100 + i);
      await seedComp(cid, { lastMatchAt: Timestamp.fromMillis(now - (20 + i) * DAY) });
      await seedMatch(cid, mtOf(100 + i), { status: 'finished', kickoffAt: now - 40 * DAY });
    }
    const r1 = emptyReport();
    await phase5AutoEnd(makeDeps(), true, r1, { max: 20, checkMax: 60, scanPage: 300, budgetMs: 60000 });
    expect(r1.autoEnded).toBe(20);
    expect(r1.autoEndRemaining).toBe(5);
    expect(r1.autoEndCids).toHaveLength(20);
    // 最舊的 20 份 = i=25..6
    expect(r1.autoEndCids).toEqual(Array.from({ length: 20 }, (_, idx) => cidOf(100 + 25 - idx)));
    const r2 = emptyReport();
    await phase5AutoEnd(makeDeps(), true, r2, { max: 20, checkMax: 60, scanPage: 300, budgetMs: 60000 });
    expect(r2.autoEnded).toBe(5);
    expect(r2.autoEndRemaining).toBe(0);
    // 另一案：max:1
    await resetAll();
    for (let i = 1; i <= 3; i++) {
      const cid = cidOf(200 + i);
      await seedComp(cid, { lastMatchAt: Timestamp.fromMillis(now - (15 + i) * DAY) });
      await seedMatch(cid, mtOf(200 + i), { status: 'finished', kickoffAt: now - 40 * DAY });
    }
    const r3 = emptyReport();
    await phase5AutoEnd(makeDeps(), true, r3, { max: 1, checkMax: 60, scanPage: 300, budgetMs: 60000 });
    expect(r3.autoEnded).toBe(1);
  });

  it('11. 跳過的不佔名額：5 份 tbd＋20 份可結束 → ended:20、skipped.tbd:5', async () => {
    const now = Date.now();
    for (let i = 1; i <= 5; i++) {
      const cid = cidOf(300 + i);
      await seedComp(cid, { lastMatchAt: Timestamp.fromMillis(now - (30 + i) * DAY) });
      await seedMatch(cid, mtOf(300 + i), { status: 'postponed', kickoffAt: null });
    }
    for (let i = 1; i <= 20; i++) {
      const cid = cidOf(310 + i);
      await seedComp(cid, { lastMatchAt: Timestamp.fromMillis(now - (15 + i) * DAY) });
      await seedMatch(cid, mtOf(310 + i), { status: 'finished', kickoffAt: now - 40 * DAY });
    }
    const r = emptyReport();
    await phase5AutoEnd(makeDeps(), true, r, { max: 20, checkMax: 60, scanPage: 300, budgetMs: 60000 });
    expect(r.autoEnded).toBe(20);
    expect(r.autoEndSkipped.tbd).toBe(5);
  });

  it('12. 試算不寫入：3 份到期 → would:3、無稽核、無游標', async () => {
    const now = Date.now();
    for (let i = 1; i <= 3; i++) {
      const cid = cidOf(400 + i);
      await seedComp(cid, { lastMatchAt: Timestamp.fromMillis(now - (15 + i) * DAY) });
      await seedMatch(cid, mtOf(400 + i), { status: 'finished', kickoffAt: now - 40 * DAY });
    }
    const beforeSnap: Record<string, { data: unknown; updateTime: unknown }> = {};
    for (let i = 1; i <= 3; i++) {
      const d = await adminDb().doc(`competitions/${cidOf(400 + i)}`).get();
      beforeSnap[String(i)] = { data: d.data(), updateTime: d.updateTime };
    }
    const r = emptyReport();
    await phase5AutoEnd(makeDeps(), false, r, { max: 20, checkMax: 60, scanPage: 300, budgetMs: 60000 });
    expect(r.autoEndWould).toBe(3);
    expect(r.autoEnded).toBe(0);
    for (let i = 1; i <= 3; i++) {
      const after = await adminDb().doc(`competitions/${cidOf(400 + i)}`).get();
      const before = beforeSnap[String(i)];
      expect(after.data()).toEqual(before.data);
      expect(after.updateTime.isEqual(before.updateTime as Timestamp)).toBe(true);
      const audits = await adminDb().collection(`competitions/${cidOf(400 + i)}/audits`).get();
      expect(audits.size).toBe(0);
    }
    const cursor = await adminDb().doc('cpDailyState/autoEndCursor').get();
    expect(cursor.exists).toBe(false);
  });

  it('13. cpDaily 整體試算：dryRun:true → autoEndWould:1、不寫；autoEndDryRun:false+dryRun:false → 寫', async () => {
    const now = Date.now();
    await seedComp(cidOf(500), { lastMatchAt: Timestamp.fromMillis(now - 20 * DAY) });
    await seedMatch(cidOf(500), mtOf(500), { status: 'finished', kickoffAt: now - 40 * DAY });

    // dryRun:true → 不寫
    const r1 = await runDaily(makeDeps(), { dryRun: true, max: 5, auditBackfill: false, reportBackfill: false, autoEndDryRun: false });
    expect(r1.dryRun).toBe(true);
    expect(r1.autoEndDryRun).toBe(true);
    expect(r1.autoEndWould).toBe(1);
    expect((await adminDb().doc(`competitions/${cidOf(500)}`).get()).get('endedAt')).toBeNull();

    // dryRun:false 但未給 autoEndDryRun → 不寫
    const r2 = await runDaily(makeDeps(), { dryRun: false, max: 5, auditBackfill: false, reportBackfill: false });
    expect(r2.autoEndDryRun).toBe(true);
    expect(r2.autoEndWould).toBe(1);
    expect((await adminDb().doc(`competitions/${cidOf(500)}`).get()).get('endedAt')).toBeNull();

    // dryRun:false + autoEndDryRun:false → 寫
    const r3 = await runDaily(makeDeps(), { dryRun: false, max: 5, auditBackfill: false, reportBackfill: false, autoEndDryRun: false });
    expect(r3.autoEndDryRun).toBe(false);
    expect(r3.autoEnded).toBe(1);
    expect((await adminDb().doc(`competitions/${cidOf(500)}`).get()).get('endedAt')).toBeTruthy();
  });

  it('14. 只處理 live：draft／cancelled／postponed／recruiting／已 ended 全部不碰', async () => {
    const now = Date.now();
    await seedComp(cidOf(601), { status: 'draft' });
    await seedComp(cidOf(602), { status: 'cancelled' });
    await seedComp(cidOf(603), { status: 'postponed' });
    await seedComp(cidOf(604), {
      firstMatchAt: Timestamp.fromMillis(now + 10 * DAY),
      lastMatchAt: Timestamp.fromMillis(now + 11 * DAY),
      regCloseAt: Timestamp.fromMillis(now + 5 * DAY)
    });
    await seedComp(cidOf(605), {
      endedAt: Timestamp.fromMillis(now - 1 * DAY),
      endedBy: 'host'
    });
    // warmup：報名已截止、首場未到
    await seedComp(cidOf(606), {
      firstMatchAt: Timestamp.fromMillis(now + 2 * DAY),
      lastMatchAt: Timestamp.fromMillis(now + 3 * DAY),
      regCloseAt: Timestamp.fromMillis(now - 1 * DAY)
    });
    const ids = [601, 602, 603, 604, 605, 606];
    const before = new Map<number, { data: unknown; t: Timestamp }>();
    for (const n of ids) {
      const d = await adminDb().doc(`competitions/${cidOf(n)}`).get();
      before.set(n, { data: d.data(), t: d.updateTime! });
    }
    const r = emptyReport();
    await phase5AutoEnd(makeDeps(), true, r, { max: 20, checkMax: 60, scanPage: 300, budgetMs: 60000 });
    expect(r.autoEnded).toBe(0);
    expect(r.autoEndWould).toBe(0);
    expect(r.autoEndScanned).toBe(2);
    expect(r.autoEndDue).toBe(0);
    for (const n of ids) {
      const d = await adminDb().doc(`competitions/${cidOf(n)}`).get();
      expect(d.data()).toEqual(before.get(n)!.data);
      expect(d.updateTime!.isEqual(before.get(n)!.t)).toBe(true);
    }
  });

  it('15. 恢復後暫停：auto 結束 → restore → hold；15 天後 → 再 ended', async () => {
    const now = Date.now();
    const cid = cidOf(700);
    await seedComp(cid, { lastMatchAt: Timestamp.fromMillis(now - 15 * DAY) });
    await seedMatch(cid, mtOf(700), { status: 'finished', kickoffAt: now - 20 * DAY });
    expect((await autoEndOne(makeDeps(), cid, true)).outcome).toBe('ended');
    await ok(call(handleCpHost, ADMIN, { action: 'restoreCompetition', cid, reason: '測試恢復' }));
    const comp = (await adminDb().doc(`competitions/${cid}`).get()).data()!;
    expect(comp.autoEndHoldUntil).toBeTruthy();
    const holdMs = (comp.autoEndHoldUntil as Timestamp).toMillis();
    expect(Math.abs(holdMs - (Date.now() + 14 * DAY))).toBeLessThan(5000);
    expect((await autoEndOne(makeDeps(), cid, true)).outcome).toBe('hold');
    expect((await autoEndOne(makeDeps(15 * DAY), cid, true)).outcome).toBe('ended');

    // 另一案：host 結束 → restore → 也有 autoEndHoldUntil
    await seedComp(cidOf(701));
    await ok(call(handleCpHost, ADMIN, { action: 'endCompetition', cid: cidOf(701), reason: '測試' }));
    await ok(call(handleCpHost, ADMIN, { action: 'restoreCompetition', cid: cidOf(701), reason: '測試恢復' }));
    const c2 = (await adminDb().doc(`competitions/${cidOf(701)}`).get()).data()!;
    expect(c2.autoEndHoldUntil).toBeTruthy();
  });

  it('16. 壞資料：lastMatchAt 為字串 → error，不影響正常的', async () => {
    const now = Date.now();
    await seedComp(cidOf(801), {
      lastMatchAt: 'x',
      firstMatchAt: Timestamp.fromMillis(now - 30 * DAY)
    });
    await seedComp(cidOf(802));
    await seedMatch(cidOf(802), mtOf(802), { status: 'finished', kickoffAt: now - 20 * DAY });
    const r = emptyReport();
    await phase5AutoEnd(makeDeps(), true, r, { max: 20, checkMax: 60, scanPage: 300, budgetMs: 60000 });
    expect(r.autoEndSkipped.error).toBeGreaterThanOrEqual(1);
    expect(r.autoEnded).toBe(1);
  });

  it('17. 掃描游標：7 份到期、scanPage:3，三次跑完、游標清除', async () => {
    const now = Date.now();
    for (let i = 1; i <= 7; i++) {
      const cid = cidOf(900 + i);
      await seedComp(cid, { lastMatchAt: Timestamp.fromMillis(now - (15 + i) * DAY) });
      await seedMatch(cid, mtOf(900 + i), { status: 'finished', kickoffAt: now - 40 * DAY });
    }
    const r1 = emptyReport();
    await phase5AutoEnd(makeDeps(), true, r1, { max: 20, checkMax: 60, scanPage: 3, budgetMs: 60000 });
    expect(r1.stoppedEarly).toContain('autoEndScan');
    const cursorAfter1 = await adminDb().doc('cpDailyState/autoEndCursor').get();
    expect(cursorAfter1.get('after')).toBe(cidOf(900 + 3));
    const r2 = emptyReport();
    await phase5AutoEnd(makeDeps(), true, r2, { max: 20, checkMax: 60, scanPage: 3, budgetMs: 60000 });
    const r3 = emptyReport();
    await phase5AutoEnd(makeDeps(), true, r3, { max: 20, checkMax: 60, scanPage: 3, budgetMs: 60000 });
    const all = await adminDb().collection('competitions').get();
    let ended = 0;
    for (const d of all.docs) if (d.get('endedBy') === 'auto') ended += 1;
    expect(ended).toBe(7);
    const finalCursor = await adminDb().doc('cpDailyState/autoEndCursor').get();
    expect(finalCursor.exists ? finalCursor.get('after') : undefined).toBeUndefined();
  });

  it('19. 沒排賽程 → ended', async () => {
    const cid = cidOf(910);
    await seedComp(cid);
    expect((await autoEndOne(makeDeps(), cid, true)).outcome).toBe('ended');
  });

  it('20. hidden:true → ended', async () => {
    const cid = cidOf(911);
    const now = Date.now();
    await seedComp(cid, { hidden: true });
    await seedMatch(cid, mtOf(911), { status: 'finished', kickoffAt: now - 20 * DAY });
    expect((await autoEndOne(makeDeps(), cid, true)).outcome).toBe('ended');
  });

  it('21. 過去 scheduled 未開打 → ended，場次不變', async () => {
    const now = Date.now();
    const cid = cidOf(912);
    const mtId = mtOf(912);
    await seedComp(cid);
    await seedMatch(cid, mtId, { status: 'scheduled', kickoffAt: now - 20 * DAY });
    expect((await autoEndOne(makeDeps(), cid, true)).outcome).toBe('ended');
    const m = await adminDb().doc(`competitions/${cid}/matches/${mtId}`).get();
    expect(m.get('status')).toBe('scheduled');
  });

  it('22. phase5 錯誤隔離：掃描丟錯不影響前四項', async () => {
    await adminDb().doc('cpRemovalJobs/u_job_a').set({
      status: 'waiting', uid: 'subj_job_a', kind: 'self', pending: [],
      waiting: { [cidOf(999)]: ['host_active'] }, counts: {}, requestedAt: Timestamp.now()
    });
    const realDb = adminDb();
    const proxyDb = new Proxy(realDb, {
      get(target, prop) {
        if (prop === 'collection') {
          return (path: string) => {
            if (path === 'competitions') {
              throw Object.assign(new Error('x'), { name: 'FailedPrecondition', code: 9 });
            }
            return target.collection(path);
          };
        }
        const v = (target as unknown as Record<string | symbol, unknown>)[prop];
        return typeof v === 'function' ? (v as Function).bind(target) : v;
      }
    }) as unknown as typeof realDb;
    const proxyDeps = { ...makeDeps(), db: proxyDb };
    const spy = vi.spyOn(logger, 'error');
    const report = await runDaily(proxyDeps, {
      dryRun: false, max: 5, auditBackfill: false, reportBackfill: false, autoEndDryRun: false
    });
    // 錯誤是在 phase5 內層掃描被接住（不是外層）
    expect(spy.mock.calls.map(c => c[0])).toContain('cpDaily phase5 scan');
    expect(spy.mock.calls.map(c => c[0])).not.toContain('cpDaily phase5 outer');
    // §3.837：log 帶錯誤代碼、不帶 message；stoppedEarly 標 autoEndError
    const scanCall = spy.mock.calls.find(c => c[0] === 'cpDaily phase5 scan')!;
    expect(scanCall[1]).toEqual({ error: 'FailedPrecondition', code: 9 });
    expect(report.stoppedEarly).toContain('autoEndError');
    expect(report.autoEndScanned).toBe(0);
    expect(report.autoEndDue).toBe(0);
    expect(report.removalWaiting).toBe(1);
    const jobA = await adminDb().doc('cpRemovalJobs/u_job_a').get();
    expect(jobA.get('lastRunAt')).toBeTruthy();

    // 基準：同樣資料、不丟錯，前四項的報告欄位必須相同
    await resetAll();
    await adminDb().doc('cpRemovalJobs/u_job_a').set({
      status: 'waiting', uid: 'subj_job_a', kind: 'self', pending: [],
      waiting: { [cidOf(999)]: ['host_active'] }, counts: {}, requestedAt: Timestamp.now()
    });
    const base = await runDaily(makeDeps(), {
      dryRun: false, max: 5, auditBackfill: false, reportBackfill: false, autoEndDryRun: false
    });
    const keys = ['removalQueued', 'removalWaiting', 'removalProcessed', 'removalError', 'reportPurged',
      'reportQueueDropped', 'auditBackfillComps', 'auditBackfillDocs', 'reportBackfillDocs', 'dryRun'] as const;
    for (const k of keys) expect(report[k], k).toEqual(base[k]);
    expect(base.stoppedEarly).not.toContain('autoEndError');
  });

  it('24. 恢復暫停中的賽事在掃描時就濾掉：不算到期、不佔檢查名額、計 hold', async () => {
    const now = Date.now();
    await seedComp(cidOf(960), { autoEndHoldUntil: Timestamp.fromMillis(now + 3 * DAY) });
    await seedComp(cidOf(961));
    const r = emptyReport();
    await phase5AutoEnd(makeDeps(), true, r, { max: 20, checkMax: 1, scanPage: 300, budgetMs: 60000 });
    expect(r.autoEndSkipped.hold).toBe(1);
    expect(r.autoEndDue).toBe(1);
    expect(r.autoEnded).toBe(1);
    expect((await adminDb().doc(`competitions/${cidOf(960)}`).get()).get('endedAt')).toBeNull();
  });

  it('25. 滿頁但候選沒檢查完 → 游標不推進，隔天重掃同一頁', async () => {
    const now = Date.now();
    for (let i = 1; i <= 5; i++) {
      await seedComp(cidOf(970 + i), { lastMatchAt: Timestamp.fromMillis(now - (15 + i) * DAY) });
    }
    const lim = { max: 1, checkMax: 60, scanPage: 3, budgetMs: 60000 };
    const r1 = emptyReport();
    await phase5AutoEnd(makeDeps(), true, r1, lim);
    expect(r1.autoEnded).toBe(1);
    expect(r1.autoEndRemaining).toBe(2);
    const cur1 = await adminDb().doc('cpDailyState/autoEndCursor').get();
    expect(cur1.exists ? cur1.get('after') : undefined).toBeUndefined();
    // 第 1 頁剩下的 2 份在後面幾天都會處理到，最後 5 份全部結束
    for (let k = 0; k < 6; k++) await phase5AutoEnd(makeDeps(), true, emptyReport(), lim);
    const all = await adminDb().collection('competitions').get();
    expect(all.docs.filter(d => d.get('endedBy') === 'auto')).toHaveLength(5);
  });

  it('23. autoEndScanned：2 份 published 未結束 + 1 已結束 + 1 draft → 2', async () => {
    const now = Date.now();
    await seedComp(cidOf(950), {
      firstMatchAt: Timestamp.fromMillis(now + 10 * DAY),
      lastMatchAt: Timestamp.fromMillis(now + 11 * DAY),
      regCloseAt: Timestamp.fromMillis(now + 5 * DAY)
    });
    await seedComp(cidOf(951), {
      lastMatchAt: Timestamp.fromMillis(now - 20 * DAY)
    });
    await seedMatch(cidOf(951), mtOf(951), { status: 'finished', kickoffAt: now - 40 * DAY });
    await seedComp(cidOf(952), {
      endedAt: Timestamp.fromMillis(now - 1 * DAY),
      endedBy: 'host'
    });
    await seedComp(cidOf(953), { status: 'draft' });
    const r = emptyReport();
    await phase5AutoEnd(makeDeps(), true, r, { max: 20, checkMax: 60, scanPage: 300, budgetMs: 60000 });
    expect(r.autoEndScanned).toBe(2);
  });
});
