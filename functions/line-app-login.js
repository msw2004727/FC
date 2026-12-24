"use strict";

// Callable createLineAppCustomToken：App 內用 LINE ID token 登入。和網站的 createCustomToken 完全分開。

const { LoginError } = require("./login-errors");
const { verifyLoginNonceTicket, consumeLoginNonce } = require("./login-nonce");
const { LINE_APP_CHANNEL_ID, verifyLineIdToken } = require("./line-id-token");
const { isDeletionRunning } = require("./ios-app-consent");
const {
  authErrorCode, asUpstream, createAppLoginHandler, issueMemberSession,
} = require("./login-session");

const FIELDS = Object.freeze(["idToken", "ticket", "consentVersion"]);
const MAX_ID_TOKEN_LENGTH = 8192;
const MAX_TICKET_LENGTH = 200;

function isText(value, maxLength) {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength;
}

function createLineAppCustomTokenHandler({
  HttpsError,
  db,
  authAdmin,
  getKeyring,
  isLocalRequest,
  recordConsent,
  ensureAuthUser,
  findUserDocForLogin,
  syncLineDisplayName,
  fetchImpl,
  logger = console,
  limiter,
  now = Date.now,
}) {
  if (!db || typeof db.runTransaction !== "function") throw new TypeError("Firestore is required");
  if (!authAdmin) throw new TypeError("authAdmin is required");
  for (const [name, value] of Object.entries({
    getKeyring, recordConsent, ensureAuthUser, findUserDocForLogin, syncLineDisplayName, fetchImpl,
  })) {
    if (typeof value !== "function") throw new TypeError(`${name} is required`);
  }

  // 帳號停用代表刪除執行中；查不到帳號是新會員。
  async function assertNotDisabled(uid) {
    let record;
    try {
      record = await authAdmin.getUser(uid);
    } catch (error) {
      if (authErrorCode(error) === "auth/user-not-found") return;
      throw new LoginError("upstream_unavailable");
    }
    if (record.disabled === true) throw new LoginError("account_deleting");
  }

  // 排在建立登入帳號之前：刪除中的人不會被重建。會員文件和刪除申請兩份都看。
  function recordLineConsent(uid, version) {
    return asUpstream(() => db.runTransaction(async (tx) => {
      const [user, request] = await tx.getAll(
        db.collection("users").doc(uid),
        db.collection("accountDeletionRequests").doc(uid),
      );
      if (isDeletionRunning(user.exists ? user.data() || {} : {}, request.exists ? request.data() || {} : null)) {
        throw new LoginError("account_deleting");
      }
      await recordConsent(tx, { uid, version, via: "line_login" });
    }));
  }

  async function run(data, progress) {
    progress.step = "ticket";
    const { nonce } = verifyLoginNonceTicket({
      ticket: data.ticket, purpose: "line", keyring: await getKeyring(), nowMs: now(),
    });

    progress.step = "line_verify";
    const claims = await verifyLineIdToken({
      idToken: data.idToken, clientId: LINE_APP_CHANNEL_ID, nonce, fetchImpl, nowMs: now(),
    });

    progress.step = "consume";
    await consumeLoginNonce({ db, nonce, purpose: "line", nowMs: now() });

    const uid = claims.sub;
    progress.step = "auth_check";
    await assertNotDisabled(uid);

    progress.step = "consent";
    await recordLineConsent(uid, data.consentVersion);

    progress.step = "auth_user";
    const authUser = await asUpstream(() => ensureAuthUser(uid));
    if (authUser?.disabled === true) throw new LoginError("account_deleting");

    progress.step = "session";
    const login = await asUpstream(() => findUserDocForLogin(uid));
    const customToken = await issueMemberSession({ authAdmin, uid, role: login.role });

    // 和網站一致：簽好之後才存 LINE 暱稱；沒有名字會自己略過。
    progress.step = "name";
    await syncLineDisplayName(login, claims.name);
    return { customToken };
  }

  return createAppLoginHandler({
    name: "createLineAppCustomToken",
    fields: FIELDS,
    checkFields: data => isText(data.idToken, MAX_ID_TOKEN_LENGTH) && isText(data.ticket, MAX_TICKET_LENGTH),
    run,
    HttpsError,
    isLocalRequest,
    logger,
    limiter,
    now,
  });
}

module.exports = {
  createLineAppCustomTokenHandler,
};
