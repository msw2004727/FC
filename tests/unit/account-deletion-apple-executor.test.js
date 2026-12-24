"use strict";

/**
 * Apple 會員的刪除：真的刪除執行器＋組裝好的步驟與收尾（§3.2245）。資料庫、登入服務、Apple 是假的；
 * 金鑰與權杖當場產生。一輪＝呼叫一次執行器（正式環境是排程 15 分鐘一次）。
 */

const crypto = require("crypto");
const { createFakeFirestore, FieldValue, FieldPath } = require("./account-deletion-fake-db");
const {
  createAccountDeletionPhaseHandlers,
  createAccountDeletionCompletionFinalizer,
} = require("../../functions/account-deletion-wiring");
const { EXEC_OUTCOMES, createAccountDeletionExecutor } = require("../../functions/account-deletion-execute");
const { cpRemovalJobId } = require("../../functions/account-deletion-cleanup");
const { RECEIPTS_COLLECTION } = require("../../functions/account-deletion-finalize-handlers");
const { encryptRefreshToken } = require("../../functions/apple-refresh-token-crypto");
const {
  SIGNIN_SECRET, response, makeKeyring, makeRemote,
} = require("./app-login-test-helpers");

const NOW = Date.UTC(2026, 11, 24, 6, 0, 0);
const Timestamp = { fromMillis: (ms) => ({ __ts: ms }), now: () => ({ __ts: NOW }) };
const UID = "U0123456789abcdef0123456789abcdef";
const OTHER = `U${"cd".repeat(16)}`;
const CASE_ID = "DR-1224-ABCD";
const STATS = [`userAttendanceStats/${UID}`, `userAttendanceStatsQueue/${UID}`];

function setup({ apple = true, signinKey = SIGNIN_SECRET } = {}) {
  const keyring = makeKeyring();
  const identityDocId = crypto.randomBytes(32).toString("hex");
  const otherDocId = crypto.randomBytes(32).toString("hex");
  const refreshToken = `refresh-${crypto.randomBytes(24).toString("hex")}`;
  const seed = {
    [`accountDeletionRequests/${UID}`]: {
      state: "executing", requestedAt: NOW - 1000, summaryHash: "a".repeat(64), summaryIssuedAt: NOW - 900,
      executionStartedAt: NOW - 800, manualFrom: null, withdrawnBy: null, completedAt: null,
      caseId: CASE_ID, execCursor: "step3_ready", step3AuthCheckedAt: NOW - 700, seed: "s".repeat(64),
    },
    "accountDeletionConfig/runtime": { completionLineNoticeEnabled: true },
    [`cpRemovalJobs/${cpRemovalJobId(UID)}`]: {
      status: "done", kind: "admin", reasonCode: "account_deleted", requestedAt: { toMillis: () => NOW - 700 },
    },
    [`users/${UID}`]: { uid: UID, displayName: "本人" },
    [STATS[0]]: { total: 3 },
    [STATS[1]]: { hold: true },
    [`appleIdentities/${otherDocId}`]: { uid: OTHER },
    [`authSources/${OTHER}`]: { provider: "apple" },
  };
  if (apple) {
    seed[`appleIdentities/${identityDocId}`] = {
      uid: UID, kind: "primary", state: "active",
      ...encryptRefreshToken({ refreshToken, identityDocId, keyring, randomBytes: crypto.randomBytes }),
    };
    seed[`authSources/${UID}`] = { provider: "apple" };
  }
  const db = createFakeFirestore(seed);

  let alive = true;
  const authAdmin = {
    exists: () => alive,
    async getUser(uid) {
      if (!alive) throw Object.assign(new Error("no user"), { code: "auth/user-not-found" });
      return { uid, disabled: true, customClaims: null };
    },
    async deleteUser() { alive = false; },
  };

  const remote = makeRemote();
  const statsAtRevoke = [];
  let revokeReply = () => response(200, "");
  remote.revoke = (params) => {
    statsAtRevoke.push(STATS.every((path) => path in db.dump()));
    return revokeReply(params);
  };
  const secretReads = [];
  const logs = [];
  const logger = {};
  for (const level of ["info", "warn", "error"]) logger[level] = (...args) => logs.push([level, ...args]);
  const pushes = [];

  const deps = {
    db, FieldValue, FieldPath, Timestamp, now: () => NOW, logger,
    getFirestore: () => db,
    getStorage: () => ({ bucket: () => ({ getFiles: async () => [[]], file: () => ({ delete: async () => {} }) }) }),
    authAdmin,
    cancelRegistrationsForEvent: async () => ({ cancelledCount: 0 }),
    writeAudit: async () => {},
    formatTime: (ms) => `T:${ms}`,
    projectId: "demo-apple",
    getSigninKey: () => { secretReads.push("signin"); return signinKey; },
    getKeyring: () => { secretReads.push("keyring"); return keyring; },
    fetchImpl: remote.fetchImpl,
  };
  const execute = createAccountDeletionExecutor({
    db, authAdmin, FieldValue, logger, now: () => NOW,
    phaseHandlers: createAccountDeletionPhaseHandlers(deps),
    completionFinalizer: createAccountDeletionCompletionFinalizer({
      db, FieldValue, Timestamp, now: () => NOW, logger, getFirestore: () => db,
      getMessagingApi: () => ({ MessagingApiClient: class { async pushMessage(body) { pushes.push(body); } } }),
      getChannelAccessToken: () => "token",
    }),
  });
  const ref = db.collection("accountDeletionRequests").doc(UID);

  // 跑到完成為止；每一輪記下撤銷次數、統計是否還在、登入帳號是否還在。
  async function runAll() {
    const rounds = [];
    for (let i = 0; i < 60; i += 1) {
      const before = remote.count("revoke");
      const outcome = await execute(ref);
      expect(outcome).not.toBe(EXEC_OUTCOMES.FAILED);
      rounds.push({
        outcome,
        revokes: remote.count("revoke") - before,
        stats: STATS.every((path) => path in db.dump()),
        account: authAdmin.exists(),
        location: db.dump()[`accountDeletionRequests/${UID}`]?.execLocation,
      });
      if (outcome === EXEC_OUTCOMES.COMPLETED) return rounds;
    }
    throw new Error("did not complete");
  }

  return {
    db, remote, secretReads, logs, pushes, statsAtRevoke, identityDocId, otherDocId, refreshToken, runAll,
    revokeWith: (reply) => { revokeReply = reply; },
  };
}

function expectCompleted(h) {
  const dump = h.db.dump();
  const receipt = dump[`${RECEIPTS_COLLECTION}/${CASE_ID}`];
  expect(receipt).toBeDefined();
  expect(Object.entries(dump).filter(([key, value]) => key.includes(UID) || JSON.stringify(value).includes(UID)))
    .toEqual([]);
  expect(dump[`appleIdentities/${h.identityDocId}`]).toBeUndefined();
  expect(dump[`appleIdentities/${h.otherDocId}`]).toEqual({ uid: OTHER });
  expect(dump[`authSources/${OTHER}`]).toEqual({ provider: "apple" });
  const output = JSON.stringify(h.logs);
  for (const secret of [UID, h.refreshToken, h.identityDocId]) expect(output).not.toContain(secret);
  return receipt;
}

test("撤銷成功：撤銷一次、同一輪清統計刪帳號完成，不發 LINE", async () => {
  const h = setup();
  const rounds = await h.runAll();
  expect(h.remote.count("revoke")).toBe(1);
  expect(h.remote.calls.find((call) => call.kind === "revoke").params.token).toBe(h.refreshToken);
  expect(h.statsAtRevoke).toEqual([true]);
  expect(rounds.at(-1)).toMatchObject({ stats: false, account: false });
  expect(expectCompleted(h).lineNoticeDelivered).toBe(false);
  expect(h.pushes).toEqual([]);
});

test.each([
  ["錯誤回應", () => response(400, { error: "invalid_client" })],
  ["5xx", () => response(503, "")],
  ["斷線", () => { throw new Error("down"); }],
])("撤銷一直失敗（%s）：一輪一次，第 1～4 次統計與帳號都在，第 5 次之後才清並完成", async (_, reply) => {
  const h = setup();
  h.revokeWith(reply);
  const rounds = await h.runAll();
  expect(rounds.map((round) => round.revokes)).toEqual([1, 1, 1, 1, 1]);
  for (const round of rounds.slice(0, 4)) {
    expect(round).toMatchObject({
      outcome: EXEC_OUTCOMES.PHASE_PROGRESS, stats: true, account: true, location: "_auth",
    });
  }
  expect(rounds[4]).toMatchObject({ outcome: EXEC_OUTCOMES.COMPLETED, stats: false, account: false });
  expect(h.statsAtRevoke).toEqual([true, true, true, true, true]);
  expect(h.logs.filter((entry) => JSON.stringify(entry).includes("apple_revoke_failed"))).toHaveLength(1);
  expect(expectCompleted(h).lineNoticeDelivered).toBe(false);
});

test("登入金鑰格式壞掉：算失敗、不連 Apple，第 5 輪仍完成", async () => {
  const h = setup({ signinKey: "broken" });
  const rounds = await h.runAll();
  expect(rounds).toHaveLength(5);
  expect(h.remote.calls).toHaveLength(0);
  expectCompleted(h);
});

test("LINE 會員：不讀密鑰、不連外，一輪完成", async () => {
  const h = setup({ apple: false });
  await h.runAll();
  expect(h.secretReads).toEqual([]);
  expect(h.remote.calls).toHaveLength(0);
  expectCompleted(h);
  expect(h.pushes).toHaveLength(1);
});
