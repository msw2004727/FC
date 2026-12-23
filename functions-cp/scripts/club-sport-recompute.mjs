/**
 * 俱樂部賽事數據「只計相同運動」一次性重算 CLI（核心在 src/cp/club-sport-recompute.ts，先 npm run build 產生 lib）。
 * 預設只算不寫，只印數量。
 * 正式寫入：--apply --confirm-count <只算時的受影響場數> --backup <檔案>；要另外授權（R-SAFE-013）。
 * 備份檔是俱樂部層級的舊數字，不含成員；檔案已存在就停，不覆蓋。
 * 只用站長本人登入後的既有 ADC；設了 GOOGLE_APPLICATION_CREDENTIALS 就拒絕。
 */
import { writeFileSync } from 'node:fs';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import {
  PAIR_MAX, applyClubSportRecompute, clubSportSnapshot, parseClubSportArgs, planClubSportRecompute
} from '../lib/cp/club-sport-recompute.js';

const PROJECT_ID = 'fc-football-6c8dc';

async function main() {
  const args = parseClubSportArgs(process.argv.slice(2), process.env);
  const app = initializeApp({ projectId: PROJECT_ID });
  const deps = { db: getFirestore(app, 'asia-main'), mainDb: getFirestore(app), now: () => new Date() };
  const plan = await planClubSportRecompute(deps);
  const { pairs, ...counts } = plan;
  console.log(`模式 ${args.apply ? 'apply' : '只算不寫'}｜專案 ${PROJECT_ID}`);
  console.log(counts);
  if (!args.apply) return;
  if (args.confirmCount !== plan.affectedComps) throw new Error('CONFIRM_COUNT_MISMATCH');
  const batch = pairs.slice(0, PAIR_MAX);
  writeFileSync(args.backup, JSON.stringify(await clubSportSnapshot(deps, batch), null, 2), { flag: 'wx' });
  console.log(await applyClubSportRecompute(deps, plan, args.confirmCount));
}

main().catch(err => {
  // 只印代碼：Firestore 錯誤訊息可能帶文件路徑
  console.error(`[club-sport-recompute] 失敗：${/^[A-Z_]+$/.test(String(err?.message)) ? err.message : err?.code ?? err?.name ?? 'Error'}`);
  process.exitCode = 1;
});
