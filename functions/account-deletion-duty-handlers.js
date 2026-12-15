"use strict";

/**
 * 刪除帳號執行器步驟 ③④ 的處理函式（W7-7，仍未接線）。
 * 設計裁定出處：顧問 §3.1788 第 1、2、4 點、§3.1789（轉給第一位有效委託人）、§3.1793（新主辦同一筆寫入移出委託人名單）；設計書 3a-wiring-design 3.2 ③④。
 * 取消報名只呼叫注入的既有外殼（functions/index.js cancelEventRegistrationsForAccountDeletion，R-REG 鎖定域不在本檔重寫）；外殼交易內讀數不計入本檔 reads，以每輪呼叫次數上限限制。
 * 錯誤只帶 code，不含 uid、路徑或文件 id；本檔只在賽事庫排入文件寫入失敗時記 warn（案號＋錯誤碼，deps.logger 選填）。
 * transfer_ownership 步驟的 `main.pm-groups.owner`：擁有者是本人且有其他成員 → 同一交易移交給最早加入的有效成員並寄站內信；找不到有效成員轉需人工；只剩本人（或已軟刪除、沒有成員）→ 整組連子集合刪除；不寫群組系統訊息（顧問 §3.1802 第 1 項）。
 */

const {
  readCpRemovalJobStatus,
  createCpRemovalRequest,
  readCpRemovalRequestStatus,
} = require("./account-deletion-cleanup");
const { buildInboxMessageDoc } = require("./inbox-message-doc");
const { classifyEventTiming, EVENT_TIMING } = require("./account-deletion-deidentify");

const DUTY_LOCATIONS = Object.freeze({
  "main.registrations.active": "cancel_registrations",
  "main.events.host-active": "transfer_host",
  "main.pm-groups.owner": "group_owner",
  "cp.removal-job": "cp_removal_wait",
});

const ACTIVE_EVENT_STATUSES = Object.freeze(["upcoming", "open", "full"]);
const DUTY_PAGE_SIZE = 100;
const DUTY_PAGE_RESERVE_MS = 15 * 1000;
const MAX_CANCEL_EVENTS_PER_ROUND = 10;
const MAX_DELEGATE_CANDIDATES = 30;
const MAX_CANCEL_NOTICE_RECIPIENTS = 200;
const PM_GROUP_MAX_MEMBERS = 20;
const PM_GROUP_TRANSFER_READS =
  1 + PM_GROUP_MAX_MEMBERS + PM_GROUP_MAX_MEMBERS;
const PM_GROUP_PURGE_PAGE = 100;
const CP_REMOVAL_WAIT_LIMIT_MS = 24 * 60 * 60 * 1000;
const ACCOUNT_DELETION_ACTOR = "system_account_deletion";

const EVENT_CANCELLED_TEMPLATE = Object.freeze({
  title: "活動取消通知",
  body:
    "很抱歉通知您，以下活動因故取消：\n\n" +
    "活動名稱：{eventName}\n" +
    "原定時間：{date}\n" +
    "原定地點：{location}\n\n" +
    "如您已繳費，費用將於 3 個工作天內退還。造成不便深感抱歉。",
});

function canHandleDuty(entry) {
  if (!entry || typeof entry !== "object") return false;
  if (typeof entry.id !== "string") return false;
  if (!Object.prototype.hasOwnProperty.call(DUTY_LOCATIONS, entry.id)) return false;
  if (entry.id.startsWith("main.")) return entry.db === "main";
  if (entry.id.startsWith("cp.")) return entry.db === "cp";
  return false;
}

function normalizeDelegateCandidates(delegateUids, uid) {
  if (!Array.isArray(delegateUids)) return [];
  const self = typeof uid === "string" ? uid : "";
  const seen = new Set();
  const out = [];
  for (const item of delegateUids) {
    if (typeof item !== "string") continue;
    const candidate = item.trim();
    if (!candidate) continue;
    if (candidate === self) continue;
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    out.push(candidate);
  }
  return out;
}

function pickFirstValidDelegate({ uid, delegateUids, usersByUid }) {
  const candidates = normalizeDelegateCandidates(delegateUids, uid);
  const candidateCount = candidates.length;
  const limit = Math.min(candidateCount, MAX_DELEGATE_CANDIDATES);

  for (let i = 0; i < limit; i += 1) {
    const candidate = candidates[i];
    const user =
      usersByUid && Object.prototype.hasOwnProperty.call(usersByUid, candidate)
        ? usersByUid[candidate]
        : undefined;
    if (user === undefined || user === null) continue;
    if (user.isRestricted === true || user.restricted === true) continue;
    if (
      user.accountDeletionPending === true ||
      user.accountDeletionExecuting === true
    ) {
      continue;
    }
    const name = String(user.displayName || "").trim();
    return {
      picked: { uid: candidate, name },
      candidateCount,
    };
  }

  return { picked: null, candidateCount };
}

function buildHostTransferPatch(eventData, uid, newHost) {
  const data = eventData && typeof eventData === "object" ? eventData : {};
  const newUid = newHost && newHost.uid;
  const newName = newHost && newHost.name;
  const patch = {};

  patch.creatorUid = newUid;
  if (data.ownerUid === uid) patch.ownerUid = newUid;
  if (data.captainUid === uid) patch.captainUid = newUid;

  patch.creator = newName;
  if (Object.prototype.hasOwnProperty.call(data, "creatorName")) {
    patch.creatorName = newName;
  }
  if (typeof data.contact === "string" && data.contact !== "") {
    patch.contact = "";
  }

  if (Array.isArray(data.delegateUids)) {
    patch.delegateUids = data.delegateUids.filter((item) => {
      const text =
        typeof item === "string"
          ? item.trim()
          : String(item === null || item === undefined ? "" : item).trim();
      return text !== newUid && text !== uid;
    });
  }

  if (Array.isArray(data.delegates)) {
    patch.delegates = data.delegates.filter((item) => {
      if (!item || typeof item !== "object") return true;
      const text =
        typeof item.uid === "string"
          ? item.uid.trim()
          : String(item.uid === null || item.uid === undefined ? "" : item.uid).trim();
      return text !== newUid && text !== uid;
    });
  }

  return patch;
}

function isCourseLinkedEventForCancel(eventData) {
  const d = eventData && typeof eventData === "object" ? eventData : {};
  return (
    d.courseLinked === true
    || String(d.courseLinkId || "").trim() !== ""
    || String(d.courseLinkSource || d.source || "").trim() === "eduCourseLesson"
  );
}

// 顧問 §3.1807 第 1 題 (b)：沒有委託人、狀態未收尾但已過開始時間的活動不取消，留給去識別（main.events.host-closed 等結束後處理）。
// 判定沿用去識別單一出處 classifyEventTiming。
// 顧問 §3.1809 第 1 項：日期解析不出時也略過、不取消（活動文件零寫入），由去識別 host-closed 回 unparsable_date 轉需人工（取代原「解析不出照舊取消」）。
function isHostEventStartedForSkip(eventData, nowMs) {
  const phase = classifyEventTiming(eventData, nowMs).phase;
  return phase === EVENT_TIMING.IN_PROGRESS || phase === EVENT_TIMING.UNPARSABLE;
}

function makeHandlerError(code) {
  const error = new Error("duty handler failed");
  error.code = code;
  return error;
}

function sanitizeHandlerError(error, uid) {
  let code = "internal";
  if (
    error &&
    (typeof error.code === "string" || typeof error.code === "number")
  ) {
    code = error.code;
  }
  if (typeof code === "string" && uid && code.includes(uid)) {
    code = "internal";
  }
  if (typeof code === "string" && (code.includes("/") || code.includes("\\"))) {
    code = "internal";
  }
  const sanitized = new Error("duty handler failed");
  sanitized.code = code;
  return sanitized;
}

function parseAfterCursor(cursor) {
  if (
    cursor &&
    typeof cursor === "object" &&
    cursor.v === 1 &&
    typeof cursor.after === "string" &&
    cursor.after.length > 0
  ) {
    return cursor.after;
  }
  return null;
}

function renderEventCancelledTemplate(template, title, date, location) {
  // 一次替換，避免標題內含 {date} 等字樣時被二次代入（Opus 審 P3）
  const values = { eventName: title, date, location };
  function apply(text) {
    return String(text).replace(
      /\{(eventName|date|location)\}/g,
      (_, key) => values[key]
    );
  }
  return {
    title: apply(template.title),
    body: apply(template.body),
  };
}

function normalizeGroupOwnerCursor(cursor) {
  if (
    cursor &&
    typeof cursor === "object" &&
    cursor.v === 1 &&
    (cursor.phase === "member" || cursor.phase === "owner") &&
    (cursor.after === null || typeof cursor.after === "string")
  ) {
    return {
      phase: cursor.phase,
      after:
        typeof cursor.after === "string" && cursor.after.length > 0
          ? cursor.after
          : null,
    };
  }
  return { phase: "member", after: null };
}

function normalizeGroupOthers(memberUids, uid) {
  if (!Array.isArray(memberUids)) return [];
  const seen = new Set();
  const out = [];
  for (const member of memberUids) {
    if (typeof member !== "string" || member === uid) continue;
    if (seen.has(member)) continue;
    seen.add(member);
    out.push(member);
  }
  return out;
}

function getSnapshotData(snapshot) {
  if (!snapshot || snapshot.exists !== true) return null;
  if (typeof snapshot.data !== "function") return null;
  const data = snapshot.data();
  return data && typeof data === "object" ? data : {};
}

function createDutyHandler(deps) {
  if (!deps || typeof deps !== "object" || Array.isArray(deps)) {
    throw new TypeError("createDutyHandler: deps must be an object");
  }
  const required = [
    "db",
    "FieldPath",
    "FieldValue",
    "now",
    "cpDb",
    "cancelRegistrationsForEvent",
    "writeAudit",
    "formatTime",
  ];
  for (const key of required) {
    if (deps[key] === undefined || deps[key] === null) {
      throw new TypeError(`createDutyHandler: missing ${key}`);
    }
  }

  async function handleCancelRegistrations(uid, ctx) {
    let reads = 0;
    let writes = 0;
    let after = parseAfterCursor(ctx.scanCursor);
    let cursor = after ? { v: 1, after } : null;
    const calledEvents = new Set();
    let cancelCalls = 0;

    while (true) {
      if (
        deps.now() + DUTY_PAGE_RESERVE_MS >= ctx.deadlineMs ||
        ctx.limits.maxReads - reads < 2
      ) {
        return { done: false, reads, writes, scanCursor: cursor };
      }

      const remaining = ctx.limits.maxReads - reads;
      const pageSize = Math.max(
        1,
        Math.min(DUTY_PAGE_SIZE, Math.floor(remaining / 2))
      );

      let query = deps.db
        .collectionGroup("registrations")
        .where("userId", "==", uid)
        .orderBy(deps.FieldPath.documentId());
      if (after) query = query.startAfter(after);
      query = query.limit(pageSize);

      const snap = await query.get();
      const docs = snap && Array.isArray(snap.docs) ? snap.docs : [];
      reads += Math.max(1, docs.length);

      const parentRefByPath = new Map();
      const parentRefsForDocs = [];
      for (const doc of docs) {
        const parentRef =
          doc && doc.ref && doc.ref.parent && doc.ref.parent.parent
            ? doc.ref.parent.parent
            : null;
        parentRefsForDocs.push(parentRef);
        if (
          parentRef &&
          typeof parentRef.path === "string" &&
          !parentRefByPath.has(parentRef.path)
        ) {
          parentRefByPath.set(parentRef.path, parentRef);
        }
      }

      const parentSnapByPath = new Map();
      const parentRefs = Array.from(parentRefByPath.values());
      if (parentRefs.length > 0) {
        const parentSnaps = await deps.db.getAll(...parentRefs);
        reads += parentRefs.length;
        for (let i = 0; i < parentRefs.length; i += 1) {
          parentSnapByPath.set(parentRefs[i].path, parentSnaps[i]);
        }
      }

      for (let i = 0; i < docs.length; i += 1) {
        const doc = docs[i];
        const docPath = doc && doc.ref && typeof doc.ref.path === "string"
          ? doc.ref.path
          : null;
        const regData = getSnapshotData(doc) || {};
        const parentRef = parentRefsForDocs[i];
        const parentSnap = parentRef
          ? parentSnapByPath.get(parentRef.path)
          : null;
        const parentData = getSnapshotData(parentSnap);
        const parentActive =
          parentData !== null &&
          ACTIVE_EVENT_STATUSES.includes(parentData.status);

        if (
          regData.status === "cancelled" ||
          regData.status === "removed" ||
          !parentActive
        ) {
          if (docPath) {
            after = docPath;
            cursor = { v: 1, after };
          }
          continue;
        }

        // 取消核心以 public eventId 解析活動（直讀＋id 欄位查詢，R-ID-008／R-ID-010）；舊活動 _docId 與 data.id 不同時要傳 data.id
        const eventId =
          typeof parentData.id === "string" && parentData.id.trim() !== ""
            ? parentData.id
            : parentRef && typeof parentRef.id === "string"
              ? parentRef.id
              : "";

        if (!calledEvents.has(eventId)) {
          if (cancelCalls >= MAX_CANCEL_EVENTS_PER_ROUND) {
            return { done: false, reads, writes, scanCursor: cursor };
          }

          let result;
          try {
            result = await deps.cancelRegistrationsForEvent({ uid, eventId });
          } catch (error) {
            // 已開始（狀態尚未收尾）的活動不取消，交給去識別步驟等活動結束後處理（3a-wiring-design 10.2 第 3 列）；
            // 日期解析失敗者由去識別判為 unparsable 轉需人工，不在這裡擋
            if (
              error &&
              (error.message === "EVENT_ALREADY_STARTED" ||
                error.details === "EVENT_ALREADY_STARTED")
            ) {
              calledEvents.add(eventId);
              cancelCalls += 1;
              if (docPath) {
                after = docPath;
                cursor = { v: 1, after };
              }
              continue;
            }
            const code =
              error && typeof error.code === "string"
                ? error.code
                : "cancel_core_failed";
            throw makeHandlerError(code);
          }

          if (result && typeof result === "object") {
            if (
              Number.isInteger(result.cancelledCount) &&
              result.cancelledCount >= 0
            ) {
              writes += result.cancelledCount;
            }
            if (
              Number.isInteger(result.promotedCount) &&
              result.promotedCount >= 0
            ) {
              writes += result.promotedCount;
            }
          }

          calledEvents.add(eventId);
          cancelCalls += 1;
        }

        if (docPath) {
          after = docPath;
          cursor = { v: 1, after };
        }
      }

      if (docs.length < pageSize) {
        return { done: true, reads, writes };
      }
    }
  }

  async function handleTransferHost(uid, caseId, ctx) {
    let reads = 0;
    let writes = 0;
    // 不刪 activityRecords：FC-B cancelEvent 取消活動不刪個人取消紀錄（Rules 只允許 admin 刪），伺服器端對齊前端（顧問 §3.1807；取代原「取消後分頁刪 status==cancelled」）
    let after = parseAfterCursor(ctx.scanCursor);
    let cursor = after ? { v: 1, after } : null;

    while (true) {
      if (
        deps.now() + DUTY_PAGE_RESERVE_MS >= ctx.deadlineMs ||
        ctx.limits.maxReads - reads < 2
      ) {
        return { done: false, reads, writes, scanCursor: cursor };
      }

      const remaining = ctx.limits.maxReads - reads;
      const pageSize = Math.max(
        1,
        Math.min(DUTY_PAGE_SIZE, Math.floor(remaining / 4))
      );

      let query = deps.db
        .collection("events")
        .where("creatorUid", "==", uid)
        .orderBy(deps.FieldPath.documentId());
      if (after) query = query.startAfter(after);
      query = query.limit(pageSize);

      const snap = await query.get();
      const docs = snap && Array.isArray(snap.docs) ? snap.docs : [];
      reads += Math.max(1, docs.length);

      for (const doc of docs) {
        const pageData = getSnapshotData(doc) || {};
        const eventId =
          doc && typeof doc.id === "string" && doc.id
            ? doc.id
            : doc && doc.ref && typeof doc.ref.id === "string"
              ? doc.ref.id
              : "";

        if (!ACTIVE_EVENT_STATUSES.includes(pageData.status)) {
          after = eventId;
          cursor = { v: 1, after };
          continue;
        }

        const pageCandidates = normalizeDelegateCandidates(
          pageData.delegateUids,
          uid
        );
        if (
          pageCandidates.length === 0 &&
          isHostEventStartedForSkip(pageData, deps.now())
        ) {
          after = eventId;
          cursor = { v: 1, after };
          continue;
        }
        const need =
          pageCandidates.length > 0
            ? 1 + Math.min(pageCandidates.length, MAX_DELEGATE_CANDIDATES)
            : 1 + 1 + MAX_CANCEL_NOTICE_RECIPIENTS + 1;

        if (
          reads + need > ctx.limits.maxReads ||
          deps.now() + DUTY_PAGE_RESERVE_MS >= ctx.deadlineMs
        ) {
          return { done: false, reads, writes, scanCursor: cursor };
        }

        const worstWrites =
          pageCandidates.length > 0
            ? 2
            : 1 + MAX_CANCEL_NOTICE_RECIPIENTS + 1;
        if (writes + worstWrites > ctx.limits.maxWrites) {
          return { done: false, reads, writes, scanCursor: cursor };
        }

        let cancelTemplate = null;
        if (pageCandidates.length === 0) {
          reads += 1;
          try {
            const templateSnap = await deps.db
              .collection("notifTemplates")
              .where("key", "==", "event_cancelled")
              .limit(1)
              .get();
            const templateDocs =
              templateSnap && Array.isArray(templateSnap.docs)
                ? templateSnap.docs
                : [];
            if (templateDocs.length > 0) {
              const templateData = getSnapshotData(templateDocs[0]) || {};
              if (
                typeof templateData.title === "string" &&
                templateData.title.length > 0 &&
                typeof templateData.body === "string" &&
                templateData.body.length > 0
              ) {
                cancelTemplate = {
                  title: templateData.title,
                  body: templateData.body,
                };
              }
            }
          } catch (_) {
            cancelTemplate = null;
          }
        }

        const eventRef = doc && doc.ref ? doc.ref : null;
        let txReads = 0;
        const outcome = await deps.db.runTransaction(async (tx) => {
            txReads = 0;
            const freshSnap = await tx.get(eventRef);
            txReads += 1;
            const eventData = getSnapshotData(freshSnap);

            if (
              !eventData ||
              eventData.creatorUid !== uid ||
              !ACTIVE_EVENT_STATUSES.includes(eventData.status)
            ) {
              return { result: "skipped" };
            }

            const actualCandidates = normalizeDelegateCandidates(
              eventData.delegateUids,
              uid
            );
            const candidatesToRead = actualCandidates.slice(
              0,
              MAX_DELEGATE_CANDIDATES
            );
            if (reads + txReads + candidatesToRead.length > ctx.limits.maxReads) {
              return { result: "budget" };
            }
            const usersByUid = {};
            for (const candidate of candidatesToRead) {
              const userRef = deps.db.collection("users").doc(candidate);
              const userSnap = await tx.get(userRef);
              txReads += 1;
              usersByUid[candidate] = getSnapshotData(userSnap);
            }

            const pickedInfo = pickFirstValidDelegate({
              uid,
              delegateUids: actualCandidates,
              usersByUid,
            });

            const title =
              typeof eventData.title === "string" ? eventData.title : "";
            const date =
              typeof eventData.date === "string" ? eventData.date : "";
            // 資料欄位存 public eventId（R-ID-009；FC-B 操作紀錄以 eventId 查詢）；文件 id 仍用 _docId
            const publicEventId =
              typeof eventData.id === "string" && eventData.id.trim() !== ""
                ? eventData.id
                : eventId;

            if (pickedInfo.picked) {
              const newHost = pickedInfo.picked;
              tx.update(
                eventRef,
                buildHostTransferPatch(eventData, uid, newHost)
              );

              const inboxId = `acctdel_${caseId}_host_${eventId}`;
              const inboxRef = deps.db
                .collection("users")
                .doc(newHost.uid)
                .collection("inbox")
                .doc(inboxId);
              tx.set(
                inboxRef,
                buildInboxMessageDoc(
                  {
                    id: inboxId,
                    title: "活動主辦已移交給你",
                    body: `活動「${title}」（${date}）的原主辦人帳號已刪除，活動已改由你主辦。`,
                    type: "system",
                    typeName: "系統",
                    time: deps.formatTime(deps.now()),
                    senderName: "系統",
                    fromUid: "system",
                    actionStatus: null,
                    meta: { eventId: publicEventId },
                  },
                  { createdAt: deps.FieldValue.serverTimestamp() }
                )
              );

              return { result: "transferred", title, publicEventId };
            }

            if (pickedInfo.candidateCount > 0) {
              throw makeHandlerError("host_transfer_no_valid_delegate");
            }

            if (isHostEventStartedForSkip(eventData, deps.now())) {
              return { result: "skipped" };
            }

            if (isCourseLinkedEventForCancel(eventData)) {
              throw makeHandlerError("host_cancel_course_linked");
            }

            if (reads + txReads + MAX_CANCEL_NOTICE_RECIPIENTS + 1 > ctx.limits.maxReads) {
              return { result: "budget" };
            }
            const regsQuery = eventRef
              .collection("registrations")
              .where("status", "in", ["confirmed", "waitlisted", "registered"])
              .limit(MAX_CANCEL_NOTICE_RECIPIENTS + 1);
            const regsSnap = await tx.get(regsQuery);
            const regDocs =
              regsSnap && Array.isArray(regsSnap.docs) ? regsSnap.docs : [];
            txReads += Math.max(1, regDocs.length);

            if (regDocs.length > MAX_CANCEL_NOTICE_RECIPIENTS) {
              throw makeHandlerError("event_cancel_too_many_recipients");
            }

            const recipientSet = new Set();
            for (const reg of regDocs) {
              const data = getSnapshotData(reg) || {};
              const raw = data.userId;
              const recipient = typeof raw === "string" ? raw.trim() : "";
              if (recipient && recipient !== uid) {
                recipientSet.add(recipient);
              }
            }
            const recipients = Array.from(recipientSet);

            tx.update(eventRef, {
              status: "cancelled",
              updatedAt: deps.FieldValue.serverTimestamp(),
            });

            const location =
              typeof eventData.location === "string" ? eventData.location : "";
            const template = cancelTemplate || EVENT_CANCELLED_TEMPLATE;
            const rendered = renderEventCancelledTemplate(
              template,
              title,
              date,
              location
            );

            for (const recipient of recipients) {
              const inboxId = `acctdel_${caseId}_evc_${eventId}`;
              const inboxRef = deps.db
                .collection("users")
                .doc(recipient)
                .collection("inbox")
                .doc(inboxId);
              tx.set(
                inboxRef,
                buildInboxMessageDoc(
                  {
                    id: inboxId,
                    title: rendered.title,
                    body: rendered.body,
                    type: "activity",
                    typeName: "活動",
                    time: deps.formatTime(deps.now()),
                    senderName: "系統",
                    fromUid: "system",
                    actionStatus: null,
                    meta: { eventId: publicEventId },
                  },
                  { createdAt: deps.FieldValue.serverTimestamp() }
                )
              );
            }

            tx.set(
              deps.db
                .collection("operationLogs")
                .doc(`acctdel_${caseId}_evc_${eventId}`),
              {
                time: deps.formatTime(deps.now()),
                operator: "系統",
                type: "event_cancel",
                typeName: "取消活動",
                content: `取消「${title}」`,
                eventId: publicEventId,
                createdAt: deps.FieldValue.serverTimestamp(),
              }
            );

            return {
              result: "cancelled",
              title,
              publicEventId,
              recipientCount: recipients.length,
            };
          });
        reads += txReads;
        if (outcome && outcome.result === "budget") {
          return { done: false, reads, writes, scanCursor: cursor };
        }

        if (outcome && outcome.result === "transferred") {
          writes += 2;
          try {
            await deps.writeAudit({
              action: "event_host_transfer",
              targetType: "event",
              targetId: outcome.publicEventId,
              targetLabel: outcome.title,
              result: "success",
              source: "cloud_function",
              meta: {
                caseId,
                eventId: outcome.publicEventId,
                reason: "account_deleted",
              },
              actorUid: ACCOUNT_DELETION_ACTOR,
            });
          } catch (_) {
            // 稽核為 best-effort，失敗不影響移交結果
          }
        } else if (outcome && outcome.result === "cancelled") {
          writes += 2 + (outcome.recipientCount || 0);
          try {
            await deps.writeAudit({
              action: "event_cancel",
              targetType: "event",
              targetId: outcome.publicEventId,
              targetLabel: outcome.title,
              result: "success",
              source: "cloud_function",
              meta: {
                caseId,
                eventId: outcome.publicEventId,
                reason: "account_deleted",
              },
              actorUid: ACCOUNT_DELETION_ACTOR,
            });
          } catch (_) {
            // 稽核為 best-effort，失敗不影響取消結果
          }
        }

        after = eventId;
        cursor = { v: 1, after };
      }

      if (docs.length < pageSize) {
        return { done: true, reads, writes };
      }
    }
  }

  async function handleGroupOwner(uid, caseId, ctx) {
    let reads = 0;
    let writes = 0;
    const initialCursor = normalizeGroupOwnerCursor(ctx.scanCursor);
    let phase = initialCursor.phase;
    let after = initialCursor.after;

    function currentCursor() {
      return { v: 1, phase, after };
    }

    async function purgeGroup(groupRef) {
      const subcollections = ["messages", "members"];
      for (const name of subcollections) {
        if (deps.now() + DUTY_PAGE_RESERVE_MS >= ctx.deadlineMs) {
          return false;
        }
        const n = Math.max(
          0,
          Math.min(
            PM_GROUP_PURGE_PAGE,
            ctx.limits.maxReads - reads - 1,
            ctx.limits.maxWrites - writes - 1
          )
        );
        if (n < 1) return false;

        const snap = await groupRef
          .collection(name)
          .orderBy(deps.FieldPath.documentId())
          .limit(n)
          .get();
        const docs = snap && Array.isArray(snap.docs) ? snap.docs : [];
        reads += Math.max(1, docs.length);

        if (docs.length > 0) {
          const batch = deps.db.batch();
          for (const doc of docs) {
            batch.delete(doc.ref);
          }
          await batch.commit();
          writes += docs.length;
        }

        if (docs.length >= n) {
          return false;
        }
      }

      if (deps.now() + DUTY_PAGE_RESERVE_MS >= ctx.deadlineMs) {
        return false;
      }
      if (
        ctx.limits.maxWrites - writes < 1 ||
        ctx.limits.maxReads - reads < 1
      ) {
        return false;
      }
      // 顧問 §3.1815 第 1 項：最後刪群組文件改交易內重讀，扣掉本人後仍無其他成員才刪；
      // 空窗期間有人被加入就不刪、轉需人工（取代原本以頁查詢資料直接批次刪除）。
      let purgeTxReads = 0;
      const purgeOutcome = await deps.db.runTransaction(async (tx) => {
        purgeTxReads = 0;
        const freshSnap = await tx.get(groupRef);
        purgeTxReads += 1;
        const freshData = getSnapshotData(freshSnap);
        if (!freshData) return "gone";
        if (normalizeGroupOthers(freshData.memberUids, uid).length > 0) {
          return "raced";
        }
        tx.delete(groupRef);
        return "deleted";
      });
      reads += purgeTxReads;
      if (purgeOutcome === "raced") {
        throw makeHandlerError("pm_group_purge_raced");
      }
      if (purgeOutcome === "deleted") writes += 1;
      return true;
    }

    while (true) {
      if (
        deps.now() + DUTY_PAGE_RESERVE_MS >= ctx.deadlineMs ||
        ctx.limits.maxReads - reads < 1 + PM_GROUP_TRANSFER_READS
      ) {
        return { done: false, reads, writes, scanCursor: currentCursor() };
      }

      const remaining = ctx.limits.maxReads - reads;
      const pageSize = Math.max(
        1,
        Math.min(
          DUTY_PAGE_SIZE,
          Math.floor(remaining / (1 + PM_GROUP_TRANSFER_READS))
        )
      );

      let query;
      if (phase === "member") {
        query = deps.db
          .collection("pmGroups")
          .where("memberUids", "array-contains", uid)
          .orderBy(deps.FieldPath.documentId());
      } else {
        query = deps.db
          .collection("pmGroups")
          .where("ownerUid", "==", uid)
          .orderBy(deps.FieldPath.documentId());
      }
      if (after) query = query.startAfter(after);
      query = query.limit(pageSize);

      const snap = await query.get();
      const docs = snap && Array.isArray(snap.docs) ? snap.docs : [];
      reads += Math.max(1, docs.length);

      for (const doc of docs) {
        const previousAfter = after;
        const data = getSnapshotData(doc) || {};
        const gid =
          doc && typeof doc.id === "string" && doc.id
            ? doc.id
            : doc && doc.ref && typeof doc.ref.id === "string"
              ? doc.ref.id
              : "";
        const groupRef =
          doc && doc.ref
            ? doc.ref
            : deps.db.collection("pmGroups").doc(gid);
        const others = normalizeGroupOthers(data.memberUids, uid);

        if (others.length === 0) {
          const purged = await purgeGroup(groupRef);
          if (!purged) {
            return {
              done: false,
              reads,
              writes,
              scanCursor: { v: 1, phase, after: previousAfter },
            };
          }
          after = gid;
          continue;
        }

        if (data.ownerUid === uid) {
          if (
            ctx.limits.maxReads - reads < PM_GROUP_TRANSFER_READS ||
            ctx.limits.maxWrites - writes < 3 ||
            deps.now() + DUTY_PAGE_RESERVE_MS >= ctx.deadlineMs
          ) {
            return {
              done: false,
              reads,
              writes,
              scanCursor: { v: 1, phase, after: previousAfter },
            };
          }

          let txReads = 0;
          const outcome = await deps.db.runTransaction(async (tx) => {
            txReads = 0;
            const freshSnap = await tx.get(groupRef);
            txReads += 1;
            const freshData = getSnapshotData(freshSnap);

            if (!freshData || freshData.ownerUid !== uid) {
              return { result: "skipped" };
            }

            const freshOthers = normalizeGroupOthers(
              freshData.memberUids,
              uid
            );
            if (freshOthers.length === 0) {
              return { result: "skipped" };
            }

            const membersSnap = await tx.get(
              groupRef.collection("members").limit(PM_GROUP_MAX_MEMBERS)
            );
            const memberDocs =
              membersSnap && Array.isArray(membersSnap.docs)
                ? membersSnap.docs
                : [];
            txReads += Math.max(1, memberDocs.length);

            const allowed = new Set(freshOthers);
            const orderedCandidates = memberDocs
              .map((memberDoc) => {
                const memberId =
                  memberDoc && typeof memberDoc.id === "string"
                    ? memberDoc.id
                    : memberDoc &&
                        memberDoc.ref &&
                        typeof memberDoc.ref.id === "string"
                      ? memberDoc.ref.id
                      : "";
                const memberData = getSnapshotData(memberDoc) || {};
                const joinedSeq =
                  typeof memberData.joinedSeq === "number" &&
                  Number.isFinite(memberData.joinedSeq)
                    ? memberData.joinedSeq
                    : Number.MAX_SAFE_INTEGER;
                return { id: memberId, joinedSeq };
              })
              .filter(
                (item) => item.id && item.id !== uid && allowed.has(item.id)
              )
              .sort((a, b) => {
                if (a.joinedSeq !== b.joinedSeq) {
                  return a.joinedSeq - b.joinedSeq;
                }
                if (a.id < b.id) return -1;
                if (a.id > b.id) return 1;
                return 0;
              })
              .map((item) => item.id);

            const candidateOrder = [];
            const seenCandidates = new Set();
            for (const candidate of orderedCandidates) {
              if (seenCandidates.has(candidate)) continue;
              seenCandidates.add(candidate);
              candidateOrder.push(candidate);
            }

            const usersByUid = {};
            for (const candidate of candidateOrder.slice(
              0,
              PM_GROUP_MAX_MEMBERS
            )) {
              const userRef = deps.db.collection("users").doc(candidate);
              const userSnap = await tx.get(userRef);
              txReads += 1;
              usersByUid[candidate] = getSnapshotData(userSnap);
            }

            const pickedInfo = pickFirstValidDelegate({
              uid,
              delegateUids: candidateOrder,
              usersByUid,
            });

            if (!pickedInfo.picked) {
              throw makeHandlerError("pm_group_no_valid_member");
            }

            const newOwnerUid = pickedInfo.picked.uid;
            const groupName =
              typeof freshData.name === "string" ? freshData.name : "";

            tx.set(
              groupRef,
              {
                ownerUid: newOwnerUid,
                updatedAt: deps.FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
            tx.set(
              groupRef.collection("members").doc(newOwnerUid),
              {
                role: "owner",
                updatedAt: deps.FieldValue.serverTimestamp(),
              },
              { merge: true }
            );

            const inboxId = `acctdel_${caseId}_pmg_${gid}`;
            const inboxRef = deps.db
              .collection("users")
              .doc(newOwnerUid)
              .collection("inbox")
              .doc(inboxId);
            tx.set(
              inboxRef,
              buildInboxMessageDoc(
                {
                  id: inboxId,
                  title: "私訊群組已移交給你",
                  body: `群組「${groupName}」的原擁有者帳號已刪除，群組已改由你管理。`,
                  type: "system",
                  typeName: "系統",
                  time: deps.formatTime(deps.now()),
                  senderName: "系統",
                  fromUid: "system",
                  actionStatus: null,
                  meta: { groupId: gid },
                },
                { createdAt: deps.FieldValue.serverTimestamp() }
              )
            );

            return { result: "transferred", groupName };
          });
          reads += txReads;

          if (outcome && outcome.result === "transferred") {
            writes += 3;
            try {
              await deps.writeAudit({
                action: "pm_group_owner_transfer",
                targetType: "pm_group",
                targetId: gid,
                targetLabel: "",
                result: "success",
                source: "cloud_function",
                meta: {
                  caseId,
                  groupId: gid,
                  reason: "account_deleted",
                },
                actorUid: ACCOUNT_DELETION_ACTOR,
              });
            } catch (_) {
              // 稽核為 best-effort，失敗不影響移交結果
            }
          }

          after = gid;
          continue;
        }

        after = gid;
      }

      if (docs.length < pageSize) {
        if (phase === "member") {
          phase = "owner";
          after = null;
          continue;
        }
        return { done: true, reads, writes };
      }
    }
  }

  async function handleCpRemovalWait(uid, ctx) {
    let jobStatus;
    try {
      // W9（§3.1832 第 6 題）：只認本件確認後排入的移除工作
      jobStatus = await readCpRemovalJobStatus({ cpDb: deps.cpDb, uid, confirmedAtMs: ctx.confirmedAtMs });
    } catch (error) {
      const code =
        error && typeof error.code === "string"
          ? error.code
          : "cp_job_read_failed";
      throw makeHandlerError(code);
    }

    const outcome = jobStatus && jobStatus.outcome;
    if (outcome === "ready") {
      return { done: true, reads: 1, writes: 0 };
    }

    if (outcome === "missing" || outcome === "pending") {
      const nowMs = deps.now();
      let waitingSince = nowMs;
      let requested = false;
      const cursor = ctx.scanCursor;
      if (
        cursor &&
        typeof cursor === "object" &&
        cursor.v === 1 &&
        typeof cursor.waitingSince === "number" &&
        Number.isFinite(cursor.waitingSince) &&
        cursor.waitingSince >= 0 &&
        cursor.waitingSince <= nowMs
      ) {
        waitingSince = cursor.waitingSince;
        // 游標新形狀 { v:1, waitingSince, requested:true }；requested 不是 true 一律當還沒排入（create 冪等，重寫無害）
        requested = cursor.requested === true;
      }

      if (nowMs - waitingSince >= CP_REMOVAL_WAIT_LIMIT_MS) {
        throw makeHandlerError("cp_removal_timeout");
      }

      let reads = 1;
      let writes = 0;
      const confirmedAtMs = ctx.confirmedAtMs;
      if (!requested) {
        // 自動觸發（顧問 §3.1840 第 1 題）：寫排入文件交 functions-cp 接手；確認時間缺漏不寫（fail-closed），照原本等待與逾時。
        // Timestamp 由接線端 common 注入（account-deletion-wiring）；沒注入同樣不寫
        if (
          deps.Timestamp &&
          Number.isSafeInteger(confirmedAtMs) && confirmedAtMs > 0 && confirmedAtMs <= nowMs
        ) {
          const created = await createCpRemovalRequest({
            cpDb: deps.cpDb,
            uid,
            caseId: ctx.caseId,
            confirmedAtMs,
            nowMs,
            Timestamp: deps.Timestamp,
            FieldValue: deps.FieldValue,
          });
          if (created.outcome === "created") {
            writes = 1;
            requested = true;
          } else if (created.outcome === "exists") {
            requested = true;
          } else if (deps.logger && typeof deps.logger.warn === "function") {
            // 寫入失敗不丟錯，下一輪再寫；log 只帶案號與錯誤碼
            deps.logger.warn("[accountDeletionCpRemoval] request write failed", {
              caseId: ctx.caseId,
              code: created.code,
            });
          }
        }
      } else if (!(jobStatus.status === "queued" && jobStatus.forCase === true)) {
        // 第 6 題 (a)：已排入但工作還不是本件的 → 讀排入文件，rejected 立刻轉人工；讀取失敗不丟錯，照常等待
        reads += 1;
        let request = null;
        try {
          request = await readCpRemovalRequestStatus({ cpDb: deps.cpDb, uid, caseId: ctx.caseId });
        } catch (_) {
          request = null;
        }
        if (request && request.outcome === "rejected") {
          throw makeHandlerError("cp_request_rejected");
        }
      }

      return {
        done: false,
        reads,
        writes,
        scanCursor: requested ? { v: 1, waitingSince, requested: true } : { v: 1, waitingSince },
      };
    }

    throw makeHandlerError("cp_removal_job_error");
  }

  return async function handle(ctx) {
    const uidForSanitize = ctx && typeof ctx.uid === "string" ? ctx.uid : null;
    try {
      const uid = ctx && ctx.uid;
      if (
        typeof uid !== "string" ||
        uid.length < 1 ||
        uid.length > 128 ||
        uid.includes("/") ||
        uid.trim() !== uid
      ) {
        throw makeHandlerError("invalid_uid");
      }

      const caseId = ctx && ctx.caseId;
      if (
        typeof caseId !== "string" ||
        !/^[A-Za-z0-9_-]{1,64}$/.test(caseId)
      ) {
        throw makeHandlerError("invalid_case_id");
      }

      const locationId = ctx && ctx.locationId;
      if (
        typeof locationId !== "string" ||
        !Object.prototype.hasOwnProperty.call(DUTY_LOCATIONS, locationId)
      ) {
        throw makeHandlerError("not_duty_location");
      }

      const kind = DUTY_LOCATIONS[locationId];
      if (kind === "cancel_registrations") {
        return await handleCancelRegistrations(uid, ctx);
      }
      if (kind === "transfer_host") {
        return await handleTransferHost(uid, caseId, ctx);
      }
      if (kind === "group_owner") {
        return await handleGroupOwner(uid, caseId, ctx);
      }
      if (kind === "cp_removal_wait") {
        return await handleCpRemovalWait(uid, ctx);
      }

      throw makeHandlerError("not_duty_location");
    } catch (error) {
      throw sanitizeHandlerError(error, uidForSanitize);
    }
  };
}

module.exports = {
  isCourseLinkedEventForCancel,
  DUTY_LOCATIONS,
  ACTIVE_EVENT_STATUSES,
  DUTY_PAGE_SIZE,
  DUTY_PAGE_RESERVE_MS,
  MAX_CANCEL_EVENTS_PER_ROUND,
  MAX_DELEGATE_CANDIDATES,
  MAX_CANCEL_NOTICE_RECIPIENTS,
  PM_GROUP_MAX_MEMBERS,
  PM_GROUP_TRANSFER_READS,
  PM_GROUP_PURGE_PAGE,
  CP_REMOVAL_WAIT_LIMIT_MS,
  ACCOUNT_DELETION_ACTOR,
  EVENT_CANCELLED_TEMPLATE,
  canHandleDuty,
  pickFirstValidDelegate,
  buildHostTransferPatch,
  createDutyHandler,
};
