/**
 * 俱樂部小組第二段：純函式（報名身分、登錄資格、小組現況、報名單位、隊名、主站讀取失敗 fail-closed、canManageEntry）。
 * 不連模擬器；canManageEntry 用假 deps（只實作 doc().get()）。
 */
import { describe, expect, it } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import {
  CLUB_UNIT_KEY,
  assertUnitFree,
  composeSubgroupTeamName,
  decideSubgroupJoin,
  decideSubgroupRegistrant,
  subgroupUnitKey
} from '../src/cp/entry.js';
import {
  SUBGROUP_ID_RE,
  isLiveClubMember,
  isMainTeamCoachUid,
  isMainTeamStaffUid,
  readMainOrUnavailable,
  subgroupStateOf
} from '../src/cp/main-profile.js';
import { canManageEntry, type CpDeps } from '../src/cp/context.js';
import { CpError } from '../src/cp/errors.js';

const GEN = 1764700000123;
const sgDoc = (over: Record<string, unknown> = {}) => ({
  name: 'A 隊', memberUids: ['u1', 'c1'], gen: Timestamp.fromMillis(GEN), createdByUid: 'r', ...over
});
function reasonOf(fn: () => unknown): string {
  try { fn(); } catch (e) { return (e as CpError).reason; }
  return 'OK';
}

describe('subgroupStateOf（世代＋形狀）', () => {
  it('世代相同、形狀正確 → ok，名稱 trim、成員只留非空字串', () => {
    expect(subgroupStateOf(sgDoc({ memberUids: ['u1', '', 3, 'c1'] }), GEN)).toEqual({ ok: true, name: 'A 隊', memberUids: ['u1', 'c1'] });
  });
  it('文件不存在、世代不同（刪掉重建）、gen 是整數不是 Timestamp → gone', () => {
    expect(subgroupStateOf(null, GEN).ok).toBe(false);
    expect(subgroupStateOf(sgDoc({ gen: Timestamp.fromMillis(GEN + 1) }), GEN).ok).toBe(false);
    expect(subgroupStateOf(sgDoc({ gen: GEN }), GEN).ok).toBe(false);
  });
  it('名稱空白或超過 20 字、memberUids 不是清單或超過 200 → gone（fail-closed）', () => {
    expect(subgroupStateOf(sgDoc({ name: '   ' }), GEN).ok).toBe(false);
    expect(subgroupStateOf(sgDoc({ name: 'x'.repeat(21) }), GEN).ok).toBe(false);
    expect(subgroupStateOf(sgDoc({ memberUids: 'u1' }), GEN).ok).toBe(false);
    expect(subgroupStateOf(sgDoc({ memberUids: Array.from({ length: 201 }, (_, i) => `u${i}`) }), GEN).ok).toBe(false);
  });
  it('小組代號形狀與主站 Rules 相同', () => {
    for (const ok of ['sg01', 'sg09', 'sg10', 'sg19', 'sg20']) expect(SUBGROUP_ID_RE.test(ok)).toBe(true);
    for (const bad of ['sg00', 'sg21', 'sg1', 'sg001', 'SG01', 'sgA1', 'group1']) expect(SUBGROUP_ID_RE.test(bad)).toBe(false);
  });
});

describe('decideSubgroupRegistrant（E2＋即時核對）', () => {
  const base = { uid: 'c1', mirrorReps: ['r1'], mirrorCoaches: ['c1'], liveCoach: true, memberUids: ['c1'] };
  it('代表不需在小組', () => {
    expect(decideSubgroupRegistrant({ ...base, uid: 'r1', memberUids: [] })).toBe('rep');
  });
  it('教練：鏡像＋即時＋在小組 → coach', () => {
    expect(decideSubgroupRegistrant(base)).toBe('coach');
  });
  it('教練不在小組 → NOT_SUBGROUP_MEMBER（只信 memberUids 不夠，也不放行不在 memberUids 的教練）', () => {
    expect(reasonOf(() => decideSubgroupRegistrant({ ...base, memberUids: ['u1'] }))).toBe('NOT_SUBGROUP_MEMBER');
  });
  it('主站即時已撤職（鏡像還沒更新）→ NOT_CLUB_STAFF；主站是教練但鏡像還沒同步 → CLUB_SYNC_PENDING', () => {
    expect(reasonOf(() => decideSubgroupRegistrant({ ...base, liveCoach: false }))).toBe('NOT_CLUB_STAFF');
    expect(reasonOf(() => decideSubgroupRegistrant({ ...base, mirrorCoaches: [] }))).toBe('CLUB_SYNC_PENDING');
  });
  it('一般成員（即使在 memberUids）→ NOT_CLUB_STAFF', () => {
    expect(reasonOf(() => decideSubgroupRegistrant({ ...base, uid: 'u1', memberUids: ['u1'], liveCoach: false }))).toBe('NOT_CLUB_STAFF');
  });
});

describe('decideSubgroupJoin（B1：小組還在、在小組、即時是本隊成員）', () => {
  it('三者都成立才 ok；失敗順序：已刪除 → 不在小組 → 不是本隊成員', () => {
    expect(decideSubgroupJoin({ subgroupAlive: true, inMemberUids: true, liveMember: true })).toBe('ok');
    expect(decideSubgroupJoin({ subgroupAlive: false, inMemberUids: true, liveMember: true })).toBe('SUBGROUP_REMOVED');
    expect(decideSubgroupJoin({ subgroupAlive: true, inMemberUids: false, liveMember: true })).toBe('NOT_SUBGROUP_MEMBER');
    expect(decideSubgroupJoin({ subgroupAlive: true, inMemberUids: true, liveMember: false })).toBe('NOT_CLUB_MEMBER');
  });
});

describe('isLiveClubMember／幹部欄位', () => {
  it('規則 E 雙鍵：文件 id 或自訂 id 命中都算', () => {
    expect(isLiveClubMember(['tm_1'], 'tm_1', null, 'u')).toBe(true);
    expect(isLiveClubMember(['legacy'], 'tm_1', { id: 'legacy' }, 'u')).toBe(true);
    expect(isLiveClubMember(['legacy'], 'tm_1', null, 'u')).toBe(false);
  });
  it('幹部欄位上的人也算（第一段定義）；名稱相似欄位不算', () => {
    for (const f of ['captainUid', 'creatorUid', 'ownerUid', 'leaderUid']) expect(isMainTeamStaffUid({ [f]: 'u' }, 'u')).toBe(true);
    expect(isMainTeamStaffUid({ leaderUids: ['u'] }, 'u')).toBe(true);
    expect(isMainTeamStaffUid({ coachUids: ['u'] }, 'u')).toBe(true);
    expect(isMainTeamStaffUid({ coachUid: 'u', captainUids: ['u'] }, 'u')).toBe(false);
    expect(isLiveClubMember([], 'tm_1', { coachUids: ['u'] }, 'u')).toBe(true);
  });
  it('教練即時核對只看 coachUids 清單', () => {
    expect(isMainTeamCoachUid({ coachUids: ['c'] }, 'c')).toBe(true);
    expect(isMainTeamCoachUid({ coachUids: 'c' }, 'c')).toBe(false);
    expect(isMainTeamCoachUid({ captainUid: 'c' }, 'c')).toBe(false);
    expect(isMainTeamCoachUid(null, 'c')).toBe(false);
  });
});

describe('報名單位與隊名', () => {
  it('unitKey：俱樂部 club；小組 sgId_毫秒', () => {
    expect(CLUB_UNIT_KEY).toBe('club');
    expect(subgroupUnitKey('sg03', GEN)).toBe(`sg03_${GEN}`);
  });
  it('同單位 pending／approved → ENTRY_EXISTS；被拒＋撤回 3 筆 → ENTRY_RETRY_LIMIT', () => {
    expect(reasonOf(() => assertUnitFree(['withdrawn', 'pending']))).toBe('ENTRY_EXISTS');
    expect(reasonOf(() => assertUnitFree(['approved']))).toBe('ENTRY_EXISTS');
    expect(reasonOf(() => assertUnitFree(['rejected', 'withdrawn', 'rejected']))).toBe('ENTRY_RETRY_LIMIT');
    expect(reasonOf(() => assertUnitFree(['rejected', 'withdrawn']))).toBe('OK');
    expect(reasonOf(() => assertUnitFree([]))).toBe('OK');
  });
  it('隊名＝俱樂部名＋空白＋小組名；超過 30 碼點縮俱樂部段；沒有俱樂部名用「隊伍」', () => {
    expect(composeSubgroupTeamName('甲隊', 'A 組')).toBe('甲隊 A 組');
    expect(composeSubgroupTeamName(null, 'A 組')).toBe('隊伍 A 組');
    const long = composeSubgroupTeamName('一'.repeat(25), '二'.repeat(10));
    expect([...long].length).toBe(30);
    // 顧問 §3.1197：超過上限時縮俱樂部段、小組名完整（規則與性質測試見 subgroup-team-name.test.ts）
    expect(long).toBe(`${'一'.repeat(18)}… ${'二'.repeat(10)}`);
  });
});

describe('readMainOrUnavailable（跨庫讀取失敗 fail-closed）', () => {
  it('成功照回傳', async () => {
    await expect(readMainOrUnavailable('t', async () => 5)).resolves.toBe(5);
  });
  it('任何非 CpError 例外 → unavailable／MAIN_DB_UNAVAILABLE', async () => {
    const err = await readMainOrUnavailable('t', async () => { throw Object.assign(new Error('deadline'), { code: 4 }); }).catch(e => e);
    expect(err).toBeInstanceOf(CpError);
    expect((err as CpError).code).toBe('unavailable');
    expect((err as CpError).reason).toBe('MAIN_DB_UNAVAILABLE');
  });
  it('Promise.all 其中一個失敗也一樣', async () => {
    const err = await readMainOrUnavailable('t', () => Promise.all([Promise.resolve(1), Promise.reject(new Error('x'))])).catch(e => e);
    expect((err as CpError).reason).toBe('MAIN_DB_UNAVAILABLE');
  });
  it('CpError 原樣往上丟', async () => {
    const err = await readMainOrUnavailable('t', async () => { throw new CpError('not-found', 'X'); }).catch(e => e);
    expect((err as CpError).reason).toBe('X');
  });
});

describe('canManageEntry（假 deps）', () => {
  function fakeDeps(docs: Record<string, Record<string, unknown> | undefined>): { deps: CpDeps; reads: string[] } {
    const reads: string[] = [];
    const mk = (path: string) => ({
      get: async () => {
        reads.push(path);
        const d = docs[path];
        return { exists: !!d, get: (f: string) => d?.[f], data: () => d } as unknown;
      }
    });
    const db = { doc: (p: string) => mk(p) } as unknown;
    return { deps: { db, mainDb: db, now: () => new Date() } as CpDeps, reads };
  }
  const club = { repUids: ['r1'], coachUids: ['c1', 'c2'], name: '甲' };
  const priv = { registeredByUid: 'c1' };

  it('代表：任何隊都可，只讀鏡像 1 次', async () => {
    const { deps, reads } = fakeDeps({ 'cpClubs/t1': club });
    expect((await canManageEntry(deps, null, 'cp', 'en', { teamId: 't1', regRole: 'coach' }, 'r1')).via).toBe('rep');
    expect(reads).toEqual(['cpClubs/t1']);
  });
  it('教練隊：報隊教練（仍在鏡像 coachUids）可；別的教練、撤職後、代表隊都不行', async () => {
    const docs = { 'cpClubs/t1': club, 'competitions/cp/entryPrivate/en': priv };
    let r = await canManageEntry(fakeDeps(docs).deps, null, 'cp', 'en', { teamId: 't1', regRole: 'coach' }, 'c1');
    expect(r).toEqual({ ok: true, via: 'coach', denyReason: 'NOT_ENTRY_MANAGER' });
    r = await canManageEntry(fakeDeps(docs).deps, null, 'cp', 'en', { teamId: 't1', regRole: 'coach' }, 'c2');
    expect(r).toEqual({ ok: false, via: null, denyReason: 'NOT_ENTRY_MANAGER' });
    const revoked = { 'cpClubs/t1': { ...club, coachUids: ['c2'] }, 'competitions/cp/entryPrivate/en': priv };
    const f = fakeDeps(revoked);
    r = await canManageEntry(f.deps, null, 'cp', 'en', { teamId: 't1', regRole: 'coach' }, 'c1');
    expect(r.ok).toBe(false);
    expect(f.reads).toEqual(['cpClubs/t1']); // 已不是教練就不讀 entryPrivate
    r = await canManageEntry(fakeDeps(docs).deps, null, 'cp', 'en', { teamId: 't1', regRole: 'rep' }, 'c1');
    expect(r).toEqual({ ok: false, via: null, denyReason: 'NOT_CLUB_REP' });
    r = await canManageEntry(fakeDeps(docs).deps, null, 'cp', 'en', { teamId: 't1' }, 'c1');
    expect(r.denyReason).toBe('NOT_CLUB_REP');
  });
  it('鏡像不存在、teamId 形狀錯 → 拒絕', async () => {
    expect((await canManageEntry(fakeDeps({}).deps, null, 'cp', 'en', { teamId: 't1', regRole: 'coach' }, 'c1')).ok).toBe(false);
    expect((await canManageEntry(fakeDeps({}).deps, null, 'cp', 'en', { teamId: '../x', regRole: 'coach' }, 'c1')).ok).toBe(false);
    expect((await canManageEntry(fakeDeps({}).deps, null, 'cp', 'en', { teamId: 5 }, 'c1')).ok).toBe(false);
  });
});
