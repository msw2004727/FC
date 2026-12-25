"use strict";

const { createHash } = require("crypto");
const {
  loadLocationTable,
  bucketNames,
} = require("../../functions/account-deletion-locations");
const {
  deleteStoragePrefixes,
  deleteAuthUserAndVerify,
  cpRemovalJobId,
  readCpRemovalJobStatus,
  CLEANUP_LIMITS,
} = require("../../functions/account-deletion-cleanup");

const PROJECT_ID = "demo-test-proj";
const UID = "U_TEST_alice001";
const OTHER_UID = "U_TEST_bob00002";
const SIMILAR_UID = "U_TEST_alice0012";

const TABLE = loadLocationTable();
const BUCKET_NAMES = bucketNames(PROJECT_ID, TABLE);

/** 假的 Storage：記憶體中維護每個 bucket 的檔名清單，getFiles 依 prefix 過濾。 */
function createFakeStorage(filesByBucket, options = {}) {
  const store = new Map();
  for (const [bucketName, paths] of Object.entries(filesByBucket)) {
    store.set(bucketName, new Set(paths));
  }
  const deleted = [];
  const getFilesCalls = [];

  return {
    store,
    deleted,
    getFilesCalls,
    bucket(bucketName) {
      return {
        async getFiles(opts) {
          getFilesCalls.push({ bucket: bucketName, ...opts });
          if (typeof options.failGetFiles === "function") {
            const err = options.failGetFiles(bucketName, opts);
            if (err) throw err;
          }
          const all = [...(store.get(bucketName) || new Set())]
            .filter((p) => p.startsWith(opts.prefix))
            .sort();
          const limited = all.slice(0, opts.maxResults);
          const files = limited.map((p) => ({
            async delete() {
              deleted.push({ bucket: bucketName, path: p });
              const set = store.get(bucketName);
              if (set) set.delete(p);
            },
          }));
          return [files];
        },
      };
    },
  };
}

/** 兩個 bucket 各放本人與他人的檔案（含前綴相近的 uid）。 */
function seedFiles() {
  const ownFiles = [
    `images/users/${UID}/identities/secondary/face.jpg`,
    `images/users/${UID}/identities/main/avatar_1760000000000`,
    `images/eventTemplates/${UID}_banner.png`,
    `images/eventTemplates/${UID}_logo.png`,
    `uploads/pdf/${UID}/rules.pdf`,
  ];
  const otherFiles = [
    `images/users/${OTHER_UID}/identities/secondary/face.jpg`,
    `images/users/${SIMILAR_UID}/identities/secondary/face.jpg`,
    `images/users/${SIMILAR_UID}/identities/main/avatar_1760000000000`,
    `images/eventTemplates/${OTHER_UID}_banner.png`,
    `images/eventTemplates/${SIMILAR_UID}_x.png`,
    `uploads/pdf/${OTHER_UID}/rules.pdf`,
  ];
  const all = [...ownFiles, ...otherFiles];
  return {
    [BUCKET_NAMES[0]]: all,
    [BUCKET_NAMES[1]]: all,
  };
}

function makeSnapshot(data, exists = true) {
  return { exists, data: () => data };
}

function createFakeCpDb({ snap, error } = {}) {
  const get = jest.fn(async () => {
    if (error) throw error;
    return snap;
  });
  const doc = jest.fn(() => ({ get }));
  const collection = jest.fn(() => ({ doc }));
  return { collection, doc, get };
}

describe("deleteStoragePrefixes", () => {
  test("只刪除本人三個前綴下的檔案，byLocation 計數正確，相近 uid 不受影響", async () => {
    const storage = createFakeStorage(seedFiles());
    const result = await deleteStoragePrefixes({
      storage,
      uid: UID,
      table: TABLE,
      projectId: PROJECT_ID,
    });

    expect(result.deleted).toBe(10);
    expect(result.more).toBe(false);
    expect(result.byLocation).toEqual({
      "storage.event-template-images": 4,
      "storage.identity-avatar": 4,
      "storage.pdf-uploads": 2,
    });

    // 他人的檔（含 alice0012、alice001 → alice0012 的相近命名）都不能被刪。
    expect(storage.deleted.some((d) => d.path.includes(OTHER_UID))).toBe(false);
    expect(storage.deleted.some((d) => d.path.includes(SIMILAR_UID))).toBe(false);

    for (const bucketName of BUCKET_NAMES) {
      const set = storage.store.get(bucketName);
      expect(set.has(`images/users/${OTHER_UID}/identities/secondary/face.jpg`)).toBe(true);
      expect(set.has(`images/users/${SIMILAR_UID}/identities/secondary/face.jpg`)).toBe(true);
      expect(set.has(`images/users/${SIMILAR_UID}/identities/main/avatar_1760000000000`)).toBe(true);
      expect(set.has(`images/users/${UID}/identities/main/avatar_1760000000000`)).toBe(false);
      // images/eventTemplates/{uid}_ 前綴下，U_TEST_alice0012_x.png 不會被 U_TEST_alice001_ 命中。
      expect(set.has(`images/eventTemplates/${SIMILAR_UID}_x.png`)).toBe(true);
      expect(set.has(`uploads/pdf/${OTHER_UID}/rules.pdf`)).toBe(true);
      // 本人的檔都已刪除。
      const remainingOwn = [...set].filter(
        (p) => p.includes(UID) && !p.includes(SIMILAR_UID)
      );
      expect(remainingOwn).toEqual([]);
    }
  });

  test("重複呼叫為冪等：第二次 deleted 為 0、more 為 false", async () => {
    const storage = createFakeStorage(seedFiles());
    const first = await deleteStoragePrefixes({
      storage,
      uid: UID,
      table: TABLE,
      projectId: PROJECT_ID,
    });
    expect(first.deleted).toBe(10);

    const second = await deleteStoragePrefixes({
      storage,
      uid: UID,
      table: TABLE,
      projectId: PROJECT_ID,
    });
    expect(second.deleted).toBe(0);
    expect(second.more).toBe(false);
    expect(second.byLocation).toEqual({
      "storage.event-template-images": 0,
      "storage.identity-avatar": 0,
      "storage.pdf-uploads": 0,
    });
  });

  test("maxFilesPerBucket 限制分批刪除，直到 more 為 false 才完成", async () => {
    const five = Array.from(
      { length: 5 },
      (_, i) => `images/eventTemplates/${UID}_img_${i}.png`
    );
    const storage = createFakeStorage({
      [BUCKET_NAMES[0]]: five,
      [BUCKET_NAMES[1]]: five,
    });

    let total = 0;
    let sawMore = false;
    let result;
    let rounds = 0;
    do {
      result = await deleteStoragePrefixes({
        storage,
        uid: UID,
        table: TABLE,
        projectId: PROJECT_ID,
        maxFilesPerBucket: 2,
      });
      total += result.deleted;
      if (result.more) sawMore = true;
      rounds += 1;
    } while (result.more && rounds < 10);

    expect(sawMore).toBe(true);
    expect(result.more).toBe(false);
    expect(total).toBe(10);
    expect(storage.deleted).toHaveLength(10);
  });

  test("getFiles 失敗時丟 storage_cleanup_failed，帶 locationId 與 code，且不洩漏 uid", async () => {
    const storage = createFakeStorage(seedFiles(), {
      failGetFiles: () => {
        const err = new Error("backend down");
        err.code = 503;
        return err;
      },
    });

    let caught = null;
    try {
      await deleteStoragePrefixes({
        storage,
        uid: UID,
        table: TABLE,
        projectId: PROJECT_ID,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect(caught.message).toBe("storage_cleanup_failed");
    // 字典序第一列是 storage.event-template-images。
    expect(caught.locationId).toBe("storage.event-template-images");
    expect(caught.code).toBe(503);
    expect(caught.message).not.toContain(UID);
    expect(JSON.stringify(caught)).not.toContain(UID);
    expect(storage.deleted).toHaveLength(0);
  });

  test("前綴表寫錯（不含 uid）→ TypeError 且未刪任何檔", async () => {
    const badTable = {
      storageBuckets: ["{project}.firebasestorage.app"],
      entries: [
        {
          id: "storage.bad-prefix",
          db: "storage",
          action: "delete_storage",
          query: { kind: "storage_prefix", prefix: "images/" },
        },
      ],
    };
    const storage = createFakeStorage(seedFiles());

    let caught = null;
    try {
      await deleteStoragePrefixes({
        storage,
        uid: UID,
        table: badTable,
        projectId: PROJECT_ID,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(TypeError);
    expect(caught.message).toBe("invalid prefix");
    expect(storage.deleted).toHaveLength(0);
    expect(storage.getFilesCalls).toHaveLength(0);
  });

  test.each([["{uid}"], ["images/users/{uid}"], ["x{uid}/"]])(
    "前綴 %s 的 uid 後面沒有分隔字元 → TypeError（避免相近 uid 被誤刪，Opus 審 P2）",
    async (prefix) => {
      const badTable = {
        storageBuckets: ["{project}.firebasestorage.app"],
        entries: [{
          id: "storage.bad-prefix",
          db: "storage",
          action: "delete_storage",
          query: { kind: "storage_prefix", prefix },
        }],
      };
      const storage = createFakeStorage(seedFiles());
      await expect(deleteStoragePrefixes({ storage, uid: UID, table: badTable, projectId: PROJECT_ID }))
        .rejects.toThrow("invalid prefix");
      expect(storage.getFilesCalls).toHaveLength(0);
    },
  );

  test("maxFilesPerBucket 不合法丟 TypeError", async () => {
    const storage = createFakeStorage({});
    for (const bad of [0, 1001, 1.5]) {
      let caught = null;
      try {
        await deleteStoragePrefixes({
          storage,
          uid: UID,
          table: TABLE,
          projectId: PROJECT_ID,
          maxFilesPerBucket: bad,
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TypeError);
      expect(caught.message).toBe("invalid maxFilesPerBucket");
    }
  });

  test("uid 不合法丟 TypeError", async () => {
    const storage = createFakeStorage({});
    for (const badUid of ["", "a/b", " x", 123]) {
      let caught = null;
      try {
        await deleteStoragePrefixes({
          storage,
          uid: badUid,
          table: TABLE,
          projectId: PROJECT_ID,
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TypeError);
      expect(caught.message).toBe("invalid uid");
    }
  });
});

describe("deleteAuthUserAndVerify", () => {
  test("正常刪除後 getUser 找不到 → ok", async () => {
    const authAdmin = {
      deleteUser: jest.fn().mockResolvedValue(undefined),
      getUser: jest.fn().mockRejectedValue({ code: "auth/user-not-found" }),
    };
    const result = await deleteAuthUserAndVerify({ authAdmin, uid: UID });
    expect(result).toEqual({ ok: true });
    expect(authAdmin.deleteUser).toHaveBeenCalledWith(UID);
    expect(authAdmin.getUser).toHaveBeenCalledWith(UID);
  });

  test("deleteUser 丟 user-not-found 視為已刪，驗證找不到 → ok", async () => {
    const authAdmin = {
      deleteUser: jest.fn().mockRejectedValue({ code: "auth/user-not-found" }),
      getUser: jest.fn().mockRejectedValue({ code: "auth/user-not-found" }),
    };
    const result = await deleteAuthUserAndVerify({ authAdmin, uid: UID });
    expect(result).toEqual({ ok: true });
    expect(authAdmin.getUser).toHaveBeenCalledWith(UID);
  });

  test("deleteUser 的錯誤碼在 errorInfo.code 也視為已刪", async () => {
    const authAdmin = {
      deleteUser: jest.fn().mockRejectedValue({ errorInfo: { code: "auth/user-not-found" } }),
      getUser: jest.fn().mockRejectedValue({ code: "auth/user-not-found" }),
    };
    const result = await deleteAuthUserAndVerify({ authAdmin, uid: UID });
    expect(result).toEqual({ ok: true });
  });

  test("deleteUser 其他錯 → stage delete 且不呼叫 getUser", async () => {
    const authAdmin = {
      deleteUser: jest.fn().mockRejectedValue({ code: "auth/internal-error" }),
      getUser: jest.fn(),
    };
    const result = await deleteAuthUserAndVerify({ authAdmin, uid: UID });
    expect(result).toEqual({ ok: false, stage: "delete", code: "auth/internal-error" });
    expect(authAdmin.getUser).not.toHaveBeenCalled();
  });

  test("getUser 成功（帳號仍在）→ still_exists", async () => {
    const authAdmin = {
      deleteUser: jest.fn().mockResolvedValue(undefined),
      getUser: jest.fn().mockResolvedValue({ uid: UID }),
    };
    const result = await deleteAuthUserAndVerify({ authAdmin, uid: UID });
    expect(result).toEqual({ ok: false, stage: "verify", code: "still_exists" });
  });

  test("getUser 丟其他錯 → stage verify", async () => {
    const authAdmin = {
      deleteUser: jest.fn().mockResolvedValue(undefined),
      getUser: jest.fn().mockRejectedValue({ code: "auth/network-request-failed" }),
    };
    const result = await deleteAuthUserAndVerify({ authAdmin, uid: UID });
    expect(result).toEqual({
      ok: false,
      stage: "verify",
      code: "auth/network-request-failed",
    });
  });

  test("uid 不合法丟 TypeError", async () => {
    const authAdmin = { deleteUser: jest.fn(), getUser: jest.fn() };
    for (const badUid of ["", "a/b", " x", 123]) {
      await expect(deleteAuthUserAndVerify({ authAdmin, uid: badUid })).rejects.toThrow(
        "invalid uid"
      );
    }
    expect(authAdmin.deleteUser).not.toHaveBeenCalled();
    expect(authAdmin.getUser).not.toHaveBeenCalled();
  });
});

describe("cpRemovalJobId", () => {
  test("與賽事庫 removalJobId 演算法一致：u_ + sha256('rm:' + uid) 前 24 碼", () => {
    const expected =
      "u_" + createHash("sha256").update("rm:" + UID).digest("hex").slice(0, 24);
    const id = cpRemovalJobId(UID);
    expect(id).toBe(expected);
    expect(id).toHaveLength(26);
    expect(id.startsWith("u_")).toBe(true);
  });

  test("uid 不合法丟 TypeError", () => {
    expect(() => cpRemovalJobId("")).toThrow("invalid uid");
    expect(() => cpRemovalJobId("a/b")).toThrow("invalid uid");
    expect(() => cpRemovalJobId(123)).toThrow("invalid uid");
  });
});

describe("readCpRemovalJobStatus", () => {
  // W9（§3.1832 第 6 題）：本件確認後由站長執行的刪帳號移除工作
  const CONFIRMED = 1700000000000;
  const OURS = { kind: "admin", reasonCode: "account_deleted", requestedAt: { toMillis: () => CONFIRMED + 60000 } };

  test("文件不存在 → outcome missing", async () => {
    const cpDb = createFakeCpDb({ snap: { exists: false, data: () => undefined } });
    const result = await readCpRemovalJobStatus({ cpDb, uid: UID, confirmedAtMs: CONFIRMED });
    expect(result).toEqual({ outcome: "missing" });
  });

  test("status done → outcome ready", async () => {
    const cpDb = createFakeCpDb({
      snap: makeSnapshot({ ...OURS, status: "done", uid: UID, pseudo: "p" }),
    });
    const result = await readCpRemovalJobStatus({ cpDb, uid: UID, confirmedAtMs: CONFIRMED });
    expect(result).toEqual({ outcome: "ready", status: "done" });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(UID);
    expect(serialized).not.toContain("pseudo");
  });

  test("status waiting → outcome ready 並帶 waitingCount", async () => {
    const cpDb = createFakeCpDb({
      snap: makeSnapshot({
        ...OURS,
        status: "waiting",
        waiting: { cid1: { reason: "busy" }, cid2: { reason: "later" } },
        uid: UID,
        pseudo: "p",
      }),
    });
    const result = await readCpRemovalJobStatus({ cpDb, uid: UID, confirmedAtMs: CONFIRMED });
    expect(result).toEqual({ outcome: "ready", status: "waiting", waitingCount: 2 });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(UID);
    expect(serialized).not.toContain("pseudo");
  });

  test("status waiting 但 waiting 不是物件 → waitingCount 為 0", async () => {
    const cpDb = createFakeCpDb({
      snap: makeSnapshot({ ...OURS, status: "waiting", waiting: "not-an-object" }),
    });
    const result = await readCpRemovalJobStatus({ cpDb, uid: UID, confirmedAtMs: CONFIRMED });
    expect(result).toEqual({ outcome: "ready", status: "waiting", waitingCount: 0 });
  });

  test("status queued → outcome pending", async () => {
    const cpDb = createFakeCpDb({ snap: makeSnapshot({ status: "queued" }) });
    const result = await readCpRemovalJobStatus({ cpDb, uid: UID, confirmedAtMs: CONFIRMED });
    expect(result).toEqual({ outcome: "pending", status: "queued" });
  });

  test("status error → outcome error", async () => {
    const cpDb = createFakeCpDb({ snap: makeSnapshot({ status: "error" }) });
    const result = await readCpRemovalJobStatus({ cpDb, uid: UID, confirmedAtMs: CONFIRMED });
    expect(result).toEqual({ outcome: "error", status: "error" });
  });

  test("未知 status → outcome unknown", async () => {
    const cpDb = createFakeCpDb({ snap: makeSnapshot({ status: "weird" }) });
    const result = await readCpRemovalJobStatus({ cpDb, uid: UID, confirmedAtMs: CONFIRMED });
    expect(result).toEqual({ outcome: "unknown" });
  });

  test("文件缺 status → outcome unknown", async () => {
    const cpDb = createFakeCpDb({ snap: makeSnapshot({}) });
    const result = await readCpRemovalJobStatus({ cpDb, uid: UID, confirmedAtMs: CONFIRMED });
    expect(result).toEqual({ outcome: "unknown" });
  });

  test("讀取失敗 → 丟 cp_job_read_failed 並帶 code", async () => {
    const cause = new Error("network down");
    cause.code = "unavailable";
    const cpDb = createFakeCpDb({ error: cause });

    let caught = null;
    try {
      await readCpRemovalJobStatus({ cpDb, uid: UID, confirmedAtMs: CONFIRMED });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect(caught.message).toBe("cp_job_read_failed");
    expect(caught.code).toBe("unavailable");
    expect(JSON.stringify(caught)).not.toContain(UID);
  });

  test("以 cpRemovalJobId 讀 cpRemovalJobs 的文件", async () => {
    const cpDb = createFakeCpDb({ snap: { exists: false } });
    await readCpRemovalJobStatus({ cpDb, uid: UID, confirmedAtMs: CONFIRMED });
    expect(cpDb.collection).toHaveBeenCalledWith("cpRemovalJobs");
    expect(cpDb.doc).toHaveBeenCalledWith(cpRemovalJobId(UID));
  });

  test("uid 不合法丟 TypeError", async () => {
    for (const badUid of ["", "a/b", " x", 123]) {
      await expect(readCpRemovalJobStatus({ cpDb: {}, uid: badUid })).rejects.toThrow(
        "invalid uid"
      );
    }
  });
});

describe("CLEANUP_LIMITS", () => {
  test("凍結且數值正確", () => {
    expect(CLEANUP_LIMITS).toEqual({
      defaultMaxFilesPerBucket: 500,
      maxFilesPerBucketCap: 1000,
    });
    expect(Object.isFrozen(CLEANUP_LIMITS)).toBe(true);
  });
});
