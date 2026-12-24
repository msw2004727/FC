"use strict";

/**
 * iPhone App 推播的輸入驗證與雜湊（純函式，不碰資料庫）。
 *
 *   token       Apple 裝置代號：小寫十六進位、偶數長度、64～200 字元（不寫死長度）
 *   releaseCode 解除碼：App 產生的 32 位元組隨機值，以 64 個小寫十六進位字元傳送
 *   releaseHash 解除碼「原始 32 位元組」的 SHA-256（64 個小寫十六進位字元）；後端只存這個
 *   deviceId    代號字串的 SHA-256 前 32 碼；App 可自行算出，後端不回傳
 */

const crypto = require("crypto");

const TOKEN_PATTERN = /^(?:[0-9a-f]{2}){32,100}$/;
const HEX_64 = /^[0-9a-f]{64}$/;
const DEVICE_ID_PATTERN = /^[0-9a-f]{32}$/;
const APP_VERSION_PATTERN = /^[0-9A-Za-z.+-]{1,32}$/;

const REGISTER_KEYS = Object.freeze(["action", "token", "releaseHash", "appVersion"]);
const RELEASE_KEYS = Object.freeze(["action", "deviceId", "releaseCode"]);

const TEST_KEYS = Object.freeze(["action"]);
const STATUS_KEYS = Object.freeze(["action"]);

const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
const onlyKeys = (data, allowed) => Object.keys(data).every((key) => allowed.includes(key));

function deviceIdOf(token) {
  return crypto.createHash("sha256").update(token).digest("hex").slice(0, 32);
}

function parseRegisterInput(data) {
  if (!onlyKeys(data, REGISTER_KEYS)) return null;
  const { token, releaseHash, appVersion } = data;
  if (!matches(token, TOKEN_PATTERN) || !matches(releaseHash, HEX_64)) return null;
  if (appVersion !== undefined && !matches(appVersion, APP_VERSION_PATTERN)) return null;
  return { token, releaseHash, appVersion: appVersion ?? null };
}

function parseReleaseInput(data) {
  if (!onlyKeys(data, RELEASE_KEYS)) return null;
  const { deviceId, releaseCode } = data;
  if (!matches(deviceId, DEVICE_ID_PATTERN) || !matches(releaseCode, HEX_64)) return null;
  return { deviceId, releaseCode };
}

// 測試推播不收任何參數（收件人一律是呼叫者自己）
function parseTestInput(data) {
  return onlyKeys(data, TEST_KEYS) ? {} : null;
}

// 查詢有沒有開放登記：只收 action
function parseStatusInput(data) {
  return onlyKeys(data, STATUS_KEYS) ? {} : null;
}

// 固定時間比較；存的雜湊格式不對一律不相符
function isReleaseCodeMatch(storedHash, releaseCode) {
  if (!matches(storedHash, HEX_64)) return false;
  const given = crypto.createHash("sha256").update(Buffer.from(releaseCode, "hex")).digest();
  return crypto.timingSafeEqual(Buffer.from(storedHash, "hex"), given);
}

module.exports = {
  deviceIdOf,
  parseRegisterInput,
  parseReleaseInput,
  parseTestInput,
  parseStatusInput,
  isReleaseCodeMatch,
};
