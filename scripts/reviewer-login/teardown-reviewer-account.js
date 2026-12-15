"use strict";

// 刪除審查帳號（預設 dry-run）。順序：revoke.js → teardown-demo-event.js（event、stats）→ 本腳本。
// 不刪稽核紀錄、統計或 changeWatchEntries，只列不刪；Secret 版本由站長自行處理。

const {
  REVIEWER_UID,
  REVIEWER_UID_RE,
  REVIEWER_CONFIG_COLLECTION,
  REVIEWER_CONFIG_DOC_ID,
  REVIEWER_DEMO_EVENT_PATH,
  checkDemoHostAbsent,
  parseScriptArgs,
  resolveTarget,
  initAdmin,
} = require("./lib");

const THROTTLE_COLLECTION = "reviewerLoginThrottle";
const MAX_THROTTLE_DOCS = 500;

function printHelp() {
  console.log([
    "刪除審查帳號（預設 dry-run）。",
    "用法：node scripts/reviewer-login/teardown-reviewer-account.js --project <id> [--execute]",
    "順序：revoke.js → teardown-demo-event.js（event、stats）→ 本腳本。",
    "正式寫入另需 --production --execute --confirm-project <id>，且每次執行另外放行。",
  ].join("\n"));
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function deleteInBatches(db, refs) {
  for (let index = 0; index < refs.length; index += 400) {
    const batch = db.batch();
    for (const ref of refs.slice(index, index + 400)) {
      batch.delete(ref);
    }
    await batch.commit();
  }
}

async function run({
  db,
  auth,
  FieldValue,
  FieldPath,
  target,
  extras = {},
  nowMs = Date.now(),
  log = console.log,
}) {
  log("目標：" + target.mode + " 專案 " + target.projectId + " " + (target.write ? "寫入" : "dry-run"));
  log("範圍上限：reviewerLogin/config 1 筆、users/" + REVIEWER_UID +
    " 1 筆、reviewerLoginThrottle 的 daily_<帳號名>_* 最多 " + MAX_THROTTLE_DOCS + " 筆、Auth 使用者 " + REVIEWER_UID + " 1 個");
  log("rollback：重跑 setup-config.js 與 provision.js 重建設定與 users 文件；Auth 使用者會在下次登入時自動建立；限流文件本來就有 24～48 小時 TTL，不需還原；Secret 版本由站長自行處理");

  const configRef = db.collection(REVIEWER_CONFIG_COLLECTION).doc(REVIEWER_CONFIG_DOC_ID);
  const configSnap = await configRef.get();
  const configExists = configSnap.exists;
  const configData = configExists ? (configSnap.data() || {}) : null;
  if (configExists && configData.enabled === true) {
    throw new Error("審查通道仍開啟，請先執行 revoke.js");
  }

  // 蒐集帳號名：config 存在時取 accounts 內 uid 符合 REVIEWER_UID_RE 且鍵名合法的項目；沒有 config 時退回 ["reviewer"]
  const accountNames = [];
  if (configExists) {
    const accounts = configData.accounts;
    if (isPlainObject(accounts)) {
      for (const key of Object.keys(accounts)) {
        if (!/^[a-z0-9_-]{1,32}$/.test(key)) continue;
        const entry = accounts[key];
        if (!entry || typeof entry !== "object") continue;
        if (typeof entry.uid !== "string") continue;
        if (!REVIEWER_UID_RE.test(entry.uid)) continue;
        accountNames.push(key);
      }
    }
  } else {
    accountNames.push("reviewer");
  }

  const eventRef = db.doc(REVIEWER_DEMO_EVENT_PATH);
  const eventSnap = await eventRef.get();
  if (eventSnap.exists) {
    throw new Error("示範活動仍存在，請先跑 teardown-demo-event.js");
  }

  const hostProblems = await checkDemoHostAbsent({ db, auth });
  if (hostProblems.length > 0) {
    throw new Error("示範主辦不得有 users 文件或 Auth 使用者：" + hostProblems.join("；"));
  }

  const userRef = db.collection("users").doc(REVIEWER_UID);
  const userSnap = await userRef.get();
  const userExists = userSnap.exists;
  if (userExists) {
    const userData = userSnap.data() || {};
    if (userData.role !== "reviewer" || userData.uid !== REVIEWER_UID) {
      throw new Error("users 文件不是審查帳號，停止");
    }
  }

  const throttleRefs = [];
  const throttleCollection = db.collection(THROTTLE_COLLECTION);
  for (const name of accountNames) {
    const snap = await throttleCollection
      .orderBy(FieldPath.documentId())
      .startAt("daily_" + name + "_")
      .endAt("daily_" + name + "_\uf8ff")
      .get();
    // Opus 審後補：帳號名可含底線，前綴範圍會掃到 daily_<name>_x_… 這類別的帳號文件，只收 daily_<name>_<8 位日期>
    const exact = new RegExp("^daily_" + name + "_[0-9]{8}$");
    for (const doc of snap.docs) if (exact.test(doc.id)) throttleRefs.push(doc.ref);
  }
  const throttleCount = throttleRefs.length;
  if (throttleCount > MAX_THROTTLE_DOCS) {
    throw new Error("限流文件 " + throttleCount + " 筆超過上限 " + MAX_THROTTLE_DOCS + "，停止");
  }

  let authExists = false;
  try {
    await auth.getUser(REVIEWER_UID);
    authExists = true;
  } catch (err) {
    if (err && err.code === "auth/user-not-found") {
      authExists = false;
    } else {
      throw err;
    }
  }

  log("reviewerLogin/config：" + (configExists ? "存在" : "不存在"));
  log("users/" + REVIEWER_UID + "：" + (userExists ? "存在" : "不存在"));
  log("reviewerLoginThrottle 每日限流：" + throttleCount + " 筆");
  log("Auth 使用者 " + REVIEWER_UID + "：" + (authExists ? "存在" : "不存在"));

  // 殘留檢查（只列不刪）
  const residuals = [];
  for (const statPath of [
    "userAttendanceStats/" + REVIEWER_UID,
    "userAttendanceStatsQueue/" + REVIEWER_UID,
  ]) {
    const statSnap = await db.doc(statPath).get();
    if (statSnap.exists) {
      residuals.push(statPath);
      log("殘留：" + statPath + "（列出，另行放行再刪）");
    }
  }
  try {
    const watchSnap = await db.collectionGroup("changeWatchEntries")
      .where("documentId", "==", REVIEWER_UID)
      .limit(50)
      .get();
    log("changeWatchEntries 殘留筆數：" + watchSnap.size);
    residuals.push("changeWatchEntries:" + watchSnap.size);
  } catch (err) {
    log("changeWatchEntries 查詢失敗（可能缺索引），請改用主控台查 documentId == " + REVIEWER_UID);
    residuals.push("changeWatchEntries:unknown");
  }
  log("稽核紀錄不刪（照稽核保留規定）；Secret 版本由站長停用");

  const counts = {
    config: configExists ? 1 : 0,
    user: userExists ? 1 : 0,
    throttle: throttleCount,
    authUser: authExists ? 1 : 0,
  };

  if (!target.write) {
    log("DRY-RUN：未寫入");
    return { action: "planned", counts, residuals };
  }

  const refsToDelete = [...throttleRefs];
  if (userExists) refsToDelete.push(userRef);
  if (configExists) refsToDelete.push(configRef);
  if (refsToDelete.length > 0) {
    await deleteInBatches(db, refsToDelete);
  }
  if (authExists) {
    await auth.deleteUser(REVIEWER_UID);
  }

  return { action: "deleted", counts, residuals };
}

async function main() {
  let args;
  try {
    args = parseScriptArgs(process.argv, {});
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
    FieldPath: admin.firestore.FieldPath,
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
