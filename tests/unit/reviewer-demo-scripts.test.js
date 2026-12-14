"use strict";

const fs = require("fs");
const path = require("path");

const lib = require("../../scripts/reviewer-login/lib");
const { REVIEWER_DEMO_HOST_UID } = require("../../functions/qa-test-mode-core");
const { REVIEWER_DEMO_EVENT_ID } = require("../../functions/reviewer-demo-event");

const ROOT = path.resolve(__dirname, "../..");
const REVIEWER_SCRIPTS_DIR = path.join(ROOT, "scripts", "reviewer-login");
const NEW_SCRIPTS = [
  "provision-demo-event.js",
  "roll-demo-event.js",
  "reset-demo-event.js",
  "teardown-demo-event.js",
];

function readScript(name) {
  return fs.readFileSync(path.join(REVIEWER_SCRIPTS_DIR, name), "utf8");
}

function walkJs(dir, output) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkJs(full, output);
    } else if (entry.isFile() && entry.name.endsWith(".js")) {
      output.push(full);
    }
  }
  return output;
}

function relativeFile(file) {
  return path.relative(ROOT, file).split(path.sep).join("/");
}

describe("reviewer demo scripts 純函式", () => {
  test("buildDemoEventDoc 欄位與日期", () => {
    const nowMs = Date.parse("2026-12-14T02:00:00Z");
    const doc = lib.buildDemoEventDoc({ nowMs, createdAt: "T" });
    expect(doc.id).toBe(REVIEWER_DEMO_EVENT_ID);
    expect(doc.creatorUid).toBe(REVIEWER_DEMO_HOST_UID);
    expect(doc.privateEvent).toBe(true);
    expect(doc.reviewerDemo).toBe(true);
    expect(doc.teamOnly).toBe(false);
    expect(doc.delegateUids).toEqual([]);
    expect(doc.max).toBe(20);
    expect(doc.date).toBe("2027/12/14 10:00~12:00");
    expect(doc.startTimestamp.toISOString()).toBe("2027-12-14T02:00:00.000Z");
    expect(doc.endTimestamp.toISOString()).toBe("2027-12-14T04:00:00.000Z");
    expect(doc.fee).toBe(0);
    expect(doc.earlyBirdEnabled).toBe(false);
    expect(doc.genderRestrictionEnabled).toBe(false);
  });

  test("taipeiSlot 跨日", () => {
    const slot = lib.taipeiSlot(Date.parse("2026-12-14T20:00:00Z"));
    expect(slot.date.startsWith("2026/12/15")).toBe(true);
  });

  test("assertDemoEventId 只接受示範活動", () => {
    expect(lib.assertDemoEventId(undefined)).toBe(REVIEWER_DEMO_EVENT_ID);
    expect(lib.assertDemoEventId(REVIEWER_DEMO_EVENT_ID)).toBe(REVIEWER_DEMO_EVENT_ID);
    for (const value of [
      "rv-demo-event-0002",
      " rv-demo-event-0001",
      "RV-DEMO-EVENT-0001",
      "",
      null,
      123,
      "events/rv-demo-event-0001",
    ]) {
      expect(() => lib.assertDemoEventId(value)).toThrow();
    }
  });

  test("審查帳號 users 文件與補欄", () => {
    const doc = lib.buildReviewerUserDoc({ uid: lib.REVIEWER_UID, now: "N" });
    expect(doc.gender).toBe(lib.REVIEWER_PROFILE_DEFAULTS.gender);
    expect(doc.birthday).toBe(lib.REVIEWER_PROFILE_DEFAULTS.birthday);
    expect(doc.region).toBe(lib.REVIEWER_PROFILE_DEFAULTS.region);
    expect(() => lib.buildReviewerUserDoc({ uid: REVIEWER_DEMO_HOST_UID, now: "N" })).toThrow();

    expect(lib.buildReviewerProfilePatch({ gender: "女" })).toEqual({
      birthday: lib.REVIEWER_PROFILE_DEFAULTS.birthday,
      region: lib.REVIEWER_PROFILE_DEFAULTS.region,
    });
    expect(lib.buildReviewerProfilePatch({
      gender: "男",
      birthday: "1990/01/01",
      region: "台北市",
    })).toEqual({});
  });

  test("buildConfigDoc 拒絕示範主辦 uid 與 configHasDemoHost 真值表", () => {
    expect(() => lib.buildConfigDoc({
      existing: { accounts: { demo: { uid: REVIEWER_DEMO_HOST_UID } } },
    })).toThrow();

    const cases = [
      [{ accounts: { demo: { uid: REVIEWER_DEMO_HOST_UID } } }, true],
      [{ accounts: { demo: { uid: "Uother" } } }, false],
      [{ accounts: null }, false],
      [{}, false],
      [null, false],
      [{ accounts: [] }, false],
      [{ accounts: { demo: null } }, false],
    ];
    for (const [input, expected] of cases) {
      expect(lib.configHasDemoHost(input)).toBe(expected);
    }
  });

  test("parseScriptArgs 抽出自訂旗標", () => {
    const parsed = lib.parseScriptArgs(
      ["node", "x", "--event-id", "abc", "--execute"],
      { valued: ["--event-id"] },
    );
    expect(parsed.extras.eventId).toBe("abc");
    expect(parsed.execute).toBe(true);

    expect(() => lib.parseScriptArgs(
      ["node", "x", "--event-id"],
      { valued: ["--event-id"] },
    )).toThrow();

    expect(() => lib.parseScriptArgs(
      ["node", "x", "--wat"],
      { valued: ["--event-id"] },
    )).toThrow();
  });
});

describe("reviewer demo scripts 原始碼釘住", () => {
  test("四支新腳本只能用示範活動路徑", () => {
    for (const name of NEW_SCRIPTS) {
      const source = readScript(name);
      expect(source).toContain("db.doc(REVIEWER_DEMO_EVENT_PATH)");
      expect(source).not.toContain('collection("events")');
      expect(source).not.toContain("collection('events')");
      expect(source).not.toContain("collectionGroup");
    }
  });

  test("指定檔案不含 0098", () => {
    for (const name of [...NEW_SCRIPTS, "lib.js", "provision.js", "teardown-reviewer-account.js"]) {
      expect(readScript(name)).not.toContain("0098");
    }
  });

  test("單一出處：示範主辦 uid 與 0098 只在 qa-test-mode-core.js", () => {
    const files = [];
    for (const name of fs.readdirSync(path.join(ROOT, "functions"))) {
      if (name.endsWith(".js")) files.push(path.join(ROOT, "functions", name));
    }
    walkJs(path.join(ROOT, "scripts"), files);

    const hostHits = [];
    const magicHits = [];
    for (const file of files) {
      const source = fs.readFileSync(file, "utf8");
      if (/REVIEWER_DEMO_HOST_UID\s*=/.test(source)) hostHits.push(relativeFile(file));
      if (/0098/.test(source)) magicHits.push(relativeFile(file));
    }
    expect(hostHits.sort()).toEqual(["functions/qa-test-mode-core.js"]);
    expect(magicHits.sort()).toEqual(["functions/qa-test-mode-core.js"]);
  });

  test("腳本都有範圍、rollback、dry-run 字樣且不碰密碼", () => {
    for (const name of [...NEW_SCRIPTS, "provision.js", "teardown-reviewer-account.js"]) {
      const source = readScript(name);
      expect(source).toContain("範圍上限：");
      expect(source).toContain("rollback：");
      expect(source).toContain("DRY-RUN：未寫入");
      expect(source).not.toMatch(/secretmanager|accessSecretVersion|\.value\(\)|password\s*[:=]/i);
    }
    const teardownSource = readScript("teardown-reviewer-account.js");
    expect(teardownSource).not.toContain("disabled: true");
    expect(teardownSource).not.toContain("updateUser(");
    expect(teardownSource).not.toContain('collection("events")');
  });
});
