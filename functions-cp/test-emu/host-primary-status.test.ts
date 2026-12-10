/**
 * 取消與結束賽事只限主辦或管理員（模擬器）。
 * 對應設計 §4.2 題 1 第 1～6 項。
 * - 個人賽事：協辦取消／結束回 NOT_PRIMARY_HOST；主辦與管理員可執行；協辦仍可延期與恢復。
 * - 俱樂部賽事：目前代表可取消與結束；staff 掛 host 但已卸任代表的人回 NOT_PRIMARY_HOST。
 * - 路人與非主辦者：照舊 NOT_HOST。
 * - 協辦被擋時：主文件沒變、沒有稽核、讀取在預算內。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { adminDb } from '../test-rules/_harness.js';
import { ReadMeter } from '../src/cp/context.js';
import { handleCpHost } from '../src/cp/host.js';
import { ADMIN, TESTER, TESTER2, TESTER3, call, fails, makeDeps, ok, resetAll } from './_cp.js';
import { LATER, later, setupComp } from './_step3.js';

/** 契約上限（與 f1-cancel-end.test.ts 一致）。 */
const END_READ_BUDGET = 5;

async function compOf(cid: string) {
  return (await adminDb().doc(`competitions/${cid}`).get()).data()!;
}

async function audits(cid: string, action: string) {
  const snap = await adminDb().collection(`competitions/${cid}/audits`).get();
  return snap.docs.filter(d => d.get('action') === action);
}

async function addStaff(cid: string, uid: string, roles: string[]) {
  await adminDb().doc(`competitions/${cid}/staff/${uid}`).set({ roles, matchIds: [] });
}

/** 俱樂部賽事：setupComp 建好後改成由 club_t0 主辦（setupComp 已把 TESTER 設為 club_t0 代表；只改測試資料）。 */
async function clubComp() {
  const c = await setupComp(['甲', '乙']);
  await adminDb().doc(`competitions/${c.cid}`).update({ hostType: 'club', hostTeamId: 'club_t0' });
  return c;
}

describe('取消與結束賽事只限主辦或管理員', () => {
  beforeEach(async () => { await resetAll(); });

  it('個人賽事：協辦取消回 NOT_PRIMARY_HOST、主文件沒變、稽核不寫；延期與恢復成功', async () => {
    const c = await setupComp(['甲', '乙'], { host: TESTER });
    await addStaff(c.cid, 'tester2', ['coHost']);

    const before = await compOf(c.cid);
    await fails(call(handleCpHost, TESTER2, {
      action: 'setStatus', cid: c.cid, status: 'cancelled', reason: '協辦想取消'
    }, later()), 'NOT_PRIMARY_HOST');
    const after = await compOf(c.cid);
    expect(after.status).toBe('published');
    expect(after.status).toBe(before.status);
    expect(after.stateVersion).toBe(before.stateVersion);
    expect(await audits(c.cid, 'setStatus')).toHaveLength(0);

    // 協辦仍可延期、延期後恢復（D1 選甲）
    await ok(call(handleCpHost, TESTER2, { action: 'setStatus', cid: c.cid, status: 'postponed', reason: '協辦延期' }, later()));
    expect((await compOf(c.cid)).status).toBe('postponed');
    await ok(call(handleCpHost, TESTER2, { action: 'setStatus', cid: c.cid, status: 'published' }, later()));
    expect((await compOf(c.cid)).status).toBe('published');

    // 主辦、管理員可取消
    await ok(call(handleCpHost, TESTER, { action: 'setStatus', cid: c.cid, status: 'cancelled', reason: '主辦取消' }, later()));
    expect((await compOf(c.cid)).status).toBe('cancelled');

    const c2 = await setupComp(['甲', '乙'], { host: TESTER });
    await ok(call(handleCpHost, ADMIN, { action: 'setStatus', cid: c2.cid, status: 'cancelled', reason: '管理員取消' }, later()));
    expect((await compOf(c2.cid)).status).toBe('cancelled');
  });

  it('個人賽事：協辦 endCompetition 回 NOT_PRIMARY_HOST、讀取在預算內、主文件沒變、稽核不寫', async () => {
    const c = await setupComp(['甲', '乙'], { host: TESTER });
    await addStaff(c.cid, 'tester2', ['coHost']);
    const before = await compOf(c.cid);
    const meter = new ReadMeter();
    await fails(call(handleCpHost, TESTER2, {
      action: 'endCompetition', cid: c.cid, reason: '協辦想結束'
    }, makeDeps(LATER, meter)), 'NOT_PRIMARY_HOST');
    expect(meter.reads).toBeLessThanOrEqual(END_READ_BUDGET);
    const after = await compOf(c.cid);
    expect(after.status).toBe(before.status);
    expect(after.endedAt ?? null).toBeNull();
    expect(after.stateVersion).toBe(before.stateVersion);
    expect(await audits(c.cid, 'endCompetition')).toHaveLength(0);
  });

  it('個人賽事：主辦與管理員可以 endCompetition，讀取和原本相同', async () => {
    const c = await setupComp(['甲', '乙'], { host: TESTER });
    const meter = new ReadMeter();
    const r = await ok<{ endedBy: string }>(call(handleCpHost, TESTER, {
      action: 'endCompetition', cid: c.cid, reason: '主辦結束'
    }, makeDeps(LATER, meter)));
    expect(r.endedBy).toBe('host');
    expect(meter.reads).toBeLessThanOrEqual(END_READ_BUDGET);
    expect((await compOf(c.cid)).endedBy).toBe('host');

    const c2 = await setupComp(['甲', '乙'], { host: TESTER });
    await ok(call(handleCpHost, ADMIN, { action: 'endCompetition', cid: c2.cid, reason: '管理員結束' }, later()));
    expect((await compOf(c2.cid)).endedBy).toBe('host');
  });

  it('俱樂部賽事：目前代表可取消與結束；已卸任的 staff host 回 NOT_PRIMARY_HOST', async () => {
    // 目前代表 TESTER 可取消
    const c = await clubComp();
    await ok(call(handleCpHost, TESTER, { action: 'setStatus', cid: c.cid, status: 'cancelled', reason: '代表取消' }, later()));
    expect((await compOf(c.cid)).status).toBe('cancelled');

    // 目前代表 TESTER 可結束
    const c2 = await clubComp();
    await ok(call(handleCpHost, TESTER, { action: 'endCompetition', cid: c2.cid, reason: '代表結束' }, later()));
    expect((await compOf(c2.cid)).endedBy).toBe('host');

    // staff 掛 host 但不是 club_t0 目前代表：取消、結束都被擋
    const c3 = await clubComp();
    await addStaff(c3.cid, 'tester3', ['host']);
    await fails(call(handleCpHost, TESTER3, {
      action: 'setStatus', cid: c3.cid, status: 'cancelled', reason: '前代表想取消'
    }, later()), 'NOT_PRIMARY_HOST');
    await fails(call(handleCpHost, TESTER3, {
      action: 'endCompetition', cid: c3.cid, reason: '前代表想結束'
    }, later()), 'NOT_PRIMARY_HOST');
    const c3After = await compOf(c3.cid);
    expect(c3After.status).toBe('published');
    expect(c3After.endedAt ?? null).toBeNull();
  });

  it('路人與隊長：取消與結束都回 NOT_HOST', async () => {
    // 個人賽事主辦為 TESTER2，其他人（含 club_a 代表 TESTER）都不是主辦方
    const c = await setupComp(['甲', '乙'], { host: TESTER2 });
    // TESTER3：非任何俱樂部成員（路人）
    await fails(call(handleCpHost, TESTER3, { action: 'setStatus', cid: c.cid, status: 'cancelled', reason: '路人想取消' }, later()), 'NOT_HOST');
    await fails(call(handleCpHost, TESTER3, { action: 'endCompetition', cid: c.cid, reason: '路人想結束' }, later()), 'NOT_HOST');
    // TESTER：club_a 代表（隊長），但非這個個人賽事的主辦方
    await fails(call(handleCpHost, TESTER, { action: 'setStatus', cid: c.cid, status: 'cancelled', reason: '隊長想取消' }, later()), 'NOT_HOST');
    await fails(call(handleCpHost, TESTER, { action: 'endCompetition', cid: c.cid, reason: '隊長想結束' }, later()), 'NOT_HOST');
    // 賽事狀態未變
    expect((await compOf(c.cid)).status).toBe('published');
    expect((await compOf(c.cid)).endedAt ?? null).toBeNull();
  });
});
