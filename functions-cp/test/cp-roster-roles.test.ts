/**
 * 名單職務同步純函式（不連模擬器）：cpRolesOf、sameCpRoles、rosterPrivatePlan、staffChanged、回填參數。
 */
import { describe, expect, it } from 'vitest';
import {
  CP_ROLES,
  cpRolesOf,
  parseCpRolesBackfillArgs,
  rosterPrivatePlan,
  sameCpRoles,
  staffChanged
} from '../src/cp/roster-roles.js';

const CID = 'cp_' + 'a'.repeat(20);

describe('cpRolesOf', () => {
  it('固定順序、白名單、去重；非陣列當空', () => {
    expect(CP_ROLES).toEqual(['host', 'coHost', 'referee', 'scorer']);
    expect(cpRolesOf(['scorer', 'referee', 'coHost', 'host'])).toEqual(['host', 'coHost', 'referee', 'scorer']);
    expect(cpRolesOf(['scorer', 'admin', 'x', 'scorer', 1, null, 'Host'])).toEqual(['scorer']);
    expect(cpRolesOf(undefined)).toEqual([]);
    expect(cpRolesOf('host')).toEqual([]);
    expect(cpRolesOf({ 0: 'host' })).toEqual([]);
  });
});

describe('sameCpRoles', () => {
  it('目標空時只有欄位不存在才算相同；否則逐項相同', () => {
    expect(sameCpRoles(undefined, [])).toBe(true);
    expect(sameCpRoles([], [])).toBe(false);
    expect(sameCpRoles(null, [])).toBe(false);
    expect(sameCpRoles(['host'], ['host'])).toBe(true);
    expect(sameCpRoles(['scorer', 'host'], ['host', 'scorer'])).toBe(false);
    expect(sameCpRoles(['host'], ['host', 'scorer'])).toBe(false);
    expect(sameCpRoles(undefined, ['host'])).toBe(false);
  });
});

describe('rosterPrivatePlan', () => {
  it('只有 uid 有變才同步', () => {
    expect(rosterPrivatePlan(null, { uid: 'u1' })).toEqual({ kind: 'sync', uid: 'u1' });
    expect(rosterPrivatePlan({ uid: null }, { uid: 'u1' })).toEqual({ kind: 'sync', uid: 'u1' });
    expect(rosterPrivatePlan({ uid: 'u0' }, { uid: 'u1' })).toEqual({ kind: 'sync', uid: 'u1' });
  });
  it('刪除、uid 變 null、代填 null、其他欄位變動都略過', () => {
    expect(rosterPrivatePlan({ uid: 'u1' }, null)).toEqual({ kind: 'skip' });
    expect(rosterPrivatePlan(null, null)).toEqual({ kind: 'skip' });
    expect(rosterPrivatePlan({ uid: 'u1' }, { uid: null })).toEqual({ kind: 'skip' });
    expect(rosterPrivatePlan(null, { uid: null })).toEqual({ kind: 'skip' });
    expect(rosterPrivatePlan(null, {})).toEqual({ kind: 'skip' });
    expect(rosterPrivatePlan({ uid: 'u1', note: 'a' }, { uid: 'u1', note: 'b' })).toEqual({ kind: 'skip' });
    expect(rosterPrivatePlan({ uid: 'u1' }, { uid: 'u1', numberSource: 'edited' })).toEqual({ kind: 'skip' });
  });
  it('uid 形狀不對回 bad', () => {
    expect(rosterPrivatePlan(null, { uid: 'a/b' })).toEqual({ kind: 'bad', reason: 'uid' });
    expect(rosterPrivatePlan(null, { uid: 'x'.repeat(129) })).toEqual({ kind: 'bad', reason: 'uid' });
    expect(rosterPrivatePlan(null, { uid: 123 })).toEqual({ kind: 'bad', reason: 'uid' });
  });
});

describe('staffChanged', () => {
  it('正規化後的職務前後相同就不同步', () => {
    expect(staffChanged({ roles: ['host'] }, { roles: ['host'], displayName: null })).toBe(false);
    expect(staffChanged({ roles: ['scorer', 'host'] }, { roles: ['host', 'scorer'] })).toBe(false);
    expect(staffChanged({ roles: ['scorer'] }, { roles: ['scorer', 'x'] })).toBe(false);
    expect(staffChanged(null, { roles: [] })).toBe(false);
    expect(staffChanged(null, { roles: ['host'] })).toBe(true);
    expect(staffChanged({ roles: ['scorer'] }, null)).toBe(true);
    expect(staffChanged({ roles: ['host'] }, { roles: ['coHost'] })).toBe(true);
  });
});

describe('parseCpRolesBackfillArgs', () => {
  it('預設 dry-run', () => {
    expect(parseCpRolesBackfillArgs([], {})).toEqual({ apply: false, cids: null, confirmCount: null });
  });
  it('apply 一定要 confirm-count；confirm-count 不能單獨用', () => {
    expect(() => parseCpRolesBackfillArgs(['--apply'], {})).toThrow('APPLY_REQUIRES_CONFIRM_COUNT');
    expect(() => parseCpRolesBackfillArgs(['--confirm-count', '3'], {})).toThrow('CONFIRM_COUNT_REQUIRES_APPLY');
    expect(parseCpRolesBackfillArgs(['--apply', '--confirm-count', '3'], {})).toEqual({ apply: true, cids: null, confirmCount: 3 });
    expect(() => parseCpRolesBackfillArgs(['--apply', '--confirm-count', '-1'], {})).toThrow('INVALID_CONFIRM_COUNT');
  });
  it('cid 形狀、未知旗標、金鑰檔', () => {
    expect(parseCpRolesBackfillArgs(['--cid', `${CID},${CID}`], {}).cids).toEqual([CID]);
    expect(() => parseCpRolesBackfillArgs(['--cid', 'bad'], {})).toThrow('INVALID_CID');
    expect(() => parseCpRolesBackfillArgs(['--cid'], {})).toThrow('MISSING_CID');
    expect(() => parseCpRolesBackfillArgs(['--write'], {})).toThrow('UNKNOWN_FLAG');
    expect(() => parseCpRolesBackfillArgs([], { GOOGLE_APPLICATION_CREDENTIALS: 'k.json' })).toThrow('KEY_FILE_NOT_ALLOWED');
  });
});
