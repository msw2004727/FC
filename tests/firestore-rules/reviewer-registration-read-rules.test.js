/**
 * 3b 審查帳號讀自己報名：照 FC-B 實際查詢驗證 registrations 的讀取行為。
 * - 用途：確認未過期審查帳號以「where userId == 自己」查本場與全歷史（含首頁下一場查詢）可讀自己的報名；
 *   別人的報名、未帶本人條件的查詢、過期或旗標不是布林 true 一律拒；寫入仍全拒；一般使用者與未登入行為不變。
 * - 只用本機模擬器（demo- 專案），不連正式環境。
 * - RV_REG_READ_RULES：有值時改讀該絕對路徑的 Rules 檔（供舊版或變體 Rules 跑同一份測試），
 *   未設定時讀 repo 根目錄的 firestore.rules。
 */
const fs = require('fs');
const path = require('path');
const { initializeTestEnvironment, assertFails, assertSucceeds } = require('@firebase/rules-unit-testing');
const {
  doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc,
  collection, collectionGroup, query, where, limit, setLogLevel,
} = require('firebase/firestore');
const { BASE_CAPS, profile, event, seedBase } = require('./t090a-fixtures');

const PROJECT_ID = 'demo-3b-rv-reg-read';
const RULES_FILE = process.env.RV_REG_READ_RULES || path.resolve(__dirname, '../..', 'firestore.rules');
const RULES = fs.readFileSync(RULES_FILE, 'utf8');
const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080').split(':');

const DEMO = 'rv-demo-event-0001';
const RV = 'U' + '0'.repeat(28) + '0091';
const live = () => ({ reviewer: true, reviewerExpiresAt: Date.now() + 3600e3, role: 'reviewer' });
const expired = () => ({ reviewer: true, reviewerExpiresAt: Date.now() - 60e3, role: 'reviewer' });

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

async function seedWorld() {
  await env.clearFirestore();
  await seedBase(env);
  await seed('roleActivityCapabilities/user', { capabilities: [...BASE_CAPS] });
  await seed('users/' + RV, profile(RV, { role: 'reviewer' }));
  await seed('events/' + DEMO, { ...event(DEMO), privateEvent: true });
  await seed('events/ev_pub', { ...event('ev_pub') });
  await seed('events/' + DEMO + '/registrations/r_rv', { userId: RV, uid: RV, eventId: DEMO, status: 'confirmed' });
  await seed('events/' + DEMO + '/registrations/r_rv_old', { userId: RV, uid: RV, eventId: DEMO, status: 'cancelled' });
  await seed('events/' + DEMO + '/registrations/r_other', { userId: 'other', uid: 'other', eventId: DEMO, status: 'confirmed' });
  await seed('events/ev_pub/registrations/r_pub_other', { userId: 'other', uid: 'other', eventId: 'ev_pub', status: 'confirmed' });
  await seed('events/ev_pub/registrations/r_pub_owner', { userId: 'owner', uid: 'owner', eventId: 'ev_pub', status: 'confirmed' });
}

beforeEach(async () => {
  await seedWorld();
});

describe('審查帳號（未過期）：FC-B 實際查詢讀得到自己的報名', () => {
  test('Q1 本場查詢（DEMO）讀到自己的兩筆報名', async () => {
    const d = db(RV, live());
    const q = query(
      collection(d, 'events/' + DEMO + '/registrations'),
      where('userId', '==', RV)
    );
    const ids = (await assertSucceeds(getDocs(q))).docs.map(x => x.id).sort();
    expect(ids).toEqual(['r_rv', 'r_rv_old']);
  });

  test('Q2 全歷史查詢讀到自己的兩筆報名', async () => {
    const d = db(RV, live());
    const q = query(
      collectionGroup(d, 'registrations'),
      where('userId', '==', RV)
    );
    const ids = (await assertSucceeds(getDocs(q))).docs.map(x => x.id).sort();
    expect(ids).toEqual(['r_rv', 'r_rv_old']);
  });

  test('Q3 首頁下一場查詢（含 status 與 limit）只讀到 confirmed 的那筆', async () => {
    const d = db(RV, live());
    const q = query(
      collectionGroup(d, 'registrations'),
      where('userId', '==', RV),
      where('status', 'in', ['confirmed', 'waitlisted', 'registered']),
      limit(1000)
    );
    const ids = (await assertSucceeds(getDocs(q))).docs.map(x => x.id).sort();
    expect(ids).toEqual(['r_rv']);
  });

  test('Q4 首頁下一場查詢（限定活動，無 status 條件）讀到自己的兩筆報名', async () => {
    const d = db(RV, live());
    const q = query(
      collectionGroup(d, 'registrations'),
      where('userId', '==', RV),
      where('eventId', 'in', [DEMO, 'ev_pub'])
    );
    const ids = (await assertSucceeds(getDocs(q))).docs.map(x => x.id).sort();
    expect(ids).toEqual(['r_rv', 'r_rv_old']);
  });

  test('單筆 getDoc 自己的報名成功', async () => {
    const d = db(RV, live());
    await assertSucceeds(getDoc(doc(d, 'events/' + DEMO + '/registrations/r_rv')));
  });

  test('Q1 用別的活動（ev_pub）且條件是自己：成功但結果為空', async () => {
    const d = db(RV, live());
    const q = query(
      collection(d, 'events/ev_pub/registrations'),
      where('userId', '==', RV)
    );
    const ids = (await assertSucceeds(getDocs(q))).docs.map(x => x.id).sort();
    expect(ids).toEqual([]);
  });
});

describe('審查帳號：別人的報名、沒帶本人條件的查詢一律拒', () => {
  test('getDoc 本場別人的報名被拒', async () => {
    const d = db(RV, live());
    await assertFails(getDoc(doc(d, 'events/' + DEMO + '/registrations/r_other')));
  });

  test('getDoc 別的活動別人的報名被拒', async () => {
    const d = db(RV, live());
    await assertFails(getDoc(doc(d, 'events/ev_pub/registrations/r_pub_other')));
  });

  test('本場 registrations 無條件集合查詢被拒', async () => {
    const d = db(RV, live());
    await assertFails(getDocs(collection(d, 'events/' + DEMO + '/registrations')));
  });

  test('別的活動 registrations 無條件集合查詢被拒', async () => {
    const d = db(RV, live());
    await assertFails(getDocs(collection(d, 'events/ev_pub/registrations')));
  });

  test('collectionGroup registrations 無條件查詢被拒', async () => {
    const d = db(RV, live());
    await assertFails(getDocs(collectionGroup(d, 'registrations')));
  });

  test('Q1 本場但 userId 是別人被拒', async () => {
    const d = db(RV, live());
    const q = query(
      collection(d, 'events/' + DEMO + '/registrations'),
      where('userId', '==', 'other')
    );
    await assertFails(getDocs(q));
  });

  test('Q2 全歷史但 userId 是別人被拒', async () => {
    const d = db(RV, live());
    const q = query(
      collectionGroup(d, 'registrations'),
      where('userId', '==', 'other')
    );
    await assertFails(getDocs(q));
  });

  test('本場依 status 查詢但沒有 userId 條件被拒', async () => {
    const d = db(RV, live());
    const q = query(
      collection(d, 'events/' + DEMO + '/registrations'),
      where('status', '==', 'confirmed')
    );
    await assertFails(getDocs(q));
  });
});

describe('審查帳號：過期或旗標不是布林 true 一律拒', () => {
  test('過期：Q1(DEMO)、Q2、單筆 get r_rv 三者都拒', async () => {
    const d = db(RV, expired());
    await assertFails(getDocs(query(
      collection(d, 'events/' + DEMO + '/registrations'),
      where('userId', '==', RV)
    )));
    await assertFails(getDocs(query(
      collectionGroup(d, 'registrations'),
      where('userId', '==', RV)
    )));
    await assertFails(getDoc(doc(d, 'events/' + DEMO + '/registrations/r_rv')));
  });

  test("reviewer 為字串 'true'：Q2 與單筆 get r_rv 都拒", async () => {
    const d = db(RV, { ...live(), reviewer: 'true' });
    await assertFails(getDocs(query(
      collectionGroup(d, 'registrations'),
      where('userId', '==', RV)
    )));
    await assertFails(getDoc(doc(d, 'events/' + DEMO + '/registrations/r_rv')));
  });

  test('reviewerExpiresAt 為字串：Q2 拒', async () => {
    const d = db(RV, { ...live(), reviewerExpiresAt: String(Date.now() + 3600e3) });
    await assertFails(getDocs(query(
      collectionGroup(d, 'registrations'),
      where('userId', '==', RV)
    )));
  });
});

describe('審查帳號：寫入仍全拒', () => {
  test('updateDoc 自己的報名被拒', async () => {
    const d = db(RV, live());
    await assertFails(updateDoc(
      doc(d, 'events/' + DEMO + '/registrations/r_rv'),
      { status: 'cancelled' }
    ));
  });

  test('setDoc 建立新報名被拒', async () => {
    const d = db(RV, live());
    await assertFails(setDoc(
      doc(d, 'events/' + DEMO + '/registrations/r_new'),
      { userId: RV, uid: RV, eventId: DEMO, status: 'confirmed' }
    ));
  });

  test('deleteDoc 自己的報名被拒', async () => {
    const d = db(RV, live());
    await assertFails(deleteDoc(doc(d, 'events/' + DEMO + '/registrations/r_rv')));
  });
});

describe('一般使用者與未登入：行為不變', () => {
  test("一般使用者 owner（claims {}）：Q2 用 'owner' 成功且只讀到 r_pub_owner", async () => {
    const d = db('owner', {});
    const q = query(
      collectionGroup(d, 'registrations'),
      where('userId', '==', 'owner')
    );
    const ids = (await assertSucceeds(getDocs(q))).docs.map(x => x.id).sort();
    expect(ids).toEqual(['r_pub_owner']);
  });

  test('一般使用者 owner：可讀別人報名單筆與本場未加條件的集合查詢', async () => {
    const d = db('owner', {});
    await assertSucceeds(getDoc(doc(d, 'events/ev_pub/registrations/r_pub_other')));
    await assertSucceeds(getDocs(collection(d, 'events/' + DEMO + '/registrations')));
  });

  test("一般使用者 claims { reviewer: false }：Q2 仍成功", async () => {
    const d = db('owner', { reviewer: false });
    const q = query(
      collectionGroup(d, 'registrations'),
      where('userId', '==', 'owner')
    );
    await assertSucceeds(getDocs(q));
  });

  test('未登入：單筆與 Q2 一律拒', async () => {
    const d = env.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(d, 'events/' + DEMO + '/registrations/r_rv')));
    await assertFails(getDocs(query(
      collectionGroup(d, 'registrations'),
      where('userId', '==', RV)
    )));
  });
});

// D6 模擬器實跑三案的固定版（顧問 §3.1791 第 3 點）：子集合只剩審查帳號自己一筆，照 FC-B loadEventRegistrations 形狀查。
describe('D6 固定三案：示範活動只有審查帳號一筆報名', () => {
  beforeEach(async () => {
    await env.clearFirestore();
    await seed('users/' + RV, { uid: RV, role: 'reviewer' });
    await seed('users/owner', { uid: 'owner', role: 'user' });
    await seed('events/' + DEMO, { id: DEMO, privateEvent: true, title: 'demo' });
    await seed('events/' + DEMO + '/registrations/r_rv', { userId: RV, eventId: DEMO, status: 'confirmed' });
  });
  const regs = d => collection(d, 'events/' + DEMO + '/registrations');

  test('審查帳號查整場 registrations：拒', async () => {
    await assertFails(getDocs(query(regs(db(RV, live())))));
  });
  test("審查帳號 where('userId','==',uid) 查本人：通過且只有 r_rv", async () => {
    const s = await assertSucceeds(getDocs(query(regs(db(RV, live())), where('userId', '==', RV))));
    expect(s.docs.map(x => x.id)).toEqual(['r_rv']);
  });
  test('一般使用者查整場：通過', async () => {
    const s = await assertSucceeds(getDocs(query(regs(db('owner', {})))));
    expect(s.docs.map(x => x.id)).toEqual(['r_rv']);
  });
});
