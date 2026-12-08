/**
 * 休息／活動時段（站長 12-08，sched-named-breaks design §1、§8）模擬器測試：
 * generateSchedule 的 breaks 驗證、dryRun 回傳、存進 divisions.schedule.breaks；shiftMatchDay 整天平移時段跟著搬。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { adminDb } from '../test-rules/_harness.js';
import { handleCpHost } from '../src/cp/host.js';
import { addDaysYmd } from '../src/cp/schedule-flex.js';
import { ADMIN, call, fails, ok, resetAll, setBannedWords } from './_cp.js';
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
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ breaks: [ok1], breakStart: '12:00', breakEnd: '13:00' }, 'FIELD_RANGE'],
      [{ breaks: [seg(other, '10:00', '10:30', '休息')] }, 'FIELD_RANGE'],
      [{ breaks: [ok1, seg(d, '10:20', '11:00', '合照')] }, 'FIELD_RANGE'],
      [{ breaks: ['09', '10', '11', '12', '13'].map(h => seg(d, `${h}:00`, `${h}:30`, '休息')) }, 'FIELD_RANGE'],
      [{ breaks: Array.from({ length: 21 }, (_, i) => seg(d, `${String(5 + Math.floor(i / 2)).padStart(2, '0')}:${i % 2 ? '30' : '00'}`, `${String(5 + Math.floor(i / 2)).padStart(2, '0')}:${i % 2 ? '45' : '15'}`, '休息')) }, 'FIELD_RANGE'],
      [{ breaks: [seg(d, '10:30', '10:30', '休息')] }, 'FIELD_RANGE'],
      [{ breaks: [seg(d, '10:00', '10:30', '   ')] }, 'FIELD_REQUIRED'],
      [{ breaks: [seg(d, '10:00', '10:30', '一二三四五六七八九十一')] }, 'FIELD_LENGTH'],
      [{ breaks: [seg(d, '10:00', '10:30', '官方合照')] }, 'BANNED_WORD'],
      [{ breaks: [{ ...ok1, extra: 1 }] }, 'UNKNOWN_FIELD'],
      [{ breaks: [seg(d, '9:00', '10:30', '休息')] }, 'FIELD_FORMAT'],
      [{ breaks: ok1 }, 'FIELD_TYPE'],
      [{ breaks: [{ ...ok1, label: 3 }] }, 'FIELD_REQUIRED']
    ];
    for (const [over, code] of cases) await fails(gen(c, { dryRun: true, ...over }), code);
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
