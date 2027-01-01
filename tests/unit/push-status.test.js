const { createGetPushStatusHandler, PUSH_STATUS_PERMISSION } = require('../../functions/push-status');

class HttpsError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
function setup({ data, exists = true, fail = false, permissions = [PUSH_STATUS_PERMISSION] } = {}) {
  const get = jest.fn(async () => {
    if (fail) throw new Error('down');
    return { exists, data: () => data };
  });
  const db = { collection: jest.fn(() => ({ doc: jest.fn(() => ({ get })) })) };
  const logger = { error: jest.fn() };
  const run = createGetPushStatusHandler({
    db, HttpsError, logger,
    getCallerAccessContext: async () => ({ hasPermission: (code) => permissions.includes(code) }),
  });
  return { run, get, db, logger };
}
const signedIn = { auth: { uid: 'caller' } };

describe('後台推播狀態', () => {
  test.each([
    [{ sendEnabled: true, inboxPush: true, iosMode: 'on' }, { app: true, inbox: true, pm: false, ios: 'on' }],
    [{ sendEnabled: true, inboxPush: true, pmPush: true, iosMode: 'on' }, { app: true, inbox: true, pm: true, ios: 'on' }],
    [{ sendEnabled: true, pmPush: true, iosMode: 'on' }, { app: true, inbox: false, pm: false, ios: 'on' }],
    [{ sendEnabled: true, inboxPush: true, pmPush: 'true', iosMode: 'on' }, { app: true, inbox: true, pm: false, ios: 'on' }],
    [{ sendEnabled: true, iosMode: 'test', iosTestUid: 'someone' }, { app: true, inbox: false, pm: false, ios: 'test' }],
    [{ sendEnabled: true, inboxPush: 'true', iosMode: 'ON' }, { app: true, inbox: false, pm: false, ios: 'off' }],
    // 總開關關著：其他都不算在送
    [{ sendEnabled: false, inboxPush: true, iosMode: 'on' }, { app: false, inbox: false, pm: false, ios: 'off' }],
    [{}, { app: false, inbox: false, pm: false, ios: 'off' }],
  ])('%j', async (data, expected) => {
    const t = setup({ data });
    // 只回三個狀態，不帶測試收件人代號
    await expect(t.run(signedIn)).resolves.toEqual(expected);
    expect(t.db.collection).toHaveBeenCalledWith('webPushControl');
  });
  test('沒有控制文件：全部關', async () => {
    await expect(setup({ exists: false }).run(signedIn)).resolves.toEqual({ app: false, inbox: false, pm: false, ios: 'off' });
  });
  test('讀取失敗：報錯，不回成關', async () => {
    const t = setup({ fail: true });
    await expect(t.run(signedIn)).rejects.toMatchObject({ code: 'unavailable' });
  });
  test('沒登入、沒權限：不讀', async () => {
    const t = setup({ data: {}, permissions: ['admin.notif.toggle'] });
    await expect(t.run({})).rejects.toMatchObject({ code: 'unauthenticated' });
    await expect(t.run(signedIn)).rejects.toMatchObject({ code: 'permission-denied' });
    expect(t.get).not.toHaveBeenCalled();
  });
});
