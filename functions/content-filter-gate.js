"use strict";

/**
 * 送出前擋下：寫入前比對文字，只回「擋不擋」。不寫任何資料、不記 log、不留比對紀錄。
 * 只看 contentFilterClientCheck 開關（預設關）；任何讀取或比對錯誤都放行。
 */

const { checkText } = require("./content-filter-core");
const { SETTINGS_OFF } = require("./content-filter-words");

// 超過這個長度的字串本來就過不了各欄位的長度檢查，不逐字展開。
const SCREEN_MAX_LENGTH = 2000;

const BLOCKED = Object.freeze({
  1: Object.freeze({
    code: "failed-precondition",
    message: "這則內容無法送出。",
    details: Object.freeze({ code: "CONTENT_BLOCKED" }),
  }),
  2: Object.freeze({
    code: "failed-precondition",
    message: "內容含有不適當的字詞，請修改後再送出。",
    details: Object.freeze({ code: "CONTENT_REVISE" }),
  }),
});

function createContentGate({ source, logger = console }) {
  /**
   * @returns {Promise<null|{code: string, message: string, details: {code: string}}>}
   *   null＝放行。一級一律擋；二級只在 rejectLevel2 時擋。各段文字分開比對。
   *   onError（選填）：設定或詞庫讀不到、或比對出錯時呼叫，代表這次檢查沒做完（仍照常放行）。
   */
  async function screen(texts, { rejectLevel2 = false, onError } = {}) {
    try {
      const settings = await source.getSettings();
      if (!settings.sendCheck) {
        if (settings === SETTINGS_OFF && onError) onError();
        return null;
      }
      const lists = await source.getLists();
      if (onError && (!lists.level1 || !lists.level2)) onError();
      let found = 0;
      for (const text of texts) {
        if (typeof text !== "string" || text.length > SCREEN_MAX_LENGTH) continue;
        const { level } = checkText(text, lists);
        if (level === 1) return BLOCKED[1];
        if (level === 2 && rejectLevel2) found = 2;
      }
      return found ? BLOCKED[found] : null;
    } catch (err) {
      logger.warn("[contentFilter] screen failed", { code: err && err.code != null ? err.code : null });
      if (onError) onError();
      return null;
    }
  }

  return { screen };
}

module.exports = { createContentGate };
