"use strict";

// 建立審查帳號的 users 文件（users/U0…0091，role=reviewer），並檢查三份不得存在的文件。
// 預設 dry-run。不建 Auth 使用者（第一次登入時自動建立），不碰任何密碼。

const {
  REVIEWER_UID,
  buildReviewerUserDoc,
  describeInvariantProblems,
  parseArgs,
  resolveTarget,
  initAdmin,
} = require("./lib");

function printHelp() {
  console.log([
    "建立審查帳號 users 文件並檢查不變量（預設 dry-run）。",
    "用法：node scripts/reviewer-login/provision.js --project <id> [--execute]",
    "正式環境寫入另需 --production --execute --confirm-project <id>，且每次執行另外放行。",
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
  const db = admin.firestore();
  const uid = REVIEWER_UID;
  const userRef = db.collection("users").doc(uid);
  const [userSnap, rolePermissionsSnap, customRoleSnap, grantSnap] = await db.getAll(
    userRef,
    db.collection("rolePermissions").doc("reviewer"),
    db.collection("customRoles").doc("reviewer"),
    db.collection("userPermissionGrants").doc(uid),
  );

  console.log(`目標：${target.mode} 專案 ${target.projectId} ${target.write ? "寫入" : "dry-run"}`);
  const problems = describeInvariantProblems({
    uid, userSnap, rolePermissionsSnap, customRoleSnap, grantSnap,
  });
  if (problems.length > 0) {
    console.error(`不變量不符，停止：${problems.join("；")}`);
    process.exit(1);
  }
  if (userSnap.exists) {
    console.log(`users/${uid} 已存在且 role=reviewer，不重寫`);
    return;
  }
  const doc = buildReviewerUserDoc({ uid, now: admin.firestore.FieldValue.serverTimestamp() });
  console.log(`將建立 users/${uid}：role=${doc.role}、displayName=${doc.displayName}`);
  if (!target.write) {
    console.log("DRY-RUN：未寫入");
    return;
  }
  await userRef.create(doc);
  console.log(`已建立 users/${uid}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err && err.message ? err.message : "執行失敗");
    process.exit(1);
  });
}
