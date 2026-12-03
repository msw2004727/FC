/**
 * cpOutboxRelay cohost：kind=cpCoHostAdded 只發站內信；所有結束狀態清 toUid。
 * 自寫最小 fake Firestore（沿用 cp-outbox-relay.test.js，補 FieldValue.delete 與讀取路徑記錄）。
 */

const {
  COHOST_TITLE,
  KIND_COHOST,
  TO_UID_MAX,
  buildCoHostBody,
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

function validCoHostOutbox(overrides = {}) {
  return {
    kind: KIND_COHOST,
    channels: ["inbox"],
    cid: "cp_abc123",
    toUid: "u1",
    compName: "測試賽",
    status: "pending",
    ...overrides,
  };
}

function validReportOutbox(overrides = {}) {
  return {
    kind: "cpReportFiled",
    audienceRoles: ["admin", "super_admin"],
    channels: ["inbox"],
    cid: "cp_abc123",
    reportId: "r1",
    reason: "fake",
    compName: "測試賽",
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

describe("cpOutboxRelay cohost 純函式", () => {
  test("parseOutbox：cpCoHostAdded 合法（有名稱）", () => {
    expect(parseOutbox(validCoHostOutbox())).toEqual({
      ok: true,
      kind: KIND_COHOST,
      cid: "cp_abc123",
      toUid: "u1",
      compName: "測試賽",
    });
  });

  test("parseOutbox：compName null 合法", () => {
    expect(parseOutbox(validCoHostOutbox({ compName: null }))).toEqual({
      ok: true,
      kind: KIND_COHOST,
      cid: "cp_abc123",
      toUid: "u1",
      compName: null,
    });
  });

  test("parseOutbox：compName 欄位不存在 → null", () => {
    const data = validCoHostOutbox();
    delete data.compName;
    expect(parseOutbox(data)).toEqual({
      ok: true,
      kind: KIND_COHOST,
      cid: "cp_abc123",
      toUid: "u1",
      compName: null,
    });
  });

  test("parseOutbox：cpReportFiled 仍回 kind 與原邏輯", () => {
    expect(parseOutbox(validReportOutbox({ channels: ["inbox", "line"] }))).toMatchObject({
      ok: true,
      kind: "cpReportFiled",
      cid: "cp_abc123",
      reportId: "r1",
      reason: "fake",
      compName: "測試賽",
      wantLine: true,
    });
  });

  test("parseOutbox：channels 不合 → bad_shape", () => {
    for (const channels of [["inbox", "line"], ["line"], [], "inbox", ["inbox", "inbox"]]) {
      expect(parseOutbox(validCoHostOutbox({ channels }))).toEqual({ ok: false, reason: "bad_shape" });
    }
  });

  test("parseOutbox：toUid 不合 → bad_shape", () => {
    expect(parseOutbox(validCoHostOutbox({ toUid: "" }))).toEqual({ ok: false, reason: "bad_shape" });
    expect(parseOutbox(validCoHostOutbox({ toUid: "a".repeat(TO_UID_MAX + 1) }))).toEqual({ ok: false, reason: "bad_shape" });
    expect(parseOutbox(validCoHostOutbox({ toUid: "a/b" }))).toEqual({ ok: false, reason: "bad_shape" });
    expect(parseOutbox(validCoHostOutbox({ toUid: 123 }))).toEqual({ ok: false, reason: "bad_shape" });
  });

  test("parseOutbox：cid 不合 → bad_shape", () => {
    expect(parseOutbox(validCoHostOutbox({ cid: "wrong" }))).toEqual({ ok: false, reason: "bad_shape" });
    expect(parseOutbox(validCoHostOutbox({ cid: "cp_" }))).toEqual({ ok: false, reason: "bad_shape" });
    expect(parseOutbox(validCoHostOutbox({ cid: 123 }))).toEqual({ ok: false, reason: "bad_shape" });
  });

  test("parseOutbox：compName 空白／控制字元／數字 → bad_shape", () => {
    expect(parseOutbox(validCoHostOutbox({ compName: "   " }))).toEqual({ ok: false, reason: "bad_shape" });
    expect(parseOutbox(validCoHostOutbox({ compName: "\u0001\u0002" }))).toEqual({ ok: false, reason: "bad_shape" });
    expect(parseOutbox(validCoHostOutbox({ compName: 123 }))).toEqual({ ok: false, reason: "bad_shape" });
  });

  test("parseOutbox：其他 kind → unknown_kind", () => {
    expect(parseOutbox({ kind: "xxx", toUid: "u1" })).toEqual({ ok: false, reason: "unknown_kind" });
  });

  test("buildCoHostBody：有名稱與 null 文案逐字比對", () => {
    expect(buildCoHostBody("測試賽")).toBe(
      "你已被加入為賽事「測試賽」的共同主辦，可以協助管理這場賽事（不能刪除賽事）。如果不需要，可以到賽事的人員頁自行退出。"
    );
    expect(buildCoHostBody(null)).toBe(
      "你已被加入為一場賽事的共同主辦，可以協助管理這場賽事（不能刪除賽事）。如果不需要，可以到賽事的人員頁自行退出。"
    );
  });
});

describe("cpOutboxRelay cohost handler（假 Firestore）", () => {
  test("合法信：寫 users/u1/inbox/cpo_out1、outbox sent、沒有 toUid", async () => {
    const { db, handler } = loadRelay({
      outbox: validCoHostOutbox(),
      users: { u1: { role: "user" } },
    });
    await handler(eventFor());

    const inbox = db.read(INBOX_PATH);
    expect(inbox).toMatchObject({
      id: "cpo_out1",
      title: COHOST_TITLE,
      body: "你已被加入為賽事「測試賽」的共同主辦，可以協助管理這場賽事（不能刪除賽事）。如果不需要，可以到賽事的人員頁自行退出。",
      type: "system",
      typeName: "系統",
      senderName: "系統",
      fromUid: "system",
      meta: { cid: "cp_abc123", cpOutboxId: "out1" },
    });
    expect(inbox.actionType).toBeNull();
    expect(db.read(OUTBOX_PATH)).toMatchObject({
      status: "sent",
      inboxWritten: 1,
      inboxDuplicate: 0,
    });
    expect(db.read(OUTBOX_PATH)).not.toHaveProperty("toUid");
  });

  test("不碰 LINE：旗標開且 lineNotify.bound true，也沒有 LINE 文件或讀 featureFlags", async () => {
    const { db, handler } = loadRelay({
      outbox: validCoHostOutbox(),
      users: { u1: { role: "user", lineNotify: { bound: true }, lineUserId: "U1" } },
      flags: { cpReportLineEnabled: true },
    });
    await handler(eventFor());

    expect(db.paths("linePushQueue/")).toEqual([]);
    expect(db.paths("cpLineThrottle/")).toEqual([]);
    expect(db.readPaths).not.toContain("siteConfig/featureFlags");
    expect(db.read(OUTBOX_PATH)).toMatchObject({ status: "sent" });
  });

  test("無收件人：status sent、note no_recipient、inboxWritten 0、沒有 toUid", async () => {
    const { db, handler } = loadRelay({
      outbox: validCoHostOutbox(),
      users: {},
    });
    await handler(eventFor());

    expect(db.paths(INBOX_PATH)).toEqual([]);
    expect(db.read(OUTBOX_PATH)).toMatchObject({
      status: "sent",
      note: "no_recipient",
      inboxWritten: 0,
    });
    expect(db.read(OUTBOX_PATH)).not.toHaveProperty("toUid");
  });

  test("重複事件（status 已 sent）：不再寫任何東西", async () => {
    const { db, handler } = loadRelay({
      outbox: validCoHostOutbox({ status: "sent" }),
      users: { u1: { role: "user" } },
    });
    const before = JSON.stringify([...db._store.entries()].sort());
    await handler(eventFor());
    const after = JSON.stringify([...db._store.entries()].sort());
    expect(after).toBe(before);
    expect(db.paths(INBOX_PATH)).toEqual([]);
  });

  test("站內信已存在（ALREADY_EXISTS）：status sent、inboxDuplicate 1、沒有 toUid", async () => {
    const { db, handler } = loadRelay({
      outbox: validCoHostOutbox(),
      users: { u1: { role: "user" } },
      extraSeed: { [INBOX_PATH]: { marker: "already" } },
    });
    await expect(handler(eventFor())).resolves.toBeUndefined();

    expect(db.read(INBOX_PATH)).toEqual({ marker: "already" });
    expect(db.read(OUTBOX_PATH)).toMatchObject({
      status: "sent",
      inboxWritten: 0,
      inboxDuplicate: 1,
    });
    expect(db.read(OUTBOX_PATH)).not.toHaveProperty("toUid");
  });

  test("寫入失敗重試：handler 拋錯、status retrying、attempts 1、toUid 仍在", async () => {
    const { db, handler } = loadRelay({
      outbox: validCoHostOutbox(),
      users: { u1: { role: "user" } },
      faults: {
        write: ({ op, path: itemPath }) => {
          if (op === "create" && itemPath === INBOX_PATH) {
            const err = new Error("inbox down");
            err.code = "unavailable";
            return err;
          }
          return null;
        },
      },
    });
    await expect(handler(eventFor())).rejects.toThrow();

    expect(db.read(OUTBOX_PATH)).toMatchObject({
      status: "retrying",
      attempts: 1,
      lastError: "inbox_partial",
      toUid: "u1",
    });
  });

  test("attempts 已 5 → failed max_attempts、沒有 toUid、沒寫站內信", async () => {
    const { db, handler } = loadRelay({
      outbox: validCoHostOutbox({ status: "retrying", attempts: 5 }),
      users: { u1: { role: "user" } },
    });
    await handler(eventFor());

    expect(db.read(OUTBOX_PATH)).toMatchObject({
      status: "failed",
      failReason: "max_attempts",
    });
    expect(db.read(OUTBOX_PATH)).not.toHaveProperty("toUid");
    expect(db.paths(INBOX_PATH)).toEqual([]);
  });

  test("事件過舊 → failed event_too_old、沒有 toUid", async () => {
    const { db, handler } = loadRelay({
      outbox: validCoHostOutbox(),
      users: { u1: { role: "user" } },
    });
    const staleTime = T0 - 7 * 60 * 60 * 1000;
    await expect(handler(eventFor("out1", staleTime))).resolves.toBeUndefined();

    expect(db.read(OUTBOX_PATH)).toMatchObject({
      status: "failed",
      failReason: "event_too_old",
    });
    expect(db.read(OUTBOX_PATH)).not.toHaveProperty("toUid");
    expect(db.paths(INBOX_PATH)).toEqual([]);
  });

  test("skipped bad_shape → 沒有 toUid", async () => {
    const { db, handler } = loadRelay({
      outbox: validCoHostOutbox({ channels: ["inbox", "line"] }),
      users: { u1: { role: "user" } },
    });
    await handler(eventFor());

    expect(db.read(OUTBOX_PATH)).toMatchObject({
      status: "skipped",
      failReason: "bad_shape",
    });
    expect(db.read(OUTBOX_PATH)).not.toHaveProperty("toUid");
    expect(db.paths(INBOX_PATH)).toEqual([]);
  });

  test("skipped unknown_kind → 沒有 toUid", async () => {
    const { db, handler } = loadRelay({
      outbox: { kind: "xxx", toUid: "u1", status: "pending" },
      users: { u1: { role: "user" } },
    });
    await handler(eventFor());

    expect(db.read(OUTBOX_PATH)).toMatchObject({
      status: "skipped",
      failReason: "unknown_kind",
    });
    expect(db.read(OUTBOX_PATH)).not.toHaveProperty("toUid");
    expect(db.paths(INBOX_PATH)).toEqual([]);
  });

  test("舊 kind 回歸：cpReportFiled 兩位管理員照常寫兩封站內信、status sent", async () => {
    const { db, handler } = loadRelay({
      outbox: validReportOutbox(),
      users: {
        u_admin1: { role: "admin" },
        u_super1: { role: "super_admin" },
      },
    });
    await handler(eventFor());

    const inboxPaths = db.paths("users/").filter((itemPath) => itemPath.includes("/inbox/")).sort();
    expect(inboxPaths).toEqual([
      "users/u_admin1/inbox/cpo_out1",
      "users/u_super1/inbox/cpo_out1",
    ]);
    expect(db.read(OUTBOX_PATH)).toMatchObject({
      status: "sent",
      inboxWritten: 2,
      inboxDuplicate: 0,
    });
    expect(db.read(OUTBOX_PATH)).not.toHaveProperty("toUid");
  });
});
