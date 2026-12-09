/**
 * 鎖定名單：已核准隊伍名單人數要達組別下限（rosterMin，至少 1 人）才能鎖定（站長 12-09，顧問 §3.1520）。
 * 只看人數；隊長還沒確認名單不擋。空組（核准 0 隊）照舊放行（§3.1132，見 test-emu/s2-slot）。
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { closeClients } from '../test-rules/_harness.js';
import { handleCpEntry } from '../src/cp/entry.js';
import { CLUBS, R, World, approve, createAndPublish, registerTeam, resetWorld } from './_world.js';

afterEach(async () => { await closeClients(); });

async function addOne(w: World, i: number, n: number) {
  const enId = w.enIdOf[CLUBS[i]];
  const r = await w.entry<{ plId: string }>(R.cap(i), {
    action: 'addRosterByRep', enId, number: 20 + n, realName: `${CLUBS[i]}球員${n}`, position: 'MF', privacyAck: true
  }, w.t.reg);
  w.playersOf[enId].push(r.plId);
}

describe('鎖定名單：人數未達下限要擋下', () => {
  const w = new World();
  beforeAll(async () => {
    await resetWorld(4);
    await createAndPublish(w, { maxTeams: 2, rosterMin: 3 });
    for (let i = 0; i < 2; i++) { await registerTeam(w, i); await approve(w, i); }
    // 北區 2 人（差 1）、南區 0 人；兩隊都沒確認名單
    await addOne(w, 0, 1);
    await addOne(w, 0, 2);
  });

  it('有隊伍低於下限 → ROSTERS_SHORT，帶隊數與每隊人數／下限，賽事沒有被鎖', async () => {
    const out = await w.raw(handleCpEntry, R.host, { action: 'lockRosters', cid: w.cid }, w.t.preMatch);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.error.reason).toBe('ROSTERS_SHORT');
    const p = out.error.params as Record<string, unknown>;
    expect(p.teams).toBe(2);
    expect(p.more).toBe(false);
    expect(String(p.names).split('、').sort()).toEqual([`${CLUBS[0]} 2/3`, `${CLUBS[1]} 0/3`].sort());
    expect((await w.comp()).rostersLockedAt ?? null).toBeNull();
  });

  it('只補足其中一隊 → 仍擋，只列出還不夠的那一隊', async () => {
    await addOne(w, 0, 3);
    const out = await w.raw(handleCpEntry, R.host, { action: 'lockRosters', cid: w.cid }, w.t.preMatch);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.error.reason).toBe('ROSTERS_SHORT');
    expect(out.error.params).toMatchObject({ teams: 1, names: `${CLUBS[1]} 0/3`, more: false });
  });

  it('兩隊都達下限、名單都未確認 → 可以鎖定（未確認不擋）', async () => {
    for (let n = 1; n <= 3; n++) await addOne(w, 1, n);
    const entries = await w.entries();
    expect(entries.filter(e => e.status === 'approved').every(e => e.rosterConfirmed !== true)).toBe(true);
    await w.entry(R.host, { action: 'lockRosters', cid: w.cid }, w.t.preMatch);
    expect((await w.comp()).rostersLockedAt).toBeTruthy();
  });
});

describe('鎖定名單：下限 1 人', () => {
  const w = new World();
  beforeAll(async () => {
    await resetWorld(4);
    await createAndPublish(w, { maxTeams: 2, rosterMin: 1 });
    for (let i = 0; i < 2; i++) { await registerTeam(w, i); await approve(w, i); }
    await addOne(w, 0, 1);
  });

  it('一隊 1 人、一隊 0 人 → 擋 0 人的那隊', async () => {
    await w.fails(handleCpEntry, R.host, { action: 'lockRosters', cid: w.cid }, w.t.preMatch, 'ROSTERS_SHORT');
  });

  it('兩隊各 1 人 → 可以鎖定', async () => {
    await addOne(w, 1, 1);
    await w.entry(R.host, { action: 'lockRosters', cid: w.cid }, w.t.preMatch);
    expect((await w.comp()).rostersLockedAt).toBeTruthy();
  });
});
