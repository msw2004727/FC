/**
 * 俱樂部最高職位鏡像（users.clubRoleTop／clubRoleTopAt，站長 12-11 選乙）在 Rules 下的 allow / deny。
 *
 *   - 兩欄只由 Functions onTeamStaffMirror（Admin SDK）寫；Client SDK 任何身分都不得建立或修改。
 *   - 建立：userRootCreateAllowedKeys 白名單本來就不含，另加進 forbiddenUserRootCreateKeys（雙保險）。
 *   - 更新：本人、登入、俱樂部欄位、加入審核等路徑都是 hasOnly 白名單；唯一非白名單的 super_admin 路徑已加進禁改名單。
 *   - 讀取：沿用 users 根文件 isAuth()（職位在俱樂部頁本來就公開）。
 *   - 每個拒絕案例都有「同一身分、同一文件、只差欄位」的允許對照。
 *
 * 執行（需 Firestore emulator）：npm run test:rules
 */

const fs = require("fs");
const path = require("path");
const { initializeTestEnvironment, assertFails, assertSucceeds } = require("@firebase/rules-unit-testing");
const { doc, getDoc, setDoc, updateDoc, deleteField, setLogLevel, serverTimestamp } = require("firebase/firestore");

const PROJECT_ID = "demo-club-role-top-rules";
const RULES_PATH = path.resolve(__dirname, "..", "..", "firestore.rules");
const [EMULATOR_HOST, EMULATOR_PORT] = (process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8080").split(":");

jest.setTimeout(20000);

let testEnv;

const OWNER_UID = "uid_crt_owner";
const OTHER_UID = "uid_crt_other";
const NEW_UID = "uid_crt_new";
const COACH_UID = "uid_crt_coach";
const ADMIN_UID = "uid_crt_admin";
const SUPER_UID = "uid_crt_super";

function authAs(uid, role) {
  return testEnv.authenticatedContext(uid, { role }).firestore();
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
}, 60000);

beforeEach(async () => {
  await testEnv.clearFirestore();
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    const users = [
      [OWNER_UID, "user", { clubRoleTop: "leader" }],
      [OTHER_UID, "user", {}],
      [COACH_UID, "coach", {}],
      [ADMIN_UID, "admin", {}],
      [SUPER_UID, "super_admin", {}],
    ];
    for (const [uid, role, extra] of users) {
      await setDoc(doc(db, "users", uid), {
        uid,
        role,
        displayName: uid,
        teamId: null,
        teamName: null,
        teamIds: [],
        teamNames: [],
        ...extra,
      });
    }
  });
});

afterAll(async () => {
  if (testEnv) await testEnv.cleanup();
});

describe("users：clubRoleTop 只由 Functions 寫", () => {
  test("1. 已登入者讀別人的 clubRoleTop → 允許", async () => {
    const snap = await assertSucceeds(getDoc(doc(authAs(OTHER_UID, "user"), "users", OWNER_UID)));
    expect(snap.get("clubRoleTop")).toBe("leader");
  });

  test("2. 對照：本人建立 users 文件（不帶 clubRoleTop）→ 允許", async () => {
    await assertSucceeds(setDoc(doc(authAs(NEW_UID, "user"), "users", NEW_UID), {
      uid: NEW_UID, displayName: "新人", teamId: null,
    }));
  });

  test.each(["clubRoleTop", "clubRoleTopAt"])("3. 本人建立 users 文件夾帶 %s → 拒", async (field) => {
    await assertFails(setDoc(doc(authAs(NEW_UID, "user"), "users", NEW_UID), {
      uid: NEW_UID, displayName: "新人", teamId: null,
      [field]: field === "clubRoleTop" ? "captain" : serverTimestamp(),
    }));
  });

  test("4. 對照：本人改 displayName → 允許", async () => {
    await assertSucceeds(updateDoc(doc(authAs(OWNER_UID, "user"), "users", OWNER_UID), { displayName: "改名" }));
  });

  test("5. 本人把自己的 clubRoleTop 改成 captain → 拒", async () => {
    await assertFails(updateDoc(doc(authAs(OWNER_UID, "user"), "users", OWNER_UID), { clubRoleTop: "captain" }));
  });

  test("6. 本人清掉自己的 clubRoleTop → 拒", async () => {
    await assertFails(updateDoc(doc(authAs(OWNER_UID, "user"), "users", OWNER_UID), { clubRoleTop: deleteField() }));
  });

  test("7. 本人夾帶在 displayName 一起寫 clubRoleTop → 拒（對照案例 4）", async () => {
    await assertFails(updateDoc(doc(authAs(OTHER_UID, "user"), "users", OTHER_UID), { displayName: "改名", clubRoleTop: "coach" }));
  });

  test("8. 對照：super_admin 改別人 displayName → 允許", async () => {
    await assertSucceeds(updateDoc(doc(authAs(SUPER_UID, "super_admin"), "users", OTHER_UID), { displayName: "超管改名" }));
  });

  test.each(["clubRoleTop", "clubRoleTopAt"])("9. super_admin 直寫別人的 %s → 拒（isSafeSuperAdminUserUpdate 禁改名單）", async (field) => {
    await assertFails(updateDoc(doc(authAs(SUPER_UID, "super_admin"), "users", OTHER_UID), {
      [field]: field === "clubRoleTop" ? "captain" : serverTimestamp(),
    }));
  });

  test("10. super_admin 清別人的 clubRoleTop → 拒", async () => {
    await assertFails(updateDoc(doc(authAs(SUPER_UID, "super_admin"), "users", OWNER_UID), { clubRoleTop: deleteField() }));
  });

  test("11. coach 以上改別人的俱樂部欄位時夾帶 clubRoleTop → 拒", async () => {
    await assertFails(updateDoc(doc(authAs(COACH_UID, "coach"), "users", OTHER_UID), { teamIds: [], clubRoleTop: "coach" }));
  });

  test("12. admin 直寫別人的 clubRoleTop → 拒", async () => {
    await assertFails(updateDoc(doc(authAs(ADMIN_UID, "admin"), "users", OTHER_UID), { clubRoleTop: "leader" }));
  });
});
