/**
 * 俱樂部小組第二段（模擬器，asia-main＋(default) 兩庫）：以小組報名、報名單位重複檢查、教練報名（E2＋即時核對）、
 * 小組隊登錄（B1：小組還在、在 memberUids、即時是本隊成員）、canManageEntry（教練只能動自己報的隊）、主站讀取失敗 fail-closed。
 * 身分代號（不含真實 uid）：
 *  tester   club_a 代表（鏡像 repUids）
 *  coach    club_a 教練（鏡像＋主站 coachUids；主站 users 沒寫 teamIds）
 *  coach2   club_a 教練（另一位）
 *  tester2  club_a 成員（users.teamIds）
 *  mleft    已退出 club_a 的人（users.teamIds 已不含 club_a，但仍殘留在小組 memberUids）
 *  legacy   舊俱樂部雙鍵成員（users.teamIds 只有自訂 id 'club_a_legacy'）
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '../test-rules/_harness.js';
import { handleCpEntry } from '../src/cp/entry.js';
import { handleCpHost } from '../src/cp/host.js';
import type { CpDeps } from '../src/cp/context.js';
import { ADMIN, MAIN, TESTER, TESTER2, call, createInput, fails, makeDeps, ok, resetAll, setBannedWords, type Who } from './_cp.js';

const COACH: Who = { uid: 'coach' };
const COACH2: Who = { uid: 'coach2' };
const MLEFT: Who = { uid: 'mleft' };
const LEGACY: Who = { uid: 'legacy' };
const GEN1 = 1764700000123;
const GEN3 = 1764700000999;

let cid = '';
let dvId = '';
let dv2 = '';

async function seedSubgroups(): Promise<void> {
  const m = adminDb(MAIN);
  const b = m.batch();
  b.set(m.doc('teams/club_a'), { name: '甲隊足球俱樂部', id: 'club_a_legacy', captainUid: 'tester', coachUids: ['coach', 'coach2'] });
  b.set(m.doc('teams/club_a/subgroups/sg01'), {
    name: 'A 組', memberUids: ['tester2', 'coach', 'mleft', 'legacy', 'coach2'], gen: Timestamp.fromMillis(GEN1), createdByUid: 'tester'
  });
  b.set(m.doc('teams/club_a/subgroups/sg02'), { name: 'B 組', memberUids: ['stranger'], gen: Timestamp.fromMillis(GEN1 + 1), createdByUid: 'tester' });
  b.set(m.doc('teams/club_a/subgroups/sg03'), { name: 'C 組', memberUids: ['coach'], gen: Timestamp.fromMillis(GEN3), createdByUid: 'tester' });
  b.set(m.doc('users/coach'), { displayName: '教練甲', birthday: '1988/03/03' });
  b.set(m.doc('users/coach2'), { displayName: '教練乙', birthday: '1987/03/03' });
  b.set(m.doc('users/mleft'), { displayName: '離隊者', birthday: '1993/03/03', teamIds: ['club_other'] });
  b.set(m.doc('users/legacy'), { displayName: '舊成員', birthday: '1994/03/03', teamIds: ['club_a_legacy'] });
  await b.commit();
  const db = adminDb();
  await db.doc('cpClubs/club_a').set({ repUids: ['tester'], coachUids: ['coach', 'coach2'], name: '甲隊足球俱樂部', srcUpdatedAt: new Date() });
  for (const t of ['coach', 'coach2', 'mleft', 'legacy']) await db.doc(`cpConfig/launch/testers/${t}`).set({ addedAt: new Date() });
}

async function setupComp(): Promise<void> {
  const c = await ok<{ cid: string; dvIds: string[] }>(call(handleCpHost, ADMIN, createInput({
    divisions: [
      { name: '成人組', playersOnField: 5, maxTeams: 8, rosterMin: 1, rosterMax: 5 },
      { name: '第二組', playersOnField: 5, maxTeams: 8, rosterMin: 1, rosterMax: 5 }
    ]
  })));
  cid = c.cid; dvId = c.dvIds[0]; dv2 = c.dvIds[1];
  await ok(call(handleCpHost, ADMIN, { action: 'publish', cid }));
}

const regSg = (who: Who, sgId = 'sg01', gen = GEN1, over: Record<string, unknown> = {}, deps = makeDeps()) =>
  call(handleCpEntry, who, { action: 'registerEntry', cid, dvId, teamId: 'club_a', subgroupId: sgId, subgroupGen: gen, ...over }, deps);
const regClub = (who: Who = TESTER, dv = dvId) => call(handleCpEntry, who, { action: 'registerEntry', cid, dvId: dv, teamId: 'club_a' });
const join = (who: Who, enId: string, number: number, deps = makeDeps()) =>
  call(handleCpEntry, who, { action: 'joinRoster', cid, enId, number, position: 'MF', privacyAck: true }, deps);
const entryDoc = (enId: string) => adminDb().doc(`competitions/${cid}/entries/${enId}`).get().then(s => s.data()!);
const privDoc = (enId: string) => adminDb().doc(`competitions/${cid}/entryPrivate/${enId}`).get().then(s => s.data()!);

/** 主站讀取一律失敗的 deps（模擬跨庫讀取失敗）；asia-main 照常。 */
function mainDownDeps(): CpDeps {
  const base = makeDeps();
  const failing = {
    doc: () => ({ get: async () => { throw Object.assign(new Error('UNAVAILABLE: simulated'), { code: 14 }); } })
  } as unknown as CpDeps['mainDb'];
  return { ...base, mainDb: failing };
}

describe('registerEntry：以小組報名', () => {
  beforeEach(async () => { await resetAll(); await seedSubgroups(); await setupComp(); });

  it('代表以小組報名：隊名後端組成、寫 unitKey／regRole／小組快照；代表不必在小組裡', async () => {
    const r = await ok<{ enId: string; name: string }>(regSg(TESTER, 'sg02', GEN1 + 1));
    expect(r.name).toBe('甲隊足球俱樂部 B 組');
    const e = await entryDoc(r.enId);
    expect(e).toMatchObject({ teamId: 'club_a', name: '甲隊足球俱樂部 B 組', status: 'pending', unitKey: `sg02_${GEN1 + 1}`, regRole: 'rep',
      subgroupId: 'sg02', subgroupGen: GEN1 + 1, subgroupName: 'B 組' });
    expect(JSON.stringify(e)).not.toMatch(/tester/);
    expect(await privDoc(r.enId)).toMatchObject({ registeredByUid: 'tester', regRole: 'rep', subgroupId: 'sg02', subgroupGen: GEN1 + 1 });
  });

  it('俱樂部報名也寫 unitKey club、regRole rep（沒有小組欄位）', async () => {
    const { enId } = await ok<{ enId: string }>(regClub());
    const e = await entryDoc(enId);
    expect(e).toMatchObject({ unitKey: 'club', regRole: 'rep', name: '甲隊足球俱樂部' });
    expect(e.subgroupId).toBeUndefined();
    expect((await privDoc(enId)).regRole).toBe('rep');
  });

  it('教練在小組裡（鏡像＋主站即時都是教練）→ 可報，regRole coach，cpMine 有報隊索引', async () => {
    const { enId } = await ok<{ enId: string }>(regSg(COACH));
    expect(await entryDoc(enId)).toMatchObject({ regRole: 'coach', unitKey: `sg01_${GEN1}` });
    expect(await privDoc(enId)).toMatchObject({ registeredByUid: 'coach', regRole: 'coach' });
    expect((await adminDb().doc(`cpMine/coach/items/${cid}`).get()).get('entryIds')).toEqual([enId]);
  });

  it('教練不在小組 → NOT_SUBGROUP_MEMBER；教練不能用俱樂部報名 → NOT_CLUB_REP', async () => {
    await fails(regSg(COACH2, 'sg02', GEN1 + 1), 'NOT_SUBGROUP_MEMBER', 'permission-denied');
    await fails(regClub(COACH), 'NOT_CLUB_REP', 'permission-denied');
  });

  it('即時核對：主站已撤職（鏡像未更新）→ NOT_CLUB_STAFF；主站是教練、鏡像未同步 → CLUB_SYNC_PENDING', async () => {
    await adminDb(MAIN).doc('teams/club_a').update({ coachUids: ['coach2'] });
    await fails(regSg(COACH), 'NOT_CLUB_STAFF', 'permission-denied');
    await adminDb(MAIN).doc('teams/club_a').update({ coachUids: ['coach', 'coach2'] });
    await adminDb().doc('cpClubs/club_a').set({ repUids: ['tester'], name: '甲隊足球俱樂部' });
    await fails(regSg(COACH), 'CLUB_SYNC_PENDING', 'failed-precondition');
  });

  it('一般成員（即使在小組裡）→ NOT_CLUB_STAFF', async () => {
    await fails(regSg(TESTER2), 'NOT_CLUB_STAFF', 'permission-denied');
  });

  it('小組不存在、世代不同（刪掉重建）→ SUBGROUP_NOT_FOUND', async () => {
    await fails(regSg(TESTER, 'sg05', GEN1), 'SUBGROUP_NOT_FOUND', 'not-found');
    await fails(regSg(TESTER, 'sg01', GEN1 + 7), 'SUBGROUP_NOT_FOUND', 'not-found');
  });

  it('輸入檢查：只帶一個、代號形狀錯、世代型別錯、小組報名帶 teamName、多帶鍵', async () => {
    await fails(call(handleCpEntry, TESTER, { action: 'registerEntry', cid, dvId, teamId: 'club_a', subgroupId: 'sg01' }), 'FIELD_REQUIRED');
    await fails(call(handleCpEntry, TESTER, { action: 'registerEntry', cid, dvId, teamId: 'club_a', subgroupGen: GEN1 }), 'FIELD_REQUIRED');
    await fails(regSg(TESTER, 'sg21'), 'BAD_ID');
    await fails(regSg(TESTER, 'sg01', String(GEN1) as unknown as number), 'FIELD_TYPE');
    await fails(regSg(TESTER, 'sg01', 1.5), 'FIELD_TYPE');
    await fails(regSg(TESTER, 'sg01', GEN1, { teamName: '甲隊足球俱樂部 冒名' }), 'UNKNOWN_FIELD');
    await fails(regSg(TESTER, 'sg01', GEN1, { subgroupName: 'x' }), 'UNKNOWN_FIELD');
  });

  it('報名單位：同小組同組別不能重複；不同小組、俱樂部本身可並存；別的組別不受影響', async () => {
    await ok(regSg(TESTER));
    await fails(regSg(COACH), 'ENTRY_EXISTS', 'already-exists');
    await ok(regSg(TESTER, 'sg02', GEN1 + 1));
    await ok(regClub());
    await fails(regClub(), 'ENTRY_EXISTS', 'already-exists');
    await ok(call(handleCpEntry, TESTER, { action: 'registerEntry', cid, dvId: dv2, teamId: 'club_a', subgroupId: 'sg01', subgroupGen: GEN1 }));
  });

  it('小組刪掉重建（換世代）＝新的報名單位，可再報', async () => {
    await ok(regSg(TESTER));
    await adminDb(MAIN).doc('teams/club_a/subgroups/sg01').update({ gen: Timestamp.fromMillis(GEN1 + 500) });
    await ok(regSg(TESTER, 'sg01', GEN1 + 500));
  });

  it('舊報隊（沒有 unitKey）只擋俱樂部報名，不擋小組報名', async () => {
    await adminDb().doc(`competitions/${cid}/entries/en_legacyAAAAAAAAAAAAAAAA`).set({
      dvId, teamId: 'club_a', name: '甲隊足球俱樂部', status: 'approved', rosterCount: 0, rosterConfirmed: false
    });
    await fails(regClub(), 'ENTRY_EXISTS', 'already-exists');
    await ok(regSg(TESTER));
  });

  it('重報上限依單位計：同小組被拒／撤回 3 次不能再報，別的小組與俱樂部不受影響', async () => {
    const db = adminDb();
    for (let i = 0; i < 3; i++) {
      await db.doc(`competitions/${cid}/entries/en_old${i}AAAAAAAAAAAAAAAAA`).set({
        dvId, teamId: 'club_a', name: 'x', status: i % 2 ? 'rejected' : 'withdrawn', unitKey: `sg01_${GEN1}`, regRole: 'rep'
      });
    }
    await fails(regSg(TESTER), 'ENTRY_RETRY_LIMIT', 'resource-exhausted');
    await ok(regSg(TESTER, 'sg02', GEN1 + 1));
    await ok(regClub());
  });

  it('主站讀取失敗 → MAIN_DB_UNAVAILABLE，什麼都不寫', async () => {
    await fails(regSg(TESTER, 'sg01', GEN1, {}, mainDownDeps()), 'MAIN_DB_UNAVAILABLE', 'unavailable');
    expect((await adminDb().collection(`competitions/${cid}/entries`).get()).size).toBe(0);
    expect((await adminDb().doc(`competitions/${cid}/divisions/${dvId}`).get()).get('entryCount') ?? 0).toBe(0);
  });
});

describe('joinRoster：小組隊（B1）', () => {
  let enId = '';
  beforeEach(async () => {
    await resetAll(); await seedSubgroups(); await setupComp();
    enId = (await ok<{ enId: string }>(regSg(COACH))).enId;
  });

  it('小組成員＋本隊成員 → 可登錄', async () => {
    await ok(join(TESTER2, enId, 10));
  });

  it('不能只信 memberUids：已退出俱樂部（仍殘留在小組）→ NOT_CLUB_MEMBER', async () => {
    await fails(join(MLEFT, enId, 11), 'NOT_CLUB_MEMBER', 'permission-denied');
  });

  it('本隊成員但不在小組 → NOT_SUBGROUP_MEMBER', async () => {
    await adminDb(MAIN).doc('users/stranger').set({ displayName: '陌生人', birthday: '1992/02/02', teamIds: ['club_a'] });
    await adminDb().doc('cpConfig/launch/testers/stranger').set({ addedAt: new Date() });
    await fails(join({ uid: 'stranger' }, enId, 12), 'NOT_SUBGROUP_MEMBER', 'permission-denied');
  });

  it('即時：成員被移出小組後再登錄被拒', async () => {
    await adminDb(MAIN).doc('teams/club_a/subgroups/sg01').update({ memberUids: ['coach'] });
    await fails(join(TESTER2, enId, 13), 'NOT_SUBGROUP_MEMBER', 'permission-denied');
  });

  it('舊俱樂部雙鍵成員（teamIds 只有自訂 id）在小組 → 可；幹部欄位上的教練（沒寫 teamIds）在小組 → 可', async () => {
    await ok(join(LEGACY, enId, 14));
    await ok(join(COACH2, enId, 15));
  });

  it('小組已刪除或刪掉重建 → SUBGROUP_REMOVED；代表與報隊教練仍可登錄', async () => {
    await adminDb(MAIN).doc('teams/club_a/subgroups/sg01').update({ gen: Timestamp.fromMillis(GEN1 + 9) });
    await fails(join(TESTER2, enId, 16), 'SUBGROUP_REMOVED', 'failed-precondition');
    await adminDb(MAIN).doc('teams/club_a/subgroups/sg01').delete();
    await fails(join(TESTER2, enId, 16), 'SUBGROUP_REMOVED', 'failed-precondition');
    await ok(join(TESTER, enId, 17));
    await ok(join(COACH, enId, 18));
  });

  it('報隊教練被撤職後，小組刪除時不能再以管理者身分登錄', async () => {
    await adminDb(MAIN).doc('teams/club_a/subgroups/sg01').delete();
    await adminDb().doc('cpClubs/club_a').set({ repUids: ['tester'], coachUids: ['coach2'], name: '甲隊足球俱樂部' });
    await fails(join(COACH, enId, 19), 'SUBGROUP_REMOVED', 'failed-precondition');
  });

  it('主站讀取失敗 → MAIN_DB_UNAVAILABLE，不寫名單', async () => {
    await fails(join(TESTER2, enId, 20, mainDownDeps()), 'MAIN_DB_UNAVAILABLE', 'unavailable');
    expect((await adminDb().collection(`competitions/${cid}/rosterPrivate`).get()).size).toBe(0);
  });

  it('俱樂部隊行為不變：成員可登錄、退隊者被擋', async () => {
    const club = (await ok<{ enId: string }>(regClub())).enId;
    await ok(join(TESTER2, club, 21));
    await fails(join(MLEFT, club, 22), 'NOT_CLUB_MEMBER', 'permission-denied');
  });
});

describe('canManageEntry：教練只能動自己報的隊', () => {
  let coachEn = '';
  let repEn = '';
  beforeEach(async () => {
    await resetAll(); await seedSubgroups(); await setupComp();
    coachEn = (await ok<{ enId: string }>(regSg(COACH))).enId;
    repEn = (await ok<{ enId: string }>(regClub())).enId;
  });
  const act = (who: Who, action: string, enId: string, extra: Record<string, unknown> = {}) =>
    call(handleCpEntry, who, { action, cid, enId, ...extra });
  const proxy = { number: 30, position: 'MF', realName: '王大明', birthday: '1990-01-01', privacyAck: true };

  it('報隊教練：代填、確認、取消確認、移除球員、撤隊都可以', async () => {
    const { plId } = await ok<{ plId: string }>(act(COACH, 'addRosterByRep', coachEn, proxy));
    await ok(call(handleCpEntry, ADMIN, { action: 'reviewEntry', cid, enId: coachEn, decision: 'approve' }));
    await ok(act(COACH, 'confirmRoster', coachEn));
    await ok(act(COACH, 'unconfirmRoster', coachEn));
    await ok(call(handleCpEntry, COACH, { action: 'leaveRoster', cid, plId }));
    await ok(act(COACH, 'withdrawEntry', coachEn));
    expect((await entryDoc(coachEn)).status).toBe('withdrawn');
  });

  it('同俱樂部另一位教練、一般成員 → NOT_ENTRY_MANAGER；代表照常可以', async () => {
    for (const who of [COACH2, TESTER2]) {
      await fails(act(who, 'addRosterByRep', coachEn, proxy), 'NOT_ENTRY_MANAGER', 'permission-denied');
      await fails(act(who, 'withdrawEntry', coachEn), 'NOT_ENTRY_MANAGER', 'permission-denied');
    }
    await ok(act(TESTER, 'addRosterByRep', coachEn, proxy));
    await ok(call(handleCpEntry, ADMIN, { action: 'reviewEntry', cid, enId: coachEn, decision: 'approve' }));
    await fails(act(COACH2, 'confirmRoster', coachEn), 'NOT_ENTRY_MANAGER');
    await ok(act(TESTER, 'confirmRoster', coachEn));
    await fails(act(COACH2, 'unconfirmRoster', coachEn), 'NOT_ENTRY_MANAGER');
  });

  it('教練不能動代表報的隊：照舊回 NOT_CLUB_REP（前端相容）', async () => {
    await fails(act(COACH, 'addRosterByRep', repEn, proxy), 'NOT_CLUB_REP', 'permission-denied');
    await fails(act(COACH, 'withdrawEntry', repEn), 'NOT_CLUB_REP', 'permission-denied');
  });

  it('撤職後（鏡像 coachUids 移除）立即失去管理權；代表仍可接手', async () => {
    const { plId } = await ok<{ plId: string }>(act(COACH, 'addRosterByRep', coachEn, proxy));
    await adminDb().doc('cpClubs/club_a').set({ repUids: ['tester'], coachUids: ['coach2'], name: '甲隊足球俱樂部' });
    await fails(act(COACH, 'addRosterByRep', coachEn, { ...proxy, number: 31, realName: '李小華' }), 'NOT_ENTRY_MANAGER');
    await fails(act(COACH, 'withdrawEntry', coachEn), 'NOT_ENTRY_MANAGER');
    await fails(call(handleCpEntry, COACH, { action: 'leaveRoster', cid, plId }), 'NOT_ROSTER_OWNER');
    await ok(call(handleCpEntry, TESTER, { action: 'leaveRoster', cid, plId }));
    await ok(act(TESTER, 'withdrawEntry', coachEn));
  });

  it('教練被移出小組但仍是教練：仍可管理已報的隊，但不能再用該小組報新隊', async () => {
    await adminDb(MAIN).doc('teams/club_a/subgroups/sg01').update({ memberUids: ['tester2'] });
    await ok(act(COACH, 'addRosterByRep', coachEn, proxy));
    await fails(call(handleCpEntry, COACH, { action: 'registerEntry', cid, dvId: dv2, teamId: 'club_a', subgroupId: 'sg01', subgroupGen: GEN1 }),
      'NOT_SUBGROUP_MEMBER');
    await ok(call(handleCpEntry, COACH, { action: 'registerEntry', cid, dvId: dv2, teamId: 'club_a', subgroupId: 'sg03', subgroupGen: GEN3 }));
  });
});

// ── 退修輪（Opus P2-1、Flash P2-2、Flash P3-4）──────────────────────────────
/** 只讓「交易外的報隊預讀」失敗的 deps：entries 文件的 ref.get() 丟錯；交易內 tx.get 不經過 ref.get，照常。 */
function preReadDownDeps(): CpDeps {
  const base = makeDeps();
  const real = base.db;
  const db = new Proxy(real, {
    get(target, key) {
      if (key === 'doc') {
        return (p: string) => {
          const ref = target.doc(p);
          if (/\/entries\/[^/]+$/.test(p)) {
            Object.defineProperty(ref, 'get', { value: async () => { throw Object.assign(new Error('UNAVAILABLE: simulated'), { code: 14 }); } });
          }
          return ref;
        };
      }
      const v = (target as unknown as Record<string | symbol, unknown>)[key];
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    }
  }) as CpDeps['db'];
  return { ...base, db };
}

describe('退修：小組名禁用詞與 cleanLine（Opus P2-1）', () => {
  beforeEach(async () => { await resetAll(); await seedSubgroups(); await setupComp(); });

  it('小組名含禁用詞 → BANNED_WORD（field subgroupName），什麼都不寫', async () => {
    await setBannedWords();
    await adminDb(MAIN).doc('teams/club_a/subgroups/sg02').update({ name: '官方 B 組' });
    const out = await regSg(TESTER, 'sg02', GEN1 + 1);
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.error.reason).toBe('BANNED_WORD');
      expect(out.error.code).toBe('invalid-argument');
      expect(out.error.params).toEqual({ field: 'subgroupName' });
    }
    expect((await adminDb().collection(`competitions/${cid}/entries`).get()).size).toBe(0);
  });

  it('禁用詞清單是空的（預設）時不擋；同一個字放在小組名照常報名', async () => {
    await adminDb(MAIN).doc('teams/club_a/subgroups/sg02').update({ name: '官方 B 組' });
    await ok(regSg(TESTER, 'sg02', GEN1 + 1));
  });

  it('小組名照 cleanLine 清理：零寬字元移除、換行與連續空白收成一格、全形英數轉半形；隊名與快照都用清理後的名字', async () => {
    await adminDb(MAIN).doc('teams/club_a/subgroups/sg02').update({ name: 'Ｂ​組\n  二隊' });
    const r = await ok<{ enId: string; name: string }>(regSg(TESTER, 'sg02', GEN1 + 1));
    expect(r.name).toBe('甲隊足球俱樂部 B組 二隊');
    expect(await entryDoc(r.enId)).toMatchObject({ name: '甲隊足球俱樂部 B組 二隊', subgroupName: 'B組 二隊' });
  });

  it('小組名清理後是空的 → SUBGROUP_NOT_FOUND', async () => {
    await adminDb(MAIN).doc('teams/club_a/subgroups/sg02').update({ name: '​​' });
    await fails(regSg(TESTER, 'sg02', GEN1 + 1), 'SUBGROUP_NOT_FOUND', 'not-found');
  });
});

describe('退修：重複檢查超量 fail-closed（Flash P2-2）', () => {
  beforeEach(async () => { await resetAll(); await seedSubgroups(); await setupComp(); });

  it('舊報隊保底查詢超過 100 筆（同組別有 101 筆別的小組隊）→ 俱樂部報名回 ENTRY_SCAN_LIMIT，不寫', async () => {
    const db = adminDb();
    for (let start = 0; start < 101; start += 50) {
      const b = db.batch();
      for (let i = start; i < Math.min(101, start + 50); i++) {
        b.set(db.doc(`competitions/${cid}/entries/en_scan${String(i).padStart(3, '0')}AAAAAAAAAAAA`), {
          dvId, teamId: 'club_a', name: 'x', status: 'withdrawn', unitKey: `sg02_${i}`, regRole: 'rep'
        });
      }
      await b.commit();
    }
    await fails(regClub(), 'ENTRY_SCAN_LIMIT', 'resource-exhausted');
    expect((await adminDb().collection(`competitions/${cid}/entries`).where('unitKey', '==', 'club').get()).size).toBe(0);
    // 小組報名不跑保底查詢，不受影響
    await ok(regSg(TESTER));
  });

  it('同一報名單位的查詢超過 4 筆、而且前 4 筆沒有被 ENTRY_EXISTS／ENTRY_RETRY_LIMIT 擋下 → ENTRY_SCAN_LIMIT（防禦性，正常狀態值到不了）', async () => {
    const db = adminDb();
    for (let i = 0; i < 5; i++) {
      await db.doc(`competitions/${cid}/entries/en_odd${i}AAAAAAAAAAAAAAAAA`).set({
        dvId, teamId: 'club_a', name: 'x', status: 'archived', unitKey: `sg01_${GEN1}`, regRole: 'rep'
      });
    }
    await fails(regSg(TESTER), 'ENTRY_SCAN_LIMIT', 'resource-exhausted');
  });

  it('正常狀態值超過 4 筆時先回 ENTRY_RETRY_LIMIT（不改既有錯誤碼）', async () => {
    const db = adminDb();
    for (let i = 0; i < 6; i++) {
      await db.doc(`competitions/${cid}/entries/en_rej${i}AAAAAAAAAAAAAAAAA`).set({
        dvId, teamId: 'club_a', name: 'x', status: 'rejected', unitKey: `sg01_${GEN1}`, regRole: 'rep'
      });
    }
    await fails(regSg(TESTER), 'ENTRY_RETRY_LIMIT', 'resource-exhausted');
  });
});

describe('退修：joinRoster 報隊預讀失敗（Flash P3-4）', () => {
  beforeEach(async () => { await resetAll(); await seedSubgroups(); await setupComp(); });

  it('交易外報隊預讀失敗 → MAIN_DB_UNAVAILABLE（約定錯誤碼），不寫名單', async () => {
    const { enId } = await ok<{ enId: string }>(regSg(COACH));
    await fails(join(TESTER2, enId, 40, preReadDownDeps()), 'MAIN_DB_UNAVAILABLE', 'unavailable');
    expect((await adminDb().collection(`competitions/${cid}/rosterPrivate`).get()).size).toBe(0);
    // 同一份 deps 正常時可登錄（證明假 deps 只擋預讀）
    await ok(join(TESTER2, enId, 40));
  });
});
