/**
 * cpOutboxRelay：kind=cpEntryWithdrawn（組別刪除／退回籌備）、cpRosterNeedsFix（名單需調整）只發站內信；
 * 與 cpCoHostAdded 同路徑，僅標題／內文不同（定稿 5.7、8.4；U6、U7）。自寫最小 fake Firestore（沿用 bulk 測試）。
 */

const {
  KIND_NEEDS_FIX,
  KIND_WITHDRAWN,
  NEEDS_FIX_TITLE,
  WITHDRAWN_TITLE,
  TO_UID_MAX,
  buildNeedsFixBody,
  buildWithdrawnBody,
  createCpOutboxRelayHandler,
  parseOutbox,
} = require("../../functions/cp-outbox-relay");

const T0 = Date.UTC(2026, 10, 15, 2, 0, 0); // 2026-11-15 10:00 Taipei

const DELETE_SENTINEL = { __fieldDelete: true };

const FieldValue = {
  serverTimestamp() { return "__ts__"; },
  delete() { return DELETE_SENTINEL; },
};

function isDeleteValue(value) {
  return value === DELETE_SENTINEL || (value && value.__fieldDelete === true);
}

function createFakeDb({ seed = {}, faults } = {}) {
  const store = new Map();
  const readPaths = [];
  for (const [itemPath, data] of Object.entries(seed)) {
    store.set(itemPath, JSON.parse(JSON.stringify(data)));
  }

  function maybeFault(op, itemPath) {
    if (faults && typeof faults.write === "function") {
      const err = faults.write({ op, path: itemPath });
      if (err) throw err;
    }
  }

  function applyUpdate(itemPath, data) {
    maybeFault("update", itemPath);
    const existing = store.get(itemPath);
    if (!existing) {
      const err = new Error("Not found");
      err.code = 5;
      throw err;
    }
    const next = { ...existing };
    for (const [key, value] of Object.entries(data)) {
      if (isDeleteValue(value)) {
        delete next[key];
      } else {
        next[key] = JSON.parse(JSON.stringify(value));
      }
    }
    store.set(itemPath, next);
  }

  function applySet(itemPath, data, opts) {
    maybeFault("set", itemPath);
    if (opts && opts.merge) {
      const existing = store.get(itemPath) || {};
      const next = { ...existing };
      for (const [key, value] of Object.entries(data)) {
        if (isDeleteValue(value)) {
          delete next[key];
        } else {
          next[key] = JSON.parse(JSON.stringify(value));
        }
      }
      store.set(itemPath, next);
    } else {
      const next = {};
      for (const [key, value] of Object.entries(data)) {
        if (!isDeleteValue(value)) next[key] = JSON.parse(JSON.stringify(value));
      }
      store.set(itemPath, next);
    }
  }

  function makeCollection(name) {
    return {
      doc(id) { return makeDocRef(`${name}/${id}`); },
      where(field, op, values) {
        return {
          limit(n) {
            return {
              async get() {
                readPaths.push(`${name}?where(${field},${op})`);
                const docs = [];
                const prefix = `${name}/`;
                for (const [itemPath, data] of store) {
                  if (!itemPath.startsWith(prefix)) continue;
                  const rest = itemPath.slice(prefix.length);
                  if (rest.includes("/")) continue;
                  let match = false;
                  if (op === "in" && Array.isArray(values)) match = values.includes(data[field]);
                  else if (op === "==") match = data[field] === values;
                  if (match) {
                    docs.push({
                      id: rest,
                      data() { return { ...store.get(itemPath) }; },
                    });
                  }
                }
                return { docs: docs.slice(0, n) };
              },
            };
          },
        };
      },
    };
  }

  function makeDocRef(itemPath) {
    return {
      id: itemPath.split("/").pop(),
      path: itemPath,
      async get() {
        readPaths.push(itemPath);
        const exists = store.has(itemPath);
        return {
          exists,
          id: itemPath.split("/").pop(),
          data() { return exists ? { ...store.get(itemPath) } : undefined; },
        };
      },
      async create(data) {
        maybeFault("create", itemPath);
        if (store.has(itemPath)) {
          const err = new Error("Document already exists");
          err.code = 6;
          throw err;
        }
        store.set(itemPath, JSON.parse(JSON.stringify(data)));
      },
      async set(data, opts) { applySet(itemPath, data, opts); },
      async update(data) { applyUpdate(itemPath, data); },
      collection(name) {
        return makeCollection(`${itemPath}/${name}`);
      },
    };
  }

  return {
    collection(name) { return makeCollection(name); },
    async runTransaction(fn) {
      const tx = {
        async get(ref) { return ref.get(); },
        update(ref, data) { applyUpdate(ref.path, data); },
        set(ref, data, opts) { applySet(ref.path, data, opts); },
        delete(ref) { store.delete(ref.path); },
      };
      return await fn(tx);
    },
    _store: store,
    readPaths,
    paths(prefix) { return [...store.keys()].filter((k) => k.startsWith(prefix)); },
    read(itemPath) { return store.get(itemPath); },
    has(itemPath) { return store.has(itemPath); },
    setRaw(itemPath, data) { store.set(itemPath, JSON.parse(JSON.stringify(data))); },
    getRaw(itemPath) { return store.get(itemPath); },
  };
}

function getLineRecipientUidFromUserDoc(found, fallbackUid) {
  const data = found?.data || {};
  if (typeof data.lineUserId === "string" && data.lineUserId) return data.lineUserId;
  if (typeof data.uid === "string" && data.uid) return data.uid;
  if (typeof found?.docId === "string" && found.docId) return found.docId;
  return fallbackUid;
}

function makeLogger() {
  return {
    logs: [], warns: [], errors: [],
    log(...args) { this.logs.push(args); },
    warn(...args) { this.warns.push(args); },
    error(...args) { this.errors.push(args); },
  };
}

function validWithdrawn(overrides = {}) {
  return {
    kind: KIND_WITHDRAWN,
    channels: ["inbox"],
    cid: "cp_abc123",
    toUid: "u1",
    cause: "divisionRemoved",
    compName: "測試賽",
    entryName: "甲隊",
    divisionName: "U12",
    status: "pending",
    ...overrides,
  };
}

function validNeedsFix(overrides = {}) {
  return {
    kind: KIND_NEEDS_FIX,
    channels: ["inbox"],
    cid: "cp_abc123",
    toUid: "u1",
    compName: "測試賽",
    entryName: "甲隊",
    divisionName: "U12",
    status: "pending",
    ...overrides,
  };
}

function loadRelay(options = {}) {
  const outboxId = options.outboxId || "out1";
  const users = options.users || {};
  const seed = {};
  for (const [uid, data] of Object.entries(users)) seed[`users/${uid}`] = data;
  if (options.outbox !== undefined) {
    seed[`cpOutbox/${outboxId}`] = options.outbox;
  }
  if (options.flags !== undefined) seed["siteConfig/featureFlags"] = options.flags;
  if (options.extraSeed) {
    Object.assign(seed, options.extraSeed);
  }
  const db = createFakeDb({ seed, faults: options.faults });
  const logger = makeLogger();
  const handler = createCpOutboxRelayHandler({
    db,
    getCpDb: () => db,
    FieldValue,
    logger,
    getLineRecipientUidFromUserDoc,
    now: options.now || (() => T0),
  });
  return { db, handler, logger };
}

function eventFor(outId = "out1", timeMs = T0) {
  return { params: { outId }, time: new Date(timeMs).toISOString() };
}

const INBOX_PATH = "users/u1/inbox/cpo_out1";
const OUTBOX_PATH = "cpOutbox/out1";

const BAD = { ok: false, reason: "bad_shape" };

describe("cpOutboxRelay withdrawn／needsFix 純函式（U6、U7）", () => {
  test("parseOutbox：cpEntryWithdrawn 合法（兩種 cause）", () => {
    expect(parseOutbox(validWithdrawn())).toEqual({
      ok: true, kind: KIND_WITHDRAWN, cid: "cp_abc123", toUid: "u1", cause: "divisionRemoved",
      compName: "測試賽", entryName: "甲隊", divisionName: "U12",
    });
    expect(parseOutbox(validWithdrawn({ cause: "unpublished" })).cause).toBe("unpublished");
  });

  test("parseOutbox：cpEntryWithdrawn cause 不合法或缺 → bad_shape", () => {
    expect(parseOutbox(validWithdrawn({ cause: "rulesTightened" }))).toEqual(BAD);
    expect(parseOutbox(validWithdrawn({ cause: undefined }))).toEqual(BAD);
    expect(parseOutbox(validWithdrawn({ cause: "x" }))).toEqual(BAD);
  });

  test("parseOutbox：cpRosterNeedsFix 合法，且不帶 cause", () => {
    const r = parseOutbox(validNeedsFix());
    expect(r).toEqual({
      ok: true, kind: KIND_NEEDS_FIX, cid: "cp_abc123", toUid: "u1",
      compName: "測試賽", entryName: "甲隊", divisionName: "U12",
    });
    expect(r).not.toHaveProperty("cause");
  });

  test("parseOutbox：兩個 kind 名稱皆 null 或缺欄位合法", () => {
    const w = validWithdrawn({ compName: null, entryName: null, divisionName: null });
    expect(parseOutbox(w)).toMatchObject({ ok: true, compName: null, entryName: null, divisionName: null });
    const n = validNeedsFix();
    delete n.compName; delete n.entryName; delete n.divisionName;
    expect(parseOutbox(n)).toMatchObject({ ok: true, compName: null, entryName: null, divisionName: null });
  });

  test("parseOutbox：channels 含 line 或不是只有 inbox → bad_shape", () => {
    for (const make of [validWithdrawn, validNeedsFix]) {
      expect(parseOutbox(make({ channels: ["inbox", "line"] }))).toEqual(BAD);
      expect(parseOutbox(make({ channels: ["line"] }))).toEqual(BAD);
      expect(parseOutbox(make({ channels: [] }))).toEqual(BAD);
    }
  });

  test("parseOutbox：cid／toUid／名稱形狀錯 → bad_shape", () => {
    for (const make of [validWithdrawn, validNeedsFix]) {
      expect(parseOutbox(make({ cid: "wrong" }))).toEqual(BAD);
      expect(parseOutbox(make({ toUid: "a/b" }))).toEqual(BAD);
      expect(parseOutbox(make({ toUid: "a".repeat(TO_UID_MAX + 1) }))).toEqual(BAD);
      expect(parseOutbox(make({ divisionName: 5 }))).toEqual(BAD);
      expect(parseOutbox(make({ entryName: "   " }))).toEqual(BAD);
    }
  });

  test("parseOutbox：超長名稱截成 60 字（不拒絕）", () => {
    const r = parseOutbox(validNeedsFix({ entryName: "隊".repeat(80) }));
    expect(r.ok).toBe(true);
    expect(Array.from(r.entryName)).toHaveLength(60);
  });

  test("buildWithdrawnBody：刪組與退回籌備文案，名稱為 null 時降級", () => {
    expect(buildWithdrawnBody({ cause: "divisionRemoved", compName: "測試賽", entryName: "甲隊", divisionName: "U12" })).toBe(
      "賽事「測試賽」的「U12」組別已由主辦刪除，你報名的「甲隊」已自動退件，名單一併清除。線下已繳的費用請直接與主辦聯繫。"
    );
    expect(buildWithdrawnBody({ cause: "unpublished", compName: "測試賽", entryName: "甲隊", divisionName: null })).toBe(
      "賽事「測試賽」已由主辦退回籌備，你報名的「甲隊」已自動退件，名單一併清除。主辦再次發布後可以重新報名；線下已繳的費用請直接與主辦聯繫。"
    );
    expect(buildWithdrawnBody({ cause: "divisionRemoved", compName: null, entryName: null, divisionName: null })).toBe(
      "賽事「一場賽事」的「一個組別」組別已由主辦刪除，你報名的「你的隊伍」已自動退件，名單一併清除。線下已繳的費用請直接與主辦聯繫。"
    );
    expect(buildWithdrawnBody({ cause: "unpublished", compName: null, entryName: null, divisionName: null })).toBe(
      "賽事「一場賽事」已由主辦退回籌備，你報名的「你的隊伍」已自動退件，名單一併清除。主辦再次發布後可以重新報名；線下已繳的費用請直接與主辦聯繫。"
    );
  });

  test("buildNeedsFixBody：文案與降級", () => {
    expect(buildNeedsFixBody({ compName: "測試賽", entryName: "甲隊", divisionName: "U12" })).toBe(
      "賽事「測試賽」調整了「U12」的名單規則，「甲隊」的名單需要調整後重新確認，請到賽事頁查看。"
    );
    expect(buildNeedsFixBody({ compName: null, entryName: null, divisionName: null })).toBe(
      "賽事「一場賽事」調整了「一個組別」的名單規則，「你的隊伍」的名單需要調整後重新確認，請到賽事頁查看。"
    );
  });
});

describe("cpOutboxRelay withdrawn／needsFix handler（假 Firestore）", () => {
  test("cpEntryWithdrawn：寫站內信（標題與內文）、outbox sent、沒有 toUid、不碰 LINE 與 featureFlags", async () => {
    const { db, handler } = loadRelay({
      outbox: validWithdrawn(),
      users: { u1: { role: "user", lineNotify: { bound: true }, lineUserId: "U1" } },
      flags: { cpReportLineEnabled: true },
    });
    await handler(eventFor());
    expect(db.read(INBOX_PATH)).toMatchObject({
      id: "cpo_out1",
      title: WITHDRAWN_TITLE,
      body: buildWithdrawnBody({ cause: "divisionRemoved", compName: "測試賽", entryName: "甲隊", divisionName: "U12" }),
      type: "system",
      fromUid: "system",
      meta: { cid: "cp_abc123", cpOutboxId: "out1" },
    });
    expect(db.read(OUTBOX_PATH)).toMatchObject({ status: "sent", inboxWritten: 1 });
    expect(db.read(OUTBOX_PATH)).not.toHaveProperty("toUid");
    expect(db.paths("linePushQueue/")).toEqual([]);
    expect(db.paths("cpLineThrottle/")).toEqual([]);
    expect(db.readPaths).not.toContain("siteConfig/featureFlags");
  });

  test("cpRosterNeedsFix：寫站內信（標題與內文）、不碰 LINE", async () => {
    const { db, handler } = loadRelay({
      outbox: validNeedsFix(),
      users: { u1: { role: "user", lineNotify: { bound: true }, lineUserId: "U1" } },
      flags: { cpReportLineEnabled: true },
    });
    await handler(eventFor());
    expect(db.read(INBOX_PATH)).toMatchObject({
      title: NEEDS_FIX_TITLE,
      body: buildNeedsFixBody({ compName: "測試賽", entryName: "甲隊", divisionName: "U12" }),
    });
    expect(db.read(OUTBOX_PATH)).toMatchObject({ status: "sent" });
    expect(db.paths("linePushQueue/")).toEqual([]);
    expect(db.readPaths).not.toContain("siteConfig/featureFlags");
  });

  test("重送事件不會重複寫站內信（ALREADY_EXISTS 或已 sent 皆冪等）", async () => {
    const { db, handler } = loadRelay({ outbox: validNeedsFix(), users: { u1: { role: "user" } } });
    await handler(eventFor());
    await handler(eventFor());
    expect(db.paths("users/u1/inbox/")).toEqual([INBOX_PATH]);
    expect(db.read(OUTBOX_PATH)).toMatchObject({ status: "sent" });
  });

  test("cause 不合法的 cpEntryWithdrawn：不寫站內信（parse 失敗略過）", async () => {
    const { db, handler } = loadRelay({
      outbox: validWithdrawn({ cause: "bogus" }),
      users: { u1: { role: "user" } },
    });
    await handler(eventFor());
    expect(db.paths("users/u1/inbox/")).toEqual([]);
  });
});
