"use strict";

/**
 * 推播展開行為快照：重構前後比對用，基準檔 tests/unit/fixtures/new-event-notify-snapshot.json。
 * 本檔只記錄可觀察結果，供同一支測試在重構前後穩定比對。
 */

const fs = require("fs");
const path = require("path");

const config = require("../../functions/web-push-config");
const core = require("../../functions/new-event-notify-core");
const notify = require("../../functions/new-event-notify");
const {
  createFakeFirestore,
  FakeTimestamp,
  FieldValue,
} = require("./registration-callable-harness");

const T0 = Date.UTC(2026, 10, 27, 4, 0); // 台北 2026-11-27（五）12:00
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const QUIET_NOW = Date.UTC(2026, 10, 27, 15, 30); // 台北 2026-11-27（五）23:30

const SETTINGS = { ...config, WEB_PUSH_VAPID_KEY_ID: "k".repeat(16) };

const HOST = "U" + "h".repeat(32);
const U1 = "U" + "1".repeat(32);
const U2 = "U" + "2".repeat(32);
const U3 = "U" + "3".repeat(32);
const U4 = "U" + "4".repeat(32);
const U5 = "U" + "5".repeat(32);
const U6 = "U" + "6".repeat(32);
const U7 = "U" + "7".repeat(32);
const U8 = "U" + "8".repeat(32);
const U9 = "U" + "9".repeat(32);

function uxUid(n) {
  return "U" + "x".repeat(29) + String(n).padStart(3, "0");
}

const LABEL = new Map();
LABEL.set(HOST, "HOST");
LABEL.set(U1, "U1");
LABEL.set(U2, "U2");
LABEL.set(U3, "U3");
LABEL.set(U4, "U4");
LABEL.set(U5, "U5");
LABEL.set(U6, "U6");
LABEL.set(U7, "U7");
LABEL.set(U8, "U8");
LABEL.set(U9, "U9");
for (let n = 1; n <= 35; n += 1) {
  LABEL.set(uxUid(n), "UX" + String(n).padStart(3, "0"));
}

function label(uid) {
  if (LABEL.has(uid)) return LABEL.get(uid);
  return "?" + String(uid).length;
}

const control = { sendEnabled: true, newEventEnabled: true };

function ev(extra = {}) {
  return {
    creatorUid: HOST,
    sportTag: "football",
    status: "open",
    privateEvent: false,
    teamOnly: false,
    type: "play",
    regionEnabled: true,
    region: "北部",
    cities: ["台北市"],
    startTimestamp: new FakeTimestamp(T0 + 2 * DAY),
    title: "種子活動標題-不可外洩",
    ...extra,
  };
}

function pending(ageMs = 11 * MIN, nowMs = T0) {
  return {
    createdAt: new FakeTimestamp(nowMs - ageMs),
    expireAt: new Date(nowMs + DAY),
  };
}

function user(extra = {}) {
  return {
    favSports: ["football"],
    region: "台北市",
    ...extra,
  };
}

function sub(uid, n) {
  return {
    uid,
    vapidKeyId: SETTINGS.WEB_PUSH_VAPID_KEY_ID,
    endpoint: "https://fcm.googleapis.com/fcm/send/seed-endpoint-" + n,
  };
}

function put(seed, p, data) {
  seed[p] = data;
  return seed;
}

function withControl(seed, extra = control) {
  seed["webPushControl/sender"] = { ...extra };
  return seed;
}

function withEvent(seed, id, extra = {}) {
  return put(seed, `events/${id}`, ev(extra));
}

function withPending(seed, id, ageMs = 11 * MIN, nowMs = T0) {
  return put(seed, `newEventPending/${id}`, {
    eventId: id,
    ...pending(ageMs, nowMs),
  });
}

function withUser(seed, uid, extra = {}) {
  return put(seed, `users/${uid}`, user(extra));
}

function withSub(seed, uid, n) {
  return put(seed, `webPushSubscriptions/s${n}`, sub(uid, n));
}

function recordingDb(fake) {
  const inQueries = [];
  const db = {
    ...fake.db,
    collection: (name) => {
      const col = fake.db.collection(name);
      if (name !== SETTINGS.WEB_PUSH_COLLECTIONS.subscriptions) return col;
      return {
        ...col,
        where: (field, op, value) => {
          if (field === "uid" && op === "in") inQueries.push(value.map(label));
          return col.where(field, op, value);
        },
      };
    },
  };
  return { db, inQueries };
}

function compareStrings(a, b) {
  const x = String(a);
  const y = String(b);
  if (x < y) return -1;
  if (x > y) return 1;
  return 0;
}

function capture(fake, inQueries, logs) {
  const queuedIds = fake.list(config.WEB_PUSH_COLLECTIONS.queue);
  const queued = queuedIds
    .map((id) => fake.get(`${config.WEB_PUSH_COLLECTIONS.queue}/${id}`))
    .filter(Boolean)
    .map((d) => ({
      recipient: label(d.recipientUid),
      title: d.title,
      body: d.body,
      url: d.url,
      source: d.source,
      kind: d.kind,
      status: d.status,
    }))
    .sort((a, b) => compareStrings(a.recipient, b.recipient) || compareStrings(a.url, b.url));

  const markerIds = fake.list(core.SPORT_NEW_EVENT_DAILY_COLLECTION);
  const markers = markerIds
    .map((id) => fake.get(`${core.SPORT_NEW_EVENT_DAILY_COLLECTION}/${id}`))
    .filter(Boolean)
    .map((d) => ({
      sportTag: d.sportTag,
      city: d.city,
      date: d.date,
    }))
    .sort((a, b) => compareStrings(a.sportTag, b.sportTag) || compareStrings(a.city, b.city));

  const dailyIds = fake
    .list(config.WEB_PUSH_COLLECTIONS.daily)
    .filter((id) => id.startsWith(core.CREATOR_COUNTER_PREFIX))
    .sort();
  const creatorCounters = dailyIds.map((id) => {
    const data = fake.get(`${config.WEB_PUSH_COLLECTIONS.daily}/${id}`);
    const raw = data ? data.count : null;
    const count = raw === undefined ? null : JSON.parse(JSON.stringify(raw));
    return { count };
  });

  const pendingLeft = [...fake.list(core.NEW_EVENT_PENDING_COLLECTION)].sort();

  const runLogEntry = logs.find((item) => item.tag === "[newEventDispatch] run");
  let runLog = null;
  if (runLogEntry) {
    runLog = { ...runLogEntry.fields };
    delete runLog.durationMs;
  }

  const expanded = logs
    .filter((item) => item.tag === "[newEventDispatch] expanded")
    .map((item) => ({ level: item.level, ...item.fields }));

  const errors = logs
    .filter((item) => item.tag === "[newEventDispatch] error")
    .map((item) => ({ ...item.fields }));

  return {
    candidatesChecked: inQueries.map((ids) => [...ids]),
    queued,
    markers,
    creatorCounters,
    pendingLeft,
    runLog,
    expanded,
    errors,
  };
}

async function runScenario(seed, { nowMs = T0 } = {}) {
  const fake = createFakeFirestore(seed);
  const { db, inQueries } = recordingDb(fake);
  const logs = [];
  const logger = {
    info: (tag, fields) => logs.push({ level: "info", tag, fields: fields || {} }),
    warn: (tag, fields) => logs.push({ level: "warn", tag, fields: fields || {} }),
    error: (tag, fields) => logs.push({ level: "error", tag, fields: fields || {} }),
  };
  const handler = notify.createDispatchNewEventNoticesHandler({
    db,
    FieldValue,
    logger,
    now: () => nowMs,
    settings: SETTINGS,
  });
  await handler({});
  return capture(fake, inQueries, logs);
}

const FIXTURE = path.join(__dirname, "fixtures", "new-event-notify-snapshot.json");

const SCENARIOS = {
  S01_basic_filters: {
    seed: () => {
      const seed = withControl({});
      withEvent(seed, "ce_1");
      withPending(seed, "ce_1");
      withUser(seed, HOST);
      withUser(seed, U1);
      withUser(seed, U2);
      withUser(seed, U3, { newEventNotify: false });
      withUser(seed, U4, { region: "高雄市" });
      withUser(seed, U5, { region: "火星" });
      withUser(seed, U6, { region: "臺北市" });
      withUser(seed, U7, { favSports: ["badminton"] });
      withSub(seed, HOST, 1);
      withSub(seed, U1, 2);
      withSub(seed, U3, 3);
      withSub(seed, U4, 4);
      withSub(seed, U5, 5);
      withSub(seed, U6, 6);
      withSub(seed, U7, 7);
      return seed;
    },
  },
  S02_same_sport_city_marker: {
    seed: () => {
      const seed = withControl({});
      withEvent(seed, "ce_1");
      withEvent(seed, "ce_2", { startTimestamp: new FakeTimestamp(T0 + 3 * DAY) });
      withPending(seed, "ce_1");
      withPending(seed, "ce_2");
      withUser(seed, U1);
      withUser(seed, U2);
      withSub(seed, U1, 1);
      withSub(seed, U2, 2);
      return seed;
    },
  },
  S03_creator_limit: {
    seed: () => {
      const seed = withControl({});
      withEvent(seed, "ce_1");
      withPending(seed, "ce_1");
      put(
        seed,
        `${config.WEB_PUSH_COLLECTIONS.daily}/${core.creatorCounterIdOf({ dayKey: "20261127", uid: HOST })}`,
        { count: 2 }
      );
      withUser(seed, U1);
      withSub(seed, U1, 1);
      return seed;
    },
  },
  S04_ineligible: {
    seed: () => {
      const seed = withControl({});
      withEvent(seed, "ce_p", { privateEvent: true });
      withEvent(seed, "ce_t", { teamOnly: true });
      withEvent(seed, "ce_x", { type: "external" });
      withEvent(seed, "ce_s", { startTimestamp: new FakeTimestamp(T0 - HOUR) });
      withEvent(seed, "ce_c", { status: "cancelled" });
      withEvent(seed, "ce_ok");
      withPending(seed, "ce_p");
      withPending(seed, "ce_t");
      withPending(seed, "ce_x");
      withPending(seed, "ce_s");
      withPending(seed, "ce_c");
      withPending(seed, "ce_ok");
      withUser(seed, U1);
      withSub(seed, U1, 1);
      return seed;
    },
  },
  S05_partial_markers: {
    seed: () => {
      const seed = withControl({});
      withEvent(seed, "ce_1", { cities: ["台北市", "新北市"] });
      withPending(seed, "ce_1");
      put(
        seed,
        `${core.SPORT_NEW_EVENT_DAILY_COLLECTION}/${core.dailyMarkerIdOf({
          dayKey: "20261127",
          sportTag: "football",
          city: "台北市",
        })}`,
        { date: "20261127", sportTag: "football", city: "台北市" }
      );
      withUser(seed, U1);
      withUser(seed, U2, { region: "新北市" });
      withSub(seed, U1, 1);
      withSub(seed, U2, 2);
      return seed;
    },
  },
  S06_quiet: {
    seed: () => {
      const seed = withControl({});
      withEvent(seed, "ce_1", { startTimestamp: new FakeTimestamp(QUIET_NOW + 2 * DAY) });
      withPending(seed, "ce_1", 11 * MIN, QUIET_NOW);
      withUser(seed, U1);
      withSub(seed, U1, 1);
      return seed;
    },
    nowMs: QUIET_NOW,
  },
  S07_disabled: {
    seed: () => {
      const seed = withControl({}, { sendEnabled: true, newEventEnabled: false });
      withEvent(seed, "ce_1");
      withPending(seed, "ce_1");
      withUser(seed, U1);
      withSub(seed, U1, 1);
      return seed;
    },
  },
  S08_block_hit: {
    seed: () => {
      const seed = withControl({});
      withEvent(seed, "ce_1", { blockedUids: [U1, U2] });
      withPending(seed, "ce_1");
      withUser(seed, U1);
      withUser(seed, U2);
      withUser(seed, U3);
      withSub(seed, U1, 1);
      withSub(seed, U3, 2);
      return seed;
    },
  },
  S09_block_with_registration: {
    seed: () => {
      const seed = withControl({});
      withEvent(seed, "ce_1", { blockedUids: [U1] });
      withPending(seed, "ce_1");
      withUser(seed, U1);
      withUser(seed, U3);
      withSub(seed, U1, 1);
      withSub(seed, U3, 2);
      put(seed, "events/ce_1/registrations/r1", { userId: U1, status: "cancelled" });
      return seed;
    },
  },
  S10_block_no_overlap: {
    seed: () => {
      const seed = withControl({});
      withEvent(seed, "ce_1", { blockedUids: [U4] });
      withPending(seed, "ce_1");
      withUser(seed, U1);
      withUser(seed, U4, { region: "高雄市" });
      withSub(seed, U1, 1);
      withSub(seed, U4, 2);
      return seed;
    },
  },
  S11_chunking_35: {
    seed: () => {
      const seed = withControl({});
      withEvent(seed, "ce_1");
      withPending(seed, "ce_1");
      for (let n = 1; n <= 35; n += 1) {
        const uid = uxUid(n);
        withUser(seed, uid);
        withSub(seed, uid, 100 + n);
      }
      return seed;
    },
  },
  S12_region_all: {
    seed: () => {
      const seed = withControl({});
      withEvent(seed, "ce_1", { regionEnabled: false });
      withPending(seed, "ce_1");
      withUser(seed, U1);
      withUser(seed, U4, { region: "高雄市" });
      withSub(seed, U1, 1);
      withSub(seed, U4, 2);
      return seed;
    },
  },
  S13_dedupe_existing_queue: {
    seed: () => {
      const seed = withControl({});
      withEvent(seed, "ce_1");
      withPending(seed, "ce_1");
      withUser(seed, U1);
      withUser(seed, U2);
      withSub(seed, U1, 1);
      withSub(seed, U2, 2);
      put(
        seed,
        `${config.WEB_PUSH_COLLECTIONS.queue}/${core.queueIdOf({
          dayKey: "20261127",
          sportTag: "football",
          uid: U1,
        })}`,
        {
          schema: 1,
          source: config.WEB_PUSH_NEW_EVENT_SOURCE,
          kind: config.WEB_PUSH_NEW_EVENT_KIND,
          recipientUid: U1,
          title: "t",
          body: "b",
          url: "/events/x",
          status: "sent",
        }
      );
      return seed;
    },
  },
  S14_two_sports: {
    seed: () => {
      const seed = withControl({});
      withEvent(seed, "ce_f");
      withEvent(seed, "ce_b", { sportTag: "badminton" });
      withPending(seed, "ce_f");
      withPending(seed, "ce_b");
      withUser(seed, U1, { favSports: ["football", "badminton"] });
      withUser(seed, U2, { favSports: ["badminton"] });
      withSub(seed, U1, 1);
      withSub(seed, U2, 2);
      return seed;
    },
  },
};

const WRITE = process.env.NED_SNAPSHOT_WRITE === "1";

if (WRITE) {
  test("產生快照基準檔", async () => {
    const result = {};
    for (const name of Object.keys(SCENARIOS)) {
      const scenario = SCENARIOS[name];
      const options = scenario.nowMs === undefined ? {} : { nowMs: scenario.nowMs };
      result[name] = await runScenario(scenario.seed(), options);
    }
    fs.mkdirSync(path.dirname(FIXTURE), { recursive: true });
    fs.writeFileSync(FIXTURE, JSON.stringify(result, null, 2) + "\n", "utf8");
    expect(Object.keys(result).length).toBeGreaterThanOrEqual(8);
  });
}

const t = WRITE ? test.skip : test;
const baseline = WRITE ? null : JSON.parse(fs.readFileSync(FIXTURE, "utf8"));

// 收件人與活動可見性一致之後，只有「blockedUids 命中且無任何報名紀錄」的情境與基準不同；差異逐項寫在這裡，
// 基準檔本身不改（S09 有報名紀錄、S10 無交集，必須仍與基準逐字相同）。
const EXPECTED_CHANGES = {
  S08_block_hit: (base) => {
    const next = JSON.parse(JSON.stringify(base));
    next.candidatesChecked = [["U3"]];
    next.queued = base.queued.filter((item) => item.recipient === "U3");
    next.runLog.queued = 1;
    next.expanded = [{ ...base.expanded[0], candidates: 1, recipients: 1, queued: 1 }];
    return next;
  },
};

t.each(Object.keys(SCENARIOS))("快照一致：%s", async (name) => {
  const scenario = SCENARIOS[name];
  const options = scenario.nowMs === undefined ? {} : { nowMs: scenario.nowMs };
  const actual = await runScenario(scenario.seed(), options);
  const expected = EXPECTED_CHANGES[name] ? EXPECTED_CHANGES[name](baseline[name]) : baseline[name];
  expect(actual).toEqual(expected);
});

t("與基準不同的情境只有 S08_block_hit", () => {
  expect(Object.keys(EXPECTED_CHANGES)).toEqual(["S08_block_hit"]);
});

t("基準檔情境鍵集合一致", () => {
  expect(Object.keys(baseline).sort()).toEqual(Object.keys(SCENARIOS).sort());
});
