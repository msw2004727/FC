/**
 * 活動分類 events.intensityLevel 編輯（FC-B 站長 12-01 方案 B）在 Rules 下的 allow / deny。
 *
 *   - Rules 只把 intensityLevel 加進 eventUpdateBasicFieldsOnly 與 eventScopedRoleFieldsOnly 兩個 hasOnly 白名單，
 *     不檢查值域（讀取端 getEventIntensity 只認 beginner／high-intensity）。建立本來就沒有 keys 白名單。
 *   - 選回「一般」＝deleteField()，affectedKeys 同樣含 intensityLevel。
 *   - 非主辦／缺 own_edit_basic／報名名額路徑夾帶仍拒；每個拒絕案例都有只差身分或欄位的允許對照。
 *
 * events update 的拒絕案例在 emulator 常以「maximum of 1000 expressions」收場（見 rules-budget skill），
 * 錯誤訊息不能區分拒絕原因；所以每個拒絕案例都有一個「同一身分、同一文件、只差欄位」的允許對照案例。
 *
 * 執行（需 Firestore emulator）：
 *   npm run test:rules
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
  getDoc,
  setDoc,
  updateDoc,
  deleteField,
  setLogLevel,
  serverTimestamp,
  Timestamp,
} = require("firebase/firestore");

const PROJECT_ID = "demo-event-intensity-rules";
const RULES_PATH = path.resolve(__dirname, "..", "..", "firestore.rules");
const [EMULATOR_HOST, EMULATOR_PORT] = (
  process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8080"
).split(":");

jest.setTimeout(20000);

let testEnv;

const OWNER_UID = "uid_int_owner";
const DELEGATE_UID = "uid_int_delegate";
const OTHER_UID = "uid_int_other";
const COACH_UID = "uid_int_coach";
const ADMIN_UID = "uid_int_admin";
const SUPER_UID = "uid_int_super";

const EVENT_USER_ID = "ce_int_user";
const EVENT_COACH_ID = "ce_int_coach";

const BASE_USER_CAPS = [
  "user.activity.basic_create",
  "user.activity.own_edit_basic",
];


function authAs(uid, role, isAdmin = false) {
  const claims = { role };
  if (isAdmin) claims.admin = true;
  return testEnv.authenticatedContext(uid, claims).firestore();
}

function eventPayload(overrides = {}) {
  return {
    id: EVENT_USER_ID,
    clientRequestId: EVENT_USER_ID,
    title: "週末練球",
    type: "friendly",
    status: "open",
    location: "台北市大安運動中心",
    date: "2099/05/15 15:00~17:00",
    startTimestamp: new Date("2099-05-15T07:00:00.000Z"),
    endTimestamp: new Date("2099-05-15T09:00:00.000Z"),
    max: 20,
    minAge: 0,
    notes: "",
    sportTag: "football",
    regOpenTime: null,
    image: "https://example.com/cover.jpg",
    gradient: "linear-gradient(135deg,#0d9488,#065f46)",
    current: 0,
    waitlist: 0,
    participants: [],
    waitlistNames: [],
    contact: "",
    icon: "",
    countdown: "",
    creator: "主辦",
    creatorUid: OWNER_UID,
    delegates: [{ uid: DELEGATE_UID, name: "委託人" }],
    delegateUids: [DELEGATE_UID],
    regionEnabled: false,
    region: "",
    cities: [],
    feeEnabled: false,
    fee: 0,
    teamOnly: false,
    isPublic: false,
    creatorTeamId: null,
    creatorTeamName: null,
    creatorTeamIds: [],
    creatorTeamNames: [],
    genderRestrictionEnabled: false,
    allowedGender: "",
    privateEvent: false,
    socialLinksEnabled: false,
    socialLinks: [],
    earlyBirdEnabled: false,
    earlyBirdCost: 0,
    earlyBirdPolicyVersion: null,
    createdAt: new Date("2099-01-01T00:00:00.000Z"),
    updatedAt: new Date("2099-01-01T00:00:00.000Z"),
    ...overrides,
  };
}

const COACH_EVENT = {
  id: EVENT_COACH_ID,
  clientRequestId: EVENT_COACH_ID,
  creatorUid: COACH_UID,
  creator: "王教練",
  delegates: [],
  delegateUids: [],
};

const touch = (fields) => ({ ...fields, updatedAt: serverTimestamp() });
const updateEvent = (db, eventId, data) => updateDoc(doc(db, "events", eventId), data);

async function seedDoc(pathSegments, data) {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), ...pathSegments), data);
  });
}

async function readAsAdminSdk(pathSegments) {
  let data = null;
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const snap = await getDoc(doc(ctx.firestore(), ...pathSegments));
    data = snap.exists() ? snap.data() : null;
  });
  return data;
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
      [OWNER_UID, "user"],
      [DELEGATE_UID, "user"],
      [OTHER_UID, "user"],
      [COACH_UID, "coach"],
      [ADMIN_UID, "admin"],
      [SUPER_UID, "super_admin"],
    ];
    for (const [uid, role] of users) {
      await setDoc(doc(db, "users", uid), {
        uid,
        role,
        displayName: uid,
        teamId: null,
        teamName: null,
        teamIds: [],
        teamNames: [],
      });
    }
    for (const role of ["user", "coach", "super_admin"]) {
      await setDoc(doc(db, "rolePermissions", role), { permissions: [] });
    }
    await setDoc(doc(db, "rolePermissions", "admin"), {
      permissions: ["event.edit_all", "activity.manage.entry", "admin.repair.no_show_adjust"],
    });
    await setDoc(doc(db, "roleActivityCapabilities", "user"), {
      catalogVersion: 1,
      capabilities: BASE_USER_CAPS,
    });
    for (const role of ["coach", "admin", "super_admin"]) {
      await setDoc(doc(db, "roleActivityCapabilities", role), { catalogVersion: 1, capabilities: [] });
    }
    await setDoc(doc(db, "events", EVENT_USER_ID), eventPayload());
    await setDoc(doc(db, "events", EVENT_COACH_ID), eventPayload(COACH_EVENT));
  });
});

afterAll(async () => {
  await testEnv.cleanup();
});

describe("allow: 編輯改 events.intensityLevel", () => {
  test("1. 一般 user 主辦（own_edit_basic）改標題＋分類 beginner → 允許（eventUpdateBasicFieldsOnly）", async () => {
    await assertSucceeds(
      updateEvent(authAs(OWNER_UID, "user"), EVENT_USER_ID, touch({ title: "改標題", intensityLevel: "beginner" }))
    );
    expect((await readAsAdminSdk(["events", EVENT_USER_ID])).intensityLevel).toBe("beginner");
  });

  test("2. 一般 user 主辦把 beginner 改成 high-intensity → 允許", async () => {
    await seedDoc(["events", EVENT_USER_ID], eventPayload({ intensityLevel: "beginner" }));
    await assertSucceeds(
      updateEvent(authAs(OWNER_UID, "user"), EVENT_USER_ID, touch({ intensityLevel: "high-intensity" }))
    );
  });

  test("3. 一般 user 主辦選回一般（deleteField）→ 允許，欄位被刪除", async () => {
    await seedDoc(["events", EVENT_USER_ID], eventPayload({ intensityLevel: "beginner" }));
    await assertSucceeds(
      updateEvent(authAs(OWNER_UID, "user"), EVENT_USER_ID, touch({ title: "改回一般", intensityLevel: deleteField() }))
    );
    const after = await readAsAdminSdk(["events", EVENT_USER_ID]);
    expect(Object.prototype.hasOwnProperty.call(after, "intensityLevel")).toBe(false);
  });

  test("4. 一般 user 委託人（own_edit_basic）改分類 → 允許", async () => {
    await assertSucceeds(
      updateEvent(authAs(DELEGATE_UID, "user"), EVENT_USER_ID, touch({ intensityLevel: "high-intensity" }))
    );
  });

  test("5. 教練主辦改分類＋lateCancelHours → 允許（isScopedRoleBasicUpdate／eventScopedRoleFieldsOnly）", async () => {
    await assertSucceeds(
      updateEvent(
        authAs(COACH_UID, "coach"),
        EVENT_COACH_ID,
        touch({ title: "教練改", lateCancelHours: 6, intensityLevel: "beginner" })
      )
    );
  });

  test("6. 教練主辦選回一般（deleteField）→ 允許", async () => {
    await seedDoc(["events", EVENT_COACH_ID], eventPayload({ ...COACH_EVENT, intensityLevel: "high-intensity" }));
    await assertSucceeds(
      updateEvent(authAs(COACH_UID, "coach"), EVENT_COACH_ID, touch({ intensityLevel: deleteField() }))
    );
  });

  test("6b. 一般 user 委託人選回一般（deleteField）→ 允許", async () => {
    await seedDoc(["events", EVENT_USER_ID], eventPayload({ intensityLevel: "beginner" }));
    await assertSucceeds(
      updateEvent(authAs(DELEGATE_UID, "user"), EVENT_USER_ID, touch({ intensityLevel: deleteField() }))
    );
  });

  test("7b. super_admin 改別人活動的分類 → 允許（全站管理路徑，改前即可）", async () => {
    await assertSucceeds(
      updateEvent(authAs(SUPER_UID, "super_admin"), EVENT_USER_ID, touch({ intensityLevel: "high-intensity" }))
    );
  });

  test("7. admin（event.edit_all）改分類 → 允許", async () => {
    await assertSucceeds(
      updateEvent(authAs(ADMIN_UID, "admin", true), EVENT_USER_ID, touch({ intensityLevel: "beginner" }))
    );
  });
});

describe("沒改分類的編輯不受影響", () => {
  test("8. 已有 beginner 的活動，主辦只改標題（不帶分類）→ 允許，分類保留", async () => {
    await seedDoc(["events", EVENT_USER_ID], eventPayload({ intensityLevel: "beginner" }));
    await assertSucceeds(updateEvent(authAs(OWNER_UID, "user"), EVENT_USER_ID, touch({ title: "只改標題" })));
    expect((await readAsAdminSdk(["events", EVENT_USER_ID])).intensityLevel).toBe("beginner");
  });
});

describe("deny: 非主辦寫 events.intensityLevel", () => {
  test("9. 非主辦、非委託人的一般 user 改分類 → 拒（對照案例 1）", async () => {
    await assertFails(
      updateEvent(authAs(OTHER_UID, "user"), EVENT_USER_ID, touch({ intensityLevel: "beginner" }))
    );
  });

  test("10. 一般 user 主辦但沒有 own_edit_basic 改分類 → 拒（對照案例 1）", async () => {
    await seedDoc(["roleActivityCapabilities", "user"], {
      catalogVersion: 1,
      capabilities: ["user.activity.basic_create"],
    });
    await assertFails(
      updateEvent(authAs(OWNER_UID, "user"), EVENT_USER_ID, touch({ intensityLevel: "beginner" }))
    );
  });

  test("11. 任一登入者經報名名額欄位路徑夾帶分類 → 拒（isSignupFieldsOnly 白名單不含）", async () => {
    await assertFails(
      updateEvent(authAs(OTHER_UID, "user"), EVENT_USER_ID, touch({ current: 1, intensityLevel: "beginner" }))
    );
  });

  test("11b. 教練改別人（一般 user 主辦）活動的分類 → 拒（isScopedRoleBasicUpdate 需是主辦／委託人；對照案例 5）", async () => {
    await assertFails(
      updateEvent(authAs(COACH_UID, "coach"), EVENT_USER_ID, touch({ intensityLevel: "beginner" }))
    );
  });

  test("12. 非主辦用 deleteField 清掉別人活動的分類 → 拒（對照案例 3）", async () => {
    await seedDoc(["events", EVENT_USER_ID], eventPayload({ intensityLevel: "beginner" }));
    await assertFails(
      updateEvent(authAs(OTHER_UID, "user"), EVENT_USER_ID, touch({ intensityLevel: deleteField() }))
    );
  });
});
