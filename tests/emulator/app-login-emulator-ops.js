"use strict";

// 模擬器測試用的接線。以 Node 原生 require 在主 realm 載入：真 Firestore SDK 只認主 realm 的交易 Promise。
// 登入帳號用真的 Auth 模擬器；LINE 與 Apple 用假的回應。

const crypto = require("crypto");
const path = require("path");
const { createRequire } = require("module");

const fromFunctions = createRequire(path.resolve(__dirname, "..", "..", "functions", "index.js"));
const adminApp = fromFunctions("firebase-admin/app");
const adminFirestore = fromFunctions("firebase-admin/firestore");
const adminAuth = fromFunctions("firebase-admin/auth");
const { HttpsError } = fromFunctions("firebase-functions/v2/https");
const helpers = require("../unit/app-login-test-helpers");
const { issueLoginNonce } = require("../../functions/login-nonce");
const { createIosAppConsent } = require("../../functions/ios-app-consent");
const { createLineAppCustomTokenHandler } = require("../../functions/line-app-login");
const { createAppleCustomTokenHandler } = require("../../functions/apple-login");
const { readAppleDeletionRefs } = require("../../functions/apple-account-deletion");

function createOps(projectId) {
  const app = adminApp.initializeApp({ projectId }, `app-login-${Date.now()}`);
  const db = adminFirestore.getFirestore(app);
  const auth = adminAuth.getAuth(app);
  const { FieldValue } = adminFirestore;
  const logger = { info() {}, warn() {}, error() {}, log() {} };
  const keyring = helpers.makeKeyring();
  const remote = helpers.makeRemote();
  const { recordConsent } = createIosAppConsent({ db, FieldValue, HttpsError, logger });
  const noLimit = { hit: () => true };

  const ensureAuthUser = async uid => {
    try {
      return await auth.getUser(uid);
    } catch (error) {
      if (error.code !== "auth/user-not-found") throw error;
    }
    try {
      return await auth.createUser({ uid });
    } catch (error) {
      if (error.code !== "auth/uid-already-exists") throw error;
      return auth.getUser(uid);
    }
  };

  const common = {
    HttpsError,
    db,
    authAdmin: auth,
    getKeyring: () => keyring,
    isLocalRequest: () => false,
    recordConsent,
    ensureAuthUser,
    fetchImpl: (...args) => remote.fetchImpl(...args),
    logger,
    limiter: noLimit,
  };
  const line = createLineAppCustomTokenHandler({
    ...common,
    findUserDocForLogin: async uid => ({ role: (await db.collection("users").doc(uid).get()).data()?.role || "user" }),
    syncLineDisplayName: async () => {},
  });
  const apple = createAppleCustomTokenHandler({
    ...common,
    FieldValue,
    getSigninKey: () => helpers.SIGNIN_SECRET,
    normalizeRole: role => role || "user",
  });

  const now = () => Math.floor(Date.now() / 1000);
  const issue = purpose => issueLoginNonce({
    purpose, keyring, nowMs: Date.now(), randomBytes: crypto.randomBytes,
  });
  const lineTokens = new Map();
  const appleCodes = new Map();
  remote.line = params => {
    const known = lineTokens.get(params.id_token);
    return known ? helpers.response(200, known) : helpers.response(400, {});
  };
  remote.token = params => {
    const known = appleCodes.get(params.code);
    return known ? helpers.response(200, known) : helpers.response(400, { error: "invalid_grant" });
  };

  const lineRequest = sub => {
    const { ticket, nonce } = issue("line");
    const idToken = `aaa.${crypto.randomBytes(12).toString("base64url")}.ccc`;
    lineTokens.set(idToken, {
      iss: "https://access.line.me", aud: helpers.LINE_CHANNEL, sub, nonce, iat: now(), exp: now() + 600,
    });
    return { data: { idToken, ticket, consentVersion: "ios-1" }, rawRequest: { headers: {} } };
  };
  const appleRequest = (sub, createNew) => {
    const { ticket, nonce } = issue("apple");
    const authorizationCode = `code-${crypto.randomBytes(12).toString("hex")}`;
    const times = { iat: now(), exp: now() + 600 };
    appleCodes.set(authorizationCode, {
      id_token: helpers.appleIdentityToken({ sub, ...times }),
      refresh_token: `refresh-${crypto.randomBytes(12).toString("hex")}`,
    });
    return {
      data: {
        identityToken: helpers.appleIdentityToken({ sub, nonce, ...times }),
        authorizationCode,
        ticket,
        consentVersion: "ios-1",
        ...(createNew ? { createNew: true } : {}),
      },
      rawRequest: { headers: {} },
    };
  };

  // 模擬開始執行刪除：同一筆交易改成執行中，之後停用帳號、刪掉同意紀錄（比正式流程的等待更嚴格）。
  async function startDeletion(uid) {
    await db.runTransaction(async tx => {
      const ref = db.collection("accountDeletionRequests").doc(uid);
      await tx.get(ref);
      tx.set(ref, { state: "executing" });
    });
    await db.collection("iosAppConsents").doc(uid).delete();
    try {
      await auth.updateUser(uid, { disabled: true });
    } catch (error) {
      if (error.code !== "auth/user-not-found") throw error;
    }
  }

  // 模擬最後一筆交易。
  function finishDeletion(uid) {
    return db.runTransaction(async tx => {
      const requestRef = db.collection("accountDeletionRequests").doc(uid);
      await tx.get(requestRef);
      const refs = await readAppleDeletionRefs(tx, { db, uid, caseId: "DR-TEST", logger });
      tx.delete(requestRef);
      tx.delete(db.collection("iosAppConsents").doc(uid));
      for (const ref of refs) tx.delete(ref);
    });
  }

  async function list(collection) {
    return (await db.collection(collection).get()).docs.map(doc => ({ id: doc.id, ...doc.data() }));
  }

  async function authUser(uid) {
    try {
      return await auth.getUser(uid);
    } catch (error) {
      if (error.code === "auth/user-not-found") return null;
      throw error;
    }
  }

  return {
    db, auth, line, apple, lineRequest, appleRequest, startDeletion, finishDeletion, list, authUser,
    close: () => adminApp.deleteApp(app),
  };
}

module.exports = { createOps };
