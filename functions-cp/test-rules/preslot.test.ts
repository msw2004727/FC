/**
 * 預貼籤位（計畫書 cp-slot-preassign）Rules 回歸：組別的 preSlots／preSlotsVer 只能由 cpEntry assignSlot 經伺服器寫，
 * 用戶端（主辦、共同主辦、管理員、一般會員）一律不能直寫。Rules 檔本次未改；本檔防止之後改 Rules 時退步。
 */
import { afterEach, beforeAll, beforeEach, describe, it } from 'vitest';
import { doc, setDoc, updateDoc } from 'firebase/firestore';
import { assertFails, clearDb, clientDb, closeClients, loadRules } from './_harness.js';
import { seedBase } from './_fixtures.js';

const as = (uid: string, role?: string) => clientDb({ uid, ...(role ? { role } : {}) });

beforeAll(async () => { await loadRules(); });
beforeEach(async () => { await clearDb(); await seedBase(); });
afterEach(async () => { await closeClients(); });

describe('預貼籤位：用戶端不能直寫組別的 preSlots', () => {
  for (const who of [['host'], ['co'], ['admin', 'admin'], ['tester']] as Array<[string, string?]>) {
    it(`${who[0]} 不能寫 preSlots／preSlotsVer`, async () => {
      const db = as(who[0], who[1]);
      await assertFails(updateDoc(doc(db, 'competitions/cp_pub/divisions/dv_1'), { preSlots: { '1': 'en_1' } }));
      await assertFails(updateDoc(doc(db, 'competitions/cp_pub/divisions/dv_1'), { preSlotsVer: 99 }));
      await assertFails(setDoc(doc(db, 'competitions/cp_pub/divisions/dv_1'), { preSlots: {}, preSlotsVer: 0 }, { merge: true }));
    });
  }
});
