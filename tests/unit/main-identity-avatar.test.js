/**
 * 會員主頭像 commitMainIdentityAvatar：直接跑 functions/index.js 接線後的 handler
 * （vm 載入、記憶體版 Firestore），Storage 與 Auth 換成可記錄呼叫的假實作。
 * 會員代號、網址一律是假資料。
 */
const vm = require('vm');
const { createFakeFirestore, loadFunctionsIndex, FakeTimestamp } = require('./registration-callable-harness');
const { MAX_BYTES, parseMainAvatarCommit, cleanupMainAvatars } = require('../../functions/main-identity-avatar');

const realProcess = vm.runInThisContext('process');
const PROJECT_ID = 'demo-project';
const BUCKET_A = `${PROJECT_ID}.firebasestorage.app`;
const BUCKET_B = `${PROJECT_ID}-asia-east1`;
const BUCKETS = [BUCKET_A, BUCKET_B];

const UID = `U${'1'.repeat(32)}`;
const OTHER = `U${'2'.repeat(32)}`;
const HOUR = 60 * 60 * 1000;

const pathOf = (stamp, uid = UID) => `images/users/${uid}/identities/main/avatar_${stamp}`;
const urlOf = (bucket, path) =>
  `https://firebasestorage.googleapis.com/v0/b/${bucket}/o/${encodeURIComponent(path)}?alt=media&token=abc-123`;
const OLD_PATH = pathOf('1700000000001');
const NEW_PATH = pathOf('1700000000002');
const OLD_URL = urlOf(BUCKET_A, OLD_PATH);
const NEW_URL = urlOf(BUCKET_B, NEW_PATH);
const commitOf = (bucket = BUCKET_B, path = NEW_PATH, url = urlOf(bucket, path)) =>
  ({ avatarUrl: url, avatarStoragePath: path, avatarStorageBucket: bucket });

const storage = {
  files: new Map(), // `${bucket}|${name}` → metadata
  calls: [],
  errors: {},
  instances: 0,
};
const keyOf = (bucket, name) => `${bucket}|${name}`;
const has = (bucket, name) => storage.files.has(keyOf(bucket, name));
function addFile(bucket, name, extra = {}) {
  storage.files.set(keyOf(bucket, name), {
    contentType: 'image/webp', size: '1024', timeCreated: new Date().toISOString(), ...extra,
  });
}
const storageModule = {
  getStorage: () => {
    storage.instances += 1;
    return {
      bucket: (bucket) => ({
        file: (name) => ({
          getMetadata: async () => {
            storage.calls.push(['getMetadata', bucket, name]);
            if (storage.errors.getMetadata) throw storage.errors.getMetadata;
            if (!has(bucket, name)) throw Object.assign(new Error('No such object'), { code: 404 });
            return [storage.files.get(keyOf(bucket, name))];
          },
        }),
        getFiles: async ({ prefix }) => {
          storage.calls.push(['getFiles', bucket, prefix]);
          if (storage.errors.getFiles) throw storage.errors.getFiles;
          const found = [...storage.files.keys()]
            .map((key) => key.split('|'))
            .filter(([b, name]) => b === bucket && name.startsWith(prefix))
            .map(([, name]) => ({
              name,
              metadata: storage.files.get(keyOf(bucket, name)),
              delete: async (options) => {
                storage.calls.push(['delete', bucket, name, options]);
                if (storage.errors.delete) throw storage.errors.delete;
                storage.files.delete(keyOf(bucket, name));
              },
            }));
          return [found];
        },
      }),
    };
  },
};

const auth = { record: { disabled: false }, error: null, calls: 0 };
const authModule = {
  getAuth: () => ({
    getUser: async () => {
      auth.calls += 1;
      if (auth.error) throw auth.error;
      return auth.record;
    },
  }),
};

let savedEnv;
let fn;
let harness;
let fake;

beforeAll(() => {
  savedEnv = [realProcess.env.GCLOUD_PROJECT, process.env.GCLOUD_PROJECT];
  realProcess.env.GCLOUD_PROJECT = PROJECT_ID;
  process.env.GCLOUD_PROJECT = PROJECT_ID;
  const loaded = loadFunctionsIndex({
    stubs: { 'firebase-admin/storage': storageModule, 'firebase-admin/auth': authModule },
  });
  fn = loaded.exports.commitMainIdentityAvatar;
  harness = loaded.harness;
});

afterAll(() => {
  [realProcess, process].forEach((target, i) => {
    if (savedEnv[i] === undefined) delete target.env.GCLOUD_PROJECT;
    else target.env.GCLOUD_PROJECT = savedEnv[i];
  });
});

function seed(userExtra = {}, docs = {}) {
  fake = createFakeFirestore({
    [`users/${UID}`]: {
      uid: UID, role: 'user', displayName: '假名甲', pictureUrl: OLD_URL, photoURL: 'https://example.invalid/p.png',
      ...userExtra,
    },
    [`authSources/${UID}`]: { provider: 'apple' },
    ...docs,
  });
  harness.current = fake;
}

beforeEach(() => {
  seed();
  harness.logs.length = 0;
  storage.files.clear();
  storage.calls.length = 0;
  storage.errors = {};
  auth.record = { disabled: false };
  auth.error = null;
  auth.calls = 0;
  addFile(BUCKET_A, OLD_PATH);
  addFile(BUCKET_B, NEW_PATH);
});

const call = (data = commitOf(), uid = UID) => fn({ auth: uid ? { uid, token: {} } : undefined, data });
const userDoc = () => fake.get(`users/${UID}`);
const rejectsWith = async (promise, code, detail) => {
  await expect(promise).rejects.toMatchObject({ code, details: { code: detail } });
};
const expectUntouched = () => {
  expect(userDoc().pictureUrl).toBe(OLD_URL);
  expect(fake.txWrites()).toEqual([]);
  expect(has(BUCKET_A, OLD_PATH)).toBe(true);
};

describe('接線與成功路徑', () => {
  test('函式選項固定', () => {
    expect(fn.__options).toEqual({
      region: 'asia-east1', timeoutSeconds: 30, memory: '256MiB', minInstances: 0, maxInstances: 5,
    });
  });

  test('設定頭像：寫 pictureUrl、移除 photoURL、寫完才刪舊檔', async () => {
    await expect(call()).resolves.toEqual({ success: true, avatarUrl: NEW_URL });
    expect(userDoc().pictureUrl).toBe(NEW_URL);
    expect('photoURL' in userDoc()).toBe(false);
    expect(userDoc().updatedAt).toBeDefined();
    expect(userDoc().displayName).toBe('假名甲');
    expect(has(BUCKET_A, OLD_PATH)).toBe(false);
    expect(has(BUCKET_B, NEW_PATH)).toBe(true);
    expect(storage.calls).toContainEqual(['delete', BUCKET_A, OLD_PATH, { ignoreNotFound: true }]);
    expect(storage.calls.filter(([op]) => op === 'getFiles')).toEqual(
      BUCKETS.map((bucket) => ['getFiles', bucket, `images/users/${UID}/identities/main/`]),
    );
  });

  test('清除：pictureUrl 恰為空字串、沒有 photoURL、舊檔刪掉', async () => {
    await expect(call({ clear: true })).resolves.toEqual({ success: true, avatarUrl: '' });
    expect(userDoc().pictureUrl).toBe('');
    expect('photoURL' in userDoc()).toBe(false);
    expect(has(BUCKET_A, OLD_PATH)).toBe(false);
    expect(storage.calls.some(([op]) => op === 'getMetadata')).toBe(false);
  });

  test('本來沒有頭像時清除，也寫成空字串', async () => {
    seed({ pictureUrl: null, photoURL: 'https://example.invalid/p.png' });
    await call({ clear: true });
    expect(userDoc().pictureUrl).toBe('');
    expect('photoURL' in userDoc()).toBe(false);
  });

  test('重送同一筆：不重寫，現用檔即使很舊也保留', async () => {
    fake = createFakeFirestore({
      [`users/${UID}`]: { uid: UID, pictureUrl: NEW_URL },
      [`authSources/${UID}`]: { provider: 'apple' },
    });
    harness.current = fake;
    addFile(BUCKET_B, NEW_PATH, { timeCreated: new Date(Date.now() - 5 * HOUR).toISOString() });
    await expect(call()).resolves.toEqual({ success: true, avatarUrl: NEW_URL });
    expect(fake.txWrites()).toEqual([]);
    expect(has(BUCKET_B, NEW_PATH)).toBe(true);
  });

  test('超過 1 小時沒提交的檔清掉；剛上傳的、別的資料夾與別人的都不動', async () => {
    const stale = new Date(Date.now() - 2 * HOUR).toISOString();
    const orphan = pathOf('1700000000003');
    const young = pathOf('1700000000004');
    const sibling = `images/users/${UID}/identities/main2/avatar_1700000000005`;
    const secondary = `images/users/${UID}/identities/secondary/avatar_1700000000006`;
    const others = pathOf('1700000000007', OTHER);
    addFile(BUCKET_A, orphan, { timeCreated: stale });
    addFile(BUCKET_B, young);
    [sibling, secondary, others].forEach((name) => addFile(BUCKET_A, name, { timeCreated: stale }));
    await call();
    expect(has(BUCKET_A, orphan)).toBe(false);
    expect(has(BUCKET_B, young)).toBe(true);
    [sibling, secondary, others].forEach((name) => expect(has(BUCKET_A, name)).toBe(true));
  });
});

describe('輸入', () => {
  test.each([
    ['null', null],
    ['陣列', []],
    ['空物件', {}],
    ['clear 不是 true', { clear: false }],
    ['清除混用其他欄位', { clear: true, avatarUrl: NEW_URL }],
    ['多一欄', { ...commitOf(), extra: 1 }],
    ['少一欄', { avatarUrl: NEW_URL, avatarStoragePath: NEW_PATH }],
    ['別人的路徑', commitOf(BUCKET_B, pathOf('1700000000002', OTHER))],
    ['第二身分資料夾', commitOf(BUCKET_B, `images/users/${UID}/identities/secondary/avatar_1700000000002`)],
    ['多一層子路徑', commitOf(BUCKET_B, `images/users/${UID}/identities/main/x/avatar_1700000000002`)],
    ['檔名位數不符', commitOf(BUCKET_B, pathOf('170000000000'))],
    ['檔名帶副檔名', commitOf(BUCKET_B, `${NEW_PATH}.webp`)],
    ['檔名尾端換行', commitOf(BUCKET_B, `${NEW_PATH}\n`)],
    ['不在位置表的桶', commitOf(`${PROJECT_ID}.appspot.com`)],
    ['網址的桶與欄位不一致', commitOf(BUCKET_B, NEW_PATH, urlOf(BUCKET_A, NEW_PATH))],
    ['網址的路徑與欄位不一致', commitOf(BUCKET_B, NEW_PATH, urlOf(BUCKET_B, OLD_PATH))],
    ['另一個網域', commitOf(BUCKET_B, NEW_PATH, `https://storage.googleapis.com/${BUCKET_B}/${NEW_PATH}?alt=media`)],
    ['網址前面有其他字', commitOf(BUCKET_B, NEW_PATH, `https://example.invalid/?u=${NEW_URL}`)],
    ['其他查詢參數', commitOf(BUCKET_B, NEW_PATH, `${NEW_URL}&x=1`)],
    ['網址超過 500 字', commitOf(BUCKET_B, NEW_PATH, `${NEW_URL}${'a'.repeat(500)}`)],
  ])('%s → AVATAR_INVALID，不寫不刪', async (_label, data) => {
    await rejectsWith(call(data), 'invalid-argument', 'AVATAR_INVALID');
    expectUntouched();
    expect(storage.calls).toEqual([]);
  });

  test('長度上限恰為 500', () => {
    const base = `${NEW_URL.split('token=')[0]}token=`;
    const at = (length) => commitOf(BUCKET_B, NEW_PATH, base + 'a'.repeat(length - base.length));
    expect(parseMainAvatarCommit(at(500), UID, BUCKETS)).not.toBeNull();
    expect(parseMainAvatarCommit(at(501), UID, BUCKETS)).toBeNull();
  });

  test('未登入', async () => {
    await rejectsWith(call(commitOf(), null), 'unauthenticated', 'UNAUTHENTICATED');
    expect(storage.calls).toEqual([]);
  });
});

describe('身分與帳號狀態', () => {
  const forbidden = () => rejectsWith(call(), 'permission-denied', 'AVATAR_FORBIDDEN');

  test.each([
    ['authSources 缺文件', undefined],
    ['不是 Apple 會員', { provider: 'line' }],
  ])('%s：在碰 Storage 與 Auth 之前就拒絕', async (_label, source) => {
    seed({}, { [`authSources/${UID}`]: source });
    await forbidden();
    await rejectsWith(call({ clear: true }), 'permission-denied', 'AVATAR_FORBIDDEN');
    expectUntouched();
    expect(storage.calls).toEqual([]);
    expect(auth.calls).toBe(0);
  });

  test('登入來源讀取失敗時不寫入', async () => {
    const original = fake.db.collection;
    fake.db.collection = (name) => {
      const ref = original(name);
      if (name !== 'authSources') return ref;
      return {
        ...ref,
        doc: (id) => Object.assign(ref.doc(id), {
          get: async () => { throw Object.assign(new Error('unavailable'), { code: 14 }); },
        }),
      };
    };
    await rejectsWith(call(), 'internal', 'AVATAR_FAILED');
    expectUntouched();
  });

  test('核對檔案後登入來源改變：交易內再擋一次', async () => {
    let reads = 0;
    const original = fake.db.runTransaction;
    fake.db.runTransaction = async (callback) => {
      reads += 1;
      fake.put(`authSources/${UID}`, { provider: 'line' });
      return original(callback);
    };
    await forbidden();
    expect(reads).toBe(1);
    expectUntouched();
  });

  test.each([
    ['停用', () => { auth.record = { disabled: true }; }],
    ['查無此人', () => { auth.error = Object.assign(new Error('missing'), { code: 'auth/user-not-found' }); }],
  ])('Auth 帳號%s', async (_label, arrange) => {
    arrange();
    await forbidden();
    expectUntouched();
  });

  test('Auth 查詢失敗時不寫入', async () => {
    auth.error = Object.assign(new Error('backend'), { code: 'auth/internal-error' });
    await rejectsWith(call(), 'internal', 'AVATAR_FAILED');
    expectUntouched();
  });

  test.each([
    ['申請中旗標', { accountDeletionPending: true }, null],
    ['執行中旗標', { accountDeletionExecuting: true }, null],
    ['冷靜期', {}, { state: 'cooling_off' }],
    ['執行中', {}, { state: 'executing' }],
    ['執行中轉人工', {}, { state: 'manual_review', manualFrom: 'executing' }],
  ])('刪除帳號%s', async (_label, userExtra, request) => {
    seed(userExtra, request ? { [`accountDeletionRequests/${UID}`]: request } : {});
    await forbidden();
    await rejectsWith(call({ clear: true }), 'permission-denied', 'AVATAR_FORBIDDEN');
    expectUntouched();
  });

  test('會員文件不存在', async () => {
    fake = createFakeFirestore({ [`authSources/${UID}`]: { provider: 'apple' } });
    harness.current = fake;
    await forbidden();
    expect(fake.has(`users/${UID}`)).toBe(false);
  });
});

describe('檔案核對', () => {
  const invalid = () => rejectsWith(call(), 'failed-precondition', 'AVATAR_FILE_INVALID');

  test('檔案不存在', async () => {
    storage.files.delete(keyOf(BUCKET_B, NEW_PATH));
    await invalid();
    expectUntouched();
  });

  test.each([
    ['svg', { contentType: 'image/svg+xml' }],
    ['gif', { contentType: 'image/gif' }],
    ['沒有類型', { contentType: undefined }],
    ['0 byte', { size: '0' }],
    ['超過 2MB 一個 byte', { size: String(MAX_BYTES + 1) }],
  ])('%s', async (_label, metadata) => {
    addFile(BUCKET_B, NEW_PATH, metadata);
    await invalid();
    expectUntouched();
  });

  test.each(['image/jpeg', 'image/png', 'image/webp'])('%s 恰 2MB 可以', async (contentType) => {
    addFile(BUCKET_B, NEW_PATH, { contentType, size: String(MAX_BYTES) });
    await expect(call()).resolves.toMatchObject({ success: true });
  });

  test('讀檔資訊的其他錯誤 → AVATAR_FAILED', async () => {
    storage.errors.getMetadata = Object.assign(new Error('backend'), { code: 503 });
    await rejectsWith(call(), 'internal', 'AVATAR_FAILED');
    expectUntouched();
  });
});

describe('寫入與清檔失敗', () => {
  test('寫入失敗：舊頭像與舊檔都保留', async () => {
    fake.state.beforeTransactionCommit = () => { throw Object.assign(new Error('commit'), { code: 13 }); };
    await rejectsWith(call(), 'internal', 'AVATAR_FAILED');
    expectUntouched();
    expect(storage.calls.some(([op]) => op === 'delete')).toBe(false);
  });

  test.each(['delete', 'getFiles'])('%s 失敗仍回成功，紀錄遮罩代號且不含網址與路徑', async (op) => {
    storage.errors[op] = Object.assign(new Error(`failed for ${OLD_PATH}`), { code: 403 });
    await expect(call()).resolves.toEqual({ success: true, avatarUrl: NEW_URL });
    expect(userDoc().pictureUrl).toBe(NEW_URL);
    const text = JSON.stringify(harness.logs);
    expect(text).toContain('cleanup failed');
    expect(text).not.toContain(UID);
    expect(text).not.toContain('images/users/');
    expect(text).not.toContain('https://');
  });
});

describe('cleanupMainAvatars（之後的重設功能共用）', () => {
  const run = (options) => cleanupMainAvatars({
    db: fake.db, getStorageAdmin: storageModule.getStorage, logger: { warn: () => {} }, uid: UID, ...options,
  });

  test('all：現用檔以外全刪，不看建立時間', async () => {
    await expect(run({ all: true })).resolves.toEqual({ failed: 0 });
    expect(has(BUCKET_A, OLD_PATH)).toBe(true);
    expect(has(BUCKET_B, NEW_PATH)).toBe(false);
  });

  test('沒有現用頭像時 all 全刪', async () => {
    fake.put(`users/${UID}`, { uid: UID, pictureUrl: '', updatedAt: FakeTimestamp.now() });
    await run({ all: true });
    expect(storage.files.size).toBe(0);
  });

  test('讀不到現用檔就整個不刪', async () => {
    const broken = { collection: () => ({ doc: () => ({ get: async () => { throw new Error('down'); } }) }) };
    await expect(run({ db: broken, all: true })).resolves.toEqual({ failed: 1 });
    expect(storage.files.size).toBe(2);
    expect(storage.calls).toEqual([]);
  });

  test('刪檔失敗回筆數、不丟錯', async () => {
    fake.put(`users/${UID}`, { uid: UID, pictureUrl: '' });
    storage.errors.delete = Object.assign(new Error('denied'), { code: 403 });
    await expect(run({ all: true })).resolves.toEqual({ failed: 2 });
  });
});
