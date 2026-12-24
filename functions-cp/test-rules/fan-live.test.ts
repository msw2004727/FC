/**
 * 觀眾直播 Rules：matches/{mt}/media/fans 的讀取條件、matches/{mt}/fanOwners/{uid} 只有本人、
 * 兩者 list 與寫入一律拒絕；記分直寫不能動場次的 fan。
 */
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';
import {
  collection, collectionGroup, deleteDoc, doc, getDoc, getDocs, serverTimestamp, setDoc, updateDoc, writeBatch
} from 'firebase/firestore';
import { adminDb, assertFails, assertSucceeds, clearDb, clientDb, closeClients, loadRules } from './_harness.js';
import { OP_OK, SID_S1, seedBase, patchMatch } from './_fixtures.js';

const at = (cid: string) => `competitions/${cid}/matches/mt_1`;
const as = (uid: string, role?: string) => clientDb({ uid, ...(role ? { role } : {}) });

async function seedFan(cid: string): Promise<void> {
  const db = adminDb();
  await db.doc(`${at(cid)}/media/fans`).set({ items: [{ f: 'AAAAAAAAAAAAAAAA', id: 'aqz-KE-bpKQ', n: '球迷', at: new Date() }] });
  await db.doc(`${at(cid)}/media/other`).set({ x: 1 });
  await db.doc(`${at(cid)}/fanOwners/m1`).set({ u: 'm1', cid, f: 'AAAAAAAAAAAAAAAA', blocked: false });
  await patchMatch(cid, { fan: 1 });
}

beforeAll(async () => { await loadRules(); });
beforeEach(async () => {
  await clearDb();
  await seedBase();
  for (const cid of ['cp_pub', 'cp_draft', 'cp_hidden', 'cp_int']) await seedFan(cid);
});
afterAll(async () => { await closeClients(); });

describe('media/fans', () => {
  it('公開期任何人可 get；草稿、下架、刪除中和場次同條件', async () => {
    await adminDb().doc('cpConfig/launch').set({ isPublic: true });
    await assertSucceeds(getDoc(doc(clientDb(null), `${at('cp_pub')}/media/fans`)));
    await assertSucceeds(getDoc(doc(as('stranger'), `${at('cp_pub')}/media/fans`)));
    for (const cid of ['cp_draft', 'cp_hidden']) {
      await assertFails(getDoc(doc(clientDb(null), at(cid))));
      await assertFails(getDoc(doc(clientDb(null), `${at(cid)}/media/fans`)));
      await assertFails(getDoc(doc(as('stranger'), `${at(cid)}/media/fans`)));
    }
    await assertSucceeds(getDoc(doc(as('host'), `${at('cp_draft')}/media/fans`)));
    await adminDb().doc('competitions/cp_pub').update({ deletingAt: new Date(), hidden: true }); // 刪除中一定同時下架
    await assertFails(getDoc(doc(as('stranger'), `${at('cp_pub')}/media/fans`)));
  });

  it('內部賽事只有過閘門的人能讀', async () => {
    await assertSucceeds(getDoc(doc(as('tester'), `${at('cp_int')}/media/fans`)));
    await assertFails(getDoc(doc(as('stranger'), `${at('cp_int')}/media/fans`)));
    await assertFails(getDoc(doc(clientDb(null), `${at('cp_int')}/media/fans`)));
  });

  it('主辦關閉分享（fanLive: false）時誰都不可讀；沒有欄位或 true 可讀', async () => {
    await adminDb().doc('cpConfig/launch').set({ isPublic: true });
    await adminDb().doc('competitions/cp_pub').update({ fanLive: false });
    for (const db of [clientDb(null), as('stranger'), as('host'), as('boss', 'admin')]) {
      await assertFails(getDoc(doc(db, `${at('cp_pub')}/media/fans`)));
    }
    await assertSucceeds(getDoc(doc(clientDb(null), at('cp_pub'))));
    await adminDb().doc('competitions/cp_pub').update({ fanLive: true });
    await assertSucceeds(getDoc(doc(clientDb(null), `${at('cp_pub')}/media/fans`)));
  });

  it('其他文件代號、list、collectionGroup、任何寫入一律拒絕', async () => {
    await adminDb().doc('cpConfig/launch').set({ isPublic: true });
    for (const db of [clientDb(null), as('m1'), as('host'), as('boss', 'admin')]) {
      await assertFails(getDoc(doc(db, `${at('cp_pub')}/media/other`)));
      await assertFails(getDocs(collection(db, `${at('cp_pub')}/media`)));
      await assertFails(getDocs(collectionGroup(db, 'media')));
      await assertFails(setDoc(doc(db, `${at('cp_pub')}/media/fans`), { items: [] }));
      await assertFails(updateDoc(doc(db, `${at('cp_pub')}/media/fans`), { items: [] }));
      await assertFails(deleteDoc(doc(db, `${at('cp_pub')}/media/fans`)));
    }
  });
});

describe('fanOwners', () => {
  it('只有本人可 get；別人、主辦、管理員、未登入都不行', async () => {
    await assertSucceeds(getDoc(doc(as('m1'), `${at('cp_pub')}/fanOwners/m1`)));
    await assertSucceeds(getDoc(doc(as('stranger'), `${at('cp_pub')}/fanOwners/stranger`)));
    for (const db of [clientDb(null), as('stranger'), as('host'), as('boss', 'admin')]) {
      await assertFails(getDoc(doc(db, `${at('cp_pub')}/fanOwners/m1`)));
    }
  });

  it('list、collectionGroup、寫入一律拒絕（含本人）', async () => {
    for (const db of [as('m1'), as('boss', 'admin')]) {
      await assertFails(getDocs(collection(db, `${at('cp_pub')}/fanOwners`)));
      await assertFails(getDocs(collectionGroup(db, 'fanOwners')));
      await assertFails(updateDoc(doc(db, `${at('cp_pub')}/fanOwners/m1`), { blocked: false }));
      await assertFails(deleteDoc(doc(db, `${at('cp_pub')}/fanOwners/m1`)));
    }
    await assertFails(setDoc(doc(as('stranger'), `${at('cp_pub')}/fanOwners/stranger`), { u: 'stranger' }));
  });
});

describe('記分直寫', () => {
  const goal = (patch: Record<string, unknown>) => {
    const db = as('s1');
    const b = writeBatch(db);
    b.update(doc(db, at('cp_pub')), { rev: 4, updatedAt: serverTimestamp(), score: { home: 2, away: 0 }, ...patch });
    b.set(doc(db, `${at('cp_pub')}/timeline/e4`), {
      seq: 4, type: 'goal', side: 'home', plId: 'pl_1', goalKind: 'normal', matchSecond: 900, createdAt: serverTimestamp(), sid: SID_S1, op: OP_OK
    });
    return b.commit();
  };

  it('場次已有 fan 時照常記分', async () => { await assertSucceeds(goal({})); });
  it('記分批次不能改 fan', async () => {
    await assertFails(goal({ fan: 5 }));
    await assertFails(updateDoc(doc(as('s1'), at('cp_pub')), { fan: 5 }));
    await assertFails(updateDoc(doc(as('host'), at('cp_pub')), { fan: 0 }));
  });
});
