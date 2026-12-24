"use strict";

const crypto = require("crypto");
const { decryptRefreshToken } = require("../../functions/apple-refresh-token-crypto");
const { appleIdentityDocId } = require("../../functions/apple-member-uid");
const { MEMBER_UID_RE } = require("../../functions/auth-source");
const {
  setup, appleIdentityToken, response,
} = require("./app-login-test-helpers");

const newSub = () => `001234.${crypto.randomBytes(16).toString("hex")}.0001`;
const newUid = () => `U${crypto.randomBytes(16).toString("hex")}`;
const identityPath = sub => `appleIdentities/${appleIdentityDocId(sub)}`;
const identityOf = (h, sub) => h.fake.get(identityPath(sub));
const expired = { code: "failed-precondition", message: "LOGIN_EXPIRED" };
const rejected = { code: "unauthenticated", message: "LOGIN_REJECTED" };
const deleting = { code: "permission-denied", message: "ACCOUNT_DELETION_IN_PROGRESS" };
const later = { code: "unavailable", message: "TRY_LATER" };
const unavailable = { code: "internal", message: "LOGIN_UNAVAILABLE" };

function savedToken(h, sub) {
  const data = identityOf(h, sub);
  return decryptRefreshToken({
    refreshTokenEnc: data.refreshTokenEnc,
    keyVersion: data.keyVersion,
    identityDocId: appleIdentityDocId(sub),
    keyring: h.keyring,
  });
}

/** 建好一位 Apple 會員後回傳 { h, sub, uid }；呼叫紀錄歸零。 */
async function withMember(options) {
  const h = setup(options);
  const sub = newSub();
  await h.apple(h.appleRequest(sub, { createNew: true }));
  const { uid } = identityOf(h, sub);
  h.remote.calls.length = 0;
  h.logger.lines.length = 0;
  return { h, sub, uid };
}

/** 依 Apple 換權杖可能的結果做出假回應。 */
const EXCHANGE_FAILURES = [
  ["授權碼過期或用過", () => response(400, { error: "invalid_grant" }), expired, "warn"],
  ["逾時或斷線", () => { throw new Error("timeout"); }, later, "warn"],
  ["5xx", () => response(503, ""), later, "warn"],
  ["格式不對", () => response(200, "<html>"), later, "warn"],
  ["invalid_client", () => response(400, { error: "invalid_client" }), unavailable, "error"],
  ["沒給更新權杖", sub => () => response(200, { id_token: appleIdentityToken({ sub }) }), later, null],
];
const replyFor = (reply, sub) => (reply.length === 1 ? reply(sub) : reply);

describe("開關與身分核對", () => {
  test.each([
    ["文件不存在", {}],
    ["enabled 是 false", { "appleAuthConfig/runtime": { enabled: false } }],
    ["enabled 是字串", { "appleAuthConfig/runtime": { enabled: "true" } }],
    ["enabled 是 1", { "appleAuthConfig/runtime": { enabled: 1 } }],
  ])("%s → APPLE_LOGIN_DISABLED，不連外、不寫", async (_, seed) => {
    const h = setup({ seed, appleEnabled: false });
    await expect(h.apple(h.appleRequest(newSub(), { createNew: true })))
      .rejects.toMatchObject({ code: "failed-precondition", message: "APPLE_LOGIN_DISABLED" });
    expect(h.remote.calls).toHaveLength(0);
    expect(h.fake.state.writes).toHaveLength(0);
  });

  test("讀設定失敗視為關閉", async () => {
    const h = setup();
    const original = h.fake.db.collection;
    h.fake.db.collection = name => (name === "appleAuthConfig"
      ? { doc: () => ({ get: async () => { throw new Error("db"); } }) }
      : original(name));
    await expect(h.apple(h.appleRequest(newSub(), { createNew: true })))
      .rejects.toMatchObject({ message: "APPLE_LOGIN_DISABLED" });
    expect(h.remote.calls).toHaveLength(0);
  });

  test.each([
    ["對象是別的 App", { aud: "com.example.other" }],
    ["簽發者錯", { iss: "https://example.invalid" }],
    ["隨機值不符", { nonce: "0".repeat(64) }],
  ])("身分權杖%s → 拒絕，不查會員、不寫", async (_, claims) => {
    const h = setup();
    const sub = newSub();
    const request = h.appleRequest(sub, { createNew: true });
    const original = JSON.parse(Buffer.from(request.data.identityToken.split(".")[1], "base64url"));
    request.data.identityToken = appleIdentityToken({ ...original, ...claims });
    await expect(h.apple(request)).rejects.toMatchObject(rejected);
    expect(h.fake.state.writes).toHaveLength(0);
    expect(h.remote.count("token")).toBe(0);
  });

  test("簽章錯 → 拒絕", async () => {
    const h = setup();
    const request = h.appleRequest(newSub(), { createNew: true });
    const [a, b] = request.data.identityToken.split(".");
    request.data.identityToken = `${a}.${b}.${crypto.randomBytes(256).toString("base64url")}`;
    await expect(h.apple(request)).rejects.toMatchObject(rejected);
    expect(h.fake.state.writes).toHaveLength(0);
  });

  test("LINE 用途的票券不能走 Apple", async () => {
    const h = setup();
    const request = h.appleRequest(newSub(), { createNew: true });
    request.data.ticket = h.lineRequest(newUid()).data.ticket;
    await expect(h.apple(request)).rejects.toMatchObject(rejected);
    expect(h.remote.calls).toHaveLength(0);
  });

  test.each(["", "a b", "a\nb", "a\u0000", "c".repeat(1025), 5, undefined])("授權碼 %p 拒絕", async code => {
    const h = setup();
    const request = h.appleRequest(newSub());
    request.data.authorizationCode = code;
    await expect(h.apple(request)).rejects.toMatchObject({ message: "INVALID_REQUEST" });
    expect(h.fake.state.writes).toHaveLength(0);
  });
});

describe("需要選擇與建立", () => {
  test.each([undefined, false, "true", 1, {}, []])("createNew=%p 不算選擇：零寫入、沒換權杖", async createNew => {
    const h = setup();
    await expect(h.apple(h.appleRequest(newSub(), { createNew }))).resolves.toEqual({ needsChoice: true });
    expect(h.fake.state.writes).toHaveLength(0);
    expect(h.remote.count("token")).toBe(0);
    expect(h.auth.tokens).toHaveLength(0);
  });

  test("沒通過身分核對的人拿不到「需要選擇」", async () => {
    const h = setup();
    const request = h.appleRequest(newSub());
    request.data.identityToken = "a.b.c";
    await expect(h.apple(request)).rejects.toMatchObject(rejected);
  });

  test("同一份憑證再送 createNew:true 可建立；資料欄位正確", async () => {
    const h = setup();
    const sub = newSub();
    const request = h.appleRequest(sub);
    await expect(h.apple(request)).resolves.toEqual({ needsChoice: true });
    request.data.createNew = true;
    await expect(h.apple(request)).resolves.toEqual({ customToken: "custom-token-for-1" });

    const identity = identityOf(h, sub);
    expect(Object.keys(identity).sort())
      .toEqual(["createdAt", "keyVersion", "kind", "refreshTokenEnc", "state", "uid", "updatedAt"]);
    expect(identity).toMatchObject({ kind: "primary", state: "active", keyVersion: 1 });
    expect(identity.uid).toMatch(MEMBER_UID_RE);
    // 對照與來源只在交易內用 create 寫，不可覆蓋既有文件。
    const creates = h.fake.txWrites().filter(write => write.op === "create").map(write => write.path);
    expect(creates).toEqual(expect.arrayContaining([identityPath(sub), `authSources/${identity.uid}`]));
    expect(savedToken(h, sub)).toBe(request.refreshToken);
    expect(identity.refreshTokenEnc).not.toContain(request.refreshToken);
    expect(h.fake.get(`authSources/${identity.uid}`)).toMatchObject({ provider: "apple" });
    expect(h.fake.get(`iosAppConsents/${identity.uid}`).versions["ios-1"].via).toBe("apple_login");
    expect(h.auth.users.get(identity.uid).customClaims).toEqual({ role: "user", authSource: "apple" });
    expect(h.fake.has(`users/${identity.uid}`)).toBe(false);
    // Apple 的姓名與信箱完全沒有經過這裡：不寫顯示名稱、不呼叫暱稱同步。
    expect(h.events).toEqual(["ensureAuthUser"]);
    expect(h.auth.users.get(identity.uid).displayName).toBeUndefined();
  });

  test("兩次之間另一台已建立 → 第二次登入既有會員", async () => {
    const h = setup();
    const sub = newSub();
    const first = h.appleRequest(sub);
    await expect(h.apple(first)).resolves.toEqual({ needsChoice: true });
    await h.apple(h.appleRequest(sub, { createNew: true }));
    const { uid } = identityOf(h, sub);
    await h.apple(first);
    expect(h.auth.tokens).toEqual([uid, uid]);
    expect(h.fake.list("authSources")).toEqual([uid]);
  });

  test("兩台裝置同時建立 → 一個會員、一份對照、一份來源、一份同意", async () => {
    const h = setup();
    const sub = newSub();
    await Promise.all([1, 2].map(() => h.apple(h.appleRequest(sub, { createNew: true }))));
    expect(h.fake.list("appleIdentities")).toHaveLength(1);
    expect(h.fake.list("authSources")).toHaveLength(1);
    expect(h.fake.list("iosAppConsents")).toHaveLength(1);
    expect(new Set(h.auth.tokens).size).toBe(1);
  });

  test("回應遺失後再送 → LOGIN_EXPIRED；重按登入同一會員", async () => {
    const h = setup();
    const sub = newSub();
    const request = h.appleRequest(sub, { createNew: true });
    await h.apple(request);
    await expect(h.apple(request)).rejects.toMatchObject(expired);
    await h.apple(h.appleRequest(sub));
    expect(new Set(h.auth.tokens).size).toBe(1);
  });

  test("保留代號與已被使用的代號都會重產", async () => {
    const taken = `U${"1".repeat(32)}`;
    const reserved = `U${"0".repeat(28)}0091`;
    const fresh = `U${"2".repeat(32)}`;
    const queue = [reserved, taken, fresh].map(uid => Buffer.from(uid.slice(1), "hex"));
    const h = setup({
      seed: { [`users/${taken}`]: { role: "user" } },
      overrides: { randomBytes: size => (size === 16 ? queue.shift() : crypto.randomBytes(size)) },
    });
    const sub = newSub();
    await h.apple(h.appleRequest(sub, { createNew: true }));
    expect(identityOf(h, sub).uid).toBe(fresh);
  });

  test("查登入帳號出錯時不當成代號沒被用", async () => {
    const h = setup();
    h.auth.fail.getUser = Object.assign(new Error("x"), { code: "auth/internal-error" });
    const sub = newSub();
    await expect(h.apple(h.appleRequest(sub, { createNew: true }))).rejects.toMatchObject(later);
    expect(identityOf(h, sub)).toBeUndefined();
  });
});

describe("對照資料檢查", () => {
  test.each([
    ["kind 是 linked", { kind: "linked" }],
    ["沒有 kind", { kind: undefined }],
    ["kind 未知", { kind: "other" }],
    ["state 未知", { state: "done" }],
    ["沒有 state", { state: undefined }],
    ["代號格式不對", { uid: "abc" }],
  ])("%s → LOGIN_UNAVAILABLE，記錯誤，不寫", async (_, patch) => {
    const sub = newSub();
    const data = { uid: newUid(), kind: "primary", state: "active", ...patch };
    Object.keys(data).forEach(key => data[key] === undefined && delete data[key]);
    const h = setup({ seed: { [identityPath(sub)]: data } });
    await expect(h.apple(h.appleRequest(sub, { createNew: true }))).rejects.toMatchObject(unavailable);
    expect(h.fake.state.writes).toHaveLength(0);
    expect(h.remote.count("token")).toBe(0);
    expect(h.logger.lines.some(line => line.level === "error" && line.text.includes("identity_conflict"))).toBe(true);
  });
});

describe("已啟用的會員", () => {
  test("再次登入：更新保存的權杖並清掉撤銷失敗次數；不重建帳號", async () => {
    const { h, sub, uid } = await withMember();
    h.fake.put(identityPath(sub), { ...identityOf(h, sub), revokeFailures: 3 });
    h.events.length = 0;
    const request = h.appleRequest(sub);
    await h.apple(request);
    expect(savedToken(h, sub)).toBe(request.refreshToken);
    expect(identityOf(h, sub)).not.toHaveProperty("revokeFailures");
    expect(h.events).toEqual([]);
    expect(h.auth.tokens).toEqual([uid, uid]);
  });

  test.each([
    ["沒有同意紀錄", async (h, uid) => h.fake.db.collection("iosAppConsents").doc(uid).delete()],
    ["撤回過", async (h, uid) => h.fake.db.collection("iosAppConsents").doc(uid).update({ withdrawnAt: 1 })],
  ])("%s → 這次登入寫下同意", async (_, arrange) => {
    const { h, sub, uid } = await withMember();
    await arrange(h, uid);
    await h.apple(h.appleRequest(sub));
    const consent = h.fake.get(`iosAppConsents/${uid}`);
    expect(consent.versions["ios-1"].via).toBe("apple_login");
    expect(consent).not.toHaveProperty("withdrawnAt");
  });

  test("角色照 users 文件；沒有來源文件不寫 authSource", async () => {
    const { h, sub, uid } = await withMember();
    h.fake.put(`users/${uid}`, { role: "admin" });
    h.auth.users.set(uid, { disabled: false });
    await h.fake.db.collection("authSources").doc(uid).delete();
    await h.apple(h.appleRequest(sub));
    expect(h.auth.users.get(uid).customClaims).toEqual({ role: "admin" });
  });

  test.each([
    ["停用", (h, uid) => h.auth.users.set(uid, { disabled: true })],
    ["登入帳號不存在（刪除中的空檔）", (h, uid) => h.auth.users.delete(uid)],
  ])("%s → 拒絕，不換權杖、不重建", async (_, arrange) => {
    const { h, sub, uid } = await withMember();
    arrange(h, uid);
    h.events.length = 0;
    const before = h.auth.users.has(uid);
    await expect(h.apple(h.appleRequest(sub, { createNew: true }))).rejects.toMatchObject(deleting);
    expect(h.remote.count("token")).toBe(0);
    expect(h.events).toEqual([]);
    expect(h.auth.users.has(uid)).toBe(before);
  });

  test("刪除執行中（帳號還沒停用）→ 拒絕並撤銷剛換到的權杖", async () => {
    const { h, sub, uid } = await withMember();
    h.fake.put(`accountDeletionRequests/${uid}`, { state: "executing" });
    const before = identityOf(h, sub).refreshTokenEnc;
    const request = h.appleRequest(sub);
    await expect(h.apple(request)).rejects.toMatchObject(deleting);
    expect(h.remote.calls.filter(call => call.kind === "revoke").map(call => call.params.token))
      .toEqual([request.refreshToken]);
    expect(identityOf(h, sub).refreshTokenEnc).toBe(before);
    expect(h.auth.tokens).toHaveLength(1);
  });

  test.each(EXCHANGE_FAILURES)("換權杖%s → 照常登入、不改保存的權杖", async (_, reply, __, level) => {
    const { h, sub } = await withMember();
    const before = identityOf(h, sub).refreshTokenEnc;
    await expect(h.apple(h.appleRequest(sub, { exchange: replyFor(reply, sub) }))).resolves.toBeDefined();
    expect(identityOf(h, sub).refreshTokenEnc).toBe(before);
    expect(h.remote.count("revoke")).toBe(0);
    if (level) {
      expect(h.logger.lines.some(line => line.level === level && line.text.includes("exchange"))).toBe(true);
    }
  });

  test("登入金鑰讀不到或壞掉 → 照常登入，記錯誤", async () => {
    let secret = null;
    const { h, sub } = await withMember({
      overrides: { getSigninKey: () => secret ?? require("./app-login-test-helpers").SIGNIN_SECRET },
    });
    secret = "broken";
    await expect(h.apple(h.appleRequest(sub))).resolves.toBeDefined();
    expect(h.remote.count("token")).toBe(0);
    expect(h.logger.lines.some(line => line.level === "error" && line.text.includes("apple_config_invalid"))).toBe(true);
  });

  test("換回的身分權杖拿不到公鑰 → 照常登入、不存這次的權杖", async () => {
    const { h, sub } = await withMember();
    const before = identityOf(h, sub).refreshTokenEnc;
    const unknownKid = () => {
      const [, payload, signature] = appleIdentityToken({ sub }).split(".");
      const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: "other" })).toString("base64url");
      return response(200, { id_token: `${header}.${payload}.${signature}`, refresh_token: "r" });
    };
    // 第一次未知 kid 會確實重抓仍沒有（拒絕）；冷卻中的第二次才是「拿不到公鑰」。
    await expect(h.apple(h.appleRequest(sub, { exchange: unknownKid }))).rejects.toMatchObject(rejected);
    await expect(h.apple(h.appleRequest(sub, { exchange: unknownKid }))).resolves.toBeDefined();
    expect(identityOf(h, sub).refreshTokenEnc).toBe(before);
  });

  test("換回的 sub 不同 → 拒絕", async () => {
    const { h, sub } = await withMember();
    const before = identityOf(h, sub).refreshTokenEnc;
    const other = () => response(200, { id_token: appleIdentityToken({ sub: newSub() }), refresh_token: "r" });
    await expect(h.apple(h.appleRequest(sub, { exchange: other }))).rejects.toMatchObject(rejected);
    expect(identityOf(h, sub).refreshTokenEnc).toBe(before);
    expect(h.auth.tokens).toHaveLength(1);
  });
});

describe("新會員與未啟用：換權杖失敗就不建", () => {
  test.each(EXCHANGE_FAILURES)("新會員：換權杖%s", async (_, reply, expected) => {
    const h = setup();
    const sub = newSub();
    await expect(h.apple(h.appleRequest(sub, { createNew: true, exchange: replyFor(reply, sub) })))
      .rejects.toMatchObject(expected);
    expect(identityOf(h, sub)).toBeUndefined();
    expect(h.fake.list("authSources")).toHaveLength(0);
    expect(h.fake.list("iosAppConsents")).toHaveLength(0);
    expect(h.auth.users.size).toBe(0);
    expect(h.auth.tokens).toHaveLength(0);
  });

  test.each(EXCHANGE_FAILURES)("未啟用：換權杖%s", async (_, reply, expected) => {
    const sub = newSub();
    const h = setup({ seed: { [identityPath(sub)]: { uid: newUid(), kind: "primary", state: "pending" } } });
    await expect(h.apple(h.appleRequest(sub, { exchange: replyFor(reply, sub) }))).rejects.toMatchObject(expected);
    expect(identityOf(h, sub).state).toBe("pending");
    expect(h.auth.users.size).toBe(0);
    expect(h.auth.tokens).toHaveLength(0);
  });

  test("新會員：換回的 sub 不同 → 拒絕", async () => {
    const h = setup();
    const sub = newSub();
    const other = () => response(200, { id_token: appleIdentityToken({ sub: newSub() }), refresh_token: "r" });
    await expect(h.apple(h.appleRequest(sub, { createNew: true, exchange: other }))).rejects.toMatchObject(rejected);
    expect(identityOf(h, sub)).toBeUndefined();
    expect(h.auth.users.size).toBe(0);
  });
});

describe("中斷後重按", () => {
  test.each([
    ["建登入帳號前", h => { h.auth.fail.createUser = new Error("x"); }, h => { delete h.auth.fail.createUser; }],
    ["寫標記前", h => { h.auth.fail.setCustomUserClaims = new Error("x"); },
      h => { delete h.auth.fail.setCustomUserClaims; }],
    ["簽發前", h => { h.auth.fail.createCustomToken = new Error("x"); },
      h => { delete h.auth.fail.createCustomToken; }],
  ])("%s", async (_, breakIt, fix) => {
    const h = setup();
    const sub = newSub();
    breakIt(h);
    await expect(h.apple(h.appleRequest(sub, { createNew: true }))).rejects.toMatchObject(later);
    const { uid } = identityOf(h, sub);
    fix(h);
    await h.apple(h.appleRequest(sub));
    expect(h.auth.tokens).toEqual([uid]);
    expect(identityOf(h, sub)).toMatchObject({ uid, state: "active" });
    expect(h.fake.list("iosAppConsents")).toEqual([uid]);
    expect(h.fake.list("authSources")).toEqual([uid]);
  });

  test("標啟用前", async () => {
    const h = setup();
    const sub = newSub();
    const original = h.fake.db.collection;
    let broken = true;
    h.fake.db.collection = name => {
      const collection = original(name);
      if (name !== "appleIdentities") return collection;
      return {
        ...collection,
        doc: id => {
          const ref = collection.doc(id);
          return { ...ref, update: async data => { if (broken) throw new Error("x"); return ref.update(data); } };
        },
      };
    };
    await expect(h.apple(h.appleRequest(sub, { createNew: true }))).rejects.toMatchObject(later);
    const { uid } = identityOf(h, sub);
    expect(identityOf(h, sub).state).toBe("pending");
    broken = false;
    await h.apple(h.appleRequest(sub));
    expect(identityOf(h, sub)).toMatchObject({ uid, state: "active" });
  });
});

describe("交易失敗時的撤銷", () => {
  const revoked = h => h.remote.calls.filter(call => call.kind === "revoke").map(call => call.params.token);
  const failTransactions = h => {
    const original = h.fake.db.runTransaction;
    h.fake.db.runTransaction = async () => { throw new Error("tx"); };
    return () => { h.fake.db.runTransaction = original; };
  };
  const breakReread = (h, sub) => {
    const original = h.fake.db.collection;
    let reads = 0;
    h.fake.db.collection = name => {
      const collection = original(name);
      if (name !== "appleIdentities") return collection;
      return {
        ...collection,
        doc: id => {
          const ref = collection.doc(id);
          return { ...ref, get: async () => { reads += 1; if (reads > 1) throw new Error("x"); return ref.get(); } };
        },
      };
    };
  };

  test("事前沒有對照、重讀確定不存在 → 撤銷，回原本的錯誤", async () => {
    const h = setup();
    const sub = newSub();
    failTransactions(h);
    const request = h.appleRequest(sub, { createNew: true });
    await expect(h.apple(request)).rejects.toMatchObject(later);
    expect(revoked(h)).toEqual([request.refreshToken]);
  });

  test("重讀失敗 → 不撤銷", async () => {
    const h = setup();
    const sub = newSub();
    failTransactions(h);
    breakReread(h, sub);
    await expect(h.apple(h.appleRequest(sub, { createNew: true }))).rejects.toMatchObject(later);
    expect(revoked(h)).toEqual([]);
  });

  test("交易其實提交了、回應遺失（重讀已存在）→ 不撤銷", async () => {
    const h = setup();
    const sub = newSub();
    const original = h.fake.db.runTransaction;
    h.fake.db.runTransaction = async callback => { await original(callback); throw new Error("lost response"); };
    await expect(h.apple(h.appleRequest(sub, { createNew: true }))).rejects.toMatchObject(later);
    expect(identityOf(h, sub)).toBeDefined();
    expect(revoked(h)).toEqual([]);
  });

  test("已啟用的會員、其他失敗 → 不撤銷", async () => {
    const { h, sub } = await withMember();
    failTransactions(h);
    await expect(h.apple(h.appleRequest(sub))).rejects.toMatchObject(later);
    expect(revoked(h)).toEqual([]);
  });

  test("撤銷失敗或不回應不改變回給 App 的錯誤；最多等 4 秒", async () => {
    const h = setup();
    failTransactions(h);
    h.remote.revoke = () => new Promise(() => {});
    const request = h.appleRequest(newSub(), { createNew: true });
    jest.useFakeTimers();
    try {
      let settled = false;
      const outcome = expect(h.apple(request).finally(() => { settled = true; })).rejects.toMatchObject(later);
      await jest.advanceTimersByTimeAsync(3999);
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      await outcome;
    } finally {
      jest.useRealTimers();
    }
  });

  test("同意寫入失敗 → 沒有登入憑證、對照、來源，且撤銷", async () => {
    const h = setup({ overrides: { recordConsent: async () => { throw new Error("write failed"); } } });
    const sub = newSub();
    const request = h.appleRequest(sub, { createNew: true });
    await expect(h.apple(request)).rejects.toMatchObject(later);
    expect(h.fake.state.writes.filter(write => !write.path.startsWith("loginNonces/"))).toHaveLength(0);
    expect(h.auth.tokens).toHaveLength(0);
    expect(revoked(h)).toEqual([request.refreshToken]);
  });

  // 重讀確定沒有對照、撤銷送出的同時另一台剛建好：這個空檔接受，下次登入要能存到新權杖。
  test("撤銷途中另一台建好會員 → 下次登入存新權杖，帳號不受損", async () => {
    const h = setup();
    const sub = newSub();
    const restore = failTransactions(h);
    h.remote.revoke = async () => {
      restore();
      h.remote.revoke = () => response(200, "");
      await h.apple(h.appleRequest(sub, { createNew: true }));
      return response(200, "");
    };
    await expect(h.apple(h.appleRequest(sub, { createNew: true }))).rejects.toMatchObject(later);
    const { uid } = identityOf(h, sub);

    const next = h.appleRequest(sub);
    await expect(h.apple(next)).resolves.toBeDefined();
    expect(savedToken(h, sub)).toBe(next.refreshToken);
    expect(identityOf(h, sub)).toMatchObject({ uid, state: "active" });
    expect(h.fake.list("authSources")).toEqual([uid]);
    expect(h.fake.list("iosAppConsents")).toEqual([uid]);
    expect(new Set(h.auth.tokens)).toEqual(new Set([uid]));
  });
});

test("紀錄與錯誤找不到權杖、授權碼、票券、sub、代號、金鑰", async () => {
  const { h, sub, uid } = await withMember();
  const ok = h.appleRequest(sub);
  await h.apple(ok);
  const failing = h.appleRequest(sub, { exchange: () => response(400, { error: "invalid_client" }) });
  await h.apple(failing);
  h.fake.put(`accountDeletionRequests/${uid}`, { state: "executing" });
  const denied = h.appleRequest(sub);
  const error = await h.apple(denied).catch(e => e);
  const { SIGNIN_PEM, KEY_ID, TEAM_ID } = require("./app-login-test-helpers");
  const secrets = [sub, appleIdentityDocId(sub), uid, KEY_ID, TEAM_ID, SIGNIN_PEM.split("\n")[1]];
  for (const request of [ok, failing, denied]) {
    secrets.push(request.data.identityToken, request.data.authorizationCode, request.data.ticket, request.refreshToken);
  }
  const output = h.logger.lines.map(line => line.text).join("\n") + String(error.stack) + JSON.stringify(error);
  expect(h.logger.lines.length).toBeGreaterThan(2);
  for (const secret of secrets) expect(output).not.toContain(secret);
});
