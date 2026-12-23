/**
 * 留言／回覆的主身分頭像比對，與前端一致。
 * 期望值由 js/identity-resolver.js 的 buildPublicSnapshot 算出。
 * 使用 emulator；不連正式資料。
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require("@firebase/rules-unit-testing");
const {
  doc,
  setDoc,
  serverTimestamp,
  setLogLevel,
} = require("firebase/firestore");

const PROJECT_ID = "demo-comment-identity-avatar";
const ROOT = path.resolve(__dirname, "..", "..");
const RULES_PATH = path.join(ROOT, "firestore.rules");
const [HOST, PORT] = (process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8080").split(":");

const EVENT_DOC_ID = "avatar_event_doc";
const EVENT_ID = "avatar_event";
const MEMBER = "uid_member";
const OTHER = "uid_other";
const HOST_UID = "uid_host";
const NAME = "小明";
const PICTURE = "https://example.test/picture.png";
const PHOTO = "https://example.test/photo.png";
const OTHER_PICTURE = "https://example.test/other.png";
const UNRELATED = "https://example.test/unrelated.png";

const sandbox = { window: {} };
vm.runInNewContext(
  fs.readFileSync(path.join(ROOT, "js", "identity-resolver.js"), "utf8"),
  sandbox,
);
const resolver = sandbox.window.IdentityResolver;

function frontendAvatarUrl(fields) {
  return resolver.buildPublicSnapshot({
    user: { uid: MEMBER, displayName: NAME, ...fields },
  }).avatarUrl;
}

const STATES = ["缺少", "null", "空字串", "有值"];

function fieldFor(key, state, value) {
  if (state === "缺少") return {};
  if (state === "null") return { [key]: null };
  return { [key]: state === "空字串" ? "" : value };
}

const COMBOS = STATES.flatMap((picture) => STATES.map((photo) => {
  const fields = {
    ...fieldFor("pictureUrl", picture, PICTURE),
    ...fieldFor("photoURL", photo, PHOTO),
  };
  return [`pictureUrl ${picture}、photoURL ${photo}`, fields, frontendAvatarUrl(fields)];
}));

const KINDS = ["留言", "回覆"];

let env;

jest.setTimeout(30000);

function dbAs(uid) {
  return env.authenticatedContext(uid).firestore();
}

function create(kind, avatarUrl, { snapshot = {}, ...overrides } = {}) {
  const db = dbAs(MEMBER);
  const data = {
    eventId: EVENT_ID,
    authorUid: MEMBER,
    authorName: NAME,
    authorPhoto: "",
    identitySnapshot: { identityId: "main", displayName: NAME, avatarUrl, ...snapshot },
    body: "內容",
    deleted: false,
    likeCount: 0,
    recentLikers: [],
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    ...(kind === "留言"
      ? { visibility: "public", replyLocked: false, replyCount: 0 }
      : { commentId: "parent" }),
    ...overrides,
  };
  const segments = kind === "留言" ? ["comments", "new"] : ["comments", "parent", "replies", "new"];
  return setDoc(doc(db, "events", EVENT_DOC_ID, ...segments), data);
}

async function seedMember(fields) {
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), "users", MEMBER), {
      uid: MEMBER,
      role: "user",
      displayName: NAME,
      ...fields,
    });
  });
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
}, 30000);

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, "users", OTHER), {
      uid: OTHER,
      role: "user",
      displayName: NAME,
      pictureUrl: OTHER_PICTURE,
    });
    await setDoc(doc(db, "events", EVENT_DOC_ID), {
      id: EVENT_ID,
      status: "open",
      creatorUid: HOST_UID,
      ownerUid: HOST_UID,
      endTimestamp: new Date("2099-01-01T00:00:00Z"),
    });
    await setDoc(doc(db, "events", EVENT_DOC_ID, "comments", "parent"), {
      eventId: EVENT_ID,
      authorUid: OTHER,
      visibility: "public",
      replyLocked: false,
      deleted: false,
    });
  });
});

afterAll(async () => {
  if (env) await env.cleanup();
});

test("16 種組合的前端期望值", () => {
  expect(COMBOS.map(([, , expected]) => expected)).toEqual([
    // pictureUrl 缺少
    "", "", "", PHOTO,
    // pictureUrl null
    "", "", "", PHOTO,
    // pictureUrl 空字串
    "", "", "", PHOTO,
    // pictureUrl 有值
    PICTURE, PICTURE, PICTURE, PICTURE,
  ]);
});

describe.each(KINDS)("主身分頭像：%s", (kind) => {
  test.each(COMBOS)("%s：前端送出的頭像可建立", async (_name, fields, expected) => {
    await seedMember(fields);
    await assertSucceeds(create(kind, expected));
  });

  test.each(COMBOS)("%s：其他網址不可建立", async (_name, fields) => {
    await seedMember(fields);
    await assertFails(create(kind, UNRELATED));
  });

  test("兩欄都有值時，不採用 photoURL", async () => {
    await seedMember({ pictureUrl: PICTURE, photoURL: PHOTO });
    await assertFails(create(kind, PHOTO));
  });

  test("不可使用別人文件的頭像", async () => {
    await seedMember({ pictureUrl: PICTURE });
    await assertFails(create(kind, OTHER_PICTURE));
  });

  test("不可使用別人的 authorUid", async () => {
    await seedMember({ pictureUrl: PICTURE });
    await assertFails(create(kind, PICTURE, { authorUid: OTHER }));
    await assertFails(create(kind, OTHER_PICTURE, { authorUid: OTHER }));
  });

  test("顯示名稱須與使用者文件一致", async () => {
    await seedMember({ pictureUrl: PICTURE });
    await assertFails(create(kind, PICTURE, { snapshot: { displayName: "他人" } }));
  });
});
