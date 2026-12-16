"use strict";

// 用途：Functions＋Firestore＋Auth 模擬器整合測試的共用工具。
// 執行方式：由外部啟動器在 emulators:exec --only functions,firestore,auth 內執行；
// 需 demo- 專案、私有埠、空的 CLOUDSDK_CONFIG 與不存在的 GOOGLE_APPLICATION_CREDENTIALS。

const path = require("path");
const fs = require("fs");
const crypto = require("crypto");

const FUNCTIONS_DIR = path.resolve(__dirname, "..", "..", "functions");
const fromFunctions = (id) => require(require.resolve(id, { paths: [FUNCTIONS_DIR] }));
const { initializeApp, deleteApp } = fromFunctions("firebase-admin/app");
const { getFirestore, Timestamp } = fromFunctions("firebase-admin/firestore");
const { getAuth } = fromFunctions("firebase-admin/auth");

const RUN = crypto.randomBytes(3).toString("hex");

let _app = null;
let _db = null;
let _auth = null;
let _projectId = null;
const _tokenCache = new Map();

function assertEmulatorEnv() {
  if (!process.env.FIRESTORE_EMULATOR_HOST) {
    throw new Error("缺少 FIRESTORE_EMULATOR_HOST：本檔只能對模擬器執行");
  }
  if (!process.env.FIREBASE_AUTH_EMULATOR_HOST) {
    throw new Error("缺少 FIREBASE_AUTH_EMULATOR_HOST：本檔只能對模擬器執行");
  }
  if (!process.env.MODERATION_EMU_FUNCTIONS_ORIGIN) {
    throw new Error("缺少 MODERATION_EMU_FUNCTIONS_ORIGIN：本檔只能對模擬器執行");
  }
  const projectId = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT;
  if (!projectId || !projectId.startsWith("demo-")) {
    throw new Error("project id 必須是 demo- 開頭：" + projectId);
  }
  const cred = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (cred && fs.existsSync(cred)) {
    throw new Error("請清空 GOOGLE_APPLICATION_CREDENTIALS 或指向不存在的路徑（憑證隔離）");
  }
}

async function setup() {
  assertEmulatorEnv();
  _projectId = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT;
  _app = initializeApp({ projectId: _projectId }, "moderation-emu-" + Date.now());
  _db = getFirestore(_app);
  _auth = getAuth(_app);
  return { app: _app, db: _db, auth: _auth, projectId: _projectId };
}

async function teardown() {
  _tokenCache.clear();
  if (_app) {
    await deleteApp(_app);
  }
  _app = null;
  _db = null;
  _auth = null;
  _projectId = null;
}

function uid(prefix, n) {
  const prefixHex = prefix.toString(16).padStart(2, "0");
  const nHex = n.toString(16).padStart(24, "0");
  return "U" + RUN + prefixHex + nHex;
}

async function signIn(uidVal, claims = {}) {
  const cacheKey = uidVal + "|" + JSON.stringify(claims);
  if (_tokenCache.has(cacheKey)) {
    return _tokenCache.get(cacheKey);
  }
  const customToken = await _auth.createCustomToken(uidVal, claims);
  const host = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  const url = `http://${host}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake-api-key`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: customToken, returnSecureToken: true }),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (e) {
    json = null;
  }
  if (!json || !json.idToken) {
    throw new Error("signIn 失敗：" + res.status + " " + text.slice(0, 300));
  }
  _tokenCache.set(cacheKey, json.idToken);
  return json.idToken;
}

async function call(name, idToken, data) {
  const origin = process.env.MODERATION_EMU_FUNCTIONS_ORIGIN;
  const url = `${origin}/${_projectId}/asia-east1/${name}`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${idToken}`,
    },
    body: JSON.stringify({ data }),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (e) {
    json = null;
  }
  if (json && Object.prototype.hasOwnProperty.call(json, "result")) {
    return { ok: true, result: json.result };
  }
  if (json && json.error) {
    return {
      ok: false,
      status: json.error.status,
      message: json.error.message,
      details: json.error.details === undefined ? null : json.error.details,
    };
  }
  throw new Error("HTTP " + res.status + " unexpected body: " + text.slice(0, 300));
}

async function seedUser(db, uidVal, extra = {}) {
  const suffix = uidVal.slice(-4);
  await db.collection("users").doc(uidVal).set({
    displayName: "會員" + suffix,
    pictureUrl: "https://img.example/" + suffix + ".png",
    role: "user",
    ...extra,
  });
}

async function seedSiteConfig(db) {
  await db.collection("siteConfig").doc("privateMessage").set(
    { allowUserToUserPm: false, allowPmGroups: true },
    { merge: true }
  );
}

async function openConversation(db, a, b) {
  const cid = "pm_" + [a, b].sort().join("_");
  const now = Timestamp.now();
  const base = {
    conversationId: cid,
    participants: [a, b],
    createdAt: now,
    updatedAt: now,
    unreadCount: 0,
  };
  await db.collection("users").doc(a).collection("pmThreads").doc(cid).set({ ...base, peerUid: b });
  await db.collection("users").doc(b).collection("pmThreads").doc(cid).set({ ...base, peerUid: a });
  return cid;
}

async function makeFriends(a, b) {
  const tokA = await signIn(a);
  const tokB = await signIn(b);
  const req = await call("socialAction", tokA, { action: "request", peerUid: b });
  if (!req.ok) {
    throw new Error("makeFriends request 失敗：" + req.status + " " + String(req.message) + " " + JSON.stringify(req.details));
  }
  const acc = await call("socialAction", tokB, { action: "accept", peerUid: a });
  if (!acc.ok) {
    throw new Error("makeFriends accept 失敗：" + acc.status + " " + String(acc.message) + " " + JSON.stringify(acc.details));
  }
}

async function threadMessageIds(db, owner, cid) {
  const snap = await db.collection("users").doc(owner).collection("pmThreads").doc(cid).collection("messages").get();
  return snap.docs.map((d) => d.id);
}

function waitQuiet(ms = 1500) {
  return new Promise((r) => setTimeout(r, ms));
}

async function blockListOf(db, uidVal) {
  const snap = await db.collection("users").doc(uidVal).collection("pmMeta").doc("blocks").get();
  if (!snap.exists) {
    return { keys: [], count: 0 };
  }
  const data = snap.data() || {};
  const list = data.list || {};
  return { keys: Object.keys(list), count: Number(data.count || 0) };
}

async function assertBlockConsistency(db, uids) {
  for (const uidVal of uids) {
    const edgesSnap = await db.collection("blockEdges").where("blockerUid", "==", uidVal).get();
    const E = edgesSnap.docs.map((d) => d.data().blockedUid).sort();
    const { keys: L, count } = await blockListOf(db, uidVal);
    const Ls = L.slice().sort();
    expect(E).toEqual(Ls);
    expect(count).toBe(Ls.length);
  }
}

function createTimeOf(snap) {
  return [snap.createTime.seconds, snap.createTime.nanoseconds];
}

function isBefore(t1, t2) {
  if (t1[0] !== t2[0]) return t1[0] < t2[0];
  return t1[1] < t2[1];
}

async function warmUp(idToken = "") {
  const names = [
    "socialAction",
    "sendPrivateMessage",
    "pmGroupAction",
    "reactPrivateMessage",
    "submitReport",
    "resolveReport",
  ];
  const payloads = [{ action: "nope" }, { toUid: "x" }, {}];
  const calls = [];
  for (const name of names) {
    for (let i = 0; i < 3; i += 1) {
      calls.push(call(name, idToken, payloads[i]).catch(() => ({ ok: false })));
    }
  }
  await Promise.all(calls);
}

// 全站每日檢舉計數（reportThrottle/_daily-YYYYMMDD，通知上限 30）在同一模擬器內會跨次累計；
// 每個測試檔開始前清掉，讓「通知只發一次」的斷言不受先前執行影響。
async function resetDailyReportCounters(db) {
  const snap = await db.collection("reportThrottle").get();
  await Promise.all(snap.docs.filter((d) => d.id.startsWith("_daily-")).map((d) => d.ref.delete()));
}

function appendRaceLog(record) {
  const logPath = process.env.MODERATION_EMU_RACE_LOG;
  if (logPath) {
    fs.appendFileSync(logPath, JSON.stringify(record) + "\n", "utf8");
  }
}

module.exports = {
  setup,
  teardown,
  uid,
  signIn,
  call,
  seedUser,
  seedSiteConfig,
  openConversation,
  makeFriends,
  threadMessageIds,
  waitQuiet,
  blockListOf,
  assertBlockConsistency,
  createTimeOf,
  isBefore,
  warmUp,
  resetDailyReportCounters,
  appendRaceLog,
};
