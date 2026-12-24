"use strict";

const crypto = require("crypto");
const util = require("util");

const {
  KEY_LABEL_NONCE_MAC,
  KEY_LABEL_REFRESH_TOKEN,
  decodeBase64Url,
  parseLoginKeyring,
} = require("../../functions/login-keyring");

const newKey = (bytes = 32) => crypto.randomBytes(bytes).toString("base64url");
const raw = value => JSON.stringify(value);

function captureError(fn) {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

describe("parseLoginKeyring", () => {
  test("讀出目前版本與各版本", () => {
    const keyring = parseLoginKeyring(raw({ current: 2, keys: { 1: newKey(), 2: newKey() } }));
    expect(keyring.current).toBe(2);
    expect(keyring.has(1)).toBe(true);
    expect(keyring.has(2)).toBe(true);
    expect(keyring.has(3)).toBe(false);
    expect(keyring.has("1")).toBe(false);
  });

  test("版本號邊界與五把金鑰可接受", () => {
    const keys = { 1: newKey(), 2: newKey(), 3: newKey(), 4: newKey(), 999: newKey() };
    expect(parseLoginKeyring(raw({ current: 999, keys })).current).toBe(999);
  });

  test.each([
    ["不是字串", undefined],
    ["物件", { current: 1, keys: { 1: newKey() } }],
    ["壞 JSON", "{current:1"],
    ["只有金鑰字串", newKey()],
    ["null", "null"],
    ["陣列", "[]"],
    ["少版本", raw({ keys: { 1: newKey() } })],
    ["少金鑰表", raw({ current: 1 })],
    ["金鑰表是陣列", raw({ current: 1, keys: [newKey()] })],
    ["空金鑰表", raw({ current: 1, keys: {} })],
    ["六把", raw({ current: 1, keys: { 1: newKey(), 2: newKey(), 3: newKey(), 4: newKey(), 5: newKey(), 6: newKey() } })],
    ["31 位元組", raw({ current: 1, keys: { 1: newKey(31) } })],
    ["33 位元組", raw({ current: 1, keys: { 1: newKey(33) } })],
    ["帶補位符號", raw({ current: 1, keys: { 1: `${newKey()}=` } })],
    ["金鑰不是字串", raw({ current: 1, keys: { 1: 5 } })],
    ["多欄位", raw({ current: 1, keys: { 1: newKey() }, note: "x" })],
    ["current 不存在", raw({ current: 2, keys: { 1: newKey() } })],
    ["current 是字串", raw({ current: "1", keys: { 1: newKey() } })],
    ["版本號 0", raw({ current: 0, keys: { 0: newKey() } })],
    ["版本號 1000", raw({ current: 1000, keys: { 1000: newKey() } })],
    ["版本號有前導零", raw({ current: 1, keys: { "01": newKey() } })],
  ])("拒絕：%s", (_, input) => {
    expect(captureError(() => parseLoginKeyring(input))).toMatchObject({ name: "LoginError", code: "keyring_invalid" });
  });

  test("錯誤訊息找不到輸入的任何片段", () => {
    const key = newKey();
    // 短內容與長內容都試。
    for (const input of [key.slice(0, 12), key, `{"current":1,"keys":{"1":${key}}}`, `{"current":1,"keys":{"1":"${key}"`]) {
      const error = captureError(() => parseLoginKeyring(input));
      const output = `${error.message} ${error.stack} ${util.inspect(error, { showHidden: true, depth: 5 })}`;
      for (let start = 0; start + 8 <= key.length; start += 1) {
        expect(output).not.toContain(key.slice(start, start + 8));
      }
      expect(error.cause).toBeUndefined();
    }
  });

  test("inspect 與 stringify 看不到金鑰", () => {
    const bytes = crypto.randomBytes(32);
    const keyring = parseLoginKeyring(raw({ current: 1, keys: { 1: bytes.toString("base64url") } }));
    const derived = keyring.deriveKey(1, KEY_LABEL_NONCE_MAC);
    const output = `${util.inspect(keyring, { showHidden: true, depth: 10 })} ${JSON.stringify(keyring)} ${Object.values(keyring)}`;
    for (const secret of [bytes, derived]) {
      expect(output).not.toContain(secret.toString("base64url"));
      expect(output).not.toContain(secret.toString("hex"));
      expect(output).not.toContain(util.inspect(secret));
    }
    expect(JSON.parse(JSON.stringify(keyring))).toEqual({ current: 1 });
  });

  test("兩個用途衍生結果不同，且與 HKDF-SHA256 相符", () => {
    const bytes = crypto.randomBytes(32);
    const keyring = parseLoginKeyring(raw({ current: 1, keys: { 1: bytes.toString("base64url") } }));
    const mac = keyring.deriveKey(1, KEY_LABEL_NONCE_MAC);
    const token = keyring.deriveKey(1, KEY_LABEL_REFRESH_TOKEN);
    expect(mac).toHaveLength(32);
    expect(token).toHaveLength(32);
    expect(mac.equals(token)).toBe(false);
    expect(mac.equals(bytes)).toBe(false);
    expect(token.equals(bytes)).toBe(false);
    const expected = Buffer.from(crypto.hkdfSync("sha256", bytes, Buffer.alloc(0), "toosterx/login-nonce-mac/v1", 32));
    expect(mac.equals(expected)).toBe(true);
    expect(KEY_LABEL_REFRESH_TOKEN).toBe("toosterx/apple-refresh-token/v1");
  });

  test("未知版本或未列出的用途不給金鑰", () => {
    const keyring = parseLoginKeyring(raw({ current: 1, keys: { 1: newKey() } }));
    expect(captureError(() => keyring.deriveKey(2, KEY_LABEL_NONCE_MAC)).code).toBe("keyring_invalid");
    expect(captureError(() => keyring.deriveKey(1, "toosterx/other/v1")).code).toBe("keyring_invalid");
    expect(captureError(() => keyring.deriveKey(1, undefined)).code).toBe("keyring_invalid");
  });
});

describe("decodeBase64Url", () => {
  test("只接受能原樣編回去的內容", () => {
    expect(decodeBase64Url("YWI")).toEqual(Buffer.from("ab"));
    for (const value of ["", "YWI=", "YW I", "YW+/", "YWJ", "A", 5, null, undefined]) {
      expect(decodeBase64Url(value)).toBeNull();
    }
  });
});
