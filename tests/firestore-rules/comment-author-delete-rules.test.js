/**
 * 3c-C5：留言／回覆作者自刪（軟刪除）Rules 測試。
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

const PROJECT_ID = "demo-3c-comment-author-delete";
const RULES_PATH = path.resolve(__dirname, "..", "..", "firestore.rules");
const [HOST, PORT] = (process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8080").split(":");

const EVENT_DOC_ID = "author_delete_event_doc";
const EVENT_ID = "author_delete_event";
const AUTHOR = "uid_author";
const OTHER = "uid_other";
const HOST_UID = "uid_host";
const AUTH_COMMENT_ID = "author_comment";
const PARENT_COMMENT_ID = "other_parent_comment";
const REPLY_ID = "author_reply";

let env;

jest.setTimeout(20000);

function dbAs(uid) {
  return env.authenticatedContext(uid).firestore();
}

function commentRef(db, id = AUTH_COMMENT_ID) {
  return doc(db, "events", EVENT_DOC_ID, "comments", id);
}

function replyRef(db, id = REPLY_ID, parent = PARENT_COMMENT_ID) {
  return doc(db, "events", EVENT_DOC_ID, "comments", parent, "replies", id);
}

function author(uid = AUTHOR) {
  return {
    authorUid: uid,
    authorName: "小明",
    authorPhoto: "https://example.test/a.png",
    identitySnapshot: { identityId: "main", displayName: "小明", avatarUrl: "" },
  };
}

function commentPayload(overrides = {}) {
  return {
    eventId: EVENT_ID,
    ...author(),
    body: "留言",
    visibility: "public",
    replyLocked: false,
    deleted: false,
    replyCount: 0,
    likeCount: 0,
    recentLikers: [],
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    ...overrides,
  };
}

function replyPayload(overrides = {}) {
  return {
    eventId: EVENT_ID,
    commentId: PARENT_COMMENT_ID,
    ...author(),
    body: "回覆",
    deleted: false,
    likeCount: 0,
    recentLikers: [],
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    ...overrides,
  };
}

function authorDeletePayload(uid = AUTHOR, overrides = {}) {
  return {
    deleted: true,
    deletedAt: serverTimestamp(),
    deletedByUid: uid,
    body: "",
    authorName: "",
    authorPhoto: "",
    identitySnapshot: deleteField(),
    updatedAt: serverTimestamp(),
    ...overrides,
  };
}

function managerDeletePayload(uid) {
  return {
    deleted: true,
    deletedAt: serverTimestamp(),
    deletedByUid: uid,
    updatedAt: serverTimestamp(),
  };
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
    for (const uid of [AUTHOR, OTHER, HOST_UID]) {
      await setDoc(doc(db, "users", uid), {
        uid,
        role: "user",
        displayName: uid === AUTHOR ? "小明" : "使用者",
        pictureUrl: "",
      });
    }

    await setDoc(doc(db, "events", EVENT_DOC_ID), {
      id: EVENT_ID,
      status: "open",
      creatorUid: HOST_UID,
      ownerUid: HOST_UID,
      endTimestamp: new Date("2099-01-01T00:00:00Z"),
    });

    // 作者的留言（含 identitySnapshot 與照片）。
    await setDoc(commentRef(db, AUTH_COMMENT_ID), commentPayload());

    // 別人的留言，作為作者回覆的父留言。
    await setDoc(commentRef(db, PARENT_COMMENT_ID), commentPayload({
      authorUid: OTHER,
      authorName: "他人",
      authorPhoto: "",
      identitySnapshot: { identityId: "other", displayName: "他人", avatarUrl: "" },
      body: "他人的留言",
    }));

    // 作者的回覆，掛在別人的留言下。
    await setDoc(replyRef(db, REPLY_ID, PARENT_COMMENT_ID), replyPayload());
  });
});

afterAll(async () => {
  if (env) await env.cleanup();
});

describe.each([
  ["留言", (db) => commentRef(db, AUTH_COMMENT_ID), true],
  ["回覆", (db) => replyRef(db, REPLY_ID, PARENT_COMMENT_ID), false],
])("3c-C5 作者自刪%s", (label, targetRef, isComment) => {
  test("作者用正確 payload 可軟刪除，並清空內文與作者顯示資料", async () => {
    const db = dbAs(AUTHOR);
    await assertSucceeds(updateDoc(targetRef(db), authorDeletePayload()));

    const snap = await getDoc(targetRef(db));
    const data = snap.data();
    expect(data.deleted).toBe(true);
    expect(data.body).toBe("");
    expect(data.authorName).toBe("");
    expect(data.authorPhoto).toBe("");
    expect("identitySnapshot" in data).toBe(false);
    expect(data.authorUid).toBe(AUTHOR);
  });

  test("原本沒有 identitySnapshot 的文件，payload 不帶 identitySnapshot 可成功", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      const base = isComment ? commentPayload() : replyPayload();
      delete base.identitySnapshot;
      await setDoc(targetRef(db), base);
    });

    const payload = authorDeletePayload();
    delete payload.identitySnapshot;

    await assertSucceeds(updateDoc(targetRef(dbAs(AUTHOR)), payload));
  });

  test.each([
    ["body 不是空字串", { body: "未清空" }],
    ["authorName 非空", { authorName: "小明" }],
    ["authorPhoto 非空", { authorPhoto: "https://example.test/a.png" }],
    ["deletedByUid 填別人", { deletedByUid: OTHER }],
    ["deleted: false", { deleted: false }],
    ["多改 likeCount", { likeCount: 1 }],
    ["多改 authorUid", { authorUid: OTHER }],
  ])("%s 時失敗", async (_name, overrides) => {
    await assertFails(updateDoc(targetRef(dbAs(AUTHOR)), authorDeletePayload(AUTHOR, overrides)));
  });

  test("保留 identitySnapshot（payload 不刪它）時失敗", async () => {
    const payload = authorDeletePayload();
    delete payload.identitySnapshot;
    await assertFails(updateDoc(targetRef(dbAs(AUTHOR)), payload));
  });

  test("deletedAt 使用固定 Date 時失敗", async () => {
    await assertFails(updateDoc(
      targetRef(dbAs(AUTHOR)),
      authorDeletePayload(AUTHOR, { deletedAt: new Date() }),
    ));
  });

  test("updatedAt 使用固定 Date 時失敗", async () => {
    await assertFails(updateDoc(
      targetRef(dbAs(AUTHOR)),
      authorDeletePayload(AUTHOR, { updatedAt: new Date() }),
    ));
  });

  if (isComment) {
    test("多改 visibility 時失敗", async () => {
      await assertFails(updateDoc(
        targetRef(dbAs(AUTHOR)),
        authorDeletePayload(AUTHOR, { visibility: "private" }),
      ));
    });
  }

  test("非作者用同樣 payload 時失敗", async () => {
    await assertFails(updateDoc(targetRef(dbAs(OTHER)), authorDeletePayload(OTHER)));
  });

  test("已被管理者軟刪除後，作者再送時失敗", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await updateDoc(targetRef(ctx.firestore()), {
        deleted: true,
        deletedAt: new Date(),
        deletedByUid: HOST_UID,
        updatedAt: new Date(),
      });
    });

    await assertFails(updateDoc(targetRef(dbAs(AUTHOR)), authorDeletePayload()));
  });

  test.each([
    ["活動已結束", { endTimestamp: new Date("2000-01-01T00:00:00Z") }],
    ["活動已取消", { status: "cancelled" }],
  ])("%s 時作者仍可刪除", async (_name, eventOverrides) => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await updateDoc(doc(ctx.firestore(), "events", EVENT_DOC_ID), eventOverrides);
    });

    await assertSucceeds(updateDoc(targetRef(dbAs(AUTHOR)), authorDeletePayload()));
  });

  test("審查帳號帶 reviewer claims 時失敗", async () => {
    const db = env.authenticatedContext(AUTHOR, {
      reviewer: true,
      reviewerExpiresAt: Date.now() + 3600e3,
      role: "reviewer",
    }).firestore();

    await assertFails(updateDoc(targetRef(db), authorDeletePayload()));
  });

  test("未登入時失敗", async () => {
    const db = env.unauthenticatedContext().firestore();
    await assertFails(updateDoc(targetRef(db), authorDeletePayload()));
  });

  test("回歸：HOST 用管理者 payload 刪除成功且不清內文", async () => {
    const db = dbAs(HOST_UID);
    await assertSucceeds(updateDoc(targetRef(db), managerDeletePayload(HOST_UID)));

    const snap = await getDoc(targetRef(dbAs(HOST_UID)));
    const data = snap.data();
    expect(data.deleted).toBe(true);
    expect(data.body).not.toBe("");
  });

  test("回歸：HOST 用作者 payload 刪別人的文件時失敗", async () => {
    await assertFails(updateDoc(
      targetRef(dbAs(HOST_UID)),
      authorDeletePayload(HOST_UID),
    ));
  });
});
