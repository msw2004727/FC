/**
 * 3b 審查專用登入：Rules 審查帳號矩陣（站長 12-14；顧問 §3.1740）。
 * - 期望表：firestore.rules 每一條 allow（路徑＋動作）都要在表內且分類相同；規則多了或少了路徑就紅。
 * - 寫入：除兩條白名單（自己的站內信標已讀、errorLogs 建立）外，審查帳號全拒；活動主文件與使用者主文件靠角色擋（另測）。
 * - 讀取 R1：別人的資料拒、本人文件可讀、設定類可讀；過期後本人文件也拒。
 * - 旗標型別、保留名硬擋四處、一般使用者（token 沒有 reviewer key）照舊。
 * - §3.2001／§3.2002 起：上面這些「審查帳號拒」的案例都在 reviewerLogin/config 不存在時跑（fail-closed）；
 *   檔尾另測開關 enabled:false／非布林時維持拒、enabled:true 時未過期審查帳號比照一般會員。
 * 只用本機模擬器（demo- 專案），不連正式。
 */
const fs = require('fs');
const path = require('path');
const { initializeTestEnvironment, assertFails, assertSucceeds } = require('@firebase/rules-unit-testing');
const { doc, getDoc, getDocs, collection, setDoc, updateDoc, deleteDoc, serverTimestamp, setLogLevel } = require('firebase/firestore');
const { BASE_CAPS, profile, event, seedBase } = require('./t090a-fixtures');
const { parseAllows } = require('./reviewer-rules-parse');

const PROJECT_ID = 'demo-3b-reviewer-matrix';
const RULES = fs.readFileSync(path.resolve(__dirname, '../..', 'firestore.rules'), 'utf8');
const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080').split(':');
const RV = 'U' + '0'.repeat(28) + '0091';
const RV_SUPER = 'U' + '0'.repeat(28) + '0092';
const DEMO = 'rv-demo-event-0001';
const DEMO_HOST = 'U' + '0'.repeat(28) + '0098';
const live = () => ({ reviewer: true, reviewerExpiresAt: Date.now() + 3600e3, role: 'reviewer' });
const expired = () => ({ reviewer: true, reviewerExpiresAt: Date.now() - 60e3, role: 'reviewer' });

// [完整路徑, 動作, 分類]；分類定義見 reviewer-rules-parse.js。
const EXPECTED = [
  ["/events/{eventId}", "read", "public"],
  ["/events/{eventId}", "create", "open"],
  ["/events/{eventId}", "update", "open"],
  ["/events/{eventId}", "update", "open"],
  ["/events/{eventId}", "update", "open"],
  ["/events/{eventId}", "update", "open"],
  ["/events/{eventId}", "delete", "open"],
  ["/eventTemplates/{templateId}", "read", "open"],
  ["/eventTemplates/{templateId}", "create", "gated"],
  ["/eventTemplates/{templateId}", "update", "gated"],
  ["/eventTemplates/{templateId}", "delete", "gated"],
  ["/users/{userId}", "read", "r1self"],
  ["/users/{userId}", "create", "gated"],
  ["/users/{userId}", "update", "open"],
  ["/users/{userId}/identityPrivate/{settingsId}", "read", "open"],
  ["/users/{userId}/identityPrivate/{settingsId}", "create", "gated"],
  ["/users/{userId}/identityPrivate/{settingsId}", "update", "gated"],
  ["/users/{userId}/profilePrivate/{docId}", "get", "open"],
  ["/users/{userId}/profilePrivate/{docId}", "create", "gated"],
  ["/users/{userId}/profilePrivate/{docId}", "update", "gated"],
  ["/users/{userId}/achievements/{achId}", "read", "r1self"],
  ["/users/{userId}/achievements/{achId}", "write", "gated"],
  ["/users/{userId}/autoExpTracking/{ruleKey}", "read", "open"],
  ["/users/{userId}/autoExpTracking/{ruleKey}", "write", "gated"],
  ["/users/{userId}/game/{docId}", "read", "open"],
  ["/users/{userId}/game/{docId}", "write", "gated"],
  ["/users/{userId}/gamePublic/{docId}", "read", "r1self"],
  ["/users/{userId}/gamePublic/{docId}", "write", "gated"],
  ["/users/{userId}/gameInbox/{msgId}", "read", "open"],
  ["/users/{userId}/gameInbox/{msgId}", "delete", "gated"],
  ["/users/{userId}/inbox/{msgId}", "read", "open"],
  ["/users/{userId}/inbox/{msgId}", "update", "whitelist"],
  ["/users/{userId}/inbox/{msgId}", "delete", "gated"],
  ["/users/{userId}/pmThreads/{threadId}", "read", "open"],
  ["/users/{userId}/pmThreads/{threadId}/messages/{messageId}", "read", "open"],
  ["/users/{userId}/pmMeta/{metaId}", "read", "open"],
  ["/users/{userId}/pmGroupThreads/{groupId}", "read", "open"],
  ["/pmGroups/{groupId}", "get,list", "open"],
  ["/pmGroups/{groupId}/members/{memberUid}", "read", "open"],
  ["/pmGroups/{groupId}/messages/{messageId}", "read", "open"],
  ["/registrations/{regId}", "read", "gated"],
  ["/registrations/{regId}", "create", "gated"],
  ["/registrations/{regId}", "update", "gated"],
  ["/registrations/{regId}", "delete", "gated"],
  ["/teams/{teamId}", "read", "public"],
  ["/teams/{teamId}", "create", "gated"],
  ["/teams/{teamId}", "update", "gated"],
  ["/teams/{teamId}", "delete", "gated"],
  ["/teams/{teamId}/feed/{postId}", "read", "gated"],
  ["/teams/{teamId}/feed/{postId}", "create", "gated"],
  ["/teams/{teamId}/feed/{postId}", "update", "gated"],
  ["/teams/{teamId}/feed/{postId}", "delete", "gated"],
  ["/teams/{teamId}/groups/{groupId}", "read", "public"],
  ["/teams/{teamId}/groups/{groupId}", "create,update,delete", "gated"],
  ["/teams/{teamId}/subgroups/{sgId}", "read", "open"],
  ["/teams/{teamId}/subgroups/{sgId}", "create", "gated"],
  ["/teams/{teamId}/subgroups/{sgId}", "update", "gated"],
  ["/teams/{teamId}/subgroups/{sgId}", "delete", "gated"],
  ["/teams/{teamId}/joinRequests/{applicantUid}", "read", "open"],
  ["/teams/{teamId}/coursePlans/{planId}", "read", "public"],
  ["/teams/{teamId}/coursePlans/{planId}", "create", "gated"],
  ["/teams/{teamId}/coursePlans/{planId}", "update,delete", "gated"],
  ["/teams/{teamId}/coursePlans/{planId}/sessions/{sessionId}", "read", "public"],
  ["/teams/{teamId}/coursePlans/{planId}/sessions/{sessionId}", "create", "gated"],
  ["/teams/{teamId}/coursePlans/{planId}/sessions/{sessionId}", "update", "gated"],
  ["/teams/{teamId}/coursePlans/{planId}/sessions/{sessionId}", "delete", "gated"],
  ["/teams/{teamId}/coursePlans/{planId}/sessionEventLinks/{sessionId}", "read", "open"],
  ["/teams/{teamId}/coursePlans/{planId}/enrollments/{enrollId}", "read", "open"],
  ["/teams/{teamId}/coursePlans/{planId}/enrollments/{enrollId}", "create", "gated"],
  ["/teams/{teamId}/coursePlans/{planId}/enrollments/{enrollId}", "update", "gated"],
  ["/teams/{teamId}/coursePlans/{planId}/enrollments/{enrollId}", "delete", "gated"],
  ["/teams/{teamId}/students/{studentId}", "read", "open"],
  ["/teams/{teamId}/students/{studentId}", "create", "gated"],
  ["/teams/{teamId}/students/{studentId}", "update", "gated"],
  ["/teams/{teamId}/students/{studentId}", "delete", "gated"],
  ["/tournaments/{tournamentId}", "read", "public"],
  ["/tournaments/{tournamentId}", "update", "gated"],
  ["/tournaments/{tournamentId}/applications/{applicationId}", "read", "open"],
  ["/tournaments/{tournamentId}/entries/{teamId}", "read", "gated"],
  ["/tournaments/{tournamentId}/entries/{teamId}", "create", "gated"],
  ["/tournaments/{tournamentId}/entries/{teamId}", "update", "gated"],
  ["/tournaments/{tournamentId}/entries/{teamId}/members/{memberUid}", "read", "gated"],
  ["/tournaments/{tournamentId}/entries/{teamId}/members/{memberUid}", "create", "gated"],
  ["/tournaments/{tournamentId}/entries/{teamId}/members/{memberUid}", "update", "gated"],
  ["/tournaments/{tournamentId}/entries/{teamId}/members/{memberUid}", "delete", "gated"],
  ["/tournaments/{tournamentId}/matches/{matchId}", "read", "public"],
  ["/tournaments/{tournamentId}/matches/{matchId}", "create", "gated"],
  ["/tournaments/{tournamentId}/matches/{matchId}", "update", "gated"],
  ["/tournaments/{tournamentId}/matches/{matchId}", "delete", "gated"],
  ["/messages/{msgId}", "read", "open"],
  ["/messages/{msgId}", "create", "gated"],
  ["/messages/{msgId}", "update", "gated"],
  ["/messages/{msgId}", "delete", "gated"],
  ["/activityRecords/{recordId}", "read", "gated"],
  ["/activityRecords/{recordId}", "create", "gated"],
  ["/activityRecords/{recordId}", "update", "gated"],
  ["/activityRecords/{recordId}", "delete", "gated"],
  ["/attendanceRecords/{recordId}", "read", "gated"],
  ["/attendanceRecords/{recordId}", "create", "gated"],
  ["/attendanceRecords/{recordId}", "update", "gated"],
  ["/shopItems/{itemId}", "read", "public"],
  ["/shopItems/{itemId}", "create", "gated"],
  ["/shopItems/{itemId}", "update", "gated"],
  ["/shopItems/{itemId}", "delete", "gated"],
  ["/announcements/{annId}", "read", "public"],
  ["/announcements/{annId}", "create", "gated"],
  ["/announcements/{annId}", "update", "gated"],
  ["/announcements/{annId}", "delete", "gated"],
  ["/achievements/{achId}", "read", "public"],
  ["/achievements/{achId}", "write", "gated"],
  ["/badges/{badgeId}", "read", "public"],
  ["/badges/{badgeId}", "write", "gated"],
  ["/banners/{bannerId}", "read", "public"],
  ["/banners/{bannerId}", "create,update", "gated"],
  ["/floatingAds/{adId}", "read", "public"],
  ["/floatingAds/{adId}", "create,update", "gated"],
  ["/sponsors/{sponsorId}", "read", "public"],
  ["/sponsors/{sponsorId}", "create,update", "gated"],
  ["/tournamentCards/{cardId}", "read", "public"],
  ["/tournamentCards/{cardId}", "create", "gated"],
  ["/tournamentCards/{cardId}", "update", "gated"],
  ["/tournamentCards/{cardId}", "delete", "gated"],
  ["/popupAds/{adId}", "read", "public"],
  ["/popupAds/{adId}", "write", "gated"],
  ["/newsArticles/{articleId}", "read", "public"],
  ["/siteThemes/{themeId}", "read", "public"],
  ["/siteThemes/{themeId}", "create,update", "gated"],
  ["/siteConfig/{docId}", "read", "gated"],
  ["/siteConfig/{docId}", "create", "gated"],
  ["/siteConfig/{docId}", "update", "gated"],
  ["/socialGraph/{uid}", "get", "open"],
  ["/socialGraph/{uid}/meta/{docId}", "get", "open"],
  ["/gameConfigs/{configId}", "read", "public"],
  ["/gameConfigs/{configId}", "create,update", "gated"],
  ["/notifTemplates/{templateId}", "read", "gated"],
  ["/notifTemplates/{templateId}", "create,update", "gated"],
  ["/expLogs/{logId}", "read", "gated"],
  ["/teamExpLogs/{logId}", "read", "gated"],
  ["/operationLogs/{logId}", "read", "gated"],
  ["/operationLogs/{logId}", "create", "gated"],
  ["/operationLogs/{logId}", "update", "gated"],
  ["/errorLogs/{docId}", "read", "open"],
  ["/errorLogs/{docId}", "create", "whitelist"],
  ["/errorLogs/{docId}", "delete", "gated"],
  ["/userCorrections/{uid}", "read", "r1self"],
  ["/userCorrections/{uid}", "create,update,delete", "gated"],
  ["/auditLogsByDay/{dayKey}/auditEntries/{logId}", "read", "open"],
  ["/participantQueryShares/{shareId}", "get", "open"],
  ["/participantQueryShares/{shareId}", "create,update,delete", "gated"],
  ["/participantQueryShares/{shareId}/shareItems/{itemId}", "get,list", "open"],
  ["/participantQueryShares/{shareId}/shareItems/{itemId}", "create,update,delete", "gated"],
  ["/customRoles/{roleId}", "read", "gated"],
  ["/customRoles/{roleId}", "create,update", "gated"],
  ["/customRoles/{roleId}", "delete", "gated"],
  ["/rolePermissions/{roleId}", "read", "gated"],
  ["/rolePermissions/{roleId}", "create,update", "gated"],
  ["/rolePermissions/{roleId}", "delete", "gated"],
  ["/userPermissionGrants/{uid}", "read", "open"],
  ["/userPermissionGrants/{uid}", "create,update", "gated"],
  ["/userPermissionGrants/{uid}", "delete", "gated"],
  ["/userPermissionGrantAudit/{uid}/entries/{entryId}", "read", "open"],
  ["/userPermissionGrantAudit/{uid}/entries/{entryId}", "write", "gated"],
  ["/permissionConfigHistory/{entryId}", "read", "open"],
  ["/roleActivityCapabilities/{roleId}", "read", "gated"],
  ["/roleActivityCapabilities/{roleId}", "write", "gated"],
  ["/permissions/{permId}", "read", "gated"],
  ["/permissions/{permId}", "write", "gated"],
  ["/adminMessages/{msgId}", "read", "open"],
  // main 讀取收斂新增：只有 super_admin 或 admin.repair.data_sync 可讀，審查帳號兩者皆非；寫入恆 false
  ["/adminReports/{docId}", "get", "open"],
  ["/adminMessages/{msgId}", "create", "gated"],
  ["/adminMessages/{msgId}", "update", "gated"],
  ["/adminMessages/{msgId}", "delete", "gated"],
  ["/matches/{matchId}", "read", "public"],
  ["/matches/{matchId}", "write", "gated"],
  ["/standings/{standingId}", "read", "public"],
  ["/standings/{standingId}", "write", "gated"],
  ["/trades/{tradeId}", "read", "gated"],
  ["/trades/{tradeId}", "create", "gated"],
  ["/trades/{tradeId}", "update,delete", "gated"],
  ["/shotGameScores/{uid}/attempts/{attemptId}", "read", "open"],
  ["/shotGameRankings/{periodBucket}/entries/{entryUid}", "read", "gated"],
  ["/kickGameScores/{uid}/attempts/{attemptId}", "read", "open"],
  ["/kickGameRankings/{periodBucket}/entries/{entryUid}", "read", "gated"],
  ["/eduAttendance/{recordId}", "read", "open"],
  ["/eduAttendance/{recordId}", "create", "gated"],
  ["/eduAttendance/{recordId}", "update", "gated"],
  ["/eduAttendance/{recordId}", "delete", "gated"],
  ["/usageMetrics/{dateKey}", "read", "open"],
  ["/translateUsage/{monthKey}", "read", "open"],
  ["/changelog/{docId}", "read", "open"],
  ["/seoSnapshots/{dateId}", "read", "open"],
  ["/ciUsageSnapshots/{dateId}", "read", "open"],
  ["/inv_settings/{docId}", "get", "gated"],
  ["/inv_settings/{docId}", "list", "open"],
  ["/inv_settings/{docId}", "write", "gated"],
  ["/inv_stores/{storeId}", "read", "open"],
  ["/inv_stores/{storeId}", "write", "gated"],
  ["/inv_stores/{storeId}/products/{docId}", "read", "open"],
  ["/inv_stores/{storeId}/products/{docId}", "write", "gated"],
  ["/inv_stores/{storeId}/transactions/{docId}", "read", "open"],
  ["/inv_stores/{storeId}/transactions/{docId}", "create", "gated"],
  ["/inv_stores/{storeId}/transactions/{docId}", "update", "gated"],
  ["/inv_stores/{storeId}/stocktakes/{docId}", "read", "open"],
  ["/inv_stores/{storeId}/stocktakes/{docId}", "write", "gated"],
  ["/inv_stores/{storeId}/announcements/{docId}", "read", "gated"],
  ["/inv_stores/{storeId}/announcements/{docId}", "create,update,delete", "gated"],
  ["/inv_stores/{storeId}/logs/{docId}", "read", "open"],
  ["/inv_stores/{storeId}/logs/{docId}", "create", "gated"],
  ["/inv_transfers/{transferId}", "read", "open"],
  ["/inv_transfers/{transferId}", "create", "gated"],
  ["/inv_products/{docId}", "read", "open"],
  ["/inv_products/{docId}", "write", "gated"],
  ["/inv_transactions/{docId}", "read", "open"],
  ["/inv_transactions/{docId}", "create", "gated"],
  ["/inv_transactions/{docId}", "update", "gated"],
  ["/inv_stocktakes/{docId}", "read", "open"],
  ["/inv_stocktakes/{docId}", "write", "gated"],
  ["/inv_announcements/{docId}", "read", "gated"],
  ["/inv_announcements/{docId}", "create,update,delete", "gated"],
  ["/inv_logs/{docId}", "read", "open"],
  ["/inv_logs/{docId}", "create", "gated"],
  ["/events/{eventId}/management/{managementDocId}", "read", "open"],
  ["/events/{eventId}/registrations/{regId}", "read", "gated"],
  ["/events/{eventId}/registrations/{regId}", "create", "gated"],
  ["/events/{eventId}/registrations/{regId}", "update", "gated"],
  ["/events/{eventId}/registrations/{regId}", "delete", "gated"],
  ["/events/{eventId}/teamReservations/{reservationId}", "read", "gated"],
  ["/events/{eventId}/registrationLocks/{lockId}", "read", "gated"],
  ["/events/{eventId}/registrationLocks/{lockId}", "create", "gated"],
  ["/events/{eventId}/registrationLocks/{lockId}", "delete", "gated"],
  ["/events/{eventId}/attendanceRecords/{recId}", "read", "gated"],
  ["/events/{eventId}/attendanceRecords/{recId}", "create", "gated"],
  ["/events/{eventId}/attendanceRecords/{recId}", "update", "gated"],
  ["/events/{eventId}/activityRecords/{recId}", "read", "gated"],
  ["/events/{eventId}/activityRecords/{recId}", "create", "gated"],
  ["/events/{eventId}/activityRecords/{recId}", "update", "gated"],
  ["/events/{eventId}/activityRecords/{recId}", "delete", "gated"],
  ["/events/{eventId}/comments/{commentId}", "read", "gated"],
  ["/events/{eventId}/comments/{commentId}", "create", "gated"],
  ["/events/{eventId}/comments/{commentId}", "update", "gated"],
  ["/events/{eventId}/comments/{commentId}", "delete", "gated"],
  ["/events/{eventId}/comments/{commentId}/replies/{replyId}", "read", "gated"],
  ["/events/{eventId}/comments/{commentId}/replies/{replyId}", "create", "gated"],
  ["/events/{eventId}/comments/{commentId}/replies/{replyId}", "update", "gated"],
  ["/events/{eventId}/comments/{commentId}/replies/{replyId}", "delete", "gated"],
  ["/events/{eventId}/comments/{commentId}/replies/{replyId}/likes/{uid}", "read", "gated"],
  ["/events/{eventId}/comments/{commentId}/replies/{replyId}/likes/{uid}", "create", "gated"],
  ["/events/{eventId}/comments/{commentId}/replies/{replyId}/likes/{uid}", "delete", "gated"],
  ["/events/{eventId}/comments/{commentId}/likes/{uid}", "read", "gated"],
  ["/events/{eventId}/comments/{commentId}/likes/{uid}", "create", "gated"],
  ["/events/{eventId}/comments/{commentId}/likes/{uid}", "delete", "gated"],
  ["/userAttendanceStats/{uid}", "read", "r1self"],
  ["/profilePopularity/{uid}", "get", "public"],
  ["/contactMessages/{id}", "read", "open"],
  ["/{path=**}/registrations/{regId}", "read", "r1selfdoc"],
  ["/{path=**}/attendanceRecords/{recId}", "read", "r1selfdoc"],
  ["/{path=**}/activityRecords/{recId}", "read", "r1selfdoc"],
  ["/{path=**}/profilePrivate/{docId}", "list", "open"],
  ["/opsSummary/{docId}", "get", "open"],
  ["/opsParticipantDays/{dateKey}", "get,list", "open"],
  ["/usageWindows/{docId}", "get", "gated"],
  ["/usageHealth/{docId}", "get", "gated"],
  ["/clubCompStats/{teamId}", "get", "public"],
  ["/clubCompMembers/{teamId}", "get", "gated"],
  ["/clubCompMembers/{teamId}", "list", "gated"],
  ["/searchIndex/{docId}", "read", "public"],
  ["/moderationWords/{docId}", "get", "gated"],
];

// 沒有審查條件、只靠角色擋的寫入（HYB）：活動主文件、使用者主文件 update（本人三分支另有 reviewOk()）。
const ROLE_GUARDED_WRITES = new Set(['/events/{eventId} create', '/events/{eventId} update', '/events/{eventId} delete', '/users/{userId} update']);
const WHITELIST_WRITES = new Set(['/users/{userId}/inbox/{msgId} update', '/errorLogs/{docId} create']);

let env;
jest.setTimeout(120000);

beforeAll(async () => {
  setLogLevel('silent');
  env = await initializeTestEnvironment({ projectId: PROJECT_ID, firestore: { host, port: Number(port), rules: RULES } });
});
afterAll(async () => { if (env) await env.cleanup(); });

const db = (uid, claims = {}) => env.authenticatedContext(uid, claims).firestore();
const seed = (p, data) => env.withSecurityRulesDisabled(ctx => setDoc(doc(ctx.firestore(), ...p.split('/')), data));
const unseed = p => env.withSecurityRulesDisabled(ctx => deleteDoc(doc(ctx.firestore(), ...p.split('/'))));

async function seedWorld() {
  await env.clearFirestore();
  await seedBase(env);
  await seed('roleActivityCapabilities/user', { capabilities: [...BASE_CAPS] });
  await seed('users/' + RV, profile(RV, { role: 'reviewer' }));
  await seed('users/' + RV_SUPER, profile(RV_SUPER, { role: 'super_admin' }));
  await seed('users/' + RV + '/inbox/m1', { read: false, title: 't' });
  await seed('users/owner/inbox/m1', { read: false, title: 't' });
  await seed('events/ev_pub', { ...event('ev_pub'), endTimestamp: new Date('2099-01-02T12:00:00Z') });
  await seed('events/ev_rv', { ...event('ev_rv'), creatorUid: RV, delegates: [], delegateUids: [] });
  await seed('events/ev_pub/registrations/r_other', { userId: 'other', uid: 'other', eventId: 'ev_pub', status: 'confirmed' });
  await seed('events/ev_pub/attendanceRecords/a_other', { uid: 'other', eventId: 'ev_pub' });
  await seed('events/ev_pub/comments/c_other', { eventId: 'ev_pub', authorUid: 'other', authorName: 'N', authorPhoto: '', body: 'hi', visibility: 'public', replyLocked: false, deleted: false, replyCount: 0, likeCount: 0, recentLikers: [] });
  await seed('attendanceRecords/a_other', { uid: 'other', eventId: 'ev_pub' });
  await seed('registrations/r_other', { userId: 'other', eventId: 'ev_pub' });
  await seed('userAttendanceStats/other', { uid: 'other' });
  await seed('userAttendanceStats/' + RV, { uid: RV });
  await seed('clubCompMembers/tm1', { members: [] });
  await seed('customRoles/coach_x', { name: 'x' });
  await seed('siteConfig/c1', { v: 1 });
  await seed('permissions/p1', { code: 'p1' });
}

describe('期望表（每一條 allow 都要分類）', () => {
  const actual = parseAllows(RULES).filter(a => a.category !== 'false');
  const key = r => r.join(' | ');
  test('firestore.rules 的 allow 與期望表一致（多了或少了路徑都紅）', () => {
    expect(actual.map(a => key([a.path, a.ops.join(','), a.category])).sort()).toEqual(EXPECTED.map(key).sort());
  });
  test('沒有讀寫混在同一條的非 false allow', () => {
    expect(actual.filter(a => a.kind === 'mixed')).toEqual([]);
  });
  test('寫入只有活動主文件與使用者主文件 update 沒有審查條件', () => {
    const open = actual.filter(a => a.kind === 'write' && a.category === 'open').map(a => a.path + ' ' + a.ops.join(','));
    expect([...new Set(open)].sort()).toEqual([...ROLE_GUARDED_WRITES].sort());
  });
  test('寫入白名單只有兩條', () => {
    const wl = actual.filter(a => a.kind === 'write' && a.category === 'whitelist').map(a => a.path + ' ' + a.ops.join(','));
    expect(wl.sort()).toEqual([...WHITELIST_WRITES].sort());
  });
  test('使用者主文件 update 的三個本人分支都有 reviewOk()', () => {
    const cond = actual.find(a => a.path === '/users/{userId}' && a.ops.join(',') === 'update').cond;
    for (const fn of ['isSafeSelfProfileUpdate', 'isSafeLoginUpdate', 'isTeamFieldShrinkOrClear']) {
      expect(cond).toContain('(isOwner(userId) && reviewOk() && ' + fn + '())');
    }
  });
});

describe('寫入：審查帳號全拒（即使角色是 super_admin）', () => {
  beforeAll(seedWorld);
  const rows = parseAllows(RULES).filter(a => a.kind === 'write' && a.category === 'gated');
  const cases = [];
  for (const r of rows) {
    const ops = r.ops.flatMap(o => (o === 'write' ? ['create', 'update', 'delete'] : [o]));
    for (const op of [...new Set(ops)]) cases.push([r.path, op]);
  }
  const concrete = p => p.replace(/\{(userId|uid|memberUid|entryUid|applicantUid|viewerUid|cheererUid)\}/g, RV_SUPER).replace(/\{[A-Za-z]+\}/g, 'x3b').replace(/^\//, '');
  test.each(cases)('%s %s', async (p, op) => {
    const target = concrete(p);
    const rv = db(RV_SUPER, { ...live(), role: 'super_admin' });
    if (op === 'create') { await unseed(target); await assertFails(setDoc(doc(rv, ...target.split('/')), { probe: 1 })); }
    else { await seed(target, { probe: 0, uid: RV_SUPER, ownerUid: RV_SUPER }); }
    if (op === 'update') await assertFails(updateDoc(doc(rv, ...target.split('/')), { probe: 2 }));
    if (op === 'delete') await assertFails(deleteDoc(doc(rv, ...target.split('/'))));
  });
});

describe('寫入：同一個 super_admin 帳號，有沒有審查標記的對照', () => {
  beforeAll(seedWorld);
  test.each(['achievements/x3b', 'badges/x3b', 'permissions/x3b', 'roleActivityCapabilities/x3b', 'matches/x3b', 'standings/x3b', 'popupAds/x3b'])('%s', async p => {
    await unseed(p);
    await assertSucceeds(setDoc(doc(db(RV_SUPER, { role: 'super_admin' }), ...p.split('/')), { probe: 1 }));
    await unseed(p);
    await assertFails(setDoc(doc(db(RV_SUPER, { ...live(), role: 'super_admin' }), ...p.split('/')), { probe: 1 }));
  });
});

describe('寫入：靠角色擋的活動主文件與使用者主文件', () => {
  beforeEach(seedWorld);
  test('一般使用者可以建活動、審查帳號不行', async () => {
    await assertSucceeds(setDoc(doc(db('owner'), 'events', 'ce_3b_ctrl'), event('ce_3b_ctrl')));
    await assertFails(setDoc(doc(db(RV, live()), 'events', 'ce_3b_rv'), { ...event('ce_3b_rv'), creatorUid: RV, delegates: [], delegateUids: [] }));
  });
  test('一般使用者可以改自己的活動標題、審查帳號不行', async () => {
    await assertSucceeds(updateDoc(doc(db('owner'), 'events', 'ev_pub'), { title: 'Edited' }));
    await assertFails(updateDoc(doc(db(RV, live()), 'events', 'ev_rv'), { title: 'Edited' }));
    await assertFails(updateDoc(doc(db(RV, live()), 'events', 'ev_pub'), { title: 'Edited' }));
  });
  test('審查帳號不能刪活動', async () => {
    await assertFails(deleteDoc(doc(db(RV, live()), 'events', 'ev_rv')));
  });
  test('一般使用者可以改自己的顯示名稱、審查帳號不行', async () => {
    await assertSucceeds(updateDoc(doc(db('owner'), 'users', 'owner'), { displayName: 'Edited' }));
    await assertFails(updateDoc(doc(db(RV, live()), 'users', RV), { displayName: 'Edited' }));
  });
});

describe('寫入白名單：只給未過期的審查帳號', () => {
  beforeEach(seedWorld);
  test('自己的站內信標已讀：未過期可、過期拒', async () => {
    await assertSucceeds(updateDoc(doc(db(RV, live()), 'users', RV, 'inbox', 'm1'), { read: true, readAt: serverTimestamp() }));
    await assertFails(updateDoc(doc(db(RV, expired()), 'users', RV, 'inbox', 'm1'), { read: false }));
  });
  test('errorLogs 建立：未過期可、過期拒', async () => {
    await assertSucceeds(setDoc(doc(db(RV, live()), 'errorLogs', 'e1'), errorLog()));
    await assertFails(setDoc(doc(db(RV, expired()), 'errorLogs', 'e2'), errorLog()));
  });
  test('reviewerExpiresAt 不是數字時不算未過期', async () => {
    await assertFails(setDoc(doc(db(RV, { ...live(), reviewerExpiresAt: String(Date.now() + 3600e3) }), 'errorLogs', 'e3'), errorLog()));
  });
  test('reviewer 不是布林 true 時白名單也不給', async () => {
    await assertFails(setDoc(doc(db(RV, { ...live(), reviewer: 'true' }), 'errorLogs', 'e4'), errorLog()));
  });
});

// FC-B src/core/error-report.ts 的上報形狀（3b3c 修正批第 3 項：審查帳號只收這個形狀）。
function errorLog(overrides = {}) {
  const base = {
    time: '2026/12/15 18:00:00',
    clientTimeIso: '2026-12-15T10:00:00.000Z',
    uid: RV,
    userName: 'Reviewer',
    role: '',
    context: 'error',
    errorCode: '',
    errorMessage: 'TypeError: x is undefined',
    errorStack: 'at a (b.js:1:1)',
    errorCategory: '',
    severityHint: '',
    noise: false,
    page: '/events/rv-demo-event-0001',
    appVersion: '0.20261215a',
    url: 'https://example.test/events/rv-demo-event-0001',
    hash: '',
    userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/131.0 Mobile',
    createdAt: serverTimestamp(),
    source: 'fcb',
  };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete base[k];
    else base[k] = v;
  }
  return base;
}

describe('errorLogs：審查帳號欄位白名單與長度上限（一般使用者照舊）', () => {
  beforeEach(seedWorld);
  const rv = () => db(RV, live());
  let n = 0;
  const id = () => 'el' + (n += 1);

  test('完整形狀＋diag 可寫；缺選填欄位也可', async () => {
    await assertSucceeds(setDoc(doc(rv(), 'errorLogs', id()), errorLog({ diag: '{"sw":"none","n":0,"assets":[]}' })));
    await assertSucceeds(setDoc(doc(rv(), 'errorLogs', id()), errorLog({ errorStack: undefined, hash: undefined, time: undefined })));
  });
  test('errorMessage／errorStack 剛好 1500 字（中文）可寫、1501 字拒', async () => {
    await assertSucceeds(setDoc(doc(rv(), 'errorLogs', id()), errorLog({ errorMessage: '錯'.repeat(1500), errorStack: '錯'.repeat(1500) })));
    await assertFails(setDoc(doc(rv(), 'errorLogs', id()), errorLog({ errorMessage: 'x'.repeat(1501) })));
    await assertFails(setDoc(doc(rv(), 'errorLogs', id()), errorLog({ errorStack: 'x'.repeat(1501) })));
  });
  test.each([
    ['多一個欄位', { extra: 'x' }],
    ['uid 不是本人', { uid: 'other' }],
    ['source 不是 fcb', { source: 'a' }],
    ['createdAt 不是伺服器時間', { createdAt: new Date('2026-01-01T00:00:00Z') }],
    ['缺 uid', { uid: undefined }],
    ['缺 errorMessage', { errorMessage: undefined }],
    ['缺 createdAt', { createdAt: undefined }],
    ['noise 為 true', { noise: true }],
    ['errorMessage 不是字串', { errorMessage: 1 }],
    ['url 超長', { url: 'x'.repeat(2001) }],
    ['userAgent 超長', { userAgent: 'x'.repeat(1001) }],
    ['diag 超長', { diag: 'x'.repeat(2501) }],
    ['context 超長', { context: 'x'.repeat(101) }],
  ])('審查帳號：%s → 拒', async (_label, overrides) => {
    await assertFails(setDoc(doc(rv(), 'errorLogs', id()), errorLog(overrides)));
  });
  test('一般使用者：任意形狀照舊可寫（舊站 A 與其他上報不受影響）', async () => {
    await assertSucceeds(setDoc(doc(db('owner'), 'errorLogs', id()), { msg: 'x' }));
    await assertSucceeds(setDoc(doc(db('owner'), 'errorLogs', id()), errorLog({ uid: 'owner', extra: 'y', noise: true })));
  });
  test('未登入：拒', async () => {
    await assertFails(setDoc(doc(env.unauthenticatedContext().firestore(), 'errorLogs', id()), errorLog()));
  });
});

describe('讀取 R1：只縮別人的資料', () => {
  beforeAll(seedWorld);
  const OTHERS = [
    ['別人的使用者文件', 'users/other'],
    ['活動報名', 'events/ev_pub/registrations/r_other'],
    ['活動出席', 'events/ev_pub/attendanceRecords/a_other'],
    ['活動留言', 'events/ev_pub/comments/c_other'],
    ['舊出席紀錄', 'attendanceRecords/a_other'],
    ['舊報名', 'registrations/r_other'],
    ['別人的出席統計', 'userAttendanceStats/other'],
    ['俱樂部賽事成員', 'clubCompMembers/tm1'],
  ];
  test.each(OTHERS)('%s：審查帳號拒、一般使用者可', async (_l, p) => {
    await assertFails(getDoc(doc(db(RV, live()), ...p.split('/'))));
    await assertSucceeds(getDoc(doc(db('owner'), ...p.split('/'))));
  });
  test.each([
    ['自己的使用者文件', 'users/' + RV],
    ['自己的出席統計', 'userAttendanceStats/' + RV],
  ])('%s：未過期可、過期拒', async (_l, p) => {
    await assertSucceeds(getDoc(doc(db(RV, live()), ...p.split('/'))));
    await assertFails(getDoc(doc(db(RV, expired()), ...p.split('/'))));
  });
  // 3b3c（顧問 §3.1862 甲）：九個設定類集合對審查帳號關閉，一般會員照舊可讀。
  test.each([
    ['角色權限', 'rolePermissions/user'],
    ['角色能力', 'roleActivityCapabilities/user'],
    ['自訂角色', 'customRoles/coach_x'],
    ['權限清單', 'permissions/p1'],
    ['站台設定', 'siteConfig/c1'],
    ['通知範本', 'notifTemplates/t1'],
    ['庫存設定', 'inv_settings/config'],
    ['分店庫存公告', 'inv_stores/s1/announcements/n1'],
    ['庫存公告', 'inv_announcements/n1'],
  ])('設定類：審查帳號（未過期、過期）拒、一般會員可：%s', async (_l, p) => {
    // 只補 seedWorld 沒建的文件，不覆寫既有的角色能力等種子。
    // inv_settings get 已由 main 收斂為庫存管理員可讀：種子把一般會員與審查帳號都列為庫存管理員，審查帳號仍只被 reviewOk() 擋。
    if (p === 'inv_settings/config') await seed(p, { v: 1, adminUids: ['owner', RV] });
    else if (/^(notifTemplates|inv_)/.test(p)) await seed(p, { v: 1 });
    await assertFails(getDoc(doc(db(RV, live()), ...p.split('/'))));
    await assertFails(getDoc(doc(db(RV, expired()), ...p.split('/'))));
    await assertSucceeds(getDoc(doc(db('owner'), ...p.split('/'))));
  });
  test('設定類集合查詢：審查帳號拒、一般會員可', async () => {
    await seed('siteConfig/c1', { v: 1 });
    await seed('customRoles/coach_x', { name: 'x' });
    await seed('notifTemplates/t1', { key: 'k' });
    for (const coll of ['customRoles', 'notifTemplates']) {
      await assertFails(getDocs(collection(db(RV, live()), coll)));
      await assertSucceeds(getDocs(collection(db('owner'), coll)));
    }
  });
  test('公開活動維持可讀', async () => {
    await assertSucceeds(getDoc(doc(db(RV, live()), 'events', 'ev_pub')));
  });
});

describe('示範活動（3b 乙 D5；目前不開讀取分支，D6 實走後再定）', () => {
  beforeAll(async () => {
    await seedWorld();
    await seed('events/' + DEMO, { ...event(DEMO), privateEvent: true, reviewerDemo: true, creatorUid: DEMO_HOST, delegates: [], delegateUids: [], endTimestamp: new Date('2099-01-02T12:00:00Z') });
    await seed('events/' + DEMO + '/registrations/r_rv', { userId: RV, uid: RV, eventId: DEMO, status: 'confirmed', participantType: 'self' });
    await seed('events/' + DEMO + '/registrationLocks/self_' + RV, { userId: RV, eventId: DEMO, status: 'active', registrationDocId: 'r_rv' });
    await seed('events/' + DEMO + '/activityRecords/ar_rv', { uid: RV, eventId: DEMO, status: 'registered' });
  });
  test('審查帳號讀示範活動主文件：可（活動主文件公開可讀）', async () => {
    await assertSucceeds(getDoc(doc(db(RV, live()), 'events', DEMO)));
  });
  test('審查帳號直寫示範活動子集合全拒', async () => {
    const rv = db(RV, live());
    await assertFails(setDoc(doc(rv, 'events', DEMO, 'registrations', 'r_new'), { userId: RV, uid: RV, eventId: DEMO, status: 'confirmed' }));
    await assertFails(updateDoc(doc(rv, 'events', DEMO, 'registrations', 'r_rv'), { status: 'cancelled' }));
    await assertFails(deleteDoc(doc(rv, 'events', DEMO, 'registrations', 'r_rv')));
    await assertFails(setDoc(doc(rv, 'events', DEMO, 'registrationLocks', 'x'), { userId: RV, eventId: DEMO }));
    await assertFails(setDoc(doc(rv, 'events', DEMO, 'activityRecords', 'x'), { uid: RV, eventId: DEMO }));
    await assertFails(updateDoc(doc(rv, 'events', DEMO, 'activityRecords', 'ar_rv'), { status: 'cancelled' }));
  });
  test('審查帳號直改示範活動主文件全拒', async () => {
    const rv = db(RV, live());
    await assertFails(updateDoc(doc(rv, 'events', DEMO), { current: 1 }));
    await assertFails(deleteDoc(doc(rv, 'events', DEMO)));
  });
  test('審查帳號讀自己的報名／活動紀錄可、鎖仍拒（D6 已加本人讀取分支 bb50e7620／bb17822fb）', async () => {
    const rv = db(RV, live());
    await assertSucceeds(getDoc(doc(rv, 'events', DEMO, 'registrations', 'r_rv')));
    await assertFails(getDoc(doc(rv, 'events', DEMO, 'registrationLocks', 'self_' + RV)));
    await assertSucceeds(getDoc(doc(rv, 'events', DEMO, 'activityRecords', 'ar_rv')));
  });
  test('對照組：一般使用者讀上面三份可（一般使用者讀取不受影響）', async () => {
    const u = db('owner');
    await assertSucceeds(getDoc(doc(u, 'events', DEMO, 'registrations', 'r_rv')));
    await assertSucceeds(getDoc(doc(u, 'events', DEMO, 'registrationLocks', 'self_' + RV)));
    await assertSucceeds(getDoc(doc(u, 'events', DEMO, 'activityRecords', 'ar_rv')));
  });
  test('審查帳號讀其他活動的報名：拒', async () => {
    await assertFails(getDoc(doc(db(RV, live()), 'events', 'ev_pub', 'registrations', 'r_other')));
  });
  test('過期審查帳號讀示範活動主文件：仍可（公開資料不因過期而改變）', async () => {
    await assertSucceeds(getDoc(doc(db(RV, expired()), 'events', DEMO)));
  });
});

describe('旗標型別：reviewer 不是 false 就當審查帳號', () => {
  beforeAll(seedWorld);
  test.each([['字串 "true"', 'true'], ['數字 1', 1], ['null', null]])('%s：寫入拒、讀別人拒', async (_l, v) => {
    await assertFails(setDoc(doc(db('owner', { reviewer: v }), 'users', 'owner', 'gamePublic', 'g1'), { v: 1 }));
    await assertFails(getDoc(doc(db('owner', { reviewer: v }), 'users', 'other')));
  });
  test.each([['沒有 reviewer key', {}], ['reviewer 為 false', { reviewer: false }]])('%s：一般使用者照舊', async (_l, claims) => {
    await assertSucceeds(setDoc(doc(db('owner', claims), 'users', 'owner', 'gamePublic', 'g1'), { v: 1 }));
    await assertSucceeds(getDoc(doc(db('owner', claims), 'users', 'other')));
  });
});

describe('保留名硬擋四處（super_admin 也不行）', () => {
  beforeEach(seedWorld);
  const su = () => db('super', { role: 'super_admin' });
  test.each(['rolePermissions', 'customRoles'])('%s：不能建或改 reviewer、可建其他角色、可刪 reviewer', async coll => {
    await assertFails(setDoc(doc(su(), coll, 'reviewer'), { permissions: [] }));
    await assertSucceeds(setDoc(doc(su(), coll, 'coach_y'), { permissions: [] }));
    await seed(coll + '/reviewer', { permissions: [] });
    await assertFails(updateDoc(doc(su(), coll, 'reviewer'), { permissions: ['event.edit_all'] }));
    await assertSucceeds(deleteDoc(doc(su(), coll, 'reviewer')));
  });
  test('userPermissionGrants：審查保留 uid 拒、其他 uid 照舊', async () => {
    for (const tail of ['0090', '0091', '0099']) {
      const uid = 'U' + '0'.repeat(28) + tail;
      await assertFails(setDoc(doc(su(), 'userPermissionGrants', uid), { uid, permissions: [] }));
    }
    for (const uid of ['owner', 'U' + '0'.repeat(28) + '0001']) {
      await assertSucceeds(setDoc(doc(su(), 'userPermissionGrants', uid), { uid, permissions: [] }));
    }
    await seed('userPermissionGrants/' + RV, { uid: RV, permissions: [] });
    await assertFails(updateDoc(doc(su(), 'userPermissionGrants', RV), { permissions: [] , enabled: true }));
  });
  test('users：super_admin 不能改審查保留 uid 的文件、改一般使用者照舊', async () => {
    await assertFails(updateDoc(doc(su(), 'users', RV), { role: 'admin' }));
    await assertSucceeds(updateDoc(doc(su(), 'users', 'other'), { role: 'coach' }));
  });
});

// ── §3.2001／§3.2002：審查帳號比照一般會員，靠 reviewerLogin/config.enabled 立即開關 ──
const CONFIG = 'reviewerLogin/config';
const OTHER_READS = [
  ['別人的使用者文件', 'users/other'],
  ['活動報名', 'events/ev_pub/registrations/r_other'],
  ['活動出席', 'events/ev_pub/attendanceRecords/a_other'],
  ['活動留言', 'events/ev_pub/comments/c_other'],
  ['舊出席紀錄', 'attendanceRecords/a_other'],
  ['舊報名', 'registrations/r_other'],
  ['別人的出席統計', 'userAttendanceStats/other'],
];
const rvComment = () => ({
  eventId: 'ev_pub', authorUid: RV, authorName: 'Demo Reviewer', authorPhoto: '', body: 'hi',
  visibility: 'public', replyLocked: false, deleted: false, createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
});

describe('開關未開：config 為 enabled:false 或不是布林 true 時審查帳號維持拒', () => {
  test.each([['enabled:false', { enabled: false }], ['enabled 為字串', { enabled: 'true' }], ['沒有 enabled 欄位', { sessionCapHours: 12 }]])('%s', async (_l, cfg) => {
    await seedWorld();
    await seed(CONFIG, cfg);
    const rv = db(RV, live());
    for (const [, p] of OTHER_READS) await assertFails(getDoc(doc(rv, ...p.split('/'))));
    await assertFails(updateDoc(doc(rv, 'users', RV), { displayName: 'Edited' }));
    await assertFails(setDoc(doc(rv, 'events', 'ev_pub', 'comments', 'c_rv'), rvComment()));
    await assertFails(setDoc(doc(rv, 'users', RV, 'gamePublic', 'g1'), { v: 1 }));
    // 白名單照舊（本人站內信已讀、errorLogs 固定形狀）
    await assertSucceeds(updateDoc(doc(rv, 'users', RV, 'inbox', 'm1'), { read: true, readAt: serverTimestamp() }));
    await assertSucceeds(setDoc(doc(rv, 'errorLogs', 'off1'), errorLog()));
  });
});

describe('開關開著（enabled:true）：未過期審查帳號比照一般會員', () => {
  beforeEach(async () => {
    await seedWorld();
    await seed(CONFIG, { enabled: true });
  });
  test.each(OTHER_READS)('讀%s：未過期可、過期拒、一般會員可', async (_l, p) => {
    await assertSucceeds(getDoc(doc(db(RV, live()), ...p.split('/'))));
    await assertFails(getDoc(doc(db(RV, expired()), ...p.split('/'))));
    await assertSucceeds(getDoc(doc(db('owner'), ...p.split('/'))));
  });
  test('查詢別人的使用者文件（uid／lineUserId 條件）：可', async () => {
    const { query, where } = require('firebase/firestore');
    await assertSucceeds(getDocs(query(collection(db(RV, live()), 'users'), where('uid', '==', 'other'))));
    await assertSucceeds(getDocs(query(collection(db(RV, live()), 'users'), where('lineUserId', '==', 'other'))));
  });
  test('留言：未過期可建立、過期拒', async () => {
    await assertSucceeds(setDoc(doc(db(RV, live()), 'events', 'ev_pub', 'comments', 'c_rv'), rvComment()));
    await assertFails(setDoc(doc(db(RV, expired()), 'events', 'ev_pub', 'comments', 'c_rv2'), rvComment()));
  });
  test('改自己的顯示名稱：可；role／uid／lineUserId 仍改不了', async () => {
    const rv = db(RV, live());
    await assertSucceeds(updateDoc(doc(rv, 'users', RV), { displayName: 'Edited' }));
    await assertFails(updateDoc(doc(rv, 'users', RV), { role: 'user' }));
    await assertFails(updateDoc(doc(rv, 'users', RV), { role: 'admin' }));
    await assertFails(updateDoc(doc(rv, 'users', RV), { uid: 'other' }));
    await assertFails(updateDoc(doc(rv, 'users', RV), { lineUserId: 'Uxxxx' }));
    await assertFails(deleteDoc(doc(rv, 'users', RV)));
  });
  test('LINE 通知綁定（lineNotify）：審查帳號不能改、一般會員照舊可改', async () => {
    const lineNotify = { bound: true, boundAt: '2026/12/17', settings: { activity: true, system: true, tournament: false } };
    await assertFails(updateDoc(doc(db(RV, live()), 'users', RV), { lineNotify }));
    await assertFails(updateDoc(doc(db(RV, live()), 'users', RV), { lineNotify: null }));
    await assertFails(updateDoc(doc(db(RV, live()), 'users', RV), { displayName: 'Edited2', lineNotify }));
    await assertSucceeds(updateDoc(doc(db('owner'), 'users', 'owner'), { lineNotify }));
  });
  test('不能自建權限文件（rolePermissions／customRoles／userPermissionGrants）', async () => {
    const rv = db(RV, live());
    await assertFails(setDoc(doc(rv, 'rolePermissions', 'reviewer'), { permissions: ['event.edit_all'] }));
    await assertFails(setDoc(doc(rv, 'customRoles', 'reviewer'), { permissions: [] }));
    await assertFails(setDoc(doc(rv, 'userPermissionGrants', RV), { uid: RV, permissions: ['event.edit_all'] }));
  });
  test('本人子文件寫入（gamePublic）：未過期可、過期拒', async () => {
    await assertSucceeds(setDoc(doc(db(RV, live()), 'users', RV, 'gamePublic', 'g1'), { v: 1 }));
    await assertFails(setDoc(doc(db(RV, expired()), 'users', RV, 'gamePublic', 'g2'), { v: 1 }));
  });
  test('errorLogs 欄位白名單（R3）開關開著仍只收固定形狀', async () => {
    const rv = db(RV, live());
    await assertSucceeds(setDoc(doc(rv, 'errorLogs', 'on1'), errorLog()));
    await assertFails(setDoc(doc(rv, 'errorLogs', 'on2'), { msg: 'x' }));
    await assertFails(setDoc(doc(rv, 'errorLogs', 'on3'), errorLog({ extra: 'x' })));
    await assertFails(setDoc(doc(rv, 'errorLogs', 'on4'), errorLog({ uid: 'other' })));
    await assertFails(setDoc(doc(rv, 'errorLogs', 'on5'), errorLog({ errorMessage: 'x'.repeat(1501) })));
    await assertFails(setDoc(doc(rv, 'errorLogs', 'on6'), errorLog({ noise: true })));
    await assertSucceeds(setDoc(doc(db('owner'), 'errorLogs', 'on7'), { msg: 'x' }));
  });
  test('旗標不是布林 true 的帳號不因開關放行', async () => {
    await assertFails(getDoc(doc(db('owner', { reviewer: 'true', reviewerExpiresAt: Date.now() + 3600e3 }), 'users', 'other')));
    await assertFails(getDoc(doc(db(RV, { ...live(), reviewerExpiresAt: String(Date.now() + 3600e3) }), 'users', 'other')));
  });
  test('開關關閉後下一個請求立即拒（同一 token）', async () => {
    const rv = db(RV, live());
    await assertSucceeds(getDoc(doc(rv, 'users', 'other')));
    await seed(CONFIG, { enabled: false });
    await assertFails(getDoc(doc(rv, 'users', 'other')));
    await unseed(CONFIG);
    await assertFails(getDoc(doc(rv, 'users', 'other')));
  });
});
