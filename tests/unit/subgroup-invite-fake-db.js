"use strict";

/**
 * subgroupInvite 單元測試專用的記憶體版 Firestore。
 * 獨立重寫，不依賴 team-callable-fake-db.js。
 *
 * 支援：
 *   - db.collection(path) / .doc(id?)（不給 id 產生 20 字英數自動 ID）
 *   - doc.collection(name) / ref.id / ref.path / ref.get()
 *   - collection.where(field, '==', v).limit(n).get()
 *   - db.runTransaction(cb, opts?)：樂觀並發（讀版本、commit 比對、衝突重跑）、
 *     readOnly 交易禁止寫入、tx.get/tx.getAll/tx.create/tx.set/tx.update
 *   - 讀必須在寫之前（先寫後讀 → throw Error）
 *
 * 統計：
 *   - state.queries：每次 query.get() 累加
 *   - state.writes ：每次寫入 push {op, path, data}
 *
 * 深拷貝：凡有 toMillis 函式者視為 Timestamp 原樣保留（不 JSON 序列化）；
 * FieldValue.serverTimestamp() 回固定哨兵 "SERVER_TS"。
 */

const { Timestamp } = require(require.resolve("firebase-admin/firestore", { paths: [require("path").join(__dirname, "..", "..", "functions")] }));

const SERVER_TS = "SERVER_TS";
const FieldValue = { serverTimestamp: () => SERVER_TS };

class FakeFirestoreError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

class FakeHttpsError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

function isTimestampValue(v) {
  return v !== null && typeof v === "object" && typeof v.toMillis === "function";
}

function deepClone(v) {
  if (v === undefined || v === null) return v;
  if (typeof v !== "object") return v;
  if (isTimestampValue(v)) return v;
  if (Array.isArray(v)) return v.map(deepClone);
  const out = {};
  for (const key of Object.keys(v)) out[key] = deepClone(v[key]);
  return out;
}

const ID_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
function generateDocId() {
  let s = "";
  for (let i = 0; i < 20; i += 1) s += ID_CHARS[Math.floor(Math.random() * ID_CHARS.length)];
  return s;
}

function buildOperationLogPayload({ operator, type, typeName, content }) {
  return { time: "01/01 00:00", operator, type, typeName, content, createdAt: SERVER_TS };
}

const MAX_TX_ATTEMPTS = 6; // 初始 1 次 + 重試 5 次（合計最多 6 次，超過丟 ABORTED）

function createFakeFirestore(seed = {}) {
  const store = new Map();
  for (const [path, data] of Object.entries(seed)) store.set(path, deepClone(data));

  const versions = new Map();
  let versionCounter = 0;
  for (const path of store.keys()) {
    versionCounter += 1;
    versions.set(path, versionCounter);
  }
  const bump = (path) => {
    versionCounter += 1;
    versions.set(path, versionCounter);
    return versionCounter;
  };
  const getVersion = (path) => (versions.has(path) ? versions.get(path) : 0);

  const state = { queries: 0, writes: [] };

  function snapshot(path) {
    const exists = store.has(path);
    return {
      id: path.split("/").pop(),
      exists,
      ref: docRef(path),
      data: () => (exists ? deepClone(store.get(path)) : undefined),
    };
  }

  function listIds(collectionPath) {
    const prefix = `${collectionPath}/`;
    return [...store.keys()]
      .filter((key) => key.startsWith(prefix) && !key.slice(prefix.length).includes("/"))
      .map((key) => key.slice(prefix.length))
      .sort();
  }

  function makeQuery(collectionPath, spec) {
    const next = (patch) => makeQuery(collectionPath, { ...spec, ...patch });
    return {
      _isQuery: true,
      where: (field, op, value) => next({ filters: [...(spec.filters || []), { field, op, value }] }),
      limit: (n) => next({ limit: n }),
      get: async () => {
        state.queries += 1;
        let ids = listIds(collectionPath);
        for (const filter of spec.filters || []) {
          ids = ids.filter((id) => {
            const doc = store.get(`${collectionPath}/${id}`) || {};
            const fieldValue = doc[filter.field];
            if (filter.op === "==") return fieldValue === filter.value;
            return false;
          });
        }
        if (spec.limit) ids = ids.slice(0, spec.limit);
        const docs = ids.map((id) => snapshot(`${collectionPath}/${id}`));
        return { docs, empty: docs.length === 0, size: docs.length };
      },
    };
  }

  function collectionRef(collectionPath) {
    const base = makeQuery(collectionPath, { filters: [] });
    return {
      path: collectionPath,
      doc: (id) => docRef(`${collectionPath}/${id === undefined ? generateDocId() : id}`),
      where: base.where,
      limit: base.limit,
      get: base.get,
    };
  }

  function docRef(path) {
    return {
      id: path.split("/").pop(),
      path,
      _isDocRef: true,
      get: async () => snapshot(path),
      collection: (name) => collectionRef(`${path}/${name}`),
      set: async (data, options) => {
        if (options?.merge) store.set(path, { ...(store.get(path) || {}), ...deepClone(data) });
        else store.set(path, deepClone(data));
        bump(path);
        state.writes.push({ op: "set", path, data: deepClone(data) });
      },
      update: async (data) => {
        if (!store.has(path)) throw new FakeFirestoreError(5, `NOT_FOUND ${path}`);
        store.set(path, { ...(store.get(path) || {}), ...deepClone(data) });
        bump(path);
        state.writes.push({ op: "update", path, data: deepClone(data) });
      },
    };
  }

  async function runTransaction(callback, opts = {}) {
    const readOnly = !!opts.readOnly;
    for (let attempt = 1; attempt <= MAX_TX_ATTEMPTS; attempt += 1) {
      const reads = new Map();
      const ops = [];
      let wrote = false;

      const tx = {
        get: async (target) => {
          await Promise.resolve();
          if (wrote) throw new Error("transaction reads must come before writes");
          const result = await target.get();
          if (result && Array.isArray(result.docs)) {
            for (const doc of result.docs) {
              if (doc && doc.ref) reads.set(doc.ref.path, getVersion(doc.ref.path));
            }
          } else if (result && result.ref) {
            reads.set(result.ref.path, getVersion(result.ref.path));
          }
          await Promise.resolve();
          return result;
        },
        getAll: async (...refs) => {
          await Promise.resolve();
          if (wrote) throw new Error("transaction reads must come before writes");
          const snaps = [];
          for (const ref of refs) {
            const snap = await ref.get();
            snaps.push(snap);
            reads.set(ref.path, getVersion(ref.path));
          }
          await Promise.resolve();
          return snaps;
        },
        create: (ref, data) => {
          if (readOnly) throw new Error("readOnly transaction cannot write");
          wrote = true;
          if (store.has(ref.path)) throw new FakeFirestoreError(6, `ALREADY_EXISTS ${ref.path}`);
          ops.push({ type: "create", path: ref.path, data });
        },
        set: (ref, data, options) => {
          if (readOnly) throw new Error("readOnly transaction cannot write");
          wrote = true;
          ops.push({ type: "set", path: ref.path, data, merge: !!options?.merge });
        },
        update: (ref, data) => {
          if (readOnly) throw new Error("readOnly transaction cannot write");
          wrote = true;
          if (!store.has(ref.path)) throw new FakeFirestoreError(5, `NOT_FOUND ${ref.path}`);
          ops.push({ type: "update", path: ref.path, data });
        },
      };

      const result = await callback(tx);

      let conflict = false;
      for (const [p, ver] of reads) {
        if (getVersion(p) !== ver) { conflict = true; break; }
      }
      if (conflict) {
        if (attempt >= MAX_TX_ATTEMPTS) throw new FakeFirestoreError(10, "ABORTED");
        continue;
      }

      // 原子提交：讀版本比對與套用寫入在同一個同步區段。
      for (const op of ops) {
        if (op.type === "create") {
          store.set(op.path, deepClone(op.data));
        } else if (op.type === "set") {
          if (op.merge) store.set(op.path, { ...(store.get(op.path) || {}), ...deepClone(op.data) });
          else store.set(op.path, deepClone(op.data));
        } else if (op.type === "update") {
          store.set(op.path, { ...(store.get(op.path) || {}), ...deepClone(op.data) });
        }
        bump(op.path);
        state.writes.push({ op: op.type, path: op.path, data: deepClone(op.data) });
      }
      return result;
    }
    throw new FakeFirestoreError(10, "ABORTED");
  }

  const db = {
    collection: (name) => collectionRef(name),
    runTransaction,
  };

  return {
    db,
    state,
    get: (path) => deepClone(store.get(path)),
    has: (path) => store.has(path),
    set: (path, data) => {
      store.set(path, deepClone(data));
      bump(path);
    },
  };
}

module.exports = {
  FieldValue,
  FakeFirestoreError,
  FakeHttpsError,
  SERVER_TS,
  Timestamp,
  buildOperationLogPayload,
  createFakeFirestore,
};
