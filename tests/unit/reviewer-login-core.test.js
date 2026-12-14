const crypto = require('crypto');

const core = require('../../functions/reviewer-login-core');

const NOW = Date.parse('2026-12-15T00:00:00Z');
const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;
const PW_A = 'Fake-Reviewer-Pw-Alpha-0001';
const PW_B = 'Fake-Reviewer-Pw-Bravo-0002';

function uid(tail) {
  return `U${'0'.repeat(28)}${tail}`;
}

function snap(exists, data) {
  return { exists, data: () => data };
}

describe('reviewer-login-core：保留區', () => {
  test('只接受 009x', () => {
    for (let i = 0; i <= 9; i += 1) expect(core.isReviewerUid(uid(`009${i}`))).toBe(i !== 8);
    for (const tail of ['0001', '0011', '0012', '0089', '0100', '0990']) {
      expect(core.isReviewerUid(uid(tail))).toBe(false);
    }
    expect(core.isReviewerUid(`U${'0123456789abcdef'.repeat(2)}`)).toBe(false);
    expect(core.isReviewerUid(undefined)).toBe(false);
  });

  test('與 QA 保留區格式相容但不重疊 QA 既有 persona', () => {
    const { QA_UID_RE } = require('../../functions/qa-test-mode-core');
    expect(QA_UID_RE.test(uid('0091'))).toBe(true);
    for (const tail of ['0001', '0002', '0003', '0011', '0012']) {
      expect(core.isReviewerUid(uid(tail))).toBe(false);
    }
  });
});

describe('reviewer-login-core：parseReviewerSecret', () => {
  test('到期可省略', () => {
    const { entries, invalidCount } = core.parseReviewerSecret(`reviewer:${PW_A}`, { nowMs: NOW });
    expect(invalidCount).toBe(0);
    expect(entries).toEqual([{ agentId: 'reviewer', password: PW_A, expiresAtMs: Infinity }]);
  });

  test('到期最長 400 天，超過整筆無效', () => {
    const ok = new Date(NOW + 400 * DAY_MS).toISOString();
    const over = new Date(NOW + 400 * DAY_MS + 60000).toISOString();
    expect(core.parseReviewerSecret(`reviewer:${PW_A}|${ok}`, { nowMs: NOW }).entries).toHaveLength(1);
    const parsed = core.parseReviewerSecret(`reviewer:${PW_A}|${over}`, { nowMs: NOW });
    expect(parsed.entries).toHaveLength(0);
    expect(parsed.invalidCount).toBe(1);
  });

  test('重複 agentId 全部作廢、重複密碼全部作廢', () => {
    const dupAgent = core.parseReviewerSecret(`reviewer:${PW_A}\nreviewer:${PW_B}`, { nowMs: NOW });
    expect(dupAgent.entries).toHaveLength(0);
    expect(dupAgent.invalidCount).toBe(2);
    const dupPw = core.parseReviewerSecret(`reviewer:${PW_A};autotest:${PW_A}`, { nowMs: NOW });
    expect(dupPw.entries).toHaveLength(0);
  });

  test('格式不符的筆數無效', () => {
    const lines = [
      'reviewer:short',
      `Bad Agent:${PW_A}`,
      `:${PW_A}`,
      `reviewer:${PW_A}|2026-02-30T00:00Z`,
      `reviewer:${PW_A}|x|y`,
    ];
    for (const line of lines) {
      expect(core.parseReviewerSecret(line, { nowMs: NOW }).entries).toHaveLength(0);
    }
    expect(core.parseReviewerSecret(undefined, { nowMs: NOW })).toEqual({ entries: [], invalidCount: 0 });
    expect(core.parseReviewerSecret('', { nowMs: NOW })).toEqual({ entries: [], invalidCount: 0 });
  });
});

describe('reviewer-login-core：matchReviewerCredential', () => {
  const entries = [
    { agentId: 'reviewer', password: PW_A, expiresAtMs: Infinity },
    { agentId: 'autotest', password: PW_B, expiresAtMs: Infinity },
    { agentId: 'other', password: 'Fake-Reviewer-Pw-Other-0003', expiresAtMs: Infinity },
  ];

  function countingCrypto() {
    const counter = { calls: 0 };
    const module = {
      createHash: (...args) => crypto.createHash(...args),
      timingSafeEqual: (a, b) => {
        counter.calls += 1;
        return crypto.timingSafeEqual(a, b);
      },
    };
    return { counter, module };
  }

  test('每次都把每一筆比完（命中第一筆、全不中都一樣）', () => {
    for (const input of [PW_A, 'Fake-Wrong-Password-0000']) {
      const { counter, module } = countingCrypto();
      core.matchReviewerCredential(entries, 'reviewer', input, module);
      expect(counter.calls).toBe(entries.length);
    }
  });

  test('帳號名與密碼必須同一筆', () => {
    expect(core.matchReviewerCredential(entries, 'reviewer', PW_A)).toBe(entries[0]);
    expect(core.matchReviewerCredential(entries, 'reviewer', PW_B)).toBeNull();
    expect(core.matchReviewerCredential(entries, 'nobody', PW_A)).toBeNull();
    expect(core.matchReviewerCredential([], 'reviewer', PW_A)).toBeNull();
  });
});

describe('reviewer-login-core：normalizeReviewerConfig', () => {
  test('預設值與上限', () => {
    const config = core.normalizeReviewerConfig(null);
    expect(config.enabled).toBe(false);
    expect(config.sessionCapHours).toBe(12);
    expect(config.throttle.perIp).toEqual({ maxFailures: 5, windowSec: 600, lockSec: 900 });
    expect(config.throttle.globalAlert).toEqual({ maxFailures: 100, windowSec: 600 });
    expect(core.normalizeReviewerConfig({ enabled: 'true' }).enabled).toBe(false);
    expect(core.normalizeReviewerConfig({ sessionCapHours: 24 }).sessionCapHours).toBe(12);
    expect(core.normalizeReviewerConfig({ sessionCapHours: 0.05 }).sessionCapHours).toBe(0.05);
  });

  test('帳號：009x 以外的 uid 直接剔除；每日上限不超過 30', () => {
    const config = core.normalizeReviewerConfig({
      accounts: {
        reviewer: { uid: uid('0091'), enabled: true, dailySuccessLimit: 999 },
        qa: { uid: uid('0001'), enabled: true },
        real: { uid: `U${'0123456789abcdef'.repeat(2)}`, enabled: true },
        lower: { uid: uid('0092'), enabled: true, dailySuccessLimit: 5 },
      },
    });
    expect(Object.keys(config.accounts).sort()).toEqual(['lower', 'reviewer']);
    expect(config.accounts.reviewer.dailySuccessLimit).toBe(30);
    expect(config.accounts.lower.dailySuccessLimit).toBe(5);
  });

  test('resolveReviewerAccount 要 enabled === true', () => {
    const config = core.normalizeReviewerConfig({
      accounts: {
        on: { uid: uid('0091'), enabled: true },
        off: { uid: uid('0092'), enabled: false },
        missing: { uid: uid('0093') },
      },
    });
    expect(core.resolveReviewerAccount(config, 'on').uid).toBe(uid('0091'));
    expect(core.resolveReviewerAccount(config, 'off')).toBeNull();
    expect(core.resolveReviewerAccount(config, 'missing')).toBeNull();
    expect(core.resolveReviewerAccount(config, 'constructor')).toBeNull();
  });
});

describe('reviewer-login-core：checkReviewerInvariants', () => {
  const U = uid('0091');
  const good = () => ({
    uid: U,
    userSnap: snap(true, { uid: U, role: 'reviewer' }),
    rolePermissionsSnap: snap(false),
    customRoleSnap: snap(false),
    grantSnap: snap(false),
  });

  test('四項都符合才放行', () => {
    expect(core.checkReviewerInvariants(good())).toEqual({ ok: true });
  });

  test.each([
    ['rolePermissionsSnap', snap(true, {}), 'reviewer_role_permissions_exists'],
    ['customRoleSnap', snap(true, {}), 'reviewer_custom_role_exists'],
    ['grantSnap', snap(true, {}), 'reviewer_user_grant_exists'],
    ['userSnap', snap(false), 'reviewer_user_missing'],
    ['userSnap', snap(true, { uid: U, role: 'user' }), 'reviewer_user_mismatch'],
    ['userSnap', snap(true, { uid: uid('0092'), role: 'reviewer' }), 'reviewer_user_mismatch'],
    ['grantSnap', undefined, 'reviewer_invariant_unreadable'],
  ])('%s 不符 → 拒（%s）', (key, value, reason) => {
    const input = { ...good(), [key]: value };
    expect(core.checkReviewerInvariants(input)).toEqual({ ok: false, reasonCode: reason });
  });

  test('uid 不在保留區 → 拒', () => {
    expect(core.checkReviewerInvariants({ ...good(), uid: uid('0001') }).ok).toBe(false);
  });
});

describe('reviewer-login-core：到期與標記', () => {
  test('reviewerExpiresAt = min(現在＋上限, 密碼到期)，上限不超過 12 小時', () => {
    expect(core.computeReviewerExpiresAt({ nowMs: NOW, sessionCapHours: 12, entryExpiresAtMs: Infinity }))
      .toBe(NOW + 12 * HOUR_MS);
    expect(core.computeReviewerExpiresAt({ nowMs: NOW, sessionCapHours: 99, entryExpiresAtMs: Infinity }))
      .toBe(NOW + 12 * HOUR_MS);
    expect(core.computeReviewerExpiresAt({ nowMs: NOW, sessionCapHours: 12, entryExpiresAtMs: NOW + HOUR_MS }))
      .toBe(NOW + HOUR_MS);
  });

  test('custom token 標記：reviewer 必為布林 true', () => {
    const claims = core.buildReviewerTokenClaims({ expiresAtMs: NOW + 1, agentId: 'reviewer' });
    expect(claims).toEqual({ reviewer: true, reviewerExpiresAt: NOW + 1, reviewerAgent: 'reviewer' });
    expect(claims.reviewer).toBe(true);
  });

  test('Auth 自訂標記整組只有 role', () => {
    expect(core.buildReviewerAuthClaims()).toEqual({ role: 'reviewer' });
    expect(Object.keys(core.buildReviewerAuthClaims())).toEqual(['role']);
  });

  test('以台灣日期切日', () => {
    expect(core.reviewerDayKey(Date.parse('2026-12-14T15:59:59Z'))).toBe('20261214');
    expect(core.reviewerDayKey(Date.parse('2026-12-14T16:00:00Z'))).toBe('20261215');
  });

  test('公開錯誤碼與訊息固定', () => {
    expect(core.REVIEWER_PUBLIC_ERROR_CODE).toBe('permission-denied');
    expect(core.REVIEWER_PUBLIC_ERROR_MESSAGE).toBe('Unable to sign in');
    expect(core.REVIEWER_SECRET_NAME).toBe('REVIEWER_LOGIN_PASSWORD');
    expect(core.REVIEWER_DISPLAY_NAME).toBe('Demo Reviewer');
  });
});

describe('reviewer-login-core：示範主辦 uid（顧問 §3.1756）', () => {
  const HOST = require('../../functions/qa-test-mode-core').REVIEWER_DEMO_HOST_UID;

  test('全 repo 唯一定義且與示範活動模組同一值', () => {
    expect(HOST).toBe('U' + '0'.repeat(28) + '0098');
    expect(require('../../functions/reviewer-demo-event').REVIEWER_DEMO_HOST_UID).toBe(HOST);
  });

  test('isReviewerUid 排除 HOST', () => {
    expect(core.isReviewerUid(HOST)).toBe(false);
    expect(core.isReviewerUid(uid('0091'))).toBe(true);
  });

  test('HOST 被設成審查帳號 → 整個通道關閉', () => {
    const config = core.normalizeReviewerConfig({
      enabled: true,
      accounts: {
        reviewer: { uid: uid('0091'), enabled: true },
        demo: { uid: HOST, enabled: true },
      },
    });
    expect(config.enabled).toBe(false);
    expect(config.demoHostUidConfigured).toBe(true);
    expect(Object.keys(config.accounts)).toEqual(['reviewer']);
  });

  test('HOST 掛在不合格鍵或停用帳號也關閉通道', () => {
    for (const accounts of [
      { 'Bad Key': { uid: HOST, enabled: true } },
      { demo: { uid: HOST, enabled: false } },
    ]) {
      const config = core.normalizeReviewerConfig({ enabled: true, accounts });
      expect(config.enabled).toBe(false);
      expect(config.demoHostUidConfigured).toBe(true);
    }
  });

  test('沒有 HOST 時通道照常', () => {
    const config = core.normalizeReviewerConfig({
      enabled: true,
      accounts: { reviewer: { uid: uid('0091'), enabled: true } },
    });
    expect(config.demoHostUidConfigured).toBe(false);
    expect(config.enabled).toBe(true);
  });

  test('不變量檢查以 HOST 為 uid → reviewer_uid_out_of_range', () => {
    const result = core.checkReviewerInvariants({
      uid: HOST,
      userSnap: snap(true, { uid: HOST, role: 'reviewer' }),
      rolePermissionsSnap: snap(false),
      customRoleSnap: snap(false),
      grantSnap: snap(false),
    });
    expect(result).toEqual({ ok: false, reasonCode: 'reviewer_uid_out_of_range' });
  });
});
