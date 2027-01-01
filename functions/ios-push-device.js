"use strict";

/**
 * iPhone App 推播裝置：iosPushDevices/{代號 SHA-256 前 32 碼}，只由後端經 Admin SDK 讀寫（Rules 全拒）。
 *
 * Callable iosPushDevice：
 *   status    要登入、只收 action。回 { open }＝總開關現在是否開放這個人登記；不寫資料，讀不到開關回 false。
 *   register  要登入；uid 只取登入身分。依序檢查：輸入 → 總開關 → 交易內（users 存在、沒有在申請或執行
 *             刪除帳號、已同意任一有效版本的補充說明、24 小時內相同不寫、每日寫入上限、每人上限台數）。
 *   release   不需登入：憑文件 id＋解除碼刪除。不看總開關、同意與帳號狀態（收回一律可以做）。
 *   test      只送呼叫者自己，不收任何參數。呼叫者要同時是 iosTestUid 與最高管理員，總開關不是 off；
 *             帳號資格與同意同 register，本人要有可用裝置，每天最多 10 則。只寫一筆 iosPushQueue。
 *
 * 文件欄位：schema、uid、token、releaseHash、mode（normal｜farewell）、createdAt、lastSeenAt、expireAt、
 *   appVersion（選填）、badSince（選填，發送端寫入；重新登記即清掉）。
 *
 * 回傳、錯誤與紀錄一律不含裝置代號、會員代號、文件 id、解除碼；紀錄只有動作與固定結果代碼。
 */

const crypto = require("crypto");
const config = require("./ios-push-config");
const validate = require("./ios-push-validate");
const { isDeletionRunning, isConsentValid, hasAnyConsent, LATEST, COLLECTION: CONSENT_COLLECTION } = require("./ios-app-consent");
const { publicStatusOf } = require("./account-deletion-self");
const { uidHashOf } = require("./web-push-validate");
const webPushConfig = require("./web-push-config");
const { taipeiDayKey } = require("./notification-fields");

const LOG = "[iosPushDevice]";
const ACTIONS = Object.freeze(["register", "release", "test", "status"]);
const LOGIN_ACTIONS = Object.freeze(["register", "test", "status"]);
// publicStatusOf 的值裡代表「申請中或執行中」的幾個
const OPEN_DELETION_STATUSES = Object.freeze(["submitted", "on_hold", "reviewing", "processing"]);

const toMillis = (value) => {
  if (value && typeof value.toMillis === "function") return value.toMillis();
  return value instanceof Date ? value.getTime() : Number.NaN;
};
const errorCodeOf = (error) => (typeof error?.code === "number" ? error.code : null);
const devicesOf = (db) => db.collection(config.IOS_PUSH_COLLECTIONS.devices);

// 兩筆交易互撞時，資料庫有時直接關掉其中一筆（INVALID_ARGUMENT），套件不一定重試。
// 這時什麼都沒寫入，可以整筆重跑。判斷式同 functions-cp/src/cp/fan-live.ts。
const CLOSED_TX_ROUNDS = 3;
const isClosedTx = (error) => error?.code === 3
  && /transaction (is invalid or closed|has expired)/i.test(String(error.message));

async function runTx(db, body) {
  for (let round = 1; ; round += 1) {
    try {
      return await db.runTransaction(body);
    } catch (error) {
      if (!isClosedTx(error) || round >= CLOSED_TX_ROUNDS) throw error;
    }
  }
}

function isDeletionOpenOrRunning(user, request) {
  return user.accountDeletionPending === true
    || isDeletionRunning(user, request)
    || (request !== null && OPEN_DELETION_STATUSES.includes(publicStatusOf(request)));
}

// 可送的裝置：一般模式且沒過期（自動清除有延遲，使用時自己再查一次）
function isUsableIosPushDevice(data, nowMs) {
  return data?.mode === "normal" && typeof data.token === "string" && data.token.length > 0
    && toMillis(data.expireAt) > nowMs;
}

// 站內信須同意最新版，其餘接受任一有效版本。讀取失敗往外丟。
async function hasIosPushConsent(db, uid, { latest = false } = {}) {
  const snap = await db.collection(CONSENT_COLLECTION).doc(uid).get();
  const data = snap.exists ? snap.data() : null;
  return latest ? isConsentValid(data, LATEST) : hasAnyConsent(data);
}

// 撤回補充說明時用：回傳要在同一筆交易刪除的本人裝置參照
function createListIosPushDeviceRefs(db) {
  return async (tx, uid) => {
    const snap = await tx.get(devicesOf(db).where("uid", "==", uid));
    return snap.docs.map((doc) => doc.ref);
  };
}

/**
 * 刪除帳號申請成立後用：本人的裝置改成 farewell（一般通知停止），改不成就刪除。不往外丟錯。
 * 查詢與寫入在同一筆交易，不會動到已經換到別人名下的裝置。
 * 回 { farewell, removed, failed }；failed 時由發送端另查帳號刪除狀態擋下。
 */
async function markIosPushDevicesFarewell({ db, uid, logger }) {
  const result = { farewell: 0, removed: 0, failed: false };
  if (typeof uid !== "string" || !uid) return { ...result, failed: true };
  const apply = (write) => runTx(db, async (tx) => {
    const snap = await tx.get(devicesOf(db).where("uid", "==", uid));
    snap.docs.forEach((doc) => write(tx, doc.ref));
    return snap.docs.length;
  });
  try {
    result.farewell = await apply((tx, ref) => tx.update(ref, { mode: "farewell" }));
    return result;
  } catch (error) {
    logger.warn(LOG, { action: "farewell", outcome: "update_failed", errorCode: errorCodeOf(error) });
  }
  try {
    result.removed = await apply((tx, ref) => tx.delete(ref));
  } catch (error) {
    result.failed = true;
    logger.error(LOG, { action: "farewell", outcome: "remove_failed", errorCode: errorCodeOf(error) });
  }
  return result;
}

function createIosPushDevice({
  db,
  FieldValue,
  HttpsError,
  logger = console,
  now = Date.now,
  // ios-app-consent.js 的 assertIosAppConsent(tx, uid)
  assertIosAppConsent,
  // test 用：(request) => 呼叫者的角色。沒提供時 test 一律拒絕。
  getCallerRole = null,
}) {
  if (!db || typeof db.runTransaction !== "function") throw new TypeError("Firestore is required");
  if (!FieldValue || typeof FieldValue.serverTimestamp !== "function") throw new TypeError("FieldValue is required");
  if (typeof HttpsError !== "function") throw new TypeError("HttpsError is required");
  if (typeof assertIosAppConsent !== "function") throw new TypeError("assertIosAppConsent is required");

  const invalid = () => new HttpsError("invalid-argument", "INVALID_REQUEST");

  async function register(uid, input) {
    const pushSwitch = await config.loadIosPushSwitch(db, logger);
    if (!config.isRegistrationOpenFor(pushSwitch, uid)) {
      throw new HttpsError("failed-precondition", "IOS_PUSH_NOT_OPEN");
    }
    const id = validate.deviceIdOf(input.token);
    const ref = devicesOf(db).doc(id);
    const userRef = db.collection("users").doc(uid);
    const requestRef = db.collection("accountDeletionRequests").doc(uid);

    const outcome = await runTx(db, async (tx) => {
      const nowMs = now();
      const [userSnap, requestSnap] = await tx.getAll(userRef, requestRef);
      const request = requestSnap.exists ? requestSnap.data() || {} : null;
      if (!userSnap.exists || isDeletionOpenOrRunning(userSnap.data() || {}, request)) return "not_eligible";
      // 必須在「相同內容不寫」之前：撤回同意後不可回報成功
      await assertIosAppConsent(tx, uid);

      const snap = await tx.get(ref);
      const existing = snap.exists ? snap.data() || {} : null;
      const sameOwner = existing?.uid === uid;
      if (
        sameOwner
        && existing.token === input.token
        && existing.releaseHash === input.releaseHash
        && existing.mode === "normal"
        && existing.badSince === undefined
        && (existing.appVersion ?? null) === input.appVersion
        && nowMs - toMillis(existing.lastSeenAt) < config.IOS_PUSH_REGISTER_REFRESH_SKIP_MS
      ) {
        return "noop";
      }

      const counterRef = db.collection(webPushConfig.WEB_PUSH_COLLECTIONS.daily)
        .doc(`${config.IOS_PUSH_REGISTER_COUNTER_PREFIX}${taipeiDayKey(nowMs)}_${uidHashOf(uid)}`);
      const counterSnap = await tx.get(counterRef);
      const writes = counterSnap.exists ? Number(counterSnap.data()?.count) || 0 : 0;
      if (writes >= config.IOS_PUSH_REGISTER_WRITES_PER_UID_PER_DAY) return "rate_limited";

      const owned = await tx.get(devicesOf(db).where("uid", "==", uid));
      const others = owned.docs
        .filter((doc) => doc.id !== id)
        .sort((a, b) => (toMillis(a.data()?.lastSeenAt) || 0) - (toMillis(b.data()?.lastSeenAt) || 0));
      const evicted = others.slice(0, Math.max(0, others.length - (config.IOS_PUSH_MAX_DEVICES_PER_UID - 1)));
      evicted.forEach((doc) => tx.delete(doc.ref));

      const doc = {
        schema: 1,
        uid,
        token: input.token,
        releaseHash: input.releaseHash,
        mode: "normal",
        createdAt: sameOwner && existing.createdAt ? existing.createdAt : FieldValue.serverTimestamp(),
        lastSeenAt: FieldValue.serverTimestamp(),
        expireAt: new Date(nowMs + config.IOS_PUSH_DEVICE_RETENTION_MS),
      };
      if (input.appVersion !== null) doc.appVersion = input.appVersion;
      tx.set(ref, doc);
      tx.set(counterRef, {
        count: FieldValue.increment(1),
        updatedAt: FieldValue.serverTimestamp(),
        expireAt: new Date(nowMs + webPushConfig.WEB_PUSH_DAILY_RETENTION_MS),
      }, { merge: true });
      if (evicted.length > 0) return "evicted_oldest";
      return existing ? "refreshed" : "created";
    });

    if (outcome === "not_eligible") throw new HttpsError("failed-precondition", "ACCOUNT_NOT_ELIGIBLE");
    if (outcome === "rate_limited") throw new HttpsError("resource-exhausted", "RATE_LIMITED");
    return { outcome, response: { ok: true } };
  }

  async function sendTest(uid, request) {
    const denied = () => new HttpsError("permission-denied", "IOS_PUSH_TEST_DENIED");
    const pushSwitch = await config.loadIosPushSwitch(db, logger);
    if (pushSwitch.mode === "off" || !pushSwitch.testUid || pushSwitch.testUid !== uid) throw denied();
    if (!getCallerRole || (await getCallerRole(request)) !== "super_admin") throw denied();

    const userRef = db.collection("users").doc(uid);
    const requestRef = db.collection("accountDeletionRequests").doc(uid);
    const queueRef = db.collection(config.IOS_PUSH_COLLECTIONS.queue)
      .doc(`test_${crypto.randomBytes(16).toString("hex")}`);
    const outcome = await runTx(db, async (tx) => {
      const nowMs = now();
      const [userSnap, requestSnap] = await tx.getAll(userRef, requestRef);
      const deletion = requestSnap.exists ? requestSnap.data() || {} : null;
      if (!userSnap.exists || isDeletionOpenOrRunning(userSnap.data() || {}, deletion)) return "not_eligible";
      await assertIosAppConsent(tx, uid);

      const owned = await tx.get(devicesOf(db).where("uid", "==", uid));
      if (!owned.docs.some((doc) => isUsableIosPushDevice(doc.data(), nowMs))) return "no_device";

      const counterRef = db.collection(webPushConfig.WEB_PUSH_COLLECTIONS.daily)
        .doc(`${config.IOS_PUSH_TEST_COUNTER_PREFIX}${taipeiDayKey(nowMs)}_${uidHashOf(uid)}`);
      const counterSnap = await tx.get(counterRef);
      const sent = counterSnap.exists ? Number(counterSnap.data()?.count) || 0 : 0;
      if (sent >= config.IOS_PUSH_TEST_PER_UID_PER_DAY) return "rate_limited";

      tx.create(queueRef, config.buildIosPushQueueDoc({
        ...config.IOS_PUSH_TEST_NOTICE,
        source: "test",
        kind: "test",
        recipientUid: uid,
        createdAt: FieldValue.serverTimestamp(),
        nowMs,
      }));
      tx.set(counterRef, {
        count: FieldValue.increment(1),
        updatedAt: FieldValue.serverTimestamp(),
        expireAt: new Date(nowMs + webPushConfig.WEB_PUSH_DAILY_RETENTION_MS),
      }, { merge: true });
      return "queued";
    });

    if (outcome === "not_eligible") throw new HttpsError("failed-precondition", "ACCOUNT_NOT_ELIGIBLE");
    if (outcome === "no_device") throw new HttpsError("failed-precondition", "IOS_PUSH_NO_DEVICE");
    if (outcome === "rate_limited") throw new HttpsError("resource-exhausted", "RATE_LIMITED");
    return { outcome, response: { ok: true } };
  }

  async function release({ deviceId, releaseCode }) {
    const ref = devicesOf(db).doc(deviceId);
    const removed = await runTx(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists || !validate.isReleaseCodeMatch(snap.data()?.releaseHash, releaseCode)) return false;
      tx.delete(ref);
      return true;
    });
    return { outcome: removed ? "released" : "not_found", response: { removed } };
  }

  // 網頁決定要不要顯示開關用。只看總開關；資格與同意在 register 查。
  async function status(uid) {
    const pushSwitch = await config.loadIosPushSwitch(db, logger);
    const open = config.isRegistrationOpenFor(pushSwitch, uid);
    return { outcome: open ? "open" : "closed", response: { open } };
  }

  async function handler(request) {
    const data = request?.data;
    const action = data !== null && typeof data === "object" ? data.action : undefined;
    if (!ACTIONS.includes(action)) throw invalid();
    const uid = request.auth?.uid;
    if (LOGIN_ACTIONS.includes(action) && (typeof uid !== "string" || !uid)) {
      throw new HttpsError("unauthenticated", "UNAUTHENTICATED");
    }
    const parsers = {
      register: validate.parseRegisterInput,
      release: validate.parseReleaseInput,
      test: validate.parseTestInput,
      status: validate.parseStatusInput,
    };
    const input = parsers[action](data);
    if (!input) throw invalid();

    let outcome = "error";
    try {
      let result;
      if (action === "register") result = await register(uid, input);
      else if (action === "release") result = await release(input);
      else if (action === "status") result = await status(uid);
      else result = await sendTest(uid, request);
      outcome = result.outcome;
      return result.response;
    } catch (error) {
      if (error instanceof HttpsError) {
        outcome = error.message;
        throw error;
      }
      logger.error(LOG, { action, outcome: "storage_error", errorCode: errorCodeOf(error) });
      throw new HttpsError("unavailable", "TRY_LATER");
    } finally {
      logger.info(LOG, { action, outcome });
    }
  }

  return { handler };
}

module.exports = {
  createIosPushDevice,
  createListIosPushDeviceRefs,
  markIosPushDevicesFarewell,
  isUsableIosPushDevice,
  hasIosPushConsent,
  isDeletionOpenOrRunning,
  runTx,
};
