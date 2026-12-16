"use strict";

// 撤銷：關閉 reviewerLogin/config.enabled，並對審查帳號呼叫 revokeRefreshTokens。預設 dry-run。
// 不停用 Auth 帳號（Auth 停用在 3a 專門代表「刪除執行中」）。
// 要立即換密碼：站長發新的 Secret 版本後，重新部署 issueReviewerToken 單支。

const {
  REVIEWER_UID_RE,
  REVIEWER_CONFIG_COLLECTION,
  REVIEWER_CONFIG_DOC_ID,
  parseArgs,
  resolveTarget,
  initAdmin,
  maskUid,
  reasonCode,
} = require("./lib");

function printHelp() {
  console.log([
    "撤銷審查登入：reviewerLogin/config.enabled=false，並對審查帳號呼叫 revokeRefreshTokens。",
    "用法：node scripts/reviewer-login/revoke.js --project <id> [--execute]",
    "正式環境寫入另需 --production --execute --confirm-project <id>。",
    "預設 dry-run，只列出將執行的動作。",
  ].join("\n"));
}

function isMissingUser(err) {
  return String(err && err.code || "") === "auth/user-not-found";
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
  if (!snap.exists) {
    console.error("reviewerLogin/config 不存在，沒有可關閉的開關");
    process.exit(1);
  }
  const config = snap.data() || {};
  const accounts = config.accounts && typeof config.accounts === "object" ? config.accounts : {};
  const uids = [];
  console.log(`目標：${target.mode} 專案 ${target.projectId} ${target.write ? "寫入" : "dry-run"}`);
  console.log("將更新 reviewerLogin/config enabled=false");
  for (const [key, account] of Object.entries(accounts)) {
    const uid = account && account.uid;
    if (typeof uid !== "string" || !REVIEWER_UID_RE.test(uid)) {
      console.log(`略過不在 009x 保留區的帳號 ${key}：${maskUid(uid)}`);
      continue;
    }
    if (!uids.includes(uid)) uids.push(uid);
    console.log(`將呼叫 revokeRefreshTokens：${uid}`);
  }
  if (!target.write) {
    console.log("DRY-RUN：未寫入");
    return;
  }

  await ref.update({ enabled: false });
  console.log("已關閉 reviewerLogin/config.enabled");
  let failed = 0;
  for (const uid of uids) {
    try {
      await admin.auth().revokeRefreshTokens(uid);
      console.log(`已撤銷：${uid}`);
    } catch (err) {
      if (isMissingUser(err)) {
        console.log(`Auth 使用者不存在，略過：${uid}`);
      } else {
        failed += 1;
        console.error(`撤銷失敗：${uid} ${reasonCode(err)}`);
      }
    }
  }
  if (failed > 0) process.exit(1);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err && err.message ? err.message : "執行失敗");
    process.exit(1);
  });
}
