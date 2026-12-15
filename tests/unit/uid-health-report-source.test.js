/**
 * 讀取權限收斂：UID 檢查頁改讀 adminReports/uidHealth
 * 對象：js/modules/user-admin/user-admin-uid-health.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function loadApp({ docs = {}, getError = null } = {}) {
  const source = fs.readFileSync(
    path.join(__dirname, '../../js/modules/user-admin/user-admin-uid-health.js'),
    'utf8',
  );
  const reads = [];
  const host = { innerHTML: '' };
  const sandbox = {
    App: {
      hasPermission: (code) => code === 'admin.repair.data_sync',
      _formatSyncConfigLogTime: () => '2026/12/15 10:00',
    },
    db: {
      collection: (c) => ({
        doc: (d) => ({
          get: async () => {
            reads.push(`${c}/${d}`);
            if (getError) throw getError;
            const data = docs[`${c}/${d}`];
            return { exists: !!data, data: () => data };
          },
        }),
      }),
    },
    document: { getElementById: (id) => (id === 'uid-health-panel-host' ? host : null) },
    escapeHTML: (s) => String(s),
    console: { log() {}, warn() {}, error() {} },
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return { App: sandbox.App, reads, host };
}

const REPORT = { status: 'warning', scannedDocs: 12, warnings: 2, errors: 0, dataChanges: 0, sections: [] };

describe('讀取權限收斂：UID 檢查報告來源', () => {
  test('面板讀 adminReports/uidHealth 的 report，不再讀 siteConfig/realtimeConfig', async () => {
    const { App, reads, host } = loadApp({ docs: { 'adminReports/uidHealth': { report: REPORT } } });
    await App.renderUidHealthCheckPanel();
    expect(reads).toEqual(['adminReports/uidHealth']);
    expect(App._uidHealthLastReport).toEqual(REPORT);
    expect(host.innerHTML).toContain('警告');
  });

  test('新文件不存在時顯示尚未檢查', async () => {
    const { App, host } = loadApp();
    await App.renderUidHealthCheckPanel();
    expect(App._uidHealthLastReport).toBeNull();
    expect(host.innerHTML).toContain('尚未執行 UID 健康檢查。');
  });

  test('讀取被拒時不拋錯，照常畫出面板', async () => {
    const err = Object.assign(new Error('denied'), { code: 'permission-denied' });
    const { App, host } = loadApp({ getError: err });
    await App.renderUidHealthCheckPanel();
    expect(host.innerHTML).toContain('尚未執行 UID 健康檢查。');
  });

  test('複製報告用的 _loadUidHealthLastReport 也讀新文件；有快取時不重讀', async () => {
    const { App, reads } = loadApp({ docs: { 'adminReports/uidHealth': { report: REPORT } } });
    await expect(App._loadUidHealthLastReport()).resolves.toEqual(REPORT);
    await expect(App._loadUidHealthLastReport()).resolves.toEqual(REPORT);
    expect(reads).toEqual(['adminReports/uidHealth']);
  });
});
