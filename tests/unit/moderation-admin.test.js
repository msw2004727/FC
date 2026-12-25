"use strict";

const { FakeDb, FieldValue, Timestamp, FakeHttpsError } = require("./moderation-fake-db");
const {
  createListReportsHandler,
  createResolveReportHandler,
} = require("../../functions/moderation-admin");
const { createSubmitReportHandler } = require("../../functions/moderation");

const DAY_MS = 24 * 60 * 60 * 1000;
const RESOLVE_RETENTION_MS = 180 * DAY_MS;
const tid = (ch) => ch.repeat(40);

function silentLogger() {
  return { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
}

function makeAccess(db) {
  // 與正式 getCallerAccessContext 一樣是 async（Opus 審查補：漏 await 時權限檢查必須在測試中失敗）
  return async (request) => {
    const uid = request?.auth?.uid;
    const user = uid ? db.data(`users/${uid}`) : null;
    const role = user && typeof user.role === "string" ? user.role : null;

    if (role === "super_admin") {
      return { role, hasPermission: () => true };
    }

    const permissionDoc = role ? db.data(`rolePermissions/${role}`) : null;
    const permissions = permissionDoc && Array.isArray(permissionDoc.permissions)
      ? permissionDoc.permissions
      : [];

    return {
      role,
      hasPermission: (code) => permissions.includes(code),
    };
  };
}

function req(uid, data) {
  return {
    auth: uid ? { uid } : undefined,
    data,
  };
}

function baseTarget(overrides = {}) {
  return {
    status: "open",
    targetType: "comment",
    ids: { eventId: "ev1", commentId: "cm1" },
    reportedUid: "u1",
    targetKey: "tk1",
    count: 1,
    cycle: 1,
    lastReason: "spam",
    firstReportAt: Timestamp.fromMillis(500),
    lastReportAt: Timestamp.fromMillis(1000),
    ...overrides,
  };
}

function makeList(db, options = {}) {
  const logger = options.logger || silentLogger();
  const writeAuditEntry = options.writeAuditEntry || jest.fn();
  const now = options.now || (() => 5000);
  const handler = createListReportsHandler({
    db,
    HttpsError: FakeHttpsError,
    FieldValue,
    Timestamp,
    logger,
    now,
    getCallerAccessContext: makeAccess(db),
    writeAuditEntry,
  });
  return { handler, logger, writeAuditEntry };
}

function makeResolve(db, options = {}) {
  const logger = options.logger || silentLogger();
  const writeAuditEntry = options.writeAuditEntry || jest.fn().mockResolvedValue(undefined);
  const now = options.now || (() => 5000);
  const handler = createResolveReportHandler({
    db,
    HttpsError: FakeHttpsError,
    FieldValue,
    Timestamp,
    logger,
    now,
    getCallerAccessContext: makeAccess(db),
    writeAuditEntry,
  });
  return { handler, logger, writeAuditEntry };
}

async function expectError(promise, code, detailsCode) {
  await expect(promise).rejects.toMatchObject({
    code,
    details: { code: detailsCode },
  });
}

describe("權限與呼叫順序", () => {
  const targetId = tid("a");

  function seedWithRole(role, permissions) {
    const seed = {
      "users/admin-1": { role },
      [`reportTargets/${targetId}`]: baseTarget(),
    };
    if (permissions) seed["rolePermissions/admin"] = { permissions };
    return new FakeDb(seed);
  }

  it("super_admin 兩支都可", async () => {
    const db = seedWithRole("super_admin");
    const list = makeList(db);
    const resolve = makeResolve(db);

    const listed = await list.handler(req("admin-1", {
      mode: "targets",
      status: "open",
      limit: 20,
    }));
    expect(listed.items).toHaveLength(1);

    await expect(resolve.handler(req("admin-1", {
      reportTargetId: targetId,
      outcome: "dismissed",
    }))).resolves.toEqual({ ok: true });
  });

  it("admin 無 rolePermissions 時兩支都拒", async () => {
    const db = seedWithRole("admin", null);
    const list = makeList(db);
    const resolve = makeResolve(db);

    await expectError(
      list.handler(req("admin-1", { mode: "targets", status: "open" })),
      "permission-denied",
      "REPORT_FORBIDDEN",
    );
    await expectError(
      resolve.handler(req("admin-1", {
        reportTargetId: targetId,
        outcome: "dismissed",
      })),
      "permission-denied",
      "REPORT_FORBIDDEN",
    );
  });

  it("admin 有 entry 可 list，但 resolve 仍拒", async () => {
    const db = seedWithRole("admin", ["admin.reports.entry"]);
    const list = makeList(db);
    const resolve = makeResolve(db);

    await expect(list.handler(req("admin-1", {
      mode: "targets",
      status: "open",
    }))).resolves.toEqual({ items: expect.any(Array), nextCursor: null });

    await expectError(
      resolve.handler(req("admin-1", {
        reportTargetId: targetId,
        outcome: "dismissed",
      })),
      "permission-denied",
      "REPORT_FORBIDDEN",
    );
  });

  it("admin 有 resolve 才可 resolve", async () => {
    const db = seedWithRole("admin", ["admin.reports.resolve"]);
    const list = makeList(db);
    const resolve = makeResolve(db);

    await expectError(
      list.handler(req("admin-1", { mode: "targets", status: "open" })),
      "permission-denied",
      "REPORT_FORBIDDEN",
    );
    await expect(resolve.handler(req("admin-1", {
      reportTargetId: targetId,
      outcome: "dismissed",
    }))).resolves.toEqual({ ok: true });
  });

  it("user、coach 兩支都拒", async () => {
    for (const role of ["user", "coach"]) {
      const db = seedWithRole(role, null);
      const list = makeList(db);
      const resolve = makeResolve(db);

      await expectError(
        list.handler(req("admin-1", { mode: "targets", status: "open" })),
        "permission-denied",
        "REPORT_FORBIDDEN",
      );
      await expectError(
        resolve.handler(req("admin-1", {
          reportTargetId: targetId,
          outcome: "dismissed",
        })),
        "permission-denied",
        "REPORT_FORBIDDEN",
      );
    }
  });

  it("未登入回 unauthenticated", async () => {
    const db = seedWithRole("super_admin");
    const list = makeList(db);
    const resolve = makeResolve(db);

    await expectError(
      list.handler(req(null, { mode: "targets", status: "open" })),
      "unauthenticated",
      "UNAUTHENTICATED",
    );
    await expectError(
      resolve.handler(req(null, {
        reportTargetId: targetId,
        outcome: "dismissed",
      })),
      "unauthenticated",
      "UNAUTHENTICATED",
    );
  });

  it("權限不足時即使參數錯也先回 REPORT_FORBIDDEN", async () => {
    const db = seedWithRole("admin", null);
    const list = makeList(db);
    const resolve = makeResolve(db);

    await expectError(
      list.handler(req("admin-1", { mode: "wrong" })),
      "permission-denied",
      "REPORT_FORBIDDEN",
    );
    await expectError(
      resolve.handler(req("admin-1", {})),
      "permission-denied",
      "REPORT_FORBIDDEN",
    );
  });
});

describe("listReports targets", () => {
  function seedTargets() {
    return new FakeDb({
      "users/admin-1": { role: "super_admin" },
      [`reportTargets/${tid("a")}`]: baseTarget({
        lastReportAt: Timestamp.fromMillis(3000),
      }),
      [`reportTargets/${tid("b")}`]: baseTarget({
        lastReportAt: Timestamp.fromMillis(2000),
      }),
      [`reportTargets/${tid("c")}`]: baseTarget({
        lastReportAt: Timestamp.fromMillis(1000),
      }),
      [`reportTargets/${tid("d")}`]: baseTarget({
        status: "resolved",
        lastReportAt: Timestamp.fromMillis(4000),
      }),
    });
  }

  it("status 篩選、降冪與 limit 分頁不重複", async () => {
    const db = seedTargets();
    const { handler } = makeList(db);

    const page1 = await handler(req("admin-1", {
      mode: "targets",
      status: "open",
      limit: 2,
    }));
    expect(page1.items.map((item) => item.reportTargetId)).toEqual([tid("a"), tid("b")]);
    expect(page1.nextCursor).toBe(tid("b"));

    const page2 = await handler(req("admin-1", {
      mode: "targets",
      status: "open",
      cursor: tid("b"),
      limit: 2,
    }));
    expect(page2.items.map((item) => item.reportTargetId)).toEqual([tid("c")]);
    expect(page2.nextCursor).toBeNull();
  });

  it("cursor 不存在或 status 不符回 REPORT_INVALID", async () => {
    const db = seedTargets();
    const { handler } = makeList(db);

    await expectError(
      handler(req("admin-1", {
        mode: "targets",
        status: "open",
        cursor: tid("f"),
      })),
      "invalid-argument",
      "REPORT_INVALID",
    );

    await expectError(
      handler(req("admin-1", {
        mode: "targets",
        status: "open",
        cursor: tid("d"),
      })),
      "invalid-argument",
      "REPORT_INVALID",
    );
  });

  it("顯示資料正確且 getAll 去重只呼叫一次", async () => {
    const longBody = "字".repeat(100);
    const db = new FakeDb({
      "users/admin-1": { role: "super_admin" },
      "users/u1": { displayName: "小明", pictureUrl: "p1" },
      "users/u2": { name: "小華", photoURL: "p2" },
      "events/ev1/comments/cm1": { body: longBody, deleted: true },
      "events/ev2": { title: "活動一", status: "cancelled" },
      "teams/tm1": { name: "俱樂部一" },
      [`reportTargets/${tid("a")}`]: baseTarget({
        targetType: "comment",
        reportedUid: "u1",
        ids: { eventId: "ev1", commentId: "cm1" },
        lastReportAt: Timestamp.fromMillis(4000),
      }),
      [`reportTargets/${tid("b")}`]: baseTarget({
        targetType: "event",
        reportedUid: "u2",
        ids: { eventId: "ev2" },
        lastReportAt: Timestamp.fromMillis(3000),
      }),
      [`reportTargets/${tid("c")}`]: baseTarget({
        targetType: "team",
        reportedUid: "u2",
        ids: { teamId: "tm1" },
        lastReportAt: Timestamp.fromMillis(2000),
      }),
      [`reportTargets/${tid("d")}`]: baseTarget({
        targetType: "user",
        reportedUid: "u3",
        ids: { uid: "u3" },
        lastReportAt: Timestamp.fromMillis(1000),
      }),
    });
    const { handler } = makeList(db);

    const res = await handler(req("admin-1", {
      mode: "targets",
      status: "open",
      limit: 20,
    }));

    expect(res.items).toHaveLength(4);
    const byId = new Map(res.items.map((item) => [item.reportTargetId, item]));

    expect(byId.get(tid("a")).display).toEqual({
      reportedName: "小明",
      reportedAvatar: "p1",
      title: null,
      excerpt: "字".repeat(80),
      contentDeleted: true,
      cancelled: false,
    });
    expect(byId.get(tid("a")).targetGone).toBe(false);

    expect(byId.get(tid("b")).display).toEqual({
      reportedName: "小華",
      reportedAvatar: "p2",
      title: "活動一",
      excerpt: null,
      contentDeleted: false,
      cancelled: true,
    });
    expect(byId.get(tid("b")).targetGone).toBe(false);

    expect(byId.get(tid("c")).display.title).toBe("俱樂部一");
    expect(byId.get(tid("c")).targetGone).toBe(false);
    expect(byId.get(tid("d")).targetGone).toBe(true);
    expect(byId.get(tid("d")).display.reportedName).toBeNull();

    expect(db.outsideGetAllCalls).toHaveLength(1);
    const paths = db.outsideGetAllCalls[0];
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths.filter((path) => path === "users/u2")).toHaveLength(1);
  });
});

describe("listReports reports", () => {
  const targetId = tid("a");
  const targetKey = "tk-secret";

  function seedReports() {
    return new FakeDb({
      "users/admin-1": { role: "super_admin" },
      [`reportTargets/${targetId}`]: baseTarget({
        targetKey,
        cycle: 2,
      }),
      [`reports/${tid("1")}`]: {
        targetKey,
        reason: "spam",
        detail: "d1",
        source: "client:line-push",
        cycle: 2,
        reporterUid: "secret-reporter-uid",
        reportedUid: "secret-reported-uid",
        createdAt: Timestamp.fromMillis(3000),
      },
      [`reports/${tid("2")}`]: {
        targetKey,
        reason: "harassment",
        detail: "d2",
        source: "client:line-push",
        cycle: 2,
        reporterUid: "secret-reporter-uid",
        reportedUid: "secret-reported-uid",
        createdAt: Timestamp.fromMillis(2000),
      },
      [`reports/${tid("3")}`]: {
        targetKey,
        reason: "spam",
        detail: "d3",
        source: "client:line-push",
        cycle: 2,
        reporterUid: "secret-reporter-uid",
        reportedUid: "secret-reported-uid",
        createdAt: Timestamp.fromMillis(1000),
      },
      [`reports/${tid("4")}`]: {
        targetKey: "other-key",
        reason: "spam",
        detail: "d4",
        source: "client:line-push",
        cycle: 1,
        reporterUid: "secret-reporter-uid",
        reportedUid: "secret-reported-uid",
        createdAt: Timestamp.fromMillis(4000),
      },
    });
  }

  it("只回該 targetKey、降冪、欄位白名單且分頁", async () => {
    const db = seedReports();
    const { handler } = makeList(db);

    const page1 = await handler(req("admin-1", {
      mode: "reports",
      reportTargetId: targetId,
      limit: 2,
    }));

    expect(page1.currentCycle).toBe(2);
    expect(page1.items).toHaveLength(2);
    expect(page1.items.map((item) => item.detail)).toEqual(["d1", "d2"]);
    expect(page1.items.map((item) => item.createdAtMs)).toEqual([3000, 2000]);
    expect(page1.nextCursor).toBe(tid("2"));

    page1.items.forEach((item) => {
      expect(Object.keys(item)).toEqual([
        "reason",
        "detail",
        "source",
        "cycle",
        "createdAtMs",
      ]);
    });
    expect(JSON.stringify(page1)).not.toContain("secret-reporter-uid");
    expect(JSON.stringify(page1)).not.toContain("secret-reported-uid");

    const page2 = await handler(req("admin-1", {
      mode: "reports",
      reportTargetId: targetId,
      cursor: tid("2"),
      limit: 2,
    }));
    expect(page2.items.map((item) => item.detail)).toEqual(["d3"]);
    expect(page2.nextCursor).toBeNull();
  });

  it("cursor 指向其他 targetKey 回 REPORT_INVALID", async () => {
    const db = seedReports();
    const { handler } = makeList(db);

    await expectError(
      handler(req("admin-1", {
        mode: "reports",
        reportTargetId: targetId,
        cursor: tid("4"),
      })),
      "invalid-argument",
      "REPORT_INVALID",
    );
  });

  it("reportTargetId 不存在回 REPORT_TARGET_NOT_FOUND", async () => {
    const db = seedReports();
    const { handler } = makeList(db);

    await expectError(
      handler(req("admin-1", {
        mode: "reports",
        reportTargetId: tid("f"),
      })),
      "not-found",
      "REPORT_TARGET_NOT_FOUND",
    );
  });

  it("格式錯回 REPORT_INVALID", async () => {
    const db = seedReports();
    const { handler } = makeList(db);

    await expectError(
      handler(req("admin-1", {
        mode: "reports",
        reportTargetId: "bad-id",
      })),
      "invalid-argument",
      "REPORT_INVALID",
    );
  });
});

describe("參數白名單", () => {
  it("多 key、limit 邊界、mode 錯都回 REPORT_INVALID", async () => {
    const db = new FakeDb({ "users/admin-1": { role: "super_admin" } });
    const { handler } = makeList(db);

    const badDataList = [
      { mode: "targets", status: "open", extra: 1 },
      { mode: "targets", status: "open", limit: 0 },
      { mode: "targets", status: "open", limit: 31 },
      { mode: "targets", status: "open", limit: 1.5 },
      { mode: "wrong", status: "open" },
      { mode: "reports", reportTargetId: tid("a"), extra: true },
    ];

    for (const data of badDataList) {
      await expectError(
        handler(req("admin-1", data)),
        "invalid-argument",
        "REPORT_INVALID",
      );
    }
  });
});

describe("resolveReport", () => {
  function seedResolve(targetOverrides = {}, extraSeed = {}) {
    const id = tid("a");
    const seed = {
      "users/admin-1": { role: "super_admin" },
      [`reportTargets/${id}`]: baseTarget(targetOverrides),
      ...extraSeed,
    };
    return { db: new FakeDb(seed), id };
  }

  it("dismissed 成功並寫入欄位與稽核", async () => {
    const { db, id } = seedResolve({
      lastReportAt: Timestamp.fromMillis(1000),
    });
    const writeAuditEntry = jest.fn().mockResolvedValue(undefined);
    const { handler } = makeResolve(db, { writeAuditEntry });

    await expect(handler(req("admin-1", {
      reportTargetId: id,
      outcome: "dismissed",
      note: "  ok  ",
    }))).resolves.toEqual({ ok: true });

    const data = db.data(`reportTargets/${id}`);
    expect(data.status).toBe("resolved");
    expect(data.outcome).toBe("dismissed");
    expect(data.note).toBe("ok");
    expect(data.resolvedByUid).toBe("admin-1");
    expect(data.resolvedAt.toMillis()).toBe(5000);
    expect(data.expireAt.toMillis()).toBe(5000 + RESOLVE_RETENTION_MS);
    expect(data.updatedAt).toBe("SERVER_TS");

    expect(writeAuditEntry).toHaveBeenCalledWith({
      actorUid: "admin-1",
      actorRole: "super_admin",
      action: "report_resolve",
      targetType: "system",
      targetId: "",
      source: "cloud_function",
      meta: { reportTargetId: id, outcome: "dismissed" },
    });
  });

  it("已處理回 REPORT_ALREADY_RESOLVED 且資料不變", async () => {
    const { db, id } = seedResolve();
    const { handler } = makeResolve(db);

    await handler(req("admin-1", {
      reportTargetId: id,
      outcome: "dismissed",
    }));
    const before = db.data(`reportTargets/${id}`);

    await expectError(
      handler(req("admin-1", {
        reportTargetId: id,
        outcome: "dismissed",
      })),
      "failed-precondition",
      "REPORT_ALREADY_RESOLVED",
    );
    expect(db.data(`reportTargets/${id}`)).toEqual(before);
  });

  it("不存在回 REPORT_TARGET_NOT_FOUND", async () => {
    const db = new FakeDb({ "users/admin-1": { role: "super_admin" } });
    const { handler } = makeResolve(db);

    await expectError(
      handler(req("admin-1", {
        reportTargetId: tid("f"),
        outcome: "dismissed",
      })),
      "not-found",
      "REPORT_TARGET_NOT_FOUND",
    );
  });

  it("content_removed 依對象狀態核對", async () => {
    const cases = [
      {
        name: "comment deleted false",
        target: {
          targetType: "comment",
          ids: { eventId: "ev1", commentId: "cm1" },
        },
        extra: { "events/ev1/comments/cm1": { deleted: false } },
        ok: false,
      },
      {
        name: "comment deleted true",
        target: {
          targetType: "comment",
          ids: { eventId: "ev1", commentId: "cm1" },
        },
        extra: { "events/ev1/comments/cm1": { deleted: true } },
        ok: true,
      },
      {
        name: "comment missing",
        target: {
          targetType: "comment",
          ids: { eventId: "ev1", commentId: "cm1" },
        },
        extra: {},
        ok: true,
      },
      {
        name: "event active",
        target: {
          targetType: "event",
          ids: { eventId: "ev1" },
        },
        extra: { "events/ev1": { status: "active" } },
        ok: false,
      },
      {
        name: "event cancelled",
        target: {
          targetType: "event",
          ids: { eventId: "ev1" },
        },
        extra: { "events/ev1": { status: "cancelled" } },
        ok: true,
      },
      {
        name: "team exists",
        target: {
          targetType: "team",
          ids: { teamId: "tm1" },
        },
        extra: { "teams/tm1": { name: "俱樂部" } },
        ok: false,
      },
      {
        name: "team missing",
        target: {
          targetType: "team",
          ids: { teamId: "tm1" },
        },
        extra: {},
        ok: true,
      },
      {
        name: "user always mismatch",
        target: {
          targetType: "user",
          ids: { uid: "u1" },
        },
        extra: {},
        ok: false,
      },
    ];

    for (const testCase of cases) {
      const { db, id } = seedResolve(testCase.target, testCase.extra);
      const { handler } = makeResolve(db);

      if (testCase.ok) {
        await expect(handler(req("admin-1", {
          reportTargetId: id,
          outcome: "content_removed",
        }))).resolves.toEqual({ ok: true });
        expect(db.data(`reportTargets/${id}`).status).toBe("resolved");
      } else {
        await expectError(
          handler(req("admin-1", {
            reportTargetId: id,
            outcome: "content_removed",
          })),
          "failed-precondition",
          "REPORT_OUTCOME_MISMATCH",
        );
        expect(db.data(`reportTargets/${id}`).status).toBe("open");
      }
    }
  });

  it("restricted 依 isRestricted 核對", async () => {
    for (const isRestricted of [false, true]) {
      const { db, id } = seedResolve({
        reportedUid: "u1",
      }, {
        "users/u1": { isRestricted },
      });
      const { handler } = makeResolve(db);

      if (isRestricted) {
        await expect(handler(req("admin-1", {
          reportTargetId: id,
          outcome: "restricted",
        }))).resolves.toEqual({ ok: true });
        expect(db.data(`reportTargets/${id}`).status).toBe("resolved");
      } else {
        await expectError(
          handler(req("admin-1", {
            reportTargetId: id,
            outcome: "restricted",
          })),
          "failed-precondition",
          "REPORT_OUTCOME_MISMATCH",
        );
        expect(db.data(`reportTargets/${id}`).status).toBe("open");
      }
    }
  });

  it("note 去控制字元、201 字拒、空白存 null", async () => {
    {
      const { db, id } = seedResolve();
      const { handler } = makeResolve(db);
      await handler(req("admin-1", {
        reportTargetId: id,
        outcome: "dismissed",
        note: "  A\u0000B  ",
      }));
      expect(db.data(`reportTargets/${id}`).note).toBe("AB");
    }

    {
      const { db, id } = seedResolve();
      const { handler } = makeResolve(db);
      await expectError(
        handler(req("admin-1", {
          reportTargetId: id,
          outcome: "dismissed",
          note: "字".repeat(201),
        })),
        "invalid-argument",
        "REPORT_INVALID",
      );
      expect(db.data(`reportTargets/${id}`).status).toBe("open");
    }

    {
      const { db, id } = seedResolve();
      const { handler } = makeResolve(db);
      await handler(req("admin-1", {
        reportTargetId: id,
        outcome: "dismissed",
        note: "   ",
      }));
      expect(db.data(`reportTargets/${id}`).note).toBeNull();
    }
  });

  it("writeAuditEntry 丟錯仍回 ok 並有 warn", async () => {
    const { db, id } = seedResolve();
    const logger = silentLogger();
    const writeAuditEntry = jest.fn().mockRejectedValue(new Error("audit secret"));
    const { handler } = makeResolve(db, { logger, writeAuditEntry });

    await expect(handler(req("admin-1", {
      reportTargetId: id,
      outcome: "dismissed",
    }))).resolves.toEqual({ ok: true });

    expect(logger.warn).toHaveBeenCalledTimes(1);
    const warnArgs = logger.warn.mock.calls[0];
    expect(Object.keys(warnArgs[1]).sort()).toEqual(["code", "stage", "uid"]);
    expect(warnArgs[1].stage).toBe("audit");
    expect(JSON.stringify(warnArgs)).not.toContain("audit secret");
  });
});

describe("與 submitReport 銜接", () => {
  it("處理後再有新檢舉回到 open 且 cycle 2", async () => {
    let nowMs = 1700000000000;
    const db = new FakeDb({
      "users/admin-1": { role: "super_admin" },
      "events/ev1/comments/cm1": {
        authorUid: "author-1",
        body: "BODY-秘密-777",
      },
    });

    const submitHandler = createSubmitReportHandler({
      db,
      HttpsError: FakeHttpsError,
      FieldValue,
      Timestamp,
      logger: silentLogger(),
      now: () => nowMs,
      pmBuildConversationId: () => null,
    });

    await submitHandler(req("reporter-1", {
      targetType: "comment",
      eventId: "ev1", commentId: "cm1",
      reason: "spam",
      detail: "第一次",
    }));

    const targetPaths = db.paths("reportTargets/");
    expect(targetPaths).toHaveLength(1);
    const targetPath = targetPaths[0];
    const targetId = targetPath.split("/").pop();
    expect(db.data(targetPath).status).toBe("open");
    expect(db.data(targetPath).cycle).toBe(1);

    const { handler: resolveHandler } = makeResolve(db);
    await resolveHandler(req("admin-1", {
      reportTargetId: targetId,
      outcome: "dismissed",
    }));
    expect(db.data(targetPath).status).toBe("resolved");

    nowMs += 1000;

    await submitHandler(req("reporter-2", {
      targetType: "comment",
      eventId: "ev1", commentId: "cm1",
      reason: "spam",
      detail: "第二次",
    }));

    expect(db.data(targetPath).status).toBe("open");
    expect(db.data(targetPath).cycle).toBe(2);
  });
});

describe("logger 掃描與非預期錯誤", () => {
  it("log 不包含 note、targetId、reportedUid、留言 body 或完整 uid", async () => {
    const targetId = tid("a");
    const reportedUid = "uid-secret-999";
    const callerUid = "admin-secret-999";
    const note = "NOTE-秘密-999";
    const body = "BODY-秘密-777";
    const db = new FakeDb({
      [`users/${callerUid}`]: { role: "super_admin" },
      [`users/${reportedUid}`]: { displayName: "秘密名稱" },
      "events/ev1/comments/cm1": { body },
      [`reportTargets/${targetId}`]: baseTarget({
        targetType: "comment",
        reportedUid,
        ids: { eventId: "ev1", commentId: "cm1" },
      }),
    });
    const logger = silentLogger();
    const list = makeList(db, { logger });
    const resolve = makeResolve(db, { logger });

    await list.handler(req(callerUid, {
      mode: "targets",
      status: "open",
      limit: 20,
    }));
    await resolve.handler(req(callerUid, {
      reportTargetId: targetId,
      outcome: "dismissed",
      note,
    }));

    const allCalls = [
      ...logger.info.mock.calls,
      ...logger.warn.mock.calls,
      ...logger.error.mock.calls,
    ];
    for (const args of allCalls) {
      const text = JSON.stringify(args);
      expect(text).not.toContain(note);
      expect(text).not.toContain(targetId);
      expect(text).not.toContain(reportedUid);
      expect(text).not.toContain(body);
      expect(text).not.toContain(callerUid);
    }

    const doneCalls = logger.info.mock.calls.filter((args) => (
      typeof args[0] === "string" && args[0].includes("] done")
    ));
    expect(doneCalls).toHaveLength(2);
  });

  it("非預期錯誤回 internal REPORT_FAILED 且 log 不含 documents/ 路徑", async () => {
    const { db, id } = seedResolveForError();
    const logger = silentLogger();
    db.runTransaction = jest.fn().mockRejectedValue(
      new Error("documents/reportTargets/secret/path"),
    );
    const { handler } = makeResolve(db, { logger });

    await expectError(
      handler(req("admin-1", {
        reportTargetId: id,
        outcome: "dismissed",
      })),
      "internal",
      "REPORT_FAILED",
    );

    const allCalls = [
      ...logger.info.mock.calls,
      ...logger.warn.mock.calls,
      ...logger.error.mock.calls,
    ];
    expect(JSON.stringify(allCalls)).not.toContain("documents/");
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledTimes(1);
  });

  function seedResolveForError() {
    const id = tid("a");
    const db = new FakeDb({
      "users/admin-1": { role: "super_admin" },
      [`reportTargets/${id}`]: baseTarget(),
    });
    return { db, id };
  }
});

// 站長 S3：檢舉權限預設只有 super_admin；兩個碼不得進入預設規則、admin 預設碼或個別授權白名單（Opus 審查補）
describe("檢舉權限碼不進預設規則與個別授權", () => {
  const fs = require("fs");
  const path = require("path");
  const source = fs.readFileSync(path.join(__dirname, "..", "..", "functions", "index.js"), "utf8");
  const block = (startMarker, endMarker) => {
    const start = source.indexOf(startMarker);
    const end = source.indexOf(endMarker, start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return source.slice(start, end);
  };

  it.each([
    ["DEFAULT_ROLE_ENTRY_PERMISSION_RULES", "const DEFAULT_ROLE_ENTRY_PERMISSION_RULES", "]);"],
    ["DEFAULT_ADMIN_PERMISSION_CODES", "const DEFAULT_ADMIN_PERMISSION_CODES", "]);"],
    ["USER_PERMISSION_GRANT_ALLOWED_CODES", "const USER_PERMISSION_GRANT_ALLOWED_CODES", "]);"],
    ["INHERENT_ROLE_PERMISSIONS", "const INHERENT_ROLE_PERMISSIONS", "});"],
  ])("%s 不含 admin.reports.*", (_name, startMarker, endMarker) => {
    expect(block(startMarker, endMarker)).not.toMatch(/admin\.reports\./);
  });
});
describe("系統過濾與還原欄位", () => {
  const at = { toMillis: () => 111 };
  const restoredAt = { toMillis: () => 222 };
  const KEYS = ["autoFilter", "contentRestoredAtMs", "restoredPendingClose"];

  async function listed(extra, status = "open") {
    const targetId = tid("a");
    const db = new FakeDb({
      "users/admin-1": { role: "super_admin" },
      [`reportTargets/${targetId}`]: baseTarget({ status, cycle: 2, ...extra }),
    });
    const list = makeList(db);
    const rows = await list.handler(req("admin-1", { mode: "targets", status, limit: 20 }));
    const detail = await list.handler(req("admin-1", { mode: "reports", reportTargetId: targetId, limit: 20 }));
    return [rows.items[0], detail];
  }

  it("沒有這些欄位的項目，回應不多任何鍵", async () => {
    for (const result of await listed({})) {
      for (const key of KEYS) expect(result).not.toHaveProperty(key);
    }
  });

  it("系統項目只回級別、分類、時間", async () => {
    for (const result of await listed({ autoFilter: { level: 1, category: "drugs", at, contentHash: "h" } })) {
      expect(result.autoFilter).toEqual({ level: 1, category: "drugs", atMs: 111 });
      expect(result).not.toHaveProperty("contentRestoredAtMs");
    }
  });

  it.each([
    ["同一輪還沒結案", "open", 2, true],
    ["上一輪的還原", "open", 1, false],
    ["已結案", "resolved", 2, false],
  ])("還原：%s", async (_label, status, contentRestoredCycle, pending) => {
    for (const result of await listed({ contentRestoredAt: restoredAt, contentRestoredCycle }, status)) {
      expect(result).toMatchObject({ contentRestoredAtMs: 222, restoredPendingClose: pending });
    }
  });
});

describe("遮過字的留言", () => {
  const crypto = require("crypto");
  const hash = (text) => crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 40);
  const createTime = { seconds: 100, nanoseconds: 5000 };
  const original = {
    level: 2, authorUid: "u1", maskedHash: hash("前＊＊後"), contentCreateTime: createTime, body: "原本的字",
  };

  async function listed({ originalPatch = {}, contentTime = createTime, body = "前＊＊後", stored = true } = {}) {
    const targetId = tid("a");
    const target = baseTarget();
    const contentPath = `events/${target.ids.eventId}/comments/${target.ids.commentId}`;
    const db = new FakeDb({
      "users/admin-1": { role: "super_admin" },
      [`reportTargets/${targetId}`]: target,
      [contentPath]: { authorUid: "u1", authorName: "A", body, deleted: false },
      ...(stored ? { [`moderationOriginals/${targetId}`]: { ...original, ...originalPatch } } : {}),
    });
    db.createTimes.set(contentPath, contentTime);
    const list = makeList(db);
    const rows = await list.handler(req("admin-1", { mode: "targets", status: "open", limit: 20 }));
    const detail = await list.handler(req("admin-1", { mode: "reports", reportTargetId: targetId, limit: 20 }));
    expect(JSON.stringify([rows, detail])).not.toContain("原本的字");
    return [rows.items[0], detail];
  }

  it("帶出 filterMasked，不帶原文", async () => {
    for (const result of await listed()) expect(result.filterMasked).toBe(true);
  });

  it.each([
    ["沒有保存原文", { stored: false }],
    ["同代號重建的文件", { contentTime: { seconds: 100, nanoseconds: 6000 } }],
    ["內文已改", { body: "別的" }],
    ["已還原", { originalPatch: { restored: true } }],
    ["一級原文", { originalPatch: { level: 1 } }],
    ["原文已過期", { originalPatch: { expireAt: { toMillis: () => 1 } } }],
  ])("%s：不帶", async (_label, options) => {
    for (const result of await listed(options)) expect(result).not.toHaveProperty("filterMasked");
  });
});

describe("使用者檢舉列的 canResetProfile", () => {
  const member = (ch) => `U${ch.repeat(32)}`;
  const userTarget = (uid, overrides = {}) => baseTarget({ targetType: "user", ids: { uid }, reportedUid: uid, ...overrides });

  function seed() {
    return new FakeDb({
      "users/admin-1": { role: "super_admin" },
      [`reportTargets/${tid("a")}`]: userTarget(member("a")),
      [`reportTargets/${tid("b")}`]: userTarget(member("b")),
      [`reportTargets/${tid("c")}`]: userTarget(member("c")),
      [`reportTargets/${tid("d")}`]: userTarget("u1"),
      [`reportTargets/${tid("e")}`]: baseTarget({ reportedUid: member("a") }),
      [`reportTargets/${tid("f")}`]: userTarget(member("a"), { status: "resolved" }),
      [`authSources/${member("a")}`]: { provider: "apple" },
      [`authSources/${member("b")}`]: { provider: "line" },
      "authSources/u1": { provider: "apple" },
    });
  }

  async function list(db, status) {
    const { handler } = makeList(db);
    const page = await handler(req("admin-1", { mode: "targets", status, limit: 30 }));
    return Object.fromEntries(page.items.map((item) => [item.reportTargetId, item]));
  }

  it("只有待處理、對象是使用者且為 Apple 會員時帶 true", async () => {
    const db = seed();
    const items = await list(db, "open");
    expect(items[tid("a")].canResetProfile).toBe(true);
    for (const ch of ["b", "c", "d", "e"]) expect(items[tid(ch)]).not.toHaveProperty("canResetProfile");
    expect(db.outsideGetAllCalls).toHaveLength(1);
    expect(db.outsideGetAllCalls[0].filter((path) => path.startsWith("authSources/")).sort())
      .toEqual(["a", "b", "c"].map((ch) => `authSources/${member(ch)}`));
  });

  it("已結案列表不帶也不讀登入來源", async () => {
    const db = seed();
    const items = await list(db, "resolved");
    expect(items[tid("f")]).not.toHaveProperty("canResetProfile");
    expect(db.outsideGetAllCalls.flat().filter((path) => path.startsWith("authSources/"))).toEqual([]);
  });
});
