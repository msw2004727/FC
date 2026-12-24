/**
 * users 主暱稱 80 字上限：建立時檢查；更新只在 displayName 有變動時檢查。
 * 另以正式 Rules 驗證沒有 lineUserId、pictureUrl 的 Apple 會員文件可建立、更新、留言、回覆。
 * 使用 emulator；不連正式資料。
 */
const fs = require('fs');
const path = require('path');
const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require('@firebase/rules-unit-testing');
const {
  doc,
  setDoc,
  updateDoc,
  serverTimestamp,
  setLogLevel,
} = require('firebase/firestore');

// projectId 只能小寫（見 rules-budget skill）。
const PROJECT_ID = 'demo-users-display-name-limit';
const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080').split(':');

const NEW_UID = 'uid_new';
const OLD_UID = 'uid_long';
const APPLE_UID = 'uid_apple';
const OTHER_UID = 'uid_other';
const EVENT_DOC_ID = 'name_limit_event_doc';
const EVENT_ID = 'name_limit_event';
const LONG_NAME = '長'.repeat(100);

// Rules 的 size()（模擬器實測）與 JavaScript 的 length 同樣以 UTF-16 單位計：
// 中文、英文每字 1；這裡用的表情符號每個 2，所以 40 個就是 80。
const NAMES = [
  ['英文', 'a'.repeat(80), 'a'.repeat(81)],
  ['中文', '名'.repeat(80), '名'.repeat(81)],
  ['表情符號', '😀'.repeat(40), `${'😀'.repeat(40)}a`],
];

let testEnv;

jest.setTimeout(30000);

beforeAll(async () => {
  setLogLevel('error');
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      host,
      port: Number(port),
      rules: fs.readFileSync(path.resolve(__dirname, '../..', 'firestore.rules'), 'utf8'),
    },
  });
}, 60000);

beforeEach(async () => {
  await testEnv.clearFirestore();
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'users', OLD_UID), {
      uid: OLD_UID, lineUserId: OLD_UID, displayName: LONG_NAME, role: 'user',
    });
    await setDoc(doc(db, 'events', EVENT_DOC_ID), {
      id: EVENT_ID,
      status: 'open',
      creatorUid: OTHER_UID,
      ownerUid: OTHER_UID,
      endTimestamp: new Date('2099-01-01T00:00:00Z'),
    });
    await setDoc(doc(db, 'events', EVENT_DOC_ID, 'comments', 'parent'), {
      eventId: EVENT_ID,
      authorUid: OTHER_UID,
      visibility: 'public',
      replyLocked: false,
      deleted: false,
    });
  });
});

afterAll(async () => {
  if (testEnv) await testEnv.cleanup();
});

const dbAs = (uid) => testEnv.authenticatedContext(uid, { role: 'user' }).firestore();

// Apple 會員建檔形狀：同 LINE 新會員，但沒有 lineUserId 與 pictureUrl。
function appleDoc(uid, displayName = '新會員') {
  return {
    uid, displayName,
    role: 'user', exp: 0, level: 1,
    gender: null, birthday: null, region: null, sports: null,
    teamId: null, teamName: null, titleBig: null, titleNormal: null,
    totalGames: 0, completedGames: 0, attendanceRate: 0, badgeCount: 0,
    createdAt: serverTimestamp(), lastLogin: serverTimestamp(),
  };
}

const lineDoc = (uid, displayName) => ({
  ...appleDoc(uid, displayName), lineUserId: uid, pictureUrl: null,
});

const createUser = (data) => setDoc(doc(dbAs(data.uid), 'users', data.uid), data);

// 兩條本人更新路徑的欄位組合互斥：updatedAt 只在個人資料路徑、lastLogin 只在登入路徑。
const UPDATE_PATHS = [
  ['個人資料更新', () => ({ updatedAt: serverTimestamp() })],
  ['登入更新', () => ({ lastLogin: serverTimestamp() })],
];

const updateUser = (uid, data) => updateDoc(doc(dbAs(uid), 'users', uid), data);

describe.each(NAMES)('建立會員文件：%s', (_label, atLimit, overLimit) => {
  test.each([['LINE 會員', lineDoc], ['Apple 會員', appleDoc]])('%s：長度 80 允許、81 拒絕', async (_kind, build) => {
    expect([atLimit.length, overLimit.length]).toEqual([80, 81]);
    await assertFails(createUser(build(NEW_UID, overLimit)));
    await assertSucceeds(createUser(build(NEW_UID, atLimit)));
  });
});

test('建立：空字串拒絕', async () => {
  await assertFails(createUser(appleDoc(NEW_UID, '')));
});

describe.each(UPDATE_PATHS)('%s', (_path, stamp) => {
  beforeEach(async () => {
    await assertSucceeds(createUser(appleDoc(APPLE_UID)));
  });

  test.each(NAMES)('%s暱稱：長度 80 允許、81 拒絕', async (_label, atLimit, overLimit) => {
    await assertFails(updateUser(APPLE_UID, { displayName: overLimit, ...stamp() }));
    await assertSucceeds(updateUser(APPLE_UID, { displayName: atLimit, ...stamp() }));
  });

  test('既有超過上限的會員：不改暱稱仍可更新', async () => {
    await assertSucceeds(updateUser(OLD_UID, stamp()));
  });

  test('既有超過上限的會員：暱稱送原值視為沒有變動', async () => {
    await assertSucceeds(updateUser(OLD_UID, { displayName: LONG_NAME, ...stamp() }));
  });

  test('既有超過上限的會員：不能改成另一個超過上限的暱稱，可改短', async () => {
    await assertFails(updateUser(OLD_UID, { displayName: '長'.repeat(99), ...stamp() }));
    await assertSucceeds(updateUser(OLD_UID, { displayName: '短名', ...stamp() }));
  });
});

test('既有超過上限的會員：改地區仍可', async () => {
  await assertSucceeds(updateUser(OLD_UID, { region: '台北市', updatedAt: serverTimestamp() }));
});

describe('Apple 會員文件（沒有 lineUserId、pictureUrl）', () => {
  function post(kind, name) {
    const data = {
      eventId: EVENT_ID,
      authorUid: APPLE_UID,
      authorName: name,
      authorPhoto: '',
      identitySnapshot: { identityId: 'main', displayName: name, avatarUrl: '' },
      body: '內容',
      deleted: false,
      likeCount: 0,
      recentLikers: [],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
      ...(kind === '留言'
        ? { visibility: 'public', replyLocked: false, replyCount: 0 }
        : { commentId: 'parent' }),
    };
    const segments = kind === '留言' ? ['comments', 'new'] : ['comments', 'parent', 'replies', 'new'];
    return setDoc(doc(dbAs(APPLE_UID), 'events', EVENT_DOC_ID, ...segments), data);
  }

  beforeEach(async () => {
    await assertSucceeds(createUser(appleDoc(APPLE_UID)));
  });

  test.each(['留言', '回覆'])('預設暱稱可%s', async (kind) => {
    await assertSucceeds(post(kind, '新會員'));
  });

  test.each(['留言', '回覆'])('暱稱改成長度 80（40 個表情符號）後可%s', async (kind) => {
    const name = '😀'.repeat(40);
    await assertSucceeds(updateUser(APPLE_UID, { displayName: name, updatedAt: serverTimestamp() }));
    await assertSucceeds(post(kind, name));
  });
});
