/**
 * coHost 直接新增（主辦把會員加為共同主辦）回歸測試
 * ------------------------------------------------------------------
 * 新功能由伺服器寫 staff/{uid}（roles 含 'coHost'）、cpMine、cpOutbox、cpHostQuota。
 * Rules 未改；本檔只證明現行 Rules 已涵蓋這些文件的讀寫邊界。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { collection, deleteDoc, doc, getDoc, getDocs, limit, query, setDoc, updateDoc } from 'firebase/firestore';
import { adminDb, assertFails, assertSucceeds, clearDb, clientDb, closeClients, loadRules } from './_harness.js';
import { compDoc, seedBase } from './_fixtures.js';

const as = (uid: string, role?: string) => clientDb({ uid, ...(role ? { role } : {}) });
const anon = () => clientDb(null);

const CID = 'cp_cohostdraft';
const INVITE_ID = `iv_${'a'.repeat(20)}`;
const compPath = (sub = '') => `competitions/${CID}${sub ? `/${sub}` : ''}`;

beforeAll(async () => {
  await loadRules();
  await clearDb();
  await seedBase();
});

beforeEach(async () => {
  // seedBase 之後補上本檔專用種子：一場草稿個人賽，以及共同主辦 newco。
  const db = adminDb();
  const b = db.batch();

  b.set(db.doc(compPath()), compDoc({ status: 'draft', visibility: 'public' }));
  b.set(db.doc(compPath('staff/host')), { roles: ['host'], matchIds: [], expiresAt: null });
  b.set(db.doc(compPath('staff/newco')), { roles: ['coHost'], matchIds: [], expiresAt: null, memberNo: 2 });
  b.set(db.doc(compPath(`invites/${INVITE_ID}`)), { hash: 'h' });
  b.set(db.doc(compPath('audits/a1')), { action: 'addCoHost', actor: 'x', details: {}, at: new Date() });

  b.set(db.doc('cpMine/newco/items/cp_cohostdraft'), { cid: CID, roles: ['coHost'] });
  b.set(db.doc('cpMine/host/items/cp_cohostdraft'), { cid: CID, roles: ['host'], host: true });
  b.set(db.doc('cpOutbox/o1'), { kind: 'cpCoHostAdded', toUid: 'newco' });
  b.set(db.doc('cpHostQuota/host'), { coHostAdds: [new Date()] });

  await b.commit();
});

afterEach(async () => { await closeClients(); });
afterAll(async () => { await clearDb(); });

describe('coHost 直接新增：草稿賽事讀取', () => {
  it('newco（coHost）可讀草稿主文件、staff、invites、audits；list 限 100，不帶 limit 被拒', async () => {
    const db = as('newco');

    const compSnap = await assertSucceeds(getDoc(doc(db, compPath())));
    expect(compSnap.get('status')).toBe('draft');

    await assertSucceeds(getDoc(doc(db, compPath('staff/newco'))));
    await assertSucceeds(getDoc(doc(db, compPath('staff/host'))));
    await assertSucceeds(getDocs(query(collection(db, compPath('staff')), limit(100))));
    await assertFails(getDocs(collection(db, compPath('staff'))));

    await assertSucceeds(getDoc(doc(db, compPath(`invites/${INVITE_ID}`))));
    await assertSucceeds(getDocs(query(collection(db, compPath('invites')), limit(100))));
    await assertFails(getDocs(collection(db, compPath('invites'))));

    await assertSucceeds(getDoc(doc(db, compPath('audits/a1'))));
    await assertSucceeds(getDocs(query(collection(db, compPath('audits')), limit(100))));
    await assertFails(getDocs(collection(db, compPath('audits'))));
  });

  it('主辦 host 對照組：同樣可讀草稿主文件、staff、invites、audits', async () => {
    const db = as('host');

    await assertSucceeds(getDoc(doc(db, compPath())));
    await assertSucceeds(getDoc(doc(db, compPath('staff/newco'))));
    await assertSucceeds(getDoc(doc(db, compPath('staff/host'))));
    await assertSucceeds(getDocs(query(collection(db, compPath('staff')), limit(100))));
    await assertFails(getDocs(collection(db, compPath('staff'))));

    await assertSucceeds(getDoc(doc(db, compPath(`invites/${INVITE_ID}`))));
    await assertSucceeds(getDocs(query(collection(db, compPath('invites')), limit(100))));
    await assertFails(getDocs(collection(db, compPath('invites'))));

    await assertSucceeds(getDoc(doc(db, compPath('audits/a1'))));
    await assertSucceeds(getDocs(query(collection(db, compPath('audits')), limit(100))));
    await assertFails(getDocs(collection(db, compPath('audits'))));
  });

  it('newco 的 staff 文件被刪除後，草稿主文件與 staff／invites／audits list 全部被拒', async () => {
    await adminDb().doc(compPath('staff/newco')).delete();

    const db = as('newco');
    await assertFails(getDoc(doc(db, compPath())));
    await assertFails(getDocs(query(collection(db, compPath('staff')), limit(100))));
    await assertFails(getDocs(query(collection(db, compPath('invites')), limit(100))));
    await assertFails(getDocs(query(collection(db, compPath('audits')), limit(100))));
  });
});

describe('coHost 直接新增：用戶端寫入與 cpMine 邊界', () => {
  it('newco 寫 staff（自己／別人）與自己的 cpMine 一律被拒', async () => {
    const db = as('newco');

    await assertFails(setDoc(doc(db, compPath('staff/newco')), { roles: ['host'], matchIds: [], expiresAt: null }));
    await assertFails(updateDoc(doc(db, compPath('staff/newco')), { roles: ['host'] }));
    await assertFails(setDoc(doc(db, compPath('staff/host')), { roles: ['coHost'], matchIds: [], expiresAt: null }));
    await assertFails(setDoc(doc(db, 'cpMine/newco/items/cp_cohostdraft'), { roles: ['host'] }));
    await assertFails(deleteDoc(doc(db, 'cpMine/newco/items/cp_cohostdraft')));
  });

  it('newco 只能讀自己的 cpMine，讀 host 的被拒', async () => {
    const db = as('newco');

    await assertFails(getDoc(doc(db, 'cpMine/host/items/cp_cohostdraft')));

    const snap = await assertSucceeds(getDoc(doc(db, 'cpMine/newco/items/cp_cohostdraft')));
    expect(snap.get('roles')).toEqual(['coHost']);
  });
});

describe('coHost 直接新增：外送匣與配額一律不可讀寫', () => {
  it('newco、host、管理員、未登入都不能讀寫 cpOutbox 與 cpHostQuota', async () => {
    for (const db of [as('newco'), as('host'), as('admin', 'admin'), anon()]) {
      await assertFails(getDoc(doc(db, 'cpOutbox/o1')));
      await assertFails(getDoc(doc(db, 'cpHostQuota/host')));
      await assertFails(getDocs(query(collection(db, 'cpOutbox'), limit(10))));
      await assertFails(getDocs(query(collection(db, 'cpHostQuota'), limit(10))));

      await assertFails(setDoc(doc(db, 'cpOutbox/o2'), { kind: 'x', toUid: 'newco' }));
      await assertFails(updateDoc(doc(db, 'cpOutbox/o1'), { kind: 'y' }));
      await assertFails(deleteDoc(doc(db, 'cpOutbox/o1')));

      await assertFails(setDoc(doc(db, 'cpHostQuota/host2'), { coHostAdds: [] }));
      await assertFails(updateDoc(doc(db, 'cpHostQuota/host'), { coHostAdds: [] }));
      await assertFails(deleteDoc(doc(db, 'cpHostQuota/host')));
    }
  });
});

describe('coHost 直接新增：一般會員對照', () => {
  it('stranger 讀草稿主文件與 staff 被拒', async () => {
    const db = as('stranger');

    await assertFails(getDoc(doc(db, compPath())));
    await assertFails(getDoc(doc(db, compPath('staff/host'))));
    await assertFails(getDoc(doc(db, compPath('staff/newco'))));
    await assertFails(getDocs(query(collection(db, compPath('staff')), limit(100))));
  });
});
