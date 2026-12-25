/**
 * resetReportedProfile：直接跑 functions/index.js 接線後的 handler（真的權限讀取與稽核寫入），
 * 記憶體版 Firestore，Storage 換成假實作。會員代號、暱稱、網址一律是假資料。
 */
const vm = require('vm');
const { createFakeFirestore, loadFunctionsIndex } = require('./registration-callable-harness');

const realProcess = vm.runInThisContext('process');
const PROJECT_ID = 'demo-project';
const BUCKETS = [`${PROJECT_ID}.firebasestorage.app`, `${PROJECT_ID}-asia-east1`];

const member = (ch) => `U${ch.repeat(32)}`;
const ADMIN = member('a');
const TARGET = member('b');
const PEER = member('c');
const TARGET_ID = 'd'.repeat(40);
const OLD_NAME = '假名乙';
const OLD_PICTURE = 'https://example.invalid/old-picture.webp';
const FILE = (stamp) => `images/users/${TARGET}/identities/main/avatar_${stamp}`;

const storage = { files: new Set(), calls: [], errors: {} };
const storageModule = {
  getStorage: () => ({
    bucket: (bucket) => ({
      getFiles: async ({ prefix }) => {
        storage.calls.push(['getFiles', bucket, prefix]);
        if (storage.errors.getFiles) throw storage.errors.getFiles;
        return [[...storage.files]
          .filter((key) => key.startsWith(`${bucket}|${prefix}`))
          .map((key) => ({
            name: key.split('|')[1],
            metadata: { timeCreated: new Date().toISOString() },
            delete: async () => {
              if (storage.errors.delete) throw storage.errors.delete;
              storage.files.delete(key);
            },
          }))];
      },
    }),
  }),
};

let savedEnv;
let fns;
let harness;
let fake;

beforeAll(() => {
  savedEnv = [realProcess.env.GCLOUD_PROJECT, process.env.GCLOUD_PROJECT];
  realProcess.env.GCLOUD_PROJECT = PROJECT_ID;
  process.env.GCLOUD_PROJECT = PROJECT_ID;
  const loaded = loadFunctionsIndex({ stubs: { 'firebase-admin/storage': storageModule } });
  fns = loaded.exports;
  harness = loaded.harness;
});

afterAll(() => {
  [realProcess, process].forEach((target, i) => {
    if (savedEnv[i] === undefined) delete target.env.GCLOUD_PROJECT;
    else target.env.GCLOUD_PROJECT = savedEnv[i];
  });
});

// docs 裡值為 undefined 代表拿掉該文件
function seed(docs = {}) {
  const all = {
    [`users/${ADMIN}`]: { uid: ADMIN, role: 'super_admin' },
    [`users/${TARGET}`]: {
      uid: TARGET, role: 'user', displayName: OLD_NAME, pictureUrl: OLD_PICTURE, photoURL: OLD_PICTURE, gender: 'x',
    },
    [`authSources/${TARGET}`]: { provider: 'apple' },
    [`reportTargets/${TARGET_ID}`]: { targetType: 'user', status: 'open', reportedUid: TARGET, ids: { uid: TARGET } },
    ...docs,
  };
  fake = createFakeFirestore(Object.fromEntries(Object.entries(all).filter(([, v]) => v !== undefined)));
  harness.current = fake;
}

beforeEach(() => {
  seed();
  harness.logs.length = 0;
  storage.calls.length = 0;
  storage.errors = {};
  storage.files = new Set([`${BUCKETS[0]}|${FILE(1)}`, `${BUCKETS[1]}|${FILE(2)}`]);
});

const call = (uid = ADMIN, data = { reportTargetId: TARGET_ID }) =>
  fns.resetReportedProfile({ auth: uid ? { uid, token: {} } : undefined, data });
const user = (uid = TARGET) => fake.get(`users/${uid}`);
const auditEntries = () => fake.paths().filter((p) => p.startsWith('auditLogsByDay/')).map((p) => fake.get(p));
const rejectsWith = async (promise, code, detail) => {
  await expect(promise).rejects.toMatchObject({ code, details: { code: detail } });
};
const expectUntouched = () => {
  expect(fake.txWrites()).toEqual([]);
  expect(storage.files.size).toBe(2);
  expect(storage.calls).toEqual([]);
  expect(auditEntries()).toEqual([]);
};
const notAllowed = async (uid) => {
  await rejectsWith(call(uid), 'failed-precondition', 'RESET_NOT_ALLOWED');
  expectUntouched();
};
// 讓指定集合的直接讀取或交易讀取丟錯
function breakReads(collection) {
  const originalCollection = fake.db.collection;
  const originalRun = fake.db.runTransaction;
  const boom = () => { throw Object.assign(new Error('unavailable'), { code: 14 }); };
  if (collection === 'customRoles') {
    fake.db.collection = (name) => (name === collection ? { get: async () => boom() } : originalCollection(name));
    return;
  }
  fake.db.runTransaction = (body) => originalRun((tx) => body({
    ...tx,
    get: async (ref) => (ref.path.startsWith(`${collection}/`) ? boom() : tx.get(ref)),
    getAll: async (...refs) => (refs.some((ref) => ref.path.startsWith(`${collection}/`)) ? boom() : tx.getAll(...refs)),
  }));
}

describe('重設成功', () => {
  test('函式選項固定', () => {
    expect(fns.resetReportedProfile.__options).toEqual({
      region: 'asia-east1', timeoutSeconds: 20, memory: '256MiB', minInstances: 0, maxInstances: 2,
    });
  });

  test('改暱稱、清頭像、刪檔；不自動結案、其他欄位不動', async () => {
    const report = fake.get(`reportTargets/${TARGET_ID}`);
    await expect(call()).resolves.toEqual({ ok: true, filesDeleted: true });
    expect(user()).toMatchObject({ displayName: '新會員', pictureUrl: '', role: 'user', gender: 'x' });
    expect('photoURL' in user()).toBe(false);
    expect(user().updatedAt).toBeDefined();
    expect(storage.files.size).toBe(0);
    expect(storage.calls).toEqual(BUCKETS.map((b) => ['getFiles', b, `images/users/${TARGET}/identities/main/`]));
    expect(fake.get(`reportTargets/${TARGET_ID}`)).toEqual(report);
    expect(fake.txWrites().map((w) => w.path)).toEqual([`users/${TARGET}`]);
  });

  test('稽核逐欄：只有操作者與 reportTargetId，紀錄不含原暱稱、原圖與會員代號', async () => {
    await call();
    const entries = auditEntries();
    expect(entries).toHaveLength(1);
    const { createdAt, dayKey, timeKey, expiresAt, ...rest } = entries[0];
    expect(rest).toEqual({
      actorUid: ADMIN,
      actorName: expect.any(String),
      actorRole: 'super_admin',
      action: 'moderation_profile_reset',
      targetType: 'system',
      targetId: '',
      targetLabel: '',
      result: 'success',
      source: 'cloud_function',
      meta: { reportTargetId: TARGET_ID },
    });
    const text = JSON.stringify([entries, harness.logs]);
    expect(text).not.toContain(OLD_NAME);
    expect(text).not.toContain('example.invalid');
    expect(text).not.toContain(TARGET);
  });

  test('可以重按：值相同也照跑刪檔', async () => {
    storage.errors.delete = Object.assign(new Error('denied'), { code: 403 });
    await expect(call()).resolves.toEqual({ ok: true, filesDeleted: false });
    expect(user().displayName).toBe('新會員');
    expect(auditEntries()).toHaveLength(1);
    storage.errors = {};
    await expect(call()).resolves.toEqual({ ok: true, filesDeleted: true });
    expect(storage.files.size).toBe(0);
  });

  test('列檔失敗仍回成功，filesDeleted 為 false；紀錄不含代號', async () => {
    storage.errors.getFiles = Object.assign(new Error(`denied ${FILE(1)}`), { code: 403 });
    await expect(call()).resolves.toEqual({ ok: true, filesDeleted: false });
    expect(JSON.stringify(harness.logs)).not.toContain(TARGET);
  });

  test('稽核寫入失敗仍回成功', async () => {
    const original = fake.db.collection;
    fake.db.collection = (name) => {
      if (name === 'auditLogsByDay') throw Object.assign(new Error('down'), { code: 14 });
      return original(name);
    };
    await expect(call()).resolves.toEqual({ ok: true, filesDeleted: true });
    expect(user().displayName).toBe('新會員');
    expect(JSON.stringify(harness.logs)).toContain('audit failed');
  });

  test('冷靜期內可以重設', async () => {
    seed({ [`accountDeletionRequests/${TARGET}`]: { state: 'cooling_off' } });
    await expect(call()).resolves.toMatchObject({ ok: true });
  });

  test('有 admin.reports.resolve 的管理員可以重設層級較低的會員', async () => {
    seed({
      [`users/${ADMIN}`]: { uid: ADMIN, role: 'admin' },
      [`users/${TARGET}`]: { uid: TARGET, role: 'coach', displayName: OLD_NAME },
      'rolePermissions/admin': { permissions: ['admin.reports.resolve'] },
    });
    await expect(call()).resolves.toMatchObject({ ok: true });
  });

  test('稽核代碼只由伺服器寫，writeAuditLog 不收', async () => {
    await expect(fns.writeAuditLog({ auth: { uid: ADMIN, token: {} }, data: { action: 'moderation_profile_reset' } }))
      .rejects.toMatchObject({ code: 'invalid-argument' });
    expect(auditEntries()).toEqual([]);
  });
});

describe('呼叫者與輸入', () => {
  test('未登入', async () => {
    await rejectsWith(call(null), 'unauthenticated', 'UNAUTHENTICATED');
    expectUntouched();
  });

  test.each([
    ['只有查看權限', ['admin.reports.entry']],
    ['沒有權限', []],
  ])('%s', async (_label, permissions) => {
    seed({
      [`users/${ADMIN}`]: { uid: ADMIN, role: 'admin' },
      'rolePermissions/admin': { permissions },
    });
    await rejectsWith(call(), 'permission-denied', 'REPORT_FORBIDDEN');
    expectUntouched();
  });

  test.each([
    ['沒有資料', null],
    ['空物件', {}],
    ['多帶會員代號', { reportTargetId: TARGET_ID, uid: TARGET }],
    ['只帶會員代號', { uid: TARGET }],
    ['長度不符', { reportTargetId: 'd'.repeat(39) }],
    ['大寫', { reportTargetId: 'D'.repeat(40) }],
    ['陣列', { reportTargetId: [TARGET_ID] }],
  ])('%s → REPORT_INVALID', async (_label, data) => {
    await rejectsWith(call(ADMIN, data), 'invalid-argument', 'REPORT_INVALID');
    expectUntouched();
  });
});

describe('檢舉紀錄與對象', () => {
  const report = (overrides) => ({
    [`reportTargets/${TARGET_ID}`]: { targetType: 'user', status: 'open', reportedUid: TARGET, ...overrides },
  });

  test('找不到', async () => {
    seed({ [`reportTargets/${TARGET_ID}`]: undefined });
    await rejectsWith(call(), 'not-found', 'REPORT_TARGET_NOT_FOUND');
    expectUntouched();
  });

  test.each(['comment', 'reply', 'event', 'team'])('%s 類檢舉', async (targetType) => {
    seed(report({ targetType }));
    await notAllowed();
  });

  test('已結案', async () => {
    seed(report({ status: 'resolved' }));
    await rejectsWith(call(), 'failed-precondition', 'REPORT_ALREADY_RESOLVED');
    expectUntouched();
  });

  test.each([
    ['缺代號', undefined],
    ['格式不符', 'u1'],
    ['帶斜線', `${member('b')}/identities`],
  ])('被檢舉代號%s：不拿去組路徑', async (_label, reportedUid) => {
    const extra = reportedUid ? { [`authSources/${reportedUid.split('/')[0]}`]: { provider: 'apple' } } : {};
    seed({
      [`reportTargets/${TARGET_ID}`]: { targetType: 'user', status: 'open', ...(reportedUid ? { reportedUid } : {}) },
      ...(reportedUid === 'u1' ? { 'users/u1': { role: 'user' }, ...extra } : {}),
    });
    await notAllowed();
  });

  test('會員文件不存在', async () => {
    seed({ [`users/${TARGET}`]: undefined });
    await notAllowed();
    expect(fake.has(`users/${TARGET}`)).toBe(false);
  });

  test.each([
    ['缺登入來源文件', undefined],
    ['LINE 會員', { provider: 'line' }],
  ])('%s', async (_label, source) => {
    seed({ [`authSources/${TARGET}`]: source });
    await notAllowed();
  });

  test.each([
    ['執行中旗標', { accountDeletionExecuting: true }, undefined],
    ['執行中', {}, { state: 'executing' }],
    ['執行中轉人工', {}, { state: 'manual_review', manualFrom: 'executing' }],
  ])('刪除帳號%s', async (_label, userExtra, request) => {
    seed({
      [`users/${TARGET}`]: { uid: TARGET, role: 'user', displayName: OLD_NAME, ...userExtra },
      [`accountDeletionRequests/${TARGET}`]: request,
    });
    await notAllowed();
  });

  test.each(['users', 'authSources', 'accountDeletionRequests', 'reportTargets', 'customRoles'])(
    '%s 讀取失敗不放行', async (collection) => {
      breakReads(collection);
      await rejectsWith(call(), 'internal', 'RESET_FAILED');
      expectUntouched();
    },
  );
});

describe('層級', () => {
  const asAdmin = (targetRole, docs = {}) => seed({
    [`users/${ADMIN}`]: { uid: ADMIN, role: 'admin' },
    [`users/${TARGET}`]: { uid: TARGET, role: targetRole, displayName: OLD_NAME },
    'rolePermissions/admin': { permissions: ['admin.reports.resolve'] },
    ...docs,
  });

  test('對自己', async () => {
    seed({
      [`authSources/${ADMIN}`]: { provider: 'apple' },
      [`reportTargets/${TARGET_ID}`]: { targetType: 'user', status: 'open', reportedUid: ADMIN },
    });
    await notAllowed();
    expect(user(ADMIN).displayName).toBeUndefined();
  });

  test.each(['super_admin', 'admin', 'no_such_role_level_super'])('admin 對 %s', async (targetRole) => {
    asAdmin(targetRole, targetRole === 'no_such_role_level_super' ? {
      'customRoles/no_such_role_level_super': { insertAfter: 'missing_anchor' },
    } : {});
    await notAllowed();
  });

  test('同層級的另一位最高管理員', async () => {
    seed({
      [`users/${PEER}`]: { uid: PEER, role: 'super_admin' },
      [`authSources/${PEER}`]: { provider: 'apple' },
      [`reportTargets/${TARGET_ID}`]: { targetType: 'user', status: 'open', reportedUid: PEER },
    });
    await notAllowed();
  });
});
