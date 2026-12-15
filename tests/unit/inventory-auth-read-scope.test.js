/**
 * 庫存頁讀取範圍：inv_settings/config 讀取被拒時顯示無權限頁
 * 對象：inventory/js/inv-auth.js#checkPermission
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function loadInvAuth({ getImpl }) {
  const source = fs.readFileSync(path.join(__dirname, '../../inventory/js/inv-auth.js'), 'utf8');
  const statusEl = { textContent: '' };
  const showPage = jest.fn();
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    auth: { currentUser: { uid: 'U_TEST_MEMBER' } },
    db: {
      collection: () => ({
        doc: () => ({ get: getImpl, update: jest.fn() }),
      }),
    },
    document: { getElementById: (id) => (id === 'inv-login-status' ? statusEl : null) },
    InvApp: { showPage, updateUserUI: jest.fn(), checkAnnouncements: jest.fn() },
  };
  vm.createContext(sandbox);
  vm.runInContext(`${source}\nthis.InvAuth = InvAuth;`, sandbox);
  return { InvAuth: sandbox.InvAuth, statusEl, showPage };
}

describe('inv_settings 讀取範圍：庫存頁權限檢查', () => {
  test('讀取被拒（permission-denied）時顯示無權限頁，不顯示錯誤文字', async () => {
    const err = Object.assign(new Error('Missing or insufficient permissions.'), { code: 'permission-denied' });
    const { InvAuth, statusEl, showPage } = loadInvAuth({ getImpl: () => Promise.reject(err) });
    await InvAuth.checkPermission();
    expect(showPage).toHaveBeenCalledWith('page-unauthorized');
    expect(statusEl.textContent).toBe('');
    expect(InvAuth.isAdmin).toBe(false);
  });

  test('其他錯誤維持原本的「權限檢查失敗」訊息', async () => {
    const err = Object.assign(new Error('network down'), { code: 'unavailable' });
    const { InvAuth, statusEl, showPage } = loadInvAuth({ getImpl: () => Promise.reject(err) });
    await InvAuth.checkPermission();
    expect(showPage).not.toHaveBeenCalled();
    expect(statusEl.textContent).toBe('權限檢查失敗：network down');
  });

  test('讀到設定但不在 adminUids 時，照舊顯示無權限頁', async () => {
    const { InvAuth, showPage } = loadInvAuth({
      getImpl: () => Promise.resolve({ exists: true, data: () => ({ adminUids: ['U_OTHER'] }) }),
    });
    await InvAuth.checkPermission();
    expect(showPage).toHaveBeenCalledWith('page-unauthorized');
    expect(InvAuth.isAdmin).toBe(false);
  });
});
