"use strict";

const crypto = require("crypto");
const {
  createFakeFirestore,
  FieldValue,
  FieldPath,
} = require("./account-deletion-fake-db");
const {
  LIKE_READS_PER_DOC,
  createDeleteLocationHandler,
} = require("../../functions/account-deletion-delete-handlers");
const {
  REF_LOCATIONS,
  refReadsPerDoc,
  createRefLocationHandler,
} = require("../../functions/account-deletion-ref-handlers");
const {
  loadLocationTable,
} = require("../../functions/account-deletion-locations");
const {
  createDutyHandler,
} = require("../../functions/account-deletion-duty-handlers");

const UID = "U_TEST_alice001";
const BOB = "U_TEST_bob00002";
const SEED = "a".repeat(64);
const LIMITS = { maxReads: 300, maxWrites: 400 };

function hashFn(text) {
  return crypto
    .createHash("sha256")
    .update(String(text), "utf8")
    .digest("hex");
}

function docRef(db, path) {
  const segments = path.split("/");
  let ref = db.collection(segments[0]).doc(segments[1]);
  for (let i = 2; i < segments.length; i += 2) {
    ref = ref.collection(segments[i]).doc(segments[i + 1]);
  }
  return ref;
}

async function seed(db, path, data) {
  const ref = docRef(db, path);
  await ref.set(data);
  return ref;
}

async function readDoc(db, path) {
  const snap = await docRef(db, path).get();
  return snap && snap.exists === true ? snap.data() : null;
}

async function runToDone(call, firstCursor = null) {
  const results = [];
  let cursor = firstCursor;

  for (let i = 0; i < 60; i += 1) {
    const result = await call(cursor);
    results.push(result);
    if (result && result.done === true) {
      return results;
    }
    cursor =
      result && result.scanCursor !== undefined
        ? result.scanCursor
        : null;
  }

  throw new Error("handler did not finish within 60 calls");
}

function makeDeleteCtx(entry, overrides = {}) {
  return {
    uid: overrides.uid !== undefined ? overrides.uid : UID,
    caseId: "case-test",
    step: "step4",
    locationId: entry.id,
    entry,
    scanCursor:
      overrides.scanCursor !== undefined ? overrides.scanCursor : null,
    limits: overrides.limits || LIMITS,
    deadlineMs:
      overrides.deadlineMs !== undefined ? overrides.deadlineMs : Infinity,
  };
}

function setupRefHandler(db, table, nowVal) {
  const handler = createRefLocationHandler({
    db,
    FieldValue,
    FieldPath,
    now: () => nowVal,
    hashFn,
    table,
  });

  return {
    call(id, opts = {}) {
      const entry =
        opts.entry !== undefined
          ? opts.entry
          : table.entries.find((item) => item.id === id) || null;

      return handler({
        uid: opts.uid !== undefined ? opts.uid : UID,
        seed: opts.seed !== undefined ? opts.seed : SEED,
        locationId: id,
        entry,
        commentMode: "keep",
        scanCursor:
          opts.scanCursor !== undefined ? opts.scanCursor : null,
        limits: opts.limits || LIMITS,
        deadlineMs:
          opts.deadlineMs !== undefined
            ? opts.deadlineMs
            : Infinity,
      });
    },
  };
}

function withRetry(db) {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "runTransaction") {
        return async function runTransactionWithRetry(fn) {
          const fakeTx = {
            get: (refOrQuery) => refOrQuery.get(),
            set: () => {},
            update: () => {},
            delete: () => {},
          };
          await fn(fakeTx);
          return target.runTransaction(fn);
        };
      }

      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

test("按讚 200 筆：依 LIKE_READS_PER_DOC 分頁且每呼叫做完", async () => {
  expect(LIKE_READS_PER_DOC).toBe(3);

  const db = createFakeFirestore();
  for (let i = 0; i < 200; i += 1) {
    const commentPath = `events/e${i}/comments/c${i}`;
    await seed(db, commentPath, {
      likeCount: 1,
      recentLikers: [{ uid: UID }],
    });
    await seed(db, `${commentPath}/likes/${UID}`, { uid: UID });
  }

  const table = loadLocationTable();
  const entry = table.entries.find((item) => item.id === "main.likes");
  expect(entry).toBeTruthy();

  const handler = createDeleteLocationHandler({
    db,
    FieldValue,
    FieldPath,
    now: () => 0,
  });

  const results = await runToDone(
    (cursor) => handler(makeDeleteCtx(entry, { scanCursor: cursor })),
    null
  );

  for (const result of results) {
    expect(result.reads).toBeLessThanOrEqual(300);
  }
  expect(results[results.length - 1].done).toBe(true);

  const dump = db.dump();
  for (let i = 0; i < 200; i += 1) {
    const commentPath = `events/e${i}/comments/c${i}`;
    expect(dump[commentPath].likeCount).toBe(0);
    expect(dump[commentPath].recentLikers).toEqual([]);
    expect(dump[`${commentPath}/likes/${UID}`]).toBeUndefined();
  }
});

test("refReadsPerDoc：依 target、pair、contextRef 計算交易內讀數", () => {
  expect(
    refReadsPerDoc(REF_LOCATIONS["main.block-edges.blocked"])
  ).toBe(3);
  expect(
    refReadsPerDoc(REF_LOCATIONS["main.tournaments.matches"])
  ).toBe(3);
  expect(
    refReadsPerDoc(REF_LOCATIONS["main.comments.author"])
  ).toBe(2);
  expect(
    refReadsPerDoc(REF_LOCATIONS["main.messages.to-peer"])
  ).toBe(2);
});

test("ref self＋pair：封鎖邊 150 筆分頁刪除且不超讀", async () => {
  const db = createFakeFirestore();
  const table = loadLocationTable();
  const blockers = [];

  for (let i = 0; i < 150; i += 1) {
    const blocker = `U_TEST_blk${String(i).padStart(4, "0")}`;
    blockers.push(blocker);

    await seed(db, `blockEdges/${blocker}__${UID}`, {
      blockerUid: blocker,
      blockedUid: UID,
      createdAt: i,
    });
    await seed(db, `users/${blocker}/pmMeta/blocks`, {
      list: {
        [UID]: { n: "A", p: "x", at: i },
      },
      count: 1,
    });
  }

  const { call } = setupRefHandler(db, table, 0);
  const results = await runToDone(
    (cursor) =>
      call("main.block-edges.blocked", {
        scanCursor: cursor,
        limits: LIMITS,
        deadlineMs: Infinity,
      }),
    null
  );

  for (const result of results) {
    expect(result.reads).toBeLessThanOrEqual(300);
  }
  expect(results[results.length - 1].done).toBe(true);

  for (const blocker of blockers) {
    expect(await readDoc(db, `blockEdges/${blocker}__${UID}`)).toBeNull();
  }
});

test("ref 留言作者：250 筆分頁匿名化且不超讀", async () => {
  const db = createFakeFirestore();
  const table = loadLocationTable();

  for (let i = 0; i < 250; i += 1) {
    await seed(db, `events/e1/comments/c${i}`, {
      authorUid: UID,
      authorName: "A",
    });
  }

  const { call } = setupRefHandler(db, table, 0);
  const results = await runToDone(
    (cursor) =>
      call("main.comments.author", {
        scanCursor: cursor,
        limits: LIMITS,
        deadlineMs: Infinity,
      }),
    null
  );

  for (const result of results) {
    expect(result.reads).toBeLessThanOrEqual(300);
  }
  expect(results[results.length - 1].done).toBe(true);

  const dump = db.dump();
  for (const path of Object.keys(dump)) {
    if (/^events\/e1\/comments\/c\d+$/.test(path)) {
      expect(dump[path].authorUid).not.toBe(UID);
    }
  }
});

test("交易重試不重複累加讀數：原 db 與 withRetry 結果一致", async () => {
  function seedComments(db) {
    const initial = {};
    for (let i = 0; i < 3; i += 1) {
      initial[`events/e1/comments/c${i}`] = {
        authorUid: UID,
        authorName: "A",
      };
    }
    return Promise.all(
      Object.keys(initial).map((path) => seed(db, path, initial[path]))
    );
  }

  const plainDb = createFakeFirestore();
  const retryDb = createFakeFirestore();
  await seedComments(plainDb);
  await seedComments(retryDb);

  const table = loadLocationTable();
  const plain = setupRefHandler(plainDb, table, 0);
  const retried = setupRefHandler(withRetry(retryDb), table, 0);

  const plainResult = await plain.call("main.comments.author", {
    limits: LIMITS,
    deadlineMs: Infinity,
  });
  const retryResult = await retried.call("main.comments.author", {
    limits: LIMITS,
    deadlineMs: Infinity,
  });

  expect(plainResult.done).toBe(true);
  expect(retryResult.done).toBe(true);
  expect(retryResult.reads).toBe(plainResult.reads);
  expect(retryDb.dump()).toEqual(plainDb.dump());
});

test("duty 主辦移交：讀數不夠時不改資料、不寫 inbox", async () => {
  const NOW = 0;

  function makeDeps(db, overrides = {}) {
    const cancelRegistrationsForEvent = jest.fn().mockResolvedValue({
      cancelledCount: 1,
      alreadyCancelledCount: 0,
      promotedCount: 1,
      noRegistration: false,
    });
    const writeAudit = jest.fn().mockResolvedValue(undefined);

    return {
      deps: {
        db,
        FieldPath,
        FieldValue,
        now: () => NOW,
        cpDb: {},
        cancelRegistrationsForEvent,
        writeAudit,
        formatTime: (ms) => `T:${ms}`,
        ...overrides,
      },
      cancelRegistrationsForEvent,
      writeAudit,
    };
  }

  function makeCtx(overrides = {}) {
    return {
      uid: UID,
      caseId: "case_0001",
      seed: "seed_0001",
      step: "cancel_future",
      locationId: "main.events.host-active",
      entry: { id: "main.events.host-active", db: "main" },
      scanCursor: null,
      limits: { maxReads: 300, maxWrites: 400 },
      deadlineMs: Infinity,
      ...overrides,
    };
  }

  const db = createFakeFirestore();

  await seed(db, "events/ev1", {
    title: "Host Event",
    status: "upcoming",
    date: "2099/12/31 19:00~21:00", // §3.1809 第 1 項：日期解析不出會略過，這裡要測取消路徑
    creatorUid: UID,
    delegateUids: [],
    startAt: NOW + 60 * 1000,
    endAt: NOW + 60 * 60 * 1000,
    createdAt: NOW,
  });

  for (let i = 0; i < 150; i += 1) {
    await seed(
      db,
      `events/ev1/registrations/r${String(i).padStart(3, "0")}`,
      {
        status: "confirmed",
        userId: `U_TEST_other${String(i).padStart(3, "0")}`,
      }
    );
  }

  const { deps } = makeDeps(db);
  const handler = createDutyHandler(deps);

  const low = await handler(
    makeCtx({
      limits: { maxReads: 20, maxWrites: 400 },
      deadlineMs: Infinity,
    })
  );

  expect(low.done).toBe(false);
  expect(low.reads).toBeLessThanOrEqual(20);
  expect(low.scanCursor == null).toBe(true);
  expect((await readDoc(db, "events/ev1")).status).toBe("upcoming");
  expect(
    Object.keys(db.dump()).some((path) => /\/inbox(\/|$)/.test(path))
  ).toBe(false);

  const results = await runToDone(
    (cursor) =>
      handler(
        makeCtx({
          scanCursor: cursor,
          limits: { maxReads: 300, maxWrites: 400 },
          deadlineMs: Infinity,
        })
      ),
    null
  );

  for (const result of results) {
    expect(result.reads).toBeLessThanOrEqual(300);
  }
  expect(results[results.length - 1].done).toBe(true);
  expect((await readDoc(db, "events/ev1")).status).toBe("cancelled");
});

test("duty 主辦移交：頁資料有委託人、交易內已清空改走取消且讀數不夠 → 零寫入、游標不動，下一輪完成", async () => {
  const NOW = 0;
  const db = createFakeFirestore();

  await seed(db, "events/ev1", {
    title: "Host Event",
    status: "upcoming",
    date: "2099/12/31 19:00~21:00", // §3.1809 第 1 項：日期解析不出會略過，這裡要測取消路徑
    creatorUid: UID,
    delegateUids: [BOB],
    createdAt: NOW,
  });
  await seed(db, `users/${BOB}`, { displayName: "Bob" });
  for (let i = 0; i < 3; i += 1) {
    await seed(db, `events/ev1/registrations/r${i}`, {
      status: "confirmed",
      userId: `U_TEST_other${i}`,
    });
  }

  // 模擬頁資料與交易內資料不一致：第一次開交易前，委託人被清空
  let mutated = false;
  const racingDb = new Proxy(db, {
    get(target, prop) {
      if (prop === "runTransaction") {
        return async function runTransactionAfterRace(fn) {
          if (!mutated) {
            mutated = true;
            await target.doc("events/ev1").update({ delegateUids: [] });
          }
          return target.runTransaction(fn);
        };
      }
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const cancelRegistrationsForEvent = jest.fn();
  const writeAudit = jest.fn().mockResolvedValue(undefined);
  const handler = createDutyHandler({
    db: racingDb,
    FieldPath,
    FieldValue,
    now: () => NOW,
    cpDb: {},
    cancelRegistrationsForEvent,
    writeAudit,
    formatTime: (ms) => `T:${ms}`,
  });

  function ctx(scanCursor, maxReads) {
    return {
      uid: UID,
      caseId: "case_0001",
      seed: "seed_0001",
      step: "cancel_future",
      locationId: "main.events.host-active",
      entry: { id: "main.events.host-active", db: "main" },
      scanCursor,
      limits: { maxReads, maxWrites: 400 },
      deadlineMs: Infinity,
    };
  }

  const low = await handler(ctx(null, 20));

  expect(mutated).toBe(true);
  expect(low.done).toBe(false);
  expect(low.writes).toBe(0);
  expect(low.reads).toBeLessThanOrEqual(20);
  expect(low.scanCursor == null).toBe(true);
  // 交易內只多讀活動文件 1 份（頁 1 讀＋交易 1 讀）
  expect(low.reads).toBe(2);
  const afterLow = db.dump();
  expect(afterLow["events/ev1"].status).toBe("upcoming");
  expect(afterLow["events/ev1"].creatorUid).toBe(UID);
  expect(afterLow["events/ev1"].delegateUids).toEqual([]);
  expect(Object.keys(afterLow).some((path) => /\/inbox(\/|$)/.test(path))).toBe(false);
  expect(writeAudit).not.toHaveBeenCalled();
  expect(cancelRegistrationsForEvent).not.toHaveBeenCalled();

  const next = await handler(ctx(low.scanCursor, 300));
  expect(next.done).toBe(true);
  expect(next.reads).toBeLessThanOrEqual(300);
  const dump = db.dump();
  expect(dump["events/ev1"].status).toBe("cancelled");
  for (let i = 0; i < 3; i += 1) {
    expect(dump[`users/U_TEST_other${i}/inbox/acctdel_case_0001_evc_ev1`]).toBeDefined();
  }
  expect(dump[`users/${BOB}/inbox/acctdel_case_0001_host_ev1`]).toBeUndefined();
  expect(writeAudit).toHaveBeenCalledTimes(1);
});
