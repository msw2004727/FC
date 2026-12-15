"use strict";

const {
  createDeleteLocationHandler,
  PM_THREAD_LIST_PAGE_MAX,
  PM_THREAD_MIN_READS,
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
const LIMITS = { maxReads: 300, maxWrites: 400 };

function getEntry(id) {
  const entry = TABLE.entries.find((item) => item.id === id);
  if (!entry) throw new Error(`missing location entry: ${id}`);
  return entry;
}

function makeHandler(db) {
  return createDeleteLocationHandler({
    db,
    FieldValue,
    FieldPath,
    now: () => 1000,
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
    limits: options.limits || LIMITS,
    deadlineMs:
      options.deadlineMs !== undefined ? options.deadlineMs : 999999,
  };
}

async function runRounds(handler, entry, limits, options) {
  const opts = options || {};
  const maxRounds = opts.maxRounds || 80;
  const usedLimits = limits || LIMITS;
  let scanCursor = opts.scanCursor;

  for (let i = 0; i < maxRounds; i += 1) {
    const ctx = makeCtx(entry, {
      limits: usedLimits,
      scanCursor,
      deadlineMs: opts.deadlineMs,
    });
    const result = await handler(ctx);

    expect(result.reads).toBeLessThanOrEqual(usedLimits.maxReads);
    expect(result.writes).toBeLessThanOrEqual(usedLimits.maxWrites);

    const progressed =
      result.done === true ||
      result.writes > 0 ||
      JSON.stringify(result.scanCursor) !== JSON.stringify(scanCursor);
    expect(progressed).toBe(true);

    scanCursor = result.scanCursor;

    if (result.done) {
      return i + 1;
    }
  }

  throw new Error("runRounds: did not finish within maxRounds");
}

function gidPad(num) {
  return "g" + String(num).padStart(4, "0");
}

function tidPad(num) {
  return "t" + String(num).padStart(4, "0");
}

test("模組常數", () => {
  expect(PM_THREAD_LIST_PAGE_MAX).toBe(100);
  expect(PM_THREAD_MIN_READS).toBe(3);
});

test.each([299, 300, 301, 1000])(
  "pm-thread-messages：%d 個會話全刪",
  async (count) => {
    const data = {};
    for (let i = 1; i <= count; i += 1) {
      const id = tidPad(i);
      data[`users/${UID}/pmThreads/${id}`] = { title: id };
      data[`users/${UID}/pmThreads/${id}/messages/m1`] = { text: "x" };
    }
    data[`users/${BOB}/pmThreads/bx`] = { title: "bx" };
    data[`users/${BOB}/pmThreads/bx/messages/bm`] = { text: "bob" };

    const db = createFakeFirestore(data);
    const handler = makeHandler(db);
    const entry = getEntry("main.users.pm-thread-messages");

    await runRounds(handler, entry, LIMITS);

    const dump = db.dump();
    for (let i = 1; i <= count; i += 1) {
      const id = tidPad(i);
      expect(dump[`users/${UID}/pmThreads/${id}`]).toBeDefined();
      expect(
        dump[`users/${UID}/pmThreads/${id}/messages/m1`]
      ).toBeUndefined();
    }
    expect(dump[`users/${BOB}/pmThreads/bx`]).toBeDefined();
    expect(dump[`users/${BOB}/pmThreads/bx/messages/bm`]).toBeDefined();
  }
);

test("pm-thread-messages：單一大會話 700 則 + 5 個小會話", async () => {
  const data = {};
  const bigId = "t0001";
  data[`users/${UID}/pmThreads/${bigId}`] = { title: bigId };
  for (let i = 1; i <= 700; i += 1) {
    const mid = "m" + String(i).padStart(4, "0");
    data[`users/${UID}/pmThreads/${bigId}/messages/${mid}`] = {
      text: "x",
    };
  }
  const smallIds = ["t0002", "t0003", "t0004", "t0005", "t0006"];
  for (const id of smallIds) {
    data[`users/${UID}/pmThreads/${id}`] = { title: id };
    data[`users/${UID}/pmThreads/${id}/messages/m1`] = { text: "y" };
  }

  const db = createFakeFirestore(data);
  const handler = makeHandler(db);
  const entry = getEntry("main.users.pm-thread-messages");

  let scanCursor;
  let sawThreadCursor = false;
  let done = false;
  for (let i = 0; i < 80; i += 1) {
    const ctx = makeCtx(entry, { limits: LIMITS, scanCursor });
    const result = await handler(ctx);
    expect(result.reads).toBeLessThanOrEqual(LIMITS.maxReads);
    expect(result.writes).toBeLessThanOrEqual(LIMITS.maxWrites);
    if (result.scanCursor && result.scanCursor.thread) {
      sawThreadCursor = true;
    }
    const progressed =
      result.done === true ||
      result.writes > 0 ||
      JSON.stringify(result.scanCursor) !== JSON.stringify(scanCursor);
    expect(progressed).toBe(true);
    scanCursor = result.scanCursor;
    if (result.done) {
      done = true;
      break;
    }
  }
  expect(done).toBe(true);
  expect(sawThreadCursor).toBe(true);

  const dump = db.dump();
  for (let i = 1; i <= 700; i += 1) {
    const mid = "m" + String(i).padStart(4, "0");
    expect(
      dump[`users/${UID}/pmThreads/${bigId}/messages/${mid}`]
    ).toBeUndefined();
  }
  for (const id of smallIds) {
    expect(
      dump[`users/${UID}/pmThreads/${id}/messages/m1`]
    ).toBeUndefined();
  }
});

test("pm-thread-messages：無效 thread 游標視為只有 after", async () => {
  const db = createFakeFirestore({
    [`users/${UID}/pmThreads/t0001`]: { title: "t1" },
    [`users/${UID}/pmThreads/t0001/messages/m1`]: { text: "1" },
    [`users/${UID}/pmThreads/t0002`]: { title: "t2" },
    [`users/${UID}/pmThreads/t0002/messages/m1`]: { text: "2" },
    [`users/${UID}/pmThreads/t0003`]: { title: "t3" },
    [`users/${UID}/pmThreads/t0003/messages/m1`]: { text: "3" },
  });

  const handler = makeHandler(db);
  const entry = getEntry("main.users.pm-thread-messages");
  const ctx = makeCtx(entry, {
    limits: LIMITS,
    scanCursor: { after: "t0002", thread: "t0001/../x" },
  });

  const result = await handler(ctx);
  expect(result.done).toBe(true);

  const dump = db.dump();
  expect(
    dump[`users/${UID}/pmThreads/t0001/messages/m1`]
  ).toBeDefined();
  expect(
    dump[`users/${UID}/pmThreads/t0002/messages/m1`]
  ).toBeDefined();
  expect(
    dump[`users/${UID}/pmThreads/t0003/messages/m1`]
  ).toBeUndefined();
});

test("pm-groups.member-docs：400 群組分頁 + 只靠來源二", async () => {
  const data = {};
  for (let i = 1; i <= 400; i += 1) {
    const gid = gidPad(i);
    data[`pmGroups/${gid}`] = { memberUids: [UID, BOB] };
    data[`pmGroups/${gid}/members/${UID}`] = { role: "member" };
    data[`pmGroups/${gid}/members/${BOB}`] = { role: "member" };
    if (i <= 50) {
      data[`users/${UID}/pmGroupThreads/${gid}`] = { lastRead: 1 };
    }
  }
  const extra = ["g9001", "g9002", "g9003"];
  for (const gid of extra) {
    data[`pmGroups/${gid}`] = { memberUids: [BOB] };
    data[`pmGroups/${gid}/members/${UID}`] = { role: "member" };
    data[`pmGroups/${gid}/members/${BOB}`] = { role: "member" };
    data[`users/${UID}/pmGroupThreads/${gid}`] = { lastRead: 1 };
  }

  const db = createFakeFirestore(data);
  const handler = makeHandler(db);
  const entry = getEntry("main.pm-groups.member-docs");

  await runRounds(handler, entry, LIMITS);

  const dump = db.dump();
  for (let i = 1; i <= 400; i += 1) {
    const gid = gidPad(i);
    expect(dump[`pmGroups/${gid}/members/${UID}`]).toBeUndefined();
    expect(dump[`pmGroups/${gid}/members/${BOB}`]).toBeDefined();
    expect(dump[`pmGroups/${gid}`]).toBeDefined();
  }
  for (const gid of extra) {
    expect(dump[`pmGroups/${gid}/members/${UID}`]).toBeUndefined();
    expect(dump[`pmGroups/${gid}/members/${BOB}`]).toBeDefined();
    expect(dump[`pmGroups/${gid}`]).toBeDefined();
  }
});

test("pm-groups.member-docs：舊格式游標視為從頭開始", async () => {
  const data = {};
  for (let i = 1; i <= 150; i += 1) {
    const gid = gidPad(i);
    data[`pmGroups/${gid}`] = { memberUids: [UID, BOB] };
    data[`pmGroups/${gid}/members/${UID}`] = { role: "member" };
    data[`pmGroups/${gid}/members/${BOB}`] = { role: "member" };
  }

  const db = createFakeFirestore(data);
  const handler = makeHandler(db);
  const entry = getEntry("main.pm-groups.member-docs");

  await runRounds(handler, entry, LIMITS, {
    scanCursor: { after: "g0100" },
  });

  const dump = db.dump();
  for (let i = 1; i <= 150; i += 1) {
    const gid = gidPad(i);
    expect(dump[`pmGroups/${gid}/members/${UID}`]).toBeUndefined();
    expect(dump[`pmGroups/${gid}/members/${BOB}`]).toBeDefined();
  }
});

test("handle：deadline 早退保留游標", async () => {
  const db = createFakeFirestore({
    [`users/${UID}/pmThreads/t1`]: { title: "t1" },
  });
  const handler = makeHandler(db);
  const entry = getEntry("main.users.pm-thread-messages");

  const ctx = makeCtx(entry, {
    limits: LIMITS,
    scanCursor: { after: "a", thread: "b" },
    deadlineMs: 0,
  });

  const result = await handler(ctx);
  expect(result).toEqual({
    done: false,
    reads: 0,
    writes: 0,
    scanCursor: { after: "a", thread: "b" },
  });
});
