"use strict";

/**
 * 撤銷步驟與收尾要刪的文件。這裡用假接線模擬呼叫端（L3b 才接進刪除流程）：
 * 一輪＝呼叫一次撤銷步驟；done:false 就什麼都不清，done:true 才清統計。
 */

const crypto = require("crypto");
const { encryptRefreshToken } = require("../../functions/apple-refresh-token-crypto");
const {
  MAX_REVOKE_FAILURES, createAppleRevocationStep, readAppleDeletionRefs,
} = require("../../functions/apple-account-deletion");
const {
  NOW, SIGNIN_SECRET, response, makeKeyring, makeRemote, makeLogger, createFakeFirestore,
} = require("./app-login-test-helpers");

const UID = `U${"ab".repeat(16)}`;
const OTHER = `U${"cd".repeat(16)}`;
const CASE_ID = "DR-1224-ABCD";
const STATS = `userAttendanceStats/${UID}`;
const docId = () => crypto.randomBytes(32).toString("hex");

function setup({ identities = 1, seed = {}, signinKey, keyringFail = false } = {}) {
  const keyring = makeKeyring();
  const tokens = [];
  const ids = [];
  const all = { [STATS]: { total: 1 }, ...seed };
  for (let i = 0; i < identities; i += 1) {
    const id = docId();
    const token = `refresh-${crypto.randomBytes(12).toString("hex")}`;
    ids.push(id);
    tokens.push(token);
    all[`appleIdentities/${id}`] = {
      uid: UID, kind: "primary", state: "active",
      ...encryptRefreshToken({ refreshToken: token, identityDocId: id, keyring, randomBytes: crypto.randomBytes }),
    };
  }
  const fake = createFakeFirestore(all);
  const remote = makeRemote();
  const logger = makeLogger();
  const secretReads = { signin: 0, keyring: 0 };
  const step = createAppleRevocationStep({
    db: fake.db,
    getSigninKey: () => { secretReads.signin += 1; return signinKey ? signinKey() : SIGNIN_SECRET; },
    getKeyring: () => {
      secretReads.keyring += 1;
      if (keyringFail) throw new Error("secret unavailable");
      return keyring;
    },
    fetchImpl: remote.fetchImpl,
    logger,
    now: () => NOW,
  });
  const run = () => step({ uid: UID, caseId: CASE_ID });
  // 假接線：撤銷在清統計之前。
  const authRound = async () => {
    const result = await run();
    if (result.done) await fake.db.collection("userAttendanceStats").doc(UID).delete();
    return result;
  };
  const failures = () => ids.map(id => fake.get(`appleIdentities/${id}`)?.revokeFailures);
  return { fake, remote, logger, keyring, ids, tokens, secretReads, run, authRound, failures };
}

test("上限是 5 次", () => expect(MAX_REVOKE_FAILURES).toBe(5));

test("沒有對照（LINE 會員）：不讀密鑰、不連 Apple、只讀 1 次", async () => {
  const h = setup({ identities: 0 });
  await expect(h.run()).resolves.toEqual({ done: true, reads: 1, writes: 0 });
  expect(h.secretReads).toEqual({ signin: 0, keyring: 0 });
  expect(h.remote.calls).toHaveLength(0);
});

test("撤銷成功：送出解密後的權杖，不寫任何東西", async () => {
  const h = setup();
  await expect(h.run()).resolves.toEqual({ done: true, reads: 1, writes: 0 });
  expect(h.remote.calls.map(call => call.params.token)).toEqual(h.tokens);
  expect(h.fake.state.writes).toHaveLength(0);
});

test.each([
  ["逾時或斷線", () => { throw new Error("down"); }],
  ["錯誤回應", () => response(400, { error: "invalid_client" })],
  ["5xx", () => response(500, "")],
])("一輪只撤銷一次（%s）：第 1～4 次未完成且統計還在，第 5 次續刪後才清", async (_, reply) => {
  const h = setup();
  let statsAtRevoke = null;
  h.remote.revoke = () => { statsAtRevoke = h.fake.has(STATS); return reply(); };
  for (let round = 1; round <= 4; round += 1) {
    await expect(h.authRound()).resolves.toEqual({ done: false, reads: 1, writes: 1 });
    expect(h.remote.count("revoke")).toBe(round);
    expect(h.failures()).toEqual([round]);
    expect(h.fake.has(STATS)).toBe(true);
  }
  await expect(h.authRound()).resolves.toEqual({ done: true, reads: 1, writes: 1 });
  expect(h.remote.count("revoke")).toBe(5);
  expect(h.failures()).toEqual([5]);
  expect(statsAtRevoke).toBe(true);
  expect(h.fake.has(STATS)).toBe(false);
  const failed = h.logger.lines.filter(line => line.text.includes("apple_revoke_failed"));
  expect(failed).toHaveLength(1);
  expect(failed[0].text).toContain(CASE_ID);
});

test("失敗後恢復就完成", async () => {
  const h = setup();
  h.remote.revoke = () => response(500, "");
  await h.run();
  h.remote.revoke = () => response(200, "");
  await expect(h.run()).resolves.toMatchObject({ done: true, writes: 0 });
});

test("兩份對照全部撤銷；一份失敗就未完成", async () => {
  const h = setup({ identities: 2 });
  h.remote.revoke = params => response(params.token === h.tokens[0] ? 200 : 500, "");
  await expect(h.run()).resolves.toEqual({ done: false, reads: 2, writes: 1 });
  expect(h.remote.count("revoke")).toBe(2);
});

test("解不開或沒有權杖：直接略過、不重試", async () => {
  const [empty, broken] = [docId(), docId()];
  const h = setup({
    identities: 0,
    seed: {
      [`appleIdentities/${empty}`]: { uid: UID },
      [`appleIdentities/${broken}`]: { uid: UID, refreshTokenEnc: "g1.a.b.c", keyVersion: 1 },
    },
  });
  await expect(h.run()).resolves.toEqual({ done: true, reads: 2, writes: 0 });
  expect(h.remote.calls).toHaveLength(0);
  expect(h.logger.lines.filter(line => line.text.includes("apple_revoke_skipped"))).toHaveLength(2);
});

test.each([
  ["登入金鑰壞掉", { signinKey: () => "broken" }],
  ["登入金鑰讀不到", { signinKey: () => { throw new Error("x"); } }],
  ["主金鑰讀不到", { keyringFail: true }],
])("%s 算撤銷失敗，不可直接略過", async (_, options) => {
  const h = setup(options);
  await expect(h.run()).resolves.toMatchObject({ done: false, writes: 1 });
  expect(h.failures()).toEqual([1]);
  expect(h.remote.calls).toHaveLength(0);
});

test("查對照或寫失敗次數時資料庫壞了：丟固定代碼", async () => {
  const h = setup();
  h.remote.revoke = () => response(500, "");
  const original = h.fake.db.collection;
  h.fake.db.collection = name => {
    const collection = original(name);
    const where = (...args) => {
      const query = collection.where(...args);
      return {
        get: async () => {
          const result = await query.get();
          return {
            ...result,
            docs: result.docs.map(doc => ({ ...doc, ref: { update: async () => { throw new Error(UID); } } })),
          };
        },
      };
    };
    return { ...collection, where };
  };
  const writeError = await h.run().catch(e => e);
  expect(writeError.code).toBe("apple_revoke_state_failed");
  expect(writeError.message).not.toContain(UID);

  h.fake.db.collection = () => ({ where: () => ({ get: async () => { throw new Error(UID); } }) });
  const readError = await h.run().catch(e => e);
  expect(readError.code).toBe("apple_identity_read_failed");
  expect(readError.message).not.toContain(UID);
});

test("紀錄沒有代號、權杖", async () => {
  const h = setup();
  h.remote.revoke = () => response(500, "");
  for (let i = 0; i < 5; i += 1) await h.run();
  const output = h.logger.lines.map(line => line.text).join("\n");
  expect(output).toContain(CASE_ID);
  for (const secret of [UID, h.tokens[0], h.ids[0]]) expect(output).not.toContain(secret);
});

describe("收尾交易要刪的文件（假接線）", () => {
  const RECEIPT = `accountDeletionReceipts/${CASE_ID}`;
  const REQUEST = `accountDeletionRequests/${UID}`;

  function finalize(h) {
    return h.fake.db.runTransaction(async tx => {
      const request = await tx.get(h.fake.db.collection("accountDeletionRequests").doc(UID));
      const receipt = await tx.get(h.fake.db.collection("accountDeletionReceipts").doc(CASE_ID));
      if (receipt.exists) return "receipt_exists";
      const refs = await readAppleDeletionRefs(tx, { db: h.fake.db, uid: UID, caseId: CASE_ID, logger: h.logger });
      tx.create(h.fake.db.collection("accountDeletionReceipts").doc(CASE_ID), { caseId: CASE_ID });
      tx.delete(request.ref);
      for (const ref of refs) tx.delete(ref);
      return "completed";
    });
  }

  const seed = extra => ({
    [REQUEST]: { state: "executing" },
    [`authSources/${UID}`]: { provider: "apple" },
    [`authSources/${OTHER}`]: { provider: "apple" },
    [`appleIdentities/${"f".repeat(64)}`]: { uid: OTHER },
    ...extra,
  });

  test("兩份對照與來源全刪、記警示；別人的不動", async () => {
    const h = setup({ identities: 2, seed: seed() });
    await expect(finalize(h)).resolves.toBe("completed");
    expect(h.fake.list("appleIdentities")).toEqual(["f".repeat(64)]);
    expect(h.fake.list("authSources")).toEqual([OTHER]);
    expect(h.logger.lines.some(line => line.text.includes("apple_identity_multiple"))).toBe(true);
  });

  test("沒有來源文件也刪得到對照", async () => {
    const h = setup({ seed: { [REQUEST]: { state: "executing" } } });
    await finalize(h);
    expect(h.fake.list("appleIdentities")).toEqual([]);
  });

  test("收據已存在 → 對照不刪", async () => {
    const h = setup({ seed: seed({ [RECEIPT]: { caseId: CASE_ID } }) });
    await expect(finalize(h)).resolves.toBe("receipt_exists");
    expect(h.fake.has(`appleIdentities/${h.ids[0]}`)).toBe(true);
    expect(h.fake.has(`authSources/${UID}`)).toBe(true);
  });

  test("查詢失敗直接往外丟，整筆不寫", async () => {
    const db = { collection: () => ({ where: () => ({}), doc: () => ({}) }) };
    const tx = { get: async () => { throw new Error("query failed"); } };
    await expect(readAppleDeletionRefs(tx, { db, uid: UID, caseId: CASE_ID })).rejects.toThrow("query failed");
  });
});
