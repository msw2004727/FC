"use strict";

/**
 * 刪除帳號執行器：步驟 recompute 的處理函式（W7 recompute；尚未接線，index.js 未動）。
 *
 * 裁定出處：顧問 §3.1802 第 2 項（先等既有人數重算觸發，等待約 25 小時，期限過後本人的鍵還在才轉需人工；等待起點存在 execScanCursor）、第 3 項（營運摘要 main.ops-summary 等下一次每日彙總、逾時才轉需人工）；
 * §3.1788 第 1、4 點（重查為準、冪等、每位置每輪讀數上限）。
 *
 * 本檔不 require 任何 firebase 套件；db、FieldPath、now 由 deps 注入。
 * 本檔不寫 log；錯誤只帶 code，不含 uid、路徑或文件 id。
 */

const RECOMPUTE_LOCATIONS = Object.freeze({
  "main.club-comp-members": "club_comp_members",
  "main.ops-summary": "ops_summary",
});
const RECOMPUTE_WAIT_LIMIT_MS = 25 * 60 * 60 * 1000;
const RECOMPUTE_PAGE_SIZE = 300;
const RECOMPUTE_PAGE_RESERVE_MS = 15 * 1000;
const CLUB_COMP_MAX_TEAMS = 100;

function isValidUid(uid) {
  return (
    typeof uid === "string" &&
    uid.length >= 1 &&
    uid.length <= 128 &&
    !uid.includes("/") &&
    uid.trim() === uid
  );
}

function makeHandlerError(code) {
  const error = new Error("recompute handler failed");
  error.code = code;
  return error;
}

function sanitizeError(error, uid) {
  let code = "internal";
  if (
    error &&
    typeof error.code === "string" &&
    error.code.length > 0
  ) {
    code = error.code;
  }
  if (
    code.includes("/") ||
    (typeof uid === "string" && uid.length > 0 && code.includes(uid))
  ) {
    code = "internal";
  }
  const sanitized = new Error("recompute handler failed");
  sanitized.code = code;
  return sanitized;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function hasMemberKey(data, uid) {
  if (!data || typeof data !== "object") return false;
  const members = data.members;
  return (
    members !== null &&
    typeof members === "object" &&
    !Array.isArray(members) &&
    hasOwn(members, uid)
  );
}

function canHandleRecompute(entry) {
  return (
    entry !== null &&
    typeof entry === "object" &&
    entry.db === "main" &&
    typeof entry.id === "string" &&
    hasOwn(RECOMPUTE_LOCATIONS, entry.id)
  );
}

const CLUB_COMP_MEMBERS_FALLBACK = Object.freeze({
  phase: "scan",
  after: null,
  teamIds: [],
});

function normalizeClubCompCursor(raw, nowMs) {
  const fallback = {
    v: 1,
    phase: CLUB_COMP_MEMBERS_FALLBACK.phase,
    after: CLUB_COMP_MEMBERS_FALLBACK.after,
    teamIds: CLUB_COMP_MEMBERS_FALLBACK.teamIds.slice(),
    waitingSince: nowMs,
  };

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fallback;
  if (raw.v !== 1) return fallback;
  if (raw.phase !== "scan" && raw.phase !== "wait") return fallback;
  if (
    !Array.isArray(raw.teamIds) ||
    raw.teamIds.length > CLUB_COMP_MAX_TEAMS ||
    !raw.teamIds.every(
      (id) => typeof id === "string" && id.length > 0 && !id.includes("/")
    )
  ) {
    return fallback;
  }
  if (
    typeof raw.waitingSince !== "number" ||
    !Number.isFinite(raw.waitingSince) ||
    raw.waitingSince < 0 ||
    raw.waitingSince > nowMs
  ) {
    return fallback;
  }
  if (!(raw.after === null || typeof raw.after === "string")) return fallback;

  return {
    v: 1,
    phase: raw.phase,
    after: raw.after,
    teamIds: raw.teamIds.slice(),
    waitingSince: raw.waitingSince,
  };
}

function normalizeOpsSummaryCursor(raw, nowMs) {
  const fallback = { v: 1, waitingSince: nowMs };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fallback;
  if (raw.v !== 1) return fallback;
  if (
    typeof raw.waitingSince !== "number" ||
    !Number.isFinite(raw.waitingSince) ||
    raw.waitingSince < 0 ||
    raw.waitingSince > nowMs
  ) {
    return fallback;
  }
  return { v: 1, waitingSince: raw.waitingSince };
}

function timeInsufficient(nowMs, deadlineMs) {
  return nowMs + RECOMPUTE_PAGE_RESERVE_MS >= deadlineMs;
}

function createRecomputeHandler(deps) {
  if (!deps || typeof deps !== "object") {
    throw new TypeError("createRecomputeHandler: deps is required");
  }
  if (!deps.db || !deps.FieldPath || typeof deps.now !== "function") {
    throw new TypeError(
      "createRecomputeHandler: deps needs db, FieldPath, and now"
    );
  }

  const db = deps.db;
  const FieldPath = deps.FieldPath;
  const now = deps.now;

  async function handleClubCompMembers(uid, ctx) {
    const maxReads = ctx.limits.maxReads;
    const deadlineMs = ctx.deadlineMs;
    let reads = 0;
    let cursor = normalizeClubCompCursor(ctx.scanCursor, now());

    if (cursor.phase === "scan") {
      for (;;) {
        if (timeInsufficient(now(), deadlineMs) || maxReads - reads < 1) {
          return {
            done: false,
            reads,
            writes: 0,
            scanCursor: cursor,
          };
        }

        const remainingReads = maxReads - reads;
        const pageSize = Math.max(
          1,
          Math.min(RECOMPUTE_PAGE_SIZE, remainingReads)
        );

        let query = db
          .collection("clubCompMembers")
          .orderBy(FieldPath.documentId());
        if (cursor.after !== null) {
          query = query.startAfter(cursor.after);
        }
        query = query.limit(pageSize);

        const snapshot = await query.get();
        const docs = Array.isArray(snapshot.docs) ? snapshot.docs : [];
        reads += Math.max(1, docs.length);

        const teamIds = cursor.teamIds.slice();
        let after = cursor.after;

        for (const doc of docs) {
          const data = typeof doc.data === "function" ? doc.data() : undefined;
          if (hasMemberKey(data, uid)) {
            if (!teamIds.includes(doc.id)) {
              teamIds.push(doc.id);
              if (teamIds.length > CLUB_COMP_MAX_TEAMS) {
                throw makeHandlerError("club_comp_members_too_many");
              }
            }
          }
          after = doc.id;
        }

        cursor = {
          v: 1,
          phase: "scan",
          after,
          teamIds,
          waitingSince: cursor.waitingSince,
        };

        if (docs.length < pageSize) {
          if (teamIds.length === 0) {
            return { done: true, reads, writes: 0 };
          }

          const waitCursor = {
            v: 1,
            phase: "wait",
            after: null,
            teamIds,
            waitingSince: cursor.waitingSince,
          };
          return {
            done: false,
            reads,
            writes: 0,
            scanCursor: waitCursor,
          };
        }
      }
    }

    if (
      maxReads - reads < cursor.teamIds.length ||
      timeInsufficient(now(), deadlineMs)
    ) {
      return {
        done: false,
        reads,
        writes: 0,
        scanCursor: cursor,
      };
    }

    const refs = cursor.teamIds.map((id) =>
      db.collection("clubCompMembers").doc(id)
    );
    const snapshots = await db.getAll(...refs);
    reads += cursor.teamIds.length;

    const remaining = [];
    for (let i = 0; i < cursor.teamIds.length; i += 1) {
      const snapshot = snapshots[i];
      if (
        snapshot &&
        snapshot.exists &&
        hasMemberKey(
          typeof snapshot.data === "function" ? snapshot.data() : undefined,
          uid
        )
      ) {
        remaining.push(cursor.teamIds[i]);
      }
    }

    if (remaining.length === 0) {
      return { done: true, reads, writes: 0 };
    }

    if (now() - cursor.waitingSince >= RECOMPUTE_WAIT_LIMIT_MS) {
      throw makeHandlerError("club_comp_members_not_recomputed");
    }

    return {
      done: false,
      reads,
      writes: 0,
      scanCursor: {
        v: 1,
        phase: "wait",
        after: null,
        teamIds: remaining,
        waitingSince: cursor.waitingSince,
      },
    };
  }

  async function handleOpsSummary(uid, ctx) {
    const maxReads = ctx.limits.maxReads;
    const deadlineMs = ctx.deadlineMs;
    const cursor = normalizeOpsSummaryCursor(ctx.scanCursor, now());

    if (maxReads < 1 || timeInsufficient(now(), deadlineMs)) {
      return {
        done: false,
        reads: 0,
        writes: 0,
        scanCursor: cursor,
      };
    }

    const snapshot = await db
      .collection("opsSummary")
      .doc("noshow")
      .get();
    const reads = 1;
    const exists = Boolean(snapshot && snapshot.exists);
    const data =
      exists && typeof snapshot.data === "function"
        ? snapshot.data()
        : undefined;

    if (
      !exists ||
      !data ||
      typeof data !== "object" ||
      !Array.isArray(data.attention)
    ) {
      return { done: true, reads, writes: 0 };
    }

    const stillPresent = data.attention.some(
      (item) =>
        item !== null &&
        typeof item === "object" &&
        item.uid === uid
    );
    if (!stillPresent) {
      return { done: true, reads, writes: 0 };
    }

    const generatedAtMs = data.generatedAtMs;
    if (
      typeof generatedAtMs === "number" &&
      Number.isFinite(generatedAtMs) &&
      generatedAtMs >= cursor.waitingSince
    ) {
      throw makeHandlerError("ops_summary_not_recomputed");
    }

    if (now() - cursor.waitingSince >= RECOMPUTE_WAIT_LIMIT_MS) {
      throw makeHandlerError("ops_summary_not_recomputed");
    }

    return {
      done: false,
      reads,
      writes: 0,
      scanCursor: cursor,
    };
  }

  return async function handle(ctx) {
    try {
      const uid = ctx && ctx.uid;
      if (!isValidUid(uid)) {
        throw makeHandlerError("invalid_uid");
      }

      const locationId = ctx && ctx.locationId;
      if (
        typeof locationId !== "string" ||
        !hasOwn(RECOMPUTE_LOCATIONS, locationId)
      ) {
        throw makeHandlerError("not_recompute_location");
      }

      const locationKind = RECOMPUTE_LOCATIONS[locationId];
      if (locationKind === "club_comp_members") {
        return await handleClubCompMembers(uid, ctx);
      }
      if (locationKind === "ops_summary") {
        return await handleOpsSummary(uid, ctx);
      }

      throw makeHandlerError("not_recompute_location");
    } catch (error) {
      throw sanitizeError(error, ctx && ctx.uid);
    }
  };
}

module.exports = {
  RECOMPUTE_LOCATIONS,
  RECOMPUTE_WAIT_LIMIT_MS,
  RECOMPUTE_PAGE_SIZE,
  RECOMPUTE_PAGE_RESERVE_MS,
  CLUB_COMP_MAX_TEAMS,
  canHandleRecompute,
  createRecomputeHandler,
};
