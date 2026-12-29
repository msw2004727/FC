/**
 * 文字過濾詞庫：任何身分（含 admin、super_admin）都不可讀、不可列表、不可寫（沒有明列規則，由 catch-all 拒絕）。
 * 詞庫只走 Functions（Admin SDK）；本檔防止日後不小心開放。
 * 只用本機模擬器，詞庫內容用假詞。
 */
const fs = require('fs');
const path = require('path');
const { initializeTestEnvironment, assertFails } = require('@firebase/rules-unit-testing');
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

// [身分, 取得連線]
const IDENTITIES = [
  ['訪客', () => testEnv.unauthenticatedContext().firestore()],
  ['一般會員', as('user')],
  ['教練', as('coach')],
  ['隊長', as('captain')],
  ['場主', as('venue_owner')],
  ['admin', as('admin')],
  ['super_admin', as('super_admin')],
];

describe.each(IDENTITIES)('%s', (_label, getDb) => {
  test('單筆讀取', async () => {
    for (const id of ['level1', 'level2', 'other']) {
      await assertFails(getDoc(doc(getDb(), 'moderationWords', id)));
    }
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
