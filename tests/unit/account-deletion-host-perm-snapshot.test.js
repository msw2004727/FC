"use strict";

// 3a W7-7 前置：活動主辦／委託人權限判斷的行為快照（顧問 §3.1789「碰 R-REG／R-IAM 欄位先快照單獨 commit」）。
// 只讀 functions/index.js 既有判斷，不改任何產品碼；W7-7 主辦移交以同一組判斷證明新主辦權限生效。

const { loadFunctionsIndex } = require("./registration-callable-harness");

const { exports: fnExports } = loadFunctionsIndex({
  exposeInternals: ["isEventOwnerForUid", "isEventDelegateForUid", "canManageScopedEventForAccess"],
});
const { isEventOwnerForUid, isEventDelegateForUid, canManageScopedEventForAccess } = fnExports.__internals;

const HOST = "U_TEST_host0001";
const DELEGATE = "U_TEST_dele0002";
const OTHER = "U_TEST_othe0003";

describe("活動主辦／委託人權限判斷快照", () => {
  test("主辦三欄任一等於 uid 即為主辦；空值、相近字串不算", () => {
    expect(isEventOwnerForUid({ creatorUid: HOST }, HOST)).toBe(true);
    expect(isEventOwnerForUid({ ownerUid: HOST }, HOST)).toBe(true);
    expect(isEventOwnerForUid({ captainUid: HOST }, HOST)).toBe(true);
    expect(isEventOwnerForUid({ creatorUid: HOST }, HOST + "x")).toBe(false);
    expect(isEventOwnerForUid({ creatorUid: "" }, "")).toBe(false);
    expect(isEventOwnerForUid(null, HOST)).toBe(false);
    expect(isEventOwnerForUid({ delegateUids: [HOST] }, HOST)).toBe(false);
  });

  test("委託人只看 delegateUids（不看 delegates 物件陣列）", () => {
    expect(isEventDelegateForUid({ delegateUids: [DELEGATE] }, DELEGATE)).toBe(true);
    expect(isEventDelegateForUid({ delegates: [{ uid: DELEGATE }] }, DELEGATE)).toBe(false);
    expect(isEventDelegateForUid({ delegateUids: [" " + DELEGATE + " "] }, DELEGATE)).toBe(true);
    expect(isEventDelegateForUid({ delegateUids: "x" }, DELEGATE)).toBe(false);
  });

  test("範圍管理權＝主辦或委託人", () => {
    const event = { creatorUid: HOST, delegateUids: [DELEGATE] };
    expect(canManageScopedEventForAccess(event, HOST)).toBe(true);
    expect(canManageScopedEventForAccess(event, DELEGATE)).toBe(true);
    expect(canManageScopedEventForAccess(event, OTHER)).toBe(false);
  });
});
