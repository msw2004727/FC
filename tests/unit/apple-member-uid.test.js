"use strict";

const crypto = require("crypto");

const { appleIdentityDocId, generateAppleMemberUid } = require("../../functions/apple-member-uid");
const { REVIEWER_DEMO_HOST_UID } = require("../../functions/qa-test-mode-core");

// 依序回傳指定代號的隨機來源。
function sequence(...uids) {
  const queue = uids.slice();
  return jest.fn(size => {
    expect(size).toBe(16);
    return Buffer.from(queue.shift().slice(1), "hex");
  });
}
const uidOf = () => `U${crypto.randomBytes(16).toString("hex")}`;
const QA_UID = `U${"0".repeat(28)}0001`;
const REVIEWER_UID = `U${"0".repeat(28)}0091`;
const free = async () => false;

describe("對照文件 ID", () => {
  test("是使用者代號的 SHA-256", () => {
    const sub = `sub.${crypto.randomBytes(8).toString("hex")}`;
    expect(appleIdentityDocId(sub)).toBe(crypto.createHash("sha256").update(sub).digest("hex"));
    expect(appleIdentityDocId(sub)).toMatch(/^[0-9a-f]{64}$/);
  });

  test.each([undefined, "", " ", 5, "s".repeat(256)])("格式不符：%p", sub => {
    expect(() => appleIdentityDocId(sub)).toThrow("invalid_input");
  });
});

describe("會員代號", () => {
  test("格式正確且每次不同", async () => {
    const first = await generateAppleMemberUid({ randomBytes: crypto.randomBytes, isTaken: free });
    const second = await generateAppleMemberUid({ randomBytes: crypto.randomBytes, isTaken: free });
    expect(first).toMatch(/^U[0-9a-f]{32}$/);
    expect(second).not.toBe(first);
  });

  test.each([
    ["QA", QA_UID],
    ["審查", REVIEWER_UID],
    ["示範主辦", REVIEWER_DEMO_HOST_UID],
  ])("%s 保留代號重新產生，且不查詢", async (_, reserved) => {
    const next = uidOf();
    const isTaken = jest.fn(free);
    await expect(generateAppleMemberUid({ randomBytes: sequence(reserved, next), isTaken })).resolves.toBe(next);
    expect(isTaken.mock.calls).toEqual([[next]]);
  });

  test("已存在就重新產生", async () => {
    const [used, next] = [uidOf(), uidOf()];
    const isTaken = jest.fn(async uid => uid === used);
    await expect(generateAppleMemberUid({ randomBytes: sequence(used, next), isTaken })).resolves.toBe(next);
    expect(isTaken).toHaveBeenCalledTimes(2);
  });

  test("第 4 個候選可用", async () => {
    const uids = [uidOf(), uidOf(), uidOf(), uidOf()];
    const isTaken = async uid => uid !== uids[3];
    await expect(generateAppleMemberUid({ randomBytes: sequence(...uids), isTaken })).resolves.toBe(uids[3]);
  });

  test("4 個都不行就失敗，保留代號也算次數", async () => {
    const randomBytes = sequence(QA_UID, uidOf(), uidOf(), uidOf(), uidOf());
    const isTaken = jest.fn(async () => true);
    await expect(generateAppleMemberUid({ randomBytes, isTaken })).rejects.toMatchObject({ code: "uid_exhausted" });
    expect(randomBytes).toHaveBeenCalledTimes(4);
    expect(isTaken).toHaveBeenCalledTimes(3);
  });

  test("查詢丟錯就往外丟", async () => {
    const failure = new Error("lookup failed");
    const isTaken = jest.fn(async () => { throw failure; });
    await expect(generateAppleMemberUid({ randomBytes: crypto.randomBytes, isTaken })).rejects.toBe(failure);
    expect(isTaken).toHaveBeenCalledTimes(1);
  });

  test.each([undefined, null, 0, "false"])("查詢回傳 %p 算失敗", async value => {
    const isTaken = jest.fn(async () => value);
    await expect(generateAppleMemberUid({ randomBytes: crypto.randomBytes, isTaken })).rejects.toThrow(TypeError);
    expect(isTaken).toHaveBeenCalledTimes(1);
  });
});
