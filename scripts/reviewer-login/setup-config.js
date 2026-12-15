"use strict";

// 建立或更新 reviewerLogin/config。預設 dry-run，預設不開啟總開關。
// 告警規則建好、顧問裁定且站長按鈕之前，不得帶 --enable。

const {
  REVIEWER_CONFIG_COLLECTION,
  REVIEWER_CONFIG_DOC_ID,
  REVIEWER_UID_RE,
  buildConfigDoc,
  parseArgs,
  resolveTarget,
  initAdmin,
  maskUid,
} = require("./lib");

function printHelp() {
  console.log([
    "建立或更新 reviewerLogin/config（預設 dry-run、預設 enabled=false）。",
    "用法：node scripts/reviewer-login/setup-config.js --project <id> [--execute] [--enable]",
    "正式環境寫入另需 --production --execute --confirm-project <id>，且每次執行另外放行。",
    "emulator 必須同時設定 FIRESTORE_EMULATOR_HOST 與 FIREBASE_AUTH_EMULATOR_HOST。",
    "本腳本不處理密碼；密碼只由站長本人放進 Secret REVIEWER_LOGIN_PASSWORD。",
  ].join("\n"));
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv);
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
  const ref = admin.firestore().collection(REVIEWER_CONFIG_COLLECTION).doc(REVIEWER_CONFIG_DOC_ID);
  const snap = await ref.get();
  const doc = buildConfigDoc({ existing: snap.exists ? snap.data() : null, enable: args.enable === true });

  console.log(`目標：${target.mode} 專案 ${target.projectId} ${target.write ? "寫入" : "dry-run"}`);
  for (const [key, account] of Object.entries(doc.accounts)) {
    if (!account || !REVIEWER_UID_RE.test(account.uid)) {
      console.log(`警告：帳號 ${key} 的 UID 不在 009x 保留區（${maskUid(account && account.uid)}），簽發函式會略過它`);
    }
  }
  if (args.enable) {
    console.log("注意：--enable 會開啟審查登入；告警規則未建好前不得執行");
  }
  console.log(JSON.stringify(doc, null, 2));
  if (!target.write) {
    console.log("DRY-RUN：未寫入");
    return;
  }
  await ref.set(doc);
  console.log("已寫入 reviewerLogin/config");
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err && err.message ? err.message : "執行失敗");
    process.exit(1);
  });
}
