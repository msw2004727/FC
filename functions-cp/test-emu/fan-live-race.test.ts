/**
 * 觀眾直播併發（模擬器）：同時分享的上限、連按、分享對移除／關閉／刪帳號／記分直寫，
 * 以及 25 人同時分享時記分直寫的秒數（和沒有分享時比較）。
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { collection, doc, serverTimestamp, writeBatch, type Firestore } from 'firebase/firestore';
import { adminDb, clientDb, closeClients, Timestamp } from '../test-rules/_harness.js';
import { liveMatch, SID_S1, OP_OK } from '../test-rules/_fixtures.js';
import { purgeFanLive } from '../src/cp/fan-live.js';
import { makeDeps, ok, MAIN, resetAll } from './_cp.js';
import {
  depsAt, fanCount, listOf, matchPath, member, ownerOf, remove, seedMembers, setOpen, setupFan, share, shared, yt
} from './_fan.js';

const N = 17;
type Fx = Awaited<ReturnType<typeof setupFan>>;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
/** 兩邊輪流晚一點出發，讓兩種先後都出現。 */
const race = async <A, B>(i: number, a: () => Promise<A>, b: () => Promise<B>): Promise<[A, B]> => {
  const lag = 15 + (i % 7) * 25;
  return Promise.all([
    (async () => { if (i % 2 === 1) await sleep(lag); return a(); })(),
    (async () => { if (i % 2 === 0) await sleep(lag); return b(); })()
  ]);
};
const hooks = (fanNoQueue: boolean) => ({ testHooks: { fanNoQueue } });
const reason = (o: Awaited<ReturnType<typeof share>>) => (o.ok ? 'ok' : o.error.reason);

async function makeScorable(c: Fx, mtId: string): Promise<void> {
  const db = adminDb();
  const base = matchPath(c.cid, mtId);
  const b = db.batch();
  const { kickoffAt: _k, divisionId: _d, stageId: _s, groupId: _g, home: _h, away: _a, venue: _v, ...live } = liveMatch({ rev: 0, score: { home: 0, away: 0 } });
  b.update(db.doc(base), live);
  b.set(db.doc(`competitions/${c.cid}/staff/s1`), { roles: ['scorer'], matchIds: c.mts, expiresAt: null });
  b.set(db.doc(`${base}/control/scorer`), { uid: 's1', takenAt: Timestamp.now(), sid: SID_S1 });
  await b.commit();
}

function goal(db: Firestore, cid: string, mtId: string, seq: number): Promise<void> {
  const base = matchPath(cid, mtId);
  const b = writeBatch(db);
  b.update(doc(db, base), { rev: seq, updatedAt: serverTimestamp(), score: { home: seq, away: 0 } });
  b.set(doc(collection(db, `${base}/timeline`), `e${seq}`), {
    seq, type: 'goal', side: 'home', plId: 'pl_1', goalKind: 'normal', matchSecond: 900, createdAt: serverTimestamp(), sid: SID_S1, op: OP_OK
  });
  return b.commit();
}

const stats = (ms: number[]) => {
  const s = [...ms].sort((a, b) => a - b);
  return { n: s.length, median: s[Math.floor(s.length / 2)], max: s[s.length - 1] };
};

/** 前兩輪固定各走一種先後（兩種結果都一定驗到），其餘輪次真的同時送。 */
const raceBoth = async <A, B>(i: number, a: () => Promise<A>, b: () => Promise<B>): Promise<[A, B]> => {
  if (i === 0) { const x = await a(); return [x, await b()]; }
  if (i === 1) { const y = await b(); return [await a(), y]; }
  return race(i, a, b);
};

afterAll(async () => { await closeClients(); });

describe('併發', () => {
  beforeEach(async () => { await resetAll({ isPublic: true }); });

  it('25 人同時分享只進 20，其餘回 FAN_LIVE_FULL', async () => {
    const c = await setupFan(25);
    const t = Date.now();
    const out = await Promise.all(Array.from({ length: 25 }, (_, i) => share(c.cid, member(i), c.mt, yt(i))));
    const tally: Record<string, number> = {};
    for (const o of out) tally[reason(o)] = (tally[reason(o)] ?? 0) + 1;
    console.log('[25 人分享]', JSON.stringify(tally), `${Date.now() - t}ms`);
    expect(tally).toEqual({ ok: 20, FAN_LIVE_FULL: 5 });
    expect(await listOf(c.cid, c.mt)).toHaveLength(20);
    expect(await fanCount(c.cid, c.mt)).toBe(20);
    expect((await adminDb().collection(`${matchPath(c.cid, c.mt)}/fanOwners`).get()).size).toBe(20);
  }, 180_000);

  it('同一人連按兩次只有一筆', async () => {
    const c = await setupFan(N);
    for (let i = 0; i < N; i++) {
      const [a, b] = await race(i, () => share(c.cid, member(i), c.mt, yt(i)), () => share(c.cid, member(i), c.mt, yt(i)));
      expect([reason(a), reason(b)]).toEqual(['ok', 'ok']);
      expect((await ownerOf(c.cid, c.mt, member(i).uid))!.edits).toBe(0);
    }
    expect(await listOf(c.cid, c.mt)).toHaveLength(N);
  }, 180_000);

  it.each([false, true])('分享對移除（不排隊：%s）', async noQueue => {
    const c = await setupFan(N);
    const seen: Record<string, number> = {};
    for (let i = 0; i < N; i++) {
      const t0 = Date.now();
      const first = await shared(c.cid, member(i), c.mt, yt(i), depsAt(t0));
      const [s, r] = await raceBoth(i, () => share(c.cid, member(i), c.mt, yt(100 + i), depsAt(t0 + 31_000, hooks(noQueue))), () => remove(c.cid, c.mt, first.f, undefined, { ...makeDeps(), ...hooks(noQueue) }));
      expect(r.ok).toBe(true);
      const key = reason(s) === 'ok' ? '分享先' : reason(s);
      seen[key] = (seen[key] ?? 0) + 1;
      expect(await listOf(c.cid, c.mt)).toEqual([]);
      expect(await ownerOf(c.cid, c.mt, member(i).uid)).toMatchObject({ f: null, blocked: true });
      expect(await fanCount(c.cid, c.mt)).toBeUndefined();
      // 第二場被移除後整個賽事會封鎖，每輪換一位
    }
    console.log('[分享對移除]', JSON.stringify(seen));
    // 不排隊時兩筆交易會互相等鎖，偶爾有一筆重試用完仍搶不到（FAN_LIVE_BUSY，使用者重試即可；不可以是 INTERNAL）；上面的最終狀態每一輪都核過
    if (noQueue) delete seen.FAN_LIVE_BUSY;
    expect(Object.keys(seen).sort()).toEqual(['FAN_LIVE_BLOCKED', '分享先']);
  }, 180_000);

  it.each([false, true])('分享對關閉（不排隊：%s）', async noQueue => {
    const c = await setupFan(N);
    const seen: Record<string, number> = {};
    for (let i = 0; i < N; i++) {
      await ok(setOpen(c.cid, true));
      const [s, x] = await raceBoth(i, () => share(c.cid, member(i), c.mt, yt(i), { ...makeDeps(), ...hooks(noQueue) }), () => setOpen(c.cid, false));
      expect(x.ok).toBe(true);
      const key = reason(s);
      seen[key] = (seen[key] ?? 0) + 1;
      const mine = await ownerOf(c.cid, c.mt, member(i).uid);
      expect(!!mine).toBe(key === 'ok');
      expect(await fanCount(c.cid, c.mt) ?? 0).toBe((await listOf(c.cid, c.mt)).length);
    }
    console.log('[分享對關閉]', JSON.stringify(seen));
    expect(Object.keys(seen).sort()).toEqual(['FAN_LIVE_OFF', 'ok']);
  }, 180_000);

  it.each([false, true])('分享對刪帳號：兩種先後公開清單都不留暱稱（不排隊：%s）', async noQueue => {
    const c = await setupFan(N);
    const seen: Record<string, number> = {};
    for (let i = 0; i < N; i++) {
      const who = member(i);
      const [s] = await raceBoth(i, () => share(c.cid, who, c.mt, yt(i), { ...makeDeps(), ...hooks(noQueue) }), async () => {
        await adminDb(MAIN).doc(`users/${who.uid}`).update({ accountDeletionExecuting: true });
        await purgeFanLive({ ...makeDeps(), ...hooks(noQueue) }, who.uid, { dryRun: false });
      });
      const key = reason(s);
      seen[key] = (seen[key] ?? 0) + 1;
      expect(await listOf(c.cid, c.mt)).toEqual([]);
      expect(await ownerOf(c.cid, c.mt, who.uid)).toBeUndefined();
      expect(await fanCount(c.cid, c.mt)).toBeUndefined();
    }
    console.log('[分享對刪帳號]', JSON.stringify(seen));
    expect(Object.keys(seen).sort()).toEqual(['ACCOUNT_UNAVAILABLE', 'ok']);
  }, 180_000);

  it.each([false, true])('分享對記分直寫：兩邊都成功（不排隊：%s）', async noQueue => {
    const c = await setupFan(N);
    await makeScorable(c, c.mt);
    const db = clientDb({ uid: 's1' });
    const seen: Record<string, number> = {};
    for (let i = 0; i < N; i++) {
      const seq = i + 1;
      const [s] = await raceBoth(i, () => share(c.cid, member(i), c.mt, yt(i), { ...makeDeps(), ...hooks(noQueue) }), () => goal(db, c.cid, c.mt, seq));
      expect(reason(s)).toBe('ok');
      const owner = await adminDb().doc(`${matchPath(c.cid, c.mt)}/fanOwners/${member(i).uid}`).get();
      const ev = await adminDb().doc(`${matchPath(c.cid, c.mt)}/timeline/e${seq}`).get();
      const shareAt = owner.updateTime!;
      const goalAt = ev.createTime!;
      const first = shareAt.seconds < goalAt.seconds || (shareAt.seconds === goalAt.seconds && shareAt.nanoseconds < goalAt.nanoseconds);
      const key = first ? '分享先' : '記分先';
      seen[key] = (seen[key] ?? 0) + 1;
    }
    const m = (await adminDb().doc(matchPath(c.cid, c.mt)).get()).data()!;
    expect(m).toMatchObject({ rev: N, fan: N, score: { home: N, away: 0 } });
    console.log('[分享對記分]', JSON.stringify(seen));
    expect(Object.keys(seen).sort()).toEqual(['分享先', '記分先']);
  }, 180_000);

  it('25 人同時分享時記分直寫全部成功；記錄秒數', async () => {
    const c = await setupFan(25);
    await seedMembers(25);
    const db = clientDb({ uid: 's1' });
    const rounds: Record<string, number[]> = { base: [], busy: [] };
    const totals: number[] = [];
    for (let round = 0; round < 3; round++) {
      for (const mode of ['base', 'busy'] as const) {
        const mtId = c.mts[round * 2 + (mode === 'base' ? 0 : 1)]!;
        await makeScorable(c, mtId);
        let done = false;
        const t = Date.now();
        const sharing = mode === 'busy'
          ? Promise.all(Array.from({ length: 25 }, (_, i) => share(c.cid, member(i), mtId, yt(i)))).finally(() => { done = true; totals.push(Date.now() - t); })
          : null;
        let seq = 0;
        while (seq < 10 || (sharing && !done)) {
          seq += 1;
          const s = performance.now();
          await goal(db, c.cid, mtId, seq);
          rounds[mode]!.push(Math.round(performance.now() - s));
        }
        if (sharing) {
          const out = await sharing;
          expect(out.filter(o => o.ok)).toHaveLength(20);
          expect(out.filter(o => !o.ok).map(reason)).toEqual(Array(5).fill('FAN_LIVE_FULL'));
        }
        const m = (await adminDb().doc(matchPath(c.cid, mtId)).get()).data()!;
        expect(m.rev).toBe(seq);
        expect(m.score).toEqual({ home: seq, away: 0 });
      }
    }
    console.log('[記分直寫 ms] 沒有分享', JSON.stringify(stats(rounds.base!)), '25 人分享中', JSON.stringify(stats(rounds.busy!)), '25 人分享總時間', JSON.stringify(totals));
  }, 300_000);
});
