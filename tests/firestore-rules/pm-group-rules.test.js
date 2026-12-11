// 群組私訊（2026-12）：pmGroups／members／messages／pmGroupThreads／pmGroupAudit 的 Rules allow／deny 案例。
// 依 backend-plan.md §3.1 的 17 案＋§8.5 客戶端寫 memberColors 被拒；第 12 案涵蓋加入前訊息不可讀。
const fs = require("fs");
const path = require("path");
const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require("@firebase/rules-unit-testing");
const {
  collection, doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc,
  query, where, orderBy, limit,
} = require("firebase/firestore");

const PROJECT_ID = "demo-pm-group-rules";
const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8080").split(":");
const RULES_PATH = path.resolve(__dirname, "../..", "firestore.rules");

const UID_ME = "U" + "a".repeat(32);
const UID_OTHER = "U" + "b".repeat(32);
const UID_ADMIN = "U" + "c".repeat(32);
const UID_SUPER = "U" + "d".repeat(32);
const UID_NON = "U" + "e".repeat(32);
const UID_EXITED = "U" + "f".repeat(32);

const GID = "pmg_" + "a".repeat(20);
const GID_JOINED = "pmg_" + "b".repeat(20);
const CID = "pm_" + "1".repeat(20);
const MID = "pmmsg_1730000000000_ab12";
const GROUP_MID_1 = "pmgm_" + "1".repeat(32);
const GROUP_MID_2 = "pmgm_" + "2".repeat(32);
const GROUP_JOINED_BEFORE = "pmgm_" + "3".repeat(32);
const GROUP_JOINED_AT = "pmgm_" + "4".repeat(32);
const GROUP_JOINED_AFTER = "pmgm_" + "5".repeat(32);
const AUDIT_MID = "pmgm_" + "6".repeat(32);

let testEnv;

jest.setTimeout(30000);

beforeAll(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { host, port: Number(port), rules: fs.readFileSync(RULES_PATH, "utf8") },
  });
});

beforeEach(async () => {
  await testEnv.clearFirestore();
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();

    await setDoc(doc(db, "users", UID_ME), { role: "user" });
    await setDoc(doc(db, "users", UID_OTHER), { role: "user" });
    await setDoc(doc(db, "users", UID_ADMIN), { role: "admin" });
    await setDoc(doc(db, "users", UID_SUPER), { role: "super_admin" });
    await setDoc(doc(db, "users", UID_NON), { role: "user" });
    await setDoc(doc(db, "users", UID_EXITED), { role: "user" });

    // 一般群組：UID_ME／UID_OTHER 都是成員，joinedSeq = 0。
    await setDoc(doc(db, "pmGroups", GID), {
      v: 1,
      groupId: GID,
      name: "測試群",
      ownerUid: UID_ME,
      memberUids: [UID_ME, UID_OTHER],
      memberCount: 2,
      memberColors: { [UID_ME]: 0, [UID_OTHER]: 1 },
      freedColors: [],
      seq: 10,
      lastMessageAt: new Date(),
      status: "active",
    });
    await setDoc(doc(db, "pmGroups", GID, "members", UID_ME), {
      uid: UID_ME, role: "owner", joinedSeq: 0, readSeq: 10, name: "我",
    });
    await setDoc(doc(db, "pmGroups", GID, "members", UID_OTHER), {
      uid: UID_OTHER, role: "member", joinedSeq: 0, readSeq: 0, name: "他人",
    });
    await setDoc(doc(db, "pmGroups", GID, "messages", GROUP_MID_1), {
      seq: 1, fromUid: UID_OTHER, body: "一", status: "active",
    });
    await setDoc(doc(db, "pmGroups", GID, "messages", GROUP_MID_2), {
      seq: 2, fromUid: UID_ME, body: "二", status: "active",
    });

    // 中途加入群組：UID_ME joinedSeq = 5，seq <= 5 的訊息不可讀。
    await setDoc(doc(db, "pmGroups", GID_JOINED), {
      v: 1,
      groupId: GID_JOINED,
      name: "中途加入群",
      ownerUid: UID_OTHER,
      memberUids: [UID_ME, UID_OTHER],
      memberCount: 2,
      memberColors: { [UID_ME]: 2, [UID_OTHER]: 3 },
      freedColors: [],
      seq: 6,
      lastMessageAt: new Date(),
      status: "active",
    });
    await setDoc(doc(db, "pmGroups", GID_JOINED, "members", UID_ME), {
      uid: UID_ME, role: "member", joinedSeq: 5, readSeq: 6, name: "我",
    });
    await setDoc(doc(db, "pmGroups", GID_JOINED, "members", UID_OTHER), {
      uid: UID_OTHER, role: "owner", joinedSeq: 0, readSeq: 6, name: "他人",
    });
    await setDoc(doc(db, "pmGroups", GID_JOINED, "messages", GROUP_JOINED_BEFORE), {
      seq: 4, fromUid: UID_OTHER, body: "加入前", status: "active",
    });
    await setDoc(doc(db, "pmGroups", GID_JOINED, "messages", GROUP_JOINED_AT), {
      seq: 5, fromUid: UID_OTHER, body: "加入當下", status: "active",
    });
    await setDoc(doc(db, "pmGroups", GID_JOINED, "messages", GROUP_JOINED_AFTER), {
      seq: 6, fromUid: UID_OTHER, body: "加入後", status: "active",
    });

    // 個人群組 thread：本人可讀，別人的不可讀。
    await setDoc(doc(db, "users", UID_ME, "pmGroupThreads", GID), {
      groupId: GID, joinedSeq: 0, readSeq: 10,
    });
    await setDoc(doc(db, "users", UID_OTHER, "pmGroupThreads", GID), {
      groupId: GID, joinedSeq: 0, readSeq: 0,
    });

    // 既有 1:1 私訊資料（回歸用）。
    await setDoc(doc(db, "users", UID_ME, "pmThreads", CID), {
      lastMessageAt: new Date(), unreadCount: 0,
    });
    await setDoc(doc(db, "users", UID_ME, "pmThreads", CID, "messages", MID), {
      body: "hello", createdAt: new Date(),
    });
    await setDoc(doc(db, "users", UID_ME, "pmMeta", "state"), {
      threadCount: 1, unreadTotal: 0,
    });

    // 稽核資料：任何人都不應可讀。
    await setDoc(doc(db, "pmGroupAudit", GID), { groupId: GID });
    await setDoc(doc(db, "pmGroupAudit", GID, "messages", AUDIT_MID), {
      body: "稽核", groupId: GID,
    });
  });
});

afterAll(async () => {
  await testEnv.cleanup();
});

const me = () => testEnv.authenticatedContext(UID_ME, { role: "user" }).firestore();
const other = () => testEnv.authenticatedContext(UID_OTHER, { role: "user" }).firestore();
const admin = () => testEnv.authenticatedContext(UID_ADMIN, { role: "admin" }).firestore();
const superAdmin = () => testEnv.authenticatedContext(UID_SUPER, { role: "super_admin" }).firestore();
const nonMember = () => testEnv.authenticatedContext(UID_NON, { role: "user" }).firestore();
const exited = () => testEnv.authenticatedContext(UID_EXITED, { role: "user" }).firestore();
const guest = () => testEnv.unauthenticatedContext().firestore();

const groupDoc = (db, gid = GID) => doc(db, "pmGroups", gid);
const memberDoc = (db, uid, gid = GID) => doc(db, "pmGroups", gid, "members", uid);
const messageDoc = (db, mid, gid = GID) => doc(db, "pmGroups", gid, "messages", mid);
const threadDoc = (db, uid, gid = GID) => doc(db, "users", uid, "pmGroupThreads", gid);

describe("allow 案例", () => {
  test("1. 成員 get 自己所在群組文件：allow", async () => {
    await assertSucceeds(getDoc(groupDoc(me())));
    await assertSucceeds(getDoc(groupDoc(other())));
  });

  test("2. 成員以 memberUids array-contains 自己＋lastMessageAt desc 列表：allow", async () => {
    await assertSucceeds(getDocs(query(
      collection(me(), "pmGroups"),
      where("memberUids", "array-contains", UID_ME),
      orderBy("lastMessageAt", "desc"),
      limit(50),
    )));
  });

  test("3. 成員讀 members 子集合：allow", async () => {
    await assertSucceeds(getDoc(memberDoc(me(), UID_ME)));
    await assertSucceeds(getDocs(collection(me(), "pmGroups", GID, "members")));
  });

  test("4. 成員以 where seq > joinedSeq 讀訊息（含分頁查詢）：allow", async () => {
    await assertSucceeds(getDocs(query(
      collection(me(), "pmGroups", GID, "messages"),
      where("seq", ">", 0),
      orderBy("seq", "desc"),
      limit(50),
    )));
  });

  test("5. 本人讀 users/{自己}/pmGroupThreads/*：allow", async () => {
    await assertSucceeds(getDoc(threadDoc(me(), UID_ME)));
    await assertSucceeds(getDocs(collection(me(), "users", UID_ME, "pmGroupThreads")));
  });

  test("6. 1:1 既有：本人讀 pmThreads、messages、pmMeta：allow（回歸）", async () => {
    await assertSucceeds(getDoc(doc(me(), "users", UID_ME, "pmThreads", CID)));
    await assertSucceeds(getDoc(doc(me(), "users", UID_ME, "pmThreads", CID, "messages", MID)));
    await assertSucceeds(getDoc(doc(me(), "users", UID_ME, "pmMeta", "state")));
    await assertSucceeds(getDocs(collection(me(), "users", UID_ME, "pmThreads")));
  });
});

describe("deny 案例", () => {
  test("7. 非成員 get 群組文件：deny", async () => {
    await assertFails(getDoc(groupDoc(nonMember())));
  });

  test("8. 非成員以 array-contains 別人的 uid 列表：deny", async () => {
    await assertFails(getDocs(query(
      collection(nonMember(), "pmGroups"),
      where("memberUids", "array-contains", UID_ME),
      orderBy("lastMessageAt", "desc"),
      limit(50),
    )));
  });

  test("9. 未帶 array-contains 條件的群組全表查詢：deny", async () => {
    await assertFails(getDocs(collection(me(), "pmGroups")));
  });

  test("10. 非成員讀 members／messages：deny", async () => {
    await assertFails(getDoc(memberDoc(nonMember(), UID_ME)));
    await assertFails(getDocs(collection(nonMember(), "pmGroups", GID, "members")));
    await assertFails(getDoc(messageDoc(nonMember(), GROUP_MID_1)));
    await assertFails(getDocs(collection(nonMember(), "pmGroups", GID, "messages")));
  });

  test("11. 已退出成員（memberUids 已移除、member 文件不存在）讀群組／訊息：deny", async () => {
    await assertFails(getDoc(groupDoc(exited())));
    await assertFails(getDoc(messageDoc(exited(), GROUP_MID_1)));
    await assertFails(getDoc(memberDoc(exited(), UID_EXITED)));
  });

  test("4b. 中途加入成員以 where seq > joinedSeq(5) 查詢、getDoc 加入後訊息：allow（PM 補：查詢過濾器可行性）", async () => {
    await assertSucceeds(getDocs(query(
      collection(me(), "pmGroups", GID_JOINED, "messages"),
      where("seq", ">", 5),
      orderBy("seq", "desc"),
      limit(50),
    )));
    await assertSucceeds(getDoc(messageDoc(me(), GROUP_JOINED_AFTER, GID_JOINED)));
  });

  test("12. 成員讀 seq <= joinedSeq 的訊息、含加入前一則的查詢、無 seq 條件查詢：deny", async () => {
    // joinedSeq = 5，where('seq', '>', joinedSeq - 1) 會包含 seq = 5，不能證明 seq > 5。
    await assertFails(getDocs(query(
      collection(me(), "pmGroups", GID_JOINED, "messages"),
      where("seq", ">", 4),
      orderBy("seq", "desc"),
      limit(50),
    )));
    // 不帶 seq 條件的查詢無法證明只回傳加入後的訊息。
    await assertFails(getDocs(query(
      collection(me(), "pmGroups", GID_JOINED, "messages"),
      orderBy("seq", "desc"),
      limit(50),
    )));
    // 直接 getDoc 一則 seq <= joinedSeq 的訊息。
    await assertFails(getDoc(messageDoc(me(), GROUP_JOINED_AT, GID_JOINED)));
    await assertFails(getDoc(messageDoc(me(), GROUP_JOINED_BEFORE, GID_JOINED)));
  });

  test("13. 任何人對群組相關文件 create／update／delete：deny", async () => {
    await assertFails(updateDoc(groupDoc(me()), { name: "改名" }));
    await assertFails(setDoc(doc(me(), "pmGroups", "pmg_" + "f".repeat(20)), { v: 1 }));
    await assertFails(deleteDoc(groupDoc(me())));

    await assertFails(updateDoc(groupDoc(admin()), { memberUids: [UID_ADMIN] }));
    await assertFails(updateDoc(groupDoc(superAdmin()), { memberUids: [UID_SUPER] }));

    await assertFails(updateDoc(memberDoc(me(), UID_ME), { readSeq: 99 }));
    await assertFails(setDoc(memberDoc(me(), UID_NON), { uid: UID_NON }));
    await assertFails(deleteDoc(memberDoc(me(), UID_ME)));

    await assertFails(updateDoc(messageDoc(me(), GROUP_MID_1), { body: "改" }));
    await assertFails(setDoc(messageDoc(me(), "pmgm_" + "9".repeat(32)), { seq: 11 }));
    await assertFails(deleteDoc(messageDoc(me(), GROUP_MID_1)));

    await assertFails(updateDoc(threadDoc(me(), UID_ME), { readSeq: 9 }));
    await assertFails(setDoc(threadDoc(me(), UID_ME, GID_JOINED), { groupId: GID_JOINED }));
    await assertFails(deleteDoc(threadDoc(me(), UID_ME)));

    await assertFails(setDoc(doc(me(), "pmGroupAudit", GID), { groupId: GID }));
    await assertFails(updateDoc(doc(me(), "pmGroupAudit", GID), { groupId: GID }));
    await assertFails(deleteDoc(doc(me(), "pmGroupAudit", GID)));
    await assertFails(setDoc(doc(me(), "pmGroupAudit", GID, "messages", AUDIT_MID), { body: "x" }));
    await assertFails(updateDoc(doc(me(), "pmGroupAudit", GID, "messages", AUDIT_MID), { body: "y" }));
    await assertFails(deleteDoc(doc(me(), "pmGroupAudit", GID, "messages", AUDIT_MID)));
  });

  test("14. 讀別人的 pmGroupThreads：deny", async () => {
    await assertFails(getDoc(threadDoc(me(), UID_OTHER)));
    await assertFails(getDocs(collection(me(), "users", UID_OTHER, "pmGroupThreads")));
  });

  test("15. 任何人讀 pmGroupAudit：deny", async () => {
    for (const db of [me(), admin(), superAdmin()]) {
      await assertFails(getDoc(doc(db, "pmGroupAudit", GID)));
      await assertFails(getDocs(collection(db, "pmGroupAudit")));
      await assertFails(getDoc(doc(db, "pmGroupAudit", GID, "messages", AUDIT_MID)));
      await assertFails(getDocs(collection(db, "pmGroupAudit", GID, "messages")));
    }
  });

  test("16. 未登入的所有讀取：deny", async () => {
    await assertFails(getDoc(groupDoc(guest())));
    await assertFails(getDoc(memberDoc(guest(), UID_ME)));
    await assertFails(getDoc(messageDoc(guest(), GROUP_MID_1)));
    await assertFails(getDoc(threadDoc(guest(), UID_ME)));
    await assertFails(getDoc(doc(guest(), "pmGroupAudit", GID)));
    await assertFails(getDoc(doc(guest(), "users", UID_ME, "pmThreads", CID)));
    await assertFails(getDoc(doc(guest(), "users", UID_ME, "pmMeta", "state")));
  });

  test("17. 1:1 回歸：客戶端寫自己的 pmThreads messages reactions：deny", async () => {
    await assertFails(updateDoc(
      doc(me(), "users", UID_ME, "pmThreads", CID, "messages", MID),
      { reactions: { [UID_OTHER]: "like" } },
    ));
  });

  test("§8.5 客戶端寫 memberColors：deny", async () => {
    await assertFails(updateDoc(groupDoc(me()), {
      memberColors: { [UID_ME]: 5, [UID_OTHER]: 6 },
    }));
    await assertFails(updateDoc(groupDoc(admin()), {
      memberColors: { [UID_ME]: 7 },
    }));
  });
});
