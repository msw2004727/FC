"use strict";

/**
 * 本檔是 3b 乙 D1 的一般使用者行為快照。
 * 快照先在 origin/main（e5b9777ee）產生並單獨 commit；
 * 之後修改 registerForEvent／cancelRegistration 時，快照必須一字不差。
 * 要改快照必須另開 commit，並寫明前後差異。
 * 第 9 情境在 3b 乙 D2 前於 b7b5dfd55 補上並單獨 commit（臨時取消記點路徑原本不在快照範圍）。
 */

const {
  FakeTimestamp,
  createFakeFirestore,
  loadFunctionsIndex,
} = require("./registration-callable-harness");

const U_SELF = `U${"1".repeat(32)}`;
const U_OTHER = `U${"2".repeat(32)}`;
const U_THIRD = `U${"3".repeat(32)}`;
const EVENT_ID = "ce_1800000000000_abc";
const EVENT_PATH = `events/${EVENT_ID}`;
const FUTURE_DATE = "2099/06/15 10:00~12:00";

let fn;
let harness;
let fake;

beforeAll(() => {
  const loaded = loadFunctionsIndex();
  fn = loaded.exports;
  harness = loaded.harness;
});

beforeEach(() => {
  harness.logs.length = 0;
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "info").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  fake = null;
  jest.restoreAllMocks();
});

function user(uid, extra = {}) {
  return {
    uid,
    lineUserId: uid,
    name: `name-${uid.slice(0, 4)}`,
    displayName: `user-${uid.slice(1, 3)}`,
    gender: "male",
    birthday: "1990-01-01",
    region: "taipei",
    role: "user",
    exp: 100,
    ...extra,
  };
}

function event(extra = {}) {
  const defined = Object.fromEntries(
    Object.entries(extra).filter(([, value]) => value !== undefined)
  );
  return {
    id: EVENT_ID,
    title: "D1 行為快照活動",
    date: FUTURE_DATE,
    location: "河濱球場",
    type: "play",
    status: "open",
    max: 10,
    current: 0,
    waitlist: 0,
    participants: [],
    waitlistNames: [],
    ...defined,
  };
}

function reg(docId, data) {
  return {
    id: `reg_${docId}`,
    eventId: EVENT_ID,
    participantType: "self",
    companionId: null,
    companionName: null,
    promotionOrder: 0,
    ...data,
  };
}

function setup(extraSeed = {}) {
  const seed = {
    [`users/${U_SELF}`]: user(U_SELF),
    [`users/${U_OTHER}`]: user(U_OTHER),
    [`users/${U_THIRD}`]: user(U_THIRD),
    ...extraSeed,
  };
  fake = createFakeFirestore(seed);
  harness.current = fake;
  harness.logs.length = 0;
  return seed;
}

function register(uid, data) {
  return fn.registerForEvent({ auth: { uid, token: {} }, data });
}

function cancel(uid, data) {
  return fn.cancelRegistration({ auth: { uid, token: {} }, data });
}

function selfPayload(uid, extra = {}) {
  return {
    eventId: EVENT_ID,
    participants: [{ userId: uid, userName: "self" }],
    ...extra,
  };
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null) return false;

  if (a instanceof FakeTimestamp && b instanceof FakeTimestamp) {
    return a._ms === b._ms;
  }
  if (a instanceof FakeTimestamp || b instanceof FakeTimestamp) return false;

  const aTag = Object.prototype.toString.call(a);
  const bTag = Object.prototype.toString.call(b);
  if (aTag === "[object Date]" || bTag === "[object Date]") {
    return aTag === bTag && a.getTime() === b.getTime();
  }

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    return a.every((item, index) => deepEqual(item, b[index]));
  }

  if (typeof a === "object" && typeof b === "object") {
    const aKeys = Object.keys(a).sort();
    const bKeys = Object.keys(b).sort();
    if (aKeys.length !== bKeys.length) return false;
    for (let i = 0; i < aKeys.length; i += 1) {
      if (aKeys[i] !== bKeys[i]) return false;
    }
    return aKeys.every((key) => deepEqual(a[key], b[key]));
  }

  return false;
}

function diffState(seed, currentFake) {
  const paths = new Set([...Object.keys(seed), ...currentFake.paths()]);
  const out = [];
  for (const path of [...paths].sort()) {
    const had = Object.prototype.hasOwnProperty.call(seed, path);
    const has = currentFake.has(path);
    if (!had && has) {
      out.push({ path, data: currentFake.get(path) });
    } else if (had && !has) {
      out.push({ path, deleted: true });
    } else if (had && has) {
      const before = seed[path];
      const after = currentFake.get(path);
      if (!deepEqual(before, after)) out.push({ path, data: after });
    }
  }
  return out;
}

function isFakeTimestampLike(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    (value instanceof FakeTimestamp ||
      (typeof value.toMillis === "function" && "_ms" in value))
  );
}

function isSentinelLike(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    "kind" in value &&
    value.constructor &&
    value.constructor.name === "Sentinel"
  );
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const ISO_GLOBAL_RE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;
const REG_ID_RE = /^reg_\d{10,}_[a-z0-9]{1,5}$/;
const REG_ID_GLOBAL_RE = /reg_\d{10,}_[a-z0-9]{1,5}/g;
const TIME_RE = /^\d{2}\/\d{2} \d{2}:\d{2}$/;
// PM 審後補：站內信 id、稽核日分桶、時分秒、網頁推播佇列雜湊 id 都隨執行時間變動
const MSG_ID_GLOBAL_RE = /msg_\d{10,}_[a-z0-9]{1,8}/g;
const TIME_KEY_RE = /^\d{2}:\d{2}:\d{2}$/;
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
// 前後不得緊貼英數字（避免吃到 U 開頭的假 uid）
const DAY_KEY_GLOBAL_RE = /(^|[^0-9A-Za-z])20\d{2}[01]\d[0-3]\d(?![0-9A-Za-z])/g;
const HEX32_GLOBAL_RE = /(^|[^0-9A-Za-z])[0-9a-f]{32}(?![0-9A-Za-z])/g;

function normalizeString(value) {
  if (ISO_RE.test(value)) return "<iso>";
  if (REG_ID_RE.test(value)) return "<regId>";
  if (TIME_RE.test(value)) return "<time>";
  if (TIME_KEY_RE.test(value)) return "<timeKey>";
  if (YMD_RE.test(value)) return "<ymd>";
  return value
    .replace(ISO_GLOBAL_RE, "<iso>")
    .replace(REG_ID_GLOBAL_RE, "<regId>")
    .replace(MSG_ID_GLOBAL_RE, "<msgId>")
    .replace(DAY_KEY_GLOBAL_RE, "$1<day>")
    .replace(HEX32_GLOBAL_RE, "$1<hex32>");
}

function normalize(value) {
  if (isFakeTimestampLike(value)) return "<ts>";
  if (Object.prototype.toString.call(value) === "[object Date]") return "<date>";

  if (typeof value === "string") return normalizeString(value);
  if (typeof value === "number") {
    return value >= 1e12 && value < 1e14 ? "<ms>" : value;
  }
  if (Array.isArray(value)) return value.map((item) => normalize(item));

  if (value !== null && typeof value === "object") {
    if (isSentinelLike(value)) return `<fv:${value.kind}>`;
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = normalize(value[key]);
    }
    return out;
  }

  return value;
}

function replaceExact(value, map) {
  if (isFakeTimestampLike(value)) return value;
  if (Object.prototype.toString.call(value) === "[object Date]") return value;
  if (isSentinelLike(value)) return value;

  if (typeof value === "string") {
    let out = value;
    for (const [from, to] of map) {
      out = out.split(from).join(to);
    }
    return out;
  }

  if (Array.isArray(value)) {
    return value.map((item) => replaceExact(item, map));
  }

  if (
    value !== null &&
    typeof value === "object" &&
    Object.prototype.toString.call(value) === "[object Object]"
  ) {
    const out = {};
    for (const key of Object.keys(value)) {
      out[key] = replaceExact(value[key], map);
    }
    return out;
  }

  return value;
}

function taipeiEventDate(ms, endHour = "23:59") {
  const d = new Date(ms + 8 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}~${endHour}`;
}

async function capture(call, seed) {
  let response;
  try {
    response = await call();
  } catch (error) {
    response = {
      error: {
        code: error && error.code,
        message: error && error.message,
        details: error && error.details,
      },
    };
  }

  // PM 審後補：diff 先正規化再依內容排序，避免同毫秒產生的亂數 id 讓順序漂移
  const diff = normalize(diffState(seed, fake))
    .map((entry) => ({ key: JSON.stringify(entry), entry }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map(({ entry }) => entry);
  const record = {
    response,
    reads: fake.state.readLog,
    writes: fake.state.writes,
    diff,
  };
  return { response, record };
}

describe("normalize 自身測試", () => {
  test("時間、日期與 epoch 毫秒", () => {
    expect(normalize(new FakeTimestamp(1700000000000))).toBe("<ts>");
    expect(normalize(new Date(0))).toBe("<date>");
    expect(normalize(1700000000000)).toBe("<ms>");
    expect(normalize("2026-01-01T00:00:00Z")).toBe("<iso>");
    expect(normalize("2026-01-01T00:00:00.123Z")).toBe("<iso>");
    expect(normalize("06/15 10:00")).toBe("<time>");
  });

  test("reg id 與路徑中片段", () => {
    expect(normalize("reg_1700000000000_ab")).toBe("<regId>");
    expect(
      normalize("events/ce_1800000000000_abc/registrations/reg_1700000000000_ab")
    ).toBe("events/ce_1800000000000_abc/registrations/<regId>");
    expect(normalize("前 reg_1700000000000_ab 後")).toBe("前 <regId> 後");
  });

  test("巢狀陣列與物件，字串內含 ISO 片段", () => {
    const input = {
      z: [new FakeTimestamp(1000), "2026-01-01T00:00:00Z"],
      a: { b: "at 2026-01-01T00:00:00Z ok", c: 1 },
    };
    expect(normalize(input)).toEqual({
      a: { b: "at <iso> ok", c: 1 },
      z: ["<ts>", "<iso>"],
    });
  });

  test("站內信 id、日分桶、時分秒、雜湊 id；假 uid 不受影響", () => {
    expect(normalize("users/U1/inbox/msg_1797251859639_3nao")).toBe("users/U1/inbox/<msgId>");
    expect(normalize("auditLogsByDay/20261214/auditEntries/auto00002")).toBe("auditLogsByDay/<day>/auditEntries/auto00002");
    expect(normalize("20261214")).toBe("<day>");
    expect(normalize("20:37:39")).toBe("<timeKey>");
    expect(normalize("2026-12-14")).toBe("<ymd>");
    expect(normalize("webPushQueue/3aa0ca56b976f00604804f4d89835696")).toBe("webPushQueue/<hex32>");
    expect(normalize(U_SELF)).toBe(U_SELF);
    expect(normalize(`users/${U_OTHER}`)).toBe(`users/${U_OTHER}`);
  });

  test("物件鍵排序輸出", () => {
    const result = normalize({ b: 1, a: 2, c: { z: 3, y: 4 } });
    expect(Object.keys(result)).toEqual(["a", "b", "c"]);
    expect(Object.keys(result.c)).toEqual(["y", "z"]);
  });
});

describe("一般使用者行為快照", () => {
  test("正取", async () => {
    const seed = setup({
      [EVENT_PATH]: event({ max: 10 }),
    });

    const { response, record } = await capture(
      () =>
        register(
          U_SELF,
          selfPayload(U_SELF, { requestId: "parity-01" })
        ),
      seed
    );

    expect(response.success).toBe(true);
    expect(response.registrations[0].status).toBe("confirmed");
    expect(response.confirmed).toBe(1);
    expect(normalize(record)).toMatchSnapshot();
  });

  test("候補", async () => {
    const seed = setup({
      [EVENT_PATH]: event({
        max: 1,
        current: 1,
        participants: ["other"],
      }),
      [`${EVENT_PATH}/registrations/r1`]: reg("r1", {
        userId: U_OTHER,
        userName: "other",
        status: "confirmed",
        registeredAt: new FakeTimestamp(1000),
      }),
      [`${EVENT_PATH}/activityRecords/ar1`]: {
        eventId: EVENT_ID,
        uid: U_OTHER,
        status: "registered",
      },
    });

    const { response, record } = await capture(
      () =>
        register(
          U_SELF,
          selfPayload(U_SELF, { requestId: "parity-02" })
        ),
      seed
    );

    expect(response.waitlisted).toBe(1);
    expect(response.registrations[0].status).toBe("waitlisted");
    expect(normalize(record)).toMatchSnapshot();
  });

  test("空洞遞補", async () => {
    const seed = setup({
      [EVENT_PATH]: event({
        max: 3,
        current: 1,
        waitlist: 1,
        participants: ["other"],
      }),
      [`${EVENT_PATH}/registrations/r_other`]: reg("r_other", {
        userId: U_OTHER,
        userName: "other",
        status: "confirmed",
        registeredAt: new FakeTimestamp(1000),
      }),
      [`${EVENT_PATH}/registrations/r_third`]: reg("r_third", {
        userId: U_THIRD,
        userName: "third",
        status: "waitlisted",
        registeredAt: new FakeTimestamp(2000),
      }),
      [`${EVENT_PATH}/activityRecords/ar_third`]: {
        eventId: EVENT_ID,
        uid: U_THIRD,
        status: "waitlisted",
      },
    });

    const { response, record } = await capture(
      () =>
        register(
          U_SELF,
          selfPayload(U_SELF, { requestId: "parity-03" })
        ),
      seed
    );

    expect(response.registrations[0].status).toBe("confirmed");
    expect(fake.get(`${EVENT_PATH}/registrations/r_third`).status).toBe(
      "confirmed"
    );
    expect(normalize(record)).toMatchSnapshot();
  });

  test("同行者", async () => {
    const seed = setup({
      [EVENT_PATH]: event({ max: 10 }),
    });

    const { response, record } = await capture(
      () =>
        register(U_SELF, {
          eventId: EVENT_ID,
          participants: [
            { userId: U_SELF, userName: "self" },
            {
              userId: U_SELF,
              userName: "c",
              companionId: "cmp1",
              companionName: "kid",
            },
          ],
          requestId: "parity-04",
        }),
      seed
    );

    expect(response.registrations).toHaveLength(2);
    expect(
      response.registrations.some(
        (item) => item.participantType === "companion"
      )
    ).toBe(true);
    expect(response.confirmed).toBe(2);
    expect(normalize(record)).toMatchSnapshot();
  });

  test("早鳥", async () => {
    const seed = setup({
      [EVENT_PATH]: event({
        regOpenTime: new FakeTimestamp(
          Date.now() + 3 * 24 * 3600 * 1000
        ),
        earlyBirdEnabled: true,
        earlyBirdCost: 20,
        status: "upcoming",
      }),
      [`users/${U_SELF}`]: user(U_SELF, { exp: 100 }),
    });

    const { response, record } = await capture(
      () =>
        register(
          U_SELF,
          selfPayload(U_SELF, {
            requestId: "parity-05",
            earlyBirdAccepted: true,
            earlyBirdExpectedCost: 20,
          })
        ),
      seed
    );

    expect(response.earlyBirdCharged).toBe(true);
    expect(fake.get(`users/${U_SELF}`).exp).toBe(80);
    expect(normalize(record)).toMatchSnapshot();
  });

  test("俱樂部限定", async () => {
    const seed = setup({
      [EVENT_PATH]: event({
        teamOnly: true,
        creatorTeamIds: ["team-a"],
      }),
      [`users/${U_SELF}`]: user(U_SELF, { teamIds: ["team-a"] }),
    });

    const { response, record } = await capture(
      () =>
        register(
          U_SELF,
          selfPayload(U_SELF, { requestId: "parity-06" })
        ),
      seed
    );

    expect(response.success).toBe(true);
    expect(response.registrations[0].status).toBe("confirmed");
    expect(normalize(record)).toMatchSnapshot();
  });

  test("取消正取帶遞補", async () => {
    const seed = setup({
      [EVENT_PATH]: event({
        max: 1,
        current: 1,
        waitlist: 1,
        participants: ["self"],
      }),
      [`${EVENT_PATH}/registrations/r1`]: reg("r1", {
        userId: U_SELF,
        userName: "self",
        status: "confirmed",
        registeredAt: new FakeTimestamp(1000),
      }),
      [`${EVENT_PATH}/registrations/r2`]: reg("r2", {
        userId: U_OTHER,
        userName: "other",
        status: "waitlisted",
        registeredAt: new FakeTimestamp(2000),
      }),
      [`${EVENT_PATH}/activityRecords/ar1`]: {
        eventId: EVENT_ID,
        uid: U_SELF,
        status: "registered",
      },
      [`${EVENT_PATH}/activityRecords/ar2`]: {
        eventId: EVENT_ID,
        uid: U_OTHER,
        status: "waitlisted",
      },
    });

    const { response, record } = await capture(
      () =>
        cancel(U_SELF, {
          eventId: EVENT_ID,
          registrationIds: ["r1"],
          reason: "user_cancel",
          requestId: "parity-07",
        }),
      seed
    );

    expect(response.promoted.map((item) => item.docId)).toContain("r2");
    expect(fake.get(`${EVENT_PATH}/registrations/r2`).status).toBe(
      "confirmed"
    );
    expect(normalize(record)).toMatchSnapshot();
  });

  test("取消候補", async () => {
    const seed = setup({
      [EVENT_PATH]: event({
        max: 1,
        current: 1,
        waitlist: 1,
        participants: ["other"],
      }),
      [`${EVENT_PATH}/registrations/r1`]: reg("r1", {
        userId: U_OTHER,
        userName: "other",
        status: "confirmed",
        registeredAt: new FakeTimestamp(1000),
      }),
      [`${EVENT_PATH}/registrations/r2`]: reg("r2", {
        userId: U_SELF,
        userName: "self",
        status: "waitlisted",
        registeredAt: new FakeTimestamp(2000),
      }),
      [`${EVENT_PATH}/activityRecords/ar1`]: {
        eventId: EVENT_ID,
        uid: U_OTHER,
        status: "registered",
      },
      [`${EVENT_PATH}/activityRecords/ar2`]: {
        eventId: EVENT_ID,
        uid: U_SELF,
        status: "waitlisted",
      },
    });

    const { response, record } = await capture(
      () =>
        cancel(U_SELF, {
          eventId: EVENT_ID,
          registrationIds: ["r2"],
          reason: "user_cancel",
          requestId: "parity-08",
        }),
      seed
    );

    expect(response.cancelled.map((item) => item.docId)).toContain("r2");
    expect(fake.get(`${EVENT_PATH}/registrations/r2`).status).toBe(
      "cancelled"
    );
    expect(normalize(record)).toMatchSnapshot();
  });

  test("取消臨時取消記點", async () => {
    const startMs = Date.now() + 90 * 60 * 1000;
    const EVENT_DATE = taipeiEventDate(startMs, "23:59");

    const seed = setup({
      [EVENT_PATH]: event({
        max: 10,
        current: 1,
        participants: ["self"],
        date: EVENT_DATE,
      }),
      [`${EVENT_PATH}/registrations/r1`]: reg("r1", {
        userId: U_SELF,
        userName: "self",
        status: "confirmed",
        registeredAt: new FakeTimestamp(1000),
      }),
      [`${EVENT_PATH}/activityRecords/ar1`]: {
        eventId: EVENT_ID,
        uid: U_SELF,
        status: "registered",
      },
    });

    const { response, record } = await capture(
      () =>
        cancel(U_SELF, {
          eventId: EVENT_ID,
          registrationIds: ["r1"],
          reason: "user_cancel",
          requestId: "parity-09",
        }),
      seed
    );

    expect(response.lateCancelMarked).toBe(true);
    expect(fake.get(`${EVENT_PATH}/registrations/r1`).status).toBe(
      "cancelled"
    );
    expect(fake.get(`${EVENT_PATH}/registrations/r1`).lateCancel).toBe(true);

    const md = EVENT_DATE.slice(5, 10);
    expect(
      replaceExact(normalize(record), [
        [EVENT_DATE, "<eventDate>"],
        [EVENT_DATE.slice(0, 16), "<eventStart>"],
        [md, "<eventMD>"],
      ])
    ).toMatchSnapshot();
  });
});
