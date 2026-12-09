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

    it('6a. 權限：俱樂部代表、該俱樂部任何教練、協辦、管理員可改；一般成員、裁判記分員、陌生人被拒', async () => {
      const plId = await addM01();
      await ok(updatePlayer(plId, { number: 8 }));

      // 教練不必是報這隊的人（站長 12-09）
      await adminDb().doc('cpClubs/club_a').update({ coachUids: ['coachX'] });
      await seedCaller('coachX');
      await ok(updatePlayer(plId, { number: 9, position: 'DF', note: '教練改' }, { uid: 'coachX' }));

      await seedCaller('coHost');
      await adminDb().doc(`competitions/${cid}/staff/coHost`).set({ roles: ['coHost'] });
      await ok(updatePlayer(plId, { number: 11 }, { uid: 'coHost' }));

      await ok(updatePlayer(plId, { number: 12 }, ADMIN));
      expect((await rosterOf(plId)).number).toBe(12);

      await seedCaller('scorer');
      await adminDb().doc(`competitions/${cid}/staff/scorer`).set({ roles: ['scorer', 'referee'] });
      await seedCaller('stranger');
      await fails(updatePlayer(plId, { number: 8 }, { uid: 'tester2' }), 'NOT_CLUB_REP', 'permission-denied');
      await fails(updatePlayer(plId, { number: 8 }, { uid: 'scorer' }), 'NOT_CLUB_REP', 'permission-denied');
      await fails(updatePlayer(plId, { number: 8 }, { uid: 'stranger' }), 'NOT_CLUB_REP', 'permission-denied');
      expect((await rosterOf(plId)).number).toBe(12);
    });

    it('6a-2. 本人：自己登錄的列可改背號與暱稱；位置、備註仍要管理權', async () => {
      const plId = await addM01(5);
      await ok(joinWithNumber({ uid: 'm02' }, 7));
      const m01 = { uid: 'm01' };
      await ok(updatePlayer(plId, { number: 6, nickname: '阿一' }, m01));
      const row = await rosterOf(plId);
      expect(row.number).toBe(6);
      expect(row.displayName).toBe('阿一');
      expect((await privOf(plId)).numberSource).toBe('edited');
      // 撞號照組別開關（預設不允許）
      await fails(updatePlayer(plId, { number: 7 }, m01), 'NUMBER_TAKEN', 'already-exists');
      await fails(updatePlayer(plId, { position: 'GK' }, m01), 'NOT_CLUB_REP', 'permission-denied');
      await fails(updatePlayer(plId, { note: 'x' }, m01), 'NOT_CLUB_REP', 'permission-denied');
      // 別人的列不行
      const other = (await ok<{ plId: string }>(joinWithNumber({ uid: 'm03' }, 9))).plId;
      await fails(updatePlayer(other, { number: 1 }, m01), 'NOT_CLUB_REP', 'permission-denied');
    });

    it('6a-3. 本人：代填的列（uid 是 null）沒有人算本人；批量加入的列（uid＝本人）本人可改背號', async () => {
      const { plId } = await ok<{ plId: string }>(addRep({ number: 21, realName: '陳小安' }));
      expect((await privOf(plId)).uid ?? null).toBeNull();
      await fails(updatePlayer(plId, { number: 22 }, { uid: 'm01' }), 'NOT_CLUB_REP', 'permission-denied');
      const own = await addM01(5);
      await adminDb().doc(`competitions/${cid}/rosterPrivate/${own}`).update({ source: 'bulk-club' });
      await ok(updatePlayer(own, { number: 6 }, { uid: 'm01' }));
      expect((await rosterOf(own)).number).toBe(6);
      await fails(updatePlayer(own, { number: 8 }, { uid: 'm02' }), 'NOT_CLUB_REP', 'permission-denied');
    });

    it('6a-5. 別的俱樂部代表／教練被拒；新權限不擴張到移除與代填；報隊被拒時本人 ENTRY_STATE', async () => {
      const plId = await addM01(5);
      await adminDb().doc('cpClubs/club_b').set({ repUids: ['repB'], coachUids: ['coachB'], name: '乙隊' });
      await adminDb().doc('cpClubs/club_a').update({ coachUids: ['coachX'] });
      for (const u of ['repB', 'coachB', 'coachX']) await seedCaller(u);
      await fails(updatePlayer(plId, { number: 6 }, { uid: 'repB' }), 'NOT_CLUB_REP', 'permission-denied');
      await fails(updatePlayer(plId, { number: 6 }, { uid: 'coachB' }), 'NOT_CLUB_REP', 'permission-denied');
      // 該俱樂部教練（非報隊人）只多了編輯：移除、代填仍被擋
      await fails(call(handleCpEntry, { uid: 'coachX' }, { action: 'leaveRoster', cid, plId }), 'NOT_ROSTER_OWNER', 'permission-denied');
      await fails(call(handleCpEntry, { uid: 'coachX' }, { action: 'addRosterByRep', cid, enId, realName: '代填三', privacyAck: true }), 'NOT_CLUB_REP', 'permission-denied');
      await adminDb().doc(`competitions/${cid}/entries/${enId}`).update({ status: 'rejected' });
      await fails(updatePlayer(plId, { number: 6 }, { uid: 'm01' }), 'ENTRY_STATE', 'failed-precondition');
      await fails(updatePlayer(plId, { number: 6 }, { uid: 'coachX' }), 'ENTRY_STATE', 'failed-precondition');
    });

    it('6a-6. 個人賽事的主辦（staff host）可改別隊名單；本人改已去識別的列 PLAYER_NOT_FOUND', async () => {
      const plId = await addM01(5);
      await seedCaller('hostP');
      await adminDb().doc(`competitions/${cid}/staff/hostP`).set({ roles: ['host'] });
      await ok(updatePlayer(plId, { number: 30 }, { uid: 'hostP' }));
      expect((await rosterOf(plId)).number).toBe(30);
      await adminDb().doc(`competitions/${cid}/rosterPrivate/${plId}`).update({ removedAt: Timestamp.now() });
      await fails(updatePlayer(plId, { number: 31 }, { uid: 'm01' }), 'PLAYER_NOT_FOUND', 'not-found');
    });

    it('6a-4. 本人：名單鎖定、已開賽仍被擋', async () => {
      const plId = await addM01(5);
      await adminDb().doc(`competitions/${cid}`).update({ rostersLockedAt: Timestamp.now() });
      await fails(updatePlayer(plId, { number: 6 }, { uid: 'm01' }), 'ROSTERS_LOCKED', 'failed-precondition');
      await adminDb().doc(`competitions/${cid}`).update({ rostersLockedAt: null });
      await fails(updatePlayer(plId, { number: 6 }, { uid: 'm01' }, makeDeps(25 * DAY)), 'COMPETITION_STARTED', 'failed-precondition');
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

    it('6d. 未成年列可設暱稱（站長 12-09）：公開名稱改用暱稱，清空後回到遮罩名', async () => {
      const plId = await addM01();
      await adminDb().doc(`competitions/${cid}/roster/${plId}`).update({ isMinor: true, originalName: null, nickname: null, displayName: '王O明' });
      await adminDb().doc(`competitions/${cid}/rosterPrivate/${plId}`).update({ realName: '王小明' });
      await ok(updatePlayer(plId, { nickname: '小明' }, { uid: 'm01' }));
      expect((await rosterOf(plId)).displayName).toBe('小明');
      await ok(updatePlayer(plId, { nickname: null }));
      expect((await rosterOf(plId)).displayName).toBe('王O明');
    });

    it('6e. 暱稱不限次數：本人連改 7 次都成功', async () => {
      const plId = await addM01();
      for (let i = 0; i < 7; i++) await ok(updatePlayer(plId, { nickname: `名${i}` }, { uid: 'm01' }));
      expect((await rosterOf(plId)).displayName).toBe('名6');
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
