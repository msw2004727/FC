"use strict";
// 3c 封鎖：封鎖邊（blockEdges/{封鎖者}__{被封鎖者}，伺服器專用）與判斷純函式。

const BLOCK_EDGES_COLLECTION = "blockEdges";
const MODERATION_CONFIG_PATH = ["moderationConfig", "runtime"];

function blockEdgeId(blockerUid, blockedUid) {
  return `${blockerUid}__${blockedUid}`;
}

function edgeRefs(db, meUid, peerUid) {
  return {
    out: db.collection(BLOCK_EDGES_COLLECTION).doc(blockEdgeId(meUid, peerUid)),
    in: db.collection(BLOCK_EDGES_COLLECTION).doc(blockEdgeId(peerUid, meUid)),
  };
}

function moderationConfigRef(db) {
  return db.collection(MODERATION_CONFIG_PATH[0]).doc(MODERATION_CONFIG_PATH[1]);
}

function isBlockEnforcementOn(configData) {
  const isPlain = configData !== null && typeof configData === "object" && !Array.isArray(configData);
  return !(isPlain && configData.blockEnforcement === false);
}

function evaluateBlock({ config, edgeOut, edgeIn }) {
  if (!isBlockEnforcementOn(config)) return "none";
  if (edgeOut) return "blocked_by_me";
  if (edgeIn) return "blocked_by_peer";
  return "none";
}

module.exports = {
  BLOCK_EDGES_COLLECTION,
  MODERATION_CONFIG_PATH,
  blockEdgeId,
  edgeRefs,
  moderationConfigRef,
  isBlockEnforcementOn,
  evaluateBlock,
};
