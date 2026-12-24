"use strict";

const crypto = require("crypto");

const { parseLoginKeyring } = require("../../functions/login-keyring");
const { encryptRefreshToken, decryptRefreshToken } = require("../../functions/apple-refresh-token-crypto");

const KEY_1 = crypto.randomBytes(32).toString("base64url");
const KEY_2 = crypto.randomBytes(32).toString("base64url");
const keyringOf = (current, keys) => parseLoginKeyring(JSON.stringify({ current, keys }));
const keyring = keyringOf(1, { 1: KEY_1, 2: KEY_2 });
const DOC_ID = crypto.randomBytes(32).toString("hex");
const OTHER_DOC_ID = crypto.randomBytes(32).toString("hex");
const TOKEN = `r.${crypto.randomBytes(48).toString("base64url")}`;

const encrypt = (overrides = {}) => encryptRefreshToken({
  refreshToken: TOKEN, identityDocId: DOC_ID, keyring, randomBytes: crypto.randomBytes, ...overrides,
});
const decrypt = (sealed, overrides = {}) => decryptRefreshToken({
  ...sealed, identityDocId: DOC_ID, keyring, ...overrides,
});

function codeOf(fn) {
  try {
    fn();
  } catch (error) {
    return error.code;
  }
  return "accepted";
}

// 改掉某一段的第一個位元組，保持 base64url 格式正確。
function tamper(sealed, index) {
  const parts = sealed.refreshTokenEnc.split(".");
  const bytes = Buffer.from(parts[index], "base64url");
  bytes[0] ^= 1;
  parts[index] = bytes.toString("base64url");
  return { ...sealed, refreshTokenEnc: parts.join(".") };
}

describe("更新權杖加解密", () => {
  test("來回相同，格式為 g1 加三段", () => {
    const sealed = encrypt();
    const parts = sealed.refreshTokenEnc.split(".");
    expect(sealed.keyVersion).toBe(1);
    expect(parts[0]).toBe("g1");
    expect(Buffer.from(parts[1], "base64url")).toHaveLength(12);
    expect(Buffer.from(parts[2], "base64url")).toHaveLength(16);
    expect(sealed.refreshTokenEnc).not.toContain(TOKEN);
    expect(decrypt(sealed)).toBe(TOKEN);
  });

  test("長度邊界與非 ASCII 內容", () => {
    for (const refreshToken of ["a", "a".repeat(4096), "權杖"]) {
      expect(decrypt(encrypt({ refreshToken }))).toBe(refreshToken);
    }
  });

  test("同一權杖加密兩次密文不同", () => {
    const first = encrypt().refreshTokenEnc.split(".");
    const second = encrypt().refreshTokenEnc.split(".");
    expect(first[1]).not.toBe(second[1]);
    expect(first[3]).not.toBe(second[3]);
  });

  test("改初始值、標籤、密文都解不開", () => {
    const sealed = encrypt();
    for (const index of [1, 2, 3]) {
      expect(codeOf(() => decrypt(tamper(sealed, index)))).toBe("decrypt_failed");
    }
  });

  test("密文搬到別的文件解不開", () => {
    expect(codeOf(() => decrypt(encrypt(), { identityDocId: OTHER_DOC_ID }))).toBe("decrypt_failed");
  });

  test("版本被改解不開（兩版本金鑰相同時也一樣）", () => {
    const sealed = encrypt();
    expect(codeOf(() => decrypt({ ...sealed, keyVersion: 2 }))).toBe("decrypt_failed");
    const same = keyringOf(1, { 1: KEY_1, 2: KEY_1 });
    expect(codeOf(() => decrypt({ ...sealed, keyVersion: 2 }, { keyring: same }))).toBe("decrypt_failed");
  });

  test("4 位元組短標籤拒絕", () => {
    const sealed = encrypt();
    const parts = sealed.refreshTokenEnc.split(".");
    parts[2] = Buffer.from(parts[2], "base64url").subarray(0, 4).toString("base64url");
    expect(codeOf(() => decrypt({ ...sealed, refreshTokenEnc: parts.join(".") }))).toBe("decrypt_failed");
  });

  test("換目前版本後舊密文仍可解，新密文用新版本", () => {
    const old = encrypt({ keyring: keyringOf(1, { 1: KEY_1 }) });
    const rotated = keyringOf(2, { 1: KEY_1, 2: KEY_2 });
    expect(decrypt(old, { keyring: rotated })).toBe(TOKEN);
    expect(encrypt({ keyring: rotated }).keyVersion).toBe(2);
  });

  test.each([
    ["沒有該版本", sealed => ({ ...sealed, keyVersion: 3 })],
    ["沒給版本", sealed => ({ ...sealed, keyVersion: undefined })],
    ["不是字串", sealed => ({ ...sealed, refreshTokenEnc: 5 })],
    ["格式版本不同", sealed => ({ ...sealed, refreshTokenEnc: `g2${sealed.refreshTokenEnc.slice(2)}` })],
    ["多一段", sealed => ({ ...sealed, refreshTokenEnc: `${sealed.refreshTokenEnc}.x` })],
    ["少一段", sealed => ({ ...sealed, refreshTokenEnc: sealed.refreshTokenEnc.split(".").slice(0, 3).join(".") })],
    ["尾端多字元", sealed => ({ ...sealed, refreshTokenEnc: `${sealed.refreshTokenEnc}=` })],
    ["沒給金鑰", sealed => ({ ...sealed, keyring: undefined })],
  ])("解密失敗一律同一代碼：%s", (_, change) => {
    const input = change({ ...encrypt(), identityDocId: DOC_ID, keyring });
    expect(codeOf(() => decryptRefreshToken(input))).toBe("decrypt_failed");
  });

  test.each([
    ["空權杖", { refreshToken: "" }],
    ["過長", { refreshToken: "a".repeat(4097) }],
    ["不是字串", { refreshToken: Buffer.from("x") }],
    ["文件 ID 大寫", { identityDocId: "A".repeat(64) }],
    ["文件 ID 太短", { identityDocId: "a".repeat(63) }],
    ["沒有文件 ID", { identityDocId: undefined }],
  ])("輸入不符：%s", (_, overrides) => {
    expect(codeOf(() => encrypt(overrides))).toBe("invalid_input");
  });

  test("解密的文件 ID 格式不符", () => {
    expect(codeOf(() => decrypt(encrypt(), { identityDocId: "x/y" }))).toBe("invalid_input");
  });
});
