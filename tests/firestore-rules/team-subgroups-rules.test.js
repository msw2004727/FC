// 俱樂部小組 teams/{teamId}/subgroups/{sgId} Rules（2026-12-02，FC-B 第一段）。
// 讀：本隊成員／幹部／全站管理；建刪改名：主席、經理以上；貼標：教練以上，一次加一位本隊成員；sgId 限 sg01～sg20。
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

const PROJECT_ID = "demo-team-subgroups-test";
const RULES_PATH = path.resolve(__dirname, "..", "..", "firestore.rules");
const [EMULATOR_HOST, EMULATOR_PORT] = (
  process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8080"
).split(":");

const TEAM_ID = "tm_sg_team";
const LEGACY_DOC_ID = "tm_sg_legacy_doc";
const LEGACY_KEY = "legacy_sg_key";
const CAPTAIN = "sg_captain";
const LEADER = "sg_leader";
const COACH = "sg_coach";
const COACH_NO_KEY = "sg_coach_nokey";
const OWNER_NO_KEY = "sg_owner_nokey";
const MEMBER = "sg_member";
const MEMBER2 = "sg_member2";
const OUTSIDER = "sg_outsider";
const ADMIN = "sg_super";
const LEGACY_MEMBER = "sg_legacy_member";
const LEGACY_CAPTAIN = "sg_legacy_captain";
const NULL_ID_TEAM = "tm_sg_null_id";
const NULL_COACH = "sg_null_coach";
const NULL_OUTSIDER = "sg_null_outsider";
const GHOST = "sg_ghost_no_user_doc";

let testEnv;
jest.setTimeout(30000);

const as = (uid) => testEnv.authenticatedContext(uid).firestore();
const sgRef = (db, sgId, teamId = TEAM_ID) => doc(db, "teams", teamId, "subgroups", sgId);

function newGroup(uid, overrides = {}) {
  return {
    name: "A 隊",
    memberUids: [],
    gen: serverTimestamp(),
    createdByUid: uid,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    ...overrides,
  };
}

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
      name: "雷霆 FC",
      captainUid: CAPTAIN,
      ownerUid: OWNER_NO_KEY,
      leaderUids: [LEADER],
      coachUids: [COACH, COACH_NO_KEY],
    });
    // 舊俱樂部雙鍵：文件路徑 id 與 users.teamIds 存的 id 欄位不同
    await setDoc(doc(db, "teams", LEGACY_DOC_ID), {
      id: LEGACY_KEY,
      name: "舊俱樂部",
      captainUid: LEGACY_CAPTAIN,
      coachUids: [],
    });
    // id 欄位存在但為 null 的俱樂部（退修 P2：不得變成 null == null 放行）
    await setDoc(doc(db, "teams", NULL_ID_TEAM), { id: null, name: "null id", captainUid: CAPTAIN, coachUids: [NULL_COACH] });
    const user = (uid, extra = {}) => setDoc(doc(db, "users", uid), { uid, name: uid, role: "user", ...extra });
    await user(CAPTAIN, { teamIds: [TEAM_ID] });
    await user(LEADER, { teamIds: [TEAM_ID] });
    await user(COACH, { teamIds: [TEAM_ID] });
    await user(COACH_NO_KEY, { teamIds: [] });
    await user(OWNER_NO_KEY, { teamIds: [] });
    await user(MEMBER, { teamId: TEAM_ID, teamIds: [TEAM_ID] });
    await user(MEMBER2, { teamIds: [TEAM_ID] });
    await user(OUTSIDER, { teamIds: ["tm_other"] });
    await user(ADMIN, { role: "super_admin", teamIds: [] });
    await user(LEGACY_MEMBER, { teamId: LEGACY_KEY, teamIds: [LEGACY_KEY] });
    await user(LEGACY_CAPTAIN, { teamIds: [LEGACY_KEY] });
    await user(NULL_COACH, { teamIds: [NULL_ID_TEAM] });
    await user(NULL_OUTSIDER, { teamId: null });
    const seeded = { name: "A 隊", memberUids: [MEMBER], gen: Timestamp.fromMillis(1764000000000), createdByUid: CAPTAIN, createdAt: Timestamp.fromMillis(1764000000000), updatedAt: Timestamp.fromMillis(1764000000000) };
    await setDoc(sgRef(db, "sg01"), seeded);
    await setDoc(sgRef(db, "sg01", LEGACY_DOC_ID), { ...seeded, memberUids: [], createdByUid: LEGACY_CAPTAIN });
    await setDoc(sgRef(db, "sg01", NULL_ID_TEAM), { ...seeded, memberUids: [] });
  });
});

describe("讀取", () => {
  test.each([
    ["主席", CAPTAIN],
    ["經理", LEADER],
    ["教練", COACH],
    ["教練（users 沒寫 teamIds）", COACH_NO_KEY],
    ["成員", MEMBER],
    ["全站管理", ADMIN],
  ])("%s可讀單筆與整包", async (_label, uid) => {
    await assertSucceeds(getDoc(sgRef(as(uid), "sg01")));
    await assertSucceeds(getDocs(collection(as(uid), "teams", TEAM_ID, "subgroups")));
  });

  test("舊俱樂部雙鍵成員可讀", async () => {
    await assertSucceeds(getDocs(collection(as(LEGACY_MEMBER), "teams", LEGACY_DOC_ID, "subgroups")));
  });

  test("非成員、訪客被拒", async () => {
    await assertFails(getDoc(sgRef(as(OUTSIDER), "sg01")));
    await assertFails(getDocs(collection(as(OUTSIDER), "teams", TEAM_ID, "subgroups")));
    await assertFails(getDoc(sgRef(testEnv.unauthenticatedContext().firestore(), "sg01")));
  });
});

describe("建立", () => {
  test.each([
    ["主席", CAPTAIN],
    ["經理", LEADER],
    ["全站管理", ADMIN],
  ])("%s可建立", async (_label, uid) => {
    await assertSucceeds(setDoc(sgRef(as(uid), "sg02"), newGroup(uid)));
  });

  test("sg20 可建立（上限邊界）", async () => {
    await assertSucceeds(setDoc(sgRef(as(CAPTAIN), "sg20"), newGroup(CAPTAIN)));
  });

  test.each([
    ["教練", COACH],
    ["成員", MEMBER],
    ["非成員", OUTSIDER],
  ])("%s不能建立", async (_label, uid) => {
    await assertFails(setDoc(sgRef(as(uid), "sg02"), newGroup(uid)));
  });

  test.each(["sg00", "sg21", "sg1", "sg001", "sgA1", "group1", "SG02"])("代號 %s 超出 sg01～sg20 被拒", async (sgId) => {
    await assertFails(setDoc(sgRef(as(CAPTAIN), sgId), newGroup(CAPTAIN)));
    await assertFails(setDoc(sgRef(as(ADMIN), sgId), newGroup(ADMIN)));
  });

  test("形狀不符被拒", async () => {
    const db = as(CAPTAIN);
    await assertFails(setDoc(sgRef(db, "sg02"), newGroup(CAPTAIN, { memberUids: [MEMBER] })));
    await assertFails(setDoc(sgRef(db, "sg02"), newGroup(CAPTAIN, { gen: Timestamp.fromMillis(1764000000000) })));
    await assertFails(setDoc(sgRef(db, "sg02"), newGroup(CAPTAIN, { gen: 1764000000000 })));
    await assertFails(setDoc(sgRef(db, "sg02"), newGroup(CAPTAIN, { createdByUid: LEADER })));
    await assertFails(setDoc(sgRef(db, "sg02"), newGroup(CAPTAIN, { name: "一二三四五六七八九十一二三四五六七八九十一" })));
    await assertFails(setDoc(sgRef(db, "sg02"), newGroup(CAPTAIN, { name: "   " })));
    await assertFails(setDoc(sgRef(db, "sg02"), newGroup(CAPTAIN, { extra: true })));
    await assertFails(setDoc(sgRef(db, "sg02"), newGroup(CAPTAIN, { name: " A 隊" })));
    await assertFails(setDoc(sgRef(db, "sg02"), newGroup(CAPTAIN, { name: "A 隊 " })));
    await assertFails(setDoc(sgRef(db, "sg02"), newGroup(CAPTAIN, { name: 123 })));
    await assertFails(setDoc(sgRef(db, "sg02"), newGroup(CAPTAIN, { memberUids: "none" })));
  });

  test("覆寫既有代號（同時建立撞號）被拒", async () => {
    await assertFails(setDoc(sgRef(as(LEADER), "sg01"), newGroup(LEADER)));
  });

  test("刪掉重建會拿到新世代", async () => {
    const db = as(CAPTAIN);
    await assertSucceeds(deleteDoc(sgRef(db, "sg01")));
    await assertSucceeds(setDoc(sgRef(db, "sg01"), newGroup(CAPTAIN, { name: "新 A 隊" })));
    const snap = await getDoc(sgRef(db, "sg01"));
    expect(snap.data().gen.toMillis()).not.toBe(1764000000000);
  });
});

describe("改名與貼標", () => {
  test("主席、經理可改名；教練、成員不能改名", async () => {
    await assertSucceeds(updateDoc(sgRef(as(CAPTAIN), "sg01"), { name: "甲隊", updatedAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(sgRef(as(LEADER), "sg01"), { name: "乙隊", updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(sgRef(as(COACH), "sg01"), { name: "丙隊", updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(sgRef(as(MEMBER), "sg01"), { name: "丁隊", updatedAt: serverTimestamp() }));
  });

  test("教練可加一位本隊成員、可加自己、可移除", async () => {
    const db = as(COACH);
    await assertSucceeds(updateDoc(sgRef(db, "sg01"), { memberUids: [MEMBER, MEMBER2], updatedAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(sgRef(db, "sg01"), { memberUids: [MEMBER, MEMBER2, COACH], updatedAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(sgRef(db, "sg01"), { memberUids: [MEMBER2], updatedAt: serverTimestamp() }));
  });

  test("沒寫 teamIds 的教練可以把自己加進小組（教練名單上的人算本隊）", async () => {
    await assertSucceeds(updateDoc(sgRef(as(COACH_NO_KEY), "sg01"), { memberUids: [MEMBER, COACH_NO_KEY], updatedAt: serverTimestamp() }));
  });

  test("擁有者（users 沒寫 teamIds）在幹部欄位上，可被加入", async () => {
    await assertSucceeds(updateDoc(sgRef(as(COACH), "sg01"), { memberUids: [MEMBER, OWNER_NO_KEY], updatedAt: serverTimestamp() }));
  });

  test("主席可加成員；全站管理可貼標", async () => {
    await assertSucceeds(updateDoc(sgRef(as(CAPTAIN), "sg01"), { memberUids: [MEMBER, MEMBER2], updatedAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(sgRef(as(ADMIN), "sg01"), { memberUids: [MEMBER2], updatedAt: serverTimestamp() }));
  });

  test("舊俱樂部雙鍵成員可被加入", async () => {
    await assertSucceeds(updateDoc(sgRef(as(LEGACY_CAPTAIN), "sg01", LEGACY_DOC_ID), { memberUids: [LEGACY_MEMBER], updatedAt: serverTimestamp() }));
  });

  test("加入非成員、一次加兩位、新成員不在尾端、重複 uid 都被拒", async () => {
    const db = as(COACH);
    await assertFails(updateDoc(sgRef(db, "sg01"), { memberUids: [MEMBER, OUTSIDER], updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(sgRef(db, "sg01"), { memberUids: [MEMBER, MEMBER2, LEADER], updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(sgRef(db, "sg01"), { memberUids: [MEMBER2, MEMBER], updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(sgRef(db, "sg01"), { memberUids: [MEMBER, MEMBER], updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(sgRef(as(CAPTAIN), "sg01"), { memberUids: [MEMBER, OUTSIDER], updatedAt: serverTimestamp() }));
  });

  test("俱樂部 id 欄位為 null、外人 teamId 也為 null：教練加入外人被拒（同隊成員仍可加）", async () => {
    const db = as(NULL_COACH);
    await assertFails(updateDoc(sgRef(db, "sg01", NULL_ID_TEAM), { memberUids: [NULL_OUTSIDER], updatedAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(sgRef(db, "sg01", NULL_ID_TEAM), { memberUids: [NULL_COACH], updatedAt: serverTimestamp() }));
  });

  test("全站管理也受新增檢查：加入非本隊者、一次加多位都被拒", async () => {
    const db = as(ADMIN);
    await assertFails(updateDoc(sgRef(db, "sg01"), { memberUids: [MEMBER, OUTSIDER], updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(sgRef(db, "sg01"), { memberUids: [MEMBER, MEMBER2, LEADER], updatedAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(sgRef(db, "sg01"), { name: "管理改名", updatedAt: serverTimestamp() }));
  });

  test("形狀：名稱前後空白、name 非字串、memberUids 非 list、超過 200 人都被拒", async () => {
    await assertFails(updateDoc(sgRef(as(CAPTAIN), "sg01"), { name: " 甲隊 ", updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(sgRef(as(CAPTAIN), "sg01"), { name: 123, updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(sgRef(as(COACH), "sg01"), { memberUids: MEMBER, updatedAt: serverTimestamp() }));
    const full = Array.from({ length: 200 }, (_, i) => `filler_${i}`);
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await updateDoc(sgRef(ctx.firestore(), "sg01"), { memberUids: full });
    });
    await assertFails(updateDoc(sgRef(as(COACH), "sg01"), { memberUids: [...full, MEMBER2], updatedAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(sgRef(as(COACH), "sg01"), { memberUids: full.slice(1), updatedAt: serverTimestamp() }));
  });

  test("加入沒有 users 文件又不在幹部欄位的 uid 被拒", async () => {
    await assertFails(updateDoc(sgRef(as(COACH), "sg01"), { memberUids: [MEMBER, GHOST], updatedAt: serverTimestamp() }));
  });

  test("教練同一次寫入改名又改成員被拒", async () => {
    await assertFails(updateDoc(sgRef(as(COACH), "sg01"), { name: "教練改名", memberUids: [MEMBER, MEMBER2], updatedAt: serverTimestamp() }));
  });

  test("成員、非成員不能貼標", async () => {
    await assertFails(updateDoc(sgRef(as(MEMBER), "sg01"), { memberUids: [MEMBER, MEMBER2], updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(sgRef(as(MEMBER), "sg01"), { memberUids: [], updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(sgRef(as(OUTSIDER), "sg01"), { memberUids: [MEMBER, OUTSIDER], updatedAt: serverTimestamp() }));
  });

  test("世代、建立時間、建立者不能改；updatedAt 必須是伺服器時間", async () => {
    const db = as(CAPTAIN);
    await assertFails(updateDoc(sgRef(db, "sg01"), { gen: serverTimestamp(), updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(sgRef(db, "sg01"), { createdAt: serverTimestamp(), updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(sgRef(db, "sg01"), { createdByUid: LEADER, updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(sgRef(db, "sg01"), { name: "甲隊" }));
    await assertFails(updateDoc(sgRef(as(ADMIN), "sg01"), { gen: serverTimestamp(), updatedAt: serverTimestamp() }));
  });
});

describe("刪除", () => {
  test("主席、經理、全站管理可刪", async () => {
    await assertSucceeds(deleteDoc(sgRef(as(CAPTAIN), "sg01")));
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(sgRef(db, "sg02"), { name: "B", memberUids: [], gen: Timestamp.now(), createdByUid: CAPTAIN, createdAt: Timestamp.now(), updatedAt: Timestamp.now() });
      await setDoc(sgRef(db, "sg03"), { name: "C", memberUids: [], gen: Timestamp.now(), createdByUid: CAPTAIN, createdAt: Timestamp.now(), updatedAt: Timestamp.now() });
    });
    await assertSucceeds(deleteDoc(sgRef(as(LEADER), "sg02")));
    await assertSucceeds(deleteDoc(sgRef(as(ADMIN), "sg03")));
  });

  test("教練、成員、非成員不能刪", async () => {
    await assertFails(deleteDoc(sgRef(as(COACH), "sg01")));
    await assertFails(deleteDoc(sgRef(as(MEMBER), "sg01")));
    await assertFails(deleteDoc(sgRef(as(OUTSIDER), "sg01")));
  });
});

describe("撤職後", () => {
  async function revoke(teamPatch, userPatch) {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      if (Object.keys(teamPatch).length) await updateDoc(doc(db, "teams", TEAM_ID), teamPatch);
      if (userPatch) await updateDoc(doc(db, "users", userPatch.uid), userPatch.data);
    });
  }

  test("教練撤職（仍是成員）：可讀、不能貼標", async () => {
    await revoke({ coachUids: [COACH_NO_KEY] });
    await assertSucceeds(getDoc(sgRef(as(COACH), "sg01")));
    await assertFails(updateDoc(sgRef(as(COACH), "sg01"), { memberUids: [MEMBER, MEMBER2], updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(sgRef(as(COACH), "sg01"), { memberUids: [], updatedAt: serverTimestamp() }));
  });

  test("教練撤職且不是成員：讀寫都被拒", async () => {
    await revoke({ coachUids: [COACH] });
    await assertFails(getDoc(sgRef(as(COACH_NO_KEY), "sg01")));
    await assertFails(updateDoc(sgRef(as(COACH_NO_KEY), "sg01"), { memberUids: [], updatedAt: serverTimestamp() }));
  });

  test("經理撤職後不能建、改名、刪", async () => {
    await revoke({ leaderUids: [] }, { uid: LEADER, data: { teamIds: [] } });
    await assertFails(getDoc(sgRef(as(LEADER), "sg01")));
    await assertFails(setDoc(sgRef(as(LEADER), "sg02"), newGroup(LEADER)));
    await assertFails(updateDoc(sgRef(as(LEADER), "sg01"), { name: "甲隊", updatedAt: serverTimestamp() }));
    await assertFails(deleteDoc(sgRef(as(LEADER), "sg01")));
  });

  test("成員離隊後不能讀", async () => {
    await revoke({}, { uid: MEMBER, data: { teamId: null, teamIds: [] } });
    await assertFails(getDoc(sgRef(as(MEMBER), "sg01")));
  });
});
