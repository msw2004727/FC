/**
 * 文字過濾詞庫：一級、二級都只有管理員可單筆讀；不可列表、不可寫。
 * 只用本機模擬器，詞庫內容用假詞。
 */
const fs = require('fs');
const path = require('path');
const { initializeTestEnvironment, assertFails, assertSucceeds } = require('@firebase/rules-unit-testing');
const { doc, getDoc, getDocs, collection, setDoc, updateDoc, deleteDoc } = require('firebase/firestore');

const PROJECT_ID = 'demo-rules-test';
const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080').split(':');
let testEnv;

jest.setTimeout(30000);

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
    for (const id of ['level1', 'level2', 'other']) {
      await setDoc(doc(db, 'moderationWords', id), { version: 1, zh: [], en: [], except: [] });
    }
  });
});

afterAll(async () => {
  await testEnv.cleanup();
});

const as = (role) => () => testEnv.authenticatedContext(`uid_${role}`, { role }).firestore();

// [身分, 取得連線, 可讀]
const IDENTITIES = [
  ['訪客', () => testEnv.unauthenticatedContext().firestore(), false],
  ['一般會員', as('user'), false],
  ['教練', as('coach'), false],
  ['隊長', as('captain'), false],
  ['場主', as('venue_owner'), false],
  ['admin', as('admin'), true],
  ['super_admin', as('super_admin'), true],
];

describe.each(IDENTITIES)('%s', (_label, getDb, canRead) => {
  test('單筆讀取', async () => {
    const check = (allowed) => (allowed ? assertSucceeds : assertFails);
    await check(canRead)(getDoc(doc(getDb(), 'moderationWords', 'level1')));
    await check(canRead)(getDoc(doc(getDb(), 'moderationWords', 'level2')));
    await assertFails(getDoc(doc(getDb(), 'moderationWords', 'other')));
  });

  test('不能列表', async () => {
    await assertFails(getDocs(collection(getDb(), 'moderationWords')));
  });

  test('不能寫入', async () => {
    for (const id of ['level1', 'level2']) {
      await assertFails(setDoc(doc(getDb(), 'moderationWords', id), { zh: [] }));
      await assertFails(updateDoc(doc(getDb(), 'moderationWords', id), { version: 9 }));
      await assertFails(deleteDoc(doc(getDb(), 'moderationWords', id)));
    }
    await assertFails(setDoc(doc(getDb(), 'moderationWords', 'level3'), { zh: [] }));
  });
});
