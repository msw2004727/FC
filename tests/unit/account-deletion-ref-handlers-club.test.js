"use strict";

const crypto = require("crypto");
const {
  createFakeFirestore,
  FieldValue,
  FieldPath,
} = require("./account-deletion-fake-db");
const {
  REF_LOCATIONS,
  recordAnonIndex,
  createRefLocationHandler,
  transformTeamCreatorOwner,
  transformTeamLeaderCoach,
  transformTeamFeedPost,
  transformSubgroupMember,
  transformCreatedBy,
  transformCoursePlanAgents,
  transformEnrollmentReviewer,
  transformSubgroupInvite,
  transformTournamentHost,
  transformTournamentDelegates,
  transformTournamentReferees,
  transformTournamentApplication,
  transformTournamentEntry,
  transformTournamentMatch,
} = require("../../functions/account-deletion-ref-handlers");
const {
  loadLocationTable,
} = require("../../functions/account-deletion-locations");
const {
  FULL_SCAN_LOCATIONS,
  createScanLocationHandler,
} = require("../../functions/account-deletion-scan-handlers");
const {
  DELETED_USER_DISPLAY_NAME,
} = require("../../functions/account-deletion-deidentify");
const {
  deriveEventScopedAnonymousId,
  deriveAnonymousId,
} = require("../../functions/account-deletion-plan");

const UID = "U_TEST_alice001";
const BOB = "U_TEST_bob00002";
const NEAR = "U_TEST_alice0012";
const SEED = "a".repeat(64);
const P = DELETED_USER_DISPLAY_NAME;
const DELETE_MARK = Symbol("delete");
const FieldValueImpl = Object.assign({}, FieldValue, {
  delete: () => DELETE_MARK,
});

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
    FieldValue: FieldValueImpl,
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

function makeDocRef(path) {
  const segments = path.split("/");
  const id = segments[segments.length - 1];
  const collectionPath = segments.slice(0, -1).join("/");
  return {
    id,
    path,
    parent: makeCollectionRef(collectionPath),
    collection: (name) => makeCollectionRef(`${path}/${name}`),
  };
}

function makeCollectionRef(path) {
  const segments = path.split("/");
  const id = segments[segments.length - 1];
  const parentDocPath = segments.slice(0, -1).join("/");
  return {
    id,
    path,
    parent: parentDocPath ? makeDocRef(parentDocPath) : null,
    collection: (name) => makeCollectionRef(`${path}/${name}`),
  };
}

function createMemoryDb(initialDocs) {
  const docs = new Map(Object.entries(initialDocs || {}));
  const txGetPaths = [];

  function snapshot(path) {
    const exists = docs.has(path);
    const ref = makeDocRef(path);
    return {
      exists,
      id: ref.id,
      ref,
      data: () => (exists ? docs.get(path) : undefined),
    };
  }

  function matchesWhere(data, w) {
    if (typeof w.field !== "string") return true;
    const value = data ? data[w.field] : undefined;
    if (w.op === "==") return value === w.value;
    if (w.op === "array-contains") {
      return Array.isArray(value) && value.includes(w.value);
    }
    return false;
  }

  function makeQuery(base) {
    const state = {
      collectionName: base.collectionName,
      group: Boolean(base.group),
      where: base.where || [],
      after: base.after === undefined ? null : base.after,
      limit: base.limit === undefined ? null : base.limit,
    };
    return {
      where(field, op, value) {
        return makeQuery({
          ...state,
          where: state.where.concat([{ field, op, value }]),
        });
      },
      orderBy() {
        return makeQuery(state);
      },
      startAfter(value) {
        return makeQuery({ ...state, after: value });
      },
      limit(n) {
        return makeQuery({ ...state, limit: n });
      },
      async get() {
        let entries = Array.from(docs.entries()).filter(([path]) => {
          const segments = path.split("/");
          if (state.group) {
            return (
              segments.length >= 2 &&
              segments[segments.length - 2] === state.collectionName
            );
          }
          return (
            segments.length === 2 &&
            segments[0] === state.collectionName
          );
        });

        entries = entries.filter(([, data]) =>
          state.where.every((w) => matchesWhere(data, w))
        );

        entries.sort(([pathA], [pathB]) => {
          if (state.group) return pathA.localeCompare(pathB);
          return pathA
            .split("/")
            .pop()
            .localeCompare(pathB.split("/").pop());
        });

        if (state.after !== null && state.after !== undefined) {
          entries = entries.filter(([path]) => {
            const key = state.group
              ? path
              : path.split("/").pop();
            return key > state.after;
          });
        }

        if (typeof state.limit === "number") {
          entries = entries.slice(0, state.limit);
        }

        return {
          docs: entries.map(([path]) => snapshot(path)),
        };
      },
    };
  }

  const db = {
    collectionGroup(name) {
      return makeQuery({ collectionName: name, group: true });
    },
    collection(name) {
      return makeQuery({ collectionName: name, group: false });
    },
    async runTransaction(fn) {
      const tx = {
        async get(ref) {
          txGetPaths.push(ref.path);
          return snapshot(ref.path);
        },
        update(ref, patch) {
          const current = docs.get(ref.path) || {};
          const next = { ...current };
          for (const key of Object.keys(patch)) {
            if (patch[key] === DELETE_MARK) {
              delete next[key];
            } else {
              next[key] = patch[key];
            }
          }
          docs.set(ref.path, next);
        },
      };
      return fn(tx);
    },
  };

  return { db, docs, txGetPaths };
}

async function runLocation(id, initialDocs, nowVal = 1000) {
  const mem = createMemoryDb(initialDocs);
  const table = loadTable();
  const { call } = setupHandler(mem.db, table, nowVal);
  const result = await call(id);
  return { mem, result };
}

async function runScanLocation(id, initialDocs, nowVal = 1000) {
  const mem = createMemoryDb(initialDocs);
  const handler = createScanLocationHandler({
    db: mem.db,
    FieldPath,
    FieldValue: FieldValueImpl,
    now: () => nowVal,
    hashFn,
  });
  let scanCursor = null;
  let totalReads = 0;
  let totalWrites = 0;
  let result = null;
  for (let i = 0; i < 20; i += 1) {
    result = await handler({
      uid: UID,
      seed: SEED,
      locationId: id,
      entry: null,
      scanCursor,
      limits: { maxReads: 300, maxWrites: 400 },
      deadlineMs: Infinity,
    });
    totalReads += result.reads;
    totalWrites += result.writes;
    if (result.done) break;
    scanCursor = result.scanCursor;
  }
  return {
    mem,
    result: {
      ...result,
      reads: totalReads,
      writes: totalWrites,
    },
  };
}

function envFor(opts = {}) {
  return {
    uid: opts.uid || UID,
    P,
    anonRecord: () => "anon_record",
    anonEvent: () => "anon_event",
    nowMs: opts.nowMs !== undefined ? opts.nowMs : 1000,
    DELETE: DELETE_MARK,
    contextData: opts.contextData,
  };
}

function deepFreeze(value) {
  if (!value || typeof value !== "object") return value;
  for (const key of Object.keys(value)) {
    deepFreeze(value[key]);
  }
  return Object.freeze(value);
}

describe("account-deletion-ref-handlers-club", () => {
  const newLocations = [
    ["main.teams.creator-owner", "anonymize_author"],
    ["main.teams.leader-coach", "remove_reference"],
    ["main.teams.feed-posts", "anonymize_author"],
    ["main.teams.subgroups.member", "remove_reference"],
    ["main.teams.subgroups.creator", "anonymize_author"],
    ["main.teams.course-plans.agents", "remove_reference"],
    ["main.teams.session-event-links", "anonymize_author"],
    ["main.teams.enrollments.reviewer", "anonymize_author"],
    ["main.teams.subgroup-invites", "anonymize_author"],
    ["main.tournaments.host-ended", "anonymize_author"],
    ["main.tournaments.delegates", "remove_reference"],
    ["main.tournaments.referees", "remove_reference"],
    ["main.tournaments.applications", "anonymize_author"],
    ["main.tournaments.entries", "anonymize_author"],
    ["main.tournaments.matches", "anonymize_author"],
  ];

  test("1. 新增位置都在 REF_LOCATIONS、凍結、位置表存在且 action 一致", () => {
    const table = loadTable();
    const scanOnlyIds = new Set([
      "main.teams.course-plans.agents",
      "main.tournaments.applications",
    ]);
    for (const [id, action] of newLocations) {
      const entry = table.entries.find((e) => e.id === id);
      expect(entry).toBeDefined();
      expect(entry.action).toBe(action);
      if (scanOnlyIds.has(id)) {
        expect(REF_LOCATIONS[id]).toBeUndefined();
        expect(FULL_SCAN_LOCATIONS[id]).toBeDefined();
        expect(Object.isFrozen(FULL_SCAN_LOCATIONS[id])).toBe(true);
        continue;
      }
      const config = REF_LOCATIONS[id];
      expect(config).toBeDefined();
      expect(Object.isFrozen(config)).toBe(true);
      if (config.pathFilter) {
        expect(config.clears).toBe(false);
      }
    }
  });

  test("2. creator-owner：兩欄本人與只有 ownerUid 本人", async () => {
    const { mem, result } = await runLocation(
      "main.teams.creator-owner",
      {
        "teams/t1": {
          creatorUid: UID,
          ownerUid: UID,
          other: "x",
        },
        "teams/t2": {
          creatorUid: BOB,
          ownerUid: UID,
          other: "y",
        },
      }
    );
    const expectedT1 = deriveAnonymousId({
      seed: SEED,
      locationId: "main.teams.creator-owner",
      index: recordAnonIndex(SEED, "teams/t1", hashFn),
      hashFn,
    });
    const expectedT2 = deriveAnonymousId({
      seed: SEED,
      locationId: "main.teams.creator-owner",
      index: recordAnonIndex(SEED, "teams/t2", hashFn),
      hashFn,
    });
    const t1 = mem.docs.get("teams/t1");
    const t2 = mem.docs.get("teams/t2");
    expect(t1.creatorUid).toBe(expectedT1);
    expect(t1.ownerUid).toBe(expectedT1);
    expect(t1.creatorUid.startsWith("anon_")).toBe(true);
    expect(t1.other).toBe("x");
    expect(t2.creatorUid).toBe(BOB);
    expect(t2.ownerUid).toBe(expectedT2);
    expect(t2.ownerUid.startsWith("anon_")).toBe(true);
    expect(t2.other).toBe("y");
    expect(result.done).toBe(true);
  });

  test("3b. leader-coach 舊格式只有 leaderUid／leader：本人顯示名不留在 leader／leaders（第 ⑥ 批審查 P2）", () => {
    for (const input of [
      { leaderUid: UID, leader: "A" },
      { leaderUids: [], leaderUid: UID, leader: "A" },
    ]) {
      const res = transformTeamLeaderCoach(input, envFor());
      expect(res.patch).toEqual({
        leaderUids: [],
        leaders: [],
        leaderNames: [],
        leaderUid: null,
        leader: "",
      });
      expect(JSON.stringify(res.patch)).not.toContain(UID);
    }
    // 別人是舊格式隊長、本人只是教練：隊長欄位不動
    const coachOnly = transformTeamLeaderCoach(
      { leaderUid: BOB, leader: "B", coachUids: [UID], coaches: ["A"] },
      envFor()
    );
    expect(coachOnly.patch).toEqual({ coachUids: [], coaches: [], coachNames: [] });
  });

  test("3. leader-coach：與 buildStaffRemoval 同語意", () => {
    const original = {
      leaderUids: [BOB, UID, NEAR],
      leaders: ["B", "A", "N"],
      leaderNames: ["B", "A", "N"],
      leaderUid: UID,
      leader: "A",
      coachUids: [UID],
      coaches: ["A"],
    };
    const res = transformTeamLeaderCoach(original, envFor());
    expect(res.patch).toEqual({
      leaderUids: [BOB, NEAR],
      leaders: ["B", "N"],
      leaderNames: ["B", "N"],
      leaderUid: BOB,
      leader: "B",
      coachUids: [],
      coaches: [],
      coachNames: [],
    });

    // Opus 審：team-transfer 在測試環境可載入，改為一定對照（不再靜默退回寫死值）
    const { buildStaffRemoval } = require("../../functions/team-transfer");
    expect(typeof buildStaffRemoval).toBe("function");

    const cases = [
      {
        input: original,
        fallback: {
          leaderUids: [BOB, NEAR],
          leaders: ["B", "N"],
          leaderNames: ["B", "N"],
          leaderUid: BOB,
          leader: "B",
          coachUids: [],
          coaches: [],
          coachNames: [],
        },
      },
      {
        input: {
          leaderUids: [UID],
          leaders: ["A"],
          leaderUid: UID,
          leader: "A",
          coachUids: [],
          coaches: [],
        },
        fallback: {
          leaderUids: [],
          leaders: [],
          leaderNames: [],
          leaderUid: null,
          leader: "",
        },
      },
      {
        input: {
          leaderUids: [BOB],
          leaderUid: UID,
          leader: "X",
          leaderNames: ["bob"],
          coachUids: [UID, BOB],
          coaches: ["Me", "Bob"],
          coachNames: ["MeN", "BobN"],
        },
        fallback: {
          leaderUids: [BOB],
          leaders: ["X"],
          leaderNames: ["bob"],
          leaderUid: BOB,
          coachUids: [BOB],
          coaches: ["Bob"],
          coachNames: ["BobN"],
        },
      },
    ];

    for (const item of cases) {
      const transformed = transformTeamLeaderCoach(
        item.input,
        envFor()
      );
      const expected =
        buildStaffRemoval !== null
          ? buildStaffRemoval(item.input, UID)
          : item.fallback;
      expect(transformed.patch).toEqual(expected);
    }
  });

  test("4. feed-posts：本人貼文、未知欄位、非 teams/feed 路徑", async () => {
    const { mem } = await runLocation(
      "main.teams.feed-posts",
      {
        "teams/t1/feed/p1": {
          uid: UID,
          name: "A",
          text: "hi",
        },
        "shotGameRankings/m/feed/x": {
          uid: UID,
          name: "A",
          text: "keep",
        },
      }
    );
    const p1 = mem.docs.get("teams/t1/feed/p1");
    expect(p1.uid.startsWith("anon_")).toBe(true);
    expect(p1.name).toBe(P);
    expect(p1.text).toBe("hi");
    const other = mem.docs.get("shotGameRankings/m/feed/x");
    expect(other.uid).toBe(UID);
    expect(other.text).toBe("keep");

    await expect(
      runLocation("main.teams.feed-posts", {
        "teams/t1/feed/p2": {
          uid: UID,
          secret: 1,
        },
      })
    ).rejects.toMatchObject({
      code: "feed_post_unknown_fields",
    });
  });

  test("5. subgroups.member、subgroups.creator、subgroup-invites、session-event-links", async () => {
    const member = await runLocation(
      "main.teams.subgroups.member",
      {
        "teams/t1/subgroups/s1": {
          memberUids: [UID, BOB],
        },
      }
    );
    expect(
      member.mem.docs.get("teams/t1/subgroups/s1").memberUids
    ).toEqual([BOB]);

    const creator = await runLocation(
      "main.teams.subgroups.creator",
      {
        "teams/t1/subgroups/s2": {
          createdByUid: UID,
          other: 1,
        },
      }
    );
    const s2 = creator.mem.docs.get("teams/t1/subgroups/s2");
    expect(s2.createdByUid.startsWith("anon_")).toBe(true);
    expect(s2.other).toBe(1);

    const invite = await runLocation(
      "main.teams.subgroup-invites",
      {
        "teams/t1/subgroupInvites/i1": {
          createdByUid: UID,
          revokedByUid: BOB,
        },
      }
    );
    const i1 = invite.mem.docs.get("teams/t1/subgroupInvites/i1");
    expect(i1.createdByUid.startsWith("anon_")).toBe(true);
    expect(i1.revokedByUid).toBe(BOB);

    const links = await runLocation(
      "main.teams.session-event-links",
      {
        "teams/t1/coursePlans/p1/sessionEventLinks/s1": {
          createdByUid: UID,
          rebuiltByUid: UID,
        },
        "events/e1/management/courseLink": {
          createdByUid: UID,
          rebuiltByUid: UID,
        },
      }
    );
    const s1 = links.mem.docs.get(
      "teams/t1/coursePlans/p1/sessionEventLinks/s1"
    );
    expect(s1.createdByUid.startsWith("anon_")).toBe(true);
    expect(s1.rebuiltByUid).toBe(s1.createdByUid);
    const courseLink = links.mem.docs.get(
      "events/e1/management/courseLink"
    );
    expect(courseLink.createdByUid).toBe(UID);
    expect(courseLink.rebuiltByUid).toBe(UID);
  });

  test("6. course-plans.agents：單值刪除、陣列移除本人", async () => {
    const { mem } = await runScanLocation(
      "main.teams.course-plans.agents",
      {
        "teams/t1/coursePlans/p1": {
          rosterAgentUid: UID,
          responsibleAgentUid: BOB,
          rosterAgentUids: [BOB],
          responsibleAgentUids: [UID, BOB],
        },
      }
    );
    const p1 = mem.docs.get("teams/t1/coursePlans/p1");
    expect("rosterAgentUid" in p1).toBe(false);
    expect(p1.responsibleAgentUid).toBe(BOB);
    expect(p1.rosterAgentUids).toEqual([BOB]);
    expect(p1.responsibleAgentUids).toEqual([BOB]);
  });

  test("7. enrollments.reviewer：只改有 uid 者的名字", () => {
    const r1 = transformEnrollmentReviewer(
      {
        reviewerUid: UID,
        reviewerName: "A",
        createdByUid: UID,
      },
      envFor()
    );
    expect(r1.patch).toEqual({
      reviewerUid: "anon_record",
      reviewerName: P,
      createdByUid: "anon_record",
    });

    const r2 = transformEnrollmentReviewer(
      {
        reviewerUid: BOB,
        reviewerName: "A",
      },
      envFor()
    );
    expect(r2).toEqual({ skip: true });
  });

  test("8. host-ended：organizerDisplay 用 hostTeamName，空則固定名", () => {
    const r1 = transformTournamentHost(
      {
        creatorUid: UID,
        creatorName: "C",
        organizer: "O",
        organizerDisplay: "old",
        hostTeamName: " 隊A ",
      },
      envFor()
    );
    expect(r1.patch).toEqual({
      creatorUid: "anon_record",
      creatorName: P,
      organizer: P,
      organizerDisplay: "隊A",
    });

    const r2 = transformTournamentHost(
      {
        creatorUid: UID,
        organizerDisplay: "old",
        hostTeamName: "   ",
      },
      envFor()
    );
    expect(r2.patch.organizerDisplay).toBe(P);
  });

  test("9. delegates：一律移除本人，BOB 保留", () => {
    const res = transformTournamentDelegates(
      {
        delegateUids: [UID, BOB],
        delegates: [
          { uid: UID, name: "A" },
          { uid: BOB, name: "B" },
        ],
      },
      envFor()
    );
    expect(res.patch).toEqual({
      delegateUids: [BOB],
      delegates: [{ uid: BOB, name: "B" }],
    });
  });

  test("10. referees：已結束換匿名保留人數，未結束移除", async () => {
    const ended = await runLocation(
      "main.tournaments.referees",
      {
        "tournaments/tend": {
          ended: true,
          refereeUids: [UID, BOB],
          referees: [
            { uid: UID, name: "A", x: 1 },
            { uid: BOB, name: "B" },
          ],
          refereeHeadUid: UID,
          refereeHead: { uid: UID, name: "A", x: 1 },
        },
      }
    );
    const expectedAnon = deriveEventScopedAnonymousId({
      seed: SEED,
      eventId: "tend",
      hashFn,
    });
    const endedDoc = ended.mem.docs.get("tournaments/tend");
    expect(endedDoc.refereeUids).toHaveLength(2);
    expect(endedDoc.refereeUids[0]).toBe(expectedAnon);
    expect(endedDoc.refereeUids[1]).toBe(BOB);
    expect(endedDoc.referees).toHaveLength(2);
    expect(endedDoc.referees[0]).toEqual({
      uid: expectedAnon,
      name: P,
      x: 1,
    });
    expect(endedDoc.referees[1]).toEqual({
      uid: BOB,
      name: "B",
    });
    expect(endedDoc.refereeHeadUid).toBe(expectedAnon);
    expect(endedDoc.refereeHead).toEqual({
      uid: expectedAnon,
      name: P,
      x: 1,
    });

    const ongoing = await runLocation(
      "main.tournaments.referees",
      {
        "tournaments/tong": {
          ended: false,
          refereeUids: [UID, BOB],
          referees: [
            { uid: UID, name: "A" },
            { uid: BOB, name: "B" },
          ],
          refereeHeadUid: UID,
          refereeHead: { uid: UID, name: "A" },
        },
      }
    );
    const ongoingDoc = ongoing.mem.docs.get("tournaments/tong");
    expect(ongoingDoc.refereeUids).toEqual([BOB]);
    expect(ongoingDoc.referees).toEqual([
      { uid: BOB, name: "B" },
    ]);
    expect(ongoingDoc.refereeHeadUid).toBe("");
    expect(ongoingDoc.refereeHead).toBe(null);
  });

  test("11. applications 三組各一；entries 只處理 tournaments 路徑", async () => {
    const { mem: appMem } = await runScanLocation(
      "main.tournaments.applications",
      {
        "tournaments/t1/applications/a1": {
          requestedByUid: UID,
          requestedByName: "R",
          reviewedByUid: BOB,
          reviewedByName: "Keep",
        },
        "tournaments/t2/applications/a2": {
          reviewedByUid: UID,
          reviewedByName: "V",
        },
        "tournaments/t3/applications/a3": {
          removedByUid: UID,
          removedByName: "X",
        },
        "teams/t1/applications/a1": {
          requestedByUid: UID,
          requestedByName: "Keep",
        },
      }
    );
    const expected = deriveAnonymousId({
      seed: SEED,
      locationId: "main.tournaments.applications",
      index: recordAnonIndex(
        SEED,
        "tournaments/t1/applications/a1",
        hashFn
      ),
      hashFn,
    });
    const a1 = appMem.docs.get("tournaments/t1/applications/a1");
    expect(a1.requestedByUid).toBe(expected);
    expect(a1.requestedByUid.startsWith("anon_")).toBe(true);
    expect(a1.requestedByName).toBe(P);
    expect(a1.reviewedByUid).toBe(BOB);
    expect(a1.reviewedByName).toBe("Keep");

    const a2 = appMem.docs.get("tournaments/t2/applications/a2");
    expect(a2.reviewedByUid.startsWith("anon_")).toBe(true);
    expect(a2.reviewedByName).toBe(P);

    const a3 = appMem.docs.get("tournaments/t3/applications/a3");
    expect(a3.removedByUid.startsWith("anon_")).toBe(true);
    expect(a3.removedByName).toBe(P);

    const untouched = appMem.docs.get("teams/t1/applications/a1");
    expect(untouched.requestedByUid).toBe(UID);
    expect(untouched.requestedByName).toBe("Keep");

    const { mem } = await runLocation(
      "main.tournaments.entries",
      {
        "tournaments/x/entries/t1": {
          approvedByUid: UID,
          approvedByName: "A",
        },
        [`shotGameRankings/m/entries/${UID}`]: {
          approvedByUid: UID,
          approvedByName: "A",
        },
      }
    );
    const positive = mem.docs.get("tournaments/x/entries/t1");
    expect(positive.approvedByUid.startsWith("anon_")).toBe(true);
    expect(positive.approvedByName).toBe(P);
    const negative = mem.docs.get(
      `shotGameRankings/m/entries/${UID}`
    );
    expect(negative.approvedByUid).toBe(UID);
    expect(negative.approvedByName).toBe("A");
  });

  test("12. matches：contextRef 已結束／未結束、路徑、額外讀取", async () => {
    const { mem } = await runLocation(
      "main.tournaments.matches",
      {
        "tournaments/x": { ended: true },
        "tournaments/y": { ended: false },
        "tournaments/x/matches/m1": {
          recordedByUid: UID,
          refereeUids: [UID],
          refereeHeadUid: UID,
          refereeHeadName: "A",
          refereeName: "Old",
        },
        "tournaments/y/matches/m2": {
          recordedByUid: BOB,
          refereeUids: [UID, BOB],
          refereeHeadUid: UID,
          refereeHeadName: "A",
          refereeName: "Old",
        },
        "matches/m9": {
          recordedByUid: UID,
        },
      }
    );
    const expectedX = deriveEventScopedAnonymousId({
      seed: SEED,
      eventId: "x",
      hashFn,
    });
    const m1 = mem.docs.get("tournaments/x/matches/m1");
    expect(m1.recordedByUid.startsWith("anon_")).toBe(true);
    expect(m1.refereeUids).toEqual([expectedX]);
    expect(m1.refereeHeadUid).toBe(expectedX);
    expect(m1.refereeHeadName).toBe(P);
    expect(m1.refereeName).toBe(P);

    const m2 = mem.docs.get("tournaments/y/matches/m2");
    expect(m2.recordedByUid).toBe(BOB);
    expect(m2.refereeUids).toEqual([BOB]);
    expect(m2.refereeHeadUid).toBe("");
    expect(m2.refereeHeadName).toBe("");
    expect(m2.refereeName).toBe("");

    const m9 = mem.docs.get("matches/m9");
    expect(m9.recordedByUid).toBe(UID);

    const only = await runLocation(
      "main.tournaments.matches",
      {
        "tournaments/x": { ended: true },
        "tournaments/x/matches/m1": {
          recordedByUid: UID,
          refereeUids: [UID],
          refereeHeadUid: UID,
          refereeHeadName: "A",
          refereeName: "Old",
        },
      }
    );
    const withoutContextExpectedReads = 4;
    expect(only.result.reads).toBe(withoutContextExpectedReads + 1);
    expect(only.mem.txGetPaths).toEqual([
      "tournaments/x/matches/m1",
      "tournaments/x",
    ]);
  });

  test("13. 每個新 transform：不含本人 skip、深凍結輸入不丟錯", () => {
    const skipCases = [
      [transformTeamCreatorOwner, { creatorUid: BOB, ownerUid: BOB }],
      [
        transformTeamLeaderCoach,
        { leaderUids: [BOB], leaderUid: BOB, coachUids: [BOB] },
      ],
      [transformTeamFeedPost, { uid: BOB }],
      [transformSubgroupMember, { memberUids: [BOB] }],
      [transformCreatedBy, { createdByUid: BOB }],
      [
        transformCoursePlanAgents,
        {
          rosterAgentUid: BOB,
          responsibleAgentUid: BOB,
          rosterAgentUids: [BOB],
          responsibleAgentUids: [BOB],
        },
      ],
      [
        transformEnrollmentReviewer,
        { reviewerUid: BOB, createdByUid: BOB, reviewerName: "A" },
      ],
      [
        transformSubgroupInvite,
        { createdByUid: BOB, revokedByUid: BOB },
      ],
      [transformTournamentHost, { creatorUid: BOB }],
      [
        transformTournamentDelegates,
        { delegateUids: [BOB], delegates: [{ uid: BOB }] },
      ],
      [
        transformTournamentReferees,
        {
          ended: false,
          refereeUids: [BOB],
          referees: [{ uid: BOB }],
          refereeHeadUid: BOB,
          refereeHead: { uid: BOB },
        },
      ],
      [
        transformTournamentApplication,
        {
          requestedByUid: BOB,
          reviewedByUid: BOB,
          removedByUid: BOB,
        },
      ],
      [transformTournamentEntry, { approvedByUid: BOB }],
      [
        transformTournamentMatch,
        {
          recordedByUid: BOB,
          refereeUids: [BOB],
          refereeHeadUid: BOB,
        },
      ],
    ];

    for (const [fn, data] of skipCases) {
      expect(fn(data, envFor())).toEqual({ skip: true });
    }

    const ownCases = [
      [transformTeamCreatorOwner, { creatorUid: UID }],
      [transformTeamLeaderCoach, { leaderUids: [UID] }],
      [transformTeamFeedPost, { uid: UID, name: "A" }],
      [transformSubgroupMember, { memberUids: [UID] }],
      [transformCreatedBy, { createdByUid: UID }],
      [transformCoursePlanAgents, { rosterAgentUid: UID }],
      [
        transformEnrollmentReviewer,
        { reviewerUid: UID, reviewerName: "A" },
      ],
      [transformSubgroupInvite, { createdByUid: UID }],
      [
        transformTournamentHost,
        {
          creatorUid: UID,
          organizerDisplay: "old",
          hostTeamName: "",
        },
      ],
      [
        transformTournamentDelegates,
        { delegateUids: [UID], delegates: [{ uid: UID }] },
      ],
      [
        transformTournamentReferees,
        {
          ended: true,
          refereeUids: [UID],
          referees: [{ uid: UID, name: "A" }],
          refereeHeadUid: UID,
          refereeHead: { uid: UID, name: "A" },
        },
      ],
      [
        transformTournamentApplication,
        { requestedByUid: UID, requestedByName: "A" },
      ],
      [transformTournamentEntry, { approvedByUid: UID }],
      [
        transformTournamentMatch,
        {
          recordedByUid: UID,
          refereeHeadUid: UID,
          refereeHeadName: "A",
        },
      ],
    ];

    for (const [fn, data] of ownCases) {
      deepFreeze(data);
      expect(() =>
        fn(data, envFor({ contextData: { ended: true } }))
      ).not.toThrow();
    }
  });
});
