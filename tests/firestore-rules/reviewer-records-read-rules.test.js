/**
 * 3b 審查帳號讀自己的出席／活動紀錄：照 FC-B 個人頁實際查詢驗證 attendanceRecords 與 activityRecords 的讀取行為。
 * - 用途：確認未過期審查帳號以「where uid == 自己」透過 collectionGroup（PA／PT 以 Promise.all 併跑）與單場查詢可讀自己的紀錄；
 *   別人的紀錄（含 userId 是自己但 uid 是別人的文件）、無本人條件的查詢、以別人的 uid 查詢一律拒；
 *   過期或 reviewer 旗標型別不對一律拒；寫入仍全拒；一般使用者與未登入行為不變。
 * - 只用本機模擬器（demo- 專案），不連正式環境。
 * - RV_RECORDS_READ_RULES：有值時改讀該絕對路徑的 Rules 檔（供舊版或變體 Rules 跑同一份測試），
 *   未設定時讀 repo 根目錄的 firestore.rules。
 */
const fs = require('fs');
const path = require('path');
const { initializeTestEnvironment, assertFails, assertSucceeds } = require('@firebase/rules-unit-testing');
const {
  doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc,
  collection, collectionGroup, query, where, setLogLevel,
} = require('firebase/firestore');
const { BASE_CAPS, profile, event, seedBase } = require('./t090a-fixtures');

const PROJECT_ID = 'demo-3b-rv-records-read';
const RULES_FILE = process.env.RV_RECORDS_READ_RULES || path.resolve(__dirname, '../..', 'firestore.rules');
const RULES = fs.readFileSync(RULES_FILE, 'utf8');
const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080').split(':');

const DEMO = 'rv-demo-event-0001';
const RV = 'U' + '0'.repeat(28) + '0091';
const live = () => ({ reviewer: true, reviewerExpiresAt: Date.now() + 3600e3, role: 'reviewer' });
const expired = () => ({ reviewer: true, reviewerExpiresAt: Date.now() - 60e3, role: 'reviewer' });

// 兩個集合各自的「本人那筆」文件 id，供單筆／寫入測試使用。
const OWN_REC = { activityRecords: 'ar_rv', attendanceRecords: 'at_rv' };

let env;
jest.setTimeout(120000);

beforeAll(async () => {
  setLogLevel('silent');
  env = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { host, port: Number(port), rules: RULES },
  });
});

afterAll(async () => {
  if (env) await env.cleanup();
});

const db = (uid, claims = {}) => env.authenticatedContext(uid, claims).firestore();
const seed = (p, data) => env.withSecurityRulesDisabled(ctx => setDoc(doc(ctx.firestore(), ...p.split('/')), data));

// FC-B 個人頁實際跑的兩條 collectionGroup 查詢（PA：活動紀錄、PT：出席紀錄）。
const paQuery = (d, uid) => query(collectionGroup(d, 'activityRecords'), where('uid', '==', uid));
const ptQuery = (d, uid) => query(collectionGroup(d, 'attendanceRecords'), where('uid', '==', uid));

async function seedWorld() {
  await env.clearFirestore();
  await seedBase(env);
  await seed('roleActivityCapabilities/user', { capabilities: [...BASE_CAPS] });
  await seed('users/' + RV, profile(RV, { role: 'reviewer' }));
  await seed('events/' + DEMO, { ...event(DEMO), privateEvent: true });
  await seed('events/ev_pub', { ...event('ev_pub') });
  // 活動紀錄
  await seed('events/' + DEMO + '/activityRecords/ar_rv', { uid: RV, eventId: DEMO, status: 'registered' });
  await seed('events/' + DEMO + '/activityRecords/ar_other', { uid: 'other', eventId: DEMO, status: 'registered' });
  await seed('events/' + DEMO + '/activityRecords/ar_mismatch', { uid: 'other', userId: RV, eventId: DEMO, status: 'registered' });
  await seed('events/ev_pub/activityRecords/ar_pub_other', { uid: 'other', eventId: 'ev_pub', status: 'registered' });
  await seed('events/ev_pub/activityRecords/ar_pub_owner', { uid: 'owner', eventId: 'ev_pub', status: 'registered' });
  await seed('activityRecords/ar_root_other', { uid: 'other', eventId: 'ev_pub', status: 'registered' });
  // 出席紀錄
  await seed('events/' + DEMO + '/attendanceRecords/at_rv', { uid: RV, eventId: DEMO, type: 'checkin', userName: 'R' });
  await seed('events/' + DEMO + '/attendanceRecords/at_other', { uid: 'other', eventId: DEMO, type: 'checkin', userName: 'O' });
  await seed('events/ev_pub/attendanceRecords/at_pub_other', { uid: 'other', eventId: 'ev_pub', type: 'checkin', userName: 'O' });
  await seed('events/ev_pub/attendanceRecords/at_pub_owner', { uid: 'owner', eventId: 'ev_pub', type: 'checkin', userName: 'W' });
  await seed('attendanceRecords/at_root_other', { uid: 'other', eventId: 'ev_pub', type: 'checkin', userName: 'O' });
}

beforeEach(async () => {
  await seedWorld();
});

describe('審查帳號（未過期）：FC-B 個人頁查詢讀得到自己的紀錄', () => {
  test('PA 用 RV：成功，id 排序後等於 ar_rv', async () => {
    const d = db(RV, live());
    const ids = (await assertSucceeds(getDocs(paQuery(d, RV)))).docs.map(x => x.id).sort();
    expect(ids).toEqual(['ar_rv']);
  });

  test('PT 用 RV：成功，id 排序後等於 at_rv', async () => {
    const d = db(RV, live());
    const ids = (await assertSucceeds(getDocs(ptQuery(d, RV)))).docs.map(x => x.id).sort();
    expect(ids).toEqual(['at_rv']);
  });

  test('照 FC-B 用 Promise.all 併跑 PA 與 PT：兩邊都讀得到自己的紀錄', async () => {
    const d = db(RV, live());
    const [paSnap, ptSnap] = await assertSucceeds(Promise.all([
      getDocs(paQuery(d, RV)),
      getDocs(ptQuery(d, RV)),
    ]));
    expect(paSnap.docs.map(x => x.id).sort()).toEqual(['ar_rv']);
    expect(ptSnap.docs.map(x => x.id).sort()).toEqual(['at_rv']);
  });

  test('單筆 getDoc 自己的活動紀錄與出席紀錄都成功', async () => {
    const d = db(RV, live());
    await assertSucceeds(getDoc(doc(d, 'events', DEMO, 'activityRecords', 'ar_rv')));
    await assertSucceeds(getDoc(doc(d, 'events', DEMO, 'attendanceRecords', 'at_rv')));
  });

  test('單場查詢帶本人 uid：活動紀錄與出席紀錄都讀得到自己那筆', async () => {
    const d = db(RV, live());
    const paIds = (await assertSucceeds(getDocs(
      query(collection(d, 'events/' + DEMO + '/activityRecords'), where('uid', '==', RV))
    ))).docs.map(x => x.id).sort();
    expect(paIds).toEqual(['ar_rv']);

    const ptIds = (await assertSucceeds(getDocs(
      query(collection(d, 'events/' + DEMO + '/attendanceRecords'), where('uid', '==', RV))
    ))).docs.map(x => x.id).sort();
    expect(ptIds).toEqual(['at_rv']);
  });
});

describe('審查帳號：別人的紀錄一律拒（單筆、無本人條件查詢、別人的 uid 查詢）', () => {
  test.each([
    'events/' + DEMO + '/activityRecords/ar_other',
    'events/' + DEMO + '/activityRecords/ar_mismatch', // userId 是自己但 uid 是別人，必須拒
    'events/ev_pub/activityRecords/ar_pub_other',
    'activityRecords/ar_root_other',
    'events/' + DEMO + '/attendanceRecords/at_other',
    'events/ev_pub/attendanceRecords/at_pub_other',
    'attendanceRecords/at_root_other',
  ])('單筆讀取 %s 一律拒', async (p) => {
    const d = db(RV, live());
    await assertFails(getDoc(doc(d, ...p.split('/'))));
  });

  test.each(['activityRecords', 'attendanceRecords'])('%s：無本人條件的查詢全拒', async (name) => {
    const d = db(RV, live());
    await assertFails(getDocs(collection(d, 'events/' + DEMO + '/' + name)));
    await assertFails(getDocs(collection(d, 'events/ev_pub/' + name)));
    await assertFails(getDocs(collectionGroup(d, name)));
    await assertFails(getDocs(query(collectionGroup(d, name), where('eventId', '==', DEMO))));
  });

  test.each(['activityRecords', 'attendanceRecords'])('%s：用別人的 uid 查詢全拒', async (name) => {
    const d = db(RV, live());
    await assertFails(getDocs(query(collectionGroup(d, name), where('uid', '==', 'other'))));
    await assertFails(getDocs(query(collection(d, 'events/' + DEMO + '/' + name), where('uid', '==', 'other'))));
  });

  test('activityRecords 用 userId 欄位帶自己查詢也拒（規則看的是 uid）', async () => {
    const d = db(RV, live());
    await assertFails(getDocs(query(collectionGroup(d, 'activityRecords'), where('userId', '==', RV))));
  });
});

describe('審查帳號：過期或旗標型別不對一律拒', () => {
  test('expired()：PA、PT、單筆 ar_rv、單筆 at_rv 全拒', async () => {
    const d = db(RV, expired());
    await assertFails(getDocs(paQuery(d, RV)));
    await assertFails(getDocs(ptQuery(d, RV)));
    await assertFails(getDoc(doc(d, 'events', DEMO, 'activityRecords', 'ar_rv')));
    await assertFails(getDoc(doc(d, 'events', DEMO, 'attendanceRecords', 'at_rv')));
  });

  test('reviewer 是字串 "true"：PA、PT 全拒', async () => {
    const d = db(RV, { ...live(), reviewer: 'true' });
    await assertFails(getDocs(paQuery(d, RV)));
    await assertFails(getDocs(ptQuery(d, RV)));
  });

  test('reviewerExpiresAt 是字串：PA、PT 全拒', async () => {
    const d = db(RV, { ...live(), reviewerExpiresAt: String(Date.now() + 3600e3) });
    await assertFails(getDocs(paQuery(d, RV)));
    await assertFails(getDocs(ptQuery(d, RV)));
  });
});

describe('審查帳號：寫入仍全拒', () => {
  test.each(['activityRecords', 'attendanceRecords'])('%s：setDoc、updateDoc、deleteDoc 全拒', async (name) => {
    const d = db(RV, live());
    // 新增文件
    await assertFails(setDoc(
      doc(d, 'events/' + DEMO + '/' + name + '/x_new'),
      { uid: RV, eventId: DEMO }
    ));
    // 改自己那筆
    await assertFails(updateDoc(
      doc(d, 'events', DEMO, name, OWN_REC[name]),
      { status: 'cancelled' }
    ));
    // 刪自己那筆
    await assertFails(deleteDoc(doc(d, 'events', DEMO, name, OWN_REC[name])));
  });
});

describe('一般使用者與未登入：行為不變', () => {
  test('一般使用者 owner：PA、PT 用 owner 成功，各讀到自己的紀錄', async () => {
    const d = db('owner');
    const paIds = (await assertSucceeds(getDocs(paQuery(d, 'owner')))).docs.map(x => x.id).sort();
    expect(paIds).toEqual(['ar_pub_owner']);
    const ptIds = (await assertSucceeds(getDocs(ptQuery(d, 'owner')))).docs.map(x => x.id).sort();
    expect(ptIds).toEqual(['at_pub_owner']);
  });

  test('一般使用者 owner：可讀公開場別人的紀錄與本場無條件列表', async () => {
    const d = db('owner');
    await assertSucceeds(getDoc(doc(d, 'events', 'ev_pub', 'activityRecords', 'ar_pub_other')));
    await assertSucceeds(getDoc(doc(d, 'events', 'ev_pub', 'attendanceRecords', 'at_pub_other')));
    await assertSucceeds(getDocs(collection(d, 'events/' + DEMO + '/activityRecords')));
  });

  test('claims { reviewer: false }：視為一般使用者，PA 用 owner 成功', async () => {
    const d = db('owner', { reviewer: false });
    const paIds = (await assertSucceeds(getDocs(paQuery(d, 'owner')))).docs.map(x => x.id).sort();
    expect(paIds).toEqual(['ar_pub_owner']);
  });

  test('未登入：單筆 ar_rv、PA、PT（用 RV）全拒', async () => {
    const d = env.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(d, 'events', DEMO, 'activityRecords', 'ar_rv')));
    await assertFails(getDocs(paQuery(d, RV)));
    await assertFails(getDocs(ptQuery(d, RV)));
  });
});
