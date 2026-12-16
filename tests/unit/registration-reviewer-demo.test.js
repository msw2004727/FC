/**
 * 卡 D1-C：審查帳號示範活動報名／取消的整合單元測試（含 5 個時序案例，可連跑）。
 * 直接跑 functions/index.js 真正的 registerForEvent／cancelRegistration handler。
 */

const {
  FakeTimestamp,
  createFakeFirestore,
  loadFunctionsIndex,
} = require('./registration-callable-harness');

const REPEAT = Math.max(1, Math.floor(Number(process.env.REVIEWER_DEMO_REPEAT) || 1));

const REVIEWER_UID = `U${'0'.repeat(28)}0091`;
const DEMO_CREATOR = `U${'0'.repeat(28)}0098`;
const U_SELF = `U${'1'.repeat(32)}`;
const U_OTHER = `U${'2'.repeat(32)}`;
const U_THIRD = `U${'3'.repeat(32)}`;
const U_CANCELED = `U${'5'.repeat(32)}`;

const DEMO_ID = 'rv-demo-event-0001';
const DEMO_PATH = `events/${DEMO_ID}`;
const EVENT_ID = 'ce_1800000000000_abc';

const DAY_MS = 24 * 60 * 60 * 1000;
const TAIPEI_MS = 8 * 60 * 60 * 1000;
const FUTURE_DATE = '2099/06/15 10:00~12:00';
const REVIEWER_DENIED = 'REVIEWER_DENIED';
const RESET_NEEDED = 'REVIEWER_DEMO_RESET_NEEDED';
const ALERT_MARK = '[reviewerDemo] alert';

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

function demoEvent(overrides = {}) {
  const base = {
    id: DEMO_ID,
    title: '[Demo] Reviewer demo event',
    date: taipeiEventDate(Date.now() + 365 * DAY_MS, '12:00'),
    location: 'Demo',
    type: 'play',
    status: 'open',
    max: 20,
    current: 0,
    realCurrent: 0,
    waitlist: 0,
    participants: [],
    waitlistNames: [],
    participantsWithUid: [],
    waitlistWithUid: [],
    schemaVersion: 2,
    privateEvent: true,
    reviewerDemo: true,
    teamOnly: false,
    creatorUid: DEMO_CREATOR,
    creatorName: 'ToosterX Demo',
    delegates: [],
    delegateUids: [],
    blockedUids: [],
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete base[key];
    else base[key] = value;
  }
  return base;
}

function setup(seed = {}) {
  fake = createFakeFirestore({
    [`users/${REVIEWER_UID}`]: user(REVIEWER_UID),
    [`users/${U_SELF}`]: user(U_SELF),
    [`users/${U_OTHER}`]: user(U_OTHER),
    [`users/${U_THIRD}`]: user(U_THIRD),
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
      token: { reviewer: true, reviewerExpiresAt: expiresAt },
    },
    data,
  });
}

function reviewerRegisterData(extra = {}) {
  const base = {
    eventId: DEMO_ID,
    participants: [{ userId: REVIEWER_UID, userName: 'Reviewer' }],
  };
  return { ...base, ...extra };
}

function reviewerCancelData(docId, overrides = {}) {
  const data = {
    eventId: DEMO_ID,
    registrationIds: [docId],
    reason: 'user_cancel',
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete data[key];
    else data[key] = value;
  }
  return data;
}

function normalPayload(uid, eventId = EVENT_ID) {
  return {
    eventId,
    participants: [{ userId: uid, userName: `n-${uid.slice(1, 3)}` }],
  };
}

function normalRegister(uid, data) {
  return fn.registerForEvent({ auth: { uid, token: {} }, data });
}

function regsOf(eventId = DEMO_ID) {
  return fake.list(`events/${eventId}/registrations`).map((id) => ({
    _docId: id,
    ...fake.get(`events/${eventId}/registrations/${id}`),
  }));
}

function confirmedRegs(eventId = DEMO_ID) {
  return regsOf(eventId).filter((item) => item.status === 'confirmed');
}

// PM 審後修：報名鎖與活動紀錄是活動子集合（R-REG-014），不是根集合
function activityRecords(eventId = DEMO_ID) {
  return fake.list(`events/${eventId}/activityRecords`).map((id) => ({
    _docId: id,
    ...fake.get(`events/${eventId}/activityRecords/${id}`),
  }));
}

function lockPath(uid, eventId = DEMO_ID) {
  return `events/${eventId}/registrationLocks/self_${uid}`;
}

function locksOf(eventId = DEMO_ID) {
  return fake.list(`events/${eventId}/registrationLocks`);
}

function countActivityStatus(status) {
  return activityRecords().filter((item) => item.status === status).length;
}

function registrationDoc(docId, data = {}) {
  return {
    id: `reg_${docId}`,
    participantType: 'self',
    companionId: null,
    companionName: null,
    promotionOrder: 0,
    registeredAt: new FakeTimestamp(1),
    ...data,
  };
}

function seedRegistration(eventId, docId, data = {}) {
  fake.put(
    `events/${eventId}/registrations/${docId}`,
    registrationDoc(docId, { eventId, ...data })
  );
}

function seedLock(uid, data = {}) {
  const eventId = data.eventId || DEMO_ID;
  fake.put(lockPath(uid, eventId), {
    key: `self_${uid}`,
    eventId,
    userId: uid,
    participantType: 'self',
    companionId: null,
    registrationDocId: data.registrationId || '',
    status: 'active',
  });
}

// 形狀同 registerForEvent T6 寫入的 activityRecord（以 uid 對應報名）
function seedActivityRecord(registrationId, uid, status, extra = {}) {
  const eventId = extra.eventId || DEMO_ID;
  fake.put(`events/${eventId}/activityRecords/ar_${registrationId}`, {
    eventId,
    name: '',
    date: '',
    status,
    uid,
    eventType: 'play',
  });
}

function seedRegistrationWithActivity(eventId, docId, uid, status, extra = {}) {
  seedRegistration(eventId, docId, {
    userId: uid,
    userName: `n-${uid.slice(1, 3)}`,
    status,
    ...extra,
  });
  seedActivityRecord(docId, uid, status === 'confirmed' ? 'registered' : status, { eventId });
}

function alertEntries() {
  return harness.logs.filter((entry) => entry[0] === 'error' && entry[1] === ALERT_MARK);
}

function expectAlert(reason) {
  const entries = alertEntries();
  expect(entries.length).toBeGreaterThan(0);
  const found = entries.find((entry) => {
    const obj = entry[2];
    return obj && obj.reviewerAlert === true && (reason === undefined || obj.reason === reason);
  });
  expect(found).toBeDefined();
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

// ═══════════════════════════════════════════════════════════════
//  一般必測
// ═══════════════════════════════════════════════════════════════

describe('審查帳號示範活動：一般案例', () => {
  test('審查帳號報名示範活動成功，建立報名、鎖與 registered 活動紀錄', async () => {
    setup({ [DEMO_PATH]: demoEvent() });

    const result = await reviewerCall('registerForEvent', reviewerRegisterData());
    expect(result.success).toBe(true);
    expect(result.registrations).toHaveLength(1);
    expect(result.registrations[0].status).toBe('confirmed');

    expect(fake.get(DEMO_PATH).current).toBe(1);
    expect(regsOf(DEMO_ID)).toHaveLength(1);
    expect(fake.has(lockPath(REVIEWER_UID))).toBe(true);
    expect(activityRecords()).toHaveLength(1);
    expect(activityRecords()[0].status).toBe('registered');
  });

  test('接著取消報名成功：報名 cancelled、鎖刪除、活動紀錄 cancelled、current 歸零', async () => {
    setup({ [DEMO_PATH]: demoEvent() });

    await reviewerCall('registerForEvent', reviewerRegisterData());
    const confirmed = confirmedRegs(DEMO_ID);
    expect(confirmed).toHaveLength(1);
    const docId = confirmed[0]._docId;

    const cancelResult = await reviewerCall('cancelRegistration', reviewerCancelData(docId));
    expect(cancelResult.success).toBe(true);

    expect(fake.get(`events/${DEMO_ID}/registrations/${docId}`).status).toBe('cancelled');
    expect(fake.has(lockPath(REVIEWER_UID))).toBe(false);
    expect(activityRecords()).toHaveLength(1);
    expect(activityRecords()[0].status).toBe('cancelled');
    expect(fake.get(DEMO_PATH).current).toBe(0);
  });

  test.each([
    ['2 人', reviewerRegisterData({
      participants: [
        { userId: REVIEWER_UID, userName: 'Reviewer' },
        { userId: U_OTHER, userName: 'Other' },
      ],
    })],
    ['帶同行者', reviewerRegisterData({
      participants: [{ userId: REVIEWER_UID, userName: 'Reviewer', companionId: 'companion-1' }],
    })],
    ['earlyBirdAccepted: true', reviewerRegisterData({ earlyBirdAccepted: true })],
    ['preferredTeamReservationTeamId', reviewerRegisterData({ preferredTeamReservationTeamId: 'team-1' })],
  ])('報名參數拒絕：%s → REVIEWER_DENIED、零寫入', async (_label, payload) => {
    setup({ [DEMO_PATH]: demoEvent() });

    await expectHttpsError(reviewerCall('registerForEvent', payload), {
      code: 'permission-denied',
      message: REVIEWER_DENIED,
    });
    expect(fake.state.writes).toEqual([]);
  });

  test.each([
    ['manager_remove', { reason: 'manager_remove' }],
    ['缺 reason', { reason: undefined }],
  ])('取消參數拒絕：%s → REVIEWER_DENIED、零寫入', async (_label, overrides) => {
    setup({ [DEMO_PATH]: demoEvent({ current: 1, realCurrent: 1 }) });
    seedRegistrationWithActivity(DEMO_ID, 'rv1', REVIEWER_UID, 'confirmed');
    seedLock(REVIEWER_UID, { eventId: DEMO_ID, registrationId: 'rv1' });

    await expectHttpsError(
      reviewerCall('cancelRegistration', reviewerCancelData('rv1', overrides)),
      { code: 'permission-denied', message: REVIEWER_DENIED }
    );
    expect(fake.state.writes).toEqual([]);
  });

  test('審查帳號打普通活動 → 守門擋下 REVIEWER_DENIED、零寫入', async () => {
    setup({
      [`events/${EVENT_ID}`]: event({ max: 10 }),
      [DEMO_PATH]: demoEvent(),
    });

    await expectHttpsError(
      reviewerCall('registerForEvent', reviewerRegisterData({ eventId: EVENT_ID })),
      { code: 'permission-denied', message: REVIEWER_DENIED }
    );
    expect(fake.state.writes).toEqual([]);
  });

  test('一般使用者打示範活動 → EVENT_UNAVAILABLE、零寫入、活動不變', async () => {
    setup({ [DEMO_PATH]: demoEvent() });
    const before = fake.get(DEMO_PATH);

    await expectHttpsError(
      normalRegister(U_SELF, normalPayload(U_SELF, DEMO_ID)),
      { code: 'failed-precondition', details: 'EVENT_UNAVAILABLE' }
    );
    expect(fake.state.writes).toEqual([]);
    expect(fake.get(DEMO_PATH)).toEqual(before);
  });

  test('文件路徑不符：只 seed events/other-doc → REVIEWER_DENIED、零寫入、path_mismatch 告警', async () => {
    setup({
      'events/other-doc': demoEvent(),
    });

    await expectHttpsError(
      reviewerCall('registerForEvent', reviewerRegisterData()),
      { code: 'permission-denied', message: REVIEWER_DENIED }
    );
    expect(fake.state.writes).toEqual([]);
    expectAlert('path_mismatch');
  });

  test.each([
    ['reviewerDemo 缺', { reviewerDemo: undefined }, 'flag_missing'],
    ['privateEvent: false', { privateEvent: false }, 'not_private'],
    ['delegateUids: [x]', { delegateUids: ['x'] }, 'has_delegates'],
    ['creatorUid 為 U_OTHER', { creatorUid: U_OTHER }, 'creator_not_reserved'],
  ])('示範活動內容不符：%s → REVIEWER_DENIED、零寫入、有告警', async (_label, overrides, reason) => {
    setup({ [DEMO_PATH]: demoEvent(overrides) });

    await expectHttpsError(
      reviewerCall('registerForEvent', reviewerRegisterData()),
      { code: 'permission-denied', message: REVIEWER_DENIED }
    );
    expect(fake.state.writes).toEqual([]);
    expectAlert(reason);
  });

  test('開始時間 20 天後 → RESET、零寫入、start_too_soon 告警；60 天後成功', async () => {
    setup({
      [DEMO_PATH]: demoEvent({
        date: taipeiEventDate(Date.now() + 20 * DAY_MS, '12:00'),
      }),
    });

    await expectHttpsError(
      reviewerCall('registerForEvent', reviewerRegisterData()),
      { code: 'failed-precondition', message: RESET_NEEDED }
    );
    expect(fake.state.writes).toEqual([]);
    expectAlert('start_too_soon');

    setup({
      [DEMO_PATH]: demoEvent({
        date: taipeiEventDate(Date.now() + 60 * DAY_MS, '12:00'),
      }),
    });
    const ok = await reviewerCall('registerForEvent', reviewerRegisterData());
    expect(ok.success).toBe(true);
    expect(fake.get(DEMO_PATH).current).toBe(1);
  });

  test('報名文件 200 筆 → RESET、零寫入、registrations_full 告警；199 筆成功', async () => {
    setup({ [DEMO_PATH]: demoEvent() });
    for (let i = 0; i < 200; i += 1) {
      seedRegistration(DEMO_ID, `c${String(i).padStart(4, '0')}`, {
        userId: U_CANCELED,
        status: 'cancelled',
        registeredAt: new FakeTimestamp(i + 1),
      });
    }

    await expectHttpsError(
      reviewerCall('registerForEvent', reviewerRegisterData()),
      { code: 'failed-precondition', message: RESET_NEEDED }
    );
    expect(fake.state.writes).toEqual([]);
    expectAlert('registrations_full');

    setup({ [DEMO_PATH]: demoEvent() });
    for (let i = 0; i < 199; i += 1) {
      seedRegistration(DEMO_ID, `d${String(i).padStart(4, '0')}`, {
        userId: U_CANCELED,
        status: 'cancelled',
        registeredAt: new FakeTimestamp(i + 1),
      });
    }
    const ok = await reviewerCall('registerForEvent', reviewerRegisterData());
    expect(ok.success).toBe(true);
  });

  test('空洞遞補 fail-closed：有候補且尚有容量 → REVIEWER_DENIED、零寫入、候補不變', async () => {
    setup({
      [DEMO_PATH]: demoEvent({ max: 3, current: 1, realCurrent: 1, waitlist: 1 }),
    });
    seedRegistrationWithActivity(DEMO_ID, 'other1', U_OTHER, 'confirmed');
    seedRegistrationWithActivity(DEMO_ID, 'third1', U_THIRD, 'waitlisted', { promotionOrder: 1 });

    await expectHttpsError(
      reviewerCall('registerForEvent', reviewerRegisterData()),
      { code: 'permission-denied', message: REVIEWER_DENIED }
    );
    expect(fake.state.writes).toEqual([]);
    expect(fake.get(`events/${DEMO_ID}/registrations/third1`).status).toBe('waitlisted');
  });

  test('候補 fail-closed：活動已滿、自己會變候補 → REVIEWER_DENIED、零寫入', async () => {
    setup({
      [DEMO_PATH]: demoEvent({ max: 1, current: 1, realCurrent: 1 }),
    });
    seedRegistrationWithActivity(DEMO_ID, 'other1', U_OTHER, 'confirmed');

    await expectHttpsError(
      reviewerCall('registerForEvent', reviewerRegisterData()),
      { code: 'permission-denied', message: REVIEWER_DENIED }
    );
    expect(fake.state.writes).toEqual([]);
  });

  test('取消遞補 fail-closed：取消會遞補別人 → REVIEWER_DENIED、零寫入、rv1 仍 confirmed', async () => {
    setup({
      [DEMO_PATH]: demoEvent({ max: 1, current: 1, realCurrent: 1, waitlist: 1 }),
    });
    seedRegistrationWithActivity(DEMO_ID, 'rv1', REVIEWER_UID, 'confirmed');
    seedLock(REVIEWER_UID, { eventId: DEMO_ID, registrationId: 'rv1' });
    seedRegistrationWithActivity(DEMO_ID, 'o1', U_OTHER, 'waitlisted', { promotionOrder: 1 });

    await expectHttpsError(
      reviewerCall('cancelRegistration', reviewerCancelData('rv1')),
      { code: 'permission-denied', message: REVIEWER_DENIED }
    );
    expect(fake.state.writes).toEqual([]);
    expect(fake.get(`events/${DEMO_ID}/registrations/rv1`).status).toBe('confirmed');
  });
});

// ═══════════════════════════════════════════════════════════════
//  時序（可連跑）
// ═══════════════════════════════════════════════════════════════

describe('時序（可連跑）', () => {
  test('同 requestId 連點兩次：一筆去重、一筆 confirmed、current 1、一鎖一活動紀錄', async () => {
    for (let round = 0; round < REPEAT; round += 1) {
      try {
        setup({ [DEMO_PATH]: demoEvent() });
        const payload = reviewerRegisterData({ requestId: 'rv-dup-01' });

        const results = await Promise.all([
          reviewerCall('registerForEvent', payload),
          reviewerCall('registerForEvent', payload),
        ]);

        expect(results.every((item) => item && item.success === true)).toBe(true);
        expect(results.filter((item) => item.deduplicated === true)).toHaveLength(1);
        expect(confirmedRegs(DEMO_ID)).toHaveLength(1);
        expect(fake.get(DEMO_PATH).current).toBe(1);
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
        setup({ [DEMO_PATH]: demoEvent() });
        await reviewerCall('registerForEvent', reviewerRegisterData({ requestId: 'rv-race-01' }));
        const first = confirmedRegs(DEMO_ID);
        expect(first).toHaveLength(1);
        const docId = first[0]._docId;

        const settled = await Promise.allSettled([
          reviewerCall('cancelRegistration', reviewerCancelData(docId)),
          reviewerCall('registerForEvent', reviewerRegisterData({ requestId: 'rv-race-02' })),
        ]);

        const rejectedCodes = settled
          .filter((item) => item.status === 'rejected')
          .map((item) => item.reason && item.reason.code);
        expect(rejectedCodes.filter((code) => code !== 'already-exists')).toEqual([]);

        const confirmed = confirmedRegs(DEMO_ID);
        const eventNow = fake.get(DEMO_PATH);
        expect(confirmed.length).toBeLessThanOrEqual(1);
        expect(confirmed.length).toBe(eventNow.current);
        expect(locksOf().length).toBe(confirmed.length);
        expect(countActivityStatus('registered')).toBe(confirmed.length);
      } catch (error) {
        error.message = `round ${round}: ${error.message}`;
        throw error;
      }
    }
  }, 30000 * REPEAT);

  test('憑證途中到期：先報名成功，到期後取消被拒且零新寫入、報名仍 confirmed', async () => {
    for (let round = 0; round < REPEAT; round += 1) {
      try {
        setup({ [DEMO_PATH]: demoEvent() });
        const expiresAt = Date.now() + 300;

        const ok = await reviewerCall(
          'registerForEvent',
          reviewerRegisterData(),
          { expiresAt }
        );
        expect(ok.success).toBe(true);
        const confirmed = confirmedRegs(DEMO_ID);
        expect(confirmed).toHaveLength(1);
        const docId = confirmed[0]._docId;

        await new Promise((resolve) => setTimeout(resolve, 400));

        const writesBefore = fake.state.writes.length;
        await expectHttpsError(
          reviewerCall('cancelRegistration', reviewerCancelData(docId), { expiresAt }),
          { code: 'permission-denied', message: REVIEWER_DENIED }
        );
        expect(fake.state.writes.length).toBe(writesBefore);
        expect(fake.get(`events/${DEMO_ID}/registrations/${docId}`).status).toBe('confirmed');
      } catch (error) {
        error.message = `round ${round}: ${error.message}`;
        throw error;
      }
    }
  }, 30000 * REPEAT);

  test('報名→取消→再報名循環 3 次：每次 current 與鎖一致，最後三筆皆 cancelled', async () => {
    for (let round = 0; round < REPEAT; round += 1) {
      try {
        setup({ [DEMO_PATH]: demoEvent() });

        for (let i = 0; i < 3; i += 1) {
          const regResult = await reviewerCall(
            'registerForEvent',
            reviewerRegisterData({ requestId: `rv-cycle-${i}` })
          );
          expect(regResult.success).toBe(true);
          expect(fake.get(DEMO_PATH).current).toBe(1);
          expect(fake.has(lockPath(REVIEWER_UID))).toBe(true);

          const confirmed = confirmedRegs(DEMO_ID);
          expect(confirmed).toHaveLength(1);
          const cancelResult = await reviewerCall(
            'cancelRegistration',
            reviewerCancelData(confirmed[0]._docId)
          );
          expect(cancelResult.success).toBe(true);
          expect(fake.get(DEMO_PATH).current).toBe(0);
          expect(fake.has(lockPath(REVIEWER_UID))).toBe(false);
        }

        const all = regsOf(DEMO_ID);
        expect(all).toHaveLength(3);
        expect(all.every((item) => item.status === 'cancelled')).toBe(true);
      } catch (error) {
        error.message = `round ${round}: ${error.message}`;
        throw error;
      }
    }
  }, 30000 * REPEAT);

  test('一般帳號同時對普通活動報名：兩邊都成功且各自只有自己的報名', async () => {
    for (let round = 0; round < REPEAT; round += 1) {
      try {
        setup({
          [`events/${EVENT_ID}`]: event({ max: 10 }),
          [DEMO_PATH]: demoEvent(),
        });

        const [demoResult, normalResult] = await Promise.all([
          reviewerCall('registerForEvent', reviewerRegisterData()),
          normalRegister(U_SELF, normalPayload(U_SELF, EVENT_ID)),
        ]);

        expect(demoResult.success).toBe(true);
        expect(normalResult.success).toBe(true);

        expect(fake.get(`events/${EVENT_ID}`).current).toBe(1);
        expect(regsOf(EVENT_ID).map((item) => item.userId)).toEqual([U_SELF]);

        expect(fake.get(DEMO_PATH).current).toBe(1);
        expect(regsOf(DEMO_ID).map((item) => item.userId)).toEqual([REVIEWER_UID]);
      } catch (error) {
        error.message = `round ${round}: ${error.message}`;
        throw error;
      }
    }
  }, 30000 * REPEAT);
});

describe('D2：審查帳號後置操作只留稽核', () => {
  const FORBIDDEN_PREFIXES = [
    `users/${REVIEWER_UID}/inbox/`,
    'messages/',
    'webPushQueue/',
    'linePushQueue/',
    'expLogs/',
    '_expDedupe/',
    'operationLogs/',
  ];

  function newPathsSince(seedPaths) {
    return fake.paths().filter((path) => (
      !seedPaths.has(path)
      && !path.startsWith('events/')
      && !path.startsWith('_regDedupe/')
    ));
  }

  function expectNoPostOpPaths(paths) {
    expect(
      paths.filter((path) => FORBIDDEN_PREFIXES.some((prefix) => path.startsWith(prefix)))
    ).toEqual([]);
  }

  test('審查帳號報名示範活動成功後，只新增一筆稽核，略過通知與 EXP', async () => {
    setup({ [DEMO_PATH]: demoEvent() });
    const seedPaths = new Set(fake.paths());

    const result = await reviewerCall('registerForEvent', reviewerRegisterData());
    expect(result.success).toBe(true);

    const added = newPathsSince(seedPaths);
    expect(added).toHaveLength(1);
    expect(added[0].startsWith('auditLogsByDay/')).toBe(true);
    expect(fake.get(added[0]).action).toBe('event_signup');
    expect(fake.get(`users/${REVIEWER_UID}`).exp).toBe(100);
    expectNoPostOpPaths(added);
  });

  test('審查帳號取消示範活動報名後，同樣只新增一筆稽核，略過通知與 EXP', async () => {
    setup({ [DEMO_PATH]: demoEvent() });

    await reviewerCall('registerForEvent', reviewerRegisterData());
    const confirmed = confirmedRegs(DEMO_ID);
    expect(confirmed).toHaveLength(1);

    const seedPaths = new Set(fake.paths());
    const result = await reviewerCall('cancelRegistration', reviewerCancelData(confirmed[0]._docId));
    expect(result.success).toBe(true);

    const added = newPathsSince(seedPaths);
    expect(added).toHaveLength(1);
    expect(added[0].startsWith('auditLogsByDay/')).toBe(true);
    expect(fake.get(added[0]).action).toBe('event_cancel_signup');
    expect(fake.get(`users/${REVIEWER_UID}`).exp).toBe(100);
    expectNoPostOpPaths(added);
  });

  test('審查帳號臨時取消記點也略過：使用者文件不變、無統計、僅一筆稽核', async () => {
    setup({
      [DEMO_PATH]: demoEvent({
        date: taipeiEventDate(Date.now() + 90 * 60 * 1000, '23:59'),
        current: 1,
        realCurrent: 1,
      }),
    });
    seedRegistrationWithActivity(DEMO_ID, 'rv1', REVIEWER_UID, 'confirmed', {
      registeredAt: new FakeTimestamp(1000),
    });
    seedLock(REVIEWER_UID, { eventId: DEMO_ID, registrationId: 'rv1' });

    const reviewerBefore = JSON.parse(JSON.stringify(fake.get(`users/${REVIEWER_UID}`)));
    const seedPaths = new Set(fake.paths());

    const result = await reviewerCall('cancelRegistration', reviewerCancelData('rv1'));
    expect(result.success).toBe(true);
    // PM 審後補：確認真的走到臨時取消判定（交易內標記），證明略過的是後置記點
    expect(result.lateCancelMarked).toBe(true);

    expect(fake.get(`users/${REVIEWER_UID}`)).toEqual(reviewerBefore);
    expect(fake.paths().some((path) => path.startsWith('userAttendanceStats/'))).toBe(false);

    const added = newPathsSince(seedPaths);
    expect(added).toHaveLength(1);
    expect(added[0].startsWith('auditLogsByDay/')).toBe(true);
  });

  test('對照組：一般使用者報名成功後，新路徑含站內信與 EXP 紀錄', async () => {
    setup({ [`events/${EVENT_ID}`]: event({ max: 10 }) });
    const seedPaths = new Set(fake.paths());

    const result = await normalRegister(U_SELF, normalPayload(U_SELF));
    expect(result.success).toBe(true);

    const added = newPathsSince(seedPaths);
    expect(added.some((path) => path.startsWith(`users/${U_SELF}/inbox/`))).toBe(true);
    expect(added.some((path) => path.startsWith('expLogs/'))).toBe(true);
  });

  test('3 次連續報名→取消後，稽核新增 6 筆、EXP 仍 100、通知與 EXP 後置路徑 0 筆', async () => {
    setup({ [DEMO_PATH]: demoEvent() });
    const seedPaths = new Set(fake.paths());

    for (let i = 0; i < 3; i += 1) {
      const regResult = await reviewerCall(
        'registerForEvent',
        reviewerRegisterData({ requestId: `rv-d2-${i}` })
      );
      expect(regResult.success).toBe(true);

      const confirmed = confirmedRegs(DEMO_ID);
      expect(confirmed).toHaveLength(1);

      const cancelResult = await reviewerCall(
        'cancelRegistration',
        reviewerCancelData(confirmed[0]._docId)
      );
      expect(cancelResult.success).toBe(true);
    }

    const added = newPathsSince(seedPaths);
    expect(added.filter((path) => path.startsWith('auditLogsByDay/'))).toHaveLength(6);
    expect(fake.get(`users/${REVIEWER_UID}`).exp).toBe(100);
    expectNoPostOpPaths(added);
  });
});
