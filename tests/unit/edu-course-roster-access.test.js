"use strict";

/**
 * 課程名單讀取授權（listEduCoursePublicRoster）的行為測試。
 * 直接取 functions/index.js 的正式原始碼放進 vm 執行，搭配記憶體 Firestore。
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "..", "..", "functions", "index.js"), "utf8")
  .replace(/\r\n/g, "\n");

function sliceBetween(startNeedle, endNeedle) {
  const start = SOURCE.indexOf(startNeedle);
  if (start < 0) throw new Error(`roster harness: missing ${startNeedle}`);
  const end = SOURCE.indexOf(endNeedle, start + startNeedle.length);
  if (end < 0) throw new Error(`roster harness: missing ${endNeedle}`);
  return SOURCE.slice(start, end);
}

const CODE = [
  sliceBetween("function sanitizeStr(val, maxLen)", "function normalizeBinaryGenderForRegistration"),
  sliceBetween("function isTeamStaffForData(team, uid)", "function getEduCourseRosterAgentUids"),
  sliceBetween("function getEduCourseRosterAgentUids", "function addTeamStaffUidsToSet"),
  sliceBetween("function getTimestampMillis(value)", "function getLegacyTaipeiLocalDateTimeMillis"),
  "function getLegacyTaipeiLocalDateTimeMillis() { return NaN; }",
  sliceBetween("function createEduCourseHttpsError", "function normalizeEduCourseSummaryRequestIds"),
  sliceBetween("function normalizeEduCourseSessionRequestIds", "function isCourseLinkedEventData"),
  sliceBetween("function getEduAttendanceRecordKind", "function setEduAttendanceMapValue"),
  sliceBetween("const EDU_ROSTER_SNAPSHOT_SCHEMA_VERSION", "exports.saveEduCourseSelfLeave"),
].join("\n");

class HttpsError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

/** 記憶體 Firestore：docs 以完整路徑為鍵；log 記每次讀取；failWhen 可讓指定讀取丟錯。 */
function createFakeDb(docs) {
  const state = { docs: new Map(Object.entries(docs)), log: [], failWhen: null };

  const read = (op) => {
    state.log.push(op);
    if (state.failWhen && state.failWhen(op)) {
      const err = new Error("unavailable");
      err.code = "unavailable";
      throw err;
    }
  };
  const snapshot = (docPath) => {
    const data = state.docs.get(docPath);
    return {
      id: docPath.split("/").pop(),
      exists: data !== undefined,
      data: () => (data === undefined ? undefined : JSON.parse(JSON.stringify(data))),
    };
  };

  const docRef = (docPath) => ({
    collection: (name) => collectionRef(`${docPath}/${name}`),
    async get() {
      read({ type: "doc", path: docPath });
      return snapshot(docPath);
    },
    async set(data) {
      state.docs.set(docPath, JSON.parse(JSON.stringify(data)));
    },
  });

  const queryRef = (collectionPath, filters, max) => ({
    where: (field, op, value) => queryRef(collectionPath, [...filters, { field, op, value }], max),
    limit: (count) => queryRef(collectionPath, filters, count),
    async get() {
      read({ type: "query", path: collectionPath, filters });
      const matches = [...state.docs.keys()]
        .filter((key) => key.startsWith(`${collectionPath}/`) && !key.slice(collectionPath.length + 1).includes("/"))
        .filter((key) => filters.every(({ field, op, value }) => {
          const actual = state.docs.get(key)[field];
          return op === "in" ? value.includes(actual) : actual === value;
        }))
        .slice(0, max);
      return { docs: matches.map(snapshot) };
    },
  });

  const collectionRef = (collectionPath) => ({
    ...queryRef(collectionPath, [], undefined),
    doc: (id) => {
      if (String(id).includes("/")) throw new Error("invalid document path");
      return docRef(`${collectionPath}/${id}`);
    },
  });

  state.collection = collectionRef;
  state.doc = docRef;
  return state;
}

const TEAM = "teams/t1";
const PLAN = `${TEAM}/coursePlans/p1`;
const SESSION = `${PLAN}/sessions/s1`;
const STUDENTS = `${TEAM}/students`;

const photo = (key) => `https://img.example/${key}.jpg`;
const student = (key, extra) => ({ name: `Name-${key}`, photoURL: photo(key), ...extra });

function setup({ plan = {}, roster, students } = {}) {
  const studentDocs = students || {
    "stu-amy": student("amy", { selfUid: "u-amy" }),
    "stu-kid1": student("kid1", { parentUid: "u-parent" }),
    "stu-kid2": student("kid2", { parentUid: "u-parent" }),
    "stu-other": student("other", { selfUid: "u-someone" }),
  };
  const studentIds = roster || Object.keys(studentDocs);
  const db = createFakeDb({
    [PLAN]: { rosterAgentUids: ["u-agent"], ...plan },
    [SESSION]: { date: "2026-01-10", studentIds },
    ...Object.fromEntries(Object.entries(studentDocs).map(([id, data]) => [`${STUDENTS}/${id}`, data])),
  });

  const exportsObject = {};
  const sandbox = {
    exports: exportsObject,
    crypto,
    db,
    HttpsError,
    FieldValue: { serverTimestamp: () => "now" },
    console: { warn: jest.fn() },
    onCall: (_options, handler) => handler,
    async getTeamDocByTeamId() {
      db.log.push({ type: "team" });
      return { ref: db.doc(TEAM), docId: "t1", data: { coachUids: ["u-coach"] } };
    },
    async getCallerAccessContext(request) {
      db.log.push({ type: "access" });
      const isAdmin = request.auth.uid === "u-admin";
      return { isSuperAdmin: false, hasPermission: (code) => isAdmin && code === "team.manage_all" };
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(CODE, sandbox);

  const call = async (uid, data = {}) => JSON.parse(JSON.stringify(await exportsObject.listEduCoursePublicRoster({
    auth: uid ? { uid } : undefined,
    data: { teamId: "t1", planId: "p1", sessionId: "s1", ...data },
  })));

  return { db, call, warn: sandbox.console.warn, studentIds };
}

const ROUTES = ["live", "snapshot"];

/** snapshot 路線：先由教練寫好兩份快照，再清掉讀取紀錄。 */
async function prepare(route, options) {
  const env = setup(options);
  if (route === "snapshot") await env.call("u-coach");
  env.db.log.length = 0;
  return env;
}

const idsOf = (result) => result.students.map((row) => row.studentId);
const liveStudentLoads = (env) => env.db.log.filter((op) => op.type === "query" && op.path === STUDENTS
  && op.filters.some((filter) => filter.op === "in"));
const readsOfStudent = (env, id) => env.db.log.filter((op) => op.type === "doc" && op.path === `${STUDENTS}/${id}`);

function expectRoute(env, route) {
  // stu-other 不屬於任何受測的一般會員：只有即時路線會讀它的文件
  expect(readsOfStudent(env, "stu-other").length > 0).toBe(route === "live");
}

describe("課程名單讀取授權", () => {
  test.each([undefined, {}, { uid: "" }])("未登入（auth=%p）回 unauthenticated 且不讀任何資料", async (auth) => {
    const env = setup();
    await expect(env.call(auth?.uid)).rejects.toMatchObject({ code: "unauthenticated" });
    expect(env.db.log).toEqual([]);
  });

  describe.each(ROUTES)("%s 路線", (route) => {
    describe.each([
      ["true", { rosterPublic: true }],
      ["false", { rosterPublic: false }],
      ["未設", {}],
    ])("rosterPublic %s", (_label, plan) => {
      const expectedPublic = plan.rosterPublic !== false;

      test("無關會員拿到空名單，回應中沒有任何學員資料", async () => {
        const env = await prepare(route, { plan });
        const result = await env.call("u-stranger", { forceRefresh: false });
        expect(result).toMatchObject({
          success: true,
          rosterPublic: expectedPublic,
          isStaff: false,
          canManageRoster: false,
          students: [],
          cacheMeta: null,
          staffEnrollmentByStudentId: null,
        });
        const text = JSON.stringify(result);
        ["amy", "kid1", "kid2", "other"].forEach((key) => {
          expect(text).not.toContain(`stu-${key}`);
          expect(text).not.toContain(`Name-${key}`);
          expect(text).not.toContain(photo(key));
        });
        expectRoute(env, route);
      });

      test.each([
        ["本人", "u-amy", ["stu-amy"]],
        ["家長", "u-parent", ["stu-kid1", "stu-kid2"]],
      ])("%s只拿到自己的列", async (_who, uid, expected) => {
        const env = await prepare(route, { plan });
        const result = await env.call(uid);
        expect(idsOf(result)).toEqual(expected);
        expect(result.students.every((row) => row.canSelfLeave === true)).toBe(true);
        expect(result.cacheMeta).toBeNull();
        expect(result.staffEnrollmentByStudentId).toBeNull();
        expect(JSON.stringify(result)).not.toContain("other");
        expectRoute(env, route);
      });

      test.each([
        ["教練", "u-coach", true],
        ["名單代理人", "u-agent", false],
        ["管理員", "u-admin", true],
      ])("%s拿到全部列", async (_who, uid, isStaff) => {
        const env = await prepare(route, { plan });
        const result = await env.call(uid);
        expect(idsOf(result)).toEqual(env.studentIds);
        expect(result).toMatchObject({ isStaff, canManageRoster: true, staffEnrollmentByStudentId: {} });
        expect(result.cacheMeta.source).toBe(route);
        expect(result.students[0]).toMatchObject({
          displayName: "Name-amy",
          photoURL: photo("amy"),
          selfUid: "u-amy",
          parentUid: null,
          canSelfLeave: false,
        });
        expectRoute(env, route);
      });
    });

    test("一般會員要求重新整理不改變可見範圍", async () => {
      const env = await prepare(route);
      expect(idsOf(await env.call("u-amy", { forceRefresh: true }))).toEqual(["stu-amy"]);
      expectRoute(env, route);
      expect(liveStudentLoads(env)).toEqual([]);
    });

    test("舊資料：名單用文件內的 id 欄位，本人看得到", async () => {
      const env = await prepare(route, {
        students: {
          "doc-9": student("legacy", { id: "legacy-9", selfUid: "u-legacy" }),
          "doc-slash": student("slash", { id: "old/7", selfUid: "u-legacy" }),
          "stu-other": student("other"),
        },
        roster: ["legacy-9", "old/7", "stu-other"],
      });
      const result = await env.call("u-legacy");
      expect(idsOf(result)).toEqual(["legacy-9", "old/7"]);
      expect(result.students[0].displayName).toBe("Name-legacy");
    });

    test.each([
      ["自己的文件代號，另一份的 id 欄位", {
        same: student("mine", { selfUid: "u-me" }),
        "doc-b": student("theirs", { id: "same" }),
      }],
      ["自己的 id 欄位，另一份的文件代號", {
        "doc-a": student("mine", { id: "same", selfUid: "u-me" }),
        same: student("theirs"),
      }],
      ["兩份 id 欄位相同", {
        "doc-a": student("mine", { id: "same", selfUid: "u-me" }),
        "doc-b": student("theirs", { id: "same" }),
      }],
      ["兩份都屬於呼叫者", {
        same: student("mine", { selfUid: "u-me" }),
        "doc-b": student("theirs", { id: "same", parentUid: "u-me" }),
      }],
    ])("代號對應到兩份學員文件（%s）：不回該列，教練不受影響", async (_label, students) => {
      const env = await prepare(route, {
        students: { ...students, "stu-other": student("other"), "stu-mine2": student("mine2", { selfUid: "u-me" }) },
        roster: ["same", "stu-other", "stu-mine2"],
      });
      expect(idsOf(await env.call("u-me"))).toEqual(["stu-mine2"]);
      expect(idsOf(await env.call("u-coach"))).toEqual(["same", "stu-other", "stu-mine2"]);
    });

    test.each([
      ["selfUid 查詢", (op) => op.type === "query" && op.filters.some((f) => f.field === "selfUid")],
      ["parentUid 查詢", (op) => op.type === "query" && op.filters.some((f) => f.field === "parentUid")],
      ["唯一性的欄位查詢", (op) => op.type === "query" && op.filters.some((f) => f.field === "id" && f.op === "==" && f.value === "stu-kid2")],
      ["唯一性的文件查詢", (op) => op.type === "doc" && op.path === `${STUDENTS}/stu-kid2`],
    ])("%s失敗：回空名單且不丟錯", async (_label, failWhen) => {
      const env = await prepare(route);
      env.db.failWhen = failWhen;
      const result = await env.call("u-parent");
      expect(result).toMatchObject({ success: true, students: [], cacheMeta: null });
      const logged = env.warn.mock.calls.find(([message]) => message.includes("caller overlay lookup failed"));
      expect(logged[1]).toEqual({ code: "unavailable", message: "unavailable" });
    });

    test("管理者不做唯一性核對", async () => {
      const env = await prepare(route);
      await env.call("u-coach");
      expect(env.db.log.filter((op) => op.type === "query" && op.path === STUDENTS
        && op.filters.some((f) => f.field === "id" && f.op === "=="))).toEqual([]);
    });
  });

  test("學員文件讀取失敗的警告只帶 code 與 message", async () => {
    const env = setup();
    env.db.failWhen = (op) => op.type === "doc" && op.path === `${STUDENTS}/stu-other`;
    await env.call("u-coach");
    const logged = env.warn.mock.calls.filter(([message]) => message.includes("student doc lookup failed"));
    expect(logged.map(([, details]) => details)).toEqual([{ code: "unavailable", message: "unavailable" }]);
  });

  test("快照保存完整名單", async () => {
    const env = setup();
    expect(idsOf(await env.call("u-stranger"))).toEqual([]);
    const saved = env.db.docs.get(`${SESSION}/rosterSnapshots/publicBase`);
    expect(saved.payload.students.map((row) => row.studentId)).toEqual(env.studentIds);
  });
});
