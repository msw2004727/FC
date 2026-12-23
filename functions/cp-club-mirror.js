"use strict";

/**
 * 賽事俱樂部鏡像（G4 方案 a，顧問 §3.372）：主站 (default) teams/{teamId} → asia-main cpClubs/{teamId}。
 *
 * 鏡像欄位：{ repUids, name, image, srcUpdatedAt }，俱樂部有教練時另加 coachUids（俱樂部小組第二段；空的就不寫，讀的一方缺值＝[]）。
 * captainUids／leaderUids：賽事名單 clubRole 快照（functions-cp roster-roles.ts 用；前端讀不到 cpClubs，asia-main Rules 第 688 行 read false）。
 * 寫入一律整份 set（不 merge），
 * 所以舊欄位（例如臨時 seed 的 seededBy）會被清掉。觸發器 onTeamWrittenForCompetitions 與
 * 回填腳本 functions/cp-club-mirror-backfill.js 共用本檔的純函式，全 repo 只有這一份實作。
 *
 * 代表定義＝主站 firestore.rules isCurrentUserTeamCaptainOrLeader：
 *   captainUid、creatorUid、ownerUid、leaderUid（是字串才算）＋ leaderUids（清單內的字串）；教練不算。
 * 防漂移：tests/unit/cp-club-mirror.test.js 比對 Rules 原文；共用向量 tests/fixtures/cp-rep-vectors.json
 * 同時跑本檔、Rules 模擬器（tests/firestore-rules/cp-rep-vectors-rules.test.js），
 * 新站 FC-B rep-clubs.ts:isClubRepresentative 另一個 repo，向量檔要複製過去（改一邊要同步另一邊）。
 *
 * 隊徽白名單移植自 functions-cp/src/cp/logo-hosts.ts 與 validate.ts:teamLogoOf（不同部署包、ESM TS，無法 require）；
 * 共用向量 tests/fixtures/cp-logo-vectors.json，兩邊改動要同步。
 */

const { isDeepStrictEqual } = require("util");
const { teamWriteNeedsProjMark, teamWriteNeedsSportMark, writeProjMarks, writeSportMark } = require("./club-comp-stats-marks");

const REGION = "asia-east1";
const CP_DATABASE_ID = "asia-main";
const CP_CLUBS_COLLECTION = "cpClubs";
const TEAMS_COLLECTION = "teams";
// 與 functions-cp/src/cp/context.ts TEAM_ID_RE 相同
const TEAM_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
// retry: true 的事件最長會被重送 7 天；超過 6 小時直接丟棄，交給回填腳本 --team 重同步。
const MAX_EVENT_AGE_MS = 6 * 60 * 60 * 1000;

const REP_STRING_FIELDS = Object.freeze(["captainUid", "creatorUid", "ownerUid", "leaderUid"]);
const REP_LIST_FIELD = "leaderUids";
const REP_FIELDS = Object.freeze([...REP_STRING_FIELDS, REP_LIST_FIELD]);
// 俱樂部小組第二段（計畫書 v3-4 甲）：教練＝主站 firestore.rules isCurrentUserTeamStaff 的 coachUids 分支（清單內的字串）；與代表分開存。
const COACH_LIST_FIELD = "coachUids";
const CAPTAIN_LIST_FIELD = "captainUids";
const LEADER_LIST_FIELD = "leaderUids";
const MIRROR_FIELDS = Object.freeze(["repUids", "name", "image", "srcUpdatedAt"]);
// 非必有欄位：coachUids、captainUids、leaderUids 只在非空時寫入
const MIRROR_OPTIONAL_FIELDS = Object.freeze([COACH_LIST_FIELD, CAPTAIN_LIST_FIELD, LEADER_LIST_FIELD]);
// 基礎 content 欄位；可選欄位由 mirrorContentFieldsForDoc 依計畫動態加入
const MIRROR_CONTENT_FIELDS = Object.freeze(["image", "name", "repUids"]);
const MIRROR_CONTENT_FIELDS_WITH_COACHES = Object.freeze(["coachUids", "image", "name", "repUids"]);
// 俱樂部隊徽欄位，順序同俱樂部詳情頁 _getTeamDetailAvatarUrl（A team-detail-render.js、FC-B TeamDetailV2Header.tsx）
const TEAM_AVATAR_FIELDS = Object.freeze(["avatarUrl", "logoUrl", "logo", "avatar"]);
// 觸發器的投影：這些欄位都沒變（且不是建立／刪除）就 0 讀 0 寫直接結束
const PROJECTION_FIELDS = Object.freeze([...REP_FIELDS, COACH_LIST_FIELD, "name", ...TEAM_AVATAR_FIELDS, "image", "imageVariants"]);
// 2026-11-27 顧問 §3.921：先取俱樂部隊徽 avatarUrl 等四欄，都不合格才退回封面（原 D9 只取封面，只設隊徽的俱樂部在賽事沒有隊徽）
// 主站畫面 _getTeamImageUrl(team, 'card')（js/modules/image-upload.js _getImageVariantUrl）的順序
const IMAGE_VARIANT_ORDER = Object.freeze(["card", "cover"]);

// ── 隊徽白名單（移植自 functions-cp/src/cp/logo-hosts.ts）──────────────────────
const LOGO_HOST = "firebasestorage.googleapis.com";
const BUCKET_RE = /^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/;
// 移植自 functions-cp/src/cp/validate.ts
const TEAM_LOGO_MAX = 1200;
const TEAM_LOGO_RE = /^https:\/\/[!-~]+$/;

/** 允許的 bucket 清單：CP_LOGO_BUCKETS（逗號分隔）＋ FIREBASE_CONFIG.storageBucket；都沒有就空（fail-closed）。 */
function allowedLogoBuckets(env = process.env) {
  const out = new Set();
  for (const b of String(env.CP_LOGO_BUCKETS ?? "").split(",")) {
    const t = b.trim();
    if (BUCKET_RE.test(t)) out.add(t);
  }
  try {
    const cfg = env.FIREBASE_CONFIG ? JSON.parse(env.FIREBASE_CONFIG) : null;
    const b = typeof cfg?.storageBucket === "string" ? cfg.storageBucket.trim() : "";
    if (BUCKET_RE.test(b)) out.add(b);
  } catch {
    // FIREBASE_CONFIG 格式不對：當成沒有，不放寬
  }
  return [...out];
}

/** 網址是否為白名單 bucket 的 Firebase Storage 下載網址（已正規化的字串）。 */
function isAllowedLogoUrl(url, buckets) {
  if (!Array.isArray(buckets) || buckets.length === 0) return false;
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.hostname !== LOGO_HOST || u.port !== "" || u.username !== "" || u.password !== "") return false;
  const m = /^\/v0\/b\/([^/]+)\/o\/[^/]+/.exec(u.pathname);
  if (!m) return false;
  let bucket;
  try {
    bucket = decodeURIComponent(m[1]);
  } catch {
    return false;
  }
  return buckets.includes(bucket);
}

/**
 * 隊徽不合格的原因；合格回 null。分類只給回填 dry-run 統計用：
 * none＝沒有值、format＝非字串／過長／格式錯、not-allowed＝不是白名單 bucket 的 Storage 網址。
 */
function logoRejectReason(raw, buckets) {
  if (raw === undefined || raw === null || raw === "") return "none";
  if (typeof raw !== "string") return "format";
  const s = raw.normalize("NFKC").trim();
  if (s.length === 0) return "none";
  if (s.length > TEAM_LOGO_MAX || !TEAM_LOGO_RE.test(s)) return "format";
  if (!isAllowedLogoUrl(s, buckets)) return "not-allowed";
  return null;
}

/** 與 functions-cp validate.ts:teamLogoOf 同規則：合格回正規化字串，否則 null。 */
function teamLogoOf(raw, buckets) {
  if (logoRejectReason(raw, buckets) !== null) return null;
  return raw.normalize("NFKC").trim();
}

/** 隊徽候選：avatarUrl → logoUrl → logo → avatar → imageVariants.card → imageVariants.cover → image。 */
function teamImageCandidates(teamData) {
  if (!teamData || typeof teamData !== "object") return [];
  const variants = teamData.imageVariants && typeof teamData.imageVariants === "object" && !Array.isArray(teamData.imageVariants)
    ? teamData.imageVariants
    : {};
  return [...TEAM_AVATAR_FIELDS.map((key) => teamData[key]), ...IMAGE_VARIANT_ORDER.map((key) => variants[key]), teamData.image];
}

/**
 * 選隊徽：照 avatarUrl → logoUrl → logo → avatar → imageVariants.card → imageVariants.cover → image 的順序，
 * 取「第一個通過白名單」的網址（不是第一個有值的）；都不過回 null。
 * reason 只給回填統計：ok／none／format／not-allowed（取第一個有值候選的不合格原因）。
 */
function pickTeamImage(teamData, buckets) {
  let firstReason = null;
  for (const raw of teamImageCandidates(teamData)) {
    const reason = logoRejectReason(raw, buckets);
    if (reason === null) return { image: teamLogoOf(raw, buckets), reason: "ok" };
    if (reason !== "none" && firstReason === null) firstReason = reason;
  }
  return { image: null, reason: firstReason || "none" };
}

// ── 代表 ────────────────────────────────────────────────────────────────
/** 主站 Rules 代表 uid：非空字串才收，去重、排序（只為比對穩定）。沒有代表回 []。 */
function repUidsFromTeam(teamData) {
  const out = new Set();
  if (!teamData || typeof teamData !== "object") return [];
  for (const field of REP_STRING_FIELDS) {
    const v = teamData[field];
    if (typeof v === "string" && v.length > 0) out.add(v);
  }
  const list = teamData[REP_LIST_FIELD];
  if (Array.isArray(list)) {
    for (const v of list) {
      if (typeof v === "string" && v.length > 0) out.add(v);
    }
  }
  return [...out].sort();
}

/** 教練 uid：coachUids 清單內的非空字串，去重、排序。不是清單或沒有教練回 []。 */
function coachUidsFromTeam(teamData) {
  if (!teamData || typeof teamData !== "object") return [];
  const list = teamData[COACH_LIST_FIELD];
  if (!Array.isArray(list)) return [];
  const out = new Set();
  for (const v of list) {
    if (typeof v === "string" && v.length > 0) out.add(v);
  }
  return [...out].sort();
}

// ── 主席、經理（賽事名單 clubRole 快照）────────────────────────────────────
/**
 * 主席 uid：與前端 FC-B inviterRoleLabel 一致。
 * captainUid 的字串 trim 後非空 → 只收 captainUid 原值（不 trim；且必須是非空字串）；
 * 否則收 creatorUid、ownerUid 的非空字串。去重、排序。
 */
function captainUidsFromTeam(teamData) {
  const data = teamData && typeof teamData === "object" ? teamData : {};
  const captainUid = data.captainUid;
  if (String(captainUid ?? "").trim().length > 0) {
    return typeof captainUid === "string" && captainUid.length > 0 ? [captainUid] : [];
  }
  const out = new Set();
  for (const field of ["creatorUid", "ownerUid"]) {
    const v = data[field];
    if (typeof v === "string" && v.length > 0) out.add(v);
  }
  return [...out].sort();
}

/** 經理 uid：leaderUid（非空字串）＋ leaderUids 清單內非空字串，去重、排序。 */
function leaderUidsFromTeam(teamData) {
  const data = teamData && typeof teamData === "object" ? teamData : {};
  const out = new Set();
  const single = data.leaderUid;
  if (typeof single === "string" && single.length > 0) out.add(single);
  const list = data.leaderUids;
  if (Array.isArray(list)) {
    for (const v of list) {
      if (typeof v === "string" && v.length > 0) out.add(v);
    }
  }
  return [...out].sort();
}

/**
 * 鏡像內容（不含 srcUpdatedAt）。name：非空字串原樣（不 trim），否則 null。
 * coachUids／captainUids／leaderUids 只在非空時出現（沒有的俱樂部，內容與加欄位前完全相同）。
 */
function clubMirrorFromTeam(teamData, { buckets } = {}) {
  const data = teamData && typeof teamData === "object" ? teamData : {};
  const coachUids = coachUidsFromTeam(data);
  const captainUids = captainUidsFromTeam(data);
  const leaderUids = leaderUidsFromTeam(data);
  return {
    repUids: repUidsFromTeam(data),
    ...(coachUids.length > 0 ? { coachUids } : {}),
    ...(captainUids.length > 0 ? { captainUids } : {}),
    ...(leaderUids.length > 0 ? { leaderUids } : {}),
    name: typeof data.name === "string" && data.name.length > 0 ? data.name : null,
    image: pickTeamImage(data, buckets).image,
  };
}

/** 計畫中的教練清單（沒有＝[]）。 */
function plannedCoachUids(doc) {
  return doc && Array.isArray(doc.coachUids) ? doc.coachUids : [];
}

/** 計畫中的主席清單（沒有＝[]）。 */
function plannedCaptainUids(doc) {
  return doc && Array.isArray(doc.captainUids) ? doc.captainUids : [];
}

/** 計畫中的經理清單（沒有＝[]）。 */
function plannedLeaderUids(doc) {
  return doc && Array.isArray(doc.leaderUids) ? doc.leaderUids : [];
}

/** 寫進 cpClubs 的文件本體（不含 srcUpdatedAt）：可選清單非空才帶。 */
function mirrorWriteBody(doc) {
  return {
    repUids: doc.repUids,
    ...(plannedCoachUids(doc).length > 0 ? { coachUids: doc.coachUids } : {}),
    ...(plannedCaptainUids(doc).length > 0 ? { captainUids: doc.captainUids } : {}),
    ...(plannedLeaderUids(doc).length > 0 ? { leaderUids: doc.leaderUids } : {}),
    name: doc.name,
    image: doc.image,
  };
}

function sameSortedList(existing, planned) {
  if (!Array.isArray(existing) || existing.length !== planned.length) return false;
  const sorted = [...existing].sort();
  return sorted.every((v, i) => v === planned[i]);
}

/** 依計畫文件實際有哪些可選欄位，算出應有的 content key 集合（排序後比對）。 */
function mirrorContentFieldsForDoc(doc) {
  const keys = [...MIRROR_CONTENT_FIELDS];
  for (const field of MIRROR_OPTIONAL_FIELDS) {
    const v = doc && doc[field];
    if (Array.isArray(v) && v.length > 0) keys.push(field);
  }
  return keys.sort();
}

/**
 * 既有鏡像是否要重寫：不存在 → 寫；欄位名集合（去掉 srcUpdatedAt）不是計畫應有的 key 集合
 * （依 coachUids／captainUids／leaderUids 實際非空與否動態決定；例如多了 seededBy）→ 寫；
 * 內容不同 → 寫。srcUpdatedAt 不參與比對。
 */
function needsWrite(existingData, planned) {
  if (!existingData || typeof existingData !== "object") return true;
  const plannedCoaches = plannedCoachUids(planned);
  const plannedCaptains = plannedCaptainUids(planned);
  const plannedLeaders = plannedLeaderUids(planned);
  const keys = Object.keys(existingData).filter((key) => key !== "srcUpdatedAt").sort();
  const wantKeys = mirrorContentFieldsForDoc(planned);
  if (!isDeepStrictEqual(keys, wantKeys)) return true;
  if (!sameSortedList(existingData.repUids, planned.repUids)) return true;
  if (plannedCoaches.length > 0 && !sameSortedList(existingData.coachUids, plannedCoaches)) return true;
  if (plannedCaptains.length > 0 && !sameSortedList(existingData.captainUids, plannedCaptains)) return true;
  if (plannedLeaders.length > 0 && !sameSortedList(existingData.leaderUids, plannedLeaders)) return true;
  return existingData.name !== planned.name || existingData.image !== planned.image;
}

/**
 * 觸發器與回填共用的決策（D4）：
 * - 主站隊伍不存在：鏡像存在 → delete；否則 none。
 * - 主站隊伍存在、鏡像不存在、沒有代表 → skip-no-reps（從未建過鏡像的無代表隊不寫）。
 * - 其他：needsWrite 為真 → set（含已有鏡像但代表全被移除 → 寫 repUids: []），否則 none。
 */
function planMirrorAction({ teamExists, teamData, mirrorExists, mirrorData, buckets }) {
  if (!teamExists) return { action: mirrorExists ? "delete" : "none", doc: null };
  const doc = clubMirrorFromTeam(teamData, { buckets });
  if (!mirrorExists && doc.repUids.length === 0) return { action: "skip-no-reps", doc: null };
  if (mirrorExists && !needsWrite(mirrorData, doc)) return { action: "none", doc };
  return { action: "set", doc };
}

function projectTeamForMirror(data) {
  const out = {};
  if (!data || typeof data !== "object") return out;
  for (const field of PROJECTION_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(data, field)) out[field] = data[field];
  }
  return out;
}

/** 遮罩 teamId：只留前 13 碼（tm_ 加時間戳前 10 碼），不留亂數尾碼。 */
function maskTeamId(teamId) {
  const id = String(teamId || "");
  return id.length <= 13 ? `${id.slice(0, 4)}…` : `${id.slice(0, 13)}…`;
}

// 需要人處理的錯誤（多半是 IAM 或資料庫不存在）：除了一般失敗 log，另記一行固定前綴的告警方便搜尋。
const ACCESS_ALERT_PREFIX = "[CP_CLUB_MIRROR_ACCESS_ALERT]";
const ACCESS_ALERT_CODES = new Map([
  [7, "PERMISSION_DENIED"], ["permission-denied", "PERMISSION_DENIED"], ["PERMISSION_DENIED", "PERMISSION_DENIED"],
  [5, "NOT_FOUND"], ["not-found", "NOT_FOUND"], ["NOT_FOUND", "NOT_FOUND"],
]);

/** 錯誤訊息寫進 log 前遮罩：teamId 原文、文件路徑（含 projects/…/documents/ 全路徑）一律換成遮罩版。 */
function sanitizeErrorMessage(message, teamId) {
  // 先遮罩全文、最後才截斷（取代原「先截 500」：teamId 跨在截斷邊界時，半截不會被整段比對遮掉，複審 P3）
  let text = String(message || "");
  text = text.replace(/projects\/[^\s"'`]*?\/documents\/[^\s"'`]+/g, "<doc-path>");
  text = text.replace(/\b(teams|cpClubs)\/[^\s"'`/]+/g, (_m, col) => `${col}/<id>`);
  if (typeof teamId === "string" && teamId.length > 0) text = text.split(teamId).join(maskTeamId(teamId));
  return text.slice(0, 300);
}

function eventAgeMs(event, nowMs) {
  const eventMs = Date.parse(String(event?.time || ""));
  return Number.isFinite(eventMs) ? Math.max(0, nowMs - eventMs) : 0;
}

/**
 * 觸發器 handler（可注入，供單元測試與模擬器測試直接呼叫）。
 * 冪等：不信事件 payload，在 asia-main transaction 內先讀鏡像、再重讀主站 teams 現況後決定；
 * 結果只由主站現況決定。Firestore 讀寫失敗記 error 後重拋，讓平台重試（retry: true）。
 */
function createOnTeamWrittenForCompetitionsHandler({
  db,
  getCpDb,
  FieldValue,
  logger,
  env = process.env,
  now = () => Date.now(),
  markClubStatsProj = null,
  markClubStatsSport = null,
}) {
  let warnedEmptyBuckets = false;
  return async (event) => {
    const teamId = event?.params?.teamId;
    if (typeof teamId !== "string" || !TEAM_ID_RE.test(teamId)) {
      logger.warn("[onTeamWrittenForCompetitions] bad teamId, skipped", { teamId: maskTeamId(teamId) });
      return { status: "bad-id" };
    }
    const ageMs = eventAgeMs(event, now());
    if (ageMs > MAX_EVENT_AGE_MS) {
      logger.warn("[onTeamWrittenForCompetitions] stale event dropped; resync with backfill --team", {
        teamId: maskTeamId(teamId),
        ageMinutes: Math.round(ageMs / 60000),
      });
      return { status: "stale" };
    }
    const before = event?.data?.before;
    const after = event?.data?.after;
    // 俱樂部賽事數據（顧問 §3.1365 第 2 點）：不另開 teams 觸發器，併在這裡；先比成員判斷欄位，沒變 0 讀 0 寫。
    if (typeof markClubStatsProj === "function"
      && teamWriteNeedsProjMark(!!before?.exists, before?.exists ? before.data() : null, !!after?.exists, after?.exists ? after.data() : null)) {
      try {
        await markClubStatsProj(teamId);
      } catch (err) {
        logger.error("[onTeamWrittenForCompetitions] club stats proj mark failed; will retry", {
          teamId: maskTeamId(teamId),
          code: err?.code ?? null,
          message: sanitizeErrorMessage(err?.message || err, teamId),
        });
        throw err;
      }
    }
    // 改運動：賽事數據只計相同運動，要重算這個俱樂部的每場賽事（functions-cp 工作者分批展開）。
    if (typeof markClubStatsSport === "function"
      && teamWriteNeedsSportMark(!!before?.exists, before?.exists ? before.data() : null, !!after?.exists, after?.exists ? after.data() : null)) {
      try {
        await markClubStatsSport(teamId);
      } catch (err) {
        logger.error("[onTeamWrittenForCompetitions] club stats sport mark failed; will retry", {
          teamId: maskTeamId(teamId),
          code: err?.code ?? null,
          message: sanitizeErrorMessage(err?.message || err, teamId),
        });
        throw err;
      }
    }
    if (before?.exists && after?.exists
      && isDeepStrictEqual(projectTeamForMirror(before.data()), projectTeamForMirror(after.data()))) {
      return { status: "unchanged" };
    }

    const buckets = allowedLogoBuckets(env);
    if (buckets.length === 0 && !warnedEmptyBuckets) {
      warnedEmptyBuckets = true;
      logger.error("[onTeamWrittenForCompetitions] logo bucket allowlist is empty; image will be null", {
        hint: "set CP_LOGO_BUCKETS",
      });
    }

    const cpDb = getCpDb();
    const mirrorRef = cpDb.collection(CP_CLUBS_COLLECTION).doc(teamId);
    const teamRef = db.collection(TEAMS_COLLECTION).doc(teamId);
    try {
      const result = await cpDb.runTransaction(async (tx) => {
        // 先讀鏡像（transaction 內），再讀主站現況：並發事件之間不會用舊的主站狀態蓋掉新的鏡像。
        const mirrorSnap = await tx.get(mirrorRef);
        const teamSnap = await teamRef.get();
        const plan = planMirrorAction({
          teamExists: teamSnap.exists,
          teamData: teamSnap.exists ? teamSnap.data() : null,
          mirrorExists: mirrorSnap.exists,
          mirrorData: mirrorSnap.exists ? mirrorSnap.data() : null,
          buckets,
        });
        if (plan.action === "delete") {
          tx.delete(mirrorRef);
        } else if (plan.action === "set") {
          tx.set(mirrorRef, { ...mirrorWriteBody(plan.doc), srcUpdatedAt: FieldValue.serverTimestamp() });
        }
        return {
          action: plan.action,
          created: plan.action === "set" && !mirrorSnap.exists,
          repCount: plan.doc ? plan.doc.repUids.length : 0,
          coachCount: plannedCoachUids(plan.doc).length,
        };
      });
      if (result.action === "set" || result.action === "delete") {
        logger.info("[onTeamWrittenForCompetitions] mirror written", {
          teamId: maskTeamId(teamId),
          action: result.action === "set" ? (result.created ? "create" : "update") : "delete",
          repCount: result.repCount,
          coachCount: result.coachCount,
        });
      }
      return { status: result.action };
    } catch (err) {
      const code = err?.code ?? null;
      logger.error("[onTeamWrittenForCompetitions] mirror sync failed; will retry", {
        teamId: maskTeamId(teamId),
        code,
        message: sanitizeErrorMessage(err?.message || err, teamId),
      });
      const alert = ACCESS_ALERT_CODES.get(code);
      if (alert) {
        logger.error(`${ACCESS_ALERT_PREFIX} ${alert} on cross-database mirror sync; check IAM / asia-main database`, {
          teamId: maskTeamId(teamId),
          code,
        });
      }
      throw err;
    }
  };
}

const TRIGGER_OPTIONS = Object.freeze({
  region: REGION,
  document: `${TEAMS_COLLECTION}/{teamId}`,
  database: "(default)",
  memory: "256MiB",
  cpu: "gcf_gen1",
  timeoutSeconds: 60,
  maxInstances: 2,
  retry: true,
});

function createCpClubMirrorExports({ onDocumentWritten, db, getFirestore, FieldValue, logger }) {
  let cpDb = null;
  const getCpDb = () => {
    if (!cpDb) cpDb = getFirestore(CP_DATABASE_ID);
    return cpDb;
  };
  const markClubStatsProj = (teamId) => writeProjMarks(getCpDb(), FieldValue, [teamId]);
  const markClubStatsSport = (teamId) => writeSportMark(getCpDb(), FieldValue, teamId);
  return {
    onTeamWrittenForCompetitions: onDocumentWritten(
      { ...TRIGGER_OPTIONS },
      createOnTeamWrittenForCompetitionsHandler({ db, getCpDb, FieldValue, logger, markClubStatsProj, markClubStatsSport }),
    ),
  };
}

module.exports = {
  ACCESS_ALERT_PREFIX,
  CAPTAIN_LIST_FIELD,
  COACH_LIST_FIELD,
  CP_CLUBS_COLLECTION,
  CP_DATABASE_ID,
  IMAGE_VARIANT_ORDER,
  LEADER_LIST_FIELD,
  LOGO_HOST,
  MAX_EVENT_AGE_MS,
  MIRROR_CONTENT_FIELDS,
  MIRROR_CONTENT_FIELDS_WITH_COACHES,
  MIRROR_FIELDS,
  MIRROR_OPTIONAL_FIELDS,
  PROJECTION_FIELDS,
  REP_FIELDS,
  REP_LIST_FIELD,
  REP_STRING_FIELDS,
  TEAM_AVATAR_FIELDS,
  TEAMS_COLLECTION,
  TEAM_ID_RE,
  TEAM_LOGO_MAX,
  TRIGGER_OPTIONS,
  allowedLogoBuckets,
  clubMirrorFromTeam,
  captainUidsFromTeam,
  coachUidsFromTeam,
  leaderUidsFromTeam,
  createCpClubMirrorExports,
  createOnTeamWrittenForCompetitionsHandler,
  isAllowedLogoUrl,
  logoRejectReason,
  maskTeamId,
  mirrorWriteBody,
  needsWrite,
  pickTeamImage,
  planMirrorAction,
  plannedCaptainUids,
  plannedCoachUids,
  plannedLeaderUids,
  projectTeamForMirror,
  repUidsFromTeam,
  sanitizeErrorMessage,
  teamImageCandidates,
  teamLogoOf,
};
