/**
 * 12-08 俱樂部統一 §10.8 一：teams/{teamId}/joinRequests/{applicantUid}（入隊申請集中文件）只由 Functions 寫；
 * 讀：本隊幹部（主席／經理／教練）、canManageAnyTeam()、isAdmin()；申請人只能讀自己那一份。
 * {teamId} 一律是俱樂部文件代號：舊俱樂部的公開代號（teams.id 欄位）與文件代號不同時，幹部讀文件代號路徑要通過。
 */
const { assertFails, assertSucceeds } = require('@firebase/rules-unit-testing');
const {
  doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc,
  collection, query, where, getCountFromServer, Timestamp,
} = require('firebase/firestore');
const { profile, harness } = require('./t090a-fixtures');
jest.setTimeout(30000);
const h = harness('join-requests');

const ID = 'tm_jr_club';
const OTHER_ID = 'tm_jr_other_club';
// 舊俱樂部：文件代號與公開代號刻意不同。
const LEGACY_DOC_ID = 'tm_jr_legacy_doc';
const LEGACY_PUBLIC_ID = 'TM_JR_LEGACY_PUBLIC';

const CAPTAIN = 'jr_captain';
const LEADER = 'jr_leader';
const COACH = 'jr_coach';
const MEMBER = 'jr_member';
const APPLICANT = 'jr_applicant';
const APPLICANT2 = 'jr_applicant2';
const OTHER_STAFF = 'jr_other_staff';

const reqData = (applicantUid, status = 'pending') => ({
  applicantUid,
  groupId: 'grp_' + applicantUid,
  previousGroupIds: [],
  deliveredTo: [CAPTAIN],
  status,
  requestedAt: Timestamp.fromMillis(1765000000000),
  reviewedAt: null,
  reviewerName: null,
  expiresAt: null,
});

const reqRef = (db, uid, teamId = ID) => doc(db, 'teams', teamId, 'joinRequests', uid);
const pendingQuery = (db, teamId = ID) =>
  query(collection(db, 'teams', teamId, 'joinRequests'), where('status', '==', 'pending'));

beforeEach(async () => {
  // 一律用一般 user 角色，確保「本隊幹部」是靠俱樂部文件欄位通過，不是靠全站角色。
  for (const uid of [CAPTAIN, LEADER, COACH, APPLICANT, APPLICANT2, OTHER_STAFF]) {
    await h.seed('users', uid, profile(uid));
  }
  await h.seed('users', MEMBER, profile(MEMBER, { teamId: ID, teamIds: [ID] }));
  await h.seed('teams', ID, {
    id: ID, name: 'Join request club', captainUid: CAPTAIN, creatorUid: CAPTAIN,
    leaderUids: [LEADER], coachUids: [COACH], members: 4,
  });
  await h.seed('teams', OTHER_ID, {
    id: OTHER_ID, name: 'Other club', captainUid: OTHER_STAFF, creatorUid: OTHER_STAFF,
    leaderUids: [], coachUids: [], members: 1,
  });
  await h.seed(`teams/${ID}/joinRequests`, APPLICANT, reqData(APPLICANT));
  await h.seed(`teams/${ID}/joinRequests`, APPLICANT2, reqData(APPLICANT2));
  await h.seed(`teams/${ID}/joinRequests`, 'jr_rejected', reqData('jr_rejected', 'rejected'));
});

describe('讀取：拒絕的身分', () => {
  test('訪客 get 與 list 被拒', async () => {
    await assertFails(getDoc(reqRef(h.guest(), APPLICANT)));
    await assertFails(getDocs(pendingQuery(h.guest())));
  });

  test('一般成員讀別人的申請被拒', async () => {
    await assertFails(getDoc(reqRef(h.db(MEMBER), APPLICANT)));
  });

  test('一般成員用 where status == pending 列清單與計數被拒', async () => {
    await assertFails(getDocs(pendingQuery(h.db(MEMBER))));
    await assertFails(getCountFromServer(pendingQuery(h.db(MEMBER))));
  });

  test('申請人讀別人的申請被拒', async () => {
    await assertFails(getDoc(reqRef(h.db(APPLICANT), APPLICANT2)));
  });

  test('申請人列整份清單被拒', async () => {
    await assertFails(getDocs(pendingQuery(h.db(APPLICANT))));
  });

  test('別隊幹部 get、list、count 被拒', async () => {
    await assertFails(getDoc(reqRef(h.db(OTHER_STAFF), APPLICANT)));
    await assertFails(getDocs(pendingQuery(h.db(OTHER_STAFF))));
    await assertFails(getCountFromServer(pendingQuery(h.db(OTHER_STAFF))));
  });
});

describe('讀取：允許的身分', () => {
  test('申請人讀自己那一份可以', async () => {
    await assertSucceeds(getDoc(reqRef(h.db(APPLICANT), APPLICANT)));
  });

  test.each([
    ['主席', CAPTAIN],
    ['經理', LEADER],
    ['教練', COACH],
  ])('本隊幹部（%s）get、where status == pending 的 list 與 count 都可以', async (_label, uid) => {
    await assertSucceeds(getDoc(reqRef(h.db(uid), APPLICANT)));
    const snap = await assertSucceeds(getDocs(pendingQuery(h.db(uid))));
    expect(snap.size).toBe(2);
    const count = await assertSucceeds(getCountFromServer(pendingQuery(h.db(uid))));
    expect(count.data().count).toBe(2);
  });

  test.each([
    ['canManageAnyTeam（team.manage_all 授權）', 'manager'],
    ['isAdmin（admin 角色）', 'admin'],
    ['super_admin', 'super'],
  ])('%s get、list、count 都可以', async (_label, uid) => {
    await assertSucceeds(getDoc(reqRef(h.db(uid), APPLICANT)));
    await assertSucceeds(getDocs(pendingQuery(h.db(uid))));
    await assertSucceeds(getCountFromServer(pendingQuery(h.db(uid))));
  });
});

// r1 補測（Opus P3）：fixture 的 rolePermissions/admin 含 team.manage_all，上面的 admin 案例會靠 canManageAnyTeam() 通過；
// 這裡把 admin 角色的權限清單種成空的，單獨證明規則裡的 isAdmin() 這一項有作用。
describe('admin 角色但沒有 team.manage_all（單獨走 isAdmin）', () => {
  beforeEach(async () => {
    await h.seed('rolePermissions', 'admin', { permissions: [] });
  });

  test('前提：此帳號不是 canManageAnyTeam（直改俱樂部管理欄位被拒）', async () => {
    await assertFails(updateDoc(doc(h.db('admin'), 'teams', ID), { pinned: true }));
  });

  test('get、where status == pending 的 list 與 count 都可以', async () => {
    await assertSucceeds(getDoc(reqRef(h.db('admin'), APPLICANT)));
    await assertSucceeds(getDocs(pendingQuery(h.db('admin'))));
    const count = await assertSucceeds(getCountFromServer(pendingQuery(h.db('admin'))));
    expect(count.data().count).toBe(2);
  });
});

// r1 補測（Opus P3）：申請人讀自己只能用 get；用欄位查詢只查自己那一份，Rules 無法由查詢條件證明 {applicantUid} == 自己，實測被拒。
test('申請人用 where applicantUid == 自己 查集中文件被拒（讀自己只能用 get）', async () => {
  await assertFails(getDocs(query(collection(h.db(APPLICANT), 'teams', ID, 'joinRequests'), where('applicantUid', '==', APPLICANT))));
});

describe('公開代號 ≠ 文件代號的舊俱樂部', () => {
  beforeEach(async () => {
    await h.seed('teams', LEGACY_DOC_ID, {
      id: LEGACY_PUBLIC_ID, name: 'Legacy club', captainUid: CAPTAIN, creatorUid: CAPTAIN,
      leaderUids: [LEADER], coachUids: [COACH], members: 3,
    });
    await h.seed(`teams/${LEGACY_DOC_ID}/joinRequests`, 'x', reqData('x'));
  });

  test.each([
    ['主席', CAPTAIN],
    ['經理', LEADER],
    ['教練', COACH],
  ])('本隊幹部（%s）讀 teams/{文件代號}/joinRequests/x 可以，list 與 count 也可以', async (_label, uid) => {
    await assertSucceeds(getDoc(reqRef(h.db(uid), 'x', LEGACY_DOC_ID)));
    await assertSucceeds(getDocs(pendingQuery(h.db(uid), LEGACY_DOC_ID)));
    const count = await assertSucceeds(getCountFromServer(pendingQuery(h.db(uid), LEGACY_DOC_ID)));
    expect(count.data().count).toBe(1);
  });

  test('別隊幹部讀舊俱樂部文件代號路徑被拒', async () => {
    await assertFails(getDoc(reqRef(h.db(OTHER_STAFF), 'x', LEGACY_DOC_ID)));
  });
});

describe('寫入：任何人一律拒絕（只由 Functions 寫）', () => {
  test.each([
    ['訪客', null],
    ['申請人本人', APPLICANT],
    ['一般成員', MEMBER],
    ['主席', CAPTAIN],
    ['經理', LEADER],
    ['教練', COACH],
    ['canManageAnyTeam', 'manager'],
    ['admin', 'admin'],
    ['super_admin', 'super'],
  ])('%s create／update／delete 被拒', async (_label, uid) => {
    const db = uid ? h.db(uid) : h.guest();
    await assertFails(setDoc(reqRef(db, 'jr_new_applicant'), reqData('jr_new_applicant')));
    await assertFails(setDoc(reqRef(db, APPLICANT), reqData(APPLICANT, 'approved')));
    await assertFails(updateDoc(reqRef(db, APPLICANT), { status: 'approved' }));
    await assertFails(deleteDoc(reqRef(db, APPLICANT)));
  });

  test('申請人建立自己那一份也被拒', async () => {
    await assertFails(setDoc(reqRef(h.db('jr_self_new'), 'jr_self_new'), reqData('jr_self_new')));
  });
});
