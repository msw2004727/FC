/**
 * 第 1 批劇本跑出的現況紀錄與功能缺口；這一批不修程式。
 * - it.fails：現況與預期不符。測試「通過」代表現況還沒改，哪天改了會變紅，提醒拿掉 .fails。
 * - it.todo：功能缺口（不是 bug），等功能做出來再補。
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { closeClients } from '../test-rules/_harness.js';
import { handleCpEntry } from '../src/cp/entry.js';
import { R, World, approve, createAndPublish, registerTeam, resetWorld } from './_world.js';

afterEach(async () => { await closeClients(); });

describe('SIM-K2 鎖定名單不檢查名單人數', () => {
  const w = new World();
  beforeAll(async () => {
    await resetWorld(4);
    await createAndPublish(w, { maxTeams: 2, rosterMin: 2 });
    for (let i = 0; i < 2; i++) { await registerTeam(w, i); await approve(w, i); }
    // 兩隊都沒登錄任何球員、也沒確認名單
  });

  it.fails('名單人數低於下限（rosterMin=2、實際 0 人、未確認）時鎖定應被擋（現況：鎖定成功）', async () => {
    await w.fails(handleCpEntry, R.host, { action: 'lockRosters', cid: w.cid }, w.t.preMatch);
  });

  it('現況紀錄：上一條的鎖定確實成功，兩隊名單仍是 0 人', async () => {
    const comp = await w.comp();
    expect(comp.rostersLockedAt).toBeTruthy();
    const entries = await w.entries();
    expect(entries.filter(e => e.status === 'approved').every(e => Number(e.rosterCount ?? 0) === 0)).toBe(true);
  });
});

describe('功能缺口（不是 bug，等功能做出來再補測）', () => {
  it.todo('盃賽（淘汰賽）：點球勝方應判勝／晉級；現況三種分類都是單組循環，點球只記錄不影響勝負');
  it.todo('盃賽：淘汰賽對陣、季軍戰、分組＋淘汰的賽程產生');
  it.todo('延長賽節次（et1／et2）在記分端可用的流程');
  it.todo('名單鎖定後換隊／補隊的正式動作');
});
