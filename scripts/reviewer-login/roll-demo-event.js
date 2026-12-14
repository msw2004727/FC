"use strict";

// 把示範活動日期滾動到約一年後的台北 10:00～12:00。預設 dry-run。
// 只更新 date、startTimestamp、endTimestamp、updatedAt 四欄。

const {
  REVIEWER_DEMO_EVENT_PATH,
  buildDemoSchedule,
  parseScriptArgs,
  resolveTarget,
  initAdmin,
} = require("./lib");

function printHelp() {
  console.log([
    "滾動示範活動日期到約一年後（預設 dry-run）。",
    "用法：node scripts/reviewer-login/roll-demo-event.js --project <id> [--execute]",
    "正式環境寫入另需 --production --execute --confirm-project <id>，且每次執行另外放行。",
  ].join("\n"));
}

function formatTime(value) {
  if (value && typeof value.toDate === "function") return value.toDate().toISOString();
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

async function run({ db, auth, FieldValue, target, extras = {}, nowMs = Date.now(), log = console.log }) {
  log("目標：" + target.mode + " 專案 " + target.projectId + " " + (target.write ? "寫入" : "dry-run"));
  log("範圍上限：只改 1 筆的 date、startTimestamp、endTimestamp、updatedAt");
  log("rollback：把上面印出的舊值寫回這三欄");

  const eventRef = db.doc(REVIEWER_DEMO_EVENT_PATH);
  const snap = await eventRef.get();
  if (!snap.exists) throw new Error("示範活動不存在");
  const data = snap.data() || {};
  if (data.reviewerDemo !== true) throw new Error("不是示範活動，停止");

  const patch = { ...buildDemoSchedule(nowMs), updatedAt: FieldValue.serverTimestamp() };
  const before = {
    date: data.date,
    startTimestamp: data.startTimestamp,
    endTimestamp: data.endTimestamp,
  };
  log("舊值：date=" + textOrEmpty(before.date) +
    "、startTimestamp=" + formatTime(before.startTimestamp) +
    "、endTimestamp=" + formatTime(before.endTimestamp));
  log("新值：date=" + patch.date +
    "、startTimestamp=" + formatTime(patch.startTimestamp) +
    "、endTimestamp=" + formatTime(patch.endTimestamp));

  if (!target.write) {
    log("DRY-RUN：未寫入");
    return { action: "planned", before, patch };
  }
  await eventRef.update(patch);
  log("已更新示範活動時間");
  return { action: "rolled", before, patch };
}

function textOrEmpty(value) {
  return value == null ? "" : String(value);
}

async function main() {
  let args;
  try {
    args = parseScriptArgs(process.argv);
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  if (args.help) {
    printHelp();
    return;
  }
  let target;
  try {
    target = resolveTarget({ args, env: process.env });
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }

  const admin = initAdmin(target.projectId);
  await run({
    db: admin.firestore(),
    auth: admin.auth(),
    FieldValue: admin.firestore.FieldValue,
    target,
    extras: args.extras,
  });
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err && err.message ? err.message : "執行失敗");
    process.exit(1);
  });
}

module.exports = { run };
