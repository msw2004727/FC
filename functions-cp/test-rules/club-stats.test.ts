/**
 * 俱樂部賽事數據（計畫書 v2.1 §3.1）：asia-main 的貢獻、正本、髒標記，用戶端一律不可讀寫（含管理員）。
 */
import { afterAll, beforeAll, describe, it } from 'vitest';
import { collection, deleteDoc, doc, getDoc, getDocs, setDoc } from 'firebase/firestore';
import { adminDb, assertFails, clearDb, clientDb, closeClients, loadRules } from './_harness.js';

const TEAM = 'tm_1777000000000_abcdef';
const CID = 'cp_' + 'C'.repeat(20);
const PATHS: Array<[string, string]> = [
  ['cpClubContrib', `${TEAM}__${CID}`],
  ['cpClubAgg', TEAM],
  ['cpClubDirty', `${TEAM}__${CID}`],
  ['cpClubDirty', `${TEAM}__proj`]
];

beforeAll(async () => {
  await loadRules();
  await clearDb();
  for (const [col, id] of PATHS) await adminDb().doc(`${col}/${id}`).set({ teamId: TEAM });
});
afterAll(async () => { await closeClients(); await clearDb(); });

describe('cpClubContrib／cpClubAgg／cpClubDirty 全拒', () => {
  for (const who of [null, { uid: 'u1' }, { uid: 'admin', role: 'admin' }, { uid: 'sa', role: 'super_admin' }]) {
    const label = who ? (who as { role?: string }).role ?? 'member' : 'guest';
    it(`${label}：get／list／寫入都拒絕`, async () => {
      const db = clientDb(who);
      for (const [col, id] of PATHS) {
        await assertFails(getDoc(doc(db, col, id)));
        await assertFails(getDocs(collection(db, col)));
        await assertFails(setDoc(doc(db, col, `${id}x`), { teamId: TEAM }));
        await assertFails(deleteDoc(doc(db, col, id)));
      }
    });
  }
});
