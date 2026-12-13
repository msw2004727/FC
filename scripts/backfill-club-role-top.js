"use strict";
// 俱樂部最高職位鏡像回填（站長 12-11 選乙、設計 round6）：主站 teams 職位 → users/{uid}.clubRoleTop（＋clubRoleTopAt）。
// 與觸發器 onTeamStaffMirror 共用 functions/club-role-top-mirror.js 的純函式（buildTopRoleMap、planUserWrite）。
//
// 用法（不加旗標＝dry-run，只讀不寫）：
//   node scripts/backfill-club-role-top.js
//   node scripts/backfill-club-role-top.js --execute --confirm-count <N> --plan-hash <sha256>
//   node scripts/backfill-club-role-top.js --clear                     （全部清掉的 dry-run；回退用）
//   node scripts/backfill-club-role-top.js --clear --execute --confirm-count <N> --plan-hash <sha256>
//   node scripts/backfill-club-role-top.js --rollback --backup <檔> [--execute --confirm-count <N>]
//     回退只還原「現值仍等於本次寫入值」的文件；回填後又被觸發器改過的略過。
//   --out <dir>：備份與紀錄輸出位置，只能在 docs/（local-only）或系統暫存目錄下。
//
// --execute 都是正式資料寫入（GATED，站長另外放行，R-SAFE-013）。只用站長本人登入後的既有 ADC（設了 GOOGLE_APPLICATION_CREDENTIALS 就拒絕）。
// 冪等：值相同不寫，重跑結果一樣。執行前備份受影響文件的原值；任一批失敗就停（已寫的會印出，重跑會補完）。
// 計畫寫入筆數超過 PLAN_MAX 就拒絕執行（先查原因）。輸出一律遮罩 uid；備份檔含原文，只放 local-only，不進 Git。
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { CLUB_ROLES, buildTopRoleMap, planUserWrite } = require("../functions/club-role-top-mirror");

const PROJECT_ID = "fc-football-6c8dc";
const REPO_ROOT = path.resolve(__dirname, "..");
const DOCS_DIR = path.join(REPO_ROOT, "docs");
const DEFAULT_OUT_DIR = path.join(DOCS_DIR, "backfill", "club-role-top");
const PLAN_MAX = 2000;
const BATCH_SIZE = 400;
const TEAM_FIELDS = ["captainUid", "leaderUids", "leaderUid", "coachUids"];

function isPathUnder(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function parseArgs(argv, env = {}) {
  if (typeof env.GOOGLE_APPLICATION_CREDENTIALS === "string" && env.GOOGLE_APPLICATION_CREDENTIALS.length > 0) {
    throw new Error("KEY_FILE_NOT_ALLOWED");
  }
  const tokens = Array.isArray(argv) ? argv.slice(2) : [];
  const out = { execute: false, clear: false, rollback: false, confirmCount: null, planHash: null, backup: null, outDir: DEFAULT_OUT_DIR };
  const value = (i, code) => {
    const v = tokens[i + 1];
    if (typeof v !== "string" || v === "" || v.startsWith("--")) throw new Error(code);
    return v;
  };
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t === "--execute") out.execute = true;
    else if (t === "--clear") out.clear = true;
    else if (t === "--rollback") out.rollback = true;
    else if (t === "--confirm-count") {
      const n = Number(value(i, "MISSING_CONFIRM_COUNT"));
      if (!Number.isInteger(n) || n < 0) throw new Error("INVALID_CONFIRM_COUNT");
      out.confirmCount = n;
      i += 1;
    } else if (t === "--plan-hash") {
      const h = value(i, "MISSING_PLAN_HASH");
      if (!/^[0-9a-f]{64}$/.test(h)) throw new Error("INVALID_PLAN_HASH");
      out.planHash = h;
      i += 1;
    } else if (t === "--backup") {
      out.backup = path.resolve(value(i, "MISSING_BACKUP"));
      i += 1;
    } else if (t === "--out") {
      out.outDir = path.resolve(value(i, "MISSING_OUT"));
      i += 1;
    } else {
      throw new Error("UNKNOWN_FLAG");
    }
  }
  if (!isPathUnder(out.outDir, DOCS_DIR) && !isPathUnder(out.outDir, os.tmpdir())) throw new Error("OUT_NOT_LOCAL_ONLY");
  if (out.rollback) {
    if (!out.backup) throw new Error("ROLLBACK_REQUIRES_BACKUP");
    if (out.clear || out.planHash) throw new Error("ROLLBACK_FLAG_CONFLICT");
    if (out.execute && out.confirmCount === null) throw new Error("ROLLBACK_EXECUTE_REQUIRES_CONFIRM_COUNT");
  } else {
    if (out.backup) throw new Error("BACKUP_REQUIRES_ROLLBACK");
    if (out.execute && (out.confirmCount === null || out.planHash === null)) throw new Error("EXECUTE_REQUIRES_COUNT_AND_HASH");
    if (!out.execute && (out.confirmCount !== null || out.planHash !== null)) throw new Error("COUNT_AND_HASH_REQUIRE_EXECUTE");
  }
  out.mode = out.rollback
    ? (out.execute ? "rollback-execute" : "rollback-dry-run")
    : `${out.clear ? "clear-" : ""}${out.execute ? "execute" : "dry-run"}`;
  return out;
}

function maskUid(uid) {
  const s = String(uid || "");
  return s.length <= 6 ? "***" : `${s.slice(0, 4)}…${s.slice(-2)}`;
}

/**
 * 計畫：每筆 { docId, uid, before, after }（after null＝刪欄位）。
 * users 以 uid 定位；文件 id 不等於 uid 的舊資料由 resolveDocId 找（找不到列入 missing，不建立）。
 */
function buildPlan({ teamDatas, usersWithField, userDocs, clear }) {
  const target = clear ? new Map() : buildTopRoleMap(teamDatas);
  const entries = [];
  const missing = [];
  const seenDocs = new Set();
  for (const [uid, role] of target) {
    const doc = userDocs.get(uid);
    if (!doc) {
      missing.push(uid);
      continue;
    }
    seenDocs.add(doc.docId);
    const step = planUserWrite(doc.clubRoleTop, role);
    if (step.action !== "none") entries.push({ docId: doc.docId, uid, before: doc.clubRoleTop ?? null, after: step.action === "set" ? step.role : null });
  }
  // 目前有欄位、但已不在任何俱樂部擔任職位（或 --clear）→ 刪欄位。
  for (const doc of usersWithField) {
    if (seenDocs.has(doc.docId)) continue;
    const step = planUserWrite(doc.clubRoleTop, null);
    if (step.action === "clear") entries.push({ docId: doc.docId, uid: doc.uid || doc.docId, before: doc.clubRoleTop ?? null, after: null });
  }
  entries.sort((a, b) => (a.docId < b.docId ? -1 : a.docId > b.docId ? 1 : 0));
  const planHash = crypto.createHash("sha256")
    .update(JSON.stringify(entries.map((e) => [e.docId, e.before, e.after])))
    .digest("hex");
  return { entries, missing, planHash };
}

function formatPlanReport({ plan, teamCount, targetCount }) {
  const lines = [];
  const by = {};
  for (const e of plan.entries) {
    const k = `${e.before ?? "-"}→${e.after ?? "刪除"}`;
    by[k] = (by[k] || 0) + 1;
  }
  lines.push(`俱樂部 ${teamCount} 個；有職位的人 ${targetCount} 位；找不到 users 文件 ${plan.missing.length} 位（略過，不建立）`);
  for (const [k, n] of Object.entries(by).sort()) lines.push(`  ${k}：${n}`);
  for (const e of plan.entries.slice(0, 20)) lines.push(`  ${maskUid(e.uid)}  ${e.before ?? "-"} → ${e.after ?? "刪除"}`);
  if (plan.entries.length > 20) lines.push(`  …其餘 ${plan.entries.length - 20} 筆`);
  lines.push(`寫入筆數 ${plan.entries.length}（--confirm-count 用這個）`);
  lines.push(`plan-hash ${plan.planHash}`);
  const red = plan.entries.length > PLAN_MAX;
  if (red) lines.push(`🔴 超過上限 ${PLAN_MAX}，不得執行，先查原因`);
  return { lines, red };
}

async function loadState({ db, clear }) {
  const teamsSnap = await db.collection("teams").select(...TEAM_FIELDS).get();
  const teamDatas = teamsSnap.docs.map((d) => d.data());
  const fieldSnap = await db.collection("users").where("clubRoleTop", "in", [...CLUB_ROLES]).select("uid", "clubRoleTop").get();
  const usersWithField = fieldSnap.docs.map((d) => ({ docId: d.id, uid: d.get("uid"), clubRoleTop: d.get("clubRoleTop") }));
  const target = clear ? new Map() : buildTopRoleMap(teamDatas);
  const userDocs = new Map();
  const uids = [...target.keys()];
  for (let i = 0; i < uids.length; i += 100) {
    const refs = uids.slice(i, i + 100).map((uid) => db.collection("users").doc(uid));
    const snaps = refs.length ? await db.getAll(...refs, { fieldMask: ["uid", "clubRoleTop"] }) : [];
    for (const s of snaps) if (s.exists) userDocs.set(s.id, { docId: s.id, clubRoleTop: s.get("clubRoleTop") });
  }
  // 文件 id 不等於 uid 的舊資料：用 uid 欄位找一次（只對直接找不到的人）。
  for (const uid of uids) {
    if (userDocs.has(uid)) continue;
    const q = await db.collection("users").where("uid", "==", uid).limit(1).select("uid", "clubRoleTop").get();
    if (!q.empty) userDocs.set(uid, { docId: q.docs[0].id, clubRoleTop: q.docs[0].get("clubRoleTop") });
  }
  return { teamDatas, usersWithField, userDocs, teamCount: teamDatas.length, targetCount: target.size };
}

function writeJson(dir, name, data) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  const body = JSON.stringify(data, null, 2);
  fs.writeFileSync(file, body, "utf8");
  return { file, sha256: crypto.createHash("sha256").update(body).digest("hex") };
}

async function commitInBatches({ db, steps, apply, log }) {
  let done = 0;
  for (let i = 0; i < steps.length; i += BATCH_SIZE) {
    const batch = db.batch();
    for (const s of steps.slice(i, i + BATCH_SIZE)) apply(batch, s);
    try {
      await batch.commit();
    } catch (err) {
      log(`第 ${i / BATCH_SIZE + 1} 批失敗，已寫入 ${done} 筆；重跑會補完。${err && err.message ? err.message : err}`);
      throw err;
    }
    done += Math.min(BATCH_SIZE, steps.length - i);
  }
  return done;
}

async function runExecute({ db, FieldValue, args, log }) {
  const state = await loadState({ db, clear: args.clear });
  const plan = buildPlan({ ...state, clear: args.clear });
  const { lines, red } = formatPlanReport({ plan, ...state });
  lines.forEach((l) => log(l));
  if (red) throw new Error("PLAN_OVER_MAX");
  if (plan.entries.length !== args.confirmCount) throw new Error("CONFIRM_COUNT_MISMATCH");
  if (plan.planHash !== args.planHash) throw new Error("PLAN_HASH_MISMATCH（計畫在 dry-run 後變了，請重跑 dry-run）");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backup = writeJson(args.outDir, `club-role-top-backup-${stamp}.json`, { planHash: plan.planHash, entries: plan.entries });
  log(`備份 ${backup.file}（sha256 ${backup.sha256}）`);
  const done = await commitInBatches({
    db,
    steps: plan.entries,
    log,
    apply: (batch, e) => batch.update(db.collection("users").doc(e.docId), {
      clubRoleTop: e.after ? e.after : FieldValue.delete(),
      clubRoleTopAt: FieldValue.serverTimestamp(),
    }),
  });
  log(`完成 ${done} 筆`);
  return { planned: plan.entries.length, done };
}

async function runRollback({ db, FieldValue, args, log }) {
  const saved = JSON.parse(fs.readFileSync(args.backup, "utf8"));
  const entries = Array.isArray(saved.entries) ? saved.entries : [];
  const steps = [];
  let changedSince = 0;
  for (const e of entries) {
    const snap = await db.collection("users").doc(e.docId).get();
    if (!snap.exists) continue;
    const cur = snap.get("clubRoleTop") ?? null;
    if (cur !== (e.after ?? null)) { changedSince += 1; continue; }
    if (cur !== (e.before ?? null)) steps.push(e);
  }
  log(`備份 ${entries.length} 筆；回填後又被改過 ${changedSince} 筆（略過）；將回退 ${steps.length} 筆（--confirm-count 用這個）`);
  if (!args.execute) return { planned: steps.length, changedSince };
  if (steps.length !== args.confirmCount) throw new Error("CONFIRM_COUNT_MISMATCH");
  const done = await commitInBatches({
    db,
    steps,
    log,
    apply: (batch, e) => batch.update(db.collection("users").doc(e.docId), {
      clubRoleTop: e.before ? e.before : FieldValue.delete(),
      clubRoleTopAt: FieldValue.serverTimestamp(),
    }),
  });
  log(`回退完成 ${done} 筆`);
  return { planned: steps.length, done, changedSince };
}

async function main() {
  const args = parseArgs(process.argv, process.env);
  const fromFunctions = (id) => require(require.resolve(id, { paths: [path.join(REPO_ROOT, "functions")] }));
  const { getApps, initializeApp } = fromFunctions("firebase-admin/app");
  const { getFirestore, FieldValue } = fromFunctions("firebase-admin/firestore");
  const app = getApps().length ? getApps()[0] : initializeApp({ projectId: PROJECT_ID });
  const db = getFirestore(app);
  const log = (line) => console.log(line);
  log(`模式 ${args.mode}｜專案 ${PROJECT_ID}`);
  if (args.rollback) return runRollback({ db, FieldValue, args, log });
  if (args.execute) return runExecute({ db, FieldValue, args, log });
  const state = await loadState({ db, clear: args.clear });
  const plan = buildPlan({ ...state, clear: args.clear });
  const { lines, red } = formatPlanReport({ plan, ...state });
  lines.forEach((l) => log(l));
  if (red) process.exitCode = 1;
  return null;
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[backfill-club-role-top] 失敗：${err && err.message ? err.message : err}`);
    process.exitCode = 1;
  });
}

module.exports = { PLAN_MAX, DEFAULT_OUT_DIR, parseArgs, buildPlan, formatPlanReport, loadState, runExecute, runRollback, maskUid };
