"use strict";

/**
 * 審查帳號 Callable 入口守門（3b 審查專用登入 B2；設計書 4.3，顧問 §3.1740 T3、T4、第 1 點）
 *
 * functions/index.js 把 firebase-functions 的 onCall 換成本檔產生的版本，所有 Callable 都經過這裡。三種包裝：
 *   1. 預設 onCall(opts, handler)：審查帳號一律拒絕（permission-denied），handler 不執行、零讀寫；
 *      一般使用者（token 沒有 reviewer 這個 key，或為嚴格 false）照常執行，只多一次純函式判斷。
 *   2. onCall.named(name, opts, handler, namedOptions)：以匯出名評估白名單；allow 才執行、demo 回 { reviewerDemo: true }、其餘拒絕。
 *      目前 registerForEvent、cancelRegistration 以 onCall.named 搭配 targetOf（只判斷 eventId 是否為示範活動）使用；
 *      accountDeletionSelf 以 onCall.named 不帶 targetOf 使用（白名單 demo_response_only，審查帳號一律回示範值，§3.1924）。
 *   3. onCall.authIndependent(name, opts, handler)：只給登入類（AUTH_INDEPENDENT_CALLABLES 恰好四支）。
 *      不評估、不讀 request.auth，handler 原樣交給 firebase。理由：用戶端 SDK 會自動附上目前登入者的憑證，
 *      審查帳號 12 小時到期後重新登入時帶的是過期憑證，走預設版本會永遠登不回來。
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
// 不經守門的登入類 Callable：恰好這四支，名單以外一律不得使用 authIndependent。
const AUTH_INDEPENDENT_CALLABLES = Object.freeze([
  "createCustomToken",
  "lineLoginHandoff",
  "issueQaTestToken",
  "issueReviewerToken",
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
} = {}) {
  if (typeof rawOnCall !== "function") throw new TypeError("onCall is required");
  if (typeof HttpsError !== "function") throw new TypeError("HttpsError is required");

  function decide(request, mode, operation, targetOf) {
    try {
      const evaluateInput = {
        claims: request && request.auth ? request.auth.token : undefined,
        nowMs: now(),
        operation,
      };
      if (targetOf !== undefined) {
        let target = {};
        if (hasReviewerKey(request)) {
          let raw;
          let failed = false;
          try {
            raw = targetOf(request);
          } catch (_) {
            failed = true;
          }
          if (!failed) {
            if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
              target = raw;
            } else {
              failed = true;
            }
          }
          if (failed) {
            try {
              if (logger && typeof logger.warn === "function") {
                logger.warn("[reviewerGuard] target_failed", { mode, operation });
              }
            } catch (_) {
              // 記錄器故障不得改變結果
            }
          }
        }
        evaluateInput.targetIsDemo = target.targetIsDemo;
      }
      const out = evaluate(evaluateInput);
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

  function deny(mode, operation, reason) {
    if (logger && typeof logger.warn === "function") {
      logger.warn("[reviewerGuard] denied", { mode, operation, reason });
    }
    return new HttpsError("permission-denied", REVIEWER_DENIED_MESSAGE);
  }

  function guardedOnCall(...args) {
    const { opts, handler } = splitArgs(args);
    if (typeof handler !== "function") throw new TypeError("handler is required");
    const wrapped = async function reviewerGuardedHandler(request, ...rest) {
      const out = decide(request, MODES.DENY, DEFAULT_OPERATION);
      if (out.decision === DECISIONS.NOT_APPLICABLE) return handler(request, ...rest);
      throw deny(MODES.DENY, DEFAULT_OPERATION, out.reason);
    };
    return callRaw(rawOnCall, opts, tagMode(wrapped, MODES.DENY));
  }

  guardedOnCall.named = function named(name, ...args) {
    if (typeof name !== "string" || !name) throw new TypeError("named onCall requires a name");
    const namedOptions = args.length >= 3 ? args[2] : undefined;
    const { opts, handler } = splitArgs(args.slice(0, 2));
    if (typeof handler !== "function") throw new TypeError("handler is required");
    let targetOf;
    if (namedOptions !== undefined) {
      if (namedOptions === null || typeof namedOptions !== "object" || Array.isArray(namedOptions)) {
        throw new TypeError("named options invalid");
      }
      if (namedOptions.targetOf !== undefined && typeof namedOptions.targetOf !== "function") {
        throw new TypeError("named options invalid");
      }
      targetOf = namedOptions.targetOf;
    }
    const wrapped = async function reviewerNamedHandler(request, ...rest) {
      const out = decide(request, MODES.NAMED, name, targetOf);
      if (out.decision === DECISIONS.NOT_APPLICABLE || out.decision === DECISIONS.ALLOW) {
        return handler(request, ...rest);
      }
      if (out.decision === DECISIONS.DEMO) return { reviewerDemo: true };
      throw deny(MODES.NAMED, name, out.reason);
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
  hasReviewerKey,
};
