"use strict";

/**
 * subgroupInvite — 小組邀請連結（新檔，對應定稿設計書 §一～§三）。
 *
 * 五個 action：
 *   create  — 建立邀請連結（寫 subgroupInvites/{ivId} + subgroupInviteMeta/{sgId} + operationLogs）
 *   revoke  — 撤銷邀請連結（更新 invite + meta + operationLogs）
 *   list    — 列出尚未過期且未撤銷的邀請（唯讀交易、只有 get／getAll、不需任何 query）
 *   peek    — 受邀者預覽（唯讀交易、一律回 status 不丟錯，TEAM_NOT_FOUND 等結構性錯誤除外）
 *   accept  — 接受邀請（交易前預讀 → 交易外算 creatorAccess → 交易內重讀重寫 subgroup.memberUids）
 *
 * 設計重點：
 *   - 交易內先全部讀、再寫。
 *   - Admin SDK 會繞過 Rules，因此成員判斷（G1）、容量上限（G2）、尾端追加（G3）都必須在交易內重做。
 *   - sgi = ivId + "." + mac（HMAC-SHA256 前 16 bytes base64url 22 字）；mac 綁 teamDocId。
 *   - 不在 Firestore 存 token／tokenHash／mac 欄位；list 時重算。
 *   - 天數集合 3／7／15／30／null；null 視為永久（expiresAtMs = 4102444800000）。
 *   - TTL 只作用於 subgroupInvites.expireAt；meta 每組一份不需 TTL。
 */

const { createHmac, timingSafeEqual } = require("node:crypto");
const { Timestamp } = require("firebase-admin/firestore");
const { createRulesAlignedAccess } = require("./team-permission");

// §2.2 常數
const SGI_RE = /^[A-Za-z0-9]{20}\.[A-Za-z0-9_-]{22}$/;
const IV_ID_RE = /^[A-Za-z0-9]{20}$/;
const MAC_RE = /^[A-Za-z0-9_-]{22}$/;
const SUBGROUP_ID_RE = /^sg(0[1-9]|1[0-9]|20)$/;
const TEAM_ID_RE = /^[A-Za-z0-9_-]{1,120}$/;
const DAYS_ALLOWED = new Set([3, 7, 15, 30]);
const DAY_MS = 86400000;
const TZ_OFFSET_MS = 8 * 3600000;
const PERMANENT_EXPIRES_MS = 4102444800000; // 2100-01-01T00:00:00Z
const MAX_OPEN_PER_SUBGROUP = 5;
const MAX_CREATE_PER_DAY = 20;
const SUBGROUP_MEMBER_MAX = 200;
const HMAC_TRUNC_BYTES = 16; // → base64url 22 字
const TTL_GRACE_MS = 7 * DAY_MS;

// 用 toString 判斷物件，避免 vm realm 傳入時 Object.getPrototypeOf 不一致。
function isPlainObject(v) {
  return Object.prototype.toString.call(v) === "[object Object]";
}

// 解析 sgi 為 { ivId, mac }；格式不符回 null（peek 時視為 status='INVALID'）。
function parseSgi(sgi) {
  if (typeof sgi !== "string" || !SGI_RE.test(sgi)) return null;
  const dot = sgi.indexOf(".");
  return { ivId: sgi.slice(0, dot), mac: sgi.slice(dot + 1) };
}

// mac = base64url(HMAC-SHA256(secret, "subgroup-invite|" + teamDocId + "|" + ivId) 前 16 bytes)
function macOf(secret, teamDocId, ivId) {
  return createHmac("sha256", secret)
    .update("subgroup-invite|" + teamDocId + "|" + ivId, "utf8")
    .digest()
    .subarray(0, HMAC_TRUNC_BYTES)
    .toString("base64url");
}

function macMatches(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (!MAC_RE.test(a) || !MAC_RE.test(b)) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

// 永久（days == null）→ PERMANENT_EXPIRES_MS；否則 nowMs + days*DAY_MS。
function expiresAtFor(days, nowMs) {
  return days == null ? PERMANENT_EXPIRES_MS : nowMs + days * DAY_MS;
}

// UTC+8 日界線
function dayStartMs(nowMs) {
  return Math.floor((nowMs + TZ_OFFSET_MS) / DAY_MS) * DAY_MS - TZ_OFFSET_MS;
}

// a 為 Timestamp（含 toMillis）；回傳兩者取小的 Timestamp。
function minInviteExpireAt(a, ms) {
  const aMs = typeof a?.toMillis === "function" ? a.toMillis() : PERMANENT_EXPIRES_MS;
  return Timestamp.fromMillis(Math.min(aMs, ms));
}

// 模組內建版 isTeamStaffForData（照 index.js:1082 邏輯）：
// captainUid／creatorUid／ownerUid／leaderUid 字串 trim 相等；leaderUids／coachUids 陣列含 uid。
function isTeamStaffForData(team, uid) {
  if (!team || !uid) return false;
  const safeUid = String(uid || "").trim();
  if (!safeUid) return false;
  const leaderUids = Array.isArray(team.leaderUids)
    ? team.leaderUids.map((item) => String(item || "").trim())
    : (team.leaderUid ? [String(team.leaderUid || "").trim()] : []);
  const coachUids = Array.isArray(team.coachUids)
    ? team.coachUids.map((item) => String(item || "").trim())
    : [];
  return String(team.captainUid || "").trim() === safeUid
    || String(team.creatorUid || "").trim() === safeUid
    || String(team.ownerUid || "").trim() === safeUid
    || String(team.leaderUid || "").trim() === safeUid
    || leaderUids.includes(safeUid)
    || coachUids.includes(safeUid);
}

// canManageSubgroup 的工廠版：注入 isTeamStaffForData 以閉包供 handler 使用。
function canManageSubgroupWith(isTeamStaffFn) {
  return function canManageSubgroupFn(access, team, uid) {
    if (access && access.isSuperAdmin === true) return true;
    if (access && typeof access.hasPermission === "function" && access.hasPermission("team.manage_all") === true) return true;
    return isTeamStaffFn(team, uid);
  };
}

// 對外匯出的三參數版（模組內建 isTeamStaffForData）；測試以直接呼叫驗證。
const canManageSubgroup = canManageSubgroupWith(isTeamStaffForData);

// 逐項照 §2.9 G1（等同 firestore.rules:2319-2334）：
//   - userData.teamId／teamIds 對 docId 或 teamData.id 成立
//   - teamData 的 captainUid／creatorUid／ownerUid／leaderUid 嚴格 === uid
//   - leaderUids／coachUids 陣列含 uid
function isSubgroupTeamMemberUid(userData, teamData, docId, uid) {
  if (typeof uid !== "string" || !uid) return false;
  if (!teamData) return false;
  const teamKey = typeof teamData.id === "string" ? teamData.id : docId;
  const data = isPlainObject(userData) ? userData : {};

  if (data.teamId === docId) return true;
  if (Array.isArray(data.teamIds) && data.teamIds.includes(docId)) return true;
  // 刻意比 Rules 更嚴：teamKey（team.id 或 docId）為空字串時拒絕，避免空 id 與空 teamId 互相比對成立。
  if (teamKey && data.teamId === teamKey) return true;
  if (teamKey && Array.isArray(data.teamIds) && data.teamIds.includes(teamKey)) return true;

  if (teamData.captainUid === uid) return true;
  if (teamData.creatorUid === uid) return true;
  if (teamData.ownerUid === uid) return true;
  if (teamData.leaderUid === uid) return true;
  if (Array.isArray(teamData.leaderUids) && teamData.leaderUids.includes(uid)) return true;
  if (Array.isArray(teamData.coachUids) && teamData.coachUids.includes(uid)) return true;

  return false;
}

// 白名單：全部 key 必須在 allowed 內，否則回 false（由呼叫端丟 BAD_INPUT）。
function onlyKeys(input, allowed) {
  const set = new Set(allowed);
  for (const key of Object.keys(input)) {
    if (!set.has(key)) return false;
  }
  return true;
}

function buildShareUrl(base, teamId, sgi) {
  const clean = String(base || "").replace(/\/$/, "");
  return `${clean}?team=${encodeURIComponent(teamId)}&sgi=${sgi}`;
}

function createSubgroupInviteHandler({
  db,
  HttpsError,
  FieldValue,
  getCallerAccessContext,
  getTeamDocByTeamIdInTransaction,
  isTeamStaffForData: injectedIsTeamStaffForData,
  buildOperationLogPayload,
  logger = console,
  now = () => new Date(),
  env = process.env,
  shareMiniAppBaseUrl,
  hmacSecret,
}) {
  const bad = (message) => new HttpsError("invalid-argument", message);
  const pre = (message) => new HttpsError("failed-precondition", message);
  // SecretParam.value() 缺值時回空字串；HMAC 用空 key 仍算得出 mac，故必須 fail-closed。
  const secretOrThrow = () => {
    const v = hmacSecret.value();
    if (typeof v !== "string" || v.length < 32) throw new HttpsError("internal", "INTERNAL");
    return v;
  };
  const canManage = canManageSubgroupWith(injectedIsTeamStaffForData || isTeamStaffForData);

  async function readCallerAccess(callerUid) {
    return createRulesAlignedAccess({
      db,
      access: await getCallerAccessContext({ auth: { uid: callerUid } }),
      uid: callerUid,
    });
  }

  // 交易外讀一次 users/{callerUid} 取 displayName || name；去空白；空則「管理員」。
  async function readOperatorName(callerUid) {
    try {
      const snap = await db.collection("users").doc(callerUid).get();
      if (!snap || !snap.exists) return "管理員";
      const data = snap.data() || {};
      const raw = String(data.displayName || data.name || "").trim();
      return raw || "管理員";
    } catch (e) {
      return "管理員";
    }
  }

  function daysText(days) {
    return days == null ? "永久" : `${days} 天`;
  }

  // §2.5 create
  async function createInvite(callerUid, input) {
    if (!onlyKeys(input, ["action", "teamId", "sgId", "days"])) throw bad("BAD_INPUT");
    if (typeof input.teamId !== "string" || !TEAM_ID_RE.test(input.teamId)) throw bad("BAD_INPUT");
    if (typeof input.sgId !== "string" || !SUBGROUP_ID_RE.test(input.sgId)) throw bad("BAD_INPUT");

    // days 只接受 3／7／15／30／null；缺少或其他值一律 FIELD_RANGE。
    if (!(input.days === null || (typeof input.days === "number" && DAYS_ALLOWED.has(input.days)))) {
      throw new HttpsError("invalid-argument", "FIELD_RANGE", { field: "days" });
    }
    const days = input.days;

    const callerAccess = await readCallerAccess(callerUid);
    const operatorName = await readOperatorName(callerUid);

    return await db.runTransaction(async (tx) => {
      const team = await getTeamDocByTeamIdInTransaction(tx, input.teamId);
      if (!team) throw new HttpsError("not-found", "TEAM_NOT_FOUND");
      const teamData = team.data || {};
      const teamDocId = team.docId;

      if (!canManage(callerAccess, teamData, callerUid)) {
        throw new HttpsError("permission-denied", "TEAM_MANAGE_DENIED");
      }

      // 讀小組；gen 必須是 Timestamp（含 toMillis）。
      const sgRef = db.collection("teams").doc(teamDocId).collection("subgroups").doc(input.sgId);
      const sgSnap = await tx.get(sgRef);
      if (!sgSnap.exists) throw new HttpsError("not-found", "SUBGROUP_NOT_FOUND");
      const sg = sgSnap.data() || {};
      if (typeof sg.gen?.toMillis !== "function") {
        throw new HttpsError("internal", "INTERNAL");
      }
      const sgGen = sg.gen.toMillis();

      // 讀 meta（可能不存在）。
      const metaRef = db.collection("teams").doc(teamDocId).collection("subgroupInviteMeta").doc(input.sgId);
      const metaSnap = await tx.get(metaRef);
      const meta = metaSnap.exists ? (metaSnap.data() || {}) : null;

      const issuedAt = now();
      const nowMs = issuedAt.getTime();

      // 剔除已過期的 open（有效名額釋放）。
      const open = (Array.isArray(meta?.open) ? meta.open : []).filter((o) => o && o.expiresAtMs > nowMs);
      if (open.length >= MAX_OPEN_PER_SUBGROUP) {
        throw new HttpsError("resource-exhausted", "INVITE_LIMIT", { max: MAX_OPEN_PER_SUBGROUP });
      }

      const dayStart = dayStartMs(nowMs);
      const sameDay = dayStart === meta?.dailyDayStartMs;
      const metaDailyCount = Number.isInteger(meta?.dailyCount) ? meta.dailyCount : 0;
      if (sameDay && metaDailyCount >= MAX_CREATE_PER_DAY) {
        throw new HttpsError("resource-exhausted", "CREATE_DAILY_LIMIT", { max: MAX_CREATE_PER_DAY });
      }

      const ivId = db.collection("teams").doc().id;
      const secret = secretOrThrow();
      const mac = macOf(secret, teamDocId, ivId);
      const sgi = `${ivId}.${mac}`;
      const expiresAtMs = expiresAtFor(days, nowMs);
      const expireAtMs = days == null ? PERMANENT_EXPIRES_MS : expiresAtMs + TTL_GRACE_MS;

      // 先讀完才開始寫。
      const ivRef = db.collection("teams").doc(teamDocId).collection("subgroupInvites").doc(ivId);
      tx.create(ivRef, {
        sgId: input.sgId,
        sgGen,
        days,
        expiresAtMs,
        expireAt: Timestamp.fromMillis(expireAtMs),
        status: "open",
        createdByUid: callerUid,
        createdAt: FieldValue.serverTimestamp(),
        createdAtMs: nowMs,
        revokedAt: null,
        revokedByUid: null,
        updatedAt: FieldValue.serverTimestamp(),
        schemaVersion: 1,
      });

      tx.set(metaRef, {
        open: [...open, { ivId, expiresAtMs }],
        dailyCount: sameDay ? metaDailyCount + 1 : 1,
        dailyDayStartMs: dayStart,
        updatedAt: FieldValue.serverTimestamp(),
        schemaVersion: 1,
      });

      const teamName = typeof teamData.name === "string" && teamData.name ? teamData.name : "俱樂部";
      const sgName = typeof sg.name === "string" && sg.name ? sg.name : input.sgId;

      const opRef = db.collection("operationLogs")
        .doc(`op_${nowMs}_${Math.random().toString(36).slice(2, 8)}`);
      tx.set(opRef, {
        ...buildOperationLogPayload({
          operator: operatorName,
          type: "subgroup_invite_create",
          typeName: "建立小組邀請連結",
          content: `「${teamName}」小組「${sgName}」建立邀請連結（${daysText(days)}）`,
          now: issuedAt,
        }),
        actorUid: callerUid,
        source: "callable",
        teamDocId,
        sgId: input.sgId,
        ivId,
      });

      return {
        ivId,
        sgi,
        sgId: input.sgId,
        expiresAtMs,
        days,
        url: buildShareUrl(shareMiniAppBaseUrl, input.teamId, sgi),
      };
    });
  }

  // §2.6 revoke
  async function revokeInvite(callerUid, input) {
    if (!onlyKeys(input, ["action", "teamId", "ivId"])) throw bad("BAD_INPUT");
    if (typeof input.teamId !== "string" || !TEAM_ID_RE.test(input.teamId)) throw bad("BAD_INPUT");
    if (typeof input.ivId !== "string" || !IV_ID_RE.test(input.ivId)) throw bad("BAD_INPUT");

    const callerAccess = await readCallerAccess(callerUid);
    const operatorName = await readOperatorName(callerUid);

    return await db.runTransaction(async (tx) => {
      const team = await getTeamDocByTeamIdInTransaction(tx, input.teamId);
      if (!team) throw new HttpsError("not-found", "TEAM_NOT_FOUND");
      const teamData = team.data || {};
      const teamDocId = team.docId;

      if (!canManage(callerAccess, teamData, callerUid)) {
        throw new HttpsError("permission-denied", "TEAM_MANAGE_DENIED");
      }

      const ivRef = db.collection("teams").doc(teamDocId).collection("subgroupInvites").doc(input.ivId);
      const ivSnap = await tx.get(ivRef);
      if (!ivSnap.exists) throw new HttpsError("not-found", "INVITE_NOT_FOUND");
      const iv = ivSnap.data() || {};

      if (iv.status !== "open") throw new HttpsError("failed-precondition", "INVITE_NOT_OPEN");

      const sgId = typeof iv.sgId === "string" ? iv.sgId : "";
      const metaRef = db.collection("teams").doc(teamDocId).collection("subgroupInviteMeta").doc(sgId);
      const metaSnap = await tx.get(metaRef);
      const meta = metaSnap.exists ? (metaSnap.data() || {}) : null;

      const issuedAt = now();
      const nowMs = issuedAt.getTime();

      // 剔除過期與本次被撤銷的條目；撤銷釋放有效名額，但不退每日額度。
      const open = (Array.isArray(meta?.open) ? meta.open : [])
        .filter((o) => o && o.expiresAtMs > nowMs && o.ivId !== input.ivId);
      const metaDailyCount = Number.isInteger(meta?.dailyCount) ? meta.dailyCount : 0;
      const metaDailyDayStartMs = Number.isFinite(meta?.dailyDayStartMs)
        ? meta.dailyDayStartMs
        : dayStartMs(nowMs);

      tx.update(ivRef, {
        status: "revoked",
        expireAt: minInviteExpireAt(iv.expireAt, nowMs + TTL_GRACE_MS),
        revokedAt: FieldValue.serverTimestamp(),
        revokedByUid: callerUid,
        updatedAt: FieldValue.serverTimestamp(),
      });

      tx.set(metaRef, {
        open,
        dailyCount: metaDailyCount,
        dailyDayStartMs: metaDailyDayStartMs,
        updatedAt: FieldValue.serverTimestamp(),
        schemaVersion: 1,
      });

      const teamName = typeof teamData.name === "string" && teamData.name ? teamData.name : "俱樂部";

      const opRef = db.collection("operationLogs")
        .doc(`op_${nowMs}_${Math.random().toString(36).slice(2, 8)}`);
      tx.set(opRef, {
        ...buildOperationLogPayload({
          operator: operatorName,
          type: "subgroup_invite_revoke",
          typeName: "撤銷小組邀請連結",
          content: `「${teamName}」小組「${sgId}」撤銷邀請連結`,
          now: issuedAt,
        }),
        actorUid: callerUid,
        source: "callable",
        teamDocId,
        sgId,
        ivId: input.ivId,
      });

      return { ivId: input.ivId, status: "revoked" };
    });
  }

  // §2.7 list（唯讀交易；不執行任何 query，只用 get／getAll）
  async function listInvites(callerUid, input) {
    if (!onlyKeys(input, ["action", "teamId", "sgId"])) throw bad("BAD_INPUT");
    if (typeof input.teamId !== "string" || !TEAM_ID_RE.test(input.teamId)) throw bad("BAD_INPUT");
    if (typeof input.sgId !== "string" || !SUBGROUP_ID_RE.test(input.sgId)) throw bad("BAD_INPUT");

    const callerAccess = await readCallerAccess(callerUid);

    return await db.runTransaction(async (tx) => {
      const team = await getTeamDocByTeamIdInTransaction(tx, input.teamId);
      if (!team) throw new HttpsError("not-found", "TEAM_NOT_FOUND");
      const teamData = team.data || {};
      const teamDocId = team.docId;

      if (!canManage(callerAccess, teamData, callerUid)) {
        throw new HttpsError("permission-denied", "TEAM_MANAGE_DENIED");
      }

      const metaRef = db.collection("teams").doc(teamDocId).collection("subgroupInviteMeta").doc(input.sgId);
      const metaSnap = await tx.get(metaRef);
      const meta = metaSnap.exists ? (metaSnap.data() || {}) : null;

      const nowMs = now().getTime();
      const open = (Array.isArray(meta?.open) ? meta.open : []).filter((o) => o && o.expiresAtMs > nowMs);
      if (open.length === 0) return { items: [] };

      // 明確用 collection／doc 拼 refs（不要用 db.doc(path)，測試假資料庫沒有）。
      const ivRefs = open.map((o) =>
        db.collection("teams").doc(teamDocId).collection("subgroupInvites").doc(o.ivId));
      const docs = await tx.getAll(...ivRefs);

      const secret = secretOrThrow();
      const items = [];
      for (const docSnap of docs) {
        if (!docSnap || !docSnap.exists) continue;
        const d = docSnap.data() || {};
        if (d.status !== "open") continue;
        const ivId = docSnap.id;
        const mac = macOf(secret, teamDocId, ivId);
        const sgi = `${ivId}.${mac}`;
        items.push({
          ivId,
          sgId: d.sgId,
          sgGen: d.sgGen,
          days: d.days ?? null,
          expiresAtMs: d.expiresAtMs,
          createdAtMs: d.createdAtMs,
          createdByUid: d.createdByUid,
          sgi,
          url: buildShareUrl(shareMiniAppBaseUrl, input.teamId, sgi),
        });
      }

      // 依 expiresAtMs 由小到大；永久排最後。
      items.sort((a, b) => {
        const av = a.expiresAtMs === PERMANENT_EXPIRES_MS ? Number.POSITIVE_INFINITY : a.expiresAtMs;
        const bv = b.expiresAtMs === PERMANENT_EXPIRES_MS ? Number.POSITIVE_INFINITY : b.expiresAtMs;
        return av - bv;
      });

      return { items };
    }, { readOnly: true });
  }

  // §2.8 peek（兩段唯讀交易：交易外預讀取 createdByUid → 交易外算 creatorAccess → 交易內重讀驗證）
  async function peekInvite(callerUid, input) {
    if (!onlyKeys(input, ["action", "teamId", "sgi"])) throw bad("BAD_INPUT");
    if (typeof input.teamId !== "string" || !TEAM_ID_RE.test(input.teamId)) throw bad("BAD_INPUT");
    if (typeof input.sgi !== "string") throw bad("BAD_INPUT");

    const parsed = parseSgi(input.sgi);
    if (!parsed) return { status: "INVALID" };

    // 交易前預讀：拿 docId 與 createdByUid。
    const pre1 = await db.runTransaction(async (tx) => {
      const team = await getTeamDocByTeamIdInTransaction(tx, input.teamId);
      if (!team) return { team: null };
      const ivRef = db.collection("teams").doc(team.docId).collection("subgroupInvites").doc(parsed.ivId);
      const ivSnap = await tx.get(ivRef);
      return {
        team,
        createdByUid: ivSnap.exists ? (ivSnap.data()?.createdByUid || null) : null,
      };
    }, { readOnly: true });

    if (!pre1.team) throw new HttpsError("not-found", "TEAM_NOT_FOUND");

    // 先比對 mac：帶錯 mac 的請求不必再讀建立者的 access。
    if (!macMatches(macOf(secretOrThrow(), pre1.team.docId, parsed.ivId), parsed.mac)) {
      return { status: "INVALID" };
    }

    let creatorAccess = null;
    if (pre1.createdByUid) {
      try {
        creatorAccess = await createRulesAlignedAccess({
          db,
          access: await getCallerAccessContext({ auth: { uid: pre1.createdByUid } }),
          uid: pre1.createdByUid,
        });
      } catch (e) {
        creatorAccess = null;
      }
    }

    // 交易內重讀驗證（peek 一律成功回 status 不丟錯，除結構性錯誤外）。
    return await db.runTransaction(async (tx) => {
      const team = await getTeamDocByTeamIdInTransaction(tx, input.teamId);
      if (!team) throw new HttpsError("not-found", "TEAM_NOT_FOUND");
      const teamData = team.data || {};
      const teamDocId = team.docId;

      const ivRef = db.collection("teams").doc(teamDocId).collection("subgroupInvites").doc(parsed.ivId);
      const ivSnap = await tx.get(ivRef);
      if (!ivSnap.exists) return { status: "INVALID" };
      const iv = ivSnap.data() || {};

      const expectedMac = macOf(secretOrThrow(), teamDocId, parsed.ivId);
      if (!macMatches(expectedMac, parsed.mac)) return { status: "INVALID" };

      // TOCTOU：建立者若在兩次交易之間變了，一律回 INVALID。
      if (iv.createdByUid !== pre1.createdByUid) return { status: "INVALID" };

      const userSnap = await tx.get(db.collection("users").doc(callerUid));
      const userData = userSnap.exists ? (userSnap.data() || {}) : {};

      if (!isSubgroupTeamMemberUid(userData, teamData, teamDocId, callerUid)) {
        return { status: "NOT_MEMBER" };
      }

      if (iv.status === "revoked" || !canManage(creatorAccess, teamData, iv.createdByUid)) {
        return { status: "REVOKED" };
      }

      const nowMs = now().getTime();
      if (iv.expiresAtMs <= nowMs) return { status: "EXPIRED" };

      const sgRef = db.collection("teams").doc(teamDocId).collection("subgroups").doc(iv.sgId);
      const sgSnap = await tx.get(sgRef);
      if (!sgSnap.exists) return { status: "SUBGROUP_DELETED" };
      const sg = sgSnap.data() || {};
      const sgGenMs = typeof sg.gen?.toMillis === "function" ? sg.gen.toMillis() : null;
      if (sgGenMs !== iv.sgGen) return { status: "SUBGROUP_DELETED" };

      const memberUids = Array.isArray(sg.memberUids) ? sg.memberUids : [];
      const teamName = typeof teamData.name === "string" && teamData.name ? teamData.name : "俱樂部";
      const sgName = typeof sg.name === "string" && sg.name ? sg.name : iv.sgId;

      if (memberUids.includes(callerUid)) return { status: "ALREADY_MEMBER", teamName, sgName };
      if (memberUids.length >= SUBGROUP_MEMBER_MAX) return { status: "FULL", teamName, sgName };

      return {
        status: "OK",
        ivId: parsed.ivId,
        teamId: teamDocId,
        teamName,
        sgId: iv.sgId,
        sgName,
        expiresAtMs: iv.expiresAtMs,
      };
    }, { readOnly: true });
  }

  // §2.9 accept
  async function acceptInvite(callerUid, input) {
    if (!onlyKeys(input, ["action", "teamId", "sgi"])) throw bad("BAD_INPUT");
    if (typeof input.teamId !== "string" || !TEAM_ID_RE.test(input.teamId)) throw bad("BAD_INPUT");
    if (typeof input.sgi !== "string") throw bad("BAD_INPUT");

    const parsed = parseSgi(input.sgi);
    if (!parsed) throw new HttpsError("not-found", "INVITE_INVALID");

    // 交易前預讀（一次唯讀交易）：解析 teamDocId 並取 invite 的 createdByUid。
    const pre1 = await db.runTransaction(async (tx) => {
      const team = await getTeamDocByTeamIdInTransaction(tx, input.teamId);
      if (!team) return { team: null };
      const ivRef = db.collection("teams").doc(team.docId).collection("subgroupInvites").doc(parsed.ivId);
      const ivSnap = await tx.get(ivRef);
      if (!ivSnap.exists) return { team, invite: null };
      return { team, invite: ivSnap.data() || {} };
    }, { readOnly: true });

    if (!pre1.team) throw new HttpsError("not-found", "TEAM_NOT_FOUND");
    if (!pre1.invite) throw new HttpsError("not-found", "INVITE_INVALID");

    // 先比對 mac：帶錯 mac 的請求不必再讀建立者的 access。
    if (!macMatches(macOf(secretOrThrow(), pre1.team.docId, parsed.ivId), parsed.mac)) {
      throw new HttpsError("not-found", "INVITE_INVALID");
    }

    const createdByUid = pre1.invite.createdByUid;
    if (!createdByUid || typeof createdByUid !== "string") {
      throw new HttpsError("not-found", "INVITE_INVALID");
    }

    // 交易外算 creatorAccess（避免交易內重試重複讀）。
    const creatorAccess = await createRulesAlignedAccess({
      db,
      access: await getCallerAccessContext({ auth: { uid: createdByUid } }),
      uid: createdByUid,
    });

    // 交易外讀一次 operator 名稱。
    const operatorName = await readOperatorName(callerUid);

    return await db.runTransaction(async (tx) => {
      const team = await getTeamDocByTeamIdInTransaction(tx, input.teamId);
      if (!team) throw new HttpsError("not-found", "TEAM_NOT_FOUND");
      const teamData = team.data || {};
      const teamDocId = team.docId;

      // 重讀 invite（交易內驗證）。
      const ivRef = db.collection("teams").doc(teamDocId).collection("subgroupInvites").doc(parsed.ivId);
      const ivSnap = await tx.get(ivRef);
      if (!ivSnap.exists) throw new HttpsError("not-found", "INVITE_INVALID");
      const iv = ivSnap.data() || {};

      const expectedMac = macOf(secretOrThrow(), teamDocId, parsed.ivId);
      if (!macMatches(expectedMac, parsed.mac)) throw new HttpsError("not-found", "INVITE_INVALID");

      // TOCTOU：createdByUid 若在兩次交易之間變了，視為 INVALID。
      if (iv.createdByUid !== createdByUid) throw new HttpsError("not-found", "INVITE_INVALID");

      if (iv.status === "revoked" || !canManage(creatorAccess, teamData, iv.createdByUid)) {
        throw new HttpsError("failed-precondition", "INVITE_REVOKED");
      }

      const issuedAt = now();
      const nowMs = issuedAt.getTime();

      if (iv.expiresAtMs <= nowMs) {
        throw new HttpsError("failed-precondition", "INVITE_EXPIRED");
      }

      // 讀 subgroup；gen 必須相符。
      const sgRef = db.collection("teams").doc(teamDocId).collection("subgroups").doc(iv.sgId);
      const sgSnap = await tx.get(sgRef);
      if (!sgSnap.exists) throw new HttpsError("failed-precondition", "SUBGROUP_DELETED");
      const sg = sgSnap.data() || {};
      const sgGenMs = typeof sg.gen?.toMillis === "function" ? sg.gen.toMillis() : null;
      if (sgGenMs !== iv.sgGen) throw new HttpsError("failed-precondition", "SUBGROUP_DELETED");

      // G1：呼叫者必須為本隊成員（Admin SDK 繞過 Rules，交易內重做）。
      const userSnap = await tx.get(db.collection("users").doc(callerUid));
      const userData = userSnap.exists ? (userSnap.data() || {}) : {};
      if (!isSubgroupTeamMemberUid(userData, teamData, teamDocId, callerUid)) {
        throw new HttpsError("permission-denied", "NOT_MEMBER");
      }

      const memberUids = Array.isArray(sg.memberUids) ? sg.memberUids : [];
      const teamName = typeof teamData.name === "string" && teamData.name ? teamData.name : "俱樂部";
      const sgName = typeof sg.name === "string" && sg.name ? sg.name : iv.sgId;

      // 已是成員：不寫，回 ALREADY_MEMBER（G3 前置檢查）。
      if (memberUids.includes(callerUid)) {
        return { status: "ALREADY_MEMBER", sgId: iv.sgId, sgName, teamId: teamDocId, teamName };
      }

      // G2：容量上限（>= 200 就拒，第 201 人也會拒）。
      if (memberUids.length >= SUBGROUP_MEMBER_MAX) {
        throw new HttpsError("resource-exhausted", "SUBGROUP_FULL", { max: SUBGROUP_MEMBER_MAX });
      }

      // G3：恰為尾端追加一人、只動 memberUids／updatedAt。
      tx.update(sgRef, {
        memberUids: [...memberUids, callerUid],
        updatedAt: FieldValue.serverTimestamp(),
      });

      const opRef = db.collection("operationLogs")
        .doc(`op_${nowMs}_${Math.random().toString(36).slice(2, 8)}`);
      tx.set(opRef, {
        ...buildOperationLogPayload({
          operator: operatorName,
          type: "subgroup_invite_accept",
          typeName: "接受小組邀請",
          content: `「${teamName}」小組「${sgName}」加入成員`,
          now: issuedAt,
        }),
        actorUid: callerUid,
        source: "callable",
        teamDocId,
        sgId: iv.sgId,
        ivId: parsed.ivId,
      });

      return {
        status: "JOINED",
        sgId: iv.sgId,
        sgName,
        teamId: teamDocId,
        teamName,
        memberCount: memberUids.length + 1,
      };
    });
  }

  return async function handler(request) {
    const callerUid = request?.auth?.uid;
    if (!callerUid) throw new HttpsError("unauthenticated", "AUTH_REQUIRED");
    const input = request?.data;
    if (!isPlainObject(input)) throw bad("BAD_INPUT");
    if (env.SUBGROUP_INVITE_DISABLED === "true") throw pre("FEATURE_DISABLED");

    try {
      switch (input.action) {
        case "create": return await createInvite(callerUid, input);
        case "revoke": return await revokeInvite(callerUid, input);
        case "list":   return await listInvites(callerUid, input);
        case "peek":   return await peekInvite(callerUid, input);
        case "accept": return await acceptInvite(callerUid, input);
        default: throw bad("UNKNOWN_ACTION");
      }
    } catch (error) {
      if (error instanceof HttpsError) {
        // 只記 code，不記 sgi／mac／secret。預期內的拒絕記 info，只有 internal 記 error（顧問 §3.1248：
        // 否則部署後「ERROR 以上 0 筆」的檢查失去意義）。
        if (error.code === "internal") {
          logger.error?.(`[subgroupInvite] ${String(error.code)}`);
        } else {
          logger.info?.(`[subgroupInvite] ${String(error.code || "unknown")} ${String(error.message || "")}`);
        }
        throw error;
      }
      logger.error?.("[subgroupInvite] internal");
      throw new HttpsError("internal", "INTERNAL");
    }
  };
}

function createSubgroupInviteCallable({ onCall, ...deps }) {
  return onCall(
    { region: "asia-east1", timeoutSeconds: 30, secrets: [deps.hmacSecret] },
    createSubgroupInviteHandler(deps),
  );
}

module.exports = {
  createSubgroupInviteCallable,
  createSubgroupInviteHandler,
  parseSgi,
  macOf,
  macMatches,
  expiresAtFor,
  dayStartMs,
  minInviteExpireAt,
  canManageSubgroup,
  canManageSubgroupWith,
  isSubgroupTeamMemberUid,
};
