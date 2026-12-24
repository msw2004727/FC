/**
 * 報名資料門檻「活動需要才問」：
 * 1) 純函式 evaluateSignupProfile 對共用矩陣（tests/fixtures/signup-profile-matrix.json，前後端同一份）。
 * 2) 直接跑 functions/index.js 真正的 registerForEvent handler（假 Firestore）。
 */

const registrationGuards = require('../../functions/registration-guards');
const matrix = require('../fixtures/signup-profile-matrix.json');
const { createFakeFirestore, loadFunctionsIndex } = require('./registration-callable-harness');

const { evaluateSignupProfile } = registrationGuards;

const U_SELF = `U${'1'.repeat(32)}`;
const U_OTHER = `U${'2'.repeat(32)}`;
const EVENT_ID = 'ce_1800000000000_abc';
const AGREED_AT = '2026-05-19T12:00:00.000Z';

describe('共用矩陣：evaluateSignupProfile', () => {
  const tableCases = matrix.table.flatMap((row) => [
    ...Object.entries(row.self).map(([eventKey, missing]) => [row.user, eventKey, true, missing]),
    ...Object.keys(matrix.events).map((eventKey) => [row.user, eventKey, false, row.companionOnly]),
  ]);

  test('矩陣涵蓋所有使用者與活動組合', () => {
    expect(matrix.table.map((row) => row.user).sort()).toEqual(Object.keys(matrix.users).sort());
    matrix.table.forEach((row) => expect(Object.keys(row.self).sort()).toEqual(Object.keys(matrix.events).sort()));
    expect(tableCases).toHaveLength(16 * 4 * 2);
  });

  test.each(tableCases)('%s／活動 %s／含本人 %s → %j', (userKey, eventKey, includesSelf, missing) => {
    expect(evaluateSignupProfile({
      userData: matrix.users[userKey],
      event: matrix.events[eventKey],
      includesSelf,
    })).toEqual({ missing });
  });

  test.each(matrix.edgeCases.map((c) => [c.name, c]))('邊界：%s', (_name, c) => {
    expect(evaluateSignupProfile({ userData: c.userData, event: c.event, includesSelf: c.includesSelf }))
      .toEqual({ missing: c.missing });
  });
});

let fn;
let internals;
let harness;
let fake;

beforeAll(() => {
  const loaded = loadFunctionsIndex({ exposeInternals: ['normalizeBinaryGenderForRegistration'] });
  fn = loaded.exports;
  internals = loaded.exports.__internals;
  harness = loaded.harness;
});

beforeEach(() => {
  jest.spyOn(console, 'info').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
  harness.logs.length = 0;
});

test('性別條件的認定與 index.js 的性別限制判斷一致', () => {
  const values = ['男', '女', ' 男 ', 'male', 'MALE', 'm', 'female', 'F', '其他', '不限', 'any', '', '   ', null, undefined, 1, true,
    `男${' '.repeat(30)}x`];
  values.forEach((value) => {
    const restricted = !!internals.normalizeBinaryGenderForRegistration(value);
    const { missing } = evaluateSignupProfile({
      userData: { termsAcceptedAt: AGREED_AT, privacyAcceptedAt: AGREED_AT },
      event: { genderRestrictionEnabled: true, allowedGender: value },
      includesSelf: true,
    });
    expect({ value, missing }).toEqual({ value, missing: restricted ? ['gender'] : [] });
  });
});

const consented = { termsAcceptedAt: AGREED_AT, privacyAcceptedAt: AGREED_AT };
const legacy = { gender: '男', birthday: '1990-01-01', region: '台北市' };

function user(uid, profile) {
  return { uid, lineUserId: uid, name: 'tester', displayName: 'tester', role: 'user', exp: 100, ...profile };
}

function setup(profile, eventExtra = {}, seed = {}) {
  fake = createFakeFirestore({
    ...(profile === null ? {} : { [`users/${U_SELF}`]: user(U_SELF, profile) }),
    [`users/${U_OTHER}`]: user(U_OTHER, legacy),
    [`events/${EVENT_ID}`]: {
      id: EVENT_ID, title: 'gate event', date: '2099/06/15 10:00~12:00', location: 'field', type: 'play',
      status: 'open', max: 5, current: 0, waitlist: 0, participants: [], waitlistNames: [], ...eventExtra,
    },
    ...seed,
  });
  harness.current = fake;
}

const selfOnly = [{ userId: U_SELF, userName: 'tester' }];
const companionOnly = [{ userId: U_SELF, userName: 'tester', companionId: 'comp_1', companionName: 'friend' }];

function register(participants = selfOnly) {
  return fn.registerForEvent({ auth: { uid: U_SELF, token: {} }, data: { eventId: EVENT_ID, participants } });
}

async function expectRejected(promise, message) {
  const error = await promise.then(() => null, (e) => e);
  expect(error && { code: error.code, message: error.message }).toEqual({ code: 'failed-precondition', message });
  expect(fake.state.writes).toEqual([]);
  return error;
}

// 被擋下時回傳錯誤訊息，讓失敗以比對呈現。
const outcome = (promise) => promise.then((result) => result.registrations.map((r) => r.status), (error) => error.message);

describe('registerForEvent：基本門檻', () => {
  test('沒有同意紀錄、三欄也不齊 → PROFILE_INCOMPLETE，不帶多餘細節', async () => {
    setup({ gender: '男', birthday: '1990-01-01' });
    const error = await expectRejected(register(), 'PROFILE_INCOMPLETE');
    expect(error.details).toBeUndefined();
  });

  test.each([
    ['只有條款同意時間', { termsAcceptedAt: AGREED_AT }],
    ['只有隱私權同意時間', { privacyAcceptedAt: AGREED_AT }],
  ])('%s → PROFILE_INCOMPLETE', async (_label, profile) => {
    setup(profile);
    await expectRejected(register(), 'PROFILE_INCOMPLETE');
  });

  test('已同意、性別生日地區都空，活動沒有條件 → 可報名', async () => {
    setup(consented);
    expect(await outcome(register())).toEqual(['confirmed']);
  });

  test('已同意、地區空，性別與年齡限制都符合 → 可報名', async () => {
    setup({ ...consented, gender: '男', birthday: '1990-01-01' }, { genderRestrictionEnabled: true, allowedGender: '男', minAge: 18 });
    expect(await outcome(register())).toEqual(['confirmed']);
  });

  test('已同意、資料空，活動額滿 → 進候補', async () => {
    setup(consented, { max: 1, current: 1 }, {
      [`events/${EVENT_ID}/registrations/r1`]: {
        id: 'reg_r1', eventId: EVENT_ID, userId: U_OTHER, userName: 'other', participantType: 'self',
        companionId: null, status: 'confirmed', promotionOrder: 0, registeredAt: AGREED_AT,
      },
    });
    expect(await outcome(register())).toEqual(['waitlisted']);
  });

  test('沒有會員文件：這一關不擋（照原本判斷）', async () => {
    setup(null);
    expect(await outcome(register())).toEqual(['confirmed']);
  });
});

describe('registerForEvent：活動條件', () => {
  test('限男活動、性別沒填 → PROFILE_INCOMPLETE', async () => {
    setup(consented, { genderRestrictionEnabled: true, allowedGender: '男' });
    await expectRejected(register(), 'PROFILE_INCOMPLETE');
  });

  test('有年齡限制、生日沒填 → PROFILE_INCOMPLETE', async () => {
    setup(consented, { minAge: 18 });
    await expectRejected(register(), 'PROFILE_INCOMPLETE');
  });

  test.each(['男', '女'])('性別填「其他」遇到限%s → 照舊 GENDER_RESTRICTED', async (allowedGender) => {
    setup({ ...consented, gender: '其他' }, { genderRestrictionEnabled: true, allowedGender });
    await expectRejected(register(), 'GENDER_RESTRICTED');
  });

  test('性別不符 → 照舊 GENDER_RESTRICTED', async () => {
    setup({ ...consented, gender: '女' }, { genderRestrictionEnabled: true, allowedGender: '男' });
    await expectRejected(register(), 'GENDER_RESTRICTED');
  });

  test('限制的性別值認不得＝沒有限制，性別空可報名', async () => {
    setup(consented, { genderRestrictionEnabled: true, allowedGender: '不限' });
    expect(await outcome(register())).toEqual(['confirmed']);
  });

  test('只幫夥伴報名：不看本人的性別與生日', async () => {
    setup(consented, { genderRestrictionEnabled: true, allowedGender: '男', minAge: 18 });
    expect(await outcome(register(companionOnly))).toEqual(['confirmed']);
  });

  test('只幫夥伴報名：仍看呼叫者的基本門檻', async () => {
    setup({ gender: '男' });
    await expectRejected(register(companionOnly), 'PROFILE_INCOMPLETE');
  });

  test('本人加夥伴：本人缺性別 → 整批擋下', async () => {
    setup(consented, { genderRestrictionEnabled: true, allowedGender: '男' });
    await expectRejected(register([...selfOnly, ...companionOnly]), 'PROFILE_INCOMPLETE');
  });
});

// 三欄齊、沒有同意紀錄的既有會員：以下結果改版前後相同。
describe('既有會員行為不變', () => {
  const male = { genderRestrictionEnabled: true, allowedGender: '男' };
  const female = { genderRestrictionEnabled: true, allowedGender: '女' };

  test.each([
    ['沒有條件', legacy, {}],
    ['限男（男）', legacy, male],
    ['年齡下限符合', legacy, { minAge: 18 }],
    ['限制值認不得', legacy, { genderRestrictionEnabled: true, allowedGender: '不限' }],
  ])('%s → 報名成功', async (_label, profile, eventExtra) => {
    setup(profile, eventExtra);
    expect(await outcome(register())).toEqual(['confirmed']);
  });

  test.each([
    ['限女（男）', legacy, female, 'GENDER_RESTRICTED'],
    ['性別填其他', { ...legacy, gender: '其他' }, male, 'GENDER_RESTRICTED'],
    ['未達年齡', legacy, { minAge: 120 }, '此活動限 120 歲以上報名'],
    ['生日值認不得', { ...legacy, birthday: '1990' }, { minAge: 18 }, '請先補齊生日資料後再報名'],
    ['缺地區', { gender: '男', birthday: '1990-01-01' }, {}, 'PROFILE_INCOMPLETE'],
    ['三欄全空', {}, male, 'PROFILE_INCOMPLETE'],
  ])('%s → 擋下', async (_label, profile, eventExtra, message) => {
    setup(profile, eventExtra);
    await expectRejected(register(), message);
  });
});
