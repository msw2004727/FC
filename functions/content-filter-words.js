"use strict";

/**
 * 文字過濾的開關與詞庫讀取，含記憶體暫存。
 * 讀不到或格式壞掉時沿用記憶體裡上一份好的；沒有就回 null／off（放行），不可擋住原有功能。
 */

const { LEVEL_DOC_IDS, validateWordLists, compileWordLists } = require("./content-filter-core");
const { moderationConfigRef } = require("./block-edges");

const WORDS_COLLECTION = "moderationWords";
const CACHE_TTL_MS = 5 * 60 * 1000;
const RETRY_TTL_MS = 30 * 1000;
const FILTER_MODES = Object.freeze(["off", "observe", "enforce"]);

function wordsRef(db, level) {
  return db.collection(WORDS_COLLECTION).doc(LEVEL_DOC_IDS[level]);
}

function createContentFilterSource({ db, logger = console, now = () => Date.now() }) {
  // load 回傳 undefined 代表這次讀不到可用的值：保留上一份，較短時間後重試。
  function cached(fallback, load) {
    let value = fallback;
    let expiresAtMs = null;
    let pending = null;
    return () => {
      if (expiresAtMs !== null && now() < expiresAtMs) return Promise.resolve(value);
      if (!pending) {
        pending = load().then((next) => {
          if (next !== undefined) value = next;
          expiresAtMs = now() + (next !== undefined ? CACHE_TTL_MS : RETRY_TTL_MS);
          pending = null;
          return value;
        });
      }
      return pending;
    };
  }

  function warn(target, reason, err) {
    logger.warn("[contentFilter] read failed", {
      target,
      reason,
      code: err && err.code != null ? err.code : null,
    });
  }

  const getMode = cached("off", async () => {
    try {
      const snap = await moderationConfigRef(db).get();
      if (!snap.exists) {
        warn("mode", "missing");
        return undefined;
      }
      const data = snap.data();
      const mode = data ? data.contentFilterMode : null;
      // 沒有這個欄位是預設狀態；有欄位但值不對才算壞掉。
      if (data && mode === undefined) return "off";
      if (!FILTER_MODES.includes(mode)) {
        warn("mode", "invalid");
        return undefined;
      }
      return mode;
    } catch (err) {
      warn("mode", "error", err);
      return undefined;
    }
  });

  function levelGetter(level) {
    return cached(null, async () => {
      const target = LEVEL_DOC_IDS[level];
      try {
        const snap = await wordsRef(db, level).get();
        if (!snap.exists) {
          warn(target, "missing");
          return undefined;
        }
        const checked = validateWordLists(snap.data(), level);
        if (!checked.ok) {
          warn(target, "invalid");
          return undefined;
        }
        return compileWordLists(checked.value);
      } catch (err) {
        warn(target, "error", err);
        return undefined;
      }
    });
  }

  const getLevel1 = levelGetter(1);
  const getLevel2 = levelGetter(2);

  async function getLists() {
    const [level1, level2] = await Promise.all([getLevel1(), getLevel2()]);
    return { level1, level2 };
  }

  return { getMode, getLists };
}

module.exports = {
  WORDS_COLLECTION,
  CACHE_TTL_MS,
  RETRY_TTL_MS,
  FILTER_MODES,
  wordsRef,
  createContentFilterSource,
};
