/**
 * 觀眾直播（模擬器）：分享、撤回、移除、開關、檢舉的結果與錯誤碼；全時開放；每人 24 小時上限；摘要；清除；刪帳號。
 * 觸發器由測試直接呼叫。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { adminDb, Timestamp } from '../test-rules/_harness.js';
import { handleCpHost } from '../src/cp/host.js';
import { handleCpParticipant } from '../src/cp/participant.js';
import { handleMatchWritten, matchEventHints } from '../src/cp/match-trigger.js';
import { cleanupFanLive, fanNickname, purgeFanLive } from '../src/cp/fan-live.js';
import { buildDryRunSummary, requestMyDataRemoval, runRemovalJob } from '../src/cp/removal-actions.js';
import { summaryEntryOf } from '../src/cp/summary.js';
import type { Handler } from '../src/cp/callable.js';
import { ADMIN, MAIN, STRANGER, TESTER2, TESTER3, call, fails, makeDeps, ok, resetAll, setBannedWords } from './_cp.js';
import { matchesOf, record } from './_step3.js';
import {
  DAY, HOUR, depsAt, entryOf, fanCount, listOf, matchPath, member, ownerOf, remove, report, setKickoff, setOpen,
  seedMembers, setupFan, share, shared, withdraw, yt, ytId
} from './_fan.js';

type Fx = Awaited<ReturnType<typeof setupFan>>;
let c: Fx;
const comp = () => adminDb().doc(`competitions/${c.cid}`);
const matchDoc = async (mtId: string) => (await adminDb().doc(matchPath(c.cid, mtId)).get()).data();
const trigger = async (mtId: string, before: Record<string, unknown> | undefined) =>
  handleMatchWritten(makeDeps(), c.cid, mtId, before ?? null, (await matchDoc(mtId)) ?? null);
const setUser = (uid: string, patch: Record<string, unknown>) => adminDb(MAIN).doc(`users/${uid}`).set(patch, { merge: true });
const reasonOf = async (p: ReturnType<typeof share>) => { const o = await p; return o.ok ? 'ok' : o.error.reason; };
const params = async (p: ReturnType<typeof share>) => { const o = await p; return o.ok ? null : o.error.params; };

beforeEach(async () => { await resetAll({ isPublic: true }); c = await setupFan(); });

describe('分享', () => {
  it('寫入公開清單、歸屬與數量；不動 rev；摘要帶 fn；公開處沒有帳號與本名', async () => {
    const before = await matchDoc(c.mt);
    const r = await shared(c.cid, member(0), c.mt, `https://www.youtube.com/live/${ytId(1)}?feature=share`);
    expect(r).toEqual({ mtId: c.mt, f: expect.stringMatching(/^[A-Za-z0-9_-]{16}$/), id: ytId(1), n: '球迷0號', count: 1 });
    const list = await listOf(c.cid, c.mt);
    expect(list).toEqual([{ f: r.f, id: ytId(1), n: '球迷0號', at: expect.any(Timestamp) }]);
    expect(await fanCount(c.cid, c.mt)).toBe(1);
    expect((await matchDoc(c.mt))!.rev).toBe(before!.rev);
    expect(await ownerOf(c.cid, c.mt, member(0).uid)).toMatchObject({ u: member(0).uid, cid: c.cid, f: r.f, lf: r.f, edits: 0, blocked: false });
    await trigger(c.mt, before);
    expect((await entryOf(c.cid, c.mt))?.fn).toBe(1);

    const audits = (await adminDb().collection(`competitions/${c.cid}/audits`).get()).docs.map(d => d.data()).filter(d => d.action === 'shareFanLive');
    expect(audits).toHaveLength(1);
    expect(audits[0]!.details).toEqual({ mtId: c.mt, count: 1 });
    const pub = JSON.stringify([
      r, list, audits, await matchDoc(c.mt), (await comp().get()).data(), await entryOf(c.cid, c.mt),
      (await adminDb().doc(`${matchPath(c.cid, c.mt)}/media/fans`).get()).data()
    ]);
    expect(pub).not.toContain(member(0).uid);
    expect(pub).not.toContain('本名不可出現');
    expect(pub).not.toContain('feature=share');
  });

  it('暱稱：LINE 暱稱優先、去控制字元、最多 20 字、禁用詞與空白用「會員」，不用本名', async () => {
    expect(fanNickname({ lineDisplayName: ' 甲\u0000\u200b乙\u202e ', displayName: '丙' }, [])).toBe('甲乙');
    expect([...fanNickname({ lineDisplayName: '球'.repeat(30), displayName: null }, [])]).toHaveLength(20);
    expect(fanNickname({ lineDisplayName: '', displayName: '顯示名' }, [])).toBe('顯示名');
    expect(fanNickname({ lineDisplayName: null, displayName: null }, [])).toBe('會員');
    await setBannedWords(['官方']);
    await setUser(member(1).uid, { lineDisplayName: `${'球'.repeat(22)}官方` });
    expect((await shared(c.cid, member(1), c.mt, yt(2))).n).toBe('會員');
    await setUser(member(2).uid, { lineDisplayName: null, displayName: null });
    expect((await shared(c.cid, member(2), c.mt, yt(3))).n).toBe('會員');
    await fails(call(handleCpParticipant, member(3), { action: 'shareFanLive', cid: c.cid, mtId: c.mt, url: yt(4), name: '自填' }), 'UNKNOWN_FIELD');
  });

  it('只收 YouTube；要登入；帳號不存在、停權、刪除中不能分享', async () => {
    for (const url of ['https://www.twitch.tv/somechannel', 'https://discord.gg/demo-cup', 'http://youtu.be/aqz-KE-bpKQ', 'abc', '']) {
      await fails(share(c.cid, member(0), c.mt, url), 'LIVE_LINK_NOT_ALLOWED', 'invalid-argument');
    }
    expect((await share(c.cid, null, c.mt, yt(1))).ok).toBe(false);
    await fails(share(c.cid, { uid: 'no_such_user' }, c.mt, yt(1)), 'ACCOUNT_UNAVAILABLE');
    for (const patch of [{ isRestricted: true }, { restricted: true }, { accountDeletionExecuting: true }]) {
      await adminDb(MAIN).doc(`users/${member(0).uid}`).set({ displayName: '甲', ...patch });
      await fails(share(c.cid, member(0), c.mt, yt(1)), 'ACCOUNT_UNAVAILABLE', 'failed-precondition');
    }
    expect(await listOf(c.cid, c.mt)).toEqual([]);
    expect(await fanCount(c.cid, c.mt)).toBeUndefined();
  });

  it('賽事與場次狀態的錯誤碼', async () => {
    const s = () => share(c.cid, member(0), c.mt, yt(1));
    await fails(share(c.cid, member(0), `mt_${'x'.repeat(20)}`, yt(1)), 'MATCH_NOT_FOUND', 'not-found');
    await fails(share(c.cid, member(0), 'mt_bad', yt(1)), 'BAD_ID');
    await comp().update({ hidden: true });
    await fails(s(), 'COMPETITION_NOT_FOUND');
    await comp().update({ hidden: false, deletingAt: Timestamp.now() });
    await fails(s(), 'COMPETITION_NOT_FOUND');
    await comp().update({ deletingAt: null, status: 'draft' });
    await fails(s(), 'COMPETITION_NOT_FOUND');
    for (const status of ['cancelled', 'postponed']) {
      await comp().update({ status });
      await fails(s(), 'COMPETITION_CLOSED');
    }
    await comp().update({ status: 'published' });
    await adminDb().doc(matchPath(c.cid, c.mt)).update({ status: 'cancelled' });
    await fails(s(), 'MATCH_STATE');
    await adminDb().doc(matchPath(c.cid, c.mt)).update({ status: 'scheduled' });
  });

  it('全時開放：沒有開賽時間、開賽前很久、開賽後很久都能分享；取消的場次不行', async () => {
    await setKickoff(c.cid, c.mt, null);
    await ok(share(c.cid, member(0), c.mt, yt(1)));
    await setKickoff(c.cid, c.mt, Date.now() + 60 * DAY);
    await ok(share(c.cid, member(1), c.mt, yt(2)));
    await setKickoff(c.cid, c.mt, Date.now() - 400 * DAY);
    await ok(share(c.cid, member(2), c.mt, yt(3)));
    await adminDb().doc(matchPath(c.cid, c.mt)).update({ status: 'cancelled' });
    await fails(share(c.cid, member(3), c.mt, yt(4)), 'MATCH_STATE', 'failed-precondition');
  });

  it('改期後仍能分享', async () => {
    const before = (await matchesOf(c)).find(m => m.id === c.mt)!;
    const k = ((await comp().get()).get('firstMatchAt') as Timestamp).toMillis() + HOUR;
    await ok(call(handleCpHost, ADMIN, { action: 'rescheduleMatch', cid: c.cid, mtId: c.mt, expectedRev: before.rev, kickoffAt: k, force: true }));
    await ok(share(c.cid, member(0), c.mt, yt(1)));
  });

  it('賽事結束很久（status 仍是 published）也能分享、撤回與移除', async () => {
    await setKickoff(c.cid, c.mt, Date.now() - 400 * DAY);
    await adminDb().doc(matchPath(c.cid, c.mt)).update({ status: 'finished' });
    await comp().update({ endedAt: Timestamp.fromMillis(Date.now() - 399 * DAY) });
    expect((await comp().get()).get('status')).toBe('published');
    const a = await shared(c.cid, member(0), c.mt, yt(1));
    await shared(c.cid, member(1), c.mt, yt(2));
    await ok(remove(c.cid, c.mt, a.f, ADMIN));
    await ok(withdraw(c.cid, member(1), c.mt));
    expect(await listOf(c.cid, c.mt)).toEqual([]);
    await ok(setOpen(c.cid, false));
    await fails(share(c.cid, member(2), c.mt, yt(3)), 'FAN_LIVE_OFF');
  });

  it('同一人一場一筆：再分享是更換；連按兩次只有一筆；最多更換 5 次、間隔 30 秒', async () => {
    const t0 = Date.now();
    const first = await shared(c.cid, member(0), c.mt, yt(0), depsAt(t0));
    const again = await shared(c.cid, member(0), c.mt, yt(0), depsAt(t0 + 1000));
    expect(again).toEqual(first);
    expect((await ownerOf(c.cid, c.mt, member(0).uid))!.edits).toBe(0);
    await fails(share(c.cid, member(0), c.mt, yt(1), depsAt(t0 + 29_999)), 'FAN_LIVE_TOO_FAST', 'resource-exhausted');
    expect(await params(share(c.cid, member(0), c.mt, yt(1), depsAt(t0 + 29_999)))).toEqual({ retryAfterSec: 1 });
    for (let i = 1; i <= 5; i++) {
      const r = await shared(c.cid, member(0), c.mt, yt(i), depsAt(t0 + i * 30_000));
      expect(r).toMatchObject({ f: first.f, id: ytId(i), count: 1 });
    }
    await fails(share(c.cid, member(0), c.mt, yt(9), depsAt(t0 + 600_000)), 'FAN_LIVE_EDIT_LIMIT', 'resource-exhausted');
    // 撤回不歸零
    await ok(withdraw(c.cid, member(0), c.mt));
    await fails(share(c.cid, member(0), c.mt, yt(9), depsAt(t0 + 900_000)), 'FAN_LIVE_EDIT_LIMIT');
    expect((await ownerOf(c.cid, c.mt, member(0).uid))!.edits).toBe(5);
  });

  it('同一支影片別人已貼就擋；每場最多 20 筆', async () => {
    await seedMembers(22);
    await shared(c.cid, member(0), c.mt, yt(0));
    await fails(share(c.cid, member(1), c.mt, `https://www.youtube.com/live/${ytId(0)}`), 'FAN_LIVE_DUP', 'already-exists');
    for (let i = 1; i < 20; i++) await shared(c.cid, member(i), c.mt, yt(i));
    await fails(share(c.cid, member(20), c.mt, yt(20)), 'FAN_LIVE_FULL', 'resource-exhausted');
    expect(await fanCount(c.cid, c.mt)).toBe(20);
    // 滿了仍可更換自己的
    await shared(c.cid, member(0), c.mt, yt(21), depsAt(Date.now() + 31_000));
    expect((await listOf(c.cid, c.mt)).map(x => x.id)[0]).toBe(ytId(21));
    // 另一場不受影響
    await ok(share(c.cid, member(20), c.mts[1]!, yt(20)));
  });

  it('停用開關：分享回固定錯誤碼；撤回、移除、檢舉仍可用', async () => {
    const a = await shared(c.cid, member(0), c.mt, yt(0));
    await shared(c.cid, member(1), c.mt, yt(1));
    const off = { ...makeDeps(), testHooks: { fanLiveEnabled: false } };
    await fails(share(c.cid, member(2), c.mt, yt(2), off), 'FAN_LIVE_DISABLED', 'failed-precondition');
    await ok(report(c.cid, member(2), c.mt, a.f, off));
    await ok(remove(c.cid, c.mt, a.f, ADMIN, off));
    await ok(withdraw(c.cid, member(1), c.mt, off));
    expect(await listOf(c.cid, c.mt)).toEqual([]);
  });
});

describe('每人 24 小時最多 30 場', () => {
  /** 直接寫入別場的歸屬（等同之前分享過）。at 是分享時間。 */
  const seedOwners = async (uid: string, n: number, at: number) => {
    const b = adminDb().batch();
    for (let i = 0; i < n; i++) {
      b.set(adminDb().doc(`competitions/seed_cup/matches/seed_${uid}_${i}/fanOwners/${uid}`), { u: uid, cid: 'seed_cup', f: null, at: Timestamp.fromMillis(at), edits: 0, blocked: false });
    }
    await b.commit();
  };
  const recentOf = async (uid: string, now: number) => (await adminDb().collectionGroup('fanOwners').where('u', '==', uid).get())
    .docs.filter(d => now - (d.get('at') as Timestamp).toMillis() < DAY).length;

  it('第 30 場可以、第 31 場擋；滿 24 小時後恢復', async () => {
    const big = await setupFan(4, ['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛', '壬']);
    expect(big.mts.length).toBeGreaterThanOrEqual(31);
    const t0 = Date.now();
    for (let i = 0; i < 30; i++) await shared(big.cid, member(0), big.mts[i]!, yt(i), depsAt(t0 + i));
    const next = (ms: number) => share(big.cid, member(0), big.mts[30]!, yt(30), depsAt(ms));
    await fails(next(t0 + 1000), 'FAN_LIVE_DAILY_LIMIT', 'resource-exhausted');
    expect(await params(next(t0 + 1000))).toEqual({ max: 30 });
    expect(await ownerOf(big.cid, big.mts[30]!, member(0).uid)).toBeUndefined();
    await fails(next(t0 + DAY - 1), 'FAN_LIVE_DAILY_LIMIT');
    // 別人不受影響
    await ok(share(big.cid, member(1), big.mts[30]!, yt(31), depsAt(t0 + 1000)));
    await ok(next(t0 + DAY));
  });

  it('更換同一場、撤回後再分享同一場不算新的一場；撤回或移除不會空出名額', async () => {
    const t0 = Date.now();
    const uid = member(0).uid;
    await seedOwners(uid, 29, t0);
    const a = await shared(c.cid, member(0), c.mts[0]!, yt(0), depsAt(t0));
    await shared(c.cid, member(0), c.mts[0]!, yt(1), depsAt(t0 + 31_000));
    await ok(withdraw(c.cid, member(0), c.mts[0]!));
    expect((await ownerOf(c.cid, c.mts[0]!, uid))!.at).toBeInstanceOf(Timestamp);
    await fails(share(c.cid, member(0), c.mts[1]!, yt(2), depsAt(t0 + 62_000)), 'FAN_LIVE_DAILY_LIMIT');
    expect((await shared(c.cid, member(0), c.mts[0]!, yt(1), depsAt(t0 + 62_000))).f).toBe(a.f);
    await ok(remove(c.cid, c.mts[0]!, a.f));
    await fails(share(c.cid, member(0), c.mts[1]!, yt(2), depsAt(t0 + 93_000)), 'FAN_LIVE_DAILY_LIMIT');
  });

  it('超過 24 小時的舊場次再分享算新的一場', async () => {
    const t0 = Date.now();
    await shared(c.cid, member(0), c.mts[0]!, yt(0), depsAt(t0 - DAY - 1000));
    await seedOwners(member(0).uid, 30, t0);
    await fails(share(c.cid, member(0), c.mts[0]!, yt(1), depsAt(t0)), 'FAN_LIVE_DAILY_LIMIT');
    // 同一支影片重送（沒有寫入）不受上限影響
    await ok(share(c.cid, member(0), c.mts[0]!, yt(0), depsAt(t0)));
  });

  it('同一人同時分享多場：連跑 10 次都不超過上限', async () => {
    await seedMembers(10);
    for (let round = 0; round < 10; round++) {
      const who = member(round);
      await seedOwners(who.uid, 29, Date.now());
      const out = await Promise.all(c.mts.slice(0, 5).map((mtId, i) => share(c.cid, who, mtId, yt(round * 10 + i))));
      const reasons = out.map(o => (o.ok ? 'ok' : o.error.reason));
      expect(reasons.filter(r => r === 'ok'), `第 ${round + 1} 次 ${reasons.join()}`).toHaveLength(1);
      for (const r of reasons) expect(['ok', 'FAN_LIVE_DAILY_LIMIT', 'FAN_LIVE_BUSY']).toContain(r);
      expect(await recentOf(who.uid, Date.now())).toBe(30);
    }
  });
});

describe('撤回', () => {
  it('不限時段、關閉分享時仍可撤；數量 0 就刪欄位與清單；沒有可撤回 removed:false', async () => {
    await shared(c.cid, member(0), c.mt, yt(0));
    expect(await ok(withdraw(c.cid, member(1), c.mt))).toEqual({ mtId: c.mt, removed: false, count: 1 });
    await ok(setOpen(c.cid, false));
    await setKickoff(c.cid, c.mt, Date.now() - 30 * HOUR);
    const before = await matchDoc(c.mt);
    expect(await ok(withdraw(c.cid, member(0), c.mt))).toEqual({ mtId: c.mt, removed: true, count: 0 });
    expect('fan' in (await matchDoc(c.mt))!).toBe(false);
    expect((await adminDb().doc(`${matchPath(c.cid, c.mt)}/media/fans`).get()).exists).toBe(false);
    expect(await ownerOf(c.cid, c.mt, member(0).uid)).toMatchObject({ f: null, edits: 0, blocked: false });
    await trigger(c.mt, before);
    expect((await entryOf(c.cid, c.mt)) ?? {}).not.toHaveProperty('fn');
    expect(await ok(withdraw(c.cid, member(0), c.mt))).toMatchObject({ removed: false });
    await fails(withdraw(c.cid, member(0), `mt_${'x'.repeat(20)}`), 'MATCH_NOT_FOUND');
  });

  it('撤回後再分享沿用同一個代號', async () => {
    const t0 = Date.now();
    const a = await shared(c.cid, member(0), c.mt, yt(0), depsAt(t0));
    await ok(withdraw(c.cid, member(0), c.mt));
    const b = await shared(c.cid, member(0), c.mt, yt(0), depsAt(t0 + 31_000));
    expect(b.f).toBe(a.f);
    expect((await ownerOf(c.cid, c.mt, member(0).uid))!.edits).toBe(1);
  });
});

describe('主辦移除與開關', () => {
  it('移除：主辦、協辦、管理員；這一場不能再分享；兩場就整個賽事不能分享', async () => {
    await adminDb().doc(`competitions/${c.cid}/staff/${TESTER2.uid}`).set({ roles: ['coHost'], matchIds: [], expiresAt: null });
    const a = await shared(c.cid, member(0), c.mts[0]!, yt(0));
    const b = await shared(c.cid, member(0), c.mts[1]!, yt(1));
    await fails(remove(c.cid, c.mts[0]!, a.f, TESTER3), 'NOT_HOST', 'permission-denied');
    await fails(remove(c.cid, c.mts[0]!, a.f, member(0)), 'NOT_HOST');
    await fails(remove(c.cid, c.mts[0]!, 'A'.repeat(16), ADMIN), 'FAN_LIVE_NOT_FOUND', 'not-found');
    await fails(remove(c.cid, `mt_${'x'.repeat(20)}`, a.f), 'MATCH_NOT_FOUND');
    await fails(remove(c.cid, c.mts[0]!, 'short'), 'BAD_ID');
    expect(await ok(remove(c.cid, c.mts[0]!, a.f, TESTER2))).toEqual({ mtId: c.mts[0], f: a.f, removed: true, count: 0 });
    expect(await ownerOf(c.cid, c.mts[0]!, member(0).uid)).toMatchObject({ f: null, blocked: true });
    await fails(share(c.cid, member(0), c.mts[0]!, yt(2), depsAt(Date.now() + 31_000)), 'FAN_LIVE_BLOCKED');
    expect(await params(share(c.cid, member(0), c.mts[0]!, yt(2)))).toEqual({ scope: 'match' });
    await ok(share(c.cid, member(0), c.mts[2]!, yt(2)));
    await ok(remove(c.cid, c.mts[1]!, b.f));
    expect(await params(share(c.cid, member(0), c.mts[3]!, yt(3)))).toEqual({ scope: 'competition' });
    await fails(share(c.cid, member(0), c.mts[3]!, yt(3)), 'FAN_LIVE_BLOCKED', 'failed-precondition');
    // 別人不受影響
    await ok(share(c.cid, member(1), c.mts[0]!, yt(4)));
    // 兩場的代號不會進稽核以外的公開處
    const audits = (await adminDb().collection(`competitions/${c.cid}/audits`).get()).docs.map(d => d.data()).filter(d => d.action === 'removeFanLive');
    expect(audits.map(a2 => a2.details)).toEqual(expect.arrayContaining([{ mtId: c.mts[0], count: 0 }]));
    expect(JSON.stringify(audits)).not.toContain(member(0).uid);
  });

  it('對方先撤回，移除仍記上', async () => {
    const a = await shared(c.cid, member(0), c.mt, yt(0));
    await ok(withdraw(c.cid, member(0), c.mt));
    expect(await ok(remove(c.cid, c.mt, a.f))).toMatchObject({ removed: false, count: 0 });
    await fails(share(c.cid, member(0), c.mt, yt(1), depsAt(Date.now() + 31_000)), 'FAN_LIVE_BLOCKED');
  });

  it('開關：只有關閉時寫 false；關閉後不能分享、資料保留；非主辦不能開關', async () => {
    await shared(c.cid, member(0), c.mt, yt(0));
    await fails(setOpen(c.cid, false, TESTER3), 'NOT_HOST');
    await fails(call(handleCpHost, ADMIN, { action: 'setFanLiveOpen', cid: c.cid, open: 'no' }), 'FIELD_TYPE');
    expect(await ok(setOpen(c.cid, false))).toEqual({ cid: c.cid, open: false });
    expect((await comp().get()).get('fanLive')).toBe(false);
    await fails(share(c.cid, member(1), c.mt, yt(1)), 'FAN_LIVE_OFF', 'failed-precondition');
    expect(await listOf(c.cid, c.mt)).toHaveLength(1);
    await ok(setOpen(c.cid, true));
    expect('fanLive' in (await comp().get()).data()!).toBe(false);
    await ok(share(c.cid, member(1), c.mt, yt(1)));
  });
});

describe('檢舉', () => {
  it('寫進賽事 reports、通知外送匣、不寫被檢舉人帳號；24 小時一次；不能檢舉自己', async () => {
    const a = await shared(c.cid, member(0), c.mt, yt(0));
    const t0 = Date.now();
    await fails(report(c.cid, member(0), c.mt, a.f), 'FAN_LIVE_SELF_REPORT', 'failed-precondition');
    expect(await ok(report(c.cid, member(1), c.mt, a.f, depsAt(t0)))).toEqual({ cid: c.cid, mtId: c.mt, f: a.f, reported: true });
    await fails(report(c.cid, member(1), c.mt, a.f), 'REPORT_RATE_LIMITED', 'resource-exhausted');
    await ok(report(c.cid, member(2), c.mt, a.f));
    await ok(report(c.cid, member(1), c.mt, a.f, depsAt(t0 + 25 * HOUR)));
    const reports = (await adminDb().collection(`competitions/${c.cid}/reports`).get()).docs;
    expect(reports).toHaveLength(2);
    const mine = reports.find(d => d.get('reporterUid') === member(1).uid)!;
    expect(mine.data()).toMatchObject({ kind: 'fanLive', mtId: c.mt, f: a.f, vid: ytId(0), nick: '球迷0號', reason: 'inappropriate', count: 2, status: 'open' });
    expect(JSON.stringify(reports.map(d => d.data()))).not.toContain(member(0).uid);
    const out = (await adminDb().collection('cpOutbox').get()).docs.map(d => d.data()).filter(d => d.kind === 'cpReportFiled');
    expect(out.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(out)).not.toContain(member(0).uid);
  });

  it('錯誤碼；關閉分享時仍可檢舉', async () => {
    const a = await shared(c.cid, member(0), c.mt, yt(0));
    await fails(report(c.cid, member(1), c.mt, 'B'.repeat(16)), 'FAN_LIVE_NOT_FOUND', 'not-found');
    await fails(report(c.cid, member(1), `mt_${'x'.repeat(20)}`, a.f), 'MATCH_NOT_FOUND');
    await fails(report(c.cid, member(1), c.mt, a.f, makeDeps(), { reason: 'other' }), 'FIELD_REQUIRED');
    expect(await reasonOf(report(c.cid, member(1), c.mt, a.f, makeDeps(), { reason: 'nope' }))).not.toBe('ok');
    await ok(setOpen(c.cid, false));
    await ok(report(c.cid, member(1), c.mt, a.f));
    await comp().update({ hidden: true });
    await fails(report(c.cid, member(2), c.mt, a.f), 'COMPETITION_NOT_FOUND');
  });
});

describe('摘要與觸發器', () => {
  it('取消的場次不帶 fn；0 與不合格值省略', () => {
    const base = { divisionId: 'dv', matchNo: 1, status: 'finished', home: {}, away: {} };
    expect(summaryEntryOf({ ...base, fan: 3 }).fn).toBe(3);
    for (const fan of [0, -1, 21, 1.5, '3', undefined]) expect(summaryEntryOf({ ...base, fan })).not.toHaveProperty('fn');
    expect(summaryEntryOf({ ...base, status: 'cancelled', fan: 3 })).not.toHaveProperty('fn');
  });

  it('只有分享數量變動時只改摘要，不重算積分', async () => {
    const m = (await matchesOf(c)).find(x => x.id === c.mt)!;
    await record(c, m.home.name, m.away.name, 2, 1);
    const standings = async () => (await adminDb().collection(`competitions/${c.cid}/standings`).get()).docs.map(d => `${d.id}@${d.updateTime.toMillis()}.${d.updateTime.nanoseconds}`);
    const s0 = await standings();
    expect(s0.length).toBeGreaterThan(0);
    const before = await matchDoc(c.mt);
    await shared(c.cid, member(0), c.mt, yt(0));
    await trigger(c.mt, before);
    expect(await standings()).toEqual(s0);
    expect((await entryOf(c.cid, c.mt))?.fn).toBe(1);
  });
});

describe('清除', () => {
  const residue = async (mtId: string) => ({
    list: (await adminDb().doc(`${matchPath(c.cid, mtId)}/media/fans`).get()).exists,
    owners: (await adminDb().collection(`${matchPath(c.cid, mtId)}/fanOwners`).get()).size
  });

  it('清除賽程後由觸發器清掉子文件，可重跑', async () => {
    await shared(c.cid, member(0), c.mt, yt(0));
    await shared(c.cid, member(1), c.mt, yt(1));
    const before = (await matchDoc(c.mt))!;
    await ok(call(handleCpHost, ADMIN, { action: 'clearSchedule', cid: c.cid, dvId: c.dvId }));
    expect(await matchDoc(c.mt)).toBeUndefined();
    expect(await residue(c.mt)).toEqual({ list: true, owners: 2 });
    await handleMatchWritten(makeDeps(), c.cid, c.mt, before, null);
    expect(await residue(c.mt)).toEqual({ list: false, owners: 0 });
    await handleMatchWritten(makeDeps(), c.cid, c.mt, before, null);
    expect(await residue(c.mt)).toEqual({ list: false, owners: 0 });
  });

  it('同代號的場次已重建且有新資料時不誤刪；舊資料不算在新場次上', async () => {
    await shared(c.cid, member(0), c.mt, yt(0));
    await shared(c.cid, member(1), c.mt, yt(1));
    await ok(remove(c.cid, c.mt, (await ownerOf(c.cid, c.mt, member(1).uid))!.f));
    const old = (await matchDoc(c.mt))!;
    await adminDb().doc(matchPath(c.cid, c.mt)).delete();
    const { fan: _fan, ...rest } = old;
    await adminDb().doc(matchPath(c.cid, c.mt)).set(rest);
    // 舊清單與舊封鎖不沿用到新場次
    const n = await shared(c.cid, member(2), c.mt, yt(0));
    expect(n.count).toBe(1);
    await ok(share(c.cid, member(1), c.mt, yt(1)));
    // 遲到的刪除事件：場次已用同代號重建，仍要清掉舊的、留下新的
    await handleMatchWritten(makeDeps(), c.cid, c.mt, old, null);
    expect((await listOf(c.cid, c.mt)).map(x => x.id).sort()).toEqual([ytId(0), ytId(1)]);
    expect(await ownerOf(c.cid, c.mt, member(0).uid)).toBeUndefined();
    expect(await ownerOf(c.cid, c.mt, member(2).uid)).toBeDefined();
    expect(await ownerOf(c.cid, c.mt, member(1).uid)).toBeDefined();
  });

  it('觸發器沒傳事件後內容（不知道是否刪除）時不清理；明確傳 null 才清', async () => {
    await shared(c.cid, member(0), c.mt, yt(0));
    const before = (await matchDoc(c.mt))!;
    await adminDb().doc(matchPath(c.cid, c.mt)).delete();
    await handleMatchWritten(makeDeps(), c.cid, c.mt, before);
    expect(await residue(c.mt)).toEqual({ list: true, owners: 1 });
    await handleMatchWritten(makeDeps(), c.cid, c.mt, before, null);
    expect(await residue(c.mt)).toEqual({ list: false, owners: 0 });
  });

  const snap = (data: Record<string, unknown> | undefined) => ({ exists: !!data, data: () => data });
  /** 照 index.ts 的接法：事件 → matchEventHints → handleMatchWritten。 */
  const fire = async (change: Parameters<typeof matchEventHints>[0], warns: string[]) => {
    const h = matchEventHints(change, code => warns.push(code));
    await handleMatchWritten(makeDeps(), c.cid, c.mt, h.before, h.after);
  };

  it('事件明確表示刪除（刪除前有、刪除後沒有）才清理', async () => {
    await shared(c.cid, member(0), c.mt, yt(0));
    const before = (await matchDoc(c.mt))!;
    await adminDb().doc(matchPath(c.cid, c.mt)).delete();
    const warns: string[] = [];
    await fire({ before: snap(before), after: snap(undefined) }, warns);
    expect(await residue(c.mt)).toEqual({ list: false, owners: 0 });
    expect(warns).toEqual([]);
  });

  it('事件內容缺漏時不清理、記固定代碼警示', async () => {
    await shared(c.cid, member(0), c.mt, yt(0));
    const before = (await matchDoc(c.mt))!;
    await adminDb().doc(matchPath(c.cid, c.mt)).delete();
    for (const change of [undefined, { before: snap(before) }, { after: snap(undefined) }, { before: { exists: true, data: () => undefined }, after: { exists: true, data: () => undefined } }]) {
      const warns: string[] = [];
      await fire(change, warns);
      expect(warns).toEqual(['CP_MATCH_EVENT_INCOMPLETE']);
      expect(await residue(c.mt)).toEqual({ list: true, owners: 1 });
    }
  });

  it('超過一頁的歸屬也清得完', async () => {
    const col = adminDb().collection(`${matchPath(c.cid, c.mt)}/fanOwners`);
    for (let i = 0; i < 450; i += 400) {
      const b = adminDb().batch();
      for (let j = i; j < Math.min(450, i + 400); j++) b.set(col.doc(`gone_${String(j).padStart(4, '0')}`), { u: `gone_${j}`, cid: c.cid });
      await b.commit();
    }
    await adminDb().doc(matchPath(c.cid, c.mt)).delete();
    await cleanupFanLive(makeDeps(), c.cid, c.mt);
    expect((await col.get()).size).toBe(0);
  });

  it('刪除整個賽事沒有殘留', async () => {
    await shared(c.cid, member(0), c.mt, yt(0));
    const a = await shared(c.cid, member(1), c.mts[1]!, yt(1));
    await ok(report(c.cid, member(0), c.mts[1]!, a.f));
    await ok(call(handleCpHost, ADMIN, { action: 'delete', cid: c.cid }));
    for (const mtId of [c.mt, c.mts[1]!]) expect(await residue(mtId)).toEqual({ list: false, owners: 0 });
    expect((await adminDb().collectionGroup('fanOwners').get()).size).toBe(0);
    expect((await adminDb().collectionGroup('media').get()).size).toBe(0);
  });
});

describe('刪帳號', () => {
  const removalHandler: Handler = async (d, caller, i) => requestMyDataRemoval(d, caller, i as Record<string, unknown>);
  const deletedJob = async (uid: string) => {
    const jobId = `job_${uid}`;
    await adminDb().doc(`cpRemovalJobs/${jobId}`).set({ uid, reasonCode: 'account_deleted', kind: 'admin', status: 'queued', pending: [] });
    return jobId;
  };

  it('公開那筆、歸屬一起清掉，數量減 1；別人的保留；可重跑', async () => {
    await shared(c.cid, member(0), c.mts[0]!, yt(0));
    await shared(c.cid, member(0), c.mts[1]!, yt(1));
    await shared(c.cid, member(1), c.mts[0]!, yt(2));
    const a = (await ownerOf(c.cid, c.mts[1]!, member(0).uid))!;
    await ok(remove(c.cid, c.mts[1]!, a.f));
    const summary = await buildDryRunSummary(makeDeps(), member(0).uid, 'account_deleted');
    expect(summary.collections.find(x => x.path === 'competitions/*/matches/*/fanOwners')?.count).toBe(2);
    expect(await purgeFanLive(makeDeps(), member(0).uid, { dryRun: false })).toBe(2);
    expect(await purgeFanLive(makeDeps(), member(0).uid, { dryRun: false })).toBe(0);
    expect((await listOf(c.cid, c.mts[0]!)).map(x => x.n)).toEqual(['球迷1號']);
    expect(await fanCount(c.cid, c.mts[0]!)).toBe(1);
    expect(await ownerOf(c.cid, c.mts[0]!, member(0).uid)).toBeUndefined();
    expect(await ownerOf(c.cid, c.mts[1]!, member(0).uid)).toBeUndefined();
  });

  it('做到一半中斷：工作不標完成，重跑清完', async () => {
    await shared(c.cid, member(0), c.mts[0]!, yt(0));
    await shared(c.cid, member(0), c.mts[1]!, yt(1));
    const jobId = await deletedJob(member(0).uid);
    const broken = { ...makeDeps(), testHooks: { fanPurge: async (i: number) => { if (i === 1) throw new Error('中斷'); } } };
    const r1 = await runRemovalJob(broken, jobId, { maxComps: 10, budgetMs: 60_000 });
    expect(r1.status).not.toBe('done');
    const job = await adminDb().doc(`cpRemovalJobs/${jobId}`).get();
    expect(job.get('status')).toBe('queued');
    expect(job.get('uid')).toBe(member(0).uid);
    expect((await adminDb().collectionGroup('fanOwners').where('u', '==', member(0).uid).get()).size).toBe(1);
    await runRemovalJob(makeDeps(), jobId, { maxComps: 10, budgetMs: 60_000 });
    expect((await adminDb().collectionGroup('fanOwners').where('u', '==', member(0).uid).get()).size).toBe(0);
    expect(await listOf(c.cid, c.mts[0]!)).toEqual([]);
    expect(await listOf(c.cid, c.mts[1]!)).toEqual([]);
  });

  it('本人自助移除賽事資料（帳號還在）：公開內容清掉，被移除的那場仍不能分享', async () => {
    await shared(c.cid, member(0), c.mts[0]!, yt(0));
    const a = await shared(c.cid, member(0), c.mts[1]!, yt(1));
    await ok(remove(c.cid, c.mts[1]!, a.f));
    await ok(call(removalHandler, member(0), { action: 'requestMyDataRemoval', confirm: 'REMOVE' }));
    expect(await listOf(c.cid, c.mts[0]!)).toEqual([]);
    expect(await ownerOf(c.cid, c.mts[0]!, member(0).uid)).toBeUndefined();
    expect(await ownerOf(c.cid, c.mts[1]!, member(0).uid)).toMatchObject({ f: null, blocked: true });
  });

  it('分享寫入後帳號進入刪除或文件消失：收回，公開清單不留暱稱', async () => {
    await shared(c.cid, member(1), c.mt, yt(9));
    const cases: Array<[() => Promise<unknown>, boolean]> = [
      [() => setUser(member(0).uid, { accountDeletionExecuting: true }), false],
      [() => adminDb(MAIN).doc(`users/${member(0).uid}`).delete(), false],
      [() => setUser(member(0).uid, { isRestricted: true }), true]
    ];
    for (const [change, keepsOwner] of cases) {
      await adminDb(MAIN).doc(`users/${member(0).uid}`).set({ lineDisplayName: '球迷0號' });
      await fails(share(c.cid, member(0), c.mt, yt(0), { ...makeDeps(), testHooks: { fanAfterShare: async () => { await change(); } } }), 'ACCOUNT_UNAVAILABLE');
      expect((await listOf(c.cid, c.mt)).map(x => x.n)).toEqual(['球迷1號']);
      expect(await fanCount(c.cid, c.mt)).toBe(1);
      expect((await ownerOf(c.cid, c.mt, member(0).uid)) !== undefined).toBe(keepsOwner);
    }
  });
});

describe('寫入後複核讀不到會員', () => {
  it('收回剛寫的那筆並回 MAIN_DB_UNAVAILABLE', async () => {
    const deps = makeDeps();
    const broken = { doc: () => ({ get: async () => { throw new Error('讀取失敗'); } }) } as unknown as typeof deps.mainDb;
    deps.testHooks = { fanAfterShare: async () => { deps.mainDb = broken; } };
    await fails(share(c.cid, member(0), c.mt, yt(0), deps), 'MAIN_DB_UNAVAILABLE', 'unavailable');
    expect(await listOf(c.cid, c.mt)).toEqual([]);
    expect(await fanCount(c.cid, c.mt)).toBeUndefined();
    expect(await ownerOf(c.cid, c.mt, member(0).uid)).toMatchObject({ f: null });
  });
});

describe('交易搶不到鎖', () => {
  /** 從分享寫入後開始，讓接下來 times 次交易都回搶鎖失敗。 */
  const lockedAfterShare = (times: number) => {
    const deps = makeDeps();
    const real = deps.db;
    let left = times;
    const locked = new Proxy(real, {
      get(target, key) {
        if (key === 'runTransaction' && left > 0) {
          return async () => { left -= 1; throw Object.assign(new Error('Aborted'), { code: 10 }); };
        }
        const v = Reflect.get(target, key) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      }
    });
    deps.testHooks = {
      fanAfterShare: async () => {
        deps.db = locked;
        await adminDb(MAIN).doc(`users/${member(0).uid}`).update({ accountDeletionExecuting: true });
      }
    };
    return deps;
  };

  it('收回時連續搶不到兩輪，第三輪仍會收回，公開清單不留暱稱', async () => {
    await fails(share(c.cid, member(0), c.mt, yt(0), lockedAfterShare(2)), 'ACCOUNT_UNAVAILABLE');
    expect(await listOf(c.cid, c.mt)).toEqual([]);
    expect(await fanCount(c.cid, c.mt)).toBeUndefined();
    expect(await ownerOf(c.cid, c.mt, member(0).uid)).toBeUndefined();
  });

  it('分享搶不到鎖回可重試的 FAN_LIVE_BUSY，什麼都不寫', async () => {
    const deps = makeDeps();
    deps.db = new Proxy(deps.db, {
      get(target, key) {
        if (key === 'runTransaction') return async () => { throw Object.assign(new Error('Aborted'), { code: 10 }); };
        const v = Reflect.get(target, key) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      }
    });
    await fails(share(c.cid, member(0), c.mt, yt(0), deps), 'FAN_LIVE_BUSY', 'unavailable');
    expect(await listOf(c.cid, c.mt)).toEqual([]);
  });
});

describe('回傳與紀錄不含帳號', () => {
  it('每個動作的回傳值與賽事底下的公開文件找不到帳號與本名', async () => {
    const a = await shared(c.cid, member(0), c.mt, yt(0));
    const results = [
      a,
      await ok(report(c.cid, member(1), c.mt, a.f)),
      await ok(withdraw(c.cid, member(0), c.mt)),
      await ok(remove(c.cid, c.mt, a.f)),
      await ok(setOpen(c.cid, false)),
      (await share(c.cid, member(0), c.mt, yt(0)))
    ];
    const audits = (await adminDb().collection(`competitions/${c.cid}/audits`).get()).docs
      .map(d => d.data()).filter(d => /FanLive/.test(String(d.action)));
    const text = JSON.stringify([results, audits.map(d => d.details)]);
    expect(text).not.toContain('member_');
    expect(text).not.toContain('本名不可出現');
    expect(text).not.toContain(STRANGER.uid);
  });
});
