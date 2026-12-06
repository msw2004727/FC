/**
 * cpOutboxRelay bulk：kind=cpBulkRosterAdded 只發站內信；與 cpCoHostAdded 同路徑，僅標題／內文不同。
 * 自寫最小 fake Firestore（沿用 cp-outbox-relay-cohost.test.js）。
 */

const {
  BULK_TITLE,
  COHOST_TITLE,
  KIND_BULK,
  KIND_COHOST,
  TO_UID_MAX,
  buildBulkBody,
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

function validBulkOutbox(overrides = {}) {
  return {
    kind: KIND_BULK,
    channels: ["inbox"],
    cid: "cp_abc123",
    toUid: "u1",
    compName: "測試賽",
    entryName: "A組",
    status: "pending",
    ...overrides,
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

describe("cpOutboxRelay bulk 純函式", () => {
  test("parseOutbox：cpBulkRosterAdded 合法（compName、entryName 皆有）", () => {
    expect(parseOutbox(validBulkOutbox())).toEqual({
      ok: true,
      kind: KIND_BULK,
      cid: "cp_abc123",
      toUid: "u1",
      compName: "測試賽",
      entryName: "A組",
    });
  });

  test("parseOutbox：compName 與 entryName 皆 null 合法", () => {
    expect(parseOutbox(validBulkOutbox({ compName: null, entryName: null }))).toEqual({
      ok: true,
      kind: KIND_BULK,
      cid: "cp_abc123",
      toUid: "u1",
      compName: null,
      entryName: null,
    });
  });

  test("parseOutbox：compName 與 entryName 缺欄位 → null", () => {
    const data = validBulkOutbox();
    delete data.compName;
    delete data.entryName;
    expect(parseOutbox(data)).toEqual({
      ok: true,
      kind: KIND_BULK,
      cid: "cp_abc123",
      toUid: "u1",
      compName: null,
      entryName: null,
    });
  });

  test("parseOutbox：channels 含 line → bad_shape", () => {
    expect(parseOutbox(validBulkOutbox({ channels: ["inbox", "line"] }))).toEqual({ ok: false, reason: "bad_shape" });
    expect(parseOutbox(validBulkOutbox({ channels: ["line"] }))).toEqual({ ok: false, reason: "bad_shape" });
  });

  test("parseOutbox：channels 空或型別錯 → bad_shape", () => {
    expect(parseOutbox(validBulkOutbox({ channels: [] }))).toEqual({ ok: false, reason: "bad_shape" });
    expect(parseOutbox(validBulkOutbox({ channels: "inbox" }))).toEqual({ ok: false, reason: "bad_shape" });
  });

  test("parseOutbox：toUid 含 / → bad_shape", () => {
    expect(parseOutbox(validBulkOutbox({ toUid: "a/b" }))).toEqual({ ok: false, reason: "bad_shape" });
  });

  test("parseOutbox：toUid 超長 → bad_shape", () => {
    expect(parseOutbox(validBulkOutbox({ toUid: "a".repeat(TO_UID_MAX + 1) }))).toEqual({ ok: false, reason: "bad_shape" });
  });

  test("parseOutbox：cid 形狀錯 → bad_shape", () => {
    expect(parseOutbox(validBulkOutbox({ cid: "wrong" }))).toEqual({ ok: false, reason: "bad_shape" });
    expect(parseOutbox(validBulkOutbox({ cid: "cp_" }))).toEqual({ ok: false, reason: "bad_shape" });
    expect(parseOutbox(validBulkOutbox({ cid: 123 }))).toEqual({ ok: false, reason: "bad_shape" });
  });

  test("parseOutbox：compName 非字串（數字）→ bad_shape", () => {
    expect(parseOutbox(validBulkOutbox({ compName: 123 }))).toEqual({ ok: false, reason: "bad_shape" });
  });

  test("parseOutbox：compName 只有空白 → bad_shape", () => {
    expect(parseOutbox(validBulkOutbox({ compName: "   " }))).toEqual({ ok: false, reason: "bad_shape" });
  });

  test("parseOutbox：entryName 只有空白 → bad_shape", () => {
    expect(parseOutbox(validBulkOutbox({ entryName: "   " }))).toEqual({ ok: false, reason: "bad_shape" });
  });

  test("buildBulkBody：四種組合完整字串", () => {
    expect(buildBulkBody("測試賽", "A組")).toBe(
      "你已被代表加入賽事「測試賽」的「A組」名單。如果不想參加，可以到賽事頁自行退出。"
    );
    expect(buildBulkBody("測試賽", null)).toBe(
      "你已被代表加入賽事「測試賽」的名單。如果不想參加，可以到賽事頁自行退出。"
    );
    expect(buildBulkBody(null, "A組")).toBe(
      "你已被代表加入一場賽事的「A組」名單。如果不想參加，可以到賽事頁自行退出。"
    );
    expect(buildBulkBody(null, null)).toBe(
      "你已被代表加入一場賽事的名單。如果不想參加，可以到賽事頁自行退出。"
    );
  });
});

describe("cpOutboxRelay bulk handler（假 Firestore）", () => {
  test("合法信：寫 users/u1/inbox/cpo_out1（BULK_TITLE + buildBulkBody）、outbox sent、沒有 toUid", async () => {
    const { db, handler } = loadRelay({
      outbox: validBulkOutbox(),
      users: { u1: { role: "user" } },
    });
    await handler(eventFor());

    const inbox = db.read(INBOX_PATH);
    expect(inbox).toMatchObject({
      id: "cpo_out1",
      title: BULK_TITLE,
      body: "你已被代表加入賽事「測試賽」的「A組」名單。如果不想參加，可以到賽事頁自行退出。",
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
      outbox: validBulkOutbox(),
      users: { u1: { role: "user", lineNotify: { bound: true }, lineUserId: "U1" } },
      flags: { cpReportLineEnabled: true },
    });
    await handler(eventFor());

    expect(db.paths("linePushQueue/")).toEqual([]);
    expect(db.paths("cpLineThrottle/")).toEqual([]);
    expect(db.readPaths).not.toContain("siteConfig/featureFlags");
    expect(db.read(OUTBOX_PATH)).toMatchObject({ status: "sent" });
    expect(db.read(OUTBOX_PATH)).not.toHaveProperty("toUid");
  });

  test("無收件人：status sent、note no_recipient、inboxWritten 0、沒有 toUid", async () => {
    const { db, handler } = loadRelay({
      outbox: validBulkOutbox(),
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

  test("站內信已存在（ALREADY_EXISTS）：仍標 sent、inboxDuplicate 1、沒有 toUid", async () => {
    const { db, handler } = loadRelay({
      outbox: validBulkOutbox(),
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

  test("站內信寫入失敗（非 ALREADY_EXISTS）：status retrying 且 handler 拋錯、toUid 仍在", async () => {
    const { db, handler } = loadRelay({
      outbox: validBulkOutbox(),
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
    // 重試中不是結束狀態，不寫 expireAt（顧問 §3.1263）
    expect(db.read(OUTBOX_PATH).expireAt).toBeUndefined();
  });

  test("既有 kind 不受影響：cpCoHostAdded 仍用 COHOST_TITLE", async () => {
    const { db, handler } = loadRelay({
      outbox: validCoHostOutbox(),
      users: { u1: { role: "user" } },
    });
    await handler(eventFor());

    expect(db.read(INBOX_PATH)).toMatchObject({
      title: COHOST_TITLE,
      body: "你已被加入為賽事「測試賽」的協辦人，可以協助管理這場賽事（不能刪除賽事）。如果不需要，可以到賽事的人員頁自行退出。",
    });
    expect(db.read(OUTBOX_PATH)).toMatchObject({ status: "sent" });
    expect(db.read(OUTBOX_PATH)).not.toHaveProperty("toUid");
  });
});
