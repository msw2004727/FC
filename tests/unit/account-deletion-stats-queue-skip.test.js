"use strict";

// 3a 刪除帳號 W6（顧問 T3）：統計佇列略過去識別匿名值；真實 uid 照舊入隊。
const crypto = require("crypto");
const {
  ACCOUNT_DELETION_ANON_PREFIX,
  QUEUE_COLLECTION,
  enqueueUserAttendanceStats,
} = require("../../functions/user-attendance-stats");
const { deriveEventScopedAnonymousId, deriveAnonymousId } = require("../../functions/account-deletion-plan");

const sha256 = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");
const SEED = "seed_TEST_fixed_000000000001";

function buildDb() {
  const sets = [];
  let commits = 0;
  const db = {
    collection: (name) => ({ doc: (id) => ({ path: `${name}/${id}` }) }),
    batch: () => ({
      set: (ref, data, options) => sets.push({ path: ref.path, data, options }),
      commit: async () => { commits += 1; },
    }),
  };
  return { db, sets, commits: () => commits };
}

const FieldValue = {
  increment: (n) => ({ increment: n }),
  serverTimestamp: () => "ts",
};

describe("enqueueUserAttendanceStats 略過匿名值（T3）", () => {
  test("前綴與刪帳號匿名值一致", () => {
    expect(ACCOUNT_DELETION_ANON_PREFIX).toBe("anon_");
    expect(deriveEventScopedAnonymousId({ seed: SEED, eventId: "ce_1", hashFn: sha256 })
      .startsWith(ACCOUNT_DELETION_ANON_PREFIX)).toBe(true);
    expect(deriveAnonymousId({ seed: SEED, locationId: "main.x", index: 0, hashFn: sha256 })
      .startsWith(ACCOUNT_DELETION_ANON_PREFIX)).toBe(true);
  });

  test("混合清單只排真實 uid，順序與去重照舊", async () => {
    const { db, sets, commits } = buildDb();
    const anon = deriveEventScopedAnonymousId({ seed: SEED, eventId: "ce_1", hashFn: sha256 });
    const real = `U${"1".repeat(32)}`;
    const other = `U${"2".repeat(32)}`;
    const queued = await enqueueUserAttendanceStats({
      db, FieldValue, uids: [anon, real, "", real, other, anon], reason: "source_write",
    });
    expect(queued).toBe(2);
    expect(sets.map((item) => item.path)).toEqual([`${QUEUE_COLLECTION}/${real}`, `${QUEUE_COLLECTION}/${other}`]);
    expect(sets[0].options).toEqual({ merge: true });
    expect(commits()).toBe(1);
  });

  test("全部是匿名值時零寫入", async () => {
    const { db, sets, commits } = buildDb();
    const queued = await enqueueUserAttendanceStats({
      db,
      FieldValue,
      uids: [deriveEventScopedAnonymousId({ seed: SEED, eventId: "ce_2", hashFn: sha256 })],
      reason: "source_write",
    });
    expect(queued).toBe(0);
    expect(sets).toEqual([]);
    expect(commits()).toBe(0);
  });
});
