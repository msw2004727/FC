"use strict";

// 用途：封鎖與檢舉的功能流程測試，全部經 HTTP 呼叫模擬器上的 Callable。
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
  blockListOf,
  assertBlockConsistency,
  waitQuiet,
  warmUp,
  resetDailyReportCounters,
} = require("./moderation-emu-helpers");

jest.setTimeout(180000);

let db;
let S;

const opId = () => "op" + crypto.randomBytes(5).toString("hex");

beforeAll(async () => {
  const ctx = await setup();
  db = ctx.db;
  await seedSiteConfig(db);
  await resetDailyReportCounters(db);
  S = uid(0, 1);
  await seedUser(db, S, { role: "super_admin" });
  const tokS = await signIn(S);
  await warmUp(tokS);
});

afterAll(async () => {
  await teardown();
});

test("封鎖後對方的各種操作都被拒，且回應與未封鎖時被拒相同", async () => {
  const A = uid(1, 1);
  const B = uid(1, 2);
  const C = uid(1, 3);
  const D = uid(1, 4);
  const Ghost = uid(1, 99);
  await Promise.all([seedUser(db, A), seedUser(db, B), seedUser(db, C), seedUser(db, D)]);
  const tokA = await signIn(A);
  const tokB = await signIn(B);
  const tokD = await signIn(D);

  await makeFriends(A, B);
  await makeFriends(B, C);
  const cidAB = await openConversation(db, A, B);

  const pm1 = await call("sendPrivateMessage", tokB, { toUid: A, body: "你好" });
  expect(pm1.ok).toBe(true);
  const msg1 = pm1.result.messageId;

  const baselinePm = await call("sendPrivateMessage", tokD, { toUid: A, body: "hi" });
  expect(baselinePm.ok).toBe(false);
  const baselinePeer = await call("socialAction", tokD, { action: "follow", peerUid: Ghost });
  expect(baselinePeer.ok).toBe(false);
  expect(baselinePeer.details.code).toBe("PEER_UNAVAILABLE");

  const blk = await call("socialAction", tokA, { action: "block", peerUid: B });
  expect(blk.ok).toBe(true);
  expect(blk.result.blocked).toBe(true);
  expect(blk.result.blockCount).toBe(1);

  const pick = (r) => ({ status: r.status, message: r.message, details: r.details });

  const bPmA = await call("sendPrivateMessage", tokB, { toUid: A, body: "x" });
  expect(pick(bPmA)).toEqual(pick(baselinePm));
  const aPmB = await call("sendPrivateMessage", tokA, { toUid: B, body: "x" });
  expect(pick(aPmB)).toEqual(pick(baselinePm));

  const bFollowA = await call("socialAction", tokB, { action: "follow", peerUid: A });
  expect(pick(bFollowA)).toEqual(pick(baselinePeer));
  expect(bFollowA.details.code).toBe("PEER_UNAVAILABLE");
  const bReqA = await call("socialAction", tokB, { action: "request", peerUid: A });
  expect(pick(bReqA)).toEqual(pick(baselinePeer));

  const aFollowB = await call("socialAction", tokA, { action: "follow", peerUid: B });
  expect(aFollowB.ok).toBe(false);
  expect(aFollowB.status).toBe("FAILED_PRECONDITION");
  expect(aFollowB.details.code).toBe("BLOCKED_BY_YOU");

  const react = await call("reactPrivateMessage", tokB, {
    conversationId: cidAB,
    messageId: msg1,
    reaction: "like",
  });
  expect(react.ok).toBe(false);
  expect(react.status).toBe("PERMISSION_DENIED");
  expect(react.message).toBe("pm permission denied");

  const grpInviteA = await call("pmGroupAction", tokB, {
    action: "create",
    name: "測試群組",
    memberUids: [A],
    clientOpId: opId(),
  });
  expect(grpInviteA.ok).toBe(false);
  expect(grpInviteA.details.code).toBe("CANNOT_JOIN");

  const grp1 = await call("pmGroupAction", tokB, {
    action: "create",
    name: "測試群組",
    memberUids: [C],
    clientOpId: opId(),
  });
  expect(grp1.ok).toBe(true);
  const gid = grp1.result.groupId;

  const addA = await call("pmGroupAction", tokB, {
    action: "addMembers",
    groupId: gid,
    memberUids: [A],
  });
  expect(addA.ok).toBe(true);
  expect(addA.result.skipped).toContainEqual({ uid: A, reason: "not-friend" });
  expect(addA.result.added).not.toContain(A);

  const edge = await db.doc(`blockEdges/${A}__${B}`).get();
  expect(edge.exists).toBe(true);
  const listA = await blockListOf(db, A);
  expect(listA.keys).toEqual([B]);

  const aGraph = await db.doc(`socialGraph/${A}`).get();
  const aEntries = (aGraph.data() || {}).entries || {};
  expect(aEntries[B]?.fr).not.toBe(true);
  expect(aEntries[B]?.f).not.toBe(true);
  const bGraph = await db.doc(`socialGraph/${B}`).get();
  const bEntries = (bGraph.data() || {}).entries || {};
  expect(bEntries[A]?.fr).not.toBe(true);
  expect(bEntries[A]?.f).not.toBe(true);

  const unblk = await call("socialAction", tokA, { action: "unblock", peerUid: B });
  expect(unblk.ok).toBe(true);
  expect(unblk.result.blocked).toBe(false);
  expect(unblk.result.blockCount).toBe(0);

  const pmAfter = await call("sendPrivateMessage", tokB, { toUid: A, body: "再來" });
  expect(pmAfter.ok).toBe(true);

  const aGraph2 = await db.doc(`socialGraph/${A}`).get();
  const aEntries2 = (aGraph2.data() || {}).entries || {};
  expect(aEntries2[B]?.fr).not.toBe(true);

  const edge2 = await db.doc(`blockEdges/${A}__${B}`).get();
  expect(edge2.exists).toBe(false);
});

test("封鎖時清掉待處理的好友邀請，收件匣邀請狀態改為取消", async () => {
  const A = uid(2, 1);
  const E = uid(2, 2);
  const F = uid(2, 3);
  const A2 = uid(2, 4);
  await Promise.all([seedUser(db, A), seedUser(db, E), seedUser(db, F), seedUser(db, A2)]);
  const tokA = await signIn(A);
  const tokE = await signIn(E);
  const tokF = await signIn(F);
  const tokA2 = await signIn(A2);

  const req1 = await call("socialAction", tokA, { action: "request", peerUid: E });
  expect(req1.ok).toBe(true);
  const reqDoc1 = await db.doc(`friendRequests/${A}__${E}`).get();
  expect(reqDoc1.exists).toBe(true);
  const inboxMsgId1 = reqDoc1.data().inboxMsgId;
  expect(inboxMsgId1).toBeTruthy();

  const blk1 = await call("socialAction", tokA, { action: "block", peerUid: E });
  expect(blk1.ok).toBe(true);

  const reqDoc1b = await db.doc(`friendRequests/${A}__${E}`).get();
  expect(reqDoc1b.data().status).toBe("cancelled");
  const inboxDoc1 = await db.doc(`users/${E}/inbox/${inboxMsgId1}`).get();
  expect(inboxDoc1.data().actionStatus).toBe("cancelled");

  const acc = await call("socialAction", tokE, { action: "accept", peerUid: A });
  expect(acc.ok).toBe(false);
  expect(acc.status).toBe("NOT_FOUND");
  expect(acc.details.code).toBe("PEER_UNAVAILABLE");

  const req2 = await call("socialAction", tokF, { action: "request", peerUid: A2 });
  expect(req2.ok).toBe(true);
  const reqDoc2 = await db.doc(`friendRequests/${F}__${A2}`).get();
  expect(reqDoc2.exists).toBe(true);
  const inboxMsgId2 = reqDoc2.data().inboxMsgId;
  expect(inboxMsgId2).toBeTruthy();

  const blk2 = await call("socialAction", tokA2, { action: "block", peerUid: F });
  expect(blk2.ok).toBe(true);

  const reqDoc2b = await db.doc(`friendRequests/${F}__${A2}`).get();
  expect(reqDoc2b.data().status).toBe("cancelled");
  const inboxDoc2 = await db.doc(`users/${A2}/inbox/${inboxMsgId2}`).get();
  expect(inboxDoc2.data().actionStatus).toBe("cancelled");

  for (const [X, Y] of [[A, E], [E, A], [F, A2], [A2, F]]) {
    const g = await db.doc(`socialGraph/${X}`).get();
    const data = g.data() || {};
    expect((data.pendingIn || {})[Y]).toBeUndefined();
    expect((data.pendingOut || {})[Y]).toBeUndefined();
  }
});

test("封鎖邊存在但好友關係仍在時，群組與私訊仍視同封鎖；伺服器開關關閉時回到原本行為", async () => {
  const A = uid(3, 1);
  const B = uid(3, 2);
  const C = uid(3, 3);
  await Promise.all([seedUser(db, A), seedUser(db, B), seedUser(db, C)]);
  const tokB = await signIn(B);
  await makeFriends(A, B);
  await openConversation(db, A, B);
  await makeFriends(B, C);

  await db.doc(`blockEdges/${A}__${B}`).set({
    blockerUid: A,
    blockedUid: B,
    createdAt: Date.now(),
  });

  const grp = await call("pmGroupAction", tokB, {
    action: "create",
    name: "測試群組",
    memberUids: [C],
    clientOpId: opId(),
  });
  expect(grp.ok).toBe(true);
  const gid = grp.result.groupId;

  try {
    const addA = await call("pmGroupAction", tokB, {
      action: "addMembers",
      groupId: gid,
      memberUids: [A],
    });
    expect(addA.ok).toBe(true);
    expect(addA.result.skipped).toContainEqual({ uid: A, reason: "not-friend" });

    const createInvA = await call("pmGroupAction", tokB, {
      action: "create",
      name: "測試2",
      memberUids: [A],
      clientOpId: opId(),
    });
    expect(createInvA.ok).toBe(false);
    expect(createInvA.details.code).toBe("CANNOT_JOIN");

    const pm1 = await call("sendPrivateMessage", tokB, { toUid: A, body: "test" });
    expect(pm1.ok).toBe(false);
    expect(pm1.message).toBe("pm permission denied");

    await db.doc("moderationConfig/runtime").set({ blockEnforcement: false });

    const pm2 = await call("sendPrivateMessage", tokB, { toUid: A, body: "test" });
    expect(pm2.ok).toBe(true);

    const addA2 = await call("pmGroupAction", tokB, {
      action: "addMembers",
      groupId: gid,
      memberUids: [A],
    });
    expect(addA2.ok).toBe(true);
    expect(addA2.result.added).toContain(A);
  } finally {
    await db.doc("moderationConfig/runtime").delete();
  }
});

test("封鎖名單與封鎖邊一致", async () => {
  const P1 = uid(4, 1);
  const P2 = uid(4, 2);
  const P3 = uid(4, 3);
  const P4 = uid(4, 4);
  const P5 = uid(4, 5);
  await Promise.all([
    seedUser(db, P1),
    seedUser(db, P2),
    seedUser(db, P3),
    seedUser(db, P4),
    seedUser(db, P5),
  ]);
  const t1 = await signIn(P1);
  const t2 = await signIn(P2);
  const t5 = await signIn(P5);

  expect((await call("socialAction", t1, { action: "block", peerUid: P2 })).ok).toBe(true);
  expect((await call("socialAction", t1, { action: "block", peerUid: P3 })).ok).toBe(true);
  expect((await call("socialAction", t1, { action: "block", peerUid: P4 })).ok).toBe(true);
  expect((await call("socialAction", t2, { action: "block", peerUid: P1 })).ok).toBe(true);
  expect((await call("socialAction", t1, { action: "unblock", peerUid: P3 })).ok).toBe(true);
  expect((await call("socialAction", t5, { action: "block", peerUid: P1 })).ok).toBe(true);
  expect((await call("socialAction", t5, { action: "unblock", peerUid: P1 })).ok).toBe(true);
  expect((await call("socialAction", t5, { action: "block", peerUid: P1 })).ok).toBe(true);

  await assertBlockConsistency(db, [P1, P2, P3, P4, P5]);

  const l1 = await blockListOf(db, P1);
  expect(l1.keys.slice().sort()).toEqual([P2, P4].slice().sort());
  const l5 = await blockListOf(db, P5);
  expect(l5.keys).toEqual([P1]);
});

test("檢舉：重送只有一份、兩人檢舉同一對象只有一列、通知只發一次；處理後再檢舉重新開啟並再通知", async () => {
  const R1 = uid(5, 1);
  const R2 = uid(5, 2);
  const R3 = uid(5, 3);
  const X = uid(5, 4);
  await Promise.all([seedUser(db, R1), seedUser(db, R2), seedUser(db, R3), seedUser(db, X)]);
  const tR1 = await signIn(R1);
  const tR2 = await signIn(R2);
  const tR3 = await signIn(R3);
  const tS = await signIn(S);

  const q0 = (await db.collection("linePushQueue").get()).size;
  const targetKey = "user:" + X;

  const r1a = await call("submitReport", tR1, { targetType: "user", uid: X, reason: "spam" });
  expect(r1a.ok).toBe(true);
  expect(r1a.result.ok).toBe(true);
  const r1b = await call("submitReport", tR1, { targetType: "user", uid: X, reason: "spam" });
  expect(r1b.ok).toBe(true);
  expect(r1b.result.ok).toBe(true);

  const reports1 = await db.collection("reports").where("targetKey", "==", targetKey).get();
  expect(reports1.size).toBe(1);

  const r2 = await call("submitReport", tR2, { targetType: "user", uid: X, reason: "spam" });
  expect(r2.ok).toBe(true);

  const reports2 = await db.collection("reports").where("targetKey", "==", targetKey).get();
  expect(reports2.size).toBe(2);

  const targets = await db.collection("reportTargets").where("targetKey", "==", targetKey).get();
  expect(targets.size).toBe(1);
  const targetDoc = targets.docs[0];
  const targetData = targetDoc.data();
  expect(targetData.count).toBe(2);
  expect(targetData.status).toBe("open");
  const cycleBefore = targetData.cycle;

  await waitQuiet();

  const sInbox1 = await db.collection("users").doc(S).collection("inbox").get();
  const rptDocs1 = sInbox1.docs.filter((d) => d.id.startsWith("rpt_"));
  expect(rptDocs1.length).toBe(1);

  const res = await call("resolveReport", tS, { reportTargetId: targetDoc.id, outcome: "dismissed" });
  expect(res.ok).toBe(true);
  const targetAfterResolve = await db.collection("reportTargets").doc(targetDoc.id).get();
  expect(targetAfterResolve.data().status).toBe("resolved");

  const r3 = await call("submitReport", tR3, { targetType: "user", uid: X, reason: "spam" });
  expect(r3.ok).toBe(true);

  const targetAfterR3 = await db.collection("reportTargets").doc(targetDoc.id).get();
  expect(targetAfterR3.data().status).toBe("open");
  expect(targetAfterR3.data().cycle).toBe(cycleBefore + 1);

  await waitQuiet();

  const sInbox2 = await db.collection("users").doc(S).collection("inbox").get();
  const rptDocs2 = sInbox2.docs.filter((d) => d.id.startsWith("rpt_"));
  expect(rptDocs2.length).toBe(2);

  await waitQuiet(3000);
  const q1 = (await db.collection("linePushQueue").get()).size;
  expect(q1).toBe(q0);
});

test("審查帳號按封鎖、檢舉一律被拒且不寫入", async () => {
  const V = uid(6, 1);
  const Y = uid(6, 2);
  await Promise.all([seedUser(db, V), seedUser(db, Y)]);
  const tV = await signIn(V, { reviewer: true, reviewerExpiresAt: Date.now() + 3600000 });

  const blk = await call("socialAction", tV, { action: "block", peerUid: Y });
  expect(blk.ok).toBe(false);
  expect(blk.status).toBe("PERMISSION_DENIED");

  const rpt = await call("submitReport", tV, { targetType: "user", uid: Y, reason: "spam" });
  expect(rpt.ok).toBe(false);
  expect(rpt.status).toBe("PERMISSION_DENIED");

  const edges = await db.collection("blockEdges").where("blockerUid", "==", V).get();
  expect(edges.size).toBe(0);
  const reports = await db.collection("reports").where("reporterUid", "==", V).get();
  expect(reports.size).toBe(0);
  const blSnap = await db.doc(`users/${V}/pmMeta/blocks`).get();
  expect(blSnap.exists).toBe(false);
});

test("群組：最終同群的人之間有封鎖時建立與加人都整筆拒絕，訊息不指出是誰", async () => {
  const O = uid(7, 1);
  const A = uid(7, 2);
  const B = uid(7, 3);
  const C = uid(7, 4);
  await Promise.all([seedUser(db, O), seedUser(db, A), seedUser(db, B), seedUser(db, C)]);
  const tokO = await signIn(O);
  const tokA = await signIn(A);
  await makeFriends(O, A);
  await makeFriends(O, B);
  await makeFriends(O, C);

  const blk = await call("socialAction", tokA, { action: "block", peerUid: B });
  expect(blk.ok).toBe(true);

  const both = await call("pmGroupAction", tokO, { action: "create", name: "測試群組", memberUids: [A, B], clientOpId: opId() });
  expect(both.ok).toBe(false);
  expect(both.status).toBe("FAILED_PRECONDITION");
  expect(both.message).toBe("無法加入");
  expect(both.details).toEqual({ code: "CANNOT_JOIN" });
  expect(JSON.stringify(both)).not.toMatch(new RegExp(`${A}|${B}`));

  const grp = await call("pmGroupAction", tokO, { action: "create", name: "測試群組", memberUids: [A, C], clientOpId: opId() });
  expect(grp.ok).toBe(true);
  const gid = grp.result.groupId;

  const addB = await call("pmGroupAction", tokO, { action: "addMembers", groupId: gid, memberUids: [B] });
  expect(addB.ok).toBe(false);
  expect(addB.details).toEqual({ code: "CANNOT_JOIN" });
  const g = (await db.doc(`pmGroups/${gid}`).get()).data();
  expect(g.memberUids).toEqual([O, A, C]);

  const unblk = await call("socialAction", tokA, { action: "unblock", peerUid: B });
  expect(unblk.ok).toBe(true);
  const addB2 = await call("pmGroupAction", tokO, { action: "addMembers", groupId: gid, memberUids: [B] });
  expect(addB2.ok).toBe(true);
  expect(addB2.result.added).toEqual([B]);
});
