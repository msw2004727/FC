"use strict";

/** 登入憑證層級補寫排程：每輪記一行摘要。 */

const { createRoleClaimSync } = require("../../functions/role-claim-sync");
const { createFakeFirestore } = require("./team-callable-fake-db");

function setup(docs, setRoleClaimMerged = async () => null) {
  const fake = createFakeFirestore(docs);
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const { retryRoleClaimSync } = createRoleClaimSync({
    db: fake.db, normalizeRole: (role) => role || "user", ensureAuthUser: async () => null, setRoleClaimMerged, logger,
    findUserDoc: async (uid) => (fake.has(`users/${uid}`) ? { docId: uid, data: fake.get(`users/${uid}`) } : null),
  });
  return { retryRoleClaimSync, logger };
}

const PENDING = {
  "users/U-a": { uid: "U-a", role: "coach" }, "users/U-b": { uid: "U-b", role: "user" },
  "roleClaimSync/U-a": { uid: "U-a" }, "roleClaimSync/U-b": { uid: "U-b" },
};

describe("retryRoleClaimSync 摘要紀錄", () => {
  test.each([
    ["沒有待補紀錄", {}, { found: 0, done: 0, pending: 0 }],
    ["全部完成", PENDING, { found: 2, done: 2, pending: 0 }],
  ])("%s：記一行 info", async (_label, docs, summary) => {
    const { retryRoleClaimSync, logger } = setup(docs);
    await expect(retryRoleClaimSync()).resolves.toEqual(summary);
    expect(logger.info.mock.calls).toEqual([["[roleClaimSync] run", summary]]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  test("有剩餘：記一行 warn", async () => {
    const { retryRoleClaimSync, logger } = setup(PENDING, async (uid) => { if (uid === "U-a") throw new Error("x"); });
    const summary = { found: 2, done: 1, pending: 1 };
    await expect(retryRoleClaimSync()).resolves.toEqual(summary);
    expect(logger.warn.mock.calls).toEqual([["[roleClaimSync] run", summary]]);
    expect(logger.info).not.toHaveBeenCalled();
  });
});
