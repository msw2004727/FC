/**
 * 審查帳號報名／取消的整合單元測試（含時序案例，可連跑：REVIEWER_DEMO_REPEAT=10）。
 * 直接跑 functions/index.js 真正的 registerForEvent／cancelRegistration handler。
 *
 * §3.2001／§3.2002 Q1 起：未過期審查帳號在立即開關（reviewerLogin/config.enabled === true）開著時，
 * 報名真實活動比照一般會員（候補、遞補、站內信、EXP、臨時取消記點都照一般流程）；
 * 開關關閉或過期 → REVIEWER_DENIED、零寫入；示範活動只開放審查帳號報名／取消，一般使用者照舊 EVENT_UNAVAILABLE。
 * 取代原「審查帳號只能報示範活動、遞補 fail-closed、後置只留稽核」的 3b 乙 D1／D2 案例。
 */

const {
  FakeTimestamp,
  createFakeFirestore,
  loadFunctionsIndex,
} = require('./registration-callable-harness');

const REPEAT = Math.max(1, Math.floor(Number(process.env.REVIEWER_DEMO_REPEAT) || 1));

const REVIEWER_UID = `U${'0'.repeat(28)}0091`;
const U_SELF = `U${'1'.repeat(32)}`;
const U_OTHER = `U${'2'.repeat(32)}`;
const U_THIRD = `U${'3'.repeat(32)}`;

const DEMO_ID = 'rv-demo-event-0001';
const DEMO_PATH = `events/${DEMO_ID}`;
const EVENT_ID = 'ce_1800000000000_abc';
const EVENT_PATH = `events/${EVENT_ID}`;
const SWITCH_PATH = 'reviewerLogin/config';

const TAIPEI_MS = 8 * 60 * 60 * 1000;
const FUTURE_DATE = '2099/06/15 10:00~12:00';
const REVIEWER_DENIED = 'REVIEWER_DENIED';

const pad = (n) => String(n).padStart(2, '0');

// 以台北時間輸出活動日期格式 YYYY/MM/DD HH:mm~HH:mm
function taipeiEventDate(ms, endHour = '23:59') {
  const d = new Date(ms + TAIPEI_MS);
  return `${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}~${endHour}`;
}

let fn;
let harness;
let fake;

beforeAll(() => {
  const loaded = loadFunctionsIndex();
  fn = loaded.exports;
  harness = loaded.harness;
});

beforeEach(() => {
  jest.spyOn(console, 'info').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  harness.logs.length = 0;
});

afterEach(() => {
  jest.restoreAllMocks();
  harness.logs.length = 0;
});

function user(uid, extra = {}) {
  return {
    uid,
    lineUserId: uid,
    name: `name-${uid.slice(0, 4)}`,
    displayName: `user-${uid.slice(1, 3)}`,
    gender: 'male',
    birthday: '1990-01-01',
    region: 'taipei',
    role: 'user',
    exp: 100,
    ...extra,
  };
}

function event(extra = {}) {
  const defined = Object.fromEntries(Object.entries(extra).filter(([, value]) => value !== undefined));
  return {
    id: EVENT_ID,
    title: 'T087 event',
    date: FUTURE_DATE,
    location: 'field',
    type: 'play',
    status: 'open',
    max: 2,
    current: 0,
    waitlist: 0,
    participants: [],
    waitlistNames: [],
    ...defined,
  };
}

function setup(seed = {}, { switchEnabled = true } = {}) {
  fake = createFakeFirestore({
    [`users/${REVIEWER_UID}`]: user(REVIEWER_UID, { role: 'reviewer' }),
    [`users/${U_SELF}`]: user(U_SELF),
    [`users/${U_OTHER}`]: user(U_OTHER),
    [`users/${U_THIRD}`]: user(U_THIRD),
    // switchEnabled 為 null 代表開關文件不存在
    ...(switchEnabled === null ? {} : { [SWITCH_PATH]: { enabled: switchEnabled } }),
    ...seed,
  });
  harness.current = fake;
  return fake;
}

function reviewerCall(fnName, data, options = {}) {
  const expiresAt = options.expiresAt !== undefined ? options.expiresAt : Date.now() + 3600000;
  return fn[fnName]({
    auth: {
      uid: REVIEWER_UID,
      token: { reviewer: true, reviewerExpiresAt: expiresAt, role: 'reviewer' },
    },
    data,
  });
}

function registerData(uid, extra = {}) {
  return {
    eventId: EVENT_ID,
    participants: [{ userId: uid, userName: `n-${uid.slice(1, 3)}` }],
    ...extra,
  };
}

function cancelData(docId, reason = 'user_cancel', eventId = EVENT_ID) {
  return { eventId, registrationIds: [docId], reason };
}

function normalRegister(uid, data) {
  return fn.registerForEvent({ auth: { uid, token: {} }, data });
}

function regsOf(eventId = EVENT_ID) {
  return fake.list(`events/${eventId}/registrations`).map((id) => ({
    _docId: id,
    ...fake.get(`events/${eventId}/registrations/${id}`),
  }));
}

function confirmedRegs(eventId = EVENT_ID) {
  return regsOf(eventId).filter((item) => item.status === 'confirmed');
}

function activityRecords(eventId = EVENT_ID) {
  return fake.list(`events/${eventId}/activityRecords`).map((id) => ({
    _docId: id,
    ...fake.get(`events/${eventId}/activityRecords/${id}`),
  }));
}

function lockPath(uid, eventId = EVENT_ID) {
  return `events/${eventId}/registrationLocks/self_${uid}`;
}

function locksOf(eventId = EVENT_ID) {
  return fake.list(`events/${eventId}/registrationLocks`);
}

function seedRegistration(eventId, docId, data = {}) {
  fake.put(`events/${eventId}/registrations/${docId}`, {
    id: `reg_${docId}`,
    eventId,
    participantType: 'self',
    companionId: null,
    companionName: null,
    promotionOrder: 0,
    registeredAt: new FakeTimestamp(1),
    ...data,
  });
}

function seedLock(uid, registrationId, eventId = EVENT_ID) {
  fake.put(lockPath(uid, eventId), {
    key: `self_${uid}`,
    eventId,
    userId: uid,
    participantType: 'self',
    companionId: null,
    registrationDocId: registrationId,
    status: 'active',
  });
}

function seedRegistrationWithActivity(docId, uid, status, extra = {}) {
  seedRegistration(EVENT_ID, docId, { userId: uid, userName: `n-${uid.slice(1, 3)}`, status, ...extra });
  fake.put(`events/${EVENT_ID}/activityRecords/ar_${docId}`, {
    eventId: EVENT_ID,
    name: '',
    date: '',
    status: status === 'confirmed' ? 'registered' : status,
    uid,
    eventType: 'play',
  });
}

async function expectHttpsError(promise, { code, message, details }) {
  let caught;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeDefined();
  expect(caught.constructor.name).toBe('HttpsError');
  if (code) expect(caught.code).toBe(code);
  if (message !== undefined) expect(caught.message).toBe(message);
  if (details !== undefined) expect(caught.details).toBe(details);
  return caught;
}

// 本次呼叫新增的路徑（不含活動子集合與去重文件）
function newPathsSince(seedPaths) {
  return fake.paths().filter((path) => (
    !seedPaths.has(path) && !path.startsWith('events/') && !path.startsWith('_regDedupe/')
  ));
}

// ═══════════════════════════════════════════════════════════════
//  開關開著：比照一般會員
// ═══════════════════════════════════════════════════════════════

describe('審查帳號報名真實活動：比照一般會員（§3.2002 Q1）', () => {
  test('報名成功：建立報名、鎖與 registered 活動紀錄', async () => {
    setup({ [EVENT_PATH]: event({ max: 10 }) });

    const result = await reviewerCall('registerForEvent', registerData(REVIEWER_UID));
    expect(result.success).toBe(true);
    expect(result.registrations).toHaveLength(1);
    expect(result.registrations[0].status).toBe('confirmed');

    expect(fake.get(EVENT_PATH).current).toBe(1);
    expect(fake.has(lockPath(REVIEWER_UID))).toBe(true);
    expect(activityRecords()).toHaveLength(1);
    expect(activityRecords()[0].status).toBe('registered');
  });

  test('接著取消成功：報名 cancelled、鎖刪除、活動紀錄 cancelled、current 歸零', async () => {
    setup({ [EVENT_PATH]: event({ max: 10 }) });

    await reviewerCall('registerForEvent', registerData(REVIEWER_UID));
    const docId = confirmedRegs()[0]._docId;
    const cancelResult = await reviewerCall('cancelRegistration', cancelData(docId));
    expect(cancelResult.success).toBe(true);

    expect(fake.get(`${EVENT_PATH}/registrations/${docId}`).status).toBe('cancelled');
    expect(fake.has(lockPath(REVIEWER_UID))).toBe(false);
    expect(activityRecords()[0].status).toBe('cancelled');
    expect(fake.get(EVENT_PATH).current).toBe(0);
  });

  test('活動已滿 → 審查帳號變候補（不再 fail-closed）', async () => {
    setup({ [EVENT_PATH]: event({ max: 1, current: 1, realCurrent: 1 }) });
    seedRegistrationWithActivity('other1', U_OTHER, 'confirmed');

    const result = await reviewerCall('registerForEvent', registerData(REVIEWER_UID));
    expect(result.success).toBe(true);
    expect(result.registrations[0].status).toBe('waitlisted');
    expect(fake.get(EVENT_PATH).current).toBe(1);
  });

  test('審查帳號取消會遞補候補者（遞補照常）', async () => {
    setup({ [EVENT_PATH]: event({ max: 1, current: 1, realCurrent: 1, waitlist: 1 }) });
    seedRegistrationWithActivity('rv1', REVIEWER_UID, 'confirmed');
    seedLock(REVIEWER_UID, 'rv1');
    seedRegistrationWithActivity('o1', U_OTHER, 'waitlisted', { promotionOrder: 1 });

    const result = await reviewerCall('cancelRegistration', cancelData('rv1'));
    expect(result.success).toBe(true);
    expect(result.promoted.map((p) => p.userId)).toEqual([U_OTHER]);
    expect(fake.get(`${EVENT_PATH}/registrations/o1`).status).toBe('confirmed');
    expect(fake.get(`${EVENT_PATH}/registrations/rv1`).status).toBe('cancelled');
  });

  test('帶同行者、早鳥參數不再被審查專屬規則擋（照一般驗證）', async () => {
    setup({ [EVENT_PATH]: event({ max: 10 }) });
    const result = await reviewerCall('registerForEvent', registerData(REVIEWER_UID, {
      participants: [
        { userId: REVIEWER_UID, userName: 'Reviewer' },
        { userId: REVIEWER_UID, userName: 'Friend', companionId: 'companion-1', companionName: 'Friend' },
      ],
    }));
    expect(result.success).toBe(true);
    expect(result.registrations).toHaveLength(2);
  });

  test('後置與一般會員相同：本人站內信、EXP、稽核；LINE 佇列不新增', async () => {
    setup({ [EVENT_PATH]: event({ max: 10 }) });
    const seedPaths = new Set(fake.paths());

    const result = await reviewerCall('registerForEvent', registerData(REVIEWER_UID));
    expect(result.success).toBe(true);

    const added = newPathsSince(seedPaths);
    expect(added.some((path) => path.startsWith(`users/${REVIEWER_UID}/inbox/`))).toBe(true);
    expect(added.some((path) => path.startsWith('expLogs/'))).toBe(true);
    expect(added.some((path) => path.startsWith('auditLogsByDay/'))).toBe(true);
    expect(added.filter((path) => path.startsWith('linePushQueue/'))).toEqual([]);
    expect(fake.get(`users/${REVIEWER_UID}`).exp).toBe(110);
  });

  test('對照組：一般使用者同一流程的新增路徑種類相同', async () => {
    setup({ [EVENT_PATH]: event({ max: 10 }) });
    const seedPaths = new Set(fake.paths());
    const result = await normalRegister(U_SELF, registerData(U_SELF));
    expect(result.success).toBe(true);
    const added = newPathsSince(seedPaths);
    expect(added.some((path) => path.startsWith(`users/${U_SELF}/inbox/`))).toBe(true);
    expect(added.some((path) => path.startsWith('expLogs/'))).toBe(true);
    expect(added.some((path) => path.startsWith('auditLogsByDay/'))).toBe(true);
  });

  test('臨時取消記點照一般會員', async () => {
    setup({
      [EVENT_PATH]: event({
        max: 10,
        date: taipeiEventDate(Date.now() + 90 * 60 * 1000, '23:59'),
        current: 1,
        realCurrent: 1,
      }),
    });
    seedRegistrationWithActivity('rv1', REVIEWER_UID, 'confirmed', { registeredAt: new FakeTimestamp(1000) });
    seedLock(REVIEWER_UID, 'rv1');

    const result = await reviewerCall('cancelRegistration', cancelData('rv1'));
    expect(result.success).toBe(true);
    expect(result.lateCancelMarked).toBe(true);
  });

  test('審查帳號不能替別人取消（manager_remove 照一般權限檢查擋）', async () => {
    setup({ [EVENT_PATH]: event({ max: 10, current: 1, realCurrent: 1 }) });
    seedRegistrationWithActivity('o1', U_OTHER, 'confirmed');
    seedLock(U_OTHER, 'o1');

    await expectHttpsError(reviewerCall('cancelRegistration', cancelData('o1', 'manager_remove')), {
      code: 'permission-denied',
    });
    expect(fake.get(`${EVENT_PATH}/registrations/o1`).status).toBe('confirmed');
  });
});

describe('示範活動：只開放審查帳號', () => {
  function demoEvent() {
    return { ...event({ max: 20 }), id: DEMO_ID, reviewerDemo: true, privateEvent: true };
  }

  test('審查帳號報名示範活動成功，再取消成功', async () => {
    setup({ [DEMO_PATH]: demoEvent() });
    const reg = await reviewerCall('registerForEvent', registerData(REVIEWER_UID, { eventId: DEMO_ID }));
    expect(reg.success).toBe(true);
    const regs = regsOf(DEMO_ID);
    expect(regs).toHaveLength(1);
    const regId = regs[0]._docId;
    expect(fake.get(`${DEMO_PATH}/registrations/${regId}`).status).toBe('confirmed');
    const cancel = await reviewerCall('cancelRegistration', cancelData(regId, 'user_cancel', DEMO_ID));
    expect(cancel.success).toBe(true);
    expect(fake.get(`${DEMO_PATH}/registrations/${regId}`).status).toBe('cancelled');
  });

  test('一般使用者報名示範活動 → EVENT_UNAVAILABLE、零寫入', async () => {
    setup({ [DEMO_PATH]: demoEvent() });
    const before = fake.get(DEMO_PATH);
    await expectHttpsError(normalRegister(U_SELF, registerData(U_SELF, { eventId: DEMO_ID })), { code: 'failed-precondition', details: 'EVENT_UNAVAILABLE' });
    expect(fake.state.writes).toEqual([]);
    expect(fake.get(DEMO_PATH)).toEqual(before);
  });
});

// ═══════════════════════════════════════════════════════════════
//  開關與到期：拒絕
// ═══════════════════════════════════════════════════════════════

describe('開關未開或過期：REVIEWER_DENIED、零寫入', () => {
  test.each([
    ['開關文件不存在', null],
    ['enabled 為 false', false],
    ['enabled 為字串 "true"', 'true'],
  ])('%s → 報名、取消都拒絕', async (_label, switchEnabled) => {
    setup({ [EVENT_PATH]: event({ max: 10, current: 1, realCurrent: 1 }) }, { switchEnabled });
    seedRegistrationWithActivity('rv1', REVIEWER_UID, 'confirmed');
    seedLock(REVIEWER_UID, 'rv1');
    const writesBefore = fake.state.writes.length;

    await expectHttpsError(reviewerCall('registerForEvent', registerData(REVIEWER_UID)), {
      code: 'permission-denied', message: REVIEWER_DENIED,
    });
    await expectHttpsError(reviewerCall('cancelRegistration', cancelData('rv1')), {
      code: 'permission-denied', message: REVIEWER_DENIED,
    });
    expect(fake.state.writes.length).toBe(writesBefore);
  });

  test('已過期 → 拒絕', async () => {
    setup({ [EVENT_PATH]: event({ max: 10 }) });
    await expectHttpsError(
      reviewerCall('registerForEvent', registerData(REVIEWER_UID), { expiresAt: Date.now() - 1 }),
      { code: 'permission-denied', message: REVIEWER_DENIED }
    );
    expect(fake.state.writes).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════════
//  時序（可連跑）
// ═══════════════════════════════════════════════════════════════

describe('時序（可連跑）', () => {
  test('同 requestId 連點兩次：一筆去重、一筆 confirmed、current 1、一鎖一活動紀錄', async () => {
    for (let round = 0; round < REPEAT; round += 1) {
      try {
        setup({ [EVENT_PATH]: event({ max: 10 }) });
        const payload = registerData(REVIEWER_UID, { requestId: 'rv-dup-01' });
        const results = await Promise.all([
          reviewerCall('registerForEvent', payload),
          reviewerCall('registerForEvent', payload),
        ]);
        expect(results.every((item) => item && item.success === true)).toBe(true);
        expect(results.filter((item) => item.deduplicated === true)).toHaveLength(1);
        expect(confirmedRegs()).toHaveLength(1);
        expect(fake.get(EVENT_PATH).current).toBe(1);
        expect(locksOf()).toHaveLength(1);
        expect(activityRecords()).toHaveLength(1);
      } catch (error) {
        error.message = `round ${round}: ${error.message}`;
        throw error;
      }
    }
  }, 30000 * REPEAT);

  test('報名與取消幾乎同時：最終報名數、current、鎖、活動紀錄一致且最多一筆 confirmed', async () => {
    for (let round = 0; round < REPEAT; round += 1) {
      try {
        setup({ [EVENT_PATH]: event({ max: 10 }) });
        await reviewerCall('registerForEvent', registerData(REVIEWER_UID, { requestId: 'rv-race-01' }));
        const docId = confirmedRegs()[0]._docId;

        const settled = await Promise.allSettled([
          reviewerCall('cancelRegistration', cancelData(docId)),
          reviewerCall('registerForEvent', registerData(REVIEWER_UID, { requestId: 'rv-race-02' })),
        ]);
        const rejectedCodes = settled
          .filter((item) => item.status === 'rejected')
          .map((item) => item.reason && item.reason.code);
        expect(rejectedCodes.filter((code) => code !== 'already-exists')).toEqual([]);

        const confirmed = confirmedRegs();
        expect(confirmed.length).toBeLessThanOrEqual(1);
        expect(confirmed.length).toBe(fake.get(EVENT_PATH).current);
        expect(locksOf().length).toBe(confirmed.length);
        expect(activityRecords().filter((item) => item.status === 'registered').length).toBe(confirmed.length);
      } catch (error) {
        error.message = `round ${round}: ${error.message}`;
        throw error;
      }
    }
  }, 30000 * REPEAT);

  test('開關途中關閉：先報名成功，關閉後取消被拒且零新寫入、報名仍 confirmed', async () => {
    for (let round = 0; round < REPEAT; round += 1) {
      try {
        setup({ [EVENT_PATH]: event({ max: 10 }) });
        const ok = await reviewerCall('registerForEvent', registerData(REVIEWER_UID));
        expect(ok.success).toBe(true);
        const docId = confirmedRegs()[0]._docId;

        fake.put(SWITCH_PATH, { enabled: false });
        const writesBefore = fake.state.writes.length;
        await expectHttpsError(reviewerCall('cancelRegistration', cancelData(docId)), {
          code: 'permission-denied', message: REVIEWER_DENIED,
        });
        expect(fake.state.writes.length).toBe(writesBefore);
        expect(fake.get(`${EVENT_PATH}/registrations/${docId}`).status).toBe('confirmed');
      } catch (error) {
        error.message = `round ${round}: ${error.message}`;
        throw error;
      }
    }
  }, 30000 * REPEAT);

  test('憑證途中到期：先報名成功，到期後取消被拒且零新寫入', async () => {
    for (let round = 0; round < REPEAT; round += 1) {
      try {
        setup({ [EVENT_PATH]: event({ max: 10 }) });
        const expiresAt = Date.now() + 300;
        const ok = await reviewerCall('registerForEvent', registerData(REVIEWER_UID), { expiresAt });
        expect(ok.success).toBe(true);
        const docId = confirmedRegs()[0]._docId;

        await new Promise((resolve) => setTimeout(resolve, 400));

        const writesBefore = fake.state.writes.length;
        await expectHttpsError(reviewerCall('cancelRegistration', cancelData(docId), { expiresAt }), {
          code: 'permission-denied', message: REVIEWER_DENIED,
        });
        expect(fake.state.writes.length).toBe(writesBefore);
      } catch (error) {
        error.message = `round ${round}: ${error.message}`;
        throw error;
      }
    }
  }, 30000 * REPEAT);

  test('審查帳號與一般帳號同時報名同一活動（名額 1）：恰好一人 confirmed、另一人候補、current 1', async () => {
    for (let round = 0; round < REPEAT; round += 1) {
      try {
        setup({ [EVENT_PATH]: event({ max: 1 }) });
        const [a, b] = await Promise.all([
          reviewerCall('registerForEvent', registerData(REVIEWER_UID)),
          normalRegister(U_SELF, registerData(U_SELF)),
        ]);
        expect(a.success).toBe(true);
        expect(b.success).toBe(true);
        const statuses = regsOf().map((item) => item.status).sort();
        expect(statuses).toEqual(['confirmed', 'waitlisted']);
        expect(fake.get(EVENT_PATH).current).toBe(1);
        expect(regsOf().map((item) => item.userId).sort()).toEqual([REVIEWER_UID, U_SELF].sort());
      } catch (error) {
        error.message = `round ${round}: ${error.message}`;
        throw error;
      }
    }
  }, 30000 * REPEAT);
});

