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

  const closed = (message: string) => Object.assign(new Error(message), { code: 3 });

  it.each([
    '3 INVALID_ARGUMENT: Transaction is invalid or closed.',
    '3 INVALID_ARGUMENT: The referenced transaction has expired or is no longer valid.'
  ])('交易被關掉（%s）：什麼都沒寫，整筆重來', async message => {
    let n = 0;
    expect(await orBusy(async () => { n += 1; if (n < 3) throw closed(message); return 'done'; })).toBe('done');
    expect(n).toBe(3);
    n = 0;
    await expect(orBusy(async () => { n += 1; throw closed(message); })).rejects.toMatchObject({ code: 'unavailable', reason: 'FAN_LIVE_BUSY' });
    expect(n).toBe(3);
  });

  it('其他的 INVALID_ARGUMENT 是程式錯誤，不當成忙碌', async () => {
    let n = 0;
    const e = closed('3 INVALID_ARGUMENT: Value for argument "data" is not valid');
    await expect(orBusy(async () => { n += 1; throw e; })).rejects.toBe(e);
    expect(n).toBe(1);
  });
});
