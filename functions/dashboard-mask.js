"use strict";

const { USAGE_MASK_BELOW } = require("./usage-config");

// 後台人數的標準遮罩：null → null、0 → 0、1～4 → -1、其餘原值。先加總與排序，最後才呼叫。
function maskCount(n) {
  if (n === null || n === undefined) return null;
  return n > 0 && n < USAGE_MASK_BELOW ? -1 : n;
}

module.exports = { maskCount };
