const fs = require("fs");
const path = require("path");
const vm = require("vm");

function extractFunctionSource(source, name) {
  const marker = `function ${name}(`;
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`找不到函式 ${name}`);
  const braceStart = source.indexOf("{", start);
  if (braceStart < 0) throw new Error(`找不到函式 ${name} 的左大括號`);
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`函式 ${name} 大括號不完整`);
}

function extractConstLine(source, name) {
  const re = new RegExp(`^const ${name} = .*;$`, "m");
  const match = source.match(re);
  if (!match) throw new Error(`找不到常數 ${name}`);
  return match[0];
}

class HttpsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function loadHandler(overrides = {}) {
  const indexPath = path.join(__dirname, "../../functions/index.js");
  const source = fs.readFileSync(indexPath, "utf8");
  const constants = [
    extractConstLine(source, "LINE_LOGIN_ALLOWED_CHANNEL_IDS"),
    extractConstLine(source, "LINE_CHANNEL_VERIFY_FAIL_OPEN"),
    extractConstLine(source, "LINE_CHANNEL_VERIFY_INVALID_TOKEN_ERRORS"),
  ].join("\n");
  const decideSource = extractFunctionSource(source, "decideLineChannelCheck");
  const traceIdSource = extractFunctionSource(source, "getRequestTraceId");
  const traceFieldSource = extractFunctionSource(source, "buildLogTraceField");
  const headerSource = extractFunctionSource(source, "getCallableRequestHeader");
  const handlerStart = source.indexOf('exports.createCustomToken = onCall.authIndependent("createCustomToken",');
  const handlerEnd = source.indexOf("exports.issueQaTestToken = ");
  if (handlerStart < 0 || handlerEnd < 0) throw new Error("找不到 createCustomToken handler 區塊");
  const handlerSource = source.slice(handlerStart, handlerEnd);

  const sandbox = {
    onCall: { authIndependent: (name, opts, fn) => fn },
    HttpsError,
    isLocalDevelopmentCreateCustomTokenRequest: jest.fn(() => false),
    getCreateCustomTokenRequestContext: jest.fn(() => ({})),
    assertLineAccessTokenNotRecentlyRejected: jest.fn(() => "fp"),
    verifyLineAccessTokenChannel: jest.fn(async () => ({ clientId: "2009525300" })),
    getLineProfileByAccessToken: jest.fn(async () => ({ userId: "Uabcdef123456", displayName: "" })),
    getLineProfileApiStatusFromError: jest.fn(() => null),
    isInvalidLineAccessTokenStatus: jest.fn(() => false),
    rememberRejectedLineAccessToken: jest.fn(),
    getLineAccessTokenFingerprint: jest.fn(() => "fp2"),
    writeDedupedAuditEntry: jest.fn(async () => {}),
    ensureAuthUser: jest.fn(async () => {}),
    findUserDocForLogin: jest.fn(async () => ({ role: "user", docId: null, lineDisplayName: null })),
    syncLineDisplayName: jest.fn(async () => "skipped"),
    setRoleClaimMerged: jest.fn(async () => {}),
    authAdmin: { createCustomToken: jest.fn(async () => "custom-token") },
    maskLineUserIdForLog: jest.fn(() => "U123***ab"),
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    console: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    process: { env: { GCLOUD_PROJECT: "demo-proj" } },
    Object,
    String,
    JSON,
    Promise,
    setTimeout,
    clearTimeout,
    ...overrides,
  };
  sandbox.exports = {};
  vm.createContext(sandbox);
  vm.runInContext(
    `${constants}\n${decideSource}\n${traceIdSource}\n${traceFieldSource}\n${headerSource}\n${handlerSource}\n`
      + "this.decideLineChannelCheck = decideLineChannelCheck;",
    sandbox
  );
  return {
    handler: sandbox.exports.createCustomToken,
    sandbox,
    handlerSource,
  };
}

function makeRequest(accessToken, headers = {}) {
  return { data: { accessToken }, rawRequest: { headers } };
}

function stringifyLogCalls(sandbox) {
  const calls = [];
  [
    sandbox.logger.info,
    sandbox.logger.warn,
    sandbox.logger.error,
    sandbox.console.log,
    sandbox.console.warn,
    sandbox.console.error,
  ].forEach((fn) => {
    calls.push(...fn.mock.calls);
  });
  return JSON.stringify(calls);
}

describe("createCustomToken 帳號停用邊界", () => {
  test("ensureAuthUser 回 disabled true 時拒絕且不簽發", async () => {
    const lineUserId = "Uabcdef123456";
    const { handler, sandbox } = loadHandler({
      ensureAuthUser: jest.fn(async () => ({ disabled: true })),
    });

    await expect(handler(makeRequest("token-disabled"))).rejects.toMatchObject({
      code: "permission-denied",
      message: "ACCOUNT_DELETION_IN_PROGRESS",
    });

    expect(sandbox.findUserDocForLogin).not.toHaveBeenCalled();
    expect(sandbox.setRoleClaimMerged).not.toHaveBeenCalled();
    expect(sandbox.authAdmin.createCustomToken).not.toHaveBeenCalled();
    expect(sandbox.syncLineDisplayName).not.toHaveBeenCalled();
    expect(stringifyLogCalls(sandbox)).not.toContain(lineUserId);
  });

  test("disabled false 或 undefined 時照常簽發", async () => {
    {
      const { handler, sandbox } = loadHandler({
        ensureAuthUser: jest.fn(async () => ({ disabled: false })),
      });

      await expect(handler(makeRequest("token-enabled"))).resolves.toEqual({
        customToken: "custom-token",
        role: "user",
      });
      expect(sandbox.authAdmin.createCustomToken).toHaveBeenCalledTimes(1);
    }

    {
      const { handler, sandbox } = loadHandler();

      await expect(handler(makeRequest("token-undefined"))).resolves.toEqual({
        customToken: "custom-token",
        role: "user",
      });
      expect(sandbox.authAdmin.createCustomToken).toHaveBeenCalledTimes(1);
    }
  });

  test("ensureAuthUser 其他錯誤照樣往外丟且不簽發", async () => {
    const error = Object.assign(new Error("auth down"), { code: "auth/internal-error" });
    const { handler, sandbox } = loadHandler({
      ensureAuthUser: jest.fn(async () => {
        throw error;
      }),
    });

    await expect(handler(makeRequest("token-auth-error"))).rejects.toBe(error);
    expect(sandbox.authAdmin.createCustomToken).not.toHaveBeenCalled();
  });

  test("原始碼順序：停用檢查在 ensureAuthUser 後、找使用者前", () => {
    const { handlerSource } = loadHandler();
    const ensureIndex = handlerSource.indexOf("ensureAuthUser(");
    const disabledIndex = handlerSource.indexOf("ACCOUNT_DELETION_IN_PROGRESS");
    const findIndex = handlerSource.indexOf("findUserDocForLogin(");
    const setRoleIndex = handlerSource.indexOf("setRoleClaimMerged(");

    expect(ensureIndex).toBeGreaterThan(-1);
    expect(disabledIndex).toBeGreaterThan(-1);
    expect(findIndex).toBeGreaterThan(-1);
    expect(setRoleIndex).toBeGreaterThan(-1);
    expect(ensureIndex).toBeLessThan(disabledIndex);
    expect(disabledIndex).toBeLessThan(findIndex);
    expect(disabledIndex).toBeLessThan(setRoleIndex);
  });
});
