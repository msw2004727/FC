/**
 * 顧問 §3.799 政策②：移除共同主辦時撤銷他發出、尚未使用的記分員邀請（純函式，不需模擬器）。
 */
import { describe, expect, it } from 'vitest';
import { revocableOnCoHostRemoval, stampScoreInviteIssuer } from '../src/cp/staff-host.js';

const iv = (fields: Record<string, unknown>) => ({ get: (f: string) => fields[f] });

describe('stampScoreInviteIssuer：只有共同主辦發的記分員邀請記發邀請者', () => {
  it('共同主辦（非主辦、staff 含 coHost）→ 記', () => {
    expect(stampScoreInviteIssuer(false, ['coHost'])).toBe(true);
    expect(stampScoreInviteIssuer(false, ['coHost', 'scorer'])).toBe(true);
  });
  it('主辦、俱樂部代表、管理員（primary）→ 不記', () => {
    expect(stampScoreInviteIssuer(true, ['host'])).toBe(false);
    expect(stampScoreInviteIssuer(true, [])).toBe(false);
    // primary 永遠不記，即使 staff 帶 coHost
    expect(stampScoreInviteIssuer(true, ['coHost'])).toBe(false);
  });
  it('非主辦但沒有 coHost（例如俱樂部賽事 staff 上的 host）→ 不記', () => {
    expect(stampScoreInviteIssuer(false, ['host'])).toBe(false);
    expect(stampScoreInviteIssuer(false, [])).toBe(false);
  });
});

describe('revocableOnCoHostRemoval：只撤 open 且 issuer 為 coHost 的邀請', () => {
  it('open＋coHost → 撤', () => {
    expect(revocableOnCoHostRemoval(iv({ status: 'open', issuer: 'coHost' }))).toBe(true);
  });
  it('已使用、已撤銷 → 不動', () => {
    expect(revocableOnCoHostRemoval(iv({ status: 'used', issuer: 'coHost' }))).toBe(false);
    expect(revocableOnCoHostRemoval(iv({ status: 'revoked', issuer: 'coHost' }))).toBe(false);
  });
  it('以主辦身分發的（issuer host／clubRep／admin 或沒有 issuer）→ 不動', () => {
    for (const issuer of ['host', 'clubRep', 'admin', undefined]) {
      expect(revocableOnCoHostRemoval(iv({ status: 'open', issuer }))).toBe(false);
    }
  });
});
