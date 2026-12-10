/**
 * 第 2 批：取消與刪除賽事。
 *   A 主辦取消賽事：要寫原因、取消後對外仍看得到（含原因）、各動作被擋、首場前仍可刪除。
 *   B 刪除（含收尾）：只有主辦（協辦、隊長、路人不行）；刪到一半失敗 → 賽事鎖住（下架＋刪除中）、
 *     持有者 cpMine 先帶下架旗標、刪除中各動作被擋 → 主辦重跑完成 → 刪除後各動作 COMPETITION_NOT_FOUND。
 *   C 刪除條件：首場後、或首場前已有開打場次 → DELETE_AFTER_START；管理員不受限。
 * 捷徑（另見 _world.ts 檔頭）：「刪到一半失敗」用包一層會失敗的 recursiveDelete 模擬（與 test-emu/host.test.ts 同一做法）。
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { doc, getDoc } from 'firebase/firestore';
import { adminDb, assertFails, assertSucceeds, clientDb, closeClients } from '../test-rules/_harness.js';
import { runCallable } from '../src/cp/callable.js';
import { handleCpHost } from '../src/cp/host.js';
import { handleCpEntry } from '../src/cp/entry.js';
import {
  CLUBS, R, World, approve, clubId, createAndPublish, fillRoster, inviteStaff, registerTeam, resetWorld, setupScheduled
} from './_world.js';
import { ScorerPad } from './_scoring.js';
import { expectInvariants } from './_invariants.js';

afterEach(async () => { await closeClients(); });

const en = (w: World, i: number) => w.enIdOf[CLUBS[i]];
const WIN = (w: World) => [{ date: w.t.D1, start: '09:00', end: '18:00' }, { date: w.t.D2, start: '09:00', end: '18:00' }];

/** recursiveDelete 會失敗的 deps（模擬刪到一半中斷） */
function brokenDeleteDeps(w: World, at: number) {
  const base = w.deps(at);
  const db = new Proxy(base.db, {
    get(t, k): unknown {
      if (k === 'recursiveDelete') return async () => { throw new Error('模擬中斷'); };
      const v = (t as unknown as Record<string | symbol, unknown>)[k];
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    }
  });
  return { ...base, db };
}

describe('A 主辦取消賽事', () => {
  const w = new World();
  beforeAll(async () => {
    await resetWorld(4);
    await createAndPublish(w, { maxTeams: 2 });
    for (const i of [0, 1]) { await registerTeam(w, i); await approve(w, i); await fillRoster(w, i); }
  });

  it('1. 路人、隊長不能取消；取消要寫原因；取消後狀態與原因對外可讀', async () => {
    await w.fails(handleCpHost, R.stranger, { action: 'setStatus', cid: w.cid, status: 'cancelled', reason: '路人取消' }, w.t.reg, 'NOT_HOST');
    await w.fails(handleCpHost, R.cap(0), { action: 'setStatus', cid: w.cid, status: 'cancelled', reason: '隊長取消' }, w.t.reg, 'NOT_HOST');
    await w.fails(handleCpHost, R.host, { action: 'setStatus', cid: w.cid, status: 'cancelled' }, w.t.reg, 'FIELD_REQUIRED');
    await w.host(R.host, { action: 'setStatus', status: 'cancelled', reason: '報名隊數不足' }, w.t.reg);
    const seen = await assertSucceeds(getDoc(doc(clientDb(null), `competitions/${w.cid}`)));
    expect(seen.get('status')).toBe('cancelled');
    expect(seen.get('statusReason')).toBe('報名隊數不足');
    await expectInvariants(w);
  });

  it('2. 取消後：改資料、報名、撤隊、改名單、加協辦、發邀請、結束、改回發布都被擋；公告仍可發', async () => {
    const at = w.t.reg;
    await w.fails(handleCpHost, R.host, { action: 'update', cid: w.cid, name: '改名' }, at, 'COMPETITION_CLOSED');
    await w.fails(handleCpEntry, R.cap(2), { action: 'registerEntry', cid: w.cid, dvId: w.dvId, teamId: clubId(2) }, at, 'COMPETITION_NOT_OPEN');
    await w.fails(handleCpEntry, R.cap(0), { action: 'withdrawEntry', cid: w.cid, enId: en(w, 0) }, at, 'COMPETITION_NOT_OPEN');
    await w.fails(handleCpEntry, R.cap(0), {
      action: 'addRosterByRep', cid: w.cid, enId: en(w, 0), number: 99, realName: '晚到', privacyAck: true
    }, at, 'COMPETITION_NOT_OPEN');
    await w.fails(handleCpHost, R.host, { action: 'addCoHosts', cid: w.cid, uids: [R.stranger.uid] }, at, 'COMPETITION_CLOSED');
    await w.fails(handleCpHost, R.host, { action: 'createInvite', cid: w.cid, roles: ['scorer'], matchIds: [] }, at, 'COMPETITION_CLOSED');
    await w.fails(handleCpHost, R.host, { action: 'endCompetition', cid: w.cid, reason: '取消後結束' }, at, 'STATUS_NOT_EDITABLE');
    await w.fails(handleCpHost, R.host, { action: 'setStatus', cid: w.cid, status: 'published' }, at, 'STATUS_TRANSITION');
    await w.fails(handleCpHost, R.host, { action: 'unpublish', cid: w.cid, ack: true }, at, 'STATUS_TRANSITION');
    await w.host(R.host, { action: 'postNotice', text: '賽事取消，報名費全額退還' }, at);
    await expectInvariants(w);
  });

  it('3. 取消後、首場前，主辦仍可刪除', async () => {
    await w.host(R.host, { action: 'delete' }, w.t.reg);
    expect((await adminDb().doc(`competitions/${w.cid}`).get()).exists).toBe(false);
  });
});

describe('B 刪除賽事（含收尾）', () => {
  const w = new World();
  const holders = () => [R.host.uid, R.co.uid, R.scorer.uid, R.cap(0).uid, R.cap(1).uid];
  beforeAll(async () => {
    await resetWorld(4);
    await createAndPublish(w, { maxTeams: 2 });
    for (const i of [0, 1]) { await registerTeam(w, i); await approve(w, i); await fillRoster(w, i); }
    await inviteStaff(w, R.scorer, 'scorer', [], w.t.reg);
  });

  it('1. 刪除前：主辦、協辦、記分員、兩隊隊長都有 cpMine；協辦、隊長、路人、記分員不能刪', async () => {
    for (const u of holders()) expect((await adminDb().doc(`cpMine/${u}/items/${w.cid}`).get()).exists, u).toBe(true);
    for (const who of [R.co, R.cap(0), R.stranger, R.scorer]) {
      await w.fails(handleCpHost, who, { action: 'delete', cid: w.cid }, w.t.reg, 'NOT_PRIMARY_HOST');
    }
    await expectInvariants(w);
  });

  it('2. 刪到一半中斷：賽事被鎖成下架＋刪除中、cpMine 帶下架旗標、收尾名單已存；對外讀不到、主辦方讀得到', async () => {
    const out = await runCallable(brokenDeleteDeps(w, w.t.reg), { uid: R.host.uid, token: {} }, { action: 'delete', cid: w.cid }, handleCpHost);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.error.reason).toBe('INTERNAL');
    const comp = await w.comp();
    expect(comp.hidden).toBe(true);
    expect(comp.deletingAt).toBeTruthy();
    for (const u of holders()) expect((await adminDb().doc(`cpMine/${u}/items/${w.cid}`).get()).get('hidden'), u).toBe(true);
    expect([...((await adminDb().doc(`cpDeleteCleanup/${w.cid}`).get()).get('uids') as string[])].sort()).toEqual([...holders()].sort());
    await assertFails(getDoc(doc(clientDb(null), `competitions/${w.cid}`)));
    await assertFails(getDoc(doc(clientDb(R.cap(0)), `competitions/${w.cid}`)));
    await assertSucceeds(getDoc(doc(clientDb(R.host), `competitions/${w.cid}`)));
    await assertSucceeds(getDoc(doc(clientDb(R.co), `competitions/${w.cid}`)));
  });

  it('3. 刪除中：報名、撤隊、改資料、公告、改狀態、退回籌備、改主辦、管理員下架與公告全部被擋', async () => {
    const at = w.t.reg;
    await w.fails(handleCpEntry, R.cap(2), { action: 'registerEntry', cid: w.cid, dvId: w.dvId, teamId: clubId(2) }, at, 'COMPETITION_HIDDEN');
    await w.fails(handleCpEntry, R.cap(0), { action: 'withdrawEntry', cid: w.cid, enId: en(w, 0) }, at, 'COMPETITION_HIDDEN');
    await w.fails(handleCpHost, R.host, { action: 'update', cid: w.cid, name: '改名' }, at, 'COMPETITION_HIDDEN');
    await w.fails(handleCpHost, R.co, { action: 'postNotice', cid: w.cid, text: '刪除中公告' }, at, 'COMPETITION_HIDDEN');
    await w.fails(handleCpHost, R.host, { action: 'setStatus', cid: w.cid, status: 'postponed', reason: '延期' }, at, 'COMPETITION_HIDDEN');
    await w.fails(handleCpHost, R.host, { action: 'unpublish', cid: w.cid, ack: true }, at, 'COMPETITION_DELETING');
    await w.fails(handleCpHost, R.host, { action: 'switchHostToClub', cid: w.cid, hostTeamId: clubId(0) }, at, 'COMPETITION_DELETING');
    await w.fails(handleCpHost, R.admin, { action: 'moderate', cid: w.cid, hidden: false }, at, 'COMPETITION_DELETING');
    await w.fails(handleCpHost, R.admin, { action: 'postNotice', cid: w.cid, text: '管理員公告' }, at, 'COMPETITION_DELETING');
    // 協辦仍不能代為收尾
    await w.fails(handleCpHost, R.co, { action: 'delete', cid: w.cid }, at, 'NOT_PRIMARY_HOST');
  });

  it('4. 主辦重跑完成：賽事與子集合、全部 cpMine、收尾文件都清掉；刪除稽核記一次重試；建立次數不退回', async () => {
    const quotaBefore = (await adminDb().doc(`cpHostQuota/${R.host.uid}`).get()).data()!;
    await w.host(R.host, { action: 'delete' }, w.t.reg);
    expect((await adminDb().doc(`competitions/${w.cid}`).get()).exists).toBe(false);
    expect((await adminDb().collection(`competitions/${w.cid}/entries`).get()).size).toBe(0);
    expect((await adminDb().collection(`competitions/${w.cid}/rosterPrivate`).get()).size).toBe(0);
    for (const u of holders()) expect((await adminDb().doc(`cpMine/${u}/items/${w.cid}`).get()).exists, u).toBe(false);
    expect((await adminDb().doc(`cpDeleteCleanup/${w.cid}`).get()).exists).toBe(false);
    expect((await adminDb().doc(`cpAudits/del_${w.cid}`).get()).get('retries')).toBe(1);
    const quota = (await adminDb().doc(`cpHostQuota/${R.host.uid}`).get()).data()!;
    expect(quota.activeCids ?? []).not.toContain(w.cid);
    expect((quota.recentCreates as unknown[]).length).toBe((quotaBefore.recentCreates as unknown[]).length);
  });

  it('5. 刪除後：再刪、報名、公告、管理員動作一律 COMPETITION_NOT_FOUND', async () => {
    const at = w.t.reg;
    await w.fails(handleCpHost, R.host, { action: 'delete', cid: w.cid }, at, 'COMPETITION_NOT_FOUND');
    await w.fails(handleCpHost, R.admin, { action: 'delete', cid: w.cid }, at, 'COMPETITION_NOT_FOUND');
    await w.fails(handleCpEntry, R.cap(2), { action: 'registerEntry', cid: w.cid, dvId: w.dvId, teamId: clubId(2) }, at, 'COMPETITION_NOT_FOUND');
    await w.fails(handleCpHost, R.host, { action: 'postNotice', cid: w.cid, text: '刪除後公告' }, at, 'COMPETITION_NOT_FOUND');
    await w.fails(handleCpHost, R.admin, { action: 'moderate', cid: w.cid, hidden: true, reason: '刪除後下架' }, at, 'COMPETITION_NOT_FOUND');
  });
});

describe('C 刪除條件', () => {
  const w = new World();
  beforeAll(async () => {
    await resetWorld(4);
    await setupScheduled(w, { teams: 4 });
  });

  it('首場前但已有開打場次 → 主辦 DELETE_AFTER_START；首場後也是；管理員可刪', async () => {
    const m = (await w.matches())[0];
    await inviteStaff(w, R.scorer, 'scorer', [m.id]);
    const pad = new ScorerPad(w, R.scorer, m.id);
    await pad.takeover();
    await pad.kickoff();
    await w.trigger(m.id, m as Record<string, unknown>, w.t.preMatch);
    expect((await w.match(m.id)).status).toBe('live');
    await w.fails(handleCpHost, R.host, { action: 'delete', cid: w.cid }, w.t.preMatch, 'DELETE_AFTER_START');
    await w.fails(handleCpHost, R.host, { action: 'delete', cid: w.cid }, w.t.matchDay, 'DELETE_AFTER_START');
    expect((await w.comp()).deletingAt ?? null).toBeNull();
    await expectInvariants(w, { windows: WIN(w) });
    await w.host(R.admin, { action: 'delete' }, w.t.matchDay);
    expect((await adminDb().doc(`competitions/${w.cid}`).get()).exists).toBe(false);
    for (const u of [R.host.uid, R.scorer.uid, R.cap(0).uid]) {
      expect((await adminDb().doc(`cpMine/${u}/items/${w.cid}`).get()).exists, u).toBe(false);
    }
  });
});
