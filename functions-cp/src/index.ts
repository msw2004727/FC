/**
 * 賽事 codebase（functions-cp）進入點。第 2 步：cpHost、cpEntry、cpParticipant 三支分組 Callable；
 * 第 3 步：觸發器 cpOnMatchWritten（積分增量重算、摘要片、末場確認結束）。
 * 第 4 步 K3：cpOnScorerWritten（接手稽核）。射手榜與冠軍名在 cpOnMatchWritten 的處理函式。
 * 名單職務同步：cpOnStaffWritten、cpOnRosterPrivateWritten、cpOnClubMirrorWritten
 * （公開名單 cpRoles、clubRole，見 cp/roster-roles.ts）。
 * cpAdminOps 在主 codebase（§6.1）。尚未部署（G5 另送裁）；firebase.json 多 codebase 設定屬 G2。
 */
import { initializeApp, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions/v2';
import { HttpsError, onCall, type CallableOptions, type CallableRequest } from 'firebase-functions/v2/https';
import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import { handleMatchWritten } from './cp/match-trigger.js';
import { handleScorerWritten } from './cp/scorer-trigger.js';
import { handleClubMirrorWritten, handleRosterPrivateWritten, handleStaffWritten } from './cp/roster-roles.js';
import { runCallable, type Handler } from './cp/callable.js';
import type { CpDeps } from './cp/context.js';
import { handleCpEntry } from './cp/entry.js';
import { handleCpHost } from './cp/host.js';
import { adminStorage } from './cp/storage-admin.js';
import { handleCpParticipant } from './cp/participant.js';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { runDaily, dailyOptionsFromEnv } from './cp/daily.js';
import { handleRemovalRequest } from './cp/removal-request.js';
import {
  handleClubDirty,
  onCompWrittenForClubs,
  onEntryWrittenForClubs,
  onStandingWrittenForClubs,
  onStatsWrittenForClubs
} from './cp/club-stats-worker.js';

export const CP_DATABASE_ID = 'asia-main';

let deps: CpDeps | null = null;
function storageBuckets(): string[] {
  let projectId: string | undefined;
  let storageBucket: string | undefined;
  try {
    const cfg = JSON.parse(process.env.FIREBASE_CONFIG ?? '{}') as { projectId?: unknown; storageBucket?: unknown };
    if (typeof cfg.projectId === 'string') projectId = cfg.projectId;
    if (typeof cfg.storageBucket === 'string') storageBucket = cfg.storageBucket;
  } catch {
    // 格式不對當空物件
  }
  const out = new Set<string>();
  if (projectId) out.add(`${projectId}-asia-east1`);
  if (storageBucket) out.add(storageBucket);
  return [...out];
}

function getDeps(): CpDeps {
  if (!deps) {
    const app = getApps()[0] ?? initializeApp();
    deps = {
      db: getFirestore(app, CP_DATABASE_ID),
      mainDb: getFirestore(app),
      now: () => new Date(),
      storage: adminStorage(app, storageBuckets())
    };
  }
  return deps;
}

const OPTIONS: CallableOptions = {
  region: 'asia-east1',
  memory: '256MiB',
  timeoutSeconds: 60,
  minInstances: 0,
  maxInstances: 10,
  concurrency: 40
};

function wrap(name: string, handler: Handler) {
  return onCall(OPTIONS, async (req: CallableRequest) => {
    const out = await runCallable(getDeps(), req.auth ? { uid: req.auth.uid, token: req.auth.token } : null, req.data, handler);
    if (out.ok) return out.result;
    if (out.error.code === 'internal') {
      // 只記錯誤類型與動作名，不記輸入（可能含真名、生日）
      const action = (req.data && typeof req.data === 'object' && typeof (req.data as { action?: unknown }).action === 'string')
        ? (req.data as { action: string }).action : '';
      logger.error(`${name} internal`, { action, error: (out.cause as Error)?.name ?? 'Error' });
    }
    throw new HttpsError(out.error.code, out.error.reason, out.error.params ? { reason: out.error.reason, ...out.error.params } : { reason: out.error.reason });
  });
}

export const cpHost = wrap('cpHost', handleCpHost);
export const cpEntry = wrap('cpEntry', handleCpEntry);
export const cpParticipant = wrap('cpParticipant', handleCpParticipant);

/**
 * §6.2 cpOnMatchWritten：只監聽 asia-main 的場次；status／score／rev／時間場地等變動才處理（§6.4）。
 * 失敗時拋出讓平台重試（處理函式冪等：每次都讀目前狀態重算）。
 */
export const cpOnMatchWritten = onDocumentWritten({
  document: 'competitions/{cid}/matches/{mtId}',
  database: CP_DATABASE_ID,
  region: 'asia-east1',
  memory: '256MiB',
  timeoutSeconds: 60,
  minInstances: 0,
  maxInstances: 10,
  retry: true
}, async event => {
  const before = event.data?.before?.exists ? event.data.before.data() ?? null : null;
  const after = event.data?.after?.exists ? event.data.after.data() ?? null : null;
  try {
    await handleMatchWritten(getDeps(), event.params.cid, event.params.mtId, before, after);
  } catch (e) {
    // 資料錯誤（TypeError／RangeError，例如場次欄位壞掉）重試也不會好：記 log 後吞掉，避免連續重試 7 天
    // （Opus 終審 P3-6）。交易衝突、逾時等其他錯誤照拋，讓平台重試（處理函式冪等）。
    if (e instanceof TypeError || e instanceof RangeError) {
      // cid／mtId 是隨機 id、不是個資；上線後要對這條 log 設告警（TypeError 也可能是程式錯誤）
      logger.error('cpOnMatchWritten data error', { cid: event.params.cid, mtId: event.params.mtId, error: e.name, message: e.message.slice(0, 200) });
      return;
    }
    throw e;
  }
});

/**
 * K3 接手稽核：只監聽記分者控制文件。建立或換人時寫私密稽核；刪除與同一人不寫。
 * 失敗時拋出讓平台重試（同 id 已存在則不寫）。資料錯誤記 log 後吞掉。
 */
export const cpOnScorerWritten = onDocumentWritten({
  document: 'competitions/{cid}/matches/{mtId}/control/scorer',
  database: CP_DATABASE_ID,
  region: 'asia-east1',
  memory: '256MiB',
  timeoutSeconds: 60,
  minInstances: 0,
  maxInstances: 10,
  retry: true
}, async event => {
  const before = event.data?.before?.exists ? event.data.before.data() ?? null : null;
  const after = event.data?.after?.exists ? event.data.after.data() ?? null : null;
  try {
    await handleScorerWritten(getDeps(), event.params.cid, event.params.mtId, before, after);
  } catch (e) {
    if (e instanceof TypeError || e instanceof RangeError) {
      logger.error('cpOnScorerWritten data error', { cid: event.params.cid, mtId: event.params.mtId, error: e.name, message: e.message.slice(0, 200) });
      return;
    }
    throw e;
  }
});

/**
 * 名單職務同步（公開名單 roster/{plId}.cpRoles、clubRole）。
 * 三支都只寫 roster 的 cpRoles、clubRole 兩個欄位，處理函式冪等（每次讀目前狀態重算）。
 * staff：職務（正規化後）有變才同步；rosterPrivate：只有 uid 有變才同步，判斷在任何讀取之前；
 * club 鏡像：只處理俱樂部職位有變的差集 uid，只寫進行中賽事。三支共用同一份觸發器設定。
 * 資料錯誤記 log 後吞掉；log 只帶 cid（與 plId），不帶 uid，也不帶錯誤訊息（訊息可能含文件路徑）。
 */
const ROSTER_ROLES_TRIGGER = {
  database: CP_DATABASE_ID,
  region: 'asia-east1',
  memory: '256MiB' as const,
  timeoutSeconds: 60,
  minInstances: 0,
  maxInstances: 10,
  retry: true
};

export const cpOnStaffWritten = onDocumentWritten({
  ...ROSTER_ROLES_TRIGGER,
  document: 'competitions/{cid}/staff/{uid}'
}, async event => {
  const before = event.data?.before?.exists ? event.data.before.data() ?? null : null;
  const after = event.data?.after?.exists ? event.data.after.data() ?? null : null;
  try {
    await handleStaffWritten(getDeps(), event.params.cid, event.params.uid, before, after);
  } catch (e) {
    if (e instanceof TypeError || e instanceof RangeError) {
      logger.error('cpOnStaffWritten data error', { cid: event.params.cid, error: e.name });
      return;
    }
    throw e;
  }
});

export const cpOnRosterPrivateWritten = onDocumentWritten({
  ...ROSTER_ROLES_TRIGGER,
  document: 'competitions/{cid}/rosterPrivate/{plId}'
}, async event => {
  const before = event.data?.before?.exists ? event.data.before.data() ?? null : null;
  const after = event.data?.after?.exists ? event.data.after.data() ?? null : null;
  try {
    await handleRosterPrivateWritten(getDeps(), event.params.cid, event.params.plId, before, after);
  } catch (e) {
    if (e instanceof TypeError || e instanceof RangeError) {
      logger.error('cpOnRosterPrivateWritten data error', { cid: event.params.cid, plId: event.params.plId, error: e.name });
      return;
    }
    throw e;
  }
});

export const cpOnClubMirrorWritten = onDocumentWritten({
  ...ROSTER_ROLES_TRIGGER,
  document: 'cpClubs/{teamId}'
}, async event => {
  const before = event.data?.before?.exists ? event.data.before.data() ?? null : null;
  const after = event.data?.after?.exists ? event.data.after.data() ?? null : null;
  try {
    await handleClubMirrorWritten(getDeps(), event.params.teamId, before, after);
  } catch (e) {
    if (e instanceof TypeError || e instanceof RangeError) {
      logger.error('cpOnClubMirrorWritten data error', { team: event.params.teamId.slice(0, 13), error: e.name });
      return;
    }
    throw e;
  }
});

/**
 * 個資移除與保存期限每日排程（設計卡 ① §4.4）：續跑移除工作、等待項目到期、檢舉 180 天清除、稽核 expireAt 回填。
 * 預設只計數（CP_DAILY_DRY_RUN 不是 '0' 就不寫）；正式開啟 D7、回填 D4／D5 各自另送站長。
 */
export const cpDaily = onSchedule({
  schedule: '0 4 * * *',
  timeZone: 'Asia/Taipei',
  region: 'asia-east1',
  memory: '256MiB',
  timeoutSeconds: 540,
  maxInstances: 1,
  retryCount: 0
}, async () => {
  const report = await runDaily(getDeps(), dailyOptionsFromEnv(process.env));
  logger.info('cpDaily', report);
});

// ── 俱樂部賽事數據（計畫書 v2.1 §3.4、§3.5；顧問 §3.1365）────────────────────────
// 四支輕觸發器只比欄位、寫髒標記（無關變動 0 讀）；工作者 cpOnClubDirty 重算正本與投影到主庫。
// 全部 minInstances 0（不增加暖機費）；retry：處理函式冪等（每次讀目前來源整段重算）。
const CLUB_TRIGGER_BASE = {
  database: CP_DATABASE_ID,
  region: 'asia-east1',
  memory: '256MiB' as const,
  timeoutSeconds: 60,
  minInstances: 0,
  maxInstances: 5,
  retry: true
};

function dataOf(snap: { exists?: boolean; data?: () => Record<string, unknown> | undefined } | undefined): Record<string, unknown> | null {
  return snap?.exists ? snap.data?.() ?? null : null;
}

async function swallowDataError(name: string, ctx: Record<string, string>, run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (e) {
    // 資料錯誤（TypeError／RangeError）重試也不會好：記 log 後吞掉（同 cpOnMatchWritten）；標記留著給每日對帳。
    if (e instanceof TypeError || e instanceof RangeError) {
      logger.error(`${name} data error`, { ...ctx, error: e.name, message: e.message.slice(0, 200) });
      return;
    }
    throw e;
  }
}

export const cpClubMarkStanding = onDocumentWritten({ ...CLUB_TRIGGER_BASE, document: 'competitions/{cid}/standings/{stId}' }, async event => {
  await swallowDataError('cpClubMarkStanding', { cid: event.params.cid }, () =>
    onStandingWrittenForClubs(getDeps(), event.params.cid, dataOf(event.data?.before), dataOf(event.data?.after)));
});

export const cpClubMarkStats = onDocumentWritten({ ...CLUB_TRIGGER_BASE, document: 'competitions/{cid}/stats/{dvId}' }, async event => {
  await swallowDataError('cpClubMarkStats', { cid: event.params.cid }, () =>
    onStatsWrittenForClubs(getDeps(), event.params.cid, event.params.dvId, dataOf(event.data?.before), dataOf(event.data?.after)));
});

export const cpClubMarkEntry = onDocumentWritten({ ...CLUB_TRIGGER_BASE, document: 'competitions/{cid}/entries/{enId}' }, async event => {
  await swallowDataError('cpClubMarkEntry', { cid: event.params.cid }, () =>
    onEntryWrittenForClubs(getDeps(), event.params.cid, dataOf(event.data?.before), dataOf(event.data?.after)));
});

export const cpClubMarkComp = onDocumentWritten({ ...CLUB_TRIGGER_BASE, document: 'competitions/{cid}' }, async event => {
  await swallowDataError('cpClubMarkComp', { cid: event.params.cid }, () =>
    onCompWrittenForClubs(getDeps(), event.params.cid, dataOf(event.data?.before), dataOf(event.data?.after)));
});

/**
 * 刪帳號自動觸發賽事庫移除（顧問 §3.1840）：主庫在 cp_removal 步驟寫 cpRemovalRequests/{reqId}，這裡核對後排入並當場跑第一輪，
 * 跑不完以 round 自我續跑（上限 12 輪）。拒絕一律正常結束；讀寫失敗等暫時性錯誤往外丟讓平台重試（處理函式冪等）。
 * 資料錯誤（TypeError／RangeError）重試也不會好：只記 reqId 前 10 碼與錯誤類型後吞掉（不記訊息，避免帶到 uid）。
 */
export const cpOnRemovalRequest = onDocumentWritten({
  database: CP_DATABASE_ID,
  region: 'asia-east1',
  document: 'cpRemovalRequests/{reqId}',
  memory: '256MiB',
  timeoutSeconds: 120,
  minInstances: 0,
  maxInstances: 2,
  retry: true
}, async event => {
  const reqId = String(event.params.reqId);
  try {
    await handleRemovalRequest(getDeps(), reqId, dataOf(event.data?.before), dataOf(event.data?.after));
  } catch (e) {
    if (e instanceof TypeError || e instanceof RangeError) {
      logger.error('cpOnRemovalRequest data error', { req: reqId.slice(0, 10), error: e.name });
      return;
    }
    throw e;
  }
});

/** 工作者：第一次在 functions-cp 寫主庫（clubCompStats／clubCompMembers）。刪除事件 0 讀 0 寫。 */
export const cpOnClubDirty = onDocumentWritten({ ...CLUB_TRIGGER_BASE, document: 'cpClubDirty/{key}', timeoutSeconds: 120 }, async event => {
  await swallowDataError('cpOnClubDirty', { key: String(event.params.key).slice(0, 20) }, () =>
    handleClubDirty(getDeps(), event.params.key, dataOf(event.data?.after)));
});
