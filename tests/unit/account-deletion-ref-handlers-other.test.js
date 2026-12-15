"use strict";

const crypto = require("crypto");
const {
  createFakeFirestore,
  FieldValue,
  FieldPath,
} = require("./account-deletion-fake-db");
const {
  REF_LOCATIONS,
  UNVERIFIED_WRITER_LOCATIONS,
  createRefLocationHandler,
  transformTournamentCardCreator,
  transformExpDedupe,
  transformCallerUid,
  transformCheckedInBy,
  transformManualIfAny,
} = require("../../functions/account-deletion-ref-handlers");
const {
  loadLocationTable,
} = require("../../functions/account-deletion-locations");

const UID = "U_TEST_alice001";
const BOB = "U_TEST_bob00002";
const NEAR = "U_TEST_alice0012";
const SEED = "a".repeat(64);

function hashFn(text) {
  return crypto
    .createHash("sha256")
    .update(String(text), "utf8")
    .digest("hex");
}

function setupHandler(db, table, nowVal) {
  const handler = createRefLocationHandler({
    db,
    FieldValue,
    FieldPath,
    now: () => nowVal,
    hashFn,
    table,
  });
  return {
    handler,
    call(id, opts = {}) {
      const entry =
        opts.entry !== undefined
          ? opts.entry
          : table.entries.find((e) => e.id === id) || null;
      return handler({
        uid: opts.uid !== undefined ? opts.uid : UID,
        seed: opts.seed !== undefined ? opts.seed : SEED,
        locationId: id,
        entry,
        scanCursor:
          opts.scanCursor !== undefined ? opts.scanCursor : null,
        limits: opts.limits || { maxReads: 300, maxWrites: 400 },
        deadlineMs:
          opts.deadlineMs !== undefined
            ? opts.deadlineMs
            : nowVal + 300000,
      });
    },
  };
}

async function setDoc(db, path, data) {
  const segments = path.split("/");
  let ref = db;
  for (let i = 0; i < segments.length; i += 2) {
    ref = ref.collection(segments[i]).doc(segments[i + 1]);
  }
  await ref.set(data);
}

async function getDoc(db, path) {
  const segments = path.split("/");
  let ref = db;
  for (let i = 0; i < segments.length; i += 2) {
    ref = ref.collection(segments[i]).doc(segments[i + 1]);
  }
  const snap = await ref.get();
  return snap && snap.exists ? snap.data() : null;
}

function deepFreeze(obj) {
  if (obj && typeof obj === "object" && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const key of Object.keys(obj)) {
      deepFreeze(obj[key]);
    }
  }
  return obj;
}

function makeEnv() {
  return {
    uid: UID,
    P: "已刪除使用者",
    anonRecord: () => "anon_test_value",
    anonEvent: () => "anon_event_value",
    nowMs: 0,
    DELETE: Object.freeze({ __refDeleteSentinel: true }),
  };
}

describe("account-deletion-ref-handlers-other", () => {
  const table = loadLocationTable();
  const NOW = 1700000000000;

  test("1. REF_LOCATIONS 新位置凍結且與位置表一致", () => {
    const ids = [
      "main.tournament-cards",
      "main.exp-dedupe",
      "main.edu-course-migration-runs",
      "main.edu-attendance.agent",
      "main.trades",
      "main.legacy-messages.from",
    ];
    for (const id of ids) {
      expect(Object.keys(REF_LOCATIONS)).toContain(id); // Opus 審：toHaveProperty 會把點號當路徑
      expect(Object.isFrozen(REF_LOCATIONS[id])).toBe(true);
      const entry = table.entries.find((e) => e.id === id);
      expect(entry).toBeTruthy();
      expect(entry.action).toBe("anonymize_author");
    }

    expect(Object.isFrozen(UNVERIFIED_WRITER_LOCATIONS)).toBe(true);
    expect(UNVERIFIED_WRITER_LOCATIONS).toEqual([
      "main.trades",
      "main.legacy-messages.from",
    ]);
    for (const id of UNVERIFIED_WRITER_LOCATIONS) {
      const loc = REF_LOCATIONS[id];
      expect(loc.transform).toBe(transformManualIfAny);
      expect(loc.clears).toBe(false);
    }
  });

  test("2. tournament-cards 只換本人 createdBy", async () => {
    const db = createFakeFirestore();
    await setDoc(db, "tournamentCards/c1", {
      createdBy: UID,
      name: "卡",
    });
    await setDoc(db, "tournamentCards/c2", {
      createdBy: BOB,
      name: "別人的卡",
    });

    const { call } = setupHandler(db, table, NOW);
    const res1 = await call("main.tournament-cards");
    expect(res1.done).toBe(true);

    const c1 = await getDoc(db, "tournamentCards/c1");
    expect(typeof c1.createdBy).toBe("string");
    expect(c1.createdBy.startsWith("anon_")).toBe(true);
    expect(c1.name).toBe("卡");

    const c2 = await getDoc(db, "tournamentCards/c2");
    expect(c2.createdBy).toBe(BOB);
    expect(c2.name).toBe("別人的卡");

    const res2 = await call("main.tournament-cards");
    expect(res2.done).toBe(true);
    expect(res2.writes).toBe(0);
  });

  test("3. exp-dedupe 只換本人欄位且同一文件同一匿名值", async () => {
    const db = createFakeFirestore();
    await setDoc(db, "_expDedupe/d1", {
      callerUid: UID,
      userId: UID,
    });
    await setDoc(db, "_expDedupe/d2", {
      callerUid: UID,
      userId: BOB,
    });

    const { call } = setupHandler(db, table, NOW);
    const res = await call("main.exp-dedupe");
    expect(res.done).toBe(true);

    const d1 = await getDoc(db, "_expDedupe/d1");
    expect(d1.callerUid).toBe(d1.userId);
    expect(d1.callerUid.startsWith("anon_")).toBe(true);

    const d2 = await getDoc(db, "_expDedupe/d2");
    expect(d2.callerUid.startsWith("anon_")).toBe(true);
    expect(d2.userId).toBe(BOB);
  });

  test("4. edu-course-migration-runs 只換 callerUid", async () => {
    const db = createFakeFirestore();
    const samples = [1, 2, 3];
    await setDoc(db, "_eduCourseMigrationRuns/r1", {
      callerUid: UID,
      stats: { samples },
    });

    const { call } = setupHandler(db, table, NOW);
    const res = await call("main.edu-course-migration-runs");
    expect(res.done).toBe(true);

    const r1 = await getDoc(db, "_eduCourseMigrationRuns/r1");
    expect(r1.callerUid.startsWith("anon_")).toBe(true);
    expect(r1.stats.samples).toEqual(samples);
  });

  test("5. edu-attendance.agent 只換 checkedInByUid", async () => {
    const db = createFakeFirestore();
    await setDoc(db, "eduAttendance/a1", {
      checkedInByUid: UID,
      studentName: "S",
      selfUid: BOB,
    });

    const { call } = setupHandler(db, table, NOW);
    const res = await call("main.edu-attendance.agent");
    expect(res.done).toBe(true);

    const a1 = await getDoc(db, "eduAttendance/a1");
    expect(a1.checkedInByUid.startsWith("anon_")).toBe(true);
    expect(a1.studentName).toBe("S");
    expect(a1.selfUid).toBe(BOB);
  });

  test("6. trades 無資料通過、有資料轉人工且不改文件", async () => {
    const db = createFakeFirestore();
    const { call } = setupHandler(db, table, NOW);

    const emptyRes = await call("main.trades");
    expect(emptyRes.done).toBe(true);
    expect(emptyRes.writes).toBe(0);

    const original = { buyerUid: UID, amount: 10 };
    await setDoc(db, "trades/t1", original);

    let err;
    try {
      await call("main.trades");
    } catch (e) {
      err = e;
    }
    expect(err).toBeTruthy();
    expect(err.code).toBe("unverified_writer_rows");
    expect(err.message).not.toContain(UID);
    expect(JSON.stringify(err)).not.toContain(UID);

    const t1 = await getDoc(db, "trades/t1");
    expect(t1).toEqual(original);
  });

  test("7. legacy-messages.from 頂層轉人工、巢狀不在查詢範圍", async () => {
    const db1 = createFakeFirestore();
    const original = { senderUid: UID, text: "hi" };
    await setDoc(db1, "messages/m1", original);

    const { call: call1 } = setupHandler(db1, table, NOW);
    let err;
    try {
      await call1("main.legacy-messages.from");
    } catch (e) {
      err = e;
    }
    expect(err).toBeTruthy();
    expect(err.code).toBe("unverified_writer_rows");
    expect(err.message).not.toContain(UID);
    expect(JSON.stringify(err)).not.toContain(UID);

    const m1 = await getDoc(db1, "messages/m1");
    expect(m1).toEqual(original);

    const db2 = createFakeFirestore();
    await setDoc(db2, "users/x/pmThreads/c/messages/m2", {
      fromUid: UID,
    });

    const { call: call2 } = setupHandler(db2, table, NOW);
    const res = await call2("main.legacy-messages.from");
    expect(res.done).toBe(true);
    expect(res.writes).toBe(0);
  });

  test("8. 各新 transform 對非本人回 skip 且深凍結不丟錯", () => {
    const env = makeEnv();

    const skipCases = [
      [transformTournamentCardCreator, { createdBy: BOB }],
      [transformExpDedupe, { callerUid: BOB, userId: BOB }],
      [transformCallerUid, { callerUid: BOB }],
      [transformCheckedInBy, { checkedInByUid: BOB }],
    ];
    for (const [fn, data] of skipCases) {
      const frozen = deepFreeze({ ...data });
      expect(fn(frozen, env)).toEqual({ skip: true });
    }

    const matchCases = [
      [transformTournamentCardCreator, { createdBy: UID }],
      [transformExpDedupe, { callerUid: UID, userId: UID }],
      [transformCallerUid, { callerUid: UID }],
      [transformCheckedInBy, { checkedInByUid: UID }],
    ];
    for (const [fn, data] of matchCases) {
      const frozen = deepFreeze({ ...data });
      const result = fn(frozen, env);
      expect(result.patch).toBeTruthy();
    }

    const manualData = deepFreeze({ buyerUid: UID, x: { y: 1 } });
    expect(transformManualIfAny(manualData, env)).toEqual({
      manual: "unverified_writer_rows",
    });
  });
});

// 第 ⑥ 批審查（測試缺口）：參照類位置的來源在別的位置被改或被刪，先後只靠步驟對應或同步驟內字母排序。以真位置表＋pickNext 釘住。
test("位置先後（真位置表）：來源依賴的位置先跑", () => {
  const { buildExecutionLocations, pickNext } = require("../../functions/account-deletion-phases");
  const byStep = buildExecutionLocations(loadLocationTable());
  const order = [];
  const done = new Set();
  for (let next = pickNext(byStep, done); next; next = pickNext(byStep, done)) {
    order.push(next.locationId);
    done.add(next.locationId);
    expect(order.length).toBeLessThan(10000);
  }
  const at = (id) => {
    const index = order.indexOf(id);
    expect(index).toBeGreaterThanOrEqual(0);
    return index;
  };
  // 追蹤通知與收到的好友邀請都從本人 socialGraph 文件推導對象；本人文件先刪就找不到要清的對方資料
  expect(REF_LOCATIONS["main.inbox.others-follow-notice"].source).toBe("own-graph-peers");
  expect(at("main.inbox.others-follow-notice")).toBeLessThan(at("main.social-graph.own"));
  expect(at("main.friend-requests.incoming")).toBeLessThan(at("main.social-graph.own"));
  // 保留名額摘要以 team-reservations 的查詢（updatedByUid＝本人）找上層活動；team-reservations 先匿名化就查不到（同步驟，靠字母排序）
  expect(REF_LOCATIONS["main.events.team-reservation-summaries"].source).toBe("main.events.team-reservations");
  expect(at("main.events.team-reservation-summaries")).toBeLessThan(at("main.events.team-reservations"));
  // recentLikers 以本人讚文件找上層留言；讚文件先刪就查不到（同步驟，靠字母排序；刪讚同交易也會移除，殘留掃描再補）
  expect(REF_LOCATIONS["main.comments.recent-likers"].source).toBe("main.likes");
  expect(at("main.comments.recent-likers")).toBeLessThan(at("main.likes"));
  // 對方私訊副本的訊息與每日額度以 others-peer 的查詢為來源，該位置只改顯示欄位、不動 peerUid
  expect(REF_LOCATIONS["main.messages.to-peer"].source).toBe("main.pm-threads.others-peer");
  expect(REF_LOCATIONS["main.pm-meta.rate-limit-peer"].source).toBe("main.pm-threads.others-peer");
});