"use strict";

// socialAction 單元測試用的最小假 Firestore：只支援 social-graph.js 用到的 API，
// 並記錄交易內 getAll／get 次數與交易外呼叫次數（build-spec B.10 第 2 點往返守門）。

const SV_TS = { __sv: "serverTimestamp" };
const SV_DEL = { __sv: "delete" };

const FieldValue = {
  serverTimestamp: () => SV_TS,
  delete: () => SV_DEL,
};

const Timestamp = {
  fromMillis: (ms) => ({ __ts: ms, toMillis: () => ms }),
};

function clone(value) {
  if (value === SV_TS || value === SV_DEL) return value;
  if (Array.isArray(value)) return value.map(clone);
  if (value && typeof value === "object") {
    if (typeof value.toMillis === "function") return value;
    const out = {};
    Object.keys(value).forEach((k) => { out[k] = clone(value[k]); });
    return out;
  }
  return value;
}

function resolveSentinels(value) {
  if (value === SV_TS) return "SERVER_TS";
  if (Array.isArray(value)) return value.map(resolveSentinels);
  if (value && typeof value === "object" && typeof value.toMillis !== "function") {
    const out = {};
    Object.keys(value).forEach((k) => {
      if (value[k] !== SV_DEL) out[k] = resolveSentinels(value[k]);
    });
    return out;
  }
  return value;
}

function isPlain(v) {
  return v && typeof v === "object" && !Array.isArray(v) && typeof v.toMillis !== "function" && v !== SV_TS && v !== SV_DEL;
}

function deepMerge(target, patch) {
  const out = isPlain(target) ? { ...target } : {};
  Object.keys(patch).forEach((k) => {
    const v = patch[k];
    if (v === SV_DEL) delete out[k];
    else if (isPlain(v)) out[k] = deepMerge(out[k], v);
    else out[k] = resolveSentinels(v);
  });
  return out;
}

function grpcError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

class FakeDb {
  constructor(seed = {}) {
    this.store = new Map();
    Object.keys(seed).forEach((p) => this.store.set(p, clone(seed[p])));
    this.stats = { transactions: 0, attempts: 0, getAll: 0, get: 0, outside: 0, commits: 0 };
    this.failCommits = 0; // 模擬交易衝突：前 N 次 commit 丟 ABORTED，SDK 會重跑
    this.beforeCommit = null;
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

  paths(prefix) {
    return [...this.store.keys()].filter((p) => p.startsWith(prefix));
  }

  async runTransaction(fn) {
    this.stats.transactions += 1;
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
      return result;
    }
    throw grpcError(10, "ABORTED");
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

  async set() {
    this.db.stats.outside += 1;
  }

  async update() {
    this.db.stats.outside += 1;
  }
}

function snapshot(db, path) {
  const exists = db.store.has(path);
  const data = exists ? clone(db.store.get(path)) : undefined;
  return { exists, id: path.split("/").pop(), data: () => clone(data) };
}

class FakeTx {
  constructor(db) {
    this.db = db;
    this.ops = [];
  }

  async getAll(...refs) {
    this.db.stats.getAll += 1;
    return refs.map((ref) => snapshot(this.db, ref.path));
  }

  async get(ref) {
    this.db.stats.get += 1;
    return snapshot(this.db, ref.path);
  }

  set(ref, data, opts) {
    this.ops.push({ kind: opts && opts.merge ? "merge" : "set", path: ref.path, data: clone(data) });
    return this;
  }

  create(ref, data) {
    this.ops.push({ kind: "create", path: ref.path, data: clone(data) });
    return this;
  }

  update(ref, data) {
    this.ops.push({ kind: "update", path: ref.path, data: clone(data) });
    return this;
  }

  delete(ref) {
    this.ops.push({ kind: "delete", path: ref.path });
    return this;
  }

  commit() {
    // 原子性：先全部檢查，再一起套用。
    this.ops.forEach((op) => {
      if (op.kind === "create" && this.db.store.has(op.path)) throw grpcError(6, "ALREADY_EXISTS " + op.path);
      if (op.kind === "update" && !this.db.store.has(op.path)) throw grpcError(5, "NOT_FOUND " + op.path);
    });
    this.ops.forEach((op) => {
      const cur = this.db.store.get(op.path);
      if (op.kind === "set" || op.kind === "create") this.db.store.set(op.path, resolveSentinels(op.data));
      else if (op.kind === "delete") this.db.store.delete(op.path);
      else this.db.store.set(op.path, deepMerge(cur, op.data));
    });
    this.db.stats.commits += 1;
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
