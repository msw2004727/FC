/**
 * 首頁站內搜尋索引 searchIndex/{docId}（home-search 計畫 §2.2）：
 *   - read：公開（含訪客）；索引只含公開欄位。
 *   - write：一律拒絕（含 super_admin）；只有 Functions（Admin SDK）寫。
 */
const fs = require('fs');
const path = require('path');
const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require('@firebase/rules-unit-testing');
const {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
} = require('firebase/firestore');

const PROJECT_ID = 'demo-search-index-rules';
const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080').split(':');
let testEnv;

jest.setTimeout(30000);

const INDEX = () => ({
  v: 1,
  parts: 1,
  hot: ['足球'],
  syn: '[["羽球","羽毛球"]]',
  data: '[["e","ce_1","週三夜踢","西屯足球場",["足球"],"2026-12-10","open","football",0,""]]',
});

beforeAll(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      host,
      port: Number(port),
      rules: fs.readFileSync(path.resolve(__dirname, '../..', 'firestore.rules'), 'utf8'),
    },
  });
});

beforeEach(async () => {
  await testEnv.clearFirestore();
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'searchIndex', 'public'), INDEX());
    await setDoc(doc(db, 'searchIndex', 'public-2'), { v: 1, part: 2, data: '[]' });
    await setDoc(doc(db, 'users', 'super1'), { uid: 'super1', role: 'super_admin' });
    await setDoc(doc(db, 'users', 'user1'), { uid: 'user1', role: 'user' });
  });
});

afterAll(async () => {
  await testEnv.cleanup();
});

const guest = () => testEnv.unauthenticatedContext().firestore();
const ctx = (uid, role) => testEnv.authenticatedContext(uid, { role }).firestore();

describe('searchIndex 讀取：公開', () => {
  test('訪客可讀 public 與分片', async () => {
    await assertSucceeds(getDoc(doc(guest(), 'searchIndex', 'public')));
    await assertSucceeds(getDoc(doc(guest(), 'searchIndex', 'public-2')));
  });

  test('登入者可讀', async () => {
    await assertSucceeds(getDoc(doc(ctx('user1', 'user'), 'searchIndex', 'public')));
  });

  test('訪客可列出集合', async () => {
    await assertSucceeds(getDocs(collection(guest(), 'searchIndex')));
  });
});

describe('searchIndex 寫入：一律拒絕', () => {
  test('訪客不可寫', async () => {
    await assertFails(setDoc(doc(guest(), 'searchIndex', 'public'), INDEX()));
  });

  test('一般登入者不可建立、更新、刪除', async () => {
    const db = ctx('user1', 'user');
    await assertFails(setDoc(doc(db, 'searchIndex', 'other'), INDEX()));
    await assertFails(updateDoc(doc(db, 'searchIndex', 'public'), { hot: [] }));
    await assertFails(deleteDoc(doc(db, 'searchIndex', 'public')));
  });

  test('super_admin 也不可寫', async () => {
    const db = ctx('super1', 'super_admin');
    await assertFails(setDoc(doc(db, 'searchIndex', 'public'), INDEX()));
    await assertFails(updateDoc(doc(db, 'searchIndex', 'public'), { data: '[]' }));
    await assertFails(deleteDoc(doc(db, 'searchIndex', 'public-2')));
  });
});
