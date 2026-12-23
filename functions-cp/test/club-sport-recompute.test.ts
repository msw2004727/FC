import { describe, expect, it } from 'vitest';
import { parseClubSportArgs } from '../src/cp/club-sport-recompute.js';

describe('一次性重算工具參數', () => {
  it('預設只算不寫', () => {
    expect(parseClubSportArgs([], {})).toEqual({ apply: false, all: false, confirmCount: null, backup: null });
  });
  it('套用必須同時給筆數與備份檔', () => {
    const need = 'APPLY_NEEDS_CONFIRM_COUNT_AND_BACKUP';
    expect(() => parseClubSportArgs(['--apply'], {})).toThrow(need);
    expect(() => parseClubSportArgs(['--apply', '--confirm-count', '3'], {})).toThrow(need);
    expect(() => parseClubSportArgs(['--apply', '--backup', 'a.json'], {})).toThrow(need);
    expect(parseClubSportArgs(['--apply', '--confirm-count', '3', '--backup', 'a.json'], {}))
      .toEqual({ apply: true, all: false, confirmCount: 3, backup: 'a.json' });
  });
  it('--all', () => expect(parseClubSportArgs(['--all'], {}).all).toBe(true));
  it('不認得的參數與服務帳號金鑰都拒絕', () => {
    expect(() => parseClubSportArgs(['--aply'], {})).toThrow('BAD_ARGUMENT');
    expect(() => parseClubSportArgs(['--backup', '--apply'], {})).toThrow('BAD_ARGUMENT');
    expect(() => parseClubSportArgs([], { GOOGLE_APPLICATION_CREDENTIALS: 'x' })).toThrow('SERVICE_ACCOUNT_KEY_NOT_ALLOWED');
  });
});
