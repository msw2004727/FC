"use strict";

// 重置示範活動：刪取消／移除的報名、無效的報名鎖、取消／移除的活動紀錄與全部留言樹。
// 保留未取消的報名，最後把 viewCount 歸零。預設 dry-run。

const {
  REVIEWER_DEMO_EVENT_PATH,
  REVIEWER_DEMO_MAX_DELETES,
  assertDemoEventId,
  parseScriptArgs,
  resolveTarget,
  initAdmin,
} = require("./lib");

function printHelp() {
  console.log([
    "重置示範活動（預設 dry-run）。",
    "用法：node scripts/reviewer-login/reset-demo-event.js --project <id> [--event-id <id>] [--execute]",
    "只有 --event-id 等於示範活動 id 或未提供時才處理；其他 id 一律拒絕。",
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
  assertDemoEventId(extras.eventId);

  log("目標：" + target.mode + " 專案 " + target.projectId + " " + (target.write ? "寫入" : "dry-run"));
  log("範圍上限：只動 " + REVIEWER_DEMO_EVENT_PATH + " 底下；單次最多刪 " +
    REVIEWER_DEMO_MAX_DELETES + " 筆；保留未取消的報名");
  log("rollback：刪除無法用腳本復原；必要時用 Firestore PITR（保留 7 天）讀回，正式執行前先跑 dry-run 核對清單");

  const eventRef = db.doc(REVIEWER_DEMO_EVENT_PATH);
  const snap = await eventRef.get();
  if (!snap.exists) throw new Error("示範活動不存在");
  const data = snap.data() || {};
  if (data.reviewerDemo !== true || data.privateEvent !== true) {
    throw new Error("不是示範活動，停止");
  }

  const registrationsSnap = await eventRef.collection("registrations").get();
  const keepRegistrationIds = new Set();
  const deleteRegistrationRefs = [];
  for (const doc of registrationsSnap.docs) {
    const status = (doc.data() || {}).status;
    if (status === "cancelled" || status === "removed") {
      deleteRegistrationRefs.push(doc.ref);
    } else {
      keepRegistrationIds.add(doc.id);
    }
  }

  const locksSnap = await eventRef.collection("registrationLocks").get();
  const deleteLockRefs = [];
  for (const doc of locksSnap.docs) {
    const lock = doc.data() || {};
    if (lock.status !== "active" || !keepRegistrationIds.has(lock.registrationDocId)) {
      deleteLockRefs.push(doc.ref);
    }
  }

  const activitySnap = await eventRef.collection("activityRecords").get();
  const deleteActivityRefs = [];
  for (const doc of activitySnap.docs) {
    const status = (doc.data() || {}).status;
    if (status === "cancelled" || status === "removed") {
      deleteActivityRefs.push(doc.ref);
    }
  }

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
    registrations: deleteRegistrationRefs.length,
    registrationLocks: deleteLockRefs.length,
    activityRecords: deleteActivityRefs.length,
    comments: commentRefs.length,
    replies: replyRefs.length,
    likes: commentLikes.length + replyLikes.length,
  };
  const total = counts.registrations + counts.registrationLocks + counts.activityRecords +
    counts.comments + counts.replies + counts.likes;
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

  const refs = [
    ...deleteRegistrationRefs,
    ...deleteLockRefs,
    ...deleteActivityRefs,
    ...commentLikes,
    ...replyLikes,
    ...replyRefs,
    ...commentRefs,
  ];
  await deleteInBatches(db, refs);
  await eventRef.update({ viewCount: 0, updatedAt: FieldValue.serverTimestamp() });
  log("已重置示範活動");
  return { action: "reset", counts };
}

async function main() {
  let args;
  try {
    args = parseScriptArgs(process.argv, { valued: ["--event-id"] });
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
