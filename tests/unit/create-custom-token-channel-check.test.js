const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { EventEmitter } = require("events");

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

function loadHelpers() {
  const indexPath = path.join(__dirname, "../../functions/index.js");
  const source = fs.readFileSync(indexPath, "utf8");
  const verifySource = extractFunctionSource(source, "verifyLineAccessTokenChannel");
  const maskSource = extractFunctionSource(source, "maskLineUserIdForLog");
  const httpsMock = { request: jest.fn() };
  const sandbox = {
    https: httpsMock,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    encodeURIComponent,
    String,
    JSON,
    console,
  };
  sandbox.exports = {};
  vm.createContext(sandbox);
  vm.runInContext(
    `${verifySource}\n${maskSource}\nthis.verifyLineAccessTokenChannel = verifyLineAccessTokenChannel; this.maskLineUserIdForLog = maskLineUserIdForLog;`,
    sandbox
  );
  return { ...sandbox, httpsMock };
}

function mockRequestOnce(handler) {
  return (options, callback) => {
    const req = new EventEmitter();
    req.end = jest.fn(() => handler(req, callback, options));
    req.destroy = jest.fn(() => {
      req.emit("error", new Error("destroyed"));
    });
    return req;
  };
}

describe("verifyLineAccessTokenChannel", () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
  });

  test("200 且 client_id 在 whitelist 時回傳 clientId，且不 reject", async () => {
    const { verifyLineAccessTokenChannel, httpsMock } = loadHelpers();
    httpsMock.request.mockImplementation(mockRequestOnce((req, callback) => {
      const res = new EventEmitter();
      res.statusCode = 200;
      callback(res);
      res.emit("data", JSON.stringify({ client_id: "2009525300" }));
      res.emit("end");
    }));

    const token = "secret_token_123";
    const result = await verifyLineAccessTokenChannel(token);
    expect(result).toEqual({ clientId: "2009525300" });
    expect(JSON.stringify(result)).not.toContain(token);
  });

  test("200 且 client_id 不在 whitelist 時仍回傳 clientId，且不 reject", async () => {
    const { verifyLineAccessTokenChannel, httpsMock } = loadHelpers();
    httpsMock.request.mockImplementation(mockRequestOnce((req, callback) => {
      const res = new EventEmitter();
      res.statusCode = 200;
      callback(res);
      res.emit("data", JSON.stringify({ client_id: "9999999999" }));
      res.emit("end");
    }));

    const token = "secret_token_not_allowed";
    const result = await verifyLineAccessTokenChannel(token);
    expect(result).toEqual({ clientId: "9999999999" });
    expect(JSON.stringify(result)).not.toContain(token);
  });

  test("401 回傳 http_401，且不 reject、不含 token", async () => {
    const { verifyLineAccessTokenChannel, httpsMock } = loadHelpers();
    httpsMock.request.mockImplementation(mockRequestOnce((req, callback) => {
      const res = new EventEmitter();
      res.statusCode = 401;
      callback(res);
      res.emit("end");
    }));

    const token = "secret_token_401";
    const result = await verifyLineAccessTokenChannel(token);
    expect(result).toEqual({ clientId: "", error: "http_401" });
    expect(JSON.stringify(result)).not.toContain(token);
  });

  test("200 但 JSON 壞掉回傳 parse，且不 reject、不含 token", async () => {
    const { verifyLineAccessTokenChannel, httpsMock } = loadHelpers();
    httpsMock.request.mockImplementation(mockRequestOnce((req, callback) => {
      const res = new EventEmitter();
      res.statusCode = 200;
      callback(res);
      res.emit("data", "{not-json");
      res.emit("end");
    }));

    const token = "secret_token_parse";
    const result = await verifyLineAccessTokenChannel(token);
    expect(result).toEqual({ clientId: "", error: "parse" });
    expect(JSON.stringify(result)).not.toContain(token);
  });

  test("error 事件回傳 network，且不 reject、不含 token", async () => {
    const { verifyLineAccessTokenChannel, httpsMock } = loadHelpers();
    const token = "secret_token_network";
    httpsMock.request.mockImplementation(mockRequestOnce((req) => {
      req.emit("error", new Error(`boom ${token}`));
    }));

    const result = await verifyLineAccessTokenChannel(token);
    expect(result).toEqual({ clientId: "", error: "network" });
    expect(JSON.stringify(result)).not.toContain(token);
  });

  test("逾時回傳 timeout，且不 reject、不含 token", async () => {
    jest.useFakeTimers();
    const { verifyLineAccessTokenChannel, httpsMock } = loadHelpers();
    httpsMock.request.mockImplementation(mockRequestOnce(() => {}));

    const token = "secret_token_timeout";
    const promise = verifyLineAccessTokenChannel(token);
    jest.advanceTimersByTime(3000);
    const result = await promise;
    expect(result).toEqual({ clientId: "", error: "timeout" });
    expect(JSON.stringify(result)).not.toContain(token);
  });
});

describe("maskLineUserIdForLog", () => {
  test("長度足夠時只露前 4 碼與末 2 碼", () => {
    const { maskLineUserIdForLog } = loadHelpers();
    expect(maskLineUserIdForLog("U1234567890abcdef")).toBe("U123***ef");
  });

  test("長度不足 8 時只印 ***", () => {
    const { maskLineUserIdForLog } = loadHelpers();
    expect(maskLineUserIdForLog("U123456")).toBe("***");
    expect(maskLineUserIdForLog("")).toBe("***");
  });
});

describe("createCustomToken 呼叫順序契約（Opus 終審 F1）", () => {
  test("近期拒絕檢查 → 發 verify → await profile → await verify → 判定 → 建使用者 → 簽發 custom token", () => {
    const source = fs.readFileSync(path.join(__dirname, "../../functions/index.js"), "utf8");
    // 測試同步更新：3b 起 createCustomToken 改用 onCall.authIndependent，handler 本體不變。
    const start = source.indexOf('exports.createCustomToken = onCall.authIndependent("createCustomToken",');
    const end = source.indexOf("exports.issueQaTestToken = ");
    const block = source.slice(start, end);
    const order = [
      "assertLineAccessTokenNotRecentlyRejected(accessToken)",
      "verifyLineAccessTokenChannel(accessToken)",
      "await getLineProfileByAccessToken(accessToken)",
      "await channelCheck",
      "decideLineChannelCheck(channelCheckResult)",
      "if (channelDecision.reject)",
      "await ensureAuthUser(lineUserId)",
      "await setRoleClaimMerged(lineUserId, role)",
      "authAdmin.createCustomToken(lineUserId)",
    ].map((needle) => block.indexOf(needle));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((x, y) => x - y)).toEqual(order);
    expect(block).not.toMatch(/console\.[a-z]+\([^)]*accessToken/);
  });
});

describe("decideLineChannelCheck 白名單（MINI App 內部頻道，顧問 §3.1059／§3.1078）", () => {
  function loadDecide() {
    const source = fs.readFileSync(path.join(__dirname, "../../functions/index.js"), "utf8");
    const constLine = (name) => {
      const match = source.match(new RegExp(`^const ${name} = .*;$`, "m"));
      if (!match) throw new Error(`找不到常數 ${name}`);
      return match[0];
    };
    const sandbox = { String };
    vm.createContext(sandbox);
    vm.runInContext(
      [
        constLine("LINE_LOGIN_ALLOWED_CHANNEL_IDS"),
        constLine("LINE_CHANNEL_VERIFY_FAIL_OPEN"),
        constLine("LINE_CHANNEL_VERIFY_INVALID_TOKEN_ERRORS"),
        extractFunctionSource(source, "decideLineChannelCheck"),
        "this.decide = decideLineChannelCheck; this.allowed = LINE_LOGIN_ALLOWED_CHANNEL_IDS; this.failOpenDefault = LINE_CHANNEL_VERIFY_FAIL_OPEN;",
      ].join("\n"),
      sandbox
    );
    return sandbox;
  }

  test("白名單剛好是 Published、舊 LIFF、Developing、Review 四個頻道", () => {
    const { allowed } = loadDecide();
    expect([...allowed].sort()).toEqual(["2009084941", "2009525298", "2009525299", "2009525300"]);
    expect(Object.isFrozen(allowed)).toBe(true);
  });

  test.each(["2009525298", "2009525299", "2009525300", "2009084941"])("client_id %s 判定 allow", (clientId) => {
    const { decide } = loadDecide();
    expect(decide({ clientId })).toEqual({ decision: "allow", reject: false });
  });

  test.each(["9999999999", "2009525297", "2009525301", "2004847335", " 2009525298", "2009525298-q6GkZrky"])(
    "其他 client_id %s 仍判定 reject_mismatch",
    (clientId) => {
      const { decide } = loadDecide();
      expect(decide({ clientId })).toEqual({ decision: "reject_mismatch", reject: true });
    }
  );

  test("fail-open 行為不變：預設開啟；LINE 端異常放行、token 無效拒絕、無 client_id 依放行設定", () => {
    const { decide, failOpenDefault } = loadDecide();
    expect(failOpenDefault).toBe(true);
    for (const error of ["timeout", "network", "parse", "http_500", "http_429"]) {
      expect(decide({ clientId: "", error })).toEqual({ decision: "allow_verify_error", reject: false });
      expect(decide({ clientId: "", error }, false)).toEqual({ decision: "reject_verify_error", reject: true });
    }
    for (const error of ["http_400", "http_401", "http_403", "skipped"]) {
      expect(decide({ clientId: "", error })).toEqual({ decision: "reject_verify_error", reject: true });
    }
    expect(decide({ clientId: "" })).toEqual({ decision: "allow_verify_error", reject: false });
    expect(decide({ clientId: "" }, false)).toEqual({ decision: "reject_verify_error", reject: true });
    // 新加的內部頻道也不繞過錯誤判斷：有 error 時照錯誤分流。
    expect(decide({ clientId: "2009525298", error: "http_401" })).toEqual({ decision: "reject_verify_error", reject: true });
  });
});
