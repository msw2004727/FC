"use strict";

// 刪除帳號資料位置表載入、Rules 對帳與匿名值範圍單元測試。

const fs = require("fs");
const path = require("path");
const {
  validateLocationTableMeta,
  toPlanTable,
  loadLocationTable,
  isExcludedUid,
} = require("../../functions/account-deletion-locations");
const { buildDeletionPlan, STEP_TYPES } = require("../../functions/account-deletion-plan");
const json = require("../../functions/account-deletion-locations.json");

const RULES_PATHS = {
  main: path.join(__dirname, "../../firestore.rules"),
  cp: path.join(__dirname, "../../firestore.asia-main.rules"),
  storage: path.join(__dirname, "../../storage.rules"),
};
const RULES_ROOTS = {
  main: "databases/{database}/documents",
  cp: "databases/{database}/documents",
  storage: "b/{bucket}/o",
};

function parseRules(text) {
  const matches = [];
  const stack = [];
  let depth = 0;
  const lines = text.split(/\r?\n/);
  const matchRe = /^\s*match\s+(\S+)\s*\{/;

  const processBraces = (part) => {
    for (const ch of part) {
      if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        while (stack.length > 0 && stack[stack.length - 1].depth >= depth) stack.pop();
      }
    }
  };

  lines.forEach((rawLine, index) => {
    let line = rawLine.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, '""');
    line = line.replace(/\/\/.*$/, "");
    const match = matchRe.exec(line);
    if (match) {
      const segment = match[1].replace(/^\/+/, "");
      const parent = stack.length > 0 ? stack[stack.length - 1].path : "";
      const fullPath = parent ? `${parent}/${segment}` : segment;
      matches.push({ line: index + 1, path: fullPath });
      stack.push({ path: fullPath, depth });
      const rest = line.slice(match[0].length - 1);
      processBraces(rest);
    } else {
      processBraces(line);
    }
  });

  return matches;
}

function findEntry(id, table = json) {
  return table.entries.find((entry) => entry.id === id);
}

function mustEntry(table, id) {
  const entry = findEntry(id, table);
  if (!entry) throw new Error(`找不到位置：${id}`);
  return entry;
}

describe("Rules 對帳", () => {
  for (const file of ["main", "cp", "storage"]) {
    test(`${file} 的 Rules match 與位置表一致`, () => {
      const expected = new Set();
      for (const entry of json.entries) {
        for (const rule of entry.rules) {
          if (rule.file === file) expected.add(rule.match);
        }
      }
      for (const item of json.nonDataRulesMatches) {
        if (item.file === file) expected.add(item.match);
      }

      const parsed = parseRules(fs.readFileSync(RULES_PATHS[file], "utf8"));
      const root = RULES_ROOTS[file];
      const rootMatches = parsed.filter((item) => item.path === root);
      expect(rootMatches).toHaveLength(1);

      const nonRoot = parsed.filter((item) => item.path !== root);
      const prefix = `${root}/`;
      const actualPaths = nonRoot.map((item) => (
        item.path.startsWith(prefix) ? item.path.slice(prefix.length) : item.path
      ));
      const actualSet = new Set(actualPaths);
      const missing = [...expected].filter((item) => !actualSet.has(item)).sort();
      const extra = [...actualSet].filter((item) => !expected.has(item)).sort();

      expect(missing).toEqual([]);
      expect(extra).toEqual([]);
      expect(nonRoot.length).toBe(actualSet.size);
    });
  }
});

describe("位置表 meta 與載入", () => {
  test("meta 驗證通過、載入結果深凍結且快取同一物件、計畫表只留六欄", () => {
    expect(validateLocationTableMeta(json)).toBeNull();
    const result = loadLocationTable();
    expect(Object.isFrozen(result.entries[0])).toBe(true);
    expect(loadLocationTable()).toBe(result);

    const planTable = toPlanTable(json);
    expect(planTable.entries).toHaveLength(json.entries.length);
    for (const entry of planTable.entries) {
      expect(Object.keys(entry).sort()).toEqual(["action", "basis", "db", "decisionRef", "id", "path"]);
    }
  });

  test("計畫層：沒有未查證列、殘留掃描涵蓋所有非排除位置", () => {
    const planTable = toPlanTable(json);
    const counts = {};
    for (const entry of planTable.entries) counts[entry.id] = 0;
    const result = buildDeletionPlan({
      locationTable: planTable,
      snapshot: {
        caseId: "DR-0000-AAAA",
        uid: "load-check",
        counts,
        activePenaltyCount: 0,
      },
      seedCommitment: "0".repeat(64),
    });

    expect(result.ok).toBe(true);
    // 3a W3：原 5 個未查證位置已由唯讀查證結案，全 0 快照下沒有任何阻擋項。
    expect(result.plan.blockingReasons).toEqual([]);
    expect(result.plan.summary.pendingDecisions).toEqual([]);
    expect(json.entries.filter((entry) => entry.basis === "unverified")).toEqual([]);

    const scanStep = result.plan.steps.find((step) => step.type === STEP_TYPES.RESIDUAL_SCAN);
    expect(scanStep).toBeDefined();
    const targetIds = scanStep.targets.map((target) => target.locationId).sort();
    const expectedIds = json.entries
      .filter((entry) => !["none", "auto_expire", "manual_out_of_scope"].includes(entry.action))
      .map((entry) => entry.id)
      .sort();
    expect(targetIds).toEqual(expectedIds);
  });

  test("meta 驗證 fail-closed：單點竄改各自回傳對應 reason", () => {
    const reasonFor = (mutator) => {
      const table = JSON.parse(JSON.stringify(json));
      mutator(table);
      const result = validateLocationTableMeta(table);
      expect(result).not.toBeNull();
      return result.reason;
    };

    expect(reasonFor((table) => {
      mustEntry(table, "main.events.host-active").query.kind = "mystery";
    })).toBe("query_invalid");

    expect(reasonFor((table) => {
      mustEntry(table, "main.events.host-active").extra = true;
    })).toBe("entry_keys");

    expect(reasonFor((table) => {
      mustEntry(table, "main.events.host-active").rules[0].file = "cp";
    })).toBe("rules_invalid");

    expect(reasonFor((table) => {
      mustEntry(table, "main.account-deletion-receipts").query = { kind: "scan" };
    })).toBe("query_action_mismatch");

    expect(reasonFor((table) => {
      delete mustEntry(table, "main.reports.reporter").anonScope;
    })).toBe("anon_scope_invalid");

    expect(reasonFor((table) => {
      mustEntry(table, "main.block-edges.blocker").anonScope = "record";
    })).toBe("anon_scope_invalid");

    expect(reasonFor((table) => {
      mustEntry(table, "main.block-lists.others").query.from = "missing.location";
    })).toBe("query_invalid");

    expect(reasonFor((table) => {
      mustEntry(table, "main.block-edges.blocked").query = {
        kind: "derived",
        from: "main.pm-groups.member",
      };
    })).toBe("query_invalid");

    expect(reasonFor((table) => {
      mustEntry(table, "storage.identity-avatar").query = { kind: "scan" };
    })).toBe("query_action_mismatch");

    expect(reasonFor((table) => {
      const where = mustEntry(table, "main.events.host-active").query.where;
      const clause = where.find((item) => item.op === "==" && item.value === "{uid}");
      if (!clause) throw new Error("找不到 uid 子句");
      clause.value = "abc";
    })).toBe("query_invalid");

    expect(reasonFor((table) => {
      const where = mustEntry(table, "main.events.host-active").query.where;
      const clause = where.find((item) => item.op === "in");
      if (!clause) throw new Error("找不到 in 子句");
      clause.value = Array.from({ length: 11 }, (_, index) => `v${index}`);
    })).toBe("query_invalid");

    // 3a W4：== 可比布林旗標，但不能比其他字面值；uid 條件仍必須恰好一個
    expect(reasonFor((table) => {
      mustEntry(table, "main.tournaments.host").query.where.find((item) => item.field === "ended").value = "false";
    })).toBe("query_invalid");

    expect(reasonFor((table) => {
      mustEntry(table, "main.tournaments.host").query.where.find((item) => item.field === "ended").op = "array-contains";
    })).toBe("query_invalid");

    expect(reasonFor((table) => {
      mustEntry(table, "main.tournaments.host").query.where = [{ field: "ended", op: "==", value: false }];
    })).toBe("query_invalid");

    expect(reasonFor((table) => {
      table.exclusions.reservedUidPatterns.push("[");
    })).toBe("exclusions_invalid");

    expect(reasonFor((table) => {
      table.storageBuckets.push("bucket");
    })).toBe("buckets_invalid");

    expect(reasonFor((table) => {
      table.nonDataRulesMatches[0].seeLocations.push("missing.location");
    })).toBe("non_data_invalid");

    expect(reasonFor((table) => {
      mustEntry(table, "main.events.host-active").note = "";
    })).toBe("note_invalid");

    expect(reasonFor((table) => {
      table.entries[1].id = table.entries[0].id;
    })).toBe("entry_duplicate");
  });
});

describe("位置表內容約定", () => {
  test("3c 交集：封鎖、檢舉與賽事庫檢舉人位置存在且處理方式相符", () => {
    const expected = [
      ["main.block-edges.blocker", "delete_owned_docs"],
      ["main.block-edges.blocked", "remove_reference"],
      ["main.block-lists.others", "remove_reference"],
      ["main.reports.reporter", "anonymize_author"],
      ["main.reports.reported", "delete_owned_docs"],
      ["main.report-targets.reported", "delete_owned_docs"],
      ["main.report-throttle", "delete_uid_keyed"],
    ];
    for (const [id, action] of expected) {
      const entry = findEntry(id);
      expect(entry).toBeDefined();
      expect(entry.action).toBe(action);
    }
    const others = findEntry("main.block-lists.others");
    expect(others.query).toEqual({ kind: "derived", from: "main.block-edges.blocked" });
    expect(others.rules).toContainEqual({ file: "main", match: "users/{userId}/pmMeta/{metaId}" });
  });

  test("保留 uid 與示範活動前綴", () => {
    const table = loadLocationTable();
    for (let i = 90; i <= 99; i += 1) {
      const uid = "U" + "0".repeat(28) + String(i).padStart(4, "0");
      expect(isExcludedUid(uid, table)).toBe(true);
    }
    expect(isExcludedUid("U" + "0".repeat(28) + "0001", table)).toBe(true);
    const falses = [
      "Uabcdef0123456789abcdef01234567",
      "U" + "0".repeat(27) + "10090",
      "",
      null,
      123,
    ];
    for (const uid of falses) expect(isExcludedUid(uid, table)).toBe(false);
    expect(json.exclusions.demoEventIdPrefix).toBe("rv-demo-event-");
  });

  test("刪除帳號自身集合不刪且有保留期限註記", () => {
    const ids = [
      "main.account-deletion-requests",
      "main.account-deletion-limits",
      "main.account-deletion-receipts",
      "main.account-deletion-config",
    ];
    for (const id of ids) {
      const entry = findEntry(id);
      expect(entry).toBeDefined();
      expect(entry.action).toBe("none");
    }
    expect(findEntry("main.account-deletion-receipts").note).toContain("365");
  });

  test("匿名值範圍（T2）：anonScope=event 的位置清單", () => {
    const ids = json.entries
      .filter((entry) => entry.anonScope === "event")
      .map((entry) => entry.id)
      .sort();
    expect(ids).toEqual([
      "main.activity-records",
      "main.attendance-records",
      "main.attendance-records.removed-by", // §3.1792 Q9(a)：與 W6 同用每人每場匿名值
      "main.events.host-closed",
      "main.events.owner-captain",
      "main.events.roster-snapshot-closed",
      "main.registrations.closed",
    ]);
  });

  test("舊友誼賽主辦（W4）：只擋未結束，已結束者另列匿名保留且不加 ended 條件", () => {
    const host = findEntry("main.tournaments.host");
    expect(host.action).toBe("blocking_duty");
    expect(host.query.where).toEqual([
      { field: "creatorUid", op: "==", value: "{uid}" },
      { field: "ended", op: "==", value: false },
    ]);
    const ended = findEntry("main.tournaments.host-ended");
    expect(ended.action).toBe("anonymize_author");
    expect(ended.anonScope).toBe("record");
    expect(ended.query).toEqual({
      kind: "query",
      collection: "tournaments",
      group: false,
      where: [{ field: "creatorUid", op: "==", value: "{uid}" }],
    });
  });

  test("庫存（T6）：不計數且列為人工處理", () => {
    const entry = findEntry("main.inventory");
    expect(entry).toBeDefined();
    expect(entry.action).toBe("manual_out_of_scope");
    expect(entry.query).toEqual({ kind: "uncounted" });
  });
});

describe("集合群組查詢索引（W2）", () => {
  test("位置表每個 collectionGroup 查詢欄位在 firestore.indexes.json 都有 COLLECTION_GROUP 單欄位索引", () => {
    const overrides = JSON.parse(fs.readFileSync(path.join(__dirname, "../../firestore.indexes.json"), "utf8")).fieldOverrides;
    const has = (group, field, wantContains) => overrides.some((item) => item.collectionGroup === group
      && item.fieldPath === field && item.indexes.some((idx) => idx.queryScope === "COLLECTION_GROUP"
        && (wantContains ? idx.arrayConfig === "CONTAINS" : idx.order === "ASCENDING")));
    const missing = [];
    for (const entry of json.entries) {
      const q = entry.query;
      const subs = q.kind === "query" ? [q] : (q.kind === "query_sum" || q.kind === "query_empty_field") ? q.queries : [];
      for (const sub of subs.filter((item) => item.group)) {
        for (const clause of sub.where) {
          if (!has(sub.collection, clause.field, clause.op === "array-contains")) missing.push(`${entry.id}:${sub.collection}.${clause.field}`);
        }
      }
      if (q.kind === "split_by_parent_event" && !has(q.collection, q.field, false)) missing.push(`${entry.id}:${q.collection}.${q.field}`);
    }
    expect(missing).toEqual([]);
  });
});

describe("檔案格式與純模組", () => {
  test("JSON 檔無 BOM 且無替換字元", () => {
    const jsonPath = path.join(__dirname, "../../functions/account-deletion-locations.json");
    const raw = fs.readFileSync(jsonPath);
    expect(raw.slice(0, 3).equals(Buffer.from([0xEF, 0xBB, 0xBF]))).toBe(false);
    expect(raw.toString("utf8")).not.toContain("\uFFFD");
  });

  test("account-deletion-locations.js 無時間、亂數、環境變數與 log", () => {
    const modulePath = path.join(__dirname, "../../functions/account-deletion-locations.js");
    const src = fs.readFileSync(modulePath, "utf8");
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/\bDate\b/);
    expect(code).not.toMatch(/Math\.random/);
    expect(code).not.toMatch(/process\.env/);
    expect(code).not.toMatch(/console\./);
    expect(code).not.toMatch(/logger/);
  });

  test("W7-4 事實更正：main.likes 以按讚文件實際欄位 uid 查詢（兩站寫入端與 Rules 都只寫 uid，不寫 authorUid）", () => {
    const entry = loadLocationTable().entries.find((item) => item.id === "main.likes");
    expect(entry.query).toEqual({
      kind: "query",
      collection: "likes",
      group: true,
      where: [{ field: "uid", op: "==", value: "{uid}" }],
    });
    const rules = fs.readFileSync(path.join(__dirname, "../../firestore.rules"), "utf8");
    const likeKeyLists = rules.match(/hasOnly\(\['eventId', 'commentId'(?:, 'replyId')?, 'uid', 'authorName', 'authorPhoto', 'createdAt'\]\)/g) || [];
    expect(likeKeyLists.length).toBeGreaterThanOrEqual(2);
    expect(rules).not.toMatch(/hasOnly\(\['eventId', 'commentId'[^\]]*'authorUid'/);
    const writer = fs.readFileSync(path.join(__dirname, "../../js/modules/event/event-comments-actions.js"), "utf8");
    expect(writer).toMatch(/uid: author\.uid,/);
  });

  test("W7-5 補列（§3.1792 漏列 14 處＋私訊每日額度 perPeer）：位置與處理方式釘住", () => {
    const table = loadLocationTable();
    // W9（§3.1836 C）：本卡改了多列處理方式，版號升 v6；自動觸發（§3.1840）改 cp.removal-job 備註，升 v7
    // §3.1930：新增 main.admin-reports（action none），升 v8；新增 main.ios-app-consents，升 v10
    // §3.2245：新增 main.apple-identities、main.auth-sources（由收尾交易刪除），升 v11
    // §3.2217：新增 main.account-deletion-status-lookups（action none），升 v12
    // §3.2215 附加條件 7：新增 main.ios-push-devices、main.ios-push-queue，升 v13
    // 文字過濾接線：新增 main.moderation-originals、main.moderation-observations、main.moderation-words，升 v14
    // 權限設定儲存：新增 main.user-permission-grant-expiry、main.permission-config-history.actor、main.role-claim-sync，升 v16
    expect(table.version).toBe("3a-loc-v16-20261226");
    const get = (id) => table.entries.find((item) => item.id === id);
    const expected = [
      ["main.comments.recent-likers", "remove_reference", { kind: "derived", from: "main.likes" }],
      ["main.events.team-reservation-summaries", "anonymize_author", { kind: "derived", from: "main.events.team-reservations" }],
      ["main.events.blocked-log-by", "anonymize_author", { kind: "derived", from: "main.events.blocked-log" }],
      ["main.messages.to-peer", "anonymize_author", { kind: "derived", from: "main.pm-threads.others-peer" }],
      ["main.pm-threads.conversation-id", "none", { kind: "none" }], // §3.1794 取代 Q7(a)：ID 不動
      ["main.inbox.others-follow-notice", "remove_reference", { kind: "derived", from: "main.social-graph.peers" }],
      ["main.social-graph.peer-avatars", "remove_reference", { kind: "derived", from: "main.social-graph.peers" }],
      ["main.pm-meta.rate-limit-peer", "remove_reference", { kind: "derived", from: "main.pm-threads.others-peer" }],
      ["main.exp-dedupe.id-regexp", "delete_owned_docs", { kind: "doc_id_prefix", collection: "_expDedupe", prefix: "regexp_{uid}_" }],
      ["main.exp-dedupe.id-autoexp", "delete_owned_docs", { kind: "doc_id_prefix", collection: "_expDedupe", prefix: "autoexp_{uid}_" }],
    ];
    for (const [id, action, query] of expected) {
      const entry = get(id);
      expect(entry).toBeDefined();
      expect(entry.action).toBe(action);
      expect(entry.query).toEqual(query);
    }
    const fields = (id) => get(id).query.queries.map((item) => `${item.collection}.${item.where[0].field}`);
    expect(get("main.pm-groups.member-added-by").query.where[0].field).toBe("addedByUid");
    expect(fields("main.tournaments.referees")).toEqual(["tournaments.refereeUids", "tournaments.refereeHeadUid"]);
    expect(get("main.tournaments.applications").query).toEqual({ kind: "scan" });
    expect(fields("main.teams.session-event-links")).toEqual(["sessionEventLinks.createdByUid"]);
    expect(get("main.teams.course-plans.agents").query).toEqual({ kind: "scan" });
    expect(get("main.edu-attendance.agent").query.where).toEqual([{ field: "checkedInByUid", op: "==", value: "{uid}" }]);
    expect(fields("main.legacy-messages.to")).toContain("messages.recipientUid");
    expect(get("main.attendance-records.removed-by").anonScope).toBe("event");
  });

  test("doc_id_prefix 只接受「可選小寫字首_」＋{uid}＋1～2 個底線", () => {
    const reasonFor = (prefix) => {
      const copy = JSON.parse(JSON.stringify(json));
      mustEntry(copy, "main.exp-dedupe.id-regexp").query.prefix = prefix;
      const result = validateLocationTableMeta(copy);
      return result && result.reason;
    };
    expect(reasonFor("regexp_{uid}_")).toBeNull();
    expect(reasonFor("{uid}__")).toBeNull();
    for (const bad of ["regexp_{uid}", "{uid}", "x{uid}_", "Regexp_{uid}_", "regexp_{uid}___", "a/b_{uid}_"]) {
      expect(reasonFor(bad)).toBe("query_invalid");
    }
  });
});

describe("§3.1930：adminReports 列", () => {
  test("main.admin-reports 為 action none、對應 adminReports/{docId}，且是唯一引用該 match 的列", () => {
    const table = loadLocationTable();
    const row = table.entries.find((item) => item.id === "main.admin-reports");
    expect(row).toBeDefined();
    expect(row.db).toBe("main");
    expect(row.action).toBe("none");
    expect(row.basis).toBe("design_section5");
    expect(row.query).toEqual({ kind: "none" });
    expect(row.rules).toEqual([{ file: "main", match: "adminReports/{docId}" }]);
    const users = table.entries.filter((item) => item.rules.some((r) => r.file === "main" && r.match === "adminReports/{docId}"));
    expect(users.map((item) => item.id)).toEqual(["main.admin-reports"]);
  });
});

describe("iOS App 同意紀錄列", () => {
  test("main.ios-app-consents 以會員代號為文件名整份刪、Rules 外", () => {
    const row = loadLocationTable().entries.find((item) => item.id === "main.ios-app-consents");
    expect(row).toBeDefined();
    expect(row).toMatchObject({
      db: "main", path: "iosAppConsents/{uid}", action: "delete_uid_keyed", basis: "own_data",
      rules: [], query: { kind: "doc", path: "iosAppConsents/{uid}" },
    });
  });
});

test("App 登入資料：Apple 對照與登入來源由收尾交易刪、票券紀錄與開關併入無個資那一列", () => {
  for (const id of ["main.apple-identities", "main.auth-sources"]) {
    const entry = mustEntry(json, id);
    expect(entry).toMatchObject({ db: "main", action: "none", rules: [], query: { kind: "none" } });
    expect(entry.note).toContain("createCompletionFinalizer");
  }
  const misc = mustEntry(json, "main.server-misc-none");
  expect(misc.path).toContain("loginNonces");
  expect(misc.path).toContain("appleAuthConfig");
  expect(misc.note).toContain("24 小時");
  expect(mustEntry(json, "main.comments.author").note).toContain("留言已刪除");
  expect(mustEntry(json, "main.replies.author").note).toContain("回覆已刪除");
});

describe("文字過濾的位置列", () => {
  const row = (id) => loadLocationTable().entries.find((item) => item.id === id);

  test.each([
    ["main.moderation-originals", "moderationOriginals", "authorUid"],
    ["main.moderation-observations", "moderationObservations", "subjectUid"],
  ])("%s 依會員代號整筆刪、Rules 外", (id, collection, field) => {
    expect(row(id)).toMatchObject({
      action: "delete_owned_docs",
      rules: [],
      query: { kind: "query", collection, group: false, where: [{ field, op: "==", value: "{uid}" }] },
    });
  });

  test("main.moderation-words 為 action none、對應詞庫 match", () => {
    expect(row("main.moderation-words")).toMatchObject({
      action: "none", rules: [{ file: "main", match: "moderationWords/{docId}" }], query: { kind: "none" },
    });
  });

  test.each(["moderationOriginals", "moderationObservations"])("%s.expireAt 有 TTL 設定", (name) => {
    const indexes = JSON.parse(fs.readFileSync(path.join(__dirname, "../../firestore.indexes.json"), "utf8"));
    const found = indexes.fieldOverrides.filter((item) => item.collectionGroup === name && item.fieldPath === "expireAt");
    expect(found).toHaveLength(1);
    expect(found[0].ttl).toBe(true);
  });
});
