"use strict";

/**
 * 審查帳號 Callable 入口守門（3b 審查專用登入 B2；設計書 4.3，顧問 §3.1740 T3、T4、第 1 點）
 *
 * §3.2001／§3.2002（審查帳號權限比照一般會員）起：未過期審查帳號預設放行，只有 reviewer-guard.js 的
 * REVIEWER_DENYLIST 例外；放行前再讀一次立即開關 reviewerLogin/config.enabled（取代原「預設全拒＋白名單」）。
 *
 * functions/index.js 把 firebase-functions 的 onCall 換成本檔產生的版本，所有 Callable 都經過這裡。三種包裝：
 *   1. 預設 onCall(opts, handler)：以 DEFAULT_OPERATION 評估；審查帳號未過期且開關開著才執行 handler，
 *      否則 permission-denied（REVIEWER_DENIED）、handler 不執行。
 *      一般使用者（token 沒有 reviewer 這個 key，或為嚴格 false）照常執行，只多一次純函式判斷、零讀取。
 *   2. onCall.named(name, opts, handler)：以匯出名評估；allow 執行、demo 回 { reviewerDemo: true }、其餘拒絕。
 *      目前有 DENYLIST 條目的是 accountDeletionSelf（demo，§3.1924）與 commitMainIdentityAvatar（deny）；registerForEvent、cancelRegistration
 *      仍用 named 包裝但沒有條目，結果與預設包裝相同。
 *   3. onCall.authIndependent(name, opts, handler)：只給登入類（AUTH_INDEPENDENT_CALLABLES 恰好七支）。
 *      不評估、不讀 request.auth，handler 原樣交給 firebase。理由：用戶端 SDK 會自動附上目前登入者的憑證，
 *      審查帳號 12 小時到期後重新登入時帶的是過期憑證，走預設版本會永遠登不回來。
 *
 * 立即開關：createReviewerCallGuard 的 isReviewerEnabled（async，回 true 才算開）只在審查帳號判定為 allow／demo 時才呼叫，
 * 每次都讀、不快取（關閉立即生效；只有審查帳號會多一次讀取，一般使用者零讀取）。讀取丟例外、回傳不是嚴格 true、
 * 或沒有提供 isReviewerEnabled 一律當關閉（fail-closed）。
 *
 * 守門失效方向（§3.1740 第 1 點）：evaluateReviewerGuard 自己丟例外時，token 帶 reviewer key 的一律拒絕，
 * 沒帶的一般使用者照常放行；連 key 都判斷不了時拒絕。
 */

const { evaluateReviewerGuard, DECISIONS, REVIEWER_FLAG_CLAIM } = require("./reviewer-guard");

const DEFAULT_OPERATION = "<default>";
const REVIEWER_DENIED_MESSAGE = "REVIEWER_DENIED";

const GUARD_MODE = Symbol.for("toosterx.reviewerGuardMode");
const MODES = Object.freeze({
  DENY: "deny",
  NAMED: "named",
  AUTH_INDEPENDENT: "auth_independent",
});
// 不經守門的登入類 Callable：恰好這七支，名單以外一律不得使用 authIndependent。
const AUTH_INDEPENDENT_CALLABLES = Object.freeze([
  "createCustomToken",
  "lineLoginHandoff",
  "issueQaTestToken",
  "issueReviewerToken",
  "issueLoginNonce",
  "createLineAppCustomToken",
  "createAppleCustomToken",
]);

function hasReviewerKey(request) {
  const token = request && request.auth ? request.auth.token : undefined;
  if (token === null || typeof token !== "object") return false;
  if (!Object.prototype.hasOwnProperty.call(token, REVIEWER_FLAG_CLAIM)) return false;
  return token[REVIEWER_FLAG_CLAIM] !== false;
}

function tagMode(handler, mode, name) {
  Object.defineProperty(handler, GUARD_MODE, {
    value: Object.freeze({ mode, name: name || null }),
    enumerable: false,
  });
  return handler;
}

function splitArgs(args) {
  // firebase onCall 支援 onCall(handler) 與 onCall(opts, handler)
  return args.length >= 2 ? { opts: args[0], handler: args[1] } : { opts: undefined, handler: args[0] };
}

function callRaw(rawOnCall, opts, handler) {
  return opts === undefined ? rawOnCall(handler) : rawOnCall(opts, handler);
}

function createReviewerCallGuard({
  onCall: rawOnCall,
  HttpsError,
  logger,
  evaluate = evaluateReviewerGuard,
  now = Date.now,
  isReviewerEnabled,
} = {}) {
  if (typeof rawOnCall !== "function") throw new TypeError("onCall is required");
  if (typeof HttpsError !== "function") throw new TypeError("HttpsError is required");

  function decide(request, mode, operation) {
    try {
      const out = evaluate({
        claims: request && request.auth ? request.auth.token : undefined,
        nowMs: now(),
        operation,
      });
      return out && typeof out.decision === "string"
        ? out : { decision: DECISIONS.DENY, reason: "guard_result_invalid" };
    } catch (err) {
      let reviewer = true;
      try {
        reviewer = hasReviewerKey(request);
      } catch (_) {
        reviewer = true;
      }
      if (logger && typeof logger.error === "function") {
        logger.error("[reviewerGuard] evaluate_failed", {
          mode, operation, reviewerKey: reviewer, error: String(err && err.message || err),
        });
      }
      return reviewer
        ? { decision: DECISIONS.DENY, reason: "guard_error" }
        : { decision: DECISIONS.NOT_APPLICABLE, reason: "guard_error_not_reviewer" };
    }
  }

  // 立即開關（fail-closed）：只在審查帳號將被放行或回示範時呼叫
  async function switchOn(mode, operation) {
    if (typeof isReviewerEnabled !== "function") return false;
    try {
      return (await isReviewerEnabled()) === true;
    } catch (err) {
      try {
        if (logger && typeof logger.error === "function") {
          logger.error("[reviewerGuard] switch_read_failed", { mode, operation, error: String(err && err.message || err) });
        }
      } catch (_) {
        // 記錄器故障不得改變結果
      }
      return false;
    }
  }

  function deny(mode, operation, reason) {
    if (logger && typeof logger.warn === "function") {
      logger.warn("[reviewerGuard] denied", { mode, operation, reason });
    }
    return new HttpsError("permission-denied", REVIEWER_DENIED_MESSAGE);
  }

  // 回傳 "run"｜"demo"；拒絕時丟 HttpsError
  async function gate(request, mode, operation) {
    const out = decide(request, mode, operation);
    if (out.decision === DECISIONS.NOT_APPLICABLE) return "run";
    if (out.decision !== DECISIONS.ALLOW && out.decision !== DECISIONS.DEMO) throw deny(mode, operation, out.reason);
    if (!(await switchOn(mode, operation))) throw deny(mode, operation, "switch_off");
    return out.decision === DECISIONS.ALLOW ? "run" : "demo";
  }

  function guardedOnCall(...args) {
    const { opts, handler } = splitArgs(args);
    if (typeof handler !== "function") throw new TypeError("handler is required");
    const wrapped = async function reviewerGuardedHandler(request, ...rest) {
      const verdict = await gate(request, MODES.DENY, DEFAULT_OPERATION);
      // 預設包裝沒有 demo 條目；保險起見 demo 也不執行 handler
      if (verdict === "demo") return { reviewerDemo: true };
      return handler(request, ...rest);
    };
    return callRaw(rawOnCall, opts, tagMode(wrapped, MODES.DENY));
  }

  guardedOnCall.named = function named(name, ...args) {
    if (typeof name !== "string" || !name) throw new TypeError("named onCall requires a name");
    if (args.length >= 3) throw new TypeError("named options are no longer supported");
    const { opts, handler } = splitArgs(args);
    if (typeof handler !== "function") throw new TypeError("handler is required");
    const wrapped = async function reviewerNamedHandler(request, ...rest) {
      const verdict = await gate(request, MODES.NAMED, name);
      if (verdict === "demo") return { reviewerDemo: true };
      return handler(request, ...rest);
    };
    return callRaw(rawOnCall, opts, tagMode(wrapped, MODES.NAMED, name));
  };

  guardedOnCall.authIndependent = function authIndependent(name, ...args) {
    if (!AUTH_INDEPENDENT_CALLABLES.includes(name)) {
      throw new Error(`authIndependent is not allowed for ${String(name)}`);
    }
    const { opts, handler } = splitArgs(args);
    if (typeof handler !== "function") throw new TypeError("handler is required");
    return callRaw(rawOnCall, opts, tagMode(handler, MODES.AUTH_INDEPENDENT, name));
  };

  // 給以工廠注入 onCall 的模組（line-login-handoff、qa-test-mode）：回傳一個 (opts, handler) 形狀的 onCall。
  guardedOnCall.authIndependentFor = function authIndependentFor(name) {
    if (!AUTH_INDEPENDENT_CALLABLES.includes(name)) {
      throw new Error(`authIndependent is not allowed for ${String(name)}`);
    }
    return (...args) => guardedOnCall.authIndependent(name, ...args);
  };

  return guardedOnCall;
}

module.exports = {
  AUTH_INDEPENDENT_CALLABLES,
  DEFAULT_OPERATION,
  GUARD_MODE,
  MODES,
  REVIEWER_DENIED_MESSAGE,

  createReviewerCallGuard,
};
