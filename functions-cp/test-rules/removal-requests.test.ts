/**
 * 刪帳號自動排入文件 cpRemovalRequests（顧問 §3.1840 第 3 題 (a)）：asia-main Rules 不寫這個集合，
 * 靠預設拒絕；用戶端（含管理員、本人、訪客）get／list／create／update／delete 全部被拒。
 */
import { describe, it, beforeAll, afterAll, afterEach } from 'vitest';
import { collection, deleteDoc, doc, getDoc, getDocs, limit, query, setDoc, updateDoc, type Firestore } from 'firebase/firestore';
import { Timestamp } from 'firebase-admin/firestore';
import { adminDb, assertFails, clearDb, clientDb, closeClients, loadRules } from './_harness.js';

const REQ = `ad_${'0'.repeat(32)}`;
const PATH = `cpRemovalRequests/${REQ}`;
const as = (uid: string, role?: string) => clientDb({ uid, ...(role ? { role } : {}) });
const anon = () => clientDb(null);
const who = (): Array<[string, Firestore]> => [
  ['super_admin', as('sa', 'super_admin')], ['admin', as('admin', 'admin')], ['本人', as('u1')], ['訪客', anon()]
];

beforeAll(async () => {
  await loadRules();
  await clearDb();
  await adminDb().doc(PATH).set({
    v: 1, source: 'main_account_deletion', reasonCode: 'account_deleted', uid: 'u1', caseHash: '0'.repeat(64),
    confirmedAt: Timestamp.now(), requestedAt: Timestamp.now(), status: 'requested', expireAt: Timestamp.now()
  });
});
afterEach(async () => { await closeClients(); });
afterAll(async () => { await clearDb(); });

describe('cpRemovalRequests 用戶端一律拒絕（預設拒絕）', () => {
  it('get', async () => {
    for (const [, db] of who()) await assertFails(getDoc(doc(db, PATH)));
  });
  it('list', async () => {
    for (const [, db] of who()) await assertFails(getDocs(query(collection(db, 'cpRemovalRequests'), limit(10))));
  });
  it('create', async () => {
    for (const [, db] of who()) {
      await assertFails(setDoc(doc(db, `cpRemovalRequests/ad_${'1'.repeat(32)}`), {
        v: 1, source: 'main_account_deletion', reasonCode: 'account_deleted', uid: 'u1', status: 'requested'
      }));
    }
  });
  it('update', async () => {
    for (const [, db] of who()) await assertFails(updateDoc(doc(db, PATH), { status: 'queued' }));
  });
  it('delete', async () => {
    for (const [, db] of who()) await assertFails(deleteDoc(doc(db, PATH)));
  });
});
