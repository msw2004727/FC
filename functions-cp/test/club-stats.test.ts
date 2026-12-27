/**
 * 俱樂部賽事數據純函式（計畫書 v2.1 §3、§4；顧問 §3.1365）。不連模擬器。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import {
  CLUB_STAT_REGISTRY,
  CLUB_SUM_CODES,
  DIRTY_COLLECTION,
  MEMBERS_COLLECTION,
  MEMBER_CODES,
  HEX_DEFAULT,
  HEX_NON_COMPETITIVE,
  PUBLIC_COLLECTION,
  RESERVED_STAT_CODES,
  derivedStat,
  parseDirtyKey,
  projKey,
  recomputeKey,
  sportKey
} from '../src/cp/club-stats-registry.js';
import {
  applyContribution,
  buildProjection,
  clubSportOf,
  changedStandingEnIds,
  changedStatsMatches,
  compNeedsMark,
  computeContribution,
  entryNeedsMark,
  excludeReason,
  stampNewer,
  tsMicros,
  type Sources
} from '../src/cp/club-stats.js';

const V = JSON.parse(readFileSync(new URL('./fixtures/club-stats-vectors.json', import.meta.url), 'utf8'));
const SINCE = Date.parse('2026-12-07T00:00:00+08:00');
const CID = 'cp_' + 'C'.repeat(20);
const DV = 'dv_' + 'D'.repeat(20);
const EN_A = 'en_' + 'A'.repeat(20);
const EN_B = 'en_' + 'B'.repeat(20);
const EN_X = 'en_' + 'X'.repeat(20);
const pl = (c: string) => 'pl_' + c.repeat(20);
const mt = (n: number) => 'mt_' + String(n).padStart(20, '0');
const ts = (ms: number) => Timestamp.fromMillis(ms);

function comp(over: Record<string, unknown> = {}) {
  return { name: '秋季盃', status: 'published', hidden: false, visibility: 'public', category: 'league', endedAt: null, deletingAt: null, firstMatchAt: ts(SINCE + 86400_000), ...over };
}
function match(n: number, home: string, away: string, hs: number, as: number, status = 'confirmed') {
  return { matchId: mt(n), status, home: { teamId: home }, away: { teamId: away }, score: { home: hs, away: as } };
}

/** 俱樂部甲報 EN_A：名單 甲1（uid u1）、甲2（uid u2）、甲3（沒帳號）。對手 EN_B、EN_X。 */
function baseSources(over: Partial<Sources> = {}): Sources {
  const ms = [
    match(1, EN_A, EN_B, 2, 0),                 // 勝、零封
    match(2, EN_X, EN_A, 1, 1),                 // 和（PK 也是和）
    match(3, EN_A, EN_X, 0, 3),                 // 負
    { ...match(4, EN_A, EN_B, 0, 0, 'walkover'), walkoverSide: 'away' }, // 棄權：不算個人登錄場次
    match(5, EN_B, EN_A, 0, 0, 'cancelled'),    // 取消：不算
    match(6, EN_A, EN_B, 0, 0, 'scheduled')     // 未賽
  ];
  return {
    comp: comp(),
    clubSport: 'football',
    entries: [{ enId: EN_A, dvId: DV, status: 'approved', teamId: 'tm_a' }],
    standings: [{
      divisionId: DV,
      rows: [
        { teamId: EN_A, rank: 1, played: 4, win: 2, draw: 1, loss: 1, goalsFor: 5, goalsAgainst: 4 },
        { teamId: EN_X, rank: 2, played: 2, win: 1, draw: 1, loss: 0, goalsFor: 4, goalsAgainst: 1 },
        { teamId: EN_B, rank: 3, played: 2, win: 0, draw: 0, loss: 2, goalsFor: 0, goalsAgainst: 4 }
      ]
    }],
    stats: {
      [DV]: {
        m: {
          [mt(1)]: { [pl('a')]: { g: 2, y: 1, r: 0, e: EN_A }, [pl('c')]: { g: 0, y: 1, r: 0, e: EN_A }, [pl('o')]: { g: 0, y: 1, r: 0, e: EN_B } },
          [mt(2)]: { [pl('b')]: { g: 1, y: 0, r: 1 }, [pl('x')]: { g: 1, y: 0, r: 0, e: EN_X } }
        }
      }
    },
    matchesByEn: { [EN_A]: ms },
    rosterByEn: { [EN_A]: [{ plId: pl('a'), uid: 'u1' }, { plId: pl('b'), uid: 'u2' }, { plId: pl('c'), uid: null }] },
    ...over
  };
}

describe('登錄表與共用向量', () => {
  it('登錄表與向量檔一致（代號、格式、範圍、六邊形、衍生）', () => {
    expect(CLUB_STAT_REGISTRY.map(d => ({ code: d.code, format: d.format, scope: [...d.scope], hex: d.hex, derived: d.derived })))
      .toEqual(V.registry);
    expect([...CLUB_SUM_CODES]).toEqual(V.clubSumCodes);
    expect([...MEMBER_CODES]).toEqual(V.memberCodes);
    expect([...HEX_DEFAULT]).toEqual(V.hexDefault);
    expect([...HEX_NON_COMPETITIVE]).toEqual(V.hexNonCompetitive);
    for (const code of [...HEX_DEFAULT, ...HEX_NON_COMPETITIVE]) expect(CLUB_STAT_REGISTRY.find(d => d.code === code)?.hex).toBe(true);
  });
  it('代號不重複、不占用第二批保留代號', () => {
    const codes = CLUB_STAT_REGISTRY.map(d => d.code);
    expect(new Set(codes).size).toBe(codes.length);
    for (const c of RESERVED_STAT_CODES) expect(codes).not.toContain(c);
  });
  it.each(V.derived as Array<{ code: string; scope: 'club' | 'member'; in: Record<string, number>; out: number | null }>)(
    '衍生值 $code $in → $out', v => {
      expect(derivedStat(v.code, v.in, v.scope)).toBe(v.out);
    });
  it('路徑與標記鍵', () => {
    expect(DIRTY_COLLECTION).toBe(V.paths.dirtyCollection);
    expect(PUBLIC_COLLECTION).toBe(V.paths.publicCollection);
    expect(MEMBERS_COLLECTION).toBe(V.paths.membersCollection);
    for (const k of V.paths.projKeys) {
      expect(projKey(k.teamId)).toBe(k.key);
      expect(parseDirtyKey(k.key)).toEqual({ kind: 'proj', teamId: k.teamId });
    }
    for (const k of V.paths.sportKeys) {
      expect(sportKey(k.teamId)).toBe(k.key);
      expect(parseDirtyKey(k.key)).toEqual({ kind: 'sport', teamId: k.teamId });
    }
    expect(parseDirtyKey('__sport')).toBeNull();
    for (const k of V.paths.recomputeKeys) {
      expect(recomputeKey(k.teamId, k.cid)).toBe(k.key);
      expect(parseDirtyKey(k.key)).toEqual({ kind: 'cid', teamId: k.teamId, cid: k.cid });
    }
    expect(parseDirtyKey('bad/key')).toBeNull();
    expect(parseDirtyKey('tm_a__cp_short')).toBeNull();
    expect(parseDirtyKey('__proj')).toBeNull();
  });
});

describe('整場不計（excludeReason）', () => {
  it.each([
    ['不存在', null, 'NO_COMP'],
    ['刪除中', comp({ deletingAt: ts(1) }), 'DELETING'],
    ['草稿', comp({ status: 'draft' }), 'NOT_LIVE'],
    ['取消', comp({ status: 'cancelled' }), 'NOT_LIVE'],
    ['下架', comp({ hidden: true }), 'HIDDEN'],
    ['內部期', comp({ visibility: 'internal' }), 'INTERNAL'],
    ['友誼賽', comp({ category: 'friendly' }), 'FRIENDLY'],
    ['上線前已結束', comp({ endedAt: ts(SINCE - 1) }), 'ENDED_BEFORE_SINCE']
  ])('%s', (_n, c, want) => {
    expect(excludeReason(c as never, SINCE)).toBe(want);
  });
  it('延期、盃賽、舊文件缺分類、上線後結束都計入', () => {
    expect(excludeReason(comp({ status: 'postponed' }), SINCE)).toBeNull();
    expect(excludeReason(comp({ category: 'cup' }), SINCE)).toBeNull();
    expect(excludeReason(comp({ category: undefined }), SINCE)).toBeNull();
    expect(excludeReason(comp({ endedAt: ts(SINCE) }), SINCE)).toBeNull();
  });
});

describe('只計相同運動（站長 12-23）', () => {
  const ZERO = Object.fromEntries(CLUB_SUM_CODES.map(c => [c, 0]));
  it('賽事沒有標籤＝足球：足球俱樂部照計，卡片不帶 sportTag', () => {
    const plain = computeContribution(baseSources(), SINCE)!;
    expect('sportTag' in plain.card).toBe(false);
    expect(computeContribution(baseSources({ comp: comp({ sportTag: 'football' }) }), SINCE)).toEqual(plain);
  });
  it('籃球賽對籃球俱樂部照計', () => {
    const c = computeContribution(baseSources({ comp: comp({ sportTag: 'basketball' }), clubSport: 'basketball' }), SINCE)!;
    expect(c.club).toMatchObject({ comps: 1, mp: 4 });
    expect(c.card.sportTag).toBeUndefined();
  });
  it.each([
    ['籃球俱樂部、足球賽', 'basketball', {}, 'football'],
    ['足球俱樂部、籃球賽', 'football', { sportTag: 'basketball' }, 'basketball'],
    ['沒填運動的俱樂部、足球賽', null, {}, 'football']
  ])('%s：賽事仍列出、數字全 0、沒有名次與成員', (_n, clubSport, over, tag) => {
    const c = computeContribution(baseSources({ comp: comp({ endedAt: ts(SINCE + 5), ...over }), clubSport }), SINCE)!;
    expect(c.club).toEqual(ZERO);
    expect(c.members).toEqual({});
    expect(c.card).toEqual({
      name: '秋季盃', st: 'ended', rank: null, champ: 0, mp: 0, w: 0, d: 0, l: 0, gf: 0, ga: 0,
      atMs: SINCE + 5, endedMs: SINCE + 5, sportTag: tag
    });
  });
  it('改成不同運動再改回來：正本回到原樣', () => {
    const yes = computeContribution(baseSources(), SINCE);
    const no = computeContribution(baseSources({ clubSport: 'tennis' }), SINCE);
    const a = applyContribution(null, CID, null, yes);
    const b = applyContribution(a.agg, CID, yes, no);
    expect(b.agg.members).toEqual({});
    const pub = buildProjection(b.agg, new Set(['u1'])).pub;
    expect(pub.club).toEqual(ZERO); // 沒有 best
    expect(pub.comps).toMatchObject([{ cid: CID, sportTag: 'football' }]);
    const c = applyContribution(b.agg, CID, no, yes);
    expect(c.agg.comps).toEqual(a.agg.comps);
    expect(c.agg.members).toEqual(a.agg.members);
  });
  it('俱樂部運動：去頭尾空白，空字串與型別不對當沒填', () => {
    expect([{ sportTag: ' football ' }, { sportTag: ' ' }, { sportTag: 1 }, {}, null].map(d => clubSportOf(d as never)))
      .toEqual(['football', null, null, null, null]);
  });
});

describe('computeContribution', () => {
  it('俱樂部層級：積分榜數字（含棄權）、零封只算 confirmed、進球含沒帳號球員', () => {
    const c = computeContribution(baseSources(), SINCE)!;
    expect(c.club).toEqual({ comps: 1, mp: 4, w: 2, d: 1, l: 1, gf: 5, ga: 4, cs: 1, champ: 0, g: 3, y: 2, r: 1 });
    expect(c.card).toMatchObject({ name: '秋季盃', st: 'active', rank: 1, champ: 0, mp: 4, w: 2, endedMs: null });
    expect(c.active).toBe(true);
    expect(c.incomplete).toBe(0);
  });
  it('成員：登錄場次只算 confirmed（棄權、取消、未賽都不算）；沒帳號的球員不進成員', () => {
    const c = computeContribution(baseSources(), SINCE)!;
    expect(Object.keys(c.members).sort()).toEqual(['u1', 'u2']);
    expect(c.members.u1).toEqual({ comps: 1, reg: 3, w: 1, d: 1, l: 1, cs: 1, champ: 0, g: 2, y: 1, r: 0 });
    expect(c.members.u2).toEqual({ comps: 1, reg: 3, w: 1, d: 1, l: 1, cs: 1, champ: 0, g: 1, y: 0, r: 1 });
  });
  it('冠軍：已結束、名次 1 恰好一隊、未待裁定才算；成員同列冠軍', () => {
    const ended = baseSources({ comp: comp({ endedAt: ts(SINCE + 5) }) });
    const c = computeContribution(ended, SINCE)!;
    expect(c.club.champ).toBe(1);
    expect(c.card).toMatchObject({ st: 'ended', champ: 1, endedMs: SINCE + 5 });
    expect(c.active).toBe(false);
    expect(c.members.u1.champ).toBe(1);
    const tie = baseSources({ comp: comp({ endedAt: ts(SINCE + 5) }) });
    (tie.standings[0].rows as Array<Record<string, unknown>>)[0].hasUnresolvedTie = true;
    expect(computeContribution(tie, SINCE)!.club.champ).toBe(0);
    const two = baseSources({ comp: comp({ endedAt: ts(SINCE + 5) }) });
    (two.standings[0].rows as Array<Record<string, unknown>>)[1].rank = 1;
    expect(computeContribution(two, SINCE)!.club.champ).toBe(0);
    // 沒結束：第 1 名也不算冠軍
    expect(computeContribution(baseSources(), SINCE)!.club.champ).toBe(0);
  });
  it('已核准但還沒開賽：計入參賽賽事，其他為 0', () => {
    const c = computeContribution(baseSources({ standings: [], stats: {}, matchesByEn: { [EN_A]: [] } }), SINCE)!;
    expect(c.club).toMatchObject({ comps: 1, mp: 0, g: 0 });
    expect(c.members.u1).toMatchObject({ comps: 1, reg: 0 });
    expect(c.card.rank).toBeNull();
  });
  it('名次：全組零場不採計，其他數字照舊', () => {
    const zero = (teamId: string, rank: number) =>
      ({ teamId, rank, played: 0, win: 0, draw: 0, loss: 0, goalsFor: 0, goalsAgainst: 0 });
    for (const tie of [true, false]) {
      const rows = [zero(EN_A, 1), zero(EN_X, 1), zero(EN_B, 1)].map(r => ({ ...r, hasUnresolvedTie: tie }));
      const c = computeContribution(baseSources({ standings: [{ divisionId: DV, rows }], stats: {}, matchesByEn: { [EN_A]: [] } }), SINCE)!;
      expect(c.card.rank).toBeNull();
      expect(c.club).toMatchObject({ comps: 1, mp: 0, w: 0, d: 0, l: 0 });
    }
  });
  it('名次：已有比賽但待裁定的隊不採計，場次與勝負保留；同俱樂部已分出名次的隊照採計', () => {
    const src = baseSources();
    const rows = src.standings[0].rows as Array<Record<string, unknown>>;
    rows[0].hasUnresolvedTie = true;
    rows[1].hasUnresolvedTie = true;
    const c = computeContribution(src, SINCE)!;
    expect(c.card.rank).toBeNull();
    expect(c.club).toMatchObject({ mp: 4, w: 2, d: 1, l: 1, gf: 5, ga: 4 });
    const two = computeContribution({ ...src, entries: [...src.entries, { enId: EN_B, dvId: DV, status: 'approved', teamId: 'tm_a' }] }, SINCE)!;
    expect(two.card.rank).toBe(3);
    expect(two.club.mp).toBe(6);
  });
  it('名次：已出賽且未待裁定照舊採計', () => {
    expect(computeContribution(baseSources(), SINCE)!.card.rank).toBe(1);
  });
  it('沒有核准報隊、待審、退賽 → null', () => {
    expect(computeContribution(baseSources({ entries: [] }), SINCE)).toBeNull();
    expect(computeContribution(baseSources({ entries: [{ enId: EN_A, dvId: DV, status: 'pending' }] }), SINCE)).toBeNull();
    expect(computeContribution(baseSources({ entries: [{ enId: EN_A, dvId: DV, status: 'withdrawn' }] }), SINCE)).toBeNull();
  });
  it('友誼賽整場不計（站長定案）', () => {
    expect(computeContribution(baseSources({ comp: comp({ category: 'friendly' }) }), SINCE)).toBeNull();
  });
  it('名單已刪的球員：俱樂部進球用射手榜 e 對隊，成員不再出現', () => {
    const s = baseSources();
    s.rosterByEn[EN_A] = s.rosterByEn[EN_A].filter(p => p.plId !== pl('a'));
    const c = computeContribution(s, SINCE)!;
    expect(c.club.g).toBe(3); // pl('a') 的 e == EN_A 仍算俱樂部
    expect(c.members.u1).toBeUndefined();
  });
  it('個資去識別（uid 清空）：成員拿掉，俱樂部數字不變', () => {
    const s = baseSources();
    s.rosterByEn[EN_A] = s.rosterByEn[EN_A].map(p => (p.uid === 'u2' ? { ...p, uid: null } : p));
    const c = computeContribution(s, SINCE)!;
    expect(c.members.u2).toBeUndefined();
    expect(c.club.g).toBe(3);
  });
  it('射手榜停更 → incomplete 1', () => {
    const s = baseSources();
    s.stats[DV] = { ...s.stats[DV], stalledAt: ts(1), stalledMt: mt(9) };
    expect(computeContribution(s, SINCE)!.incomplete).toBe(1);
  });
  it('同一俱樂部兩隊：數字相加，同一人參賽賽事仍算 1，名次取最佳', () => {
    const DV2 = 'dv_' + 'E'.repeat(20);
    const EN_A2 = 'en_' + 'Q'.repeat(20);
    const s = baseSources();
    s.entries.push({ enId: EN_A2, dvId: DV2, status: 'approved', teamId: 'tm_a' });
    s.standings.push({ divisionId: DV2, rows: [{ teamId: EN_A2, rank: 2, played: 1, win: 1, draw: 0, loss: 0, goalsFor: 1, goalsAgainst: 0 }] });
    s.matchesByEn[EN_A2] = [match(7, EN_A2, EN_B, 1, 0)];
    s.rosterByEn[EN_A2] = [{ plId: pl('q'), uid: 'u1' }];
    const c = computeContribution(s, SINCE)!;
    expect(c.club).toMatchObject({ comps: 1, mp: 5, w: 3, cs: 2 });
    expect(c.members.u1).toMatchObject({ comps: 1, reg: 4, cs: 2 }); // 成員零封兩隊相加（站長 12-07 六軸）
    expect(c.card.rank).toBe(1);
    expect(c.members.u1).toMatchObject({ comps: 1, reg: 4, w: 2 });
  });
  it('比分壞掉的 confirmed 場不計', () => {
    const s = baseSources();
    s.matchesByEn[EN_A] = [{ matchId: mt(1), status: 'confirmed', home: { teamId: EN_A }, away: { teamId: EN_B }, score: { home: 'x', away: 1 } }];
    expect(computeContribution(s, SINCE)!.members.u1.reg).toBe(0);
  });
});

describe('applyContribution（扣舊加新）', () => {
  const next = computeContribution(baseSources(), SINCE)!;
  it('第一次加入：version 1，成員數字＝貢獻', () => {
    const r = applyContribution(null, CID, null, next);
    expect(r.changed).toBe(true);
    expect(r.agg.version).toBe(1);
    expect(r.agg.members.u1).toEqual(next.members.u1);
    expect(r.agg.comps[CID].club).toEqual(next.club);
  });
  it('同一份 next 再套一次：差值 0、不 bump（冪等）', () => {
    const a1 = applyContribution(null, CID, null, next).agg;
    const r = applyContribution(a1, CID, next, next);
    expect(r.changed).toBe(false);
    expect(r.agg.version).toBe(1);
    expect(r.agg).toEqual(a1);
  });
  it('移出（next null）：扣回成員、拿掉賽事卡片、全 0 成員刪除', () => {
    const a1 = applyContribution(null, CID, null, next).agg;
    const r = applyContribution(a1, CID, next, null);
    expect(r.changed).toBe(true);
    expect(r.agg.version).toBe(2);
    expect(r.agg.comps).toEqual({});
    expect(r.agg.members).toEqual({});
  });
  it('第三期遷移：舊貢獻沒有 cs，重算只加這一場的 cs，不扣成負值（Opus 審 O3）', () => {
    const strip = (c: typeof next): typeof next => ({
      ...c,
      members: Object.fromEntries(Object.entries(c.members).map(([k, v]) => {
        const { cs: _cs, ...rest } = v as Record<string, number>;
        return [k, rest];
      })) as typeof c.members,
    });
    const oldNoCs = strip(next);
    const CID2 = 'cp_' + 'M'.repeat(20);
    let agg = applyContribution(null, CID, null, oldNoCs).agg;
    agg = applyContribution(agg, CID2, null, oldNoCs).agg;
    // 正本還是第一期形狀（成員 cs 為 0 或缺）
    expect(agg.members.u1.cs ?? 0).toBe(0);
    const r = applyContribution(agg, CID, oldNoCs, next);
    expect(r.changed).toBe(true);
    expect(r.negative).toBe(false);
    expect(r.agg.members.u1.cs).toBe(next.members.u1.cs);
    expect(r.agg.members.u1.reg).toBe(agg.members.u1.reg); // reg 不變，只補這場的 cs
    // 另一場（CID2）還沒重算：cs 只涵蓋已重算的賽事，所以部署後要全量回填
    expect(next.members.u1.cs).toBeGreaterThan(0);
  });

  it('兩場賽事：只扣這場，另一場留著', () => {
    const CID2 = 'cp_' + 'K'.repeat(20);
    let agg = applyContribution(null, CID, null, next).agg;
    agg = applyContribution(agg, CID2, null, next).agg;
    expect(agg.members.u1.reg).toBe(6);
    agg = applyContribution(agg, CID, next, null).agg;
    expect(agg.members.u1.reg).toBe(3);
    expect(Object.keys(agg.comps)).toEqual([CID2]);
  });
  it('負值（資料壞掉）夾到 0 並回報', () => {
    const r = applyContribution({ version: 3, comps: {}, members: {} }, CID, next, null);
    expect(r.negative).toBe(true);
    expect(r.agg.members).toEqual({});
  });
});

describe('buildProjection', () => {
  const next = computeContribution(baseSources({ comp: comp({ endedAt: ts(SINCE + 5) }) }), SINCE)!;
  const agg = applyContribution(null, CID, null, next).agg;
  it('公開那份不含任何 uid；成員那份只收目前成員', () => {
    const { pub, mem } = buildProjection(agg, new Set(['u1']));
    expect(JSON.stringify(pub)).not.toContain('u1');
    expect(JSON.stringify(pub)).not.toContain('u2');
    expect(Object.keys(mem.members)).toEqual(['u1']);
    expect(pub.club).toMatchObject({ comps: 1, champ: 1, best: 1 });
    expect(pub.comps).toEqual([{ cid: CID, name: '秋季盃', st: 'ended', rank: 1, champ: 1, mp: 4, w: 2, d: 1, l: 1, gf: 5, ga: 4, endedMs: SINCE + 5 }]);
    expect(pub.active).toEqual([]);
  });
  it('卡片新到舊、上限 20；進行中上限 10', () => {
    let a = agg;
    for (let i = 0; i < 25; i++) {
      const c = computeContribution(baseSources({ comp: comp({ name: `賽${i}`, firstMatchAt: ts(SINCE + i * 1000) }) }), SINCE)!;
      a = applyContribution(a, 'cp_' + String(i).padStart(20, '0'), null, c).agg;
    }
    const { pub } = buildProjection(a, new Set());
    expect(pub.comps).toHaveLength(20);
    expect(pub.comps[0].name).toBe('賽24');
    expect(pub.active).toHaveLength(10);
    expect(pub.club.comps).toBe(26);
  });
  it('沒有任何賽事：俱樂部數字全 0、沒有 best', () => {
    const { pub, mem } = buildProjection({ version: 2, comps: {}, members: {} }, new Set());
    expect(pub.club.comps).toBe(0);
    expect(pub.club.best).toBeUndefined();
    expect(mem.members).toEqual({});
  });
});

describe('寫入先後與時間戳', () => {
  it('stampNewer：version 優先，其次標記時間；相等不寫（重試冪等）', () => {
    expect(stampNewer({ version: 2, stamp: 1 }, null)).toBe(true);
    expect(stampNewer({ version: 2, stamp: 1 }, { version: 1, stamp: 9 })).toBe(true);
    expect(stampNewer({ version: 1, stamp: 9 }, { version: 2, stamp: 1 })).toBe(false);
    expect(stampNewer({ version: 2, stamp: 5 }, { version: 2, stamp: 4 })).toBe(true);
    expect(stampNewer({ version: 2, stamp: 4 }, { version: 2, stamp: 4 })).toBe(false);
  });
  it('tsMicros 分得出同一秒內的先後', () => {
    expect(tsMicros(new Timestamp(10, 1000))).toBe(10_000_001);
    expect(tsMicros(new Timestamp(10, 2000))).toBe(10_000_002);
    expect(tsMicros(null)).toBeNull();
    expect(tsMicros({ seconds: 'x' })).toBeNull();
  });
});

describe('輕觸發器 0 讀判斷', () => {
  it('積分榜：只回有變的列；版本、時間欄位變動不算', () => {
    const before = { version: 1, rows: [{ teamId: EN_A, played: 1, rank: 1 }, { teamId: EN_B, played: 1, rank: 2 }] };
    expect(changedStandingEnIds(before, { ...before, version: 2, updatedAt: 3 })).toEqual([]);
    expect(changedStandingEnIds(before, { rows: [{ teamId: EN_A, played: 2, rank: 1 }, { teamId: EN_B, played: 1, rank: 2 }] })).toEqual([EN_A]);
    expect(changedStandingEnIds(null, before)).toEqual([EN_A, EN_B]);
  });
  it('射手榜：回有變的場次與停更變化', () => {
    const b = { m: { [mt(1)]: { [pl('a')]: { g: 1, y: 0, r: 0 } } } };
    expect(changedStatsMatches(b, b)).toEqual({ mtIds: [], stallChanged: false });
    expect(changedStatsMatches(b, { m: {} })).toEqual({ mtIds: [mt(1)], stallChanged: false });
    expect(changedStatsMatches(b, { ...b, stalledAt: 1 })).toEqual({ mtIds: [], stallChanged: true });
  });
  it('報隊：進出 approved、名單人數、俱樂部改變才標記；待審之間的變動不標記', () => {
    expect(entryNeedsMark({ status: 'pending' }, { status: 'approved' })).toBe(true);
    expect(entryNeedsMark({ status: 'approved', rosterCount: 3 }, { status: 'approved', rosterCount: 4 })).toBe(true);
    expect(entryNeedsMark({ status: 'approved', rosterCount: 3, updatedAt: 1 }, { status: 'approved', rosterCount: 3, updatedAt: 2 })).toBe(false);
    expect(entryNeedsMark({ status: 'pending', rosterCount: 3 }, { status: 'pending', rosterCount: 4 })).toBe(false);
    expect(entryNeedsMark({ status: 'approved' }, null)).toBe(true);
  });
  it('賽事根：分類（友誼賽）、狀態、結束時間有變才標記；stateVersion、公告不標記', () => {
    const b = comp({ stateVersion: 1 });
    expect(compNeedsMark(b, { ...b, stateVersion: 2, notices: [] })).toBe(false);
    expect(compNeedsMark(b, { ...b, category: 'friendly' })).toBe(true);
    expect(compNeedsMark({ ...b, category: 'friendly' }, b)).toBe(true);
    expect(compNeedsMark(b, { ...b, endedAt: ts(SINCE + 1) })).toBe(true);
    expect(compNeedsMark(b, { ...b, firstMatchAt: ts((b.firstMatchAt as Timestamp).toMillis()) })).toBe(false);
    expect(compNeedsMark(b, null)).toBe(true);
    expect(compNeedsMark(b, { ...b, sportTag: 'basketball' })).toBe(true);
    // 沒有這個欄位就是足球：補上 football 不必重算
    expect(compNeedsMark(b, { ...b, sportTag: 'football' })).toBe(false);
  });
});
