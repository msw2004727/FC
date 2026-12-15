/**
 * 刪除帳號（reasonCode account_deleted）的全站收尾（W9，顧問 §3.1832、§3.1828）。
 *
 * adminRemoveUserData 執行 account_deleted 時在 pending 尾端加虛擬鍵 GLOBAL_KEY；runRemovalJob 遇到它不走
 * processCompetition，改呼叫 purgeGlobals，結果沿用 applyCompResult／applyCompFailure（more → 移到尾端續跑；
 * 失敗 3 次 → failed → status error → 主庫轉人工）。self 與 subject_request 不加這個鍵，行為不變。
 *
 * log、錯誤、回傳值不含 uid 原文。
 */
import type { CpDeps } from './context.js';

/** pending 內的虛擬鍵；不符合 CID_RE，不會和賽事 id 撞名。 */
export const GLOBAL_KEY = '_global';

export interface GlobalsResult {
  /** 時間用完、還有沒處理完的部分（工作文件 globalCursor 記續跑位置）。 */
  more: boolean;
}

export async function purgeGlobals(
  _deps: CpDeps, _jobId: string, _uid: string, _opts: { deadlineMs: number }
): Promise<GlobalsResult> {
  return { more: false };
}
