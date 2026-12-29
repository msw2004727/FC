"use strict";

/**
 * 權限清單（functions/permission-catalog.json）是單一出處；這裡逐一比對前端、Functions、firestore.rules。
 * 任何一邊多一碼或少一碼都要紅。新增權限時先在清單加一筆，再讓這支測試通過。
 */

const fs = require("fs");
const path = require("path");
const catalog = require("../../functions/permission-catalog.json");
const { LEGACY_CATALOG_VERSIONS } = require("../../functions/permission-config");

const read = (file) => fs.readFileSync(path.join(__dirname, "../..", file), "utf8");
const INDEX = read("functions/index.js");
const RULES = read("firestore.rules");
const CONFIG = read("js/config.js");
const CODE_RE = /["']([a-z_]+(?:\.[a-z_]+)+)["']/g;

function between(source, start, end) {
  const from = source.indexOf(start);
  expect(from).toBeGreaterThanOrEqual(0);
  const to = source.indexOf(end, from);
  expect(to).toBeGreaterThan(from);
  return source.slice(from, to);
}
const codesIn = (text) => [...new Set([...text.matchAll(CODE_RE)].map((match) => match[1]))].sort();
const diff = (actual, expected) => ({
  missing: expected.filter((code) => !actual.includes(code)),
  extra: actual.filter((code) => !expected.includes(code)),
});
const NONE = { missing: [], extra: [] };
// 只由 savePermissionConfig（Admin SDK）儲存、資料只走 getDashboardRange，firestore.rules 用不到。
const BACKEND_ONLY_GRANTS = ["admin.ads.entry"];

const roleCodes = catalog.codes.filter((item) => item.scope === "role");
const userCodes = catalog.codes.filter((item) => item.scope === "user");
const grantable = catalog.codes.filter((item) => item.grantable).map((item) => item.code).sort();
const stored = (items) => items.filter((item) => item.storage === "list").map((item) => item.code).sort();

describe("權限清單本身", () => {
  test("每一筆欄位完整、碼不重複", () => {
    const categories = catalog.categories.map((item) => item.id);
    for (const item of catalog.codes) {
      expect(Object.keys(item).sort()).toEqual([
        "alwaysOnFor", "category", "checkedIn", "code", "desc", "entry", "grantable", "name", "risk", "scope", "since", "status", "storage",
      ]);
      expect(categories).toContain(item.category);
      expect(["live", "noEntry", "unused", "reserved"]).toContain(item.status);
      expect(["list", "disabledCodes"]).toContain(item.storage);
      expect(item.name && item.desc).toBeTruthy();
      expect(item.risk === null || (typeof item.risk === "string" && item.risk.length > 0)).toBe(true);
      if (item.entry) expect(catalog.codes.some((other) => other.code === item.entry && other.status === "live")).toBe(true);
    }
    expect(new Set(catalog.codes.map((item) => item.code)).size).toBe(catalog.codes.length);
  });

  test("狀態與檢查位置一致：三邊都不判斷才算沒有作用", () => {
    for (const item of catalog.codes) {
      expect([item.code, item.status === "unused"]).toEqual([item.code, item.checkedIn.length === 0]);
      if (item.status === "noEntry") expect([item.code, item.checkedIn.includes("frontend")]).toEqual([item.code, false]);
    }
  });

  test("高風險清單釘住（站長 12-26 同意；建立俱樂部不列高風險）", () => {
    expect(catalog.codes.filter((item) => item.risk && item.status === "live").map((item) => item.code).sort()).toEqual([
      "admin.announcements.entry", "admin.banners.entry", "admin.logs.audit_read", "admin.messages.compose",
      "admin.messages.delete", "admin.messages.entry", "admin.notif.toggle", "admin.repair.event_blocklist",
      "admin.repair.no_show_adjust", "admin.repair.team_join_repair", "admin.themes.entry",
      "admin.tournaments.manage_all", "admin.users.change_role", "admin.users.edit_profile", "admin.users.restrict",
      "event.delete", "event.edit_all", "team.manage_all",
    ].sort());
  });
});

describe("三邊比對", () => {
  test("個別授權：Functions 白名單與清單一致", () => {
    const start = INDEX.match(/const USER_PERMISSION_GRANT_ALLOWED_CODES = [^\n]*/)[0];
    const block = between(INDEX, start, "]);");
    const spread = codesIn(between(INDEX, "const DEFAULT_ROLE_ENTRY_PERMISSION_RULES", "]);"))
      .concat(codesIn(between(INDEX, "const DEFAULT_ADMIN_PERMISSION_CODES", "]")));
    const secondary = codesIn(INDEX.match(/const SECONDARY_IDENTITY_PERMISSION = [^\n]*/)[0]);
    const actual = [...new Set([...codesIn(block), ...spread, ...secondary])].sort();
    expect(diff(actual, grantable)).toEqual(NONE);
  });

  test("個別授權：firestore.rules 白名單與清單一致（只走後端的碼除外，而且 Rules 全文沒有它）", () => {
    const expected = grantable.filter((code) => !BACKEND_ONLY_GRANTS.includes(code));
    expect(expected).toHaveLength(grantable.length - BACKEND_ONLY_GRANTS.length);
    expect(diff(codesIn(between(RULES, "function allowedUserPermissionGrantCodes()", "];")), expected)).toEqual(NONE);
    for (const code of BACKEND_ONLY_GRANTS) {
      expect(RULES).not.toContain(code);
      expect(catalog.codes.find((item) => item.code === code).checkedIn).toEqual(["frontend", "functions"]);
    }
  });

  test("一般用戶活動權限：Functions 與清單一致", () => {
    expect(diff(codesIn(between(INDEX, "const ROLE_ACTIVITY_CAPABILITY_CODES", "]);")), stored(userCodes))).toEqual(NONE);
  });

  test("後端與 Rules 直接判斷的碼都在清單裡", () => {
    const known = new Set(catalog.codes.map((item) => item.code));
    const files = fs.readdirSync(path.join(__dirname, "../../functions")).filter((name) => name.endsWith(".js"));
    const used = files.flatMap((name) => [...read(`functions/${name}`)
      .matchAll(/has(?:Permission|ActivityCapability)\(\s*["']([^"']+)["']/g)].map((match) => match[1]))
      .concat([...RULES.matchAll(/has(?:Perm|RolePermission|UserPermissionGrant|RoleActivityCapability)\w*\([^)']*'([^']+)'/g)].map((match) => match[1]));
    expect(used.length).toBeGreaterThan(30);
    expect([...new Set(used)].filter((code) => !known.has(code))).toEqual([]);
  });

  test("廣告成效：預設只有總管，其他層級的內建預設都沒有", () => {
    expect(INDEX).toContain('{ code: "admin.ads.entry", minRole: "super_admin" }');
    expect(catalog.codes.find((item) => item.code === "admin.ads.entry")).toMatchObject({ grantable: true, alwaysOnFor: [], status: "live" });
  });

  test("固定附加權限（R-IAM-008）：前端 config 與 Functions 一致，且碼都在清單裡", () => {
    const parse = (source) => Object.fromEntries([...between(source, "INHERENT_ROLE_PERMISSIONS = Object.freeze({", "})")
      .matchAll(/(\w+)\s*:\s*\[([^\]]*)\]/g)].map((match) => [match[1], codesIn(match[2])]));
    const inherent = parse(INDEX);
    expect(Object.keys(inherent).length).toBeGreaterThan(0);
    expect(parse(CONFIG)).toEqual(inherent);
    expect(Object.values(inherent).flat().filter((code) => !roleCodes.some((item) => item.code === code))).toEqual([]);
  });

  test("補建權限文件時寫的版本字串與舊站相同", () => {
    expect(CONFIG).toContain(`const ROLE_PERMISSION_CATALOG_VERSION = '${LEGACY_CATALOG_VERSIONS.role}';`);
    expect(CONFIG).toContain(`const ROLE_ACTIVITY_CAPABILITY_CATALOG_VERSION = '${LEGACY_CATALOG_VERSIONS.user}';`);
  });

  test("比對工具本身抓得到少一碼與多一碼", () => {
    expect(diff(grantable.slice(1), grantable)).toEqual({ missing: [grantable[0]], extra: [] });
    expect(diff([...grantable, "x.y"], grantable)).toEqual({ missing: [], extra: ["x.y"] });
  });
});
