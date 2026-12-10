/**
 * 檢舉只受理顯示中的賽事：下架中與刪除中回 COMPETITION_NOT_FOUND，且不寫檢舉、外送匣與冷卻計數。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { adminDb, closeClients } from '../test-rules/_harness.js';
import { handleCpParticipant } from '../src/cp/participant.js';
import { R, World, createAndPublish, resetWorld } from './_world.js';

afterEach(async () => { await closeClients(); });

const counts = async (cid: string) => ({
  reports: (await adminDb().collection(`competitions/${cid}/reports`).get()).size,
  outbox: (await adminDb().collection('cpOutbox').get()).size,
  throttle: (await adminDb().collection('cpLineThrottle').get()).size
});

describe('檢舉只受理顯示中的賽事', () => {
  it('下架中的賽事回 COMPETITION_NOT_FOUND，恢復後可檢舉', async () => {
    const w = new World();
    await resetWorld(2);
    await createAndPublish(w);
    await w.host(R.admin, { action: 'moderate', hidden: true, reason: '下架待查' }, w.t.reg);
    const missing = await w.raw(handleCpParticipant, R.stranger, { action: 'reportCompetition', cid: 'cp_' + 'x'.repeat(20), reason: 'fake' }, w.t.reg);
    const before = await counts(w.cid);
    const hidden = await w.raw(handleCpParticipant, R.stranger, { action: 'reportCompetition', cid: w.cid, reason: 'fake' }, w.t.reg);
    expect(hidden.ok).toBe(false);
    expect(hidden).toEqual(missing);
    expect(await counts(w.cid)).toEqual(before);
    await w.host(R.admin, { action: 'moderate', hidden: false }, w.t.reg);
    await w.ok(handleCpParticipant, R.stranger, { action: 'reportCompetition', cid: w.cid, reason: 'fake' }, w.t.reg);
    expect((await adminDb().collection(`competitions/${w.cid}/reports`).get()).size).toBe(1);
  });

  it('刪除中的賽事回 COMPETITION_NOT_FOUND，不寫檢舉與外送匣', async () => {
    const w = new World();
    await resetWorld(2);
    await createAndPublish(w);
    const missing = await w.raw(handleCpParticipant, R.stranger, { action: 'reportCompetition', cid: 'cp_' + 'x'.repeat(20), reason: 'fake' }, w.t.reg);
    await adminDb().doc(`competitions/${w.cid}`).update({ deletingAt: new Date() });
    const before = await counts(w.cid);
    const deleting = await w.raw(handleCpParticipant, R.stranger, { action: 'reportCompetition', cid: w.cid, reason: 'inappropriate' }, w.t.reg);
    expect(deleting.ok).toBe(false);
    expect(deleting).toEqual(missing);
    expect(await counts(w.cid)).toEqual(before);
  });
});
