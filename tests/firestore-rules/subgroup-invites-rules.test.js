// 小組專屬邀請連結（FC-B）：teams/{teamId}/subgroupInvites、subgroupInviteMeta 只有 Callable（Admin SDK）能存取。
// firestore.rules 沒有萬用比對，新子集合對用戶端一律預設拒絕；本檔把這個事實鎖住，
// 未登入、本隊成員、本隊經理、team.manage_all 持有者四種身分對兩個子集合的 get／list／create／update／delete 全部被拒。
// 同時確認既有 subgroups 子集合的行為沒被牽動（本隊成員仍可讀、經理仍可建）。
const fs = require("fs");
const path = require("path");
const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require("@firebase/rules-unit-testing");
const {
  doc,
  getDoc,
  getDocs,
  collection,
  setDoc,
  updateDoc,
  deleteDoc,
  serverTimestamp,
  Timestamp,
  setLogLevel,
} = require("firebase/firestore");

const PROJECT_ID = "demo-subgroup-invites-test";
const RULES_PATH = path.resolve(__dirname, "..", "..", "firestore.rules");
const [EMULATOR_HOST, EMULATOR_PORT] = (
  process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8080"
).split(":");

const TEAM_ID = "tm_iv_team";
const CAPTAIN = "iv_captain";
const MEMBER = "iv_member";
const MANAGER_ALL = "iv_manage_all";
const IV_ID = "AbCdEfGhIjKlMnOpQrSt";

let testEnv;
jest.setTimeout(30000);

const AS = {
  unauthenticated: () => testEnv.unauthenticatedContext().firestore(),
  member: () => testEnv.authenticatedContext(MEMBER).firestore(),
  manager: () => testEnv.authenticatedContext(CAPTAIN).firestore(),
  manageAll: () => testEnv.authenticatedContext(MANAGER_ALL).firestore(),
};
const IDENTITIES = Object.keys(AS);

const ivRef = (db) => doc(db, "teams", TEAM_ID, "subgroupInvites", IV_ID);
const ivCol = (db) => collection(db, "teams", TEAM_ID, "subgroupInvites");
const metaRef = (db) => doc(db, "teams", TEAM_ID, "subgroupInviteMeta", "sg01");
const metaCol = (db) => collection(db, "teams", TEAM_ID, "subgroupInviteMeta");

const inviteData = () => ({
  sgId: "sg01",
  sgGen: 1764000000000,
  days: 7,
  expiresAtMs: 1764600000000,
  expireAt: Timestamp.fromMillis(1765200000000),
  status: "open",
  createdByUid: CAPTAIN,
  createdAt: serverTimestamp(),
  createdAtMs: 1764000000000,
  revokedAt: null,
  revokedByUid: null,
  updatedAt: serverTimestamp(),
  schemaVersion: 1,
});
const metaData = () => ({
  open: [{ ivId: IV_ID, expiresAtMs: 1764600000000 }],
  dailyCount: 1,
  dailyDayStartMs: 1763999999000,
  updatedAt: serverTimestamp(),
  schemaVersion: 1,
});

beforeAll(async () => {
  setLogLevel("error");
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      host: EMULATOR_HOST,
      port: parseInt(EMULATOR_PORT, 10),
      rules: fs.readFileSync(RULES_PATH, "utf8"),
    },
  });
});

afterAll(async () => {
  if (testEnv) await testEnv.cleanup();
});

beforeEach(async () => {
  await testEnv.clearFirestore();
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, "teams", TEAM_ID), {
      id: TEAM_ID,
      name: "邀請測試俱樂部",
      captainUid: CAPTAIN,
      leaderUids: [],
      coachUids: [],
    });
    const user = (uid, extra = {}) => setDoc(doc(db, "users", uid), { uid, name: uid, role: "user", ...extra });
    await user(CAPTAIN, { teamIds: [TEAM_ID] });
    await user(MEMBER, { teamIds: [TEAM_ID] });
    await user(MANAGER_ALL, { role: "admin", teamIds: [] });
    // team.manage_all 持有者：角色層權限（Rules hasPerm 要求 rolePermissions/{role} 文件存在）
    await setDoc(doc(db, "rolePermissions", "admin"), { permissions: ["team.manage_all"] });
    await setDoc(doc(db, "userPermissionGrants", MANAGER_ALL), { permissions: ["team.manage_all"], enabled: true });
    await setDoc(ivRef(db), { ...inviteData(), createdAt: Timestamp.fromMillis(1764000000000), updatedAt: Timestamp.fromMillis(1764000000000) });
    await setDoc(metaRef(db), { ...metaData(), updatedAt: Timestamp.fromMillis(1764000000000) });
    await setDoc(doc(db, "teams", TEAM_ID, "subgroups", "sg01"), {
      name: "A 隊",
      memberUids: [MEMBER],
      gen: Timestamp.fromMillis(1764000000000),
      createdByUid: CAPTAIN,
      createdAt: Timestamp.fromMillis(1764000000000),
      updatedAt: Timestamp.fromMillis(1764000000000),
    });
  });
});

describe.each(IDENTITIES)("subgroupInvites／subgroupInviteMeta 對用戶端全拒：%s", (who) => {
  test("subgroupInvites get／list 被拒", async () => {
    const db = AS[who]();
    await assertFails(getDoc(ivRef(db)));
    await assertFails(getDocs(ivCol(db)));
  });

  test("subgroupInvites create／update／delete 被拒", async () => {
    const db = AS[who]();
    await assertFails(setDoc(doc(db, "teams", TEAM_ID, "subgroupInvites", "ZyXwVuTsRqPoNmLkJiHg"), inviteData()));
    await assertFails(updateDoc(ivRef(db), { status: "revoked" }));
    await assertFails(deleteDoc(ivRef(db)));
  });

  test("subgroupInviteMeta get／list 被拒", async () => {
    const db = AS[who]();
    await assertFails(getDoc(metaRef(db)));
    await assertFails(getDocs(metaCol(db)));
  });

  test("subgroupInviteMeta create／update／delete 被拒", async () => {
    const db = AS[who]();
    await assertFails(setDoc(doc(db, "teams", TEAM_ID, "subgroupInviteMeta", "sg02"), metaData()));
    await assertFails(updateDoc(metaRef(db), { dailyCount: 0 }));
    await assertFails(deleteDoc(metaRef(db)));
  });
});

describe("既有 subgroups 子集合回歸", () => {
  test("本隊成員仍可讀小組", async () => {
    await assertSucceeds(getDoc(doc(AS.member(), "teams", TEAM_ID, "subgroups", "sg01")));
  });

  test("經理仍可建立小組", async () => {
    await assertSucceeds(
      setDoc(doc(AS.manager(), "teams", TEAM_ID, "subgroups", "sg02"), {
        name: "B 隊",
        memberUids: [],
        gen: serverTimestamp(),
        createdByUid: CAPTAIN,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      }),
    );
  });

  test("未登入仍不能讀小組", async () => {
    await assertFails(getDoc(doc(AS.unauthenticated(), "teams", TEAM_ID, "subgroups", "sg01")));
  });
});
