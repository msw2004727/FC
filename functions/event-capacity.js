"use strict";

// 舊站表單與 Rules 都沒有人數上限；此處 10000 只是伺服器邊界的防呆（R-EXEC-011），可由工廠參數覆寫。
const DEFAULT_MAX_EVENT_CAPACITY = 10000;
// 已有人數（events.presetCount）只供顯示；讀取端共用同一值域，超出或非整數一律當 0。
const MAX_PRESET_COUNT = 999;
// 只看 status、不看時間，與 cancelRegistration 的不遞補條件一致。
const CLOSED_EVENT_STATUSES = ["ended", "cancelled"];

function normalizeNonNegativeInt(value, fallback = 0) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.floor(num));
}

/**
 * 解析新請求形狀 capacity: { max, presetCount }（兩個都是目標絕對值，重送結果相同）。
 * 回傳 { max, presetCount }；不合格時回傳 { error }。
 * max 0 只給「目前已是不限人數」的活動用，是否符合由 transaction 內的最新資料判斷。
 */
function parseCapacityTarget(capacity, maxCapacityLimit) {
  if (!capacity || typeof capacity !== "object" || Array.isArray(capacity)) {
    return { error: "capacity must be an object with max and presetCount" };
  }
  const { max, presetCount } = capacity;
  if (!Number.isInteger(presetCount) || presetCount < 0 || presetCount > MAX_PRESET_COUNT) {
    return { error: `capacity.presetCount must be an integer between 0 and ${MAX_PRESET_COUNT}` };
  }
  if (!Number.isInteger(max) || max < 0 || max > maxCapacityLimit || (max === 0 && presetCount !== 0)) {
    return { error: `capacity.max must be a positive integer between 1 and ${maxCapacityLimit}` };
  }
  return { max, presetCount };
}

function normalizeRegisteredAtValue(raw) {
  return raw?.toDate?.()?.toISOString?.() || raw;
}

function defaultFindActivityRecordForRegistration(records = [], reg = {}, requiredStatus = "") {
  if (!reg || reg.participantType === "companion") return null;
  const uid = String(reg.userId || "").trim();
  if (!uid) return null;
  const list = Array.isArray(records) ? records : [];
  return list.find((ar) => {
    if (!ar || String(ar.uid || "").trim() !== uid) return false;
    if (requiredStatus && ar.status !== requiredStatus) return false;
    return true;
  }) || null;
}

function defaultIsCourseLinkedEventData(eventData = {}) {
  if (!eventData || typeof eventData !== "object") return false;
  return Boolean(
    eventData.courseLinkId
    || eventData.coursePlanId
    || eventData.courseSessionId
    || eventData.coursePriority === true
    || eventData.source === "edu_lesson"
    || eventData.courseLinkSource === "edu_lesson"
  );
}

/**
 * 建立純函式 planCapacityChange（強制透過依賴注入重用伺服器既有 helpers，不重寫演算法）
 */
function createPlanCapacityChange({
  promoteWaitlistForAvailableSeats,
  demoteConfirmedRegistrationsToCapacity,
  sortWaitlistCandidates,
  rebuildOccupancy,
  preserveUpcomingEventOccupancyStatus = (_ed, occ) => occ,
  findActivityRecordForRegistration = defaultFindActivityRecordForRegistration,
  normalizeTeamReservationSummaries = (ed) => (
    Array.isArray(ed?.teamReservationSummaries)
      ? ed.teamReservationSummaries.map((item) => ({ ...item }))
      : []
  ),
  registrationTeamReservationTeamId = (reg) => reg?.teamId || reg?.reservationTeamId || null,
} = {}) {
  if (typeof promoteWaitlistForAvailableSeats !== "function") {
    throw new TypeError("promoteWaitlistForAvailableSeats helper is required");
  }
  if (typeof demoteConfirmedRegistrationsToCapacity !== "function") {
    throw new TypeError("demoteConfirmedRegistrationsToCapacity helper is required");
  }
  if (typeof sortWaitlistCandidates !== "function") {
    throw new TypeError("sortWaitlistCandidates helper is required");
  }
  if (typeof rebuildOccupancy !== "function") {
    throw new TypeError("rebuildOccupancy helper is required");
  }

  return function planCapacityChange({
    eventData = {},
    registrations = [],
    activityRecords = [],
    newMax,
    allowPromotion = true,
  } = {}) {
    const oldMax = normalizeNonNegativeInt(eventData?.max, 0);
    const targetMax = normalizeNonNegativeInt(newMax, 0);
    const wasUnlimited = oldMax <= 0;
    const isUnlimited = targetMax <= 0;
    const capacityIncreased = (!wasUnlimited && isUnlimited)
      || (!wasUnlimited && !isUnlimited && targetMax > oldMax);
    const capacityDecreased = (wasUnlimited && !isUnlimited)
      || (!wasUnlimited && !isUnlimited && targetMax < oldMax);

    // 副本模擬（R-REG-008 / R-REG-009 / R-REG-016）：深拷貝頂層並正規化 registeredAt Timestamp
    const simRegs = (Array.isArray(registrations) ? registrations : [])
      .filter((r) => r && (r.status === "confirmed" || r.status === "waitlisted"))
      .map((r) => ({
        ...r,
        registeredAt: normalizeRegisteredAtValue(r.registeredAt),
      }));

    const arSource = Array.isArray(activityRecords) ? activityRecords : [];
    let eventForRebuild = { ...eventData, max: targetMax, status: eventData?.status };

    const promoted = [];
    const demoted = [];
    const activityRecordUpdates = [];

    if (capacityIncreased && allowPromotion) {
      const occupancyBefore = rebuildOccupancy(eventForRebuild, simRegs);
      if (isUnlimited || !occupancyBefore || occupancyBefore.current < targetMax) {
        const promotedSim = promoteWaitlistForAvailableSeats(eventForRebuild, simRegs);
        promoted.push(...promotedSim);
        for (const candidate of promotedSim) {
          // R-REG-007：同行者不動 activityRecord
          if (candidate.participantType !== "companion") {
            const ar = findActivityRecordForRegistration(arSource, candidate, "waitlisted");
            if (ar && ar._docId) {
              activityRecordUpdates.push({
                docId: ar._docId,
                uid: candidate.userId,
                status: "registered",
              });
            }
          }
        }
      }
    } else if (capacityDecreased) {
      const currentSummaries = normalizeTeamReservationSummaries(eventData).map((item) => ({ ...item }));
      eventForRebuild = {
        ...eventForRebuild,
        teamReservationSummaries: currentSummaries,
      };

      const rebuildNow = () => rebuildOccupancy(
        eventForRebuild,
        simRegs.filter((r) => r.status === "confirmed" || r.status === "waitlisted")
      );

      const occupancyBeforeDemote = rebuildNow();
      let overflowSlots = Math.max(0, Number(occupancyBeforeDemote?.current || 0) - targetMax);
      for (const summary of currentSummaries) {
        if (overflowSlots <= 0) break;
        const remaining = Math.max(0, Number(summary.remainingSlots || 0) || 0);
        if (remaining <= 0) continue;
        const reduceBy = Math.min(remaining, overflowSlots);
        summary.reservedSlots = Math.max(0, Number(summary.reservedSlots || 0) - reduceBy);
        summary.remainingSlots = Math.max(0, Number(summary.remainingSlots || 0) - reduceBy);
        summary.occupiedSlots = Math.max(Number(summary.reservedSlots || 0), Number(summary.usedSlots || 0));
        summary.updatedAt = new Date().toISOString();
        overflowSlots -= reduceBy;
      }
      eventForRebuild = {
        ...eventForRebuild,
        teamReservationSummaries: currentSummaries.filter(
          (item) => Number(item.reservedSlots || 0) > 0 || Number(item.usedSlots || 0) > 0
        ),
      };

      let currentOccupancy = rebuildNow();
      if (currentOccupancy && currentOccupancy.current > targetMax) {
        const demotedSim = demoteConfirmedRegistrationsToCapacity(eventForRebuild, simRegs);
        for (const sim of demotedSim) {
          demoted.push(sim);
          // R-REG-007：同行者不動 activityRecord
          if (sim.participantType !== "companion") {
            const ar = findActivityRecordForRegistration(arSource, sim, "registered");
            if (ar && ar._docId) {
              activityRecordUpdates.push({
                docId: ar._docId,
                uid: sim.userId,
                status: "waitlisted",
              });
            }
          }
          const beforeCurrent = currentOccupancy ? currentOccupancy.current : 0;
          currentOccupancy = rebuildNow();
          if (currentOccupancy && currentOccupancy.current >= beforeCurrent) {
            const teamId = registrationTeamReservationTeamId(sim);
            const summary = teamId
              ? eventForRebuild.teamReservationSummaries.find((item) => item.teamId === teamId)
              : null;
            if (summary && Number(summary.reservedSlots || 0) > 0) {
              summary.reservedSlots = Math.max(0, Number(summary.reservedSlots || 0) - 1);
              summary.remainingSlots = Math.max(0, Number(summary.remainingSlots || 0) - 1);
              summary.occupiedSlots = Math.max(Number(summary.reservedSlots || 0), Number(summary.usedSlots || 0));
              summary.updatedAt = new Date().toISOString();
              eventForRebuild.teamReservationSummaries = eventForRebuild.teamReservationSummaries.filter(
                (item) => Number(item.reservedSlots || 0) > 0 || Number(item.usedSlots || 0) > 0
              );
              currentOccupancy = rebuildNow();
            }
          }
        }
      }
    }

    const simActive = simRegs.filter((r) => r.status === "confirmed" || r.status === "waitlisted");
    const rawOccupancy = rebuildOccupancy(eventForRebuild, simActive);
    const occupancy = preserveUpcomingEventOccupancyStatus(eventForRebuild, rawOccupancy);

    const registrationUpdates = [
      ...promoted.map((r) => {
        const update = { status: "confirmed" };
        if (r.teamSeatSource) update.teamSeatSource = r.teamSeatSource;
        return { docId: r._docId, id: r.id, userId: r.userId, update };
      }),
      ...demoted.map((r) => ({
        docId: r._docId,
        id: r.id,
        userId: r.userId,
        update: { status: "waitlisted" },
      })),
    ];

    const eventUpdate = {
      max: targetMax,
      current: occupancy.current,
      realCurrent: occupancy.realCurrent,
      waitlist: occupancy.waitlist,
      participants: occupancy.participants,
      waitlistNames: occupancy.waitlistNames,
      participantsWithUid: occupancy.participantsWithUid,
      waitlistWithUid: occupancy.waitlistWithUid,
      teamReservationSummaries: occupancy.teamReservationSummaries,
      schemaVersion: 2,
      status: occupancy.status,
    };

    return {
      capacityIncreased,
      capacityDecreased,
      promoted,
      demoted,
      regs: simRegs,
      registrationUpdates,
      activityRecordUpdates,
      occupancy,
      eventUpdate,
    };
  };
}

/**
 * 預設的 planCapacityChange：若呼叫端直接在 opts 注入 helpers 則使用注入的，
 * 否則要求透過 createPlanCapacityChange 建立或於參數提供 helpers。
 */
function planCapacityChange(params = {}) {
  const {
    helpers = {},
    promoteWaitlistForAvailableSeats,
    demoteConfirmedRegistrationsToCapacity,
    sortWaitlistCandidates,
    rebuildOccupancy,
    preserveUpcomingEventOccupancyStatus,
    findActivityRecordForRegistration,
    normalizeTeamReservationSummaries,
    registrationTeamReservationTeamId,
  } = params;

  const planner = createPlanCapacityChange({
    promoteWaitlistForAvailableSeats: promoteWaitlistForAvailableSeats || helpers.promoteWaitlistForAvailableSeats,
    demoteConfirmedRegistrationsToCapacity: demoteConfirmedRegistrationsToCapacity || helpers.demoteConfirmedRegistrationsToCapacity,
    sortWaitlistCandidates: sortWaitlistCandidates || helpers.sortWaitlistCandidates,
    rebuildOccupancy: rebuildOccupancy || helpers.rebuildOccupancy,
    preserveUpcomingEventOccupancyStatus: preserveUpcomingEventOccupancyStatus || helpers.preserveUpcomingEventOccupancyStatus,
    findActivityRecordForRegistration: findActivityRecordForRegistration || helpers.findActivityRecordForRegistration,
    normalizeTeamReservationSummaries: normalizeTeamReservationSummaries || helpers.normalizeTeamReservationSummaries,
    registrationTeamReservationTeamId: registrationTeamReservationTeamId || helpers.registrationTeamReservationTeamId,
  });

  return planner(params);
}

async function defaultGetEventDocByPublicIdInTransaction(transaction, db, eventId) {
  const query = db.collection("events").where("id", "==", eventId).limit(1);
  const snap = await transaction.get(query);
  if (snap && Array.isArray(snap.docs) && snap.docs.length > 0) {
    return snap.docs[0];
  }
  return null;
}

function createAdjustEventCapacityHandler({
  HttpsError,
  db,
  FieldValue,
  getCallerAccessContext,
  canManageSingleEventRosterForAccess,
  // 新請求形狀專用：與 firestore.rules 直寫 events.max 同口徑的權限資料與判斷；未注入時一律拒絕。
  getEventCapacityEditAccess = async () => null,
  canEditEventCapacityForAccess = () => false,
  getEventDocByPublicIdInTransaction,
  isCourseLinkedEventData = defaultIsCourseLinkedEventData,
  promoteWaitlistForAvailableSeats,
  demoteConfirmedRegistrationsToCapacity,
  sortWaitlistCandidates,
  rebuildOccupancy,
  preserveUpcomingEventOccupancyStatus,
  findActivityRecordForRegistration,
  normalizeTeamReservationSummaries,
  registrationTeamReservationTeamId,
  maxCapacityLimit = DEFAULT_MAX_EVENT_CAPACITY,
  logger = console,
}) {
  const planner = createPlanCapacityChange({
    promoteWaitlistForAvailableSeats,
    demoteConfirmedRegistrationsToCapacity,
    sortWaitlistCandidates,
    rebuildOccupancy,
    preserveUpcomingEventOccupancyStatus,
    findActivityRecordForRegistration,
    normalizeTeamReservationSummaries,
    registrationTeamReservationTeamId,
  });

  return async (request) => {
    if (!request?.auth?.uid) {
      throw new HttpsError("unauthenticated", "Authentication required");
    }
    const callerUid = request.auth.uid;
    const { eventId, newMax: requestedMax, capacity } = request.data || {};

    if (typeof eventId !== "string" || !eventId.trim()) {
      throw new HttpsError("invalid-argument", "eventId is required");
    }
    const safeEventId = eventId.trim();

    // target 非 null＝新形狀（名額與已有人數同一 transaction 寫入）；null＝舊形狀，行為不變。
    let target = null;
    if (capacity !== undefined) {
      if (requestedMax !== undefined) {
        throw new HttpsError("invalid-argument", "newMax and capacity cannot be used together");
      }
      target = parseCapacityTarget(capacity, maxCapacityLimit);
      if (target.error) {
        throw new HttpsError("invalid-argument", target.error);
      }
    } else if (
      typeof requestedMax !== "number"
      || !Number.isInteger(requestedMax)
      || requestedMax <= 0
      || requestedMax > maxCapacityLimit
    ) {
      throw new HttpsError(
        "invalid-argument",
        `newMax must be a positive integer between 1 and ${maxCapacityLimit}`
      );
    }

    const newMax = target ? target.max : requestedMax;

    const callerAccess = await getCallerAccessContext(request);
    const editAccess = target ? await getEventCapacityEditAccess(request) : null;

    try {
      const txResult = await db.runTransaction(async (transaction) => {
        // T1: 透過 public id 解析活動文件（R-ID-010）
        const eventDoc = typeof getEventDocByPublicIdInTransaction === "function"
          ? await getEventDocByPublicIdInTransaction(transaction, safeEventId)
          : await defaultGetEventDocByPublicIdInTransaction(transaction, db, safeEventId);

        if (!eventDoc || (typeof eventDoc.exists === "boolean" && !eventDoc.exists)) {
          throw new HttpsError("not-found", "EVENT_NOT_FOUND");
        }

        const eventRef = eventDoc.ref;
        const ed = eventDoc.data() || {};

        // 課程連結活動拒絕直接調整容量（照課程連結規則）
        if (isCourseLinkedEventData(ed)) {
          throw new HttpsError("failed-precondition", "COURSE_LINKED_EVENT_CAPACITY_LOCKED");
        }

        const oldMax = normalizeNonNegativeInt(ed.max, 0);
        if (target) {
          if (!canEditEventCapacityForAccess(editAccess, ed, callerUid)) {
            throw new HttpsError("permission-denied", "PERMISSION_DENIED");
          }
          if (newMax === 0 && oldMax > 0) {
            throw new HttpsError(
              "invalid-argument",
              `capacity.max must be a positive integer between 1 and ${maxCapacityLimit}`
            );
          }
        }

        // T2: 讀取子集合 registrations & activityRecords（R-REG-014：不讀 root，且所有讀取在寫入前完成）
        const regsSnap = await transaction.get(eventRef.collection("registrations"));
        const allEventRegs = (regsSnap?.docs || []).map((d) => {
          const data = d.data() || {};
          return {
            ...data,
            _docId: d.id,
            registeredAt: normalizeRegisteredAtValue(data.registeredAt),
          };
        });

        const activeRegs = allEventRegs.filter(
          (r) => r.status === "confirmed" || r.status === "waitlisted"
        );

        // 權限檢查：照 cancelRegistration 的 capacity_change 規則使用 canManageSingleEventRosterForAccess
        // 新形狀已過編輯權限；只有名額會變而且有人在名單上時，才再要求名單管理權限。
        const needsRosterAccess = !target || (newMax !== oldMax && activeRegs.length > 0);
        const hasAccess = !needsRosterAccess || canManageSingleEventRosterForAccess(
          callerAccess,
          ed,
          callerUid,
          activeRegs
        );
        if (!hasAccess) {
          throw new HttpsError("permission-denied", "PERMISSION_DENIED");
        }

        // 新形狀不降候補：名額變少且低於占用（正取＋團隊預留未用席）時整筆不寫。
        if (target && newMax > 0 && (oldMax === 0 || newMax < oldMax)) {
          const occupied = rebuildOccupancy(ed, activeRegs).current;
          if (occupied > newMax) {
            throw new HttpsError("failed-precondition", "CAPACITY_BELOW_OCCUPIED", { occupied, max: newMax });
          }
        }
        // 已結束／已取消：新形狀只更正兩個數字，不遞補、不改名單投影與狀態。
        const correctNumbersOnly = Boolean(target) && CLOSED_EVENT_STATUSES.includes(ed.status);

        const arSnap = await transaction.get(eventRef.collection("activityRecords"));
        const allArs = (arSnap?.docs || []).map((d) => ({
          ...(d.data() || {}),
          _docId: d.id,
        }));

        // T3: 計算變更
        const plan = planner({
          eventData: ed,
          registrations: activeRegs,
          activityRecords: allArs,
          newMax,
          allowPromotion: !correctNumbersOnly,
        });

        // T4: 一次寫入 registrations、activityRecords、event（max + occupancy 欄位）
        for (const regUpd of plan.registrationUpdates) {
          if (!regUpd.docId) continue;
          const payload = { ...regUpd.update };
          if (FieldValue && typeof FieldValue.serverTimestamp === "function") {
            payload.updatedAt = FieldValue.serverTimestamp();
            if (payload.status === "confirmed") {
              payload.promotedAt = FieldValue.serverTimestamp();
            }
          }
          transaction.update(eventRef.collection("registrations").doc(regUpd.docId), payload);
        }

        for (const arUpd of plan.activityRecordUpdates) {
          if (!arUpd.docId) continue;
          transaction.update(eventRef.collection("activityRecords").doc(arUpd.docId), {
            status: arUpd.status,
          });
        }

        const eventUpdatePayload = correctNumbersOnly ? { max: newMax } : { ...plan.eventUpdate };
        if (target) {
          // 0 就刪欄，與建立活動「大於 0 才寫」一致。
          eventUpdatePayload.presetCount = target.presetCount > 0 ? target.presetCount : FieldValue.delete();
        }
        Object.keys(eventUpdatePayload).forEach((key) => {
          if (eventUpdatePayload[key] === undefined) {
            delete eventUpdatePayload[key];
          }
        });
        transaction.update(eventRef, eventUpdatePayload);

        return {
          promoted: plan.promoted.length,
          demoted: plan.demoted.length,
          current: plan.occupancy.current,
          waitlist: plan.occupancy.waitlist,
        };
      });

      return {
        success: true,
        promoted: txResult.promoted,
        demoted: txResult.demoted,
        current: txResult.current,
        waitlist: txResult.waitlist,
        ...(target ? { max: target.max, presetCount: target.presetCount } : {}),
      };
    } catch (err) {
      if (err instanceof HttpsError) {
        throw err;
      }
      // R-CF-002：結構化錯誤 log（僅含函式名、eventId 與錯誤碼，不印個資）後拋出 sanitized HttpsError
      logger.error(JSON.stringify({
        fn: "adjustEventCapacity",
        eventId: safeEventId,
        errorCode: err?.code || "unknown",
        message: err?.message || "Transaction failed",
      }));
      throw new HttpsError("internal", "CAPACITY_ADJUST_FAILED");
    }
  };
}

function createAdjustEventCapacityCallable({ onCall, ...dependencies }) {
  return onCall(
    { region: "asia-east1", timeoutSeconds: 30 },
    createAdjustEventCapacityHandler(dependencies)
  );
}

module.exports = {
   DEFAULT_MAX_EVENT_CAPACITY,
  MAX_PRESET_COUNT,
  createPlanCapacityChange,
  planCapacityChange,
  createAdjustEventCapacityHandler,
  createAdjustEventCapacityCallable,
};
