"use strict";

const crypto = require("crypto");
const {
  createFakeFirestore,
  FieldValue,
  FieldPath,
} = require("./account-deletion-fake-db");
const {
  REF_LOCATIONS,
  PM_GROUP_FREED_COLORS_MAX,
  createRefLocationHandler,
  transformPmThreadPeer,
  transformMessageFrom,
  transformMessageTo,
  transformRateLimitPeer,
  transformInboxFrom,
  transformInboxApplicant,
  transformFollowNotice,
  transformPmGroupMember,
  transformPmGroupLastFrom,
  transformMemberAddedBy,
  transformLegacyReadHidden,
  transformAdminProcessing,
} = require("../../functions/account-deletion-ref-handlers");
const {
  loadLocationTable,
} = require("../../functions/account-deletion-locations");
const {
  DELETED_USER_DISPLAY_NAME,
} = require("../../functions/account-deletion-deidentify");

const UID = "U_TEST_alice001";
const BOB = "U_TEST_bob00002";
const NEAR = "U_TEST_alice0012";
const OTHER = "U_TEST_other0003";
const SEED = "a".repeat(64);
const P = DELETED_USER_DISPLAY_NAME;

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

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) {
    return value;
  }
  Object.freeze(value);
  for (const key of Object.keys(value)) {
    deepFreeze(value[key]);
  }
  return value;
}

function makeEnv() {
  return {
    uid: UID,
    P,
    anonRecord: () => "anon_test_record",
    anonEvent: () => "anon_test_event",
    nowMs: 1000,
  };
}

function expectAnon(value) {
  expect(typeof value).toBe("string");
  expect(value.startsWith("anon_")).toBe(true);
}

const NEW_IDS = [
  "main.pm-threads.others-peer",
  "main.messages.from-cg",
  "main.messages.to-peer",
  "main.pm-meta.rate-limit-peer",
  "main.inbox.others-from",
  "main.inbox.others-applicant",
  "main.inbox.others-follow-notice",
  "main.pm-groups.member",
  "main.pm-groups.last-from",
  "main.pm-groups.member-added-by",
  "main.legacy-messages.read-hidden",
  "main.admin-messages.processing",
];

describe("account-deletion-ref-handlers msg", () => {
  test("1. 新位置存在、凍結、位置表 action 對照與 clears", () => {
    const table = loadLocationTable();
    const actionById = {
      "main.pm-threads.others-peer": "anonymize_author",
      "main.messages.from-cg": "anonymize_author",
      "main.messages.to-peer": "anonymize_author",
      "main.pm-meta.rate-limit-peer": "remove_reference",
      "main.inbox.others-from": "anonymize_author",
      "main.inbox.others-applicant": "anonymize_author",
      "main.inbox.others-follow-notice": "remove_reference",
      "main.pm-groups.member": "remove_reference",
      "main.pm-groups.last-from": "anonymize_author",
      "main.pm-groups.member-added-by": "anonymize_author",
      "main.legacy-messages.read-hidden": "remove_reference",
      "main.admin-messages.processing": "anonymize_author",
    };

    for (const id of NEW_IDS) {
      expect(REF_LOCATIONS[id]).toBeDefined();
      expect(Object.isFrozen(REF_LOCATIONS[id])).toBe(true);
      const entry = table.entries.find((e) => e.id === id);
      expect(entry).toBeDefined();
      expect(entry.action).toBe(actionById[id]);
    }

    for (const id of NEW_IDS) {
      const cfg = REF_LOCATIONS[id];
      if (cfg.pathFilter) {
        expect(cfg.clears).toBe(false);
      }
      if (cfg.target === "children") {
        expect(cfg.clears).toBe(false);
      }
    }
  });

  test("2. others-peer 改對方副本，其他不動，重跑寫 0", async () => {
    const db = createFakeFirestore({
      [`users/${BOB}/pmThreads/c1`]: {
        peerUid: UID,
        peerName: "Alice",
        peerAvatar: "http://a",
        lastMessageBody: "hi",
        unreadCount: 2,
        participants: [UID, BOB],
        conversationId: "c1",
      },
      [`users/${UID}/pmThreads/c1`]: {
        peerUid: BOB,
        peerName: "Bob",
        peerAvatar: "http://b",
        peerDeleted: false,
      },
      [`users/${NEAR}/pmThreads/c9`]: {
        peerUid: OTHER,
        peerName: "Other",
        peerAvatar: "http://o",
        peerDeleted: false,
      },
    });
    const table = loadLocationTable();
    const { call } = setupHandler(db, table, 1000000);

    const res = await call("main.pm-threads.others-peer");
    expect(res.done).toBe(true);
    expect(res.writes).toBe(1);

    const dump = db.dump();
    const bob = dump[`users/${BOB}/pmThreads/c1`];
    expect(bob.peerName).toBe(P);
    expect(bob.peerAvatar).toBe("");
    expect(bob.peerDeleted).toBe(true);
    expect(bob.peerUid).toBe(UID);
    expect(bob.lastMessageBody).toBe("hi");
    expect(bob.unreadCount).toBe(2);
    expect(bob.participants).toEqual([UID, BOB]);
    expect(bob.conversationId).toBe("c1");

    expect(dump[`users/${UID}/pmThreads/c1`].peerName).toBe("Bob");
    expect(dump[`users/${NEAR}/pmThreads/c9`].peerName).toBe("Other");

    const res2 = await call("main.pm-threads.others-peer");
    expect(res2.done).toBe(true);
    expect(res2.writes).toBe(0);
  });

  test("3. from-cg 只改私訊對方副本與群組訊息", async () => {
    const db = createFakeFirestore({
      [`users/${BOB}/pmThreads/c1/messages/m1`]: {
        fromUid: UID,
        senderName: "Alice",
        senderAvatar: "http://a",
        toUid: BOB,
        body: "hello",
      },
      [`users/${UID}/pmThreads/c1/messages/m1`]: {
        fromUid: UID,
        senderName: "Alice",
        senderAvatar: "http://a",
        toUid: BOB,
        body: "own",
      },
      "pmAuditConversations/c1/messages/m1": {
        fromUid: UID,
        senderName: "Alice",
        senderAvatar: "http://a",
        body: "audit",
      },
      "messages/m1": {
        fromUid: UID,
        senderName: "Alice",
        senderAvatar: "http://a",
        body: "top",
      },
      "pmGroups/g1/messages/m1": {
        fromUid: UID,
        senderName: "Alice",
        senderAvatar: "http://a",
        body: "group",
        preview: "Alice: hi",
      },
    });
    const table = loadLocationTable();
    const { call } = setupHandler(db, table, 1000000);

    const res = await call("main.messages.from-cg");
    expect(res.done).toBe(true);
    expect(res.writes).toBe(2);

    const dump = db.dump();
    const bobMsg = dump[`users/${BOB}/pmThreads/c1/messages/m1`];
    expect(bobMsg.senderName).toBe(P);
    expect(bobMsg.senderAvatar).toBe("");
    expect(bobMsg.fromUid).toBe(UID);
    expect(bobMsg.toUid).toBe(BOB);
    expect(bobMsg.body).toBe("hello");

    expect(dump[`users/${UID}/pmThreads/c1/messages/m1`].senderName).toBe(
      "Alice"
    );
    expect(dump["pmAuditConversations/c1/messages/m1"].senderName).toBe(
      "Alice"
    );
    expect(dump["messages/m1"].senderName).toBe("Alice");

    const groupMsg = dump["pmGroups/g1/messages/m1"];
    expectAnon(groupMsg.fromUid);
    expect(groupMsg.senderName).toBe(P);
    expect(groupMsg.senderAvatar).toBe("");
    expect(groupMsg.preview).toBe("Alice: hi");
  });

  test("3b. from-cg 群組訊息已撤回：recalledByUid 換成與 fromUid 相同的匿名值；私訊對方副本 fromUid／recalledByUid 不動", async () => {
    const db = createFakeFirestore({
      "pmGroups/g1/messages/m2": {
        fromUid: UID,
        senderName: "Alice",
        senderAvatar: "",
        body: "",
        status: "recalled",
        recalledByUid: UID,
      },
      "pmGroups/g1/messages/m3": {
        fromUid: UID,
        senderName: "Alice",
        body: "keep",
        recalledByUid: null,
      },
      [`users/${BOB}/pmThreads/c1/messages/m4`]: {
        fromUid: UID,
        senderName: "Alice",
        toUid: BOB,
        status: "recalled",
        recalledByUid: UID,
      },
    });
    const table = loadLocationTable();
    const { call } = setupHandler(db, table, 1000000);

    const res = await call("main.messages.from-cg");
    expect(res.done).toBe(true);

    const dump = db.dump();
    const recalled = dump["pmGroups/g1/messages/m2"];
    expectAnon(recalled.fromUid);
    expect(recalled.recalledByUid).toBe(recalled.fromUid);
    expect(JSON.stringify(recalled)).not.toContain(UID);

    const kept = dump["pmGroups/g1/messages/m3"];
    expectAnon(kept.fromUid);
    expect(kept.recalledByUid).toBeNull();

    const pm = dump[`users/${BOB}/pmThreads/c1/messages/m4`];
    expect(pm.fromUid).toBe(UID);
    expect(pm.recalledByUid).toBe(UID);
    expect(pm.senderName).toBe(P);

    const before = db.dump();
    const res2 = await call("main.messages.from-cg");
    expect(res2.writes).toBe(0);
    const after = db.dump();
    expect(after["pmGroups/g1/messages/m2"]).toEqual(before["pmGroups/g1/messages/m2"]);
    expect(after["pmGroups/g1/messages/m3"]).toEqual(before["pmGroups/g1/messages/m3"]);
  });

  test("4. to-peer 逐子文件改收件者，分段游標可續跑且有 child", async () => {
    const initial = {
      [`users/${BOB}/pmThreads/c1`]: {
        peerUid: UID,
      },
      [`users/${BOB}/pmThreads/c1/messages/m1`]: {
        toUid: UID,
        recipientName: "Alice",
        recipientAvatar: "http://a",
        fromUid: BOB,
      },
      [`users/${BOB}/pmThreads/c1/messages/m2`]: {
        toUid: UID,
        recipientName: "Alice",
        recipientAvatar: "http://a",
        fromUid: BOB,
      },
      [`users/${BOB}/pmThreads/c1/messages/m3`]: {
        toUid: UID,
        recipientName: "Alice",
        recipientAvatar: "http://a",
        fromUid: BOB,
      },
      [`users/${BOB}/pmThreads/c1/messages/m4`]: {
        toUid: BOB,
        recipientName: "Bob",
        recipientAvatar: "http://b",
        fromUid: UID,
      },
    };
    const table = loadLocationTable();

    {
      const db = createFakeFirestore(initial);
      const { call } = setupHandler(db, table, 1000000);
      const res = await call("main.messages.to-peer");
      expect(res.done).toBe(true);
      expect(res.writes).toBe(3);
      const dump = db.dump();
      for (const id of ["m1", "m2", "m3"]) {
        const msg = dump[`users/${BOB}/pmThreads/c1/messages/${id}`];
        expect(msg.recipientName).toBe(P);
        expect(msg.recipientAvatar).toBe("");
        expect(msg.toUid).toBe(UID);
      }
      const m4 = dump[`users/${BOB}/pmThreads/c1/messages/m4`];
      expect(m4.recipientName).toBe("Bob");
      expect(m4.recipientAvatar).toBe("http://b");
    }

    {
      const db = createFakeFirestore(initial);
      const { call } = setupHandler(db, table, 1000000);
      let cursor = null;
      let sawChild = false;
      let res = null;
      for (let i = 0; i < 20; i += 1) {
        res = await call("main.messages.to-peer", {
          scanCursor: cursor,
          limits: { maxReads: 4, maxWrites: 400 },
        });
        if (res.done) break;
        expect(res.scanCursor).toBeDefined();
        expect(
          Object.prototype.hasOwnProperty.call(res.scanCursor, "child")
        ).toBe(true);
        sawChild = true;
        cursor = res.scanCursor;
      }
      expect(sawChild).toBe(true);
      expect(res.done).toBe(true);

      const dump = db.dump();
      for (const id of ["m1", "m2", "m3"]) {
        const msg = dump[`users/${BOB}/pmThreads/c1/messages/${id}`];
        expect(msg.recipientName).toBe(P);
        expect(msg.recipientAvatar).toBe("");
        expect(msg.toUid).toBe(UID);
      }
      const m4 = dump[`users/${BOB}/pmThreads/c1/messages/m4`];
      expect(m4.recipientName).toBe("Bob");
    }
  });

  test("5. rate-limit-peer 只刪本人鍵", async () => {
    const db = createFakeFirestore({
      [`users/${BOB}/pmThreads/c1`]: { peerUid: UID },
      [`users/${BOB}/pmMeta/rateLimit_20261201`]: {
        perPeer: { [UID]: 3, [NEAR]: 1 },
        totalSent: 4,
      },
      [`users/${BOB}/pmMeta/rateLimit_20261202`]: {
        perPeer: { [NEAR]: 2 },
        totalSent: 2,
      },
      [`users/${BOB}/pmMeta/state`]: {
        perPeer: { [UID]: 9 },
        totalSent: 9,
      },
    });
    const table = loadLocationTable();
    const { call } = setupHandler(db, table, 1000000);

    const res = await call("main.pm-meta.rate-limit-peer");
    expect(res.done).toBe(true);
    expect(res.writes).toBe(1);

    const dump = db.dump();
    const day1 = dump[`users/${BOB}/pmMeta/rateLimit_20261201`];
    expect(day1.perPeer).toEqual({ [NEAR]: 1 });
    expect(day1.totalSent).toBe(4);
    expect(dump[`users/${BOB}/pmMeta/rateLimit_20261202`]).toEqual({
      perPeer: { [NEAR]: 2 },
      totalSent: 2,
    });
    expect(dump[`users/${BOB}/pmMeta/state`].perPeer).toEqual({
      [UID]: 9,
    });
  });

  test("6. others-from 改寄件者與 meta 內本人參照，狀態與內文不動", async () => {
    const db = createFakeFirestore({
      [`users/${BOB}/inbox/m1`]: {
        fromUid: UID,
        senderName: "Alice",
        actionStatus: "pending",
        body: "hi",
        meta: {
          requestId: `${UID}__${BOB}`,
          fromUid: UID,
          expiresAt: 1,
        },
      },
      [`users/${UID}/inbox/m2`]: {
        fromUid: UID,
        senderName: "Alice",
        actionStatus: "pending",
        body: "own",
        meta: {
          requestId: `${UID}__${BOB}`,
          fromUid: UID,
          expiresAt: 1,
        },
      },
    });
    const table = loadLocationTable();
    const { call } = setupHandler(db, table, 1000000);

    const res = await call("main.inbox.others-from");
    expect(res.done).toBe(true);
    expect(res.writes).toBe(1);

    const dump = db.dump();
    const msg = dump[`users/${BOB}/inbox/m1`];
    expectAnon(msg.fromUid);
    expectAnon(msg.meta.fromUid);
    expectAnon(msg.meta.requestId);
    expect(msg.senderName).toBe(P);
    expect(msg.actionStatus).toBe("pending");
    expect(msg.body).toBe("hi");
    expect(msg.meta.expiresAt).toBe(1);

    const own = dump[`users/${UID}/inbox/m2`];
    expect(own.fromUid).toBe(UID);
    expect(own.meta.fromUid).toBe(UID);
  });

  test("7. others-applicant Q6 只改兩份目標文件與允許欄位", async () => {
    const db = createFakeFirestore({
      [`users/${BOB}/inbox/a1`]: {
        actionStatus: "pending",
        read: false,
        meta: {
          applicantUid: UID,
          applicantName: "Alice",
          teamId: "t1",
        },
      },
      [`users/${BOB}/inbox/a2`]: {
        actionStatus: "approved",
        read: true,
        meta: {
          applicantUid: UID,
          applicantName: "Alice",
          teamId: "t2",
        },
      },
      // Opus 審補：計數與通知相關文件必須原樣（否則「只改兩份」的比對沒有意義）
      [`users/${BOB}`]: { unreadCount: 3, inboxUnread: 3 },
      [`users/${BOB}/pmMeta/state`]: { unreadTotal: 3, threadCount: 1 },
      [`teams/t1`]: { pendingJoinCount: 1 },
      [`users/${UID}/inbox/self1`]: { actionStatus: "pending", meta: { applicantUid: UID } },
    });
    const table = loadLocationTable();
    const { call } = setupHandler(db, table, 1000000);
    const before = db.dump();

    const res = await call("main.inbox.others-applicant");
    expect(res.done).toBe(true);
    expect(res.writes).toBe(2);

    const after = db.dump();
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());

    for (const path of Object.keys(before)) {
      if (
        path === `users/${BOB}/inbox/a1` ||
        path === `users/${BOB}/inbox/a2`
      ) {
        continue;
      }
      expect(after[path]).toEqual(before[path]);
    }

    const a1 = after[`users/${BOB}/inbox/a1`];
    expect(a1.actionStatus).toBe("expired");
    expectAnon(a1.meta.applicantUid);
    expect(a1.meta.applicantName).toBe(P);
    expect(a1.meta.teamId).toBe("t1");
    expect(a1.read).toBe(false);

    const a2 = after[`users/${BOB}/inbox/a2`];
    expect(a2.actionStatus).toBe("approved");
    expectAnon(a2.meta.applicantUid);
    expect(a2.meta.applicantName).toBe(P);
    expect(a2.meta.teamId).toBe("t2");

    const patch = transformInboxApplicant(
      {
        actionStatus: "pending",
        read: false,
        meta: {
          applicantUid: UID,
          applicantName: "Alice",
          teamId: "t1",
        },
      },
      makeEnv()
    );
    for (const key of Object.keys(patch.patch)) {
      expect(key === "meta" || key === "actionStatus").toBe(true);
    }
  });

  test("8. follow-notice 由 graph 推導、移除 followers 本人與 count 遞減", async () => {
    const db = createFakeFirestore({
      [`socialGraph/${UID}`]: {
        entries: { [BOB]: { f: true }, [NEAR]: { f: false } },
        fNoteDay: { [OTHER]: "20261201" },
      },
      [`users/${BOB}/inbox/flw_20261201`]: {
        body: "Alice followed",
        read: false,
        meta: {
          count: 3,
          followers: [
            { uid: UID, n: "Alice" },
            { uid: NEAR, n: "N" },
          ],
        },
      },
      [`users/${BOB}/inbox/flw_20261130`]: {
        body: "old",
        meta: {
          count: 1,
          followers: [{ uid: NEAR, n: "N" }],
        },
      },
      [`users/${BOB}/inbox/m1`]: {
        fromUid: "system",
        body: "not flw",
      },
      [`users/${OTHER}/inbox/flw_20261201`]: {
        body: "other",
        meta: {
          count: 2,
          followers: [
            { uid: UID, n: "Alice" },
            { uid: NEAR, n: "N" },
          ],
        },
      },
    });
    const table = loadLocationTable();
    const { call } = setupHandler(db, table, 1000000);

    const res = await call("main.inbox.others-follow-notice");
    expect(res.done).toBe(true);
    expect(res.writes).toBe(2);

    const dump = db.dump();
    const bobNotice = dump[`users/${BOB}/inbox/flw_20261201`];
    expect(bobNotice.meta.followers).toEqual([{ uid: NEAR, n: "N" }]);
    expect(bobNotice.meta.count).toBe(2);
    expect(bobNotice.body).toBe("Alice followed");
    expect(bobNotice.read).toBe(false);

    expect(
      dump[`users/${BOB}/inbox/flw_20261130`].meta.followers
    ).toEqual([{ uid: NEAR, n: "N" }]);
    expect(dump[`users/${BOB}/inbox/m1`].body).toBe("not flw");

    const otherNotice = dump[`users/${OTHER}/inbox/flw_20261201`];
    expect(otherNotice.meta.followers).toEqual([{ uid: NEAR, n: "N" }]);
    expect(otherNotice.meta.count).toBe(1);

    {
      const db2 = createFakeFirestore({
        [`users/${BOB}/inbox/flw_20261201`]: {
          meta: {
            count: 1,
            followers: [{ uid: UID, n: "Alice" }],
          },
        },
      });
      const h2 = setupHandler(db2, table, 1000000);
      const res2 = await h2.call("main.inbox.others-follow-notice");
      expect(res2.done).toBe(true);
      expect(res2.writes).toBe(0);
    }
  });

  test("9. pm-groups.member 移除本人、owner/最後一人轉人工、freedColors 上限", async () => {
    const table = loadLocationTable();

    {
      const db = createFakeFirestore({
        "pmGroups/g1": {
          ownerUid: BOB,
          memberUids: [BOB, UID, NEAR],
          memberCount: 3,
          memberColors: { [BOB]: 1, [UID]: 2, [NEAR]: 3 },
          freedColors: [5],
          lastMessageFromUid: BOB,
          seq: 9,
        },
      });
      const { call } = setupHandler(db, table, 1000000);
      const res = await call("main.pm-groups.member");
      expect(res.done).toBe(true);
      expect(res.writes).toBe(1);

      const dump = db.dump();
      expect(Object.keys(dump)).toEqual(["pmGroups/g1"]);
      const g = dump["pmGroups/g1"];
      expect(g.memberUids).toEqual([BOB, NEAR]);
      expect(g.memberCount).toBe(2);
      expect(g.memberColors).toEqual({ [BOB]: 1, [NEAR]: 3 });
      expect(g.freedColors).toEqual([5, 2]);
      expect(g.seq).toBe(9);
      expect(g.lastMessageFromUid).toBe(BOB);
    }

    {
      const db = createFakeFirestore({
        "pmGroups/g2": {
          ownerUid: UID,
          memberUids: [UID, BOB],
          memberCount: 2,
        },
      });
      const { call } = setupHandler(db, table, 1000000);
      await expect(
        call("main.pm-groups.member")
      ).rejects.toMatchObject({ code: "pm_group_owner_pending" });
    }

    {
      const db = createFakeFirestore({
        "pmGroups/g3": {
          ownerUid: BOB,
          memberUids: [UID],
          memberCount: 1,
        },
      });
      const { call } = setupHandler(db, table, 1000000);
      await expect(
        call("main.pm-groups.member")
      ).rejects.toMatchObject({ code: "pm_group_last_member" });
    }

    {
      const existing = [];
      for (let i = 1; i <= PM_GROUP_FREED_COLORS_MAX; i += 1) {
        existing.push(i);
      }
      const db = createFakeFirestore({
        "pmGroups/g4": {
          ownerUid: BOB,
          memberUids: [BOB, UID],
          memberCount: 2,
          memberColors: { [UID]: 7 },
          freedColors: existing,
        },
      });
      const { call } = setupHandler(db, table, 1000000);
      const res = await call("main.pm-groups.member");
      expect(res.done).toBe(true);
      const g = db.dump()["pmGroups/g4"];
      expect(g.freedColors.length).toBe(PM_GROUP_FREED_COLORS_MAX);
      expect(
        g.freedColors[PM_GROUP_FREED_COLORS_MAX - 1]
      ).toBe(7);
    }
  });

  test("10. last-from、member-added-by、legacy read-hidden、admin processing", async () => {
    const table = loadLocationTable();

    {
      const db = createFakeFirestore({
        "pmGroups/g1": {
          lastMessageFromUid: UID,
          lastMessageFromName: "Alice",
          lastMessagePreview: "hi",
        },
      });
      const { call } = setupHandler(db, table, 1000000);
      const res = await call("main.pm-groups.last-from");
      expect(res.done).toBe(true);
      const g = db.dump()["pmGroups/g1"];
      expectAnon(g.lastMessageFromUid);
      expect(g.lastMessageFromName).toBe(P);
      expect(g.lastMessagePreview).toBe("hi");
    }

    {
      const db = createFakeFirestore({
        [`pmGroups/g1/members/${BOB}`]: { addedByUid: UID },
        [`pmGroups/g1/members/${UID}`]: { addedByUid: UID },
        "tournaments/x/entries/y/members/z": { addedByUid: UID },
      });
      const { call } = setupHandler(db, table, 1000000);
      const res = await call("main.pm-groups.member-added-by");
      expect(res.done).toBe(true);
      expect(res.writes).toBe(1);
      const dump = db.dump();
      expectAnon(dump[`pmGroups/g1/members/${BOB}`].addedByUid);
      expect(dump[`pmGroups/g1/members/${UID}`].addedByUid).toBe(UID);
      expect(
        dump["tournaments/x/entries/y/members/z"].addedByUid
      ).toBe(UID);
    }

    {
      const db = createFakeFirestore({
        "messages/m1": {
          readBy: [UID, BOB],
          hiddenBy: [UID, NEAR],
        },
      });
      const { call } = setupHandler(db, table, 1000000);
      const res = await call("main.legacy-messages.read-hidden");
      expect(res.done).toBe(true);
      const m = db.dump()["messages/m1"];
      expect(m.readBy).toEqual([BOB]);
      expect(m.hiddenBy).toEqual([NEAR]);
    }

    {
      const db = createFakeFirestore({
        "adminMessages/m1": { processingBy: UID },
      });
      const { call } = setupHandler(db, table, 1000000);
      const res = await call("main.admin-messages.processing");
      expect(res.done).toBe(true);
      expectAnon(db.dump()["adminMessages/m1"].processingBy);
    }
  });

  test("11. 游標向下相容：既有位置不帶 child、child:null 合法、非法 child 從頭", async () => {
    const table = loadLocationTable();
    const entry = {
      query: {
        kind: "query",
        collection: "events",
        group: false,
        where: [
          { field: "createdByUid", op: "==", value: "{uid}" },
        ],
      },
    };

    {
      const db = createFakeFirestore({
        "events/e1": { createdByUid: UID },
        "events/e2": { createdByUid: UID },
      });
      const { call } = setupHandler(db, table, 1000000);
      // 讀數上限後半：management 每份最壞 3 讀（取頁＋交易重讀＋§3.1802 第 4 項 courseLink 配對讀），上限 3 剛好處理 1 份
      const res = await call("main.events.management", {
        entry,
        limits: { maxReads: 3, maxWrites: 100 },
      });
      expect(res.done).toBe(false);
      expect(res.scanCursor).toEqual({
        v: 1,
        q: 0,
        after: "e1",
        waited: false,
      });
      expect(
        Object.prototype.hasOwnProperty.call(res.scanCursor, "child")
      ).toBe(false);
    }

    for (const cursor of [
      { v: 1, q: 0, after: null, waited: false },
      { v: 1, q: 0, after: null, waited: false, child: null },
    ]) {
      const db = createFakeFirestore({
        "events/e1": { createdByUid: UID },
      });
      const { call } = setupHandler(db, table, 1000000);
      const res = await call("main.events.management", {
        entry,
        scanCursor: cursor,
      });
      expect(res.done).toBe(true);
      expect(res.writes).toBe(1);
    }

    {
      const db = createFakeFirestore({
        "events/e1": { createdByUid: UID },
      });
      const { call } = setupHandler(db, table, 1000000);
      const res = await call("main.events.management", {
        entry,
        scanCursor: {
          v: 1,
          q: 0,
          after: "e1",
          waited: false,
          child: 5,
        },
      });
      expect(res.done).toBe(true);
      expect(res.writes).toBe(1);
    }
  });

  test("12. 新 transform 對不含本人資料 skip，深凍結輸入不丟錯", () => {
    const env = makeEnv();
    const privateMsgPath = `users/${BOB}/pmThreads/c1/messages/m1`;
    const cases = [
      {
        fn: transformPmThreadPeer,
        skipData: { peerName: P, peerAvatar: "", peerDeleted: true },
        activeData: {
          peerName: "Alice",
          peerAvatar: "http://a",
          peerDeleted: false,
        },
        path: null,
      },
      {
        fn: transformMessageFrom,
        skipData: { fromUid: BOB, senderName: "A" },
        activeData: {
          fromUid: UID,
          senderName: "Alice",
          senderAvatar: "http://a",
        },
        path: privateMsgPath,
      },
      {
        fn: transformMessageTo,
        skipData: { toUid: BOB, recipientName: "A" },
        activeData: {
          toUid: UID,
          recipientName: "Alice",
          recipientAvatar: "http://a",
        },
        path: null,
      },
      {
        fn: transformRateLimitPeer,
        skipData: { perPeer: { [BOB]: 1 } },
        activeData: {
          perPeer: { [UID]: 3, [NEAR]: 1 },
          totalSent: 4,
        },
        path: null,
      },
      {
        fn: transformInboxFrom,
        skipData: { fromUid: BOB },
        activeData: {
          fromUid: UID,
          senderName: "Alice",
          meta: {
            fromUid: UID,
            requestId: `${UID}__${BOB}`,
          },
        },
        path: null,
      },
      {
        fn: transformInboxApplicant,
        skipData: { meta: { applicantUid: BOB } },
        activeData: {
          actionStatus: "pending",
          meta: { applicantUid: UID, applicantName: "Alice" },
        },
        path: null,
      },
      {
        fn: transformFollowNotice,
        skipData: { meta: { followers: [{ uid: BOB }] } },
        activeData: {
          meta: {
            count: 3,
            followers: [
              { uid: UID, n: "Alice" },
              { uid: NEAR, n: "N" },
            ],
          },
        },
        path: null,
      },
      {
        fn: transformPmGroupMember,
        skipData: { memberUids: [BOB], memberCount: 1 },
        activeData: {
          ownerUid: BOB,
          memberUids: [BOB, UID, NEAR],
          memberCount: 3,
          memberColors: { [UID]: 2 },
          freedColors: [],
        },
        path: null,
      },
      {
        fn: transformPmGroupLastFrom,
        skipData: { lastMessageFromUid: BOB },
        activeData: {
          lastMessageFromUid: UID,
          lastMessageFromName: "Alice",
        },
        path: null,
      },
      {
        fn: transformMemberAddedBy,
        skipData: { addedByUid: BOB },
        activeData: { addedByUid: UID },
        path: null,
      },
      {
        fn: transformLegacyReadHidden,
        skipData: { readBy: [BOB], hiddenBy: [NEAR] },
        activeData: {
          readBy: [UID, BOB],
          hiddenBy: [UID],
        },
        path: null,
      },
      {
        fn: transformAdminProcessing,
        skipData: { processingBy: BOB },
        activeData: { processingBy: UID },
        path: null,
      },
    ];

    for (const c of cases) {
      const skip = c.path
        ? c.fn(deepFreeze(c.skipData), env, c.path)
        : c.fn(deepFreeze(c.skipData), env);
      expect(skip).toEqual({ skip: true });

      const active = c.path
        ? c.fn(deepFreeze(c.activeData), env, c.path)
        : c.fn(deepFreeze(c.activeData), env);
      expect(active).toBeDefined();
    }
  });
});
