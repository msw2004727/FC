"use strict";

// 3c 封鎖行為快照：確認「沒有任何封鎖」時 socialAction 既有八個動作的對外行為不變。
// 用法：SOCIAL_SNAPSHOT_WRITE=1 npx jest tests/unit/social-graph-behavior-snapshot.test.js
// 產生快照後 commit；之後任何修改再跑本測試，字符串完全相同才會通過。

const fs = require("fs");
const path = require("path");
const { FakeDb, FieldValue, Timestamp, FakeHttpsError } = require("./social-graph-fake-db");
const {
  createSocialActionHandler,
  _resetPerfStateForTest,
} = require("../../functions/social-graph");

const A = "U" + "a".repeat(32);
const B = "U" + "b".repeat(32);
const C = "U" + "c".repeat(32);
const D = "U" + "d".repeat(32);
const E = "U" + "e".repeat(32);
const NOW = Date.UTC(2026, 11, 8, 2, 0, 0);
const DAY_MS = 24 * 60 * 60 * 1000;
const UID_MAP = { [A]: "A", [B]: "B", [C]: "C", [D]: "D", [E]: "E" };
const SNAPSHOT_PATH = path.join(__dirname, "fixtures", "social-graph-behavior.snapshot.json");

function redactUid(str) {
  if (typeof str !== "string") return str;
  let out = str;
  Object.keys(UID_MAP).forEach((uid) => {
    out = out.split(uid).join(UID_MAP[uid]);
  });
  return out;
}

function redact(value) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactUid(value);
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(redact);
  const out = {};
  Object.keys(value).forEach((k) => {
    out[redactUid(k)] = redact(value[k]);
  });
  return out;
}

function sortKeys(value) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value === "object") {
    const out = {};
    Object.keys(value).sort().forEach((k) => {
      out[k] = sortKeys(value[k]);
    });
    return out;
  }
  return value;
}

function stableStringify(value) {
  return JSON.stringify(sortKeys(value));
}

function diffStore(before, after) {
  const keys = new Set([...before.keys(), ...after.keys()]);
  const changed = {};
  [...keys].sort().forEach((k) => {
    const bEx = before.has(k);
    const aEx = after.has(k);
    const bVal = bEx ? before.get(k) : undefined;
    const aVal = aEx ? after.get(k) : undefined;
    if (bEx && aEx && stableStringify(bVal) === stableStringify(aVal)) return;
    if (!bEx && !aEx) return;
    changed[redactUid(k)] = aEx ? sortKeys(redact(aVal)) : null;
  });
  return changed;
}

function silentLogger() {
  const calls = { info: [], warn: [], error: [] };
  return {
    calls,
    info: (...a) => calls.info.push(a),
    warn: (...a) => calls.warn.push(a),
    error: (...a) => calls.error.push(a),
  };
}

function profile(name, extra = {}) {
  return { displayName: name, pictureUrl: `https://img.example/${name}.png`, role: "user", ...extra };
}

function processLogArg(arg) {
  if (typeof arg !== "string" || !arg.startsWith("[socialAction] ")) return arg;
  const jsonPart = arg.slice("[socialAction] ".length);
  try {
    const parsed = JSON.parse(jsonPart);
    if (parsed && typeof parsed === "object") {
      delete parsed.readMs;
      delete parsed.commitMs;
      delete parsed.msSinceModuleLoad;
      return parsed;
    }
    return arg;
  } catch (_) {
    return arg;
  }
}

async function runScenario(seed) {
  const db = new FakeDb({
    [`users/${A}`]: profile("阿明"),
    [`users/${B}`]: profile("小美"),
    [`users/${C}`]: profile("阿凱"),
    [`users/${D}`]: profile("阿呆", { isRestricted: true }),
    [`users/${E}`]: profile("小華"),
    ...seed,
  });
  const logger = silentLogger();
  let clock = NOW;
  let seq = 0;
  const handler = createSocialActionHandler({
    db, FieldValue, Timestamp, HttpsError: FakeHttpsError, logger,
    now: () => clock,
    newInboxId: () => `frq_test${String(++seq).padStart(18, "0")}`,
  });
  const steps = [];
  let stepNum = 0;
  const logIdx = { info: 0, warn: 0, error: 0 };

  const captureLogs = () => {
    const out = [];
    ["info", "warn", "error"].forEach((level) => {
      const calls = logger.calls[level];
      for (let i = logIdx[level]; i < calls.length; i += 1) {
        const args = calls[i].map((arg, idx) => (idx === 0 ? processLogArg(arg) : arg));
        out.push({ level, args });
      }
      logIdx[level] = calls.length;
    });
    return out;
  };

  const step = async (label, caller, data, prep) => {
    stepNum += 1;
    const storeBefore = new Map();
    db.store.forEach((v, k) => storeBefore.set(k, JSON.parse(JSON.stringify(v))));
    const statsBefore = { ...db.stats };
    if (prep) prep();
    const entry = {
      step: stepNum,
      label,
      caller: caller ? UID_MAP[caller] : null,
      data: redact(data),
    };
    try {
      const result = await handler({ auth: caller ? { uid: caller } : null, data });
      entry.result = redact(result);
    } catch (err) {
      entry.error = redact({ code: err.code, message: err.message, details: err.details });
    }
    entry.changed = diffStore(storeBefore, db.store);
    entry.logs = captureLogs().map((l) => ({ level: l.level, args: redact(l.args) }));
    entry.stats = {
      transactions: db.stats.transactions - statsBefore.transactions,
      get: db.stats.get - statsBefore.get,
      outside: db.stats.outside - statsBefore.outside,
      commits: db.stats.commits - statsBefore.commits,
    };
    steps.push(entry);
  };

  // 1. follow / unfollow
  await step("A 關注 B", A, { action: "follow", peerUid: B });
  await step("A 再關注 B（noop）", A, { action: "follow", peerUid: B });
  await step("C 關注 B（同日通知合併）", C, { action: "follow", peerUid: B });
  await step("A 取消關注 B", A, { action: "unfollow", peerUid: B });
  await step("A 再取消關注 B（noop）", A, { action: "unfollow", peerUid: B });

  // 2. request / cancel / accept / unfriend
  await step("A 申請 B", A, { action: "request", peerUid: B });
  await step("A 再申請 B（noop）", A, { action: "request", peerUid: B });
  await step("A 取消申請 B", A, { action: "cancel", peerUid: B });
  await step("同日 A 再申請 B（REQ_TODAY）", A, { action: "request", peerUid: B });
  clock = NOW + DAY_MS;
  await step("隔日 A 再申請 B", A, { action: "request", peerUid: B });
  await step("B 接受 A", B, { action: "accept", peerUid: A });
  await step("A 解除好友 B", A, { action: "unfriend", peerUid: B });
  await step("A 再解除好友 B（noop）", A, { action: "unfriend", peerUid: B });

  // 3. reject
  await step("B 申請 C", B, { action: "request", peerUid: C });
  await step("C 拒絕 B", C, { action: "reject", peerUid: B });
  await step("C 再拒絕 B（NOT_PENDING）", C, { action: "reject", peerUid: B });

  // 4. 收件匣訊息已被刪除 → 略過重跑仍成功
  await step("C 申請 A", C, { action: "request", peerUid: A });
  const reqCA = db.data(`friendRequests/${C}__${A}`);
  const inboxMsgIdCA = reqCA && reqCA.inboxMsgId;
  await step("A 接受 C（收件匣已刪除，略過重跑仍成功）", A, { action: "accept", peerUid: C }, () => {
    db.store.delete(`users/${A}/inbox/${inboxMsgIdCA}`);
  });

  // 5. 申請過期
  await step("E 申請 A", E, { action: "request", peerUid: A });
  clock = clock + 15 * DAY_MS;
  await step("A 接受 E（已過期）", A, { action: "accept", peerUid: E });

  // 6. 雙方同時申請 → 直接成為好友
  await step("A 申請 E", A, { action: "request", peerUid: E });
  await step("E 申請 A（同時申請→成為好友）", E, { action: "request", peerUid: A });

  // 7. setPrefs
  await step("A setPrefs openNotify=false", A, { action: "setPrefs", prefs: { openNotify: false } });
  await step("A setPrefs mute E", A, { action: "setPrefs", prefs: { mute: true }, peerUid: E });
  await step("A setPrefs mute B（NO_ENTRY）", A, { action: "setPrefs", prefs: { mute: true }, peerUid: B });

  // 8. 錯誤
  await step("A 關注停權者 D", A, { action: "follow", peerUid: D });
  await step("未登入 follow", null, { action: "follow", peerUid: B });
  await step("A 關注自己", A, { action: "follow", peerUid: A });
  await step("未知 action", A, { action: "nope", peerUid: B });
  await step("停權者 A 申請 C", A, { action: "request", peerUid: C }, () => {
    const doc = db.data(`users/${A}`);
    db.store.set(`users/${A}`, { ...doc, isRestricted: true });
  });

  // 9. siteConfig/social 停用後 follow 應該 SOCIAL_DISABLED；同時還原 A 的停權
  await step("siteConfig 停用時 A 關注 C（SOCIAL_DISABLED）", A, { action: "follow", peerUid: C }, () => {
    const doc = db.data(`users/${A}`);
    db.store.set(`users/${A}`, { ...doc, isRestricted: false });
    db.store.set("siteConfig/social", { enabled: false });
  });
  // 刪掉 siteConfig/social 後 A follow C 恢復正常
  await step("siteConfig 刪除後 A 關注 C", A, { action: "follow", peerUid: C }, () => {
    db.store.delete("siteConfig/social");
  });

  return steps;
}

beforeEach(() => _resetPerfStateForTest());

test("socialAction 無封鎖時行為快照", async () => {
  const result = {
    "no-config": await runScenario({}),
    "enforcement-off": await runScenario({
      "moderationConfig/runtime": { blockEnforcement: false },
    }),
    "enforcement-bad-type-unrelated-edge": await runScenario({
      "moderationConfig/runtime": { blockEnforcement: "off" },
      [`blockEdges/${D}__${E}`]: { blockerUid: D, blockedUid: E, createdAt: 0 },
    }),
  };
  const actualString = JSON.stringify(result, null, 2) + "\n";
  if (process.env.SOCIAL_SNAPSHOT_WRITE === "1") {
    fs.mkdirSync(path.dirname(SNAPSHOT_PATH), { recursive: true });
    fs.writeFileSync(SNAPSHOT_PATH, actualString, "utf8");
    return;
  }
  if (!fs.existsSync(SNAPSHOT_PATH)) {
    throw new Error(
      "快照檔不存在，請先執行：SOCIAL_SNAPSHOT_WRITE=1 npx jest tests/unit/social-graph-behavior-snapshot.test.js",
    );
  }
  const fileString = fs.readFileSync(SNAPSHOT_PATH, "utf8");
  expect(actualString).toBe(fileString);
});
