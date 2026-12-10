/**
 * 取消與結束賽事只限主辦或管理員。
 * 對照設計 §4.1 L1：改成修正後的預期。
 * - 協辦可延期與恢復；協辦取消、結束回 NOT_PRIMARY_HOST。
 * - 主辦可取消、可手動結束；取消後主辦改不回發布；結束後只有管理員能恢復。
 * - 管理員可取消、可結束。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { closeClients } from '../test-rules/_harness.js';
import { handleCpHost } from '../src/cp/host.js';
import { R, World, createAndPublish, resetWorld, setupScheduled } from './_world.js';

afterEach(async () => { await closeClients(); });

describe('取消與結束賽事只限主辦或管理員', () => {
  it('協辦可延期與恢復，取消由主辦執行', async () => {
    const w = new World();
    await resetWorld(2);
    await createAndPublish(w, { maxTeams: 2 });
    // 協辦延期、恢復：成功
    await w.host(R.co, { action: 'setStatus', status: 'postponed', reason: '協辦延期' }, w.t.reg);
    expect((await w.comp()).status).toBe('postponed');
    await w.host(R.co, { action: 'setStatus', status: 'published' }, w.t.reg);
    expect((await w.comp()).status).toBe('published');
    // 協辦取消：被擋
    await w.fails(handleCpHost, R.co, { action: 'setStatus', cid: w.cid, status: 'cancelled', reason: '協辦取消' }, w.t.reg, 'NOT_PRIMARY_HOST');
    expect((await w.comp()).status).toBe('published');
    // 主辦取消：成功
    await w.host(R.host, { action: 'setStatus', status: 'cancelled', reason: '主辦取消' }, w.t.reg);
    expect((await w.comp()).status).toBe('cancelled');
    // 取消是單向的：主辦改不回發布
    await w.fails(handleCpHost, R.host, { action: 'setStatus', cid: w.cid, status: 'published' }, w.t.reg, 'STATUS_TRANSITION');
    // 對照：同一位協辦仍不能刪除、不能退回籌備
    await w.fails(handleCpHost, R.co, { action: 'delete', cid: w.cid }, w.t.reg, 'NOT_PRIMARY_HOST');

    // 管理員可取消
    const w2 = new World();
    await resetWorld(2);
    await createAndPublish(w2, { maxTeams: 2 });
    await w2.host(R.admin, { action: 'setStatus', status: 'cancelled', reason: '管理員取消' }, w2.t.reg);
    expect((await w2.comp()).status).toBe('cancelled');
  });

  it('手動結束由主辦執行；協辦送出回 NOT_PRIMARY_HOST', async () => {
    const w = new World();
    await resetWorld(4);
    await setupScheduled(w, { teams: 4 });
    // 協辦不能退回籌備
    await w.fails(handleCpHost, R.co, { action: 'unpublish', cid: w.cid, ack: true }, w.t.preMatch, 'NOT_PRIMARY_HOST');
    // 協辦 endCompetition：被擋，主文件沒變
    await w.fails(handleCpHost, R.co, { action: 'endCompetition', cid: w.cid, reason: '協辦提前結束' }, w.t.preMatch, 'NOT_PRIMARY_HOST');
    const stillOpen = await w.comp();
    expect(stillOpen.status).toBe('published');
    expect(stillOpen.endedAt ?? null).toBeNull();
    expect(stillOpen.endedBy ?? null).toBeNull();
    // 主辦 endCompetition：成功
    const r = await w.host<{ endedBy: string }>(R.host, { action: 'endCompetition', reason: '主辦提前結束' }, w.t.preMatch);
    expect(r.endedBy).toBe('host');
    const comp = await w.comp();
    expect(comp.endedBy).toBe('host');
    expect(comp.endReason).toBe('主辦提前結束');
    // 結束後主辦不能再登錄比分、不能恢復（只有管理員能恢復）
    const m = (await w.matches())[0];
    await w.fails(handleCpHost, R.host, {
      action: 'recordResult', cid: w.cid, mtId: m.id, expectedRev: m.rev, score: { home: 1, away: 0 }, confirm: true
    }, w.t.matchDay, 'COMPETITION_ENDED');
    await w.fails(handleCpHost, R.host, { action: 'restoreCompetition', cid: w.cid, reason: '主辦想恢復' }, w.t.matchDay, 'NOT_ADMIN');
    await w.host(R.admin, { action: 'restoreCompetition', reason: '管理員恢復' }, w.t.matchDay);
    expect((await w.comp()).endedAt ?? null).toBeNull();

    // 管理員可結束
    const w2 = new World();
    await resetWorld(4);
    await setupScheduled(w2, { teams: 4 });
    const r2 = await w2.host<{ endedBy: string }>(R.admin, { action: 'endCompetition', reason: '管理員結束' }, w2.t.preMatch);
    expect(r2.endedBy).toBe('host');
    expect((await w2.comp()).endedBy).toBe('host');
  });
});
