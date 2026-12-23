/**
 * 俱樂部賽事數據（計畫書 v2.1 §3；顧問 §3.1365）模擬器整合測試：asia-main＋(default) 兩庫。
 * 觸發器不在模擬器跑：直接呼叫輕觸發器處理函式寫標記，再用 drain() 依序處理殘留標記（等同平台觸發工作者）。
 * 並行與晚提交用「閘門」包住 runTransaction 製造交錯；這類測試每個連跑 10 次。
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { FieldValue, Timestamp, type Firestore } from 'firebase-admin/firestore';
import { adminDb, clearDb } from '../test-rules/_harness.js';
import { ReadMeter, type CpDeps } from '../src/cp/context.js';
import {
  expandSportMarker,
  handleClubDirty,
  onCompWrittenForClubs,
  onEntryWrittenForClubs,
  onStandingWrittenForClubs,
  onStatsWrittenForClubs,
  projectClub,
  recomputePair,
  runClubStatsDaily
} from '../src/cp/club-stats-worker.js';
import { processCompetition } from '../src/cp/removal.js';
import { applyClubSportRecompute, clubSportSnapshot, planClubSportRecompute } from '../src/cp/club-sport-recompute.js';

const MAIN = '(default)';
const SINCE = Date.parse('2026-12-07T00:00:00+08:00');
const DAY = 86400_000;
const CID = 'cp_' + 'C'.repeat(20);
const DV = 'dv_' + 'D'.repeat(20);
const EN_A = 'en_' + 'A'.repeat(20);
const EN_B = 'en_' + 'B'.repeat(20);
const TEAM = 'tm_1777000000000_club';
const TEAM_B = 'tm_1777000000001_other';
const pl = (c: string) => 'pl_' + c.repeat(20);
const mt = (n: number) => 'mt_' + String(n).padStart(20, '0');
const REPEAT = 10;

function deps(over: Partial<CpDeps> = {}): CpDeps {
  return { db: adminDb(), mainDb: adminDb(MAIN), now: () => new Date(), ...over };
}

/** 用閘門包住某個庫的 runTransaction：第一次呼叫等 gate 打開才進交易；到了閘門先呼叫 reached。 */
function gated(db: Firestore, gate: Promise<void>, reached: () => void = () => {}): Firestore {
  let first = true;
  return new Proxy(db, {
    get(t, p) {
      if (p === 'runTransaction') {
        return async (fn: never) => {
          if (first) { first = false; reached(); await gate; }
          return t.runTransaction(fn);
        };
      }
      const v = (t as unknown as Record<string | symbol, unknown>)[p];
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    }
  }) as Firestore;
}

/**
 * Firestore 模擬器在兩筆交易互相衝突時，偶爾把落敗的一方回成 INVALID_ARGUMENT「Transaction is invalid or closed」
 * （正式環境是 ABORTED，SDK 自動重試；觸發器 retry:true 也會重送）。這種失敗沒有任何寫入，重送一次再判斷（同 host-switch.test.ts）。
 */
async function settleEmuQuirk<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (/Transaction is invalid or closed/.test(String((e as Error)?.message ?? ''))) return run();
    throw e;
  }
}

/** 數主庫交易內的寫入（set／update／delete），驗「0 寫」路徑。 */
function countingWrites(db: Firestore): { db: Firestore; writes: () => number } {
  let n = 0;
  const proxy = new Proxy(db, {
    get(t, p) {
      if (p === 'runTransaction') {
        return (fn: (tx: unknown) => unknown) => t.runTransaction(tx => fn(new Proxy(tx, {
          get(tt, q) {
            const v = (tt as unknown as Record<string | symbol, unknown>)[q];
            if (q === 'set' || q === 'update' || q === 'delete') n += 1;
            return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(tt) : v;
          }
        })));
      }
      const v = (t as unknown as Record<string | symbol, unknown>)[p];
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    }
  }) as Firestore;
  return { db: proxy, writes: () => n };
}

function openable(): { gate: Promise<void>; open: () => void } {
  let open!: () => void;
  const gate = new Promise<void>(r => { open = r; });
  return { gate, open };
}

const compRef = () => adminDb().doc(`competitions/${CID}`);

async function seed(opts: { category?: string; endedAt?: Timestamp | null; firstMatchMs?: number } = {}): Promise<void> {
  await clearDb();
  await clearDb(MAIN);
  const db = adminDb();
  const b = db.batch();
  b.set(compRef(), {
    name: '秋季盃', status: 'published', hidden: false, visibility: 'public', category: opts.category ?? 'league',
    endedAt: opts.endedAt ?? null, firstMatchAt: Timestamp.fromMillis(opts.firstMatchMs ?? Date.now() - DAY),
    lastMatchAt: Timestamp.fromMillis(Date.now() + 10 * DAY), stateVersion: 1
  });
  b.set(db.doc(`competitions/${CID}/entries/${EN_A}`), { dvId: DV, teamId: TEAM, status: 'approved', rosterCount: 3 });
  b.set(db.doc(`competitions/${CID}/entries/${EN_B}`), { dvId: DV, teamId: TEAM_B, status: 'approved', rosterCount: 1 });
  b.set(db.doc(`competitions/${CID}/standings/${DV}__group__A`), {
    divisionId: DV, stageId: 'group', groupId: 'A', version: 1, rows: [
      { teamId: EN_A, rank: 1, played: 1, win: 1, draw: 0, loss: 0, goalsFor: 2, goalsAgainst: 0 },
      { teamId: EN_B, rank: 2, played: 1, win: 0, draw: 0, loss: 1, goalsFor: 0, goalsAgainst: 2 }
    ]
  });
  b.set(db.doc(`competitions/${CID}/matches/${mt(1)}`), {
    divisionId: DV, status: 'confirmed', home: { teamId: EN_A }, away: { teamId: EN_B }, teamIds: [EN_A, EN_B], score: { home: 2, away: 0 }
  });
  b.set(db.doc(`competitions/${CID}/stats/${DV}`), { m: { [mt(1)]: { [pl('a')]: { g: 2, y: 1, r: 0, e: EN_A } } } });
  b.set(db.doc(`competitions/${CID}/rosterPrivate/${pl('a')}`), { enId: EN_A, dvId: DV, teamId: TEAM, uid: 'u1' });
  b.set(db.doc(`competitions/${CID}/rosterPrivate/${pl('b')}`), { enId: EN_A, dvId: DV, teamId: TEAM, uid: 'u2' });
  b.set(db.doc(`competitions/${CID}/rosterPrivate/${pl('c')}`), { enId: EN_A, dvId: DV, teamId: TEAM, uid: 'u3' });
  b.set(db.doc(`competitions/${CID}/roster/${pl('c')}`), { enId: EN_A, dvId: DV, displayName: '球員丙' });
  b.set(db.doc(`competitions/${CID}/rosterPrivate/${pl('z')}`), { enId: EN_B, dvId: DV, teamId: TEAM_B, uid: 'u9' });
  await b.commit();
  const m = adminDb(MAIN);
  const mb = m.batch();
  mb.set(m.doc(`teams/${TEAM}`), { name: '甲隊', members: 3, captainUid: 'cap', sportTag: 'football' });
  mb.set(m.doc(`teams/${TEAM_B}`), { name: '乙隊', members: 1, sportTag: 'football' });
  // R-ID-002：users 文件上的 uid 欄位可以不等於文件 id；比對一律用文件 id
  mb.set(m.doc('users/u1'), { uid: 'line_other_value', teamIds: [TEAM] });
  mb.set(m.doc('users/u2'), { teamId: TEAM });
  mb.set(m.doc('users/u3'), { teamIds: [TEAM] });
  mb.set(m.doc('users/u9'), { teamIds: [TEAM_B] });
  await mb.commit();
}

/** 依序處理全部殘留標記（等同平台觸發工作者），直到沒有標記。 */
async function drain(d: CpDeps = deps(), max = 40): Promise<string[]> {
  const log: string[] = [];
  for (let i = 0; i < max; i++) {
    const snap = await adminDb().collection('cpClubDirty').get();
    if (snap.empty) return log;
    for (const doc of snap.docs) log.push(`${/__(proj|sport)$/.exec(doc.id)?.[1] ?? 'cid'}:${await handleClubDirty(d, doc.id, doc.data(), SINCE)}`);
  }
  throw new Error('標記處理不完');
}

async function markEntryApproved(): Promise<void> {
  await onEntryWrittenForClubs(deps(), CID, { status: 'pending', teamId: TEAM }, { status: 'approved', teamId: TEAM });
}
async function pub(teamId = TEAM) {
  const s = await adminDb(MAIN).doc(`clubCompStats/${teamId}`).get();
  return s.exists ? s.data()! : null;
}
async function mem(teamId = TEAM) {
  const s = await adminDb(MAIN).doc(`clubCompMembers/${teamId}`).get();
  return s.exists ? (s.data()!.members as Record<string, Record<string, number>>) : null;
}

afterAll(async () => { await clearDb(); await clearDb(MAIN); });

describe('俱樂部賽事數據：重算與投影', () => {
  beforeEach(async () => { await seed(); });

  it('報隊核准 → 重算 → 投影：公開那份只有俱樂部數字、成員那份是帳號→數字', async () => {
    await markEntryApproved();
    await drain();
    const p = await pub();
    expect(p?.club).toMatchObject({ comps: 1, mp: 1, w: 1, gf: 2, ga: 0, cs: 1, g: 2, y: 1, best: 1 });
    expect(p?.comps).toHaveLength(1);
    expect(p?.active).toEqual([{ cid: CID, name: '秋季盃' }]);
    expect(p?.memberCountAtProj).toBe(3);
    expect(JSON.stringify(p)).not.toMatch(/u1|u2|u3/);
    const ms = await mem();
    expect(Object.keys(ms!).sort()).toEqual(['u1', 'u2', 'u3']);
    expect(ms!.u1).toMatchObject({ comps: 1, reg: 1, w: 1, g: 2, y: 1 });
    // 另一個俱樂部不受影響（只標記了甲）
    expect(await pub(TEAM_B)).toBeNull();
    // 標記都處理完
    expect((await adminDb().collection('cpClubDirty').get()).size).toBe(0);
  });

  it('R-ID-002：users.uid 欄位 ≠ 文件 id 的成員，仍以文件 id 對到數字', async () => {
    await markEntryApproved();
    await drain();
    expect((await mem())!.u1.g).toBe(2);
    expect((await mem())!.line_other_value).toBeUndefined();
  });

  it('同一份來源再重算：差值 0、不 bump version、不寫投影標記', async () => {
    await markEntryApproved();
    await drain();
    const v1 = (await adminDb().doc(`cpClubAgg/${TEAM}`).get()).get('version');
    await markEntryApproved();
    const log = await drain();
    expect(log).toEqual(['cid:unchanged']);
    expect((await adminDb().doc(`cpClubAgg/${TEAM}`).get()).get('version')).toBe(v1);
  });

  it('正本已提交、投影前當機：留下的投影標記下一輪補上投影', async () => {
    await markEntryApproved();
    const marker = await adminDb().doc(`cpClubDirty/${TEAM}__${CID}`).get();
    expect(await recomputePair(deps(), TEAM, CID, marker.get('dirtyAt'), SINCE)).toBe('changed');
    // 模擬當機：投影沒跑
    expect(await pub()).toBeNull();
    expect((await adminDb().doc(`cpClubDirty/${TEAM}__proj`).get()).exists).toBe(true);
    await drain();
    expect((await pub())?.club.g).toBe(2);
  });

  it('沒有正本也沒有投影的俱樂部成員異動（最常見）：回 none、主庫 0 寫', async () => {
    await adminDb().doc(`cpClubDirty/${TEAM}__proj`).set({ kind: 'proj', teamId: TEAM, dirtyAt: FieldValue.serverTimestamp() });
    const main = countingWrites(adminDb(MAIN));
    expect(await drain(deps({ mainDb: main.db }))).toEqual(['proj:none']);
    expect(main.writes()).toBe(0);
    expect(await pub()).toBeNull();
    expect(await mem()).toBeNull();
  });

  it('刪除事件 0 讀 0 寫', async () => {
    const meter = new ReadMeter();
    expect(await handleClubDirty(deps({ meter }), `${TEAM}__${CID}`, null, SINCE)).toBe('deleted-event');
    expect(meter.reads).toBe(0);
  });

  it('成績更正（重置回未賽、射手榜刪掉）：數字扣回', async () => {
    await markEntryApproved();
    await drain();
    const before = (await adminDb().doc(`competitions/${CID}/standings/${DV}__group__A`).get()).data()!;
    const after = { ...before, rows: [
      { teamId: EN_A, rank: 1, played: 0, win: 0, draw: 0, loss: 0, goalsFor: 0, goalsAgainst: 0 },
      { teamId: EN_B, rank: 1, played: 0, win: 0, draw: 0, loss: 0, goalsFor: 0, goalsAgainst: 0 }
    ] };
    await adminDb().doc(`competitions/${CID}/standings/${DV}__group__A`).set(after);
    await adminDb().doc(`competitions/${CID}/matches/${mt(1)}`).update({ status: 'scheduled', score: { home: 0, away: 0 } });
    const statsBefore = (await adminDb().doc(`competitions/${CID}/stats/${DV}`).get()).data()!;
    await adminDb().doc(`competitions/${CID}/stats/${DV}`).set({ m: {} });
    await onStandingWrittenForClubs(deps(), CID, before, after);
    await onStatsWrittenForClubs(deps(), CID, DV, statsBefore, { m: {} });
    await drain();
    expect((await pub())?.club).toMatchObject({ comps: 1, mp: 0, w: 0, g: 0 });
    expect((await mem())!.u1).toMatchObject({ reg: 0, g: 0 });
    // 乙隊也被標記（同一場的另一隊）
    expect((await pub(TEAM_B))?.club.comps).toBe(1);
  });

  it('退賽（報隊 approved → withdrawn）：整場移出', async () => {
    await markEntryApproved();
    await drain();
    await adminDb().doc(`competitions/${CID}/entries/${EN_A}`).update({ status: 'withdrawn', rosterCount: 0 });
    await onEntryWrittenForClubs(deps(), CID, { status: 'approved', teamId: TEAM, rosterCount: 3 }, { status: 'withdrawn', teamId: TEAM, rosterCount: 0 });
    await drain();
    expect((await pub())?.club.comps).toBe(0);
    expect(await mem()).toEqual({});
    expect((await adminDb().doc(`cpClubContrib/${TEAM}__${CID}`).get()).exists).toBe(false);
  });

  it('賽事取消、下架、刪除：整場移出', async () => {
    for (const change of [{ status: 'cancelled' }, { hidden: true }]) {
      await seed();
      await markEntryApproved();
      await drain();
      const before = (await compRef().get()).data()!;
      await compRef().update(change);
      await onCompWrittenForClubs(deps(), CID, before, { ...before, ...change });
      await drain();
      expect((await pub())?.club.comps).toBe(0);
    }
    await seed();
    await markEntryApproved();
    await drain();
    const before = (await compRef().get()).data()!;
    await adminDb().recursiveDelete(compRef());
    await onCompWrittenForClubs(deps(), CID, before, null);
    await drain();
    expect((await pub())?.club.comps).toBe(0);
  });

  it('上線前已結束的賽事：之後有變動也不算', async () => {
    await seed({ endedAt: Timestamp.fromMillis(SINCE - DAY) });
    await markEntryApproved();
    await drain();
    expect(await pub()).toBeNull();
    expect((await adminDb().doc(`cpClubAgg/${TEAM}`).get()).exists).toBe(false);
  });
});

describe('友誼賽分類變更（顧問 §3.1365 第 4 點，兩個方向）', () => {
  it('友誼賽改成聯賽：整場重新計入', async () => {
    await seed({ category: 'friendly' });
    await markEntryApproved();
    await drain();
    expect(await pub()).toBeNull();
    const before = (await compRef().get()).data()!;
    await compRef().update({ category: 'league' });
    await onCompWrittenForClubs(deps(), CID, before, { ...before, category: 'league' });
    await drain();
    expect((await pub())?.club).toMatchObject({ comps: 1, w: 1, g: 2 });
    expect((await mem())!.u1).toMatchObject({ reg: 1, g: 2 });
    expect((await pub(TEAM_B))?.club).toMatchObject({ comps: 1, l: 1 });
  });

  it('整場不計的賽事：重算只讀標記與賽事根，不讀報隊／積分榜／射手榜／場次／名單', async () => {
    await seed({ category: 'friendly' });
    await markEntryApproved();
    const m = await adminDb().doc(`cpClubDirty/${TEAM}__${CID}`).get();
    const meter = new ReadMeter();
    expect(await recomputePair(deps({ meter }), TEAM, CID, m.get('dirtyAt'), SINCE)).toBe('unchanged');
    // 交易外：標記 1＋賽事根 1；交易內：標記、貢獻、正本各 1
    expect(meter.reads).toBe(5);
  });

  it('聯賽改成友誼賽：整場移出', async () => {
    await seed({ category: 'league' });
    await markEntryApproved();
    await drain();
    expect((await pub())?.club.comps).toBe(1);
    const before = (await compRef().get()).data()!;
    await compRef().update({ category: 'friendly' });
    await onCompWrittenForClubs(deps(), CID, before, { ...before, category: 'friendly' });
    await drain();
    expect((await pub())?.club).toMatchObject({ comps: 0, w: 0, g: 0 });
    expect(await mem()).toEqual({});
  });
});

describe('成員異動、刪帳號、俱樂部刪除（投影只收目前成員）', () => {
  beforeEach(async () => { await seed(); await markEntryApproved(); await drain(); });

  // 主 codebase（成員異動、刪帳號）寫的投影標記：同格式盲寫
  const projMark = (teamId = TEAM) =>
    adminDb().doc(`cpClubDirty/${teamId}__proj`).set({ kind: 'proj', teamId, dirtyAt: FieldValue.serverTimestamp() });

  it('離隊：投影拿掉，正本保留；回來後不必重算就恢復', async () => {
    await adminDb(MAIN).doc('users/u2').update({ teamId: null });
    await adminDb(MAIN).doc(`teams/${TEAM}`).update({ members: 2 });
    await projMark();
    await drain();
    expect(Object.keys((await mem())!).sort()).toEqual(['u1', 'u3']);
    expect((await adminDb().doc(`cpClubAgg/${TEAM}`).get()).get('members.u2')).toBeTruthy();
    await adminDb(MAIN).doc('users/u2').update({ teamIds: [TEAM] });
    await projMark();
    await drain();
    expect(Object.keys((await mem())!).sort()).toEqual(['u1', 'u2', 'u3']);
  });

  it('刪帳號：users 文件不存在 → 投影立刻拿掉（幹部欄位也救不回）', async () => {
    await adminDb(MAIN).doc(`teams/${TEAM}`).update({ captainUid: 'u1' });
    await adminDb(MAIN).doc('users/u1').delete();
    await projMark();
    await drain();
    expect(Object.keys((await mem())!).sort()).toEqual(['u2', 'u3']);
  });

  it('俱樂部刪除：公開那份變墓碑（只剩戳記、沒有數字）、成員那份刪掉；對帳不再每天重寫', async () => {
    await adminDb(MAIN).doc(`teams/${TEAM}`).delete();
    await projMark();
    await drain();
    const p = await pub();
    expect(p).toMatchObject({ deleted: true, version: 1 });
    expect(Object.keys(p!).sort()).toEqual(['deleted', 'stamp', 'updatedAt', 'version']);
    expect(await mem()).toBeNull();
    // 再來一輪：同版本墓碑只推進戳記
    const stamp0 = p!.stamp as number;
    await projMark();
    expect(await drain()).toEqual(['proj:stamp-only']);
    const p2 = await pub();
    expect(p2).toMatchObject({ deleted: true, version: 1 });
    expect(p2!.stamp as number).toBeGreaterThan(stamp0);
    expect(Object.keys(p2!).sort()).toEqual(['deleted', 'stamp', 'updatedAt', 'version']);
    expect(await mem()).toBeNull();
    const r = await runClubStatsDaily(deps(), false);
    expect(r.clubStatsMemberCountDrift).toBe(0);
    expect(r.clubStatsVersionLag).toBe(0);
  });

  it('個資移除去識別（沒有進球也沒有牌的球員）：必寫標記，正本與投影都扣掉', async () => {
    // 首場已過 → 名單階段已關 → deidentify；u3 在射手榜沒有任何數字，四個來源都不會變
    const res = await processCompetition(deps(), 'u3', CID, { pseudo: 'pseudo_x', ccKey: 'cc_x', dryRun: false });
    expect(res.counts.rosterDeidentify).toBe(1);
    expect((await adminDb().doc(`competitions/${CID}/entries/${EN_A}`).get()).get('rosterCount')).toBe(3);
    expect((await adminDb().doc(`cpClubDirty/${TEAM}__${CID}`).get()).exists).toBe(true);
    await drain();
    expect((await mem())!.u3).toBeUndefined();
    expect((await adminDb().doc(`cpClubAgg/${TEAM}`).get()).get('members.u3')).toBeUndefined();
  });

  it('個資移除 dryRun 不寫標記', async () => {
    await processCompetition(deps(), 'u3', CID, { pseudo: 'p', ccKey: 'c', dryRun: true });
    expect((await adminDb().collection('cpClubDirty').get()).size).toBe(0);
  });
});

describe(`並行與晚提交（各連跑 ${REPEAT} 次）`, () => {
  it('兩輪並行、舊 next 晚提交 → 因 dirtyAt 不符而放棄，最後是最新來源', async () => {
    for (let i = 0; i < REPEAT; i++) {
      await seed();
      await markEntryApproved();
      const m1 = await adminDb().doc(`cpClubDirty/${TEAM}__${CID}`).get();
      const { gate, open } = openable();
      // 第 1 輪：讀到舊來源（g 2）後卡在交易前
      const slow = recomputePair(deps({ db: gated(adminDb(), gate) }), TEAM, CID, m1.get('dirtyAt'), SINCE);
      await new Promise(r => setTimeout(r, 300));
      // 來源變了：進球改 5，輕觸發器重寫標記；第 2 輪用新標記先提交
      await adminDb().doc(`competitions/${CID}/stats/${DV}`).set({ m: { [mt(1)]: { [pl('a')]: { g: 5, y: 1, r: 0, e: EN_A } } } });
      await markEntryApproved();
      const m2 = await adminDb().doc(`cpClubDirty/${TEAM}__${CID}`).get();
      expect(await recomputePair(deps(), TEAM, CID, m2.get('dirtyAt'), SINCE)).toBe('changed');
      open();
      expect(await slow).toBe('superseded');
      await drain();
      expect((await mem())!.u1.g).toBe(5);
      expect((await pub())?.club.g).toBe(5);
    }
  });

  it('同一輪事件重送、亂序：結果相同（冪等）', async () => {
    for (let i = 0; i < REPEAT; i++) {
      await seed();
      await markEntryApproved();
      const m1 = await adminDb().doc(`cpClubDirty/${TEAM}__${CID}`).get();
      const run = () => settleEmuQuirk(() => recomputePair(deps(), TEAM, CID, m1.get('dirtyAt'), SINCE));
      const [a, b] = await Promise.all([run(), run()]);
      expect([a, b].sort()).toEqual(['changed', 'superseded']);
      await drain();
      expect((await adminDb().doc(`cpClubAgg/${TEAM}`).get()).get('version')).toBe(1);
      expect((await mem())!.u1.g).toBe(2);
    }
  }, 240_000); // 模擬器同文件兩筆交易互搶鎖，單輪約 4 秒；全套負載下 10 輪曾超過預設 60 秒

  it('投影：舊一輪（成員判斷較舊）晚提交 → 因戳記較小而不寫', async () => {
    for (let i = 0; i < REPEAT; i++) {
      await seed();
      await markEntryApproved();
      await drain();
      // 第 1 輪：先讀到 u2 還在，卡在主庫交易前
      await adminDb().doc(`cpClubDirty/${TEAM}__proj`).set({ kind: 'proj', teamId: TEAM, dirtyAt: Timestamp.fromMillis(Date.now()) });
      const p1 = await adminDb().doc(`cpClubDirty/${TEAM}__proj`).get();
      const { gate, open } = openable();
      const slow = projectClub(deps({ mainDb: gated(adminDb(MAIN), gate) }), TEAM, p1.get('dirtyAt'));
      await new Promise(r => setTimeout(r, 300));
      // u2 離隊 → 新標記 → 第 2 輪先提交
      await adminDb(MAIN).doc('users/u2').update({ teamId: null });
      await adminDb().doc(`cpClubDirty/${TEAM}__proj`).set({ kind: 'proj', teamId: TEAM, dirtyAt: Timestamp.fromMillis(Date.now() + 1) });
      const p2 = await adminDb().doc(`cpClubDirty/${TEAM}__proj`).get();
      expect(await projectClub(deps(), TEAM, p2.get('dirtyAt'))).toBe('written');
      open();
      expect(await slow).toBe('stale');
      expect(Object.keys((await mem())!).sort()).toEqual(['u1', 'u3']);
      // 同一輪重試：戳記相同不寫
      expect(await projectClub(deps(), TEAM, p2.get('dirtyAt'))).toBe('stale');
    }
  });
});

describe(`投影刪除分支的晚提交（Opus 審 F1；各連跑 ${REPEAT} 次）`, () => {
  it('俱樂部刪除後，刪除前讀到成員的舊一輪晚提交 → 被墓碑戳記擋下，不會把數字與 uid 寫回', async () => {
    for (let i = 0; i < REPEAT; i++) {
      await seed();
      await markEntryApproved();
      await drain();
      await adminDb().doc(`cpClubDirty/${TEAM}__proj`).set({ kind: 'proj', teamId: TEAM, dirtyAt: Timestamp.fromMillis(Date.now()) });
      const p1 = await adminDb().doc(`cpClubDirty/${TEAM}__proj`).get();
      const { gate, open } = openable();
      const slow = projectClub(deps({ mainDb: gated(adminDb(MAIN), gate) }), TEAM, p1.get('dirtyAt'));
      await new Promise(r => setTimeout(r, 300));
      await adminDb(MAIN).doc(`teams/${TEAM}`).delete();
      await adminDb().doc(`cpClubDirty/${TEAM}__proj`).set({ kind: 'proj', teamId: TEAM, dirtyAt: Timestamp.fromMillis(Date.now() + 1) });
      const p2 = await adminDb().doc(`cpClubDirty/${TEAM}__proj`).get();
      expect(await projectClub(deps(), TEAM, p2.get('dirtyAt'))).toBe('deleted');
      open();
      expect(await slow).toBe('stale');
      expect(await pub()).toMatchObject({ deleted: true });
      expect((await pub())!.club).toBeUndefined();
      expect(await mem()).toBeNull();
    }
  });

  it('還沒有正本時的一輪（agg＝null）晚提交 → 不會刪掉後來寫好的投影', async () => {
    for (let i = 0; i < REPEAT; i++) {
      await seed();
      await adminDb().doc(`cpClubDirty/${TEAM}__proj`).set({ kind: 'proj', teamId: TEAM, dirtyAt: Timestamp.fromMillis(Date.now() - 1000) });
      const p0 = await adminDb().doc(`cpClubDirty/${TEAM}__proj`).get();
      const { gate, open } = openable();
      const slow = projectClub(deps({ mainDb: gated(adminDb(MAIN), gate) }), TEAM, p0.get('dirtyAt'));
      await new Promise(r => setTimeout(r, 300));
      // 第一次重算提交正本 v1，同交易重寫投影標記；下一輪寫好投影
      await markEntryApproved();
      await drain();
      expect((await pub())?.club.g).toBe(2);
      open();
      expect(await slow).toBe('stale');
      expect((await pub())?.club.g).toBe(2);
      expect((await mem())!.u1.g).toBe(2);
    }
  });
});

describe('每日對帳（cpDaily）', () => {
  beforeEach(async () => { await seed(); await markEntryApproved(); await drain(); });

  it('殘留標記（超過 10 分鐘）重寫 dirtyAt；dryRun 只計數', async () => {
    await adminDb().doc(`cpClubDirty/${TEAM}__${CID}`).set({ kind: 'cid', teamId: TEAM, cid: CID, dirtyAt: Timestamp.fromMillis(Date.now() - 3600_000) });
    const dry = await runClubStatsDaily(deps(), true);
    expect(dry.clubStatsStaleMarkers).toBe(1);
    const old = (await adminDb().doc(`cpClubDirty/${TEAM}__${CID}`).get()).get('dirtyAt') as Timestamp;
    expect(old.toMillis()).toBeLessThan(Date.now() - 600_000);
    const real = await runClubStatsDaily(deps(), false);
    expect(real.clubStatsStaleMarkers).toBe(1);
    const fresh = (await adminDb().doc(`cpClubDirty/${TEAM}__${CID}`).get()).get('dirtyAt') as Timestamp;
    expect(fresh.toMillis()).toBeGreaterThan(Date.now() - 600_000);
  });

  it('主庫版本落後、成員人數不同 → 寫投影標記', async () => {
    await adminDb(MAIN).doc(`clubCompStats/${TEAM}`).update({ version: 0 });
    await adminDb(MAIN).doc(`teams/${TEAM_B}`).update({ members: 5 });
    await adminDb().doc(`cpClubAgg/${TEAM_B}`).set({ teamId: TEAM_B, version: 1, comps: {}, members: {}, updatedAt: new Date() });
    await adminDb(MAIN).doc(`clubCompStats/${TEAM_B}`).set({ version: 1, stamp: 1, memberCountAtProj: 1 });
    const r = await runClubStatsDaily(deps(), false);
    expect(r.clubStatsVersionLag).toBe(1);
    expect(r.clubStatsMemberCountDrift).toBe(1);
    expect((await adminDb().doc(`cpClubDirty/${TEAM}__proj`).get()).exists).toBe(true);
    expect((await adminDb().doc(`cpClubDirty/${TEAM_B}__proj`).get()).exists).toBe(true);
    await drain();
    expect((await pub())?.version).toBe(1);
  });
});

describe('只計相同運動（站長 12-23）', () => {
  beforeEach(() => seed());
  const pub = async () => (await adminDb(MAIN).doc(`clubCompStats/${TEAM}`).get()).data()!;
  const mem = async () => (await adminDb(MAIN).doc(`clubCompMembers/${TEAM}`).get()).data()!;
  const sportRef = () => adminDb().doc(`cpClubDirty/${TEAM}__sport`);
  const setSport = async (sportTag: string | null) => {
    await adminDb(MAIN).doc(`teams/${TEAM}`).update({ sportTag: sportTag ?? FieldValue.delete() });
    await sportRef().set({ kind: 'sport', teamId: TEAM, dirtyAt: FieldValue.serverTimestamp() });
  };

  it('俱樂部改運動 → 數字歸零、賽事仍列出；改回來數字恢復', async () => {
    await markEntryApproved();
    await drain();
    const before = await pub();
    const beforeMem = await mem();
    expect(before.club).toMatchObject({ comps: 1, mp: 1, w: 1 });
    await setSport('basketball');
    await drain();
    const off = await pub();
    expect(off.club).toMatchObject({ comps: 0, mp: 0, w: 0, g: 0 });
    expect(off.club).not.toHaveProperty('best');
    expect(off.comps).toMatchObject([{ cid: CID, sportTag: 'football', rank: null, mp: 0 }]);
    expect((await mem()).members).toEqual({});
    await setSport('football');
    await drain();
    expect((await pub()).club).toEqual(before.club);
    expect((await pub()).comps).toEqual(before.comps);
    expect((await mem()).members).toEqual(beforeMem.members);
  });

  it('俱樂部沒填運動：任何賽事都不計，賽事仍列出', async () => {
    await adminDb(MAIN).doc(`teams/${TEAM}`).update({ sportTag: FieldValue.delete() });
    await markEntryApproved();
    await drain();
    expect((await pub()).club.comps).toBe(0);
    expect((await pub()).comps).toHaveLength(1);
  });

  it('賽事改標籤 → 重算；運動不同時只多讀俱樂部，不讀積分榜、射手榜、場次、名單', async () => {
    await markEntryApproved();
    await drain();
    const b = (await compRef().get()).data()!;
    await compRef().update({ sportTag: 'tennis' });
    expect(await onCompWrittenForClubs(deps(), CID, b, { ...b, sportTag: 'tennis' })).toBe(2);
    const ref = adminDb().doc(`cpClubDirty/${TEAM}__${CID}`);
    const meter = new ReadMeter();
    expect(await recomputePair(deps({ meter }), TEAM, CID, (await ref.get()).get('dirtyAt'), SINCE)).toBe('changed');
    // 標記 1、賽事 1、報隊 1、俱樂部 1；交易內標記、貢獻、正本 3
    expect(meter.reads).toBe(7);
    await drain();
    expect((await pub()).comps).toMatchObject([{ cid: CID, sportTag: 'tennis' }]);
  });

  it('賽事很多：分頁接續補標記，每場剛好一次；別的俱樂部不動', async () => {
    const b = adminDb().batch();
    const cids = Array.from({ length: 5 }, (_, i) => `cp_${String(i).padStart(20, '0')}`);
    for (const cid of cids) b.set(adminDb().doc(`cpClubContrib/${TEAM}__${cid}`), { teamId: TEAM, cid });
    b.set(adminDb().doc(`cpClubContrib/${TEAM_B}__${cids[0]}`), { teamId: TEAM_B, cid: cids[0] });
    await b.commit();
    await setSport('basketball');
    const run = async () => expandSportMarker(deps(), TEAM, (await sportRef().get()).get('dirtyAt'), 2);
    expect([await run(), await run(), await run()]).toEqual(['more', 'more', 'done']);
    expect((await sportRef().get()).exists).toBe(false);
    const keys = (await adminDb().collection('cpClubDirty').get()).docs.map(d => d.id).sort();
    expect(keys).toEqual(cids.map(c => `${TEAM}__${c}`));
  });

  it('展開到一半又改運動：舊的那輪放棄，新標記從頭開始', async () => {
    const b = adminDb().batch();
    for (let i = 0; i < 3; i++) b.set(adminDb().doc(`cpClubContrib/${TEAM}__cp_${String(i).padStart(20, '0')}`), { teamId: TEAM, cid: `cp_${String(i).padStart(20, '0')}` });
    await b.commit();
    await setSport('basketball');
    const first = (await sportRef().get()).get('dirtyAt');
    expect(await expandSportMarker(deps(), TEAM, first, 2)).toBe('more');
    expect(await expandSportMarker(deps(), TEAM, first, 2)).toBe('superseded');
    await setSport('tennis');
    expect((await sportRef().get()).get('after')).toBeUndefined();
    expect(await expandSportMarker(deps(), TEAM, (await sportRef().get()).get('dirtyAt'), 5)).toBe('done');
  });

  it('第一次計入時剛好改運動：展開輪查不到這場，重算輪提交後自己補（連跑 10 次）', async () => {
    for (let i = 0; i < REPEAT; i++) {
      await seed();
      await markEntryApproved();
      const ref = adminDb().doc(`cpClubDirty/${TEAM}__${CID}`);
      const g = openable();
      const at = openable();
      const slow = recomputePair(deps({ db: gated(adminDb(), g.gate, at.open) }), TEAM, CID, (await ref.get()).get('dirtyAt'), SINCE);
      await at.gate; // 慢的那輪已讀完足球、停在交易前
      await setSport('basketball');
      expect(await expandSportMarker(deps(), TEAM, (await sportRef().get()).get('dirtyAt'))).toBe('done');
      g.open();
      expect(await slow).toBe('changed');
      expect((await adminDb().doc(`cpClubContrib/${TEAM}__${CID}`).get()).get('club').comps).toBe(1);
      await drain();
      expect((await pub()).club.comps).toBe(0);
    }
  });

  it('展開輪查完、推進前又改運動：不刪也不推進新標記', async () => {
    await setSport('basketball');
    const g = openable();
    const at = openable();
    const slow = expandSportMarker(deps({ db: gated(adminDb(), g.gate, at.open) }), TEAM, (await sportRef().get()).get('dirtyAt'));
    await at.gate;
    await setSport('tennis');
    const latest = (await sportRef().get()).get('dirtyAt');
    g.open();
    expect(await slow).toBe('superseded');
    expect((await sportRef().get()).get('dirtyAt').isEqual(latest)).toBe(true);
  });

  it('一次性重算：俱樂部分頁掃完；沒掃完不准套用；all 每場都補', async () => {
    await markEntryApproved();
    await onEntryWrittenForClubs(deps(), CID, { status: 'pending', teamId: TEAM_B }, { status: 'approved', teamId: TEAM_B });
    await drain();
    expect(await planClubSportRecompute(deps(), { page: 1 })).toMatchObject({ clubs: 2, affectedComps: 0, scanMore: false });
    const cut = await planClubSportRecompute(deps(), { page: 1, pageMax: 1, all: true });
    expect(cut).toMatchObject({ clubs: 1, scanMore: true });
    await expect(applyClubSportRecompute(deps(), cut, 1)).rejects.toThrow('SCAN_INCOMPLETE');
    expect((await planClubSportRecompute(deps(), { all: true })).affectedComps).toBe(2);
    // 俱樂部、賽事已刪：平常略過，all 仍要補
    await adminDb(MAIN).doc(`teams/${TEAM_B}`).delete();
    await compRef().delete();
    expect(await planClubSportRecompute(deps())).toMatchObject({ affectedComps: 0, skippedClubs: 1, skippedComps: 1 });
    expect((await planClubSportRecompute(deps(), { all: true })).affectedComps).toBe(2);
  });

  it('一次性重算：只算不寫；數字不符就停；套用後再算為 0；輸出與備份沒有 uid', async () => {
    await markEntryApproved();
    await onEntryWrittenForClubs(deps(), CID, { status: 'pending', teamId: TEAM_B }, { status: 'approved', teamId: TEAM_B });
    await drain();
    // 模擬規則上線前算好的資料：俱樂部其實沒填運動，數字卻還在
    await adminDb(MAIN).doc(`teams/${TEAM}`).update({ sportTag: FieldValue.delete() });
    const plan = await planClubSportRecompute(deps());
    expect(plan).toMatchObject({
      clubs: 2, comps: 2, affectedComps: 1, affectedClubs: 1, zeroedClubs: 1, noSportClubs: 1,
      skippedClubs: 0, skippedComps: 0, scanMore: false
    });
    expect((await adminDb().collection('cpClubDirty').get()).size).toBe(0);
    const snap = await clubSportSnapshot(deps(), plan.pairs);
    expect(snap).toHaveLength(1);
    expect(snap[0].club).toMatchObject({ comps: 1 });
    expect(JSON.stringify(snap)).not.toMatch(/"u1"|members|uids/);
    await expect(applyClubSportRecompute(deps(), plan, 2)).rejects.toThrow('CONFIRM_COUNT_MISMATCH');
    expect(await applyClubSportRecompute(deps(), plan, 1, 0)).toEqual({ marked: 0, left: 1 });
    expect(await applyClubSportRecompute(deps(), plan, 1)).toEqual({ marked: 1, left: 0 });
    await drain();
    expect((await pub()).club.comps).toBe(0);
    expect((await planClubSportRecompute(deps())).affectedComps).toBe(0);
  });
});
