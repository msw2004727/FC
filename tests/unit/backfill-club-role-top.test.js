/** 俱樂部最高職位回填腳本（scripts/backfill-club-role-top.js）：參數防呆、計畫、冪等、計畫雜湊與筆數確認。 */
const os = require("os");
const path = require("path");
const { parseArgs, buildPlan, formatPlanReport, PLAN_MAX, maskUid } = require("../../scripts/backfill-club-role-top");

const A = "Ua1111111111";
const B = "Ub2222222222";
const C = "Uc3333333333";
const argv = (...a) => ["node", "x", ...a];
const HASH = "a".repeat(64);

describe("parseArgs", () => {
  test("預設 dry-run", () => expect(parseArgs(argv()).mode).toBe("dry-run"));
  test("有金鑰檔環境變數就拒絕", () => {
    expect(() => parseArgs(argv(), { GOOGLE_APPLICATION_CREDENTIALS: "k.json" })).toThrow("KEY_FILE_NOT_ALLOWED");
  });
  test("--execute 一定要筆數與雜湊", () => {
    expect(() => parseArgs(argv("--execute"))).toThrow("EXECUTE_REQUIRES_COUNT_AND_HASH");
    expect(() => parseArgs(argv("--execute", "--confirm-count", "3"))).toThrow("EXECUTE_REQUIRES_COUNT_AND_HASH");
    expect(parseArgs(argv("--execute", "--confirm-count", "3", "--plan-hash", HASH)).mode).toBe("execute");
  });
  test("沒 --execute 不能帶筆數／雜湊", () => {
    expect(() => parseArgs(argv("--confirm-count", "3"))).toThrow("COUNT_AND_HASH_REQUIRE_EXECUTE");
  });
  test("壞雜湊、壞筆數、未知旗標", () => {
    expect(() => parseArgs(argv("--execute", "--confirm-count", "3", "--plan-hash", "xyz"))).toThrow("INVALID_PLAN_HASH");
    expect(() => parseArgs(argv("--execute", "--confirm-count", "-1", "--plan-hash", HASH))).toThrow("INVALID_CONFIRM_COUNT");
    expect(() => parseArgs(argv("--force"))).toThrow("UNKNOWN_FLAG");
  });
  test("輸出夾只能在 docs/ 或暫存目錄", () => {
    expect(() => parseArgs(argv("--out", "C:/Windows"))).toThrow("OUT_NOT_LOCAL_ONLY");
    expect(parseArgs(argv("--out", path.join(os.tmpdir(), "crt"))).outDir).toContain("crt");
  });
  test("回退要備份檔；不能混 --clear", () => {
    expect(() => parseArgs(argv("--rollback"))).toThrow("ROLLBACK_REQUIRES_BACKUP");
    expect(() => parseArgs(argv("--rollback", "--backup", "b.json", "--clear"))).toThrow("ROLLBACK_FLAG_CONFLICT");
    expect(() => parseArgs(argv("--rollback", "--backup", "b.json", "--execute"))).toThrow("ROLLBACK_EXECUTE_REQUIRES_CONFIRM_COUNT");
    expect(parseArgs(argv("--clear")).mode).toBe("clear-dry-run");
  });
});

describe("buildPlan", () => {
  const teamDatas = [{ captainUid: A, coachUids: [B] }, { leaderUids: [B] }];
  const docs = (m) => new Map(Object.entries(m).map(([uid, v]) => [uid, { docId: v.docId || uid, clubRoleTop: v.clubRoleTop }]));

  test("首次：有職位的人都寫；找不到 users 的列 missing、不建立", () => {
    const plan = buildPlan({ teamDatas, usersWithField: [], userDocs: docs({ [A]: {} }), clear: false });
    expect(plan.entries).toEqual([{ docId: A, uid: A, before: null, after: "captain" }]);
    expect(plan.missing).toEqual([B]);
    expect(plan.planHash).toMatch(/^[0-9a-f]{64}$/);
  });

  test("冪等：值都對了就 0 筆，雜湊固定", () => {
    const userDocs = docs({ [A]: { clubRoleTop: "captain" }, [B]: { clubRoleTop: "leader" } });
    const p1 = buildPlan({ teamDatas, usersWithField: [], userDocs, clear: false });
    const p2 = buildPlan({ teamDatas, usersWithField: [], userDocs, clear: false });
    expect(p1.entries).toEqual([]);
    expect(p1.planHash).toBe(p2.planHash);
  });

  test("已卸任的人（有欄位但不在任何俱樂部職位）→ 刪除", () => {
    const plan = buildPlan({
      teamDatas,
      usersWithField: [{ docId: C, uid: C, clubRoleTop: "coach" }],
      userDocs: docs({ [A]: { clubRoleTop: "captain" }, [B]: { clubRoleTop: "leader" } }),
      clear: false,
    });
    expect(plan.entries).toEqual([{ docId: C, uid: C, before: "coach", after: null }]);
  });

  test("文件 id 不等於 uid 的舊資料用 docId 寫", () => {
    const plan = buildPlan({ teamDatas: [{ captainUid: A }], usersWithField: [], userDocs: docs({ [A]: { docId: "legacy1" } }), clear: false });
    expect(plan.entries[0]).toEqual(expect.objectContaining({ docId: "legacy1", after: "captain" }));
  });

  test("--clear：全部有欄位的人都刪", () => {
    const plan = buildPlan({ teamDatas, usersWithField: [{ docId: A, uid: A, clubRoleTop: "captain" }], userDocs: new Map(), clear: true });
    expect(plan.entries).toEqual([{ docId: A, uid: A, before: "captain", after: null }]);
  });
});

describe("formatPlanReport", () => {
  test("uid 一律遮罩，超過上限標紅", () => {
    const entries = Array.from({ length: PLAN_MAX + 1 }, (_, i) => ({ docId: `U${i}xxxxxxxx`, uid: `U${i}xxxxxxxx`, before: null, after: "coach" }));
    const { lines, red } = formatPlanReport({ plan: { entries, missing: [], planHash: "h" }, teamCount: 1, targetCount: entries.length });
    expect(red).toBe(true);
    expect(lines.join("\n")).not.toContain("U0xxxxxxxx");
    expect(maskUid(B)).toBe("Ub22…22");
  });
});
