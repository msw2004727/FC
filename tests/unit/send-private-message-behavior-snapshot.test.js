"use strict";

const fs = require("fs");
const path = require("path");
const {
  createMemoryFirestore,
  loadSendPrivateMessage,
  FIXED_NOW,
} = require("./send-private-message-harness");

const SNAPSHOT_PATH = path.join(
  __dirname,
  "fixtures",
  "send-private-message-behavior.snapshot.json"
);
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

const UID_A = `U${"a".repeat(32)}`;
const UID_B = `U${"b".repeat(32)}`;
const UID_C = `U${"c".repeat(32)}`;
const UID_D = `U${"d".repeat(32)}`;
const UID_E = `U${"e".repeat(32)}`;

const UID_TO_ALIAS = new Map([
  [UID_A, "A"],
  [UID_B, "B"],
  [UID_C, "C"],
  [UID_D, "D"],
  [UID_E, "E"],
]);

const VARIANTS = [
  "no-config",
  "enforcement-off",
  "enforcement-bad-type-unrelated-edge",
];

function replaceUidsInString(value) {
  let out = String(value);
  UID_TO_ALIAS.forEach((alias, uid) => {
    out = out.split(uid).join(alias);
  });
  return out;
}

function normalizeUids(value, sortKeys = false) {
  if (typeof value === "string") return replaceUidsInString(value);
  if (Array.isArray(value)) return value.map((item) => normalizeUids(item, sortKeys));
  if (value && typeof value === "object") {
    if (value instanceof Date) return value.toISOString();
    const entries = Object.entries(value).map(([key, item]) => [
      replaceUidsInString(key),
      normalizeUids(item, sortKeys),
    ]);
    if (sortKeys) {
      entries.sort(([left], [right]) => left.localeCompare(right));
    }
    const out = {};
    entries.forEach(([key, item]) => {
      out[key] = item;
    });
    return out;
  }
  return value;
}

function taipeiDateKey(ms) {
  const t = new Date(ms + 8 * 60 * 60 * 1000);
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}-${String(t.getUTCDate()).padStart(2, "0")}`;
}

function seedUsers(db) {
  db.seed(`users/${UID_A}`, {
    uid: UID_A,
    displayName: "A",
    role: "admin",
    pictureUrl: "https://example.test/a.png",
  });
  db.seed(`users/${UID_B}`, {
    uid: UID_B,
    displayName: "B",
    role: "user",
    pictureUrl: "https://example.test/b.png",
  });
  db.seed(`users/${UID_C}`, {
    uid: UID_C,
    displayName: "C",
    role: "user",
    pictureUrl: "https://example.test/c.png",
  });
  db.seed(`users/${UID_D}`, {
    uid: UID_D,
    displayName: "D",
    role: "user",
    pictureUrl: "https://example.test/d.png",
    isRestricted: true,
  });
}

function seedVariant(db, variant) {
  if (variant === "enforcement-off") {
    db.seed("moderationConfig/runtime", { blockEnforcement: false });
  }
  if (variant === "enforcement-bad-type-unrelated-edge") {
    db.seed("moderationConfig/runtime", { blockEnforcement: "off" });
    db.seed(`blockEdges/${UID_D}__${UID_E}`, {
      blockerUid: UID_D,
      blockedUid: UID_E,
      createdAt: 0,
    });
  }
}

function makeRequest(callerUid, data) {
  const request = { data };
  if (callerUid) request.auth = { uid: callerUid };
  return request;
}

function snapshotJsonMap(db) {
  const result = new Map();
  [...db._docs.keys()].sort().forEach((pathValue) => {
    result.set(pathValue, JSON.stringify(db.get(pathValue)));
  });
  return result;
}

function computeChanged(beforeMap, db) {
  const afterPaths = new Set(db._docs.keys());
  const allPaths = new Set([...beforeMap.keys(), ...afterPaths]);
  const changedEntries = [];
  allPaths.forEach((pathValue) => {
    const beforeJson = beforeMap.has(pathValue) ? beforeMap.get(pathValue) : null;
    const afterJson = afterPaths.has(pathValue) ? JSON.stringify(db.get(pathValue)) : null;
    if (beforeJson !== afterJson) {
      const newValue = afterPaths.has(pathValue)
        ? normalizeUids(db.get(pathValue), true)
        : null;
      changedEntries.push([replaceUidsInString(pathValue), newValue]);
    }
  });
  changedEntries.sort(([left], [right]) => left.localeCompare(right));
  const out = {};
  changedEntries.forEach(([key, value]) => {
    out[key] = value;
  });
  return out;
}

function createStepRunner(db, send) {
  let stepNumber = 0;

  return async function step(label, request) {
    stepNumber += 1;
    const beforeDocs = snapshotJsonMap(db);
    const beforeCommitCount = db.commits.length;
    const callerUid = request && request.auth && request.auth.uid ? request.auth.uid : null;
    const caller = callerUid ? (UID_TO_ALIAS.get(callerUid) || callerUid) : null;
    const data = normalizeUids(request && request.data !== undefined ? request.data : null);

    let outcome;
    try {
      const result = await send(request);
      outcome = { result: normalizeUids(result) };
    } catch (error) {
      outcome = {
        error: {
          code: error.code,
          message: error.message,
          details: error.details === undefined ? null : normalizeUids(error.details),
        },
      };
    }

    const changed = computeChanged(beforeDocs, db);
    const newCommits = db.commits.slice(beforeCommitCount);
    const commits = newCommits.length;
    const writeCount = newCommits.reduce((sum, commit) => sum + (commit.writeCount || 0), 0);

    return {
      step: stepNumber,
      label,
      caller,
      data,
      ...outcome,
      changed,
      writeCount,
      commits,
    };
  };
}

async function runVariant(variant) {
  const db = createMemoryFirestore();
  seedUsers(db);
  seedVariant(db, variant);

  let nowMs = FIXED_NOW;
  const send = loadSendPrivateMessage(db, { now: () => nowMs });
  const step = createStepRunner(db, send);
  const steps = [];

  steps.push(await step("A→B 新對話", makeRequest(UID_A, {
    toUid: UID_B,
    body: "hi",
  })));

  steps.push(await step("B→A 既有對話", makeRequest(UID_B, {
    toUid: UID_A,
    body: "回覆",
  })));

  steps.push(await step("B→C user→user 無對話被拒", makeRequest(UID_B, {
    toUid: UID_C,
    body: "hi C",
  })));

  steps.push(await step("C→A user→admin 允許", makeRequest(UID_C, {
    toUid: UID_A,
    body: "hi A",
  })));

  steps.push(await step("A→B clientMsgId 首次", makeRequest(UID_A, {
    toUid: UID_B,
    body: "hi",
    clientMsgId: "abcDEF12_-",
  })));

  steps.push(await step("A→B clientMsgId 同內容重送", makeRequest(UID_A, {
    toUid: UID_B,
    body: "hi",
    clientMsgId: "abcDEF12_-",
  })));

  steps.push(await step("A→B clientMsgId 同 id 不同內容", makeRequest(UID_A, {
    toUid: UID_B,
    body: "other",
    clientMsgId: "abcDEF12_-",
  })));

  steps.push(await step("A→B clientMsgId 格式錯誤", makeRequest(UID_A, {
    toUid: UID_B,
    body: "hi",
    clientMsgId: "short",
  })));

  const rateLimitPathB = `users/${UID_B}/pmMeta/rateLimit_${taipeiDateKey(nowMs)}`;
  db.seed(rateLimitPathB, { totalSent: 100 });
  steps.push(await step("B→A 當日額度用完", makeRequest(UID_B, {
    toUid: UID_A,
    body: "quota",
  })));
  db.remove(rateLimitPathB);

  steps.push(await step("A→D restricted user", makeRequest(UID_A, {
    toUid: UID_D,
    body: "hi D",
  })));

  steps.push(await step("A→E user not found", makeRequest(UID_A, {
    toUid: UID_E,
    body: "hi E",
  })));

  steps.push(await step("未登入", makeRequest(null, {
    toUid: UID_B,
    body: "hi",
  })));

  steps.push(await step("A→A", makeRequest(UID_A, {
    toUid: UID_A,
    body: "hi",
  })));

  steps.push(await step("空內容", makeRequest(UID_A, {
    toUid: UID_B,
    body: "",
  })));

  steps.push(await step("301 字內容", makeRequest(UID_A, {
    toUid: UID_B,
    body: "x".repeat(301),
  })));

  steps.push(await step("toUid 格式錯誤", makeRequest(UID_A, {
    toUid: "bad",
    body: "hi",
  })));

  db.seed("siteConfig/privateMessage", { allowUserToUserPm: true });
  steps.push(await step("allowUserToUserPm 開啟後 B→C 允許", makeRequest(UID_B, {
    toUid: UID_C,
    body: "hi C again",
  })));
  db.remove("siteConfig/privateMessage");

  nowMs += ONE_DAY_MS;
  steps.push(await step("隔日 A→B 新當日額度文件", makeRequest(UID_A, {
    toUid: UID_B,
    body: "next day",
  })));

  return steps;
}

test("sendPrivateMessage 無封鎖時的對外行為快照", async () => {
  const result = {};
  for (const variant of VARIANTS) {
    result[variant] = await runVariant(variant);
  }
  const actual = `${JSON.stringify(result, null, 2)}\n`;

  if (process.env.PM_SNAPSHOT_WRITE === "1") {
    fs.mkdirSync(path.dirname(SNAPSHOT_PATH), { recursive: true });
    fs.writeFileSync(SNAPSHOT_PATH, actual, "utf8");
    expect(fs.readFileSync(SNAPSHOT_PATH, "utf8")).toBe(actual);
    return;
  }

  if (!fs.existsSync(SNAPSHOT_PATH)) {
    throw new Error(
      "找不到快照檔；請先執行 PM_SNAPSHOT_WRITE=1 npx jest tests/unit/send-private-message-behavior-snapshot.test.js 產生 tests/unit/fixtures/send-private-message-behavior.snapshot.json"
    );
  }

  const expected = fs.readFileSync(SNAPSHOT_PATH, "utf8");
  expect(actual).toBe(expected);
});
