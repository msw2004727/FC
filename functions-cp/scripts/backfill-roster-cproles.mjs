/**
 * 名單職務 cpRoles 回填 CLI（核心在 src/cp/roster-roles.ts，先 npm run build 產生 lib）。
 * 預設 dry-run：只印賽事數、staff 文件數、有職務的 staff 數、預計寫入列數、讀取數，不寫任何文件。
 * 正式寫入：--apply --confirm-count <dry-run 的預計寫入列數>；數字不一致就停。正式寫入要另外授權（R-SAFE-013）。
 * 只用站長本人登入後的既有 ADC；設了 GOOGLE_APPLICATION_CREDENTIALS 就拒絕。
 * 輸出不印 uid、plId、cid 原文（指定 --cid 時也只印遮罩）。
 */
import { pathToFileURL } from 'node:url';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { parseCpRolesBackfillArgs, planRosterCpRolesBackfill } from '../lib/cp/roster-roles.js';
import { maskCid } from '../lib/cp/jersey-backfill.js';

const PROJECT_ID = 'fc-football-6c8dc';

function print(label, r) {
  console.log(`${label}：賽事 ${r.comps} 場、staff 文件 ${r.staffDocs} 份（有賽事職務 ${r.staffWithRoles} 份）、${r.apply ? '已寫入' : '預計寫入'} ${r.rows} 列、讀取 ${r.reads}`);
}

async function main() {
  const args = parseCpRolesBackfillArgs(process.argv.slice(2), process.env);
  const app = getApps().length ? getApps()[0] : initializeApp({ projectId: PROJECT_ID });
  const deps = { db: getFirestore(app, 'asia-main'), mainDb: getFirestore(app), now: () => new Date() };
  const scope = args.cids ? args.cids.map(maskCid).join('、') : '全部賽事';
  console.log(`模式 ${args.apply ? 'apply' : 'dry-run'}｜專案 ${PROJECT_ID}｜範圍 ${scope}`);

  const plan = await planRosterCpRolesBackfill(deps, { cids: args.cids ?? undefined, apply: false });
  print('dry-run', plan);
  if (!args.apply) return;
  if (args.confirmCount !== plan.rows) throw new Error('CONFIRM_COUNT_MISMATCH');
  const done = await planRosterCpRolesBackfill(deps, { cids: args.cids ?? undefined, apply: true });
  print('apply', done);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => {
    // 只印錯誤代碼或名稱（本腳本自己丟的大寫代碼照印）：Firestore 錯誤訊息可能帶文件路徑
    console.error(`[backfill-roster-cproles] 失敗：${err && /^[A-Z_]+$/.test(String(err.message)) ? err.message : (err && (err.code ?? err.name)) || 'Error'}`);
    process.exitCode = 1;
  });
}
