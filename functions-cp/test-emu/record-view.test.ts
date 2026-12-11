/**
 * cpParticipant.recordView（站長 12-11 賽事瀏覽次數）：同一人同賽事台北同一天只算一次、
 * 草稿／下架／刪除中回 not-found（同不存在）、標記不含 uid 與 cid 原文且帶 expireAt、未登入被拒。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { adminDb } from '../test-rules/_harness.js';
import { handleCpHost } from '../src/cp/host.js';
import { VIEW_MARK_TTL_MS, handleCpParticipant, viewMarkId } from '../src/cp/participant.js';
import { ADMIN, DAY, TESTER2, TESTER3, call, createInput, fails, makeDeps, ok, resetAll } from './_cp.js';

describe('瀏覽次數 recordView', () => {
  let cid = '';
  beforeEach(async () => {
    await resetAll();
    cid = (await ok<{ cid: string }>(call(handleCpHost, ADMIN, createInput()))).cid;
  });
  const view = (who = TESTER2, deps = makeDeps()) => call(handleCpParticipant, who, { action: 'recordView', cid }, deps);
  const count = async () => (await adminDb().doc(`competitions/${cid}`).get()).get('viewCount') ?? 0;
  const marks = async () => (await adminDb().collection('cpViewMarks').get()).docs;

  it('草稿回 not-found、不寫標記', async () => {
    await fails(view(), 'COMPETITION_NOT_FOUND', 'not-found');
    expect(await count()).toBe(0);
    expect(await marks()).toHaveLength(0);
  });

  it('同一人同一天只算 1 次；別人另算；隔天再算', async () => {
    await ok(call(handleCpHost, ADMIN, { action: 'publish', cid }));
    expect(await ok<{ counted: boolean }>(view())).toMatchObject({ counted: true });
    expect(await ok<{ counted: boolean }>(view())).toMatchObject({ counted: false });
    expect(await ok<{ counted: boolean }>(view(TESTER3))).toMatchObject({ counted: true });
    expect(await count()).toBe(2);
    expect(await ok<{ counted: boolean }>(view(TESTER2, makeDeps(DAY + 60_000)))).toMatchObject({ counted: true });
    expect(await count()).toBe(3);
  });

  it('同時兩個請求只算 1 次', async () => {
    await ok(call(handleCpHost, ADMIN, { action: 'publish', cid }));
    await Promise.all([view(), view(), view()]);
    expect(await count()).toBe(1);
    expect(await marks()).toHaveLength(1);
  });

  it('標記 id 不含 uid／cid 原文，內容只有 expireAt（約 2 天後）', async () => {
    await ok(call(handleCpHost, ADMIN, { action: 'publish', cid }));
    const before = Date.now();
    await ok(view());
    const [mark] = await marks();
    expect(mark!.id).toBe(viewMarkId(cid, TESTER2.uid, Date.now()));
    expect(mark!.id.includes(TESTER2.uid)).toBe(false);
    expect(mark!.id.includes(cid)).toBe(false);
    expect(Object.keys(mark!.data())).toEqual(['expireAt']);
    const exp = mark!.get('expireAt').toMillis();
    expect(exp).toBeGreaterThanOrEqual(before + VIEW_MARK_TTL_MS - 5_000);
    expect(exp).toBeLessThanOrEqual(Date.now() + VIEW_MARK_TTL_MS + 5_000);
  });

  it('下架、刪除中回 not-found，不計', async () => {
    await ok(call(handleCpHost, ADMIN, { action: 'publish', cid }));
    await ok(call(handleCpHost, ADMIN, { action: 'moderate', cid, hidden: true, reason: '下架待查' }));
    await fails(view(), 'COMPETITION_NOT_FOUND', 'not-found');
    await ok(call(handleCpHost, ADMIN, { action: 'moderate', cid, hidden: false }));
    await adminDb().doc(`competitions/${cid}`).update({ deletingAt: new Date() });
    await fails(view(), 'COMPETITION_NOT_FOUND', 'not-found');
    expect(await count()).toBe(0);
  });

  it('未登入被拒；多帶鍵被拒；不存在的賽事 not-found', async () => {
    await ok(call(handleCpHost, ADMIN, { action: 'publish', cid }));
    await fails(call(handleCpParticipant, null, { action: 'recordView', cid }), 'SIGN_IN_REQUIRED', 'unauthenticated');
    const extra = await call(handleCpParticipant, TESTER2, { action: 'recordView', cid, viewCount: 99 });
    expect(extra.ok).toBe(false);
    await fails(call(handleCpParticipant, TESTER2, { action: 'recordView', cid: 'cp_' + 'x'.repeat(20) }), 'COMPETITION_NOT_FOUND', 'not-found');
    expect(await count()).toBe(0);
  });
});
