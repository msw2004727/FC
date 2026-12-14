"use strict";

const {
  createMemoryFirestore,
  loadSendPrivateMessage,
  FIXED_NOW,
} = require("./send-private-message-harness");

const UID_A = `U${"a".repeat(32)}`;
const UID_B = `U${"b".repeat(32)}`;
const UID_C = `U${"c".repeat(32)}`;

function taipeiDateKey(ms) {
  const t = new Date(ms + 8 * 60 * 60 * 1000);
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}-${String(t.getUTCDate()).padStart(2, "0")}`;
}

function seedBase(db) {
  db.seed(`users/${UID_A}`, {
    uid: UID_A,
    displayName: "A",
    role: "admin",
    pictureUrl: "https://example.test/a.png",
  });
  db.seed(`users/${UID_B}`, {
    uid: UID_B,
    displayName: "B",
    role: "user",
    pictureUrl: "https://example.test/b.png",
  });
  db.seed(`users/${UID_C}`, {
    uid: UID_C,
    displayName: "C",
    role: "user",
    pictureUrl: "https://example.test/c.png",
  });
}

function seedEdge(db, blockerUid, blockedUid) {
  db.seed(`blockEdges/${blockerUid}__${blockedUid}`, {
    blockerUid,
    blockedUid,
    createdAt: 0,
  });
}

function sendRequest(callerUid, toUid, body = "hi", extra = {}) {
  return {
    auth: { uid: callerUid },
    data: {
      toUid,
      body,
      ...extra,
    },
  };
}

async function captureError(promise) {
  let error = null;
  try {
    await promise;
  } catch (err) {
    error = err;
  }
  if (!error) throw new Error("預期呼叫失敗但成功了");
  return {
    code: error.code,
    message: error.message,
    details: error.details,
  };
}

function snapshotDocs(db) {
  return JSON.stringify(
    [...db._docs.keys()]
      .sort()
      .map((pathValue) => [pathValue, db.get(pathValue)])
  );
}

test("封鎖邊雙向拒絕，錯誤與 pmCanSendTo 完全相同且不寫入", async () => {
  const db = createMemoryFirestore();
  seedBase(db);
  const send = loadSendPrivateMessage(db);

  const noConversationError = await captureError(send(sendRequest(UID_B, UID_C, "hi C")));
  expect(noConversationError).toEqual({
    code: "permission-denied",
    message: "pm permission denied",
    details: undefined,
  });

  seedEdge(db, UID_A, UID_B);
  const before = snapshotDocs(db);

  const errorAB = await captureError(send(sendRequest(UID_A, UID_B, "hi")));
  const errorBA = await captureError(send(sendRequest(UID_B, UID_A, "hi")));

  expect(errorAB).toEqual(noConversationError);
  expect(errorBA).toEqual(noConversationError);
  expect(snapshotDocs(db)).toBe(before);
  expect(db.has(`users/${UID_B}/pmMeta/rateLimit_${taipeiDateKey(FIXED_NOW)}`)).toBe(false);
});

test("既有對話也雙向封鎖", async () => {
  const db = createMemoryFirestore();
  seedBase(db);
  const send = loadSendPrivateMessage(db);

  const first = await send(sendRequest(UID_A, UID_B, "first"));
  expect(first.ok).toBe(true);

  seedEdge(db, UID_B, UID_A);
  const before = snapshotDocs(db);

  expect(await captureError(send(sendRequest(UID_B, UID_A, "reply")))).toEqual({
    code: "permission-denied",
    message: "pm permission denied",
    details: undefined,
  });
  expect(await captureError(send(sendRequest(UID_A, UID_B, "again")))).toEqual({
    code: "permission-denied",
    message: "pm permission denied",
    details: undefined,
  });
  expect(snapshotDocs(db)).toBe(before);
});

test("clientMsgId 冪等重送優先於封鎖檢查，且不新增 getAllCalls", async () => {
  const db = createMemoryFirestore();
  seedBase(db);
  const send = loadSendPrivateMessage(db);

  const first = await send(sendRequest(UID_A, UID_B, "hi", {
    clientMsgId: "abcDEF12_-",
  }));
  expect(first.ok).toBe(true);
  expect(first.deduped).toBeUndefined();

  seedEdge(db, UID_A, UID_B);
  const getAllCountBefore = db.getAllCalls.length;
  const beforeDocs = snapshotDocs(db);

  const second = await send(sendRequest(UID_A, UID_B, "hi", {
    clientMsgId: "abcDEF12_-",
  }));

  expect(second).toMatchObject({
    conversationId: first.conversationId,
    messageId: first.messageId,
    deduped: true,
  });
  expect(db.getAllCalls.length).toBe(getAllCountBefore);
  expect(snapshotDocs(db)).toBe(beforeDocs);
});

test("blockEnforcement 為布林 false 時有邊也能送", async () => {
  const db = createMemoryFirestore();
  seedBase(db);
  seedEdge(db, UID_A, UID_B);
  db.seed("moderationConfig/runtime", { blockEnforcement: false });
  const send = loadSendPrivateMessage(db);

  const result = await send(sendRequest(UID_A, UID_B, "hi"));
  expect(result.ok).toBe(true);
});

test.each([
  ["字串 false", { blockEnforcement: "false" }],
  ["數字 0", { blockEnforcement: 0 }],
  ["缺欄位", {}],
])("blockEnforcement 非布林 false 仍擋：%s", async (_label, config) => {
  const db = createMemoryFirestore();
  seedBase(db);
  seedEdge(db, UID_A, UID_B);
  db.seed("moderationConfig/runtime", config);
  const send = loadSendPrivateMessage(db);

  expect(await captureError(send(sendRequest(UID_A, UID_B, "hi")))).toEqual({
    code: "permission-denied",
    message: "pm permission denied",
    details: undefined,
  });
});

test("未封鎖成功送出時 getAllCalls 恰好一筆，且只多 3 讀", async () => {
  const db = createMemoryFirestore();
  seedBase(db);
  const send = loadSendPrivateMessage(db);

  const result = await send(sendRequest(UID_A, UID_B, "hi"));
  expect(result.ok).toBe(true);

  expect(db.getAllCalls).toEqual([
    [
      `blockEdges/${UID_A}__${UID_B}`,
      `blockEdges/${UID_B}__${UID_A}`,
      "moderationConfig/runtime",
    ],
  ]);
  const getAllDocumentCount = db.getAllCalls.reduce((sum, refs) => sum + refs.length, 0);
  expect(getAllDocumentCount).toBe(3);
  expect(db.getCalls.length).toBeGreaterThan(0);
  expect(db.readCount).toBe(db.getCalls.length + 3);
  expect(db.readCount - 3).toBe(db.getCalls.length);
});

describe("交易競爭", () => {
  test.each([
    ["commit 前插入 A__B", UID_A, UID_B],
    ["commit 前插入 B__A", UID_B, UID_A],
  ])("%s 時重跑後拒絕且除該邊外沒有新文件", async (_label, blockerUid, blockedUid) => {
    for (let i = 0; i < 10; i += 1) {
      const db = createMemoryFirestore();
      seedBase(db);
      const send = loadSendPrivateMessage(db);
      const edgePath = `blockEdges/${blockerUid}__${blockedUid}`;
      const initialPaths = new Set(db._docs.keys());

      db.interleaveBeforeCommitOnce((targetDb) => {
        targetDb.seed(edgePath, {
          blockerUid,
          blockedUid,
          createdAt: 0,
        });
      });

      const error = await captureError(send(sendRequest(UID_B, UID_A, "race")));
      expect(error).toEqual({
        code: "permission-denied",
        message: "pm permission denied",
        details: undefined,
      });

      const newPaths = [...db._docs.keys()].filter((pathValue) => !initialPaths.has(pathValue));
      expect(newPaths.sort()).toEqual([edgePath]);
      expect(db.commits).toHaveLength(0);
    }
  });
});

test("被拒時不新增 commits", async () => {
  const db = createMemoryFirestore();
  seedBase(db);
  seedEdge(db, UID_A, UID_B);
  const send = loadSendPrivateMessage(db);
  const commitsBefore = db.commits.length;

  await captureError(send(sendRequest(UID_A, UID_B, "hi")));
  expect(db.commits.length).toBe(commitsBefore);
});
