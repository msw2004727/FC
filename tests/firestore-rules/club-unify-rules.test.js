/** 12-07 俱樂部統一：官方（legacy）俱樂部擁有者與自建俱樂部受同一組 teams 規則；只有 canManageAnyTeam() 不受限。 */
const { assertFails, assertSucceeds } = require('@firebase/rules-unit-testing');
const { doc, updateDoc, deleteDoc, setDoc, serverTimestamp, deleteField } = require('firebase/firestore');
const { team, profile, harness } = require('./t090a-fixtures');
jest.setTimeout(30000);
const h = harness('club-unify');
// 文件 id 與舊格式公開 id 刻意不同，模擬官方舊俱樂部。
const ID = 'tm_club_unify_doc';
const PUBLIC_ID = 'TM_UNIFY_PUBLIC';
const write = (patch, uid = 'owner') => updateDoc(doc(h.db(uid), 'teams', ID), patch);
const asCoach = (uids) => ({ coachUids: uids, coaches: uids, coachNames: uids, updatedAt: serverTimestamp() });
const seedOfficial = (extra = {}) => h.seed('teams', ID, {
  id: PUBLIC_ID, name: 'Official club', bio: 'Old bio', type: 'competitive',
  captainUid: 'owner', creatorUid: 'owner', coachUids: ['coach'], leaderUids: ['captain'], members: 3, pinned: false,
  ...extra,
});

beforeEach(async () => {
  await seedOfficial();
  await h.seed('users', 'member', profile('member', { teamId: ID, teamIds: [ID] }));
  await h.seed('users', 'legacy_member', profile('legacy_member', { teamIds: [PUBLIC_ID] }));
  await h.seed('users', 'legacy_member_single', profile('legacy_member_single', { teamId: PUBLIC_ID }));
  await h.seed('users', 'outsider', profile('outsider', { teamId: 'tm_elsewhere', teamIds: ['tm_elsewhere'] }));
});

describe('官方俱樂部擁有者的欄位邊界', () => {
  test('可以改名稱與簡介等基本欄位', async () => {
    await assertSucceeds(write({ name: 'Renamed', bio: 'New bio', updatedAt: serverTimestamp() }));
  });

  test.each([
    ['captainUid', { captainUid: 'other' }],
    ['creatorUid', { creatorUid: 'other' }],
    ['ownerUid', { ownerUid: 'other' }],
    ['pinned', { pinned: true }],
    ['eduSettings', { eduSettings: { acceptingStudents: true } }],
  ])('不能改 %s', async (_label, patch) => {
    await assertFails(write({ ...patch, updatedAt: serverTimestamp() }));
  });

  test('canManageAnyTeam 可以改上述管理欄位', async () => {
    await assertSucceeds(write({ captainUid: 'other', pinned: true, eduSettings: { acceptingStudents: true } }, 'manager'));
  });

  test('可以把 type 改成 education', async () => {
    await assertSucceeds(write({ type: 'education', updatedAt: serverTimestamp() }));
  });

  test('不能把 teachingEnabled 從未設定或 false 改成 true', async () => {
    await assertFails(write({ teachingEnabled: true }));
    await seedOfficial({ teachingEnabled: false });
    await assertFails(write({ teachingEnabled: true }));
  });

  test('teachingEnabled 不存在時送 false 視為語意不變，可以', async () => {
    await assertSucceeds(write({ name: 'Renamed', teachingEnabled: false }));
  });
});

describe('官方教學俱樂部（teachingEnabled 已是 true）', () => {
  beforeEach(async () => {
    await seedOfficial({ type: 'education', teachingEnabled: true, eduSettings: { acceptingStudents: true, teachingEnabled: true } });
  });

  test('擁有者改其他欄位可以（含帶著不變的 teachingEnabled true）', async () => {
    await assertSucceeds(write({ name: 'Renamed' }));
    await assertSucceeds(write({ bio: 'Edited', teachingEnabled: true, updatedAt: serverTimestamp() }));
  });

  test('分類仍是 education 時，擁有者把 teachingEnabled 改成 false 或刪除都被拒（D1：旗標須等於分類）', async () => {
    await assertFails(write({ teachingEnabled: false }));
    await assertFails(write({ teachingEnabled: deleteField() }));
  });

  test('canManageAnyTeam 可以關閉教學', async () => {
    await assertSucceeds(write({ teachingEnabled: false, eduSettings: deleteField() }, 'manager'));
  });
});

// 站長 D1「主席也能改」：非管理員的 teachingEnabled 須不變，或這次有改 type、且改前或改後有一邊是 education 時等於改後 type == 'education'（顧問 §3.1388，取代 §3.1385）；
// eduSettings／isTeaching／educationTag 仍只限管理員。官方與自建俱樂部同一組規則。
describe.each([
  ['官方俱樂部', {}],
  ['自建俱樂部', { createdVia: 'user_capability', ownerUid: 'owner' }],
])('%s：D1 分類與教學旗標', (_label, extra) => {
  test('① 主席把 type 改成 education 並送 teachingEnabled:true → 過', async () => {
    await seedOfficial(extra);
    await assertSucceeds(write({ type: 'education', teachingEnabled: true, updatedAt: serverTimestamp() }));
  });
  test('② 主席送 type:competitive 加 teachingEnabled:true → 拒', async () => {
    await seedOfficial(extra);
    await assertFails(write({ type: 'competitive', teachingEnabled: true, updatedAt: serverTimestamp() }));
  });
  test('③ 已開教學的俱樂部改成 leisure 並送 teachingEnabled:false → 過', async () => {
    await seedOfficial({ ...extra, type: 'education', teachingEnabled: true });
    await assertSucceeds(write({ type: 'leisure', teachingEnabled: false, updatedAt: serverTimestamp() }));
  });
  test('③b 已開教學的俱樂部改成 leisure 但刪除 teachingEnabled → 過（缺欄位視同 false）', async () => {
    await seedOfficial({ ...extra, type: 'education', teachingEnabled: true });
    await assertSucceeds(write({ type: 'leisure', teachingEnabled: deleteField() }));
  });
  // 「不變照舊可過」分支（§3.1385 定案寫法）：只改分類、旗標不動時放行；由前端改分類時一併送旗標（第 2 批）。
  test('③c 已開教學的俱樂部只改 type、沒送 teachingEnabled → 過（旗標不變分支）', async () => {
    await seedOfficial({ ...extra, type: 'education', teachingEnabled: true });
    await assertSucceeds(write({ type: 'leisure' }));
  });
  test('④ 不動 type（education）只送 teachingEnabled:false（原本 true）→ 拒', async () => {
    await seedOfficial({ ...extra, type: 'education', teachingEnabled: true });
    await assertFails(write({ teachingEnabled: false }));
  });
  test('⑤ 主席改 eduSettings／isTeaching／educationTag → 拒（即使分類與旗標一致）', async () => {
    await seedOfficial(extra);
    await assertFails(write({ type: 'education', teachingEnabled: true, eduSettings: { acceptingStudents: true } }));
    await assertFails(write({ type: 'education', teachingEnabled: true, isTeaching: true }));
    await assertFails(write({ type: 'education', teachingEnabled: true, educationTag: 'x' }));
  });
  // 顧問 §3.1388 選 b＋額外條件（取代 §3.1385）：type 有變且改前或改後有一邊是 education，旗標才可跟著分類走。
  test('O2：分類已是 education、旗標 false，不改分類直接開教學 → 拒', async () => {
    await seedOfficial({ ...extra, type: 'education', teachingEnabled: false });
    await assertFails(write({ teachingEnabled: true }));
    await assertFails(write({ type: 'education', teachingEnabled: true }));
  });
  test('O3：非教學分類但管理員開了教學，不改分類只送 false → 拒', async () => {
    await seedOfficial({ ...extra, type: 'competitive', teachingEnabled: true });
    await assertFails(write({ teachingEnabled: false }));
  });
  test('非教學→非教學：旗標不動可過；跟著送 false 關掉管理員開的教學 → 拒', async () => {
    await seedOfficial({ ...extra, type: 'competitive', teachingEnabled: true });
    await assertSucceeds(write({ type: 'leisure', updatedAt: serverTimestamp() }));
    await seedOfficial({ ...extra, type: 'competitive', teachingEnabled: true });
    await assertFails(write({ type: 'leisure', teachingEnabled: false }));
  });
  test('非教學→非教學且原本沒開教學：送 true → 拒', async () => {
    await seedOfficial(extra);
    await assertFails(write({ type: 'leisure', teachingEnabled: true }));
  });
  test('非教學（none）→教學：旗標變 true 可過（①③ 已鎖 competitive→education、education→leisure）', async () => {
    await seedOfficial({ ...extra, type: 'none' });
    await assertSucceeds(write({ type: 'education', teachingEnabled: true }));
  });
  test('非字串 type 送 teachingEnabled:true → 拒', async () => {
    await seedOfficial(extra);
    await assertFails(write({ type: ['education'], teachingEnabled: true }));
  });
  test('非成員外人仍不能改分類與旗標', async () => {
    await seedOfficial(extra);
    await assertFails(write({ type: 'education', teachingEnabled: true }, 'outsider'));
  });
});

// Flash 初審 F4：俱樂部 id 欄位為 null／空字串時，沒有主隊（teamId 缺）的使用者不得被當成本隊成員。
describe.each([['null', null], ['空字串', '']])('俱樂部 id 欄位為 %s', (_label, idValue) => {
  test('不能把沒有主隊的非成員掛成教練；文件 id 成員仍可以', async () => {
    await seedOfficial({ id: idValue });
    await h.seed('users', 'no_team', profile('no_team', {}));
    await assertFails(write(asCoach(['coach', 'no_team'])));
    await assertSucceeds(write(asCoach(['coach', 'member'])));
  });
});

describe('官方俱樂部擁有者新增教練須是成員', () => {
  test('非成員不行', async () => {
    await assertFails(write(asCoach(['coach', 'outsider'])));
  });

  test('成員（users.teamIds 含文件 id）可以', async () => {
    await assertSucceeds(write(asCoach(['coach', 'member'])));
  });

  test('舊格式成員（users.teamIds 只含公開 id）可以', async () => {
    await assertSucceeds(write(asCoach(['coach', 'legacy_member'])));
  });

  test('舊格式成員（只有 users.teamId 等於公開 id）可以', async () => {
    await assertSucceeds(write(asCoach(['coach', 'legacy_member_single'])));
  });
});

describe('官方俱樂部刪除只限 canManageAnyTeam', () => {
  const remove = (uid) => deleteDoc(doc(h.db(uid), 'teams', ID));
  test('擁有者不能直刪', async () => { await assertFails(remove('owner')); });
  test.each(['super', 'manager'])('%s 可以刪除', async (uid) => { await assertSucceeds(remove(uid)); });
});

describe('自建俱樂部 coursePlans 建立', () => {
  beforeEach(async () => {
    await h.seed('teams', ID, team({ id: ID, coachUids: ['coach'], leaderUids: ['captain'] }));
  });
  const create = (uid) => setDoc(doc(h.db(uid), 'teams', ID, 'coursePlans', 'plan_new'), { title: 'Course' });
  test.each(['owner', 'coach', 'captain'])('幹部 %s 不能建', async (uid) => { await assertFails(create(uid)); });
  test.each(['super', 'manager'])('%s 可以建', async (uid) => { await assertSucceeds(create(uid)); });
});
