"use strict";

/**
 * 刪除帳號組裝批（3a，顧問 §3.1805、§3.1818、§3.1822）：把步驟 ③ 以後的處理函式與完成終結器組起來，交給 index.js 注入 tick。
 *
 * - phaseHandlers：一次組裝。每個位置步驟都掛同一個分派器（8 種處理函式，恰好一種認領，否則 no_location_handler／
 *   ambiguous_location_handler）；`_residual_scan`、`_auth` 兩個虛擬位置（entry＝null）各自單獨掛，不進分派器。
 * - completionFinalizer：注入 notifyCompletion（LINE 完成通知，開關另讀、預設關）與賽事庫 cpDb。
 * - 冷啟動：本檔頂層沒有任何 require；處理函式與位置表只在第一次真的要執行步驟 ③ 以後時才載入並建立（之後重用）。
 */

const CP_DATABASE_ID = "asia-main";

// 位置步驟（依 account-deletion-execute EXEC_STEPS，除去兩個虛擬位置步驟）
const LOCATION_STEPS = Object.freeze([
  "cancel_future",
  "transfer_ownership",
  "cp_removal",
  "deidentify",
  "delete_in_shared",
  "delete_uid_keyed",
  "delete_user_subcollections",
  "delete_user_doc",
  "storage",
  "recompute",
]);

function requireDeps(deps, keys, name) {
  if (!deps || typeof deps !== "object") throw new TypeError(`${name}: missing deps`);
  for (const key of keys) {
    if (deps[key] === undefined || deps[key] === null) throw new TypeError(`${name}: missing ${key}`);
  }
}

/**
 * deps：db、FieldValue、FieldPath、Timestamp、now、getFirestore（建 asia-main）、getStorage（延遲建 Storage）、
 *       authAdmin、cancelRegistrationsForEvent、writeAudit、formatTime、getSigninKey、getKeyring、fetchImpl
 *       （後三個給 Apple 撤銷步驟，只在 Auth 步驟遇到 Apple 會員時才呼叫）；選填 loadTable、projectId、logger。
 */
function createAccountDeletionPhaseHandlers(deps) {
  requireDeps(deps, [
    "db", "FieldValue", "FieldPath", "Timestamp", "now", "getFirestore", "getStorage", "authAdmin",
    "cancelRegistrationsForEvent", "writeAudit", "formatTime", "getSigninKey", "getKeyring", "fetchImpl",
  ], "createAccountDeletionPhaseHandlers");

  let built = null;

  function build() {
    if (built !== null) return built;
    const { EXEC_STEPS } = require("./account-deletion-execute");
    const expected = [...LOCATION_STEPS, "residual_scan", "auth"];
    if (EXEC_STEPS.length !== expected.length || !EXEC_STEPS.every((step) => expected.includes(step))) {
      throw new TypeError("createAccountDeletionPhaseHandlers: EXEC_STEPS changed");
    }

    const { sha256Hex } = require("./account-deletion-admin");
    const { createStepDispatcher } = require("./account-deletion-dispatch");
    const deleteMod = require("./account-deletion-delete-handlers");
    const refMod = require("./account-deletion-ref-handlers");
    const scanMod = require("./account-deletion-scan-handlers");
    const dutyMod = require("./account-deletion-duty-handlers");
    const deidentifyMod = require("./account-deletion-deidentify-handlers");
    const courseMod = require("./account-deletion-course-handlers");
    const recomputeMod = require("./account-deletion-recompute-handlers");
    const finalizeMod = require("./account-deletion-finalize-handlers");
    const residualMod = require("./account-deletion-residual-handlers");
    const { createAppleRevocationStep } = require("./apple-account-deletion");

    const table = typeof deps.loadTable === "function"
      ? deps.loadTable()
      : require("./account-deletion-locations").loadLocationTable();
    const projectId = deps.projectId !== undefined
      ? deps.projectId
      : (process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT || "");

    const common = {
      db: deps.db,
      FieldValue: deps.FieldValue,
      FieldPath: deps.FieldPath,
      Timestamp: deps.Timestamp,
      now: deps.now,
      hashFn: sha256Hex,
    };

    // Storage 實例延遲到第一次真的跑 Storage 列才建立（index.js getStorageAdmin 冷啟動規則）
    let storageHandler = null;
    const storageHandle = (ctx) => {
      if (storageHandler === null) {
        storageHandler = finalizeMod.createStorageStepHandler({ storage: deps.getStorage(), projectId, table });
      }
      return storageHandler(ctx);
    };

    const routes = [
      { canHandle: deleteMod.canHandleDelete, handle: deleteMod.createDeleteLocationHandler(common) },
      { canHandle: refMod.canHandleRef, handle: refMod.createRefLocationHandler({ ...common, table }) },
      { canHandle: scanMod.canHandleScan, handle: scanMod.createScanLocationHandler(common) },
      {
        canHandle: dutyMod.canHandleDuty,
        handle: dutyMod.createDutyHandler({
          ...common,
          cpDb: deps.getFirestore(CP_DATABASE_ID),
          // 選填：賽事庫排入文件寫入失敗時記 warn（§3.1840）；沒注入就不記
          logger: deps.logger,
          cancelRegistrationsForEvent: deps.cancelRegistrationsForEvent,
          writeAudit: deps.writeAudit,
          formatTime: deps.formatTime,
        }),
      },
      { canHandle: deidentifyMod.canHandleDeidentifyEvent, handle: deidentifyMod.createDeidentifyEventHandler(common) },
      { canHandle: courseMod.canHandleCourse, handle: courseMod.createCourseLocationHandler(common) },
      { canHandle: recomputeMod.canHandleRecompute, handle: recomputeMod.createRecomputeHandler(common) },
      { canHandle: finalizeMod.canHandleStorage, handle: storageHandle },
    ];
    const dispatch = createStepDispatcher(routes);

    const handlers = {};
    for (const step of LOCATION_STEPS) handlers[step] = dispatch;
    // 兩個虛擬位置各自單獨掛，不放進同一個分派器（canHandleAuth、canHandleResidual 都認領 entry＝null）
    handlers.residual_scan = residualMod.createResidualScanHandler({ ...common, table });
    handlers.auth = finalizeMod.createAuthStepHandler({
      db: deps.db,
      authAdmin: deps.authAdmin,
      revokeApple: createAppleRevocationStep({
        db: deps.db,
        getSigninKey: deps.getSigninKey,
        getKeyring: deps.getKeyring,
        fetchImpl: deps.fetchImpl,
        logger: deps.logger,
        now: deps.now,
      }),
    });
    built = Object.freeze(handlers);
    return built;
  }

  const lazy = {};
  for (const step of [...LOCATION_STEPS, "residual_scan", "auth"]) {
    lazy[step] = async (ctx) => {
      let handler;
      try {
        handler = build()[step];
      } catch (error) {
        // 組裝失敗只轉固定代碼（原錯誤可能帶路徑），由框架轉需人工並記 manualStep
        const wrapped = new Error("phase handler build failed");
        wrapped.code = "handler_build_failed";
        throw wrapped;
      }
      return handler(ctx);
    };
  }
  return Object.freeze(lazy);
}

/**
 * deps：db、FieldValue、Timestamp、now、logger、getFirestore、getMessagingApi、getChannelAccessToken。
 * notifyCompletion 一定注入（§3.1812）；是否真的推播由開關 completionLineNoticeEnabled 決定（讀不到視為關）。
 */
function createAccountDeletionCompletionFinalizer(deps) {
  requireDeps(deps, [
    "db", "FieldValue", "Timestamp", "now", "logger", "getFirestore", "getMessagingApi", "getChannelAccessToken",
  ], "createAccountDeletionCompletionFinalizer");

  let finalize = null;
  return function completionFinalizer(args) {
    if (finalize === null) {
      const { createLinePushText, createDeletionCompletedLineNotifier } = require("./account-deletion-line-notice");
      const { createCompletionFinalizer } = require("./account-deletion-finalize-handlers");
      const notifyCompletion = createDeletionCompletedLineNotifier({
        db: deps.db,
        FieldValue: deps.FieldValue,
        logger: deps.logger,
        now: deps.now,
        pushText: createLinePushText({
          getMessagingApi: deps.getMessagingApi,
          getChannelAccessToken: deps.getChannelAccessToken,
        }),
      });
      finalize = createCompletionFinalizer({
        db: deps.db,
        cpDb: deps.getFirestore(CP_DATABASE_ID),
        FieldValue: deps.FieldValue,
        Timestamp: deps.Timestamp,
        now: deps.now,
        logger: deps.logger,
        notifyCompletion,
      });
    }
    return finalize(args);
  };
}

module.exports = {
  LOCATION_STEPS,
  createAccountDeletionPhaseHandlers,
  createAccountDeletionCompletionFinalizer,
};
