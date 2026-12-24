"use strict";

const crypto = require("crypto");
const {
  createFakeFirestore,
  FieldValue,
  FieldPath,
} = require("./account-deletion-fake-db");
const {
  REF_LOCATIONS,
  REF_PAGE_SIZE,
  REF_PAGE_RESERVE_MS,
  canHandleRef,
  recordAnonIndex,
  createRefLocationHandler,
  transformManagement,
  transformCourseOwner,
  transformTeamReservation,
  transformReservationSummaries,
  transformCommentAuthor,
  transformReplyAuthor,
  transformDeletedBy,
  transformEventDelegates,
  transformEventBlocked,
  transformRecentLikers,
} = require("../../functions/account-deletion-ref-handlers");
const {
  loadLocationTable,
} = require("../../functions/account-deletion-locations");
const {
  DELETED_USER_DISPLAY_NAME,
  IN_PROGRESS_MANUAL_MS,
} = require("../../functions/account-deletion-deidentify");
const {
  deriveEventScopedAnonymousId,
  deriveAnonymousId,
} = require("../../functions/account-deletion-plan");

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

function loadTable() {
  return loadLocationTable();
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
        commentMode: Object.prototype.hasOwnProperty.call(opts, "commentMode") ? opts.commentMode : "keep",
        limits: opts.limits || { maxReads: 300, maxWrites: 400 },
        deadlineMs:
          opts.deadlineMs !== undefined
            ? opts.deadlineMs
            : nowVal + 300000,
      });
    },
  };
}

describe("account-deletion-ref-handlers", () => {
  test("1. REF_LOCATIONS 鍵、凍結、對照位置表", () => {
    const expected = [
      "main.events.management",
      "main.registrations.course-owner",
      "main.events.team-reservations",
      "main.events.team-reservation-summaries",
      "main.comments.author",
      "main.replies.author",
      "main.comments.deleted-by",
      "main.replies.deleted-by",
      "main.events.delegates",
      "main.events.blocked",
      "main.comments.recent-likers",
    ].sort();
    // W7-5c 起 REF_LOCATIONS 會再加位置（各自的測試檔逐字釘住），本檔只釘 5b 這 11 個
    const actual = Object.keys(REF_LOCATIONS).filter((id) => expected.includes(id)).sort();
    expect(actual).toEqual(expected);
    expect(Object.isFrozen(REF_LOCATIONS)).toBe(true);
    for (const key of actual) {
      expect(Object.isFrozen(REF_LOCATIONS[key])).toBe(true);
    }

    const table = loadTable();
    const byId = new Map(table.entries.map((e) => [e.id, e]));
    for (const id of actual) {
      expect(byId.get(id)).toBeDefined();
    }

    const anonymize = [
      "main.events.management",
      "main.registrations.course-owner",
      "main.events.team-reservations",
      "main.events.team-reservation-summaries",
      "main.comments.author",
      "main.replies.author",
      "main.comments.deleted-by",
      "main.replies.deleted-by",
    ];
    const removeRef = [
      "main.events.delegates",
      "main.events.blocked",
      "main.comments.recent-likers",
    ];
    for (const id of anonymize) {
      expect(byId.get(id).action).toBe("anonymize_author");
    }
    for (const id of removeRef) {
      expect(byId.get(id).action).toBe("remove_reference");
    }
    expect(byId.get("main.events.team-reservation-summaries").query).toEqual({
      kind: "derived",
      from: "main.events.team-reservations",
    });
    expect(byId.get("main.comments.recent-likers").query).toEqual({
      kind: "derived",
      from: "main.likes",
    });

    // canHandleRef
    expect(canHandleRef({ db: "main", id: "main.comments.author" })).toBe(true);
    expect(canHandleRef({ db: "main", id: "unknown" })).toBe(false);
    expect(canHandleRef({ db: "cp", id: "main.comments.author" })).toBe(false);
    expect(canHandleRef(null)).toBe(false);
  });

  test("2. 留言作者：主帳號、官方分身、軟刪除、回覆、旁人、兩次推導一致", async () => {
    const db = createFakeFirestore({
      "events/e1/comments/c1": {
        authorUid: UID,
        authorName: "Alice",
        authorPhoto: "http://photo",
        body: "hello",
        deleted: false,
        likeCount: 3,
        recentLikers: [{ uid: BOB }],
      },
      "events/e1/comments/c2": {
        authorUid: UID,
        authorName: "Alice",
        authorPhoto: "http://photo",
        body: "official",
        identitySnapshot: {
          identityId: "secondary",
          displayName: "Official",
          avatarUrl: "http://official",
        },
      },
      "events/e1/comments/c3": {
        authorUid: UID,
        authorName: "Alice",
        authorPhoto: "http://photo",
        body: "deleted msg",
        deleted: true,
      },
      "events/e1/comments/c1/replies/r1": {
        authorUid: UID,
        authorName: "Alice",
        authorPhoto: "http://photo",
        body: "reply",
      },
      "events/e1/comments/cb": {
        authorUid: BOB,
        authorName: "Bob",
        authorPhoto: "http://bob",
        body: "bob's",
      },
      "events/e1/comments/cn": {
        authorUid: NEAR,
        authorName: "Near",
        authorPhoto: "http://near",
        body: "near's",
      },
    });
    const table = loadTable();
    const { call } = setupHandler(db, table, Date.now());

    const rA = await call("main.comments.author");
    expect(rA.done).toBe(true);
    const rB = await call("main.replies.author");
    expect(rB.done).toBe(true);

    const dump = db.dump();
    const touched = [
      "events/e1/comments/c1",
      "events/e1/comments/c2",
      "events/e1/comments/c3",
      "events/e1/comments/c1/replies/r1",
    ];
    for (const path of touched) {
      const d = dump[path];
      expect(d.authorUid).toMatch(/^anon_[0-9a-f]{32}$/);
      expect(d.authorName).toBe(DELETED_USER_DISPLAY_NAME);
      expect(d.authorPhoto).toBe("");
    }
    // 分身留言 identitySnapshot 換成 main
    expect(dump["events/e1/comments/c2"].identitySnapshot).toEqual({
      identityId: "main",
      displayName: DELETED_USER_DISPLAY_NAME,
      avatarUrl: "",
    });
    // 一般留言不加 identitySnapshot
    expect(dump["events/e1/comments/c1"].identitySnapshot).toBeUndefined();

    // 其他欄位保留
    expect(dump["events/e1/comments/c1"].body).toBe("hello");
    expect(dump["events/e1/comments/c1"].deleted).toBe(false);
    expect(dump["events/e1/comments/c1"].likeCount).toBe(3);
    expect(dump["events/e1/comments/c1"].recentLikers).toEqual([{ uid: BOB }]);
    expect(dump["events/e1/comments/c3"].deleted).toBe(true);

    // 旁人完全不動
    expect(dump["events/e1/comments/cb"].authorUid).toBe(BOB);
    expect(dump["events/e1/comments/cn"].authorUid).toBe(NEAR);

    // 不同文件不同匿名值
    expect(dump["events/e1/comments/c1"].authorUid).not.toBe(
      dump["events/e1/comments/c2"].authorUid
    );

    // 推導一致：直接驗算 c1
    const expectedC1 = deriveAnonymousId({
      seed: SEED,
      locationId: "main.comments.author",
      index: parseInt(
        hashFn(
          `fc-anon-idx-v2|${SEED.length}:${SEED}|events/e1/comments/c1`
        ).slice(0, 12),
        16
      ),
      hashFn,
    });
    expect(dump["events/e1/comments/c1"].authorUid).toBe(expectedC1);

    // 重跑：query 已找不到，done true
    const rA2 = await call("main.comments.author");
    expect(rA2.done).toBe(true);
    expect(db.dump()["events/e1/comments/c1"].authorUid).toBe(expectedC1);
  });

  test("2b. 匿名序號混入種子（§3.1796 第 2 題）：同案重跑相同、不同案不同", async () => {
    const SEED2 = "b".repeat(64);
    const path = "events/e1/comments/c1";
    // 序號本身就依種子而變，不是只對路徑雜湊
    expect(recordAnonIndex(SEED, path, hashFn)).toBe(recordAnonIndex(SEED, path, hashFn));
    expect(recordAnonIndex(SEED, path, hashFn)).not.toBe(recordAnonIndex(SEED2, path, hashFn));
    expect(recordAnonIndex(SEED, path, hashFn)).not.toBe(
      parseInt(hashFn("fc-anon-idx-v1|" + path).slice(0, 12), 16)
    );
    const idx = recordAnonIndex(SEED, path, hashFn);
    expect(Number.isSafeInteger(idx)).toBe(true);
    expect(idx).toBeLessThan(2 ** 48);

    async function runCase(seed) {
      const db = createFakeFirestore({
        [path]: { authorUid: UID, authorName: "Alice", body: "x" },
      });
      const { call } = setupHandler(db, loadTable(), Date.now());
      const r = await call("main.comments.author", { seed });
      expect(r.done).toBe(true);
      return db.dump()[path].authorUid;
    }
    const a1 = await runCase(SEED);
    const a2 = await runCase(SEED);
    const b1 = await runCase(SEED2);
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b1);
  });

  test("3. deleted-by 只改 deletedByUid", async () => {
    const db = createFakeFirestore({
      "events/e1/comments/c1": {
        authorUid: BOB,
        deletedByUid: UID,
        body: "text",
      },
    });
    const table = loadTable();
    const { call } = setupHandler(db, table, Date.now());
    const r = await call("main.comments.deleted-by");
    expect(r.done).toBe(true);
    const d = db.dump()["events/e1/comments/c1"];
    expect(d.deletedByUid).toMatch(/^anon_[0-9a-f]{32}$/);
    expect(d.authorUid).toBe(BOB);
    expect(d.body).toBe("text");
  });

  test("4. management 兩欄都換、寫 1 次", async () => {
    const db = createFakeFirestore({
      "events/e1/management/m1": {
        createdByUid: UID,
        rebuiltByUid: UID,
        note: "x",
      },
    });
    const table = loadTable();
    const { call } = setupHandler(db, table, Date.now());
    const r = await call("main.events.management");
    expect(r.done).toBe(true);
    expect(r.writes).toBe(1);
    const d = db.dump()["events/e1/management/m1"];
    expect(d.createdByUid).toMatch(/^anon_[0-9a-f]{32}$/);
    expect(d.createdByUid).toBe(d.rebuiltByUid);
    expect(d.note).toBe("x");
  });

  test("5. course-owner：陣列位置與順序不變、displacedBy 一併換", async () => {
    const db = createFakeFirestore({
      "events/e1/registrations/r1": {
        courseOwnerUids: [UID, BOB, UID],
        coursePriorityDisplacedBy: UID,
      },
    });
    const table = loadTable();
    const { call } = setupHandler(db, table, Date.now());
    const r = await call("main.registrations.course-owner");
    expect(r.done).toBe(true);
    const d = db.dump()["events/e1/registrations/r1"];
    expect(d.courseOwnerUids.length).toBe(3);
    expect(d.courseOwnerUids[1]).toBe(BOB);
    expect(d.courseOwnerUids[0]).toMatch(/^anon_[0-9a-f]{32}$/);
    expect(d.courseOwnerUids[0]).toBe(d.courseOwnerUids[2]);
    expect(d.coursePriorityDisplacedBy).toBe(d.courseOwnerUids[0]);
  });

  test("6. team-reservations 與 summaries：先摘要再子文件", async () => {
    const db = createFakeFirestore({
      "events/e1": {
        teamReservationSummaries: [
          { updatedByUid: UID, updatedByName: "Alice", note: "n1" },
          { updatedByUid: BOB, updatedByName: "Bob", note: "n2" },
        ],
      },
      "events/e1/teamReservations/t1": {
        updatedByUid: UID,
        updatedByName: "Alice",
      },
    });
    const table = loadTable();
    const { call } = setupHandler(db, table, Date.now());

    const r1 = await call("main.events.team-reservation-summaries");
    expect(r1.done).toBe(true);
    const ev = db.dump()["events/e1"];
    expect(ev.teamReservationSummaries[0].updatedByUid).toMatch(
      /^anon_[0-9a-f]{32}$/
    );
    expect(ev.teamReservationSummaries[0].updatedByName).toBe(
      DELETED_USER_DISPLAY_NAME
    );
    expect(ev.teamReservationSummaries[0].note).toBe("n1");
    expect(ev.teamReservationSummaries[1].updatedByUid).toBe(BOB);
    expect(ev.teamReservationSummaries[1].updatedByName).toBe("Bob");
    // 子文件尚未被改
    expect(
      db.dump()["events/e1/teamReservations/t1"].updatedByUid
    ).toBe(UID);

    const r2 = await call("main.events.team-reservations");
    expect(r2.done).toBe(true);
    const child = db.dump()["events/e1/teamReservations/t1"];
    expect(child.updatedByUid).toMatch(/^anon_[0-9a-f]{32}$/);
    expect(child.updatedByName).toBe(DELETED_USER_DISPLAY_NAME);
  });

  describe("7. delegates（classifyEventTiming 判定）", () => {
    const DATE = "2026/12/10 10:00~12:00";
    // 台灣 10:00-12:00 = UTC 02:00-04:00
    const END_UTC = Date.UTC(2026, 11, 10, 4, 0, 0);

    test("7a. 已結束 → 匿名、名字 P、人數不變", async () => {
      const nowMs = END_UTC + 8 * 60 * 60 * 1000;
      const db = createFakeFirestore({
        "events/e1": {
          id: "e1-public",
          date: DATE,
          status: "ended",
          delegateUids: [UID, BOB],
          delegates: [
            { uid: UID, name: "Alice" },
            { uid: BOB, name: "Bob" },
          ],
        },
      });
      const table = loadTable();
      const { call } = setupHandler(db, table, nowMs);
      const r = await call("main.events.delegates");
      expect(r.done).toBe(true);
      const d = db.dump()["events/e1"];
      const expected = deriveEventScopedAnonymousId({
        seed: SEED,
        eventId: "e1-public",
        hashFn,
      });
      expect(d.delegateUids[0]).toBe(expected);
      expect(d.delegateUids[1]).toBe(BOB);
      expect(d.delegates[0].uid).toBe(expected);
      expect(d.delegates[0].name).toBe(DELETED_USER_DISPLAY_NAME);
      expect(d.delegates[1].uid).toBe(BOB);
      expect(d.delegates[1].name).toBe("Bob");
      expect(d.delegates.length).toBe(2);
      expect(d.delegateUids.length).toBe(2);
    });

    test("7b. 未開始 → 兩欄都移除本人、bob 留著", async () => {
      const nowMs = Date.UTC(2026, 11, 1, 0, 0, 0);
      const db = createFakeFirestore({
        "events/e1": {
          id: "e1-public",
          date: DATE,
          status: "ongoing",
          delegateUids: [UID, BOB],
          delegates: [
            { uid: UID, name: "Alice" },
            { uid: BOB, name: "Bob" },
          ],
        },
      });
      const table = loadTable();
      const { call } = setupHandler(db, table, nowMs);
      const r = await call("main.events.delegates");
      expect(r.done).toBe(true);
      const d = db.dump()["events/e1"];
      expect(d.delegateUids).toEqual([BOB]);
      expect(d.delegates).toEqual([{ uid: BOB, name: "Bob" }]);
    });

    test("7c. 進行中 → wait、done false、scanCursor null", async () => {
      const nowMs = Date.UTC(2026, 11, 10, 3, 0, 0);
      const db = createFakeFirestore({
        "events/e1": {
          id: "e1-public",
          date: DATE,
          status: "ongoing",
          delegateUids: [UID],
          delegates: [{ uid: UID, name: "Alice" }],
        },
      });
      const table = loadTable();
      const { call } = setupHandler(db, table, nowMs);
      const r = await call("main.events.delegates");
      expect(r.done).toBe(false);
      expect(r.scanCursor).toBeNull();
      expect(db.dump()["events/e1"].delegateUids).toEqual([UID]);
    });

    test("7d. 進行中且已過結束 7 天 → manual", async () => {
      const nowMs = END_UTC + IN_PROGRESS_MANUAL_MS + 1000;
      const db = createFakeFirestore({
        "events/e1": {
          id: "e1-public",
          date: DATE,
          status: "ongoing",
          delegateUids: [UID],
          delegates: [{ uid: UID }],
        },
      });
      const table = loadTable();
      const { call } = setupHandler(db, table, nowMs);
      await expect(call("main.events.delegates")).rejects.toMatchObject({
        code: "event_in_progress_overdue",
      });
    });

    test("7e. 日期壞掉且非終止 → unparsable", async () => {
      const nowMs = Date.UTC(2026, 11, 10, 3, 0, 0);
      const db = createFakeFirestore({
        "events/e1": {
          id: "e1-public",
          date: "not a date",
          status: "ongoing",
          delegateUids: [UID],
          delegates: [{ uid: UID }],
        },
      });
      const table = loadTable();
      const { call } = setupHandler(db, table, nowMs);
      await expect(call("main.events.delegates")).rejects.toMatchObject({
        code: "event_date_unparsable",
      });
    });

    test("7f. 同輪：未開始改、進行中 wait、回 done false", async () => {
      const nowMs = Date.UTC(2026, 11, 10, 3, 0, 0);
      const db = createFakeFirestore({
        "events/e1": {
          id: "e1",
          date: DATE,
          status: "ongoing",
          delegateUids: [UID],
          delegates: [{ uid: UID, name: "Alice" }],
        },
        "events/e2": {
          id: "e2",
          date: "2026/12/15 10:00~12:00",
          status: "ongoing",
          delegateUids: [UID, BOB],
          delegates: [
            { uid: UID, name: "Alice" },
            { uid: BOB, name: "Bob" },
          ],
        },
      });
      const table = loadTable();
      const { call } = setupHandler(db, table, nowMs);
      const r = await call("main.events.delegates");
      expect(r.done).toBe(false);
      const d2 = db.dump()["events/e2"];
      expect(d2.delegateUids).toEqual([BOB]);
      expect(d2.delegates).toEqual([{ uid: BOB, name: "Bob" }]);
      // e1 未被改
      expect(db.dump()["events/e1"].delegateUids).toEqual([UID]);
    });
  });

  test("8. blocked 濾掉本人", async () => {
    const db = createFakeFirestore({
      "events/e1": {
        blockedUids: [UID, BOB, UID],
      },
    });
    const table = loadTable();
    const { call } = setupHandler(db, table, Date.now());
    const r = await call("main.events.blocked");
    expect(r.done).toBe(true);
    expect(db.dump()["events/e1"].blockedUids).toEqual([BOB]);
  });

  test("9. recent-likers 過濾本人，likeCount 不動、按讚文件仍在", async () => {
    const db = createFakeFirestore({
      "events/e1/comments/c1": {
        recentLikers: [
          { uid: UID, name: "Alice" },
          { uid: BOB, name: "Bob" },
        ],
        likeCount: 2,
      },
      ["events/e1/comments/c1/likes/" + UID]: { uid: UID },
    });
    const table = loadTable();
    const { call } = setupHandler(db, table, Date.now());
    const r = await call("main.comments.recent-likers");
    expect(r.done).toBe(true);
    const dump = db.dump();
    expect(dump["events/e1/comments/c1"].recentLikers).toEqual([
      { uid: BOB, name: "Bob" },
    ]);
    expect(dump["events/e1/comments/c1"].likeCount).toBe(2);
    expect(dump["events/e1/comments/c1/likes/" + UID]).toBeDefined();
  });

  test("10. 分頁：12 份、maxReads 5、每輪 reads 非負整數", async () => {
    const initial = {};
    for (let i = 0; i < 12; i += 1) {
      const id = "c" + String(i).padStart(2, "0");
      initial["events/e1/comments/" + id] = {
        authorUid: UID,
        authorName: "Alice",
        authorPhoto: "",
        body: "text " + i,
      };
    }
    const db = createFakeFirestore(initial);
    const table = loadTable();
    const { call } = setupHandler(db, table, Date.now());

    let cursor = null;
    let first = null;
    for (let i = 0; i < 20; i += 1) {
      const r = await call("main.comments.author", {
        scanCursor: cursor,
        limits: { maxReads: 5, maxWrites: 400 },
      });
      expect(Number.isInteger(r.reads)).toBe(true);
      expect(r.reads).toBeGreaterThanOrEqual(0);
      if (i === 0) {
        first = r;
        expect(r.done).toBe(false);
        expect(r.scanCursor).not.toBeNull();
      }
      if (r.done) break;
      cursor = r.scanCursor;
    }
    expect(first).not.toBeNull();

    const dump = db.dump();
    for (let i = 0; i < 12; i += 1) {
      const id = "c" + String(i).padStart(2, "0");
      expect(dump["events/e1/comments/" + id].authorUid).toMatch(
        /^anon_[0-9a-f]{32}$/
      );
    }
  });

  test("11. 寫入上限 2：第一次寫 2 次即停、接續跑完", async () => {
    const initial = {};
    for (let i = 0; i < 5; i += 1) {
      initial["events/e1/comments/c" + i] = {
        authorUid: UID,
        authorName: "Alice",
        authorPhoto: "",
      };
    }
    const db = createFakeFirestore(initial);
    const table = loadTable();
    const { call } = setupHandler(db, table, Date.now());

    const r1 = await call("main.comments.author", {
      limits: { maxReads: 1000, maxWrites: 2 },
    });
    expect(r1.done).toBe(false);
    expect(r1.writes).toBe(2);

    let cursor = r1.scanCursor;
    for (let i = 0; i < 20; i += 1) {
      const r = await call("main.comments.author", {
        scanCursor: cursor,
        limits: { maxReads: 1000, maxWrites: 400 },
      });
      if (r.done) break;
      cursor = r.scanCursor;
    }

    const dump = db.dump();
    for (let i = 0; i < 5; i += 1) {
      expect(dump["events/e1/comments/c" + i].authorUid).toMatch(
        /^anon_[0-9a-f]{32}$/
      );
    }
  });

  test("12. 時間預算：離截止未達 reserve → 不查詢、原樣回傳游標", async () => {
    const deadlineMs = 5000000;
    const nowMs = deadlineMs - REF_PAGE_RESERVE_MS;
    const db = createFakeFirestore({
      "events/e1/comments/c1": {
        authorUid: UID,
        authorName: "Alice",
        authorPhoto: "",
      },
    });
    const table = loadTable();
    const { call } = setupHandler(db, table, nowMs);
    const inputCursor = { v: 1, q: 0, after: null, waited: false };
    const r = await call("main.comments.author", {
      scanCursor: inputCursor,
      deadlineMs,
    });
    expect(r.done).toBe(false);
    expect(r.reads).toBe(0);
    expect(r.scanCursor).toEqual(inputCursor);
  });


  test("13. 錯誤碼：未知位置、uid 含斜線、seed 缺、交易失敗不洩漏 uid", async () => {
    const db = createFakeFirestore({
      "events/e1/comments/c1": { authorUid: UID, authorName: "Alice", body: "hi" },
    });
    const table = loadTable();
    const { call } = setupHandler(db, table, Date.now());
    await expect(call("main.likes")).rejects.toMatchObject({ code: "not_ref_location" });
    await expect(call("main.comments.author", { uid: "a/b" })).rejects.toMatchObject({ code: "invalid_uid" });
    await expect(call("main.comments.author", { seed: null })).rejects.toMatchObject({ code: "seed_missing" });
    db.failNext("runTransaction", "boom_" + UID);
    let caught = null;
    try {
      await call("main.comments.author");
    } catch (error) {
      caught = error;
    }
    expect(caught).not.toBeNull();
    expect(caught.code).toBe("internal");
    expect(caught.message).not.toContain(UID);
    expect(JSON.stringify(caught)).not.toContain(UID);
    expect(String(caught.code)).not.toContain(UID);
  });

  test("14. transform 純函式：不含本人回 skip，且不修改傳入物件", () => {
    const deepFreeze = (value) => {
      if (value && typeof value === "object") {
        Object.values(value).forEach(deepFreeze);
        Object.freeze(value);
      }
      return value;
    };
    const env = {
      uid: UID,
      P: DELETED_USER_DISPLAY_NAME,
      anonRecord: () => "anon_" + "1".repeat(32),
      anonEvent: () => "anon_" + "2".repeat(32),
      nowMs: Date.UTC(2026, 11, 20),
      DELETE: {},
      commentMode: "keep",
    };
    const others = deepFreeze({
      createdByUid: BOB, rebuiltByUid: NEAR, courseOwnerUids: [BOB, NEAR], updatedByUid: BOB,
      teamReservationSummaries: [{ updatedByUid: BOB }], authorUid: NEAR, deletedByUid: BOB,
      delegateUids: [BOB], delegates: [{ uid: NEAR, name: "x" }], status: "ended", date: "2026/12/10 10:00~12:00",
      blockedUids: [BOB, NEAR], recentLikers: [{ uid: NEAR }],
    });
    for (const fn of [transformManagement, transformCourseOwner, transformTeamReservation, transformReservationSummaries,
      transformCommentAuthor, transformDeletedBy, transformEventDelegates, transformEventBlocked, transformRecentLikers]) {
      expect(fn(others, env)).toEqual({ skip: true });
    }
    const mine = deepFreeze({
      createdByUid: UID, courseOwnerUids: [UID], updatedByUid: UID, updatedByName: "A",
      teamReservationSummaries: [{ updatedByUid: UID, updatedByName: "A" }], authorUid: UID, identitySnapshot: { identityId: "secondary" },
      deletedByUid: UID, delegateUids: [UID], delegates: [{ uid: UID, name: "A" }], status: "ended", date: "2026/12/10 10:00~12:00",
      blockedUids: [UID], recentLikers: [{ uid: UID }],
    });
    for (const fn of [transformManagement, transformCourseOwner, transformTeamReservation, transformReservationSummaries,
      transformCommentAuthor, transformDeletedBy, transformEventDelegates, transformEventBlocked, transformRecentLikers]) {
      expect(fn(mine, env).patch).toBeDefined();
    }
    expect(transformCommentAuthor(mine, env).patch.identitySnapshot).toEqual({
      identityId: "main", displayName: DELETED_USER_DISPLAY_NAME, avatarUrl: "",
    });
  });

  test("15. 假 DB：collectionGroup＋documentId 依完整路徑排序與 startAfter；collection 來源依文件 id", async () => {
    const db = createFakeFirestore({
      "b/y/comments/a": { k: 1 },
      "a/x/comments/z": { k: 1 },
      "events/e2": { k: 1 },
      "events/e1": { k: 1 },
    });
    const g = await db.collectionGroup("comments").orderBy(FieldPath.documentId()).get();
    expect(g.docs.map((d) => d.ref.path)).toEqual(["a/x/comments/z", "b/y/comments/a"]);
    const g2 = await db.collectionGroup("comments").orderBy(FieldPath.documentId()).startAfter("a/x/comments/z").get();
    expect(g2.docs.map((d) => d.ref.path)).toEqual(["b/y/comments/a"]);
    const c = await db.collection("events").orderBy(FieldPath.documentId()).startAfter("e1").get();
    expect(c.docs.map((d) => d.ref.path)).toEqual(["events/e2"]);
  });

  test("16. 單一集合來源分頁（events.blocked）：游標用文件 id，多輪跑完不漏", async () => {
    const init = {};
    for (let i = 0; i < 7; i += 1) init[`events/e${i}`] = { blockedUids: [UID, BOB] };
    init["events/z9"] = { blockedUids: [BOB] };
    const db = createFakeFirestore(init);
    const table = loadTable();
    const { call } = setupHandler(db, table, Date.now());
    let cursor = null;
    let result;
    let rounds = 0;
    do {
      result = await call("main.events.blocked", { scanCursor: cursor, limits: { maxReads: 4, maxWrites: 400 } });
      cursor = result.scanCursor === undefined ? null : result.scanCursor;
      if (!result.done && cursor) expect(cursor.after).not.toContain("/");
      rounds += 1;
    } while (!result.done && rounds < 30);
    expect(result.done).toBe(true);
    const dump = db.dump();
    for (let i = 0; i < 7; i += 1) expect(dump[`events/e${i}`].blockedUids).toEqual([BOB]);
    expect(dump["events/z9"].blockedUids).toEqual([BOB]);
  });
});

describe("留言清空（commentMode，顧問 §3.2228、§3.2231）", () => {
  const COMMENT_PATH = "events/e1/comments/c1";
  const REPLY_PATH = "events/e1/comments/cb/replies/r1";

  function seedDb() {
    const mine = { authorUid: UID, authorName: "Alice", authorPhoto: "http://a" };
    return createFakeFirestore({
      [COMMENT_PATH]: { ...mine, body: "我的電話 0900", likeCount: 3, replyCount: 1, recentLikers: [{ uid: BOB }], deleted: false, createdAt: 11 },
      "events/e1/comments/c-del": { ...mine, body: "殘留內文", deleted: true },
      "events/e1/comments/c-hidden": { ...mine, body: "被隱藏的內文", hidden: true },
      "events/e1/comments/cb": { authorUid: BOB, authorName: "Bob", authorPhoto: "http://b", body: "Bob 的留言", replyCount: 1 },
      [REPLY_PATH]: { ...mine, body: "我的回覆", likeCount: 1 },
      "events/e1/comments/c1/replies/rb": { authorUid: BOB, authorName: "Bob", authorPhoto: "", body: "別人的回覆" },
      "events/e1/comments/c1/likes/x": { uid: BOB },
    });
  }

  async function runBoth(call, commentMode) {
    await call("main.comments.author", { commentMode });
    await call("main.replies.author", { commentMode });
  }

  test("clear：內文與作者同一次寫入；已刪除、被隱藏的也清；別人的東西不動", async () => {
    const db = seedDb();
    const before = db.dump();
    const writes = [];
    const run = db.runTransaction.bind(db);
    db.runTransaction = (fn) => run((tx) => fn({
      ...tx,
      update: (ref, data) => { writes.push({ path: ref.path, keys: Object.keys(data).sort() }); tx.update(ref, data); },
    }));
    const { call } = setupHandler(db, loadTable(), Date.now());
    await runBoth(call, "clear");
    const after = db.dump();
    for (const path of [COMMENT_PATH, "events/e1/comments/c-del", "events/e1/comments/c-hidden", REPLY_PATH]) {
      expect(after[path].body).toBe(path === REPLY_PATH ? "回覆已刪除" : "留言已刪除");
      expect(after[path].authorUid).toMatch(/^anon_[0-9a-f]{32}$/);
      const mine = writes.filter((w) => w.path === path);
      expect(mine).toHaveLength(1);
      expect(mine[0].keys).toEqual(["authorName", "authorPhoto", "authorUid", "body"]);
    }
    const { authorUid, authorName, authorPhoto, body, ...rest } = after[COMMENT_PATH];
    const { authorUid: u0, authorName: n0, authorPhoto: p0, body: b0, ...rest0 } = before[COMMENT_PATH];
    expect(rest).toEqual(rest0);
    expect(after["events/e1/comments/c-del"].deleted).toBe(true);
    expect(after["events/e1/comments/c-hidden"].hidden).toBe(true);
    for (const path of ["events/e1/comments/cb", "events/e1/comments/c1/replies/rb", "events/e1/comments/c1/likes/x"]) {
      expect(after[path]).toEqual(before[path]);
    }
  });

  test("keep：只改作者欄位，內文原樣", async () => {
    const db = seedDb();
    const before = db.dump();
    const { call } = setupHandler(db, loadTable(), Date.now());
    await runBoth(call, "keep");
    const after = db.dump();
    for (const path of Object.keys(before)) {
      expect(after[path].body).toBe(before[path].body);
    }
    expect(after[COMMENT_PATH].authorUid).toMatch(/^anon_/);
  });

  test("commentMode 缺少或值不對：丟固定代碼轉人工，作者與內文都不寫", async () => {
    for (const commentMode of [undefined, null, "", "Clear", "delete", true]) {
      for (const id of ["main.comments.author", "main.replies.author"]) {
        const db = seedDb();
        const before = db.dump();
        const { call } = setupHandler(db, loadTable(), Date.now());
        await expect(call(id, { commentMode })).rejects.toMatchObject({ code: "comment_mode_invalid" });
        expect(db.dump()).toEqual(before);
      }
    }
  });

  test("中途停下再接續：同一個模式，結果一致（不重寫已處理的文件）", async () => {
    {
      const db = seedDb();
      const { call } = setupHandler(db, loadTable(), Date.now());
      const first = await call("main.comments.author", { commentMode: "clear", limits: { maxReads: 300, maxWrites: 1 } });
      expect(first.done).toBe(false);
      const half = db.dump();
      let cursor = first.scanCursor;
      for (let i = 0; i < 10; i += 1) {
        const r = await call("main.comments.author", { commentMode: "clear", scanCursor: cursor });
        if (r.done) break;
        cursor = r.scanCursor;
      }
      const after = db.dump();
      // 依路徑排序第一份是 c-del：第一輪就寫完，接續時不可再動
      expect(half["events/e1/comments/c-del"].body).toBe("留言已刪除");
      expect(half[COMMENT_PATH].body).toBe("我的電話 0900");
      expect(after["events/e1/comments/c-del"]).toEqual(half["events/e1/comments/c-del"]);
      for (const path of [COMMENT_PATH, "events/e1/comments/c-del", "events/e1/comments/c-hidden"]) {
        expect(after[path].body).toBe("留言已刪除");
      }
    }
  });

  test("純函式：回覆與留言用不同的固定字", () => {
    const env = { uid: UID, P: DELETED_USER_DISPLAY_NAME, anonRecord: () => "anon_x", commentMode: "clear" };
    expect(transformCommentAuthor({ authorUid: UID, body: "a" }, env).patch.body).toBe("留言已刪除");
    expect(transformReplyAuthor({ authorUid: UID, body: "a" }, env).patch.body).toBe("回覆已刪除");
    expect(transformReplyAuthor({ authorUid: BOB, body: "a" }, env)).toEqual({ skip: true });
  });
});
