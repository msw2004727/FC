"use strict";

// saveModerationWords。詞庫一律用假詞。

const { FakeDb, FieldValue, FakeHttpsError } = require("./moderation-fake-db");
const { createSaveModerationWordsHandler } = require("../../functions/content-filter-admin");
const { maskUid } = require("../../functions/notification-fields");

function setup({ role = "super_admin", docs = {}, auditFails = false } = {}) {
  const db = new FakeDb(docs);
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const writeAuditEntry = jest.fn(async () => {
    if (auditFails) throw new Error("audit down");
  });
  const handler = createSaveModerationWordsHandler({
    db,
    HttpsError: FakeHttpsError,
    FieldValue,
    logger,
    getCallerAccessContext: async () => ({ role }),
    writeAuditEntry,
  });
  const call = (data, auth = { uid: "uidSuper" }) => handler({ auth, data });
  return { db, logger, writeAuditEntry, call };
}

const input = (patch = {}) => ({ level: 2, expectedVersion: 0, zh: ["戊己"], en: ["zzqx"], except: [], ...patch });

test("未登入拒絕", async () => {
  const t = setup();
  await expect(t.call(input(), null)).rejects.toMatchObject({ code: "unauthenticated" });
  expect(t.db.data("moderationWords/level2")).toBeFalsy();
});

test.each(["user", "coach", "captain", "venue_owner", "admin"])("%s 不能改", async (role) => {
  const t = setup({ role });
  await expect(t.call(input())).rejects.toMatchObject({ code: "permission-denied" });
  expect(t.db.data("moderationWords/level2")).toBeFalsy();
  expect(t.writeAuditEntry).not.toHaveBeenCalled();
});

test.each([
  ["多餘欄位", input({ version: 9 })],
  ["級別錯", input({ level: "2" })],
  ["缺欄位", { level: 2, expectedVersion: 0, zh: [] }],
  ["一級放兩字詞", input({ level: 1 })],
  ["缺 expectedVersion", input({ expectedVersion: undefined })],
  ["expectedVersion 是字串", input({ expectedVersion: "0" })],
  ["expectedVersion 是負數", input({ expectedVersion: -1 })],
  ["expectedVersion 是小數", input({ expectedVersion: 0.5 })],
  ["中英文都空", input({ zh: [], en: [] })],
  ["中英文都空但有例外詞", input({ zh: [], en: [], except: ["戊己癸"] })],
  ["不是物件", null],
])("拒絕：%s", async (_label, data) => {
  const t = setup();
  await expect(t.call(data)).rejects.toMatchObject({ code: "invalid-argument" });
  expect(t.db.data("moderationWords/level2")).toBeFalsy();
});

test("第一次寫入與覆蓋：版本遞增、數新增刪除", async () => {
  const t = setup();
  await expect(t.call(input())).resolves.toEqual({ ok: true, version: 1, added: 2, removed: 0 });
  await expect(t.call(input({ expectedVersion: 1, zh: ["庚辛"], except: ["戊己癸"] })))
    .resolves.toEqual({ ok: true, version: 2, added: 2, removed: 1 });
  expect(t.db.data("moderationWords/level2")).toMatchObject({
    version: 2,
    zh: ["庚辛"],
    en: ["zzqx"],
    except: ["戊己癸"],
  });
  expect(Object.keys(t.db.data("moderationWords/level2")).sort())
    .toEqual(["en", "except", "updatedAt", "version", "zh"]);
});

test("只有中文或只有英文可以存", async () => {
  const t = setup();
  await expect(t.call(input({ en: [] }))).resolves.toMatchObject({ version: 1 });
  await expect(t.call(input({ zh: [], expectedVersion: 1 }))).resolves.toMatchObject({ version: 2 });
});

describe("版本比對", () => {
  const expectConflict = async (t, promise) => {
    await expect(promise).rejects.toMatchObject({ code: "aborted", message: "WORDS_CONFLICT" });
    expect(t.writeAuditEntry).not.toHaveBeenCalled();
  };

  test.each([0, 1, 3])("目前版本 2，帶 %i：零寫入、不寫稽核", async (expectedVersion) => {
    const stored = { version: 2, zh: ["庚辛"], en: [], except: [] };
    const t = setup({ docs: { "moderationWords/level2": stored } });
    await expectConflict(t, t.call(input({ expectedVersion })));
    expect(t.db.data("moderationWords/level2")).toEqual(stored);
  });

  test("文件不存在只接受 0", async () => {
    const t = setup();
    await expectConflict(t, t.call(input({ expectedVersion: 1 })));
    expect(t.db.data("moderationWords/level2")).toBeFalsy();
  });

  test("交易開始前版本已被別人改掉：以交易內讀到的為準", async () => {
    const t = setup({ docs: { "moderationWords/level2": { version: 1, zh: ["庚辛"], en: [], except: [] } } });
    const other = { version: 2, zh: ["壬癸"], en: [], except: [] };
    const run = t.db.runTransaction.bind(t.db);
    t.db.runTransaction = async (fn) => {
      await t.db.collection("moderationWords").doc("level2").set(other);
      return run(fn);
    };
    await expectConflict(t, t.call(input({ expectedVersion: 1 })));
    expect(t.db.data("moderationWords/level2")).toEqual(other);
  });

  test("兩人帶同一版本同時送，只有一個成功", async () => {
    const t = setup();
    const results = await Promise.allSettled([t.call(input()), t.call(input({ zh: ["庚辛"] }))]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(t.db.data("moderationWords/level2").version).toBe(1);
    expect(t.writeAuditEntry).toHaveBeenCalledTimes(1);
  });
});

test("一級寫到一級文件", async () => {
  const t = setup();
  await t.call({ level: 1, expectedVersion: 0, zh: ["甲乙丙"], en: [], except: [] });
  expect(t.db.data("moderationWords/level1")).toMatchObject({ zh: ["甲乙丙"] });
  expect(t.db.data("moderationWords/level2")).toBeFalsy();
});

test("稽核與 log 只有數量，沒有詞", async () => {
  const t = setup();
  await t.call(input());
  expect(t.writeAuditEntry).toHaveBeenCalledWith(expect.objectContaining({
    actorUid: "uidSuper",
    action: "moderation_words_update",
    meta: { level: 2, version: 1, addedCount: 2, removedCount: 0 },
  }));
  const written = JSON.stringify([t.writeAuditEntry.mock.calls, t.logger.info.mock.calls]);
  expect(written).not.toContain("戊己");
  expect(written).not.toContain("zzqx");
});

test("稽核失敗不影響結果；error log 只有遮罩代號、級別、版本", async () => {
  const t = setup({ auditFails: true });
  await expect(t.call(input())).resolves.toMatchObject({ ok: true });
  expect(t.logger.error).toHaveBeenCalledWith("[saveModerationWords] audit failed", {
    uid: maskUid("uidSuper"),
    level: 2,
    version: 1,
  });
  const logged = JSON.stringify(t.logger.error.mock.calls);
  for (const secret of ["戊己", "zzqx", "audit down", "uidSuper"]) expect(logged).not.toContain(secret);
});

test("分類：存檔保留；沒帶就清掉；格式不對整份不寫", async () => {
  const t = setup();
  await t.call(input({ categories: { insult: ["戊己"] } }));
  expect(t.db.data("moderationWords/level2").categories).toEqual({ insult: ["戊己"] });
  await expect(t.call(input({ expectedVersion: 1, categories: { nope: ["戊己"] } })))
    .rejects.toMatchObject({ code: "invalid-argument" });
  expect(t.db.data("moderationWords/level2").version).toBe(1);
  await t.call(input({ expectedVersion: 1 }));
  expect(t.db.data("moderationWords/level2")).not.toHaveProperty("categories");
});
