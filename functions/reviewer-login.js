"use strict";

// 3b 審查專用登入 issueReviewerToken。順序沿用 QA 已審過的 issueQaTestToken。
// - handler 不讀呼叫者的登入身分（request 的 auth 欄位）：審查憑證過期後仍要能重新登入（接線時用「與登入身分無關」的包裝）。
// - 不記錄 request.data；log 只放 reasonCode 與 ipHash。
// - App Check：未使用（與主庫其他 Callable 一致，index.js 沒有任何 enforceAppCheck 設定）。
const {
  REVIEWER_PUBLIC_ERROR_CODE,
  REVIEWER_PUBLIC_ERROR_MESSAGE,
  REVIEWER_THROTTLED_ERROR_CODE,
  REVIEWER_THROTTLED_MESSAGE,
  REVIEWER_CONFIG_COLLECTION,
  REVIEWER_CONFIG_DOC_ID,
  REVIEWER_THROTTLE_COLLECTION,
  REVIEWER_GLOBAL_DOC_ID,
  REVIEWER_INPUT_PASSWORD_MAX_LENGTH,
  REVIEWER_CLIENT_IP_XFF_FROM_RIGHT,
  REVIEWER_RESERVATION_TTL_MS,
  REVIEWER_THROTTLE_TTL_MS,
  REVIEWER_DAILY_DOC_TTL_MS,
  REVIEWER_DAILY_SUCCESS_LIMIT,
  REVIEWER_ROLE,
  REVIEWER_DISPLAY_NAME,
  isReviewerUid,
  parseReviewerSecret,
  matchReviewerCredential,
  normalizeReviewerConfig,
  resolveReviewerAccount,
  checkReviewerInvariants,
  computeReviewerExpiresAt,
  buildReviewerTokenClaims,
  buildReviewerAuthClaims,
  reviewerDayKey,
  resolveQaClientIp,
  hashQaIp,
} = require("./reviewer-login-core");
const { QA_AGENT_ID_RE } = require("./qa-test-mode-core");

const REVIEWER_CALLABLE_OPTIONS = Object.freeze({
  region: "asia-east1",
  timeoutSeconds: 15,
  minInstances: 0,
  maxInstances: 2,
});

// 計入每 IP 失敗次數的原因（帳密類）。不變量、每日上限、內部錯誤不計。
const FAILURE_REASONS = new Set([
  "reviewer_credential_mismatch",
  "reviewer_password_expired",
  "reviewer_account_unavailable",
]);

const GLOBAL_ALERT_MARK = "[reviewerLogin] global_failure_alert";
const INVARIANT_ALERT_MARK = "[reviewerLogin] invariant_alert";
const DAILY_LIMIT_ALERT_MARK = "[reviewerLogin] daily_limit_alert";

function isPlainObject(value) {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function safeCount(data) {
  return Number.isSafeInteger(data.count) && data.count >= 0 ? data.count : 0;
}

function inWindow(data, windowSec, time) {
  return Number.isFinite(data.windowStartMs) && time - data.windowStartMs < windowSec * 1000;
}

function cycleState(data, time) {
  if (Number.isFinite(data.lockedUntilMs) && data.lockedUntilMs > 0 && data.lockedUntilMs <= time) {
    return { ...data, count: 0, windowStartMs: time, lockedUntilMs: 0 };
  }
  return data;
}

function activeReservations(data, time) {
  return Array.isArray(data.reservations)
    ? data.reservations.filter((item) => Number.isFinite(item) && item > time)
    : [];
}

function createIssueReviewerTokenHandler({
  HttpsError, db, authAdmin, secret, writeAuditEntry, writeDedupedAuditEntry,
  logger = console,
  now = () => Date.now(),
}) {
  return async (request) => {
    let ipHash = "";
    let config;
    let nowMs;
    let matchedAgentId;
    let deniedError;
    let reservationToken;
    let ipRef = null;
    let settlementStarted = false;

    function safeLog(level, ...args) {
      try {
        const fn = logger && logger[level];
        if (typeof fn === "function") fn.apply(logger, args);
      } catch {
        // 記錄器故障不改變結果。
      }
    }

    function log(reasonCode) {
      safeLog("warn", "[issueReviewerToken] denied", { reasonCode, ipHash });
    }

    function alert(mark, reasonCode) {
      safeLog("error", mark, { reasonCode, ipHash });
    }

    // setCustomUserClaims 對尚未存在的 Auth 使用者會丟 auth/user-not-found；第一次登入時先建（只帶 uid），
    // 再寫標記。同時兩筆都建時另一筆會遇到 auth/uid-already-exists，照樣接著寫標記。
    async function applyReviewerAuthClaims(uid) {
      try {
        await authAdmin.setCustomUserClaims(uid, buildReviewerAuthClaims());
        return;
      } catch (error) {
        if (!error || error.code !== "auth/user-not-found") throw error;
      }
      try {
        await authAdmin.createUser({ uid });
      } catch (error) {
        if (!error || error.code !== "auth/uid-already-exists") throw error;
      }
      await authAdmin.setCustomUserClaims(uid, buildReviewerAuthClaims());
    }

    async function reserveAttempt() {
      const ipKey = ipHash || "none";
      const ref = db.collection(REVIEWER_THROTTLE_COLLECTION).doc(`ip_${ipKey}`);
      const limits = config.throttle.perIp;
      const result = await db.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(ref);
        const raw = snapshot.exists ? snapshot.data() : null;
        const txNowMs = now();
        if (!Number.isFinite(txNowMs)) throw new Error("Invalid clock");
        const state = cycleState(isPlainObject(raw) ? raw : {}, txNowMs);
        if (state.lockedUntilMs > txNowMs) return { throttled: true };
        const valid = inWindow(state, limits.windowSec, txNowMs);
        const count = valid ? safeCount(state) : 0;
        const reservations = activeReservations(state, txNowMs);
        if (count + reservations.length >= limits.maxFailures) return { throttled: true };
        const token = txNowMs + REVIEWER_RESERVATION_TTL_MS;
        transaction.set(ref, {
          count,
          windowStartMs: valid ? state.windowStartMs : txNowMs,
          lockedUntilMs: Number.isFinite(state.lockedUntilMs) ? state.lockedUntilMs : 0,
          reservations: [...reservations, token],
          updatedAtMs: txNowMs,
          expiresAt: new Date(txNowMs + REVIEWER_THROTTLE_TTL_MS),
        });
        return { throttled: false, token };
      });
      if (!result.throttled) {
        ipRef = ref;
        reservationToken = result.token;
      }
      return result;
    }

    async function settleIp(outcome) {
      if (!ipRef || reservationToken === undefined) return;
      const limits = config.throttle.perIp;
      await db.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(ipRef);
        const raw = snapshot.exists ? snapshot.data() : null;
        const settledAtMs = now();
        if (!Number.isFinite(settledAtMs)) throw new Error("Invalid clock");
        const state = cycleState(isPlainObject(raw) ? raw : {}, settledAtMs);
        const reservations = Array.isArray(state.reservations) ? [...state.reservations] : [];
        const index = reservations.indexOf(reservationToken);
        if (index !== -1) reservations.splice(index, 1);
        const patch = {
          reservations: reservations.filter((item) => Number.isFinite(item) && item > settledAtMs),
        };
        if (outcome === "failure" && !(state.lockedUntilMs > settledAtMs)) {
          const valid = inWindow(state, limits.windowSec, settledAtMs);
          const previous = valid ? safeCount(state) : 0;
          patch.count = Math.min(previous + 1, Number.MAX_SAFE_INTEGER);
          patch.windowStartMs = valid ? state.windowStartMs : settledAtMs;
          patch.lockedUntilMs = patch.count >= limits.maxFailures
            ? settledAtMs + limits.lockSec * 1000 : 0;
          patch.updatedAtMs = settledAtMs;
          patch.expiresAt = new Date(settledAtMs + REVIEWER_THROTTLE_TTL_MS);
        }
        transaction.set(ipRef, patch, { merge: true });
      });
    }

    // 全域：只計數與告警，不鎖任何人。
    async function countGlobalFailure() {
      const ref = db.collection(REVIEWER_THROTTLE_COLLECTION).doc(REVIEWER_GLOBAL_DOC_ID);
      const limits = config.throttle.globalAlert;
      const shouldAlert = await db.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(ref);
        const raw = snapshot.exists ? snapshot.data() : null;
        const data = isPlainObject(raw) ? raw : {};
        const txNowMs = now();
        if (!Number.isFinite(txNowMs)) throw new Error("Invalid clock");
        const valid = inWindow(data, limits.windowSec, txNowMs);
        const windowStartMs = valid ? data.windowStartMs : txNowMs;
        const count = (valid ? safeCount(data) : 0) + 1;
        const alreadyAlerted = valid && data.alertedWindowStartMs === windowStartMs;
        const fire = count >= limits.maxFailures && !alreadyAlerted;
        transaction.set(ref, {
          count,
          windowStartMs,
          alertedWindowStartMs: fire ? windowStartMs
            : (valid && Number.isFinite(data.alertedWindowStartMs) ? data.alertedWindowStartMs : 0),
          updatedAtMs: txNowMs,
          expiresAt: new Date(txNowMs + REVIEWER_THROTTLE_TTL_MS),
        });
        return fire;
      });
      if (shouldAlert) alert(GLOBAL_ALERT_MARK, "reviewer_global_failures");
    }

    async function settleAttempt(outcome) {
      if (settlementStarted) return;
      settlementStarted = true;
      try {
        await settleIp(outcome);
      } catch {
        log("reviewer_throttle_write_failed");
      }
      if (outcome === "failure" && config) {
        try {
          await countGlobalFailure();
        } catch {
          log("reviewer_global_count_failed");
        }
      }
    }

    async function deny(reasonCode, { throttled = false } = {}) {
      await settleAttempt(FAILURE_REASONS.has(reasonCode) ? "failure" : "neutral");
      const meta = { reasonCode, ipHash };
      if (matchedAgentId !== undefined) meta.reviewerAgentId = matchedAgentId;
      try {
        await writeDedupedAuditEntry({
          action: "login_failure",
          actorRole: "user",
          targetType: "system",
          targetLabel: "Reviewer login",
          result: "failure",
          source: "cloud_function",
          meta,
        }, `reviewer_${reasonCode}_${ipHash || "noip"}`);
      } catch {
        log("reviewer_failure_audit_failed");
      }
      log(reasonCode);
      deniedError = throttled
        ? new HttpsError(REVIEWER_THROTTLED_ERROR_CODE, REVIEWER_THROTTLED_MESSAGE)
        : new HttpsError(REVIEWER_PUBLIC_ERROR_CODE, REVIEWER_PUBLIC_ERROR_MESSAGE);
      throw deniedError;
    }

    try {
      ipHash = hashQaIp(resolveQaClientIp(request?.rawRequest));
      nowMs = now();
      const data = request?.data;
      if (!isPlainObject(data) ||
          typeof data.agentId !== "string" || !QA_AGENT_ID_RE.test(data.agentId) ||
          typeof data.password !== "string" || data.password.length < 1 ||
          data.password.length > REVIEWER_INPUT_PASSWORD_MAX_LENGTH) {
        return await deny("reviewer_bad_request");
      }
      if (!Number.isFinite(nowMs)) return await deny("reviewer_clock_invalid");

      try {
        const snapshot = await db.collection(REVIEWER_CONFIG_COLLECTION)
          .doc(REVIEWER_CONFIG_DOC_ID).get();
        config = normalizeReviewerConfig(snapshot.exists ? snapshot.data() : null);
      } catch {
        return await deny("reviewer_config_read_failed");
      }
      if (config.demoHostUidConfigured === true) {
        alert(INVARIANT_ALERT_MARK, "reviewer_demo_host_uid_configured");
        return await deny("reviewer_demo_host_uid_configured");
      }
      if (config.clientIpXffFromRight !== REVIEWER_CLIENT_IP_XFF_FROM_RIGHT) {
        ipHash = hashQaIp(resolveQaClientIp(request?.rawRequest, {
          xffFromRight: config.clientIpXffFromRight,
        }));
      }
      if (config.enabled !== true) return await deny("reviewer_disabled");

      let reservation;
      try {
        reservation = await reserveAttempt();
      } catch {
        return await deny("reviewer_throttle_read_failed");
      }
      if (reservation.throttled) return await deny("reviewer_throttled", { throttled: true });

      // 每日成功上限：在比對密碼之前先看（顧問 §3.1743 (a)），已滿時密碼對錯回應完全相同。
      // 一律讀輸入帳號名的當日文件（不論帳號是否存在都讀一次），不因帳號存在與否產生讀取差異。
      // 簽發前仍以交易原子遞增再擋一次（防同時多筆）。
      try {
        const preAccount = Object.prototype.hasOwnProperty.call(config.accounts, data.agentId)
          ? config.accounts[data.agentId] : null;
        const preLimit = preAccount ? preAccount.dailySuccessLimit : REVIEWER_DAILY_SUCCESS_LIMIT;
        const preSnap = await db.collection(REVIEWER_THROTTLE_COLLECTION)
          .doc(`daily_${data.agentId}_${reviewerDayKey(nowMs)}`).get();
        const preRaw = preSnap.exists ? preSnap.data() : null;
        if (isPlainObject(preRaw) && safeCount(preRaw) >= preLimit) {
          // 同一天同一帳號只告警一次：讀到已告警就直接拒絕，不再進交易。
          if (preRaw.alerted !== true) {
            const preRef = db.collection(REVIEWER_THROTTLE_COLLECTION)
              .doc(`daily_${data.agentId}_${reviewerDayKey(nowMs)}`);
            // 告警旗標寫入失敗只略過告警，不改變對外回應（只能是兩種錯誤碼之一）。
            const shouldAlert = await db.runTransaction(async (transaction) => {
              const snap2 = await transaction.get(preRef);
              const raw2 = snap2.exists ? snap2.data() : null;
              if (isPlainObject(raw2) && raw2.alerted === true) return false;
              const txNowMs = now();
              transaction.set(preRef, {
                alerted: true,
                alertedAtMs: txNowMs,
                updatedAtMs: txNowMs,
                expiresAt: new Date(txNowMs + REVIEWER_DAILY_DOC_TTL_MS),
              }, { merge: true });
              return true;
            }).catch(() => false);
            if (shouldAlert) alert(DAILY_LIMIT_ALERT_MARK, "reviewer_daily_limit");
          }
          return await deny("reviewer_daily_limit");
        }
      } catch (error) {
        if (error === deniedError) throw error;
        return await deny("reviewer_daily_count_failed");
      }

      let rawSecret;
      try {
        rawSecret = secret.value();
      } catch {
        rawSecret = undefined;
      }
      const parsed = parseReviewerSecret(rawSecret, { nowMs });
      // Secret 缺值、或任何一筆不合格（含少於 16 字元）：整個通道視為關閉（fail-closed，顧問 §3.1743 (b)）。
      // log 只記「設定不合格」，不記長度、筆數或任何內容；對外與一般失敗同碼同訊息。
      if (parsed.invalidCount > 0 || parsed.entries.length === 0) {
        return await deny("reviewer_secret_config_invalid");
      }

      const entry = matchReviewerCredential(parsed.entries, data.agentId, data.password);
      if (!entry) return await deny("reviewer_credential_mismatch");
      matchedAgentId = entry.agentId;
      if (entry.expiresAtMs <= nowMs) return await deny("reviewer_password_expired");

      const account = resolveReviewerAccount(config, entry.agentId);
      if (!account) return await deny("reviewer_account_unavailable");
      const uid = account.uid;

      let snaps;
      try {
        snaps = await db.getAll(
          db.collection("users").doc(uid),
          db.collection("rolePermissions").doc(REVIEWER_ROLE),
          db.collection("customRoles").doc(REVIEWER_ROLE),
          db.collection("userPermissionGrants").doc(uid),
        );
      } catch {
        return await deny("reviewer_invariant_read_failed");
      }
      const invariant = checkReviewerInvariants({
        uid,
        userSnap: snaps?.[0],
        rolePermissionsSnap: snaps?.[1],
        customRoleSnap: snaps?.[2],
        grantSnap: snaps?.[3],
      });
      if (!invariant.ok) {
        alert(INVARIANT_ALERT_MARK, invariant.reasonCode);
        return await deny(invariant.reasonCode);
      }

      let daily;
      try {
        const dailyRef = db.collection(REVIEWER_THROTTLE_COLLECTION)
          .doc(`daily_${entry.agentId}_${reviewerDayKey(nowMs)}`);
        daily = await db.runTransaction(async (transaction) => {
          const snapshot = await transaction.get(dailyRef);
          const raw = snapshot.exists ? snapshot.data() : null;
          const count = isPlainObject(raw) ? safeCount(raw) : 0;
          const txNowMs = now();
          if (count >= account.dailySuccessLimit) {
            if (isPlainObject(raw) && raw.alerted === true) {
              return { limited: true, shouldAlert: false };
            }
            transaction.set(dailyRef, {
              alerted: true,
              alertedAtMs: txNowMs,
              updatedAtMs: txNowMs,
              expiresAt: new Date(txNowMs + REVIEWER_DAILY_DOC_TTL_MS),
            }, { merge: true });
            return { limited: true, shouldAlert: true };
          }
          transaction.set(dailyRef, {
            count: count + 1,
            updatedAtMs: txNowMs,
            expiresAt: new Date(txNowMs + REVIEWER_DAILY_DOC_TTL_MS),
          });
          return { limited: false };
        });
      } catch {
        return await deny("reviewer_daily_count_failed");
      }
      if (daily.limited) {
        if (daily.shouldAlert) alert(DAILY_LIMIT_ALERT_MARK, "reviewer_daily_limit");
        return await deny("reviewer_daily_limit");
      }

      // 簽發邊界再檢查一次保留區：009x 以外的 uid 一律不簽。
      if (!isReviewerUid(uid)) return await deny("reviewer_uid_out_of_range");
      const reviewerExpiresAt = computeReviewerExpiresAt({
        nowMs, sessionCapHours: config.sessionCapHours, entryExpiresAtMs: entry.expiresAtMs,
      });
      if (!(reviewerExpiresAt > nowMs)) return await deny("reviewer_password_expired");

      try {
        await applyReviewerAuthClaims(uid);
      } catch {
        return await deny("reviewer_claims_write_failed");
      }

      let customToken;
      try {
        customToken = await authAdmin.createCustomToken(
          uid, buildReviewerTokenClaims({ expiresAtMs: reviewerExpiresAt, agentId: entry.agentId })
        );
      } catch {
        return await deny("reviewer_token_sign_failed");
      }
      if (typeof customToken !== "string" || !customToken) {
        return await deny("reviewer_token_sign_failed");
      }

      try {
        await writeAuditEntry({
          action: "login_success",
          actorUid: uid,
          actorName: REVIEWER_DISPLAY_NAME,
          actorRole: REVIEWER_ROLE,
          targetType: "system",
          targetLabel: "Reviewer login",
          result: "success",
          source: "cloud_function",
          meta: { reasonCode: "reviewer_success", reviewerAgentId: entry.agentId, ipHash },
        });
      } catch {
        return await deny("reviewer_success_audit_failed");
      }
      await settleAttempt("success");
      return { customToken, reviewerExpiresAt };
    } catch (error) {
      if (error === deniedError) throw error;
      return await deny("reviewer_internal_error");
    }
  };
}

// onCall 由呼叫端注入；接線時請傳入「與登入身分無關」的包裝（見 B2）。
function createIssueReviewerTokenCallable({ onCall, secret, ...dependencies }) {
  if (typeof onCall !== "function") throw new TypeError("onCall is required");
  if (!secret || typeof secret.value !== "function") {
    throw new TypeError("secret is required");
  }
  return onCall(
    { ...REVIEWER_CALLABLE_OPTIONS, secrets: [secret] },
    createIssueReviewerTokenHandler({ ...dependencies, secret }),
  );
}

module.exports = {
  REVIEWER_CALLABLE_OPTIONS,
  GLOBAL_ALERT_MARK,
  INVARIANT_ALERT_MARK,
  DAILY_LIMIT_ALERT_MARK,
  createIssueReviewerTokenHandler,
  createIssueReviewerTokenCallable,
};
