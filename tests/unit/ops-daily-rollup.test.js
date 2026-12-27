"use strict";

const { contiguousDateSegments } = require("../../functions/ops-rollup-core");
const { runOpsRollup } = require("../../functions/ops-daily-rollup");

const QA = `U${"0".repeat(28)}0001`;
const NOW = Date.UTC(2026, 10, 8, 19, 0, 0);
const NEXT = Date.UTC(2026, 10, 9, 19, 0, 0);
const FIELD_PATH = { documentId: () => "__name__" };
const Timestamp = {
  fromMillis(ms) {
    return { toMillis: () => ms, seconds: Math.floor(ms / 1000), nanoseconds: (ms % 1000) * 1e6 };
  },
};

function taipeiMs(dateKey, hours, minutes = 0) {
  const [year, month, day] = dateKey.split("-").map(Number);
  return Date.UTC(year, month - 1, day, hours - 8, minutes, 0, 0);
}

function ts(ms) {
  return Timestamp.fromMillis(ms);
}

function isDocId(field) {
  return field === "__name__";
}

function norm(value) {
  if (value == null) return value;
  if (typeof value === "number" || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value.toMillis === "function") return value.toMillis();
  if (typeof value.seconds === "number") {
    return value.seconds * 1000 + Math.floor((value.nanoseconds || 0) / 1e6);
  }
  return value;
}

function compareDoc(doc, filter) {
  const left = isDocId(filter.field) ? doc.id : doc.data[filter.field];
  if (filter.op === "in") return Array.isArray(filter.value) && filter.value.includes(left);
  const a = norm(left);
  const b = norm(filter.value);
  if (filter.op === "==") return a === b;
  if (a == null || b == null || typeof a !== typeof b) return false;
  if (filter.op === ">=") return a >= b;
  if (filter.op === ">") return a > b;
  if (filter.op === "<=") return a <= b;
  if (filter.op === "<") return a < b;
  throw new Error(`bad op ${filter.op}`);
}

function createFakeDb(seed, hooks = {}) {
  const store = {};
  const writes = [];
  const commits = [];
  const queries = [];
  const subGets = [];
  const flagGets = [];
  const eventReadIds = [];
  const userReadIds = [];
  let readDocs = 0;
  let batchCalls = 0;

  function ensure(name) {
    if (!store[name]) store[name] = new Map();
    return store[name];
  }

  Object.entries(seed || {}).forEach(([name, docs]) => {
    if (name === "sub" || name === "group") return;
    (docs || []).forEach((doc) => ensure(name).set(doc.id, { ...doc.data }));
  });

  function writeDoc(collectionName, id, data) {
    ensure(collectionName).set(id, data);
    writes.push({ path: `${collectionName}/${id}`, data });
  }

  function toSnap(collectionName, docs) {
    readDocs += docs.length;
    docs.forEach((doc) => {
      if (collectionName === "events") eventReadIds.push(doc.id);
      if (collectionName === "users") userReadIds.push(doc.id);
    });
    return {
      size: docs.length,
      empty: docs.length === 0,
      docs: docs.map((doc) => ({
        id: doc.id,
        exists: true,
        data: () => ({ ...doc.data }),
      })),
    };
  }

  function matchDocs(collectionName, filters) {
    return [...ensure(collectionName).entries()]
      .map(([id, data]) => ({ id, data }))
      .filter((doc) => filters.every((filter) => compareDoc(doc, filter)));
  }

  function createQuery(collectionName, filters, order, limitN) {
    return {
      where(field, op, value) {
        if (hooks.failStatus && field === "status") throw new Error(hooks.failStatus);
        if (hooks.failDate && field === "date") throw new Error(hooks.failDate);
        return createQuery(collectionName, filters.concat([{ field, op, value }]), order, limitN);
      },
      orderBy(field, direction) {
        // 正式環境對 usageMetrics 的 __name__ 降序排序要求複合索引（11-10 首跑失敗）；假 db 模擬這個限制。
        if (collectionName === "usageMetrics" && field === "__name__" && direction === "desc") {
          throw new Error("9 FAILED_PRECONDITION: The query requires an index.");
        }
        return createQuery(collectionName, filters, { field, direction: direction || "asc" }, limitN);
      },
      limit(n) {
        return createQuery(collectionName, filters, order, n);
      },
      count() {
        return {
          get: async () => {
            if (hooks.failCount && hooks.failCount.collection === collectionName) throw hooks.failCount.error;
            readDocs += 1;
            return { data: () => ({ count: matchDocs(collectionName, filters).length }) };
          },
        };
      },
      get: async () => {
        queries.push({
          collection: collectionName,
          filters: filters.map((filter) => ({ field: filter.field, op: filter.op, value: filter.value })),
        });
        let matched = matchDocs(collectionName, filters);
        if (order) {
          matched = matched.slice().sort((a, b) => {
            const left = norm(isDocId(order.field) ? a.id : a.data[order.field]);
            const right = norm(isDocId(order.field) ? b.id : b.data[order.field]);
            if (left < right) return order.direction === "desc" ? 1 : -1;
            if (left > right) return order.direction === "desc" ? -1 : 1;
            return 0;
          });
        }
        if (limitN != null) matched = matched.slice(0, limitN);
        return toSnap(collectionName, matched);
      },
    };
  }

  function docRef(collectionName, id) {
    return {
      id,
      collectionName,
      path: `${collectionName}/${id}`,
      collection(sub) {
        return {
          get: async () => {
            subGets.push({ eventId: id, sub });
            const list = (seed.sub && seed.sub[id] && seed.sub[id][sub]) || [];
            return toSnap(collectionName, list.map((data, index) => ({
              id: data._id || String(index),
              data,
            })));
          },
        };
      },
      update: async (fields) => {
        if (hooks.failUpdate) throw hooks.failUpdate;
        const data = ensure(collectionName).get(id);
        if (data == null) throw Object.assign(new Error("not found"), { code: 5 });
        writeDoc(collectionName, id, { ...data, ...fields });
      },
      get: async () => {
        readDocs += 1;
        if (collectionName === "eventAttendanceFlags") flagGets.push(id);
        const data = ensure(collectionName).get(id);
        return {
          id,
          exists: data != null,
          data: () => (data == null ? undefined : { ...data }),
        };
      },
    };
  }

  return {
    writes,
    commits,
    queries,
    subGets,
    flagGets,
    eventReadIds,
    userReadIds,
    get readDocs() { return readDocs; },
    get batchCalls() { return batchCalls; },
    saved(collectionName, id) {
      const data = ensure(collectionName).get(id);
      return data == null ? null : data;
    },
    insert(collectionName, id, data) {
      ensure(collectionName).set(id, data);
    },
    collection(name) {
      if (hooks.failCollections && hooks.failCollections[name]) {
        throw new Error(hooks.failCollections[name]);
      }
      return {
        where(field, op, value) {
          return createQuery(name, []).where(field, op, value);
        },
        count() {
          return createQuery(name, []).count();
        },
        doc(id) {
          return docRef(name, id);
        },
      };
    },
    collectionGroup(name) {
      return {
        where(field, op, value) {
          return {
            get: async () => {
              if (hooks.failGroup) throw hooks.failGroup;
              if (hooks.groupGet) await hooks.groupGet(value);
              const docs = (seed.group?.[name] || [])
                .filter((row) => compareDoc({ id: row.id, data: row.data }, { field, op, value }))
                .map((row) => ({
                  id: row.id,
                  data: () => ({ ...row.data }),
                  ref: { parent: { parent: { id: row.parentId, parent: { id: row.collectionId || "events" } } } },
                }));
              readDocs += docs.length;
              return { size: docs.length, docs };
            },
          };
        },
      };
    },
    batch() {
      batchCalls += 1;
      const ops = [];
      return {
        set(ref, data) {
          ops.push({ collectionName: ref.collectionName, id: ref.id, data });
        },
        commit: async () => {
          const paths = [];
          ops.forEach((op) => {
            writeDoc(op.collectionName, op.id, op.data);
            paths.push(`${op.collectionName}/${op.id}`);
          });
          commits.push(paths);
        },
      };
    },
    async runTransaction(fn) {
      const pending = [];
      await fn({
        get: (ref) => ref.get(),
        set: (ref, data) => pending.push({ collectionName: ref.collectionName, id: ref.id, data }),
      });
      pending.forEach((op) => writeDoc(op.collectionName, op.id, op.data));
    },
  };
}

function eventDoc(id, data) {
  return {
    id,
    data: {
      id,
      status: "ended",
      type: "pickup",
      creatorUid: "host-1",
      creator: "主辦",
      title: id,
      max: 10,
      realCurrent: 1,
      ...data,
    },
  };
}

function baseSeed(extra = {}) {
  return {
    events: [
      eventDoc("held", { date: "2026/11/08 19:00~21:00", title: "夜場" }),
      ...(extra.events || []),
    ],
    users: [
      { id: "u1", data: { uid: "u1", createdAt: ts(taipeiMs("2026-11-08", 9)), lastLogin: ts(taipeiMs("2026-11-08", 12)) } },
      { id: "u2", data: { uid: "u2", createdAt: ts(taipeiMs("2026-01-15", 9)), lastLogin: ts(taipeiMs("2026-11-08", 12)) } },
      { id: QA, data: { uid: QA, createdAt: ts(taipeiMs("2026-11-08", 8)), lastLogin: ts(taipeiMs("2026-11-08", 12)) } },
      ...(extra.users || []),
    ],
    eventAttendanceFlags: [{ id: "held", data: { hasCountedCheckout: true } }, ...(extra.flags || [])],
    opsDailyStats: extra.opsDailyStats || [],
    opsParticipantDays: extra.opsParticipantDays || [],
    opsSummary: extra.opsSummary || [],
    usageMetrics: extra.usageMetrics || [
      { id: "20261109", data: { billing: { totalCost: 80, currency: "USD", billingPeriod: "2026-11" } } },
      { id: "20261108", data: { billing: { totalCost: 10, currency: "USD", billingPeriod: "2026-11" } } },
      { id: "20261015", data: { billing: { totalCost: 1, currency: "USD", billingPeriod: "2026-10" } } },
      { id: "20261031", data: { billing: { totalCost: 200, currency: "USD", billingPeriod: "2026-10" } } },
    ],
    webPushSubscriptions: extra.webPushSubscriptions || [],
    sub: {
      held: {
        registrations: [{ _id: "r1", userId: "u1", status: "confirmed", eventId: "held" }],
        attendanceRecords: [
          { _id: "a1", uid: "u1", type: "checkin", status: "active", eventId: "held" },
          { _id: "a2", uid: "u1", type: "checkout", status: "active", eventId: "held" },
        ],
      },
      ...(extra.sub || {}),
    },
  };
}

function webPushSubs(counts) {
  const docs = [];
  Object.entries(counts).forEach(([platform, n]) => {
    for (let index = 0; index < n; index += 1) {
      docs.push({
        id: `sub-${platform}-${index}`,
        data: { uid: `uid-${platform}-${index}`, endpoint: `https://fcm.googleapis.com/fcm/send/ep-${platform}-${index}`, platform },
      });
    }
  });
  return docs;
}

const WEB_PUSH_SEED = { android: 3, desktop: 2, ios_pwa: 4, other: 1 };

function run(db, extra = {}) {
  const logs = [];
  return runOpsRollup({
    db,
    Timestamp,
    fieldPath: FIELD_PATH,
    nowMs: extra.nowMs == null ? NOW : extra.nowMs,
    mode: extra.mode || "daily",
    log: (line) => logs.push(line),
    ...(extra.clock ? { clock: extra.clock } : {}),
    ...(extra.limits || {}),
  }).then((result) => ({ ...result, logs }));
}

const SNAPSHOT = { d7: 2, d30: 2, d60: 2, d90: 2, d365: 2 };
const asOfDaily = (users) => ({ id: "20261108", data: { events: { held: 1 }, ...(users ? { users } : {}) } });
const seededAsOf = (mode) => (mode === "reconcile"
  ? [asOfDaily({ activeSnapshot: SNAPSHOT, totalUsers: 2, qaUsers: 1 })]
  : []);

describe("ops-daily-rollup", () => {
  test("daily 寫入當日快照、費用，latest 與 noshow 同一個 batch", async () => {
    const db = createFakeDb(baseSeed());
    const result = await run(db);
    expect(result.asOf).toBe("2026-11-08");
    expect(result.dateKeys).toHaveLength(14);
    expect(result.counter.total).toBe(db.readDocs);
    expect(result.counter.existing).toBe(15);
    const daily = db.saved("opsDailyStats", "20261108");
    expect(daily.users.newUsers).toBe(1);
    expect(daily.users.activeSnapshot.d7).toBe(2);
    expect(daily.users.totalUsers).toBe(2);
    expect(daily.users.qaUsers).toBe(1);
    expect(daily.events.held).toBe(1);
    expect(daily.regs.confirmed).toBe(1);
    expect(daily.attend).toMatchObject({ counted: 1, completed: 1, noShow: 0 });
    expect(daily.runId).toBe("daily-20261109");
    const participant = db.saved("opsParticipantDays", "20261108");
    expect(participant.events.map((item) => item.checkedInUids)).toEqual([["u1"]]);
    expect(db.saved("opsDailyStats", "20261026").users.activeSnapshot).toBeNull();
    const latest = db.saved("opsSummary", "latest");
    expect(latest.asOf).toBe("2026-11-08");
    expect(latest.users).toEqual({ totalUsers: 2, qaUsers: 1 });
    expect(latest.cost).toMatchObject({
      monthToDate: 80,
      projected: 300,
      prevMonthTotal: 200,
      sourceDateKey: "2026-11-09",
      currency: "USD",
    });
    expect(db.saved("opsSummary", "noshow").asOf).toBe("2026-11-08");
    expect(db.batchCalls).toBe(1);
    expect(db.commits).toEqual([["opsSummary/latest", "opsSummary/noshow", "siteConfig/sportRank"]]);
    expect(result.logs[0]).toContain("[opsDailyRollup]");
    expect(result.counter.usage).toBeGreaterThan(0);
  });

  test("同日再跑保留 activeSnapshot、totalUsers、qaUsers", async () => {
    const db = createFakeDb(baseSeed({
      opsDailyStats: [{
        id: "20261108",
        data: {
          users: {
            activeSnapshot: { d7: 99, d30: 99, d90: 99, d365: 99 },
            totalUsers: 50,
            qaUsers: 7,
            newUsers: 0,
          },
        },
      }],
    }));
    await run(db);
    const daily = db.saved("opsDailyStats", "20261108");
    expect(daily.users.activeSnapshot.d7).toBe(99);
    expect(daily.users.totalUsers).toBe(50);
    expect(daily.users.qaUsers).toBe(7);
    expect(daily.users.newUsers).toBe(1);
  });

  test("隔天 daily 保留前一日快照，只在新的 asOf 寫新快照", async () => {
    const db = createFakeDb(baseSeed());
    await run(db);
    expect(db.saved("opsDailyStats", "20261108").users.activeSnapshot.d7).toBe(2);
    expect(db.saved("opsDailyStats", "20261108").users.totalUsers).toBe(2);
    db.insert("users", "u3", {
      uid: "u3",
      createdAt: ts(taipeiMs("2026-11-09", 9)),
      lastLogin: ts(taipeiMs("2026-11-09", 12)),
    });
    const next = await run(db, { nowMs: NEXT });
    expect(next.asOf).toBe("2026-11-09");
    expect(db.saved("opsDailyStats", "20261108").users.activeSnapshot.d7).toBe(2);
    expect(db.saved("opsDailyStats", "20261108").users.totalUsers).toBe(2);
    expect(db.saved("opsDailyStats", "20261108").users.qaUsers).toBe(1);
    expect(db.saved("opsDailyStats", "20261109").users.activeSnapshot.d7).toBe(3);
    expect(db.saved("opsDailyStats", "20261109").users.totalUsers).toBe(3);
    expect(db.saved("opsDailyStats", "20261109").users.newUsers).toBe(1);
  });

  test("已取消、外部、QA 主辦、尚未結束的場次不讀報名與簽到", async () => {
    const db = createFakeDb(baseSeed({
      events: [
        eventDoc("ext", { type: "external", date: "2026/11/08 18:00~19:00", title: "外部" }),
        eventDoc("cancelled", { status: "cancelled", date: "2026/11/08 17:00~18:00", title: "取消" }),
        eventDoc("qaHost", { creatorUid: QA, date: "2026/11/08 16:00~17:00", title: "QA" }),
        eventDoc("open", { status: "open", date: "2026/11/12 19:00~21:00", title: "未結束" }),
      ],
      sub: {
        ext: { registrations: [{ userId: "u1", status: "confirmed", eventId: "ext" }], attendanceRecords: [] },
        cancelled: { registrations: [{ userId: "u1", status: "confirmed", eventId: "cancelled" }], attendanceRecords: [] },
        qaHost: { registrations: [{ userId: "u1", status: "confirmed", eventId: "qaHost" }], attendanceRecords: [] },
        open: { registrations: [{ userId: "u1", status: "confirmed", eventId: "open" }], attendanceRecords: [] },
      },
    }));
    const result = await run(db);
    expect([...new Set(db.subGets.map((item) => item.eventId))]).toEqual(["held"]);
    expect(db.flagGets).toEqual(["held"]);
    expect(result.counter.total).toBe(db.readDocs);
    const daily = db.saved("opsDailyStats", "20261108");
    expect(daily.events).toMatchObject({ held: 1, cancelled: 1, external: 1 });
    expect(daily.regs.confirmed).toBe(1);
  });

  test("對帳：內容不同才記入 lastMismatchDays；文件不存在視為待補並寫入", async () => {
    const emptyDaily = {
      events: { held: 0 },
      regs: { confirmed: 0 },
      attend: { counted: 0, completed: 0, noShow: 0 },
      users: { activeSnapshot: { d7: 1 }, totalUsers: 4, qaUsers: 0 },
    };
    const db = createFakeDb(baseSeed({
      opsDailyStats: [
        // 昨天要有每日彙總寫出的完整快照，latest 才會寫（測試同步更新）
        asOfDaily({ activeSnapshot: SNAPSHOT, totalUsers: 2, qaUsers: 1 }),
        { id: "20261004", data: { ...emptyDaily, runId: "seed" } },
        { id: "20261005", data: { ...emptyDaily, events: { held: 9 } } },
        { id: "20261007", data: { ...emptyDaily, runId: "daily-only" } },
      ],
      opsParticipantDays: [
        { id: "20261004", data: { events: [] } },
        { id: "20261005", data: { events: [] } },
      ],
    }));
    const result = await run(db, { mode: "reconcile" });
    expect(result.mismatches).toEqual(["2026-10-05"]);
    expect(result.dateKeys).toHaveLength(22);
    expect(db.saved("opsDailyStats", "20261004").runId).toBe("seed");
    expect(db.saved("opsDailyStats", "20261004").users.totalUsers).toBe(4);
    expect(db.saved("opsDailyStats", "20261006").runId).toBe("reconcile-20261109");
    expect(db.saved("opsDailyStats", "20261007").runId).toBe("reconcile-20261109");
    expect(db.saved("opsParticipantDays", "20261007").events).toEqual([]);
    const latest = db.saved("opsSummary", "latest");
    expect(latest.integrity.lastMismatchDays).toEqual(["2026-10-05"]);
    expect(latest.integrity.lastReconcileAt.toMillis()).toBe(NOW);
    expect(result.counter.total).toBe(db.readDocs);
  });

  test("重算集合是最近 14 天加 2025-03-01 時，查詢只有兩段且不讀中間月份", async () => {
    const events = [
      eventDoc("released", { date: "2025/3/1 19:00~21:00", title: "已解除" }),
      eventDoc("recent", { date: "2026/11/08 19:00~21:00", title: "最近" }),
    ];
    for (let index = 0; index < 3; index += 1) {
      events.push(eventDoc(`july-${index}`, { date: "2025/7/2 19:00~21:00", title: "中間月" }));
    }
    const users = [
      { id: "march-user", data: { uid: "march-user", createdAt: ts(taipeiMs("2025-03-01", 10)) } },
      { id: "recent-user", data: { uid: "recent-user", createdAt: ts(taipeiMs("2026-11-08", 10)) } },
      { id: "string-join", data: { uid: "string-join", joinDate: "2026/11/08" } },
    ];
    for (let index = 0; index < 3; index += 1) {
      users.push({
        id: `july-user-${index}`,
        data: { uid: `july-user-${index}`, createdAt: ts(taipeiMs("2025-07-02", 10)) },
      });
    }
    const db = createFakeDb({
      events,
      users,
      eventAttendanceFlags: [],
      opsSummary: [{
        id: "latest",
        data: {
          attention: [{ kind: "stuck_event", refId: "released", dateKey: "2025-03-01", title: "已解除" }],
          integrity: { lastReconcileAt: null, lastMismatchDays: [] },
        },
      }],
      usageMetrics: [],
      sub: {},
    });
    const result = await run(db);
    expect(contiguousDateSegments(result.dateKeys)).toEqual([
      { start: "2025-03-01", end: "2025-03-01" },
      { start: "2026-10-26", end: "2026-11-08" },
    ]);
    const createdRanges = db.queries.filter((query) => (
      query.collection === "users" && query.filters.some((filter) => filter.field === "createdAt")
    ));
    // 前兩筆是重算日的兩段；之後是補滿 30 天新會員的單日查詢（不早於固定起始日的 14 天）。測試同步更新
    expect(createdRanges).toHaveLength(2 + 14);
    const spans = createdRanges.slice(2).map((query) => query.filters[1].value.toMillis() - query.filters[0].value.toMillis());
    expect(spans).toEqual(Array(14).fill(86400000));
    const dateStarts = db.queries
      .filter((query) => query.collection === "events" && query.filters.some((filter) => filter.field === "date"))
      .map((query) => query.filters.find((filter) => filter.op === ">=").value);
    expect(dateStarts.some((start) => String(start).includes("2025/7") || String(start).includes("2025-7"))).toBe(false);
    expect(result.counter.events).toBe(2);
    expect(db.eventReadIds.filter((id) => id.startsWith("july"))).toEqual([]);
    expect(result.counter.users).toBe(2);
    expect(db.userReadIds.filter((id) => id.startsWith("july") || id === "string-join")).toEqual([]);
    expect(db.saved("opsDailyStats", "20251108")).toBeNull();
    expect(db.saved("opsDailyStats", "20260301")).toBeNull();
    expect(db.saved("opsDailyStats", "20250301").users.newUsers).toBe(1);
    expect(db.saved("opsDailyStats", "20261108").users.newUsers).toBe(1);
    expect(result.counter.total).toBe(db.readDocs);
  });

  test("失敗時先寫結構化 log 再拋出，不寫 opsSummary，step 能分開", async () => {
    const errors = [];
    const spy = jest.spyOn(console, "error").mockImplementation((line) => errors.push(String(line)));
    try {
      const openDb = createFakeDb(baseSeed(), { failStatus: "open events failed" });
      await expect(run(openDb)).rejects.toThrow("open events failed");
      expect(JSON.parse(errors[0])).toEqual({
        tag: "opsDailyRollup",
        mode: "daily",
        asOf: "2026-11-08",
        step: "openEvents",
        error: "open events failed",
      });
      expect(errors[0]).not.toContain(QA);
      expect(errors[0]).not.toContain("host-1");
      expect(openDb.writes.some((item) => item.path.startsWith("opsSummary/"))).toBe(false);
      expect(openDb.writes.some((item) => item.path === "siteConfig/sportRank")).toBe(false);

      const costDb = createFakeDb(baseSeed(), { failCollections: { usageMetrics: "cost failed" } });
      await expect(run(costDb)).rejects.toThrow("cost failed");
      expect(JSON.parse(errors[1])).toEqual({
        tag: "opsDailyRollup",
        mode: "daily",
        asOf: "2026-11-08",
        step: "loadCost",
        error: "cost failed",
      });
      expect(costDb.writes.some((item) => item.path.startsWith("opsSummary/"))).toBe(false);
      expect(costDb.saved("opsDailyStats", "20261108").users.newUsers).toBe(1);

      const reconcileDb = createFakeDb(baseSeed(), { failDate: "events failed" });
      await expect(run(reconcileDb, { mode: "reconcile" })).rejects.toThrow("events failed");
      expect(JSON.parse(errors[2])).toMatchObject({
        tag: "opsWeeklyReconcile",
        mode: "reconcile",
        asOf: "2026-11-08",
        step: "loadEvents",
        error: "events failed",
      });
      expect(Object.keys(JSON.parse(errors[2])).sort()).toEqual(["asOf", "error", "mode", "step", "tag"]);
      expect(reconcileDb.writes.some((item) => item.path.startsWith("opsSummary/"))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  test.each(["daily", "reconcile"])("%s：latest 帶各平台推播訂閱數，total 為四項相加，讀取計數 +4", async (mode) => {
    // 週對帳要有昨天每日彙總的快照才寫 latest（測試同步更新）
    const db = createFakeDb(baseSeed({ opsDailyStats: seededAsOf(mode), webPushSubscriptions: webPushSubs(WEB_PUSH_SEED) }));
    const result = await run(db, { mode });
    expect(db.saved("opsSummary", "latest").webPush).toEqual({
      android: 3, desktop: 2, ios_pwa: 4, other: 1, total: 10,
    });
    // 活躍用戶快照多了 60 天一次（測試同步更新）
    const countQueries = mode === "daily" ? 6 : 0;
    expect(result.counter.counts).toBe(countQueries + 4);
    expect(result.counter.total).toBe(db.readDocs);
    expect(db.saved("opsSummary", "noshow")).not.toBeNull();
  });

  test("沒有任何訂閱時各平台為 0", async () => {
    const db = createFakeDb(baseSeed());
    await run(db);
    expect(db.saved("opsSummary", "latest").webPush).toEqual({
      android: 0, desktop: 0, ios_pwa: 0, other: 0, total: 0,
    });
  });

  test.each(["daily", "reconcile"])("%s：推播 count 失敗時 webPush 為 null，其他彙總照寫，log 不含識別資料", async (mode) => {
    const warns = [];
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = jest.spyOn(console, "warn").mockImplementation((line) => warns.push(String(line)));
    try {
      const error = Object.assign(new Error("denied uid-android-0 https://fcm.googleapis.com/fcm/send/ep-android-0"), { code: 7 });
      const db = createFakeDb(
        baseSeed({ opsDailyStats: seededAsOf(mode), webPushSubscriptions: webPushSubs(WEB_PUSH_SEED) }),
        { failCount: { collection: "webPushSubscriptions", error } },
      );
      const result = await run(db, { mode });
      const latest = db.saved("opsSummary", "latest");
      expect(latest).not.toBeNull();
      expect(latest.webPush).toBeNull();
      expect(latest.asOf).toBe("2026-11-08");
      expect(latest.cost).toMatchObject({ monthToDate: 80 });
      expect(db.saved("opsSummary", "noshow").asOf).toBe("2026-11-08");
      expect(db.commits).toEqual([["opsSummary/latest", "opsSummary/noshow", "siteConfig/sportRank"]]);
      expect(errSpy).not.toHaveBeenCalled();
      expect(result.counter.counts).toBe(mode === "daily" ? 6 : 0);
      expect(result.counter.total).toBe(db.readDocs);
      expect(warns).toHaveLength(1);
      expect(JSON.parse(warns[0])).toEqual({ tag: "[opsWebPushCount]", mode, code: "7" });
      expect(warns[0]).not.toMatch(/uid-|ep-|fcm|denied|https?:/);
    } finally {
      errSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  test("熱門排行寫進 siteConfig/sportRank、不多讀", async () => {
    const base = baseSeed();
    const extraEvents = [
      eventDoc("rank-football-1", { status: "open", sportTag: "football", date: "2026/11/20 19:00~21:00" }),
      eventDoc("rank-football-2", { status: "open", sportTag: "football", date: "2026/11/21 19:00~21:00" }),
      eventDoc("rank-tennis-1", { status: "open", sportTag: "tennis", date: "2026/11/22 19:00~21:00" }),
      eventDoc("rank-other-1", { status: "open", sportTag: "other", date: "2026/11/23 19:00~21:00" }),
    ];
    const dbWith = createFakeDb(baseSeed({ events: [...base.events, ...extraEvents] }));
    const dbWithout = createFakeDb(baseSeed());
    const withResult = await run(dbWith);
    const withoutResult = await run(dbWithout);
    const rank = dbWith.saved("siteConfig", "sportRank");
    expect(rank.order).toEqual(["football", "tennis"]);
    expect(rank.updatedAt).toBeDefined();
    expect(dbWith.queries.length).toBe(dbWithout.queries.length);
    expect(withResult.counter.total).toBe(dbWith.readDocs);
    expect(withoutResult.counter.total).toBe(dbWithout.readDocs);
  });

  test("推播集合取用直接拋錯（非數字 code）也不讓彙總失敗，code 記 unknown", async () => {
    const warns = [];
    const warnSpy = jest.spyOn(console, "warn").mockImplementation((line) => warns.push(String(line)));
    try {
      const db = createFakeDb(baseSeed(), { failCollections: { webPushSubscriptions: "boom uid-x" } });
      await run(db);
      expect(db.saved("opsSummary", "latest").webPush).toBeNull();
      expect(JSON.parse(warns[0])).toEqual({ tag: "[opsWebPushCount]", mode: "daily", code: "unknown" });
    } finally {
      warnSpy.mockRestore();
    }
  });
});

// 寫 opsSummary/latest 前先看昨天（asOf）的每日文件有沒有可用的會員快照；沒有就保留上一份 latest。
const previousLatest = { id: "latest", data: { asOf: "2026-11-07", users: { totalUsers: 77, qaUsers: 0 } } };

describe("昨天的會員快照無效時不覆寫 latest", () => {
  async function runWithWarns(seedExtra, mode) {
    const warns = [];
    const warnSpy = jest.spyOn(console, "warn").mockImplementation((line) => warns.push(String(line)));
    try {
      const db = createFakeDb(baseSeed({ opsSummary: [previousLatest], ...seedExtra }));
      await run(db, { mode });
      return { db, warns };
    } finally {
      warnSpy.mockRestore();
    }
  }

  test.each([
    ["缺昨日文件", []],
    ["有文件但沒有 users", [asOfDaily()]],
    ["缺快照", [asOfDaily({ activeSnapshot: null, totalUsers: 5 })]],
    ["快照缺欄位", [asOfDaily({ activeSnapshot: {}, totalUsers: 5 })]],
    ["總數不是數字", [asOfDaily({ activeSnapshot: SNAPSHOT, totalUsers: null })]],
  ])("週對帳：%s，不寫 latest、其他照寫", async (_name, opsDailyStats) => {
    const { db, warns } = await runWithWarns({ opsDailyStats }, "reconcile");
    expect(db.saved("opsSummary", "latest")).toEqual(previousLatest.data);
    expect(db.commits).toEqual([["opsSummary/noshow", "siteConfig/sportRank"]]);
    expect(db.saved("opsSummary", "noshow")).toMatchObject({ asOf: "2026-11-08" });
    expect(warns.map((line) => JSON.parse(line))).toEqual([
      { tag: "[opsSummaryLatestSkipped]", mode: "reconcile", asOf: "2026-11-08" },
    ]);
  });

  test("週對帳：真實的 0 照寫", async () => {
    const zero = { activeSnapshot: { d7: 0, d30: 0, d60: 0, d90: 0, d365: 0 }, totalUsers: 0, qaUsers: 0 };
    const { db, warns } = await runWithWarns({ opsDailyStats: [asOfDaily(zero)] }, "reconcile");
    expect(db.saved("opsSummary", "latest")).toMatchObject({ asOf: "2026-11-08", users: { totalUsers: 0 } });
    expect(warns).toEqual([]);
  });

  test("每日彙總：沒有任何會員時 0 照寫", async () => {
    const db = createFakeDb({ ...baseSeed(), users: [] });
    await run(db);
    expect(db.saved("opsSummary", "latest")).toMatchObject({ asOf: "2026-11-08", users: { totalUsers: 0 } });
  });

  test.each(["daily", "reconcile"])("%s：正常情況照寫", async (mode) => {
    const db = createFakeDb(baseSeed());
    await run(db);
    if (mode === "reconcile") await run(db, { mode });
    expect(db.saved("opsSummary", "latest")).toMatchObject({ asOf: "2026-11-08", users: { totalUsers: 2 } });
    expect(db.commits.at(-1)).toEqual(["opsSummary/latest", "opsSummary/noshow", "siteConfig/sportRank"]);
  });
});

describe("滿 30 天的兩組數字與全部期間", () => {
  // 昨天是 2026-11-08；30 天前是 2026-10-09
  const joined = taipeiMs("2026-10-09", 10);
  const cohortSeed = (extra = {}) => ({
    ...baseSeed({
      users: [{ id: "newbie1", data: { uid: "newbie1", createdAt: ts(joined) } }],
      ...extra,
    }),
    group: {
      registrations: [
        { id: "g1", parentId: "evt_example_a", data: { userId: "newbie1", status: "confirmed", registeredAt: ts(joined + 3600000) } },
        { id: "g2", parentId: "evt_example_b", data: { userId: "newbie1", status: "confirmed", registeredAt: new Date(joined + 7200000).toISOString() } },
        { id: "g3", parentId: "t1", collectionId: "tournaments", data: { userId: "newbie1", status: "confirmed", registeredAt: ts(joined + 3600000) } },
      ],
    },
  });

  test("寫進重算日；重跑不重查也不洗掉", async () => {
    const db = createFakeDb(cohortSeed());
    const first = await run(db);
    expect(db.saved("opsDailyStats", "20261108").newcomer).toEqual({ matured: 1, first: 1, second: 1 });
    expect(db.saved("opsDailyStats", "20261108").hostReturn).toEqual({ matured: 0, again: 0 });
    expect(JSON.parse(first.logs[0]).cohortDays).toBe(14);
    expect(JSON.parse(first.logs[0]).latestBytes).toBeGreaterThan(0);
    expect(JSON.parse(first.logs[0]).ms).toBeGreaterThanOrEqual(0);

    db.queries.length = 0;
    db.insert("opsDailyStats", "20261108", {
      ...db.saved("opsDailyStats", "20261108"), newcomer: { matured: 99, first: 1, second: 0 },
    });
    const second = await run(db);
    expect(db.saved("opsDailyStats", "20261108").newcomer).toEqual({ matured: 99, first: 1, second: 0 });
    expect(JSON.parse(second.logs[0]).cohortDays).toBe(0);
    expect(db.queries.filter((q) => q.collection === "users" && q.filters.length === 2
      && q.filters[1].value.toMillis?.() - q.filters[0].value.toMillis?.() === 86400000)).toEqual([]);
    expect(second.counter.total).toBeGreaterThan(0);
  });

  test("超過時間預算就停，剩下的隔天補（由新到舊）", async () => {
    const db = createFakeDb(cohortSeed());
    let now = 0;
    const result = await run(db, { clock: () => { now += 25000; return now; } });
    expect(JSON.parse(result.logs[0]).cohortDays).toBe(2);
    expect(db.saved("opsDailyStats", "20261108").newcomer).toBeDefined();
    expect(db.saved("opsDailyStats", "20261107").newcomer).toBeDefined();
    expect(db.saved("opsDailyStats", "20261106").newcomer).toBeUndefined();
  });

  test("兩組都算不出來：不寫欄位，opsSummary 與 sportRank 照常", async () => {
    const warns = [];
    const spy = jest.spyOn(console, "warn").mockImplementation((line) => warns.push(String(line)));
    try {
      const error = Object.assign(new Error("示意錯誤 newbie1"), { code: 9 });
      const db = createFakeDb(cohortSeed(), { failGroup: error, failUpdate: error });
      // 讓 10-09 之外的日子沒有新會員可查，11-08 走報名查詢
      await run(db);
      expect(db.saved("opsDailyStats", "20261108")).not.toHaveProperty("newcomer");
      expect(db.commits).toEqual([["opsSummary/latest", "opsSummary/noshow", "siteConfig/sportRank"]]);
      expect(db.saved("opsSummary", "latest").periods.d7.insights.newcomer).toBeNull();
      expect(warns.length).toBeGreaterThan(0);
      for (const line of warns) {
        expect(JSON.parse(line)).toEqual({ tag: "[opsInsights]", step: "cohorts", code: "9" });
      }
    } finally {
      spy.mockRestore();
    }
  });

  test("參加名單讀不到：全部的參加人數是 null，彙總照寫", async () => {
    const spy = jest.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const db = createFakeDb(cohortSeed());
      const original = db.collection.bind(db);
      db.collection = (name) => {
        const api = original(name);
        if (name !== "opsParticipantDays") return api;
        return { ...api, where: () => { throw Object.assign(new Error("x"), { code: 14 }); } };
      };
      await run(db);
      const all = db.saved("opsSummary", "latest").periods.all;
      expect(all.kpi.joined).toEqual({ cur: null, prev: null });
      expect(all.trend.points.every((point) => point.joined === null)).toBe(true);
      expect(db.saved("siteConfig", "sportRank")).not.toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  test("摘要讀取起點取固定起始日與往回 730 天較早者；超過 3,660 天讓彙總失敗且不寫 opsSummary", async () => {
    const fromOf = (db) => db.queries.find((q) => q.collection === "opsDailyStats").filters[0].value;
    const early = createFakeDb(baseSeed());
    await run(early);
    expect(fromOf(early)).toBe("20241109");
    const late = createFakeDb(baseSeed());
    await run(late, { nowMs: taipeiMs("2030-01-02", 3) });
    expect(fromOf(late)).toBe("20260226");

    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const day = (offset) => taipeiMs("2026-02-26", 3) + offset * 86400000;
      const ok = createFakeDb(baseSeed());
      await run(ok, { nowMs: day(3660) });
      expect(ok.saved("opsSummary", "latest")).not.toBeNull();
      const over = createFakeDb(baseSeed());
      await expect(run(over, { nowMs: day(3661) })).rejects.toThrow("DATE_RANGE_TOO_LONG");
      expect(over.saved("opsSummary", "latest")).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("新步驟的每次等待都有時限", () => {
  const joinedOn = (date) => taipeiMs(date, 10);
  const hang = () => new Promise(() => {});
  const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const limits = { cohortBudgetMs: 80, participantTimeoutMs: 80 };
  const seedWith = (users) => ({
    ...baseSeed({ users }),
    group: {
      registrations: [
        { id: "g1", parentId: "evt_example_a", data: { userId: "newbie1", status: "confirmed", registeredAt: ts(joinedOn("2026-10-09") + 3600000) } },
      ],
    },
  });
  const newbie = [{ id: "newbie1", data: { uid: "newbie1", createdAt: ts(joinedOn("2026-10-09")) } }];
  let warns;
  let spy;
  beforeEach(() => {
    warns = [];
    spy = jest.spyOn(console, "warn").mockImplementation((line) => warns.push(JSON.parse(line)));
  });
  afterEach(() => spy.mockRestore());

  function expectSummaryWritten(db) {
    expect(db.commits).toEqual([["opsSummary/latest", "opsSummary/noshow", "siteConfig/sportRank"]]);
  }

  test("報名查詢一直不回：彙總照寫、缺的欄位不寫、只記固定欄位", async () => {
    const db = createFakeDb(seedWith(newbie), { groupGet: hang });
    const result = await run(db, { limits });
    expectSummaryWritten(db);
    expect(db.saved("opsDailyStats", "20261108")).not.toHaveProperty("newcomer");
    expect(db.saved("opsDailyStats", "20261108")).not.toHaveProperty("hostReturn");
    expect(JSON.parse(result.logs[0]).cohortDays).toBe(0);
    expect(warns).toEqual([{ tag: "[opsInsights]", step: "cohorts", code: "timeout" }]);
  });

  test("逾時後才回來的結果不寫入", async () => {
    const db = createFakeDb(seedWith(newbie), { groupGet: () => sleep(200) });
    await run(db, { limits });
    const writes = db.writes.length;
    await sleep(300);
    expect(db.writes.length).toBe(writes);
    expect(db.saved("opsDailyStats", "20261108")).not.toHaveProperty("newcomer");
    expect(db.saved("opsSummary", "latest").periods.d7.insights.newcomer).toBeNull();
    expect(warns).toEqual([{ tag: "[opsInsights]", step: "cohorts", code: "timeout" }]);
  });

  test("參加名單一直不回：參加人數是 null，其他照寫", async () => {
    const db = createFakeDb(seedWith(newbie));
    const original = db.collection.bind(db);
    db.collection = (name) => {
      const api = original(name);
      if (name !== "opsParticipantDays") return api;
      return { ...api, where: () => ({ where: () => ({ get: hang }) }) };
    };
    const result = await run(db, { limits });
    expectSummaryWritten(db);
    expect(db.saved("opsSummary", "latest").periods.all.kpi.joined).toEqual({ cur: null, prev: null });
    expect(JSON.parse(result.logs[0]).reads.participantDays).toBe(0);
    expect(warns).toEqual([{ tag: "[opsInsights]", step: "participants", code: "timeout" }]);
  });

  test("某天查詢失敗後不再取新項目，等進行中的結束才換下一天", async () => {
    const users = ["2026-10-09", "2026-10-08"].flatMap((date, day) => Array.from({ length: 20 }, (_, i) => ({
      id: `m${day}_${i}`, data: { uid: `m${day}_${i}`, createdAt: ts(joinedOn(date)) },
    })));
    let running = 0;
    let peak = 0;
    const started = [];
    const db = createFakeDb(seedWith(users), {
      groupGet: async (uid) => {
        started.push(uid);
        running += 1;
        peak = Math.max(peak, running);
        try {
          if (uid === "m0_0") throw Object.assign(new Error("x"), { code: 9 });
          await sleep(20);
        } finally {
          running -= 1;
        }
      },
    });
    await run(db);
    expect(peak).toBeLessThanOrEqual(8);
    expect(started.filter((uid) => uid.startsWith("m0_"))).toHaveLength(8);
    expect(started.filter((uid) => uid.startsWith("m1_"))).toHaveLength(20);
  });

  test("週一對帳重寫不一致的日子時，兩組欄位仍在", async () => {
    const kept = { newcomer: { matured: 9, first: 8, second: 7 }, hostReturn: { matured: 6, again: 5 } };
    const db = createFakeDb(baseSeed({
      opsDailyStats: [{ id: "20261007", data: { ...kept, events: { held: 9 } } }],
      opsParticipantDays: [{ id: "20261007", data: { events: [] } }],
    }));
    const result = await run(db, { mode: "reconcile" });
    expect(result.mismatches).toContain("2026-10-07");
    expect(db.saved("opsDailyStats", "20261007")).toMatchObject(kept);
    expect(db.saved("opsDailyStats", "20261007").events.held).toBe(0);
  });
});

describe("每晚彙總：起始日前的活動不影響主辦回訪", () => {
  test("和回填同一個結果", async () => {
    const brief = (docId) => ({ eventsBrief: [{ creatorUid: "host_example_early", docId }] });
    const db = createFakeDb(baseSeed({
      opsDailyStats: [{ id: "20260220", data: brief("z") }, { id: "20260301", data: brief("a") }],
    }));
    await run(db, { nowMs: taipeiMs("2026-04-01", 3) });
    expect(db.saved("opsDailyStats", "20260331").hostReturn).toEqual({ matured: 1, again: 0 });
  });
});
