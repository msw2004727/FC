"use strict";

// 已有人數與名額同筆調整：Functions＋Firestore＋Auth 模擬器整合測試，全部經 HTTP 呼叫真 Callable。
// 執行（隔離：demo- 專案、自訂埠、空的 CLOUDSDK_CONFIG、不存在的 GOOGLE_APPLICATION_CREDENTIALS）：
//   node scripts/emu-isolated.js --only functions,firestore,auth --project demo-capacity-preset \
//     --tag capacity-preset --port-base 18790 --secret --race-log <紀錄檔> \
//     --cmd "npx jest --runInBand --ci tests/emulator-functions/event-capacity-preset.test.js"
// 併發三種、新舊兩種請求形狀各跑 CAPACITY_EMU_REPEAT 次（預設 12）；每次一行寫入 --race-log。

const path = require("path");
const { setup, teardown, uid, signIn, call, appendRaceLog } = require("./moderation-emu-helpers");

const FUNCTIONS_DIR = path.resolve(__dirname, "..", "..", "functions");
const { Timestamp } = require(require.resolve("firebase-admin/firestore", { paths: [FUNCTIONS_DIR] }));

const REPEAT = Number(process.env.CAPACITY_EMU_REPEAT || 12);
const HOST = uid(0x71, 1);
const DELEGATE = uid(0x71, 2);
const OUTSIDER = uid(0x71, 3);
const member = (n) => uid(0x72, n);

jest.setTimeout(300000);

let db;
let seq = 0;
const tokens = {};

const tokenOf = async (u) => (tokens[u] = tokens[u] || await signIn(u));
const jitter = async (maxMs) => new Promise((r) => setTimeout(r, Math.floor(Math.random() * maxMs)));

async function seedEvent({ confirmed, waitlisted = 0, ...event }) {
  seq += 1;
  const id = `ce_preset_${Date.now()}_${seq}`;
  const ref = db.collection("events").doc(id);
  const batch = db.batch();
  const names = { c: [], w: [] };
  for (let i = 0; i < confirmed + waitlisted; i += 1) {
    const status = i < confirmed ? "confirmed" : "waitlisted";
    names[status[0]].push(`會員${i}`);
    batch.set(ref.collection("registrations").doc(`reg_${i}`), {
      id: `reg_${i}`, eventId: id, userId: member(i), userName: `會員${i}`, participantType: "self", status,
      promotionOrder: 0, registeredAt: Timestamp.fromMillis(Date.UTC(2026, 9, 1, 0, i)),
    });
    batch.set(ref.collection("activityRecords").doc(`ar_${i}`), {
      eventId: id, uid: member(i), status: status === "confirmed" ? "registered" : "waitlisted",
    });
  }
  batch.set(ref, {
    id, title: "名額測試", type: "friendly", status: confirmed >= event.max ? "full" : "open",
    date: "2099/06/15 10:00~12:00", location: "測試場地", creatorUid: HOST, delegateUids: [DELEGATE],
    current: confirmed, realCurrent: confirmed, waitlist: waitlisted, participants: names.c, waitlistNames: names.w,
    ...event,
  });
  await batch.commit();
  return id;
}

async function stateOf(id) {
  const ref = db.collection("events").doc(id);
  const [ev, regs, ars] = await Promise.all([
    ref.get(), ref.collection("registrations").get(), ref.collection("activityRecords").get(),
  ]);
  const by = (status) => regs.docs.filter((d) => d.data().status === status).map((d) => d.data().userId).sort();
  return {
    event: ev.data(), updateTime: ev.updateTime, confirmed: by("confirmed"), waitlisted: by("waitlisted"),
    cancelled: by("cancelled"),
    records: Object.fromEntries(ars.docs.map((d) => [d.data().uid, d.data().status])),
  };
}

const pairOf = (event) => [event.max, event.presetCount === undefined ? 0 : event.presetCount];

// 每次併發後都要成立：不超收、投影與名單一致、活動紀錄與報名一致、兩個數字成對。
function expectConsistent(state, allowedPairs) {
  expect(state.confirmed.length).toBeLessThanOrEqual(state.event.max);
  expect(state.event.current).toBe(state.confirmed.length);
  expect(state.event.waitlist).toBe(state.waitlisted.length);
  expect(state.event.status).toBe(state.confirmed.length >= state.event.max ? "full" : "open");
  expect(allowedPairs).toContainEqual(pairOf(state.event));
  state.confirmed.forEach((u) => expect(state.records[u]).toBe("registered"));
  state.waitlisted.forEach((u) => expect(state.records[u]).toBe("waitlisted"));
}

const adjust = async (who, eventId, max, presetCount) => call(
  "adjustEventCapacity", await tokenOf(who), { eventId, capacity: { max, presetCount } },
);
const adjustOld = async (who, eventId, newMax) => call("adjustEventCapacity", await tokenOf(who), { eventId, newMax });
const LOCK_FAILED = "CAPACITY_ADJUST_FAILED";

// 活動文件與底下所有子集合的完整內容＋寫入時間。
async function dumpOf(id) {
  const ref = db.collection("events").doc(id);
  const snaps = await Promise.all((await ref.listCollections()).map((c) => c.get()));
  const docs = [await ref.get(), ...snaps.flatMap((s) => s.docs)];
  return new Map(docs.map((d) => [
    d.ref.path.split("/").slice(2).join("/") || "event",
    { data: d.data(), time: `${d.updateTime.seconds}.${d.updateTime.nanoseconds}` },
  ]));
}

/**
 * 同時送出 ops，全部有結果後才看有沒有 CAPACITY_ADJUST_FAILED（模擬器用悲觀鎖，搶鎖逾時會關閉交易）。
 * 有的話先證明「那一次沒有寫入」，再照前端做法原樣重送（最多 2 次）；其他錯誤不重送。
 * 證明：每次成功的操作只有一個寫入時間，所以有變動的文件的寫入時間種類不得多於成功的操作數；
 *       再由 expectOthersOnly 核對名額與名單正好是其他操作單獨造成的樣子；沒有其他成功操作時要與事前逐字相同。
 */
async function race(id, ops, expectOthersOnly) {
  const before = await dumpOf(id);
  const results = {};
  const failures = [];
  let pending = Object.keys(ops);
  for (let round = 0; pending.length && round < 3; round += 1) {
    await Promise.all(pending.map(async (name) => {
      await jitter(120);
      results[name] = await ops[name]();
    }));
    pending = Object.keys(results).filter((name) => results[name].message === LOCK_FAILED);
    if (!pending.length) break;
    const after = await dumpOf(id);
    const changed = [...after.keys()].filter((k) => before.get(k)?.time !== after.get(k).time);
    const commits = new Set(changed.map((k) => after.get(k).time)).size;
    const succeeded = Object.keys(results).filter((name) => results[name].ok);
    if (!succeeded.length) expect(after).toEqual(before);
    expect(commits).toBeLessThanOrEqual(succeeded.length);
    expectOthersOnly(await stateOf(id), results, changed);
    failures.push({ round: round + 1, failed: pending, succeeded, commits, changedDocs: changed.length, wroteNothing: true });
  }
  return { results, failures };
}
const register = async (n, eventId) => call("registerForEvent", await tokenOf(member(n)), {
  eventId, participants: [{ userId: member(n), userName: `會員${n}` }], requestId: `reg_${n}_${eventId}`,
});
const cancel = async (n, eventId) => call("cancelRegistration", await tokenOf(member(n)), {
  eventId, registrationIds: [`reg_${n}`], reason: "user_cancel", requestId: `cancel_${n}_${eventId}`,
});

function log(scenario, run, detail, state) {
  appendRaceLog({
    scenario, run, at: new Date().toISOString(), ...detail,
    final: {
      max: state.event.max, presetCount: state.event.presetCount ?? null,
      confirmed: state.confirmed.length, waitlisted: state.waitlisted.length, cancelled: state.cancelled.length,
    },
    pass: true,
  });
}

beforeAll(async () => {
  ({ db } = await setup());
  await db.doc("roleActivityCapabilities/user").set({
    capabilities: ["user.activity.own_edit_basic", "user.activity.site_operate"],
  });
  const batch = db.batch();
  const people = [HOST, DELEGATE, OUTSIDER, ...Array.from({ length: 16 }, (_, i) => member(i))];
  people.forEach((u, i) => batch.set(db.collection("users").doc(u), {
    uid: u, lineUserId: u, displayName: `會員${i}`, name: `會員${i}`, role: "user",
    gender: "male", birthday: "1990-01-01", region: "taipei",
  }));
  await batch.commit();
  await Promise.all(people.map(tokenOf));
  // 暖機：先各打一次，避免第一輪都在等函式啟動。
  const id = await seedEvent({ confirmed: 2, max: 10 });
  expect(await adjust(HOST, id, 9, 1)).toMatchObject({ ok: true });
  expect(await register(10, id)).toMatchObject({ ok: true });
  expect(await cancel(0, id)).toMatchObject({ ok: true });
});

afterAll(async () => { await teardown(); });

describe("單次行為", () => {
  test("寫入、重送、清除；報名與取消不會清掉已有人數", async () => {
    const id = await seedEvent({ confirmed: 3, max: 10 });
    const expected = { success: true, promoted: 0, demoted: 0, current: 3, waitlist: 0, max: 8, presetCount: 2 };
    expect(await adjust(HOST, id, 8, 2)).toEqual({ ok: true, result: expected });
    expect(await adjust(HOST, id, 8, 2)).toEqual({ ok: true, result: expected });
    expect(await register(10, id)).toMatchObject({ ok: true });
    expect(await cancel(0, id)).toMatchObject({ ok: true });
    expect(pairOf((await stateOf(id)).event)).toEqual([8, 2]);
    expect(await adjust(HOST, id, 10, 0)).toMatchObject({ ok: true, result: { max: 10, presetCount: 0 } });
    expect((await stateOf(id)).event).not.toHaveProperty("presetCount");
  });

  test("低於占用、沒有權限、課程連動：錯誤帶代碼且文件完全沒動", async () => {
    const id = await seedEvent({ confirmed: 8, max: 10 });
    const courseId = await seedEvent({
      confirmed: 0, max: 10, courseLinked: true, courseLinkSource: "eduCourseLesson", courseLinkId: "cl_1",
    });
    const before = [await stateOf(id), await stateOf(courseId)];
    expect(await adjust(HOST, id, 7, 3)).toEqual({
      ok: false, status: "FAILED_PRECONDITION", message: "CAPACITY_BELOW_OCCUPIED", details: { occupied: 8, max: 7 },
    });
    expect(await adjust(OUTSIDER, id, 9, 1)).toMatchObject({ ok: false, status: "PERMISSION_DENIED" });
    expect(await adjust(HOST, courseId, 9, 1)).toMatchObject({
      ok: false, status: "FAILED_PRECONDITION", message: "COURSE_LINKED_EVENT_CAPACITY_LOCKED",
    });
    expect([await stateOf(id), await stateOf(courseId)]).toEqual(before);
  });

  test("舊形狀照舊：改名額不動已有人數", async () => {
    const id = await seedEvent({ confirmed: 3, max: 8, presetCount: 2 });
    const res = await call("adjustEventCapacity", await tokenOf(HOST), { eventId: id, newMax: 9 });
    expect(res).toEqual({ ok: true, result: { success: true, promoted: 0, demoted: 0, current: 3, waitlist: 0 } });
    expect(pairOf((await stateOf(id)).event)).toEqual([9, 2]);
  });
});

describe("交易搶不到鎖", () => {
  // 測試端先開交易讀住活動文件，名額調整就寫不進去；兩種形狀走同一段交易，結果要相同。
  test.each([
    ["新形狀", (id) => adjust(HOST, id, 9, 1), { max: 9, presetCount: 1 }],
    ["舊形狀", (id) => adjustOld(HOST, id, 9), { max: 9 }],
  ])("%s：回可重送的錯誤、什麼都沒寫；放開後原樣重送成功", async (shape, send, written) => {
    const id = await seedEvent({ confirmed: 3, waitlisted: 0, max: 10 });
    const before = await dumpOf(id);
    let res;
    let after;
    const startedAt = Date.now();
    await db.runTransaction(async (tx) => {
      await tx.get(db.collection("events").doc(id));
      res = await send(id);
      after = await dumpOf(id);
    }, { maxAttempts: 1 });
    appendRaceLog({ scenario: "交易搶不到鎖", shape, ms: Date.now() - startedAt, first: res.ok ? "寫入" : res.message });
    expect(res).toMatchObject({ ok: false, status: "INTERNAL", message: LOCK_FAILED });
    expect(after).toEqual(before);
    expect(await send(id)).toMatchObject({ ok: true });
    expect((await stateOf(id)).event).toMatchObject(written);
  });
});

// 新形狀低於占用時拒絕；舊形狀照舊降候補。其餘條件兩種形狀都要成立。
describe.each(["新形狀", "舊形狀"])("併發（%s）", (shape) => {
  const isNew = shape === "新形狀";
  const runs = Array.from({ length: REPEAT }, (_, i) => i + 1);
  const edit = (who, id, max, presetCount) => () => (isNew ? adjust(who, id, max, presetCount) : adjustOld(who, id, max));
  // 舊形狀不動已有人數。
  const pair = (max, presetCount, seeded) => [max, isNew ? presetCount : seeded];
  const outcome = (res) => (res.ok ? "寫入" : res.message);
  const expectRejected = (res, details) => {
    expect(isNew).toBe(true);
    expect(res).toMatchObject({ message: "CAPACITY_BELOW_OCCUPIED", details });
  };

  // 10 席 8 人，總人數不變、已有人數 0→1（名額 10→9），同時兩人報名。
  test.each(runs)("編輯對報名 第 %i 次", async (run) => {
    const id = await seedEvent({ confirmed: 8, max: 10 });
    const { results, failures } = await race(id, {
      edit: edit(HOST, id, 9, 1), regA: () => register(10, id), regB: () => register(11, id),
    }, (state, res, changed) => {
      expect([res.regA.ok, res.regB.ok]).toEqual([true, true]);
      expect(pairOf(state.event)).toEqual([10, 0]);
      expect(state.confirmed).toHaveLength(10);
      expect(state.waitlisted).toHaveLength(0);
      // 原本 8 人的報名與活動紀錄都沒被碰。
      expect(changed.filter((k) => /^(registrations\/reg_|activityRecords\/ar_)[0-7]$/.test(k))).toEqual([]);
    });
    const state = await stateOf(id);
    expect([results.regA.ok, results.regB.ok]).toEqual([true, true]);
    if (!results.edit.ok) expectRejected(results.edit, { occupied: 10, max: 9 });
    else if (isNew) expect(results.edit.result.demoted).toBe(0);
    expectConsistent(state, [results.edit.ok ? pair(9, 1, 0) : [10, 0]]);
    expect(state.confirmed.length + state.waitlisted.length).toBe(10);
    // 原本的正取都還在。
    for (let i = 0; i < 8; i += 1) expect(state.confirmed).toContain(member(i));
    expect(state.confirmed.length).toBe(results.edit.ok ? 9 : 10);
    log("編輯對報名", run, { shape, failures, edit: outcome(results.edit) }, state);
  });

  // 單數次：額滿 10 人，名額 10→9 對上一人取消。雙數次：額滿 8 人候補 3 人，名額 8→10 對上一人取消。
  test.each(runs)("編輯對取消 第 %i 次", async (run) => {
    const shrink = run % 2 === 1;
    const id = await seedEvent(shrink
      ? { confirmed: 10, max: 10 }
      : { confirmed: 8, waitlisted: 3, max: 8, presetCount: 2 });
    const { results, failures } = await race(id, {
      edit: shrink ? edit(HOST, id, 9, 1) : edit(HOST, id, 10, 0), cancel: () => cancel(3, id),
    }, (state, res, changed) => {
      expect(res.cancel.ok).toBe(true);
      expect(pairOf(state.event)).toEqual(shrink ? [10, 0] : [8, 2]);
      expect(state.confirmed).toHaveLength(shrink ? 9 : 8);
      expect(state.waitlisted).toHaveLength(shrink ? 0 : 2);
      // 取消單獨造成的變動：本人，加上至多一位遞補者。
      expect(changed.filter((k) => k.startsWith("registrations/"))).toHaveLength(shrink ? 1 : 2);
    });
    const state = await stateOf(id);
    expect(results.cancel.ok).toBe(true);
    expect(state.cancelled).toEqual([member(3)]);
    if (results.edit.ok && isNew) expect(results.edit.result.demoted).toBe(0);
    if (shrink) {
      if (!results.edit.ok) expectRejected(results.edit, { occupied: 10, max: 9 });
      expectConsistent(state, [results.edit.ok ? pair(9, 1, 0) : [10, 0]]);
      expect(state.confirmed).toHaveLength(9);
    } else {
      expect(results.edit.ok).toBe(true);
      expectConsistent(state, [pair(10, 0, 2)]);
      expect(state.confirmed).toHaveLength(10);
      expect(state.waitlisted).toHaveLength(0);
    }
    log("編輯對取消", run, { shape, variant: shrink ? "名額變少" : "名額變多", failures, edit: outcome(results.edit) }, state);
  });

  // 主辦與委託人同時存不同的數字：最後一定是其中一組，不會各拿一半。
  test.each(runs)("兩人同時編輯 第 %i 次", async (run) => {
    const id = await seedEvent({ confirmed: 6, waitlisted: 2, max: 6, presetCount: 4 });
    const { results, failures } = await race(id, {
      host: edit(HOST, id, 7, 3), delegate: edit(DELEGATE, id, 8, 2),
    }, (state, res, changed) => {
      // 只有一方成功時，數字與遞補人數都要是那一方單獨造成的。
      const winner = ["host", "delegate"].find((name) => res[name].ok);
      if (!winner) return;
      const promoted = winner === "host" ? 1 : 2;
      expect(pairOf(state.event)).toEqual(winner === "host" ? pair(7, 3, 4) : pair(8, 2, 4));
      expect(res[winner].result.promoted).toBe(promoted);
      expect(changed.filter((k) => k.startsWith("registrations/"))).toHaveLength(promoted);
    });
    const state = await stateOf(id);
    const { host, delegate } = results;
    expect(delegate.ok).toBe(true);
    if (!host.ok) expectRejected(host, { occupied: 8, max: 7 });
    expectConsistent(state, host.ok ? [pair(7, 3, 4), pair(8, 2, 4)] : [[8, 2]]);
    for (let i = 0; i < 6; i += 1) expect(state.confirmed).toContain(member(i));
    expect(state.confirmed.length + state.waitlisted.length).toBe(8);
    expect(state.confirmed.length).toBe(Math.min(8, state.event.max));
    log("兩人同時編輯", run, { shape, failures, host: outcome(host), delegate: "寫入" }, state);
  });
});
