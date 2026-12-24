import { describe, expect, it } from 'vitest';
import { orBusy } from '../src/cp/fan-live.js';
import { pre } from '../src/cp/errors.js';

const aborted = () => Object.assign(new Error('Aborted'), { code: 10 });

describe('orBusy', () => {
  it('搶不到鎖轉成 unavailable／FAN_LIVE_BUSY', async () => {
    let n = 0;
    await expect(orBusy(async () => { n += 1; throw aborted(); })).rejects.toMatchObject({ code: 'unavailable', reason: 'FAN_LIVE_BUSY' });
    expect(n).toBe(1);
  });

  it('指定輪數時會重來，成功就回結果；用完才回忙碌', async () => {
    let n = 0;
    await expect(orBusy(async () => { n += 1; if (n < 3) throw aborted(); return 'ok'; }, 3)).resolves.toBe('ok');
    expect(n).toBe(3);
    n = 0;
    await expect(orBusy(async () => { n += 1; throw aborted(); }, 3)).rejects.toMatchObject({ reason: 'FAN_LIVE_BUSY' });
    expect(n).toBe(3);
  });

  it('其他錯誤原樣丟出、不重來', async () => {
    let n = 0;
    await expect(orBusy(async () => { n += 1; throw pre('FAN_LIVE_OFF'); }, 3)).rejects.toMatchObject({ reason: 'FAN_LIVE_OFF' });
    const other = new Error('x');
    await expect(orBusy(async () => { n += 1; throw other; }, 3)).rejects.toBe(other);
    expect(n).toBe(2);
  });
});
