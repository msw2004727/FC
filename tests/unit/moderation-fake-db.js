"use strict";

// moderation.js 單元測試用的假 Firestore。
// 以 pm-group-fake-db 為基礎，另加 DocRef.create、交易 getAll 路徑記錄與 failNextCreate。

const SV_TS = { __sv: "serverTimestamp" };
const SV_DEL = { __sv: "delete" };
const SV_INC = (n) => ({ __sv: "increment", n: Number(n) || 0 });
const SV_UNION = (...items) => ({ __sv: "arrayUnion", items: items.flat() });
const SV_REMOVE = (...items) => ({ __sv: "arrayRemove", items: items.flat() });

const FieldValue = {
  serverTimestamp: () => SV_TS,
  delete: () => SV_DEL,
  increment: (n) => SV_INC(n),
  arrayUnion: (...items) => SV_UNION(...items),
  arrayRemove: (...items) => SV_REMOVE(...items),
};

function tsFromMillis(ms) {
  return { __ts: ms, toMillis: () => ms, toDate: () => new Date(ms) };
}

const Timestamp = {
  fromMillis: (ms) => tsFromMillis(ms),
  fromDate: (date) => tsFromMillis(date.getTime()),
  now: () => tsFromMillis(Date.now()),
};

function isSentinel(v) {
  return !!v && typeof v === "object" && typeof v.__sv === "string";
}

function isPlain(v) {
  return !!v && typeof v === "object" && !Array.isArray(v)
    && !isSentinel(v) && typeof v.toMillis !== "function" && typeof v.toDate !== "function";
}

function clone(value) {
  if (isSentinel(value)) return value;
  if (Array.isArray(value)) return value.map(clone);
  if (value && typeof value === "object") {
    if (typeof value.toMillis === "function" || typeof value.toDate === "function") return value;
    const out = {};
    Object.keys(value).forEach((k) => { out[k] = clone(value[k]); });
    return out;
  }
  return value;
}

function resolveSentinels(value) {
  if (value === SV_TS) return "SERVER_TS";
  if (value === SV_DEL) return SV_DEL;
  if (Array.isArray(value)) return value.map(resolveSentinels);
  if (isPlain(value)) {
    const out = {};
    Object.keys(value).forEach((k) => { out[k] = resolveSentinels(value[k]); });
    return out;
  }
  return value;
}

function getField(data, field) {
  if (!field) return undefined;
  const parts = String(field).split(".");
  let cur = data;
  for (const part of parts) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = cur[part];
  }
  return cur;
}

function resolveValue(value) {
  if (value === SV_TS) return "SERVER_TS";
  if (value === SV_DEL) return SV_DEL;
  if (Array.isArray(value)) return value.map(resolveValue);
  if (isPlain(value)) {
    const out = {};
    Object.keys(value).forEach((k) => {
      const v = resolveValue(value[k]);
      if (v !== SV_DEL) out[k] = v;
    });
    return out;
  }
  return value;
}

function applySetPatch(target, patch, isMerge) {
  const out = isPlain(target) ? { ...target } : {};
  Object.keys(patch || {}).forEach((key) => {
    const value = patch[key];
    if (value === SV_DEL) {
      delete out[key];
    } else if (isSentinel(value) && value !== SV_TS) {
      // increment／arrayUnion／arrayRemove：key 視為字面欄位名（set 不拆點號），值依現值計算。
      const holder = { v: isMerge ? out[key] : undefined };
      setFieldPath(holder, "v", value);
      out[key] = holder.v;
    } else if (isMerge && isPlain(value) && isPlain(out[key])) {
      out[key] = applySetPatch(out[key], value, true);
    } else {
      out[key] = resolveValue(value);
    }
  });
  return out;
}

function setFieldPath(data, field, value) {
  const parts = String(field).split(".");
  let cur = data;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i];
    if (!isPlain(cur[key])) cur[key] = {};
    cur = cur[key];
  }
  const last = parts[parts.length - 1];
  if (value === SV_DEL) {
    delete cur[last];
  } else if (isSentinel(value) && value.__sv === "increment") {
    cur[last] = Number(cur[last] || 0) + value.n;
  } else if (isSentinel(value) && value.__sv === "arrayUnion") {
    const arr = Array.isArray(cur[last]) ? cur[last].slice() : [];
    value.items.forEach((item) => { if (!arr.some((x) => JSON.stringify(x) === JSON.stringify(item))) arr.push(resolveValue(item)); });
    cur[last] = arr;
  } else if (isSentinel(value) && value.__sv === "arrayRemove") {
    const arr = Array.isArray(cur[last]) ? cur[last].slice() : [];
    cur[last] = arr.filter((x) => !value.items.some((item) => JSON.stringify(x) === JSON.stringify(resolveValue(item))));
  } else if (value === SV_TS) {
    cur[last] = "SERVER_TS";
  } else if (isPlain(value)) {
    const base = isPlain(cur[last]) ? cur[last] : {};
    cur[last] = applySetPatch(base, value, true);
  } else {
    cur[last] = resolveValue(value);
  }
  return data;
}

function applyUpdateData(target, patch) {
  let out = isPlain(target) ? { ...target } : {};
  Object.keys(patch || {}).forEach((key) => {
    out = setFieldPath(out, key, patch[key]);
  });
  return out;
}

function compareValue(a, b) {
  const av = isSentinel(a) ? a : (a && typeof a.toMillis === "function" ? a.toMillis() : a);
  const bv = isSentinel(b) ? b : (b && typeof b.toMillis === "function" ? b.toMillis() : b);
  if (av === bv) return 0;
  if (av === undefined || av === null) return -1;
  if (bv === undefined || bv === null) return 1;
  if (typeof av === "number" && typeof bv === "number") return av - bv;
  return String(av).localeCompare(String(bv));
}

function matchFilter(data, filter) {
  const value = getField(data, filter.field);
  const target = filter.value;
  // 同真 Firestore：欄位不存在的文件不會被任何 where 條件命中。
  if (value === undefined) return false;
  switch (filter.op) {
    case "==": return compareValue(value, target) === 0;
    case ">=": return compareValue(value, target) >= 0;
    case "<=": return compareValue(value, target) <= 0;
    case ">": return compareValue(value, target) > 0;
    case "<": return compareValue(value, target) < 0;
    case "array-contains": return Array.isArray(value) && value.some((item) => compareValue(item, target) === 0);
    case "in": return Array.isArray(target) && target.some((item) => compareValue(value, item) === 0);
    default: return false;
  }
}

function grpcError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

class FakeDb {
  constructor(seed = {}) {
    this.store = new Map();
    Object.keys(seed || {}).forEach((path) => this.store.set(path, clone(seed[path])));
    this.stats = {
      transactions: 0,
      attempts: 0,
      commits: 0,
      getAll: 0,
      get: 0,
      outside: 0,
      txGets: 0,
      txSets: 0,
      txUpdates: 0,
      txDeletes: 0,
      txCreates: 0,
    };
    // 測試需要時指定快照的 createTime（路徑 → {seconds, nanoseconds}）。
    this.createTimes = new Map();
    this.getAllCalls = [];
    this.outsideGetAllCalls = [];
    this.failCommits = 0;
    this.beforeCommit = null;
    this.failCreatePrefix = null;
    this._txQueue = Promise.resolve();
  }

  collection(name) {
    return new CollRef(this, name);
  }

  doc(path) {
    return new DocRef(this, path);
  }

  data(path) {
    return this.store.has(path) ? clone(this.store.get(path)) : undefined;
  }

  async getAll(...refs) {
    this.outsideGetAllCalls.push(refs.map((ref) => ref.path));
    return refs.map((ref) => snapshot(this, ref.path));
  }

  paths(prefix) {
    return [...this.store.keys()].filter((p) => p.startsWith(prefix));
  }

  failNextCreate(pathPrefix) {
    this.failCreatePrefix = typeof pathPrefix === "string" ? pathPrefix : "";
  }

  async recursiveDelete(ref) {
    const prefix = ref.path;
    for (const path of [...this.store.keys()]) {
      if (path === prefix || path.startsWith(`${prefix}/`)) this.store.delete(path);
    }
  }

  async _query(query) {
    const prefix = `${query.path}/`;
    const paths = [...this.store.keys()].filter((p) => {
      if (!p.startsWith(prefix)) return false;
      const rest = p.slice(prefix.length);
      return rest.length > 0 && !rest.includes("/");
    });
    let docs = paths.map((path) => {
      const data = clone(this.store.get(path) || {});
      return {
        id: path.split("/").pop(),
        ref: new DocRef(this, path),
        exists: true,
        data: () => clone(data),
      };
    });
    for (const filter of query.filters) {
      docs = docs.filter((doc) => matchFilter(doc.data(), filter));
    }
    if (query.orders.length) {
      docs.sort((a, b) => {
        for (const order of query.orders) {
          const cmp = compareValue(getField(a.data(), order.field), getField(b.data(), order.field));
          if (cmp !== 0) return order.direction === "desc" ? -cmp : cmp;
        }
        return a.id.localeCompare(b.id);
      });
    }
    if (query.afterId) {
      const index = docs.findIndex((doc) => doc.id === query.afterId);
      if (index < 0) {
        docs = [];
      } else {
        docs = docs.slice(index + 1);
      }
    }
    if (Number.isInteger(query.limitN) && query.limitN >= 0) docs = docs.slice(0, query.limitN);
    return { docs, size: docs.length, empty: docs.length === 0 };
  }

  async runTransaction(fn) {
    this.stats.transactions += 1;
    const prev = this._txQueue;
    let release;
    this._txQueue = new Promise((resolve) => { release = resolve; });
    await prev;
    try {
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        this.stats.attempts += 1;
        const tx = new FakeTx(this);
        const result = await fn(tx);
        if (this.failCommits > 0) {
          this.failCommits -= 1;
          continue;
        }
        if (this.beforeCommit) await this.beforeCommit(tx);
        tx.commit();
        this.stats.commits += 1;
        return result;
      }
      throw grpcError(10, "ABORTED");
    } finally {
      release();
    }
  }
}

class CollRef {
  constructor(db, path) {
    this.db = db;
    this.path = path;
  }

  doc(id) {
    return new DocRef(this.db, `${this.path}/${id}`);
  }

  collection(name) {
    return new CollRef(this.db, `${this.path}/${name}`);
  }

  where(field, op, value) {
    return new Query(this.db, this.path, [{ field, op, value }], [], null);
  }

  orderBy(field, direction = "asc") {
    return new Query(this.db, this.path, [], [{ field, direction }], null);
  }

  limit(n) {
    return new Query(this.db, this.path, [], [], n);
  }

  async get() {
    return this.db._query(new Query(this.db, this.path, [], [], null));
  }
}

class Query {
  constructor(db, path, filters, orders, limitN, afterId = null) {
    this.db = db;
    this.path = path;
    this.filters = filters;
    this.orders = orders;
    this.limitN = limitN;
    this.afterId = afterId;
  }

  where(field, op, value) {
    return new Query(
      this.db,
      this.path,
      [...this.filters, { field, op, value }],
      this.orders,
      this.limitN,
      this.afterId,
    );
  }

  orderBy(field, direction = "asc") {
    return new Query(
      this.db,
      this.path,
      this.filters,
      [...this.orders, { field, direction }],
      this.limitN,
      this.afterId,
    );
  }

  limit(n) {
    return new Query(this.db, this.path, this.filters, this.orders, n, this.afterId);
  }

  startAfter(snapshot) {
    return new Query(
      this.db,
      this.path,
      this.filters,
      this.orders,
      this.limitN,
      snapshot && snapshot.id ? snapshot.id : null,
    );
  }

  async get() {
    return this.db._query(this);
  }
}

function snapshot(db, path) {
  const exists = db.store.has(path);
  const data = exists ? clone(db.store.get(path)) : undefined;
  const createTime = exists ? db.createTimes.get(path) : undefined;
  return { exists, id: path.split("/").pop(), ref: new DocRef(db, path), createTime, data: () => clone(data) };
}

class DocRef {
  constructor(db, path) {
    this.db = db;
    this.path = path;
    this.id = path.split("/").pop();
  }

  collection(name) {
    return new CollRef(this.db, `${this.path}/${name}`);
  }

  async get() {
    this.db.stats.outside += 1;
    return snapshot(this.db, this.path);
  }

  async set(data, opts) {
    this.db.stats.outside += 1;
    const current = this.db.store.get(this.path);
    const next = opts && opts.merge ? applySetPatch(current || {}, data, true) : applySetPatch({}, data, false);
    this.db.store.set(this.path, next);
  }

  async create(data) {
    this.db.stats.outside += 1;
    if (this.db.failCreatePrefix !== null) {
      const prefix = this.db.failCreatePrefix;
      if (!prefix || this.path.startsWith(prefix)) {
        this.db.failCreatePrefix = null;
        throw new Error(`create failed: ${this.path}`);
      }
    }
    if (this.db.store.has(this.path)) {
      throw grpcError(6, `ALREADY_EXISTS ${this.path}`);
    }
    const next = applySetPatch({}, data, false);
    this.db.store.set(this.path, next);
  }

  async update(data) {
    this.db.stats.outside += 1;
    const current = this.db.store.get(this.path);
    if (!current) throw grpcError(5, "NOT_FOUND");
    this.db.store.set(this.path, applyUpdateData(current, data));
  }
}

class FakeTx {
  constructor(db) {
    this.db = db;
    this.ops = [];
  }

  async getAll(...refs) {
    this.db.stats.getAll += 1;
    this.db.getAllCalls.push(refs.map((ref) => ref.path));
    return refs.map((ref) => snapshot(this.db, ref.path));
  }

  async get(refOrQuery) {
    this.db.stats.get += 1;
    this.db.stats.txGets += 1;
    if (refOrQuery instanceof Query) return this.db._query(refOrQuery);
    return snapshot(this.db, refOrQuery.path);
  }

  set(ref, data, opts) {
    this.db.stats.txSets += 1;
    this.ops.push({ kind: opts && opts.merge ? "merge" : "set", path: ref.path, data: clone(data) });
    return this;
  }

  create(ref, data) {
    this.db.stats.txCreates += 1;
    this.ops.push({ kind: "create", path: ref.path, data: clone(data) });
    return this;
  }

  update(ref, data) {
    this.db.stats.txUpdates += 1;
    this.ops.push({ kind: "update", path: ref.path, data: clone(data) });
    return this;
  }

  delete(ref) {
    this.db.stats.txDeletes += 1;
    this.ops.push({ kind: "delete", path: ref.path });
    return this;
  }

  commit() {
    // 先檢查，再一起套用，模擬交易原子性。
    this.ops.forEach((op) => {
      if (op.kind === "create" && this.db.store.has(op.path)) throw grpcError(6, `ALREADY_EXISTS ${op.path}`);
      if (op.kind === "update" && !this.db.store.has(op.path)) throw grpcError(5, `NOT_FOUND ${op.path}`);
    });
    this.ops.forEach((op) => {
      const current = this.db.store.get(op.path);
      if (op.kind === "delete") {
        this.db.store.delete(op.path);
      } else if (op.kind === "set" || op.kind === "create") {
        this.db.store.set(op.path, applySetPatch({}, op.data, false));
      } else if (op.kind === "merge") {
        this.db.store.set(op.path, applySetPatch(current || {}, op.data, true));
      } else if (op.kind === "update") {
        this.db.store.set(op.path, applyUpdateData(current || {}, op.data));
      }
    });
  }
}

class FakeHttpsError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

module.exports = { FakeDb, FieldValue, Timestamp, FakeHttpsError };
