// 2026-04-04: 修復 eventId 查詢 + rebuildOccupancy 去重
const {
  onDocumentCreated,
  onDocumentDeleted,
  onDocumentWritten,
  onDocumentWrittenWithAuthContext,
} = require("firebase-functions/v2/firestore");
const { onCall: rawOnCall, onRequest, HttpsError } = require("firebase-functions/v2/https");
// 3b 審查專用登入：所有 Callable 都經審查帳號入口守門；登入類七支改用 onCall.authIndependent。
// §3.2001／§3.2002：未過期審查帳號比照一般會員放行（刪帳號仍回示範），放行前讀立即開關 reviewerLogin/config.enabled（每次讀、不快取，讀不到當關閉）。
// db 在下方初始化；這個函式只在 Callable 執行時才被呼叫。
const onCall = require("./reviewer-call-guard").createReviewerCallGuard({
  onCall: rawOnCall, HttpsError, logger: require("firebase-functions/logger"),
  isReviewerEnabled: async () => {
    const snap = await db.collection("reviewerLogin").doc("config").get();
    const config = snap.exists === true ? snap.data() : null;
    return !!config && config.enabled === true;
  },
});
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { defineSecret } = require("firebase-functions/params");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue, FieldPath, Timestamp } = require("firebase-admin/firestore");
const { getAuth } = require("firebase-admin/auth");
const logger = require("firebase-functions/logger");
const { getStorage } = require("firebase-admin/storage");
const { createListUserDirectoryCallable } = require("./user-directory");
const { createMainIdentityAvatarHandler } = require("./main-identity-avatar");
const { createResetReportedProfileCallable } = require("./moderation-profile-reset");
const { createIncrementEventViewCountCallable } = require("./event-view-count");
const { createSocialActionCallable } = require("./social-graph");
const { edgeRefs, moderationConfigRef, evaluateBlock } = require("./block-edges");
const {
  createPmGroupActionCallable,
  createReactPrivateMessageCallable,
  purgeDeletedPmGroups,
  pmClientMessageId,
} = require("./pm-group");
const PM_CLIENT_MSG_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const { createRecordProfileViewCallable } = require("./profile-view-count");
const { createIssueQaTestTokenCallable } = require("./qa-test-mode");
const { createIssueReviewerTokenCallable } = require("./reviewer-login");
// 3b 乙 D1：示範活動常數（§3.2002 起審查帳號比照一般會員報名，§3.2003 起示範活動只開放審查帳號報名）
const reviewerDemo = require("./reviewer-demo-event");
const { createAutoPromoteTeamRoleCallable } = require("./team-role-promotion");
const { createRoleGraphLoader } = require("./role-hierarchy");
const { decideAdminManageUser } = require("./admin-user-authz");
const { createAdjustEventCapacityCallable } = require("./event-capacity");
const { hasEffectivePermission } = require("./team-permission");
const { createReleaseTeamReservationsHandler } = require("./team-reservation-release");
const { createOnEventCommentCreatedHandler } = require("./event-comment-notify");
const { createContentFilterSource } = require("./content-filter-words");
const { createContentGate } = require("./content-filter-gate");
const { createCheckPublicTextCallable } = require("./public-text-check");
const { createSaveModerationWordsCallable } = require("./content-filter-admin");
const {
  createContentModerator,
  createOnEventReplyCreatedHandler,
  createOnModeratedContentUpdatedHandler,
} = require("./content-filter-moderation");
const { createRestoreModeratedContentCallable } = require("./content-filter-restore");
const {
  createForceDemoteCallable, createForcePromoteCallable, createRosterRequestClaim,
} = require("./event-roster-status");
const { maskId: maskRosterId, normalizeId: normalizeTeamId, resolveTeamSnapshot, isUserCreatedTeam } = require("./team-membership-core");

const { createConfirmEventAttendanceCallable } = require("./event-attendance-confirm");
const { createRecountTeamMembersCallable } = require("./team-member-count");
const { createRemoveTeamMemberCallable } = require("./team-member-removal");
const { createSubgroupInviteCallable } = require("./subgroup-invite");
const { createReviewTeamJoinCallable } = require("./team-join-review");
// 退修 r2：deliverToInbox 判斷申請人是否已是成員，與 reviewTeamJoin 同一取法。
const { normalizeMembership } = require("./team-join-review");
const { createTeamJoinRequestDelivery } = require("./team-join-request-delivery");
const { createUserTeamCallable } = require("./user-team-create");
const { createTransferUserTeamCallable } = require("./team-transfer");
const { createUpdateMyTeamMatchDataCallable } = require("./team-self-match-data");
const { createDeleteTeamCallable } = require("./team-deletion");
const { createDeleteEventCallable } = require("./event-deletion");
const registrationGuards = require("./registration-guards");
const lateCancel = require("./late-cancel");
const registrationNotify = require("./registration-notify");
const { createNotificationGuards, NOTIFICATION_GUARD_LIMITS } = require("./notification-guards");
const { decideRelation } = require("./notification-relation-decide");
const { createRelationQueries } = require("./notification-relation-queries");
const { createRelationChecker } = require("./notification-relation-log");
const { selectEnqueuePool } = require("./notification-pool");
const { relationMode } = require("./notification-relation-enforcement");
const { maskUid } = require("./notification-fields");
const { createSubmitContactMessageCallable } = require("./contact-message");
const { createSubmitReportCallable } = require("./moderation");
const { createListReportsCallable, createResolveReportCallable } = require("./moderation-admin");
const { createLineLoginHandoffCallable } = require("./line-login-handoff");
const { createIosAppConsent, CALLABLE_OPTIONS: IOS_APP_CONSENT_OPTIONS } = require("./ios-app-consent");
const { createIosPushDevice, createListIosPushDeviceRefs } = require("./ios-push-device");
const { IOS_PUSH_CALLABLE_OPTIONS } = require("./ios-push-config");
const { createIosPushEventNotice } = require("./ios-push-event-notice");
// iPhone App 登入（LINE、Apple）：處理函式在各模組，這裡只接線。
const { parseLoginKeyring } = require("./login-keyring");
const { createIssueLoginNonceHandler, ISSUE_LOGIN_NONCE_OPTIONS } = require("./login-nonce");
const { APP_LOGIN_OPTIONS } = require("./login-session");
const { createLineAppCustomTokenHandler } = require("./line-app-login");
const { createAppleCustomTokenHandler } = require("./apple-login");
const { createSportsApiProScoreboardExports } = require("./scoreboard-sportsapipro");
const {
  createUserAttendanceStatsExports,
  rebuildUserAttendanceSummary,
  ACCOUNT_DELETION_ANON_PREFIX,
} = require("./user-attendance-stats");
const {
  addDaysKey,
  buildOpsLtvReport,
  clampDateRange,
  listDateKeys,
  msToTaipeiDateKey,
} = require("./ops-ltv-report");
const {
  buildCourseEnrollmentPayload,
  decideCoursePlanApproval,
  decideCoursePlanRegistration,
  getApprovedStudentIdSet,
  isStudentOwnedByUid,
  normalizeRequestedStudentIds,
} = require("./edu-course-enrollment-core");
// @line/bot-sdk: lazy-loaded — 只有 processLinePushQueue 使用
let _messagingApi;
function getMessagingApi() {
  if (!_messagingApi) {
    _messagingApi = require("@line/bot-sdk").messagingApi;
  }
  return _messagingApi;
}
const https = require("https");
const crypto = require("crypto");

initializeApp();
const db = getFirestore();
// 文字過濾：開關預設全關。事後處理另有生效日期下限；送出前檢查（contentFilterClientCheck）沒有。
const contentFilterSource = createContentFilterSource({ db, logger });
const contentGate = createContentGate({ source: contentFilterSource, logger });
const contentModerator = createContentModerator({ db, FieldValue, Timestamp, source: contentFilterSource, logger });
const authAdmin = getAuth();
const markLateCancelForOperator = lateCancel.createLateCancelMarker({ db, FieldValue, Timestamp, logger });
const backfillLateCancelMarks = lateCancel.createLateCancelBackfill({
  db, Timestamp, logger, findUserDoc: findUserDocByUidOrLineUserId,
});
// 2026-11-12 冷啟動批 1(a)：取代原本模組載入時就建立 Storage 實例（頂層 storageAdmin 常數）的寫法。
// 建立實例會載入 @google-cloud/storage（本機量測約佔冷啟動 require 0.14 s），117 支函式只有
// commitSecondaryIdentityAvatar 用到，改為第一次使用時才建立並重用同一實例；契約測試禁止頂層建立。
let _storageAdmin;
function getStorageAdmin() {
  if (!_storageAdmin) {
    try {
      _storageAdmin = getStorage();
    } catch (err) {
      logger.error("[getStorageAdmin] getStorage() failed", {
        code: err?.code || "",
        message: err?.message || String(err),
      });
      throw err;
    }
  }
  return _storageAdmin;
}

exports.listUserDirectory = createListUserDirectoryCallable({
  onCall,
  HttpsError,
  db,
  logger,
  resolveSearchScope: require("./member-search-scope").createMemberSearchScopeResolver({
    db, getCallerRole: getCallerRoleWithFallback, logger,
  }),
});

exports.incrementEventViewCount = createIncrementEventViewCountCallable({
  onCall,
  HttpsError,
  FieldValue,
  db,
});

// 好友／關注（2026-12-08 build-spec B）：單一 Callable，不設 minInstances。
exports.socialAction = createSocialActionCallable({
  onCall,
  HttpsError,
  db,
  FieldValue,
  Timestamp,
  logger,
});

exports.recordProfileView = createRecordProfileViewCallable({
  onCall,
  HttpsError,
  db,
});

// iPhone App 補充說明的同意紀錄：查詢、同意、撤回。App 登入寫同意紀錄也用這一個實例。
// 撤回同意時一併刪掉本人的推播裝置。
const iosAppConsent = createIosAppConsent({
  db, FieldValue, HttpsError, logger, listPushDeviceRefs: createListIosPushDeviceRefs(db),
});
exports.iosAppConsent = onCall(
  { ...IOS_APP_CONSENT_OPTIONS },
  iosAppConsent.handler,
);

// iPhone App 推播裝置：登記、解除、測試。同意紀錄在後端查（同一個實例）。
const iosPushDevice = createIosPushDevice({
  db,
  FieldValue,
  HttpsError,
  logger,
  assertIosAppConsent: iosAppConsent.assertIosAppConsent,
  getCallerRole: getCallerRoleWithFallback,
});
exports.iosPushDevice = onCall({ ...IOS_PUSH_CALLABLE_OPTIONS }, iosPushDevice.handler);

const LINE_CHANNEL_ACCESS_TOKEN = defineSecret("LINE_CHANNEL_ACCESS_TOKEN");
const NEWS_API_KEY = defineSecret("NEWS_API_KEY");
const GOOGLE_MAPS_BROWSER_API_KEY = defineSecret("GOOGLE_MAPS_BROWSER_API_KEY");
// 資料同步設定密碼：只從 Secret Manager 讀取，不再寫死預設值（2026-10-19 取代原 process.env 後備值）。
// 必須與其他 Secret 一起在檔頭宣告：exports 的 options（secrets: [...]）在載入時就會讀取，
// 宣告在使用處之後會觸發 TDZ（2026-10-20 部署分析時 migrateUidFields 報 ReferenceError，因此移到這裡）。
const DATA_SYNC_SETTINGS_PASSWORD = defineSecret("DATA_SYNC_SETTINGS_PASSWORD");
// T-024：放檔頭避免 Callable 載入時觸發 TDZ；密碼只存 Secret Manager。
// 多筆密碼格式見 qa-test-mode-core.js。
const QA_TEST_PASSWORD = defineSecret("QA_TEST_PASSWORD");
// 3b 審查專用登入：密碼只由站長本人放入 Secret Manager；格式見 reviewer-login-core.js。
const REVIEWER_LOGIN_PASSWORD = defineSecret("REVIEWER_LOGIN_PASSWORD");
// 網頁推播 W2-B：VAPID 私鑰只綁 sendWebPushFromQueue（報名核心兩支與訂閱 Callable 都不宣告）
const WEB_PUSH_VAPID_PRIVATE_KEY = defineSecret("WEB_PUSH_VAPID_PRIVATE_KEY");
// App 登入：主金鑰只綁發票券、LINE、Apple 三支登入與刪除帳號排程；Apple 登入金鑰只綁 Apple 登入與排程。
// 只在請求內讀值。
const LOGIN_KEYRING = defineSecret("LOGIN_KEYRING");
const APPLE_SIGNIN_KEY = defineSecret("APPLE_SIGNIN_KEY");
const getLoginKeyring = () => parseLoginKeyring(LOGIN_KEYRING.value());
const getAppleSigninKey = () => APPLE_SIGNIN_KEY.value();
const fetchForAppLogin = (...args) => fetch(...args);
const VALID_ROLES = new Set([
  "user",
  "coach",
  "captain",
  "venue_owner",
  "admin",
  "super_admin",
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
const ADMIN_USER_EDIT_PROFILE_PERMISSION = "admin.users.edit_profile";
const ADMIN_USER_CHANGE_ROLE_PERMISSION = "admin.users.change_role";
const ADMIN_USER_RESTRICT_PERMISSION = "admin.users.restrict";
const SECONDARY_IDENTITY_PERMISSION = "profile.secondary_identity";
const SECONDARY_IDENTITY_SETTINGS_DOC_ID = "settings";
const SECONDARY_IDENTITY_AVATAR_MAX_URL_LENGTH = 2000;
const IDENTITY_SETTINGS_TOP_LEVEL_FIELDS = new Set(["profileActiveIdentityId", "identities"]);
const IDENTITY_SETTINGS_IDENTITIES_FIELDS = new Set(["secondary"]);
const IDENTITY_SETTINGS_SECONDARY_FIELDS = new Set([
  "identityId",
  "enabled",
  "displayName",
  "displayRoleLabel",
  "isPrimary",
  "editable",
]);
const IDENTITY_ACTIVE_IDS = new Set(["main", "secondary"]);
const ADMIN_MANAGED_USER_PROFILE_FIELDS = Object.freeze([
  "region",
  "gender",
  "birthday",
  "sports",
  "phone",
  "email",
]);
const ROLE_LEVELS = Object.freeze({
  user: 0, coach: 1, captain: 2, venue_owner: 3, admin: 4, super_admin: 5,
});
// 通知發送授權強化：節流／上限／去重（見 notification-guards.js；教練以上判斷沿用 ROLE_LEVELS）
const notificationGuards = createNotificationGuards({ db, FieldValue, HttpsError, roleLevels: ROLE_LEVELS });
// 通知發送授權強化：關係檢查（決策、查詢與強制常數都在伺服器；既有 helper 以參數注入，不改其簽章）
const notificationRelationQueries = createRelationQueries({
  db,
  helpers: {
    isTeamStaffForData,
    isTournamentTeamOfficerForData,
    isEventDelegateForUid,
    isActiveRegistration,
    getEventDocByPublicId,
    canOperatePrivateEventForAccess,
    legacyHasPermission: async (role, code) => (await getRolePermissionsFromFirestore(role)).includes(code),
    // R4 通知對齊審核 Callable（2026-11-16 顧問 §3.180）：同一支 getCallerAccessContext。
    callableAccess: (ctx) => getCallerAccessContext({
      auth: {
        uid: typeof ctx?.callerUid === "string" ? ctx.callerUid.trim() : "",
        token: { role: typeof ctx?.callerRole === "string" ? ctx.callerRole : "" },
      },
    }),
  },
});
const notificationRelation = createRelationChecker({
  decide: decideRelation,
  log: notificationGuards.logRelationOutcome,
  queries: notificationRelationQueries,
});
// ⚠️ 同步規則：修改此常數時必須同步更新 js/config.js 中的同名常數 INHERENT_ROLE_PERMISSIONS
// Staff role defaults are removable; only super_admin keeps non-removable safeguards here.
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
  SECONDARY_IDENTITY_PERMISSION,
]);
const ROLE_ACTIVITY_CAPABILITY_CODES = new Set([
  "user.activity.basic_create",
  "user.activity.external_create",
  "user.activity.own_manage_entry",
  "user.activity.own_edit_basic",
  "user.activity.own_cancel",
  "user.activity.site_operate",
  "user.activity.delegate_assign",
  "user.activity.addons_use",
  "user.activity.team_create",
]);
const DEFAULT_USER_ACTIVITY_CAPABILITIES = Object.freeze([
  "user.activity.basic_create",
  "user.activity.external_create",
  "user.activity.own_manage_entry",
  "user.activity.own_edit_basic",
  "user.activity.own_cancel",
  "user.activity.site_operate",
  "user.activity.delegate_assign",
  "user.activity.team_create",
]);
const ALLOWED_AUDIT_ACTIONS = new Set([
  "login_success",
  "login_failure",
  "logout",
  "event_signup",
  "event_cancel_signup",
  "team_join_request",
  "team_join_approve",
  "team_join_reject",
  "role_change",
  "admin_user_edit",
  "course_linked_event_edit",
  "event_waitlist_promote",
  "event_waitlist_demote",
  "late_cancel_red_clear",
  "report_resolve",
]);
// 只由伺服器內部寫入，writeAuditLog 不收
const SERVER_ONLY_AUDIT_ACTIONS = new Set([
  "event_host_transfer",
  "event_cancel",
  "pm_group_owner_transfer",
  "moderation_words_update",
  "moderation_content_restore",
  "moderation_profile_reset",
  "permission_config_save",
  "permission_grant_expire",
]);
const ALLOWED_AUDIT_TARGET_TYPES = new Set([
  "system",
  "user",
  "event",
  "team",
  "message",
  "pm_group",
]);
const ALLOWED_AUDIT_RESULTS = new Set(["success", "failure"]);
const ALLOWED_AUDIT_SOURCES = new Set(["web", "liff", "system", "cloud_function"]);
const ALLOWED_AUDIT_META_KEYS = new Set([
  "eventId",
  "teamId",
  "messageId",
  "reasonCode",
  "statusFrom",
  "statusTo",
  "reason",
  "cancelledCount",
  "promotedCount",
  "earlyBird",
  "earlyBirdCost",
  "pointsSpent",
  "refundPolicy",
  "refundedCount",
  "refundedPoints",
  "appliedFields",
  "demotedCount",
  "registrationId",
  "courseStudentId",
  "qaAgentId",
  "qaPersona",
  "ipHash",
  // 3b 審查專用登入：稽核要記是哪個審查帳號名（設計書 1.3 第 10 步）
  "reviewerAgentId",
  // 3c 檢舉處理稽核：只記對象雜湊 id 與處理結果
  "reportTargetId",
  // 文字過濾：詞庫更新與還原只記級別、版本與數量
  "level",
  "version",
  "addedCount",
  "removedCount",
  "outcome",
  // 刪除帳號站長取消（卡 F，顧問 §3.1765）：稽核 meta 記操作者與取消時間
  "actorUid",
  "cancelledAt",
  // 刪除帳號移交稽核
  "caseId",
  "groupId",
  // 刪除帳號站長續跑（卡 G，顧問 §3.1771）：稽核 meta 記續跑時間與續跑的游標
  "resumedAt",
  "resumeCursor",
]);
const AUDIT_RETENTION_DAYS = 180;
const LOGIN_FAILURE_AUDIT_DEDUPE_WINDOW_MS = 60 * 1000;
const CHANGE_WATCH_RETENTION_DAYS = 180;
const PM_AUDIT_RETENTION_DAYS = 180;
const PM_MAX_BODY_LENGTH = 300;
const PM_MESSAGE_LIMIT = 50;
const PM_THREAD_LIMIT = 50;
const PM_DAILY_LIMIT_PER_UID = 100;
const PM_DAILY_LIMIT_PER_PEER = 30;
const PM_SETTINGS_DOC_ID = "privateMessage";
const PM_DEFAULT_SETTINGS = Object.freeze({
  allowUserToUserPm: false,
});

// Registration ops monitor settings.
const OPS_MONITOR_COLLECTION = "opsMonitorState";
const OPS_MONITOR_CONFIG_COLLECTION = "opsMonitorConfig";
const REGISTRATION_CALLABLE_HEALTH_DOC_ID = "registrationCallableHealth";
const REGISTRATION_SYNTHETIC_SMOKE_DOC_ID = "registrationSyntheticSmoke";
const REGISTRATION_CALLABLE_NAMES = Object.freeze([
  "registerForEvent",
  "cancelRegistration",
  "manageCourseLinkedRegistrationStatus",
]);
const REGISTRATION_ERROR_LOG_CONTEXTS = Object.freeze([
  "handleSignup",
  "_confirmCompanionRegister",
  "_confirmCompanionCancel",
]);
const REGISTRATION_ERROR_LOG_ACTIONS = Object.freeze([
  "event_signup_failed",
  "event_cancel_failed",
]);
// 新站（FC-B）上報的 context 是純字串，要整個相等才算，避免誤中別的字串
const REGISTRATION_ERROR_LOG_EXACT_CONTEXTS = new Set(["register-unknown", "cancel-unknown"]);
const REGISTRATION_IGNORED_ERROR_CODES = new Set([
  "PROFILE_INCOMPLETE",
  "ALREADY_REGISTERED",
  "ALREADY_CANCELLED",
  // T-087e：伺服器端報名／取消守衛（T-087）拋出的使用者可預期錯誤，不計入健康告警。
  // REQUEST_ID_CONFLICT、PARTICIPANT_NOT_ALLOWED 代表前端異常或濫用，刻意保留計入。
  "EVENT_STARTED",
  "EVENT_UNAVAILABLE",
  "AGE_RESTRICTED",
  "BIRTHDAY_REQUIRED",
  "GENDER_RESTRICTED",
  "TEAM_RESTRICTED",
]);
const REGISTRATION_MONITOR_DEFAULTS = Object.freeze({
  enabled: true,
  windowMinutes: 15,
  threshold: 3,
  cooldownMinutes: 60,
  maxSampleSize: 500,
});
const REGISTRATION_SMOKE_DEFAULTS = Object.freeze({
  enabled: false,
  mode: "dry_run",
  eventId: "",
  smokeUid: "",
});
const COURSE_LINK_SOURCE_EDU_LESSON = "eduCourseLesson";
const COURSE_LINK_STATE_CREATED_BY_COURSE = "created_by_course";
const COURSE_LINK_STATE_PRIORITY_OVERLAY = "priority_overlay";
const COURSE_LINK_MANAGEMENT_DOC_ID = "courseLink";
const EDU_COURSE_ROSTER_SYNC_FUNCTION_OPTIONS = Object.freeze({
  region: "asia-east1",
  timeoutSeconds: 60,
  memory: "256MiB",
  maxInstances: 2,
});
const EDU_COURSE_ROSTER_SYNC_TRIGGER_OPTIONS = Object.freeze({
  ...EDU_COURSE_ROSTER_SYNC_FUNCTION_OPTIONS,
  retry: true,
});
const EDU_COURSE_ROSTER_SYNC_MAX_SESSIONS = 160;
// ── 翻譯配額設定（調整上限只需改這裡，重新 deploy 即可）──
const TRANSLATE_QUOTA = Object.freeze({
  MONTHLY_CHAR_LIMIT: 5_000_000,   // 每月上限字元數（500 萬）
  WARNING_THRESHOLD:  0.8,          // 警告閾值（80%）
});
// 2026-11-12 冷啟動批 1(a)：memory 128MiB→256MiB。四個使用處（watchUsers／Events／Registrations／AttendanceChanges）
// 早已各自覆寫 256MiB，128MiB 是死設定（冷啟動載入 index.js 即貼上限會 OOM）；改預設不改變任何已部署設定。
const CHANGE_WATCH_FUNCTION_OPTIONS = Object.freeze({
  region: "asia-east1",
  timeoutSeconds: 15,
  memory: "256MiB",
  cpu: "gcf_gen1",
  maxInstances: 2,
});
const CHANGE_WATCH_ROLE_CACHE_TTL_MS = 5 * 60 * 1000;
const CHANGE_WATCH_EVENT_CACHE_TTL_MS = 5 * 60 * 1000;
const CHANGE_WATCH_TRUSTED_ROLES = new Set([
  "coach",
  "captain",
  "venue_owner",
  "admin",
  "super_admin",
]);
const CHANGE_WATCH_SYSTEM_ACTOR_TYPES = new Set([
  "service_account",
  "system",
]);
const CHANGE_WATCH_USER_SAFE_PROFILE_FIELDS = new Set([
  "displayName",
  "photoURL",
  "pictureUrl",
  "phone",
  "email",
  "updatedAt",
  "gender",
  "birthday",
  "region",
  "sports",
  "favorites",
  "socialLinks",
  "titleBig",
  "titleNormal",
  "lineNotify",
  "companions",
]);
const CHANGE_WATCH_USER_SAFE_LOGIN_FIELDS = new Set([
  "displayName",
  "pictureUrl",
  "lastLogin",
]);
const CHANGE_WATCH_USER_TEAM_FIELDS = new Set([
  "teamId",
  "teamName",
  "teamIds",
  "teamNames",
  "updatedAt",
  // club-joined-at：加入日期與會籍同一次寫入（reviewTeamJoin／createUserTeam 寫、removeTeamMember／deleteTeam 刪），
  // 列入同組，Functions 的正常入隊／移除才會照舊略過不記；client 寫不進此欄（Rules 白名單）。
  "teamJoinedAtByTeam",
]);
const CHANGE_WATCH_USER_PRIVILEGE_FIELDS = new Set([
  "role",
  "manualRole",
  "claims",
  "exp",
  "level",
  "isAdmin",
]);
const CHANGE_WATCH_EVENT_SIGNUP_FIELDS = new Set([
  "status",
  "current",
  "realCurrent",
  "waitlist",
  "participants",
  "waitlistNames",
  "participantsWithUid",
  "waitlistWithUid",
  "teamReservationSummaries",
  "schemaVersion",
  "updatedAt",
]);
const CHANGE_WATCH_EVENT_OWNER_FIELDS = new Set([
  "ownerUid",
  "creatorUid",
  "captainUid",
]);
const CHANGE_WATCH_EVENT_CAPACITY_FIELDS = new Set([
  "max",
]);
const CHANGE_WATCH_MAX_NORMAL_SIGNUP_DELTA = 6;
const CHANGE_WATCH_REGISTRATION_IDENTITY_FIELDS = new Set([
  "eventId",
  "userId",
  "uid",
  "promotionOrder",
  "participantType",
  "companionId",
  "companionName",
]);
const CHANGE_WATCH_REGISTRATION_STATUS_FIELDS = new Set([
  "status",
  "cancelledAt",
  "updatedAt",
]);
const CHANGE_WATCH_ATTENDANCE_IDENTITY_FIELDS = new Set([
  "eventId",
  "uid",
]);
const CHANGE_WATCH_ATTENDANCE_STATUS_FIELDS = new Set([
  "status",
  "checkOutTime",
  "removedAt",
  "removedByUid",
  "updatedAt",
]);
const changeWatchRoleCache = new Map();
const changeWatchEventOwnerCache = new Map();
const ALLOWED_LINE_NOTIFICATION_CATEGORIES = new Set([
  "system",
  "activity",
  "tournament",
  "private",
]);
const LINE_NOTIFICATION_FORCED_SOURCES = Object.freeze([
  "template:waitlist_promoted",
  "template:event_cancelled",
  "template:event_changed",
  // 角色申請通知：用戶主動觸發、管理員需即時處理、繞過 category toggle
  "template:role_application",
  // 活動留言通知（計畫 v3 §3.29）：只跳過全站 notificationToggles；個人 settings.activity 與留言類每日上限照常，
  // 全站開關改由 eventCommentNotify/_config 承擔（fail-closed）
  "event_comment:",
]);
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
const DEFAULT_NOTIFICATION_TEMPLATES = Object.freeze([
  {
    key: "welcome",
    title: "歡迎加入 SportHub！",
    body: "嗨 {userName}，歡迎加入 SportHub 平台！\n\n您可以在這裡瀏覽並報名各類足球活動、加入俱樂部、參與聯賽。\n祝您使用愉快！",
  },
  {
    key: "signup_success",
    title: "報名成功通知",
    body: "您已成功報名以下活動：\n\n活動名稱：{eventName}\n活動時間：{date}\n活動地點：{location}\n報名狀態：{status}\n\n請準時出席，如需取消請提前至活動頁面操作。",
  },
  {
    key: "cancel_signup",
    title: "取消報名通知",
    body: "{status}。\n\n活動名稱：{eventName}\n活動時間：{date}\n活動地點：{location}\n\n如需再次參加，可回到活動頁重新報名。",
  },
  {
    key: "waitlist_promoted",
    title: "候補遞補通知",
    body: "恭喜！由於有人取消報名，您已從候補名單自動遞補為正式參加者。\n\n活動名稱：{eventName}\n活動時間：{date}\n活動地點：{location}\n\n請準時出席！",
  },
  {
    key: "waitlist_demoted",
    title: "候補降級通知",
    body: "因活動名額調整，您目前已改為候補狀態。\n\n活動名稱：{eventName}\n活動時間：{date}\n活動地點：{location}\n\n若後續有名額釋出，系統會再通知您。",
  },
  {
    key: "event_cancelled",
    title: "活動取消通知",
    body: "很抱歉通知您，以下活動因故取消：\n\n活動名稱：{eventName}\n原定時間：{date}\n原定地點：{location}\n\n如您已繳費，費用將於 3 個工作天內退還。造成不便深感抱歉。",
  },
  {
    key: "role_upgrade",
    title: "身份變更通知",
    body: "恭喜 {userName}！您的身份已變更為「{roleName}」。\n\n新身份可能帶來新的權限與功能，請至個人資料頁面查看詳情。\n感謝您對社群的貢獻！",
  },
  {
    key: "event_changed",
    title: "活動變更通知",
    body: "您報名的活動資訊有所變更，請留意：\n\n活動名稱：{eventName}\n活動時間：{date}\n活動地點：{location}\n\n如因變更需要取消報名，請至活動頁面操作。",
  },
  {
    key: "event_relisted",
    title: "活動重新上架通知",
    body: "您先前報名的活動已重新上架：\n\n活動名稱：{eventName}\n活動時間：{date}\n活動地點：{location}\n\n您的報名資格仍然保留，請留意活動時間。",
  },
  {
    key: "tournament_friendly_host_opened",
    title: "友誼賽已建立",
    body: "主辦俱樂部「{hostTeamName}」已開啟友誼賽「{tournamentName}」。\n\n報名截止：{regEnd}\n\n若您為主辦俱樂部成員，現在可前往賽事頁的俱樂部頁籤點選參賽。",
  },
  {
    key: "tournament_friendly_team_apply_host",
    title: "有新俱樂部申請參賽",
    body: "俱樂部「{teamName}」已申請參加「{tournamentName}」。\n申請人：{applicantName}\n\n請前往賽事詳細頁進行審核。",
  },
  {
    key: "tournament_friendly_team_approved_applicant",
    title: "俱樂部申請已通過",
    body: "恭喜！您代表「{teamName}」申請參加「{tournamentName}」已通過審核。\n審核人：{reviewerName}\n\n隊員現在可加入該隊參賽名單。",
  },
  {
    key: "tournament_friendly_team_rejected_applicant",
    title: "俱樂部申請結果通知",
    body: "很抱歉，您代表「{teamName}」申請參加「{tournamentName}」未獲通過。\n審核人：{reviewerName}\n\n如有疑問請聯繫主辦方。",
  },
  {
    key: "tournament_friendly_team_approved_broadcast",
    title: "俱樂部已可加入名單",
    body: "俱樂部「{teamName}」已通過「{tournamentName}」參賽審核。\n\n若您是該隊成員，現在可前往賽事頁的俱樂部頁籤點選參賽。",
  },
]);
const SHARE_SITE_ORIGIN = "https://toosterx.com";
const OG_ASSET_VERSION = "20260707";
const EVENT_SHARE_URL_VERSION = OG_ASSET_VERSION;
const DEFAULT_SHARE_OG_IMAGE = `${SHARE_SITE_ORIGIN}/assets/og/default.png?v=${OG_ASSET_VERSION}`;
const DEFAULT_TEAM_SHARE_OG_IMAGE = DEFAULT_SHARE_OG_IMAGE;
const DEFAULT_EVENT_SHARE_OG_IMAGE = DEFAULT_SHARE_OG_IMAGE;
const EVENT_SPORT_SHARE_OG_IMAGES = Object.freeze({
  football: `${SHARE_SITE_ORIGIN}/assets/og/sports/football.jpg?v=${OG_ASSET_VERSION}`,
  basketball: `${SHARE_SITE_ORIGIN}/assets/og/sports/basketball.jpg?v=${OG_ASSET_VERSION}`,
  pickleball: `${SHARE_SITE_ORIGIN}/assets/og/sports/pickleball.jpg?v=${OG_ASSET_VERSION}`,
  dodgeball: `${SHARE_SITE_ORIGIN}/assets/og/sports/dodgeball.jpg?v=${OG_ASSET_VERSION}`,
});
const OG_CRAWLER_USER_AGENT_RE = /(facebookexternalhit|facebot|twitterbot|linkedinbot|slackbot|telegrambot|discordbot|whatsapp|pinterest|skypeuripreview|linespider|googlebot|google-inspectiontool|applebot|embedly|quora link preview|outbrain|vkshare|tumblr|threads)/i;
// LINE Mini App 分享基底：Functions 內唯一出處（R-SHARE-001／R-SHARE-010），值與前端 MINI_APP_BASE_URL 相同。
const SHARE_MINI_APP_BASE_URL = "https://miniapp.line.me/2009525300-AuPGQ0sh";
// LINE App 內建瀏覽器判斷，與 FC-B event-share.ts 相同；只用於 event-share 真人頁的頁面內分流與 UA 分類記錄。
const EVENT_SHARE_LINE_USER_AGENT_RE = /\bLine\//i;
// SC-2 UA 取樣：只記分類＋UA 前 120 字（不記 IP／uid／query／eventId），預計 2026-11-13 部署、記 7 天，
// 到 2026-11-20 00:00（台北）自動停記；部署日若晚於 11-13，部署前同批改成部署日＋7 天。
const EVENT_SHARE_UA_LOG_UNTIL = "2026-11-20T00:00:00+08:00";
const EVENT_SHARE_UA_LOG_UNTIL_MS = Date.parse(EVENT_SHARE_UA_LOG_UNTIL);

function normalizeRole(role) {
  if (typeof role !== "string") return "user";
  const trimmed = role.trim();
  return trimmed || "user";
}

function normalizeBuiltInRole(role) {
  const normalized = normalizeRole(role);
  return VALID_ROLES.has(normalized) ? normalized : "user";
}

function normalizePermissionCode(code) {
  if (typeof code !== "string") return "";
  const trimmed = code.trim();
  if (!trimmed || DISABLED_PERMISSION_CODES.has(trimmed)) return "";
  if (Object.prototype.hasOwnProperty.call(LEGACY_PERMISSION_CODE_REPLACEMENTS, trimmed)) {
    return LEGACY_PERMISSION_CODE_REPLACEMENTS[trimmed] || "";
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
      .filter(code => typeof code === "string")
      .map(code => code.trim())
      .filter(code => code
        && normalizePermissionCode(code) === code
        && USER_PERMISSION_GRANT_ALLOWED_CODES.has(code))
  ));
}

function getDefaultRolePermissions(roleKey) {
  const safeRole = normalizeBuiltInRole(roleKey);
  if (safeRole === "user") return [];

  const roleLevel = ROLE_LEVELS[safeRole] || 0;
  const defaults = [];

  DEFAULT_ROLE_ENTRY_PERMISSION_RULES.forEach(rule => {
    if (roleLevel >= (ROLE_LEVELS[rule.minRole] || 0)) {
      defaults.push(rule.code);
    }
  });

  if (roleLevel >= ROLE_LEVELS.coach) {
    defaults.push("activity.view_noshow");
  }

  if (roleLevel >= ROLE_LEVELS.admin) {
    defaults.push(...DEFAULT_ADMIN_PERMISSION_CODES);
  }

  if (roleLevel >= ROLE_LEVELS.super_admin) {
    defaults.push("admin.notif.toggle");
  }

  return sanitizePermissionCodeList(defaults);
}

function sanitizeAdminManagedProfileUpdates(rawUpdates) {
  if (!rawUpdates || typeof rawUpdates !== "object" || Array.isArray(rawUpdates)) {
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
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (field === "birthday") {
      next[field] = trimmed ? trimmed.replace(/-/g, "/") : null;
      return;
    }
    if (field === "email") {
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

function normalizeCallableString(value, maxLength) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return "";
  return trimmed;
}

function isPlainRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function assertAllowedKeys(value, allowedKeys, message) {
  if (!isPlainRecord(value)) return;
  const hasUnexpectedKey = Object.keys(value).some((key) => !allowedKeys.has(key));
  if (hasUnexpectedKey) {
    throw new HttpsError("invalid-argument", message);
  }
}

function normalizeStorageBucketName(value) {
  const bucket = normalizeCallableString(value, 180)
    .replace(/^gs:\/\//i, "")
    .replace(/\/+$/g, "");
  if (!bucket || bucket.includes("/")) return "";
  return bucket;
}

function normalizeIdentitySettingsCommit(data) {
  const payload = isPlainRecord(data) ? data : {};
  assertAllowedKeys(payload, IDENTITY_SETTINGS_TOP_LEVEL_FIELDS, "identity settings payload invalid");

  const activeId = normalizeCallableString(payload.profileActiveIdentityId, 24);
  if (!IDENTITY_ACTIVE_IDS.has(activeId)) {
    throw new HttpsError("invalid-argument", "profileActiveIdentityId invalid");
  }

  const identities = isPlainRecord(payload.identities) ? payload.identities : {};
  assertAllowedKeys(identities, IDENTITY_SETTINGS_IDENTITIES_FIELDS, "identity settings identities invalid");

  const secondaryInput = isPlainRecord(identities.secondary) ? identities.secondary : {};
  assertAllowedKeys(secondaryInput, IDENTITY_SETTINGS_SECONDARY_FIELDS, "secondary identity settings invalid");

  const enabled = secondaryInput.enabled === true;
  const displayName = normalizeCallableString(secondaryInput.displayName, 40);
  if (enabled && !displayName) {
    throw new HttpsError("invalid-argument", "secondary displayName required");
  }
  if (activeId === "secondary" && !enabled) {
    throw new HttpsError("failed-precondition", "secondary identity must be enabled before activation");
  }

  return {
    profileActiveIdentityId: activeId,
    identities: {
      secondary: {
        identityId: "secondary",
        enabled,
        displayName: displayName || "Secondary",
        displayRoleLabel: normalizeCallableString(secondaryInput.displayRoleLabel, 40) || "User",
        isPrimary: false,
        editable: true,
        updatedAt: FieldValue.serverTimestamp(),
      },
    },
    updatedAt: FieldValue.serverTimestamp(),
  };
}

function isSecondaryIdentityAvatarStoragePathForUid(pathValue, uid) {
  const safePath = normalizeCallableString(pathValue, 512);
  const safeUid = normalizeCallableString(uid, 128);
  if (!safePath || !safeUid) return false;
  const expectedPrefix = `images/users/${safeUid}/identities/secondary/`;
  const fileName = safePath.startsWith(expectedPrefix)
    ? safePath.slice(expectedPrefix.length)
    : "";
  return !!fileName && !fileName.includes("/");
}

function isAllowedProjectStorageBucket(bucketValue) {
  const bucket = normalizeStorageBucketName(bucketValue);
  if (!bucket) return false;
  const allowList = getProjectStorageBucketAllowList();
  return allowList.size > 0 && allowList.has(bucket);
}

function isFirebaseStorageDownloadUrl(urlValue) {
  const url = normalizeCallableString(urlValue, SECONDARY_IDENTITY_AVATAR_MAX_URL_LENGTH);
  return /^https:\/\/firebasestorage\.googleapis\.com\//i.test(url)
    || /^https:\/\/storage\.googleapis\.com\//i.test(url);
}

function getProjectStorageBucketAllowList() {
  const buckets = new Set();
  const projectId = normalizeCallableString(
    process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT || "",
    128
  );
  if (projectId) {
    buckets.add(`${projectId}.appspot.com`);
    buckets.add(`${projectId}.firebasestorage.app`);
    buckets.add(`${projectId}-asia-east1`);
  }
  try {
    const config = JSON.parse(process.env.FIREBASE_CONFIG || "{}");
    const configBucket = normalizeStorageBucketName(config.storageBucket);
    if (configBucket) buckets.add(configBucket);
  } catch (_) {}
  return buckets;
}

function firebaseStorageUrlMatchesObject(urlValue, bucketValue, pathValue) {
  const url = normalizeCallableString(urlValue, SECONDARY_IDENTITY_AVATAR_MAX_URL_LENGTH);
  const expectedBucket = normalizeStorageBucketName(bucketValue);
  const expectedPath = normalizeCallableString(pathValue, 512);
  if (!url || !expectedBucket || !expectedPath) return false;

  try {
    const parsed = new URL(url);
    if (parsed.hostname === "firebasestorage.googleapis.com") {
      const parts = parsed.pathname.split("/");
      const bucketIndex = parts.indexOf("b");
      const objectIndex = parts.indexOf("o");
      if (bucketIndex < 0 || objectIndex < 0 || objectIndex <= bucketIndex) return false;
      const bucket = decodeURIComponent(parts[bucketIndex + 1] || "");
      const objectPath = decodeURIComponent(parts.slice(objectIndex + 1).join("/"));
      return bucket === expectedBucket && objectPath === expectedPath;
    }
    if (parsed.hostname === "storage.googleapis.com") {
      const parts = parsed.pathname.split("/").filter(Boolean);
      const bucket = decodeURIComponent(parts[0] || "");
      const objectPath = decodeURIComponent(parts.slice(1).join("/"));
      return bucket === expectedBucket && objectPath === expectedPath;
    }
  } catch (_) {}

  return false;
}

function normalizeSecondaryIdentityAvatarCommit(data, uid) {
  const payload = data && typeof data === "object" && !Array.isArray(data) ? data : {};
  if (payload.clear === true) {
    return { clear: true };
  }

  const avatarUrl = normalizeCallableString(payload.avatarUrl, SECONDARY_IDENTITY_AVATAR_MAX_URL_LENGTH);
  const avatarStoragePath = normalizeCallableString(payload.avatarStoragePath, 512);
  const avatarStorageBucket = normalizeStorageBucketName(payload.avatarStorageBucket);

  if (!avatarUrl || !isFirebaseStorageDownloadUrl(avatarUrl)) {
    throw new HttpsError("invalid-argument", "avatarUrl invalid");
  }
  if (!isSecondaryIdentityAvatarStoragePathForUid(avatarStoragePath, uid)) {
    throw new HttpsError("permission-denied", "avatar path must belong to caller");
  }
  if (!isAllowedProjectStorageBucket(avatarStorageBucket)) {
    throw new HttpsError("invalid-argument", "avatarStorageBucket invalid");
  }
  if (!firebaseStorageUrlMatchesObject(avatarUrl, avatarStorageBucket, avatarStoragePath)) {
    throw new HttpsError("invalid-argument", "avatarUrl does not match storage object");
  }

  return {
    clear: false,
    avatarUrl,
    avatarStoragePath,
    avatarStorageBucket,
  };
}

function buildMainPublicIdentitySnapshot(userData = {}, fallbackUid = "") {
  const displayName = sanitizeStr(userData.displayName || userData.name || fallbackUid || "User", 80);
  const avatarUrl = sanitizeStr(userData.pictureUrl || userData.photoURL || "", 1200);
  return {
    identityId: "main",
    displayName,
    avatarUrl,
  };
}

function hasAnyOwnKeys(value) {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0;
}

function getAuthErrorCode(err) {
  return err?.errorInfo?.code || err?.code || "";
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeImageUrl(rawUrl) {
  if (typeof rawUrl !== "string") return DEFAULT_TEAM_SHARE_OG_IMAGE;
  const trimmed = rawUrl.trim();
  if (!trimmed) return DEFAULT_TEAM_SHARE_OG_IMAGE;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return DEFAULT_TEAM_SHARE_OG_IMAGE;
}

function parseTeamShareId(req) {
  const rawQueryValue = req.query?.teamId;
  const queryValue = Array.isArray(rawQueryValue) ? rawQueryValue[0] : rawQueryValue;
  if (typeof queryValue === "string" && queryValue.trim()) {
    return queryValue.trim();
  }

  const parts = String(req.path || "")
    .split("/")
    .filter(Boolean);
  if (!parts.length) return "";

  const lastSegment = parts[parts.length - 1];
  try {
    return decodeURIComponent(lastSegment).trim();
  } catch (_) {
    return String(lastSegment || "").trim();
  }
}

function buildTeamShareHtml({
  ogTitle,
  ogDescription,
  ogImage,
  ogUrl,
  redirectUrl,
}) {
  const escapedTitle = escapeHtml(ogTitle);
  const escapedDescription = escapeHtml(ogDescription);
  const escapedImage = escapeHtml(ogImage);
  const escapedOgUrl = escapeHtml(ogUrl);
  const escapedRedirectUrl = escapeHtml(redirectUrl);
  const scriptRedirectUrl = JSON.stringify(redirectUrl);

  return `<!doctype html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escapedTitle}</title>
  <meta property="og:title" content="${escapedTitle}">
  <meta property="og:description" content="${escapedDescription}">
  <meta property="og:image" content="${escapedImage}">
  <meta property="og:url" content="${escapedOgUrl}">
  <meta property="og:type" content="website">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escapedTitle}">
  <meta name="twitter:description" content="${escapedDescription}">
  <meta name="twitter:image" content="${escapedImage}">
  <meta name="robots" content="noindex,nofollow">
  <meta http-equiv="refresh" content="0;url=${escapedRedirectUrl}">
</head>
<body>
  <script>
    location.replace(${scriptRedirectUrl});
  </script>
</body>
</html>`;
}

async function getTeamByShareId(teamId) {
  if (!teamId) return null;

  const directSnap = await db.collection("teams").doc(teamId).get();
  if (directSnap.exists) return directSnap.data() || {};

  const querySnap = await db.collection("teams")
    .where("id", "==", teamId)
    .limit(1)
    .get();
  if (querySnap.empty) return null;
  return querySnap.docs[0].data() || {};
}

// T-090f：非字串直接當查無；"/"、"."／".."、__x__、過長由 resolveTeamSnapshot 以 F1 同一個 normalizeId 擋下。
async function getTeamDocByTeamId(teamId) {
  const safeTeamId = typeof teamId === "string" ? teamId.trim() : "";
  if (!safeTeamId) return null;
  const doc = await resolveTeamSnapshot(db, safeTeamId, HttpsError);
  return doc ? { ref: doc.ref, docId: doc.id, data: doc.data() || {} } : null;
}

async function getTeamDocByTeamIdInTransaction(tx, teamId) {
  const safeTeamId = typeof teamId === "string" ? teamId.trim() : "";
  if (!safeTeamId) return null;
  const doc = await resolveTeamSnapshot(db, safeTeamId, HttpsError, (ref) => tx.get(ref));
  return doc ? { ref: doc.ref, docId: doc.id, data: doc.data() || {} } : null;
}

function isRoleAdminOrAbove(role) {
  const safeRole = normalizeRole(role);
  return safeRole === "admin" || safeRole === "super_admin";
}

function isTournamentTeamOfficerForData(team, uid) {
  if (!team || !uid) return false;
  const safeUid = String(uid || "").trim();
  if (!safeUid) return false;
  const leaderUids = Array.isArray(team.leaderUids)
    ? team.leaderUids.map(item => String(item || "").trim())
    : [];
  return String(team.captainUid || "").trim() === safeUid
    || String(team.creatorUid || "").trim() === safeUid
    || String(team.ownerUid || "").trim() === safeUid
    || String(team.leaderUid || "").trim() === safeUid
    || leaderUids.includes(safeUid);
}

function isTeamStaffForData(team, uid) {
  if (!team || !uid) return false;
  const safeUid = String(uid || "").trim();
  if (!safeUid) return false;
  const leaderUids = Array.isArray(team.leaderUids)
    ? team.leaderUids.map(item => String(item || "").trim())
    : (team.leaderUid ? [String(team.leaderUid || "").trim()] : []);
  const coachUids = Array.isArray(team.coachUids)
    ? team.coachUids.map(item => String(item || "").trim())
    : [];
  return String(team.captainUid || "").trim() === safeUid
    || String(team.creatorUid || "").trim() === safeUid
    || String(team.ownerUid || "").trim() === safeUid
    || String(team.leaderUid || "").trim() === safeUid
    || leaderUids.includes(safeUid)
    || coachUids.includes(safeUid);
}

function getEduCourseRosterAgentUids(plan = {}) {
  const uids = new Set();
  const addUid = (value) => {
    const safeUid = sanitizeStr(value, 128);
    if (safeUid) uids.add(safeUid);
  };
  addUid(plan.rosterAgentUid);
  addUid(plan.responsibleAgentUid);
  if (Array.isArray(plan.rosterAgentUids)) plan.rosterAgentUids.forEach(addUid);
  if (Array.isArray(plan.responsibleAgentUids)) plan.responsibleAgentUids.forEach(addUid);
  return uids;
}

function isEduCourseRosterAgentForData(plan, uid) {
  const safeUid = sanitizeStr(uid, 128);
  if (!safeUid) return false;
  return getEduCourseRosterAgentUids(plan).has(safeUid);
}

function addTeamStaffUidsToSet(targetSet, teamData = {}) {
  if (!targetSet || typeof targetSet.add !== "function") return;
  const addUid = (value) => {
    const safeValue = String(value || "").trim();
    if (safeValue) targetSet.add(safeValue);
  };
  addUid(teamData?.captainUid);
  addUid(teamData?.creatorUid);
  addUid(teamData?.ownerUid);
  addUid(teamData?.leaderUid);
  if (Array.isArray(teamData?.leaderUids)) teamData.leaderUids.forEach(addUid);
  if (Array.isArray(teamData?.coachUids)) teamData.coachUids.forEach(addUid);
}

function validateClientTournamentId(id) {
  const safeId = String(id || "").trim();
  if (!/^ct_\d+_[a-z0-9]{6,}$/i.test(safeId)) {
    throw new HttpsError("invalid-argument", "tournament.id 必須為 ct_ 格式");
  }
  return safeId;
}

// 2026-06-12 盃賽/聯賽：隊數上限依賽制分級（友誼賽維持 2-4 不變）
const TOURNAMENT_MODE_TEAM_LIMITS = {
  friendly: { min: 2, max: 4, fallback: 4 },
  cup: { min: 2, max: 32, fallback: 8 },
  league: { min: 2, max: 20, fallback: 6 },
};

function getTournamentModeFromData(tournament) {
  const raw = String(tournament?.mode || tournament?.typeCode || "").trim().toLowerCase();
  return ["friendly", "cup", "league"].includes(raw) ? raw : "friendly";
}

function sanitizeTournamentTeamLimit(value, fallback = 4, mode = "friendly") {
  const range = TOURNAMENT_MODE_TEAM_LIMITS[mode] || TOURNAMENT_MODE_TEAM_LIMITS.friendly;
  const raw = Number(value);
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(range.max, Math.max(range.min, Math.floor(raw)));
}

// 賽制設定（盃賽/聯賽）— 與前端 _sanitizeTournamentCompetitionConfig 對齊
function sanitizeTournamentCompetitionConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const num = (value, fallback, min, max) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.floor(n)));
  };
  const allowedTiebreakers = ["gd", "gf", "h2h", "wins"];
  const tiebreakers = Array.isArray(src.tiebreakers)
    ? src.tiebreakers.map(key => String(key || "").trim().toLowerCase()).filter(key => allowedTiebreakers.includes(key))
    : [];
  return {
    pointsWin: num(src.pointsWin, 3, 0, 10),
    pointsDraw: num(src.pointsDraw, 1, 0, 10),
    pointsLoss: num(src.pointsLoss, 0, 0, 10),
    doubleRound: src.doubleRound === true,
    thirdPlace: src.thirdPlace === true,
    walkoverWinScore: num(src.walkoverWinScore, 3, 0, 20),
    walkoverLoseScore: num(src.walkoverLoseScore, 0, 0, 20),
    tiebreakers: tiebreakers.length ? [...new Set(tiebreakers)] : ["gd", "gf", "h2h"],
    yellowLimit: num(src.yellowLimit, 0, 0, 20),
    maxRosterSize: num(src.maxRosterSize, 0, 0, 99),
  };
}

function getTimestampMillis(value) {
  if (!value) return NaN;
  if (typeof value.toMillis === "function") return value.toMillis();
  if (typeof value.toDate === "function") return value.toDate().getTime();
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  const raw = String(value).trim();
  const legacyTaipeiMillis = getLegacyTaipeiLocalDateTimeMillis(raw);
  if (Number.isFinite(legacyTaipeiMillis)) return legacyTaipeiMillis;
  return new Date(raw).getTime();
}

function getLegacyTaipeiLocalDateTimeMillis(value) {
  const raw = String(value || "").trim();
  if (!raw || /(?:z|[+-]\d{2}:?\d{2})$/i.test(raw)) return NaN;
  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/);
  if (!match) return NaN;
  const [, year, month, day, hour, minute, second = "0", millisecond = "0"] = match;
  const utcMillis = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
    Number(millisecond.padEnd(3, "0").slice(0, 3)),
  );
  return utcMillis - (8 * 60 * 60 * 1000);
}

function isFriendlyTournamentData(tournament) {
  const mode = String(tournament?.mode || tournament?.typeCode || "").trim().toLowerCase();
  return mode === "" || mode === "friendly";
}

// 2026-06-12：friendly / cup / league 共用同一條俱樂部報名管線
// （申請 → 審核 → 參賽名單）。報名相關 callable 一律用此判斷。
function isTeamFlowTournamentData(tournament) {
  const mode = String(tournament?.mode || tournament?.typeCode || "").trim().toLowerCase();
  return mode === "" || ["friendly", "cup", "league"].includes(mode);
}

function isTournamentRegistrationOpenForData(tournament, now = new Date()) {
  if (!tournament || tournament.ended === true) return false;
  const startMs = getTimestampMillis(tournament.regStart);
  const endMs = getTimestampMillis(tournament.regEnd);
  const nowMs = now.getTime();
  return Number.isFinite(startMs)
    && Number.isFinite(endMs)
    && startMs < endMs
    && nowMs >= startMs
    && nowMs <= endMs;
}

function isTournamentApplicationTerminalStatus(status) {
  const safeStatus = String(status || "").trim().toLowerCase();
  return safeStatus === "cancelled"
    || safeStatus === "withdrawn"
    || safeStatus === "removed"
    || safeStatus === "rejected";
}

function isTeamStaffForReservationUser(teamData = {}, userData = {}) {
  const uidCandidates = new Set();
  const addUidCandidate = (value) => {
    const safeValue = String(value || "").trim();
    if (safeValue) uidCandidates.add(safeValue);
  };
  addUidCandidate(userData?.uid);
  addUidCandidate(userData?.lineUserId);
  addUidCandidate(userData?._docId);
  addUidCandidate(userData?.docId);
  if (!uidCandidates.size) return false;

  const staffUids = [];
  const addStaffUid = (value) => {
    const safeValue = String(value || "").trim();
    if (safeValue) staffUids.push(safeValue);
  };
  addStaffUid(teamData?.captainUid);
  addStaffUid(teamData?.creatorUid);
  addStaffUid(teamData?.ownerUid);
  addStaffUid(teamData?.leaderUid);
  if (Array.isArray(teamData?.leaderUids)) teamData.leaderUids.forEach(addStaffUid);
  if (Array.isArray(teamData?.coachUids)) teamData.coachUids.forEach(addStaffUid);
  return staffUids.some((uid) => uidCandidates.has(uid));
}

function addStaffTeamIdsForReservation(ids, userData = {}, staffTeams = []) {
  if (!ids || typeof ids.add !== "function") return;
  const add = (value) => {
    const safeValue = String(value || "").trim();
    if (safeValue) ids.add(safeValue);
  };
  (Array.isArray(staffTeams) ? staffTeams : []).forEach((team) => {
    if (!isTeamStaffForReservationUser(team, userData)) return;
    add(team?.id);
    add(team?._docId);
    add(team?.docId);
    add(team?.teamId);
  });
}

function getUserTeamIdSetFromData(userData, staffTeams = []) {
  const ids = new Set();
  const add = (value) => {
    const safeValue = String(value || "").trim();
    if (safeValue) ids.add(safeValue);
  };
  if (Array.isArray(userData?.teamIds)) userData.teamIds.forEach(add);
  add(userData?.teamId);
  addStaffTeamIdsForReservation(ids, userData, staffTeams);
  return ids;
}

function teamReservationSelectionError(code) {
  return new HttpsError(
    code === "TEAM_RESERVATION_TEAM_DENIED" ? "permission-denied" : "failed-precondition",
    code
  );
}

function isUserDataInTeam(userData, teamId) {
  const safeTeamId = String(teamId || "").trim();
  return !!safeTeamId && getUserTeamIdSetFromData(userData).has(safeTeamId);
}

function getTournamentDelegateUidSet(tournament) {
  return new Set([
    ...(Array.isArray(tournament?.delegateUids)
      ? tournament.delegateUids.map(item => String(item || "").trim())
      : []),
    ...(Array.isArray(tournament?.delegates)
      ? tournament.delegates.map(item => String(item?.uid || "").trim())
      : []),
  ].filter(Boolean));
}

async function canManageTournamentDataInTransaction(tx, tournament, uid, role) {
  const safeUid = String(uid || "").trim();
  if (!safeUid) return false;
  if (isRoleAdminOrAbove(role)) return true;
  if (String(tournament?.creatorUid || "").trim() === safeUid) return true;
  if (getTournamentDelegateUidSet(tournament).has(safeUid)) return true;
  const hostTeamId = String(tournament?.hostTeamId || "").trim();
  if (!hostTeamId) return false;
  const hostTeamDoc = await getTeamDocByTeamIdInTransaction(tx, hostTeamId);
  return !!hostTeamDoc && isTournamentTeamOfficerForData(hostTeamDoc.data, safeUid);
}

function buildRegisteredTeamIdsFromEntries(entriesDocs, options = {}) {
  const removedTeamId = String(options.removedTeamId || "").trim();
  const additionalTeamId = String(options.additionalTeamId || "").trim();
  const ids = new Set();
  entriesDocs.forEach((doc) => {
    const data = doc.data() || {};
    const status = String(data.entryStatus || "").trim().toLowerCase();
    const teamId = String(data.teamId || doc.id || "").trim();
    if (!teamId || teamId === removedTeamId) return;
    if (status === "approved") ids.add(teamId);
    if (status === "host" && data.countsTowardLimit !== false) ids.add(teamId);
  });
  if (additionalTeamId && additionalTeamId !== removedTeamId) ids.add(additionalTeamId);
  return Array.from(ids);
}

function getTournamentSportTagFromData(data) {
  return String(data?.sportTag || data?.sport || "").trim();
}

function assertTournamentSportCompatible(tournament, teamData, hostTeamData = null) {
  const tournamentSport = getTournamentSportTagFromData(tournament) || getTournamentSportTagFromData(hostTeamData);
  const teamSport = getTournamentSportTagFromData(teamData);
  if (!tournamentSport) {
    throw new HttpsError("failed-precondition", "TOURNAMENT_SPORT_REQUIRED");
  }
  if (!teamSport) {
    throw new HttpsError("failed-precondition", "TEAM_SPORT_REQUIRED");
  }
  if (tournamentSport !== teamSport) {
    throw new HttpsError("failed-precondition", "TOURNAMENT_TEAM_SPORT_MISMATCH");
  }
}

function resolveTournamentStatusByTime(regStart, regEnd, now = new Date()) {
  const startMs = getTimestampMillis(regStart);
  const endMs = getTimestampMillis(regEnd);
  const nowMs = now.getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return "\u5373\u5c07\u958b\u59cb";
  if (nowMs < startMs) return "\u5373\u5c07\u958b\u59cb";
  if (nowMs >= startMs && nowMs <= endMs) return "\u5831\u540d\u4e2d";
  return "\u5df2\u622a\u6b62\u5831\u540d";
}

function normalizeTournamentPersonList(people, limit = 10) {
  if (!Array.isArray(people)) return [];
  const seen = new Set();
  return people.reduce((list, item) => {
    if (list.length >= limit) return list;
    const uid = String(item?.uid || "").trim();
    const name = String(item?.name || "").trim();
    const key = uid || (name ? `name:${name}` : "");
    if (!key || seen.has(key)) return list;
    seen.add(key);
    list.push({ uid, name });
    return list;
  }, []);
}

function normalizeTournamentDelegateList(delegates) {
  return normalizeTournamentPersonList(delegates, 10);
}

function normalizeTournamentRefereeList(referees) {
  return normalizeTournamentPersonList(referees, 10);
}

function buildServerHostEntry({ teamId, teamData, callerUid, callerName, countsTowardLimit = true }) {
  return {
    teamId,
    teamName: String(teamData?.name || teamData?.teamName || "").trim(),
    teamImage: String(teamData?.image || teamData?.teamImage || "").trim(),
    entryStatus: "host",
    countsTowardLimit: countsTowardLimit !== false,
    approvedAt: FieldValue.serverTimestamp(),
    approvedByUid: callerUid,
    approvedByName: callerName,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  };
}

function buildServerTournamentRosterMember({ uid, name, source = "" }) {
  const safeUid = String(uid || "").trim();
  const safeName = String(name || safeUid).trim();
  const safeSource = String(source || "").trim();
  const member = {
    uid: safeUid,
    name: safeName,
    joinedAt: FieldValue.serverTimestamp(),
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  };
  if (safeSource) member.source = safeSource;
  return member;
}

function buildTournamentRootForCreate({ input, tournamentId, hostTeamId, teamData, callerUid, callerName, now = new Date(), hostParticipatesAllowed = true }) {
  const allowed = {};
  [
    "name",
    "teams", "maxTeams", "teamLimit", "matches",
    "region", "sportTag", "sport", "regStart", "regEnd", "matchDates",
    "description", "image", "contentImage",
    "venues", "feeEnabled", "fee",
    "delegates", "delegateUids",
    "referees", "refereeUids",
    "hostParticipates",
    "organizer", "organizerDisplay",
    "gradient",
  ].forEach(key => {
    if (input[key] !== undefined) allowed[key] = input[key];
  });

  const delegates = normalizeTournamentDelegateList(allowed.delegates);
  const delegateUids = Array.isArray(allowed.delegateUids)
    ? allowed.delegateUids.map(item => String(item || "").trim()).filter(Boolean).slice(0, 10)
    : delegates.map(item => item.uid).filter(Boolean);
  const referees = normalizeTournamentRefereeList(allowed.referees);
  const refereeUids = Array.isArray(allowed.refereeUids)
    ? allowed.refereeUids.map(item => String(item || "").trim()).filter(Boolean).slice(0, 10)
    : referees.map(item => item.uid).filter(Boolean);
  // 2026-06-12 盃賽/聯賽：賽制 + 裁判長 + 賽制設定
  const mode = getTournamentModeFromData(input);
  const modeLabelMap = { friendly: "友誼賽", cup: "盃賽", league: "聯賽" };
  const refereeHeadInput = input.refereeHead && typeof input.refereeHead === "object" ? input.refereeHead : null;
  const refereeHeadUid = String(input.refereeHeadUid || refereeHeadInput?.uid || "").trim();
  const refereeHead = refereeHeadUid
    ? { uid: refereeHeadUid, name: String(refereeHeadInput?.name || "").trim().slice(0, 50) }
    : null;
  const competitionConfig = mode !== "friendly"
    ? sanitizeTournamentCompetitionConfig(input.competitionConfig)
    : null;
  const range = TOURNAMENT_MODE_TEAM_LIMITS[mode] || TOURNAMENT_MODE_TEAM_LIMITS.friendly;
  const teamLimit = sanitizeTournamentTeamLimit(
    input?.friendlyConfig?.teamLimit ?? input.teamLimit ?? input.maxTeams ?? input.teams,
    range.fallback,
    mode
  );
  const safeHostTeamId = String(hostTeamId || "").trim();
  const hostParticipates = hostParticipatesAllowed === true
    && !!safeHostTeamId
    && (input.hostParticipates === true || input?.friendlyConfig?.hostParticipates === true);
  const feeEnabled = typeof allowed.feeEnabled === "boolean"
    ? allowed.feeEnabled
    : Number(allowed.fee || 0) > 0;
  const fee = feeEnabled ? Math.max(0, Number(allowed.fee || 0) || 0) : 0;
  const hostTeamName = String(teamData?.name || teamData?.teamName || "").trim();
  const hostTeamImage = String(teamData?.image || teamData?.teamImage || "").trim();
  const organizerDisplay = String(allowed.organizerDisplay || "").trim()
    || [hostTeamName, callerName].filter(Boolean).join(" / ")
    || hostTeamName
    || callerName;

  const root = {
    ...allowed,
    id: tournamentId,
    name: String(input.name || "").trim(),
    type: modeLabelMap[mode] || modeLabelMap.friendly,
    typeCode: mode,
    mode,
    ...(competitionConfig ? { competitionConfig } : {}),
    refereeHead,
    refereeHeadUid,
    schemaVersion: 2,
    dataModel: "tournament_v2",
    teams: teamLimit,
    maxTeams: teamLimit,
    teamLimit,
    matches: Number(input.matches || 0) || 3,
    region: String(input.region || "").trim(),
    sportTag: String(input.sportTag || input.sport || teamData?.sportTag || teamData?.sport || "").trim(),
    regStart: String(input.regStart || "").trim(),
    regEnd: String(input.regEnd || "").trim(),
    matchDates: Array.isArray(input.matchDates) ? input.matchDates : [],
    description: String(input.description || "").trim(),
    image: typeof input.image === "string" ? input.image : null,
    contentImage: typeof input.contentImage === "string" ? input.contentImage : null,
    venues: Array.isArray(input.venues) ? input.venues : [],
    feeEnabled,
    fee,
    delegates,
    delegateUids,
    referees,
    refereeUids,
    organizer: callerName,
    creatorName: callerName,
    creatorUid: callerUid,
    hostTeamId: safeHostTeamId,
    hostTeamName,
    hostTeamImage,
    organizerDisplay,
    hostParticipates,
    registeredTeams: hostParticipates ? [safeHostTeamId] : [],
    approvedTeamCount: hostParticipates ? 1 : 0,
    friendlyConfig: {
      teamLimit,
      allowMemberSelfJoin: true,
      pendingVisibleToThirdParty: false,
      hostParticipates,
    },
    ended: false,
    status: resolveTournamentStatusByTime(input.regStart, input.regEnd, now),
    updatedAt: FieldValue.serverTimestamp(),
    createdAt: FieldValue.serverTimestamp(),
  };
  return root;
}

async function ensureAuthUser(uid) {
  try {
    return await authAdmin.getUser(uid);
  } catch (err) {
    if (getAuthErrorCode(err) !== "auth/user-not-found") throw err;
  }

  try {
    return await authAdmin.createUser({ uid });
  } catch (err) {
    if (getAuthErrorCode(err) !== "auth/uid-already-exists") throw err;
    // Race condition: another request created the user first.
    return await authAdmin.getUser(uid);
  }
}

async function findUserDocByUidOrLineUserId(uidOrDocId) {
  const directSnap = await db.collection("users").doc(uidOrDocId).get();
  if (directSnap.exists) {
    return { docId: directSnap.id, data: directSnap.data() || {} };
  }

  const uidSnap = await db.collection("users")
    .where("uid", "==", uidOrDocId)
    .limit(1)
    .get();
  if (!uidSnap.empty) {
    const doc = uidSnap.docs[0];
    return { docId: doc.id, data: doc.data() || {} };
  }

  const qSnap = await db.collection("users")
    .where("lineUserId", "==", uidOrDocId)
    .limit(1)
    .get();
  if (!qSnap.empty) {
    const doc = qSnap.docs[0];
    return { docId: doc.id, data: doc.data() || {} };
  }

  return null;
}

function isSafeEventDirectDocId(eventId) {
  return typeof eventId === "string" && /^[A-Za-z0-9_-]{1,120}$/.test(eventId);
}

async function getEventDocByPublicId(eventId) {
  if (!eventId) return null;
  if (isSafeEventDirectDocId(eventId)) {
    const directSnap = await db.collection("events").doc(eventId).get();
    if (directSnap.exists && (directSnap.data() || {}).id === eventId) return directSnap;
  }
  const snap = await db.collection("events").where("id", "==", eventId).limit(1).get();
  if (!snap.empty) return snap.docs[0];
  return null;
}

async function getEventDocByPublicIdInTransaction(transaction, eventId) {
  if (!eventId) return null;
  if (isSafeEventDirectDocId(eventId)) {
    const directSnap = await transaction.get(db.collection("events").doc(eventId));
    if (directSnap.exists && (directSnap.data() || {}).id === eventId) return directSnap;
  }
  const querySnap = await transaction.get(
    db.collection("events").where("id", "==", eventId).limit(1)
  );
  return querySnap.empty ? null : querySnap.docs[0];
}

function getAuthUidFromUserDoc(found, fallbackUid) {
  const data = found?.data || {};
  if (typeof data.uid === "string" && data.uid) return data.uid;
  if (typeof data.lineUserId === "string" && data.lineUserId) return data.lineUserId;
  if (typeof found?.docId === "string" && found.docId) return found.docId;
  return fallbackUid;
}

function getLineRecipientUidFromUserDoc(found, fallbackUid) {
  const data = found?.data || {};
  if (typeof data.lineUserId === "string" && data.lineUserId) return data.lineUserId;
  if (typeof data.uid === "string" && data.uid) return data.uid;
  if (typeof found?.docId === "string" && found.docId) return found.docId;
  return fallbackUid;
}

function getDisplayNameFromAuthRecord(userRecord, fallbackUid) {
  if (!userRecord || typeof userRecord !== "object") return fallbackUid;
  if (typeof userRecord.displayName === "string" && userRecord.displayName.trim()) {
    return userRecord.displayName.trim();
  }
  const providerName = Array.isArray(userRecord.providerData)
    ? userRecord.providerData.find(item => typeof item?.displayName === "string" && item.displayName.trim())
    : null;
  if (providerName?.displayName) {
    return providerName.displayName.trim();
  }
  return fallbackUid;
}

function isGamePlaceholderDisplayName(name) {
  return /^玩家[\w-]{2,}$/u.test(String(name || "").trim());
}

function pickGameDisplayName(candidates) {
  const names = (Array.isArray(candidates) ? candidates : [])
    .map((name) => String(name || "").trim())
    .filter(Boolean);
  return names.find((name) => !isGamePlaceholderDisplayName(name))
    || names[0]
    || "";
}

async function resolveGameDisplayName({ uid, request, inputDisplayName, fallbackPrefix = "玩家" }) {
  const rawDisplayName =
    typeof inputDisplayName === "string" ? inputDisplayName.trim() : "";
  const tokenDisplayName =
    typeof request.auth?.token?.name === "string" ? request.auth.token.name.trim() : "";

  let userData = null;
  try {
    const found = uid ? await findUserDocByUidOrLineUserId(uid) : null;
    userData = found?.data || null;
  } catch (err) {
    console.warn("[resolveGameDisplayName] user profile lookup failed", { uid, code: err?.code || err?.message });
  }

  let authDisplayName = "";
  try {
    const authUser = uid ? await authAdmin.getUser(uid) : null;
    authDisplayName = getDisplayNameFromAuthRecord(authUser, "");
  } catch (err) {
    if (getAuthErrorCode(err) !== "auth/user-not-found") {
      console.warn("[resolveGameDisplayName] auth profile lookup failed", { uid, code: err?.code || err?.message });
    }
  }

  const safeDisplayNameCandidate = pickGameDisplayName([
    userData?.displayName,
    userData?.name,
    userData?.lineDisplayName,
    tokenDisplayName,
    authDisplayName,
    rawDisplayName,
  ]) || `${fallbackPrefix}${String(uid).slice(-4)}`;
  return safeDisplayNameCandidate.slice(0, 50);
}

async function resolveAuditActorName(uidOrDocId, fallbackUid = "") {
  const safeFallback = String(fallbackUid || uidOrDocId || "").trim();
  const found = uidOrDocId ? await findUserDocByUidOrLineUserId(uidOrDocId) : null;
  const authUid = getAuthUidFromUserDoc(found, safeFallback);
  let authDisplayName = "";
  try {
    const authUser = await authAdmin.getUser(authUid);
    authDisplayName = getDisplayNameFromAuthRecord(authUser, "");
  } catch (_) {}

  return normalizeAuditText(
    found?.data?.displayName
      || found?.data?.name
      || authDisplayName
      || safeFallback,
    80
  );
}

function formatOperationLogTime(now = new Date()) {
  const { dayKey, timeKey } = getTaipeiAuditDateInfo(now);
  return `${dayKey.slice(4, 6)}/${dayKey.slice(6, 8)} ${timeKey.slice(0, 5)}`;
}

function buildOperationLogPayload({
  operator = "系統",
  type = "",
  typeName = "",
  content = "",
  now = new Date(),
}) {
  const safeNow = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  return {
    time: formatOperationLogTime(safeNow),
    operator: normalizeAuditText(operator || "系統", 80),
    type: normalizeAuditText(type, 64),
    typeName: normalizeAuditText(typeName, 80),
    content: normalizeAuditText(content, 500),
    createdAt: FieldValue.serverTimestamp(),
  };
}

async function writeOperationLog({
  operator = "系統",
  type = "",
  typeName = "",
  content = "",
  now = new Date(),
}) {
  const safeNow = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const docId = `op_${safeNow.getTime()}_${Math.random().toString(36).slice(2, 8)}`;
  const payload = buildOperationLogPayload({ operator, type, typeName, content, now: safeNow });
  await db.collection("operationLogs").doc(docId).set(payload, { merge: true });
  return { ...payload, _docId: docId };
}

async function getUserRoleFromFirestore(uidOrDocId) {
  const found = await findUserDocByUidOrLineUserId(uidOrDocId);
  if (!found) return "user";
  return normalizeRole(found.data?.role);
}

// 登入用：一次讀 users 文件，同時給角色與 lineDisplayName 比對（取代 createCustomToken 直接呼叫 getUserRoleFromFirestore；為什麼：存 LINE 暱稱不能每次登入多讀一次）。
async function findUserDocForLogin(uid) {
  const found = await findUserDocByUidOrLineUserId(uid);
  if (!found) return { role: "user", docId: null, lineDisplayName: null };
  const cur = found.data?.lineDisplayName;
  return {
    role: normalizeRole(found.data?.role),
    // 只寫文件 id＝uid 的正式文件：舊帳號（文件 id ≠ uid、尚未遷移）若先多了 lineDisplayName，
    // A 的 createOrUpdateUser 與 B 的 user-doc-sync 遷移建檔會因 Rules 白名單不含此欄而失敗；遷移完下次登入再寫。
    docId: found.docId === uid ? found.docId : null,
    lineDisplayName: typeof cur === "string" ? cur : null,
  };
}

const LINE_NAME_SYNC_TIMEOUT_MS = 800;
/**
 * 把 LINE 暱稱寫進 users 根文件的 lineDisplayName（只有 Admin SDK 能寫，Rules 擋前端）。
 * 只在 users 文件存在、而且名字跟現值不同時才寫；第一次登入（前端還沒建檔）不寫、不建檔。
 * 最多等 LINE_NAME_SYNC_TIMEOUT_MS；逾時或失敗只記結構化 log（不記名字、不記 uid），永遠不 throw。
 * 回傳 "written" | "same" | "skipped" | "timeout" | "error"。
 */
async function syncLineDisplayName(login, rawName) {
  const name = cleanLineDisplayName(rawName);
  if (!name || !login || !login.docId) return "skipped";
  if (login.lineDisplayName === name) return "same";
  let timer = null;
  try {
    const result = await Promise.race([
      db.collection("users").doc(login.docId).update({ lineDisplayName: name }).then(() => "written"),
      new Promise((resolve) => { timer = setTimeout(() => resolve("timeout"), LINE_NAME_SYNC_TIMEOUT_MS); }),
    ]);
    if (result === "timeout") logger.warn("[createCustomToken] lineName sync", { result: "timeout" });
    return result;
  } catch (err) {
    try {
      logger.warn("[createCustomToken] lineName sync", { result: "error", code: String(err?.code || "unknown") });
    } catch (_) {
      // 刻意吞掉（R-CF-002 例外）：只是 log，不能讓登入失敗。
    }
    return "error";
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function getCallerRoleWithFallback(request) {
  if (request.auth?.uid) {
    const firestoreRole = await getUserRoleFromFirestore(request.auth.uid);
    if (firestoreRole) {
      return firestoreRole;
    }
  }
  return normalizeRole(request.auth?.token?.role);
}

async function getRolePermissionsFromFirestore(roleKey) {
  const safeRole = normalizeRole(roleKey);
  if (safeRole === "user" || safeRole === "super_admin") return [];
  const snapshot = await db.collection("rolePermissions").doc(safeRole).get();
  if (!snapshot.exists) return getDefaultRolePermissions(safeRole);
  const data = snapshot.data() || {};
  if (!Object.prototype.hasOwnProperty.call(data, "permissions")) {
    return getDefaultRolePermissions(safeRole);
  }
  return sanitizePermissionCodeList(data.permissions);
}

async function getUserPermissionGrantsFromFirestore(uid) {
  const safeUid = String(uid || "").trim();
  if (!safeUid) return [];
  const snapshot = await db.collection("userPermissionGrants").doc(safeUid).get();
  if (!snapshot.exists) return [];
  const data = snapshot.data() || {};
  if (data.enabled === false) return [];
  return sanitizeUserPermissionGrantCodeList(data.permissions);
}

function sanitizeRoleActivityCapabilityList(capabilities) {
  if (!Array.isArray(capabilities)) return [];
  return Array.from(new Set(capabilities.filter((code) => ROLE_ACTIVITY_CAPABILITY_CODES.has(code))));
}

async function getRoleActivityCapabilitiesFromFirestore(roleKey) {
  const safeRole = normalizeRole(roleKey);
  if (safeRole !== "user") return [];
  const snapshot = await db.collection("roleActivityCapabilities").doc("user").get();
  if (!snapshot.exists) return [...DEFAULT_USER_ACTIVITY_CAPABILITIES];
  return sanitizeRoleActivityCapabilityList(snapshot.data()?.capabilities);
}

async function getCallerAccessContext(request) {
  const role = await getCallerRoleWithFallback(request);
  // 角色已確定後，三個權限讀取彼此無依賴，並行；super_admin 仍不讀 rolePermissions／grants。
  const [stored, userGrants, activityCapabilities] = await Promise.all([
    role === "super_admin" ? [] : getRolePermissionsFromFirestore(role),
    role === "super_admin" ? [] : getUserPermissionGrantsFromFirestore(request.auth?.uid),
    getRoleActivityCapabilitiesFromFirestore(role),
  ]);
  const inherent = INHERENT_ROLE_PERMISSIONS[role] || [];
  const permissions = Array.from(new Set([...stored, ...userGrants, ...inherent]));
  return {
    role,
    permissions,
    activityCapabilities,
    isSuperAdmin: role === "super_admin",
    hasPermission(code) {
      const normalized = normalizePermissionCode(code);
      return role === "super_admin" || (!!normalized && permissions.includes(normalized));
    },
    hasActivityCapability(code) {
      return role === "user" && activityCapabilities.includes(code);
    },
  };
}

// 後台三頁的期間查詢：只讀彙總；預設包裝，審查帳號由守門擋下。
const { DASHBOARD_RANGE_OPTIONS, createDashboardRangeHandler } = require("./dashboard-range");
exports.getDashboardRange = onCall({ ...DASHBOARD_RANGE_OPTIONS }, createDashboardRangeHandler({ db, FieldPath, HttpsError, getCallerAccessContext, logger, now: () => Date.now() }));

function canUseSecondaryIdentityAccess(access) {
  return !!access
    && access.hasPermission(SECONDARY_IDENTITY_PERMISSION);
}

function isEventDelegateForUid(eventData, uid) {
  const safeUid = String(uid || "").trim();
  if (!safeUid || !eventData) return false;
  const delegateUids = Array.isArray(eventData.delegateUids) ? eventData.delegateUids : [];
  return delegateUids.map((item) => String(item || "").trim()).includes(safeUid);
}

function hasActivityManageEntryAccess(access) {
  if (!access) return false;
  return access.isSuperAdmin
    || (ROLE_LEVELS[access.role] || 0) >= ROLE_LEVELS.coach
    || access.hasPermission("activity.manage.entry")
    || access.hasPermission("event.edit_all");
}

function isEventOwnerForUid(eventData, uid) {
  const safeUid = sanitizeStr(uid, 128);
  if (!eventData || !safeUid) return false;
  return [eventData.creatorUid, eventData.ownerUid, eventData.captainUid]
    .map((value) => sanitizeStr(value, 128))
    .filter(Boolean)
    .includes(safeUid);
}

function canOperatePrivateEventForAccess(access, eventData, uid) {
  if (!access || !eventData || !uid) return false;
  if (eventData.privateEvent !== true) return true;
  if (access.isSuperAdmin || (ROLE_LEVELS[access.role] || 0) >= ROLE_LEVELS.admin) return true;
  return isEventOwnerForUid(eventData, uid) || isEventDelegateForUid(eventData, uid);
}

function canBroadManageEventForAccess(access, eventData, uid) {
  return !!access
    && (access.isSuperAdmin || access.hasPermission("event.edit_all"))
    && canOperatePrivateEventForAccess(access, eventData, uid);
}

function canManageScopedEventForAccess(eventData, uid) {
  return isEventOwnerForUid(eventData, uid) || isEventDelegateForUid(eventData, uid);
}

function canOperateEventSiteForAccess(access, eventData, uid) {
  if (!access || !eventData || !uid) return false;
  if (!canOperatePrivateEventForAccess(access, eventData, uid)) return false;
  if (canBroadManageEventForAccess(access, eventData, uid)) return true;
  const scoped = canManageScopedEventForAccess(eventData, uid);
  if (!scoped) return false;
  if (hasActivityManageEntryAccess(access)) return true;
  if (access.hasPermission("event.scan") || access.hasPermission("event.manual_checkin")) return true;
  if (access.role !== "user") return false;
  if (isEventDelegateForUid(eventData, uid)) return true;
  return access.hasActivityCapability("user.activity.site_operate");
}

function canRemoveConfirmedParticipantForAccess(access, eventData, uid) {
  if (!access || !eventData || !uid) return false;
  if (!canOperatePrivateEventForAccess(access, eventData, uid)) return false;
  if (canBroadManageEventForAccess(access, eventData, uid)) return true;
  const scoped = canManageScopedEventForAccess(eventData, uid);
  if (!scoped) return false;
  if (hasActivityManageEntryAccess(access)) return true;
  return access.role === "user"
    && access.hasActivityCapability("user.activity.site_operate");
}

function canManageSingleEventRosterForAccess(access, eventData, uid, regs = []) {
  const targets = Array.isArray(regs) ? regs : [];
  const touchesConfirmed = targets.some((reg) => reg?.status === "confirmed" || reg?.status === "registered");
  const touchesWaitlisted = targets.some((reg) => reg?.status === "waitlisted");
  if (touchesConfirmed && !canRemoveConfirmedParticipantForAccess(access, eventData, uid)) return false;
  if (touchesWaitlisted && !canOperateEventSiteForAccess(access, eventData, uid)) return false;
  if (!touchesConfirmed && !touchesWaitlisted) {
    return canOperateEventSiteForAccess(access, eventData, uid)
      || canRemoveConfirmedParticipantForAccess(access, eventData, uid);
  }
  return true;
}

function canEditEventBasicForAccess(access, eventData, uid) {
  if (!access || !eventData || !uid) return false;
  if (!canOperatePrivateEventForAccess(access, eventData, uid)) return false;
  if (canBroadManageEventForAccess(access, eventData, uid)) return true;
  if (!canManageScopedEventForAccess(eventData, uid)) return false;
  if (hasActivityManageEntryAccess(access) || access.hasPermission("event.edit_self")) return true;
  return access.role === "user"
    && access.hasActivityCapability("user.activity.own_edit_basic");
}

// adjustEventCapacity 新形狀專用：與 firestore.rules 的 authRole／hasPerm／hasUserPermissionGrant／hasActivityCap 讀同樣四份文件、
// 用同樣的角色來源與缺值規則，讓「經 callable 改名額」和「直寫 max」的允許範圍一致。
async function getEventCapacityEditAccess(request) {
  const uid = request.auth.uid;
  const readData = async (path) => {
    const snap = await db.doc(path).get();
    return snap.exists ? (snap.data() || {}) : null;
  };
  const [userData, grantData] = await Promise.all([
    readData(`users/${uid}`),
    readData(`userPermissionGrants/${uid}`),
  ]);
  const tokenRole = request.auth.token?.role;
  const tokenRoleOrUser = typeof tokenRole === "string" ? tokenRole : "user";
  // 使用者文件存在但沒有 role 欄位時，Rules 的 authRole() 判不出角色（不退回登入憑證）；以 null 表示，這裡一律不可改。
  const roleUnresolved = !!userData && !("role" in userData);
  const role = roleUnresolved
    ? null
    : (typeof userData?.role === "string" && userData.role !== "" ? userData.role : tokenRoleOrUser);
  const isUserRole = role === "user";
  const hasRolePermissionDoc = !!role && !isUserRole && !role.includes("/");
  const [roleData, capabilityData] = await Promise.all([
    hasRolePermissionDoc ? readData(`rolePermissions/${role}`) : null,
    isUserRole ? readData("roleActivityCapabilities/user") : null,
  ]);
  const capabilities = capabilityData ? capabilityData.capabilities : DEFAULT_USER_ACTIVITY_CAPABILITIES;
  return {
    role,
    isSuperAdmin: role === "super_admin",
    hasPermission: (code) => hasEffectivePermission({ role, roleDoc: roleData, grantDoc: grantData }, code),
    hasActivityCapability: (code) => isUserRole && Array.isArray(capabilities) && capabilities.includes(code),
  };
}

// 能不能改名額：逐條對齊 firestore.rules events update 直寫 max 的四條路徑
// （canBroadManageEventUpdate、isScopedRoleBasicUpdate、owner＋event.edit_self、isUserOwnerBasicUpdate）。
// 兩邊以同一組案例比對（tests/emulator/event-capacity-permission-parity-emulator.test.js）；改任一邊要同步。
// 標準是「不得比 Rules 寫明的授權寬」。少數格子 Rules 直寫會被拒而這裡允許（清單見上述測試）：Rules 的條件文字允許，
// 只換計算順序就會允許，推定是運算量上限，不是授權規則不同。不可當成慣例擴大。
// access 必須來自 getEventCapacityEditAccess。
function canEditEventCapacityForAccess(access, eventData, uid) {
  if (!access || access.role === null || !eventData || !uid) return false;
  if (eventData.courseLinked === true) return false;
  const isOwner = [eventData.creatorUid, eventData.ownerUid, eventData.captainUid].includes(uid);
  const isScoped = isOwner
    || (Array.isArray(eventData.delegateUids) && eventData.delegateUids.includes(uid));
  const roleLevel = Object.hasOwn(ROLE_LEVELS, access.role) ? ROLE_LEVELS[access.role] : 0;
  if (eventData.privateEvent === true && !isScoped && roleLevel < ROLE_LEVELS.admin) return false;

  const hasCourseLinkId = "courseLinkId" in eventData;
  if (!hasCourseLinkId && (access.isSuperAdmin || access.hasPermission("event.edit_all"))) return true;
  if (!isScoped) return false;
  if (isOwner && !hasCourseLinkId && access.hasPermission("event.edit_self")) return true;
  if (access.role === "user") return access.hasActivityCapability("user.activity.own_edit_basic");
  return roleLevel >= ROLE_LEVELS.coach
    || access.hasPermission("activity.manage.entry")
    || access.hasPermission("event.edit_all");
}

function canUseEventAddonsForAccess(access, eventData, uid) {
  if (!access || !eventData || !uid) return false;
  if (!canOperatePrivateEventForAccess(access, eventData, uid)) return false;
  if (canBroadManageEventForAccess(access, eventData, uid)) return true;
  if (
    (hasActivityManageEntryAccess(access) || access.hasPermission("team.create_event"))
    && canManageScopedEventForAccess(eventData, uid)
  ) {
    return true;
  }
  return access.role === "user"
    && isEventOwnerForUid(eventData, uid)
    && access.hasActivityCapability("user.activity.addons_use");
}

function canManageEventDelegatesForAccess(access, eventData, uid) {
  if (!access || !eventData || !uid) return false;
  if (!canOperatePrivateEventForAccess(access, eventData, uid)) return false;
  if (canBroadManageEventForAccess(access, eventData, uid)) return true;
  if (!isEventOwnerForUid(eventData, uid)) return false;
  if (hasActivityManageEntryAccess(access)) return true;
  return access.role === "user"
    && access.hasActivityCapability("user.activity.delegate_assign");
}

async function roleExists(roleKey) {
  const safeRole = normalizeRole(roleKey);
  if (VALID_ROLES.has(safeRole)) return true;
  if (safeRole === "user") return true;
  const snapshot = await db.collection("customRoles").doc(safeRole).get();
  return snapshot.exists;
}

async function setRoleClaimMerged(uid, role) {
  const userRecord = await authAdmin.getUser(uid);
  const currentClaims = (userRecord.customClaims && typeof userRecord.customClaims === "object")
    ? userRecord.customClaims
    : {};
  await authAdmin.setCustomUserClaims(uid, {
    ...currentClaims,
    role: normalizeRole(role),
  });
}

function normalizeLineNotificationCategory(category) {
  if (typeof category !== "string") return "";
  const trimmed = category.trim();
  return ALLOWED_LINE_NOTIFICATION_CATEGORIES.has(trimmed) ? trimmed : "";
}

function normalizeLineNotificationText(value, maxLength) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return "";
  return trimmed;
}

function getDefaultNotificationTemplates() {
  return DEFAULT_NOTIFICATION_TEMPLATES.map((template) => ({...template}));
}

async function ensureDefaultNotificationTemplates() {
  const defaults = getDefaultNotificationTemplates();
  const snapshot = await db.collection("notifTemplates").get();
  const existing = new Set(snapshot.docs.map((doc) => doc.id));
  const missing = defaults.filter((template) => !existing.has(template.key));

  if (missing.length) {
    const batch = db.batch();
    missing.forEach((template) => {
      batch.set(
        db.collection("notifTemplates").doc(template.key),
        {
          ...template,
          createdAt: FieldValue.serverTimestamp(),
        },
        {merge: true}
      );
    });
    await batch.commit();
  }

  return defaults;
}

function normalizeAuditText(value, maxLength = 120) {
  const text = String(value ?? "").trim();
  if (!text) return "";
  return text.slice(0, maxLength);
}

function normalizeAuditEnum(value, allowedValues, fallback = "") {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  return allowedValues.has(trimmed) ? trimmed : fallback;
}

function normalizeAuditAction(value) {
  const allowed = normalizeAuditEnum(value, ALLOWED_AUDIT_ACTIONS);
  if (allowed) return allowed;
  return normalizeAuditEnum(value, SERVER_ONLY_AUDIT_ACTIONS);
}

function sanitizeAuditMeta(rawMeta) {
  if (!rawMeta || typeof rawMeta !== "object" || Array.isArray(rawMeta)) {
    return {};
  }

  const next = {};
  for (const [key, value] of Object.entries(rawMeta)) {
    if (!ALLOWED_AUDIT_META_KEYS.has(key)) continue;
    if (value == null) continue;
    if (Array.isArray(value)) {
      const sanitizedItems = value
        .filter((item) => typeof item === "string")
        .map((item) => item.trim().slice(0, 80))
        .filter(Boolean)
        .slice(0, 50);
      if (sanitizedItems.length) next[key] = sanitizedItems;
      continue;
    }
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed) next[key] = trimmed.slice(0, 120);
      continue;
    }
    if (typeof value === "number" || typeof value === "boolean") {
      next[key] = value;
    }
  }
  return next;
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

async function getNotificationTogglesFromFeatureFlags() {
  const snapshot = await db.collection("siteConfig").doc("featureFlags").get();
  if (!snapshot.exists) return {};
  return normalizeNotificationToggles(snapshot.data()?.notificationToggles);
}

async function getNotificationTogglesWithFallback(source) {
  if (isForcedLineNotificationSource(source)) return {};

  try {
    return await getNotificationTogglesFromFeatureFlags();
  } catch (err) {
    console.warn("[LINE Notify] featureFlags load failed, fallback to allow:", err);
    return {};
  }
}

function getLineHttpStatus(err) {
  const candidates = [
    err?.statusCode,
    err?.status,
    err?.response?.status,
    err?.originalError?.response?.status,
    err?.originalError?.status,
  ];
  for (const candidate of candidates) {
    const parsed = Number(candidate);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

async function shouldAutoUnbindLineRecipient(client, recipientUid, pushErr) {
  if (!recipientUid) {
    return { shouldUnbind: false, reason: "missing_recipient_uid" };
  }

  const pushStatus = getLineHttpStatus(pushErr);
  if (pushStatus !== 400) {
    return {
      shouldUnbind: false,
      reason: pushStatus ? `push_status_${pushStatus}` : "push_status_unknown",
    };
  }

  try {
    await client.getProfile(recipientUid);
    return { shouldUnbind: false, reason: "profile_status_200" };
  } catch (profileErr) {
    const profileStatus = getLineHttpStatus(profileErr);
    if (profileStatus === 400 || profileStatus === 404) {
      return { shouldUnbind: true, reason: `profile_status_${profileStatus}` };
    }
    return {
      shouldUnbind: false,
      reason: profileStatus ? `profile_status_${profileStatus}` : "profile_status_unknown",
    };
  }
}

// 本站 LINE channel（Mini App／LIFF 與舊 LIFF）；第一步只用來記錄是否相符，觀察至少 3 天再決定第二步。
const LINE_LOGIN_ALLOWED_CHANNEL_IDS = Object.freeze(["2009525300", "2009084941", "2009525298", "2009525299"]);

// 授權強化第二步（顧問 §3.310）：LINE verify 暫時性錯誤時是否放行。true＝放行並記錄（預設）；改 false＝一律拒絕，需重部署 createCustomToken。
const LINE_CHANNEL_VERIFY_FAIL_OPEN = true;
// LINE 明確表示 token 無效的狀態（與 isInvalidLineAccessTokenStatus 的 400／401／403 對齊）：一律拒絕並記入拒絕快取。
// 其餘非 200（含 3xx、404、405、410、429、5xx、逾時、網路、解析失敗）都視為 LINE 端異常，依 FAIL_OPEN 處理，避免端點變動時全站登入鎖死（Opus 終審 P2）。
const LINE_CHANNEL_VERIFY_INVALID_TOKEN_ERRORS = Object.freeze(["http_400", "http_401", "http_403"]);

// 依 verify 結果決定是否放行。回傳 { decision, reject }：
// allow＝白名單內；reject_mismatch＝verify 成功但 client_id 不在白名單（或為空）；
// reject_verify_error＝LINE 明確說 token 無效（400／401／403），或 LINE 端異常且關閉放行；
// allow_verify_error＝LINE 端異常（其他非 200、逾時、網路、解析失敗）且開啟放行。
function decideLineChannelCheck(result, failOpen = LINE_CHANNEL_VERIFY_FAIL_OPEN) {
  const clientId = String(result?.clientId || "");
  // verify 回 200 卻沒有 client_id：視為 LINE 回應格式異常，不當成 channel 不符（顧問 §3.316 必修：避免 LINE 改格式就全站鎖死）。
  const error = String(result?.error || "") || (clientId ? "" : "no_client_id");
  if (!error) {
    if (LINE_LOGIN_ALLOWED_CHANNEL_IDS.includes(clientId)) return { decision: "allow", reject: false };
    return { decision: "reject_mismatch", reject: true };
  }
  if (error === "skipped" || LINE_CHANNEL_VERIFY_INVALID_TOKEN_ERRORS.includes(error)) {
    return { decision: "reject_verify_error", reject: true };
  }
  if (failOpen) return { decision: "allow_verify_error", reject: false };
  return { decision: "reject_verify_error", reject: true };
}

// 取 Cloud Trace id（X-Cloud-Trace-Context 的「/」前段，或 traceparent 第 2 段）；取不到回空字串。只用於 log 對應請求。
function getRequestTraceId(request) {
  const cloud = getCallableRequestHeader(request, "x-cloud-trace-context");
  const fromCloud = cloud.split("/")[0].trim();
  if (/^[0-9a-fA-F]{1,64}$/.test(fromCloud)) return fromCloud.toLowerCase();
  const parent = getCallableRequestHeader(request, "traceparent").split("-");
  if (parent.length >= 4 && /^[0-9a-f]{32}$/.test(parent[1])) return parent[1];
  return "";
}

function buildLogTraceField(request) {
  const traceId = getRequestTraceId(request);
  const projectId = String(process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "");
  if (!traceId || !projectId) return {};
  return { "logging.googleapis.com/trace": `projects/${projectId}/traces/${traceId}` };
}

// 取代了原本只靠 /v2/profile 判斷 token 有效性的做法；為什麼：2026-11-16 顧問 §3.186 授權強化第一步，只記錄不擋。
function verifyLineAccessTokenChannel(accessToken) {
  return new Promise((resolve) => {
    let settled = false;
    let req;
    let timer;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(result);
    };

    const options = {
      hostname: "api.line.me",
      // LINE 官方驗 access token 只有 GET＋query 這一種；不得把 options 或 path 寫進 log。
      path: `/oauth2/v2.1/verify?access_token=${encodeURIComponent(String(accessToken || ""))}`,
      method: "GET",
    };

    try {
      req = https.request(options, (res) => {
        let data = "";
        res.on("data", (chunk) => { data += chunk; });
        res.on("end", () => {
          if (res.statusCode !== 200) {
            finish({ clientId: "", error: `http_${res.statusCode}` });
            return;
          }
          try {
            const json = JSON.parse(data);
            finish({ clientId: String(json.client_id || "") });
          } catch (e) {
            finish({ clientId: "", error: "parse" });
          }
        });
      });
    } catch (e) {
      finish({ clientId: "", error: "network" });
      return;
    }

    req.on("error", () => {
      finish({ clientId: "", error: "network" });
    });

    timer = setTimeout(() => {
      finish({ clientId: "", error: "timeout" });
      try { req.destroy(); } catch (e) {}
    }, 2000); // Opus 終審 F2：3 秒縮為 2 秒，verify 卡住時成功登入最多多等 2 秒；維持 await 以確保 log 不被凍結

    req.end();
  });
}

// 取代了成功 log 直接印出完整 lineUserId 的做法；為什麼：避免日誌洩漏識別碼，且符合授權強化只記錄不擋的第一步。
function maskLineUserIdForLog(id) {
  const text = String(id || "");
  if (text.length < 8) return "***";
  return `${text.slice(0, 4)}***${text.slice(-2)}`;
}

/**
 * getLineProfileByAccessToken
 * 用 LINE Access Token 呼叫 /v2/profile 取得 lineUserId 與 displayName（有效期 30 天，不會過期）
 */
function getLineProfileByAccessToken(accessToken) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: "api.line.me",
      path: "/v2/profile",
      method: "GET",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
      },
    };
    const req = https.request(options, (res) => {
      let data = "";
      res.on("data", (chunk) => { data += chunk; });
      res.on("end", () => {
        if (res.statusCode !== 200) {
          reject(new Error(`LINE profile API error: ${res.statusCode} - ${data}`));
          return;
        }
        try {
          const json = JSON.parse(data);
          if (!json.userId) {
            reject(new Error("LINE profile response missing userId"));
          } else {
            resolve({
              userId: json.userId,
              displayName: typeof json.displayName === "string" ? json.displayName : "",
            });
          }
        } catch (e) {
          reject(new Error("LINE profile response parse error"));
        }
      });
    });
    req.on("error", reject);
    req.end();
  });
}

// 與 functions-cp/src/cp/text.ts 的 INVISIBLE_RE 同一組字元：控制字元、零寬、雙向控制（U+202A～U+202E、U+2066～U+2069）等看不見的字元。
const LINE_NAME_INVISIBLE_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\u00ad\u061c\u180e\ufeff\u115f\u1160\u3164\uffa0\u2800]/g;
const LINE_DISPLAY_NAME_MAX = 20;
function cleanLineDisplayName(value) {
  if (typeof value !== "string") return "";
  const s = value.normalize("NFKC").replace(LINE_NAME_INVISIBLE_RE, "").replace(/\s+/g, " ").trim();
  return Array.from(s).slice(0, LINE_DISPLAY_NAME_MAX).join("").trim();
}

const invalidLineAccessTokenCache = new Map();

function getLineAccessTokenFingerprint(accessToken) {
  return crypto.createHash("sha256").update(String(accessToken || "")).digest("hex");
}

function getLineProfileApiStatusFromError(err) {
  const match = String(err?.message || "").match(/LINE profile API error:\s*(\d+)/);
  return match ? Number(match[1]) : null;
}

function isInvalidLineAccessTokenStatus(status) {
  return status === 400 || status === 401 || status === 403;
}

function assertLineAccessTokenNotRecentlyRejected(accessToken) {
  const fingerprint = getLineAccessTokenFingerprint(accessToken);
  const now = Date.now();
  const cachedUntil = invalidLineAccessTokenCache.get(fingerprint) || 0;
  if (cachedUntil > now) {
    const err = new Error("Cached invalid LINE access token");
    err.code = "line_access_token_invalid_cached";
    throw err;
  }
  return fingerprint;
}

function rememberRejectedLineAccessToken(fingerprint) {
  if (!fingerprint) return;
  const now = Date.now();
  invalidLineAccessTokenCache.set(fingerprint, now + LOGIN_FAILURE_AUDIT_DEDUPE_WINDOW_MS);
  if (invalidLineAccessTokenCache.size <= 1000) return;
  for (const [key, expiresAt] of invalidLineAccessTokenCache.entries()) {
    if (expiresAt <= now) invalidLineAccessTokenCache.delete(key);
  }
}

function getCallableRequestHeader(request, headerName) {
  const rawRequest = request?.rawRequest;
  const lowerName = String(headerName || "").toLowerCase();
  const value = rawRequest?.headers?.[lowerName]
    ?? rawRequest?.headers?.[headerName]
    ?? (typeof rawRequest?.get === "function" ? rawRequest.get(headerName) : "");
  if (Array.isArray(value)) return String(value[0] || "").trim();
  return String(value || "").trim();
}

function getUrlHostname(urlLike) {
  const value = String(urlLike || "").trim();
  if (!value) return "";
  try {
    return new URL(value).hostname.toLowerCase();
  } catch (_) {
    return "";
  }
}

function isLocalDevelopmentHostname(hostname) {
  const host = String(hostname || "").toLowerCase();
  return host === "localhost"
    || host.endsWith(".localhost")
    || host === "127.0.0.1"
    || host === "0.0.0.0"
    || host === "::1"
    || host === "[::1]";
}

function getCreateCustomTokenRequestContext(request) {
  const origin = getCallableRequestHeader(request, "origin");
  const referer = getCallableRequestHeader(request, "referer");
  const userAgent = getCallableRequestHeader(request, "user-agent");
  return {
    originHost: getUrlHostname(origin),
    refererHost: getUrlHostname(referer),
    userAgent: userAgent.slice(0, 160),
  };
}

function isLocalDevelopmentCreateCustomTokenRequest(request) {
  const context = getCreateCustomTokenRequestContext(request);
  return isLocalDevelopmentHostname(context.originHost)
    || isLocalDevelopmentHostname(context.refererHost);
}

/**
 * createCustomToken
 * 接收 LINE Access Token，驗證身份後簽發 Firebase Custom Token（UID = LINE userId）
 */
exports.createFriendlyTournament = onCall(
  { region: "asia-east1", timeoutSeconds: 30, memory: "512MiB" },
  async (request) => {
    if (!request.auth?.uid) {
      throw new HttpsError("unauthenticated", "請先登入");
    }

    const callerUid = request.auth.uid;
    const tournamentInput = request.data?.tournament || {};
    const name = String(tournamentInput.name || "").trim();
    const hostTeamId = String(tournamentInput.hostTeamId || "").trim();
    const sportTag = getTournamentSportTagFromData(tournamentInput);
    if (!name) {
      throw new HttpsError("invalid-argument", "名稱為必填");
    }

    if (!sportTag) {
      throw new HttpsError("invalid-argument", "TOURNAMENT_SPORT_REQUIRED");
    }

    const regStartRaw = String(tournamentInput.regStart || "").trim();
    const regEndRaw = String(tournamentInput.regEnd || "").trim();
    const regStartMs = getTimestampMillis(regStartRaw);
    const regEndMs = getTimestampMillis(regEndRaw);
    if (!regStartRaw || !regEndRaw
      || !Number.isFinite(regStartMs)
      || !Number.isFinite(regEndMs)
      || regStartMs >= regEndMs) {
      throw new HttpsError("invalid-argument", "報名時間不合法");
    }

    const regStart = new Date(regStartMs).toISOString();
    const regEnd = new Date(regEndMs).toISOString();

    const tournamentId = validateClientTournamentId(tournamentInput.id);
    const callerUserDoc = await findUserDocByUidOrLineUserId(callerUid);
    const callerRole = await getCallerRoleWithFallback(request);
    const callerName = String(
      callerUserDoc?.data?.displayName
        || callerUserDoc?.data?.name
        || request.auth.token?.name
        || callerUid
    ).trim();
    const isAdmin = isRoleAdminOrAbove(callerRole);
    if (!hostTeamId && !isAdmin) {
      throw new HttpsError("invalid-argument", "HOST_TEAM_REQUIRED");
    }

    const teamDoc = hostTeamId ? await getTeamDocByTeamId(hostTeamId) : null;
    if (hostTeamId && !teamDoc) {
      throw new HttpsError("not-found", "主辦俱樂部不存在");
    }
    if (isUserCreatedTeam(teamDoc?.data)) {
      throw new HttpsError("permission-denied", "USER_CREATED_TEAM_CANNOT_HOST_TOURNAMENT");
    }
    const isHostTeamOfficer = !!teamDoc && isTournamentTeamOfficerForData(teamDoc.data, callerUid);
    if (hostTeamId && !isAdmin && !isHostTeamOfficer) {
      throw new HttpsError("permission-denied", "只有主辦俱樂部的主席／經理／創辦人可建立賽事");
    }

    const wantsHostParticipates = tournamentInput.hostParticipates === true
      || tournamentInput?.friendlyConfig?.hostParticipates === true;
    if (hostTeamId && wantsHostParticipates) {
      assertTournamentSportCompatible({ sportTag }, teamDoc?.data);
    }

    const now = new Date();
    const root = buildTournamentRootForCreate({
      input: { ...tournamentInput, name, hostTeamId, sportTag, regStart, regEnd },
      tournamentId,
      hostTeamId,
      teamData: teamDoc?.data || null,
      callerUid,
      callerName,
      now,
      hostParticipatesAllowed: isHostTeamOfficer,
    });
    const hostEntry = hostTeamId ? buildServerHostEntry({
      teamId: hostTeamId,
      teamData: teamDoc.data,
      callerUid,
      callerName,
      countsTowardLimit: root.hostParticipates === true,
    }) : null;
    const hostMember = hostEntry && root.hostParticipates === true
      ? buildServerTournamentRosterMember({
          uid: callerUid,
          name: callerName,
          source: "host_create",
        })
      : null;

    const tournamentRef = db.collection("tournaments").doc(tournamentId);
    const batch = db.batch();
    batch.create(tournamentRef, root);
    if (hostEntry) {
      const entryRef = tournamentRef.collection("entries").doc(hostTeamId);
      batch.create(entryRef, hostEntry);
      if (hostMember) {
        batch.create(entryRef.collection("members").doc(callerUid), hostMember);
      }
    }
    await batch.commit();

    return {
      tournamentId,
      tournament: {
        ...root,
        _docId: tournamentId,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      },
    };
  }
);
exports.applyFriendlyTournament = onCall(
  { region: "asia-east1", timeoutSeconds: 30, memory: "512MiB" },
  async (request) => {
    if (!request.auth?.uid) {
      throw new HttpsError("unauthenticated", "AUTH_REQUIRED");
    }

    const callerUid = request.auth.uid;
    const callerRole = await getCallerRoleWithFallback(request);
    const tournamentId = String(request.data?.tournamentId || "").trim();
    const teamId = String(request.data?.teamId || "").trim();
    if (!tournamentId || !teamId) {
      throw new HttpsError("invalid-argument", "TOURNAMENT_ID_AND_TEAM_ID_REQUIRED");
    }

    const callerUserDoc = await findUserDocByUidOrLineUserId(callerUid);
    const callerName = String(
      callerUserDoc?.data?.displayName
        || callerUserDoc?.data?.name
        || request.auth.token?.name
        || callerUid
    ).trim();

    const tournamentRef = db.collection("tournaments").doc(tournamentId);
    const applicationId = `ta_${teamId}`;
    const applicationRef = tournamentRef.collection("applications").doc(applicationId);
    const entryRef = tournamentRef.collection("entries").doc(teamId);

    return await db.runTransaction(async (tx) => {
      const [tournamentSnap, applicationSnap, entrySnap] = await Promise.all([
        tx.get(tournamentRef),
        tx.get(applicationRef),
        tx.get(entryRef),
      ]);
      if (!tournamentSnap.exists) {
        throw new HttpsError("not-found", "TOURNAMENT_NOT_FOUND");
      }

      const tournament = tournamentSnap.data() || {};
      if (!isTeamFlowTournamentData(tournament)) {
        throw new HttpsError("failed-precondition", "TOURNAMENT_NOT_FRIENDLY");
      }
      if (!isTournamentRegistrationOpenForData(tournament)) {
        throw new HttpsError("failed-precondition", "TOURNAMENT_REGISTRATION_NOT_OPEN");
      }

      const hostTeamId = String(tournament.hostTeamId || "").trim();
      if (hostTeamId && hostTeamId === teamId) {
        throw new HttpsError("failed-precondition", "HOST_TEAM_ALREADY_REGISTERED");
      }
      const existingApplication = applicationSnap.exists ? (applicationSnap.data() || {}) : null;
      const existingApplicationStatus = String(existingApplication?.status || "").trim().toLowerCase();
      const canReuseApplicationDoc = applicationSnap.exists
        && isTournamentApplicationTerminalStatus(existingApplicationStatus);
      if (entrySnap.exists || (applicationSnap.exists && !canReuseApplicationDoc)) {
        throw new HttpsError("already-exists", "TOURNAMENT_APPLICATION_OR_ENTRY_EXISTS");
      }

      const teamDoc = await getTeamDocByTeamIdInTransaction(tx, teamId);
      if (!teamDoc) {
        throw new HttpsError("not-found", "TEAM_NOT_FOUND");
      }
      const canApplyForTeam = isTournamentTeamOfficerForData(teamDoc.data, callerUid)
        || (isRoleAdminOrAbove(callerRole) && isUserDataInTeam(callerUserDoc?.data, teamId));
      if (!canApplyForTeam) {
        throw new HttpsError("permission-denied", "ONLY_TEAM_OFFICER_CAN_APPLY");
      }
      const hostSportTeamDoc = !getTournamentSportTagFromData(tournament) && hostTeamId
        ? await getTeamDocByTeamIdInTransaction(tx, hostTeamId)
        : null;
      assertTournamentSportCompatible(tournament, teamDoc.data, hostSportTeamDoc?.data);

      const entriesSnap = await tx.get(tournamentRef.collection("entries"));
      const registeredTeams = buildRegisteredTeamIdsFromEntries(entriesSnap.docs);
      const teamLimit = sanitizeTournamentTeamLimit(
        tournament?.friendlyConfig?.teamLimit ?? tournament.teamLimit ?? tournament.maxTeams ?? tournament.teams,
        4,
        getTournamentModeFromData(tournament)
      );
      if (registeredTeams.length >= teamLimit) {
        throw new HttpsError("failed-precondition", "TOURNAMENT_TEAM_LIMIT_REACHED");
      }

      const now = new Date();
      const application = {
        id: applicationId,
        teamId,
        teamName: String(teamDoc.data?.name || teamDoc.data?.teamName || "").trim(),
        teamImage: String(teamDoc.data?.image || teamDoc.data?.teamImage || "").trim(),
        status: "pending",
        requestedByUid: callerUid,
        requestedByName: callerName,
        appliedAt: now.toISOString(),
        messageGroupId: `tfa_${tournamentId}_${teamId}`,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (canReuseApplicationDoc) {
        tx.set(applicationRef, application);
      } else {
        tx.create(applicationRef, application);
      }
      return {
        applicationId,
        status: "pending",
        application: {
          ...application,
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
        },
      };
    });
  }
);

exports.withdrawFriendlyTournamentTeam = onCall(
  { region: "asia-east1", timeoutSeconds: 30, memory: "512MiB" },
  async (request) => {
    if (!request.auth?.uid) {
      throw new HttpsError("unauthenticated", "AUTH_REQUIRED");
    }

    const callerUid = request.auth.uid;
    const callerRole = await getCallerRoleWithFallback(request);
    const tournamentId = String(request.data?.tournamentId || "").trim();
    const teamId = String(request.data?.teamId || "").trim();
    if (!tournamentId || !teamId) {
      throw new HttpsError("invalid-argument", "TOURNAMENT_ID_AND_TEAM_ID_REQUIRED");
    }

    const callerUserDoc = await findUserDocByUidOrLineUserId(callerUid);
    const callerName = String(
      callerUserDoc?.data?.displayName
        || callerUserDoc?.data?.name
        || request.auth.token?.name
        || callerUid
    ).trim();

    const tournamentRef = db.collection("tournaments").doc(tournamentId);
    const entryRef = tournamentRef.collection("entries").doc(teamId);
    const applicationRef = tournamentRef.collection("applications").doc(`ta_${teamId}`);

    return await db.runTransaction(async (tx) => {
      const [tournamentSnap, applicationSnap, entrySnap] = await Promise.all([
        tx.get(tournamentRef),
        tx.get(applicationRef),
        tx.get(entryRef),
      ]);
      if (!tournamentSnap.exists) {
        throw new HttpsError("not-found", "TOURNAMENT_NOT_FOUND");
      }

      const tournament = tournamentSnap.data() || {};
      if (!isTeamFlowTournamentData(tournament)) {
        throw new HttpsError("failed-precondition", "TOURNAMENT_NOT_FRIENDLY");
      }
      if (tournament.ended === true) {
        throw new HttpsError("failed-precondition", "TOURNAMENT_ALREADY_ENDED");
      }
      if (String(tournament.hostTeamId || "").trim() === teamId) {
        throw new HttpsError("failed-precondition", "HOST_ENTRY_CANNOT_BE_WITHDRAWN");
      }
      if (!applicationSnap.exists && !entrySnap.exists) {
        throw new HttpsError("not-found", "TOURNAMENT_APPLICATION_OR_ENTRY_NOT_FOUND");
      }
      const application = applicationSnap.exists ? (applicationSnap.data() || {}) : null;
      const applicationStatus = String(application?.status || "").trim().toLowerCase();
      const isPendingApplication = applicationSnap.exists && applicationStatus === "pending";
      const shouldWithdrawApproved = entrySnap.exists
        || (applicationSnap.exists && applicationStatus === "approved");
      if (!isPendingApplication && !shouldWithdrawApproved) {
        throw new HttpsError("failed-precondition", "TOURNAMENT_APPLICATION_NOT_WITHDRAWABLE");
      }

      const teamDoc = await getTeamDocByTeamIdInTransaction(tx, teamId);
      const canWithdraw = !!teamDoc && (
        isTournamentTeamOfficerForData(teamDoc.data, callerUid)
        || (isRoleAdminOrAbove(callerRole) && isUserDataInTeam(callerUserDoc?.data, teamId))
      );
      if (!canWithdraw) {
        throw new HttpsError("permission-denied", "ONLY_TEAM_OFFICER_CAN_WITHDRAW");
      }

      let membersSnap = null;
      let entriesSnap = null;
      if (entrySnap.exists) {
        membersSnap = await tx.get(entryRef.collection("members"));
      }
      if (shouldWithdrawApproved) {
        entriesSnap = await tx.get(tournamentRef.collection("entries"));
      }

      const nowStatus = shouldWithdrawApproved ? "withdrawn" : "cancelled";
      let registeredTeams = null;
      if (entrySnap.exists) {
        membersSnap.docs.forEach(doc => tx.delete(doc.ref));
        tx.delete(entryRef);
      }
      if (shouldWithdrawApproved) {
        registeredTeams = buildRegisteredTeamIdsFromEntries(entriesSnap.docs, { removedTeamId: teamId });
        tx.update(tournamentRef, {
          registeredTeams,
          approvedTeamCount: registeredTeams.length,
          updatedAt: FieldValue.serverTimestamp(),
        });
      }

      if (applicationSnap.exists) {
        const auditFields = nowStatus === "withdrawn"
          ? {
              withdrawnAt: FieldValue.serverTimestamp(),
              withdrawnByUid: callerUid,
              withdrawnByName: callerName,
            }
          : {
              cancelledAt: FieldValue.serverTimestamp(),
              cancelledByUid: callerUid,
              cancelledByName: callerName,
            };
        tx.update(applicationRef, {
          status: nowStatus,
          ...auditFields,
          updatedAt: FieldValue.serverTimestamp(),
        });
      }

      return {
        status: nowStatus,
        teamId,
        registeredTeams: registeredTeams || undefined,
      };
    });
  }
);

exports.reviewFriendlyTournamentApplication = onCall(
  { region: "asia-east1", timeoutSeconds: 30, memory: "512MiB" },
  async (request) => {
    if (!request.auth?.uid) {
      throw new HttpsError("unauthenticated", "請先登入");
    }

    const reviewerUid = request.auth.uid;
    const tournamentId = String(request.data?.tournamentId || "").trim();
    const applicationId = String(request.data?.applicationId || "").trim();
    const normalizedAction = String(request.data?.action || "").trim().toLowerCase();
    if (!["approve", "reject"].includes(normalizedAction)) {
      throw new HttpsError("invalid-argument", "未知的審核操作");
    }
    if (!tournamentId || !applicationId) {
      throw new HttpsError("invalid-argument", "缺少 tournamentId 或 applicationId");
    }

    const reviewerUserDoc = await findUserDocByUidOrLineUserId(reviewerUid);
    const reviewerRole = await getCallerRoleWithFallback(request);
    const reviewerName = String(
      reviewerUserDoc?.data?.displayName
        || reviewerUserDoc?.data?.name
        || request.auth.token?.name
        || reviewerUid
    ).trim();
    const isAdmin = isRoleAdminOrAbove(reviewerRole);
    const tournamentRef = db.collection("tournaments").doc(tournamentId);
    const applicationRef = tournamentRef.collection("applications").doc(applicationId);

    return await db.runTransaction(async (tx) => {
      const [tournamentSnap, applicationSnap] = await Promise.all([
        tx.get(tournamentRef),
        tx.get(applicationRef),
      ]);
      if (!tournamentSnap.exists) {
        throw new HttpsError("not-found", "賽事不存在");
      }
      if (!applicationSnap.exists) {
        throw new HttpsError("not-found", "申請不存在");
      }

      const tournament = tournamentSnap.data() || {};
      const application = applicationSnap.data() || {};
      const isCreator = String(tournament.creatorUid || "").trim() === reviewerUid;
      const delegateUids = new Set([
        ...(Array.isArray(tournament.delegateUids)
          ? tournament.delegateUids.map(item => String(item || "").trim())
          : []),
        ...(Array.isArray(tournament.delegates)
          ? tournament.delegates.map(item => String(item?.uid || "").trim())
          : []),
      ].filter(Boolean));
      const isDelegate = delegateUids.has(reviewerUid);
      let isHostOfficer = false;
      const hostTeamId = String(tournament.hostTeamId || "").trim();
      if (hostTeamId) {
        const teamDoc = await getTeamDocByTeamIdInTransaction(tx, hostTeamId);
        isHostOfficer = !!teamDoc && isTournamentTeamOfficerForData(teamDoc.data, reviewerUid);
      }
      if (!isAdmin && !isCreator && !isDelegate && !isHostOfficer) {
        throw new HttpsError("permission-denied", "無權審核此申請");
      }

      const applicationStatus = String(application.status || "pending").trim().toLowerCase();
      const alreadyReviewed = applicationStatus !== "pending";
      if (alreadyReviewed && !(normalizedAction === "approve" && applicationStatus === "approved")) {
        return { status: applicationStatus, alreadyReviewed: true };
      }
      let autoRosterAdded = false;
      let autoRosterSkippedReason = "";

      if (normalizedAction === "approve") {
        const entriesSnap = await tx.get(tournamentRef.collection("entries"));
        let registeredTeams = buildRegisteredTeamIdsFromEntries(entriesSnap.docs);
        const teamLimit = sanitizeTournamentTeamLimit(
          tournament?.friendlyConfig?.teamLimit ?? tournament.teamLimit ?? tournament.maxTeams ?? tournament.teams,
          4,
          getTournamentModeFromData(tournament)
        );
        const applicationTeamId = String(application.teamId || "").trim();
        if (!applicationTeamId) {
          throw new HttpsError("failed-precondition", "申請缺少俱樂部 ID");
        }

        const applicantUid = String(application.requestedByUid || application.creatorUid || "").trim();
        const applicantName = String(application.requestedByName || application.creatorName || applicantUid).trim();
        const applicantMemberRef = applicantUid
          ? tournamentRef.collection("entries").doc(applicationTeamId).collection("members").doc(applicantUid)
          : null;
        let applicantAlreadyOnThisTeam = false;
        let applicantAlreadyOnAnotherTeam = false;
        if (applicantMemberRef) {
          const applicantMembershipRefs = [applicantMemberRef];
          const seenMemberPaths = new Set([applicantMemberRef.path]);
          entriesSnap.docs.forEach((doc) => {
            const data = doc.data() || {};
            const status = String(data.entryStatus || "").trim().toLowerCase();
            if (status !== "host" && status !== "approved") return;
            const ref = tournamentRef.collection("entries").doc(doc.id).collection("members").doc(applicantUid);
            if (seenMemberPaths.has(ref.path)) return;
            seenMemberPaths.add(ref.path);
            applicantMembershipRefs.push(ref);
          });
          const applicantMembershipSnaps = [];
          for (const ref of applicantMembershipRefs) {
            applicantMembershipSnaps.push(await tx.get(ref));
          }
          applicantAlreadyOnThisTeam = applicantMembershipSnaps.some(snap => snap.exists && snap.ref.path === applicantMemberRef.path);
          applicantAlreadyOnAnotherTeam = applicantMembershipSnaps.some(snap => snap.exists && snap.ref.path !== applicantMemberRef.path);
        }

        const applicationTeamDoc = await getTeamDocByTeamIdInTransaction(tx, applicationTeamId);
        if (!applicationTeamDoc) {
          throw new HttpsError("not-found", "TEAM_NOT_FOUND");
        }
        const hostSportTeamDoc = !getTournamentSportTagFromData(tournament) && String(tournament.hostTeamId || "").trim()
          ? await getTeamDocByTeamIdInTransaction(tx, String(tournament.hostTeamId || "").trim())
          : null;
        assertTournamentSportCompatible(tournament, applicationTeamDoc.data, hostSportTeamDoc?.data);

        if (!registeredTeams.includes(applicationTeamId)) {
          if (registeredTeams.length >= teamLimit) {
            throw new HttpsError("failed-precondition", "隊伍名額已滿");
          }
          tx.set(
            tournamentRef.collection("entries").doc(applicationTeamId),
            {
              teamId: applicationTeamId,
              teamName: String(application.teamName || "").trim(),
              teamImage: String(application.teamImage || "").trim(),
              entryStatus: "approved",
              approvedAt: FieldValue.serverTimestamp(),
              approvedByUid: reviewerUid,
              approvedByName: reviewerName,
              createdAt: FieldValue.serverTimestamp(),
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
          registeredTeams = buildRegisteredTeamIdsFromEntries(entriesSnap.docs, { additionalTeamId: applicationTeamId });
        }
        if (applicantMemberRef && !applicantAlreadyOnThisTeam && !applicantAlreadyOnAnotherTeam) {
          tx.set(applicantMemberRef, buildServerTournamentRosterMember({
            uid: applicantUid,
            name: applicantName,
            source: "application_approval",
          }), { merge: true });
          autoRosterAdded = true;
        } else if (applicantAlreadyOnAnotherTeam) {
          autoRosterSkippedReason = "already_joined_another_team";
        }

        tx.update(tournamentRef, {
          registeredTeams,
          approvedTeamCount: registeredTeams.length,
          updatedAt: FieldValue.serverTimestamp(),
        });
      }

      if (!alreadyReviewed) {
        tx.update(applicationRef, {
          status: normalizedAction === "approve" ? "approved" : "rejected",
          reviewedAt: FieldValue.serverTimestamp(),
          reviewedByUid: reviewerUid,
          reviewedByName: reviewerName,
          updatedAt: FieldValue.serverTimestamp(),
        });
      }

      return {
        status: normalizedAction === "approve" ? "approved" : "rejected",
        alreadyReviewed,
        autoRosterAdded,
        autoRosterSkippedReason,
      };
    });
  }
);

exports.joinFriendlyTournamentRoster = onCall(
  { region: "asia-east1", timeoutSeconds: 30, memory: "512MiB" },
  async (request) => {
    if (!request.auth?.uid) {
      throw new HttpsError("unauthenticated", "AUTH_REQUIRED");
    }

    const callerUid = request.auth.uid;
    const tournamentId = String(request.data?.tournamentId || "").trim();
    const teamId = String(request.data?.teamId || "").trim();
    if (!tournamentId || !teamId) {
      throw new HttpsError("invalid-argument", "TOURNAMENT_ID_AND_TEAM_ID_REQUIRED");
    }

    const callerUserDoc = await findUserDocByUidOrLineUserId(callerUid);
    const callerUserData = callerUserDoc?.data || {};
    const callerName = String(
      callerUserData.displayName
        || callerUserData.name
        || request.auth.token?.name
        || callerUid
    ).trim();

    const tournamentRef = db.collection("tournaments").doc(tournamentId);
    const entryRef = tournamentRef.collection("entries").doc(teamId);
    const memberRef = entryRef.collection("members").doc(callerUid);

    return await db.runTransaction(async (tx) => {
      const [tournamentSnap, entrySnap, memberSnap] = await Promise.all([
        tx.get(tournamentRef),
        tx.get(entryRef),
        tx.get(memberRef),
      ]);
      if (!tournamentSnap.exists) {
        throw new HttpsError("not-found", "TOURNAMENT_NOT_FOUND");
      }
      const tournament = tournamentSnap.data() || {};
      if (!isTeamFlowTournamentData(tournament)) {
        throw new HttpsError("failed-precondition", "TOURNAMENT_NOT_FRIENDLY");
      }
      if (!isTournamentRegistrationOpenForData(tournament)) {
        throw new HttpsError("failed-precondition", "TOURNAMENT_REGISTRATION_NOT_OPEN");
      }
      if (!entrySnap.exists) {
        throw new HttpsError("not-found", "TOURNAMENT_ENTRY_NOT_FOUND");
      }

      const entry = entrySnap.data() || {};
      const entryStatus = String(entry.entryStatus || "").trim().toLowerCase();
      if (entryStatus !== "host" && entryStatus !== "approved") {
        throw new HttpsError("failed-precondition", "TOURNAMENT_ENTRY_NOT_APPROVED");
      }

      // 2026-06-12 盃賽/聯賽：每隊參賽名單上限（competitionConfig.maxRosterSize，0 = 不限）
      const rosterMode = getTournamentModeFromData(tournament);
      const rosterConfig = sanitizeTournamentCompetitionConfig(tournament.competitionConfig);
      if (rosterMode !== "friendly" && rosterConfig.maxRosterSize > 0) {
        const rosterSnap = await tx.get(entryRef.collection("members"));
        if (rosterSnap.size >= rosterConfig.maxRosterSize) {
          throw new HttpsError("failed-precondition", "TOURNAMENT_ROSTER_FULL");
        }
      }

      const teamDoc = await getTeamDocByTeamIdInTransaction(tx, teamId);
      if (!teamDoc) {
        throw new HttpsError("not-found", "TEAM_NOT_FOUND");
      }
      const isOfficer = isTournamentTeamOfficerForData(teamDoc.data, callerUid);
      if (!isOfficer && !isUserDataInTeam(callerUserData, teamId)) {
        throw new HttpsError("permission-denied", "ONLY_TEAM_MEMBER_CAN_JOIN_ROSTER");
      }

      const entriesSnap = await tx.get(tournamentRef.collection("entries"));
      const membershipRefs = entriesSnap.docs
        .filter(doc => {
          const data = doc.data() || {};
          const status = String(data.entryStatus || "").trim().toLowerCase();
          return status === "host" || status === "approved";
        })
        .map(doc => tournamentRef.collection("entries").doc(doc.id).collection("members").doc(callerUid));
      const membershipSnaps = [];
      for (const ref of membershipRefs) {
        membershipSnaps.push(await tx.get(ref));
      }
      const existingMembership = membershipSnaps.find(snap => snap.exists);
      if (existingMembership && existingMembership.ref.path !== memberRef.path) {
        throw new HttpsError("failed-precondition", "ALREADY_JOINED_ANOTHER_TOURNAMENT_TEAM");
      }
      if (memberSnap.exists) {
        return { status: "joined", alreadyJoined: true, teamId };
      }

      tx.set(memberRef, {
        uid: callerUid,
        name: callerName,
        joinedAt: FieldValue.serverTimestamp(),
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
      tx.update(entryRef, { updatedAt: FieldValue.serverTimestamp() });
      return { status: "joined", teamId };
    });
  }
);

exports.leaveFriendlyTournamentRoster = onCall(
  { region: "asia-east1", timeoutSeconds: 30, memory: "512MiB" },
  async (request) => {
    if (!request.auth?.uid) {
      throw new HttpsError("unauthenticated", "AUTH_REQUIRED");
    }

    const callerUid = request.auth.uid;
    const tournamentId = String(request.data?.tournamentId || "").trim();
    if (!tournamentId) {
      throw new HttpsError("invalid-argument", "TOURNAMENT_ID_REQUIRED");
    }

    const tournamentRef = db.collection("tournaments").doc(tournamentId);
    return await db.runTransaction(async (tx) => {
      const tournamentSnap = await tx.get(tournamentRef);
      if (!tournamentSnap.exists) {
        throw new HttpsError("not-found", "TOURNAMENT_NOT_FOUND");
      }
      const tournament = tournamentSnap.data() || {};
      if (!isTeamFlowTournamentData(tournament)) {
        throw new HttpsError("failed-precondition", "TOURNAMENT_NOT_FRIENDLY");
      }
      if (!isTournamentRegistrationOpenForData(tournament)) {
        throw new HttpsError("failed-precondition", "TOURNAMENT_REGISTRATION_NOT_OPEN");
      }

      const entriesSnap = await tx.get(tournamentRef.collection("entries"));
      const memberRefs = entriesSnap.docs
        .filter(doc => {
          const data = doc.data() || {};
          const status = String(data.entryStatus || "").trim().toLowerCase();
          return status === "host" || status === "approved";
        })
        .map(doc => tournamentRef.collection("entries").doc(doc.id).collection("members").doc(callerUid));
      const memberSnaps = [];
      for (const ref of memberRefs) {
        memberSnaps.push(await tx.get(ref));
      }
      const removedTeamIds = [];
      memberSnaps.forEach((snap) => {
        if (!snap.exists) return;
        const entryTeamId = snap.ref.parent.parent?.id || "";
        tx.delete(snap.ref);
        if (entryTeamId) {
          removedTeamIds.push(entryTeamId);
          tx.update(tournamentRef.collection("entries").doc(entryTeamId), {
            updatedAt: FieldValue.serverTimestamp(),
          });
        }
      });
      return { status: "left", removedTeamIds };
    });
  }
);

exports.removeFriendlyTournamentEntry = onCall(
  { region: "asia-east1", timeoutSeconds: 30, memory: "512MiB" },
  async (request) => {
    if (!request.auth?.uid) {
      throw new HttpsError("unauthenticated", "AUTH_REQUIRED");
    }

    const callerUid = request.auth.uid;
    const tournamentId = String(request.data?.tournamentId || "").trim();
    const teamId = String(request.data?.teamId || "").trim();
    if (!tournamentId || !teamId) {
      throw new HttpsError("invalid-argument", "TOURNAMENT_ID_AND_TEAM_ID_REQUIRED");
    }

    const callerUserDoc = await findUserDocByUidOrLineUserId(callerUid);
    const callerRole = await getCallerRoleWithFallback(request);
    const callerName = String(
      callerUserDoc?.data?.displayName
        || callerUserDoc?.data?.name
        || request.auth.token?.name
        || callerUid
    ).trim();

    const tournamentRef = db.collection("tournaments").doc(tournamentId);
    const entryRef = tournamentRef.collection("entries").doc(teamId);
    const applicationRef = tournamentRef.collection("applications").doc(`ta_${teamId}`);

    return await db.runTransaction(async (tx) => {
      const [tournamentSnap, entrySnap, applicationSnap] = await Promise.all([
        tx.get(tournamentRef),
        tx.get(entryRef),
        tx.get(applicationRef),
      ]);
      if (!tournamentSnap.exists) {
        throw new HttpsError("not-found", "TOURNAMENT_NOT_FOUND");
      }
      const tournament = tournamentSnap.data() || {};
      if (!isTeamFlowTournamentData(tournament)) {
        throw new HttpsError("failed-precondition", "TOURNAMENT_NOT_FRIENDLY");
      }
      if (tournament.ended === true) {
        throw new HttpsError("failed-precondition", "TOURNAMENT_ALREADY_ENDED");
      }
      if (!(await canManageTournamentDataInTransaction(tx, tournament, callerUid, callerRole))) {
        throw new HttpsError("permission-denied", "TOURNAMENT_MANAGE_PERMISSION_REQUIRED");
      }
      if (String(tournament.hostTeamId || "").trim() === teamId) {
        throw new HttpsError("failed-precondition", "HOST_ENTRY_CANNOT_BE_REMOVED");
      }
      if (!entrySnap.exists) {
        throw new HttpsError("not-found", "TOURNAMENT_ENTRY_NOT_FOUND");
      }

      const membersSnap = await tx.get(entryRef.collection("members"));
      const entriesSnap = await tx.get(tournamentRef.collection("entries"));
      membersSnap.docs.forEach(doc => tx.delete(doc.ref));
      tx.delete(entryRef);

      const registeredTeams = buildRegisteredTeamIdsFromEntries(entriesSnap.docs, { removedTeamId: teamId });
      tx.update(tournamentRef, {
        registeredTeams,
        approvedTeamCount: registeredTeams.length,
        updatedAt: FieldValue.serverTimestamp(),
      });
      if (applicationSnap.exists) {
        tx.update(applicationRef, {
          status: "removed",
          removedAt: FieldValue.serverTimestamp(),
          removedByUid: callerUid,
          removedByName: callerName,
          reviewedAt: FieldValue.serverTimestamp(),
          reviewedByUid: callerUid,
          reviewedByName: callerName,
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
      return { status: "removed", teamId, registeredTeams };
    });
  }
);

function validateTournamentIdForDelete(tournamentId) {
  const safeId = String(tournamentId || "").trim();
  if (!safeId || safeId.includes("/")) {
    throw new HttpsError("invalid-argument", "TOURNAMENT_ID_INVALID");
  }
  if (!/^ct_/i.test(safeId)) {
    console.warn("[deleteTournament] deleting legacy tournament id:", safeId);
  }
  return safeId;
}

function assertCanDeleteTournament(callerAccess) {
  if (!callerAccess?.hasPermission("admin.tournaments.delete")) {
    throw new HttpsError("permission-denied", "TOURNAMENT_DELETE_ADMIN_REQUIRED");
  }
}

async function listTournamentDeleteRefs(tournamentRef) {
  const applicationsSnap = await tournamentRef.collection("applications").get();
  const entriesSnap = await tournamentRef.collection("entries").get();
  const childRefs = [];
  const deleted = {
    applications: applicationsSnap.size,
    entries: entriesSnap.size,
    members: 0,
  };

  applicationsSnap.docs.forEach(doc => childRefs.push(doc.ref));
  for (const entryDoc of entriesSnap.docs) {
    const membersSnap = await entryDoc.ref.collection("members").get();
    deleted.members += membersSnap.size;
    membersSnap.docs.forEach(memberDoc => childRefs.push(memberDoc.ref));
    childRefs.push(entryDoc.ref);
  }

  return { childRefs, deleted };
}

async function commitDeleteRefsInChunks(refs, chunkSize = 450) {
  for (let i = 0; i < refs.length; i += chunkSize) {
    const batch = db.batch();
    refs.slice(i, i + chunkSize).forEach(ref => batch.delete(ref));
    await batch.commit();
  }
}

exports.deleteTournament = onCall(
  { region: "asia-east1", timeoutSeconds: 60, memory: "512MiB" },
  async (request) => {
    if (!request.auth?.uid) {
      throw new HttpsError("unauthenticated", "AUTH_REQUIRED");
    }

    const tournamentId = validateTournamentIdForDelete(request.data?.tournamentId);
    const callerAccess = await getCallerAccessContext(request);
    assertCanDeleteTournament(callerAccess);

    const tournamentRef = db.collection("tournaments").doc(tournamentId);
    const tournamentSnap = await tournamentRef.get();
    if (!tournamentSnap.exists) {
      return {
        ok: true,
        tournamentId,
        alreadyDeleted: true,
        deleted: { applications: 0, entries: 0, members: 0, root: 0 },
      };
    }

    let deletePlan;
    try {
      deletePlan = await listTournamentDeleteRefs(tournamentRef);
    } catch (err) {
      console.error("[deleteTournament] failed to scan children:", err);
      throw new HttpsError("internal", "TOURNAMENT_DELETE_SCAN_FAILED");
    }

    const { childRefs, deleted } = deletePlan;
    try {
      if (childRefs.length + 1 <= 450) {
        const batch = db.batch();
        childRefs.forEach(ref => batch.delete(ref));
        batch.delete(tournamentRef);
        await batch.commit();
      } else {
        await commitDeleteRefsInChunks(childRefs);
        const rootBatch = db.batch();
        rootBatch.delete(tournamentRef);
        await rootBatch.commit();
      }
    } catch (err) {
      console.error("[deleteTournament] failed to delete tournament:", {
        tournamentId,
        childCount: childRefs.length,
        err,
      });
      throw new HttpsError("internal", "TOURNAMENT_DELETE_FAILED");
    }

    return {
      ok: true,
      tournamentId,
      deleted: { ...deleted, root: 1 },
    };
  }
);

exports.createCustomToken = onCall.authIndependent("createCustomToken",
  { region: "asia-east1", timeoutSeconds: 15, minInstances: 1 },
  async (request) => {
    const { accessToken } = request.data;
    if (!accessToken || typeof accessToken !== "string") {
      throw new HttpsError("invalid-argument", "accessToken is required");
    }

    if (isLocalDevelopmentCreateCustomTokenRequest(request)) {
      console.warn(
        "[createCustomToken] blocked local development origin",
        getCreateCustomTokenRequestContext(request)
      );
      throw new HttpsError("failed-precondition", "LOCAL_DEVELOPMENT_ORIGIN_NOT_ALLOWED");
    }

    // LOGIN-SPEED ③（顧問 §3.799）：成功路徑分段計時，只記毫秒數，拿一週基準再決定是否並行化。
    const timingStartMs = Date.now();
    let lineDoneMs;
    let lineUserId;
    let lineDisplayNameRaw = "";
    let accessTokenFingerprint = "";
    let channelCheck = null;
    try {
      accessTokenFingerprint = assertLineAccessTokenNotRecentlyRejected(accessToken);
      // 取代了只驗 profile 就簽 token 的流程；為什麼：2026-11-16 顧問 §3.186 授權強化第一步，只記錄不擋。
      // 放在近期拒絕檢查之後（MiMo 審查 P2）：已知壞 token 不再多打一次 verify。
      channelCheck = verifyLineAccessTokenChannel(accessToken);
      const lineProfile = await getLineProfileByAccessToken(accessToken);
      lineUserId = lineProfile.userId;
      lineDisplayNameRaw = lineProfile.displayName;
      lineDoneMs = Date.now();
    } catch (err) {
      console.error("[createCustomToken] LINE Access Token 驗證失敗:", err.message);
      try {
        const profileStatus = getLineProfileApiStatusFromError(err);
        if (err?.code === "line_access_token_invalid_cached" || isInvalidLineAccessTokenStatus(profileStatus)) {
          rememberRejectedLineAccessToken(accessTokenFingerprint || getLineAccessTokenFingerprint(accessToken));
        }
        await writeDedupedAuditEntry({
          action: "login_failure",
          actorRole: "user",
          targetType: "system",
          targetLabel: "LINE login",
          result: "failure",
          source: "cloud_function",
          meta: { reasonCode: "line_access_token_invalid" },
        }, "login_failure_line_access_token_invalid");
      } catch (auditErr) {
        console.warn("[createCustomToken] failed to write login_failure audit log:", auditErr);
      }
      throw new HttpsError("unauthenticated", "LINE 驗證失敗");
    }

    // 授權強化第二步（顧問 §3.310）：verify 與 profile 並行，判定以 verify 為準。
    // 判定出來之前不簽 token、不建立或更新使用者、不寫成功稽核（以下三件事都在這段之後）。
    const rawChannelCheckResult = channelCheck ? await channelCheck : { clientId: "", error: "skipped" };
    const channelDoneMs = Date.now();
    // 沒有 client_id 也沒有錯誤時補上 no_client_id，log 與拒絕快取判斷都看得到（顧問 §3.316；不在無效清單內，不記入拒絕快取）。
    const channelCheckResult = (!rawChannelCheckResult.error && !rawChannelCheckResult.clientId)
      ? { ...rawChannelCheckResult, error: "no_client_id" }
      : rawChannelCheckResult;
    const channelDecision = decideLineChannelCheck(channelCheckResult);
    logger.info("[createCustomToken] channel check", {
      channelId: channelCheckResult.clientId || "",
      matched: LINE_LOGIN_ALLOWED_CHANNEL_IDS.includes(channelCheckResult.clientId),
      error: channelCheckResult.error || undefined,
      decision: channelDecision.decision,
      ...buildLogTraceField(request),
    });
    if (channelDecision.reject) {
      const reasonCode = channelDecision.decision === "reject_mismatch" ? "line_channel_mismatch" : "line_channel_verify_rejected";
      try {
        // 只在 token 確定不能用（channel 不符或 LINE 明確說無效）時記入拒絕快取；關閉放行時的 LINE 端異常不記，避免合法 token 重試被擋 60 秒（Opus 終審 P3）。
        if (channelDecision.decision === "reject_mismatch"
          || LINE_CHANNEL_VERIFY_INVALID_TOKEN_ERRORS.includes(String(channelCheckResult.error || ""))) {
          rememberRejectedLineAccessToken(accessTokenFingerprint || getLineAccessTokenFingerprint(accessToken));
        }
        await writeDedupedAuditEntry({
          action: "login_failure",
          actorRole: "user",
          targetType: "system",
          targetLabel: "LINE login",
          result: "failure",
          source: "cloud_function",
          meta: { reasonCode },
        }, `login_failure_${reasonCode}`);
      } catch (auditErr) {
        console.warn("[createCustomToken] failed to write login_failure audit log:", auditErr);
      }
      throw new HttpsError("unauthenticated", "LINE 驗證失敗");
    }

    const authUser = await ensureAuthUser(lineUserId);
    // 刪除帳號執行中（3a W4）：步驟 ① 會停用 Auth 帳號；在讀寫 users 文件與設定 role 標記之前就拒絕，避免重建任何資料。
    // getUser 本來就有呼叫，不多一次讀取；repo 內沒有其他停用 Auth 帳號的流程，停用專門代表刪除執行中。
    if (authUser && authUser.disabled === true) {
      logger.warn("[createCustomToken] account disabled", { ...buildLogTraceField(request) });
      throw new HttpsError("permission-denied", "ACCOUNT_DELETION_IN_PROGRESS");
    }
    const ensureUserDoneMs = Date.now();
    const login = await findUserDocForLogin(lineUserId);
    const role = login.role;
    const roleDoneMs = Date.now();
    await setRoleClaimMerged(lineUserId, role);
    const claimsDoneMs = Date.now();

    const customToken = await authAdmin.createCustomToken(lineUserId);
    const signDoneMs = Date.now();
    // 存 LINE 暱稱：排在簽好 token 之後，不擋登入；最多等 800ms、失敗只記 log（顧問 §3.900／§3.903）。
    await syncLineDisplayName(login, lineDisplayNameRaw);
    const nameSyncDoneMs = Date.now();
    console.log("[createCustomToken] 成功為 LINE 用戶簽發 Custom Token:", maskLineUserIdForLog(lineUserId), "role=", role);
    try {
      logger.info("[createCustomToken] timing", {
        lineMs: lineDoneMs - timingStartMs,
        channelWaitMs: channelDoneMs - lineDoneMs,
        ensureUserMs: ensureUserDoneMs - channelDoneMs,
        roleMs: roleDoneMs - ensureUserDoneMs,
        claimsMs: claimsDoneMs - roleDoneMs,
        signMs: signDoneMs - claimsDoneMs,
        nameSyncMs: nameSyncDoneMs - signDoneMs,
        // totalMs 維持「到簽好 token」的口徑，跟上線前一週基準可比；含存 LINE 暱稱的總時間另記 totalWithNameSyncMs（顧問 §3.909）。
        totalMs: signDoneMs - timingStartMs,
        totalWithNameSyncMs: nameSyncDoneMs - timingStartMs,
      });
    } catch (_) {
      // 刻意吞掉（R-CF-002 例外，顧問 §3.808）：這行只是量測用 log，不是主操作；token 已簽好，
      // log 失敗不能讓登入失敗，也不再另記 log（避免 logger 本身故障時連環拋錯）。
    }
    return { customToken, role };
  }
);

exports.issueQaTestToken = createIssueQaTestTokenCallable({
  onCall: onCall.authIndependentFor("issueQaTestToken"),
  HttpsError,
  db,
  authAdmin,
  secret: QA_TEST_PASSWORD,
  writeAuditEntry,
  writeDedupedAuditEntry,
});

// 3b 審查專用登入：登入類，不經審查守門（handler 不讀 request 的登入身分）；App Check 未使用。
exports.issueReviewerToken = createIssueReviewerTokenCallable({
  onCall: onCall.authIndependentFor("issueReviewerToken"),
  HttpsError,
  db,
  authAdmin,
  secret: REVIEWER_LOGIN_PASSWORD,
  writeAuditEntry,
  writeDedupedAuditEntry,
});

exports.writeAuditLog = onCall(
  { region: "asia-east1", timeoutSeconds: 15 },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }
    if (!normalizeAuditEnum(request.data?.action, ALLOWED_AUDIT_ACTIONS)) {
      throw new HttpsError("invalid-argument", "Unsupported audit action");
    }

    const payload = request.data || {};
    const callerUid = request.auth.uid;
    const callerRole = await getCallerRoleWithFallback(request);
    const callerUser = await findUserDocByUidOrLineUserId(callerUid);
    let authDisplayName = "";
    try {
      const authUser = await authAdmin.getUser(callerUid);
      authDisplayName = getDisplayNameFromAuthRecord(authUser, "");
    } catch (_) {}
    const actorName = normalizeAuditText(
      callerUser?.data?.displayName
        || callerUser?.data?.name
        || authDisplayName
        || request.auth.token?.name
        || callerUid,
      80
    );

    const entry = await writeAuditEntry({
      actorUid: callerUid,
      actorName,
      actorRole: callerRole,
      action: payload.action,
      targetType: payload.targetType,
      targetId: payload.targetId,
      targetLabel: payload.targetLabel,
      result: payload.result,
      source: payload.source || "web",
      meta: payload.meta,
    });

    return {
      success: true,
      dayKey: entry.dayKey,
      timeKey: entry.timeKey,
    };
  }
);

exports.backfillAuditActorNames = onCall(
  { region: "asia-east1", timeoutSeconds: 60 },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }

    const callerRole = await getCallerRoleWithFallback(request);
    if (callerRole !== "super_admin") {
      throw new HttpsError("permission-denied", "Super admin only");
    }

    const callerUid = request.auth.uid;
    const callerUser = await findUserDocByUidOrLineUserId(callerUid);
    let authDisplayName = "";
    try {
      const authUser = await authAdmin.getUser(callerUid);
      authDisplayName = getDisplayNameFromAuthRecord(authUser, "");
    } catch (_) {}
    const operatorName = normalizeAuditText(
      callerUser?.data?.displayName
        || callerUser?.data?.name
        || authDisplayName
        || request.auth.token?.name
        || callerUid,
      80
    );

    const requestedDayKey = String(request.data?.dayKey || "").replace(/\D/g, "").slice(0, 8);
    const dayKey = requestedDayKey || getTaipeiAuditDateInfo(new Date()).dayKey;
    if (dayKey.length !== 8) {
      throw new HttpsError("invalid-argument", "dayKey must be YYYYMMDD");
    }

    const snapshot = await db.collection("auditLogsByDay")
      .doc(dayKey)
      .collection("auditEntries")
      .get();

    if (snapshot.empty) {
      return {
        success: true,
        dayKey,
        scanned: 0,
        updated: 0,
      };
    }

    let scanned = 0;
    let updated = 0;
    let batch = db.batch();
    let pendingWrites = 0;
    const updatedUsers = new Map();

    for (const doc of snapshot.docs) {
      scanned += 1;
      const data = doc.data() || {};
      const actorUid = String(data.actorUid || "").trim();
      const actorName = String(data.actorName || "").trim();
      if (!actorUid) continue;
      if (actorName && actorName !== actorUid) continue;

      const resolvedName = await resolveAuditActorName(actorUid, actorUid);
      if (!resolvedName || resolvedName === actorUid) continue;

      batch.update(doc.ref, { actorName: resolvedName });
      if (!updatedUsers.has(actorUid)) {
        updatedUsers.set(actorUid, resolvedName);
      }
      updated += 1;
      pendingWrites += 1;

      if (pendingWrites >= 400) {
        await batch.commit();
        batch = db.batch();
        pendingWrites = 0;
      }
    }

    if (pendingWrites > 0) {
      await batch.commit();
    }

    const uniqueUsers = updatedUsers.size;
    if (updated > 0) {
      const previewUsers = Array.from(updatedUsers.entries())
        .slice(0, 8)
        .map(([uid, name]) => `${name}（${uid}）`);
      const extraCount = Math.max(0, uniqueUsers - previewUsers.length);
      const dateLabel = `${dayKey.slice(0, 4)}-${dayKey.slice(4, 6)}-${dayKey.slice(6, 8)}`;
      const summary = previewUsers.join("、");
      const content = `補齊 ${dateLabel} 稽核日誌暱稱，共 ${updated} 筆紀錄、${uniqueUsers} 位用戶${summary ? `：${summary}` : ""}${extraCount > 0 ? ` 等 ${uniqueUsers} 位用戶` : ""}`;
      try {
        await writeOperationLog({
          operator: operatorName,
          type: "audit_backfill",
          typeName: "稽核暱稱補齊",
          content,
        });
      } catch (opLogErr) {
        console.warn("[backfillAuditActorNames] failed to write operation log:", opLogErr);
      }
    }

    return {
      success: true,
      dayKey,
      scanned,
      updated,
      uniqueUsers,
    };
  }
);

exports.ensureNotificationTemplates = onCall(
  { region: "asia-east1", timeoutSeconds: 15 },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }

    const templates = await ensureDefaultNotificationTemplates();
    return { templates };
  }
);

exports.syncUserRole = onCall(
  { region: "asia-east1", timeoutSeconds: 15 },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }

    const access = await getCallerAccessContext(request);
    if (!access.hasPermission(ADMIN_USER_CHANGE_ROLE_PERMISSION)) {
      throw new HttpsError("permission-denied", "Missing role-change permission");
    }

    const { targetUid } = request.data || {};
    if (!targetUid || typeof targetUid !== "string") {
      throw new HttpsError("invalid-argument", "targetUid is required");
    }

    const targetUser = await findUserDocByUidOrLineUserId(targetUid);
    if (!targetUser) {
      throw new HttpsError("not-found", "Target user not found");
    }
    const resolvedTargetUid = getAuthUidFromUserDoc(targetUser, targetUid);
    const targetRole = normalizeRole(targetUser.data?.role);

    await ensureAuthUser(resolvedTargetUid);
    await setRoleClaimMerged(resolvedTargetUid, targetRole);

    console.log("[syncUserRole] synced claims", {
      callerUid: request.auth.uid,
      callerRole: access.role,
      targetUid: resolvedTargetUid,
      targetDocId: targetUser.docId,
      targetRole,
    });

    return {
      success: true,
      targetUid: resolvedTargetUid,
      targetDocId: targetUser.docId,
      role: targetRole,
    };
  }
);

exports.adminManageUser = onCall(
  { region: "asia-east1", timeoutSeconds: 30 },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }

    const access = await getCallerAccessContext(request);
    const callerUid = request.auth.uid;
    const { targetUid, profileUpdates, restrictionUpdate, roleChange } = request.data || {};
    if (!targetUid || typeof targetUid !== "string") {
      throw new HttpsError("invalid-argument", "targetUid is required");
    }

    const targetUser = await findUserDocByUidOrLineUserId(targetUid);
    if (!targetUser) {
      throw new HttpsError("not-found", "Target user not found");
    }

    const targetData = targetUser.data || {};
    const resolvedTargetUid = getAuthUidFromUserDoc(targetUser, targetUid);
    const targetRole = normalizeRole(targetData.role);
    const isTargetSuperAdmin = targetRole === "super_admin";
    if (!access.isSuperAdmin && isTargetSuperAdmin) {
      throw new HttpsError("permission-denied", "Cannot manage super admin");
    }

    const nextUpdates = {};
    const sanitizedProfileUpdates = sanitizeAdminManagedProfileUpdates(profileUpdates);
    if (hasAnyOwnKeys(sanitizedProfileUpdates)) {
      if (!access.hasPermission(ADMIN_USER_EDIT_PROFILE_PERMISSION)) {
        throw new HttpsError("permission-denied", "Missing profile edit permission");
      }
      Object.assign(nextUpdates, sanitizedProfileUpdates);
    }

    let roleGraph;
    if (restrictionUpdate != null || roleChange) {
      try {
        const loadRoleGraph = createRoleGraphLoader({ db });
        roleGraph = await loadRoleGraph();
      } catch (err) {
        logger.error("adminManageUser role graph unavailable", {
          function: "adminManageUser",
          reasonCode: "role_graph_unavailable",
          callerRole: normalizeRole(access.role),
          targetRole,
          error: String(err && err.message),
        });
        throw new HttpsError("unavailable", "Role configuration temporarily unavailable");
      }
    }

    const decision = decideAdminManageUser({
      access,
      callerUid,
      resolvedTargetUid,
      targetRole,
      roleGraph,
      restrictionUpdate,
      roleChange,
      builtinLevels: ROLE_LEVELS,
      permissionCodes: {
        restrict: ADMIN_USER_RESTRICT_PERMISSION,
        changeRole: ADMIN_USER_CHANGE_ROLE_PERMISSION,
      },
    });
    if (!decision.ok) {
      logger.warn("adminManageUser authorization rejected", {
        function: "adminManageUser",
        reasonCode: decision.reasonCode,
        callerRole: normalizeRole(access.role),
        targetRole,
      });
      const message = decision.reasonCode === "self_restrict"
        ? "Cannot restrict yourself"
        : decision.code === "permission-denied"
          ? "無法執行此管理操作"
          : decision.code === "invalid-argument"
            ? "Invalid role change request"
            : "Role configuration is invalid or contains an unknown role";
      throw new HttpsError(decision.code, message);
    }
    if (decision.observe) {
      logger.warn("adminManageUser target role dangling", {
        function: "adminManageUser",
        reasonCode: decision.observe,
        callerRole: normalizeRole(access.role),
        targetRole,
      });
    }

    if (restrictionUpdate != null) {
      const callerUser = await findUserDocByUidOrLineUserId(callerUid);
      let authDisplayName = "";
      try {
        const authUser = await authAdmin.getUser(callerUid);
        authDisplayName = getDisplayNameFromAuthRecord(authUser, "");
      } catch (_) {}
      const actorName = normalizeAuditText(
        callerUser?.data?.displayName
          || callerUser?.data?.name
          || authDisplayName
          || request.auth.token?.name
          || callerUid,
        80
      );
      const nextRestricted = restrictionUpdate === true
        || restrictionUpdate?.restricted === true
        || restrictionUpdate?.isRestricted === true;
      nextUpdates.isRestricted = nextRestricted;
      nextUpdates.restrictedAt = nextRestricted ? FieldValue.serverTimestamp() : null;
      nextUpdates.restrictedByUid = nextRestricted ? callerUid : null;
      nextUpdates.restrictedByName = nextRestricted ? actorName : null;
    }

    if (typeof decision.nextRole === "string") {
      const { nextRole, nextManualRole } = decision;
      nextUpdates.role = nextRole;
      nextUpdates.manualRole = nextManualRole;
      nextUpdates.isAdmin = ["admin", "super_admin"].includes(normalizeBuiltInRole(nextRole));
      nextUpdates.claims = {
        ...(targetData.claims && typeof targetData.claims === "object" ? targetData.claims : {}),
        role: nextRole,
      };
      nextUpdates.claimsUpdatedAt = FieldValue.serverTimestamp();
    }

    if (!hasAnyOwnKeys(nextUpdates)) {
      throw new HttpsError("invalid-argument", "No supported updates requested");
    }

    // 會員資料讀取強化第二版：電話、信箱只寫 users/{docId}/profilePrivate/profile，不再寫回根文件。
    const privateUpdates = {};
    ["phone", "email"].forEach((field) => {
      if (Object.prototype.hasOwnProperty.call(nextUpdates, field)) {
        privateUpdates[field] = nextUpdates[field];
        delete nextUpdates[field];
      }
    });
    const targetRootRef = db.collection("users").doc(targetUser.docId);
    nextUpdates.updatedAt = FieldValue.serverTimestamp();
    if (hasAnyOwnKeys(privateUpdates)) {
      const batch = db.batch();
      batch.update(targetRootRef, nextUpdates);
      batch.set(
        targetRootRef.collection("profilePrivate").doc("profile"),
        { ...privateUpdates, updatedAt: FieldValue.serverTimestamp() },
        { merge: true },
      );
      await batch.commit();
    } else {
      await targetRootRef.update(nextUpdates);
    }

    if (typeof nextUpdates.role === "string") {
      await ensureAuthUser(resolvedTargetUid);
      await setRoleClaimMerged(resolvedTargetUid, nextUpdates.role);
    }

    return {
      success: true,
      targetUid: resolvedTargetUid,
      targetDocId: targetUser.docId,
      role: typeof nextUpdates.role === "string" ? nextUpdates.role : targetRole,
      forceRefreshToken: typeof nextUpdates.role === "string" && resolvedTargetUid === callerUid,
    };
  }
);

exports.commitIdentitySettings = onCall(
  { region: "asia-east1", timeoutSeconds: 15, memory: "256MiB" },
  async (request) => {
    if (!request.auth?.uid) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }

    const uid = request.auth.uid;
    const access = await getCallerAccessContext(request);
    if (!canUseSecondaryIdentityAccess(access)) {
      throw new HttpsError("permission-denied", "Secondary identity permission required");
    }
    const commit = normalizeIdentitySettingsCommit(request.data);
    await db
      .collection("users")
      .doc(uid)
      .collection("identityPrivate")
      .doc(SECONDARY_IDENTITY_SETTINGS_DOC_ID)
      .set(commit, { merge: true });

    return {
      success: true,
      profileActiveIdentityId: commit.profileActiveIdentityId,
    };
  }
);

exports.commitSecondaryIdentityAvatar = onCall(
  { region: "asia-east1", timeoutSeconds: 15, memory: "256MiB" },
  async (request) => {
    if (!request.auth?.uid) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }

    const uid = request.auth.uid;
    const access = await getCallerAccessContext(request);
    if (!canUseSecondaryIdentityAccess(access)) {
      throw new HttpsError("permission-denied", "Secondary identity permission required");
    }
    const commit = normalizeSecondaryIdentityAvatarCommit(request.data, uid);
    const settingsRef = db
      .collection("users")
      .doc(uid)
      .collection("identityPrivate")
      .doc(SECONDARY_IDENTITY_SETTINGS_DOC_ID);

    if (commit.clear) {
      await settingsRef.set({
        identities: {
          secondary: {
            identityId: "secondary",
            avatarUrl: null,
            avatarStoragePath: null,
            avatarStorageBucket: null,
            isPrimary: false,
            editable: true,
            updatedAt: FieldValue.serverTimestamp(),
          },
        },
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });

      return { success: true, cleared: true };
    }

    const file = getStorageAdmin()
      .bucket(commit.avatarStorageBucket)
      .file(commit.avatarStoragePath);
    let metadata;
    try {
      [metadata] = await file.getMetadata();
    } catch (err) {
      if (err?.code === 404 || err?.code === "404") {
        throw new HttpsError("failed-precondition", "avatar storage object not found");
      }
      throw err;
    }

    const contentType = String(metadata?.contentType || "");
    const sizeBytes = Number(metadata?.size || 0);
    if (!contentType.match(/^image\//i) || !Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > 2 * 1024 * 1024) {
      throw new HttpsError("failed-precondition", "avatar storage object invalid");
    }

    await settingsRef.set({
      identities: {
        secondary: {
          identityId: "secondary",
          avatarUrl: commit.avatarUrl,
          avatarStoragePath: commit.avatarStoragePath,
          avatarStorageBucket: commit.avatarStorageBucket,
          isPrimary: false,
          editable: true,
          updatedAt: FieldValue.serverTimestamp(),
        },
      },
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });

    return {
      success: true,
      avatarUrl: commit.avatarUrl,
      avatarStoragePath: commit.avatarStoragePath,
    };
  }
);

// 會員主頭像（目前只給 Apple 會員）；邏輯在 main-identity-avatar.js。用 named 包裝，例外清單才對得到動作名。
exports.commitMainIdentityAvatar = onCall.named("commitMainIdentityAvatar",
  { region: "asia-east1", timeoutSeconds: 30, memory: "256MiB", minInstances: 0, maxInstances: 5 },
  createMainIdentityAvatarHandler({ db, FieldValue, HttpsError, logger, authAdmin, getStorageAdmin })
);

// ═══════════════════════════════════════════════════
//  adjustExp — EXP 調整（用戶 EXP / 俱樂部積分）
//  修復：原 client SDK 直寫 users.exp 被 Firestore rules 擋住
// ═══════════════════════════════════════════════════
const ADMIN_EXP_PERMISSION = "admin.exp.entry";

// ── 積分調整授權強化：auto 模式的 requestId 與「目標不是本人」條件 ──
// 代發（只限 admin.exp.entry，第二批）只放行三種規則：complete_activity 正值、register_activity 固定 +10（同 adjustExpInternal）、
// noshow_penalty 雙向；金額上限一律沿用 auto 的 ±100，不另讀規則設定。
const AUTO_EXP_DELEGATED_RULE_KEYS = new Set(["complete_activity", "noshow_penalty", "register_activity"]);
const AUTO_EXP_REGISTER_ACTIVITY_AMOUNT = 10;
// 本人正值只剩一次性規則 line_binding（2026-11-23 第一批，取代原「目標是本人不限規則」）；
// 去重鍵必須是固定形狀（不帶尾段），金額必須等於 siteConfig/autoExpRules 的設定值。
const AUTO_EXP_SELF_ONE_TIME_RULE_KEY = "line_binding";

/** siteConfig/autoExpRules 的金額：數字或整數字串；其他（空字串、非整數、物件、NaN）一律當 0。 */
function parseAutoExpRuleAmount(raw) {
  if (typeof raw === "number") return Number.isInteger(raw) ? raw : 0;
  if (typeof raw === "string" && /^\s*-?\d+\s*$/.test(raw)) return Number(raw.trim());
  return 0;
}

async function authorizeSelfAutoExp({ callerUid, amount, ruleKey, requestId, parsed }) {
  // 扣自己（負值）不會得利，照常放行（含 A 取消報名、放鴿子對帳扣分）。
  if (amount < 0) return;
  const autoLog = { callerUid, ruleKey, hasEventId: false };
  const ruleOk = !!parsed
    && parsed.ruleKey === AUTO_EXP_SELF_ONE_TIME_RULE_KEY
    && requestId === `autoexp_${callerUid}_${AUTO_EXP_SELF_ONE_TIME_RULE_KEY}`
    && (!ruleKey || ruleKey === AUTO_EXP_SELF_ONE_TIME_RULE_KEY);
  if (!ruleOk) throw denyAutoExp("self_rule", autoLog);
  const rulesSnap = await db.collection("siteConfig").doc("autoExpRules").get();
  const configured = parseAutoExpRuleAmount(rulesSnap.exists ? (rulesSnap.data() || {})[AUTO_EXP_SELF_ONE_TIME_RULE_KEY] : undefined);
  if (configured <= 0 || amount !== configured) throw denyAutoExp("self_amount", autoLog);
}
// 格式：autoexp_<目標 uid>_<規則>[_<尾段>]；uid 段不含底線（LINE／QA uid 皆然），以此切段完全比對。
const AUTO_EXP_REQUEST_ID_RE = /^autoexp_([A-Za-z0-9-]{1,128})_(complete_activity|register_activity|cancel_registration|host_activity|line_binding|noshow_penalty|badge_bonus|join_team)(?:_([^\s/]{1,160}))?$/;
// A 的尾段是時間戳或「預期總額_時間戳_段號」（可為負數），不是活動 ID。
const AUTO_EXP_NUMERIC_TAIL_RE = /^-?\d+(?:_-?\d+)*$/;

// requestId 形狀：B `autoexp_<uid>_complete_activity_<eventId>`；A `autoexp_<uid>_<ruleKey>_<時間戳…>`。
function parseAutoExpRequestId(requestId) {
  if (typeof requestId !== "string") return null;
  const match = AUTO_EXP_REQUEST_ID_RE.exec(requestId);
  if (!match) return null;
  const tail = match[3] || "";
  return {
    ownerUid: match[1],
    ruleKey: match[2],
    eventId: tail && !AUTO_EXP_NUMERIC_TAIL_RE.test(tail) ? tail : "",
  };
}

function denyAutoExp(reason, { callerUid, ruleKey, callerRoleLevel = null, hasEventId = false }, code = "permission-denied") {
  logger.warn("autoexp_denied", {
    reason,
    ruleKey: typeof ruleKey === "string" ? ruleKey.slice(0, 40) : "",
    callerRoleLevel,
    hasEventId,
    caller: maskUid(callerUid),
  });
  return new HttpsError(code, "Auto mode target not permitted");
}

// 第二批（2026-11-23，顧問 §3.617，取代「教練以上／活動 owner／delegate／曾主辦過活動即可代發」）：
// 代發（目標不是本人）一律只認 admin.exp.entry；規則白名單與金額限制照舊。
// 「帶活動代號＋目標出席＋後端定去重鍵」留待日後打開完成活動加分時再做（local-only 設計檔）。
async function authorizeDelegatedAutoExp({ request, callerUid, amount, ruleKey, parsed }) {
  const givenRuleKey = typeof ruleKey === "string" ? ruleKey : "";
  const logBase = { callerUid, ruleKey: parsed.ruleKey, hasEventId: !!parsed.eventId };

  if (!AUTO_EXP_DELEGATED_RULE_KEYS.has(parsed.ruleKey) || (givenRuleKey && givenRuleKey !== parsed.ruleKey)) {
    throw denyAutoExp("rule_key", logBase);
  }
  if ((parsed.ruleKey === "register_activity" && amount !== AUTO_EXP_REGISTER_ACTIVITY_AMOUNT)
    || (parsed.ruleKey === "complete_activity" && amount <= 0)) {
    throw denyAutoExp("amount", logBase);
  }

  const access = await getCallerAccessContext(request);
  if (!access.hasPermission(ADMIN_EXP_PERMISSION)) {
    throw denyAutoExp("caller", { ...logBase, callerRoleLevel: ROLE_LEVELS[access.role] || 0 });
  }
}

exports.adjustExp = onCall(
  { region: "asia-east1", timeoutSeconds: 30 },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }

    const callerUid = request.auth.uid;
    const { mode, targets, teamId, amount, reason, operatorLabel, requestId, ruleKey } = request.data || {};

    // ── 冪等性保護（可選）：參數與權限檢查全部通過後才建立，並與 EXP 寫入同一個 batch ──
    const dedupRef = (typeof requestId === "string" && requestId.length > 0)
      ? db.collection("_expDedupe").doc(requestId)
      : null;
    const dedupData = { callerUid, createdAt: FieldValue.serverTimestamp() };
    const isDedupConflict = (e) => !!e && (e.code === 6 || e.code === "already-exists");

    // ── 參數驗證 ──
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount === 0) {
      throw new HttpsError("invalid-argument", "amount must be a non-zero finite number");
    }
    if (typeof reason !== "string" || !reason.trim()) {
      throw new HttpsError("invalid-argument", "reason is required");
    }

    const validModes = ["auto", "manual", "batch", "team", "teamExp"];
    if (!validModes.includes(mode)) {
      throw new HttpsError("invalid-argument", `Invalid mode: ${mode}`);
    }

    // ── 權限檢查 ──
    if (mode === "auto") {
      // auto 模式：任何已登入用戶可觸發，限制幅度 ±100 + 冪等性保護；本人正值只限一次性規則（authorizeSelfAutoExp）
      if (amount < -100 || amount > 100) {
        throw new HttpsError("invalid-argument", "Auto mode amount must be between -100 and +100");
      }
      if (!Array.isArray(targets) || targets.length !== 1) {
        throw new HttpsError("invalid-argument", "Auto mode requires exactly 1 target");
      }
      if (typeof targets[0] !== "string" || !targets[0]) {
        throw new HttpsError("invalid-argument", "Auto mode target must be a non-empty string");
      }
      // requestId：本人可不帶；有帶（或代發）就必須是白名單格式，且 uid 段等於目標
      const parsedRequestId = parseAutoExpRequestId(requestId);
      const autoLog = { callerUid, ruleKey, hasEventId: false };
      const hasRequestId = requestId !== undefined && requestId !== null && requestId !== "";
      if ((hasRequestId || targets[0] !== callerUid) && !parsedRequestId) {
        throw denyAutoExp("request_id", autoLog, "invalid-argument");
      }
      if (parsedRequestId && parsedRequestId.ownerUid !== targets[0]) {
        throw denyAutoExp("request_id_owner", autoLog);
      }
      // 目標是本人須通過本人條件；不是本人須通過代發條件（規則白名單、固定金額、admin.exp.entry）。
      // 舊帳號（users 文件 ID ≠ 登入 UID）：目標文件的 uid／lineUserId 等於呼叫者也算本人，在授權前判定（第二批）。
      let selfTarget = targets[0] === callerUid;
      if (!selfTarget) {
        const targetSnap = await db.collection("users").doc(targets[0]).get();
        const targetData = targetSnap.exists ? (targetSnap.data() || {}) : {};
        selfTarget = targetData.uid === callerUid || targetData.lineUserId === callerUid;
      }
      if (selfTarget) {
        await authorizeSelfAutoExp({ callerUid, amount, ruleKey, requestId, parsed: parsedRequestId });
      } else {
        await authorizeDelegatedAutoExp({ request, callerUid, amount, ruleKey, parsed: parsedRequestId });
      }
    } else {
      // manual / batch / team / teamExp：需要 admin.exp.entry 權限
      const access = await getCallerAccessContext(request);
      if (!access.hasPermission(ADMIN_EXP_PERMISSION)) {
        throw new HttpsError("permission-denied", `Missing permission: ${ADMIN_EXP_PERMISSION}`);
      }
    }

    const safeReason = reason.trim().slice(0, 200);
    const safeOperator = (typeof operatorLabel === "string" && operatorLabel.trim())
      ? operatorLabel.trim().slice(0, 50)
      : "管理員";
    const now = new Date();
    const timeStr = `${String(now.getMonth() + 1).padStart(2, "0")}/${String(now.getDate()).padStart(2, "0")} ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;

    // ═══ 俱樂部積分模式 ═══
    if (mode === "teamExp") {
      if (typeof teamId !== "string" || !teamId) {
        throw new HttpsError("invalid-argument", "teamId is required for teamExp mode");
      }
      const teamRef = db.collection("teams").doc(teamId);
      const teamSnap = await teamRef.get();
      if (!teamSnap.exists) {
        throw new HttpsError("not-found", "Team not found");
      }
      const teamData = teamSnap.data() || {};
      const oldExp = typeof teamData.teamExp === "number" ? teamData.teamExp : 0;
      const newExp = Math.min(10000, Math.max(0, oldExp + amount));

      const log = {
        time: timeStr,
        target: teamData.name || teamId,
        targetId: teamId,
        amount: (amount > 0 ? "+" : "") + amount,
        reason: safeReason,
        operator: safeOperator,
        operatorUid: callerUid,
        createdAt: FieldValue.serverTimestamp(),
      };

      const batch = db.batch();
      batch.update(teamRef, { teamExp: newExp, updatedAt: FieldValue.serverTimestamp() });
      batch.create(db.collection("teamExpLogs").doc(), log);
      if (dedupRef) batch.create(dedupRef, dedupData);
      try {
        await batch.commit();
      } catch (e) {
        if (dedupRef && isDedupConflict(e)) return { success: true, deduplicated: true };
        throw e;
      }

      return { success: true, teamId, oldExp, newExp, teamName: teamData.name || teamId };
    }

    // ═══ 用戶 EXP 模式（manual / batch / team / auto） ═══
    const targetList = [];

    if (mode === "auto") {
      // auto 模式：單一目標，targets[0] 為 uid（數量與型別已在權限檢查驗過）
      targetList.push(targets[0]);
    } else if (mode === "batch" || mode === "team") {
      if (!Array.isArray(targets) || targets.length === 0) {
        throw new HttpsError("invalid-argument", "targets array is required");
      }
      if (targets.length > 50) {
        throw new HttpsError("invalid-argument", "Maximum 50 targets per batch");
      }
      targets.forEach((t) => targetList.push(t));
    } else {
      // manual：單一目標
      if (!Array.isArray(targets) || targets.length !== 1) {
        throw new HttpsError("invalid-argument", "Manual mode requires exactly 1 target");
      }
      targetList.push(targets[0]);
    }

    // 多目標模式各目標分批寫入，去重鍵維持一次建立；單一目標模式併入該目標的 batch。
    const multiTarget = mode === "batch" || mode === "team";
    if (dedupRef && multiTarget) {
      try {
        await dedupRef.create(dedupData);
      } catch (e) {
        if (isDedupConflict(e)) return { success: true, deduplicated: true };
        // 其他錯誤不阻塞（dedup 失敗不影響主流程）
      }
    }

    const results = [];
    for (const targetId of targetList) {
      if (typeof targetId !== "string" || !targetId) continue;
      const targetUser = await findUserDocByUidOrLineUserId(targetId);
      if (!targetUser) {
        results.push({ targetId, success: false, error: "not_found" });
        continue;
      }

      const userData = targetUser.data || {};
      // auto 只認 users docId：查到的文件必須就是目標本身（不經 uid／lineUserId 欄位轉換）
      if (mode === "auto" && targetUser.docId !== targetId) {
        throw denyAutoExp("target_mismatch", { callerUid, ruleKey, hasEventId: false });
      }
      const oldExp = typeof userData.exp === "number" ? userData.exp : 0;
      const newExp = Math.max(0, oldExp + amount);

      const log = {
        time: timeStr,
        uid: userData.uid || userData.lineUserId || targetUser.docId,
        target: userData.displayName || userData.name || targetId,
        amount: (amount > 0 ? "+" : "") + amount,
        reason: safeReason,
        operator: safeOperator,
        operatorUid: callerUid,
        createdAt: FieldValue.serverTimestamp(),
      };
      if (typeof ruleKey === "string" && ruleKey) log.ruleKey = ruleKey;

      const batch = db.batch();
      batch.update(db.collection("users").doc(targetUser.docId), {
        exp: newExp,
        updatedAt: FieldValue.serverTimestamp(),
      });
      batch.create(db.collection("expLogs").doc(), log);
      if (dedupRef && !multiTarget) batch.create(dedupRef, dedupData);
      try {
        await batch.commit();
      } catch (e) {
        if (dedupRef && !multiTarget && isDedupConflict(e)) return { success: true, deduplicated: true };
        throw e;
      }

      results.push({
        targetId,
        docId: targetUser.docId,
        name: userData.displayName || userData.name || targetId,
        oldExp,
        newExp,
        success: true,
      });
    }

    return { success: true, results };
  }
);

// 俱樂部角色只由後端依已儲存的 UID 職位重新計算；忽略前端聲稱的角色。
exports.autoPromoteTeamRole = createAutoPromoteTeamRoleCallable({
  onCall,
  HttpsError,
  db,
  FieldValue,
  roleLevels: ROLE_LEVELS,
  normalizeRole,
  getCallerAccessContext,
  ensureAuthUser,
  setRoleClaimMerged,
  isTeamStaff: isTeamStaffForData,
});
// 活動名額變更：遞補／降級在 transaction 內完成（取代舊站前端 _adjustWaitlistOnCapacityChange 的直寫）。
exports.adjustEventCapacity = createAdjustEventCapacityCallable({
  onCall,
  HttpsError,
  db,
  FieldValue,
  getCallerAccessContext,
  canManageSingleEventRosterForAccess,
  getEventCapacityEditAccess,
  canEditEventCapacityForAccess,
  getEventDocByPublicIdInTransaction,
  isCourseLinkedEventData,
  promoteWaitlistForAvailableSeats,
  demoteConfirmedRegistrationsToCapacity,
  sortWaitlistCandidates,
  rebuildOccupancy,
  preserveUpcomingEventOccupancyStatus,
  findActivityRecordForRegistration,
  normalizeTeamReservationSummaries,
  registrationTeamReservationTeamId,
});
// 名單狀態調整：重用既有授權與投影 helper，課程連動仍由原 Callable 處理。
exports.forceDemoteToWaitlist = createForceDemoteCallable({
  onCall,
  HttpsError,
  db,
  FieldValue,
  logger,
  sanitizeStr,
  maskId: maskRosterId,
  getCallerAccessContext,
  getEventDocByPublicIdInTransaction,
  canOperateEventSiteForAccess,
  canRemoveConfirmedParticipantForAccess,
  isCourseLinkedEventData,
  isCourseLinkedRegistrationData,
  rebuildOccupancy,
  preserveUpcomingEventOccupancyStatus,
  findActivityRecordForRegistration,
  promoteWaitlistForAvailableSeats,
  writeInboxNotification,
  writeAuditEntryInternal,
  settleBestEffortPostCommitOps,
  adjustExpInternal,
  claimRequestId: createRosterRequestClaim({ db, FieldValue, Timestamp, now: Date.now, logger }),
});
exports.forcePromoteWaitlist = createForcePromoteCallable({
  onCall,
  HttpsError,
  db,
  FieldValue,
  logger,
  sanitizeStr,
  maskId: maskRosterId,
  getCallerAccessContext,
  getEventDocByPublicIdInTransaction,
  canOperateEventSiteForAccess,
  canRemoveConfirmedParticipantForAccess,
  isCourseLinkedEventData,
  isCourseLinkedRegistrationData,
  rebuildOccupancy,
  preserveUpcomingEventOccupancyStatus,
  findActivityRecordForRegistration,
  promoteWaitlistForAvailableSeats,
  writeInboxNotification,
  writeAuditEntryInternal,
  settleBestEffortPostCommitOps,
  adjustExpInternal,
  claimRequestId: createRosterRequestClaim({ db, FieldValue, Timestamp, now: Date.now, logger }),
});

// 名單確認出席：取代舊站前端 _confirmAllAttendance 的直寫（只用 uid，不以名稱比對）。
exports.confirmEventAttendance = createConfirmEventAttendanceCallable({
  onCall,
  HttpsError,
  db,
  FieldValue,
  getCallerAccessContext,
  canOperateEventSiteForAccess,
  getEventDocByPublicIdInTransaction,
});

// 俱樂部人數重算：teams.members 由伺服器依三個來源計算（取代前端用 adminUsers 快取計算後寫回）。
exports.recountTeamMembers = createRecountTeamMembersCallable({
  onCall,
  HttpsError,
  db,
  FieldValue,
  getCallerAccessContext,
  // 俱樂部賽事數據：重算失敗或人數沒變時補寫 asia-main 投影標記（見 team-member-count.js markProjBestEffort）。
  markClubStatsProj: (teamDocId) => {
    const { CP_DATABASE_ID, writeProjMarks } = require("./club-comp-stats-marks");
    return writeProjMarks(getFirestore(CP_DATABASE_ID), FieldValue, [teamDocId]);
  },
});

// 剔除俱樂部一般隊員：擁有者本人，或既有隊內幹部且 coach 以上（見 team-member-removal.js）。
exports.removeTeamMember = createRemoveTeamMemberCallable({
  onCall,
  HttpsError,
  db,
  FieldValue,
  roleLevels: ROLE_LEVELS,
  getCallerAccessContext,
  buildOperationLogPayload,
});

// 小組專屬邀請連結（見 subgroup-invite.js）：五個 action（create／revoke／list／peek／accept）。
// HMAC secret 只存在 Secret Manager，程式不落值；輪替等於全部連結失效。
const SUBGROUP_INVITE_HMAC_SECRET = defineSecret("SUBGROUP_INVITE_HMAC_SECRET");
exports.subgroupInvite = createSubgroupInviteCallable({
  onCall,
  db,
  HttpsError,
  FieldValue,
  getCallerAccessContext,
  getTeamDocByTeamIdInTransaction,
  isTeamStaffForData,
  buildOperationLogPayload,
  logger,
  shareMiniAppBaseUrl: SHARE_MINI_APP_BASE_URL,
  hmacSecret: SUBGROUP_INVITE_HMAC_SECRET,
});

// T-090g：原子入隊審核（見 team-join-review.js）；A 維持直寫，供 B T-090d 接線。
// 交易成功後由伺服器通知申請者（站內信＋LINE，best-effort）；LINE 走 enqueueLineFromServer。
// club-unify §10：同一交易更新集中文件 joinRequests（Timestamp）並寫操作紀錄（buildOperationLogPayload）。
exports.reviewTeamJoin = createReviewTeamJoinCallable({
  onCall, HttpsError, db, FieldValue, Timestamp, isTeamStaffForData, normalizeRole, buildOperationLogPayload, logger, enqueueLineFromServer,
});

// T-090i：一般用戶建立俱樂部的唯一寫入路徑（見 user-team-create.js）。
exports.createUserTeam = createUserTeamCallable({ onCall, HttpsError, db, FieldValue, logger, contentGate });

// T-090h：自建俱樂部轉移主席（見 team-transfer.js）；交易後站內信通知新舊主席。
exports.transferUserTeam = createTransferUserTeamCallable({
  onCall, HttpsError, db, FieldValue, buildOperationLogPayload, logger,
});

// 站長 12-06（顧問 §3.1323）：一般成員自改本人背號／位置，同俱樂部現任成員背號先搶先贏（見 team-self-match-data.js）。
exports.updateMyTeamMatchData = createUpdateMyTeamMatchDataCallable({
  onCall, HttpsError, db, FieldValue, FieldPath, logger,
});

// 登入憑證層級補寫：交易成功後才更新，失敗由每小時排程重試（見 role-claim-sync.js）。
const { ROLE_CLAIM_SYNC_OPTIONS, createRoleClaimSync } = require("./role-claim-sync");
const roleClaimSync = createRoleClaimSync({
  db, findUserDoc: findUserDocByUidOrLineUserId, normalizeRole, ensureAuthUser, setRoleClaimMerged, logger,
});
exports.retryRoleClaimSync = onSchedule({ ...ROLE_CLAIM_SYNC_OPTIONS }, roleClaimSync.retryRoleClaimSync);

// 刪除俱樂部：可重入分批清成員 users，最後在同一筆交易重算幹部層級並刪 team 文件（見 team-deletion.js）。
exports.deleteTeam = createDeleteTeamCallable({
  onCall,
  HttpsError,
  db,
  FieldValue,
  FieldPath,
  roleLevels: ROLE_LEVELS,
  normalizeRole,
  getCallerAccessContext,
  syncRoleClaim: roleClaimSync.syncRoleClaim,
  buildOperationLogPayload,
  defaultNotificationTemplates: DEFAULT_NOTIFICATION_TEMPLATES,
});

// T-076a: hard-delete only the event parent and atomically retain minimal audit data.
exports.deleteEvent = createDeleteEventCallable({
  onCall,
  HttpsError,
  db,
  courseLinkedEventManagedByCourseError,
  buildOperationLogPayload,
  logger,
});



exports.backfillRoleClaims = onCall(
  { region: "asia-east1", timeoutSeconds: 120 },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }

    const callerRole = await getCallerRoleWithFallback(request);
    if (callerRole !== "super_admin") {
      throw new HttpsError("permission-denied", "Super admin only");
    }

    const rawLimit = Number(request.data?.limit);
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(200, Math.floor(rawLimit)))
      : 100;
    const dryRun = request.data?.dryRun === true;
    const startAfterDocId = (typeof request.data?.startAfterDocId === "string" && request.data.startAfterDocId)
      ? request.data.startAfterDocId
      : null;

    let query = db.collection("users")
      .orderBy(FieldPath.documentId())
      .limit(limit);
    if (startAfterDocId) {
      query = query.startAfter(startAfterDocId);
    }

    const snap = await query.get();
    const failures = [];
    let updated = 0;
    let legacyResolved = 0;

    for (const doc of snap.docs) {
      const data = doc.data() || {};
      const targetUid = getAuthUidFromUserDoc({ docId: doc.id, data }, doc.id);
      const role = normalizeRole(data.role);
      const isLegacyResolved = targetUid !== doc.id;
      if (isLegacyResolved) legacyResolved += 1;

      try {
        if (!dryRun) {
          await ensureAuthUser(targetUid);
          await setRoleClaimMerged(targetUid, role);
        }
        updated += 1;
      } catch (err) {
        failures.push({
          docId: doc.id,
          targetUid,
          role,
          code: getAuthErrorCode(err),
          message: err?.message || String(err),
        });
      }
    }

    const nextCursor = snap.size === limit ? snap.docs[snap.docs.length - 1].id : null;
    const result = {
      success: failures.length === 0,
      dryRun,
      limit,
      processed: snap.size,
      updated,
      failed: failures.length,
      legacyResolved,
      nextCursor,
      hasMore: !!nextCursor,
      failures: failures.slice(0, 20),
    };

    console.log("[backfillRoleClaims] batch result", {
      callerUid: request.auth.uid,
      callerRole,
      dryRun,
      startAfterDocId,
      ...result,
    });

    return result;
  }
);

// 活動取消、時間地點改變的 iPhone App 推播：跟著下面這支 Callable 的每位收件人走，和 LINE 互不影響。
const iosPushEventNotice = createIosPushEventNotice({
  db,
  FieldValue,
  logger,
  decide: decideRelation,
  queries: notificationRelationQueries,
  findRecipient: findUserDocByUidOrLineUserId,
  authUidOf: getAuthUidFromUserDoc,
  getEvent: getEventDocByPublicId,
});

exports.enqueuePrivilegedLineNotification = onCall(
  { region: "asia-east1", timeoutSeconds: 15 },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }

    const callerRole = await getCallerRoleWithFallback(request);
    const source = normalizeLineNotificationText(request.data?.source, 120) || "client:unknown";
    // 防護：每呼叫者節流
    await notificationGuards.enforceCallerLimit({ kind: "enqueue", callerUid: request.auth.uid, callerRole, source });

    const uid = normalizeLineNotificationText(request.data?.uid, 128);
    const title = normalizeLineNotificationText(notificationGuards.stripControlChars(request.data?.title), 200);
    const body = normalizeLineNotificationText(notificationGuards.stripControlChars(request.data?.body), 2000);
    const category = normalizeLineNotificationCategory(request.data?.category);
    const dedupeKey = normalizeLineNotificationText(request.data?.dedupeKey, 160);

    if (!uid || !title || !body || !category) {
      throw new HttpsError("invalid-argument", "uid/title/body/category are required");
    }
    // 防護：source 格式驗證；未知 source 只記錄不擋
    if (!notificationGuards.isValidSourceFormat(source)) {
      notificationGuards.logSourceFormatRejected({ callerUid: request.auth.uid });
      throw new HttpsError("invalid-argument", "invalid source");
    }
    notificationGuards.logUnknownSource({ callerUid: request.auth.uid, source, category });

    // App 推播要放在「沒綁 LINE 就提早結束」之前；它自己查關係與資格，不丟錯、不改本 Callable 的回傳
    await iosPushEventNotice.notify({
      source, data: request.data, callerUid: request.auth.uid, callerRole, recipientUid: uid,
    });

    // 找收件者、綁定與個人設定、通知開關（與伺服器內部路徑 enqueueLineFromServer 共用，見下方）
    const recipient = await resolveLineNotificationRecipient({ uid, category, source });
    if (recipient.skipped) {
      return { queued: false, skipped: true, reason: recipient.skipped };
    }
    const { found, targetUid } = recipient;
    // 防護：呼叫者與收件者的關係檢查（deny 不入列、不扣每日額度與全域池；強制與否只由伺服器常數決定）
    const relation = await notificationRelation.check({
      kind: "enqueue",
      callerUid: request.auth.uid,
      callerRole,
      source,
      data: request.data,
      recipientUid: uid,
      recipientFound: found,
    });
    if (relation.outcome === "skip") return { queued: false, skipped: true, reason: "notification_skipped" };
    if (relation.outcome === "deny") throw new HttpsError("permission-denied", "NOT_ALLOWED");
    // 池別只由伺服器決定，不讀 request.data.pool
    const pool = selectEnqueuePool({
      staff: notificationGuards.isStaffRole(callerRole),
      relationId: relation.relationId,
      limits: NOTIFICATION_GUARD_LIMITS,
      mode: relationMode("R1"),
    });
    const queueId = await queueLineNotificationForRecipient({
      found,
      targetUid,
      title,
      body,
      category,
      source,
      dedupeKey,
      requestedByUid: request.auth.uid,
      requestedByRole: callerRole,
      pool,
      logLabel: "[enqueuePrivilegedLineNotification]",
    });

    return {
      queued: true,
      skipped: false,
      queueId,
    };
  }
);

// T-090g 顧問裁定（方案 A）：自 enqueuePrivilegedLineNotification 等價抽出「找收件者、綁定與個人設定、通知開關」
// 與「每日上限、入列」，供 Callable 與伺服器內部路徑共用；Callable 的守門順序與回傳不變。
// 回傳 { skipped: reason } 或 { found, targetUid }。
async function resolveLineNotificationRecipient({ uid, category, source }) {
  const found = await findUserDocByUidOrLineUserId(uid);
  if (!found) return { skipped: "target_not_found" };
  // 刪除帳號申請中（3a W3：送出即停 LINE 通知；撤回時伺服器清掉此旗標即恢復，不動 lineNotify 綁定）
  if (found.data?.accountDeletionPending === true) return { skipped: "account_deletion_pending" };

  const lineNotify = (found.data && typeof found.data.lineNotify === "object")
    ? found.data.lineNotify
    : {};
  const settings = {
    activity: true,
    system: true,
    tournament: false,
    ...((lineNotify.settings && typeof lineNotify.settings === "object")
      ? lineNotify.settings
      : {}),
  };
  const settingsKey = getLineNotificationSettingsKey(category);
  if (!lineNotify.bound) return { skipped: "not_bound" };
  if (!settings[settingsKey]) return { skipped: "category_disabled" };

  const targetUid = getLineRecipientUidFromUserDoc(found, uid);
  // Apple 會員沒有 LINE。對外一律回 not_bound，不透露對方的登入方式。
  if (await notificationGuards.shouldSkipLineForApple(targetUid, "resolve_recipient")) {
    return { skipped: "not_bound" };
  }

  const notificationToggles = await getNotificationTogglesWithFallback(source);
  if (shouldSkipLineNotificationByToggles(category, source, notificationToggles)) {
    return { skipped: "notification_toggle_disabled" };
  }
  return { found, targetUid };
}

// 防護：每日上限（呼叫者／目標／全域池，僅計實際入列）後寫入 linePushQueue；回傳 queueId。
async function queueLineNotificationForRecipient({
  found, targetUid, title, body, category, source, dedupeKey, requestedByUid, requestedByRole, pool, logLabel,
}) {
  const queuePayload = {
    uid: targetUid,
    targetDocId: found.docId,
    title,
    body,
    category,
    status: "pending",
    createdAt: FieldValue.serverTimestamp(),
    source,
    requestedByUid,
    requestedByRole,
    pool,
  };
  if (dedupeKey) queuePayload.dedupeKey = dedupeKey;

  await notificationGuards.enforceDailyLimits({ callerUid: requestedByUid, callerRole: requestedByRole, targetUid, source, pool });
  const ref = await db.collection("linePushQueue").add(queuePayload);
  console.log(`${logLabel} queued`, {
    queueId: ref.id,
    source,
    requestedByUid: maskUid(requestedByUid),
    requestedByRole,
    targetUid: maskUid(targetUid),
    category,
  });
  return ref.id;
}

// 伺服器內部路徑（例如 reviewTeamJoin 交易成功後通知申請者）：收件人由呼叫端在伺服器端核對，
// 不經 notificationRelation（該守門只在兩個客戶端 Callable 內，request.data 無法觸發本函式）。
// 綁定、個人設定、通知開關與每日上限照常；requestedByUid／requestedByRole 為觸發通知的使用者，
// 每日上限與客戶端路徑相同以其身分計入，pool 依其角色決定（同 Callable：非 R1 時 staff／user）。
async function enqueueLineFromServer({ uid, title, body, category, source, dedupeKey, requestedByUid, requestedByRole }) {
  const safeUid = normalizeLineNotificationText(uid, 128);
  const safeTitle = normalizeLineNotificationText(notificationGuards.stripControlChars(title), 200);
  const safeBody = normalizeLineNotificationText(notificationGuards.stripControlChars(body), 2000);
  const safeCategory = normalizeLineNotificationCategory(category);
  const safeSource = normalizeLineNotificationText(source, 120);
  const safeDedupeKey = normalizeLineNotificationText(dedupeKey, 160);
  if (!safeUid || !safeTitle || !safeBody || !safeCategory || !notificationGuards.isValidSourceFormat(safeSource)
    || typeof requestedByUid !== "string" || !requestedByUid) {
    throw new Error("INVALID_SERVER_LINE_NOTIFICATION");
  }
  const recipient = await resolveLineNotificationRecipient({ uid: safeUid, category: safeCategory, source: safeSource });
  if (recipient.skipped) return { queued: false, skipped: true, reason: recipient.skipped };
  const pool = selectEnqueuePool({
    staff: notificationGuards.isStaffRole(requestedByRole),
    relationId: null,
    limits: NOTIFICATION_GUARD_LIMITS,
    mode: relationMode("R1"),
  });
  const queueId = await queueLineNotificationForRecipient({
    found: recipient.found,
    targetUid: recipient.targetUid,
    title: safeTitle,
    body: safeBody,
    category: safeCategory,
    source: safeSource,
    dedupeKey: safeDedupeKey,
    requestedByUid,
    requestedByRole,
    pool,
    logLabel: "[enqueueLineFromServer]",
  });
  return { queued: true, skipped: false, queueId };
}

/**
 * processLinePushQueue
 * 監聽 linePushQueue 新文件，透過 LINE Messaging API 發送推播
 */
function createEduCourseHttpsError(code, message, details = undefined) {
  const map = {
    PLAN_NOT_FOUND: "not-found",
    PLAN_INACTIVE: "failed-precondition",
    SIGNUP_CLOSED: "failed-precondition",
    PLAN_ENDED: "failed-precondition",
    PLAN_HIDDEN: "permission-denied",
    NO_STUDENTS: "invalid-argument",
    NO_ELIGIBLE_STUDENTS: "failed-precondition",
    STUDENT_NOT_FOUND: "not-found",
    STUDENT_FORBIDDEN: "permission-denied",
    STUDENT_INACTIVE: "failed-precondition",
    ALREADY_ENROLLED: "already-exists",
    COURSE_FULL: "resource-exhausted",
    ENROLLMENT_NOT_FOUND: "not-found",
    ENROLLMENT_NOT_PENDING: "failed-precondition",
    NO_PENDING_ENROLLMENTS: "failed-precondition",
    TEAM_NOT_FOUND: "not-found",
    PERMISSION_DENIED: "permission-denied",
  };
  return new HttpsError(map[code] || "failed-precondition", message || code, details || { code });
}

function normalizeEduCourseRequestIds(data = {}) {
  const teamId = sanitizeStr(data.teamId, 100);
  const planId = sanitizeStr(data.planId, 100);
  if (!teamId) throw new HttpsError("invalid-argument", "teamId is required");
  if (!planId) throw new HttpsError("invalid-argument", "planId is required");
  return { teamId, planId };
}

function normalizeEduCourseSummaryRequestIds(data = {}) {
  const teamId = sanitizeStr(data.teamId, 100);
  const rawPlanIds = Array.isArray(data.planIds) ? data.planIds : [];
  const planIds = Array.from(new Set(
    rawPlanIds.map((value) => sanitizeStr(value, 100)).filter(Boolean)
  ));
  if (!teamId) throw new HttpsError("invalid-argument", "teamId is required");
  if (!planIds.length) throw new HttpsError("invalid-argument", "planIds is required");
  if (planIds.length > 50) throw new HttpsError("invalid-argument", "planIds exceeds limit");
  return { teamId, planIds };
}

function normalizeEduCourseSessionRequestIds(data = {}) {
  const { teamId, planId } = normalizeEduCourseRequestIds(data);
  const sessionId = sanitizeStr(data.sessionId, 100);
  if (!sessionId) throw new HttpsError("invalid-argument", "sessionId is required");
  return { teamId, planId, sessionId };
}

function isCourseLinkedEventData(eventData) {
  return !!eventData
    && eventData.courseLinked === true
    && sanitizeStr(eventData.courseLinkSource, 80) === COURSE_LINK_SOURCE_EDU_LESSON;
}

function getCourseLinkedEventValidationFailure(eventData, courseLinkId) {
  if (!isCourseLinkedEventData(eventData)) return "event_not_course_linked";
  const safeCourseLinkId = sanitizeStr(courseLinkId, 128);
  if (!safeCourseLinkId || sanitizeStr(eventData.courseLinkId, 128) !== safeCourseLinkId) {
    return "invalid_course_event_link";
  }
  return null;
}

function isPrivateCourseLinkedEventData(eventData) {
  return isCourseLinkedEventData(eventData) && eventData.privateEvent === true;
}

function isCourseLinkedRegistrationData(regData) {
  if (!regData) return false;
  const source = sanitizeStr(regData.source, 80) || sanitizeStr(regData.courseLinkSource, 80);
  const state = sanitizeStr(regData.courseLinkState, 80);
  return source === COURSE_LINK_SOURCE_EDU_LESSON
    || state === COURSE_LINK_STATE_CREATED_BY_COURSE
    || state === COURSE_LINK_STATE_PRIORITY_OVERLAY
    || regData.coursePriority === true
    || !!sanitizeStr(regData.courseLinkId, 128)
    || !!sanitizeStr(regData.courseStudentId, 100);
}

function courseLinkedEventManagedByCourseError() {
  return new HttpsError("failed-precondition", "COURSE_LINKED_EVENT_MANAGED_BY_COURSE", {
    code: "COURSE_LINKED_EVENT_MANAGED_BY_COURSE",
  });
}

function assertOrdinaryEventRegistrationAllowed(eventData) {
  if (!isCourseLinkedEventData(eventData)) return;
  // Ordinary registrations remain allowed on shared course-linked events.
  // Course-owned registrations are reconciled server-side by their exact
  // courseStudentId whenever attendance or roster state changes.
}

function normalizeCourseDatePart(value) {
  const raw = sanitizeStr(value, 20).replace(/-/g, "/");
  const match = raw.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
  if (!match) return raw;
  const year = match[1];
  const month = String(Number(match[2])).padStart(2, "0");
  const day = String(Number(match[3])).padStart(2, "0");
  return year + "/" + month + "/" + day;
}

function normalizeCourseTimePart(value) {
  const raw = sanitizeStr(value, 20);
  const match = raw.match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return raw;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) return "";
  return String(hour).padStart(2, "0") + ":" + String(minute).padStart(2, "0");
}

function normalizeCourseLessonEventDateText(dateValue, startTimeValue, endTimeValue) {
  const date = normalizeCourseDatePart(dateValue);
  const start = normalizeCourseTimePart(startTimeValue);
  const end = normalizeCourseTimePart(endTimeValue);
  if (!date || !start) return "";
  return end ? date + " " + start + "~" + end : date + " " + start;
}

function normalizeNonNegativeInteger(value, fallback = 0) {
  const numberValue = Number(value);
  if (!Number.isFinite(numberValue) || numberValue < 0) return fallback;
  return Math.floor(numberValue);
}

function firstSanitizedString(values, maxLen) {
  for (const value of values) {
    const safe = sanitizeStr(value, maxLen);
    if (safe) return safe;
  }
  return "";
}

function generateCourseConvertedEventId() {
  return "ce_" + Date.now() + "_" + crypto.randomBytes(3).toString("hex");
}

const COURSE_CONVERTED_EVENT_IMAGE_MAX_LENGTH = 900000;
const COURSE_CONVERTED_EVENT_IMAGE_VARIANT_DUPLICATE_MAX_LENGTH = 120000;

function firstCourseConvertedEventImage(values) {
  for (const value of values) {
    if (typeof value !== "string") continue;
    const safe = value.trim();
    if (!safe || safe.length > COURSE_CONVERTED_EVENT_IMAGE_MAX_LENGTH) continue;
    return safe;
  }
  return "";
}

function getCourseConvertedEventImage(plan = {}, session = {}, requestData = {}) {
  return firstCourseConvertedEventImage([
    requestData.courseCoverImage,
    requestData.courseCoverUrl,
    requestData.coverImage,
    requestData.coverUrl,
    requestData.imageUrl,
    requestData.image,
    requestData.imageVariants?.card,
    requestData.imageVariants?.cover,
    requestData.imageVariants?.homeNext,
    session.coverImage,
    session.coverUrl,
    session.imageUrl,
    session.image,
    session.imageVariants?.card,
    session.imageVariants?.cover,
    session.imageVariants?.homeNext,
    plan.coverImage,
    plan.coverUrl,
    plan.imageUrl,
    plan.image,
    plan.imageVariants?.card,
    plan.imageVariants?.cover,
    plan.imageVariants?.homeNext,  ]);
}

function buildCourseConvertedEventImageFields(courseImage, existingVariants = {}, options = {}) {
  const safeImage = firstCourseConvertedEventImage([courseImage]);
  if (!safeImage) {
    return options.includeEmpty ? { image: null, coverImage: "", imageVariants: {} } : {};
  }
  const shouldDuplicateImage = !/^data:image\//i.test(safeImage)
    || safeImage.length <= COURSE_CONVERTED_EVENT_IMAGE_VARIANT_DUPLICATE_MAX_LENGTH;
  if (!shouldDuplicateImage) {
    return {
      image: safeImage,
      coverImage: "",
      imageVariants: {},
    };
  }
  const imageVariants = existingVariants && typeof existingVariants === "object" && !Array.isArray(existingVariants)
    ? { ...existingVariants }
    : {};
  imageVariants.card = safeImage;
  imageVariants.cover = safeImage;
  imageVariants.homeNext = safeImage;
  return {
    image: safeImage,
    coverImage: safeImage,
    imageVariants,
  };
}

function isLikelyUidDisplayValue(value, uidHint = "") {
  const safeValue = sanitizeStr(value, 160);
  if (!safeValue) return false;
  const safeUid = sanitizeStr(uidHint, 160);
  if (safeUid && safeValue === safeUid) return true;
  return /^U[0-9a-f]{16,}$/i.test(safeValue);
}

function firstNonUidCourseCreatorName(values, uidHint, fallback = "") {
  for (const value of values) {
    const safeValue = sanitizeStr(value, 80);
    if (safeValue && !isLikelyUidDisplayValue(safeValue, uidHint)) return safeValue;
  }
  return firstSanitizedString([fallback, uidHint], 80) || uidHint;
}

function resolveCourseConvertedEventCreatorName(callerUserData = {}, authToken = {}, callerUid = "", requestData = {}) {
  return firstSanitizedString([
    requestData.creatorName,
    requestData.displayName,
    requestData.name,
    callerUserData.displayName,
    callerUserData.name,
    callerUserData.lineDisplayName,
    authToken.name,
    authToken.email,
    callerUid,
  ], 80) || callerUid;
}
function buildCourseConvertedEventCreatorSnapshot(callerUserData = {}, callerUid = "", callerName = "") {
  const safeName = firstSanitizedString([callerName, callerUserData.displayName, callerUserData.name, callerUid], 80) || callerUid;
  const avatarUrl = firstCourseConvertedEventImage([
    callerUserData.pictureUrl,
    callerUserData.photoURL,
    callerUserData.avatarUrl,
    callerUserData.avatar,
  ]);
  return {
    uid: callerUid,
    name: safeName,
    displayName: safeName,
    pictureUrl: avatarUrl,
    photoURL: avatarUrl,
    avatarUrl,
  };
}

function buildCourseConvertedEventRepairPatch({ plan, session, requestData, callerUid, callerName, creatorSnapshot, courseLinkId, existingEvent }) {
  const existing = existingEvent || {};
  const existingSnapshot = existing.creatorSnapshot && typeof existing.creatorSnapshot === "object" && !Array.isArray(existing.creatorSnapshot)
    ? existing.creatorSnapshot
    : {};
  const creatorUid = firstSanitizedString([
    existing.creatorUid,
    existingSnapshot.uid,
    callerUid,
  ], 128) || callerUid;
  const creatorDisplayName = firstNonUidCourseCreatorName([
    existing.creatorName,
    existing.organizer,
    existing.hostName,
    existing.host,
    existingSnapshot.displayName,
    existingSnapshot.name,
    existing.creator,
    callerName,
  ], creatorUid, callerName);
  const shouldUseCallerSnapshot = !creatorUid || creatorUid === callerUid;
  const nextCreatorSnapshot = {
    ...existingSnapshot,
    ...(shouldUseCallerSnapshot && creatorSnapshot ? creatorSnapshot : {}),
    uid: creatorUid,
    name: creatorDisplayName,
    displayName: creatorDisplayName,
  };
  const courseImage = getCourseConvertedEventImage(plan, session, requestData);
  const detailsManagedByEvent = existing.courseEventDetailsManagedByEvent === true;
  return {
    ...(detailsManagedByEvent ? {} : {
      type: "course",
      gradient: "linear-gradient(135deg,#0284c7,#075985)",
      privateEvent: true,
      ...buildCourseConvertedEventImageFields(courseImage, existing.imageVariants),
    }),
    courseLinked: true,
    courseLinkSource: COURSE_LINK_SOURCE_EDU_LESSON,
    courseLinkId,
    courseLinkStatus: existing.courseLinkStatus || "active",
    creatorUid,
    creator: creatorDisplayName,
    creatorName: creatorDisplayName,
    organizer: creatorDisplayName,
    creatorSnapshot: nextCreatorSnapshot,
    updatedAt: FieldValue.serverTimestamp(),
  };
}
function courseConvertedEventCapacity(plan, session) {
  const candidates = [
    session.maxCapacity, session.capacity, session.max,
    plan.sessionCapacity, plan.maxCapacity, plan.capacity, plan.max,
  ];
  for (const value of candidates) {
    const normalized = normalizeNonNegativeInteger(value, null);
    if (normalized !== null) return normalized;
  }
  return 0;
}

function buildCourseLessonEventTitle(plan, session) {
  const planName = firstSanitizedString([plan.name, plan.title, plan.planName], 100);
  const sessionTitle = firstSanitizedString([session.title, session.topic, session.focus], 100);
  const sessionNumber = normalizeNonNegativeInteger(session.sessionNumber || session.number || session.lessonNumber, 0);
  const suffix = sessionTitle && sessionTitle !== planName
    ? " - " + sessionTitle
    : (sessionNumber > 0 ? " #" + sessionNumber : "");
  return sanitizeStr((planName || "Course Event") + suffix, 120);
}

function buildCourseLessonConvertedEventData({ eventId, plan, session, requestData, callerUid, callerName, creatorSnapshot, courseLinkId, eventDate, startDate, endDate, max }) {
  const safeCallerName = firstSanitizedString([callerName, callerUid], 80) || callerUid;
  const courseImage = getCourseConvertedEventImage(plan, session, requestData) || null;
  const imageFields = buildCourseConvertedEventImageFields(courseImage, {}, { includeEmpty: true });
  return {
    id: eventId,
    title: buildCourseLessonEventTitle(plan, session),
    type: "course",
    status: "open",
    location: firstSanitizedString([session.location, plan.location], 160),
    date: eventDate,
    startTimestamp: Timestamp.fromDate(startDate),
    endTimestamp: endDate ? Timestamp.fromDate(endDate) : null,
    fee: 0,
    feeEnabled: false,
    max,
    current: 0,
    realCurrent: 0,
    waitlist: 0,
    minAge: 0,
    notes: firstSanitizedString([session.notes, plan.notes], 500),
    ...imageFields,
    sportTag: firstSanitizedString([session.sportTag, plan.sportTag, plan.sport], 80),
    regOpenTime: null,
    creator: safeCallerName,
    creatorName: safeCallerName,
    organizer: safeCallerName,
    creatorUid: callerUid,
    creatorSnapshot: creatorSnapshot || null,
    contact: "",
    gradient: "linear-gradient(135deg,#0284c7,#075985)",
    icon: "",
    countdown: "",
    participants: [],
    waitlistNames: [],
    participantsWithUid: [],
    waitlistWithUid: [],
    teamOnly: false,
    isPublic: false,
    genderRestrictionEnabled: false,
    allowedGender: "",
    privateEvent: true,
    socialLinksEnabled: false,
    socialLinks: [],
    earlyBirdEnabled: false,
    earlyBirdCost: 0,
    earlyBirdPolicyVersion: null,
    regionEnabled: false,
    region: "",
    cities: [],
    creatorTeamId: null,
    creatorTeamName: null,
    creatorTeamIds: [],
    creatorTeamNames: [],
    delegates: [],
    delegateUids: [],
    gpsEnabled: false,
    lat: null,
    lng: null,
    mapAddress: null,
    mapPlaceId: null,
    mapProvider: null,
    mapLocationConfirmed: false,
    mapLocationUpdatedAt: null,
    courseLinked: true,
    courseLinkSource: COURSE_LINK_SOURCE_EDU_LESSON,
    courseLinkId,
    courseLinkStatus: "active",
    schemaVersion: 2,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  };
}

function buildCourseLessonLinkMapping({ eventId, courseLinkId, teamId, planId, sessionId, callerUid }) {
  return {
    eventId,
    courseLinkId,
    courseLinkSource: COURSE_LINK_SOURCE_EDU_LESSON,
    teamId,
    planId,
    sessionId,
    planType: "weekly",
    status: "active",
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
    createdByUid: callerUid,
  };
}

function buildCourseLessonSessionEventLinkPatch({ eventId, courseLinkId, teamId, planId, sessionId }) {
  const safeEventId = sanitizeStr(eventId, 100);
  const safeCourseLinkId = sanitizeStr(courseLinkId, 128);
  return {
    convertedEventId: safeEventId,
    linkedEventId: safeEventId,
    courseLinkId: safeCourseLinkId,
    courseLinkKey: sanitizeStr([teamId, planId, sessionId].map(value => sanitizeStr(value, 100)).join(":"), 360),
    courseLinked: true,
    courseLinkSource: COURSE_LINK_SOURCE_EDU_LESSON,
    courseTeamId: sanitizeStr(teamId, 100),
    coursePlanId: sanitizeStr(planId, 100),
    courseSessionId: sanitizeStr(sessionId, 100),
    updatedAt: FieldValue.serverTimestamp(),
  };
}

function hasEduCourseStaffAccess(teamData, callerUid, access) {
  // 12-07 俱樂部統一（站長 Q1 課程這一半）：自建俱樂部的課程連動在課程重做前仍不開放給幹部，
  // 但補上管理員缺口（super_admin／team.manage_all 可操作）。取代原「自建俱樂部一律 false（含管理員）」。
  if (isUserCreatedTeam(teamData)) return access.isSuperAdmin || access.hasPermission("team.manage_all");
  return isTeamStaffForData(teamData, callerUid)
    || access.isSuperAdmin
    || access.hasPermission("team.manage_all");
}

function normalizeCourseLinkAttendanceKind(kind) {
  const safeKind = sanitizeStr(kind, 20);
  return safeKind === "leave" ? "leave" : "registered";
}

function isActiveRegistration(reg = {}) {
  return reg.status === "confirmed" || reg.status === "waitlisted";
}

function courseLinkedDocIdPart(value, fallback = "item") {
  const safe = safeDedupeIdPart(value).slice(0, 80);
  return safe || fallback;
}

function courseLinkedRegistrationDocId(courseLinkId, studentId) {
  return `course_${courseLinkedDocIdPart(courseLinkId, "link").slice(0, 32)}_${courseLinkedDocIdPart(studentId, "student")}`;
}

function courseLinkedActivityRecordDocId(courseLinkId, studentId) {
  return `course_ar_${courseLinkedDocIdPart(courseLinkId, "link").slice(0, 32)}_${courseLinkedDocIdPart(studentId, "student")}`;
}

function getCourseLinkedStudentName(student, fallbackStudentId) {
  return firstSanitizedString([
    student?.displayName,
    student?.name,
    student?.studentName,
    fallbackStudentId,
  ], 80) || "Course Student";
}

function getCourseLinkedRegistrationUserId(student, fallbackStudentId) {
  return firstSanitizedString([
    student?.selfUid,
    student?.parentUid,
    student?.uid,
    student?.lineUserId,
  ], 128) || `course_student_${courseLinkedDocIdPart(fallbackStudentId, "student")}`;
}

function getCourseLinkedRegistrationOwnerUids(student) {
  return Array.from(new Set([
    sanitizeStr(student?.selfUid, 128),
    sanitizeStr(student?.parentUid, 128),
    sanitizeStr(student?.uid, 128),
    sanitizeStr(student?.lineUserId, 128),
  ].filter(Boolean)));
}

function getCourseLinkedStudentIds(student, fallbackStudentId) {
  return Array.from(new Set([
    sanitizeStr(fallbackStudentId, 100),
    sanitizeStr(student?.id, 100),
    sanitizeStr(student?._docId, 100),
  ].filter(Boolean)));
}

function getCourseLinkedCanonicalStudentId(student, fallbackStudentId) {
  return sanitizeStr(student?.id, 100)
    || sanitizeStr(student?._docId, 100)
    || sanitizeStr(fallbackStudentId, 100);
}

function getCourseLinkedRegistrationKey(reg = {}) {
  const studentId = sanitizeStr(reg.courseStudentId, 100);
  if (!studentId || !isCourseLinkedRegistrationData(reg)) return "";
  return `course_student_${studentId}`;
}

function findCourseLinkedRegistrationForStudent(regs = [], courseLinkId, studentIds = []) {
  const safeLinkId = sanitizeStr(courseLinkId, 128);
  const ids = new Set((Array.isArray(studentIds) ? studentIds : []).map((value) => sanitizeStr(value, 100)).filter(Boolean));
  return (Array.isArray(regs) ? regs : []).find((reg) => {
    if (!isCourseLinkedRegistrationData(reg)) return false;
    if (safeLinkId && sanitizeStr(reg.courseLinkId, 128) && sanitizeStr(reg.courseLinkId, 128) !== safeLinkId) return false;
    return ids.has(sanitizeStr(reg.courseStudentId, 100));
  }) || null;
}

function findCourseLinkedActivityRecordForStudent(records = [], courseLinkId, studentIds = []) {
  const safeLinkId = sanitizeStr(courseLinkId, 128);
  const ids = new Set((Array.isArray(studentIds) ? studentIds : []).map((value) => sanitizeStr(value, 100)).filter(Boolean));
  return (Array.isArray(records) ? records : []).find((record) => {
    if (!hasCourseLinkedActivityRecordData(record)) return false;
    if (safeLinkId && sanitizeStr(record.courseLinkId, 128) && sanitizeStr(record.courseLinkId, 128) !== safeLinkId) return false;
    return ids.has(sanitizeStr(record.courseStudentId, 100));
  }) || null;
}

function hasCourseLinkedActivityRecordData(record = {}) {
  return sanitizeStr(record.source, 80) === COURSE_LINK_SOURCE_EDU_LESSON
    || sanitizeStr(record.courseLinkSource, 80) === COURSE_LINK_SOURCE_EDU_LESSON
    || sanitizeStr(record.courseLinkState, 80) === COURSE_LINK_STATE_CREATED_BY_COURSE
    || !!sanitizeStr(record.courseLinkId, 128)
    || !!sanitizeStr(record.courseStudentId, 100);
}

function getRegistrationRegisteredAtMillis(reg = {}, fallback = Number.NEGATIVE_INFINITY) {
  const ms = getTimestampMillis(reg.registeredAt);
  return Number.isFinite(ms) ? ms : fallback;
}

function compareLatestRegistrationForDemotion(a = {}, b = {}) {
  const timeDiff = getRegistrationRegisteredAtMillis(b) - getRegistrationRegisteredAtMillis(a);
  if (timeDiff) return timeDiff;
  const promotionDiff = Number(b.promotionOrder || 0) - Number(a.promotionOrder || 0);
  if (promotionDiff) return promotionDiff;
  return String(b._docId || b.id || "").localeCompare(String(a._docId || a.id || ""));
}

function findLatestDisplaceableConfirmedRegistration(simRegs = [], protectedDocIds = new Set()) {
  return (Array.isArray(simRegs) ? simRegs : [])
    .filter((reg) => reg.status === "confirmed")
    .filter((reg) => !isCourseLinkedRegistrationData(reg))
    .filter((reg) => !protectedDocIds.has(sanitizeStr(reg._docId, 100)))
    .slice()
    .sort(compareLatestRegistrationForDemotion)[0] || null;
}

function findLatestCourseLinkedConfirmedRegistration(simRegs = [], protectedDocIds = new Set()) {
  return (Array.isArray(simRegs) ? simRegs : [])
    .filter((reg) => reg.status === "confirmed")
    .filter((reg) => isCourseLinkedRegistrationData(reg))
    .filter((reg) => !protectedDocIds.has(sanitizeStr(reg._docId, 100)))
    .slice()
    .sort(compareLatestRegistrationForDemotion)[0] || null;
}

function demoteConfirmedRegistrationsToCapacity(eventData = {}, simRegs = [], protectedDocIds = new Set()) {
  const maxCount = Math.max(0, Number(eventData.max || 0) || 0);
  const demoted = [];
  if (maxCount <= 0) return demoted;
  while (simRegs.filter((reg) => reg.status === "confirmed").length > maxCount) {
    const candidate = findLatestDisplaceableConfirmedRegistration(simRegs, protectedDocIds)
      || findLatestCourseLinkedConfirmedRegistration(simRegs, protectedDocIds);
    if (!candidate) break;
    candidate.status = "waitlisted";
    demoted.push(candidate);
  }
  return demoted;
}

function buildCourseLinkedRegistrationData({
  eventId,
  courseLinkId,
  teamId,
  planId,
  sessionId,
  student,
  studentId,
  userId,
  userName,
  status,
  existingReg,
  nowTimestamp,
  source,
}) {
  const reg = {
    id: sanitizeStr(existingReg?.id, 120) || sanitizeStr(existingReg?._docId, 120) || courseLinkedRegistrationDocId(courseLinkId, studentId),
    eventId,
    userId,
    userName,
    participantType: "self",
    companionId: null,
    companionName: null,
    status,
    promotionOrder: Number.isFinite(Number(existingReg?.promotionOrder)) ? Number(existingReg.promotionOrder) : 0,
    registeredAt: existingReg?.registeredAt || nowTimestamp,
    source: COURSE_LINK_SOURCE_EDU_LESSON,
    courseLinkSource: COURSE_LINK_SOURCE_EDU_LESSON,
    courseLinkState: COURSE_LINK_STATE_CREATED_BY_COURSE,
    coursePriority: true,
    courseLinkId,
    courseTeamId: teamId,
    coursePlanId: planId,
    courseSessionId: sessionId,
    courseStudentId: studentId,
    courseStudentDocId: sanitizeStr(student?._docId, 100) || null,
    courseOwnerUids: getCourseLinkedRegistrationOwnerUids(student),
    linkedAttendanceKey: `${teamId}|${planId}|${sessionId}|${studentId}`,
    courseAttendanceKind: normalizeCourseLinkAttendanceKind(status === "cancelled" ? "leave" : "registered"),
    coursePriorityAppliedAt: FieldValue.serverTimestamp(),
    courseSyncSource: sanitizeStr(source, 80) || "course_sync",
    updatedAt: FieldValue.serverTimestamp(),
  };
  if (existingReg?.identitySnapshot) reg.identitySnapshot = existingReg.identitySnapshot;
  if (!existingReg) reg.createdAt = FieldValue.serverTimestamp();
  if (existingReg && !isCourseLinkedRegistrationData(existingReg)) {
    reg.adoptedFromManualRegistration = true;
    reg.adoptedAt = FieldValue.serverTimestamp();
  }
  return reg;
}

function buildCourseLinkedActivityRecordData({
  eventId,
  eventData,
  courseLinkId,
  teamId,
  planId,
  sessionId,
  studentId,
  userId,
  status,
  existingRecord,
}) {
  const dateParts = sanitizeStr(eventData?.date, 80).split(" ")[0].split("/");
  const dateText = dateParts.length >= 3 ? `${dateParts[1]}/${dateParts[2]}` : "";
  const record = {
    eventId,
    name: sanitizeStr(eventData?.title, 120),
    date: dateText,
    status: status === "waitlisted" ? "waitlisted" : (status === "cancelled" ? "cancelled" : "registered"),
    uid: userId,
    eventType: sanitizeStr(eventData?.type, 40),
    source: COURSE_LINK_SOURCE_EDU_LESSON,
    courseLinkSource: COURSE_LINK_SOURCE_EDU_LESSON,
    courseLinkState: COURSE_LINK_STATE_CREATED_BY_COURSE,
    coursePriority: true,
    courseLinkId,
    courseTeamId: teamId,
    coursePlanId: planId,
    courseSessionId: sessionId,
    courseStudentId: studentId,
    linkedAttendanceKey: `${teamId}|${planId}|${sessionId}|${studentId}`,
    updatedAt: FieldValue.serverTimestamp(),
  };
  if (!existingRecord) record.createdAt = FieldValue.serverTimestamp();
  if (existingRecord && !hasCourseLinkedActivityRecordData(existingRecord)) {
    record.adoptedFromManualRegistration = true;
    record.adoptedAt = FieldValue.serverTimestamp();
  }
  return record;
}

function rebuildCourseLinkedEventOccupancyUpdate(eventData, simRegs = []) {
  const activeRegs = simRegs.filter((reg) => reg.status === "confirmed" || reg.status === "waitlisted");
  const occupancy = preserveUpcomingEventOccupancyStatus(
    eventData,
    rebuildOccupancy({ ...eventData, max: eventData.max || 0, status: eventData.status }, activeRegs)
  );
  return {
    current: occupancy.current,
    realCurrent: occupancy.realCurrent,
    waitlist: occupancy.waitlist,
    participants: occupancy.participants,
    waitlistNames: occupancy.waitlistNames,
    participantsWithUid: occupancy.participantsWithUid,
    waitlistWithUid: occupancy.waitlistWithUid,
    teamReservationSummaries: occupancy.teamReservationSummaries,
    schemaVersion: 2,
    status: occupancy.status,
    updatedAt: FieldValue.serverTimestamp(),
  };
}

function preserveUpcomingEventOccupancyStatus(eventData, occupancy) {
  if (
    sanitizeStr(eventData?.status, 32) === "upcoming"
    && !["ended", "cancelled"].includes(sanitizeStr(occupancy?.status, 32))
  ) {
    return { ...(occupancy || {}), status: "upcoming" };
  }
  return occupancy;
}

function findActivityRecordForRegistration(records = [], reg = {}, requiredStatus = "") {
  if (!reg || reg.participantType === "companion") return null;
  const uid = sanitizeStr(reg.userId, 128);
  const isCourseLinkedReg = isCourseLinkedRegistrationData(reg);
  const courseLinkId = sanitizeStr(reg.courseLinkId, 128);
  const courseStudentId = sanitizeStr(reg.courseStudentId, 100);
  return (Array.isArray(records) ? records : []).find((record) => {
    if (requiredStatus && sanitizeStr(record.status, 32) !== requiredStatus) return false;
    const status = sanitizeStr(record.status, 32);
    if (status === "cancelled" || status === "removed") return false;
    if (isCourseLinkedReg) {
      if (!hasCourseLinkedActivityRecordData(record)) return false;
      if (courseLinkId && sanitizeStr(record.courseLinkId, 128) !== courseLinkId) return false;
      if (courseStudentId && sanitizeStr(record.courseStudentId, 100) !== courseStudentId) return false;
      return !!courseLinkId || !!courseStudentId ? true : (!!uid && sanitizeStr(record.uid, 128) === uid);
    }
    if (hasCourseLinkedActivityRecordData(record)) return false;
    if (!uid) return false;
    return sanitizeStr(record.uid, 128) === uid;
  }) || null;
}

function courseLinkedAttendanceLeaveDocId(courseLinkId, studentId) {
  return `event_leave_${courseLinkedDocIdPart(courseLinkId, "link").slice(0, 32)}_${courseLinkedDocIdPart(studentId, "student")}`;
}

// 歸屬判斷：本人取消時，代號只能對到同一份學員文件，否則視同不屬於呼叫者
async function getCourseLinkedStudentInTransaction(transaction, teamRef, reg, cancelReason) {
  const student = await findCourseLinkedStudentInTransaction(transaction, teamRef, reg);
  if (!student || cancelReason !== "user_cancel") return student;
  const studentsRef = teamRef.collection("students");
  const requestedStudentId = sanitizeStr(reg.courseStudentId, 100);
  const querySnap = await transaction.get(studentsRef.where("id", "==", requestedStudentId).limit(2));
  const matches = querySnap.docs.map((docSnap) => ({ ...(docSnap.data() || {}), _docId: docSnap.id }));
  if (student._docId === requestedStudentId) {
    matches.push(student);
  } else if (!requestedStudentId.includes("/")) {
    const directSnap = await transaction.get(studentsRef.doc(requestedStudentId));
    if (directSnap.exists) matches.push({ ...(directSnap.data() || {}), _docId: directSnap.id });
  }
  const unique = resolveUniqueEduStudent(matches, requestedStudentId);
  const owner = unique && unique._docId === student._docId ? unique : null;
  return { ...student, selfUid: owner?.selfUid || null, parentUid: owner?.parentUid || null };
}

async function findCourseLinkedStudentInTransaction(transaction, teamRef, reg) {
  const studentsRef = teamRef.collection("students");
  const requestedStudentId = sanitizeStr(reg?.courseStudentId, 100);
  const requestedDocId = sanitizeStr(reg?.courseStudentDocId, 100);
  if (!requestedStudentId) return null;

  if (requestedDocId) {
    const docSnap = await transaction.get(studentsRef.doc(requestedDocId));
    if (docSnap.exists) {
      const student = { id: docSnap.id, _docId: docSnap.id, ...(docSnap.data() || {}) };
      if (getCourseLinkedStudentIds(student, requestedStudentId).includes(requestedStudentId)) {
        return student;
      }
    }
  }

  const directSnap = await transaction.get(studentsRef.doc(requestedStudentId));
  if (directSnap.exists) {
    return { id: directSnap.id, _docId: directSnap.id, ...(directSnap.data() || {}) };
  }

  const querySnap = await transaction.get(studentsRef.where("id", "==", requestedStudentId).limit(1));
  if (querySnap.empty) return null;
  const docSnap = querySnap.docs[0];
  return { id: docSnap.id, _docId: docSnap.id, ...(docSnap.data() || {}) };
}

async function loadCourseCancellationAttendanceContextsInTransaction(
  transaction,
  { eventDoc, eventData, regs, callerUid, cancelReason },
) {
  const courseRegs = (Array.isArray(regs) ? regs : []).filter((reg) => isCourseLinkedRegistrationData(reg));
  if (!courseRegs.length) return [];
  if (cancelReason === "capacity_change") {
    throw courseLinkedEventManagedByCourseError();
  }
  if (!isCourseLinkedEventData(eventData)) {
    throw new HttpsError("failed-precondition", "INVALID_COURSE_LINKED_REGISTRATION", {
      code: "INVALID_COURSE_LINKED_REGISTRATION",
    });
  }

  const firstReg = courseRegs[0];
  const courseLinkId = sanitizeStr(eventData.courseLinkId || firstReg.courseLinkId, 128);
  const teamId = sanitizeStr(eventData.courseTeamId || firstReg.courseTeamId, 100);
  const planId = sanitizeStr(eventData.coursePlanId || firstReg.coursePlanId, 100);
  const sessionId = sanitizeStr(eventData.courseSessionId || firstReg.courseSessionId, 100);
  if (!courseLinkId || !teamId || !planId || !sessionId) {
    throw new HttpsError("failed-precondition", "INVALID_COURSE_LINKED_REGISTRATION", {
      code: "INVALID_COURSE_LINKED_REGISTRATION",
    });
  }
  const mismatchedReg = courseRegs.find((reg) => (
    sanitizeStr(reg.courseLinkId, 128) !== courseLinkId
    || sanitizeStr(reg.courseTeamId, 100) !== teamId
    || sanitizeStr(reg.coursePlanId, 100) !== planId
    || sanitizeStr(reg.courseSessionId, 100) !== sessionId
    || !sanitizeStr(reg.courseStudentId, 100)
  ));
  if (mismatchedReg) {
    throw new HttpsError("failed-precondition", "INVALID_COURSE_LINKED_REGISTRATION", {
      code: "INVALID_COURSE_LINKED_REGISTRATION",
      registrationId: sanitizeStr(mismatchedReg._docId || mismatchedReg.id, 100),
    });
  }

  const teamDoc = await getTeamDocByTeamIdInTransaction(transaction, teamId);
  if (!teamDoc) throw createEduCourseHttpsError("TEAM_NOT_FOUND");
  const planRef = teamDoc.ref.collection("coursePlans").doc(planId);
  const sessionRef = planRef.collection("sessions").doc(sessionId);
  const linkRef = planRef.collection("sessionEventLinks").doc(sessionId);
  const planSnap = await transaction.get(planRef);
  const sessionSnap = await transaction.get(sessionRef);
  const linkSnap = await transaction.get(linkRef);
  if (!planSnap.exists) throw createEduCourseHttpsError("PLAN_NOT_FOUND");
  if (!sessionSnap.exists) throw new HttpsError("not-found", "SESSION_NOT_FOUND", { code: "SESSION_NOT_FOUND" });
  if (!linkSnap.exists) {
    throw new HttpsError("failed-precondition", "INVALID_COURSE_EVENT_LINK", {
      code: "INVALID_COURSE_EVENT_LINK",
    });
  }
  const linkData = linkSnap.data() || {};
  const eventPublicId = sanitizeStr(eventData.id || eventDoc.id, 100);
  const linkedEventId = sanitizeStr(linkData.eventId, 100);
  if (
    sanitizeStr(linkData.courseLinkId, 128) !== courseLinkId
    || (linkedEventId !== eventPublicId && linkedEventId !== eventDoc.id)
  ) {
    throw new HttpsError("failed-precondition", "INVALID_COURSE_EVENT_LINK", {
      code: "INVALID_COURSE_EVENT_LINK",
    });
  }

  const attendanceSnap = await transaction.get(
    db.collection("eduAttendance")
      .where("teamId", "==", teamId)
      .where("sessionId", "==", sessionId)
  );
  const attendanceDocs = attendanceSnap.docs.map((docSnap) => ({
    ref: docSnap.ref,
    id: docSnap.id,
    data: docSnap.data() || {},
  }));
  const session = { id: sessionSnap.id, _docId: sessionSnap.id, ...(sessionSnap.data() || {}) };
  const seenStudents = new Set();
  const contexts = [];

  for (const reg of courseRegs) {
    const requestedStudentId = sanitizeStr(reg.courseStudentId, 100);
    if (seenStudents.has(requestedStudentId)) continue;
    const student = await getCourseLinkedStudentInTransaction(transaction, teamDoc.ref, reg, cancelReason);
    if (!student) throw createEduCourseHttpsError("STUDENT_NOT_FOUND");
    const studentAliases = getCourseLinkedStudentIds(student, requestedStudentId);
    if (!studentAliases.includes(requestedStudentId)) {
      throw new HttpsError("failed-precondition", "INVALID_COURSE_STUDENT_LINK", {
        code: "INVALID_COURSE_STUDENT_LINK",
        studentId: requestedStudentId,
      });
    }
    if (cancelReason === "user_cancel" && !isStudentOwnedByUid(student, callerUid)) {
      throw new HttpsError("permission-denied", "PERMISSION_DENIED");
    }

    const activeAttendance = attendanceDocs.filter((item) => {
      const record = item.data;
      const status = sanitizeStr(record.status, 32).toLowerCase();
      return sanitizeStr(record.coursePlanId, 100) === planId
        && studentAliases.includes(sanitizeStr(record.studentId, 100))
        && !["removed", "cancelled", "canceled"].includes(status);
    });
    if (activeAttendance.some((item) => getEduAttendanceRecordKind(item.data) === "signin")) {
      throw new HttpsError("failed-precondition", "COURSE_ATTENDANCE_ALREADY_SIGNED_IN", {
        code: "COURSE_ATTENDANCE_ALREADY_SIGNED_IN",
        studentId: requestedStudentId,
      });
    }
    const canonicalStudentId = getCourseLinkedCanonicalStudentId(student, requestedStudentId);
    contexts.push({
      courseLinkId,
      teamId,
      planId,
      sessionId,
      session,
      student,
      studentId: canonicalStudentId,
      activeLeave: activeAttendance.find((item) => getEduAttendanceRecordKind(item.data) === "leave") || null,
      activeRegistered: activeAttendance.filter((item) => getEduAttendanceRecordKind(item.data) === "registered"),
      leaveRef: db.collection("eduAttendance").doc(courseLinkedAttendanceLeaveDocId(courseLinkId, canonicalStudentId)),
    });
    seenStudents.add(requestedStudentId);
  }
  return contexts;
}

function writeCourseCancellationAttendanceInTransaction(transaction, contexts = [], callerUid = "") {
  const now = FieldValue.serverTimestamp();
  for (const context of contexts) {
    for (const item of context.activeRegistered) {
      transaction.update(item.ref, { status: "removed", updatedAt: now });
    }
    if (context.activeLeave) continue;
    transaction.set(context.leaveRef, {
      id: context.leaveRef.id,
      teamId: context.teamId,
      groupId: "",
      coursePlanId: context.planId,
      sessionId: context.sessionId,
      studentId: context.studentId,
      studentName: getCourseLinkedStudentName(context.student, context.studentId),
      parentUid: sanitizeStr(context.student.parentUid, 128) || null,
      selfUid: sanitizeStr(context.student.selfUid, 128) || null,
      kind: "leave",
      date: sanitizeStr(context.session.date, 20),
      time: new Date().toISOString().slice(11, 16),
      sessionNumber: Number.isFinite(Number(context.session.sessionNumber))
        ? Number(context.session.sessionNumber)
        : null,
      status: "active",
      source: "eventRegistrationCancellation",
      courseLinkId: context.courseLinkId,
      createdByUid: sanitizeStr(callerUid, 128) || null,
      createdAt: now,
      updatedAt: now,
    }, { merge: true });
  }
}

async function syncCourseAttendanceToLinkedEvent(context = {}) {
  const teamId = sanitizeStr(context.teamId, 100);
  const planId = sanitizeStr(context.planId, 100);
  const sessionId = sanitizeStr(context.sessionId, 100);
  const requestedStudentId = sanitizeStr(context.studentId, 100);
  const syncKind = normalizeCourseLinkAttendanceKind(context.kind);
  const source = sanitizeStr(context.source, 80) || "course_sync";
  if (!teamId || !planId || !sessionId || !requestedStudentId) {
    return { success: true, synced: false, reason: "missing_context", teamId, planId, sessionId, studentId: requestedStudentId };
  }

  const teamDoc = await getTeamDocByTeamId(teamId);
  if (!teamDoc) return { success: false, synced: false, reason: "team_not_found", teamId, planId, sessionId, studentId: requestedStudentId };
  const teamRef = teamDoc.ref;
  const planRef = teamRef.collection("coursePlans").doc(planId);
  const sessionRef = planRef.collection("sessions").doc(sessionId);
  const linkRef = planRef.collection("sessionEventLinks").doc(sessionId);
  const [planSnap, sessionSnap, linkSnap, studentsById] = await Promise.all([
    planRef.get(),
    sessionRef.get(),
    linkRef.get(),
    fetchEduRosterStudentsByIds(teamRef, [requestedStudentId]),
  ]);
  if (!linkSnap.exists) return { success: true, synced: false, reason: "course_event_link_not_found", teamId, planId, sessionId, studentId: requestedStudentId };
  if (!planSnap.exists) return { success: false, synced: false, reason: "plan_not_found", teamId, planId, sessionId, studentId: requestedStudentId };
  if (!sessionSnap.exists) return { success: false, synced: false, reason: "session_not_found", teamId, planId, sessionId, studentId: requestedStudentId };

  const plan = { id: planSnap.id, _docId: planSnap.id, ...(planSnap.data() || {}) };
  if (sanitizeStr(plan.planType, 32) !== "weekly") {
    return { success: false, synced: false, reason: "non_weekly_plan", teamId, planId, sessionId, studentId: requestedStudentId };
  }
  const link = linkSnap.data() || {};
  const courseLinkId = sanitizeStr(link.courseLinkId, 128);
  const eventId = sanitizeStr(link.eventId, 100);
  if (!courseLinkId || !eventId) return { success: false, synced: false, reason: "invalid_course_event_link", teamId, planId, sessionId, studentId: requestedStudentId };

  const student = studentsById.get(requestedStudentId) || Array.from(studentsById.values())[0] || null;
  if (!student) return { success: false, synced: false, reason: "student_not_found", teamId, planId, sessionId, studentId: requestedStudentId };
  const canonicalStudentId = getCourseLinkedCanonicalStudentId(student, requestedStudentId);
  const studentAliases = getCourseLinkedStudentIds(student, requestedStudentId);
  const userId = getCourseLinkedRegistrationUserId(student, canonicalStudentId);
  const userName = getCourseLinkedStudentName(student, canonicalStudentId);
  const eventRef = db.collection("events").doc(eventId);

  const result = await db.runTransaction(async (transaction) => {
    const eventSnap = await transaction.get(eventRef);
    if (!eventSnap.exists) return { success: false, synced: false, reason: "event_not_found" };
    const eventData = { id: eventSnap.id, ...(eventSnap.data() || {}) };
    const linkValidationFailure = getCourseLinkedEventValidationFailure(eventData, courseLinkId);
    if (linkValidationFailure) return { success: false, synced: false, reason: linkValidationFailure };

    const regsSnap = await transaction.get(eventRef.collection("registrations"));
    const arsSnap = await transaction.get(eventRef.collection("activityRecords"));
    const allRegs = regsSnap.docs.map((doc) => ({ ...doc.data(), _docId: doc.id }));
    const allArs = arsSnap.docs.map((doc) => ({ ...doc.data(), _docId: doc.id }));
    const eventPublicId = sanitizeStr(eventData.id || eventSnap.id, 100);
    const existingCourseReg = findCourseLinkedRegistrationForStudent(allRegs, courseLinkId, studentAliases);
    const targetExistingReg = existingCourseReg || null;
    const targetRegDocId = sanitizeStr(targetExistingReg?._docId, 100) || courseLinkedRegistrationDocId(courseLinkId, canonicalStudentId);
    const targetRegRef = eventRef.collection("registrations").doc(targetRegDocId);
    const existingCourseAr = findCourseLinkedActivityRecordForStudent(allArs, courseLinkId, studentAliases);
    const targetArRecord = existingCourseAr || null;
    const targetArDocId = sanitizeStr(targetArRecord?._docId, 100) || courseLinkedActivityRecordDocId(courseLinkId, canonicalStudentId);
    const targetArRef = eventRef.collection("activityRecords").doc(targetArDocId);
    const nowTimestamp = Timestamp.now();
    const nowISOString = nowTimestamp.toDate().toISOString();
    const simRegs = allRegs.map((reg) => ({ ...reg }));
    const targetIndex = simRegs.findIndex((reg) => sanitizeStr(reg._docId, 100) === targetRegDocId);
    const targetAlreadyConfirmed = sanitizeStr(targetExistingReg?.status, 32) === "confirmed";
    const protectedDocIds = new Set([targetRegDocId]);
    const promoted = [];
    const displaced = [];
    const maxCount = Math.max(0, Number(eventData.max || 0) || 0);
    const existingRosterOverride = ["confirmed", "waitlisted"].includes(
      sanitizeStr(existingCourseReg?.courseRosterOverride, 32)
    ) ? sanitizeStr(existingCourseReg.courseRosterOverride, 32) : "";
    let courseRegistrationStatus = maxCount <= 0 ? "confirmed" : (existingRosterOverride || "confirmed");
    let changed = false;

    if (syncKind === "leave") {
      if (!existingCourseReg || targetIndex < 0) {
        return { success: true, synced: false, reason: "course_registration_not_found" };
      }
      const wasConfirmed = simRegs[targetIndex].status === "confirmed";
      if (isActiveRegistration(simRegs[targetIndex])) {
        simRegs[targetIndex].status = "cancelled";
        changed = true;
        transaction.update(targetRegRef, {
          status: "cancelled",
          courseAttendanceKind: "leave",
          courseRosterOverride: null,
          courseRosterOverrideSource: null,
          courseSyncSource: source,
          cancelledAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
      transaction.set(targetArRef, buildCourseLinkedActivityRecordData({
        eventId: eventPublicId,
        eventData,
        courseLinkId,
        teamId,
        planId,
        sessionId,
        studentId: canonicalStudentId,
        userId,
        status: "cancelled",
        existingRecord: targetArRecord,
      }), { merge: true });
      if (wasConfirmed) {
        promoted.push(...promoteWaitlistForAvailableSeats(eventData, simRegs, {
          prioritizeCourseLinkedCandidates: true,
          excludeManualCourseRosterOverrides: true,
        }));
        for (const candidate of promoted) {
          const update = {
            status: "confirmed",
            promotedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          };
          if (candidate.teamSeatSource) update.teamSeatSource = candidate.teamSeatSource;
          if (isCourseLinkedRegistrationData(candidate)) {
            update.courseRosterOverride = "confirmed";
            update.courseRosterOverrideSource = "capacity";
          }
          transaction.update(eventRef.collection("registrations").doc(candidate._docId), update);
          const ar = findActivityRecordForRegistration(allArs, candidate, "waitlisted");
          if (ar) transaction.update(eventRef.collection("activityRecords").doc(ar._docId), { status: "registered", updatedAt: FieldValue.serverTimestamp() });
        }
      }
      transaction.update(eventRef, rebuildCourseLinkedEventOccupancyUpdate(eventData, simRegs));
      return {
        success: true,
        synced: changed,
        action: "leave",
        eventId: eventPublicId,
        courseLinkId,
        studentId: canonicalStudentId,
        registrationId: targetRegDocId,
        promotedCount: promoted.length,
        displacedCount: 0,
      };
    }

    const regData = buildCourseLinkedRegistrationData({
      eventId: eventPublicId,
      courseLinkId,
      teamId,
      planId,
      sessionId,
      student,
      studentId: canonicalStudentId,
      userId,
      userName,
      status: courseRegistrationStatus,
      existingReg: targetExistingReg,
      nowTimestamp,
      source,
    });
    const simCourseReg = {
      ...(targetExistingReg || {}),
      ...regData,
      _docId: targetRegDocId,
      registeredAt: targetExistingReg?.registeredAt || nowISOString,
      status: courseRegistrationStatus,
    };
    if (targetIndex >= 0) simRegs[targetIndex] = simCourseReg;
    else simRegs.push(simCourseReg);

    if (maxCount > 0) {
      while (simRegs.filter((reg) => reg.status === "confirmed").length > maxCount) {
        const candidate = findLatestDisplaceableConfirmedRegistration(simRegs, protectedDocIds);
        if (!candidate) {
          const targetReg = simRegs.find((reg) => sanitizeStr(reg._docId, 100) === targetRegDocId);
          if (!targetAlreadyConfirmed && targetReg && targetReg.status === "confirmed") {
            targetReg.status = "waitlisted";
            courseRegistrationStatus = "waitlisted";
          }
          break;
        }
        candidate.status = "waitlisted";
        displaced.push(candidate);
      }
    }
    regData.status = courseRegistrationStatus;
    transaction.set(targetRegRef, regData, { merge: true });
    for (const candidate of displaced) {
      transaction.update(eventRef.collection("registrations").doc(candidate._docId), {
        status: "waitlisted",
        demotedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      const ar = findActivityRecordForRegistration(allArs, candidate, "registered");
      if (ar) transaction.update(eventRef.collection("activityRecords").doc(ar._docId), { status: "waitlisted", updatedAt: FieldValue.serverTimestamp() });
    }
    transaction.set(targetArRef, buildCourseLinkedActivityRecordData({
      eventId: eventPublicId,
      eventData,
      courseLinkId,
      teamId,
      planId,
      sessionId,
      studentId: canonicalStudentId,
      userId,
      status: courseRegistrationStatus,
      existingRecord: targetArRecord,
    }), { merge: true });
    transaction.update(eventRef, rebuildCourseLinkedEventOccupancyUpdate(eventData, simRegs));

    return {
      success: true,
      synced: true,
      action: "registered",
      eventId: eventPublicId,
      courseLinkId,
      studentId: canonicalStudentId,
      registrationId: targetRegDocId,
      promotedCount: 0,
      displacedCount: displaced.length,
      displaced: displaced.map((reg) => ({ id: reg.id, docId: reg._docId, userId: reg.userId, userName: reg.userName })),
    };
  });

  return {
    ...result,
    teamId,
    planId,
    sessionId,
    studentId: result.studentId || canonicalStudentId,
  };
}

async function validateCourseLessonLinkedEventReady({ teamDoc, teamId, planId, sessionId, planSnap = null, linkSnap = null } = {}) {
  const safeTeamId = sanitizeStr(teamId, 100);
  const safePlanId = sanitizeStr(planId, 100);
  const safeSessionId = sanitizeStr(sessionId, 100);
  const resolvedTeamDoc = teamDoc || await getTeamDocByTeamId(safeTeamId);
  if (!resolvedTeamDoc) throw createEduCourseHttpsError("TEAM_NOT_FOUND");
  const planRef = resolvedTeamDoc.ref.collection("coursePlans").doc(safePlanId);
  const linkRef = planRef.collection("sessionEventLinks").doc(safeSessionId);
  const resolvedPlanSnap = planSnap || await planRef.get();
  const resolvedLinkSnap = linkSnap || await linkRef.get();
  if (!resolvedLinkSnap.exists) {
    return { success: true, checked: false, reason: "course_event_link_not_found", teamId: safeTeamId, planId: safePlanId, sessionId: safeSessionId };
  }
  if (!resolvedPlanSnap.exists) throw createEduCourseHttpsError("PLAN_NOT_FOUND");
  const plan = { id: resolvedPlanSnap.id, _docId: resolvedPlanSnap.id, ...(resolvedPlanSnap.data() || {}) };
  if (sanitizeStr(plan.planType, 32) !== "weekly") {
    return { success: true, checked: false, reason: "non_weekly_plan", teamId: safeTeamId, planId: safePlanId, sessionId: safeSessionId };
  }
  const link = resolvedLinkSnap.data() || {};
  const eventId = sanitizeStr(link.eventId, 100);
  const courseLinkId = sanitizeStr(link.courseLinkId, 128);
  if (!eventId || !courseLinkId) {
    return { success: false, checked: true, reason: "invalid_course_event_link", teamId: safeTeamId, planId: safePlanId, sessionId: safeSessionId, eventId, courseLinkId };
  }
  const eventSnap = await db.collection("events").doc(eventId).get();
  if (!eventSnap.exists) {
    return { success: false, checked: true, reason: "event_not_found", teamId: safeTeamId, planId: safePlanId, sessionId: safeSessionId, eventId, courseLinkId };
  }
  const eventData = { id: eventSnap.id, ...(eventSnap.data() || {}) };
  const linkValidationFailure = getCourseLinkedEventValidationFailure(eventData, courseLinkId);
  if (linkValidationFailure) {
    return { success: false, checked: true, reason: linkValidationFailure, teamId: safeTeamId, planId: safePlanId, sessionId: safeSessionId, eventId, courseLinkId };
  }
  return { success: true, checked: true, teamId: safeTeamId, planId: safePlanId, sessionId: safeSessionId, eventId, courseLinkId };
}

async function syncCourseLessonRosterToEventInternal({ teamId, planId, sessionId, source = "roster_sync" } = {}) {
  const safeTeamId = sanitizeStr(teamId, 100);
  const safePlanId = sanitizeStr(planId, 100);
  const safeSessionId = sanitizeStr(sessionId, 100);
  const teamDoc = await getTeamDocByTeamId(safeTeamId);
  if (!teamDoc) throw createEduCourseHttpsError("TEAM_NOT_FOUND");
  const planRef = teamDoc.ref.collection("coursePlans").doc(safePlanId);
  const sessionRef = planRef.collection("sessions").doc(safeSessionId);
  const linkRef = planRef.collection("sessionEventLinks").doc(safeSessionId);
  const [planSnap, sessionSnap, linkSnap] = await Promise.all([planRef.get(), sessionRef.get(), linkRef.get()]);
  if (!linkSnap.exists) throw new HttpsError("not-found", "COURSE_EVENT_LINK_NOT_FOUND", { code: "COURSE_EVENT_LINK_NOT_FOUND" });
  if (!planSnap.exists) throw createEduCourseHttpsError("PLAN_NOT_FOUND");
  if (!sessionSnap.exists) throw new HttpsError("not-found", "SESSION_NOT_FOUND", { code: "SESSION_NOT_FOUND" });
  const plan = { id: planSnap.id, _docId: planSnap.id, ...(planSnap.data() || {}) };
  const session = { id: sessionSnap.id, _docId: sessionSnap.id, ...(sessionSnap.data() || {}) };
  if (sanitizeStr(plan.planType, 32) !== "weekly") {
    throw new HttpsError("failed-precondition", "ONLY_WEEKLY_COURSE_CAN_SYNC", { code: "ONLY_WEEKLY_COURSE_CAN_SYNC" });
  }
  const attendanceByStudentId = await fetchEduRosterAttendanceByStudentId({
    teamId: safeTeamId,
    planId: safePlanId,
    sessionId: safeSessionId,
    date: sanitizeStr(session.date, 20),
  });
  const rosterStudentIds = Array.isArray(session.studentIds)
    ? Array.from(new Set(session.studentIds.map((value) => sanitizeStr(value, 100)).filter(Boolean)))
    : [];
  const entries = rosterStudentIds.slice(0, 200)
    .map((studentId) => [studentId, attendanceByStudentId[studentId] || "leave"]);
  const synced = [];
  const skipped = [];
  for (const [studentId, kind] of entries) {
    const hasAttendanceOverlay = Object.prototype.hasOwnProperty.call(attendanceByStudentId, studentId);
    const syncKind = normalizeCourseLinkAttendanceKind(kind);
    if (!hasAttendanceOverlay && syncKind === "leave") {
      skipped.push({ studentId, kind: syncKind, reason: "default_leave" });
      continue;
    }
    const result = await syncCourseAttendanceToLinkedEvent({
      teamId: safeTeamId,
      planId: safePlanId,
      sessionId: safeSessionId,
      studentId,
      kind: syncKind,
      source,
    });
    if (result?.success === false) {
      throw new HttpsError("failed-precondition", "COURSE_EVENT_ATTENDANCE_SYNC_FAILED", result);
    }
    if (result.synced) synced.push(result);
    else skipped.push({ studentId, kind: syncKind, reason: result.reason || "not_changed" });
  }
  const link = linkSnap.data() || {};
  const orphanCleanup = await cancelCourseLinkedRegistrationsOutsideRoster({
    eventId: sanitizeStr(link.eventId, 100),
    courseLinkId: sanitizeStr(link.courseLinkId, 128),
    teamId: safeTeamId,
    planId: safePlanId,
    sessionId: safeSessionId,
    rosterStudentIds,
    source,
  });
  const orphanCleanupFailed = orphanCleanup?.success === false;
  return {
    success: !orphanCleanupFailed,
    eventId: sanitizeStr(link.eventId, 100),
    courseLinkId: sanitizeStr(link.courseLinkId, 128),
    syncedCount: synced.length,
    orphanCancelledCount: orphanCleanup.cancelledCount || 0,
    promotedCount: orphanCleanup.promotedCount || 0,
    pendingCount: Math.max(0, rosterStudentIds.length - entries.length),
    skipped,
    synced,
    orphanCleanup,
    reason: orphanCleanupFailed ? (orphanCleanup.reason || "orphan_cleanup_failed") : null,
    syncCursor: entries.length >= 200 ? entries.length : null,
    phase: "phase2_roster_sync",
  };
}

async function cancelCourseLinkedRegistrationsOutsideRoster({
  eventId,
  courseLinkId,
  teamId,
  planId,
  sessionId,
  rosterStudentIds,
  source = "roster_sync",
} = {}) {
  const safeEventId = sanitizeStr(eventId, 100);
  const safeCourseLinkId = sanitizeStr(courseLinkId, 128);
  if (!safeEventId || !safeCourseLinkId) {
    return { success: false, cancelledCount: 0, promotedCount: 0, reason: "missing_link" };
  }
  const safeTeamId = sanitizeStr(teamId, 100);
  const safePlanId = sanitizeStr(planId, 100);
  const safeSessionId = sanitizeStr(sessionId, 100);
  const rosterSet = new Set((Array.isArray(rosterStudentIds) ? rosterStudentIds : [])
    .map((value) => sanitizeStr(value, 100))
    .filter(Boolean));
  const eventRef = db.collection("events").doc(safeEventId);
  return db.runTransaction(async (transaction) => {
    const eventSnap = await transaction.get(eventRef);
    if (!eventSnap.exists) return { success: false, cancelledCount: 0, promotedCount: 0, reason: "event_not_found" };
    const eventData = { id: eventSnap.id, ...(eventSnap.data() || {}) };
    const linkValidationFailure = getCourseLinkedEventValidationFailure(eventData, safeCourseLinkId);
    if (linkValidationFailure) {
      return { success: false, cancelledCount: 0, promotedCount: 0, reason: linkValidationFailure };
    }

    const regsSnap = await transaction.get(eventRef.collection("registrations"));
    const arsSnap = await transaction.get(eventRef.collection("activityRecords"));
    const allRegs = regsSnap.docs.map((doc) => ({ ...doc.data(), _docId: doc.id }));
    const allArs = arsSnap.docs.map((doc) => ({ ...doc.data(), _docId: doc.id }));
    const orphanRegs = allRegs.filter((reg) => {
      if (!isCourseLinkedRegistrationData(reg)) return false;
      if (!isActiveRegistration(reg)) return false;
      if (sanitizeStr(reg.courseLinkId, 128) !== safeCourseLinkId) return false;
      const regTeamId = sanitizeStr(reg.courseTeamId, 100);
      const regPlanId = sanitizeStr(reg.coursePlanId, 100);
      const regSessionId = sanitizeStr(reg.courseSessionId, 100);
      if (regTeamId && regTeamId !== safeTeamId) return false;
      if (regPlanId && regPlanId !== safePlanId) return false;
      if (regSessionId && regSessionId !== safeSessionId) return false;
      const studentId = sanitizeStr(reg.courseStudentId, 100);
      return studentId && !rosterSet.has(studentId);
    });
    if (!orphanRegs.length) {
      return { success: true, cancelledCount: 0, promotedCount: 0, reason: "no_orphans" };
    }

    const simRegs = allRegs.map((reg) => ({ ...reg }));
    let hadConfirmed = false;
    for (const orphan of orphanRegs) {
      const docId = sanitizeStr(orphan._docId, 100);
      const studentId = sanitizeStr(orphan.courseStudentId, 100);
      const simReg = simRegs.find((reg) => sanitizeStr(reg._docId, 100) === docId);
      if (simReg?.status === "confirmed") hadConfirmed = true;
      if (simReg) simReg.status = "cancelled";
      transaction.update(eventRef.collection("registrations").doc(docId), {
        status: "cancelled",
        courseAttendanceKind: "leave",
        courseRosterOverride: null,
        courseRosterOverrideSource: null,
        courseSyncSource: sanitizeStr(source, 80) || "roster_sync",
        cancelledAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      const courseAr = findCourseLinkedActivityRecordForStudent(allArs, safeCourseLinkId, [studentId]);
      if (courseAr?._docId) {
        transaction.update(eventRef.collection("activityRecords").doc(courseAr._docId), {
          status: "cancelled",
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
    }

    const promoted = hadConfirmed ? promoteWaitlistForAvailableSeats(eventData, simRegs, {
      prioritizeCourseLinkedCandidates: true,
      excludeManualCourseRosterOverrides: true,
    }) : [];
    for (const candidate of promoted) {
      const update = {
        status: "confirmed",
        promotedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (candidate.teamSeatSource) update.teamSeatSource = candidate.teamSeatSource;
      if (isCourseLinkedRegistrationData(candidate)) {
        update.courseRosterOverride = "confirmed";
        update.courseRosterOverrideSource = "capacity";
      }
      transaction.update(eventRef.collection("registrations").doc(candidate._docId), update);
      const ar = findActivityRecordForRegistration(allArs, candidate, "waitlisted");
      if (ar) {
        transaction.update(eventRef.collection("activityRecords").doc(ar._docId), {
          status: "registered",
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
    }
    transaction.update(eventRef, rebuildCourseLinkedEventOccupancyUpdate(eventData, simRegs));
    return {
      success: true,
      cancelledCount: orphanRegs.length,
      promotedCount: promoted.length,
      cancelledStudentIds: orphanRegs.map((reg) => sanitizeStr(reg.courseStudentId, 100)).filter(Boolean),
    };
  });
}

function sanitizeEduCourseSessionUpdates(rawUpdates = {}) {
  const raw = rawUpdates && typeof rawUpdates === "object" ? rawUpdates : {};
  const out = {};
  const setString = (key, maxLen) => {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) return;
    out[key] = sanitizeStr(raw[key], maxLen);
  };
  [
    ["title", 120],
    ["status", 32],
    ["date", 20],
    ["startTime", 20],
    ["endTime", 20],
    ["location", 160],
    ["managerName", 80],
    ["managerContact", 160],
    ["coachName", 80],
    ["coachContact", 160],
    ["focus", 300],
    ["notes", 1000],
    ["autoSource", 80],
  ].forEach(([key, maxLen]) => setString(key, maxLen));
  if (Object.prototype.hasOwnProperty.call(raw, "capacity")) {
    out.capacity = raw.capacity === null || raw.capacity === ""
      ? null
      : normalizeNonNegativeInteger(raw.capacity, null);
  }
  if (Object.prototype.hasOwnProperty.call(raw, "studentIds")) {
    out.studentIds = Array.from(new Set((Array.isArray(raw.studentIds) ? raw.studentIds : [])
      .map((value) => sanitizeStr(value, 100))
      .filter(Boolean))).slice(0, 500);
  }
  if (Object.prototype.hasOwnProperty.call(raw, "assistantCoachNames")) {
    out.assistantCoachNames = (Array.isArray(raw.assistantCoachNames) ? raw.assistantCoachNames : [])
      .map((value) => sanitizeStr(value, 80))
      .filter(Boolean)
      .slice(0, 20);
  }
  if (Object.prototype.hasOwnProperty.call(raw, "assistantCoaches")) {
    out.assistantCoaches = (Array.isArray(raw.assistantCoaches) ? raw.assistantCoaches : [])
      .map((item) => ({
        name: sanitizeStr(item?.name, 80),
        contact: sanitizeStr(item?.contact, 160),
        role: sanitizeStr(item?.role, 80),
      }))
      .filter((item) => item.name || item.contact || item.role)
      .slice(0, 20);
  }
  if (Object.prototype.hasOwnProperty.call(raw, "sessionNumber")) {
    const normalized = normalizeNonNegativeInteger(raw.sessionNumber, null);
    if (normalized !== null) out.sessionNumber = normalized;
  }
  if (Object.prototype.hasOwnProperty.call(raw, "autoGenerated")) {
    out.autoGenerated = raw.autoGenerated === true;
  }
  return out;
}

async function syncCourseLessonEventDetailsFromSessionInternal({ teamId, planId, sessionId, source = "session_update" } = {}) {
  const safeTeamId = sanitizeStr(teamId, 100);
  const safePlanId = sanitizeStr(planId, 100);
  const safeSessionId = sanitizeStr(sessionId, 100);
  const teamDoc = await getTeamDocByTeamId(safeTeamId);
  if (!teamDoc) throw createEduCourseHttpsError("TEAM_NOT_FOUND");
  const planRef = teamDoc.ref.collection("coursePlans").doc(safePlanId);
  const sessionRef = planRef.collection("sessions").doc(safeSessionId);
  const linkRef = planRef.collection("sessionEventLinks").doc(safeSessionId);
  const [planSnap, sessionSnap, linkSnap] = await Promise.all([planRef.get(), sessionRef.get(), linkRef.get()]);
  if (!linkSnap.exists) return { success: true, synced: false, reason: "course_event_link_not_found" };
  if (!planSnap.exists) throw createEduCourseHttpsError("PLAN_NOT_FOUND");
  if (!sessionSnap.exists) throw new HttpsError("not-found", "SESSION_NOT_FOUND", { code: "SESSION_NOT_FOUND" });
  const plan = { id: planSnap.id, _docId: planSnap.id, ...(planSnap.data() || {}) };
  const session = { id: sessionSnap.id, _docId: sessionSnap.id, ...(sessionSnap.data() || {}) };
  if (sanitizeStr(plan.planType, 32) !== "weekly") {
    return { success: true, synced: false, reason: "non_weekly_plan" };
  }
  const link = linkSnap.data() || {};
  const eventId = sanitizeStr(link.eventId, 100);
  const courseLinkId = sanitizeStr(link.courseLinkId, 128);
  const eventRef = eventId ? db.collection("events").doc(eventId) : null;
  if (!eventRef || !courseLinkId) return { success: false, synced: false, reason: "invalid_course_event_link" };

  const date = firstSanitizedString([session.date], 20);
  const startTime = firstSanitizedString([session.startTime, plan.startTime, plan.timeStart], 20);
  const endTime = firstSanitizedString([session.endTime, plan.endTime, plan.timeEnd], 20);
  const eventDate = normalizeCourseLessonEventDateText(date, startTime, endTime);
  const startDate = parseEventStartDateInTaipei(eventDate);
  const endDate = parseEventEndDateInTaipei(eventDate);
  const max = courseConvertedEventCapacity(plan, session);
  const sessionStatus = sanitizeStr(session.status, 32).toLowerCase();
  // 已調課的課堂：那天的課不會上了，對應活動一併取消。
  const statusUpdate = ["cancelled", "canceled", "rescheduled"].includes(sessionStatus)
    ? "cancelled"
    : (sessionStatus === "done" ? "ended" : null);

  return db.runTransaction(async (transaction) => {
    const eventSnap = await transaction.get(eventRef);
    if (!eventSnap.exists) return { success: false, synced: false, reason: "event_not_found" };
    const eventData = { id: eventSnap.id, ...(eventSnap.data() || {}) };
    const linkValidationFailure = getCourseLinkedEventValidationFailure(eventData, courseLinkId);
    if (linkValidationFailure) return { success: false, synced: false, reason: linkValidationFailure };
    const regsSnap = await transaction.get(eventRef.collection("registrations"));
    const arsSnap = await transaction.get(eventRef.collection("activityRecords"));
    const allRegs = regsSnap.docs.map((doc) => ({ ...doc.data(), _docId: doc.id }));
    const allArs = arsSnap.docs.map((doc) => ({ ...doc.data(), _docId: doc.id }));
    const simRegs = allRegs.map((reg) => ({ ...reg }));
    const detailsManagedByEvent = eventData.courseEventDetailsManagedByEvent === true;
    const effectiveMax = detailsManagedByEvent
      ? normalizeNonNegativeInteger(eventData.max, 0)
      : max;
    const demoted = detailsManagedByEvent
      ? []
      : demoteConfirmedRegistrationsToCapacity({ ...eventData, max: effectiveMax }, simRegs);
    const promoted = detailsManagedByEvent || statusUpdate
      ? []
      : promoteWaitlistForAvailableSeats(
        { ...eventData, max: effectiveMax },
        simRegs,
        {
          prioritizeCourseLinkedCandidates: true,
          excludeManualCourseRosterOverrides: true,
        }
      );
    const update = {
      courseSyncSource: sanitizeStr(source, 80) || "session_update",
      updatedAt: FieldValue.serverTimestamp(),
    };
    if (!detailsManagedByEvent) {
      Object.assign(update, {
        title: buildCourseLessonEventTitle(plan, session),
        location: firstSanitizedString([session.location, plan.location], 160),
        max: effectiveMax,
        notes: firstSanitizedString([session.notes, plan.notes], 500),
        sportTag: firstSanitizedString([session.sportTag, plan.sportTag, plan.sport], 80),
      });
      if (eventDate && startDate) {
        update.date = eventDate;
        update.startTimestamp = Timestamp.fromDate(startDate);
        update.endTimestamp = endDate ? Timestamp.fromDate(endDate) : null;
      }
    }
    for (const candidate of demoted) {
      const regUpdate = {
        status: "waitlisted",
        demotedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (isCourseLinkedRegistrationData(candidate)) {
        regUpdate.courseRosterOverride = "waitlisted";
        regUpdate.courseRosterOverrideSource = "capacity";
      }
      transaction.update(eventRef.collection("registrations").doc(candidate._docId), regUpdate);
      const ar = findActivityRecordForRegistration(allArs, candidate, "registered");
      if (ar) {
        transaction.update(eventRef.collection("activityRecords").doc(ar._docId), {
          status: "waitlisted",
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
    }
    for (const candidate of promoted) {
      const regUpdate = {
        status: "confirmed",
        promotedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (candidate.teamSeatSource) regUpdate.teamSeatSource = candidate.teamSeatSource;
      if (isCourseLinkedRegistrationData(candidate)) {
        regUpdate.courseRosterOverride = "confirmed";
        regUpdate.courseRosterOverrideSource = "capacity";
      }
      transaction.update(eventRef.collection("registrations").doc(candidate._docId), regUpdate);
      const ar = findActivityRecordForRegistration(allArs, candidate, "waitlisted");
      if (ar) {
        transaction.update(eventRef.collection("activityRecords").doc(ar._docId), {
          status: "registered",
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
    }
    const occupancyStatus = statusUpdate || sanitizeStr(eventData.status, 32) || "open";
    Object.assign(update, rebuildCourseLinkedEventOccupancyUpdate({ ...eventData, max: effectiveMax, status: occupancyStatus, ...update }, simRegs));
    if (statusUpdate) update.status = statusUpdate;
    transaction.update(eventRef, update);
    return {
      success: true,
      synced: true,
      eventId,
      courseLinkId,
      max: effectiveMax,
      demotedCount: demoted.length,
      promotedCount: promoted.length,
    };
  });
}
function courseEnrollmentDocId(studentId) {
  return `enr_${Date.now()}_${sanitizeStr(studentId, 40).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 18)}_${Math.random().toString(36).slice(2, 7)}`;
}

function migrationCourseEnrollmentDocId(studentId) {
  const safe = sanitizeStr(studentId, 80).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 60);
  return `enr_mig_${safe || "student"}`;
}

function timestampToIso(value) {
  if (!value) return null;
  if (typeof value === "string") return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value.toDate === "function") return value.toDate().toISOString();
  if (Number.isFinite(value.seconds)) return new Date(value.seconds * 1000).toISOString();
  return null;
}

function isCourseEnrollmentOwnedByCaller(enrollment, student, callerUid) {
  const safeUid = sanitizeStr(callerUid, 128);
  if (!safeUid) return false;
  return sanitizeStr(enrollment.selfUid, 128) === safeUid
    || sanitizeStr(enrollment.parentUid, 128) === safeUid
    || sanitizeStr(student?.selfUid, 128) === safeUid
    || sanitizeStr(student?.parentUid, 128) === safeUid;
}

function serializeCourseEnrollment(enrollment, { includePrivate = false } = {}) {
  const item = {
    id: sanitizeStr(enrollment.id || enrollment._docId, 100),
    _docId: sanitizeStr(enrollment._docId || enrollment.id, 100),
    studentId: sanitizeStr(enrollment.studentId, 100),
    studentName: sanitizeStr(enrollment.studentName, 80),
    status: sanitizeStr(enrollment.status, 32),
    appliedAt: timestampToIso(enrollment.appliedAt || enrollment.appliedAtIso || enrollment.createdAt),
    reviewedAt: timestampToIso(enrollment.reviewedAt),
  };
  if (includePrivate) {
    item.selfUid = sanitizeStr(enrollment.selfUid, 128) || null;
    item.parentUid = sanitizeStr(enrollment.parentUid, 128) || null;
    item.paidAt = sanitizeStr(enrollment.paidAt, 40) || null;
    item.coachNotes = sanitizeStr(enrollment.coachNotes, 2000);
    item.reviewerName = sanitizeStr(enrollment.reviewerName, 80) || null;
    item.reviewerUid = sanitizeStr(enrollment.reviewerUid, 128) || null;
    item.createdByUid = sanitizeStr(enrollment.createdByUid, 128) || null;
    item.enrollmentType = sanitizeStr(enrollment.enrollmentType, 80) || null;
    item.migrationSource = sanitizeStr(enrollment.migrationSource, 80) || null;
    item.sourceGroupId = sanitizeStr(enrollment.sourceGroupId, 100) || null;
  }
  return item;
}

function buildCourseEnrollmentSummary({ plan, enrollments, students, migrationCompleted, callerUid, includeReviewCounts = false }) {
  const approvedIds = getApprovedStudentIdSet({ plan, enrollments, students, migrationCompleted });
  const pendingReviewCount = includeReviewCounts
    ? enrollments.reduce((count, enrollment) => (
      sanitizeStr(enrollment.status, 32).toLowerCase() === "pending" ? count + 1 : count
    ), 0)
    : 0;
  const viewerStudentIds = new Set();
  students.forEach((student) => {
    if (isCourseEnrollmentOwnedByCaller({}, student, callerUid)) {
      const studentId = sanitizeStr(student.id || student._docId, 100);
      if (studentId && resolveUniqueEduStudent(students, studentId)) viewerStudentIds.add(studentId);
    }
  });
  const viewerStatuses = {};
  enrollments.forEach((enrollment) => {
    const studentId = sanitizeStr(enrollment.studentId, 100);
    if (studentId && viewerStudentIds.has(studentId)) {
      viewerStatuses[studentId] = sanitizeStr(enrollment.status, 32);
    }
  });
  if (!migrationCompleted && sanitizeStr(plan.groupId, 100)) {
    students.forEach((student) => {
      const studentId = sanitizeStr(student.id || student._docId, 100);
      const groupIds = Array.isArray(student.groupIds) ? student.groupIds.map((value) => sanitizeStr(value, 100)) : [];
      if (studentId
        && viewerStudentIds.has(studentId)
        && sanitizeStr(student.enrollStatus, 32) === "active"
        && groupIds.includes(sanitizeStr(plan.groupId, 100))
        && !viewerStatuses[studentId]) {
        viewerStatuses[studentId] = "approved";
      }
    });
  }
  return {
    approvedCount: approvedIds.size,
    effectiveApprovedCount: approvedIds.size,
    pendingReviewCount,
    viewerStudentIds: Array.from(viewerStudentIds),
    viewerStatuses,
  };
}

function normalizeEduCourseMigrationLimit(value, fallback, min, max) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(numeric)));
}

function hasEduCourseMigrationAccess(access) {
  return !!access && (
    access.isSuperAdmin
    || access.hasPermission("team.manage_all")
    || access.hasPermission("admin.repair.data_sync")
  );
}

async function loadEduAutoMigrationCompletedInTransaction(tx) {
  const snap = await tx.get(db.collection("siteConfig").doc("featureFlags"));
  return snap.exists && snap.data()?.eduAutoMigrationCompleted === true;
}

async function loadEduAutoMigrationCompleted() {
  const snap = await db.collection("siteConfig").doc("featureFlags").get();
  return snap.exists && snap.data()?.eduAutoMigrationCompleted === true;
}

async function loadCourseStudentsForDecision(tx, teamRef) {
  const snap = await tx.get(teamRef.collection("students"));
  return snap.docs.map((doc) => {
    const data = doc.data() || {};
    return { ...data, id: sanitizeStr(data.id || doc.id, 100), _docId: doc.id };
  });
}

async function loadCourseEnrollmentsForDecision(tx, planRef) {
  const snap = await tx.get(planRef.collection("enrollments"));
  return snap.docs.map((doc) => ({ id: doc.id, _docId: doc.id, ...(doc.data() || {}) }));
}
function normalizeEduCourseRosterStudentIds(studentIds = []) {
  return Array.from(new Set((Array.isArray(studentIds) ? studentIds : [])
    .map((value) => sanitizeStr(value, 100))
    .filter(Boolean)));
}
function sameEduCourseRosterStudentIds(left = [], right = []) {
  const a = normalizeEduCourseRosterStudentIds(left);
  const b = normalizeEduCourseRosterStudentIds(right);
  return a.length === b.length && a.every((value, index) => value === b[index]);
}
function sameEduCourseStringSet(left = [], right = []) {
  const a = normalizeEduCourseRosterStudentIds(left).sort();
  const b = normalizeEduCourseRosterStudentIds(right).sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}
function buildEduCourseEffectiveRosterStudentIds({ plan = {}, enrollments = [], students = [], migrationCompleted = false } = {}) {
  const studentsById = new Map();
  (Array.isArray(students) ? students : []).forEach((student) => {
    const studentId = sanitizeStr(student?.id || student?._docId, 100);
    if (studentId) studentsById.set(studentId, student);
  });
  const enrollmentNameByStudentId = new Map();
  (Array.isArray(enrollments) ? enrollments : []).forEach((enrollment) => {
    const studentId = sanitizeStr(enrollment?.studentId, 100);
    const studentName = sanitizeStr(enrollment?.studentName, 100);
    if (studentId && studentName && !enrollmentNameByStudentId.has(studentId)) {
      enrollmentNameByStudentId.set(studentId, studentName);
    }
  });
  const ids = normalizeEduCourseRosterStudentIds(Array.from(getApprovedStudentIdSet({
    plan,
    enrollments: Array.isArray(enrollments) ? enrollments : [],
    students: Array.isArray(students) ? students : [],
    migrationCompleted,
  })));
  return ids.sort((leftId, rightId) => {
    const leftStudent = studentsById.get(leftId) || {};
    const rightStudent = studentsById.get(rightId) || {};
    const leftName = firstSanitizedString([
      leftStudent.name,
      leftStudent.displayName,
      leftStudent.studentName,
      enrollmentNameByStudentId.get(leftId),
      leftId,
    ], 100);
    const rightName = firstSanitizedString([
      rightStudent.name,
      rightStudent.displayName,
      rightStudent.studentName,
      enrollmentNameByStudentId.get(rightId),
      rightId,
    ], 100);
    const nameCompare = leftName.localeCompare(rightName, "zh-Hant");
    return nameCompare || leftId.localeCompare(rightId);
  });
}
function isEduCourseAutoManagedSession(session = {}) {
  const sessionId = sanitizeStr(session.id || session._docId, 100);
  const autoSource = sanitizeStr(session.autoSource, 80);
  return session.autoGenerated === true
    || autoSource === "session-plan"
    || autoSource === "weekly-plan"
    || /^auto_(session|weekly)_/.test(sessionId);
}
function getEduCourseSessionStartMs(session = {}) {
  const date = sanitizeStr(session.date, 20);
  if (!date) return null;
  const startTime = firstSanitizedString([session.startTime], 20) || "00:00";
  const endTime = firstSanitizedString([session.endTime], 20);
  const eventDate = normalizeCourseLessonEventDateText(date, startTime, endTime);
  const startDate = parseEventStartDateInTaipei(eventDate);
  const ms = startDate?.getTime?.();
  return Number.isFinite(ms) ? ms : null;
}
function getEduCourseSessionRosterSyncSkipReason(session = {}, nowMs = Date.now()) {
  if (!isEduCourseAutoManagedSession(session)) return "manual_session";
  const status = sanitizeStr(session.status, 32).toLowerCase();
  if (["done", "cancelled", "canceled", "removed", "deleted", "ended", "rescheduled"].includes(status)) {
    return "terminal_session";
  }
  const startMs = getEduCourseSessionStartMs(session);
  if (startMs === null) return "missing_session_time";
  if (startMs <= nowMs) return "started_or_past_session";
  return "";
}

function hasEduCourseEnrollmentRosterRelevantChange(beforeData, afterData) {
  const beforeStatus = sanitizeStr(beforeData?.status, 32);
  const afterStatus = sanitizeStr(afterData?.status, 32);
  if (!beforeData || !afterData) return beforeStatus === "approved" || afterStatus === "approved";
  return sanitizeStr(beforeData.studentId, 100) !== sanitizeStr(afterData.studentId, 100)
    || beforeStatus !== afterStatus;
}
function getEduCourseStudentGroupIds(data = {}) {
  const ids = Array.isArray(data?.groupIds) ? data.groupIds : [];
  const groupId = sanitizeStr(data?.groupId, 100);
  return normalizeEduCourseRosterStudentIds(groupId ? [...ids, groupId] : ids);
}
function hasEduCourseStudentRosterRelevantChange(beforeData, afterData) {
  const beforeGroups = getEduCourseStudentGroupIds(beforeData || {});
  const afterGroups = getEduCourseStudentGroupIds(afterData || {});
  if (!beforeGroups.length && !afterGroups.length) return false;
  return !sameEduCourseStringSet(beforeGroups, afterGroups)
    || sanitizeStr(beforeData?.enrollStatus, 32) !== sanitizeStr(afterData?.enrollStatus, 32);
}
function hasEduCoursePlanRosterRelevantChange(beforeData, afterData) {
  if (!beforeData || !afterData) {
    return !!(sanitizeStr(beforeData?.groupId, 100) || sanitizeStr(afterData?.groupId, 100));
  }
  return sanitizeStr(beforeData.groupId, 100) !== sanitizeStr(afterData.groupId, 100)
    || sanitizeStr(beforeData.planType, 32) !== sanitizeStr(afterData.planType, 32);
}
async function syncEduCoursePlanAutoSessionRostersInternal({
  teamId,
  planId,
  source = "course_roster_sync",
  nowMs = Date.now(),
  maxSessions = EDU_COURSE_ROSTER_SYNC_MAX_SESSIONS,
} = {}) {
  const safeTeamId = sanitizeStr(teamId, 100);
  const safePlanId = sanitizeStr(planId, 100);
  const safeSource = sanitizeStr(source, 80) || "course_roster_sync";
  if (!safeTeamId || !safePlanId) {
    return { success: false, reason: "missing_context", teamId: safeTeamId, planId: safePlanId };
  }
  const teamDoc = await getTeamDocByTeamId(safeTeamId);
  if (!teamDoc) return { success: false, reason: "team_not_found", teamId: safeTeamId, planId: safePlanId };
  const planRef = teamDoc.ref.collection("coursePlans").doc(safePlanId);
  const safeMaxSessions = Math.max(1, Math.min(
    EDU_COURSE_ROSTER_SYNC_MAX_SESSIONS,
    normalizeNonNegativeInteger(maxSessions, EDU_COURSE_ROSTER_SYNC_MAX_SESSIONS)
  ));

  const syncResult = await db.runTransaction(async (tx) => {
    const [planSnap, enrollSnap, studentsSnap, sessionsSnap, linksSnap, migrationCompleted] = await Promise.all([
      tx.get(planRef),
      tx.get(planRef.collection("enrollments")),
      tx.get(teamDoc.ref.collection("students")),
      tx.get(planRef.collection("sessions")),
      tx.get(planRef.collection("sessionEventLinks")),
      loadEduAutoMigrationCompletedInTransaction(tx),
    ]);
    if (!planSnap.exists) {
      return { success: true, skipped: true, reason: "plan_not_found", teamId: safeTeamId, planId: safePlanId };
    }
    const plan = { id: planSnap.id, _docId: planSnap.id, ...(planSnap.data() || {}) };
    const planType = sanitizeStr(plan.planType, 32);
    if (planType !== "weekly" && planType !== "session") {
      return { success: true, skipped: true, reason: "non_auto_course_plan", teamId: safeTeamId, planId: safePlanId, planType };
    }
    const enrollments = enrollSnap.docs.map((doc) => ({ id: doc.id, _docId: doc.id, ...(doc.data() || {}) }));
    const students = studentsSnap.docs.map((doc) => {
      const data = doc.data() || {};
      return { ...data, id: sanitizeStr(data.id || doc.id, 100), _docId: doc.id };
    });
    const rosterStudentIds = buildEduCourseEffectiveRosterStudentIds({ plan, enrollments, students, migrationCompleted });
    const linkedSessionIds = new Set(linksSnap.docs.map((doc) => doc.id));
    const sessions = sessionsSnap.docs
      .map((doc) => ({ id: doc.id, ref: doc.ref, data: { id: doc.id, _docId: doc.id, ...(doc.data() || {}) } }))
      .sort((left, right) => {
        const leftMs = getEduCourseSessionStartMs(left.data) ?? Number.MAX_SAFE_INTEGER;
        const rightMs = getEduCourseSessionStartMs(right.data) ?? Number.MAX_SAFE_INTEGER;
        return (leftMs - rightMs) || left.id.localeCompare(right.id);
      });
    const updatedSessions = [];
    const linkedSyncSessions = [];
    const skipped = [];
    let eligibleCount = 0;
    let unchangedCount = 0;
    let pendingSessionCount = 0;
    const pushSkipped = (sessionId, reason) => {
      if (skipped.length < 20) skipped.push({ sessionId, reason });
    };
    for (const item of sessions) {
      const reason = getEduCourseSessionRosterSyncSkipReason(item.data, nowMs);
      if (reason) {
        pushSkipped(item.id, reason);
        continue;
      }
      eligibleCount += 1;
      if (eligibleCount > safeMaxSessions) {
        pendingSessionCount += 1;
        continue;
      }
      const currentIds = normalizeEduCourseRosterStudentIds(item.data.studentIds);
      const linkedEvent = linkedSessionIds.has(item.id);
      if (sameEduCourseRosterStudentIds(currentIds, rosterStudentIds)) {
        unchangedCount += 1;
        if (linkedEvent) linkedSyncSessions.push({
          sessionId: item.id,
          previousCount: currentIds.length,
          nextCount: rosterStudentIds.length,
          linkedEvent,
          unchanged: true,
        });
        continue;
      }
      tx.update(item.ref, {
        studentIds: rosterStudentIds,
        rosterSyncedAt: FieldValue.serverTimestamp(),
        rosterSyncSource: safeSource,
        updatedAt: FieldValue.serverTimestamp(),
      });
      const updatedSession = {
        sessionId: item.id,
        previousCount: currentIds.length,
        nextCount: rosterStudentIds.length,
        linkedEvent,
      };
      updatedSessions.push(updatedSession);
      if (linkedEvent) linkedSyncSessions.push(updatedSession);
    }
    if (updatedSessions.length || linkedSyncSessions.length) {
      tx.update(planRef, {
        rosterSyncedAt: FieldValue.serverTimestamp(),
        rosterSyncRevision: FieldValue.increment(1),
        rosterSyncSource: safeSource,
      });
    }
    return {
      success: true,
      reason: null,
      teamId: safeTeamId,
      planId: safePlanId,
      planType,
      rosterCount: rosterStudentIds.length,
      sessionCount: sessions.length,
      eligibleCount,
      updatedCount: updatedSessions.length,
      unchangedCount,
      pendingSessionCount,
      updatedSessions,
      linkedSyncSessions,
      skipped,
      migrationCompleted,
      source: safeSource,
    };
  });
  if (syncResult?.skipped === true || syncResult?.success === false) return syncResult;

  const linkedSync = [];
  const linkedSyncErrors = [];
  for (const session of syncResult.linkedSyncSessions || []) {
    try {
      const result = await syncCourseLessonRosterToEventInternal({
        teamId: safeTeamId,
        planId: safePlanId,
        sessionId: session.sessionId,
        source: safeSource,
      });
      if (result?.success === false || result?.orphanCleanup?.success === false) {
        throw new Error(result.reason || result.orphanCleanup?.reason || "linked_event_roster_sync_failed");
      }
      linkedSync.push({
        sessionId: session.sessionId,
        eventId: result?.eventId || "",
        orphanCancelledCount: result?.orphanCancelledCount || 0,
        promotedCount: result?.promotedCount || 0,
      });
    } catch (err) {
      linkedSyncErrors.push({ sessionId: session.sessionId, message: err?.message || String(err) });
    }
  }
  return {
    ...syncResult,
    success: linkedSyncErrors.length === 0,
    reason: linkedSyncErrors.length ? "linked_event_roster_sync_failed" : null,
    linkedSyncCandidateCount: (syncResult.linkedSyncSessions || []).length,
    linkedSync,
    linkedSyncErrors,
  };
}
async function syncEduCoursePlanAutoSessionRostersForStudentChange({ teamId, beforeData, afterData, source = "course_student_write" } = {}) {
  const safeTeamId = sanitizeStr(teamId, 100);
  const groupIds = normalizeEduCourseRosterStudentIds([
    ...getEduCourseStudentGroupIds(beforeData || {}),
    ...getEduCourseStudentGroupIds(afterData || {}),
  ]);
  if (!safeTeamId || !groupIds.length) {
    return { success: true, skipped: true, reason: "no_course_groups", teamId: safeTeamId, groupIds };
  }
  const teamDoc = await getTeamDocByTeamId(safeTeamId);
  if (!teamDoc) return { success: false, reason: "team_not_found", teamId: safeTeamId, groupIds };
  const plansSnap = await teamDoc.ref.collection("coursePlans").get();
  const groupSet = new Set(groupIds);
  const targetPlanIds = plansSnap.docs
    .map((doc) => ({ id: doc.id, data: doc.data() || {} }))
    .filter((item) => groupSet.has(sanitizeStr(item.data.groupId, 100)))
    .filter((item) => ["weekly", "session"].includes(sanitizeStr(item.data.planType, 32)))
    .map((item) => item.id);
  const results = [];
  for (const targetPlanId of targetPlanIds) {
    results.push(await syncEduCoursePlanAutoSessionRostersInternal({
      teamId: safeTeamId,
      planId: targetPlanId,
      source,
    }));
  }
  const failed = results.filter((result) => result?.success === false);
  return {
    success: failed.length === 0,
    reason: failed.length ? "course_roster_sync_failed" : null,
    teamId: safeTeamId,
    groupIds,
    planCount: targetPlanIds.length,
    updatedCount: results.reduce((sum, result) => sum + (result?.updatedCount || 0), 0),
    results,
  };
}

async function resolveCourseCallerName(request, callerUid) {
  const found = await findUserDocByUidOrLineUserId(callerUid);
  let authDisplayName = "";
  try {
    const authUser = await authAdmin.getUser(callerUid);
    authDisplayName = getDisplayNameFromAuthRecord(authUser, "");
  } catch (_) {}
  return normalizeAuditText(
    found?.data?.displayName
      || found?.data?.name
      || authDisplayName
      || request.auth?.token?.name
      || callerUid,
    80
  );
}

exports.listEduCourseEnrollments = onCall(
  { region: "asia-east1", timeoutSeconds: 30, memory: "256MiB", minInstances: 0 },
  async (request) => {
    if (!request.auth?.uid) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }
    const callerUid = request.auth.uid;
    const { teamId, planId } = normalizeEduCourseRequestIds(request.data || {});
    const access = await getCallerAccessContext(request);
    const teamDoc = await getTeamDocByTeamId(teamId);
    if (!teamDoc) throw createEduCourseHttpsError("TEAM_NOT_FOUND");
    const teamRef = teamDoc.ref;
    const isStaff = isTeamStaffForData(teamDoc.data, callerUid)
      || access.isSuperAdmin
      || access.hasPermission("team.manage_all");
    const planRef = teamRef.collection("coursePlans").doc(planId);
    const [planSnap, enrollSnap, studentsSnap, migrationCompleted] = await Promise.all([
      planRef.get(),
      planRef.collection("enrollments").get(),
      teamRef.collection("students").get(),
      loadEduAutoMigrationCompleted(),
    ]);
    if (!planSnap.exists) throw createEduCourseHttpsError("PLAN_NOT_FOUND");

    const plan = { id: planSnap.id, _docId: planSnap.id, ...(planSnap.data() || {}) };
    const students = studentsSnap.docs.map((doc) => {
      const data = doc.data() || {};
      return { ...data, id: sanitizeStr(data.id || doc.id, 100), _docId: doc.id };
    });
    const enrollments = enrollSnap.docs.map((doc) => ({ id: doc.id, _docId: doc.id, ...(doc.data() || {}) }));
    const summary = buildCourseEnrollmentSummary({
      plan,
      enrollments,
      students,
      migrationCompleted,
      callerUid,
      includeReviewCounts: isStaff,
    });
    const visibleEnrollments = enrollments
      .map((enrollment) => {
        const studentId = sanitizeStr(enrollment.studentId, 100);
        const student = resolveUniqueEduStudent(students, studentId);
        const owned = isCourseEnrollmentOwnedByCaller(enrollment, student, callerUid);
        if (!isStaff && !owned) return null;
        return serializeCourseEnrollment(enrollment, { includePrivate: isStaff });
      })
      .filter(Boolean);

    return {
      success: true,
      teamId,
      planId,
      isStaff,
      migrationCompleted,
      summary,
      enrollments: visibleEnrollments,
    };
  }
);

exports.listEduCourseEnrollmentSummaries = onCall(
  { region: "asia-east1", timeoutSeconds: 30, memory: "256MiB", minInstances: 0 },
  async (request) => {
    if (!request.auth?.uid) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }
    const callerUid = request.auth.uid;
    const { teamId, planIds } = normalizeEduCourseSummaryRequestIds(request.data || {});
    const teamDoc = await getTeamDocByTeamId(teamId);
    if (!teamDoc) throw createEduCourseHttpsError("TEAM_NOT_FOUND");
    const teamRef = teamDoc.ref;
    const access = await getCallerAccessContext(request);
    const isStaff = isTeamStaffForData(teamDoc.data, callerUid)
      || access.isSuperAdmin
      || access.hasPermission("team.manage_all");
    const planRefs = planIds.map((planId) => teamRef.collection("coursePlans").doc(planId));
    const [planSnaps, enrollSnaps, studentsSnap, migrationCompleted] = await Promise.all([
      Promise.all(planRefs.map((planRef) => planRef.get())),
      Promise.all(planRefs.map((planRef) => planRef.collection("enrollments").get())),
      teamRef.collection("students").get(),
      loadEduAutoMigrationCompleted(),
    ]);
    const students = studentsSnap.docs.map((doc) => {
      const data = doc.data() || {};
      return { ...data, id: sanitizeStr(data.id || doc.id, 100), _docId: doc.id };
    });
    const summaries = {};
    planIds.forEach((planId, index) => {
      const planSnap = planSnaps[index];
      if (!planSnap.exists) {
        summaries[planId] = null;
        return;
      }
      const plan = { id: planSnap.id, _docId: planSnap.id, ...(planSnap.data() || {}) };
      const enrollments = enrollSnaps[index].docs.map((doc) => ({ id: doc.id, _docId: doc.id, ...(doc.data() || {}) }));
      summaries[planId] = buildCourseEnrollmentSummary({
        plan,
        enrollments,
        students,
        migrationCompleted,
        callerUid,
        includeReviewCounts: isStaff,
      });
    });
    return {
      success: true,
      teamId,
      planIds,
      migrationCompleted,
      summaries,
    };
  }
);

exports.syncEduCoursePlanAutoSessionRosters = onCall(
  { ...EDU_COURSE_ROSTER_SYNC_FUNCTION_OPTIONS, minInstances: 0 },
  async (request) => {
    if (!request.auth?.uid) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }
    const callerUid = request.auth.uid;
    const { teamId, planId } = normalizeEduCourseRequestIds(request.data || {});
    const access = await getCallerAccessContext(request);
    const teamDoc = await getTeamDocByTeamId(teamId);
    if (!teamDoc) throw createEduCourseHttpsError("TEAM_NOT_FOUND");
    if (!hasEduCourseStaffAccess(teamDoc.data, callerUid, access)) {
      throw createEduCourseHttpsError("PERMISSION_DENIED");
    }
    const result = await syncEduCoursePlanAutoSessionRostersInternal({
      teamId,
      planId,
      source: "syncEduCoursePlanAutoSessionRosters",
      maxSessions: request.data?.maxSessions,
    });
    if (result?.success === false) {
      throw new HttpsError("failed-precondition", "COURSE_SESSION_ROSTER_SYNC_FAILED", result);
    }
    return result;
  }
);
exports.onEduCourseEnrollmentRosterSourceWrite = onDocumentWritten(
  {
    ...EDU_COURSE_ROSTER_SYNC_TRIGGER_OPTIONS,
    document: "teams/{teamId}/coursePlans/{planId}/enrollments/{enrollmentId}",
  },
  async (event) => {
    const beforeData = event.data?.before?.exists ? (event.data.before.data() || {}) : null;
    const afterData = event.data?.after?.exists ? (event.data.after.data() || {}) : null;
    if (!hasEduCourseEnrollmentRosterRelevantChange(beforeData, afterData)) return null;
    const result = await syncEduCoursePlanAutoSessionRostersInternal({
      teamId: event.params.teamId,
      planId: event.params.planId,
      source: "course_enrollment_write",
    });
    if (result?.updatedCount || result?.success === false) {
      console.log("[courseEnrollmentRosterSync]", result);
    }
    if (result?.success === false) throw new Error(result.reason || "course_enrollment_roster_sync_failed");
    return result;
  }
);
exports.onEduCourseStudentRosterSourceWrite = onDocumentWritten(
  {
    ...EDU_COURSE_ROSTER_SYNC_TRIGGER_OPTIONS,
    document: "teams/{teamId}/students/{studentId}",
  },
  async (event) => {
    const beforeData = event.data?.before?.exists ? (event.data.before.data() || {}) : null;
    const afterData = event.data?.after?.exists ? (event.data.after.data() || {}) : null;
    if (!hasEduCourseStudentRosterRelevantChange(beforeData, afterData)) return null;
    const result = await syncEduCoursePlanAutoSessionRostersForStudentChange({
      teamId: event.params.teamId,
      beforeData,
      afterData,
      source: "course_student_write",
    });
    if (result?.updatedCount || result?.success === false) {
      console.log("[courseStudentRosterSync]", result);
    }
    if (result?.success === false) throw new Error(result.reason || "course_student_roster_sync_failed");
    return result;
  }
);
exports.onEduCoursePlanRosterSourceWrite = onDocumentWritten(
  {
    ...EDU_COURSE_ROSTER_SYNC_TRIGGER_OPTIONS,
    document: "teams/{teamId}/coursePlans/{planId}",
  },
  async (event) => {
    const beforeData = event.data?.before?.exists ? (event.data.before.data() || {}) : null;
    const afterData = event.data?.after?.exists ? (event.data.after.data() || {}) : null;
    if (!hasEduCoursePlanRosterRelevantChange(beforeData, afterData)) return null;
    const result = await syncEduCoursePlanAutoSessionRostersInternal({
      teamId: event.params.teamId,
      planId: event.params.planId,
      source: "course_plan_write",
    });
    if (result?.updatedCount || result?.success === false) {
      console.log("[coursePlanRosterSync]", result);
    }
    if (result?.success === false) throw new Error(result.reason || "course_plan_roster_sync_failed");
    return result;
  }
);
function normalizeEduDateKey(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return getTaipeiDateKey(value);
  }
  if (value && typeof value.toDate === "function") {
    const date = value.toDate();
    if (date instanceof Date && !Number.isNaN(date.getTime())) {
      return getTaipeiDateKey(date);
    }
  }
  if (value && Number.isFinite(Number(value.seconds))) {
    return getTaipeiDateKey(new Date(Number(value.seconds) * 1000));
  }
  const raw = sanitizeStr(value, 24).replace(/\//g, "-");
  const match = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!match) return "";
  return [
    match[1],
    String(Number(match[2])).padStart(2, "0"),
    String(Number(match[3])).padStart(2, "0"),
  ].join("-");
}

function getTaipeiDateKey(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const values = {};
  parts.forEach((part) => {
    if (part.type !== "literal") values[part.type] = part.value;
  });
  return `${values.year}-${values.month}-${values.day}`;
}

function addDaysToDateKey(dateKey, days) {
  const date = new Date(`${dateKey}T00:00:00+08:00`);
  date.setUTCDate(date.getUTCDate() + days);
  return getTaipeiDateKey(date);
}

function sanitizeEduWeekdays(value) {
  if (!Array.isArray(value)) return [];
  return Array.from(new Set(value
    .map((item) => Number(item))
    .filter((item) => Number.isInteger(item) && item >= 0 && item <= 6)));
}

function getEduAttendanceRecordKind(record) {
  const kind = sanitizeStr(record?.kind, 20);
  if (kind === "leave") return "leave";
  if (kind === "registered") return "registered";
  return "signin";
}

function getEduAttendanceKindPriority(kind) {
  if (kind === "signin") return 3;
  if (kind === "leave") return 2;
  if (kind === "registered") return 1;
  return 0;
}

function setEduAttendanceMapValue(target, key, record) {
  if (!key || !record) return;
  const nextKind = getEduAttendanceRecordKind(record);
  const existing = target.get(key);
  if (!existing || getEduAttendanceKindPriority(nextKind) >= getEduAttendanceKindPriority(existing.kind)) {
    target.set(key, { kind: nextKind, record });
  }
}

function getEduStudentIdAliases(student, fallbackId) {
  return Array.from(new Set([
    sanitizeStr(fallbackId, 100),
    sanitizeStr(student?.id, 100),
    sanitizeStr(student?._docId, 100),
  ].filter(Boolean)));
}

// 歸屬判斷：代號（文件代號或 id 欄位）恰好對到一份學員文件才回傳，0 份或多份回 null
function resolveUniqueEduStudent(students, studentId) {
  if (!studentId) return null;
  const matches = new Map();
  students.forEach((student) => {
    if (sanitizeStr(student._docId, 100) === studentId || sanitizeStr(student.id, 100) === studentId) {
      matches.set(student._docId, student);
    }
  });
  return matches.size === 1 ? matches.values().next().value : null;
}

function isEduStudentInPlan(student, plan, enrollments) {
  const studentIdAliases = getEduStudentIdAliases(student);
  if (!studentIdAliases.length || !plan) return false;
  const groupIds = Array.isArray(student?.groupIds)
    ? student.groupIds.map((value) => sanitizeStr(value, 100))
    : [];
  const groupId = sanitizeStr(plan.groupId, 100);
  if (groupId && groupIds.includes(groupId)) return true;
  return (enrollments || []).some((enrollment) =>
    studentIdAliases.includes(sanitizeStr(enrollment.studentId, 100))
      && sanitizeStr(enrollment.status, 32).toLowerCase() === "approved"
  );
}

function getEduStudentPlanStartDate(student, enrollments) {
  const studentIdAliases = getEduStudentIdAliases(student);
  const candidateDates = [
    normalizeEduDateKey(student?.enrolledAt),
    normalizeEduDateKey(student?.joinedAt),
    normalizeEduDateKey(student?.createdAt),
  ];
  (enrollments || []).forEach((enrollment) => {
    if (!studentIdAliases.includes(sanitizeStr(enrollment.studentId, 100))) return;
    if (sanitizeStr(enrollment.status, 32).toLowerCase() !== "approved") return;
    candidateDates.push(
      normalizeEduDateKey(enrollment.reviewedAt),
      normalizeEduDateKey(enrollment.approvedAt),
      normalizeEduDateKey(enrollment.enrolledAt),
      normalizeEduDateKey(enrollment.appliedAt),
      normalizeEduDateKey(enrollment.createdAt)
    );
  });
  return candidateDates.filter(Boolean).sort()[0] || "";
}

function createEduAttendanceSummary() {
  return {
    total: 0,
    pastTotal: 0,
    attended: 0,
    leave: 0,
    missing: 0,
    upcoming: 0,
    attendanceRate: 0,
  };
}

function bumpEduAttendanceSummary(summary, status) {
  summary.total += 1;
  if (status === "upcoming") {
    summary.upcoming += 1;
    return;
  }
  summary.pastTotal += 1;
  if (status === "attended") summary.attended += 1;
  else if (status === "leave") summary.leave += 1;
  else summary.missing += 1;
}

function finalizeEduAttendanceSummary(summary) {
  summary.attendanceRate = summary.pastTotal > 0
    ? Math.round((summary.attended / summary.pastTotal) * 100)
    : 0;
  return summary;
}

function buildEduAttendanceLessonStatus({ date, todayKey, attendance }) {
  if (date && date > todayKey) return "upcoming";
  if (attendance?.kind === "leave") return "leave";
  if (attendance?.kind === "signin") return "attended";
  return "missing";
}

function buildEduWeeklyAttendanceDates(plan, todayKey, attendanceStartKey) {
  const weekdays = sanitizeEduWeekdays(plan.weekdays);
  if (!weekdays.length) return [];
  const lowerBound = addDaysToDateKey(todayKey, -365);
  const planStart = normalizeEduDateKey(plan.startDate);
  const attendanceStart = normalizeEduDateKey(attendanceStartKey);
  const startDate = [lowerBound, planStart, attendanceStart]
    .filter(Boolean)
    .sort()
    .pop() || lowerBound;
  const hardEnd = normalizeEduDateKey(plan.endDate);
  const futureLimit = addDaysToDateKey(todayKey, 45);
  const endDate = hardEnd && hardEnd < futureLimit ? hardEnd : futureLimit;
  const dates = [];
  let cursor = startDate;
  let guard = 0;
  while (cursor && cursor <= endDate && guard < 430) {
    const day = new Date(`${cursor}T00:00:00+08:00`).getDay();
    if (weekdays.includes(day)) dates.push(cursor);
    cursor = addDaysToDateKey(cursor, 1);
    guard += 1;
  }
  return dates;
}

exports.getEduStudentAttendanceOverview = onCall(
  { region: "asia-east1", timeoutSeconds: 30, memory: "256MiB" },
  async (request) => {
    if (!request.auth?.uid) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }
    const callerUid = sanitizeStr(request.auth.uid, 128);
    const teamId = sanitizeStr(request.data?.teamId, 100);
    const targetStudentId = sanitizeStr(request.data?.studentId, 100);
    if (!teamId) throw new HttpsError("invalid-argument", "teamId is required");
    if (!targetStudentId) throw new HttpsError("invalid-argument", "studentId is required");

    const [teamDoc, access] = await Promise.all([
      getTeamDocByTeamId(teamId),
      getCallerAccessContext(request),
    ]);
    if (!teamDoc) throw createEduCourseHttpsError("TEAM_NOT_FOUND");
    const teamRef = teamDoc.ref;
    const isStaff = isTeamStaffForData(teamDoc.data, callerUid)
      || access.isSuperAdmin
      || access.hasPermission("team.manage_all");

    const [studentsSnap, plansSnap, attendanceSnap] = await Promise.all([
      teamRef.collection("students").get(),
      teamRef.collection("coursePlans").get(),
      db.collection("eduAttendance")
        .where("teamId", "==", teamId)
        .where("studentId", "==", targetStudentId)
        .get(),
    ]);

    const students = studentsSnap.docs.map((doc) => {
      const data = doc.data() || {};
      return { ...data, id: sanitizeStr(data.id || doc.id, 100), _docId: doc.id };
    });
    const student = students.find((item) => {
      const id = sanitizeStr(item.id, 100);
      const docId = sanitizeStr(item._docId, 100);
      return id === targetStudentId || docId === targetStudentId;
    });
    if (!student) throw createEduCourseHttpsError("STUDENT_NOT_FOUND");
    // 非幹部：後面會用全部代號查紀錄，所以每個代號都要恰好對到這位學員
    const studentIdAliases = getEduStudentIdAliases(student, targetStudentId);
    const uniquelyResolved = studentIdAliases.every((id) => resolveUniqueEduStudent(students, id));
    if (!isStaff && !(uniquelyResolved && isStudentOwnedByUid(student, callerUid))) {
      throw createEduCourseHttpsError("STUDENT_FORBIDDEN");
    }

    const todayKey = getTaipeiDateKey();
    let attendanceDocs = attendanceSnap.docs;
    const alternateStudentIds = studentIdAliases.filter((id) => id !== targetStudentId);
    if (alternateStudentIds.length) {
      const alternateSnaps = await Promise.all(alternateStudentIds.map((id) =>
        db.collection("eduAttendance")
          .where("teamId", "==", teamId)
          .where("studentId", "==", id)
          .get()
      ));
      attendanceDocs = attendanceDocs.concat(...alternateSnaps.map((snap) => snap.docs));
    }

    const planDocs = plansSnap.docs.map((doc) => ({ ref: doc.ref, id: doc.id, data: doc.data() || {} }));
    const planDetailList = await Promise.all(planDocs.map(async (entry) => {
      const [enrollSnap, sessionSnap] = await Promise.all([
        entry.ref.collection("enrollments").get(),
        entry.ref.collection("sessions").get(),
      ]);
      const plan = {
        ...entry.data,
        id: sanitizeStr(entry.data.id || entry.id, 100),
        _docId: entry.id,
      };
      const enrollments = enrollSnap.docs.map((doc) => ({ id: doc.id, _docId: doc.id, ...(doc.data() || {}) }));
      const sessions = sessionSnap.docs.map((doc) => ({ id: doc.id, _docId: doc.id, ...(doc.data() || {}) }));
      return { plan, enrollments, sessions };
    }));

    const seenAttendanceDocIds = new Set();
    const attendanceRecords = attendanceDocs
      .map((doc) => ({ id: doc.id, _docId: doc.id, ...(doc.data() || {}) }))
      .filter((record) => {
        const id = sanitizeStr(record._docId || record.id, 100);
        if (!id) return true;
        if (seenAttendanceDocIds.has(id)) return false;
        seenAttendanceDocIds.add(id);
        return true;
      })
      .filter((record) => sanitizeStr(record.status, 32) !== "removed");
    const bySession = new Map();
    const byPlanDate = new Map();
    const byGroupDate = new Map();
    attendanceRecords.forEach((record) => {
      const date = normalizeEduDateKey(record.date);
      const planId = sanitizeStr(record.coursePlanId, 100);
      const sessionId = sanitizeStr(record.sessionId, 100);
      const groupId = sanitizeStr(record.groupId, 100);
      if (!date) return;
      if (planId && sessionId) setEduAttendanceMapValue(bySession, `${planId}|${sessionId}`, record);
      if (planId) setEduAttendanceMapValue(byPlanDate, `${planId}|${date}`, record);
      if (groupId) setEduAttendanceMapValue(byGroupDate, `${groupId}|${date}`, record);
    });

    const lessons = [];
    const consumedRecordIds = new Set();
    const planSummaries = new Map();
    const ensurePlanSummary = (plan) => {
      const planId = sanitizeStr(plan?.id || plan?._docId || "unknown", 100) || "unknown";
      if (!planSummaries.has(planId)) {
        planSummaries.set(planId, {
          id: planId,
          name: sanitizeStr(plan?.name, 120) || "未命名課程",
          planType: sanitizeStr(plan?.planType, 32) || "session",
          active: plan?.active !== false,
          groupId: sanitizeStr(plan?.groupId, 100),
          summary: createEduAttendanceSummary(),
        });
      }
      return planSummaries.get(planId);
    };
    const addLesson = (lesson, plan) => {
      if (!lesson.date) return;
      lessons.push(lesson);
      const planSummary = ensurePlanSummary(plan);
      bumpEduAttendanceSummary(planSummary.summary, lesson.status);
    };

    planDetailList.forEach(({ plan, enrollments, sessions }) => {
      const planId = sanitizeStr(plan.id || plan._docId, 100);
      const studentInPlan = isEduStudentInPlan(student, plan, enrollments);
      const studentPlanStartKey = getEduStudentPlanStartDate(student, enrollments);
      if (!studentInPlan && !attendanceRecords.some((record) => sanitizeStr(record.coursePlanId, 100) === planId)) return;
      if (!isStaff && plan.visibleOnTeamPage === false && !studentInPlan) return;

      if (sanitizeStr(plan.planType, 32) === "weekly") {
        buildEduWeeklyAttendanceDates(plan, todayKey, studentPlanStartKey).forEach((date) => {
          const attendance = byPlanDate.get(`${planId}|${date}`)
            || byGroupDate.get(`${sanitizeStr(plan.groupId, 100)}|${date}`);
          if (attendance?.record?.id) consumedRecordIds.add(attendance.record.id);
          const status = buildEduAttendanceLessonStatus({ date, todayKey, attendance });
          addLesson({
            id: `${planId}:${date}`,
            planId,
            planName: sanitizeStr(plan.name, 120) || "未命名課程",
            planType: "weekly",
            sessionId: "",
            sessionTitle: "固定週期課",
            date,
            startTime: sanitizeStr(plan.startTime || plan.timeStart, 20),
            endTime: sanitizeStr(plan.endTime || plan.timeEnd, 20),
            location: sanitizeStr(plan.location, 160),
            status,
            attendanceKind: attendance?.kind || null,
            source: "weekly",
          }, plan);
        });
        return;
      }

      sessions.forEach((session) => {
        const date = normalizeEduDateKey(session.date);
        if (!date) return;
        const rosterIds = Array.isArray(session.studentIds)
          ? session.studentIds.map((value) => sanitizeStr(value, 100)).filter(Boolean)
          : [];
        const studentInRoster = studentIdAliases.some((id) => rosterIds.includes(id));
        const sessionId = sanitizeStr(session.id || session._docId, 100);
        const attendance = bySession.get(`${planId}|${sessionId}`)
          || byPlanDate.get(`${planId}|${date}`)
          || byGroupDate.get(`${sanitizeStr(plan.groupId, 100)}|${date}`);
        if (rosterIds.length && !studentInRoster) return;
        if (!rosterIds.length && !studentInPlan) return;
        if (!studentInRoster && studentPlanStartKey && date < studentPlanStartKey && !attendance) return;
        if (attendance?.record?.id) consumedRecordIds.add(attendance.record.id);
        const status = buildEduAttendanceLessonStatus({ date, todayKey, attendance });
        addLesson({
          id: `${planId}:${sessionId || date}`,
          planId,
          planName: sanitizeStr(plan.name, 120) || "未命名課程",
          planType: sanitizeStr(plan.planType, 32) || "session",
          sessionId,
          sessionTitle: sanitizeStr(session.title || session.topic || session.focus, 120) || "課堂",
          date,
          startTime: sanitizeStr(session.startTime, 20),
          endTime: sanitizeStr(session.endTime, 20),
          location: sanitizeStr(session.location || plan.location, 160),
          status,
          attendanceKind: attendance?.kind || null,
          source: "session",
        }, plan);
      });
    });

    attendanceRecords.forEach((record) => {
      const recordId = sanitizeStr(record.id || record._docId, 100);
      if (recordId && consumedRecordIds.has(recordId)) return;
      const date = normalizeEduDateKey(record.date);
      if (!date) return;
      const planId = sanitizeStr(record.coursePlanId, 100);
      const planDetail = planDetailList.find((item) => sanitizeStr(item.plan.id || item.plan._docId, 100) === planId);
      const plan = planDetail?.plan || {
        id: planId || `record-${sanitizeStr(record.groupId, 100) || "general"}`,
        name: planId ? "未命名課程" : "其他簽到",
        planType: "record",
        groupId: sanitizeStr(record.groupId, 100),
      };
      const attendance = { kind: getEduAttendanceRecordKind(record), record };
      const status = attendance.kind === "leave" ? "leave" : "attended";
      addLesson({
        id: `record:${recordId || `${plan.id}:${date}`}`,
        planId: sanitizeStr(plan.id || plan._docId, 100),
        planName: sanitizeStr(plan.name, 120) || "其他簽到",
        planType: sanitizeStr(plan.planType, 32) || "record",
        sessionId: sanitizeStr(record.sessionId, 100),
        sessionTitle: sanitizeStr(record.sessionTitle, 120) || "補登紀錄",
        date,
        startTime: sanitizeStr(record.time, 20),
        endTime: "",
        location: sanitizeStr(record.location, 160),
        status,
        attendanceKind: attendance.kind,
        source: "record",
      }, plan);
    });

    const summary = createEduAttendanceSummary();
    lessons.forEach((lesson) => bumpEduAttendanceSummary(summary, lesson.status));
    finalizeEduAttendanceSummary(summary);
    const planList = Array.from(planSummaries.values())
      .map((plan) => ({ ...plan, summary: finalizeEduAttendanceSummary(plan.summary) }))
      .sort((a, b) => a.name.localeCompare(b.name, "zh-Hant"));
    const months = Array.from(new Set(lessons
      .map((lesson) => lesson.date ? lesson.date.slice(0, 7) : "")
      .filter(Boolean)))
      .sort()
      .reverse();
    lessons.sort((a, b) => {
      const dateCompare = String(b.date || "").localeCompare(String(a.date || ""));
      if (dateCompare) return dateCompare;
      return String(b.startTime || "").localeCompare(String(a.startTime || ""));
    });

    return {
      success: true,
      teamId,
      generatedAt: new Date().toISOString(),
      student: {
        id: sanitizeStr(student.id || student._docId, 100),
        name: sanitizeStr(student.name || student.displayName || student.studentName, 80) || "學員",
        groupIds: Array.isArray(student.groupIds) ? student.groupIds.map((value) => sanitizeStr(value, 100)).filter(Boolean) : [],
        groupNames: Array.isArray(student.groupNames) ? student.groupNames.map((value) => sanitizeStr(value, 80)).filter(Boolean) : [],
      },
      summary: finalizeEduAttendanceSummary(summary),
      plans: planList,
      months,
      lessons,
    };
  }
);

const EDU_ROSTER_SNAPSHOT_SCHEMA_VERSION = 1;
const EDU_ROSTER_PUBLIC_SCOPE = "publicBase";
const EDU_ROSTER_STAFF_SCOPE = "staffBase";
const EDU_ROSTER_PUBLIC_TTL_MS = 30 * 1000;
const EDU_ROSTER_STAFF_TTL_MS = 15 * 1000;

function normalizeEduRosterHashValue(value) {
  if (Array.isArray(value)) return value.map(normalizeEduRosterHashValue);
  if (value && typeof value === "object") {
    return Object.keys(value).sort().reduce((acc, key) => {
      acc[key] = normalizeEduRosterHashValue(value[key]);
      return acc;
    }, {});
  }
  return value;
}

function eduRosterHash(value) {
  return crypto.createHash("sha256")
    .update(JSON.stringify(normalizeEduRosterHashValue(value)))
    .digest("hex");
}

function normalizeEduRosterRevisionValue(value) {
  const ms = getTimestampMillis(value);
  if (Number.isFinite(ms)) return String(ms);
  const raw = sanitizeStr(value, 120);
  return raw || "";
}

function getEduRosterSourceRevision(data, fallbackId) {
  const src = data && typeof data === "object" ? data : {};
  return normalizeEduRosterRevisionValue(
    src.updatedAt || src.modifiedAt || src.touchedAt || src.occupancyTouchedAt || src.createdAt
  ) || sanitizeStr(fallbackId, 100);
}

function getEduRosterSnapshotTtlMs(scope) {
  return scope === EDU_ROSTER_STAFF_SCOPE ? EDU_ROSTER_STAFF_TTL_MS : EDU_ROSTER_PUBLIC_TTL_MS;
}

function buildEduRosterStudentIdsDigest(studentIds) {
  return eduRosterHash((Array.isArray(studentIds) ? studentIds : []).map((value) => sanitizeStr(value, 100)));
}

function buildEduRosterBasePayloadVersion({
  scope,
  payload,
  studentIdsDigest,
  planRevision,
  sessionRevision,
  attendanceRevision,
  staffEnrollmentRevision,
}) {
  const rows = Array.isArray(payload?.students) ? payload.students : [];
  return eduRosterHash({
    scope,
    studentIdsDigest,
    planRevision,
    sessionRevision,
    attendanceRevision,
    staffEnrollmentRevision: scope === EDU_ROSTER_STAFF_SCOPE ? staffEnrollmentRevision : "",
    rosterPublic: payload?.rosterPublic === true,
    session: payload?.session || null,
    students: rows,
    staffEnrollmentByStudentId: scope === EDU_ROSTER_STAFF_SCOPE ? (payload?.staffEnrollmentByStudentId || {}) : null,
  });
}

function buildEduRosterSnapshotMeta({
  scope,
  payload,
  studentIdsDigest,
  planRevision,
  sessionRevision,
  attendanceRevision,
  staffEnrollmentRevision,
  nowMs,
}) {
  const ttlMs = getEduRosterSnapshotTtlMs(scope);
  return {
    schemaVersion: EDU_ROSTER_SNAPSHOT_SCHEMA_VERSION,
    scope,
    builtAtIso: new Date(nowMs).toISOString(),
    builtAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
    cacheTtlMs: ttlMs,
    studentIdsDigest,
    planRevision,
    sessionRevision,
    attendanceRevision,
    staffEnrollmentRevision: scope === EDU_ROSTER_STAFF_SCOPE ? staffEnrollmentRevision : "",
    payloadVersion: buildEduRosterBasePayloadVersion({
      scope,
      payload,
      studentIdsDigest,
      planRevision,
      sessionRevision,
      attendanceRevision,
      staffEnrollmentRevision,
    }),
  };
}

function getEduRosterSnapshotRef(sessionRef, scope) {
  if (scope !== EDU_ROSTER_PUBLIC_SCOPE && scope !== EDU_ROSTER_STAFF_SCOPE) return null;
  return sessionRef.collection("rosterSnapshots").doc(scope);
}

function isEduRosterSnapshotFresh(snapshotDoc, expected) {
  if (!snapshotDoc?.exists) return false;
  const data = snapshotDoc.data() || {};
  const meta = data.meta || {};
  return data.schemaVersion === EDU_ROSTER_SNAPSHOT_SCHEMA_VERSION
    && data.scope === expected.scope
    && meta.schemaVersion === EDU_ROSTER_SNAPSHOT_SCHEMA_VERSION
    && meta.scope === expected.scope
    && meta.studentIdsDigest === expected.studentIdsDigest
    && meta.planRevision === expected.planRevision
    && meta.sessionRevision === expected.sessionRevision
    && meta.attendanceRevision === expected.attendanceRevision
    && meta.staffEnrollmentRevision === expected.staffEnrollmentRevision
    && Number(meta.expiresAtMs || 0) > expected.nowMs
    && data.payload
    && typeof data.payload === "object";
}

async function readEduRosterSnapshot({
  sessionRef,
  scope,
  studentIdsDigest,
  planRevision,
  sessionRevision,
  attendanceRevision,
  staffEnrollmentRevision,
  nowMs,
}) {
  const snapshotRef = getEduRosterSnapshotRef(sessionRef, scope);
  if (!snapshotRef) return null;
  try {
    const snap = await snapshotRef.get();
    if (!isEduRosterSnapshotFresh(snap, {
      scope,
      studentIdsDigest,
      planRevision,
      sessionRevision,
      attendanceRevision,
      staffEnrollmentRevision,
      nowMs,
    })) {
      return null;
    }
    const data = snap.data() || {};
    return {
      payload: data.payload || {},
      meta: data.meta || {},
    };
  } catch (err) {
    console.warn("[listEduCoursePublicRoster] snapshot read failed", {
      scope,
      code: err?.code || "",
      message: err?.message || "",
    });
    return null;
  }
}

async function writeEduRosterSnapshot({ sessionRef, scope, payload, meta }) {
  const snapshotRef = getEduRosterSnapshotRef(sessionRef, scope);
  if (!snapshotRef) return false;
  try {
    await snapshotRef.set({
      schemaVersion: EDU_ROSTER_SNAPSHOT_SCHEMA_VERSION,
      scope,
      meta,
      payload,
      updatedAt: FieldValue.serverTimestamp(),
    });
    return true;
  } catch (err) {
    console.warn("[listEduCoursePublicRoster] snapshot write failed", {
      scope,
      code: err?.code || "",
      message: err?.message || "",
    });
    return false;
  }
}

function mapEduRosterStudentDoc(doc) {
  const data = doc.data() || {};
  return { ...data, id: sanitizeStr(data.id || doc.id, 100), _docId: doc.id };
}

function addEduRosterStudentToMap(studentsById, student) {
  [student.id, student._docId].forEach((value) => {
    const key = sanitizeStr(value, 100);
    if (key) studentsById.set(key, student);
  });
}

async function fetchEduRosterStudentsByIds(teamRef, studentIds) {
  const uniqueIds = Array.from(new Set(
    (Array.isArray(studentIds) ? studentIds : []).map((value) => sanitizeStr(value, 100)).filter(Boolean)
  ));
  const studentsById = new Map();
  if (!uniqueIds.length) return studentsById;

  const directLookupIds = uniqueIds.filter((studentId) => !studentId.includes("/"));
  const missingIds = new Set(uniqueIds);
  const directSnaps = await Promise.all(
    directLookupIds.map((studentId) => teamRef.collection("students").doc(studentId).get()
      .then((snap) => ({ studentId, snap }))
      .catch((err) => {
        console.warn("[listEduCoursePublicRoster] student doc lookup failed", {
          code: err?.code || "",
          message: err?.message || "",
        });
        return { studentId, snap: null };
      }))
  );
  directSnaps.forEach(({ studentId, snap }) => {
    if (!snap?.exists) return;
    const student = mapEduRosterStudentDoc(snap);
    addEduRosterStudentToMap(studentsById, student);
    missingIds.delete(studentId);
  });

  const fallbackIds = uniqueIds.filter((studentId) => missingIds.has(studentId));
  for (let i = 0; i < fallbackIds.length; i += 10) {
    const chunk = fallbackIds.slice(i, i + 10);
    if (!chunk.length) continue;
    try {
      const snap = await teamRef.collection("students").where("id", "in", chunk).get();
      snap.docs.forEach((doc) => {
        const student = mapEduRosterStudentDoc(doc);
        addEduRosterStudentToMap(studentsById, student);
      });
    } catch (err) {
      console.warn("[listEduCoursePublicRoster] student id fallback failed", {
        code: err?.code || "",
        message: err?.message || "",
      });
    }
  }
  return studentsById;
}

function assignEduRosterAttendanceRecord(target, record, sessionId) {
  const recordSessionId = sanitizeStr(record.sessionId, 100);
  if (recordSessionId && recordSessionId !== sessionId) return;
  const status = sanitizeStr(record.status, 32).toLowerCase();
  if (status === "removed" || status === "cancelled" || status === "canceled") return;
  const studentId = sanitizeStr(record.studentId, 100);
  if (!studentId) return;
  const kind = getEduAttendanceRecordKind(record);
  if (!target[studentId] || getEduAttendanceKindPriority(kind) >= getEduAttendanceKindPriority(target[studentId])) {
    target[studentId] = kind;
  }
}

function mergeEduRosterAttendanceByStudentId(...sources) {
  const merged = {};
  sources.forEach((source) => {
    Object.entries(source || {}).forEach(([studentId, kind]) => {
      if (!studentId) return;
      if (!merged[studentId] || getEduAttendanceKindPriority(kind) >= getEduAttendanceKindPriority(merged[studentId])) {
        merged[studentId] = kind;
      }
    });
  });
  return merged;
}

async function fetchEduRosterAttendanceByStudentId({ teamId, planId, sessionId, date }) {
  const legacyAttendanceByStudentId = {};
  const sessionAttendanceByStudentId = {};
  if (date) {
    try {
      const dateAttendanceSnap = await db.collection("eduAttendance")
        .where("teamId", "==", teamId)
        .where("coursePlanId", "==", planId)
        .where("date", "==", date)
        .get();
      dateAttendanceSnap.docs.forEach((doc) => {
        const record = { id: doc.id, ...(doc.data() || {}) };
        const recordSessionId = sanitizeStr(record.sessionId, 100);
        assignEduRosterAttendanceRecord(
          recordSessionId ? sessionAttendanceByStudentId : legacyAttendanceByStudentId,
          record,
          sessionId
        );
      });
    } catch (err) {
      console.warn("[listEduCoursePublicRoster] attendance date query failed", {
        teamId,
        planId,
        sessionId,
        code: err?.code || "",
        message: err?.message || "",
      });
    }
  }

  try {
    const sessionAttendanceSnap = await db.collection("eduAttendance")
      .where("teamId", "==", teamId)
      .where("coursePlanId", "==", planId)
      .where("sessionId", "==", sessionId)
      .get();
    sessionAttendanceSnap.docs.forEach((doc) => {
      assignEduRosterAttendanceRecord(
        sessionAttendanceByStudentId,
        { id: doc.id, ...(doc.data() || {}) },
        sessionId
      );
    });
  } catch (sessionErr) {
    console.warn("[listEduCoursePublicRoster] attendance session query failed", {
      teamId,
      planId,
      sessionId,
      code: sessionErr?.code || "",
      message: sessionErr?.message || "",
    });
  }

  return mergeEduRosterAttendanceByStudentId(legacyAttendanceByStudentId, sessionAttendanceByStudentId);
}

async function fetchEduRosterStaffEnrollmentByStudentId(planRef, studentIds) {
  const uniqueIds = Array.from(new Set(
    (Array.isArray(studentIds) ? studentIds : []).map((value) => sanitizeStr(value, 100)).filter(Boolean)
  ));
  const staffEnrollmentByStudentId = {};
  for (let i = 0; i < uniqueIds.length; i += 10) {
    const chunk = uniqueIds.slice(i, i + 10);
    if (!chunk.length) continue;
    try {
      const snap = await planRef.collection("enrollments").where("studentId", "in", chunk).get();
      snap.docs.forEach((doc) => {
        const enrollment = { id: doc.id, _docId: doc.id, ...(doc.data() || {}) };
        const studentId = sanitizeStr(enrollment.studentId, 100);
        if (!studentId) return;
        const status = sanitizeStr(enrollment.status || "approved", 32).toLowerCase();
        if (status === "rejected" || status === "cancelled" || status === "canceled" || status === "removed") return;
        staffEnrollmentByStudentId[studentId] = {
          enrollmentId: sanitizeStr(enrollment._docId || enrollment.id, 100),
          paidAt: sanitizeStr(enrollment.paidAt, 40) || null,
          paymentStatus: sanitizeStr(enrollment.paidAt, 40) ? "paid" : "unpaid",
          coachNotes: sanitizeStr(enrollment.coachNotes, 2000),
        };
      });
    } catch (err) {
      console.warn("[listEduCoursePublicRoster] staff enrollment query failed", {
        code: err?.code || "",
        message: err?.message || "",
      });
    }
  }
  return staffEnrollmentByStudentId;
}

function buildEduRosterBaseSession(plan, session, sessionId) {
  return {
    id: sessionId,
    title: sanitizeStr(session.title || session.topic || session.focus || "", 120),
    date: sanitizeStr(session.date, 20),
    startTime: sanitizeStr(session.startTime, 20),
    endTime: sanitizeStr(session.endTime, 20),
    location: sanitizeStr(session.location || plan.location || "", 160),
    capacity: Number.isFinite(Number(session.capacity)) ? Number(session.capacity) : null,
    notes: sanitizeStr(session.notes, 500),
    status: sanitizeStr(session.status, 32) || "scheduled",
  };
}

function buildEduRosterRows({ studentIds, studentsById, attendanceByStudentId, includeStaffFields }) {
  return (Array.isArray(studentIds) ? studentIds : []).map((studentId) => {
    const student = studentsById.get(studentId) || {};
    const displayName = sanitizeStr(
      student.displayName || student.name || student.studentName || student.nickname || studentId,
      80
    ) || "學員";
    const row = {
      studentId,
      displayName,
      photoURL: sanitizeStr(
        student.lineProfile?.pictureUrl
          || student.lineProfile?.pictureURL
          || student.pictureUrl
          || student.photoURL
          || student.photoUrl
          || student.avatarUrl
          || student.avatar
          || "",
        1200
      ) || null,
      level: sanitizeStr(String(
        student.level ?? student.lv ?? student.gradeLevel ?? student.levelLabel ?? ""
      ), 20) || null,
      attendanceKind: attendanceByStudentId[studentId] || null,
    };
    if (includeStaffFields) {
      row.selfUid = sanitizeStr(student.selfUid, 128) || null;
      row.parentUid = sanitizeStr(student.parentUid, 128) || null;
    }
    return row;
  });
}

function buildEduRosterSnapshotPayload({ teamId, planId, sessionId, rosterPublic, session, students, staffEnrollmentByStudentId }) {
  const payload = {
    success: true,
    teamId,
    planId,
    sessionId,
    rosterPublic,
    session,
    students,
  };
  if (staffEnrollmentByStudentId && typeof staffEnrollmentByStudentId === "object") {
    payload.staffEnrollmentByStudentId = staffEnrollmentByStudentId;
  }
  return payload;
}

async function fetchEduRosterOwnedStudentsByCaller(teamRef, callerUid, studentIds, { requireUniqueMatch = false } = {}) {
  const uid = sanitizeStr(callerUid, 128);
  const rosterIds = new Set((Array.isArray(studentIds) ? studentIds : []).map((value) => sanitizeStr(value, 100)).filter(Boolean));
  const ownedByRosterId = new Map();
  if (!uid || !rosterIds.size) return ownedByRosterId;

  const addOwnedStudent = (doc) => {
    const student = mapEduRosterStudentDoc(doc);
    const aliases = [student.id, student._docId].map((value) => sanitizeStr(value, 100)).filter(Boolean);
    aliases.forEach((alias) => {
      if (!rosterIds.has(alias)) return;
      ownedByRosterId.set(alias, {
        selfUid: sanitizeStr(student.selfUid, 128) || null,
        parentUid: sanitizeStr(student.parentUid, 128) || null,
        docId: doc.id,
      });
    });
  };

  try {
    const [selfSnap, parentSnap] = await Promise.all([
      teamRef.collection("students").where("selfUid", "==", uid).get(),
      teamRef.collection("students").where("parentUid", "==", uid).get(),
    ]);
    selfSnap.docs.forEach(addOwnedStudent);
    parentSnap.docs.forEach(addOwnedStudent);
    // 歸屬判斷：名單代號只能對應到一份學員文件
    if (requireUniqueMatch) {
      const studentsRef = teamRef.collection("students");
      await Promise.all(Array.from(ownedByRosterId, async ([rosterId, owned]) => {
        const [directSnap, fieldSnap] = await Promise.all([
          rosterId.includes("/") ? null : studentsRef.doc(rosterId).get(),
          studentsRef.where("id", "==", rosterId).limit(2).get(),
        ]);
        const otherDirect = directSnap?.exists && directSnap.id !== owned.docId;
        if (otherDirect || fieldSnap.docs.some((doc) => doc.id !== owned.docId)) ownedByRosterId.delete(rosterId);
      }));
    }
  } catch (err) {
    ownedByRosterId.clear();
    console.warn("[listEduCoursePublicRoster] caller overlay lookup failed", {
      code: err?.code || "",
      message: err?.message || "",
    });
  }
  return ownedByRosterId;
}

async function applyEduRosterCallerOverlay({ teamRef, callerUid, payload, studentIds, requireUniqueMatch }) {
  const baseStudents = Array.isArray(payload?.students) ? payload.students : [];
  const ownedByRosterId = await fetchEduRosterOwnedStudentsByCaller(teamRef, callerUid, studentIds, { requireUniqueMatch });
  return baseStudents.map((row) => {
    const studentId = sanitizeStr(row?.studentId, 100);
    const owned = studentId ? ownedByRosterId.get(studentId) : null;
    if (!owned) {
      const clean = { ...row, canSelfLeave: false };
      if (!payload?.staffEnrollmentByStudentId) {
        delete clean.selfUid;
        delete clean.parentUid;
      }
      return clean;
    }
    return {
      ...row,
      canSelfLeave: true,
      selfUid: owned.selfUid,
      parentUid: owned.parentUid,
    };
  });
}

async function finalizeEduRosterResponse({ teamRef, callerUid, payload, studentIds, isStaff, canManageRoster, cacheMeta, cacheSource }) {
  const rows = await applyEduRosterCallerOverlay({
    teamRef,
    callerUid,
    payload,
    studentIds,
    requireUniqueMatch: !canManageRoster,
  });
  // 課程名單讀取授權：管理者看全部，其他人只看自己或子女的列
  const students = canManageRoster ? rows : rows.filter((row) => row.canSelfLeave);
  return {
    success: true,
    teamId: payload.teamId,
    planId: payload.planId,
    sessionId: payload.sessionId,
    rosterPublic: payload.rosterPublic,
    isStaff,
    canManageRoster,
    session: payload.session,
    staffEnrollmentByStudentId: canManageRoster ? payload.staffEnrollmentByStudentId || {} : null,
    students,
    cacheMeta: canManageRoster && cacheMeta ? { ...cacheMeta, source: cacheSource || "live" } : null,
  };
}

exports.listEduCoursePublicRoster = onCall(
  { region: "asia-east1", timeoutSeconds: 30, memory: "256MiB", minInstances: 0 },
  async (request) => {
    if (!request.auth?.uid) throw new HttpsError("unauthenticated", "Authentication required");
    const callerUid = sanitizeStr(request.auth.uid, 128);
    const { teamId, planId, sessionId } = normalizeEduCourseSessionRequestIds(request.data || {});
    const teamDoc = await getTeamDocByTeamId(teamId);
    if (!teamDoc) throw createEduCourseHttpsError("TEAM_NOT_FOUND");
    const teamRef = teamDoc.ref;
    const access = await getCallerAccessContext(request);
    const isStaff = isTeamStaffForData(teamDoc.data, callerUid)
      || access.isSuperAdmin
      || access.hasPermission("team.manage_all");

    const planRef = teamRef.collection("coursePlans").doc(planId);
    const sessionRef = planRef.collection("sessions").doc(sessionId);
    const [planSnap, sessionSnap] = await Promise.all([
      planRef.get(),
      sessionRef.get(),
    ]);
    if (!planSnap.exists) throw createEduCourseHttpsError("PLAN_NOT_FOUND");
    if (!sessionSnap.exists) throw new HttpsError("not-found", "SESSION_NOT_FOUND", { code: "SESSION_NOT_FOUND" });

    const plan = { id: planSnap.id, _docId: planSnap.id, ...(planSnap.data() || {}) };
    const canManageRoster = isStaff || isEduCourseRosterAgentForData(plan, callerUid);
    if (!canManageRoster && plan.active === false) throw createEduCourseHttpsError("PLAN_INACTIVE");
    if (!canManageRoster && plan.visibleOnTeamPage === false) throw createEduCourseHttpsError("PLAN_HIDDEN");

    const session = { id: sessionSnap.id, _docId: sessionSnap.id, ...(sessionSnap.data() || {}) };
    const forceRefresh = request.data?.forceRefresh === true && canManageRoster;
    const rosterPublic = plan.rosterPublic !== false;
    const baseSession = buildEduRosterBaseSession(plan, session, sessionId);

    const studentIds = Array.isArray(session.studentIds)
      ? session.studentIds.map((value) => sanitizeStr(value, 100)).filter(Boolean)
      : [];
    const nowMs = Date.now();
    const snapshotScope = canManageRoster ? EDU_ROSTER_STAFF_SCOPE : EDU_ROSTER_PUBLIC_SCOPE;
    const studentIdsDigest = buildEduRosterStudentIdsDigest(studentIds);
    const planRevision = getEduRosterSourceRevision(plan, planSnap.id);
    const sessionRevision = getEduRosterSourceRevision(session, sessionSnap.id);
    const [attendanceByStudentId, staffEnrollmentByStudentId] = await Promise.all([
      fetchEduRosterAttendanceByStudentId({ teamId, planId, sessionId, date: baseSession.date }),
      canManageRoster ? fetchEduRosterStaffEnrollmentByStudentId(planRef, studentIds) : Promise.resolve(null),
    ]);
    const attendanceRevision = eduRosterHash(attendanceByStudentId || {});
    const staffEnrollmentRevision = canManageRoster ? eduRosterHash(staffEnrollmentByStudentId || {}) : "";

    if (!forceRefresh) {
      const snapshot = await readEduRosterSnapshot({
        sessionRef,
        scope: snapshotScope,
        studentIdsDigest,
        planRevision,
        sessionRevision,
        attendanceRevision,
        staffEnrollmentRevision,
        nowMs,
      });
      if (snapshot?.payload) {
        return finalizeEduRosterResponse({
          teamRef,
          callerUid,
          payload: snapshot.payload,
          studentIds,
          isStaff,
          canManageRoster,
          cacheMeta: snapshot.meta,
          cacheSource: "snapshot",
        });
      }
    }
    const studentsById = await fetchEduRosterStudentsByIds(teamRef, studentIds);

    const publicPayload = buildEduRosterSnapshotPayload({
      teamId,
      planId,
      sessionId,
      rosterPublic,
      session: baseSession,
      students: buildEduRosterRows({
        studentIds,
        studentsById,
        attendanceByStudentId,
        includeStaffFields: false,
      }),
    });
    const publicMeta = buildEduRosterSnapshotMeta({
      scope: EDU_ROSTER_PUBLIC_SCOPE,
      payload: publicPayload,
      studentIdsDigest,
      planRevision,
      sessionRevision,
      attendanceRevision,
      staffEnrollmentRevision: "",
      nowMs,
    });
    await writeEduRosterSnapshot({
      sessionRef,
      scope: EDU_ROSTER_PUBLIC_SCOPE,
      payload: publicPayload,
      meta: publicMeta,
    });

    let responsePayload = publicPayload;
    let responseMeta = publicMeta;
    if (canManageRoster) {
      const staffPayload = buildEduRosterSnapshotPayload({
        teamId,
        planId,
        sessionId,
        rosterPublic,
        session: baseSession,
        students: buildEduRosterRows({
          studentIds,
          studentsById,
          attendanceByStudentId,
          includeStaffFields: true,
        }),
        staffEnrollmentByStudentId: staffEnrollmentByStudentId || {},
      });
      const staffMeta = buildEduRosterSnapshotMeta({
        scope: EDU_ROSTER_STAFF_SCOPE,
        payload: staffPayload,
        studentIdsDigest,
        planRevision,
        sessionRevision,
        attendanceRevision,
        staffEnrollmentRevision,
        nowMs,
      });
      await writeEduRosterSnapshot({
        sessionRef,
        scope: EDU_ROSTER_STAFF_SCOPE,
        payload: staffPayload,
        meta: staffMeta,
      });
      responsePayload = staffPayload;
      responseMeta = staffMeta;
    }

    return finalizeEduRosterResponse({
      teamRef,
      callerUid,
      payload: responsePayload,
      studentIds,
      isStaff,
      canManageRoster,
      cacheMeta: responseMeta,
      cacheSource: forceRefresh ? "refresh" : "live",
    });
  }
);

exports.saveEduCourseSelfLeave = onCall(
  { region: "asia-east1", timeoutSeconds: 30, memory: "256MiB", minInstances: 0 },
  async (request) => {
    if (!request.auth?.uid) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }
    const callerUid = sanitizeStr(request.auth.uid, 128);
    const { teamId, planId, sessionId } = normalizeEduCourseSessionRequestIds(request.data || {});
    const targetStudentId = sanitizeStr(request.data?.studentId, 100);
    if (!targetStudentId) throw new HttpsError("invalid-argument", "studentId is required");

    const teamDoc = await getTeamDocByTeamId(teamId);
    if (!teamDoc) throw createEduCourseHttpsError("TEAM_NOT_FOUND");
    const teamRef = teamDoc.ref;
    const planRef = teamRef.collection("coursePlans").doc(planId);
    const sessionRef = planRef.collection("sessions").doc(sessionId);
    const [planSnap, sessionSnap, studentsSnap] = await Promise.all([
      planRef.get(),
      sessionRef.get(),
      teamRef.collection("students").get(),
    ]);
    if (!planSnap.exists) throw createEduCourseHttpsError("PLAN_NOT_FOUND");
    if (!sessionSnap.exists) throw new HttpsError("not-found", "SESSION_NOT_FOUND", { code: "SESSION_NOT_FOUND" });

    const plan = { id: planSnap.id, _docId: planSnap.id, ...(planSnap.data() || {}) };
    if (plan.active === false) throw createEduCourseHttpsError("PLAN_INACTIVE");
    if (plan.visibleOnTeamPage === false) throw createEduCourseHttpsError("PLAN_HIDDEN");

    const session = { id: sessionSnap.id, _docId: sessionSnap.id, ...(sessionSnap.data() || {}) };
    if (sanitizeStr(session.status, 32).toLowerCase() === "rescheduled") {
      throw new HttpsError("failed-precondition", "SELF_ATTENDANCE_SESSION_CLOSED", { code: "SELF_ATTENDANCE_SESSION_CLOSED", status: "rescheduled" });
    }
    const rosterIds = Array.isArray(session.studentIds)
      ? session.studentIds.map((value) => sanitizeStr(value, 100)).filter(Boolean)
      : [];
    if (!rosterIds.includes(targetStudentId)) {
      throw new HttpsError("permission-denied", "STUDENT_NOT_IN_ROSTER", { code: "STUDENT_NOT_IN_ROSTER" });
    }

    const students = studentsSnap.docs.map((doc) => {
      const data = doc.data() || {};
      return { ...data, id: sanitizeStr(data.id || doc.id, 100), _docId: doc.id };
    });
    const student = resolveUniqueEduStudent(students, targetStudentId);
    if (!student || !isStudentOwnedByUid(student, callerUid)) {
      throw new HttpsError("permission-denied", "STUDENT_FORBIDDEN", { code: "STUDENT_FORBIDDEN" });
    }

    const date = sanitizeStr(request.data?.date || session.date, 20);
    if (!date) throw new HttpsError("invalid-argument", "date is required");
    const leave = request.data?.leave !== false;
    const existingSnap = await db.collection("eduAttendance")
      .where("teamId", "==", teamId)
      .where("coursePlanId", "==", planId)
      .where("date", "==", date)
      .where("sessionId", "==", sessionId)
      .get();
    const batch = db.batch();
    const now = FieldValue.serverTimestamp();
    let writeCount = 0;
    let hasActiveLeave = false;

    existingSnap.forEach((docSnap) => {
      const record = docSnap.data() || {};
      if (sanitizeStr(record.studentId, 100) !== targetStudentId) return;
      if (sanitizeStr(record.kind, 20) !== "leave") return;
      if (sanitizeStr(record.status, 32) === "removed") return;
      hasActiveLeave = true;
      if (!leave) {
        batch.update(docSnap.ref, { status: "removed", updatedAt: now });
        writeCount += 1;
      }
    });

    if (leave && !hasActiveLeave) {
      const docRef = db.collection("eduAttendance").doc();
      batch.set(docRef, {
        id: docRef.id,
        teamId,
        groupId: "",
        coursePlanId: planId,
        sessionId,
        studentId: targetStudentId,
        studentName: sanitizeStr(request.data?.studentName || student.displayName || student.name, 80),
        parentUid: sanitizeStr(student.parentUid, 128) || null,
        selfUid: sanitizeStr(student.selfUid, 128) || null,
        kind: "leave",
        date,
        time: new Date().toISOString().slice(11, 16),
        sessionNumber: Number.isFinite(Number(session.sessionNumber)) ? Number(session.sessionNumber) : null,
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
      writeCount += 1;
    }

    if (writeCount > 0) {
      const linkedPreflight = await validateCourseLessonLinkedEventReady({ teamDoc, teamId, planId, sessionId, planSnap });
      if (linkedPreflight?.success === false) {
        throw new HttpsError("failed-precondition", "COURSE_EVENT_ATTENDANCE_SYNC_FAILED", linkedPreflight);
      }
      await batch.commit();
      const linkedSync = await syncCourseAttendanceToLinkedEvent({
        teamId,
        planId,
        sessionId,
        studentId: targetStudentId,
        kind: leave ? "leave" : "registered",
        source: "saveEduCourseSelfLeave",
      });
      if (linkedSync?.success === false) {
        throw new HttpsError("failed-precondition", "COURSE_EVENT_ATTENDANCE_SYNC_FAILED", linkedSync);
      }
    }
    return {
      success: true,
      changed: writeCount,
      leave,
      teamId,
      planId,
      sessionId,
      studentId: targetStudentId,
    };
  }
);

exports.saveEduCourseSelfAttendance = onCall(
  { region: "asia-east1", timeoutSeconds: 30, memory: "256MiB", minInstances: 0 },
  async (request) => {
    if (!request.auth?.uid) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }
    const callerUid = sanitizeStr(request.auth.uid, 128);
    const { teamId, planId, sessionId } = normalizeEduCourseSessionRequestIds(request.data || {});
    const targetStudentId = sanitizeStr(request.data?.studentId, 100);
    const targetKind = sanitizeStr(request.data?.kind, 20) === "registered" ? "registered" : "leave";
    if (!targetStudentId) throw new HttpsError("invalid-argument", "studentId is required");

    const teamDoc = await getTeamDocByTeamId(teamId);
    if (!teamDoc) throw createEduCourseHttpsError("TEAM_NOT_FOUND");
    const teamRef = teamDoc.ref;
    const planRef = teamRef.collection("coursePlans").doc(planId);
    const sessionRef = planRef.collection("sessions").doc(sessionId);
    const [planSnap, sessionSnap, studentsSnap] = await Promise.all([
      planRef.get(),
      sessionRef.get(),
      teamRef.collection("students").get(),
    ]);
    if (!planSnap.exists) throw createEduCourseHttpsError("PLAN_NOT_FOUND");
    if (!sessionSnap.exists) throw new HttpsError("not-found", "SESSION_NOT_FOUND", { code: "SESSION_NOT_FOUND" });

    const plan = { id: planSnap.id, _docId: planSnap.id, ...(planSnap.data() || {}) };
    if (plan.active === false) throw createEduCourseHttpsError("PLAN_INACTIVE");
    if (plan.visibleOnTeamPage === false) throw createEduCourseHttpsError("PLAN_HIDDEN");
    if (sanitizeStr(plan.planType, 32) !== "weekly") {
      throw new HttpsError("failed-precondition", "ONLY_WEEKLY_COURSE_SELF_ATTENDANCE", { code: "ONLY_WEEKLY_COURSE_SELF_ATTENDANCE" });
    }

    const session = { id: sessionSnap.id, _docId: sessionSnap.id, ...(sessionSnap.data() || {}) };
    const sessionStatus = sanitizeStr(session.status, 32).toLowerCase();
    const inactiveSelfAttendanceStatuses = new Set(["cancelled", "canceled", "done", "removed", "completed", "ended", "closed", "rescheduled"]);
    if (inactiveSelfAttendanceStatuses.has(sessionStatus)) {
      throw new HttpsError("failed-precondition", "SELF_ATTENDANCE_SESSION_CLOSED", { code: "SELF_ATTENDANCE_SESSION_CLOSED", status: sessionStatus });
    }
    const rosterIds = Array.isArray(session.studentIds)
      ? session.studentIds.map((value) => sanitizeStr(value, 100)).filter(Boolean)
      : [];
    if (!rosterIds.includes(targetStudentId)) {
      throw new HttpsError("permission-denied", "STUDENT_NOT_IN_ROSTER", { code: "STUDENT_NOT_IN_ROSTER" });
    }

    const students = studentsSnap.docs.map((doc) => {
      const data = doc.data() || {};
      return { ...data, id: sanitizeStr(data.id || doc.id, 100), _docId: doc.id };
    });
    const student = resolveUniqueEduStudent(students, targetStudentId);
    if (!student || !isStudentOwnedByUid(student, callerUid)) {
      throw new HttpsError("permission-denied", "STUDENT_FORBIDDEN", { code: "STUDENT_FORBIDDEN" });
    }

    const date = sanitizeStr(request.data?.date || session.date, 20);
    if (!date) throw new HttpsError("invalid-argument", "date is required");
    const [dateAttendanceSnap, sessionAttendanceSnap] = await Promise.all([
      db.collection("eduAttendance")
        .where("teamId", "==", teamId)
        .where("coursePlanId", "==", planId)
        .where("date", "==", date)
        .get(),
      db.collection("eduAttendance")
        .where("teamId", "==", teamId)
        .where("coursePlanId", "==", planId)
        .where("sessionId", "==", sessionId)
        .get(),
    ]);
    const existingDocsById = new Map();
    dateAttendanceSnap.forEach((docSnap) => existingDocsById.set(docSnap.id, docSnap));
    sessionAttendanceSnap.forEach((docSnap) => existingDocsById.set(docSnap.id, docSnap));
    const batch = db.batch();
    const now = FieldValue.serverTimestamp();
    let writeCount = 0;
    let hasActiveTargetKind = false;
    let hasActiveSignin = false;

    existingDocsById.forEach((docSnap) => {
      const record = docSnap.data() || {};
      if (sanitizeStr(record.studentId, 100) !== targetStudentId) return;
      const recordSessionId = sanitizeStr(record.sessionId, 100);
      if (recordSessionId && recordSessionId !== sessionId) return;
      const recordDate = sanitizeStr(record.date, 20);
      if (recordDate && recordDate !== date) return;
      const status = sanitizeStr(record.status, 32).toLowerCase();
      if (status === "removed" || status === "cancelled" || status === "canceled") return;
      const recordKind = getEduAttendanceRecordKind(record);
      if (recordKind === "signin") {
        hasActiveSignin = true;
        return;
      }
      if (recordKind !== "leave" && recordKind !== "registered") return;
      if (recordKind === targetKind) {
        hasActiveTargetKind = true;
        return;
      }
      batch.update(docSnap.ref, { status: "removed", updatedAt: now });
      writeCount += 1;
    });

    if (hasActiveSignin) {
      return {
        success: true,
        changed: 0,
        kind: "signin",
        signedIn: true,
        teamId,
        planId,
        sessionId,
        studentId: targetStudentId,
      };
    }

    if (!hasActiveTargetKind) {
      const docRef = db.collection("eduAttendance").doc();
      batch.set(docRef, {
        id: docRef.id,
        teamId,
        groupId: "",
        coursePlanId: planId,
        sessionId,
        studentId: targetStudentId,
        studentName: sanitizeStr(request.data?.studentName || student.displayName || student.name, 80),
        parentUid: sanitizeStr(student.parentUid, 128) || null,
        selfUid: sanitizeStr(student.selfUid, 128) || null,
        kind: targetKind,
        date,
        time: new Date().toISOString().slice(11, 16),
        sessionNumber: Number.isFinite(Number(session.sessionNumber)) ? Number(session.sessionNumber) : null,
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
      writeCount += 1;
    }

    if (writeCount > 0) {
      const linkedPreflight = await validateCourseLessonLinkedEventReady({ teamDoc, teamId, planId, sessionId, planSnap });
      if (linkedPreflight?.success === false) {
        throw new HttpsError("failed-precondition", "COURSE_EVENT_ATTENDANCE_SYNC_FAILED", linkedPreflight);
      }
      await batch.commit();
      const linkedSync = await syncCourseAttendanceToLinkedEvent({
        teamId,
        planId,
        sessionId,
        studentId: targetStudentId,
        kind: targetKind,
        source: "saveEduCourseSelfAttendance",
      });
      if (linkedSync?.success === false) {
        throw new HttpsError("failed-precondition", "COURSE_EVENT_ATTENDANCE_SYNC_FAILED", linkedSync);
      }
    }
    return {
      success: true,
      changed: writeCount,
      kind: targetKind,
      teamId,
      planId,
      sessionId,
      studentId: targetStudentId,
    };
  }
);

exports.updateEduCourseSession = onCall(
  { region: "asia-east1", timeoutSeconds: 30, memory: "256MiB", minInstances: 0 },
  async (request) => {
    if (!request.auth?.uid) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }
    const callerUid = request.auth.uid;
    const { teamId, planId, sessionId } = normalizeEduCourseSessionRequestIds(request.data || {});
    const updates = sanitizeEduCourseSessionUpdates(request.data?.updates || request.data?.payload || {});
    if (!Object.keys(updates).length) {
      throw new HttpsError("invalid-argument", "updates is required", { code: "UPDATES_REQUIRED" });
    }

    const access = await getCallerAccessContext(request);
    const teamDoc = await getTeamDocByTeamId(teamId);
    if (!teamDoc) throw createEduCourseHttpsError("TEAM_NOT_FOUND");
    if (!hasEduCourseStaffAccess(teamDoc.data, callerUid, access)) {
      throw createEduCourseHttpsError("PERMISSION_DENIED");
    }

    const teamRef = teamDoc.ref;
    const planRef = teamRef.collection("coursePlans").doc(planId);
    const sessionRef = planRef.collection("sessions").doc(sessionId);
    const linkRef = planRef.collection("sessionEventLinks").doc(sessionId);
    const [planSnap, sessionSnap, linkSnap] = await Promise.all([planRef.get(), sessionRef.get(), linkRef.get()]);
    if (!planSnap.exists) throw createEduCourseHttpsError("PLAN_NOT_FOUND");
    if (!sessionSnap.exists) throw new HttpsError("not-found", "SESSION_NOT_FOUND", { code: "SESSION_NOT_FOUND" });
    if (sanitizeStr(updates.status, 32).toLowerCase() === "rescheduled") {
      const currentStatus = sanitizeStr((sessionSnap.data() || {}).status, 32).toLowerCase();
      // 停課與已轉化成活動的課堂都可以調課：前者是補課的主要用途，
      // 後者會由 syncCourseLessonEventDetailsFromSessionInternal 把對應活動一併取消。
      // 只擋已完成與已移除。
      if (["done", "removed"].includes(currentStatus)) {
        throw new HttpsError("failed-precondition", "SESSION_NOT_RESCHEDULABLE", {
          code: "SESSION_NOT_RESCHEDULABLE",
          linkedEvent: linkSnap.exists,
          status: currentStatus,
        });
      }
    }
    if (linkSnap.exists) {
      const linkedPreflight = await validateCourseLessonLinkedEventReady({ teamDoc, teamId, planId, sessionId, planSnap, linkSnap });
      if (linkedPreflight?.success === false) {
        throw new HttpsError("failed-precondition", "COURSE_EVENT_DETAILS_SYNC_FAILED", linkedPreflight);
      }
    }

    await sessionRef.update({
      ...updates,
      updatedAt: FieldValue.serverTimestamp(),
    });

    let eventDetailsSync = null;
    let rosterSync = null;
    if (linkSnap.exists) {
      eventDetailsSync = await syncCourseLessonEventDetailsFromSessionInternal({
        teamId,
        planId,
        sessionId,
        source: "updateEduCourseSession",
      });
      if (eventDetailsSync?.success === false) {
        throw new HttpsError("failed-precondition", "COURSE_EVENT_DETAILS_SYNC_FAILED", eventDetailsSync);
      }
      if (Object.prototype.hasOwnProperty.call(updates, "studentIds")) {
        rosterSync = await syncCourseLessonRosterToEventInternal({
          teamId,
          planId,
          sessionId,
          source: "updateEduCourseSession",
        });
        if (rosterSync?.success === false || rosterSync?.orphanCleanup?.success === false) {
          throw new HttpsError("failed-precondition", "COURSE_EVENT_ROSTER_SYNC_FAILED", rosterSync);
        }
      }
    }

    const updatedSnap = await sessionRef.get();
    return {
      success: true,
      id: sessionId,
      _docId: sessionId,
      ...(updatedSnap.exists ? updatedSnap.data() : updates),
      eventDetailsSync,
      rosterSync,
    };
  }
);
exports.saveEduSessionAttendanceChanges = onCall(
  { region: "asia-east1", timeoutSeconds: 30, memory: "256MiB", minInstances: 0 },
  async (request) => {
    if (!request.auth?.uid) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }
    const callerUid = sanitizeStr(request.auth.uid, 128);
    const { teamId, planId, sessionId } = normalizeEduCourseSessionRequestIds(request.data || {});
    const rawChanges = Array.isArray(request.data?.changes) ? request.data.changes : [];
    const normalized = rawChanges.slice(0, 200)
      .map((change) => ({
        studentId: sanitizeStr(change?.studentId, 100),
        studentName: sanitizeStr(change?.studentName || change?.displayName, 80),
        kind: sanitizeStr(change?.kind, 20) === "leave" ? "leave" : (sanitizeStr(change?.kind, 20) === "signin" ? "signin" : null),
        parentUid: sanitizeStr(change?.parentUid, 128) || null,
        selfUid: sanitizeStr(change?.selfUid, 128) || null,
      }))
      .filter((change) => change.studentId);
    if (!normalized.length) return { success: true, changed: 0, writeCount: 0, syncedCount: 0 };

    const access = await getCallerAccessContext(request);
    const teamDoc = await getTeamDocByTeamId(teamId);
    if (!teamDoc) throw createEduCourseHttpsError("TEAM_NOT_FOUND");
    if (!hasEduCourseStaffAccess(teamDoc.data, callerUid, access)) {
      throw createEduCourseHttpsError("PERMISSION_DENIED");
    }
    const teamRef = teamDoc.ref;
    const planRef = teamRef.collection("coursePlans").doc(planId);
    const sessionRef = planRef.collection("sessions").doc(sessionId);
    const [planSnap, sessionSnap] = await Promise.all([planRef.get(), sessionRef.get()]);
    if (!planSnap.exists) throw createEduCourseHttpsError("PLAN_NOT_FOUND");
    if (!sessionSnap.exists) throw new HttpsError("not-found", "SESSION_NOT_FOUND", { code: "SESSION_NOT_FOUND" });

    const session = { id: sessionSnap.id, _docId: sessionSnap.id, ...(sessionSnap.data() || {}) };
    if (sanitizeStr(session.status, 32).toLowerCase() === "rescheduled") {
      throw new HttpsError("failed-precondition", "SESSION_RESCHEDULED", { code: "SESSION_RESCHEDULED" });
    }
    const rosterIds = Array.isArray(session.studentIds)
      ? session.studentIds.map((value) => sanitizeStr(value, 100)).filter(Boolean)
      : [];
    for (const change of normalized) {
      if (!rosterIds.includes(change.studentId)) {
        throw new HttpsError("permission-denied", "STUDENT_NOT_IN_ROSTER", { code: "STUDENT_NOT_IN_ROSTER", studentId: change.studentId });
      }
    }

    const date = sanitizeStr(request.data?.date || session.date, 20);
    if (!date) throw new HttpsError("invalid-argument", "date is required");
    const byStudentId = new Map(normalized.map((change) => [change.studentId, change]));
    const existingSnap = await db.collection("eduAttendance")
      .where("teamId", "==", teamId)
      .where("coursePlanId", "==", planId)
      .where("date", "==", date)
      .get();
    const batch = db.batch();
    const now = FieldValue.serverTimestamp();
    let writeCount = 0;

    existingSnap.forEach((docSnap) => {
      const record = docSnap.data() || {};
      const recordSessionId = sanitizeStr(record.sessionId, 100);
      if (recordSessionId && recordSessionId !== sessionId) return;
      const studentId = sanitizeStr(record.studentId, 100);
      if (!byStudentId.has(studentId)) return;
      const status = sanitizeStr(record.status, 32).toLowerCase();
      if (status === "removed" || status === "cancelled" || status === "canceled") return;
      batch.update(docSnap.ref, { status: "removed", updatedAt: now });
      writeCount += 1;
    });

    normalized.forEach((change) => {
      if (!change.kind) return;
      const docRef = db.collection("eduAttendance").doc();
      batch.set(docRef, {
        id: docRef.id,
        teamId,
        groupId: "",
        coursePlanId: planId,
        sessionId,
        studentId: change.studentId,
        studentName: change.studentName,
        parentUid: change.parentUid,
        selfUid: change.selfUid,
        kind: change.kind,
        date,
        time: new Date().toISOString().slice(11, 16),
        sessionNumber: Number.isFinite(Number(session.sessionNumber)) ? Number(session.sessionNumber) : null,
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
      writeCount += 1;
    });

    if (writeCount === 0) return { success: true, changed: 0, writeCount: 0, syncedCount: 0 };
    const linkedPreflight = await validateCourseLessonLinkedEventReady({ teamDoc, teamId, planId, sessionId, planSnap });
    if (linkedPreflight?.success === false) {
      throw new HttpsError("failed-precondition", "COURSE_EVENT_ATTENDANCE_SYNC_FAILED", linkedPreflight);
    }
    await batch.commit();

    const synced = [];
    const skipped = [];
    for (const change of normalized) {
      const syncKind = change.kind ? normalizeCourseLinkAttendanceKind(change.kind) : "leave";
      const result = await syncCourseAttendanceToLinkedEvent({
        teamId,
        planId,
        sessionId,
        studentId: change.studentId,
        kind: syncKind,
        source: "saveEduSessionAttendanceChanges",
      });
      if (result?.success === false) {
        throw new HttpsError("failed-precondition", "COURSE_EVENT_ATTENDANCE_SYNC_FAILED", result);
      }
      if (result?.synced) synced.push(result);
      else skipped.push({ studentId: change.studentId, kind: syncKind, reason: result?.reason || "not_changed" });
    }
    return {
      success: true,
      changed: normalized.length,
      writeCount,
      syncedCount: synced.length,
      skipped,
      synced,
    };
  }
);
exports.createEventFromCourseLesson = onCall(
  { region: "asia-east1", timeoutSeconds: 30, memory: "256MiB", minInstances: 0 },
  async (request) => {
    if (!request.auth?.uid) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }
    const callerUid = request.auth.uid;
    const { teamId, planId, sessionId } = normalizeEduCourseSessionRequestIds(request.data || {});
    const access = await getCallerAccessContext(request);
    const callerUserDoc = await findUserDocByUidOrLineUserId(callerUid);
    const callerUserData = callerUserDoc?.data || {};
    const callerName = resolveCourseConvertedEventCreatorName(callerUserData, request.auth.token || {}, callerUid, request.data || {});
    const creatorSnapshot = buildCourseConvertedEventCreatorSnapshot(callerUserData, callerUid, callerName);
    const eventId = generateCourseConvertedEventId();
    const eventRef = db.collection("events").doc(eventId);

    const result = await db.runTransaction(async (tx) => {
      const teamDoc = await getTeamDocByTeamIdInTransaction(tx, teamId);
      if (!teamDoc) throw createEduCourseHttpsError("TEAM_NOT_FOUND");
      if (!hasEduCourseStaffAccess(teamDoc.data, callerUid, access)) {
        throw createEduCourseHttpsError("PERMISSION_DENIED");
      }

      const planRef = teamDoc.ref.collection("coursePlans").doc(planId);
      const sessionRef = planRef.collection("sessions").doc(sessionId);
      const linkRef = planRef.collection("sessionEventLinks").doc(sessionId);
      const [planSnap, sessionSnap, linkSnap] = await Promise.all([
        tx.get(planRef),
        tx.get(sessionRef),
        tx.get(linkRef),
      ]);

      if (!planSnap.exists) throw createEduCourseHttpsError("PLAN_NOT_FOUND");
      if (!sessionSnap.exists) throw new HttpsError("not-found", "SESSION_NOT_FOUND", { code: "SESSION_NOT_FOUND" });

      const plan = { id: planSnap.id, _docId: planSnap.id, ...(planSnap.data() || {}) };
      const session = { id: sessionSnap.id, _docId: sessionSnap.id, ...(sessionSnap.data() || {}) };
      if (sanitizeStr(plan.planType, 32) !== "weekly") {
        throw new HttpsError("failed-precondition", "ONLY_WEEKLY_COURSE_CAN_CONVERT", { code: "ONLY_WEEKLY_COURSE_CAN_CONVERT" });
      }
      if (plan.active === false) throw createEduCourseHttpsError("PLAN_INACTIVE");
      if (plan.visibleOnTeamPage === false) throw createEduCourseHttpsError("PLAN_HIDDEN");
      const sessionStatus = sanitizeStr(session.status, 32).toLowerCase();
      if (["cancelled", "canceled", "removed", "rescheduled"].includes(sessionStatus)) {
        throw new HttpsError("failed-precondition", "SESSION_NOT_CONVERTIBLE", { code: "SESSION_NOT_CONVERTIBLE" });
      }

      const buildNewCourseLessonConversion = (nextEventId, nextCourseLinkId) => {
        const date = firstSanitizedString([session.date, request.data?.date], 20);
        const startTime = firstSanitizedString([session.startTime, plan.startTime, plan.timeStart], 20);
        const endTime = firstSanitizedString([session.endTime, plan.endTime, plan.timeEnd], 20);
        const eventDate = normalizeCourseLessonEventDateText(date, startTime, endTime);
        const startDate = parseEventStartDateInTaipei(eventDate);
        const endDate = parseEventEndDateInTaipei(eventDate);
        if (!eventDate || !startDate) {
          throw new HttpsError("failed-precondition", "COURSE_LESSON_TIME_REQUIRED", { code: "COURSE_LESSON_TIME_REQUIRED" });
        }

        const max = courseConvertedEventCapacity(plan, session);
        const eventData = buildCourseLessonConvertedEventData({
          eventId: nextEventId,
          plan,
          session,
          requestData: request.data || {},
          callerUid,
          callerName,
          creatorSnapshot,
          courseLinkId: nextCourseLinkId,
          eventDate,
          startDate,
          endDate,
          max,
        });
        const mapping = buildCourseLessonLinkMapping({ eventId: nextEventId, courseLinkId: nextCourseLinkId, teamId, planId, sessionId, callerUid });
        return { eventData, mapping };
      };

      if (linkSnap.exists) {
        const existing = linkSnap.data() || {};
        const existingEventId = sanitizeStr(existing.eventId, 100);
        const existingEventDoc = existingEventId ? await getEventDocByPublicIdInTransaction(tx, existingEventId) : null;
        const existingEvent = existingEventDoc?.data?.() || {};
        const existingCourseLinkId = firstSanitizedString([existing.courseLinkId, existingEvent.courseLinkId], 128);
        if (existingEventDoc) {
          tx.update(existingEventDoc.ref, buildCourseConvertedEventRepairPatch({
            plan,
            session,
            requestData: request.data || {},
            callerUid,
            callerName,
            creatorSnapshot,
            courseLinkId: existingCourseLinkId,
            existingEvent,
          }));
          if (existingEventId || existingCourseLinkId) {
            tx.update(sessionRef, buildCourseLessonSessionEventLinkPatch({
              eventId: existingEventId,
              courseLinkId: existingCourseLinkId,
              teamId,
              planId,
              sessionId,
            }));
          }
          return {
            success: true,
            alreadyExists: true,
            eventId: existingEventId,
            courseLinkId: existingCourseLinkId,
            repaired: !!existingEventDoc,
            privateEvent: true,
          };
        }

        const rebuiltCourseLinkId = crypto.randomBytes(16).toString("hex");
        const rebuilt = buildNewCourseLessonConversion(eventId, rebuiltCourseLinkId);
        const rebuiltMapping = {
          ...rebuilt.mapping,
          previousEventId: existingEventId || null,
          previousCourseLinkId: existingCourseLinkId || null,
          rebuiltAt: FieldValue.serverTimestamp(),
          rebuiltByUid: callerUid,
        };
        tx.create(eventRef, rebuilt.eventData);
        tx.create(eventRef.collection("management").doc(COURSE_LINK_MANAGEMENT_DOC_ID), rebuiltMapping);
        tx.set(linkRef, rebuiltMapping);
        tx.update(sessionRef, buildCourseLessonSessionEventLinkPatch({ eventId, courseLinkId: rebuiltCourseLinkId, teamId, planId, sessionId }));
        return {
          success: true,
          alreadyExists: false,
          rebuilt: true,
          previousEventId: existingEventId || null,
          previousCourseLinkId: existingCourseLinkId || null,
          eventId,
          courseLinkId: rebuiltCourseLinkId,
          privateEvent: true,
        };
      }

      const courseLinkId = crypto.randomBytes(16).toString("hex");
      const { eventData, mapping } = buildNewCourseLessonConversion(eventId, courseLinkId);
      tx.create(eventRef, eventData);
      tx.create(eventRef.collection("management").doc(COURSE_LINK_MANAGEMENT_DOC_ID), mapping);
      tx.create(linkRef, mapping);
      tx.update(sessionRef, buildCourseLessonSessionEventLinkPatch({ eventId, courseLinkId, teamId, planId, sessionId }));

      return {
        success: true,
        alreadyExists: false,
        eventId,
        courseLinkId,
        privateEvent: true,
      };
    });

    let rosterSync;
    try {
      rosterSync = await syncCourseLessonRosterToEventInternal({
        teamId,
        planId,
        sessionId,
        source: "createEventFromCourseLesson",
      });
    } catch (err) {
      if (err instanceof HttpsError) throw err;
      console.error("[createEventFromCourseLesson rosterSync]", err);
      throw new HttpsError("failed-precondition", "COURSE_EVENT_ROSTER_SYNC_FAILED", {
        code: "COURSE_EVENT_ROSTER_SYNC_FAILED",
        message: err?.message || "Course event roster sync failed",
      });
    }
    if (rosterSync?.success === false || rosterSync?.orphanCleanup?.success === false) {
      throw new HttpsError("failed-precondition", "COURSE_EVENT_ROSTER_SYNC_FAILED", rosterSync);
    }
    return { ...result, rosterSync };
  }
);

exports.syncCourseLessonRosterToEvent = onCall(
  { region: "asia-east1", timeoutSeconds: 30, memory: "256MiB", minInstances: 0 },
  async (request) => {
    if (!request.auth?.uid) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }
    const callerUid = request.auth.uid;
    const { teamId, planId, sessionId } = normalizeEduCourseSessionRequestIds(request.data || {});
    const access = await getCallerAccessContext(request);
    const teamDoc = await getTeamDocByTeamId(teamId);
    if (!teamDoc) throw createEduCourseHttpsError("TEAM_NOT_FOUND");
    if (!hasEduCourseStaffAccess(teamDoc.data, callerUid, access)) {
      throw createEduCourseHttpsError("PERMISSION_DENIED");
    }
    return syncCourseLessonRosterToEventInternal({
      teamId,
      planId,
      sessionId,
      source: "syncCourseLessonRosterToEvent",
    });
  }
);

exports.registerForEduCoursePlan = onCall(
  { region: "asia-east1", timeoutSeconds: 30, memory: "256MiB", minInstances: 0 },
  async (request) => {
    if (!request.auth?.uid) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }
    const callerUid = request.auth.uid;
    const { teamId, planId } = normalizeEduCourseRequestIds(request.data || {});
    const requestedStudentIds = Array.isArray(request.data?.studentIds)
      ? request.data.studentIds
      : [request.data?.studentId];
    const access = await getCallerAccessContext(request);

    return db.runTransaction(async (tx) => {
      const teamDoc = await getTeamDocByTeamIdInTransaction(tx, teamId);
      if (!teamDoc) throw createEduCourseHttpsError("TEAM_NOT_FOUND");
      const teamRef = teamDoc.ref;
      const isStaff = isTeamStaffForData(teamDoc.data, callerUid)
        || access.isSuperAdmin
        || access.hasPermission("team.manage_all");
      const planRef = teamRef.collection("coursePlans").doc(planId);
      const planSnap = await tx.get(planRef);
      if (!planSnap.exists) throw createEduCourseHttpsError("PLAN_NOT_FOUND");
      const plan = { id: planSnap.id, _docId: planSnap.id, ...(planSnap.data() || {}) };
      const [enrollments, students, migrationCompleted] = await Promise.all([
        loadCourseEnrollmentsForDecision(tx, planRef),
        loadCourseStudentsForDecision(tx, teamRef),
        loadEduAutoMigrationCompletedInTransaction(tx),
      ]);
      const studentsById = new Map(students.map((student) => [String(student.id || student._docId || ""), student]));
      // 歸屬判斷：非幹部要求的代號對到多份時，清掉該筆的歸屬欄位（其餘欄位保留，名額計算不變）
      if (!isStaff) {
        normalizeRequestedStudentIds(requestedStudentIds).forEach((id) => {
          if (studentsById.has(id) && !resolveUniqueEduStudent(students, id)) {
            studentsById.set(id, { ...studentsById.get(id), selfUid: null, parentUid: null });
          }
        });
      }
      const decision = decideCoursePlanRegistration({
        plan,
        enrollments,
        studentsById,
        requestedStudentIds,
        callerUid,
        isStaff,
        bypassCapacity: isStaff && request.data?.bypassCapacity === true,
        migrationCompleted,
        now: new Date(),
      });
      if (!decision.ok) throw createEduCourseHttpsError(decision.code, decision.code, decision);

      const nowTimestamp = Timestamp.now();
      const nowIso = nowTimestamp.toDate().toISOString();
      const created = [];
      decision.acceptedStudentIds.forEach((studentId) => {
        const student = studentsById.get(studentId);
        const enrollRef = planRef.collection("enrollments").doc(courseEnrollmentDocId(studentId));
        const payload = buildCourseEnrollmentPayload({
          id: enrollRef.id,
          student,
          callerUid,
          nowIso,
        });
        tx.create(enrollRef, {
          ...payload,
          appliedAt: nowTimestamp,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
        created.push({ ...payload, _docId: enrollRef.id, appliedAt: nowIso });
      });
      tx.update(planRef, {
        occupancyTouchedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });

      return {
        success: true,
        teamId,
        planId,
        enrollments: created,
        rejectedStudentIds: decision.rejectedStudentIds,
        approvedCount: decision.approvedCount,
        maxCapacity: decision.maxCapacity,
      };
    });
  }
);

exports.cancelCourseEnrollment = onCall(
  { region: "asia-east1", timeoutSeconds: 30, memory: "256MiB", minInstances: 0 },
  async (request) => {
    if (!request.auth?.uid) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }
    const callerUid = request.auth.uid;
    const { teamId, planId } = normalizeEduCourseRequestIds(request.data || {});
    const requestedStudentIds = Array.from(new Set(
      (Array.isArray(request.data?.studentIds) ? request.data.studentIds : [request.data?.studentId])
        .map((value) => sanitizeStr(value, 100))
        .filter(Boolean)
    )).slice(0, 10);
    if (!requestedStudentIds.length) throw new HttpsError("invalid-argument", "studentIds is required");

    return db.runTransaction(async (tx) => {
      const teamDoc = await getTeamDocByTeamIdInTransaction(tx, teamId);
      if (!teamDoc) throw createEduCourseHttpsError("TEAM_NOT_FOUND");
      const teamRef = teamDoc.ref;
      const planRef = teamRef.collection("coursePlans").doc(planId);
      const planSnap = await tx.get(planRef);
      if (!planSnap.exists) throw createEduCourseHttpsError("PLAN_NOT_FOUND");
      const [enrollments, students] = await Promise.all([
        loadCourseEnrollmentsForDecision(tx, planRef),
        loadCourseStudentsForDecision(tx, teamRef),
      ]);
      const studentsById = new Map();
      students.forEach((student) => {
        const id = sanitizeStr(student.id, 100);
        const docId = sanitizeStr(student._docId, 100);
        if (id) studentsById.set(id, student);
        if (docId) studentsById.set(docId, student);
      });
      const cancelledStudentIds = [];
      const skippedStudentIds = [];
      const nowTimestamp = Timestamp.now();

      requestedStudentIds.forEach((studentId) => {
        if (!studentsById.has(studentId)) {
          skippedStudentIds.push({ studentId, code: "STUDENT_NOT_FOUND" });
          return;
        }
        const student = resolveUniqueEduStudent(students, studentId);
        if (!isStudentOwnedByUid(student, callerUid)) {
          throw createEduCourseHttpsError("STUDENT_FORBIDDEN", "STUDENT_FORBIDDEN", { code: "STUDENT_FORBIDDEN", studentId });
        }
        const pendingEnrollments = enrollments.filter((enrollment) => (
          sanitizeStr(enrollment.studentId, 100) === studentId
          && sanitizeStr(enrollment.status, 32).toLowerCase() === "pending"
        ));
        if (!pendingEnrollments.length) {
          skippedStudentIds.push({ studentId, code: "ENROLLMENT_NOT_PENDING" });
          return;
        }
        pendingEnrollments.forEach((enrollment) => {
          const enrollId = sanitizeStr(enrollment._docId || enrollment.id, 100);
          if (!enrollId) return;
          tx.update(planRef.collection("enrollments").doc(enrollId), {
            status: "cancelled",
            cancelledAt: nowTimestamp,
            cancelledByUid: callerUid,
            updatedAt: FieldValue.serverTimestamp(),
          });
        });
        cancelledStudentIds.push(studentId);
      });

      if (!cancelledStudentIds.length) {
        throw createEduCourseHttpsError("NO_PENDING_ENROLLMENTS", "NO_PENDING_ENROLLMENTS", {
          code: "NO_PENDING_ENROLLMENTS",
          skippedStudentIds,
        });
      }
      tx.update(planRef, {
        occupancyTouchedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      return {
        success: true,
        teamId,
        planId,
        cancelledStudentIds,
        skippedStudentIds,
      };
    });
  }
);

exports.approveCourseEnrollment = onCall(
  { region: "asia-east1", timeoutSeconds: 30, memory: "256MiB", minInstances: 0 },
  async (request) => {
    if (!request.auth?.uid) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }
    const callerUid = request.auth.uid;
    const { teamId, planId } = normalizeEduCourseRequestIds(request.data || {});
    const enrollId = sanitizeStr(request.data?.enrollId || request.data?.enrollmentId, 100);
    if (!enrollId) throw new HttpsError("invalid-argument", "enrollId is required");
    const access = await getCallerAccessContext(request);
    const reviewerName = await resolveCourseCallerName(request, callerUid);

    return db.runTransaction(async (tx) => {
      const teamDoc = await getTeamDocByTeamIdInTransaction(tx, teamId);
      if (!teamDoc) throw createEduCourseHttpsError("TEAM_NOT_FOUND");
      const teamRef = teamDoc.ref;
      const isStaff = isTeamStaffForData(teamDoc.data, callerUid)
        || access.isSuperAdmin
        || access.hasPermission("team.manage_all");
      if (!isStaff) throw createEduCourseHttpsError("PERMISSION_DENIED");

      const planRef = teamRef.collection("coursePlans").doc(planId);
      const planSnap = await tx.get(planRef);
      if (!planSnap.exists) throw createEduCourseHttpsError("PLAN_NOT_FOUND");
      const plan = { id: planSnap.id, _docId: planSnap.id, ...(planSnap.data() || {}) };
      const [enrollments, students, migrationCompleted] = await Promise.all([
        loadCourseEnrollmentsForDecision(tx, planRef),
        loadCourseStudentsForDecision(tx, teamRef),
        loadEduAutoMigrationCompletedInTransaction(tx),
      ]);
      const decision = decideCoursePlanApproval({
        plan,
        enrollments,
        students,
        enrollmentId: enrollId,
        migrationCompleted,
      });
      if (!decision.ok) throw createEduCourseHttpsError(decision.code, decision.code, decision);
      if (decision.alreadyApproved) {
        return { success: true, alreadyApproved: true, teamId, planId, enrollId };
      }

      const enrollRef = planRef.collection("enrollments").doc(enrollId);
      const target = decision.target;
      const reviewedAt = Timestamp.now();
      tx.update(enrollRef, {
        status: "approved",
        reviewerName,
        reviewerUid: callerUid,
        reviewedAt,
        updatedAt: FieldValue.serverTimestamp(),
      });
      const studentId = sanitizeStr(target.studentId, 100);
      if (studentId) {
        const studentRef = teamRef.collection("students").doc(studentId);
        const student = students.find((item) => String(item.id || item._docId || "") === studentId);
        if (student && student.enrollStatus === "pending") {
          tx.update(studentRef, {
            enrollStatus: "active",
            updatedAt: FieldValue.serverTimestamp(),
          });
        }
      }
      tx.update(planRef, {
        occupancyTouchedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });

      return {
        success: true,
        alreadyApproved: false,
        teamId,
        planId,
        enrollId,
        approvedCountBefore: decision.approvedCount,
        maxCapacity: decision.maxCapacity,
      };
    });
  }
);

exports.migrateEduCourseAutoEnrollments = onCall(
  { region: "asia-east1", timeoutSeconds: 300, memory: "512MiB", minInstances: 0 },
  async (request) => {
    if (!request.auth?.uid) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }
    const access = await getCallerAccessContext(request);
    if (!hasEduCourseMigrationAccess(access)) {
      throw new HttpsError("permission-denied", "Permission denied");
    }

    const callerUid = request.auth.uid;
    const dryRun = request.data?.dryRun !== false;
    const markCompleted = request.data?.markCompleted === true;
    const runId = sanitizeStr(request.data?.runId, 100)
      || `edu_auto_${Date.now()}_${sanitizeStr(callerUid, 24).replace(/[^A-Za-z0-9_-]/g, "")}`;
    const teamId = sanitizeStr(request.data?.teamId, 100);
    const planId = sanitizeStr(request.data?.planId, 100);
    const limitTeams = normalizeEduCourseMigrationLimit(request.data?.limitTeams, teamId ? 1 : 20, 1, 100);
    const limitPlans = normalizeEduCourseMigrationLimit(request.data?.limitPlans, planId ? 1 : 100, 1, 300);
    const limitCandidates = normalizeEduCourseMigrationLimit(request.data?.limitCandidates, dryRun ? 1000 : 400, 1, dryRun ? 5000 : 1000);
    const sampleLimit = normalizeEduCourseMigrationLimit(request.data?.sampleLimit, 20, 0, 100);

    if (markCompleted && dryRun) {
      throw new HttpsError("failed-precondition", "markCompleted requires dryRun:false");
    }
    if (markCompleted && (teamId || planId)) {
      throw new HttpsError("failed-precondition", "markCompleted must run without teamId/planId scope");
    }

    const reviewerName = await resolveCourseCallerName(request, callerUid);
    const nowTimestamp = Timestamp.now();
    const stats = {
      success: true,
      runId,
      dryRun,
      markCompleted,
      completionFlagWritten: false,
      scannedTeams: 0,
      scannedPlans: 0,
      plansWithGroup: 0,
      candidates: 0,
      written: 0,
      truncated: false,
      truncatedReasons: [],
      skipped: {
        noGroup: 0,
        inactiveStudent: 0,
        existingEnrollment: 0,
        invalidStudentId: 0,
      },
      samples: [],
    };
    const checkpointRef = db.collection("_eduCourseMigrationRuns").doc(runId);
    const writeCheckpoint = async (status) => {
      await checkpointRef.set({
        runId,
        status,
        dryRun,
        markCompleted,
        teamId: teamId || null,
        planId: planId || null,
        limitTeams,
        limitPlans,
        limitCandidates,
        callerUid,
        stats,
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
    };
    await checkpointRef.set({
      runId,
      status: "running",
      dryRun,
      markCompleted,
      teamId: teamId || null,
      planId: planId || null,
      limitTeams,
      limitPlans,
      limitCandidates,
      callerUid,
      startedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });

    let teamDocs = [];
    if (teamId) {
      const teamDoc = await getTeamDocByTeamId(teamId);
      if (!teamDoc) throw createEduCourseHttpsError("TEAM_NOT_FOUND");
      teamDocs = [teamDoc];
    } else {
      const teamSnap = await db.collection("teams").limit(limitTeams + 1).get();
      if (teamSnap.docs.length > limitTeams) {
        stats.truncated = true;
        stats.truncatedReasons.push("teams_limit");
      }
      teamDocs = teamSnap.docs.slice(0, limitTeams).map((doc) => ({ ref: doc.ref, docId: doc.id, data: doc.data() || {} }));
    }

    let batch = db.batch();
    let batchOps = 0;
    const flushBatch = async () => {
      if (dryRun || batchOps <= 0) return;
      await batch.commit();
      batch = db.batch();
      batchOps = 0;
    };
    const ensureBatchCapacity = async (ops = 1) => {
      if (!dryRun && batchOps + ops >= 450) await flushBatch();
    };

    outer:
    for (const teamDoc of teamDocs) {
      stats.scannedTeams += 1;
      const safeTeamId = sanitizeStr(teamDoc.data?.id || teamDoc.docId, 100);
      const studentsSnap = await teamDoc.ref.collection("students").get();
      const students = studentsSnap.docs.map((doc) => {
        const data = doc.data() || {};
        return { ...data, id: sanitizeStr(data.id || doc.id, 100), _docId: doc.id };
      });

      let planDocs = [];
      if (planId) {
        const planSnap = await teamDoc.ref.collection("coursePlans").doc(planId).get();
        if (planSnap.exists) planDocs = [planSnap];
      } else {
        const planSnap = await teamDoc.ref.collection("coursePlans").limit(limitPlans + 1).get();
        if (planSnap.docs.length > limitPlans) {
          stats.truncated = true;
          stats.truncatedReasons.push(`plans_limit:${safeTeamId}`);
        }
        planDocs = planSnap.docs.slice(0, limitPlans);
      }

      for (const planDoc of planDocs) {
        if (stats.candidates >= limitCandidates) {
          stats.truncated = true;
          stats.truncatedReasons.push("candidates_limit");
          break outer;
        }
        stats.scannedPlans += 1;
        const plan = { id: planDoc.id, _docId: planDoc.id, ...(planDoc.data() || {}) };
        const groupId = sanitizeStr(plan.groupId, 100);
        if (!groupId) {
          stats.skipped.noGroup += 1;
          continue;
        }
        stats.plansWithGroup += 1;

        const enrollSnap = await planDoc.ref.collection("enrollments").get();
        const existingStudentIds = new Set();
        enrollSnap.docs.forEach((doc) => {
          const data = doc.data() || {};
          const studentId = sanitizeStr(data.studentId, 100);
          if (studentId) existingStudentIds.add(studentId);
        });

        let wrotePlan = false;
        for (const student of students) {
          if (stats.candidates >= limitCandidates) {
            stats.truncated = true;
            stats.truncatedReasons.push("candidates_limit");
            break outer;
          }
          const studentId = sanitizeStr(student.id || student._docId, 100);
          if (!studentId) {
            stats.skipped.invalidStudentId += 1;
            continue;
          }
          const groupIds = Array.isArray(student.groupIds)
            ? student.groupIds.map((value) => sanitizeStr(value, 100))
            : [];
          if (student.enrollStatus !== "active" || !groupIds.includes(groupId)) {
            stats.skipped.inactiveStudent += 1;
            continue;
          }
          if (existingStudentIds.has(studentId)) {
            stats.skipped.existingEnrollment += 1;
            continue;
          }

          stats.candidates += 1;
          const sample = {
            teamId: safeTeamId,
            teamDocId: teamDoc.docId,
            planId: planDoc.id,
            groupId,
            studentId,
            studentName: sanitizeStr(student.name, 80),
          };
          if (stats.samples.length < sampleLimit) stats.samples.push(sample);
          if (dryRun) continue;

          const enrollRef = planDoc.ref.collection("enrollments").doc(migrationCourseEnrollmentDocId(studentId));
          const payload = {
            id: enrollRef.id,
            studentId,
            studentName: sanitizeStr(student.name, 80),
            selfUid: sanitizeStr(student.selfUid, 128) || null,
            parentUid: sanitizeStr(student.parentUid, 128) || null,
            status: "approved",
            enrollmentType: "auto_group_migrated",
            migrationSource: "group_auto",
            sourceGroupId: groupId,
            paidAt: null,
            coachNotes: "",
            reviewerName,
            reviewerUid: callerUid,
            reviewedAt: nowTimestamp,
            appliedAt: nowTimestamp,
            migratedAt: nowTimestamp,
            createdByUid: callerUid,
            createdAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          };
          await ensureBatchCapacity(1);
          batch.create(enrollRef, payload);
          batchOps += 1;
          stats.written += 1;
          existingStudentIds.add(studentId);
          wrotePlan = true;
        }

        if (!dryRun && wrotePlan) {
          await ensureBatchCapacity(1);
          batch.set(planDoc.ref, {
            occupancyTouchedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          }, { merge: true });
          batchOps += 1;
        }
      }
      await writeCheckpoint("running");
    }

    await flushBatch();

    if (markCompleted) {
      if (stats.truncated) {
        throw new HttpsError("failed-precondition", "Cannot mark completed while migration scan is truncated", stats);
      }
      await db.collection("siteConfig").doc("featureFlags").set({
        eduAutoMigrationCompleted: true,
        eduAutoMigrationCompletedAt: FieldValue.serverTimestamp(),
        eduAutoMigrationCompletedByUid: callerUid,
      }, { merge: true });
      stats.completionFlagWritten = true;
    }

    await writeCheckpoint(stats.completionFlagWritten ? "completed_with_flag" : "completed");
    return stats;
  }
);

exports.processLinePushQueue = onDocumentCreated(
  {
    document: "linePushQueue/{docId}",
    region: "asia-east1",
    secrets: [LINE_CHANNEL_ACCESS_TOKEN],
  },
  async (event) => {
    const snap = event.data;
    if (!snap) return;

    const data = snap.data();
    const docRef = snap.ref;
    const {
      uid,
      title,
      body,
      status,
      source = "unknown",
      requestedByUid = "",
      requestedByRole = "",
      targetDocId = "",
      dedupeKey = "",
    } = data;

    // 冪等性：僅處理 pending 狀態
    if (status !== "pending") {
      console.log(`[LinePush] 跳過非 pending 文件: ${snap.id}, status=${status}`);
      return;
    }

    if (!uid || !title || !body) {
      console.error(`[LinePush] 缺少必要欄位: ${snap.id}`, { queueId: snap.id });
      await docRef.update({
        status: "failed",
        error: "缺少必要欄位 (uid/title/body)",
        processedAt: FieldValue.serverTimestamp(),
      });
      return;
    }

    // 防護：dedupeKey 去重與全域每日發送上限
    const guardVerdict = await notificationGuards.checkBeforePush({
      queueId: snap.id,
      uid,
      dedupeKey,
      requestedByUid,
      requestedByRole,
      pool: data.pool,
      source,
    });
    if (guardVerdict.skip) {
      console.log(`[LinePush] 跳過: ${snap.id}, reason=${guardVerdict.reason}`);
      await docRef.update({
        status: "skipped",
        reason: guardVerdict.reason,
        processedAt: FieldValue.serverTimestamp(),
      });
      return;
    }

    const client = new (getMessagingApi()).MessagingApiClient({
      channelAccessToken: LINE_CHANNEL_ACCESS_TOKEN.value(),
    });

    try {
      await client.pushMessage({
        to: uid,
        messages: [
          {
            type: "text",
            text: `${title}\n${body}`,
          },
        ],
      });

      await docRef.update({
        status: "sent",
        processedAt: FieldValue.serverTimestamp(),
      });

      console.log(`[LinePush] 發送成功: ${snap.id}`, { queueId: snap.id, uid: maskUid(uid) });
    } catch (err) {
      console.error(`[LinePush] 發送失敗: ${snap.id}`, { queueId: snap.id, code: err?.code ?? null });

      await docRef.update({
        status: "failed",
        error: err.message || String(err),
        processedAt: FieldValue.serverTimestamp(),
      });
      // 防護：發送失敗釋放去重標記，後續重送不被視為重複
      await notificationGuards.releaseDedupe({ queueId: snap.id, uid, dedupeKey });
      const unbindDecision = await shouldAutoUnbindLineRecipient(client, uid, err);
      if (!unbindDecision.shouldUnbind) {
        console.log("[LinePush] keep binding after failed push", {
          uid: maskUid(uid),
          queueId: snap.id,
          reason: unbindDecision.reason,
          source,
          requestedByUid: maskUid(requestedByUid),
          requestedByRole,
        });
        return;
      }

      // 推播失敗 → 自動解綁用戶的 LINE 推播
      try {
        let userDoc = db.collection("users").doc(uid);
        let userSnap = await userDoc.get();
        if (!userSnap.exists && typeof targetDocId === "string" && targetDocId) {
          userDoc = db.collection("users").doc(targetDocId);
          userSnap = await userDoc.get();
        }
        if (!userSnap.exists) {
          const foundUser = await findUserDocByUidOrLineUserId(uid);
          if (foundUser?.docId) {
            userDoc = db.collection("users").doc(foundUser.docId);
            userSnap = await userDoc.get();
          }
        }
        if (userSnap.exists) {
          await userDoc.update({ "lineNotify.bound": false });
          console.log("[LinePush] 已自動解綁用戶推播", { queueId: snap.id, uid: maskUid(uid) });
        }
      } catch (unbindErr) {
        console.error("[LinePush] 自動解綁失敗", { queueId: snap.id, uid: maskUid(uid), code: unbindErr?.code ?? null });
      }
    }
  }
);

// ─────────────────────────────────────────────────────────────
//  Shot Game — 射門小遊戲分數提交
//  Phase 1：驗證 payload → 寫入 shotGameScores → 更新日榜
// ─────────────────────────────────────────────────────────────

/**
 * 將 Date 物件轉為 Asia/Taipei 時區的日期資訊，計算 period bucket。
 * 直接用 UTC+8 偏移，不依賴 Intl（Cloud Functions 環境更穩定）。
 */
function getTaipeiDateInfo(now) {
  const offsetMs = 8 * 60 * 60 * 1000;
  const t = new Date(now.getTime() + offsetMs);
  const year = t.getUTCFullYear();
  const month = String(t.getUTCMonth() + 1).padStart(2, "0");
  const day = String(t.getUTCDate()).padStart(2, "0");

  // ISO week number（週一為週起點）
  const d = new Date(Date.UTC(year, t.getUTCMonth(), t.getUTCDate()));
  const dow = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dow);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = String(Math.ceil(((d - yearStart) / 86400000 + 1) / 7)).padStart(2, "0");

  return {
    daily: `daily_${year}-${month}-${day}`,
    weekly: `weekly_${year}-W${week}`,
    monthly: `monthly_${year}-${month}`,
  };
}

function getTaipeiAuditDateInfo(now) {
  const offsetMs = 8 * 60 * 60 * 1000;
  const t = new Date(now.getTime() + offsetMs);
  const year = t.getUTCFullYear();
  const month = String(t.getUTCMonth() + 1).padStart(2, "0");
  const day = String(t.getUTCDate()).padStart(2, "0");
  const hours = String(t.getUTCHours()).padStart(2, "0");
  const minutes = String(t.getUTCMinutes()).padStart(2, "0");
  const seconds = String(t.getUTCSeconds()).padStart(2, "0");

  return {
    dayKey: `${year}${month}${day}`,
    timeKey: `${hours}:${minutes}:${seconds}`,
  };
}

function parseEventStartDateInTaipei(dateStr) {
  if (typeof dateStr !== "string") return null;
  const trimmed = dateStr.trim();
  if (!trimmed) return null;

  const [rawDatePart = "", rawTimePart = ""] = trimmed.split(/\s+/, 2);
  const dateParts = rawDatePart.split("/").map(part => Number(part));
  if (dateParts.length < 3 || dateParts.some(part => !Number.isFinite(part))) {
    return null;
  }

  const [year, month, day] = dateParts;
  let hours = 0;
  let minutes = 0;
  if (rawTimePart) {
    const startTimePart = rawTimePart.split("~")[0];
    const timeParts = startTimePart.split(":").map(part => Number(part));
    if (timeParts.length >= 2 && Number.isFinite(timeParts[0]) && Number.isFinite(timeParts[1])) {
      [hours, minutes] = timeParts;
    }
  }

  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    !Number.isInteger(hours) ||
    !Number.isInteger(minutes)
  ) {
    return null;
  }

  if (month < 1 || month > 12 || day < 1 || day > 31 || hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    return null;
  }

  // Treat the stored event date/time as Asia/Taipei local time.
  return new Date(Date.UTC(year, month - 1, day, hours - 8, minutes, 0, 0));
}

function parseEventEndDateInTaipei(dateStr) {
  if (typeof dateStr !== "string") return null;
  const trimmed = dateStr.trim();
  if (!trimmed) return null;

  const [rawDatePart = "", rawTimePart = ""] = trimmed.split(/\s+/, 2);
  const dateParts = rawDatePart.split("/").map(part => Number(part));
  if (dateParts.length < 3 || dateParts.some(part => !Number.isFinite(part))) {
    return null;
  }

  const [year, month, day] = dateParts;
  let hours = 23;
  let minutes = 59;
  if (rawTimePart) {
    const endTimePart = rawTimePart.includes("~")
      ? rawTimePart.split("~")[1]
      : rawTimePart.split("~")[0];
    const timeParts = String(endTimePart || "").split(":").map(part => Number(part));
    if (timeParts.length >= 2 && Number.isFinite(timeParts[0]) && Number.isFinite(timeParts[1])) {
      [hours, minutes] = timeParts;
    } else {
      return parseEventStartDateInTaipei(dateStr);
    }
  }

  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    !Number.isInteger(hours) ||
    !Number.isInteger(minutes)
  ) {
    return null;
  }

  if (month < 1 || month > 12 || day < 1 || day > 31 || hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    return null;
  }

  const startDate = parseEventStartDateInTaipei(dateStr);
  let endDate = new Date(Date.UTC(year, month - 1, day, hours - 8, minutes, 0, 0));
  if (startDate && endDate.getTime() < startDate.getTime()) {
    endDate = new Date(endDate.getTime() + 24 * 60 * 60 * 1000);
  }
  return endDate;
}

function parseEventRegOpenTimeInTaipei(value) {
  if (!value) return null;
  if (value instanceof Date) return value;
  if (typeof value?.toDate === "function") {
    try { return value.toDate(); } catch (_e) { return null; }
  }
  if (typeof value === "object" && typeof value.seconds === "number") {
    return new Date(value.seconds * 1000 + Math.floor((value.nanoseconds || 0) / 1000000));
  }

  const text = String(value || "").trim();
  if (!text) return null;

  const localMatch = text.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (localMatch) {
    const [, y, m, d, h, min, s = "0"] = localMatch;
    return new Date(Date.UTC(
      Number(y),
      Number(m) - 1,
      Number(d),
      Number(h) - 8,
      Number(min),
      Number(s),
      0
    ));
  }

  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function isEventRegistrationNotOpen(data, now = new Date()) {
  const regOpen = parseEventRegOpenTimeInTaipei(data?.regOpenTime);
  return regOpen instanceof Date && !Number.isNaN(regOpen.getTime()) && regOpen.getTime() > now.getTime();
}

function normalizeEventEarlyBirdCost(value) {
  const cost = Math.floor(Number(value || 0));
  return Number.isFinite(cost) && cost >= 10 && cost <= 500 ? cost : 0;
}

function isEventEarlyBirdAvailable(data, now = new Date()) {
  return data?.earlyBirdEnabled === true
    && normalizeEventEarlyBirdCost(data?.earlyBirdCost) > 0
    && isEventRegistrationNotOpen(data, now);
}

function safeDedupeIdPart(value) {
  return String(value || "")
    .replace(/[^A-Za-z0-9_-]/g, "_")
    .slice(0, 120) || "unknown";
}

function shouldAutoEndEvent(data, now = new Date()) {
  const status = String(data?.status || "").trim();
  if (!["open", "full", "upcoming"].includes(status)) return false;

  const endDate = parseEventEndDateInTaipei(data?.date);
  if (!(endDate instanceof Date) || Number.isNaN(endDate.getTime())) return false;
  return endDate.getTime() <= now.getTime();
}

async function autoEndStartedEventsBatch({ now = new Date(), batchSize = 400 } = {}) {
  const snapshot = await db.collection("events")
    .where("status", "in", ["open", "full", "upcoming"])
    .select("status", "date")
    .get();

  const targets = snapshot.docs.filter(doc => shouldAutoEndEvent(doc.data() || {}, now));
  let updatedCount = 0;

  for (let i = 0; i < targets.length; i += batchSize) {
    const batch = db.batch();
    const chunk = targets.slice(i, i + batchSize);
    chunk.forEach(doc => {
      batch.update(doc.ref, {
        status: "ended",
      });
    });
    await batch.commit();
    updatedCount += chunk.length;
  }

  return {
    scannedCount: snapshot.size,
    updatedCount,
  };
}

function buildAuditEntryPayload({
  actorUid = "",
  actorName = "",
  actorRole = "user",
  action = "",
  targetType = "system",
  targetId = "",
  targetLabel = "",
  result = "success",
  source = "web",
  meta = {},
  now = new Date(),
}) {
  const normalizedAction = normalizeAuditAction(action);
  if (!normalizedAction) {
    throw new HttpsError("invalid-argument", "Unsupported audit action");
  }

  const { dayKey, timeKey } = getTaipeiAuditDateInfo(now);
  return {
    dayKey,
    timeKey,
    actorUid: normalizeAuditText(actorUid, 128),
    actorName: normalizeAuditText(actorName, 80),
    actorRole: normalizeRole(actorRole),
    action: normalizedAction,
    targetType: normalizeAuditEnum(targetType, ALLOWED_AUDIT_TARGET_TYPES, "system"),
    targetId: normalizeAuditText(targetId, 160),
    targetLabel: normalizeAuditText(targetLabel, 160),
    result: normalizeAuditEnum(result, ALLOWED_AUDIT_RESULTS, "success"),
    source: normalizeAuditEnum(source, ALLOWED_AUDIT_SOURCES, "web"),
    meta: sanitizeAuditMeta(meta),
    createdAt: FieldValue.serverTimestamp(),
    expiresAt: new Date(now.getTime() + AUDIT_RETENTION_DAYS * 24 * 60 * 60 * 1000),
  };
}

async function writeAuditEntry(payload) {
  const entry = buildAuditEntryPayload(payload);
  await db.collection("auditLogsByDay")
    .doc(entry.dayKey)
    .collection("auditEntries")
    .add(entry);
  return entry;
}

async function writeDedupedAuditEntry(payload, dedupeKey, windowMs = LOGIN_FAILURE_AUDIT_DEDUPE_WINDOW_MS) {
  const now = new Date();
  const entry = buildAuditEntryPayload({ ...payload, now });
  const bucket = Math.floor(now.getTime() / windowMs);
  const docId = `${safeDedupeIdPart(dedupeKey)}_${bucket}`;
  try {
    await db.collection("auditLogsByDay")
      .doc(entry.dayKey)
      .collection("auditEntries")
      .doc(docId)
      .create(entry);
    return { written: true, entry };
  } catch (err) {
    if (err?.code === 6 || err?.code === "already-exists") {
      return { written: false, entry };
    }
    throw err;
  }
}

function getChangeWatchDayInfo(now) {
  return getTaipeiAuditDateInfo(now);
}

function normalizeChangeWatchActorType(actorType) {
  return typeof actorType === "string" && actorType.trim()
    ? actorType.trim()
    : "unknown";
}

function normalizeChangeWatchActorId(actorId) {
  return typeof actorId === "string" ? actorId.trim() : "";
}

function isSystemChangeWatchActor(actorType) {
  return CHANGE_WATCH_SYSTEM_ACTOR_TYPES.has(normalizeChangeWatchActorType(actorType));
}

function isTrustedChangeWatchRole(actorRole) {
  return CHANGE_WATCH_TRUSTED_ROLES.has(normalizeRole(actorRole));
}

function hasOwnField(data, field) {
  return !!data
    && typeof data === "object"
    && Object.prototype.hasOwnProperty.call(data, field);
}

function timestampLikeToIso(value) {
  if (!value || typeof value !== "object") return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value.toDate === "function") {
    try {
      return value.toDate().toISOString();
    } catch (_) {}
  }
  if (typeof value.seconds === "number") {
    const millis = (value.seconds * 1000) + Math.floor((value.nanoseconds || 0) / 1000000);
    return new Date(millis).toISOString();
  }
  return null;
}

function normalizeComparableValue(value) {
  if (typeof value === "undefined") return "__undefined__";
  if (value === null) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  const maybeTimestamp = timestampLikeToIso(value);
  if (maybeTimestamp) return maybeTimestamp;
  if (Array.isArray(value)) {
    return value.map(item => normalizeComparableValue(item));
  }
  if (typeof value === "object") {
    return Object.keys(value)
      .sort()
      .reduce((acc, key) => {
        if (typeof value[key] === "undefined") return acc;
        acc[key] = normalizeComparableValue(value[key]);
        return acc;
      }, {});
  }
  return String(value);
}

function areChangeWatchValuesEqual(beforeValue, afterValue) {
  return JSON.stringify(normalizeComparableValue(beforeValue))
    === JSON.stringify(normalizeComparableValue(afterValue));
}

function getChangeType(beforeData, afterData) {
  if (!beforeData && afterData) return "create";
  if (beforeData && !afterData) return "delete";
  if (beforeData && afterData) return "update";
  return "";
}

function getChangedFields(beforeData = {}, afterData = {}) {
  const keys = new Set([
    ...Object.keys(beforeData || {}),
    ...Object.keys(afterData || {}),
  ]);
  return Array.from(keys).filter(key => !areChangeWatchValuesEqual(
    beforeData?.[key],
    afterData?.[key],
  ));
}

function hasOnlyFields(changedFields, allowedFields) {
  if (!Array.isArray(changedFields) || changedFields.length === 0) return false;
  return changedFields.every(field => allowedFields.has(field));
}

function collectFieldNames(...fieldGroups) {
  return fieldGroups.reduce((acc, group) => {
    Array.from(group || []).forEach(field => acc.add(field));
    return acc;
  }, new Set());
}

function pickSensitiveDiff(beforeData, afterData, watchedFields) {
  const changedFields = getChangedFields(beforeData, afterData)
    .filter(field => !watchedFields || watchedFields.has(field));
  const before = {};
  const after = {};
  changedFields.forEach(field => {
    before[field] = hasOwnField(beforeData, field) ? beforeData[field] ?? null : null;
    after[field] = hasOwnField(afterData, field) ? afterData[field] ?? null : null;
  });
  return { changedFields, before, after };
}

function normalizeStringList(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map(item => String(item || "").trim())
    .filter(Boolean);
}

function listSymmetricDiffSize(beforeList, afterList) {
  const before = new Set(normalizeStringList(beforeList));
  const after = new Set(normalizeStringList(afterList));
  let diff = 0;
  before.forEach(item => {
    if (!after.has(item)) diff += 1;
  });
  after.forEach(item => {
    if (!before.has(item)) diff += 1;
  });
  return diff;
}

function getNumericValue(data, field, fallback = 0) {
  const value = Number(data?.[field]);
  return Number.isFinite(value) ? value : fallback;
}

function matchesActorId(actorId, ...candidates) {
  const safeActorId = normalizeChangeWatchActorId(actorId);
  if (!safeActorId) return false;
  return candidates.some(candidate => {
    if (candidate === null || typeof candidate === "undefined") return false;
    return String(candidate).trim() === safeActorId;
  });
}

function getUserTeamIds(data) {
  const list = normalizeStringList(data?.teamIds);
  if (list.length > 0) return list;
  return normalizeStringList(data?.teamId ? [data.teamId] : []);
}

function hasNonEmptyUserTeamMembership(data) {
  if (!data || typeof data !== "object") return false;
  return getUserTeamIds(data).length > 0
    || normalizeStringList(data?.teamNames).length > 0
    || (typeof data?.teamName === "string" && data.teamName.trim().length > 0);
}

function isUserTeamMembershipShrinkOrClear(beforeData, afterData) {
  const oldIds = getUserTeamIds(beforeData);
  const newIds = getUserTeamIds(afterData);
  if (newIds.length === 0) return true;
  if (oldIds.length === 0) return false;
  if (newIds.length >= oldIds.length) return false;
  return newIds.every(teamId => oldIds.includes(teamId));
}

function isSelfUserDocumentActor(actorId, documentId, beforeData, afterData) {
  return matchesActorId(
    actorId,
    documentId,
    beforeData?.uid,
    beforeData?.lineUserId,
    afterData?.uid,
    afterData?.lineUserId,
  );
}

async function getChangeWatchActorRole(actorId, actorType) {
  const safeActorId = normalizeChangeWatchActorId(actorId);
  const safeActorType = normalizeChangeWatchActorType(actorType);
  if (!safeActorId) return "user";
  if (isSystemChangeWatchActor(safeActorType)) return safeActorType;

  const cached = changeWatchRoleCache.get(safeActorId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.role;
  }

  let role = "user";
  try {
    role = normalizeRole(await getUserRoleFromFirestore(safeActorId));
  } catch (err) {
    console.warn("[changeWatch] failed to resolve actor role:", safeActorId, err?.message || err);
  }
  changeWatchRoleCache.set(safeActorId, {
    role,
    expiresAt: Date.now() + CHANGE_WATCH_ROLE_CACHE_TTL_MS,
  });
  return role;
}

function getEventOwnerIdsFromData(data) {
  if (!data || typeof data !== "object") return [];
  return [
    data.ownerUid,
    data.creatorUid,
    data.captainUid,
  ]
    .map(value => String(value || "").trim())
    .filter(Boolean);
}

async function getChangeWatchEventOwnerIds(eventIdentifier) {
  const safeEventIdentifier = String(eventIdentifier || "").trim();
  if (!safeEventIdentifier) return [];

  const cached = changeWatchEventOwnerCache.get(safeEventIdentifier);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.ownerIds;
  }

  let ownerIds = [];
  try {
    const querySnap = await db.collection("events")
      .where("id", "==", safeEventIdentifier)
      .limit(1)
      .get();
    if (!querySnap.empty) {
      ownerIds = getEventOwnerIdsFromData(querySnap.docs[0].data() || {});
    }
  } catch (err) {
    console.warn("[changeWatch] failed to resolve event owners:", safeEventIdentifier, err?.message || err);
  }

  changeWatchEventOwnerCache.set(safeEventIdentifier, {
    ownerIds,
    expiresAt: Date.now() + CHANGE_WATCH_EVENT_CACHE_TTL_MS,
  });
  return ownerIds;
}

async function isChangeWatchEventOwner(actorId, eventIdentifier) {
  if (!normalizeChangeWatchActorId(actorId)) return false;
  const ownerIds = await getChangeWatchEventOwnerIds(eventIdentifier);
  return matchesActorId(actorId, ...ownerIds);
}

function isPlausibleEventSignupDelta(beforeData, afterData) {
  const currentDelta = Math.abs(getNumericValue(afterData, "current") - getNumericValue(beforeData, "current"));
  const waitlistDelta = Math.abs(getNumericValue(afterData, "waitlist") - getNumericValue(beforeData, "waitlist"));
  const participantDelta = listSymmetricDiffSize(beforeData?.participants, afterData?.participants);
  const waitlistNameDelta = listSymmetricDiffSize(beforeData?.waitlistNames, afterData?.waitlistNames);
  const safeStatusValues = new Set(["", "open", "full"]);
  const nextStatus = String(afterData?.status || "").trim();
  const nextMax = getNumericValue(afterData, "max", getNumericValue(beforeData, "max", 0));
  const nextCurrent = getNumericValue(afterData, "current");
  const nextWaitlist = getNumericValue(afterData, "waitlist");

  if (nextCurrent < 0 || nextWaitlist < 0) return false;
  if (nextMax > 0 && nextCurrent > nextMax) return false;
  if (currentDelta > CHANGE_WATCH_MAX_NORMAL_SIGNUP_DELTA) return false;
  if (waitlistDelta > CHANGE_WATCH_MAX_NORMAL_SIGNUP_DELTA) return false;
  if (participantDelta > CHANGE_WATCH_MAX_NORMAL_SIGNUP_DELTA) return false;
  if (waitlistNameDelta > CHANGE_WATCH_MAX_NORMAL_SIGNUP_DELTA) return false;
  if (!safeStatusValues.has(nextStatus)) return false;
  return true;
}

function buildChangeWatchResult({
  riskLevel = "medium",
  reasonCodes = [],
  changedFields = [],
  before = {},
  after = {},
}) {
  const uniqueReasons = Array.from(new Set(reasonCodes.filter(Boolean)));
  const uniqueFields = Array.from(new Set(changedFields.filter(Boolean)));
  if (uniqueReasons.length === 0 || uniqueFields.length === 0) return null;
  return {
    riskLevel,
    reasonCodes: uniqueReasons,
    changedFields: uniqueFields,
    before,
    after,
  };
}

function shouldPersistWatchLog(result) {
  return !!(result
    && typeof result === "object"
    && Array.isArray(result.reasonCodes)
    && result.reasonCodes.length > 0
    && Array.isArray(result.changedFields)
    && result.changedFields.length > 0);
}

function buildChangeWatchEntry({
  eventId = "",
  collectionName = "",
  documentPath = "",
  documentId = "",
  changeType = "",
  actorType = "unknown",
  actorId = "",
  actorRole = "user",
  riskLevel = "medium",
  reasonCodes = [],
  changedFields = [],
  before = {},
  after = {},
  now = new Date(),
}) {
  const { dayKey, timeKey } = getChangeWatchDayInfo(now);
  return {
    eventId: String(eventId || "").trim(),
    dayKey,
    timeKey,
    collectionName: String(collectionName || "").trim(),
    documentPath: String(documentPath || "").trim(),
    documentId: String(documentId || "").trim(),
    changeType: String(changeType || "").trim(),
    actorType: normalizeChangeWatchActorType(actorType),
    actorId: normalizeChangeWatchActorId(actorId),
    actorRole: String(actorRole || "user").trim() || "user",
    riskLevel: String(riskLevel || "medium").trim() || "medium",
    reasonCodes: Array.from(new Set(reasonCodes.filter(Boolean))),
    changedFields: Array.from(new Set(changedFields.filter(Boolean))),
    before,
    after,
    createdAt: FieldValue.serverTimestamp(),
    expiresAt: new Date(now.getTime() + CHANGE_WATCH_RETENTION_DAYS * 24 * 60 * 60 * 1000),
  };
}

async function writeChangeWatchEntry(payload) {
  const entry = buildChangeWatchEntry(payload);
  const safeEventId = entry.eventId || `${entry.collectionName}_${entry.documentId}_${entry.timeKey}`;
  await db.collection("changeWatchByDay")
    .doc(entry.dayKey)
    .collection("changeWatchEntries")
    .doc(safeEventId)
    .set(entry, { merge: true });
  return entry;
}

async function classifyUsersChange({
  changeType,
  beforeData,
  afterData,
  actorType,
  actorId,
  actorRole,
  documentId,
}) {
  const watchedFields = collectFieldNames(
    CHANGE_WATCH_USER_PRIVILEGE_FIELDS,
    CHANGE_WATCH_USER_TEAM_FIELDS,
    new Set(["uid", "lineUserId"]),
  );
  const trustedActor = isTrustedChangeWatchRole(actorRole) || isSystemChangeWatchActor(actorType);
  const selfActor = isSelfUserDocumentActor(actorId, documentId, beforeData, afterData);

  if (changeType === "delete") {
    if (isSystemChangeWatchActor(actorType)) return null;
    const diff = pickSensitiveDiff(beforeData, null, watchedFields);
    return buildChangeWatchResult({
      riskLevel: "high",
      reasonCodes: ["delete_sensitive_doc"],
      changedFields: diff.changedFields,
      before: diff.before,
      after: diff.after,
    });
  }

  if (changeType === "create") {
    if (isSystemChangeWatchActor(actorType)) return null;
    const reasons = [];
    if (normalizeRole(afterData?.role) !== "user" || normalizeRole(afterData?.manualRole) !== "user") {
      reasons.push("user_role_changed");
    }
    if ((afterData?.claims && typeof afterData.claims === "object" && Object.keys(afterData.claims).length > 0)
      || getNumericValue(afterData, "exp") !== 0
      || getNumericValue(afterData, "level", 1) > 1
      || afterData?.isAdmin === true) {
      reasons.push("user_privilege_field_changed");
    }
    if (hasNonEmptyUserTeamMembership(afterData) && !trustedActor) {
      reasons.push("user_team_membership_changed");
    }
    if (actorId && !matchesActorId(actorId, documentId, afterData?.uid, afterData?.lineUserId)) {
      reasons.push("user_identity_mismatch");
    }
    if (reasons.length === 0) return null;
    const diff = pickSensitiveDiff(null, afterData, watchedFields);
    return buildChangeWatchResult({
      riskLevel: reasons.some(code => code === "user_role_changed" || code === "user_privilege_field_changed")
        ? "high"
        : "medium",
      reasonCodes: reasons,
      changedFields: diff.changedFields,
      before: diff.before,
      after: diff.after,
    });
  }

  const changedFields = getChangedFields(beforeData, afterData);
  if (changedFields.length === 0) return null;

  if (selfActor && hasOnlyFields(changedFields, CHANGE_WATCH_USER_SAFE_PROFILE_FIELDS)) return null;
  if (selfActor && hasOnlyFields(changedFields, CHANGE_WATCH_USER_SAFE_LOGIN_FIELDS)) return null;
  if (selfActor
    && hasOnlyFields(changedFields, CHANGE_WATCH_USER_TEAM_FIELDS)
    && isUserTeamMembershipShrinkOrClear(beforeData, afterData)) {
    return null;
  }
  if (trustedActor && !selfActor && hasOnlyFields(changedFields, CHANGE_WATCH_USER_TEAM_FIELDS)) return null;

  const reasons = [];
  if (changedFields.some(field => CHANGE_WATCH_USER_PRIVILEGE_FIELDS.has(field))) {
    if (changedFields.includes("role") || changedFields.includes("manualRole")) {
      reasons.push("user_role_changed");
    }
    reasons.push("user_privilege_field_changed");
  }
  if (changedFields.some(field => CHANGE_WATCH_USER_TEAM_FIELDS.has(field))) {
    reasons.push("user_team_membership_changed");
  }
  if (changedFields.includes("uid") || changedFields.includes("lineUserId")) {
    reasons.push("user_identity_mismatch");
  }
  if (reasons.length === 0) return null;

  const diff = pickSensitiveDiff(beforeData, afterData, watchedFields);
  return buildChangeWatchResult({
    riskLevel: reasons.some(code => code === "user_role_changed" || code === "user_privilege_field_changed")
      ? "high"
      : "medium",
    reasonCodes: reasons,
    changedFields: diff.changedFields,
    before: diff.before,
    after: diff.after,
  });
}

async function classifyEventsChange({
  changeType,
  beforeData,
  afterData,
  actorType,
  actorId,
  actorRole,
}) {
  const watchedFields = collectFieldNames(
    CHANGE_WATCH_EVENT_SIGNUP_FIELDS,
    CHANGE_WATCH_EVENT_OWNER_FIELDS,
    CHANGE_WATCH_EVENT_CAPACITY_FIELDS,
  );
  const ownerActor = matchesActorId(
    actorId,
    beforeData?.ownerUid,
    beforeData?.creatorUid,
    beforeData?.captainUid,
    afterData?.ownerUid,
    afterData?.creatorUid,
    afterData?.captainUid,
  );
  const trustedActor = isTrustedChangeWatchRole(actorRole)
    || isSystemChangeWatchActor(actorType)
    || ownerActor;

  if (changeType === "delete") {
    if (trustedActor) return null;
    const diff = pickSensitiveDiff(beforeData, null, watchedFields);
    return buildChangeWatchResult({
      riskLevel: "high",
      reasonCodes: ["delete_sensitive_doc"],
      changedFields: diff.changedFields,
      before: diff.before,
      after: diff.after,
    });
  }

  if (changeType === "create") {
    if (isSystemChangeWatchActor(actorType)) return null;
    const reasons = [];
    if (actorId
      && !matchesActorId(actorId, afterData?.creatorUid, afterData?.ownerUid, afterData?.captainUid)) {
      reasons.push("event_owner_field_changed");
    }
    if (getNumericValue(afterData, "current") !== 0
      || getNumericValue(afterData, "waitlist") !== 0
      || normalizeStringList(afterData?.participants).length > 0
      || normalizeStringList(afterData?.waitlistNames).length > 0) {
      reasons.push("event_signup_state_changed");
    }
    if (getNumericValue(afterData, "max") < 0) {
      reasons.push("event_capacity_changed");
    }
    if (reasons.length === 0) return null;
    const diff = pickSensitiveDiff(null, afterData, watchedFields);
    return buildChangeWatchResult({
      riskLevel: reasons.includes("event_owner_field_changed") ? "high" : "medium",
      reasonCodes: reasons,
      changedFields: diff.changedFields,
      before: diff.before,
      after: diff.after,
    });
  }

  const changedFields = getChangedFields(beforeData, afterData);
  if (changedFields.length === 0) return null;

  const reasons = [];
  if (!trustedActor && changedFields.some(field => CHANGE_WATCH_EVENT_OWNER_FIELDS.has(field))) {
    reasons.push("event_owner_field_changed");
  }
  if (!trustedActor && changedFields.some(field => CHANGE_WATCH_EVENT_CAPACITY_FIELDS.has(field))) {
    reasons.push("event_capacity_changed");
  }
  if (!trustedActor && changedFields.some(field => CHANGE_WATCH_EVENT_SIGNUP_FIELDS.has(field))) {
    if (!isPlausibleEventSignupDelta(beforeData, afterData)) {
      reasons.push("event_signup_state_changed");
    }
  }
  if (reasons.length === 0) return null;

  const diff = pickSensitiveDiff(beforeData, afterData, watchedFields);
  return buildChangeWatchResult({
    riskLevel: reasons.some(code => code === "event_owner_field_changed" || code === "event_signup_state_changed")
      ? "high"
      : "medium",
    reasonCodes: reasons,
    changedFields: diff.changedFields,
    before: diff.before,
    after: diff.after,
  });
}

async function classifyRegistrationsChange({
  changeType,
  beforeData,
  afterData,
  actorType,
  actorId,
  actorRole,
}) {
  const watchedFields = collectFieldNames(
    CHANGE_WATCH_REGISTRATION_IDENTITY_FIELDS,
    CHANGE_WATCH_REGISTRATION_STATUS_FIELDS,
  );
  const eventIdentifier = afterData?.eventId || beforeData?.eventId || "";
  const eventOwnerActor = await isChangeWatchEventOwner(actorId, eventIdentifier);
  const trustedActor = isTrustedChangeWatchRole(actorRole)
    || isSystemChangeWatchActor(actorType)
    || eventOwnerActor;
  const selfActor = matchesActorId(actorId, beforeData?.userId, beforeData?.uid, afterData?.userId, afterData?.uid);

  if (changeType === "delete") {
    if (trustedActor) return null;
    const diff = pickSensitiveDiff(beforeData, null, watchedFields);
    return buildChangeWatchResult({
      riskLevel: "high",
      reasonCodes: ["delete_sensitive_doc"],
      changedFields: diff.changedFields,
      before: diff.before,
      after: diff.after,
    });
  }

  if (changeType === "create") {
    if (trustedActor) return null;
    const reasons = [];
    if (actorId && !selfActor) {
      reasons.push("registration_identity_changed");
    }
    if (getNumericValue(afterData, "promotionOrder") < 0) {
      reasons.push("registration_identity_changed");
    }
    if (afterData?.status && !["confirmed", "waitlisted", "cancelled", "removed"].includes(String(afterData.status))) {
      reasons.push("registration_status_changed");
    }
    if (reasons.length === 0) return null;
    const diff = pickSensitiveDiff(null, afterData, watchedFields);
    return buildChangeWatchResult({
      riskLevel: reasons.includes("registration_identity_changed") ? "high" : "medium",
      reasonCodes: reasons,
      changedFields: diff.changedFields,
      before: diff.before,
      after: diff.after,
    });
  }

  const changedFields = getChangedFields(beforeData, afterData);
  if (changedFields.length === 0) return null;

  if (trustedActor) return null;
  if (selfActor
    && hasOnlyFields(changedFields, CHANGE_WATCH_REGISTRATION_STATUS_FIELDS)
    && String(afterData?.status || "") === "cancelled") {
    return null;
  }

  const reasons = [];
  if (changedFields.some(field => CHANGE_WATCH_REGISTRATION_IDENTITY_FIELDS.has(field))) {
    reasons.push("registration_identity_changed");
  }
  if (changedFields.includes("status")) {
    reasons.push("registration_status_changed");
  }
  if (reasons.length === 0) return null;

  const diff = pickSensitiveDiff(beforeData, afterData, watchedFields);
  return buildChangeWatchResult({
    riskLevel: reasons.some(code => code === "registration_identity_changed" || code === "registration_status_changed")
      ? "high"
      : "medium",
    reasonCodes: reasons,
    changedFields: diff.changedFields,
    before: diff.before,
    after: diff.after,
  });
}

async function classifyAttendanceChange({
  changeType,
  beforeData,
  afterData,
  actorType,
  actorId,
  actorRole,
}) {
  const watchedFields = collectFieldNames(
    CHANGE_WATCH_ATTENDANCE_IDENTITY_FIELDS,
    CHANGE_WATCH_ATTENDANCE_STATUS_FIELDS,
  );
  const eventIdentifier = afterData?.eventId || beforeData?.eventId || "";
  const eventOwnerActor = await isChangeWatchEventOwner(actorId, eventIdentifier);
  const trustedActor = isTrustedChangeWatchRole(actorRole)
    || isSystemChangeWatchActor(actorType)
    || eventOwnerActor;
  const selfActor = matchesActorId(actorId, beforeData?.uid, afterData?.uid);

  if (changeType === "delete") {
    if (trustedActor) return null;
    const diff = pickSensitiveDiff(beforeData, null, watchedFields);
    return buildChangeWatchResult({
      riskLevel: "high",
      reasonCodes: ["delete_sensitive_doc"],
      changedFields: diff.changedFields,
      before: diff.before,
      after: diff.after,
    });
  }

  if (changeType === "create") {
    if (trustedActor) return null;
    const reasons = [];
    if (!selfActor) {
      reasons.push("attendance_status_changed");
    }
    if (afterData?.status === "removed" || afterData?.removedAt || afterData?.removedByUid) {
      reasons.push("attendance_removal_changed");
    }
    if (reasons.length === 0) return null;
    const diff = pickSensitiveDiff(null, afterData, watchedFields);
    return buildChangeWatchResult({
      riskLevel: "high",
      reasonCodes: reasons,
      changedFields: diff.changedFields,
      before: diff.before,
      after: diff.after,
    });
  }

  const changedFields = getChangedFields(beforeData, afterData);
  if (changedFields.length === 0) return null;

  if (trustedActor) return null;

  const reasons = [];
  if (changedFields.some(field => CHANGE_WATCH_ATTENDANCE_IDENTITY_FIELDS.has(field))) {
    reasons.push("attendance_status_changed");
  }
  if (changedFields.some(field => field === "status" || field === "checkOutTime") && !selfActor) {
    reasons.push("attendance_status_changed");
  }
  if (changedFields.some(field => field === "removedAt" || field === "removedByUid")
    || String(afterData?.status || "") === "removed") {
    reasons.push("attendance_removal_changed");
  }
  if (reasons.length === 0) return null;

  const diff = pickSensitiveDiff(beforeData, afterData, watchedFields);
  return buildChangeWatchResult({
    riskLevel: "high",
    reasonCodes: reasons,
    changedFields: diff.changedFields,
    before: diff.before,
    after: diff.after,
  });
}

async function processChangeWatchEvent(event, collectionName, classifyChange) {
  const beforeData = event?.data?.before?.exists ? (event.data.before.data() || {}) : null;
  const afterData = event?.data?.after?.exists ? (event.data.after.data() || {}) : null;
  const changeType = getChangeType(beforeData, afterData);
  if (!changeType) return null;

  const documentPath = String(
    event?.document
      || event?.data?.after?.ref?.path
      || event?.data?.before?.ref?.path
      || "",
  ).trim();
  const documentId = documentPath ? documentPath.split("/").pop() : "";
  const actorType = normalizeChangeWatchActorType(event?.authType);
  const actorId = normalizeChangeWatchActorId(event?.authId);
  const actorRole = await getChangeWatchActorRole(actorId, actorType);
  const result = await classifyChange({
    changeType,
    beforeData,
    afterData,
    actorType,
    actorId,
    actorRole,
    documentId,
    documentPath,
    event,
  });

  if (!shouldPersistWatchLog(result)) return null;

  return writeChangeWatchEntry({
    eventId: event?.id || `${collectionName}_${documentId}_${Date.now()}`,
    collectionName,
    documentPath,
    documentId,
    changeType,
    actorType,
    actorId,
    actorRole,
    riskLevel: result.riskLevel,
    reasonCodes: result.reasonCodes,
    changedFields: result.changedFields,
    before: result.before,
    after: result.after,
  });
}

exports.autoEndStartedEvents = onSchedule(
  {
    region: "asia-east1",
    schedule: "*/5 * * * *",
    timeZone: "Asia/Taipei",
    timeoutSeconds: 60,
    // 2026-11-08：128MiB 近 48 小時 OOM 256 次（約 1／3 輪失敗、活動自動結束延遲）；改 256MiB。
    memory: "256MiB",
    maxInstances: 1,
  },
  async () => {
    const now = new Date();
    const result = await autoEndStartedEventsBatch({ now });
    console.log("[autoEndStartedEvents]", {
      now: now.toISOString(),
      scannedCount: result.scannedCount,
      updatedCount: result.updatedCount,
    });
  },
);
// 團隊預留自動釋出（2026-11-09 計畫 v2.1 批 1）：活動開始前 N 小時把未用的團隊預留歸 0，
// 照既有遞補順序補候補；計算與交易流程在 team-reservation-release.js，這裡只接線。
exports.releaseTeamReservations = onSchedule(
  {
    region: "asia-east1",
    schedule: "*/5 * * * *",
    timeZone: "Asia/Taipei",
    timeoutSeconds: 120,
    // 同輪多場百人活動要載入報名與 activityRecords 模擬，比照 adjustTeamReservation 用 512MiB。
    memory: "512MiB",
    maxInstances: 1,
  },
  createReleaseTeamReservationsHandler({
    db,
    FieldValue,
    logger,
    maskId: maskRosterId,
    parseEventStartDateInTaipei,
    isCourseLinkedEventData,
    normalizeTeamReservationSummaries,
    rebuildOccupancy,
    promoteWaitlistForAvailableSeats,
    findActivityRecordForRegistration,
    writeInboxNotification,
    adjustExpInternal,
    settleBestEffortPostCommitOps,
    formatOperationLogTime,
  }),
);
// 活動留言通知（2026-11-09 計畫 v3 批 1）：新留言通知活動管理者與管理員（站內信＋LINE），
// 收件人、合併視窗、每日上限與文案都在 event-comment-notify.js，這裡只接線。不設 retry（best-effort）。
exports.onEventCommentCreated = onDocumentCreated(
  {
    document: "events/{eventId}/comments/{commentId}",
    region: "asia-east1",
    memory: "256MiB",
    timeoutSeconds: 60,
    retry: false,
  },
  createOnEventCommentCreatedHandler({
    db,
    FieldValue,
    logger,
    enqueueLineFromServer,
    resolveLineNotificationRecipient,
    parseEventEndDateInTaipei,
    getAuthUidFromUserDoc,
    maskUid,
    moderateContent: contentModerator.moderate,
  }),
);
// 文字過濾：回覆建立時檢查；留言／回覆由作者自刪時，清掉保存的二級原文。
const CONTENT_FILTER_TRIGGER_OPTIONS = { region: "asia-east1", memory: "256MiB", timeoutSeconds: 60, retry: false };
exports.onEventReplyCreated = onDocumentCreated(
  { ...CONTENT_FILTER_TRIGGER_OPTIONS, document: "events/{eventId}/comments/{commentId}/replies/{replyId}" },
  createOnEventReplyCreatedHandler({ moderate: contentModerator.moderate }),
);
// 用 onDocumentWritten（各測試替身已有）；建立與刪除事件沒有前後兩份，handler 直接結束。
exports.onEventCommentWritten = onDocumentWritten(
  { ...CONTENT_FILTER_TRIGGER_OPTIONS, document: "events/{eventId}/comments/{commentId}" },
  createOnModeratedContentUpdatedHandler({ db, logger }),
);
exports.onEventReplyWritten = onDocumentWritten(
  { ...CONTENT_FILTER_TRIGGER_OPTIONS, document: "events/{eventId}/comments/{commentId}/replies/{replyId}" },
  createOnModeratedContentUpdatedHandler({ db, logger }),
);
// 會員資料讀取強化第二版：四欄只存 profilePrivate，根文件不再有四欄，已停用根→私密鏡像。

exports.watchUsersChanges = onDocumentWrittenWithAuthContext(
  {
    ...CHANGE_WATCH_FUNCTION_OPTIONS,
    timeoutSeconds: 60,
    memory: "256MiB",
    document: "users/{userId}",
  },
  async (event) => {
    const watchResult = await processChangeWatchEvent(event, "users", classifyUsersChange);
    const beforeData = event?.data?.before?.exists ? (event.data.before.data() || {}) : null;
    const afterData = event?.data?.after?.exists ? (event.data.after.data() || {}) : null;
    try {
      const syncResult = await syncTeamReservationSeatsForUserChange({
        userId: event?.params?.userId || "",
        beforeData,
        afterData,
      });
      if (syncResult?.updatedRegistrations || syncResult?.promoted) {
        console.log("[teamReservationMembershipSync]", {
          userId: event?.params?.userId || "",
          ...syncResult,
        });
      }
    } catch (err) {
      console.error("[teamReservationMembershipSync] failed", {
        userId: event?.params?.userId || "",
        error: err?.message || String(err),
      });
    }
    return watchResult;
  },
);

exports.watchEventsChanges = onDocumentWrittenWithAuthContext(
  {
    ...CHANGE_WATCH_FUNCTION_OPTIONS,
    memory: "256MiB",
    document: "events/{eventId}",
  },
  async (event) => {
    const watchResult = await processChangeWatchEvent(event, "events", classifyEventsChange);
    try {
      const refundResult = await refundEarlyBirdRegistrationsForCancelledEvent(event);
      if (refundResult.refundedCount > 0) {
        console.log("[earlyBirdRefund]", {
          eventId: event?.params?.eventId || "",
          ...refundResult,
        });
      }
    } catch (err) {
      console.error("[earlyBirdRefund] failed", {
        eventId: event?.params?.eventId || "",
        error: err?.message || String(err),
      });
      throw err;
    }
    return watchResult;
  },
);

exports.watchRegistrationsChanges = onDocumentWrittenWithAuthContext(
  {
    ...CHANGE_WATCH_FUNCTION_OPTIONS,
    memory: "256MiB",
    document: "events/{eventId}/registrations/{regId}",
  },
  async (event) => processChangeWatchEvent(event, "registrations", classifyRegistrationsChange),
);

exports.watchAttendanceChanges = onDocumentWrittenWithAuthContext(
  {
    ...CHANGE_WATCH_FUNCTION_OPTIONS,
    // 2026-11-08：128MiB 冷啟動載入 index.js 即貼上限，每處理 1 筆就 OOM、Pub/Sub 重送放大成數百筆 500；比照另外三支監看改 256MiB。
    memory: "256MiB",
    document: "events/{eventId}/attendanceRecords/{recordId}",
  },
  async (event) => processChangeWatchEvent(event, "attendanceRecords", classifyAttendanceChange),
);

// Phase 3 §9.2: 俱樂部名稱/圖片變更時級聯更新引用此 teamId 的賽事
exports.onTeamUpdate = onDocumentWrittenWithAuthContext(
  {
    region: "asia-east1",
    document: "teams/{teamId}",
    timeoutSeconds: 30,
    memory: "256MiB",
    cpu: "gcf_gen1",
  },
  async (event) => {
    const before = event.data?.before?.data();
    const after = event.data?.after?.data();
    if (!before || !after) return; // 刪除或建立，不處理
    const nameChanged = before.name !== after.name;
    const imageChanged = before.image !== after.image;
    if (!nameChanged && !imageChanged) return;

    const teamId = event.params.teamId;
    const updates = {};
    if (nameChanged) updates.hostTeamName = after.name || "";
    if (imageChanged) updates.hostTeamImage = after.image || "";

    // 查詢所有使用此 teamId 作為 hostTeamId 的賽事
    const tournamentsSnap = await db
      .collection("tournaments")
      .where("hostTeamId", "==", teamId)
      .get();

    if (tournamentsSnap.empty) return;

    const batch = db.batch();
    tournamentsSnap.docs.forEach((doc) => {
      batch.update(doc.ref, updates);
    });
    await batch.commit();
    console.log(`[onTeamUpdate] Updated ${tournamentsSnap.size} tournament(s) for team ${teamId}: ${JSON.stringify(updates)}`);
  },
);

exports.submitShotGameScore = onCall(
  { region: "asia-east1", timeoutSeconds: 30 },
  async (request) => {
    // 1. 登入驗證
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "必須登入才能提交分數");
    }
    const uid = request.auth.uid;
    const authProvider = String(request.auth?.token?.firebase?.sign_in_provider || "");
    if (authProvider === "anonymous") {
      throw new HttpsError("permission-denied", "匿名登入不可提交射門排行榜");
    }
    const { score, shots, streak, durationMs, displayName } = request.data || {};

    // 2. Payload 驗證
    if (!Number.isInteger(score) || score < 0 || score > 9999) {
      throw new HttpsError("invalid-argument", "score 必須為 0~9999 的整數");
    }
    if (!Number.isInteger(shots) || shots < 1) {
      throw new HttpsError("invalid-argument", "shots 必須 >= 1");
    }
    if (!Number.isFinite(durationMs) || durationMs < 5000) {
      throw new HttpsError("invalid-argument", "durationMs 必須 >= 5000");
    }
    const safeStreak =
      Number.isInteger(streak) && streak >= 0 ? streak : 0;
    const safeDurationMs = Math.round(durationMs);
    const safeDurationSec = Math.max(5, Math.round(safeDurationMs / 1000));

    // 3. 計算 period buckets（Asia/Taipei）
    const now = new Date();
    const {
      daily: dailyBucket,
      weekly: weeklyBucket,
      monthly: monthlyBucket,
    } = getTaipeiDateInfo(now);
    const bucketMap = {
      daily: dailyBucket,
      weekly: weeklyBucket,
      monthly: monthlyBucket,
    };

    // 4. 節流：同 uid（任一榜）10 秒最多 1 次
    const rankingRefs = Object.entries(bucketMap).reduce((acc, [period, bucket]) => {
      acc[period] = db
        .collection("shotGameRankings")
        .doc(bucket)
        .collection("entries")
        .doc(uid);
      return acc;
    }, {});
    const rankingSnaps = Object.fromEntries(
      await Promise.all(
        Object.entries(rankingRefs).map(async ([period, ref]) => [period, await ref.get()])
      )
    );
    for (const snap of Object.values(rankingSnaps)) {
      if (snap.exists) {
        const lastSubmitAt = snap.data().lastSubmitAt;
        if (lastSubmitAt && now.getTime() - lastSubmitAt.toMillis() < 10000) {
          throw new HttpsError("resource-exhausted", "提交過於頻繁，請稍後再試");
        }
      }
    }
    const safeDisplayName = await resolveGameDisplayName({
      uid,
      request,
      inputDisplayName: displayName,
      fallbackPrefix: "玩家",
    });

    // 5. 稽核 flags（純記錄，不阻擋正常玩家）
    const flags = [];
    if (score > 7000) flags.push("near_max_score");
    if (safeDurationMs < 8000) flags.push("fast_game");
    if (shots > 0 && score / shots > 150) flags.push("high_score_per_shot");
    if (safeStreak > 20) flags.push("high_streak");
    if (flags.length > 0) {
      console.warn("[submitShotGameScore] flags detected", { uid, score, shots, durationMs: safeDurationMs, safeStreak, flags });
    }

    // 6. 寫入原始成績（稽核用）
    const attemptRef = db
      .collection("shotGameScores")
      .doc(uid)
      .collection("attempts")
      .doc();
    await attemptRef.set({
      uid,
      displayName: safeDisplayName,
      score,
      shots,
      streak: safeStreak,
      durationMs: safeDurationMs,
      durationSec: safeDurationSec,
      createdAt: FieldValue.serverTimestamp(),
      source: "function",
      authProvider,
      flags,
    });

    // 7. 更新日/周/月榜（同分時以連進數、再以遊戲時間排序）
    const rankingUpdateResults = await Promise.all(
      Object.keys(rankingRefs).map(async (period) => {
        const rankingData = rankingSnaps[period] && rankingSnaps[period].exists
          ? (rankingSnaps[period].data() || {})
          : {};
        const existingScore = Number.isFinite(rankingData.bestScore) ? rankingData.bestScore : -1;
        const existingStreak = Number.isFinite(rankingData.bestStreak) ? rankingData.bestStreak : -1;
        const existingDurationSec =
          Number.isFinite(rankingData.bestDurationSec) && rankingData.bestDurationSec > 0
            ? rankingData.bestDurationSec
            : (
              Number.isFinite(rankingData.bestDurationMs) && rankingData.bestDurationMs > 0
                ? Math.round(rankingData.bestDurationMs / 1000)
                : Number.MAX_SAFE_INTEGER
            );
        const isNewBest = (
          score > existingScore
          || (score === existingScore && safeStreak > existingStreak)
          || (score === existingScore && safeStreak === existingStreak && safeDurationSec < existingDurationSec)
        );
        const rankingUpdate = {
          uid,
          displayName: safeDisplayName,
          authProvider,
          lastSubmitAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        };
        if (isNewBest) {
          rankingUpdate.bestScore = score;
          rankingUpdate.bestStreak = safeStreak;
          rankingUpdate.bestDurationMs = safeDurationMs;
          rankingUpdate.bestDurationSec = safeDurationSec;
          rankingUpdate.bestAt = FieldValue.serverTimestamp();
        }
        await rankingRefs[period].set(rankingUpdate, { merge: true });
        return { period, isNewBest };
      })
    );
    const isNewBestByPeriod = rankingUpdateResults.reduce((acc, item) => {
      acc[item.period] = item.isNewBest;
      return acc;
    }, {});
    const isNewBest = !!isNewBestByPeriod.daily;

    console.log("[submitShotGameScore]", {
      uid,
      score,
      streak: safeStreak,
      durationMs: safeDurationMs,
      durationSec: safeDurationSec,
      buckets: bucketMap,
      isNewBestByPeriod,
      authProvider,
    });
    return {
      success: true,
      isNewBest,
      bucket: dailyBucket,
      buckets: bucketMap,
      isNewBestByPeriod,
    };
  }
);

exports.teamShareOg = onRequest(
  { region: "asia-east1", timeoutSeconds: 15 },
  async (req, res) => {
    if (!["GET", "HEAD"].includes(req.method)) {
      res.set("Allow", "GET, HEAD");
      res.status(405).send("Method Not Allowed");
      return;
    }

    const teamId = parseTeamShareId(req);
    const encodedTeamId = encodeURIComponent(teamId || "");
    const teamShareUrl = teamId
      ? `${SHARE_SITE_ORIGIN}/team-share/${encodedTeamId}`
      : `${SHARE_SITE_ORIGIN}/team-share`;

    let team = null;
    if (teamId) {
      try {
        team = await getTeamByShareId(teamId);
      } catch (err) {
        console.error("[teamShareOg] failed to read team data:", teamId, err);
      }
    }

    const teamName = String(team?.name || "").trim();
    const hasTeam = !!teamName;
    const teamLabel = hasTeam ? `「${teamName}」俱樂部` : "俱樂部";
    const ogTitle = hasTeam
      ? `加入「${teamName}」俱樂部｜ToosterX Hub`
      : "ToosterX Hub 俱樂部邀請";
    const ogDescription = `這是在ToosterX Hub上創立的${teamLabel}，誠摯邀請您加入俱樂部，跟我們一起享受活動~`;
    const ogImage = sanitizeImageUrl(
      team?.image || team?.coverImage || team?.cover || team?.banner || team?.logo
    );
    // [備用] 舊 LIFF_ID：const LIFF_ID = "2009084941-zgn7tQOp";
    const redirectUrl = (teamId && team)
      ? `${SHARE_MINI_APP_BASE_URL}?team=${encodedTeamId}`
      : `${SHARE_SITE_ORIGIN}/`;
    // [備用] 舊 LIFF 跳轉：`https://liff.line.me/${LIFF_ID}?team=${encodedTeamId}`
    const html = buildTeamShareHtml({
      ogTitle,
      ogDescription,
      ogImage,
      ogUrl: teamShareUrl,
      redirectUrl,
    });

    res.set("Content-Type", "text/html; charset=utf-8");
    res.set("Cache-Control", "public, max-age=60, s-maxage=300");
    res.status(200).send(html);
  }
);

// ═══════════════════════════════════════════════════════════════
//  eventShareOg — 活動分享 OG 中繼頁（動態縮圖）
// ═══════════════════════════════════════════════════════════════

function setRuntimeConfigHeaders(req, res) {
  const origin = String(req.get("origin") || "").trim();
  if (
    origin === "https://toosterx.com"
    || origin === "https://www.toosterx.com"
    || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
  ) {
    res.set("Access-Control-Allow-Origin", origin);
    res.set("Vary", "Origin");
  }
  res.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type");
  res.set("Content-Type", "application/json; charset=utf-8");
  res.set("Cache-Control", "no-store, max-age=0");
  res.set("X-Robots-Tag", "noindex, nofollow, noarchive");
}

exports.runtimeConfig = onRequest(
  {
    region: "asia-east1",
    timeoutSeconds: 10,
    secrets: [GOOGLE_MAPS_BROWSER_API_KEY],
  },
  async (req, res) => {
    setRuntimeConfigHeaders(req, res);

    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }

    if (!["GET", "HEAD"].includes(req.method)) {
      res.set("Allow", "GET, HEAD, OPTIONS");
      res.status(405).send(JSON.stringify({ error: "Method Not Allowed" }));
      return;
    }

    const googleMapsBrowserApiKey = String(GOOGLE_MAPS_BROWSER_API_KEY.value() || "").trim();
    res.status(200).send(JSON.stringify({
      googleMapsBrowserApiKey,
      googleMapsVersion: "quarterly",
    }));
  }
);

function sanitizeEventImageUrl(rawUrl) {
  return sanitizeEventImageCandidate(rawUrl) || DEFAULT_EVENT_SHARE_OG_IMAGE;
}

function sanitizeEventImageCandidate(rawUrl) {
  if (typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return "";
}

function getEventSportShareOgImage(sportTag) {
  const safeSportTag = String(sportTag || "").trim().toLowerCase();
  return EVENT_SPORT_SHARE_OG_IMAGES[safeSportTag] || "";
}

function resolveEventShareOgImage(event = {}) {
  const explicitShareImage = sanitizeEventImageCandidate(
    event?.shareImageUrl || event?.shareImage || event?.ogImageUrl || event?.ogImage || event?.socialImageUrl || event?.socialImage
  );
  if (explicitShareImage) return explicitShareImage;

  const sportImage = getEventSportShareOgImage(event?.sportTag || event?.sport);
  if (sportImage) return sportImage;

  const coverImage = sanitizeEventImageCandidate(
    event?.imageVariants?.cover || event?.coverImage || event?.cover || event?.image
  );
  return coverImage || DEFAULT_EVENT_SHARE_OG_IMAGE;
}

function isOgCrawlerRequest(req) {
  const userAgent = String(req.get?.("user-agent") || req.headers?.["user-agent"] || "").trim();
  return OG_CRAWLER_USER_AGENT_RE.test(userAgent);
}

function parseEventShareId(req) {
  const rawQueryValue = req.query?.eventId;
  const queryValue = Array.isArray(rawQueryValue) ? rawQueryValue[0] : rawQueryValue;
  if (typeof queryValue === "string" && queryValue.trim()) {
    return queryValue.trim();
  }

  const parts = String(req.path || "")
    .split("/")
    .filter(Boolean);
  if (!parts.length) return "";

  const lastSegment = parts[parts.length - 1];
  try {
    return decodeURIComponent(lastSegment).trim();
  } catch (_) {
    return String(lastSegment || "").trim();
  }
}

function getEventShareUrlVersion(req) {
  const rawVersion = req?.query?.v || req?.query?.version || EVENT_SHARE_URL_VERSION;
  const versionValue = Array.isArray(rawVersion) ? rawVersion[0] : rawVersion;
  const safeVersion = String(versionValue || "")
    .trim()
    .replace(/[^0-9A-Za-z._-]/g, "")
    .slice(0, 48);
  return safeVersion || EVENT_SHARE_URL_VERSION;
}

function buildEventShareUrl(eventId, req) {
  const encodedEventId = encodeURIComponent(eventId || "");
  const baseUrl = eventId
    ? `${SHARE_SITE_ORIGIN}/event-share/${encodedEventId}`
    : `${SHARE_SITE_ORIGIN}/event-share`;
  return `${baseUrl}?v=${encodeURIComponent(getEventShareUrlVersion(req))}`;
}

const INLINE_SCRIPT_UNSAFE_CHAR_RE = new RegExp(`[<>&${String.fromCharCode(0x2028, 0x2029)}]`, "g");

// 放進 <script> 的值一律 JSON.stringify，再把 < > & 與 U+2028／U+2029 改成 \uXXXX，
// 讓 "</script>" 之類的內容無法提前結束腳本。
function toInlineScriptJson(value) {
  return JSON.stringify(String(value ?? "")).replace(
    INLINE_SCRIPT_UNSAFE_CHAR_RE,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`
  );
}

function classifyEventShareUserAgent(userAgent, isCrawler) {
  if (isCrawler) return "crawler";
  return EVENT_SHARE_LINE_USER_AGENT_RE.test(String(userAgent || "")) ? "line" : "other";
}

function shouldLogEventShareUserAgent(nowMs = Date.now()) {
  return Number.isFinite(EVENT_SHARE_UA_LOG_UNTIL_MS) && nowMs < EVENT_SHARE_UA_LOG_UNTIL_MS;
}

function logEventShareUserAgentSample(req, isCrawler, nowMs = Date.now()) {
  if (!shouldLogEventShareUserAgent(nowMs)) return;
  const userAgent = String(req.get?.("user-agent") || req.headers?.["user-agent"] || "").trim();
  console.log("[eventShareOg] ua-sample", {
    kind: classifyEventShareUserAgent(userAgent, isCrawler),
    ua: userAgent.slice(0, 120),
  });
}

// SC-2 乙案：爬蟲頁與查無活動的真人頁維持原樣；活動存在時，真人頁對 LINE 內外一律回同一份 HTML，
// 由頁面內腳本判斷 LINE App 內 → Mini App，其他瀏覽器、判斷錯誤 → 網頁版，<noscript> → 網頁版；一律 location.replace。
function buildEventShareHtml({ ogTitle, ogDescription, ogImage, ogUrl, redirectUrl, miniAppUrl = "", shouldRedirect = true }) {
  const escapedTitle = escapeHtml(ogTitle);
  const escapedDescription = escapeHtml(ogDescription);
  const escapedImage = escapeHtml(ogImage);
  const escapedOgUrl = escapeHtml(ogUrl);
  const escapedRedirectUrl = escapeHtml(redirectUrl);
  const scriptRedirectUrl = toInlineScriptJson(redirectUrl);
  const splitByLine = shouldRedirect && !!miniAppUrl;
  const lineSplitScript = splitByLine
    ? `  <script>
    (function () {
      var webUrl = ${scriptRedirectUrl};
      try {
        location.replace(${EVENT_SHARE_LINE_USER_AGENT_RE}.test(navigator.userAgent || "") ? ${toInlineScriptJson(miniAppUrl)} : webUrl);
      } catch (e) {
        location.replace(webUrl);
      }
    })();
  </script>\n`
    : "";
  const redirectMeta = !shouldRedirect
    ? ""
    : splitByLine
      ? `  <noscript><meta http-equiv="refresh" content="0;url=${escapedRedirectUrl}"></noscript>\n`
      : `  <meta http-equiv="refresh" content="0;url=${escapedRedirectUrl}">\n`;
  const redirectScript = !shouldRedirect
    ? `  <main aria-hidden="true" hidden></main>\n`
    : splitByLine
      ? ""
      : `  <script>\n    location.replace(${scriptRedirectUrl});\n  </script>\n`;

  return `<!doctype html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8">
${lineSplitScript}  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escapedTitle}</title>
  <meta property="og:title" content="${escapedTitle}">
  <meta property="og:description" content="${escapedDescription}">
  <meta property="og:image" content="${escapedImage}">
  <meta property="og:url" content="${escapedOgUrl}">
  <meta property="og:type" content="website">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escapedTitle}">
  <meta name="twitter:description" content="${escapedDescription}">
  <meta name="twitter:image" content="${escapedImage}">
  <meta name="robots" content="noindex,nofollow">
${redirectMeta.trimEnd()}
</head>
<body>
${redirectScript.trimEnd()}
</body>
</html>`;
}

async function getEventById(eventId) {
  if (!eventId) return null;
  // 用 id 欄位查詢，因 eventId 是邏輯 ID 非 Firestore doc ID
  const eventDoc = await getEventDocByPublicId(eventId);
  if (eventDoc) return eventDoc.data() || {};
  return null;
}

// ═══════════════════════════════════════════════════════════════
//  trackPageView — 獨立靜態頁瀏覽數計數（roles / manual 等）
//  每次訪問 +1、不做身分驗證（"不需要太嚴謹"）、CORS 開放公用
//  首次訪問會 seed 初始值（如 roles 從 500 起算）
// ═══════════════════════════════════════════════════════════════
const PAGE_VIEW_SEEDS = Object.freeze({
  roles: 500,
});
const PAGE_VIEW_ID_RE = /^[a-z0-9_-]{1,32}$/;

exports.trackPageView = onRequest(
  { region: "asia-east1", timeoutSeconds: 10, cors: true },
  async (req, res) => {
    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }
    if (!["POST", "GET"].includes(req.method)) {
      res.set("Allow", "GET, POST, OPTIONS");
      res.status(405).json({ error: "Method Not Allowed" });
      return;
    }
    try {
      const rawPage = (req.body && req.body.page)
        || (req.query && req.query.page)
        || "";
      const page = String(rawPage).trim().toLowerCase();
      if (!page || !PAGE_VIEW_ID_RE.test(page)) {
        res.status(400).json({ error: "Invalid page id" });
        return;
      }
      const ref = db.collection("siteStats").doc(`pageView_${page}`);
      const newCount = await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) {
          const seed = PAGE_VIEW_SEEDS[page] || 0;
          const count = seed + 1;
          tx.set(ref, {
            count,
            page,
            seedValue: seed,
            createdAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });
          return count;
        }
        const count = Number(snap.data().count || 0) + 1;
        tx.update(ref, {
          count,
          updatedAt: FieldValue.serverTimestamp(),
        });
        return count;
      });
      res.status(200).json({ count: newCount });
    } catch (err) {
      console.error("[trackPageView]", err);
      res.status(500).json({ error: "Internal error" });
    }
  }
);

exports.eventShareOg = onRequest(
  { region: "asia-east1", timeoutSeconds: 15 },
  async (req, res) => {
    if (!["GET", "HEAD"].includes(req.method)) {
      res.set("Allow", "GET, HEAD");
      res.status(405).send("Method Not Allowed");
      return;
    }

    const eventId = parseEventShareId(req);
    const encodedEventId = encodeURIComponent(eventId || "");
    const eventShareUrl = buildEventShareUrl(eventId, req);

    let event = null;
    if (eventId) {
      try {
        event = await getEventById(eventId);
      } catch (err) {
        console.error("[eventShareOg] failed to read event data:", eventId, err);
      }
    }

    const eventTitle = String(event?.title || "").trim();
    const hasEvent = !!eventTitle;
    const ogTitle = hasEvent
      ? `${eventTitle}｜ToosterX Hub`
      : "ToosterX Hub 活動";
    const descParts = [];
    if (event?.date) descParts.push(event.date);
    if (event?.location) descParts.push(event.location);
    // 已有人數（presetCount）只供顯示：0～999 的整數才算，分子分母都加；其他值當 0，輸出與沒有此欄時相同。
    const rawPreset = event?.presetCount;
    const presetCount = Number.isInteger(rawPreset) && rawPreset > 0 && rawPreset <= 999 ? rawPreset : 0;
    if (event?.max && presetCount > 0) {
      descParts.push(`${(Number(event.current) || 0) + presetCount}/${(Number(event.max) || 0) + presetCount} 人`);
    } else if (event?.max) {
      descParts.push(`${event.current || 0}/${event.max} 人`);
    }
    const ogDescription = descParts.length > 0
      ? descParts.join(" · ")
      : "在 ToosterX Hub 上瀏覽並報名運動活動";
    const ogImage = resolveEventShareOgImage(event);
    const redirectUrl = (eventId && event)
      ? `${SHARE_SITE_ORIGIN}/events/${encodedEventId}`
      : `${SHARE_SITE_ORIGIN}/`;
    // Mini App 目標只在活動存在時給；查無活動沿用原行為（真人到首頁、不跳 Mini App）。
    const miniAppUrl = (eventId && event)
      ? `${SHARE_MINI_APP_BASE_URL}?event=${encodedEventId}`
      : "";
    const shouldRedirect = !isOgCrawlerRequest(req);
    logEventShareUserAgentSample(req, !shouldRedirect);
    const html = buildEventShareHtml({
      ogTitle,
      ogDescription,
      ogImage,
      ogUrl: eventShareUrl,
      redirectUrl,
      miniAppUrl,
      shouldRedirect,
    });

    res.set("Content-Type", "text/html; charset=utf-8");
    res.set("Cache-Control", "public, max-age=60, s-maxage=300");
    res.status(200).send(html);
  }
);

// ═══════════════════════════════════════════════════════════════
//  submitKickGameScore — 開球王分數提交（距離排行）
// ═══════════════════════════════════════════════════════════════
exports.submitKickGameScore = onCall(
  { region: "asia-east1", timeoutSeconds: 30 },
  async (request) => {
    // 1. 登入驗證
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "必須登入才能提交分數");
    }
    const uid = request.auth.uid;
    const authProvider = String(request.auth?.token?.firebase?.sign_in_provider || "");
    if (authProvider === "anonymous") {
      throw new HttpsError("permission-denied", "匿名登入不可提交開球排行榜");
    }
    const { distance, maxSpeed, kicks, durationMs, displayName } = request.data || {};

    // 2. Payload 驗證
    if (!Number.isFinite(distance) || distance < 0 || distance > 99999) {
      throw new HttpsError("invalid-argument", "distance 必須為 0~99999 的數字");
    }
    if (!Number.isFinite(maxSpeed) || maxSpeed < 0) {
      throw new HttpsError("invalid-argument", "maxSpeed 必須 >= 0");
    }
    if (!Number.isInteger(kicks) || kicks < 1) {
      throw new HttpsError("invalid-argument", "kicks 必須 >= 1");
    }
    if (!Number.isFinite(durationMs) || durationMs < 3000) {
      throw new HttpsError("invalid-argument", "durationMs 必須 >= 3000");
    }
    const safeMaxSpeed = Math.round(maxSpeed * 100) / 100;
    const safeDistance = Math.round(distance * 100) / 100;
    const safeDurationMs = Math.round(durationMs);
    const safeDurationSec = Math.max(3, Math.round(safeDurationMs / 1000));

    // 3. 計算 period buckets（Asia/Taipei）
    const now = new Date();
    const {
      daily: dailyBucket,
      weekly: weeklyBucket,
      monthly: monthlyBucket,
    } = getTaipeiDateInfo(now);
    const bucketMap = {
      daily: dailyBucket,
      weekly: weeklyBucket,
      monthly: monthlyBucket,
    };

    // 4. 節流：同 uid（任一榜）10 秒最多 1 次
    const rankingRefs = Object.entries(bucketMap).reduce((acc, [period, bucket]) => {
      acc[period] = db
        .collection("kickGameRankings")
        .doc(bucket)
        .collection("entries")
        .doc(uid);
      return acc;
    }, {});
    const rankingSnaps = Object.fromEntries(
      await Promise.all(
        Object.entries(rankingRefs).map(async ([period, ref]) => [period, await ref.get()])
      )
    );
    for (const snap of Object.values(rankingSnaps)) {
      if (snap.exists) {
        const lastSubmitAt = snap.data().lastSubmitAt;
        if (lastSubmitAt && now.getTime() - lastSubmitAt.toMillis() < 10000) {
          throw new HttpsError("resource-exhausted", "提交過於頻繁，請稍後再試");
        }
      }
    }

    // 5. 稽核 flags — 超出物理合理值直接拒絕
    const safeDisplayName = await resolveGameDisplayName({
      uid,
      request,
      inputDisplayName: displayName,
      fallbackPrefix: "玩家",
    });
    const flags = [];
    if (safeDistance > 500) flags.push("extreme_distance");
    if (safeDurationMs < 5000) flags.push("fast_game");
    if (safeMaxSpeed > 250) flags.push("extreme_speed");
    // 交叉驗證：低速不可能遠距
    if (safeDistance > 80 && safeMaxSpeed < 60) flags.push("distance_speed_mismatch");
    if (flags.length > 0) {
      console.warn("[submitKickGameScore] rejected — flags detected", { uid, distance: safeDistance, maxSpeed: safeMaxSpeed, kicks, durationMs: safeDurationMs, flags });
      throw new HttpsError("invalid-argument", "成績數據異常，提交被拒絕");
    }

    // 6. 寫入原始成績（稽核用）
    const attemptRef = db
      .collection("kickGameScores")
      .doc(uid)
      .collection("attempts")
      .doc();
    await attemptRef.set({
      uid,
      displayName: safeDisplayName,
      distance: safeDistance,
      maxSpeed: safeMaxSpeed,
      kicks,
      durationMs: safeDurationMs,
      durationSec: safeDurationSec,
      createdAt: FieldValue.serverTimestamp(),
      source: "function",
      authProvider,
      flags,
    });

    // 7. 更新日/周/月榜（距離優先，同距離以球速排，再以時間排）
    const rankingUpdateResults = await Promise.all(
      Object.keys(rankingRefs).map(async (period) => {
        const rankingData = rankingSnaps[period] && rankingSnaps[period].exists
          ? (rankingSnaps[period].data() || {})
          : {};
        const existingDistance = Number.isFinite(rankingData.bestDistance) ? rankingData.bestDistance : -1;
        const existingMaxSpeed = Number.isFinite(rankingData.bestMaxSpeed) ? rankingData.bestMaxSpeed : -1;
        const existingDurationSec =
          Number.isFinite(rankingData.bestDurationSec) && rankingData.bestDurationSec > 0
            ? rankingData.bestDurationSec
            : (
              Number.isFinite(rankingData.bestDurationMs) && rankingData.bestDurationMs > 0
                ? Math.round(rankingData.bestDurationMs / 1000)
                : Number.MAX_SAFE_INTEGER
            );
        const isNewBest = (
          safeDistance > existingDistance
          || (safeDistance === existingDistance && safeMaxSpeed > existingMaxSpeed)
          || (safeDistance === existingDistance && safeMaxSpeed === existingMaxSpeed && safeDurationSec < existingDurationSec)
        );
        const rankingUpdate = {
          uid,
          displayName: safeDisplayName,
          authProvider,
          lastSubmitAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        };
        if (isNewBest) {
          rankingUpdate.bestDistance = safeDistance;
          rankingUpdate.bestMaxSpeed = safeMaxSpeed;
          rankingUpdate.bestDurationMs = safeDurationMs;
          rankingUpdate.bestDurationSec = safeDurationSec;
          rankingUpdate.bestAt = FieldValue.serverTimestamp();
        }
        await rankingRefs[period].set(rankingUpdate, { merge: true });
        return { period, isNewBest };
      })
    );
    const isNewBestByPeriod = rankingUpdateResults.reduce((acc, item) => {
      acc[item.period] = item.isNewBest;
      return acc;
    }, {});
    const isNewBest = !!isNewBestByPeriod.daily;

    console.log("[submitKickGameScore]", {
      uid,
      distance: safeDistance,
      maxSpeed: safeMaxSpeed,
      kicks,
      durationMs: safeDurationMs,
      durationSec: safeDurationSec,
      buckets: bucketMap,
      isNewBestByPeriod,
      authProvider,
    });
    return {
      success: true,
      isNewBest,
      bucket: dailyBucket,
      buckets: bucketMap,
      isNewBestByPeriod,
    };
  }
);

// ═══════════════════════════════════════════════════════════════
//  fetchSportsNews — 定時抓取中文體育新聞（每 6 小時）
// ═══════════════════════════════════════════════════════════════

const SPORT_TAG_KEYWORDS = {
  football: [
    "足球", "世足", "世界盃", "英超", "西甲", "德甲", "義甲", "法甲", "歐冠", "歐聯", "歐霸",
    "FIFA", "soccer", "HFL", "MLS", "中超", "J聯盟", "K聯賽",
    "曼城", "曼聯", "利物浦", "切爾西", "兵工廠", "熱刺",
    "巴薩", "皇馬", "馬競", "拜仁", "多特蒙德",
    "AC米蘭", "國際米蘭", "尤文", "巴黎聖日耳曼", "PSG",
    "梅西", "哈蘭德", "姆巴佩", "薩拉赫", "C羅", "內馬爾", "維尼修斯",
    "中華男足", "中華女足", "台灣男足", "台灣女足", "國家隊",
    "世界盃資格賽", "亞洲盃", "美洲盃", "非洲盃", "歐洲盃",
    "阿根廷", "巴西", "法國", "英格蘭", "德國", "西班牙", "葡萄牙", "荷蘭", "義大利", "日本足球",
  ],
  basketball: ["籃球", "NBA", "CBA", "PLG", "T1"],
  escape_room: ["密室逃脫", "逃脫遊戲", "實境解謎", "解謎", "escape room"],
  esports: ["電玩電競", "電競", "電子競技", "esports", "e-sports", "gaming"],
  baseball_softball: ["棒球", "壘球", "MLB", "中職", "CPBL", "大聯盟"],
  volleyball: ["排球"],
  table_tennis: ["桌球", "乒乓"],
  tennis: ["網球", "ATP", "WTA"],
  badminton: ["羽球", "羽毛球"],
  running: ["馬拉松", "路跑", "田徑"],
  cycling: ["自行車", "單車", "環法"],
  martial_arts: ["格鬥", "拳擊", "UFC", "MMA", "柔道", "跆拳"],
  yoga: ["瑜伽"],
  hiking: ["登山"],
  dodgeball: ["躲避球", "美式躲避球", "dodgeball"],
};

function matchSportTag(title, description) {
  const text = (title || "") + " " + (description || "");
  for (const [tag, keywords] of Object.entries(SPORT_TAG_KEYWORDS)) {
    for (const kw of keywords) {
      if (text.includes(kw)) return tag;
    }
  }
  return "general";
}

exports.fetchSportsNews = onSchedule(
  {
    region: "asia-east1",
    schedule: "0 */6 * * *",
    timeZone: "Asia/Taipei",
    timeoutSeconds: 120,
    memory: "256MiB",
    maxInstances: 1,
    secrets: [NEWS_API_KEY],
  },
  async () => {
    const apiKey = NEWS_API_KEY.value();
    if (!apiKey) {
      console.error("[fetchSportsNews] NEWS_API_KEY not set");
      return;
    }

    // 繁體中文優先：限定台灣 / 香港來源
    const baseUrl = `https://newsdata.io/api/1/latest?language=zh&category=sports&country=tw,hk&apikey=${apiKey}`;
    // 足球專用查詢（確保每次都有足球新聞，含球星與俱樂部）
    const footballUrl = `https://newsdata.io/api/1/latest?language=zh&category=sports&country=tw,hk&q=${encodeURIComponent("足球 OR 英超 OR 歐冠 OR 世足 OR FIFA OR 西甲 OR 德甲 OR 義甲 OR 法甲 OR 梅西 OR 乌克兰 OR 曼城 OR 利物浦 OR 巴薩 OR 皇馬 OR 拜仁")}&apikey=${apiKey}`;

    const fetchJson = (fetchUrl) =>
      new Promise((resolve, reject) => {
        https.get(fetchUrl, (res) => {
          let data = "";
          res.on("data", (chunk) => { data += chunk; });
          res.on("end", () => {
            try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
          });
          res.on("error", reject);
        }).on("error", reject);
      });

    // 並行抓兩批：足球專用 + 一般體育
    let footballResponse, generalResponse;
    try {
      [footballResponse, generalResponse] = await Promise.all([
        fetchJson(footballUrl).catch(() => ({ status: "error", results: [] })),
        fetchJson(baseUrl),
      ]);
    } catch (err) {
      console.error("[fetchSportsNews] API request failed:", err.message);
      return;
    }

    if (generalResponse.status !== "success" || !Array.isArray(generalResponse.results)) {
      console.warn("[fetchSportsNews] API returned no results:", generalResponse.status);
      return;
    }

    function toArticle(item) {
      return {
        title: (item.title || "").trim(),
        description: (item.description || "").trim().slice(0, 200),
        url: item.link,
        imageUrl: item.image_url || "",
        source: (item.source_name || item.source_id || "").trim(),
        publishedAt: item.pubDate ? new Date(item.pubDate) : new Date(),
        sportTag: matchSportTag(item.title, item.description),
        fetchedAt: new Date(),
        language: "zh",
      };
    }

    // 足球關鍵字（用於客戶端二次過濾，確保排前面的真的是足球）
    const FOOTBALL_VERIFY = [
      "足球", "世足", "世界盃", "英超", "西甲", "德甲", "義甲", "法甲",
      "歐冠", "歐聯", "歐霸", "亞足聯", "亞洲盃女足", "FIFA",
      "進球", "射門", "門將", "前鋒", "後衛", "中場",
      "HFL", "MLS", "中超", "J聯盟", "K聯賽",
      // 俱樂部
      "曼城", "曼聯", "利物浦", "切爾西", "兵工廠", "熱刺",
      "巴薩", "皇馬", "馬競", "拜仁", "多特蒙德",
      "AC米蘭", "國際米蘭", "尤文", "巴黎聖日耳曼", "PSG",
      // 球星
      "梅西", "哈蘭德", "姆巴佩", "薩拉赫",
      "C羅", "內馬爾", "貝林厄姆", "維尼修斯",
      // 國家隊
      "中華男足", "中華女足", "台灣男足", "台灣女足", "國家隊",
      "世界盃資格賽", "亞洲盃", "美洲盃", "非洲盃", "歐洲盃",
      "阿根廷", "巴西", "法國", "英格蘭", "德國", "西班牙", "葡萄牙", "荷蘭", "義大利",
    ];
    function isActuallyFootball(item) {
      const text = (item.title || "") + " " + (item.description || "");
      return FOOTBALL_VERIFY.some((kw) => text.includes(kw));
    }

    // 合併兩批結果，去重
    const allItems = [...(footballResponse.results || []), ...(generalResponse.results || [])]
      .filter((i) => i.title && i.link);
    const seen = new Set();
    const unique = [];
    for (const item of allItems) {
      if (!seen.has(item.link)) { seen.add(item.link); unique.push(item); }
    }

    // 足球新聞排前，其他體育補後
    const fbFirst = unique.filter(isActuallyFootball);
    const others = unique.filter((i) => !isActuallyFootball(i));
    const sorted = [...fbFirst, ...others];

    const articles = sorted.slice(0, 8).map(toArticle);
    console.log(`[fetchSportsNews] unique: ${unique.length}, football: ${fbFirst.length}, final: ${articles.length}`);

    if (articles.length === 0) {
      console.warn("[fetchSportsNews] No valid articles after filtering");
      return;
    }

    // Clear old articles and write new batch
    const batchOp = db.batch();
    const collRef = db.collection("newsArticles");
    const oldDocs = await collRef.get();
    oldDocs.forEach((doc) => batchOp.delete(doc.ref));

    articles.forEach((article) => {
      const docRef = collRef.doc();
      batchOp.set(docRef, article);
    });

    await batchOp.commit();
    console.log(`[fetchSportsNews] Wrote ${articles.length} articles`);
  }
);

// ─── UID 欄位遷移 ───────────────────────────────────────────────
// 修正 attendanceRecords / activityRecords 中 uid 為 displayName 的歷史資料
// 刪除帳號去識別過的文件（uid 已換成 anon_ 匿名值）一律略過，不用名字回查 uid（顧問 §3.1808 第 3 題）。
// 去識別一定同時換 uid，所以只認匿名值；不拿固定顯示名做比較（顧問 §3.1762）。
function isAccountDeletionDeidentifiedRecord(data = {}) {
  return String(data.uid || "").trim().startsWith(ACCOUNT_DELETION_ANON_PREFIX);
}

exports.migrateUidFields = onCall(
  {
    region: "asia-east1",
    timeoutSeconds: 540,
    memory: "512MiB",
    maxInstances: 1,
    secrets: [DATA_SYNC_SETTINGS_PASSWORD],
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }

    const access = await getCallerAccessContext(request);
    if (!access.isSuperAdmin) {
      throw new HttpsError("permission-denied", "Only super_admin can run UID migration");
    }
    assertDataSyncSettingsPassword(request);

    const { dryRun: rawDryRun = true, collection = "both" } = request.data || {};
    // 嚴格型別：只有 boolean false 才執行寫入，"false" 字串視為 dry-run
    const dryRun = rawDryRun !== false;
    if (!["attendanceRecords", "activityRecords", "both"].includes(collection)) {
      throw new HttpsError("invalid-argument", "collection must be attendanceRecords, activityRecords, or both");
    }

    console.log(`[migrateUidFields] start — dryRun=${dryRun}, collection=${collection}, caller=${request.auth.uid}`);

    // Step 1: 載入所有用戶，建立映射表
    const usersSnap = await db.collection("users").get();
    const validUids = new Set();
    const nameToUid = new Map();
    const duplicateNames = new Set();

    usersSnap.docs.forEach((doc) => {
      const data = doc.data() || {};
      const uid = String(data.uid || data.lineUserId || doc.id || "").trim();
      if (!uid) return;
      validUids.add(uid);
      if (data.lineUserId) validUids.add(String(data.lineUserId).trim());
      // doc.id 也加入合法 UID，避免用 Firestore 文件 ID 作為 uid 的記錄被誤判
      if (doc.id && doc.id !== uid) validUids.add(doc.id);

      [data.displayName, data.name].forEach((n) => {
        const name = String(n || "").trim();
        if (!name || name === uid) return;
        if (nameToUid.has(name) && nameToUid.get(name) !== uid) {
          duplicateNames.add(name);
        }
        // 優先使用有 lineUserId 的用戶
        if (!nameToUid.has(name) || data.lineUserId) {
          nameToUid.set(name, uid);
        }
      });
    });

    console.log(`[migrateUidFields] users=${usersSnap.size}, validUids=${validUids.size}, nameMap=${nameToUid.size}, duplicateNames=${duplicateNames.size}`);

    // Step 2: 載入 registrations 用於同名用戶交叉比對
    const regsSnap = await db.collection("registrations").get();
    const regsByEventAndName = new Map(); // "eventId::userName" → userId
    regsSnap.docs.forEach((doc) => {
      const data = doc.data() || {};
      const userId = String(data.userId || "").trim();
      const eventId = String(data.eventId || "").trim();
      const userName = String(data.userName || "").trim();
      if (userId && eventId && userName) {
        regsByEventAndName.set(`${eventId}::${userName}`, userId);
      }
    });

    // Step 3: 掃描並修正目標集合
    const collections = [];
    if (collection === "attendanceRecords" || collection === "both") {
      collections.push("attendanceRecords");
    }
    if (collection === "activityRecords" || collection === "both") {
      collections.push("activityRecords");
    }

    const result = {
      success: true,
      dryRun,
      collections: {},
      totalFixed: 0,
      totalUnmapped: 0,
      totalSkipped: 0,
      duplicateNames: Array.from(duplicateNames).slice(0, 20),
    };

    for (const colName of collections) {
      const colSnap = await db.collection(colName).get();
      const colResult = {
        total: colSnap.size,
        alreadyCorrect: 0,
        deidentifiedSkipped: 0,
        fixed: 0,
        unmapped: 0,
        fixedSamples: [],
        unmappedSamples: [],
      };

      const changes = []; // { docId, oldUid, newUid }

      for (const doc of colSnap.docs) {
        const data = doc.data() || {};
        const uid = String(data.uid || "").trim();
        if (!uid) continue;

        if (isAccountDeletionDeidentifiedRecord(data)) {
          colResult.deidentifiedSkipped++;
          continue;
        }

        // 已經是合法 UID → 跳過
        if (validUids.has(uid)) {
          colResult.alreadyCorrect++;
          continue;
        }

        // 嘗試用 nameToUid 映射
        let resolvedUid = nameToUid.get(uid) || null;

        // 同名用戶衝突：交叉比對 registrations，若比對失敗則標記為無法映射（避免寫入錯誤 UID）
        if (resolvedUid && duplicateNames.has(uid)) {
          const eventId = String(data.eventId || "").trim();
          const regKey = `${eventId}::${uid}`;
          const regUid = regsByEventAndName.get(regKey);
          if (regUid && validUids.has(regUid)) {
            resolvedUid = regUid;
          } else {
            resolvedUid = null; // 無法確定是哪位同名用戶，寧可不改
          }
        }

        // 二次查詢：用 doc.userName 欄位
        if (!resolvedUid) {
          const userName = String(data.userName || "").trim();
          if (userName && userName !== uid) {
            resolvedUid = nameToUid.get(userName) || null;
            // 同名衝突也做交叉比對，比對失敗則標記為無法映射
            if (resolvedUid && duplicateNames.has(userName)) {
              const eventId = String(data.eventId || "").trim();
              const regKey = `${eventId}::${userName}`;
              const regUid = regsByEventAndName.get(regKey);
              if (regUid && validUids.has(regUid)) {
                resolvedUid = regUid;
              } else {
                resolvedUid = null; // 無法確定是哪位同名用戶，寧可不改
              }
            }
          }
        }

        if (resolvedUid) {
          changes.push({ docId: doc.id, oldUid: uid, newUid: resolvedUid });
          colResult.fixed++;
          if (colResult.fixedSamples.length < 10) {
            colResult.fixedSamples.push({
              docId: doc.id,
              oldUid: uid,
              newUid: resolvedUid,
              eventId: data.eventId || "?",
              userName: data.userName || "?",
            });
          }
        } else {
          colResult.unmapped++;
          if (colResult.unmappedSamples.length < 10) {
            colResult.unmappedSamples.push({
              docId: doc.id,
              uid,
              eventId: data.eventId || "?",
              userName: data.userName || "?",
            });
          }
        }
      }

      // 實際寫入（非 dry-run）
      if (!dryRun && changes.length > 0) {
        // 備份：按 1000 筆分片
        const timestamp = Date.now();
        for (let s = 0; s < changes.length; s += 1000) {
          const slice = changes.slice(s, s + 1000);
          const backupDocId = `${colName}_${timestamp}_${Math.floor(s / 1000)}`;
          await db.collection("_migrationBackups").doc(backupDocId).set({
            collection: colName,
            timestamp,
            callerUid: request.auth.uid,
            startIndex: s,
            count: slice.length,
            changes: slice,
          });
        }

        // 批次更新：每 400 筆一個 batch
        for (let s = 0; s < changes.length; s += 400) {
          const chunk = changes.slice(s, s + 400);
          const batch = db.batch();
          chunk.forEach((c) => {
            batch.update(db.collection(colName).doc(c.docId), { uid: c.newUid });
          });
          await batch.commit();
        }

        console.log(`[migrateUidFields] ${colName}: fixed ${changes.length} docs`);
      }

      result.collections[colName] = colResult;
      result.totalFixed += colResult.fixed;
      result.totalUnmapped += colResult.unmapped;
      result.totalSkipped += colResult.alreadyCorrect;
    }

    // 寫操作日誌（非 dry-run）
    if (!dryRun && result.totalFixed > 0) {
      const callerUser = await findUserDocByUidOrLineUserId(request.auth.uid);
      const callerName = callerUser?.data?.displayName || callerUser?.data?.name || request.auth.uid;
      await writeOperationLog({
        operator: callerName,
        type: "uid_migration",
        typeName: "UID 欄位修正",
        content: `修正 ${result.totalFixed} 筆記錄的 uid 欄位（displayName → LINE userId），無法映射 ${result.totalUnmapped} 筆`,
      });
    }

    console.log(`[migrateUidFields] done — fixed=${result.totalFixed}, unmapped=${result.totalUnmapped}, skipped=${result.totalSkipped}`);
    return result;
  }
);

// migrateToSubcollections（頂層三集合整份覆寫到活動子集合）2026-12-15 下架：會把已去識別的子集合文件
// 覆寫回舊內容；兩站都沒有呼叫端（顧問 §3.1808 第 3 題）。不要加回。
// backfillAutoExp（回推補發歷史 Auto-EXP）2026-12-14 下架：它讀整個 expLogs 判斷「是否發過」，
// 紀錄滿 180 天刪除後會重複發 EXP；新站沒有呼叫端、經驗值已停發（顧問 §3.1732 條件 3）。不要加回。

// ═══════════════════════════════════════════════════════════════════════
//  Wave 1 — 報名流程原子化 (Cloud Functions Migration)
// ═══════════════════════════════════════════════════════════════════════

function registrationUniqueKey(reg = {}) {
  const courseKey = getCourseLinkedRegistrationKey(reg);
  if (courseKey) return courseKey;
  const userId = String(reg.userId || "").trim();
  if (reg.participantType === "companion") {
    return `${userId}_companion_${String(reg.companionId || "").trim()}`;
  }
  return `${userId}_self`;
}

function registrationLockId(reg = {}) {
  const encode = (value) => encodeURIComponent(String(value || "").trim() || "_");
  const courseKey = getCourseLinkedRegistrationKey(reg);
  if (courseKey) return `course_${encode(reg.courseStudentId)}`;
  if (reg.participantType === "companion") {
    return `companion_${encode(reg.userId)}_${encode(reg.companionId)}`;
  }
  return `self_${encode(reg.userId)}`;
}

function dedupeRegistrations(registrations = []) {
  const seen = new Set();
  return (Array.isArray(registrations) ? registrations : []).filter((reg) => {
    const key = registrationUniqueKey(reg);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function countUniqueConfirmedRegistrations(registrations = []) {
  return dedupeRegistrations(
    (Array.isArray(registrations) ? registrations : []).filter((reg) => reg.status === "confirmed")
  ).length;
}

function normalizeTeamReservationSummaries(eventOrSummaries = {}) {
  const raw = Array.isArray(eventOrSummaries)
    ? eventOrSummaries
    : (Array.isArray(eventOrSummaries?.teamReservationSummaries) ? eventOrSummaries.teamReservationSummaries : []);
  const seen = new Set();
  return raw.map((item) => {
    const teamId = String(item?.teamId || item?.id || "").trim();
    if (!teamId || seen.has(teamId)) return null;
    seen.add(teamId);
    const reservedRaw = Number(item?.reservedSlots || item?.slots || 0);
    const usedRaw = Number(item?.usedSlots || 0);
    const reservedSlots = Number.isFinite(reservedRaw) ? Math.max(0, Math.trunc(reservedRaw)) : 0;
    const usedSlots = Number.isFinite(usedRaw) ? Math.max(0, Math.trunc(usedRaw)) : 0;
    return {
      teamId,
      teamName: String(item?.teamName || item?.name || teamId).trim(),
      reservedSlots,
      usedSlots,
      remainingSlots: Math.max(0, reservedSlots - usedSlots),
      occupiedSlots: Math.max(reservedSlots, usedSlots),
      updatedAt: item?.updatedAt || null,
      updatedByUid: item?.updatedByUid || null,
      updatedByName: item?.updatedByName || null,
    };
  }).filter(Boolean);
}

async function loadTeamReservationTeamsForTransaction(transaction, teamIds = []) {
  const teams = [];
  const seen = new Set();
  for (const rawTeamId of (Array.isArray(teamIds) ? teamIds : [])) {
    const teamId = String(rawTeamId || "").trim();
    if (!teamId || seen.has(teamId)) continue;
    seen.add(teamId);

    const directSnap = await transaction.get(db.collection("teams").doc(teamId));
    if (directSnap.exists) {
      const data = directSnap.data() || {};
      teams.push({ ...data, id: data.id || directSnap.id, _docId: directSnap.id, docId: directSnap.id });
      continue;
    }

    const querySnap = await transaction.get(
      db.collection("teams").where("id", "==", teamId).limit(1)
    );
    if (!querySnap.empty) {
      const doc = querySnap.docs[0];
      const data = doc.data() || {};
      teams.push({ ...data, id: data.id || doc.id, _docId: doc.id, docId: doc.id });
    }
  }
  return teams;
}

function registrationTeamReservationTeamId(reg = {}) {
  return String(reg.teamReservationTeamId || reg.teamReservationId || "").trim();
}

function findTeamReservationForUser(eventData = {}, userData = {}, staffTeams = []) {
  const userTeamIds = getUserTeamIdSetFromData(userData, staffTeams);
  if (!userTeamIds.size) return null;
  const summaries = normalizeTeamReservationSummaries(eventData)
    .filter((item) => item.reservedSlots > 0 || item.usedSlots > 0);
  const preferredTeamId = String(userData?.preferredTeamReservationTeamId || "").trim();
  if (preferredTeamId) {
    if (!userTeamIds.has(preferredTeamId)) {
      throw teamReservationSelectionError("TEAM_RESERVATION_TEAM_DENIED");
    }
    const selected = summaries.find((item) => item.teamId === preferredTeamId);
    if (selected) return selected;
    throw teamReservationSelectionError("TEAM_RESERVATION_TEAM_NOT_AVAILABLE");
  }
  return summaries.find((item) => userTeamIds.has(item.teamId)) || null;
}

function applyTeamReservationFields(registration, reservation, source) {
  if (!registration || !reservation) return registration;
  registration.teamReservationTeamId = reservation.teamId;
  registration.teamReservationTeamName = reservation.teamName || reservation.teamId;
  registration.teamSeatSource = source || "reserved";
  return registration;
}

function decideRegistrationSeat(eventData, activeRegs, registration, userData = {}, staffTeams = []) {
  const maxCount = Math.max(0, Number(eventData?.max || 0) || 0);
  const unlimited = maxCount <= 0;
  const reservation = registration?.participantType === "companion"
    ? null
    : findTeamReservationForUser(eventData, userData, staffTeams);
  const occupancyBefore = rebuildOccupancy(eventData, activeRegs || []);
  let status = "waitlisted";
  let source = null;

  if (reservation) {
    const summary = (occupancyBefore.teamReservationSummaries || []).find((item) => item.teamId === reservation.teamId) || reservation;
    const usedSlots = Math.max(0, Number(summary.usedSlots || 0) || 0);
    const reservedSlots = Math.max(0, Number(summary.reservedSlots || 0) || 0);
    if (usedSlots < reservedSlots) {
      status = "confirmed";
      source = "reserved";
    } else if (unlimited || occupancyBefore.current < maxCount) {
      status = "confirmed";
      source = "overflow";
    } else {
      source = "waitlist";
    }
    applyTeamReservationFields(registration, reservation, source);
  } else if (unlimited || occupancyBefore.current < maxCount) {
    status = "confirmed";
  }

  registration.status = status;
  return { status, reservation, source, occupancyBefore };
}

// 候補順序：waitlistSortAt（被手動下放時寫入、排到候補最後；2026-11-07 F3）→ registeredAt → promotionOrder → docId。
// registeredAt 保留原報名時間不改。rebuildOccupancy 的候補名單也用這支排序，顯示與遞補一致（F6）。
function sortWaitlistCandidates(regs = []) {
  const sortTime = (reg) => {
    const v = reg && (reg.waitlistSortAt || reg.registeredAt);
    if (!v) return Number.POSITIVE_INFINITY;
    if (typeof v.toMillis === "function") {
      try { return v.toMillis(); } catch (_e) { /* ignore */ }
    }
    if (typeof v === "object" && typeof v.seconds === "number") {
      return v.seconds * 1000 + Math.floor((v.nanoseconds || 0) / 1000000);
    }
    const t = new Date(v).getTime();
    return Number.isFinite(t) ? t : Number.POSITIVE_INFINITY;
  };
  return (Array.isArray(regs) ? regs : []).slice().sort((a, b) => {
    const ta = sortTime(a);
    const tb = sortTime(b);
    if (ta !== tb) return ta - tb;
    const pa = Number(a.promotionOrder || 0);
    const pb = Number(b.promotionOrder || 0);
    if (pa !== pb) return pa - pb;
    return String(a._docId || a.id || "").localeCompare(String(b._docId || b.id || ""));
  });
}

function promoteWaitlistForAvailableSeats(eventData, simRegs = [], options = {}) {
  const promoted = [];
  const excludeCourseLinkedCandidates = options.excludeCourseLinkedCandidates === true;
  const prioritizeCourseLinkedCandidates = options.prioritizeCourseLinkedCandidates === true;
  const excludeManualCourseRosterOverrides = options.excludeManualCourseRosterOverrides === true;
  // 預設關閉；開啟時保留席遞補也要守總量（實際正取已滿，或遞補後超過上限就不遞補）。
  const capReservedSeatsAtMax = options.capReservedSeatsAtMax === true;
  const maxCount = Math.max(0, Number(eventData?.max || 0) || 0);
  const unlimited = maxCount <= 0;

  while (true) {
    const activeRegs = simRegs.filter((r) => r.status === "confirmed" || r.status === "waitlisted");
    const occupancy = rebuildOccupancy(eventData, activeRegs);
    const summaries = occupancy.teamReservationSummaries || [];
    let waitlisted = sortWaitlistCandidates(
      activeRegs
        .filter((r) => r.status === "waitlisted")
        .filter((r) => !excludeCourseLinkedCandidates || !isCourseLinkedRegistrationData(r))
        .filter((r) => unlimited || !excludeManualCourseRosterOverrides || !(
          isCourseLinkedRegistrationData(r)
          && sanitizeStr(r.courseRosterOverride, 32) === "waitlisted"
          && sanitizeStr(r.courseRosterOverrideSource, 32) === "manual"
        ))
    );
    if (prioritizeCourseLinkedCandidates) {
      waitlisted = waitlisted.slice().sort((a, b) => {
        const courseDiff = Number(isCourseLinkedRegistrationData(b)) - Number(isCourseLinkedRegistrationData(a));
        return courseDiff || sortWaitlistCandidates([a, b]).indexOf(a) - sortWaitlistCandidates([a, b]).indexOf(b);
      });
    }
    let candidateToPromote = null;
    let source = null;
    // 保留席遞補不改變 current，故遞補前 current > max 就等於遞補後超額；current == max 仍可能是合法保留席。
    const reservedSeatsBlocked = capReservedSeatsAtMax && !unlimited
      && (occupancy.realCurrent >= maxCount || occupancy.current > maxCount);

    for (const candidate of reservedSeatsBlocked ? [] : waitlisted) {
      const teamId = registrationTeamReservationTeamId(candidate);
      if (!teamId) continue;
      const summary = summaries.find((item) => item.teamId === teamId);
      if (summary && Number(summary.remainingSlots || 0) > 0) {
        candidateToPromote = candidate;
        source = "reserved";
        break;
      }
    }

    if (!candidateToPromote && (unlimited || occupancy.current < maxCount)) {
      candidateToPromote = waitlisted[0] || null;
      if (candidateToPromote && registrationTeamReservationTeamId(candidateToPromote)) {
        source = "overflow";
      }
    }

    if (!candidateToPromote) break;
    candidateToPromote.status = "confirmed";
    if (source && registrationTeamReservationTeamId(candidateToPromote)) {
      candidateToPromote.teamSeatSource = source;
    }
    promoted.push(candidateToPromote);
  }

  return promoted;
}

// ── 團隊席位會員身份同步 helpers ──
function getUserReservationMembershipTeamIds(userData = {}) {
  return getUserTeamIdSetFromData(userData || {});
}

function areStringSetsEqual(a, b) {
  if (!(a instanceof Set) || !(b instanceof Set)) return false;
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

function unionStringSets(...sets) {
  const result = new Set();
  sets.forEach((set) => {
    if (!(set instanceof Set)) return;
    set.forEach((value) => {
      const safeValue = String(value || "").trim();
      if (safeValue) result.add(safeValue);
    });
  });
  return result;
}

function buildUserReservationUidCandidates(userId, beforeData = {}, afterData = {}) {
  const candidates = new Set();
  const add = (value) => {
    const safeValue = String(value || "").trim();
    if (safeValue) candidates.add(safeValue);
  };
  add(userId);
  add(beforeData?.uid);
  add(beforeData?.lineUserId);
  add(beforeData?._docId);
  add(beforeData?.docId);
  add(afterData?.uid);
  add(afterData?.lineUserId);
  add(afterData?._docId);
  add(afterData?.docId);
  return candidates;
}

function hasAffectedTeamReservation(eventData = {}, affectedTeamIds = new Set()) {
  if (!affectedTeamIds?.size) return false;
  return normalizeTeamReservationSummaries(eventData)
    .some((summary) => affectedTeamIds.has(summary.teamId));
}

function shouldSyncTeamReservationEvent(eventData = {}, affectedTeamIds = new Set(), now = new Date()) {
  if (isCourseLinkedEventData(eventData)) return false;
  const status = String(eventData?.status || "").trim().toLowerCase();
  if (!["open", "full", "upcoming"].includes(status)) return false;
  if (!hasAffectedTeamReservation(eventData, affectedTeamIds)) return false;

  const startDate = parseEventStartDateInTaipei(eventData?.date);
  if (startDate instanceof Date && !Number.isNaN(startDate.getTime()) && startDate.getTime() <= now.getTime()) {
    return false;
  }
  return true;
}

function chooseReservationSummaryForUser(summaries = [], currentTeamId = "", afterTeamIds = new Set()) {
  const safeCurrentTeamId = String(currentTeamId || "").trim();
  if (safeCurrentTeamId && afterTeamIds.has(safeCurrentTeamId)) {
    return summaries.find((summary) => summary.teamId === safeCurrentTeamId) || null;
  }
  return summaries.find((summary) => afterTeamIds.has(summary.teamId)) || null;
}

async function syncTeamReservationSeatsForUserEvent(eventRef, uidCandidates, afterTeamIds, affectedTeamIds) {
  if (!eventRef || !uidCandidates?.size || !affectedTeamIds?.size) {
    return { updatedRegistrations: 0, promoted: 0, updatedEvent: false };
  }

  return db.runTransaction(async (transaction) => {
    const eventSnap = await transaction.get(eventRef);
    if (!eventSnap.exists) return { updatedRegistrations: 0, promoted: 0, updatedEvent: false };

    const eventData = eventSnap.data() || {};
    if (!shouldSyncTeamReservationEvent(eventData, affectedTeamIds)) {
      return { updatedRegistrations: 0, promoted: 0, updatedEvent: false };
    }

    const summaries = normalizeTeamReservationSummaries(eventData)
      .filter((summary) => summary.reservedSlots > 0 || summary.usedSlots > 0);
    if (!summaries.length) return { updatedRegistrations: 0, promoted: 0, updatedEvent: false };

    const regsSnap = await transaction.get(eventRef.collection("registrations"));
    const allRegs = regsSnap.docs.map((doc) => ({ ...doc.data(), _docId: doc.id }));
    const activeRegs = allRegs
      .filter((reg) => reg.status === "confirmed" || reg.status === "waitlisted")
      .map((reg) => ({ ...reg }));

    const regUpdates = [];
    for (const reg of activeRegs) {
      if (reg.participantType === "companion") continue;
      const regUserId = String(reg.userId || "").trim();
      if (!uidCandidates.has(regUserId)) continue;

      const currentTeamId = registrationTeamReservationTeamId(reg);
      const currentIsAffected = !!currentTeamId && affectedTeamIds.has(currentTeamId);
      const nextReservation = chooseReservationSummaryForUser(summaries, currentTeamId, afterTeamIds);
      if (nextReservation) {
        if (currentTeamId && currentTeamId !== nextReservation.teamId && !currentIsAffected) continue;
        const source = reg.status === "waitlisted" ? "waitlist" : (reg.teamSeatSource || "reserved");
        if (
          reg.teamReservationTeamId === nextReservation.teamId
          && reg.teamReservationTeamName === nextReservation.teamName
          && reg.teamSeatSource === source
        ) {
          continue;
        }
        reg.teamReservationTeamId = nextReservation.teamId;
        reg.teamReservationTeamName = nextReservation.teamName || nextReservation.teamId;
        reg.teamSeatSource = source;
        regUpdates.push({
          docId: reg._docId,
          update: {
            teamReservationTeamId: reg.teamReservationTeamId,
            teamReservationTeamName: reg.teamReservationTeamName,
            teamSeatSource: reg.teamSeatSource,
          },
        });
        continue;
      }

      if (currentIsAffected && !afterTeamIds.has(currentTeamId)) {
        delete reg.teamReservationTeamId;
        delete reg.teamReservationTeamName;
        delete reg.teamSeatSource;
        regUpdates.push({
          docId: reg._docId,
          update: {
            teamReservationTeamId: FieldValue.delete(),
            teamReservationTeamName: FieldValue.delete(),
            teamSeatSource: FieldValue.delete(),
          },
        });
      }
    }

    const promotedCandidates = regUpdates.length
      ? promoteWaitlistForAvailableSeats(eventData, activeRegs, { capReservedSeatsAtMax: true })
      : [];
    const arSnap = promotedCandidates.length
      ? await transaction.get(eventRef.collection("activityRecords"))
      : null;
    const allArs = arSnap
      ? arSnap.docs.map((doc) => ({ ...doc.data(), _docId: doc.id }))
      : [];

    if (!regUpdates.length && !promotedCandidates.length) {
      return { updatedRegistrations: 0, promoted: 0, updatedEvent: false };
    }

    const occupancy = rebuildOccupancy(
      { ...eventData, max: eventData.max || 0, status: eventData.status },
      activeRegs,
    );

    for (const item of regUpdates) {
      transaction.update(eventRef.collection("registrations").doc(item.docId), item.update);
    }

    for (const candidate of promotedCandidates) {
      const update = {
        status: "confirmed",
        promotedAt: FieldValue.serverTimestamp(),
      };
      if (candidate.teamSeatSource) update.teamSeatSource = candidate.teamSeatSource;
      transaction.update(eventRef.collection("registrations").doc(candidate._docId), update);
      if (candidate.participantType !== "companion") {
        const ar = findActivityRecordForRegistration(allArs, candidate, "waitlisted");
        if (ar) transaction.update(eventRef.collection("activityRecords").doc(ar._docId), { status: "registered" });
      }
    }

    transaction.update(eventRef, {
      current: occupancy.current,
      realCurrent: occupancy.realCurrent,
      waitlist: occupancy.waitlist,
      participants: occupancy.participants,
      waitlistNames: occupancy.waitlistNames,
      participantsWithUid: occupancy.participantsWithUid,
      waitlistWithUid: occupancy.waitlistWithUid,
      teamReservationSummaries: occupancy.teamReservationSummaries,
      schemaVersion: 2,
      status: occupancy.status,
    });

    occupancy.teamReservationSummaries
      .filter((summary) => affectedTeamIds.has(summary.teamId))
      .forEach((summary) => {
        transaction.set(eventRef.collection("teamReservations").doc(summary.teamId), {
          id: summary.teamId,
          teamId: summary.teamId,
          teamName: summary.teamName || summary.teamId,
          reservedSlots: summary.reservedSlots || 0,
          usedSlots: summary.usedSlots || 0,
          remainingSlots: summary.remainingSlots || 0,
          occupiedSlots: summary.occupiedSlots || 0,
          syncedAt: FieldValue.serverTimestamp(),
        }, { merge: true });
      });

    return {
      updatedRegistrations: regUpdates.length,
      promoted: promotedCandidates.length,
      updatedEvent: true,
      occupancy,
    };
  });
}

async function syncTeamReservationSeatsForUserChange({ userId, beforeData = null, afterData = null } = {}) {
  const beforeTeamIds = getUserReservationMembershipTeamIds(beforeData || {});
  const afterTeamIds = getUserReservationMembershipTeamIds(afterData || {});
  if (areStringSetsEqual(beforeTeamIds, afterTeamIds)) {
    return { scannedEvents: 0, updatedEvents: 0, updatedRegistrations: 0, promoted: 0 };
  }

  const affectedTeamIds = unionStringSets(beforeTeamIds, afterTeamIds);
  const uidCandidates = buildUserReservationUidCandidates(userId, beforeData || {}, afterData || {});
  if (!affectedTeamIds.size || !uidCandidates.size) {
    return { scannedEvents: 0, updatedEvents: 0, updatedRegistrations: 0, promoted: 0 };
  }

  const eventSnap = await db.collection("events")
    .where("status", "in", ["open", "full", "upcoming"])
    .get();
  let scannedEvents = 0;
  let updatedEvents = 0;
  let updatedRegistrations = 0;
  let promoted = 0;
  const now = new Date();

  for (const doc of eventSnap.docs) {
    const eventData = doc.data() || {};
    if (!shouldSyncTeamReservationEvent(eventData, affectedTeamIds, now)) continue;
    scannedEvents += 1;
    try {
      const result = await syncTeamReservationSeatsForUserEvent(doc.ref, uidCandidates, afterTeamIds, affectedTeamIds);
      if (result?.updatedEvent) updatedEvents += 1;
      updatedRegistrations += Number(result?.updatedRegistrations || 0) || 0;
      promoted += Number(result?.promoted || 0) || 0;
    } catch (err) {
      console.error("[teamReservationMembershipSync] event sync failed", {
        eventDocId: doc.id,
        eventId: eventData.id || doc.id,
        userId,
        error: err?.message || String(err),
      });
    }
  }

  return { scannedEvents, updatedEvents, updatedRegistrations, promoted };
}

// ── 純函式：重建活動佔位投影（與前端 firebase-crud.js _rebuildOccupancy 邏輯一致）──
function rebuildOccupancy(event, registrations) {
  // 去重：同一 (userId, participantType, companionId) 只保留最早報名的那筆
  const confirmed = dedupeRegistrations(registrations.filter((r) => r.status === "confirmed"));
  // F6（2026-11-07）：候補名單與實際遞補同序（含 waitlistSortAt、promotionOrder）；舊站 A 前端 _rebuildOccupancy 凍結未同步
  const waitlisted = sortWaitlistCandidates(dedupeRegistrations(registrations.filter((r) => r.status === "waitlisted")));

  const regSortTime = (r) => {
    const v = r && r.registeredAt;
    if (!v) return Number.POSITIVE_INFINITY;
    // Firestore Timestamp
    if (typeof v.toMillis === "function") {
      try { return v.toMillis(); } catch (_e) { /* ignore */ }
    }
    if (typeof v === "object" && typeof v.seconds === "number") {
      return v.seconds * 1000 + Math.floor((v.nanoseconds || 0) / 1000000);
    }
    const t = new Date(v).getTime();
    return Number.isFinite(t) ? t : Number.POSITIVE_INFINITY;
  };
  const regSort = (a, b) => {
    const ta = regSortTime(a);
    const tb = regSortTime(b);
    if (ta !== tb) return ta - tb;
    return String(a._docId || a.id || "").localeCompare(String(b._docId || b.id || ""));
  };
  confirmed.sort(regSort);

  const participants = confirmed
    .map((r) =>
      r.participantType === "companion"
        ? String(r.companionName || r.userName || "").trim()
        : String(r.userName || "").trim()
    )
    .filter(Boolean);

  const waitlistNames = waitlisted
    .map((r) =>
      r.participantType === "companion"
        ? String(r.companionName || r.userName || "").trim()
        : String(r.userName || "").trim()
    )
    .filter(Boolean);

  // ⚠️ 雙端同步：此函式與 js/firebase-crud.js _rebuildOccupancy 必須邏輯一致
  //    Phase 1（2026-04-19）新增 participantsWithUid / waitlistWithUid 擴充回傳
  const teamReservations = normalizeTeamReservationSummaries(event);
  const reservationByTeamId = new Map(teamReservations.map((item) => [item.teamId, item]));
  const usedSlotsByTeamId = new Map();
  confirmed.forEach((r) => {
    const teamId = registrationTeamReservationTeamId(r);
    if (!teamId || !reservationByTeamId.has(teamId)) return;
    usedSlotsByTeamId.set(teamId, (usedSlotsByTeamId.get(teamId) || 0) + 1);
  });
  const teamReservationSummaries = teamReservations.map((item) => {
    const usedSlots = usedSlotsByTeamId.get(item.teamId) || 0;
    const reservedSlots = Math.max(0, Number(item.reservedSlots || 0) || 0);
    return {
      ...item,
      reservedSlots,
      usedSlots,
      remainingSlots: Math.max(0, reservedSlots - usedSlots),
      occupiedSlots: Math.max(reservedSlots, usedSlots),
    };
  }).filter((item) => item.reservedSlots > 0 || item.usedSlots > 0);

  const buildWuEntry = (r) => {
    const isComp = r.participantType === "companion";
    const uid = isComp
      ? String(r.companionId || (r.userId ? `${r.userId}_${r.companionName || ""}` : "")).trim()
      : String(r.userId || "").trim();
    const name = isComp
      ? String(r.companionName || r.userName || "").trim()
      : String(r.userName || "").trim();
    const teamReservationTeamId = registrationTeamReservationTeamId(r);
    const teamReservation = teamReservationTeamId ? reservationByTeamId.get(teamReservationTeamId) : null;
    return {
      uid,
      name,
      teamKey: r.teamKey || null,
      teamReservationTeamId: teamReservationTeamId || null,
      teamReservationTeamName: r.teamReservationTeamName || teamReservation?.teamName || null,
      teamSeatSource: r.teamSeatSource || null,
    };
  };
  const isValidWu = (x) => x.uid && x.name && !x.uid.endsWith("_");
  const participantsWithUid = confirmed.map(buildWuEntry).filter(isValidWu);
  const waitlistWithUid = waitlisted.map(buildWuEntry).filter(isValidWu);

  const realCurrent = participants.length;
  const current = realCurrent + teamReservationSummaries.reduce(
    (sum, item) => sum + Math.max(0, Number(item.remainingSlots || 0) || 0),
    0
  );
  const waitlist = waitlistNames.length;

  let status = event.status;
  const maxCount = Math.max(0, Number(event.max || 0) || 0);
  if (status !== "ended" && status !== "cancelled") {
    status = maxCount > 0 && current >= maxCount ? "full" : "open";
  }

  return {
    participants, waitlistNames, current, realCurrent, waitlist, status,
    participantsWithUid, waitlistWithUid, teamReservationSummaries,
  };
}

// 已讀使用者必須能對上 targetUid（文件 ID、uid 或 lineUserId），才跳過再讀。
function providedExpUserMatches(targetUser, targetUid) {
  if (!targetUser || typeof targetUser !== "object" || Array.isArray(targetUser)) return false;
  const docId = typeof targetUser.docId === "string" ? targetUser.docId.trim() : "";
  if (!docId) return false;
  const data = targetUser.data && typeof targetUser.data === "object" ? targetUser.data : {};
  const wanted = String(targetUid || "").trim();
  if (!wanted) return false;
  return [docId, data.uid, data.lineUserId].some((value) => String(value || "").trim() === wanted);
}

// ── 內部用 adjustExp（同進程直接呼叫，不走 onCall） ──
// targetUser 可選：{ docId, data }。吻合才沿用；未傳或對不上時照舊再讀。
// dedupKey 可選（顧問 §3.620）：與加分同一個 batch create `_expDedupe/<dedupKey>`，已存在就整批不寫、回 deduplicated。
// register_activity 一律帶 `regexp_<uid>_<活動公開 data.id>`（R-ID-009），同一人同一場只加一次。
async function adjustExpInternal({ targetUid, amount, reason, ruleKey, operatorUid, targetUser: providedUser, dedupKey }) {
  if (!targetUid || typeof amount !== "number" || amount === 0) return null;
  const safeDedupKey = typeof dedupKey === "string" && dedupKey
    ? dedupKey.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 300)
    : "";

  const targetUser = providedExpUserMatches(providedUser, targetUid)
    ? { docId: String(providedUser.docId).trim(), data: providedUser.data || {} }
    : await findUserDocByUidOrLineUserId(targetUid);
  if (!targetUser) return null;

  const userData = targetUser.data || {};
  const safeReason = String(reason || "").trim().slice(0, 200);

  const now = new Date();
  const timeStr =
    `${String(now.getMonth() + 1).padStart(2, "0")}/${String(now.getDate()).padStart(2, "0")} ` +
    `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;

  const log = {
    time: timeStr,
    uid: userData.uid || userData.lineUserId || targetUser.docId,
    target: userData.displayName || userData.name || targetUid,
    amount: (amount > 0 ? "+" : "") + amount,
    reason: safeReason,
    operator: "系統",
    operatorUid: operatorUid || "cloud_function",
    createdAt: FieldValue.serverTimestamp(),
  };
  if (typeof ruleKey === "string" && ruleKey) log.ruleKey = ruleKey;

  const batch = db.batch();
  // 使用 FieldValue.increment 確保原子性（避免 read-then-write 的競爭條件）
  batch.update(db.collection("users").doc(targetUser.docId), {
    exp: FieldValue.increment(amount),
    updatedAt: FieldValue.serverTimestamp(),
  });
  batch.create(db.collection("expLogs").doc(), log);
  if (safeDedupKey) {
    batch.create(db.collection("_expDedupe").doc(safeDedupKey), {
      ruleKey: log.ruleKey || null,
      createdAt: FieldValue.serverTimestamp(),
    });
  }
  try {
    await batch.commit();
  } catch (err) {
    if (safeDedupKey && (err?.code === 6 || err?.code === "already-exists")) {
      return { targetUid, amount: 0, deduplicated: true };
    }
    throw err;
  }

  return { targetUid, amount };
}

async function refundEarlyBirdRegistrationInternal({
  eventDocId,
  eventPublicId,
  eventTitle,
  regRef,
  regData,
}) {
  const cost = normalizeEventEarlyBirdCost(regData?.earlyBirdCost);
  const userId = String(regData?.userId || "").trim();
  if (!regRef || !userId || !cost || regData?.earlyBirdRefunded === true) {
    return { refunded: false, points: 0 };
  }
  if (regData?.status === "cancelled" || regData?.status === "removed") {
    return { refunded: false, points: 0 };
  }

  const targetUser = await findUserDocByUidOrLineUserId(userId);
  if (!targetUser?.docId) return { refunded: false, points: 0 };

  const userData = targetUser.data || {};
  const userRef = db.collection("users").doc(targetUser.docId);
  const eventKey = safeDedupeIdPart(eventDocId || eventPublicId);
  const regKey = safeDedupeIdPart(regRef.id);
  const dedupeRef = db.collection("_expDedupe").doc(`early_bird_refund_${eventKey}_${regKey}`);
  const expLogRef = db.collection("expLogs").doc();
  const opLogRef = db.collection("operationLogs").doc();
  const now = new Date();
  const timeStr =
    `${String(now.getMonth() + 1).padStart(2, "0")}/${String(now.getDate()).padStart(2, "0")} ` +
    `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  const safeTitle = String(eventTitle || eventPublicId || eventDocId || "活動").trim().slice(0, 80);
  let refunded = false;

  await db.runTransaction(async (transaction) => {
    const dedupeSnap = await transaction.get(dedupeRef);
    if (dedupeSnap.exists) return;

    const freshRegSnap = await transaction.get(regRef);
    if (!freshRegSnap.exists) return;
    const freshReg = freshRegSnap.data() || {};
    const freshCost = normalizeEventEarlyBirdCost(freshReg.earlyBirdCost);
    if (freshReg.earlyBird !== true || freshReg.earlyBirdRefunded === true || freshCost !== cost) return;
    if (freshReg.status === "cancelled" || freshReg.status === "removed") return;

    transaction.update(userRef, {
      exp: FieldValue.increment(cost),
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.update(regRef, {
      earlyBirdRefunded: true,
      earlyBirdRefundedAt: FieldValue.serverTimestamp(),
      earlyBirdRefundReason: "event_cancelled",
    });
    transaction.create(dedupeRef, {
      eventDocId: eventDocId || "",
      eventId: eventPublicId || "",
      regId: regRef.id,
      userId,
      amount: cost,
      reason: "event_cancelled",
      createdAt: FieldValue.serverTimestamp(),
    });
    transaction.create(expLogRef, {
      time: timeStr,
      uid: userData.uid || userData.lineUserId || targetUser.docId,
      target: userData.displayName || userData.name || userId,
      amount: `+${cost}`,
      reason: `活動取消退回早鳥報名：${safeTitle}`,
      operator: "系統",
      operatorUid: "cloud_function",
      ruleKey: "early_bird_refund",
      eventId: eventPublicId || eventDocId || "",
      createdAt: FieldValue.serverTimestamp(),
    });
    transaction.create(opLogRef, buildOperationLogPayload({
      operator: "系統",
      type: "early_bird_refund",
      typeName: "早鳥退款",
      content: `活動「${safeTitle}」取消，退回「${regData.userName || userId}」早鳥報名 ${cost} 積分`,
      now,
    }));
    refunded = true;
  });

  return { refunded, points: refunded ? cost : 0 };
}

async function refundEarlyBirdRegistrationsForCancelledEvent(event) {
  const beforeData = event?.data?.before?.exists ? (event.data.before.data() || {}) : null;
  const afterSnap = event?.data?.after;
  const afterData = afterSnap?.exists ? (afterSnap.data() || {}) : null;
  if (!afterData || beforeData?.status === "cancelled" || afterData.status !== "cancelled") {
    return { refundedCount: 0, refundedPoints: 0 };
  }

  const eventDocId = event?.params?.eventId || afterSnap?.id || "";
  const eventPublicId = afterData.id || eventDocId;
  const regsSnap = await afterSnap.ref.collection("registrations")
    .where("earlyBird", "==", true)
    .get();
  let refundedCount = 0;
  let refundedPoints = 0;

  for (const doc of regsSnap.docs) {
    const result = await refundEarlyBirdRegistrationInternal({
      eventDocId,
      eventPublicId,
      eventTitle: afterData.title || "",
      regRef: doc.ref,
      regData: doc.data() || {},
    });
    if (result.refunded) {
      refundedCount += 1;
      refundedPoints += result.points || 0;
    }
  }

  if (refundedCount > 0) {
    await writeAuditEntryInternal({
      action: "event_cancel_signup",
      targetType: "event",
      targetId: eventPublicId,
      targetLabel: afterData.title || eventPublicId,
      result: "success",
      source: "cloud_function",
      meta: { eventId: eventPublicId, refundedCount, refundedPoints },
      actorUid: "system",
      actorName: "系統",
    });
  }

  return { refundedCount, refundedPoints };
}

// ── 寫入 auditLog 的內部 helper ──
async function writeAuditEntryInternal({ action, targetType, targetId, targetLabel, result, source, meta, actorUid, actorName }) {
  try {
    const payload = buildAuditEntryPayload({
      action: normalizeAuditAction(action) || "unknown",
      targetType: normalizeAuditEnum(targetType, ALLOWED_AUDIT_TARGET_TYPES) || "system",
      targetId: normalizeAuditText(targetId || ""),
      targetLabel: normalizeAuditText(targetLabel || ""),
      result: normalizeAuditEnum(result, ALLOWED_AUDIT_RESULTS) || "success",
      source: "cloud_function",
      meta: sanitizeAuditMeta(meta || {}),
      // 原本傳 actorId，buildAuditEntryPayload 只認 actorUid，操作者一直沒被記下（2026-11-26 發現）；修 helper 影響 7 個呼叫端，其他函式下次部署才生效
      actorUid: actorUid || "system",
      actorName: actorName || "系統",
      actorRole: "system",
    });
    await writeAuditEntry(payload);
  } catch (err) {
    console.error("[writeAuditEntryInternal]", err);
  }
}

// ── 寫入 inbox 通知的內部 helper（雙寫同一 batch：messages/ + users/{uid}/inbox/，同成同敗）──
async function writeInboxNotification({ recipientUid, title, body, category, categoryLabel, push }) {
  const safeTitle = String(title || "").slice(0, 200);
  const safeBody = String(body || "").slice(0, 2000);
  const msgId = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  try {
    const batch = db.batch();
    // 舊路徑（向後相容）。batch 沒有 add()，用自動 ID 的 set，與 add 一樣是新建。
    batch.set(db.collection("messages").doc(), {
      recipientUid,
      title: safeTitle,
      body: safeBody,
      category: category || "activity",
      categoryLabel: categoryLabel || "活動",
      senderName: "系統",
      read: false,
      createdAt: FieldValue.serverTimestamp(),
    });
    // 新路徑（per-user inbox）。與舊路徑同一次 commit。
    if (recipientUid) {
      batch.set(db.collection("users").doc(recipientUid).collection("inbox").doc(msgId), {
        id: msgId,
        title: safeTitle,
        body: safeBody,
        preview: safeBody.length > 40 ? safeBody.slice(0, 40) + "..." : safeBody,
        type: category || "activity",
        typeName: categoryLabel || "活動",
        senderName: "系統",
        fromUid: "system",
        read: false,
        readAt: null,
        createdAt: FieldValue.serverTimestamp(),
        ...(push ? { push: { queueId: push.queueId, kind: push.kind } } : {}),
      });
    }
    await batch.commit();
  } catch (err) {
    console.error("[writeInboxNotification]", err);
  }
}

// 報名類通知的注入（registerForEvent P2、cancelRegistration P1 共用）：站內信＋網頁推播佇列。
// 佇列只在 registration-notify 的 push 常數為 true 時才會被呼叫；create() 讓同鍵第二次 ALREADY_EXISTS（去重）。
const registrationNotifyDeps = {
  writeInboxNotification,
  logger,
  createQueueDoc: (queueId, data) => db.collection("webPushQueue").doc(queueId).create(data),
  serverTimestamp: () => FieldValue.serverTimestamp(),
  now: () => Date.now(),
};

// Registration ops monitoring helpers.
function timestampToMillis(value) {
  if (!value) return 0;
  if (typeof value.toMillis === "function") return value.toMillis();
  if (typeof value.toDate === "function") return value.toDate().getTime();
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return 0;
}

function getRegistrationMonitorConfig(rawConfig = {}) {
  return {
    enabled: rawConfig.enabled !== false,
    windowMinutes: clampInteger(rawConfig.windowMinutes, REGISTRATION_MONITOR_DEFAULTS.windowMinutes, 5, 120),
    threshold: clampInteger(rawConfig.threshold, REGISTRATION_MONITOR_DEFAULTS.threshold, 1, 100),
    cooldownMinutes: clampInteger(rawConfig.cooldownMinutes, REGISTRATION_MONITOR_DEFAULTS.cooldownMinutes, 5, 24 * 60),
    maxSampleSize: clampInteger(rawConfig.maxSampleSize, REGISTRATION_MONITOR_DEFAULTS.maxSampleSize, 50, 1000),
  };
}

async function readRegistrationMonitorConfig() {
  const snap = await db.collection(OPS_MONITOR_CONFIG_COLLECTION).doc(REGISTRATION_CALLABLE_HEALTH_DOC_ID).get();
  return getRegistrationMonitorConfig(snap.exists ? (snap.data() || {}) : {});
}

function parseErrorLogContext(value) {
  if (!value) return {};
  if (typeof value === "object") return value;
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (_) {
    return {};
  }
}

function normalizeRegistrationErrorCode(logData, contextData) {
  const values = [
    contextData?.errCode,
    logData?.errorCode,
    logData?.errorMessage,
  ];
  for (const value of values) {
    const text = String(value || "").trim();
    if (!text) continue;
    return text.replace(/^functions\//i, "").slice(0, 120);
  }
  return "";
}

function isRegistrationCallableErrorLog(logData = {}) {
  if (logData.noise === true || logData.severityHint === "low") return false;
  const contextData = parseErrorLogContext(logData.context);
  const errCode = normalizeRegistrationErrorCode(logData, contextData);
  if (REGISTRATION_IGNORED_ERROR_CODES.has(errCode)) return false;
  const haystack = [
    logData.context,
    logData.errorMessage,
    logData.errorCode,
    contextData.fn,
    contextData.action,
    contextData.category,
    contextData.stage,
  ].map((item) => String(item || "")).join(" ");
  const touchesRegistrationFlow =
    REGISTRATION_ERROR_LOG_CONTEXTS.some((needle) => haystack.includes(needle))
    || REGISTRATION_ERROR_LOG_ACTIONS.some((needle) => haystack.includes(needle))
    || REGISTRATION_ERROR_LOG_EXACT_CONTEXTS.has(String(logData.context || "").trim())
    || REGISTRATION_CALLABLE_NAMES.some((needle) => haystack.includes(needle));
  if (!touchesRegistrationFlow) return false;
  if (String(contextData.action || "") === "event_signup_profile_incomplete") return false;
  if (REGISTRATION_IGNORED_ERROR_CODES.has(String(contextData.errCode || ""))) return false;
  return true;
}

function buildRegistrationErrorSample(doc) {
  const data = doc.data() || {};
  const contextData = parseErrorLogContext(data.context);
  return {
    id: doc.id,
    createdAt: timestampToMillis(data.createdAt) || timestampToMillis(data.clientTimeIso),
    uid: String(data.uid || "").slice(0, 100),
    page: String(data.page || "").slice(0, 80),
    fn: String(contextData.fn || "").slice(0, 80),
    action: String(contextData.action || "").slice(0, 80),
    stage: String(contextData.stage || "").slice(0, 80),
    eventId: String(contextData.eventId || "").slice(0, 120),
    errCode: normalizeRegistrationErrorCode(data, contextData),
    message: String(data.errorMessage || "").slice(0, 240),
    appVersion: String(data.appVersion || "").slice(0, 40),
  };
}

async function findRegistrationErrorLogs({ windowMinutes, maxSampleSize }) {
  const cutoff = new Date(Date.now() - windowMinutes * 60 * 1000);
  const snap = await db.collection("errorLogs")
    .where("createdAt", ">=", Timestamp.fromDate(cutoff))
    .orderBy("createdAt", "desc")
    .limit(maxSampleSize)
    .get();
  const errors = [];
  snap.forEach((doc) => {
    const data = doc.data() || {};
    if (isRegistrationCallableErrorLog(data)) errors.push(buildRegistrationErrorSample(doc));
  });
  errors.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return errors;
}

async function listOpsAlertRecipientUids(limit = 20) {
  const recipientUids = new Set();
  const snapshots = await Promise.all([
    db.collection("users").where("role", "==", "super_admin").limit(limit).get(),
    db.collection("users").where("role", "==", "admin").limit(limit).get(),
  ]);
  for (const snap of snapshots) {
    snap.forEach((doc) => {
      const data = doc.data() || {};
      const uid = String(data.uid || data.lineUserId || doc.id || "").trim();
      if (uid) recipientUids.add(uid);
    });
  }
  return Array.from(recipientUids).slice(0, limit);
}

async function notifyOpsRecipients({ title, body }) {
  const recipientUids = await listOpsAlertRecipientUids();
  if (recipientUids.length === 0) {
    await writeOperationLog({
      type: "ops_alert_no_recipient",
      typeName: "Ops alert",
      content: title,
    });
    return { recipientCount: 0 };
  }
  const results = await Promise.allSettled(recipientUids.map((recipientUid) => writeInboxNotification({
    recipientUid,
    title,
    body,
    category: "system",
    categoryLabel: "Ops",
  })));
  const failedCount = results.filter((item) => item.status === "rejected").length;
  return { recipientCount: recipientUids.length, failedCount };
}

async function writeRegistrationMonitorState(docId, payload) {
  await db.collection(OPS_MONITOR_COLLECTION).doc(docId).set({
    ...payload,
    updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true });
}

function shouldSendOpsAlert(stateData, cooldownMinutes, now = new Date()) {
  const lastAlertMs = timestampToMillis(stateData?.lastAlertAt) || timestampToMillis(stateData?.lastAlertIso);
  if (!lastAlertMs) return true;
  return now.getTime() - lastAlertMs >= cooldownMinutes * 60 * 1000;
}

function formatRegistrationHealthAlertBody({ errorCount, windowMinutes, threshold, errors }) {
  const top = (errors || []).slice(0, 5).map((item) => {
    const parts = [
      item.fn || item.action || "registration",
      item.errCode || "unknown",
      item.eventId ? `event=${item.eventId}` : "",
      item.appVersion ? `version=${item.appVersion}` : "",
    ].filter(Boolean);
    return `- ${parts.join(" | ")}`;
  }).join("\n");
  return [
    `Registration Cloud Function failures reached ${errorCount}/${threshold} in ${windowMinutes} minutes.`,
    `Functions: ${REGISTRATION_CALLABLE_NAMES.join(", ")}`,
    top ? `Recent samples:\n${top}` : "Recent samples: none",
  ].join("\n\n").slice(0, 2000);
}

async function checkRegistrationCallableHealth() {
  const config = await readRegistrationMonitorConfig();
  const stateRef = db.collection(OPS_MONITOR_COLLECTION).doc(REGISTRATION_CALLABLE_HEALTH_DOC_ID);
  const stateSnap = await stateRef.get();
  const stateData = stateSnap.exists ? (stateSnap.data() || {}) : {};
  if (!config.enabled) {
    await writeRegistrationMonitorState(REGISTRATION_CALLABLE_HEALTH_DOC_ID, {
      status: "disabled",
      lastCheckedAt: FieldValue.serverTimestamp(),
      config,
    });
    return { success: true, status: "disabled", config };
  }

  const errors = await findRegistrationErrorLogs({
    windowMinutes: config.windowMinutes,
    maxSampleSize: config.maxSampleSize,
  });
  const errorCount = errors.length;
  const status = errorCount >= config.threshold ? "alerting" : "ok";
  const statePayload = {
    status,
    lastCheckedAt: FieldValue.serverTimestamp(),
    windowMinutes: config.windowMinutes,
    threshold: config.threshold,
    cooldownMinutes: config.cooldownMinutes,
    recentErrorCount: errorCount,
    recentErrors: errors.slice(0, 10),
    callableNames: REGISTRATION_CALLABLE_NAMES,
  };

  let alertResult = null;
  if (status === "alerting" && shouldSendOpsAlert(stateData, config.cooldownMinutes)) {
    const title = "Registration Cloud Function alert";
    const body = formatRegistrationHealthAlertBody({
      errorCount,
      windowMinutes: config.windowMinutes,
      threshold: config.threshold,
      errors,
    });
    alertResult = await notifyOpsRecipients({ title, body });
    Object.assign(statePayload, {
      lastAlertAt: FieldValue.serverTimestamp(),
      lastAlertIso: new Date().toISOString(),
      lastAlertTitle: title,
      lastAlertRecipientCount: alertResult.recipientCount || 0,
      lastAlertFailedCount: alertResult.failedCount || 0,
    });
    await writeOperationLog({
      type: "registration_callable_alert",
      typeName: "Ops alert",
      content: `${errorCount} registration callable failures in ${config.windowMinutes} minutes`,
    });
  }

  await writeRegistrationMonitorState(REGISTRATION_CALLABLE_HEALTH_DOC_ID, statePayload);
  return {
    success: true,
    status,
    errorCount,
    threshold: config.threshold,
    windowMinutes: config.windowMinutes,
    alerted: !!alertResult,
  };
}

function getRegistrationSmokeConfig(rawConfig = {}, overrides = {}) {
  const merged = { ...REGISTRATION_SMOKE_DEFAULTS, ...(rawConfig || {}), ...(overrides || {}) };
  return {
    enabled: merged.enabled === true,
    mode: String(merged.mode || REGISTRATION_SMOKE_DEFAULTS.mode).trim() || REGISTRATION_SMOKE_DEFAULTS.mode,
    eventId: String(merged.eventId || "").trim().slice(0, 120),
    smokeUid: String(merged.smokeUid || "").trim().slice(0, 120),
  };
}

async function readRegistrationSmokeConfig(overrides = {}) {
  const snap = await db.collection(OPS_MONITOR_CONFIG_COLLECTION).doc(REGISTRATION_SYNTHETIC_SMOKE_DOC_ID).get();
  return getRegistrationSmokeConfig(snap.exists ? (snap.data() || {}) : {}, overrides);
}

function buildRegistrationSmokeFailurePayload(err, source) {
  return {
    success: false,
    status: "failed",
    source,
    errorCode: String(err?.code || "internal").replace(/^functions\//i, "").slice(0, 80),
    errorMessage: String(err?.message || err || "Registration synthetic smoke failed").slice(0, 500),
    checkedAtIso: new Date().toISOString(),
  };
}

async function executeRegistrationSyntheticSmoke(config, source) {
  if (config.mode !== "dry_run") {
    throw new HttpsError("failed-precondition", "SMOKE_MODE_UNSUPPORTED");
  }
  if (!config.eventId) {
    throw new HttpsError("failed-precondition", "SMOKE_EVENT_ID_REQUIRED");
  }

  const now = new Date();
  const eventDoc = await getEventDocByPublicId(config.eventId);
  if (!eventDoc) {
    throw new HttpsError("not-found", "SMOKE_EVENT_NOT_FOUND");
  }
  const eventData = eventDoc.data() || {};
  if (eventData.status === "cancelled") throw new HttpsError("failed-precondition", "SMOKE_EVENT_CANCELLED");
  if (eventData.status === "ended") throw new HttpsError("failed-precondition", "SMOKE_EVENT_ENDED");
  if (eventData.date) {
    const startDate = parseEventStartDateInTaipei(eventData.date);
    if (startDate && startDate <= now) {
      throw new HttpsError("failed-precondition", "SMOKE_EVENT_STARTED");
    }
  }

  const regsSnap = await eventDoc.ref.collection("registrations").limit(25).get();
  let smokeUser = null;
  let smokeProfileComplete = null;
  if (config.smokeUid) {
    const found = await findUserDocByUidOrLineUserId(config.smokeUid);
    if (!found) {
      throw new HttpsError("failed-precondition", "SMOKE_USER_NOT_FOUND");
    }
    smokeUser = found ? {
      docId: found.docId,
      uid: getAuthUidFromUserDoc(found, config.smokeUid),
      role: normalizeRole(found.data?.role),
    } : null;
    smokeProfileComplete = !!(found?.data?.gender && found?.data?.birthday && found?.data?.region);
    if (!smokeProfileComplete) {
      throw new HttpsError("failed-precondition", "SMOKE_PROFILE_INCOMPLETE");
    }
  }

  const registrationNotOpen = isEventRegistrationNotOpen(eventData, now);
  const earlyBirdAvailable = isEventEarlyBirdAvailable(eventData, now);
  if (registrationNotOpen && !earlyBirdAvailable) {
    throw new HttpsError("failed-precondition", "SMOKE_REG_NOT_OPEN");
  }
  return {
    success: true,
    status: "ok",
    source,
    mode: config.mode,
    eventId: config.eventId,
    eventDocId: eventDoc.id,
    eventStatus: String(eventData.status || ""),
    registrationNotOpen,
    earlyBirdAvailable,
    registrationSampleCount: regsSnap.size,
    smokeUidConfigured: !!config.smokeUid,
    smokeUserFound: config.smokeUid ? !!smokeUser : null,
    smokeProfileComplete,
    checkedAtIso: now.toISOString(),
  };
}

async function runRegistrationSyntheticSmokeInternal({ source = "manual", force = false, overrides = {} } = {}) {
  const config = await readRegistrationSmokeConfig(overrides);
  if (!config.enabled && !force) {
    const disabledResult = {
      success: true,
      status: "disabled",
      source,
      mode: config.mode,
      eventId: config.eventId,
      checkedAtIso: new Date().toISOString(),
    };
    await writeRegistrationMonitorState(REGISTRATION_SYNTHETIC_SMOKE_DOC_ID, {
      ...disabledResult,
      lastCheckedAt: FieldValue.serverTimestamp(),
      config,
    });
    return disabledResult;
  }

  try {
    const result = await executeRegistrationSyntheticSmoke(config, source);
    await writeRegistrationMonitorState(REGISTRATION_SYNTHETIC_SMOKE_DOC_ID, {
      ...result,
      lastCheckedAt: FieldValue.serverTimestamp(),
      config,
    });
    return result;
  } catch (err) {
    const failure = buildRegistrationSmokeFailurePayload(err, source);
    const stateRef = db.collection(OPS_MONITOR_COLLECTION).doc(REGISTRATION_SYNTHETIC_SMOKE_DOC_ID);
    const stateSnap = await stateRef.get();
    const stateData = stateSnap.exists ? (stateSnap.data() || {}) : {};
    const shouldAlert = shouldSendOpsAlert(stateData, 60);
    const statePayload = {
      ...failure,
      lastCheckedAt: FieldValue.serverTimestamp(),
      config,
    };
    if (shouldAlert) {
      const alertResult = await notifyOpsRecipients({
        title: "Registration synthetic smoke failed",
        body: [
          `Source: ${source}`,
          `Event: ${config.eventId || "(missing)"}`,
          `Error: ${failure.errorCode} ${failure.errorMessage}`,
        ].join("\n"),
      });
      Object.assign(statePayload, {
        lastAlertAt: FieldValue.serverTimestamp(),
        lastAlertIso: new Date().toISOString(),
        lastAlertRecipientCount: alertResult.recipientCount || 0,
        lastAlertFailedCount: alertResult.failedCount || 0,
      });
      await writeOperationLog({
        type: "registration_smoke_alert",
        typeName: "Ops alert",
        content: `${failure.errorCode}: ${failure.errorMessage}`,
      });
    }
    await writeRegistrationMonitorState(REGISTRATION_SYNTHETIC_SMOKE_DOC_ID, statePayload);
    if (source === "manual") {
      throw new HttpsError(failure.errorCode === "not-found" ? "not-found" : "failed-precondition", failure.errorMessage);
    }
    return failure;
  }
}

// Per-user inbox helper for deliverToInbox.
async function _writeToUserInbox(recipientUid, msgData) {
  const docId = msgData.id || `msg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const doc = {
    id: docId,
    title: String(msgData.title || "").slice(0, 200),
    body: String(msgData.body || "").slice(0, 2000),
    preview: String(msgData.preview || msgData.body || "").slice(0, 43),
    type: msgData.type || "system",
    typeName: msgData.typeName || "系統",
    time: msgData.time || "",
    senderName: msgData.senderName || "系統",
    fromUid: msgData.fromUid || null,
    read: false,
    readAt: null,
    actionType: msgData.actionType || null,
    actionStatus: msgData.actionStatus || null,
    reviewerName: msgData.reviewerName || null,
    meta: msgData.meta || null,
    ref: `messages/${docId}`,
    createdAt: FieldValue.serverTimestamp(),
  };
  await db.collection("users").doc(recipientUid).collection("inbox").doc(docId).set(doc);
  return docId;
}

// ── 驗證呼叫者是否為活動管理者 ──
async function canManageEvent(eventData, callerUid) {
  if (!eventData || !callerUid) return false;
  // 活動建立者
  if (eventData.creatorUid === callerUid) return true;
  // 委託人
  if (Array.isArray(eventData.delegates) && eventData.delegates.some((d) => d.uid === callerUid)) return true;
  // 管理員角色
  const role = await getUserRoleFromFirestore(callerUid);
  const level = ROLE_LEVELS[role] || 0;
  return level >= ROLE_LEVELS.admin;
}

// ── sanitize 字串 helper ──
function sanitizeStr(val, maxLen) {
  if (typeof val !== "string") return "";
  return val.trim().slice(0, maxLen || 50);
}

function normalizeBinaryGenderForRegistration(value) {
  const raw = sanitizeStr(value || "", 20);
  const lower = raw.toLowerCase();
  if (raw === "\u7537" || lower === "male" || lower === "m") return "male";
  if (raw === "\u5973" || lower === "female" || lower === "f") return "female";
  return "";
}

// ═══════════════════════════════════════════════════════════════
//  registerForEvent — 報名 callable（含同行者）
// ═══════════════════════════════════════════════════════════════
function registrationCallableTimingOutcome(error) {
  const raw = error?.code;
  const text = typeof raw === "number" && Number.isInteger(raw)
    ? String(raw)
    : (typeof raw === "string" ? raw : "");
  return /^[A-Za-z0-9_-]{1,64}$/.test(text) ? text : "internal";
}

function logRegistrationCallableTiming(fn, startedAt, timing, outcome) {
  console.log(JSON.stringify({
    fn,
    ms_total: Date.now() - startedAt,
    ms_auth: timing.authMs,
    ms_txn: timing.txnMs,
    ms_post: timing.postMs,
    outcome,
  }));
}

// ── 按鈕加速③：報名／取消交易內讀取並行（只給 registerForEvent、cancelRegistration 用）──
// Admin SDK 7.x 的交易在第一個讀取時才開始，第一個讀取回來前其他讀取都會排隊，
// 所以把去重文件與活動直讀（events/{eventId}）合成同一次 getAll，當作交易第一個讀取：
// 去重文件仍在第一個讀取裡、仍最先判斷；活動直讀省掉一次往返。
async function readRegistrationDedupeAndEventDirectInTransaction(transaction, dedupRef, eventId) {
  const eventDirectRef = isSafeEventDirectDocId(eventId) ? db.collection("events").doc(eventId) : null;
  const refs = [dedupRef, eventDirectRef].filter(Boolean);
  const snaps = refs.length ? await transaction.getAll(...refs) : [];
  return {
    dedupSnap: dedupRef ? snaps[0] : null,
    eventDirectSnap: eventDirectRef ? snaps[refs.length - 1] : null,
  };
}

// 採用條件與 getEventDocByPublicIdInTransaction 的直讀分支相同；不符回 null，由呼叫端照舊呼叫該 helper。
function pickRegistrationEventDirectSnap(eventDirectSnap, eventId) {
  if (!eventDirectSnap || !eventDirectSnap.exists) return null;
  return (eventDirectSnap.data() || {}).id === eventId ? eventDirectSnap : null;
}

// 立刻發出讀取，把結果或錯誤收成物件（本身不會 reject）；呼叫端在改前的判斷位置才用
// takeTransactionRead 取值或重拋，讓並行後的錯誤優先序與循序時相同。
async function settleTransactionRead(readFn) {
  try {
    return { ok: true, value: await readFn() };
  } catch (error) {
    return { ok: false, error };
  }
}

function takeTransactionRead(outcome) {
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

exports.registerForEvent = onCall.named("registerForEvent",
  // 2026-04-28：minInstances: 1 暖機（消除 cold start tax、月成本約 NT$650 / 用戶體感從 3-5 秒 → < 1 秒）
  { region: "asia-east1", timeoutSeconds: 30, memory: "512MiB", minInstances: 1 },
  registrationGuards.withRegistrationErrorBoundary({ fn: "registerForEvent", HttpsError }, async (request) => {
    const startedAt = Date.now();
    const timing = { authMs: 0, txnMs: 0, postMs: 0, authStamped: false };
    let outcome = "ok";
    const stampAuth = () => {
      if (timing.authStamped) return;
      timing.authMs = Date.now() - startedAt;
      timing.authStamped = true;
    };
    try {
      return await (async () => {
    // ── 身份驗證 ──
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }
    const callerUid = request.auth.uid;

    const {
      eventId,
      participants,
      requestId,
      preferredTeamReservationTeamId,
      earlyBirdAccepted,
      earlyBirdExpectedCost,
    } = request.data || {};
    const safePreferredTeamReservationTeamId = sanitizeStr(preferredTeamReservationTeamId || "", 100);
    const earlyBirdAcceptedFlag = earlyBirdAccepted === true;
    const expectedEarlyBirdCost = Math.floor(Number(earlyBirdExpectedCost || 0));

    // ── 參數驗證 ──
    if (typeof eventId !== "string" || !eventId.trim()) {
      throw new HttpsError("invalid-argument", "eventId is required");
    }
    if (!Array.isArray(participants) || participants.length === 0 || participants.length > 10) {
      throw new HttpsError("invalid-argument", "participants must be an array (1-10)");
    }

    // ── 冪等性保護（T-087：去重文件改在交易內讀寫，與報名同生共死；鍵含函式名與呼叫者 UID）──
    // 取代原交易外 dedupRef.create()：交易失敗時去重文件仍在，同 requestId 重送會回假成功。
    // 沒帶或不合法的 requestId 不建去重文件，只靠交易內的重複報名檢查。
    const dedupRef = registrationGuards.buildRegistrationDedupeRef(db, "register", callerUid, requestId);
    if (!dedupRef) {
      console.warn("[registerForEvent] dedupe skipped", { function: "registerForEvent", reason: "REQUEST_ID_MISSING_OR_INVALID" });
    }

    // ── 強制 participants[0].userId === callerUid ──
    const firstParticipant = participants[0];
    if (!firstParticipant || firstParticipant.userId !== callerUid) {
      throw new HttpsError("permission-denied", "First participant must be the caller");
    }
    // ── T-087（Q3）：所有參與者都必須是呼叫者本人，第 2 位起必須帶 companionId ──
    if (!registrationGuards.areParticipantsOwnedByCaller(participants, callerUid)) {
      throw new HttpsError(
        "permission-denied",
        registrationGuards.REGISTRATION_GUARD_MESSAGES.PARTICIPANT_NOT_ALLOWED,
        "PARTICIPANT_NOT_ALLOWED"
      );
    }

    // ── sanitize 所有參與者 ──
    const sanitizedParticipants = participants.map((p, idx) => ({
      userId: sanitizeStr(p.userId, 100),
      userName: sanitizeStr(p.userName, 50),
      participantType: idx === 0 && !p.companionId ? "self" : "companion",
      companionId: p.companionId ? sanitizeStr(p.companionId, 100) : null,
      companionName: p.companionName ? sanitizeStr(p.companionName, 50) : null,
    }));

    // ── 預先查詢呼叫者資料（在 Transaction 外，避免 Transaction 內做非交易讀取）──
    const callerUserDoc = await findUserDocByUidOrLineUserId(callerUid);

    // ── Plan C：基本資料門檻（條款同意，或 gender + birthday + region 三欄齊全；活動條件在交易內判斷）──
    const _profileData = callerUserDoc?.data || null;
    if (registrationGuards.evaluateSignupProfile({ userData: _profileData, event: null, includesSelf: false }).missing.includes("base")) {
      throw new HttpsError("failed-precondition", "PROFILE_INCOMPLETE");
    }

    // ── Firestore Transaction ──
    stampAuth();
    const txnStart = Date.now();
    let result;
    // 交易耗時用 try/finally 量測（R-CODE-001：新增程式不用 .then() chain，Opus 審 P2）；callback 本體不動。
    try {
      result = await db.runTransaction(async (transaction) => {
      // T0（T-087）：交易第一個讀取＝去重文件；命中直接回存的結果，不寫任何東西、不扣早鳥點數
      // 按鈕加速③：活動直讀併進同一次 getAll（去重仍最先判斷，命中時不看活動讀取結果）
      const { dedupSnap, eventDirectSnap } = await readRegistrationDedupeAndEventDirectInTransaction(
        transaction,
        dedupRef,
        eventId
      );
      const dedupe = registrationGuards.decideRegistrationDedupe(dedupSnap, { fn: "register", callerUid, eventId });
      if (dedupe.status === "hit") {
        return { deduplicated: true, stored: dedupe.result };
      }
      if (dedupe.status === "conflict") {
        throw new HttpsError(
          "failed-precondition",
          registrationGuards.REGISTRATION_GUARD_MESSAGES.REQUEST_ID_CONFLICT,
          "REQUEST_ID_CONFLICT"
        );
      }
      if (dedupe.status === "foreign") {
        console.warn("[registerForEvent] dedupe skipped", { function: "registerForEvent", reason: "DEDUPE_DOC_FOREIGN" });
      }
      const shouldCreateDedupe = dedupe.status === "miss" && !!dedupRef;

      // T1: 讀取活動（用 id 欄位查詢，因 eventId 是邏輯 ID 非 Firestore doc ID）
      // 按鈕加速③：T0 直讀到且 id 相符就沿用；否則照舊走共用 helper（直讀＋id 欄位查詢）
      const eventDoc = pickRegistrationEventDirectSnap(eventDirectSnap, eventId)
        || await getEventDocByPublicIdInTransaction(transaction, eventId);
      if (!eventDoc) {
        throw new HttpsError("not-found", "EVENT_NOT_FOUND");
      }
      const eventRef = eventDoc.ref;
      const regDocRefs = sanitizedParticipants.map(() => eventDoc.ref.collection("registrations").doc());
      const regLockIds = sanitizedParticipants.map((p) => registrationLockId(p));
      const regLockRefs = regLockIds.map((lockId) => eventDoc.ref.collection("registrationLocks").doc(lockId));
      const ed = eventDoc.data();
      if (eventRef.path === reviewerDemo.REVIEWER_DEMO_EVENT_PATH && request.auth?.token?.reviewer !== true) {
        // 示範活動只開放審查帳號（token.reviewer === true）報名，其他人一律拒絕（只對這一個文件路徑生效；沿用 R-EVT-013 文案）
        throw new HttpsError(
          "failed-precondition",
          registrationGuards.REGISTRATION_GUARD_MESSAGES.EVENT_UNAVAILABLE,
          "EVENT_UNAVAILABLE"
        );
      }
      assertOrdinaryEventRegistrationAllowed(ed);
      const maxCount = ed.max || 0;
      const callerReservationUserData = {
        ...(callerUserDoc?.data || {}),
        uid: callerUid,
        lineUserId: callerUserDoc?.data?.lineUserId || callerUid,
        _docId: callerUserDoc?.docId || callerUserDoc?.data?._docId || "",
        docId: callerUserDoc?.docId || callerUserDoc?.data?.docId || "",
        preferredTeamReservationTeamId: safePreferredTeamReservationTeamId,
      };
      const reservationTeamIds = normalizeTeamReservationSummaries(ed)
        .filter((item) => item.reservedSlots > 0 || item.usedSlots > 0)
        .map((item) => item.teamId);
      // 按鈕加速③：俱樂部名額球隊、全部報名、報名鎖三組讀取都只依賴 eventDoc／ed，彼此不相依，同時發出。
      // 各自的結果（含讀取錯誤）留到改前的同一位置才取用，判斷順序與錯誤優先序不變。
      const [teamsRead, allRegsRead, lockDocsRead] = await Promise.all([
        settleTransactionRead(() => (reservationTeamIds.length
          ? loadTeamReservationTeamsForTransaction(transaction, reservationTeamIds)
          : [])),
        settleTransactionRead(() => transaction.get(eventDoc.ref.collection("registrations"))),
        settleTransactionRead(() => Promise.all(regLockRefs.map((ref) => transaction.get(ref)))),
      ]);
      const callerReservationStaffTeams = takeTransactionRead(teamsRead);
      const now = new Date();

      // T2: 驗證活動狀態
      if (ed.status === "ended") throw new HttpsError("failed-precondition", "EVENT_ENDED");
      if (ed.status === "cancelled") throw new HttpsError("failed-precondition", "EVENT_CANCELLED");

      // 檢查活動開始時間
      if (ed.date) {
        const startDate = parseEventStartDateInTaipei(ed.date);
        if (startDate && startDate <= now) {
          throw new HttpsError("failed-precondition", "EVENT_ENDED");
        }
      }

      // 報名開放時間檢查：早鳥報名可在開放前通過，但必須明確確認扣點。
      const registrationNotOpen = isEventRegistrationNotOpen(ed, now);
      const earlyBirdCost = normalizeEventEarlyBirdCost(ed.earlyBirdCost);
      const earlyBirdAvailable = isEventEarlyBirdAvailable(ed, now);
      const earlyBirdMode = registrationNotOpen && earlyBirdAcceptedFlag === true;
      if (registrationNotOpen) {
        if (!earlyBirdAcceptedFlag) {
          throw new HttpsError("failed-precondition", "REG_NOT_OPEN");
        }
        if (!earlyBirdAvailable) {
          throw new HttpsError("failed-precondition", "EARLY_BIRD_NOT_AVAILABLE");
        }
        if (expectedEarlyBirdCost !== earlyBirdCost) {
          throw new HttpsError("failed-precondition", "EARLY_BIRD_COST_CHANGED");
        }
        if (sanitizedParticipants.length !== 1 || sanitizedParticipants[0]?.participantType !== "self") {
          throw new HttpsError("failed-precondition", "EARLY_BIRD_SELF_ONLY");
        }
      } else if (earlyBirdAcceptedFlag && expectedEarlyBirdCost > 0 && expectedEarlyBirdCost !== earlyBirdCost) {
        throw new HttpsError("failed-precondition", "EARLY_BIRD_COST_CHANGED");
      }
      if (!registrationNotOpen && ed.status === "upcoming") {
        ed.status = "open";
      }

      // T2: 查詢所有報名（子集合直接查詢，Transaction 內確保一致性；讀取已在上方並行發出）
      const allRegsSnap = takeTransactionRead(allRegsRead);
      const allEventRegs = allRegsSnap.docs.map((d) => {
        const data = d.data();
        return {
          ...data,
          _docId: d.id,
          registeredAt: data.registeredAt?.toDate?.()?.toISOString?.() || data.registeredAt,
        };
      });

      // T2（T-087）：黑名單四態，只擋 operator（被擋但曾有任何報名紀錄仍可報名；管理員不豁免）
      if (registrationGuards.isEventBlockedForCaller(ed, callerUid, allEventRegs)) {
        throw new HttpsError(
          "failed-precondition",
          registrationGuards.REGISTRATION_GUARD_MESSAGES.EVENT_UNAVAILABLE,
          "EVENT_UNAVAILABLE"
        );
      }
      const lockDocs = takeTransactionRead(lockDocsRead);

      // T3: 重複報名檢查
      const selfParticipantKeys = new Set(
        sanitizedParticipants
          .filter((p) => p.participantType !== "companion")
          .map((p) => registrationUniqueKey(p))
      );
      const participantsIncludeSelf = selfParticipantKeys.size > 0;
      const hasActive = participantsIncludeSelf && allEventRegs.some((r) => {
        const status = sanitizeStr(r.status, 32);
        if (status !== "confirmed" && status !== "waitlisted") return false;
        const participantType = sanitizeStr(r.participantType, 32) || "self";
        if (participantType === "companion" || sanitizeStr(r.companionId, 128)) return false;
        return selfParticipantKeys.has(registrationUniqueKey(r));
      });
      if (hasActive) {
        throw new HttpsError("already-exists", "ALREADY_REGISTERED");
      }

      // T3: 活動要求性別／生日而本人沒填 → 請先補資料（填了但不合的判斷在下面兩段）
      const signupProfile = registrationGuards.evaluateSignupProfile({
        userData: callerUserDoc?.data || null,
        event: ed,
        includesSelf: participantsIncludeSelf,
      });
      if (signupProfile.missing.includes("gender") || signupProfile.missing.includes("birthday")) {
        throw new HttpsError("failed-precondition", "PROFILE_INCOMPLETE");
      }

      // T3: 性別限制檢查（使用 Transaction 前預查的 callerUserDoc，避免 Transaction 內非交易讀取）
      if (participantsIncludeSelf && ed.genderRestrictionEnabled && ed.allowedGender) {
        const allowedGender = normalizeBinaryGenderForRegistration(ed.allowedGender);
        if (allowedGender) {
          const normalizedGender = normalizeBinaryGenderForRegistration(callerUserDoc?.data?.gender);
          if (!normalizedGender || normalizedGender !== allowedGender) {
            throw new HttpsError("failed-precondition", "GENDER_RESTRICTED");
          }
        }
      }

      // T3（T-087）：年齡限制，只檢查本人；基準日＝活動開始日（台北時區），解析失敗用現在
      if (participantsIncludeSelf) {
        const ageRejection = registrationGuards.evaluateMinAgeRestriction({
          minAge: ed.minAge,
          userData: callerUserDoc?.data || null,
          eventStart: parseEventStartDateInTaipei(ed.date),
          now,
        });
        if (ageRejection) {
          throw new HttpsError("failed-precondition", ageRejection.message, ageRejection.code);
        }
      }

      // T3: 俱樂部限制檢查（使用預查的 callerUserDoc）
      // 合併 creatorTeamIds（新欄位）與 creatorTeamId（舊欄位）向後相容
      const eventLimitedTeamIds = normalizeStringList(ed.creatorTeamIds);
      if (ed.creatorTeamId && typeof ed.creatorTeamId === "string" && !eventLimitedTeamIds.includes(ed.creatorTeamId)) {
        eventLimitedTeamIds.push(ed.creatorTeamId);
      }
      if (ed.teamOnly && eventLimitedTeamIds.length > 0) {
        const callerTeamIds = getUserTeamIds(callerUserDoc?.data);
        let isMember = eventLimitedTeamIds.some((tid) => callerTeamIds.includes(tid));
        // 補充檢查：球隊職員（主席/經理/教練）也視為球隊成員
        if (!isMember && callerUserDoc) {
          const callerDocId = callerUserDoc.docId || "";
          const callerNames = [callerUserDoc.data?.name, callerUserDoc.data?.displayName].filter(Boolean);
          const uidCandidates = [callerUid, callerDocId].filter(Boolean);
          for (const tid of eventLimitedTeamIds) {
            const teamSnap = await transaction.get(db.collection("teams").doc(tid));
            const td = teamSnap.exists ? teamSnap.data() : null;
            if (!td) continue;
            const leaderUids = Array.isArray(td.leaderUids) ? td.leaderUids : (td.leaderUid ? [td.leaderUid] : []);
            const coachUids = Array.isArray(td.coachUids) ? td.coachUids : [];
            const isStaff =
              (td.captainUid && uidCandidates.includes(td.captainUid)) ||
              leaderUids.some((u) => uidCandidates.includes(u)) ||
              coachUids.some((u) => uidCandidates.includes(u));
            if (isStaff) { isMember = true; break; }
          }
        }
        if (!isMember) {
          throw new HttpsError("failed-precondition", "TEAM_RESTRICTED");
        }
      }

      // T4-T5: 判定 confirmed/waitlisted 並寫入
      const firestoreActiveRegs = allEventRegs.filter(
        (r) => r.status !== "cancelled" && r.status !== "removed"
      );

      const registrations = [];
      let newConfirmed = 0;
      let newWaitlisted = 0;
      const nowTimestamp = Timestamp.now();
      const nowISOString = nowTimestamp.toDate().toISOString();
      const plannedKeys = new Set(firestoreActiveRegs.map((r) => registrationUniqueKey(r)));
      const plannedActiveRegs = firestoreActiveRegs.map((r) => ({ ...r }));
      let earlyBirdCharged = false;
      let earlyBirdChargedCost = 0;

      // T3.5（2026-11-07 站長定案 F1）：名單有空洞（人數＜名額但仍有候補）時，先依序把空位補給既有候補，
      // 再判定新報名者，避免新報名者越過所有候補直接正取。交易讀先於寫：有遞補才讀 activityRecords，
      // 遞補的寫入放在報名迴圈之後（早鳥扣點的交易內讀取在迴圈裡）。
      // 無上限活動不在此遞補：新報名者本來就正取，殘留候補由 cancelRegistration 的無上限正規化處理。
      const holePromotedCandidates = Number(maxCount) > 0
        ? promoteWaitlistForAvailableSeats(
          { ...ed, id: eventId, max: maxCount },
          plannedActiveRegs,
          { excludeCourseLinkedCandidates: isCourseLinkedEventData(ed) }
        )
        : [];
      const holePromotionArs = holePromotedCandidates.some((r) => r.participantType !== "companion")
        ? (await transaction.get(eventDoc.ref.collection("activityRecords"))).docs
          .map((d) => ({ ...d.data(), _docId: d.id }))
        : [];

      for (let idx = 0; idx < sanitizedParticipants.length; idx++) {
        const p = sanitizedParticipants[idx];
        const dupKey = registrationUniqueKey(p);
        const lockExists = lockDocs[idx]?.exists;

        // 同行者重複檢查
        const existing = allEventRegs.find((r) => {
          if (r.status === "cancelled" || r.status === "removed") return false;
          return registrationUniqueKey(r) === dupKey;
        });
        if (existing || plannedKeys.has(dupKey) || lockExists) {
          if (p.participantType !== "companion") {
            throw new HttpsError("already-exists", "ALREADY_REGISTERED");
          }
          continue;
        }

        // team-split: resolve teamKey
        let teamKey = undefined;
        if (ed.teamSplit && ed.teamSplit.enabled) {
          const tsMode = ed.teamSplit.mode;
          const tsTeams = Array.isArray(ed.teamSplit.teams) ? ed.teamSplit.teams : [];
          if (tsMode === "self-select") {
            // self-select: 從 request body 讀取用戶選擇（僅第一人=self，同行者跟隨）
            const userSelected = idx === 0
              ? (typeof request.data.teamKey === "string" ? request.data.teamKey : null)
              : (typeof request.data.teamKey === "string" ? request.data.teamKey : null);
            teamKey = userSelected && ["A","B","C","D"].includes(userSelected) ? userSelected : null;
          } else if (tsMode === "random" && tsTeams.length > 0) {
            // random: 平衡分配（與前端 _resolveTeamKey 演算法一致）
            // ⚠️ 修改此邏輯時必須同步 js/modules/event/event-team-split.js _resolveTeamKey
            const validKeys = new Set(tsTeams.map(t => t.key));
            const counts = {};
            tsTeams.forEach(t => { counts[t.key] = 0; });
            plannedActiveRegs
              .filter(r => r.status === "confirmed" && r.teamKey && validKeys.has(r.teamKey))
              .forEach(r => { counts[r.teamKey] = (counts[r.teamKey] || 0) + 1; });
            teamKey = tsTeams.reduce((min, t) =>
              (counts[t.key] || 0) < (counts[min.key] || 0) ? t : min
            ).key;
          } else if (tsMode === "manual") {
            teamKey = null;
          }
        }

        const reg = {
          id: "reg_" + Date.now() + "_" + Math.random().toString(36).slice(2, 5),
          eventId,
          userId: p.userId,
          userName: p.userName,
          participantType: p.participantType,
          companionId: p.companionId || null,
          companionName: p.companionName || null,
          status: "waitlisted",
          promotionOrder: idx,
          registeredAt: nowTimestamp,
        };
        if (p.participantType === "self") {
          reg.identitySnapshot = buildMainPublicIdentitySnapshot(callerUserDoc?.data || {}, callerUid);
        }
        const seatDecision = decideRegistrationSeat(
          { ...ed, id: eventId, max: maxCount },
          plannedActiveRegs,
          reg,
          p.participantType === "self" ? callerReservationUserData : {},
          p.participantType === "self" ? callerReservationStaffTeams : []
        );
        const status = seatDecision.status;
        if (teamKey !== undefined) reg.teamKey = teamKey;

        if (earlyBirdMode && p.participantType === "self") {
          if (status !== "confirmed") {
            throw new HttpsError("failed-precondition", "EARLY_BIRD_FULL");
          }
          const callerUserDocId = callerUserDoc?.docId || "";
          if (!callerUserDocId) {
            throw new HttpsError("failed-precondition", "EARLY_BIRD_NOT_AVAILABLE");
          }
          const callerUserRef = db.collection("users").doc(callerUserDocId);
          const callerUserSnap = await transaction.get(callerUserRef);
          const balance = Math.floor(Number(callerUserSnap.exists ? (callerUserSnap.data()?.exp || 0) : 0));
          if (!Number.isFinite(balance) || balance < earlyBirdCost) {
            throw new HttpsError("failed-precondition", "EARLY_BIRD_INSUFFICIENT_EXP");
          }
          const timeStr =
            `${String(now.getMonth() + 1).padStart(2, "0")}/${String(now.getDate()).padStart(2, "0")} ` +
            `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
          const safeEventTitle = String(ed.title || eventId || "活動").trim().slice(0, 80);
          reg.earlyBird = true;
          reg.earlyBirdCost = earlyBirdCost;
          reg.earlyBirdChargedAt = nowTimestamp;
          reg.earlyBirdRefunded = false;
          reg.earlyBirdPolicyVersion = 1;
          transaction.update(callerUserRef, {
            exp: FieldValue.increment(-earlyBirdCost),
            updatedAt: FieldValue.serverTimestamp(),
          });
          transaction.create(db.collection("expLogs").doc(), {
            time: timeStr,
            uid: callerUserSnap.data()?.uid || callerUserSnap.data()?.lineUserId || callerUserDocId,
            target: callerUserSnap.data()?.displayName || callerUserSnap.data()?.name || callerUid,
            amount: `-${earlyBirdCost}`,
            reason: `早鳥報名：${safeEventTitle}`,
            operator: "系統",
            operatorUid: callerUid,
            ruleKey: "early_bird_registration",
            eventId,
            createdAt: FieldValue.serverTimestamp(),
          });
          transaction.create(db.collection("operationLogs").doc(), buildOperationLogPayload({
            operator: "系統",
            type: "early_bird_registration",
            typeName: "早鳥報名",
            content: `「${p.userName || callerUid}」早鳥報名「${safeEventTitle}」扣除 ${earlyBirdCost} 積分`,
            now,
          }));
          earlyBirdCharged = true;
          earlyBirdChargedCost = earlyBirdCost;
        }

        transaction.set(regDocRefs[idx], reg);
        transaction.set(regLockRefs[idx], {
          key: regLockIds[idx],
          eventId,
          userId: p.userId,
          participantType: p.participantType,
          companionId: p.companionId || null,
          registrationDocId: regDocRefs[idx].id,
          status: "active",
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
        // 儲存帶有統一時間源的副本供 rebuildOccupancy 使用
        registrations.push({ ...reg, _docId: regDocRefs[idx].id, registeredAt: nowISOString });
        plannedKeys.add(dupKey);
        plannedActiveRegs.push({ ...reg, _docId: regDocRefs[idx].id, registeredAt: nowISOString });

        if (status === "confirmed") {
          newConfirmed++;
        } else {
          newWaitlisted++;
        }
      }

      // T6: 寫入 activityRecord（僅 self，不含 companion）
      const selfReg = registrations.find((r) => r.participantType === "self");
      let activityRecordDocId = null;
      if (selfReg) {
        const dateParts = (ed.date || "").split(" ")[0].split("/");
        const dateStr = dateParts.length >= 3 ? `${dateParts[1]}/${dateParts[2]}` : "";
        const arRef = eventDoc.ref.collection("activityRecords").doc();
        const arData = {
          eventId,
          name: ed.title || "",
          date: dateStr,
          status: selfReg.status === "waitlisted" ? "waitlisted" : "registered",
          uid: callerUid,
          eventType: ed.type || "",
          createdAt: FieldValue.serverTimestamp(),
        };
        transaction.set(arRef, arData);
        activityRecordDocId = arRef.id;
      }

      // T6.5（F1）：空洞遞補寫入，欄位與 cancelRegistration 的遞補一致
      for (const candidate of holePromotedCandidates) {
        const promoUpdate = {
          status: "confirmed",
          promotedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        };
        if (candidate.teamSeatSource) promoUpdate.teamSeatSource = candidate.teamSeatSource;
        if (isCourseLinkedRegistrationData(candidate)) {
          promoUpdate.courseRosterOverride = "confirmed";
          promoUpdate.courseRosterOverrideSource = "capacity";
        }
        transaction.update(eventDoc.ref.collection("registrations").doc(candidate._docId), promoUpdate);
        if (candidate.participantType === "companion") continue;
        const ar = findActivityRecordForRegistration(holePromotionArs, candidate, "waitlisted");
        if (ar) {
          transaction.update(eventDoc.ref.collection("activityRecords").doc(ar._docId), { status: "registered" });
        }
      }

      // T7: 更新 event occupancy（plannedActiveRegs＝既有有效報名〔含 T3.5 遞補〕＋本次新報名）
      const occupancy = rebuildOccupancy({ ...ed, max: maxCount, status: ed.status }, plannedActiveRegs);
      const eventProjection = {
        ...occupancy,
        status: earlyBirdMode ? "upcoming" : occupancy.status,
      };

      transaction.update(eventRef, {
        current: eventProjection.current,
        realCurrent: eventProjection.realCurrent,
        waitlist: eventProjection.waitlist,
        participants: eventProjection.participants,
        waitlistNames: eventProjection.waitlistNames,
        participantsWithUid: eventProjection.participantsWithUid,
        waitlistWithUid: eventProjection.waitlistWithUid,
        teamReservationSummaries: eventProjection.teamReservationSummaries,
        schemaVersion: 2,
        status: eventProjection.status,
      });

      const txResult = {
        registrations: registrations.map((r) => ({
          id: r.id,
          docId: r._docId,
          status: r.status,
          userId: r.userId,
          participantType: r.participantType,
          identitySnapshot: r.identitySnapshot || null,
          teamReservationTeamId: r.teamReservationTeamId || null,
          teamReservationTeamName: r.teamReservationTeamName || null,
          teamSeatSource: r.teamSeatSource || null,
          earlyBird: r.earlyBird === true,
          earlyBirdCost: Number(r.earlyBirdCost || 0) || 0,
          earlyBirdRefunded: r.earlyBirdRefunded === true,
        })),
        event: eventProjection,
        confirmed: newConfirmed,
        waitlisted: newWaitlisted,
        activityRecordDocId,
        eventData: { title: ed.title || "", date: ed.date || "", location: ed.location || "", type: ed.type || "" },
        earlyBirdCharged,
        earlyBirdCost: earlyBirdChargedCost,
        promoted: holePromotedCandidates.map((r) => ({
          id: r.id,
          docId: r._docId,
          userId: r.userId,
          userName: r.userName,
          participantType: r.participantType,
          courseLinked: isCourseLinkedRegistrationData(r),
        })),
      };
      // T8（T-087）：同交易建立去重文件（最後一個寫入、之後沒有讀取），只存精簡結果
      if (shouldCreateDedupe) {
        transaction.create(dedupRef, registrationGuards.buildRegistrationDedupeDoc({
          fn: "register",
          callerUid,
          eventId,
          result: registrationGuards.pickRegisterDedupeResult(txResult),
          nowMs: Date.now(),
          FieldValue,
          Timestamp,
        }));
      }
      return txResult;
    });
    } finally {
      timing.txnMs = Date.now() - txnStart;
    }

    // 去重命中：直接回存的結果，不跑後置操作（不重發站內信、不重複加 EXP、不重寫 audit）
    if (result.deduplicated === true) {
      return { success: true, deduplicated: true, ...result.stored };
    }

    // ── Transaction 成功：交易成功後的 best-effort 後置操作（等待完成、失敗只記錄） ──
    const postStart = Date.now();
    try {
    const postOps = [];

    // P1: auditLog
    postOps.push(
      writeAuditEntryInternal({
        action: "event_signup",
        targetType: "event",
        targetId: eventId,
        targetLabel: result.eventData.title,
        result: "success",
        source: "cloud_function",
        meta: {
          eventId,
          statusTo: result.registrations[0]?.status || "confirmed",
          earlyBird: result.earlyBirdCharged === true,
          earlyBirdCost: result.earlyBirdCost || 0,
          pointsSpent: result.earlyBirdCharged ? result.earlyBirdCost : 0,
          refundPolicy: result.earlyBirdCharged ? "event_cancel_refund_user_cancel_no_refund" : "",
        },
        actorUid: callerUid,
      })
    );

    // P2: 站內信（本人報名成功、P4 空洞遞補者）統一由 registration-notify 發送，收件人只取自交易結果
    const selfReg = result.registrations.find((r) => r.participantType === "self");
    postOps.push(registrationNotify.notifyRegistrationResult(
      { fn: "registerForEvent", result, callerUid, eventId, requestId },
      registrationNotifyDeps
    ));

    // P3: adjustExp（僅 confirmed 才加分）
    if (selfReg && selfReg.status === "confirmed" && !result.earlyBirdCharged) {
      postOps.push(
        adjustExpInternal({
          targetUid: callerUid,
          amount: 10,
          reason: `報名活動：${result.eventData.title}`,
          ruleKey: "register_activity",
          operatorUid: callerUid,
          dedupKey: `regexp_${callerUid}_${eventId}`,
          ...(callerUserDoc && callerUserDoc.docId ? { targetUser: callerUserDoc } : {}),
        })
      );
    }

    // P4（F1）：空洞遞補者的 EXP 與 operationLog（通知在 P2：同組同行者只通知主報名者一次），文案同 cancelRegistration P2／P5；
    // EXP 照報名規則只給本人（cancelRegistration 對同行者逐筆加分，未對齊）
    for (const promoted of result.promoted || []) {
      if (promoted.participantType !== "companion" && !promoted.courseLinked) {
        postOps.push(
          adjustExpInternal({
            targetUid: promoted.userId,
            amount: 10,
            reason: `候補遞補報名：${result.eventData.title}`,
            ruleKey: "register_activity",
            operatorUid: callerUid,
            dedupKey: `regexp_${promoted.userId}_${eventId}`,
          })
        );
      }
      const now = new Date();
      const timeStr = `${String(now.getMonth() + 1).padStart(2, "0")}/${String(now.getDate()).padStart(2, "0")} ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
      postOps.push(
        db.collection("operationLogs").add({
          type: "auto_promote",
          typeName: "自動遞補",
          content: `活動「${result.eventData.title}」候補 ${promoted.userName || "?"} 自動遞補為正取`,
          operator: "系統",
          actorUid: callerUid,
          eventId: eventId,
          time: timeStr,
          createdAt: FieldValue.serverTimestamp(),
        })
      );
    }

    // 非同步執行所有後置操作
    await settleBestEffortPostCommitOps("registerForEvent", postOps);
    } finally {
      timing.postMs = Date.now() - postStart;
    }

    return {
      success: true,
      registrations: result.registrations,
      event: result.event,
      confirmed: result.confirmed,
      waitlisted: result.waitlisted,
      earlyBirdCharged: result.earlyBirdCharged === true,
      earlyBirdCost: result.earlyBirdCost || 0,
    };
      })();
    } catch (error) {
      if (!timing.authStamped) stampAuth();
      outcome = registrationCallableTimingOutcome(error);
      throw error;
    } finally {
      logRegistrationCallableTiming("registerForEvent", startedAt, timing, outcome);
    }
  })
);

// ═══════════════════════════════════════════════════════════════
//  Course-linked event editing and roster management
// ═══════════════════════════════════════════════════════════════

const COURSE_LINKED_EVENT_EDIT_ALLOWED_KEYS = new Set([
  "title", "type", "location", "date", "startTimestamp", "endTimestamp",
  "fee", "feeEnabled", "max", "minAge", "notes", "image", "imageVariants",
  "sportTag", "regOpenTime", "gradient", "teamOnly",
  "genderRestrictionEnabled", "allowedGender", "privateEvent",
  "socialLinksEnabled", "socialLinks", "earlyBirdEnabled", "earlyBirdCost",
  "earlyBirdPolicyVersion", "regionEnabled", "region", "cities",
  "creatorTeamId", "creatorTeamName", "creatorTeamIds", "creatorTeamNames",
  "delegates", "delegateUids", "teamSplit",
  "gpsEnabled", "lat", "lng", "mapAddress", "mapPlaceId", "mapProvider",
  "mapLocationConfirmed", "mapLocationUpdatedAt", "status",
]);
const COURSE_LINKED_EVENT_ADDON_KEYS = new Set([
  "fee", "feeEnabled", "genderRestrictionEnabled", "allowedGender", "privateEvent",
  "teamSplit", "socialLinksEnabled", "socialLinks", "earlyBirdEnabled",
  "earlyBirdCost", "earlyBirdPolicyVersion", "gpsEnabled", "lat", "lng",
  "mapAddress", "mapPlaceId", "mapProvider", "mapLocationConfirmed",
  "mapLocationUpdatedAt",
]);
const COURSE_LINKED_EVENT_TEAM_SCOPE_KEYS = new Set([
  "teamOnly", "creatorTeamId", "creatorTeamName", "creatorTeamIds", "creatorTeamNames",
]);
const COURSE_LINKED_EVENT_DELEGATE_KEYS = new Set(["delegates", "delegateUids"]);

async function settleBestEffortPostCommitOps(label, postOps = []) {
  try {
    const outcomes = await Promise.allSettled(Array.isArray(postOps) ? postOps : []);
    const failures = outcomes
      .filter((outcome) => outcome.status === "rejected")
      .map((outcome) => ({
        code: sanitizeStr(outcome.reason?.code, 80) || "unknown",
        message: sanitizeStr(outcome.reason?.message || outcome.reason, 500) || "unknown",
      }));
    if (failures.length) {
      console.error("[bestEffortPostCommitOps]", {
        label: sanitizeStr(label, 80) || "post_commit",
        failureCount: failures.length,
        failures: failures.slice(0, 10),
      });
    }
    return { failureCount: failures.length, outcomes };
  } catch (error) {
    console.error("[bestEffortPostCommitOpsInspection]", {
      label: sanitizeStr(label, 80) || "post_commit",
      code: sanitizeStr(error?.code, 80) || "unknown",
      message: sanitizeStr(error?.message || error, 500) || "unknown",
    });
    return { failureCount: 1, outcomes: [] };
  }
}

function sanitizeJsonValue(value, maxLength, fieldName) {
  if (value === null) return null;
  try {
    const json = JSON.stringify(value);
    if (!json || json.length > maxLength) {
      throw new HttpsError("invalid-argument", `${fieldName} is invalid`);
    }
    return JSON.parse(json);
  } catch (error) {
    if (error instanceof HttpsError) throw error;
    throw new HttpsError("invalid-argument", `${fieldName} is invalid`);
  }
}

function normalizeCallableEventTimestamp(value, fieldName, allowNull = true) {
  if (value === null && allowNull) return null;
  if (value instanceof Timestamp) return value;
  if (value instanceof Date && Number.isFinite(value.getTime())) return Timestamp.fromDate(value);
  if (value && Number.isFinite(value.seconds ?? value._seconds)) {
    return new Timestamp(
      Number(value.seconds ?? value._seconds),
      Number(value.nanoseconds ?? value._nanoseconds ?? 0)
    );
  }
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) {
    throw new HttpsError("invalid-argument", `${fieldName} is invalid`);
  }
  return Timestamp.fromDate(parsed);
}

function normalizeCallableEventIsoString(value, fieldName) {
  if (value === null) return null;
  let parsed = null;
  if (value instanceof Timestamp) parsed = value.toDate();
  else if (value instanceof Date) parsed = value;
  else if (value && Number.isFinite(value.seconds ?? value._seconds)) {
    const seconds = Number(value.seconds ?? value._seconds);
    const nanoseconds = Number(value.nanoseconds ?? value._nanoseconds ?? 0);
    parsed = new Date((seconds * 1000) + Math.floor(nanoseconds / 1_000_000));
  } else if (typeof value === "string" && value.trim()) {
    parsed = new Date(value.trim());
  }
  if (!parsed || !Number.isFinite(parsed.getTime())) {
    throw new HttpsError("invalid-argument", `${fieldName} is invalid`);
  }
  return parsed.toISOString();
}

function sanitizeCourseLinkedEventTeamSplit(rawTeamSplit) {
  if (rawTeamSplit === null) return null;
  if (!rawTeamSplit || typeof rawTeamSplit !== "object" || Array.isArray(rawTeamSplit)) {
    throw new HttpsError("invalid-argument", "teamSplit is invalid");
  }
  let serialized = "";
  try {
    serialized = JSON.stringify(rawTeamSplit);
  } catch (_) {
    throw new HttpsError("invalid-argument", "teamSplit is invalid");
  }
  if (!serialized || serialized.length > 100_000) {
    throw new HttpsError("invalid-argument", "teamSplit is invalid");
  }
  const allowedKeys = new Set([
    "enabled", "mode", "balanceCap", "selfSelectLockHours", "lockAt", "teams",
  ]);
  if (Object.keys(rawTeamSplit).some((key) => !allowedKeys.has(key))) {
    throw new HttpsError("invalid-argument", "teamSplit is invalid");
  }
  if (typeof rawTeamSplit.enabled !== "boolean") {
    throw new HttpsError("invalid-argument", "teamSplit.enabled is invalid");
  }
  const mode = sanitizeStr(rawTeamSplit.mode, 32);
  if (!["random", "self-select", "manual"].includes(mode)) {
    throw new HttpsError("invalid-argument", "teamSplit.mode is invalid");
  }
  if (typeof rawTeamSplit.balanceCap !== "boolean") {
    throw new HttpsError("invalid-argument", "teamSplit.balanceCap is invalid");
  }
  const lockHours = Number(rawTeamSplit.selfSelectLockHours ?? 0);
  if (!Number.isInteger(lockHours) || lockHours < 0 || lockHours > 168) {
    throw new HttpsError("invalid-argument", "teamSplit.selfSelectLockHours is invalid");
  }
  if (!Array.isArray(rawTeamSplit.teams) || rawTeamSplit.teams.length < 2 || rawTeamSplit.teams.length > 4) {
    throw new HttpsError("invalid-argument", "teamSplit.teams is invalid");
  }
  const seenKeys = new Set();
  const teams = rawTeamSplit.teams.map((team) => {
    if (!team || typeof team !== "object" || Array.isArray(team)) {
      throw new HttpsError("invalid-argument", "teamSplit.teams is invalid");
    }
    const key = sanitizeStr(team.key, 8).toUpperCase();
    const color = sanitizeStr(team.color, 32);
    const name = sanitizeStr(team.name, 40);
    if (!/^[A-D]$/.test(key) || seenKeys.has(key) || !color || !name) {
      throw new HttpsError("invalid-argument", "teamSplit.teams is invalid");
    }
    seenKeys.add(key);
    return { key, color, name };
  });
  const lockAt = mode === "self-select" && rawTeamSplit.lockAt != null
    ? normalizeCallableEventTimestamp(rawTeamSplit.lockAt, "teamSplit.lockAt")
    : null;
  return {
    enabled: rawTeamSplit.enabled,
    mode,
    balanceCap: rawTeamSplit.balanceCap,
    selfSelectLockHours: lockHours,
    lockAt,
    teams,
  };
}

function sanitizeCourseLinkedEventUpdates(rawUpdates) {
  if (!rawUpdates || typeof rawUpdates !== "object" || Array.isArray(rawUpdates)) {
    throw new HttpsError("invalid-argument", "updates is required");
  }
  const rawKeys = Object.keys(rawUpdates);
  const unknownKey = rawKeys.find((key) => !COURSE_LINKED_EVENT_EDIT_ALLOWED_KEYS.has(key));
  if (unknownKey) {
    throw new HttpsError("invalid-argument", "UNSUPPORTED_EVENT_UPDATE_FIELD", {
      code: "UNSUPPORTED_EVENT_UPDATE_FIELD",
      field: sanitizeStr(unknownKey, 80),
    });
  }
  if (!rawKeys.length) throw new HttpsError("invalid-argument", "updates is required");

  const updates = {};
  const stringLimits = {
    title: 120,
    type: 40,
    location: 160,
    date: 80,
    notes: 500,
    image: 4_000_000,
    sportTag: 80,
    regOpenTime: 120,
    gradient: 240,
    allowedGender: 20,
    region: 80,
    creatorTeamId: 100,
    creatorTeamName: 120,
    mapAddress: 240,
    mapPlaceId: 180,
    mapProvider: 40,
  };
  for (const [key, maxLength] of Object.entries(stringLimits)) {
    if (!Object.prototype.hasOwnProperty.call(rawUpdates, key)) continue;
    if (rawUpdates[key] === null && ["image", "regOpenTime", "creatorTeamId", "creatorTeamName", "mapAddress", "mapPlaceId", "mapProvider"].includes(key)) {
      updates[key] = null;
      continue;
    }
    if (typeof rawUpdates[key] !== "string") {
      throw new HttpsError("invalid-argument", `${key} is invalid`);
    }
    updates[key] = sanitizeStr(rawUpdates[key], maxLength);
  }
  if (Object.prototype.hasOwnProperty.call(updates, "mapProvider") && updates.mapProvider !== null && !["google", "manual"].includes(updates.mapProvider)) {
    throw new HttpsError("invalid-argument", "mapProvider is invalid");
  }
  if (Object.prototype.hasOwnProperty.call(updates, "title") && !updates.title) {
    throw new HttpsError("invalid-argument", "title is required");
  }
  if (Object.prototype.hasOwnProperty.call(updates, "location") && !updates.location) {
    throw new HttpsError("invalid-argument", "location is required");
  }

  const booleanKeys = [
    "feeEnabled", "teamOnly", "genderRestrictionEnabled", "privateEvent",
    "socialLinksEnabled", "earlyBirdEnabled", "regionEnabled", "gpsEnabled",
    "mapLocationConfirmed",
  ];
  for (const key of booleanKeys) {
    if (!Object.prototype.hasOwnProperty.call(rawUpdates, key)) continue;
    if (typeof rawUpdates[key] !== "boolean") {
      throw new HttpsError("invalid-argument", `${key} is invalid`);
    }
    updates[key] = rawUpdates[key];
  }

  const nonNegativeNumberKeys = ["fee", "max", "minAge"];
  for (const key of nonNegativeNumberKeys) {
    if (!Object.prototype.hasOwnProperty.call(rawUpdates, key)) continue;
    const numberValue = Number(rawUpdates[key]);
    if (!Number.isFinite(numberValue) || numberValue < 0 || numberValue > 100000 || (["max", "minAge"].includes(key) && !Number.isInteger(numberValue))) {
      throw new HttpsError("invalid-argument", `${key} is invalid`);
    }
    updates[key] = numberValue;
  }
  if (Object.prototype.hasOwnProperty.call(rawUpdates, "earlyBirdCost")) {
    const numberValue = Number(rawUpdates.earlyBirdCost);
    if (!Number.isInteger(numberValue) || numberValue < 0 || numberValue > 500) {
      throw new HttpsError("invalid-argument", "earlyBirdCost is invalid");
    }
    updates.earlyBirdCost = numberValue;
  }
  if (Object.prototype.hasOwnProperty.call(rawUpdates, "earlyBirdPolicyVersion")) {
    const value = rawUpdates.earlyBirdPolicyVersion;
    if (value === null) updates.earlyBirdPolicyVersion = null;
    else if (Number.isFinite(Number(value))) updates.earlyBirdPolicyVersion = Math.trunc(Number(value));
    else throw new HttpsError("invalid-argument", "earlyBirdPolicyVersion is invalid");
  }
  for (const key of ["lat", "lng"]) {
    if (!Object.prototype.hasOwnProperty.call(rawUpdates, key)) continue;
    if (rawUpdates[key] === null) updates[key] = null;
    else {
      const numberValue = Number(rawUpdates[key]);
      const min = key === "lat" ? -90 : -180;
      const max = key === "lat" ? 90 : 180;
      if (!Number.isFinite(numberValue) || numberValue < min || numberValue > max) {
        throw new HttpsError("invalid-argument", `${key} is invalid`);
      }
      updates[key] = numberValue;
    }
  }

  for (const key of ["startTimestamp", "endTimestamp"]) {
    if (!Object.prototype.hasOwnProperty.call(rawUpdates, key)) continue;
    updates[key] = normalizeCallableEventTimestamp(rawUpdates[key], key);
  }
  if (Object.prototype.hasOwnProperty.call(rawUpdates, "mapLocationUpdatedAt")) {
    updates.mapLocationUpdatedAt = normalizeCallableEventIsoString(rawUpdates.mapLocationUpdatedAt, "mapLocationUpdatedAt");
  }

  if (Object.prototype.hasOwnProperty.call(rawUpdates, "imageVariants")) {
    updates.imageVariants = sanitizeJsonValue(rawUpdates.imageVariants, 100_000, "imageVariants");
  }
  if (Object.prototype.hasOwnProperty.call(rawUpdates, "teamSplit")) {
    updates.teamSplit = sanitizeCourseLinkedEventTeamSplit(rawUpdates.teamSplit);
  }
  if (Object.prototype.hasOwnProperty.call(rawUpdates, "socialLinks")) {
    const links = Array.isArray(rawUpdates.socialLinks) ? rawUpdates.socialLinks.slice(0, 10) : null;
    if (!links) throw new HttpsError("invalid-argument", "socialLinks is invalid");
    updates.socialLinks = sanitizeJsonValue(links, 20_000, "socialLinks");
  }
  for (const key of ["cities", "creatorTeamIds", "creatorTeamNames", "delegateUids"]) {
    if (!Object.prototype.hasOwnProperty.call(rawUpdates, key)) continue;
    if (!Array.isArray(rawUpdates[key])) throw new HttpsError("invalid-argument", `${key} is invalid`);
    const maxItems = key === "delegateUids" ? 3 : 50;
    const maxLength = key === "creatorTeamNames" ? 120 : 100;
    updates[key] = Array.from(new Set(rawUpdates[key]
      .map((value) => sanitizeStr(value, maxLength))
      .filter(Boolean)))
      .slice(0, maxItems);
  }
  if (Object.prototype.hasOwnProperty.call(rawUpdates, "delegates")) {
    if (!Array.isArray(rawUpdates.delegates)) throw new HttpsError("invalid-argument", "delegates is invalid");
    updates.delegates = rawUpdates.delegates
      .map((delegate) => ({
        uid: sanitizeStr(delegate?.uid, 128),
        name: sanitizeStr(delegate?.name, 80),
      }))
      .filter((delegate) => delegate.uid)
      .slice(0, 3);
  }
  if (Object.prototype.hasOwnProperty.call(rawUpdates, "status")) {
    const status = sanitizeStr(rawUpdates.status, 32);
    if (!["upcoming", "open", "full"].includes(status)) {
      throw new HttpsError("invalid-argument", "status is invalid");
    }
    updates.status = status;
  }
  return updates;
}

function validateCourseLinkedEventProjection(eventData, updates) {
  const projected = { ...(eventData || {}), ...(updates || {}) };
  const earlyBirdKeys = new Set(["earlyBirdEnabled", "earlyBirdCost", "earlyBirdPolicyVersion"]);
  if (Object.keys(updates).some((key) => earlyBirdKeys.has(key)) && projected.earlyBirdEnabled === true) {
    const cost = Number(projected.earlyBirdCost);
    if (!Number.isInteger(cost) || cost < 10 || cost > 500) {
      throw new HttpsError("invalid-argument", "earlyBirdCost is invalid");
    }
  }
  const mapKeys = new Set([
    "gpsEnabled", "lat", "lng", "mapAddress", "mapPlaceId", "mapProvider",
    "mapLocationConfirmed", "mapLocationUpdatedAt",
  ]);
  if (Object.keys(updates).some((key) => mapKeys.has(key))) {
    const lat = projected.lat;
    const lng = projected.lng;
    const validLat = typeof lat === "number" && Number.isFinite(lat) && lat >= -90 && lat <= 90;
    const validLng = typeof lng === "number" && Number.isFinite(lng) && lng >= -180 && lng <= 180;
    const provider = projected.mapProvider;
    if (provider != null && !["google", "manual"].includes(provider)) {
      throw new HttpsError("invalid-argument", "mapProvider is invalid");
    }
    if (projected.mapLocationConfirmed === true && (projected.gpsEnabled !== true || !validLat || !validLng)) {
      throw new HttpsError("invalid-argument", "mapLocationConfirmed is invalid");
    }
  }
  return projected;
}

function validateCourseLinkedEventDelegateProjection(updates) {
  const hasDelegates = Object.prototype.hasOwnProperty.call(updates, "delegates");
  const hasDelegateUids = Object.prototype.hasOwnProperty.call(updates, "delegateUids");
  if (!hasDelegates && !hasDelegateUids) return;
  if (!hasDelegates || !hasDelegateUids) {
    throw new HttpsError("invalid-argument", "DELEGATE_FIELDS_MUST_BE_UPDATED_TOGETHER", {
      code: "DELEGATE_FIELDS_MUST_BE_UPDATED_TOGETHER",
    });
  }
  const delegateUids = updates.delegateUids
    .map((uid) => sanitizeStr(uid, 128))
    .filter(Boolean);
  const metadataUids = updates.delegates
    .map((delegate) => sanitizeStr(delegate?.uid, 128))
    .filter(Boolean);
  const delegateUidSet = new Set(delegateUids);
  const metadataUidSet = new Set(metadataUids);
  if (
    delegateUidSet.size !== delegateUids.length
    || metadataUidSet.size !== metadataUids.length
    || delegateUidSet.size !== metadataUidSet.size
    || delegateUids.some((uid) => !metadataUidSet.has(uid))
  ) {
    throw new HttpsError("invalid-argument", "DELEGATE_FIELDS_MISMATCH", {
      code: "DELEGATE_FIELDS_MISMATCH",
    });
  }
}

function courseLinkedEventUpdateTouchesAny(updates, keySet) {
  return Object.keys(updates).some((key) => keySet.has(key));
}

function courseRosterMutationResult(reg) {
  return {
    id: reg.id,
    docId: reg._docId,
    userId: reg.userId,
    userName: reg.userName,
    courseLinked: isCourseLinkedRegistrationData(reg),
  };
}

exports.updateCourseLinkedEvent = onCall(
  { region: "asia-east1", timeoutSeconds: 30, memory: "512MiB", minInstances: 0 },
  async (request) => {
    if (!request.auth?.uid) throw new HttpsError("unauthenticated", "Authentication required");
    const callerUid = request.auth.uid;
    const eventId = sanitizeStr(request.data?.eventId, 100);
    if (!eventId) throw new HttpsError("invalid-argument", "eventId is required");
    const updates = sanitizeCourseLinkedEventUpdates(request.data?.updates);
    validateCourseLinkedEventDelegateProjection(updates);
    const access = await getCallerAccessContext(request);

    const result = await db.runTransaction(async (transaction) => {
      const eventDoc = await getEventDocByPublicIdInTransaction(transaction, eventId);
      if (!eventDoc) throw new HttpsError("not-found", "EVENT_NOT_FOUND");
      const eventRef = eventDoc.ref;
      const eventData = eventDoc.data() || {};
      if (!isCourseLinkedEventData(eventData)) {
        throw new HttpsError("failed-precondition", "EVENT_NOT_COURSE_LINKED", {
          code: "EVENT_NOT_COURSE_LINKED",
        });
      }
      const projectedEventData = validateCourseLinkedEventProjection(eventData, updates);
      if (!canEditEventBasicForAccess(access, eventData, callerUid)) {
        throw new HttpsError("permission-denied", "PERMISSION_DENIED");
      }
      if (
        courseLinkedEventUpdateTouchesAny(updates, COURSE_LINKED_EVENT_ADDON_KEYS)
        && !canUseEventAddonsForAccess(access, eventData, callerUid)
      ) {
        throw new HttpsError("permission-denied", "PERMISSION_DENIED");
      }
      if (
        courseLinkedEventUpdateTouchesAny(updates, COURSE_LINKED_EVENT_TEAM_SCOPE_KEYS)
        && !canBroadManageEventForAccess(access, eventData, callerUid)
      ) {
        throw new HttpsError("permission-denied", "PERMISSION_DENIED");
      }
      if (
        courseLinkedEventUpdateTouchesAny(updates, COURSE_LINKED_EVENT_DELEGATE_KEYS)
        && !canManageEventDelegatesForAccess(access, eventData, callerUid)
      ) {
        throw new HttpsError("permission-denied", "PERMISSION_DENIED");
      }
      if (
        Object.prototype.hasOwnProperty.call(updates, "status")
        && !(
          canBroadManageEventForAccess(access, eventData, callerUid)
          || (
            hasActivityManageEntryAccess(access)
            && canManageScopedEventForAccess(eventData, callerUid)
          )
        )
      ) {
        throw new HttpsError("permission-denied", "PERMISSION_DENIED");
      }
      if (!canOperatePrivateEventForAccess(access, projectedEventData, callerUid)) {
        throw new HttpsError("permission-denied", "PERMISSION_DENIED");
      }
      if (["ended", "cancelled"].includes(sanitizeStr(eventData.status, 32)) && Object.prototype.hasOwnProperty.call(updates, "status")) {
        throw new HttpsError("failed-precondition", "EVENT_LIFECYCLE_LOCKED", {
          code: "EVENT_LIFECYCLE_LOCKED",
        });
      }

      const regsSnap = await transaction.get(eventRef.collection("registrations"));
      const arsSnap = await transaction.get(eventRef.collection("activityRecords"));
      const allRegs = regsSnap.docs.map((doc) => ({ ...doc.data(), _docId: doc.id }));
      const allArs = arsSnap.docs.map((doc) => ({ ...doc.data(), _docId: doc.id }));
      const simRegs = allRegs.map((reg) => ({ ...reg }));
      const oldMax = normalizeNonNegativeInteger(eventData.max, 0);
      const nextMax = Object.prototype.hasOwnProperty.call(updates, "max")
        ? normalizeNonNegativeInteger(updates.max, oldMax)
        : oldMax;
      const shouldDemoteForCapacity = nextMax > 0 && (oldMax <= 0 || nextMax < oldMax);
      const shouldPromoteForCapacity = (
        (nextMax <= 0 && oldMax > 0)
        || (nextMax > 0 && (oldMax <= 0 || nextMax > oldMax))
      );
      const demoted = shouldDemoteForCapacity
        ? demoteConfirmedRegistrationsToCapacity({ ...eventData, max: nextMax }, simRegs)
        : [];
      const promoted = shouldPromoteForCapacity
        ? promoteWaitlistForAvailableSeats(
          { ...eventData, max: nextMax },
          simRegs,
          {
            prioritizeCourseLinkedCandidates: true,
            excludeManualCourseRosterOverrides: true,
          }
        )
        : [];

      for (const candidate of demoted) {
        const regUpdate = {
          status: "waitlisted",
          demotedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        };
        if (isCourseLinkedRegistrationData(candidate)) {
          regUpdate.courseRosterOverride = "waitlisted";
          regUpdate.courseRosterOverrideSource = "capacity";
        }
        transaction.update(eventRef.collection("registrations").doc(candidate._docId), regUpdate);
        const ar = findActivityRecordForRegistration(allArs, candidate, "registered");
        if (ar) {
          transaction.update(eventRef.collection("activityRecords").doc(ar._docId), {
            status: "waitlisted",
            updatedAt: FieldValue.serverTimestamp(),
          });
        }
      }
      for (const candidate of promoted) {
        const regUpdate = {
          status: "confirmed",
          promotedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        };
        if (candidate.teamSeatSource) regUpdate.teamSeatSource = candidate.teamSeatSource;
        if (isCourseLinkedRegistrationData(candidate)) {
          regUpdate.courseRosterOverride = "confirmed";
          regUpdate.courseRosterOverrideSource = "capacity";
        }
        transaction.update(eventRef.collection("registrations").doc(candidate._docId), regUpdate);
        const ar = findActivityRecordForRegistration(allArs, candidate, "waitlisted");
        if (ar) {
          transaction.update(eventRef.collection("activityRecords").doc(ar._docId), {
            status: "registered",
            updatedAt: FieldValue.serverTimestamp(),
          });
        }
      }

      const eventUpdate = {
        ...updates,
        courseEventDetailsManagedByEvent: true,
        courseEventDetailsUpdatedByUid: callerUid,
        courseSyncSource: "updateCourseLinkedEvent",
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (nextMax !== oldMax) {
        Object.assign(
          eventUpdate,
          rebuildCourseLinkedEventOccupancyUpdate(
            { ...eventData, ...updates, max: nextMax },
            simRegs
          )
        );
        if (updates.status === "upcoming") {
          eventUpdate.status = "upcoming";
        }
      }
      transaction.update(eventRef, eventUpdate);

      const projectedEvent = nextMax !== oldMax
        ? preserveUpcomingEventOccupancyStatus(
          { ...eventData, ...updates, max: nextMax },
          rebuildOccupancy(
            { ...eventData, ...updates, max: nextMax },
            simRegs.filter((reg) => isActiveRegistration(reg))
          )
        )
        : {
          current: eventData.current,
          realCurrent: eventData.realCurrent,
          waitlist: eventData.waitlist,
          participants: eventData.participants,
          waitlistNames: eventData.waitlistNames,
          participantsWithUid: eventData.participantsWithUid,
          waitlistWithUid: eventData.waitlistWithUid,
          teamReservationSummaries: eventData.teamReservationSummaries,
          status: updates.status || eventData.status,
        };
      return {
        event: projectedEvent,
        eventData: {
          title: updates.title || eventData.title || "",
          date: updates.date || eventData.date || "",
          location: updates.location || eventData.location || "",
        },
        promoted: promoted.map(courseRosterMutationResult),
        demoted: demoted.map(courseRosterMutationResult),
        appliedFields: Object.keys(updates),
      };
    });

    const postOps = [];
    for (const promoted of result.promoted) {
      postOps.push(writeInboxNotification({
        recipientUid: promoted.userId,
        title: "候補遞補通知",
        body:
          `恭喜！您已從候補升為正取：\n\n` +
          `活動名稱：${result.eventData.title}\n` +
          `活動時間：${result.eventData.date}\n` +
          `活動地點：${result.eventData.location}`,
        category: "activity",
        categoryLabel: "活動",
      }));
      if (!promoted.courseLinked) {
        postOps.push(adjustExpInternal({
          targetUid: promoted.userId,
          amount: 10,
          reason: `候補遞補報名：${result.eventData.title}`,
          ruleKey: "register_activity",
          operatorUid: callerUid,
          dedupKey: `regexp_${promoted.userId}_${eventId}`,
        }));
      }
    }
    for (const demoted of result.demoted) {
      postOps.push(writeInboxNotification({
        recipientUid: demoted.userId,
        title: "報名已調整為候補",
        body:
          `活動名稱：${result.eventData.title}\n` +
          `活動時間：${result.eventData.date}\n` +
          `活動地點：${result.eventData.location}`,
        category: "activity",
        categoryLabel: "活動",
      }));
    }
    postOps.push(writeAuditEntryInternal({
      action: "course_linked_event_edit",
      targetType: "event",
      targetId: eventId,
      targetLabel: result.eventData.title,
      result: "success",
      source: "cloud_function",
      meta: {
        appliedFields: result.appliedFields,
        promotedCount: result.promoted.length,
        demotedCount: result.demoted.length,
      },
      actorUid: callerUid,
    }));
    await settleBestEffortPostCommitOps("updateCourseLinkedEvent", postOps);
    return { success: true, ...result };
  }
);

exports.manageCourseLinkedRegistrationStatus = onCall(
  { region: "asia-east1", timeoutSeconds: 30, memory: "512MiB", minInstances: 0 },
  async (request) => {
    if (!request.auth?.uid) throw new HttpsError("unauthenticated", "Authentication required");
    const callerUid = request.auth.uid;
    const eventId = sanitizeStr(request.data?.eventId, 100);
    const registrationId = sanitizeStr(request.data?.registrationId, 120);
    const action = sanitizeStr(request.data?.action, 32);
    const allowOverCapacity = request.data?.allowOverCapacity === true;
    if (!eventId || !registrationId) {
      throw new HttpsError("invalid-argument", "eventId and registrationId are required");
    }
    if (!["promote", "demote"].includes(action)) {
      throw new HttpsError("invalid-argument", "action is invalid");
    }
    const access = await getCallerAccessContext(request);

    const result = await db.runTransaction(async (transaction) => {
      const eventDoc = await getEventDocByPublicIdInTransaction(transaction, eventId);
      if (!eventDoc) throw new HttpsError("not-found", "EVENT_NOT_FOUND");
      const eventRef = eventDoc.ref;
      const eventData = eventDoc.data() || {};
      const regsSnap = await transaction.get(eventRef.collection("registrations"));
      const allRegs = regsSnap.docs.map((doc) => ({ ...doc.data(), _docId: doc.id }));
      const target = allRegs.find((reg) => reg._docId === registrationId)
        || allRegs.find((reg) => sanitizeStr(reg.id, 120) === registrationId);
      if (!target) throw new HttpsError("not-found", "REG_NOT_FOUND");
      if (!isCourseLinkedRegistrationData(target) || !isCourseLinkedEventData(eventData)) {
        throw new HttpsError("failed-precondition", "REGISTRATION_NOT_COURSE_LINKED", {
          code: "REGISTRATION_NOT_COURSE_LINKED",
        });
      }
      if (getCourseLinkedEventValidationFailure(eventData, target.courseLinkId)) {
        throw new HttpsError("failed-precondition", "INVALID_COURSE_EVENT_LINK", {
          code: "INVALID_COURSE_EVENT_LINK",
        });
      }
      const maxCount = normalizeNonNegativeInteger(eventData.max, 0);
      if (action === "promote") {
        if (target.status !== "waitlisted") {
          throw new HttpsError("failed-precondition", "REGISTRATION_NOT_WAITLISTED", {
            code: "REGISTRATION_NOT_WAITLISTED",
          });
        }
        if (!canOperateEventSiteForAccess(access, eventData, callerUid)) {
          throw new HttpsError("permission-denied", "PERMISSION_DENIED");
        }
      } else {
        if (target.status !== "confirmed") {
          throw new HttpsError("failed-precondition", "REGISTRATION_NOT_CONFIRMED", {
            code: "REGISTRATION_NOT_CONFIRMED",
          });
        }
        if (!canRemoveConfirmedParticipantForAccess(access, eventData, callerUid)) {
          throw new HttpsError("permission-denied", "PERMISSION_DENIED");
        }
        if (maxCount <= 0) {
          throw new HttpsError("failed-precondition", "WAITLIST_DISABLED", {
            code: "WAITLIST_DISABLED",
          });
        }
      }

      const simRegs = allRegs.map((reg) => ({ ...reg }));
      const simTarget = simRegs.find((reg) => reg._docId === target._docId);
      const nextStatus = action === "promote" ? "confirmed" : "waitlisted";
      simTarget.status = nextStatus;
      const confirmedCount = simRegs.filter((reg) => reg.status === "confirmed").length;
      if (action === "promote" && maxCount > 0 && confirmedCount > maxCount) {
        if (!allowOverCapacity) {
          throw new HttpsError("failed-precondition", "CAPACITY_EXCEEDED", {
            code: "CAPACITY_EXCEEDED",
          });
        }
        if (!canRemoveConfirmedParticipantForAccess(access, eventData, callerUid)) {
          throw new HttpsError("permission-denied", "PERMISSION_DENIED");
        }
      }

      const arsSnap = await transaction.get(eventRef.collection("activityRecords"));
      const allArs = arsSnap.docs.map((doc) => ({ ...doc.data(), _docId: doc.id }));
      const targetRef = eventRef.collection("registrations").doc(target._docId);
      transaction.update(targetRef, {
        status: nextStatus,
        courseRosterOverride: nextStatus,
        courseRosterOverrideSource: "manual",
        [`${action === "promote" ? "promoted" : "demoted"}At`]: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      const ar = findActivityRecordForRegistration(
        allArs,
        target,
        action === "promote" ? "waitlisted" : "registered"
      );
      if (ar) {
        transaction.update(eventRef.collection("activityRecords").doc(ar._docId), {
          status: action === "promote" ? "registered" : "waitlisted",
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
      const occupancy = preserveUpcomingEventOccupancyStatus(
        eventData,
        rebuildOccupancy(
          { ...eventData, max: eventData.max || 0, status: eventData.status },
          simRegs.filter((reg) => isActiveRegistration(reg))
        )
      );
      const occupancyUpdate = rebuildCourseLinkedEventOccupancyUpdate(eventData, simRegs);
      transaction.update(eventRef, occupancyUpdate);
      return {
        event: occupancy,
        registration: courseRosterMutationResult({ ...target, status: nextStatus }),
        eventData: {
          title: eventData.title || "",
          date: eventData.date || "",
          location: eventData.location || "",
        },
      };
    });

    const notificationTitle = action === "promote" ? "候補遞補通知" : "報名已調整為候補";
    const postOps = [
      writeInboxNotification({
        recipientUid: result.registration.userId,
        title: notificationTitle,
        body:
          `活動名稱：${result.eventData.title}\n` +
          `活動時間：${result.eventData.date}\n` +
          `活動地點：${result.eventData.location}`,
        category: "activity",
        categoryLabel: "活動",
      }),
      writeAuditEntryInternal({
        action: action === "promote" ? "event_waitlist_promote" : "event_waitlist_demote",
        targetType: "event",
        targetId: eventId,
        targetLabel: result.eventData.title,
        result: "success",
        source: "cloud_function",
        meta: { registrationId: result.registration.docId },
        actorUid: callerUid,
      }),
    ];
    await settleBestEffortPostCommitOps("manageCourseLinkedRegistrationStatus", postOps);
    return { success: true, ...result };
  }
);

// 3a 刪除帳號 W5：刪帳號造成的取消用專用原因碼；稽核與記錄的操作者寫系統代號，不寫被刪帳號的 uid
const ACCOUNT_DELETION_CANCEL_REASON = "account_deleted";
const ACCOUNT_DELETION_ACTOR = "system_account_deletion";

// ═══════════════════════════════════════════════════════════════
//  runCancelRegistrationCore — cancelRegistration 交易本體（3a 刪除帳號 W5 抽出）
// ═══════════════════════════════════════════════════════════════
// 純搬移：交易內讀取順序、名額與遞補判定、寫入集合都不變；callable 外殼只驗參數、呼叫核心、跑後置操作。
async function runCancelRegistrationCore({
  eventId,
  registrationIds,
  cancelReason,
  callerUid,
  callerAccess,
  dedupRef,
  ownerUidForAccountDeletion = null,
}) {
  return db.runTransaction(async (transaction) => {
      // T0（T-087）：交易第一個讀取＝去重文件；命中直接回存的結果，不寫任何東西
      // 按鈕加速③：活動直讀併進同一次 getAll（去重仍最先判斷，命中時不看活動讀取結果）
      const { dedupSnap, eventDirectSnap } = await readRegistrationDedupeAndEventDirectInTransaction(
        transaction,
        dedupRef,
        eventId
      );
      const dedupe = registrationGuards.decideRegistrationDedupe(dedupSnap, { fn: "cancel", callerUid, eventId });
      if (dedupe.status === "hit") {
        return { deduplicated: true, stored: dedupe.result };
      }
      if (dedupe.status === "conflict") {
        throw new HttpsError(
          "failed-precondition",
          registrationGuards.REGISTRATION_GUARD_MESSAGES.REQUEST_ID_CONFLICT,
          "REQUEST_ID_CONFLICT"
        );
      }
      if (dedupe.status === "foreign") {
        console.warn("[cancelRegistration] dedupe skipped", { function: "cancelRegistration", reason: "DEDUPE_DOC_FOREIGN" });
      }
      const shouldCreateDedupe = dedupe.status === "miss" && !!dedupRef;

      // T1: 讀取活動（用 id 欄位查詢，因 eventId 是邏輯 ID 非 Firestore doc ID）
      // 按鈕加速③：T0 直讀到且 id 相符就沿用；否則照舊走共用 helper（直讀＋id 欄位查詢）
      const eventDoc = pickRegistrationEventDirectSnap(eventDirectSnap, eventId)
        || await getEventDocByPublicIdInTransaction(transaction, eventId);
      if (!eventDoc) {
        throw new HttpsError("not-found", "EVENT_NOT_FOUND");
      }
      const eventRef = eventDoc.ref;
      const ed = eventDoc.data();

      // 按鈕加速③：全部報名與 activityRecords 都只依賴 eventDoc，彼此不相依，同時發出。
      // activityRecords 的結果（含讀取錯誤）留到改前的位置（取消時限檢查之後）才取用，判斷與錯誤優先序不變。
      const [allRegsRead, arRead] = await Promise.all([
        settleTransactionRead(() => transaction.get(eventDoc.ref.collection("registrations"))),
        settleTransactionRead(() => transaction.get(eventDoc.ref.collection("activityRecords"))),
      ]);

      // T2: 查詢所有報名（子集合直接查詢，Transaction 內確保一致性；讀取已在上方並行發出）
      const allRegsSnap = takeTransactionRead(allRegsRead);
      const allEventRegs = allRegsSnap.docs.map((d) => {
        const data = d.data();
        return {
          ...data,
          _docId: d.id,
          registeredAt: data.registeredAt?.toDate?.()?.toISOString?.() || data.registeredAt,
        };
      });

      // T3: 驗證 registrationIds 存在且可取消
      const targetRegs = [];
      const alreadyCancelledRegs = [];
      const idSet = new Set(registrationIds);
      // W5：刪帳號路徑在交易內以「報名者＝被刪帳號、非課程報名」選取（本人與其同行者，設計書 5.6）；其他路徑照舊用 registrationIds
      const isAccountDeletion = cancelReason === ACCOUNT_DELETION_CANCEL_REASON;
      for (const reg of allEventRegs) {
        const isTarget = isAccountDeletion
          ? (sanitizeStr(reg.userId, 128) === ownerUidForAccountDeletion && !isCourseLinkedRegistrationData(reg))
          : (idSet.has(reg.id) || idSet.has(reg._docId));
        if (isTarget) {
          if (reg.status === "cancelled" || reg.status === "removed") {
            alreadyCancelledRegs.push(reg);
            continue;
          }
          targetRegs.push(reg);
        }
      }
      if (targetRegs.length === 0 && alreadyCancelledRegs.length === 0) {
        throw new HttpsError("not-found", "REG_NOT_FOUND");
      }

      // 權限檢查：user_cancel 只能取消自己的；manager_remove / capacity_change 需管理者權限
      const permissionCheckRegs = targetRegs.concat(alreadyCancelledRegs);
      if (cancelReason === "user_cancel") {
        // Course-linked registrations are student-scoped. Parent/self ownership is
        // verified against the exact course student inside the same transaction.
        const unauthorized = permissionCheckRegs.find((r) => (
          !isCourseLinkedRegistrationData(r) && sanitizeStr(r.userId, 128) !== callerUid
        ));
        if (unauthorized) {
          throw new HttpsError("permission-denied", "PERMISSION_DENIED");
        }
      } else if (!isAccountDeletion) { // W5：刪帳號路徑的選取已限定本人報名，不走管理者權限判斷
        const hasSingleEventRosterAccess = canManageSingleEventRosterForAccess(
          callerAccess,
          ed,
          callerUid,
          permissionCheckRegs
        );
        if (!hasSingleEventRosterAccess) {
          throw new HttpsError("permission-denied", "PERMISSION_DENIED");
        }
      }

      const courseAttendanceContexts = await loadCourseCancellationAttendanceContextsInTransaction(
        transaction,
        {
          eventDoc,
          eventData: ed,
          regs: permissionCheckRegs,
          callerUid,
          cancelReason,
        }
      );

      // T3（T-087）：取消時限，只套 user_cancel（含 companion_toggle）且本次確實有要取消的報名；
      // 放在第一個寫入之前，擋下時零寫入（不取消、不遞補、不改 occupancy）。全部已取消的冪等重送不套。
      if (cancelReason === "user_cancel" && targetRegs.length > 0) {
        const deadlineRejection = registrationGuards.evaluateUserCancelDeadline({
          eventData: ed,
          eventStart: parseEventStartDateInTaipei(ed.date),
          now: new Date(),
        });
        if (deadlineRejection) {
          throw new HttpsError("failed-precondition", deadlineRejection.message, deadlineRejection.code);
        }
      }

      // W5：刪帳號只取消尚未開始的活動；已開始未結束的留待活動結束後去識別（設計書 5.6）。放在第一個寫入之前。
      if (isAccountDeletion && targetRegs.length > 0) {
        const eventStartMs = parseEventStartDateInTaipei(ed.date)?.getTime?.() ?? NaN;
        if (!Number.isFinite(eventStartMs) || eventStartMs <= Date.now()) {
          throw new HttpsError("failed-precondition", "EVENT_ALREADY_STARTED", "EVENT_ALREADY_STARTED");
        }
      }

      // Firestore transactions require every read before the first write.
      // 按鈕加速③：activityRecords 已在 T2 前並行讀取，這裡才取結果（讀取失敗也在這裡才拋，與改前同位置）。
      const arSnap = takeTransactionRead(arRead);
      const allArs = arSnap.docs.map((d) => ({ ...d.data(), _docId: d.id }));

      // 臨時取消（契約 §4 第 1～5 條）：判定只用交易內已讀到的活動與報名；記點在交易後 P3b。
      // nowMs 每次重試只取一次，判定與待補的 cancelledAt 同值。
      const lateCancelNowMs = Date.now();
      const lateCancelDecision = lateCancel.evaluateLateCancel({
        eventData: ed,
        eventStartMs: parseEventStartDateInTaipei(ed.date)?.getTime?.() ?? NaN,
        nowMs: lateCancelNowMs,
        cancelReason,
        targetRegs,
        isCourseLinkedReg: isCourseLinkedRegistrationData,
        sinceMs: lateCancel.LATE_CANCEL_SINCE_MS,
      });
      const lateCancelRegDocIds = new Set(lateCancelDecision.markedRegDocIds);
      // 記點待補：只有本人取消且判定記點才讀（刪帳號路徑不建立）；讀取須在第一個寫入之前。
      const lateCancelMarkId = cancelReason === "user_cancel" && lateCancelDecision.marked
        ? lateCancel.buildLateCancelMarkId(eventDoc.id, callerUid)
        : null;
      const lateCancelMarkRef = lateCancelMarkId ? db.collection("lateCancelMarks").doc(lateCancelMarkId) : null;
      const lateCancelMarkSnap = lateCancelMarkRef ? await transaction.get(lateCancelMarkRef) : null;

      if (targetRegs.length === 0) {
        writeCourseCancellationAttendanceInTransaction(transaction, courseAttendanceContexts, callerUid);
        const allActive = allEventRegs.filter(
          (r) => r.status === "confirmed" || r.status === "waitlisted"
        );
        const occupancy = preserveUpcomingEventOccupancyStatus(
          ed,
          rebuildOccupancy({ ...ed, max: ed.max || 0, status: ed.status }, allActive)
        );
        const alreadyCancelledResult = {
          cancelled: [],
          alreadyCancelled: alreadyCancelledRegs.map((r) => ({
            id: r.id,
            docId: r._docId,
            userId: r.userId,
            courseLinked: isCourseLinkedRegistrationData(r),
          })),
          promoted: [],
          event: occupancy,
          eventData: { title: ed.title || "", date: ed.date || "", location: ed.location || "", type: ed.type || "" },
        };
        // T-087：同交易建立去重文件（最後一個寫入），只存精簡結果
        if (shouldCreateDedupe) {
          transaction.create(dedupRef, registrationGuards.buildRegistrationDedupeDoc({
            fn: "cancel",
            callerUid,
            eventId,
            result: registrationGuards.pickCancelDedupeResult(alreadyCancelledResult),
            nowMs: Date.now(),
            FieldValue,
            Timestamp,
          }));
        }
        return alreadyCancelledResult;
      }

      // T4: 標記取消/移除
      const newStatus = cancelReason === "manager_remove" ? "removed" : "cancelled";
      const hadConfirmed = targetRegs.some((r) => r.status === "confirmed");
      const shouldNormalizeUnlimitedWaitlist = normalizeNonNegativeInteger(ed.max, 0) <= 0;

      // 在副本上操作
      const simRegs = allEventRegs.map((r) => ({ ...r }));
      const cancelledDocIds = new Set(targetRegs.map((r) => r._docId));
      for (const simReg of simRegs) {
        if (cancelledDocIds.has(simReg._docId)) {
          simReg.status = newStatus;
        }
      }

      // 寫入 Firestore
      writeCourseCancellationAttendanceInTransaction(transaction, courseAttendanceContexts, callerUid);
      for (const reg of targetRegs) {
        const regUpdate = {
          status: newStatus,
          [`${newStatus}At`]: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        };
        if (lateCancelRegDocIds.has(reg._docId)) regUpdate.lateCancel = true;
        if (isCourseLinkedRegistrationData(reg)) {
          regUpdate.courseAttendanceKind = "leave";
          regUpdate.courseRosterOverride = null;
          regUpdate.courseRosterOverrideSource = null;
          regUpdate.courseSyncSource = "cancelRegistration";
        }
        transaction.update(eventDoc.ref.collection("registrations").doc(reg._docId), regUpdate);
        transaction.delete(eventDoc.ref.collection("registrationLocks").doc(registrationLockId(reg)));
      }
      // 同場已有文件（已記或已待補）就不動
      if (lateCancelMarkSnap && !lateCancelMarkSnap.exists) {
        transaction.create(lateCancelMarkRef, lateCancel.buildPendingLateCancelMark({
          eventId,
          eventDocId: eventDoc.id,
          operatorUid: callerUid,
          regDocIds: targetRegs.map((r) => r._docId),
          cancelledAt: Timestamp.fromMillis(lateCancelNowMs),
          createdAt: FieldValue.serverTimestamp(),
        }));
      }

      // T5: 候補遞補
      const promotedCandidates = [];
      // 已結束／已取消的活動（事後名單更正）整段不遞補，含不限人數的候補正規化（同 event-roster-status-plan.js）。
      const eventClosed = ["ended", "cancelled"].includes(ed.status);
      if (!eventClosed && (hadConfirmed || shouldNormalizeUnlimitedWaitlist)) {
        const hasCourseLinkedTarget = targetRegs.some((reg) => isCourseLinkedRegistrationData(reg));
        const promotionOptions = shouldNormalizeUnlimitedWaitlist
          ? { prioritizeCourseLinkedCandidates: true }
          : (
            hasCourseLinkedTarget
              ? {
                prioritizeCourseLinkedCandidates: true,
                excludeManualCourseRosterOverrides: true,
              }
              : { excludeCourseLinkedCandidates: isCourseLinkedEventData(ed) }
          );
        promotedCandidates.push(...promoteWaitlistForAvailableSeats(
          ed,
          simRegs,
          promotionOptions
        ));
        for (const candidate of promotedCandidates) {
          const promoUpdate = {
            status: "confirmed",
            promotedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          };
          if (candidate.teamSeatSource) promoUpdate.teamSeatSource = candidate.teamSeatSource;
          if (isCourseLinkedRegistrationData(candidate)) {
            promoUpdate.courseRosterOverride = "confirmed";
            promoUpdate.courseRosterOverrideSource = "capacity";
          }
          transaction.update(eventDoc.ref.collection("registrations").doc(candidate._docId), promoUpdate);
        }
      }

      // T6: 更新 activityRecords（子集合直接查詢，Transaction 內確保一致性）
      // 取消者的 activityRecord → cancelled/removed
      for (const reg of targetRegs) {
        if (reg.participantType === "companion") continue;
        const ar = findActivityRecordForRegistration(allArs, reg);
        if (ar) {
          transaction.update(eventDoc.ref.collection("activityRecords").doc(ar._docId), { status: newStatus });
        }
      }

      // 升補者的 activityRecord → registered
      for (const candidate of promotedCandidates) {
        if (candidate.participantType === "companion") continue;
        const ar = findActivityRecordForRegistration(allArs, candidate, "waitlisted");
        if (ar) {
          transaction.update(eventDoc.ref.collection("activityRecords").doc(ar._docId), { status: "registered" });
        }
      }

      // T7: 重建 event occupancy
      const allActive = simRegs.filter(
        (r) => r.status === "confirmed" || r.status === "waitlisted"
      );
      const occupancy = preserveUpcomingEventOccupancyStatus(
        ed,
        rebuildOccupancy({ ...ed, max: ed.max || 0, status: ed.status }, allActive)
      );

      transaction.update(eventRef, {
        current: occupancy.current,
        realCurrent: occupancy.realCurrent,
        waitlist: occupancy.waitlist,
        participants: occupancy.participants,
        waitlistNames: occupancy.waitlistNames,
        participantsWithUid: occupancy.participantsWithUid,
        waitlistWithUid: occupancy.waitlistWithUid,
        teamReservationSummaries: occupancy.teamReservationSummaries,
        schemaVersion: 2,
        status: occupancy.status,
      });

      const txResult = {
        cancelled: targetRegs.map((r) => ({
          id: r.id,
          docId: r._docId,
          userId: r.userId,
          courseLinked: isCourseLinkedRegistrationData(r),
        })),
        alreadyCancelled: alreadyCancelledRegs.map((r) => ({
          id: r.id,
          docId: r._docId,
          userId: r.userId,
          courseLinked: isCourseLinkedRegistrationData(r),
        })),
        promoted: promotedCandidates.map((r) => ({
          id: r.id,
          docId: r._docId,
          userId: r.userId,
          userName: r.userName,
          courseLinked: isCourseLinkedRegistrationData(r),
        })),
        event: occupancy,
        eventData: { title: ed.title || "", date: ed.date || "", location: ed.location || "", type: ed.type || "" },
        lateCancelMarked: lateCancelDecision.marked,
        lateCancelEventDocId: eventDoc.id,
        // 本人取消扣回 10（顧問 §3.620）：只有取消前是正取、非早鳥、非同行者、非課程的那幾筆；不回傳、不進去重文件
        expRefundDocIds: targetRegs
          .filter((r) => r.status === "confirmed" && r.earlyBird !== true
            && r.participantType !== "companion" && !isCourseLinkedRegistrationData(r))
          .map((r) => r._docId),
      };
      // T8（T-087）：同交易建立去重文件（最後一個寫入、之後沒有讀取），只存精簡結果
      if (shouldCreateDedupe) {
        transaction.create(dedupRef, registrationGuards.buildRegistrationDedupeDoc({
          fn: "cancel",
          callerUid,
          eventId,
          result: registrationGuards.pickCancelDedupeResult(txResult),
          nowMs: Date.now(),
          FieldValue,
          Timestamp,
        }));
      }
      return txResult;
  });
}

// 3a 刪除帳號 W5：取消單一活動中被刪帳號「本人＋其同行者」尚未開始的報名（設計書 5.6）。
// 走共用核心（遞補照常）；不扣 EXP、不記臨時取消點、不通知本人；遞補者照常收通知與 EXP。
// 回傳只有筆數，不含 uid；重跑時已取消者落在 alreadyCancelled，不重寫後置操作。
async function cancelEventRegistrationsForAccountDeletion({ uid, eventId } = {}) {
  if (typeof uid !== "string" || !uid.trim() || uid.length > 128 || uid.includes("/")) {
    throw new HttpsError("invalid-argument", "uid is required");
  }
  if (typeof eventId !== "string" || !eventId.trim()) {
    throw new HttpsError("invalid-argument", "eventId is required");
  }

  let result;
  try {
    result = await runCancelRegistrationCore({
      eventId,
      registrationIds: [],
      cancelReason: ACCOUNT_DELETION_CANCEL_REASON,
      callerUid: uid,
      callerAccess: null,
      dedupRef: null,
      ownerUidForAccountDeletion: uid,
    });
  } catch (error) {
    if (error?.message === "REG_NOT_FOUND") {
      return { cancelledCount: 0, alreadyCancelledCount: 0, promotedCount: 0, noRegistration: true };
    }
    throw error;
  }

  if (result.cancelled.length === 0) {
    return {
      cancelledCount: result.cancelled.length,
      alreadyCancelledCount: (result.alreadyCancelled || []).length,
      promotedCount: result.promoted.length,
      noRegistration: false,
    };
  }

  const postOps = [];

  // P1: 只通知遞補者（取消者清單傳空，不通知被刪帳號本人）
  postOps.push(registrationNotify.notifyRegistrationResult(
    {
      fn: "cancelRegistration",
      result: { ...result, cancelled: [] },
      callerUid: ACCOUNT_DELETION_ACTOR,
      cancelReason: ACCOUNT_DELETION_CANCEL_REASON,
      eventId,
      requestId: null,
    },
    registrationNotifyDeps
  ));

  // P2: 遞補者補發 EXP
  for (const candidate of result.promoted) {
    if (!candidate.courseLinked) {
      postOps.push(
        adjustExpInternal({
          targetUid: candidate.userId,
          amount: 10,
          reason: `候補遞補報名：${result.eventData.title}`,
          ruleKey: "register_activity",
          operatorUid: ACCOUNT_DELETION_ACTOR,
          dedupKey: `regexp_${candidate.userId}_${eventId}`,
        })
      );
    }
  }

  // P4: auditLog
  postOps.push(
    writeAuditEntryInternal({
      action: "event_cancel_signup",
      targetType: "event",
      targetId: eventId,
      targetLabel: result.eventData.title,
      result: "success",
      source: "cloud_function",
      meta: {
        eventId,
        reason: ACCOUNT_DELETION_CANCEL_REASON,
        cancelledCount: result.cancelled.length,
        alreadyCancelledCount: result.alreadyCancelled?.length || 0,
        promotedCount: result.promoted.length,
      },
      actorUid: ACCOUNT_DELETION_ACTOR,
    })
  );

  // P5: 遞補者 operationLog
  for (const promoted of result.promoted) {
    const now = new Date();
    const timeStr = `${String(now.getMonth() + 1).padStart(2, "0")}/${String(now.getDate()).padStart(2, "0")} ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    postOps.push(
      db.collection("operationLogs").add({
        type: "auto_promote",
        typeName: "自動遞補",
        content: `活動「${result.eventData.title}」候補 ${promoted.userName || "?"} 自動遞補為正取`,
        operator: "系統",
        actorUid: ACCOUNT_DELETION_ACTOR,
        eventId: eventId,
        time: timeStr,
        createdAt: FieldValue.serverTimestamp(),
      })
    );
  }

  await settleBestEffortPostCommitOps("cancelEventRegistrationsForAccountDeletion", postOps);

  return {
    cancelledCount: result.cancelled.length,
    alreadyCancelledCount: (result.alreadyCancelled || []).length,
    promotedCount: result.promoted.length,
    noRegistration: false,
  };
}

// ═══════════════════════════════════════════════════════════════
//  cancelRegistration — 取消/移除/候補調整 callable
// ═══════════════════════════════════════════════════════════════
exports.cancelRegistration = onCall.named("cancelRegistration",
  // 2026-04-28：minInstances: 1 暖機（消除 cold start tax、月成本約 NT$650）
  { region: "asia-east1", timeoutSeconds: 30, memory: "512MiB", minInstances: 1 },
  registrationGuards.withRegistrationErrorBoundary({ fn: "cancelRegistration", HttpsError }, async (request) => {
    const startedAt = Date.now();
    const timing = { authMs: 0, txnMs: 0, postMs: 0, authStamped: false };
    let outcome = "ok";
    const stampAuth = () => {
      if (timing.authStamped) return;
      timing.authMs = Date.now() - startedAt;
      timing.authStamped = true;
    };
    try {
      return await (async () => {
    // ── 身份驗證 ──
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }
    const callerUid = request.auth.uid;

    const { eventId, registrationIds, reason, requestId } = request.data || {};

    // ── 參數驗證 ──
    if (typeof eventId !== "string" || !eventId.trim()) {
      throw new HttpsError("invalid-argument", "eventId is required");
    }
    if (!Array.isArray(registrationIds) || registrationIds.length === 0 || registrationIds.length > 20) {
      throw new HttpsError("invalid-argument", "registrationIds must be an array (1-20)");
    }
    const validReasons = ["user_cancel", "manager_remove", "capacity_change"];
    const cancelReason = validReasons.includes(reason) ? reason : "user_cancel";

    // ── 冪等性保護（T-087：去重文件改在交易內讀寫；鍵含函式名與呼叫者 UID）──
    // 取代原交易外 dedupRef.create()：交易失敗時去重文件仍在，同 requestId 重送會回假成功。
    const dedupRef = registrationGuards.buildRegistrationDedupeRef(db, "cancel", callerUid, requestId);
    if (!dedupRef) {
      console.warn("[cancelRegistration] dedupe skipped", { function: "cancelRegistration", reason: "REQUEST_ID_MISSING_OR_INVALID" });
    }

    // ── 預先查詢呼叫者角色（在 Transaction 外，避免 Transaction 內非交易讀取）──
    let callerAccess = null;
    if (cancelReason !== "user_cancel") {
      callerAccess = await getCallerAccessContext(request);
    }

    // ── Firestore Transaction ──
    stampAuth();
    const txnStart = Date.now();
    let result;
    // 交易耗時用 try/finally 量測（R-CODE-001：新增程式不用 .then() chain，Opus 審 P2）；callback 本體不動。
    try {
      result = await runCancelRegistrationCore({
        eventId,
        registrationIds,
        cancelReason,
        callerUid,
        callerAccess,
        dedupRef,
      });
    } finally {
      timing.txnMs = Date.now() - txnStart;
    }

    // 去重命中：直接回存的結果，不跑後置操作（不重發站內信、不重複扣／加 EXP、不重寫 audit）
    if (result.deduplicated === true) {
      return { success: true, deduplicated: true, ...result.stored };
    }

    // ── Transaction 成功：交易成功後的 best-effort 後置操作（等待完成、失敗只記錄） ──
    const postStart = Date.now();
    try {
    const postOps = [];

    // P1: 站內信（取消者／被移除者、升補者）統一由 registration-notify 發送，收件人只取自交易結果
    postOps.push(registrationNotify.notifyRegistrationResult(
      { fn: "cancelRegistration", result, callerUid, cancelReason, eventId, requestId },
      registrationNotifyDeps
    ));

    // P2: 升補者補發 EXP
    for (const candidate of result.promoted) {
      if (!candidate.courseLinked) {
        postOps.push(
          adjustExpInternal({
            targetUid: candidate.userId,
            amount: 10,
            reason: `候補遞補報名：${result.eventData.title}`,
            ruleKey: "register_activity",
            operatorUid: callerUid,
            dedupKey: `regexp_${candidate.userId}_${eventId}`,
          })
        );
      }
    }

    // P3: 取消者扣 EXP（僅 user_cancel）。本人文件只讀一次，再傳給每一筆，避免 adjustExpInternal 重讀。
    if (cancelReason === "user_cancel") {
      let callerExpUserPromise = null;
      const loadCallerExpUser = () => {
        // 讀取失敗時回 null，交由 adjustExpInternal 各自重讀，避免一次失敗連坐本人與同行者（Opus 審 P3）。
        if (!callerExpUserPromise) callerExpUserPromise = findUserDocByUidOrLineUserId(callerUid).catch(() => null);
        return callerExpUserPromise;
      };
      // 扣回當初的 +10：候補、早鳥、同行者、課程不扣（顧問 §3.620）；每人每場最多扣一次（§3.630，鍵與加分分開）
      const expRefundDocIds = new Set(result.expRefundDocIds || []);
      for (const reg of result.cancelled) {
        if (reg.courseLinked || !expRefundDocIds.has(reg.docId)) continue;
        postOps.push((async () => {
          const knownUser = reg.userId === callerUid ? await loadCallerExpUser() : null;
          return adjustExpInternal({
            targetUid: reg.userId,
            amount: -10,
            reason: `取消報名：${result.eventData.title}`,
            ruleKey: "cancel_registration",
            operatorUid: callerUid,
            dedupKey: `regexpcancel_${reg.userId}_${eventId}`,
            ...(knownUser && knownUser.docId ? { targetUser: knownUser } : {}),
          });
        })());
      }

      // P3b：臨時取消記點（契約 §4 第 6 條、§5）。users 與 userAttendanceStats 只在被判定時才讀；失敗只記 log，取消本身已成功。
      if (result.lateCancelMarked === true) {
        postOps.push(markLateCancelForOperator({
          eventDocId: result.lateCancelEventDocId,
          operatorUid: callerUid,
          loadOperatorUser: loadCallerExpUser,
        }));
      }
    }

    // P4: auditLog
    postOps.push(
      writeAuditEntryInternal({
        action: "event_cancel_signup",
        targetType: "event",
        targetId: eventId,
        targetLabel: result.eventData.title,
        result: "success",
        source: "cloud_function",
        meta: {
          eventId,
          reason: cancelReason,
          cancelledCount: result.cancelled.length,
          alreadyCancelledCount: result.alreadyCancelled?.length || 0,
          promotedCount: result.promoted.length,
        },
        actorUid: callerUid,
      })
    );

    // P5: 遞補者 operationLog（與前端 firebase-crud.js auto_promote 一致）
    // 2026-04-28 修補：補寫 eventId 欄位、讓 admin Log 模組的 where('eventId','==',X) 查得到
    for (const promoted of result.promoted) {
      const now = new Date();
      const timeStr = `${String(now.getMonth() + 1).padStart(2, "0")}/${String(now.getDate()).padStart(2, "0")} ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
      postOps.push(
        db.collection("operationLogs").add({
          type: "auto_promote",
          typeName: "自動遞補",
          content: `活動「${result.eventData.title}」候補 ${promoted.userName || "?"} 自動遞補為正取`,
          operator: "系統",
          actorUid: callerUid,
          eventId: eventId,
          time: timeStr,
          createdAt: FieldValue.serverTimestamp(),
        })
      );
    }

    await settleBestEffortPostCommitOps("cancelRegistration", postOps);
    } finally {
      timing.postMs = Date.now() - postStart;
    }

    return {
      success: true,
      cancelled: result.cancelled,
      alreadyCancelled: result.alreadyCancelled || [],
      promoted: result.promoted,
      event: result.event,
      lateCancelMarked: result.lateCancelMarked === true,
    };
      })();
    } catch (error) {
      if (!timing.authStamped) stampAuth();
      outcome = registrationCallableTimingOutcome(error);
      throw error;
    } finally {
      logRegistrationCallableTiming("cancelRegistration", startedAt, timing, outcome);
    }
  })
);

// 解除臨取狀態（紅／黑）→ 恢復正常；名稱沿用 clearLateCancelRed 以免動前端契約與部署名（2026-11-26 站長定案，顧問 §3.821）。
exports.clearLateCancelRed = onCall(
  { region: "asia-east1", timeoutSeconds: 30, memory: "256MiB" },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }

    const targetUid = typeof request.data?.targetUid === "string" ? request.data.targetUid.trim() : "";
    if (!targetUid || targetUid.length > 128 || targetUid.includes("/")) {
      throw new HttpsError("invalid-argument", "targetUid is required");
    }

    const access = await getCallerAccessContext(request);
    if (!access.hasPermission("admin.repair.no_show_adjust")) {
      throw new HttpsError("permission-denied", "PERMISSION_DENIED");
    }

    const found = await findUserDocByUidOrLineUserId(targetUid);
    if (!found) {
      throw new HttpsError("not-found", "USER_NOT_FOUND");
    }

    const userRef = db.collection("users").doc(found.docId);
    let changed = false;
    let statusFrom = "";
    try {
      await db.runTransaction(async (tx) => {
        const userSnap = await tx.get(userRef);
        if (!userSnap.exists) {
          throw new HttpsError("not-found", "USER_NOT_FOUND");
        }
        const data = userSnap.data() || {};
        const level = data.lateCancelLevel;
        if (level !== "red" && level !== "black") {
          changed = false;
          return;
        }
        // 尚未補寫的記點一併作廢（之後不再補回）；查詢須在第一個寫入之前。
        const markUids = [...new Set([found.docId, data.uid].filter((uid) => typeof uid === "string" && uid))];
        const pendingSnaps = await Promise.all(markUids.map((uid) => tx.get(
          db.collection("lateCancelMarks").where("uid", "==", uid).where("state", "==", "pending")
        )));
        pendingSnaps.forEach((snap) => snap.docs.forEach((doc) => tx.update(doc.ref, { state: "voided" })));
        tx.update(userRef, {
          lateCancelLevel: null,
          lateCancelRecent: [],
          lateCancelUntil: FieldValue.delete(),
          lateCancelReleaseAt: FieldValue.delete(),
        });
        statusFrom = level;
        changed = true;
      });
    } catch (error) {
      if (error instanceof HttpsError) throw error;
      console.error("[clearLateCancelRed]", {
        code: String(error?.code || "unknown").slice(0, 40),
      });
      throw new HttpsError("internal", "INTERNAL");
    }

    if (changed === true) {
      await writeAuditEntryInternal({
        action: "late_cancel_red_clear",
        targetType: "user",
        targetId: found.docId,
        targetLabel: "",
        result: "success",
        source: "cloud_function",
        meta: {
          reasonCode: "late_cancel_red_clear",
          statusFrom,
          statusTo: "none",
        },
        actorUid: request.auth.uid,
      });
    }

    return { ok: true };
  }
);

// ═══════════════════════════════════════════════════════════════
//  Usage Metrics — 雲端用量監控
//  定時從 Google Cloud Monitoring API 抓取 Firestore / Functions 用量
//  寫入 usageMetrics/{date} 供前端儀表板顯示
// ═══════════════════════════════════════════════════════════════

exports.watchRegistrationCallableHealth = onSchedule(
  {
    region: "asia-east1",
    schedule: "*/15 * * * *",
    timeZone: "Asia/Taipei",
    timeoutSeconds: 60,
    memory: "256MiB",
    maxInstances: 1,
  },
  async () => {
    try {
      const result = await checkRegistrationCallableHealth();
      console.log("[watchRegistrationCallableHealth]", result);
      return result;
    } catch (err) {
      const failure = {
        success: false,
        status: "failed",
        errorCode: String(err?.code || "internal").replace(/^functions\//i, "").slice(0, 80),
        errorMessage: String(err?.message || err || "Registration callable health check failed").slice(0, 500),
        checkedAtIso: new Date().toISOString(),
      };
      console.error("[watchRegistrationCallableHealth]", failure);
      try {
        await writeRegistrationMonitorState(REGISTRATION_CALLABLE_HEALTH_DOC_ID, {
          ...failure,
          lastCheckedAt: FieldValue.serverTimestamp(),
        });
      } catch (stateErr) {
        console.error("[watchRegistrationCallableHealth state]", stateErr);
      }
      try {
        await notifyOpsRecipients({
          title: "Registration callable monitor failed",
          body: `${failure.errorCode}: ${failure.errorMessage}`,
        });
      } catch (notifyErr) {
        console.error("[watchRegistrationCallableHealth notify]", notifyErr);
      }
      return failure;
    }
  },
);

exports.registrationSyntheticSmoke = onSchedule(
  {
    region: "asia-east1",
    schedule: "*/30 * * * *",
    timeZone: "Asia/Taipei",
    timeoutSeconds: 60,
    memory: "256MiB",
    maxInstances: 1,
  },
  async () => {
    const result = await runRegistrationSyntheticSmokeInternal({ source: "schedule" });
    console.log("[registrationSyntheticSmoke]", result);
  },
);

exports.runRegistrationSyntheticSmoke = onCall(
  { region: "asia-east1", timeoutSeconds: 60, memory: "256MiB", maxInstances: 2 },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }
    const access = await getCallerAccessContext(request);
    if (!access.isSuperAdmin) {
      throw new HttpsError("permission-denied", "super_admin only");
    }
    return runRegistrationSyntheticSmokeInternal({
      source: "manual",
      force: true,
      overrides: request.data || {},
    });
  },
);

exports.adjustTeamReservation = onCall(
  { region: "asia-east1", timeoutSeconds: 30, memory: "512MiB", minInstances: 0 },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }
    const callerUid = request.auth.uid;
    const { eventId, teamId, reservedSlots, requestId } = request.data || {};
    const safeEventId = String(eventId || "").trim();
    const safeTeamId = String(teamId || "").trim();
    const safeReservedSlots = Number(reservedSlots);
    if (!safeEventId) throw new HttpsError("invalid-argument", "eventId is required");
    if (!safeTeamId) throw new HttpsError("invalid-argument", "teamId is required");
    if (!Number.isFinite(safeReservedSlots) || safeReservedSlots < 0 || Math.trunc(safeReservedSlots) !== safeReservedSlots) {
      throw new HttpsError("invalid-argument", "reservedSlots must be a non-negative integer");
    }

    const safeRequestId = typeof requestId === "string" && requestId.length > 0
      ? requestId.slice(0, 100)
      : `team_res_${callerUid}_${safeEventId}_${safeTeamId}_${Date.now()}`;
    const dedupRef = db.collection("_regDedupe").doc(safeRequestId);
    try {
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
      await dedupRef.create({
        callerUid,
        createdAt: FieldValue.serverTimestamp(),
        expiresAt: Timestamp.fromDate(expiresAt),
      });
    } catch (e) {
      if (e.code === 6 || e.code === "already-exists") {
        return { success: true, deduplicated: true };
      }
      console.warn("[adjustTeamReservation] dedupe create failed:", e.message);
    }

    const callerRole = await getUserRoleFromFirestore(callerUid);
    const callerUserDoc = await findUserDocByUidOrLineUserId(callerUid);
    const callerName = callerUserDoc?.data?.displayName || callerUserDoc?.data?.name || callerUid;

    const result = await db.runTransaction(async (transaction) => {
      const eventDoc = await getEventDocByPublicIdInTransaction(transaction, safeEventId);
      if (!eventDoc) throw new HttpsError("not-found", "EVENT_NOT_FOUND");
      const eventRef = eventDoc.ref;
      const ed = eventDoc.data();
      if (isCourseLinkedEventData(ed)) {
        throw courseLinkedEventManagedByCourseError();
      }
      const maxCount = Math.max(0, Number(ed.max || 0) || 0);
      if (ed.status === "ended") throw new HttpsError("failed-precondition", "EVENT_ENDED");
      if (ed.status === "cancelled") throw new HttpsError("failed-precondition", "EVENT_CANCELLED");
      if (ed.date) {
        const startDate = parseEventStartDateInTaipei(ed.date);
        if (startDate && startDate <= new Date()) {
          throw new HttpsError("failed-precondition", "EVENT_ENDED");
        }
      }

      const teamInfo = await getTeamDocByTeamIdInTransaction(transaction, safeTeamId);
      if (!teamInfo) throw new HttpsError("not-found", "TEAM_NOT_FOUND");
      const isAdmin = isRoleAdminOrAbove(callerRole);
      // 取代 T-090f B1「自建俱樂部幹部須同時是活動主辦或委託人」：站長 2026-12-05 親選放寬，自建俱樂部幹部也能在別人的活動設團隊名額；幹部身分仍必要。
      const isTeamStaff = isTeamStaffForData(teamInfo.data, callerUid);
      const isEventManager = isEventOwnerForUid(ed, callerUid) || isEventDelegateForUid(ed, callerUid);
      if (!isAdmin && !isTeamStaff && !isEventManager) {
        throw new HttpsError("permission-denied", "PERMISSION_DENIED");
      }
      // 主辦／委託人但不是該隊幹部：只能減少該隊保留名額（釋出未使用佔位），不能增加（站長 2026-12-06）。
      const hostReleaseOnly = !isAdmin && !isTeamStaff;
      const teamName = String(teamInfo.data?.name || teamInfo.data?.teamName || safeTeamId).trim();

      const allRegsSnap = await transaction.get(eventRef.collection("registrations"));
      const allEventRegs = allRegsSnap.docs.map((doc) => {
        const data = doc.data();
        return {
          ...data,
          _docId: doc.id,
          registeredAt: data.registeredAt?.toDate?.()?.toISOString?.() || data.registeredAt,
        };
      });

      const memberUidSet = new Set();
      const addUid = (value) => {
        const safeValue = String(value || "").trim();
        if (safeValue) memberUidSet.add(safeValue);
      };
      const teamUsersByArray = await transaction.get(db.collection("users").where("teamIds", "array-contains", safeTeamId));
      teamUsersByArray.forEach((doc) => {
        const data = doc.data() || {};
        addUid(doc.id);
        addUid(data.uid);
        addUid(data.lineUserId);
      });
      const teamUsersByPrimary = await transaction.get(db.collection("users").where("teamId", "==", safeTeamId));
      teamUsersByPrimary.forEach((doc) => {
        const data = doc.data() || {};
        addUid(doc.id);
        addUid(data.uid);
        addUid(data.lineUserId);
      });
      addTeamStaffUidsToSet(memberUidSet, teamInfo.data);

      const activeRegs = allEventRegs
        .filter((reg) => reg.status === "confirmed" || reg.status === "waitlisted")
        .map((reg) => ({ ...reg }));
      const stampUpdates = [];
      activeRegs.forEach((reg) => {
        if (reg.participantType === "companion") return;
        if (!memberUidSet.has(String(reg.userId || "").trim())) return;
        if (registrationTeamReservationTeamId(reg) && registrationTeamReservationTeamId(reg) !== safeTeamId) return;
        const source = reg.status === "waitlisted" ? "waitlist" : (reg.teamSeatSource || "reserved");
        if (reg.teamReservationTeamId === safeTeamId && reg.teamReservationTeamName === teamName && reg.teamSeatSource === source) return;
        reg.teamReservationTeamId = safeTeamId;
        reg.teamReservationTeamName = teamName;
        reg.teamSeatSource = source;
        stampUpdates.push(reg);
      });

      const existingSummaries = normalizeTeamReservationSummaries(ed);
      const occupancyBefore = rebuildOccupancy({ ...ed, max: maxCount }, activeRegs);
      const beforeSummary = occupancyBefore.teamReservationSummaries.find((item) => item.teamId === safeTeamId) || {
        teamId: safeTeamId,
        teamName,
        reservedSlots: 0,
        usedSlots: 0,
        remainingSlots: 0,
        occupiedSlots: 0,
      };
      // 只能「減少」：等於或多於現有保留（含該隊本來沒有保留）一律拒絕，避免主辦替沒保留的隊打上團隊標記（顧問 §3.1302 P3）。
      if (hostReleaseOnly && safeReservedSlots >= (Number(beforeSummary.reservedSlots) || 0)) {
        throw new HttpsError("permission-denied", "HOST_RELEASE_ONLY");
      }
      const usedSlots = beforeSummary.usedSlots || 0;
      if (safeReservedSlots < usedSlots) {
        throw new HttpsError("failed-precondition", "RESERVED_BELOW_USED");
      }
      const baseCurrent = Math.max(0, occupancyBefore.current - Math.max(0, Number(beforeSummary.remainingSlots || 0) || 0));
      const maxReserved = usedSlots + Math.max(0, maxCount - baseCurrent);
      if (safeReservedSlots > maxReserved) {
        throw new HttpsError("failed-precondition", "RESERVED_OVER_CAPACITY");
      }

      const nextSummaries = existingSummaries.filter((item) => item.teamId !== safeTeamId);
      if (safeReservedSlots > 0 || usedSlots > 0) {
        nextSummaries.push({
          teamId: safeTeamId,
          teamName,
          reservedSlots: safeReservedSlots,
          usedSlots,
          remainingSlots: Math.max(0, safeReservedSlots - usedSlots),
          occupiedSlots: Math.max(safeReservedSlots, usedSlots),
          updatedAt: new Date().toISOString(),
          updatedByUid: callerUid,
          updatedByName: callerName,
        });
      }

      const eventForRebuild = { ...ed, max: maxCount, teamReservationSummaries: nextSummaries };
      const promotedCandidates = promoteWaitlistForAvailableSeats(eventForRebuild, activeRegs);
      const occupancy = rebuildOccupancy(eventForRebuild, activeRegs);
      const arSnap = await transaction.get(eventRef.collection("activityRecords"));
      const allArs = arSnap.docs.map((doc) => ({ ...doc.data(), _docId: doc.id }));
      const afterSummary = occupancy.teamReservationSummaries.find((item) => item.teamId === safeTeamId) || {
        teamId: safeTeamId,
        teamName,
        reservedSlots: 0,
        usedSlots: 0,
        remainingSlots: 0,
        occupiedSlots: 0,
      };

      const reservationRef = eventRef.collection("teamReservations").doc(safeTeamId);
      if (safeReservedSlots > 0 || afterSummary.usedSlots > 0) {
        transaction.set(reservationRef, {
          id: safeTeamId,
          teamId: safeTeamId,
          teamName,
          reservedSlots: safeReservedSlots,
          usedSlots: afterSummary.usedSlots || 0,
          remainingSlots: afterSummary.remainingSlots || 0,
          occupiedSlots: afterSummary.occupiedSlots || safeReservedSlots,
          updatedAt: FieldValue.serverTimestamp(),
          updatedByUid: callerUid,
          updatedByName: callerName,
        }, { merge: true });
      } else {
        transaction.delete(reservationRef);
      }

      for (const reg of stampUpdates) {
        transaction.update(eventRef.collection("registrations").doc(reg._docId), {
          teamReservationTeamId: reg.teamReservationTeamId,
          teamReservationTeamName: reg.teamReservationTeamName,
          teamSeatSource: reg.teamSeatSource,
        });
      }
      for (const candidate of promotedCandidates) {
        const update = {
          status: "confirmed",
          promotedAt: FieldValue.serverTimestamp(),
        };
        if (candidate.teamSeatSource) update.teamSeatSource = candidate.teamSeatSource;
        transaction.update(eventRef.collection("registrations").doc(candidate._docId), update);
        if (candidate.participantType !== "companion") {
          const ar = findActivityRecordForRegistration(allArs, candidate, "waitlisted");
          if (ar) transaction.update(eventRef.collection("activityRecords").doc(ar._docId), { status: "registered" });
        }
      }

      transaction.update(eventRef, {
        current: occupancy.current,
        realCurrent: occupancy.realCurrent,
        waitlist: occupancy.waitlist,
        participants: occupancy.participants,
        waitlistNames: occupancy.waitlistNames,
        participantsWithUid: occupancy.participantsWithUid,
        waitlistWithUid: occupancy.waitlistWithUid,
        teamReservationSummaries: occupancy.teamReservationSummaries,
        schemaVersion: 2,
        status: occupancy.status,
      });

      // 主辦釋出別隊名額：交易外以站內信通知該隊幹部（站長 2026-12-06 選「加站內信通知」；不發 LINE）。上限 20 人防大量寫入。
      let releaseNotifyUids = [];
      if (hostReleaseOnly) {
        const staffSet = new Set();
        addTeamStaffUidsToSet(staffSet, teamInfo.data);
        staffSet.delete(callerUid);
        releaseNotifyUids = [...staffSet].slice(0, 20);
      }

      return {
        event: occupancy,
        teamId: safeTeamId,
        teamName,
        releaseNotifyUids,
        eventData: { title: ed.title || "", date: ed.date || "", location: ed.location || "", type: ed.type || "" },
        before: beforeSummary,
        after: afterSummary,
        promoted: promotedCandidates.map((item) => ({
          id: item.id,
          docId: item._docId,
          userId: item.userId,
          userName: item.userName,
          teamSeatSource: item.teamSeatSource || null,
        })),
      };
    });

    const now = new Date();
    const timeStr = `${String(now.getMonth() + 1).padStart(2, "0")}/${String(now.getDate()).padStart(2, "0")} ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    const beforeSlots = Number(result.before?.reservedSlots || 0);
    const afterSlots = Number(result.after?.reservedSlots || 0);
    const logType = beforeSlots === 0 && afterSlots > 0
      ? "team_reservation_create"
      : (afterSlots === 0 ? "team_reservation_cancel" : "team_reservation_update");
    const postOps = [];
    for (const candidate of result.promoted) {
      postOps.push(
        writeInboxNotification({
          recipientUid: candidate.userId,
          title: "候補遞補通知",
          body:
            `恭喜！您已從候補名單自動遞補為正式參加者。\n\n` +
            `活動名稱：${result.eventData.title}\n` +
            `活動時間：${result.eventData.date}\n` +
            `活動地點：${result.eventData.location}`,
          category: "activity",
          categoryLabel: "活動",
        })
      );
      postOps.push(
        adjustExpInternal({
          targetUid: candidate.userId,
          amount: 10,
          reason: `候補遞補報名：${result.eventData.title}`,
          ruleKey: "register_activity",
          operatorUid: callerUid,
          dedupKey: `regexp_${candidate.userId}_${safeEventId}`,
        })
      );
    }
    for (const staffUid of result.releaseNotifyUids) {
      postOps.push(
        writeInboxNotification({
          recipientUid: staffUid,
          title: "團隊名額已調整",
          body:
            `活動主辦調整了「${result.teamName}」在這場活動保留的團隊名額：${beforeSlots} → ${afterSlots}。\n\n` +
            `活動名稱：${result.eventData.title}\n` +
            `活動時間：${result.eventData.date}\n` +
            `活動地點：${result.eventData.location}`,
          category: "activity",
          categoryLabel: "活動",
        })
      );
    }
    postOps.push(
      db.collection("operationLogs").add({
        type: logType,
        typeName: "俱樂部席位",
        content: `${result.teamName} 俱樂部席位 ${beforeSlots} → ${afterSlots}，已使用 ${result.after.usedSlots || 0}，剩餘 ${result.after.remainingSlots || 0}`,
        operator: callerName,
        actorUid: callerUid,
        eventId: safeEventId,
        teamId: result.teamId,
        teamName: result.teamName,
        beforeReservedSlots: beforeSlots,
        afterReservedSlots: afterSlots,
        usedSlots: result.after.usedSlots || 0,
        remainingSlots: result.after.remainingSlots || 0,
        promotedCount: result.promoted.length,
        time: timeStr,
        createdAt: FieldValue.serverTimestamp(),
      })
    );
    await settleBestEffortPostCommitOps("adjustTeamReservation", postOps);

    return {
      success: true,
      event: result.event,
      teamReservation: result.after,
      promoted: result.promoted,
    };
  }
);

const USAGE_PROJECT_ID = "fc-football-6c8dc";

/**
 * 透過 Google Cloud Monitoring API v3 查詢指定 metric
 * 使用 ADC (Application Default Credentials) — Cloud Functions 內建
 */
async function queryMonitoringMetric(metricType, hours = 24) {
  const { GoogleAuth } = require("google-auth-library");
  const auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/monitoring.read"] });
  const client = await auth.getClient();

  const now = new Date();
  const startTime = new Date(now.getTime() - hours * 60 * 60 * 1000);

  const filter = `metric.type="${metricType}" AND resource.labels.project_id="${USAGE_PROJECT_ID}"`;
  const url = `https://monitoring.googleapis.com/v3/projects/${USAGE_PROJECT_ID}/timeSeries`
    + `?filter=${encodeURIComponent(filter)}`
    + `&interval.startTime=${startTime.toISOString()}`
    + `&interval.endTime=${now.toISOString()}`
    + `&aggregation.alignmentPeriod=${hours * 3600}s`
    + `&aggregation.perSeriesAligner=ALIGN_SUM`;

  const res = await client.request({ url, method: "GET" });
  return res.data;
}

/** 從 Monitoring API 回應中提取數值總和 */
function extractMetricSum(data) {
  if (!data || !data.timeSeries || data.timeSeries.length === 0) return 0;
  let total = 0;
  for (const series of data.timeSeries) {
    for (const point of (series.points || [])) {
      const v = point.value;
      total += v.int64Value ? parseInt(v.int64Value) : (v.doubleValue || 0);
    }
  }
  return total;
}

/** 從 Monitoring API 回應中提取分布值 (distribution) 的 count */
function extractDistributionCount(data) {
  if (!data || !data.timeSeries || data.timeSeries.length === 0) return 0;
  let total = 0;
  for (const series of data.timeSeries) {
    for (const point of (series.points || [])) {
      const v = point.value;
      if (v.distributionValue) {
        total += v.distributionValue.count ? parseInt(v.distributionValue.count) : 0;
      } else {
        total += v.int64Value ? parseInt(v.int64Value) : (v.doubleValue || 0);
      }
    }
  }
  return total;
}

function extractMonitoringPointNumber(point) {
  const v = point && point.value ? point.value : {};
  if (v.int64Value != null) return parseInt(v.int64Value, 10) || 0;
  if (v.doubleValue != null) return Number(v.doubleValue) || 0;
  if (v.distributionValue && v.distributionValue.count != null) {
    return parseInt(v.distributionValue.count, 10) || 0;
  }
  return 0;
}

function incrementMetricBucket(target, key, value) {
  const safeKey = key == null || key === "" ? "unknown" : String(key);
  target[safeKey] = (target[safeKey] || 0) + (Number(value) || 0);
}

function metricBucketToRows(bucket, limit = 12) {
  return Object.entries(bucket || {})
    .map(([key, requests]) => ({ key, requests: Math.round(Number(requests) || 0) }))
    .sort((a, b) => b.requests - a.requests)
    .slice(0, limit);
}

function classifyMapsSku(metricLabels, resourceLabels) {
  const haystack = [
    metricLabels && metricLabels.maps_api,
    metricLabels && metricLabels.platform_type,
    resourceLabels && resourceLabels.api,
    resourceLabels && resourceLabels.method,
    resourceLabels && resourceLabels.version,
  ].filter(Boolean).join(" ").toLowerCase();

  if (haystack.includes("geocod")) return "geocoding";
  if (
    haystack.includes("maps javascript")
    || haystack.includes("javascript")
    || haystack.includes("maps-backend")
    || haystack.includes("dynamic")
    || haystack.includes("map load")
  ) {
    return "dynamicMaps";
  }
  return "other";
}

function isMapsErrorResponse(responseCode) {
  const code = String(responseCode || "").toLowerCase();
  if (!code || code === "unknown") return false;
  if (code === "ok" || code === "success") return false;
  if (/^2\d\d$/.test(code)) return false;
  return true;
}

function summarizeMapsUsage(data) {
  const byApi = {};
  const byPlatform = {};
  const byResponseCode = {};
  const byCredential = {};
  const skuRequests = { dynamicMaps: 0, geocoding: 0, other: 0 };
  let totalRequests = 0;
  let successRequests = 0;
  let errorRequests = 0;

  const seriesList = data && data.timeSeries ? data.timeSeries : [];
  for (const series of seriesList) {
    const metricLabels = (series.metric && series.metric.labels) || {};
    const resourceLabels = (series.resource && series.resource.labels) || {};
    const apiKey = metricLabels.maps_api || resourceLabels.api || resourceLabels.method || "unknown";
    const platformKey = metricLabels.platform_type || "unknown";
    const responseKey = metricLabels.response_code || "unknown";
    const credentialKey = metricLabels.credential_id || "unknown";
    let seriesTotal = 0;

    for (const point of (series.points || [])) {
      seriesTotal += extractMonitoringPointNumber(point);
    }

    if (!seriesTotal) continue;
    totalRequests += seriesTotal;
    if (isMapsErrorResponse(responseKey)) errorRequests += seriesTotal;
    else successRequests += seriesTotal;

    incrementMetricBucket(byApi, apiKey, seriesTotal);
    incrementMetricBucket(byPlatform, platformKey, seriesTotal);
    incrementMetricBucket(byResponseCode, responseKey, seriesTotal);
    incrementMetricBucket(byCredential, credentialKey, seriesTotal);
    const skuKey = classifyMapsSku(metricLabels, resourceLabels);
    skuRequests[skuKey] = (skuRequests[skuKey] || 0) + seriesTotal;
  }

  return {
    totalRequests: Math.round(totalRequests),
    successRequests: Math.round(successRequests),
    errorRequests: Math.round(errorRequests),
    skuRequests: {
      dynamicMaps: Math.round(skuRequests.dynamicMaps || 0),
      geocoding: Math.round(skuRequests.geocoding || 0),
      other: Math.round(skuRequests.other || 0),
    },
    byApi: metricBucketToRows(byApi),
    byPlatform: metricBucketToRows(byPlatform, 8),
    byResponseCode: metricBucketToRows(byResponseCode, 8),
    byCredential: metricBucketToRows(byCredential, 8),
    rawSeriesCount: seriesList.length,
    periodHours: 24,
    source: "cloud_monitoring",
    metricType: "maps.googleapis.com/service/v2/request_count",
  };
}

/**
 * fetchUsageMetrics — 每小時自動抓取用量指標
 * 也可透過 onCall 手動觸發
 */
async function collectUsageMetrics() {
  const metrics = {};
  const errors = [];
  let mapsUsage = null;

  // 定義要抓的指標
  const metricQueries = [
    // Firestore
    { key: "firestoreReads",   metric: "firestore.googleapis.com/document/read_count",   extractor: extractMetricSum },
    { key: "firestoreWrites",  metric: "firestore.googleapis.com/document/write_count",  extractor: extractMetricSum },
    { key: "firestoreDeletes", metric: "firestore.googleapis.com/document/delete_count", extractor: extractMetricSum },
    // Cloud Functions
    { key: "functionsInvocations", metric: "cloudfunctions.googleapis.com/function/execution_count", extractor: extractMetricSum },
    { key: "functionsLatency", metric: "cloudfunctions.googleapis.com/function/execution_times", extractor: extractDistributionCount },
    // Cloud Run（Gen 2 Functions 底層）
    { key: "cloudRunRequests",       metric: "run.googleapis.com/request_count",                     extractor: extractMetricSum, optional: true },
    { key: "cloudRunInstanceTime",   metric: "run.googleapis.com/container/billable_instance_time",  extractor: extractMetricSum, optional: true },
    // Cloud Storage
    { key: "storageApiRequests",     metric: "storage.googleapis.com/api/request_count",             extractor: extractMetricSum, optional: true },
    { key: "storageBytesReceived",   metric: "storage.googleapis.com/network/received_bytes_count",  extractor: extractMetricSum, optional: true },
    { key: "storageBytesSent",       metric: "storage.googleapis.com/network/sent_bytes_count",      extractor: extractMetricSum, optional: true },
    // App Engine
    { key: "appEngineRequests",      metric: "appengine.googleapis.com/http/server/response_count",  extractor: extractMetricSum, optional: true },
  ];

  for (const q of metricQueries) {
    try {
      const data = await queryMonitoringMetric(q.metric, 24);
      metrics[q.key] = q.extractor(data);
    } catch (err) {
      if (!q.optional) errors.push(`${q.key}: ${err.message || err}`);
      metrics[q.key] = null;
    }
  }

  // Firestore 儲存量
  // 嘗試多種 metric 名稱（不同 Firestore 模式/方案有不同 metric）
  // 此指標在 Spark 方案或新啟用 Monitoring API 的專案可能不存在，靜默跳過不報錯
  const storageMetricCandidates = [
    "firestore.googleapis.com/storage/size",
    "firestore.googleapis.com/document/storage/size",
  ];
  metrics.firestoreStorageBytes = null;
  for (const candidate of storageMetricCandidates) {
    try {
      const data = await queryMonitoringMetric(candidate, 2);
      if (data && data.timeSeries && data.timeSeries.length > 0) {
        const points = data.timeSeries[0].points || [];
        if (points.length > 0) {
          const v = points[0].value;
          metrics.firestoreStorageBytes = v.int64Value ? parseInt(v.int64Value) : (v.doubleValue || 0);
          break; // 找到就停
        }
      }
    } catch (_) {
      // 此 metric 不存在，嘗試下一個候選
    }
  }
  if (!metrics.firestoreStorageBytes) {
    // 靜默設為 null，不計入 errors（此指標在部分方案不可用是預期行為）
    metrics.firestoreStorageBytes = null;
  }

  try {
    const mapsCountData = await queryMonitoringMetric("maps.googleapis.com/service/v2/request_count", 24);
    mapsUsage = summarizeMapsUsage(mapsCountData);
  } catch (err) {
    errors.push(`googleMapsUsage: ${err.message || err}`);
    mapsUsage = {
      totalRequests: null,
      successRequests: null,
      errorRequests: null,
      skuRequests: { dynamicMaps: null, geocoding: null, other: null },
      byApi: [],
      byPlatform: [],
      byResponseCode: [],
      byCredential: [],
      periodHours: 24,
      source: "cloud_monitoring",
      metricType: "maps.googleapis.com/service/v2/request_count",
      error: String(err.message || err),
    };
  }

  // ── BigQuery Billing Export：取得本月實際費用 ──
  const billingData = { totalCost: null, costByService: null, currency: "USD", billingPeriod: null, googleMaps: null };
  try {
    const { BigQuery } = require("@google-cloud/bigquery");
    const bq = new BigQuery({ projectId: USAGE_PROJECT_ID });

    const billingNow = new Date();
    const invoiceMonth = String(billingNow.getUTCFullYear()) + String(billingNow.getUTCMonth() + 1).padStart(2, "0");
    billingData.billingPeriod = invoiceMonth.slice(0, 4) + "-" + invoiceMonth.slice(4);

    const query = `
      SELECT
        service.description AS service_name,
        SUM(cost) AS cost,
        SUM(IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) c), 0)) AS credits,
        ANY_VALUE(currency) AS currency
      FROM \`${USAGE_PROJECT_ID}.billing_export.gcp_billing_export_v1_017F3E_4F4035_320E24\`
      WHERE invoice.month = @invoiceMonth
        AND project.id = @projectId
      GROUP BY service_name
      ORDER BY cost DESC
    `;

    const [rows] = await bq.query({
      query,
      params: { invoiceMonth, projectId: USAGE_PROJECT_ID },
    });

    if (rows && rows.length > 0) {
      const costByService = {};
      let totalCost = 0;
      let totalCredits = 0;
      for (const row of rows) {
        const svc = row.service_name || "other";
        const cost = Number(row.cost) || 0;
        const credits = Number(row.credits) || 0;
        costByService[svc] = Math.round((cost + credits) * 100) / 100;
        totalCost += cost;
        totalCredits += credits;
        if (row.currency) billingData.currency = row.currency;
      }
      billingData.totalCost = Math.round((totalCost + totalCredits) * 100) / 100;
      billingData.costByService = costByService;
    }

    const mapsBillingQuery = `
      SELECT
        sku.description AS sku_name,
        SUM(cost) AS cost,
        SUM(IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) c), 0)) AS credits,
        SUM(IFNULL(usage.amount, 0)) AS usage_amount,
        ANY_VALUE(usage.unit) AS usage_unit,
        ANY_VALUE(currency) AS currency
      FROM \`${USAGE_PROJECT_ID}.billing_export.gcp_billing_export_v1_017F3E_4F4035_320E24\`
      WHERE invoice.month = @invoiceMonth
        AND project.id = @projectId
        AND LOWER(service.description) LIKE '%maps%'
      GROUP BY sku_name
      ORDER BY cost DESC
    `;

    const [mapsRows] = await bq.query({
      query: mapsBillingQuery,
      params: { invoiceMonth, projectId: USAGE_PROJECT_ID },
    });

    const mapsCostBySku = {};
    const mapsUsageBySku = {};
    let mapsTotalCost = 0;
    let mapsTotalCredits = 0;
    let mapsCurrency = billingData.currency || "USD";

    for (const row of (mapsRows || [])) {
      const sku = row.sku_name || "other";
      const cost = Number(row.cost) || 0;
      const credits = Number(row.credits) || 0;
      const netCost = Math.round((cost + credits) * 100) / 100;
      mapsCostBySku[sku] = netCost;
      mapsUsageBySku[sku] = {
        amount: Math.round((Number(row.usage_amount) || 0) * 10000) / 10000,
        unit: row.usage_unit || "",
      };
      mapsTotalCost += cost;
      mapsTotalCredits += credits;
      if (row.currency) mapsCurrency = row.currency;
    }

    billingData.googleMaps = {
      totalCost: Math.round((mapsTotalCost + mapsTotalCredits) * 100) / 100,
      costBySku: mapsCostBySku,
      usageBySku: mapsUsageBySku,
      currency: mapsCurrency,
      billingPeriod: billingData.billingPeriod,
      source: "bigquery_billing_export",
    };
  } catch (err) {
    console.warn("[fetchUsageMetrics] BigQuery billing fetch failed:", err.message || err);
    billingData.totalCost = null;
    billingData.googleMaps = {
      totalCost: null,
      costBySku: null,
      usageBySku: null,
      currency: "USD",
      billingPeriod: billingData.billingPeriod,
      source: "bigquery_billing_export",
      error: String(err.message || err),
    };
  }

  // ── 用量估算費用（作為 Billing API 的即時備援） ──
  const estimated = { totalCost: 0, breakdown: {} };
  const PRICING = {
    firestoreReads:   { free: 50000,   pricePerUnit: 0.06 / 100000 },
    firestoreWrites:  { free: 20000,   pricePerUnit: 0.18 / 100000 },
    firestoreDeletes: { free: 20000,   pricePerUnit: 0.02 / 100000 },
    functionsInvocations: { free: 66666, pricePerUnit: 0.40 / 1000000 },
  };
  for (const [key, pricing] of Object.entries(PRICING)) {
    const used = metrics[key] || 0;
    const overage = Math.max(0, used - pricing.free);
    const cost = Math.round(overage * pricing.pricePerUnit * 10000) / 10000;
    estimated.breakdown[key] = { used, free: pricing.free, overage, cost };
    estimated.totalCost += cost;
  }
  estimated.totalCost = Math.round(estimated.totalCost * 100) / 100;

  // 寫入 Firestore
  const now = new Date();
  const taipeiOffset = 8 * 60 * 60 * 1000;
  const taipeiDate = new Date(now.getTime() + taipeiOffset);
  const dateKey = taipeiDate.toISOString().slice(0, 10).replace(/-/g, "");

  const docData = {
    ...metrics,
    mapsUsage,
    billing: billingData,
    estimated,
    collectedAt: FieldValue.serverTimestamp(),
    dateKey,
    periodHours: 24,
    errors: errors.length > 0 ? errors : null,
  };

  await db.collection("usageMetrics").doc(dateKey).set(docData, { merge: true });
  console.log(`[fetchUsageMetrics] ${dateKey} written:`, JSON.stringify({ ...metrics, mapsUsage }));
  return { dateKey, metrics: { ...metrics, mapsUsage }, billing: billingData, estimated, errors };
}

// 定時排程：每 6 小時執行
exports.fetchUsageMetrics = onSchedule(
  { schedule: "every 6 hours", region: "asia-east1", timeoutSeconds: 120 },
  async () => {
    await collectUsageMetrics();
  }
);

// Temporary standalone operations LTV report（admin 以上）
async function fetchOpsLtvActiveEntriesByDay(startDate, endDate) {
  const dayKeys = listDateKeys(startDate, endDate);
  const activeEntriesByDay = {};
  let auditEntryReads = 0;
  const batchSize = 8;

  for (let i = 0; i < dayKeys.length; i += batchSize) {
    const slice = dayKeys.slice(i, i + batchSize);
    const results = await Promise.all(slice.map(async (dayKey) => {
      const auditDayKey = String(dayKey || "").replace(/-/g, "");
      const snap = await db.collection("auditLogsByDay")
        .doc(auditDayKey)
        .collection("auditEntries")
        .where("action", "==", "login_success")
        .get();
      return { dayKey, snap };
    }));

    results.forEach(({ dayKey, snap }) => {
      auditEntryReads += snap.size;
      activeEntriesByDay[dayKey] = snap.docs
        .map((doc) => {
          const data = doc.data() || {};
          return String(data.actorUid || data.targetId || data.uid || "").trim();
        })
        .filter(Boolean);
    });
  }

  return {
    activeEntriesByDay,
    auditEntryReads,
    queriedAuditDays: dayKeys.length,
  };
}

async function fetchOpsLtvEngagementSources() {
  const [eventsSnap, registrationsSnap, attendanceSnap] = await Promise.all([
    db.collection("events")
      .select("id", "title", "date", "status", "type", "sportTag")
      .get(),
    db.collectionGroup("registrations")
      .select("userId", "eventId", "status", "participantType", "companionId", "registeredAt", "createdAt", "updatedAt")
      .get(),
    db.collectionGroup("attendanceRecords")
      .select("uid", "eventId", "type", "status", "participantType", "companionId", "time", "checkInTime", "checkOutTime", "createdAt", "updatedAt")
      .get(),
  ]);

  const isSubcollectionDoc = (doc) => doc.ref.path.split("/").length > 2;

  return {
    events: eventsSnap.docs.map((doc) => ({ id: doc.id, data: doc.data() || {} })),
    registrations: registrationsSnap.docs
      .filter(isSubcollectionDoc)
      .map((doc) => ({ id: doc.id, data: doc.data() || {} })),
    attendanceRecords: attendanceSnap.docs
      .filter(isSubcollectionDoc)
      .map((doc) => ({ id: doc.id, data: doc.data() || {} })),
    eventsRead: eventsSnap.size,
    registrationReads: registrationsSnap.size,
    attendanceReads: attendanceSnap.size,
  };
}

exports.getOpsLtvReport = onCall(
  { region: "asia-east1", timeoutSeconds: 180, memory: "512MiB" },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "請先登入");
    }

    const access = await getCallerAccessContext(request);
    if ((ROLE_LEVELS[access.role] || 0) < ROLE_LEVELS.admin) {
      throw new HttpsError("permission-denied", "只有 admin 以上可以查看營運報表");
    }

    let range;
    try {
      range = clampDateRange({
        startDate: String(request.data?.startDate || "").trim(),
        endDate: String(request.data?.endDate || "").trim(),
      });
    } catch (err) {
      const message = err?.message === "DATE_RANGE_TOO_LARGE"
        ? "查詢區間最多 180 天"
        : "日期區間格式不正確";
      const code = err?.message === "DATE_RANGE_TOO_LARGE" ? "out-of-range" : "invalid-argument";
      throw new HttpsError(code, message);
    }

    const todayKey = msToTaipeiDateKey(Date.now());
    const activeStart = addDaysKey(range.startDate, -29);
    const activeEnd = [addDaysKey(range.endDate, 30), todayKey].sort()[0];
    const [usersSnap, activePack, engagementPack] = await Promise.all([
      db.collection("users").get(),
      fetchOpsLtvActiveEntriesByDay(activeStart, activeEnd),
      fetchOpsLtvEngagementSources(),
    ]);

    const users = usersSnap.docs.map((doc) => ({
      id: doc.id,
      data: doc.data() || {},
    }));
    const report = buildOpsLtvReport({
      users,
      activeEntriesByDay: activePack.activeEntriesByDay,
      events: engagementPack.events,
      registrations: engagementPack.registrations,
      attendanceRecords: engagementPack.attendanceRecords,
      startDate: range.startDate,
      endDate: range.endDate,
      source: {
        usersRead: usersSnap.size,
        auditEntryReads: activePack.auditEntryReads,
        queriedAuditDays: activePack.queriedAuditDays,
        eventsRead: engagementPack.eventsRead,
        registrationReads: engagementPack.registrationReads,
        attendanceReads: engagementPack.attendanceReads,
        estimatedReads: usersSnap.size
          + activePack.auditEntryReads
          + engagementPack.eventsRead
          + engagementPack.registrationReads
          + engagementPack.attendanceReads,
        checkedByUid: request.auth.uid,
        checkedByRole: access.role,
      },
    });

    return { ok: true, report };
  }
);

// 手動觸發（admin 以上）
exports.fetchUsageMetricsManual = onCall(
  { region: "asia-east1", timeoutSeconds: 120 },
  async (request) => {
    if (!request.auth) throw new HttpsError("unauthenticated", "未登入");
    const callerUid = request.auth.uid;
    const callerDoc = await db.collection("users").doc(callerUid).get();
    const callerRole = callerDoc.exists ? callerDoc.data().role : "user";
    const allowedRoles = ["super_admin", "admin"];
    if (!allowedRoles.includes(callerRole)) {
      throw new HttpsError("permission-denied", "僅限管理員以上");
    }
    const result = await collectUsageMetrics();
    return { success: true, ...result };
  }
);

// ═══════════════════════════════════════════
//  Education: Secure Check-in（教育簽到 — 後端驗證）
//  僅俱樂部幹部（captainUid / leaderUids / coachUids）可執行簽到
// ═══════════════════════════════════════════
exports.eduCheckin = onCall(
  { region: "asia-east1", timeoutSeconds: 30 },
  async (request) => {
    // 1. 登入驗證
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "必須登入才能執行簽到");
    }
    const callerUid = request.auth.uid;

    const { teamId, records } = request.data || {};

    // 2. 參數驗證
    if (!normalizeTeamId(teamId) || normalizeTeamId(teamId) !== teamId) {
      throw new HttpsError("invalid-argument", "teamId 必須為有效的單一文件 ID");
    }
    if (!Array.isArray(records) || records.length === 0) {
      throw new HttpsError("invalid-argument", "records 必須為非空陣列");
    }
    if (records.length > 100) {
      throw new HttpsError("invalid-argument", "單次簽到不得超過 100 筆");
    }

    // 3. 驗證呼叫者是否為該俱樂部幹部
    //    F1：文件 id 優先；查無時只接受唯一的舊 id 欄位，重複命中拒絕。
    const teamSnap = await resolveTeamSnapshot(db, teamId, HttpsError);
    if (!teamSnap) {
      throw new HttpsError("not-found", "俱樂部不存在");
    }
    const team = teamSnap.data();

    const isStaff =
      team.captainUid === callerUid ||
      team.creatorUid === callerUid ||
      team.ownerUid === callerUid ||
      team.leaderUid === callerUid ||
      (Array.isArray(team.leaderUids) && team.leaderUids.includes(callerUid)) ||
      (Array.isArray(team.coachUids) && team.coachUids.includes(callerUid));

    if (!isStaff) {
      throw new HttpsError("permission-denied", "僅俱樂部幹部可執行簽到");
    }

    // 4. 驗證日期合法性（不允許未來日期，最多回溯 7 天）
    const now = new Date();
    const taipeiOffset = 8 * 60 * 60 * 1000;
    const todayTaipei = new Date(now.getTime() + taipeiOffset).toISOString().slice(0, 10);

    // 5. 收集所有 studentId + date 組合，用於重複檢查
    const checkPairs = new Set();
    const validatedRecords = [];

    for (const r of records) {
      if (typeof r.studentId !== "string" || !r.studentId.trim()) {
        throw new HttpsError("invalid-argument", "每筆記錄需包含 studentId");
      }
      if (typeof r.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(r.date)) {
        throw new HttpsError("invalid-argument", "date 格式須為 YYYY-MM-DD");
      }
      // 不允許未來日期
      if (r.date > todayTaipei) {
        throw new HttpsError("invalid-argument", "不允許簽到未來日期：" + r.date);
      }
      // 最多回溯 7 天
      const diffDays = (new Date(todayTaipei) - new Date(r.date)) / (1000 * 60 * 60 * 24);
      if (diffDays > 7) {
        throw new HttpsError("invalid-argument", "簽到日期不得超過 7 天前：" + r.date);
      }
      // 同一批次內不可重複 studentId+date
      const pairKey = r.studentId + "_" + r.date;
      if (checkPairs.has(pairKey)) continue;
      checkPairs.add(pairKey);
      validatedRecords.push(r);
    }

    // 6. 查詢已存在的簽到紀錄，跳過重複
    const studentIds = [...new Set(validatedRecords.map((r) => r.studentId))];
    const dates = [...new Set(validatedRecords.map((r) => r.date))];
    const existingKeys = new Set();

    // Firestore in 查詢限制 30 個元素，分批查
    for (let i = 0; i < studentIds.length; i += 30) {
      const chunk = studentIds.slice(i, i + 30);
      for (const date of dates) {
        const snap = await db.collection("eduAttendance")
          .where("teamId", "==", teamId)
          .where("studentId", "in", chunk)
          .where("date", "==", date)
          .where("status", "==", "active")
          .get();
        snap.forEach((doc) => {
          const d = doc.data();
          existingKeys.add(d.studentId + "_" + d.date);
        });
      }
    }

    // 7. 批次寫入（僅新紀錄，伺服器端生成 ID）
    const batch = db.batch();
    const written = [];

    for (const r of validatedRecords) {
      const pairKey = r.studentId + "_" + r.date;
      if (existingKeys.has(pairKey)) continue; // 跳過已存在

      const docRef = db.collection("eduAttendance").doc(); // 伺服器生成 ID
      const docId = docRef.id;

      const payload = {
        id: docId,
        teamId: teamId,
        groupId: r.groupId || "",
        coursePlanId: r.coursePlanId || null,
        studentId: r.studentId,
        studentName: typeof r.studentName === "string" ? r.studentName.slice(0, 50) : "",
        parentUid: r.parentUid || null,
        selfUid: r.selfUid || null,
        checkedInByUid: callerUid,
        date: r.date,
        time: typeof r.time === "string" ? r.time.slice(0, 5) : "",
        sessionNumber: r.sessionNumber || null,
        status: "active",
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      };

      batch.set(docRef, payload);
      written.push({ id: docId, studentId: r.studentId, studentName: payload.studentName });
    }

    if (written.length > 0) {
      await batch.commit();
    }

    return { success: true, count: written.length, records: written };
  }
);

// T-022: deliverToInbox actionType／meta 白名單（fail-closed）
const DELIVER_INBOX_SAFE_ID_RE = /^[A-Za-z0-9_-]{1,120}$/;
const DELIVER_INBOX_TEAM_JOIN_GROUP_RE = /^tjr_\d{10,16}_[a-z0-9]{1,8}$/;
const DELIVER_INBOX_TOURNAMENT_REG_GROUP_RE = /^trg_\d{10,16}_[a-z0-9]{1,8}$/;
const DELIVER_INBOX_REVIEW_GROUP_PREFIX_RE = /^(tjr|trg|tfa)_/i;
// 保留 id：reviewTeamJoin 伺服器端審核結果通知 msg_<groupId>_review（team-join-review.js buildReviewNoticeMessageId）。
// 客戶端不得使用，否則可先種同 id 假訊息讓真通知被當重複、或用廣播 set 覆寫（終驗 P3）。
// 2026-12-08 好友／關注：frq_（好友申請）、flw_（關注通知）由 socialAction 寫，客戶端不得先種同 ID；對應 Rules isServerOnlyInboxId（兩邊前綴清單由 tests/unit/social-inbox-reserved-id.test.js 鎖住）。
const DELIVER_INBOX_RESERVED_ID_RE = /^(?:msg_tjr_[A-Za-z0-9_-]*_review|frq_[A-Za-z0-9_-]*|flw_[A-Za-z0-9_-]*)$/i;

async function getDeliverInboxTournament(tournamentId) {
  const directSnap = await db.collection("tournaments").doc(tournamentId).get();
  if (directSnap.exists) {
    return { docId: directSnap.id, data: directSnap.data() || {} };
  }
  const querySnap = await db.collection("tournaments")
    .where("id", "==", tournamentId)
    .limit(1)
    .get();
  if (querySnap.empty) return null;
  const doc = querySnap.docs[0];
  return { docId: doc.id, data: doc.data() || {} };
}

async function sanitizeDeliverToInboxMessage(request, message, { targetUid, isBroadcast }) {
  const callerUid = request.auth.uid;
  const actionType = message.actionType;
  const knownActionTypes = [
    "team_join_request",
    "tournament_register_request",
    "tournament_friendly_application",
    "edu_checkin",
    "edu_reminder",
    "edu_report",
  ];
  const reject = (code, reason) => {
    console.warn("[deliverToInbox] rejected", {
      reason,
      actionType: knownActionTypes.includes(actionType) ? actionType : "(other)",
      broadcast: !!isBroadcast,
    });
    throw new HttpsError(code, reason);
  };
  const invalid = (reason) => reject("invalid-argument", reason);
  const denied = (reason) => reject("permission-denied", reason);
  const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
  const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value) && Object.prototype.toString.call(value) === "[object Object]";
  const isNonEmpty = (value) => value !== undefined && value !== null && value !== "";
  const requireSafeId = (value, reason) => {
    if (typeof value !== "string" || !DELIVER_INBOX_SAFE_ID_RE.test(value)) {
      invalid(reason);
    }
    return value;
  };
  const normalizeName = (value, reason) => {
    if (value === undefined || value === null) return "";
    if (typeof value !== "string") invalid(reason);
    const trimmed = value.trim();
    if (trimmed.length > 200) invalid(reason);
    return trimmed;
  };
  const optionalShortString = (value, maxLength, reason) => {
    if (value === undefined || value === null) return "";
    if (typeof value !== "string" || value.length > maxLength) invalid(reason);
    return value;
  };

  requireSafeId(message.id, "INVALID_MESSAGE_ID");
  if (DELIVER_INBOX_RESERVED_ID_RE.test(message.id)) invalid("RESERVED_MESSAGE_ID");
  if (!isBroadcast) requireSafeId(targetUid, "INVALID_TARGET_UID");

  if (actionType === undefined || actionType === null || actionType === "") {
    const stripped = [];
    if (isNonEmpty(message.actionStatus)) stripped.push("actionStatus");
    if (isNonEmpty(message.reviewerName)) stripped.push("reviewerName");
    let meta = null;
    if (isPlainObject(message.meta)) {
      meta = { ...message.meta };
      if (hasOwn(message.meta, "groupId")) {
        delete meta.groupId;
        stripped.push("meta.groupId");
      }
    } else if (message.meta !== undefined && message.meta !== null) {
      stripped.push("meta");
    }
    if (stripped.length > 0) {
      console.warn("[deliverToInbox] stripped review fields from untyped message", {
        stripped,
        broadcast: !!isBroadcast,
      });
    }
    return { actionType: null, actionStatus: null, reviewerName: null, meta };
  }

  if (typeof actionType !== "string") invalid("INVALID_ACTION_TYPE");
  if (isBroadcast) invalid("ACTION_TYPE_NOT_ALLOWED_FOR_BROADCAST");
  if (!knownActionTypes.includes(actionType)) invalid("UNSUPPORTED_ACTION_TYPE");
  if (isNonEmpty(message.reviewerName)) invalid("REVIEWER_NAME_NOT_ALLOWED");
  if (!isPlainObject(message.meta)) invalid("META_REQUIRED");

  const meta = message.meta;
  const actionStatus = message.actionStatus;
  const result = (sanitizedMeta) => ({
    actionType,
    actionStatus,
    reviewerName: null,
    meta: sanitizedMeta,
  });
  const directReader = { get: (refOrQuery) => refOrQuery.get() };

  if (actionType === "team_join_request") {
    if (actionStatus !== "pending") invalid("INVALID_ACTION_STATUS");
    const teamId = requireSafeId(meta.teamId, "INVALID_TEAM_ID");
    const applicantUid = requireSafeId(meta.applicantUid, "INVALID_APPLICANT_UID");
    if (typeof meta.groupId !== "string" || !DELIVER_INBOX_TEAM_JOIN_GROUP_RE.test(meta.groupId)) {
      invalid("INVALID_GROUP_ID");
    }
    const sanitizedMeta = {
      teamId,
      teamName: normalizeName(meta.teamName, "INVALID_TEAM_NAME"),
      applicantUid,
      applicantName: normalizeName(meta.applicantName, "INVALID_APPLICANT_NAME"),
      groupId: meta.groupId,
    };
    if (applicantUid !== callerUid) denied("APPLICANT_MUST_BE_CALLER");
    const teamDoc = await getTeamDocByTeamId(teamId);
    if (!teamDoc) denied("TEAM_NOT_FOUND");
    if (!isTeamStaffForData(teamDoc.data, targetUid)) denied("RECIPIENT_NOT_TEAM_STAFF");
    return result(sanitizedMeta);
  }

  if (actionType === "tournament_register_request") {
    if (actionStatus !== "pending") invalid("INVALID_ACTION_STATUS");
    const tournamentId = requireSafeId(meta.tournamentId, "INVALID_TOURNAMENT_ID");
    const teamId = requireSafeId(meta.teamId, "INVALID_TEAM_ID");
    const applicantUid = requireSafeId(meta.applicantUid, "INVALID_APPLICANT_UID");
    if (typeof meta.groupId !== "string" || !DELIVER_INBOX_TOURNAMENT_REG_GROUP_RE.test(meta.groupId)) {
      invalid("INVALID_GROUP_ID");
    }
    const sanitizedMeta = {
      tournamentId,
      tournamentName: normalizeName(meta.tournamentName, "INVALID_TOURNAMENT_NAME"),
      teamId,
      teamName: normalizeName(meta.teamName, "INVALID_TEAM_NAME"),
      applicantUid,
      applicantName: normalizeName(meta.applicantName, "INVALID_APPLICANT_NAME"),
      groupId: meta.groupId,
    };
    if (applicantUid !== callerUid) denied("APPLICANT_MUST_BE_CALLER");
    const tournament = await getDeliverInboxTournament(tournamentId);
    if (!tournament) denied("TOURNAMENT_NOT_FOUND");
    const recipientDoc = await db.collection("users").doc(targetUid).get();
    const recipientRole = recipientDoc.exists ? recipientDoc.data().role : "user";
    const canManage = await canManageTournamentDataInTransaction(
      directReader, tournament.data, targetUid, recipientRole
    );
    if (!canManage) denied("RECIPIENT_CANNOT_MANAGE_TOURNAMENT");
    return result(sanitizedMeta);
  }

  if (actionType === "tournament_friendly_application") {
    if (!["opened", "pending", "approved", "rejected"].includes(actionStatus)) {
      invalid("INVALID_ACTION_STATUS");
    }
    if (hasOwn(meta, "groupId")) invalid("GROUP_ID_NOT_ALLOWED");
    const tournamentId = requireSafeId(meta.tournamentId, "INVALID_TOURNAMENT_ID");
    const hostTeamId = meta.hostTeamId === ""
      ? ""
      : requireSafeId(meta.hostTeamId, "INVALID_HOST_TEAM_ID");
    const teamId = meta.teamId === ""
      ? ""
      : requireSafeId(meta.teamId, "INVALID_TEAM_ID");
    if (meta.applicationId !== "" && (!teamId || meta.applicationId !== `ta_${teamId}`)) {
      invalid("INVALID_APPLICATION_ID");
    }
    if (meta.messageGroupId !== "" && meta.messageGroupId !== `tfa_${tournamentId}_${teamId}`) {
      invalid("INVALID_MESSAGE_GROUP_ID");
    }
    if (meta.linkType !== undefined && meta.linkType !== "" && meta.linkType !== "tournament") {
      invalid("INVALID_LINK_TYPE");
    }
    if (hasOwn(meta, "actionType") && meta.actionType !== actionType) {
      invalid("META_ACTION_TYPE_MISMATCH");
    }
    if (hasOwn(meta, "actionStatus") && meta.actionStatus !== actionStatus) {
      invalid("META_ACTION_STATUS_MISMATCH");
    }
    const sanitizedMeta = {
      tournamentId,
      tournamentName: normalizeName(meta.tournamentName, "INVALID_TOURNAMENT_NAME"),
      hostTeamId,
      hostTeamName: normalizeName(meta.hostTeamName, "INVALID_HOST_TEAM_NAME"),
      teamId,
      teamName: normalizeName(meta.teamName, "INVALID_TEAM_NAME"),
      applicationId: meta.applicationId,
      messageGroupId: meta.messageGroupId,
      ...(hasOwn(meta, "actionType") ? { actionType: meta.actionType } : {}),
      ...(hasOwn(meta, "actionStatus") ? { actionStatus: meta.actionStatus } : {}),
      ...(meta.linkType !== undefined ? { linkType: meta.linkType } : {}),
    };
    if (actionStatus === "pending" && !teamId) invalid("INVALID_TEAM_ID");
    const tournament = await getDeliverInboxTournament(tournamentId);
    if (!tournament) denied("TOURNAMENT_NOT_FOUND");
    if (actionStatus === "pending") {
      const applicationDoc = await db.collection("tournaments").doc(tournament.docId)
        .collection("applications").doc(`ta_${teamId}`).get();
      if (!applicationDoc.exists
        || String((applicationDoc.data() || {}).requestedByUid || "").trim() !== callerUid) {
        denied("CALLER_NOT_APPLICANT");
      }
    } else {
      const callerDoc = await db.collection("users").doc(callerUid).get();
      const callerRole = callerDoc.exists ? callerDoc.data().role : "user";
      const canManage = await canManageTournamentDataInTransaction(
        directReader, tournament.data, callerUid, callerRole
      );
      if (!canManage) denied("CALLER_CANNOT_MANAGE_TOURNAMENT");
    }
    // 此類訊息在信箱內沒有審核按鈕（A message-actions.js 會轉去賽事詳情），
    // 實際審核走有授權的 Callable；收件人含主辦隊／申請隊成員，
    // 逐一驗證要讀多份成員資料，成本高（指揮官 2026-10-23 裁定）。
    return result(sanitizedMeta);
  }

  const expectedStatus = actionType === "edu_reminder" ? "pending" : "completed";
  if (actionStatus !== expectedStatus) invalid("INVALID_ACTION_STATUS");
  const teamId = requireSafeId(meta.teamId, "INVALID_TEAM_ID");
  const groupId = requireSafeId(meta.groupId, "INVALID_GROUP_ID");
  if (DELIVER_INBOX_REVIEW_GROUP_PREFIX_RE.test(groupId)) invalid("INVALID_GROUP_ID");

  // 教育通知不檢查呼叫者／收件人關係：簽到者可能是課程名單代理人，
  // 不一定是俱樂部幹部。
  if (actionType === "edu_checkin") {
    return result({
      teamId,
      groupId,
      studentId: optionalShortString(meta.studentId, 120, "INVALID_STUDENT_ID"),
      studentName: normalizeName(meta.studentName, "INVALID_STUDENT_NAME"),
      date: optionalShortString(meta.date, 120, "INVALID_DATE"),
    });
  }
  if (actionType === "edu_reminder") {
    // A 無呼叫端、僅相容，下次清理可刪
    return result({
      teamId,
      groupId,
      groupName: normalizeName(meta.groupName, "INVALID_GROUP_NAME"),
    });
  }

  // A 無呼叫端、僅相容，下次清理可刪
  // ASSUMPTION: edu_report.studentId 沿用 edu_checkin 的缺值與 120 字元限制；
  // period 未列為可缺，故必須是長度不超過 20 的字串。
  if (typeof meta.period !== "string" || meta.period.length > 20) {
    invalid("INVALID_PERIOD");
  }
  if (meta.count !== undefined && (!Number.isFinite(meta.count) || meta.count < 0)) {
    invalid("INVALID_COUNT");
  }
  return result({
    teamId,
    groupId,
    studentId: optionalShortString(meta.studentId, 120, "INVALID_STUDENT_ID"),
    period: meta.period,
    ...(meta.count !== undefined ? { count: meta.count } : {}),
  });
}

// club-unify §10：入隊申請改走交易（重驗收件人＋寫集中文件 teams/{文件代號}/joinRequests/{applicantUid}），見 team-join-request-delivery.js。
const teamJoinRequestDelivery = createTeamJoinRequestDelivery({
  db, HttpsError, Timestamp, getTeamDocByTeamIdInTransaction, isTeamStaffForData,
});

// ═══════════════════════════════════════════════════════
//  deliverToInbox — Per-user inbox fan-out 寫入
//  前端呼叫此 CF，由 Admin SDK 寫入收件人的 inbox 子集合
// ═══════════════════════════════════════════════════════
exports.deliverToInbox = onCall(
  { region: "asia-east1", timeoutSeconds: 60 },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Must be logged in");
    }
    const callerUid = request.auth.uid;
    const { message, targetUid, targetTeamId, targetRoles, targetType } = request.data || {};

    if (!message || !message.id || !message.body) {
      throw new HttpsError("invalid-argument", "message with id and body is required");
    }

    // 防護：每呼叫者節流（點對點與廣播皆適用）
    let callerDoc;
    try {
      callerDoc = await db.collection("users").doc(callerUid).get();
    } catch (err) {
      console.error("[deliverToInbox] caller lookup failed", { code: err?.code ?? null });
      throw new HttpsError("internal", "Failed to deliver to inbox");
    }
    const callerData = callerDoc.exists ? (callerDoc.data() || {}) : {};
    await notificationGuards.enforceCallerLimit({ kind: "inbox", callerUid, callerRole: callerData.role, parts: "minute" });

    // T-090f 顧問改裁：站內信缺 source（或格式不合）一律視為 client:unknown 走既有路徑，不略過
    // （取代原「缺 source 一律成功略過」：A message-notify 與 FC-B inbox-delivery 現行請求都不帶 source）。
    const relationSource = notificationGuards.logSafeSource(message.source) || "client:unknown";

    // 強制 fromUid = 呼叫者（防偽造，三方審核修正）
    const safeMessage = { ...message, fromUid: callerUid };

    // 廣播權限檢查：只有 admin/super_admin 可用廣播功能（三方審核修正）
    const isBroadcast = !targetUid && (targetTeamId || (Array.isArray(targetRoles) && targetRoles.length > 0) || targetType === "all");
    if (isBroadcast) {
      const callerRole = callerDoc.exists ? callerDoc.data().role : "user";
      if (!["admin", "super_admin"].includes(callerRole)) {
        // 非 admin 允許發送到自己所屬的俱樂部（團隊幹部通知用）
        if (targetTeamId) {
          const myTeams = [callerData.teamId, ...(callerData.teamIds || [])].filter(Boolean);
          if (!myTeams.includes(targetTeamId)) {
            throw new HttpsError("permission-denied", "You can only broadcast to your own team");
          }
        } else if (
          Array.isArray(targetRoles)
          && targetRoles.length > 0
          && targetRoles.every((r) => r === "admin" || r === "super_admin")
          && targetType !== "all"
        ) {
          // 用戶 → 管理員廣播（如：角色申請通知）
          // 僅限目標純粹是 admin / super_admin、避免用戶濫用廣播到其他角色
          console.log("[deliverToInbox] user-to-admin broadcast permitted:", {
            callerRole,
            targetRoles,
          });
        } else {
          throw new HttpsError("permission-denied", "Only admins can broadcast to roles or all users");
        }
      }
    }

    // 無 targetUid 一律以廣播規則處理（含原本 delivered 0 的空投遞），typed 訊息不得走此路
    let sanitized;
    try {
      sanitized = await sanitizeDeliverToInboxMessage(request, message, { targetUid, isBroadcast: !targetUid });
    } catch (err) {
      if (err instanceof HttpsError) throw err;
      console.error("[deliverToInbox] authorization lookup failed", { code: err?.code ?? null, broadcast: !targetUid });
      throw new HttpsError("internal", "Failed to deliver to inbox");
    }

    // 防護：未分類訊息的顯示欄位由伺服器決定——點對點，以及非 admin／super_admin 呼叫者的廣播
    // （有 actionType 者維持逐類檢查，admin／super_admin 的廣播不動）
    const isAdminCaller = ["admin", "super_admin"].includes(callerData.role);
    const serverDisplay = (!sanitized.actionType && (targetUid || !isAdminCaller))
      ? notificationGuards.resolveInboxDisplayFields(safeMessage, { callerData, nowMs: notificationGuards.now() })
      : null;

    // 防護：未分類訊息一律做關係檢查（缺 source 以 client:unknown 判）；每日額度排在檢查之後。
    if (!sanitized.actionType) {
      const relation = await notificationRelation.check({
        kind: "inbox",
        callerUid,
        callerRole: callerData.role,
        source: relationSource,
        data: request.data,
        recipientUid: targetUid,
        extra: { targetType, targetTeamId, targetRoles },
      });
      if (relation.outcome === "skip") return { success: true, delivered: 0, skipped: true };
      if (relation.outcome === "deny") throw new HttpsError("permission-denied", "NOT_ALLOWED");
    }
    await notificationGuards.enforceCallerLimit({ kind: "inbox", callerUid, callerRole: callerData.role, parts: "day" });

    try {
      const recipientUids = new Set();

      // 1. 點對點
      if (targetUid) {
        recipientUids.add(targetUid);
      }

      // 2. 俱樂部廣播
      if (targetTeamId && !targetUid) {
        const usersSnap = await db.collection("users")
          .where("teamId", "==", targetTeamId).get();
        usersSnap.forEach(doc => recipientUids.add(doc.id));
        // 也查 teamIds array-contains
        const usersSnap2 = await db.collection("users")
          .where("teamIds", "array-contains", targetTeamId).get();
        usersSnap2.forEach(doc => recipientUids.add(doc.id));
      }

      // 3. 角色廣播
      if (Array.isArray(targetRoles) && targetRoles.length > 0 && !targetUid && !targetTeamId) {
        for (const role of targetRoles) {
          const snap = await db.collection("users").where("role", "==", role).get();
          snap.forEach(doc => recipientUids.add(doc.id));
        }
      }

      // 4. 全體廣播
      if (targetType === "all" && !targetUid && !targetTeamId && (!targetRoles || targetRoles.length === 0)) {
        const allSnap = await db.collection("users").get();
        allSnap.forEach(doc => recipientUids.add(doc.id));
      }

      // 如果展開後仍無收件人（targetUid 為空的點對點），直接 return
      if (recipientUids.size === 0) {
        return { success: true, delivered: 0 };
      }

      // 副本內容與收件人無關，入隊申請的交易路徑與批次寫入共用同一份。
      const { isIosPushBlocked } = require("./inbox-push");
      const inboxMessage = {
        ...(isIosPushBlocked({ source: relationSource, data: request.data, isBroadcast })
          ? { iosPush: false } : {}),
        id: safeMessage.id,
        title: String(safeMessage.title || "").slice(0, 200),
        body: String(safeMessage.body || "").slice(0, 2000),
        preview: String(safeMessage.preview || "").slice(0, 43),
        type: serverDisplay ? serverDisplay.type : (safeMessage.type || "system"),
        typeName: serverDisplay ? serverDisplay.typeName : (safeMessage.typeName || "系統"),
        time: serverDisplay ? serverDisplay.time : (safeMessage.time || ""),
        senderName: serverDisplay ? serverDisplay.senderName : (safeMessage.senderName || ""),
        fromUid: safeMessage.fromUid,
        read: false,
        readAt: null,
        actionType: sanitized.actionType,
        actionStatus: sanitized.actionStatus,
        reviewerName: sanitized.reviewerName,
        meta: sanitized.meta,
        ref: `messages/${safeMessage.id}`,
        createdAt: FieldValue.serverTimestamp(),
      };

      // club-unify §10：入隊申請一定是點對點（typed 廣播已在 sanitize 拒絕），改走交易；其他 actionType 照舊批次寫入。
      if (sanitized.actionType === "team_join_request") {
        const { delivered } = await teamJoinRequestDelivery.deliver({
          targetUid,
          applicantUid: sanitized.meta.applicantUid,
          teamId: sanitized.meta.teamId,
          groupId: sanitized.meta.groupId,
          inboxRef: db.collection("users").doc(targetUid).collection("inbox").doc(safeMessage.id),
          inboxMessage,
          // 退修 r2：申請人（＝呼叫者，sanitize 已驗）交易外讀到的所屬俱樂部，判斷方式比照 reviewTeamJoin。
          applicantTeamIds: normalizeMembership(callerData).ids,
        });
        return { success: true, delivered };
      }

      // 批次寫入，每 450 筆一個 batch
      const uids = [...recipientUids];
      let delivered = 0;
      for (let i = 0; i < uids.length; i += 450) {
        const chunk = uids.slice(i, i + 450);
        const batch = db.batch();
        for (const uid of chunk) {
          const ref = db.collection("users").doc(uid).collection("inbox").doc(safeMessage.id);
          if (targetUid) {
            batch.create(ref, inboxMessage);
          } else {
            batch.set(ref, inboxMessage);
          }
        }
        await batch.commit();
        delivered += chunk.length;
      }

      return { success: true, delivered };
    } catch (err) {
      if (err instanceof HttpsError) throw err;
      if (targetUid && (
        err.code === 6
        || err.code === "already-exists"
        || /ALREADY_EXISTS/.test(String(err.message))
      )) {
        console.warn("[deliverToInbox] message id already exists");
        throw new HttpsError("already-exists", "MESSAGE_ID_ALREADY_EXISTS");
      }
      console.error("[deliverToInbox] delivery failed", { code: err?.code ?? null, broadcast: !targetUid });
      throw new HttpsError("internal", "Failed to deliver to inbox");
    }
  }
);

// T-020: 逐筆驗證呼叫者對該群組每則 inbox 審核訊息有審核權限（fail-closed）
async function assertCallerCanReviewGroupActionDocs(request, docs, groupId) {
  const callerUid = String(request?.auth?.uid || "").trim();
  const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,120}$/;
  const KNOWN_ACTION_TYPES = ["team_join_request", "tournament_register_request", "tournament_friendly_application"];
  const deny = (reason, actionType) => {
    // log 只留白名單內容：groupId／actionType 是外部資料，不合格式就不原樣寫出（Codex 第二審 Finding 1）
    console.warn("[syncGroupActionStatus] permission denied", {
      groupId: SAFE_ID_RE.test(String(groupId || "")) ? groupId : "(non-standard)",
      reason,
      actionType: KNOWN_ACTION_TYPES.includes(actionType) ? actionType : "(other)",
    });
    throw new HttpsError("permission-denied", "NO_PERMISSION_TO_REVIEW_GROUP_ACTION");
  };
  if (!callerUid) {
    deny("UNAUTHENTICATED", "");
  }

  // Lazy 取得 caller access（整批共用一次）
  let access = null;
  const getAccess = async () => {
    if (!access) access = await getCallerAccessContext(request);
    return access;
  };

  // teamId → getTeamDocByTeamId 的 Promise 快取
  const teamDocCache = new Map();
  const getTeamDocCached = (teamId) => {
    if (!teamDocCache.has(teamId)) {
      teamDocCache.set(teamId, getTeamDocByTeamId(teamId));
    }
    return teamDocCache.get(teamId);
  };

  // tournamentId → 賽事資料的 Promise 快取（doc 直查為主、where(id) 為輔）
  const tournamentDataCache = new Map();
  const getTournamentDataCached = (tournamentId) => {
    if (!tournamentDataCache.has(tournamentId)) {
      tournamentDataCache.set(tournamentId, (async () => {
        const directSnap = await db.collection("tournaments").doc(tournamentId).get();
        if (directSnap.exists) return directSnap.data() || {};
        const querySnap = await db.collection("tournaments")
          .where("id", "==", tournamentId)
          .limit(1)
          .get();
        if (!querySnap.empty) {
          const doc = querySnap.docs[0];
          return doc.data() || {};
        }
        return null;
      })());
    }
    return tournamentDataCache.get(tournamentId);
  };

  for (const doc of docs) {
    const data = doc.data() || {};
    const actionType = String(data.actionType || "").trim();
    const meta = data.meta;
    if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
      deny("META_MISSING", actionType);
    }

    if (actionType === "team_join_request") {
      const teamId = String(meta.teamId || "").trim();
      if (!SAFE_ID_RE.test(teamId)) {
        deny("TEAM_ID_MISSING", actionType);
      }
      const teamDoc = await getTeamDocCached(teamId);
      if (!teamDoc) {
        deny("TEAM_NOT_FOUND", actionType);
      }
      // club-unify §10.4（站長 12-07「本隊幹部＋管理員」）：與 reviewTeamJoin 同一判斷。
      // 取代「自建俱樂部擁有者免權限碼；其餘要 team.review_join／team.manage.entry 且是幹部或管理員」：
      // 本隊幹部一律可審、不讀權限；非幹部只認 admin／super_admin 或 team.manage_all。
      if (isTeamStaffForData(teamDoc.data, callerUid)) continue;
      const accessCtx = await getAccess();
      if (!isRoleAdminOrAbove(accessCtx.role) && !accessCtx.hasPermission("team.manage_all")) {
        deny("NOT_TEAM_STAFF", actionType);
      }
    } else if (actionType === "tournament_register_request" || actionType === "tournament_friendly_application") {
      const tournamentId = String(meta.tournamentId || "").trim();
      if (!SAFE_ID_RE.test(tournamentId)) {
        deny("TOURNAMENT_ID_MISSING", actionType);
      }
      const tournament = await getTournamentDataCached(tournamentId);
      if (!tournament) {
        deny("TOURNAMENT_NOT_FOUND", actionType);
      }
      const accessCtx = await getAccess();
      const directReader = { get: (refOrQuery) => refOrQuery.get() };
      const canManage = await canManageTournamentDataInTransaction(
        directReader, tournament, callerUid, accessCtx.role
      );
      if (!canManage) {
        deny("TOURNAMENT_MANAGE_PERMISSION_REQUIRED", actionType);
      }
    } else {
      deny("UNSUPPORTED_ACTION_TYPE", actionType);
    }
  }
}

// ═══════════════════════════════════════════════════════
//  syncGroupActionStatus — 跨 inbox 審核狀態同步
//  當幹部核准/拒絕團隊加入或賽事申請後，同步更新同群組其他幹部 inbox
//  [T-020] 已補呼叫者授權檢查：逐筆驗證呼叫者對每則訊息有審核權限
// ═══════════════════════════════════════════════════════
exports.syncGroupActionStatus = onCall(
  { region: "asia-east1", timeoutSeconds: 30 },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Must be logged in");
    }
    const { groupId, newStatus, reviewerName } = request.data || {};

    // 白名單驗證 newStatus（三方審核修正）
    const VALID_STATUSES = ["approved", "rejected", "ignored"];
    if (typeof groupId !== "string" || !groupId || !newStatus) {
      throw new HttpsError("invalid-argument", "groupId and newStatus are required");
    }
    if (!VALID_STATUSES.includes(newStatus)) {
      throw new HttpsError("invalid-argument", `newStatus must be one of: ${VALID_STATUSES.join(", ")}`);
    }

    try {
      // 用 collection group query 查詢所有 inbox 中 meta.groupId 匹配的文件
      const snapshot = await db.collectionGroup("inbox")
        .where("meta.groupId", "==", groupId)
        .where("actionStatus", "==", "pending")
        .get();

      if (snapshot.empty) {
        return { success: true, updated: 0 };
      }

      // T-020: 授權檢查（建立 batch 之前）
      await assertCallerCanReviewGroupActionDocs(request, snapshot.docs, groupId);

      const batch = db.batch();
      let count = 0;
      snapshot.forEach(doc => {
        batch.update(doc.ref, {
          actionStatus: newStatus,
          reviewerName: reviewerName || "",
        });
        count++;
      });
      await batch.commit();

      // 退修 r2：官方俱樂部舊前端走「直寫＋本函式」，副本結案後集中文件仍 pending。副本更新成功後 best-effort 對帳；
      // 現行是 batch（授權讀取在交易外），不改成交易，失敗只記 log、不改回應。只認 fromUid＝meta.applicantUid 的副本。
      if (newStatus === "approved" || newStatus === "rejected") {
        const targets = new Map();
        snapshot.docs.forEach(doc => {
          const data = doc.data() || {};
          const teamId = String(data.meta?.teamId || "").trim();
          const applicantUid = data.meta?.applicantUid;
          if (data.actionType !== "team_join_request" || !DELIVER_INBOX_SAFE_ID_RE.test(teamId)
            || typeof applicantUid !== "string" || !DELIVER_INBOX_SAFE_ID_RE.test(applicantUid)
            || data.fromUid !== applicantUid) return;
          targets.set(`${teamId}/${applicantUid}`, { teamId, applicantUid });
        });
        for (const { teamId, applicantUid } of targets.values()) {
          try {
            await teamJoinRequestDelivery.reconcileAfterGroupSync({ teamId, applicantUid, groupId, newStatus, reviewerName });
          } catch (reconcileErr) {
            console.error("[syncGroupActionStatus] joinRequest reconcile failed", { code: reconcileErr?.code || null });
          }
        }
      }

      return { success: true, updated: count };
    } catch (err) {
      if (err instanceof HttpsError) throw err;
      console.error("[syncGroupActionStatus]", err);
      throw new HttpsError("internal", "Failed to sync group action status");
    }
  }
);

// ═══════════════════════════════════════════════════════════════
//  翻譯配額警告通知 — 站內信 + LINE 推播給 admin / super_admin
// ═══════════════════════════════════════════════════════════════
async function _notifyTranslateQuotaWarning(currentChars) {
  const limit = TRANSLATE_QUOTA.MONTHLY_CHAR_LIMIT;
  const usedWan = (currentChars / 10000).toFixed(1);
  const limitWan = (limit / 10000).toFixed(0);
  const estCost = (currentChars / 1_000_000 * 20).toFixed(1);
  const pct = Math.round(currentChars / limit * 100);

  const title = "\u26A0 \u7FFB\u8B6F\u7528\u91CF\u8B66\u544A";
  const body = `\u672C\u6708\u7FFB\u8B6F\u5DF2\u4F7F\u7528 ${usedWan} \u842C\u5B57\u5143\uFF08\u4E0A\u9650 ${limitWan} \u842C\uFF0C${pct}%\uFF09\n\u9810\u4F30\u8CBB\u7528\uFF1A$${estCost} USD\n\u8ACB\u81F3\u5F8C\u53F0\u5100\u8868\u677F\u67E5\u770B\u660E\u7D30`;

  const adminSnap = await db.collection("users")
    .where("role", "in", ["admin", "super_admin"]).get();
  if (adminSnap.empty) return;

  // 使用 UTC+8（台灣時間）
  const now = new Date();
  const twOffset = 8 * 60 * 60 * 1000;
  const tw = new Date(now.getTime() + twOffset);
  const timeStr = `${tw.getUTCFullYear()}/${String(tw.getUTCMonth() + 1).padStart(2, "0")}/${String(tw.getUTCDate()).padStart(2, "0")} ${String(tw.getUTCHours()).padStart(2, "0")}:${String(tw.getUTCMinutes()).padStart(2, "0")}`;
  const batch = db.batch();

  for (const userDoc of adminSnap.docs) {
    const uid = userDoc.id;
    const msgId = `sys_tq_${Date.now()}_${uid.slice(-4)}`;

    // 站內信（欄位對齊 _writeToUserInbox schema）
    batch.set(db.collection("users").doc(uid).collection("inbox").doc(msgId), {
      id: msgId,
      title,
      body,
      preview: body.slice(0, 43),
      type: "system",
      typeName: "\u7CFB\u7D71",
      time: timeStr,
      senderName: "\u7CFB\u7D71",
      fromUid: "system",
      read: false,
      readAt: null,
      createdAt: FieldValue.serverTimestamp(),
      actionType: null,
      actionStatus: null,
      reviewerName: null,
      ref: `messages/${msgId}`,
      meta: { source: "translate_quota_warning", pct },
    });

    // LINE 推播（source: "target:admin" 繞過所有通知開關）
    batch.set(db.collection("linePushQueue").doc(), {
      uid,
      targetDocId: uid,
      title,
      body,
      category: "system",
      status: "pending",
      createdAt: FieldValue.serverTimestamp(),
      source: "target:admin",
      requestedByUid: "system",
      requestedByRole: "system",
    });
  }

  await batch.commit();
  console.log(`[translateTexts] quota warning sent to ${adminSnap.size} admin(s), ${pct}%`);
}

// ═══════════════════════════════════════════════════════════════
//  translateTexts — 批次翻譯文字（供前端原地翻譯使用）
//  安全：限制單次最多 128 段、每段最多 500 字元
//  配額：月上限 TRANSLATE_QUOTA.MONTHLY_CHAR_LIMIT，80% 時通知管理員
// ═══════════════════════════════════════════════════════════════
let _translateClient;
function getTranslateClient() {
  if (!_translateClient) {
    const { Translate } = require("@google-cloud/translate").v2;
    _translateClient = new Translate({ projectId: "fc-football-6c8dc" });
  }
  return _translateClient;
}

exports.translateTexts = onCall(
  { region: "asia-east1", maxInstances: 5 },
  async (req) => {
    // ── 認證檢查 ──
    if (!req.auth) {
      throw new HttpsError("unauthenticated", "Login required");
    }

    const { texts, targetLang } = req.data || {};
    const SUPPORTED_LANGS = ["en", "ja", "ko", "vi", "th"];
    if (!Array.isArray(texts) || !texts.length) {
      throw new HttpsError("invalid-argument", "texts must be a non-empty array");
    }
    if (!SUPPORTED_LANGS.includes(targetLang)) {
      throw new HttpsError("invalid-argument", "Unsupported language: " + targetLang);
    }
    const MAX_ITEMS = 128;
    const MAX_CHARS = 500;
    const trimmed = texts.slice(0, MAX_ITEMS).map(t =>
      typeof t === "string" ? t.slice(0, MAX_CHARS) : ""
    );

    // 計算總字元數（用於用量追蹤）
    const totalChars = trimmed.reduce((sum, t) => sum + t.length, 0);

    // ── 月度配額檢查 ──
    const now = new Date();
    const monthKey = `translate_${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}`;
    let prevTotalChars = 0;
    let warningNotifiedDate = null;
    try {
      const usageSnap = await db.doc(`translateUsage/${monthKey}`).get();
      if (usageSnap.exists) {
        const usageData = usageSnap.data() || {};
        prevTotalChars = usageData.totalChars || 0;
        warningNotifiedDate = usageData.warningNotifiedDate || null;
      }
    } catch (e) {
      // 用量讀取失敗不阻塞翻譯，僅記錄警告
      console.warn("[translateTexts] usage read failed, skipping quota check:", e);
    }

    if (prevTotalChars >= TRANSLATE_QUOTA.MONTHLY_CHAR_LIMIT) {
      throw new HttpsError("resource-exhausted", "TRANSLATE_QUOTA_EXCEEDED");
    }

    try {
      const client = getTranslateClient();
      const [translations] = await client.translate(trimmed, { from: "zh-TW", to: targetLang });

      // 記錄用量到 Firestore（fire-and-forget，不影響回傳速度）
      db.doc(`translateUsage/${monthKey}`).set({
        totalChars: FieldValue.increment(totalChars),
        totalCalls: FieldValue.increment(1),
        [`byLang.${targetLang}`]: FieldValue.increment(totalChars),
        lastUpdated: FieldValue.serverTimestamp(),
      }, { merge: true }).catch(e => console.warn("[translateTexts] usage log failed:", e));

      // ── 80% 警告通知（跨越閾值時觸發，每天最多一次，台灣時區）──
      const warningLimit = TRANSLATE_QUOTA.MONTHLY_CHAR_LIMIT * TRANSLATE_QUOTA.WARNING_THRESHOLD;
      const newTotal = prevTotalChars + totalChars;
      const twNow = new Date(now.getTime() + 8 * 60 * 60 * 1000);
      const todayStr = `${twNow.getUTCFullYear()}-${String(twNow.getUTCMonth() + 1).padStart(2, "0")}-${String(twNow.getUTCDate()).padStart(2, "0")}`;
      if (newTotal >= warningLimit && warningNotifiedDate !== todayStr) {
        try {
          await _notifyTranslateQuotaWarning(newTotal);
          await db.doc(`translateUsage/${monthKey}`).set(
            { warningNotifiedDate: todayStr }, { merge: true }
          );
        } catch (e) {
          console.warn("[translateTexts] quota warning failed:", e);
        }
      }

      return { translations: Array.isArray(translations) ? translations : [translations] };
    } catch (err) {
      if (err instanceof HttpsError) throw err;
      console.error("[translateTexts]", err);
      throw new HttpsError("internal", "Translation failed");
    }
  }
);

// ════════════════════════════════════════════════════════════════
//  No-Show Count — 放鴿子統計（排程 + 手動觸發）
// ════════════════════════════════════════════════════════════════

/**
 * 計算全站每位用戶的放鴿子次數（noShowCount）並寫回 users 文件。
 * 判定條件：已結束活動 + 正式報名(confirmed) + 非同行者 + 活動日期已過 + 無 checkin 紀錄
 */
const ACTIVITY_RECORD_REPAIR_DEFAULTS = Object.freeze({
  enabled: false,
  frequency: 1,
  lookbackDays: 90,
  futureDays: 180,
  batchSize: 300,
  maxEventsPerRun: 500,
  manualCooldownSeconds: 300,
});
const ACTIVITY_RECORD_REPAIR_MANUAL_CHUNK_LIMIT = 80;
const ACTIVITY_RECORD_REPAIR_LOG_LIMIT = 30;
const NO_SHOW_FEATURE_ENABLED = true;
const UID_HEALTH_CHECK_LOG_LIMIT = 30;
const UID_HEALTH_SAMPLE_LIMIT = 8;
// 存進 adminReports/uidHealth 的報告整份最多保留的樣本筆數（當次回應不受此限）
// §3.1930：存檔不留樣本 uid，只留計數；當次回應仍帶樣本（取代原上限 20）
const UID_HEALTH_STORED_SAMPLE_LIMIT = 0;
const UID_HEALTH_ISSUE_LIMIT = 40;
const COMPANION_ATTENDANCE_REPAIR_SAMPLE_LIMIT = 12;
const LINE_UID_RE = /^U[a-f0-9]{32}$/i;

function clampInteger(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function readActivityRecordRepairConfig(data = {}) {
  return {
    enabled: data.activityRepairEnabled === true,
    frequency: clampInteger(data.activityRepairFrequency, ACTIVITY_RECORD_REPAIR_DEFAULTS.frequency, 1, 24),
    lookbackDays: clampInteger(data.activityRepairLookbackDays, ACTIVITY_RECORD_REPAIR_DEFAULTS.lookbackDays, 1, 365),
    futureDays: clampInteger(data.activityRepairFutureDays, ACTIVITY_RECORD_REPAIR_DEFAULTS.futureDays, 0, 365),
    batchSize: clampInteger(data.activityRepairBatchSize, ACTIVITY_RECORD_REPAIR_DEFAULTS.batchSize, 50, 450),
    maxEventsPerRun: clampInteger(data.activityRepairMaxEventsPerRun, ACTIVITY_RECORD_REPAIR_DEFAULTS.maxEventsPerRun, 50, 1000),
    manualCooldownSeconds: clampInteger(data.activityRepairManualCooldownSeconds, ACTIVITY_RECORD_REPAIR_DEFAULTS.manualCooldownSeconds, 60, 3600),
  };
}

function assertDataSyncSettingsPassword(request) {
  // Secret 未設定時一律拒絕（fail closed），不得退回任何預設值。
  const expected = String(DATA_SYNC_SETTINGS_PASSWORD.value() || "");
  if (!expected) {
    console.error("[assertDataSyncSettingsPassword] DATA_SYNC_SETTINGS_PASSWORD secret is not configured", {
      uid: request?.auth?.uid ? "present" : "absent",
    });
    throw new HttpsError("failed-precondition", "data sync password not configured");
  }
  // 呼叫端沒帶密碼時不得套用預設值。
  const password = String(request?.data?.password || "");
  if (!password || password !== expected) {
    throw new HttpsError("permission-denied", "data sync password invalid");
  }
}

function readRealtimeConfigPayload(data = {}) {
  return {
    attendanceLimit: clampInteger(data.attendanceLimit, 1500, 100, 10000),
    registrationLimit: clampInteger(data.registrationLimit, 3000, 100, 10000),
    eventLimit: clampInteger(data.eventLimit, 100, 100, 10000),
    noShowFrequency: clampInteger(data.noShowFrequency, 24, 1, 24),
    activityRepairEnabled: data.activityRepairEnabled === true,
    activityRepairFrequency: clampInteger(data.activityRepairFrequency, ACTIVITY_RECORD_REPAIR_DEFAULTS.frequency, 1, 24),
    activityRepairLookbackDays: clampInteger(data.activityRepairLookbackDays, ACTIVITY_RECORD_REPAIR_DEFAULTS.lookbackDays, 1, 365),
    activityRepairFutureDays: clampInteger(data.activityRepairFutureDays, ACTIVITY_RECORD_REPAIR_DEFAULTS.futureDays, 0, 365),
    activityRepairMaxEventsPerRun: clampInteger(data.activityRepairMaxEventsPerRun, ACTIVITY_RECORD_REPAIR_DEFAULTS.maxEventsPerRun, 50, 1000),
    activityRepairBatchSize: clampInteger(data.activityRepairBatchSize, ACTIVITY_RECORD_REPAIR_DEFAULTS.batchSize, 50, 450),
    activityRepairManualCooldownSeconds: clampInteger(data.activityRepairManualCooldownSeconds, ACTIVITY_RECORD_REPAIR_DEFAULTS.manualCooldownSeconds, 60, 3600),
  };
}

function shouldRunActivityRepairByFrequency(frequency, now = new Date()) {
  const freq = clampInteger(frequency, 1, 1, 24);
  const interval = Math.max(1, Math.round(24 / freq));
  const taipeiHour = new Date(now).toLocaleString("en-US", {
    timeZone: "Asia/Taipei",
    hour: "numeric",
    hour12: false,
  });
  const hour = Number(taipeiHour);
  return Number.isFinite(hour) && hour % interval === 0;
}

function valueToMillis(value) {
  if (!value) return 0;
  if (typeof value === "number") return value;
  if (typeof value.toMillis === "function") {
    try { return value.toMillis(); } catch (_) {}
  }
  if (typeof value.toDate === "function") {
    try { return value.toDate().getTime(); } catch (_) {}
  }
  if (typeof value === "object" && typeof (value.seconds || value._seconds) === "number") {
    const seconds = value.seconds || value._seconds;
    const nanos = value.nanoseconds || value._nanoseconds || 0;
    return seconds * 1000 + Math.floor(nanos / 1000000);
  }
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseEventDateMillis(raw) {
  const s = String(raw || "").split(" ")[0].trim().replace(/\//g, "-");
  const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (!m) return 0;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const ms = d.getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function formatActivityRecordDate(raw) {
  const s = String(raw || "").split(" ")[0].trim();
  const parts = s.includes("/") ? s.split("/") : s.split("-");
  if (parts.length >= 3) {
    return `${String(parts[1]).padStart(2, "0")}/${String(parts[2]).padStart(2, "0")}`;
  }
  return "";
}

function isCompanionRegistration(reg = {}) {
  return reg.participantType === "companion" || !!reg.companionId;
}

function registrationStatusToActivityStatus(reg = {}) {
  const status = String(reg.status || "confirmed").toLowerCase();
  if (status === "waitlisted") return "waitlisted";
  if (status === "cancelled") return "cancelled";
  if (status === "removed") return "removed";
  return "registered";
}

function isActiveRegistrationStatus(reg = {}) {
  const status = String(reg.status || "confirmed").toLowerCase();
  return status !== "cancelled" && status !== "removed";
}

function registrationSortMillis(reg = {}) {
  return Math.max(
    valueToMillis(reg.updatedAt),
    valueToMillis(reg.promotedAt),
    valueToMillis(reg.removedAt),
    valueToMillis(reg.cancelledAt),
    valueToMillis(reg.registeredAt),
    0
  );
}

function chooseAuthoritativeRegistration(regs = []) {
  const list = regs
    .filter((reg) => reg && !isCompanionRegistration(reg) && String(reg.userId || "").trim())
    .sort((a, b) => registrationSortMillis(b) - registrationSortMillis(a));
  const active = list.find((reg) => isActiveRegistrationStatus(reg));
  return active || list[0] || null;
}

function chooseActivityRecordForRepair(records = [], expectedStatus = "") {
  if (!records.length) return null;
  return records.find((record) => record.status === expectedStatus)
    || records.find((record) => record.status !== "cancelled" && record.status !== "removed")
    || records[0];
}

function buildExpectedActivityRecord(eventData = {}, eventId = "", reg = {}) {
  return {
    eventId,
    name: eventData.title || eventData.name || "",
    date: formatActivityRecordDate(eventData.date),
    status: registrationStatusToActivityStatus(reg),
    uid: String(reg.userId || "").trim(),
    eventType: eventData.type || "",
  };
}

function diffActivityRecord(existing = {}, expected = {}) {
  const patch = {};
  ["eventId", "name", "date", "status", "uid", "eventType"].forEach((key) => {
    if (String(existing[key] || "") !== String(expected[key] || "")) {
      patch[key] = expected[key] || "";
    }
  });
  return patch;
}

// 此文件全員可讀，訊息不得含身分資訊。
async function appendActivityRepairLog(entry = {}, extraFields = {}) {
  const ref = db.collection("siteConfig").doc("realtimeConfig");
  const now = Timestamp.now();
  const safeEntry = {
    id: `arl_${now.toMillis()}_${Math.random().toString(36).slice(2, 8)}`,
    at: now,
    source: String(entry.source || "system").slice(0, 40),
    status: String(entry.status || "success").slice(0, 30),
    message: String(entry.message || "").slice(0, 220),
    scannedEvents: Number(entry.scannedEvents || 0) || 0,
    scannedRegistrations: Number(entry.scannedRegistrations || 0) || 0,
    created: Number(entry.created || 0) || 0,
    updated: Number(entry.updated || 0) || 0,
    skipped: Number(entry.skipped || 0) || 0,
    error: entry.error ? String(entry.error).slice(0, 300) : "",
  };

  await db.runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);
    const data = snap.exists ? (snap.data() || {}) : {};
    const prev = Array.isArray(data.activityRepairLogs) ? data.activityRepairLogs : [];
    const logs = [safeEntry, ...prev].slice(0, ACTIVITY_RECORD_REPAIR_LOG_LIMIT);
    transaction.set(ref, {
      activityRepairLogs: logs,
      activityRepairLastLogAt: now,
      ...extraFields,
    }, { merge: true });
  });
}

function normalizeAuditString(value, maxLength = 180) {
  return String(value || "").trim().slice(0, maxLength);
}

function isLineUid(value) {
  return LINE_UID_RE.test(String(value || "").trim());
}

function isCompanionPseudoUid(value) {
  return String(value || "").trim().startsWith("comp_");
}

// 刪除帳號去識別後的匿名值（anon_…）是預期格式，UID 健檢辨識後略過、不列異常（顧問 §3.1808 第 3 題）。
function isAccountDeletionAnonUid(value) {
  return String(value || "").trim().startsWith(ACCOUNT_DELETION_ANON_PREFIX);
}

function isActiveAuditStatus(status) {
  const safeStatus = String(status || "").trim().toLowerCase();
  return safeStatus !== "cancelled" && safeStatus !== "removed";
}

function getAuditDocPath(doc) {
  return doc?.ref?.path || doc?.id || "";
}

function getAuditDocScope(doc) {
  return doc?.ref?.parent?.parent ? "sub" : "root";
}

function getAuditEventId(doc, data = {}) {
  return normalizeAuditString(data.eventId || data.id || doc?.ref?.parent?.parent?.id || "", 80);
}

function createUidHealthSection(key, title) {
  return {
    key,
    title,
    status: "ok",
    checked: 0,
    metrics: {},
    issues: [],
  };
}

function addUidHealthIssue(section, severity, type, message, sample = null) {
  if (!section || section.issues.length >= UID_HEALTH_ISSUE_LIMIT) return;
  let issue = section.issues.find((item) => item.type === type && item.severity === severity);
  if (!issue) {
    issue = {
      severity,
      type,
      message,
      count: 0,
      samples: [],
    };
    section.issues.push(issue);
  }
  issue.count += 1;
  if (sample && issue.samples.length < UID_HEALTH_SAMPLE_LIMIT) {
    issue.samples.push(sample);
  }
  if (severity === "error") section.status = "error";
  if (severity === "warning" && section.status === "ok") section.status = "warning";
}

function addUidHealthBulkIssue(section, severity, type, message, count, samples = []) {
  const safeCount = Number(count || 0) || 0;
  if (!safeCount || !section || section.issues.length >= UID_HEALTH_ISSUE_LIMIT) return;
  const issue = {
    severity,
    type,
    message,
    count: safeCount,
    samples: samples.slice(0, UID_HEALTH_SAMPLE_LIMIT),
  };
  section.issues.push(issue);
  if (severity === "error") section.status = "error";
  if (severity === "warning" && section.status === "ok") section.status = "warning";
}

function compactUidHealthSample(doc, data = {}, extra = {}) {
  return {
    path: normalizeAuditString(getAuditDocPath(doc), 180),
    eventId: normalizeAuditString(extra.eventId || data.eventId || data.id || "", 90),
    field: normalizeAuditString(extra.field || "", 80),
    value: normalizeAuditString(extra.value, 120),
    name: normalizeAuditString(extra.name || data.userName || data.displayName || data.name || data.title || "", 80),
    status: normalizeAuditString(extra.status || data.status || "", 40),
    participantType: normalizeAuditString(extra.participantType || data.participantType || "", 40),
  };
}

function collectUidValuesFromData(data = {}, specs = []) {
  const values = [];
  specs.forEach((spec) => {
    const field = typeof spec === "string" ? spec : spec.field;
    const kind = typeof spec === "string" ? "scalar" : spec.kind;
    const value = data?.[field];
    if (kind === "array") {
      if (Array.isArray(value)) {
        value.forEach((item, index) => values.push({ field: `${field}[${index}]`, value: item }));
      }
      return;
    }
    if (kind === "objectArray") {
      const childField = spec.childField || "uid";
      if (Array.isArray(value)) {
        value.forEach((item, index) => values.push({
          field: `${field}[${index}].${childField}`,
          value: item?.[childField],
        }));
      }
      return;
    }
    values.push({ field, value });
  });
  return values;
}

async function getMergedCollectionDocs(collectionName) {
  const [rootSnap, groupSnap] = await Promise.all([
    db.collection(collectionName).get(),
    db.collectionGroup(collectionName).get(),
  ]);
  const docsByPath = new Map();
  rootSnap.docs.forEach((doc) => docsByPath.set(getAuditDocPath(doc), doc));
  groupSnap.docs.forEach((doc) => docsByPath.set(getAuditDocPath(doc), doc));
  return {
    docs: Array.from(docsByPath.values()),
    billedReads: rootSnap.size + groupSnap.size,
  };
}

function scanUidFieldSection(section, docs, specs, options = {}) {
  const allowMissing = options.allowMissing === true;
  docs.forEach((doc) => {
    const data = doc.data() || {};
    section.checked += 1;
    collectUidValuesFromData(data, specs).forEach(({ field, value }) => {
      const safeValue = normalizeAuditString(value, 120);
      if (!safeValue) {
        if (!allowMissing) {
          addUidHealthIssue(section, "warning", "missing_uid_field", `${field} 缺少 UID`, compactUidHealthSample(doc, data, { field }));
        }
        return;
      }
      if (!isLineUid(safeValue) && !isAccountDeletionAnonUid(safeValue)) {
        addUidHealthIssue(section, "error", "invalid_uid_field", `${field} 不是 LINE UID`, compactUidHealthSample(doc, data, {
          field,
          value: safeValue,
        }));
      }
    });
  });
}

function buildUsersUidHealthSection(usersDocs) {
  const section = createUidHealthSection("users", "使用者 UID 一致性");
  const uidMap = new Map();
  const lineUidMap = new Map();
  const nameMap = new Map();
  usersDocs.forEach((doc) => {
    const data = doc.data() || {};
    section.checked += 1;
    const docId = normalizeAuditString(doc.id, 120);
    const uid = normalizeAuditString(data.uid, 120);
    const lineUserId = normalizeAuditString(data.lineUserId, 120);
    const name = normalizeAuditString(data.displayName || data.name || "", 80);
    if (!isLineUid(docId)) {
      addUidHealthIssue(section, "error", "invalid_user_doc_id", "users 文件 ID 不是 LINE UID", compactUidHealthSample(doc, data, {
        field: "doc.id",
        value: docId,
      }));
    }
    if (!uid) {
      addUidHealthIssue(section, "error", "missing_user_uid", "users.uid 缺少值", compactUidHealthSample(doc, data, { field: "uid" }));
    } else if (!isLineUid(uid)) {
      addUidHealthIssue(section, "error", "invalid_user_uid", "users.uid 不是 LINE UID", compactUidHealthSample(doc, data, {
        field: "uid",
        value: uid,
      }));
    }
    if (!lineUserId) {
      addUidHealthIssue(section, "error", "missing_line_user_id", "users.lineUserId 缺少值", compactUidHealthSample(doc, data, { field: "lineUserId" }));
    } else if (!isLineUid(lineUserId)) {
      addUidHealthIssue(section, "error", "invalid_line_user_id", "users.lineUserId 不是 LINE UID", compactUidHealthSample(doc, data, {
        field: "lineUserId",
        value: lineUserId,
      }));
    }
    if (uid && docId && uid !== docId) {
      addUidHealthIssue(section, "error", "user_doc_uid_mismatch", "users 文件 ID 與 uid 不一致", compactUidHealthSample(doc, data, {
        field: "uid",
        value: uid,
      }));
    }
    if (lineUserId && docId && lineUserId !== docId) {
      addUidHealthIssue(section, "error", "user_doc_line_uid_mismatch", "users 文件 ID 與 lineUserId 不一致", compactUidHealthSample(doc, data, {
        field: "lineUserId",
        value: lineUserId,
      }));
    }
    if (uid) {
      if (!uidMap.has(uid)) uidMap.set(uid, []);
      uidMap.get(uid).push(doc);
    }
    if (lineUserId) {
      if (!lineUidMap.has(lineUserId)) lineUidMap.set(lineUserId, []);
      lineUidMap.get(lineUserId).push(doc);
    }
    if (name) {
      if (!nameMap.has(name)) nameMap.set(name, []);
      nameMap.get(name).push(doc);
    }
  });
  const duplicateUidSamples = [];
  let duplicateUidGroups = 0;
  uidMap.forEach((docs, uid) => {
    if (docs.length > 1) {
      duplicateUidGroups += 1;
      duplicateUidSamples.push({ value: uid, name: `${docs.length} docs`, path: docs.map(getAuditDocPath).slice(0, 3).join(" | ") });
    }
  });
  addUidHealthBulkIssue(section, "error", "duplicate_users_uid", "users.uid 有重複", duplicateUidGroups, duplicateUidSamples);
  const duplicateLineUidSamples = [];
  let duplicateLineUidGroups = 0;
  lineUidMap.forEach((docs, uid) => {
    if (docs.length > 1) {
      duplicateLineUidGroups += 1;
      duplicateLineUidSamples.push({ value: uid, name: `${docs.length} docs`, path: docs.map(getAuditDocPath).slice(0, 3).join(" | ") });
    }
  });
  addUidHealthBulkIssue(section, "error", "duplicate_users_line_user_id", "users.lineUserId 有重複", duplicateLineUidGroups, duplicateLineUidSamples);
  const duplicateNameSamples = [];
  let duplicateNameGroups = 0;
  nameMap.forEach((docs, name) => {
    if (docs.length > 1) {
      duplicateNameGroups += 1;
      duplicateNameSamples.push({ value: name, name: `${docs.length} 位同名`, path: docs.map(getAuditDocPath).slice(0, 3).join(" | ") });
    }
  });
  addUidHealthBulkIssue(section, "warning", "duplicate_display_name", "displayName 有重名，姓名 fallback 仍有風險", duplicateNameGroups, duplicateNameSamples);
  section.metrics = {
    users: usersDocs.length,
    duplicateUidGroups,
    duplicateLineUidGroups,
    duplicateDisplayNameGroups: duplicateNameGroups,
  };
  return section;
}

function buildRegistrationUidHealthSection(regDocs) {
  const section = createUidHealthSection("registrations", "報名資料 userId");
  const rootActiveKeys = new Map();
  const subActiveKeys = new Map();
  let rootDocs = 0;
  let subDocs = 0;
  let activeDocs = 0;
  regDocs.forEach((doc) => {
    const data = doc.data() || {};
    const scope = getAuditDocScope(doc);
    if (scope === "root") rootDocs += 1;
    else subDocs += 1;
    section.checked += 1;
    const userId = normalizeAuditString(data.userId, 120);
    const uid = normalizeAuditString(data.uid, 120);
    const active = isActiveAuditStatus(data.status);
    if (active) activeDocs += 1;
    if (!userId) {
      addUidHealthIssue(section, "error", "missing_registration_user_id", "registrations.userId 缺少值", compactUidHealthSample(doc, data, { field: "userId" }));
      if (uid) {
        addUidHealthIssue(section, "warning", "registration_uid_only", "registrations 仍有 uid-only 舊格式", compactUidHealthSample(doc, data, {
          field: "uid",
          value: uid,
        }));
      }
    } else if (!isLineUid(userId) && !isAccountDeletionAnonUid(userId)) {
      addUidHealthIssue(section, "error", "invalid_registration_user_id", "registrations.userId 不是 LINE UID", compactUidHealthSample(doc, data, {
        field: "userId",
        value: userId,
      }));
    }
    if (active && userId) {
      const eventId = getAuditEventId(doc, data);
      const key = [
        eventId,
        userId,
        normalizeAuditString(data.participantType || "self", 40),
        normalizeAuditString(data.companionId || "", 80),
      ].join("|");
      const bucket = scope === "root" ? rootActiveKeys : subActiveKeys;
      if (!bucket.has(key)) bucket.set(key, []);
      bucket.get(key).push(doc);
    }
  });
  if (rootDocs) {
    addUidHealthBulkIssue(section, "warning", "registration_root_leftover", "root registrations 仍有舊資料，需避免被統計重複讀取", rootDocs);
  }
  const rootSubDupSamples = [];
  let rootSubDup = 0;
  rootActiveKeys.forEach((rootItems, key) => {
    if (subActiveKeys.has(key)) {
      rootSubDup += 1;
      rootSubDupSamples.push({ value: key.slice(0, 120), name: "root/sub active duplicate", path: getAuditDocPath(rootItems[0]) });
    }
  });
  addUidHealthBulkIssue(section, "warning", "registration_root_sub_duplicate", "root 與 subcollection 有相同 active 報名鍵，舊工具若沒過濾會重複計算", rootSubDup, rootSubDupSamples);
  const subDupSamples = [];
  let subDup = 0;
  subActiveKeys.forEach((docs, key) => {
    if (docs.length > 1) {
      subDup += 1;
      subDupSamples.push({ value: key.slice(0, 120), name: `${docs.length} active sub docs`, path: docs.map(getAuditDocPath).slice(0, 3).join(" | ") });
    }
  });
  addUidHealthBulkIssue(section, "error", "registration_sub_active_duplicate", "subcollection 內有重複 active 報名鍵", subDup, subDupSamples);
  section.metrics = { total: regDocs.length, rootDocs, subDocs, activeDocs, rootSubDuplicateKeys: rootSubDup, subActiveDuplicateKeys: subDup };
  return section;
}

function buildActivityRecordUidHealthSection(activityDocs) {
  const section = createUidHealthSection("activityRecords", "活動紀錄 uid");
  let rootDocs = 0;
  let subDocs = 0;
  let activeDocs = 0;
  activityDocs.forEach((doc) => {
    const data = doc.data() || {};
    const scope = getAuditDocScope(doc);
    if (scope === "root") rootDocs += 1;
    else subDocs += 1;
    section.checked += 1;
    if (isActiveAuditStatus(data.status)) activeDocs += 1;
    const uid = normalizeAuditString(data.uid, 120);
    if (!uid) {
      addUidHealthIssue(section, "error", "missing_activity_uid", "activityRecords.uid 缺少值", compactUidHealthSample(doc, data, { field: "uid" }));
    } else if (!isLineUid(uid) && !isAccountDeletionAnonUid(uid)) {
      addUidHealthIssue(section, "error", "invalid_activity_uid", "activityRecords.uid 不是 LINE UID", compactUidHealthSample(doc, data, {
        field: "uid",
        value: uid,
      }));
    }
  });
  if (rootDocs) {
    addUidHealthBulkIssue(section, "warning", "activity_root_leftover", "root activityRecords 仍有舊資料，正式統計應優先使用 subcollection", rootDocs);
  }
  section.metrics = { total: activityDocs.length, rootDocs, subDocs, activeDocs };
  return section;
}

function buildAttendanceUidHealthSection(attDocs) {
  const section = createUidHealthSection("attendanceRecords", "簽到紀錄 uid");
  let rootDocs = 0;
  let subDocs = 0;
  let activeDocs = 0;
  let compUidCount = 0;
  let compAsSelfCount = 0;
  attDocs.forEach((doc) => {
    const data = doc.data() || {};
    const scope = getAuditDocScope(doc);
    if (scope === "root") rootDocs += 1;
    else subDocs += 1;
    section.checked += 1;
    const active = isActiveAuditStatus(data.status);
    if (active) activeDocs += 1;
    const uid = normalizeAuditString(data.uid, 120);
    if (!uid) {
      addUidHealthIssue(section, "error", "missing_attendance_uid", "attendanceRecords.uid 缺少值", compactUidHealthSample(doc, data, { field: "uid" }));
      return;
    }
    if (!isLineUid(uid) && !isAccountDeletionAnonUid(uid)) {
      const severity = isCompanionPseudoUid(uid) ? "warning" : "error";
      const type = isCompanionPseudoUid(uid) ? "attendance_comp_uid" : "invalid_attendance_uid";
      if (isCompanionPseudoUid(uid)) compUidCount += 1;
      addUidHealthIssue(section, severity, type, "attendanceRecords.uid 不是 LINE UID", compactUidHealthSample(doc, data, {
        field: "uid",
        value: uid,
      }));
    }
    const participantType = normalizeAuditString(data.participantType || "self", 40);
    const companionId = normalizeAuditString(data.companionId, 120);
    if (isCompanionPseudoUid(uid) && participantType === "self" && !companionId) {
      compAsSelfCount += 1;
      addUidHealthIssue(section, "error", "attendance_comp_uid_as_self", "companion pseudo id 被寫成 self 簽到紀錄", compactUidHealthSample(doc, data, {
        field: "uid",
        value: uid,
      }));
    }
  });
  if (rootDocs) {
    addUidHealthBulkIssue(section, "warning", "attendance_root_leftover", "root attendanceRecords 仍有舊資料，正式統計應優先使用 subcollection", rootDocs);
  }
  section.metrics = { total: attDocs.length, rootDocs, subDocs, activeDocs, compUidCount, compAsSelfCount };
  return section;
}

function isCompanionAttendanceSelfCandidate(data = {}) {
  const uid = normalizeAuditString(data.uid, 120);
  const participantType = normalizeAuditString(data.participantType || "self", 40);
  const companionId = normalizeAuditString(data.companionId, 120);
  return isCompanionPseudoUid(uid) && participantType === "self" && !companionId;
}

function summarizeCompanionAttendanceRepairSample(attDoc, attData = {}, regDoc = null, patch = {}, reason = "") {
  return {
    path: normalizeAuditString(getAuditDocPath(attDoc), 180),
    eventId: normalizeAuditString(attData.eventId || attDoc?.ref?.parent?.parent?.id || "", 90),
    recordId: normalizeAuditString(attDoc?.id || "", 90),
    fromUid: normalizeAuditString(attData.uid, 120),
    fromParticipantType: normalizeAuditString(attData.participantType || "self", 40),
    toUid: normalizeAuditString(patch.uid, 120),
    toParticipantType: normalizeAuditString(patch.participantType, 40),
    companionId: normalizeAuditString(patch.companionId, 120),
    companionName: normalizeAuditString(patch.companionName || attData.userName, 80),
    registrationPath: normalizeAuditString(getAuditDocPath(regDoc), 180),
    reason: normalizeAuditString(reason, 120),
  };
}

async function findCompanionRegistrationForAttendanceRepair(eventRef, companionId) {
  if (!eventRef || !companionId) {
    return { status: "no_event_ref", regDoc: null, patch: null };
  }
  const snap = await eventRef.collection("registrations")
    .where("companionId", "==", companionId)
    .get();
  const active = snap.docs.filter((doc) => {
    const data = doc.data() || {};
    return isActiveRegistrationStatus(data)
      && (data.participantType === "companion" || data.companionId)
      && isLineUid(data.userId);
  });
  if (active.length === 0) {
    return { status: "no_active_companion_registration", regDoc: null, patch: null };
  }
  if (active.length > 1) {
    return { status: "ambiguous_companion_registration", regDoc: null, patch: null };
  }
  const regDoc = active[0];
  const regData = regDoc.data() || {};
  return {
    status: "repairable",
    regDoc,
    patch: {
      uid: normalizeAuditString(regData.userId, 120),
      userName: normalizeAuditString(regData.userName, 120),
      participantType: "companion",
      companionId: normalizeAuditString(regData.companionId || companionId, 120),
      companionName: normalizeAuditString(regData.companionName, 120),
    },
  };
}

async function repairCompanionAttendanceRecordsBatch(options = {}) {
  const dryRun = options.dryRun !== false;
  const eventIdFilter = normalizeAuditString(options.eventId, 90);
  const limit = clampInteger(options.limit, 20000, 1, 20000);
  const now = Timestamp.now();
  const result = {
    dryRun,
    scannedAttendance: 0,
    candidates: 0,
    repairable: 0,
    repaired: 0,
    skipped: 0,
    failures: 0,
    samples: [],
  };
  const snap = await db.collectionGroup("attendanceRecords").get();
  let batch = db.batch();
  let batchOps = 0;

  for (const attDoc of snap.docs) {
    if (result.scannedAttendance >= limit) break;
    result.scannedAttendance += 1;
    const attData = attDoc.data() || {};
    const eventRef = attDoc.ref.parent.parent || null;
    const docEventId = normalizeAuditString(attData.eventId || eventRef?.id || "", 90);
    if (eventIdFilter && docEventId !== eventIdFilter && eventRef?.id !== eventIdFilter) continue;
    if (!isCompanionAttendanceSelfCandidate(attData)) continue;

    result.candidates += 1;
    const oldUid = normalizeAuditString(attData.uid, 120);
    const match = await findCompanionRegistrationForAttendanceRepair(eventRef, oldUid);
    if (match.status !== "repairable" || !match.patch) {
      result.skipped += 1;
      if (result.samples.length < COMPANION_ATTENDANCE_REPAIR_SAMPLE_LIMIT) {
        result.samples.push(summarizeCompanionAttendanceRepairSample(attDoc, attData, match.regDoc, {}, match.status));
      }
      continue;
    }

    result.repairable += 1;
    const patch = {
      ...match.patch,
      companionName: match.patch.companionName || normalizeAuditString(attData.companionName || attData.userName, 120),
      companionAttendanceUidFixedAt: now,
      companionAttendanceUidFixType: "companion_uid_as_self",
      companionAttendancePreviousUid: oldUid,
      companionAttendancePreviousParticipantType: normalizeAuditString(attData.participantType || "self", 40),
      updatedAt: FieldValue.serverTimestamp(),
    };
    if (result.samples.length < COMPANION_ATTENDANCE_REPAIR_SAMPLE_LIMIT) {
      result.samples.push(summarizeCompanionAttendanceRepairSample(attDoc, attData, match.regDoc, patch, "repairable"));
    }
    if (dryRun) continue;

    batch.update(attDoc.ref, patch);
    batchOps += 1;
    result.repaired += 1;
    if (batchOps >= 450) {
      await batch.commit();
      batch = db.batch();
      batchOps = 0;
    }
  }

  if (!dryRun && batchOps > 0) {
    await batch.commit();
  }

  return result;
}

function buildEventProjectionUidHealthSection(projectionDocs) {
  const section = createUidHealthSection("eventProjections", "活動投影名單 uid");
  let participants = 0;
  let waitlist = 0;
  projectionDocs.forEach((doc) => {
    const data = doc.data() || {};
    section.checked += 1;
    [
      { field: "participantsWithUid", rows: Array.isArray(data.participantsWithUid) ? data.participantsWithUid : [] },
      { field: "waitlistWithUid", rows: Array.isArray(data.waitlistWithUid) ? data.waitlistWithUid : [] },
    ].forEach(({ field, rows }) => {
      if (field === "participantsWithUid") participants += rows.length;
      if (field === "waitlistWithUid") waitlist += rows.length;
      rows.forEach((row, index) => {
        const uid = normalizeAuditString(row?.uid, 120);
        const sample = compactUidHealthSample(doc, data, {
          field: `${field}[${index}].uid`,
          value: uid,
          name: row?.name,
          eventId: data.eventId || data.id || doc.id,
        });
        if (!uid) {
          addUidHealthIssue(section, "warning", "projection_missing_uid", `${field}.uid 缺少值`, sample);
        } else if (!isLineUid(uid) && !isAccountDeletionAnonUid(uid)) {
          addUidHealthIssue(section, isCompanionPseudoUid(uid) ? "warning" : "error", "projection_invalid_uid", `${field}.uid 不是 LINE UID`, sample);
        }
      });
    });
  });
  section.metrics = { events: projectionDocs.length, participantsWithUid: participants, waitlistWithUid: waitlist };
  return section;
}

function buildGenericUidHealthSection(key, title, docs, specs) {
  const section = createUidHealthSection(key, title);
  scanUidFieldSection(section, docs, specs, { allowMissing: true });
  section.metrics = { total: docs.length };
  return section;
}

async function buildUidHealthCheckReport() {
  const [
    usersSnap,
    regPack,
    activityPack,
    attendancePack,
    eventProjectionsSnap,
    eventsSnap,
    teamsSnap,
    tournamentsSnap,
  ] = await Promise.all([
    db.collection("users").get(),
    getMergedCollectionDocs("registrations"),
    getMergedCollectionDocs("activityRecords"),
    getMergedCollectionDocs("attendanceRecords"),
    db.collection("eventProjections").get(),
    db.collection("events").get(),
    db.collection("teams").get(),
    db.collection("tournaments").get(),
  ]);

  const sections = [
    buildUsersUidHealthSection(usersSnap.docs),
    buildRegistrationUidHealthSection(regPack.docs),
    buildActivityRecordUidHealthSection(activityPack.docs),
    buildAttendanceUidHealthSection(attendancePack.docs),
    buildEventProjectionUidHealthSection(eventProjectionsSnap.docs),
    buildGenericUidHealthSection("events", "活動建立者與委託人 UID", eventsSnap.docs, [
      "creatorUid",
      { field: "delegateUids", kind: "array" },
      { field: "delegates", kind: "objectArray", childField: "uid" },
    ]),
    buildGenericUidHealthSection("teams", "俱樂部職員 UID", teamsSnap.docs, [
      "captainUid",
      "creatorUid",
      "ownerUid",
      "leaderUid",
      { field: "leaderUids", kind: "array" },
      { field: "coachUids", kind: "array" },
    ]),
    buildGenericUidHealthSection("tournaments", "賽事建立者與職員 UID", tournamentsSnap.docs, [
      "creatorUid",
      { field: "delegateUids", kind: "array" },
      { field: "delegates", kind: "objectArray", childField: "uid" },
      { field: "refereeUids", kind: "array" },
      { field: "referees", kind: "objectArray", childField: "uid" },
    ]),
  ];

  const issueTotals = sections.reduce((acc, section) => {
    section.issues.forEach((issue) => {
      if (issue.severity === "error") acc.errors += Number(issue.count || 0);
      else acc.warnings += Number(issue.count || 0);
    });
    return acc;
  }, { errors: 0, warnings: 0 });
  const scannedDocs = usersSnap.size + regPack.docs.length + activityPack.docs.length + attendancePack.docs.length
    + eventProjectionsSnap.size + eventsSnap.size + teamsSnap.size + tournamentsSnap.size;
  const estimatedReads = usersSnap.size + regPack.billedReads + activityPack.billedReads + attendancePack.billedReads
    + eventProjectionsSnap.size + eventsSnap.size + teamsSnap.size + tournamentsSnap.size;
  const status = issueTotals.errors > 0 ? "error" : (issueTotals.warnings > 0 ? "warning" : "ok");
  const summary = status === "ok"
    ? `檢查完成，未發現 UID 異常。掃描 ${scannedDocs} 筆，未修改資料。`
    : `檢查完成：嚴重 ${issueTotals.errors}、警告 ${issueTotals.warnings}。掃描 ${scannedDocs} 筆，未修改資料。`;

  return {
    status,
    summary,
    scannedDocs,
    estimatedReads,
    dataChanges: 0,
    errors: issueTotals.errors,
    warnings: issueTotals.warnings,
    sections,
  };
}

// 存檔用：整份報告的樣本依序保留，總數不超過 limit；count 等統計不變
function capUidHealthReportSamples(report = {}, limit = UID_HEALTH_STORED_SAMPLE_LIMIT) {
  let remaining = Math.max(0, Number(limit) || 0);
  const sections = Array.isArray(report.sections) ? report.sections : [];
  return {
    ...report,
    sections: sections.map((section) => ({
      ...section,
      issues: Array.isArray(section?.issues) ? section.issues.map((issue) => {
        const samples = Array.isArray(issue?.samples) ? issue.samples : [];
        const kept = samples.slice(0, remaining);
        remaining -= kept.length;
        return { ...issue, samples: kept };
      }) : [],
    })),
  };
}

// 同行簽到修復結果寫回 realtimeConfig 時只留計數，樣本（含 uid／暱稱）不落在全員可讀的文件
function summarizeCompanionRepairResultForConfig(result = {}) {
  const { samples, ...counts } = result || {};
  return { ...counts, samples: FieldValue.delete() };
}

// realtimeConfig 舊欄位清除：報告、存檔者身分、同行修復樣本（D4：下一次寫入報告時順手清）
function buildRealtimeConfigLegacyCleanup(data = {}) {
  const patch = {
    uidHealthLastReport: FieldValue.delete(),
    updatedBy: FieldValue.delete(),
    updatedByName: FieldValue.delete(),
  };
  const companion = data.companionAttendanceRepairLastResult;
  if (companion && typeof companion === "object" && Object.prototype.hasOwnProperty.call(companion, "samples")) {
    patch.companionAttendanceRepairLastResult = { samples: FieldValue.delete() };
  }
  return patch;
}

async function appendUidHealthCheckLog(report = {}, access = {}, callerUid = "") {
  const ref = db.collection("siteConfig").doc("realtimeConfig");
  const reportRef = db.collection("adminReports").doc("uidHealth");
  const now = Timestamp.now();
  const safeReport = {
    ...report,
    checkedAtMs: now.toMillis(),
    checkedAtIso: now.toDate().toISOString(),
    checkedByUid: normalizeAuditString(callerUid, 120),
    checkedByRole: normalizeAuditString(access.role, 40),
  };
  const logEntry = {
    id: `uidh_${now.toMillis()}_${Math.random().toString(36).slice(2, 8)}`,
    at: now,
    source: "uid_health",
    status: normalizeAuditString(report.status || "ok", 30),
    message: normalizeAuditString(report.summary || "UID health check completed", 220),
    scannedDocs: Number(report.scannedDocs || 0) || 0,
    estimatedReads: Number(report.estimatedReads || 0) || 0,
    errors: Number(report.errors || 0) || 0,
    warnings: Number(report.warnings || 0) || 0,
    dataChanges: 0,
  };

  await db.runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);
    const data = snap.exists ? (snap.data() || {}) : {};
    const prev = Array.isArray(data.uidHealthCheckLogs) ? data.uidHealthCheckLogs : [];
    transaction.set(reportRef, {
      report: capUidHealthReportSamples(safeReport),
      updatedAt: now,
    });
    transaction.set(ref, {
      ...buildRealtimeConfigLegacyCleanup(data),
      uidHealthCheckLogs: [logEntry, ...prev].slice(0, UID_HEALTH_CHECK_LOG_LIMIT),
      uidHealthLastCheckedAt: now,
      uidHealthLastStatus: logEntry.status,
      uidHealthLastLogAt: now,
    }, { merge: true });
  });
  return safeReport;
}

function addRepairResult(total, part) {
  total.scannedEvents += Number(part.scannedEvents || 0);
  total.scannedRegistrations += Number(part.scannedRegistrations || 0);
  total.created += Number(part.created || 0);
  total.updated += Number(part.updated || 0);
  total.skipped += Number(part.skipped || 0);
  return total;
}

async function repairActivityRecordsForEventDoc(eventDoc, options = {}) {
  const eventRef = eventDoc.ref;
  const eventData = eventDoc.data() || {};
  const eventId = String(eventData.id || eventDoc.id || "").trim();
  const batchSize = clampInteger(options.batchSize, ACTIVITY_RECORD_REPAIR_DEFAULTS.batchSize, 50, 450);
  const result = { scannedEvents: 1, scannedRegistrations: 0, created: 0, updated: 0, skipped: 0 };

  const [regsSnap, arsSnap] = await Promise.all([
    eventRef.collection("registrations").get(),
    eventRef.collection("activityRecords").get(),
  ]);

  const regsByUid = new Map();
  regsSnap.docs.forEach((doc) => {
    const reg = { ...doc.data(), _docId: doc.id };
    if (isCompanionRegistration(reg)) {
      result.skipped += 1;
      return;
    }
    const uid = String(reg.userId || "").trim();
    if (!uid) {
      result.skipped += 1;
      return;
    }
    if (!regsByUid.has(uid)) regsByUid.set(uid, []);
    regsByUid.get(uid).push(reg);
  });

  const arsByUid = new Map();
  arsSnap.docs.forEach((doc) => {
    const ar = { ...doc.data(), _docId: doc.id };
    const uid = String(ar.uid || "").trim();
    if (!uid) return;
    if (!arsByUid.has(uid)) arsByUid.set(uid, []);
    arsByUid.get(uid).push(ar);
  });

  let batch = db.batch();
  let ops = 0;
  const commitIfNeeded = async (force = false) => {
    if (ops === 0) return;
    if (!force && ops < batchSize) return;
    await batch.commit();
    batch = db.batch();
    ops = 0;
  };

  for (const [uid, regs] of regsByUid.entries()) {
    const selected = chooseAuthoritativeRegistration(regs);
    if (!selected) {
      result.skipped += 1;
      continue;
    }
    result.scannedRegistrations += regs.length;
    const expected = buildExpectedActivityRecord(eventData, eventId, selected);
    const existing = chooseActivityRecordForRepair(arsByUid.get(uid) || [], expected.status);

    if (!existing && expected.status === "removed") {
      result.skipped += 1;
      continue;
    }

    if (!existing) {
      const ref = eventRef.collection("activityRecords").doc();
      batch.set(ref, {
        ...expected,
        createdAt: FieldValue.serverTimestamp(),
        repairedAt: FieldValue.serverTimestamp(),
        repairSource: options.source || "scheduled",
      });
      result.created += 1;
      ops += 1;
      await commitIfNeeded();
      continue;
    }

    const patch = diffActivityRecord(existing, expected);
    if (Object.keys(patch).length > 0) {
      batch.update(eventRef.collection("activityRecords").doc(existing._docId), {
        ...patch,
        repairedAt: FieldValue.serverTimestamp(),
        repairSource: options.source || "scheduled",
      });
      result.updated += 1;
      ops += 1;
      await commitIfNeeded();
    }
  }

  await commitIfNeeded(true);
  return result;
}

async function repairActivityRecordsBatch(options = {}) {
  const cfg = {
    ...ACTIVITY_RECORD_REPAIR_DEFAULTS,
    ...options,
    lookbackDays: clampInteger(options.lookbackDays, ACTIVITY_RECORD_REPAIR_DEFAULTS.lookbackDays, 1, 365),
    futureDays: clampInteger(options.futureDays, ACTIVITY_RECORD_REPAIR_DEFAULTS.futureDays, 0, 365),
    maxEventsPerRun: clampInteger(options.maxEventsPerRun, ACTIVITY_RECORD_REPAIR_DEFAULTS.maxEventsPerRun, 50, 1000),
    batchSize: clampInteger(options.batchSize, ACTIVITY_RECORD_REPAIR_DEFAULTS.batchSize, 50, 450),
  };
  const requestedStartIndex = clampInteger(options.startIndex, 0, 0, 1000000);
  const now = Date.now();
  const lower = now - cfg.lookbackDays * 86400000;
  const upper = now + cfg.futureDays * 86400000;
  const eventsSnap = await db.collection("events")
    .select("id", "title", "name", "date", "type")
    .get();

  const candidates = [];
  let skippedInvalidDate = 0;
  eventsSnap.docs.forEach((doc) => {
    const data = doc.data() || {};
    const dateMs = parseEventDateMillis(data.date);
    if (!dateMs) {
      skippedInvalidDate += 1;
      return;
    }
    if (dateMs >= lower && dateMs <= upper) {
      candidates.push({ doc, dateMs });
    }
  });
  candidates.sort((a, b) => b.dateMs - a.dateMs);

  const startIndex = Math.min(requestedStartIndex, candidates.length);
  const nextStartIndex = Math.min(startIndex + cfg.maxEventsPerRun, candidates.length);
  const total = {
    scannedEvents: 0,
    scannedRegistrations: 0,
    created: 0,
    updated: 0,
    skipped: skippedInvalidDate,
    candidateEvents: candidates.length,
    startIndex,
    nextStartIndex,
    hasMore: nextStartIndex < candidates.length,
    processedEvents: 0,
    processedAll: nextStartIndex >= candidates.length,
  };
  const limited = candidates.slice(startIndex, nextStartIndex);
  for (const item of limited) {
    const part = await repairActivityRecordsForEventDoc(item.doc, {
      batchSize: cfg.batchSize,
      source: options.source || "scheduled",
    });
    addRepairResult(total, part);
  }
  total.processedEvents = limited.length;
  if (options.countRemainingAsSkipped === true && total.hasMore) {
    total.skipped += candidates.length - nextStartIndex;
  }
  return total;
}

async function repairActivityRecordsForUserId(userId, options = {}) {
  const safeUid = String(userId || "").trim();
  if (!safeUid) throw new HttpsError("invalid-argument", "uid required");
  const batchSize = clampInteger(options.batchSize, ACTIVITY_RECORD_REPAIR_DEFAULTS.batchSize, 50, 450);
  const regsSnap = await db.collectionGroup("registrations")
    .where("userId", "==", safeUid)
    .get();

  const byEventPath = new Map();
  regsSnap.docs.forEach((doc) => {
    const eventRef = doc.ref.parent.parent;
    if (!eventRef) return;
    const reg = { ...doc.data(), _docId: doc.id };
    if (isCompanionRegistration(reg)) return;
    const key = eventRef.path;
    if (!byEventPath.has(key)) byEventPath.set(key, { eventRef, regs: [] });
    byEventPath.get(key).regs.push(reg);
  });

  const total = { scannedEvents: 0, scannedRegistrations: 0, created: 0, updated: 0, skipped: 0 };
  let batch = db.batch();
  let ops = 0;
  const commitIfNeeded = async (force = false) => {
    if (ops === 0) return;
    if (!force && ops < batchSize) return;
    await batch.commit();
    batch = db.batch();
    ops = 0;
  };

  for (const entry of byEventPath.values()) {
    const selected = chooseAuthoritativeRegistration(entry.regs);
    if (!selected) {
      total.skipped += 1;
      continue;
    }
    const eventSnap = await entry.eventRef.get();
    if (!eventSnap.exists) {
      total.skipped += entry.regs.length;
      continue;
    }
    const eventData = eventSnap.data() || {};
    const eventId = String(eventData.id || eventSnap.id || selected.eventId || "").trim();
    const expected = buildExpectedActivityRecord(eventData, eventId, selected);
    const arSnap = await entry.eventRef.collection("activityRecords")
      .where("uid", "==", safeUid)
      .get();
    const existing = chooseActivityRecordForRepair(
      arSnap.docs.map((doc) => ({ ...doc.data(), _docId: doc.id })),
      expected.status
    );

    total.scannedEvents += 1;
    total.scannedRegistrations += entry.regs.length;

    if (!existing && expected.status === "removed") {
      total.skipped += 1;
      continue;
    }

    if (!existing) {
      batch.set(entry.eventRef.collection("activityRecords").doc(), {
        ...expected,
        createdAt: FieldValue.serverTimestamp(),
        repairedAt: FieldValue.serverTimestamp(),
        repairSource: options.source || "self_refresh",
      });
      total.created += 1;
      ops += 1;
      await commitIfNeeded();
      continue;
    }

    const patch = diffActivityRecord(existing, expected);
    if (Object.keys(patch).length > 0) {
      batch.update(entry.eventRef.collection("activityRecords").doc(existing._docId), {
        ...patch,
        repairedAt: FieldValue.serverTimestamp(),
        repairSource: options.source || "self_refresh",
      });
      total.updated += 1;
      ops += 1;
      await commitIfNeeded();
    }
  }

  await commitIfNeeded(true);
  return total;
}

exports.repairActivityRecordsScheduled = onSchedule(
  {
    region: "asia-east1",
    schedule: "0 * * * *",
    timeZone: "Asia/Taipei",
    timeoutSeconds: 300,
    memory: "512MiB",
    maxInstances: 1,
  },
  async () => {
    const configDoc = await db.collection("siteConfig").doc("realtimeConfig").get();
    const config = readActivityRecordRepairConfig(configDoc.exists ? configDoc.data() : {});
    if (!config.enabled) {
      console.log("[repairActivityRecordsScheduled] disabled");
      return;
    }
    if (!shouldRunActivityRepairByFrequency(config.frequency)) {
      console.log("[repairActivityRecordsScheduled] skip by frequency", config.frequency);
      return;
    }
    try {
      const result = await repairActivityRecordsBatch({
        ...config,
        source: "scheduled",
        countRemainingAsSkipped: true,
      });
      await appendActivityRepairLog({
        source: "scheduled",
        status: "success",
        message: "scheduled repair completed",
        ...result,
      }, {
        activityRepairLastRunAt: FieldValue.serverTimestamp(),
        activityRepairLastResult: result,
        activityRepairLastStatus: "success",
      });
      console.log("[repairActivityRecordsScheduled]", result);
    } catch (err) {
      await appendActivityRepairLog({
        source: "scheduled",
        status: "error",
        message: "scheduled repair failed",
        error: err?.message || String(err),
      }, {
        activityRepairLastRunAt: FieldValue.serverTimestamp(),
        activityRepairLastStatus: "error",
        activityRepairLastError: String(err?.message || err).slice(0, 300),
      });
      throw err;
    }
  },
);

exports.saveRealtimeConfig = onCall(
  { region: "asia-east1", timeoutSeconds: 30, memory: "256MiB", secrets: [DATA_SYNC_SETTINGS_PASSWORD] },
  async (request) => {
    if (!request.auth) throw new HttpsError("unauthenticated", "auth required");
    const access = await getCallerAccessContext(request);
    if (!access.hasPermission("admin.repair.data_sync")) {
      throw new HttpsError("permission-denied", "permission denied");
    }
    assertDataSyncSettingsPassword(request);

    const payload = readRealtimeConfigPayload(request.data || {});
    const now = Timestamp.now();
    const ref = db.collection("siteConfig").doc("realtimeConfig");
    const auditRef = db.collection("adminReports").doc("realtimeConfigAudit");
    const logEntry = {
      id: `cfg_${now.toMillis()}_${Math.random().toString(36).slice(2, 8)}`,
      at: now,
      source: "config",
      status: "success",
      message: "settings saved",
      scannedEvents: 0,
      scannedRegistrations: 0,
      created: 0,
      updated: 0,
      skipped: 0,
      error: "",
    };

    await db.runTransaction(async (transaction) => {
      const snap = await transaction.get(ref);
      const data = snap.exists ? (snap.data() || {}) : {};
      const prev = Array.isArray(data.activityRepairLogs) ? data.activityRepairLogs : [];
      transaction.set(ref, {
        ...payload,
        activityRepairLogs: [logEntry, ...prev].slice(0, ACTIVITY_RECORD_REPAIR_LOG_LIMIT),
        activityRepairLastLogAt: now,
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: FieldValue.delete(),
        updatedByName: FieldValue.delete(),
      }, { merge: true });
      transaction.set(auditRef, {
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: request.auth.uid,
        updatedByName: access.displayName || "",
      }, { merge: true });
    });

    await writeOperationLog({
      operator: access.displayName || request.auth.uid,
      type: "data_sync_config_save",
      typeName: "Data sync config save",
      content: `attendance=${payload.attendanceLimit}, registration=${payload.registrationLimit}, event=${payload.eventLimit}, repairMaxEvents=${payload.activityRepairMaxEventsPerRun}`,
    }).catch(() => {});

    return { success: true, ...payload };
  },
);

exports.verifyDataSyncPassword = onCall(
  { region: "asia-east1", timeoutSeconds: 30, memory: "256MiB", secrets: [DATA_SYNC_SETTINGS_PASSWORD] },
  async (request) => {
    if (!request.auth) throw new HttpsError("unauthenticated", "auth required");
    const access = await getCallerAccessContext(request);
    if (!access.hasPermission("admin.repair.data_sync")) {
      throw new HttpsError("permission-denied", "permission denied");
    }
    assertDataSyncSettingsPassword(request);
    return { success: true };
  },
);

exports.repairActivityRecordsManual = onCall(
  { region: "asia-east1", timeoutSeconds: 300, memory: "512MiB", secrets: [DATA_SYNC_SETTINGS_PASSWORD] },
  async (request) => {
    if (!request.auth) throw new HttpsError("unauthenticated", "auth required");
    const access = await getCallerAccessContext(request);
    if (!access.hasPermission("admin.repair.data_sync")) {
      throw new HttpsError("permission-denied", "permission denied");
    }
    assertDataSyncSettingsPassword(request);
    const configDoc = await db.collection("siteConfig").doc("realtimeConfig").get();
    const config = readActivityRecordRepairConfig(configDoc.exists ? configDoc.data() : {});
    const startIndex = clampInteger(request.data?.startIndex, 0, 0, 1000000);
    const requestedMaxEvents = clampInteger(
      request.data?.maxEventsPerRun,
      ACTIVITY_RECORD_REPAIR_MANUAL_CHUNK_LIMIT,
      50,
      150
    );
    try {
      const result = await repairActivityRecordsBatch({
        ...config,
        startIndex,
        maxEventsPerRun: Math.min(config.maxEventsPerRun, requestedMaxEvents),
        source: "admin_manual",
      });
      await appendActivityRepairLog({
        source: "admin_manual",
        status: "success",
        message: result.hasMore ? "admin manual repair chunk completed" : "admin manual repair completed",
        ...result,
      }, {
        activityRepairLastRunAt: FieldValue.serverTimestamp(),
        activityRepairLastResult: result,
        activityRepairLastStatus: "success",
      });
      await writeOperationLog({
        operator: access.displayName || request.auth.uid,
        type: "activity_record_repair",
        typeName: "Activity record repair",
        content: `created=${result.created}, updated=${result.updated}, events=${result.scannedEvents}`,
      }).catch(() => {});
      return { success: true, ...result };
    } catch (err) {
      await appendActivityRepairLog({
        source: "admin_manual",
        status: "error",
        message: "admin manual repair failed",
        error: err?.message || String(err),
      }, {
        activityRepairLastRunAt: FieldValue.serverTimestamp(),
        activityRepairLastStatus: "error",
        activityRepairLastError: String(err?.message || err).slice(0, 300),
      });
      throw err;
    }
  },
);

exports.runUidHealthCheck = onCall(
  { region: "asia-east1", timeoutSeconds: 300, memory: "512MiB", secrets: [DATA_SYNC_SETTINGS_PASSWORD] },
  async (request) => {
    if (!request.auth) throw new HttpsError("unauthenticated", "auth required");
    const access = await getCallerAccessContext(request);
    if (!access.hasPermission("admin.repair.data_sync")) {
      throw new HttpsError("permission-denied", "permission denied");
    }
    assertDataSyncSettingsPassword(request);

    try {
      const report = await buildUidHealthCheckReport();
      const savedReport = await appendUidHealthCheckLog(report, access, request.auth.uid);
      await writeOperationLog({
        operator: access.displayName || request.auth.uid,
        type: "uid_health_check",
        typeName: "UID health check",
        content: `status=${savedReport.status}, scanned=${savedReport.scannedDocs}, errors=${savedReport.errors}, warnings=${savedReport.warnings}, dataChanges=0`,
      }).catch(() => {});
      return { success: true, report: savedReport };
    } catch (err) {
      await appendUidHealthCheckLog({
        status: "error",
        summary: `UID health check failed: ${String(err?.message || err).slice(0, 180)}`,
        scannedDocs: 0,
        estimatedReads: 0,
        dataChanges: 0,
        errors: 1,
        warnings: 0,
        sections: [],
      }, access, request.auth.uid).catch(() => {});
      if (err instanceof HttpsError) throw err;
      console.error("[runUidHealthCheck]", err);
      throw new HttpsError("internal", "UID health check failed");
    }
  },
);

exports.repairCompanionAttendanceRecords = onCall(
  { region: "asia-east1", timeoutSeconds: 300, memory: "512MiB", secrets: [DATA_SYNC_SETTINGS_PASSWORD] },
  async (request) => {
    if (!request.auth) throw new HttpsError("unauthenticated", "auth required");
    const access = await getCallerAccessContext(request);
    if (!access.hasPermission("admin.repair.data_sync")) {
      throw new HttpsError("permission-denied", "permission denied");
    }
    assertDataSyncSettingsPassword(request);

    const dryRun = request.data?.dryRun !== false;
    if (!dryRun && request.data?.confirmApply !== true) {
      throw new HttpsError("failed-precondition", "confirmApply required");
    }

    try {
      const result = await repairCompanionAttendanceRecordsBatch({
        dryRun,
        eventId: request.data?.eventId,
        limit: request.data?.limit,
      });
      await appendActivityRepairLog({
        source: "uid_companion_attendance",
        status: "success",
        message: dryRun ? "companion attendance repair preview completed" : "companion attendance repair completed",
        scannedEvents: 0,
        scannedRegistrations: result.scannedAttendance,
        created: result.repairable,
        updated: result.repaired,
        skipped: result.skipped,
      }, {
        companionAttendanceRepairLastRunAt: FieldValue.serverTimestamp(),
        companionAttendanceRepairLastResult: summarizeCompanionRepairResultForConfig(result),
        companionAttendanceRepairLastStatus: "success",
      });
      await writeOperationLog({
        operator: access.displayName || request.auth.uid,
        type: dryRun ? "companion_attendance_repair_preview" : "companion_attendance_repair",
        typeName: dryRun ? "Companion attendance repair preview" : "Companion attendance repair",
        content: `dryRun=${dryRun}, scanned=${result.scannedAttendance}, candidates=${result.candidates}, repairable=${result.repairable}, repaired=${result.repaired}, skipped=${result.skipped}`,
      }).catch(() => {});
      return { success: true, ...result };
    } catch (err) {
      await appendActivityRepairLog({
        source: "uid_companion_attendance",
        status: "error",
        message: dryRun ? "companion attendance repair preview failed" : "companion attendance repair failed",
        error: err?.message || String(err),
      }, {
        companionAttendanceRepairLastRunAt: FieldValue.serverTimestamp(),
        companionAttendanceRepairLastStatus: "error",
        companionAttendanceRepairLastError: String(err?.message || err).slice(0, 300),
      }).catch(() => {});
      if (err instanceof HttpsError) throw err;
      console.error("[repairCompanionAttendanceRecords]", err);
      throw new HttpsError("internal", "companion attendance repair failed");
    }
  },
);

exports.refreshMyActivityRecords = onCall(
  { region: "asia-east1", timeoutSeconds: 120, memory: "256MiB" },
  async (request) => {
    if (!request.auth?.uid) throw new HttpsError("unauthenticated", "auth required");
    const configDoc = await db.collection("siteConfig").doc("realtimeConfig").get();
    const config = readActivityRecordRepairConfig(configDoc.exists ? configDoc.data() : {});
    const found = await findUserDocByUidOrLineUserId(request.auth.uid);
    const targetUid = getAuthUidFromUserDoc(found, request.auth.uid);
    const userRef = found ? db.collection("users").doc(found.docId) : null;

    if (userRef) {
      await db.runTransaction(async (transaction) => {
        const snap = await transaction.get(userRef);
        const data = snap.exists ? snap.data() || {} : {};
        const lastMs = valueToMillis(data.activityRecordsManualRefreshAt);
        const elapsed = Date.now() - lastMs;
        const cooldownMs = config.manualCooldownSeconds * 1000;
        if (lastMs && elapsed < cooldownMs) {
          const retryAfterSeconds = Math.max(1, Math.ceil((cooldownMs - elapsed) / 1000));
          throw new HttpsError("resource-exhausted", "too soon", { retryAfterSeconds });
        }
        transaction.set(userRef, {
          activityRecordsManualRefreshAt: FieldValue.serverTimestamp(),
        }, { merge: true });
      });
    }

    const result = await repairActivityRecordsForUserId(targetUid, {
      batchSize: config.batchSize,
      source: "self_refresh",
    });
    await rebuildUserAttendanceSummary({ db, Timestamp, uid: targetUid });
    if (userRef) {
      await userRef.set({
        activityRecordsManualRefreshResult: result,
        activityRecordsManualRefreshCompletedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
    }
    return { success: true, ...result };
  },
);

async function calcNoShowCountsBatch({ batchSize = 400 } = {}) {
  if (!NO_SHOW_FEATURE_ENABLED) {
    return {
      success: true,
      disabled: true,
      scannedEvents: 0,
      totalRegs: 0,
      totalCheckins: 0,
      updatedUsers: 0,
    };
  }
  const today = new Date().toISOString().slice(0, 10);

  // Step 1: 取得所有已結束活動
  // ⚠️ 必須用 data.id（活動自訂 ID），不可用 doc.id（Firestore 文件 ID）
  //    registrations.eventId / attendanceRecords.eventId 存的是 data.id
  const eventsSnap = await db.collection("events")
    .where("status", "==", "ended")
    .select("id", "status", "date")
    .get();

  // Map：eventId → eventDate（取代原 Set，便於 step 4 比較最近一場日期）
  const eventDateById = new Map();
  eventsSnap.docs.forEach(doc => {
    const data = doc.data();
    const eventDate = String(data.date || "").split(" ")[0].replace(/\//g, "-");
    if (eventDate && eventDate < today) {
      eventDateById.set(data.id || doc.id, eventDate);
    }
  });

  if (eventDateById.size === 0) {
    return { scannedEvents: 0, totalRegs: 0, totalCheckins: 0, updatedUsers: 0 };
  }

  // Step 2: 取得所有正取報名（confirmed）
  const regsSnap = await db.collectionGroup("registrations")
    .where("status", "==", "confirmed")
    .select("userId", "eventId", "participantType")
    .get();
  const regsDocs = regsSnap.docs.filter(d => d.ref.path.split("/").length > 2);

  // Step 3: 取得所有 checkin 紀錄
  const checkinsSnap = await db.collectionGroup("attendanceRecords")
    .where("type", "==", "checkin")
    .select("uid", "eventId", "status")
    .get();
  const checkinsDocs = checkinsSnap.docs.filter(d => d.ref.path.split("/").length > 2);

  const checkinKeys = new Set();
  checkinsDocs.forEach(doc => {
    const d = doc.data();
    const uid = String(d.uid || "").trim();
    const eventId = String(d.eventId || "").trim();
    const status = String(d.status || "").trim();
    if (uid && eventId && status !== "removed" && status !== "cancelled") {
      checkinKeys.add(uid + "::" + eventId);
    }
  });

  // Step 4: 計算每位用戶的放鴿子次數 + 已結束活動正取場次 + 最近一場是否放鴿子
  const countByUid = {};
  const endedRegByUid = {};
  const lastEventByUid = {};  // uid → { eventDate, wasNoShow }
  const seenRegKeys = new Set();

  regsDocs.forEach(doc => {
    const reg = doc.data();
    const uid = String(reg.userId || "").trim();
    const eventId = String(reg.eventId || "").trim();
    if (!uid || !eventId) return;
    if (!eventDateById.has(eventId)) return;
    if (reg.participantType === "companion") return;

    const key = uid + "::" + eventId;
    if (seenRegKeys.has(key)) return;
    seenRegKeys.add(key);

    endedRegByUid[uid] = (endedRegByUid[uid] || 0) + 1;
    const hasCheckin = checkinKeys.has(key);
    if (!hasCheckin) countByUid[uid] = (countByUid[uid] || 0) + 1;

    // 更新最近一場：比較 event.date（YYYY-MM-DD 字串可直接字典序比較）
    const evDate = eventDateById.get(eventId);
    const cur = lastEventByUid[uid];
    if (!cur || evDate > cur.eventDate) {
      lastEventByUid[uid] = { eventDate: evDate, wasNoShow: !hasCheckin };
    }
  });

  // Step 5: 比對 users 文件，只更新有差異的
  const usersSnap = await db.collection("users")
    .select("noShowCount", "endedRegCount", "lastEventWasNoShow").get();
  const updates = [];
  usersSnap.docs.forEach(doc => {
    const data = doc.data();
    const currentNoShow = Number(data.noShowCount || 0);
    const currentEnded = Number(data.endedRegCount || 0);
    const currentLastNS = !!data.lastEventWasNoShow;
    const expectedNoShow = countByUid[doc.id] || 0;
    const expectedEnded = endedRegByUid[doc.id] || 0;
    const expectedLastNS = !!(lastEventByUid[doc.id] && lastEventByUid[doc.id].wasNoShow);
    if (currentNoShow !== expectedNoShow
      || currentEnded !== expectedEnded
      || currentLastNS !== expectedLastNS) {
      updates.push({
        ref: doc.ref,
        noShowCount: expectedNoShow,
        endedRegCount: expectedEnded,
        lastEventWasNoShow: expectedLastNS,
      });
    }
  });

  let updatedCount = 0;
  for (let i = 0; i < updates.length; i += batchSize) {
    const batch = db.batch();
    const chunk = updates.slice(i, i + batchSize);
    chunk.forEach(u => batch.update(u.ref, {
      noShowCount: u.noShowCount,
      endedRegCount: u.endedRegCount,
      lastEventWasNoShow: u.lastEventWasNoShow,
    }));
    await batch.commit();
    updatedCount += chunk.length;
  }

  return {
    scannedEvents: eventDateById.size,
    totalRegs: regsSnap.size,
    totalCheckins: checkinsSnap.size,
    updatedUsers: updatedCount,
  };
}

exports.calcNoShowCounts = onSchedule(
  {
    region: "asia-east1",
    schedule: "0 * * * *",
    timeZone: "Asia/Taipei",
    timeoutSeconds: 120,
    memory: "256MiB",
    maxInstances: 1,
  },
  async () => {
    if (!NO_SHOW_FEATURE_ENABLED) {
      console.log("[calcNoShowCounts] disabled by feature flag");
      return;
    }
    // 讀取儀表板設定的頻率（每天幾次），預設 24（每小時）
    const configDoc = await db.collection("siteConfig").doc("realtimeConfig").get();
    const freq = Number((configDoc.exists && configDoc.data().noShowFrequency) || 24);
    const interval = Math.max(1, Math.round(24 / freq)); // 幾小時跑一次
    const taipeiHour = new Date().toLocaleString("en-US", { timeZone: "Asia/Taipei", hour: "numeric", hour12: false });
    const hour = Number(taipeiHour);
    if (hour % interval !== 0) {
      console.log("[calcNoShowCounts] skip — hour=" + hour + " interval=" + interval + "h freq=" + freq + "/day");
      return;
    }
    const result = await calcNoShowCountsBatch();
    console.log("[calcNoShowCounts]", result);
  },
);

exports.calcNoShowCountsManual = onCall(
  { region: "asia-east1", timeoutSeconds: 120, secrets: [DATA_SYNC_SETTINGS_PASSWORD] },
  async (request) => {
    if (!request.auth) throw new HttpsError("unauthenticated", "未登入");
    const access = await getCallerAccessContext(request);
    if (!access.hasPermission("admin.repair.data_sync")) {
      throw new HttpsError("permission-denied", "權限不足");
    }
    assertDataSyncSettingsPassword(request);
    const result = await calcNoShowCountsBatch();
    return { success: true, ...result };
  },
);

// ═══════════════════════════════════════════
//  記錄用戶最後登入的 IP + 地區（供用戶管理後台稽核）
//  Rate limit：同 IP 不重複寫（只在 IP 變化時更新）
// ═══════════════════════════════════════════
exports.recordUserLoginIp = onCall(
  { region: "asia-east1", timeoutSeconds: 10 },
  async (request) => {
    if (!request.auth?.uid) {
      throw new HttpsError("unauthenticated", "auth required");
    }
    const uid = request.auth.uid;

    // 取 IP（x-forwarded-for 第一個；fallback rawRequest.ip）
    const xff = request.rawRequest?.headers?.["x-forwarded-for"];
    const rawIp = (typeof xff === "string" ? xff.split(",")[0] : "").trim()
               || request.rawRequest?.ip || "";
    // IPv4/IPv6 格式驗證
    const isValidIp = /^(\d{1,3}\.){3}\d{1,3}$/.test(rawIp)
                   || /^[0-9a-fA-F:]+$/.test(rawIp);
    if (!isValidIp || !rawIp) {
      return { ok: false, reason: "no_valid_ip" };
    }
    const ip = rawIp;

    // Rate limit：IP 相同則跳過（避免同 IP 反覆寫入）
    const userRef = db.collection("users").doc(uid);
    const snap = await userRef.get();
    if (snap.exists && snap.data()?.lastLoginIp === ip) {
      return { ok: true, skipped: "same_ip" };
    }

    // GeoIP 查詢（ipwho.is 免費無 key、支援 IPv6、不擋 Node UA）
    // AbortController 3s timeout，失敗靜默
    let region = null;
    let isp = null;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3000);
      const res = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}`, { signal: ctrl.signal });
      clearTimeout(timer);
      if (res.ok) {
        const d = await res.json();
        if (d && d.success !== false) {
          const city = typeof d.city === "string" ? d.city.slice(0, 50) : "";
          const country = typeof d.country === "string" ? d.country.slice(0, 50) : "";
          region = [city, country].filter(Boolean).join(", ") || null;
          const ispRaw = d.connection?.isp || d.connection?.org || "";
          isp = typeof ispRaw === "string" && ispRaw ? ispRaw.slice(0, 100) : null;
        }
      }
    } catch (err) {
      console.warn("[recordUserLoginIp] GeoIP lookup failed:", err?.message);
    }

    await userRef.update({
      lastLoginIp: ip,
      lastLoginRegion: region,
      lastLoginIsp: isp,
    });
    return { ok: true, ip, region };
  },
);

// ═══════════════════════════════════════════
//  Private Messages — user-to-user PM
//  Writes are Cloud Functions only. Client SDK can read own per-user copies.
// ═══════════════════════════════════════════
const PM_UID_RE = /^U[0-9a-f]{32}$/i;
const PM_BUILTIN_LEVELS = Object.freeze({
  user: 0,
  coach: 1,
  captain: 2,
  venue_owner: 3,
  admin: 4,
  super_admin: 5,
});

function pmString(value, max = 1000) {
  return String(value || "").trim().slice(0, max);
}

function pmNormalizeUid(uid) {
  return pmString(uid, 80);
}

function pmAssertLineUid(uid, fieldName = "uid") {
  const safeUid = pmNormalizeUid(uid);
  if (!PM_UID_RE.test(safeUid)) {
    throw new HttpsError("invalid-argument", `${fieldName} invalid`);
  }
  return safeUid;
}

function pmNormalizeRole(role) {
  const safeRole = pmString(role, 40);
  return Object.prototype.hasOwnProperty.call(PM_BUILTIN_LEVELS, safeRole) ? safeRole : "user";
}

function pmNormalizeSettings(data = {}) {
  return {
    allowUserToUserPm: data?.allowUserToUserPm === true,
  };
}

async function pmGetSettingsInTransaction(tx) {
  const snap = await tx.get(db.collection("siteConfig").doc(PM_SETTINGS_DOC_ID));
  return snap.exists ? pmNormalizeSettings(snap.data() || {}) : { ...PM_DEFAULT_SETTINGS };
}

function pmCanSendTo(fromRole, toRole, hasExistingConversation, settings = PM_DEFAULT_SETTINGS) {
  const normalizedFromRole = pmNormalizeRole(fromRole);
  const normalizedToRole = pmNormalizeRole(toRole);
  const fromLevel = PM_BUILTIN_LEVELS[normalizedFromRole] ?? 0;
  const toLevel = PM_BUILTIN_LEVELS[normalizedToRole] ?? 0;
  if (fromLevel >= PM_BUILTIN_LEVELS.admin) return true;
  if (hasExistingConversation) return true;
  if (settings?.allowUserToUserPm === true) return true;
  return fromLevel < toLevel;
}

function pmBuildConversationId(uidA, uidB) {
  const a = pmAssertLineUid(uidA, "uidA");
  const b = pmAssertLineUid(uidB, "uidB");
  if (a === b) throw new HttpsError("invalid-argument", "self pm denied");
  return `pm_${[a, b].sort().join("_")}`;
}

function pmParseConversationId(cId) {
  const raw = pmString(cId, 180);
  const match = raw.match(/^pm_(U[0-9a-f]{32})_(U[0-9a-f]{32})$/i);
  if (!match) return null;
  const uidA = match[1];
  const uidB = match[2];
  if (uidA === uidB) return null;
  const canonical = pmBuildConversationId(uidA, uidB);
  if (canonical !== raw) return null;
  return { uidA, uidB, participants: [uidA, uidB] };
}

function pmAssertConversationParticipant(cId, uid) {
  const parsed = pmParseConversationId(cId);
  const safeUid = pmAssertLineUid(uid, "uid");
  if (!parsed || !parsed.participants.includes(safeUid)) {
    throw new HttpsError("permission-denied", "conversation denied");
  }
  return parsed;
}

function pmOtherParticipant(parsed, uid) {
  return parsed.participants.find(item => item !== uid) || "";
}

function pmTaipeiDateKey(date = new Date()) {
  const offsetMs = 8 * 60 * 60 * 1000;
  const t = new Date(date.getTime() + offsetMs);
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}-${String(t.getUTCDate()).padStart(2, "0")}`;
}

function pmDisplayName(userData, fallbackUid) {
  return pmString(
    userData?.displayName || userData?.name || userData?.lineDisplayName || fallbackUid,
    80,
  );
}

function pmPictureUrl(userData) {
  return pmString(userData?.pictureUrl || userData?.photoURL || userData?.avatar || "", 500);
}

function pmPublicUser(userData, uid) {
  return {
    uid,
    name: pmDisplayName(userData, uid),
    pictureUrl: pmPictureUrl(userData),
    role: pmNormalizeRole(userData?.role),
    isRestricted: userData?.isRestricted === true,
  };
}

function pmMessagePreview(body) {
  return pmString(body, 80);
}

function pmRetentionTimestamp(fromDate = new Date()) {
  return Timestamp.fromDate(new Date(fromDate.getTime() + PM_AUDIT_RETENTION_DAYS * 24 * 60 * 60 * 1000));
}

function pmServerTimestampIso(date = new Date()) {
  return date.toISOString();
}

function pmNonNegativeUnreadCount(value) {
  const count = Number(value);
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

function pmIsCanonicalIncomingMessage(docSnap, data, uid, peerUid, conversationId) {
  const messageId = typeof docSnap?.id === "string" ? docSnap.id : "";
  return !!messageId
    && messageId.length <= 80
    && messageId !== "."
    && messageId !== ".."
    && !messageId.includes("/")
    && data?.id === messageId
    && data?.messageId === messageId
    && data?.conversationId === conversationId
    && data?.fromUid === peerUid
    && data?.toUid === uid
    && data?.direction === "in"
    && data?.read === false;
}

function pmThrowSanitizedCallableError(functionName, conversationId, err) {
  if (err instanceof HttpsError) throw err;
  const rawErrorCode = String(err?.code || err?.name || "unknown")
    .replace(/^functions\//i, "")
    .toLowerCase();
  const errorCode = /^[a-z0-9._-]{1,80}$/.test(rawErrorCode) ? rawErrorCode : "unknown";
  const conversationKey = crypto.createHash("sha256")
    .update(String(conversationId || ""))
    .digest("hex")
    .slice(0, 16);
  console.error({
    event: "private_message_callable_error",
    functionName,
    conversationKey,
    errorCode,
  });
  throw new HttpsError("unavailable", "private message service temporarily unavailable");
}

async function pmRunPrivateMessageTransaction(functionName, conversationId, callback) {
  try {
    return await db.runTransaction(callback);
  } catch (err) {
    pmThrowSanitizedCallableError(functionName, conversationId, err);
  }
}

function pmMessageSortMs(data) {
  const createdAt = data?.createdAt;
  if (createdAt?.toDate) return createdAt.toDate().getTime();
  if (createdAt?._seconds) return createdAt._seconds * 1000 + Math.floor((createdAt._nanoseconds || 0) / 1000000);
  if (typeof createdAt === "string") {
    const ms = Date.parse(createdAt);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

function pmAuditLogCursor(docSnap) {
  const data = docSnap.data() || {};
  const createdAtMs = pmMessageSortMs(data);
  return { id: docSnap.id, createdAtMs };
}

function pmClientMessage(data, id) {
  return {
    id,
    messageId: data.messageId || id,
    conversationId: data.conversationId || "",
    fromUid: data.fromUid || "",
    toUid: data.toUid || "",
    body: data.body || "",
    status: data.status || "active",
    direction: data.direction || "",
    senderName: data.senderName || "",
    senderAvatar: data.senderAvatar || "",
    peerRead: data.peerRead === true,
    peerReadAt: data.peerReadAt || null,
    editedAt: data.editedAt || null,
    recalledAt: data.recalledAt || null,
    createdAt: data.createdAt || null,
    updatedAt: data.updatedAt || null,
  };
}

async function pmGetUserByUid(tx, uid) {
  const ref = db.collection("users").doc(uid);
  const snap = await tx.get(ref);
  if (!snap.exists) throw new HttpsError("not-found", "user not found");
  return { ref, snap, data: snap.data() || {} };
}

async function pmAssertSuperAdmin(request) {
  if (!request.auth?.uid) throw new HttpsError("unauthenticated", "auth required");
  const access = await getCallerAccessContext(request);
  if (!access.isSuperAdmin) throw new HttpsError("permission-denied", "super_admin only");
  return { uid: request.auth.uid, access };
}

async function pmWriteAuditLog(action, payload = {}) {
  const now = new Date();
  const logRef = db.collection("pmAuditLogs").doc(`pmlog_${now.getTime()}_${Math.random().toString(36).slice(2, 8)}`);
  await logRef.set({
    action: pmString(action, 50),
    actorUid: pmString(payload.actorUid, 80),
    targetUid: pmString(payload.targetUid, 80),
    conversationId: pmString(payload.conversationId, 180),
    messageId: pmString(payload.messageId, 80),
    querySummary: pmString(payload.querySummary, 300),
    result: pmString(payload.result || "success", 20),
    source: pmString(payload.source || "cloud_function", 30),
    createdAt: FieldValue.serverTimestamp(),
    createdAtIso: pmServerTimestampIso(now),
    retentionDeleteAfter: pmRetentionTimestamp(now),
  });
  return logRef.id;
}

exports.sendPrivateMessage = onCall(
  { region: "asia-east1", timeoutSeconds: 20, memory: "256MiB" },
  async (request) => {
    if (!request.auth?.uid) throw new HttpsError("unauthenticated", "auth required");
    const fromUid = pmAssertLineUid(request.auth.uid, "fromUid");
    const toUid = pmAssertLineUid(request.data?.toUid, "toUid");
    if (fromUid === toUid) throw new HttpsError("invalid-argument", "不能傳訊息給自己");

    const body = pmString(request.data?.body, PM_MAX_BODY_LENGTH + 1);
    if (!body) throw new HttpsError("invalid-argument", "message body required");
    if (body.length > PM_MAX_BODY_LENGTH) throw new HttpsError("invalid-argument", "message body too long");

    const cId = pmBuildConversationId(fromUid, toUid);
    const now = new Date();
    // 2026-12-11 私訊改版：選填 clientMsgId 冪等（FC-B 樂觀送出重試用）；舊站 A 不帶，維持隨機 messageId。
    const rawClientMsgId = request.data?.clientMsgId;
    const clientMsgId = rawClientMsgId === undefined || rawClientMsgId === null ? "" : String(rawClientMsgId);
    if (clientMsgId && !PM_CLIENT_MSG_ID_RE.test(clientMsgId)) {
      throw new HttpsError("invalid-argument", "invalid clientMsgId");
    }
    const messageId = clientMsgId
      ? pmClientMessageId(fromUid, cId, clientMsgId)
      : `pmmsg_${now.getTime()}_${Math.random().toString(36).slice(2, 10)}`;
    const dateKey = pmTaipeiDateKey(now);
    // 私訊只擋一級；擋下時不寫入、不扣額度、不留紀錄。
    const blocked = await contentGate.screen([body]);
    const result = await db.runTransaction(async (tx) => {
      const sender = await pmGetUserByUid(tx, fromUid);
      const recipient = await pmGetUserByUid(tx, toUid);
      const senderInfo = pmPublicUser(sender.data, fromUid);
      const recipientInfo = pmPublicUser(recipient.data, toUid);
      const pmSettings = await pmGetSettingsInTransaction(tx);
      if (senderInfo.isRestricted || recipientInfo.isRestricted) {
        throw new HttpsError("failed-precondition", "restricted user");
      }

      const senderThreadRef = sender.ref.collection("pmThreads").doc(cId);
      const recipientThreadRef = recipient.ref.collection("pmThreads").doc(cId);
      const senderStateRef = sender.ref.collection("pmMeta").doc("state");
      const recipientStateRef = recipient.ref.collection("pmMeta").doc("state");
      const rateRef = sender.ref.collection("pmMeta").doc(`rateLimit_${dateKey}`);
      const senderThreadSnap = await tx.get(senderThreadRef);
      const recipientThreadSnap = await tx.get(recipientThreadRef);
      const rateSnap = await tx.get(rateRef);
      const senderMsgRef = senderThreadRef.collection("messages").doc(messageId);
      if (clientMsgId) {
        // 冪等：同一 clientMsgId 已送過 → 不寫入、不扣額度（必須在權限與額度檢查前，否則剛好用完額度的重送會被誤擋）。
        const existingSnap = await tx.get(senderMsgRef);
        if (existingSnap.exists) {
          const existing = existingSnap.data() || {};
          if (existing.fromUid === fromUid && existing.body === body) {
            return { conversationId: cId, messageId, deduped: true };
          }
          throw new HttpsError("failed-precondition", "clientMsgId reused");
        }
      }
      // 3c 封鎖：任一方向封鎖都回與 pmCanSendTo 拒絕相同的錯誤（不透露封鎖、不扣額度）；放在冪等之後，已送過的重送仍回 deduped。
      const blockRefs = edgeRefs(db, fromUid, toUid);
      const [edgeOutSnap, edgeInSnap, moderationSnap] = await tx.getAll(blockRefs.out, blockRefs.in, moderationConfigRef(db));
      const blockState = evaluateBlock({
        config: moderationSnap.exists ? moderationSnap.data() : null,
        edgeOut: edgeOutSnap.exists,
        edgeIn: edgeInSnap.exists,
      });
      if (blockState !== "none") throw new HttpsError("permission-denied", "pm permission denied");
      const hasExistingConversation = senderThreadSnap.exists || recipientThreadSnap.exists;
      if (!pmCanSendTo(senderInfo.role, recipientInfo.role, hasExistingConversation, pmSettings)) {
        throw new HttpsError("permission-denied", "pm permission denied");
      }

      const rateData = rateSnap.exists ? (rateSnap.data() || {}) : {};
      const totalSent = Number(rateData.totalSent || 0);
      const peerSent = Number(rateData.perPeer?.[toUid] || 0);
      if (totalSent >= PM_DAILY_LIMIT_PER_UID || peerSent >= PM_DAILY_LIMIT_PER_PEER) {
        throw new HttpsError("resource-exhausted", "pm rate limit exceeded");
      }
      if (blocked) throw new HttpsError(blocked.code, blocked.message, blocked.details);

      const recipientMsgRef = recipientThreadRef.collection("messages").doc(messageId);
      const auditThreadRef = db.collection("pmAuditConversations").doc(cId);
      const auditMsgRef = auditThreadRef.collection("messages").doc(messageId);
      const auditLogRef = db.collection("pmAuditLogs").doc(`pmlog_${now.getTime()}_${Math.random().toString(36).slice(2, 8)}`);
      const nowTs = Timestamp.fromDate(now);
      const retentionTs = pmRetentionTimestamp(now);
      const baseMessage = {
        id: messageId,
        messageId,
        conversationId: cId,
        fromUid,
        toUid,
        body,
        preview: pmMessagePreview(body),
        status: "active",
        senderName: senderInfo.name,
        senderAvatar: senderInfo.pictureUrl,
        recipientName: recipientInfo.name,
        recipientAvatar: recipientInfo.pictureUrl,
        peerRead: false,
        peerReadAt: null,
        editedAt: null,
        editVersion: 0,
        recalledAt: null,
        recalledByUid: null,
        createdAt: nowTs,
        updatedAt: nowTs,
      };

      tx.set(senderMsgRef, {
        ...baseMessage,
        direction: "out",
        read: true,
        readAt: nowTs,
        ...(clientMsgId ? { clientMsgId } : {}),
      });
      tx.set(recipientMsgRef, { ...baseMessage, direction: "in", read: false, readAt: null });
      tx.set(senderThreadRef, {
        conversationId: cId,
        peerUid: toUid,
        peerName: recipientInfo.name,
        peerAvatar: recipientInfo.pictureUrl,
        participants: [fromUid, toUid],
        lastMessageId: messageId,
        lastMessageBody: pmMessagePreview(body),
        lastMessageStatus: "active",
        lastMessageAt: nowTs,
        unreadCount: Number(senderThreadSnap.data()?.unreadCount || 0),
        updatedAt: nowTs,
        createdAt: senderThreadSnap.exists ? (senderThreadSnap.data()?.createdAt || nowTs) : nowTs,
      }, { merge: true });
      tx.set(recipientThreadRef, {
        conversationId: cId,
        peerUid: fromUid,
        peerName: senderInfo.name,
        peerAvatar: senderInfo.pictureUrl,
        participants: [fromUid, toUid],
        lastMessageId: messageId,
        lastMessageBody: pmMessagePreview(body),
        lastMessageStatus: "active",
        lastMessageAt: nowTs,
        unreadCount: FieldValue.increment(1),
        updatedAt: nowTs,
        createdAt: recipientThreadSnap.exists ? (recipientThreadSnap.data()?.createdAt || nowTs) : nowTs,
      }, { merge: true });
      if (!senderThreadSnap.exists) tx.set(senderStateRef, { threadCount: FieldValue.increment(1), updatedAt: nowTs }, { merge: true });
      if (!recipientThreadSnap.exists) tx.set(recipientStateRef, { threadCount: FieldValue.increment(1), unreadTotal: FieldValue.increment(1), updatedAt: nowTs }, { merge: true });
      if (recipientThreadSnap.exists) tx.set(recipientStateRef, { unreadTotal: FieldValue.increment(1), updatedAt: nowTs }, { merge: true });
      if (rateSnap.exists) {
        tx.update(rateRef, {
          totalSent: FieldValue.increment(1),
          [`perPeer.${toUid}`]: FieldValue.increment(1),
          updatedAt: nowTs,
        });
      } else {
        tx.set(rateRef, {
          dateKey,
          totalSent: 1,
          perPeer: { [toUid]: 1 },
          createdAt: nowTs,
          updatedAt: nowTs,
        });
      }
      tx.set(auditThreadRef, {
        conversationId: cId,
        participants: [fromUid, toUid],
        participantNames: { [fromUid]: senderInfo.name, [toUid]: recipientInfo.name },
        lastMessageId: messageId,
        lastMessageAt: nowTs,
        updatedAt: nowTs,
        createdAt: nowTs,
        retentionDeleteAfter: retentionTs,
      }, { merge: true });
      tx.set(auditMsgRef, {
        ...baseMessage,
        readBy: { [fromUid]: nowTs },
        editHistory: [],
        retentionDeleteAfter: retentionTs,
      });
      tx.set(auditLogRef, {
        action: "send",
        actorUid: fromUid,
        targetUid: toUid,
        conversationId: cId,
        messageId,
        result: "success",
        source: "cloud_function",
        createdAt: nowTs,
        createdAtIso: pmServerTimestampIso(now),
        retentionDeleteAfter: retentionTs,
      });
      return { conversationId: cId, messageId };
    });
    return { ok: true, ...result };
  },
);

// 2026-12-11 私訊改版：群組私訊與表情回應（functions/pm-group.js；計畫書 pm-notes/dm-redesign/backend-plan.md）。不設 minInstances。
const PM_GROUP_DEPS = {
  onCall,
  HttpsError,
  db,
  FieldValue,
  Timestamp,
  logger,
  pmNormalizeRole,
  pmParseConversationId,
  pmAssertConversationParticipant,
  pmTaipeiDateKey,
  pmDisplayName,
  pmPictureUrl,
  pmMessagePreview,
  pmWriteAuditLog,
  pmRetentionTimestamp,
  contentGate,
};
exports.pmGroupAction = createPmGroupActionCallable(PM_GROUP_DEPS);
exports.reactPrivateMessage = createReactPrivateMessageCallable(PM_GROUP_DEPS);

exports.markPrivateConversationRead = onCall(
  { region: "asia-east1", timeoutSeconds: 20, memory: "256MiB" },
  async (request) => {
    if (!request.auth?.uid) throw new HttpsError("unauthenticated", "auth required");
    const uid = pmAssertLineUid(request.auth.uid, "uid");
    const parsed = pmAssertConversationParticipant(request.data?.conversationId, uid);
    const peerUid = pmOtherParticipant(parsed, uid);
    const cId = pmBuildConversationId(uid, peerUid);
    const now = new Date();
    const nowTs = Timestamp.fromDate(now);
    const threadRef = db.collection("users").doc(uid).collection("pmThreads").doc(cId);
    const stateRef = db.collection("users").doc(uid).collection("pmMeta").doc("state");
    const markReadInTransaction = async (tx) => {
      const threadDoc = await tx.get(threadRef);
      const stateDoc = await tx.get(stateRef);
      const unreadSnap = await tx.get(
        threadRef.collection("messages")
          .where("direction", "==", "in")
          .where("read", "==", false)
          .limit(PM_MESSAGE_LIMIT + 1),
      );
      if (!threadDoc.exists) {
        return { ok: true, readCount: 0, hasMore: false, remainingUnread: 0 };
      }

      const candidateDocs = unreadSnap.docs.slice(0, PM_MESSAGE_LIMIT);
      const unreadDocs = candidateDocs.filter((docSnap) => pmIsCanonicalIncomingMessage(
        docSnap,
        docSnap.data() || {},
        uid,
        peerUid,
        cId,
      ));
      const readCount = unreadDocs.length;
      const hasMore = unreadSnap.docs.length > PM_MESSAGE_LIMIT;
      const currentThreadUnread = pmNonNegativeUnreadCount(threadDoc.data()?.unreadCount);
      const currentMetaUnread = pmNonNegativeUnreadCount(stateDoc.data()?.unreadTotal);
      const remainingUnread = Math.max(0, currentThreadUnread - readCount);
      if (readCount === 0) {
        return { ok: true, readCount, hasMore, remainingUnread };
      }

      unreadDocs.forEach((docSnap) => {
        const messageId = docSnap.id;
        tx.set(docSnap.ref, { read: true, readAt: nowTs, updatedAt: nowTs }, { merge: true });
        tx.set(
          db.collection("users").doc(peerUid).collection("pmThreads").doc(cId).collection("messages").doc(messageId),
          { peerRead: true, peerReadAt: nowTs, updatedAt: nowTs },
          { merge: true },
        );
        tx.set(
          db.collection("pmAuditConversations").doc(cId).collection("messages").doc(messageId),
          { [`readBy.${uid}`]: nowTs, updatedAt: nowTs },
          { merge: true },
        );
      });
      tx.set(threadRef, { unreadCount: remainingUnread, updatedAt: nowTs }, { merge: true });
      tx.set(stateRef, {
        unreadTotal: Math.max(0, currentMetaUnread - readCount),
        updatedAt: nowTs,
      }, { merge: true });
      tx.set(db.collection("pmAuditLogs").doc(`pmlog_${now.getTime()}_${Math.random().toString(36).slice(2, 8)}`), {
        action: "read",
        actorUid: uid,
        targetUid: peerUid,
        conversationId: cId,
        result: "success",
        source: "cloud_function",
        createdAt: nowTs,
        createdAtIso: pmServerTimestampIso(now),
        retentionDeleteAfter: pmRetentionTimestamp(now),
      });
      return { ok: true, readCount, hasMore, remainingUnread };
    };
    return pmRunPrivateMessageTransaction(
      "markPrivateConversationRead",
      cId,
      markReadInTransaction,
    );
  },
);

async function pmUpdateOwnMessage(request, mode) {
  if (!request.auth?.uid) throw new HttpsError("unauthenticated", "auth required");
  const uid = pmAssertLineUid(request.auth.uid, "uid");
  const parsed = pmAssertConversationParticipant(request.data?.conversationId, uid);
  const peerUid = pmOtherParticipant(parsed, uid);
  const cId = pmBuildConversationId(uid, peerUid);
  const messageId = pmString(request.data?.messageId, 80);
  if (!messageId) throw new HttpsError("invalid-argument", "messageId required");
  const nextBody = mode === "edit" ? pmString(request.data?.body, PM_MAX_BODY_LENGTH + 1) : "";
  if (mode === "edit" && (!nextBody || nextBody.length > PM_MAX_BODY_LENGTH)) {
    throw new HttpsError("invalid-argument", "message body invalid");
  }
  const now = new Date();
  const nowTs = Timestamp.fromDate(now);
  const ownThreadRef = db.collection("users").doc(uid).collection("pmThreads").doc(cId);
  const peerThreadRef = db.collection("users").doc(peerUid).collection("pmThreads").doc(cId);
  const ownMsgRef = ownThreadRef.collection("messages").doc(messageId);
  const peerMsgRef = peerThreadRef.collection("messages").doc(messageId);
  const auditMsgRef = db.collection("pmAuditConversations").doc(cId).collection("messages").doc(messageId);
  const blocked = mode === "edit" ? await contentGate.screen([nextBody]) : null;
  const updateInTransaction = async (tx) => {
    const ownMsgSnap = await tx.get(ownMsgRef);
    const peerMsgSnap = await tx.get(peerMsgRef);
    const auditMsgSnap = await tx.get(auditMsgRef);
    const ownThreadSnap = await tx.get(ownThreadRef);
    const peerThreadSnap = await tx.get(peerThreadRef);
    if (!ownMsgSnap.exists || !peerMsgSnap.exists) throw new HttpsError("not-found", "message not found");
    const oldData = ownMsgSnap.data() || {};
    const peerData = peerMsgSnap.data() || {};
    const auditData = auditMsgSnap.exists ? (auditMsgSnap.data() || {}) : {};
    if (oldData.fromUid !== uid) throw new HttpsError("permission-denied", "only sender can modify");
    if (oldData.status === "recalled") throw new HttpsError("failed-precondition", "message recalled");
    const peerHasRead = oldData.peerRead === true
      || peerData.read === true
      || !!auditData.readBy?.[peerUid];
    if (peerHasRead) {
      throw new HttpsError("failed-precondition", "message already read");
    }
    if (blocked) throw new HttpsError(blocked.code, blocked.message, blocked.details);
    const editHistory = Array.isArray(auditData.editHistory) ? auditData.editHistory.slice(-4) : [];
    const commonUpdate = mode === "edit"
      ? {
          body: nextBody,
          preview: pmMessagePreview(nextBody),
          status: "edited",
          editedAt: nowTs,
          editVersion: Number(oldData.editVersion || 0) + 1,
          updatedAt: nowTs,
        }
      : {
          body: "",
          preview: "訊息已撤回",
          status: "recalled",
          recalledAt: nowTs,
          recalledByUid: uid,
          // 2026-12-11 私訊改版：撤回一併清掉表情回應（雙方副本一致）。
          reactions: FieldValue.delete(),
          updatedAt: nowTs,
        };
    tx.set(ownMsgRef, commonUpdate, { merge: true });
    tx.set(peerMsgRef, commonUpdate, { merge: true });
    tx.set(auditMsgRef, {
      ...commonUpdate,
      editHistory: [
        ...editHistory,
        {
          action: mode,
          oldBody: oldData.body || "",
          newBody: mode === "edit" ? nextBody : "",
          editedAt: nowTs,
          editedByUid: uid,
        },
      ],
      updatedAt: nowTs,
    }, { merge: true });
    const threadUpdate = {
      lastMessageBody: commonUpdate.preview,
      lastMessageStatus: commonUpdate.status,
      updatedAt: nowTs,
    };
    if (ownThreadSnap.exists && ownThreadSnap.data()?.lastMessageId === messageId) {
      tx.set(ownThreadRef, threadUpdate, { merge: true });
    }
    if (peerThreadSnap.exists && peerThreadSnap.data()?.lastMessageId === messageId) {
      tx.set(peerThreadRef, threadUpdate, { merge: true });
    }
    tx.set(db.collection("pmAuditConversations").doc(cId), { updatedAt: nowTs }, { merge: true });
    tx.set(db.collection("pmAuditLogs").doc(`pmlog_${now.getTime()}_${Math.random().toString(36).slice(2, 8)}`), {
      action: mode,
      actorUid: uid,
      targetUid: peerUid,
      conversationId: cId,
      messageId,
      result: "success",
      source: "cloud_function",
      createdAt: nowTs,
      createdAtIso: pmServerTimestampIso(now),
      retentionDeleteAfter: pmRetentionTimestamp(now),
    });
    return { ok: true, conversationId: cId, messageId, status: commonUpdate.status };
  };
  return pmRunPrivateMessageTransaction(
    mode === "edit" ? "editPrivateMessage" : "recallPrivateMessage",
    cId,
    updateInTransaction,
  );
}

exports.editPrivateMessage = onCall(
  { region: "asia-east1", timeoutSeconds: 20, memory: "256MiB" },
  request => pmUpdateOwnMessage(request, "edit"),
);

exports.recallPrivateMessage = onCall(
  { region: "asia-east1", timeoutSeconds: 20, memory: "256MiB" },
  request => pmUpdateOwnMessage(request, "recall"),
);

exports.getPrivateMessageSettings = onCall(
  { region: "asia-east1", timeoutSeconds: 20, memory: "256MiB" },
  async (request) => {
    const caller = await pmAssertSuperAdmin(request);
    const snap = await db.collection("siteConfig").doc(PM_SETTINGS_DOC_ID).get();
    await pmWriteAuditLog("settings_view", { actorUid: caller.uid, querySummary: "privateMessage" });
    return {
      ok: true,
      settings: snap.exists ? pmNormalizeSettings(snap.data() || {}) : { ...PM_DEFAULT_SETTINGS },
    };
  },
);

exports.updatePrivateMessageSettings = onCall(
  { region: "asia-east1", timeoutSeconds: 20, memory: "256MiB" },
  async (request) => {
    const caller = await pmAssertSuperAdmin(request);
    const allowUserToUserPm = request.data?.allowUserToUserPm === true;
    const now = new Date();
    const nowTs = Timestamp.fromDate(now);
    await db.collection("siteConfig").doc(PM_SETTINGS_DOC_ID).set({
      allowUserToUserPm,
      updatedAt: nowTs,
      updatedAtIso: pmServerTimestampIso(now),
      updatedByUid: caller.uid,
    }, { merge: true });
    await pmWriteAuditLog("settings_update", {
      actorUid: caller.uid,
      querySummary: JSON.stringify({ privateMessage: { allowUserToUserPm } }),
    });
    return { ok: true, settings: { allowUserToUserPm } };
  },
);

exports.searchPmAuditUsers = onCall(
  { region: "asia-east1", timeoutSeconds: 20, memory: "256MiB" },
  async (request) => {
    const caller = await pmAssertSuperAdmin(request);
    const query = pmString(request.data?.query, 80);
    if (!query) throw new HttpsError("invalid-argument", "query required");
    const exactUid = PM_UID_RE.test(query) ? query : "";
    const results = new Map();
    if (exactUid) {
      const snap = await db.collection("users").doc(exactUid).get();
      if (snap.exists) {
        const data = snap.data() || {};
        results.set(exactUid, { uid: exactUid, name: pmDisplayName(data, exactUid), pictureUrl: pmPictureUrl(data), role: pmNormalizeRole(data.role) });
      }
    }
    const byName = await db.collection("users")
      .orderBy("displayName")
      .startAt(query)
      .endAt(`${query}\uf8ff`)
      .limit(20)
      .get()
      .catch(() => ({ docs: [] }));
    byName.docs.forEach((docSnap) => {
      const data = docSnap.data() || {};
      const uid = data.uid || data.lineUserId || docSnap.id;
      results.set(uid, { uid, name: pmDisplayName(data, uid), pictureUrl: pmPictureUrl(data), role: pmNormalizeRole(data.role) });
    });
    await pmWriteAuditLog("search_user", { actorUid: caller.uid, querySummary: query });
    return { ok: true, users: Array.from(results.values()).slice(0, 20) };
  },
);

exports.listPmAuditThreads = onCall(
  { region: "asia-east1", timeoutSeconds: 20, memory: "256MiB" },
  async (request) => {
    const caller = await pmAssertSuperAdmin(request);
    const targetUid = pmAssertLineUid(request.data?.uid, "uid");
    const snap = await db.collection("pmAuditConversations")
      .where("participants", "array-contains", targetUid)
      .limit(50)
      .get();
    const threads = snap.docs.map(docSnap => ({ id: docSnap.id, ...docSnap.data() }))
      .sort((a, b) => pmMessageSortMs(b) - pmMessageSortMs(a))
      .slice(0, 50);
    await pmWriteAuditLog("audit_view_thread", { actorUid: caller.uid, targetUid, querySummary: "list threads" });
    return { ok: true, threads };
  },
);

exports.getPmAuditConversation = onCall(
  { region: "asia-east1", timeoutSeconds: 30, memory: "256MiB" },
  async (request) => {
    const caller = await pmAssertSuperAdmin(request);
    const cId = pmString(request.data?.conversationId, 180);
    const parsed = pmParseConversationId(cId);
    if (!parsed) throw new HttpsError("invalid-argument", "conversationId invalid");
    const limit = Math.min(Math.max(Number(request.data?.limit || 50), 1), 100);
    const threadSnap = await db.collection("pmAuditConversations").doc(cId).get();
    if (!threadSnap.exists) throw new HttpsError("not-found", "conversation not found");
    const msgSnap = await threadSnap.ref.collection("messages")
      .orderBy("createdAt", "desc")
      .limit(limit)
      .get();
    await pmWriteAuditLog("audit_view_conversation", {
      actorUid: caller.uid,
      targetUid: parsed.participants.join(","),
      conversationId: cId,
      querySummary: `limit:${limit}`,
    });
    return {
      ok: true,
      thread: { id: threadSnap.id, ...threadSnap.data() },
      messages: msgSnap.docs.map(docSnap => pmClientMessage(docSnap.data() || {}, docSnap.id)).reverse(),
    };
  },
);

exports.getPmAuditLogs = onCall(
  { region: "asia-east1", timeoutSeconds: 20, memory: "256MiB" },
  async (request) => {
    const caller = await pmAssertSuperAdmin(request);
    const limit = Math.min(Math.max(Number(request.data?.limit || 50), 1), 100);
    const cursorCreatedAtMs = Number(request.data?.cursorCreatedAtMs || 0);
    let query = db.collection("pmAuditLogs");
    const actorUid = pmString(request.data?.actorUid, 80);
    const targetUid = pmString(request.data?.targetUid, 80);
    const conversationId = pmString(request.data?.conversationId, 180);
    const action = pmString(request.data?.action, 50);
    if (actorUid) query = query.where("actorUid", "==", actorUid);
    if (targetUid) query = query.where("targetUid", "==", targetUid);
    if (conversationId) query = query.where("conversationId", "==", conversationId);
    if (action) query = query.where("action", "==", action);
    let ordered = query.orderBy("createdAt", "desc");
    if (Number.isFinite(cursorCreatedAtMs) && cursorCreatedAtMs > 0) {
      ordered = ordered.startAfter(Timestamp.fromMillis(cursorCreatedAtMs));
    }
    const snap = await ordered.limit(limit + 1).get();
    const docs = snap.docs.slice(0, limit);
    const nextCursor = snap.docs.length > limit && docs.length
      ? pmAuditLogCursor(docs[docs.length - 1])
      : null;
    await pmWriteAuditLog("audit_search_logs", {
      actorUid: caller.uid,
      querySummary: JSON.stringify({ actorUid, targetUid, conversationId, action, limit, hasCursor: cursorCreatedAtMs > 0 }).slice(0, 300),
    });
    return {
      ok: true,
      logs: docs.map(docSnap => ({ id: docSnap.id, ...docSnap.data(), _cursor: pmAuditLogCursor(docSnap) })),
      nextCursor,
      hasMore: !!nextCursor,
    };
  },
);

exports.cleanupPmAuditRetention = onSchedule(
  { region: "asia-east1", schedule: "every 24 hours", timeZone: "Asia/Taipei", timeoutSeconds: 300, memory: "256MiB" },
  async () => {
    const now = Timestamp.now();
    const expired = await db.collection("pmAuditConversations")
      .where("retentionDeleteAfter", "<=", now)
      .limit(50)
      .get();
    const expiredLogs = await db.collection("pmAuditLogs")
      .where("retentionDeleteAfter", "<=", now)
      .limit(200)
      .get();
    let conversations = 0;
    let messages = 0;
    let logs = 0;
    for (const docSnap of expired.docs) {
      const msgSnap = await docSnap.ref.collection("messages").limit(500).get();
      const batch = db.batch();
      msgSnap.docs.forEach((msgDoc) => {
        batch.delete(msgDoc.ref);
        messages += 1;
      });
      batch.delete(docSnap.ref);
      await batch.commit();
      conversations += 1;
    }
    if (!expiredLogs.empty) {
      const batch = db.batch();
      expiredLogs.docs.forEach((docSnap) => {
        batch.delete(docSnap.ref);
        logs += 1;
      });
      await batch.commit();
    }
    // 2026-12-11 群組私訊：刪除滿 180 天的群組一併清除（每次最多 20 個）。
    let groups = { purged: 0, failed: 0, auditsPurged: 0 };
    try {
      groups = await purgeDeletedPmGroups({ db, now, limit: 20, logger });
    } catch (err) {
      logger.error("[cleanupPmAuditRetention] purge groups failed", { code: err?.code || "", message: err?.message || String(err) });
    }
    console.log("[cleanupPmAuditRetention]", { conversations, messages, logs, groupsPurged: groups.purged, groupsFailed: groups.failed, groupAuditsPurged: groups.auditsPurged });
  },
);

// 操作／錯誤／經驗值紀錄滿 180 天刪除（顧問 §3.1732 做法丙）：只統計／真刪寫死在 log-retention.js 的常數，這裡不傳 mode。
const { LOG_RETENTION_OPTIONS, createCleanupLogRetentionHandler } = require("./log-retention");
exports.cleanupLogRetention = onSchedule({ ...LOG_RETENTION_OPTIONS }, createCleanupLogRetentionHandler({ db, FieldPath, logger }));

// 權限設定：儲存（含基本款、紀錄、還原）與限時授權到期收回。核心在 permission-config.js／permission-grant-expiry.js，這裡只接線。
const { PERMISSION_CONFIG_OPTIONS, createSavePermissionConfigHandler } = require("./permission-config");
const { GRANT_EXPIRY_OPTIONS, createExpirePermissionGrantsHandler } = require("./permission-grant-expiry");
const permissionConfigDeps = {
  db, FieldValue, Timestamp, normalizePermissionCode, logger, findUserDoc: findUserDocByUidOrLineUserId, now: () => Date.now(),
  // 稽核要跟權限寫入同一筆交易，所以只組出文件，由呼叫端放進交易。
  buildAuditWrite: ({ action, actor, targetType, targetId, targetLabel, reason }) => {
    const data = buildAuditEntryPayload({
      action, actorUid: actor.uid, actorName: actor.name, actorRole: actor.role,
      targetType, targetId, targetLabel, source: "cloud_function", meta: { reason },
    });
    return { ref: db.collection("auditLogsByDay").doc(data.dayKey).collection("auditEntries").doc(), data };
  },
};
exports.savePermissionConfig = onCall({ ...PERMISSION_CONFIG_OPTIONS }, createSavePermissionConfigHandler({ ...permissionConfigDeps, HttpsError, normalizeRole }));
exports.expirePermissionGrants = onSchedule({ ...GRANT_EXPIRY_OPTIONS }, createExpirePermissionGrantsHandler(permissionConfigDeps));

// 刪除帳號站長後台（3a W2 dryRun、W4b confirm、卡 A cancel：執行中游標未到 step3_ready 可取消並照快照還原，顧問 §3.1761）：核心在 account-deletion-admin.js，這裡只接線；總開關 accountDeletionConfig/runtime 讀不到即關。
const { ACCOUNT_DELETION_ADMIN_OPTIONS, createAccountDeletionAdminHandler } = require("./account-deletion-admin");
// 刪除帳號本人 Callable 與每 15 分鐘排程推進（3a W3）：核心在 account-deletion-self.js／account-deletion-tick.js，這裡只接線。
const { ACCOUNT_DELETION_SELF_OPTIONS, createAccountDeletionSelfHandler } = require("./account-deletion-self");
// 送出申請 LINE 通知（§3.1886 第一點）：Callable 帶 LINE secret，直接推播給本人；開關 submitLineNoticeEnabled 預設開。
// 審查帳號示範回應（§3.1740 第 8 點、§3.1924、§3.2002 護欄 a）：以匯出名查 REVIEWER_DENYLIST，審查帳號所有 action 一律回 { reviewerDemo: true }，handler 不執行。
exports.accountDeletionSelf = onCall.named("accountDeletionSelf", { ...ACCOUNT_DELETION_SELF_OPTIONS, secrets: [LINE_CHANNEL_ACCESS_TOKEN] }, createAccountDeletionSelfHandler({ db, FieldValue, FieldPath, HttpsError, logger, now: () => Date.now(), randomBytes: crypto.randomBytes, randomInt: crypto.randomInt, getMessagingApi, getChannelAccessToken: () => LINE_CHANNEL_ACCESS_TOKEN.value() }));
const { ACCOUNT_DELETION_TICK_OPTIONS, createAccountDeletionTickHandler } = require("./account-deletion-tick");
// 接線第 ① 批（§3.1805）：注入 getFirestore，站長提醒信（白名單在 asia-main）才會啟動。
// 組裝批（§3.1805、§3.1818、§3.1822）：步驟 ③ 以後的處理函式一次組裝（_residual_scan、_auth 各自單獨掛），完成終結器一定注入 LINE 完成通知（是否推播由開關決定，預設關），tick 帶 LINE secret。
// 取消未來報名走共用取消核心 cancelEventRegistrationsForAccountDeletion（遞補照常）。處理函式第一次執行步驟 ③ 才載入（account-deletion-wiring.js）。
const { createAccountDeletionPhaseHandlers, createAccountDeletionCompletionFinalizer } = require("./account-deletion-wiring");
const accountDeletionPhaseHandlers = createAccountDeletionPhaseHandlers({ getSigninKey: getAppleSigninKey, getKeyring: getLoginKeyring, fetchImpl: fetchForAppLogin, db, FieldValue, FieldPath, Timestamp, now: () => Date.now(), logger, getFirestore, getStorage: getStorageAdmin, authAdmin, cancelRegistrationsForEvent: cancelEventRegistrationsForAccountDeletion, writeAudit: writeAuditEntryInternal, formatTime: (ms) => formatOperationLogTime(new Date(ms)) });
const accountDeletionCompletionFinalizer = createAccountDeletionCompletionFinalizer({ db, FieldValue, Timestamp, now: () => Date.now(), logger, getFirestore, getMessagingApi, getChannelAccessToken: () => LINE_CHANNEL_ACCESS_TOKEN.value() });
exports.accountDeletionTick = onSchedule({ ...ACCOUNT_DELETION_TICK_OPTIONS, secrets: [LINE_CHANNEL_ACCESS_TOKEN, LOGIN_KEYRING, APPLE_SIGNIN_KEY] }, createAccountDeletionTickHandler({ db, FieldPath, FieldValue, authAdmin, logger, now: () => Date.now(), getFirestore, phaseHandlers: accountDeletionPhaseHandlers, completionFinalizer: accountDeletionCompletionFinalizer }));
exports.accountDeletionAdmin = onCall({ ...ACCOUNT_DELETION_ADMIN_OPTIONS }, createAccountDeletionAdminHandler({ db, FieldPath, FieldValue, HttpsError, logger, getStorage: getStorageAdmin, getAuth: () => authAdmin, getCallerRole: getCallerRoleWithFallback, getUserRole: getUserRoleFromFirestore, getFirestore, writeAudit: writeAuditEntryInternal }));
// 刪除完成查詢（免登入、唯讀，§3.2215 Q8）：預設包裝，未登入可呼叫，審查帳號比照一般會員；不綁密鑰。
const { ACCOUNT_DELETION_STATUS_LOOKUP_OPTIONS, createAccountDeletionStatusLookupHandler } = require("./account-deletion-status-lookup");
exports.accountDeletionStatusLookup = onCall({ ...ACCOUNT_DELETION_STATUS_LOOKUP_OPTIONS }, createAccountDeletionStatusLookupHandler({ db, HttpsError, logger, now: () => Date.now() }));

Object.assign(exports, createSportsApiProScoreboardExports({
  db,
  FieldValue,
  Timestamp,
  onCall,
  onSchedule,
  HttpsError,
  defineSecret,
  getCallerAccessContext,
}));

Object.assign(exports, createUserAttendanceStatsExports({
  db,
  FieldValue,
  Timestamp,
  onDocumentWritten,
  onSchedule,
  backfillLateCancelMarks,
}));

exports.submitContactMessage = createSubmitContactMessageCallable({
  onCall,
  HttpsError,
  db,
  FieldValue,
  getCallerRoleWithFallback,
  findUserDocByUidOrLineUserId,
  getLineRecipientUidFromUserDoc,
  isStaffRole: (role) => notificationGuards.isStaffRole(role),
});

// 3c 檢舉：預設全拒的 onCall（審查帳號不執行）；只通知 super_admin 站內信，不推 LINE。
exports.submitReport = createSubmitReportCallable({
  onCall,
  HttpsError,
  db,
  FieldValue,
  Timestamp,
  logger,
  pmBuildConversationId,
});

// 3c 後台檢舉：權限碼 admin.reports.entry／admin.reports.resolve；預設只有 super_admin（站長 S3），不進預設規則與個別授權。
const moderationAdminDeps = {
  db,
  HttpsError,
  FieldValue,
  Timestamp,
  logger,
  getCallerAccessContext,
  writeAuditEntry,
};
exports.listReports = createListReportsCallable({ onCall, ...moderationAdminDeps });
exports.resolveReport = createResolveReportCallable({ onCall, ...moderationAdminDeps });
exports.resetReportedProfile = createResetReportedProfileCallable({
  onCall, ...moderationAdminDeps, getStorageAdmin, builtinLevels: ROLE_LEVELS,
});
const contentFilterAdminDeps = { db, HttpsError, FieldValue, logger, getCallerAccessContext, writeAuditEntry };
exports.saveModerationWords = createSaveModerationWordsCallable({ onCall, ...contentFilterAdminDeps });
exports.restoreModeratedContent = createRestoreModeratedContentCallable({ onCall, ...contentFilterAdminDeps });
exports.checkPublicText = createCheckPublicTextCallable({ onCall, HttpsError, logger, contentGate, source: contentFilterSource });

// LINE 登入交接：瀏覽器暫存授權碼，主畫面 App 憑密鑰取回。
exports.lineLoginHandoff = createLineLoginHandoffCallable({
  onCall: onCall.authIndependentFor("lineLoginHandoff"),
  HttpsError,
  db,
  isLocalRequest: isLocalDevelopmentCreateCustomTokenRequest,
  logger,
});

// iPhone App 登入：三支都不讀呼叫者身分，和網站的 createCustomToken 分開。
exports.issueLoginNonce = onCall.authIndependent("issueLoginNonce",
  { ...ISSUE_LOGIN_NONCE_OPTIONS, secrets: [LOGIN_KEYRING] },
  createIssueLoginNonceHandler({
    HttpsError,
    db,
    getKeyring: getLoginKeyring,
    isLocalRequest: isLocalDevelopmentCreateCustomTokenRequest,
    logger,
  }),
);

exports.createLineAppCustomToken = onCall.authIndependent("createLineAppCustomToken",
  { ...APP_LOGIN_OPTIONS, secrets: [LOGIN_KEYRING] },
  createLineAppCustomTokenHandler({
    HttpsError,
    db,
    authAdmin,
    getKeyring: getLoginKeyring,
    isLocalRequest: isLocalDevelopmentCreateCustomTokenRequest,
    recordConsent: iosAppConsent.recordConsent,
    ensureAuthUser,
    findUserDocForLogin,
    syncLineDisplayName,
    fetchImpl: fetchForAppLogin,
    logger,
  }),
);

exports.createAppleCustomToken = onCall.authIndependent("createAppleCustomToken",
  { ...APP_LOGIN_OPTIONS, secrets: [LOGIN_KEYRING, APPLE_SIGNIN_KEY] },
  createAppleCustomTokenHandler({
    HttpsError,
    db,
    FieldValue,
    authAdmin,
    getKeyring: getLoginKeyring,
    getSigninKey: getAppleSigninKey,
    isLocalRequest: isLocalDevelopmentCreateCustomTokenRequest,
    recordConsent: iosAppConsent.recordConsent,
    ensureAuthUser,
    normalizeRole,
    fetchImpl: fetchForAppLogin,
    logger,
  }),
);

const { createOpsRollupExports } = require("./ops-daily-rollup");
const { checkUsageStall, createUsageRollupExports } = require("./usage-rollup");
Object.assign(exports, createOpsRollupExports({
  db,
  Timestamp,
  onSchedule,
  beforeDaily: () => checkUsageStall({ db, FieldValue }),
}));

// 使用次數統計。正式收集端點 usageBatch 與 usage-config.js 的 USAGE_START_DATE 要一起開或關。
Object.assign(exports, createUsageRollupExports({ db, FieldValue, Timestamp, onSchedule }));
const { createUsageBatchExports } = require("./usage-collect");
Object.assign(exports, createUsageBatchExports({ db, FieldValue, Timestamp, onRequest, targets: ["usageBatch", "usageBatchStg"] }));

// G4 賽事俱樂部鏡像（顧問 §3.372 方案 a）：主站 teams 代表 → asia-main cpClubs；獨立新函式，不碰 onTeamUpdate／watchUsersChanges。
const { createCpClubMirrorExports } = require("./cp-club-mirror");
Object.assign(exports, createCpClubMirrorExports({
  onDocumentWritten,
  db,
  getFirestore,
  FieldValue,
  logger,
}));

// 俱樂部最高職位鏡像（站長 12-11 選乙）：teams 職位 → users.clubRoleTop，只給前端以最高身分顯示；獨立新函式，不碰 onTeamUpdate。
const { createClubRoleTopMirrorExports } = require("./club-role-top-mirror");
Object.assign(exports, createClubRoleTopMirrorExports({
  onDocumentWritten,
  db,
  FieldValue,
  logger,
  findUserDocId: async (uid) => (await findUserDocByUidOrLineUserId(uid))?.docId || null,
}));

// 俱樂部賽事數據（計畫書 v2.1 §3.8）：主站刪帳號 → asia-main 投影標記，公開投影立刻拿掉這個人（只聽刪除事件）。
const { createClubCompStatsMarkExports } = require("./club-comp-stats-marks");
Object.assign(exports, createClubCompStatsMarkExports({
  onDocumentDeleted,
  db,
  getFirestore,
  FieldValue,
  logger,
}));

// CP-PO-01 檢舉通知 relay：asia-main cpOutbox → 管理員站內信＋（featureFlags.cpReportLineEnabled === true 時）官方帳號推播
const { createCpOutboxRelayExports } = require("./cp-outbox-relay");
Object.assign(exports, createCpOutboxRelayExports({
  onDocumentCreated,
  db,
  getFirestore,
  FieldValue,
  logger,
  getLineRecipientUidFromUserDoc,
}));

// 首頁站內搜尋索引（home-search 計畫 §2.1）：events／teams／asia-main competitions → searchIndex/public；增量三支＋每日 04:30 對帳
const { createSearchIndexExports } = require("./search-index");
Object.assign(exports, createSearchIndexExports({
  onDocumentWritten,
  onSchedule,
  db,
  getFirestore,
  FieldValue,
  logger,
}));

// 網頁推播 W2-B：訂閱註冊／退訂兩支 Callable（不持秘密，只寫 webPushSubscriptions 與註冊計數；uid 取 request.auth.uid）
const { WEB_PUSH_CALLABLE_OPTIONS } = require("./web-push-config");
const { createWebPushSubscriptionHandlers } = require("./web-push-subscription");
const webPushSubscriptionHandlers = createWebPushSubscriptionHandlers({ db, FieldValue, HttpsError, logger });
exports.registerWebPushSubscription = onCall({ ...WEB_PUSH_CALLABLE_OPTIONS }, webPushSubscriptionHandlers.register);
exports.unregisterWebPushSubscription = onCall({ ...WEB_PUSH_CALLABLE_OPTIONS }, webPushSubscriptionHandlers.unregister);

// 運動喜好（計畫書 §5.2）：只收 addSports／removeSport／removeSports／newEventNotify／promptSeen；uid 取 request.auth.uid；Admin SDK 寫 users，不改 Rules
const { createSaveSportPrefsHandler } = require("./sport-prefs");
exports.saveSportPrefs = onCall({ ...WEB_PUSH_CALLABLE_OPTIONS }, createSaveSportPrefsHandler({ db, FieldValue, HttpsError, logger }));

// 每日新活動通知（計畫書 §6.1、§6.2）：觸發器只寫 newEventPending；排程每 15 分鐘展開入列 webPushQueue（不持秘密、不呼叫 LINE）
const {
  NEW_EVENT_TRIGGER_OPTIONS, NEW_EVENT_DISPATCH_OPTIONS,
  createQueueNewEventNoticeHandler, createDispatchNewEventNoticesHandler,
} = require("./new-event-notify");
exports.queueNewEventNotice = onDocumentCreated({ ...NEW_EVENT_TRIGGER_OPTIONS }, createQueueNewEventNoticeHandler({ db, FieldValue, logger }));
exports.dispatchNewEventNotices = onSchedule({ ...NEW_EVENT_DISPATCH_OPTIONS }, createDispatchNewEventNoticesHandler({ db, FieldValue, logger }));

// 每日新活動的站內信合併通知（站長 2026-12-14）：每晚 23:05 把當天的新活動推播佇列依收件人合併成一封站內信，推播故障也收得到
const { NEW_EVENT_INBOX_DIGEST_OPTIONS, createNewEventInboxDigestHandler } = require("./new-event-inbox-digest");
exports.dispatchNewEventInboxDigest = onSchedule({ ...NEW_EVENT_INBOX_DIGEST_OPTIONS }, createNewEventInboxDigestHandler({ db, FieldValue, logger }));

{
  const { INBOX_PUSH_TRIGGER_OPTIONS, createPushInboxMessageHandler } = require("./inbox-push");
  const {
    PM_PRIVATE_TRIGGER_OPTIONS, PM_GROUP_TRIGGER_OPTIONS,
    createPushPrivateMessageHandler, createPushGroupMessageHandler,
  } = require("./pm-push");
  const { isUsableIosPushDevice } = require("./ios-push-device");

  exports.pushInboxMessage = onDocumentCreated(
    { ...INBOX_PUSH_TRIGGER_OPTIONS },
    createPushInboxMessageHandler({ db, FieldValue, logger, isUsableIosPushDevice })
  );
  exports.pushPrivateMessage = onDocumentCreated(
    { ...PM_PRIVATE_TRIGGER_OPTIONS },
    createPushPrivateMessageHandler({ db, FieldValue, logger, isUsableIosPushDevice })
  );
  exports.pushGroupMessage = onDocumentCreated(
    { ...PM_GROUP_TRIGGER_OPTIONS },
    createPushGroupMessageHandler({ db, FieldValue, logger, isUsableIosPushDevice })
  );
}

// 後台「推播通知設定」：推播總開關的唯讀狀態
{
  const { PUSH_STATUS_OPTIONS, createGetPushStatusHandler } = require("./push-status");
  exports.getPushStatus = onCall({ ...PUSH_STATUS_OPTIONS }, createGetPushStatusHandler({ db, HttpsError, getCallerAccessContext, logger }));
}

// 網頁推播 W2-B：佇列 onCreate 發送函式（顧問 §3.641 Q1）；唯一持有 VAPID 私鑰，web-push 在處理器內 lazy require
const { createSendWebPushFromQueueHandler } = require("./web-push-sender");
exports.sendWebPushFromQueue = onDocumentCreated(
  {
    document: "webPushQueue/{queueId}",
    region: "asia-east1",
    secrets: [WEB_PUSH_VAPID_PRIVATE_KEY],
    minInstances: 0,
    maxInstances: 3,
    timeoutSeconds: 60,
    memory: "256MiB",
    retry: false,
  },
  createSendWebPushFromQueueHandler({
    db,
    FieldValue,
    logger,
    getPrivateKey: () => WEB_PUSH_VAPID_PRIVATE_KEY.value(),
  })
);

// iPhone App 推播發送：全專案只有這支綁 APNS_AUTH_KEY。
// secrets 刻意用文字名稱、不用 defineSecret：部署別的函式時部署工具才不會要求這把金鑰。
const { createSendIosPushFromQueueHandler } = require("./ios-push-sender");
exports.sendIosPushFromQueue = onDocumentCreated(
  {
    document: "iosPushQueue/{queueId}",
    region: "asia-east1",
    secrets: ["APNS_AUTH_KEY"],
    minInstances: 0,
    maxInstances: 2,
    cpu: 1,
    concurrency: 20,
    timeoutSeconds: 60,
    memory: "256MiB",
    retry: false,
  },
  createSendIosPushFromQueueHandler({
    db,
    FieldValue,
    logger,
    getKeyText: () => process.env.APNS_AUTH_KEY,
  })
);
