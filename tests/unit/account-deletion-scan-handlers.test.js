"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const {
  createFakeFirestore,
  FieldValue,
  FieldPath,
} = require("./account-deletion-fake-db");

const scan = require("../../functions/account-deletion-scan-handlers");
const { DELETED_USER_DISPLAY_NAME } = require("../../functions/account-deletion-deidentify");

const UID = "U_TEST_alice001";
const BOB = "U_TEST_bob00002";
const NEAR = "U_TEST_alice0012";
const SEED = "a".repeat(64);

function sha256Hex(text) {
  return crypto.createHash("sha256").update(String(text)).digest("hex");
}

function makeHandler(db, now = () => 0) {
  return scan.createScanLocationHandler({
    db,
    FieldPath,
    FieldValue,
    now,
    hashFn: sha256Hex,
  });
}

function baseCtx(locationId, overrides = {}) {
  return {
    uid: UID,
    caseId: "case-1",
    seed: SEED,
    step: "step",
    locationId,
    entry: null,
    scanCursor: null,
    limits: { maxReads: 300, maxWrites: 400 },
    deadlineMs: 1000000,
    ...overrides,
  };
}

function extractEntries(mod) {
  if (!mod) return null;
  if (Array.isArray(mod)) return mod;
  if (Array.isArray(mod.entries)) return mod.entries;
  if (mod.table && Array.isArray(mod.table.entries)) return mod.table.entries;
  if (mod.LOCATION_TABLE && Array.isArray(mod.LOCATION_TABLE.entries)) {
    return mod.LOCATION_TABLE.entries;
  }
  if (mod.default) return extractEntries(mod.default);
  for (const key of Object.keys(mod)) {
    const value = mod[key];
    if (
      Array.isArray(value) &&
      value.length > 0 &&
      value[0] &&
      typeof value[0] === "object" &&
      "id" in value[0] &&
      "query" in value[0]
    ) {
      return value;
    }
    if (
      value &&
      typeof value === "object" &&
      Array.isArray(value.entries)
    ) {
      return value.entries;
    }
  }
  return null;
}

function loadLocationTable() {
  const functionsDir = path.resolve(__dirname, "../../functions");
  const candidates = [
    "account-deletion-locations.json",
    "account-deletion-locations.js",
    "account-deletion-location-table.json",
    "account-deletion-location-table.js",
    "account-deletion-table.json",
    "account-deletion-table.js",
    "account-deletion-entries.json",
    "account-deletion-entries.js",
    "account-deletion-location-entries.json",
    "account-deletion-location-entries.js",
  ];

  for (const name of candidates) {
    const full = path.join(functionsDir, name);
    if (!fs.existsSync(full)) continue;
    try {
      const mod = require(full);
      const entries = extractEntries(mod);
      if (entries) return entries;
    } catch (_) {
      // 嘗試下一個候選
    }
  }

  for (const name of fs.readdirSync(functionsDir)) {
    if (!/\.(js|json)$/.test(name)) continue;
    if (!/(location|table|entries)/i.test(name)) continue;
    const full = path.join(functionsDir, name);
    try {
      const mod = require(full);
      const entries = extractEntries(mod);
      if (entries) return entries;
    } catch (_) {
      // 嘗試下一個候選
    }
  }

  throw new Error("location table not found");
}

describe("account-deletion-scan-handlers", () => {
  test("1. 清單寫死且所有層級凍結", () => {
    const expected = [
      "main.events.blocked-log",
      "main.events.blocked-log-by",
      "main.kick-game-rankings",
      "main.messages.reactions",
      "main.ops-daily-stats",
      "main.ops-participant-days",
      "main.share-items",
      "main.shot-game-rankings",
      "main.social-graph.peer-avatars",
      "main.social-graph.peers",
      "main.teams.course-plans.agents",
      "main.teams.feed-comments",
      "main.teams.feed-field",
      "main.teams.feed-reactions",
      "main.teams.roster-snapshots",
      "main.tournaments.applications",
      "main.tournaments.entries-roster",
      "main.tournaments.entry-members",
    ];
    expect(Object.keys(scan.FULL_SCAN_LOCATIONS).sort()).toEqual(expected);

    expect(Object.isFrozen(scan.FULL_SCAN_LOCATIONS)).toBe(true);
    expect(Object.isFrozen(scan.NOT_FULL_SCAN_LOCATIONS)).toBe(true);
    expect(Object.isFrozen(scan.SCAN_TRANSFORMS)).toBe(true);

    for (const key of Object.keys(scan.FULL_SCAN_LOCATIONS)) {
      const def = scan.FULL_SCAN_LOCATIONS[key];
      expect(Object.isFrozen(def)).toBe(true);
      if (Array.isArray(def.path)) {
        expect(Object.isFrozen(def.path)).toBe(true);
      }
    }
  });

  test("2. 位置表對帳", () => {
    const entries = loadLocationTable();
    const entryIds = new Set(entries.map((entry) => entry.id));
    const scanIds = entries
      .filter((entry) => entry.query && entry.query.kind === "scan")
      .map((entry) => entry.id);

    const fullIds = Object.keys(scan.FULL_SCAN_LOCATIONS);
    const notIds = scan.NOT_FULL_SCAN_LOCATIONS.slice();

    for (const id of scanIds) {
      const inFull = fullIds.includes(id);
      const inNot = notIds.includes(id);
      expect(inFull !== inNot).toBe(true);
    }

    expect(fullIds).toContain("main.events.blocked-log-by");
    expect(fullIds).toContain("main.social-graph.peer-avatars");

    for (const id of fullIds.concat(notIds)) {
      expect(entryIds.has(id)).toBe(true);
    }
  });

  test("3. 時間餘裕釘住", () => {
    const phases = require("../../functions/account-deletion-phases");
    const execute = require("../../functions/account-deletion-execute");
    const tick = require("../../functions/account-deletion-tick");

    expect(scan.SCAN_PAGE_SIZE).toBe(300);
    expect(scan.SCAN_PAGE_RESERVE_MS).toBeLessThan(phases.PHASE_LIMITS.roundBudgetMs);
    expect(phases.PHASE_LIMITS.roundBudgetMs + phases.PHASE_LIMITS.minSafetyMarginMs)
      .toBeLessThanOrEqual(execute.EXEC_LEASE_MS);
    expect(phases.PHASE_LIMITS.roundBudgetMs + phases.PHASE_LIMITS.minSafetyMarginMs)
      .toBeLessThanOrEqual(tick.ACCOUNT_DELETION_TICK_OPTIONS.timeoutSeconds * 1000);
    expect(phases.PHASE_LIMITS.maxReadsPerLocationRound).toBe(300);
  });

  test("4. containsUidDeep 只做完全相等且有深度上限", () => {
    expect(scan.containsUidDeep(UID, UID)).toBe(true);
    expect(scan.containsUidDeep({ [UID]: 1 }, UID)).toBe(true);
    expect(scan.containsUidDeep({ a: { b: [UID] } }, UID)).toBe(true);
    expect(scan.containsUidDeep(NEAR, UID)).toBe(false);
    expect(scan.containsUidDeep(`xx${UID}`, UID)).toBe(false);
    expect(scan.containsUidDeep(123, UID)).toBe(false);

    let deep = UID;
    for (let i = 0; i < 25; i += 1) {
      deep = { x: deep };
    }
    expect(scan.containsUidDeep(deep, UID)).toBe(false);
  });

  test("5. roster-snapshots 與 rankings 刪除本人資料、保留別人與父文件", async () => {
    const db = createFakeFirestore({
      "sessions/s1/rosterSnapshots/a": { members: [UID] },
      "sessions/s1/rosterSnapshots/b": { members: [BOB] },
      "sessions/s1/rosterSnapshots/c": { members: [NEAR] },
      "shotGameRankings/m": { period: "m" },
      [`shotGameRankings/m/entries/${UID}`]: { score: 1 },
      [`shotGameRankings/m/entries/${BOB}`]: { score: 2 },
      "kickGameRankings/k": { period: "k" },
      [`kickGameRankings/k/entries/${UID}`]: { score: 3 },
      [`kickGameRankings/k/entries/${BOB}`]: { score: 4 },
    });

    const handler = makeHandler(db);

    const rosterResult = await handler(
      baseCtx("main.teams.roster-snapshots")
    );
    expect(rosterResult.done).toBe(true);

    let dump = db.dump();
    expect(dump["sessions/s1/rosterSnapshots/a"]).toBeUndefined();
    expect(dump["sessions/s1/rosterSnapshots/b"]).toEqual({ members: [BOB] });
    expect(dump["sessions/s1/rosterSnapshots/c"]).toEqual({ members: [NEAR] });

    const shotResult = await handler(baseCtx("main.shot-game-rankings"));
    expect(shotResult.done).toBe(true);

    dump = db.dump();
    expect(dump["shotGameRankings/m"]).toEqual({ period: "m" });
    expect(dump[`shotGameRankings/m/entries/${UID}`]).toBeUndefined();
    expect(dump[`shotGameRankings/m/entries/${BOB}`]).toEqual({ score: 2 });

    const kickResult = await handler(baseCtx("main.kick-game-rankings"));
    expect(kickResult.done).toBe(true);

    dump = db.dump();
    expect(dump["kickGameRankings/k"]).toEqual({ period: "k" });
    expect(dump[`kickGameRankings/k/entries/${UID}`]).toBeUndefined();
    expect(dump[`kickGameRankings/k/entries/${BOB}`]).toEqual({ score: 4 });
  });

  test("6. 分頁與游標", async () => {
    const initial = {};
    for (let i = 1; i <= 7; i += 1) {
      initial[`sessions/s1/rosterSnapshots/s${i}`] = {
        members: i === 2 || i === 6 ? [UID] : [BOB],
      };
    }

    const db = createFakeFirestore(initial);
    const handler = makeHandler(db);
    const limits = { maxReads: 3, maxWrites: 400 };

    const first = await handler(
      baseCtx("main.teams.roster-snapshots", { limits })
    );
    expect(first.done).toBe(false);
    expect(first.scanCursor.v).toBe(1);
    expect(typeof first.scanCursor.after).toBe("string");
    expect(first.scanCursor.after).toContain("/rosterSnapshots/");

    let result = first;
    let cursor = first.scanCursor;
    let guard = 0;
    while (!result.done && guard < 10) {
      result = await handler(
        baseCtx("main.teams.roster-snapshots", { limits, scanCursor: cursor })
      );
      cursor = result.scanCursor;
      guard += 1;
    }
    expect(result.done).toBe(true);

    const dump = db.dump();
    expect(dump["sessions/s1/rosterSnapshots/s2"]).toBeUndefined();
    expect(dump["sessions/s1/rosterSnapshots/s6"]).toBeUndefined();
    for (const i of [1, 3, 4, 5, 7]) {
      expect(dump[`sessions/s1/rosterSnapshots/s${i}`]).toBeDefined();
    }
  });

  test("7. 時間不足時不查詢、合法游標原樣回傳", async () => {
    const deadlineMs = 1000000;
    const db = createFakeFirestore({});
    const handler = makeHandler(
      db,
      () => deadlineMs - scan.SCAN_PAGE_RESERVE_MS
    );

    const cursor = { v: 1, after: "sessions/s1/rosterSnapshots/s1" };
    const result = await handler(
      baseCtx("main.teams.roster-snapshots", {
        scanCursor: cursor,
        deadlineMs,
      })
    );

    expect(result).toEqual({
      done: false,
      reads: 0,
      writes: 0,
      scanCursor: cursor,
    });
    expect(db.stats.reads).toBe(0);
  });

  test("8. 寫入上限時只刪到上限、游標停在已處理完的文件", async () => {
    const db = createFakeFirestore({
      "sessions/s1/rosterSnapshots/s1": { members: [UID] },
      "sessions/s1/rosterSnapshots/s2": { members: [UID] },
      "sessions/s1/rosterSnapshots/s3": { members: [UID] },
    });
    const handler = makeHandler(db);
    const limits = { maxReads: 300, maxWrites: 2 };

    const first = await handler(
      baseCtx("main.teams.roster-snapshots", { limits })
    );
    expect(first.done).toBe(false);
    expect(first.writes).toBe(2);
    expect(first.scanCursor).toEqual({
      v: 1,
      after: "sessions/s1/rosterSnapshots/s2",
    });

    let dump = db.dump();
    expect(dump["sessions/s1/rosterSnapshots/s1"]).toBeUndefined();
    expect(dump["sessions/s1/rosterSnapshots/s2"]).toBeUndefined();
    expect(dump["sessions/s1/rosterSnapshots/s3"]).toBeDefined();

    const second = await handler(
      baseCtx("main.teams.roster-snapshots", {
        limits,
        scanCursor: first.scanCursor,
      })
    );
    expect(second.done).toBe(true);

    dump = db.dump();
    expect(dump["sessions/s1/rosterSnapshots/s3"]).toBeUndefined();
  });

  test("9. blocked-log 移除本人處分、by 換匿名值且同文件同值", async () => {
    const e2 = { name: "no-alice" };
    const e3 = { name: "no-log" };
    const db = createFakeFirestore({
      "events/e1": {
        blockedUidsLog: [
          { uid: UID, by: BOB, action: "block", reason: "r1" },
          { uid: BOB, by: UID, action: "block", reason: "r2" },
          { uid: NEAR, by: UID },
        ],
      },
      "events/e2": e2,
      "events/e3": e3,
    });

    const handler = makeHandler(db);
    const result = await handler(baseCtx("main.events.blocked-log"));
    expect(result.done).toBe(true);

    const dump = db.dump();
    const list = dump["events/e1"].blockedUidsLog;
    expect(list).toHaveLength(2);
    expect(list[0].uid).toBe(BOB);
    expect(list[0].by).toMatch(/^anon_/);
    expect(list[0].reason).toBe("r2");
    expect(list[1].uid).toBe(NEAR);
    expect(list[1].by).toBe(list[0].by);
    expect(list[1].by).toMatch(/^anon_/);
    expect(dump["events/e2"]).toEqual(e2);
    expect(dump["events/e3"]).toEqual(e3);

    const readsBefore = db.stats.reads;
    const covered = await handler(baseCtx("main.events.blocked-log-by"));
    expect(covered).toEqual({ done: true, reads: 0, writes: 0 });
    expect(db.stats.reads).toBe(readsBefore);
  });

  test("10. feed-reactions 與 feed-comments 只處理 teams 路徑", async () => {
    const db = createFakeFirestore({
      "teams/t1/feed/p1": {
        reactions: { like: [UID, BOB], heart: [UID] },
        comments: [
          { id: "c1", uid: UID, name: "A", text: "x" },
          { id: "c2", uid: BOB, name: "B", text: "y" },
        ],
      },
      "shotGameRankings/m/feed/x": {
        reactions: { like: [UID] },
      },
    });

    const handler = makeHandler(db);

    const reactionsResult = await handler(
      baseCtx("main.teams.feed-reactions")
    );
    expect(reactionsResult.done).toBe(true);

    let dump = db.dump();
    expect(dump["teams/t1/feed/p1"].reactions).toEqual({
      like: [BOB],
      heart: [],
    });
    expect(dump["teams/t1/feed/p1"].comments[0].uid).toBe(UID);
    expect(dump["shotGameRankings/m/feed/x"]).toEqual({
      reactions: { like: [UID] },
    });

    const commentsResult = await handler(
      baseCtx("main.teams.feed-comments")
    );
    expect(commentsResult.done).toBe(true);

    dump = db.dump();
    const comments = dump["teams/t1/feed/p1"].comments;
    expect(comments[0].uid).toMatch(/^anon_/);
    expect(comments[0].name).toBe(DELETED_USER_DISPLAY_NAME);
    expect(comments[0].text).toBe("x");
    expect(comments[1]).toEqual({
      id: "c2",
      uid: BOB,
      name: "B",
      text: "y",
    });
    expect(dump["shotGameRankings/m/feed/x"]).toEqual({
      reactions: { like: [UID] },
    });
  });

  test("11. entries-roster 只處理 tournaments 路徑", async () => {
    const db = createFakeFirestore({
      "tournaments/x/entries/t1": {
        memberRoster: [
          { uid: UID, name: "A" },
          { uid: BOB, name: "B" },
        ],
      },
      [`shotGameRankings/m/entries/${UID}`]: { keep: true },
    });

    const handler = makeHandler(db);
    const result = await handler(
      baseCtx("main.tournaments.entries-roster")
    );
    expect(result.done).toBe(true);

    const dump = db.dump();
    expect(dump["tournaments/x/entries/t1"].memberRoster).toEqual([
      { uid: BOB, name: "B" },
    ]);
    expect(dump[`shotGameRankings/m/entries/${UID}`]).toEqual({ keep: true });
  });

  test("12. social-graph.peers 與 peer-avatars", async () => {
    const selfData = {
      entries: { [UID]: { f: true, fr: true } },
      marker: "keep",
    };
    const db = createFakeFirestore({
      [`socialGraph/${BOB}`]: {
        entries: {
          [UID]: { f: true, fr: true },
          [NEAR]: { f: true, fr: false },
        },
        pendingIn: { [UID]: {} },
        reqDay: { [UID]: "d" },
        counts: { following: 2, friends: 1 },
      },
      [`socialGraph/${UID}`]: selfData,
      [`socialGraph/${BOB}/meta/avatars`]: { [UID]: "u1", [NEAR]: "u2" },
      [`socialGraph/${UID}/meta/avatars`]: { [UID]: "self", [BOB]: "b" },
      "events/e1/meta/avatars": { [UID]: "e" },
    });

    const handler = makeHandler(db);
    const peersResult = await handler(
      baseCtx("main.social-graph.peers")
    );
    expect(peersResult.done).toBe(true);

    let dump = db.dump();
    const peerDoc = dump[`socialGraph/${BOB}`];
    expect(peerDoc.entries[UID]).toBeUndefined();
    expect(peerDoc.entries[NEAR]).toEqual({ f: true, fr: false });
    expect(peerDoc.pendingIn[UID]).toBeUndefined();
    expect(peerDoc.reqDay[UID]).toBeUndefined();
    expect(peerDoc.counts).toEqual({ following: 1, friends: 0 });
    expect(dump[`socialGraph/${UID}`]).toEqual(selfData);

    const avatarsResult = await handler(
      baseCtx("main.social-graph.peer-avatars")
    );
    expect(avatarsResult.done).toBe(true);

    dump = db.dump();
    expect(dump[`socialGraph/${BOB}/meta/avatars`]).toEqual({
      [NEAR]: "u2",
    });
    expect(dump[`socialGraph/${UID}/meta/avatars`]).toEqual({
      [UID]: "self",
      [BOB]: "b",
    });
    expect(dump["events/e1/meta/avatars"]).toEqual({ [UID]: "e" });
  });

  test("13. feed-field 未查到寫入者時轉人工；share-items 不讀不寫", async () => {
    const dbBad = createFakeFirestore({
      "teams/t1": { feed: [{ name: "A", uid: UID }] },
    });
    const handlerBad = makeHandler(dbBad);
    await expect(
      handlerBad(baseCtx("main.teams.feed-field"))
    ).rejects.toMatchObject({ code: "unverified_writer_rows" });
    expect(dbBad.dump()["teams/t1"]).toEqual({
      feed: [{ name: "A", uid: UID }],
    });

    const dbOk = createFakeFirestore({
      "teams/t1": { feed: [{ name: "A", uid: BOB }] },
    });
    const handlerOk = makeHandler(dbOk);
    const okResult = await handlerOk(baseCtx("main.teams.feed-field"));
    expect(okResult.done).toBe(true);

    const readsBefore = dbOk.stats.reads;
    const shareResult = await handlerOk(baseCtx("main.share-items"));
    expect(shareResult).toEqual({ done: true, reads: 0, writes: 0 });
    expect(dbOk.stats.reads).toBe(readsBefore);
  });

  test("14. 錯誤代碼與錯誤內容不洩漏 uid", async () => {
    expect(
      Object.values(scan.FULL_SCAN_LOCATIONS).every((d) => d.op !== "pending")
    ).toBe(true);
    for (const locationId of [
      "main.messages.reactions",
      "main.tournaments.entry-members",
      "main.ops-participant-days",
      "main.ops-daily-stats",
    ]) {
      expect(
        scan.canHandleScan({ db: "main", id: locationId })
      ).toBe(true);
    }

    const db = createFakeFirestore({});
    const handler = makeHandler(db);

    await expect(
      handler(baseCtx("main.likes"))
    ).rejects.toMatchObject({ code: "not_full_scan_location" });

    await expect(
      handler(baseCtx("main.teams.roster-snapshots", { uid: "U/1" }))
    ).rejects.toMatchObject({ code: "invalid_uid" });

    await expect(
      handler(baseCtx("main.events.blocked-log", { seed: null }))
    ).rejects.toMatchObject({ code: "seed_missing" });

    const error = await handler(
      baseCtx("main.teams.roster-snapshots", { uid: "U/1" })
    ).catch((e) => e);

    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe("invalid_uid");
    expect(error.message).toBe("scan handler failed");
    expect(error.message).not.toContain("U/1");
    expect(JSON.stringify(error)).not.toContain("U/1");
  });

  test("15. 不合法游標一律從頭掃", async () => {
    const badCursors = [{ after: 5 }, "x", { v: 2, after: "a" }];

    for (const cursor of badCursors) {
      const db = createFakeFirestore({
        "sessions/s1/rosterSnapshots/a": { members: [UID] },
      });
      const handler = makeHandler(db);
      const result = await handler(
        baseCtx("main.teams.roster-snapshots", { scanCursor: cursor })
      );
      expect(result.done).toBe(true);
      expect(db.dump()["sessions/s1/rosterSnapshots/a"]).toBeUndefined();
    }
  });

  test("16. 每個 transform 位置重跑冪等", async () => {
    const fixtures = [
      {
        locationId: "main.events.blocked-log",
        initial: {
          "events/e1": { blockedUidsLog: [{ uid: UID, by: BOB }] },
        },
      },
      {
        locationId: "main.teams.feed-reactions",
        initial: {
          "teams/t1/feed/p1": { reactions: { like: [UID] } },
        },
      },
      {
        locationId: "main.teams.feed-comments",
        initial: {
          "teams/t1/feed/p1": { comments: [{ uid: UID, text: "x" }] },
        },
      },
      {
        locationId: "main.tournaments.entries-roster",
        initial: {
          "tournaments/x/entries/t1": { memberRoster: [{ uid: UID }] },
        },
      },
      {
        locationId: "main.social-graph.peers",
        initial: {
          [`socialGraph/${BOB}`]: {
            entries: { [UID]: { f: true, fr: false } },
          },
        },
      },
      {
        locationId: "main.social-graph.peer-avatars",
        initial: {
          [`socialGraph/${BOB}/meta/avatars`]: { [UID]: "u1" },
        },
      },
      {
        locationId: "main.messages.reactions",
        initial: {
          [`users/${BOB}/pmThreads/c1/messages/m1`]: {
            reactions: { [UID]: "like" },
          },
        },
      },
      {
        locationId: "main.ops-participant-days",
        initial: {
          "opsParticipantDays/2026-01-01": {
            events: [{ docId: "e1", checkedInUids: [UID] }],
          },
        },
      },
      {
        locationId: "main.ops-daily-stats",
        initial: {
          "opsDailyStats/2026-01-01": {
            eventsBrief: [{ docId: "e1", creatorUid: UID, creator: "A" }],
          },
        },
      },
      {
        locationId: "main.tournaments.entry-members",
        initial: {
          "tournaments/t1": { ended: true },
          "tournaments/t1/entries/e1": {},
          [`tournaments/t1/entries/e1/members/${UID}`]: {
            uid: UID,
            name: "A",
          },
        },
      },
    ];

    for (const fixture of fixtures) {
      const db = createFakeFirestore(fixture.initial);
      const handler = makeHandler(db);

      const first = await handler(baseCtx(fixture.locationId));
      expect(first.done).toBe(true);

      const second = await handler(
        baseCtx(fixture.locationId, { scanCursor: null })
      );
      expect(second.done).toBe(true);
      expect(second.writes).toBe(0);
    }
  });

  test("17. messages.reactions 移除本人鍵值、不碰別處", async () => {
    const db = createFakeFirestore({
      [`users/${BOB}/pmThreads/c1/messages/m1`]: {
        reactions: { [UID]: "like", [BOB]: "heart" },
        fromUid: UID,
      },
      "pmGroups/g1/messages/m2": {
        reactions: { [UID]: "ok" },
      },
      [`users/${UID}/pmThreads/c1/messages/m1`]: {
        reactions: { [UID]: "like" },
      },
      "messages/x": {
        reactions: { [UID]: "like" },
      },
      [`users/${BOB}/pmThreads/c1/messages/m3`]: {
        reactions: { [NEAR]: "like" },
        toUid: UID,
      },
    });

    const handler = makeHandler(db);
    const txSpy = jest.spyOn(db, "runTransaction");
    const result = await handler(baseCtx("main.messages.reactions"));
    expect(result.done).toBe(true);

    const dump = db.dump();
    expect(dump[`users/${BOB}/pmThreads/c1/messages/m1`].reactions).toEqual({
      [BOB]: "heart",
    });
    expect(dump[`users/${BOB}/pmThreads/c1/messages/m1`].fromUid).toBe(UID);
    expect(dump["pmGroups/g1/messages/m2"].reactions).toEqual({});
    expect(dump[`users/${UID}/pmThreads/c1/messages/m1`].reactions).toEqual({
      [UID]: "like",
    });
    expect(dump["messages/x"].reactions).toEqual({ [UID]: "like" });
    expect(dump[`users/${BOB}/pmThreads/c1/messages/m3`].reactions).toEqual({
      [NEAR]: "like",
    });
    expect(txSpy).toHaveBeenCalledTimes(2);
  });

  test("17b. 交易重試：第一次嘗試要寫、重試時本人已不在，寫入數歸零不多計（第 ⑥ 批審查）", async () => {
    const path = "pmGroups/g1/messages/m2";
    const db = createFakeFirestore({
      [path]: { reactions: { [UID]: "ok", [BOB]: "like" } },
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
        batch.update(db.doc(path), { reactions: { [BOB]: "like" } });
        await batch.commit();
        return fn(tx);
      });
    const result = await makeHandler(db)(baseCtx("main.messages.reactions"));
    expect(result.done).toBe(true);
    expect(result.writes).toBe(0);
    expect(db.dump()[path].reactions).toEqual({ [BOB]: "like" });
  });

  test("18. entry-members 逐 parent 搬移 uid doc 到匿名 id", async () => {
    const db = createFakeFirestore({
      "tournaments/t1": { ended: true },
      "tournaments/t1/entries/e1": {},
      [`tournaments/t1/entries/e1/members/${UID}`]: {
        uid: UID,
        name: "A",
        note: "n",
        jerseyNumber: "7",
        position: "GK",
      },
      [`tournaments/t1/entries/e1/members/${BOB}`]: {
        uid: BOB,
        name: "B",
      },
      "teams/x/entries/e9": {},
      [`teams/x/entries/e9/members/${UID}`]: { uid: UID, name: "A" },
      [`pmGroups/g1/members/${UID}`]: { uid: UID, name: "A" },
    });

    const handler = makeHandler(db);
    const result = await handler(baseCtx("main.tournaments.entry-members"));
    expect(result.done).toBe(true);

    let dump = db.dump();
    expect(dump[`tournaments/t1/entries/e1/members/${UID}`]).toBeUndefined();
    expect(dump[`tournaments/t1/entries/e1/members/${BOB}`]).toEqual({
      uid: BOB,
      name: "B",
    });

    const anonKeys = Object.keys(dump).filter(
      (p) =>
        p.startsWith("tournaments/t1/entries/e1/members/") &&
        p !== `tournaments/t1/entries/e1/members/${BOB}`
    );
    expect(anonKeys).toHaveLength(1);
    const anonId = anonKeys[0].split("/").pop();
    expect(anonId).toMatch(/^anon_/);
    const movedDoc = dump[anonKeys[0]];
    expect(movedDoc.uid).toBe(anonId);
    expect(movedDoc.name).toBe(DELETED_USER_DISPLAY_NAME);
    expect(movedDoc).not.toHaveProperty("note");
    expect(movedDoc.jerseyNumber).toBe("7");
    expect(movedDoc.position).toBe("GK");
    expect(dump[`teams/x/entries/e9/members/${UID}`]).toEqual({
      uid: UID,
      name: "A",
    });
    expect(dump[`pmGroups/g1/members/${UID}`]).toEqual({
      uid: UID,
      name: "A",
    });

    const docCountAfter = Object.keys(dump).length;

    const second = await handler(
      baseCtx("main.tournaments.entry-members", { scanCursor: null })
    );
    expect(second.done).toBe(true);
    expect(second.writes).toBe(0);
    expect(Object.keys(db.dump()).length).toBe(docCountAfter);

    const dbNoSeed = createFakeFirestore({});
    const handlerNoSeed = makeHandler(dbNoSeed);
    await expect(
      handlerNoSeed(
        baseCtx("main.tournaments.entry-members", { seed: null })
      )
    ).rejects.toMatchObject({ code: "seed_missing" });
  });

  test("19. ops-participant-days 換掉 checkedInUids 內的本人", async () => {
    const db = createFakeFirestore({
      "opsParticipantDays/2026-01-01": {
        events: [
          { docId: "e1", checkedInUids: [BOB, UID] },
          { docId: "e2", checkedInUids: [UID, NEAR] },
          { docId: "e3", checkedInUids: [BOB] },
        ],
      },
      "opsParticipantDays/2026-01-02": {
        events: [{ docId: "e4", checkedInUids: [BOB] }],
      },
    });

    const handler = makeHandler(db);
    const result = await handler(baseCtx("main.ops-participant-days"));
    expect(result.done).toBe(true);

    let dump = db.dump();
    const events = dump["opsParticipantDays/2026-01-01"].events;
    expect(events).toHaveLength(3);
    expect(events[0].checkedInUids).toHaveLength(2);
    expect(events[1].checkedInUids).toHaveLength(2);
    expect(events[2].checkedInUids).toEqual([BOB]);
    const anonValue = events[0].checkedInUids[1];
    expect(anonValue).toMatch(/^anon_/);
    expect(events[0].checkedInUids[0]).toBe(BOB);
    expect(events[1].checkedInUids[0]).toBe(anonValue);
    expect(events[1].checkedInUids[1]).toBe(NEAR);
    expect(dump["opsParticipantDays/2026-01-02"]).toEqual({
      events: [{ docId: "e4", checkedInUids: [BOB] }],
    });

    const second = await handler(
      baseCtx("main.ops-participant-days", { scanCursor: null })
    );
    expect(second.done).toBe(true);
    expect(second.writes).toBe(0);
    dump = db.dump();
    expect(dump["opsParticipantDays/2026-01-01"].events[0]).toEqual({
      docId: "e1",
      checkedInUids: [BOB, anonValue],
    });
  });

  test("20. ops-daily-stats 換掉 creatorUid 與 creator", async () => {
    const db = createFakeFirestore({
      "opsDailyStats/2026-01-01": {
        eventsBrief: [
          {
            docId: "e1",
            creatorUid: UID,
            creator: "A",
            title: "t",
            confirmed: 3,
          },
          { docId: "e2", creatorUid: NEAR, creator: "N" },
        ],
      },
    });

    const handler = makeHandler(db);
    const result = await handler(baseCtx("main.ops-daily-stats"));
    expect(result.done).toBe(true);

    let dump = db.dump();
    const brief = dump["opsDailyStats/2026-01-01"].eventsBrief;
    expect(brief).toHaveLength(2);
    expect(brief[0].creatorUid).toMatch(/^anon_/);
    expect(brief[0].creator).toBe(DELETED_USER_DISPLAY_NAME);
    expect(brief[0].title).toBe("t");
    expect(brief[0].confirmed).toBe(3);
    expect(brief[1]).toEqual({ docId: "e2", creatorUid: NEAR, creator: "N" });

    const second = await handler(
      baseCtx("main.ops-daily-stats", { scanCursor: null })
    );
    expect(second.done).toBe(true);
    expect(second.writes).toBe(0);
    dump = db.dump();
    expect(dump["opsDailyStats/2026-01-01"].eventsBrief[0].creatorUid).toBe(
      brief[0].creatorUid
    );
  });

  test("20b. ops-daily-stats 匿名化保留營運新欄位", async () => {
    const extra = { region: "北部", slot: "wd.night", promoted: 1, waitLeft: 2, cancelBuckets: [1, 0, 0, 0] };
    const cohorts = { newcomer: { matured: 3, first: 2, second: 1 }, hostReturn: { matured: 1, again: 0 } };
    const db = createFakeFirestore({
      "opsDailyStats/2026-01-01": {
        ...cohorts,
        eventsBrief: [{ docId: "e1", creatorUid: UID, creator: "A", ...extra }],
      },
    });
    await makeHandler(db)(baseCtx("main.ops-daily-stats"));
    const saved = db.dump()["opsDailyStats/2026-01-01"];
    expect(saved.eventsBrief[0].creatorUid).toMatch(/^anon_/);
    expect(saved.eventsBrief[0]).toMatchObject(extra);
    expect(saved).toMatchObject(cohorts);
  });

  test("21. 每次回傳 reads 不超過 maxReads", async () => {
    const fixtures = [
      {
        locationId: "main.teams.roster-snapshots",
        build: () => {
          const initial = {};
          for (let i = 1; i <= 9; i += 1) {
            initial[`sessions/s1/rosterSnapshots/s${i}`] = {
              members: [UID],
            };
          }
          return initial;
        },
      },
      {
        locationId: "main.shot-game-rankings",
        build: () => {
          const initial = {};
          for (let i = 1; i <= 9; i += 1) {
            initial[`shotGameRankings/m${i}`] = { period: `m${i}` };
            initial[`shotGameRankings/m${i}/entries/${UID}`] = { score: i };
          }
          return initial;
        },
      },
      {
        locationId: "main.events.blocked-log",
        build: () => {
          const initial = {};
          for (let i = 1; i <= 9; i += 1) {
            initial[`events/e${i}`] = {
              blockedUidsLog: [{ uid: UID, by: NEAR }],
            };
          }
          return initial;
        },
      },
      {
        locationId: "main.tournaments.entry-members",
        build: () => {
          const initial = {};
          for (let i = 1; i <= 9; i += 1) {
            initial[`tournaments/t${i}`] = { ended: true };
            initial[`tournaments/t${i}/entries/e${i}`] = {};
            initial[`tournaments/t${i}/entries/e${i}/members/${UID}`] = {
              uid: UID,
              name: "A",
            };
          }
          return initial;
        },
      },
      {
        locationId: "main.teams.feed-field",
        build: () => {
          const initial = {};
          for (let i = 1; i <= 9; i += 1) {
            initial[`teams/t${i}`] = {
              feed: [{ uid: BOB, name: "B" }],
            };
          }
          return initial;
        },
      },
    ];

    for (const fixture of fixtures) {
      const db = createFakeFirestore(fixture.build());
      const handler = makeHandler(db);
      const limits = { maxReads: 7, maxWrites: 400 };

      let cursor = null;
      let result = null;
      let calls = 0;
      do {
        result = await handler(
          baseCtx(fixture.locationId, { limits, scanCursor: cursor })
        );
        expect(result.reads).toBeLessThanOrEqual(7);
        cursor = result.scanCursor;
        calls += 1;
      } while (!result.done && calls < 100);

      expect(result.done).toBe(true);

      const dump = db.dump();
      if (fixture.locationId === "main.teams.roster-snapshots") {
        for (let i = 1; i <= 9; i += 1) {
          expect(dump[`sessions/s1/rosterSnapshots/s${i}`]).toBeUndefined();
        }
      } else if (fixture.locationId === "main.shot-game-rankings") {
        for (let i = 1; i <= 9; i += 1) {
          expect(
            dump[`shotGameRankings/m${i}/entries/${UID}`]
          ).toBeUndefined();
        }
      } else if (fixture.locationId === "main.events.blocked-log") {
        for (let i = 1; i <= 9; i += 1) {
          expect(dump[`events/e${i}`].blockedUidsLog).toEqual([]);
        }
      } else if (fixture.locationId === "main.tournaments.entry-members") {
        for (let i = 1; i <= 9; i += 1) {
          expect(
            dump[`tournaments/t${i}/entries/e${i}/members/${UID}`]
          ).toBeUndefined();
        }
      } else if (fixture.locationId === "main.teams.feed-field") {
        for (let i = 1; i <= 9; i += 1) {
          expect(dump[`teams/t${i}`]).toBeDefined();
        }
      }
    }
  });

  test("22. entry-members 依賽事狀態分流：已結束匿名化、未結束移除", async () => {
    const db = createFakeFirestore({
      "tournaments/t1": { ended: true },
      "tournaments/t1/entries/e1": {},
      [`tournaments/t1/entries/e1/members/${UID}`]: {
        uid: UID,
        name: "A",
        note: "n",
        jerseyNumber: "7",
      },
      [`tournaments/t1/entries/e1/members/${BOB}`]: { uid: BOB, name: "B" },
      "tournaments/t2": { ended: false, matchDates: ["2099-01-01"] },
      "tournaments/t2/entries/e1": {},
      [`tournaments/t2/entries/e1/members/${UID}`]: {
        uid: UID,
        name: "A",
        note: "n",
        jerseyNumber: "7",
      },
      [`tournaments/t2/entries/e1/members/${BOB}`]: { uid: BOB, name: "B" },
    });

    const handler = makeHandler(db);
    const result = await handler(baseCtx("main.tournaments.entry-members"));
    expect(result.done).toBe(true);

    const dump = db.dump();

    // t1 已結束 → 匿名化搬移
    expect(dump[`tournaments/t1/entries/e1/members/${UID}`]).toBeUndefined();
    expect(dump[`tournaments/t1/entries/e1/members/${BOB}`]).toEqual({
      uid: BOB,
      name: "B",
    });
    const t1AnonKeys = Object.keys(dump).filter(
      (p) =>
        p.startsWith("tournaments/t1/entries/e1/members/") &&
        p !== `tournaments/t1/entries/e1/members/${BOB}`
    );
    expect(t1AnonKeys).toHaveLength(1);
    const t1AnonId = t1AnonKeys[0].split("/").pop();
    expect(t1AnonId).toMatch(/^anon_/);
    expect(dump[t1AnonKeys[0]].uid).toBe(t1AnonId);
    expect(dump[t1AnonKeys[0]].name).toBe(DELETED_USER_DISPLAY_NAME);
    expect(dump[t1AnonKeys[0]]).not.toHaveProperty("note");
    expect(dump[t1AnonKeys[0]].jerseyNumber).toBe("7");

    // t2 未結束 → 移除，不新增文件
    expect(dump[`tournaments/t2/entries/e1/members/${UID}`]).toBeUndefined();
    expect(dump[`tournaments/t2/entries/e1/members/${BOB}`]).toEqual({
      uid: BOB,
      name: "B",
    });
    const t2AnonKeys = Object.keys(dump).filter(
      (p) =>
        p.startsWith("tournaments/t2/entries/e1/members/") &&
        p !== `tournaments/t2/entries/e1/members/${BOB}`
    );
    expect(t2AnonKeys).toHaveLength(0);
  });

  test("23. entry-members matchDates 超過 24 小時當已結束匿名化", async () => {
    const nowMs = new Date("2020-01-03T00:00:00.000Z").getTime();
    const db = createFakeFirestore({
      "tournaments/t3": { matchDates: ["2020-01-01"] },
      "tournaments/t3/entries/e1": {},
      [`tournaments/t3/entries/e1/members/${UID}`]: {
        uid: UID,
        name: "A",
        note: "n",
        jerseyNumber: "9",
      },
    });

    const handler = makeHandler(db, () => nowMs);
    const result = await handler(
      baseCtx("main.tournaments.entry-members", { deadlineMs: nowMs + 1000000 })
    );
    expect(result.done).toBe(true);

    const dump = db.dump();
    expect(dump[`tournaments/t3/entries/e1/members/${UID}`]).toBeUndefined();
    const anonKeys = Object.keys(dump).filter((p) =>
      p.startsWith("tournaments/t3/entries/e1/members/")
    );
    expect(anonKeys).toHaveLength(1);
    const anonId = anonKeys[0].split("/").pop();
    expect(anonId).toMatch(/^anon_/);
    expect(dump[anonKeys[0]].uid).toBe(anonId);
    expect(dump[anonKeys[0]].name).toBe(DELETED_USER_DISPLAY_NAME);
    expect(dump[anonKeys[0]]).not.toHaveProperty("note");
    expect(dump[anonKeys[0]].jerseyNumber).toBe("9");
  });

  test("24. entry-members 賽事文件不存在當未結束移除", async () => {
    const db = createFakeFirestore({
      "tournaments/t4/entries/e1": {},
      [`tournaments/t4/entries/e1/members/${UID}`]: {
        uid: UID,
        name: "A",
        note: "n",
      },
      [`tournaments/t4/entries/e1/members/${BOB}`]: { uid: BOB, name: "B" },
    });

    const handler = makeHandler(db);
    const result = await handler(baseCtx("main.tournaments.entry-members"));
    expect(result.done).toBe(true);

    const dump = db.dump();
    expect(dump[`tournaments/t4/entries/e1/members/${UID}`]).toBeUndefined();
    expect(dump[`tournaments/t4/entries/e1/members/${BOB}`]).toEqual({
      uid: BOB,
      name: "B",
    });
    const anonKeys = Object.keys(dump).filter(
      (p) =>
        p.startsWith("tournaments/t4/entries/e1/members/") &&
        p !== `tournaments/t4/entries/e1/members/${BOB}`
    );
    expect(anonKeys).toHaveLength(0);
  });

  test("25. entry-members 120 賽事在 maxReads 300 下分批且每批有進度", async () => {
    const initial = {};
    for (let i = 1; i <= 120; i += 1) {
      initial[`tournaments/t${i}/entries/e${i}`] = {};
      initial[`tournaments/t${i}/entries/e${i}/members/${UID}`] = {
        uid: UID,
        name: "A",
      };
    }
    const db = createFakeFirestore(initial);
    const handler = makeHandler(db);

    let cursor = null;
    let result = null;
    let calls = 0;
    let prevCursor = null;
    do {
      result = await handler(
        baseCtx("main.tournaments.entry-members", {
          limits: { maxReads: 300, maxWrites: 400 },
          scanCursor: cursor,
        })
      );
      expect(result.reads).toBeLessThanOrEqual(300);
      cursor = result.scanCursor;
      if (!result.done) {
        expect(cursor).not.toBe(null);
        if (prevCursor !== null) {
          expect(cursor).not.toEqual(prevCursor);
        }
      }
      prevCursor = cursor;
      calls += 1;
    } while (!result.done && calls < 50);

    expect(result.done).toBe(true);

    const dump = db.dump();
    for (let i = 1; i <= 120; i += 1) {
      expect(
        dump[`tournaments/t${i}/entries/e${i}/members/${UID}`]
      ).toBeUndefined();
    }
  });

  test("26. entry-members 完成後重跑冪等", async () => {
    const db = createFakeFirestore({
      "tournaments/t1": { ended: true },
      "tournaments/t1/entries/e1": {},
      [`tournaments/t1/entries/e1/members/${UID}`]: {
        uid: UID,
        name: "A",
      },
    });
    const handler = makeHandler(db);
    const first = await handler(baseCtx("main.tournaments.entry-members"));
    expect(first.done).toBe(true);
    expect(first.writes).toBeGreaterThan(0);

    const second = await handler(
      baseCtx("main.tournaments.entry-members", { scanCursor: null })
    );
    expect(second.done).toBe(true);
    expect(second.writes).toBe(0);
  });
});
