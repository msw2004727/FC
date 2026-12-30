"use strict";

// 名額編輯權限對照：同一組案例同時做兩件事，逐格比對——
//   ① 以該身分經 firestore.rules 直寫 events.max（Rules 模擬器）
//   ② functions/index.js 的 getEventCapacityEditAccess＋canEditEventCapacityForAccess（讀同一個模擬器的同一批文件）
// 標準：helper 不得比 Rules「寫明的授權」寬。兩邊結果不同的格子只能是 BUDGET_LIMITED 與 KNOWN_STRICTER 逐格列出的那些，
// 多一格、少一格、或其中一格的結果改變都算失敗。改 Rules 或 helper 任一邊都要跑。
//
// BUDGET_LIMITED 的原因：Rules 的條件文字允許，只換計算順序就會允許，推定是單次請求的運算量上限，
// 不是兩邊的授權規則不同。檔尾的測試直接從 firestore.rules 產生「只留一個條件分支」與「條件不變、只換順序」的版本來證明。
// （模擬器對一般的拒絕也會附上「maximum of 1000 expressions」字樣，所以不能用錯誤訊息當依據。）
// 這份清單不是慣例，不可為了讓測試通過而加格子：新出現的差異要先查清原因並另行裁定。
// 案例不含報名，排除「max ≥ current」這個資料條件。
//
// 執行：npm run test:functions:emulator，或
//   node scripts/emu-isolated.js --only firestore --project demo-capacity-parity --tag parity
//     --cmd "npx jest --runInBand tests/emulator/event-capacity-permission-parity-emulator.test.js"
// EVENT_CAPACITY_PARITY_LOG 指定檔案時，寫出每一格的結果（TSV）。

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { initializeTestEnvironment } = require("@firebase/rules-unit-testing");
const { doc, updateDoc, setLogLevel } = require("firebase/firestore");
const { hasEffectivePermission } = require("../../functions/team-permission");
const { fullEvent } = require("../firestore-rules/t090a-fixtures");

const FUNCTIONS_DIR = path.resolve(__dirname, "../../functions");
const fromFunctions = (id) => require(require.resolve(id, { paths: [FUNCTIONS_DIR] }));
const { initializeApp, deleteApp } = fromFunctions("firebase-admin/app");
const { getFirestore } = fromFunctions("firebase-admin/firestore");

const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || "";
const PROJECT_ID = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "demo-capacity-parity";

jest.setTimeout(300000);

const EDIT = "user.activity.own_edit_basic";
const SITE = "user.activity.site_operate";
const RELATIONS = ["creatorUid", "ownerUid", "captainUid", "delegate", "none"];
const ABSENT = undefined;

// 使用者文件存在但缺 role 欄位（非正常資料）：Rules 仍認個別授權，helper 一律拒絕。
const KNOWN_STRICTER = ["自訂角色", "coach", "super_admin", "沒有"].map(
  (token) => `文件沒有 role／憑證${token === "沒有" ? "" : " "}${token}／none／能力關＋授權 edit_all`,
);

const BROAD = "canBroadManageEventUpdate()";
const OWNER_EDIT_SELF = "(isEventOwner() && hasEffectivePerm('event.edit_self') && eventCourseLinkRootFieldsUnchanged())";
// events update 一般編輯那條 allow 的四個條件分支；要與 firestore.rules 的原文相同。
const RULE_BRANCHES = ["isScopedRoleBasicUpdate()", "isUserOwnerBasicUpdate()", BROAD, OWNER_EDIT_SELF];

// 條件文字允許、只換計算順序就會允許的格子（推定是運算量上限）：[組別, 案例, 條件文字成立的分支]。
const BUDGET_LIMITED = [
  ["helper_role", "creatorUid／公開／角色 edit_self／授權 edit_self", OWNER_EDIT_SELF],
  ["helper_role", "creatorUid／公開／角色 edit_self／無授權文件", OWNER_EDIT_SELF],
  ["helper_role", "creatorUid／公開／角色權限文件不存在／授權 edit_self", OWNER_EDIT_SELF],
  ["helper_role", "creatorUid／公開／角色權限空／授權 edit_self", OWNER_EDIT_SELF],
  ["helper_role", "creatorUid／私密／角色 edit_self／授權 edit_self", OWNER_EDIT_SELF],
  ["helper_role", "creatorUid／私密／角色 edit_self／無授權文件", OWNER_EDIT_SELF],
  ["helper_role", "creatorUid／私密／角色權限文件不存在／授權 edit_self", OWNER_EDIT_SELF],
  ["helper_role", "creatorUid／私密／角色權限空／授權 edit_self", OWNER_EDIT_SELF],
  ["一般用戶", "captainUid／私密／只有現場操作／授權 edit_self", OWNER_EDIT_SELF],
  ["一般用戶", "captainUid／私密／能力全關／授權 edit_self", OWNER_EDIT_SELF],
  ["一般用戶", "creatorUid／公開／只有現場操作／授權 edit_self", OWNER_EDIT_SELF],
  ["一般用戶", "creatorUid／公開／能力全關／授權 edit_self", OWNER_EDIT_SELF],
  ["一般用戶", "creatorUid／私密／只有現場操作／授權 edit_self", OWNER_EDIT_SELF],
  ["一般用戶", "creatorUid／私密／能力全關／授權 edit_self", OWNER_EDIT_SELF],
  ["一般用戶", "delegate／私密／只有現場操作／授權 edit_all", BROAD],
  ["一般用戶", "delegate／私密／能力全關／授權 edit_all", BROAD],
  ["一般用戶", "ownerUid／公開／只有現場操作／授權 edit_self", OWNER_EDIT_SELF],
  ["一般用戶", "ownerUid／公開／能力全關／授權 edit_self", OWNER_EDIT_SELF],
  ["一般用戶", "ownerUid／私密／只有現場操作／授權 edit_self", OWNER_EDIT_SELF],
  ["一般用戶", "ownerUid／私密／能力全關／授權 edit_self", OWNER_EDIT_SELF],
  ["角色來源", "兩邊都沒有／creatorUid／能力關＋授權 edit_self", OWNER_EDIT_SELF],
  ["角色來源", "只在憑證 自訂角色／creatorUid／能力關＋授權 edit_self", OWNER_EDIT_SELF],
  ["角色來源", "憑證 role 是數字／creatorUid／能力關＋授權 edit_self", OWNER_EDIT_SELF],
  ["角色來源", "憑證 role 空字串／creatorUid／能力關＋授權 edit_self", OWNER_EDIT_SELF],
  ["角色來源", "文件 role 帶空白／creatorUid／能力關＋授權 edit_self", OWNER_EDIT_SELF],
  ["角色來源", "文件 role 是數字／憑證 自訂角色／creatorUid／能力關＋授權 edit_self", OWNER_EDIT_SELF],
  ["角色來源", "文件 user／憑證 admin／creatorUid／能力關＋授權 edit_self", OWNER_EDIT_SELF],
  ["角色來源", "文件 自訂角色／憑證 coach／creatorUid／能力關＋授權 edit_self", OWNER_EDIT_SELF],
  ["角色來源", "舊文件 admin／憑證沒有／creatorUid／能力關＋授權 edit_self", OWNER_EDIT_SELF],
  ["角色來源", "舊文件 coach／憑證 自訂角色／creatorUid／能力關＋授權 edit_self", OWNER_EDIT_SELF],
  ["課程連動", "沒有課程欄位／用戶團主 只有 edit_self", OWNER_EDIT_SELF],
  ["課程連動", "沒有課程欄位／自訂角色團主 只有 edit_self", OWNER_EDIT_SELF],
];

let env;
let app;
let db;
let helpers;
let seq = 0;
const rows = [];
const cellsByKey = new Map();
const keyOf = (group, name) => group + "|" + name;
const readRules = () => fs.readFileSync(path.resolve(__dirname, "../../firestore.rules"), "utf8").replace(/\r\n/g, "\n");

function loadHelpers() {
  const source = fs.readFileSync(path.join(FUNCTIONS_DIR, "index.js"), "utf8").replace(/\r\n/g, "\n");
  const pick = (re) => {
    const match = source.match(re);
    if (!match) throw new Error("index.js 找不到片段：" + re);
    return match[0];
  };
  const code = [
    pick(/^const ROLE_LEVELS = Object\.freeze\(\{[\s\S]*?^\}\);/m),
    pick(/^const DEFAULT_USER_ACTIVITY_CAPABILITIES = Object\.freeze\(\[[\s\S]*?^\]\);/m),
    pick(/^async function getEventCapacityEditAccess\([\s\S]*?^\}/m),
    pick(/^function canEditEventCapacityForAccess\([\s\S]*?^\}/m),
    "({ getEventCapacityEditAccess, canEditEventCapacityForAccess })",
  ].join("\n");
  // 在本 realm 執行，陣列判斷才與正式環境相同。
  return vm.runInThisContext(`(function (db, hasEffectivePermission) { ${code.replace(/\(\{ getEvent/, "return ({ getEvent")} })`)(db, hasEffectivePermission);
}

// 從 firestore.rules 產生「那組 OR 只留 condition」的版本；原文找不到或不只一處就報錯。
function rulesWithOnly(source, condition) {
  const inner = RULE_BRANCHES.map((b, i) => `              ${i ? "|| " : ""}${b}`).join("\n");
  const block = `            && (\n${inner}\n            )`;
  const count = source.split(block).length - 1;
  if (count !== 1) throw new Error(`firestore.rules 應有一處四分支條件，實際 ${count} 處；規則改過就要重新核對本檔`);
  return source.replace(block, () => `            && (${condition})`);
}

async function loadRules(rules) {
  if (env) await env.cleanup();
  const [host, port] = EMULATOR_HOST.split(":");
  env = await initializeTestEnvironment({ projectId: PROJECT_ID, firestore: { host, port: Number(port), rules } });
}

beforeAll(async () => {
  if (!EMULATOR_HOST) throw new Error("FIRESTORE_EMULATOR_HOST 未設定：本檔只能對模擬器執行");
  if (!PROJECT_ID.startsWith("demo-")) throw new Error("project id 必須是 demo- 開頭：" + PROJECT_ID);
  setLogLevel("silent");
  await loadRules(readRules());
  await env.clearFirestore();
  app = initializeApp({ projectId: PROJECT_ID }, "capacity-parity-" + Date.now());
  db = getFirestore(app);
  helpers = loadHelpers();
});

afterAll(async () => {
  const log = process.env.EVENT_CAPACITY_PARITY_LOG;
  if (log) {
    const mismatches = rows.filter((r) => r.rules !== r.helper).length;
    fs.writeFileSync(log, [
      `# 格數 ${rows.length}；允許 ${rows.filter((r) => r.rules).length}；不一致 ${mismatches}`,
      "組別\t案例\tRules\thelper",
      ...rows.map((r) => [r.group, r.name, r.rules, r.helper].join("\t")),
    ].join("\n") + "\n", "utf8");
  }
  if (env) await env.cleanup();
  if (app) await deleteApp(app);
});

/**
 * 一格：
 *   user／grants／rolePermissions／capabilities：文件內容；undefined＝文件不存在。
 *   userDocId：使用者文件不以 uid 命名時指定。token：登入憑證的附加欄位。
 */
async function runCell(group, name, cell) {
  seq += 1;
  const uid = `uid_${seq}`;
  const eventId = `ce_parity_${seq}`;
  const event = { ...fullEvent(), id: eventId, clientRequestId: eventId, creatorUid: "someone_else", delegates: [], delegateUids: [] };
  if (cell.relation === "delegate") {
    event.delegateUids = [uid];
    event.delegates = [{ uid, name: "委託人" }];
  } else if (cell.relation !== "none") {
    event[cell.relation] = uid;
  }
  Object.assign(event, typeof cell.event === "function" ? cell.event(uid) : cell.event);
  delete event.createdAt;
  delete event.updatedAt;

  const roleKey = cell.roleKey || cell.user?.role || cell.token?.role;
  const writes = [
    [`events/${eventId}`, event],
    [`users/${cell.userDocId ? cell.userDocId(uid) : uid}`, cell.user && { uid, lineUserId: uid, ...cell.user }],
    [`userPermissionGrants/${uid}`, cell.grants],
    ["roleActivityCapabilities/user", cell.capabilities],
    ...(typeof roleKey === "string" && roleKey ? [[`rolePermissions/${roleKey}`, cell.rolePermissions]] : []),
  ];
  const batch = db.batch();
  for (const [p, data] of writes) {
    if (data === undefined) batch.delete(db.doc(p));
    else batch.set(db.doc(p), data);
  }
  await batch.commit();

  const token = cell.token || {};
  const access = await helpers.getEventCapacityEditAccess({ auth: { uid, token } });
  const stored = (await db.doc(`events/${eventId}`).get()).data();
  const helper = helpers.canEditEventCapacityForAccess(access, stored, uid);

  let rules = true;
  try {
    await updateDoc(doc(env.authenticatedContext(uid, token).firestore(), "events", eventId), { max: 21 });
  } catch (error) {
    if (error.code !== "permission-denied") throw error;
    rules = false;
  }
  return { group, name, rules, helper };
}

function defineGroup(title, group, buildCells) {
  const cells = buildCells();
  for (const [name, cell] of cells) {
    if (cellsByKey.has(keyOf(group, name))) throw new Error("案例名稱重複：" + keyOf(group, name));
    cellsByKey.set(keyOf(group, name), cell);
  }
  test(title, async () => {
    const done = [];
    for (const [name, cell] of cells) done.push(await runCell(group, name, cell));
    rows.push(...done);
    const wider = done.filter((r) => r.helper && !r.rules);
    expect(wider.map((r) => r.name).sort())
      .toEqual(BUDGET_LIMITED.filter(([g]) => g === group).map(([, name]) => name).sort());
    expect(done.filter((r) => r.rules && !r.helper).map((r) => r.name).sort())
      .toEqual(group === "角色來源" ? [...KNOWN_STRICTER].sort() : []);
    // 避免整組都同一個結果而比不出差異（最高管理員本來就全部允許）。
    if (group !== "super_admin") expect(new Set(done.map((r) => r.rules)).size).toBe(2);
  });
}

const codes = (...list) => ({ permissions: list });
const caps = (...list) => ({ capabilities: list });

const GRANTS = {
  無授權文件: ABSENT,
  "授權 edit_self": codes("event.edit_self"),
  "授權 edit_all": codes("event.edit_all"),
  "授權 管理入口": codes("activity.manage.entry"),
};

defineGroup("一般用戶：關係 × 私密 × 使用者能力 × 個別授權", "一般用戶", () => {
  const CAPS = {
    能力文件不存在: ABSENT, 能力全關: caps(), 只有編輯: caps(EDIT), 只有現場操作: caps(SITE),
  };
  const cells = [];
  for (const relation of RELATIONS) {
    for (const privateEvent of [false, true]) {
      for (const [capName, capabilities] of Object.entries(CAPS)) {
        for (const [grantName, grants] of Object.entries(GRANTS)) {
          cells.push([[relation, privateEvent ? "私密" : "公開", capName, grantName].join("／"), {
            relation, event: { privateEvent }, user: { role: "user" }, token: { role: "user" }, capabilities, grants,
          }]);
        }
      }
    }
  }
  return cells;
});

for (const role of ["coach", "captain", "venue_owner", "admin", "super_admin", "helper_role"]) {
  defineGroup(`${role}：關係 × 私密 × 角色權限 × 個別授權`, role, () => {
    const ROLE_PERMISSIONS = {
      角色權限文件不存在: ABSENT,
      角色權限空: codes(),
      "角色 edit_self": codes("event.edit_self"),
      "角色 edit_all": codes("event.edit_all"),
      "角色 管理入口": codes("activity.manage.entry"),
    };
    const relations = ["creatorUid", "delegate", "none"];
    const cells = [];
    for (const relation of relations) {
      for (const privateEvent of [false, true]) {
        for (const [permName, rolePermissions] of Object.entries(ROLE_PERMISSIONS)) {
          for (const [grantName, grants] of Object.entries(GRANTS)) {
            cells.push([[relation, privateEvent ? "私密" : "公開", permName, grantName].join("／"), {
              relation, event: { privateEvent }, user: { role }, token: { role },
              // 能力開著也不該影響非 user 角色。
              capabilities: caps(EDIT, SITE), rolePermissions, grants,
            }]);
          }
        }
      }
    }
    return cells;
  });
}

defineGroup("角色來源：只在使用者文件／只在登入憑證／兩者不一致／使用者文件不以 uid 命名", "角色來源", () => {
  const other = (uid) => "legacy_" + uid;
  const SOURCES = {
    "只在文件 coach": { user: { role: "coach" }, token: {} },
    "只在憑證 coach": { user: ABSENT, token: { role: "coach" } },
    "只在憑證 自訂角色": { user: ABSENT, token: { role: "helper_role" } },
    "只在憑證 admin": { user: ABSENT, token: { role: "admin" } },
    "只在憑證 super_admin": { user: ABSENT, token: { role: "super_admin" } },
    "文件 user／憑證 admin": { user: { role: "user" }, token: { role: "admin" } },
    "文件 coach／憑證 user": { user: { role: "coach" }, token: { role: "user" } },
    "文件 自訂角色／憑證 coach": { user: { role: "helper_role" }, token: { role: "coach" } },
    "文件沒有 role／憑證 自訂角色": { user: {}, token: { role: "helper_role" } },
    "文件沒有 role／憑證 coach": { user: {}, token: { role: "coach" } },
    "文件沒有 role／憑證 super_admin": { user: {}, token: { role: "super_admin" } },
    "文件沒有 role／憑證沒有": { user: {}, token: {} },
    "文件 role 是 null／憑證 coach": { user: { role: null }, token: { role: "coach" } },
    "文件 role 空字串／憑證 coach": { user: { role: "" }, token: { role: "coach" } },
    "文件 role 是數字／憑證 自訂角色": { user: { role: 5 }, token: { role: "helper_role" } },
    "文件 role 帶空白": { user: { role: " coach " }, token: {} },
    "兩邊都沒有": { user: ABSENT, token: {} },
    "憑證 role 是數字": { user: ABSENT, token: { role: 5 } },
    "憑證 role 空字串": { user: ABSENT, token: { role: "" } },
    "舊文件 admin／憑證沒有": { user: { role: "admin" }, userDocId: other, token: {} },
    "舊文件 coach／憑證 自訂角色": { user: { role: "coach" }, userDocId: other, token: { role: "helper_role" } },
  };
  const cells = [];
  for (const [sourceName, source] of Object.entries(SOURCES)) {
    for (const relation of ["creatorUid", "delegate", "none"]) {
      for (const [setName, extra] of Object.entries({
        能力開: { capabilities: caps(EDIT), rolePermissions: codes() },
        能力關: { capabilities: caps(), rolePermissions: codes() },
        "能力開＋角色 edit_all": { capabilities: caps(EDIT), rolePermissions: codes("event.edit_all") },
        "能力關＋授權 edit_self": { capabilities: caps(), grants: codes("event.edit_self") },
        "能力關＋授權 edit_all": { capabilities: caps(), grants: codes("event.edit_all") },
        "能力關＋授權 管理入口": { capabilities: caps(), grants: codes("activity.manage.entry") },
      })) {
        cells.push([[sourceName, relation, setName].join("／"), { relation, ...source, ...extra }]);
      }
    }
  }
  return cells;
});

defineGroup("課程連動欄位", "課程連動", () => {
  const COURSE = {
    沒有課程欄位: {},
    "courseLinked true": { courseLinked: true },
    "courseLinked true＋代號": { courseLinked: true, courseLinkId: "cl_1", courseLinkSource: "eduCourseLesson" },
    "只有代號": { courseLinkId: "cl_1" },
    "代號空字串": { courseLinkId: "" },
    "代號 null": { courseLinkId: null },
    "courseLinked false＋代號": { courseLinked: false, courseLinkId: "cl_1" },
  };
  const ACTORS = {
    "用戶團主 只有 edit_self": {
      relation: "creatorUid", user: { role: "user" }, capabilities: caps(), grants: codes("event.edit_self"),
    },
    "用戶團主 能力開": { relation: "creatorUid", user: { role: "user" }, capabilities: caps(EDIT) },
    "用戶委託人 能力開": { relation: "delegate", user: { role: "user" }, capabilities: caps(EDIT) },
    "自訂角色團主 只有 edit_self": {
      relation: "creatorUid", user: { role: "helper_role" }, rolePermissions: codes("event.edit_self"),
    },
    "教練委託人": { relation: "delegate", user: { role: "coach" }, rolePermissions: codes() },
    "管理員 edit_all 無關": { relation: "none", user: { role: "admin" }, rolePermissions: codes("event.edit_all") },
    "管理員 edit_all 團主": { relation: "creatorUid", user: { role: "admin" }, rolePermissions: codes("event.edit_all") },
    "最高管理員 無關": { relation: "none", user: { role: "super_admin" } },
  };
  const cells = [];
  for (const [courseName, event] of Object.entries(COURSE)) {
    for (const [actorName, actor] of Object.entries(ACTORS)) {
      cells.push([courseName + "／" + actorName, { ...actor, event, token: { role: actor.user.role } }]);
    }
  }
  return cells;
});

defineGroup("權限文件與活動欄位的非標準內容", "非標準內容", () => {
  const user = { user: { role: "user" }, token: { role: "user" }, capabilities: caps(EDIT) };
  const granted = (grants) => ({ relation: "none", ...user, capabilities: caps(), grants });
  const custom = (rolePermissions) => ({
    relation: "none", user: { role: "helper_role" }, token: { role: "helper_role" }, rolePermissions,
  });
  const cells = [
    ["授權 enabled true", granted({ ...codes("event.edit_all"), enabled: true })],
    ["授權 enabled false", granted({ ...codes("event.edit_all"), enabled: false })],
    ["授權 enabled null", granted({ ...codes("event.edit_all"), enabled: null })],
    ["授權 enabled 字串", granted({ ...codes("event.edit_all"), enabled: "true" })],
    ["授權 permissions 不是清單", granted({ permissions: "event.edit_all" })],
    ["授權 沒有 permissions", granted({ enabled: true })],
    ["授權 代碼帶空白", granted(codes(" event.edit_all "))],
    ["角色 permissions 不是清單", custom({ permissions: { "event.edit_all": true } })],
    ["角色 沒有 permissions", custom({ note: "x" })],
    ["角色 代碼帶空白", custom(codes(" event.edit_all "))],
    ["能力 不是清單", { relation: "creatorUid", ...user, capabilities: { capabilities: EDIT } }],
    ["能力 沒有欄位", { relation: "creatorUid", ...user, capabilities: { note: "x" } }],
    ["團主代號帶空白", { relation: "none", ...user, event: (uid) => ({ creatorUid: ` ${uid} ` }) }],
    ["委託人代號帶空白", { relation: "none", ...user, event: (uid) => ({ delegateUids: [` ${uid} `] }) }],
    ["委託人只在 delegates", { relation: "none", ...user, event: (uid) => ({ delegates: [{ uid, name: "x" }] }) }],
    ["delegateUids 是字串", { relation: "none", ...user, event: (uid) => ({ delegateUids: uid }) }],
    ["delegateUids 是物件", { relation: "none", ...user, event: (uid) => ({ delegateUids: { [uid]: true } }) }],
    ["privateEvent 字串", { ...granted(codes("event.edit_all")), event: { privateEvent: "true" } }],
    ["privateEvent true", { ...granted(codes("event.edit_all")), event: { privateEvent: true } }],
    ["courseLinked 字串", { relation: "creatorUid", ...user, event: { courseLinked: "true" } }],
  ];
  return cells;
});

defineGroup("角色層級只認已登記的角色", "未登記的角色名", () => {
  const cells = [];
  for (const role of ["constructor", "toString", "hasOwnProperty", "Admin"]) {
    for (const relation of ["creatorUid", "delegate", "none"]) {
      for (const privateEvent of [false, true]) {
        for (const [grantName, grants] of Object.entries({ 無授權文件: ABSENT, "授權 edit_all": codes("event.edit_all") })) {
          cells.push([[role, relation, privateEvent ? "私密" : "公開", grantName].join("／"), {
            relation, event: { privateEvent }, user: { role }, token: { role }, grants,
          }]);
        }
      }
    }
  }
  return cells;
});

describe("BUDGET_LIMITED 的原因：條件文字允許，只換計算順序就會允許（推定是運算量上限）", () => {
  const limitedOf = (branch) => BUDGET_LIMITED.filter(([, , b]) => b === branch);

  async function resultsWith(condition, list) {
    await loadRules(rulesWithOnly(readRules(), condition));
    const done = [];
    for (const [group, name] of list) {
      const cell = cellsByKey.get(keyOf(group, name));
      if (!cell) throw new Error("清單有不存在的案例：" + keyOf(group, name));
      done.push(await runCell(group, name, cell));
    }
    return done;
  }

  afterAll(async () => { await loadRules(readRules()); });

  test("清單沒有重複，每格都對應到一個現有分支", () => {
    expect(new Set(BUDGET_LIMITED.map(([g, n]) => keyOf(g, n))).size).toBe(BUDGET_LIMITED.length);
    expect(limitedOf(BROAD).length + limitedOf(OWNER_EDIT_SELF).length).toBe(BUDGET_LIMITED.length);
  });

  test("找不到要拆的片段會報錯，不會默默沿用原規則", () => {
    const source = readRules();
    expect(() => rulesWithOnly(source.replace("|| isUserOwnerBasicUpdate()", "|| isUserOwnerBasicUpdate2()"), "false"))
      .toThrow("實際 0 處");
    expect(() => rulesWithOnly(source + source, "false")).toThrow("實際 2 處");
  });

  test.each([["寬管理", BROAD], ["團主 edit_self", OWNER_EDIT_SELF]])("只留「%s」分支：對應的格子全部允許", async (_label, branch) => {
    const list = limitedOf(branch);
    expect(list.length).toBeGreaterThan(0);
    const done = await resultsWith(branch, list);
    expect(done.filter((r) => !r.rules || !r.helper)).toEqual([]);
  });

  test.each([["寬管理", BROAD], ["團主 edit_self", OWNER_EDIT_SELF]])("四個分支都保留、只把「%s」移到最前面：對應的格子全部允許", async (_label, branch) => {
    const reordered = [branch, ...RULE_BRANCHES.filter((b) => b !== branch)].join(" || ");
    const done = await resultsWith(reordered, limitedOf(branch));
    expect(done.filter((r) => !r.rules || !r.helper)).toEqual([]);
  });

  test("四個分支都拿掉：清單全部拒絕（上面的允許確實來自該分支，不是別條 allow）", async () => {
    const done = await resultsWith("false", BUDGET_LIMITED);
    expect(done.filter((r) => r.rules)).toEqual([]);
  });
});
