"use strict";

// 會員登入來源判斷（functions/auth-source.js）。假代號只用符合格式的重複字元。

const {
  AUTH_SOURCES_COLLECTION,
  isAppleMember,
  shouldSkipLineForAppleMember,
} = require("../../functions/auth-source");

const UID = `U${"a".repeat(32)}`;

function createDb(docs = {}, { error } = {}) {
  const reads = [];
  return {
    reads,
    collection: (name) => ({
      doc: (id) => ({
        get: async () => {
          reads.push(`${name}/${id}`);
          if (error) throw error;
          const data = docs[`${name}/${id}`];
          return { exists: data !== undefined, data: () => data };
        },
      }),
    }),
  };
}

const withSource = (data) => createDb({ [`${AUTH_SOURCES_COLLECTION}/${UID}`]: data });

describe("isAppleMember（嚴格版）", () => {
  test('provider 為 "apple" 時為 true，讀 authSources/{代號}', async () => {
    const db = withSource({ provider: "apple" });
    await expect(isAppleMember(db, UID)).resolves.toBe(true);
    expect(db.reads).toEqual([`authSources/${UID}`]);
  });

  test("沒有文件時為 false", async () => {
    await expect(isAppleMember(createDb(), UID)).resolves.toBe(false);
  });

  test.each([
    ["provider 是 line", { provider: "line" }],
    ["大小寫不同", { provider: "Apple" }],
    ["布林 true", { provider: true }],
    ["缺欄位", { createdAt: 1 }],
    ["沒有內容", null],
  ])("%s 時為 false", async (_name, data) => {
    await expect(isAppleMember(withSource(data), UID)).resolves.toBe(false);
  });

  test.each([
    ["空字串", ""],
    ["null", null],
    ["含斜線", `U${"a".repeat(30)}/b`],
    ["大寫十六進位", `U${"A".repeat(32)}`],
    ["31 碼", `U${"a".repeat(31)}`],
    ["33 碼", `U${"a".repeat(33)}`],
  ])("代號格式不符（%s）：false 且零讀取", async (_name, uid) => {
    const db = createDb({}, { error: new Error("should not read") });
    await expect(isAppleMember(db, uid)).resolves.toBe(false);
    expect(db.reads).toEqual([]);
  });

  test("讀取丟錯時往外丟", async () => {
    const error = new Error("unavailable");
    await expect(isAppleMember(createDb({}, { error }), UID)).rejects.toBe(error);
  });
});

describe("shouldSkipLineForAppleMember（只供 LINE 發送）", () => {
  const failing = () => createDb({}, {
    error: Object.assign(new Error(`5 NOT_FOUND: authSources/${UID}`), { code: 14 }),
  });

  test("Apple 會員略過、其他照發，不記警示", async () => {
    const logger = { warn: jest.fn() };
    await expect(shouldSkipLineForAppleMember({
      db: withSource({ provider: "apple" }), uid: UID, logger, entry: "push_queue",
    })).resolves.toBe(true);
    await expect(shouldSkipLineForAppleMember({
      db: createDb(), uid: UID, logger, entry: "push_queue",
    })).resolves.toBe(false);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  test("讀取丟錯時回 false 並記一次警示；沒有完整代號與錯誤原文", async () => {
    const logger = { warn: jest.fn() };
    await expect(shouldSkipLineForAppleMember({ db: failing(), uid: UID, logger, entry: "push_queue" }))
      .resolves.toBe(false);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith("[authSource] read failed, LINE allowed", {
      entry: "push_queue", uid: `Ua${"*".repeat(29)}aa`, code: 14,
    });
    const text = JSON.stringify(logger.warn.mock.calls);
    expect(text).not.toContain(UID);
    expect(text).not.toContain("NOT_FOUND");
  });

  test("記錄器也丟錯時仍回 false", async () => {
    const logger = { warn: () => { throw new Error("logger down"); } };
    await expect(shouldSkipLineForAppleMember({ db: failing(), uid: UID, logger, entry: "push_queue" }))
      .resolves.toBe(false);
  });
});
