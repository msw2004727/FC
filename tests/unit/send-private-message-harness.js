"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { pmClientMessageId } = require("../../functions/pm-group");
const { edgeRefs, moderationConfigRef, evaluateBlock } = require("../../functions/block-edges");

const FIXED_NOW = Date.UTC(2026, 11, 14, 2, 0, 0);

class TestHttpsError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (!value || typeof value !== "object") return value;
  if (value instanceof Date) return new Date(value.getTime());
  return Object.entries(value).reduce((copy, [key, item]) => {
    copy[key] = cloneValue(item);
    return copy;
  }, {});
}

function readField(data, fieldPath) {
  return String(fieldPath || "").split(".").reduce(
    (value, key) => (value == null ? undefined : value[key]),
    data
  );
}

function setField(target, fieldPath, value) {
  const parts = String(fieldPath || "").split(".");
  let cursor = target;
  parts.slice(0, -1).forEach((part) => {
    if (!cursor[part] || typeof cursor[part] !== "object" || Array.isArray(cursor[part])) {
      cursor[part] = {};
    }
    cursor = cursor[part];
  });
  cursor[parts[parts.length - 1]] = cloneValue(value);
}

function mergeData(existing, patch, merge) {
  const next = merge ? cloneValue(existing || {}) : {};
  Object.entries(patch || {}).forEach(([key, value]) => {
    if (value && value.__pmFieldDelete === true) {
      delete next[key];
      return;
    }
    if (value && typeof value.__pmIncrement === "number") {
      const current = Number(readField(next, key) || 0);
      value = current + value.__pmIncrement;
    }
    if (key.includes(".")) setField(next, key, value);
    else next[key] = cloneValue(value);
  });
  return next;
}

class MemoryDocumentReference {
  constructor(db, pathValue) {
    this._db = db;
    this.path = pathValue;
    this.id = pathValue.split("/").pop();
  }

  collection(name) {
    return new MemoryCollectionReference(this._db, `${this.path}/${name}`);
  }
}

class MemoryCollectionReference {
  constructor(db, pathValue) {
    this._db = db;
    this.path = pathValue;
  }

  doc(id) {
    return new MemoryDocumentReference(this._db, `${this.path}/${id}`);
  }
}

function documentSnapshot(ref, data) {
  const exists = data !== undefined;
  return {
    id: ref.id,
    ref,
    exists,
    data: () => (exists ? cloneValue(data) : undefined),
  };
}

class MemoryTransaction {
  constructor(db, attempt) {
    this.db = db;
    this.attempt = attempt;
    this.writes = [];
    this.hasWrites = false;
    this.readVersions = new Map();
  }

  async get(ref) {
    if (this.hasWrites) throw new Error("transaction read attempted after write");
    this.readVersions.set(ref.path, this.db._version(ref.path));
    this.db.readCount += 1;
    this.db.getCalls.push(ref.path);
    return documentSnapshot(ref, this.db._raw(ref.path));
  }

  async getAll(...refs) {
    if (this.hasWrites) throw new Error("transaction read attempted after write");
    this.db.getAllCalls.push(refs.map((ref) => ref.path));
    this.db.readCount += refs.length;
    refs.forEach((ref) => {
      this.readVersions.set(ref.path, this.db._version(ref.path));
    });
    return refs.map((ref) => documentSnapshot(ref, this.db._raw(ref.path)));
  }

  set(ref, data, options = {}) {
    this.hasWrites = true;
    this.writes.push({
      ref,
      data: cloneValue(data),
      merge: options.merge === true,
    });
    return this;
  }

  update(ref, data) {
    this.hasWrites = true;
    this.writes.push({
      ref,
      data: cloneValue(data),
      merge: true,
    });
    return this;
  }

  hasConflict() {
    for (const [pathValue, version] of this.readVersions) {
      if (this.db._version(pathValue) !== version) return true;
    }
    return false;
  }

  apply() {
    this.writes.forEach((write) => {
      this.db._writeDirect(
        write.ref.path,
        mergeData(this.db._raw(write.ref.path), write.data, write.merge)
      );
    });
  }
}

function createMemoryFirestore() {
  const db = {
    _docs: new Map(),
    _versions: new Map(),
    _beforeCommit: null,
    attempts: [],
    commits: [],
    getAllCalls: [],
    getCalls: [],
    readCount: 0,

    collection(name) {
      return new MemoryCollectionReference(this, name);
    },

    _raw(pathValue) {
      return this._docs.get(pathValue);
    },

    _version(pathValue) {
      return this._versions.get(pathValue) || 0;
    },

    _writeDirect(pathValue, data) {
      this._docs.set(pathValue, cloneValue(data));
      this._versions.set(pathValue, this._version(pathValue) + 1);
    },

    seed(pathValue, data) {
      this._writeDirect(pathValue, data);
      return this;
    },

    get(pathValue) {
      return cloneValue(this._raw(pathValue));
    },

    has(pathValue) {
      return this._docs.has(pathValue);
    },

    remove(pathValue) {
      this._docs.delete(pathValue);
      this._versions.set(pathValue, this._version(pathValue) + 1);
      return this;
    },

    interleaveBeforeCommitOnce(callback) {
      this._beforeCommit = callback;
    },

    async runTransaction(callback) {
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        const tx = new MemoryTransaction(this, attempt);
        const result = await callback(tx);
        this.attempts.push({ attempt });
        if (this._beforeCommit) {
          const beforeCommit = this._beforeCommit;
          this._beforeCommit = null;
          await beforeCommit(this);
        }
        if (tx.hasConflict()) continue;
        tx.apply();
        this.commits.push({ writeCount: tx.writes.length });
        return result;
      }
      const retryError = new Error("transaction retry limit exceeded");
      retryError.code = "aborted";
      throw retryError;
    },
  };
  return db;
}

function readSourceBetween(startNeedle, endNeedle) {
  const source = fs.readFileSync(
    path.join(__dirname, "..", "..", "functions", "index.js"),
    "utf8"
  ).replace(/\r\n/g, "\n");
  const start = source.indexOf(startNeedle);
  if (start < 0) throw new Error(`找不到原始碼起始標記：${startNeedle}`);
  const end = endNeedle ? source.indexOf(endNeedle, start + startNeedle.length) : -1;
  if (endNeedle && end < 0) throw new Error(`找不到原始碼結束標記：${endNeedle}`);
  return source.slice(start, end === -1 ? source.length : end);
}

function loadSendPrivateMessage(db, { now, contentGate } = {}) {
  const helperSource = readSourceBetween("const PM_UID_RE", "async function pmGetUserByUid");
  const sendSource = readSourceBetween("async function pmGetUserByUid", "const PM_GROUP_DEPS");
  const nowFn = typeof now === "function" ? now : () => FIXED_NOW;

  class FixedDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(nowFn());
      else super(...args);
    }

    static now() {
      return nowFn();
    }
  }

  let randomState = 0x12345678;
  const math = Object.create(Math);
  math.random = () => {
    randomState = (1664525 * randomState + 1013904223) >>> 0;
    return randomState / 4294967296;
  };

  const sandbox = {
    db,
    crypto: require("crypto"),
    HttpsError: TestHttpsError,
    onCall: (options, handler) => ({ options, handler }),
    FieldValue: {
      increment: (n) => ({ __pmIncrement: n }),
      serverTimestamp: () => "SERVER_TS",
      delete: () => ({ __pmFieldDelete: true }),
    },
    Timestamp: {
      fromDate: (date) => ({
        millis: date.getTime(),
        toDate: () => new Date(date.getTime()),
        toMillis: () => date.getTime(),
      }),
      fromMillis: (millis) => ({
        millis,
        toDate: () => new Date(millis),
        toMillis: () => millis,
      }),
    },
    pmClientMessageId,
    getCallerAccessContext: async () => ({}),
    edgeRefs,
    moderationConfigRef,
    evaluateBlock,
    contentGate: contentGate || { screen: async () => null },
    Date: FixedDate,
    Math: math,
    exports: {},
    console,
  };

  vm.runInNewContext(`
    const PM_DEFAULT_SETTINGS = Object.freeze({ allowUserToUserPm: false });
    const PM_SETTINGS_DOC_ID = "privateMessage";
    const PM_MAX_BODY_LENGTH = 300;
    const PM_MESSAGE_LIMIT = 50;
    const PM_AUDIT_RETENTION_DAYS = 180;
    const PM_DAILY_LIMIT_PER_UID = 100;
    const PM_DAILY_LIMIT_PER_PEER = 30;
    const PM_CLIENT_MSG_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
    ${helperSource}
    ${sendSource}
    globalThis.__send = exports.sendPrivateMessage;
  `, sandbox, { filename: "send-private-message.vm.js" });

  return sandbox.__send.handler;
}

module.exports = {
  createMemoryFirestore,
  loadSendPrivateMessage,
  TestHttpsError,
  FIXED_NOW,
};
