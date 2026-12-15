"use strict";

// 建立審查帳號的 users 文件（users/U0…0091，role=reviewer），並檢查三份不得存在的文件。
// 預設 dry-run。不建 Auth 使用者（第一次登入時自動建立），不碰任何密碼。

const {
  REVIEWER_UID,
  REVIEWER_CONFIG_COLLECTION,
  REVIEWER_CONFIG_DOC_ID,
  buildReviewerUserDoc,
  buildReviewerProfilePatch,
  configHasDemoHost,
  checkDemoHostAbsent,
  describeInvariantProblems,
  parseScriptArgs,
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

async function run({ db, auth, FieldValue, target, extras = {}, nowMs = Date.now(), log = console.log }) {
  log("目標：" + target.mode + " 專案 " + target.projectId + " " + (target.write ? "寫入" : "dry-run"));
  log("範圍上限：最多寫入 1 筆：users/" + REVIEWER_UID + "（建立，或只補 gender／birthday／region）");
  log("rollback：刪除 users/" + REVIEWER_UID + "（建立時）或把補上的欄位刪掉（補欄時）");

  const configRef = db.collection(REVIEWER_CONFIG_COLLECTION).doc(REVIEWER_CONFIG_DOC_ID);
  const configSnap = await configRef.get();
  if (configSnap.exists && configHasDemoHost(configSnap.data())) {
    throw new Error("reviewerLogin/config 把示範主辦 uid 設成審查帳號，停止");
  }

  const hostProblems = await checkDemoHostAbsent({ db, auth });
  if (hostProblems.length > 0) {
    throw new Error("示範主辦不得有 users 文件或 Auth 使用者：" + hostProblems.join("；"));
  }

  const uid = REVIEWER_UID;
  const userRef = db.collection("users").doc(uid);
  const [userSnap, rolePermissionsSnap, customRoleSnap, grantSnap] = await db.getAll(
    userRef,
    db.collection("rolePermissions").doc("reviewer"),
    db.collection("customRoles").doc("reviewer"),
    db.collection("userPermissionGrants").doc(uid),
  );
  const problems = describeInvariantProblems({
    uid, userSnap, rolePermissionsSnap, customRoleSnap, grantSnap,
  });
  if (problems.length > 0) {
    throw new Error("不變量不符，停止：" + problems.join("；"));
  }

  if (userSnap.exists) {
    const data = userSnap.data() || {};
    const patch = buildReviewerProfilePatch(data);
    if (Object.keys(patch).length === 0) {
      log("三欄已齊，不重寫");
      if (!target.write) log("DRY-RUN：未寫入");
      return { action: "unchanged", patch: {} };
    }
    log("將補上 users/" + uid + " 欄位：" + Object.keys(patch).join("、"));
    if (!target.write) {
      log("DRY-RUN：未寫入");
      return { action: "patched", patch };
    }
    await userRef.update(patch);
    log("已補上 users/" + uid + " 欄位");
    return { action: "patched", patch };
  }

  const doc = buildReviewerUserDoc({ uid, now: FieldValue.serverTimestamp() });
  log("將建立 users/" + uid + "：role=" + doc.role + "、displayName=" + doc.displayName);
  if (!target.write) {
    log("DRY-RUN：未寫入");
    return { action: "created", patch: {} };
  }
  await userRef.create(doc);
  log("已建立 users/" + uid);
  return { action: "created", patch: {} };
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
