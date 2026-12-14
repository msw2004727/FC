/**
 * 3b 審查專用登入：asia-main 加油兩條（cheer／cheerers）對審查帳號必拒（站長 12-14；顧問 §3.1740）。
 * token 帶 reviewer 附加標記（false 以外的值）就拒；沒有 reviewer key 的一般使用者照舊；公開讀取不變。
 * 全部代號；只用本機模擬器。
 */
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';
import { initializeApp, deleteApp, type FirebaseApp } from 'firebase/app';
import {
  getFirestore,
  connectFirestoreEmulator,
  terminate,
  doc,
  getDoc,
  writeBatch,
  increment,
  type Firestore
} from 'firebase/firestore';
import { PROJECT, DB, loadRules, clearDb, adminDb, closeClients, assertSucceeds, assertFails } from './_harness.js';
import { compDoc } from './_fixtures.js';

const HOST_PORT = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8382';
const [HOST, PORT_S] = HOST_PORT.split(':');
const PORT = Number(PORT_S);
const CID = 'cp_' + 'R'.repeat(20);

const apps: { app: FirebaseApp; db: Firestore }[] = [];
let seq = 0;
function tokenDb(uid: string, extra: Record<string, unknown>): Firestore {
  const app = initializeApp({ projectId: PROJECT, apiKey: 'fake-api-key' }, `rv${++seq}`);
  const db = getFirestore(app, DB);
  connectFirestoreEmulator(db, HOST, PORT, { mockUserToken: { sub: uid, user_id: uid, ...extra } });
  apps.push({ app, db });
  return db;
}

async function vote(db: Firestore, uid: string): Promise<void> {
  const wb = writeBatch(db);
  wb.set(doc(db, `competitions/${CID}/cheerers/${uid}`), { u: uid, ids: ['en_ok'] });
  wb.set(doc(db, `competitions/${CID}/cheer/count`), { n: { en_ok: increment(1) } }, { merge: true });
  await wb.commit();
}

async function reset(): Promise<void> {
  const db = adminDb();
  await db.doc(`competitions/${CID}/cheer/count`).delete();
  const snap = await db.collection(`competitions/${CID}/cheerers`).get();
  const b = db.batch();
  snap.forEach(d => b.delete(d.ref));
  await b.commit();
}

beforeAll(async () => {
  await loadRules();
  await clearDb();
  const db = adminDb();
  await db.doc(`competitions/${CID}`).set(compDoc());
  await db.doc(`competitions/${CID}/entries/en_ok`).set({ status: 'approved', dvId: 'dv_1', teamId: 'club_x', name: '隊' });
});
beforeEach(reset);
afterAll(async () => {
  await closeClients();
  while (apps.length) {
    const { app, db } = apps.pop()!;
    await terminate(db).catch(() => {});
    await deleteApp(app).catch(() => {});
  }
  await clearDb();
});

const live = () => ({ reviewer: true, reviewerExpiresAt: Date.now() + 3600e3, role: 'reviewer' });

describe('加油：審查帳號必拒、一般使用者照舊', () => {
  it('沒有 reviewer key 的一般使用者可以加油', async () => {
    await assertSucceeds(vote(tokenDb('u_plain', {}), 'u_plain'));
  });
  it('reviewer 為 false 時當一般使用者', async () => {
    await assertSucceeds(vote(tokenDb('u_false', { reviewer: false }), 'u_false'));
  });
  it('未過期的審查帳號不能加油', async () => {
    await assertFails(vote(tokenDb('u_rv', live()), 'u_rv'));
  });
  it('已過期的審查帳號不能加油', async () => {
    await assertFails(vote(tokenDb('u_rv2', { ...live(), reviewerExpiresAt: Date.now() - 60e3 }), 'u_rv2'));
  });
  it('reviewer 為字串 "true" 或數字 1 也當審查帳號', async () => {
    await assertFails(vote(tokenDb('u_rv3', { reviewer: 'true' }), 'u_rv3'));
    await assertFails(vote(tokenDb('u_rv4', { reviewer: 1 }), 'u_rv4'));
  });
  it('審查帳號仍可讀公開賽事的加油數（公開讀取不變）', async () => {
    await adminDb().doc(`competitions/${CID}/cheer/count`).set({ n: {} });
    await assertSucceeds(getDoc(doc(tokenDb('u_rv5', live()), `competitions/${CID}/cheer/count`)));
  });
});
