/**
 * 組別 allowDupJersey（站長 12-07）：允許同隊同號。只在交易內讀到的組別文件判斷；缺值或 false 時照舊。
 * 模擬器測試，寫好不跑。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { adminDb } from '../test-rules/_harness.js';
import { handleCpEntry } from '../src/cp/entry.js';
import { handleCpHost } from '../src/cp/host.js';
import { resolveRules } from '../src/engine/index.js';
import {
  ADMIN, MAIN, TESTER, call, createInput, fails, ok, resetAll, type Who
} from './_cp.js';

let cid = '';
let dvId = '';
let enId = '';
let teamId = '';

async function setupComp(extraDiv: Record<string, unknown> = {}) {
  const c = await ok<{ cid: string; dvIds: string[] }>(call(handleCpHost, ADMIN, createInput({
    divisions: [
      { name: '成人組', playersOnField: 5, maxTeams: 8, rosterMin: 1, rosterMax: 40, ...extraDiv }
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

const joinWithNumber = (who: Who, number: number) =>
  call(handleCpEntry, who, { action: 'joinRoster', cid, enId, number, position: 'MF', privacyAck: true });

const joinWithoutNumber = (who: Who) =>
  call(handleCpEntry, who, { action: 'joinRoster', cid, enId, position: 'MF', privacyAck: true });

const addRep = (input: Record<string, unknown>) =>
  call(handleCpEntry, TESTER, { action: 'addRosterByRep', cid, enId, privacyAck: true, ...input });

const updatePlayer = (plId: string, patch: Record<string, unknown>, who: Who = TESTER) =>
  call(handleCpEntry, who, { action: 'updateRosterPlayer', cid, plId, ...patch });

describe('組別 allowDupJersey', () => {
  beforeEach(async () => {
    await resetAll();
  });

  describe('createCompetition', () => {
    it('1. 帶 allowDupJersey: true → 組別文件為 true；不帶 → 文件沒有此鍵', async () => {
      await setupComp({ allowDupJersey: true });
      const dv = await adminDb().doc(`competitions/${cid}/divisions/${dvId}`).get();
      expect(dv.get('allowDupJersey')).toBe(true);

      await resetAll();
      await setupComp();
      const dv2 = await adminDb().doc(`competitions/${cid}/divisions/${dvId}`).get();
      expect(dv2.exists).toBe(true);
      expect('allowDupJersey' in (dv2.data() ?? {})).toBe(false);
    });

    it("2. allowDupJersey: 'yes' → FIELD_TYPE", async () => {
      await fails(
        call(handleCpHost, ADMIN, createInput({
          divisions: [
            { name: '成人組', playersOnField: 5, maxTeams: 8, rosterMin: 1, rosterMax: 40, allowDupJersey: 'yes' }
          ]
        })),
        'FIELD_TYPE', 'invalid-argument'
      );
    });
  });

  describe('updateCompetition', () => {
    it('3. 送組別清單但不帶 allowDupJersey → 原 true 保留', async () => {
      await setupComp({ allowDupJersey: true });
      await ok(call(handleCpHost, ADMIN, {
        action: 'update', cid,
        divisions: [
          { dvId, name: '成人組改', playersOnField: 5, maxTeams: 8, rosterMin: 1, rosterMax: 40 }
        ]
      }));
      const dv = await adminDb().doc(`competitions/${cid}/divisions/${dvId}`).get();
      expect(dv.get('allowDupJersey')).toBe(true);
      expect(dv.get('name')).toBe('成人組改');
    });
  });

  describe('setDivisionRules', () => {
    it('4. 只改 allowDupJersey → 成功、欄位變更、稽核 payload、不需理由', async () => {
      await setupComp();
      const divRef = adminDb().doc(`competitions/${cid}/divisions/${dvId}`);
      const raw = (await divRef.get()).data() as Record<string, unknown>;
      const rules = resolveRules(raw);
      const res = await ok<{ recomputed: boolean }>(call(handleCpHost, ADMIN, {
        action: 'setDivisionRules', cid, dvId, rules, allowDupJersey: true
      }));
      expect(res.recomputed).toBe(false);
      expect((await divRef.get()).get('allowDupJersey')).toBe(true);
      const audits = (await adminDb().collection(`competitions/${cid}/audits`)
        .where('action', '==', 'setDivisionRules').get()).docs.map(d => d.data() as any);
      expect(audits).toHaveLength(1);
      expect(audits[0].details.allowDupJersey).toEqual({ from: false, to: true });
    });

    it('5. allowDupJersey: 1 → FIELD_TYPE', async () => {
      await setupComp();
      const divRef = adminDb().doc(`competitions/${cid}/divisions/${dvId}`);
      const raw = (await divRef.get()).data() as Record<string, unknown>;
      const rules = resolveRules(raw);
      await fails(call(handleCpHost, ADMIN, {
        action: 'setDivisionRules', cid, dvId, rules, allowDupJersey: 1
      }), 'FIELD_TYPE', 'invalid-argument');
    });
  });

  describe('允許組：同隊可以同號', () => {
    beforeEach(async () => {
      await setupComp({ allowDupJersey: true });
      await seedMembers(['m01', 'm02', 'm03', 'm04']);
      enId = (await ok<{ enId: string }>(register())).enId;
      teamId = (await entryOf()).teamId;
    });

    it('6a. joinRoster 兩人指定同號都成功', async () => {
      await ok(joinWithNumber({ uid: 'm01' }, 7));
      await ok(joinWithNumber({ uid: 'm02' }, 7));
    });

    it('6b. addRosterByRep 指定已用的號成功', async () => {
      await ok(joinWithNumber({ uid: 'm01' }, 7));
      const r = await ok<{ plId: string }>(addRep({ number: 7, realName: '代填一' }));
      expect((await rosterOf(r.plId)).number).toBe(7);
    });

    it('6c. updateRosterPlayer 改成已用的號成功', async () => {
      await ok(joinWithNumber({ uid: 'm01' }, 7));
      const r = await ok<{ plId: string }>(joinWithNumber({ uid: 'm03' }, 9));
      await ok(updatePlayer(r.plId, { number: 7 }));
      expect((await rosterOf(r.plId)).number).toBe(7);
    });

    it('6d. 自動帶俱樂部號，與已登錄者同號仍帶入', async () => {
      await ok(joinWithNumber({ uid: 'm01' }, 7));
      await seedClubJersey({ m02: '7' });
      const r = await ok<{ plId: string }>(joinWithoutNumber({ uid: 'm02' }));
      expect((await rosterOf(r.plId)).number).toBe(7);
      expect((await privOf(r.plId)).numberSource).toBe('club');
    });

    it('8. bulkAddRoster 兩個俱樂部同號成員都帶到號', async () => {
      await seedClubJersey({ m01: '9', m02: '9' });
      await ok(call(handleCpEntry, TESTER, {
        action: 'bulkAddRoster', cid, enId, uids: ['m01', 'm02'], source: 'bulk-club', privacyAck: true
      }));
      const snap = await adminDb().collection(`competitions/${cid}/roster`)
        .where('enId', '==', enId).get();
      const numbers = snap.docs.map(d => d.get('number') as number).sort((a, b) => a - b);
      expect(numbers).toEqual([9, 9]);
    });
  });

  describe('不允許組（缺值）：上述操作照舊撞號', () => {
    beforeEach(async () => {
      await setupComp();
      await seedMembers(['m01', 'm02', 'm03', 'm04']);
      enId = (await ok<{ enId: string }>(register())).enId;
      teamId = (await entryOf()).teamId;
    });

    it('7a. joinRoster 撞號 NUMBER_TAKEN', async () => {
      await ok(joinWithNumber({ uid: 'm01' }, 7));
      await fails(joinWithNumber({ uid: 'm02' }, 7), 'NUMBER_TAKEN', 'already-exists');
    });

    it('7b. addRosterByRep 撞號 NUMBER_TAKEN', async () => {
      await ok(joinWithNumber({ uid: 'm01' }, 7));
      await fails(addRep({ number: 7, realName: '代填一' }), 'NUMBER_TAKEN', 'already-exists');
    });

    it('7c. updateRosterPlayer 改成已用的號 NUMBER_TAKEN', async () => {
      await ok(joinWithNumber({ uid: 'm01' }, 7));
      const r = await ok<{ plId: string }>(joinWithNumber({ uid: 'm03' }, 9));
      await fails(updatePlayer(r.plId, { number: 7 }), 'NUMBER_TAKEN', 'already-exists');
    });

    it('7d. 自動帶俱樂部號撞號寫 null，numberSource none', async () => {
      await ok(joinWithNumber({ uid: 'm01' }, 7));
      await seedClubJersey({ m02: '7' });
      const r = await ok<{ plId: string }>(joinWithoutNumber({ uid: 'm02' }));
      expect((await rosterOf(r.plId)).number).toBeNull();
      expect((await privOf(r.plId)).numberSource).toBe('none');
    });
  });
});
