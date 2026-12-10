/**
 * 名單職務同步純函式（俱樂部職位）：clubRoleOf、sameClubRole、compLive、clubRoleChangedUids。
 */
import { describe, expect, it } from 'vitest';
import {
  clubRoleChangedUids,
  clubRoleOf,
  compLive,
  sameClubRole
} from '../src/cp/roster-roles.js';

describe('clubRoleOf', () => {
  it('優先序：captain > leader > coach', () => {
    expect(clubRoleOf({ captainUids: ['u1'] }, 'u1')).toBe('captain');
    expect(clubRoleOf({ leaderUids: ['u1'] }, 'u1')).toBe('leader');
    expect(clubRoleOf({ coachUids: ['u1'] }, 'u1')).toBe('coach');
    expect(clubRoleOf({ captainUids: ['u2'], leaderUids: ['u1'], coachUids: ['u1'] }, 'u1')).toBe('leader');
    expect(clubRoleOf({ captainUids: ['u1'], leaderUids: ['u1'], coachUids: ['u1'] }, 'u1')).toBe('captain');
  });
  it('非陣列當空；找不到或文件不存在回 null', () => {
    expect(clubRoleOf({ captainUids: 'string' }, 'u1')).toBe(null);
    expect(clubRoleOf({ captainUids: undefined }, 'u1')).toBe(null);
    expect(clubRoleOf({ captainUids: { 0: 'u1' } }, 'u1')).toBe(null);
    expect(clubRoleOf({}, 'u1')).toBe(null);
    expect(clubRoleOf({ captainUids: ['u1'] }, 'u2')).toBe(null);
    expect(clubRoleOf(null, 'u1')).toBe(null);
    expect(clubRoleOf(undefined, 'u1')).toBe(null);
  });
});

describe('sameClubRole', () => {
  it('next null：現值不是三值之一才算相同', () => {
    expect(sameClubRole(undefined, null)).toBe(true);
    expect(sameClubRole(null, null)).toBe(true);
    expect(sameClubRole('other', null)).toBe(true);
    expect(sameClubRole(42, null)).toBe(true);
    expect(sameClubRole('captain', null)).toBe(false);
    expect(sameClubRole('leader', null)).toBe(false);
    expect(sameClubRole('coach', null)).toBe(false);
  });
  it('next 有值：逐值相同', () => {
    expect(sameClubRole('captain', 'captain')).toBe(true);
    expect(sameClubRole('leader', 'captain')).toBe(false);
    expect(sameClubRole(undefined, 'coach')).toBe(false);
    expect(sameClubRole('captain', 'coach')).toBe(false);
  });
});

describe('compLive', () => {
  it('endedAt 有值 → 不 live', () => {
    expect(compLive({ endedAt: { __ts: 1 } })).toBe(false);
  });
  it('deletingAt 有值（truthy）→ 不 live', () => {
    expect(compLive({ deletingAt: { __ts: 1 } })).toBe(false);
    expect(compLive({ deletingAt: true })).toBe(false);
  });
  it('null/undefined 文件 → 不 live', () => {
    expect(compLive(null)).toBe(false);
    expect(compLive(undefined)).toBe(false);
  });
  it('兩者都空 → live', () => {
    expect(compLive({})).toBe(true);
    expect(compLive({ endedAt: null })).toBe(true);
    expect(compLive({ endedAt: null, deletingAt: null })).toBe(true);
    expect(compLive({ endedAt: null, deletingAt: false })).toBe(true);
  });
});

describe('clubRoleChangedUids', () => {
  it('建立（before null）＝ after 全部；刪除（after null）＝ before 全部', () => {
    expect(clubRoleChangedUids(null, { captainUids: ['u1'], leaderUids: ['u2'] })).toEqual(['u1', 'u2']);
    expect(clubRoleChangedUids({ coachUids: ['u1'] }, null)).toEqual(['u1']);
  });
  it('升職 coach→leader', () => {
    expect(clubRoleChangedUids({ coachUids: ['u1'] }, { leaderUids: ['u1'] })).toEqual(['u1']);
  });
  it('移除', () => {
    expect(clubRoleChangedUids({ captainUids: ['u1', 'u2'] }, { captainUids: ['u1'] })).toEqual(['u2']);
  });
  it('無變化回 []', () => {
    expect(clubRoleChangedUids({ captainUids: ['u1'] }, { captainUids: ['u1'] })).toEqual([]);
    expect(clubRoleChangedUids({ captainUids: ['u1'], coachUids: ['u2'] }, { coachUids: ['u2'], captainUids: ['u1'] })).toEqual([]);
    expect(clubRoleChangedUids(null, null)).toEqual([]);
  });
  it('非法 uid 過濾', () => {
    expect(clubRoleChangedUids(null, { captainUids: ['u/1', 123, '', 'ok', 'x'.repeat(129)] })).toEqual(['ok']);
  });
  it('同一人從 captainUids 移到 coachUids', () => {
    expect(clubRoleChangedUids({ captainUids: ['u1'] }, { coachUids: ['u1'] })).toEqual(['u1']);
  });
});
