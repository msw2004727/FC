"use strict";

const {
  runUsageRollup,
  checkUsageStall,
  createUsageRollupExports,
} = require("../../functions/usage-rollup");

// 台北今天 2025-03-15 → 昨天（asOf）2025-03-14
const NOW = Date.parse("2025-03-15T10:00:00+08:00");
const AS_OF = "2025-03-14";

const Timestamp = { fromMillis: (ms) => ({ __ms: ms }) };
const FieldValue = { serverTimestamp: () => ({ __serverTs: true }) };
const quiet = { error: () => {} };

function makeFakeDb() {
  const store = new Map();
  const sets = [];
  const creates = [];
  const writes = [];
  let failSet = null;

  function snap(path) {
    if (!store.has(path)) {
      return { exists: false, id: path.split("/").pop(), data: () => undefined };
    }
    return { exists: true, id: path.split("/").pop(), data: () => store.get(path) };
  }

  function docRef(path) {
    return {
      id: path.split("/").pop(),
      async get() {
        return snap(path);
      },
      async set(data, opts) {
        const err = failSet && failSet(path);
        if (err) throw err;
        const merged =
          opts && opts.merge && store.has(path)
            ? Object.assign({}, store.get(path), data)
            : data;
        store.set(path, merged);
        writes.push(path);
        sets.push({ path, data: merged, merge: !!(opts && opts.merge) });
      },
      async create(data) {
        if (store.has(path)) {
          const e = new Error("already exists");
          e.code = 6;
          throw e;
        }
        store.set(path, data);
        writes.push(path);
        creates.push({ path, data });
      },
      collection(name) {
        return colRef(`${path}/${name}`);
      },
    };
  }

  function colRef(path, filters = [], lim = null) {
    return {
      doc(id) {
        return docRef(`${path}/${id}`);
      },
      where(field, op, value) {
        if (op !== "==") throw new Error(`fake 不支援 ${op}`);
        return colRef(path, filters.concat([{ field, value }]), lim);
      },
      limit(n) {
        return colRef(path, filters, n);
      },
      async get() {
        const prefix = `${path}/`;
        let rows = [];
        for (const [k, v] of store.entries()) {
          if (!k.startsWith(prefix)) continue;
          const rest = k.slice(prefix.length);
          if (rest.includes("/")) continue;
          if (!filters.every((f) => v[f.field] === f.value)) continue;
          rows.push({ id: rest, data: v });
        }
        if (lim != null) rows = rows.slice(0, lim);
        return { docs: rows.map((r) => ({ id: r.id, exists: true, data: () => r.data })) };
      },
    };
  }

  return {
    _store: store,
    _sets: sets,
    _creates: creates,
    _writes: writes,
    _setFail(fn) {
      failSet = fn;
    },
    collection(name) {
      return colRef(name);
    },
    async getAll(...refs) {
      return Promise.all(refs.map((r) => r.get()));
    },
  };
}

function put(db, path, data) {
  db._store.set(path, data);
}

function get(db, path) {
  return db._store.get(path);
}

// 每日文件的寫入日期，依時間順序（有分片用 set，沒有分片用 create）
function dailyWrites(db) {
  return db._writes.filter((k) => k.startsWith("usageDaily/")).map((k) => k.slice("usageDaily/".length));
}

function dailyDoc(date, totals = {}) {
  return {
    date,
    s: totals.s || {},
    t: totals.t || {},
    staff: totals.staff || {},
    expiresAt: null,
    computedAt: null,
  };
}

function stripTimes(db) {
  const out = {};
  for (const [k, v] of db._store.entries()) {
    out[k] = JSON.parse(
      JSON.stringify(v, (key, val) => (key === "computedAt" ? undefined : val))
    );
  }
  return out;
}

describe("runUsageRollup", () => {
  test("同一天重跑兩次，寫入內容除時間外相同", async () => {
    const db = makeFakeDb();
    put(db, "usageShards/2025-03-13_0", {
      date: "2025-03-13",
      expiresAt: null,
      s: { web: { guest: { dev_day: 5 } } },
      t: { ac_click: 6, _batches: 3 },
      staff: {},
    });
    const args = {
      db,
      FieldValue,
      Timestamp,
      nowMs: NOW,
      startDate: "2025-03-12",
      logger: quiet,
    };
    await runUsageRollup(args);
    const first = stripTimes(db);
    await runUsageRollup(args);
    const second = stripTimes(db);

    expect(second).toEqual(first);
    expect(get(db, "usageWindows/7d").series).toHaveLength(7);
    expect(get(db, "usageHealth/latest").lastDate).toBe(AS_OF);
  });

  test("停 5 天補齊且由舊到新寫入", async () => {
    const db = makeFakeDb();
    put(db, "usageHealth/latest", { lastDate: "2025-03-09" });
    await runUsageRollup({
      db,
      FieldValue,
      Timestamp,
      nowMs: NOW,
      startDate: "2025-03-01",
      logger: quiet,
    });

    const dailySets = dailyWrites(db);
    expect(dailySets).toEqual([
      "2025-03-10",
      "2025-03-11",
      "2025-03-12",
      "2025-03-13",
      "2025-03-14",
    ]);

    const d = get(db, "usageDaily/2025-03-10");
    expect(d).toMatchObject({ date: "2025-03-10", s: {}, t: {}, staff: {} });
    expect(d.missing).toBeUndefined();

    const windowPaths = db._sets
      .filter((s) => s.path.startsWith("usageWindows/"))
      .map((s) => s.path);
    expect(windowPaths).toEqual([
      "usageWindows/7d",
      "usageWindows/28d",
      "usageWindows/90d",
    ]);
    expect(get(db, "usageHealth/latest").lastDate).toBe(AS_OF);
  });

  test("停 40 天：前 10 天寫 missing、後 30 天有資料", async () => {
    const db = makeFakeDb();
    put(db, "usageHealth/latest", { lastDate: "2025-02-02" });
    await runUsageRollup({
      db,
      FieldValue,
      Timestamp,
      nowMs: NOW,
      startDate: "2025-01-01",
      logger: quiet,
    });

    const missingPaths = db._creates
      .map((c) => c.path.slice("usageDaily/".length))
      .filter((p) => get(db, `usageDaily/${p}`).missing);
    expect(missingPaths).toEqual([
      "2025-02-03",
      "2025-02-04",
      "2025-02-05",
      "2025-02-06",
      "2025-02-07",
      "2025-02-08",
      "2025-02-09",
      "2025-02-10",
      "2025-02-11",
      "2025-02-12",
    ]);

    const dailySets = dailyWrites(db).filter((d) => d >= "2025-02-13");
    expect(dailySets).toHaveLength(30);
    expect(dailySets[0]).toBe("2025-02-13");
    expect(dailySets[29]).toBe("2025-03-14");

    const missingDoc = get(db, "usageDaily/2025-02-03");
    expect(missingDoc.missing).toBe(true);
    expect(missingDoc.s).toBeUndefined();
    expect(missingDoc.expiresAt).toEqual(
      Timestamp.fromMillis(Date.parse("2025-02-03T00:00:00+08:00") + 400 * 86400000)
    );

    const normal = get(db, "usageDaily/2025-03-14");
    expect(normal).toMatchObject({ date: "2025-03-14", s: {}, t: {}, staff: {} });
    expect(normal.missing).toBeUndefined();
  });

  test("missing 那幾天已有每日資料時完全不覆蓋", async () => {
    const db = makeFakeDb();
    put(db, "usageHealth/latest", { lastDate: "2025-02-02" });
    const existing = {
      date: "2025-02-05",
      s: { web: { guest: { dev_day: 9 } } },
      t: {},
      staff: {},
      computedAt: "old",
    };
    put(db, "usageDaily/2025-02-05", existing);

    await runUsageRollup({
      db,
      FieldValue,
      Timestamp,
      nowMs: NOW,
      startDate: "2025-01-01",
      logger: quiet,
    });

    expect(get(db, "usageDaily/2025-02-05")).toBe(existing);
    expect(db._sets.filter((s) => s.path === "usageDaily/2025-02-05")).toHaveLength(0);
    expect(db._creates.map((c) => c.path)).not.toContain("usageDaily/2025-02-05");
  });

  test("30 天內分片全都不在時，已算好的每日資料不被全 0 蓋掉；有分片時照樣重算覆寫", async () => {
    const db = makeFakeDb();
    put(db, "usageHealth/latest", { lastDate: "2025-03-12" });
    const kept = dailyDoc("2025-03-13", { t: { _batches: 9 } });
    put(db, "usageDaily/2025-03-13", kept);
    put(db, "usageDaily/2025-03-14", dailyDoc("2025-03-14", { t: { _batches: 1 } }));
    put(db, "usageShards/2025-03-14_3", { date: "2025-03-14", t: { _batches: 7 } });
    await runUsageRollup({ db, FieldValue, Timestamp, nowMs: NOW, startDate: "2025-03-01", logger: quiet });
    expect(get(db, "usageDaily/2025-03-13")).toBe(kept);
    expect(get(db, "usageDaily/2025-03-14").t).toEqual({ _batches: 7 });
    expect(get(db, "usageWindows/7d").cur.t._batches).toBe(16);
  });

  test("寫區間失敗：lastDate 不變、錯誤原樣丟出、重跑補回", async () => {
    const db = makeFakeDb();
    put(db, "usageHealth/latest", { lastDate: "2025-03-10" });
    const boom = Object.assign(new Error("boom"), { code: "boom" });
    db._setFail((p) => (p === "usageWindows/28d" ? boom : null));

    await expect(
      runUsageRollup({
        db,
        FieldValue,
        Timestamp,
        nowMs: NOW,
        startDate: "2025-03-01",
        logger: quiet,
      })
    ).rejects.toBe(boom);
    expect(get(db, "usageHealth/latest").lastDate).toBe("2025-03-10");

    db._setFail(null);
    await runUsageRollup({
      db,
      FieldValue,
      Timestamp,
      nowMs: NOW,
      startDate: "2025-03-01",
      logger: quiet,
    });
    expect(get(db, "usageHealth/latest").lastDate).toBe(AS_OF);
    expect(get(db, "usageDaily/2025-03-14")).toBeDefined();
    expect(get(db, "usageWindows/28d").days).toBe(28);
  });

  test("startDate 空時只寫 lastRunAt", async () => {
    const db = makeFakeDb();
    await runUsageRollup({
      db,
      FieldValue,
      Timestamp,
      nowMs: NOW,
      startDate: "",
      logger: quiet,
    });
    expect(db._sets).toHaveLength(1);
    expect(db._sets[0]).toMatchObject({ path: "usageHealth/latest", merge: true });
    expect(Object.keys(db._sets[0].data)).toEqual(["lastRunAt"]);
    expect(db._creates).toHaveLength(0);
  });

  test("昨天早於起始日時不寫彙總", async () => {
    const db = makeFakeDb();
    await runUsageRollup({
      db,
      FieldValue,
      Timestamp,
      nowMs: NOW,
      startDate: "2025-03-15",
      logger: quiet,
    });
    expect(db._sets).toHaveLength(1);
    expect(db._sets[0].path).toBe("usageHealth/latest");
  });

  test("先合計再遮罩，staff 只在 28d、不在 prev 與 series", async () => {
    const db = makeFakeDb();
    put(db, "usageShards/2025-03-14_0", {
      date: "2025-03-14",
      expiresAt: null,
      s: { web: { guest: { dev_day: 3 }, member: { dev_day: 3 } } },
      t: { ac_click: 2, _batches: 1 },
      staff: { admin_act: 5 },
    });
    await runUsageRollup({
      db,
      FieldValue,
      Timestamp,
      nowMs: NOW,
      startDate: "2025-03-14",
      logger: quiet,
    });

    const daily = get(db, "usageDaily/2025-03-14");
    expect(daily.s.web.guest.dev_day).toBe(3);
    expect(daily.s.web.member.dev_day).toBe(3);

    const w7 = get(db, "usageWindows/7d");
    const w28 = get(db, "usageWindows/28d");
    const w90 = get(db, "usageWindows/90d");

    expect(w28.cur.s.web).toEqual({ guest: { dev_day: -1 }, member: { dev_day: -1 } });
    expect(w28.cur.p.web).toEqual({ dev_day: 6 });
    expect(w28.cur.all).toEqual({ dev_day: 6 });
    expect(w28.staff).toEqual({ admin_act: 5 });
    expect(w28.cur.staff).toBeUndefined();
    expect(w28.prev.staff).toBeUndefined();
    expect(w7.staff).toBeUndefined();
    expect(w90.staff).toBeUndefined();

    expect(w7.series).toHaveLength(7);
    expect(w28.series).toHaveLength(28);
    expect(w90.series).toHaveLength(90);
    expect(w28.series[0]).toEqual({ d: "2025-02-15", m: null });
    const last = w28.series[27];
    expect(last.d).toBe("2025-03-14");
    expect(Object.keys(last.m)).toHaveLength(12);
    expect(last.m.dev_day).toBe(6);
    expect(last.staff).toBeUndefined();
  });

  test("前期與本期不重疊、missing 不計天數、系列長度與 null 佔位", async () => {
    const db = makeFakeDb();
    put(db, "usageHealth/latest", { lastDate: AS_OF });
    put(db, "usageDaily/2025-03-07", dailyDoc("2025-03-07", {
      s: { web: { guest: { dev_day: 5 } } },
      t: { _batches: 8 },
    }));
    for (const d of [
      "2025-03-08",
      "2025-03-09",
      "2025-03-10",
      "2025-03-11",
      "2025-03-12",
      "2025-03-14",
    ]) {
      put(db, `usageDaily/${d}`, dailyDoc(d, { t: { _batches: 4 } }));
    }
    put(db, "usageDaily/2025-03-13", {
      date: "2025-03-13",
      missing: true,
      expiresAt: null,
      computedAt: null,
    });

    await runUsageRollup({
      db,
      FieldValue,
      Timestamp,
      nowMs: NOW,
      startDate: "2025-03-01",
      logger: quiet,
    });

    const w7 = get(db, "usageWindows/7d");
    expect(w7.curDays).toBe(6);
    expect(w7.prevDays).toBe(1);
    expect(w7.cur.all.dev_day).toBeUndefined();
    expect(w7.prev.all.dev_day).toBe(5);
    expect(w7.series).toHaveLength(7);
    expect(w7.series.find((x) => x.d === "2025-03-13").m).toBeNull();
    expect(w7.series.find((x) => x.d === "2025-03-08").m).not.toBeNull();

    const w28 = get(db, "usageWindows/28d");
    expect(w28.curDays).toBe(7);
    expect(w28.prevDays).toBe(0);
    expect(w28.series).toHaveLength(28);
    expect(w28.series[0]).toEqual({ d: "2025-02-15", m: null });

    const w90 = get(db, "usageWindows/90d");
    expect(w90.curDays).toBe(7);
    expect(w90.prevDays).toBe(0);
    expect(w90.series).toHaveLength(90);
    expect(w90.series[0]).toEqual({ d: "2024-12-15", m: null });
  });

  test("資料警示：只發給 super_admin，同日重跑不重複", async () => {
    const db = makeFakeDb();
    put(db, "usageHealth/latest", { lastDate: AS_OF });
    put(db, "usageDaily/2025-03-14", dailyDoc("2025-03-14", { t: { _batches: 0 } }));
    put(db, "users/u1", { role: "super_admin" });
    put(db, "users/u2", { role: "super_admin" });
    put(db, "users/u3", { role: "member" });

    const args = {
      db,
      FieldValue,
      Timestamp,
      nowMs: NOW,
      startDate: "2025-03-01",
      logger: quiet,
    };
    await runUsageRollup(args);
    await runUsageRollup(args);

    const alertPaths = [...db._store.keys()]
      .filter((k) => k.includes("/inbox/"))
      .sort();
    expect(alertPaths).toEqual([
      "users/u1/inbox/usage_alert_2025-03-15",
      "users/u2/inbox/usage_alert_2025-03-15",
    ]);
    expect(db._creates.filter((c) => c.path.includes("/inbox/"))).toHaveLength(2);

    const msg = get(db, "users/u1/inbox/usage_alert_2025-03-15");
    expect(msg.title).toBe("使用統計異常");
    expect(msg.body).toBe("昨天收到 0 包");
    expect(msg.id).toBe("usage_alert_2025-03-15");
    expect(msg.ref).toBe("messages/usage_alert_2025-03-15");
    expect(msg.type).toBe("system");
    expect(msg.typeName).toBe("系統");
    expect(msg.senderName).toBe("系統");
    expect(msg.fromUid).toBe("system");
    expect(msg.createdAt).toEqual(FieldValue.serverTimestamp());
  });
});

describe("checkUsageStall", () => {
  test("真的寄出：落後 3 天只寄給總管、同日重跑只一則；沒有健康文件不寄；彙總停跑只說一句", async () => {
    const run = async (health, times = 1) => {
      const db = makeFakeDb();
      if (health) put(db, "usageHealth/latest", health);
      put(db, "users/boss", { role: "super_admin" });
      put(db, "users/admin1", { role: "admin" });
      for (let i = 0; i < times; i += 1) {
        await checkUsageStall({ db, FieldValue, nowMs: NOW, startDate: "2025-03-01", logger: quiet });
      }
      return db._creates;
    };
    const lagging = await run({ lastRunAt: NOW - 3600000, lastDate: "2025-03-11" }, 2);
    expect(lagging.map((c) => c.path)).toEqual(["users/boss/inbox/usage_alert_2025-03-15"]);
    expect(lagging[0].data.body).toBe("每日彙總有執行但沒有成功，最後成功日期 2025-03-11");
    expect(await run(null)).toEqual([]);
    const stopped = await run({ lastRunAt: NOW - 5 * 86400000, lastDate: "2025-03-09" });
    expect(stopped.map((c) => c.data.body)).toEqual(["每日彙總超過 48 小時沒有執行"]);
  });

  test("讀取丟錯也正常返回", async () => {
    const db = {
      collection() {
        return {
          doc() {
            return {
              async get() {
                throw Object.assign(new Error("boom"), { code: "boom" });
              },
            };
          },
        };
      },
    };
    await expect(
      checkUsageStall({
        db,
        FieldValue,
        nowMs: NOW,
        startDate: "2025-03-01",
        timeoutMs: 50,
        logger: quiet,
      })
    ).resolves.toBeUndefined();
  });

  test("永不回應時於 timeoutMs 返回", async () => {
    const db = {
      collection() {
        return {
          doc() {
            return {
              get() {
                return new Promise(() => {});
              },
            };
          },
        };
      },
    };
    const t0 = Date.now();
    await checkUsageStall({
      db,
      FieldValue,
      nowMs: NOW,
      startDate: "2025-03-01",
      timeoutMs: 30,
      logger: quiet,
    });
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});

describe("createUsageRollupExports", () => {
  test("以指定排程註冊 usageRollup", () => {
    const calls = [];
    const onSchedule = (opts, handler) => {
      calls.push({ opts, handler });
      return "fn";
    };
    const res = createUsageRollupExports({
      db: {},
      FieldValue,
      Timestamp,
      onSchedule,
    });
    expect(res.usageRollup).toBe("fn");
    expect(calls).toHaveLength(1);
    expect(calls[0].opts).toMatchObject({
      region: "asia-east1",
      timeZone: "Asia/Taipei",
      memory: "512MiB",
      timeoutSeconds: 300,
      maxInstances: 1,
      retryCount: 0,
      schedule: "20 3 * * *",
    });
  });
});
