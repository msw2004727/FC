"use strict";

const crypto = require("crypto");

const {
  createFakeFirestore,
  FieldValue,
  FieldPath,
} = require("./account-deletion-fake-db");

const residual = require("../../functions/account-deletion-residual-handlers");
const {
  DELETED_USER_DISPLAY_NAME,
} = require("../../functions/account-deletion-deidentify");
const {
  deriveAnonymousId,
} = require("../../functions/account-deletion-plan");
const {
  recordAnonIndex,
} = require("../../functions/account-deletion-ref-handlers");
const {
  createStepDispatcher,
} = require("../../functions/account-deletion-dispatch");

const UID = "U_TEST_alice001";
const BOB = "U_TEST_bob00002";
const NEAR = "U_TEST_alice0012";
const SEED = "a".repeat(64);

function sha256Hex(text) {
  return crypto.createHash("sha256").update(String(text)).digest("hex");
}

function makeHandler(db, opts = {}) {
  return residual.createResidualScanHandler({
    db,
    FieldPath,
    FieldValue,
    now: opts.now || (() => 0),
    hashFn: sha256Hex,
  });
}

function baseCtx(overrides = {}) {
  return {
    uid: UID,
    caseId: "case-1",
    seed: SEED,
    step: "step",
    locationId: residual.RESIDUAL_LOCATION_ID,
    entry: null,
    scanCursor: null,
    limits: { maxReads: 300, maxWrites: 400 },
    deadlineMs: Infinity,
    ...overrides,
  };
}

async function runToDone(handler, ctx) {
  const readsList = [];
  let cursor = ctx.scanCursor || null;
  for (let i = 0; i < 50; i += 1) {
    const c = { ...ctx, scanCursor: cursor };
    const result = await handler(c);
    readsList.push(result.reads);
    if (result.done) {
      return { result, readsList };
    }
    cursor = result.scanCursor;
  }
  throw new Error("runToDone: exceeded 50 calls");
}

async function expectError(fn) {
  let error = null;
  try {
    await fn();
  } catch (e) {
    error = e;
  }
  return error;
}

describe("account-deletion-residual-handlers", () => {
  test("§3.1793 recentLikers 殘留（只移元素、不動 likeCount）", async () => {
    const db = createFakeFirestore({
      "events/e1/comments/c1": {
        likeCount: 3,
        recentLikers: [
          { uid: UID, name: "A" },
          { uid: BOB, name: "B" },
          { uid: NEAR, name: "C" },
        ],
      },
      "events/e1/comments/c1/replies/r1": {
        likeCount: 1,
        recentLikers: [{ uid: UID }],
      },
    });

    await runToDone(makeHandler(db), baseCtx());

    const dump = db.dump();
    expect(dump["events/e1/comments/c1"].recentLikers).toEqual([
      { uid: BOB, name: "B" },
      { uid: NEAR, name: "C" },
    ]);
    expect(dump["events/e1/comments/c1"].likeCount).toBe(3);
    expect(dump["events/e1/comments/c1/replies/r1"].recentLikers).toEqual([]);
    expect(dump["events/e1/comments/c1/replies/r1"].likeCount).toBe(1);

    // 重跑冪等
    const { result } = await runToDone(makeHandler(db), baseCtx());
    expect(result.done).toBe(true);
    expect(result.writes).toBe(0);

    const dump2 = db.dump();
    expect(dump2["events/e1/comments/c1"].recentLikers).toEqual([
      { uid: BOB, name: "B" },
      { uid: NEAR, name: "C" },
    ]);
    expect(dump2["events/e1/comments/c1"].likeCount).toBe(3);
    expect(dump2["events/e1/comments/c1/replies/r1"].recentLikers).toEqual([]);
  });

  test("交易重試：第一次嘗試要寫、重試時本人已不在，寫入數歸零不多計（第 ⑥ 批審查）", async () => {
    const path = "events/e1/comments/c1";
    const db = createFakeFirestore({
      [path]: { recentLikers: [{ uid: UID }, { uid: BOB }] },
    });
    const origRun = db.runTransaction.bind(db);
    db.runTransaction = async (fn) =>
      origRun(async (tx) => {
        const discard = {
          get: (ref) => tx.get(ref),
          set: () => {},
          update: () => {},
          delete: () => {},
          create: () => {},
        };
        await fn(discard);
        const batch = db.batch();
        batch.update(db.doc(path), { recentLikers: [{ uid: BOB }] });
        await batch.commit();
        return fn(tx);
      });
    const { result } = await runToDone(makeHandler(db), baseCtx());
    expect(result.done).toBe(true);
    expect(result.writes).toBe(0);
    expect(db.dump()[path].recentLikers).toEqual([{ uid: BOB }]);
  });

  test("路徑不符不碰（teams/*/comments 不處理）", async () => {
    const db = createFakeFirestore({
      "teams/t1/comments/c9": {
        likeCount: 1,
        recentLikers: [{ uid: UID, name: "A" }],
      },
    });

    await runToDone(makeHandler(db), baseCtx());

    const dump = db.dump();
    expect(dump["teams/t1/comments/c9"].recentLikers).toEqual([
      { uid: UID, name: "A" },
    ]);
    expect(dump["teams/t1/comments/c9"].likeCount).toBe(1);
  });

  test("§3.1796 teamReservationSummaries 殘留（與步驟 ⑤ 同匿名值）", async () => {
    const db = createFakeFirestore({
      "events/e2": {
        teamReservationSummaries: [
          { teamId: "t1", updatedByUid: UID, updatedByName: "A", count: 2 },
          { teamId: "t2", updatedByUid: BOB, updatedByName: "B" },
        ],
      },
    });

    await runToDone(makeHandler(db), baseCtx());

    const expectedAnon = deriveAnonymousId({
      seed: SEED,
      locationId: "main.events.team-reservation-summaries",
      index: recordAnonIndex(SEED, "events/e2", sha256Hex),
      hashFn: sha256Hex,
    });

    const summaries = db.dump()["events/e2"].teamReservationSummaries;
    expect(summaries[0].updatedByUid).toBe(expectedAnon);
    expect(summaries[0].updatedByName).toBe(DELETED_USER_DISPLAY_NAME);
    expect(summaries[0].teamId).toBe("t1");
    expect(summaries[0].count).toBe(2);
    expect(summaries[1]).toEqual({
      teamId: "t2",
      updatedByUid: BOB,
      updatedByName: "B",
    });

    const { result } = await runToDone(makeHandler(db), baseCtx());
    expect(result.done).toBe(true);
    expect(result.writes).toBe(0);
  });

  test("報名殘留擋人工 - 活躍活動無課程欄位", async () => {
    const db = createFakeFirestore({
      "events/e3": { status: "open" },
      "events/e3/registrations/r1": { userId: UID, status: "cancelled" },
    });

    const error = await expectError(() =>
      runToDone(makeHandler(db), baseCtx())
    );
    expect(error).toBeTruthy();
    expect(error.code).toBe("residual_active_event_registration");
    expect(error.manualLocation).toBe("main.registrations.active");
    expect(error.message).not.toContain(UID);
    expect(JSON.stringify(error)).not.toContain(UID);
  });

  test("報名殘留擋人工 - 課程連動報名", async () => {
    const db = createFakeFirestore({
      "events/e3": { status: "open" },
      "events/e3/registrations/r1": {
        userId: UID,
        status: "cancelled",
        courseStudentId: "s1",
      },
    });

    const error = await expectError(() =>
      runToDone(makeHandler(db), baseCtx())
    );
    expect(error).toBeTruthy();
    expect(error.code).toBe("residual_course_registration");
    expect(error.manualLocation).toBe("main.registrations.active");
    expect(error.message).not.toContain(UID);
    expect(JSON.stringify(error)).not.toContain(UID);
  });

  test("報名殘留擋人工 - 已結束活動", async () => {
    const db = createFakeFirestore({
      "events/e4": { status: "ended" },
      "events/e4/registrations/r1": { userId: UID },
    });

    const error = await expectError(() =>
      runToDone(makeHandler(db), baseCtx())
    );
    expect(error).toBeTruthy();
    expect(error.code).toBe("residual_registration");
    expect(error.manualLocation).toBe("main.registrations.closed");
    expect(error.message).not.toContain(UID);
    expect(JSON.stringify(error)).not.toContain(UID);
  });

  test("舊格式 users（lineUserId 命中）", async () => {
    const db = createFakeFirestore({
      "users/legacy1": { lineUserId: UID },
    });

    const error = await expectError(() =>
      runToDone(makeHandler(db), baseCtx())
    );
    expect(error).toBeTruthy();
    expect(error.code).toBe("residual_legacy_user");
    expect(error.manualLocation).toBe("main.users.legacy");
    expect(error.message).not.toContain(UID);
    expect(JSON.stringify(error)).not.toContain(UID);
  });

  test("讀數上限：400 份 comments 每輪 reads <= 300", async () => {
    const initial = {};
    for (let i = 0; i < 400; i += 1) {
      const hasUid = i % 2 === 0;
      initial[`events/e${i}/comments/c${i}`] = {
        likeCount: hasUid ? 2 : 1,
        recentLikers: hasUid
          ? [{ uid: UID, name: "A" }]
          : [{ uid: BOB, name: "B" }],
      };
    }
    const db = createFakeFirestore(initial);

    const { readsList } = await runToDone(makeHandler(db), baseCtx());
    for (const reads of readsList) {
      expect(reads).toBeLessThanOrEqual(300);
    }

    const dump = db.dump();
    for (let i = 0; i < 400; i += 1) {
      const doc = dump[`events/e${i}/comments/c${i}`];
      expect(doc.likeCount).toBe(i % 2 === 0 ? 2 : 1);
      if (i % 2 === 0) {
        expect(doc.recentLikers).toEqual([]);
      } else {
        expect(doc.recentLikers).toEqual([{ uid: BOB, name: "B" }]);
      }
    }
  });

  test("游標續跑：maxReads 10 仍完成", async () => {
    const db = createFakeFirestore({
      "events/e1/comments/c1": {
        likeCount: 3,
        recentLikers: [
          { uid: UID, name: "A" },
          { uid: BOB, name: "B" },
          { uid: NEAR, name: "C" },
        ],
      },
      "events/e1/comments/c1/replies/r1": {
        likeCount: 1,
        recentLikers: [{ uid: UID }],
      },
    });

    const { result, readsList } = await runToDone(
      makeHandler(db),
      baseCtx({ limits: { maxReads: 10, maxWrites: 400 } })
    );
    for (const reads of readsList) {
      expect(reads).toBeLessThanOrEqual(10);
    }
    expect(result.done).toBe(true);

    const dump = db.dump();
    expect(dump["events/e1/comments/c1"].recentLikers).toEqual([
      { uid: BOB, name: "B" },
      { uid: NEAR, name: "C" },
    ]);
    expect(dump["events/e1/comments/c1"].likeCount).toBe(3);
    expect(dump["events/e1/comments/c1/replies/r1"].recentLikers).toEqual([]);
    expect(dump["events/e1/comments/c1/replies/r1"].likeCount).toBe(1);
  });

  test("入口檢查", async () => {
    expect(residual.canHandleResidual(null)).toBe(true);
    expect(residual.canHandleResidual(undefined)).toBe(true);
    expect(residual.canHandleResidual({ id: "main.likes" })).toBe(false);

    const db = createFakeFirestore({});

    const errLoc = await expectError(() =>
      makeHandler(db)(baseCtx({ locationId: "main.likes" }))
    );
    expect(errLoc.code).toBe("not_residual_location");

    const errSeed = await expectError(() =>
      makeHandler(db)(baseCtx({ seed: "short" }))
    );
    expect(errSeed.code).toBe("seed_missing");

    const errUid = await expectError(() =>
      makeHandler(db)(baseCtx({ uid: "bad/uid" }))
    );
    expect(errUid.code).toBe("invalid_uid");
  });

  test("分派器：entry === null 由 canHandleResidual 認領", async () => {
    const db = createFakeFirestore({});
    const handle = makeHandler(db);
    const dispatcher = createStepDispatcher([
      { canHandle: residual.canHandleResidual, handle },
    ]);

    const result = await dispatcher(baseCtx({ entry: null }));
    expect(result.done).toBe(true);
  });

  test("management rebuiltByUid 殘留轉需人工（不含 uid）", async () => {
    const db = createFakeFirestore({
      "events/e1/management/courseLink": { rebuiltByUid: UID },
    });

    const error = await expectError(() =>
      runToDone(makeHandler(db), baseCtx())
    );
    expect(error).toBeTruthy();
    expect(error.code).toBe("residual_course_link_unresolved");
    expect(error.manualLocation).toBe("main.teams.session-event-links");
    expect(error.message).not.toContain(UID);
    expect(error.code).not.toContain(UID);
    expect(JSON.stringify(error)).not.toContain(UID);
  });

  test("本人報名已匿名化（含課程與已取消）→ 報名殘留不擋、整體 done", async () => {
    const db = createFakeFirestore({
      "events/e1": { status: "open" },
      "events/e1/registrations/r1": {
        userId: "anon_other_1",
        status: "confirmed",
        courseStudentId: "s1",
      },
      "events/e1/registrations/r2": {
        userId: "anon_other_2",
        status: "cancelled",
      },
    });

    const { result } = await runToDone(makeHandler(db), baseCtx());
    expect(result.done).toBe(true);
    expect(result.writes).toBe(0);
  });

  describe("§3.1850 加強版 C：users/{uid} 子集合再刪一輪", () => {
    test("子集合列取自位置表：全部是 users/{uid}/ 底下、私訊訊息排在會話文件之前", () => {
      const list = residual.userSubcollectionEntries(
        require("../../functions/account-deletion-locations").loadLocationTable()
      );
      const ids = list.map((e) => e.id);
      expect(ids.length).toBeGreaterThanOrEqual(12);
      expect(ids).toContain("main.users.inbox");
      expect(ids.indexOf("main.users.pm-thread-messages"))
        .toBeLessThan(ids.indexOf("main.users.pm-threads"));
      for (const e of list) expect(e.path.startsWith("users/{uid}/")).toBe(true);
    });

    test("執行途中寫進來的信、私訊副本與訊息、成就都刪掉；別人的不動；重跑冪等", async () => {
      const db = createFakeFirestore({
        [`users/${UID}/inbox/ned_20261214`]: { title: "t" },
        [`users/${UID}/inbox/m2`]: { title: "t2" },
        [`users/${UID}/pmThreads/t1`]: { peer: BOB },
        [`users/${UID}/pmThreads/t1/messages/x1`]: { text: "x" },
        [`users/${UID}/achievements/a1`]: { v: 1 },
        [`users/${BOB}/inbox/m9`]: { title: "bob" },
      });
      const { result } = await runToDone(makeHandler(db), baseCtx());
      expect(result.done).toBe(true);
      const keys = Object.keys(db.dump());
      expect(keys.filter((k) => k.startsWith(`users/${UID}/`))).toEqual([]);
      expect(keys).toContain(`users/${BOB}/inbox/m9`);

      const again = await runToDone(makeHandler(db), baseCtx());
      expect(again.result.done).toBe(true);
      expect(again.result.writes).toBe(0);
    });

    test("讀數上限 10 仍能分輪做完，每輪讀數不超過上限", async () => {
      const initial = {};
      for (let i = 0; i < 25; i += 1) initial[`users/${UID}/inbox/m${i}`] = { i };
      const db = createFakeFirestore(initial);
      const { result, readsList } = await runToDone(
        makeHandler(db), baseCtx({ limits: { maxReads: 10, maxWrites: 400 } }));
      expect(result.done).toBe(true);
      for (const reads of readsList) expect(reads).toBeLessThanOrEqual(10);
      expect(Object.keys(db.dump())).toEqual([]);
    });

    test("刪不乾淨（刪了仍在）→ 轉人工，新代碼 residual_user_subcollection_not_empty，位置是該子集合", async () => {
      const db = createFakeFirestore({ [`users/${UID}/inbox/stuck`]: { title: "t" } });
      const realBatch = db.batch.bind(db);
      db.batch = () => {
        const b = realBatch();
        const realDelete = b.delete.bind(b);
        b.delete = (ref) => (ref.path.startsWith(`users/${UID}/inbox/`) ? undefined : realDelete(ref));
        return b;
      };
      const error = await expectError(() => runToDone(makeHandler(db), baseCtx()));
      expect(error).toBeTruthy();
      expect(error.code).toBe("residual_user_subcollection_not_empty");
      expect(error.manualLocation).toBe("main.users.inbox");
      expect(JSON.stringify(error)).not.toContain(UID);
      expect(error.message).not.toContain(UID);
    });
  });

  describe("§3.1854 小卡 1：users 根文件被重建", () => {
    test("根文件被重建（帶 uid 欄位）→ 刪掉、再核一次，不會被當成舊格式殘留，整體 done", async () => {
      const db = createFakeFirestore({
        [`users/${UID}`]: { uid: UID, displayName: "x" },
        [`users/${BOB}`]: { uid: BOB },
      });
      const { result } = await runToDone(makeHandler(db), baseCtx());
      expect(result.done).toBe(true);
      const dump = db.dump();
      expect(dump[`users/${UID}`]).toBeUndefined();
      expect(dump[`users/${BOB}`]).toEqual({ uid: BOB });
    });

    test("刪了仍在 → 轉人工 residual_user_doc_recreated，位置 main.users.doc", async () => {
      const db = createFakeFirestore({ [`users/${UID}`]: { displayName: "x" } });
      const realCollection = db.collection.bind(db);
      db.collection = (name) => {
        const c = realCollection(name);
        if (name !== "users") return c;
        const realDoc = c.doc.bind(c);
        c.doc = (id) => {
          const r = realDoc(id);
          if (id === UID) r.delete = async () => {};
          return r;
        };
        return c;
      };
      const error = await expectError(() => runToDone(makeHandler(db), baseCtx()));
      expect(error).toBeTruthy();
      expect(error.code).toBe("residual_user_doc_recreated");
      expect(error.manualLocation).toBe("main.users.doc");
      expect(JSON.stringify(error)).not.toContain(UID);
    });

    test("根文件不存在 → 不寫入", async () => {
      const db = createFakeFirestore({});
      const { result } = await runToDone(makeHandler(db), baseCtx());
      expect(result.done).toBe(true);
      expect(result.writes).toBe(0);
    });
  });
});
