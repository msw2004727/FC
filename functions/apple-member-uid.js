"use strict";

// Apple 會員的代號產生與對照文件 ID。代號用安全隨機值，不由 Apple 使用者代號推導。

const crypto = require("crypto");
const { LoginError } = require("./login-errors");
const { QA_UID_RE, REVIEWER_RESERVED_UID_RE } = require("./qa-test-mode-core");

const UID_RANDOM_BYTES = 16;
const MAX_CANDIDATES = 4;
const SUB_PATTERN = /^[\x21-\x7e]{1,255}$/;

function appleIdentityDocId(sub) {
  if (typeof sub !== "string" || !SUB_PATTERN.test(sub)) throw new LoginError("invalid_input");
  return crypto.createHash("sha256").update(sub).digest("hex");
}

async function generateAppleMemberUid({ randomBytes, isTaken }) {
  for (let attempt = 0; attempt < MAX_CANDIDATES; attempt += 1) {
    const uid = `U${randomBytes(UID_RANDOM_BYTES).toString("hex")}`;
    if (QA_UID_RE.test(uid) || REVIEWER_RESERVED_UID_RE.test(uid)) continue;

    // isTaken 丟錯直接往外傳；回傳不是布林也算失敗，不可當成沒被用。
    const taken = await isTaken(uid);
    if (typeof taken !== "boolean") throw new TypeError("isTaken must resolve to a boolean");
    if (!taken) return uid;
  }
  throw new LoginError("uid_exhausted");
}

module.exports = {
  appleIdentityDocId,
  generateAppleMemberUid,
};
