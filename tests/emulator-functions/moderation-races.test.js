"use strict";

// 用途：封鎖與檢舉的同時送出競爭測試，全部經 HTTP 呼叫模擬器上的 Callable。
// 執行方式：由外部啟動器在 emulators:exec --only functions,firestore,auth 內執行；
// 需 demo- 專案、私有埠、空的 CLOUDSDK_CONFIG 與不存在的 GOOGLE_APPLICATION_CREDENTIALS。

const crypto = require("crypto");
const {
  setup,
  teardown,
  uid,
  signIn,
  call,
  seedUser,
  seedSiteConfig,
  openConversation,
  makeFriends,
  threadMessageIds,
  waitQuiet,
  blockListOf,
  assertBlockConsistency,
  createTimeOf,
  isBefore,
  warmUp,
  resetDailyReportCounters,
  appendRaceLog,
} = require("./moderation-emu-helpers");

jest.setTimeout(240000);

let db;
let S2;

const randomAlnum = (n) => {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  const buf = crypto.randomBytes(n);
  let out = "";
  for (let i = 0; i < n; i += 1) {
    out += chars[buf[i] % chars.length];
  }
  return out;
};

const delayed = (fn) => (async () => {
  if (Math.random() < 0.5) await new Promise((r) => setImmediate(r));
  return fn();
})();

beforeAll(async () => {
  const ctx = await setup();
  db = ctx.db;
  await seedSiteConfig(db);
  // 檢舉通知只查前 20 位 super_admin：同一模擬器內先前執行留下的 super_admin 改回一般角色，讓本檔的 S2 一定收得到通知。
  const prevAdmins = await db.collection("users").where("role", "==", "super_admin").get();
  await Promise.all(prevAdmins.docs.map((d) => d.ref.update({ role: "user" })));
  await resetDailyReportCounters(db);
  S2 = uid(200, 1);
  await seedUser(db, S2, { role: "super_admin" });
  const tokS2 = await signIn(S2);
  await warmUp(tokS2);
});

afterAll(async () => {
  await teardown();
});

test("封鎖與私訊同時送出", async () => {
  const A = uid(101, 1);
  const B = uid(101, 2);
  await Promise.all([seedUser(db, A), seedUser(db, B)]);
  const tokA = await signIn(A);
  const tokB = await signIn(B);
  await makeFriends(A, B);
  const cid = await openConversation(db, A, B);

  const before = await threadMessageIds(db, A, cid);

  // 封鎖交易較短：隨機晚 0～200 ms 送出，讓「私訊先提交」與「封鎖先提交」兩種順序都會出現。
  const blockDelayMs = Math.floor(Math.random() * 200);
  const p1 = (async () => {
    await new Promise((r) => setTimeout(r, blockDelayMs));
    return call("socialAction", tokA, { action: "block", peerUid: B });
  })();
  const p2 = delayed(() => call("sendPrivateMessage", tokB, {
    toUid: A,
    body: "同時送出",
    clientMsgId: "race" + randomAlnum(12),
  }));

  const [r1, r2] = await Promise.allSettled([p1, p2]);
  expect(r1.status).toBe("fulfilled");
  expect(r2.status).toBe("fulfilled");

  const blk = r1.value;
  const pm = r2.value;
  expect(blk.ok).toBe(true);

  let pmOutcome;
  if (pm.ok) {
    pmOutcome = "ok";
    const after = await threadMessageIds(db, A, cid);
    expect(after.length).toBe(before.length + 1);
    expect(after).toContain(pm.result.messageId);

    const msgSnap = await db.doc(`users/${A}/pmThreads/${cid}/messages/${pm.result.messageId}`).get();
    const edgeSnap = await db.doc(`blockEdges/${A}__${B}`).get();
    expect(edgeSnap.exists).toBe(true);
    expect(isBefore(createTimeOf(msgSnap), createTimeOf(edgeSnap))).toBe(true);
  } else {
    pmOutcome = "denied";
    expect(pm.status).toBe("PERMISSION_DENIED");
    expect(pm.message).toBe("pm permission denied");
    const after = await threadMessageIds(db, A, cid);
    expect(after.slice().sort()).toEqual(before.slice().sort());
  }

  const later = await call("sendPrivateMessage", tokB, { toUid: A, body: "later" });
  expect(later.ok).toBe(false);
  expect(later.message).toBe("pm permission denied");

  appendRaceLog({ case: "block_vs_pm", pm: pmOutcome, blockDelayMs });
});

test("封鎖與好友邀請同時送出", async () => {
  const A = uid(102, 1);
  const B = uid(102, 2);
  await Promise.all([seedUser(db, A), seedUser(db, B)]);
  const tokA = await signIn(A);
  const tokB = await signIn(B);

  const p1 = call("socialAction", tokA, { action: "block", peerUid: B });
  const p2 = delayed(() => call("socialAction", tokB, { action: "request", peerUid: A }));

  const [r1, r2] = await Promise.allSettled([p1, p2]);
  expect(r1.status).toBe("fulfilled");
  expect(r2.status).toBe("fulfilled");

  const blk = r1.value;
  const req = r2.value;
  expect(blk.ok).toBe(true);

  let reqOutcome;
  if (req.ok) {
    reqOutcome = "ok";
  } else {
    reqOutcome = "rejected";
    expect(req.status).toBe("NOT_FOUND");
    expect(req.details.code).toBe("PEER_UNAVAILABLE");
  }

  const edge = await db.doc(`blockEdges/${A}__${B}`).get();
  expect(edge.exists).toBe(true);

  const reqDoc = await db.doc(`friendRequests/${B}__${A}`).get();
  if (reqDoc.exists) {
    expect(reqDoc.data().status).not.toBe("pending");
    if (reqDoc.data().inboxMsgId) {
      const inbox = await db.doc(`users/${A}/inbox/${reqDoc.data().inboxMsgId}`).get();
      if (inbox.exists) {
        expect(inbox.data().actionStatus).not.toBe("pending");
      }
    }
  }

  for (const [X, Y] of [[A, B], [B, A]]) {
    const g = await db.doc(`socialGraph/${X}`).get();
    const data = g.data() || {};
    const entries = data.entries || {};
    expect(entries[Y]?.fr).not.toBe(true);
    expect(entries[Y]?.f).not.toBe(true);
    expect((data.pendingIn || {})[Y]).toBeUndefined();
    expect((data.pendingOut || {})[Y]).toBeUndefined();
  }

  appendRaceLog({ case: "block_vs_request", request: reqOutcome });
});

test("封鎖與接受邀請同時送出", async () => {
  const A = uid(103, 1);
  const B = uid(103, 2);
  await Promise.all([seedUser(db, A), seedUser(db, B)]);
  const tokA = await signIn(A);
  const tokB = await signIn(B);

  const req = await call("socialAction", tokB, { action: "request", peerUid: A });
  expect(req.ok).toBe(true);

  const p1 = call("socialAction", tokA, { action: "block", peerUid: B });
  const p2 = delayed(() => call("socialAction", tokA, { action: "accept", peerUid: B }));

  const [r1, r2] = await Promise.allSettled([p1, p2]);
  expect(r1.status).toBe("fulfilled");
  expect(r2.status).toBe("fulfilled");

  const blk = r1.value;
  const acc = r2.value;
  expect(blk.ok).toBe(true);

  let acceptOutcome;
  if (acc.ok) {
    acceptOutcome = "ok";
  } else {
    expect(acc.status).toBe("FAILED_PRECONDITION");
    expect(["BLOCKED_BY_YOU", "NOT_PENDING"]).toContain(acc.details.code);
    acceptOutcome = acc.details.code;
  }

  const edge = await db.doc(`blockEdges/${A}__${B}`).get();
  expect(edge.exists).toBe(true);

  const reqDoc = await db.doc(`friendRequests/${B}__${A}`).get();
  if (reqDoc.exists) {
    expect(reqDoc.data().status).not.toBe("pending");
  }

  for (const [X, Y] of [[A, B], [B, A]]) {
    const g = await db.doc(`socialGraph/${X}`).get();
    const data = g.data() || {};
    const entries = data.entries || {};
    expect(entries[Y]?.fr).not.toBe(true);
    expect(entries[Y]?.f).not.toBe(true);
    expect((data.pendingIn || {})[Y]).toBeUndefined();
    expect((data.pendingOut || {})[Y]).toBeUndefined();
  }

  appendRaceLog({ case: "block_vs_accept", accept: acceptOutcome });
});

test("兩人同時第一次檢舉同一對象", async () => {
  const R1 = uid(104, 1);
  const R2 = uid(104, 2);
  const X = uid(104, 3);
  await Promise.all([seedUser(db, R1), seedUser(db, R2), seedUser(db, X)]);
  const tR1 = await signIn(R1);
  const tR2 = await signIn(R2);

  const p1 = call("submitReport", tR1, { targetType: "user", uid: X, reason: "spam" });
  const p2 = delayed(() => call("submitReport", tR2, { targetType: "user", uid: X, reason: "spam" }));

  const [r1, r2] = await Promise.allSettled([p1, p2]);
  expect(r1.status).toBe("fulfilled");
  expect(r2.status).toBe("fulfilled");
  expect(r1.value.ok).toBe(true);
  expect(r2.value.ok).toBe(true);

  const targetKey = "user:" + X;
  const reportsSnap = await db.collection("reports").where("targetKey", "==", targetKey).get();
  expect(reportsSnap.size).toBe(2);

  const targetsSnap = await db.collection("reportTargets").where("targetKey", "==", targetKey).get();
  expect(targetsSnap.size).toBe(1);
  const targetDoc = targetsSnap.docs[0];
  const targetData = targetDoc.data();
  expect(targetData.count).toBe(2);
  expect(targetData.status).toBe("open");

  const cycles = reportsSnap.docs.map((d) => d.data().cycle);
  expect(new Set(cycles).size).toBe(1);
  const cycle = targetData.cycle;

  await waitQuiet();

  const targetIdPrefix = targetDoc.id.slice(0, 16);
  const expectedInboxId = "rpt_" + targetIdPrefix + "_" + cycle;
  const expectedDoc = await db.doc(`users/${S2}/inbox/${expectedInboxId}`).get();
  expect(expectedDoc.exists).toBe(true);

  const inboxSnap = await db.collection("users").doc(S2).collection("inbox").get();
  const rptDocs = inboxSnap.docs.filter((d) => d.id.startsWith("rpt_") && d.id.includes(targetIdPrefix));
  expect(rptDocs.length).toBe(1);

  appendRaceLog({ case: "two_first_reports", count: targetData.count });
});

test("頻率上限邊界：第 5、6 筆同時送出", async () => {
  const Q = uid(105, 1);
  const T = [1, 2, 3, 4, 5, 6].map((i) => uid(105, 10 + i));
  await Promise.all([seedUser(db, Q), ...T.map((t) => seedUser(db, t))]);
  const tQ = await signIn(Q);

  for (let i = 0; i < 4; i += 1) {
    const r = await call("submitReport", tQ, { targetType: "user", uid: T[i], reason: "spam" });
    expect(r.ok).toBe(true);
  }

  const p1 = call("submitReport", tQ, { targetType: "user", uid: T[4], reason: "spam" });
  const p2 = delayed(() => call("submitReport", tQ, { targetType: "user", uid: T[5], reason: "spam" }));

  const [r1, r2] = await Promise.allSettled([p1, p2]);
  expect(r1.status).toBe("fulfilled");
  expect(r2.status).toBe("fulfilled");

  const results = [r1.value, r2.value];
  const okCount = results.filter((r) => r.ok).length;
  const errCount = results.filter((r) => !r.ok).length;
  expect(okCount).toBe(1);
  expect(errCount).toBe(1);

  const err = results.find((r) => !r.ok);
  expect(err.status).toBe("RESOURCE_EXHAUSTED");
  expect(err.details.code).toBe("REPORT_RATE_LIMITED");

  const reports = await db.collection("reports").where("reporterUid", "==", Q).get();
  expect(reports.size).toBe(5);

  const throttle = await db.doc(`reportThrottle/${Q}`).get();
  expect(throttle.exists).toBe(true);
  expect(throttle.data().sentAtMs.length).toBe(5);

  appendRaceLog({ case: "rate_boundary", okCount });
});

test("封鎖與解除連按", async () => {
  const A = uid(106, 1);
  const B = uid(106, 2);
  await Promise.all([seedUser(db, A), seedUser(db, B)]);
  const tokA = await signIn(A);

  const mk = (action) => delayed(() => call("socialAction", tokA, { action, peerUid: B }));
  const promises = [mk("block"), mk("unblock"), mk("block"), mk("unblock"), mk("block")];

  const results = await Promise.allSettled(promises);
  for (const r of results) {
    expect(r.status).toBe("fulfilled");
    expect(r.value.ok).toBe(true);
  }

  await assertBlockConsistency(db, [A]);

  const list = await blockListOf(db, A);
  expect([0, 1]).toContain(list.keys.length);

  const edge = await db.doc(`blockEdges/${A}__${B}`).get();
  const edgeExists = edge.exists;
  expect(list.keys.length === 1).toBe(edgeExists);

  appendRaceLog({ case: "block_toggle", finalBlocked: edgeExists });
});
