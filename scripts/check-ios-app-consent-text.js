"use strict";

// 上線前檢查：functions/ios-app-consent.js 的每一版都要有定稿全文的 SHA-256。未定稿以非零碼結束。
//   node scripts/check-ios-app-consent-text.js

const { findUnfinalizedVersions } = require("../functions/ios-app-consent");

const pending = findUnfinalizedVersions();
if (pending.length > 0) {
  process.stderr.write(`全文尚未定稿（沒有 SHA-256）：${pending.join(", ")}\n`);
  process.exit(1);
}
process.stdout.write("各版全文雜湊已填寫\n");
