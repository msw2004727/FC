"use strict";

/** 「搜尋所有會員」開關：判定範圍，以及名錄在範圍關閉時只列出好友與關注。 */

const { createFakeFirestore, loadFunctionsIndex, HttpsError } = require("./registration-callable-harness");
const {
  MEMBER_SEARCH_CODE,
  USER_MEMBER_SEARCH_CODE,
  MAX_CONNECTIONS,
  createMemberSearchScopeResolver,
  memberSearchSource,
  selectConnectionUids,
} = require("../../functions/member-search-scope");
const { createListUserDirectoryHandler } = require("../../functions/user-directory");
const catalog = require("../../functions/permission-catalog.json");

const uid = (n) => `U${String(n).padStart(32, "1")}`;
const A = uid("a1");
const B = uid("b2");
const C = uid("c3");
const F1 = uid("f1");
const F2 = uid("f2");
const F3 = uid("f3");
const STRANGER = uid("99");

const friend = { fr: true, f: false };
const follow = { fr: false, f: true };
const follower = { fr: false, f: false };

const member = (id, role = "user", extra = {}) => ({ [`users/${id}`]: { uid: id, displayName: `會員${id.slice(-3)}`, role, ...extra } });
const graph = (id, entries) => ({ [`socialGraph/${id}`]: { entries } });
const userSwitch = (disabledCodes) => ({ "roleActivityCapabilities/user": { capabilities: [], disabledCodes } });

function baseSeed(extra = {}) {
  return {
    ...member(A), ...member(B, "coach"), ...member(C, "admin"),
    ...member(F1), ...member(F2), ...member(F3), ...member(STRANGER),
    ...graph(A, { [F1]: friend, [F2]: follow, [STRANGER]: follower }),
    ...graph(B, { [F3]: friend }),
    ...userSwitch([USER_MEMBER_SEARCH_CODE]),
    "rolePermissions/coach": { permissions: [], disabledCodes: [MEMBER_SEARCH_CODE] },
    "rolePermissions/admin": { permissions: [] },
    ...extra,
  };
}

/** 在記憶體假庫外面包一層：記錄整份讀取與 getAll，並可讓指定讀取失敗或暫停。 */
function setup(seed = baseSeed(), options = {}) {
  const fake = createFakeFirestore(seed);
  const spy = { fullGets: 0, getAll: [], failPath: null, failGetAll: false, holdFull: null };
  const db = {
    collection(name) {
      const real = fake.db.collection(name);
      return {
        ...real,
        get: async () => {
          if (name === "users") spy.fullGets += 1;
          const snapshot = await real.get();
          if (spy.holdFull) await spy.holdFull;
          return snapshot;
        },
        doc(id) {
          const ref = real.doc(id);
          return {
            ...ref,
            get: async () => {
              if (spy.failPath === ref.path) throw Object.assign(new Error(`boom ${ref.path}`), { code: 14 });
              return ref.get();
            },
          };
        },
      };
    },
    getAll: async (...refs) => {
      spy.getAll.push(refs.map((ref) => ref.path));
      if (spy.failGetAll) throw Object.assign(new Error(`boom ${refs[0].path}`), { code: 14 });
      return fake.db.getAll(...refs);
    },
  };
  const logger = { error: jest.fn(), warn: jest.fn() };
  const getCallerRole = jest.fn(async (request) => fake.get(`users/${request.auth.uid}`)?.role || "user");
  const resolveSearchScope = jest.fn(createMemberSearchScopeResolver({ db, getCallerRole, logger }));
  const handler = createListUserDirectoryHandler({ db, HttpsError, resolveSearchScope, logger, ...options });
  const call = (caller, data) => handler({ auth: { uid: caller }, data });
  return { fake, spy, db, logger, getCallerRole, resolveSearchScope, handler, call };
}

const ids = (result) => result.users.map((user) => user.uid).sort();
const sorted = (...list) => [...list].sort();
const everyone = sorted(A, B, C, F1, F2, F3, STRANGER);

describe("範圍判定", () => {
  const resolve = async (role, docs) => {
    const fake = createFakeFirestore(docs);
    const resolver = createMemberSearchScopeResolver({ db: fake.db, getCallerRole: async () => role, logger: { error: jest.fn() } });
    return { result: await resolver({ auth: { uid: A } }), fake };
  };
  const roles = ["user", "coach", "captain", "venue_owner", "admin", "reviewer", "helper"];
  const sourceOf = (role) => (role === "user" || role === "reviewer"
    ? { path: "roleActivityCapabilities/user", code: USER_MEMBER_SEARCH_CODE }
    : { path: `rolePermissions/${role}`, code: MEMBER_SEARCH_CODE });
  const values = [
    ["關閉", (code) => ({ disabledCodes: [code] }), "connections"],
    ["陣列含其他碼", () => ({ disabledCodes: ["competition.host"] }), "all"],
    ["空陣列", () => ({ disabledCodes: [] }), "all"],
    ["沒有欄位", () => ({}), "all"],
    ["null", () => ({ disabledCodes: null }), "connections", true],
    ["字串", () => ({ disabledCodes: "x" }), "connections", true],
    ["物件", () => ({ disabledCodes: {} }), "connections", true],
  ];

  test.each(roles.flatMap((role) => values.map(([label, doc, scope, broken = false]) => [role, label, doc, scope, broken])))(
    "%s／%s", async (role, _label, doc, scope, unavailable) => {
      const source = sourceOf(role);
      const { result } = await resolve(role, { [source.path]: doc(source.code) });
      expect(result).toEqual({ scope, unavailable });
    },
  );

  test.each([
    ["user", "all"], ["coach", "all"], ["captain", "all"], ["venue_owner", "all"], ["admin", "all"],
    ["reviewer", "all"], ["helper", "connections"],
  ])("%s 的文件不存在 → %s", async (role, scope) => {
    expect((await resolve(role, {})).result).toEqual({ scope, unavailable: false });
  });

  test("總管固定全部，不讀開關文件", async () => {
    const { result, fake } = await resolve("super_admin", {
      ...userSwitch([USER_MEMBER_SEARCH_CODE]), "rolePermissions/super_admin": { disabledCodes: [MEMBER_SEARCH_CODE] },
    });
    expect(result).toEqual({ scope: "all", unavailable: false });
    expect(fake.state.readLog).toEqual([]);
  });

  test.each(["a/b", "..", "__x__"])("層級字串 %s 不能當文件代號：關閉且不讀文件", async (role) => {
    expect(memberSearchSource(role)).toBeNull();
    const { result, fake } = await resolve(role, {});
    expect(result).toEqual({ scope: "connections", unavailable: false });
    expect(fake.state.readLog).toEqual([]);
  });

  test.each(["caller-role", "switch"])("%s 讀取失敗：只列好友與關注並標示讀不到，記錄不含代號", async (operation) => {
    const { spy, logger, getCallerRole, call } = setup(baseSeed(userSwitch([])));
    if (operation === "switch") spy.failPath = "roleActivityCapabilities/user";
    else getCallerRole.mockRejectedValue(new Error(`no users/${A}`));
    const result = await call(A);
    expect(result).toMatchObject({ scope: "connections", scopeUnavailable: true });
    expect(ids(result)).toEqual(sorted(F1, F2));
    expect(spy.fullGets).toBe(0);
    expect(logger.error).toHaveBeenCalledWith(
      "[memberSearchScope] failed to resolve search scope", expect.objectContaining({ operation }),
    );
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(A);
  });
});

describe("名錄範圍", () => {
  test("沒有注入範圍判定就拒絕建立", () => {
    expect(() => createListUserDirectoryHandler({ db: createFakeFirestore({}).db, HttpsError })).toThrow(TypeError);
  });

  test.each([[undefined], [{}], [{ scope: "ALL" }], [{ scope: "everyone" }]])("判定結果 %p 一律受限", async (value) => {
    const { db } = setup();
    const handler = createListUserDirectoryHandler({ db, HttpsError, resolveSearchScope: async () => value });
    const result = await handler({ auth: { uid: A } });
    expect(result).toEqual({ users: expect.any(Array), scope: "connections" });
    expect(ids(result)).toEqual(sorted(F1, F2));
  });

  test("開與關交錯及同時呼叫：各自只拿到自己的範圍，共用名單不受影響", async () => {
    const { call, spy } = setup();
    let release;
    spy.holdFull = new Promise((resolve) => { release = resolve; });
    const loading = call(C);
    // 完整載入尚未完成時，受限的呼叫不等它。
    const [aEarly, bEarly] = await Promise.all([call(A), call(B)]);
    expect(ids(aEarly)).toEqual(sorted(F1, F2));
    expect(ids(bEarly)).toEqual([F3]);
    expect(spy.fullGets).toBe(1);
    release();
    const full = await loading;
    expect(full.scope).toBe("all");
    expect(ids(full)).toEqual(everyone);

    for (const caller of [A, B, C, A, C]) {
      const result = await call(caller);
      expect(ids(result)).toEqual({ [A]: sorted(F1, F2), [B]: [F3], [C]: everyone }[caller]);
    }
    const together = await Promise.all([call(A), call(B), call(C)]);
    expect(together.map(ids)).toEqual([sorted(F1, F2), [F3], everyone]);
    expect((await call(C))).toEqual(full);

    // 改動回傳物件不影響下一次
    for (const result of [await call(A), await call(C)]) {
      result.users.forEach((user) => { user.displayName = "改掉"; });
      result.users.length = 0;
    }
    expect(await call(C)).toEqual(full);
    expect((await call(A)).users.map((user) => user.displayName)).not.toContain("改掉");
    expect(spy.fullGets).toBe(1);
  });

  test("受限呼叫之後，開啟者仍拿到完整名單", async () => {
    const { call } = setup();
    await call(A);
    await call(B);
    expect(ids(await call(C))).toEqual(everyone);
  });

  test("關閉且沒有有效快取：不讀整個會員集合；快取過期也一樣", async () => {
    let time = 1000;
    const { call, spy } = setup(baseSeed(), { cacheTtlMs: 100, now: () => time });
    expect(ids(await call(A))).toEqual(sorted(F1, F2));
    expect(spy.fullGets).toBe(0);
    expect(spy.getAll).toEqual([[`users/${F1}`, `users/${F2}`]]);

    await call(C);
    expect(spy.fullGets).toBe(1);
    await call(A);
    expect(spy.getAll).toHaveLength(1);
    time = 1100;
    expect(ids(await call(A))).toEqual(sorted(F1, F2));
    expect(spy.fullGets).toBe(1);
    expect(spy.getAll).toHaveLength(2);
  });

  test("多餘的請求欄位不會放寬範圍", async () => {
    const { call } = setup();
    const plain = await call(A);
    for (const data of [{ purpose: "admin" }, { scope: "all" }, { all: true }, { purpose: "admin", scope: "all", all: true }]) {
      expect(await call(A, data)).toEqual(plain);
    }
  });

  test("一般用戶關閉、但有個別後台授權：仍受限", async () => {
    const { call } = setup(baseSeed({
      [`userPermissionGrants/${A}`]: { uid: A, enabled: true, permissions: ["admin.users.entry", "admin.messages.compose"] },
    }));
    expect(ids(await call(A))).toEqual(sorted(F1, F2));
  });

  test("開關改變後下一次呼叫立即生效（完整快取仍有效時也是）", async () => {
    const { call, fake, spy } = setup(baseSeed(userSwitch([])));
    expect(ids(await call(A))).toEqual(everyone);
    fake.put("roleActivityCapabilities/user", { capabilities: [], disabledCodes: [USER_MEMBER_SEARCH_CODE] });
    expect(await call(A)).toMatchObject({ scope: "connections" });
    expect(ids(await call(A))).toEqual(sorted(F1, F2));
    fake.put("roleActivityCapabilities/user", { capabilities: [], disabledCodes: [] });
    expect(ids(await call(A))).toEqual(everyone);
    expect(spy.fullGets).toBe(1);
  });

  test("沒有好友資料或沒有任何好友與關注：空名單且不批次讀取", async () => {
    for (const seed of [baseSeed({ ...graph(A, {}) }), baseSeed({ ...graph(A, { [STRANGER]: follower }) })]) {
      const { call, spy } = setup(seed);
      expect(await call(A)).toEqual({ users: [], scope: "connections" });
      expect(spy.getAll).toEqual([]);
    }
    const { call, fake, spy } = setup();
    await fake.db.collection("socialGraph").doc(A).delete();
    expect(await call(A)).toEqual({ users: [], scope: "connections" });
    expect(spy.getAll).toEqual([]);
  });

  test("只認布林 true；對方關注我、本人與壞掉的項目不列", () => {
    const result = selectConnectionUids({ entries: {
      [A]: friend, [F1]: follow, [F2]: friend, [STRANGER]: follower,
      s1: { fr: "true" }, s2: { f: 1 }, s3: {}, s4: null, s5: true, s6: [],
      "": friend, "a/b": friend, ["x".repeat(129)]: friend,
    } }, A);
    expect(result).toEqual({ uids: [F2, F1], truncated: false });
    for (const data of [null, undefined, {}, { entries: null }, { entries: [] }]) {
      expect(selectConnectionUids(data, A)).toEqual({ uids: [], truncated: false });
    }
  });

  test.each([[MAX_CONNECTIONS, false], [MAX_CONNECTIONS + 1, true]])(
    "%i 人：最多 500，好友優先，截斷=%p", async (total, truncated) => {
      const followed = uid("7777");
      const friends = Array.from({ length: total - 1 }, (_, index) => uid(1000 + index * 2));
      const entries = { [followed]: follow, ...Object.fromEntries(friends.map((id) => [id, friend])) };
      const seed = baseSeed({ ...graph(A, entries), ...Object.assign({}, ...[followed, ...friends].map((id) => member(id))) });
      const { call, spy, logger } = setup(seed);
      const result = await call(A);
      expect(result.users).toHaveLength(MAX_CONNECTIONS);
      expect(spy.getAll[0]).toHaveLength(MAX_CONNECTIONS);
      expect(ids(result).includes(followed)).toBe(!truncated);
      expect("truncated" in result).toBe(truncated);
      expect(logger.warn).toHaveBeenCalledTimes(truncated ? 1 : 0);
      if (truncated) expect(logger.warn.mock.calls[0][1]).toEqual({ count: MAX_CONNECTIONS });
    },
  );

  test.each([["沒有快取", false], ["完整快取有效", true]])(
    "%s：停權、審查代號、找不到文件的好友不列，結果依名稱排序", async (_label, warm) => {
      const reserved = `U${"0".repeat(28)}0091`;
      const gone = uid("404");
      const { call, spy } = setup(baseSeed({
        ...member(F3, "user", { isRestricted: true }),
        ...member(reserved),
        ...member(F1, "user", { displayName: "B" }),
        ...member(F2, "admin", { displayName: "A", stealth: true }),
        ...graph(A, { [F1]: friend, [F2]: friend, [F3]: friend, [reserved]: friend, [gone]: friend }),
      }));
      if (warm) await call(C);
      const result = await call(A);
      expect(result.users).toEqual(["A", "B"].map((name) => ({
        uid: name === "A" ? F2 : F1, name, displayName: name, pictureUrl: "", role: "user",
      })));
      expect(spy.getAll).toHaveLength(warm ? 0 : 1);
    },
  );

  test("會員文件的身分欄位與代號不符：不列", async () => {
    const { call } = setup(baseSeed({ ...member(F1, "user", { uid: STRANGER }), ...graph(A, { [F1]: friend }) }));
    expect(await call(A)).toEqual({ users: [], scope: "connections" });
  });

  test.each([
    ["connections-graph", (spy) => { spy.failPath = `socialGraph/${A}`; }],
    ["connections-users", (spy) => { spy.failGetAll = true; }],
  ])("%s 讀取失敗：回 unavailable，不回空名單", async (operation, breakIt) => {
    const { call, spy, logger } = setup();
    breakIt(spy);
    await expect(call(A)).rejects.toMatchObject({ code: "unavailable", message: "USER_DIRECTORY_UNAVAILABLE" });
    expect(logger.error).toHaveBeenCalledWith(
      "[listUserDirectory] failed to load directory", { operation, error: "14" },
    );
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(A);
  });

  test("完整快取有效時，好友資料讀取失敗仍回 unavailable", async () => {
    const { call, spy } = setup();
    await call(C);
    spy.failPath = `socialGraph/${A}`;
    await expect(call(A)).rejects.toMatchObject({ code: "unavailable" });
  });

  test("verifyUids：確認已選會員的回應維持不變", async () => {
    const selected = [F3, F1];
    const data = { verifyUids: selected };
    const closed = setup();
    const open = setup(baseSeed(userSwitch([])));
    const result = await closed.call(A, data);
    expect(result).toEqual(await open.call(A, data));
    expect(Object.keys(result)).toEqual(["users"]);
    expect(ids(result)).toEqual(sorted(...selected));
    expect(closed.resolveSearchScope).not.toHaveBeenCalled();
    expect(closed.fake.state.readLog.filter((read) => /roleActivityCapabilities|socialGraph/.test(read.path || ""))).toEqual([]);
  });
});

describe("functions/index.js 正式匯出", () => {
  const { exports: fns, harness } = loadFunctionsIndex();
  const call = (caller) => fns.listUserDirectory({ auth: { uid: caller, token: {} }, data: {} });

  test("依呼叫者層級的開關回傳範圍", async () => {
    harness.current = createFakeFirestore(baseSeed());
    const a = await call(A);
    expect(a.scope).toBe("connections");
    expect(ids(a)).toEqual(sorted(F1, F2));
    expect(ids(await call(B))).toEqual([F3]);

    const admin = await call(C);
    expect(admin.scope).toBe("all");
    expect(ids(admin)).toEqual(everyone);

    harness.current.put("roleActivityCapabilities/user", { capabilities: [], disabledCodes: [] });
    expect(await call(A)).toMatchObject({ scope: "all" });
  });
});

describe("權限清單", () => {
  test.each([
    ["role", MEMBER_SEARCH_CODE],
    ["user", USER_MEMBER_SEARCH_CODE],
  ])("%s 範圍的碼與後端常數一致", (scope, code) => {
    expect(catalog.codes.find((item) => item.code === code)).toMatchObject({
      scope, name: "搜尋所有會員", category: "member", status: "live", risk: null, grantable: false,
      storage: "disabledCodes", entry: null, alwaysOnFor: [], checkedIn: ["frontend", "functions"],
    });
  });
});
