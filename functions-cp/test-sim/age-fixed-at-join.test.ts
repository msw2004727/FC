/**
 * 賽事全流程：年齡判斷以登錄時為準，之後改主站生日會被標記。
 * 對照端：登錄時寫入 rosterPrivate.ageAtBasis；recheckRosterAge 用固定值判資格並寫 ageChangedAt，不改 isMinor。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { adminDb, closeClients } from '../test-rules/_harness.js';
import { CLUBS, MAIN, R, World, approve, createAndPublish, registerTeam, resetWorld } from './_world.js';

afterEach(async () => { await closeClients(); });

async function setupWorld() {
  const w = new World();
  await resetWorld(2);
  await createAndPublish(w, { maxTeams: 2 });
  const dv = await w.division();
  await w.host(R.host, {
    action: 'update',
    divisions: [{
      dvId: w.dvId, name: dv.name, playersOnField: 5, maxTeams: 2,
      rosterMin: 1, rosterMax: 10, maxAge: 35, requireRealName: false
    }]
  }, w.t.reg);
  await registerTeam(w, 0);
  await approve(w, 0);
  return w;
}

describe('年齡判斷以登錄時為準，之後改生日會被標記', () => {
  it('本人登錄後改主站生日成超齡：資格維持登錄時判定，並標記 ageChangedAt', async () => {
    const w = await setupWorld();
    const player = R.player(0, 0);
    await adminDb(MAIN).doc(`users/${player.uid}`).set(
      { uid: player.uid, birthday: '2000/01/01' }, { merge: true });   // 二十多歲，符合 35 歲以下

    const enId = w.enIdOf[CLUBS[0]];
    await w.entry(player, {
      action: 'joinRoster', enId, number: 11, position: 'MF', privacyAck: true
    }, w.t.reg);

    const before = await adminDb().collection(`competitions/${w.cid}/rosterPrivate`)
      .where('uid', '==', player.uid).get();
    const doc = before.docs[0];
    const fixed = doc.get('ageAtBasis') as number;
    expect(fixed).toBeGreaterThanOrEqual(24);
    expect(fixed).toBeLessThanOrEqual(27);
    expect(doc.get('ageEligible')).toBe(true);

    // 本人事後改生日成超齡（46 歲）
    await adminDb(MAIN).doc(`users/${player.uid}`).update({ birthday: '1980/01/01' });
    // 年齡規則版號 +1（模擬主辦收緊上限到 34 歲；與 test-emu 相同直接改組別文件）：用目前生日會不合格，用登錄時的固定值仍合格
    const dvRef = adminDb().doc(`competitions/${w.cid}/divisions/${w.dvId}`);
    const ver = ((await dvRef.get()).get('ageRuleVer') as number | undefined) ?? 0;
    await dvRef.update({ maxAge: 34, ageRuleVer: ver + 1 });

    const rr = await w.entry(R.cap(0), { action: 'recheckRosterAge', enId }, w.t.reg) as { needsProxy: string[] };
    expect(rr.needsProxy).not.toContain(doc.id);

    const after = await adminDb().doc(`competitions/${w.cid}/rosterPrivate/${doc.id}`).get();
    expect(after.get('ageAtBasis')).toBe(fixed);      // 固定值不被覆寫
    expect(after.get('ageEligible')).toBe(true);      // 資格維持登錄時的判定
    expect(after.get('ageChangedAt')).toBeTruthy();   // 被標記
  });

  it('未成年登錄後改主站生日成成年：isMinor 維持登錄時判定，並標記 ageChangedAt', async () => {
    const w = await setupWorld();
    const minor = R.player(0, 1);
    await adminDb(MAIN).doc(`users/${minor.uid}`).set(
      { uid: minor.uid, birthday: '2011/06/01' }, { merge: true });    // 15 歲

    const enId = w.enIdOf[CLUBS[0]];
    await w.entry(minor, {
      action: 'joinRoster', enId, number: 12, position: 'DF', privacyAck: true,
      realName: '王小明', guardianConsent: true
    }, w.t.reg);

    const before = await adminDb().collection(`competitions/${w.cid}/rosterPrivate`)
      .where('uid', '==', minor.uid).get();
    const doc = before.docs[0];
    expect(doc.get('ageAtBasis')).toBe(15);
    expect(doc.get('isMinor')).toBe(true);

    // 本人事後改生日成成年（25 歲）
    await adminDb(MAIN).doc(`users/${minor.uid}`).update({ birthday: '1999/06/01' });

    await w.entry(R.cap(0), { action: 'recheckRosterAge', enId }, w.t.reg);

    const after = await adminDb().doc(`competitions/${w.cid}/rosterPrivate/${doc.id}`).get();
    expect(after.get('ageAtBasis')).toBe(15);        // 固定值不被覆寫
    expect(after.get('isMinor')).toBe(true);         // isMinor 維持登錄時的判定
    expect(after.get('ageChangedAt')).toBeTruthy();  // 被標記
  });
});
