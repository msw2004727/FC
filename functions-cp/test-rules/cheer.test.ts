/**
 * 參賽隊伍支持（cheer）Rules 測試 — asia-main 具名庫
 * 出處：站長 12-10 指示；顧問 §3.1588。
 * 對應 firestore.asia-main.rules 新增的共用函式 cheer* 與 /cheer、/cheerers 子集合規則。
 * 全部代號；不涉真實 uid／email／專案 id。
 * 收回版（顧問 §3.1604）上線後，本檔的寫法等於舊版前端（0.20261210l，只寫 u、ids）的過渡期路徑；收回與新格式見 cheer-toggle.test.ts。
 */
import { afterAll, beforeAll, describe, it } from 'vitest';
import { initializeApp as fbInit, deleteApp as fbDelete, type FirebaseApp } from 'firebase/app';
import {
  getFirestore as fbGetFirestore,
  connectFirestoreEmulator as fbConnect,
  terminate as fbTerminate,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  setDoc,
  writeBatch,
  arrayUnion,
  increment,
  type Firestore
} from 'firebase/firestore';
import {
  PROJECT,
  DB,
  loadRules,
  clearDb,
  adminDb,
  clientDb,
  closeClients,
  assertSucceeds,
  assertFails,
  ago
} from './_harness.js';
import { compDoc } from './_fixtures.js';

const HOST_PORT = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8382';
const [HOST, PORT_S] = HOST_PORT.split(':');
const PORT = Number(PORT_S);

const MAIN = 'cp_' + 'M'.repeat(20);
const DRAFT = 'cp_' + 'D'.repeat(20);
const HIDDEN = 'cp_' + 'H'.repeat(20);
const DELETING = 'cp_' + 'L'.repeat(20);
const DELONLY = 'cp_' + 'N'.repeat(20);
const INTERNAL = 'cp_' + 'I'.repeat(20);
const CANCELLED = 'cp_' + 'C'.repeat(20);
const ENDED = 'cp_' + 'E'.repeat(20);
const POSTPONED = 'cp_' + 'P'.repeat(20);
const LIMIT = 'cp_' + 'Z'.repeat(20);

async function seedComp(cid: string, over: Record<string, unknown> = {}): Promise<void> {
  const db = adminDb();
  const b = db.batch();
  b.set(db.doc(`competitions/${cid}`), compDoc(over));
  for (const [id, status] of [
    ['en_ok', 'approved'],
    ['en_ok2', 'approved'],
    ['en_ok3', 'approved'],
    ['en_pend', 'pending'],
    ['en_rej', 'rejected'],
    ['en_wd', 'withdrawn']
  ] as const) {
    b.set(db.doc(`competitions/${cid}/entries/${id}`), {
      status, dvId: 'dv_1', teamId: 'club_x', name: '隊'
    });
  }
  await b.commit();
}

async function seedAll(): Promise<void> {
  await seedComp(MAIN);
  await seedComp(DRAFT, { status: 'draft' });
  await seedComp(HIDDEN, { hidden: true });
  await seedComp(DELETING, { hidden: true, deletingAt: ago(10) });
  await seedComp(DELONLY, { deletingAt: ago(10) });
  await seedComp(INTERNAL, { visibility: 'internal' });
  await seedComp(CANCELLED, { status: 'cancelled' });
  await seedComp(ENDED, { endedAt: ago(60) });
  await seedComp(POSTPONED, { status: 'postponed' });

  const db = adminDb();
  const b = db.batch();
  b.set(db.doc(`competitions/${LIMIT}`), compDoc());
  for (let i = 1; i <= 129; i++) {
    b.set(db.doc(`competitions/${LIMIT}/entries/en_${i}`), {
      status: 'approved', dvId: 'dv_1', teamId: 'club_x', name: '隊'
    });
  }
  const ids: string[] = [];
  const n: Record<string, number> = {};
  for (let i = 1; i <= 127; i++) { ids.push(`en_${i}`); n[`en_${i}`] = 1; }
  b.set(db.doc(`competitions/${LIMIT}/cheerers/u_limit`), { u: 'u_limit', ids });
  b.set(db.doc(`competitions/${LIMIT}/cheer/count`), { n });
  await b.commit();
}

async function resetCheer(cid: string): Promise<void> {
  const db = adminDb();
  await db.doc(`competitions/${cid}/cheer/count`).delete();
  const snap = await db.collection(`competitions/${cid}/cheerers`).get();
  if (snap.empty) return;
  const b = db.batch();
  snap.forEach(d => b.delete(d.ref));
  await b.commit();
}

async function ensureReadState(): Promise<void> {
  const db = adminDb();
  await db.doc(`competitions/${MAIN}/cheer/count`).set({ n: {} });
  await db.doc(`competitions/${MAIN}/cheerers/u_main`).set({ u: 'u_main', ids: [] });
  await db.doc(`competitions/${MAIN}/cheerers/u_other`).set({ u: 'u_other', ids: [] });
}

function refs(db: Firestore, cid: string, uid: string) {
  return {
    cheerer: doc(db, `competitions/${cid}/cheerers/${uid}`),
    count: doc(db, `competitions/${cid}/cheer/count`)
  };
}

async function voteCreate(db: Firestore, cid: string, uid: string, k: string): Promise<void> {
  const { cheerer, count } = refs(db, cid, uid);
  const wb = writeBatch(db);
  wb.set(cheerer, { u: uid, ids: [k] });
  wb.set(count, { n: { [k]: increment(1) } }, { merge: true });
  await wb.commit();
}

async function voteUpdate(db: Firestore, cid: string, uid: string, k: string): Promise<void> {
  const { cheerer, count } = refs(db, cid, uid);
  const wb = writeBatch(db);
  wb.update(cheerer, { ids: arrayUnion(k) });
  wb.set(count, { n: { [k]: increment(1) } }, { merge: true });
  await wb.commit();
}

let anonApp: FirebaseApp | null = null;
let anonDb: Firestore | null = null;
function getAnonDb(): Firestore {
  if (anonDb) return anonDb;
  anonApp = fbInit({ projectId: PROJECT, apiKey: 'fake-api-key' }, 'cheer-anon');
  anonDb = fbGetFirestore(anonApp, DB);
  fbConnect(anonDb, HOST, PORT, {
    mockUserToken: {
      sub: 'anon1',
      user_id: 'anon1',
      firebase: { sign_in_provider: 'anonymous' }
    }
  });
  return anonDb;
}

beforeAll(async () => {
  await loadRules();
  await clearDb();
  await seedAll();
});

afterAll(async () => {
  await closeClients();
  if (anonDb) { await fbTerminate(anonDb).catch(() => {}); anonDb = null; }
  if (anonApp) { await fbDelete(anonApp).catch(() => {}); anonApp = null; }
  await clearDb();
});

describe('第 1 點：讀取', () => {
  it('本人可 get 自己的 cheerers', async () => {
    await ensureReadState();
    const db = clientDb({ uid: 'u_main' });
    await assertSucceeds(getDoc(doc(db, `competitions/${MAIN}/cheerers/u_main`)));
  });
  it('任何人（含未登入）可 get 公開賽事的 count', async () => {
    await ensureReadState();
    const guest = clientDb(null);
    await assertSucceeds(getDoc(doc(guest, `competitions/${MAIN}/cheer/count`)));
    const member = clientDb({ uid: 'u_main' });
    await assertSucceeds(getDoc(doc(member, `competitions/${MAIN}/cheer/count`)));
  });
  it('不可讀別人的 cheerers', async () => {
    await ensureReadState();
    const db = clientDb({ uid: 'u_main' });
    await assertFails(getDoc(doc(db, `competitions/${MAIN}/cheerers/u_other`)));
  });
  it('不可 list cheerers', async () => {
    await ensureReadState();
    const db = clientDb({ uid: 'u_main' });
    await assertFails(getDocs(collection(db, `competitions/${MAIN}/cheerers`)));
  });
  it('不可 list cheer', async () => {
    await ensureReadState();
    const db = clientDb({ uid: 'u_main' });
    await assertFails(getDocs(collection(db, `competitions/${MAIN}/cheer`)));
  });
});

describe('第 2 點：cheerers 寫入形狀', () => {
  it('第一次 create {u, ids:[k]}，之後 update 多一個 id（允許）', async () => {
    await resetCheer(MAIN);
    const db = clientDb({ uid: 'u_c1' });
    await assertSucceeds(voteCreate(db, MAIN, 'u_c1', 'en_ok'));
    await assertSucceeds(voteUpdate(db, MAIN, 'u_c1', 'en_ok2'));
  });
  it('移除一個 id 要拒', async () => {
    await resetCheer(MAIN);
    const a = adminDb();
    await a.doc(`competitions/${MAIN}/cheerers/u_r1`).set({ u: 'u_r1', ids: ['en_ok', 'en_ok2'] });
    await a.doc(`competitions/${MAIN}/cheer/count`).set({ n: { en_ok: 1, en_ok2: 1 } });
    const db = clientDb({ uid: 'u_r1' });
    await assertFails(setDoc(doc(db, `competitions/${MAIN}/cheerers/u_r1`), { u: 'u_r1', ids: ['en_ok'] }));
  });
  it('換掉一個 id 要拒', async () => {
    await resetCheer(MAIN);
    const a = adminDb();
    await a.doc(`competitions/${MAIN}/cheerers/u_r2`).set({ u: 'u_r2', ids: ['en_ok', 'en_ok2'] });
    await a.doc(`competitions/${MAIN}/cheer/count`).set({ n: { en_ok: 1, en_ok2: 1 } });
    const db = clientDb({ uid: 'u_r2' });
    await assertFails(setDoc(doc(db, `competitions/${MAIN}/cheerers/u_r2`), { u: 'u_r2', ids: ['en_ok', 'en_ok3'] }));
  });
  it('一次加兩個要拒', async () => {
    await resetCheer(MAIN);
    const a = adminDb();
    await a.doc(`competitions/${MAIN}/cheerers/u_r3`).set({ u: 'u_r3', ids: ['en_ok'] });
    await a.doc(`competitions/${MAIN}/cheer/count`).set({ n: { en_ok: 1 } });
    const db = clientDb({ uid: 'u_r3' });
    await assertFails(setDoc(doc(db, `competitions/${MAIN}/cheerers/u_r3`), { u: 'u_r3', ids: ['en_ok', 'en_ok2', 'en_ok3'] }));
  });
  it('doc id ≠ auth.uid 要拒', async () => {
    await resetCheer(MAIN);
    const db = clientDb({ uid: 'u_main2' });
    const wb = writeBatch(db);
    wb.set(doc(db, `competitions/${MAIN}/cheerers/u_alien`), { u: 'u_main2', ids: ['en_ok'] });
    wb.set(doc(db, `competitions/${MAIN}/cheer/count`), { n: { en_ok: increment(1) } }, { merge: true });
    await assertFails(wb.commit());
  });
  it('u ≠ auth.uid 要拒', async () => {
    await resetCheer(MAIN);
    const db = clientDb({ uid: 'u_main2' });
    const wb = writeBatch(db);
    wb.set(doc(db, `competitions/${MAIN}/cheerers/u_main2`), { u: 'u_other2', ids: ['en_ok'] });
    wb.set(doc(db, `competitions/${MAIN}/cheer/count`), { n: { en_ok: increment(1) } }, { merge: true });
    await assertFails(wb.commit());
  });
  it('多一個欄位要拒', async () => {
    await resetCheer(MAIN);
    const db = clientDb({ uid: 'u_extra' });
    const wb = writeBatch(db);
    wb.set(doc(db, `competitions/${MAIN}/cheerers/u_extra`), { u: 'u_extra', ids: ['en_ok'], extra: 1 });
    wb.set(doc(db, `competitions/${MAIN}/cheer/count`), { n: { en_ok: increment(1) } }, { merge: true });
    await assertFails(wb.commit());
  });
  it('更新時改 u 要拒', async () => {
    await resetCheer(MAIN);
    const a = adminDb();
    await a.doc(`competitions/${MAIN}/cheerers/u_chg`).set({ u: 'u_chg', ids: ['en_ok'] });
    await a.doc(`competitions/${MAIN}/cheer/count`).set({ n: { en_ok: 1 } });
    const db = clientDb({ uid: 'u_chg' });
    const wb = writeBatch(db);
    wb.set(doc(db, `competitions/${MAIN}/cheerers/u_chg`), { u: 'u_chg2', ids: ['en_ok', 'en_ok2'] });
    wb.set(doc(db, `competitions/${MAIN}/cheer/count`), { n: { en_ok2: increment(1) } }, { merge: true });
    await assertFails(wb.commit());
  });
});

describe('第 3 點：count 形狀', () => {
  it('count 不存在時 create {n:{k:1}}（允許）', async () => {
    await resetCheer(MAIN);
    const db = clientDb({ uid: 'u_c3a' });
    await assertSucceeds(voteCreate(db, MAIN, 'u_c3a', 'en_ok'));
  });
  it('count 已存在時舊鍵 +1（允許）', async () => {
    await resetCheer(MAIN);
    await adminDb().doc(`competitions/${MAIN}/cheer/count`).set({ n: { en_ok: 1 } });
    const db = clientDb({ uid: 'u_c3b' });
    await assertSucceeds(voteCreate(db, MAIN, 'u_c3b', 'en_ok'));
  });
  it('count 已存在時新增新鍵為 1（允許）', async () => {
    await resetCheer(MAIN);
    await adminDb().doc(`competitions/${MAIN}/cheer/count`).set({ n: { en_ok2: 1 } });
    const db = clientDb({ uid: 'u_c3c' });
    await assertSucceeds(voteCreate(db, MAIN, 'u_c3c', 'en_ok'));
  });
  it('+2 要拒', async () => {
    await resetCheer(MAIN);
    const db = clientDb({ uid: 'u_c3d' });
    const wb = writeBatch(db);
    wb.set(doc(db, `competitions/${MAIN}/cheerers/u_c3d`), { u: 'u_c3d', ids: ['en_ok'] });
    wb.set(doc(db, `competitions/${MAIN}/cheer/count`), { n: { en_ok: increment(2) } }, { merge: true });
    await assertFails(wb.commit());
  });
  it('新鍵為 2 要拒', async () => {
    await resetCheer(MAIN);
    const db = clientDb({ uid: 'u_c3e' });
    const wb = writeBatch(db);
    wb.set(doc(db, `competitions/${MAIN}/cheerers/u_c3e`), { u: 'u_c3e', ids: ['en_ok'] });
    wb.set(doc(db, `competitions/${MAIN}/cheer/count`), { n: { en_ok: 2 } }, { merge: true });
    await assertFails(wb.commit());
  });
  it('同時動兩個鍵要拒', async () => {
    await resetCheer(MAIN);
    const db = clientDb({ uid: 'u_c3f' });
    const wb = writeBatch(db);
    wb.set(doc(db, `competitions/${MAIN}/cheerers/u_c3f`), { u: 'u_c3f', ids: ['en_ok'] });
    wb.set(doc(db, `competitions/${MAIN}/cheer/count`), { n: { en_ok: 1, en_ok2: 1 } }, { merge: true });
    await assertFails(wb.commit());
  });
  it('動其他鍵要拒', async () => {
    await resetCheer(MAIN);
    const db = clientDb({ uid: 'u_c3g' });
    const wb = writeBatch(db);
    wb.set(doc(db, `competitions/${MAIN}/cheerers/u_c3g`), { u: 'u_c3g', ids: ['en_ok'] });
    wb.set(doc(db, `competitions/${MAIN}/cheer/count`), { n: { en_ok2: 1 } }, { merge: true });
    await assertFails(wb.commit());
  });
  it('count 多一個欄位要拒', async () => {
    await resetCheer(MAIN);
    const db = clientDb({ uid: 'u_c3h' });
    const wb = writeBatch(db);
    wb.set(doc(db, `competitions/${MAIN}/cheerers/u_c3h`), { u: 'u_c3h', ids: ['en_ok'] });
    wb.set(doc(db, `competitions/${MAIN}/cheer/count`), { n: { en_ok: 1 }, extra: true }, { merge: true });
    await assertFails(wb.commit());
  });
});

describe('第 4 點：entry 狀態', () => {
  it('k 是已核准的報隊（允許）', async () => {
    await resetCheer(MAIN);
    const db = clientDb({ uid: 'u_e_ok' });
    await assertSucceeds(voteCreate(db, MAIN, 'u_e_ok', 'en_ok'));
  });
  it('pending / rejected / withdrawn / 不存在都要拒', async () => {
    for (const k of ['en_pend', 'en_rej', 'en_wd', 'en_nope']) {
      await resetCheer(MAIN);
      const uid = `u_e_${k}`;
      const db = clientDb({ uid });
      await assertFails(voteCreate(db, MAIN, uid, k));
    }
  });
});

describe('第 5 點：同批綁定', () => {
  it('同一批 count +1 且 cheerers 新增同一個 k（允許）', async () => {
    await resetCheer(MAIN);
    const db = clientDb({ uid: 'u_b1' });
    await assertSucceeds(voteCreate(db, MAIN, 'u_b1', 'en_ok'));
  });
  it('只寫 count 要拒', async () => {
    await resetCheer(MAIN);
    const db = clientDb({ uid: 'u_b2' });
    await assertFails(setDoc(doc(db, `competitions/${MAIN}/cheer/count`), { n: { en_ok: increment(1) } }, { merge: true }));
  });
  it('只寫 cheerers 要拒', async () => {
    await resetCheer(MAIN);
    const db = clientDb({ uid: 'u_b3' });
    await assertFails(setDoc(doc(db, `competitions/${MAIN}/cheerers/u_b3`), { u: 'u_b3', ids: ['en_ok'] }));
  });
  it('count 的鍵跟 cheerers 新增的不一樣要拒', async () => {
    await resetCheer(MAIN);
    const db = clientDb({ uid: 'u_b4' });
    const wb = writeBatch(db);
    wb.set(doc(db, `competitions/${MAIN}/cheerers/u_b4`), { u: 'u_b4', ids: ['en_ok'] });
    wb.set(doc(db, `competitions/${MAIN}/cheer/count`), { n: { en_ok2: increment(1) } }, { merge: true });
    await assertFails(wb.commit());
  });
  it('cheerers 新增的 k 本來就在（重複投票）要拒', async () => {
    await resetCheer(MAIN);
    const a = adminDb();
    await a.doc(`competitions/${MAIN}/cheerers/u_b5`).set({ u: 'u_b5', ids: ['en_ok'] });
    await a.doc(`competitions/${MAIN}/cheer/count`).set({ n: { en_ok: 1 } });
    const db = clientDb({ uid: 'u_b5' });
    const wb = writeBatch(db);
    wb.update(doc(db, `competitions/${MAIN}/cheerers/u_b5`), { ids: arrayUnion('en_ok') });
    wb.set(doc(db, `competitions/${MAIN}/cheer/count`), { n: { en_ok: increment(1) } }, { merge: true });
    await assertFails(wb.commit());
  });
  it('明寫重複 id（ids 變成 [k, k]）＋計數 +1 要拒（Opus 突變 m9 補）', async () => {
    await resetCheer(MAIN);
    const a = adminDb();
    await a.doc(`competitions/${MAIN}/cheerers/u_b6`).set({ u: 'u_b6', ids: ['en_ok'] });
    await a.doc(`competitions/${MAIN}/cheer/count`).set({ n: { en_ok: 1 } });
    const db = clientDb({ uid: 'u_b6' });
    const wb = writeBatch(db);
    wb.update(doc(db, `competitions/${MAIN}/cheerers/u_b6`), { ids: ['en_ok', 'en_ok'] });
    wb.set(doc(db, `competitions/${MAIN}/cheer/count`), { n: { en_ok: increment(1) } }, { merge: true });
    await assertFails(wb.commit());
  });
});

describe('第 6 點：賽事狀態', () => {
  it('已結束（endedAt 有值）的賽事要拒（站長 12-10 16:27「結束的賽事也不能按」）', async () => {
    await resetCheer(ENDED);
    const db = clientDb({ uid: 'u_ended' });
    await assertFails(voteCreate(db, ENDED, 'u_ended', 'en_ok'));
  });
  it('已結束且已有自己的支持文件時，再投別隊也要拒', async () => {
    await resetCheer(ENDED);
    const a = adminDb();
    await a.doc(`competitions/${ENDED}/cheerers/u_ended2`).set({ u: 'u_ended2', ids: ['en_ok'] });
    await a.doc(`competitions/${ENDED}/cheer/count`).set({ n: { en_ok: 1 } });
    const db = clientDb({ uid: 'u_ended2' });
    await assertFails(voteUpdate(db, ENDED, 'u_ended2', 'en_ok2'));
  });
  it('postponed 可投（允許）', async () => {
    await resetCheer(POSTPONED);
    const db = clientDb({ uid: 'u_post' });
    await assertSucceeds(voteCreate(db, POSTPONED, 'u_post', 'en_ok'));
  });
  it('draft / hidden / deletingAt（hidden 仍 false）/ deletingAt+hidden / internal / cancelled 都要拒', async () => {
    const cases: Array<[string, string]> = [
      [DRAFT, 'u_s_draft'],
      [HIDDEN, 'u_s_hidden'],
      [DELONLY, 'u_s_delonly'],
      [DELETING, 'u_s_deleting'],
      [INTERNAL, 'u_s_internal'],
      [CANCELLED, 'u_s_cancel']
    ];
    for (const [cid, uid] of cases) {
      await resetCheer(cid);
      const db = clientDb({ uid });
      await assertFails(voteCreate(db, cid, uid, 'en_ok'));
    }
  });
});

describe('身分', () => {
  it('一般 LINE 自訂登入（允許）', async () => {
    await resetCheer(MAIN);
    const db = clientDb({ uid: 'u_line' });
    await assertSucceeds(voteCreate(db, MAIN, 'u_line', 'en_ok'));
  });
  it('匿名登入要拒', async () => {
    await resetCheer(MAIN);
    const db = getAnonDb();
    await assertFails(voteCreate(db, MAIN, 'anon1', 'en_ok'));
  });
  it('未登入要拒', async () => {
    await resetCheer(MAIN);
    const db = clientDb(null);
    await assertFails(voteCreate(db, MAIN, 'u_guest', 'en_ok'));
  });
});

describe('第 7 點：不能刪、不能變小', () => {
  it('刪除 count 要拒', async () => {
    await ensureReadState();
    const db = clientDb({ uid: 'u_main' });
    await assertFails(deleteDoc(doc(db, `competitions/${MAIN}/cheer/count`)));
  });
  it('刪除 cheerers 要拒', async () => {
    await ensureReadState();
    const db = clientDb({ uid: 'u_main' });
    await assertFails(deleteDoc(doc(db, `competitions/${MAIN}/cheerers/u_main`)));
  });
  it('batch 寫 cheerers 合法新增，但 count 把另一鍵變小要拒', async () => {
    await resetCheer(MAIN);
    const a = adminDb();
    await a.doc(`competitions/${MAIN}/cheerers/u_s7`).set({ u: 'u_s7', ids: ['en_ok2'] });
    await a.doc(`competitions/${MAIN}/cheer/count`).set({ n: { en_ok2: 2 } });
    const db = clientDb({ uid: 'u_s7' });
    const wb = writeBatch(db);
    wb.update(doc(db, `competitions/${MAIN}/cheerers/u_s7`), { ids: arrayUnion('en_ok') });
    wb.set(doc(db, `competitions/${MAIN}/cheer/count`), { n: { en_ok: 1, en_ok2: 1 } }, { merge: true });
    await assertFails(wb.commit());
  });
  it('單獨 setDoc count 把某鍵減 1 要拒', async () => {
    await resetCheer(MAIN);
    const a = adminDb();
    await a.doc(`competitions/${MAIN}/cheerers/u_s8`).set({ u: 'u_s8', ids: ['en_ok'] });
    await a.doc(`competitions/${MAIN}/cheer/count`).set({ n: { en_ok: 2 } });
    const db = clientDb({ uid: 'u_s8' });
    await assertFails(setDoc(doc(db, `competitions/${MAIN}/cheer/count`), { n: { en_ok: increment(-1) } }, { merge: true }));
  });
});

describe('上限（預算量測案例）', () => {
  it('ids 從 127 加到 128、count 有 128 個鍵：預算量測案例要成功', async () => {
    const db = clientDb({ uid: 'u_limit' });
    const wb = writeBatch(db);
    wb.update(doc(db, `competitions/${LIMIT}/cheerers/u_limit`), { ids: arrayUnion('en_128') });
    wb.set(doc(db, `competitions/${LIMIT}/cheer/count`), { n: { en_128: increment(1) } }, { merge: true });
    await assertSucceeds(wb.commit());
  });
  it('ids 129：預算量測案例要拒', async () => {
    const db = clientDb({ uid: 'u_limit' });
    const wb = writeBatch(db);
    wb.update(doc(db, `competitions/${LIMIT}/cheerers/u_limit`), { ids: arrayUnion('en_129') });
    wb.set(doc(db, `competitions/${LIMIT}/cheer/count`), { n: { en_129: increment(1) } }, { merge: true });
    await assertFails(wb.commit());
  });
});
