"use strict";

const { buildInboxMessageDoc } = require("./inbox-message-doc");
const { resolveTodayKey } = require("./ops-rollup-core");

const ALERT_TITLE = "使用統計異常";
const MAX_RECIPIENTS = 5;

async function sendUsageAlert({ db, FieldValue, nowMs, lines, logger }) {
  if (!Array.isArray(lines) || lines.length === 0) return;

  // 文件 id 用台北日，同日重跑時 create() 會擋掉重複發送。
  const today = resolveTodayKey(nowMs);
  const messageId = `usage_alert_${today}`;
  const body = lines.join("\n");

  let snap;
  try {
    snap = await db.collection("users").where("role", "==", "super_admin").limit(MAX_RECIPIENTS + 1).get();
  } catch (err) {
    logger.error("usageAlert 查詢管理員失敗", err && err.code);
    return;
  }

  if (snap.docs.length > MAX_RECIPIENTS) logger.error("usageAlert 收件人超過上限，其餘未通知", MAX_RECIPIENTS);
  for (const userDoc of snap.docs.slice(0, MAX_RECIPIENTS)) {
    const payload = buildInboxMessageDoc(
      {
        id: messageId,
        title: ALERT_TITLE,
        body,
        type: "system",
        typeName: "系統",
        senderName: "系統",
        fromUid: "system",
      },
      { createdAt: FieldValue.serverTimestamp() }
    );
    try {
      await db
        .collection("users")
        .doc(userDoc.id)
        .collection("inbox")
        .doc(messageId)
        .create(payload);
    } catch (err) {
      const code = err && err.code;
      if (code === 6 || code === "already-exists") continue;
      logger.error("usageAlert 寫入站內信失敗", code);
    }
  }
}

module.exports = { sendUsageAlert };
