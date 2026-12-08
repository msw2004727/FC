/**
 * 12-08 俱樂部加入開關 G2：teams/{teamId}.joinGate 只經 Callable clubJoinGate（Admin SDK）寫，非管理員一律不得直寫；
 * canManageAnyTeam() 仍可直寫整份文件（既有設計）。
 * 邀請連結子集合 clubInvites、clubInviteMeta 沒有 match（預設拒絕），本檔鎖住登入者讀寫一律被拒。
 */
const { assertFails, assertSucceeds } = require('@firebase/rules-unit-testing');
const {
  doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc, collection,
  serverTimestamp, deleteField, Timestamp,
} = require('firebase/firestore');
const { profile, harness } = require('./t090a-fixtures');
jest.setTimeout(30000);
const h = harness('club-join-gate');

const ID = 'tm_jg_club';
const CAPTAIN = 'jg_captain';
const LEADER = 'jg_leader';
const COACH = 'jg_coach';
const MEMBER = 'jg_member';
const OUTSIDER = 'jg_outsider';

const gate = (inviteOnly, gen) => ({ inviteOnly, gen, updatedAt: Timestamp.fromMillis(1765000000000) });
const write = (patch, uid) => updateDoc(doc(h.db(uid), 'teams', ID), patch);
const seedTeam = (extra = {}) => h.seed('teams', ID, {
  id: ID, name: 'Join gate club', captainUid: CAPTAIN, creatorUid: CAPTAIN,
  leaderUids: [LEADER], coachUids: [COACH], coaches: [COACH], members: 4,
  ...extra,
});

beforeEach(async () => {
  for (const uid of [CAPTAIN, LEADER, COACH, OUTSIDER]) await h.seed('users', uid, profile(uid));
  await h.seed('users', MEMBER, profile(MEMBER, { teamId: ID, teamIds: [ID] }));
  await seedTeam();
});

describe('非管理員直寫 joinGate 一律被拒', () => {
  test.each([
    ['主席', CAPTAIN],
    ['經理', LEADER],
    ['教練', COACH],
    ['成員', MEMBER],
  ])('%s 新增 joinGate 被拒', async (_label, uid) => {
    await assertFails(write({ joinGate: gate(true, 1), updatedAt: serverTimestamp() }, uid));
  });

  test('主席把 joinGate 夾在一般欄位（名稱）裡一起送被拒', async () => {
    await assertFails(write({ name: 'Renamed', joinGate: gate(true, 1), updatedAt: serverTimestamp() }, CAPTAIN));
  });

  test('經理、教練把 joinGate 夾在本來可改的欄位（members、feed）裡被拒', async () => {
    await assertFails(write({ members: 5, joinGate: gate(true, 1), updatedAt: serverTimestamp() }, LEADER));
    await assertFails(write({ feed: [], joinGate: gate(true, 1), updatedAt: serverTimestamp() }, COACH));
  });

  test('成員把 joinGate 夾在 members 裡被拒', async () => {
    await assertFails(write({ members: 5, joinGate: gate(true, 1), updatedAt: serverTimestamp() }, MEMBER));
  });

  test('已有 joinGate 時，主席改值、刪除都被拒', async () => {
    await seedTeam({ joinGate: gate(true, 3) });
    await assertFails(write({ joinGate: gate(false, 3) }, CAPTAIN));
    await assertFails(write({ joinGate: gate(true, 2) }, CAPTAIN));
    await assertFails(write({ joinGate: deleteField() }, CAPTAIN));
  });

  test('沒有主席的舊俱樂部，建立者（creatorUid）直寫 joinGate 被拒', async () => {
    await h.seed('teams', ID, {
      id: ID, name: 'Legacy no captain', creatorUid: CAPTAIN, ownerUid: CAPTAIN,
      leaderUids: [LEADER], coachUids: [COACH], members: 4,
    });
    await assertFails(write({ joinGate: gate(true, 1) }, CAPTAIN));
  });

  test('局外登入者用 viewCount +1 夾帶 joinGate 被拒', async () => {
    await assertFails(write({ viewCount: 1, joinGate: gate(true, 1) }, OUTSIDER));
  });
});

describe('管理員（canManageAnyTeam）仍可直寫 joinGate', () => {
  test.each([
    ['team.manage_all 授權', 'manager'],
    ['admin 角色（rolePermissions 含 team.manage_all）', 'admin'],
    ['super_admin', 'super'],
  ])('%s 新增、改值、刪除都可以', async (_label, uid) => {
    await assertSucceeds(write({ joinGate: gate(true, 1), updatedAt: serverTimestamp() }, uid));
    await assertSucceeds(write({ joinGate: gate(false, 2) }, uid));
    await assertSucceeds(write({ joinGate: deleteField() }, uid));
  });
});

describe('已有 joinGate 的俱樂部，不碰 joinGate 的既有更新照常', () => {
  beforeEach(async () => { await seedTeam({ joinGate: gate(true, 2) }); });

  test('主席改名稱與簡介可以', async () => {
    await assertSucceeds(write({ name: 'Renamed', bio: 'New bio', updatedAt: serverTimestamp() }, CAPTAIN));
  });

  test('主席帶著不變的 joinGate 一起送也可以（affectedKeys 不含 joinGate）', async () => {
    await assertSucceeds(write({ name: 'Renamed', joinGate: gate(true, 2) }, CAPTAIN));
  });

  test('教練改 members 可以', async () => {
    await assertSucceeds(write({ members: 5, updatedAt: serverTimestamp() }, COACH));
  });

  test('成員改 members 可以', async () => {
    await assertSucceeds(write({ members: 5, updatedAt: serverTimestamp() }, MEMBER));
  });
});

describe('clubInvites、clubInviteMeta 用戶端一律被拒', () => {
  const IV_ID = 'AbCdEfGhIjKlMnOpQrSt';
  const inviteData = () => ({
    status: 'open', gateGen: 1, days: 7, expiresAtMs: 1765600000000,
    expireAt: Timestamp.fromMillis(1766200000000), createdAtMs: 1765000000000, createdByUid: CAPTAIN,
  });
  const metaData = () => ({ open: [{ ivId: IV_ID, expiresAtMs: 1765600000000 }], dailyDate: '2026-12-08', dailyCount: 1 });

  beforeEach(async () => {
    await h.seed(`teams/${ID}/clubInvites`, IV_ID, inviteData());
    await h.seed(`teams/${ID}/clubInviteMeta`, 'main', metaData());
  });

  test.each([
    ['訪客', null],
    ['成員', MEMBER],
    ['教練', COACH],
    ['經理', LEADER],
    ['主席', CAPTAIN],
    ['team.manage_all 授權', 'manager'],
    ['admin', 'admin'],
    ['super_admin', 'super'],
  ])('%s 對 clubInvites／clubInviteMeta 的 get、list、create、update、delete 都被拒', async (_label, uid) => {
    const db = uid ? h.db(uid) : h.guest();
    const ivRef = doc(db, 'teams', ID, 'clubInvites', IV_ID);
    const metaRef = doc(db, 'teams', ID, 'clubInviteMeta', 'main');
    await assertFails(getDoc(ivRef));
    await assertFails(getDocs(collection(db, 'teams', ID, 'clubInvites')));
    await assertFails(setDoc(doc(db, 'teams', ID, 'clubInvites', 'NewInviteId000000000'), inviteData()));
    await assertFails(updateDoc(ivRef, { status: 'revoked' }));
    await assertFails(deleteDoc(ivRef));
    await assertFails(getDoc(metaRef));
    await assertFails(getDocs(collection(db, 'teams', ID, 'clubInviteMeta')));
    await assertFails(setDoc(metaRef, metaData()));
    await assertFails(updateDoc(metaRef, { dailyCount: 2 }));
    await assertFails(deleteDoc(metaRef));
  });
});
