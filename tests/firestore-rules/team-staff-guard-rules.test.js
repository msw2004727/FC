/** T-090i: team owners cannot list non-members as staff; manage_all is unchanged.
 * D1（顧問 §3.1388）：擁有者不能單獨開關教學，只能隨分類一起改；eduSettings／isTeaching／educationTag 仍只限管理員。
 * 12-07 俱樂部統一：legacy／managed 擁有者也受同一組限制，type 'education' 對所有俱樂部開放（取代原「legacy 不受影響」與「自建不得改教學分類」）。 */
const { assertFails, assertSucceeds } = require('@firebase/rules-unit-testing');
const { doc, updateDoc, setDoc, serverTimestamp, arrayUnion } = require('firebase/firestore');
const { DEFAULTS, team, profile, harness } = require('./t090a-fixtures');
jest.setTimeout(30000);
const h = harness('staffguard');
const ID = 'tm_staffguard';
const write = (patch, uid = 'owner') => updateDoc(doc(h.db(uid), 'teams', ID), patch);
const seedUserCreated = (extra = {}) => h.seed('teams', ID, team({ ...DEFAULTS, id: ID, ownerUid: 'owner', coachUids: ['coach'], leaderUids: ['captain'], leaderUid: 'captain', ...extra }));
const seedLegacy = (extra = {}) => h.seed('teams', ID, { id: ID, name: 'Legacy', captainUid: 'owner', creatorUid: 'owner', coachUids: ['coach'], leaderUids: ['captain'], leaderUid: 'captain', ...extra });
// B buildMemberRoleUpdates shape (one person per write, appended at the end).
const asCoach = (uids) => ({ coachUids: uids, coaches: uids, coachNames: uids, updatedAt: serverTimestamp() });
const asLeader = (uids) => ({ leaderUids: uids, leaders: uids, leaderNames: uids, leaderUid: uids[0] || null, leader: uids[0] || '', updatedAt: serverTimestamp() });

beforeEach(async () => {
  await seedUserCreated();
  await h.seed('users', 'member', profile('member', { teamId: ID, teamIds: [ID] }));
  await h.seed('users', 'member2', profile('member2', { teamIds: ['tm_elsewhere', ID] }));
  await h.seed('users', 'outsider', profile('outsider', { teamId: 'tm_elsewhere', teamIds: ['tm_elsewhere'] }));
});

describe('T-090i user-created staff assignment needs membership', () => {
  test.each([
    ['coachUids', () => asCoach(['coach', 'outsider'])],
    ['leaderUids', () => asLeader(['captain', 'outsider'])],
    ['leaderUid', () => ({ leaderUid: 'outsider' })],
    ['coachUids via arrayUnion', () => ({ coachUids: arrayUnion('outsider') })],
    ['coachUids with an unknown uid', () => asCoach(['coach', 'ghost'])],
  ])('owner cannot list a non-member via %s', async (_label, patch) => {
    await assertFails(write(patch()));
  });

  test.each([
    ['coach (teamId)', () => asCoach(['coach', 'member'])],
    ['coach (teamIds only)', () => asCoach(['coach', 'member2'])],
    ['leader', () => asLeader(['captain', 'member'])],
    ['coach via arrayUnion', () => ({ coachUids: arrayUnion('member') })],
  ])('owner can promote an existing member as %s', async (_label, patch) => {
    await assertSucceeds(write(patch()));
  });

  test('two new staff in one write are rejected even if both are members', async () => {
    await assertFails(write(asCoach(['coach', 'member', 'member2'])));
    await assertSucceeds(write(asCoach(['coach', 'member'])));
    await assertSucceeds(write(asCoach(['coach', 'member', 'member2'])));
  });

  test('a non-member slipped in alongside a member at the tail is rejected', async () => {
    await assertFails(write(asCoach(['outsider', 'coach', 'member'])));
  });

  test('owner may list themselves, keep, reorder, move between existing staff, or remove', async () => {
    await assertSucceeds(write(asCoach(['coach', 'owner'])));
    await assertSucceeds(write({ name: 'Basic edit', coachUids: ['coach', 'owner'] }));
    await assertSucceeds(write({ ...asCoach(['owner', 'coach']), ...asLeader(['captain']) }));
    await assertSucceeds(write({ ...asCoach(['owner']), ...asLeader(['captain', 'coach']) }));
    await assertSucceeds(write({ ...asCoach([]), ...asLeader([]) }));
  });

  test('a non-member inserted at the head while the tail is an existing staff member is rejected', async () => {
    await seedUserCreated({ coachUids: ['member'] });
    await assertFails(write(asCoach(['outsider', 'member'])));
  });

  test('removing a member from teamIds before assignment blocks the assignment', async () => {
    await h.seed('users', 'member', profile('member', { teamId: null, teamIds: [] }));
    await assertFails(write(asCoach(['coach', 'member'])));
  });

  test('outsider cannot self-assign as staff on someone else\'s team', async () => {
    await assertFails(write(asCoach(['coach', 'outsider']), 'outsider'));
  });

  test('staff still cannot touch staff UID fields', async () => {
    await assertFails(write(asCoach(['coach', 'member']), 'coach'));
    await assertFails(write(asLeader(['captain', 'member']), 'captain'));
  });

  // 第 3 批 Opus 逐行審 P3-2：isUserCreatedStaffChangeSafe 的新增名單排除本人，且本批起套用到所有俱樂部；
  // 鎖定「幹部不能自升、非現任主席的舊建立者不能自加」，日後放寬幹部白名單時才會被抓到。
  test('coach cannot add themselves to leaderUids; leader cannot add themselves to coachUids', async () => {
    await assertFails(write(asLeader(['captain', 'coach']), 'coach'));
    await assertFails(write(asCoach(['coach', 'captain']), 'captain'));
  });
  test('legacy team: creator who is no longer the current captain cannot add themselves as staff', async () => {
    await seedLegacy({ creatorUid: 'oldcreator', ownerUid: 'oldcreator' });
    await assertFails(write(asCoach(['coach', 'oldcreator']), 'oldcreator'));
    await assertFails(write(asLeader(['captain', 'oldcreator']), 'oldcreator'));
  });

  test('non-list staff values are rejected', async () => {
    await assertFails(write({ coachUids: 'member' }));
    await assertFails(write({ leaderUids: null }));
  });
});

describe('T-090i user-created teaching lock', () => {
  test.each([
    // 12-07 俱樂部統一：單獨改 type 'education' 已開放，該案例移到下方 assertSucceeds（取代原 assertFails）。
    ['teachingEnabled true', { teachingEnabled: true }],
    ['eduSettings', { eduSettings: { teachingEnabled: true } }],
    ['isTeaching', { isTeaching: true }],
    ['educationTag', { educationTag: true }],
    ['A category save', { type: 'education', teachingEnabled: true, eduSettings: { teachingEnabled: true } }],
  ])('owner cannot switch on %s', async (_label, patch) => {
    await assertFails(write({ ...patch, updatedAt: serverTimestamp() }));
  });

  test('owner may pick the education category label alone', async () => {
    // 12-07 俱樂部統一：教學分類標籤對所有俱樂部開放（取代原「owner cannot switch on type education」）。
    await assertSucceeds(write({ type: 'education', updatedAt: serverTimestamp() }));
  });

  test('owner can still pick non-teaching categories', async () => {
    await assertSucceeds(write({ type: 'competitive', teachingEnabled: false, updatedAt: serverTimestamp() }));
    await assertSucceeds(write({ type: 'leisure' }));
    await assertSucceeds(write({ type: 'none' }));
  });
});

describe('T-090i staff guard: legacy／managed owners follow the same rules, global managers unaffected', () => {
  test('legacy owner cannot list a non-member or switch on teaching', async () => {
    await seedLegacy();
    // 12-07 俱樂部統一：官方擁有者同受職員成員檢查與教學鎖（取代原 legacy 三筆 assertSucceeds）。
    await assertFails(write(asCoach(['coach', 'outsider', 'ghost'])));
    await assertFails(write(asLeader(['outsider'])));
    await assertFails(write({ type: 'education', teachingEnabled: true, eduSettings: { teachingEnabled: true } }));
    await assertSucceeds(write({ type: 'education' }));
  });

  test('managed marker behaves the same as user-created', async () => {
    await seedLegacy({ createdVia: 'managed' });
    // 12-07 俱樂部統一：同上（取代原 managed 兩筆 assertSucceeds）。
    await assertFails(write(asCoach(['coach', 'outsider'])));
    // D1：teachingEnabled 須不變，或這次有改 type、且改前或改後有一邊是 education 時等於改後 type == 'education'（顧問 §3.1388，取代 §3.1385）；這筆是 competitive→education 送 true，放行。eduSettings 仍只限管理員。
    await assertSucceeds(write({ type: 'education', teachingEnabled: true }));
    await assertFails(write({ type: 'education', teachingEnabled: true, eduSettings: { teachingEnabled: true } }));
  });

  test.each(['admin', 'super', 'manager'])('%s may still assign anyone and enable teaching on a user-created team', async uid => {
    await assertSucceeds(write(asCoach(['coach', 'outsider', 'ghost']), uid));
    await assertSucceeds(write({ leaderUid: 'outsider', type: 'education', teachingEnabled: true }, uid));
  });

  test('team.create alone grants no bypass', async () => {
    await assertFails(write(asCoach(['coach', 'outsider']), 'granted'));
  });

  test('user-created basic edit still works with unchanged staff fields in the payload', async () => {
    await assertSucceeds(write({ name: 'Edited', coachUids: ['coach'], leaderUids: ['captain'], leaderUid: 'captain', updatedAt: serverTimestamp() }));
  });

  test('setDoc replacement keeping provenance follows the same staff guard', async () => {
    const current = team({ ...DEFAULTS, id: ID, ownerUid: 'owner', coachUids: ['coach'], leaderUids: ['captain'], leaderUid: 'captain' });
    await h.seed('teams', ID, current);
    await assertFails(setDoc(doc(h.db(), 'teams', ID), { ...current, coachUids: ['coach', 'outsider'] }));
    await assertSucceeds(setDoc(doc(h.db(), 'teams', ID), { ...current, coachUids: ['coach', 'member'] }));
  });
});
