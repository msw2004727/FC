"use strict";

/**
 * 每日新活動的站內信合併通知 v2（站長 2026-12-14 決定）。
 * 假 Firestore 支援：
 * - events: createdAt 範圍查詢（where >=/＜、orderBy asc、limit），doc(id).collection("registrations").select().get()
 * - users: favSports array-contains 查詢、select、limit；doc(uid).collection("inbox").doc(id).create()
 */

const fs = require("fs");
const path = require("path");
const core = require("../../functions/new-event-notify-core");
const digest = require("../../functions/new-event-inbox-digest");
const { loadFunctionsIndex } = require("./registration-callable-harness");

const T_2305 = Date.UTC(2026, 11, 14, 15, 5); // 台北 2026-12-14 23:05
const DAY_START = Date.UTC(2026, 11, 13, 16, 0); // 台北 2026-12-14 00:00
const DAY_KEY = "20261214";
const HOUR = 60 * 60 * 1000;

class Ts {
  constructor(ms) { this.ms = ms; }
  toMillis() { return this.ms; }
}

// 一般使用者 uid：不要落到 QA_UID_RE（^U0{28}[0-9]{4}$），所以第 2 字是 "a"。
const uidOf = (i) => "U" + "a" + String(i).padStart(31, "0");
const HOST = uidOf(999);
const QA_UID = "U" + "0".repeat(28) + "0001";
const REVIEWER_UID = "U" + "0".repeat(28) + "0091";

function user(extra = {}) {
  return { favSports: ["football"], region: "台北市", ...extra };
}

function ev(extra = {}) {
  return {
    creatorUid: HOST,
    sportTag: "football",
    status: "open",
    privateEvent: false,
    teamOnly: false,
    type: "play",
    regionEnabled: true,
    cities: ["台北市"],
    startTimestamp: new Ts(T_2305 + 2 * 24 * HOUR),
    createdAt: new Ts(DAY_START + 9 * HOUR),
    ...extra,
  };
}

function fakeDb({ events = {}, users = {}, registrations = {}, fail = {}, failCreateFor = new Set() } = {}) {
  const calls = { collections: [] };
  const reads = { events: 0, users: [], registrations: [] };
  const writes = { inFlight: 0, maxInFlight: 0, order: [] };
  const inbox = new Map();

  function eventsQuery(state) {
    return {
      where(field, op, value) {
        expect(field).toBe("createdAt");
        const ms = value instanceof Date ? value.getTime() : value;
        return eventsQuery({ ...state, [op]: ms });
      },
      orderBy(field, dir) {
        expect(field).toBe("createdAt");
        expect(dir).toBe("asc");
        return eventsQuery(state);
      },
      limit(n) { return eventsQuery({ ...state, limit: n }); },
      async get() {
        if (fail.events) throw Object.assign(new Error("boom"), { code: 14 });
        reads.events += 1;
        const list = Object.entries(events)
          .map(([id, data]) => ({ id, data }))
          .filter(({ data }) => {
            const ms = data.createdAt.toMillis();
            return ms >= state[">="] && ms < state["<"];
          })
          .sort((a, b) =>
            (a.data.createdAt.toMillis() - b.data.createdAt.toMillis()) ||
            (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        const limited = state.limit ? list.slice(0, state.limit) : list;
        return { docs: limited.map(({ id, data }) => ({ id, data: () => data })) };
      },
    };
  }

  function usersQuery(state) {
    return {
      select(...fields) {
        reads.userSelects = reads.userSelects || [];
        reads.userSelects.push(fields);
        return usersQuery({ ...state, fields });
      },
      limit(n) { return usersQuery({ ...state, limit: n }); },
      async get() {
        if (fail.users) throw Object.assign(new Error("boom"), { code: 14 });
        reads.users.push({ sportTag: state.sportTag, limit: state.limit });
        const matched = Object.entries(users)
          .filter(([, data]) => Array.isArray(data.favSports) && data.favSports.includes(state.sportTag))
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        const limited = state.limit ? matched.slice(0, state.limit) : matched;
        return {
          docs: limited.map(([uid, data]) => ({
            id: uid,
            data: () => {
              const out = {
                favSports: data.favSports,
                newEventNotify: data.newEventNotify,
                region: data.region,
              };
              if ((state.fields || []).includes("accountDeletionExecuting")
                && data.accountDeletionExecuting !== undefined) {
                out.accountDeletionExecuting = data.accountDeletionExecuting;
              }
              return out;
            },
          })),
        };
      },
    };
  }

  function registrationsQuery(eventDocId) {
    return {
      select() {
        return {
          async get() {
            if (fail.registrations) throw Object.assign(new Error("boom"), { code: 14 });
            reads.registrations.push(eventDocId);
            const list = registrations[eventDocId] || [];
            return { docs: list.map((data) => ({ data: () => data })) };
          },
        };
      },
    };
  }

  const db = {
    collection(name) {
      calls.collections.push(name);
      if (name === "events") {
        return {
          ...eventsQuery({}),
          doc(id) {
            return {
              collection(sub) {
                expect(sub).toBe("registrations");
                return registrationsQuery(id);
              },
            };
          },
        };
      }
      if (name === "users") {
        return {
          where(field, op, tag) {
            expect(field).toBe("favSports");
            expect(op).toBe("array-contains");
            return usersQuery({ sportTag: tag });
          },
          doc(uid) {
            return {
              collection(sub) {
                expect(sub).toBe("inbox");
                return {
                  doc(id) {
                    return {
                      async create(data) {
                        writes.inFlight += 1;
                        writes.maxInFlight = Math.max(writes.maxInFlight, writes.inFlight);
                        writes.order.push(uid);
                        await new Promise((r) => setImmediate(r));
                        writes.inFlight -= 1;
                        if (failCreateFor.has(uid)) throw Object.assign(new Error("denied"), { code: 7 });
                        const key = `${uid}/${id}`;
                        if (inbox.has(key)) throw Object.assign(new Error("exists"), { code: 6 });
                        inbox.set(key, data);
                      },
                    };
                  },
                };
              },
            };
          },
        };
      }
      throw new Error("unexpected collection " + name);
    },
  };

  return { db, calls, reads, writes, inbox };
}

function logger() {
  return { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
}

const FieldValue = { serverTimestamp: () => "SERVER_TS" };

async function run(world, nowMs = T_2305, { event = {}, now, ...opts } = {}) {
  const log = logger();
  const handler = digest.createNewEventInboxDigestHandler({
    db: world.db, FieldValue, logger: log, now: now || (() => nowMs), ...opts,
  });
  await handler(event);
  return log;
}

describe("new-event-inbox-digest v2", () => {
  test("排程選項不變；上限常數符合預期", () => {
    expect(digest.NEW_EVENT_INBOX_DIGEST_OPTIONS).toMatchObject({
      region: "asia-east1", schedule: "5 23 * * *", timeZone: "Asia/Taipei",
      memory: "256MiB", timeoutSeconds: 300, minInstances: 0, maxInstances: 1, retryCount: 0,
    });
    expect(digest.MAX_DIGEST_WRITES_PER_RUN).toBe(5000);
    expect(digest.MAX_USERS_PER_SPORT).toBeGreaterThanOrEqual(5000);
    expect(digest.MAX_EVENT_READS).toBe(500);
  });

  test("digestLineOf 與 buildNewEventNotice 對得上", () => {
    const n = core.buildNewEventNotice({ sportTag: "football", startMs: Date.UTC(2026, 11, 16, 11, 0), eventId: "e1" });
    const line = digest.digestLineOf(n.title, n.body);
    expect(line.startsWith("・")).toBe(true);
    expect(line).not.toContain("有新活動囉！");
    expect(line).not.toContain("點開看看");
    expect(digest.digestLineOf("別的標題", "別的內容")).toBe("・別的標題　別的內容");
  });

  test("沒有推播訂閱也收到：10 位喜好足球、台北市的 10 位使用者收到 daily digest", async () => {
    const users = {};
    for (let i = 0; i < 10; i += 1) users[uidOf(i)] = user();
    const world = fakeDb({ events: { e1: ev() }, users });
    const log = await run(world);
    expect(world.inbox.size).toBe(10);
    const doc = world.inbox.get(`${uidOf(0)}/ned_${DAY_KEY}`);
    expect(doc).toMatchObject({
      id: `ned_${DAY_KEY}`, title: digest.DIGEST_TITLE, type: "activity", typeName: "活動",
      read: false, senderName: "系統", createdAt: "SERVER_TS",
      time: "2026/12/14 23:05", fromUid: "system",
    });
    expect(log.info).toHaveBeenCalledWith("[newEventInboxDigest] run", expect.objectContaining({
      outcome: "ok", recipients: 10, written: 10,
    }));
  });

  test("不合格活動不列：private、teamOnly、external、已開始、status cancelled 各一件＋一件正常", async () => {
    const world = fakeDb({
      events: {
        e1: ev({ privateEvent: true, createdAt: new Ts(DAY_START + 9 * HOUR) }),
        e2: ev({ teamOnly: true, createdAt: new Ts(DAY_START + 9 * HOUR + 1) }),
        e3: ev({ type: "external", createdAt: new Ts(DAY_START + 9 * HOUR + 2) }),
        e4: ev({ startTimestamp: new Ts(T_2305 - 1000), createdAt: new Ts(DAY_START + 9 * HOUR + 3) }),
        e5: ev({ status: "cancelled", createdAt: new Ts(DAY_START + 9 * HOUR + 4) }),
        e6: ev({ createdAt: new Ts(DAY_START + 9 * HOUR + 5) }),
      },
      users: { [uidOf(0)]: user() },
    });
    const log = await run(world);
    expect(world.inbox.size).toBe(1);
    const doc = world.inbox.get(`${uidOf(0)}/ned_${DAY_KEY}`);
    const lines = doc.body.split("\n").filter((l) => l.startsWith("・"));
    expect(lines).toHaveLength(1);
    expect(log.info).toHaveBeenCalledWith("[newEventInboxDigest] run", expect.objectContaining({
      eligibleEvents: 1,
      ineligible: { private: 1, team_only: 1, external: 1, started: 1, status: 1 },
    }));
  });

  test("建立者每日上限：同一建立者 3 件合格只列前 2 件", async () => {
    const world = fakeDb({
      events: {
        e1: ev({ startTimestamp: new Ts(T_2305 + 2 * 24 * HOUR), createdAt: new Ts(DAY_START + 9 * HOUR) }),
        e2: ev({ startTimestamp: new Ts(T_2305 + 2 * 24 * HOUR + HOUR), createdAt: new Ts(DAY_START + 10 * HOUR) }),
        e3: ev({ startTimestamp: new Ts(T_2305 + 2 * 24 * HOUR + 2 * HOUR), createdAt: new Ts(DAY_START + 11 * HOUR) }),
      },
      users: { [uidOf(0)]: user() },
    });
    const log = await run(world);
    const lines = world.inbox.get(`${uidOf(0)}/ned_${DAY_KEY}`).body
      .split("\n").filter((l) => l.startsWith("・"));
    expect(lines).toHaveLength(2);
    expect(log.info).toHaveBeenCalledWith("[newEventInboxDigest] run", expect.objectContaining({
      creatorLimit: 1, eligibleEvents: 2,
    }));
  });

  test("建立窗口邊界：前一天 23:00 起、當天 23:00 前", async () => {
    const world = fakeDb({
      events: {
        in1: ev({ createdAt: new Ts(DAY_START - HOUR), startTimestamp: new Ts(T_2305 + 2 * 24 * HOUR) }),
        in2: ev({ createdAt: new Ts(DAY_START + 23 * HOUR - 1), startTimestamp: new Ts(T_2305 + 2 * 24 * HOUR + HOUR) }),
        out1: ev({ createdAt: new Ts(DAY_START + 23 * HOUR), startTimestamp: new Ts(T_2305 + 2 * 24 * HOUR + 2 * HOUR) }),
        out2: ev({ createdAt: new Ts(DAY_START - HOUR - 1), startTimestamp: new Ts(T_2305 + 2 * 24 * HOUR + 3 * HOUR) }),
      },
      users: { [uidOf(0)]: user() },
    });
    await run(world);
    const lines = world.inbox.get(`${uidOf(0)}/ned_${DAY_KEY}`).body
      .split("\n").filter((l) => l.startsWith("・"));
    expect(lines).toHaveLength(2);
    expect(digest.creationWindowOf(T_2305)).toEqual({
      fromMs: DAY_START - HOUR, toMs: DAY_START + 23 * HOUR,
    });
  });

  test("個人條件：newEventNotify false 不寄、建立者本人不寄、縣市不符不寄、未知縣市寄、臺北市（正規化）寄", async () => {
    const world = fakeDb({
      events: {
        e1: ev({ creatorUid: uidOf(1), createdAt: new Ts(DAY_START + 9 * HOUR) }),
      },
      users: {
        [uidOf(0)]: user({ newEventNotify: false }),
        [uidOf(1)]: user(),
        [uidOf(2)]: user({ region: "高雄市" }),
        [uidOf(3)]: user({ region: "火星" }),
        [uidOf(4)]: user({ region: "臺北市" }),
      },
    });
    await run(world);
    const uids = [...world.inbox.keys()].map((k) => k.split("/")[0]).sort();
    expect(uids).toEqual([uidOf(3), uidOf(4)]);
  });

  test("保留帳號（QA／審查）不寄摘要；推播候選人純函式不受影響", async () => {
    const world = fakeDb({
      events: { e1: ev() },
      users: {
        [QA_UID]: user(),
        [REVIEWER_UID]: user(),
        [uidOf(0)]: user(),
      },
    });
    const log = await run(world);
    expect(world.inbox.size).toBe(1);
    expect(world.inbox.has(`${uidOf(0)}/ned_${DAY_KEY}`)).toBe(true);
    expect(log.info).toHaveBeenCalledWith("[newEventInboxDigest] run", expect.objectContaining({
      skippedReserved: 2, recipients: 1,
    }));
    // 推播 selectNewEventCandidates 仍包含保留帳號
    const selected = core.selectNewEventCandidates({
      ev: ev(),
      users: [
        { uid: QA_UID, region: "台北市", notify: true },
        { uid: REVIEWER_UID, region: "台北市", notify: true },
      ],
      citySet: new Set(["台北市"]),
    });
    expect(selected).toContain(QA_UID);
    expect(selected).toContain(REVIEWER_UID);
  });

  test("刪除帳號執行中（accountDeletionExecuting true）的人不寄，計 skippedDeleting（§3.1850 A）", async () => {
    const world = fakeDb({
      events: { e1: ev() },
      users: {
        [uidOf(0)]: user({ accountDeletionExecuting: true }),
        [uidOf(1)]: user(),
      },
    });
    const log = await run(world);
    expect(world.inbox.has(`${uidOf(0)}/ned_${DAY_KEY}`)).toBe(false);
    expect(world.inbox.has(`${uidOf(1)}/ned_${DAY_KEY}`)).toBe(true);
    expect(world.reads.userSelects[0]).toEqual(
      ["favSports", "newEventNotify", "region", "accountDeletionExecuting"]);
    expect(log.info).toHaveBeenCalledWith("[newEventInboxDigest] run", expect.objectContaining({
      skippedDeleting: 1, recipients: 1, written: 1,
    }));
  });

  test("冷靜期（只有 accountDeletionPending）照常收到；Executing 不是 true 也照常收到（§3.1850 A）", async () => {
    const world = fakeDb({
      events: { e1: ev() },
      users: {
        [uidOf(0)]: user({ accountDeletionPending: true }),
        [uidOf(1)]: user({ accountDeletionExecuting: false }),
        [uidOf(2)]: user({ accountDeletionExecuting: "true" }),
      },
    });
    const log = await run(world);
    expect(world.inbox.size).toBe(3);
    expect(log.info).toHaveBeenCalledWith("[newEventInboxDigest] run", expect.objectContaining({
      skippedDeleting: 0, recipients: 3,
    }));
  });

  test("同人多件合併一封、依開始時間排序；12 件 → 10 行＋還有 2 項＋頁尾", async () => {
    const events = {};
    for (let i = 0; i < 12; i += 1) {
      events[`e${i}`] = ev({
        creatorUid: uidOf(100 + i),
        startTimestamp: new Ts(T_2305 + (i + 1) * HOUR),
        createdAt: new Ts(DAY_START + 9 * HOUR + i),
      });
    }
    const world = fakeDb({ events, users: { [uidOf(0)]: user() } });
    await run(world);
    const bodyLines = world.inbox.get(`${uidOf(0)}/ned_${DAY_KEY}`).body.split("\n");
    expect(bodyLines).toHaveLength(digest.MAX_ITEMS_PER_DIGEST + 2);
    expect(bodyLines[digest.MAX_ITEMS_PER_DIGEST]).toBe("還有 2 項");
    expect(bodyLines[bodyLines.length - 1]).toBe(digest.DIGEST_FOOTER);
    const shown = bodyLines.slice(0, digest.MAX_ITEMS_PER_DIGEST);
    const hourOf = (line) => { const m = line.match(/(\d+):(\d+)$/); return Number(m[1]); };
    expect(shown.map(hourOf)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  test("重跑撞號：第二次 written 0、deduped N", async () => {
    const world = fakeDb({
      events: { e1: ev() },
      users: { [uidOf(0)]: user(), [uidOf(1)]: user(), [uidOf(2)]: user() },
    });
    await run(world);
    const log = await run(world);
    expect(world.inbox.size).toBe(3);
    expect(log.info).toHaveBeenCalledWith("[newEventInboxDigest] run", expect.objectContaining({
      written: 0, deduped: 3,
    }));
  });

  test("寫入上限截斷後重跑接續：5 位收件人、maxWrites 3", async () => {
    const users = {};
    for (let i = 0; i < 5; i += 1) users[uidOf(i)] = user();
    const world = fakeDb({ events: { e1: ev() }, users });
    const log1 = await run(world, T_2305, { maxWrites: 3 });
    expect(world.inbox.size).toBe(3);
    expect(log1.info).toHaveBeenCalledWith("[newEventInboxDigest] run", expect.objectContaining({
      outcome: "partial", reason: "write_cap", written: 3, skippedByCap: 2,
    }));
    expect(log1.warn).toHaveBeenCalled();
    expect(log1.warn.mock.calls[0][1].reasons).toContain("write_cap");
    const writtenUids = [...world.inbox.keys()].map((k) => k.split("/")[0]).sort();
    expect(writtenUids).toEqual([uidOf(0), uidOf(1), uidOf(2)]);
    const log2 = await run(world, T_2305, { maxWrites: 3 });
    expect(world.inbox.size).toBe(5);
    expect(log2.info).toHaveBeenCalledWith("[newEventInboxDigest] run", expect.objectContaining({
      written: 2, deduped: 3,
    }));
  });

  test("每運動讀取上限：3 位、maxUsersPerSport 2 → 只有 uid 升冪前 2 位收到", async () => {
    const world = fakeDb({
      events: { e1: ev() },
      users: { [uidOf(0)]: user(), [uidOf(1)]: user(), [uidOf(2)]: user() },
    });
    const log = await run(world, T_2305, { maxUsersPerSport: 2 });
    const uids = [...world.inbox.keys()].map((k) => k.split("/")[0]).sort();
    expect(uids).toEqual([uidOf(0), uidOf(1)]);
    expect(log.warn).toHaveBeenCalled();
    expect(log.warn.mock.calls[0][1].reasons).toContain("users_cap");
    expect(world.reads.users[0].limit).toBe(3);
  });

  test("活動讀取上限：maxEventReads 1 → 只處理第一件", async () => {
    const world = fakeDb({
      events: {
        e1: ev({ sportTag: "football", createdAt: new Ts(DAY_START + 9 * HOUR) }),
        e2: ev({ sportTag: "badminton", createdAt: new Ts(DAY_START + 10 * HOUR) }),
      },
      users: {
        [uidOf(0)]: user({ favSports: ["football"] }),
        [uidOf(1)]: user({ favSports: ["badminton"] }),
      },
    });
    const log = await run(world, T_2305, { maxEventReads: 1 });
    expect(world.inbox.size).toBe(1);
    expect(world.inbox.has(`${uidOf(0)}/ned_${DAY_KEY}`)).toBe(true);
    expect(log.warn).toHaveBeenCalled();
    expect(log.warn.mock.calls[0][1].reasons).toContain("events_cap");
  });

  test("時間預算：250 位、第二批前超過預算 → written 100、skippedByTime 150", async () => {
    const users = {};
    for (let i = 0; i < 250; i += 1) users[uidOf(i)] = user();
    const world = fakeDb({ events: { e1: ev() }, users });
    let calls = 0;
    const now = () => {
      calls += 1;
      return calls <= 2 ? T_2305 : T_2305 + digest.WRITE_TIME_BUDGET_MS + 1;
    };
    const log = await run(world, T_2305, { now });
    expect(world.inbox.size).toBe(100);
    expect(log.info).toHaveBeenCalledWith("[newEventInboxDigest] run", expect.objectContaining({
      outcome: "partial", reason: "time_budget", written: 100, skippedByTime: 150,
    }));
    expect(log.warn).toHaveBeenCalled();
    expect(log.warn.mock.calls[0][1].reasons).toContain("time_budget");
  });

  test("每批同時最多 100 個寫入：250 位 → maxInFlight 100", async () => {
    const users = {};
    for (let i = 0; i < 250; i += 1) users[uidOf(i)] = user();
    const world = fakeDb({ events: { e1: ev() }, users });
    await run(world);
    expect(world.writes.maxInFlight).toBe(digest.WRITE_CHUNK);
    expect(world.inbox.size).toBe(250);
  });

  describe("讀取失敗整批不寫", () => {
    test("events read 失敗 → stage events_read", async () => {
      const world = fakeDb({
        events: { e1: ev() },
        users: { [uidOf(0)]: user() },
        fail: { events: true },
      });
      const log = await run(world);
      expect(world.inbox.size).toBe(0);
      expect(log.error).toHaveBeenCalledWith("[newEventInboxDigest] error", { stage: "events_read", code: "14" });
      expect(log.info).toHaveBeenCalledWith("[newEventInboxDigest] run", expect.objectContaining({
        outcome: "failed", reason: "events_read",
      }));
    });

    test("users read 失敗 → stage users_query", async () => {
      const world = fakeDb({
        events: { e1: ev() },
        users: { [uidOf(0)]: user() },
        fail: { users: true },
      });
      const log = await run(world);
      expect(world.inbox.size).toBe(0);
      expect(log.error).toHaveBeenCalledWith("[newEventInboxDigest] error", { stage: "users_query", code: "14" });
      expect(log.info).toHaveBeenCalledWith("[newEventInboxDigest] run", expect.objectContaining({
        outcome: "failed", reason: "users_query",
      }));
    });

    test("registrations read 失敗 → stage registrations_read（需要 blockedUids 命中候選人）", async () => {
      const world = fakeDb({
        events: { e1: ev({ blockedUids: [uidOf(0)] }) },
        users: { [uidOf(0)]: user() },
        registrations: { e1: [] },
        fail: { registrations: true },
      });
      const log = await run(world);
      expect(world.inbox.size).toBe(0);
      expect(log.error).toHaveBeenCalledWith("[newEventInboxDigest] error", { stage: "registrations_read", code: "14" });
      expect(log.info).toHaveBeenCalledWith("[newEventInboxDigest] run", expect.objectContaining({
        outcome: "failed", reason: "registrations_read",
      }));
    });
  });

  test("可見性：blockedUids [A, B]、A 有 cancelled 報名、B 沒有 → A 收到 B 沒收到", async () => {
    const world = fakeDb({
      events: { e1: ev({ blockedUids: [uidOf(0), uidOf(1)] }) },
      users: { [uidOf(0)]: user(), [uidOf(1)]: user() },
      registrations: { e1: [{ userId: uidOf(0), status: "cancelled" }] },
    });
    const log = await run(world);
    expect(world.inbox.has(`${uidOf(0)}/ned_${DAY_KEY}`)).toBe(true);
    expect(world.inbox.has(`${uidOf(1)}/ned_${DAY_KEY}`)).toBe(false);
    expect(log.info).toHaveBeenCalledWith("[newEventInboxDigest] run", expect.objectContaining({
      skippedBlocked: 1, registrationsReads: 1,
    }));
  });

  test("可見性：blockedUids 與候選人無交集 → 不讀報名名單", async () => {
    const world = fakeDb({
      events: { e1: ev({ blockedUids: [uidOf(99)] }) },
      users: { [uidOf(0)]: user() },
      registrations: { e1: [] },
    });
    await run(world);
    expect(world.inbox.has(`${uidOf(0)}/ned_${DAY_KEY}`)).toBe(true);
    expect(world.reads.registrations).toEqual([]);
  });

  test("推播開關與佇列無關：只碰 events 與 users 集合", async () => {
    const world = fakeDb({
      events: { e1: ev() },
      users: { [uidOf(0)]: user() },
    });
    await run(world);
    const unique = new Set(world.calls.collections);
    expect(unique).toEqual(new Set(["events", "users"]));
  });

  test("原始碼不引用推播或 LINE", () => {
    const src = fs.readFileSync(path.join(__dirname, "../../functions/new-event-inbox-digest.js"), "utf8");
    expect(src).not.toMatch(/require\(["']\.\/(web-push|line|messaging)/i);
    expect(src).not.toContain("webPushQueue");
    expect(src).not.toContain("WEB_PUSH");
  });

  test("23:00 前不執行：帶 scheduleTime 的中午、無 scheduleTime 的 22:59:59", async () => {
    const noon = DAY_START + 15 * HOUR;
    const world1 = fakeDb({
      events: { e1: ev() },
      users: { [uidOf(0)]: user() },
    });
    const log1 = await run(world1, noon, { event: { scheduleTime: new Date(noon).toISOString() } });
    expect(world1.calls.collections).toEqual([]);
    expect(log1.info).toHaveBeenCalledWith("[newEventInboxDigest] run", expect.objectContaining({
      outcome: "skipped", reason: "too_early",
    }));

    const world2 = fakeDb({
      events: { e1: ev() },
      users: { [uidOf(0)]: user() },
    });
    const almost = DAY_START + 23 * HOUR - 1000;
    const log2 = await run(world2, almost);
    expect(world2.calls.collections).toEqual([]);
    expect(log2.info).toHaveBeenCalledWith("[newEventInboxDigest] run", expect.objectContaining({
      outcome: "skipped", reason: "too_early",
    }));
  });

  test("排程延遲到隔天 00:20：仍用 12-14 的 dayKey 與窗口、時間顯示 23:05、late true", async () => {
    const world = fakeDb({
      events: { e1: ev({ createdAt: new Ts(DAY_START + 9 * HOUR) }) },
      users: { [uidOf(0)]: user() },
    });
    const late = T_2305 + 75 * 60 * 1000;
    const log = await run(world, late, { event: { scheduleTime: new Date(T_2305).toISOString() } });
    const doc = world.inbox.get(`${uidOf(0)}/ned_${DAY_KEY}`);
    expect(doc).toBeTruthy();
    expect(doc.time).toBe("2026/12/14 23:05");
    expect(log.info).toHaveBeenCalledWith("[newEventInboxDigest] run", expect.objectContaining({ late: true }));
  });

  test("單人寫入失敗不影響別人；重跑可補齊", async () => {
    const failCreateFor = new Set([uidOf(1)]);
    const world = fakeDb({
      events: { e1: ev() },
      users: { [uidOf(0)]: user(), [uidOf(1)]: user() },
      failCreateFor,
    });
    const log1 = await run(world);
    expect(world.inbox.has(`${uidOf(0)}/ned_${DAY_KEY}`)).toBe(true);
    expect(world.inbox.has(`${uidOf(1)}/ned_${DAY_KEY}`)).toBe(false);
    expect(log1.info).toHaveBeenCalledWith("[newEventInboxDigest] run", expect.objectContaining({
      written: 1, failed: 1, outcome: "partial",
    }));
    failCreateFor.clear();
    const log2 = await run(world);
    expect(world.inbox.size).toBe(2);
    expect(log2.info).toHaveBeenCalledWith("[newEventInboxDigest] run", expect.objectContaining({
      written: 1, deduped: 1, outcome: "ok",
    }));
  });

  test("index.js 接線", () => {
    const loaded = loadFunctionsIndex({
      stubs: {
        "firebase-functions/v2/scheduler": {
          onSchedule: (options, handler) => Object.assign(handler, { __options: options }),
        },
      },
    });
    expect(loaded.exports.dispatchNewEventInboxDigest.__options).toEqual(digest.NEW_EVENT_INBOX_DIGEST_OPTIONS);
  });

  test("taipeiDayStartMs 與 isMailableUid", () => {
    expect(digest.taipeiDayStartMs(T_2305)).toBe(DAY_START);
    expect(digest.taipeiDayStartMs(DAY_START)).toBe(DAY_START);
    expect(digest.isMailableUid(".")).toBe(false);
    expect(digest.isMailableUid("..")).toBe(false);
    expect(digest.isMailableUid("a/b")).toBe(false);
    expect(digest.isMailableUid("")).toBe(false);
    expect(digest.isMailableUid(42)).toBe(false);
    expect(digest.isMailableUid(null)).toBe(false);
    expect(digest.isMailableUid(undefined)).toBe(false);
    expect(digest.isMailableUid("abc")).toBe(true);
  });

  test("log 不含 uid 與活動 id", async () => {
    const world = fakeDb({
      events: {
        evt_long_1: ev({ createdAt: new Ts(DAY_START + 9 * HOUR) }),
        evt_long_2: ev({
          createdAt: new Ts(DAY_START + 10 * HOUR),
          startTimestamp: new Ts(T_2305 + 2 * 24 * HOUR + HOUR),
        }),
      },
      users: { [uidOf(0)]: user(), [uidOf(1)]: user() },
    });
    const log = await run(world);
    const allLogs = [
      ...log.info.mock.calls, ...log.warn.mock.calls, ...log.error.mock.calls,
    ].map((args) => JSON.stringify(args));
    const text = allLogs.join("\n");
    expect(text).not.toContain(uidOf(0));
    expect(text).not.toContain(uidOf(1));
    expect(text).not.toContain("evt_long_1");
    expect(text).not.toContain("evt_long_2");
  });
});
