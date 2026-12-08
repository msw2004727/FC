/**
 * 休息／活動時段（站長 12-08，sched-named-breaks design §1、§8）模擬器測試：
 * generateSchedule 的 breaks 驗證、dryRun 回傳、存進 divisions.schedule.breaks；shiftMatchDay 整天平移時段跟著搬。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '../test-rules/_harness.js';
import { handleCpHost } from '../src/cp/host.js';
import { addDaysYmd } from '../src/cp/schedule-flex.js';
import { ADMIN, call, fails, makeDeps, ok, resetAll, setBannedWords } from './_cp.js';
import { generate, matchesOf, scheduleInput, setupComp, taipeiYmd, type Comp } from './_step3.js';

const dvData = async (c: Comp) => (await adminDb().doc(`competitions/${c.cid}/divisions/${c.dvId}`).get()).data()!;
const gen = (c: Comp, over: Record<string, unknown>) => call(handleCpHost, ADMIN, scheduleInput(c, over));
const seg = (date: string, start: string, end: string, label: string) => ({ date, start, end, label });

async function auditsOf(cid: string, action: string) {
  const s = await adminDb().collection(`competitions/${cid}/audits`).where('action', '==', action).get();
  return s.docs.map(d => d.get('details') as Record<string, unknown>);
}

describe('休息／活動時段：generateSchedule', () => {
  let c: Comp;
  beforeEach(async () => {
    await resetAll();
    c = await setupComp(['甲', '乙', '丙', '丁']);
  });

  it('dryRun 回清理後、排序好的 breaks，perDay 不帶 am／pm；正式產生存進 schedule.breaks、不寫舊午休欄位；重排沒給就拿掉', async () => {
    const d = c.days[0]!;
    const breaks = [seg(d, '13:30', '14:00', ' 頒獎、撤場 '), seg(d, '10:45', '11:05', '四隊　大合照')];
    const p = await ok<any>(gen(c, { dryRun: true, breaks }));
    expect(p.breaks).toEqual([seg(d, '10:45', '11:05', '四隊 大合照'), seg(d, '13:30', '14:00', '頒獎、撤場')]);
    for (const x of p.perDay) expect(Object.keys(x).sort()).toEqual(['date', 'n']);
    const span = 20 * 60_000;
    for (const r of p.rows) {
      if (taipeiYmd(r.at) !== d) continue;
      for (const b of p.breaks) {
        expect(r.at + span <= Date.parse(`${d}T${b.start}:00+08:00`) || r.at >= Date.parse(`${d}T${b.end}:00+08:00`)).toBe(true);
      }
    }
    await generate(c, ADMIN, { breaks });
    const dv = await dvData(c);
    expect(dv.schedule.breaks).toEqual(p.breaks);
    expect(dv.schedule.breakStart).toBeUndefined();
    expect(dv.schedule.breakEnd).toBeUndefined();
    await ok(gen(c, {}));
    expect((await dvData(c)).schedule.breaks).toBeUndefined();
  });

  it('空陣列等同沒給；舊格式 breakStart／breakEnd 照舊（存舊欄位、perDay 帶 am／pm、不回 breaks）', async () => {
    const none = await ok<any>(gen(c, { dryRun: true }));
    const empty = await ok<any>(gen(c, { dryRun: true, breaks: [] }));
    expect(empty).toEqual(none);
    const legacy = await ok<any>(gen(c, { dryRun: true, breakStart: '12:00', breakEnd: '13:00' }));
    expect(legacy).not.toHaveProperty('breaks');
    expect(legacy.perDay.some((x: any) => 'am' in x)).toBe(true);
    await generate(c, ADMIN, { breakStart: '12:00', breakEnd: '13:00' });
    const dv = await dvData(c);
    expect(dv.schedule).toMatchObject({ breakStart: '12:00', breakEnd: '13:00' });
    expect(dv.schedule.breaks).toBeUndefined();
  });

  it('驗證：與舊午休互斥、日期不在比賽日、重疊、一天超過 4 段、超過 20 段、名稱空白／超過 10 字／禁用詞、多餘欄位、型別錯', async () => {
    await setBannedWords(['官方']);
    const d = c.days[0]!;
    const other = addDaysYmd(c.days[c.days.length - 1]!, 30)!;
    const ok1 = seg(d, '10:00', '10:30', '休息');
    // 同為 FIELD_RANGE 的幾條再比 params，確定擋下的是那一條（Opus 交叉審 P3-9）
    const cases: Array<[Record<string, unknown>, string, Record<string, unknown>?]> = [
      [{ breaks: [ok1], breakStart: '12:00', breakEnd: '13:00' }, 'FIELD_RANGE', { field: 'breaks', reason: 'exclusive' }],
      [{ breaks: [seg(other, '10:00', '10:30', '休息')] }, 'FIELD_RANGE', { field: 'breaks.0.date' }],
      [{ breaks: [ok1, seg(d, '10:20', '11:00', '合照')] }, 'FIELD_RANGE', { field: 'breaks', reason: 'overlap' }],
      [{ breaks: ['09', '10', '11', '12', '13'].map(h => seg(d, `${h}:00`, `${h}:30`, '休息')) }, 'FIELD_RANGE', { field: 'breaks', max: 4 }],
      [{ breaks: Array.from({ length: 21 }, (_, i) => seg(d, `${String(5 + Math.floor(i / 2)).padStart(2, '0')}:${i % 2 ? '30' : '00'}`, `${String(5 + Math.floor(i / 2)).padStart(2, '0')}:${i % 2 ? '45' : '15'}`, '休息')) }, 'FIELD_RANGE', { field: 'breaks', max: 20 }],
      [{ breaks: [seg(d, '10:30', '10:30', '休息')] }, 'FIELD_RANGE', { field: 'breaks.0' }],
      [{ breaks: [seg(d, '10:00', '10:30', '   ')] }, 'FIELD_REQUIRED'],
      [{ breaks: [seg(d, '10:00', '10:30', '一二三四五六七八九十一')] }, 'FIELD_LENGTH'],
      [{ breaks: [seg(d, '10:00', '10:30', '官方合照')] }, 'BANNED_WORD'],
      [{ breaks: [{ ...ok1, extra: 1 }] }, 'UNKNOWN_FIELD'],
      [{ breaks: [seg(d, '9:00', '10:30', '休息')] }, 'FIELD_FORMAT'],
      [{ breaks: ok1 }, 'FIELD_TYPE'],
      [{ breaks: [{ ...ok1, label: 3 }] }, 'FIELD_REQUIRED']
    ];
    for (const [over, code, params] of cases) {
      const out = await gen(c, { dryRun: true, ...over });
      await fails(Promise.resolve(out), code);
      if (params && !out.ok) expect(out.error.params, JSON.stringify(over).slice(0, 80)).toEqual(params);
    }
    // 首尾相接、正好 10 字、正好 4 段可以
    await ok(gen(c, { dryRun: true, breaks: [
      seg(d, '10:00', '10:30', '一二三四五六七八九十'), seg(d, '10:30', '11:00', '合照'), seg(d, '12:00', '13:00', '午休'), seg(d, '18:00', '19:00', '頒獎')
    ] }));
  });
});

describe('休息／活動時段：shiftMatchDay 整天平移', () => {
  beforeEach(async () => { await resetAll(); });

  it('搬走那天的段跟著改到新日期（時刻、名稱不變），其他天的段不動；稽核記 breaksShifted', async () => {
    const c = await setupComp(['甲', '乙', '丙', '丁']);
    const fromDate = c.days[0]!;
    const keep = c.days.length > 1 ? c.days[c.days.length - 1]! : null;
    const breaks = [seg(fromDate, '10:45', '11:05', '合照'), ...(keep ? [seg(keep, '12:00', '13:00', '午休')] : [])];
    await generate(c, ADMIN, { breaks });
    expect((await matchesOf(c)).some(m => taipeiYmd((m.kickoffAt as any).toMillis()) === fromDate)).toBe(true);
    const toDate = addDaysYmd(fromDate, 10)!;
    await ok(call(handleCpHost, ADMIN, { action: 'shiftMatchDay', cid: c.cid, fromDate, toDate, reason: '大雨順延' }));
    const expected = [seg(toDate, '10:45', '11:05', '合照'), ...(keep ? [seg(keep, '12:00', '13:00', '午休')] : [])]
      .sort((a, b) => (a.date + a.start < b.date + b.start ? -1 : 1));
    expect((await dvData(c)).schedule.breaks).toEqual(expected);
    const audit = await auditsOf(c.cid, 'shiftMatchDay');
    expect(audit[0]).toMatchObject({ fromDate, toDate, breaksShifted: 1 });
  });

  it('toDate 原本就有段：重疊的那段留原日不搬，不重疊的照搬；存檔同日不重疊、稽核記 breaksKept（Opus P3-1、Flash P1）', async () => {
    const c = await setupComp(['甲', '乙', '丙', '丁']);
    const fromDate = c.days[0]!;
    const toDate = addDaysYmd(fromDate, 10)!;
    // 先排好再把 toDate 的段寫進組別（toDate 不是比賽日，generateSchedule 不收；模擬之前那天已有活動）
    await generate(c, ADMIN, { breaks: [seg(fromDate, '10:45', '11:05', '合照'), seg(fromDate, '13:30', '14:00', '頒獎')] });
    const ref = adminDb().doc(`competitions/${c.cid}/divisions/${c.dvId}`);
    const cur = (await ref.get()).get('schedule.breaks');
    await ref.update({ 'schedule.breaks': [...cur, seg(toDate, '10:30', '11:00', '開幕')] });
    await ok(call(handleCpHost, ADMIN, { action: 'shiftMatchDay', cid: c.cid, fromDate, toDate, reason: '大雨順延' }));
    expect((await dvData(c)).schedule.breaks).toEqual([
      seg(fromDate, '10:45', '11:05', '合照'), seg(toDate, '10:30', '11:00', '開幕'), seg(toDate, '13:30', '14:00', '頒獎')
    ]);
    expect((await auditsOf(c.cid, 'shiftMatchDay'))[0]).toMatchObject({ breaksShifted: 1, breaksKept: 1 });
  });

  // 原日第一場改成 status、時鐘撥到第一場開賽後，再整天順延；回傳順延後的組別時段
  async function shiftAfterFirst(status: string) {
    const c = await setupComp(['甲', '乙', '丙', '丁']);
    const fromDate = c.days[0]!;
    const toDate = addDaysYmd(fromDate, 10)!;
    await generate(c, ADMIN, {});
    const day1 = (await matchesOf(c)).filter(m => taipeiYmd((m.kickoffAt as any).toMillis()) === fromDate)
      .sort((a, b) => (a.kickoffAt as any).toMillis() - (b.kickoffAt as any).toMillis());
    expect(day1.length).toBeGreaterThanOrEqual(2);
    const k0 = (day1[0]!.kickoffAt as any).toMillis() as number;
    await adminDb().doc(`competitions/${c.cid}/matches/${day1[0]!.id}`).update({ status });
    const hm = (ms: number) => new Date(ms + 8 * 3600_000).toISOString().slice(11, 16);
    const firstMoved = (day1[1]!.kickoffAt as any).toMillis() as number;
    const open = seg(fromDate, '00:00', hm(firstMoved), '開幕');
    const award = seg(fromDate, '23:00', '23:30', '頒獎');
    await adminDb().doc(`competitions/${c.cid}/divisions/${c.dvId}`).update({ 'schedule.breaks': [open, award] });
    const deps = { ...makeDeps(), now: () => new Date(k0 + 60_000) };
    await ok(call(handleCpHost, ADMIN, { action: 'shiftMatchDay', cid: c.cid, fromDate, toDate, reason: '大雨順延' }, deps));
    return { got: (await dvData(c)).schedule.breaks, open, award, toDate };
  }

  it('原日還有已賽完的場次（只順延後段）：已經過去的段留原日，最早被搬場次之後的段才搬（Opus P3-2）', async () => {
    const { got, open, award, toDate } = await shiftAfterFirst('finished');
    expect(got).toEqual([open, { ...award, date: toDate }]);
  });

  it('原日留下的是取消的場次：不算已賽完，整天的段照搬（Opus 複審 P3-1）', async () => {
    const { got, open, award, toDate } = await shiftAfterFirst('cancelled');
    expect(got).toEqual([{ ...open, date: toDate }, { ...award, date: toDate }]);
  });

  it('最早被搬的是過午夜場（原日還有已賽完場次）：當天段全部留原日、不寫組別（Opus 快審 P3-a）', async () => {
    const c = await setupComp(['甲', '乙', '丙', '丁']);
    const fromDate = c.days[0]!;
    const toDate = addDaysYmd(fromDate, 10)!;
    await generate(c, ADMIN, {});
    const day1 = (await matchesOf(c)).filter(m => taipeiYmd((m.kickoffAt as any).toMillis()) === fromDate)
      .sort((a, b) => (a.kickoffAt as any).toMillis() - (b.kickoffAt as any).toMillis());
    expect(day1.length).toBeGreaterThanOrEqual(2);
    expect(day1.length).toBeLessThanOrEqual(6);
    const k0 = (day1[0]!.kickoffAt as any).toMillis() as number;
    await adminDb().doc(`competitions/${c.cid}/matches/${day1[0]!.id}`).update({ status: 'finished' });
    // 其餘場次改到隔天凌晨 00:30 起（仍屬同一比賽日，窗到隔天 05:00）
    const midnight = Date.parse(`${addDaysYmd(fromDate, 1)}T00:30:00+08:00`);
    for (const [i, m] of day1.slice(1).entries()) {
      await adminDb().doc(`competitions/${c.cid}/matches/${m.id}`).update({ kickoffAt: Timestamp.fromMillis(midnight + i * 40 * 60_000) });
    }
    const breaks = [seg(fromDate, '12:00', '13:00', '午休'), seg(fromDate, '23:00', '23:30', '頒獎')];
    await adminDb().doc(`competitions/${c.cid}/divisions/${c.dvId}`).update({ 'schedule.breaks': breaks });
    const before = await dvData(c);
    const deps = { ...makeDeps(), now: () => new Date(k0 + 60_000) };
    const r = await ok<any>(call(handleCpHost, ADMIN, { action: 'shiftMatchDay', cid: c.cid, fromDate, toDate, reason: '大雨順延' }, deps));
    expect(r.moved).toBe(day1.length - 1);
    const after = await dvData(c);
    expect(after.schedule.breaks).toEqual(breaks);
    expect(after.updatedAt.toMillis()).toBe(before.updatedAt.toMillis());
  });

  it('目標日已有 4 段：搬不過去的段留原日、組別不寫；稽核與回傳帶 breaksKept（Opus 快審 P3-a）', async () => {
    const c = await setupComp(['甲', '乙', '丙', '丁']);
    const fromDate = c.days[0]!;
    const toDate = addDaysYmd(fromDate, 10)!;
    await generate(c, ADMIN, {});
    const full = ['08', '09', '11', '12'].map(h => seg(toDate, `${h}:00`, `${h}:30`, '活動'));
    const breaks = [seg(fromDate, '15:00', '15:30', '合照'), ...full];
    const ref = adminDb().doc(`competitions/${c.cid}/divisions/${c.dvId}`);
    await ref.update({ 'schedule.breaks': breaks });
    const before = await dvData(c);
    const r = await ok<any>(call(handleCpHost, ADMIN, { action: 'shiftMatchDay', cid: c.cid, fromDate, toDate, reason: '大雨順延' }));
    expect(r.breaksKept).toBe(1);
    const after = await dvData(c);
    expect(after.schedule.breaks).toEqual(breaks);
    expect(after.updatedAt.toMillis()).toBe(before.updatedAt.toMillis());
    const audit = (await auditsOf(c.cid, 'shiftMatchDay'))[0]!;
    expect(audit).toMatchObject({ breaksKept: 1 });
    expect(audit).not.toHaveProperty('breaksShifted');
  });

  it('組別沒有 breaks（或只有舊午休）：平移不寫組別、稽核不帶 breaksShifted', async () => {
    const c = await setupComp(['甲', '乙', '丙', '丁']);
    await generate(c, ADMIN, { breakStart: '12:00', breakEnd: '13:00' });
    const before = await dvData(c);
    const fromDate = c.days[0]!;
    await ok(call(handleCpHost, ADMIN, { action: 'shiftMatchDay', cid: c.cid, fromDate, toDate: addDaysYmd(fromDate, 10)!, reason: '大雨順延' }));
    const after = await dvData(c);
    expect(after.updatedAt.toMillis()).toBe(before.updatedAt.toMillis());
    expect(after.schedule).toEqual(before.schedule);
    const audit = await auditsOf(c.cid, 'shiftMatchDay');
    expect(audit[0]).not.toHaveProperty('breaksShifted');
  });
});
