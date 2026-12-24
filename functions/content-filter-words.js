"use strict";

/**
 * 文字過濾的開關與詞庫讀取，含記憶體暫存。
 * 詞庫讀不到或格式壞掉時沿用記憶體裡上一份好的；沒有就回 null（放行），不可擋住原有功能。
 * 開關（contentFilterClientCheck、contentFilterMode）讀不到或格式壞掉一律當關，不沿用上一份。
 */

const { LEVEL_DOC_IDS, validateWordLists, compileWordLists } = require("./content-filter-core");
const { moderationConfigRef } = require("./block-edges");

const WORDS_COLLECTION = "moderationWords";
const CACHE_TTL_MS = 5 * 60 * 1000;
const RETRY_TTL_MS = 30 * 1000;
const FILTER_MODES = Object.freeze(["off", "observe", "enforce"]);
const SETTINGS_OFF = Object.freeze({ sendCheck: false, mode: "off" });

function wordsRef(db, level) {
  return db.collection(WORDS_COLLECTION).doc(LEVEL_DOC_IDS[level]);
}

function createContentFilterSource({ db, logger = console, now = () => Date.now() }) {
  // load 回傳 undefined 代表這次讀不到可用的值：較短時間後重試；keepLast 為 false 時退回 fallback。
  function cached(fallback, load, { keepLast = true } = {}) {
    let value = fallback;
    let expiresAtMs = null;
    let pending = null;
    return () => {
      if (expiresAtMs !== null && now() < expiresAtMs) return Promise.resolve(value);
      if (!pending) {
        pending = load().then((next) => {
          if (next !== undefined) value = next;
          else if (!keepLast) value = fallback;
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

  // 兩個開關各自獨立：sendCheck＝送出前擋下（不留紀錄）；mode＝事後處理（observe／enforce）。
  // 事後處理另有生效日期下限（content-filter-moderation.js 的 ENFORCE_NOT_BEFORE_MS）；
  // sendCheck（contentFilterClientCheck）沒有日期下限，打開即生效，開啟需另行裁定。
  const getSettings = cached(SETTINGS_OFF, async () => {
    try {
      const snap = await moderationConfigRef(db).get();
      if (!snap.exists) {
        warn("settings", "missing");
        return undefined;
      }
      const data = snap.data();
      if (!data) {
        warn("settings", "invalid");
        return undefined;
      }
      // 沒有欄位是預設狀態；有欄位但值不對才算壞掉。
      const check = data.contentFilterClientCheck;
      const mode = data.contentFilterMode;
      if (check !== undefined && typeof check !== "boolean") warn("sendCheck", "invalid");
      if (mode !== undefined && !FILTER_MODES.includes(mode)) warn("mode", "invalid");
      return Object.freeze({ sendCheck: check === true, mode: FILTER_MODES.includes(mode) ? mode : "off" });
    } catch (err) {
      warn("settings", "error", err);
      return undefined;
    }
  }, { keepLast: false });

  const getMode = async () => (await getSettings()).mode;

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
        // 分類另外讀：壞掉只影響分類，不影響詞庫是否可用。
        return compileWordLists(checked.value, snap.data().categories);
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

  return { getSettings, getMode, getLists };
}

module.exports = {
  WORDS_COLLECTION,
  CACHE_TTL_MS,
  RETRY_TTL_MS,
  FILTER_MODES,
  SETTINGS_OFF,
  wordsRef,
  createContentFilterSource,
};
