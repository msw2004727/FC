/**
 * T-090a create contract.
 * 顧問裁定（2026-11-04）：一般用戶建俱樂部只走 Callable createUserTeam（Admin SDK，不經 Rules）；
 * Rules 移除能力碼自建分支，一般 user 憑 user.activity.team_create 直接 setDoc 一律拒絕。
 * 取代原「能力碼放行＋M1 欄位／預設值檢查」案例；那些拒絕案例在分支移除後已無對象，改由本檔的「完整合法 payload 也被拒」覆蓋。
 * 12-07 俱樂部統一 F1（站長選 b、顧問 §3.1388）：teams create 只剩 canManageAnyTeam()（super_admin、有效 team.manage_all、
 * 個別授權 team.manage_all）；team.create 持有者（角色或個別授權）也一律不得 Rules create，取代 T-090a「新鮮 tm_ id 直寫」。
 */
const { assertFails, assertSucceeds } = require('@firebase/rules-unit-testing');
const { doc, setDoc } = require('firebase/firestore');
const { CAP, DEFAULTS, BASE_CAPS, team, harness } = require('./t090a-fixtures');
jest.setTimeout(30000);
const h = harness('create');

// The full payload the removed capability branch used to accept (self staff, explicit defaults, fresh tm_ id).
const fullUserPayload = (extra = {}) => team({ ownerUid: 'owner', coachUids: ['owner'], leaderUids: ['owner'], leaderUid: 'owner', ...DEFAULTS, ...extra });

describe('T-090a capability document and role boundaries', () => {
  test('missing capability document no longer lets a user create directly', async () => { await assertFails(h.create()); });
  test('present capability code no longer lets a user create directly', async () => { await h.cap({ capabilities: [CAP] }); await assertFails(h.create()); });
  test.each([[], ['user.activity.basic_create'], null, true, CAP, { [CAP]: true }])('present capabilities %j fails closed', async capabilities => {
    await h.cap({ capabilities }); await assertFails(h.create());
  });
  test('present document missing capabilities fails closed', async () => { await h.cap({}); await assertFails(h.create()); });
  test('super-admin capability toggle never opens direct user create', async () => {
    await setDoc(doc(h.db('super'), 'roleActivityCapabilities', 'user'), { capabilities: [] });
    await assertFails(h.create());
    await setDoc(doc(h.db('super'), 'roleActivityCapabilities', 'user'), { capabilities: [CAP] });
    await assertFails(h.create());
    await setDoc(doc(h.db('super'), 'roleActivityCapabilities', 'user'), { capabilities: [...BASE_CAPS, CAP] });
    await assertFails(h.create());
  });
  test.each(['coach', 'captain', 'venue'])('%s cannot use the user capability', async uid => {
    await h.cap({ capabilities: [CAP] });
    const data = team({ creatorUid: uid, captainUid: uid });
    await assertFails(h.create(data, uid));
    await assertFails(setDoc(doc(h.db(uid, { role: 'user' }), 'teams', data.id), data));
  });
  test('stored user role with forged coach claim still cannot create', async () => {
    const data = team();
    await assertFails(setDoc(doc(h.db('owner', { role: 'coach' }), 'teams', data.id), data));
  });
  test.each(['admin', 'super', 'manager'])('%s keeps privileged create including legacy payload', async uid => {
    await h.cap({ capabilities: [] });
    await assertSucceeds(h.create({ id: 'legacy_' + uid, name: 'Managed', captainUid: 'other', pinned: true, members: 5 }, uid));
  });
  // 12-07 俱樂部統一 F1（站長選 b、顧問 §3.1388）：非 canManageAnyTeam 一律不得 Rules create，取代 T-090a 新鮮 tm_ id 直寫。
  // 原「legacy id 拒、新鮮 tm_ id 允許」改為兩者都拒。
  test('granted team.create can no longer create with a legacy or fresh tm_ id (F1)', async () => {
    await h.cap({ capabilities: [] });
    await assertFails(h.create({ id: 'legacy_granted', name: 'Managed', captainUid: 'other', pinned: true, members: 5 }, 'granted'));
    const id = 'tm_' + Date.now() + '_g';
    await assertFails(h.create({ id, name: 'Managed', captainUid: 'other', pinned: true, members: 5 }, 'granted'));
  });
  // 12-07 俱樂部統一 F1（站長選 b、顧問 §3.1388）：非 canManageAnyTeam 一律不得 Rules create，取代 T-090a 新鮮 tm_ id 直寫。
  test('coach granted team.create can no longer create with a legacy or fresh tm_ id (F1)', async () => {
    await h.seed('userPermissionGrants', 'coach', { permissions: ['team.create'], enabled: true });
    await assertFails(h.create({ id: 'legacy_coach', name: 'Managed', captainUid: 'other' }, 'coach'));
    const id = 'tm_' + Date.now() + '_c';
    await assertFails(h.create({ id, name: 'Managed', captainUid: 'other' }, 'coach'));
  });
  test('unauthenticated create denied', async () => { const data = team(); await assertFails(setDoc(doc(h.guest(), 'teams', data.id), data)); });
  test('user cannot grant own capability', async () => { await assertFails(setDoc(doc(h.db(), 'roleActivityCapabilities', 'user'), { capabilities: [CAP] })); });
});

describe('advisor ruling: user direct setDoc with a complete legal user_capability payload is denied', () => {
  const CAP_STATES = [
    ['missing capability document (old fallback default)', null],
    ['capability document with only team_create', [CAP]],
    ['capability document with every user code', [...BASE_CAPS, CAP]],
  ];
  const PAYLOADS = [
    ['minimal', () => team()],
    ['self staff and explicit defaults', () => fullUserPayload()],
    ['empty staff lists', () => fullUserPayload({ coachUids: [], leaderUids: [], leaderUid: null })],
    ['timestamp -2 days', () => fullUserPayload({ id: 'tm_' + (Date.now() - 2 * 86400000) + '_m2' })],
    ['timestamp +2 days', () => fullUserPayload({ id: 'tm_' + (Date.now() + 2 * 86400000) + '_p2' })],
  ];
  test.each(CAP_STATES.flatMap(([capLabel, caps]) => PAYLOADS.map(([payloadLabel, make]) => [capLabel, payloadLabel, caps, make])))('%s / %s denied', async (_capLabel, _payloadLabel, caps, make) => {
    if (caps) await h.cap({ capabilities: caps });
    await assertFails(h.create(make()));
  });
  test('another plain user with the code is denied as well', async () => {
    await h.cap({ capabilities: [CAP] });
    await assertFails(h.create(fullUserPayload({ creatorUid: 'other', captainUid: 'other', ownerUid: 'other', coachUids: ['other'], leaderUids: ['other'], leaderUid: 'other' }), 'other'));
  });
});

// 12-07 俱樂部統一 F1（站長選 b、顧問 §3.1388）：非 canManageAnyTeam 一律不得 Rules create，取代 T-090a 新鮮 tm_ id 直寫。
// 取代原三組 describe：「team.create holders keep fresh-id create」、「T-090a P2-1 cannot forge user_capability provenance」、
// 「T-090a F3 need a fresh tm_ id」。持有者已完全不能直寫，來源標記與 id 新鮮度的分支都不存在（isFreshTeamCreateId 已刪），
// 各保留代表性拒絕案例；canManageAnyTeam() 的放行案例合併保留。
describe('F1: only canManageAnyTeam() may create teams through Rules', () => {
  const freshId = (offsetMs = 0, suffix = 'f1') => 'tm_' + (Date.now() + offsetMs) + '_' + suffix;
  // 角色權限（rolePermissions）與個別授權（userPermissionGrants）的 team.create 持有者；都沒有 team.manage_all。
  const HOLDERS = ['granted', 'coach-role', 'captain-role', 'coach-grant'];
  async function holder(kind) {
    await h.cap({ capabilities: [CAP] });
    if (kind === 'coach-role') { await h.seed('rolePermissions', 'coach', { permissions: ['team.create'] }); return 'coach'; }
    if (kind === 'captain-role') { await h.seed('rolePermissions', 'captain', { permissions: ['team.create'] }); return 'captain'; }
    if (kind === 'coach-grant') { await h.seed('userPermissionGrants', 'coach', { permissions: ['team.create'], enabled: true }); return 'coach'; }
    return kind;
  }
  const holderPayload = (uid, extra = {}) => {
    const data = team({ creatorUid: uid, captainUid: uid, ownerUid: uid, coachUids: [uid], leaderUids: [uid], leaderUid: uid, ...DEFAULTS, ...extra });
    if (!('createdVia' in extra)) delete data.createdVia;
    if (data.creatorUid === undefined) delete data.creatorUid;
    return data;
  };
  const managed = (id, extra = {}) => ({ id, name: 'Managed', captainUid: 'other', pinned: true, members: 5, ...extra });

  // 原 F3「fresh matching tm_ id is allowed」與「±2 days is allowed」的代表：新鮮 tm_ id 也拒絕。
  test.each(HOLDERS)('%s with a fresh matching tm_ id is now denied (F1)', async kind => {
    const uid = await holder(kind);
    await assertFails(h.create(managed(freshId()), uid));
  });
  // 原「team.create holders keep fresh-id create」：各種 capability 文件狀態下，個別授權 team.create 也拒絕。
  test.each([
    ['missing capability document', null],
    ['closed capability document', []],
    ['capability document with team_create', [CAP]],
  ])('granted user with %s can no longer create under a fresh tm_ id (F1)', async (_label, caps) => {
    if (caps) await h.cap({ capabilities: caps });
    await assertFails(h.create(holderPayload('granted'), 'granted'));
  });
  // 需求：被個別授權 team.create（userPermissionGrants）的非管理員直接 create → 拒（最小 payload 與完整 payload 都拒）。
  test('non-admin with a per-user team.create grant cannot create directly (F1)', async () => {
    await h.seed('userPermissionGrants', 'other', { permissions: ['team.create'], enabled: true });
    const id = freshId(0, 'min');
    await assertFails(h.create({ id, name: 'Granted minimal' }, 'other'));
    await assertFails(h.create(holderPayload('other'), 'other'));
  });
  // 原 P2-1 允許／拒絕兩邊的來源欄位組合：非管理員帶 createdVia、creatorUid 等欄位一律拒絕。
  const PROVENANCE = [
    ['createdVia user_capability with self creatorUid', { createdVia: 'user_capability' }],
    ['createdVia user_capability without creatorUid', { createdVia: 'user_capability', creatorUid: undefined }],
    ['createdVia managed', { createdVia: 'managed' }],
    ['self creatorUid and no marker', {}],
    ['no creatorUid and no marker', { creatorUid: undefined }],
    ['creatorUid of another user', { creatorUid: 'owner' }],
    ['victim quota (marker + victim creatorUid)', { createdVia: 'user_capability', creatorUid: 'owner', captainUid: 'owner', ownerUid: 'owner' }],
  ];
  test.each(HOLDERS.flatMap(kind => PROVENANCE.map(([label, extra]) => [kind, label, extra])))('%s with %s is denied (F1)', async (kind, _label, extra) => {
    const uid = await holder(kind);
    await assertFails(h.create(holderPayload(uid, extra), uid));
  });

  // 需求：admin（角色有 team.manage_all）、super_admin、個別授權 team.manage_all（manager）可以 create，
  // 不受來源標記、他人 creatorUid、legacy／過期／不一致／缺少 id 限制。
  test.each(['admin', 'super', 'manager'])('%s (canManageAnyTeam) may create, marker, other creatorUid and any id included', async uid => {
    await h.cap({ capabilities: [] });
    await assertSucceeds(h.create(team({ creatorUid: 'owner', captainUid: 'owner' }), uid));
    await assertSucceeds(h.create(team({ creatorUid: uid, captainUid: uid }), uid));
    await assertSucceeds(h.create({ id: 'legacy_marked_' + uid, name: 'Managed', createdVia: 'user_capability', creatorUid: 'other' }, uid));
    await assertSucceeds(h.create(managed('legacy_' + uid), uid));
    await assertSucceeds(h.create(managed('tm_old'), uid));
    await assertSucceeds(h.create(managed(freshId(-30 * 86400000, 'old')), uid));
    await assertSucceeds(h.create(managed(freshId(0, 'x')), uid, 'legacy_mismatch_' + uid));
    const noId = managed('unused'); delete noId.id;
    await assertSucceeds(h.create(noId, uid, 'legacy_noid_' + uid));
  });
  // canManageAnyTeam() 仍須 hasString('name')。
  test.each(['admin', 'super', 'manager'])('%s still needs a non-empty string name', async uid => {
    await assertFails(h.create({ id: 'noname_' + uid }, uid));
    await assertFails(h.create({ id: 'empty_' + uid, name: '' }, uid));
  });
});
