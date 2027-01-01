"use strict";

/**
 * iPhone App 補充說明的同意紀錄：iosAppConsents/{uid}，只由後端經 Admin SDK 讀寫（Rules 全拒）。
 *
 * 文件欄位：
 *   schema      1
 *   versions        各版的 { acceptedAt, via }，撤回後再同意只留本次版本
 *   firstAcceptedAt 各版第一次同意的時間，舊文件從 versions 補齊
 *   deferred        選填，各版選擇稍後再說的時間，同意該版時移除
 *   withdrawnAt     選填，存在時所有版本失效，再同意時移除
 *   updatedAt   伺服器時間
 *   writeQuota  { day, count }；Callable 每人每日寫入計數（台北日）。放在同一份文件：不多讀、不多寫，
 *               刪除帳號時跟著這份文件一起刪。
 *
 * 紀錄（log）只有動作與固定結果代碼，不含會員代號。
 */

const { taipeiDayKey } = require("./notification-fields");

const CURRENT = "ios-1";
const LATEST = "ios-2";
const ACCEPTED = Object.freeze(["ios-1", "ios-2"]);
const VERSION_PATTERN = /^ios-[1-9][0-9]{0,2}$/;

// 各版全文的 SHA-256。文字尚未定稿時放佔位值；上線前以 scripts/check-ios-app-consent-text.js 檢查。
const TEXT_PENDING = "PENDING_FINAL_TEXT";
const TEXT_SHA256 = Object.freeze({
  // FC-B public/ios-app-notice-1.html 整檔（LF）
  "ios-1": "758b35c9bfb91c9224d533e04ab5db97d7869c607e6bac7f1461f2a39ed44fa5",
  // FC-B public/ios-app-notice-2.html 整檔（LF）
  "ios-2": "7884bda3044853a0b862e209b28f00cebaa75b2fee7f5330b283c7cf142aa82d",
});

const COLLECTION = "iosAppConsents";
const VIA = Object.freeze(["line_login", "apple_login", "in_app"]);
const ACTION_KEYS = Object.freeze({
  status: Object.freeze(["action"]),
  accept: Object.freeze(["action", "version"]),
  later: Object.freeze(["action", "version"]),
  withdraw: Object.freeze(["action"]),
});
const DAILY_WRITE_LIMIT = 20;
const ABORTED = 10;
const CALLABLE_OPTIONS = Object.freeze({
  region: "asia-east1",
  timeoutSeconds: 10,
  memory: "256MiB",
  maxInstances: 3,
});

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isAcceptedVersion(value) {
  return typeof value === "string" && VERSION_PATTERN.test(value) && ACCEPTED.includes(value);
}

function findUnfinalizedVersions(versions = ACCEPTED, hashes = TEXT_SHA256) {
  return versions.filter((version) => !/^[0-9a-f]{64}$/.test(String(hashes[version] || "")));
}

function isConsentValid(data, version) {
  if (!isPlainObject(data) || data.withdrawnAt !== undefined) return false;
  return isPlainObject(data.versions) && isPlainObject(data.versions[version]);
}

function hasAnyConsent(data) {
  return ACCEPTED.some((version) => isConsentValid(data, version));
}

function firstTimesOf(data) {
  const times = { ...data?.firstAcceptedAt };
  for (const [version, entry] of Object.entries(data?.versions || {})) {
    if (!Object.hasOwn(times, version) && entry?.acceptedAt !== undefined) {
      times[version] = entry.acceptedAt;
    }
  }
  return times;
}

function buildAcceptedDoc({ existing, version, via, stamp }) {
  if (!VIA.includes(via)) throw new Error("ios consent via invalid");
  const valid = isConsentValid(existing, version);
  if (valid && existing.deferred?.[version] === undefined) return null;

  const firstAcceptedAt = firstTimesOf(existing);
  if (!Object.hasOwn(firstAcceptedAt, version)) firstAcceptedAt[version] = stamp;
  const versions = existing?.withdrawnAt === undefined && isPlainObject(existing?.versions)
    ? { ...existing.versions } : {};
  if (!valid) versions[version] = { acceptedAt: stamp, via };

  const next = { schema: 1, versions, firstAcceptedAt, updatedAt: stamp };
  const deferred = { ...existing?.deferred };
  delete deferred[version];
  if (Object.keys(deferred).length) next.deferred = deferred;
  if (existing?.writeQuota !== undefined) next.writeQuota = existing.writeQuota;
  return next;
}

function writesToday(data, day) {
  const quota = data?.writeQuota;
  return quota && quota.day === day ? Number(quota.count) || 0 : 0;
}

// 開始執行刪除（含執行中途轉人工）後不得再寫入；冷靜期、待處理職務、待確認都可以。
function isDeletionRunning(user, request) {
  return user.accountDeletionExecuting === true
    || request?.state === "executing"
    || (request?.state === "manual_review" && request.manualFrom === "executing");
}

function createIosAppConsent({
  db,
  FieldValue,
  HttpsError,
  logger = console,
  now = Date.now,
  // 之後接裝置代號用：(tx, uid) => 要在撤回的同一筆交易刪除的文件參照。未提供時不做任何讀取。
  listPushDeviceRefs = null,
}) {
  if (!db || typeof db.runTransaction !== "function") throw new TypeError("Firestore is required");
  if (!FieldValue || typeof FieldValue.serverTimestamp !== "function") throw new TypeError("FieldValue is required");
  if (typeof HttpsError !== "function") throw new TypeError("HttpsError is required");

  const consentRef = (uid) => db.collection(COLLECTION).doc(uid);
  const required = () => new HttpsError("failed-precondition", "APP_CONSENT_REQUIRED");
  const dataOf = (snap) => (snap.exists ? snap.data() || {} : null);
  function reply(data) {
    const accepted = hasAnyConsent(data);
    const latestAccepted = isConsentValid(data, LATEST);
    const latestDeferred = accepted && !latestAccepted && data.deferred?.[LATEST] !== undefined;
    return { accepted, currentVersion: CURRENT, latestVersion: LATEST, latestAccepted, latestDeferred };
  }

  function logFailure(stage, error) {
    logger.error("[iosAppConsent] storage error", {
      stage,
      errorCode: typeof error?.code === "number" || typeof error?.code === "string" ? error.code : null,
    });
  }

  // 登入流程用：放在呼叫端的交易內，自己先讀後寫，呼叫前不可已有寫入。帳號能否登入由呼叫端先判斷。
  async function recordConsent(tx, { uid, version, via }) {
    if (!isAcceptedVersion(version)) throw required();
    if (!VIA.includes(via)) throw new Error("ios consent via invalid");
    const ref = consentRef(uid);
    const existing = dataOf(await tx.get(ref));
    const next = buildAcceptedDoc({ existing, version, via, stamp: FieldValue.serverTimestamp() });
    if (next) tx.set(ref, next);
    return { written: next !== null };
  }

  // 沒有有效同意或讀取失敗就拒絕，交易衝突交給 SDK 重跑。
  async function assertIosAppConsent(tx, uid) {
    let data;
    try {
      data = dataOf(await tx.get(consentRef(uid)));
    } catch (error) {
      if (error?.code === ABORTED) throw error;
      logFailure("assert", error);
      throw required();
    }
    if (!hasAnyConsent(data)) throw required();
  }

  async function status(uid) {
    const result = reply(dataOf(await consentRef(uid).get()));
    if (!result.accepted || result.latestAccepted) return result;
    return { ...result, latestAsk: await latestAskOf() };
  }

  // 要不要主動問新版說明：站內信和私訊推播都開了才問；讀不到當沒開，不影響登入狀態。
  async function latestAskOf() {
    try {
      const control = dataOf(await db.collection("webPushControl").doc("sender").get());
      return control?.sendEnabled === true && control.inboxPush === true && control.pmPush === true;
    } catch (error) {
      logFailure("latest_ask", error);
      return false;
    }
  }

  async function acceptOrDefer(uid, action, version) {
    const ref = consentRef(uid);
    const userRef = db.collection("users").doc(uid);
    const requestRef = db.collection("accountDeletionRequests").doc(uid);
    const day = taipeiDayKey(now());
    const outcome = await db.runTransaction(async (tx) => {
      const [consentSnap, userSnap, requestSnap] = await tx.getAll(ref, userRef, requestRef);
      if (!userSnap.exists || isDeletionRunning(userSnap.data() || {}, dataOf(requestSnap))) {
        return { reject: "not_eligible" };
      }
      const existing = dataOf(consentSnap);
      const stamp = FieldValue.serverTimestamp();
      let next;
      if (action === "later") {
        if (!hasAnyConsent(existing)) throw required();
        if (isConsentValid(existing, version) || existing.deferred?.[version] !== undefined) {
          return reply(existing);
        }
        next = {
          ...existing,
          firstAcceptedAt: firstTimesOf(existing),
          deferred: { ...existing.deferred, [version]: stamp },
          updatedAt: stamp,
        };
      } else {
        next = buildAcceptedDoc({ existing, version, via: "in_app", stamp });
        if (!next) return reply(existing);
      }
      // 保留一格給之後的撤回：撤回不受上限阻擋，當天總寫入仍不超過上限。
      const count = writesToday(existing, day);
      if (count >= DAILY_WRITE_LIMIT - 1) return { reject: "rate_limited" };
      next.writeQuota = { day, count: count + 1 };
      tx.set(ref, next);
      return reply(next);
    });
    if (outcome.reject === "not_eligible") throw new HttpsError("failed-precondition", "ACCOUNT_NOT_ELIGIBLE");
    if (outcome.reject === "rate_limited") throw new HttpsError("resource-exhausted", "RATE_LIMITED");
    return outcome;
  }

  async function withdraw(uid) {
    const ref = consentRef(uid);
    const day = taipeiDayKey(now());
    await db.runTransaction(async (tx) => {
      const existing = dataOf(await tx.get(ref));
      const deviceRefs = listPushDeviceRefs ? await listPushDeviceRefs(tx, uid) : [];
      for (const deviceRef of deviceRefs) tx.delete(deviceRef);
      if (!existing || existing.withdrawnAt !== undefined) return;
      tx.update(ref, {
        firstAcceptedAt: firstTimesOf(existing),
        withdrawnAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
        writeQuota: { day, count: writesToday(existing, day) + 1 },
      });
    });
    return reply(null);
  }

  async function handler(request) {
    const uid = request?.auth?.uid;
    if (typeof uid !== "string" || !uid) throw new HttpsError("unauthenticated", "UNAUTHENTICATED");

    const data = request.data;
    const action = isPlainObject(data) ? data.action : undefined;
    if (typeof action !== "string" || !Object.hasOwn(ACTION_KEYS, action)
      || !Object.keys(data).every((key) => ACTION_KEYS[action].includes(key))) {
      throw new HttpsError("invalid-argument", "INVALID_REQUEST");
    }
    if (action === "accept" && !isAcceptedVersion(data.version)) throw required();
    if (action === "later" && data.version !== LATEST) throw required();

    let outcome = "error";
    try {
      let result;
      if (action === "status") result = await status(uid);
      else if (action === "withdraw") result = await withdraw(uid);
      else result = await acceptOrDefer(uid, action, data.version);
      outcome = "ok";
      return result;
    } catch (error) {
      if (error instanceof HttpsError) {
        outcome = error.message;
        throw error;
      }
      logFailure(action, error);
      throw new HttpsError("unavailable", "TRY_LATER");
    } finally {
      logger.info("[iosAppConsent]", { action, outcome });
    }
  }

  return { handler, recordConsent, assertIosAppConsent };
}

module.exports = {
  CURRENT,
  LATEST,
  ACCEPTED,
  VERSION_PATTERN,
  TEXT_PENDING,
  TEXT_SHA256,
  COLLECTION,
  VIA,
  DAILY_WRITE_LIMIT,
  CALLABLE_OPTIONS,
  isAcceptedVersion,
  findUnfinalizedVersions,
  isConsentValid,
  hasAnyConsent,
  buildAcceptedDoc,
  isDeletionRunning,
  createIosAppConsent,
};
