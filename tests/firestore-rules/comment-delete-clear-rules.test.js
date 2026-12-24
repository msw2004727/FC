/**
 * 留言刪除寫入一致化：主辦、委託人、管理員刪除留言／回覆時一併清空內文。
 * 使用 emulator；不修改 Rules、不連正式資料。
 */
const fs = require("fs");
const path = require("path");
const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require("@firebase/rules-unit-testing");
const {
  doc,
  setDoc,
  getDoc,
  updateDoc,
  serverTimestamp,
  deleteField,
  setLogLevel,
} = require("firebase/firestore");

const PROJECT_ID = "demo-comment-delete-clear";
const RULES_PATH = path.resolve(__dirname, "..", "..", "firestore.rules");
const [HOST, PORT] = (process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8080").split(":");

const EVENT_DOC_ID = "delete_clear_event_doc";
const EVENT_ID = "delete_clear_event";
const AUTHOR = "uid_author";
const MEMBER = "uid_member";
const HOST_UID = "uid_host";
const DELEGATE = "uid_delegate";
const ADMIN = "uid_admin";
const COMMENT_ID = "target_comment";
const REPLY_ID = "target_reply";

let env;

jest.setTimeout(20000);

function dbAs(uid, claims) {
  return env.authenticatedContext(uid, claims).firestore();
}

function commentRef(db) {
  return doc(db, "events", EVENT_DOC_ID, "comments", COMMENT_ID);
}

function replyRef(db) {
  return doc(db, "events", EVENT_DOC_ID, "comments", COMMENT_ID, "replies", REPLY_ID);
}

function baseData(extra) {
  return {
    eventId: EVENT_ID,
    authorUid: AUTHOR,
    authorName: "小明",
    authorPhoto: "https://example.test/a.png",
    identitySnapshot: { identityId: "main", displayName: "小明", avatarUrl: "" },
    body: "原本的內文",
    deleted: false,
    likeCount: 0,
    recentLikers: [],
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    ...extra,
  };
}

const commentData = () => baseData({ visibility: "public", replyLocked: false, replyCount: 1 });
const replyData = () => baseData({ commentId: COMMENT_ID });

function legacyDeletePayload(uid) {
  return {
    deleted: true,
    deletedAt: serverTimestamp(),
    deletedByUid: uid,
    updatedAt: serverTimestamp(),
  };
}

function clearPayload(uid, overrides = {}) {
  return { ...legacyDeletePayload(uid), body: "", ...overrides };
}

async function seedTarget(targetRef, patch) {
  await env.withSecurityRulesDisabled(async (ctx) => {
    await updateDoc(targetRef(ctx.firestore()), patch);
  });
}

async function readTarget(targetRef) {
  let data;
  await env.withSecurityRulesDisabled(async (ctx) => {
    data = (await getDoc(targetRef(ctx.firestore()))).data();
  });
  return data;
}

beforeAll(async () => {
  setLogLevel("error");
  env = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      host: HOST,
      port: Number(PORT),
      rules: fs.readFileSync(RULES_PATH, "utf8"),
    },
  });
}, 20000);

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    for (const uid of [AUTHOR, MEMBER, HOST_UID, DELEGATE, ADMIN]) {
      await setDoc(doc(db, "users", uid), {
        uid,
        role: uid === ADMIN ? "admin" : "user",
        displayName: "使用者",
        pictureUrl: "",
      });
    }
    await setDoc(doc(db, "events", EVENT_DOC_ID), {
      id: EVENT_ID,
      status: "open",
      creatorUid: HOST_UID,
      ownerUid: HOST_UID,
      delegateUids: [DELEGATE],
      endTimestamp: new Date("2099-01-01T00:00:00Z"),
    });
    await setDoc(commentRef(db), commentData());
    await setDoc(replyRef(db), replyData());
  });
});

afterAll(async () => {
  if (env) await env.cleanup();
});

describe.each([
  ["留言", commentRef, true],
  ["回覆", replyRef, false],
])("留言刪除寫入一致化：%s", (_label, targetRef, isComment) => {
  const update = (uid, payload, claims) => updateDoc(targetRef(dbAs(uid, claims)), payload);

  test.each([
    ["主辦", HOST_UID],
    ["委託人", DELEGATE],
    ["管理員", ADMIN],
  ])("%s刪除並清空內文：成功，作者欄位保留", async (_name, uid) => {
    const before = await readTarget(targetRef);
    await assertSucceeds(update(uid, clearPayload(uid)));
    const data = await readTarget(targetRef);
    expect(data.deleted).toBe(true);
    expect(data.body).toBe("");
    expect(data.authorUid).toBe(before.authorUid);
    expect(data.authorName).toBe(before.authorName);
    expect(data.authorPhoto).toBe(before.authorPhoto);
    expect(data.identitySnapshot).toEqual(before.identitySnapshot);
  });

  test("不帶 body 的舊寫法仍成功，內文不變", async () => {
    await assertSucceeds(update(HOST_UID, legacyDeletePayload(HOST_UID)));
    const data = await readTarget(targetRef);
    expect(data.deleted).toBe(true);
    expect(data.body).toBe("原本的內文");
  });

  test("已刪但內文還在的文件可補清", async () => {
    await seedTarget(targetRef, { deleted: true, deletedByUid: HOST_UID, deletedAt: new Date() });
    await assertSucceeds(update(ADMIN, clearPayload(ADMIN)));
    expect((await readTarget(targetRef)).body).toBe("");
  });

  test("已清空的文件再送一次舊寫法仍成功", async () => {
    await assertSucceeds(update(HOST_UID, clearPayload(HOST_UID)));
    await assertSucceeds(update(HOST_UID, legacyDeletePayload(HOST_UID)));
    expect((await readTarget(targetRef)).body).toBe("");
  });

  test.each([
    ["其他文字", "改過的內文"],
    ["null", null],
    ["半形空白", " "],
    ["全形空白與換行", "\u3000\n"],
  ])("body 改成%s：拒絕", async (_name, body) => {
    await assertFails(update(HOST_UID, clearPayload(HOST_UID, { body })));
  });

  test("刪掉 body 欄位：拒絕", async () => {
    await assertFails(update(HOST_UID, clearPayload(HOST_UID, { body: deleteField() })));
  });

  test("已刪的文件把 body 改成其他文字：拒絕", async () => {
    await seedTarget(targetRef, { deleted: true });
    await assertFails(update(HOST_UID, { body: "改過的內文", updatedAt: serverTimestamp() }));
  });

  test("只清空不刪除：拒絕", async () => {
    await assertFails(update(HOST_UID, { body: "", updatedAt: serverTimestamp() }));
  });

  test.each([
    ["authorName", { authorName: "" }],
    ["authorPhoto", { authorPhoto: "" }],
    ["identitySnapshot（改值）", { identitySnapshot: { identityId: "x", displayName: "x", avatarUrl: "" } }],
    ["identitySnapshot（刪欄位）", { identitySnapshot: deleteField() }],
    ["visibility", { visibility: "private" }],
    ["likeCount", { likeCount: 5 }],
    ["authorUid", { authorUid: MEMBER }],
  ])("清空同時改 %s：拒絕", async (_name, overrides) => {
    await assertFails(update(HOST_UID, clearPayload(HOST_UID, overrides)));
  });

  if (isComment) {
    // replyLocked 本來就是管理者可改的欄位，清空不影響它。
    test("清空同時改 replyLocked：准許", async () => {
      await assertSucceeds(update(HOST_UID, clearPayload(HOST_UID, { replyLocked: true })));
      const data = await readTarget(targetRef);
      expect(data.body).toBe("");
      expect(data.replyLocked).toBe(true);
    });
  } else {
    // 回覆沒有 replyLocked，不在可改欄位內。
    test("清空同時改 replyLocked：拒絕", async () => {
      await assertFails(update(HOST_UID, clearPayload(HOST_UID, { replyLocked: true })));
    });
  }

  test("一般會員：拒絕", async () => {
    await assertFails(update(MEMBER, clearPayload(MEMBER)));
  });

  test("審查標記帳號（即使是主辦）：拒絕", async () => {
    await assertFails(update(HOST_UID, clearPayload(HOST_UID), {
      reviewer: true,
      reviewerExpiresAt: Date.now() + 3600e3,
      role: "reviewer",
    }));
  });

  test("未登入：拒絕", async () => {
    const db = env.unauthenticatedContext().firestore();
    await assertFails(updateDoc(targetRef(db), clearPayload(HOST_UID)));
  });
});
