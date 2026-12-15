"use strict";

const {
  collectDeletionSnapshot,
  SNAPSHOT_LIMITS,
  SNAPSHOT_ERROR,
} = require("../../functions/account-deletion-snapshot");
const { loadLocationTable } = require("../../functions/account-deletion-locations");

const UID = "U_TEST_alice001";
const PROJECT_ID = "demo-test";
const FieldPath = { documentId: () => "__name__" };

function getByPath(obj, field) {
  if (obj === null || obj === undefined || field === undefined || field === null) return undefined;
  const parts = String(field).split(".");
  let cur = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = cur[part];
  }
  return cur;
}

class DocRef {
  constructor(db, path) {
    this.db = db;
    this.path = path;
    const segments = path.split("/");
    this.id = segments[segments.length - 1];
    this.parent = new CollectionRef(db, segments.slice(0, -1).join("/"));
  }

  async get() {
    return this.db._docGet(this.path);
  }
}

class CollectionRef {
  constructor(db, path) {
    this.db = db;
    this.path = path;
    const segments = path.split("/");
    this.id = segments[segments.length - 1];
    const parentPath = segments.slice(0, -1).join("/");
    this.parent = parentPath === "" ? null : new DocRef(db, parentPath);
  }
}

function makeDocSnapshot(db, path) {
  const fields = db.store.get(path);
  const exists = fields !== undefined;
  const ref = new DocRef(db, path);
  return {
    exists,
    id: ref.id,
    ref,
    get(field) {
      if (!exists) return undefined;
      return getByPath(fields, field);
    },
    data() {
      return exists ? { ...fields } : undefined;
    },
  };
}

function matchesWhere(db, docPath, clause) {
  const fields = db.store.get(docPath) || {};
  let value;
  if (clause.field === "__name__") value = docPath.split("/").pop();
  else value = getByPath(fields, clause.field);

  if (clause.op === "==") return value === clause.value;
  if (clause.op === "array-contains") return Array.isArray(value) && value.includes(clause.value);
  if (clause.op === "in") return Array.isArray(clause.value) && clause.value.includes(value);
  if (clause.op === ">=") return value >= clause.value;
  if (clause.op === "<") return value < clause.value;
  return false;
}

class Query {
  constructor(db, spec) {
    this.db = db;
    this.spec = spec;
  }

  where(field, op, value) {
    return new Query(this.db, { ...this.spec, wheres: [...this.spec.wheres, { field, op, value }] });
  }

  select(...fields) {
    return new Query(this.db, { ...this.spec, selects: fields });
  }

  limit(n) {
    return new Query(this.db, { ...this.spec, limit: n });
  }

  count() {
    return { get: async () => this.db._queryCount(this.spec) };
  }

  async get() {
    return this.db._queryGet(this.spec);
  }

  doc(id) {
    return new DocRef(this.db, this.spec.path + "/" + id);
  }
}

function createFakeFirestore(initialData) {
  const store = new Map();
  for (const [path, fields] of Object.entries(initialData || {})) store.set(path, { ...fields });

  const db = {
    store,
    calls: [],
    failures: [],
    currentCounts: 0,
    maxCountConcurrent: 0,
    countGate: null,
    collection(path) {
      return new Query(db, { kind: "collection", path, wheres: [], selects: [], limit: null });
    },
    collectionGroup(name) {
      return new Query(db, { kind: "group", collection: name, wheres: [], selects: [], limit: null });
    },
    doc(path) {
      return new DocRef(db, path);
    },
    async getAll(...args) {
      const refs = [];
      for (const arg of args) {
        if (arg && typeof arg.path === "string") refs.push(arg);
      }
      const info = { type: "getAll", paths: refs.map((ref) => ref.path) };
      db.calls.push(info);
      db._checkFailures(info);
      return refs.map((ref) => makeDocSnapshot(db, ref.path));
    },
    _info(spec) {
      return {
        kind: spec.kind,
        path: spec.path || null,
        collection: spec.kind === "collection" ? spec.path.split("/").pop() : spec.collection,
        wheres: spec.wheres,
        limit: spec.limit,
        selects: spec.selects,
      };
    },
    _matchingPaths(spec) {
      const all = [...store.keys()].sort();
      let paths;
      if (spec.kind === "collection") {
        const prefix = spec.path + "/";
        paths = all.filter((path) => path.startsWith(prefix) && !path.slice(prefix.length).includes("/"));
      } else {
        paths = all.filter((path) => {
          const segments = path.split("/");
          return segments.length >= 2 && segments[segments.length - 2] === spec.collection;
        });
      }
      return paths.filter((path) => spec.wheres.every((clause) => matchesWhere(db, path, clause)));
    },
    _checkFailures(info) {
      for (const failure of db.failures) {
        if (failure.match(info)) throw failure.error;
      }
    },
    async _queryCount(spec) {
      const info = { type: "count", ...db._info(spec) };
      db.calls.push(info);
      db._checkFailures(info);
      db.currentCounts += 1;
      if (db.currentCounts > db.maxCountConcurrent) db.maxCountConcurrent = db.currentCounts;
      try {
        if (db.countGate) await db.countGate;
        const paths = db._matchingPaths(spec);
        return { data: () => ({ count: paths.length }) };
      } finally {
        db.currentCounts -= 1;
      }
    },
    async _queryGet(spec) {
      const info = { type: "query_get", ...db._info(spec) };
      db.calls.push(info);
      db._checkFailures(info);
      let paths = db._matchingPaths(spec);
      if (spec.limit !== null && spec.limit !== undefined) paths = paths.slice(0, spec.limit);
      const docs = paths.map((path) => makeDocSnapshot(db, path));
      return { docs, size: docs.length };
    },
    async _docGet(path) {
      const info = { type: "doc_get", path };
      db.calls.push(info);
      db._checkFailures(info);
      return makeDocSnapshot(db, path);
    },
  };

  return db;
}

function createFakeStorage(bucketFiles) {
  return {
    bucket(name) {
      return {
        async getFiles({ prefix, maxResults }) {
          const all = (bucketFiles[name] || []).filter((file) => file.startsWith(prefix));
          const limited = all.slice(0, maxResults);
          return [limited.map((fileName) => ({ name: fileName }))];
        },
      };
    },
  };
}

function makeTable(entries) {
  return {
    version: "test-loc-v1",
    entries,
    storageBuckets: ["{project}.firebasestorage.app", "{project}-asia-east1"],
  };
}

function entry(id, query) {
  return { id, query };
}

async function run(db, entries, storageData = {}) {
  return collectDeletionSnapshot({
    db,
    storage: createFakeStorage(storageData),
    FieldPath,
    uid: UID,
    table: makeTable(entries),
    projectId: PROJECT_ID,
  });
}

function expectNoUid(value) {
  expect(JSON.stringify(value)).not.toContain(UID);
}

describe("帳號刪除試算（snapshot）", () => {
  test("每種 kind 的計數正確，且計數查詢只做 count 不讀文件內容", async () => {
    const data = {
      ["users/" + UID]: { uid: UID, isRestricted: false },
      "users/legacy1": { lineUserId: UID },
      ["users/" + UID + "/inbox/m1"]: { text: "a" },
      ["users/" + UID + "/inbox/m2"]: { text: "b" },
      "events/e1": { creatorUid: UID, status: "open" },
      "events/e2": { creatorUid: UID, status: "ended" },
      "events/e3": { creatorUid: UID, status: "cancelled" },
      "events/e1/registrations/r1": { userId: UID },
      "events/e2/registrations/r2": { userId: UID },
      "events/e3/registrations/r3": { userId: UID },
      "events/e4/registrations/r4": { userId: UID },
      "registrations/r0": { userId: UID },
      "events/e1/registrations/rq": { userId: "other" },
      ["friendRequests/" + UID + "__x"]: {},
      ["friendRequests/" + UID + "x__y"]: {},
      ["friendRequests/x__" + UID]: {},
      "teams/t1": { creatorUid: UID, captainUid: null },
      "teams/t2": { ownerUid: UID, captainUid: "  " },
      "teams/t3": { creatorUid: UID },
      "teams/t4": { creatorUid: UID, captainUid: "someone" },
      "teams/t5": { ownerUid: UID, captainUid: "x" },
      "teams/t6": { creatorUid: UID, ownerUid: UID, captainUid: null },
    };
    const db = createFakeFirestore(data);
    const entries = [
      entry("doc.user", { kind: "doc", path: "users/{uid}" }),
      entry("doc.missing", { kind: "doc", path: "users/missing-{uid}" }),
      entry("col.inbox", { kind: "collection", path: "users/{uid}/inbox" }),
      entry("q.single", {
        kind: "query", collection: "events", group: false,
        where: [
          { field: "creatorUid", op: "==", value: "{uid}" },
          { field: "status", op: "in", value: ["upcoming", "open", "full"] },
        ],
      }),
      entry("q.group", {
        kind: "query", collection: "registrations", group: true,
        where: [{ field: "userId", op: "==", value: "{uid}" }],
      }),
      entry("q.sum", {
        kind: "query_sum",
        queries: [
          { collection: "users", group: false, where: [{ field: "uid", op: "==", value: "{uid}" }] },
          { collection: "users", group: false, where: [{ field: "lineUserId", op: "==", value: "{uid}" }] },
        ],
      }),
      entry("prefix.friend", { kind: "doc_id_prefix", collection: "friendRequests", prefix: "{uid}__" }),
      entry("split.active", { kind: "split_by_parent_event", collection: "registrations", field: "userId", bucket: "active" }),
      entry("split.closed", { kind: "split_by_parent_event", collection: "registrations", field: "userId", bucket: "closed" }),
      entry("empty.captain", {
        kind: "query_empty_field",
        emptyField: "captainUid",
        queries: [
          { collection: "teams", group: false, where: [{ field: "creatorUid", op: "==", value: "{uid}" }] },
          { collection: "teams", group: false, where: [{ field: "ownerUid", op: "==", value: "{uid}" }] },
        ],
      }),
      entry("derived.q", { kind: "derived", from: "q.single" }),
      entry("scan.loc", { kind: "scan" }),
      entry("uncounted.loc", { kind: "uncounted" }),
      entry("delegated.loc", { kind: "cp_delegated" }),
      entry("const.loc", { kind: "constant", value: 7 }),
      entry("storage.avatar", { kind: "storage_prefix", prefix: "images/users/{uid}/" }),
    ];
    const storageData = {
      "demo-test.firebasestorage.app": [
        "images/users/" + UID + "/a.jpg",
        "images/users/" + UID + "/b.jpg",
        "images/users/other/c.jpg",
      ],
      "demo-test-asia-east1": ["images/users/" + UID + "/d.jpg"],
    };
    const result = await run(db, entries, storageData);

    expect(result.counts["doc.user"]).toBe(1);
    expect(result.counts["doc.missing"]).toBe(0);
    expect(result.counts["col.inbox"]).toBe(2);
    expect(result.counts["q.single"]).toBe(1);
    expect(result.counts["q.group"]).toBe(5);
    expect(result.counts["q.sum"]).toBe(2);
    expect(result.counts["prefix.friend"]).toBe(1);
    expect(result.counts["split.active"]).toBe(1);
    expect(result.counts["split.closed"]).toBe(4);
    expect(result.counts["empty.captain"]).toBe(4);
    expect(result.counts["derived.q"]).toBe(1);
    expect(result.counts["scan.loc"]).toBe(1);
    expect(result.counts["uncounted.loc"]).toBe(0);
    expect(result.counts["delegated.loc"]).toBe(0);
    expect(result.counts["const.loc"]).toBe(7);
    expect(result.counts["storage.avatar"]).toBe(3);
    expect(result.scanLocationIds).toContain("scan.loc");
    expect(result.uncountedLocationIds).toContain("uncounted.loc");
    expect(result.delegatedLocationIds).toContain("delegated.loc");
    expect(result.cappedLocationIds).toEqual([]);

    const docReads = db.calls.filter((call) => call.type === "query_get" || call.type === "doc_get");
    expect(docReads.length).toBeGreaterThan(0);
    expect(db.calls.some((call) => call.type === "count" && call.collection === "users")).toBe(true);
    expect(db.calls.filter((call) => call.type === "doc_get" && call.path === "users/" + UID)).toEqual([]);
    expectNoUid(result);
  });

  test("{uid} 已替換，查詢條件出現 UID 且不出現 {uid}", async () => {
    const db = createFakeFirestore({
      "events/e1": { ownerUid: UID },
    });
    const entries = [
      entry("q.host", {
        kind: "query", collection: "events", group: false,
        where: [{ field: "ownerUid", op: "==", value: "{uid}" }],
      }),
    ];
    await run(db, entries);
    const serialized = JSON.stringify(db.calls);
    expect(serialized).toContain(UID);
    expect(serialized).not.toContain("{uid}");
  });

  test("上限：split 超過 splitMaxDocs、storage 回滿 storageMaxResults 時列入 cappedLocationIds", async () => {
    const data = { "events/e1": { status: "open" } };
    for (let i = 0; i <= SNAPSHOT_LIMITS.splitMaxDocs; i += 1) {
      data["events/e1/registrations/r" + i] = { userId: UID };
    }
    const files = [];
    for (let i = 0; i < SNAPSHOT_LIMITS.storageMaxResults; i += 1) {
      files.push("images/users/" + UID + "/f" + i);
    }
    const db = createFakeFirestore(data);
    const entries = [
      entry("split.active", { kind: "split_by_parent_event", collection: "registrations", field: "userId", bucket: "active" }),
      entry("split.closed", { kind: "split_by_parent_event", collection: "registrations", field: "userId", bucket: "closed" }),
      entry("storage.avatar", { kind: "storage_prefix", prefix: "images/users/{uid}/" }),
    ];
    const result = await run(db, entries, { "demo-test.firebasestorage.app": files });
    expect(result.counts["split.active"]).toBe(SNAPSHOT_LIMITS.splitMaxDocs);
    expect(result.counts["split.closed"]).toBe(0);
    expect(result.cappedLocationIds).toEqual(["split.active", "split.closed", "storage.avatar"]);
    expect(result.counts["storage.avatar"]).toBe(SNAPSHOT_LIMITS.storageMaxResults);
  });

  test("activePenaltyCount：isRestricted 為 true 加 blocked 筆數", async () => {
    const db = createFakeFirestore({
      ["users/" + UID]: { isRestricted: true },
      "events/e1": { blockedUid: UID },
      "events/e2": { blockedUid: UID },
    });
    const entries = [
      entry("main.events.blocked", {
        kind: "query", collection: "events", group: false,
        where: [{ field: "blockedUid", op: "==", value: "{uid}" }],
      }),
    ];
    const result = await run(db, entries);
    expect(result.counts["main.events.blocked"]).toBe(2);
    expect(result.activePenaltyCount).toBe(3);
  });

  test("activePenaltyCount：users 不存在時只算 blocked", async () => {
    const db = createFakeFirestore({
      "events/e1": { blockedUid: UID },
      "events/e2": { blockedUid: UID },
    });
    const entries = [
      entry("main.events.blocked", {
        kind: "query", collection: "events", group: false,
        where: [{ field: "blockedUid", op: "==", value: "{uid}" }],
      }),
    ];
    const result = await run(db, entries);
    expect(result.activePenaltyCount).toBe(2);
  });

  test("站長確認四個計數：是否停權、被幾人封鎖、未結檢舉、活動黑名單（只有數字，§3.1818 第 2 項、§3.1821）", async () => {
    const OTHER = "U_other_person";
    const db = createFakeFirestore({
      ["users/" + UID]: { isRestricted: true },
      "events/e1": { blockedUid: UID },
      "blockEdges/b1": { blockerUid: "U_a", blockedUid: UID },
      "blockEdges/b2": { blockerUid: "U_b", blockedUid: UID },
      "blockEdges/b3": { blockerUid: "U_c", blockedUid: UID },
      "blockEdges/b4": { blockerUid: UID, blockedUid: OTHER },
      "reportTargets/t1": { reportedUid: UID, status: "open" },
      "reportTargets/t2": { reportedUid: UID, status: "open" },
      "reportTargets/t3": { reportedUid: UID, status: "resolved" },
      "reportTargets/t4": { reportedUid: OTHER, status: "open" },
    });
    const entries = [
      entry("main.events.blocked", { kind: "query", collection: "events", group: false, where: [{ field: "blockedUid", op: "==", value: "{uid}" }] }),
      entry("main.block-edges.blocked", { kind: "query", collection: "blockEdges", group: false, where: [{ field: "blockedUid", op: "==", value: "{uid}" }] }),
      entry("main.report-targets.reported", { kind: "query", collection: "reportTargets", group: false, where: [{ field: "reportedUid", op: "==", value: "{uid}" }] }),
    ];
    const result = await run(db, entries);
    expect(result.reviewCounts).toEqual({ restricted: true, blockedByCount: 3, openReportCount: 2, eventBlacklistCount: 1 });
    expect(result.counts["main.report-targets.reported"]).toBe(3);
    expectNoUid(result.reviewCounts);

    // 表上沒有這幾列（小型表）：不多查、回 null；沒有停權回 false
    const plain = await run(createFakeFirestore({}), []);
    expect(plain.reviewCounts).toEqual({ restricted: false, blockedByCount: null, openReportCount: null, eventBlacklistCount: null });
  });

  test("站長確認四個計數：真位置表三列都在且是 query（未結檢舉沿用該列條件加 status）", () => {
    const { OPEN_REPORT_LOCATION_ID } = require("../../functions/account-deletion-snapshot");
    const table = loadLocationTable();
    for (const id of ["main.block-edges.blocked", "main.events.blocked", OPEN_REPORT_LOCATION_ID]) {
      const row = table.entries.find((e) => e.id === id);
      expect(row && row.query && row.query.kind).toBe("query");
    }
  });

  test("併發上限：同時進行的 count 呼叫不超過 8", async () => {
    const entries = [];
    for (let i = 0; i < 20; i += 1) {
      entries.push(entry("loc." + i, { kind: "collection", path: "c" + i }));
    }
    const db = createFakeFirestore({});
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    db.countGate = gate;

    const promise = run(db, entries);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(db.maxCountConcurrent).toBeLessThanOrEqual(8);
    release();
    await promise;
    expect(db.maxCountConcurrent).toBe(8);
  });

  test("任何查詢失敗都整筆失敗，錯誤不含 uid", async () => {
    const db = createFakeFirestore({});
    db.failures.push({
      match: (info) => info.type === "count" && info.collection === "teams",
      error: { code: 14, message: "含 " + UID + " 的錯誤" },
    });
    const entries = [
      entry("fail.loc", {
        kind: "query", collection: "teams", group: false,
        where: [{ field: "leaderUid", op: "==", value: "{uid}" }],
      }),
    ];

    let caught = null;
    try {
      await run(db, entries);
    } catch (err) {
      caught = err;
    }
    expect(caught).not.toBeNull();
    expect(caught.message).toBe(SNAPSHOT_ERROR);
    expect(caught.locationId).toBe("fail.loc");
    expect(caught.code).toBe(14);
    expect(String(caught)).not.toContain(UID);
    expect(caught.message).not.toContain(UID);
    expect(JSON.stringify(caught)).not.toContain(UID);
  });

  test("uid 不合法丟 TypeError 且訊息不含輸入值", async () => {
    const badValues = ["", "a/b", " x", "x".repeat(129), null];
    const db = createFakeFirestore({});
    const storage = createFakeStorage({});
    for (const bad of badValues) {
      let caught = null;
      try {
        await collectDeletionSnapshot({
          db,
          storage,
          FieldPath,
          uid: bad,
          table: makeTable([]),
          projectId: PROJECT_ID,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(TypeError);
      expect(caught.message).toBe("invalid uid");
    }
  });

  test("整合：真實位置表空資料庫與空 Storage 可跑完", async () => {
    const table = loadLocationTable();
    const db = createFakeFirestore({});
    const storage = createFakeStorage({});
    const result = await collectDeletionSnapshot({
      db,
      storage,
      FieldPath,
      uid: UID,
      table,
      projectId: PROJECT_ID,
    });

    for (const loc of table.entries) {
      expect(Number.isSafeInteger(result.counts[loc.id])).toBe(true);
      expect(result.counts[loc.id]).toBeGreaterThanOrEqual(0);
    }
    const scanIds = table.entries.filter((loc) => loc.query.kind === "scan").map((loc) => loc.id);
    expect(result.scanLocationIds.length).toBe(scanIds.length);
    const delegatedIds = table.entries
      .filter((loc) => loc.query.kind === "cp_delegated")
      .map((loc) => loc.id);
    for (const id of delegatedIds) expect(result.delegatedLocationIds).toContain(id);
  });
});
