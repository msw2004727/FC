"use strict";

// Callable createAppleCustomToken：Apple 登入與建立 Apple 會員。
// 不收姓名、信箱、會員代號；不寫顯示名稱，也不寫 users 文件。

const crypto = require("crypto");
const { LoginError } = require("./login-errors");
const { verifyLoginNonceTicket, consumeLoginNonce } = require("./login-nonce");
const {
  createAppleKeyStore, verifyAppleIdentityToken, verifyAppleExchangedIdentityToken,
} = require("./apple-identity-token");
const { APPLE_APP_ID, parseAppleSigninKey, createAppleTokenClient } = require("./apple-token-client");
const { encryptRefreshToken } = require("./apple-refresh-token-crypto");
const { appleIdentityDocId, generateAppleMemberUid } = require("./apple-member-uid");
const { AUTH_SOURCES_COLLECTION, AUTH_SOURCE_APPLE, MEMBER_UID_RE } = require("./auth-source");
const { isDeletionRunning } = require("./ios-app-consent");
const {
  authErrorCode, asUpstream, createAppLoginHandler, issueMemberSession,
} = require("./login-session");

const APPLE_IDENTITIES_COLLECTION = "appleIdentities";
const APPLE_CONFIG_COLLECTION = "appleAuthConfig";
const FIELDS = Object.freeze(["identityToken", "authorizationCode", "ticket", "consentVersion", "createNew"]);
const STATES = Object.freeze(["pending", "active"]);
const MAX_IDENTITY_TOKEN_LENGTH = 8192;
const MAX_TICKET_LENGTH = 200;
const LOGIN_REVOKE_TIMEOUT_MS = 4000;
// 長度上限是我們自訂的；不含空白與控制字元。
const CODE_PATTERN = /^[^\s\u0000-\u001f\u007f-\u009f]{1,1024}$/;

function isText(value, maxLength) {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength;
}

function readIdentity(data) {
  if (!data || data.kind !== "primary" || !STATES.includes(data.state)
    || typeof data.uid !== "string" || !MEMBER_UID_RE.test(data.uid)) {
    throw new LoginError("identity_conflict");
  }
  return { uid: data.uid, state: data.state };
}

function createAppleCustomTokenHandler({
  HttpsError,
  db,
  FieldValue,
  authAdmin,
  getKeyring,
  getSigninKey,
  isLocalRequest,
  recordConsent,
  ensureAuthUser,
  normalizeRole,
  fetchImpl,
  logger = console,
  limiter,
  now = Date.now,
  randomBytes = crypto.randomBytes,
}) {
  if (!db || typeof db.runTransaction !== "function") throw new TypeError("Firestore is required");
  if (!FieldValue || typeof FieldValue.serverTimestamp !== "function") throw new TypeError("FieldValue is required");
  if (!authAdmin) throw new TypeError("authAdmin is required");
  for (const [name, value] of Object.entries({
    getKeyring, getSigninKey, recordConsent, ensureAuthUser, normalizeRole, fetchImpl,
  })) {
    if (typeof value !== "function") throw new TypeError(`${name} is required`);
  }

  const keyStore = createAppleKeyStore({ fetchImpl, now });

  // 紀錄只有固定代碼。
  function note(level, step, outcome) {
    try {
      logger[level]("[createAppleCustomToken]", { step, outcome });
    } catch (_) {
      /* 紀錄失敗不影響登入 */
    }
  }

  // 沒有設定、值不是 true、或讀取失敗都算關閉。
  async function assertAppleEnabled() {
    let enabled = false;
    try {
      const snapshot = await db.collection(APPLE_CONFIG_COLLECTION).doc("runtime").get();
      enabled = snapshot.exists === true && snapshot.data()?.enabled === true;
    } catch (_) {
      enabled = false;
    }
    if (!enabled) throw new LoginError("apple_disabled");
  }

  // 已啟用的會員：停用或帳號不存在都拒絕，不重建。
  async function assertActiveAccount(uid) {
    let record;
    try {
      record = await authAdmin.getUser(uid);
    } catch (error) {
      if (authErrorCode(error) === "auth/user-not-found") throw new LoginError("account_deleting");
      throw new LoginError("upstream_unavailable");
    }
    if (record.disabled === true) throw new LoginError("account_deleting");
  }

  async function createTokenClient() {
    let signinKey;
    try {
      signinKey = parseAppleSigninKey(await getSigninKey());
    } catch (_) {
      throw new LoginError("apple_config_invalid");
    }
    return createAppleTokenClient({ fetchImpl, signinKey, now });
  }

  // 同一筆交易內查 users、authSources，再查登入帳號；只有明確查無帳號才算沒被用。
  async function isUidTaken(tx, uid) {
    const [user, source] = await tx.getAll(
      db.collection("users").doc(uid),
      db.collection(AUTH_SOURCES_COLLECTION).doc(uid),
    );
    if (user.exists || source.exists) return true;
    try {
      await authAdmin.getUser(uid);
      return true;
    } catch (error) {
      if (authErrorCode(error) === "auth/user-not-found") return false;
      throw error;
    }
  }

  // 先全部讀完，再寫同意，最後才寫自己的（同意函式會先讀後寫）。
  async function saveIdentity(tx, { ref, createNew, encrypted, version }) {
    const snapshot = await tx.get(ref);
    const stamp = FieldValue.serverTimestamp();

    if (!snapshot.exists) {
      // 例如查對照之後帳號剛好刪完：沒有明確選擇或沒有新權杖就不建。
      if (createNew !== true || !encrypted) throw new LoginError("code_rejected");
      const uid = await generateAppleMemberUid({ randomBytes, isTaken: candidate => isUidTaken(tx, candidate) });
      await recordConsent(tx, { uid, version, via: "apple_login" });
      tx.create(ref, { uid, kind: "primary", state: "pending", ...encrypted, createdAt: stamp, updatedAt: stamp });
      tx.create(db.collection(AUTH_SOURCES_COLLECTION).doc(uid), { provider: AUTH_SOURCE_APPLE, createdAt: stamp });
      return { uid, state: "pending", role: "user", isApple: true };
    }

    const { uid, state } = readIdentity(snapshot.data());
    const [user, request, source] = await tx.getAll(
      db.collection("users").doc(uid),
      db.collection("accountDeletionRequests").doc(uid),
      db.collection(AUTH_SOURCES_COLLECTION).doc(uid),
    );
    const userData = user.exists ? user.data() || {} : {};
    if (isDeletionRunning(userData, request.exists ? request.data() || {} : null)) {
      throw new LoginError("account_deleting");
    }
    await recordConsent(tx, { uid, version, via: "apple_login" });
    if (encrypted) tx.update(ref, { ...encrypted, updatedAt: stamp, revokeFailures: FieldValue.delete() });
    return {
      uid,
      state,
      role: normalizeRole(userData.role),
      isApple: source.exists && source.data()?.provider === AUTH_SOURCE_APPLE,
    };
  }

  // 交易失敗時，只有確定這次換到的權杖沒有人用才撤銷。成敗都不改變回給 App 的錯誤。
  async function revokeUnsaved({ error, hadIdentity, ref, client, refreshToken }) {
    let unused = error instanceof LoginError && error.code === "account_deleting";
    if (!unused && !hadIdentity) {
      try {
        unused = (await ref.get()).exists === false;
      } catch (_) {
        unused = false;
      }
    }
    if (!unused) return;
    const revoked = await client.revoke(refreshToken, LOGIN_REVOKE_TIMEOUT_MS);
    note("warn", "cleanup", revoked ? "unsaved_token_revoked" : "unsaved_token_revoke_failed");
  }

  async function run(data, progress) {
    progress.step = "ticket";
    const keyring = await getKeyring();
    const { nonce } = verifyLoginNonceTicket({ ticket: data.ticket, purpose: "apple", keyring, nowMs: now() });

    progress.step = "config";
    await assertAppleEnabled();

    progress.step = "identity";
    const { sub } = await verifyAppleIdentityToken({
      identityToken: data.identityToken, audience: APPLE_APP_ID, expectedNonce: nonce,
      getKey: keyStore.getKey, nowMs: now(),
    });
    const identityDocId = appleIdentityDocId(sub);
    const ref = db.collection(APPLE_IDENTITIES_COLLECTION).doc(identityDocId);

    progress.step = "lookup";
    const found = await asUpstream(() => ref.get());
    const identity = found.exists ? readIdentity(found.data()) : null;
    // 票券沒用掉、零寫入、不換權杖，App 可以用同一份憑證再送一次。
    if (!identity && data.createNew !== true) return { needsChoice: true };

    progress.step = "consume";
    await consumeLoginNonce({ db, nonce, purpose: "apple", nowMs: now() });

    const isActive = identity?.state === "active";
    if (isActive) {
      progress.step = "auth_check";
      await assertActiveAccount(identity.uid);
    }

    progress.step = "exchange";
    let client = null;
    let refreshToken = null;
    try {
      client = await createTokenClient();
      const exchanged = await client.exchangeCode(data.authorizationCode);
      await verifyAppleExchangedIdentityToken({
        identityToken: exchanged.idToken, audience: APPLE_APP_ID, expectedSub: sub,
        getKey: keyStore.getKey, nowMs: now(),
      });
      refreshToken = exchanged.refreshToken;
    } catch (error) {
      // 換回的身分不符一律拒絕。其他失敗只有已啟用的會員可以照常登入。
      if (error instanceof LoginError && error.code === "identity_invalid") throw error;
      if (!isActive) throw error;
      const code = error instanceof LoginError ? error.code : "error";
      note(code === "apple_config_invalid" ? "error" : "warn", "exchange", code);
    }
    if (!isActive && !refreshToken) throw new LoginError("upstream_unavailable");

    progress.step = "save";
    let saved;
    try {
      const encrypted = refreshToken
        ? encryptRefreshToken({ refreshToken, identityDocId, keyring, randomBytes })
        : null;
      saved = await asUpstream(() => db.runTransaction(tx => saveIdentity(tx, {
        ref, createNew: data.createNew, encrypted, version: data.consentVersion,
      })));
    } catch (error) {
      if (refreshToken) {
        await revokeUnsaved({ error, hadIdentity: Boolean(identity), ref, client, refreshToken });
      }
      throw error;
    }

    if (saved.state === "pending") {
      progress.step = "activate";
      await asUpstream(() => ensureAuthUser(saved.uid));
      await asUpstream(() => ref.update({ state: "active", updatedAt: FieldValue.serverTimestamp() }));
    }

    progress.step = "session";
    const customToken = await issueMemberSession({
      authAdmin,
      uid: saved.uid,
      role: saved.role,
      extraClaims: saved.isApple ? { authSource: AUTH_SOURCE_APPLE } : {},
    });
    return { customToken };
  }

  return createAppLoginHandler({
    name: "createAppleCustomToken",
    fields: FIELDS,
    checkFields: data => isText(data.identityToken, MAX_IDENTITY_TOKEN_LENGTH)
      && isText(data.ticket, MAX_TICKET_LENGTH)
      && typeof data.authorizationCode === "string" && CODE_PATTERN.test(data.authorizationCode),
    run,
    HttpsError,
    isLocalRequest,
    logger,
    limiter,
    now,
  });
}

module.exports = {
  APPLE_IDENTITIES_COLLECTION,
  LOGIN_REVOKE_TIMEOUT_MS,
  createAppleCustomTokenHandler,
};
