"use strict";

// 首頁站內搜尋索引（home-search 計畫 §1、§2）：收錄條件逐條 allow／deny、7 天邊界、ID bridge、黑名單只留旗標、
// 增量「欄位沒變不讀不寫」、狀態翻轉才寫、對帳 fail-closed、分片、場地去重與數量。假 Firestore 自寫，不連任何真資料。

const si = require("../../functions/search-index");
const {
  ENTRY,
  ENDED_KEEP_MS,
  FLAG_BLOCKLIST,
  PART_MAX_BYTES,
  STATUS,
  buildIndex,
  buildVenues,
  computeHot,
  createRebuildSearchIndexHandler,
  createSearchIndexWriteHandler,
  eventDateLowerBound,
  serializeIndex,
  shouldBlockRebuild,
  splitParts,
  toCompetitionEntry,
  toEventEntry,
  toTeamEntry,
} = si;

const DAY = 24 * 60 * 60 * 1000;
// 2026-12-09 12:00 台北
const NOW = Date.UTC(2026, 11, 9, 4, 0, 0);
const ts = (ms) => ({ toMillis: () => ms });
const CID = "cp_" + "A".repeat(20);
const CID2 = "cp_" + "B".repeat(20);
const BLOCKED_UID = "Uaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1";

function ev(over = {}) {
  return {
    id: "ce_1",
    title: "週三夜踢｜五人制足球",
    location: "西屯足球場",
    date: "2026/12/10 19:00~21:00",
    status: "open",
    sportTag: "football",
    type: "play",
    max: 10,
    current: 3,
    creatorUid: "Ucreator000000000000000000000000",
    participants: ["王小明"],
    participantsWithUid: [{ uid: "Uparticipant0000000000000000000", name: "王小明" }],
    contact: "0912-345-678",
    ...over,
  };
}
function team(over = {}) {
  return {
    name: "西屯足球會",
    region: "台中市",
    sportTag: "football",
    members: 25,
    active: true,
    captainUid: "Ucaptain00000000000000000000000",
    leaderUids: ["Uleader000000000000000000000000"],
    ...over,
  };
}
function comp(over = {}) {
  return {
    name: "台中冬季盃",
    sport: "football",
    category: "cup",
    venues: [{ name: "朝馬足球場", address: "台中市西屯區" }],
    status: "published",
    hidden: false,
    visibility: "public",
    deletingAt: null,
    regOpenAt: ts(NOW - 5 * DAY),
    regCloseAt: ts(NOW + 5 * DAY),
    firstMatchAt: ts(NOW + 10 * DAY),
    lastMatchAt: ts(NOW + 12 * DAY),
    endedAt: null,
    contactNote: "line: host123",
    ...over,
  };
}

// ── 活動收錄 ─────────────────────────────────────
describe("toEventEntry 收錄條件", () => {
  test("一般公開活動收錄，欄位位置固定", () => {
    const e = toEventEntry(ev(), "doc1", NOW);
    expect(e).toEqual(["e", "ce_1", "週三夜踢｜五人制足球", "西屯足球場", ["足球", "play"], "2026-12-10", "open", "football", 0, ""]);
  });

  test.each([
    ["teamOnly === true", { teamOnly: true }],
    ["teamOnly === true 且 isPublic（保守仍不收）", { teamOnly: true, isPublic: true }],
    ["privateEvent === true", { privateEvent: true }],
    ["草稿", { status: "draft" }],
    ["deleted === true", { deleted: true }],
    ["有 deletedAt", { deletedAt: ts(NOW) }],
    ["沒有名稱", { title: "   " }],
    ["date 無法解析", { date: "下週三" }],
    ["date 缺", { date: undefined }],
    ["id 格式不合", { id: "bad/id" }],
  ])("不收：%s", (_label, over) => {
    expect(toEventEntry(ev(over), "doc1", NOW)).toBeNull();
  });

  test("非物件不收", () => {
    expect(toEventEntry(null, "doc1", NOW)).toBeNull();
    expect(toEventEntry("x", "doc1", NOW)).toBeNull();
  });

  test("teamOnly／privateEvent 為 false 或缺值仍收", () => {
    expect(toEventEntry(ev({ teamOnly: false, privateEvent: false }), "d", NOW)).not.toBeNull();
  });

  test("ID bridge：data.id 優先，沒有才用 docId（R-ID-010）", () => {
    expect(toEventEntry(ev({ id: "ce_public" }), "randomDocId", NOW)[ENTRY.ID]).toBe("ce_public");
    expect(toEventEntry(ev({ id: undefined }), "randomDocId", NOW)[ENTRY.ID]).toBe("randomDocId");
    expect(toEventEntry(ev({ id: "  " }), "randomDocId", NOW)[ENTRY.ID]).toBe("randomDocId");
  });

  test("狀態：open／full（status 或 current≥max）／upcoming／cancelled／ended", () => {
    expect(toEventEntry(ev({ status: "full" }), "d", NOW)[ENTRY.STATUS]).toBe(STATUS.FULL);
    expect(toEventEntry(ev({ current: 10, max: 10 }), "d", NOW)[ENTRY.STATUS]).toBe(STATUS.FULL);
    expect(toEventEntry(ev({ current: 10, max: 0 }), "d", NOW)[ENTRY.STATUS]).toBe(STATUS.OPEN);
    expect(toEventEntry(ev({ status: "upcoming", current: 10, max: 10 }), "d", NOW)[ENTRY.STATUS]).toBe(STATUS.UPCOMING);
    expect(toEventEntry(ev({ status: "cancelled" }), "d", NOW)[ENTRY.STATUS]).toBe(STATUS.CANCELLED);
    expect(toEventEntry(ev({ status: "ended" }), "d", NOW)[ENTRY.STATUS]).toBe(STATUS.ENDED);
  });

  test("結束時間已過但 status 還是 open → ended", () => {
    expect(toEventEntry(ev({ date: "2026/12/09 08:00~10:00" }), "d", NOW)[ENTRY.STATUS]).toBe(STATUS.ENDED);
  });

  test("7 天邊界：結束後剛好 7 天仍收，多 1 分鐘不收（結束時間照 ~ 後段）", () => {
    // 2026/12/02 10:00~12:00 台北 → 結束 2026-12-02 04:00Z；NOW = 12-09 04:00Z，正好 7 天
    const e = ev({ date: "2026/12/02 10:00~12:00", status: "ended" });
    expect(toEventEntry(e, "d", NOW)).not.toBeNull();
    expect(toEventEntry(e, "d", NOW + 60 * 1000)).toBeNull();
    expect(ENDED_KEEP_MS).toBe(7 * DAY);
  });

  test("7 天邊界也適用 cancelled；未結束的不論多遠都收", () => {
    expect(toEventEntry(ev({ date: "2026/11/30 10:00~12:00", status: "cancelled" }), "d", NOW)).toBeNull();
    expect(toEventEntry(ev({ date: "2027/06/30 10:00~12:00" }), "d", NOW)).not.toBeNull();
  });

  test("無時間的日期以 23:59 為結束", () => {
    const e = toEventEntry(ev({ date: "2026/12/09" }), "d", NOW);
    expect(e[ENTRY.STATUS]).toBe(STATUS.OPEN);
    expect(e[ENTRY.DATE]).toBe("2026-12-09");
  });

  test("黑名單：只留旗標 b，序列化後找不到任何 UID 與名單內容", () => {
    const e = toEventEntry(ev({ blockedUids: [BLOCKED_UID], blockedUidsLog: [{ uid: BLOCKED_UID, by: "Uadmin", action: "add" }] }), "d", NOW);
    expect(e[ENTRY.FLAGS]).toBe(FLAG_BLOCKLIST);
    const json = serializeIndex([e]);
    expect(json).not.toContain(BLOCKED_UID);
    expect(json).not.toMatch(/U[0-9a-z]{20,}/i);
    expect(json).not.toContain("王小明");
    expect(json).not.toContain("0912");
  });

  test("blockedUids 空陣列或非陣列 → 沒有旗標", () => {
    expect(toEventEntry(ev({ blockedUids: [] }), "d", NOW)[ENTRY.FLAGS]).toBe("");
    expect(toEventEntry(ev({ blockedUids: "x" }), "d", NOW)[ENTRY.FLAGS]).toBe("");
  });

  test("人數變動不改條目（count 固定 0）", () => {
    const a = toEventEntry(ev({ current: 3 }), "d", NOW);
    const b = toEventEntry(ev({ current: 7 }), "d", NOW);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});

// ── 俱樂部收錄 ───────────────────────────────────
describe("toTeamEntry 收錄條件", () => {
  test("active === true 收錄，附人數與地區", () => {
    expect(toTeamEntry(team(), "tm_1")).toEqual(["k", "tm_1", "西屯足球會", "台中市", ["足球"], "", "", "football", 25, ""]);
  });

  test.each([
    ["active false", { active: false }],
    ["active 缺", { active: undefined }],
    ["active 真值但不是 true", { active: 1 }],
    ["沒有名稱", { name: "" }],
  ])("不收：%s", (_l, over) => {
    expect(toTeamEntry(team(over), "tm_1")).toBeNull();
  });

  test("id：data.id 優先，沒有才用 docId；人數非數字為 0；不含幹部 UID", () => {
    expect(toTeamEntry(team({ id: "tm_pub" }), "tm_doc")[ENTRY.ID]).toBe("tm_pub");
    expect(toTeamEntry(team({ members: "x" }), "tm_doc")[ENTRY.COUNT]).toBe(0);
    expect(serializeIndex([toTeamEntry(team(), "tm_doc")])).not.toMatch(/U(captain|leader)/);
  });
});

// ── 賽事收錄 ─────────────────────────────────────
describe("toCompetitionEntry 收錄條件（同 isCompetitionShareable）", () => {
  test("運動標籤優先於記分規則的 sport；沒有標籤照舊", () => {
    const e = toCompetitionEntry(comp({ sportTag: "basketball" }), CID, NOW);
    expect(e[4]).toContain("籃球");
    expect(e[4]).not.toContain("足球");
    expect(e[7]).toBe("basketball");
    expect(toCompetitionEntry(comp(), CID, NOW)[7]).toBe("football");
  });

  test("公開已發布賽事收錄", () => {
    expect(toCompetitionEntry(comp(), CID, NOW)).toEqual(
      ["c", CID, "台中冬季盃", "朝馬足球場", ["足球", "盃賽", "賽事"], "2026-12-19", "open", "football", 0, ""],
    );
  });

  test.each([
    ["草稿", { status: "draft" }],
    ["下架 hidden true", { hidden: true }],
    ["hidden 缺值（必須 === false）", { hidden: undefined }],
    ["內部賽", { visibility: "internal" }],
    ["刪除中", { deletingAt: ts(NOW) }],
    ["沒有 firstMatchAt", { firstMatchAt: null }],
    ["沒有名稱", { name: "" }],
  ])("不收：%s", (_l, over) => {
    expect(toCompetitionEntry(comp(over), CID, NOW)).toBeNull();
  });

  test("cid 格式不合不收", () => {
    expect(toCompetitionEntry(comp(), "cp_short", NOW)).toBeNull();
  });

  test("狀態：未開放／報名中／報名截止／進行中／延期／取消／結束", () => {
    expect(toCompetitionEntry(comp({ regOpenAt: ts(NOW + DAY) }), CID, NOW)[ENTRY.STATUS]).toBe(STATUS.UPCOMING);
    expect(toCompetitionEntry(comp(), CID, NOW)[ENTRY.STATUS]).toBe(STATUS.OPEN);
    expect(toCompetitionEntry(comp({ regCloseAt: ts(NOW - DAY) }), CID, NOW)[ENTRY.STATUS]).toBe(STATUS.CLOSED);
    expect(toCompetitionEntry(comp({ firstMatchAt: ts(NOW - DAY) }), CID, NOW)[ENTRY.STATUS]).toBe(STATUS.LIVE);
    expect(toCompetitionEntry(comp({ status: "postponed" }), CID, NOW)[ENTRY.STATUS]).toBe(STATUS.POSTPONED);
    expect(toCompetitionEntry(comp({ status: "cancelled" }), CID, NOW)[ENTRY.STATUS]).toBe(STATUS.CANCELLED);
    expect(toCompetitionEntry(comp({ endedAt: ts(NOW - DAY) }), CID, NOW)[ENTRY.STATUS]).toBe(STATUS.ENDED);
  });

  test("7 天邊界：endedAt 後剛好 7 天仍收，多 1 毫秒不收", () => {
    const c = comp({ firstMatchAt: ts(NOW - 20 * DAY), endedAt: ts(NOW - 7 * DAY) });
    expect(toCompetitionEntry(c, CID, NOW)).not.toBeNull();
    expect(toCompetitionEntry(c, CID, NOW + 1)).toBeNull();
  });

  test("取消的賽事沒有 endedAt 時以 lastMatchAt 計 7 天", () => {
    const c = comp({ status: "cancelled", firstMatchAt: ts(NOW - 20 * DAY), lastMatchAt: ts(NOW - 8 * DAY) });
    expect(toCompetitionEntry(c, CID, NOW)).toBeNull();
    expect(toCompetitionEntry({ ...c, lastMatchAt: ts(NOW - 6 * DAY) }, CID, NOW)).not.toBeNull();
  });

  test("不含聯絡方式", () => {
    expect(serializeIndex([toCompetitionEntry(comp(), CID, NOW)])).not.toContain("host123");
  });
});

// ── 場地、熱門、整份 ─────────────────────────────
describe("buildVenues／computeHot／buildIndex", () => {
  test("場地從活動、賽事地點去重（全形／空白視為同一個），附數量；俱樂部地區不算", () => {
    const entries = [
      toEventEntry(ev({ id: "ce_1", location: "西屯足球場" }), "d", NOW),
      toEventEntry(ev({ id: "ce_2", location: " 西屯 足球場 " }), "d", NOW),
      toEventEntry(ev({ id: "ce_3", location: "朝馬足球場" }), "d", NOW),
      toEventEntry(ev({ id: "ce_4", location: "" }), "d", NOW),
      toCompetitionEntry(comp(), CID, NOW),
      toTeamEntry(team({ region: "西屯足球場" }), "tm_1"),
    ];
    const venues = buildVenues(entries);
    // 同數量依名稱字碼排序（朝 U+671D < 西 U+897F）
    expect(venues).toEqual([
      ["v", "朝馬足球場", "朝馬足球場", "", [], "", "", "", 2, ""],
      ["v", "西屯足球場", "西屯足球場", "", [], "", "", "", 2, ""],
    ]);
  });

  test("hot：只看未結束活動的運動名稱與場地，取 6 個", () => {
    const entries = [
      toEventEntry(ev({ id: "a1", location: "甲場", sportTag: "football" }), "d", NOW),
      toEventEntry(ev({ id: "a2", location: "甲場", sportTag: "football" }), "d", NOW),
      toEventEntry(ev({ id: "a3", location: "乙場", sportTag: "badminton" }), "d", NOW),
      toEventEntry(ev({ id: "a4", location: "丙場", sportTag: "basketball" }), "d", NOW),
      toEventEntry(ev({ id: "a5", location: "丁場", sportTag: "table_tennis" }), "d", NOW),
      toEventEntry(ev({ id: "a6", location: "已結束場", sportTag: "yoga", status: "ended" }), "d", NOW),
    ];
    const hot = computeHot(entries);
    expect(hot).toHaveLength(6);
    expect(hot.slice(0, 2).sort()).toEqual(["甲場", "足球"].sort());
    expect(hot).not.toContain("已結束場");
    expect(hot).not.toContain("瑜伽");
  });

  test("buildIndex：收錄、排序（e→c→k→v）、預設同義詞、count 不含場地", () => {
    const built = buildIndex({
      events: [
        { id: "d1", data: ev({ id: "ce_b" }) },
        { id: "d2", data: ev({ id: "ce_a" }) },
        { id: "d3", data: ev({ id: "ce_p", privateEvent: true }) },
      ],
      teams: [{ id: "tm_1", data: team() }, { id: "tm_2", data: team({ active: false }) }],
      competitions: [{ id: CID, data: comp() }, { id: CID2, data: comp({ visibility: "internal" }) }],
      now: NOW,
    });
    expect(built.entries.map((e) => `${e[0]}:${e[1]}`)).toEqual([
      "e:ce_a", "e:ce_b", `c:${CID}`, "k:tm_1", "v:西屯足球場", "v:朝馬足球場",
    ]);
    expect(built.count).toBe(4);
    expect(built.syn[0]).toEqual(["比賽", "賽事", "盃", "聯賽", "錦標賽"]);
    expect(built.syn).toHaveLength(6);
  });

  test("buildIndex：給同義詞表就用，壞的忽略、全壞退回預設", () => {
    expect(buildIndex({ now: NOW, synonyms: [["甲", "乙"], ["單"], "x"] }).syn).toEqual([["甲", "乙"]]);
    expect(buildIndex({ now: NOW, synonyms: [["單"]] }).syn).toHaveLength(6);
    expect(buildIndex({ now: NOW, synonyms: JSON.stringify([["丙", "丁"]]) }).syn).toEqual([["丙", "丁"]]);
    expect(buildIndex({ now: NOW, synonyms: "{壞掉" }).syn).toHaveLength(6);
  });
});

// ── 分片 ─────────────────────────────────────────
describe("splitParts", () => {
  test("小於上限只有一份，內容不變", () => {
    const json = serializeIndex([["e", "a"]]);
    expect(splitParts(json)).toEqual([json]);
    expect(PART_MAX_BYTES).toBe(600000);
  });

  test("超過上限依 UTF-8 位元組切開，每份 ≤ 上限、合起來等於原陣列", () => {
    const entries = Array.from({ length: 50 }, (_, i) => ["e", `id${i}`, "中文名稱".repeat(5)]);
    const json = serializeIndex(entries);
    const parts = splitParts(json, 400);
    expect(parts.length).toBeGreaterThan(1);
    parts.forEach((p) => expect(Buffer.byteLength(p, "utf8")).toBeLessThanOrEqual(400));
    expect(parts.flatMap((p) => JSON.parse(p))).toEqual(entries);
  });

  test("單一條目超過上限丟錯", () => {
    expect(() => splitParts(serializeIndex([["e", "x".repeat(500)]]), 100)).toThrow(RangeError);
  });
});

// ── 假 Firestore ─────────────────────────────────
function createFakeDb(initial = {}) {
  const store = new Map(Object.entries(initial));
  const calls = { get: 0, set: 0, delete: 0, tx: 0, queries: [] };
  const docRef = (path) => ({
    path,
    async get() {
      calls.get += 1;
      const data = store.get(path);
      return { exists: data !== undefined, id: path.split("/").pop(), data: () => (data === undefined ? undefined : JSON.parse(JSON.stringify(data))) };
    },
  });
  const collection = (name) => ({
    doc: (id) => docRef(`${name}/${id}`),
    where(...args) {
      const q = { name, filters: [args], select: null };
      const chain = {
        where: (...a) => { q.filters.push(a); return chain; },
        select: (...f) => { q.select = f; return chain; },
        async get() {
          calls.queries.push(q);
          const docs = [...store.entries()]
            .filter(([p]) => p.startsWith(`${name}/`) && p.split("/").length === 2)
            .filter(([, d]) => q.filters.every(([field, op, value]) => {
              if (op === "==") return d[field] === value;
              if (op === ">=") return typeof d[field] === "string" && d[field] >= value;
              if (op === "in") return value.includes(d[field]);
              throw new Error(`unsupported op ${op}`);
            }))
            .map(([p, d]) => ({ id: p.split("/")[1], data: () => ({ ...d }) }));
          return { docs, size: docs.length };
        },
      };
      return chain;
    },
  });
  return {
    store,
    calls,
    collection,
    async runTransaction(fn) {
      calls.tx += 1;
      const writes = [];
      const tx = {
        get: (ref) => ref.get(),
        set: (ref, data) => { assertNoNestedArrays(data, ref.path); writes.push(["set", ref.path, data]); },
      };
      const result = await fn(tx);
      writes.forEach(([, path, data]) => { calls.set += 1; store.set(path, data); });
      return result;
    },
    batch() {
      const ops = [];
      return {
        set: (ref, data) => { assertNoNestedArrays(data, ref.path); ops.push(["set", ref.path, data]); },
        delete: (ref) => ops.push(["delete", ref.path]),
        async commit() {
          ops.forEach(([op, path, data]) => {
            if (op === "set") { calls.set += 1; store.set(path, data); } else { calls.delete += 1; store.delete(path); }
          });
        },
      };
    },
  };
}
const FieldValue = { serverTimestamp: () => "SERVER_TS" };
// Firestore 不接受巢狀陣列（Admin SDK 寫入會丟錯）；假 DB 照樣擋，避免文件形狀在測試裡過、正式寫不進去。
function assertNoNestedArrays(data, path) {
  for (const [key, value] of Object.entries(data || {})) {
    if (Array.isArray(value) && value.some(Array.isArray)) throw new Error(`nested array in ${path}.${key}`);
  }
}
function fakeLogger() {
  const logs = { log: [], warn: [], error: [] };
  return { logs, log: (...a) => logs.log.push(a), warn: (...a) => logs.warn.push(a), error: (...a) => logs.error.push(a) };
}
const snap = (data) => (data === null ? { exists: false, data: () => undefined } : { exists: true, data: () => data });
const change = (before, after, params) => ({ params, data: { before: snap(before), after: snap(after) } });
function indexDoc(entries, over = {}) {
  return { v: 1, builtAt: "X", parts: 1, hot: [], syn: JSON.stringify([["甲", "乙"]]), data: serializeIndex(entries), ...over };
}

// ── 增量觸發 ─────────────────────────────────────
describe("增量觸發：欄位沒變不讀不寫，有變才交易改寫", () => {
  function setup(initialEntries = []) {
    const db = createFakeDb({ "searchIndex/public": indexDoc(initialEntries) });
    const logger = fakeLogger();
    const handler = createSearchIndexWriteHandler({ db, FieldValue, logger, kind: "e", nowFn: () => NOW });
    return { db, logger, handler };
  }

  test("人數變動（3→4）：不讀不寫", async () => {
    const { db, handler } = setup();
    const r = await handler(change(ev({ current: 3 }), ev({ current: 4, participants: ["a", "b"] }), { docId: "d1" }));
    expect(r).toEqual({ skipped: "unchanged" });
    expect(db.calls).toMatchObject({ get: 0, set: 0, tx: 0 });
  });

  // 結束時間已過的 open 活動，算出的條目本來就是 ended，前後相同；索引裡仍是之前寫的「報名中」。
  test("時間已過後才從 open 改 ended：索引更新；同一事件重送不再寫", async () => {
    const before = ev({ date: "2026/12/08 19:00~21:00" });
    const stale = toEventEntry(before, "d1", NOW - 3 * DAY);
    const { db, handler } = setup([stale]);
    const event = change(before, { ...before, status: "ended" }, { docId: "d1" });
    expect(await handler(event)).toEqual({ written: true });
    const entries = JSON.parse(db.store.get("searchIndex/public").data);
    expect(entries[0][ENTRY.STATUS]).toBe(STATUS.ENDED);
    expect(await handler(event)).toEqual({ skipped: "unchanged" });
    expect(db.calls.set).toBe(1);
  });

  test("status 改了但收不進索引（私密）：不讀不寫", async () => {
    const { db, handler } = setup();
    await handler(change(ev({ privateEvent: true }), ev({ privateEvent: true, status: "ended" }), { docId: "d1" }));
    expect(db.calls.tx).toBe(0);
  });

  test("黑名單從 1 人變 2 人（旗標不變）：不讀不寫", async () => {
    const { db, handler } = setup();
    await handler(change(ev({ blockedUids: ["U1"] }), ev({ blockedUids: ["U1", "U2"] }), { docId: "d1" }));
    expect(db.calls.tx).toBe(0);
  });

  test("私密活動前後都不收：不讀不寫", async () => {
    const { db, handler } = setup();
    await handler(change(ev({ privateEvent: true }), ev({ privateEvent: true, title: "改名" }), { docId: "d1" }));
    expect(db.calls.tx).toBe(0);
  });

  test("額滿翻轉（current 9→10、max 10）：寫一次，條目狀態變 full，場地與 hot 重算", async () => {
    const before = ev({ current: 9 });
    const { db, handler } = setup([toEventEntry(before, "d1", NOW)]);
    const r = await handler(change(before, ev({ current: 10 }), { docId: "d1" }));
    expect(r).toEqual({ written: true });
    expect(db.calls).toMatchObject({ get: 1, set: 1, tx: 1 });
    const doc = db.store.get("searchIndex/public");
    const entries = JSON.parse(doc.data);
    expect(entries[0][ENTRY.STATUS]).toBe(STATUS.FULL);
    expect(entries.filter((e) => e[0] === "v")).toHaveLength(1);
    expect(doc).toMatchObject({ v: 1, parts: 1, builtAt: "SERVER_TS", syn: JSON.stringify([["甲", "乙"]]) });
    expect(doc.hot).toContain("足球");
  });

  test("改成私密：從索引移除", async () => {
    const before = ev();
    const { db, handler } = setup([toEventEntry(before, "d1", NOW)]);
    await handler(change(before, ev({ privateEvent: true }), { docId: "d1" }));
    expect(JSON.parse(db.store.get("searchIndex/public").data)).toEqual([]);
  });

  test("刪除活動：移除；新增活動：加入", async () => {
    const { db, handler } = setup([toEventEntry(ev({ id: "ce_old" }), "d0", NOW)]);
    await handler(change(null, ev({ id: "ce_new" }), { docId: "d1" }));
    await handler(change(ev({ id: "ce_old" }), null, { docId: "d0" }));
    const ids = JSON.parse(db.store.get("searchIndex/public").data).filter((e) => e[0] === "e").map((e) => e[1]);
    expect(ids).toEqual(["ce_new"]);
  });

  test("public id 改變：舊 id 拿掉、新 id 加入（不殘留）", async () => {
    const { db, handler } = setup([toEventEntry(ev({ id: undefined }), "rand1", NOW)]);
    await handler(change(ev({ id: undefined }), ev({ id: "ce_pub" }), { docId: "rand1" }));
    const ids = JSON.parse(db.store.get("searchIndex/public").data).filter((e) => e[0] === "e").map((e) => e[1]);
    expect(ids).toEqual(["ce_pub"]);
  });

  test("寫入的索引不含 UID", async () => {
    const { db, handler } = setup([]);
    await handler(change(null, ev({ blockedUids: [BLOCKED_UID] }), { docId: "d1" }));
    const raw = JSON.stringify(db.store.get("searchIndex/public"));
    expect(raw).not.toContain(BLOCKED_UID);
    expect(raw).not.toContain("Ucreator");
    expect(raw).not.toContain("Uparticipant");
  });

  test("索引不存在／已分片／版本不認得：不寫、記 log", async () => {
    for (const [initial, reason] of [
      [{}, "missing"],
      [{ "searchIndex/public": indexDoc([], { parts: 2 }) }, "multipart"],
      [{ "searchIndex/public": indexDoc([], { v: 2 }) }, "version"],
    ]) {
      const db = createFakeDb(initial);
      const logger = fakeLogger();
      const handler = createSearchIndexWriteHandler({ db, FieldValue, logger, kind: "e", nowFn: () => NOW });
      const r = await handler(change(null, ev(), { docId: "d1" }));
      expect(r).toEqual({ skipped: reason });
      expect(db.calls.set).toBe(0);
      expect(logger.logs.warn.length + logger.logs.error.length).toBe(1);
    }
  });

  test("俱樂部、賽事觸發讀各自的 params", async () => {
    const db = createFakeDb({ "searchIndex/public": indexDoc([]) });
    const logger = fakeLogger();
    const teamHandler = createSearchIndexWriteHandler({ db, FieldValue, logger, kind: "k", nowFn: () => NOW });
    const compHandler = createSearchIndexWriteHandler({ db, FieldValue, logger, kind: "c", nowFn: () => NOW });
    await teamHandler(change(null, team(), { teamId: "tm_1" }));
    await compHandler(change(null, comp(), { cid: CID }));
    // 俱樂部人數變動會寫（條目含人數）
    await teamHandler(change(team(), team({ members: 26 }), { teamId: "tm_1" }));
    const entries = JSON.parse(db.store.get("searchIndex/public").data);
    expect(entries.map((e) => `${e[0]}:${e[1]}`)).toEqual([`c:${CID}`, "k:tm_1", "v:朝馬足球場"]);
    expect(entries[1][ENTRY.COUNT]).toBe(26);
    // 賽事下架 → 移除
    await compHandler(change(comp(), comp({ hidden: true }), { cid: CID }));
    expect(JSON.parse(db.store.get("searchIndex/public").data).map((e) => e[0])).toEqual(["k"]);
  });

  test("交易失敗：記 error 並重拋", async () => {
    const db = createFakeDb({ "searchIndex/public": indexDoc([]) });
    db.runTransaction = async () => { throw Object.assign(new Error("boom"), { code: "aborted" }); };
    const logger = fakeLogger();
    const handler = createSearchIndexWriteHandler({ db, FieldValue, logger, kind: "e", nowFn: () => NOW });
    await expect(handler(change(null, ev(), { docId: "d1" }))).rejects.toThrow("boom");
    expect(logger.logs.error).toHaveLength(1);
  });
});

// ── 每日對帳 ─────────────────────────────────────
describe("每日對帳 rebuildSearchIndexDaily", () => {
  function seed(extra = {}) {
    return {
      "events/d1": ev({ id: "ce_1" }),
      "events/d2": ev({ id: "ce_2", privateEvent: true }),
      "events/d3": ev({ id: "ce_3", date: "2026/11/01 10:00~12:00", status: "ended" }),
      "teams/tm_1": team(),
      "teams/tm_2": team({ active: false }),
      ...extra,
    };
  }
  function run(initial, cpInitial = {}) {
    const db = createFakeDb(initial);
    const cpDb = createFakeDb(cpInitial);
    const logger = fakeLogger();
    const handler = createRebuildSearchIndexHandler({ db, getCpDb: () => cpDb, FieldValue, logger, nowFn: () => NOW });
    return { db, cpDb, logger, handler };
  }

  test("活動查詢下界＝台北 now−8 天的 YYYY/MM/DD", () => {
    expect(eventDateLowerBound(NOW)).toBe("2026/12/01");
  });

  test("整份重建：只收公開的、帶 select、寫 v/parts/hot/syn/data", async () => {
    const { db, cpDb, handler } = run(seed(), { [`competitions/${CID}`]: comp(), [`competitions/${CID2}`]: comp({ status: "draft" }) });
    const r = await handler();
    expect(r).toEqual({ written: true, count: 3, parts: 1 });
    const doc = db.store.get("searchIndex/public");
    expect(doc).toMatchObject({ v: 1, parts: 1, builtAt: "SERVER_TS" });
    expect(JSON.parse(doc.data).map((e) => `${e[0]}:${e[1]}`)).toEqual(
      ["e:ce_1", `c:${CID}`, "k:tm_1", "v:朝馬足球場", "v:西屯足球場"],
    );
    expect(typeof doc.syn).toBe("string");
    expect(JSON.parse(doc.syn)).toHaveLength(6);
    expect(db.calls.queries.map((q) => [q.name, q.filters])).toEqual([
      ["events", [["date", ">=", "2026/12/01"]]],
      ["teams", [["active", "==", true]]],
    ]);
    expect(cpDb.calls.queries[0].filters).toEqual([["status", "in", ["published", "postponed", "cancelled"]]]);
    expect(db.calls.queries.every((q) => Array.isArray(q.select) && q.select.length > 0)).toBe(true);
  });

  test("沿用舊索引的同義詞表", async () => {
    const { db, handler } = run({ ...seed(), "searchIndex/public": indexDoc([]) });
    await handler();
    expect(db.store.get("searchIndex/public").syn).toBe(JSON.stringify([["甲", "乙"]]));
  });

  test("fail-closed：舊 ≥20 筆、新 <50% → 不覆寫、logger.error", async () => {
    const oldEntries = Array.from({ length: 20 }, (_, i) => ["e", `old${i}`, "n", "", [], "2026-12-10", "open", "", 0, ""]);
    const initial = { ...seed(), "searchIndex/public": indexDoc(oldEntries) };
    const { db, logger, handler } = run(initial);
    const r = await handler();
    expect(r).toMatchObject({ blocked: true, oldCount: 20, newCount: 2 });
    expect(db.calls.set).toBe(0);
    expect(JSON.parse(db.store.get("searchIndex/public").data)).toHaveLength(20);
    expect(logger.logs.error).toHaveLength(1);
  });

  test("shouldBlockRebuild 邊界", () => {
    expect(shouldBlockRebuild(20, 9)).toBe(true);
    expect(shouldBlockRebuild(20, 10)).toBe(false);
    expect(shouldBlockRebuild(19, 0)).toBe(false);
    expect(shouldBlockRebuild(0, 0)).toBe(false);
  });

  test("舊索引場地不算進筆數（19 筆＋場地仍不擋）", async () => {
    const oldEntries = [
      ...Array.from({ length: 19 }, (_, i) => ["e", `old${i}`, "n", "x", [], "2026-12-10", "open", "", 0, ""]),
      ["v", "x", "x", "", [], "", "", "", 19, ""],
    ];
    const { db, handler } = run({ ...seed(), "searchIndex/public": indexDoc(oldEntries) });
    await handler();
    expect(db.calls.set).toBe(1);
  });

  test("查詢失敗：記 error、重拋、不覆寫", async () => {
    const { db, cpDb, logger, handler } = run({ ...seed(), "searchIndex/public": indexDoc([]) });
    cpDb.collection = () => ({ where: () => ({ select: () => ({ get: async () => { throw new Error("cp down"); } }) }) });
    await expect(handler()).rejects.toThrow("cp down");
    expect(db.calls.set).toBe(0);
    expect(logger.logs.error).toHaveLength(1);
  });

  test("由多份縮回一份時刪掉多出的分片文件", async () => {
    const initial = {
      ...seed(),
      "searchIndex/public": indexDoc([["e", "x", "n", "", [], "", "open", "", 0, ""]], { parts: 2 }),
      "searchIndex/public-2": { v: 1, part: 2, data: serializeIndex([["e", "y", "n", "", [], "", "open", "", 0, ""]]) },
    };
    const { db, handler } = run(initial);
    await handler();
    expect(db.store.has("searchIndex/public-2")).toBe(false);
    expect(db.store.get("searchIndex/public").parts).toBe(1);
  });
});

// ── 觸發設定 ─────────────────────────────────────
describe("觸發設定", () => {
  test("region asia-east1、minInstances 0、256MiB；賽事走 asia-main", () => {
    for (const o of [si.EVENT_TRIGGER_OPTIONS, si.TEAM_TRIGGER_OPTIONS, si.COMPETITION_TRIGGER_OPTIONS, si.REBUILD_SCHEDULE_OPTIONS]) {
      expect(o).toMatchObject({ region: "asia-east1", minInstances: 0, memory: "256MiB" });
    }
    expect(si.EVENT_TRIGGER_OPTIONS).toMatchObject({ document: "events/{docId}", database: "(default)" });
    expect(si.TEAM_TRIGGER_OPTIONS).toMatchObject({ document: "teams/{teamId}", database: "(default)" });
    expect(si.COMPETITION_TRIGGER_OPTIONS).toMatchObject({ document: "competitions/{cid}", database: "asia-main" });
    expect(si.REBUILD_SCHEDULE_OPTIONS).toMatchObject({ schedule: "30 4 * * *", timeZone: "Asia/Taipei" });
  });

  test("createSearchIndexExports 匯出四支", () => {
    const exportsObj = si.createSearchIndexExports({
      onDocumentWritten: (opts, fn) => ({ opts, fn }),
      onSchedule: (opts, fn) => ({ opts, fn }),
      db: createFakeDb(),
      getFirestore: () => createFakeDb(),
      FieldValue,
      logger: fakeLogger(),
    });
    expect(Object.keys(exportsObj).sort()).toEqual([
      "onSearchIndexCompetitionWrite", "onSearchIndexEventWrite", "onSearchIndexTeamWrite", "rebuildSearchIndexDaily",
    ]);
  });
});
