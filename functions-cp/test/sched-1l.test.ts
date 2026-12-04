/**
 * 排賽程 1L 純測（不需模擬器）：generateSchedule 的 lockRosters、unlockRosters 的 clearSchedule 參數驗證。
 * 型別錯誤要在進交易前就擋下：deps.db 一碰就丟錯，證明沒有任何讀寫。
 */
import { describe, expect, it } from 'vitest';
import type { CpDeps } from '../src/cp/context.js';
import { ENTRY_ACTIONS } from '../src/cp/entry.js';
import { MATCH_HOST_ACTIONS } from '../src/cp/match-host.js';

const CID = 'cp_' + 'a'.repeat(20);
const DVID = 'dv_' + 'b'.repeat(20);
const untouchable = new Proxy({}, { get() { throw new Error('不應碰到資料庫'); } });
const deps = { db: untouchable, mainDb: untouchable, now: () => new Date() } as unknown as CpDeps;
const caller = { uid: 'u1', role: null };
const gate = { isPublic: true, privileged: false, bannedWords: [], ageNoLimitSkip: false };

function gen(over: Record<string, unknown>) {
  return MATCH_HOST_ACTIONS.generateSchedule(deps, caller, gate, {
    action: 'generateSchedule', cid: CID, dvId: DVID, legs: 1, matchMinutes: 20,
    days: [{ date: '2026-12-05', start: '08:00', end: '12:00' }], venueIdx: [0], ...over
  });
}

function unlock(over: Record<string, unknown>) {
  return ENTRY_ACTIONS.unlockRosters(deps, caller, gate, { action: 'unlockRosters', cid: CID, reason: '補登球員', ...over });
}

describe('generateSchedule lockRosters 參數', () => {
  it.each([['字串', 'true'], ['數字', 1], ['物件', {}], ['陣列', [true]]])('非布林（%s）→ FIELD_TYPE（field lockRosters）', async (_l, v) => {
    await expect(gen({ lockRosters: v })).rejects.toMatchObject({ reason: 'FIELD_TYPE', params: { field: 'lockRosters' } });
  });
  it('dryRun 與 lockRosters 一起帶時型別錯照樣擋', async () => {
    await expect(gen({ dryRun: true, lockRosters: 'yes' })).rejects.toMatchObject({ reason: 'FIELD_TYPE', params: { field: 'lockRosters' } });
  });
  // 測試同步更新（籤位模型 S3）：午休參數已併入 generateSchedule（1b），改驗「未知鍵仍擋」與「午休只給一個」
  it('未知鍵仍回 UNKNOWN_FIELD（expectTeams 不收，顧問 §3.1099 第 5 點）', async () => {
    await expect(gen({ lockRosters: true, expectTeams: 4 })).rejects.toMatchObject({ reason: 'UNKNOWN_FIELD', params: { field: 'expectTeams' } });
  });
  it('S3 起收午休；只給 breakStart → FIELD_REQUIRED（field breakEnd），進交易前就擋', async () => {
    await expect(gen({ lockRosters: true, breakStart: '12:00' })).rejects.toMatchObject({ reason: 'FIELD_REQUIRED', params: { field: 'breakEnd' } });
  });
});

describe('unlockRosters clearSchedule 參數', () => {
  it.each([['字串', 'true'], ['數字', 0], ['物件', {}]])('非布林（%s）→ FIELD_TYPE（field clearSchedule）', async (_l, v) => {
    await expect(unlock({ clearSchedule: v })).rejects.toMatchObject({ reason: 'FIELD_TYPE', params: { field: 'clearSchedule' } });
  });
  it('其他未知鍵仍回 UNKNOWN_FIELD', async () => {
    await expect(unlock({ clearSchedule: true, force: true })).rejects.toMatchObject({ reason: 'UNKNOWN_FIELD', params: { field: 'force' } });
  });
  it('原因仍必填（先於 clearSchedule 檢查）', async () => {
    await expect(ENTRY_ACTIONS.unlockRosters(deps, caller, gate, { action: 'unlockRosters', cid: CID, clearSchedule: true }))
      .rejects.toMatchObject({ params: { field: 'reason' } });
  });
});
