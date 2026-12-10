/**
 * 支持紀錄（cheerers）移除 e2e（站長 12-10、顧問 §3.1588 第 9 點）。
 *
 * - 帳號去識別時 purgeCheers 會刪除該 uid 在所有賽事的 cheerers；計數匿名合計、不扣回。
 * - 賽事刪除（host.ts 的 deleteCompetition）走 recursiveDelete，會連 cheer／cheerers 一起刪。
 * - 模擬器（asia-main＋(default)）直呼動作層與 Callable（Handler 包裝）。
 * - 種資料只用 adminDb()；cid 用 `cp_` + 20 個小寫字母，各案不同。
 * - 不得出現真實 uid、email、專案 id。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { adminDb } from '../test-rules/_harness.js';
import { STRANGER, TESTER, call, createInput, makeDeps, ok, resetAll } from './_cp.js';
import { handleCpHost } from '../src/cp/host.js';
import { buildDryRunSummary, purgeCheers, requestMyDataRemoval } from '../src/cp/removal-actions.js';
import { type Handler } from '../src/cp/callable.js';

// 動作尚未接派工表，測試以 Handler 包裝呼叫（call/ok/fails）
const reqRemovalHandler: Handler = async (d, c, i) =>
  requestMyDataRemoval(d, c, i as Record<string, unknown>);

/** `cp_` + 20 個小寫字母；n 不同 → cid 不同（n 0..204 唯一）。 */
function makeCid(n: number): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz';
  let s = '';
  let v = n;
  for (let i = 0; i < 20; i += 1) {
    s = alphabet[v % 26] + s;
    v = Math.floor(v / 26);
  }
  return `cp_${s}`;
}

describe('支持紀錄個資移除（cheerers purge，站長 12-10）', () => {
  beforeEach(async () => {
    await resetAll({ isPublic: true });
  });

  it('有投票（跨 2 場）→ requestMyDataRemoval 後 TESTER 兩份 cheerers 全刪、STRANGER 保留、兩份 count 不變', async () => {
    const db = adminDb();
    const cidA = makeCid(0);
    const cidB = makeCid(1);

    await db.doc(`competitions/${cidA}/cheerers/${TESTER.uid}`).set({ u: TESTER.uid, ids: ['en_a1', 'en_a2'] });
    await db.doc(`competitions/${cidA}/cheerers/${STRANGER.uid}`).set({ u: STRANGER.uid, ids: ['en_a3'] });
    // 收回版新格式（t、at）也要刪（顧問 §3.1604 c：去識別後計數不扣回）
    await db.doc(`competitions/${cidB}/cheerers/${TESTER.uid}`).set({ u: TESTER.uid, ids: ['en_b1'], t: 'en_b1', at: new Date() });

    await db.doc(`competitions/${cidA}/cheer/count`).set({ n: { en_a1: 5, en_a2: 3, en_a3: 1 } });
    await db.doc(`competitions/${cidB}/cheer/count`).set({ n: { en_b1: 2 } });

    await ok(call(reqRemovalHandler, TESTER, { action: 'requestMyDataRemoval', confirm: 'REMOVE' }));

    expect((await db.doc(`competitions/${cidA}/cheerers/${TESTER.uid}`).get()).exists).toBe(false);
    expect((await db.doc(`competitions/${cidB}/cheerers/${TESTER.uid}`).get()).exists).toBe(false);
    expect((await db.doc(`competitions/${cidA}/cheerers/${STRANGER.uid}`).get()).exists).toBe(true);

    expect((await db.doc(`competitions/${cidA}/cheer/count`).get()).get('n')).toEqual({ en_a1: 5, en_a2: 3, en_a3: 1 });
    expect((await db.doc(`competitions/${cidB}/cheer/count`).get()).get('n')).toEqual({ en_b1: 2 });
  });

  it('沒有投票 → purgeCheers 回 0、不丟錯', async () => {
    const r = await purgeCheers(makeDeps(0), 'nobody', { dryRun: false });
    expect(r).toBe(0);
  });

  it('重跑 → 同一 uid 呼叫兩次 purgeCheers，第二次回 0', async () => {
    const db = adminDb();
    const cid = makeCid(10);
    await db.doc(`competitions/${cid}/cheerers/${TESTER.uid}`).set({ u: TESTER.uid, ids: ['en_x'] });

    const r1 = await purgeCheers(makeDeps(0), TESTER.uid, { dryRun: false });
    expect(r1).toBe(1);
    const r2 = await purgeCheers(makeDeps(0), TESTER.uid, { dryRun: false });
    expect(r2).toBe(0);
  });

  it('dryRun → 回筆數且文件仍在；buildDryRunSummary collections 含 cheerers delete', async () => {
    const db = adminDb();
    const cid = makeCid(20);
    await db.doc(`competitions/${cid}/cheerers/${TESTER.uid}`).set({ u: TESTER.uid, ids: ['en_y'] });

    const count = await purgeCheers(makeDeps(0), TESTER.uid, { dryRun: true });
    expect(count).toBe(1);
    expect((await db.doc(`competitions/${cid}/cheerers/${TESTER.uid}`).get()).exists).toBe(true);

    const summary = await buildDryRunSummary(makeDeps(0), TESTER.uid, 'test');
    const hit = summary.collections.find(c => c.path === 'competitions/*/cheerers' && c.op === 'delete');
    expect(hit).toBeDefined();
    expect(hit!.count).toBe(1);
  });

  it('超過一頁（205 份）→ purgeCheers 回 205 且全部刪光', async () => {
    const db = adminDb();
    const uid = TESTER.uid;
    const b = db.batch();
    for (let i = 0; i < 205; i += 1) {
      const cid = makeCid(i);
      b.set(db.doc(`competitions/${cid}/cheerers/${uid}`), { u: uid, ids: [`en_${String(i).padStart(6, '0')}`] });
    }
    await b.commit();

    const r = await purgeCheers(makeDeps(0), uid, { dryRun: false });
    expect(r).toBe(205);

    for (let i = 0; i < 205; i += 1) {
      const cid = makeCid(i);
      expect((await db.doc(`competitions/${cid}/cheerers/${uid}`).get()).exists).toBe(false);
    }
  });

  it('刪除賽事會一併刪掉子集合 → cheer/count 與兩份 cheerers 都不存在', async () => {
    const { cid } = await ok<{ cid: string }>(call(handleCpHost, TESTER, createInput()));
    const db = adminDb();
    await db.doc(`competitions/${cid}/cheer/count`).set({ n: { en_a: 1 } });
    await db.doc(`competitions/${cid}/cheerers/${TESTER.uid}`).set({ u: TESTER.uid, ids: ['en_a'] });
    await db.doc(`competitions/${cid}/cheerers/${STRANGER.uid}`).set({ u: STRANGER.uid, ids: ['en_b'] });

    await ok(call(handleCpHost, TESTER, { action: 'delete', cid }));

    expect((await db.doc(`competitions/${cid}/cheer/count`).get()).exists).toBe(false);
    expect((await db.doc(`competitions/${cid}/cheerers/${TESTER.uid}`).get()).exists).toBe(false);
    expect((await db.doc(`competitions/${cid}/cheerers/${STRANGER.uid}`).get()).exists).toBe(false);
  });
});
