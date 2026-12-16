/**
 * Callable 外殼：身分取出、錯誤轉換（只回 code＋reason＋params，不回堆疊與內部訊息）。
 * 與 onCall 分開，讓單元測試不必載入 firebase-functions 執行環境。
 */
import { CpError } from './errors.js';
import { callerOf, type CpDeps } from './context.js';

export interface CallableErrorShape {
  code: CpError['code'] | 'internal';
  reason: string;
  params?: Record<string, string | number | boolean>;
}

export function toErrorShape(e: unknown): CallableErrorShape {
  if (e instanceof CpError) return { code: e.code, reason: e.reason, ...(e.params ? { params: e.params } : {}) };
  // Firestore 交易競爭過多等：不外露訊息
  return { code: 'internal', reason: 'INTERNAL' };
}

export type Handler = (deps: CpDeps, caller: ReturnType<typeof callerOf>, data: unknown) => Promise<unknown>;

/**
 * 審查帳號入口守門（3b 設計書 4.2，顧問 §3.1740）：token 有 reviewer 這個 key 且不是嚴格 false → 審查帳號。
 * 與主庫 functions/reviewer-guard.js 第一層語意相同（key 不存在或嚴格 false → 不適用；其他任何值 → 拒絕）。
 * token 讀取本身出錯時當成審查帳號（拒絕）。
 */
export function isReviewerToken(token: unknown): boolean {
  try {
    if (token === null || typeof token !== 'object') return false;
    if (!Object.prototype.hasOwnProperty.call(token, 'reviewer')) return false;
    return (token as Record<string, unknown>).reviewer !== false;
  } catch {
    return true;
  }
}

export const REVIEWER_DENIED = 'REVIEWER_DENIED';

/**
 * §3.2001／§3.2002（審查帳號權限比照一般會員）：已確定是審查帳號時，只有「旗標為布林 true、
 * reviewerExpiresAt 為有限數字且尚未到期」才放行，其餘一律拒絕（與主庫 reviewer-guard 第二層到期判斷同語意）。
 * 賽事庫不跨庫讀立即開關（與 firestore.asia-main.rules 一致），停用靠撤銷登入與 12 小時到期。
 * 現在時間取得失敗 → 拒絕。
 */
export function reviewerTokenAllowed(token: unknown, nowMs: () => number): boolean {
  try {
    if (token === null || typeof token !== 'object') return false;
    const t = token as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(t, 'reviewer') || t.reviewer !== true) return false;
    if (!Object.prototype.hasOwnProperty.call(t, 'reviewerExpiresAt')) return false;
    const exp = t.reviewerExpiresAt;
    if (typeof exp !== 'number' || !Number.isFinite(exp)) return false;
    const now = nowMs();
    return typeof now === 'number' && Number.isFinite(now) && now < exp;
  } catch {
    return false;
  }
}

export async function runCallable(
  deps: CpDeps,
  auth: { uid?: unknown; token?: Record<string, unknown> } | null | undefined,
  data: unknown,
  handler: Handler
): Promise<{ ok: true; result: unknown } | { ok: false; error: CallableErrorShape; cause: unknown }> {
  try {
    // 三支入口：審查帳號未過期才比照一般會員放行，否則拒絕；在任何讀取之前（零讀取）。
    if (auth && isReviewerToken(auth.token) && !reviewerTokenAllowed(auth.token, () => deps.now().getTime())) {
      throw new CpError('permission-denied', REVIEWER_DENIED);
    }
    const caller = callerOf(auth);
    return { ok: true, result: await handler(deps, caller, data) };
  } catch (e) {
    return { ok: false, error: toErrorShape(e), cause: e };
  }
}
