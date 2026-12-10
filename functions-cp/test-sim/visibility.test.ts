/**
 * 第 2 批：可見與可操作。
 *   A 內部期（cpConfig/launch.isPublic=false）：只有管理員與測試者能建、能報、能讀；開放後舊的內部賽事仍是 internal。
 *   B 草稿 → 發布 → 退回籌備 → 再發布 → 管理員下架 → 恢復：訪客（未登入）、路人、隊長、主辦各自看得到什麼、能做什麼。
 * 讀取一律走用戶端 SDK＋asia-main Rules（clientDb）；動作走 Callable。
 * 捷徑（另見 _world.ts 檔頭）：內部期開關與測試者名單直接寫 cpConfig（正式由主站 cpAdminOps 寫）。
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { doc, getDoc } from 'firebase/firestore';
import { adminDb, assertFails, assertSucceeds, clientDb, closeClients } from '../test-rules/_harness.js';
import { handleCpHost } from '../src/cp/host.js';
import { handleCpEntry } from '../src/cp/entry.js';
import { CLUBS, R, World, approve, clubId, fillRoster, registerTeam, resetWorld, type Who } from './_world.js';
import { expectInvariants } from './_invariants.js';

afterEach(async () => { await closeClients(); });

const VISITOR = null;
const en = (w: World, i: number) => w.enIdOf[CLUBS[i]];

/** 建立草稿（不加協辦、不發布）；欄位與 createAndPublish 相同 */
async function createDraft(w: World, host: Who = R.host): Promise<void> {
  const r = await w.ok<{ cid: string; dvIds: string[] }>(handleCpHost, host, {
    action: 'create', name: '【模擬】可見性', hostType: 'personal', sport: 'football', timezone: 'Asia/Taipei', category: 'league',
    regOpenAt: w.t.regOpenAt, regCloseAt: w.t.regCloseAt, firstMatchAt: w.t.firstMatchAt, lastMatchAt: w.t.lastMatchAt,
    venues: [{ name: 'A 場', address: '台北市' }, { name: 'B 場', address: '台北市' }],
    divisions: [{ name: '成人組', playersOnField: 5, maxTeams: 4, rosterMin: 1, rosterMax: 10 }]
  }, w.t.reg);
  w.cid = r.cid;
  w.dvId = r.dvIds[0];
}

/** 用戶端讀一份文件，回傳是否被 Rules 放行 */
async function canGet(who: Who | null, path: string): Promise<boolean> {
  try {
    await getDoc(doc(clientDb(who), path));
    return true;
  } catch (e) {
    if ((e as { code?: string }).code === 'permission-denied') return false;
    throw e;
  }
}

async function readersOf(path: string, list: Array<[string, Who | null]>): Promise<Record<string, boolean>> {
  const out: Record<string, boolean> = {};
  for (const [name, who] of list) out[name] = await canGet(who, path);
  return out;
}

const PEOPLE: Array<[string, Who | null]> = [
  ['訪客', VISITOR], ['路人', R.stranger], ['隊長', R.cap(0)], ['主辦', R.host], ['協辦', R.co], ['管理員', R.admin]
];

describe('A 內部期', () => {
  const w = new World();
  const pub = new World(w.t.T0);
  beforeAll(async () => {
    await resetWorld(4);
    await adminDb().doc('cpConfig/launch').set({ isPublic: false });
    await adminDb().doc(`cpConfig/launch/testers/${R.host.uid}`).set({ at: new Date() });
  });

  it('1. 非測試者不能建、不能報；測試者建的賽事是 internal；協辦對象也要是測試者', async () => {
    await w.fails(handleCpHost, R.stranger, { action: 'create', name: 'x' }, w.t.reg, 'INTERNAL_PERIOD');
    await createDraft(w);
    expect((await w.comp()).visibility).toBe('internal');
    await w.fails(handleCpHost, R.host, { action: 'addCoHosts', cid: w.cid, uids: [R.co.uid] }, w.t.reg, 'COHOST_TARGET_NO_ACCESS');
    await adminDb().doc(`cpConfig/launch/testers/${R.co.uid}`).set({ at: new Date() });
    await w.host(R.host, { action: 'addCoHosts', uids: [R.co.uid] }, w.t.reg);
    await w.host(R.host, { action: 'publish' }, w.t.reg);
    await w.fails(handleCpEntry, R.cap(0), { action: 'registerEntry', cid: w.cid, dvId: w.dvId, teamId: clubId(0) }, w.t.reg, 'INTERNAL_PERIOD');
    // 對外開關文件任何人可讀（前端入口判斷用）
    await assertSucceeds(getDoc(doc(clientDb(VISITOR), 'cpConfig/launch')));
  });

  it('2. 讀取：已發布的內部賽事只有測試者（主辦、協辦）與管理員讀得到', async () => {
    expect(await readersOf(`competitions/${w.cid}`, PEOPLE)).toEqual({
      訪客: false, 路人: false, 隊長: false, 主辦: true, 協辦: true, 管理員: true
    });
    // 隊長成為測試者後可報名、可讀
    await adminDb().doc(`cpConfig/launch/testers/${R.cap(0).uid}`).set({ at: new Date() });
    await registerTeam(w, 0);
    expect(await canGet(R.cap(0), `competitions/${w.cid}`)).toBe(true);
  });

  it('3. 對外開放後：舊的內部賽事仍是 internal，路人與一般用戶照樣看不到也報不了；測試者主辦也改由管理員處理', async () => {
    await adminDb().doc('cpConfig/launch').set({ isPublic: true });
    expect((await w.comp()).visibility).toBe('internal');
    await w.fails(handleCpEntry, R.cap(1), { action: 'registerEntry', cid: w.cid, dvId: w.dvId, teamId: clubId(1) }, w.t.reg, 'INTERNAL_COMPETITION');
    // 開放後閘門不再查測試者名單：測試者主辦的 Callable 也被擋（Rules 讀取仍放行測試者）
    await w.fails(handleCpHost, R.host, { action: 'postNotice', cid: w.cid, text: '開放後公告' }, w.t.reg, 'INTERNAL_COMPETITION');
    expect(await canGet(R.host, `competitions/${w.cid}`)).toBe(true);
    expect(await canGet(R.stranger, `competitions/${w.cid}`)).toBe(false);
    await w.host(R.admin, { action: 'postNotice', text: '管理員公告' }, w.t.reg);
    // 開放後新建的賽事是 public
    await createDraft(pub, R.co);
    expect((await pub.comp()).visibility).toBe('public');
    await expectInvariants(w);
  });
});

describe('B 草稿／發布／退回籌備／下架恢復', () => {
  const w = new World();
  beforeAll(async () => {
    await resetWorld(4);
    await createDraft(w);
    await w.host(R.host, { action: 'addCoHosts', uids: [R.co.uid] }, w.t.reg);
  });

  it('1. 草稿：只有主辦、協辦、管理員讀得到；隊長不能報名', async () => {
    expect(await readersOf(`competitions/${w.cid}`, PEOPLE)).toEqual({
      訪客: false, 路人: false, 隊長: false, 主辦: true, 協辦: true, 管理員: true
    });
    expect(await canGet(VISITOR, `competitions/${w.cid}/divisions/${w.dvId}`)).toBe(false);
    await w.fails(handleCpEntry, R.cap(0), { action: 'registerEntry', cid: w.cid, dvId: w.dvId, teamId: clubId(0) }, w.t.reg, 'COMPETITION_NOT_OPEN');
  });

  it('2. 發布：所有人讀得到賽事與組別；報隊私密只有主辦方與該隊代表、球員私密另加本人', async () => {
    await w.host(R.host, { action: 'publish' }, w.t.reg);
    expect(Object.values(await readersOf(`competitions/${w.cid}`, PEOPLE)).every(Boolean)).toBe(true);
    expect(await canGet(VISITOR, `competitions/${w.cid}/divisions/${w.dvId}`)).toBe(true);
    for (const i of [0, 1]) { await registerTeam(w, i); await approve(w, i); await fillRoster(w, i); }
    expect(await canGet(VISITOR, `competitions/${w.cid}/entries/${en(w, 0)}`)).toBe(true);
    expect(await readersOf(`competitions/${w.cid}/entryPrivate/${en(w, 0)}`, [...PEOPLE, ['別隊隊長', R.cap(1)]])).toEqual({
      訪客: false, 路人: false, 隊長: true, 主辦: true, 協辦: true, 管理員: true, 別隊隊長: false
    });
    // 南區的第一位球員是隊長本人（joinRoster）
    const plSelf = w.playersOf[en(w, 1)][0];
    expect(await canGet(VISITOR, `competitions/${w.cid}/roster/${plSelf}`)).toBe(true);
    expect(await readersOf(`competitions/${w.cid}/rosterPrivate/${plSelf}`, [['訪客', VISITOR], ['北區隊長', R.cap(0)], ['本人', R.cap(1)], ['主辦', R.host]])).toEqual({
      訪客: false, 北區隊長: false, 本人: true, 主辦: true
    });
    await expectInvariants(w);
  });

  it('3. 退回籌備：回到草稿，報隊全部系統退件、隊長的清單移除；對外讀不到；再發布後可重新報名', async () => {
    await w.fails(handleCpHost, R.host, { action: 'unpublish', cid: w.cid }, w.t.reg, 'ACK_REQUIRED');
    const r = await w.host<{ status: string; entries: number }>(R.host, { action: 'unpublish', ack: true }, w.t.reg);
    expect(r).toMatchObject({ status: 'draft', entries: 2 });
    expect((await w.entries()).map(e => [e.status, e.withdrawCause])).toEqual([['withdrawn', 'unpublished'], ['withdrawn', 'unpublished']]);
    expect((await adminDb().doc(`cpMine/${R.cap(0).uid}/items/${w.cid}`).get()).exists).toBe(false);
    expect(await readersOf(`competitions/${w.cid}`, PEOPLE)).toEqual({
      訪客: false, 路人: false, 隊長: false, 主辦: true, 協辦: true, 管理員: true
    });
    await w.fails(handleCpEntry, R.cap(0), { action: 'registerEntry', cid: w.cid, dvId: w.dvId, teamId: clubId(0) }, w.t.reg, 'COMPETITION_NOT_OPEN');
    await w.host(R.co, { action: 'publish' }, w.t.reg);
    expect((await w.comp()).republishedAt).toBeTruthy();
    await registerTeam(w, 0);
    await approve(w, 0);
    await expectInvariants(w);
  });

  it('4. 管理員下架：只有主辦方與管理員讀得到（含下架原因）；主辦方動作與隊長報名都被擋；cpMine 帶下架旗標', async () => {
    await w.fails(handleCpHost, R.host, { action: 'moderate', cid: w.cid, hidden: true, reason: '主辦自己下架' }, w.t.reg, 'NOT_ADMIN');
    await w.host(R.admin, { action: 'moderate', hidden: true, reason: '收到檢舉，待查' }, w.t.reg);
    await w.fails(handleCpHost, R.admin, { action: 'moderate', cid: w.cid, hidden: true, reason: '再下架' }, w.t.reg, 'NO_CHANGE');
    expect(await readersOf(`competitions/${w.cid}`, PEOPLE)).toEqual({
      訪客: false, 路人: false, 隊長: false, 主辦: true, 協辦: true, 管理員: true
    });
    const seen = await getDoc(doc(clientDb(R.host), `competitions/${w.cid}`));
    expect(seen.get('hiddenReason')).toBe('收到檢舉，待查');
    expect(await canGet(VISITOR, `competitions/${w.cid}/entries/${en(w, 0)}`)).toBe(false);
    await w.fails(handleCpHost, R.host, { action: 'update', cid: w.cid, name: '改名' }, w.t.reg, 'COMPETITION_HIDDEN');
    await w.fails(handleCpHost, R.co, { action: 'postNotice', cid: w.cid, text: '下架中公告' }, w.t.reg, 'COMPETITION_HIDDEN');
    await w.fails(handleCpHost, R.host, { action: 'delete', cid: w.cid }, w.t.reg, 'COMPETITION_HIDDEN');
    await w.fails(handleCpHost, R.host, { action: 'unpublish', cid: w.cid, ack: true }, w.t.reg, 'COMPETITION_HIDDEN');
    await w.fails(handleCpEntry, R.cap(2), { action: 'registerEntry', cid: w.cid, dvId: w.dvId, teamId: clubId(2) }, w.t.reg, 'COMPETITION_HIDDEN');
    await w.fails(handleCpEntry, R.cap(0), { action: 'withdrawEntry', cid: w.cid, enId: en(w, 0) }, w.t.reg, 'COMPETITION_HIDDEN');
    for (const u of [R.host.uid, R.co.uid, R.cap(0).uid]) {
      expect((await adminDb().doc(`cpMine/${u}/items/${w.cid}`).get()).get('hidden'), u).toBe(true);
    }
    // 管理員下架期間仍可操作（例如公告）
    await w.host(R.admin, { action: 'postNotice', text: '管理員說明' }, w.t.reg);
  });

  it('5. 管理員恢復：對外重新可讀、原因清空、cpMine 旗標拿掉；主辦方恢復操作', async () => {
    await w.fails(handleCpHost, R.admin, { action: 'moderate', cid: w.cid, hidden: false, reason: '不該帶原因' }, w.t.reg, 'UNKNOWN_FIELD');
    await w.host(R.admin, { action: 'moderate', hidden: false }, w.t.reg);
    expect(Object.values(await readersOf(`competitions/${w.cid}`, PEOPLE)).every(Boolean)).toBe(true);
    expect((await w.comp()).hiddenReason).toBeNull();
    for (const u of [R.host.uid, R.co.uid, R.cap(0).uid]) {
      expect((await adminDb().doc(`cpMine/${u}/items/${w.cid}`).get()).get('hidden'), u).toBe(false);
    }
    await w.host(R.co, { action: 'postNotice', text: '恢復後公告' }, w.t.reg);
    await registerTeam(w, 2);
    await expectInvariants(w);
  });
});
