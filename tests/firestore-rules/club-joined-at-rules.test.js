/**
 * 12-08 俱樂部成員加入日期（club-joined-at）：users/{uid}.teamJoinedAtByTeam 只由 Functions（Admin SDK）寫。
 * 本卡不改 firestore.rules；本檔鎖住「現有白名單本來就擋得住」：本人、幹部、coach 以上、admin、入隊審核個別授權、
 * 建立文件都寫不進此欄。super_admin 走黑名單分支（isSafeSuperAdminUserUpdate），可以直寫，與其他非敏感欄位一致（既有信任邊界）。
 * 每組都附「同一個會籍變動不帶日期就會成功」的對照，證明被拒的原因是日期欄位，不是會籍本身。
 */
const { assertFails, assertSucceeds } = require('@firebase/rules-unit-testing');
const { doc, setDoc, updateDoc, deleteField, serverTimestamp, Timestamp } = require('firebase/firestore');
const { profile, harness } = require('./t090a-fixtures');
jest.setTimeout(30000);
const h = harness('club-joined-at');

const ID = 'tm_cja_club';
const TS = Timestamp.fromMillis(1765000000000);
const member = (uid) => doc(h.db(uid), 'users', 'member');
const joinPatch = { teamId: ID, teamName: 'CJA', teamIds: [ID], teamNames: ['CJA'] };

beforeEach(async () => {
  await h.seed('teams', ID, { id: ID, name: 'CJA', captainUid: 'captain', coachUids: ['coach'], leaderUids: [], members: 1 });
  await h.seed('users', 'member', profile('member'));
  await h.seed('userPermissionGrants', 'reviewer', { permissions: ['team.review_join'], enabled: true });
  await h.seed('users', 'reviewer', profile('reviewer'));
});

describe('本人', () => {
  test('單獨寫 teamJoinedAtByTeam（整個 map 或點路徑）被拒', async () => {
    await assertFails(updateDoc(member('member'), { teamJoinedAtByTeam: { [ID]: TS } }));
    await assertFails(updateDoc(member('member'), { [`teamJoinedAtByTeam.${ID}`]: serverTimestamp() }));
  });

  test('退隊時順便刪自己的日期 key 被拒（甲案已知限制：本人退隊不清）；只退隊成功', async () => {
    await h.seed('users', 'member', profile('member', { ...joinPatch, teamJoinedAtByTeam: { [ID]: TS } }));
    const leave = { teamId: null, teamName: null, teamIds: [], teamNames: [] };
    await assertFails(updateDoc(member('member'), { ...leave, [`teamJoinedAtByTeam.${ID}`]: deleteField() }));
    await assertSucceeds(updateDoc(member('member'), leave));
  });

  test('建立自己的 users 文件時帶 teamJoinedAtByTeam 被拒；不帶成功', async () => {
    const ref = doc(h.db('newbie'), 'users', 'newbie');
    await assertFails(setDoc(ref, { ...profile('newbie'), teamJoinedAtByTeam: {} }));
    await assertSucceeds(setDoc(ref, profile('newbie')));
  });
});

describe('他人', () => {
  test.each([
    ['主席（captain 角色、隊職員）', 'captain'],
    ['教練（coach 角色、隊職員）', 'coach'],
    ['admin', 'admin'],
  ])('%s 把人加進隊時一起寫日期被拒；不帶日期成功', async (_label, uid) => {
    await assertFails(updateDoc(member(uid), { ...joinPatch, [`teamJoinedAtByTeam.${ID}`]: serverTimestamp() }));
    await assertSucceeds(updateDoc(member(uid), joinPatch));
  });

  // isSafeGrantedTeamReviewJoinUpdate 也要求操作者是新增那隊的職員（isManagedAddedTeamAt），所以授權者設為主席；
  // 不帶日期的成功可能來自職員分支或授權分支，帶日期被拒則兩條都驗到（兩者都經 isSafeTeamMembershipUpdateByStaff 的 hasOnly）。
  test('持 team.review_join 的主席一起寫日期被拒；不帶日期成功', async () => {
    await h.seed('teams', ID, { id: ID, name: 'CJA', captainUid: 'reviewer', coachUids: [], leaderUids: [], members: 1 });
    await assertFails(updateDoc(member('reviewer'), { ...joinPatch, [`teamJoinedAtByTeam.${ID}`]: serverTimestamp() }));
    await assertSucceeds(updateDoc(member('reviewer'), joinPatch));
  });

  test('主席只改別人的日期（不動會籍）被拒', async () => {
    await h.seed('users', 'member', profile('member', { ...joinPatch, teamJoinedAtByTeam: { [ID]: TS } }));
    await assertFails(updateDoc(member('captain'), { [`teamJoinedAtByTeam.${ID}`]: serverTimestamp() }));
    await assertFails(updateDoc(member('captain'), { [`teamJoinedAtByTeam.${ID}`]: deleteField() }));
  });

  test('無關會員直寫被拒', async () => {
    await assertFails(updateDoc(member('other'), { [`teamJoinedAtByTeam.${ID}`]: serverTimestamp() }));
  });

  test('super_admin 可直寫（黑名單分支，既有信任邊界；記錄現況，非本卡新增）', async () => {
    await assertSucceeds(updateDoc(member('super'), { [`teamJoinedAtByTeam.${ID}`]: serverTimestamp() }));
  });
});
