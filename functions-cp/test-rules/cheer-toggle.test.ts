/**
 * 參賽隊伍支持「再點一次收回」Rules 測試（asia-main）。
 * 出處：站長 12-10 18:24「再點一次就回收愛心」；顧問 §3.1604（b 案：過渡期新舊格式並存、第一次升級不受冷卻）。
 * 新格式＝cheerers 帶 t（這次動到的 id）與 at（＝request.time）；舊格式＝0.20261210l 前端只寫 u、ids。全部代號。
 */
import { afterAll, beforeAll, describe, it } from 'vitest';
import { deleteField, doc, writeBatch, increment, arrayUnion, arrayRemove, serverTimestamp, type Firestore } from 'firebase/firestore';
import { loadRules, clearDb, adminDb, clientDb, closeClients, assertSucceeds, assertFails, ago } from './_harness.js';
import { compDoc } from './_fixtures.js';

const MAIN = 'cp_' + 'M'.repeat(20);
const ENDED = 'cp_' + 'E'.repeat(20);
const HIDDEN = 'cp_' + 'H'.repeat(20);
const DELETING = 'cp_' + 'L'.repeat(20);
const OLD = new Date(Date.now() - 60_000);

async function seed(cid: string, over: Record<string, unknown> = {}) {
  const db = adminDb(); const b = db.batch();
  b.set(db.doc(`competitions/${cid}`), compDoc(over));
  for (const [id, st] of [['en_a', 'approved'], ['en_b', 'approved'], ['en_rej', 'rejected']] as const) {
    b.set(db.doc(`competitions/${cid}/entries/${id}`), { status: st, dvId: 'dv_1', teamId: 'c', name: '隊' });
  }
  await b.commit();
}
async function state(cid: string, uid: string, ids: string[], n: Record<string, number>) {
  const db = adminDb();
  await db.doc(`competitions/${cid}/cheerers/${uid}`).set({ u: uid, ids, t: ids[0] ?? 'en_a', at: OLD });
  await db.doc(`competitions/${cid}/cheer/count`).set({ n });
}
function r(db: Firestore, cid: string, uid: string) {
  return { c: doc(db, `competitions/${cid}/cheerers/${uid}`), n: doc(db, `competitions/${cid}/cheer/count`) };
}
const at = () => ({ at: serverTimestamp() });
async function add(db: Firestore, cid: string, uid: string, k: string, first: boolean, d = 1) {
  const { c, n } = r(db, cid, uid); const wb = writeBatch(db);
  if (first) wb.set(c, { u: uid, ids: [k], t: k, ...at() }); else wb.update(c, { ids: arrayUnion(k), t: k, ...at() });
  wb.set(n, { n: { [k]: increment(d) } }, { merge: true }); await wb.commit();
}
async function remove(db: Firestore, cid: string, uid: string, k: string, d = -1, docUid = uid) {
  const { c, n } = r(db, cid, docUid); const wb = writeBatch(db);
  wb.update(c, { ids: arrayRemove(k), t: k, ...at() });
  wb.set(n, { n: { [k]: increment(d) } }, { merge: true }); await wb.commit();
}

beforeAll(async () => { await loadRules(); await clearDb(); await seed(MAIN); await seed(ENDED, { endedAt: ago(60) }); await seed(HIDDEN, { hidden: true }); await seed(DELETING, { hidden: true, deletingAt: ago(10) }); });
afterAll(async () => { await closeClients(); });

describe('收回版：允許', () => {
  it('第一次新增', async () => { await assertSucceeds(add(clientDb({ uid: 'u1' }), MAIN, 'u1', 'en_a', true)); });
  it('第二隊新增', async () => { await state(MAIN, 'u2', ['en_a'], { en_a: 1 }); await assertSucceeds(add(clientDb({ uid: 'u2' }), MAIN, 'u2', 'en_b', false)); });
  it('收回（收到空陣列）', async () => { await state(MAIN, 'u3', ['en_a'], { en_a: 3 }); await assertSucceeds(remove(clientDb({ uid: 'u3' }), MAIN, 'u3', 'en_a')); });
  it('收回後計數到 0 保留鍵', async () => { await state(MAIN, 'u4', ['en_a', 'en_b'], { en_a: 1, en_b: 1 }); await assertSucceeds(remove(clientDb({ uid: 'u4' }), MAIN, 'u4', 'en_b')); });
  it('收回後再新增', async () => { await state(MAIN, 'u5', [], { en_a: 0 }); await assertSucceeds(add(clientDb({ uid: 'u5' }), MAIN, 'u5', 'en_a', false)); });
  it('隊伍改成被拒後仍可收回', async () => { await state(MAIN, 'u6', ['en_rej'], { en_rej: 1 }); await assertSucceeds(remove(clientDb({ uid: 'u6' }), MAIN, 'u6', 'en_rej')); });
});
describe('收回版：拒絕', () => {
  it('收回沒投過的隊', async () => { await state(MAIN, 'x1', ['en_a'], { en_a: 1, en_b: 1 }); await assertFails(remove(clientDb({ uid: 'x1' }), MAIN, 'x1', 'en_b')); });
  it('收回別人的票', async () => { await state(MAIN, 'x2', ['en_a'], { en_a: 1 }); await assertFails(remove(clientDb({ uid: 'x9' }), MAIN, 'x9', 'en_a', -1, 'x2')); });
  it('計數變負數', async () => { await state(MAIN, 'x3', ['en_a'], { en_a: 0 }); await assertFails(remove(clientDb({ uid: 'x3' }), MAIN, 'x3', 'en_a')); });
  it('收回但計數 −2', async () => { await state(MAIN, 'x4', ['en_a'], { en_a: 5 }); await assertFails(remove(clientDb({ uid: 'x4' }), MAIN, 'x4', 'en_a', -2)); });
  it('收回但計數 +1', async () => { await state(MAIN, 'x5', ['en_a'], { en_a: 5 }); await assertFails(remove(clientDb({ uid: 'x5' }), MAIN, 'x5', 'en_a', 1)); });
  it('只寫 cheerers 收回', async () => {
    await state(MAIN, 'x6', ['en_a'], { en_a: 5 }); const db = clientDb({ uid: 'x6' }); const { c } = r(db, MAIN, 'x6'); const wb = writeBatch(db);
    wb.update(c, { ids: arrayRemove('en_a'), t: 'en_a', ...at() }); await assertFails(wb.commit());
  });
  it('只寫 count −1', async () => {
    await state(MAIN, 'x7', ['en_a'], { en_a: 5 }); const db = clientDb({ uid: 'x7' }); const { n } = r(db, MAIN, 'x7'); const wb = writeBatch(db);
    wb.set(n, { n: { en_a: increment(-1) } }, { merge: true }); await assertFails(wb.commit());
  });
  it('t 和實際收回的 id 不同', async () => {
    await state(MAIN, 'x8', ['en_a', 'en_b'], { en_a: 5, en_b: 5 }); const db = clientDb({ uid: 'x8' }); const { c, n } = r(db, MAIN, 'x8'); const wb = writeBatch(db);
    wb.update(c, { ids: arrayRemove('en_a'), t: 'en_b', ...at() }); wb.set(n, { n: { en_b: increment(-1) } }, { merge: true }); await assertFails(wb.commit());
  });
  it('一次收回兩隊', async () => {
    await state(MAIN, 'x10', ['en_a', 'en_b'], { en_a: 5, en_b: 5 }); const db = clientDb({ uid: 'x10' }); const { c, n } = r(db, MAIN, 'x10'); const wb = writeBatch(db);
    wb.update(c, { ids: [], t: 'en_a', ...at() }); wb.set(n, { n: { en_a: increment(-1) } }, { merge: true }); await assertFails(wb.commit());
  });
  it('已結束的賽事收回', async () => { await state(ENDED, 'x11', ['en_a'], { en_a: 1 }); await assertFails(remove(clientDb({ uid: 'x11' }), ENDED, 'x11', 'en_a')); });
  it('刪除 cheerers 文件', async () => {
    await state(MAIN, 'x12', [], { en_a: 0 }); const db = clientDb({ uid: 'x12' }); const wb = writeBatch(db); wb.delete(r(db, MAIN, 'x12').c); await assertFails(wb.commit());
  });
  it('重複新增已投的隊', async () => { await state(MAIN, 'x13', ['en_a'], { en_a: 1 }); await assertFails(add(clientDb({ uid: 'x13' }), MAIN, 'x13', 'en_a', false)); });
  it('冷卻 2 秒內再按', async () => {
    const db = clientDb({ uid: 'x14' }); await assertSucceeds(add(db, MAIN, 'x14', 'en_a', true)); await assertFails(remove(db, MAIN, 'x14', 'en_a'));
  });
});

async function stateOld(cid: string, uid: string, ids: string[], n: Record<string, number>) {
  const db = adminDb();
  await db.doc(`competitions/${cid}/cheerers/${uid}`).set({ u: uid, ids });
  await db.doc(`competitions/${cid}/cheer/count`).set({ n });
}
async function legacyAdd(db: Firestore, cid: string, uid: string, k: string, first: boolean, d = 1) {
  const { c, n } = r(db, cid, uid); const wb = writeBatch(db);
  if (first) wb.set(c, { u: uid, ids: [k] }); else wb.update(c, { ids: arrayUnion(k) });
  wb.set(n, { n: { [k]: increment(d) } }, { merge: true }); await wb.commit();
}
describe('過渡期：舊格式文件與舊版前端', () => {
  it('舊格式文件 → 新格式新增（補上 t、at）', async () => { await stateOld(MAIN, 'o1', ['en_a'], { en_a: 1 }); await assertSucceeds(add(clientDb({ uid: 'o1' }), MAIN, 'o1', 'en_b', false)); });
  it('舊格式文件 → 新格式收回（第一次更新沒有 at，不受冷卻）', async () => { await stateOld(MAIN, 'o2', ['en_a'], { en_a: 1 }); await assertSucceeds(remove(clientDb({ uid: 'o2' }), MAIN, 'o2', 'en_a')); });
  it('舊版前端第一次支持（建立舊格式）', async () => { await assertSucceeds(legacyAdd(clientDb({ uid: 'o3' }), MAIN, 'o3', 'en_a', true)); });
  it('舊版前端在舊格式文件上新增', async () => { await stateOld(MAIN, 'o4', ['en_a'], { en_a: 1 }); await assertSucceeds(legacyAdd(clientDb({ uid: 'o4' }), MAIN, 'o4', 'en_b', false)); });
  it('舊版前端在已升級文件（有 t、at）上新增', async () => { await state(MAIN, 'o5', ['en_a'], { en_a: 1 }); await assertSucceeds(legacyAdd(clientDb({ uid: 'o5' }), MAIN, 'o5', 'en_b', false)); });
  it('舊版前端在已升級文件上新增，最後收回過的隊是 t，新增別隊不會被誤判', async () => {
    const db = adminDb();
    await db.doc(`competitions/${MAIN}/cheerers/o6`).set({ u: 'o6', ids: [], t: 'en_a', at: OLD });
    await db.doc(`competitions/${MAIN}/cheer/count`).set({ n: { en_a: 0 } });
    await assertSucceeds(legacyAdd(clientDb({ uid: 'o6' }), MAIN, 'o6', 'en_b', false));
  });
  it('舊格式寫法不能收回（ids 變少、沒動 at）', async () => {
    await stateOld(MAIN, 'p1', ['en_a'], { en_a: 3 }); const db = clientDb({ uid: 'p1' }); const { c, n } = r(db, MAIN, 'p1'); const wb = writeBatch(db);
    wb.update(c, { ids: arrayRemove('en_a') }); wb.set(n, { n: { en_a: increment(-1) } }, { merge: true }); await assertFails(wb.commit());
  });
  it('舊格式寫法偷改 t 要拒', async () => {
    await state(MAIN, 'p2', ['en_a'], { en_a: 1, en_b: 0 }); const db = clientDb({ uid: 'p2' }); const { c, n } = r(db, MAIN, 'p2'); const wb = writeBatch(db);
    wb.update(c, { ids: arrayUnion('en_b'), t: 'en_b' }); wb.set(n, { n: { en_b: increment(1) } }, { merge: true }); await assertFails(wb.commit());
  });
  it('舊格式新增但計數 +2 要拒', async () => { await stateOld(MAIN, 'p3', ['en_a'], { en_a: 1 }); await assertFails(legacyAdd(clientDb({ uid: 'p3' }), MAIN, 'p3', 'en_b', false, 2)); });
  it('舊格式新增已投的隊要拒', async () => { await stateOld(MAIN, 'p4', ['en_a'], { en_a: 1 }); await assertFails(legacyAdd(clientDb({ uid: 'p4' }), MAIN, 'p4', 'en_a', false)); });
  it('舊格式建立時夾帶 t 要拒', async () => {
    const db = clientDb({ uid: 'p5' }); const { c, n } = r(db, MAIN, 'p5'); const wb = writeBatch(db);
    wb.set(c, { u: 'p5', ids: ['en_a'], t: 'en_a' }); wb.set(n, { n: { en_a: increment(1) } }, { merge: true }); await assertFails(wb.commit());
  });
  it('at 不是寫入時間要拒', async () => {
    await stateOld(MAIN, 'p6', ['en_a'], { en_a: 1 }); const db = clientDb({ uid: 'p6' }); const { c, n } = r(db, MAIN, 'p6'); const wb = writeBatch(db);
    wb.update(c, { ids: arrayUnion('en_b'), t: 'en_b', at: new Date(Date.now() + 60_000) }); wb.set(n, { n: { en_b: increment(1) } }, { merge: true }); await assertFails(wb.commit());
  });
  it('已結束賽事：舊格式新增也拒', async () => { await stateOld(ENDED, 'p7', ['en_a'], { en_a: 1 }); await assertFails(legacyAdd(clientDb({ uid: 'p7' }), ENDED, 'p7', 'en_b', false)); });
});

async function stateAt(cid: string, uid: string, ids: string[], n: Record<string, number>, atMs: number) {
  const db = adminDb();
  await db.doc(`competitions/${cid}/cheerers/${uid}`).set({ u: uid, ids, t: ids[0] ?? 'en_a', at: new Date(atMs) });
  await db.doc(`competitions/${cid}/cheer/count`).set({ n });
}
describe('顧問 §3.1604 補充清單', () => {
  it('下架的賽事收回要拒', async () => { await state(HIDDEN, 'q1', ['en_a'], { en_a: 1 }); await assertFails(remove(clientDb({ uid: 'q1' }), HIDDEN, 'q1', 'en_a')); });
  it('刪除中的賽事收回要拒', async () => { await state(DELETING, 'q2', ['en_a'], { en_a: 1 }); await assertFails(remove(clientDb({ uid: 'q2' }), DELETING, 'q2', 'en_a')); });
  it('上次寫入 1 秒前（冷卻內）要拒', async () => { await stateAt(MAIN, 'q3', ['en_a'], { en_a: 1 }, Date.now() - 1000); await assertFails(remove(clientDb({ uid: 'q3' }), MAIN, 'q3', 'en_a')); });
  it('上次寫入 3 秒前（冷卻已過）可以', async () => { await stateAt(MAIN, 'q4', ['en_a'], { en_a: 1 }, Date.now() - 3000); await assertSucceeds(remove(clientDb({ uid: 'q4' }), MAIN, 'q4', 'en_a')); });
  it('收回 A 但計數扣到 B 要拒', async () => {
    await state(MAIN, 'q5', ['en_a', 'en_b'], { en_a: 5, en_b: 5 }); const db = clientDb({ uid: 'q5' }); const { c, n } = r(db, MAIN, 'q5'); const wb = writeBatch(db);
    wb.update(c, { ids: arrayRemove('en_a'), t: 'en_a', ...at() }); wb.set(n, { n: { en_b: increment(-1) } }, { merge: true }); await assertFails(wb.commit());
  });
  it('同一批加 A、減 B 要拒', async () => {
    await state(MAIN, 'q6', ['en_b'], { en_a: 1, en_b: 5 }); const db = clientDb({ uid: 'q6' }); const { c, n } = r(db, MAIN, 'q6'); const wb = writeBatch(db);
    wb.update(c, { ids: ['en_a'], t: 'en_a', ...at() }); wb.set(n, { n: { en_a: increment(1), en_b: increment(-1) } }, { merge: true }); await assertFails(wb.commit());
  });
  it('新格式 t 不是字串要拒', async () => {
    await state(MAIN, 'q7', [], { en_a: 0 }); const db = clientDb({ uid: 'q7' }); const { c, n } = r(db, MAIN, 'q7'); const wb = writeBatch(db);
    wb.update(c, { ids: arrayUnion('en_a'), t: 7, ...at() }); wb.set(n, { n: { en_a: increment(1) } }, { merge: true }); await assertFails(wb.commit());
  });
  it('新格式 t 超過 64 字要拒（收回路徑不查隊伍，靠長度限制）', async () => {
    const long = 'e'.repeat(65);
    const a = adminDb();
    await a.doc(`competitions/${MAIN}/cheerers/q8`).set({ u: 'q8', ids: [long], t: long, at: OLD });
    await a.doc(`competitions/${MAIN}/cheer/count`).set({ n: { [long]: 1 } });
    await assertFails(remove(clientDb({ uid: 'q8' }), MAIN, 'q8', long));
  });
  it('新格式 at 不是時間戳要拒', async () => {
    await stateOld(MAIN, 'q9', ['en_a'], { en_a: 1 }); const db = clientDb({ uid: 'q9' }); const { c, n } = r(db, MAIN, 'q9'); const wb = writeBatch(db);
    wb.update(c, { ids: arrayUnion('en_b'), t: 'en_b', at: 'now' }); wb.set(n, { n: { en_b: increment(1) } }, { merge: true }); await assertFails(wb.commit());
  });
  it('舊格式寫入不能改 at（只動 ids 以外的 at 會被當新格式，at 不等於寫入時間就拒）', async () => {
    await stateOld(MAIN, 'q10', ['en_a'], { en_a: 1 }); const db = clientDb({ uid: 'q10' }); const { c, n } = r(db, MAIN, 'q10'); const wb = writeBatch(db);
    wb.update(c, { ids: arrayUnion('en_b'), at: OLD }); wb.set(n, { n: { en_b: increment(1) } }, { merge: true }); await assertFails(wb.commit());
  });
  it('退出的隊仍可收回', async () => {
    const a = adminDb(); await a.doc(`competitions/${MAIN}/entries/en_wd`).set({ status: 'withdrawn', dvId: 'dv_1', teamId: 'c', name: '隊' });
    await state(MAIN, 'q11', ['en_wd'], { en_wd: 2 }); await assertSucceeds(remove(clientDb({ uid: 'q11' }), MAIN, 'q11', 'en_wd'));
  });
});

describe('Opus 逐行審 F1、F3 補案', () => {
  it('F1 收回時用明確清單夾帶重複 id（[a,b,c]→[a,a]、t=c）要拒', async () => {
    await state(MAIN, 'r1', ['en_a', 'en_b', 'en_c'], { en_a: 1, en_b: 1, en_c: 1 });
    const db = clientDb({ uid: 'r1' }); const { c, n } = r(db, MAIN, 'r1'); const wb = writeBatch(db);
    wb.update(c, { ids: ['en_a', 'en_a'], t: 'en_c', ...at() }); wb.set(n, { n: { en_c: increment(-1) } }, { merge: true });
    await assertFails(wb.commit());
  });
  it('F1 既有重複時新增夾帶別隊（[a,a]→[a,b,c]、t=b）要拒', async () => {
    const a = adminDb();
    await a.doc(`competitions/${MAIN}/cheerers/r2`).set({ u: 'r2', ids: ['en_a', 'en_a'], t: 'en_a', at: OLD });
    await a.doc(`competitions/${MAIN}/cheer/count`).set({ n: { en_a: 1, en_b: 1, en_c: 1 } });
    const db = clientDb({ uid: 'r2' }); const { c, n } = r(db, MAIN, 'r2'); const wb = writeBatch(db);
    wb.update(c, { ids: ['en_a', 'en_b', 'en_c'], t: 'en_b', ...at() }); wb.set(n, { n: { en_b: increment(1) } }, { merge: true });
    await assertFails(wb.commit());
  });
  it('F3 新格式建立時 t 和加入的 id 不同要拒', async () => {
    const db = clientDb({ uid: 'r3' }); const { c, n } = r(db, MAIN, 'r3'); const wb = writeBatch(db);
    wb.set(c, { u: 'r3', ids: ['en_a'], t: 'en_b', ...at() }); wb.set(n, { n: { en_b: increment(1) } }, { merge: true });
    await assertFails(wb.commit());
  });
  it('F3 新格式新增被拒的隊要拒', async () => { await state(MAIN, 'r4', [], { en_a: 0 }); await assertFails(add(clientDb({ uid: 'r4' }), MAIN, 'r4', 'en_rej', false)); });
  it('F3 下架的賽事新格式新增要拒', async () => { await assertFails(add(clientDb({ uid: 'r5' }), HIDDEN, 'r5', 'en_a', true)); });
  it('F3 刪除中的賽事新格式新增要拒', async () => { await assertFails(add(clientDb({ uid: 'r6' }), DELETING, 'r6', 'en_a', true)); });
  it('F3 已升級文件把 at 刪掉要拒', async () => {
    await state(MAIN, 'r7', ['en_a'], { en_a: 1, en_b: 0 }); const db = clientDb({ uid: 'r7' }); const { c, n } = r(db, MAIN, 'r7'); const wb = writeBatch(db);
    wb.update(c, { ids: arrayUnion('en_b'), t: 'en_b', at: deleteField() }); wb.set(n, { n: { en_b: increment(1) } }, { merge: true });
    await assertFails(wb.commit());
  });
});

