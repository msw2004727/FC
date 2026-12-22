const fs = require("fs");
const path = require("path");
const vm = require("vm");

const INDEX_SOURCE = fs.readFileSync(path.resolve(__dirname, "..", "..", "functions", "index.js"), "utf8");

function extract(regex, label) {
  const match = INDEX_SOURCE.match(regex);
  if (!match) throw new Error(`cannot extract ${label} from functions/index.js`);
  return match[0];
}

function extractSet(name) {
  return extract(new RegExp(`const ${name} = new Set\\(\\[[\\s\\S]*?\\]\\);`), name);
}

function extractFrozenArray(name) {
  return extract(new RegExp(`const ${name} = Object\\.freeze\\(\\[[\\s\\S]*?\\]\\);`), name);
}

function extractFunction(name) {
  return extract(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\) \\{[\\s\\S]*?\\n\\}`), name);
}

function loadRegistrationSandbox() {
  const parts = [
    extractFrozenArray("REGISTRATION_CALLABLE_NAMES"),
    extractFrozenArray("REGISTRATION_ERROR_LOG_CONTEXTS"),
    extractFrozenArray("REGISTRATION_ERROR_LOG_ACTIONS"),
    extractSet("REGISTRATION_ERROR_LOG_EXACT_CONTEXTS"),
    extractSet("REGISTRATION_IGNORED_ERROR_CODES"),
    extractFunction("parseErrorLogContext"),
    extractFunction("normalizeRegistrationErrorCode"),
    extractFunction("isRegistrationCallableErrorLog"),
    extractFunction("buildRegistrationErrorSample"),
    extractFunction("findRegistrationErrorLogs"),
  ];
  const sandbox = {
    console: { log() {}, error() {}, warn() {} },
    Date,
    db: null,
    Timestamp: {
      fromDate: (date) => date,
    },
    timestampToMillis: (value) => {
      if (value instanceof Date) return value.getTime();
      if (typeof value === "number") return value;
      return 0;
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    `${parts.join("\n")}\nthis.REGISTRATION_ERROR_LOG_EXACT_CONTEXTS = REGISTRATION_ERROR_LOG_EXACT_CONTEXTS;\nthis.REGISTRATION_IGNORED_ERROR_CODES = REGISTRATION_IGNORED_ERROR_CODES;\nthis.isRegistrationCallableErrorLog = isRegistrationCallableErrorLog;\nthis.findRegistrationErrorLogs = findRegistrationErrorLogs;`,
    sandbox
  );
  return sandbox;
}

function loadAuditSandbox() {
  const writeAuditLogExport = extract(
    /exports\.writeAuditLog = onCall\([\s\S]*?\n\);/,
    "writeAuditLog"
  );
  const parts = [
    extractSet("ALLOWED_AUDIT_ACTIONS"),
    extractSet("SERVER_ONLY_AUDIT_ACTIONS"),
    extractSet("ALLOWED_AUDIT_TARGET_TYPES"),
    extractSet("ALLOWED_AUDIT_RESULTS"),
    extractSet("ALLOWED_AUDIT_SOURCES"),
    extractSet("ALLOWED_AUDIT_META_KEYS"),
    extractFunction("normalizeAuditEnum"),
    extractFunction("normalizeAuditAction"),
    extractFunction("sanitizeAuditMeta"),
    extractFunction("buildAuditEntryPayload"),
    extractFunction("writeAuditEntryInternal"),
    writeAuditLogExport,
  ];
  const calls = {
    getCallerRole: 0,
    findUser: 0,
    authGetUser: 0,
    getDisplayName: 0,
    writeAuditEntry: [],
  };
  const sandbox = {
    console: { log() {}, error() {}, warn() {} },
    AUDIT_RETENTION_DAYS: 400,
    FieldValue: {
      serverTimestamp: () => "SERVER_TS",
    },
    HttpsError: class HttpsError extends Error {
      constructor(code, message) {
        super(message);
        this.code = code;
      }
    },
    getTaipeiAuditDateInfo: () => ({ dayKey: "2026-01-01", timeKey: "000000" }),
    normalizeRole: (role) => role || "user",
    normalizeAuditText: (value, maxLength = 120) => String(value == null ? "" : value).trim().slice(0, maxLength),
    writeAuditEntry: async (payload) => {
      calls.writeAuditEntry.push(payload);
      return { ...payload, dayKey: "2026-01-01", timeKey: "000000" };
    },
    getCallerRoleWithFallback: async () => {
      calls.getCallerRole += 1;
      return "user";
    },
    findUserDocByUidOrLineUserId: async () => {
      calls.findUser += 1;
      return { data: { displayName: "Tester" } };
    },
    authAdmin: {
      getUser: async () => {
        calls.authGetUser += 1;
        return { displayName: "Auth Tester" };
      },
    },
    getDisplayNameFromAuthRecord: (record, fallback) => {
      calls.getDisplayName += 1;
      return record && record.displayName ? record.displayName : fallback;
    },
    onCall: (options, handler) => handler,
    exports: {},
    __calls: calls,
  };
  vm.createContext(sandbox);
  vm.runInContext(
    `${parts.join("\n")}\nthis.ALLOWED_AUDIT_ACTIONS = ALLOWED_AUDIT_ACTIONS;\nthis.SERVER_ONLY_AUDIT_ACTIONS = SERVER_ONLY_AUDIT_ACTIONS;\nthis.ALLOWED_AUDIT_TARGET_TYPES = ALLOWED_AUDIT_TARGET_TYPES;\nthis.ALLOWED_AUDIT_META_KEYS = ALLOWED_AUDIT_META_KEYS;\nthis.buildAuditEntryPayload = buildAuditEntryPayload;\nthis.writeAuditEntryInternal = writeAuditEntryInternal;\nthis.writeAuditLogHandler = exports.writeAuditLog;`,
    sandbox
  );
  return sandbox;
}

function makeFakeErrorLogDb(docs) {
  const calls = [];
  let filters = [];
  let order = null;
  let limit = null;
  const query = {
    where(field, op, value) {
      calls.push(`where:${field}:${op}`);
      filters.push({ field, op, value });
      return query;
    },
    orderBy(field, direction) {
      calls.push(`orderBy:${field}:${direction}`);
      order = { field, direction };
      return query;
    },
    limit(count) {
      calls.push(`limit:${count}`);
      limit = count;
      return query;
    },
    async get() {
      calls.push("get");
      let rows = docs.slice();
      for (const filter of filters) {
        if (filter.op === ">=") {
          rows = rows.filter((doc) => {
            const raw = doc.data()[filter.field];
            const left = raw instanceof Date ? raw.getTime() : raw;
            const right = filter.value instanceof Date ? filter.value.getTime() : filter.value;
            return left >= right;
          });
        }
      }
      if (order) {
        rows.sort((a, b) => {
          const rawA = a.data()[order.field];
          const rawB = b.data()[order.field];
          const left = rawA instanceof Date ? rawA.getTime() : rawA;
          const right = rawB instanceof Date ? rawB.getTime() : rawB;
          return order.direction === "desc" ? right - left : left - right;
        });
      }
      if (limit != null) rows = rows.slice(0, limit);
      return {
        forEach(callback) {
          rows.forEach((doc) => callback(doc));
        },
      };
    },
  };
  return {
    db: {
      collection(name) {
        calls.push(`collection:${name}`);
        return query;
      },
    },
    calls,
  };
}

function expectHttpsErrorSync(fn, code) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeTruthy();
  expect(caught.code).toBe(code);
}

async function expectHttpsErrorAsync(promise, code) {
  let caught = null;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeTruthy();
  expect(caught.code).toBe(code);
}

function findWriteAuditBlocks(source) {
  const blocks = [];
  const pattern = /deps\.writeAudit\s*\(\s*\{/g;
  let match;
  while ((match = pattern.exec(source))) {
    const open = source.indexOf("{", match.index);
    let depth = 0;
    let end = -1;
    for (let i = open; i < source.length; i += 1) {
      const ch = source[i];
      if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end === -1) continue;
    blocks.push(source.slice(open + 1, end));
    pattern.lastIndex = end + 1;
  }
  return blocks;
}

function extractLiteralProperty(block, propertyName) {
  const match = block.match(new RegExp(`\\b${propertyName}\\s*:\\s*["']([^"']+)["']`));
  return match ? match[1] : null;
}

function extractMetaContent(block) {
  const match = block.match(/\bmeta\s*:\s*\{/);
  if (!match) return "";
  const open = block.indexOf("{", match.index);
  let depth = 0;
  for (let i = open; i < block.length; i += 1) {
    const ch = block[i];
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return block.slice(open + 1, i);
    }
  }
  return "";
}

function extractObjectKeys(content) {
  const keys = [];
  // 也要認簡寫鍵（例如 caseId,）
  const pattern = /(?:^|[,\n])\s*(?:["']([^"']+)["']|([A-Za-z_$][\w$]*))\s*(?=[:,]|$)/g;
  let match;
  while ((match = pattern.exec(content))) {
    keys.push(match[1] || match[2]);
  }
  return keys;
}

describe("log center B1 registration error alerts", () => {
  test.each(["register-unknown", "cancel-unknown"])("%s with failed-precondition counts", (context) => {
    const sandbox = loadRegistrationSandbox();
    expect(sandbox.isRegistrationCallableErrorLog({ context, errorCode: "failed-precondition" })).toBe(true);
  });

  test.each(["register-unknown", "cancel-unknown"])("%s with deadline-exceeded counts", (context) => {
    const sandbox = loadRegistrationSandbox();
    expect(sandbox.isRegistrationCallableErrorLog({ context, errorCode: "deadline-exceeded" })).toBe(true);
  });

  test.each(["register-unknown", "cancel-unknown"])("%s with EVENT_STARTED is ignored", (context) => {
    const sandbox = loadRegistrationSandbox();
    expect(sandbox.isRegistrationCallableErrorLog({ context, errorCode: "EVENT_STARTED" })).toBe(false);
  });

  test.each(["register-unknown", "cancel-unknown"])("%s with noise true is ignored", (context) => {
    const sandbox = loadRegistrationSandbox();
    expect(sandbox.isRegistrationCallableErrorLog({ context, errorCode: "deadline-exceeded", noise: true })).toBe(false);
  });

  test.each(["render", "signup-module-load", "cp-register-unknown", "register-unknown-x"])("context %s is not an exact match", (context) => {
    const sandbox = loadRegistrationSandbox();
    expect(sandbox.isRegistrationCallableErrorLog({ context, errorCode: "deadline-exceeded" })).toBe(false);
  });

  test("legacy JSON context fn registerForEvent still counts", () => {
    const sandbox = loadRegistrationSandbox();
    expect(sandbox.isRegistrationCallableErrorLog({
      context: JSON.stringify({ fn: "registerForEvent" }),
      errorCode: "deadline-exceeded",
    })).toBe(true);
  });

  test("findRegistrationErrorLogs orders newest first before limit", async () => {
    const sandbox = loadRegistrationSandbox();
    const now = Date.now();
    const docs = [];
    for (let i = 0; i < 600; i += 1) {
      docs.push({
        id: `doc-${i}`,
        data: () => ({
          createdAt: new Date(now - i * 1000),
          context: "register-unknown",
          errorCode: "deadline-exceeded",
        }),
      });
    }
    const fake = makeFakeErrorLogDb(docs);
    sandbox.db = fake.db;
    const result = await sandbox.findRegistrationErrorLogs({ windowMinutes: 60, maxSampleSize: 500 });
    expect(result).toHaveLength(500);
    expect(result[0].id).toBe("doc-0");
    expect(result[499].id).toBe("doc-499");
    expect(fake.calls).toEqual([
      "collection:errorLogs",
      "where:createdAt:>=",
      "orderBy:createdAt:desc",
      "limit:500",
      "get",
    ]);
  });
});

describe("log center B1 audit actions", () => {
  const serverOnlyActions = ["event_host_transfer", "event_cancel", "pm_group_owner_transfer"];

  test.each(serverOnlyActions)("buildAuditEntryPayload accepts server-only action %s", (action) => {
    const sandbox = loadAuditSandbox();
    const meta = {
      caseId: "case-1",
      groupId: "group-1",
      eventId: "event-1",
      reason: "account_deletion",
    };
    const payload = sandbox.buildAuditEntryPayload({
      action,
      targetType: action === "pm_group_owner_transfer" ? "pm_group" : "event",
      targetId: "target-1",
      meta,
    });
    expect(payload.action).toBe(action);
    expect(payload.meta).toEqual(meta);
    if (action === "pm_group_owner_transfer") {
      expect(payload.targetType).toBe("pm_group");
    }
  });

  test("buildAuditEntryPayload rejects unknown action", () => {
    const sandbox = loadAuditSandbox();
    expectHttpsErrorSync(
      () => sandbox.buildAuditEntryPayload({ action: "definitely_not_allowed" }),
      "invalid-argument"
    );
  });

  test.each(serverOnlyActions)("writeAuditEntryInternal writes action %s", async (action) => {
    const sandbox = loadAuditSandbox();
    await sandbox.writeAuditEntryInternal({
      action,
      targetType: action === "pm_group_owner_transfer" ? "pm_group" : "event",
      targetId: "target-1",
      meta: { caseId: "c", groupId: "g", eventId: "e", reason: "r" },
    });
    expect(sandbox.__calls.writeAuditEntry).toHaveLength(1);
    expect(sandbox.__calls.writeAuditEntry[0].action).toBe(action);
    expect(sandbox.__calls.writeAuditEntry[0].action).not.toBe("unknown");
  });

  test.each(serverOnlyActions)("writeAuditLog rejects server-only action %s before reads", async (action) => {
    const sandbox = loadAuditSandbox();
    const handler = sandbox.writeAuditLogHandler;
    const request = {
      auth: { uid: "u1", token: { name: "Tester" } },
      data: { action },
    };
    await expectHttpsErrorAsync(handler(request), "invalid-argument");
    expect(sandbox.__calls.writeAuditEntry).toHaveLength(0);
    expect(sandbox.__calls.findUser).toBe(0);
    expect(sandbox.__calls.getCallerRole).toBe(0);
  });

  test("writeAuditLog still writes login_success", async () => {
    const sandbox = loadAuditSandbox();
    const handler = sandbox.writeAuditLogHandler;
    const request = {
      auth: { uid: "u1", token: { name: "Tester" } },
      data: { action: "login_success", targetType: "system" },
    };
    const result = await handler(request);
    expect(result).toEqual({ success: true, dayKey: "2026-01-01", timeKey: "000000" });
    expect(sandbox.__calls.writeAuditEntry).toHaveLength(1);
    expect(sandbox.__calls.writeAuditEntry[0].action).toBe("login_success");
  });

  test("writeAuditLog rejects unauthenticated request", async () => {
    const sandbox = loadAuditSandbox();
    const handler = sandbox.writeAuditLogHandler;
    const request = {
      auth: null,
      data: { action: "login_success" },
    };
    await expectHttpsErrorAsync(handler(request), "unauthenticated");
    expect(sandbox.__calls.writeAuditEntry).toHaveLength(0);
    expect(sandbox.__calls.findUser).toBe(0);
    expect(sandbox.__calls.getCallerRole).toBe(0);
  });
});

describe("log center B1 account deletion duty handler audit registration", () => {
  test("all deps.writeAudit actions, target types, and meta keys are registered", () => {
    const sandbox = loadAuditSandbox();
    const dutySource = fs.readFileSync(
      path.resolve(__dirname, "..", "..", "functions", "account-deletion-duty-handlers.js"),
      "utf8"
    );
    const blocks = findWriteAuditBlocks(dutySource);
    expect(blocks.length).toBeGreaterThanOrEqual(3);
    for (const block of blocks) {
      const action = extractLiteralProperty(block, "action");
      expect(action).toBeTruthy();
      const actionAllowed = sandbox.ALLOWED_AUDIT_ACTIONS.has(action)
        || sandbox.SERVER_ONLY_AUDIT_ACTIONS.has(action);
      expect(actionAllowed).toBe(true);

      const targetType = extractLiteralProperty(block, "targetType");
      expect(targetType).toBeTruthy();
      expect(sandbox.ALLOWED_AUDIT_TARGET_TYPES.has(targetType)).toBe(true);

      const metaContent = extractMetaContent(block);
      const keys = extractObjectKeys(metaContent);
      expect(keys).toContain("caseId");
      for (const key of keys) {
        expect(sandbox.ALLOWED_AUDIT_META_KEYS.has(key)).toBe(true);
      }
    }
  });
});