/**
 * 場次直播連結（站長 12-09）與精華（模擬器）：寫入、清除、不動 rev、摘要 lv／hn、上限、expected、併發、權限與狀態擋。
 * 觸發器由測試直接呼叫（同 step3.test.ts）。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { adminDb } from '../test-rules/_harness.js';
import { ReadMeter } from '../src/cp/context.js';
import { handleCpHost } from '../src/cp/host.js';
import { ADMIN, DAY, MAIN, STRANGER, TESTER2, TESTER3, call, fails, makeDeps, ok, resetAll, setBannedWords, type Who } from './_cp.js';
import { LATER, act, generate, matchesOf, record, setupComp, type Comp } from './_step3.js';
import { onStandingWrittenForClubs } from '../src/cp/club-stats-worker.js';
import { handleMatchWritten } from '../src/cp/match-trigger.js';

async function entryOf(cid: string, mtId: string): Promise<Record<string, unknown> | undefined> {
  const shards = await adminDb().collection(`competitions/${cid}/summary`).get();
  for (const d of shards.docs) {
    const m = d.get('m') as Record<string, Record<string, unknown>> | undefined;
    if (m?.[mtId]) return m[mtId];
  }
  return undefined;
}

describe('場次直播連結 setMatchLive', () => {
  let c: Comp;
  beforeEach(async () => { await resetAll(); c = await setupComp(['甲', '乙']); await generate(c); });

  it('寫入只存 { p, id }、不動 rev、摘要帶 lv；空陣列清除', async () => {
    const [m] = await matchesOf(c);
    const meter = new ReadMeter();
    const r = await act<{ live: unknown }>(c, ADMIN, {
      action: 'setMatchLive', mtId: m!.id,
      links: ['https://www.youtube.com/live/4t4AQ15yj1M?feature=share', 'https://discord.gg/demo-cup']
    }, makeDeps(LATER, meter));
    const want = [{ p: 'youtube', id: '4t4AQ15yj1M' }, { p: 'discord', id: 'demo-cup' }];
    expect(r.live).toEqual(want);
    expect(meter.reads).toBeLessThanOrEqual(6); // 閘門 ≤2＋賽事 1＋主辦判斷 ≤2＋場次 1
    const doc = (await adminDb().doc(`competitions/${c.cid}/matches/${m!.id}`).get()).data()!;
    expect(doc.live).toEqual(want);
    expect(doc.rev).toBe(m!.rev);
    expect(JSON.stringify(doc)).not.toContain('feature=share');
    expect((await entryOf(c.cid, m!.id))?.lv).toEqual(want);

    await act(c, ADMIN, { action: 'setMatchLive', mtId: m!.id, links: [] });
    const cleared = (await adminDb().doc(`competitions/${c.cid}/matches/${m!.id}`).get()).data()!;
    expect('live' in cleared).toBe(false);
    expect((await entryOf(c.cid, m!.id)) ?? {}).not.toHaveProperty('lv');

    const audits = await adminDb().collection(`competitions/${c.cid}/audits`).get();
    const mine = audits.docs.filter(d => d.get('action') === 'setMatchLive');
    expect(mine.length).toBe(2);
    expect(JSON.stringify(mine.map(d => d.data()))).not.toContain('youtube.com');
  });

  it('不合格網址、同平台同 ID 重複、多帶鍵都擋', async () => {
    const [m] = await matchesOf(c);
    const base = { action: 'setMatchLive', cid: c.cid, mtId: m!.id };
    await fails(call(handleCpHost, ADMIN, { ...base, links: ['https://example.com/live'] }, makeDeps(LATER)), 'LIVE_LINK_NOT_ALLOWED');
    await fails(call(handleCpHost, ADMIN, { ...base, links: ['javascript:alert(1)'] }, makeDeps(LATER)), 'LIVE_LINK_NOT_ALLOWED');
    await fails(call(handleCpHost, ADMIN, { ...base, links: ['https://youtu.be/aqz-KE-bpKQ', 'https://www.youtube.com/live/aqz-KE-bpKQ'] }, makeDeps(LATER)), 'LIVE_LINK_DUP');
    await fails(call(handleCpHost, ADMIN, { ...base, links: [], expectedRev: m!.rev }, makeDeps(LATER)), 'UNKNOWN_FIELD');
    const doc = (await adminDb().doc(`competitions/${c.cid}/matches/${m!.id}`).get()).data()!;
    expect('live' in doc).toBe(false);
  });

  it('非主辦 NOT_HOST；已取消場次 MATCH_STATE', async () => {
    const [m] = await matchesOf(c);
    await fails(call(handleCpHost, TESTER3, { action: 'setMatchLive', cid: c.cid, mtId: m!.id, links: ['https://youtu.be/aqz-KE-bpKQ'] }, makeDeps(LATER)), 'NOT_HOST');
    await act(c, ADMIN, { action: 'cancelMatch', mtId: m!.id, expectedRev: m!.rev, reason: '場地淹水' });
    await fails(call(handleCpHost, ADMIN, { action: 'setMatchLive', cid: c.cid, mtId: m!.id, links: ['https://youtu.be/aqz-KE-bpKQ'] }, makeDeps(LATER)), 'MATCH_STATE');
  });
});

const ytId = (i: number) => `vid_${String(i).padStart(7, '0')}`;
const yt = (i: number) => `https://youtu.be/${ytId(i)}`;
const yts = (n: number) => Array.from({ length: n }, (_, i) => yt(i));

/** 兩位協辦（tester2、tester3）與一位記分員（stranger），都不是管理員。 */
async function seedStaff(cid: string, mtId: string): Promise<void> {
  const db = adminDb();
  await db.doc(`competitions/${cid}/staff/${TESTER2.uid}`).set({ roles: ['coHost'] });
  await db.doc(`competitions/${cid}/staff/${TESTER3.uid}`).set({ roles: ['coHost'] });
  await db.doc(`competitions/${cid}/staff/${STRANGER.uid}`).set({ roles: ['scorer'], matchIds: [mtId] });
}

/** 整個庫所有文件（含子集合）：路徑 → 內容。 */
async function dumpDb(database?: string): Promise<Map<string, Record<string, unknown>>> {
  const db = database ? adminDb(database) : adminDb();
  const out = new Map<string, Record<string, unknown>>();
  const walk = async (cols: Awaited<ReturnType<typeof db.listCollections>>): Promise<void> => {
    for (const col of cols) {
      for (const ref of await col.listDocuments()) {
        const snap = await ref.get();
        if (snap.exists) out.set(ref.path, snap.data()!);
        await walk(await ref.listCollections());
      }
    }
  };
  await walk(await db.listCollections());
  return out;
}

/** 兩份快照之間有新增、刪除或任一欄位不同的文件路徑。 */
function changedPaths(a: Map<string, unknown>, b: Map<string, unknown>): string[] {
  return [...new Set([...a.keys(), ...b.keys()])]
    .filter(k => JSON.stringify(a.get(k) ?? null) !== JSON.stringify(b.get(k) ?? null)).sort();
}

describe('多直播連結與精華', () => {
  let c: Comp;
  let mtId: string;
  beforeEach(async () => {
    await resetAll({ isPublic: true });
    c = await setupComp(['甲', '乙']);
    await generate(c);
    mtId = (await matchesOf(c))[0]!.id;
    await seedStaff(c.cid, mtId);
  });

  const matchDoc = async () => (await adminDb().doc(`competitions/${c.cid}/matches/${mtId}`).get()).data()!;
  const live = (who: Who, extra: Record<string, unknown>) =>
    call(handleCpHost, who, { action: 'setMatchLive', cid: c.cid, mtId, ...extra }, makeDeps(LATER));
  const hl = (who: Who, extra: Record<string, unknown>) =>
    call(handleCpHost, who, { action: 'setMatchHighlights', cid: c.cid, mtId, ...extra }, makeDeps(LATER));
  const items = (n: number) => yts(n).map(url => ({ url }));

  it('直播上限 10、精華上限 12；超過回 FIELD_RANGE 且不寫入', async () => {
    await fails(live(TESTER2, { links: yts(11) }), 'FIELD_RANGE', 'invalid-argument');
    await fails(hl(TESTER2, { items: items(13), expected: [] }), 'FIELD_RANGE', 'invalid-argument');
    expect('live' in await matchDoc()).toBe(false);
    expect('hl' in await matchDoc()).toBe(false);
    await ok(live(TESTER2, { links: yts(10) }));
    await ok(hl(TESTER2, { items: items(12), expected: [] }));
    expect((await matchDoc()).live).toHaveLength(10);
    expect((await matchDoc()).hl).toHaveLength(12);
  });

  it('重複、名稱長度、控制字元與禁用詞', async () => {
    await setBannedWords(['官方']);
    await fails(live(TESTER2, { links: [yt(1), { url: yt(1) }] }), 'LIVE_LINK_DUP');
    await fails(hl(TESTER2, { items: [{ url: yt(1) }, { url: yt(1), name: '二' }], expected: [] }), 'LIVE_LINK_DUP');
    await fails(live(TESTER2, { links: [{ url: yt(1), name: '字'.repeat(21) }] }), 'FIELD_LENGTH');
    await fails(hl(TESTER2, { items: [{ url: yt(1), name: '字'.repeat(21) }], expected: [] }), 'FIELD_LENGTH');
    await fails(live(TESTER2, { links: [yt(1), { url: yt(2), name: '官方' }] }), 'BANNED_WORD');
    await fails(hl(TESTER2, { items: [{ url: yt(1), name: '官 方' }], expected: [] }), 'BANNED_WORD');
    await ok(live(TESTER2, { links: [{ url: yt(1), name: ' 主\u200b場\u0007 ' }, { url: yt(2), name: '' }] }));
    await ok(hl(TESTER2, { items: [{ url: yt(3), name: '上\n半場' }], expected: [] }));
    expect((await matchDoc()).live).toEqual([{ p: 'youtube', id: ytId(1), n: '主場' }, { p: 'youtube', id: ytId(2) }]);
    expect((await matchDoc()).hl).toEqual([{ id: ytId(3), n: '上半場' }]);
  });

  it('字串與物件兩種 links 都可寫；expected 相符可改、不符回 LIVE_CHANGED', async () => {
    await ok(live(TESTER2, { links: [yt(1), { url: 'https://discord.gg/demo-cup', name: '聊天室' }], expected: [] }));
    const cur = (await matchDoc()).live;
    expect(cur).toEqual([{ p: 'youtube', id: ytId(1) }, { p: 'discord', id: 'demo-cup', n: '聊天室' }]);
    for (const stale of [[], [cur[0]], [cur[1], cur[0]], [cur[0], { p: 'discord', id: 'demo-cup' }]]) {
      await fails(live(TESTER2, { links: [yt(9)], expected: stale }), 'LIVE_CHANGED', 'failed-precondition');
    }
    expect((await matchDoc()).live).toEqual(cur);
    await ok(live(TESTER2, { links: [yt(9)], expected: cur }));
    expect((await matchDoc()).live).toEqual([{ p: 'youtube', id: ytId(9) }]);
    await ok(live(TESTER2, { links: [], expected: [{ p: 'youtube', id: ytId(9) }] }));
    expect('live' in await matchDoc()).toBe(false);
  });

  it('精華 expected 必填；相符可改與清除、不符回 LIVE_CHANGED', async () => {
    await fails(hl(TESTER2, { items: items(1) }), 'FIELD_REQUIRED', 'invalid-argument');
    await fails(hl(TESTER2, { items: items(1), expected: null }), 'FIELD_REQUIRED');
    await fails(hl(TESTER2, { items: items(1), expected: 'x' }), 'FIELD_TYPE');
    const rev = (await matchDoc()).rev;
    await ok(hl(TESTER2, { items: [{ url: yt(1), name: '進球' }, { url: yt(2) }], expected: [] }));
    const cur = (await matchDoc()).hl;
    for (const stale of [[], [cur[0]], [cur[1], cur[0]], [{ id: ytId(1) }, cur[1]]]) {
      await fails(hl(TESTER2, { items: items(3), expected: stale }), 'LIVE_CHANGED', 'failed-precondition');
    }
    expect((await matchDoc()).hl).toEqual(cur);
    await ok(hl(TESTER2, { items: [], expected: cur }));
    expect('hl' in await matchDoc()).toBe(false);
    expect((await matchDoc()).rev).toBe(rev);
    const audits = (await adminDb().collection(`competitions/${c.cid}/audits`).get()).docs
      .map(d => d.data()).filter(d => d.action === 'setMatchHighlights');
    expect(audits).toHaveLength(2);
    const text = JSON.stringify(audits);
    expect(text).not.toContain(ytId(1));
    expect(text).not.toContain('進球');
  });

  it('沒帶 expected：現值 3 筆且平台不重複可覆寫', async () => {
    await ok(live(TESTER2, { links: [yt(1), 'https://discord.gg/demo-cup', 'https://s.xbotgo.com/j/t16k6j'] }));
    await ok(live(TESTER2, { links: [yt(2)] }));
    expect((await matchDoc()).live).toEqual([{ p: 'youtube', id: ytId(2) }]);
  });

  it.each([
    ['4 筆', [yt(1), yt(2), yt(3), 'https://discord.gg/demo-cup']],
    ['平台重複', [yt(1), yt(2)]],
    ['帶名稱', [{ url: yt(1), name: '主場' }]]
  ])('沒帶 expected：現值%s回 LIVE_CHANGED', async (_label, links) => {
    await ok(live(TESTER2, { links }));
    const cur = (await matchDoc()).live;
    await fails(live(TESTER2, { links: [yt(9)] }), 'LIVE_CHANGED', 'failed-precondition');
    await fails(live(TESTER2, { links: [], expected: null }), 'LIVE_CHANGED');
    expect((await matchDoc()).live).toEqual(cur);
  });

  it.each(['live', 'hl'] as const)('兩位協辦同時儲存只有一位成功（%s 連跑 15 次）', async kind => {
    for (let i = 0; i < 15; i++) {
      const expected = (await matchDoc())[kind] ?? [];
      const run = (who: Who, n: number) => kind === 'live'
        ? live(who, { links: [yt(n)], expected })
        : hl(who, { items: [{ url: yt(n) }], expected });
      const [a, b] = await Promise.all([run(TESTER2, 100 + i * 2), run(TESTER3, 101 + i * 2)]);
      expect([a.ok, b.ok].filter(Boolean), `${kind} 第 ${i + 1} 次`).toHaveLength(1);
      const lost = a.ok ? b : a;
      expect(!lost.ok && lost.error.reason).toBe('LIVE_CHANGED');
      expect((await matchDoc())[kind]).toHaveLength(1);
      expect((await matchDoc())[kind][0].id).toBe(ytId(a.ok ? 100 + i * 2 : 101 + i * 2));
    }
  });

  it('一般會員與記分員回 NOT_HOST', async () => {
    const outsider: Who = { uid: 'outsider' };
    for (const who of [outsider, STRANGER]) {
      await fails(live(who, { links: [yt(1)] }), 'NOT_HOST');
      await fails(hl(who, { items: items(1), expected: [] }), 'NOT_HOST');
    }
    await fails(call(handleCpHost, null, { action: 'setMatchHighlights', cid: c.cid, mtId, items: [], expected: [] }), 'SIGN_IN_REQUIRED');
    expect('live' in await matchDoc()).toBe(false);
    expect('hl' in await matchDoc()).toBe(false);
  });

  it.each([
    ['下架', { hidden: true }, 'COMPETITION_HIDDEN'],
    ['刪除中', { deletingAt: new Date() }, 'COMPETITION_DELETING'],
    ['退賽作業中', { withdrawJob: { id: 'job' } }, 'WITHDRAW_IN_PROGRESS'],
    ['草稿', { status: 'draft' }, 'STATUS_NOT_EDITABLE'],
    ['賽事已取消', { status: 'cancelled' }, 'STATUS_NOT_EDITABLE']
  ])('%s時兩個動作都擋', async (_label, patch, reason) => {
    await adminDb().doc(`competitions/${c.cid}`).update(patch);
    await fails(live(TESTER2, { links: [yt(1)] }), reason);
    await fails(hl(TESTER2, { items: items(1), expected: [] }), reason);
    expect('live' in await matchDoc()).toBe(false);
    expect('hl' in await matchDoc()).toBe(false);
  });

  it('已取消的場次兩個動作都回 MATCH_STATE；取消後摘要不帶 lv、hn', async () => {
    await ok(live(TESTER2, { links: [yt(1)] }));
    await act(c, TESTER2, { action: 'setMatchHighlights', mtId, items: items(2), expected: [] });
    expect((await entryOf(c.cid, mtId))?.hn).toBe(2);
    const m = await matchDoc();
    await act(c, ADMIN, { action: 'cancelMatch', mtId, expectedRev: m.rev, reason: '場地淹水' });
    const entry = (await entryOf(c.cid, mtId))!;
    expect(entry).not.toHaveProperty('lv');
    expect(entry).not.toHaveProperty('hn');
    // 唯一場次取消後整個賽事也結束了：直播改用管理員驗場次狀態，精華用協辦
    await fails(live(ADMIN, { links: [] }), 'MATCH_STATE');
    await fails(hl(TESTER2, { items: [], expected: (await matchDoc()).hl }), 'MATCH_STATE');
  });

  it('摘要：同平台 3 個只放第一個並帶 c:3，名稱不進摘要；清除後回到沒有 lv、hn', async () => {
    const before = await entryOf(c.cid, mtId);
    await act(c, TESTER2, { action: 'setMatchLive', mtId, links: [{ url: yt(1), name: '甲鏡頭' }, yt(2), yt(3)], expected: [] });
    await act(c, TESTER2, { action: 'setMatchHighlights', mtId, items: [{ url: yt(4), name: '精采' }], expected: [] });
    const entry = (await entryOf(c.cid, mtId))!;
    expect(entry.lv).toEqual([{ p: 'youtube', id: ytId(1), c: 3 }]);
    expect(entry.hn).toBe(1);
    expect(JSON.stringify(entry)).not.toContain('鏡頭');
    expect(JSON.stringify(entry)).not.toContain('精采');
    await act(c, TESTER2, { action: 'setMatchLive', mtId, links: [], expected: (await matchDoc()).live });
    await act(c, TESTER2, { action: 'setMatchHighlights', mtId, items: [], expected: (await matchDoc()).hl });
    expect(await entryOf(c.cid, mtId)).toEqual(before);
  });

  it.each(['confirm', 'host', 'auto'])('整個賽事結束（%s）超過寬限：精華可改、直播仍回 COMPETITION_ENDED', async endedBy => {
    await adminDb().doc(`competitions/${c.cid}`).update({ endedAt: new Date(Date.now() - 10 * DAY), endedBy });
    await fails(live(TESTER2, { links: [yt(1)] }), 'COMPETITION_ENDED');
    await ok(hl(TESTER2, { items: items(1), expected: [] }));
    expect((await matchDoc()).hl).toEqual([{ id: ytId(0) }]);
  });

  it('結束後改精華：只有場次 hl、摘要 hn 與稽核改變，其他文件逐欄不變', async () => {
    await record(c, '甲', '乙', 2, 1);
    const compRef = adminDb().doc(`competitions/${c.cid}`);
    expect((await compRef.get()).get('endedBy')).toBe('confirm');
    const stRef = adminDb().doc(`competitions/${c.cid}/standings/${c.dvId}__group__A`);
    const before = await dumpDb();
    const mainBefore = await dumpDb(MAIN);
    const stBefore = (await stRef.get()).data()!;

    await act(c, TESTER2, { action: 'setMatchHighlights', mtId, items: items(2), expected: [] });
    await onStandingWrittenForClubs(makeDeps(), c.cid, stBefore, (await stRef.get()).data()!);

    const after = await dumpDb();
    const changed = changedPaths(before, after);
    const audit = changed.filter(p => p.includes('/audits/'));
    expect(audit).toHaveLength(1);
    const shard = changed.find(p => p.includes('/summary/'))!;
    expect(changed).toEqual([audit[0], `competitions/${c.cid}/matches/${mtId}`, shard].sort());
    expect(changedPaths(mainBefore, await dumpDb(MAIN))).toEqual([]);
  });

  const standingRefOf = () => adminDb().doc(`competitions/${c.cid}/standings/${c.dvId}__group__A`);
  const matchRefOf = () => adminDb().doc(`competitions/${c.cid}/matches/${mtId}`);

  it('已確認且賽事已結束：改精華、改直播各一次，積分榜逐欄不變', async () => {
    await record(c, '甲', '乙', 2, 1);
    expect((await adminDb().doc(`competitions/${c.cid}`).get()).get('endedAt')).toBeTruthy();
    const before = (await standingRefOf().get()).data()!;
    await act(c, TESTER2, { action: 'setMatchHighlights', mtId, items: items(1), expected: [] });
    expect((await standingRefOf().get()).data()).toEqual(before);
    await act(c, ADMIN, { action: 'setMatchLive', mtId, links: [yt(2)], expected: [] });
    expect((await standingRefOf().get()).data()).toEqual(before);
    expect((await entryOf(c.cid, mtId))?.hn).toBe(1);
    expect((await entryOf(c.cid, mtId))?.lv).toEqual([{ p: 'youtube', id: ytId(2) }]);
  });

  it('比分和精華同時變動仍會重算積分', async () => {
    await record(c, '甲', '乙', 2, 1);
    const version = (await standingRefOf().get()).get('version');
    const before = (await matchRefOf().get()).data()!;
    await matchRefOf().update({ score: { home: 5, away: 1 }, hl: [{ id: ytId(1) }] });
    await handleMatchWritten(makeDeps(LATER), c.cid, mtId, before, (await matchRefOf().get()).data()!);
    const st = (await standingRefOf().get()).data()!;
    expect(st.version).toBe(version + 1);
    expect(st.rows.map((r: { goalsFor: number }) => r.goalsFor).sort()).toEqual([1, 5]);
  });

  it('確認後緊接改精華、兩個事件倒過來處理：積分、endedAt、射手榜仍正確', async () => {
    const snap = async () => (await matchRefOf().get()).data()!;
    const m0 = await snap();
    await ok(call(handleCpHost, ADMIN, {
      action: 'recordResult', cid: c.cid, mtId, expectedRev: m0.rev, score: { home: 2, away: 1 }, confirm: true
    }, makeDeps(LATER)));
    const m1 = await snap();
    await ok(hl(TESTER2, { items: items(1), expected: [] }));
    const m2 = await snap();
    // 先處理改精華（寫入前就是已確認），再處理確認
    await handleMatchWritten(makeDeps(LATER), c.cid, mtId, m1, m2);
    expect((await adminDb().doc(`competitions/${c.cid}`).get()).get('endedAt') ?? null).toBeNull();
    await handleMatchWritten(makeDeps(LATER), c.cid, mtId, m0, m1);
    const st = (await standingRefOf().get()).data()!;
    expect(st.rows.map((r: { points: number }) => r.points).sort()).toEqual([0, 3]);
    const comp = (await adminDb().doc(`competitions/${c.cid}`).get()).data()!;
    expect(comp.endedBy).toBe('confirm');
    expect(comp.endedAt).toBeTruthy();
    const stats = (await adminDb().doc(`competitions/${c.cid}/stats/${c.dvId}`).get()).data()!;
    expect(Object.keys(stats.m)).toEqual([mtId]);
    expect((await entryOf(c.cid, mtId))?.hn).toBe(1);
  });
});
