"use strict";

// Apple 更新權杖的加解密（AES-256-GCM）。密文格式 g1.{初始值}.{標籤}.{密文}，綁定文件 ID 與金鑰版本。

const crypto = require("crypto");
const { LoginError } = require("./login-errors");
const { KEY_LABEL_REFRESH_TOKEN, decodeBase64Url } = require("./login-keyring");

const ALGORITHM = "aes-256-gcm";
const FORMAT_VERSION = "g1";
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const MAX_REFRESH_TOKEN_LENGTH = 4096;
const IDENTITY_DOC_ID_PATTERN = /^[0-9a-f]{64}$/;

function additionalData(identityDocId, keyVersion) {
  return Buffer.from(`appleIdentities/${identityDocId}|v${keyVersion}`);
}

function isIdentityDocId(value) {
  return typeof value === "string" && IDENTITY_DOC_ID_PATTERN.test(value);
}

function encryptRefreshToken({ refreshToken, identityDocId, keyring, randomBytes }) {
  if (typeof refreshToken !== "string" || refreshToken.length < 1 || refreshToken.length > MAX_REFRESH_TOKEN_LENGTH
    || !isIdentityDocId(identityDocId)) {
    throw new LoginError("invalid_input");
  }
  if (!keyring) throw new LoginError("keyring_invalid");

  const keyVersion = keyring.current;
  const iv = randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGORITHM, keyring.deriveKey(keyVersion, KEY_LABEL_REFRESH_TOKEN), iv, {
    authTagLength: AUTH_TAG_BYTES,
  });
  cipher.setAAD(additionalData(identityDocId, keyVersion));
  const encrypted = Buffer.concat([cipher.update(refreshToken, "utf8"), cipher.final()]);

  const refreshTokenEnc = [FORMAT_VERSION, iv, cipher.getAuthTag(), encrypted]
    .map(part => (Buffer.isBuffer(part) ? part.toString("base64url") : part))
    .join(".");
  return { refreshTokenEnc, keyVersion };
}

function decryptRefreshToken({ refreshTokenEnc, keyVersion, identityDocId, keyring }) {
  if (!isIdentityDocId(identityDocId)) throw new LoginError("invalid_input");

  try {
    const [format, ivText, tagText, encryptedText, extra] = refreshTokenEnc.split(".");
    const iv = decodeBase64Url(ivText);
    const tag = decodeBase64Url(tagText);
    const encrypted = decodeBase64Url(encryptedText);
    if (format !== FORMAT_VERSION || extra !== undefined || !iv || iv.length !== IV_BYTES || !tag || !encrypted) {
      throw new LoginError("decrypt_failed");
    }

    // 標籤長度由 authTagLength 強制為 16，較短的標籤會被拒絕。
    const decipher = crypto.createDecipheriv(ALGORITHM, keyring.deriveKey(keyVersion, KEY_LABEL_REFRESH_TOKEN), iv, {
      authTagLength: AUTH_TAG_BYTES,
    });
    decipher.setAAD(additionalData(identityDocId, keyVersion));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
  } catch (_) {
    throw new LoginError("decrypt_failed");
  }
}

module.exports = {
  encryptRefreshToken,
  decryptRefreshToken,
};
