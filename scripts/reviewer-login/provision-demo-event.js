"use strict";

// 建立示範活動 events/rv-demo-event-0001。預設 dry-run，逐欄列出文件內容。
// 不建立示範主辦的 users 文件或 Auth 使用者；若已存在就檢查欄位後不重寫。

const {
  REVIEWER_DEMO_HOST_UID,
  REVIEWER_DEMO_EVENT_PATH,
  REVIEWER_CONFIG_COLLECTION,
  REVIEWER_CONFIG_DOC_ID,
  configHasDemoHost,
  checkDemoHostAbsent,
  buildDemoEventDoc,
  parseScriptArgs,
  resolveTarget,
  initAdmin,
} = require("./lib");

function printHelp() {
  console.log([
    "建立示範活動（預設 dry-run，逐欄列出）。",
    "用法：node scripts/reviewer-login/provision-demo-event.js --project <id> [--execute]",
    "正式環境寫入另需 --production --execute --confirm-project <id>，且每次執行另外放行。",
  ].join("\n"));
}

function printValue(key, value) {
  if (key === "createdAt" || key === "updatedAt") return "serverTimestamp";
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object" && value !== null) return JSON.stringify(value);
  return String(value);
}

async function run({ db, auth, FieldValue, target, extras = {}, nowMs = Date.now(), log = console.log }) {
  log("目標：" + target.mode + " 專案 " + target.projectId + " " + (target.write ? "寫入" : "dry-run"));
  log("範圍上限：最多寫入 1 筆：" + REVIEWER_DEMO_EVENT_PATH);
  log("rollback：先跑 revoke.js，再跑 teardown-demo-event.js");

  const configRef = db.collection(REVIEWER_CONFIG_COLLECTION).doc(REVIEWER_CONFIG_DOC_ID);
  const configSnap = await configRef.get();
  if (configSnap.exists && configHasDemoHost(configSnap.data())) {
    throw new Error("reviewerLogin/config 把示範主辦 uid 設成審查帳號，停止");
  }

  const hostProblems = await checkDemoHostAbsent({ db, auth });
  if (hostProblems.length > 0) {
    throw new Error("示範主辦不得有 users 文件或 Auth 使用者：" + hostProblems.join("；"));
  }

  const eventRef = db.doc(REVIEWER_DEMO_EVENT_PATH);
  const snap = await eventRef.get();
  if (snap.exists) {
    const data = snap.data() || {};
    if (data.reviewerDemo !== true || data.privateEvent !== true ||
        data.creatorUid !== REVIEWER_DEMO_HOST_UID) {
      throw new Error("示範活動文件已存在但欄位不符，停止");
    }
    log("示範活動已存在，不重寫");
    if (!target.write) log("DRY-RUN：未寫入");
    return { action: "unchanged" };
  }

  const doc = buildDemoEventDoc({ nowMs, createdAt: FieldValue.serverTimestamp() });
  for (const [key, value] of Object.entries(doc)) {
    log("  " + key + "：" + printValue(key, value));
  }
  if (!target.write) {
    log("DRY-RUN：未寫入");
    return { action: "planned", doc };
  }
  await eventRef.create(doc);
  log("已建立示範活動");
  return { action: "created", doc };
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
