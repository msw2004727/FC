/**
 * 俱樂部小組第二段：asia-main Rules isCoachOf／isCoachRegistrant（計畫書 v3-3、v3-4）。
 * 教練只能讀「自己報的隊」的 entryPrivate 與該隊球員的 rosterPrivate；非教練、別的教練、撤職後一律讀不到；
 * 代表、本人、主辦的既有權限不變。身分全用代號。
 *  repc    club_c 代表
 *  coachc  club_c 教練，報了 en_c（教練隊）
 *  coach2  club_c 另一位教練（沒報 en_c）
 *  mc      club_c 球員（pl_c1 本人）
 *  repb    club_b 代表（別隊）
 */
import { afterAll, afterEach, beforeEach, describe, it } from 'vitest';
import { collection, doc, getDoc, getDocs, limit, query, where, type Firestore } from 'firebase/firestore';
import { adminDb, assertFails, assertSucceeds, clearDb, clientDb, closeClients, loadRules } from './_harness.js';
import { seedBase } from './_fixtures.js';

const as = (uid: string, role?: string) => clientDb({ uid, ...(role ? { role } : {}) });
const anon = () => clientDb(null);
const get1 = (db: Firestore, p: string) => getDoc(doc(db, p));
const ep = (cid: string, en: string) => `competitions/${cid}/entryPrivate/${en}`;
const rp = (cid: string, pl: string) => `competitions/${cid}/rosterPrivate/${pl}`;

async function seedCoach(): Promise<void> {
  const db = adminDb();
  const b = db.batch();
  b.set(db.doc('cpClubs/club_c'), { repUids: ['repc'], coachUids: ['coach2', 'coachc'], name: '丙隊' });
  b.set(db.doc('cpClubs/club_b'), { repUids: ['repb'], name: '乙隊' });
  for (const cid of ['cp_pub', 'cp_draft', 'cp_int']) {
    b.set(db.doc(`competitions/${cid}/entries/en_c`), { teamId: 'club_c', dvId: 'dv_1', name: '丙隊 A', status: 'pending', regRole: 'coach' });
    // 教練隊
    b.set(db.doc(ep(cid, 'en_c')), { teamId: 'club_c', registeredByUid: 'coachc', regRole: 'coach', contactPhone: '0900' });
    // 代表隊
    b.set(db.doc(ep(cid, 'en_r')), { teamId: 'club_c', registeredByUid: 'repc', regRole: 'rep', contactPhone: '0901' });
    // 以前以代表身分報、現在只是教練（regRole 是 rep）
    b.set(db.doc(ep(cid, 'en_x')), { teamId: 'club_c', registeredByUid: 'coachc', regRole: 'rep', contactPhone: '0902' });
    // 舊報隊（沒有 regRole）
    b.set(db.doc(ep(cid, 'en_old')), { teamId: 'club_c', registeredByUid: 'coachc', contactPhone: '0903' });
    // 教練隊但報隊者已刪帳號（registeredByUid 被清成 null）
    b.set(db.doc(ep(cid, 'en_gone')), { teamId: 'club_c', registeredByUid: null, regRole: 'coach', contactPhone: '0904' });
    b.set(db.doc(rp(cid, 'pl_c1')), { teamId: 'club_c', enId: 'en_c', uid: 'mc', realName: '丙球員' });
    b.set(db.doc(rp(cid, 'pl_c2')), { teamId: 'club_c', enId: 'en_c', uid: null, realName: '丙代填', addedByUid: 'repc' });
    b.set(db.doc(rp(cid, 'pl_r1')), { teamId: 'club_c', enId: 'en_r', uid: 'mr', realName: '代表隊球員' });
    b.set(db.doc(rp(cid, 'pl_g1')), { teamId: 'club_c', enId: 'en_gone', uid: 'mg', realName: '孤兒隊球員' });
    // 孤兒：enId 指向不存在的 entryPrivate（退修 Flash P2-3）
    b.set(db.doc(rp(cid, 'pl_o1')), { teamId: 'club_c', enId: 'en_missing', uid: 'mo', realName: '孤兒球員' });
    b.set(db.doc(rp(cid, 'pl_o2')), { teamId: 'club_c', enId: 'en_missing', uid: null, realName: '孤兒代填' });
  }
  await b.commit();
}

const listMine = (db: Firestore, cid: string, uid: string, teamId = 'club_c') => getDocs(query(collection(db, `competitions/${cid}/entryPrivate`),
  where('teamId', '==', teamId), where('registeredByUid', '==', uid), where('regRole', '==', 'coach'), limit(10)));
const listRoster = (db: Firestore, cid: string, enId: string) => getDocs(query(collection(db, `competitions/${cid}/rosterPrivate`),
  where('enId', '==', enId), limit(60)));

describe('isCoachOf：教練只能讀自己報的隊', () => {
  beforeEach(async () => { await loadRules(); await clearDb(); await seedBase(); await seedCoach(); });
  afterEach(async () => { await closeClients(); });
  afterAll(async () => { await clearDb(); });

  it('allow：報隊教練讀自己隊的 entryPrivate（單筆、帶三個條件的列表）', async () => {
    await assertSucceeds(get1(as('coachc'), ep('cp_pub', 'en_c')));
    await assertSucceeds(listMine(as('coachc'), 'cp_pub', 'coachc'));
  });

  it('allow：報隊教練讀自己隊的 rosterPrivate（本人登錄、代填、帶 enId 的列表）', async () => {
    await assertSucceeds(get1(as('coachc'), rp('cp_pub', 'pl_c1')));
    await assertSucceeds(get1(as('coachc'), rp('cp_pub', 'pl_c2')));
    await assertSucceeds(listRoster(as('coachc'), 'cp_pub', 'en_c'));
  });

  it('deny：同俱樂部另一位教練讀不到別人報的隊', async () => {
    await assertFails(get1(as('coach2'), ep('cp_pub', 'en_c')));
    await assertFails(listMine(as('coach2'), 'cp_pub', 'coachc'));
    await assertFails(get1(as('coach2'), rp('cp_pub', 'pl_c1')));
    await assertFails(listRoster(as('coach2'), 'cp_pub', 'en_c'));
  });

  it('deny：教練讀不到代表報的隊、以前以代表身分報的隊、沒有 regRole 的舊報隊', async () => {
    await assertFails(get1(as('coachc'), ep('cp_pub', 'en_r')));
    await assertFails(get1(as('coachc'), ep('cp_pub', 'en_x')));
    await assertFails(get1(as('coachc'), ep('cp_pub', 'en_old')));
    await assertFails(get1(as('coachc'), rp('cp_pub', 'pl_r1')));
    await assertFails(listRoster(as('coachc'), 'cp_pub', 'en_r'));
  });

  it('deny：列表少了 regRole 或 registeredByUid 條件、或查別人的 uid', async () => {
    const db = as('coachc');
    await assertFails(getDocs(query(collection(db, 'competitions/cp_pub/entryPrivate'),
      where('teamId', '==', 'club_c'), where('registeredByUid', '==', 'coachc'), limit(10))));
    await assertFails(getDocs(query(collection(db, 'competitions/cp_pub/entryPrivate'),
      where('teamId', '==', 'club_c'), where('regRole', '==', 'coach'), limit(10))));
    await assertFails(listMine(db, 'cp_pub', 'coach2'));
    await assertFails(getDocs(query(collection(db, 'competitions/cp_pub/rosterPrivate'), where('teamId', '==', 'club_c'), limit(10))));
  });

  it('deny：非教練（本隊球員、別隊代表、陌生人、未登入）讀不到教練隊', async () => {
    for (const who of ['mc', 'repb', 'stranger']) {
      await assertFails(get1(as(who), ep('cp_pub', 'en_c')));
      await assertFails(listMine(as(who), 'cp_pub', who));
      await assertFails(get1(as(who), rp('cp_pub', 'pl_c2')));
      await assertFails(listRoster(as(who), 'cp_pub', 'en_c'));
    }
    await assertFails(get1(anon(), ep('cp_pub', 'en_c')));
    await assertFails(get1(anon(), rp('cp_pub', 'pl_c1')));
  });

  it('deny：撤職後（鏡像 coachUids 移除）讀不到；教練全被移除、欄位不存在也讀不到', async () => {
    await adminDb().doc('cpClubs/club_c').set({ repUids: ['repc'], coachUids: ['coach2'], name: '丙隊' });
    await assertFails(get1(as('coachc'), ep('cp_pub', 'en_c')));
    await assertFails(listMine(as('coachc'), 'cp_pub', 'coachc'));
    await assertFails(get1(as('coachc'), rp('cp_pub', 'pl_c1')));
    await assertFails(listRoster(as('coachc'), 'cp_pub', 'en_c'));
    await adminDb().doc('cpClubs/club_c').set({ repUids: ['repc'], name: '丙隊' });
    await assertFails(get1(as('coachc'), ep('cp_pub', 'en_c')));
    await assertFails(get1(as('coachc'), rp('cp_pub', 'pl_c2')));
  });

  it('deny：鏡像被刪（俱樂部刪除）讀不到', async () => {
    await adminDb().doc('cpClubs/club_c').delete();
    await assertFails(get1(as('coachc'), ep('cp_pub', 'en_c')));
    await assertFails(get1(as('coachc'), rp('cp_pub', 'pl_c1')));
  });

  it('deny：報隊者刪帳號（registeredByUid 為 null）後，沒有人能以教練身分讀', async () => {
    await assertFails(get1(as('coachc'), ep('cp_pub', 'en_gone')));
    await assertFails(get1(as('coachc'), rp('cp_pub', 'pl_g1')));
  });

  it('deny：賽事讀不到（草稿、內部期非測試者）時教練也讀不到', async () => {
    await assertFails(get1(as('coachc'), ep('cp_draft', 'en_c')));
    await assertFails(get1(as('coachc'), rp('cp_draft', 'pl_c1')));
    await assertFails(get1(as('coachc'), ep('cp_int', 'en_c')));
    await assertFails(listRoster(as('coachc'), 'cp_int', 'en_c'));
  });

  it('既有權限不變：代表讀全隊（含教練隊）、球員讀自己、主辦與管理員照舊', async () => {
    await assertSucceeds(get1(as('repc'), ep('cp_pub', 'en_c')));
    await assertSucceeds(get1(as('repc'), ep('cp_pub', 'en_r')));
    await assertSucceeds(getDocs(query(collection(as('repc'), 'competitions/cp_pub/entryPrivate'), where('teamId', '==', 'club_c'), limit(10))));
    await assertSucceeds(get1(as('repc'), rp('cp_pub', 'pl_c1')));
    await assertSucceeds(get1(as('mc'), rp('cp_pub', 'pl_c1')));
    await assertSucceeds(get1(as('host'), ep('cp_pub', 'en_c')));
    await assertSucceeds(get1(as('admin', 'admin'), rp('cp_pub', 'pl_c2')));
    // 別隊代表照舊讀不到
    await assertFails(get1(as('repb'), ep('cp_pub', 'en_r')));
  });

  it('孤兒（rosterPrivate.enId 指向不存在的 entryPrivate）：教練 get／list 都拒絕；同一次查詢的其他合法讀者不受影響', async () => {
    await assertFails(get1(as('coachc'), rp('cp_pub', 'pl_o1')));
    await assertFails(get1(as('coachc'), rp('cp_pub', 'pl_o2')));
    await assertFails(listRoster(as('coachc'), 'cp_pub', 'en_missing'));
    // 代表用 teamId 列整隊（結果含孤兒文件）照常成功、拿得到孤兒文件：代表分支先成立，孤兒的教練分支不影響整筆查詢
    const all = await assertSucceeds(getDocs(query(collection(as('repc'), 'competitions/cp_pub/rosterPrivate'),
      where('teamId', '==', 'club_c'), limit(60))));
    const ids = all.docs.map(d => d.id);
    for (const id of ['pl_c1', 'pl_c2', 'pl_o1', 'pl_o2']) if (!ids.includes(id)) throw new Error(`代表列表缺 ${id}`);
    // 教練列自己隊（enId == en_c）不會掃到孤兒，照常成功
    const mine = await assertSucceeds(listRoster(as('coachc'), 'cp_pub', 'en_c'));
    if (mine.docs.some(d => d.id.startsWith('pl_o'))) throw new Error('教練列表不該含孤兒');
    // 本人讀自己的孤兒列照常
    await assertSucceeds(get1(as('mo'), rp('cp_pub', 'pl_o1')));
  });

  it('名單頁查詢形狀 teamId＋enId（FC-B listRosterPrivateOfEntry／listRosterMissingRealName）：代表、報隊教練可；只帶 enId 代表被拒；別隊代表、同隊沒報的教練被拒', async () => {
    const q = (who: string, withTeam: boolean) => getDocs(query(collection(as(who), 'competitions/cp_pub/rosterPrivate'),
      ...(withTeam ? [where('teamId', '==', 'club_c')] : []), where('enId', '==', 'en_c'), limit(100)));
    await assertSucceeds(q('repc', true));
    await assertSucceeds(q('coachc', true));
    await assertSucceeds(q('host', true));
    // 背號第三階段 Opus 審 P1-1：只帶 enId 時代表那一支證明不了，查詢被拒（原寫法）
    await assertFails(q('repc', false));
    await assertFails(q('repb', true));
    await assertFails(q('coach2', true));
  });

  it('教練 list 缺等值條件一律拒絕（rosterPrivate 沒帶 enId、entryPrivate 少任一條件）', async () => {
    const db = as('coachc');
    await assertFails(getDocs(query(collection(db, 'competitions/cp_pub/rosterPrivate'), limit(60))));
    await assertFails(getDocs(query(collection(db, 'competitions/cp_pub/rosterPrivate'), where('uid', '==', 'mc'), limit(60))));
    await assertFails(getDocs(query(collection(db, 'competitions/cp_pub/entryPrivate'),
      where('registeredByUid', '==', 'coachc'), where('regRole', '==', 'coach'), limit(10))));
    await assertFails(getDocs(query(collection(db, 'competitions/cp_pub/entryPrivate'), limit(10))));
    // 超過 100 筆上限
    await assertFails(getDocs(query(collection(db, 'competitions/cp_pub/rosterPrivate'), where('enId', '==', 'en_c'), limit(101))));
  });

  it('前端實際查詢形狀（FC-B cp-repo.ts listCoachEntryPrivate：teamId＋registeredByUid＋regRole==coach，limit 100）可證明合法；前端 listRosterPrivate(cid) 不帶條件的形狀教練會被拒', async () => {
    const db = as('coachc');
    const snap = await assertSucceeds(getDocs(query(collection(db, 'competitions/cp_pub/entryPrivate'),
      where('teamId', '==', 'club_c'), where('registeredByUid', '==', 'coachc'), where('regRole', '==', 'coach'), limit(100))));
    if (snap.docs.map(d => d.id).join(',') !== 'en_c') throw new Error(`預期只拿到 en_c，實際 ${snap.docs.map(d => d.id).join(',')}`);
    // FC-B getEntryPrivate 單筆讀
    await assertSucceeds(get1(db, ep('cp_pub', 'en_c')));
    // FC-B listRosterPrivate(cid) 不帶 uid：教練被拒（教練看球員私密要帶 enId 等值條件，見設計書 §2.4）
    await assertFails(getDocs(query(collection(db, 'competitions/cp_pub/rosterPrivate'), limit(100))));
    await assertSucceeds(getDocs(query(collection(db, 'competitions/cp_pub/rosterPrivate'), where('enId', '==', 'en_c'), limit(100))));
  });

  it('教練仍不能寫私密文件', async () => {
    const { setDoc, updateDoc } = await import('firebase/firestore');
    await assertFails(updateDoc(doc(as('coachc'), ep('cp_pub', 'en_c')), { contactPhone: '0999' }));
    await assertFails(setDoc(doc(as('coachc'), rp('cp_pub', 'pl_new')), { teamId: 'club_c', enId: 'en_c', uid: 'x', realName: 'x' }));
  });
});
