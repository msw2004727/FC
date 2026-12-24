"use strict";

/**
 * 詞庫管理：saveModerationWords（整份覆蓋一個級別，限最高管理員）。
 * expectedVersion 必須等於目前版本（文件不存在為 0），不符就不寫。
 * 回應、log 與稽核只記數量，不記詞。
 */

const { maskUid } = require("./notification-fields");
const { LIST_KEYS, validateWordLists, validateCategories } = require("./content-filter-core");
const { wordsRef } = require("./content-filter-words");

const AUDIT_ACTION = "moderation_words_update";
const INPUT_KEYS = Object.freeze(["level", "expectedVersion", "categories", ...LIST_KEYS]);

function entryKeys(data) {
  const keys = new Set();
  for (const field of LIST_KEYS) {
    const list = data && Array.isArray(data[field]) ? data[field] : [];
    for (const word of list) keys.add(`${field}:${word}`);
  }
  return keys;
}

function countMissing(from, other) {
  let count = 0;
  for (const key of from) if (!other.has(key)) count += 1;
  return count;
}

function createSaveModerationWordsHandler({
  db,
  HttpsError,
  FieldValue,
  logger = console,
  getCallerAccessContext,
  writeAuditEntry,
}) {
  return async function saveModerationWordsHandler(request) {
    const rawUid = request?.auth?.uid;
    const uid = typeof rawUid === "string" ? rawUid.trim() : "";
    if (!uid) {
      throw new HttpsError("unauthenticated", "UNAUTHENTICATED", { code: "UNAUTHENTICATED" });
    }

    try {
      const access = await getCallerAccessContext(request);
      if (!access || access.role !== "super_admin") {
        throw new HttpsError("permission-denied", "WORDS_FORBIDDEN", { code: "WORDS_FORBIDDEN" });
      }

      const data = request?.data;
      const invalid = (detail) => new HttpsError("invalid-argument", "WORDS_INVALID", {
        code: "WORDS_INVALID",
        ...detail,
      });
      if (!data || typeof data !== "object" || Object.keys(data).some((key) => !INPUT_KEYS.includes(key))) {
        throw invalid({ reason: "shape" });
      }
      const checked = validateWordLists(data, data.level);
      if (!checked.ok) {
        const { ok, ...detail } = checked;
        throw invalid(detail);
      }

      const categories = validateCategories(data.categories, checked.value);
      if (!categories.ok) {
        const { ok, ...detail } = categories;
        throw invalid(detail);
      }

      const { level, expectedVersion } = data;
      if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
        throw invalid({ reason: "type", field: "expectedVersion" });
      }
      if (checked.value.zh.length === 0 && checked.value.en.length === 0) {
        throw invalid({ reason: "empty" });
      }
      const ref = wordsRef(db, level);
      const summary = await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const previous = snap.exists ? snap.data() || {} : {};
        const current = Number.isInteger(previous.version) ? previous.version : 0;
        if (current !== expectedVersion) return null;
        const before = entryKeys(previous);
        const after = entryKeys(checked.value);
        const version = current + 1;
        tx.set(ref, {
          version,
          ...checked.value,
          // 整份覆蓋：沒帶分類就不保留舊分類。
          ...(categories.value ? { categories: categories.value } : {}),
          updatedAt: FieldValue.serverTimestamp(),
        });
        return { version, added: countMissing(after, before), removed: countMissing(before, after) };
      });
      if (!summary) {
        throw new HttpsError("aborted", "WORDS_CONFLICT", { code: "WORDS_CONFLICT" });
      }

      // 詞庫已寫入；稽核失敗不把成功回報成失敗。
      try {
        await writeAuditEntry({
          actorUid: uid,
          actorRole: access.role,
          action: AUDIT_ACTION,
          targetType: "system",
          targetId: "",
          source: "cloud_function",
          meta: { level, version: summary.version, addedCount: summary.added, removedCount: summary.removed },
        });
      } catch (_) {
        // 不帶錯誤內容：例外訊息可能夾到寫入資料。
        logger.error("[saveModerationWords] audit failed", {
          uid: maskUid(uid),
          level,
          version: summary.version,
        });
      }

      logger.info("[saveModerationWords] done", { uid: maskUid(uid), level, ...summary });
      return { ok: true, ...summary };
    } catch (err) {
      if (err instanceof HttpsError) throw err;
      logger.error("[saveModerationWords] failed", {
        uid: maskUid(uid),
        code: err && err.code != null ? err.code : null,
      });
      throw new HttpsError("internal", "WORDS_FAILED", { code: "WORDS_FAILED" });
    }
  };
}

function createSaveModerationWordsCallable({ onCall, ...dependencies }) {
  if (typeof onCall !== "function") throw new TypeError("onCall is required");
  return onCall(
    {
      region: "asia-east1",
      timeoutSeconds: 20,
      memory: "256MiB",
      minInstances: 0,
      maxInstances: 2,
    },
    createSaveModerationWordsHandler(dependencies),
  );
}

module.exports = {
  AUDIT_ACTION,
  createSaveModerationWordsHandler,
  createSaveModerationWordsCallable,
};
