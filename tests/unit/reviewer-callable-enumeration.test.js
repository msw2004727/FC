/**
 * 3b 審查專用登入 B2：全 Callable 列舉測試（設計書 4.3、4.4；顧問 §3.1740 T3、T4、第 1、2、8 點）
 *
 * 釘住：
 *   1. functions/index.js 匯出的每一支 Callable 都經過 reviewer-call-guard 的包裝，且包裝種類與期望表一致；
 *      多一支、少一支、包裝種類不同都紅。
 *   2. 免守門（authIndependent）恰好是登入類四支，而且它們的 handler 不讀 request.auth。
 *   3. 守門自己丟例外時：token 帶 reviewer key 的一律拒絕；沒帶的一般使用者照常放行。
 *   4. onRequest 端點逐支列為例外並寫明理由；多一支、少一支都紅。
 *   5. 審查帳號（含過期、旗標型別錯）打任何預設版 Callable 都被拒，handler 不執行。
 */
const fs = require('fs');
const path = require('path');
const { loadFunctionsIndex, createFakeFirestore, HttpsError } = require('./registration-callable-harness');
const {
  AUTH_INDEPENDENT_CALLABLES,
  GUARD_MODE,
  MODES,
  REVIEWER_DENIED_MESSAGE,
  createReviewerCallGuard,
} = require('../../functions/reviewer-call-guard');
const { REVIEWER_ALLOWLIST } = require('../../functions/reviewer-guard');

const NOW = Date.now();
const FUNCTIONS_DIR = path.join(__dirname, '..', '..', 'functions');

// ── 期望表：預設全拒（第一階段沒有任何讀取類白名單，顧問必修 1）──
// 新增 Callable 時必須加進這裡（或其他表），否則本測試紅。
const EXPECTED_DENY = [
  // 3a 刪除帳號後台用預設全拒的 onCall；本人那支 accountDeletionSelf 改 named 回示範值（§3.1740 第 8 點、§3.1924，見 EXPECTED_NAMED）
  'accountDeletionAdmin',
  'adjustEventCapacity', 'adjustExp', 'adjustTeamReservation', 'adminManageUser',
  'applyFriendlyTournament', 'approveCourseEnrollment', 'autoPromoteTeamRole', 'backfillAuditActorNames',
  'backfillRoleClaims', 'calcNoShowCountsManual', 'cancelCourseEnrollment',
  'clearLateCancelRed', 'commitIdentitySettings', 'commitSecondaryIdentityAvatar', 'confirmEventAttendance',
  'createEventFromCourseLesson', 'createFriendlyTournament', 'createUserTeam', 'deleteEvent',
  'deleteTeam', 'deleteTournament', 'deliverToInbox', 'editPrivateMessage',
  'eduCheckin', 'enqueuePrivilegedLineNotification', 'ensureNotificationTemplates', 'fetchSportsApiProMatchDetail',
  'fetchUsageMetricsManual', 'forceDemoteToWaitlist', 'forcePromoteWaitlist', 'getEduStudentAttendanceOverview',
  'getOpsLtvReport', 'getPmAuditConversation', 'getPmAuditLogs', 'getPrivateMessageSettings',
  'incrementEventViewCount', 'joinFriendlyTournamentRoster', 'leaveFriendlyTournamentRoster',
  'listEduCourseEnrollmentSummaries', 'listEduCourseEnrollments', 'listEduCoursePublicRoster', 'listPmAuditThreads', 'listReports',
  'listUserDirectory', 'manageCourseLinkedRegistrationStatus', 'markPrivateConversationRead',
  // migrateToSubcollections 已由 3a 5e5a241c3 下架，自期望表移除
  'migrateEduCourseAutoEnrollments', 'migrateUidFields', 'pmGroupAction',
  'reactPrivateMessage', 'recallPrivateMessage', 'recordProfileView', 'recordUserLoginIp',
  'recountTeamMembers', 'refreshMyActivityRecords', 'refreshSportsApiProScoreboard', 'registerForEduCoursePlan',
  'registerWebPushSubscription', 'removeFriendlyTournamentEntry', 'removeTeamMember',
  'repairActivityRecordsManual', 'repairCompanionAttendanceRecords', 'resolveReport', 'reviewFriendlyTournamentApplication',
  'reviewTeamJoin', 'runRegistrationSyntheticSmoke', 'runUidHealthCheck', 'saveEduCourseSelfAttendance',
  'saveEduCourseSelfLeave', 'saveEduSessionAttendanceChanges', 'saveRealtimeConfig', 'saveSportPrefs',
  'searchPmAuditUsers', 'sendPrivateMessage', 'socialAction', 'subgroupInvite',
  'submitContactMessage', 'submitKickGameScore', 'submitReport', 'submitShotGameScore', 'syncCourseLessonRosterToEvent',
  'syncEduCoursePlanAutoSessionRosters', 'syncGroupActionStatus', 'syncUserRole', 'transferUserTeam',
  'translateTexts', 'unregisterWebPushSubscription', 'updateCourseLinkedEvent', 'updateEduCourseSession',
  'updateMyTeamMatchData', 'updatePrivateMessageSettings', 'upsertScoreboardTranslations', 'verifyDataSyncPassword',
  'withdrawFriendlyTournamentTeam', 'writeAuditLog',
];

// ── 免守門：恰好登入類四支（T4）──
const EXPECTED_AUTH_INDEPENDENT = [
  'createCustomToken', 'issueQaTestToken', 'issueReviewerToken', 'lineLoginHandoff',
];
// ── named 包裝：報名兩支，白名單條件為 demo_target（3b 乙 D1）；刪除帳號本人那支為 demo_response_only（§3.1924）──
const EXPECTED_NAMED = {
  registerForEvent: 'demo_target',
  cancelRegistration: 'demo_target',
  accountDeletionSelf: 'demo_response_only',
};
// 尚未落地的匯出：B1 的 issueReviewerToken 已接線，清單為空（之後新增尚未落地的登入類 Callable 才放這裡）
const PENDING_EXPORTS = [];

// ── 白名單明列例外（卡 ③A 附件第三節）：純函式白名單裡除 EXPECTED_NAMED 三支外，其餘都還沒用 onCall.named 接線 ──
// 白名單多一個動作名而這裡沒更新即紅；接線時把該項移出、改在期望表標 named。
const PENDING_ALLOWLIST = {
  markInboxRead: '站內信標已讀走前端直寫 Firestore，由 Rules 白名單管，不經 Callable',
  writeErrorLog: '錯誤紀錄走前端直寫 Firestore（errorLogs），由 Rules 管，不經 Callable',
  'socialAction.block': '3c C1 已落地於 socialAction；整支用預設全拒的 onCall，前端給示範回應',
  'socialAction.unblock': '同上',
  submitReport: '3c C3 已落地；用預設全拒的 onCall，前端給示範回應',
};

// ── onRequest 例外（§3.1740 第 2 點）：不經 onCall，逐支寫明審查帳號的憑證打得到什麼 ──
// 四支都不讀 Authorization 標頭、不驗 ID token，審查帳號打到的結果與未登入訪客完全相同。
const ON_REQUEST_EXCEPTIONS = {
  eventShareOg: '活動分享預覽頁（GET/HEAD）：只讀活動公開欄位組 OG HTML，不讀憑證、不寫資料；審查帳號＝訪客',
  teamShareOg: '俱樂部分享預覽頁（GET/HEAD）：只讀俱樂部公開欄位組 OG HTML，不讀憑證、不寫資料；審查帳號＝訪客',
  runtimeConfig: '前端執行設定（GET/HEAD）：回傳瀏覽器用地圖金鑰（本來就公開給瀏覽器），不讀憑證、不讀寫資料庫；審查帳號＝訪客',
  trackPageView: '公開頁面瀏覽計數（GET/POST）：把任一符合 ^[a-z0-9_-]{1,32}$ 的頁面 id 計數 +1'
    + '（siteStats/pageView_<id>，不存在就新建），沒有限流、不讀憑證；審查帳號＝未登入訪客，任何人本來就打得到，'
    + '不涉及使用者資料（既有行為，非本卡範圍）',
};

function tag(kind) {
  return (...args) => ({
    kind,
    options: args.length > 1 ? args[0] : undefined,
    handler: args[args.length - 1],
  });
}

function loadTagged() {
  return loadFunctionsIndex({
    stubs: {
      'firebase-functions/v2/https': { onCall: tag('callable'), onRequest: tag('request'), HttpsError },
      'firebase-functions/v2/scheduler': { onSchedule: tag('schedule') },
      'firebase-functions/v2/firestore': {
        onDocumentCreated: tag('trigger'),
        onDocumentWritten: tag('trigger'),
        onDocumentDeleted: tag('trigger'),
        onDocumentWrittenWithAuthContext: tag('trigger'),
      },
    },
  });
}

const loaded = loadTagged();
const { exports: fnExports, harness } = loaded;
const entries = Object.entries(fnExports);
const callables = Object.fromEntries(entries.filter(([, v]) => v && v.kind === 'callable'));
const requests = Object.fromEntries(entries.filter(([, v]) => v && v.kind === 'request'));

function modeOf(name) {
  const info = callables[name] && callables[name].handler && callables[name].handler[GUARD_MODE];
  return info || null;
}

function reviewerRequest(tokenOverrides = {}, extra = {}) {
  return {
    auth: {
      uid: `U${'0'.repeat(28)}0091`,
      token: { reviewer: true, reviewerExpiresAt: NOW + 3600000, role: 'reviewer', ...tokenOverrides },
    },
    data: {},
    rawRequest: { headers: {}, ip: '203.0.113.1' },
    ...extra,
  };
}

describe('全 Callable 列舉：每一支都經守門包裝', () => {
  test('每個匯出都由 stub 產生（沒有模組繞過 index.js 自己註冊）', () => {
    const unknown = entries.filter(([, v]) => !v || !['callable', 'request', 'schedule', 'trigger'].includes(v.kind));
    expect(unknown.map(([k]) => k)).toEqual([]);
  });

  test('Callable 集合恰好等於期望表（預設全拒＋登入類四支＋named 三支，扣掉尚未落地的）', () => {
    const namedKeys = Object.keys(EXPECTED_NAMED);
    const expected = [...EXPECTED_DENY, ...EXPECTED_AUTH_INDEPENDENT, ...namedKeys]
      .filter((name) => !PENDING_EXPORTS.includes(name) || callables[name])
      .sort();
    expect(Object.keys(callables).sort()).toEqual(expected);
    expect(new Set(EXPECTED_DENY).size).toBe(EXPECTED_DENY.length);
    expect(EXPECTED_DENY.filter((n) => EXPECTED_AUTH_INDEPENDENT.includes(n))).toEqual([]);
    expect(new Set(namedKeys).size).toBe(namedKeys.length);
    expect(EXPECTED_DENY.filter((n) => namedKeys.includes(n))).toEqual([]);
    expect(EXPECTED_AUTH_INDEPENDENT.filter((n) => namedKeys.includes(n))).toEqual([]);
  });

  test.each(EXPECTED_DENY)('%s 使用預設全拒包裝', (name) => {
    expect(modeOf(name)).toEqual({ mode: MODES.DENY, name: null });
  });

  test('named 包裝恰好是報名、取消、刪除帳號本人三支，且白名單條件與期望表一致', () => {
    const named = Object.keys(callables).filter((n) => modeOf(n) && modeOf(n).mode === MODES.NAMED);
    expect(named.sort()).toEqual(Object.keys(EXPECTED_NAMED).sort());
    for (const name of named) {
      expect(modeOf(name)).toEqual({ mode: MODES.NAMED, name });
      expect(REVIEWER_ALLOWLIST[name]).toBe(EXPECTED_NAMED[name]);
    }
  });

  test('白名單動作名逐項列在明列例外表或 named 期望表（多一項、少一項都紅）', () => {
    const pending = Object.keys(PENDING_ALLOWLIST);
    const named = Object.keys(EXPECTED_NAMED);
    expect([...pending, ...named].sort()).toEqual(Object.keys(REVIEWER_ALLOWLIST).sort());
    for (const reason of Object.values(PENDING_ALLOWLIST)) expect(reason.length).toBeGreaterThan(0);
    expect(pending.filter((n) => named.includes(n))).toEqual([]);
  });
});

describe('登入類四支免守門（T4）', () => {
  test('authIndependent 名單恰好四支，且與期望表一致', () => {
    expect([...AUTH_INDEPENDENT_CALLABLES].sort()).toEqual([...EXPECTED_AUTH_INDEPENDENT].sort());
  });

  test('實際使用 authIndependent 的匯出恰好是四支（扣掉尚未落地的）', () => {
    const actual = Object.keys(callables).filter((n) => modeOf(n) && modeOf(n).mode === MODES.AUTH_INDEPENDENT);
    const expected = EXPECTED_AUTH_INDEPENDENT.filter((n) => !PENDING_EXPORTS.includes(n) || callables[n]);
    expect(actual.sort()).toEqual(expected.sort());
    for (const name of actual) expect(modeOf(name).name).toBe(name);
  });

  test('issueReviewerToken 已接線且為 authIndependent', () => {
    expect(modeOf('issueReviewerToken')).toEqual({ mode: MODES.AUTH_INDEPENDENT, name: 'issueReviewerToken' });
  });

  test('名單外的名字不得使用 authIndependent', () => {
    const guard = createReviewerCallGuard({ onCall: (o, h) => h, HttpsError });
    expect(() => guard.authIndependent('listUserDirectory', {}, async () => {})).toThrow();
    expect(() => guard.authIndependentFor('registerForEvent')).toThrow();
  });

  test('四支的 handler 原始碼不讀 request.auth（靜態）', () => {
    const indexSource = fs.readFileSync(path.join(FUNCTIONS_DIR, 'index.js'), 'utf8');
    const start = indexSource.indexOf('exports.createCustomToken = onCall.authIndependent("createCustomToken",');
    const end = indexSource.indexOf('exports.issueQaTestToken = ');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const helperNames = [
      'getRequestTraceId', 'buildLogTraceField', 'getCallableRequestHeader',
      'getCreateCustomTokenRequestContext', 'isLocalDevelopmentCreateCustomTokenRequest',
    ];
    const pieces = [indexSource.slice(start, end)];
    for (const name of helperNames) {
      const at = indexSource.indexOf(`function ${name}(`);
      expect(at).toBeGreaterThanOrEqual(0);
      const close = indexSource.indexOf('\n}\n', at);
      pieces.push(indexSource.slice(at, close));
    }
    for (const file of ['line-login-handoff.js', 'qa-test-mode.js', 'qa-test-mode-core.js',
      'reviewer-login.js', 'reviewer-login-core.js']) {
      // 只去掉整行註解（註解裡說明「不讀 request.auth」不算讀取）
      pieces.push(fs.readFileSync(path.join(FUNCTIONS_DIR, file), 'utf8')
        .split('\n').filter((line) => !line.trim().startsWith('//')).join('\n'));
    }
    // 接線處：issueQaTestToken、lineLoginHandoff、issueReviewerToken 的工廠呼叫只注入 authIndependentFor
    expect(indexSource).toContain('onCall: onCall.authIndependentFor("issueQaTestToken"),');
    expect(indexSource).toContain('onCall: onCall.authIndependentFor("lineLoginHandoff"),');
    expect(indexSource).toContain('onCall: onCall.authIndependentFor("issueReviewerToken"),');
    const authRead = /\.auth\b|\[\s*["']auth["']\s*\]|\{[^}]*\bauth\b[^}]*\}\s*=/;
    pieces.forEach((piece) => expect(piece).not.toMatch(authRead));
  });

  // createCustomToken 用本機來源讓它在呼叫 LINE API 之前就停（不對外連線），同時走過讀 rawRequest 的輔助函式。
  test.each([
    ['createCustomToken', 'http://localhost:5173', [{}, { accessToken: '' }, { accessToken: 'x' }]],
    ['lineLoginHandoff', 'https://toosterx.com', [{}, { op: 'create' }, { op: 'consume', code: 'x' }]],
    ['issueQaTestToken', 'https://toosterx.com', [{}, { password: 'x' }, { password: 'x', persona: 'player' }]],
    ['issueReviewerToken', 'https://toosterx.com', [{}, { agentId: 'reviewer' }, { agentId: 'reviewer', password: 'x' }]],
  ])('%s 執行時不碰 request.auth（動態）', async (name, origin, payloads) => {
    harness.current = createFakeFirestore({});
    let touched = 0;
    for (const data of payloads) {
      const request = { data, rawRequest: { headers: { origin }, ip: '203.0.113.1' } };
      Object.defineProperty(request, 'auth', {
        enumerable: true,
        get() { touched += 1; return reviewerRequest({ reviewerExpiresAt: NOW - 1 }).auth; },
      });
      try {
        await Promise.race([
          callables[name].handler(request),
          new Promise((resolve) => setTimeout(resolve, 2000)),
        ]);
      } catch (_) {
        // 輸入不完整時 handler 會丟錯；這裡只看有沒有讀 auth
      }
    }
    expect(touched).toBe(0);
  });
});

describe('審查帳號打預設版 Callable 一律拒絕、handler 不執行', () => {
  const variants = [
    ['有效審查帳號', {}],
    ['已過期', { reviewerExpiresAt: NOW - 1 }],
    ['旗標為字串 "true"', { reviewer: 'true' }],
    ['旗標為 1', { reviewer: 1 }],
    ['旗標為 null', { reviewer: null }],
    ['缺到期值', { reviewerExpiresAt: undefined }],
  ];

  test.each(variants)('%s：全部 %#', async (_label, overrides) => {
    harness.current = null; // handler 一旦執行碰到 db 就會丟出不同錯誤
    for (const name of EXPECTED_DENY) {
      const request = reviewerRequest(overrides);
      if (Object.prototype.hasOwnProperty.call(overrides, 'reviewerExpiresAt') && overrides.reviewerExpiresAt === undefined) {
        delete request.auth.token.reviewerExpiresAt;
      }
      let error = null;
      try {
        await callables[name].handler(request);
      } catch (err) {
        error = err;
      }
      expect({ name, code: error && error.code, message: error && error.message })
        .toEqual({ name, code: 'permission-denied', message: REVIEWER_DENIED_MESSAGE });
    }
  });

  test('旗標為嚴格 false 或沒有旗標的一般使用者照常執行（以 listUserDirectory 為對照）', async () => {
    harness.current = createFakeFirestore({});
    for (const token of [{}, { reviewer: false }, { role: 'user' }]) {
      const result = await callables.listUserDirectory.handler({ auth: { uid: 'U-normal', token }, data: {} });
      expect(result).toEqual({ users: [] });
    }
  });
});

describe('報名兩支 named：審查帳號只放行示範活動 id', () => {
  const namedNames = ['registerForEvent', 'cancelRegistration'];

  beforeEach(() => {
    harness.current = null; // handler 一碰 db 就丟別的錯
  });

  test.each([
    ['非示範活動 id', { eventId: 'ce_1800000000000_abc' }],
    ['尾端空白', { eventId: 'rv-demo-event-0001 ' }],
    ['大小寫不同', { eventId: 'RV-DEMO-EVENT-0001' }],
    ['缺 eventId', {}],
    ['eventId 非字串', { eventId: 123 }],
  ])('有效審查帳號＋%s → 兩支都拒絕（permission-denied）', async (_label, data) => {
    for (const name of namedNames) {
      const request = reviewerRequest({}, { data });
      let error = null;
      try {
        await callables[name].handler(request);
      } catch (err) {
        error = err;
      }
      expect({ name, code: error && error.code, message: error && error.message })
        .toEqual({ name, code: 'permission-denied', message: REVIEWER_DENIED_MESSAGE });
    }
  });

  test('有效審查帳號＋示範 id（缺必要欄位）→ handler 有執行，錯誤是 invalid-argument', async () => {
    for (const name of namedNames) {
      const request = reviewerRequest({}, { data: { eventId: 'rv-demo-event-0001' } });
      let error = null;
      try {
        await callables[name].handler(request);
      } catch (err) {
        error = err;
      }
      expect({ name, code: error && error.code }).toEqual({ name, code: 'invalid-argument' });
    }
  });

  test('已過期審查帳號＋示範 id → REVIEWER_DENIED', async () => {
    for (const name of namedNames) {
      const request = reviewerRequest(
        { reviewerExpiresAt: NOW - 1 },
        { data: { eventId: 'rv-demo-event-0001' } }
      );
      let error = null;
      try {
        await callables[name].handler(request);
      } catch (err) {
        error = err;
      }
      expect({ name, code: error && error.code, message: error && error.message })
        .toEqual({ name, code: 'permission-denied', message: REVIEWER_DENIED_MESSAGE });
    }
  });

  test('一般使用者 token {} ＋非示範 id → 照常執行（invalid-argument）', async () => {
    for (const name of namedNames) {
      const request = { auth: { uid: 'U-normal', token: {} }, data: { eventId: 'ce_x' } };
      let error = null;
      try {
        await callables[name].handler(request);
      } catch (err) {
        error = err;
      }
      expect({ name, code: error && error.code }).toEqual({ name, code: 'invalid-argument' });
    }
  });
});

describe('刪除帳號本人 named：審查帳號一律回示範值、handler 不執行（§3.1740 第 8 點、§3.1924）', () => {
  // 計數用假 DB：任何屬性存取（collection、doc、runTransaction、batch…）都記一次
  function countingDb() {
    const fake = createFakeFirestore({});
    const touched = [];
    const db = new Proxy(fake.db, {
      get(target, key) {
        touched.push(String(key));
        const value = target[key];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    return { touched, current: { db } };
  }

  test.each(['submit', 'status', 'withdraw', 'listMyComments', 'noSuchAction', undefined])(
    '有效審查帳號＋action=%s → { reviewerDemo: true }，零 Firestore 存取',
    async (action) => {
      const counting = countingDb();
      harness.current = counting.current;
      const logsBefore = harness.logs.length;
      const data = action === undefined ? {} : { action };
      const result = await callables.accountDeletionSelf.handler(reviewerRequest({}, { data }));
      expect(result).toEqual({ reviewerDemo: true });
      expect(counting.touched).toEqual([]);
      // handler 未執行：沒有留下任何 [accountDeletionSelf] 記錄
      const selfLogs = harness.logs.slice(logsBefore)
        .filter((entry) => entry.some((part) => typeof part === 'string' && part.includes('[accountDeletionSelf]')));
      expect(selfLogs).toEqual([]);
    },
  );

  test('已過期審查帳號 → REVIEWER_DENIED、零 Firestore 存取', async () => {
    const counting = countingDb();
    harness.current = counting.current;
    const request = reviewerRequest({ reviewerExpiresAt: NOW - 1 }, { data: { action: 'submit' } });
    await expect(callables.accountDeletionSelf.handler(request))
      .rejects.toMatchObject({ code: 'permission-denied', message: REVIEWER_DENIED_MESSAGE });
    expect(counting.touched).toEqual([]);
  });

  test('一般使用者照常進 handler（status 會讀 Firestore，不回示範值）', async () => {
    for (const token of [{}, { reviewer: false }]) {
      const counting = countingDb();
      harness.current = counting.current;
      let result = null;
      try {
        result = await callables.accountDeletionSelf.handler({ auth: { uid: 'U-normal', token }, data: { action: 'status' } });
      } catch (_) {
        // 只看 handler 有沒有執行
      }
      expect(result).not.toEqual({ reviewerDemo: true });
      expect(counting.touched.length).toBeGreaterThan(0);
    }
  });

  test('accountDeletionAdmin 維持預設全拒（審查帳號 permission-denied、零 Firestore 存取）', async () => {
    const counting = countingDb();
    harness.current = counting.current;
    await expect(callables.accountDeletionAdmin.handler(reviewerRequest({}, { data: { action: 'list' } })))
      .rejects.toMatchObject({ code: 'permission-denied', message: REVIEWER_DENIED_MESSAGE });
    expect(counting.touched).toEqual([]);
    expect(modeOf('accountDeletionAdmin')).toEqual({ mode: MODES.DENY, name: null });
  });
});

describe('守門失效方向（§3.1740 第 1 點）', () => {
  function setup() {
    const logger = { warn: jest.fn(), error: jest.fn() };
    const inner = jest.fn(async () => 'handler-ran');
    const guard = createReviewerCallGuard({
      onCall: (opts, h) => h,
      HttpsError,
      logger,
      evaluate: () => { throw new Error('boom'); },
    });
    return { logger, inner, wrapped: guard({ region: 'asia-east1' }, inner), named: guard.named('x', {}, inner) };
  }

  test.each([
    ['true', true], ['字串', 'true'], ['null', null], ['數字', 1], ['物件', {}],
  ])('evaluate 丟例外、token 帶 reviewer key（%s）→ 拒絕', async (_label, flag) => {
    const { inner, wrapped, named, logger } = setup();
    for (const fn of [wrapped, named]) {
      await expect(fn({ auth: { uid: 'u', token: { reviewer: flag } } }))
        .rejects.toMatchObject({ code: 'permission-denied', message: REVIEWER_DENIED_MESSAGE });
    }
    expect(inner).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith('[reviewerGuard] evaluate_failed', expect.objectContaining({ reviewerKey: true }));
  });

  test.each([
    ['沒有 reviewer key', { auth: { uid: 'u', token: { role: 'user' } } }],
    ['reviewer 為嚴格 false', { auth: { uid: 'u', token: { reviewer: false } } }],
    ['未登入', { data: {} }],
  ])('evaluate 丟例外、%s → 照常放行', async (_label, request) => {
    const { inner, wrapped, named } = setup();
    await expect(wrapped(request)).resolves.toBe('handler-ran');
    await expect(named(request)).resolves.toBe('handler-ran');
    expect(inner).toHaveBeenCalledTimes(2);
  });

  test('連 reviewer key 都判斷不了（token 讀取丟例外）→ 拒絕', async () => {
    const { inner, wrapped } = setup();
    const token = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error('bad token'); } });
    await expect(wrapped({ auth: { uid: 'u', token } })).rejects.toMatchObject({ code: 'permission-denied' });
    expect(inner).not.toHaveBeenCalled();
  });
});

describe('onRequest 端點明列例外（§3.1740 第 2 點）', () => {
  test('onRequest 集合恰好等於例外表，且每支都有理由', () => {
    expect(Object.keys(requests).sort()).toEqual(Object.keys(ON_REQUEST_EXCEPTIONS).sort());
    for (const reason of Object.values(ON_REQUEST_EXCEPTIONS)) expect(reason.length).toBeGreaterThan(10);
  });

  test('functions/ 內沒有任何程式驗 ID token 或讀 Authorization 標頭（onRequest 不會因憑證給審查帳號多權限）', () => {
    const files = fs.readdirSync(FUNCTIONS_DIR).filter((f) => f.endsWith('.js'));
    const hits = [];
    for (const file of files) {
      const src = fs.readFileSync(path.join(FUNCTIONS_DIR, file), 'utf8');
      if (/verifyIdToken|headers\s*\.\s*authorization|headers\s*\[\s*["']authorization["']\s*\]/i.test(src)) hits.push(file);
    }
    expect(hits).toEqual([]);
  });
});

describe('防繞過（靜態）', () => {
  test('只有 index.js 匯入 firebase-functions/v2/https，且原始 onCall 只用來建守門', () => {
    const files = fs.readdirSync(FUNCTIONS_DIR).filter((f) => f.endsWith('.js'));
    const importers = files.filter((file) => fs.readFileSync(path.join(FUNCTIONS_DIR, file), 'utf8')
      .includes('firebase-functions/v2/https'));
    expect(importers).toEqual(['index.js']);
    const src = fs.readFileSync(path.join(FUNCTIONS_DIR, 'index.js'), 'utf8');
    expect(src.split('require("firebase-functions/v2/https")').length - 1).toBe(1);
    expect(src).toContain('const { onCall: rawOnCall, onRequest, HttpsError } = require("firebase-functions/v2/https");');
    expect(src.match(/\brawOnCall\b/g)).toHaveLength(2);
    expect(src).toMatch(/const onCall = require\("\.\/reviewer-call-guard"\)\.createReviewerCallGuard\(\{\s*onCall: rawOnCall,/);
  });

  test('一般使用者經守門的回傳值與 handler 原值相同、參數原樣傳入', async () => {
    const inner = jest.fn(async (req, res) => ({ echo: req.data, res }));
    const guard = createReviewerCallGuard({ onCall: (o, h) => h, HttpsError });
    const wrapped = guard({ region: 'asia-east1' }, inner);
    const req = { auth: { uid: 'u', token: { role: 'user' } }, data: { a: 1 } };
    const res = { sendChunk: () => {} };
    await expect(wrapped(req, res)).resolves.toEqual({ echo: { a: 1 }, res });
    expect(inner).toHaveBeenCalledWith(req, res);
  });

  test('包裝不改 onCall 的選項物件', () => {
    const raw = jest.fn((opts, h) => ({ opts, h }));
    const guard = createReviewerCallGuard({ onCall: raw, HttpsError });
    const opts = { region: 'asia-east1', timeoutSeconds: 30 };
    guard(opts, async () => {});
    guard.authIndependent('createCustomToken', opts, async () => {});
    expect(raw.mock.calls[0][0]).toBe(opts);
    expect(raw.mock.calls[1][0]).toBe(opts);
  });

  test('named：demo 回示範值不執行 handler；allow 才執行；不適用照常', async () => {
    const inner = jest.fn(async () => 'ran');
    const decisions = ['demo', 'allow', 'not_applicable', 'deny', 'weird'];
    const results = [];
    for (const decision of decisions) {
      const guard = createReviewerCallGuard({ onCall: (o, h) => h, HttpsError, evaluate: () => ({ decision, reason: 'x' }) });
      const fn = guard.named('socialAction', {}, inner);
      try {
        results.push(await fn({ auth: { uid: 'u', token: { reviewer: true } } }));
      } catch (err) {
        results.push(err.code);
      }
    }
    expect(results).toEqual([{ reviewerDemo: true }, 'ran', 'ran', 'permission-denied', 'permission-denied']);
    expect(inner).toHaveBeenCalledTimes(2);
  });
});
