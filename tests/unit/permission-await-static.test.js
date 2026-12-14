"use strict";

const fs = require("fs");
const path = require("path");

const FUNCTIONS_DIR = path.join(__dirname, "..", "..", "functions");

// 受管 async 權限函式名單，順序固定。
const MANAGED_NAMES = [
  "getCallerAccessContext",
  "getCallerRoleWithFallback",
  "getUserRoleFromFirestore",
  "getRolePermissionsFromFirestore",
  "getUserPermissionGrantsFromFirestore",
  "getRoleActivityCapabilitiesFromFirestore",
  "pmAssertSuperAdmin",
  "readDeleteAccess",
  "createRulesAlignedAccess",
  "readCallerAccess",
  "decideBroadcastPermission",
  "alignedHasBroadcastPermission",
  "getChangeWatchActorRole"
];

// 合法例外清單，每筆附上原因。
const EXCEPTIONS = [
  {
    file: "event-roster-status.js",
    snippet: "const accessPromise = getCallerAccessContext(request);",
    reason: "先啟動、之後 await accessPromise"
  },
  {
    file: "index.js",
    snippet: "callableAccess: (ctx) => getCallerAccessContext({",
    reason: "回傳 Promise 給入口守門，由守門 await"
  },
  {
    file: "index.js",
    snippet: "role === \"super_admin\" ? [] : getRolePermissionsFromFirestore(role),",
    reason: "在 Promise.all 陣列中"
  },
  {
    file: "index.js",
    snippet: "role === \"super_admin\" ? [] : getUserPermissionGrantsFromFirestore(request.auth?.uid),",
    reason: "在 Promise.all 陣列中"
  },
  {
    file: "index.js",
    snippet: "getRoleActivityCapabilitiesFromFirestore(role),",
    reason: "在 Promise.all 陣列中"
  },
  {
    file: "index.js",
    snippet: "getCallerAccessContext(request),",
    reason: "在 Promise.all 陣列中"
  },
  {
    file: "notification-relation-queries-shared.js",
    snippet: "return memoByCtx((ctx) => createRulesAlignedAccess({",
    reason: "回傳 Promise，由呼叫端 await"
  },
  {
    file: "scoreboard-sportsapipro.js",
    snippet: "return getCallerAccessContext(request).then((access) => {",
    reason: "Promise 鏈接 .then"
  },
  {
    file: "subgroup-invite.js",
    snippet: "return createRulesAlignedAccess({",
    reason: "async 函式內 return Promise"
  }
];

function exceptionKey(file, snippet) {
  return file + "|" + snippet;
}

// 遞迴收集 functions 底下所有 .js 檔，略過 node_modules。
function collectJsFiles(dir, baseDir, result) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === "node_modules") {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsFiles(fullPath, baseDir, result);
    } else if (entry.isFile() && entry.name.endsWith(".js")) {
      const relPath = path.relative(baseDir, fullPath).split(path.sep).join("/");
      result.push({ relPath, fullPath });
    }
  }
  return result;
}

// 判定單一檔案的違規呼叫點；usedExceptions 可選，用來記錄例外被用到。
function findViolations(relPath, content, usedExceptions) {
  const violations = [];
  const lines = content.split("\n");
  const callPattern = new RegExp("\\b(" + MANAGED_NAMES.join("|") + ")\\s*\\(", "g");
  let match;

  while ((match = callPattern.exec(content)) !== null) {
    const index = match.index;
    const lineNumber = content.slice(0, index).split("\n").length;
    const lineText = lines[lineNumber - 1] || "";
    const trimmedLine = lineText.trim();

    // 註解行略過。
    if (/^(\/\/|\*|\/\*)/.test(trimmedLine)) {
      continue;
    }

    // 函式定義略過。
    const before30 = content.slice(Math.max(0, index - 30), index);
    if (/function\s+$/.test(before30)) {
      continue;
    }

    // 前面有 await（允許 deps. 這類物件存取）視為合格。
    const before60 = content.slice(Math.max(0, index - 60), index);
    if (/await\s+(?:[\w$]+\.)?$/.test(before60)) {
      continue;
    }

    // 檢查明列例外。
    const matchedException = EXCEPTIONS.find((exception) => {
      // 整行完全相同才算（Opus 審查改：避免短 snippet 蓋過同一行的其他呼叫）
      return exception.file === relPath && trimmedLine === exception.snippet;
    });
    if (matchedException) {
      if (usedExceptions) {
        usedExceptions.add(exceptionKey(matchedException.file, matchedException.snippet));
      }
      continue;
    }

    violations.push({
      file: relPath,
      line: lineNumber,
      text: trimmedLine
    });
  }

  return violations;
}

const FILES = collectJsFiles(FUNCTIONS_DIR, FUNCTIONS_DIR, []).map((file) => ({
  relPath: file.relPath,
  content: fs.readFileSync(file.fullPath, "utf8")
}));

let violationStrings = [];
let usedExceptions = new Set();

beforeAll(() => {
  usedExceptions = new Set();
  violationStrings = [];
  for (const file of FILES) {
    const violations = findViolations(file.relPath, file.content, usedExceptions);
    for (const violation of violations) {
      violationStrings.push(
        violation.file + ":" + violation.line + " " + violation.text
      );
    }
  }
});

test("受管函式都還是 async 定義", () => {
  const missingNames = MANAGED_NAMES.filter((name) => {
    const definitionPattern = new RegExp("async\\s+function\\s+" + name + "\\s*\\(");
    return !FILES.some((file) => definitionPattern.test(file.content));
  });

  expect(missingNames).toEqual([]);
});

test("所有呼叫點都有 await 或屬於明列例外", () => {
  expect(violationStrings).toEqual([]);
});

test("例外清單沒有過期項目", () => {
  const unusedExceptions = EXCEPTIONS.filter((exception) => {
    return !usedExceptions.has(exceptionKey(exception.file, exception.snippet));
  }).map((exception) => {
    return exception.file + " | " + exception.snippet + " (" + exception.reason + ")";
  });

  expect(unusedExceptions).toEqual([]);
});

test("判定函式自我檢查", () => {
  const cases = [
    ["const a = getCallerAccessContext(request);", 1],
    ["const a = await getCallerAccessContext(request);", 0],
    ["const a = await deps.getCallerAccessContext(request);", 0],
    ["async function getCallerAccessContext(request) {", 0],
    ["// getCallerAccessContext(request)", 0],
    ["const a = await\n    getCallerAccessContext(request);", 0]
  ];

  for (const [source, expected] of cases) {
    expect(findViolations("dummy.js", source)).toHaveLength(expected);
  }
});
