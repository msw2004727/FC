"use strict";

const {
  createDeleteLocationHandler,
  canHandleDelete,
  DELETE_ACTIONS,
  W7_6_SCAN_LOCATIONS,
} = require("../../functions/account-deletion-delete-handlers");
const { loadLocationTable } = require("../../functions/account-deletion-locations");
const {
  createFakeFirestore,
  FieldValue,
  FieldPath,
} = require("./account-deletion-fake-db");

const TABLE = loadLocationTable();
const UID = "U_TEST_alice001";
const BOB = "U_TEST_bob00002";
const ALICE2 = "U_TEST_alice0012";
const CAROL = "U_TEST_carol003";

const DEFAULT_LIMITS = { maxReads: 300, maxWrites: 400 };

function getEntry(id) {
  const entry = TABLE.entries.find((item) => item.id === id);
  if (!entry) throw new Error(`missing location entry: ${id}`);
  return entry;
}

function makeHandler(db, nowFn) {
  return createDeleteLocationHandler({
    db,
    FieldValue,
    FieldPath,
    now: nowFn || (() => 1000),
  });
}

function makeCtx(entry, overrides) {
  const options = overrides || {};
  return {
    uid: options.uid !== undefined ? options.uid : UID,
    caseId: "case-test",
    step: "step4",
    locationId: entry.id,
    entry,
    scanCursor: options.scanCursor,
    limits: options.limits || DEFAULT_LIMITS,
    deadlineMs:
      options.deadlineMs !== undefined ? options.deadlineMs : 999999,
  };
}

async function runToDone(handler, ctx, maxRuns) {
  let currentCtx = ctx;
  let result = null;
  let totalWrites = 0;
  const limit = maxRuns || 30;

  for (let i = 0; i < limit; i += 1) {
    result = await handler(currentCtx);
    totalWrites += result.writes;
    if (result.done) {
      return { result, totalWrites, runs: i + 1 };
    }
    currentCtx = {
      ...currentCtx,
      scanCursor: result.scanCursor,
    };
  }

  throw new Error("handler did not finish");
}

test("canHandleDelete：位置表所有刪除類位置與排除項目", () => {
  for (const entry of TABLE.entries) {
    if (entry.db !== "main") continue;
    if (!DELETE_ACTIONS.includes(entry.action)) continue;

    if (W7_6_SCAN_LOCATIONS.includes(entry.id)) {
      expect(canHandleDelete(entry)).toBe(false);
    } else {
      expect(canHandleDelete(entry)).toBe(true);
    }
  }

  for (const id of W7_6_SCAN_LOCATIONS) {
    const entry = getEntry(id);
    expect(canHandleDelete(entry)).toBe(false);
  }

  const removeReference = {
    db: "main",
    action: "remove_reference",
    id: "test.remove-reference",
    query: { kind: "doc" },
  };
  const anonymizeAuthor = {
    db: "main",
    action: "anonymize_author",
    id: "test.anonymize-author",
    query: { kind: "doc" },
  };

  expect(canHandleDelete(removeReference)).toBe(false);
  expect(canHandleDelete(anonymizeAuthor)).toBe(false);

  for (const entry of TABLE.entries) {
    if (
      entry.db === "main" &&
      (entry.action === "remove_reference" ||
        entry.action === "anonymize_author")
    ) {
      expect(canHandleDelete(entry)).toBe(false);
    }
  }
});

test("各 kind 的實際位置案例：doc", async () => {
  const db = createFakeFirestore({
    [`reportThrottle/${UID}`]: { count: 1 },
    [`reportThrottle/${BOB}`]: { count: 2 },
    [`reportThrottle/${ALICE2}`]: { count: 3 },
  });

  const handler = makeHandler(db);
  const { result } = await runToDone(
    handler,
    makeCtx(getEntry("main.report-throttle"))
  );

  expect(result.done).toBe(true);
  const dump = db.dump();
  expect(dump[`reportThrottle/${UID}`]).toBeUndefined();
  expect(dump[`reportThrottle/${BOB}`]).toBeDefined();
  expect(dump[`reportThrottle/${ALICE2}`]).toBeDefined();
});

test("iOS App 同意紀錄：只刪本人那份，執行後文件不存在", async () => {
  const db = createFakeFirestore({
    [`iosAppConsents/${UID}`]: { schema: 1 },
    [`iosAppConsents/${BOB}`]: { schema: 1 },
  });

  const handler = makeHandler(db);
  const { result } = await runToDone(
    handler,
    makeCtx(getEntry("main.ios-app-consents"))
  );

  expect(result.done).toBe(true);
  const dump = db.dump();
  expect(dump[`iosAppConsents/${UID}`]).toBeUndefined();
  expect(dump[`iosAppConsents/${BOB}`]).toBeDefined();
});

test("各 kind 的實際位置案例：collection", async () => {
  const db = createFakeFirestore({
    [`users/${UID}/inbox/a1`]: { text: "a1" },
    [`users/${UID}/inbox/a2`]: { text: "a2" },
    [`users/${BOB}/inbox/b1`]: { text: "b1" },
    [`users/${ALICE2}/inbox/c1`]: { text: "c1" },
  });

  const handler = makeHandler(db);
  const { result } = await runToDone(
    handler,
    makeCtx(getEntry("main.users.inbox"))
  );

  expect(result.done).toBe(true);
  const dump = db.dump();
  expect(dump[`users/${UID}/inbox/a1`]).toBeUndefined();
  expect(dump[`users/${UID}/inbox/a2`]).toBeUndefined();
  expect(dump[`users/${BOB}/inbox/b1`]).toBeDefined();
  expect(dump[`users/${ALICE2}/inbox/c1`]).toBeDefined();
});

test("各 kind 的實際位置案例：query", async () => {
  const db = createFakeFirestore({
    "expLogs/e1": { uid: UID, amount: 1 },
    "expLogs/e2": { uid: UID, amount: 2 },
    "expLogs/e3": { uid: BOB, amount: 3 },
    [`expLogs/e4`]: { uid: ALICE2, amount: 4 },
  });

  const handler = makeHandler(db);
  const { result } = await runToDone(
    handler,
    makeCtx(getEntry("main.exp-logs"))
  );

  expect(result.done).toBe(true);
  const dump = db.dump();
  expect(dump["expLogs/e1"]).toBeUndefined();
  expect(dump["expLogs/e2"]).toBeUndefined();
  expect(dump["expLogs/e3"]).toBeDefined();
  expect(dump["expLogs/e4"]).toBeDefined();
});

test("各 kind 的實際位置案例：query_sum users legacy 去重", async () => {
  const db = createFakeFirestore({
    "users/legacy1": { uid: UID, lineUserId: UID },
    "users/legacy2": { uid: UID },
    "users/legacy3": { lineUserId: UID },
    [`users/${BOB}`]: { uid: BOB, lineUserId: BOB },
    [`users/${ALICE2}`]: { uid: ALICE2, lineUserId: ALICE2 },
  });

  const handler = makeHandler(db);
  const { result, totalWrites } = await runToDone(
    handler,
    makeCtx(getEntry("main.users.legacy"))
  );

  expect(result.done).toBe(true);
  expect(totalWrites).toBe(3);
  const dump = db.dump();
  expect(dump["users/legacy1"]).toBeUndefined();
  expect(dump["users/legacy2"]).toBeUndefined();
  expect(dump["users/legacy3"]).toBeUndefined();
  expect(dump[`users/${BOB}`]).toBeDefined();
  expect(dump[`users/${ALICE2}`]).toBeDefined();
});

test("各 kind 的實際位置案例：query_sum shopItems 去重", async () => {
  const db = createFakeFirestore({
    "shopItems/item1": { sellerUid: UID, ownerUid: UID },
    "shopItems/item2": { creatorUid: UID },
    "shopItems/item3": { uid: BOB },
  });

  const handler = makeHandler(db);
  const { result, totalWrites } = await runToDone(
    handler,
    makeCtx(getEntry("main.shop-items"))
  );

  expect(result.done).toBe(true);
  expect(totalWrites).toBe(2);
  const dump = db.dump();
  expect(dump["shopItems/item1"]).toBeUndefined();
  expect(dump["shopItems/item2"]).toBeUndefined();
  expect(dump["shopItems/item3"]).toBeDefined();
});

test("各 kind 的實際位置案例：doc_id_prefix", async () => {
  const db = createFakeFirestore({
    [`friendRequests/${UID}__${BOB}`]: { from: UID, to: BOB },
    [`friendRequests/${BOB}__${UID}`]: { from: BOB, to: UID },
    [`friendRequests/${ALICE2}__${BOB}`]: { from: ALICE2, to: BOB },
  });

  const handler = makeHandler(db);
  const { result } = await runToDone(
    handler,
    makeCtx(getEntry("main.friend-requests.outgoing"))
  );

  expect(result.done).toBe(true);
  const dump = db.dump();
  expect(dump[`friendRequests/${UID}__${BOB}`]).toBeUndefined();
  expect(dump[`friendRequests/${BOB}__${UID}`]).toBeDefined();
  expect(dump[`friendRequests/${ALICE2}__${BOB}`]).toBeDefined();
});

test("各 kind 的實際位置案例：collection 加父文件檢查", async () => {
  const db = createFakeFirestore({
    [`shotGameScores/${UID}`]: { score: 1 },
    [`shotGameScores/${UID}/attempts/a1`]: { value: 1 },
    [`shotGameScores/${UID}/attempts/a2`]: { value: 2 },
    [`shotGameScores/${BOB}`]: { score: 2 },
    [`shotGameScores/${BOB}/attempts/b1`]: { value: 1 },
    [`shotGameScores/${ALICE2}`]: { score: 3 },
    [`shotGameScores/${ALICE2}/attempts/c1`]: { value: 1 },
  });

  const handler = makeHandler(db);
  const { result } = await runToDone(
    handler,
    makeCtx(getEntry("main.shot-game-scores"))
  );

  expect(result.done).toBe(true);
  const dump = db.dump();
  expect(dump[`shotGameScores/${UID}`]).toBeUndefined();
  expect(dump[`shotGameScores/${UID}/attempts/a1`]).toBeUndefined();
  expect(dump[`shotGameScores/${UID}/attempts/a2`]).toBeUndefined();
  expect(dump[`shotGameScores/${BOB}`]).toBeDefined();
  expect(dump[`shotGameScores/${BOB}/attempts/b1`]).toBeDefined();
  expect(dump[`shotGameScores/${ALICE2}`]).toBeDefined();
  expect(dump[`shotGameScores/${ALICE2}/attempts/c1`]).toBeDefined();
});

test("分批：7 筆、limits 3/3，每次 writes 不超過 3", async () => {
  const initial = {};
  for (let i = 1; i <= 7; i += 1) {
    initial[`users/${UID}/inbox/m${i}`] = { index: i };
  }

  const db = createFakeFirestore(initial);
  const handler = makeHandler(db);
  const ctx = makeCtx(getEntry("main.users.inbox"), {
    limits: { maxReads: 3, maxWrites: 3 },
  });

  let totalWrites = 0;
  let result = null;
  let first = true;

  for (let i = 0; i < 10; i += 1) {
    result = await handler(ctx);
    expect(result.writes).toBeLessThanOrEqual(3);
    if (first) {
      expect(result.done).toBe(false);
      first = false;
    }
    totalWrites += result.writes;
    if (result.done) break;
  }

  expect(result.done).toBe(true);
  expect(totalWrites).toBe(7);

  const dump = db.dump();
  for (let i = 1; i <= 7; i += 1) {
    expect(dump[`users/${UID}/inbox/m${i}`]).toBeUndefined();
  }
});

test("冪等：done 之後再跑一次，writes 0、資料不變", async () => {
  const db = createFakeFirestore({
    [`users/${UID}/inbox/a1`]: { text: "a1" },
  });

  const handler = makeHandler(db);
  const ctx = makeCtx(getEntry("main.users.inbox"));

  const first = await handler(ctx);
  expect(first.done).toBe(true);
  expect(first.writes).toBe(1);

  const before = db.dump();
  const second = await handler(ctx);
  const after = db.dump();

  expect(second.done).toBe(true);
  expect(second.writes).toBe(0);
  expect(after).toEqual(before);
});

test("按讚：扣回 likeCount（不為負、冪等）、同交易移除 recentLikers 本人元素（W7-5 Q4）與交易失敗", async () => {
  const c1 = "posts/p1/comments/c1";
  const r1 = "posts/p1/comments/c1/replies/r1";
  const c2 = "posts/p1/comments/c2";
  const c3 = "posts/p1/comments/c3";
  const missingParent = "posts/p1/comments/missing";

  const db = createFakeFirestore({
    [c1]: {
      likeCount: 3,
      recentLikers: [{ uid: UID }, { uid: BOB }],
    },
    [`${c1}/likes/${UID}`]: { uid: UID },
    [`${c1}/likes/${BOB}`]: { uid: BOB },
    [r1]: {
      likeCount: 1,
      recentLikers: [{ uid: UID }],
    },
    [`${r1}/likes/${UID}`]: { uid: UID },
    [c2]: {
      likeCount: 0,
      recentLikers: [{ uid: UID }],
    },
    [`${c2}/likes/${UID}`]: { uid: UID },
    [c3]: {
      likeCount: "not-a-number",
      recentLikers: "not-an-array",
    },
    [`${c3}/likes/${UID}`]: { uid: UID },
    [`${missingParent}/likes/${UID}`]: { uid: UID },
  });

  const handler = makeHandler(db);
  const ctx = makeCtx(getEntry("main.likes"));

  const first = await handler(ctx);
  expect(first.done).toBe(true);

  let dump = db.dump();
  expect(dump[c1].likeCount).toBe(2);
  expect(dump[c1].recentLikers).toEqual([{ uid: BOB }]);
  expect(dump[`${c1}/likes/${UID}`]).toBeUndefined();
  expect(dump[`${c1}/likes/${BOB}`]).toBeDefined();

  expect(dump[r1].likeCount).toBe(0);
  expect(dump[r1].recentLikers).toEqual([]);
  expect(dump[`${r1}/likes/${UID}`]).toBeUndefined();

  expect(dump[c2].likeCount).toBe(0);
  expect(dump[c2].recentLikers).toEqual([]);
  expect(dump[`${c2}/likes/${UID}`]).toBeUndefined();

  expect(dump[c3].likeCount).toBe(0);
  expect(dump[c3].recentLikers).toBe("not-an-array");
  expect(dump[`${c3}/likes/${UID}`]).toBeUndefined();

  expect(dump[`${missingParent}/likes/${UID}`]).toBeUndefined();

  const second = await handler(ctx);
  expect(second.done).toBe(true);
  expect(second.writes).toBe(0);
  dump = db.dump();
  expect(dump[c1].likeCount).toBe(2);
  expect(dump[r1].likeCount).toBe(0);

  const cTx = "posts/p2/comments/ctx1";
  const txDb = createFakeFirestore({
    [cTx]: {
      likeCount: 3,
      recentLikers: [{ uid: UID }, { uid: BOB }],
    },
    [`${cTx}/likes/${UID}`]: { uid: UID },
  });
  const txHandler = makeHandler(txDb);
  txDb.failNext("runTransaction", "E_TX");

  let txError = null;
  try {
    await txHandler(makeCtx(getEntry("main.likes")));
  } catch (error) {
    txError = error;
  }

  expect(txError).toBeTruthy();
  expect(txError.code).toBe("E_TX");
  expect(JSON.stringify(txError)).not.toContain(UID);
  expect(String(txError.message)).not.toContain(UID);

  const txDump = txDb.dump();
  expect(txDump[`${cTx}/likes/${UID}`]).toBeDefined();
  expect(txDump[cTx].likeCount).toBe(3);
  expect(txDump[cTx].recentLikers).toEqual([{ uid: UID }, { uid: BOB }]);
});

test("pm-thread-messages：游標續跑與別人的資料不動", async () => {
  const db = createFakeFirestore({
    [`users/${UID}/pmThreads/t1`]: { title: "t1" },
    [`users/${UID}/pmThreads/t1/messages/m1`]: { text: "1" },
    [`users/${UID}/pmThreads/t2`]: { title: "t2" },
    [`users/${UID}/pmThreads/t2/messages/m1`]: { text: "2" },
    [`users/${UID}/pmThreads/t3`]: { title: "t3" },
    [`users/${UID}/pmThreads/t3/messages/m1`]: { text: "3" },
    [`users/${BOB}/pmThreads/x`]: { title: "x" },
    [`users/${BOB}/pmThreads/x/messages/y`]: { text: "bob" },
  });

  const handler = makeHandler(db);
  const limits = { maxReads: 4, maxWrites: 2 };
  let ctx = makeCtx(getEntry("main.users.pm-thread-messages"), {
    limits,
  });

  const first = await handler(ctx);
  expect(first.done).toBe(false);
  expect(first.scanCursor).toEqual({ after: "t1" });

  let result = first;
  for (let i = 0; i < 10 && !result.done; i += 1) {
    ctx = { ...ctx, scanCursor: result.scanCursor };
    result = await handler(ctx);
  }

  expect(result.done).toBe(true);

  const dump = db.dump();
  expect(dump[`users/${UID}/pmThreads/t1/messages/m1`]).toBeUndefined();
  expect(dump[`users/${UID}/pmThreads/t2/messages/m1`]).toBeUndefined();
  expect(dump[`users/${UID}/pmThreads/t3/messages/m1`]).toBeUndefined();
  expect(dump[`users/${UID}/pmThreads/t1`]).toBeDefined();
  expect(dump[`users/${UID}/pmThreads/t2`]).toBeDefined();
  expect(dump[`users/${UID}/pmThreads/t3`]).toBeDefined();

  expect(dump[`users/${BOB}/pmThreads/x`]).toBeDefined();
  expect(dump[`users/${BOB}/pmThreads/x/messages/y`]).toBeDefined();
});

test("pm-groups.member-docs：兩個來源聯集刪除 members/{uid}", async () => {
  const db = createFakeFirestore({
    "pmGroups/g1": { memberUids: [UID, BOB] },
    [`pmGroups/g1/members/${UID}`]: { role: "member" },
    [`pmGroups/g1/members/${BOB}`]: { role: "member" },
    "pmGroups/g2": { memberUids: [BOB] },
    [`users/${UID}/pmGroupThreads/g2`]: { lastRead: 1 },
    [`pmGroups/g2/members/${UID}`]: { role: "member" },
    [`pmGroups/g2/members/${BOB}`]: { role: "member" },
  });

  const handler = makeHandler(db);
  const { result } = await runToDone(
    handler,
    makeCtx(getEntry("main.pm-groups.member-docs"))
  );

  expect(result.done).toBe(true);
  const dump = db.dump();
  expect(dump[`pmGroups/g1/members/${UID}`]).toBeUndefined();
  expect(dump[`pmGroups/g2/members/${UID}`]).toBeUndefined();
  expect(dump[`pmGroups/g1/members/${BOB}`]).toBeDefined();
  expect(dump[`pmGroups/g2/members/${BOB}`]).toBeDefined();
});

test("friend-requests.incoming：依 socialGraph 名單刪除，不動 outgoing", async () => {
  const db = createFakeFirestore({
    [`socialGraph/${UID}`]: {
      entries: { [BOB]: true },
      pendingIn: { [CAROL]: true },
      pendingOut: {},
    },
    [`friendRequests/${BOB}__${UID}`]: { from: BOB, to: UID },
    [`friendRequests/${CAROL}__${UID}`]: { from: CAROL, to: UID },
    [`friendRequests/${UID}__${BOB}`]: { from: UID, to: BOB },
  });

  const handler = makeHandler(db);
  const { result } = await runToDone(
    handler,
    makeCtx(getEntry("main.friend-requests.incoming"))
  );

  expect(result.done).toBe(true);
  const dump = db.dump();
  expect(dump[`friendRequests/${BOB}__${UID}`]).toBeUndefined();
  expect(dump[`friendRequests/${CAROL}__${UID}`]).toBeUndefined();
  expect(dump[`friendRequests/${UID}__${BOB}`]).toBeDefined();

  const emptyDb = createFakeFirestore({
    [`friendRequests/${BOB}__${UID}`]: { from: BOB, to: UID },
  });
  const emptyHandler = makeHandler(emptyDb);
  const emptyResult = await emptyHandler(
    makeCtx(getEntry("main.friend-requests.incoming"))
  );
  expect(emptyResult.done).toBe(true);
  expect(emptyDb.dump()[`friendRequests/${BOB}__${UID}`]).toBeDefined();
});

test("預算：now 已達 deadlineMs 時不查詢、回 done false、reads 0", async () => {
  const db = createFakeFirestore({
    "expLogs/e1": { uid: UID },
  });

  const handler = makeHandler(db, () => 5000);
  const result = await handler(
    makeCtx(getEntry("main.exp-logs"), {
      deadlineMs: 5000,
    })
  );

  expect(result.done).toBe(false);
  expect(result.reads).toBe(0);
  expect(result.writes).toBe(0);
  expect(db.stats.reads).toBe(0);
});

test("錯誤：not_implemented、invalid_uid、batch commit 失敗且不洩漏 uid", async () => {
  const db = createFakeFirestore({});
  const handler = makeHandler(db);

  const removeReference = {
    db: "main",
    action: "remove_reference",
    id: "test.remove-reference",
    query: { kind: "doc" },
  };

  await expect(
    handler(makeCtx(removeReference))
  ).rejects.toMatchObject({ code: "not_implemented" });

  await expect(
    handler(
      makeCtx(getEntry("main.report-throttle"), {
        uid: "bad/uid",
      })
    )
  ).rejects.toMatchObject({ code: "invalid_uid" });

  const commitDb = createFakeFirestore({
    [`users/${UID}/inbox/a1`]: { text: "a1" },
  });
  const commitHandler = makeHandler(commitDb);
  commitDb.failNext("commit", "E_COMMIT");

  let commitError = null;
  try {
    await commitHandler(makeCtx(getEntry("main.users.inbox")));
  } catch (error) {
    commitError = error;
  }

  expect(commitError).toBeTruthy();
  expect(commitError.code).toBe("E_COMMIT");
  expect(JSON.stringify(commitError)).not.toContain(UID);
  expect(String(commitError.message)).not.toContain(UID);
  expect(commitDb.dump()[`users/${UID}/inbox/a1`]).toBeDefined();
});
