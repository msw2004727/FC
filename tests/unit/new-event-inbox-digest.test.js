"use strict";

/**
 * 每日新活動的站內信合併通知（站長 2026-12-14）。
 * 假 Firestore 只做本模組用到的：webPushQueue 的 createdAt 範圍查詢（orderBy＋limit＋startAfter 分頁）、
 * users/{uid}/inbox/{id}.create()（同 id 第二次丟 ALREADY_EXISTS）。
 */

const config = require("../../functions/web-push-config");
const core = require("../../functions/new-event-notify-core");
const digest = require("../../functions/new-event-inbox-digest");

const T_2305 = Date.UTC(2026, 11, 14, 15, 5); // 台北 2026-12-14 23:05
const DAY_START = Date.UTC(2026, 11, 13, 16, 0); // 台北 2026-12-14 00:00
const DAY_KEY = "20261214";
const HOUR = 60 * 60 * 1000;

class Ts {
  constructor(ms) { this.ms = ms; }
  toMillis() { return this.ms; }
}

function fakeDb({ queue = [], failQueueReadAt = -1, failCreateFor = new Set() } = {}) {
  const inbox = new Map();
  const reads = { pages: 0 };
  function queueQuery(state) {
    return {
      where(field, op, value) {
        expect(field).toBe("createdAt");
        const ms = value instanceof Date ? value.getTime() : value;
        return queueQuery({ ...state, [op]: ms });
      },
      orderBy(field, dir) {
        expect(field).toBe("createdAt");
        expect(dir).toBe("asc");
        return queueQuery(state);
      },
      limit(n) { return queueQuery({ ...state, limit: n }); },
      startAfter(doc) { return queueQuery({ ...state, after: doc }); },
      async get() {
        if (reads.pages === failQueueReadAt) {
          reads.pages += 1;
          throw Object.assign(new Error("boom"), { code: 14 });
        }
        reads.pages += 1;
        let rows = queue
          .map((d, i) => ({ id: `q${i}`, d }))
          .filter(({ d }) => d.createdAt.ms >= state[">="] && d.createdAt.ms < state["<"])
          .sort((a, b) => a.d.createdAt.ms - b.d.createdAt.ms || a.id.localeCompare(b.id));
        if (state.after) {
          const idx = rows.findIndex((r) => r.id === state.after.id);
          rows = rows.slice(idx + 1);
        }
        rows = rows.slice(0, state.limit);
        return { docs: rows.map(({ id, d }) => ({ id, data: () => d })) };
      },
    };
  }
  const db = {
    collection(name) {
      if (name === config.WEB_PUSH_COLLECTIONS.queue) return queueQuery({});
      expect(name).toBe("users");
      return {
        doc: (uid) => ({
          collection: (sub) => {
            expect(sub).toBe("inbox");
            return {
              doc: (id) => ({
                async create(data) {
                  if (failCreateFor.has(uid)) throw Object.assign(new Error("denied"), { code: 7 });
                  const key = `${uid}/${id}`;
                  if (inbox.has(key)) throw Object.assign(new Error("exists"), { code: 6 });
                  inbox.set(key, data);
                },
              }),
            };
          },
        }),
      };
    },
  };
  return { db, inbox, reads };
}

function newEventQ(uid, sportTag, atMs, extra = {}) {
  const notice = core.buildNewEventNotice({ sportTag, startMs: Date.UTC(2026, 11, 16, 11, 0), eventId: `ev_${sportTag}` });
  return {
    schema: 1,
    source: config.WEB_PUSH_NEW_EVENT_SOURCE,
    kind: config.WEB_PUSH_NEW_EVENT_KIND,
    recipientUid: uid,
    title: notice.title,
    body: notice.body,
    url: notice.url,
    status: "sent",
    createdAt: new Ts(atMs),
    ...extra,
  };
}

function logger() {
  return { info: jest.fn(), error: jest.fn(), warn: jest.fn() };
}

const FieldValue = { serverTimestamp: () => "SERVER_TS" };

async function run(world, nowMs = T_2305) {
  const log = logger();
  const handler = digest.createNewEventInboxDigestHandler({ db: world.db, FieldValue, logger: log, now: () => nowMs });
  await handler({});
  return log;
}

describe("new-event-inbox-digest", () => {
  test("排程：每晚 23:05 台北、asia-east1、不重試、最多一個實例", () => {
    expect(digest.NEW_EVENT_INBOX_DIGEST_OPTIONS).toMatchObject({
      region: "asia-east1", schedule: "5 23 * * *", timeZone: "Asia/Taipei", maxInstances: 1, retryCount: 0,
    });
    // 新活動展開在 23:00 進入靜音時段後就停，23:05 已涵蓋當天全部。
    expect(core.QUIET_START_HOUR).toBe(23);
  });

  test("一行文字與推播文字（buildNewEventNotice）對得上：拿掉「有新活動囉！」與「，點開看看」", () => {
    const n = core.buildNewEventNotice({ sportTag: "football", startMs: Date.UTC(2026, 11, 16, 11, 0), eventId: "e1" });
    const line = digest.digestLineOf(n.title, n.body);
    expect(line.startsWith("・")).toBe(true);
    expect(line).not.toContain("有新活動囉！");
    expect(line).not.toContain("點開看看");
    expect(digest.digestLineOf("別的標題", "別的內容")).toBe("・別的標題　別的內容");
  });

  test("依收件人合併成一封 ned_{dayKey}；只算當天的 newEvent 佇列，報名類與昨天的不算；推播失敗的也算", async () => {
    const U1 = "U" + "1".repeat(32);
    const U2 = "U" + "2".repeat(32);
    const world = fakeDb({
      queue: [
        newEventQ(U1, "football", DAY_START + 9 * HOUR),
        newEventQ(U1, "badminton", DAY_START + 12 * HOUR, { status: "failed" }),
        newEventQ(U2, "football", DAY_START + 9 * HOUR, { status: "skipped" }),
        { source: "registration", kind: "signup", recipientUid: U2, title: "報名成功", body: "x", createdAt: new Ts(DAY_START + 10 * HOUR) },
        newEventQ(U2, "basketball", DAY_START - HOUR), // 昨天
      ],
    });
    const log = await run(world);
    expect([...world.inbox.keys()].sort()).toEqual([`${U1}/ned_${DAY_KEY}`, `${U2}/ned_${DAY_KEY}`]);
    const d1 = world.inbox.get(`${U1}/ned_${DAY_KEY}`);
    expect(d1).toMatchObject({
      id: `ned_${DAY_KEY}`, title: digest.DIGEST_TITLE, type: "activity", typeName: "活動",
      read: false, senderName: "系統", createdAt: "SERVER_TS",
    });
    const lines = d1.body.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("足球");
    expect(lines[1]).toContain("羽球");
    expect(lines[2]).toBe(digest.DIGEST_FOOTER);
    const d2 = world.inbox.get(`${U2}/ned_${DAY_KEY}`);
    expect(d2.body.split("\n")).toHaveLength(2);
    expect(d2.body).not.toContain("籃球");
    expect(d2.body).not.toContain("報名成功");
    expect(log.info).toHaveBeenCalledWith("[newEventInboxDigest] run", expect.objectContaining({
      outcome: "ok", queueRead: 4, matched: 3, recipients: 2, written: 2, deduped: 0, failed: 0,
    }));
  });

  test("同一天重跑：撞號只計 deduped，不寄第二封", async () => {
    const U1 = "U" + "1".repeat(32);
    const world = fakeDb({ queue: [newEventQ(U1, "football", DAY_START + 9 * HOUR)] });
    await run(world);
    const log = await run(world);
    expect(world.inbox.size).toBe(1);
    expect(log.info).toHaveBeenCalledWith("[newEventInboxDigest] run", expect.objectContaining({ written: 0, deduped: 1 }));
  });

  test("當天沒有新活動推播：不寫任何站內信", async () => {
    const world = fakeDb({ queue: [] });
    const log = await run(world);
    expect(world.inbox.size).toBe(0);
    expect(log.info).toHaveBeenCalledWith("[newEventInboxDigest] run", expect.objectContaining({ outcome: "ok", reason: "empty" }));
  });

  test("超過一頁會分頁讀完；超過 10 則只列 10 則加「還有 N 項」", async () => {
    const U1 = "U" + "1".repeat(32);
    const queue = [];
    for (let i = 0; i < digest.PAGE_SIZE + 3; i += 1) {
      queue.push(newEventQ(i < 12 ? U1 : `U${String(i).padStart(32, "0")}`, "football", DAY_START + 9 * HOUR + i * 1000));
    }
    const world = fakeDb({ queue });
    await run(world);
    expect(world.reads.pages).toBe(2);
    const body = world.inbox.get(`${U1}/ned_${DAY_KEY}`).body.split("\n");
    expect(body).toHaveLength(digest.MAX_ITEMS_PER_DIGEST + 2);
    expect(body[digest.MAX_ITEMS_PER_DIGEST]).toBe("還有 2 項");
  });

  test("讀佇列失敗：已讀到的照寄、記 error；單人寫入失敗不影響別人", async () => {
    const U1 = "U" + "1".repeat(32);
    const U2 = "U" + "2".repeat(32);
    const queue = [];
    for (let i = 0; i < digest.PAGE_SIZE; i += 1) queue.push(newEventQ(i % 2 ? U1 : U2, "football", DAY_START + 9 * HOUR + i));
    const world = fakeDb({ queue, failQueueReadAt: 1, failCreateFor: new Set([U2]) });
    const log = await run(world);
    expect([...world.inbox.keys()]).toEqual([`${U1}/ned_${DAY_KEY}`]);
    expect(log.error).toHaveBeenCalledWith("[newEventInboxDigest] error", { stage: "queue_read", code: "14" });
    expect(log.info).toHaveBeenCalledWith("[newEventInboxDigest] run", expect.objectContaining({
      outcome: "partial", reason: "truncated", written: 1, failed: 1,
    }));
  });

  test("taipeiDayStartMs：台北當天 00:00", () => {
    expect(digest.taipeiDayStartMs(T_2305)).toBe(DAY_START);
    expect(digest.taipeiDayStartMs(DAY_START)).toBe(DAY_START);
  });
});
