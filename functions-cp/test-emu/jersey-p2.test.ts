/**
 * 背號第二階段（P2）模擬器測試：joinRoster 自動帶入／撞號、addRosterByRep 不帶入、updateRosterPlayer。
 * 身分：tester（club_a 代表）、tester2（club_a 成員非代表）、host／coHost（模擬主辦）、stranger。
 * 測試中的 club 背號一律寫入主站 teams/{teamId}.memberMatchData.{uid}.jerseyNumber。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '../test-rules/_harness.js';
import { handleCpEntry } from '../src/cp/entry.js';
import { handleCpHost } from '../src/cp/host.js';
import {
  ADMIN, DAY, MAIN, TESTER, call, createInput, fails, makeDeps, ok, resetAll, type Who
} from './_cp.js';

let cid = '';
let dvId = '';
let enId = '';
let teamId = '';

async function setupComp() {
  const c = await ok<{ cid: string; dvIds: string[] }>(call(handleCpHost, ADMIN, createInput({
    divisions: [
      { name: '成人組', playersOnField: 5, maxTeams: 8, rosterMin: 1, rosterMax: 40 }
    ]
  })));
  cid = c.cid;
  dvId = c.dvIds[0];
  await ok(call(handleCpHost, ADMIN, { action: 'publish', cid }));
}

async function seedMembers(uids: string[]) {
  const m = adminDb(MAIN);
  const ub = m.batch();
  for (const uid of uids) {
    const suffix = uid.slice(1);
    ub.set(m.doc(`users/${uid}`), {
      displayName: `成員${suffix}`,
      lineDisplayName: `暱稱${suffix}`,
      birthday: '1990/01/01',
      teamIds: ['club_a']
    });
  }
  await ub.commit();
  const db = adminDb();
  const tb = db.batch();
  for (const uid of uids) tb.set(db.doc(`cpConfig/launch/testers/${uid}`), { addedAt: new Date() });
  await tb.commit();
}

async function seedCaller(uid: string) {
  const m = adminDb(MAIN);
  await m.doc(`users/${uid}`).set({ displayName: uid, birthday: '1990/01/01' }, { merge: true });
  await adminDb().doc(`cpConfig/launch/testers/${uid}`).set({ addedAt: new Date() });
}

async function seedClubJersey(map: Record<string, string>) {
  const memberMatchData: Record<string, unknown> = {};
  for (const [uid, jersey] of Object.entries(map)) memberMatchData[uid] = { jerseyNumber: jersey };
  await adminDb(MAIN).doc(`teams/${teamId}`).set({ memberMatchData }, { merge: true });
}

const register = (who: Who = TESTER) =>
  call(handleCpEntry, who, {
    action: 'registerEntry', cid, dvId, teamId: 'club_a', contactName: '聯絡人', contactPhone: '0912-000-000'
  });

const entryOf = async () =>
  (await adminDb().doc(`competitions/${cid}/entries/${enId}`).get()).data() as any;

const rosterOf = async (plId: string) =>
  (await adminDb().doc(`competitions/${cid}/roster/${plId}`).get()).data() as any;

const privOf = async (plId: string) =>
  (await adminDb().doc(`competitions/${cid}/rosterPrivate/${plId}`).get()).data() as any;

const auditsOf = async (action: string) =>
  (await adminDb().collection(`competitions/${cid}/audits`).where('action', '==', action).get()).docs.map(d => d.data()) as any[];

const joinWithNumber = (who: Who, number: number) =>
  call(handleCpEntry, who, { action: 'joinRoster', cid, enId, number, position: 'MF', privacyAck: true });

const joinWithoutNumber = (who: Who) =>
  call(handleCpEntry, who, { action: 'joinRoster', cid, enId, position: 'MF', privacyAck: true });

const joinNullNumber = (who: Who) =>
  call(handleCpEntry, who, { action: 'joinRoster', cid, enId, number: null, position: 'MF', privacyAck: true });

const addRep = (input: Record<string, unknown>) =>
  call(handleCpEntry, TESTER, { action: 'addRosterByRep', cid, enId, privacyAck: true, ...input });

const updatePlayer = (
  plId: string,
  patch: Record<string, unknown>,
  who: Who = TESTER,
  deps = makeDeps()
) => call(handleCpEntry, who, { action: 'updateRosterPlayer', cid, plId, ...patch }, deps);

describe('jersey P2', () => {
  beforeEach(async () => {
    await resetAll();
    await setupComp();
    await seedMembers(['m01', 'm02', 'm03']);
    enId = (await ok<{ enId: string }>(register())).enId;
    teamId = (await entryOf()).teamId;
  });

  it('1. joinRoster 缺 number 鍵、俱樂部背號 9 未被佔：寫入 9，numberSource club', async () => {
    await seedClubJersey({ m01: '9' });
    const r = await ok<{ plId: string }>(joinWithoutNumber({ uid: 'm01' }));
    expect((await rosterOf(r.plId)).number).toBe(9);
    expect((await privOf(r.plId)).numberSource).toBe('club');
  });

  it('2. joinRoster 缺 number 鍵、俱樂部背號 9 但已被佔：寫入 null，不報錯，numberSource none', async () => {
    await ok(joinWithNumber({ uid: 'm02' }, 9));
    await seedClubJersey({ m01: '9' });
    const r = await ok<{ plId: string }>(joinWithoutNumber({ uid: 'm01' }));
    expect((await rosterOf(r.plId)).number).toBeNull();
    expect((await privOf(r.plId)).numberSource).toBe('none');
  });

  it('3. joinRoster 送 number:null、俱樂部有背號：寫入 null', async () => {
    await seedClubJersey({ m01: '9' });
    const r = await ok<{ plId: string }>(joinNullNumber({ uid: 'm01' }));
    expect((await rosterOf(r.plId)).number).toBeNull();
    expect((await privOf(r.plId)).numberSource).toBe('none');
  });

  it('4. joinRoster 自填撞號 NUMBER_TAKEN；500 成功且 numberSource self', async () => {
    await ok(joinWithNumber({ uid: 'm02' }, 12));
    await fails(joinWithNumber({ uid: 'm01' }, 12), 'NUMBER_TAKEN', 'already-exists');

    const r = await ok<{ plId: string }>(joinWithNumber({ uid: 'm03' }, 500));
    expect((await rosterOf(r.plId)).number).toBe(500);
    expect((await privOf(r.plId)).numberSource).toBe('self');
  });

  it('5. addRosterByRep 不自動帶入；自填 21 為 rep', async () => {
    const r1 = await ok<{ plId: string }>(addRep({ realName: '代填一' }));
    expect((await rosterOf(r1.plId)).number).toBeNull();
    expect((await privOf(r1.plId)).numberSource).toBe('none');

    const r2 = await ok<{ plId: string }>(addRep({ number: 21, realName: '代填二' }));
    expect((await rosterOf(r2.plId)).number).toBe(21);
    expect((await privOf(r2.plId)).numberSource).toBe('rep');
  });

  describe('updateRosterPlayer', () => {
    const addM01 = async (number = 5) =>
      (await ok<{ plId: string }>(joinWithNumber({ uid: 'm01' }, number))).plId;

    it('6a. 權限：代表可改；一般成員、主辦、陌生人都被拒', async () => {
      const plId = await addM01();
      await ok(updatePlayer(plId, { number: 8 }));

      await seedCaller('host');
      await seedCaller('coHost');
      await seedCaller('stranger');

      await fails(updatePlayer(plId, { number: 8 }, { uid: 'tester2' }), 'NOT_CLUB_REP', 'permission-denied');
      await fails(updatePlayer(plId, { number: 8 }, { uid: 'host' }), 'NOT_CLUB_REP', 'permission-denied');
      await fails(updatePlayer(plId, { number: 8 }, { uid: 'coHost' }), 'NOT_CLUB_REP', 'permission-denied');
      await fails(updatePlayer(plId, { number: 8 }, { uid: 'stranger' }), 'NOT_CLUB_REP', 'permission-denied');
    });

    it('6b. 背號：撞號 NUMBER_TAKEN、自己現號成功、null 清空、edited 欄位', async () => {
      const plId = await addM01(5);
      await ok(joinWithNumber({ uid: 'm02' }, 7));

      await fails(updatePlayer(plId, { number: 7 }), 'NUMBER_TAKEN', 'already-exists');

      // 送現值視為沒改：numberSource 維持 self、不寫稽核（Opus 審查 P2-1）
      await ok(updatePlayer(plId, { number: 5 }));
      let priv = await privOf(plId);
      expect(priv.numberSource).toBe('self');
      expect(priv.numberEditedAt).toBeUndefined();
      expect(await auditsOf('updateRosterPlayer')).toHaveLength(0);

      await ok(updatePlayer(plId, { number: 6 }));
      expect((await rosterOf(plId)).number).toBe(6);
      priv = await privOf(plId);
      expect(priv.numberSource).toBe('edited');
      expect(priv.numberEditedAt).toBeTruthy();
      expect('numberEditedBy' in priv).toBe(false);

      await ok(updatePlayer(plId, { number: null }));
      expect((await rosterOf(plId)).number).toBeNull();
      priv = await privOf(plId);
      expect(priv.numberSource).toBe('edited');
      expect('numberEditedBy' in priv).toBe(false);
    });

    it('6c. 只送識別欄位 NOTHING_TO_UPDATE；未知鍵 UNKNOWN_FIELD', async () => {
      const plId = await addM01();
      await fails(updatePlayer(plId, {}), 'NOTHING_TO_UPDATE', 'failed-precondition');
      await fails(updatePlayer(plId, { foo: 1 }), 'UNKNOWN_FIELD', 'invalid-argument');
    });

    it('6d. 未成年列改暱稱 NICKNAME_NOT_ALLOWED', async () => {
      const plId = await addM01();
      await adminDb().doc(`competitions/${cid}/roster/${plId}`).update({ isMinor: true });
      await fails(updatePlayer(plId, { nickname: '新名字' }), 'NICKNAME_NOT_ALLOWED', 'failed-precondition');
    });

    it('6e. 代表改本人登錄列暱稱：nickEdits 5→4，本人接著可再改一次', async () => {
      const plId = await addM01();
      await adminDb().doc(`competitions/${cid}/rosterPrivate/${plId}`).update({ nickEdits: 5 });

      await ok(updatePlayer(plId, { nickname: '代表改' }));
      expect((await privOf(plId)).nickEdits).toBe(4);

      await ok(call(handleCpEntry, { uid: 'm01' }, {
        action: 'updateRosterNickname', cid, plId, nickname: '本人改'
      }));
      expect((await privOf(plId)).nickEdits).toBe(5);
    });

    it('6f. 備註：81 字被拒、空字串存 null、roster 無 note 欄位', async () => {
      const plId = await addM01();
      await fails(updatePlayer(plId, { note: 'x'.repeat(81) }), 'FIELD_LENGTH');

      await ok(updatePlayer(plId, { note: '' }));
      expect((await privOf(plId)).note).toBeNull();
      expect('note' in (await rosterOf(plId))).toBe(false);
    });

    it('6g. 稽核只記欄名不記值', async () => {
      const plId = await addM01();
      await ok(updatePlayer(plId, { number: 333, note: 'AUDITNOTEONLY' }));

      const audits = await auditsOf('updateRosterPlayer');
      expect(audits).toHaveLength(1);
      const a = audits[0];
      expect(a.details.fields).toEqual(expect.arrayContaining(['number', 'note']));
      expect(Object.keys(a.details).sort()).toEqual(['enId', 'fields', 'plId']);
      const s = JSON.stringify(a.details);
      expect(s).not.toContain('333');
      expect(s).not.toContain('AUDITNOTEONLY');
    });

    it('6h. 名單已確認時編輯，rosterConfirmed 仍為 true', async () => {
      const plId = await addM01();
      await adminDb().doc(`competitions/${cid}/entries/${enId}`).update({ rosterConfirmed: true });
      await ok(updatePlayer(plId, { number: 8 }));
      expect((await entryOf()).rosterConfirmed).toBe(true);
    });

    it('6i. 名單鎖定 ROSTERS_LOCKED', async () => {
      const plId = await addM01();
      await adminDb().doc(`competitions/${cid}`).update({ rostersLockedAt: Timestamp.fromMillis(Date.now()) });
      await fails(updatePlayer(plId, { number: 8 }), 'ROSTERS_LOCKED', 'failed-precondition');
    });

    it('6j. 已開賽 COMPETITION_STARTED', async () => {
      const plId = await addM01();
      await fails(updatePlayer(plId, { number: 8 }, TESTER, makeDeps(25 * DAY)), 'COMPETITION_STARTED', 'failed-precondition');
    });

    it('6k. 已去識別的列（removedAt 有值）一律 PLAYER_NOT_FOUND，不寫入（背號第三階段 Opus 審 P3-1）', async () => {
      const plId = await addM01();
      await adminDb().doc(`competitions/${cid}/rosterPrivate/${plId}`).update({ removedAt: Timestamp.fromMillis(Date.now()), note: null });
      const before = await rosterOf(plId);
      await fails(updatePlayer(plId, { note: '寫回' }), 'PLAYER_NOT_FOUND', 'not-found');
      await fails(updatePlayer(plId, { number: 9 }), 'PLAYER_NOT_FOUND', 'not-found');
      expect((await privOf(plId)).note).toBeNull();
      expect(await rosterOf(plId)).toEqual(before);
    });
  });
});
