/**
 * 預貼籤位＋取消核准／取消拒絕（施工細規格 v1，§2～§6）：
 * cpEntry assignSlot（主辦預貼籤位）、cpEntry revertReview（回到待審）、
 * 鎖定補位 placeSlots、主動釋出與修剪、並行。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { adminDb } from '../test-rules/_harness.js';
import { handleCpEntry } from '../src/cp/entry.js';
import { handleCpHost } from '../src/cp/host.js';
import type { CpDeps } from '../src/cp/context.js';
import { ADMIN, DAY, TESTER, TESTER2, TESTER3, call, createInput, fails, makeDeps, meetRosterMin, ok, resetAll, type Who } from './_cp.js';
import { scheduleInput, taipeiYmd, type Comp } from './_step3.js';

const db = () => adminDb();
const REASON = '補登球員';

interface S2 { cid: string; dvIds: string[]; byIdx: string[]; days: string[]; approvedOf: Record<string, string[]>; pendingOf: Record<string, string[]> }

/** 已發布、未鎖定的賽事（與 s2-slot.test.ts 相同實作，複製一份）。 */
async function setupS2(divs: Array<{ max: number; approve: number; pending?: number }>, host: Who = ADMIN): Promise<S2> {
  const total = divs.reduce((n, d) => n + d.approve + (d.pending ?? 0), 0);
  const b = db().batch();
  for (let i = 0; i < total; i++) b.set(db().doc(`cpClubs/club_s${i}`), { repUids: ['tester'], name: `籤隊${i}`, srcUpdatedAt: new Date() });
  await b.commit();
  const created = await ok<{ cid: string; dvIds: string[] }>(call(handleCpHost, host, createInput({
    name: '【測試】籤位盃',
    venues: [{ name: 'A 場', address: '台北市' }, { name: 'B 場', address: '台北市' }],
    divisions: divs.map((d, k) => ({ name: `第${k + 1}組`, playersOnField: 5, maxTeams: d.max, rosterMin: 1, rosterMax: 10 }))
  })));
  const { cid } = created;
  await ok(call(handleCpHost, host, { action: 'publish', cid }));
  const approvedOf: Record<string, string[]> = {};
  const pendingOf: Record<string, string[]> = {};
  let club = 0;
  for (let k = 0; k < divs.length; k++) {
    const dvId = created.dvIds[k];
    approvedOf[dvId] = [];
    pendingOf[dvId] = [];
    for (let j = 0; j < divs[k].approve + (divs[k].pending ?? 0); j++) {
      const r = await ok<{ enId: string }>(call(handleCpEntry, TESTER, { action: 'registerEntry', cid, dvId, teamId: `club_s${club++}` }));
      if (j < divs[k].approve) {
        await ok(call(handleCpEntry, ADMIN, { action: 'reviewEntry', cid, enId: r.enId, decision: 'approve' }));
        approvedOf[dvId].push(r.enId);
      } else {
        pendingOf[dvId].push(r.enId);
      }
    }
  }
  const comp = (await db().doc(`competitions/${cid}`).get()).data()!;
  const days = [taipeiYmd(comp.firstMatchAt.toMillis()), taipeiYmd(comp.lastMatchAt.toMillis())].filter((d, i, a) => a.indexOf(d) === i);
  return { cid, byIdx: [...created.dvIds], dvIds: [...created.dvIds].sort(), days, approvedOf, pendingOf };
}

const asComp = (s: S2, dvId: string): Comp => ({ cid: s.cid, dvId, enIdOf: {}, nameOf: {}, days: s.days });
const gen = (s: S2, dvId: string, over: Record<string, unknown> = {}, who: Who = ADMIN, deps?: CpDeps) =>
  call(handleCpHost, who, scheduleInput(asComp(s, dvId), over), deps);
// 名單人數下限不是這裡的主題：鎖定前把已核准報隊的人數補到下限（_cp.ts meetRosterMin）
const lockOnly = (s: S2, deps?: CpDeps, who: Who = ADMIN) => call(handleCpEntry, who, { action: 'lockRosters', cid: s.cid }, deps);
const lock = async (s: S2, deps?: CpDeps, who: Who = ADMIN) => { await meetRosterMin(s.cid); return lockOnly(s, deps, who); };
const unlock = (s: S2, over: Record<string, unknown> = {}, deps?: CpDeps) =>
  call(handleCpEntry, ADMIN, { action: 'unlockRosters', cid: s.cid, reason: REASON, ...over }, deps);

const assign = (s: S2, dvId: string, enId: string, slot: number | null, ver: number, who: Who = ADMIN, deps?: CpDeps) =>
  call(handleCpEntry, who, { action: 'assignSlot', cid: s.cid, dvId, enId, slot, ver }, deps);
const revert = (s: S2, enId: string, who: Who = ADMIN, deps?: CpDeps) =>
  call(handleCpEntry, who, { action: 'revertReview', cid: s.cid, enId }, deps);

const dvData = async (s: S2, dvId: string) => (await db().doc(`competitions/${s.cid}/divisions/${dvId}`).get()).data()!;
const entryData = async (s: S2, enId: string) => (await db().doc(`competitions/${s.cid}/entries/${enId}`).get()).data()!;
/** 某動作的稽核 details，依寫入時間由舊到新（查詢結果沒有固定順序，要自己排）。 */
async function auditsOf(cid: string, action: string) {
  const q = await db().collection(`competitions/${cid}/audits`).where('action', '==', action).get();
  return q.docs
    .map(d => ({ at: (d.get('at') as { toMillis(): number }).toMillis(), id: d.id, details: d.get('details') as Record<string, unknown> }))
    .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1))
    .map(x => x.details);
}

/** 並行案例每個跑 10 輪（記憶「連跑才算數」），每輪都重建賽事，單一測試給 3 分鐘。 */
const PARALLEL_TIMEOUT = 180_000;

// ── A. assignSlot 基本 ───────────────────────────────────────────────────────
describe('預貼籤位 assignSlot：基本', () => {
  beforeEach(async () => { await resetAll(); });

  it('A1 指定空籤位：preSlots＝{ 3: A }、preSlotsVer 1、稽核有 dvId/enId/slot', async () => {
    const s = await setupS2([{ max: 4, approve: 2 }]);
    const dvId = s.byIdx[0];
    const [A] = s.approvedOf[dvId];
    const r = await ok<{ dvId: string; preSlots: Record<string, string>; ver: number }>(assign(s, dvId, A, 3, 0));
    expect(r).toEqual({ dvId, preSlots: { '3': A }, ver: 1 });
    const dv = await dvData(s, dvId);
    expect(dv.preSlots).toEqual({ '3': A });
    expect(dv.preSlotsVer).toBe(1);
    const audits = await auditsOf(s.cid, 'assignSlot');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ dvId, enId: A, slot: 3 });
  });

  it('A2 改號 3→1：{ 1: A }、ver 2', async () => {
    const s = await setupS2([{ max: 4, approve: 2 }]);
    const dvId = s.byIdx[0];
    const [A] = s.approvedOf[dvId];
    await ok(assign(s, dvId, A, 3, 0));
    const r = await ok<{ preSlots: Record<string, string>; ver: number }>(assign(s, dvId, A, 1, 1));
    expect(r).toEqual({ dvId, preSlots: { '1': A }, ver: 2 });
    expect((await dvData(s, dvId)).preSlotsVer).toBe(2);
    const audits = await auditsOf(s.cid, 'assignSlot');
    expect(audits[audits.length - 1]).toMatchObject({ enId: A, slot: 1, from: 3 });
  });

  it('A3 清除（slot null）：{}、ver 2', async () => {
    const s = await setupS2([{ max: 4, approve: 2 }]);
    const dvId = s.byIdx[0];
    const [A] = s.approvedOf[dvId];
    await ok(assign(s, dvId, A, 3, 0));
    const r = await ok<{ preSlots: Record<string, string>; ver: number }>(assign(s, dvId, A, null, 1));
    expect(r).toEqual({ dvId, preSlots: {}, ver: 2 });
  });

  it('A4 沒變化（選回原籤位／沒籤位時清除）：不寫、稽核數不變', async () => {
    const s = await setupS2([{ max: 4, approve: 2 }]);
    const dvId = s.byIdx[0];
    const [A, B] = s.approvedOf[dvId];
    await ok(assign(s, dvId, A, 3, 0));
    const auditCount = (await auditsOf(s.cid, 'assignSlot')).length;
    const ver = (await dvData(s, dvId)).preSlotsVer;
    const r1 = await ok<{ preSlots: Record<string, string>; ver: number }>(assign(s, dvId, A, 3, 1));
    expect(r1.ver).toBe(1);
    const r2 = await ok<{ preSlots: Record<string, string>; ver: number }>(assign(s, dvId, B, null, 1));
    expect(r2.ver).toBe(1);
    expect((await dvData(s, dvId)).preSlotsVer).toBe(ver);
    expect((await auditsOf(s.cid, 'assignSlot')).length).toBe(auditCount);
  });

  it('A5 對調（A 在 1、B 在 2，A 選 2）：swap 成功、稽核 swappedEnId/swappedTo', async () => {
    const s = await setupS2([{ max: 4, approve: 2 }]);
    const dvId = s.byIdx[0];
    const [A, B] = s.approvedOf[dvId];
    await ok(assign(s, dvId, A, 1, 0));
    await ok(assign(s, dvId, B, 2, 1));
    const r = await ok<{ preSlots: Record<string, string>; ver: number }>(assign(s, dvId, A, 2, 2));
    expect(r.preSlots).toEqual({ '1': B, '2': A });
    expect(r.ver).toBe(3);
    const audits = await auditsOf(s.cid, 'assignSlot');
    expect(audits[audits.length - 1]).toMatchObject({ enId: A, slot: 2, from: 1, swappedEnId: B, swappedTo: 1 });
  });

  it('A6 改給（A 沒籤位、B 在 2，A 選 2）：{ 2: A }，稽核 swappedEnId 無 swappedTo', async () => {
    const s = await setupS2([{ max: 4, approve: 2 }]);
    const dvId = s.byIdx[0];
    const [A, B] = s.approvedOf[dvId];
    await ok(assign(s, dvId, B, 2, 0));
    const r = await ok<{ preSlots: Record<string, string>; ver: number }>(assign(s, dvId, A, 2, 1));
    expect(r.preSlots).toEqual({ '2': A });
    const audits = await auditsOf(s.cid, 'assignSlot');
    const last = audits[audits.length - 1];
    expect(last).toMatchObject({ enId: A, slot: 2, swappedEnId: B });
    expect(last.swappedTo ?? null).toBeNull();
  });

  it('A7 過期佔用（塞 en_ghost 到 2）：覆蓋、稽核 staleEnId、沒有 swappedEnId', async () => {
    const s = await setupS2([{ max: 4, approve: 2 }]);
    const dvId = s.byIdx[0];
    const [A] = s.approvedOf[dvId];
    await db().doc(`competitions/${s.cid}/divisions/${dvId}`).update({ preSlots: { '2': 'en_ghost' }, preSlotsVer: 1 });
    const r = await ok<{ preSlots: Record<string, string>; ver: number }>(assign(s, dvId, A, 2, 1));
    expect(r.preSlots).toEqual({ '2': A });
    const audits = await auditsOf(s.cid, 'assignSlot');
    const last = audits[audits.length - 1];
    expect(last).toMatchObject({ enId: A, slot: 2, staleEnId: 'en_ghost' });
    expect(last.swappedEnId).toBeUndefined();
  });

  it('A8 ver 過期 → PRESLOT_CHANGED、資料與稽核都不變', async () => {
    const s = await setupS2([{ max: 4, approve: 2 }]);
    const dvId = s.byIdx[0];
    const [A] = s.approvedOf[dvId];
    await ok(assign(s, dvId, A, 1, 0));
    const dvBefore = await dvData(s, dvId);
    const auditBefore = (await auditsOf(s.cid, 'assignSlot')).length;
    await fails(assign(s, dvId, A, 2, 0), 'PRESLOT_CHANGED');
    const dvAfter = await dvData(s, dvId);
    expect(dvAfter.preSlots).toEqual(dvBefore.preSlots);
    expect(dvAfter.preSlotsVer).toBe(dvBefore.preSlotsVer);
    expect((await auditsOf(s.cid, 'assignSlot')).length).toBe(auditBefore);
  });

  it('A9 未排賽程的組也能指定；已排籤位賽程（未鎖定）也能指定', async () => {
    const s = await setupS2([{ max: 4, approve: 2 }, { max: 4, approve: 2 }]);
    const [d0, d1] = s.byIdx;
    const [A0] = s.approvedOf[d0];
    expect(await ok(assign(s, d0, A0, 1, 0))).toMatchObject({ ver: 1 });
    await ok(gen(s, d1));
    const [A1] = s.approvedOf[d1];
    expect(await ok(assign(s, d1, A1, 2, 0))).toMatchObject({ ver: 1 });
  });
});

// ── B. assignSlot 擋下 ───────────────────────────────────────────────────────
describe('預貼籤位 assignSlot：擋下', () => {
  beforeEach(async () => { await resetAll(); });

  it('B1 已鎖定 → ROSTERS_LOCKED', async () => {
    const s = await setupS2([{ max: 3, approve: 3 }]);
    const dvId = s.byIdx[0];
    const [A] = s.approvedOf[dvId];
    await ok(lock(s));
    await fails(assign(s, dvId, A, 1, 0), 'ROSTERS_LOCKED');
  });

  it('B2 首場後 → COMPETITION_STARTED', async () => {
    const s = await setupS2([{ max: 4, approve: 2 }]);
    const dvId = s.byIdx[0];
    const [A] = s.approvedOf[dvId];
    await fails(assign(s, dvId, A, 1, 0, ADMIN, makeDeps(20 * DAY + 3_600_000)), 'COMPETITION_STARTED');
  });

  it('B3 舊賽程（mode 不是 slot）→ SLOT_MODE_REQUIRED', async () => {
    const s = await setupS2([{ max: 4, approve: 2 }]);
    const dvId = s.byIdx[0];
    const [A] = s.approvedOf[dvId];
    await db().doc(`competitions/${s.cid}/divisions/${dvId}`).update({ schedule: { matchCount: 0, version: 1 } });
    await fails(assign(s, dvId, A, 1, 0), 'SLOT_MODE_REQUIRED');
  });

  it('B4 maxTeams 17 → TEAMS_RANGE', async () => {
    const s = await setupS2([{ max: 4, approve: 2 }]);
    const dvId = s.byIdx[0];
    const [A] = s.approvedOf[dvId];
    await db().doc(`competitions/${s.cid}/divisions/${dvId}`).update({ maxTeams: 17 });
    await fails(assign(s, dvId, A, 1, 0), 'TEAMS_RANGE');
  });

  it('B5 slot 5 而 maxTeams 4 → FIELD_RANGE', async () => {
    const s = await setupS2([{ max: 4, approve: 2 }]);
    const dvId = s.byIdx[0];
    const [A] = s.approvedOf[dvId];
    await fails(assign(s, dvId, A, 5, 0), 'FIELD_RANGE');
  });

  it('B6 slot 0 / 17 / 1.5 / "1" → FIELD_RANGE', async () => {
    const s = await setupS2([{ max: 4, approve: 2 }]);
    const dvId = s.byIdx[0];
    const [A] = s.approvedOf[dvId];
    await fails(assign(s, dvId, A, 0, 0), 'FIELD_RANGE');
    await fails(assign(s, dvId, A, 17, 0), 'FIELD_RANGE');
    await fails(assign(s, dvId, A, 1.5, 0), 'FIELD_RANGE');
    const bad = await call(handleCpEntry, ADMIN, { action: 'assignSlot', cid: s.cid, dvId, enId: A, slot: '1', ver: 0 });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.reason).toBe('FIELD_RANGE');
  });

  it('B7 缺 slot → FIELD_REQUIRED', async () => {
    const s = await setupS2([{ max: 4, approve: 2 }]);
    const dvId = s.byIdx[0];
    const [A] = s.approvedOf[dvId];
    const out = await call(handleCpEntry, ADMIN, { action: 'assignSlot', cid: s.cid, dvId, enId: A, ver: 0 });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error.reason).toBe('FIELD_REQUIRED');
  });

  it('B8 待審隊 → ENTRY_NOT_APPROVED', async () => {
    const s = await setupS2([{ max: 4, approve: 1, pending: 1 }]);
    const dvId = s.byIdx[0];
    const pen = s.pendingOf[dvId][0];
    await fails(assign(s, dvId, pen, 1, 0), 'ENTRY_NOT_APPROVED');
  });

  it('B9 dvId 不是這隊的組 → ENTRY_NOT_APPROVED', async () => {
    const s = await setupS2([{ max: 4, approve: 2 }, { max: 4, approve: 1 }]);
    const [d0, d1] = s.byIdx;
    const [A0] = s.approvedOf[d0];
    await fails(assign(s, d1, A0, 1, 0), 'ENTRY_NOT_APPROVED');
  });

  it('B10 非主辦 → NOT_HOST', async () => {
    const s = await setupS2([{ max: 4, approve: 2 }]);
    const dvId = s.byIdx[0];
    const [A] = s.approvedOf[dvId];
    await fails(assign(s, dvId, A, 1, 0, TESTER3), 'NOT_HOST');
  });

  it('B11 共同主辦可以', async () => {
    const s = await setupS2([{ max: 4, approve: 2 }]);
    const dvId = s.byIdx[0];
    const [A] = s.approvedOf[dvId];
    await db().doc(`competitions/${s.cid}/staff/tester2`).set({ roles: ['coHost'] });
    expect(await ok(assign(s, dvId, A, 1, 0, TESTER2))).toMatchObject({ ver: 1 });
  });

  it('B12 刪組中 → DIVISION_REMOVING', async () => {
    const s = await setupS2([{ max: 4, approve: 2 }]);
    const dvId = s.byIdx[0];
    const [A] = s.approvedOf[dvId];
    await db().doc(`competitions/${s.cid}/divisions/${dvId}`).update({ removingAt: new Date() });
    await fails(assign(s, dvId, A, 1, 0), 'DIVISION_REMOVING');
  });

  it('B13 多帶欄位 → UNKNOWN_FIELD', async () => {
    const s = await setupS2([{ max: 4, approve: 2 }]);
    const dvId = s.byIdx[0];
    const [A] = s.approvedOf[dvId];
    const out = await call(handleCpEntry, ADMIN, { action: 'assignSlot', cid: s.cid, dvId, enId: A, slot: 1, ver: 0, extra: 'x' });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error.reason).toBe('UNKNOWN_FIELD');
  });
});

// ── C. 主動釋出與修剪 ────────────────────────────────────────────────────────
describe('預貼籤位：主動釋出與修剪', () => {
  beforeEach(async () => { await resetAll(); });

  it('C1 reviewEntry 拒絕已核准且有籤位 → 釋出、ver +1、稽核 releasedSlot', async () => {
    const s = await setupS2([{ max: 4, approve: 3 }]);
    const dvId = s.byIdx[0];
    const [A] = s.approvedOf[dvId];
    await ok(assign(s, dvId, A, 2, 0));
    const before = await dvData(s, dvId);
    await ok(call(handleCpEntry, ADMIN, { action: 'reviewEntry', cid: s.cid, enId: A, decision: 'reject', reason: '名額已滿' }));
    const after = await dvData(s, dvId);
    expect(after.preSlots).toEqual({});
    expect(after.preSlotsVer).toBe(before.preSlotsVer + 1);
    const audits = await auditsOf(s.cid, 'reviewEntry');
    expect(audits[audits.length - 1]).toMatchObject({ releasedSlot: 2 });
  });

  it('C2 withdrawEntry 撤回已核准 → 釋出、ver +1、稽核 releasedSlot', async () => {
    const s = await setupS2([{ max: 4, approve: 3 }]);
    const dvId = s.byIdx[0];
    const [A] = s.approvedOf[dvId];
    await ok(assign(s, dvId, A, 2, 0));
    const before = await dvData(s, dvId);
    await ok(call(handleCpEntry, TESTER, { action: 'withdrawEntry', cid: s.cid, enId: A }));
    const after = await dvData(s, dvId);
    expect(after.preSlots).toEqual({});
    expect(after.preSlotsVer).toBe(before.preSlotsVer + 1);
    const audits = await auditsOf(s.cid, 'withdrawEntry');
    expect(audits[audits.length - 1]).toMatchObject({ releasedSlot: 2 });
  });

  it('C3 拒絕已核准但沒籤位 → preSlots 與 ver 不變', async () => {
    const s = await setupS2([{ max: 4, approve: 3 }]);
    const dvId = s.byIdx[0];
    const [A] = s.approvedOf[dvId];
    const before = await dvData(s, dvId);
    await ok(call(handleCpEntry, ADMIN, { action: 'reviewEntry', cid: s.cid, enId: A, decision: 'reject', reason: '名額已滿' }));
    const after = await dvData(s, dvId);
    expect(after.preSlots ?? {}).toEqual(before.preSlots ?? {});
    expect(after.preSlotsVer ?? 0).toBe(before.preSlotsVer ?? 0);
  });

  it('C4 resizeDivision 6→4 修剪：{ 5, 6 } 被拿掉、ver +1、稽核 preSlotsPruned', async () => {
    const s = await setupS2([{ max: 6, approve: 4 }]);
    const dvId = s.byIdx[0];
    const [A, B, C] = s.approvedOf[dvId];
    await ok(assign(s, dvId, A, 2, 0));
    await ok(assign(s, dvId, B, 5, 1));
    await ok(assign(s, dvId, C, 6, 2));
    const before = await dvData(s, dvId);
    await ok(call(handleCpHost, ADMIN, { action: 'resizeDivision', cid: s.cid, dvId, maxTeams: 4 }));
    const after = await dvData(s, dvId);
    expect(after.preSlots).toEqual({ '2': A });
    expect(after.preSlotsVer).toBe(before.preSlotsVer + 1);
    const audits = await auditsOf(s.cid, 'resizeDivision');
    expect(audits[audits.length - 1]).toMatchObject({ preSlotsPruned: true });
  });

  it('C5 resizeDivision 沒有要修剪 → ver 不變、稽核沒有 preSlotsPruned', async () => {
    const s = await setupS2([{ max: 6, approve: 4 }]);
    const dvId = s.byIdx[0];
    const [A] = s.approvedOf[dvId];
    await ok(assign(s, dvId, A, 2, 0));
    const before = await dvData(s, dvId);
    await ok(call(handleCpHost, ADMIN, { action: 'resizeDivision', cid: s.cid, dvId, maxTeams: 5 }));
    const after = await dvData(s, dvId);
    expect(after.preSlotsVer).toBe(before.preSlotsVer);
    const audits = await auditsOf(s.cid, 'resizeDivision');
    expect(audits[audits.length - 1].preSlotsPruned).toBeUndefined();
  });

  it('C6 cpHost update 改 maxTeams 6→4 也修剪', async () => {
    const s = await setupS2([{ max: 6, approve: 4 }]);
    const dvId = s.byIdx[0];
    const [A, B] = s.approvedOf[dvId];
    await ok(assign(s, dvId, A, 2, 0));
    await ok(assign(s, dvId, B, 5, 1));
    const before = await dvData(s, dvId);
    const div = { dvId, name: '第1組', playersOnField: 5, maxTeams: 4, rosterMin: 1, rosterMax: 10 };
    await ok(call(handleCpHost, ADMIN, { action: 'update', cid: s.cid, divisions: [div] }));
    const after = await dvData(s, dvId);
    expect(after.preSlots).toEqual({ '2': A });
    expect(after.preSlotsVer).toBe(before.preSlotsVer + 1);
  });
});

// ── D. 鎖定補位 ──────────────────────────────────────────────────────────────
describe('預貼籤位：鎖定補位', () => {
  beforeEach(async () => { await resetAll(); });

  it('D1 有預貼的鎖定補位：draw.fixed＝[1,4]、home/away 依 draw', async () => {
    const s = await setupS2([{ max: 4, approve: 4 }]);
    const dvId = s.byIdx[0];
    const [A, B, C, D] = s.approvedOf[dvId];
    await ok(gen(s, dvId));
    await ok(assign(s, dvId, A, 1, 0));
    await ok(assign(s, dvId, B, 4, 1));
    await ok(lock(s));
    const dv = await dvData(s, dvId);
    const slots: string[] = dv.schedule.draw.slots;
    expect(slots[0]).toBe(A);
    expect(slots[3]).toBe(B);
    expect([slots[1], slots[2]].sort()).toEqual([C, D].sort());
    expect(dv.schedule.draw.fixed).toEqual([1, 4]);
    const ms = (await db().collection(`competitions/${s.cid}/matches`).where('divisionId', '==', dvId).get()).docs.map(d => d.data() as Record<string, any>);
    for (const m of ms) {
      const [a, b] = m.slots as number[];
      expect(m.home.teamId).toBe(slots[a - 1]);
      expect(m.away.teamId).toBe(slots[b - 1]);
    }
    const fills = await auditsOf(s.cid, 'fillSlots');
    expect(fills).toHaveLength(1);
    expect(fills[0]).toMatchObject({ fixed: [1, 4] });
  });

  it('D2 沒有預貼時：draw 沒有 fixed、稽核 fillSlots 只有 dvId/seed/slots', async () => {
    const s = await setupS2([{ max: 4, approve: 4 }]);
    const dvId = s.byIdx[0];
    await ok(gen(s, dvId));
    await ok(lock(s));
    const dv = await dvData(s, dvId);
    expect(dv.schedule.draw.fixed).toBeUndefined();
    const fills = await auditsOf(s.cid, 'fillSlots');
    expect(fills).toHaveLength(1);
    expect(Object.keys(fills[0]).sort()).toEqual(['dvId', 'seed', 'slots']);
  });

  it('D3 preSlots 含過期項（塞 en_ghost）：鎖定成功、稽核 fillSlots ignored 含 2', async () => {
    const s = await setupS2([{ max: 4, approve: 4 }]);
    const dvId = s.byIdx[0];
    const [A] = s.approvedOf[dvId];
    await ok(gen(s, dvId));
    await db().doc(`competitions/${s.cid}/divisions/${dvId}`).update({ preSlots: { '1': A, '2': 'en_ghost' }, preSlotsVer: 1 });
    await ok(lock(s));
    const dv = await dvData(s, dvId);
    expect(dv.schedule.draw.slots[0]).toBe(A);
    expect(dv.schedule.draw.fixed).toEqual([1]);
    const fills = await auditsOf(s.cid, 'fillSlots');
    expect(fills).toHaveLength(1);
    expect(fills[0].ignored).toEqual(expect.arrayContaining(['2']));
  });

  it('D4 鎖定中產生（先鎖定、再產生賽程）：依預貼放、稽核 generateSchedule 有 drawFixed', async () => {
    const s = await setupS2([{ max: 4, approve: 4 }]);
    const dvId = s.byIdx[0];
    const [A, B] = s.approvedOf[dvId];
    await ok(assign(s, dvId, A, 1, 0));
    await ok(assign(s, dvId, B, 4, 1));
    await ok(lock(s));  // 沒排賽程的組也能先鎖（S2-A3b）
    await ok(gen(s, dvId));
    const dv = await dvData(s, dvId);
    expect(dv.schedule.draw.slots[0]).toBe(A);
    expect(dv.schedule.draw.slots[3]).toBe(B);
    expect(dv.schedule.draw.fixed).toEqual([1, 4]);
    const gens = await auditsOf(s.cid, 'generateSchedule');
    expect(gens[gens.length - 1]).toMatchObject({ drawFixed: [1, 4] });
  });

  it('D5 解鎖再鎖定：預貼籤位保留', async () => {
    const s = await setupS2([{ max: 4, approve: 4 }]);
    const dvId = s.byIdx[0];
    const [A, B] = s.approvedOf[dvId];
    await ok(gen(s, dvId));
    await ok(assign(s, dvId, A, 1, 0));
    await ok(assign(s, dvId, B, 4, 1));
    await ok(lock(s));
    await ok(unlock(s));
    expect((await dvData(s, dvId)).preSlots).toEqual({ '1': A, '4': B });
    await ok(lock(s));
    const dv = await dvData(s, dvId);
    expect(dv.schedule.draw.slots[0]).toBe(A);
    expect(dv.schedule.draw.slots[3]).toBe(B);
  });
});

// ── E. revertReview ─────────────────────────────────────────────────────────
describe('revertReview（取消核准／取消拒絕）', () => {
  beforeEach(async () => { await resetAll(); });

  it('E1 取消核准：pending、approvedCount -1、名單/繳費保留、有籤位則釋出', async () => {
    const s = await setupS2([{ max: 4, approve: 3 }]);
    const dvId = s.byIdx[0];
    const [A] = s.approvedOf[dvId];
    await ok(assign(s, dvId, A, 2, 0));
    await db().doc(`competitions/${s.cid}/entries/${A}`).update({ rosterConfirmed: true, rosterCount: 3 });
    await db().doc(`competitions/${s.cid}/entryPrivate/${A}`).set({ paymentStatus: 'paid' }, { merge: true });
    const before = await dvData(s, dvId);
    const r = await ok<{ status: string; from: string; releasedSlot?: number }>(revert(s, A));
    expect(r).toMatchObject({ status: 'pending', from: 'approved', releasedSlot: 2 });
    const entry = await entryData(s, A);
    expect(entry.status).toBe('pending');
    expect(entry.rosterConfirmed).toBe(true);
    expect(entry.rosterCount).toBe(3);
    expect((await db().doc(`competitions/${s.cid}/entryPrivate/${A}`).get()).get('paymentStatus')).toBe('paid');
    const after = await dvData(s, dvId);
    expect(after.approvedCount).toBe((before.approvedCount ?? 0) - 1);
    expect(after.preSlots).toEqual({});
    expect(after.preSlotsVer).toBe(before.preSlotsVer + 1);
    const audits = await auditsOf(s.cid, 'revertReview');
    expect(audits[audits.length - 1]).toMatchObject({ enId: A, from: 'approved', releasedSlot: 2 });
    // 之後鎖定 → ENTRIES_PENDING
    await fails(lock(s), 'ENTRIES_PENDING');
  });

  it('E2 取消拒絕：pending、entryCount +1、reviewNote 變 null、稽核不含原因文字', async () => {
    const s = await setupS2([{ max: 4, approve: 2, pending: 1 }]);
    const dvId = s.byIdx[0];
    const pen = s.pendingOf[dvId][0];
    await ok(call(handleCpEntry, ADMIN, { action: 'reviewEntry', cid: s.cid, enId: pen, decision: 'reject', reason: '名額已滿' }));
    const before = await dvData(s, dvId);
    const auditBefore = (await auditsOf(s.cid, 'revertReview')).length;
    const r = await ok<{ status: string; from: string }>(revert(s, pen));
    expect(r).toMatchObject({ status: 'pending', from: 'rejected' });
    expect((await entryData(s, pen)).status).toBe('pending');
    const after = await dvData(s, dvId);
    expect(after.entryCount).toBe((before.entryCount ?? 0) + 1);
    const priv = await db().doc(`competitions/${s.cid}/entryPrivate/${pen}`).get();
    expect(priv.get('reviewNote')).toBeNull();
    const audits = await auditsOf(s.cid, 'revertReview');
    expect(audits.length).toBe(auditBefore + 1);
    const last = audits[audits.length - 1];
    expect(last).toMatchObject({ enId: pen, from: 'rejected' });
    expect(JSON.stringify(last)).not.toContain('名額已滿');
  });

  it('E3 取消拒絕：同單位已重報 → ENTRY_EXISTS', async () => {
    const s = await setupS2([{ max: 4, approve: 2, pending: 1 }]);
    const dvId = s.byIdx[0];
    const pen = s.pendingOf[dvId][0];
    // pen 為 club_s2（第 3 隊）
    await ok(call(handleCpEntry, ADMIN, { action: 'reviewEntry', cid: s.cid, enId: pen, decision: 'reject', reason: '名額已滿' }));
    await ok(call(handleCpEntry, TESTER, { action: 'registerEntry', cid: s.cid, dvId, teamId: 'club_s2' }));
    await fails(revert(s, pen), 'ENTRY_EXISTS');
  });

  it('E4 取消拒絕：俱樂部已刪除 → CLUB_NOT_FOUND、資料不變', async () => {
    const s = await setupS2([{ max: 4, approve: 2, pending: 1 }]);
    const dvId = s.byIdx[0];
    const pen = s.pendingOf[dvId][0];
    await ok(call(handleCpEntry, ADMIN, { action: 'reviewEntry', cid: s.cid, enId: pen, decision: 'reject', reason: '名額已滿' }));
    await db().doc('cpClubs/club_s2').delete();
    const dvBefore = await dvData(s, dvId);
    const entryBefore = await entryData(s, pen);
    await fails(revert(s, pen), 'CLUB_NOT_FOUND');
    expect((await entryData(s, pen)).status).toBe(entryBefore.status);
    expect((await dvData(s, dvId)).entryCount).toBe(dvBefore.entryCount);
  });

  it('E5 取消拒絕：組別已達 2 倍上限 → DIVISION_FULL', async () => {
    const s = await setupS2([{ max: 4, approve: 2, pending: 1 }]);
    const dvId = s.byIdx[0];
    const pen = s.pendingOf[dvId][0];
    await ok(call(handleCpEntry, ADMIN, { action: 'reviewEntry', cid: s.cid, enId: pen, decision: 'reject', reason: '名額已滿' }));
    await db().doc(`competitions/${s.cid}/divisions/${dvId}`).update({ entryCount: 8 });  // max*2
    await fails(revert(s, pen), 'DIVISION_FULL');
  });

  it('E6 取消拒絕：刪組中 → DIVISION_REMOVING', async () => {
    const s = await setupS2([{ max: 4, approve: 2, pending: 1 }]);
    const dvId = s.byIdx[0];
    const pen = s.pendingOf[dvId][0];
    await ok(call(handleCpEntry, ADMIN, { action: 'reviewEntry', cid: s.cid, enId: pen, decision: 'reject', reason: '名額已滿' }));
    await db().doc(`competitions/${s.cid}/divisions/${dvId}`).update({ removingAt: new Date() });
    await fails(revert(s, pen), 'DIVISION_REMOVING');
  });

  it('E6b 取消核准：刪組中 → DIVISION_REMOVING，核准數與狀態不變（審查 P3）', async () => {
    const s = await setupS2([{ max: 4, approve: 2 }]);
    const dvId = s.byIdx[0];
    const [A] = s.approvedOf[dvId];
    await db().doc(`competitions/${s.cid}/divisions/${dvId}`).update({ removingAt: new Date() });
    await fails(revert(s, A), 'DIVISION_REMOVING');
    expect((await dvData(s, dvId)).approvedCount).toBe(2);
    expect((await db().doc(`competitions/${s.cid}/entries/${A}`).get()).get('status')).toBe('approved');
  });

  it('E7 待審 → ENTRY_STATE', async () => {
    const s = await setupS2([{ max: 4, approve: 2, pending: 1 }]);
    const dvId = s.byIdx[0];
    const pen = s.pendingOf[dvId][0];
    await fails(revert(s, pen), 'ENTRY_STATE');
  });

  it('E8 已鎖定 → ROSTERS_LOCKED', async () => {
    const s = await setupS2([{ max: 4, approve: 4 }]);
    const [A] = s.approvedOf[s.byIdx[0]];
    await ok(lock(s));
    await fails(revert(s, A), 'ROSTERS_LOCKED');
  });

  it('E9 首場後（兩種）→ COMPETITION_STARTED', async () => {
    const s = await setupS2([{ max: 4, approve: 2, pending: 1 }]);
    const dvId = s.byIdx[0];
    const [A] = s.approvedOf[dvId];
    const pen = s.pendingOf[dvId][0];
    await ok(call(handleCpEntry, ADMIN, { action: 'reviewEntry', cid: s.cid, enId: pen, decision: 'reject', reason: '名額已滿' }));
    const started = makeDeps(20 * DAY + 3_600_000);
    await fails(revert(s, A, ADMIN, started), 'COMPETITION_STARTED');
    await fails(revert(s, pen, ADMIN, started), 'COMPETITION_STARTED');
  });

  it('E10 非主辦 → NOT_HOST', async () => {
    const s = await setupS2([{ max: 4, approve: 2 }]);
    const [A] = s.approvedOf[s.byIdx[0]];
    await fails(revert(s, A, TESTER3), 'NOT_HOST');
  });

  it('E11 共同主辦可以', async () => {
    const s = await setupS2([{ max: 4, approve: 2 }]);
    const [A] = s.approvedOf[s.byIdx[0]];
    await db().doc(`competitions/${s.cid}/staff/tester2`).set({ roles: ['coHost'] });
    expect(await ok(revert(s, A, TESTER2))).toMatchObject({ status: 'pending', from: 'approved' });
  });
});

// ── F. 並行 ──────────────────────────────────────────────────────────────────
describe('預貼籤位：並行', () => {
  beforeEach(async () => { await resetAll(); });

  it('F1 兩位主辦同時指定同空籤位 → 恰一成功、恰一 PRESLOT_CHANGED', async () => {
    for (let i = 0; i < 10; i++) {
      await resetAll();
      const s = await setupS2([{ max: 4, approve: 3 }]);
      const dvId = s.byIdx[0];
      const [A, B] = s.approvedOf[dvId];
      await db().doc(`competitions/${s.cid}/staff/tester2`).set({ roles: ['coHost'] });
      const [r1, r2] = await Promise.all([
        assign(s, dvId, A, 3, 0, ADMIN),
        assign(s, dvId, B, 3, 0, TESTER2)
      ]);
      const okCount = [r1, r2].filter(r => r.ok).length;
      expect(okCount).toBe(1);
      const fail = [r1, r2].find(r => !r.ok)!;
      expect(fail.ok).toBe(false);
      if (!fail.ok) expect(fail.error.reason).toBe('PRESLOT_CHANGED');
      const dv = await dvData(s, dvId);
      expect(Object.keys(dv.preSlots)).toHaveLength(1);
      expect(dv.preSlotsVer).toBe(1);
    }
  }, PARALLEL_TIMEOUT);

  it('F2 同時交叉對調 → 恰一成功、map 值不重複、鍵不重複', async () => {
    for (let i = 0; i < 10; i++) {
      await resetAll();
      const s = await setupS2([{ max: 4, approve: 3 }]);
      const dvId = s.byIdx[0];
      const [A, B, C] = s.approvedOf[dvId];
      await ok(assign(s, dvId, A, 1, 0));
      await ok(assign(s, dvId, B, 2, 1));
      await ok(assign(s, dvId, C, 3, 2));
      await db().doc(`competitions/${s.cid}/staff/tester2`).set({ roles: ['coHost'] });
      const [r1, r2] = await Promise.all([
        assign(s, dvId, A, 2, 3, ADMIN),
        assign(s, dvId, C, 1, 3, TESTER2)
      ]);
      expect([r1, r2].filter(r => r.ok).length).toBe(1);
      const dv = await dvData(s, dvId);
      const vals = Object.values(dv.preSlots);
      expect(new Set(vals).size).toBe(vals.length);
      const keys = Object.keys(dv.preSlots);
      expect(new Set(keys).size).toBe(keys.length);
    }
  }, PARALLEL_TIMEOUT);

  it('F3 對調與鎖定同時送：assign 成功或 ROSTERS_LOCKED；最終一致', async () => {
    for (let i = 0; i < 10; i++) {
      await resetAll();
      const s = await setupS2([{ max: 4, approve: 4 }]);
      const dvId = s.byIdx[0];
      const [A, B] = s.approvedOf[dvId];
      await ok(gen(s, dvId));
      await ok(assign(s, dvId, A, 1, 0));
      await ok(assign(s, dvId, B, 2, 1));
      // 補名單人數要在並行之前做完：它是交易外的批次寫入，一起送會和 assign 的讀取互鎖，
      // 模擬器回 ABORTED 後 SDK 對已關閉的交易重送讀取，最後變成 INVALID_ARGUMENT → INTERNAL
      await meetRosterMin(s.cid);
      const [assignR, lockR] = await Promise.all([
        assign(s, dvId, A, 2, 2),
        lockOnly(s)
      ]);
      if (!assignR.ok) expect(assignR.error.reason).toBe('ROSTERS_LOCKED');
      expect(lockR.ok).toBe(true);
      const comp = (await db().doc(`competitions/${s.cid}`).get()).data();
      expect(comp.rostersLockedAt).not.toBeNull();
      const dv = await dvData(s, dvId);
      expect(dv.schedule.draw).toBeDefined();
      for (const [k, v] of Object.entries(dv.preSlots ?? {})) {
        expect(dv.schedule.draw.slots[Number(k) - 1]).toBe(v);
      }
    }
  }, PARALLEL_TIMEOUT);

  it('F4 指定與取消核准同時送：狀態一致、approvedCount 對齊實際核准數', async () => {
    for (let i = 0; i < 10; i++) {
      await resetAll();
      const s = await setupS2([{ max: 4, approve: 3 }]);
      const dvId = s.byIdx[0];
      const [A] = s.approvedOf[dvId];
      await Promise.all([
        assign(s, dvId, A, 3, 0),
        revert(s, A)
      ]);
      const entry = await entryData(s, A);
      const dv = await dvData(s, dvId);
      if (entry.status === 'pending') {
        expect(Object.values(dv.preSlots ?? {})).not.toContain(A);
      }
      const actualApproved = (await db().collection(`competitions/${s.cid}/entries`).where('dvId', '==', dvId).where('status', '==', 'approved').get()).size;
      expect(dv.approvedCount).toBe(actualApproved);
    }
  }, PARALLEL_TIMEOUT);
});
