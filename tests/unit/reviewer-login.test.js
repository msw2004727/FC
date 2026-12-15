const fs = require('fs');
const path = require('path');

const {
  REVIEWER_CALLABLE_OPTIONS,
  GLOBAL_ALERT_MARK,
  INVARIANT_ALERT_MARK,
  DAILY_LIMIT_ALERT_MARK,
  createIssueReviewerTokenCallable,
  createIssueReviewerTokenHandler,
} = require('../../functions/reviewer-login');
const { createIssueQaTestTokenHandler } = require('../../functions/qa-test-mode');
const scriptLib = require('../../scripts/reviewer-login/lib');

const NOW = Date.parse('2026-12-15T02:00:00Z');
const HOUR_MS = 3600000;
const PW = 'Fake-Reviewer-Pw-Alpha-0001';
const PW_OTHER = 'Fake-Reviewer-Pw-Other-0002';
const PW_WRONG = 'Fake-Reviewer-Pw-Wrong-9999';
const TOKEN = 'fake-reviewer-custom-token';
const REVIEWER_UID = `U${'0'.repeat(28)}0091`;
const SECRET_STRINGS = [PW, PW_OTHER, PW_WRONG, TOKEN];

class FakeHttpsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function uid(tail) {
  return `U${'0'.repeat(28)}${tail}`;
}

function clone(value) {
  if (value instanceof Date) return new Date(value.getTime());
  if (Array.isArray(value)) return value.map(clone);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clone(v)]));
}

function createDb(initial = {}) {
  const docs = new Map(Object.entries(clone(initial)));
  const calls = { getAll: [], failGetAll: false, failConfig: false };
  function snapshot(p) {
    return docs.has(p)
      ? { exists: true, data: () => clone(docs.get(p)) }
      : { exists: false, data: () => undefined };
  }
  function ref(collection, id) {
    const p = `${collection}/${id}`;
    return {
      path: p,
      async get() {
        if (collection === 'reviewerLogin' && calls.failConfig) throw new Error(`config ${PW}`);
        return snapshot(p);
      },
    };
  }
  function write(p, data, options) {
    if (options && options.merge && docs.has(p)) docs.set(p, { ...docs.get(p), ...clone(data) });
    else docs.set(p, clone(data));
  }
  let queue = Promise.resolve();
  return {
    docs,
    calls,
    collection(name) {
      return { doc: (id) => ref(name, id) };
    },
    async getAll(...refs) {
      calls.getAll.push(refs.map((r) => r.path));
      if (calls.failGetAll) throw new Error('getAll failed');
      return refs.map((r) => snapshot(r.path));
    },
    runTransaction(fn) {
      const run = queue.then(async () => {
        const pending = [];
        const tx = {
          get: async (r) => snapshot(r.path),
          set: (r, data, options) => pending.push([r.path, data, options]),
        };
        const result = await fn(tx);
        for (const [p, data, options] of pending) write(p, data, options);
        return result;
      });
      queue = run.catch(() => {});
      return run;
    },
  };
}

function defaultConfig(overrides = {}) {
  return {
    enabled: true,
    sessionCapHours: 12,
    throttle: {
      perIp: { maxFailures: 5, windowSec: 600, lockSec: 900 },
      globalAlert: { maxFailures: 100, windowSec: 600 },
    },
    accounts: { reviewer: { uid: REVIEWER_UID, enabled: true, dailySuccessLimit: 30 } },
    ...overrides,
  };
}

function defaultDocs(configOverrides) {
  return {
    'reviewerLogin/config': defaultConfig(configOverrides),
    [`users/${REVIEWER_UID}`]: { uid: REVIEWER_UID, role: 'reviewer', displayName: 'Demo Reviewer' },
  };
}

function setup({ docs = defaultDocs(), secretValue = `reviewer:${PW}`, secretThrows = false, auth = {}, audit = {}, logger: loggerOverride } = {}) {
  const db = createDb(docs);
  const logs = [];
  const logger = loggerOverride || {
    warn: (...args) => logs.push(['warn', ...args]),
    error: (...args) => logs.push(['error', ...args]),
    info: (...args) => logs.push(['info', ...args]),
  };
  const authAdmin = {
    claims: [],
    tokens: [],
    created: [],
    userExists: !auth.missingUser,
    async setCustomUserClaims(u, c) {
      if (auth.failClaims) throw new Error(`claims ${PW}`);
      if (!this.userExists) {
        const error = new Error('no user');
        error.code = 'auth/user-not-found';
        throw error;
      }
      this.claims.push([u, c]);
    },
    async createUser(props) {
      if (auth.createRace) {
        this.userExists = true;
        const error = new Error('exists');
        error.code = 'auth/uid-already-exists';
        throw error;
      }
      this.created.push(props);
      this.userExists = true;
    },
    async createCustomToken(u, c) {
      if (auth.failToken) throw new Error(`token ${PW}`);
      this.tokens.push([u, c]);
      return TOKEN;
    },
  };
  const audits = [];
  const deduped = [];
  let clock = NOW;
  const handler = createIssueReviewerTokenHandler({
    HttpsError: FakeHttpsError,
    db,
    authAdmin,
    secret: {
      value: () => {
        if (secretThrows) throw new Error('secret missing');
        return secretValue;
      },
    },
    writeAuditEntry: async (p) => {
      if (audit.failSuccess) throw new Error('audit failed');
      audits.push(p);
    },
    writeDedupedAuditEntry: async (p, key) => {
      deduped.push([p, key]);
    },
    logger,
    now: () => clock,
  });
  return {
    db, logs, authAdmin, audits, deduped, handler,
    setClock: (t) => { clock = t; },
  };
}

function req(data, ip = '203.0.113.9') {
  return { data, rawRequest: { headers: { 'x-forwarded-for': `1.1.1.1, ${ip}` }, ip: '198.51.100.1' } };
}

async function expectGeneric(promise) {
  await expect(promise).rejects.toMatchObject({ code: 'permission-denied', message: 'Unable to sign in' });
}

function expectLogsClean(logs) {
  const text = JSON.stringify(logs);
  for (const s of SECRET_STRINGS) expect(text).not.toContain(s);
}

describe('issueReviewerToken：成功路徑', () => {
  test('簽發 token、標記擺法、四份文件一次 getAll、成功稽核', async () => {
    const ctx = setup();
    const result = await ctx.handler(req({ agentId: 'reviewer', password: PW }));
    expect(result).toEqual({ customToken: TOKEN, reviewerExpiresAt: NOW + 12 * HOUR_MS });
    expect(ctx.authAdmin.claims).toEqual([[REVIEWER_UID, { role: 'reviewer' }]]);
    expect(ctx.authAdmin.tokens).toEqual([[REVIEWER_UID, {
      reviewer: true, reviewerExpiresAt: NOW + 12 * HOUR_MS, reviewerAgent: 'reviewer',
    }]]);
    expect(ctx.db.calls.getAll).toEqual([[
      `users/${REVIEWER_UID}`,
      'rolePermissions/reviewer',
      'customRoles/reviewer',
      `userPermissionGrants/${REVIEWER_UID}`,
    ]]);
    expect(ctx.audits).toHaveLength(1);
    expect(ctx.audits[0]).toMatchObject({ action: 'login_success', actorUid: REVIEWER_UID, actorName: 'Demo Reviewer', actorRole: 'reviewer' });
    expectLogsClean(ctx.logs);
    expect(JSON.stringify(ctx.audits)).not.toContain(PW);
  });

  test('密碼到期早於 12 小時 → 取較早者', async () => {
    const exp = new Date(NOW + 2 * HOUR_MS).toISOString();
    const ctx = setup({ secretValue: `reviewer:${PW}|${exp}` });
    const result = await ctx.handler(req({ agentId: 'reviewer', password: PW }));
    expect(result.reviewerExpiresAt).toBe(NOW + 2 * HOUR_MS);
  });

  test('handler 不讀 request.auth（過期審查憑證仍能重新登入）', async () => {
    const ctx = setup();
    const request = req({ agentId: 'reviewer', password: PW });
    Object.defineProperty(request, 'auth', {
      get() { throw new Error('request.auth must not be read'); },
    });
    await expect(ctx.handler(request)).resolves.toMatchObject({ customToken: TOKEN });
    const source = fs.readFileSync(path.join(__dirname, '../../functions/reviewer-login.js'), 'utf8');
    const code = source.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
    expect(code).not.toMatch(/\.auth\b/);
  });
});

describe('issueReviewerToken：防列舉（同碼同訊息）', () => {
  const cases = [
    ['資料不是物件', {}, (c) => c, null],
    ['帳號名格式錯', {}, (c) => c, { agentId: 'Bad Agent', password: PW }],
    ['密碼太長', {}, (c) => c, { agentId: 'reviewer', password: 'x'.repeat(129) }],
    ['密碼錯', {}, (c) => c, { agentId: 'reviewer', password: PW_WRONG }],
    ['帳號不存在', {}, (c) => c, { agentId: 'nobody', password: PW }],
    ['總開關關閉', { docs: defaultDocs({ enabled: false }) }, (c) => c, { agentId: 'reviewer', password: PW }],
    ['帳號停用', { docs: defaultDocs({ accounts: { reviewer: { uid: REVIEWER_UID, enabled: false } } }) }, (c) => c, { agentId: 'reviewer', password: PW }],
    ['Secret 缺值', { secretValue: '' }, (c) => c, { agentId: 'reviewer', password: PW }],
    ['Secret 讀取丟錯', { secretThrows: true }, (c) => c, { agentId: 'reviewer', password: PW }],
    ['密碼已過期', { secretValue: `reviewer:${PW}|${new Date(NOW - 1000).toISOString()}` }, (c) => c, { agentId: 'reviewer', password: PW }],
    ['設定讀取失敗', {}, (c) => { c.db.calls.failConfig = true; return c; }, { agentId: 'reviewer', password: PW }],
    ['不變量讀取失敗', {}, (c) => { c.db.calls.failGetAll = true; return c; }, { agentId: 'reviewer', password: PW }],
    ['Auth 標記寫入失敗', { auth: { failClaims: true } }, (c) => c, { agentId: 'reviewer', password: PW }],
    ['token 簽發失敗', { auth: { failToken: true } }, (c) => c, { agentId: 'reviewer', password: PW }],
    ['成功稽核寫不進去', { audit: { failSuccess: true } }, (c) => c, { agentId: 'reviewer', password: PW }],
  ];

  test.each(cases)('%s', async (_label, options, mutate, data) => {
    const ctx = mutate(setup(options));
    await expectGeneric(ctx.handler(req(data)));
    expectLogsClean(ctx.logs);
    expect(JSON.stringify(ctx.deduped)).not.toContain(PW);
  });

  test('密碼對、帳號名不對與密碼錯，結果完全相同', async () => {
    const ctx = setup({ secretValue: `reviewer:${PW}\nautotest:${PW_OTHER}` });
    const errors = [];
    for (const data of [
      { agentId: 'reviewer', password: PW_OTHER },
      { agentId: 'reviewer', password: PW_WRONG },
      { agentId: 'ghost', password: PW_WRONG },
    ]) {
      try {
        await ctx.handler(req(data, '203.0.113.50'));
      } catch (e) {
        errors.push([e.code, e.message]);
      }
    }
    expect(errors).toEqual(Array(3).fill(['permission-denied', 'Unable to sign in']));
    expect(ctx.authAdmin.tokens).toHaveLength(0);
  });
});

describe('issueReviewerToken：簽發前不變量（getAll 四份）', () => {
  test.each([
    ['rolePermissions/reviewer'],
    ['customRoles/reviewer'],
    [`userPermissionGrants/${REVIEWER_UID}`],
  ])('%s 存在 → 拒＋告警、不計失敗、不簽發', async (docPath) => {
    const ctx = setup({ docs: { ...defaultDocs(), [docPath]: { any: true } } });
    await expectGeneric(ctx.handler(req({ agentId: 'reviewer', password: PW })));
    expect(ctx.authAdmin.claims).toHaveLength(0);
    expect(ctx.authAdmin.tokens).toHaveLength(0);
    expect(ctx.logs.some((l) => l[0] === 'error' && l[1] === INVARIANT_ALERT_MARK)).toBe(true);
    const ipDoc = [...ctx.db.docs.entries()].find(([k]) => k.startsWith('reviewerLoginThrottle/ip_'));
    expect(ipDoc[1].count).toBe(0);
  });

  test('users 文件 role 不是 reviewer → 拒', async () => {
    const docs = defaultDocs();
    docs[`users/${REVIEWER_UID}`].role = 'user';
    const ctx = setup({ docs });
    await expectGeneric(ctx.handler(req({ agentId: 'reviewer', password: PW })));
    expect(ctx.authAdmin.tokens).toHaveLength(0);
  });
});

describe('issueReviewerToken：uid 保留區', () => {
  test.each(['0001', '0011', '0012', '0089', '0100'])('設定帳號 uid=…%s（009x 以外）→ 一律不簽發', async (tail) => {
    const other = uid(tail);
    const docs = {
      'reviewerLogin/config': defaultConfig({ accounts: { reviewer: { uid: other, enabled: true } } }),
      [`users/${other}`]: { uid: other, role: 'reviewer' },
    };
    const ctx = setup({ docs });
    await expectGeneric(ctx.handler(req({ agentId: 'reviewer', password: PW })));
    expect(ctx.authAdmin.claims).toHaveLength(0);
    expect(ctx.authAdmin.tokens).toHaveLength(0);
  });

  test('真實格式 uid → 不簽發', async () => {
    const real = `U${'0123456789abcdef'.repeat(2)}`;
    const docs = {
      'reviewerLogin/config': defaultConfig({ accounts: { reviewer: { uid: real, enabled: true } } }),
      [`users/${real}`]: { uid: real, role: 'reviewer' },
    };
    const ctx = setup({ docs });
    await expectGeneric(ctx.handler(req({ agentId: 'reviewer', password: PW })));
    expect(ctx.authAdmin.tokens).toHaveLength(0);
  });

  test('QA 簽發函式不會替已建好的審查帳號（009x）簽發', async () => {
    const qaDocs = {
      'qaTestMode/config': {
        enabled: true,
        personas: {
          probe: { uid: REVIEWER_UID, displayName: 'QA測試-探針', role: 'user', teamKey: 'main', enabled: true },
        },
        teams: { main: { teamId: 'team-qa', name: 'QA' } },
      },
      [`users/${REVIEWER_UID}`]: { uid: REVIEWER_UID, role: 'reviewer', displayName: 'Demo Reviewer' },
    };
    const db = createDb(qaDocs);
    const tokens = [];
    const handler = createIssueQaTestTokenHandler({
      HttpsError: FakeHttpsError,
      db,
      authAdmin: { createCustomToken: async (u) => { tokens.push(u); return TOKEN; } },
      secret: { value: () => `qa1:${PW}|${new Date(NOW + 24 * HOUR_MS).toISOString()}` },
      writeAuditEntry: async () => {},
      writeDedupedAuditEntry: async () => {},
      logger: { warn: () => {}, error: () => {} },
      now: () => NOW,
    });
    await expect(handler(req({ password: PW, persona: 'probe' }))).rejects.toMatchObject({ code: 'permission-denied' });
    expect(tokens).toHaveLength(0);
  });
});

describe('issueReviewerToken：限流', () => {
  test('每 IP 失敗 5 次後鎖住（正確密碼也回限流），其他 IP 不受影響', async () => {
    const ctx = setup();
    for (let i = 0; i < 5; i += 1) {
      await expectGeneric(ctx.handler(req({ agentId: 'reviewer', password: PW_WRONG }, '203.0.113.7')));
    }
    await expect(ctx.handler(req({ agentId: 'reviewer', password: PW }, '203.0.113.7')))
      .rejects.toMatchObject({ code: 'resource-exhausted', message: 'Please try again later' });
    await expect(ctx.handler(req({ agentId: 'reviewer', password: PW }, '203.0.113.8')))
      .resolves.toMatchObject({ customToken: TOKEN });
  });

  test('鎖定 15 分鐘後解除', async () => {
    const ctx = setup();
    for (let i = 0; i < 5; i += 1) {
      await expectGeneric(ctx.handler(req({ agentId: 'reviewer', password: PW_WRONG })));
    }
    ctx.setClock(NOW + 15 * 60 * 1000 + 1);
    await expect(ctx.handler(req({ agentId: 'reviewer', password: PW }))).resolves.toMatchObject({ customToken: TOKEN });
  });

  test('全域失敗達 100 次只告警一次、不鎖人', async () => {
    const ctx = setup();
    for (let i = 0; i < 101; i += 1) {
      const ip = `198.18.${Math.floor(i / 250)}.${(i % 250) + 1}`;
      await expectGeneric(ctx.handler(req({ agentId: 'reviewer', password: PW_WRONG }, ip)));
    }
    const alerts = ctx.logs.filter((l) => l[0] === 'error' && l[1] === GLOBAL_ALERT_MARK);
    expect(alerts).toHaveLength(1);
    await expect(ctx.handler(req({ agentId: 'reviewer', password: PW }, '203.0.113.99')))
      .resolves.toMatchObject({ customToken: TOKEN });
  });

  test('每日成功上限 30 次，第 31 次同碼拒絕並告警', async () => {
    const ctx = setup();
    for (let i = 0; i < 30; i += 1) {
      await ctx.handler(req({ agentId: 'reviewer', password: PW }));
    }
    await expectGeneric(ctx.handler(req({ agentId: 'reviewer', password: PW })));
    expect(ctx.authAdmin.tokens).toHaveLength(30);
    expect(ctx.logs.some((l) => l[0] === 'error' && l[1] === DAILY_LIMIT_ALERT_MARK)).toBe(true);
    ctx.setClock(NOW + 24 * HOUR_MS);
    await expect(ctx.handler(req({ agentId: 'reviewer', password: PW }))).resolves.toMatchObject({ customToken: TOKEN });
  });

  // 顧問 §3.1743 (a)：每日上限、每 IP 限流都在比對密碼之前判斷，密碼對錯回應完全相同。
  async function outcomeOf(promise) {
    try {
      const value = await promise;
      return { ok: true, value };
    } catch (e) {
      return { ok: false, code: e.code, message: e.message, details: e.details };
    }
  }

  test('每日上限已滿：對的密碼與錯的密碼回應完全相同，且不簽發、不寫標記、不比密碼', async () => {
    const dayKey = '20261215'; // NOW 為台灣 12-15 10:00
    const docs = { ...defaultDocs(), [`reviewerLoginThrottle/daily_reviewer_${dayKey}`]: { count: 30 } };
    const ctx = setup({ docs });
    const right = await outcomeOf(ctx.handler(req({ agentId: 'reviewer', password: PW }, '203.0.113.60')));
    const wrong = await outcomeOf(ctx.handler(req({ agentId: 'reviewer', password: PW_WRONG }, '203.0.113.61')));
    expect(right).toEqual(wrong);
    expect(right).toEqual({ ok: false, code: 'permission-denied', message: 'Unable to sign in', details: undefined });
    expect(ctx.authAdmin.claims).toHaveLength(0);
    expect(ctx.authAdmin.tokens).toHaveLength(0);
    // 上限擋下時不計入每 IP 失敗（中性），兩個 IP 的計數都是 0
    const ipDocs = [...ctx.db.docs.entries()].filter(([k]) => k.startsWith('reviewerLoginThrottle/ip_'));
    expect(ipDocs.map(([, v]) => v.count)).toEqual([0, 0]);
    expectLogsClean(ctx.logs);
  });

  test('每日上限在比對密碼之前：上限已滿時 Secret 不被讀取', async () => {
    const docs = { ...defaultDocs(), 'reviewerLoginThrottle/daily_reviewer_20261215': { count: 30 } };
    const db = createDb(docs);
    let secretReads = 0;
    const handler = createIssueReviewerTokenHandler({
      HttpsError: FakeHttpsError,
      db,
      authAdmin: { setCustomUserClaims: async () => {}, createCustomToken: async () => TOKEN },
      secret: { value: () => { secretReads += 1; return `reviewer:${PW}`; } },
      writeAuditEntry: async () => {},
      writeDedupedAuditEntry: async () => {},
      logger: { warn: () => {}, error: () => {} },
      now: () => NOW,
    });
    await expectGeneric(handler(req({ agentId: 'reviewer', password: PW })));
    expect(secretReads).toBe(0);
  });

  test('帳號名不存在時也讀一次當日文件（讀取次數不因帳號存在與否而不同）', async () => {
    const ctx = setup();
    const reads = [];
    const originalCollection = ctx.db.collection.bind(ctx.db);
    ctx.db.collection = (name) => ({
      doc: (id) => {
        const r = originalCollection(name).doc(id);
        return { ...r, get: async () => { reads.push(r.path); return r.get(); } };
      },
    });
    await expectGeneric(ctx.handler(req({ agentId: 'ghost', password: PW_WRONG })));
    await expectGeneric(ctx.handler(req({ agentId: 'reviewer', password: PW_WRONG })));
    expect(reads.filter((p) => p.startsWith('reviewerLoginThrottle/daily_'))).toEqual([
      'reviewerLoginThrottle/daily_ghost_20261215',
      'reviewerLoginThrottle/daily_reviewer_20261215',
    ]);
  });

  test('每 IP 已鎖：對的密碼與錯的密碼回應完全相同', async () => {
    const ctx = setup();
    for (let i = 0; i < 5; i += 1) {
      await expectGeneric(ctx.handler(req({ agentId: 'reviewer', password: PW_WRONG }, '203.0.113.70')));
    }
    const right = await outcomeOf(ctx.handler(req({ agentId: 'reviewer', password: PW }, '203.0.113.70')));
    const wrong = await outcomeOf(ctx.handler(req({ agentId: 'reviewer', password: PW_WRONG }, '203.0.113.70')));
    expect(right).toEqual(wrong);
    expect(right).toMatchObject({ ok: false, code: 'resource-exhausted', message: 'Please try again later' });
    expect(ctx.authAdmin.tokens).toHaveLength(0);
  });

  test('沒有 IP 的連續失敗達上限後鎖定：正確密碼也回 resource-exhausted', async () => {
    const ctx = setup();
    const noIp = (data) => ({ data, rawRequest: { headers: {} } });
    for (let i = 0; i < 5; i += 1) {
      await expectGeneric(ctx.handler(noIp({ agentId: 'reviewer', password: PW_WRONG })));
    }
    const ipNoneDoc = ctx.db.docs.get('reviewerLoginThrottle/ip_none');
    expect(ipNoneDoc).toBeDefined();
    expect(ipNoneDoc.count).toBe(5);
    expect(ipNoneDoc.lockedUntilMs).toBeGreaterThan(NOW);

    const right = await outcomeOf(ctx.handler(noIp({ agentId: 'reviewer', password: PW })));
    const wrong = await outcomeOf(ctx.handler(noIp({ agentId: 'reviewer', password: PW_WRONG })));
    expect(right).toEqual(wrong);
    expect(right).toMatchObject({ ok: false, code: 'resource-exhausted', message: 'Please try again later' });
    expect(ctx.authAdmin.tokens).toHaveLength(0);
  });

  test('每日上限已滿後連續嘗試 3 次，只告警 1 次', async () => {
    const dayKey = '20261215';
    const docs = { ...defaultDocs(), [`reviewerLoginThrottle/daily_reviewer_${dayKey}`]: { count: 30 } };
    const ctx = setup({ docs });
    for (let i = 0; i < 3; i += 1) {
      await expectGeneric(ctx.handler(req({ agentId: 'reviewer', password: PW }, `203.0.113.${90 + i}`)));
    }
    const alerts = ctx.logs.filter((l) => l[0] === 'error' && l[1] === DAILY_LIMIT_ALERT_MARK);
    expect(alerts).toHaveLength(1);
  });
});

describe('issueReviewerToken：logger 故障不影響回應', () => {
  test('每次呼叫都丟錯的 logger：密碼錯仍回 permission-denied，密碼對仍能簽發', async () => {
    const throwingLogger = {
      warn: () => { throw new Error('logger boom'); },
      error: () => { throw new Error('logger boom'); },
      info: () => { throw new Error('logger boom'); },
    };
    const ctx = setup({ logger: throwingLogger });
    await expectGeneric(ctx.handler(req({ agentId: 'reviewer', password: PW_WRONG })));
    await expect(ctx.handler(req({ agentId: 'reviewer', password: PW }, '203.0.113.200')))
      .resolves.toMatchObject({ customToken: TOKEN });
  });
});

describe('issueReviewerToken：Secret 設定不合格整個通道關閉（顧問 §3.1743 (b)）', () => {
  test.each([
    ['唯一一筆少於 16 字元', 'reviewer:Short-Pw-15char'],
    ['合格一筆＋一筆少於 16 字元', `reviewer:${PW}\nautotest:Short-Pw-15char`],
    ['合格一筆＋一筆格式錯', `reviewer:${PW}\nbroken-line`],
  ])('%s → 對的密碼也拒，同碼同訊息；log 只記設定不合格', async (_label, secretValue) => {
    const ctx = setup({ secretValue });
    await expectGeneric(ctx.handler(req({ agentId: 'reviewer', password: PW })));
    expect(ctx.authAdmin.tokens).toHaveLength(0);
    const text = JSON.stringify(ctx.logs);
    expect(text).toContain('reviewer_secret_config_invalid');
    expect(text).not.toContain('Short-Pw');
    expect(text).not.toMatch(/length|invalidCount|"count"/i);
    expectLogsClean(ctx.logs);
  });

  test('Secret 長度不足不計入每 IP 失敗（設定問題不是猜錯）', async () => {
    const ctx = setup({ secretValue: 'reviewer:Short-Pw-15char' });
    await expectGeneric(ctx.handler(req({ agentId: 'reviewer', password: PW })));
    const ipDoc = [...ctx.db.docs.entries()].find(([k]) => k.startsWith('reviewerLoginThrottle/ip_'));
    expect(ipDoc[1].count).toBe(0);
  });
});

describe('issueReviewerToken：第一次登入 Auth 使用者尚未存在', () => {
  test('setCustomUserClaims 遇 user-not-found → 先建 Auth 使用者（只帶 uid）再寫標記、簽發', async () => {
    const ctx = setup({ auth: { missingUser: true } });
    await expect(ctx.handler(req({ agentId: 'reviewer', password: PW }))).resolves.toMatchObject({ customToken: TOKEN });
    expect(ctx.authAdmin.created).toEqual([{ uid: REVIEWER_UID }]);
    expect(ctx.authAdmin.claims).toEqual([[REVIEWER_UID, { role: 'reviewer' }]]);
  });

  test('同時建立遇 uid-already-exists → 照樣寫標記、簽發', async () => {
    const ctx = setup({ auth: { missingUser: true, createRace: true } });
    await expect(ctx.handler(req({ agentId: 'reviewer', password: PW }))).resolves.toMatchObject({ customToken: TOKEN });
    expect(ctx.authAdmin.claims).toEqual([[REVIEWER_UID, { role: 'reviewer' }]]);
  });

  test('其他錯誤不建使用者，同碼同訊息拒絕', async () => {
    const ctx = setup({ auth: { failClaims: true } });
    await expectGeneric(ctx.handler(req({ agentId: 'reviewer', password: PW })));
    expect(ctx.authAdmin.created).toEqual([]);
  });
});

describe('index.js 接線', () => {
  const indexSource = fs.readFileSync(path.join(__dirname, '../../functions/index.js'), 'utf8');

  test('defineSecret、authIndependent 包裝、注入稽核兩支', () => {
    expect(indexSource).toContain('const REVIEWER_LOGIN_PASSWORD = defineSecret("REVIEWER_LOGIN_PASSWORD");');
    const at = indexSource.indexOf('exports.issueReviewerToken = createIssueReviewerTokenCallable({');
    expect(at).toBeGreaterThan(0);
    const block = indexSource.slice(at, indexSource.indexOf('});', at));
    expect(block).toContain('onCall: onCall.authIndependentFor("issueReviewerToken"),');
    expect(block).toContain('secret: REVIEWER_LOGIN_PASSWORD,');
    expect(block).toContain('writeAuditEntry,');
    expect(block).toContain('writeDedupedAuditEntry,');
    expect(indexSource).not.toMatch(/enforceAppCheck/);
  });

  test('稽核 meta 白名單保留 reviewerAgentId（否則成功稽核會掉帳號名）', () => {
    const start = indexSource.indexOf('const ALLOWED_AUDIT_META_KEYS = new Set([');
    const end = indexSource.indexOf(']);', start);
    expect(indexSource.slice(start, end)).toContain('"reviewerAgentId"');
  });

  test('保留區 regex 與 QA core 為同一個物件', () => {
    const core = require('../../functions/reviewer-login-core');
    const qaCore = require('../../functions/qa-test-mode-core');
    expect(core.REVIEWER_UID_RE).toBe(qaCore.REVIEWER_RESERVED_UID_RE);
  });
});

describe('createIssueReviewerTokenCallable', () => {
  test('設定：asia-east1、0～2 實例、15 秒、綁 Secret', () => {
    const secret = { value: () => '' };
    let captured;
    createIssueReviewerTokenCallable({
      onCall: (opts, handler) => { captured = { opts, handler }; return 'wrapped'; },
      secret,
      HttpsError: FakeHttpsError,
    });
    expect(captured.opts).toEqual({
      region: 'asia-east1', timeoutSeconds: 15, minInstances: 0, maxInstances: 2, secrets: [secret],
    });
    expect(REVIEWER_CALLABLE_OPTIONS.region).toBe('asia-east1');
    expect(typeof captured.handler).toBe('function');
  });

  test('缺 onCall 或 secret 直接丟錯', () => {
    expect(() => createIssueReviewerTokenCallable({ secret: { value: () => '' } })).toThrow(TypeError);
    expect(() => createIssueReviewerTokenCallable({ onCall: () => {} })).toThrow(TypeError);
  });
});

describe('scripts/reviewer-login', () => {
  test('設定文件預設關閉、帳號在 009x', () => {
    const doc = scriptLib.buildConfigDoc({});
    expect(doc.enabled).toBe(false);
    expect(doc.accounts.reviewer).toEqual({ uid: REVIEWER_UID, enabled: true, dailySuccessLimit: 30 });
    expect(doc.sessionCapHours).toBe(12);
    expect(scriptLib.buildConfigDoc({ existing: { enabled: true } }).enabled).toBe(true);
    expect(scriptLib.buildConfigDoc({ enable: true }).enabled).toBe(true);
    expect(scriptLib.buildConfigDoc({ existing: { sessionCapHours: 48 } }).sessionCapHours).toBe(12);
  });

  test('users 文件：role=reviewer、Demo Reviewer；保留區以外拒絕', () => {
    expect(scriptLib.buildReviewerUserDoc({ now: 'T' })).toEqual({
      uid: REVIEWER_UID, role: 'reviewer', displayName: 'Demo Reviewer',
      gender: '男', birthday: '1990/01/01', region: '台北市', createdAt: 'T',
    });
    expect(() => scriptLib.buildReviewerUserDoc({ uid: uid('0001') })).toThrow();
  });

  test('不變量檢查列出問題', () => {
    const s = (exists, data) => ({ exists, data: () => data });
    expect(scriptLib.describeInvariantProblems({
      uid: REVIEWER_UID, userSnap: s(false), rolePermissionsSnap: s(false), customRoleSnap: s(false), grantSnap: s(false),
    })).toEqual([]);
    expect(scriptLib.describeInvariantProblems({
      uid: REVIEWER_UID, userSnap: s(true, { uid: REVIEWER_UID, role: 'user' }),
      rolePermissionsSnap: s(true, {}), customRoleSnap: s(true, {}), grantSnap: s(true, {}),
    })).toHaveLength(4);
  });

  test('腳本不碰密碼：不讀 Secret、不停用 Auth 帳號', () => {
    const dir = path.join(__dirname, '../../scripts/reviewer-login');
    for (const name of ['lib.js', 'setup-config.js', 'provision.js', 'revoke.js']) {
      const source = fs.readFileSync(path.join(dir, name), 'utf8');
      expect(source).not.toMatch(/secretmanager|accessSecretVersion|\.value\(\)|password\s*[:=]/i);
      expect(source).not.toMatch(/disabled\s*:\s*true|updateUser\(/);
    }
  });
});

describe('issueReviewerToken：示範主辦 uid 設成審查帳號 → 整個通道關閉並告警（顧問 §3.1756）', () => {
  const HOST = require('../../functions/qa-test-mode-core').REVIEWER_DEMO_HOST_UID;

  test('多一個 demo 帳號掛 HOST → 正確帳密也拒、不簽發、告警、不讀不變量', async () => {
    const docs = defaultDocs({
      accounts: {
        reviewer: { uid: REVIEWER_UID, enabled: true, dailySuccessLimit: 30 },
        demo: { uid: HOST, enabled: true },
      },
    });
    const ctx = setup({ docs });
    await expectGeneric(ctx.handler(req({ agentId: 'reviewer', password: PW })));
    expect(ctx.authAdmin.claims).toHaveLength(0);
    expect(ctx.authAdmin.tokens).toHaveLength(0);
    const alerts = ctx.logs.filter((l) => l[0] === 'error' && l[1] === INVARIANT_ALERT_MARK &&
      l[2] && l[2].reasonCode === 'reviewer_demo_host_uid_configured');
    expect(alerts).toHaveLength(1);
    expect(ctx.db.calls.getAll).toHaveLength(0);
  });

  test('reviewer 本身的 uid 改成 HOST → 同樣拒絕、0 簽發、同一告警', async () => {
    const docs = {
      'reviewerLogin/config': defaultConfig({
        accounts: { reviewer: { uid: HOST, enabled: true, dailySuccessLimit: 30 } },
      }),
      [`users/${HOST}`]: { uid: HOST, role: 'reviewer', displayName: 'Demo Reviewer' },
    };
    const ctx = setup({ docs });
    await expectGeneric(ctx.handler(req({ agentId: 'reviewer', password: PW })));
    expect(ctx.authAdmin.claims).toHaveLength(0);
    expect(ctx.authAdmin.tokens).toHaveLength(0);
    expect(ctx.logs.some((l) => l[0] === 'error' && l[1] === INVARIANT_ALERT_MARK &&
      l[2] && l[2].reasonCode === 'reviewer_demo_host_uid_configured')).toBe(true);
  });

  test('對照組：拿掉 demo 帳號後同一請求成功簽發', async () => {
    const ctx = setup();
    await expect(ctx.handler(req({ agentId: 'reviewer', password: PW })))
      .resolves.toMatchObject({ customToken: TOKEN });
  });

  test('QA 簽發函式不替 HOST 簽發', async () => {
    const qaDocs = {
      'qaTestMode/config': {
        enabled: true,
        personas: {
          probe: { uid: HOST, displayName: 'QA測試-探針', role: 'user', teamKey: 'main', enabled: true },
        },
        teams: { main: { teamId: 'team-qa', name: 'QA' } },
      },
      [`users/${HOST}`]: { uid: HOST, role: 'user', displayName: 'QA測試-探針' },
    };
    const db = createDb(qaDocs);
    const tokens = [];
    const handler = createIssueQaTestTokenHandler({
      HttpsError: FakeHttpsError,
      db,
      authAdmin: { createCustomToken: async (u) => { tokens.push(u); return TOKEN; } },
      secret: { value: () => `qa1:${PW}|${new Date(NOW + 24 * HOUR_MS).toISOString()}` },
      writeAuditEntry: async () => {},
      writeDedupedAuditEntry: async () => {},
      logger: { warn: () => {}, error: () => {} },
      now: () => NOW,
    });
    await expect(handler(req({ password: PW, persona: 'probe' }))).rejects.toMatchObject({ code: 'permission-denied' });
    expect(tokens).toHaveLength(0);
  });
});
