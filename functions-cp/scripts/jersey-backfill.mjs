/**
 * 背號第四階段：舊名單批次改號 CLI。
 * 只用站長本人登入後的既有 ADC；若設了 GOOGLE_APPLICATION_CREDENTIALS 就拒絕。
 * dry-run 預設；--apply 需 --limit 與 --confirm-count；--restore <備份檔> 還原。
 * 輸出一律遮罩：只印 maskCid、筆數、跳過原因統計、teamsConfirmedAffected；不印 uid、名字、plId、enId 原文。
 */
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import {
  planBackfill,
  applyBackfill,
  restoreBackfill,
  maskCid
} from '../lib/cp/jersey-backfill.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DOCS_DIR = path.resolve(REPO_ROOT, 'docs');
const DEFAULT_OUT_DIR = path.resolve(DOCS_DIR, 'reports', 'jersey-backfill');
const PROJECT_ID = 'fc-football-6c8dc';
const LIMIT_MAX = 500;

function isPathUnder(child, parent) {
  const c = path.resolve(child);
  const p = path.resolve(parent);
  return c === p || c.startsWith(p + path.sep);
}

function parseArgs(argv, env = {}) {
  if (typeof env.GOOGLE_APPLICATION_CREDENTIALS === 'string' && env.GOOGLE_APPLICATION_CREDENTIALS.length > 0) {
    throw new Error('KEY_FILE_NOT_ALLOWED');
  }
  const tokens = Array.isArray(argv) ? argv.slice(2) : [];
  const out = { apply: false, restore: null, limit: null, cids: null, confirmCount: null, outDir: DEFAULT_OUT_DIR };
  const value = (i, code) => {
    const v = tokens[i + 1];
    if (typeof v !== 'string' || v === '' || v.startsWith('--')) throw new Error(code);
    return v;
  };
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t === '--apply') out.apply = true;
    else if (t === '--cid') {
      const list = value(i, 'MISSING_CID').split(',').map(s => s.trim()).filter(Boolean);
      if (list.length === 0) throw new Error('INVALID_CID');
      out.cids = [...new Set(list)];
      i += 1;
    } else if (t === '--limit') {
      const n = Number(value(i, 'MISSING_LIMIT'));
      if (!Number.isInteger(n) || n < 1 || n > LIMIT_MAX) throw new Error('INVALID_LIMIT');
      out.limit = n;
      i += 1;
    } else if (t === '--out') {
      out.outDir = path.resolve(value(i, 'MISSING_OUT'));
      i += 1;
    } else if (t === '--restore') {
      out.restore = path.resolve(value(i, 'MISSING_RESTORE'));
      i += 1;
    } else if (t === '--confirm-count') {
      const n = Number(value(i, 'MISSING_CONFIRM_COUNT'));
      if (!Number.isInteger(n) || n < 0) throw new Error('INVALID_CONFIRM_COUNT');
      out.confirmCount = n;
      i += 1;
    } else {
      throw new Error('UNKNOWN_FLAG');
    }
  }
  if (!isPathUnder(out.outDir, DOCS_DIR) && !isPathUnder(out.outDir, os.tmpdir())) {
    throw new Error('OUT_NOT_LOCAL_ONLY');
  }
  if (out.restore) {
    if (out.apply) throw new Error('RESTORE_APPLY_CONFLICT');
    if (out.cids) throw new Error('RESTORE_CID_CONFLICT');
    if (out.limit === null) throw new Error('RESTORE_REQUIRES_LIMIT');
  } else {
    if (out.apply && out.limit === null) throw new Error('APPLY_REQUIRES_LIMIT');
    if (out.confirmCount !== null && !out.apply) throw new Error('CONFIRM_COUNT_REQUIRES_APPLY');
    if (out.apply && out.confirmCount === null) throw new Error('APPLY_REQUIRES_CONFIRM_COUNT');
  }
  return out;
}

function printSummary(plan) {
  for (const c of plan.comps) {
    if (c.skipped) {
      console.log(`${maskCid(c.cid)}：整場跳過（${c.skipped}）`);
      continue;
    }
    let n = 0;
    for (const t of c.teams) n += t.changes.length;
    console.log(`${maskCid(c.cid)}：${c.teams.length} 隊、將改 ${n} 筆`);
  }
  const skip = plan.totals.compsSkipped;
  const skipParts = Object.keys(skip).sort().map(k => `${k} ${skip[k]}`).join('、');
  if (skipParts) console.log(`整場跳過統計：${skipParts}`);
  console.log(`已確認名單受影響 ${plan.totals.teamsConfirmedAffected} 隊；背號會在代表不知情下被改；將改 ${plan.totals.changes} 筆（改成俱樂部背號 ${plan.totals.toClub} 筆、改成空白 ${plan.totals.toNull} 筆）；可疑不動 ${plan.totals.suspects} 筆`);
}

async function main() {
  const args = parseArgs(process.argv, process.env);
  const app = getApps().length ? getApps()[0] : initializeApp({ projectId: PROJECT_ID });
  const db = getFirestore(app, 'asia-main');
  const mainDb = getFirestore(app);
  const deps = { db, mainDb, now: () => new Date() };
  console.log(`模式 ${args.restore ? 'restore' : args.apply ? 'apply' : 'dry-run'}｜專案 ${PROJECT_ID}`);

  if (args.restore) {
    const raw = JSON.parse(fs.readFileSync(args.restore, 'utf8'));
    if (!raw || !Array.isArray(raw.rows)) throw new Error('BAD_BACKUP_FILE');
    const res = await restoreBackfill(deps, raw.rows, { limit: args.limit });
    console.log(`還原 ${res.restored} 筆、略過 ${res.skipped} 筆${res.stoppedAtLimit ? '；有整隊超過 --limit 未處理，請加大 --limit 再跑' : ''}`);
    return;
  }

  const plan = await planBackfill(deps, { cids: args.cids ?? undefined, nowMs: Date.now() });
  printSummary(plan);

  if (args.apply) {
    if (args.confirmCount !== plan.totals.changes) throw new Error('CONFIRM_COUNT_MISMATCH');
    fs.mkdirSync(args.outDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = path.join(args.outDir, `jersey-backfill-backup-${stamp}.json`);
    const res = await applyBackfill(deps, plan, {
      limit: args.limit,
      backupPath,
      writeFile: (p, s) => {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, s, 'utf8');
      }
    });
    console.log(`寫入 ${res.written} 筆、衝突 ${res.conflicts} 隊；${res.stoppedAtLimit ? '已達 limit' : '完成'}`);
    console.log(`備份檔：${backupPath}（local-only，不進 Git、不貼對話）`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => {
    console.error(`[jersey-backfill] 失敗：${err && err.message ? err.message : err}`);
    process.exitCode = 1;
  });
}
