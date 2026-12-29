"use strict";

/**
 * 使用次數統計的共用常數。只存次數，不含會員代號。
 * USAGE_START_DATE：正式統計打開的台北日（YYYY-MM-DD）。空字串＝未打開：彙總只更新 lastRunAt、不寫統計、不發資料警示。
 * 有值時 index.js 必須同時匯出 usageBatch，並一起部署 usageBatch、usageRollup、opsDailyRollup（起始日寫在程式裡）。
 */
const USAGE_START_DATE = "2026-12-24";

// 廣告進站次數從這個台北日開始收（隱私權政策更新日；站長 12-29 決定提前）。用伺服器時間判斷，早於這天的一律不收、不彙總、不給查。
const USAGE_ADS_START_DATE = "2026-12-29";
// 廣告進站次數的總閘。改成 false 並部署 usageBatch、usageBatchStg 就停收；已收的仍可查。
const USAGE_ADS_ACCEPT = true;

const USAGE_COLLECTIONS = Object.freeze({
  shards: "usageShards",
  shardsStg: "usageShardsStg",
  daily: "usageDaily",
  windows: "usageWindows",
  health: "usageHealth",
});
const USAGE_HEALTH_DOC_ID = "latest";
const USAGE_SHARD_COUNT = 10;

const USAGE_ORIGINS = Object.freeze({
  prod: "https://toosterx.com",
  stg: "https://next.toosterx.com",
});

const USAGE_PLATFORMS = Object.freeze(["line", "web_ios", "web", "pwa", "android", "ios"]);
// 寫進 s 的身分；staff 另放 staff map
const USAGE_AUDIENCES = Object.freeze(["guest", "member", "unknown"]);
const USAGE_STAFF = "staff";

const USAGE_LIMITS = Object.freeze({
  perSecond: 4,
  perDay: 50000,
  maxBytes: 8192,
  maxKeys: 60,
  maxCount: 500,
});

const USAGE_RETENTION_DAYS = Object.freeze({ shards: 35, shardsStg: 7, daily: 400 });
const USAGE_BACKFILL_DAYS = 30;
const USAGE_WINDOW_DAYS = Object.freeze([7, 28, 30, 60, 90]);
// 只有這些區間存管理員操作（28 天那份給舊版前端）
const USAGE_STAFF_WINDOWS = Object.freeze([28, 30]);
// 推播送達數從這個台北日開始查。空字串＝關閉。部署前改成「部署日的隔天」，單獨一筆提交。
const USAGE_PUSH_START_DATE = "2026-12-27";
// 分平台或身分後小於此值只存 -1（少於 5）
const USAGE_MASK_BELOW = 5;

module.exports = {
  USAGE_ADS_ACCEPT,
  USAGE_ADS_START_DATE,
  USAGE_AUDIENCES,
  USAGE_BACKFILL_DAYS,
  USAGE_COLLECTIONS,
  USAGE_HEALTH_DOC_ID,
  USAGE_LIMITS,
  USAGE_MASK_BELOW,
  USAGE_ORIGINS,
  USAGE_PLATFORMS,
  USAGE_PUSH_START_DATE,
  USAGE_RETENTION_DAYS,
  USAGE_SHARD_COUNT,
  USAGE_STAFF,
  USAGE_STAFF_WINDOWS,
  USAGE_START_DATE,
  USAGE_WINDOW_DAYS,
};
