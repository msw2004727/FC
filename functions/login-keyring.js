"use strict";

// 解析登入用的主金鑰設定，並依用途衍生金鑰。主金鑰只用來衍生，不直接拿去加密或簽章。

const crypto = require("crypto");
const { LoginError } = require("./login-errors");

const KEY_LABEL_NONCE_MAC = "toosterx/login-nonce-mac/v1";
const KEY_LABEL_REFRESH_TOKEN = "toosterx/apple-refresh-token/v1";
const KEY_LABELS = Object.freeze([KEY_LABEL_NONCE_MAC, KEY_LABEL_REFRESH_TOKEN]);

const KEY_BYTES = 32;
const MAX_KEYS = 5;
const VERSION_PATTERN = /^[1-9][0-9]{0,2}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

// 嚴格 base64url：字元集相符，且解碼後編回去完全相同；否則回 null。
function decodeBase64Url(value) {
  if (typeof value !== "string" || !BASE64URL_PATTERN.test(value)) return null;
  const bytes = Buffer.from(value, "base64url");
  return bytes.toString("base64url") === value ? bytes : null;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseLoginKeyring(raw) {
  if (typeof raw !== "string") throw new LoginError("keyring_invalid");

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (_) {
    // 解析器的原始錯誤一律丟棄，只回固定代碼。
    throw new LoginError("keyring_invalid");
  }

  if (!isPlainObject(parsed) || Object.keys(parsed).sort().join(",") !== "current,keys" || !isPlainObject(parsed.keys)) {
    throw new LoginError("keyring_invalid");
  }

  const entries = Object.entries(parsed.keys);
  if (entries.length < 1 || entries.length > MAX_KEYS) throw new LoginError("keyring_invalid");

  const keys = new Map();
  for (const [name, encoded] of entries) {
    const bytes = decodeBase64Url(encoded);
    if (!VERSION_PATTERN.test(name) || !bytes || bytes.length !== KEY_BYTES) {
      throw new LoginError("keyring_invalid");
    }
    keys.set(Number(name), bytes);
  }

  const { current } = parsed;
  if (!Number.isInteger(current) || !keys.has(current)) throw new LoginError("keyring_invalid");

  // 金鑰只留在閉包內，回傳物件列舉、序列化、inspect 都看不到。
  return Object.freeze({
    current,
    has: version => keys.has(version),
    deriveKey: (version, label) => {
      if (!keys.has(version) || !KEY_LABELS.includes(label)) throw new LoginError("keyring_invalid");
      return Buffer.from(crypto.hkdfSync("sha256", keys.get(version), Buffer.alloc(0), label, KEY_BYTES));
    },
  });
}

module.exports = {
  KEY_LABEL_NONCE_MAC,
  KEY_LABEL_REFRESH_TOKEN,
  decodeBase64Url,
  parseLoginKeyring,
};
