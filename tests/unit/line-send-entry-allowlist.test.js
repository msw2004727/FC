"use strict";

// LINE 發送入口固定清單：functions/*.js 多一處或少一處都要紅。
// 新增入口時，先確認它經過會員登入來源判斷（functions/auth-source.js），再更新清單。

const fs = require("fs");
const path = require("path");

const FUNCTIONS_DIR = path.join(__dirname, "..", "..", "functions");
const QUOTED = String.raw`["'\x60]linePushQueue["'\x60]`;
const COLLECTION = String.raw`collection\(\s*${QUOTED}\s*\)`;

// 只去掉從行首開始的區塊註解與整行註解，避免把字串裡的 /* 或 // 當註解而吃掉程式。
function stripComments(source) {
  return source
    .replace(/^\s*\/\*[\s\S]*?\*\//gm, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

const sources = fs.readdirSync(FUNCTIONS_DIR)
  .filter((name) => name.endsWith(".js"))
  .map((name) => [name, stripComments(fs.readFileSync(path.join(FUNCTIONS_DIR, name), "utf8"))]);

function countByFile(pattern) {
  const counts = {};
  for (const [name, code] of sources) {
    const found = code.match(pattern);
    if (found) counts[name] = found.length;
  }
  return counts;
}

describe("LINE 發送入口清單", () => {
  test("寫入 linePushQueue（add／create／set）", () => {
    const direct = String.raw`${COLLECTION}(?:\s*\.\s*doc\([^()]*\))?\s*\.\s*(?:add|create|set)\s*\(`;
    const asArgument = String.raw`\.\s*(?:set|create)\s*\(\s*db\s*\.\s*${COLLECTION}`;
    expect(countByFile(new RegExp(`${direct}|${asArgument}`, "g"))).toEqual({
      "contact-message.js": 1,
      "cp-outbox-relay.js": 1,
      "index.js": 2,
    });
  });

  test("引用 linePushQueue 集合名稱（含先取參照再寫入的寫法）", () => {
    expect(countByFile(new RegExp(QUOTED, "g"))).toEqual({
      "account-deletion-self.js": 1,
      "contact-message.js": 1,
      "cp-outbox-relay.js": 1,
      "index.js": 2,
    });
  });

  test("呼叫 pushMessage", () => {
    expect(countByFile(/\.\s*pushMessage\s*\(/g)).toEqual({
      "account-deletion-line-notice.js": 1,
      "index.js": 1,
    });
  });

  test("呼叫 createLinePushText", () => {
    expect(countByFile(/(?<!function\s)\bcreateLinePushText\s*\(/g)).toEqual({
      "account-deletion-self.js": 1,
      "account-deletion-wiring.js": 1,
    });
  });
});
