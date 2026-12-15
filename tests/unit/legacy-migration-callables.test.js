/**
 * 舊遷移 Callable 收尾（顧問 §3.1808 第 3 題）：
 *  - migrateToSubcollections 已從 exports 移除（會把已去識別的子集合文件覆寫回舊內容）。
 *  - migrateUidFields 遇到刪除帳號去識別過的文件一律略過，不用名字回查 uid。
 * 直接跑 functions/index.js 真正的 handler（vm 載入、假 Firestore）。
 */

const { createFakeFirestore, loadFunctionsIndex } = require('./registration-callable-harness');

const U_SUPER = `U${'9'.repeat(32)}`;
const U_ALICE = `U${'a'.repeat(32)}`;
const U_NAMED_LIKE_DELETED = `U${'b'.repeat(32)}`;
const ANON = `anon_${'c'.repeat(32)}`;
const DELETED_NAME = '已刪除的使用者';
const PASSWORD = 'test-sync-password';

let fn;
let harness;
let fake;

beforeAll(() => {
  const loaded = loadFunctionsIndex({
    stubs: { 'firebase-functions/params': { defineSecret: () => ({ value: () => PASSWORD }) } },
  });
  fn = loaded.exports;
  harness = loaded.harness;
});

afterEach(() => {
  harness.logs.length = 0;
});

function user(uid, displayName, extra = {}) {
  return { uid, lineUserId: uid, displayName, name: displayName, role: 'user', ...extra };
}

function seed(extra = {}) {
  fake = createFakeFirestore({
    [`users/${U_SUPER}`]: user(U_SUPER, 'super-x', { role: 'super_admin' }),
    [`users/${U_ALICE}`]: user(U_ALICE, 'Alice'),
    // 真實帳號剛好取了跟固定顯示名一樣的名字：不得被回查到
    [`users/${U_NAMED_LIKE_DELETED}`]: user(U_NAMED_LIKE_DELETED, DELETED_NAME),
    ...extra,
  });
  harness.current = fake;
}

function run(data) {
  return fn.migrateUidFields({ auth: { uid: U_SUPER }, data: { password: PASSWORD, ...data } });
}

test('migrateToSubcollections 已不在匯出清單；migrateUidFields 仍在', () => {
  expect(Object.prototype.hasOwnProperty.call(fn, 'migrateToSubcollections')).toBe(false);
  expect(Object.keys(fn)).not.toContain('migrateToSubcollections');
  expect(typeof fn.migrateUidFields).toBe('function');
});

test('去識別過的文件（uid 是 anon_ 或名字是固定顯示名）一律略過，其他舊資料照常修正', async () => {
  seed({
    // 對照組：舊格式 uid 存名字，照常修正
    'attendanceRecords/a1': { uid: 'Alice', userName: 'Alice', eventId: 'e1' },
    // 去識別後：uid 為匿名值、名字為固定顯示名
    'attendanceRecords/a2': { uid: ANON, userName: DELETED_NAME, eventId: 'e1' },
    // uid 不是匿名值，但名字已是固定顯示名：也不得回查
    'attendanceRecords/a3': { uid: 'Alice', userName: DELETED_NAME, eventId: 'e2' },
    // uid 為匿名值、名字欄位留著可回查的值：仍不得回查
    'activityRecords/r1': { uid: ANON, userName: 'Alice', eventId: 'e1' },
    // 匿名值也不能拿來當名字回查
    'activityRecords/r2': { uid: ANON, eventId: 'e3' },
  });

  const res = await run({ dryRun: false, collection: 'both' });

  expect(fake.get('attendanceRecords/a1').uid).toBe(U_ALICE);
  expect(fake.get('attendanceRecords/a2')).toEqual({ uid: ANON, userName: DELETED_NAME, eventId: 'e1' });
  expect(fake.get('attendanceRecords/a3')).toEqual({ uid: 'Alice', userName: DELETED_NAME, eventId: 'e2' });
  expect(fake.get('activityRecords/r1')).toEqual({ uid: ANON, userName: 'Alice', eventId: 'e1' });
  expect(fake.get('activityRecords/r2')).toEqual({ uid: ANON, eventId: 'e3' });

  expect(res.collections.attendanceRecords).toMatchObject({ fixed: 1, deidentifiedSkipped: 2, unmapped: 0 });
  expect(res.collections.activityRecords).toMatchObject({ fixed: 0, deidentifiedSkipped: 2, unmapped: 0 });
  expect(res.totalFixed).toBe(1);

  // 備份只含修正的那一筆，不含去識別文件
  const backups = fake.paths().filter((p) => p.startsWith('_migrationBackups/'));
  expect(backups).toHaveLength(1);
  expect(JSON.stringify(fake.get(backups[0]))).not.toContain(ANON);
  expect(JSON.stringify(res)).not.toContain(U_NAMED_LIKE_DELETED);
});

test('dry-run 也把去識別文件算成略過，不列入待修或無法映射樣本', async () => {
  seed({
    'attendanceRecords/a2': { uid: ANON, userName: DELETED_NAME, eventId: 'e1' },
  });
  const res = await run({ collection: 'attendanceRecords' });
  expect(res.dryRun).toBe(true);
  expect(res.collections.attendanceRecords).toMatchObject({ fixed: 0, unmapped: 0, deidentifiedSkipped: 1, fixedSamples: [], unmappedSamples: [] });
  expect(fake.get('attendanceRecords/a2').uid).toBe(ANON);
});

describe('UID 健檢：刪除帳號匿名值辨識後略過', () => {
  let internals;
  beforeAll(() => {
    internals = loadFunctionsIndex({
      exposeInternals: [
        'buildRegistrationUidHealthSection',
        'buildActivityRecordUidHealthSection',
        'buildAttendanceUidHealthSection',
        'buildEventProjectionUidHealthSection',
        'buildGenericUidHealthSection',
      ],
    }).exports.__internals;
  });

  function subDoc(col, id, data) {
    return { id, ref: { path: `events/ev1/${col}/${id}`, parent: { parent: { id: 'ev1' } } }, data: () => data };
  }

  function issueTypes(section) {
    return section.issues.map((issue) => issue.type);
  }

  test('報名、活動紀錄、簽到的 anon_ 值不列異常；其他非 LINE UID 仍列 error', () => {
    const reg = internals.buildRegistrationUidHealthSection([
      subDoc('registrations', 'r1', { userId: ANON, status: 'confirmed', eventId: 'ev1' }),
    ]);
    expect(reg.issues).toEqual([]);
    const regBad = internals.buildRegistrationUidHealthSection([
      subDoc('registrations', 'r2', { userId: 'Alice', status: 'confirmed', eventId: 'ev1' }),
    ]);
    expect(issueTypes(regBad)).toContain('invalid_registration_user_id');

    const act = internals.buildActivityRecordUidHealthSection([subDoc('activityRecords', 'a1', { uid: ANON })]);
    expect(act.issues).toEqual([]);
    const actBad = internals.buildActivityRecordUidHealthSection([subDoc('activityRecords', 'a2', { uid: 'Alice' })]);
    expect(issueTypes(actBad)).toContain('invalid_activity_uid');

    const att = internals.buildAttendanceUidHealthSection([subDoc('attendanceRecords', 't1', { uid: ANON, participantType: 'self' })]);
    expect(att.issues).toEqual([]);
    const attBad = internals.buildAttendanceUidHealthSection([subDoc('attendanceRecords', 't2', { uid: 'Alice' })]);
    expect(issueTypes(attBad)).toContain('invalid_attendance_uid');
  });

  test('活動文件委託人與投影名單的 anon_ 值也略過', () => {
    const events = internals.buildGenericUidHealthSection('events', 'events', [
      { id: 'ev1', ref: { path: 'events/ev1' }, data: () => ({ creatorUid: ANON, delegateUids: [ANON, U_ALICE] }) },
    ], ['creatorUid', { field: 'delegateUids', kind: 'array' }]);
    expect(events.issues).toEqual([]);

    const projection = internals.buildEventProjectionUidHealthSection([
      { id: 'p1', ref: { path: 'eventProjections/p1' }, data: () => ({ eventId: 'ev1', participantsWithUid: [{ uid: ANON, name: DELETED_NAME }], waitlistWithUid: [] }) },
    ]);
    expect(projection.issues).toEqual([]);
  });
});