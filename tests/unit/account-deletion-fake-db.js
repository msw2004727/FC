"use strict";

/**
 * 共用假 Firestore。
 * 以完整文件路徑為鍵的 Map 儲存文件，支援本卡與後續刪除卡需要的查詢、批次與交易。
 */

const DELETE_FIELD = Symbol("delete-field");

const FieldValue = Object.freeze({
  delete: () => ({ __fakeFieldValue: "delete" }),
  arrayUnion: (...values) => ({ __fakeFieldValue: "arrayUnion", values }),
  arrayRemove: (...values) => ({ __fakeFieldValue: "arrayRemove", values }),
  increment: (n) => ({ __fakeFieldValue: "increment", n }),
  serverTimestamp: () => ({ __fakeFieldValue: "serverTimestamp" }),
});

const FieldPath = Object.freeze({
  documentId: () => ({ __fakeFieldPath: "documentId" }),
});

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value)) {
      out[key] = clone(value[key]);
    }
    return out;
  }
  return value;
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === "object") {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
      if (!deepEqual(a[key], b[key])) return false;
    }
    return true;
  }
  return false;
}

function normalizePath(path) {
  return String(path)
    .split("/")
    .filter((segment) => segment.length > 0)
    .join("/");
}

function splitSegments(path) {
  const normalized = normalizePath(path);
  return normalized ? normalized.split("/") : [];
}

function lastSegment(path) {
  const segments = splitSegments(path);
  return segments.length > 0 ? segments[segments.length - 1] : "";
}

function getByDotPath(data, field) {
  if (typeof field !== "string") return undefined;
  const parts = field.split(".");
  let current = data;
  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== "object") {
      return undefined;
    }
    current = current[part];
  }
  return current;
}

function isDocIdField(field) {
  return Boolean(field && field.__fakeFieldPath === "documentId");
}

function makeFakeError(code, message) {
  const error = new Error(message || "fake firestore error");
  error.code = code;
  return error;
}

function resolveValue(existing, value) {
  if (value && typeof value === "object" && value.__fakeFieldValue) {
    switch (value.__fakeFieldValue) {
      case "delete":
        return DELETE_FIELD;
      case "serverTimestamp":
        return 0;
      case "increment": {
        const base = typeof existing === "number" ? existing : 0;
        const n = typeof value.n === "number" ? value.n : 0;
        return base + n;
      }
      case "arrayUnion": {
        const result = Array.isArray(existing) ? clone(existing) : [];
        const values = Array.isArray(value.values) ? value.values : [];
        for (const item of values) {
          if (!result.some((current) => deepEqual(current, item))) {
            result.push(clone(item));
          }
        }
        return result;
      }
      case "arrayRemove": {
        const result = Array.isArray(existing) ? clone(existing) : [];
        const values = Array.isArray(value.values) ? value.values : [];
        return result.filter(
          (current) => !values.some((item) => deepEqual(current, item))
        );
      }
      default:
        return clone(value);
    }
  }

  if (Array.isArray(value)) {
    return value.map((item) => {
      const resolved = resolveValue(undefined, item);
      return resolved === DELETE_FIELD ? null : resolved;
    });
  }

  if (value && typeof value === "object") {
    const existingObject =
      existing && typeof existing === "object" && !Array.isArray(existing)
        ? existing
        : {};
    const out = {};
    for (const key of Object.keys(value)) {
      const resolved = resolveValue(existingObject[key], value[key]);
      if (resolved !== DELETE_FIELD) {
        out[key] = resolved;
      }
    }
    return out;
  }

  return value;
}

function createFakeFirestore(initial) {
  const docs = new Map();
  const stats = { reads: 0, writes: 0 };
  const failures = new Map();
  let autoIdCounter = 0;

  const source = initial && typeof initial === "object" ? initial : {};
  for (const rawPath of Object.keys(source)) {
    const path = normalizePath(rawPath);
    docs.set(path, clone(source[rawPath] || {}));
  }

  function nextAutoId() {
    autoIdCounter += 1;
    return `auto_${autoIdCounter}`;
  }

  function maybeFail(methodName) {
    if (failures.has(methodName)) {
      const code = failures.get(methodName);
      failures.delete(methodName);
      throw makeFakeError(code, "injected failure");
    }
  }

  function applySet(path, data, options) {
    const existing = docs.get(path);
    const merge = Boolean(options && options.merge);
    const target = merge && existing ? clone(existing) : {};
    const input = data && typeof data === "object" ? data : {};

    for (const key of Object.keys(input)) {
      const resolved = resolveValue(target[key], input[key]);
      if (resolved === DELETE_FIELD) {
        delete target[key];
      } else {
        target[key] = resolved;
      }
    }

    docs.set(path, clone(target));
  }

  function applyUpdate(path, data) {
    if (!docs.has(path)) {
      throw makeFakeError(5, "document not found");
    }

    const target = clone(docs.get(path));
    const input = data && typeof data === "object" ? data : {};

    for (const key of Object.keys(input)) {
      const resolved = resolveValue(target[key], input[key]);
      if (resolved === DELETE_FIELD) {
        delete target[key];
      } else {
        target[key] = resolved;
      }
    }

    docs.set(path, clone(target));
  }

  function applyOps(ops) {
    if (!ops || ops.length === 0) return;

    const backup = new Map();
    for (const [path, data] of docs.entries()) {
      backup.set(path, clone(data));
    }

    try {
      for (const op of ops) {
        if (op.type === "set") {
          applySet(op.ref.path, op.data, op.options);
        } else if (op.type === "create") {
          // 比照 Firestore：文件已存在時整筆交易失敗（ALREADY_EXISTS = 6），其他寫入一併回滾
          if (docs.has(op.ref.path)) throw makeFakeError(6, "document already exists");
          applySet(op.ref.path, op.data);
        } else if (op.type === "update") {
          applyUpdate(op.ref.path, op.data);
        } else if (op.type === "delete") {
          docs.delete(op.ref.path);
        }
      }
      stats.writes += ops.length;
    } catch (error) {
      docs.clear();
      for (const [path, data] of backup.entries()) {
        docs.set(path, data);
      }
      throw error;
    }
  }

  function makeDocSnapshot(path, ref) {
    const exists = docs.has(path);
    const stored = exists ? clone(docs.get(path)) : undefined;

    return {
      exists,
      id: lastSegment(path),
      ref,
      data: () => (exists ? clone(stored) : undefined),
      get: (field) => {
        if (!exists) return undefined;
        return clone(getByDotPath(stored, field));
      },
    };
  }

  function makeDocRef(rawPath) {
    const path = normalizePath(rawPath);
    const segments = splitSegments(path);

    const ref = {
      __isDocRef: true,
      path,
      id: segments.length > 0 ? segments[segments.length - 1] : "",
      get parent() {
        if (segments.length < 2) return null;
        return makeCollectionRef(segments.slice(0, -1).join("/"));
      },
      collection(collectionId) {
        return makeCollectionRef(`${path}/${collectionId}`);
      },
      async get() {
        stats.reads += 1;
        return makeDocSnapshot(path, ref);
      },
      async set(data, options) {
        applySet(path, data, options);
        stats.writes += 1;
      },
      async update(data) {
        applyUpdate(path, data);
        stats.writes += 1;
      },
      async delete() {
        docs.delete(path);
        stats.writes += 1;
      },
    };

    return ref;
  }

  function computeQueryPaths(querySource, queryState) {
    let paths = [];

    if (querySource.type === "collection") {
      const baseSegments = splitSegments(querySource.path);
      const baseLength = baseSegments.length;
      for (const path of docs.keys()) {
        const segments = splitSegments(path);
        if (segments.length !== baseLength + 1) continue;
        let matches = true;
        for (let i = 0; i < baseLength; i += 1) {
          if (segments[i] !== baseSegments[i]) {
            matches = false;
            break;
          }
        }
        if (matches) paths.push(path);
      }
    } else {
      const collectionId = querySource.collectionId;
      for (const path of docs.keys()) {
        const segments = splitSegments(path);
        if (
          segments.length >= 2 &&
          segments[segments.length - 2] === collectionId
        ) {
          paths.push(path);
        }
      }
    }

    paths = paths.filter((path) => {
      const data = docs.get(path) || {};
      for (const filter of queryState.filters) {
        const fieldValue = isDocIdField(filter.field)
          ? lastSegment(path)
          : getByDotPath(data, filter.field);
        const target = filter.value;
        const op = filter.op;

        if (op === "==") {
          if (!deepEqual(fieldValue, target)) return false;
        } else if (op === "in") {
          if (
            !Array.isArray(target) ||
            !target.some((item) => deepEqual(fieldValue, item))
          ) {
            return false;
          }
        } else if (op === "array-contains") {
          if (
            !Array.isArray(fieldValue) ||
            !fieldValue.some((item) => deepEqual(item, target))
          ) {
            return false;
          }
        } else if (op === ">=") {
          if (fieldValue === undefined || !(fieldValue >= target)) return false;
        } else if (op === "<") {
          if (fieldValue === undefined || !(fieldValue < target)) return false;
        } else {
          return false;
        }
      }
      return true;
    });

    // 真正的 Firestore 對 collectionGroup 查詢 orderBy(documentId()) 是依「完整路徑」排序，
    // startAfter 也要給完整路徑；collection 來源仍依文件 id。
    const groupDocIdOrder =
      querySource.type === "group" && isDocIdField(queryState.orderField);

    if (queryState.orderField) {
      if (isDocIdField(queryState.orderField)) {
        if (groupDocIdOrder) {
          paths.sort((a, b) => {
            if (a < b) return -1;
            if (a > b) return 1;
            return 0;
          });
        } else {
          paths.sort((a, b) => {
            const aId = lastSegment(a);
            const bId = lastSegment(b);
            if (aId < bId) return -1;
            if (aId > bId) return 1;
            return 0;
          });
        }
      } else {
        const field = queryState.orderField;
        paths.sort((a, b) => {
          const av = getByDotPath(docs.get(a) || {}, field);
          const bv = getByDotPath(docs.get(b) || {}, field);
          if (av < bv) return -1;
          if (av > bv) return 1;
          return 0;
        });
      }
    } else {
      paths.sort();
    }

    if (queryState.afterId !== null && queryState.afterId !== undefined) {
      const afterId = String(queryState.afterId);
      if (groupDocIdOrder) {
        paths = paths.filter((path) => path > afterId);
      } else {
        paths = paths.filter((path) => lastSegment(path) > afterId);
      }
    }

    if (typeof queryState.limitN === "number") {
      paths = paths.slice(0, Math.max(0, queryState.limitN));
    }

    return paths;
  }

  function makeQuery(querySource, queryState) {
    const state = {
      filters: Array.isArray(queryState.filters)
        ? queryState.filters.slice()
        : [],
      orderField:
        queryState.orderField !== undefined ? queryState.orderField : null,
      afterId:
        queryState.afterId !== undefined ? queryState.afterId : null,
      limitN:
        queryState.limitN !== undefined ? queryState.limitN : null,
    };

    const query = {
      __isQuery: true,
      where(field, op, value) {
        return makeQuery(querySource, {
          ...state,
          filters: state.filters.concat([{ field, op, value }]),
        });
      },
      orderBy(field) {
        return makeQuery(querySource, {
          ...state,
          orderField: field,
        });
      },
      startAfter(id) {
        return makeQuery(querySource, {
          ...state,
          afterId: id,
        });
      },
      limit(n) {
        return makeQuery(querySource, {
          ...state,
          limitN: n,
        });
      },
      select() {
        return query;
      },
      count() {
        return {
          async get() {
            const paths = computeQueryPaths(querySource, state);
            return { data: () => ({ count: paths.length }) };
          },
        };
      },
      async get() {
        const paths = computeQueryPaths(querySource, state);
        stats.reads += paths.length > 0 ? paths.length : 1;
        const snapshots = paths.map((path) =>
          makeDocSnapshot(path, makeDocRef(path))
        );
        return {
          docs: snapshots,
          size: snapshots.length,
          empty: snapshots.length === 0,
        };
      },
    };

    return query;
  }

  function makeCollectionRef(rawPath) {
    const path = normalizePath(rawPath);
    const segments = splitSegments(path);
    const source = { type: "collection", path };

    const ref = {
      __isCollectionRef: true,
      path,
      id: segments.length > 0 ? segments[segments.length - 1] : "",
      get parent() {
        if (segments.length < 2) return null;
        return makeDocRef(segments.slice(0, -1).join("/"));
      },
      doc(docId) {
        const id = docId || nextAutoId();
        return makeDocRef(`${path}/${id}`);
      },
      where(field, op, value) {
        return makeQuery(source, {}).where(field, op, value);
      },
      orderBy(field) {
        return makeQuery(source, {}).orderBy(field);
      },
      startAfter(id) {
        return makeQuery(source, {}).startAfter(id);
      },
      limit(n) {
        return makeQuery(source, {}).limit(n);
      },
      select() {
        return makeQuery(source, {});
      },
      count() {
        return makeQuery(source, {}).count();
      },
      async get() {
        return makeQuery(source, {}).get();
      },
    };

    return ref;
  }

  const db = {
    stats,
    collection(path) {
      return makeCollectionRef(path);
    },
    doc(path) {
      return makeDocRef(path);
    },
    collectionGroup(collectionId) {
      return makeQuery({ type: "group", collectionId }, {});
    },
    async getAll(...args) {
      const refs = args.slice();
      if (refs.length > 0) {
        const last = refs[refs.length - 1];
        if (
          last &&
          typeof last === "object" &&
          !last.__isDocRef &&
          !last.__isQuery &&
          Object.prototype.hasOwnProperty.call(last, "fieldMask")
        ) {
          refs.pop();
        }
      }
      return Promise.all(refs.map((ref) => ref.get()));
    },
    async runTransaction(fn) {
      maybeFail("runTransaction");

      const ops = [];
      const tx = {
        get(refOrQuery) {
          return refOrQuery.get();
        },
        set(ref, data, options) {
          ops.push({ type: "set", ref, data, options });
        },
        create(ref, data) {
          ops.push({ type: "create", ref, data });
        },
        update(ref, data) {
          ops.push({ type: "update", ref, data });
        },
        delete(ref) {
          ops.push({ type: "delete", ref });
        },
      };

      const result = await fn(tx);
      applyOps(ops);
      return result;
    },
    batch() {
      let ops = [];
      return {
        set(ref, data, options) {
          ops.push({ type: "set", ref, data, options });
        },
        update(ref, data) {
          ops.push({ type: "update", ref, data });
        },
        delete(ref) {
          ops.push({ type: "delete", ref });
        },
        async commit() {
          maybeFail("commit");
          const currentOps = ops;
          ops = [];
          applyOps(currentOps);
        },
      };
    },
    dump() {
      const out = {};
      for (const [path, data] of docs.entries()) {
        out[path] = clone(data);
      }
      return out;
    },
    failNext(methodName, code) {
      failures.set(
        methodName,
        code === undefined ? "failed" : code
      );
    },
  };

  return db;
}

module.exports = {
  createFakeFirestore,
  FieldValue,
  FieldPath,
};
