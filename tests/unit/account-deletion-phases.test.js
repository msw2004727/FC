"use strict";

// jest 的全域 test；斷言沿用 node:assert（Opus 審：原稿誤用 node:test，jest 下會在環境拆除後才執行）
const assert = require("node:assert/strict");

const {
  EXEC_STEPS,
  NON_LOCATION_STEPS,
  FINALIZE_ONLY_LOCATIONS,
  LOCATION_ORDER_CONSTRAINTS,
  PHASE_LIMITS,
  buildExecutionLocations,
  pickNext,
  createPhaseRunner,
} = require("../../functions/account-deletion-phases");

const { loadLocationTable } = require("../../functions/account-deletion-locations");
const { EXEC_LEASE_MS, createAccountDeletionExecutor } = require("../../functions/account-deletion-execute");
const { ACCOUNT_DELETION_TICK_OPTIONS } = require("../../functions/account-deletion-tick");

function clone(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function createFakeFieldValue() {
  return {
    delete() {
      return { __fakeFieldValue: "delete" };
    },
    arrayUnion(...values) {
      return { __fakeFieldValue: "arrayUnion", values };
    },
  };
}

function applyPatch(base, patch) {
  const obj = base && typeof base === "object" ? { ...base } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value && value.__fakeFieldValue === "delete") {
      delete obj[key];
    } else if (value && value.__fakeFieldValue === "arrayUnion") {
      const current = Array.isArray(obj[key]) ? [...obj[key]] : [];
      for (const item of value.values) {
        if (!current.includes(item)) current.push(item);
      }
      obj[key] = current;
    } else {
      obj[key] = value;
    }
  }
  return obj;
}

function createFakeDb() {
  const docs = new Map();

  function pathOf(collectionName, id) {
    return `${collectionName}/${id}`;
  }

  function makeRef(collectionName, id) {
    const path = pathOf(collectionName, id);
    return {
      id,
      path,
      collectionName,
      get() {
        if (!docs.has(path)) {
          return { exists: false, data: () => ({}) };
        }
        const data = clone(docs.get(path));
        return { exists: true, data: () => data };
      },
      update(patch) {
        if (!docs.has(path)) throw new Error("not-found");
        docs.set(path, applyPatch(clone(docs.get(path)), patch));
      },
      delete() {
        docs.delete(path);
      },
      set(data, options) {
        if (options && options.merge === true) {
          const base = docs.has(path) ? clone(docs.get(path)) : {};
          docs.set(path, applyPatch(base, data));
        } else {
          docs.set(path, clone(data));
        }
      },
    };
  }

  return {
    seed(collectionName, id, data) {
      docs.set(pathOf(collectionName, id), clone(data));
      return makeRef(collectionName, id);
    },
    getDoc(collectionName, id) {
      const path = pathOf(collectionName, id);
      return docs.has(path) ? clone(docs.get(path)) : undefined;
    },
    collection(name) {
      return {
        doc(id) {
          return makeRef(name, id);
        },
      };
    },
    async runTransaction(fn) {
      const tx = {
        async get(ref) {
          return ref.get();
        },
        update(ref, patch) {
          ref.update(patch);
        },
      };
      return await fn(tx);
    },
  };
}

function createLogger() {
  const calls = [];
  function make(level) {
    return (...args) => {
      calls.push({ level, args });
    };
  }
  return {
    calls,
    info: make("info"),
    warn: make("warn"),
    error: make("error"),
  };
}

function makeMiniTable() {
  return {
    entries: [
      { id: "loc:cancel_future", action: "cancel_via_core", db: "core", query: { kind: "test" } },
      { id: "loc:transfer_ownership", action: "transfer_group_owner", db: "core", query: { kind: "test" } },
      { id: "loc:cp_removal", action: "cp_removal", db: "core", query: { kind: "test" } },
      { id: "loc:deidentify", action: "anonymize_author", db: "core", query: { kind: "test" } },
      { id: "loc:delete_in_shared", action: "remove_reference", db: "core", query: { kind: "test" } },
      { id: "loc:delete_uid_keyed", action: "delete_uid_keyed", db: "core", query: { kind: "test" } },
      { id: "loc:delete_user_subcollections", action: "delete_user_subcollection", db: "core", query: { kind: "test" } },
      { id: "loc:delete_user_doc", action: "delete_user_doc", db: "core", query: { kind: "test" } },
      { id: "loc:storage", action: "delete_storage", db: "core", query: { kind: "test" } },
      { id: "loc:recompute", action: "recompute_derived", db: "core", query: { kind: "test" } },
    ],
  };
}

function makeRequestDoc(overrides = {}) {
  return {
    state: "executing",
    execCursor: "step3_ready",
    leaseUntil: 12345,
    caseId: "DR-1214-ABCD",
    execDone: [],
    ...overrides,
  };
}

function makeDoneHandlers(overrides = {}) {
  const handlers = {};
  for (const step of EXEC_STEPS) {
    handlers[step] = async () => ({ done: true, writes: 0, reads: 1 });
  }
  return { ...handlers, ...overrides };
}

test("buildExecutionLocations：步驟齊全、排除項目、唯一、排序、凍結", () => {
  const table = loadLocationTable();
  const locations = buildExecutionLocations(table);

  for (const step of EXEC_STEPS) {
    assert.ok(Array.isArray(locations[step]), `缺少步驟 ${step}`);
  }

  assert.deepEqual(locations.residual_scan, ["_residual_scan"]);
  assert.deepEqual(locations.auth, ["_auth"]);
  assert.deepEqual(locations.cp_removal, ["cp.removal-job"]);

  const allIds = [];
  for (const step of EXEC_STEPS) {
    allIds.push(...locations[step]);
  }
  assert.equal(new Set(allIds).size, allIds.length);

  const allIdSet = new Set(allIds);
  const excludedActions = ["none", "auto_expire", "manual_out_of_scope", "blocking_duty"];
  for (const entry of table.entries) {
    if (excludedActions.includes(entry.action)) {
      assert.equal(allIdSet.has(entry.id), false, `不應出現位置 ${entry.id}`);
    }
  }

  for (const step of EXEC_STEPS) {
    const ids = locations[step];
    assert.deepEqual(ids, [...ids].sort(), `步驟 ${step} 未排序`);
    assert.equal(Object.isFrozen(ids), true);
  }
  assert.equal(Object.isFrozen(locations), true);
});

test("W7-4：統計文件與佇列文件不在任何執行步驟（留給收尾同批刪）", () => {
  const byStep = buildExecutionLocations(loadLocationTable());
  const all = Object.values(byStep).flat();
  assert.deepEqual([...FINALIZE_ONLY_LOCATIONS].sort(), ["main.user-attendance-stats", "main.user-attendance-stats-queue"]);
  for (const id of FINALIZE_ONLY_LOCATIONS) {
    assert.ok(loadLocationTable().entries.some((e) => e.id === id), id);
    assert.equal(all.includes(id), false, id);
  }
  assert.ok(Object.isFrozen(FINALIZE_ONLY_LOCATIONS));
});

test("W7-5c 順序：對方私訊本體標 peerDeleted 的步驟嚴格早於刪被刪者自己那側私訊副本與子集合", () => {
  const table = loadLocationTable();
  const byStep = buildExecutionLocations(table);
  const stepOf = (id) => EXEC_STEPS.findIndex((step) => byStep[step].includes(id));
  assert.deepEqual(LOCATION_ORDER_CONSTRAINTS.map((r) => r.before), ["main.pm-threads.others-peer"]);
  assert.deepEqual([...LOCATION_ORDER_CONSTRAINTS[0].after].sort(),
    ["main.users.pm-meta", "main.users.pm-thread-messages", "main.users.pm-threads"]);
  assert.ok(Object.isFrozen(LOCATION_ORDER_CONSTRAINTS) && Object.isFrozen(LOCATION_ORDER_CONSTRAINTS[0]));
  const before = stepOf("main.pm-threads.others-peer");
  assert.ok(before >= 0);
  for (const id of LOCATION_ORDER_CONSTRAINTS[0].after) {
    assert.ok(stepOf(id) > before, id);
  }

  // 依 pickNext 實際走一遍：任何一個 after 位置被挑到之前，others-peer 一定已完成
  const done = new Set();
  let guard = 0;
  for (let next = pickNext(byStep, done); next; next = pickNext(byStep, done)) {
    if (LOCATION_ORDER_CONSTRAINTS[0].after.includes(next.locationId)) {
      assert.ok(done.has("main.pm-threads.others-peer"), next.locationId);
    }
    done.add(next.locationId);
    guard += 1;
    assert.ok(guard < 10000);
  }

  // 表被改成先刪後標（或漏掉 before）→ 建表即丟錯
  const swapped = {
    ...table,
    entries: table.entries.map((e) => (e.id === "main.pm-threads.others-peer" ? { ...e, action: "delete_user_doc" } : e)),
  };
  assert.throws(() => buildExecutionLocations(swapped), /location order constraint violated/);
  const missing = { ...table, entries: table.entries.filter((e) => e.id !== "main.pm-threads.others-peer") };
  assert.throws(() => buildExecutionLocations(missing), /location order constraint violated/);
});

describe("來源依賴先後建表檢查（§3.1818 第 1 項、§3.1822）", () => {
  const { LOCATION_SEQUENCE_CONSTRAINTS } = require("../../functions/account-deletion-phases");
  const { ACTION_PHASE } = require("../../functions/account-deletion-plan");
  const table = loadLocationTable();
  const actionOfStep = (step) => {
    const entry = table.entries.find((e) => ACTION_PHASE[e.action] === step && !(e.db === "cp"));
    assert.ok(entry, step);
    return entry.action;
  };
  const withAction = (id, action) => ({
    ...table,
    entries: table.entries.map((e) => (e.id === id ? { ...e, action } : e)),
  });
  const renamed = (id) => ({
    ...table,
    entries: table.entries.map((e) => (e.id === id ? { ...e, id: id + "-renamed" } : e)),
  });
  const executionOrder = () => {
    const byStep = buildExecutionLocations(table);
    const order = [];
    const done = new Set();
    for (let next = pickNext(byStep, done); next; next = pickNext(byStep, done)) {
      order.push(next.locationId);
      done.add(next.locationId);
      assert.ok(order.length < 10000);
    }
    return order;
  };

  test("已知七條依賴都在表上，且真位置表的執行順序 before 都早於 after", () => {
    assert.deepEqual(
      LOCATION_SEQUENCE_CONSTRAINTS.map((r) => [r.before, [...r.after]]),
      [
        ["main.inbox.others-follow-notice", ["main.social-graph.own"]],
        ["main.friend-requests.incoming", ["main.social-graph.own"]],
        ["main.events.team-reservation-summaries", ["main.events.team-reservations"]],
        ["main.comments.recent-likers", ["main.likes"]],
        ["main.users.pm-thread-messages", ["main.users.pm-threads"]],
        ["main.error-logs", ["main.ops-monitor"]], // W9 §3.1832
        ["main.messages.audit-expire", ["main.messages.from-cg"]], // W9 §3.1836 A
      ]
    );
    assert.ok(Object.isFrozen(LOCATION_SEQUENCE_CONSTRAINTS));
    for (const rule of LOCATION_SEQUENCE_CONSTRAINTS) assert.ok(Object.isFrozen(rule) && Object.isFrozen(rule.after));
    const order = executionOrder();
    for (const rule of LOCATION_SEQUENCE_CONSTRAINTS) {
      for (const afterId of rule.after) {
        assert.ok(order.indexOf(rule.before) >= 0 && order.indexOf(rule.before) < order.indexOf(afterId), `${rule.before} < ${afterId}`);
      }
    }
  });

  // 每條各一案：把 before 移到 after 之後（換成較晚步驟的處理方式），建表即丟錯
  const moveCases = [
    ["追蹤通知 → 本人 socialGraph", "main.inbox.others-follow-notice", "delete_user_doc"],
    ["收到的好友邀請 → 本人 socialGraph", "main.friend-requests.incoming", "delete_user_doc"],
    ["保留名額摘要 → team-reservations", "main.events.team-reservation-summaries", "delete_user_doc"],
    ["recentLikers → 刪讚", "main.comments.recent-likers", "delete_user_doc"],
    ["私訊訊息 → 會話文件", "main.users.pm-thread-messages", "delete_user_doc"],
    ["本人錯誤紀錄 → 監看樣本", "main.error-logs", "delete_user_doc"],
    ["群組稽核到期 → 群組訊息匿名", "main.messages.audit-expire", "delete_user_doc"],
  ];
  for (const [label, beforeId, laterStep] of moveCases) {
    test(`順序錯就丟錯：${label}`, () => {
      assert.doesNotThrow(() => buildExecutionLocations(table));
      assert.throws(() => buildExecutionLocations(withAction(beforeId, actionOfStep(laterStep))), /location sequence constraint violated/);
    });
  }

  test("同步驟內：after 移到較早步驟（排到 before 前）也丟錯", () => {
    assert.throws(() => buildExecutionLocations(withAction("main.events.team-reservations", actionOfStep("cancel_future"))), /location sequence constraint violated/);
    assert.throws(() => buildExecutionLocations(withAction("main.likes", actionOfStep("deidentify"))), /location sequence constraint violated/);
    assert.throws(() => buildExecutionLocations(withAction("main.users.pm-threads", actionOfStep("delete_in_shared"))), /location sequence constraint violated/);
  });

  test("位置改名（before 或 after 任一列不見）建表即丟錯；整條都不在表上的小型表照常", () => {
    for (const rule of LOCATION_SEQUENCE_CONSTRAINTS) {
      assert.throws(() => buildExecutionLocations(renamed(rule.before)), /location sequence constraint violated/, rule.before);
      for (const afterId of rule.after) {
        assert.throws(() => buildExecutionLocations(renamed(afterId)), /location sequence constraint violated/, afterId);
      }
    }
    assert.doesNotThrow(() => buildExecutionLocations({ entries: [{ id: "x.a", db: "main", action: actionOfStep("delete_uid_keyed") }] }));
  });
});

test("pickNext：依序挑選、跳過完成、全部完成回 null、新增較前位置仍會挑到", () => {
  function makePickTable(ids) {
    return {
      entries: ids.map((id) => ({
        id,
        action: "cancel_via_core",
        db: "core",
        query: { kind: "test" },
      })),
    };
  }

  const tableAB = makePickTable(["a", "b"]);
  const locationsAB = buildExecutionLocations(tableAB);

  assert.deepEqual(pickNext(locationsAB, new Set()), {
    step: "cancel_future",
    locationId: "a",
  });
  assert.deepEqual(pickNext(locationsAB, new Set(["a"])), {
    step: "cancel_future",
    locationId: "b",
  });

  const all = new Set();
  for (const step of EXEC_STEPS) {
    for (const id of locationsAB[step]) all.add(id);
  }
  assert.equal(pickNext(locationsAB, all), null);

  const tableB = makePickTable(["b"]);
  const locationsB = buildExecutionLocations(tableB);
  const doneB = new Set(["b"]);
  const beforeAdd = pickNext(locationsB, doneB);
  assert.notEqual(beforeAdd.locationId, "a");

  const afterAdd = pickNext(locationsAB, doneB);
  assert.deepEqual(afterAdd, {
    step: "cancel_future",
    locationId: "a",
  });
});

test("時間餘裕與讀寫上限釘住", () => {
  assert.ok(
    PHASE_LIMITS.roundBudgetMs + PHASE_LIMITS.minSafetyMarginMs <= EXEC_LEASE_MS,
    "roundBudgetMs + minSafetyMarginMs 必須小於執行租約"
  );
  assert.ok(
    PHASE_LIMITS.roundBudgetMs + PHASE_LIMITS.minSafetyMarginMs <=
      ACCOUNT_DELETION_TICK_OPTIONS.timeoutSeconds * 1000,
    "roundBudgetMs + minSafetyMarginMs 必須小於排程 timeout"
  );
  assert.equal(PHASE_LIMITS.maxReadsPerLocationRound, 300);
  assert.equal(PHASE_LIMITS.maxWritesPerLocationRound, 400);
  assert.equal(PHASE_LIMITS.maxWritesPerRound, 400);
});

test("runRound：全部處理完成，依 EXEC_STEPS 順序呼叫", async () => {
  const FieldValue = createFakeFieldValue();
  const db = createFakeDb();
  const logger = createLogger();
  const table = makeMiniTable();
  const ref = db.seed("accountDeletionRequests", "U_TEST_alice001", makeRequestDoc());

  const calls = [];
  const handlers = {};
  for (const step of EXEC_STEPS) {
    handlers[step] = async (args) => {
      calls.push(args);
      return { done: true, writes: 0, reads: 1 };
    };
  }

  const runner = createPhaseRunner({
    db,
    FieldValue,
    logger,
    now: () => 0,
    table,
    handlers,
  });

  const result = await runner({
    ref,
    uid: "U_TEST_alice001",
    caseId: "DR-1214-ABCD",
    myLease: 12345,
    startedAtMs: 0,
  });

  assert.deepEqual(result, { outcome: "phases_done" });
  assert.deepEqual(calls.map((call) => call.step), EXEC_STEPS);

  const doc = db.getDoc("accountDeletionRequests", "U_TEST_alice001");
  const locations = buildExecutionLocations(table);
  const expected = [];
  for (const step of EXEC_STEPS) expected.push(...locations[step]);
  assert.deepEqual(new Set(doc.execDone), new Set(expected));
  assert.equal("execStep" in doc, false);
  assert.equal("execLocation" in doc, false);
  assert.equal("execScanCursor" in doc, false);
});

test("runRound：partial 保存 scanCursor，下一輪帶入，完成後刪除三欄", async () => {
  const FieldValue = createFakeFieldValue();
  const db = createFakeDb();
  const logger = createLogger();
  const table = makeMiniTable();
  const ref = db.seed("accountDeletionRequests", "U_TEST_alice001", makeRequestDoc());

  let cancelCalls = 0;
  let secondScanCursor;
  const handlers = makeDoneHandlers({
    cancel_future: async (args) => {
      cancelCalls += 1;
      if (cancelCalls === 1) {
        return { done: false, writes: 0, reads: 1, scanCursor: { after: "x" } };
      }
      secondScanCursor = args.scanCursor;
      return { done: true, writes: 0, reads: 1 };
    },
  });

  const runner = createPhaseRunner({
    db,
    FieldValue,
    logger,
    now: () => 0,
    table,
    handlers,
  });

  const first = await runner({
    ref,
    uid: "U_TEST_alice001",
    caseId: "DR-1214-ABCD",
    myLease: 12345,
    startedAtMs: 0,
  });

  assert.deepEqual(first, { outcome: "location_partial" });
  let doc = db.getDoc("accountDeletionRequests", "U_TEST_alice001");
  assert.equal(doc.execStep, "cancel_future");
  assert.equal(doc.execLocation, "loc:cancel_future");
  assert.deepEqual(doc.execScanCursor, { after: "x" });

  const second = await runner({
    ref,
    uid: "U_TEST_alice001",
    caseId: "DR-1214-ABCD",
    myLease: 12345,
    startedAtMs: 0,
  });

  assert.deepEqual(second, { outcome: "phases_done" });
  assert.deepEqual(secondScanCursor, { after: "x" });

  doc = db.getDoc("accountDeletionRequests", "U_TEST_alice001");
  assert.equal("execStep" in doc, false);
  assert.equal("execLocation" in doc, false);
  assert.equal("execScanCursor" in doc, false);
});

test("runRound：處理函式丟錯轉 failed，log 不含 uid", async () => {
  const FieldValue = createFakeFieldValue();
  const db = createFakeDb();
  const logger = createLogger();
  const table = makeMiniTable();
  const ref = db.seed("accountDeletionRequests", "U_TEST_alice001", makeRequestDoc());

  const handlers = makeDoneHandlers({
    cancel_future: async () => {
      throw { code: "unavailable" };
    },
  });

  const runner = createPhaseRunner({
    db,
    FieldValue,
    logger,
    now: () => 0,
    table,
    handlers,
  });

  const result = await runner({
    ref,
    uid: "U_TEST_alice001",
    caseId: "DR-1214-ABCD",
    myLease: 12345,
    startedAtMs: 0,
  });

  assert.deepEqual(result, {
    outcome: "failed",
    failedStep: "cancel_future",
    failedLocation: "loc:cancel_future",
    code: "unavailable",
  });

  const warnArgs = logger.calls.filter((call) => call.level === "warn").map((call) => call.args);
  assert.ok(warnArgs.length > 0);
  assert.equal(JSON.stringify(warnArgs).includes("U_TEST_alice001"), false);
});

test("runRound：缺處理函式回 no_handler", async () => {
  const FieldValue = createFakeFieldValue();
  const db = createFakeDb();
  const logger = createLogger();
  const table = makeMiniTable();
  const ref = db.seed("accountDeletionRequests", "U_TEST_alice001", makeRequestDoc());

  const runner = createPhaseRunner({
    db,
    FieldValue,
    logger,
    now: () => 0,
    table,
    handlers: {},
  });

  const result = await runner({
    ref,
    uid: "U_TEST_alice001",
    caseId: "DR-1214-ABCD",
    myLease: 12345,
    startedAtMs: 0,
  });

  assert.deepEqual(result, {
    outcome: "failed",
    failedStep: "cancel_future",
    failedLocation: "loc:cancel_future",
    code: "no_handler",
  });
});

test("runRound：處理函式回傳不合法回 bad_handler_result", async () => {
  const FieldValue = createFakeFieldValue();

  async function runWithResult(badResult) {
    const db = createFakeDb();
    const logger = createLogger();
    const table = makeMiniTable();
    const ref = db.seed("accountDeletionRequests", "U_TEST_alice001", makeRequestDoc());
    const handlers = makeDoneHandlers({
      cancel_future: async () => badResult,
    });
    const runner = createPhaseRunner({
      db,
      FieldValue,
      logger,
      now: () => 0,
      table,
      handlers,
    });
    return await runner({
      ref,
      uid: "U_TEST_alice001",
      caseId: "DR-1214-ABCD",
      myLease: 12345,
      startedAtMs: 0,
    });
  }

  assert.deepEqual(await runWithResult({ done: true, writes: -1, reads: 0 }), {
    outcome: "failed",
    failedStep: "cancel_future",
    failedLocation: "loc:cancel_future",
    code: "bad_handler_result",
  });

  assert.deepEqual(await runWithResult({ writes: 0, reads: 0 }), {
    outcome: "failed",
    failedStep: "cancel_future",
    failedLocation: "loc:cancel_future",
    code: "bad_handler_result",
  });
});

test("runRound：回報讀數超過每位置每輪上限轉 failed（reads_over_limit），不寫進度；剛好等於上限照常完成", async () => {
  const FieldValue = createFakeFieldValue();

  async function runWithReads(reads) {
    const db = createFakeDb();
    const table = makeMiniTable();
    const ref = db.seed("accountDeletionRequests", "U_TEST_alice001", makeRequestDoc());
    const handlers = makeDoneHandlers({
      cancel_future: async () => ({ done: true, writes: 0, reads }),
    });
    const runner = createPhaseRunner({ db, FieldValue, logger: createLogger(), now: () => 0, table, handlers });
    const result = await runner({ ref, uid: "U_TEST_alice001", caseId: "DR-1214-ABCD", myLease: 12345, startedAtMs: 0 });
    return { result, doc: db.getDoc("accountDeletionRequests", "U_TEST_alice001") };
  }

  const over = await runWithReads(PHASE_LIMITS.maxReadsPerLocationRound + 1);
  assert.deepEqual(over.result, {
    outcome: "failed",
    failedStep: "cancel_future",
    failedLocation: "loc:cancel_future",
    code: "reads_over_limit",
  });
  assert.deepEqual(over.doc.execDone, []);

  const exact = await runWithReads(PHASE_LIMITS.maxReadsPerLocationRound);
  assert.equal(exact.result.outcome, "phases_done");
});

test("W7-8 runRound：錯誤帶位置表內的 manualLocation 時以它為 failedLocation；不在位置表的值忽略", async () => {
  const FieldValue = createFakeFieldValue();

  async function runWithError(manualLocation) {
    const db = createFakeDb();
    const table = makeMiniTable();
    const ref = db.seed("accountDeletionRequests", "U_TEST_alice001", makeRequestDoc());
    const handlers = makeDoneHandlers({
      residual_scan: async () => {
        const error = new Error("residual scan failed");
        error.code = "residual_registration";
        error.manualLocation = manualLocation;
        throw error;
      },
    });
    const runner = createPhaseRunner({ db, FieldValue, logger: createLogger(), now: () => 0, table, handlers });
    return await runner({ ref, uid: "U_TEST_alice001", caseId: "DR-1214-ABCD", myLease: 12345, startedAtMs: 0 });
  }

  assert.deepEqual(await runWithError("loc:deidentify"), {
    outcome: "failed",
    failedStep: "residual_scan",
    failedLocation: "loc:deidentify",
    code: "residual_registration",
  });
  assert.equal((await runWithError("main.not-in-table")).failedLocation, "_residual_scan");
  assert.equal((await runWithError(123)).failedLocation, "_residual_scan");
});


test("runRound：租約被換回 raced，不寫進度", async () => {
  const FieldValue = createFakeFieldValue();
  const db = createFakeDb();
  const logger = createLogger();
  const table = makeMiniTable();
  const ref = db.seed("accountDeletionRequests", "U_TEST_alice001", makeRequestDoc());

  const handlers = makeDoneHandlers({
    cancel_future: async () => {
      ref.update({ leaseUntil: 99999 });
      return { done: true, writes: 0, reads: 1 };
    },
  });

  const runner = createPhaseRunner({
    db,
    FieldValue,
    logger,
    now: () => 0,
    table,
    handlers,
  });

  const result = await runner({
    ref,
    uid: "U_TEST_alice001",
    caseId: "DR-1214-ABCD",
    myLease: 12345,
    startedAtMs: 0,
  });

  assert.deepEqual(result, { outcome: "raced" });
  const doc = db.getDoc("accountDeletionRequests", "U_TEST_alice001");
  assert.deepEqual(doc.execDone, []);
  assert.equal("execStep" in doc, false);
});

test("runRound：時間預算到停止，已完成位置保留", async () => {
  const FieldValue = createFakeFieldValue();
  const db = createFakeDb();
  const logger = createLogger();
  const table = makeMiniTable();
  const ref = db.seed("accountDeletionRequests", "U_TEST_alice001", makeRequestDoc());

  let t = 0;
  const now = () => {
    t += 50 * 1000;
    return t;
  };

  const handlers = makeDoneHandlers();
  const runner = createPhaseRunner({
    db,
    FieldValue,
    logger,
    now,
    table,
    handlers,
  });

  const result = await runner({
    ref,
    uid: "U_TEST_alice001",
    caseId: "DR-1214-ABCD",
    myLease: 12345,
    startedAtMs: 0,
  });

  assert.deepEqual(result, { outcome: "round_budget" });
  const doc = db.getDoc("accountDeletionRequests", "U_TEST_alice001");
  assert.ok(doc.execDone.includes("loc:cancel_future"));
  assert.ok(doc.execDone.includes("loc:transfer_ownership"));
  assert.equal(doc.execDone.includes("loc:cp_removal"), false);
});

test("runRound：完成後再跑一次冪等，處理函式不再被呼叫", async () => {
  const FieldValue = createFakeFieldValue();
  const db = createFakeDb();
  const logger = createLogger();
  const table = makeMiniTable();
  const ref = db.seed("accountDeletionRequests", "U_TEST_alice001", makeRequestDoc());

  const calls = [];
  const handlers = {};
  for (const step of EXEC_STEPS) {
    handlers[step] = async () => {
      calls.push(step);
      return { done: true, writes: 0, reads: 1 };
    };
  }

  const runner = createPhaseRunner({
    db,
    FieldValue,
    logger,
    now: () => 0,
    table,
    handlers,
  });

  const first = await runner({
    ref,
    uid: "U_TEST_alice001",
    caseId: "DR-1214-ABCD",
    myLease: 12345,
    startedAtMs: 0,
  });
  assert.deepEqual(first, { outcome: "phases_done" });

  const callsBefore = calls.length;
  const second = await runner({
    ref,
    uid: "U_TEST_alice001",
    caseId: "DR-1214-ABCD",
    myLease: 12345,
    startedAtMs: 0,
  });

  assert.deepEqual(second, { outcome: "phases_done" });
  assert.equal(calls.length, callsBefore);
});

test("runRound：案件上存的 commentMode 原樣傳給處理函式（§3.2231）", async () => {
  for (const mode of ["clear", "keep", undefined]) {
    const FieldValue = createFakeFieldValue();
    const db = createFakeDb();
    const overrides = mode === undefined ? {} : { commentMode: mode };
    const ref = db.seed("accountDeletionRequests", "U_TEST_alice001", makeRequestDoc(overrides));
    const seen = [];
    const spy = async (ctx) => { seen.push(ctx.commentMode); return { done: true, writes: 0, reads: 1 }; };
    const handlers = Object.fromEntries(EXEC_STEPS.map((step) => [step, spy]));
    const runner = createPhaseRunner({ db, FieldValue, logger: createLogger(), now: () => 0, table: makeMiniTable(), handlers });
    await runner({ ref, uid: "U_TEST_alice001", caseId: "DR-1214-ABCD", myLease: 12345, startedAtMs: 0 });
    assert.ok(seen.length > 0);
    assert.deepEqual([...new Set(seen)], [mode]);
  }
});

function makeRequestBase(nowMs) {
  const early = nowMs - 60 * 60 * 1000;
  return {
    state: "executing",
    requestedAt: early,
    summaryHash: "a".repeat(64),
    summaryIssuedAt: early,
    executionStartedAt: early,
    manualFrom: null,
    withdrawnBy: null,
    completedAt: null,
    caseId: "DR-1214-ABCD",
    execCursor: "step3_ready",
    lockoutDoneAt: early,
    drainedAt: early,
  };
}

test("執行器：沒傳 phaseHandlers 時 step3_ready 回 already_ready 且文件不變", async () => {
  const FieldValue = createFakeFieldValue();
  const db = createFakeDb();
  const logger = createLogger();
  const nowMs = 1700000000000;
  const uid = "U_TEST_alice001";
  const base = makeRequestBase(nowMs);
  const ref = db.seed("accountDeletionRequests", uid, base);

  const execute = createAccountDeletionExecutor({
    db,
    authAdmin: { getUser: async () => ({ disabled: true }) },
    FieldValue,
    logger,
    now: () => nowMs,
  });

  const outcome = await execute(ref);
  assert.equal(outcome, "already_ready");
  assert.deepEqual(db.getDoc("accountDeletionRequests", uid), base);
});

test("執行器：有 phaseHandlers 且全部完成，回 phases_done 並釋放租約", async () => {
  const FieldValue = createFakeFieldValue();
  const db = createFakeDb();
  const logger = createLogger();
  const nowMs = 1700000000000;
  const uid = "U_TEST_alice001";
  const ref = db.seed("accountDeletionRequests", uid, makeRequestBase(nowMs));

  let called = 0;
  const phaseHandlers = {};
  for (const step of EXEC_STEPS) {
    phaseHandlers[step] = async () => {
      called += 1;
      return { done: true, writes: 0, reads: 1 };
    };
  }

  const execute = createAccountDeletionExecutor({
    db,
    authAdmin: { getUser: async () => ({ disabled: true }) },
    FieldValue,
    logger,
    now: () => nowMs,
    phaseHandlers,
    loadTable: () => ({ entries: [] }),
  });

  const outcome = await execute(ref);
  assert.equal(outcome, "phases_done");
  assert.ok(called >= 2);

  const doc = db.getDoc("accountDeletionRequests", uid);
  assert.equal("leaseUntil" in doc, false);
  assert.ok(doc.execDone.includes("_residual_scan"));
  assert.ok(doc.execDone.includes("_auth"));
});

test("執行器：處理函式失敗時轉 manual_review 並寫 manualStep", async () => {
  const FieldValue = createFakeFieldValue();
  const db = createFakeDb();
  const logger = createLogger();
  const nowMs = 1700000000000;
  const uid = "U_TEST_alice001";
  const ref = db.seed("accountDeletionRequests", uid, makeRequestBase(nowMs));

  const phaseHandlers = {};
  for (const step of EXEC_STEPS) {
    phaseHandlers[step] = async () => ({ done: true, writes: 0, reads: 1 });
  }
  phaseHandlers.residual_scan = async () => {
    throw { code: "boom" };
  };

  const execute = createAccountDeletionExecutor({
    db,
    authAdmin: { getUser: async () => ({ disabled: true }) },
    FieldValue,
    logger,
    now: () => nowMs,
    phaseHandlers,
    loadTable: () => ({ entries: [] }),
  });

  const outcome = await execute(ref);
  assert.equal(outcome, "failed");

  const doc = db.getDoc("accountDeletionRequests", uid);
  assert.equal(doc.state, "manual_review");
  assert.equal(doc.manualFrom, "executing");
  assert.equal(doc.manualStep, "residual_scan");
  // 虛擬位置 "_residual_scan" 不符位置 id 格式 → 不寫 manualLocation
  assert.equal(doc.manualLocation, undefined);
});

test("W7-5e 執行器：位置處理函式轉需人工時 manualLocation 記位置代碼（只記位置 id，不含 uid 與錯誤原文）", async () => {
  const FieldValue = createFakeFieldValue();
  const db = createFakeDb();
  const logger = createLogger();
  const nowMs = 1700000000000;
  const uid = "U_TEST_alice001";
  const ref = db.seed("accountDeletionRequests", uid, makeRequestBase(nowMs));

  const phaseHandlers = {};
  for (const step of EXEC_STEPS) {
    phaseHandlers[step] = async () => ({ done: true, writes: 0, reads: 1 });
  }
  phaseHandlers.deidentify = async ({ locationId }) => {
    if (locationId === "main.trades") throw { code: "unverified_writer_rows" };
    return { done: true, writes: 0, reads: 1 };
  };

  const execute = createAccountDeletionExecutor({
    db,
    authAdmin: { getUser: async () => ({ disabled: true }) },
    FieldValue,
    logger,
    now: () => nowMs,
    phaseHandlers,
    loadTable: () => ({
      entries: [
        { id: "main.tournament-cards", action: "anonymize_author", db: "main", query: { kind: "test" } },
        { id: "main.trades", action: "anonymize_author", db: "main", query: { kind: "test" } },
      ],
    }),
  });

  assert.equal(await execute(ref), "failed");
  const doc = db.getDoc("accountDeletionRequests", uid);
  assert.equal(doc.state, "manual_review");
  assert.equal(doc.manualStep, "deidentify");
  assert.equal(doc.manualLocation, "main.trades");
  const serialized = JSON.stringify(doc);
  assert.equal(serialized.includes("unverified_writer_rows"), false);
  assert.equal(serialized.includes(uid), false);

  // 格式與位置表單一出處一致
  const { MANUAL_LOCATION_RE } = require("../../functions/account-deletion-execute");
  const planSrc = require("fs").readFileSync(require("path").join(__dirname, "../../functions/account-deletion-plan.js"), "utf8");
  assert.ok(planSrc.includes(`const LOCATION_ID_RE = ${MANUAL_LOCATION_RE.toString()};`));
});

test("執行器：有效租約中回 leased，處理函式不被呼叫", async () => {
  const FieldValue = createFakeFieldValue();
  const db = createFakeDb();
  const logger = createLogger();
  const nowMs = 1700000000000;
  const uid = "U_TEST_alice001";
  const base = makeRequestBase(nowMs);
  base.leaseUntil = nowMs + 10 * 60 * 1000;
  const ref = db.seed("accountDeletionRequests", uid, base);

  let called = 0;
  const phaseHandlers = {};
  for (const step of EXEC_STEPS) {
    phaseHandlers[step] = async () => {
      called += 1;
      return { done: true, writes: 0, reads: 1 };
    };
  }

  const execute = createAccountDeletionExecutor({
    db,
    authAdmin: { getUser: async () => ({ disabled: true }) },
    FieldValue,
    logger,
    now: () => nowMs,
    phaseHandlers,
    loadTable: () => ({ entries: [] }),
  });

  const outcome = await execute(ref);
  assert.equal(outcome, "leased");
  assert.equal(called, 0);
});
