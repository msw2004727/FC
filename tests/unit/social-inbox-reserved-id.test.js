"use strict";

// 好友／關注（build-spec B.8）：DELIVER_INBOX_RESERVED_ID_RE 與 Rules isServerOnlyInboxId 必須一起改。
// 正則從 functions/index.js 單行抽出執行（與 team-join-review.test.js 同法）。

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const root = path.resolve(__dirname, "../..");
const indexSource = fs.readFileSync(path.join(root, "functions/index.js"), "utf8");
const rulesSource = fs.readFileSync(path.join(root, "firestore.rules"), "utf8");

function loadReservedRe() {
  const start = indexSource.indexOf("const DELIVER_INBOX_RESERVED_ID_RE");
  expect(start).toBeGreaterThanOrEqual(0);
  return vm.runInNewContext(indexSource.slice(start, indexSource.indexOf("\n", start)) + "\nDELIVER_INBOX_RESERVED_ID_RE");
}

describe("DELIVER_INBOX_RESERVED_ID_RE 聯集", () => {
  const re = loadReservedRe();
  test.each(["frq_abc", "FRQ_abc", "frq_AbCdEfGhIjKlMnOpQrStUv", "flw_20261208", "FLW_x", "frq_", "flw_"])("%s 保留", (id) => {
    expect(re.test(id)).toBe(true);
  });
  test.each(["msg_tjr_1700000000000_test_review", "MSG_TJR_x_REVIEW"])("既有 %s 仍保留（回歸）", (id) => {
    expect(re.test(id)).toBe(true);
  });
  test.each(["msg_1730000000000_ab12", "frqx_1", "xfrq_1", "flwx", "xflw_1", "frq", "msg_tjr_x_reviewed"])("%s 不保留", (id) => {
    expect(re.test(id)).toBe(false);
  });
});

describe("Rules 與 Functions 前綴清單一致", () => {
  test("isServerOnlyInboxId 的前綴 = 正則的 frq_／flw_ 分支", () => {
    const m = /function isServerOnlyInboxId\(msgId\) \{\s*return msgId\.matches\('\(\?i\)\^\(([a-z|]+)\)_\.\*'\);/.exec(rulesSource);
    expect(m).not.toBeNull();
    const rulesPrefixes = m[1].split("|").sort();
    const reSource = loadReservedRe().source;
    const fnPrefixes = [...reSource.matchAll(/\|([a-z]+)_\[A-Za-z0-9_-\]\*/g)].map((x) => x[1]).sort();
    expect(fnPrefixes).toEqual(rulesPrefixes);
    expect(rulesPrefixes).toEqual(["flw", "frq"]);
  });
  test("兩邊都不分大小寫", () => {
    expect(loadReservedRe().flags).toContain("i");
  });
});
