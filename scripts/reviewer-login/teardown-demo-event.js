"use strict";

// 拆除示範活動。--stage event 先刪活動與子集合，等觸發器跑完後再 --stage stats 刪統計。
// 預設 dry-run；不刪稽核紀錄、_regDedupe 或 changeWatchEntries。

const {
  REVIEWER_UID,
  REVIEWER_DEMO_EVENT_PATH,
  REVIEWER_DEMO_MAX_DELETES,
  REVIEWER_CONFIG_COLLECTION,
  REVIEWER_CONFIG_DOC_ID,
  checkDemoHostAbsent,
  parseScriptArgs,
  resolveTarget,
  initAdmin,
} = require("./lib");

function printHelp() {
  console.log([
    "拆除示範活動（預設 dry-run）。",
    "用法：node scripts/reviewer-login/teardown-demo-event.js --project <id> [--stage event|stats] [--execute]",
    "順序：先跑 revoke.js，再跑 --stage event，等觸發器跑完（約數分鐘）後跑 --stage stats。",
    "正式環境寫入另需 --production --execute --confirm-project <id>，且每次執行另外放行。",
  ].join("\n"));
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

async function run({ db, auth, FieldValue, target, extras = {}, nowMs = Date.now(), log = console.log }) {
  const stage = extras.stage === undefined ? "event" : extras.stage;
  if (stage !== "event" && stage !== "stats") {
    throw new Error("--stage 只能是 event 或 stats");
  }

  log("目標：" + target.mode + " 專案 " + target.projectId + " " + (target.write ? "寫入" : "dry-run"));
  log("範圍上限：event 階段只動 " + REVIEWER_DEMO_EVENT_PATH + " 與其子集合（最多 " +
    REVIEWER_DEMO_MAX_DELETES + " 筆）；stats 階段只動 2 筆");
  log("rollback：刪除無法用腳本復原；用 provision-demo-event.js 重建空的示範活動，歷史資料需 PITR（保留 7 天）");

  const configRef = db.collection(REVIEWER_CONFIG_COLLECTION).doc(REVIEWER_CONFIG_DOC_ID);
  const configSnap = await configRef.get();
  if (configSnap.exists && (configSnap.data() || {}).enabled === true) {
    throw new Error("審查通道仍開啟，請先執行 revoke.js");
  }
  const hostProblems = await checkDemoHostAbsent({ db, auth });
  if (hostProblems.length > 0) {
    throw new Error("示範主辦不得有 users 文件或 Auth 使用者：" + hostProblems.join("；"));
  }

  const eventRef = db.doc(REVIEWER_DEMO_EVENT_PATH);

  if (stage === "stats") {
    const snap = await eventRef.get();
    if (snap.exists) throw new Error("示範活動仍存在，先跑 --stage event");

    const targets = [
      { path: "userAttendanceStats/" + REVIEWER_UID, ref: db.doc("userAttendanceStats/" + REVIEWER_UID) },
      { path: "userAttendanceStatsQueue/" + REVIEWER_UID, ref: db.doc("userAttendanceStatsQueue/" + REVIEWER_UID) },
    ];
    const deleted = [];
    for (const item of targets) {
      const itemSnap = await item.ref.get();
      if (itemSnap.exists) deleted.push(item.path);
    }
    log("提醒：_regDedupe（有 TTL）與 changeWatchEntries（保留 180 天）可能殘留審查帳號紀錄，只列不刪；稽核紀錄不刪；審查帳號本身另照原 6.2 處理");
    if (!target.write) {
      log("DRY-RUN：未寫入");
      return { action: "planned", deleted };
    }
    const batch = db.batch();
    let hasDelete = false;
    for (const item of targets) {
      if (deleted.includes(item.path)) {
        batch.delete(item.ref);
        hasDelete = true;
      }
    }
    if (hasDelete) await batch.commit();
    log("已刪除統計文件：" + (deleted.length > 0 ? deleted.join("、") : "（不存在）"));
    return { action: "deleted", deleted };
  }

  const snap = await eventRef.get();
  if (!snap.exists) {
    log("示範活動已不存在");
    if (!target.write) log("DRY-RUN：未寫入");
    return { action: "absent" };
  }
  const data = snap.data() || {};
  if (data.reviewerDemo !== true) throw new Error("不是示範活動，停止");

  // Opus 審後補：只認得下列子集合，其他子集合有東西就停（避免刪掉主文件後留下孤兒子集合）
  const knownSubcollections = new Set([
    "registrations", "registrationLocks", "activityRecords", "comments", "attendanceRecords",
  ]);
  for (const sub of await eventRef.listCollections()) {
    if (knownSubcollections.has(sub.id)) continue;
    const subSnap = await sub.limit(1).get();
    if (!subSnap.empty) throw new Error("示範活動有未知子集合 " + sub.id + "，列出後另行放行，停止");
  }

  const attendanceSnap = await eventRef.collection("attendanceRecords").get();
  if (attendanceSnap.size > 0) {
    throw new Error("示範活動有 attendanceRecords " + attendanceSnap.size + " 筆，列出後另行放行，停止");
  }

  const registrationRefs = [];
  const registrationsSnap = await eventRef.collection("registrations").get();
  for (const doc of registrationsSnap.docs) registrationRefs.push(doc.ref);

  const lockRefs = [];
  const locksSnap = await eventRef.collection("registrationLocks").get();
  for (const doc of locksSnap.docs) lockRefs.push(doc.ref);

  const activityRefs = [];
  const activitySnap = await eventRef.collection("activityRecords").get();
  for (const doc of activitySnap.docs) activityRefs.push(doc.ref);

  const commentLikes = [];
  const replyLikes = [];
  const replyRefs = [];
  const commentRefs = [];
  const commentsSnap = await eventRef.collection("comments").get();
  for (const commentDoc of commentsSnap.docs) {
    commentRefs.push(commentDoc.ref);
    const likesSnap = await commentDoc.ref.collection("likes").get();
    for (const likeDoc of likesSnap.docs) commentLikes.push(likeDoc.ref);
    const repliesSnap = await commentDoc.ref.collection("replies").get();
    for (const replyDoc of repliesSnap.docs) {
      replyRefs.push(replyDoc.ref);
      const replyLikesSnap = await replyDoc.ref.collection("likes").get();
      for (const likeDoc of replyLikesSnap.docs) replyLikes.push(likeDoc.ref);
    }
  }

  const counts = {
    registrations: registrationRefs.length,
    registrationLocks: lockRefs.length,
    activityRecords: activityRefs.length,
    comments: commentRefs.length,
    replies: replyRefs.length,
    likes: commentLikes.length + replyLikes.length,
  };
  const total = counts.registrations + counts.registrationLocks + counts.activityRecords +
    counts.comments + counts.replies + counts.likes + 1;
  if (total > REVIEWER_DEMO_MAX_DELETES) {
    throw new Error("刪除筆數 " + total + " 超過上限 " + REVIEWER_DEMO_MAX_DELETES + "，停止");
  }

  log("registrations：" + counts.registrations);
  log("registrationLocks：" + counts.registrationLocks);
  log("activityRecords：" + counts.activityRecords);
  log("comments：" + counts.comments);
  log("replies：" + counts.replies);
  log("likes：" + counts.likes);

  if (!target.write) {
    log("DRY-RUN：未寫入");
    return { action: "planned", counts };
  }

  const childRefs = [
    ...registrationRefs,
    ...lockRefs,
    ...activityRefs,
    ...commentLikes,
    ...replyLikes,
    ...replyRefs,
    ...commentRefs,
  ];
  await deleteInBatches(db, childRefs);
  const eventBatch = db.batch();
  eventBatch.delete(eventRef);
  await eventBatch.commit();
  log("已刪除示範活動");
  log("等觸發器跑完（約數分鐘）再執行 --stage stats");
  return { action: "deleted", counts };
}

async function main() {
  let args;
  try {
    args = parseScriptArgs(process.argv, { valued: ["--stage"] });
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
