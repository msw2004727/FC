"use strict";

// 登入模組共用的錯誤型別與對外錯誤碼。錯誤物件只帶固定代碼，不夾帶原始錯誤或其訊息。

class LoginError extends Error {
  constructor(code) {
    super(code);
    this.name = "LoginError";
    this.code = code;
  }
}

// 內部代碼 → [HttpsError 類型, 對外訊息]
const PUBLIC_ERRORS = Object.freeze({
  invalid_input: ["invalid-argument", "INVALID_REQUEST"],
  nonce_invalid: ["unauthenticated", "LOGIN_REJECTED"],
  nonce_expired: ["failed-precondition", "LOGIN_EXPIRED"],
  nonce_replayed: ["failed-precondition", "LOGIN_EXPIRED"],
  nonce_store_unavailable: ["unavailable", "TRY_LATER"],
  identity_invalid: ["unauthenticated", "LOGIN_REJECTED"],
  identity_keys_unavailable: ["unavailable", "TRY_LATER"],
  keyring_invalid: ["internal", "LOGIN_UNAVAILABLE"],
  decrypt_failed: ["internal", "LOGIN_UNAVAILABLE"],
  uid_exhausted: ["internal", "LOGIN_UNAVAILABLE"],
});

const FALLBACK_PUBLIC_ERROR = Object.freeze(["internal", "LOGIN_UNAVAILABLE"]);

function toPublicLoginError(err, HttpsError) {
  const known = err instanceof LoginError && Object.prototype.hasOwnProperty.call(PUBLIC_ERRORS, err.code);
  const [type, message] = known ? PUBLIC_ERRORS[err.code] : FALLBACK_PUBLIC_ERROR;
  return new HttpsError(type, message);
}

module.exports = {
  LoginError,
  toPublicLoginError,
};
