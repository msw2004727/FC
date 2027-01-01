/**
 * Cloud Functions — unit tests (mock-based)
 *
 * Tests the pure logic extracted from functions/index.js.
 * Since Cloud Functions depend on Firebase Admin SDK,
 * we mock the SDK and test the validation/business logic.
 *
 * Covers 30 exported functions' input validation and key decision logic.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const {
  createSportsApiProScoreboardExports,
  __test: sportsApiProTest,
} = require('../../functions/scoreboard-sportsapipro');
const { createNotificationGuards } = require('../../functions/notification-guards');
const { createRelationSandbox } = require('./notification-guards-test-helpers');
const { resolveTeamSnapshot } = require('../../functions/team-membership-core');
const { createTeamJoinRequestDelivery } = require('../../functions/team-join-request-delivery');
const { normalizeMembership } = require('../../functions/team-join-review');

// ===========================================================================
// Constants extracted from functions/index.js:27-74
// ===========================================================================
const VALID_ROLES = new Set([
  "user", "coach", "captain", "venue_owner", "admin", "super_admin",
]);
const DISABLED_PERMISSION_CODES = new Set(["admin.roles.entry"]);
const LEGACY_PERMISSION_CODE_REPLACEMENTS = Object.freeze({
  "event.edit_own": "event.edit_self",
  "event.delete_own": "event.delete_self",
  "event.scan_qr": "event.scan",
  "event.view_participants": "event.view_registrations",
  "team.manage_own": "team.manage_self",
  "team.approve_join": "team.review_join",
  "team.create_team_event": "team.create_event",
  "team.toggle_event_public": "team.toggle_event_visibility",
  "admin.teams.entry": "team.manage.entry",
  "admin.scoreboard.entry": "",
});
const ROLE_LEVELS = Object.freeze({
  user: 0, coach: 1, captain: 2, venue_owner: 3, admin: 4, super_admin: 5,
});
const INHERENT_ROLE_PERMISSIONS = Object.freeze({
  coach:       [],
  captain:     [],
  venue_owner: [],
  super_admin: ["admin.repair.event_blocklist", "admin.seo.entry"],
});
const DEFAULT_ROLE_ENTRY_PERMISSION_RULES = Object.freeze([
  { code: "activity.manage.entry", minRole: "coach" },
  { code: "admin.tournaments.entry", minRole: "coach" },
  { code: "team.manage.entry", minRole: "captain" },
  { code: "admin.games.entry", minRole: "admin" },
  { code: "admin.users.entry", minRole: "admin" },
  { code: "admin.banners.entry", minRole: "admin" },
  { code: "admin.shop.entry", minRole: "admin" },
  { code: "admin.messages.entry", minRole: "admin" },
  { code: "admin.seo.entry", minRole: "admin" },
  { code: "admin.repair.entry", minRole: "admin" },
  { code: "admin.dashboard.entry", minRole: "super_admin" },
  { code: "admin.usage.entry", minRole: "super_admin" },
  { code: "admin.ads.entry", minRole: "super_admin" },
  { code: "admin.themes.entry", minRole: "super_admin" },
  { code: "admin.exp.entry", minRole: "super_admin" },
  { code: "admin.auto_exp.entry", minRole: "super_admin" },
  { code: "admin.notif.entry", minRole: "super_admin" },
  { code: "admin.announcements.entry", minRole: "super_admin" },
  { code: "admin.achievements.entry", minRole: "super_admin" },
  { code: "admin.logs.entry", minRole: "super_admin" },
  { code: "admin.inactive.entry", minRole: "super_admin" },
]);
const DEFAULT_ADMIN_PERMISSION_CODES = Object.freeze([
  "team.create",
  "team.manage_all",
  "event.edit_all",
  "admin.tournaments.manage_all",
  "admin.tournaments.end",
  "admin.tournaments.reopen",
  "admin.tournaments.delete",
]);
const USER_PERMISSION_GRANT_ALLOWED_CODES = new Set([
  ...DEFAULT_ROLE_ENTRY_PERMISSION_RULES.map(rule => rule.code),
  "event.create",
  "event.edit_self",
  "event.edit_all",
  "event.delete_self",
  "event.delete",
  "event.publish",
  "event.scan",
  "event.manual_checkin",
  "event.view_registrations",
  "admin.tournaments.create",
  "admin.tournaments.manage_all",
  "admin.tournaments.review",
  "admin.tournaments.end",
  "admin.tournaments.reopen",
  "admin.tournaments.delete",
  "team.create",
  "team.manage_all",
  "team.manage_self",
  "team.review_join",
  "team.assign_coach",
  "team.create_event",
  "team.toggle_event_visibility",
  "admin.users.edit_profile",
  "admin.users.change_role",
  "admin.users.restrict",
  "admin.messages.compose",
  "admin.messages.delete",
  "admin.repair.team_join_repair",
  "admin.repair.no_show_adjust",
  "admin.repair.data_sync",
  "admin.repair.event_blocklist",
  "activity.view_noshow",
  "admin.logs.error_read",
  "admin.logs.error_delete",
  "admin.logs.audit_read",
  "admin.notif.toggle",
  "profile.secondary_identity",
]);
const ALLOWED_AUDIT_ACTIONS = new Set([
  "login_success", "login_failure", "logout",
  "event_signup", "event_cancel_signup",
  "team_join_request", "team_join_approve", "team_join_reject",
  "role_change", "admin_user_edit",
]);
const ALLOWED_AUDIT_TARGET_TYPES = new Set([
  "system", "user", "event", "team", "message",
]);
const ALLOWED_AUDIT_RESULTS = new Set(["success", "failure"]);
const ALLOWED_AUDIT_SOURCES = new Set(["web", "liff", "system", "cloud_function"]);
const LINE_NOTIFICATION_FORCED_SOURCES = [
  "template:waitlist_promoted",
  "template:event_cancelled",
  "template:event_changed",
];
const LINE_NOTIFICATION_TOGGLE_ALLOWED_KEYS = new Set([
  "category_activity",
  "category_system",
  "category_tournament",
  "type_signup_success",
  "type_cancel_signup",
  "type_waitlist_demoted",
  "type_event_relisted",
  "type_role_upgrade",
  "type_welcome",
]);
const SECONDARY_IDENTITY_PERMISSION = "profile.secondary_identity";

// ===========================================================================
// Extracted validation logic
// ===========================================================================

/** createCustomToken input validation (index.js ~line 90-110) */
function validateCreateCustomTokenInput(data, auth) {
  if (!auth) return { error: 'unauthenticated', msg: 'Unauthenticated' };
  if (!data.accessToken || typeof data.accessToken !== 'string')
    return { error: 'invalid-argument', msg: 'Missing LINE access token' };
  return null;
}

/** writeAuditLog input validation (index.js ~line 150-190) */
function validateAuditLogInput(data) {
  if (!data.action || !ALLOWED_AUDIT_ACTIONS.has(data.action))
    return { error: 'invalid-argument', msg: 'Invalid audit action' };
  if (data.targetType && !ALLOWED_AUDIT_TARGET_TYPES.has(data.targetType))
    return { error: 'invalid-argument', msg: 'Invalid target type' };
  if (data.result && !ALLOWED_AUDIT_RESULTS.has(data.result))
    return { error: 'invalid-argument', msg: 'Invalid result' };
  if (data.source && !ALLOWED_AUDIT_SOURCES.has(data.source))
    return { error: 'invalid-argument', msg: 'Invalid source' };
  return null;
}

/** syncUserRole validation (index.js ~line 400-420) */
function validateSyncUserRole(data, callerRole) {
  if (!data.targetUid || typeof data.targetUid !== 'string')
    return { error: 'invalid-argument', msg: 'Missing targetUid' };
  if (!data.newRole || !VALID_ROLES.has(data.newRole))
    return { error: 'invalid-argument', msg: 'Invalid role' };
  // Cannot assign a role higher than or equal to your own
  const callerLevel = ROLE_LEVELS[callerRole] || 0;
  const targetLevel = ROLE_LEVELS[data.newRole] || 0;
  if (targetLevel >= callerLevel)
    return { error: 'permission-denied', msg: 'Cannot assign role >= own level' };
  return null;
}

/** adjustExp validation */
function validateAdjustExp(data) {
  if (!data.uid || typeof data.uid !== 'string')
    return { error: 'invalid-argument', msg: 'Missing uid' };
  if (typeof data.amount !== 'number' || !Number.isFinite(data.amount))
    return { error: 'invalid-argument', msg: 'Invalid amount' };
  return null;
}

function normalizePermissionCode(code) {
  if (typeof code !== 'string') return '';
  const trimmed = code.trim();
  if (!trimmed || DISABLED_PERMISSION_CODES.has(trimmed)) return '';
  if (Object.prototype.hasOwnProperty.call(LEGACY_PERMISSION_CODE_REPLACEMENTS, trimmed)) {
    return LEGACY_PERMISSION_CODE_REPLACEMENTS[trimmed] || '';
  }
  return trimmed;
}

function sanitizePermissionCodeList(codes) {
  return Array.from(new Set(
    (Array.isArray(codes) ? codes : [])
      .map(code => normalizePermissionCode(code))
      .filter(Boolean)
  ));
}

function sanitizeUserPermissionGrantCodeList(codes) {
  return Array.from(new Set(
    (Array.isArray(codes) ? codes : [])
      .filter(code => typeof code === 'string')
      .map(code => code.trim())
      .filter(code => code
        && normalizePermissionCode(code) === code
        && USER_PERMISSION_GRANT_ALLOWED_CODES.has(code))
  ));
}

function getDefaultRolePermissions(roleKey) {
  const safeRole = normalizeRole(roleKey);
  if (safeRole === 'user') return [];
  const roleLevel = ROLE_LEVELS[safeRole] || 0;
  const defaults = [];

  DEFAULT_ROLE_ENTRY_PERMISSION_RULES.forEach(rule => {
    if (roleLevel >= (ROLE_LEVELS[rule.minRole] || 0)) {
      defaults.push(rule.code);
    }
  });

  if (roleLevel >= ROLE_LEVELS.coach) defaults.push('activity.view_noshow');
  if (roleLevel >= ROLE_LEVELS.admin) defaults.push(...DEFAULT_ADMIN_PERMISSION_CODES);
  if (roleLevel >= ROLE_LEVELS.super_admin) defaults.push('admin.notif.toggle');

  return sanitizePermissionCodeList(defaults);
}

function resolveStoredRolePermissions(roleKey, snapshot) {
  const safeRole = normalizeRole(roleKey);
  if (safeRole === 'user' || safeRole === 'super_admin') return [];
  if (!snapshot?.exists) return getDefaultRolePermissions(safeRole);
  const data = snapshot.data || {};
  if (!Object.prototype.hasOwnProperty.call(data, 'permissions')) {
    return getDefaultRolePermissions(safeRole);
  }
  return sanitizePermissionCodeList(data.permissions);
}

function resolveUserPermissionGrants(snapshot) {
  if (!snapshot?.exists) return [];
  const data = snapshot.data || {};
  if (data.enabled === false) return [];
  return sanitizeUserPermissionGrantCodeList(data.permissions);
}

function resolveEffectivePermissions(userRole, rolePermissions, userPermissionGrants) {
  const inherent = INHERENT_ROLE_PERMISSIONS[userRole] || [];
  return Array.from(new Set([
    ...sanitizePermissionCodeList(rolePermissions),
    ...sanitizePermissionCodeList(userPermissionGrants),
    ...inherent,
  ]));
}

/** Permission check: inherent + dynamic */
function hasPermission(userRole, dynamicPermissions, permCode) {
  if (DISABLED_PERMISSION_CODES.has(permCode)) return false;
  const inherent = INHERENT_ROLE_PERMISSIONS[userRole] || [];
  if (inherent.includes(permCode)) return true;
  return (dynamicPermissions || []).includes(permCode);
}

function canUseSecondaryIdentityAccess(access) {
  return !!access
    && access.hasPermission(SECONDARY_IDENTITY_PERMISSION);
}

function normalizeRole(role) {
  const normalized = String(role || '').trim().toLowerCase();
  return VALID_ROLES.has(normalized) ? normalized : 'user';
}

function isRoleAdminOrAbove(role) {
  const safeRole = normalizeRole(role);
  return safeRole === 'admin' || safeRole === 'super_admin';
}

function isTournamentTeamOfficerForData(team, uid) {
  if (!team || !uid) return false;
  const safeUid = String(uid || '').trim();
  if (!safeUid) return false;
  const leaderUids = Array.isArray(team.leaderUids)
    ? team.leaderUids.map(item => String(item || '').trim())
    : [];
  return String(team.captainUid || '').trim() === safeUid
    || String(team.creatorUid || '').trim() === safeUid
    || String(team.ownerUid || '').trim() === safeUid
    || String(team.leaderUid || '').trim() === safeUid
    || leaderUids.includes(safeUid);
}

function addTeamStaffUidsToSet(targetSet, teamData = {}) {
  if (!targetSet || typeof targetSet.add !== 'function') return;
  const addUid = value => {
    const safeValue = String(value || '').trim();
    if (safeValue) targetSet.add(safeValue);
  };
  addUid(teamData?.captainUid);
  addUid(teamData?.creatorUid);
  addUid(teamData?.ownerUid);
  addUid(teamData?.leaderUid);
  if (Array.isArray(teamData?.leaderUids)) teamData.leaderUids.forEach(addUid);
  if (Array.isArray(teamData?.coachUids)) teamData.coachUids.forEach(addUid);
}

function getUserTeamIdSetFromData(userData) {
  const ids = new Set();
  const add = value => {
    const safeValue = String(value || '').trim();
    if (safeValue) ids.add(safeValue);
  };
  if (Array.isArray(userData?.teamIds)) userData.teamIds.forEach(add);
  add(userData?.teamId);
  return ids;
}

function isUserDataInTeam(userData, teamId) {
  const safeTeamId = String(teamId || '').trim();
  return !!safeTeamId && getUserTeamIdSetFromData(userData).has(safeTeamId);
}

function canApplyFriendlyTournamentForTeam(callerRole, team, callerUid, userData, teamId = team?.id) {
  return isTournamentTeamOfficerForData(team, callerUid)
    || (isRoleAdminOrAbove(callerRole) && isUserDataInTeam(userData, teamId));
}

function cfBuildTeamReservationMemberUidSet(teamData, userDocs = []) {
  const memberUidSet = new Set();
  const addUid = value => {
    const safeValue = String(value || '').trim();
    if (safeValue) memberUidSet.add(safeValue);
  };
  userDocs.forEach(doc => {
    const data = doc.data || {};
    addUid(doc.id);
    addUid(data.uid);
    addUid(data.lineUserId);
  });
  addTeamStaffUidsToSet(memberUidSet, teamData);
  return memberUidSet;
}

function getTournamentSportTagFromData(data) {
  return String(data?.sportTag || data?.sport || '').trim();
}

function assertTournamentSportCompatibleData(tournament, teamData, hostTeamData = null) {
  const tournamentSport = getTournamentSportTagFromData(tournament) || getTournamentSportTagFromData(hostTeamData);
  const teamSport = getTournamentSportTagFromData(teamData);
  if (!tournamentSport) return 'TOURNAMENT_SPORT_REQUIRED';
  if (!teamSport) return 'TEAM_SPORT_REQUIRED';
  if (tournamentSport !== teamSport) return 'TOURNAMENT_TEAM_SPORT_MISMATCH';
  return 'ok';
}

function validateCreateFriendlyTournamentHost(callerRole, team, callerUid, hostTeamId = team?.id) {
  const safeHostTeamId = String(hostTeamId || '').trim();
  const isAdmin = isRoleAdminOrAbove(callerRole);
  if (!safeHostTeamId) {
    return isAdmin
      ? { ok: true, hostParticipatesAllowed: false }
      : { ok: false, error: 'HOST_TEAM_REQUIRED' };
  }
  if (!team) return { ok: false, error: 'not-found' };
  const isOfficer = isTournamentTeamOfficerForData(team, callerUid);
  if (!isAdmin && !isOfficer) return { ok: false, error: 'permission-denied' };
  return { ok: true, hostParticipatesAllowed: isOfficer };
}

function isTournamentApplicationTerminalStatus(status) {
  const safeStatus = String(status || '').trim().toLowerCase();
  return ['cancelled', 'withdrawn', 'removed', 'rejected'].includes(safeStatus);
}

function shouldBlockFriendlyTournamentApply(existingApplicationStatus, entryExists) {
  if (entryExists) return true;
  if (!existingApplicationStatus) return false;
  return !isTournamentApplicationTerminalStatus(existingApplicationStatus);
}

function cfBuildRegisteredTeamIdsFromEntries(entries, options = {}) {
  const removedTeamId = String(options.removedTeamId || '').trim();
  const additionalTeamId = String(options.additionalTeamId || '').trim();
  const ids = new Set();
  entries.forEach(data => {
    const status = String(data.entryStatus || '').trim().toLowerCase();
    const teamId = String(data.teamId || '').trim();
    if (!teamId || teamId === removedTeamId) return;
    if (status === 'approved') ids.add(teamId);
    if (status === 'host' && data.countsTowardLimit !== false) ids.add(teamId);
  });
  if (additionalTeamId && additionalTeamId !== removedTeamId) ids.add(additionalTeamId);
  return Array.from(ids);
}

function cfIsCompanionPseudoUid(value) {
  return String(value || '').trim().startsWith('comp_');
}

function cfIsLineUid(value) {
  return /^U[a-f0-9]{32}$/i.test(String(value || '').trim());
}

function cfIsCompanionAttendanceSelfCandidate(data = {}) {
  const uid = String(data.uid || '').trim();
  const participantType = String(data.participantType || 'self').trim();
  const companionId = String(data.companionId || '').trim();
  return cfIsCompanionPseudoUid(uid) && participantType === 'self' && !companionId;
}

function cfBuildCompanionAttendanceRepairPatch(attData = {}, regData = {}) {
  if (!cfIsCompanionAttendanceSelfCandidate(attData)) return null;
  if (!cfIsLineUid(regData.userId)) return null;
  if (String(regData.status || 'confirmed').toLowerCase() === 'cancelled') return null;
  if (String(regData.status || 'confirmed').toLowerCase() === 'removed') return null;
  return {
    uid: regData.userId,
    userName: regData.userName || '',
    participantType: 'companion',
    companionId: regData.companionId || attData.uid,
    companionName: regData.companionName || attData.userName || '',
    companionAttendancePreviousUid: attData.uid,
  };
}

/** registerForEvent CF: duplicate detection logic */
function cfIsCourseLinkedRegistration(reg = {}) {
  return String(reg.source || '') === 'eduCourseLesson'
    || String(reg.courseLinkSource || '') === 'eduCourseLesson'
    || !!String(reg.courseLinkId || '').trim()
    || !!String(reg.courseStudentId || '').trim();
}

function cfRegistrationUniqueKey(reg = {}) {
  const courseStudentId = String(reg.courseStudentId || '').trim();
  if (courseStudentId && cfIsCourseLinkedRegistration(reg)) return `course_student_${courseStudentId}`;
  const userId = String(reg.userId || '').trim();
  if (reg.participantType === 'companion') {
    return `${userId}_companion_${String(reg.companionId || '').trim()}`;
  }
  return `${userId}_self`;
}

function cfDuplicateCheck(existingRegs, participantOrUserId) {
  const participant = typeof participantOrUserId === 'string'
    ? { userId: participantOrUserId, participantType: 'self' }
    : { ...(participantOrUserId || {}), participantType: participantOrUserId?.participantType || 'self' };
  const participantKey = cfRegistrationUniqueKey(participant);
  return existingRegs.some(r =>
    (r.status === 'confirmed' || r.status === 'waitlisted')
    && (r.participantType || 'self') !== 'companion'
    && !r.companionId
    && cfRegistrationUniqueKey(r) === participantKey
  );
}

function cfCountUniqueConfirmed(regs = []) {
  const seen = new Set();
  let count = 0;
  regs.forEach(reg => {
    if (reg.status !== 'confirmed') return;
    const key = cfRegistrationUniqueKey(reg);
    if (seen.has(key)) return;
    seen.add(key);
    count++;
  });
  return count;
}

/** registerForEvent CF: status assignment */
function cfAssignStatus(confirmedInput, maxCapacity) {
  const confirmedCount = Array.isArray(confirmedInput)
    ? cfCountUniqueConfirmed(confirmedInput)
    : confirmedInput;
  return confirmedCount >= maxCapacity ? 'waitlisted' : 'confirmed';
}

function cfNormalizeBinaryGenderForRegistration(value) {
  const raw = String(value || '').trim().slice(0, 20);
  const lower = raw.toLowerCase();
  if (raw === '\u7537' || lower === 'male' || lower === 'm') return 'male';
  if (raw === '\u5973' || lower === 'female' || lower === 'f') return 'female';
  return '';
}

function cfIsGenderRestricted(eventAllowedGender, userGender) {
  const allowedGender = cfNormalizeBinaryGenderForRegistration(eventAllowedGender);
  if (!allowedGender) return false;
  const normalizedGender = cfNormalizeBinaryGenderForRegistration(userGender);
  return !normalizedGender || normalizedGender !== allowedGender;
}

function getLineNotificationSettingsKey(category) {
  return category === "private" ? "system" : category;
}

function isForcedLineNotificationSource(source) {
  const safeSource = String(source || "").trim();
  return LINE_NOTIFICATION_FORCED_SOURCES.some((prefix) => safeSource.startsWith(prefix))
    || safeSource.startsWith("target:");
}

function normalizeNotificationToggles(rawToggles) {
  if (!rawToggles || typeof rawToggles !== "object" || Array.isArray(rawToggles)) {
    return {};
  }

  const next = {};
  Object.entries(rawToggles).forEach(([key, value]) => {
    if (!LINE_NOTIFICATION_TOGGLE_ALLOWED_KEYS.has(key)) return;
    if (typeof value !== "boolean") return;
    next[key] = value;
  });
  return next;
}

function shouldSkipLineNotificationByToggles(category, source, toggles) {
  if (isForcedLineNotificationSource(source)) return false;

  const safeToggles = toggles || {};
  const categoryKey = `category_${getLineNotificationSettingsKey(category)}`;
  if (safeToggles[categoryKey] === false) return true;

  const safeSource = String(source || "").trim();
  if (safeSource.startsWith("template:")) {
    const typeKey = `type_${safeSource.slice("template:".length)}`;
    if (safeToggles[typeKey] === false) return true;
  }

  return false;
}

async function getNotificationTogglesWithFallback(source, deps = {}) {
  if (isForcedLineNotificationSource(source)) return {};

  try {
    return await deps.load();
  } catch (err) {
    deps.onWarn?.(err);
    return {};
  }
}

function readCloudFunctionSource(functionName) {
  const source = fs.readFileSync(
    path.join(__dirname, '..', '..', 'functions', 'index.js'),
    'utf8'
  ).replace(/\r\n/g, '\n');
  const start = source.indexOf(`exports.${functionName}`);
  expect(start).toBeGreaterThanOrEqual(0);
  const nextExport = source.indexOf('\nexports.', start + 1);
  return source.slice(start, nextExport === -1 ? source.length : nextExport);
}

function readSourceBetween(startNeedle, endNeedle) {
  const source = fs.readFileSync(
    path.join(__dirname, '..', '..', 'functions', 'index.js'),
    'utf8'
  ).replace(/\r\n/g, '\n');
  const start = source.indexOf(startNeedle);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = endNeedle ? source.indexOf(endNeedle, start + startNeedle.length) : -1;
  return source.slice(start, end === -1 ? source.length : end);
}

// 3a W5：cancelRegistration 交易本體抽到 runCancelRegistrationCore；原始碼契約改讀「核心＋刪帳號入口＋callable 外殼」整段
function readCancelRegistrationSource() {
  return readSourceBetween('async function runCancelRegistrationCore(', '\nexports.clearLateCancelRed');
}

function readCancelRegistrationTransactionSource() {
  const fnSource = readSourceBetween('async function runCancelRegistrationCore(', 'async function cancelEventRegistrationsForAccountDeletion');
  // 測試同步更新（3a W5）：交易本體在核心內，改找 return db.runTransaction，結尾為核心內兩格縮排的 });
  const txStart = fnSource.indexOf('return db.runTransaction');
  expect(txStart).toBeGreaterThanOrEqual(0);
  const txEnd = fnSource.indexOf('\n  });', txStart);
  expect(txEnd).toBeGreaterThan(txStart);
  return fnSource.slice(txStart, txEnd);
}

function findAllIndexes(source, needle) {
  const indexes = [];
  let index = source.indexOf(needle);
  while (index !== -1) {
    indexes.push(index);
    index = source.indexOf(needle, index + needle.length);
  }
  return indexes;
}

class TestHttpsError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

const PM_TEST_UID_A = `U${'a'.repeat(32)}`;
const PM_TEST_UID_B = `U${'b'.repeat(32)}`;
const PM_TEST_CONVERSATION_ID = `pm_${[PM_TEST_UID_A, PM_TEST_UID_B].sort().join('_')}`;

function loadPrivateMessageCallables(db, consoleImpl = console) {
  const helperSource = readSourceBetween('const PM_UID_RE', 'async function pmGetUserByUid');
  const markReadSource = readSourceBetween(
    'exports.markPrivateConversationRead',
    'async function pmUpdateOwnMessage'
  );
  const updateSource = readSourceBetween(
    'async function pmUpdateOwnMessage',
    'exports.getPrivateMessageSettings'
  );
  const sandbox = {
    db,
    crypto: require('crypto'),
    HttpsError: TestHttpsError,
    contentGate: { screen: async () => null },
    onCall: (options, handler) => ({ options, handler }),
    FieldValue: { delete: () => ({ __pmFieldDelete: true }) },
    Timestamp: {
      fromDate: date => ({
        millis: date.getTime(),
        toDate: () => new Date(date.getTime()),
        toMillis: () => date.getTime(),
      }),
      fromMillis: millis => ({
        millis,
        toDate: () => new Date(millis),
        toMillis: () => millis,
      }),
    },
    exports: {},
    console: consoleImpl,
  };
  vm.runInNewContext(`
    const PM_DEFAULT_SETTINGS = Object.freeze({ allowUserToUserPm: false });
    const PM_MAX_BODY_LENGTH = 300;
    const PM_MESSAGE_LIMIT = 50;
    const PM_AUDIT_RETENTION_DAYS = 180;
    ${helperSource}
    ${markReadSource}
    ${updateSource}
    globalThis.__pmCallables = {
      markPrivateConversationRead: exports.markPrivateConversationRead,
      editPrivateMessage: exports.editPrivateMessage,
      recallPrivateMessage: exports.recallPrivateMessage,
    };
  `, sandbox, { filename: 'private-message-callables.vm.js' });
  return sandbox.__pmCallables;
}

function pmTestClone(value) {
  if (Array.isArray(value)) return value.map(pmTestClone);
  if (!value || typeof value !== 'object') return value;
  if (value instanceof Date) return new Date(value.getTime());
  return Object.entries(value).reduce((copy, [key, item]) => {
    copy[key] = pmTestClone(item);
    return copy;
  }, {});
}

function pmTestReadField(data, fieldPath) {
  return String(fieldPath || '').split('.').reduce(
    (value, key) => (value == null ? undefined : value[key]),
    data
  );
}

function pmTestSetField(target, fieldPath, value) {
  const parts = String(fieldPath || '').split('.');
  let cursor = target;
  parts.slice(0, -1).forEach(part => {
    if (!cursor[part] || typeof cursor[part] !== 'object' || Array.isArray(cursor[part])) {
      cursor[part] = {};
    }
    cursor = cursor[part];
  });
  cursor[parts[parts.length - 1]] = pmTestClone(value);
}

function pmTestMergeData(existing, patch, merge) {
  const next = merge ? pmTestClone(existing || {}) : {};
  Object.entries(patch || {}).forEach(([key, value]) => {
    if (value && value.__pmFieldDelete === true) {
      delete next[key];
      return;
    }
    if (value && typeof value.__pmIncrement === 'number') {
      const current = Number(pmTestReadField(next, key) || 0);
      value = current + value.__pmIncrement;
    }
    if (key.includes('.')) pmTestSetField(next, key, value);
    else next[key] = pmTestClone(value);
  });
  return next;
}

class PmMemoryDocumentReference {
  constructor(db, pathValue) {
    this._db = db;
    this.path = pathValue;
    this.id = pathValue.split('/').pop();
  }

  collection(name) {
    return new PmMemoryCollectionReference(this._db, `${this.path}/${name}`);
  }
}

class PmMemoryCollectionReference {
  constructor(db, pathValue) {
    this._db = db;
    this.path = pathValue;
  }

  doc(id) {
    return new PmMemoryDocumentReference(this._db, `${this.path}/${id}`);
  }

  where(field, operator, value) {
    return new PmMemoryQuery(this._db, this.path, [{ field, operator, value }], null);
  }
}

class PmMemoryQuery {
  constructor(db, pathValue, filters = [], queryLimit = null) {
    this._db = db;
    this.path = pathValue;
    this.filters = filters;
    this.queryLimit = queryLimit;
  }

  where(field, operator, value) {
    return new PmMemoryQuery(
      this._db,
      this.path,
      [...this.filters, { field, operator, value }],
      this.queryLimit
    );
  }

  limit(value) {
    return new PmMemoryQuery(this._db, this.path, this.filters, Number(value));
  }
}

function pmMemoryDocumentSnapshot(ref, data) {
  const exists = data !== undefined;
  return {
    id: ref.id,
    ref,
    exists,
    data: () => (exists ? pmTestClone(data) : undefined),
  };
}

class PmMemoryTransaction {
  constructor(db, attempt) {
    this.db = db;
    this.attempt = attempt;
    this.operations = [];
    this.readVersions = new Map();
    this.queryVersions = new Map();
    this.writes = [];
    this.hasWrites = false;
  }

  async get(target) {
    if (this.hasWrites) throw new Error('transaction read attempted after write');
    if (target instanceof PmMemoryQuery) {
      this.queryVersions.set(target.path, this.db._collectionVersion(target.path));
      const docs = this.db._query(target);
      docs.forEach(doc => this.readVersions.set(doc.ref.path, this.db._version(doc.ref.path)));
      this.operations.push({
        type: 'read-query',
        path: target.path,
        limit: target.queryLimit,
        size: docs.length,
      });
      return { docs, size: docs.length, empty: docs.length === 0 };
    }
    this.readVersions.set(target.path, this.db._version(target.path));
    this.operations.push({ type: 'read-doc', path: target.path });
    return pmMemoryDocumentSnapshot(target, this.db._raw(target.path));
  }

  // 3c：sendPrivateMessage 用 getAll 讀封鎖邊與開關（逐一照 get 記錄）。
  async getAll(...refs) {
    const snaps = [];
    for (const ref of refs) snaps.push(await this.get(ref));
    return snaps;
  }

  set(ref, data, options = {}) {
    this.hasWrites = true;
    this.operations.push({ type: 'write', path: ref.path });
    this.writes.push({ type: 'set', ref, data: pmTestClone(data), merge: options.merge === true });
    return this;
  }

  update(ref, data) {
    this.hasWrites = true;
    this.operations.push({ type: 'write', path: ref.path });
    this.writes.push({ type: 'set', ref, data: pmTestClone(data), merge: true });
    return this;
  }

  hasConflict() {
    for (const [pathValue, version] of this.readVersions) {
      if (this.db._version(pathValue) !== version) return true;
    }
    for (const [pathValue, version] of this.queryVersions) {
      if (this.db._collectionVersion(pathValue) !== version) return true;
    }
    return false;
  }

  apply() {
    this.writes.forEach(write => {
      this.db._writeDirect(
        write.ref.path,
        pmTestMergeData(this.db._raw(write.ref.path), write.data, write.merge)
      );
    });
  }
}

function createPmMemoryFirestore() {
  const db = {
    _docs: new Map(),
    _versions: new Map(),
    _collectionVersions: new Map(),
    _beforeCommit: null,
    _commitFailure: null,
    _barrier: null,
    _transactionSequence: 0,
    attempts: [],
    commits: [],

    collection(name) {
      return new PmMemoryCollectionReference(this, name);
    },

    _raw(pathValue) {
      return this._docs.get(pathValue);
    },

    _version(pathValue) {
      return this._versions.get(pathValue) || 0;
    },

    _collectionVersion(pathValue) {
      return this._collectionVersions.get(pathValue) || 0;
    },

    _writeDirect(pathValue, data) {
      this._docs.set(pathValue, pmTestClone(data));
      this._versions.set(pathValue, this._version(pathValue) + 1);
      const collectionPath = pathValue.split('/').slice(0, -1).join('/');
      this._collectionVersions.set(
        collectionPath,
        this._collectionVersion(collectionPath) + 1
      );
    },

    _query(query) {
      const prefix = `${query.path}/`;
      const docs = [];
      for (const [pathValue, data] of this._docs) {
        if (!pathValue.startsWith(prefix)) continue;
        const relativePath = pathValue.slice(prefix.length);
        if (!relativePath || relativePath.includes('/')) continue;
        const matches = query.filters.every(filter => {
          if (filter.operator !== '==') throw new Error(`unsupported operator ${filter.operator}`);
          return pmTestReadField(data, filter.field) === filter.value;
        });
        if (!matches) continue;
        docs.push(pmMemoryDocumentSnapshot(
          new PmMemoryDocumentReference(this, pathValue),
          data
        ));
      }
      docs.sort((left, right) => left.id.localeCompare(right.id));
      return Number.isFinite(query.queryLimit)
        ? docs.slice(0, query.queryLimit)
        : docs;
    },

    seed(pathValue, data) {
      this._writeDirect(pathValue, data);
      return this;
    },

    get(pathValue) {
      return pmTestClone(this._raw(pathValue));
    },

    has(pathValue) {
      return this._docs.has(pathValue);
    },

    directCollection(pathValue) {
      const prefix = `${pathValue}/`;
      return Array.from(this._docs.entries())
        .filter(([itemPath]) => {
          if (!itemPath.startsWith(prefix)) return false;
          const relativePath = itemPath.slice(prefix.length);
          return !!relativePath && !relativePath.includes('/');
        })
        .map(([itemPath, data]) => ({ path: itemPath, data: pmTestClone(data) }));
    },

    interleaveBeforeCommitOnce(callback) {
      this._beforeCommit = callback;
    },

    failNextCommit(err) {
      this._commitFailure = err;
    },

    holdNextTransactions(count) {
      let release;
      this._barrier = {
        count,
        waiting: 0,
        promise: new Promise(resolve => { release = resolve; }),
        release,
      };
    },

    async _waitAtBarrier(attempt) {
      const barrier = this._barrier;
      if (!barrier || attempt !== 1) return;
      barrier.waiting += 1;
      if (barrier.waiting >= barrier.count) barrier.release();
      await barrier.promise;
      if (this._barrier === barrier) this._barrier = null;
    },

    async runTransaction(callback) {
      const transactionId = ++this._transactionSequence;
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        const tx = new PmMemoryTransaction(this, attempt);
        const result = await callback(tx);
        this.attempts.push({ transactionId, attempt, operations: tx.operations.slice() });
        if (this._beforeCommit) {
          const beforeCommit = this._beforeCommit;
          this._beforeCommit = null;
          await beforeCommit(this);
        }
        await this._waitAtBarrier(attempt);
        if (tx.hasConflict()) continue;
        if (this._commitFailure) {
          const commitFailure = this._commitFailure;
          this._commitFailure = null;
          throw commitFailure;
        }
        tx.apply();
        this.commits.push({ transactionId, attempt, writeCount: tx.writes.length });
        return result;
      }
      const retryError = new Error('transaction retry limit exceeded');
      retryError.code = 'aborted';
      throw retryError;
    },
  };
  return db;
}

function pmTestThreadPath(uid) {
  return `users/${uid}/pmThreads/${PM_TEST_CONVERSATION_ID}`;
}

function pmTestStatePath(uid) {
  return `users/${uid}/pmMeta/state`;
}

function pmTestMessagePath(uid, messageId) {
  return `${pmTestThreadPath(uid)}/messages/${messageId}`;
}

function pmTestAuditMessagePath(messageId) {
  return `pmAuditConversations/${PM_TEST_CONVERSATION_ID}/messages/${messageId}`;
}

function pmTestMessageId(index) {
  return `pmmsg_${String(index).padStart(4, '0')}`;
}

function pmSeedIncomingMessage(db, index) {
  const messageId = pmTestMessageId(index);
  const baseMessage = {
    id: messageId,
    messageId,
    conversationId: PM_TEST_CONVERSATION_ID,
    fromUid: PM_TEST_UID_B,
    toUid: PM_TEST_UID_A,
    body: `message ${index}`,
    preview: `message ${index}`,
    status: 'active',
    peerRead: false,
    createdAt: { millis: index },
    updatedAt: { millis: index },
  };
  db.seed(pmTestMessagePath(PM_TEST_UID_A, messageId), {
    ...baseMessage,
    direction: 'in',
    read: false,
  });
  db.seed(pmTestMessagePath(PM_TEST_UID_B, messageId), {
    ...baseMessage,
    direction: 'out',
    read: true,
  });
  db.seed(pmTestAuditMessagePath(messageId), {
    ...baseMessage,
    readBy: { [PM_TEST_UID_B]: { millis: index } },
    editHistory: [],
  });
  return messageId;
}

function pmSeedUnreadScenario(db, count, options = {}) {
  const includeThread = options.includeThread !== false;
  const includeMeta = options.includeMeta !== false;
  const threadUnread = options.threadUnread == null ? count : options.threadUnread;
  const metaUnread = options.metaUnread == null ? count : options.metaUnread;
  let lastMessageId = '';
  for (let index = 1; index <= count; index += 1) {
    lastMessageId = pmSeedIncomingMessage(db, index);
  }
  if (includeThread) {
    db.seed(pmTestThreadPath(PM_TEST_UID_A), {
      conversationId: PM_TEST_CONVERSATION_ID,
      peerUid: PM_TEST_UID_B,
      lastMessageId,
      unreadCount: threadUnread,
    });
  }
  if (includeMeta) {
    db.seed(pmTestStatePath(PM_TEST_UID_A), { unreadTotal: metaUnread, threadCount: 1 });
  }
  return db;
}

function pmApplyConcurrentIncomingSend(db, index) {
  const messageId = pmSeedIncomingMessage(db, index);
  const thread = db.get(pmTestThreadPath(PM_TEST_UID_A)) || {};
  const state = db.get(pmTestStatePath(PM_TEST_UID_A)) || {};
  db.seed(pmTestThreadPath(PM_TEST_UID_A), {
    ...thread,
    lastMessageId: messageId,
    unreadCount: Number(thread.unreadCount || 0) + 1,
  });
  db.seed(pmTestStatePath(PM_TEST_UID_A), {
    ...state,
    unreadTotal: Number(state.unreadTotal || 0) + 1,
  });
}

function pmSeedEditableScenario(db, options = {}) {
  const messageId = options.messageId || 'pmmsg_edit_target';
  const ownLastMessageId = options.ownLastMessageId || messageId;
  const peerLastMessageId = options.peerLastMessageId || messageId;
  const baseMessage = {
    id: messageId,
    messageId,
    conversationId: PM_TEST_CONVERSATION_ID,
    fromUid: PM_TEST_UID_A,
    toUid: PM_TEST_UID_B,
    body: 'original body',
    preview: 'original body',
    status: 'active',
    peerRead: false,
    editVersion: 0,
  };
  db.seed(pmTestMessagePath(PM_TEST_UID_A, messageId), {
    ...baseMessage,
    direction: 'out',
    read: true,
  });
  db.seed(pmTestMessagePath(PM_TEST_UID_B, messageId), {
    ...baseMessage,
    direction: 'in',
    read: options.peerRead === true,
  });
  db.seed(pmTestAuditMessagePath(messageId), {
    ...baseMessage,
    readBy: { [PM_TEST_UID_A]: { millis: 1 } },
    editHistory: [],
  });
  db.seed(`pmAuditConversations/${PM_TEST_CONVERSATION_ID}`, {
    conversationId: PM_TEST_CONVERSATION_ID,
    lastMessageId: peerLastMessageId,
  });
  if (options.includeOwnThread !== false) {
    db.seed(pmTestThreadPath(PM_TEST_UID_A), {
      lastMessageId: ownLastMessageId,
      lastMessageBody: options.ownPreview || 'own latest preview',
      lastMessageStatus: 'active',
    });
  }
  if (options.includePeerThread !== false) {
    db.seed(pmTestThreadPath(PM_TEST_UID_B), {
      lastMessageId: peerLastMessageId,
      lastMessageBody: options.peerPreview || 'peer latest preview',
      lastMessageStatus: 'active',
    });
  }
  return messageId;
}

function expectPmReadsBeforeWrites(db) {
  db.attempts.forEach(attempt => {
    const firstWrite = attempt.operations.findIndex(operation => operation.type === 'write');
    if (firstWrite < 0) return;
    const lastRead = attempt.operations.reduce(
      (index, operation, currentIndex) => operation.type.startsWith('read-') ? currentIndex : index,
      -1
    );
    expect(lastRead).toBeLessThan(firstWrite);
  });
}

describe('education course enrollment callable source contracts', () => {
  test('batch summary callable returns summaries without serializing full enrollments', () => {
    const source = readCloudFunctionSource('listEduCourseEnrollmentSummaries');
    expect(source).toContain('if (!request.auth?.uid)');
    expect(source).toContain('normalizeEduCourseSummaryRequestIds(request.data || {})');
    expect(source).toContain('teamRef.collection("students").get()');
    expect(source).toContain('planRef.collection("enrollments").get()');
    expect(source).toContain('getCallerAccessContext(request)');
    expect(source).toContain('isTeamStaffForData(teamDoc.data, callerUid)');
    expect(source).toContain('buildCourseEnrollmentSummary');
    expect(source).toContain('includeReviewCounts: isStaff');
    expect(source).toContain('summaries[planId]');
    expect(source).not.toContain('serializeCourseEnrollment');
    expect(source).not.toContain('visibleEnrollments');
  });

  test('course enrollment summary exposes pending review count only through the summary contract', () => {
    const source = readSourceBetween(
      'function buildCourseEnrollmentSummary',
      'function normalizeEduCourseMigrationLimit'
    );
    expect(source).toContain('includeReviewCounts = false');
    expect(source).toContain('const pendingReviewCount = includeReviewCounts');
    expect(source).toContain('sanitizeStr(enrollment.status, 32).toLowerCase() === "pending"');
    expect(source).toContain('pendingReviewCount,');
  });

  test('course enrollment cancellation only cancels owned pending enrollments', () => {
    const source = readCloudFunctionSource('cancelCourseEnrollment');
    expect(source).toContain('if (!request.auth?.uid)');
    expect(source).toContain('normalizeEduCourseRequestIds(request.data || {})');
    expect(source).toContain('isStudentOwnedByUid(student, callerUid)');
    expect(source).toContain('sanitizeStr(enrollment.status, 32).toLowerCase() === "pending"');
    expect(source).toContain('sanitizeStr(enrollment._docId || enrollment.id, 100)');
    expect(source).toContain('status: "cancelled"');
    expect(source).toContain('cancelledByUid: callerUid');
    expect(source).toContain('NO_PENDING_ENROLLMENTS');
  });

  test('course roster callable projects sessions and students for signed-in callers', () => {
    const source = readCloudFunctionSource('listEduCoursePublicRoster');
    expect(source).toContain('region: "asia-east1"');
    expect(source).toContain('normalizeEduCourseSessionRequestIds(request.data || {})');
    expect(source).toContain('if (!request.auth?.uid) throw new HttpsError("unauthenticated", "Authentication required");');
    expect(source).toContain('planRef.collection("sessions").doc(sessionId)');
    expect(source).not.toContain('teamRef.collection("students").get()');
    expect(source).toContain('fetchEduRosterStudentsByIds(teamRef, studentIds)');
    expect(source).toContain('fetchEduRosterAttendanceByStudentId({ teamId, planId, sessionId, date: baseSession.date })');
    expect(source).toContain('canManageRoster ? fetchEduRosterStaffEnrollmentByStudentId(planRef, studentIds) : Promise.resolve(null)');
    expect(source).toContain('const attendanceRevision = eduRosterHash(attendanceByStudentId || {})');
    expect(source).toContain('const staffEnrollmentRevision = canManageRoster ? eduRosterHash(staffEnrollmentByStudentId || {}) : ""');
    expect(source).toContain('const forceRefresh = request.data?.forceRefresh === true && canManageRoster');
    expect(source).not.toContain('const forceRefresh = request.data?.forceRefresh === true;');
    expect(source).toContain('if (!forceRefresh) {');
    expect(source).toContain('readEduRosterSnapshot({');
    expect(source).toContain('attendanceRevision,');
    expect(source).toContain('staffEnrollmentRevision,');
    expect(source).toContain('buildEduRosterSnapshotPayload({');
    expect(source).toContain('writeEduRosterSnapshot({');
    expect(source).toContain('return finalizeEduRosterResponse({');
    expect(source).toContain('rosterPublic');
    expect(source).toContain('const canManageRoster = isStaff || isEduCourseRosterAgentForData(plan, callerUid)');
    expect(source).toContain('!canManageRoster && plan.visibleOnTeamPage === false');
    expect(source).toContain('canManageRoster,');
    expect(source).toContain('cacheSource: forceRefresh ? "refresh" : "live"');
    expect(source).not.toContain('serializeCourseEnrollment');
    expect(source).not.toContain('planRef.collection("enrollments").get()');

    const overlaySource = readSourceBetween(
      'async function applyEduRosterCallerOverlay',
      'async function finalizeEduRosterResponse'
    );
    expect(overlaySource).toContain('canSelfLeave: false');
    expect(overlaySource).toContain('canSelfLeave: true');
    expect(overlaySource).toContain('delete clean.selfUid');
    expect(overlaySource).toContain('delete clean.parentUid');

    const finalizeSource = readSourceBetween(
      'async function finalizeEduRosterResponse',
      'exports.listEduCoursePublicRoster'
    );
    expect(finalizeSource).toContain('staffEnrollmentByStudentId: canManageRoster ? payload.staffEnrollmentByStudentId || {} : null');
    expect(finalizeSource).toContain('canManageRoster ? rows : rows.filter((row) => row.canSelfLeave)');
  });

  test('course roster snapshot freshness rejects stale source revisions', () => {
    const helperSource = readSourceBetween(
      'function isEduRosterSnapshotFresh',
      'async function readEduRosterSnapshot'
    );
    const isEduRosterSnapshotFresh = new Function(
      'EDU_ROSTER_SNAPSHOT_SCHEMA_VERSION',
      `${helperSource}; return isEduRosterSnapshotFresh;`
    )(1);
    const expected = {
      scope: 'staffBase',
      studentIdsDigest: 'students-v1',
      planRevision: 'plan-v1',
      sessionRevision: 'session-v1',
      attendanceRevision: 'attendance-v1',
      staffEnrollmentRevision: 'staff-v1',
      nowMs: 1000,
    };
    const makeSnapshot = (metaOverrides = {}) => ({
      exists: true,
      data: () => ({
        schemaVersion: 1,
        scope: 'staffBase',
        payload: { students: [] },
        meta: {
          schemaVersion: 1,
          scope: 'staffBase',
          studentIdsDigest: 'students-v1',
          planRevision: 'plan-v1',
          sessionRevision: 'session-v1',
          attendanceRevision: 'attendance-v1',
          staffEnrollmentRevision: 'staff-v1',
          expiresAtMs: 2000,
          ...metaOverrides,
        },
      }),
    });

    expect(isEduRosterSnapshotFresh(makeSnapshot(), expected)).toBe(true);
    expect(isEduRosterSnapshotFresh(makeSnapshot({ attendanceRevision: 'attendance-v2' }), expected)).toBe(false);
    expect(isEduRosterSnapshotFresh(makeSnapshot({ staffEnrollmentRevision: 'staff-v2' }), expected)).toBe(false);
    expect(isEduRosterSnapshotFresh(makeSnapshot({ expiresAtMs: 999 }), expected)).toBe(false);
  });

  test('public course roster helpers avoid full scans and keep legacy fallbacks', () => {
    const studentHelper = readSourceBetween(
      'async function fetchEduRosterStudentsByIds',
      'function assignEduRosterAttendanceRecord'
    );
    expect(studentHelper).toContain('teamRef.collection("students").doc(studentId).get()');
    expect(studentHelper).toContain('teamRef.collection("students").where("id", "in", chunk).get()');
    expect(studentHelper).toContain('student id fallback failed');
    expect(studentHelper).not.toContain('teamRef.collection("students").get()');

    const attendanceHelper = readSourceBetween(
      'async function fetchEduRosterAttendanceByStudentId',
      'async function fetchEduRosterStaffEnrollmentByStudentId'
    );
    expect(attendanceHelper).toContain('legacyAttendanceByStudentId');
    expect(attendanceHelper).toContain('sessionAttendanceByStudentId');
    expect(attendanceHelper).toContain('.where("date", "==", date)');
    expect(attendanceHelper).toContain('.where("sessionId", "==", sessionId)');
    expect(attendanceHelper).toContain('catch (sessionErr)');
    expect(attendanceHelper).toContain('return mergeEduRosterAttendanceByStudentId(legacyAttendanceByStudentId, sessionAttendanceByStudentId);');

    const enrollmentHelper = readSourceBetween(
      'async function fetchEduRosterStaffEnrollmentByStudentId',
      'exports.listEduCoursePublicRoster'
    );
    expect(enrollmentHelper).toContain('planRef.collection("enrollments").where("studentId", "in", chunk).get()');
    expect(enrollmentHelper).toContain('staff enrollment query failed');
    expect(enrollmentHelper).toContain('coachNotes: sanitizeStr(enrollment.coachNotes, 2000)');
    expect(enrollmentHelper).toContain('paidAt: sanitizeStr(enrollment.paidAt, 40) || null');
    expect(enrollmentHelper).not.toContain('serializeCourseEnrollment');
    expect(enrollmentHelper).not.toContain('planRef.collection("enrollments").get()');
  });


  test('course attendance helpers preserve registered below signin and leave', () => {
    const source = readSourceBetween(
      'function getEduAttendanceRecordKind',
      'function getEduStudentIdAliases'
    );
    expect(source).toContain('if (kind === "registered") return "registered";');
    expect(source).toContain('function getEduAttendanceKindPriority');
    expect(source).toContain('if (kind === "signin") return 3;');
    expect(source).toContain('if (kind === "leave") return 2;');
    expect(source).toContain('if (kind === "registered") return 1;');
  });

  test('course roster agent helper accepts singular and list fields', () => {
    const source = readSourceBetween(
      'function getEduCourseRosterAgentUids',
      'function addTeamStaffUidsToSet'
    );
    expect(source).toContain('plan.rosterAgentUid');
    expect(source).toContain('plan.responsibleAgentUid');
    expect(source).toContain('Array.isArray(plan.rosterAgentUids)');
    expect(source).toContain('Array.isArray(plan.responsibleAgentUids)');
    expect(source).toContain('function isEduCourseRosterAgentForData');
  });

  test('self leave callable validates owner and roster membership before writing attendance', () => {
    const source = readCloudFunctionSource('saveEduCourseSelfLeave');
    expect(source).toContain('if (!request.auth?.uid)');
    expect(source).toContain('normalizeEduCourseSessionRequestIds(request.data || {})');
    expect(source).toContain('planRef.collection("sessions").doc(sessionId)');
    expect(source).toContain('teamRef.collection("students").get()');
    expect(source).toContain('rosterIds.includes(targetStudentId)');
    expect(source).toContain('isStudentOwnedByUid(student, callerUid)');
    expect(source).toContain('db.collection("eduAttendance")');
    expect(source).toContain('kind: "leave"');
    expect(source).toContain('status: "active"');
    expect(source).toContain('validateCourseLessonLinkedEventReady({ teamDoc, teamId, planId, sessionId, planSnap })');
    expect(source).toContain('const linkedSync = await syncCourseAttendanceToLinkedEvent({');
    expect(source).toContain('kind: leave ? "leave" : "registered"');
    expect(source).toContain('source: "saveEduCourseSelfLeave"');
    expect(source).toContain('COURSE_EVENT_ATTENDANCE_SYNC_FAILED');
    expect(source).not.toContain('.catch((err) => console.error("[syncCourseAttendanceToLinkedEvent:saveEduCourseSelfLeave]"');
  });


  test('self weekly course attendance callable validates owner and writes registered without touching signin', () => {
    const source = readCloudFunctionSource('saveEduCourseSelfAttendance');
    expect(source).toContain('if (!request.auth?.uid)');
    expect(source).toContain('normalizeEduCourseSessionRequestIds(request.data || {})');
    expect(source).toContain('const targetKind = sanitizeStr(request.data?.kind, 20) === "registered" ? "registered" : "leave"');
    expect(source).toContain('planRef.collection("sessions").doc(sessionId)');
    expect(source).toContain('sanitizeStr(plan.planType, 32) !== "weekly"');
    expect(source).toContain('SELF_ATTENDANCE_SESSION_CLOSED');
    expect(source).toContain('inactiveSelfAttendanceStatuses.has(sessionStatus)');
    expect(source).toContain('rosterIds.includes(targetStudentId)');
    expect(source).toContain('isStudentOwnedByUid(student, callerUid)');
    expect(source).toContain('db.collection("eduAttendance")');
    expect(source).toContain('const [dateAttendanceSnap, sessionAttendanceSnap] = await Promise.all');
    expect(source).toContain('existingDocsById');
    expect(source).toContain('if (recordSessionId && recordSessionId !== sessionId) return;');
    expect(source).toContain('if (recordDate && recordDate !== date) return;');
    expect(source).toContain('if (recordKind === "signin")');
    expect(source).toContain('hasActiveSignin');
    expect(source).toContain('signedIn: true');
    expect(source).toContain('kind: targetKind');
    expect(source).toContain('status: "active"');
    expect(source).toContain('validateCourseLessonLinkedEventReady({ teamDoc, teamId, planId, sessionId, planSnap })');
    expect(source).toContain('const linkedSync = await syncCourseAttendanceToLinkedEvent({');
    expect(source).toContain('source: "saveEduCourseSelfAttendance"');
    expect(source).toContain('COURSE_EVENT_ATTENDANCE_SYNC_FAILED');
    expect(source).not.toContain('.catch((err) => console.error("[syncCourseAttendanceToLinkedEvent]"');
  });

  test('course roster attendance merges legacy and session records by priority', () => {
    const source = readSourceBetween(
      'function mergeEduRosterAttendanceByStudentId',
      'async function fetchEduRosterStaffEnrollmentByStudentId'
    );
    expect(source).toContain('function mergeEduRosterAttendanceByStudentId');
    expect(source).toContain('getEduAttendanceKindPriority(kind) >= getEduAttendanceKindPriority(merged[studentId])');
    expect(source).toContain('const legacyAttendanceByStudentId = {};');
    expect(source).toContain('const sessionAttendanceByStudentId = {};');
    expect(source).toContain('return mergeEduRosterAttendanceByStudentId(legacyAttendanceByStudentId, sessionAttendanceByStudentId);');
  });

  test('student attendance overview callable merges roster, leave, signin, and missing states behind ownership guard', () => {
    const source = readCloudFunctionSource('getEduStudentAttendanceOverview');
    expect(source).toContain('if (!request.auth?.uid)');
    expect(source).toContain('getCallerAccessContext(request)');
    expect(source).toContain('isTeamStaffForData(teamDoc.data, callerUid)');
    expect(source).toContain('isStudentOwnedByUid(student, callerUid)');
    expect(source).toContain('teamRef.collection("coursePlans").get()');
    expect(source).toContain('entry.ref.collection("enrollments").get()');
    expect(source).toContain('entry.ref.collection("sessions").get()');
    expect(source).toContain('db.collection("eduAttendance")');
    expect(source).toContain('bySession');
    expect(source).toContain('byPlanDate');
    expect(source).toContain('buildEduAttendanceLessonStatus');
    expect(source).toContain('getEduStudentIdAliases(student, targetStudentId)');
    expect(source).toContain('getEduStudentPlanStartDate(student, enrollments)');
    expect(source).toContain('buildEduWeeklyAttendanceDates(plan, todayKey, studentPlanStartKey)');
    expect(source).toContain('studentIdAliases.some((id) => rosterIds.includes(id))');
    expect(source).toContain('date < studentPlanStartKey');
    expect(source).toContain('finalizeEduAttendanceSummary(summary)');
    expect(source).toContain('lessons.sort');
    const startDateHelper = readSourceBetween(
      'function getEduStudentPlanStartDate',
      'function createEduAttendanceSummary'
    );
    expect(startDateHelper).toContain('student?.enrolledAt');
    expect(startDateHelper).toContain('enrollment.reviewedAt');
    expect(startDateHelper).toContain('enrollment.appliedAt');
    const summaryHelper = readSourceBetween(
      'function createEduAttendanceSummary',
      'function buildEduAttendanceLessonStatus'
    );
    expect(summaryHelper).toContain('missing: 0');
    expect(summaryHelper).toContain('attendanceRate: 0');
    expect(summaryHelper).toContain('summary.missing += 1');
    expect(summaryHelper).toContain('summary.attendanceRate');
    const statusHelper = readSourceBetween(
      'function buildEduAttendanceLessonStatus',
      'function buildEduWeeklyAttendanceDates'
    );
    expect(statusHelper).toContain('return "upcoming"');
    expect(statusHelper).toContain('return "leave"');
    expect(statusHelper).toContain('return "attended"');
    expect(statusHelper).toContain('return "missing"');
    const weeklyHelper = readSourceBetween(
      'function buildEduWeeklyAttendanceDates',
      'exports.getEduStudentAttendanceOverview'
    );
    expect(weeklyHelper).toContain('attendanceStartKey');
    expect(weeklyHelper).toContain('[lowerBound, planStart, attendanceStart]');
  });
});

function makeScoreboardDb({ usageData } = {}) {
  const calls = [];
  const makeRef = (collectionName, docId) => ({
    get: jest.fn(async () => ({
      exists: usageData != null,
      data: () => usageData || {},
    })),
    set: jest.fn(async (payload, options) => {
      calls.push({ collectionName, docId, payload, options });
    }),
  });
  const db = {
    collection: jest.fn((collectionName) => ({
      doc: jest.fn((docId) => makeRef(collectionName, docId)),
    })),
  };
  db.__calls = calls;
  return db;
}

function makeScoreboardExports({ access, usageData } = {}) {
  const db = makeScoreboardDb({ usageData });
  const exported = createSportsApiProScoreboardExports({
    db,
    FieldValue: {
      serverTimestamp: () => 'SERVER_TIMESTAMP',
    },
    Timestamp: {
      fromMillis: (ms) => ({ ms, toMillis: () => ms }),
      fromDate: (date) => ({ ms: date.getTime(), toMillis: () => date.getTime() }),
    },
    onCall: (options, handler) => ({ options, handler }),
    onSchedule: (options, handler) => ({ options, handler }),
    HttpsError: TestHttpsError,
    defineSecret: (name) => ({ name, value: () => 'TEST_SECRET_VALUE' }),
    getCallerAccessContext: jest.fn(async () => access || {
      isSuperAdmin: false,
      hasPermission: () => false,
    }),
  });
  return { db, exported };
}

// ===========================================================================
// TESTS
// ===========================================================================

describe('event id lookup source', () => {
  test('event lookup prefers events/{eventId} and keeps legacy id query fallback', () => {
    const helperSource = readSourceBetween(
      'async function getEventDocByPublicId',
      'function getAuthUidFromUserDoc'
    );
    expect(helperSource).toContain('db.collection("events").doc(eventId).get()');
    expect(helperSource).toContain('db.collection("events").where("id", "==", eventId).limit(1).get()');
    expect(helperSource).toContain('async function getEventDocByPublicIdInTransaction');
    expect(helperSource).toContain('db.collection("events").doc(eventId)');
  });

  test('registration callables use the shared event id bridge', () => {
    expect(readCloudFunctionSource('registerForEvent')).toContain('getEventDocByPublicIdInTransaction(transaction, eventId)');
    expect(readCancelRegistrationSource()).toContain('getEventDocByPublicIdInTransaction(transaction, eventId)');
    expect(readCloudFunctionSource('adjustTeamReservation')).toContain('getEventDocByPublicIdInTransaction(transaction, safeEventId)');
  });
});

describe('registration callable source contracts', () => {
  test('registerForEvent keeps auth, caller identity, transaction, lock, and activity record guards', () => {
    const source = readCloudFunctionSource('registerForEvent');
    expect(source).toContain('if (!request.auth)');
    expect(source).toContain('firstParticipant.userId !== callerUid');
    // 測試同步更新（T-087）：去重從交易外 db.collection("_regDedupe").doc(safeRequestId).create() 改為
    // 交易內讀寫，鍵改含函式名與呼叫者 UID（registration-guards.js#buildRegistrationDedupeDocId）。
    expect(source).toContain('registrationGuards.buildRegistrationDedupeRef(db, "register", callerUid, requestId)');
    // 測試同步更新（按鈕加速③）：去重文件改與活動直讀合成交易第一個 getAll（去重仍排第一、仍最先判斷）。
    expect(source).toContain('await readRegistrationDedupeAndEventDirectInTransaction(');
    expect(source).toContain('transaction.create(dedupRef');
    expect(source).not.toContain('await dedupRef.create(');
    expect(source).toContain('registrationGuards.areParticipantsOwnedByCaller(participants, callerUid)');
    expect(source).toContain('result = await db.runTransaction');
    expect(source).toContain('getEventDocByPublicIdInTransaction(transaction, eventId)');
    expect(source).toContain('const selfParticipantKeys = new Set(');
    expect(source).toContain('return selfParticipantKeys.has(registrationUniqueKey(r));');
    expect(source).not.toContain('r.userId === callerUid &&');
    expect(source).toContain('eventDoc.ref.collection("registrationLocks").doc(lockId)');
    expect(source).toContain('transaction.set(regLockRefs[idx]');
    expect(source).toContain('eventDoc.ref.collection("activityRecords").doc()');
    expect(source).toContain('transaction.set(arRef, arData)');
    expect(source).toContain('reg.identitySnapshot = buildMainPublicIdentitySnapshot(callerUserDoc?.data || {}, callerUid)');
    expect(source).not.toContain('callerMainIdentitySnapshot');
  });

  test('registerForEvent normalizes both event and user gender before enforcing gender restriction', () => {
    const source = readCloudFunctionSource('registerForEvent');
    expect(source).toContain('const allowedGender = normalizeBinaryGenderForRegistration(ed.allowedGender)');
    expect(source).toContain('const normalizedGender = normalizeBinaryGenderForRegistration(callerUserDoc?.data?.gender)');
    expect(source).toContain('if (!normalizedGender || normalizedGender !== allowedGender)');
    expect(source).not.toContain('normalizedGender !== ed.allowedGender');
  });

  test('cancelRegistration updates registrations, activityRecords, locks, and waitlist promotion in one transaction', () => {
    const source = readCancelRegistrationSource();
    expect(source).toContain('result = await runCancelRegistrationCore(');
    expect(source).toContain('return db.runTransaction');
    expect(source).toContain('eventDoc.ref.collection("registrations")');
    expect(source).toContain('eventDoc.ref.collection("activityRecords")');
    expect(source).toContain('findActivityRecordForRegistration(allArs, reg)');
    expect(source).toContain('findActivityRecordForRegistration(allArs, candidate, "waitlisted")');
    expect(source).not.toContain('allArs.find((a) => a.uid === reg.userId');
    expect(source).not.toContain('allArs.find((a) => a.uid === candidate.userId');
    const wholeSource = fs.readFileSync(
      path.join(__dirname, '..', '..', 'functions', 'index.js'),
      'utf8'
    );
    expect(wholeSource).not.toContain('allArs.find((item) => item.uid === candidate.userId');
    expect(source).toContain('eventDoc.ref.collection("registrationLocks").doc(registrationLockId(reg))');
    expect(source).toContain('promotedCandidates.push(...promoteWaitlistForAvailableSeats(');
    expect(source).toContain('excludeCourseLinkedCandidates: isCourseLinkedEventData(ed)');
    expect(source).toContain('{ status: newStatus }');
    expect(source).toContain('{ status: "registered" }');
  });

  test('non-course promotion paths do not promote course-owned waitlist candidates', () => {
    const cancelSource = readCancelRegistrationSource();
    expect(cancelSource).toContain('excludeCourseLinkedCandidates: isCourseLinkedEventData(ed)');

    const helperSource = readSourceBetween(
      'function promoteWaitlistForAvailableSeats',
      'exports.registerForEvent'
    );
    expect(helperSource).toContain('excludeCourseLinkedCandidates = options.excludeCourseLinkedCandidates === true');
    expect(helperSource).toContain('!excludeCourseLinkedCandidates || !isCourseLinkedRegistrationData(r)');

    const reservationSyncSource = readSourceBetween(
      'function shouldSyncTeamReservationEvent',
      'function chooseReservationSummaryForUser'
    );
    expect(reservationSyncSource).toContain('if (isCourseLinkedEventData(eventData)) return false;');
  });
  test('course-linked attendance sync uses course-owned registrations and priority displacement', () => {
    const source = readSourceBetween(
      'async function syncCourseAttendanceToLinkedEvent',
      'function courseEnrollmentDocId'
    );
    expect(source).toContain('courseLinkedRegistrationDocId');
    expect(source).not.toContain('findManualRegistrationToAdoptForCourse');
    expect(source).toContain('const targetExistingReg = existingCourseReg || null');
    expect(source).toContain('findLatestDisplaceableConfirmedRegistration');
    expect(source).toContain('const targetAlreadyConfirmed = sanitizeStr(targetExistingReg?.status, 32) === "confirmed"');
    expect(source).toContain('while (simRegs.filter((reg) => reg.status === "confirmed").length > maxCount)');
    expect(source).toContain('if (maxCount > 0)');
    expect(source).toContain('courseRegistrationStatus = "waitlisted"');
    expect(source).toContain('transaction.set(targetRegRef, regData, { merge: true })');
    expect(source).toContain('status: "waitlisted"');
    expect(source).toContain('buildCourseLinkedActivityRecordData');
    expect(source).toContain('rebuildCourseLinkedEventOccupancyUpdate');
    expect(source).toContain('syncCourseLessonRosterToEventInternal');
    expect(source).toContain('const rosterStudentIds = Array.isArray(session.studentIds)');
    expect(source).toContain('attendanceByStudentId[studentId] || "leave"');
    expect(source).toContain('const syncKind = normalizeCourseLinkAttendanceKind(kind)');
    expect(source).toContain('reason: "default_leave"');
    expect(source).toContain('return { success: false, synced: false, reason: "invalid_course_event_link"');
    expect(source).toContain('return { success: false, synced: false, reason: "event_not_found" }');
    expect(source).toContain('getCourseLinkedEventValidationFailure(eventData, courseLinkId)');
    expect(source).toContain('reason: linkValidationFailure');
  });

  test('course plan auto roster sync updates only future auto sessions from effective course roster', () => {
    const helperSource = readSourceBetween(
      'async function syncEduCoursePlanAutoSessionRostersInternal',
      'async function syncEduCoursePlanAutoSessionRostersForStudentChange'
    );
    expect(helperSource).toContain('const syncResult = await db.runTransaction(async (tx) => {');
    expect(helperSource).toContain('loadEduAutoMigrationCompletedInTransaction(tx)');
    expect(helperSource).toContain('buildEduCourseEffectiveRosterStudentIds({ plan, enrollments, students, migrationCompleted })');
    expect(helperSource).toContain('tx.get(planRef.collection("sessions"))');
    expect(helperSource).toContain('getEduCourseSessionRosterSyncSkipReason(item.data, nowMs)');
    expect(helperSource).toContain('studentIds: rosterStudentIds');
    expect(helperSource).toContain('rosterSyncedAt: FieldValue.serverTimestamp()');
    expect(helperSource).toContain('rosterSyncRevision: FieldValue.increment(1)');
    expect(helperSource).toContain('if (linkedEvent) linkedSyncSessions.push({');
    expect(helperSource).toContain('if (syncResult?.skipped === true || syncResult?.success === false) return syncResult;');
    expect(helperSource).not.toContain('if (syncResult?.skipped || syncResult?.success === false)');
    expect(helperSource).toContain('for (const session of syncResult.linkedSyncSessions || [])');
    expect(helperSource).toContain('syncCourseLessonRosterToEventInternal({');
    expect(helperSource).not.toContain('createEventFromCourseLesson');

    const skipReasonSource = readSourceBetween(
      'function getEduCourseSessionRosterSyncSkipReason',
      'async function syncEduCoursePlanAutoSessionRostersInternal'
    );
    expect(skipReasonSource).toContain('started_or_past_session');
    expect(skipReasonSource).toContain('terminal_session');

    const callableSource = readCloudFunctionSource('syncEduCoursePlanAutoSessionRosters');
    expect(callableSource).toContain('hasEduCourseStaffAccess(teamDoc.data, callerUid, access)');
    expect(callableSource).toContain('syncEduCoursePlanAutoSessionRostersInternal({');
    expect(callableSource).toContain('COURSE_SESSION_ROSTER_SYNC_FAILED');
    expect(callableSource).toContain('EDU_COURSE_ROSTER_SYNC_FUNCTION_OPTIONS');
    expect(callableSource).not.toContain('EDU_COURSE_ROSTER_SYNC_TRIGGER_OPTIONS');

    const triggerOptionsSource = readSourceBetween(
      'const EDU_COURSE_ROSTER_SYNC_TRIGGER_OPTIONS',
      'const EDU_COURSE_ROSTER_SYNC_MAX_SESSIONS'
    );
    expect(triggerOptionsSource).toContain('const EDU_COURSE_ROSTER_SYNC_TRIGGER_OPTIONS = Object.freeze({');
    expect(triggerOptionsSource).toContain('...EDU_COURSE_ROSTER_SYNC_FUNCTION_OPTIONS,\n  retry: true,');

    const enrollmentTrigger = readCloudFunctionSource('onEduCourseEnrollmentRosterSourceWrite');
    expect(enrollmentTrigger).toContain('EDU_COURSE_ROSTER_SYNC_TRIGGER_OPTIONS');
    expect(enrollmentTrigger).toContain('document: "teams/{teamId}/coursePlans/{planId}/enrollments/{enrollmentId}"');
    expect(enrollmentTrigger).toContain('hasEduCourseEnrollmentRosterRelevantChange(beforeData, afterData)');
    expect(enrollmentTrigger).toContain('source: "course_enrollment_write"');

    const studentTrigger = readCloudFunctionSource('onEduCourseStudentRosterSourceWrite');
    expect(studentTrigger).toContain('EDU_COURSE_ROSTER_SYNC_TRIGGER_OPTIONS');
    expect(studentTrigger).toContain('document: "teams/{teamId}/students/{studentId}"');
    expect(studentTrigger).toContain('hasEduCourseStudentRosterRelevantChange(beforeData, afterData)');
    expect(studentTrigger).toContain('syncEduCoursePlanAutoSessionRostersForStudentChange({');

    const planTrigger = readCloudFunctionSource('onEduCoursePlanRosterSourceWrite');
    expect(planTrigger).toContain('EDU_COURSE_ROSTER_SYNC_TRIGGER_OPTIONS');
    expect(planTrigger).toContain('document: "teams/{teamId}/coursePlans/{planId}"');
    expect(planTrigger).toContain('hasEduCoursePlanRosterRelevantChange(beforeData, afterData)');
    expect(planTrigger).toContain('source: "course_plan_write"');
  });
  test('course session update callable syncs linked event details and roster cleanup', () => {
    const updateSource = readCloudFunctionSource('updateEduCourseSession');
    expect(updateSource).toContain('sanitizeEduCourseSessionUpdates');
    expect(updateSource).toContain('hasEduCourseStaffAccess(teamDoc.data, callerUid, access)');
    expect(updateSource).toContain('sessionRef.update({');
    expect(updateSource).toContain('validateCourseLessonLinkedEventReady({ teamDoc, teamId, planId, sessionId, planSnap, linkSnap })');
    expect(updateSource).toContain('syncCourseLessonEventDetailsFromSessionInternal');
    expect(updateSource).toContain('syncCourseLessonRosterToEventInternal');
    expect(updateSource).toContain('Object.prototype.hasOwnProperty.call(updates, "studentIds")');
    expect(updateSource).toContain('throw new HttpsError("failed-precondition", "COURSE_EVENT_DETAILS_SYNC_FAILED"');
    expect(updateSource).toContain('throw new HttpsError("failed-precondition", "COURSE_EVENT_ROSTER_SYNC_FAILED"');
    expect(updateSource).not.toContain('event_details_sync_failed');
    expect(updateSource).not.toContain('roster_sync_failed');

    const eventDetailsSource = readSourceBetween(
      'async function syncCourseLessonEventDetailsFromSessionInternal',
      'function courseEnrollmentDocId'
    );
    const preflightSource = readSourceBetween(
      'async function validateCourseLessonLinkedEventReady',
      'async function syncCourseLessonRosterToEventInternal'
    );
    expect(preflightSource).toContain('return { success: false, checked: true, reason: "invalid_course_event_link"');
    expect(eventDetailsSource).toContain('return { success: false, synced: false, reason: "invalid_course_event_link" };');
    expect(eventDetailsSource).toContain('const courseLinkId = sanitizeStr(link.courseLinkId, 128)');
    expect(eventDetailsSource).toContain('return { success: false, synced: false, reason: "event_not_found" }');
    expect(eventDetailsSource).toContain('getCourseLinkedEventValidationFailure(eventData, courseLinkId)');
    expect(eventDetailsSource).toContain('reason: linkValidationFailure');

    const convertSource = readCloudFunctionSource('createEventFromCourseLesson');
    expect(convertSource).toContain('findUserDocByUidOrLineUserId(callerUid)');
    expect(convertSource).toContain('resolveCourseConvertedEventCreatorName(callerUserData, request.auth.token || {}, callerUid, request.data || {})');
    expect(convertSource).toContain('buildCourseConvertedEventRepairPatch({');
    expect(convertSource).toContain('const buildNewCourseLessonConversion = (nextEventId, nextCourseLinkId) => {');
    expect(convertSource).toContain('const rebuiltCourseLinkId = crypto.randomBytes(16).toString("hex");');
    expect(convertSource).toContain('tx.set(linkRef, rebuiltMapping)');
    expect(convertSource).toContain('rebuilt: true');
    expect(convertSource).toContain('previousEventId: existingEventId || null');
    expect(convertSource).toContain('repaired: !!existingEventDoc');
    expect(convertSource).toContain('creatorSnapshot,');
    expect(convertSource).toContain('throw new HttpsError("failed-precondition", "COURSE_EVENT_ROSTER_SYNC_FAILED"');
    expect(convertSource).toContain('console.error("[createEventFromCourseLesson rosterSync]"');
    expect(convertSource).toContain('message: err?.message || "Course event roster sync failed"');
    expect(convertSource).toContain('buildCourseLessonSessionEventLinkPatch({');
    expect(convertSource).toContain('tx.update(sessionRef, buildCourseLessonSessionEventLinkPatch');

    const sessionLinkPatchSource = readSourceBetween(
      'function buildCourseLessonSessionEventLinkPatch',
      'function hasEduCourseStaffAccess'
    );
    expect(sessionLinkPatchSource).toContain('convertedEventId: safeEventId');
    expect(sessionLinkPatchSource).toContain('linkedEventId: safeEventId');
    expect(sessionLinkPatchSource).toContain('courseLinkKey: sanitizeStr');

    const convertedEventSource = readSourceBetween(
      'function buildCourseLessonConvertedEventData',
      'function buildCourseLessonLinkMapping'
    );
    expect(convertedEventSource).toContain('type: "course"');
    expect(convertedEventSource).toContain('buildCourseConvertedEventImageFields(courseImage');
    expect(convertedEventSource).toContain('...imageFields');
    expect(convertedEventSource).toContain('creator: safeCallerName');
    expect(convertedEventSource).toContain('creatorName: safeCallerName');
    expect(convertedEventSource).toContain('organizer: safeCallerName');
    expect(convertedEventSource).toContain('creatorSnapshot: creatorSnapshot || null');

    const imageFieldsSource = readSourceBetween(
      'function buildCourseConvertedEventImageFields',
      'function isLikelyUidDisplayValue'
    );
    expect(imageFieldsSource).toContain('COURSE_CONVERTED_EVENT_IMAGE_VARIANT_DUPLICATE_MAX_LENGTH');
    expect(imageFieldsSource).toContain('!/^data:image\\//i.test(safeImage)');
    expect(imageFieldsSource).toContain('safeImage.length <= COURSE_CONVERTED_EVENT_IMAGE_VARIANT_DUPLICATE_MAX_LENGTH');
    expect(imageFieldsSource).toContain('coverImage: ""');
    expect(imageFieldsSource).toContain('coverImage: safeImage');
    expect(imageFieldsSource).toContain('imageVariants.cover = safeImage');
    expect(imageFieldsSource).toContain('imageVariants.homeNext = safeImage');

    const courseImageSource = readSourceBetween(
      'function getCourseConvertedEventImage',
      'function resolveCourseConvertedEventCreatorName'
    );
    expect(courseImageSource).toContain('session.coverImage');
    expect(courseImageSource).toContain('plan.coverImage');
    expect(courseImageSource).toContain('plan.imageVariants?.card');
    expect(courseImageSource).toContain('plan.imageVariants?.cover');
    expect(courseImageSource).toContain('plan.imageVariants?.homeNext');
    expect(courseImageSource).toContain('requestData.courseCoverImage');
    expect(courseImageSource).toContain('requestData.imageVariants?.cover');

    const rosterSource = readSourceBetween(
      'async function syncCourseLessonRosterToEventInternal',
      'function courseEnrollmentDocId'
    );
    expect(rosterSource).toContain('cancelCourseLinkedRegistrationsOutsideRoster');
    expect(rosterSource).toContain('orphanCancelledCount');
    expect(rosterSource).toContain('!rosterSet.has(studentId)');
    expect(rosterSource).toContain('status: "cancelled"');
    expect(rosterSource).toContain('rebuildCourseLinkedEventOccupancyUpdate(eventData, simRegs)');
    expect(rosterSource).toContain('demoteConfirmedRegistrationsToCapacity');
    expect(rosterSource).toContain('promoteWaitlistForAvailableSeats(');
    expect(rosterSource).toContain('excludeManualCourseRosterOverrides: true');
    expect(rosterSource).toContain('promotedCount: promoted.length');
    expect(rosterSource).toContain('if (result?.success === false)');
    expect(rosterSource).toContain('COURSE_EVENT_ATTENDANCE_SYNC_FAILED');
    expect(rosterSource).toContain('const orphanCleanupFailed = orphanCleanup?.success === false');
    expect(rosterSource).toContain('success: !orphanCleanupFailed');
    expect(rosterSource).toContain('reason: orphanCleanupFailed ? (orphanCleanup.reason || "orphan_cleanup_failed") : null');
    expect(rosterSource).toContain('return { success: false, cancelledCount: 0, promotedCount: 0, reason: "missing_link" }');
    expect(rosterSource).toContain('return { success: false, cancelledCount: 0, promotedCount: 0, reason: "event_not_found" }');
    expect(rosterSource).toContain('getCourseLinkedEventValidationFailure(eventData, safeCourseLinkId)');
    expect(rosterSource).toContain('reason: linkValidationFailure');

    const helperSource = readSourceBetween(
      'function promoteWaitlistForAvailableSeats',
      'exports.registerForEvent'
    );
    expect(helperSource).toContain('prioritizeCourseLinkedCandidates = options.prioritizeCourseLinkedCandidates === true');
    expect(helperSource).toContain('Number(isCourseLinkedRegistrationData(b)) - Number(isCourseLinkedRegistrationData(a))');
  });
  test('staff roster attendance callable writes attendance and syncs linked activity', () => {
    const source = readCloudFunctionSource('saveEduSessionAttendanceChanges');
    expect(source).toContain('hasEduCourseStaffAccess(teamDoc.data, callerUid, access)');
    expect(source).toContain('if (!rosterIds.includes(change.studentId))');
    expect(source).toContain('const syncKind = change.kind ? normalizeCourseLinkAttendanceKind(change.kind) : "leave"');
    expect(source).toContain('validateCourseLessonLinkedEventReady({ teamDoc, teamId, planId, sessionId, planSnap })');
    expect(source).toContain('source: "saveEduSessionAttendanceChanges"');
    expect(source).toContain('kind: syncKind');
    expect(source).toContain('COURSE_EVENT_ATTENDANCE_SYNC_FAILED');
    expect(source).not.toContain('return { success: false, synced: false, reason: "sync_failed" };');
  });

  test('course-linked registration keys are student-scoped for parent-owned students', () => {
    const source = readSourceBetween(
      'function registrationUniqueKey',
      'function dedupeRegistrations'
    );
    expect(source).toContain('getCourseLinkedRegistrationKey(reg)');
    expect(source).toContain('courseStudentId');
    expect(source).toContain('return `${userId}_self`;');

    const activityRecordSource = readSourceBetween(
      'function findActivityRecordForRegistration',
      'async function syncCourseAttendanceToLinkedEvent'
    );
    expect(activityRecordSource).toContain('const isCourseLinkedReg = isCourseLinkedRegistrationData(reg)');
    expect(activityRecordSource).toContain('const courseStudentId = sanitizeStr(reg.courseStudentId, 100)');
    expect(activityRecordSource).toContain('if (!hasCourseLinkedActivityRecordData(record)) return false');
    expect(activityRecordSource).toContain('sanitizeStr(record.courseStudentId, 100) !== courseStudentId');
    expect(activityRecordSource).toContain('if (hasCourseLinkedActivityRecordData(record)) return false');
  });
  test('refreshMyActivityRecords resolves UID bridge, applies cooldown, and repairs activity records by auth UID', () => {
    const source = readCloudFunctionSource('refreshMyActivityRecords');
    expect(source).toContain('if (!request.auth?.uid)');
    expect(source).toContain('findUserDocByUidOrLineUserId(request.auth.uid)');
    expect(source).toContain('getAuthUidFromUserDoc(found, request.auth.uid)');
    expect(source).toContain('activityRecordsManualRefreshAt');
    expect(source).toContain('throw new HttpsError("resource-exhausted", "too soon"');
    expect(source).toContain('repairActivityRecordsForUserId(targetUid');
    expect(source).toContain('source: "self_refresh"');
    expect(source).toContain('activityRecordsManualRefreshCompletedAt');
  });
});

describe('game leaderboard display name source contracts', () => {
  test('game score submissions resolve the canonical users profile before fallback names', () => {
    const helperSource = readSourceBetween(
      'function isGamePlaceholderDisplayName',
      'async function resolveAuditActorName'
    );
    expect(helperSource).toContain('findUserDocByUidOrLineUserId(uid)');
    expect(helperSource).toContain('userData?.displayName');
    expect(helperSource).toContain('userData?.name');
    expect(helperSource).toContain('isGamePlaceholderDisplayName');

    const shotSource = readCloudFunctionSource('submitShotGameScore');
    expect(shotSource).toContain('const safeDisplayName = await resolveGameDisplayName({');
    expect(shotSource).toContain('inputDisplayName: displayName');

    const kickSource = readCloudFunctionSource('submitKickGameScore');
    expect(kickSource).toContain('const safeDisplayName = await resolveGameDisplayName({');
    expect(kickSource).toContain('inputDisplayName: displayName');
  });
});

describe('registerForEvent CF transaction ordering (T-087)', () => {
  // 簡報 §4：報名段比照取消段補「讀完才寫」自動檢查。
  function readRegisterTransactionSource() {
    const fnSource = readCloudFunctionSource('registerForEvent');
    const txStart = fnSource.indexOf('result = await db.runTransaction');
    expect(txStart).toBeGreaterThanOrEqual(0);
    const txEnd = fnSource.indexOf('\n    });', txStart);
    expect(txEnd).toBeGreaterThan(txStart);
    return fnSource.slice(txStart, txEnd);
  }

  test('performs transaction reads before writes, dedupe read first and dedupe create last', () => {
    const txSource = readRegisterTransactionSource();
    const writeIndexes = [
      ...findAllIndexes(txSource, 'transaction.update('),
      ...findAllIndexes(txSource, 'transaction.delete('),
      ...findAllIndexes(txSource, 'transaction.set('),
      ...findAllIndexes(txSource, 'transaction.create('),
    ];
    const readIndexes = [
      ...findAllIndexes(txSource, 'transaction.get('),
      ...findAllIndexes(txSource, 'loadTeamReservationTeamsForTransaction('),
      ...findAllIndexes(txSource, 'getEventDocByPublicIdInTransaction('),
      ...findAllIndexes(txSource, 'readRegistrationDedupeAndEventDirectInTransaction('),
    ];
    // 早鳥扣點的 users 讀取在報名寫入迴圈內、但在該迴圈任何寫入之前（既有設計，一次最多一位本人）。
    const earlyBirdReadIndex = txSource.indexOf('await transaction.get(callerUserRef)');
    const firstWriteIndex = Math.min(...writeIndexes);
    const lateReads = readIndexes.filter((index) => index > firstWriteIndex);
    expect(earlyBirdReadIndex).toBeGreaterThan(0);
    expect(earlyBirdReadIndex).toBeLessThan(firstWriteIndex);
    expect(lateReads).toEqual([]);
    // 測試同步更新（按鈕加速③）：第一個讀取改為「去重文件＋活動直讀」的 getAll，去重文件排在 getAll 第一個。
    expect(txSource.indexOf('readRegistrationDedupeAndEventDirectInTransaction(')).toBe(Math.min(...readIndexes));
    expect(readSourceBetween(
      'async function readRegistrationDedupeAndEventDirectInTransaction',
      'function pickRegistrationEventDirectSnap'
    )).toContain('const refs = [dedupRef, eventDirectRef].filter(Boolean);');
    expect(txSource.lastIndexOf('transaction.create(dedupRef')).toBe(Math.max(...writeIndexes));
  });

  test('new guards run before the first write', () => {
    const txSource = readRegisterTransactionSource();
    const firstWriteIndex = Math.min(
      ...findAllIndexes(txSource, 'transaction.update('),
      ...findAllIndexes(txSource, 'transaction.set('),
      ...findAllIndexes(txSource, 'transaction.create('),
    );
    for (const needle of ['registrationGuards.isEventBlockedForCaller(', 'registrationGuards.evaluateMinAgeRestriction(']) {
      const index = txSource.indexOf(needle);
      expect(index).toBeGreaterThan(0);
      expect(index).toBeLessThan(firstWriteIndex);
    }
  });
});

describe('cancelRegistration CF transaction ordering', () => {
  test('performs transaction reads before writes', () => {
    const txSource = readCancelRegistrationTransactionSource();
    const writeIndexes = [
      ...findAllIndexes(txSource, 'transaction.update('),
      ...findAllIndexes(txSource, 'transaction.delete('),
      ...findAllIndexes(txSource, 'transaction.set('),
      ...findAllIndexes(txSource, 'transaction.create('),
    ];
    const readIndexes = findAllIndexes(txSource, 'transaction.get(');
    expect(writeIndexes.length).toBeGreaterThan(0);
    expect(readIndexes.length).toBeGreaterThan(0);

    const firstWriteIndex = Math.min(...writeIndexes);
    const lateReadIndexes = readIndexes.filter((index) => index > firstWriteIndex);
    const activityRecordsReadIndex = txSource.indexOf('eventDoc.ref.collection("activityRecords")');

    expect(activityRecordsReadIndex).toBeGreaterThanOrEqual(0);
    expect(activityRecordsReadIndex).toBeLessThan(firstWriteIndex);
    expect(lateReadIndexes).toEqual([]);
  });

  test('allows assigned single-event roster managers to touch confirmed registrations', () => {
    const source = readCancelRegistrationSource();
    expect(source).toContain('canManageSingleEventRosterForAccess(');
    expect(source).toContain('permissionCheckRegs');
    expect(source).not.toContain('CONFIRMED_MANAGER_RESTRICTED');
    expect(source).toContain('callerAccess');
    expect(source).toContain('callerUid');
  });

  test('T-087: dedupe is read first and created last inside the transaction; no out-of-transaction dedupe write', () => {
    const fnSource = readCancelRegistrationSource();
    const txSource = readCancelRegistrationTransactionSource();
    expect(fnSource).toContain('registrationGuards.buildRegistrationDedupeRef(db, "cancel", callerUid, requestId)');
    expect(fnSource).not.toContain('await dedupRef.create(');
    // 測試同步更新（按鈕加速③）：第一個讀取改為「去重文件＋活動直讀」的 getAll，去重文件排在 getAll 第一個。
    const readIndexes = [
      ...findAllIndexes(txSource, 'transaction.get('),
      ...findAllIndexes(txSource, 'readRegistrationDedupeAndEventDirectInTransaction('),
    ];
    expect(txSource.indexOf('readRegistrationDedupeAndEventDirectInTransaction(')).toBe(Math.min(...readIndexes));
    const deadlineIndex = txSource.indexOf('registrationGuards.evaluateUserCancelDeadline(');
    const firstWriteIndex = Math.min(
      ...findAllIndexes(txSource, 'transaction.update('),
      ...findAllIndexes(txSource, 'transaction.set('),
      ...findAllIndexes(txSource, 'transaction.delete('),
      ...findAllIndexes(txSource, 'transaction.create('),
      txSource.indexOf('writeCourseCancellationAttendanceInTransaction(')
    );
    expect(deadlineIndex).toBeGreaterThan(0);
    expect(deadlineIndex).toBeLessThan(firstWriteIndex);
    expect(txSource).toContain('cancelReason === "user_cancel" && targetRegs.length > 0');
  });

  test('treats already-cancelled targets as idempotent no-ops', () => {
    const source = readCancelRegistrationSource();
    expect(source).toContain('const alreadyCancelledRegs = []');
    expect(source).toContain('alreadyCancelled: alreadyCancelledRegs.map');
    expect(source).toContain('alreadyCancelled: result.alreadyCancelled || []');
    expect(source).not.toContain('throw new HttpsError("failed-precondition", "ALREADY_CANCELLED")');
  });
});

describe('team reservation membership sync CF source', () => {
  test('user membership watcher invokes reservation seat sync', () => {
    const source = readCloudFunctionSource('watchUsersChanges');
    expect(source).toContain('timeoutSeconds: 60');
    expect(source).toContain('memory: "256MiB"');
    expect(source).toContain('syncTeamReservationSeatsForUserChange');
    expect(source).toContain('beforeData');
    expect(source).toContain('afterData');
  });

  test('sync transaction reads before writes', () => {
    const source = readSourceBetween(
      'async function syncTeamReservationSeatsForUserEvent',
      'async function syncTeamReservationSeatsForUserChange'
    );
    const writeIndexes = [
      ...findAllIndexes(source, 'transaction.update('),
      ...findAllIndexes(source, 'transaction.delete('),
      ...findAllIndexes(source, 'transaction.set('),
      ...findAllIndexes(source, 'transaction.create('),
    ];
    const readIndexes = findAllIndexes(source, 'transaction.get(');
    expect(writeIndexes.length).toBeGreaterThan(0);
    expect(readIndexes.length).toBeGreaterThan(0);
    const firstWriteIndex = Math.min(...writeIndexes);
    expect(readIndexes.filter((index) => index > firstWriteIndex)).toEqual([]);
  });
});

describe('createCustomToken validation', () => {
  test('rejects unauthenticated request', () => {
    const result = validateCreateCustomTokenInput({ accessToken: 'tok' }, null);
    expect(result.error).toBe('unauthenticated');
  });

  test('rejects missing access token', () => {
    const result = validateCreateCustomTokenInput({}, { uid: 'u1' });
    expect(result.error).toBe('invalid-argument');
  });

  test('rejects non-string access token', () => {
    const result = validateCreateCustomTokenInput({ accessToken: 123 }, { uid: 'u1' });
    expect(result.error).toBe('invalid-argument');
  });

  test('accepts valid input', () => {
    const result = validateCreateCustomTokenInput({ accessToken: 'valid_tok' }, { uid: 'u1' });
    expect(result).toBeNull();
  });
});

describe('writeAuditLog validation', () => {
  test('rejects invalid action', () => {
    const result = validateAuditLogInput({ action: 'hack_system' });
    expect(result.error).toBe('invalid-argument');
  });

  test('rejects invalid target type', () => {
    const result = validateAuditLogInput({ action: 'login_success', targetType: 'alien' });
    expect(result.error).toBe('invalid-argument');
  });

  test('rejects invalid result', () => {
    const result = validateAuditLogInput({ action: 'login_success', result: 'maybe' });
    expect(result.error).toBe('invalid-argument');
  });

  test('rejects invalid source', () => {
    const result = validateAuditLogInput({ action: 'login_success', source: 'hack' });
    expect(result.error).toBe('invalid-argument');
  });

  test('accepts all valid audit actions', () => {
    for (const action of ALLOWED_AUDIT_ACTIONS) {
      expect(validateAuditLogInput({ action })).toBeNull();
    }
  });

  test('accepts valid complete input', () => {
    const result = validateAuditLogInput({
      action: 'event_signup',
      targetType: 'event',
      result: 'success',
      source: 'liff',
    });
    expect(result).toBeNull();
  });
});

describe('syncUserRole validation', () => {
  test('rejects missing targetUid', () => {
    const result = validateSyncUserRole({}, 'admin');
    expect(result.error).toBe('invalid-argument');
  });

  test('rejects invalid role', () => {
    const result = validateSyncUserRole({ targetUid: 'u1', newRole: 'hacker' }, 'admin');
    expect(result.error).toBe('invalid-argument');
  });

  test('admin cannot assign admin (same level)', () => {
    const result = validateSyncUserRole({ targetUid: 'u1', newRole: 'admin' }, 'admin');
    expect(result.error).toBe('permission-denied');
  });

  test('admin cannot assign super_admin (higher level)', () => {
    const result = validateSyncUserRole({ targetUid: 'u1', newRole: 'super_admin' }, 'admin');
    expect(result.error).toBe('permission-denied');
  });

  test('admin can assign captain (lower level)', () => {
    const result = validateSyncUserRole({ targetUid: 'u1', newRole: 'captain' }, 'admin');
    expect(result).toBeNull();
  });

  test('super_admin can assign admin', () => {
    const result = validateSyncUserRole({ targetUid: 'u1', newRole: 'admin' }, 'super_admin');
    expect(result).toBeNull();
  });

  test('coach cannot assign user (lower but coach level=1, user=0)', () => {
    const result = validateSyncUserRole({ targetUid: 'u1', newRole: 'user' }, 'coach');
    expect(result).toBeNull();
  });
});

describe('adjustExp validation', () => {
  test('rejects missing uid', () => {
    expect(validateAdjustExp({ amount: 10 }).error).toBe('invalid-argument');
  });

  test('rejects non-number amount', () => {
    expect(validateAdjustExp({ uid: 'u1', amount: 'ten' }).error).toBe('invalid-argument');
  });

  test('rejects NaN amount', () => {
    expect(validateAdjustExp({ uid: 'u1', amount: NaN }).error).toBe('invalid-argument');
  });

  test('accepts positive amount', () => {
    expect(validateAdjustExp({ uid: 'u1', amount: 50 })).toBeNull();
  });

  test('accepts negative amount (EXP deduction)', () => {
    expect(validateAdjustExp({ uid: 'u1', amount: -10 })).toBeNull();
  });

  test('accepts zero amount', () => {
    expect(validateAdjustExp({ uid: 'u1', amount: 0 })).toBeNull();
  });
});

describe('privileged LINE notification toggles', () => {
  test('blocks disabled category on server queue path', () => {
    const toggles = normalizeNotificationToggles({ category_activity: false });
    expect(shouldSkipLineNotificationByToggles("activity", "template:signup_success", toggles)).toBe(true);
  });

  test('blocks disabled template type on server queue path', () => {
    const toggles = normalizeNotificationToggles({ type_signup_success: false });
    expect(shouldSkipLineNotificationByToggles("activity", "template:signup_success", toggles)).toBe(true);
  });

  test('forced sources bypass server-side toggles', () => {
    const toggles = normalizeNotificationToggles({
      category_activity: false,
      type_waitlist_promoted: false,
    });
    expect(shouldSkipLineNotificationByToggles("activity", "template:waitlist_promoted", toggles)).toBe(false);
    expect(shouldSkipLineNotificationByToggles("system", "target:all", toggles)).toBe(false);
  });

  test('normalization drops unknown keys and non-boolean values', () => {
    expect(normalizeNotificationToggles({
      category_activity: false,
      debug_mode: true,
      type_signup_success: "false",
    })).toEqual({
      category_activity: false,
    });
  });

  test('forced sources bypass featureFlags loading entirely', async () => {
    const load = jest.fn().mockRejectedValue(new Error('should_not_load'));

    const toggles = await getNotificationTogglesWithFallback("template:event_changed", { load });

    expect(load).not.toHaveBeenCalled();
    expect(toggles).toEqual({});
    expect(shouldSkipLineNotificationByToggles("activity", "template:event_changed", toggles)).toBe(false);
  });

  test('featureFlags load failure falls back to allow instead of dropping queue', async () => {
    const load = jest.fn().mockRejectedValue(new Error('load_failed'));
    const onWarn = jest.fn();

    const toggles = await getNotificationTogglesWithFallback("template:signup_success", { load, onWarn });

    expect(load).toHaveBeenCalledTimes(1);
    expect(onWarn).toHaveBeenCalledTimes(1);
    expect(toggles).toEqual({});
    expect(shouldSkipLineNotificationByToggles("activity", "template:signup_success", toggles)).toBe(false);
  });
});

describe('Permission check (inherent + dynamic)', () => {
  test('coach has no inherent activity.manage.entry', () => {
    expect(hasPermission('coach', [], 'activity.manage.entry')).toBe(false);
  });

  test('captain has no inherent admin.tournaments.entry', () => {
    expect(hasPermission('captain', [], 'admin.tournaments.entry')).toBe(false);
  });

  test('user has no inherent permissions', () => {
    expect(hasPermission('user', [], 'activity.manage.entry')).toBe(false);
  });

  test('dynamic permission grants access', () => {
    expect(hasPermission('user', ['admin.shop.entry'], 'admin.shop.entry')).toBe(true);
  });

  test('disabled permission code always denied', () => {
    expect(hasPermission('admin', ['admin.roles.entry'], 'admin.roles.entry')).toBe(false);
  });

  test('dynamic staff permissions grant access', () => {
    expect(hasPermission('coach', ['activity.manage.entry', 'admin.shop.entry'], 'activity.manage.entry')).toBe(true);
    expect(hasPermission('coach', ['admin.shop.entry'], 'admin.shop.entry')).toBe(true);
  });

  test('missing rolePermissions document falls back to defaults', () => {
    const defaults = resolveStoredRolePermissions('captain', { exists: false });
    expect(defaults).toContain('activity.manage.entry');
    expect(defaults).toContain('admin.tournaments.entry');
    expect(defaults).toContain('team.manage.entry');
  });

  test('explicitly empty rolePermissions document revokes staff defaults', () => {
    expect(resolveStoredRolePermissions('coach', { exists: true, data: { permissions: [] } })).toEqual([]);
    expect(hasPermission('coach', [], 'activity.manage.entry')).toBe(false);
  });

  test('user permission grants keep only enabled catalog codes', () => {
    const grants = resolveUserPermissionGrants({
      exists: true,
      data: { permissions: [
        'profile.secondary_identity',
        'admin.roles.entry',
        'event.edit_own',
        'unknown.permission',
        { code: 'admin.messages.entry' },
        '',
        'profile.secondary_identity',
      ] },
    });
    expect(grants).toEqual(['profile.secondary_identity']);

    const effective = resolveEffectivePermissions('user', [], grants);
    expect(hasPermission('user', effective, 'profile.secondary_identity')).toBe(true);
    expect(hasPermission('user', effective, 'admin.roles.entry')).toBe(false);
    expect(hasPermission('user', effective, 'event.edit_self')).toBe(false);
    expect(hasPermission('user', effective, 'unknown.permission')).toBe(false);
  });

  test('disabled or missing user permission grants fail closed', () => {
    expect(resolveUserPermissionGrants({ exists: false })).toEqual([]);
    expect(resolveUserPermissionGrants({ exists: true, data: { enabled: false, permissions: ['profile.secondary_identity'] } })).toEqual([]);
  });

  test('caller access context source merges user-specific grants', () => {
    const helperSource = readSourceBetween('async function getUserPermissionGrantsFromFirestore', 'function sanitizeRoleActivityCapabilityList');
    expect(helperSource).toContain('collection("userPermissionGrants")');
    expect(helperSource).toContain('data.enabled === false');
    expect(helperSource).toContain('sanitizeUserPermissionGrantCodeList(data.permissions)');

    const accessSource = readSourceBetween('async function getCallerAccessContext', 'function canUseSecondaryIdentityAccess');
    expect(accessSource).toContain('getUserPermissionGrantsFromFirestore(request.auth?.uid)');
    expect(accessSource).toContain('[...stored, ...userGrants, ...inherent]');
  });
});

describe('VALID_ROLES', () => {
  test('contains all expected roles', () => {
    expect(VALID_ROLES.has('user')).toBe(true);
    expect(VALID_ROLES.has('coach')).toBe(true);
    expect(VALID_ROLES.has('captain')).toBe(true);
    expect(VALID_ROLES.has('venue_owner')).toBe(true);
    expect(VALID_ROLES.has('admin')).toBe(true);
    expect(VALID_ROLES.has('super_admin')).toBe(true);
  });

  test('does not contain invalid roles', () => {
    expect(VALID_ROLES.has('moderator')).toBe(false);
    expect(VALID_ROLES.has('root')).toBe(false);
  });
});

describe('ROLE_LEVELS hierarchy', () => {
  test('levels are strictly ascending', () => {
    expect(ROLE_LEVELS.user).toBeLessThan(ROLE_LEVELS.coach);
    expect(ROLE_LEVELS.coach).toBeLessThan(ROLE_LEVELS.captain);
    expect(ROLE_LEVELS.captain).toBeLessThan(ROLE_LEVELS.venue_owner);
    expect(ROLE_LEVELS.venue_owner).toBeLessThan(ROLE_LEVELS.admin);
    expect(ROLE_LEVELS.admin).toBeLessThan(ROLE_LEVELS.super_admin);
  });
});

describe('applyFriendlyTournament CF permissions', () => {
  const team = {
    id: 'tm_alpha',
    captainUid: 'captain_uid',
    creatorUid: 'creator_uid',
    ownerUid: 'owner_uid',
    leaderUid: 'leader_uid',
    leaderUids: ['leader2_uid'],
  };

  test('admin and super_admin can apply only for their joined clubs', () => {
    expect(canApplyFriendlyTournamentForTeam('admin', team, 'other_uid', { teamIds: ['tm_alpha'] })).toBe(true);
    expect(canApplyFriendlyTournamentForTeam('super_admin', team, 'other_uid', { teamId: 'tm_alpha' })).toBe(true);
    expect(canApplyFriendlyTournamentForTeam('admin', team, 'other_uid', { teamIds: ['tm_other'] })).toBe(false);
    expect(canApplyFriendlyTournamentForTeam('super_admin', team, 'other_uid', {})).toBe(false);
  });

  test('team officers can apply for their own club', () => {
    expect(canApplyFriendlyTournamentForTeam('user', team, 'captain_uid', {})).toBe(true);
    expect(canApplyFriendlyTournamentForTeam('user', team, 'creator_uid', {})).toBe(true);
    expect(canApplyFriendlyTournamentForTeam('user', team, 'owner_uid', {})).toBe(true);
    expect(canApplyFriendlyTournamentForTeam('user', team, 'leader_uid', {})).toBe(true);
    expect(canApplyFriendlyTournamentForTeam('user', team, 'leader2_uid', {})).toBe(true);
  });

  test('non-admin non-officer cannot apply for another club', () => {
    expect(canApplyFriendlyTournamentForTeam('coach', team, 'other_uid', { teamIds: ['tm_alpha'] })).toBe(false);
    expect(canApplyFriendlyTournamentForTeam('captain', team, 'other_uid', { teamIds: ['tm_alpha'] })).toBe(false);
  });

  test('terminal application docs can be reused for a new apply request', () => {
    expect(shouldBlockFriendlyTournamentApply('pending', false)).toBe(true);
    expect(shouldBlockFriendlyTournamentApply('approved', false)).toBe(true);
    expect(shouldBlockFriendlyTournamentApply('cancelled', false)).toBe(false);
    expect(shouldBlockFriendlyTournamentApply('withdrawn', false)).toBe(false);
    expect(shouldBlockFriendlyTournamentApply('removed', false)).toBe(false);
    expect(shouldBlockFriendlyTournamentApply('rejected', false)).toBe(false);
    expect(shouldBlockFriendlyTournamentApply('removed', true)).toBe(true);
  });

  test('host can be displayed without consuming tournament capacity', () => {
    const entries = [
      { teamId: 'tm_host', entryStatus: 'host', countsTowardLimit: false },
      { teamId: 'tm_guest_1', entryStatus: 'approved' },
      { teamId: 'tm_guest_2', entryStatus: 'approved' },
    ];

    expect(cfBuildRegisteredTeamIdsFromEntries(entries)).toEqual(['tm_guest_1', 'tm_guest_2']);
    expect(cfBuildRegisteredTeamIdsFromEntries(entries, { additionalTeamId: 'tm_guest_3' }))
      .toEqual(['tm_guest_1', 'tm_guest_2', 'tm_guest_3']);
  });
});

describe('createFriendlyTournament CF host selection permissions', () => {
  const team = {
    id: 'tm_alpha',
    captainUid: 'captain_uid',
    ownerUid: 'owner_uid',
  };

  test('admin can create without a host team and host participation is forced off', () => {
    expect(validateCreateFriendlyTournamentHost('admin', null, 'admin_uid', '')).toEqual({
      ok: true,
      hostParticipatesAllowed: false,
    });
  });

  test('non-admin cannot create without a host team', () => {
    expect(validateCreateFriendlyTournamentHost('user', null, 'captain_uid', '')).toEqual({
      ok: false,
      error: 'HOST_TEAM_REQUIRED',
    });
  });

  test('admin can choose a non-officer host display but cannot auto-enroll it', () => {
    expect(validateCreateFriendlyTournamentHost('super_admin', team, 'admin_uid', 'tm_alpha')).toEqual({
      ok: true,
      hostParticipatesAllowed: false,
    });
  });

  test('team officers can create with host participation available', () => {
    expect(validateCreateFriendlyTournamentHost('user', team, 'captain_uid', 'tm_alpha')).toEqual({
      ok: true,
      hostParticipatesAllowed: true,
    });
  });
});

describe('friendly tournament sport compatibility CF guard', () => {
  test('allows same-sport tournament applications', () => {
    expect(assertTournamentSportCompatibleData(
      { sportTag: 'football' },
      { sportTag: 'football' }
    )).toBe('ok');
  });

  test('rejects different-sport tournament applications', () => {
    expect(assertTournamentSportCompatibleData(
      { sportTag: 'football' },
      { sportTag: 'basketball' }
    )).toBe('TOURNAMENT_TEAM_SPORT_MISMATCH');
  });

  test('rejects teams without a sport tag', () => {
    expect(assertTournamentSportCompatibleData(
      { sportTag: 'football' },
      {}
    )).toBe('TEAM_SPORT_REQUIRED');
  });

  test('can fall back to host team sport for legacy tournaments', () => {
    expect(assertTournamentSportCompatibleData(
      {},
      { sportTag: 'football' },
      { sportTag: 'football' }
    )).toBe('ok');
  });
});

describe('companion attendance repair guard', () => {
  test('detects comp_ uid written as self attendance', () => {
    expect(cfIsCompanionAttendanceSelfCandidate({
      uid: 'comp_1776681312140',
      participantType: 'self',
      companionId: '',
    })).toBe(true);
  });

  test('does not treat valid companion attendance as repair candidate', () => {
    expect(cfIsCompanionAttendanceSelfCandidate({
      uid: 'U1234567890abcdef1234567890abcdef',
      participantType: 'companion',
      companionId: 'comp_1776681312140',
    })).toBe(false);
  });

  test('builds strict repair patch only from active companion registration', () => {
    const patch = cfBuildCompanionAttendanceRepairPatch(
      { uid: 'comp_1776681312140', participantType: 'self', userName: 'Guest' },
      { userId: 'U1234567890abcdef1234567890abcdef', userName: 'Owner', companionId: 'comp_1776681312140', companionName: 'Guest', status: 'confirmed' }
    );
    expect(patch).toMatchObject({
      uid: 'U1234567890abcdef1234567890abcdef',
      userName: 'Owner',
      participantType: 'companion',
      companionId: 'comp_1776681312140',
      companionName: 'Guest',
      companionAttendancePreviousUid: 'comp_1776681312140',
    });
  });

  test('refuses repair when owner uid is not a LINE UID', () => {
    const patch = cfBuildCompanionAttendanceRepairPatch(
      { uid: 'comp_1776681312140', participantType: 'self', userName: 'Guest' },
      { userId: 'legacy_name', userName: 'Owner', companionId: 'comp_1776681312140', companionName: 'Guest', status: 'confirmed' }
    );
    expect(patch).toBeNull();
  });
});

describe('registerForEvent CF logic', () => {
  test('detects active duplicate', () => {
    const regs = [{ userId: 'u1', status: 'confirmed', participantType: 'self' }];
    expect(cfDuplicateCheck(regs, 'u1')).toBe(true);
  });

  test('ignores cancelled registrations', () => {
    const regs = [{ userId: 'u1', status: 'cancelled', participantType: 'self' }];
    expect(cfDuplicateCheck(regs, 'u1')).toBe(false);
  });

  test('ignores companion registrations', () => {
    const regs = [{ userId: 'u1', status: 'confirmed', participantType: 'companion' }];
    expect(cfDuplicateCheck(regs, 'u1')).toBe(false);
  });

  test('ordinary signup ignores same-uid course-linked student seats', () => {
    const regs = [{
      userId: 'parent1',
      status: 'confirmed',
      participantType: 'self',
      source: 'eduCourseLesson',
      courseLinkId: 'course-link-1',
      courseStudentId: 'student-a',
    }];
    expect(cfDuplicateCheck(regs, 'parent1')).toBe(false);
    expect(cfDuplicateCheck(regs, { userId: 'parent1', participantType: 'self' })).toBe(false);
  });

  test('confirmed when under capacity', () => {
    expect(cfAssignStatus(2, 5)).toBe('confirmed');
  });

  test('waitlisted when at capacity', () => {
    expect(cfAssignStatus(5, 5)).toBe('waitlisted');
  });

  test('waitlisted when over capacity', () => {
    expect(cfAssignStatus(6, 5)).toBe('waitlisted');
  });

  test('gender restriction accepts Chinese and English values after normalization', () => {
    expect(cfNormalizeBinaryGenderForRegistration('\u7537')).toBe('male');
    expect(cfNormalizeBinaryGenderForRegistration('\u5973')).toBe('female');
    expect(cfNormalizeBinaryGenderForRegistration('male')).toBe('male');
    expect(cfNormalizeBinaryGenderForRegistration('female')).toBe('female');
    expect(cfIsGenderRestricted('\u5973', '\u5973')).toBe(false);
    expect(cfIsGenderRestricted('\u5973', 'female')).toBe(false);
    expect(cfIsGenderRestricted('female', '\u5973')).toBe(false);
    expect(cfIsGenderRestricted('\u5973', '\u7537')).toBe(true);
    expect(cfIsGenderRestricted('\u5973', '\u5176\u4ed6')).toBe(true);
    expect(cfIsGenderRestricted('', '\u7537')).toBe(false);
  });

  test('duplicate confirmed docs do not consume a unique capacity slot', () => {
    const regs = [
      { userId: 'u1', status: 'confirmed', participantType: 'self' },
      { userId: 'u2', status: 'confirmed', participantType: 'self' },
      { userId: 'u1', status: 'confirmed', participantType: 'self' },
    ];
    expect(cfAssignStatus(regs, 3)).toBe('confirmed');
    expect(cfCountUniqueConfirmed(regs)).toBe(2);
  });
});

// ═══════════════════════════════════════════════════════════════
//  adminManageUser — extracted helpers (index.js:1103-1222)
//  2026-04-27 補強：之前完全沒有此函式的測試
// ═══════════════════════════════════════════════════════════════

describe('private message callable source contracts', () => {
  test('PM policy treats the enabled global switch as role-agnostic', () => {
    const source = readSourceBetween('function pmCanSendTo(', 'function pmBuildConversationId');
    expect(source).toContain('if (settings?.allowUserToUserPm === true) return true;');
    expect(source).not.toContain('normalizedFromRole === "user"');
    expect(source).not.toContain('normalizedToRole === "user"');
  });

  test('sendPrivateMessage authenticates LINE UIDs, enforces PM policy, rate limits, and writes audit copy', () => {
    const source = readCloudFunctionSource('sendPrivateMessage');
    expect(source).toContain('if (!request.auth?.uid)');
    expect(source).toContain('pmAssertLineUid(request.auth.uid, "fromUid")');
    expect(source).toContain('pmAssertLineUid(request.data?.toUid, "toUid")');
    expect(source).toContain('if (fromUid === toUid)');
    expect(source).toContain('const cId = pmBuildConversationId(fromUid, toUid)');
    expect(source).toContain('const result = await db.runTransaction');
    expect(source).toContain('pmCanSendTo(senderInfo.role, recipientInfo.role, hasExistingConversation, pmSettings)');
    expect(source).toContain('PM_DAILY_LIMIT_PER_UID');
    expect(source).toContain('PM_DAILY_LIMIT_PER_PEER');
    expect(source).toContain('db.collection("pmAuditConversations").doc(cId)');
    expect(source).toContain('db.collection("pmAuditLogs").doc');
  });

  test('markPrivateConversationRead only accepts participant conversation ids and mirrors read state to peer/audit docs', () => {
    const source = readCloudFunctionSource('markPrivateConversationRead');
    expect(source).toContain('if (!request.auth?.uid)');
    expect(source).toContain('pmAssertConversationParticipant(request.data?.conversationId, uid)');
    expect(source).toContain('pmOtherParticipant(parsed, uid)');
    expect(source).toContain('const markReadInTransaction = async (tx) => {');
    expect(source).toContain('return pmRunPrivateMessageTransaction(');
    expect(source).toContain('"markPrivateConversationRead"');
    expect(source).toContain('const threadDoc = await tx.get(threadRef)');
    expect(source).toContain('const stateDoc = await tx.get(stateRef)');
    expect(source).toContain('.where("direction", "==", "in")');
    expect(source).toContain('.where("read", "==", false)');
    expect(source).toContain('.limit(PM_MESSAGE_LIMIT + 1)');
    expect(source).toContain('{ peerRead: true, peerReadAt: nowTs, updatedAt: nowTs }');
    expect(source).toContain('{ [`readBy.${uid}`]: nowTs, updatedAt: nowTs }');
    expect(source).toContain('unreadCount: remainingUnread');
    expect(source).toContain('unreadTotal: Math.max(0, currentMetaUnread - readCount)');
    expect(source).toContain('return { ok: true, readCount, hasMore, remainingUnread }');
    expect(source).not.toContain('FieldValue.increment(-unreadSnap.size)');
    const runnerSource = readSourceBetween(
      'async function pmRunPrivateMessageTransaction',
      'function pmMessageSortMs'
    );
    expect(runnerSource).toContain('return await db.runTransaction(callback)');
    expect(runnerSource).toContain('pmThrowSanitizedCallableError(functionName, conversationId, err)');
  });

  test('edit and recall share sender-only guard, read guard, and audit trail', () => {
    const helperSource = readSourceBetween(
      'async function pmUpdateOwnMessage',
      'exports.editPrivateMessage'
    );
    expect(helperSource).toContain('pmAssertConversationParticipant(request.data?.conversationId, uid)');
    expect(helperSource).toContain('if (oldData.fromUid !== uid)');
    expect(helperSource).toContain('if (oldData.status === "recalled")');
    expect(helperSource).toContain('if (peerHasRead)');
    expect(helperSource).toContain('editHistory');
    expect(helperSource).toContain('const ownThreadSnap = await tx.get(ownThreadRef)');
    expect(helperSource).toContain('const peerThreadSnap = await tx.get(peerThreadRef)');
    expect(helperSource).toContain('ownThreadSnap.data()?.lastMessageId === messageId');
    expect(helperSource).toContain('peerThreadSnap.data()?.lastMessageId === messageId');
    expect(helperSource).toContain('return pmRunPrivateMessageTransaction(');
    expect(helperSource).toContain('action: mode');
    expect(readCloudFunctionSource('editPrivateMessage')).toContain('pmUpdateOwnMessage(request, "edit")');
    expect(readCloudFunctionSource('recallPrivateMessage')).toContain('pmUpdateOwnMessage(request, "recall")');
  });

  test('updatePrivateMessageSettings is super-admin gated and audited', () => {
    const source = readCloudFunctionSource('updatePrivateMessageSettings');
    expect(source).toContain('const caller = await pmAssertSuperAdmin(request)');
    expect(source).toContain('db.collection("siteConfig").doc(PM_SETTINGS_DOC_ID).set');
    expect(source).toContain('allowUserToUserPm');
    expect(source).toContain('pmWriteAuditLog("settings_update"');
  });
});

describe('private message callable transaction behavior', () => {
  const markReadRequest = () => ({
    auth: { uid: PM_TEST_UID_A },
    data: { conversationId: PM_TEST_CONVERSATION_ID },
  });

  test.each([
    { count: 0, readCount: 0, hasMore: false, remainingUnread: 0, writes: 0 },
    { count: 1, readCount: 1, hasMore: false, remainingUnread: 0, writes: 6 },
    { count: 49, readCount: 49, hasMore: false, remainingUnread: 0, writes: 150 },
    { count: 50, readCount: 50, hasMore: false, remainingUnread: 0, writes: 153 },
    { count: 51, readCount: 50, hasMore: true, remainingUnread: 1, writes: 153 },
    { count: 120, readCount: 50, hasMore: true, remainingUnread: 70, writes: 153 },
  ])(
    'marks the first 50 of $count unread messages atomically',
    async ({ count, readCount, hasMore, remainingUnread, writes }) => {
      const db = pmSeedUnreadScenario(createPmMemoryFirestore(), count);
      const callable = loadPrivateMessageCallables(db).markPrivateConversationRead;

      expect(callable.options).toMatchObject({
        region: 'asia-east1',
        timeoutSeconds: 20,
        memory: '256MiB',
      });
      const result = await callable.handler(markReadRequest());

      expect({ ...result }).toEqual({ ok: true, readCount, hasMore, remainingUnread });
      expect(db.get(pmTestThreadPath(PM_TEST_UID_A)).unreadCount).toBe(remainingUnread);
      expect(db.get(pmTestStatePath(PM_TEST_UID_A)).unreadTotal).toBe(remainingUnread);
      expect(db.commits[db.commits.length - 1].writeCount).toBe(writes);
      expect(Math.max(...db.commits.map(commit => commit.writeCount))).toBeLessThanOrEqual(153);
      const queryRead = db.attempts[0].operations.find(operation => operation.type === 'read-query');
      expect(queryRead).toMatchObject({ limit: 51, size: Math.min(count, 51) });
      expectPmReadsBeforeWrites(db);

      if (readCount > 0) {
        for (let index = 1; index <= readCount; index += 1) {
          const messageId = pmTestMessageId(index);
          expect(db.get(pmTestMessagePath(PM_TEST_UID_A, messageId)).read).toBe(true);
          expect(db.get(pmTestMessagePath(PM_TEST_UID_B, messageId)).peerRead).toBe(true);
          expect(db.get(pmTestAuditMessagePath(messageId)).readBy[PM_TEST_UID_A]).toBeTruthy();
        }
        expect(db.directCollection('pmAuditLogs')).toHaveLength(1);
      } else {
        expect(db.directCollection('pmAuditLogs')).toHaveLength(0);
      }

      if (count > readCount) {
        expect(db.get(pmTestMessagePath(PM_TEST_UID_A, pmTestMessageId(readCount + 1))).read).toBe(false);
      }
    }
  );

  test('drains 120 unread messages in 50/50/20 transactions without exceeding 153 writes', async () => {
    const db = pmSeedUnreadScenario(createPmMemoryFirestore(), 120);
    const handler = loadPrivateMessageCallables(db).markPrivateConversationRead.handler;

    const results = [];
    results.push(await handler(markReadRequest()));
    results.push(await handler(markReadRequest()));
    results.push(await handler(markReadRequest()));

    expect(results.map(result => ({
      readCount: result.readCount,
      hasMore: result.hasMore,
      remainingUnread: result.remainingUnread,
    }))).toEqual([
      { readCount: 50, hasMore: true, remainingUnread: 70 },
      { readCount: 50, hasMore: true, remainingUnread: 20 },
      { readCount: 20, hasMore: false, remainingUnread: 0 },
    ]);
    expect(db.get(pmTestThreadPath(PM_TEST_UID_A)).unreadCount).toBe(0);
    expect(db.get(pmTestStatePath(PM_TEST_UID_A)).unreadTotal).toBe(0);
    expect(Math.max(...db.commits.map(commit => commit.writeCount))).toBe(153);
    expect(db.directCollection('pmAuditLogs')).toHaveLength(3);
  });

  test('missing own thread performs all reads but does not mutate orphan messages or meta', async () => {
    const db = pmSeedUnreadScenario(createPmMemoryFirestore(), 3, { includeThread: false });
    const handler = loadPrivateMessageCallables(db).markPrivateConversationRead.handler;

    const result = await handler(markReadRequest());

    expect({ ...result }).toEqual({ ok: true, readCount: 0, hasMore: false, remainingUnread: 0 });
    expect(db.commits[0].writeCount).toBe(0);
    expect(db.get(pmTestStatePath(PM_TEST_UID_A)).unreadTotal).toBe(3);
    expect(db.get(pmTestMessagePath(PM_TEST_UID_A, pmTestMessageId(1))).read).toBe(false);
    expect(db.attempts[0].operations.map(operation => operation.type)).toEqual([
      'read-doc',
      'read-doc',
      'read-query',
    ]);
  });

  test('skips a malformed participant copy and never trusts its messageId for mirror paths', async () => {
    const db = pmSeedUnreadScenario(createPmMemoryFirestore(), 2);
    const malformedPath = pmTestMessagePath(PM_TEST_UID_A, pmTestMessageId(1));
    db.seed(malformedPath, {
      ...db.get(malformedPath),
      messageId: '../unsafe',
      toUid: PM_TEST_UID_B,
    });
    const handler = loadPrivateMessageCallables(db).markPrivateConversationRead.handler;

    const result = await handler(markReadRequest());

    expect(result.readCount).toBe(1);
    expect(result.remainingUnread).toBe(1);
    expect(db.get(malformedPath).read).toBe(false);
    expect(db.get(pmTestMessagePath(PM_TEST_UID_B, pmTestMessageId(1))).peerRead).toBe(false);
    expect(db.get(pmTestMessagePath(PM_TEST_UID_A, pmTestMessageId(2))).read).toBe(true);
  });

  test('retries against a concurrent incoming send and preserves the newly incremented counters', async () => {
    const db = pmSeedUnreadScenario(createPmMemoryFirestore(), 1);
    db.interleaveBeforeCommitOnce(memoryDb => pmApplyConcurrentIncomingSend(memoryDb, 2));
    const handler = loadPrivateMessageCallables(db).markPrivateConversationRead.handler;

    const result = await handler(markReadRequest());

    expect({ ...result }).toEqual({ ok: true, readCount: 2, hasMore: false, remainingUnread: 0 });
    expect(db.attempts).toHaveLength(2);
    expect(db.commits).toHaveLength(1);
    expect(db.commits[0].attempt).toBe(2);
    expect(db.get(pmTestThreadPath(PM_TEST_UID_A)).unreadCount).toBe(0);
    expect(db.get(pmTestStatePath(PM_TEST_UID_A)).unreadTotal).toBe(0);
    expect(db.get(pmTestMessagePath(PM_TEST_UID_A, pmTestMessageId(2))).read).toBe(true);
    expectPmReadsBeforeWrites(db);
  });

  test('serializes concurrent double-mark transactions without double-decrementing counters', async () => {
    const db = pmSeedUnreadScenario(createPmMemoryFirestore(), 3);
    db.holdNextTransactions(2);
    const handler = loadPrivateMessageCallables(db).markPrivateConversationRead.handler;

    const results = await Promise.all([
      handler(markReadRequest()),
      handler(markReadRequest()),
    ]);

    expect(results.map(result => result.readCount).sort((left, right) => left - right)).toEqual([0, 3]);
    expect(db.attempts).toHaveLength(3);
    expect(db.commits).toHaveLength(2);
    expect(db.get(pmTestThreadPath(PM_TEST_UID_A)).unreadCount).toBe(0);
    expect(db.get(pmTestStatePath(PM_TEST_UID_A)).unreadTotal).toBe(0);
    expect(db.directCollection('pmAuditLogs')).toHaveLength(1);
    expectPmReadsBeforeWrites(db);
  });

  test('commit failure leaves every mirror unchanged and emits only de-identified structured context', async () => {
    const db = pmSeedUnreadScenario(createPmMemoryFirestore(), 1);
    const failure = new Error(`backend failure ${PM_TEST_UID_A} secret body`);
    failure.code = 'internal';
    db.failNextCommit(failure);
    const consoleImpl = { error: jest.fn(), warn: jest.fn(), log: jest.fn() };
    const handler = loadPrivateMessageCallables(db, consoleImpl).markPrivateConversationRead.handler;

    await expect(handler(markReadRequest())).rejects.toMatchObject({ code: 'unavailable' });

    expect(db.commits).toHaveLength(0);
    expect(db.get(pmTestThreadPath(PM_TEST_UID_A)).unreadCount).toBe(1);
    expect(db.get(pmTestStatePath(PM_TEST_UID_A)).unreadTotal).toBe(1);
    expect(db.get(pmTestMessagePath(PM_TEST_UID_A, pmTestMessageId(1))).read).toBe(false);
    expect(db.get(pmTestMessagePath(PM_TEST_UID_B, pmTestMessageId(1))).peerRead).toBe(false);
    expect(db.get(pmTestAuditMessagePath(pmTestMessageId(1))).readBy[PM_TEST_UID_A]).toBeUndefined();
    expect(db.directCollection('pmAuditLogs')).toHaveLength(0);
    expect(consoleImpl.error).toHaveBeenCalledTimes(1);
    const logged = consoleImpl.error.mock.calls[0][0];
    expect(logged).toMatchObject({
      event: 'private_message_callable_error',
      functionName: 'markPrivateConversationRead',
      errorCode: 'internal',
    });
    expect(logged.conversationKey).toMatch(/^[a-f0-9]{16}$/);
    expect(JSON.stringify(logged)).not.toContain(PM_TEST_UID_A);
    expect(JSON.stringify(logged)).not.toContain(PM_TEST_CONVERSATION_ID);
    expect(JSON.stringify(logged)).not.toContain('secret body');
  });
});

describe('sendPrivateMessage clientMsgId idempotency (2026-12-11)', () => {
  const { pmClientMessageId } = require('../../functions/pm-group');

  function loadSendPrivateMessage(db) {
    const helperSource = readSourceBetween('const PM_UID_RE', 'async function pmGetUserByUid');
    const sendSource = readSourceBetween('async function pmGetUserByUid', 'const PM_GROUP_DEPS');
    const sandbox = {
      db,
      crypto: require('crypto'),
      HttpsError: TestHttpsError,
      contentGate: { screen: async () => null },
      onCall: (options, handler) => ({ options, handler }),
      FieldValue: {
        increment: n => ({ __pmIncrement: n }),
        serverTimestamp: () => 'SERVER_TS',
        delete: () => ({ __pmFieldDelete: true }),
      },
      Timestamp: {
        fromDate: date => ({ millis: date.getTime(), toDate: () => new Date(date.getTime()), toMillis: () => date.getTime() }),
        fromMillis: millis => ({ millis, toDate: () => new Date(millis), toMillis: () => millis }),
      },
      pmClientMessageId,
      getCallerAccessContext: async () => ({}),
      ...require('../../functions/block-edges'),
      exports: {},
      console,
    };
    vm.runInNewContext(`
      const PM_DEFAULT_SETTINGS = Object.freeze({ allowUserToUserPm: false });
      const PM_SETTINGS_DOC_ID = 'privateMessage';
      const PM_MAX_BODY_LENGTH = 300;
      const PM_MESSAGE_LIMIT = 50;
      const PM_AUDIT_RETENTION_DAYS = 180;
      const PM_DAILY_LIMIT_PER_UID = 100;
      const PM_DAILY_LIMIT_PER_PEER = 30;
      const PM_CLIENT_MSG_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
      ${helperSource}
      ${sendSource}
      globalThis.__send = exports.sendPrivateMessage;
    `, sandbox, { filename: 'send-private-message.vm.js' });
    return sandbox.__send.handler;
  }

  function seedUsers(db) {
    db.seed(`users/${PM_TEST_UID_A}`, { uid: PM_TEST_UID_A, displayName: 'A', role: 'admin' });
    db.seed(`users/${PM_TEST_UID_B}`, { uid: PM_TEST_UID_B, displayName: 'B', role: 'user' });
  }

  function sendRequest(data) {
    return { auth: { uid: PM_TEST_UID_A }, data: { toUid: PM_TEST_UID_B, body: 'hi', ...data } };
  }

  function writtenPaths(db) {
    return [...db._docs.keys()].sort();
  }

  test('without clientMsgId keeps the legacy random messageId and writes no clientMsgId field', async () => {
    const db = createPmMemoryFirestore();
    seedUsers(db);
    const send = loadSendPrivateMessage(db);
    const res = await send(sendRequest({}));
    expect(res.ok).toBe(true);
    expect(res.deduped).toBeUndefined();
    expect(res.messageId).toMatch(/^pmmsg_\d+_[a-z0-9]+$/);
    const own = db.get(pmTestMessagePath(PM_TEST_UID_A, res.messageId));
    expect(own).toMatchObject({ body: 'hi', direction: 'out' });
    expect(own).not.toHaveProperty('clientMsgId');
    expect(db.get(pmTestMessagePath(PM_TEST_UID_B, res.messageId))).not.toHaveProperty('clientMsgId');
  });

  test('same clientMsgId twice: second call is deduped with zero writes and no extra rate usage', async () => {
    const db = createPmMemoryFirestore();
    seedUsers(db);
    const send = loadSendPrivateMessage(db);
    const first = await send(sendRequest({ clientMsgId: 'abcDEF12_-' }));
    expect(first.deduped).toBeUndefined();
    expect(db.get(pmTestMessagePath(PM_TEST_UID_A, first.messageId)).clientMsgId).toBe('abcDEF12_-');
    expect(db.get(pmTestMessagePath(PM_TEST_UID_B, first.messageId))).not.toHaveProperty('clientMsgId');
    const before = writtenPaths(db).map(path => [path, JSON.stringify(db.get(path))]);
    const second = await send(sendRequest({ clientMsgId: 'abcDEF12_-' }));
    expect(second).toEqual({ ok: true, conversationId: first.conversationId, messageId: first.messageId, deduped: true });
    expect(writtenPaths(db).map(path => [path, JSON.stringify(db.get(path))])).toEqual(before);
  });

  test('reusing clientMsgId with a different body is rejected; malformed clientMsgId is invalid-argument', async () => {
    const db = createPmMemoryFirestore();
    seedUsers(db);
    const send = loadSendPrivateMessage(db);
    await send(sendRequest({ clientMsgId: 'abcDEF12_-' }));
    await expect(send(sendRequest({ clientMsgId: 'abcDEF12_-', body: 'other' })))
      .rejects.toMatchObject({ code: 'failed-precondition' });
    await expect(send(sendRequest({ clientMsgId: 'short' }))).rejects.toMatchObject({ code: 'invalid-argument' });
    await expect(send(sendRequest({ clientMsgId: 'has/slash_123' }))).rejects.toMatchObject({ code: 'invalid-argument' });
  });
});

describe('private message edit and recall transaction behavior', () => {
  function updateRequest(messageId, body = 'updated body') {
    return {
      auth: { uid: PM_TEST_UID_A },
      data: {
        conversationId: PM_TEST_CONVERSATION_ID,
        messageId,
        body,
      },
    };
  }

  test('edits all message mirrors and both previews when the target is latest on each side', async () => {
    const db = createPmMemoryFirestore();
    const messageId = pmSeedEditableScenario(db);
    const callable = loadPrivateMessageCallables(db).editPrivateMessage;

    expect(callable.options).toMatchObject({
      region: 'asia-east1',
      timeoutSeconds: 20,
      memory: '256MiB',
    });
    const result = await callable.handler(updateRequest(messageId));

    expect(result.status).toBe('edited');
    expect(db.get(pmTestMessagePath(PM_TEST_UID_A, messageId))).toMatchObject({
      body: 'updated body',
      preview: 'updated body',
      status: 'edited',
      editVersion: 1,
    });
    expect(db.get(pmTestMessagePath(PM_TEST_UID_B, messageId)).body).toBe('updated body');
    expect(db.get(pmTestAuditMessagePath(messageId)).editHistory).toHaveLength(1);
    expect(db.get(pmTestThreadPath(PM_TEST_UID_A))).toMatchObject({
      lastMessageBody: 'updated body',
      lastMessageStatus: 'edited',
    });
    expect(db.get(pmTestThreadPath(PM_TEST_UID_B))).toMatchObject({
      lastMessageBody: 'updated body',
      lastMessageStatus: 'edited',
    });
    expect(db.commits[0].writeCount).toBe(7);
    expect(db.attempts[0].operations.slice(0, 5).map(operation => operation.type)).toEqual([
      'read-doc',
      'read-doc',
      'read-doc',
      'read-doc',
      'read-doc',
    ]);
    expectPmReadsBeforeWrites(db);
  });

  test('editing an older message leaves both newer thread previews unchanged', async () => {
    const db = createPmMemoryFirestore();
    const messageId = pmSeedEditableScenario(db, {
      ownLastMessageId: 'pmmsg_newer_own',
      peerLastMessageId: 'pmmsg_newer_peer',
      ownPreview: 'newer own preview',
      peerPreview: 'newer peer preview',
    });
    const handler = loadPrivateMessageCallables(db).editPrivateMessage.handler;

    await handler(updateRequest(messageId));

    expect(db.get(pmTestMessagePath(PM_TEST_UID_A, messageId)).body).toBe('updated body');
    expect(db.get(pmTestThreadPath(PM_TEST_UID_A)).lastMessageBody).toBe('newer own preview');
    expect(db.get(pmTestThreadPath(PM_TEST_UID_B)).lastMessageBody).toBe('newer peer preview');
    expect(db.commits[0].writeCount).toBe(5);
  });

  test('preview updates are independent when thread state has drifted or one side is missing', async () => {
    const driftDb = createPmMemoryFirestore();
    const driftMessageId = pmSeedEditableScenario(driftDb, {
      peerLastMessageId: 'pmmsg_newer_peer',
      peerPreview: 'peer still newer',
    });
    const driftHandler = loadPrivateMessageCallables(driftDb).editPrivateMessage.handler;

    await driftHandler(updateRequest(driftMessageId, 'drift edit'));

    expect(driftDb.get(pmTestThreadPath(PM_TEST_UID_A)).lastMessageBody).toBe('drift edit');
    expect(driftDb.get(pmTestThreadPath(PM_TEST_UID_B)).lastMessageBody).toBe('peer still newer');
    expect(driftDb.commits[0].writeCount).toBe(6);

    const missingDb = createPmMemoryFirestore();
    const missingMessageId = pmSeedEditableScenario(missingDb, { includeOwnThread: false });
    const missingHandler = loadPrivateMessageCallables(missingDb).editPrivateMessage.handler;

    await missingHandler(updateRequest(missingMessageId, 'missing edit'));

    expect(missingDb.has(pmTestThreadPath(PM_TEST_UID_A))).toBe(false);
    expect(missingDb.get(pmTestThreadPath(PM_TEST_UID_B)).lastMessageBody).toBe('missing edit');
  });

  test('recall uses the same latest-only transaction and updates message/audit status', async () => {
    const db = createPmMemoryFirestore();
    const messageId = pmSeedEditableScenario(db);
    const handler = loadPrivateMessageCallables(db).recallPrivateMessage.handler;

    const result = await handler(updateRequest(messageId, 'ignored'));

    expect(result.status).toBe('recalled');
    expect(db.get(pmTestMessagePath(PM_TEST_UID_A, messageId))).toMatchObject({
      body: '',
      status: 'recalled',
      recalledByUid: PM_TEST_UID_A,
    });
    expect(db.get(pmTestMessagePath(PM_TEST_UID_B, messageId)).status).toBe('recalled');
    expect(db.get(pmTestAuditMessagePath(messageId)).editHistory[0].action).toBe('recall');
    expect(db.get(pmTestThreadPath(PM_TEST_UID_A)).lastMessageStatus).toBe('recalled');
    expectPmReadsBeforeWrites(db);
  });

  test('recall clears reactions on both message mirrors (2026-12-11)', async () => {
    const db = createPmMemoryFirestore();
    const messageId = pmSeedEditableScenario(db);
    [PM_TEST_UID_A, PM_TEST_UID_B].forEach(uid => {
      const path = pmTestMessagePath(uid, messageId);
      db.seed(path, { ...db.get(path), reactions: { [PM_TEST_UID_B]: 'like' } });
    });
    const handler = loadPrivateMessageCallables(db).recallPrivateMessage.handler;
    await handler(updateRequest(messageId));
    expect(db.get(pmTestMessagePath(PM_TEST_UID_A, messageId))).not.toHaveProperty('reactions');
    expect(db.get(pmTestMessagePath(PM_TEST_UID_B, messageId))).not.toHaveProperty('reactions');
  });

  test('recalling an older message keeps both newer previews while updating every message mirror', async () => {
    const db = createPmMemoryFirestore();
    const messageId = pmSeedEditableScenario(db, {
      ownLastMessageId: 'pmmsg_newer_own',
      peerLastMessageId: 'pmmsg_newer_peer',
      ownPreview: 'newer own preview',
      peerPreview: 'newer peer preview',
    });
    const handler = loadPrivateMessageCallables(db).recallPrivateMessage.handler;

    await handler(updateRequest(messageId));

    expect(db.get(pmTestMessagePath(PM_TEST_UID_A, messageId)).status).toBe('recalled');
    expect(db.get(pmTestMessagePath(PM_TEST_UID_B, messageId)).status).toBe('recalled');
    expect(db.get(pmTestAuditMessagePath(messageId)).editHistory[0].action).toBe('recall');
    expect(db.get(pmTestThreadPath(PM_TEST_UID_A))).toMatchObject({
      lastMessageBody: 'newer own preview',
      lastMessageStatus: 'active',
    });
    expect(db.get(pmTestThreadPath(PM_TEST_UID_B))).toMatchObject({
      lastMessageBody: 'newer peer preview',
      lastMessageStatus: 'active',
    });
    expect(db.commits[0].writeCount).toBe(5);
    expectPmReadsBeforeWrites(db);
  });

  test('recall updates only the matching thread preview when lastMessageId has drifted', async () => {
    const db = createPmMemoryFirestore();
    const messageId = pmSeedEditableScenario(db, {
      peerLastMessageId: 'pmmsg_newer_peer',
      peerPreview: 'peer newer preview',
    });
    const handler = loadPrivateMessageCallables(db).recallPrivateMessage.handler;

    await handler(updateRequest(messageId));

    expect(db.get(pmTestMessagePath(PM_TEST_UID_A, messageId)).status).toBe('recalled');
    expect(db.get(pmTestMessagePath(PM_TEST_UID_B, messageId)).status).toBe('recalled');
    expect(db.get(pmTestAuditMessagePath(messageId)).editHistory[0].action).toBe('recall');
    expect(db.get(pmTestThreadPath(PM_TEST_UID_A)).lastMessageStatus).toBe('recalled');
    expect(db.get(pmTestThreadPath(PM_TEST_UID_B))).toMatchObject({
      lastMessageBody: 'peer newer preview',
      lastMessageStatus: 'active',
    });
    expect(db.commits[0].writeCount).toBe(6);
    expectPmReadsBeforeWrites(db);
  });

  test('preserves domain HttpsError objects without logging or mutating when the peer already read', async () => {
    const db = createPmMemoryFirestore();
    const messageId = pmSeedEditableScenario(db, { peerRead: true });
    const consoleImpl = { error: jest.fn(), warn: jest.fn(), log: jest.fn() };
    const handler = loadPrivateMessageCallables(db, consoleImpl).editPrivateMessage.handler;

    await expect(handler(updateRequest(messageId))).rejects.toMatchObject({
      code: 'failed-precondition',
      message: 'message already read',
    });

    expect(db.get(pmTestMessagePath(PM_TEST_UID_A, messageId)).body).toBe('original body');
    expect(db.commits).toHaveLength(0);
    expect(consoleImpl.error).not.toHaveBeenCalled();
  });

  test('edit commit failure is atomic and logs only the hashed conversation context', async () => {
    const db = createPmMemoryFirestore();
    const messageId = pmSeedEditableScenario(db);
    const failure = new Error(`edit failure ${PM_TEST_CONVERSATION_ID}`);
    failure.code = 'deadline-exceeded';
    db.failNextCommit(failure);
    const consoleImpl = { error: jest.fn(), warn: jest.fn(), log: jest.fn() };
    const handler = loadPrivateMessageCallables(db, consoleImpl).editPrivateMessage.handler;

    await expect(handler(updateRequest(messageId))).rejects.toMatchObject({ code: 'unavailable' });

    expect(db.get(pmTestMessagePath(PM_TEST_UID_A, messageId)).body).toBe('original body');
    expect(db.get(pmTestThreadPath(PM_TEST_UID_A)).lastMessageBody).toBe('own latest preview');
    expect(db.commits).toHaveLength(0);
    const logged = consoleImpl.error.mock.calls[0][0];
    expect(logged).toMatchObject({
      event: 'private_message_callable_error',
      functionName: 'editPrivateMessage',
      errorCode: 'deadline-exceeded',
    });
    expect(JSON.stringify(logged)).not.toContain(PM_TEST_CONVERSATION_ID);
  });
});

describe('SportsAPI Pro callable fast layer', () => {
  test('exports callables with asia-east1, 256MiB memory, and secret binding', () => {
    const { exported } = makeScoreboardExports({
      access: { isSuperAdmin: true, hasPermission: () => true },
    });
    expect(exported.refreshSportsApiProScoreboard.options).toMatchObject({
      region: 'asia-east1',
      timeoutSeconds: 180,
      memory: '256MiB',
    });
    expect(exported.fetchSportsApiProMatchDetail.options).toMatchObject({
      region: 'asia-east1',
      timeoutSeconds: 90,
      memory: '256MiB',
    });
    expect(exported.refreshSportsApiProScoreboard.options.secrets[0].name).toBe('SPORTSAPI_PRO_API_KEY');
    expect(exported.fetchSportsApiProMatchDetail.options.secrets[0].name).toBe('SPORTSAPI_PRO_API_KEY');
    expect(exported.upsertScoreboardTranslations.options).toMatchObject({
      region: 'asia-east1',
      timeoutSeconds: 90,
      memory: '256MiB',
    });
  });

  test('manual refresh rejects unauthenticated callers before Firestore or provider access', async () => {
    const { db, exported } = makeScoreboardExports();
    await expect(exported.refreshSportsApiProScoreboard.handler({ auth: null, data: {} }))
      .rejects.toMatchObject({ code: 'unauthenticated' });
    expect(db.collection).not.toHaveBeenCalled();
  });

  test('manual refresh rejects callers without scoreboard permission before provider access', async () => {
    const { db, exported } = makeScoreboardExports({
      access: { isSuperAdmin: false, hasPermission: () => false },
    });
    await expect(exported.refreshSportsApiProScoreboard.handler({ auth: { uid: 'U123' }, data: {} }))
      .rejects.toMatchObject({ code: 'permission-denied' });
    expect(db.collection).not.toHaveBeenCalled();
  });

  test('manual refresh cooldown stops before collecting scoreboard data', async () => {
    const { db, exported } = makeScoreboardExports({
      access: { isSuperAdmin: true, hasPermission: () => true },
      usageData: { manualRefreshAt: { toMillis: () => Date.now() } },
    });
    await expect(exported.refreshSportsApiProScoreboard.handler({ auth: { uid: 'U123' }, data: {} }))
      .rejects.toMatchObject({ code: 'resource-exhausted' });
    expect(db.collection).toHaveBeenCalledWith('sportsApiProUsage');
  });

  test('match detail rejects invalid sport before Firestore or provider access', async () => {
    const { db, exported } = makeScoreboardExports();
    await expect(exported.fetchSportsApiProMatchDetail.handler({
      auth: { uid: 'U123' },
      data: { sport: 'unknown', matchId: 'm1' },
    })).rejects.toMatchObject({ code: 'invalid-argument' });
    expect(db.collection).not.toHaveBeenCalled();
  });

  test('translation upsert requires scoreboard translation or configure permission', async () => {
    const { db, exported } = makeScoreboardExports({
      access: { isSuperAdmin: false, hasPermission: () => false },
    });
    await expect(exported.upsertScoreboardTranslations.handler({
      auth: { uid: 'U123' },
      data: { items: [] },
    })).rejects.toMatchObject({ code: 'permission-denied' });
    expect(db.collection).not.toHaveBeenCalled();
  });

  test('fetchJson uses injected fetch implementation and x-api-key header', async () => {
    const fetchImpl = jest.fn(async () => ({
      ok: true,
      headers: { forEach: (cb) => cb('89', 'x-ratelimit-remaining') },
      json: async () => ({ data: [{ id: 1 }] }),
    }));

    const result = await sportsApiProTest.fetchJson({
      apiKey: 'KEY_FOR_TEST',
      baseUrl: 'https://v2.football.sportsapipro.com',
      path: '/api/live',
      sport: 'football',
      kind: 'live',
      fetchImpl,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][0]).toBe('https://v2.football.sportsapipro.com/api/live');
    expect(fetchImpl.mock.calls[0][1].headers['x-api-key']).toBe('KEY_FOR_TEST');
    expect(result.payload).toEqual({ data: [{ id: 1 }] });
    expect(result.headers['x-ratelimit-remaining']).toBe('89');
  });
});

describe('adjustTeamReservation CF member stamping', () => {
  test('includes club staff UIDs even when users.teamIds is empty', () => {
    const memberSet = cfBuildTeamReservationMemberUidSet(
      {
        captainUid: 'captain_uid',
        leaderUid: 'leader_uid',
        leaderUids: ['leader2_uid'],
        coachUids: ['coach_uid'],
      },
      [
        {
          id: 'member_doc',
          data: {
            uid: 'member_uid',
            lineUserId: 'member_line_uid',
          },
        },
      ],
    );

    expect(memberSet.has('member_uid')).toBe(true);
    expect(memberSet.has('coach_uid')).toBe(true);
    expect(memberSet.has('leader2_uid')).toBe(true);
  });

  test('stamps existing staff registration into the team reservation group', () => {
    const teamName = 'Team A';
    const teamId = 'teamA';
    const memberSet = cfBuildTeamReservationMemberUidSet(
      { id: teamId, name: teamName, coachUids: ['staff_uid'] },
      [],
    );
    const regs = [
      { _docId: 'r1', userId: 'staff_uid', userName: 'Staff', participantType: 'self', status: 'confirmed' },
      { _docId: 'r2', userId: 'other_uid', userName: 'Other', participantType: 'self', status: 'confirmed' },
    ];
    const stamped = regs
      .filter(reg => reg.participantType !== 'companion')
      .filter(reg => memberSet.has(String(reg.userId || '').trim()))
      .map(reg => ({
        ...reg,
        teamReservationTeamId: teamId,
        teamReservationTeamName: teamName,
        teamSeatSource: reg.status === 'waitlisted' ? 'waitlist' : (reg.teamSeatSource || 'reserved'),
      }));

    expect(stamped).toHaveLength(1);
    expect(stamped[0]).toMatchObject({
      userId: 'staff_uid',
      teamReservationTeamId: 'teamA',
      teamReservationTeamName: 'Team A',
      teamSeatSource: 'reserved',
    });
  });

  test('blocks reservation changes for course-linked events after publication', () => {
    const source = readCloudFunctionSource('adjustTeamReservation');

    expect(source).toContain('if (isCourseLinkedEventData(ed))');
    expect(source).not.toContain('if (isPrivateCourseLinkedEventData(ed))');
    expect(source).toContain('throw courseLinkedEventManagedByCourseError();');
  });

  test('uses shared waitlist promotion after reservation changes', () => {
    const source = readCloudFunctionSource('adjustTeamReservation');

    expect(source).toContain('promoteWaitlistForAvailableSeats(eventForRebuild, activeRegs)');
    expect(source).not.toContain('const candidate = sortWaitlistCandidates(activeRegs).find');
  });

  test('notifies and grants signup exp for reservation-driven promotions', () => {
    const source = readCloudFunctionSource('adjustTeamReservation');

    expect(source).toContain('writeInboxNotification({');
    expect(source).toContain('title: "候補遞補通知"');
    expect(source).toContain('adjustExpInternal({');
    expect(source).toContain('ruleKey: "register_activity"');
  });
});

const ADMIN_MANAGED_USER_PROFILE_FIELDS = ['region', 'gender', 'birthday', 'sports', 'phone', 'email'];
const SECONDARY_IDENTITY_AVATAR_MAX_URL_LENGTH = 2000;
const IDENTITY_SETTINGS_TOP_LEVEL_FIELDS = new Set(['profileActiveIdentityId', 'identities']);
const IDENTITY_SETTINGS_IDENTITIES_FIELDS = new Set(['secondary']);
const IDENTITY_SETTINGS_SECONDARY_FIELDS = new Set([
  'identityId',
  'enabled',
  'displayName',
  'displayRoleLabel',
  'isPrimary',
  'editable',
]);
const IDENTITY_ACTIVE_IDS = new Set(['main', 'secondary']);

/** Mirror of sanitizeAdminManagedProfileUpdates (index.js:318-341) */
function sanitizeAdminManagedProfileUpdates(rawUpdates) {
  if (!rawUpdates || typeof rawUpdates !== 'object' || Array.isArray(rawUpdates)) {
    return {};
  }
  const next = {};
  ADMIN_MANAGED_USER_PROFILE_FIELDS.forEach((field) => {
    if (!Object.prototype.hasOwnProperty.call(rawUpdates, field)) return;
    const value = rawUpdates[field];
    if (value == null) {
      next[field] = null;
      return;
    }
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (field === 'birthday') {
      next[field] = trimmed ? trimmed.replace(/-/g, '/') : null;
      return;
    }
    if (field === 'email') {
      if (!trimmed) {
        next[field] = null;
        return;
      }
      if (trimmed.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
        next[field] = trimmed;
      }
      return;
    }
    next[field] = trimmed;
  });
  return next;
}

/** Mirror of restriction value normalization (index.js:1160-1162) */
function normalizeRestrictionValue(restrictionUpdate) {
  return restrictionUpdate === true
    || restrictionUpdate?.restricted === true
    || restrictionUpdate?.isRestricted === true;
}

function normalizeCallableString(value, maxLength) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return '';
  return trimmed;
}

function isPlainRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyAllowedKeys(value, allowedKeys) {
  if (!isPlainRecord(value)) return true;
  return Object.keys(value).every((key) => allowedKeys.has(key));
}

function normalizeStorageBucketName(value) {
  const bucket = normalizeCallableString(value, 180)
    .replace(/^gs:\/\//i, '')
    .replace(/\/+$/g, '');
  if (!bucket || bucket.includes('/')) return '';
  return bucket;
}

function validateIdentitySettingsCommit(data) {
  const payload = isPlainRecord(data) ? data : {};
  if (!hasOnlyAllowedKeys(payload, IDENTITY_SETTINGS_TOP_LEVEL_FIELDS)) {
    return { error: 'invalid-argument', field: 'payload' };
  }
  const activeId = normalizeCallableString(payload.profileActiveIdentityId, 24);
  if (!IDENTITY_ACTIVE_IDS.has(activeId)) {
    return { error: 'invalid-argument', field: 'profileActiveIdentityId' };
  }
  const identities = isPlainRecord(payload.identities) ? payload.identities : {};
  if (!hasOnlyAllowedKeys(identities, IDENTITY_SETTINGS_IDENTITIES_FIELDS)) {
    return { error: 'invalid-argument', field: 'identities' };
  }
  const secondary = isPlainRecord(identities.secondary) ? identities.secondary : {};
  if (!hasOnlyAllowedKeys(secondary, IDENTITY_SETTINGS_SECONDARY_FIELDS)) {
    return { error: 'invalid-argument', field: 'secondary' };
  }
  const enabled = secondary.enabled === true;
  const displayName = normalizeCallableString(secondary.displayName, 40);
  if (enabled && !displayName) {
    return { error: 'invalid-argument', field: 'displayName' };
  }
  if (activeId === 'secondary' && !enabled) {
    return { error: 'failed-precondition', field: 'enabled' };
  }
  return null;
}

function isSecondaryIdentityAvatarStoragePathForUid(pathValue, uid) {
  const safePath = normalizeCallableString(pathValue, 512);
  const safeUid = normalizeCallableString(uid, 128);
  if (!safePath || !safeUid) return false;
  const expectedPrefix = `images/users/${safeUid}/identities/secondary/`;
  const fileName = safePath.startsWith(expectedPrefix)
    ? safePath.slice(expectedPrefix.length)
    : '';
  return !!fileName && !fileName.includes('/');
}

function isFirebaseStorageDownloadUrl(urlValue) {
  const url = normalizeCallableString(urlValue, SECONDARY_IDENTITY_AVATAR_MAX_URL_LENGTH);
  return /^https:\/\/firebasestorage\.googleapis\.com\//i.test(url)
    || /^https:\/\/storage\.googleapis\.com\//i.test(url);
}

function firebaseStorageUrlMatchesObject(urlValue, bucketValue, pathValue) {
  const url = normalizeCallableString(urlValue, SECONDARY_IDENTITY_AVATAR_MAX_URL_LENGTH);
  const expectedBucket = normalizeStorageBucketName(bucketValue);
  const expectedPath = normalizeCallableString(pathValue, 512);
  if (!url || !expectedBucket || !expectedPath) return false;
  try {
    const parsed = new URL(url);
    if (parsed.hostname === 'firebasestorage.googleapis.com') {
      const parts = parsed.pathname.split('/');
      const bucketIndex = parts.indexOf('b');
      const objectIndex = parts.indexOf('o');
      if (bucketIndex < 0 || objectIndex < 0 || objectIndex <= bucketIndex) return false;
      const bucket = decodeURIComponent(parts[bucketIndex + 1] || '');
      const objectPath = decodeURIComponent(parts.slice(objectIndex + 1).join('/'));
      return bucket === expectedBucket && objectPath === expectedPath;
    }
    if (parsed.hostname === 'storage.googleapis.com') {
      const parts = parsed.pathname.split('/').filter(Boolean);
      const bucket = decodeURIComponent(parts[0] || '');
      const objectPath = decodeURIComponent(parts.slice(1).join('/'));
      return bucket === expectedBucket && objectPath === expectedPath;
    }
  } catch (_) {}
  return false;
}

function validateSecondaryIdentityAvatarCommit(data, uid, projectId = 'demo-project') {
  const payload = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  if (payload.clear === true) return null;
  const avatarUrl = normalizeCallableString(payload.avatarUrl, SECONDARY_IDENTITY_AVATAR_MAX_URL_LENGTH);
  const avatarStoragePath = normalizeCallableString(payload.avatarStoragePath, 512);
  const avatarStorageBucket = normalizeStorageBucketName(payload.avatarStorageBucket);
  if (!avatarUrl || !isFirebaseStorageDownloadUrl(avatarUrl)) return { error: 'invalid-argument', field: 'avatarUrl' };
  if (!isSecondaryIdentityAvatarStoragePathForUid(avatarStoragePath, uid)) return { error: 'permission-denied', field: 'avatarStoragePath' };
  if (!avatarStorageBucket) return { error: 'invalid-argument', field: 'avatarStorageBucket' };
  if (
    projectId
    && avatarStorageBucket !== `${projectId}.appspot.com`
    && avatarStorageBucket !== `${projectId}.firebasestorage.app`
    && avatarStorageBucket !== `${projectId}-asia-east1`
  ) {
    return { error: 'invalid-argument', field: 'avatarStorageBucket' };
  }
  if (!firebaseStorageUrlMatchesObject(avatarUrl, avatarStorageBucket, avatarStoragePath)) {
    return { error: 'invalid-argument', field: 'avatarUrlObjectMismatch' };
  }
  return null;
}

describe('adminManageUser source contract', () => {
  test('uses production authorization and graph modules before every write', () => {
    const fs = require('fs');
    const path = require('path');
    const wholeSource = fs.readFileSync(
      path.join(__dirname, '..', '..', 'functions', 'index.js'),
      'utf8'
    );
    const start = wholeSource.indexOf('exports.adminManageUser = onCall(');
    const end = wholeSource.indexOf('exports.commitIdentitySettings = onCall', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const source = wholeSource.slice(start, end);

    expect(wholeSource).toContain(
      'const { decideAdminManageUser } = require("./admin-user-authz");'
    );
    expect(wholeSource).toContain(
      'const { createRoleGraphLoader } = require("./role-hierarchy");'
    );
    expect(source).toContain('createRoleGraphLoader({ db })');
    expect(source).toContain('roleGraph = await loadRoleGraph()');
    expect(source).toContain('const decision = decideAdminManageUser({');
    expect(source).toContain('if (!decision.ok)');
    expect(source).toContain('builtinLevels: ROLE_LEVELS');
    expect(source).toContain('restrict: ADMIN_USER_RESTRICT_PERMISSION');
    expect(source).toContain('changeRole: ADMIN_USER_CHANGE_ROLE_PERMISSION');

    const decisionIndex = source.indexOf('decideAdminManageUser(');
    expect(decisionIndex).toBeGreaterThanOrEqual(0);
    [
      // 會員資料讀取強化第二版：電話、信箱另寫 profilePrivate，根文件寫入改由 targetRootRef／batch 進行。
      'await targetRootRef.update(nextUpdates)',
      'await batch.commit()',
      'targetRootRef.collection("profilePrivate").doc("profile")',
      'await ensureAuthUser(resolvedTargetUid)',
      'await setRoleClaimMerged(resolvedTargetUid, nextUpdates.role)',
    ].forEach(write => {
      const writeIndex = source.indexOf(write);
      expect(writeIndex).toBeGreaterThan(decisionIndex);
    });

    expect(source).not.toContain('roleExists(');
    expect(source).not.toContain('ROLE_LEVELS[access.role] ?? 0');
    expect(source).not.toContain('ROLE_LEVELS[targetRole] ?? 0');
    expect(source).not.toContain('ROLE_LEVELS[nextRole] ?? 0');
  });
});

describe('commitIdentitySettings validation', () => {
  test('second identity callable access follows effective permission including user grants', () => {
    expect(canUseSecondaryIdentityAccess({
      role: 'user',
      hasPermission: (code) => code === SECONDARY_IDENTITY_PERMISSION,
    })).toBe(true);
    expect(canUseSecondaryIdentityAccess({
      role: 'user',
      hasPermission: () => false,
    })).toBe(false);
    expect(canUseSecondaryIdentityAccess({
      role: 'admin',
      hasPermission: (code) => code === SECONDARY_IDENTITY_PERMISSION,
    })).toBe(true);
    expect(canUseSecondaryIdentityAccess({
      role: 'admin',
      hasPermission: () => false,
    })).toBe(false);
    expect(canUseSecondaryIdentityAccess({
      role: 'super_admin',
      hasPermission: () => true,
    })).toBe(true);
  });

  test('accepts main and enabled secondary identity settings payloads', () => {
    expect(validateIdentitySettingsCommit({
      profileActiveIdentityId: 'main',
      identities: {
        secondary: {
          identityId: 'secondary',
          enabled: false,
          displayName: 'Alias',
          displayRoleLabel: 'User',
          isPrimary: false,
          editable: true,
        },
      },
    })).toBeNull();

    expect(validateIdentitySettingsCommit({
      profileActiveIdentityId: 'secondary',
      identities: {
        secondary: {
          identityId: 'secondary',
          enabled: true,
          displayName: 'Alias',
          displayRoleLabel: 'User',
          isPrimary: false,
          editable: true,
        },
      },
    })).toBeNull();
  });

  test('rejects activating disabled secondary identity and unexpected fields', () => {
    expect(validateIdentitySettingsCommit({
      profileActiveIdentityId: 'secondary',
      identities: {
        secondary: {
          enabled: false,
          displayName: 'Alias',
        },
      },
    })).toMatchObject({ error: 'failed-precondition', field: 'enabled' });

    expect(validateIdentitySettingsCommit({
      profileActiveIdentityId: 'main',
      identities: {
        secondary: {
          enabled: false,
          avatarUrl: 'https://example.com/avatar.png',
        },
      },
    })).toMatchObject({ error: 'invalid-argument', field: 'secondary' });
  });
});

describe('commitSecondaryIdentityAvatar validation', () => {
  test('accepts own secondary identity avatar object in project bucket', () => {
    const result = validateSecondaryIdentityAvatarCommit({
      avatarUrl: 'https://firebasestorage.googleapis.com/v0/b/demo-project.firebasestorage.app/o/images%2Fusers%2FuidUser%2Fidentities%2Fsecondary%2Fa.png?alt=media',
      avatarStoragePath: 'images/users/uidUser/identities/secondary/a.png',
      avatarStorageBucket: 'demo-project.firebasestorage.app',
    }, 'uidUser', 'demo-project');
    expect(result).toBeNull();
  });

  test('accepts asia-east1 upload bucket and gs:// bucket input after normalization', () => {
    expect(validateSecondaryIdentityAvatarCommit({
      avatarUrl: 'https://firebasestorage.googleapis.com/v0/b/demo-project-asia-east1/o/images%2Fusers%2FuidUser%2Fidentities%2Fsecondary%2Fa.png?alt=media',
      avatarStoragePath: 'images/users/uidUser/identities/secondary/a.png',
      avatarStorageBucket: 'gs://demo-project-asia-east1',
    }, 'uidUser', 'demo-project')).toBeNull();

    expect(validateSecondaryIdentityAvatarCommit({
      avatarUrl: 'https://storage.googleapis.com/demo-project-asia-east1/images/users/uidUser/identities/secondary/a.png',
      avatarStoragePath: 'images/users/uidUser/identities/secondary/a.png',
      avatarStorageBucket: 'demo-project-asia-east1',
    }, 'uidUser', 'demo-project')).toBeNull();
  });

  test('rejects cross-user, nested, external-url, and cross-project commits', () => {
    expect(validateSecondaryIdentityAvatarCommit({
      avatarUrl: 'https://firebasestorage.googleapis.com/v0/b/demo-project.firebasestorage.app/o/a.png?alt=media',
      avatarStoragePath: 'images/users/uidOther/identities/secondary/a.png',
      avatarStorageBucket: 'demo-project.firebasestorage.app',
    }, 'uidUser', 'demo-project')).toMatchObject({ error: 'permission-denied' });

    expect(validateSecondaryIdentityAvatarCommit({
      avatarUrl: 'https://firebasestorage.googleapis.com/v0/b/demo-project.firebasestorage.app/o/a.png?alt=media',
      avatarStoragePath: 'images/users/uidUser/identities/secondary/nested/a.png',
      avatarStorageBucket: 'demo-project.firebasestorage.app',
    }, 'uidUser', 'demo-project')).toMatchObject({ error: 'permission-denied' });

    expect(validateSecondaryIdentityAvatarCommit({
      avatarUrl: 'https://evil.example/avatar.png',
      avatarStoragePath: 'images/users/uidUser/identities/secondary/a.png',
      avatarStorageBucket: 'demo-project.firebasestorage.app',
    }, 'uidUser', 'demo-project')).toMatchObject({ error: 'invalid-argument', field: 'avatarUrl' });

    expect(validateSecondaryIdentityAvatarCommit({
      avatarUrl: 'https://firebasestorage.googleapis.com/v0/b/other-project.firebasestorage.app/o/a.png?alt=media',
      avatarStoragePath: 'images/users/uidUser/identities/secondary/a.png',
      avatarStorageBucket: 'other-project.firebasestorage.app',
    }, 'uidUser', 'demo-project')).toMatchObject({ error: 'invalid-argument', field: 'avatarStorageBucket' });
  });

  test('rejects Firebase Storage URL that does not point to the submitted bucket/path', () => {
    expect(validateSecondaryIdentityAvatarCommit({
      avatarUrl: 'https://firebasestorage.googleapis.com/v0/b/demo-project.firebasestorage.app/o/images%2Fusers%2FuidOther%2Fidentities%2Fsecondary%2Fa.png?alt=media',
      avatarStoragePath: 'images/users/uidUser/identities/secondary/a.png',
      avatarStorageBucket: 'demo-project.firebasestorage.app',
    }, 'uidUser', 'demo-project')).toMatchObject({ error: 'invalid-argument', field: 'avatarUrlObjectMismatch' });

    expect(validateSecondaryIdentityAvatarCommit({
      avatarUrl: 'https://storage.googleapis.com/demo-project.firebasestorage.app/images/users/uidUser/identities/secondary/a.png',
      avatarStoragePath: 'images/users/uidUser/identities/secondary/a.png',
      avatarStorageBucket: 'demo-project.firebasestorage.app',
    }, 'uidUser', 'demo-project')).toBeNull();
  });

  test('clear request is accepted without URL or Storage metadata', () => {
    expect(validateSecondaryIdentityAvatarCommit({ clear: true }, 'uidUser')).toBeNull();
  });
});

describe('sanitizeAdminManagedProfileUpdates', () => {
  test('returns empty object for non-object input', () => {
    expect(sanitizeAdminManagedProfileUpdates(null)).toEqual({});
    expect(sanitizeAdminManagedProfileUpdates(undefined)).toEqual({});
    expect(sanitizeAdminManagedProfileUpdates('str')).toEqual({});
    expect(sanitizeAdminManagedProfileUpdates([])).toEqual({});
  });

  test('drops unknown fields', () => {
    const result = sanitizeAdminManagedProfileUpdates({
      region: '台北', name: 'malicious', isAdmin: true, role: 'super_admin',
    });
    expect(result).toEqual({ region: '台北' });
  });

  test('trims string values', () => {
    const result = sanitizeAdminManagedProfileUpdates({ region: '  台北  ', phone: ' 0912345678 ', email: ' admin@example.com ' });
    expect(result.region).toBe('台北');
    expect(result.phone).toBe('0912345678');
    expect(result.email).toBe('admin@example.com');
  });

  test('normalizes birthday format (- → /)', () => {
    expect(sanitizeAdminManagedProfileUpdates({ birthday: '1990-01-15' }).birthday).toBe('1990/01/15');
    expect(sanitizeAdminManagedProfileUpdates({ birthday: '1990/01/15' }).birthday).toBe('1990/01/15');
  });

  test('null value sets field to null (allows clearing)', () => {
    expect(sanitizeAdminManagedProfileUpdates({ region: null }).region).toBeNull();
  });

  test('non-string non-null value silently dropped', () => {
    const result = sanitizeAdminManagedProfileUpdates({ region: 123, gender: true, phone: {} });
    expect(result).toEqual({});
  });

  test('empty birthday string sets null', () => {
    expect(sanitizeAdminManagedProfileUpdates({ birthday: '   ' }).birthday).toBeNull();
  });

  test('empty email string clears email and invalid email is dropped', () => {
    expect(sanitizeAdminManagedProfileUpdates({ email: '   ' }).email).toBeNull();
    expect(sanitizeAdminManagedProfileUpdates({ email: 'not-an-email' })).toEqual({});
  });
});

describe('adminManageUser restriction value normalization', () => {
  test('boolean true → restricted', () => {
    expect(normalizeRestrictionValue(true)).toBe(true);
  });

  test('boolean false → not restricted', () => {
    expect(normalizeRestrictionValue(false)).toBe(false);
  });

  test('object { restricted: true } → restricted', () => {
    expect(normalizeRestrictionValue({ restricted: true })).toBe(true);
  });

  test('object { isRestricted: true } → restricted (legacy field name)', () => {
    expect(normalizeRestrictionValue({ isRestricted: true })).toBe(true);
  });

  test('object with neither key → not restricted', () => {
    expect(normalizeRestrictionValue({})).toBe(false);
    expect(normalizeRestrictionValue({ other: true })).toBe(false);
  });

  test('object with explicit false → not restricted', () => {
    expect(normalizeRestrictionValue({ restricted: false })).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════
//  adjustExp — edge cases (index.js:1230-1390)
//  2026-04-27 補強：原本只測 4 個基本驗證，補上 mode/clamp/limit
// ═══════════════════════════════════════════════════════════════

const VALID_EXP_MODES = ['auto', 'manual', 'batch', 'team', 'teamExp'];

/** Mirror of adjustExp mode validation (index.js:1261-1264) */
function validateExpMode(mode) {
  if (!VALID_EXP_MODES.includes(mode)) return { error: 'invalid-argument', msg: `Invalid mode: ${mode}` };
  return null;
}

/** Mirror of adjustExp auto-mode amount limit (index.js:1267-1271) */
function validateAutoModeAmount(amount) {
  if (amount < -100 || amount > 100) {
    return { error: 'invalid-argument', msg: 'Auto mode amount must be between -100 and +100' };
  }
  return null;
}

/** Mirror of teamExp clamp (index.js:1299) */
function clampTeamExp(oldExp, amount) {
  return Math.min(10000, Math.max(0, oldExp + amount));
}

/** Mirror of batch/team target count limit (index.js:1333) */
function validateBatchTargets(targets) {
  if (!Array.isArray(targets) || targets.length === 0) {
    return { error: 'invalid-argument', msg: 'targets array is required' };
  }
  if (targets.length > 50) return { error: 'invalid-argument', msg: 'Maximum 50 targets per batch' };
  return null;
}

/** Mirror of operator label sanitization (index.js:1281-1283) */
function safeOperatorLabel(operatorLabel) {
  return (typeof operatorLabel === 'string' && operatorLabel.trim())
    ? operatorLabel.trim().slice(0, 50)
    : '管理員';
}

/** Mirror of reason sanitization (index.js:1280) */
function safeReason(reason) {
  return reason.trim().slice(0, 200);
}

describe('adjustExp mode validation', () => {
  test('accepts all 5 valid modes', () => {
    VALID_EXP_MODES.forEach(mode => {
      expect(validateExpMode(mode)).toBeNull();
    });
  });

  test('rejects unknown mode', () => {
    expect(validateExpMode('hack').error).toBe('invalid-argument');
    expect(validateExpMode('').error).toBe('invalid-argument');
    expect(validateExpMode(null).error).toBe('invalid-argument');
    expect(validateExpMode(undefined).error).toBe('invalid-argument');
  });
});

describe('adjustExp auto-mode amount limit (±100)', () => {
  test('accepts boundary +100', () => {
    expect(validateAutoModeAmount(100)).toBeNull();
  });

  test('accepts boundary -100', () => {
    expect(validateAutoModeAmount(-100)).toBeNull();
  });

  test('rejects +101', () => {
    expect(validateAutoModeAmount(101).error).toBe('invalid-argument');
  });

  test('rejects -101', () => {
    expect(validateAutoModeAmount(-101).error).toBe('invalid-argument');
  });

  test('accepts middle values', () => {
    expect(validateAutoModeAmount(50)).toBeNull();
    expect(validateAutoModeAmount(-50)).toBeNull();
  });
});

describe('adjustExp teamExp clamp [0, 10000]', () => {
  test('clamp negative result to 0 (over-deduct)', () => {
    expect(clampTeamExp(50, -100)).toBe(0);
  });

  test('clamp over-cap result to 10000', () => {
    expect(clampTeamExp(9000, 5000)).toBe(10000);
  });

  test('normal addition', () => {
    expect(clampTeamExp(500, 200)).toBe(700);
  });

  test('normal deduction', () => {
    expect(clampTeamExp(500, -200)).toBe(300);
  });

  test('exactly 0 stays 0', () => {
    expect(clampTeamExp(0, 0)).toBe(0);
  });

  test('exactly 10000 stays 10000', () => {
    expect(clampTeamExp(10000, 0)).toBe(10000);
  });
});

describe('adjustExp batch/team target count limit', () => {
  test('rejects empty targets', () => {
    expect(validateBatchTargets([]).error).toBe('invalid-argument');
    expect(validateBatchTargets(null).error).toBe('invalid-argument');
    expect(validateBatchTargets(undefined).error).toBe('invalid-argument');
  });

  test('accepts boundary 50 targets', () => {
    const arr = Array(50).fill('uid');
    expect(validateBatchTargets(arr)).toBeNull();
  });

  test('rejects 51 targets', () => {
    const arr = Array(51).fill('uid');
    expect(validateBatchTargets(arr).error).toBe('invalid-argument');
  });

  test('accepts 1 target', () => {
    expect(validateBatchTargets(['uid'])).toBeNull();
  });
});

describe('adjustExp operator label + reason sanitization', () => {
  test('operator label trims whitespace', () => {
    expect(safeOperatorLabel('  Alice  ')).toBe('Alice');
  });

  test('operator label caps at 50 chars', () => {
    const longLabel = 'A'.repeat(100);
    expect(safeOperatorLabel(longLabel).length).toBe(50);
  });

  test('operator label defaults to 管理員 when empty/non-string', () => {
    expect(safeOperatorLabel('')).toBe('管理員');
    expect(safeOperatorLabel('   ')).toBe('管理員');
    expect(safeOperatorLabel(null)).toBe('管理員');
    expect(safeOperatorLabel(undefined)).toBe('管理員');
    expect(safeOperatorLabel(123)).toBe('管理員');
  });

  test('reason trims and caps at 200 chars', () => {
    expect(safeReason('  test  ')).toBe('test');
    const longReason = 'X'.repeat(500);
    expect(safeReason(longReason).length).toBe(200);
  });
});

describe('deleteTournament callable source', () => {
  test('uses v2 callable, permission guard, and root-last helper flow', () => {
    const source = readCloudFunctionSource('deleteTournament');
    expect(source).toContain('onCall(');
    expect(source).toContain('region: "asia-east1"');
    expect(source).toContain('timeoutSeconds: 60');
    expect(source).toContain('memory: "512MiB"');
    expect(source).toContain('getCallerAccessContext(request)');
    expect(source).toContain('assertCanDeleteTournament(callerAccess)');
    const guardSource = readSourceBetween('function assertCanDeleteTournament', 'async function listTournamentDeleteRefs');
    expect(guardSource).toContain('admin.tournaments.delete');
    expect(source).toContain('listTournamentDeleteRefs(tournamentRef)');
    expect(source).toContain('commitDeleteRefsInChunks(childRefs)');
    expect(source).toContain('rootBatch.delete(tournamentRef)');
    expect(source).toContain('alreadyDeleted: true');
  });

  test('scans applications, entries, and members before deleting root', () => {
    const source = readSourceBetween(
      'async function listTournamentDeleteRefs',
      'async function commitDeleteRefsInChunks'
    );
    expect(source).toContain('collection("applications")');
    expect(source).toContain('collection("entries")');
    expect(source).toContain('collection("members")');
    expect(source.indexOf('membersSnap.docs.forEach')).toBeLessThan(source.indexOf('childRefs.push(entryDoc.ref)'));
  });
});

describe('ApiService tournament delete source', () => {
  test('uses callable delete and no longer directly deletes tournament subcollections', () => {
    const apiSource = fs.readFileSync(
      path.join(__dirname, '..', '..', 'js', 'api-service.js'),
      'utf8'
    );
    const start = apiSource.indexOf('async deleteTournamentAwait');
    expect(start).toBeGreaterThanOrEqual(0);
    const end = apiSource.indexOf('\n  },', start);
    const source = apiSource.slice(start, end);
    expect(source).toContain('FirebaseService.deleteTournamentAtomic');
    expect(source).not.toContain("collection('applications')");
    expect(source).not.toContain("collection('entries')");
    expect(source).not.toContain('docRef.delete');
  });

  test('FirebaseService updateCourseSession uses linked-session callable', () => {
    const crudSource = fs.readFileSync(
      path.join(__dirname, '..', '..', 'js', 'firebase-crud.js'),
      'utf8'
    );
    const start = crudSource.indexOf('async updateCourseSession');
    expect(start).toBeGreaterThanOrEqual(0);
    const end = crudSource.indexOf('\n  },', start);
    const source = crudSource.slice(start, end);
    expect(source).toContain("ensureFirebaseFunctionsSdk('asia-east1')");
    expect(source).toContain("httpsCallable('updateEduCourseSession')");
    expect(source).not.toContain("collection('sessions').doc(sessionId).update");
  });
  test('FirebaseService exposes deleteTournamentAtomic wrapper in asia-east1', () => {
    const crudSource = fs.readFileSync(
      path.join(__dirname, '..', '..', 'js', 'firebase-crud.js'),
      'utf8'
    );
    const start = crudSource.indexOf('async deleteTournamentAtomic');
    expect(start).toBeGreaterThanOrEqual(0);
    const end = crudSource.indexOf('\n  },', start);
    const source = crudSource.slice(start, end);
    expect(source).toContain("ensureFirebaseFunctionsSdk('asia-east1')");
    expect(source).toContain("httpsCallable('deleteTournament')");
  });

  test('rescheduled course lessons are closed on every edu session write path', () => {
    const selfAttendance = readCloudFunctionSource('saveEduCourseSelfAttendance');
    expect(selfAttendance).toContain('"closed", "rescheduled"');

    const selfLeave = readCloudFunctionSource('saveEduCourseSelfLeave');
    expect(selfLeave).toContain('sanitizeStr(session.status, 32).toLowerCase() === "rescheduled"');
    expect(selfLeave).toContain('SELF_ATTENDANCE_SESSION_CLOSED');

    const staffAttendance = readCloudFunctionSource('saveEduSessionAttendanceChanges');
    expect(staffAttendance).toContain('sanitizeStr(session.status, 32).toLowerCase() === "rescheduled"');
    expect(staffAttendance).toContain('SESSION_RESCHEDULED');

    const convert = readCloudFunctionSource('createEventFromCourseLesson');
    expect(convert).toContain('"removed", "rescheduled"');
    expect(convert).toContain('SESSION_NOT_CONVERTIBLE');

    const skipReasonSource = readSourceBetween(
      'function getEduCourseSessionRosterSyncSkipReason',
      'function hasEduCourseEnrollmentRosterRelevantChange'
    );
    expect(skipReasonSource).toContain('"ended", "rescheduled"');
    expect(skipReasonSource).toContain('terminal_session');
  });

  test('updateEduCourseSession only refuses to reschedule finished or removed lessons', () => {
    const source = readCloudFunctionSource('updateEduCourseSession');
    expect(source).toContain('sanitizeStr(updates.status, 32).toLowerCase() === "rescheduled"');
    expect(source).toContain('["done", "removed"].includes(currentStatus)');
    expect(source).toContain('SESSION_NOT_RESCHEDULABLE');
    // 停課與已轉化成活動的課堂都必須可以調課
    expect(source).not.toContain('"done", "cancelled", "canceled", "removed"');
    expect(source).not.toContain('linkSnap.exists || [');
  });

  test('rescheduling a course lesson cancels its linked event', () => {
    const source = readSourceBetween(
      'async function syncCourseLessonEventDetailsFromSessionInternal',
      'function courseEnrollmentDocId'
    );
    expect(source).toContain('["cancelled", "canceled", "rescheduled"].includes(sessionStatus)');
    expect(source).toContain('if (statusUpdate) update.status = statusUpdate;');
  });
});

describe('syncGroupActionStatus caller authorization', () => {
  function makeAccess(role, permissions = []) {
    return {
      role,
      permissions,
      isSuperAdmin: role === 'super_admin',
      hasPermission(code) {
        return role === 'super_admin' || permissions.includes(code);
      },
    };
  }

  function cloneDeep(value) {
    if (value instanceof SyncTimestamp) return value;
    if (Array.isArray(value)) return value.map(cloneDeep);
    if (!value || typeof value !== 'object') return value;
    return Object.entries(value).reduce((copy, [k, v]) => {
      copy[k] = cloneDeep(v);
      return copy;
    }, {});
  }

  function readField(data, fieldPath) {
    return String(fieldPath || '').split('.').reduce(
      (v, k) => (v == null ? undefined : v[k]),
      data
    );
  }

  // ASSUMPTION: inbox items are { path: 'users/{uid}/inbox/{msgId}', data: { ...meta } }
  function createSyncGroupMemoryDb({ inbox = [], teams = {}, tournaments = {}, failQuery = false, ignoreQueryFilters = false, joinRequests = {} } = {}) {
    const inboxDocs = inbox.map(item => ({ path: item.path, data: cloneDeep(item.data) }));
    // 退修 r2：集中文件 teams/{文件代號}/joinRequests/{uid}（key 為完整路徑），供對帳交易讀寫。
    const joinRequestsMap = new Map(Object.entries(joinRequests).map(([k, v]) => [k, cloneDeep(v)]));
    const teamsMap = new Map(Object.entries(teams).map(([k, v]) => [k, cloneDeep(v)]));
    const tournamentsMap = new Map(Object.entries(tournaments).map(([k, v]) => [k, cloneDeep(v)]));
    const db = { commits: [] };
    let pendingPatches = [];

    const wrap = (docs) => ({
      empty: docs.length === 0,
      size: docs.length,
      docs,
      forEach(cb) { docs.forEach(cb); },
    });

    const makeTeamSnap = (id, data, exists = true) => ({
      exists,
      id,
      data: () => (exists ? cloneDeep(data) : undefined),
      ref: { path: `teams/${id}`, id },
    });
    const makeTournamentSnap = (id, data, exists = true) => ({
      exists,
      id,
      data: () => (exists ? cloneDeep(data) : undefined),
      ref: { path: `tournaments/${id}`, id },
    });
    const makeInboxSnap = (item) => ({
      ref: { path: item.path },
      data: () => cloneDeep(item.data),
    });

    const lookupByField = (map, makeSnap) => {
      const state = { field: null, value: null };
      const api = {
        where(field, op, value) {
          if (op !== '==') throw new Error(`unsupported operator: ${op}`);
          state.field = field; state.value = value; return api;
        },
        limit() { return api; },
        async get() {
          // 照正式 Firestore 語意：只比對欄位實際值、型別嚴格相等，不以文件 key 補（Codex 第二審 Finding 2）
          for (const [key, data] of map.entries()) {
            const candidate = data ? data[state.field] : undefined;
            if (candidate === state.value) {
              return wrap([makeSnap(key, data)]);
            }
          }
          return wrap([]);
        },
      };
      return api;
    };

    db.collection = (name) => ({
      doc(id) {
        if (typeof id !== 'string' || id.includes('/')) {
          throw new Error(`Invalid document path: ${name}/${id}`);
        }
        if (name === 'teams') {
          const data = teamsMap.get(id);
          return {
            id,
            async get() { return makeTeamSnap(id, data, !!data); },
            collection: sub => ({ doc: docId => ({ id: docId, path: `teams/${id}/${sub}/${docId}` }) }),
          };
        }
        const data = tournamentsMap.get(id);
        return { id, async get() { return makeTournamentSnap(id, data, !!data); } };
      },
      where(field, op, value) {
        return name === 'teams'
          ? lookupByField(teamsMap, makeTeamSnap).where(field, op, value)
          : lookupByField(tournamentsMap, makeTournamentSnap).where(field, op, value);
      },
    });

    db.collectionGroup = (collectionId) => {
      if (collectionId !== 'inbox') throw new Error(`unexpected collectionGroup: ${collectionId}`);
      const filters = [];
      const api = {
        where(field, op, value) { filters.push({ field, op, value }); return api; },
        async get() {
          if (failQuery) throw new Error('query-failed');
          // ignoreQueryFilters：模擬查詢回傳缺 meta 的異常文件，驗證 helper 的防禦分支
          const matched = ignoreQueryFilters ? inboxDocs : inboxDocs.filter(item => filters.every(f => (
            f.op === '==' && readField(item.data, f.field) === f.value
          )));
          return wrap(matched.map(makeInboxSnap));
        },
      };
      return api;
    };

    db.batch = () => {
      pendingPatches = [];
      return {
        update(ref, patch) { pendingPatches.push({ ref, patch: cloneDeep(patch) }); },
        async commit() {
          db.commits.push(pendingPatches.length);
          pendingPatches.forEach(({ ref, patch }) => {
            const item = inboxDocs.find(i => i.path === ref.path);
            if (item) Object.assign(item.data, patch);
          });
          pendingPatches = [];
        },
      };
    };

    db.runTransaction = async (callback) => {
      const writes = [];
      const tx = {
        async get(ref) {
          const data = joinRequestsMap.get(ref.path);
          return { exists: !!data, data: () => cloneDeep(data) };
        },
        set(ref, data) { writes.push(() => joinRequestsMap.set(ref.path, cloneDeep(data))); },
        delete(ref) { writes.push(() => joinRequestsMap.delete(ref.path)); },
      };
      const result = await callback(tx);
      writes.forEach(apply => apply());
      return result;
    };

    db._inboxDocs = inboxDocs;
    db._teamsMap = teamsMap;
    db._joinRequests = joinRequestsMap;
    return db;
  }

  class SyncTimestamp {
    constructor(ms) { this.ms = ms; }
    static fromMillis(ms) { return new SyncTimestamp(ms); }
    toMillis() { return this.ms; }
  }
  const SYNC_NOW = 1800000000000;

  function loadSyncGroupActionStatus(db, access, consoleImpl = console, deliveryOverride = null) {
    const normalizeRoleSource = readSourceBetween('function normalizeRole(', 'function normalizeBuiltInRole');
    const teamDocSources = readSourceBetween('async function getTeamDocByTeamId(', 'function isRoleAdminOrAbove');
    const roleAdminSources = readSourceBetween('function isRoleAdminOrAbove', 'function getEduCourseRosterAgentUids');
    const delegateSources = readSourceBetween('function getTournamentDelegateUidSet', 'function buildRegisteredTeamIdsFromEntries');
    const helperSources = readSourceBetween(
      'async function assertCallerCanReviewGroupActionDocs',
      'async function _notifyTranslateQuotaWarning'
    );
    const getCallerAccessContext = jest.fn(async () => access);
    const sandbox = {
      db,
      HttpsError: TestHttpsError,
      onCall: (options, handler) => ({ options, handler }),
      getCallerAccessContext,
      resolveTeamSnapshot,
      exports: {},
      console: consoleImpl,
      // 退修 r2：副本更新後的集中文件對帳用真實模組；team 以文件代號或公開代號解析（同 resolveTeamSnapshot 語意）。
      DELIVER_INBOX_SAFE_ID_RE: /^[A-Za-z0-9_-]{1,120}$/,
      teamJoinRequestDelivery: deliveryOverride || createTeamJoinRequestDelivery({
        db,
        HttpsError: TestHttpsError,
        Timestamp: SyncTimestamp,
        getTeamDocByTeamIdInTransaction: async (_tx, teamId) => {
          if (!db._teamsMap) return null;
          if (db._teamsMap.has(teamId)) return { docId: teamId, data: cloneDeep(db._teamsMap.get(teamId)) };
          const hit = [...db._teamsMap.entries()].find(([, data]) => data && data.id === teamId);
          return hit ? { docId: hit[0], data: cloneDeep(hit[1]) } : null;
        },
        isTeamStaffForData: () => true,
        now: () => SYNC_NOW,
      }),
    };
    vm.runInNewContext(`
      ${normalizeRoleSource}
      ${teamDocSources}
      ${roleAdminSources}
      ${delegateSources}
      ${helperSources}
    `, sandbox, { filename: 'sync-group-action-status.vm.js' });
    return {
      callable: sandbox.exports.syncGroupActionStatus,
      getCallerAccessContext,
    };
  }

  function makeConsole() {
    const warns = [];
    return {
      warns,
      log() {},
      info() {},
      warn(...args) { warns.push(args); },
      error() {},
    };
  }

  const teamJoinDoc = (teamId, groupId, extraMeta = {}) => ({
    actionType: 'team_join_request',
    actionStatus: 'pending',
    meta: { teamId, groupId, ...extraMeta },
  });

  test('allow: club captain with team.review_join updates all pending docs in the group', async () => {
    const db = createSyncGroupMemoryDb({
      inbox: [
        { path: 'users/uid-staff-a/inbox/m1', data: teamJoinDoc('t1', 'tjr_g1') },
        { path: 'users/uid-staff-b/inbox/m2', data: teamJoinDoc('t1', 'tjr_g1') },
        { path: 'users/uid-staff-c/inbox/m3', data: teamJoinDoc('t1', 'tjr_other') },
      ],
      teams: { t1: { id: 't1', captainUid: 'uid-captain' } },
    });
    const { callable } = loadSyncGroupActionStatus(db, makeAccess('captain', ['team.review_join']));

    expect(callable.options).toEqual({ region: 'asia-east1', timeoutSeconds: 30 });
    const result = await callable.handler({
      auth: { uid: 'uid-captain' },
      data: { groupId: 'tjr_g1', newStatus: 'approved', reviewerName: 'Capt' },
    });

    expect(result).toEqual({ success: true, updated: 2 });
    const m1 = db._inboxDocs.find(i => i.path === 'users/uid-staff-a/inbox/m1');
    const m2 = db._inboxDocs.find(i => i.path === 'users/uid-staff-b/inbox/m2');
    const m3 = db._inboxDocs.find(i => i.path === 'users/uid-staff-c/inbox/m3');
    expect(m1.data.actionStatus).toBe('approved');
    expect(m1.data.reviewerName).toBe('Capt');
    expect(m2.data.actionStatus).toBe('approved');
    expect(m2.data.reviewerName).toBe('Capt');
    expect(m3.data.actionStatus).toBe('pending');
  });

  test('allow: coachUids via team.manage.entry', async () => {
    const db = createSyncGroupMemoryDb({
      inbox: [{ path: 'users/uid-staff/inbox/m1', data: teamJoinDoc('t1', 'tjr_g1') }],
      teams: { t1: { id: 't1', captainUid: 'uid-other', coachUids: ['uid-coach'] } },
    });
    const { callable } = loadSyncGroupActionStatus(db, makeAccess('coach', ['team.manage.entry']));
    const result = await callable.handler({
      auth: { uid: 'uid-coach' },
      data: { groupId: 'tjr_g1', newStatus: 'approved', reviewerName: 'Coach' },
    });
    expect(result).toEqual({ success: true, updated: 1 });
    expect(db._inboxDocs[0].data.actionStatus).toBe('approved');
  });

  test('allow: legacy leaderUid via team.manage.entry', async () => {
    const db = createSyncGroupMemoryDb({
      inbox: [{ path: 'users/uid-staff/inbox/m1', data: teamJoinDoc('t1', 'tjr_g1') }],
      teams: { t1: { id: 't1', captainUid: 'uid-other', leaderUid: 'uid-leader' } },
    });
    const { callable } = loadSyncGroupActionStatus(db, makeAccess('captain', ['team.manage.entry']));
    const result = await callable.handler({
      auth: { uid: 'uid-leader' },
      data: { groupId: 'tjr_g1', newStatus: 'approved', reviewerName: 'Leader' },
    });
    expect(result).toEqual({ success: true, updated: 1 });
    expect(db._inboxDocs[0].data.actionStatus).toBe('approved');
  });

  test('allow: admin role non-staff via team.manage.entry', async () => {
    const db = createSyncGroupMemoryDb({
      inbox: [{ path: 'users/uid-staff/inbox/m1', data: teamJoinDoc('t1', 'tjr_g1') }],
      teams: { t1: { id: 't1', captainUid: 'uid-other' } },
    });
    const { callable } = loadSyncGroupActionStatus(db, makeAccess('admin', ['team.manage.entry']));
    const result = await callable.handler({
      auth: { uid: 'uid-admin' },
      data: { groupId: 'tjr_g1', newStatus: 'approved', reviewerName: 'Admin' },
    });
    expect(result).toEqual({ success: true, updated: 1 });
    expect(db._inboxDocs[0].data.actionStatus).toBe('approved');
  });

  test.each([
    {
      name: 'creatorUid',
      tournament: { id: 'ti1', creatorUid: 'uid-creator' },
      teams: {},
      uid: 'uid-creator',
      role: 'user',
    },
    {
      name: 'delegates[].uid',
      tournament: { id: 'ti1', delegates: [{ uid: 'uid-delegate' }] },
      teams: {},
      uid: 'uid-delegate',
      role: 'user',
    },
    {
      name: 'host team captain',
      tournament: { id: 'ti1', hostTeamId: 'host1' },
      teams: { host1: { id: 'host1', captainUid: 'uid-host' } },
      uid: 'uid-host',
      role: 'user',
    },
    {
      name: 'admin role',
      tournament: { id: 'ti1', creatorUid: 'uid-other' },
      teams: {},
      uid: 'uid-admin',
      role: 'admin',
    },
  ])('allow: tournament $name', async ({ tournament, teams, uid, role }) => {
    const db = createSyncGroupMemoryDb({
      inbox: [{
        path: 'users/uid-target/inbox/m1',
        data: {
          actionType: 'tournament_register_request',
          actionStatus: 'pending',
          meta: { tournamentId: tournament.id, groupId: 'trg_g1' },
        },
      }],
      tournaments: { [tournament.id]: tournament },
      teams,
    });
    const { callable } = loadSyncGroupActionStatus(db, makeAccess(role, []));
    const result = await callable.handler({
      auth: { uid },
      data: { groupId: 'trg_g1', newStatus: 'approved', reviewerName: 'R' },
    });
    expect(result).toEqual({ success: true, updated: 1 });
    expect(db._inboxDocs[0].data.actionStatus).toBe('approved');
  });

  test('allow: legacy tournament via where(id) when doc id differs', async () => {
    const db = createSyncGroupMemoryDb({
      inbox: [{
        path: 'users/uid-target/inbox/m1',
        data: {
          actionType: 'tournament_register_request',
          actionStatus: 'pending',
          meta: { tournamentId: 'legacy-id', groupId: 'trg_g1' },
        },
      }],
      tournaments: { 'doc-id-abc': { id: 'legacy-id', creatorUid: 'uid-creator' } },
    });
    const { callable } = loadSyncGroupActionStatus(db, makeAccess('user', []));
    const result = await callable.handler({
      auth: { uid: 'uid-creator' },
      data: { groupId: 'trg_g1', newStatus: 'approved', reviewerName: 'R' },
    });
    expect(result).toEqual({ success: true, updated: 1 });
    expect(db._inboxDocs[0].data.actionStatus).toBe('approved');
  });

  test('allow: empty result returns success without calling access context', async () => {
    const db = createSyncGroupMemoryDb({ inbox: [] });
    const { callable, getCallerAccessContext } = loadSyncGroupActionStatus(db, makeAccess('user', []));
    const result = await callable.handler({
      auth: { uid: 'uid-anyone' },
      data: { groupId: 'tjr_none', newStatus: 'approved', reviewerName: 'X' },
    });
    expect(result).toEqual({ success: true, updated: 0 });
    expect(getCallerAccessContext).not.toHaveBeenCalled();
  });

  test('deny: unauthenticated', async () => {
    const db = createSyncGroupMemoryDb({
      inbox: [{ path: 'users/uid-staff/inbox/m1', data: teamJoinDoc('t1', 'tjr_g1') }],
      teams: { t1: { id: 't1', captainUid: 'uid-captain' } },
    });
    const { callable } = loadSyncGroupActionStatus(db, makeAccess('user', []));
    await expect(callable.handler({
      auth: null,
      data: { groupId: 'tjr_g1', newStatus: 'approved', reviewerName: 'X' },
    })).rejects.toMatchObject({ code: 'unauthenticated' });
    expect(db.commits.length).toBe(0);
  });

  test('deny: outsider with permission but not staff', async () => {
    const db = createSyncGroupMemoryDb({
      inbox: [{ path: 'users/uid-staff/inbox/m1', data: teamJoinDoc('t1', 'tjr_g1') }],
      teams: { t1: { id: 't1', captainUid: 'uid-captain' } },
    });
    const { callable } = loadSyncGroupActionStatus(db, makeAccess('user', ['team.review_join']));
    await expect(callable.handler({
      auth: { uid: 'uid-outsider' },
      data: { groupId: 'tjr_g1', newStatus: 'approved', reviewerName: 'X' },
    })).rejects.toMatchObject({ code: 'permission-denied' });
    expect(db.commits.length).toBe(0);
    expect(db._inboxDocs[0].data.actionStatus).toBe('pending');
  });

  test('deny: other club captain with team.manage.entry', async () => {
    const db = createSyncGroupMemoryDb({
      inbox: [{ path: 'users/uid-staff/inbox/m1', data: teamJoinDoc('t1', 'tjr_g1') }],
      teams: { t1: { id: 't1', captainUid: 'uid-captain' } },
    });
    const { callable } = loadSyncGroupActionStatus(db, makeAccess('captain', ['team.manage.entry']));
    await expect(callable.handler({
      auth: { uid: 'uid-outsider' },
      data: { groupId: 'tjr_g1', newStatus: 'approved', reviewerName: 'X' },
    })).rejects.toMatchObject({ code: 'permission-denied' });
    expect(db.commits.length).toBe(0);
    expect(db._inboxDocs[0].data.actionStatus).toBe('pending');
  });

  // club-unify §10.4 新語意（取代「幹部也要 team.review_join／team.manage.entry」）：本隊幹部免權限碼、不讀權限。
  test.each([
    ['captainUid', { captainUid: 'uid-staffer' }],
    ['creatorUid', { captainUid: 'uid-other', creatorUid: 'uid-staffer' }],
    ['leaderUids', { captainUid: 'uid-other', leaderUids: ['uid-staffer'] }],
    ['coachUids', { captainUid: 'uid-other', coachUids: ['uid-staffer'] }],
  ])('[§10.4 新語意] allow: staff %s without any permission code, access not read', async (_field, team) => {
    const db = createSyncGroupMemoryDb({
      inbox: [{ path: 'users/uid-staff/inbox/m1', data: teamJoinDoc('t1', 'tjr_g1') }],
      teams: { t1: { id: 't1', ...team } },
    });
    const { callable, getCallerAccessContext } = loadSyncGroupActionStatus(db, makeAccess('user', []));
    await expect(callable.handler({
      auth: { uid: 'uid-staffer' },
      data: { groupId: 'tjr_g1', newStatus: 'approved', reviewerName: 'X' },
    })).resolves.toEqual({ success: true, updated: 1 });
    expect(getCallerAccessContext).not.toHaveBeenCalled();
  });

  test('[§10.4 新語意] allow: non-staff with team.manage_all', async () => {
    const db = createSyncGroupMemoryDb({
      inbox: [{ path: 'users/uid-staff/inbox/m1', data: teamJoinDoc('t1', 'tjr_g1') }],
      teams: { t1: { id: 't1', captainUid: 'uid-captain' } },
    });
    const { callable } = loadSyncGroupActionStatus(db, makeAccess('user', ['team.manage_all']));
    await expect(callable.handler({
      auth: { uid: 'uid-outsider' },
      data: { groupId: 'tjr_g1', newStatus: 'rejected', reviewerName: 'X' },
    })).resolves.toEqual({ success: true, updated: 1 });
  });

  test.each([['team.review_join'], ['team.manage.entry']])('[§10.4 新語意] deny: non-staff with only %s', async permission => {
    const db = createSyncGroupMemoryDb({
      inbox: [{ path: 'users/uid-staff/inbox/m1', data: teamJoinDoc('t1', 'tjr_g1') }],
      teams: { t1: { id: 't1', captainUid: 'uid-captain' } },
    });
    const { callable } = loadSyncGroupActionStatus(db, makeAccess('coach', [permission]));
    await expect(callable.handler({
      auth: { uid: 'uid-outsider' },
      data: { groupId: 'tjr_g1', newStatus: 'approved', reviewerName: 'X' },
    })).rejects.toMatchObject({ code: 'permission-denied' });
    expect(db.commits.length).toBe(0);
  });

  test('[§10.4 新語意] deny: user-created team non-staff owner field mismatch has no owner exception', async () => {
    const db = createSyncGroupMemoryDb({
      inbox: [{ path: 'users/uid-staff/inbox/m1', data: teamJoinDoc('t1', 'tjr_g1') }],
      teams: { t1: { id: 't1', createdVia: 'user_capability', captainUid: 'uid-captain' } },
    });
    const { callable } = loadSyncGroupActionStatus(db, makeAccess('user', []));
    await expect(callable.handler({
      auth: { uid: 'uid-outsider' },
      data: { groupId: 'tjr_g1', newStatus: 'approved', reviewerName: 'X' },
    })).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test.each([
    { name: 'missing meta.teamId', data: { actionType: 'team_join_request', actionStatus: 'pending', meta: { groupId: 'tjr_g1' } } },
    { name: 'missing meta entirely', data: { actionType: 'team_join_request', actionStatus: 'pending' }, ignoreQueryFilters: true },
    { name: 'meta.teamId contains /', data: { actionType: 'team_join_request', actionStatus: 'pending', meta: { teamId: '../evil', groupId: 'tjr_g1' } } },
  ])('deny: $name (permission-denied, not internal)', async ({ data, ignoreQueryFilters = false }) => {
    const db = createSyncGroupMemoryDb({
      inbox: [{ path: 'users/uid-staff/inbox/m1', data }],
      teams: {},
      ignoreQueryFilters,
    });
    const { callable } = loadSyncGroupActionStatus(db, makeAccess('captain', ['team.review_join']));
    await expect(callable.handler({
      auth: { uid: 'uid-captain' },
      data: { groupId: 'tjr_g1', newStatus: 'approved', reviewerName: 'X' },
    })).rejects.toMatchObject({ code: 'permission-denied' });
    expect(db.commits.length).toBe(0);
    expect(db._inboxDocs[0].data.actionStatus).toBe('pending');
  });

  test('deny: unknown actionType (edu_reminder)', async () => {
    const db = createSyncGroupMemoryDb({
      inbox: [{
        path: 'users/uid-target/inbox/m1',
        data: { actionType: 'edu_reminder', actionStatus: 'pending', meta: { groupId: 'tjr_g1' } },
      }],
    });
    const { callable } = loadSyncGroupActionStatus(db, makeAccess('admin', []));
    await expect(callable.handler({
      auth: { uid: 'uid-admin' },
      data: { groupId: 'tjr_g1', newStatus: 'approved', reviewerName: 'X' },
    })).rejects.toMatchObject({ code: 'permission-denied' });
    expect(db.commits.length).toBe(0);
    expect(db._inboxDocs[0].data.actionStatus).toBe('pending');
  });

  test('deny: mixed clubs in same groupId rejects whole batch', async () => {
    const db = createSyncGroupMemoryDb({
      inbox: [
        { path: 'users/uid-a/inbox/m1', data: teamJoinDoc('t1', 'tjr_g1') },
        { path: 'users/uid-b/inbox/m2', data: teamJoinDoc('t2', 'tjr_g1') },
      ],
      teams: {
        t1: { id: 't1', captainUid: 'uid-captain' },
        t2: { id: 't2', captainUid: 'uid-other' },
      },
    });
    const { callable } = loadSyncGroupActionStatus(db, makeAccess('captain', ['team.review_join']));
    await expect(callable.handler({
      auth: { uid: 'uid-captain' },
      data: { groupId: 'tjr_g1', newStatus: 'approved', reviewerName: 'X' },
    })).rejects.toMatchObject({ code: 'permission-denied' });
    expect(db.commits.length).toBe(0);
    db._inboxDocs.forEach(i => expect(i.data.actionStatus).toBe('pending'));
  });

  test('deny: tournament not found', async () => {
    const db = createSyncGroupMemoryDb({
      inbox: [{
        path: 'users/uid-target/inbox/m1',
        data: {
          actionType: 'tournament_register_request',
          actionStatus: 'pending',
          meta: { tournamentId: 'ti-missing', groupId: 'trg_g1' },
        },
      }],
      tournaments: {},
    });
    const { callable } = loadSyncGroupActionStatus(db, makeAccess('user', []));
    await expect(callable.handler({
      auth: { uid: 'uid-anyone' },
      data: { groupId: 'trg_g1', newStatus: 'approved', reviewerName: 'X' },
    })).rejects.toMatchObject({ code: 'permission-denied' });
    expect(db.commits.length).toBe(0);
    expect(db._inboxDocs[0].data.actionStatus).toBe('pending');
  });

  test('deny: caller is not a tournament manager', async () => {
    const db = createSyncGroupMemoryDb({
      inbox: [{
        path: 'users/uid-target/inbox/m1',
        data: {
          actionType: 'tournament_register_request',
          actionStatus: 'pending',
          meta: { tournamentId: 'ti1', groupId: 'trg_g1' },
        },
      }],
      tournaments: { ti1: { id: 'ti1', creatorUid: 'uid-other', hostTeamId: '' } },
    });
    const { callable } = loadSyncGroupActionStatus(db, makeAccess('user', []));
    await expect(callable.handler({
      auth: { uid: 'uid-outsider' },
      data: { groupId: 'trg_g1', newStatus: 'approved', reviewerName: 'X' },
    })).rejects.toMatchObject({ code: 'permission-denied' });
    expect(db.commits.length).toBe(0);
    expect(db._inboxDocs[0].data.actionStatus).toBe('pending');
  });

  test('allow: tournament_friendly_application with meta.groupId uses tournament manager check', async () => {
    const db = createSyncGroupMemoryDb({
      inbox: [{
        path: 'users/uid-target/inbox/m1',
        data: {
          actionType: 'tournament_friendly_application',
          actionStatus: 'pending',
          meta: { tournamentId: 'ti1', groupId: 'trg_g1' },
        },
      }],
      tournaments: { ti1: { id: 'ti1', creatorUid: 'uid-creator' } },
    });
    const { callable } = loadSyncGroupActionStatus(db, makeAccess('user', []));
    const result = await callable.handler({
      auth: { uid: 'uid-creator' },
      data: { groupId: 'trg_g1', newStatus: 'rejected', reviewerName: 'R' },
    });
    expect(result).toEqual({ success: true, updated: 1 });
    expect(db._inboxDocs[0].data.actionStatus).toBe('rejected');
  });

  // club-unify §10.4 新語意（取代「admin 沒有 team.review_join／team.manage.entry 要拒（A parity）」）：admin／super_admin 一律可審。
  test.each([['admin'], ['super_admin']])('[§10.4 新語意] allow: %s role non-staff without permission codes', async role => {
    const db = createSyncGroupMemoryDb({
      inbox: [{ path: 'users/uid-staff/inbox/m1', data: teamJoinDoc('t1', 'tjr_g1') }],
      teams: { t1: { id: 't1', captainUid: 'uid-other' } },
    });
    const { callable } = loadSyncGroupActionStatus(db, makeAccess(role, []));
    await expect(callable.handler({
      auth: { uid: 'uid-admin' },
      data: { groupId: 'tjr_g1', newStatus: 'approved', reviewerName: 'Admin' },
    })).resolves.toEqual({ success: true, updated: 1 });
    expect(db._inboxDocs[0].data.actionStatus).toBe('approved');
  });

  test('deny: where(id) fallback does not match numeric id against string tournamentId', async () => {
    const db = createSyncGroupMemoryDb({
      inbox: [{
        path: 'users/uid-target/inbox/m1',
        data: {
          actionType: 'tournament_register_request',
          actionStatus: 'pending',
          meta: { tournamentId: '123', groupId: 'trg_g1' },
        },
      }],
      tournaments: { 'doc-x': { id: 123, creatorUid: 'uid-creator' } },
    });
    const { callable } = loadSyncGroupActionStatus(db, makeAccess('user', []));
    await expect(callable.handler({
      auth: { uid: 'uid-creator' },
      data: { groupId: 'trg_g1', newStatus: 'approved', reviewerName: 'R' },
    })).rejects.toMatchObject({ code: 'permission-denied' });
    expect(db.commits.length).toBe(0);
  });

  test('deny: log masks non-standard groupId and unknown actionType', async () => {
    const consoleImpl = makeConsole();
    const db = createSyncGroupMemoryDb({
      inbox: [{
        path: 'users/uid-staff/inbox/m1',
        data: { actionType: 'weird_type', actionStatus: 'pending', meta: { groupId: 'g/uid-captain' } },
      }],
    });
    const { callable } = loadSyncGroupActionStatus(db, makeAccess('captain', ['team.review_join']), consoleImpl);
    await expect(callable.handler({
      auth: { uid: 'uid-captain' },
      data: { groupId: 'g/uid-captain', newStatus: 'approved', reviewerName: 'X' },
    })).rejects.toMatchObject({ code: 'permission-denied' });
    const serialized = JSON.stringify(consoleImpl.warns);
    expect(serialized).not.toContain('uid-captain');
    expect(serialized).not.toContain('weird_type');
    expect(serialized).toContain('(non-standard)');
    expect(serialized).toContain('(other)');
    expect(db.commits.length).toBe(0);
  });

  // §10.4 新語意：幹部一律放行，改用非幹部、無權限的呼叫者觸發拒絕（取代「無權限碼的主席」）。
  test('deny: console.warn does not include caller uid', async () => {
    const consoleImpl = makeConsole();
    const db = createSyncGroupMemoryDb({
      inbox: [{ path: 'users/uid-staff/inbox/m1', data: teamJoinDoc('t1', 'tjr_g1') }],
      teams: { t1: { id: 't1', captainUid: 'uid-captain' } },
    });
    const { callable } = loadSyncGroupActionStatus(
      db,
      makeAccess('captain', []),
      consoleImpl
    );
    await expect(callable.handler({
      auth: { uid: 'uid-outsider' },
      data: { groupId: 'tjr_g1', newStatus: 'approved', reviewerName: 'X' },
    })).rejects.toMatchObject({ code: 'permission-denied' });
    expect(consoleImpl.warns.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(consoleImpl.warns);
    expect(serialized).not.toContain('uid-outsider');
    expect(serialized).toContain('permission denied');
  });

  test('invalid newStatus returns invalid-argument before access check', async () => {
    const db = createSyncGroupMemoryDb({
      inbox: [{ path: 'users/uid-staff/inbox/m1', data: teamJoinDoc('t1', 'tjr_g1') }],
      teams: { t1: { id: 't1', captainUid: 'uid-captain' } },
    });
    const { callable, getCallerAccessContext } = loadSyncGroupActionStatus(db, makeAccess('captain', ['team.review_join']));
    await expect(callable.handler({
      auth: { uid: 'uid-captain' },
      data: { groupId: 'tjr_g1', newStatus: 'bogus', reviewerName: 'X' },
    })).rejects.toMatchObject({ code: 'invalid-argument' });
    expect(getCallerAccessContext).not.toHaveBeenCalled();
  });

  test('query failure returns internal', async () => {
    const db = createSyncGroupMemoryDb({
      inbox: [{ path: 'users/uid-staff/inbox/m1', data: teamJoinDoc('t1', 'tjr_g1') }],
      teams: { t1: { id: 't1', captainUid: 'uid-captain' } },
      failQuery: true,
    });
    const { callable } = loadSyncGroupActionStatus(db, makeAccess('captain', ['team.review_join']));
    await expect(callable.handler({
      auth: { uid: 'uid-captain' },
      data: { groupId: 'tjr_g1', newStatus: 'approved', reviewerName: 'X' },
    })).rejects.toMatchObject({ code: 'internal' });
    expect(db.commits.length).toBe(0);
  });
  // 退修 r2：舊前端（官方俱樂部直寫＋本函式）把副本改成 approved／rejected 後，同步對帳集中文件；ignored 不動。
  describe('[退修 r2] central join request reconcile', () => {
    const G = 'tjr_1800000000000_abc1';
    const JR_PATH = 'teams/t1/joinRequests/uid-app';
    const copy = (patch = {}) => ({
      ...teamJoinDoc('t1', G, { applicantUid: 'uid-app' }), fromUid: 'uid-app', ...patch,
    });
    const pendingJr = (patch = {}) => ({
      applicantUid: 'uid-app', groupId: G, previousGroupIds: [], deliveredTo: ['uid-captain', 'uid-coach'],
      status: 'pending', requestedAt: SyncTimestamp.fromMillis(SYNC_NOW - 3600000),
      reviewedAt: null, reviewerName: null, expiresAt: null, ...patch,
    });
    const setup = (jr = pendingJr(), inboxPatch = {}) => createSyncGroupMemoryDb({
      inbox: [
        { path: 'users/uid-captain/inbox/m1', data: copy(inboxPatch) },
        { path: 'users/uid-coach/inbox/m2', data: copy(inboxPatch) },
      ],
      teams: { t1: { id: 't1', captainUid: 'uid-captain', coachUids: ['uid-coach'] } },
      joinRequests: jr ? { [JR_PATH]: jr } : {},
    });
    const run = (db, newStatus, deliveryOverride, consoleImpl) => loadSyncGroupActionStatus(
      db, makeAccess('user', []), consoleImpl, deliveryOverride,
    ).callable.handler({ auth: { uid: 'uid-captain' }, data: { groupId: G, newStatus, reviewerName: 'Capt' } });

    test('approved: copies updated and pending central doc deleted', async () => {
      const db = setup();
      await expect(run(db, 'approved')).resolves.toEqual({ success: true, updated: 2 });
      expect(db._inboxDocs.every(i => i.data.actionStatus === 'approved')).toBe(true);
      expect(db._joinRequests.has(JR_PATH)).toBe(false);
    });

    test('rejected: central doc becomes rejected with reviewedAt now, reviewerName and 30-day expiry', async () => {
      const db = setup();
      await expect(run(db, 'rejected')).resolves.toEqual({ success: true, updated: 2 });
      expect(db._joinRequests.get(JR_PATH)).toEqual({
        ...pendingJr(), status: 'rejected', reviewedAt: SyncTimestamp.fromMillis(SYNC_NOW), reviewerName: 'Capt',
        expiresAt: SyncTimestamp.fromMillis(SYNC_NOW + 30 * 24 * 3600000),
      });
    });

    test('ignored: copies updated, central doc untouched', async () => {
      const db = setup();
      await expect(run(db, 'ignored')).resolves.toEqual({ success: true, updated: 2 });
      expect(db._inboxDocs.every(i => i.data.actionStatus === 'ignored')).toBe(true);
      expect(db._joinRequests.get(JR_PATH)).toEqual(pendingJr());
    });

    test('rounds not containing this groupId: central doc untouched', async () => {
      const other = pendingJr({ groupId: 'tjr_1800000099999_new1' });
      const db = setup(other);
      await run(db, 'rejected');
      expect(db._joinRequests.get(JR_PATH)).toEqual(other);
    });

    // 退修 r3：舊一輪被拒不動集中文件（仍是新一輪 pending）；舊一輪被同意則刪除。
    test('[退修 r3] previous round rejected: central doc untouched, newer round stays pending', async () => {
      const newer = pendingJr({ groupId: 'tjr_1800000099999_new1', previousGroupIds: [G] });
      const db = setup(newer);
      await expect(run(db, 'rejected')).resolves.toEqual({ success: true, updated: 2 });
      expect(db._joinRequests.get(JR_PATH)).toEqual(newer);
    });

    test('[退修 r3] previous round approved: central doc deleted', async () => {
      const db = setup(pendingJr({ groupId: 'tjr_1800000099999_new1', previousGroupIds: [G] }));
      await run(db, 'approved');
      expect(db._joinRequests.has(JR_PATH)).toBe(false);
    });

    test('[退修 r3] reviewerName from the request is trimmed and capped at 80 chars in the central doc', async () => {
      const db = setup();
      await loadSyncGroupActionStatus(db, makeAccess('user', [])).callable.handler({
        auth: { uid: 'uid-captain' }, data: { groupId: G, newStatus: 'rejected', reviewerName: `  ${'x'.repeat(120)} ` },
      });
      expect(db._joinRequests.get(JR_PATH).reviewerName).toBe('x'.repeat(80));
    });

    test('copies whose fromUid is not the applicant are not reconciled', async () => {
      const db = setup(pendingJr(), { fromUid: 'uid-forger' });
      await run(db, 'approved');
      expect(db._joinRequests.get(JR_PATH)).toEqual(pendingJr());
    });

    test('one reconcile per applicant even with several copies', async () => {
      const db = setup();
      const reconcileAfterGroupSync = jest.fn(async () => ({ reconciled: true }));
      await run(db, 'approved', { reconcileAfterGroupSync });
      expect(reconcileAfterGroupSync).toHaveBeenCalledTimes(1);
      expect(reconcileAfterGroupSync).toHaveBeenCalledWith({
        teamId: 't1', applicantUid: 'uid-app', groupId: G, newStatus: 'approved', reviewerName: 'Capt',
      });
    });

    test('reconcile failure is logged only; response and copy updates unchanged', async () => {
      const consoleImpl = { ...makeConsole(), errors: [] };
      consoleImpl.error = (...args) => consoleImpl.errors.push(args);
      const db = setup();
      const reconcileAfterGroupSync = jest.fn(async () => { throw Object.assign(new Error('boom uid-app'), { code: 'unavailable' }); });
      await expect(run(db, 'rejected', { reconcileAfterGroupSync }, consoleImpl)).resolves.toEqual({ success: true, updated: 2 });
      expect(db._inboxDocs.every(i => i.data.actionStatus === 'rejected')).toBe(true);
      expect(consoleImpl.errors).toHaveLength(1);
      expect(JSON.stringify(consoleImpl.errors)).not.toContain('uid-app');
    });

    test('authorization unchanged: non-staff without permission is denied before any reconcile', async () => {
      const db = setup();
      const reconcileAfterGroupSync = jest.fn();
      await expect(loadSyncGroupActionStatus(db, makeAccess('user', []), console, { reconcileAfterGroupSync }).callable.handler({
        auth: { uid: 'uid-outsider' }, data: { groupId: G, newStatus: 'approved', reviewerName: 'X' },
      })).rejects.toMatchObject({ code: 'permission-denied' });
      expect(reconcileAfterGroupSync).not.toHaveBeenCalled();
      expect(db._joinRequests.get(JR_PATH)).toEqual(pendingJr());
    });
  });
});

describe('deliverToInbox actionType/meta guard (T-022)', () => {
  const TEAM_JOIN_GROUP = 'tjr_1729650000000_ab3d';
  // club-unify §10：集中文件的 Timestamp 替身。
  class DeliverTimestamp {
    constructor(ms) { this.ms = ms; }
    static fromMillis(ms) { return new DeliverTimestamp(ms); }
    toMillis() { return this.ms; }
  }
  const TOURNAMENT_GROUP = 'trg_1729650000000_9zq1';

  function cloneDeep(value) {
    if (value instanceof DeliverTimestamp) return value;
    if (Array.isArray(value)) return value.map(cloneDeep);
    if (!value || typeof value !== 'object') return value;
    return Object.entries(value).reduce((copy, [key, item]) => {
      copy[key] = cloneDeep(item);
      return copy;
    }, {});
  }

  // where 只比欄位實際值、型別嚴格相等，不以文件 key 補（T-020 Codex 第二審）
  function createDeliverInboxMemoryDb({
    users: userSeed = {},
    teams: teamSeed = {},
    tournaments: tournamentSeed = {},
    inbox: inboxSeed = {},
    // teamGet / applicationGet / commit：該次讀取或提交改為拋出給定錯誤
    faults = {},
  } = {}) {
    const users = new Map();
    const teams = new Map();
    const tournaments = new Map();

    Object.entries(userSeed).forEach(([uid, profile]) => {
      users.set(uid, { profile: cloneDeep(profile), inbox: new Map() });
    });
    Object.entries(inboxSeed).forEach(([uid, docs]) => {
      if (!users.has(uid)) users.set(uid, { profile: null, inbox: new Map() });
      Object.entries(docs).forEach(([msgId, data]) => {
        users.get(uid).inbox.set(msgId, cloneDeep(data));
      });
    });
    Object.entries(teamSeed).forEach(([id, data]) => {
      teams.set(id, cloneDeep(data));
    });
    Object.entries(tournamentSeed).forEach(([id, raw]) => {
      const { applications, ...data } = raw;
      const appMap = new Map();
      Object.entries(applications || {}).forEach(([appId, app]) => {
        appMap.set(appId, cloneDeep(app));
      });
      tournaments.set(id, { data: cloneDeep(data), applications: appMap });
    });

    const db = {
      commits: [],
      appliedWrites: [],
      commitAttempts: 0,
    };

    const wrap = (docs) => ({
      empty: docs.length === 0,
      size: docs.length,
      docs,
      forEach(cb) { docs.forEach(doc => cb(doc)); },
    });

    const fieldEquals = (candidate, op, value) => {
      if (op === '==') return candidate === value;
      if (op === 'array-contains') {
        return Array.isArray(candidate) && candidate.some(item => item === value);
      }
      throw new Error(`unsupported operator: ${op}`);
    };

    const userSnap = (uid, profile) => {
      const exists = profile != null;
      return {
        exists,
        id: uid,
        data() { return exists ? cloneDeep(profile) : undefined; },
      };
    };

    const ensureUser = (uid) => {
      if (!users.has(uid)) users.set(uid, { profile: null, inbox: new Map() });
      return users.get(uid);
    };

    const queryCollection = (entries, readValue, makeSnap) => {
      const state = { active: false, field: null, op: null, value: undefined, limitN: null };
      const api = {
        where(field, op, value) {
          state.active = true;
          state.field = field;
          state.op = op;
          state.value = value;
          return api;
        },
        limit(n) {
          state.limitN = n;
          return api;
        },
        async get() {
          const matched = [];
          for (const [key, entry] of entries) {
            if (state.active && !fieldEquals(readValue(entry), state.op, state.value)) continue;
            matched.push(makeSnap(key, entry));
            if (state.limitN != null && matched.length >= state.limitN) break;
          }
          return wrap(matched);
        },
      };
      return api;
    };

    db.collection = (name) => {
      if (name === 'users') {
        return {
          doc(uid) {
            if (typeof uid !== 'string' || uid.includes('/')) {
              throw new Error(`Invalid document path: users/${uid}`);
            }
            return {
              id: uid,
              async get() {
                const entry = users.get(uid);
                return userSnap(uid, entry ? entry.profile : null);
              },
              collection(sub) {
                if (sub !== 'inbox') throw new Error(`unexpected subcollection: users/${sub}`);
                return {
                  doc(msgId) {
                    if (typeof msgId !== 'string' || msgId.includes('/')) {
                      throw new Error(`Invalid document path: users/${uid}/inbox/${msgId}`);
                    }
                    return { path: `users/${uid}/inbox/${msgId}`, uid, msgId, id: msgId };
                  },
                };
              },
            };
          },
          where(field, op, value) {
            const existing = [...users.entries()].filter(([, entry]) => entry.profile != null);
            return queryCollection(
              existing,
              (entry) => entry.profile[field],
              (uid, entry) => userSnap(uid, entry.profile)
            ).where(field, op, value);
          },
          async get() {
            const docs = [];
            for (const [uid, entry] of users.entries()) {
              if (entry.profile == null) continue;
              docs.push(userSnap(uid, entry.profile));
            }
            return wrap(docs);
          },
        };
      }

      if (name === 'teams') {
        return {
          doc(id) {
            if (typeof id !== 'string' || id.includes('/')) {
              throw new Error(`Invalid document path: teams/${id}`);
            }
            return {
              id,
              path: `teams/${id}`,
              async get() {
                if (faults.teamGet) throw faults.teamGet;
                const data = teams.get(id);
                const exists = data !== undefined;
                return {
                  exists,
                  id,
                  data() { return exists ? cloneDeep(data) : undefined; },
                  ref: { path: `teams/${id}`, id },
                };
              },
              // club-unify §10：集中文件 teams/{文件代號}/joinRequests/{applicantUid}（只在交易內讀寫）。
              collection(sub) {
                if (sub !== 'joinRequests') throw new Error(`unexpected subcollection: teams/${sub}`);
                return { doc: (uid) => ({ id: uid, path: `teams/${id}/joinRequests/${uid}`, joinRequest: true }) };
              },
            };
          },
          where(field, op, value) {
            return queryCollection(
              [...teams.entries()].map(([key, data]) => [key, data]),
              (data) => data[field],
              (key, data) => ({
                exists: true,
                id: key,
                data() { return cloneDeep(data); },
                ref: { path: `teams/${key}`, id: key },
              })
            ).where(field, op, value);
          },
        };
      }

      if (name === 'tournaments') {
        return {
          doc(id) {
            if (typeof id !== 'string' || id.includes('/')) {
              throw new Error(`Invalid document path: tournaments/${id}`);
            }
            return {
              id,
              async get() {
                const entry = tournaments.get(id);
                return {
                  exists: !!entry,
                  id,
                  data() { return entry ? cloneDeep(entry.data) : undefined; },
                  ref: { path: `tournaments/${id}`, id },
                };
              },
              collection(sub) {
                if (sub !== 'applications') {
                  throw new Error(`unexpected subcollection: tournaments/${sub}`);
                }
                return {
                  doc(appId) {
                    return {
                      id: appId,
                      async get() {
                        if (faults.applicationGet) throw faults.applicationGet;
                        const entry = tournaments.get(id);
                        const app = entry ? entry.applications.get(appId) : undefined;
                        return {
                          exists: app !== undefined,
                          id: appId,
                          data() { return app !== undefined ? cloneDeep(app) : undefined; },
                        };
                      },
                    };
                  },
                };
              },
            };
          },
          where(field, op, value) {
            return queryCollection(
              [...tournaments.entries()],
              (entry) => entry.data[field],
              (key, entry) => ({
                exists: true,
                id: key,
                data() { return cloneDeep(entry.data); },
                ref: { path: `tournaments/${key}`, id: key },
              })
            ).where(field, op, value);
          },
        };
      }

      throw new Error(`unexpected collection: ${name}`);
    };

    db.batch = () => {
      const ops = [];
      return {
        set(ref, data) {
          ops.push({ op: 'set', path: ref.path, uid: ref.uid, msgId: ref.msgId, data: cloneDeep(data) });
        },
        create(ref, data) {
          ops.push({ op: 'create', path: ref.path, uid: ref.uid, msgId: ref.msgId, data: cloneDeep(data) });
        },
        async commit() {
          db.commitAttempts += 1;
          if (faults.commit) throw faults.commit;
          const conflict = ops.some(op => {
            if (op.op !== 'create') return false;
            const entry = users.get(op.uid);
            return !!(entry && entry.inbox.has(op.msgId));
          });
          if (conflict) {
            throw Object.assign(new Error('6 ALREADY_EXISTS: Document already exists'), { code: 6 });
          }
          ops.forEach(op => {
            const entry = ensureUser(op.uid);
            entry.inbox.set(op.msgId, cloneDeep(op.data));
            db.appliedWrites.push({ op: op.op, path: op.path, data: op.data });
          });
          db.commits.push(ops.map(op => ({ path: op.path, op: op.op })));
        },
      };
    };

    // club-unify §10：入隊申請改走交易。inbox 副本照舊記進 commits／appliedWrites（既有斷言不變），
    // 集中文件寫入另記 joinRequestWrites。
    db.joinRequests = new Map();
    db.joinRequestWrites = [];
    db.runTransaction = async (callback) => {
      const ops = [];
      const tx = {
        async get(ref) {
          if (ref.msgId !== undefined) {
            const data = users.get(ref.uid)?.inbox.get(ref.msgId);
            return { exists: data !== undefined, data: () => cloneDeep(data) };
          }
          if (ref.joinRequest) {
            const data = db.joinRequests.get(ref.path);
            return { exists: data !== undefined, data: () => cloneDeep(data) };
          }
          return ref.get();
        },
        create(ref, data) { ops.push({ op: 'create', ref, data: cloneDeep(data) }); },
        set(ref, data) { ops.push({ op: 'set', ref, data: cloneDeep(data) }); },
        update(ref, data) { ops.push({ op: 'update', ref, data: cloneDeep(data) }); },
      };
      const result = await callback(tx);
      db.commitAttempts += 1;
      if (faults.commit) throw faults.commit;
      const inboxOps = ops.filter(op => op.ref.msgId !== undefined);
      ops.forEach(({ op, ref, data }) => {
        if (ref.msgId !== undefined) {
          ensureUser(ref.uid).inbox.set(ref.msgId, cloneDeep(data));
          db.appliedWrites.push({ op, path: ref.path, data });
        } else {
          db.joinRequests.set(ref.path, op === 'update' ? { ...db.joinRequests.get(ref.path), ...data } : cloneDeep(data));
          db.joinRequestWrites.push({ op, path: ref.path, data });
        }
      });
      if (inboxOps.length) db.commits.push(inboxOps.map(({ op, ref }) => ({ path: ref.path, op })));
      return result;
    };

    db.readInbox = (uid, msgId) => {
      const doc = users.get(uid)?.inbox.get(msgId);
      return doc ? cloneDeep(doc) : null;
    };
    return db;
  }

  const sourceParts = [
    readSourceBetween('function normalizeRole(', 'function normalizeBuiltInRole'),
    readSourceBetween('async function getTeamDocByTeamId(', 'function isRoleAdminOrAbove'),
    readSourceBetween('function isRoleAdminOrAbove', 'function getEduCourseRosterAgentUids'),
    readSourceBetween('function getTournamentDelegateUidSet', 'function buildRegisteredTeamIdsFromEntries'),
    readSourceBetween('// T-022: deliverToInbox actionType', 'async function assertCallerCanReviewGroupActionDocs'),
  ];

  // 測試同步更新（通知發送授權強化第 1 批）：deliverToInbox 新增 notificationGuards 依賴；
  // 這裡注入真實 guards 但計數集合為空操作（永遠讀回 0），既有斷言與 fake db 皆不需改。
  function createNullCounterDb() {
    const ref = { set: async () => {}, create: async () => {} };
    return {
      collection: () => ({ doc: () => ref }),
      getAll: async (...refs) => refs.map(() => ({ exists: false, data: () => undefined })),
    };
  }

  function loadDeliverToInbox(db, consoleImpl) {
    const guardFieldValue = { increment: (n) => n, serverTimestamp: () => '__ts__' };
    const notificationGuards = createNotificationGuards({
      db: createNullCounterDb(),
      FieldValue: guardFieldValue,
      HttpsError: TestHttpsError,
      roleLevels: ROLE_LEVELS,
      logger: consoleImpl,
    });
    // 測試同步更新（T-090f 補裁）：一般訊息 fixture 明列 source，缺來源略過另有專案案例。
    // 使用真實的決策與查詢模組，資料庫為此測試的 fake db。
    const sandbox = {
      db,
      HttpsError: TestHttpsError,
      onCall: (options, handler) => ({ options, handler }),
      FieldValue: { serverTimestamp: () => '__ts__' },
      exports: {},
      console: consoleImpl,
      notificationGuards,
      resolveTeamSnapshot,
      // club-unify §10：入隊申請交易用真實模組與 Timestamp 替身。
      createTeamJoinRequestDelivery,
      normalizeMembership,
      Timestamp: DeliverTimestamp,
      ...createRelationSandbox({ db, guards: notificationGuards }),
    };
    sandbox.require = (name) => {
      if (name !== './inbox-push') throw new Error(`unexpected require ${name}`);
      return require('../../functions/inbox-push');
    };
    vm.runInNewContext(sourceParts.join('\n'), sandbox, { filename: 'deliver-to-inbox-t022.vm.js' });
    return sandbox.exports.deliverToInbox;
  }

  function makeConsole() {
    const warns = [];
    const logs = [];
    const errors = [];
    return {
      warns,
      logs,
      errors,
      log(...args) { logs.push(args); },
      info() {},
      warn(...args) { warns.push(args); },
      error(...args) { errors.push(args); },
    };
  }

  function message(partial = {}) {
    return {
      source: 'client:unknown',
      id: 'msg_t022',
      title: '標題',
      body: '內文',
      type: 'system',
      typeName: '系統',
      senderName: '系統',
      time: '2026/10/23 12:00',
      ...partial,
    };
  }

  function inboxPath(uid, msgId) {
    return `users/${uid}/inbox/${msgId}`;
  }

  function expectNoWrite(db, consoleImpl, uids = []) {
    expect(db.appliedWrites).toHaveLength(0);
    expect(db.commits).toHaveLength(0);
    const serialized = JSON.stringify(consoleImpl.warns);
    uids.forEach(uid => expect(serialized).not.toContain(uid));
  }

  async function expectReject(db, uid, data, code, reason, uids = []) {
    const consoleImpl = makeConsole();
    const callable = loadDeliverToInbox(db, consoleImpl);
    await expect(callable.handler({ auth: { uid }, data })).rejects.toMatchObject({
      code,
      message: reason,
    });
    expect(consoleImpl.warns.length).toBeGreaterThan(0);
    expectNoWrite(db, consoleImpl, uids);
    return consoleImpl;
  }

  function expectSingleCreate(db, uid, msgId) {
    expect(db.commits).toHaveLength(1);
    expect(db.appliedWrites).toHaveLength(1);
    const write = db.appliedWrites[0];
    expect(write.op).toBe('create');
    expect(write.path).toBe(inboxPath(uid, msgId));
    expect(write.data.read).toBe(false);
    expect(write.data.readAt).toBeNull();
    expect(write.data.createdAt).toBe('__ts__');
    expect(write.data.reviewerName).toBeNull();
    expect(write.data.fromUid).toBeDefined();
    expect(db.readInbox(uid, msgId)).toEqual(write.data);
    return write.data;
  }

  // ASSUMPTION: 本 worktree 沒有 FC-B membership.ts；B 的 team_join_request 沿用 A 的 5 個 meta 鍵。
  function teamJoinMeta(overrides = {}) {
    return {
      teamId: 'tJoin',
      teamName: '北區俱樂部',
      applicantUid: 'uid_applicant_join',
      applicantName: '王小明',
      groupId: TEAM_JOIN_GROUP,
      ...overrides,
    };
  }

  function teamJoinMessage(meta, extra = {}) {
    return message({
      id: 'msg_t022_join',
      title: '俱樂部加入申請',
      body: '王小明 申請加入「北區俱樂部」俱樂部，請審核此申請。',
      senderName: '王小明',
      actionType: 'team_join_request',
      actionStatus: 'pending',
      meta,
      ...extra,
    });
  }

  function joinTeamDb(extraUsers = {}) {
    return createDeliverInboxMemoryDb({
      users: {
        uid_applicant_join: { role: 'user', name: '王小明' },
        uid_captain_join: { role: 'captain', teamId: 'tJoin' },
        uid_coach_join: { role: 'coach', teamId: 'tJoin' },
        ...extraUsers,
      },
      teams: {
        tJoin: {
          id: 'tJoin',
          name: '北區俱樂部',
          captainUid: 'uid_captain_join',
          coachUids: ['uid_coach_join'],
        },
      },
    });
  }

  function registerMeta(overrides = {}) {
    return {
      tournamentId: 'tnReg',
      tournamentName: '週末聯賽',
      teamId: 'clubReg',
      teamName: '報名隊',
      applicantUid: 'uid_applicant_reg',
      applicantName: '陳申請',
      groupId: TOURNAMENT_GROUP,
      ...overrides,
    };
  }

  function registerMessage(meta) {
    return message({
      id: 'msg_t022_reg',
      title: '賽事報名申請',
      body: '「報名隊」申請報名賽事「週末聯賽」，請審核此申請。',
      type: 'tournament',
      typeName: '賽事',
      senderName: '陳申請',
      actionType: 'tournament_register_request',
      actionStatus: 'pending',
      meta,
    });
  }

  // 對齊 js/modules/tournament/tournament-friendly-notify.js#_buildFriendlyTournamentNotifExtra 的 meta
  function friendlyMeta(tournament, extra = {}) {
    return {
      tournamentId: String(tournament.id || '').trim(),
      tournamentName: String(tournament.name || '').trim(),
      hostTeamId: String(tournament.hostTeamId || '').trim(),
      hostTeamName: String(tournament.hostTeamName || '').trim(),
      teamId: String(extra.teamId || '').trim(),
      teamName: String(extra.teamName || '').trim(),
      applicationId: String(extra.applicationId || '').trim(),
      messageGroupId: String(extra.messageGroupId || '').trim(),
      actionType: 'tournament_friendly_application',
      actionStatus: String(extra.actionStatus || '').trim(),
      linkType: 'tournament',
    };
  }

  function friendlyMessage(meta, msgId) {
    return message({
      id: msgId,
      title: '友誼賽通知',
      body: '友誼賽狀態更新',
      type: 'tournament',
      typeName: '賽事',
      actionType: 'tournament_friendly_application',
      actionStatus: meta.actionStatus,
      ...meta,
      meta,
    });
  }

  test('allow: team_join_request to captainUid keeps exact meta via create', async () => {
    const caller = 'uid_applicant_join';
    const target = 'uid_captain_join';
    const meta = teamJoinMeta({ applicantUid: caller });
    const db = joinTeamDb();
    const consoleImpl = makeConsole();
    const callable = loadDeliverToInbox(db, consoleImpl);

    expect(callable.options).toEqual({ region: 'asia-east1', timeoutSeconds: 60 });
    const result = await callable.handler({
      auth: { uid: caller },
      data: {
        message: teamJoinMessage(meta, { fromUid: 'forged_sender' }),
        targetUid: target,
      },
    });

    expect(result).toEqual({ success: true, delivered: 1 });
    const written = expectSingleCreate(db, target, 'msg_t022_join');
    expect(written.actionType).toBe('team_join_request');
    expect(written.actionStatus).toBe('pending');
    expect(written.fromUid).toBe(caller);
    expect(written.meta).toEqual({
      teamId: 'tJoin',
      teamName: '北區俱樂部',
      applicantUid: caller,
      applicantName: '王小明',
      groupId: TEAM_JOIN_GROUP,
    });
    expect(Object.keys(written.meta)).toEqual([
      'teamId', 'teamName', 'applicantUid', 'applicantName', 'groupId',
    ]);
    expect(db.commits[0]).toEqual([{ path: inboxPath(target, 'msg_t022_join'), op: 'create' }]);
  });

  test('allow: team_join_request to coachUids drops extra meta key', async () => {
    const caller = 'uid_applicant_join';
    const target = 'uid_coach_join';
    const meta = teamJoinMeta({ applicantUid: caller, extra: 'x' });
    const db = joinTeamDb();
    const callable = loadDeliverToInbox(db, makeConsole());
    const result = await callable.handler({
      auth: { uid: caller },
      data: { message: teamJoinMessage(meta, { id: 'msg_t022_join_b' }), targetUid: target },
    });

    expect(result).toEqual({ success: true, delivered: 1 });
    const written = expectSingleCreate(db, target, 'msg_t022_join_b');
    expect(written.meta).toEqual({
      teamId: 'tJoin',
      teamName: '北區俱樂部',
      applicantUid: caller,
      applicantName: '王小明',
      groupId: TEAM_JOIN_GROUP,
    });
    expect(written.meta.extra).toBeUndefined();
    expect(Object.keys(written.meta)).toEqual([
      'teamId', 'teamName', 'applicantUid', 'applicantName', 'groupId',
    ]);
    expect(db.appliedWrites[0].op).toBe('create');
  });

  // club-unify §10：team_join_request 改走交易，同時寫集中文件 teams/{文件代號}/joinRequests/{applicantUid}。
  describe('club-unify §10 team_join_request transaction path', () => {
    const caller = 'uid_applicant_join';
    const JR_PATH = 'teams/tJoin/joinRequests/uid_applicant_join';
    const send = (db, target, msgId, metaPatch = {}) => loadDeliverToInbox(db, makeConsole()).handler({
      auth: { uid: caller },
      data: { message: teamJoinMessage(teamJoinMeta({ applicantUid: caller, ...metaPatch }), { id: msgId }), targetUid: target },
    });

    test('first delivery creates the inbox copy and a pending central doc in one transaction', async () => {
      const db = joinTeamDb();
      await expect(send(db, 'uid_captain_join', 'msg_a')).resolves.toEqual({ success: true, delivered: 1 });
      expectSingleCreate(db, 'uid_captain_join', 'msg_a');
      expect(db.joinRequestWrites.map(w => [w.op, w.path])).toEqual([['set', JR_PATH]]);
      const jr = db.joinRequests.get(JR_PATH);
      expect(jr).toMatchObject({
        applicantUid: caller, groupId: TEAM_JOIN_GROUP, previousGroupIds: [], deliveredTo: ['uid_captain_join'],
        status: 'pending', reviewedAt: null, reviewerName: null, expiresAt: null,
      });
      expect(jr.requestedAt).toBeInstanceOf(DeliverTimestamp);
      expect(jr).not.toHaveProperty('applicantName');
    });

    test('second staff of the same round is appended; resend to the same staff writes nothing', async () => {
      const db = joinTeamDb();
      await send(db, 'uid_captain_join', 'msg_a');
      await expect(send(db, 'uid_coach_join', 'msg_b')).resolves.toEqual({ success: true, delivered: 1 });
      expect(db.joinRequests.get(JR_PATH).deliveredTo).toEqual(['uid_captain_join', 'uid_coach_join']);
      await expect(send(db, 'uid_captain_join', 'msg_c')).resolves.toEqual({ success: true, delivered: 0 });
      expect(db.readInbox('uid_captain_join', 'msg_c')).toBeNull();
      expect(db.appliedWrites).toHaveLength(2);
    });

    test('a different round within 24h is failed-precondition JOIN_REQUEST_PENDING with retryAfterHours', async () => {
      const db = joinTeamDb();
      db.joinRequests.set(JR_PATH, {
        applicantUid: caller, groupId: 'tjr_1729000000000_old1', previousGroupIds: [], deliveredTo: ['uid_captain_join'],
        status: 'pending', requestedAt: DeliverTimestamp.fromMillis(Date.now() - 60 * 60 * 1000),
      });
      await expect(send(db, 'uid_captain_join', 'msg_a')).rejects.toMatchObject({
        code: 'failed-precondition', message: 'JOIN_REQUEST_PENDING', details: { retryAfterHours: 23 },
      });
      expect(db.appliedWrites).toHaveLength(0);
    });

    test('rejected within 24h is failed-precondition JOIN_REQUEST_COOLDOWN', async () => {
      const db = joinTeamDb();
      db.joinRequests.set(JR_PATH, {
        applicantUid: caller, groupId: TEAM_JOIN_GROUP, status: 'rejected', reviewedAt: DeliverTimestamp.fromMillis(Date.now() - 1000),
      });
      await expect(send(db, 'uid_captain_join', 'msg_a')).rejects.toMatchObject({
        code: 'failed-precondition', message: 'JOIN_REQUEST_COOLDOWN', details: { retryAfterHours: 24 },
      });
      expect(db.appliedWrites).toHaveLength(0);
    });

    test('existing inbox id inside the transaction maps to already-exists', async () => {
      const db = joinTeamDb();
      await send(db, 'uid_captain_join', 'msg_a');
      await expect(send(db, 'uid_captain_join', 'msg_a')).rejects.toMatchObject({
        code: 'already-exists', message: 'MESSAGE_ID_ALREADY_EXISTS',
      });
    });

    test('legacy team sent by public id keys the central doc by document id', async () => {
      const db = createDeliverInboxMemoryDb({
        users: { [caller]: { role: 'user' }, uid_cap: { role: 'captain' } },
        teams: { legacy_doc: { id: 'tPublic', name: '舊隊', captainUid: 'uid_cap' } },
      });
      await expect(send(db, 'uid_cap', 'msg_a', { teamId: 'tPublic' })).resolves.toEqual({ success: true, delivered: 1 });
      expect([...db.joinRequests.keys()]).toEqual(['teams/legacy_doc/joinRequests/uid_applicant_join']);
    });

    // 退修 r2：第一位幹部已同意（申請人已入隊）後，同一輪後面幹部的投遞照常建副本，但不重建集中文件。
    test('[退修 r2] applicant already a member: same-round copy delivered, central doc not rebuilt', async () => {
      const db = joinTeamDb({ uid_applicant_join: { role: 'user', name: '王小明', teamIds: ['tOther', 'tJoin'] } });
      await expect(send(db, 'uid_coach_join', 'msg_b')).resolves.toEqual({ success: true, delivered: 1 });
      expect(db.readInbox('uid_coach_join', 'msg_b')).not.toBeNull();
      expect(db.joinRequestWrites).toEqual([]);
      expect(db.joinRequests.has(JR_PATH)).toBe(false);
    });

    test('[退修 r2] member via single teamId field also skips the central doc', async () => {
      const db = joinTeamDb({ uid_applicant_join: { role: 'user', name: '王小明', teamId: 'tJoin' } });
      await expect(send(db, 'uid_captain_join', 'msg_a')).resolves.toEqual({ success: true, delivered: 1 });
      expect(db.joinRequestWrites).toEqual([]);
    });

    test('[退修 r2] member but the same round was just rejected: still JOIN_REQUEST_COOLDOWN', async () => {
      const db = joinTeamDb({ uid_applicant_join: { role: 'user', name: '王小明', teamIds: ['tJoin'] } });
      db.joinRequests.set(JR_PATH, {
        applicantUid: caller, groupId: TEAM_JOIN_GROUP, status: 'rejected', reviewedAt: DeliverTimestamp.fromMillis(Date.now() - 1000),
      });
      await expect(send(db, 'uid_captain_join', 'msg_a')).rejects.toMatchObject({
        code: 'failed-precondition', message: 'JOIN_REQUEST_COOLDOWN', details: { retryAfterHours: 24 },
      });
      expect(db.appliedWrites).toHaveLength(0);
    });

    test('other action types do not touch joinRequests', async () => {
      const db = createDeliverInboxMemoryDb({
        users: { uid_applicant_reg: { role: 'user' }, uid_creator_reg: { role: 'user' } },
        tournaments: { tnReg: { id: 'tnReg', name: '週末聯賽', creatorUid: 'uid_creator_reg' } },
      });
      const callable = loadDeliverToInbox(db, makeConsole());
      await expect(callable.handler({
        auth: { uid: 'uid_applicant_reg' },
        data: { message: registerMessage(registerMeta()), targetUid: 'uid_creator_reg' },
      })).resolves.toEqual({ success: true, delivered: 1 });
      expect(db.joinRequestWrites).toEqual([]);
    });
  });

  test('allow: tournament_register_request to creatorUid', async () => {
    const caller = 'uid_applicant_reg';
    const target = 'uid_creator_reg';
    const meta = registerMeta({ applicantUid: caller, tournamentId: 'tnCreator' });
    const db = createDeliverInboxMemoryDb({
      users: {
        [caller]: { role: 'user', name: '陳申請' },
        [target]: { role: 'user', name: '主辦人' },
      },
      tournaments: {
        tnCreator: { id: 'tnCreator', name: '週末聯賽', creatorUid: target },
      },
    });
    const callable = loadDeliverToInbox(db, makeConsole());
    const result = await callable.handler({
      auth: { uid: caller },
      data: { message: registerMessage(meta), targetUid: target },
    });

    expect(result).toEqual({ success: true, delivered: 1 });
    const written = expectSingleCreate(db, target, 'msg_t022_reg');
    expect(written.actionType).toBe('tournament_register_request');
    expect(written.actionStatus).toBe('pending');
    expect(written.meta).toEqual(meta);
    expect(Object.keys(written.meta)).toEqual([
      'tournamentId', 'tournamentName', 'teamId', 'teamName', 'applicantUid', 'applicantName', 'groupId',
    ]);
  });

  test('allow: tournament_register_request to delegateUids', async () => {
    const caller = 'uid_applicant_reg';
    const target = 'uid_delegate_reg';
    const meta = registerMeta({ applicantUid: caller, tournamentId: 'tnDelegate' });
    const db = createDeliverInboxMemoryDb({
      users: {
        [caller]: { role: 'user' },
        [target]: { role: 'user', name: '委託人' },
        uid_creator_reg: { role: 'user' },
      },
      tournaments: {
        tnDelegate: {
          id: 'tnDelegate',
          name: '週末聯賽',
          creatorUid: 'uid_creator_reg',
          delegateUids: [target],
        },
      },
    });
    const callable = loadDeliverToInbox(db, makeConsole());
    const result = await callable.handler({
      auth: { uid: caller },
      data: { message: registerMessage(meta), targetUid: target },
    });

    expect(result).toEqual({ success: true, delivered: 1 });
    const written = expectSingleCreate(db, target, 'msg_t022_reg');
    expect(written.meta).toEqual(meta);
    expect(db.appliedWrites[0].op).toBe('create');
  });

  test('allow: tournament_register_request legacy public id via where(id)', async () => {
    const caller = 'uid_applicant_legacy';
    const target = 'uid_creator_legacy';
    const meta = registerMeta({
      tournamentId: 'publicTnLegacy',
      tournamentName: '舊賽事',
      applicantUid: caller,
      applicantName: '舊申請人',
    });
    const db = createDeliverInboxMemoryDb({
      users: {
        [caller]: { role: 'user' },
        [target]: { role: 'user' },
      },
      tournaments: {
        legacyDocT022: {
          id: 'publicTnLegacy',
          name: '舊賽事',
          creatorUid: target,
        },
      },
    });
    const callable = loadDeliverToInbox(db, makeConsole());
    const result = await callable.handler({
      auth: { uid: caller },
      data: {
        message: registerMessage(meta),
        targetUid: target,
      },
    });

    expect(result).toEqual({ success: true, delivered: 1 });
    const written = expectSingleCreate(db, target, 'msg_t022_reg');
    expect(written.meta.tournamentId).toBe('publicTnLegacy');
    expect(written.meta.groupId).toBe(TOURNAMENT_GROUP);
    expect(db.appliedWrites[0].op).toBe('create');
  });

  test('allow: friendly opened by creator with empty application ids', async () => {
    const caller = 'uid_creator_open';
    const target = 'uid_host_member';
    const tournament = {
      id: 'tnOpen',
      name: '週末友誼賽',
      hostTeamId: 'host1',
      hostTeamName: '主辦隊',
      creatorUid: caller,
    };
    const meta = friendlyMeta(tournament, {
      teamId: tournament.hostTeamId,
      teamName: tournament.hostTeamName,
      actionStatus: 'opened',
    });
    const db = createDeliverInboxMemoryDb({
      users: {
        [caller]: { role: 'user', name: '主辦人' },
        [target]: { role: 'user' },
      },
      tournaments: { tnOpen: tournament },
    });
    const callable = loadDeliverToInbox(db, makeConsole());
    const result = await callable.handler({
      auth: { uid: caller },
      data: { message: friendlyMessage(meta, 'msg_t022_friendly_open'), targetUid: target },
    });

    expect(result).toEqual({ success: true, delivered: 1 });
    const written = expectSingleCreate(db, target, 'msg_t022_friendly_open');
    expect(written.actionType).toBe('tournament_friendly_application');
    expect(written.actionStatus).toBe('opened');
    expect(meta.applicationId).toBe('');
    expect(meta.messageGroupId).toBe('');
    expect(written.meta).toEqual(meta);
    expect(written.meta).toEqual(expect.objectContaining({
      actionType: 'tournament_friendly_application',
      actionStatus: 'opened',
      linkType: 'tournament',
    }));
  });

  test('allow: friendly pending by application requestedByUid', async () => {
    const caller = 'uid_applicant_pend';
    const target = 'uid_creator_pend';
    const tournament = {
      id: 'tnPend',
      name: '週末友誼賽',
      hostTeamId: 'host1',
      hostTeamName: '主辦隊',
      creatorUid: target,
    };
    const meta = friendlyMeta(tournament, {
      teamId: 't9',
      teamName: '申請隊',
      applicationId: 'ta_t9',
      messageGroupId: 'tfa_tnPend_t9',
      actionStatus: 'pending',
    });
    const db = createDeliverInboxMemoryDb({
      users: {
        [caller]: { role: 'user', name: '申請人' },
        [target]: { role: 'user' },
      },
      tournaments: {
        tnPend: {
          ...tournament,
          applications: {
            ta_t9: { requestedByUid: caller },
          },
        },
      },
    });
    const callable = loadDeliverToInbox(db, makeConsole());
    const result = await callable.handler({
      auth: { uid: caller },
      data: { message: friendlyMessage(meta, 'msg_t022_friendly_pend'), targetUid: target },
    });

    expect(result).toEqual({ success: true, delivered: 1 });
    const written = expectSingleCreate(db, target, 'msg_t022_friendly_pend');
    expect(written.actionStatus).toBe('pending');
    expect(written.meta).toEqual(meta);
    expect(written.meta.applicationId).toBe('ta_t9');
    expect(written.meta.messageGroupId).toBe('tfa_tnPend_t9');
  });

  test('allow: friendly approved by delegate to arbitrary recipient', async () => {
    const caller = 'uid_delegate_appr';
    const target = 'uid_random_appr';
    const tournament = {
      id: 'tnAppr',
      name: '週末友誼賽',
      hostTeamId: 'host1',
      hostTeamName: '主辦隊',
      creatorUid: 'uid_creator_appr',
      delegateUids: [caller],
    };
    const meta = friendlyMeta(tournament, {
      teamId: 't9',
      teamName: '申請隊',
      applicationId: 'ta_t9',
      messageGroupId: 'tfa_tnAppr_t9',
      actionStatus: 'approved',
    });
    const db = createDeliverInboxMemoryDb({
      users: {
        [caller]: { role: 'user' },
        [target]: { role: 'user', name: '任意隊員' },
        uid_creator_appr: { role: 'user' },
      },
      tournaments: { tnAppr: tournament },
    });
    const callable = loadDeliverToInbox(db, makeConsole());
    const result = await callable.handler({
      auth: { uid: caller },
      data: { message: friendlyMessage(meta, 'msg_t022_friendly_appr'), targetUid: target },
    });

    expect(result).toEqual({ success: true, delivered: 1 });
    const written = expectSingleCreate(db, target, 'msg_t022_friendly_appr');
    expect(written.actionStatus).toBe('approved');
    expect(written.fromUid).toBe(caller);
    expect(written.meta).toEqual(meta);
    expect(written.meta.linkType).toBe('tournament');
  });

  test('allow: edu_checkin completed accepts null studentId', async () => {
    const caller = 'uid_coach_edu';
    const target = 'uid_parent_edu';
    const db = createDeliverInboxMemoryDb({
      users: {
        [caller]: { role: 'coach' },
        [target]: { role: 'user' },
      },
    });
    const callable = loadDeliverToInbox(db, makeConsole());
    const result = await callable.handler({
      auth: { uid: caller },
      data: {
        message: message({
          id: 'msg_t022_edu_checkin',
          title: '簽到成功',
          body: '林同學 已在 2026-10-23 簽到',
          actionType: 'edu_checkin',
          actionStatus: 'completed',
          meta: {
            teamId: 'teamEdu',
            groupId: 'grpAuto123',
            studentId: null,
            studentName: '林同學',
            date: '2026-10-23',
          },
        }),
        targetUid: target,
      },
    });

    expect(result).toEqual({ success: true, delivered: 1 });
    const written = expectSingleCreate(db, target, 'msg_t022_edu_checkin');
    expect(written.actionType).toBe('edu_checkin');
    expect(written.actionStatus).toBe('completed');
    expect(written.meta).toEqual({
      teamId: 'teamEdu',
      groupId: 'grpAuto123',
      studentId: '',
      studentName: '林同學',
      date: '2026-10-23',
    });
  });

  test('allow: edu_reminder pending', async () => {
    const caller = 'uid_coach_edu';
    const target = 'uid_parent_edu';
    const db = createDeliverInboxMemoryDb();
    const callable = loadDeliverToInbox(db, makeConsole());
    const result = await callable.handler({
      auth: { uid: caller },
      data: {
        message: message({
          id: 'msg_t022_edu_reminder',
          title: '上課提醒',
          body: '週末班即將上課，請準時出席！',
          actionType: 'edu_reminder',
          actionStatus: 'pending',
          meta: { teamId: 'teamEdu', groupId: 'grpReminder9', groupName: '週末班' },
        }),
        targetUid: target,
      },
    });

    expect(result).toEqual({ success: true, delivered: 1 });
    const written = expectSingleCreate(db, target, 'msg_t022_edu_reminder');
    expect(written.actionStatus).toBe('pending');
    expect(written.meta).toEqual({
      teamId: 'teamEdu',
      groupId: 'grpReminder9',
      groupName: '週末班',
    });
  });

  test('allow: edu_report completed keeps count', async () => {
    const caller = 'uid_coach_edu';
    const target = 'uid_parent_edu';
    const db = createDeliverInboxMemoryDb();
    const callable = loadDeliverToInbox(db, makeConsole());
    const result = await callable.handler({
      auth: { uid: caller },
      data: {
        message: message({
          id: 'msg_t022_edu_report',
          title: '本週出席報告',
          body: '林同學在本週共出席 3 次。',
          actionType: 'edu_report',
          actionStatus: 'completed',
          meta: {
            teamId: 'teamEdu',
            groupId: 'grpReport9',
            studentId: 'stu_1',
            period: 'weekly',
            count: 3,
          },
        }),
        targetUid: target,
      },
    });

    expect(result).toEqual({ success: true, delivered: 1 });
    const written = expectSingleCreate(db, target, 'msg_t022_edu_report');
    expect(written.actionStatus).toBe('completed');
    expect(written.meta).toEqual({
      teamId: 'teamEdu',
      groupId: 'grpReport9',
      studentId: 'stu_1',
      period: 'weekly',
      count: 3,
    });
  });

  test('allow: untyped point-to-point uses create and null meta', async () => {
    const caller = 'uid_anyone';
    const target = 'uid_other';
    const db = createDeliverInboxMemoryDb();
    const callable = loadDeliverToInbox(db, makeConsole());
    const result = await callable.handler({
      auth: { uid: caller },
      data: {
        message: message({
          id: 'msg_t022_plain',
          title: '一般通知',
          body: '這是一則沒有 actionType 的通知',
          fromUid: 'forged_sender',
        }),
        targetUid: target,
      },
    });

    expect(result).toEqual({ success: true, delivered: 1 });
    const written = expectSingleCreate(db, target, 'msg_t022_plain');
    expect(written.fromUid).toBe(caller);
    expect(written.actionType).toBeNull();
    expect(written.actionStatus).toBeNull();
    expect(written.meta).toBeNull();
    expect(db.appliedWrites[0].op).toBe('create');
  });

  test('allow: untyped message strips review fields and logs sanitized relation without uids', async () => {
    const caller = 'UidCallerT022x7';
    const target = 'UidTargetT022x7';
    const db = createDeliverInboxMemoryDb();
    const consoleImpl = makeConsole();
    const callable = loadDeliverToInbox(db, consoleImpl);
    const result = await callable.handler({
      auth: { uid: caller },
      data: {
        message: message({
          id: 'msg_t022_strip',
          title: '一般通知',
          body: '帶了不該出現在未分類通知上的審核欄位',
          actionStatus: 'pending',
          reviewerName: 'X',
          meta: { groupId: 'tjr_1_a', foo: 1 },
        }),
        targetUid: target,
      },
    });

    expect(result).toEqual({ success: true, delivered: 1 });
    const written = expectSingleCreate(db, target, 'msg_t022_strip');
    expect(written.actionType).toBeNull();
    expect(written.actionStatus).toBeNull();
    expect(written.reviewerName).toBeNull();
    expect(written.meta).toEqual({ foo: 1 });
    expect(consoleImpl.warns).toHaveLength(2);
    expect(consoleImpl.warns[1]).toEqual(['[notificationGuards] gate triggered', expect.objectContaining({
      relation: 'client_unknown', source: 'client:unknown', reason: 'client_unknown',
    })]);
    expect(consoleImpl.warns[0][1]).toEqual({
      stripped: ['actionStatus', 'reviewerName', 'meta.groupId'],
      broadcast: false,
    });
    const serialized = JSON.stringify(consoleImpl.warns);
    expect(serialized).not.toContain(caller);
    expect(serialized).not.toContain(target);
  });

  test('allow: non-admin role broadcast to admin and super_admin uses set', async () => {
    const caller = 'uid_user_broadcast';
    const msgId = 'msg_t022_role_broadcast';
    const db = createDeliverInboxMemoryDb({
      users: {
        [caller]: { role: 'user', name: '一般用戶' },
        uid_admin_a: { role: 'admin' },
        uid_admin_b: { role: 'admin' },
        uid_super_a: { role: 'super_admin' },
        uid_coach_skip: { role: 'coach' },
      },
    });
    const consoleImpl = makeConsole();
    const callable = loadDeliverToInbox(db, consoleImpl);
    const result = await callable.handler({
      auth: { uid: caller },
      data: {
        message: message({
          id: msgId,
          title: '有用戶欲申請身分權限',
          body: '通知有用戶 王小明 欲申請相關權限，請至官方 LINE@ 確認訊息。',
          targetType: 'role',
          targetRoles: ['admin', 'super_admin'],
          dedupeKey: 'notify-admins:role_application:1729650000000:abcd',
        }),
        targetUid: null,
        targetTeamId: null,
        targetRoles: ['admin', 'super_admin'],
        targetType: 'role',
      },
    });

    expect(result).toEqual({ success: true, delivered: 3 });
    const recipients = ['uid_admin_a', 'uid_admin_b', 'uid_super_a'];
    expect(db.commits).toHaveLength(1);
    expect(db.appliedWrites.map(write => write.op)).toEqual(['set', 'set', 'set']);
    expect(db.appliedWrites.map(write => write.path).sort()).toEqual(
      recipients.map(uid => inboxPath(uid, msgId)).sort()
    );
    db.appliedWrites.forEach(write => {
      expect(write.data.actionType).toBeNull();
      expect(write.data.meta).toBeNull();
      expect(write.data.fromUid).toBe(caller);
    });
    expect(db.readInbox('uid_coach_skip', msgId)).toBeNull();
    expect(db.readInbox(caller, msgId)).toBeNull();
  });

  test('allow: admin targetType all broadcast uses set', async () => {
    const caller = 'uid_admin_all';
    const msgId = 'msg_t022_all';
    const adminMsgId = 'mg_1729650000000_ab12';
    const db = createDeliverInboxMemoryDb({
      users: {
        [caller]: { role: 'admin', name: '管理員' },
        uid_member_all_a: { role: 'user' },
        uid_member_all_b: { role: 'coach' },
      },
    });
    const callable = loadDeliverToInbox(db, makeConsole());
    const result = await callable.handler({
      auth: { uid: caller },
      data: {
        message: message({
          id: msgId,
          title: '系統公告',
          body: '本週維護通知',
          senderName: '管理員',
          adminMsgId,
          targetType: 'all',
        }),
        targetUid: null,
        targetTeamId: null,
        targetRoles: null,
        targetType: 'all',
      },
    });

    expect(result).toEqual({ success: true, delivered: 3 });
    expect(db.appliedWrites).toHaveLength(3);
    expect(db.appliedWrites.every(write => write.op === 'set')).toBe(true);
    db.appliedWrites.forEach(write => {
      expect(write.data.adminMsgId).toBeUndefined();
      expect(write.data.actionType).toBeNull();
      expect(write.data.meta).toBeNull();
      expect(write.data.fromUid).toBe(caller);
    });
  });

  test('allow: admin team broadcast uses set', async () => {
    const caller = 'uid_admin_team';
    const msgId = 'msg_t022_team';
    const db = createDeliverInboxMemoryDb({
      users: {
        [caller]: { role: 'admin' },
        uid_member_teamid: { role: 'user', teamId: 't1' },
        uid_member_teamids: { role: 'user', teamIds: ['other', 't1'] },
        uid_member_both: { role: 'user', teamId: 't1', teamIds: ['t1'] },
        uid_other_team: { role: 'user', teamId: 't2' },
        uid_prefix_team: { role: 'user', teamIds: ['t10'] },
        uid_similar_team: { role: 'user', teamId: 't1x' },
      },
    });
    const callable = loadDeliverToInbox(db, makeConsole());
    const result = await callable.handler({
      auth: { uid: caller },
      data: {
        message: message({
          id: msgId,
          title: '球隊公告',
          body: '週三練習改期',
          senderName: '管理員',
          adminMsgId: 'mg_sched_t1',
          targetType: 'team',
          targetTeamId: 't1',
        }),
        targetUid: null,
        targetTeamId: 't1',
        targetRoles: null,
        targetType: 'team',
      },
    });

    const recipients = ['uid_member_teamid', 'uid_member_teamids', 'uid_member_both'];
    expect(result).toEqual({ success: true, delivered: recipients.length });
    expect(db.commits).toHaveLength(1);
    expect(db.appliedWrites.map(write => write.op)).toEqual(['set', 'set', 'set']);
    expect(db.appliedWrites.map(write => write.path).sort()).toEqual(
      recipients.map(uid => inboxPath(uid, msgId)).sort()
    );
    ['uid_admin_team', 'uid_other_team', 'uid_prefix_team', 'uid_similar_team'].forEach(uid => {
      expect(db.readInbox(uid, msgId)).toBeNull();
    });
  });

  // T-090f 顧問改裁：缺 source 視為 client:unknown 照常投遞（取代原「缺 source 成功略過、零寫入」）。
  test('T-090f: source-less untyped inbox is treated as client:unknown and delivered', async () => {
    const db = createDeliverInboxMemoryDb({ users: { uid_caller: { role: 'user' }, uid_target: { role: 'user' } } });
    const consoleImpl = makeConsole();
    const callable = loadDeliverToInbox(db, consoleImpl);
    await expect(callable.handler({ auth: { uid: 'uid_caller' }, data: {
      message: message({ source: undefined }), targetUid: 'uid_target',
    } })).resolves.toEqual({ success: true, delivered: 1 });
    expect(db.appliedWrites).toHaveLength(1);
    expect(db.appliedWrites[0].path).toBe(inboxPath('uid_target', 'msg_t022'));
    expect(consoleImpl.warns.some(([msg, data]) => msg === '[notificationGuards] gate triggered'
      && data.relation === 'client_unknown' && data.source === 'client:unknown')).toBe(true);
  });

  test('allow: missing target and broadcast fields delivers zero', async () => {
    const db = createDeliverInboxMemoryDb({
      users: { uid_idle: { role: 'user' } },
    });
    const callable = loadDeliverToInbox(db, makeConsole());
    const result = await callable.handler({
      auth: { uid: 'uid_idle' },
      data: {
        message: message({ id: 'msg_t022_empty', title: '空投', body: '沒有收件人' }),
      },
    });

    expect(result).toEqual({ success: true, delivered: 0 });
    expect(db.appliedWrites).toHaveLength(0);
    expect(db.commits).toHaveLength(0);
    expect(db.commitAttempts).toBe(0);
  });

  test('deny: forged team_join_request applicantUid', async () => {
    const caller = 'uid_applicant_join';
    const target = 'uid_captain_join';
    const db = joinTeamDb();
    await expectReject(
      db,
      caller,
      {
        message: teamJoinMessage(teamJoinMeta({ applicantUid: 'uid_other_applicant' })),
        targetUid: target,
      },
      'permission-denied',
      'APPLICANT_MUST_BE_CALLER',
      [caller, target, 'uid_other_applicant']
    );
  });

  test('deny: team_join_request recipient is not staff', async () => {
    const caller = 'uid_applicant_join';
    const target = 'uid_stranger_join';
    const db = joinTeamDb({ [target]: { role: 'user', name: '路人' } });
    await expectReject(
      db,
      caller,
      {
        message: teamJoinMessage(teamJoinMeta({ applicantUid: caller }), { id: 'msg_t022_join_staff' }),
        targetUid: target,
      },
      'permission-denied',
      'RECIPIENT_NOT_TEAM_STAFF',
      [caller, target]
    );
  });

  test('deny: team_join_request missing team', async () => {
    const caller = 'uid_applicant_join';
    const target = 'uid_captain_join';
    const db = createDeliverInboxMemoryDb({
      users: {
        [caller]: { role: 'user' },
        [target]: { role: 'captain' },
      },
    });
    await expectReject(
      db,
      caller,
      {
        message: teamJoinMessage(teamJoinMeta({
          applicantUid: caller,
          teamId: 'tMissing',
        }), { id: 'msg_t022_join_missing' }),
        targetUid: target,
      },
      'permission-denied',
      'TEAM_NOT_FOUND',
      [caller, target]
    );
  });

  test('deny: team_join_request approved status', async () => {
    const caller = 'uid_applicant_join';
    const target = 'uid_captain_join';
    const db = joinTeamDb();
    await expectReject(
      db,
      caller,
      {
        message: teamJoinMessage(teamJoinMeta({ applicantUid: caller }), {
          id: 'msg_t022_join_approved',
          actionStatus: 'approved',
        }),
        targetUid: target,
      },
      'invalid-argument',
      'INVALID_ACTION_STATUS',
      [caller, target]
    );
  });

  test('deny: typed message reviewerName', async () => {
    const caller = 'uid_applicant_join';
    const target = 'uid_captain_join';
    const db = joinTeamDb();
    await expectReject(
      db,
      caller,
      {
        message: teamJoinMessage(teamJoinMeta({ applicantUid: caller }), {
          id: 'msg_t022_join_reviewer',
          reviewerName: 'X',
        }),
        targetUid: target,
      },
      'invalid-argument',
      'REVIEWER_NAME_NOT_ALLOWED',
      [caller, target]
    );
  });

  test('deny: team_join_request groupId tjr_abc', async () => {
    const caller = 'uid_applicant_join';
    const target = 'uid_captain_join';
    const db = joinTeamDb();
    await expectReject(
      db,
      caller,
      {
        message: teamJoinMessage(teamJoinMeta({
          applicantUid: caller,
          groupId: 'tjr_abc',
        }), { id: 'msg_t022_join_bad_group' }),
        targetUid: target,
      },
      'invalid-argument',
      'INVALID_GROUP_ID',
      [caller, target]
    );
  });

  test('deny: unknown actionType foo_bar', async () => {
    const caller = 'uid_caller_unknown';
    const target = 'uid_target_unknown';
    const db = createDeliverInboxMemoryDb();
    await expectReject(
      db,
      caller,
      {
        message: message({
          id: 'msg_t022_foo',
          body: '未知動作',
          actionType: 'foo_bar',
          actionStatus: 'pending',
          meta: { teamId: 'tJoin' },
        }),
        targetUid: target,
      },
      'invalid-argument',
      'UNSUPPORTED_ACTION_TYPE',
      [caller, target]
    );
  });

  test('deny: actionType edu_student_apply', async () => {
    const caller = 'uid_caller_edu_apply';
    const target = 'uid_target_edu_apply';
    const db = createDeliverInboxMemoryDb();
    await expectReject(
      db,
      caller,
      {
        message: message({
          id: 'msg_t022_edu_apply',
          body: '學員申請',
          actionType: 'edu_student_apply',
          actionStatus: 'pending',
          meta: { teamId: 'teamEdu', groupId: 'grpAuto123' },
        }),
        targetUid: target,
      },
      'invalid-argument',
      'UNSUPPORTED_ACTION_TYPE',
      [caller, target]
    );
  });

  test('deny: role broadcast with team_join_request', async () => {
    const caller = 'uid_user_typed_broadcast';
    const db = createDeliverInboxMemoryDb({
      users: {
        [caller]: { role: 'user' },
        uid_admin_typed: { role: 'admin' },
        uid_super_typed: { role: 'super_admin' },
      },
      teams: {
        tJoin: { id: 'tJoin', captainUid: 'uid_captain_join', coachUids: [] },
      },
    });
    const consoleImpl = await expectReject(
      db,
      caller,
      {
        message: teamJoinMessage(teamJoinMeta({ applicantUid: caller }), { id: 'msg_t022_typed_broadcast' }),
        targetUid: null,
        targetRoles: ['admin', 'super_admin'],
        targetType: 'role',
      },
      'invalid-argument',
      'ACTION_TYPE_NOT_ALLOWED_FOR_BROADCAST',
      [caller, 'uid_admin_typed', 'uid_super_typed']
    );
    expect(JSON.stringify(consoleImpl.warns)).not.toContain('uid_captain_join');
  });

  test('deny: tournament_register_request recipient cannot manage', async () => {
    const caller = 'uid_applicant_reg';
    const target = 'uid_outsider_reg';
    const db = createDeliverInboxMemoryDb({
      users: {
        [caller]: { role: 'user' },
        [target]: { role: 'user', name: '路人' },
        uid_creator_reg: { role: 'user' },
      },
      tournaments: {
        tnReg: { id: 'tnReg', name: '週末聯賽', creatorUid: 'uid_creator_reg' },
      },
    });
    await expectReject(
      db,
      caller,
      {
        message: registerMessage(registerMeta({ applicantUid: caller })),
        targetUid: target,
      },
      'permission-denied',
      'RECIPIENT_CANNOT_MANAGE_TOURNAMENT',
      [caller, target, 'uid_creator_reg']
    );
  });

  test('deny: organizer name without creatorUid cannot receive', async () => {
    const caller = 'uid_applicant_org';
    const target = 'uid_named_organizer';
    const db = createDeliverInboxMemoryDb({
      users: {
        [caller]: { role: 'user', name: '申請人' },
        [target]: { role: 'user', name: '主辦人甲' },
      },
      tournaments: {
        tnOrgOnly: { id: 'tnOrgOnly', name: '舊制賽事', organizer: '主辦人甲' },
      },
    });
    await expectReject(
      db,
      caller,
      {
        message: registerMessage(registerMeta({
          tournamentId: 'tnOrgOnly',
          tournamentName: '舊制賽事',
          applicantUid: caller,
          applicantName: '申請人',
        })),
        targetUid: target,
      },
      'permission-denied',
      'RECIPIENT_CANNOT_MANAGE_TOURNAMENT',
      [caller, target]
    );
  });

  test('deny: friendly pending caller is not requestedByUid', async () => {
    const caller = 'uid_not_applicant_pend';
    const target = 'uid_creator_pend';
    const tournament = {
      id: 'tnPendDeny',
      name: '週末友誼賽',
      hostTeamId: 'host1',
      hostTeamName: '主辦隊',
      creatorUid: target,
    };
    const meta = friendlyMeta(tournament, {
      teamId: 't9',
      teamName: '申請隊',
      applicationId: 'ta_t9',
      messageGroupId: 'tfa_tnPendDeny_t9',
      actionStatus: 'pending',
    });
    const db = createDeliverInboxMemoryDb({
      users: {
        [caller]: { role: 'user' },
        [target]: { role: 'user' },
        uid_real_applicant: { role: 'user' },
      },
      tournaments: {
        tnPendDeny: {
          ...tournament,
          applications: { ta_t9: { requestedByUid: 'uid_real_applicant' } },
        },
      },
    });
    await expectReject(
      db,
      caller,
      { message: friendlyMessage(meta, 'msg_t022_friendly_pend_deny'), targetUid: target },
      'permission-denied',
      'CALLER_NOT_APPLICANT',
      [caller, target, 'uid_real_applicant']
    );
  });

  test('deny: friendly approved caller cannot manage tournament', async () => {
    const caller = 'uid_outsider_appr';
    const target = 'uid_random_appr';
    const tournament = {
      id: 'tnApprDeny',
      name: '週末友誼賽',
      hostTeamId: '',
      hostTeamName: '',
      creatorUid: 'uid_creator_appr',
    };
    const meta = friendlyMeta(tournament, {
      teamId: 't9',
      teamName: '申請隊',
      applicationId: 'ta_t9',
      messageGroupId: 'tfa_tnApprDeny_t9',
      actionStatus: 'approved',
    });
    const db = createDeliverInboxMemoryDb({
      users: {
        [caller]: { role: 'user' },
        [target]: { role: 'user' },
        uid_creator_appr: { role: 'user' },
      },
      tournaments: { tnApprDeny: tournament },
    });
    await expectReject(
      db,
      caller,
      { message: friendlyMessage(meta, 'msg_t022_friendly_appr_deny'), targetUid: target },
      'permission-denied',
      'CALLER_CANNOT_MANAGE_TOURNAMENT',
      [caller, target, 'uid_creator_appr']
    );
  });

  test('deny: friendly meta groupId', async () => {
    const caller = 'uid_creator_open';
    const target = 'uid_host_member';
    const tournament = {
      id: 'tnOpen',
      name: '週末友誼賽',
      hostTeamId: 'host1',
      hostTeamName: '主辦隊',
      creatorUid: caller,
    };
    const meta = {
      ...friendlyMeta(tournament, {
        teamId: 'host1',
        teamName: '主辦隊',
        actionStatus: 'opened',
      }),
      groupId: 'grpShouldNotBeHere',
    };
    const db = createDeliverInboxMemoryDb({
      users: {
        [caller]: { role: 'user' },
        [target]: { role: 'user' },
      },
      tournaments: { tnOpen: tournament },
    });
    await expectReject(
      db,
      caller,
      { message: friendlyMessage(meta, 'msg_t022_friendly_group'), targetUid: target },
      'invalid-argument',
      'GROUP_ID_NOT_ALLOWED',
      [caller, target]
    );
  });

  test('deny: edu_reminder groupId uses review prefix', async () => {
    const caller = 'uid_coach_edu';
    const target = 'uid_parent_edu';
    const db = createDeliverInboxMemoryDb();
    await expectReject(
      db,
      caller,
      {
        message: message({
          id: 'msg_t022_edu_bad_group',
          title: '上課提醒',
          body: '不該使用審核群組編號',
          actionType: 'edu_reminder',
          actionStatus: 'pending',
          meta: {
            teamId: 'teamEdu',
            groupId: TEAM_JOIN_GROUP,
            groupName: '週末班',
          },
        }),
        targetUid: target,
      },
      'invalid-argument',
      'INVALID_GROUP_ID',
      [caller, target]
    );
  });

  test('deny: message id contains slash', async () => {
    const caller = 'uid_caller_slash';
    const target = 'uid_target_slash';
    const db = createDeliverInboxMemoryDb();
    await expectReject(
      db,
      caller,
      {
        message: message({ id: 'msg/t022', body: '非法訊息編號' }),
        targetUid: target,
      },
      'invalid-argument',
      'INVALID_MESSAGE_ID',
      [caller, target]
    );
    expect(db.commitAttempts).toBe(0);
  });

  test('deny: existing inbox id returns already-exists and preserves read', async () => {
    const caller = 'uid_caller_exists';
    const target = 'uid_target_exists';
    const msgId = 'msg_t022_exists';
    const original = { id: msgId, read: true, body: 'original-body', title: 'old-title' };
    const db = createDeliverInboxMemoryDb({
      users: {
        [caller]: { role: 'user' },
        [target]: { role: 'user' },
      },
      inbox: {
        [target]: { [msgId]: original },
      },
    });
    const consoleImpl = makeConsole();
    const callable = loadDeliverToInbox(db, consoleImpl);
    await expect(callable.handler({
      auth: { uid: caller },
      data: {
        message: message({ id: msgId, title: '新標題', body: '想覆寫舊信' }),
        targetUid: target,
      },
    })).rejects.toMatchObject({
      code: 'already-exists',
      message: 'MESSAGE_ID_ALREADY_EXISTS',
    });

    expect(db.commitAttempts).toBe(1);
    expect(db.appliedWrites).toHaveLength(0);
    expect(db.commits).toHaveLength(0);
    expect(db.readInbox(target, msgId)).toEqual(original);
    const serialized = JSON.stringify(consoleImpl.warns);
    expect(consoleImpl.warns.length).toBeGreaterThan(0);
    expect(serialized).not.toContain(caller);
    expect(serialized).not.toContain(target);
  });

  test('deny: console.warn masks caller and recipient uids', async () => {
    const caller = 'UidCallerMaskT022';
    const target = 'UidTargetMaskT022';
    const db = createDeliverInboxMemoryDb({
      users: {
        [caller]: { role: 'user' },
        [target]: { role: 'captain' },
      },
      teams: {
        tJoin: { id: 'tJoin', name: '北區俱樂部', captainUid: 'uid_someone_else', coachUids: [] },
      },
    });
    const consoleImpl = await expectReject(
      db,
      caller,
      {
        message: teamJoinMessage(teamJoinMeta({ applicantUid: caller }), { id: 'msg_t022_mask' }),
        targetUid: target,
      },
      'permission-denied',
      'RECIPIENT_NOT_TEAM_STAFF',
      [caller, target]
    );
    expect(consoleImpl.warns.length).toBeGreaterThan(0);
    expect(JSON.stringify(consoleImpl.warns)).not.toContain('uid_someone_else');
  });

  test('deny: team_join_request team read unavailable returns internal without inbox path', async () => {
    const caller = 'uid_caller_teamread_36';
    const target = 'uid_captain_teamread_36';
    const leakedPath = 'users/uid-x/inbox';
    const db = createDeliverInboxMemoryDb({
      users: {
        [caller]: { role: 'user', name: '王小明' },
        [target]: { role: 'captain', teamId: 'tJoin' },
      },
      teams: {
        tJoin: {
          id: 'tJoin',
          name: '北區俱樂部',
          captainUid: target,
          coachUids: [],
        },
      },
      faults: {
        teamGet: Object.assign(new Error(`UNAVAILABLE ${leakedPath}`), { code: 14 }),
      },
    });
    const consoleImpl = makeConsole();
    const callable = loadDeliverToInbox(db, consoleImpl);

    await expect(callable.handler({
      auth: { uid: caller },
      data: {
        message: teamJoinMessage(teamJoinMeta({ applicantUid: caller }), { id: 'msg_t022_team_read' }),
        targetUid: target,
      },
    })).rejects.toMatchObject({
      code: 'internal',
      message: 'Failed to deliver to inbox',
    });

    expect(db.appliedWrites).toHaveLength(0);
    expect(db.commits).toHaveLength(0);
    expect(db.commitAttempts).toBe(0);
    expect(consoleImpl.errors).toEqual([
      ['[deliverToInbox] authorization lookup failed', { code: 14, broadcast: false }],
    ]);
    const serialized = JSON.stringify(consoleImpl.errors);
    expect(serialized).not.toContain(caller);
    expect(serialized).not.toContain(target);
    expect(serialized).not.toContain(leakedPath);
    expect(serialized).not.toContain('inbox');
  });

  test('deny: friendly pending application read throws and returns internal', async () => {
    const caller = 'uid_applicant_appfault_37';
    const target = 'uid_creator_appfault_37';
    const tournament = {
      id: 'tnAppFault37',
      name: '週末友誼賽',
      hostTeamId: 'host1',
      hostTeamName: '主辦隊',
      creatorUid: target,
    };
    const meta = friendlyMeta(tournament, {
      teamId: 't9',
      teamName: '申請隊',
      applicationId: 'ta_t9',
      messageGroupId: 'tfa_tnAppFault37_t9',
      actionStatus: 'pending',
    });
    const db = createDeliverInboxMemoryDb({
      users: {
        [caller]: { role: 'user', name: '申請人' },
        [target]: { role: 'user' },
      },
      tournaments: {
        tnAppFault37: {
          ...tournament,
          applications: {
            ta_t9: { requestedByUid: caller },
          },
        },
      },
      faults: {
        applicationGet: Object.assign(new Error('application snapshot failed'), { code: 14 }),
      },
    });
    const consoleImpl = makeConsole();
    const callable = loadDeliverToInbox(db, consoleImpl);

    await expect(callable.handler({
      auth: { uid: caller },
      data: { message: friendlyMessage(meta, 'msg_t022_friendly_app_fault'), targetUid: target },
    })).rejects.toMatchObject({
      code: 'internal',
      message: 'Failed to deliver to inbox',
    });

    expect(db.appliedWrites).toHaveLength(0);
    expect(db.commits).toHaveLength(0);
    expect(db.commitAttempts).toBe(0);
    expect(consoleImpl.errors).toEqual([
      ['[deliverToInbox] authorization lookup failed', { code: 14, broadcast: false }],
    ]);
  });

  test('allow: user-to-admin broadcast log omits caller uid and title', async () => {
    const caller = 'uid_caller_case38_secret';
    const title = 'SecretTitleT022Case38';
    const msgId = 'msg_t022_admin_log_38';
    const db = createDeliverInboxMemoryDb({
      users: {
        [caller]: { role: 'user', name: '一般用戶' },
        uid_admin_case38: { role: 'admin' },
        uid_super_case38: { role: 'super_admin' },
        uid_coach_case38: { role: 'coach' },
      },
    });
    const consoleImpl = makeConsole();
    const callable = loadDeliverToInbox(db, consoleImpl);
    const result = await callable.handler({
      auth: { uid: caller },
      data: {
        message: message({
          id: msgId,
          title,
          body: '通知有用戶欲申請相關權限，請至官方 LINE@ 確認訊息。',
          type: 'system',
        }),
        targetUid: null,
        targetTeamId: null,
        targetRoles: ['admin', 'super_admin'],
        targetType: 'role',
      },
    });

    expect(result).toEqual({ success: true, delivered: 2 });
    expect(db.appliedWrites.map(write => write.op)).toEqual(['set', 'set']);
    expect(consoleImpl.logs).toEqual([
      ['[deliverToInbox] user-to-admin broadcast permitted:', {
        callerRole: 'user',
        targetRoles: ['admin', 'super_admin'],
      }],
    ]);
    const serialized = JSON.stringify(consoleImpl.logs);
    expect(serialized).not.toContain(caller);
    expect(serialized).not.toContain(title);
    expect(consoleImpl.logs[0][1].callerUid).toBeUndefined();
    expect(consoleImpl.logs[0][1].messageTitle).toBeUndefined();
  });

  test('deny: edu_checkin groupId tfa_ct1_t9', async () => {
    const caller = 'uid_coach_edu_tfa39';
    const target = 'uid_parent_edu_tfa39';
    const db = createDeliverInboxMemoryDb();
    await expectReject(
      db,
      caller,
      {
        message: message({
          id: 'msg_t022_edu_tfa_group',
          title: '簽到成功',
          body: '不該使用審核群組前綴',
          actionType: 'edu_checkin',
          actionStatus: 'completed',
          meta: {
            teamId: 'teamEdu',
            groupId: 'tfa_ct1_t9',
            studentId: 'stu_1',
            studentName: '林同學',
            date: '2026-10-23',
          },
        }),
        targetUid: target,
      },
      'invalid-argument',
      'INVALID_GROUP_ID',
      [caller, target]
    );
    expect(db.commitAttempts).toBe(0);
  });

  test('deny: point-to-point commit code 14 returns internal not already-exists', async () => {
    const caller = 'uid_caller_commit40';
    const target = 'uid_target_commit40';
    const msgId = 'msg_t022_commit40';
    const leakedPath = `users/${target}/inbox/${msgId}`;
    const db = createDeliverInboxMemoryDb({
      faults: {
        commit: Object.assign(new Error(`UNAVAILABLE ${leakedPath}`), { code: 14 }),
      },
    });
    const consoleImpl = makeConsole();
    const callable = loadDeliverToInbox(db, consoleImpl);
    const rejection = await callable.handler({
      auth: { uid: caller },
      data: {
        message: message({
          id: msgId,
          title: '一般通知',
          body: 'commit 應該失敗',
        }),
        targetUid: target,
      },
    }).catch(err => err);

    expect(rejection).toMatchObject({
      code: 'internal',
      message: 'Failed to deliver to inbox',
    });
    expect(rejection.code).not.toBe('already-exists');
    expect(JSON.stringify(consoleImpl.warns)).not.toContain('already exists');
    expect(db.appliedWrites).toHaveLength(0);
    expect(db.commits).toHaveLength(0);
    expect(db.commitAttempts).toBe(1);
    expect(consoleImpl.errors).toEqual([
      ['[deliverToInbox] delivery failed', { code: 14, broadcast: false }],
    ]);
    const serialized = JSON.stringify(consoleImpl.errors);
    expect(serialized).not.toContain(caller);
    expect(serialized).not.toContain(target);
    expect(serialized).not.toContain(leakedPath);
    expect(serialized).not.toContain('inbox');
  });

  test('allow: untyped message array meta writes null and logs sanitized relation', async () => {
    const caller = 'uid_caller_metarray_41';
    const target = 'uid_target_metarray_41';
    const db = createDeliverInboxMemoryDb();
    const consoleImpl = makeConsole();
    const callable = loadDeliverToInbox(db, consoleImpl);
    const result = await callable.handler({
      auth: { uid: caller },
      data: {
        message: message({
          id: 'msg_t022_meta_array',
          title: '一般通知',
          body: 'meta 是陣列',
          meta: ['x'],
        }),
        targetUid: target,
      },
    });

    expect(result).toEqual({ success: true, delivered: 1 });
    const written = expectSingleCreate(db, target, 'msg_t022_meta_array');
    expect(written.actionType).toBeNull();
    expect(written.actionStatus).toBeNull();
    expect(written.reviewerName).toBeNull();
    expect(written.meta).toBeNull();
    expect(consoleImpl.warns).toHaveLength(2);
    expect(consoleImpl.warns[1]).toEqual(['[notificationGuards] gate triggered', expect.objectContaining({
      relation: 'client_unknown', source: 'client:unknown', reason: 'client_unknown',
    })]);
    expect(consoleImpl.warns[0]).toEqual([
      '[deliverToInbox] stripped review fields from untyped message',
      { stripped: ['meta'], broadcast: false },
    ]);
  });

  test('deny: tournament_register_request forged applicantUid', async () => {
    const caller = 'uid_caller_reg42';
    const applicant = 'uid_applicant_b_reg42';
    const target = 'uid_creator_reg42';
    const meta = registerMeta({
      applicantUid: applicant,
      tournamentId: 'tnReg42',
    });
    const db = createDeliverInboxMemoryDb({
      users: {
        [caller]: { role: 'user', name: '呼叫者A' },
        [applicant]: { role: 'user', name: '申請人B' },
        [target]: { role: 'user', name: '主辦人' },
      },
      tournaments: {
        tnReg42: { id: 'tnReg42', name: '週末聯賽', creatorUid: target },
      },
    });
    await expectReject(
      db,
      caller,
      {
        message: registerMessage(meta),
        targetUid: target,
      },
      'permission-denied',
      'APPLICANT_MUST_BE_CALLER',
      [caller, applicant, target]
    );
    expect(db.commitAttempts).toBe(0);
  });

  test('deny: tournament_register_request approved status', async () => {
    const caller = 'uid_applicant_reg43';
    const target = 'uid_creator_reg43';
    const meta = registerMeta({
      applicantUid: caller,
      tournamentId: 'tnReg43',
    });
    const db = createDeliverInboxMemoryDb({
      users: {
        [caller]: { role: 'user', name: '陳申請' },
        [target]: { role: 'user', name: '主辦人' },
      },
      tournaments: {
        tnReg43: { id: 'tnReg43', name: '週末聯賽', creatorUid: target },
      },
    });
    await expectReject(
      db,
      caller,
      {
        message: {
          ...registerMessage(meta),
          actionStatus: 'approved',
        },
        targetUid: target,
      },
      'invalid-argument',
      'INVALID_ACTION_STATUS',
      [caller, target]
    );
    expect(db.commitAttempts).toBe(0);
  });
});

describe('team reservation auto release schedule contract', () => {
  // 團隊預留自動釋出（計畫 v2.1 批 1）：行為測試在 team-reservation-release.test.js，這裡釘排程規格與接線。
  test('releaseTeamReservations runs every 5 minutes in asia-east1 with isolated limits', () => {
    const source = readCloudFunctionSource('releaseTeamReservations');
    expect(source).toContain('exports.releaseTeamReservations = onSchedule(');
    expect(source).toContain('region: "asia-east1"');
    expect(source).toContain('schedule: "*/5 * * * *"');
    expect(source).toContain('timeZone: "Asia/Taipei"');
    expect(source).toContain('timeoutSeconds: 120');
    expect(source).toContain('memory: "512MiB"');
    expect(source).toContain('maxInstances: 1');
    expect(source).toContain('createReleaseTeamReservationsHandler({');
    ['rebuildOccupancy', 'promoteWaitlistForAvailableSeats', 'parseEventStartDateInTaipei',
      'isCourseLinkedEventData', 'findActivityRecordForRegistration', 'settleBestEffortPostCommitOps']
      .forEach((name) => expect(source).toContain(`    ${name},`));
  });

  test('release module scans open/full only, re-checks inside the transaction, and caps each run', () => {
    const moduleSource = fs.readFileSync(
      path.join(__dirname, '..', '..', 'functions', 'team-reservation-release.js'),
      'utf8'
    ).replace(/\r\n/g, '\n');
    expect(moduleSource).toContain('const RELEASE_SCAN_STATUSES = Object.freeze(["open", "full"]);');
    expect(moduleSource).toContain('const RELEASE_MAX_EVENTS_PER_RUN = 20;');
    expect(moduleSource).toContain('.where("status", "in", [...RELEASE_SCAN_STATUSES])');
    expect(moduleSource).toContain('const timing = evaluateReleaseTiming(ed, txNowMs, deps);');
    expect(moduleSource).toContain('type: "team_reservation_auto_release"');
    expect(moduleSource).not.toContain('parseEventStartDateInTaipei = ');
  });
});

describe('event comment notify trigger contract', () => {
  // 活動留言通知（計畫 v3 批 1）：行為測試在 event-comment-notify.test.js，這裡釘觸發器規格、接線與 forced 前綴。
  test('onEventCommentCreated listens to new comments only, in asia-east1, without retry', () => {
    const source = readCloudFunctionSource('onEventCommentCreated');
    expect(source).toContain('exports.onEventCommentCreated = onDocumentCreated(');
    expect(source).toContain('document: "events/{eventId}/comments/{commentId}"');
    expect(source).not.toContain('replies');
    expect(source).toContain('region: "asia-east1"');
    expect(source).toContain('memory: "256MiB"');
    expect(source).toContain('timeoutSeconds: 60');
    expect(source).toContain('retry: false');
    expect(source).toContain('createOnEventCommentCreatedHandler({');
    ['db', 'FieldValue', 'logger', 'enqueueLineFromServer', 'resolveLineNotificationRecipient',
      'parseEventEndDateInTaipei', 'getAuthUidFromUserDoc', 'maskUid']
      .forEach((name) => expect(source).toContain(`    ${name},`));
  });

  test('event_comment: is the only comment-related forced prefix and stays out of toggle keys', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', '..', 'functions', 'index.js'), 'utf8')
      .replace(/\r\n/g, '\n');
    const start = source.indexOf('const LINE_NOTIFICATION_FORCED_SOURCES = Object.freeze([');
    const block = source.slice(start, source.indexOf(']);', start));
    expect(block).toContain('  "event_comment:",');
    expect(block).not.toContain('"target:');
    const toggleStart = source.indexOf('const LINE_NOTIFICATION_TOGGLE_ALLOWED_KEYS = new Set([');
    expect(source.slice(toggleStart, source.indexOf(']);', toggleStart))).not.toContain('event_comment');
  });
});

describe('cold-start batch 1(a): lazy Storage admin contract', () => {
  // 冷啟動計畫批 1(a)：Storage 實例改第一次使用時才建立（行為測試在 storage-admin-lazy.test.js）。
  const readIndexSource = () => fs.readFileSync(path.join(__dirname, '..', '..', 'functions', 'index.js'), 'utf8')
    .replace(/\r\n/g, '\n');

  test('getStorage() is only called inside getStorageAdmin(), never at module top level', () => {
    const source = readIndexSource();
    expect(source).toContain('const { getStorage } = require("firebase-admin/storage");');
    // 雙引號字串與 // 註解換成等長空白再比對（位置不變），避免 log 文字與註解誤判成呼叫。
    const code = source.replace(/"(?:[^"\\\n]|\\.)*"|\/\/[^\n]*/g, (m) => ' '.repeat(m.length));
    const getterStart = code.indexOf('\nfunction getStorageAdmin() {\n');
    expect(getterStart).toBeGreaterThanOrEqual(0);
    const getterEnd = code.indexOf('\n}\n', getterStart + 1);
    const callSites = [...code.matchAll(/\bgetStorage\s*\(/g)].map((m) => m.index);
    expect(callSites).toHaveLength(1);
    expect(callSites[0]).toBeGreaterThan(getterStart);
    expect(callSites[0]).toBeLessThan(getterEnd);
    expect(code).not.toMatch(/^(?:const|let|var)\s+\w+\s*=\s*getStorage\s*\(/m);
    // 舊的頂層常數名不得再被直接使用（只允許 getter 內部的 _storageAdmin）。
    expect(code).not.toMatch(/(?<![\w$])storageAdmin\b/);
  });

  test('getStorageAdmin() logs structured error and rethrows when Storage cannot be created', () => {
    const source = readIndexSource();
    const getter = source.slice(
      source.indexOf('\nfunction getStorageAdmin() {\n'),
      source.indexOf('\n}\n', source.indexOf('\nfunction getStorageAdmin() {\n') + 1),
    );
    expect(getter).toContain('logger.error("[getStorageAdmin] getStorage() failed", {');
    expect(getter).toContain('throw err;');
    expect(readCloudFunctionSource('commitSecondaryIdentityAvatar')).toContain('const file = getStorageAdmin()');
  });

  test('CHANGE_WATCH_FUNCTION_OPTIONS default memory is 256MiB and all four watchers still pin 256MiB', () => {
    const block = readSourceBetween('const CHANGE_WATCH_FUNCTION_OPTIONS = Object.freeze({', '});');
    expect(block).toContain('memory: "256MiB"');
    expect(block).not.toContain('128MiB');
    expect(block).toContain('region: "asia-east1"');
    expect(block).toContain('cpu: "gcf_gen1"');
    ['watchUsersChanges', 'watchEventsChanges', 'watchRegistrationsChanges', 'watchAttendanceChanges']
      .forEach((name) => {
        const fnSource = readCloudFunctionSource(name);
        expect(fnSource).toContain('...CHANGE_WATCH_FUNCTION_OPTIONS,');
        expect(fnSource).toContain('memory: "256MiB"');
      });
  });
});

// ===========================================================================
// SC-2：分享 OG 中繼頁改前快照（爬蟲、查無活動的真人、隊伍版必須逐位元組不變）
// ===========================================================================
describe('share OG 中繼頁：改前快照逐位元組比對', () => {
  const { renderShareOgSnapshotCases } = require('./share-og-test-harness');
  const snapshots = require('./share-og-snapshots.json');

  test('快照情境齊全（有指定分享圖、運動公版、封面、預設、活動不存在、隊伍版）', () => {
    const names = Object.keys(snapshots.cases);
    for (const id of ['ev_share', 'ev_sport', 'ev_cover', 'ev_default', 'ev_missing']) {
      expect(names.some(name => name.startsWith(`event crawler ${id} `))).toBe(true);
    }
    expect(names).toContain('team human tm_1');
    expect(names).toContain('team crawler tm_missing');
  });

  test('目前程式的輸出與改前快照逐位元組相同', async () => {
    const rendered = await renderShareOgSnapshotCases();
    for (const [name, expected] of Object.entries(snapshots.cases)) {
      expect({ name, ...rendered[name] }).toEqual({ name, ...expected });
      expect(Buffer.from(rendered[name].body, 'utf8').equals(Buffer.from(expected.body, 'utf8'))).toBe(true);
    }
  });
});

// ===========================================================================
// SC-2 乙案：eventShareOg 真人頁依 LINE 內外分流（頁面內判斷，伺服器回同一份 HTML）
// ===========================================================================
describe('eventShareOg 真人頁 LINE 分流（SC-2 乙案）', () => {
  const {
    SHARE_OG_FIXTURE_EVENTS,
    createShareOgFakeDb,
    loadShareOgHandlers,
    createShareOgRequest,
    runShareOgHandler,
  } = require('./share-og-test-harness');

  const MINI_APP = 'https://miniapp.line.me/2009525300-AuPGQ0sh';
  const WEB = 'https://toosterx.com/events/';
  const UA = {
    lineIos: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari Line/15.19.0',
    lineAndroid: 'Mozilla/5.0 (Linux; Android 14; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0.0.0 Mobile Safari/537.36 Line/15.19.1/IAB',
    lineLiff: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Line/15.19.0 LIFF',
    iosSafari: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
    androidChrome: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
    desktopChrome: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    facebookApp: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/480.0.0.0]',
    instagram: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 350.0.0.0',
    empty: '',
    pipeline: 'Pipeline/1.0',
    lineage: 'Lineage/2',
  };
  const CRAWLER_UAS = ['facebookexternalhit/1.1', 'linespider', 'facebookexternalhit/1.1;line-poker/1.0'];
  const QUIET = { log() {}, warn() {}, error() {} };

  function load(events = SHARE_OG_FIXTURE_EVENTS, consoleImpl = QUIET) {
    return loadShareOgHandlers({ db: createShareOgFakeDb({ events }), consoleImpl });
  }

  async function render(handlers, eventId, userAgent) {
    return runShareOgHandler(
      handlers.eventShareOg,
      createShareOgRequest({ path: `/${encodeURIComponent(eventId)}`, userAgent })
    );
  }

  function inlineScripts(html) {
    return [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]);
  }

  // 在模擬瀏覽器裡實際執行頁面腳本，回傳 location.replace 收到的目標。
  function runPageScript(html, { userAgent, navigatorThrows = false, replaceThrowsOnce = false } = {}) {
    const calls = [];
    let thrown = false;
    const navigator = {};
    Object.defineProperty(navigator, 'userAgent', {
      get() {
        if (navigatorThrows) throw new Error('navigator 不可用');
        return userAgent;
      },
    });
    const location = {
      replace(url) {
        calls.push(url);
        if (replaceThrowsOnce && !thrown) {
          thrown = true;
          throw new Error('replace 失敗');
        }
      },
    };
    for (const script of inlineScripts(html)) {
      vm.runInNewContext(script, { navigator, location });
    }
    return calls;
  }

  test.each([
    ['LINE iOS', UA.lineIos, 'mini'],
    ['LINE Android IAB', UA.lineAndroid, 'mini'],
    ['LINE LIFF', UA.lineLiff, 'mini'],
    ['iOS Safari', UA.iosSafari, 'web'],
    ['Android Chrome', UA.androidChrome, 'web'],
    ['桌機 Chrome', UA.desktopChrome, 'web'],
    ['Facebook App（FBAN/FBIOS）', UA.facebookApp, 'web'],
    ['Instagram', UA.instagram, 'web'],
    ['空字串', UA.empty, 'web'],
    ['Pipeline/1.0（Line/ 前非字界不中）', UA.pipeline, 'web'],
    ['Lineage/2（Line 後不是斜線不中）', UA.lineage, 'web'],
  ])('真人 %s（UA：%s）→ %s', async (_label, userAgent, expected) => {
    const handlers = load();
    const response = await render(handlers, 'ev_cover', userAgent);
    const calls = runPageScript(response.body, { userAgent });
    expect(calls).toEqual([expected === 'mini' ? `${MINI_APP}?event=ev_cover` : `${WEB}ev_cover`]);
    expect(handlers.internals.classifyEventShareUserAgent(userAgent, false)).toBe(expected === 'mini' ? 'line' : 'other');
  });

  test.each(CRAWLER_UAS)('爬蟲 %s 不跳轉、不含腳本與 Mini App', async userAgent => {
    const handlers = load();
    const response = await render(handlers, 'ev_cover', userAgent);
    expect(inlineScripts(response.body)).toEqual([]);
    expect(response.body).not.toContain('http-equiv="refresh"');
    expect(response.body).not.toContain('miniapp.line.me');
    expect(handlers.internals.classifyEventShareUserAgent(userAgent, true)).toBe('crawler');
  });

  test('活動存在時，LINE 內外的真人拿到同一份 HTML（邊緣快取不必分鍵）', async () => {
    const handlers = load();
    const bodies = await Promise.all(
      [UA.lineIos, UA.lineAndroid, UA.iosSafari, UA.desktopChrome, UA.empty]
        .map(async userAgent => (await render(handlers, 'ev_cover', userAgent)).body)
    );
    expect(new Set(bodies).size).toBe(1);
    expect(bodies[0]).toContain(`${MINI_APP}?event=ev_cover`);
    expect(bodies[0]).toContain(`<noscript><meta http-equiv="refresh" content="0;url=${WEB}ev_cover"></noscript>`);
    expect(bodies[0].match(/http-equiv="refresh"/g)).toHaveLength(1);
    // 腳本在 <head> 最前面（charset 之後），比 OG meta 先執行
    expect(bodies[0].indexOf('<script>')).toBeLessThan(bodies[0].indexOf('<meta name="viewport"'));
  });

  test('判斷錯誤一律落網頁版：navigator 例外、replace 第一次失敗', async () => {
    const response = await render(load(), 'ev_cover', UA.lineIos);
    expect(runPageScript(response.body, { navigatorThrows: true })).toEqual([`${WEB}ev_cover`]);
    expect(runPageScript(response.body, { userAgent: UA.lineIos, replaceThrowsOnce: true })).toEqual([
      `${MINI_APP}?event=ev_cover`,
      `${WEB}ev_cover`,
    ]);
  });

  test('活動不存在或讀取失敗：不給 Mini App，真人只到首頁', async () => {
    const missing = await render(load(), 'ev_missing', UA.lineIos);
    expect(missing.body).not.toContain('miniapp.line.me');
    expect(runPageScript(missing.body, { userAgent: UA.lineIos })).toEqual(['https://toosterx.com/']);

    const brokenDb = {
      collection() {
        return {
          doc: () => ({ get: async () => { throw new Error('firestore down'); } }),
          where: () => ({ limit: () => ({ get: async () => { throw new Error('firestore down'); } }) }),
        };
      },
    };
    const handlers = loadShareOgHandlers({ db: brokenDb, consoleImpl: QUIET });
    const failed = await render(handlers, 'ev_cover', UA.lineIos);
    expect(failed.body).not.toContain('miniapp.line.me');
    expect(runPageScript(failed.body, { userAgent: UA.lineIos })).toEqual(['https://toosterx.com/']);
  });

  test('</script> 注入：eventId 含 </script><script>alert(1)</script> 時輸出安全', async () => {
    const evilId = '</script><script>alert(1)</script>';
    const handlers = load({ evil: { id: evilId, title: '注入測試' } });
    for (const userAgent of [UA.lineIos, UA.iosSafari]) {
      const response = await render(handlers, evilId, userAgent);
      expect(response.body).toContain('miniapp.line.me');
      expect(response.body).not.toContain('alert(1)</script>');
      expect(response.body).not.toContain('<script>alert');
      expect(response.body.match(/<script>/g)).toHaveLength(1);
      expect(response.body.match(/<\/script>/g)).toHaveLength(1);
      const encoded = encodeURIComponent(evilId);
      expect(runPageScript(response.body, { userAgent })).toEqual([
        userAgent === UA.lineIos ? `${MINI_APP}?event=${encoded}` : `${WEB}${encoded}`,
      ]);
    }
  });

  test('toInlineScriptJson 把 < > & 與 U+2028／U+2029 改成 Unicode 跳脫且可還原', () => {
    const { toInlineScriptJson } = load().internals;
    const raw = `</script><script>alert("1")</script>&'${String.fromCharCode(0x2028, 0x2029)}`;
    const output = toInlineScriptJson(raw);
    const bs = String.fromCharCode(92);
    expect(output).not.toMatch(/[<>&]/);
    expect(output).not.toContain(String.fromCharCode(0x2028));
    expect(output).not.toContain(String.fromCharCode(0x2029));
    expect(output).toContain(`${bs}u003c/script${bs}u003e`);
    expect(output).toContain(`${bs}u2028${bs}u2029`);
    expect(JSON.parse(output)).toBe(raw);
  });

  test('引號類 eventId：腳本仍可執行且目標正確', async () => {
    const quoteId = `a"b'c${String.fromCharCode(92)}d`;
    const handlers = load({ quote: { id: quoteId, title: '引號' } });
    const response = await render(handlers, quoteId, UA.lineAndroid);
    expect(runPageScript(response.body, { userAgent: UA.lineAndroid })).toEqual([
      `${MINI_APP}?event=${encodeURIComponent(quoteId)}`,
    ]);
  });

  test('UA 取樣記錄：只記分類與 UA 前 120 字，不記 IP／uid／query，到期後停記', () => {
    const { shouldLogEventShareUserAgent } = load().internals;
    const until = Date.parse('2026-11-20T00:00:00+08:00');
    expect(shouldLogEventShareUserAgent(until - 1)).toBe(true);
    expect(shouldLogEventShareUserAgent(until)).toBe(false);
    expect(shouldLogEventShareUserAgent(until + 86400000)).toBe(false);

    const loggerSource = readSourceBetween('function logEventShareUserAgentSample', '// SC-2 乙案');
    expect(loggerSource).not.toMatch(/\bip\b|x-forwarded|uid|query|eventId/i);

    const logs = [];
    const longUa = `${UA.lineIos} ${'x'.repeat(200)}`;
    vm.runInNewContext(`
      ${readSourceBetween('const EVENT_SHARE_LINE_USER_AGENT_RE', 'function normalizeRole')}
      ${readSourceBetween('function classifyEventShareUserAgent', '// SC-2 乙案')}
      logEventShareUserAgentSample(req, false, ${until - 1});
      logEventShareUserAgentSample(req, true, ${until - 1});
      logEventShareUserAgentSample(req, false, ${until});
    `, {
      console: { log: (...args) => logs.push(args) },
      req: createShareOgRequest({ path: '/ev_cover', query: { eventId: 'ev_cover', v: '1' }, userAgent: longUa }),
    });
    expect(logs).toHaveLength(2);
    expect(logs[0][0]).toBe('[eventShareOg] ua-sample');
    expect(Object.keys(logs[0][1]).sort()).toEqual(['kind', 'ua']);
    expect(logs[0][1]).toEqual({ kind: 'line', ua: longUa.slice(0, 120) });
    expect(logs[1][1]).toEqual({ kind: 'crawler', ua: longUa.slice(0, 120) });
    expect(JSON.stringify(logs)).not.toContain('ev_cover');
  });

  test('teamShareOg 改用 SHARE_MINI_APP_BASE_URL 常數，值不變（輸出另由改前快照逐位元組鎖住）', () => {
    const source = readSourceBetween('exports.teamShareOg', 'function setRuntimeConfigHeaders');
    expect(source).toContain('`${SHARE_MINI_APP_BASE_URL}?team=${encodedTeamId}`');
    expect(source).not.toContain('MINI_APP_ID');
    expect(readSourceBetween('const SHARE_SITE_ORIGIN', 'function normalizeRole'))
      .toContain(`const SHARE_MINI_APP_BASE_URL = "${MINI_APP}";`);
    const fnSource = fs.readFileSync(path.join(__dirname, '..', '..', 'functions', 'index.js'), 'utf8');
    expect(fnSource.match(/https:\/\/miniapp\.line\.me\//g)).toHaveLength(1);
  });
});
