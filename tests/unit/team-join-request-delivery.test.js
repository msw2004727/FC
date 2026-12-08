"use strict";

// club-unify §10 A：deliverToInbox 的入隊申請交易（team-join-request-delivery.js）。
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { createTeamJoinRequestDelivery, COOLDOWN_MS } = require("../../functions/team-join-request-delivery");

// 用正式的 isTeamStaffForData（含舊格式幹部欄位）。
const indexSource = fs.readFileSync(path.join(__dirname, "../../functions/index.js"), "utf8");
const context = {};
vm.runInNewContext(indexSource.slice(indexSource.indexOf("function isTeamStaffForData("),
  indexSource.indexOf("function getEduCourseRosterAgentUids(")), context);

class HttpsError extends Error {
  constructor(code, message, details) { super(message); this.code = code; this.details = details; }
}
class FakeTimestamp {
  constructor(ms) { this.ms = ms; Object.freeze(this); }
  static fromMillis(ms) { return new FakeTimestamp(ms); }
  toMillis() { return this.ms; }
}
const clone = value => {
  if (value === undefined || value === null || typeof value !== "object" || value instanceof FakeTimestamp) return value;
  if (Array.isArray(value)) return value.map(clone);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)]));
};

const NOW = 1800000000000;
const HOUR = 60 * 60 * 1000;
const GROUP = "tjr_1800000000000_abc1";
const G_OLD = "tjr_1790000000000_old1";
const JR = "teams/tm_test/joinRequests/applicant";
const INBOX_ID = "msg_1800000000000_ab12";
const inboxPath = uid => `users/${uid}/inbox/${INBOX_ID}`;
const MESSAGE = { id: INBOX_ID, actionType: "team_join_request", actionStatus: "pending", meta: { groupId: GROUP } };

function harness(seed = {}) {
  const store = new Map(Object.entries({
    "teams/tm_test": { id: "tm_test", name: "Test FC", captainUid: "cap", coachUids: ["coach"] },
    ...seed,
  }).map(([key, value]) => [key, clone(value)]));
  const writes = [];
  const doc = key => ({ path: key, id: key.split("/").pop(), collection: name => ({ doc: id => doc(`${key}/${name}/${id}`) }) });
  const db = {
    collection: name => ({ doc: id => doc(`${name}/${id}`) }),
    runTransaction: jest.fn(async callback => {
      const pending = [];
      const tx = {
        get: async ref => {
          if (pending.length) throw new Error("Read after write");
          return { exists: store.has(ref.path), data: () => clone(store.get(ref.path)) };
        },
        create: (ref, data) => pending.push({ op: "create", path: ref.path, data: clone(data) }),
        set: (ref, data) => pending.push({ op: "set", path: ref.path, data: clone(data) }),
        update: (ref, data) => pending.push({ op: "update", path: ref.path, data: clone(data) }),
        delete: ref => pending.push({ op: "delete", path: ref.path }),
      };
      const result = await callback(tx);
      pending.forEach(write => {
        if (write.op === "create" && store.has(write.path)) throw new Error("ALREADY_EXISTS");
        if (write.op === "delete") { store.delete(write.path); writes.push(write); return; }
        store.set(write.path, write.op === "update" ? { ...store.get(write.path), ...write.data } : write.data);
        writes.push(write);
      });
      return result;
    }),
  };
  // 替身：文件代號直查，查無再找唯一公開代號（同 resolveTeamSnapshot 的語意）。
  const getTeamDocByTeamIdInTransaction = jest.fn(async (tx, teamId) => {
    if (store.has(`teams/${teamId}`)) return { docId: teamId, data: clone(store.get(`teams/${teamId}`)) };
    const hits = [...store.entries()].filter(([key, value]) => /^teams\/[^/]+$/.test(key) && value.id === teamId);
    return hits.length === 1 ? { docId: hits[0][0].split("/")[1], data: clone(hits[0][1]) } : null;
  });
  let nowMs = NOW;
  const delivery = createTeamJoinRequestDelivery({
    db, HttpsError, Timestamp: FakeTimestamp, getTeamDocByTeamIdInTransaction,
    isTeamStaffForData: context.isTeamStaffForData, now: () => nowMs,
  });
  const deliver = (targetUid = "cap", patch = {}) => delivery.deliver({
    targetUid, applicantUid: "applicant", teamId: "tm_test", groupId: GROUP,
    inboxRef: doc(inboxPath(targetUid)), inboxMessage: { ...MESSAGE, meta: { ...MESSAGE.meta, groupId: patch.groupId || GROUP } },
    ...patch,
  });
  const reconcile = (patch = {}) => delivery.reconcileAfterGroupSync({
    teamId: "tm_test", applicantUid: "applicant", groupId: GROUP, newStatus: "approved", reviewerName: "R2", ...patch,
  });
  return { deliver, reconcile, store, writes, get: key => clone(store.get(key)), setNow: ms => { nowMs = ms; } };
}

const jr = (patch = {}) => ({
  applicantUid: "applicant", groupId: GROUP, previousGroupIds: [], deliveredTo: ["cap"], status: "pending",
  requestedAt: FakeTimestamp.fromMillis(NOW - HOUR), reviewedAt: null, reviewerName: null, expiresAt: null, ...patch,
});
const fresh = targetUid => ({
  applicantUid: "applicant", groupId: GROUP, previousGroupIds: [], deliveredTo: [targetUid], status: "pending",
  requestedAt: FakeTimestamp.fromMillis(NOW), reviewedAt: null, reviewerName: null, expiresAt: null,
});

async function expectNoWrites(h, promise, code, message, details) {
  const error = await promise.then(() => null, err => err);
  expect(error).toBeInstanceOf(HttpsError);
  expect(error).toMatchObject({ code, message });
  if (details !== undefined) expect(error.details).toEqual(details);
  expect(h.writes).toEqual([]);
}

describe("team join request delivery (club-unify §10 A)", () => {
  test("cooldown constant matches FC-B JOIN_REQUEST_COOLDOWN_MS (24h)", () => {
    expect(COOLDOWN_MS).toBe(24 * HOUR);
  });
  test("no central doc: creates inbox copy and a fresh pending doc", async () => {
    const h = harness();
    await expect(h.deliver()).resolves.toEqual({ delivered: 1 });
    expect(h.get(inboxPath("cap"))).toEqual(MESSAGE);
    expect(h.get(JR)).toEqual(fresh("cap"));
    expect(Object.keys(h.get(JR))).not.toEqual(expect.arrayContaining(["applicantName"]));
    expect(Object.keys(h.get(JR))).not.toContain("reviewerUid");
    expect(h.writes.map(w => w.op)).toEqual(["create", "set"]);
  });
  test.each([["approved"], ["withdrawn"], ["weird"], [undefined]])("status %s is treated as new (overwrite)", async status => {
    const h = harness({ [JR]: jr({ status, groupId: G_OLD, previousGroupIds: [G_OLD], applicantName: "x" }) });
    await expect(h.deliver()).resolves.toEqual({ delivered: 1 });
    expect(h.get(JR)).toEqual(fresh("cap"));
  });
  test("pending, same round, target already delivered: writes nothing (idempotent), even with a new inbox id", async () => {
    const h = harness({ [JR]: jr() });
    await expect(h.deliver("cap", { inboxRef: { path: "users/cap/inbox/other_id" } })).resolves.toEqual({ delivered: 0 });
    expect(h.writes).toEqual([]);
    expect(h.store.has("users/cap/inbox/other_id")).toBe(false);
  });
  test("pending, same round, new target: appends to deliveredTo only", async () => {
    const h = harness({ [JR]: jr() });
    await expect(h.deliver("coach")).resolves.toEqual({ delivered: 1 });
    expect(h.get(JR)).toEqual(jr({ deliveredTo: ["cap", "coach"] }));
    expect(h.writes.find(w => w.path === JR)).toEqual({ op: "update", path: JR, data: { deliveredTo: ["cap", "coach"] } });
  });
  test.each([[HOUR, 23], [23 * HOUR + 1, 1], [0, 24], [24 * HOUR - 1, 1]])("pending, different round, %i ms elapsed: JOIN_REQUEST_PENDING retryAfterHours=%i", async (elapsed, hours) => {
    const h = harness({ [JR]: jr({ groupId: G_OLD, requestedAt: FakeTimestamp.fromMillis(NOW - elapsed) }) });
    await expectNoWrites(h, h.deliver(), "failed-precondition", "JOIN_REQUEST_PENDING", { retryAfterHours: hours });
  });
  test("pending, different round, 24h passed: starts a new round and records the old one", async () => {
    const h = harness({ [JR]: jr({ groupId: G_OLD, deliveredTo: ["cap", "coach"], requestedAt: FakeTimestamp.fromMillis(NOW - 24 * HOUR) }) });
    await expect(h.deliver("coach")).resolves.toEqual({ delivered: 1 });
    expect(h.get(JR)).toEqual({
      applicantUid: "applicant", groupId: GROUP, previousGroupIds: [G_OLD], deliveredTo: ["coach"], status: "pending",
      requestedAt: FakeTimestamp.fromMillis(NOW), reviewedAt: null, reviewerName: null, expiresAt: null,
    });
  });
  test("previousGroupIds keeps the newest 5 rounds, de-duplicated", async () => {
    const prev = ["tjr_1700000000001_p1", "tjr_1700000000002_p2", "tjr_1700000000001_p1", "tjr_1700000000003_p3",
      "tjr_1700000000004_p4", "tjr_1700000000005_p5", "tjr_1700000000006_p6"];
    const h = harness({ [JR]: jr({ groupId: G_OLD, previousGroupIds: prev, requestedAt: FakeTimestamp.fromMillis(NOW - 25 * HOUR) }) });
    await h.deliver();
    expect(h.get(JR).previousGroupIds).toEqual([G_OLD, "tjr_1700000000001_p1", "tjr_1700000000002_p2",
      "tjr_1700000000003_p3", "tjr_1700000000004_p4"]);
  });
  test.each([["missing", null], ["number", NOW], ["string", "2026-01-01"]])("bad requestedAt (%s) counts as 24h passed", async (_name, requestedAt) => {
    const h = harness({ [JR]: jr({ groupId: G_OLD, requestedAt }) });
    await expect(h.deliver()).resolves.toEqual({ delivered: 1 });
    expect(h.get(JR)).toMatchObject({ groupId: GROUP, previousGroupIds: [G_OLD], requestedAt: FakeTimestamp.fromMillis(NOW) });
  });
  test.each([[HOUR, 23], [24 * HOUR - 1, 1]])("rejected, %i ms since review: JOIN_REQUEST_COOLDOWN retryAfterHours=%i", async (elapsed, hours) => {
    const h = harness({ [JR]: jr({ status: "rejected", reviewedAt: FakeTimestamp.fromMillis(NOW - elapsed) }) });
    await expectNoWrites(h, h.deliver(), "failed-precondition", "JOIN_REQUEST_COOLDOWN", { retryAfterHours: hours });
  });
  test("rejected, 24h passed: overwrites as a new request without carrying the rejected round", async () => {
    const h = harness({ [JR]: jr({ groupId: G_OLD, previousGroupIds: ["tjr_1700000000001_p1"], status: "rejected",
      reviewedAt: FakeTimestamp.fromMillis(NOW - 24 * HOUR), reviewerName: "R", expiresAt: FakeTimestamp.fromMillis(NOW + 1) }) });
    await expect(h.deliver()).resolves.toEqual({ delivered: 1 });
    expect(h.get(JR)).toEqual(fresh("cap"));
  });
  test("rejected with bad reviewedAt counts as 24h passed", async () => {
    const h = harness({ [JR]: jr({ status: "rejected", reviewedAt: "bad" }) });
    await expect(h.deliver()).resolves.toEqual({ delivered: 1 });
  });
  test("recipient is re-checked inside the transaction", async () => {
    const h = harness();
    await expectNoWrites(h, h.deliver("stranger"), "permission-denied", "RECIPIENT_NOT_TEAM_STAFF");
  });
  test("missing team is permission-denied TEAM_NOT_FOUND", async () => {
    const h = harness(); h.store.delete("teams/tm_test");
    await expectNoWrites(h, h.deliver(), "permission-denied", "TEAM_NOT_FOUND");
  });
  test("existing inbox id is already-exists MESSAGE_ID_ALREADY_EXISTS", async () => {
    const h = harness({ [inboxPath("cap")]: { id: INBOX_ID } });
    await expectNoWrites(h, h.deliver(), "already-exists", "MESSAGE_ID_ALREADY_EXISTS");
    expect(h.store.has(JR)).toBe(false);
  });
  test("legacy team sent by public id: central doc is keyed by document id", async () => {
    const h = harness({ "teams/legacy_doc": { id: "L_public", captainUid: "cap" } });
    await expect(h.deliver("cap", { teamId: "L_public" })).resolves.toEqual({ delivered: 1 });
    expect(h.get("teams/legacy_doc/joinRequests/applicant")).toEqual(fresh("cap"));
    expect(h.store.has(JR)).toBe(false);
    expect(h.store.has("teams/L_public/joinRequests/applicant")).toBe(false);
  });
});

// 退修 r2 (3)：申請人已是本隊成員 → 不建也不改集中文件，副本照常投遞；同一輪剛被拒仍回冷卻。
describe("deliver: applicant already a member (r2)", () => {
  test("same round delivered after approval: copy is created, central doc is not rebuilt", async () => {
    const h = harness();
    await expect(h.deliver("coach", { applicantTeamIds: ["tm_test"] })).resolves.toEqual({ delivered: 1 });
    expect(h.store.has(inboxPath("coach"))).toBe(true);
    expect(h.store.has(JR)).toBe(false);
    expect(h.writes.map(w => w.op)).toEqual(["create"]);
  });
  test("member by public id of a legacy team: central doc is not created", async () => {
    const h = harness({ "teams/legacy_doc": { id: "L_public", captainUid: "cap" } });
    await expect(h.deliver("cap", { teamId: "legacy_doc", applicantTeamIds: ["L_public"] })).resolves.toEqual({ delivered: 1 });
    expect(h.store.has("teams/legacy_doc/joinRequests/applicant")).toBe(false);
  });
  test("existing pending central doc is left untouched", async () => {
    const h = harness({ [JR]: jr() });
    await expect(h.deliver("coach", { applicantTeamIds: ["tm_test"] })).resolves.toEqual({ delivered: 1 });
    expect(h.get(JR)).toEqual(jr());
  });
  test("same round just rejected: still JOIN_REQUEST_COOLDOWN", async () => {
    const h = harness({ [JR]: jr({ status: "rejected", reviewedAt: FakeTimestamp.fromMillis(NOW - HOUR) }) });
    await expectNoWrites(h, h.deliver("coach", { applicantTeamIds: ["tm_test"] }), "failed-precondition",
      "JOIN_REQUEST_COOLDOWN", { retryAfterHours: 23 });
  });
  test("membership in another team does not skip the central doc", async () => {
    const h = harness();
    await expect(h.deliver("cap", { applicantTeamIds: ["other_team"] })).resolves.toEqual({ delivered: 1 });
    expect(h.get(JR)).toEqual(fresh("cap"));
  });
});

// 退修 r2 (2)：syncGroupActionStatus 後的集中文件對帳。
describe("reconcileAfterGroupSync (r2)", () => {
  test("approved: pending central doc containing the round is deleted", async () => {
    const h = harness({ [JR]: jr() });
    await expect(h.reconcile()).resolves.toEqual({ reconciled: true });
    expect(h.store.has(JR)).toBe(false);
  });
  test("approved on a previous round still clears the central doc", async () => {
    const h = harness({ [JR]: jr({ groupId: G_OLD, previousGroupIds: [GROUP] }) });
    await expect(h.reconcile()).resolves.toEqual({ reconciled: true });
    expect(h.store.has(JR)).toBe(false);
  });
  test("rejected: central doc becomes rejected with cooldown and 30-day expiry", async () => {
    const h = harness({ [JR]: jr() });
    await expect(h.reconcile({ newStatus: "rejected" })).resolves.toEqual({ reconciled: true });
    expect(h.get(JR)).toEqual({ ...jr(), status: "rejected", reviewedAt: FakeTimestamp.fromMillis(NOW),
      reviewerName: "R2", expiresAt: FakeTimestamp.fromMillis(NOW + 30 * 24 * HOUR) });
    h.writes.length = 0;
    await expectNoWrites(h, h.deliver("coach"), "failed-precondition", "JOIN_REQUEST_COOLDOWN", { retryAfterHours: 24 });
  });
  test("[退修 r3] rejected on a previous round: central doc untouched, still the newer pending round", async () => {
    const seed = jr({ groupId: G_OLD, previousGroupIds: [GROUP] });
    const h = harness({ [JR]: seed });
    await expect(h.reconcile({ newStatus: "rejected" })).resolves.toEqual({ reconciled: false });
    expect(h.get(JR)).toEqual(seed);
    expect(h.writes).toEqual([]);
  });
  test("[退修 r3] reviewerName is trimmed and capped at 80 chars; non-string becomes empty", async () => {
    const h = harness({ [JR]: jr() });
    await h.reconcile({ newStatus: "rejected", reviewerName: `  ${"名".repeat(100)}  ` });
    expect(h.get(JR).reviewerName).toBe("名".repeat(80));
    const h2 = harness({ [JR]: jr() });
    await h2.reconcile({ newStatus: "rejected", reviewerName: { evil: true } });
    expect(h2.get(JR).reviewerName).toBe("");
  });
  test("ignored is never reconciled", async () => {
    const h = harness({ [JR]: jr() });
    await expect(h.reconcile({ newStatus: "ignored" })).resolves.toEqual({ reconciled: false });
    expect(h.get(JR)).toEqual(jr());
    expect(h.writes).toEqual([]);
  });
  test("rounds not containing this groupId: central doc untouched", async () => {
    const h = harness({ [JR]: jr({ groupId: G_OLD }) });
    await expect(h.reconcile({ newStatus: "rejected" })).resolves.toEqual({ reconciled: false });
    expect(h.get(JR)).toEqual(jr({ groupId: G_OLD }));
  });
  test("already rejected central doc is not rewritten", async () => {
    const seed = jr({ status: "rejected", reviewedAt: FakeTimestamp.fromMillis(NOW - HOUR) });
    const h = harness({ [JR]: seed });
    await expect(h.reconcile()).resolves.toEqual({ reconciled: false });
    expect(h.get(JR)).toEqual(seed);
  });
  test("missing central doc or team: no writes", async () => {
    const h = harness();
    await expect(h.reconcile()).resolves.toEqual({ reconciled: false });
    h.store.delete("teams/tm_test");
    await expect(h.reconcile()).resolves.toEqual({ reconciled: false });
    expect(h.writes).toEqual([]);
  });
  test("legacy team by public id: reconciles the document-id central doc", async () => {
    const path = "teams/legacy_doc/joinRequests/applicant";
    const h = harness({ "teams/legacy_doc": { id: "L_public", captainUid: "cap" }, [path]: jr() });
    await expect(h.reconcile({ teamId: "L_public" })).resolves.toEqual({ reconciled: true });
    expect(h.store.has(path)).toBe(false);
  });
});
