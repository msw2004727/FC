/**
 * TAKEOVER-LWW 乙案：接手帶「按下時看到的」prevSid（control.sid）與 baseRev（場次 rev）。
 * 都不帶＝舊版前端照舊放行；都帶就必須等於伺服器現值；只帶一個、型別錯一律拒絕。
 * 基準（_fixtures seedBase）：cp_pub/mt_1 rev 3、目前記分者 s1（SID_S1）；s2、sref 也被指派。
 */
import { describe, it, beforeAll, beforeEach, afterEach } from 'vitest';
import { doc, serverTimestamp, setDoc } from 'firebase/firestore';
import { loadRules, clearDb, clientDb, closeClients, assertFails, assertSucceeds, adminDb } from './_harness.js';
import { seedBase, SID_S1, SID_S2 } from './_fixtures.js';

const P = 'competitions/cp_pub/matches/mt_1/control/scorer';
const SID_REF = 'scorer-sid-ref-device01';
const as = (uid: string) => clientDb({ uid });
const take = (uid: string, sid: string, seen: Record<string, unknown> = {}) =>
  setDoc(doc(as(uid), P), { uid, takenAt: serverTimestamp(), sid, ...seen });

beforeAll(async () => { await loadRules(); });
beforeEach(async () => { await clearDb(); await seedBase(); });
afterEach(async () => { await closeClients(); });

describe('接手前提 prevSid／baseRev（TAKEOVER-LWW）', () => {
  it('舊格式（不帶新欄位）：update 與 create 都照舊放行', async () => {
    await assertSucceeds(take('s2', SID_S2));
    await adminDb().doc(P).delete();
    await assertSucceeds(take('sref', SID_REF));
  });

  it('新格式：prevSid＝現 sid、baseRev＝現 rev 放行', async () => {
    await assertSucceeds(take('s2', SID_S2, { prevSid: SID_S1, baseRev: 3 }));
  });

  it('新格式 create：prevSid 必須是空字串', async () => {
    await adminDb().doc(P).delete();
    await assertFails(take('s2', SID_S2, { prevSid: SID_S1, baseRev: 3 }));
    await assertSucceeds(take('s2', SID_S2, { prevSid: '', baseRev: 3 }));
  });

  it('update 時 prevSid 為空字串拒絕', async () => {
    await assertFails(take('s2', SID_S2, { prevSid: '', baseRev: 3 }));
  });

  it('prevSid 錯（不是目前 control.sid）拒絕', async () => {
    await assertFails(take('s2', SID_S2, { prevSid: SID_S2, baseRev: 3 }));
    await assertFails(take('s2', SID_S2, { prevSid: 'scorer-sid-stale-dev001', baseRev: 3 }));
  });

  it('baseRev 錯（舊 rev、超前 rev）拒絕', async () => {
    await assertFails(take('s2', SID_S2, { prevSid: SID_S1, baseRev: 2 }));
    await assertFails(take('s2', SID_S2, { prevSid: SID_S1, baseRev: 4 }));
  });

  it('只帶一個欄位拒絕', async () => {
    await assertFails(take('s2', SID_S2, { prevSid: SID_S1 }));
    await assertFails(take('s2', SID_S2, { baseRev: 3 }));
  });

  it('型別錯拒絕：baseRev 字串或小數、prevSid 非字串', async () => {
    await assertFails(take('s2', SID_S2, { prevSid: SID_S1, baseRev: '3' }));
    await assertFails(take('s2', SID_S2, { prevSid: SID_S1, baseRev: 3.5 }));
    await assertFails(take('s2', SID_S2, { prevSid: null, baseRev: 3 }));
  });

  it('新格式仍受原有條件約束：未指派者、寫別人的 uid 拒絕', async () => {
    await assertFails(take('sother', SID_S2, { prevSid: SID_S1, baseRev: 3 }));
    await assertFails(setDoc(doc(as('s2'), P), { uid: 'sref', takenAt: serverTimestamp(), sid: SID_S2, prevSid: SID_S1, baseRev: 3 }));
  });

  it('兩台拿同一份看到值先後接手：先到的成功，後到的被拒（不再後寫贏）', async () => {
    await assertSucceeds(take('s2', SID_S2, { prevSid: SID_S1, baseRev: 3 }));
    await assertFails(take('sref', SID_REF, { prevSid: SID_S1, baseRev: 3 }));
    // 看到最新的值就能再接手
    await assertSucceeds(take('sref', SID_REF, { prevSid: SID_S2, baseRev: 3 }));
  });

  it('場次已被記分（rev 前進）後，拿舊 rev 的接手被拒，用新 rev 才放行', async () => {
    await adminDb().doc('competitions/cp_pub/matches/mt_1').set({ rev: 5 }, { merge: true });
    await assertFails(take('s2', SID_S2, { prevSid: SID_S1, baseRev: 3 }));
    await assertSucceeds(take('s2', SID_S2, { prevSid: SID_S1, baseRev: 5 }));
  });
});
