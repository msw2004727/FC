"use strict";

/**
 * 公開文字送出前檢查（callable checkPublicText）：前端在寫入前先問一次「擋不擋」。
 * 判斷一律走 contentGate.screen；本檔不比對文字、不寫任何資料。
 * 記錄只有結果代號、kind 與耗時，不含內文、長度、命中詞或使用者代號。
 */

const { createRateLimiter } = require("./line-login-handoff");
const { SETTINGS_OFF } = require("./content-filter-words");

const KINDS = Object.freeze(["comment", "reply", "nickname", "event", "team"]);
const MAX_TEXTS = 6;
const MAX_TEXT_LENGTH = 2000;
const CHECK_LIMIT_PER_MINUTE = 30;
const WARM_LIMIT_PER_MINUTE = 10;
const OPTIONS = Object.freeze({
  region: "asia-east1", memory: "256MiB", timeoutSeconds: 20, minInstances: 0,
});

function createCheckPublicTextHandler({
  HttpsError, contentGate, source, logger = console, now = Date.now,
}) {
  // 頻率限制記在記憶體，每個執行個體各自計數，不是全站合計。
  const checkBucket = createRateLimiter({ limit: CHECK_LIMIT_PER_MINUTE, now });
  const warmBucket = createRateLimiter({ limit: WARM_LIMIT_PER_MINUTE, now });

  function parse(data) {
    const invalid = () => new HttpsError("invalid-argument", "invalid request");
    if (!data || typeof data !== "object") throw invalid();
    const { warm, kind, texts } = data;
    if (warm !== undefined && typeof warm !== "boolean") throw invalid();
    if (warm) {
      if (texts !== undefined) throw invalid();
      return { warm: true, kind: KINDS.includes(kind) ? kind : null };
    }
    if (!KINDS.includes(kind)) throw invalid();
    if (!Array.isArray(texts) || texts.length < 1 || texts.length > MAX_TEXTS) throw invalid();
    for (const text of texts) {
      if (typeof text !== "string" || text.length > MAX_TEXT_LENGTH) throw invalid();
    }
    return { warm: false, kind, texts };
  }

  // 暖機：讀一次設定，開關開著才讀詞庫。讀不到不丟錯。
  async function warmUp() {
    try {
      const { sendCheck } = await source.getSettings();
      if (sendCheck) await source.getLists();
    } catch (err) {
      logger.warn("[contentFilter] warm failed", { code: err && err.code != null ? err.code : null });
    }
  }

  async function check(texts) {
    let incomplete = false;
    const onError = () => { incomplete = true; };
    try {
      const settings = await source.getSettings();
      // SETTINGS_OFF 這個物件只在設定讀不到時出現；讀得到而沒開是另一個物件。
      if (!settings.sendCheck) return { result: settings === SETTINGS_OFF ? "failed_open" : "off" };
    } catch (err) {
      logger.warn("[contentFilter] screen failed", { code: err && err.code != null ? err.code : null });
      return { result: "failed_open" };
    }
    const blocked = await contentGate.screen(texts, { rejectLevel2: true, onError });
    if (!blocked) return { result: incomplete ? "failed_open" : "pass" };
    const { code } = blocked.details;
    return { result: code === "CONTENT_BLOCKED" ? "blocked" : "revise", code };
  }

  return async (request) => {
    const startedAt = now();
    const uid = request && request.auth && request.auth.uid;
    if (!uid) throw new HttpsError("unauthenticated", "sign in required");
    const { warm, kind, texts } = parse(request.data);
    const log = (result) => logger.info("[publicTextCheck]", { result, kind, ms: now() - startedAt });

    if (!(warm ? warmBucket : checkBucket).hit(uid)) {
      log("rate_limited");
      throw new HttpsError("resource-exhausted", "RATE_LIMITED");
    }
    if (warm) {
      await warmUp();
      log("warm");
      return { ok: true, warm: true };
    }
    const { result, code } = await check(texts);
    log(result);
    return code ? { ok: false, code } : { ok: true };
  };
}

function createCheckPublicTextCallable({ onCall, ...deps }) {
  return onCall({ ...OPTIONS }, createCheckPublicTextHandler(deps));
}

module.exports = {
  KINDS,
  MAX_TEXTS,
  MAX_TEXT_LENGTH,
  CHECK_LIMIT_PER_MINUTE,
  WARM_LIMIT_PER_MINUTE,
  OPTIONS,
  createCheckPublicTextHandler,
  createCheckPublicTextCallable,
};
