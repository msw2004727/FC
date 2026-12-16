/**
 * 3b 審查專用登入 B2：賽事三支入口的審查帳號守門（設計書 4.2、4.4；顧問 §3.1740）。
 * §3.2001／§3.2002 起：未過期審查帳號比照一般會員放行；過期、到期值無效、旗標不是布林 true 仍一律
 * REVIEWER_DENIED、零讀取。每支入口抽既有 action（最多 5 個）＋1 個不存在的 action。
 * 一般使用者對照組不會被這道守門擋。
 */
import { describe, expect, it } from 'vitest';
import { REVIEWER_DENIED, isReviewerToken, reviewerTokenAllowed, runCallable, type Handler } from '../src/cp/callable.js';
import { ReadMeter, type CpDeps } from '../src/cp/context.js';
import { ENTRY_ACTIONS, handleCpEntry } from '../src/cp/entry.js';
import { HOST_ACTIONS, handleCpHost } from '../src/cp/host.js';
import { PARTICIPANT_ACTIONS, handleCpParticipant } from '../src/cp/participant.js';

const RESERVED_UID = 'U' + '0'.repeat(28) + '0091';
const FUTURE = Date.UTC(2099, 0, 1);

function trapDeps() {
  const meter = new ReadMeter();
  const touched: string[] = [];
  const trap = (label: string) => new Proxy({}, {
    get(_t, key) {
      touched.push(`${label}.${String(key)}`);
      throw new Error(`deps ${label} touched`);
    }
  });
  const deps = {
    db: trap('db'),
    mainDb: trap('mainDb'),
    storage: trap('storage'),
    now: () => { touched.push('now'); return new Date(); },
    meter
  } as unknown as CpDeps;
  return { deps, meter, touched };
}

const ENTRIES: Array<[string, Handler, string[]]> = [
  ['cpHost', handleCpHost, Object.keys(HOST_ACTIONS)],
  ['cpEntry', handleCpEntry, Object.keys(ENTRY_ACTIONS)],
  ['cpParticipant', handleCpParticipant, Object.keys(PARTICIPANT_ACTIONS)]
];

describe('isReviewerToken 真值表（與主庫 reviewer-guard 第一層同語意）', () => {
  it.each([
    ['沒有 token', undefined, false],
    ['null', null, false],
    ['沒有 reviewer key', { role: 'user' }, false],
    ['reviewer 嚴格 false', { reviewer: false }, false],
    ['reviewer true', { reviewer: true }, true],
    ['reviewer 字串 "true"', { reviewer: 'true' }, true],
    ['reviewer 字串 "false"', { reviewer: 'false' }, true],
    ['reviewer 1', { reviewer: 1 }, true],
    ['reviewer 0', { reviewer: 0 }, true],
    ['reviewer null', { reviewer: null }, true],
    ['reviewer undefined（key 存在）', { reviewer: undefined }, true],
    ['reviewer 物件', { reviewer: {} }, true]
  ] as const)('%s', (_label, token, expected) => {
    expect(isReviewerToken(token)).toBe(expected);
  });
  it('原型鏈上的 reviewer 不算（只看自身 key）', () => {
    expect(isReviewerToken(Object.create({ reviewer: true }))).toBe(false);
  });
  it('token 讀取丟例外 → 當成審查帳號', () => {
    const bad = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error('bad'); } });
    expect(isReviewerToken(bad)).toBe(true);
  });
});

describe('reviewerTokenAllowed 真值表（§3.2002：未過期才放行）', () => {
  const NOW = Date.UTC(2030, 0, 1);
  it.each([
    ['未過期', { reviewer: true, reviewerExpiresAt: NOW + 1 }, true],
    ['剛好到期（now == exp）', { reviewer: true, reviewerExpiresAt: NOW }, false],
    ['已過期', { reviewer: true, reviewerExpiresAt: NOW - 1 }, false],
    ['缺 reviewerExpiresAt', { reviewer: true }, false],
    ['到期值是字串', { reviewer: true, reviewerExpiresAt: String(NOW + 1000) }, false],
    ['到期值 NaN', { reviewer: true, reviewerExpiresAt: Number.NaN }, false],
    ['到期值 Infinity', { reviewer: true, reviewerExpiresAt: Number.POSITIVE_INFINITY }, false],
    ['旗標字串 "true"', { reviewer: 'true', reviewerExpiresAt: NOW + 1 }, false],
    ['旗標 1', { reviewer: 1, reviewerExpiresAt: NOW + 1 }, false],
    ['null', null, false]
  ] as const)('%s', (_label, token, expected) => {
    expect(reviewerTokenAllowed(token, () => NOW)).toBe(expected);
  });
  it('現在時間丟例外或不是有限數字 → 拒絕', () => {
    const token = { reviewer: true, reviewerExpiresAt: NOW + 1 };
    expect(reviewerTokenAllowed(token, () => { throw new Error('clock'); })).toBe(false);
    expect(reviewerTokenAllowed(token, () => Number.NaN)).toBe(false);
  });
});

describe.each(ENTRIES)('%s 入口：無效審查帳號拒絕、未過期放行', (_name, handler, actions) => {
  const sample = [...actions.slice(0, 5), 'noSuchAction_' + Math.random().toString(36).slice(2, 8)];

  it.each(sample)('action %s：過期／無效審查帳號 REVIEWER_DENIED、零讀取、db 完全沒碰', async action => {
    for (const token of [
      { reviewer: true, reviewerExpiresAt: 0, role: 'reviewer' },
      { reviewer: true },
      { reviewer: true, reviewerExpiresAt: String(FUTURE) },
      { reviewer: 'true', reviewerExpiresAt: FUTURE },
      { reviewer: null }
    ]) {
      const { deps, meter, touched } = trapDeps();
      const out = await runCallable(deps, { uid: RESERVED_UID, token }, { action, cid: 'cp_' + 'A'.repeat(20) }, handler);
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.error).toEqual({ code: 'permission-denied', reason: REVIEWER_DENIED });
      expect(meter.reads).toBe(0);
      // 只可能讀現在時間判斷到期，不得碰 db／mainDb／storage
      expect(touched.filter(k => k !== 'now')).toEqual([]);
    }
  });

  it('未過期審查帳號比照一般會員：進到 handler，不是 REVIEWER_DENIED', async () => {
    const { deps } = trapDeps();
    const out = await runCallable(
      deps, { uid: RESERVED_UID, token: { reviewer: true, reviewerExpiresAt: FUTURE, role: 'reviewer' } },
      { action: sample[0] }, handler
    );
    expect(out.ok ? null : out.error.reason).not.toBe(REVIEWER_DENIED);
  });

  it('一般使用者對照組（沒有 reviewer key、或嚴格 false）不被這道守門擋', async () => {
    for (const token of [{}, { role: 'user' }, { reviewer: false }]) {
      const { deps } = trapDeps();
      const out = await runCallable(deps, { uid: 'u1', token }, { action: sample[0] }, handler);
      // 一般使用者會進到 handler（假 deps 一碰就丟錯，所以結果是 internal 或其他錯誤），但不會是 REVIEWER_DENIED
      expect(out.ok ? null : out.error.reason).not.toBe(REVIEWER_DENIED);
    }
  });
});

describe('未登入仍照舊由 callerOf 擋', () => {
  it('auth 為 null → SIGN_IN_REQUIRED', async () => {
    const { deps } = trapDeps();
    const out = await runCallable(deps, null, { action: 'create' }, handleCpHost);
    expect(out.ok ? null : out.error).toEqual({ code: 'unauthenticated', reason: 'SIGN_IN_REQUIRED' });
  });
});
