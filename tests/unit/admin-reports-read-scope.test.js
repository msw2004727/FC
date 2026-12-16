/**
 * 讀取權限收斂：UID 檢查報告與存檔者資訊改寫到 adminReports，realtimeConfig 只留設定與計數
 * 對象：functions/index.js
 *   capUidHealthReportSamples / summarizeCompanionRepairResultForConfig /
 *   buildRealtimeConfigLegacyCleanup / appendUidHealthCheckLog / saveRealtimeConfig
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "../../functions/index.js"), "utf8");

function extractFunctionSource(source, name) {
  const marker = `function ${name}(`;
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`找不到函式 ${name}`);
  const prefixStart = source.lastIndexOf("\n", start) + 1;
  const braceStart = source.indexOf("{", source.indexOf(")", start));
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(prefixStart, i + 1);
    }
  }
  throw new Error(`函式 ${name} 大括號不完整`);
}

function extractConstLine(source, name) {
  const match = source.match(new RegExp(`^const ${name} = .*;$`, "m"));
  if (!match) throw new Error(`找不到常數 ${name}`);
  return match[0];
}

function extractExportBlock(source, name, nextName) {
  const start = source.indexOf(`exports.${name} = onCall(`);
  const end = source.indexOf(`exports.${nextName} = `, start);
  if (start < 0 || end < 0) throw new Error(`找不到 ${name} 區塊`);
  return source.slice(start, end);
}

const DELETE = Object.freeze({ __op: "delete" });
const SERVER_TS = Object.freeze({ __op: "serverTimestamp" });

function createFakeDb(initialDocs = {}) {
  const docs = new Map(Object.entries(initialDocs));
  const writes = [];
  const ref = (p) => ({ path: p });
  const db = {
    collection: (c) => ({ doc: (d) => ref(`${c}/${d}`) }),
    runTransaction: async (fn) => fn({
      get: async (r) => ({ exists: docs.has(r.path), data: () => docs.get(r.path) }),
      set: (r, data, opts) => writes.push({ path: r.path, data, opts: opts || null }),
    }),
  };
  return { db, writes };
}

function loadSandbox(db) {
  const sandbox = {
    db,
    FieldValue: { delete: () => DELETE, serverTimestamp: () => SERVER_TS },
    Timestamp: {
      now: () => ({ toMillis: () => 1700000000000, toDate: () => new Date(1700000000000) }),
    },
    HttpsError: class HttpsError extends Error {
      constructor(code, message) { super(message); this.code = code; }
    },
    onCall: (opts, fn) => fn,
    exports: {},
    console: { log() {}, warn() {}, error() {} },
    Math,
    Number,
    String,
    Array,
    Object,
    getCallerAccessContext: async () => ({
      role: "admin",
      displayName: "管理員甲",
      hasPermission: (code) => code === "admin.repair.data_sync",
    }),
    assertDataSyncSettingsPassword: () => {},
    writeOperationLog: async () => {},
    DATA_SYNC_SETTINGS_PASSWORD: {},
  };
  const code = [
    extractConstLine(SOURCE, "UID_HEALTH_CHECK_LOG_LIMIT"),
    extractConstLine(SOURCE, "UID_HEALTH_STORED_SAMPLE_LIMIT"),
    extractConstLine(SOURCE, "ACTIVITY_RECORD_REPAIR_LOG_LIMIT"),
    "const ACTIVITY_RECORD_REPAIR_DEFAULTS = { frequency: 1, lookbackDays: 30, futureDays: 30, batchSize: 300, maxEventsPerRun: 500, manualCooldownSeconds: 300 };",
    extractFunctionSource(SOURCE, "clampInteger"),
    extractFunctionSource(SOURCE, "readRealtimeConfigPayload"),
    extractFunctionSource(SOURCE, "normalizeAuditString"),
    extractFunctionSource(SOURCE, "capUidHealthReportSamples"),
    extractFunctionSource(SOURCE, "summarizeCompanionRepairResultForConfig"),
    extractFunctionSource(SOURCE, "buildRealtimeConfigLegacyCleanup"),
    extractFunctionSource(SOURCE, "appendUidHealthCheckLog"),
    extractExportBlock(SOURCE, "saveRealtimeConfig", "verifyDataSyncPassword"),
    "this.__fns = { capUidHealthReportSamples, summarizeCompanionRepairResultForConfig, buildRealtimeConfigLegacyCleanup, appendUidHealthCheckLog, saveRealtimeConfig: exports.saveRealtimeConfig };",
  ].join("\n");
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return sandbox.__fns;
}

function makeReport(sampleCounts) {
  return {
    status: "error",
    summary: "檢查完成",
    scannedDocs: 10,
    estimatedReads: 10,
    dataChanges: 0,
    errors: 3,
    warnings: 0,
    sections: sampleCounts.map((counts, si) => ({
      key: `s${si}`,
      title: `section ${si}`,
      status: "error",
      checked: 5,
      metrics: {},
      issues: counts.map((n, ii) => ({
        severity: "error",
        type: `t${ii}`,
        message: "m",
        count: n + 100,
        samples: Array.from({ length: n }, (_, k) => ({ path: `users/U_MASKED_${si}_${ii}_${k}`, name: "暱稱" })),
      })),
    })),
  };
}

function countSamples(report) {
  return report.sections.reduce((acc, s) => acc + s.issues.reduce((a, i) => a + i.samples.length, 0), 0);
}

describe("讀取權限收斂：capUidHealthReportSamples", () => {
  test("§3.1930：存檔上限常數為 0", () => {
    expect(extractConstLine(SOURCE, "UID_HEALTH_STORED_SAMPLE_LIMIT")).toBe("const UID_HEALTH_STORED_SAMPLE_LIMIT = 0;");
  });

  test("預設上限 0：每一項 samples 都是空陣列，count 與其他欄位不變，原物件不改", () => {
    const { capUidHealthReportSamples } = loadSandbox(createFakeDb().db);
    const report = makeReport([[8, 8], [3, 0]]);
    const capped = capUidHealthReportSamples(report);
    expect(countSamples(capped)).toBe(0);
    capped.sections.forEach((section, si) => {
      section.issues.forEach((issue, ii) => {
        expect(issue.samples).toEqual([]);
        expect(issue.count).toBe(report.sections[si].issues[ii].count);
        expect(issue.type).toBe(report.sections[si].issues[ii].type);
      });
    });
    expect(capped.errors).toBe(report.errors);
    expect(capped.scannedDocs).toBe(report.scannedDocs);
    expect(countSamples(report)).toBe(19);
  });

  test("明確給上限 20 時，整份依序保留且 count 不變", () => {
    const { capUidHealthReportSamples } = loadSandbox(createFakeDb().db);
    const report = makeReport([[8, 8], [8, 8]]);
    const capped = capUidHealthReportSamples(report, 20);
    expect(countSamples(capped)).toBe(20);
    expect(capped.sections[0].issues[0].samples).toHaveLength(8);
    expect(capped.sections[0].issues[1].samples).toHaveLength(8);
    expect(capped.sections[1].issues[0].samples).toHaveLength(4);
    expect(capped.sections[1].issues[1].samples).toHaveLength(0);
    expect(capped.sections[1].issues[1].count).toBe(108);
    // 不改動原物件（當次回應仍是完整報告）
    expect(countSamples(report)).toBe(32);
  });

  test("沒有 sections 的失敗報告也能處理", () => {
    const { capUidHealthReportSamples } = loadSandbox(createFakeDb().db);
    expect(capUidHealthReportSamples({ status: "error" }).sections).toEqual([]);
  });
});

describe("讀取權限收斂：appendUidHealthCheckLog", () => {
  test("報告寫到 adminReports/uidHealth；realtimeConfig 只寫 log 與時間並刪除舊欄位", async () => {
    const { db, writes } = createFakeDb({
      "siteConfig/realtimeConfig": {
        attendanceLimit: 1500,
        uidHealthCheckLogs: [{ id: "old" }],
        uidHealthLastReport: { status: "ok" },
        updatedBy: "U_MASKED",
        updatedByName: "管理員",
        companionAttendanceRepairLastResult: { repaired: 1, samples: [{ fromUid: "U_MASKED" }] },
      },
    });
    const { appendUidHealthCheckLog } = loadSandbox(db);
    const report = makeReport([[8, 8, 8]]);
    const saved = await appendUidHealthCheckLog(report, { role: "admin" }, "U_CALLER_MASKED");

    // 當次回應：完整報告（含執行者）
    expect(countSamples(saved)).toBe(24);
    expect(saved.checkedByUid).toBe("U_CALLER_MASKED");

    const reportWrite = writes.find((w) => w.path === "adminReports/uidHealth");
    expect(reportWrite.opts).toBeNull(); // 整份 set 覆寫（不是 merge），舊樣本不會殘留
    expect(Object.keys(reportWrite.data).sort()).toEqual(["report", "updatedAt"]);
    // §3.1930：存檔不留樣本，只留計數
    expect(countSamples(reportWrite.data.report)).toBe(0);
    reportWrite.data.report.sections[0].issues.forEach((issue, ii) => {
      expect(issue.samples).toEqual([]);
      expect(issue.count).toBe(report.sections[0].issues[ii].count);
    });
    expect(reportWrite.data.report.errors).toBe(3);
    expect(reportWrite.data.report.checkedByUid).toBe("U_CALLER_MASKED");
    // 當次回應仍帶完整樣本
    saved.sections[0].issues.forEach((issue) => expect(issue.samples).toHaveLength(8));

    const cfgWrite = writes.find((w) => w.path === "siteConfig/realtimeConfig");
    expect(cfgWrite.opts).toEqual({ merge: true });
    expect(cfgWrite.data.uidHealthLastReport).toBe(DELETE);
    expect(cfgWrite.data.updatedBy).toBe(DELETE);
    expect(cfgWrite.data.updatedByName).toBe(DELETE);
    expect(cfgWrite.data.companionAttendanceRepairLastResult).toEqual({ samples: DELETE });
    expect(cfgWrite.data.uidHealthCheckLogs).toHaveLength(2);
    expect(cfgWrite.data.uidHealthCheckLogs[0]).not.toHaveProperty("checkedByUid");
    expect(Object.keys(cfgWrite.data).sort()).toEqual([
      "companionAttendanceRepairLastResult",
      "uidHealthCheckLogs",
      "uidHealthLastCheckedAt",
      "uidHealthLastLogAt",
      "uidHealthLastReport",
      "uidHealthLastStatus",
      "updatedBy",
      "updatedByName",
    ]);
  });

  test("沒有同行修復樣本時不新增 companionAttendanceRepairLastResult", async () => {
    const { db, writes } = createFakeDb({});
    const { appendUidHealthCheckLog } = loadSandbox(db);
    await appendUidHealthCheckLog({ status: "error", summary: "failed", sections: [] }, { role: "admin" }, "U_CALLER_MASKED");
    const cfgWrite = writes.find((w) => w.path === "siteConfig/realtimeConfig");
    expect(cfgWrite.data).not.toHaveProperty("companionAttendanceRepairLastResult");
    expect(cfgWrite.data.uidHealthLastReport).toBe(DELETE);
    const reportWrite = writes.find((w) => w.path === "adminReports/uidHealth");
    expect(reportWrite.data.report.status).toBe("error");
  });
});

describe("讀取權限收斂：summarizeCompanionRepairResultForConfig", () => {
  test("只留計數，samples 以刪除欄位處理", () => {
    const { summarizeCompanionRepairResultForConfig } = loadSandbox(createFakeDb().db);
    const out = summarizeCompanionRepairResultForConfig({ repaired: 2, skipped: 1, samples: [{ fromUid: "U_MASKED" }] });
    expect(out).toEqual({ repaired: 2, skipped: 1, samples: DELETE });
  });
});

describe("讀取權限收斂：saveRealtimeConfig", () => {
  test("存檔者資訊寫到 adminReports/realtimeConfigAudit，realtimeConfig 刪除 updatedBy／updatedByName", async () => {
    const { db, writes } = createFakeDb({ "siteConfig/realtimeConfig": { activityRepairLogs: [] } });
    const { saveRealtimeConfig } = loadSandbox(db);
    const res = await saveRealtimeConfig({ auth: { uid: "U_CALLER_MASKED" }, data: { attendanceLimit: 2000 } });
    expect(res.success).toBe(true);

    const cfgWrite = writes.find((w) => w.path === "siteConfig/realtimeConfig");
    expect(cfgWrite.data.attendanceLimit).toBe(2000);
    expect(cfgWrite.data.updatedBy).toBe(DELETE);
    expect(cfgWrite.data.updatedByName).toBe(DELETE);

    const auditWrite = writes.find((w) => w.path === "adminReports/realtimeConfigAudit");
    expect(auditWrite.data).toEqual({ updatedAt: SERVER_TS, updatedBy: "U_CALLER_MASKED", updatedByName: "管理員甲" });
    expect(auditWrite.opts).toEqual({ merge: true });
  });
});

describe("讀取權限收斂：同行簽到修復寫回 realtimeConfig 走計數摘要", () => {
  test("repairCompanionAttendanceRecords 成功路徑使用 summarizeCompanionRepairResultForConfig", () => {
    const block = extractExportBlock(SOURCE, "repairCompanionAttendanceRecords", "refreshMyActivityRecords");
    expect(block).toContain("companionAttendanceRepairLastResult: summarizeCompanionRepairResultForConfig(result)");
    expect(block).not.toMatch(/companionAttendanceRepairLastResult:\s*result\b/);
  });
});
