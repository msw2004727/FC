"use strict";

/**
 * 刪除帳號執行器：同一步驟內依位置分派處理函式（W7 接線準備；index.js 尚未接）。
 *
 * delete_in_shared 這一步同時有刪除類（delete-handlers）、參照類（ref-handlers）與全掃類（scan-handlers）位置；
 * 每個位置必須剛好被一種處理函式認領：沒人認領丟 no_location_handler，被多種認領丟 ambiguous_location_handler，
 * 不靠「誰先排就給誰」，避免位置表或清單改了之後靜默換手。
 */

function makeError(code) {
  const error = new Error("dispatch failed");
  error.code = code;
  return error;
}

/**
 * routes：[{ canHandle(entry) → boolean, handle(ctx) → Promise }]，順序不影響結果。
 */
function createStepDispatcher(routes) {
  if (!Array.isArray(routes) || routes.length === 0) {
    throw new TypeError("createStepDispatcher: routes must be a non-empty array");
  }
  for (const route of routes) {
    if (!route || typeof route.canHandle !== "function" || typeof route.handle !== "function") {
      throw new TypeError("createStepDispatcher: each route needs canHandle and handle");
    }
  }
  const frozen = Object.freeze(routes.slice());
  return async function dispatch(ctx) {
    const entry = ctx && ctx.entry;
    const claimed = frozen.filter((route) => route.canHandle(entry) === true);
    if (claimed.length === 0) throw makeError("no_location_handler");
    if (claimed.length > 1) throw makeError("ambiguous_location_handler");
    return claimed[0].handle(ctx);
  };
}

module.exports = { createStepDispatcher };
