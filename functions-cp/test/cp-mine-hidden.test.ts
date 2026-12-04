/**
 * 第 6 項設計書 §2.5 單元 1～5：下架／恢復把 hidden 布林同步到 cpMine 索引（不需模擬器，用假 db）。
 *  1. prepareMine 依 comp.hidden 寫 hidden（true／false／缺值→false），整份覆寫後旗標不遺失。
 *  2. patchMineHolders：三種來源去重、每 50 筆一批、NOT_FOUND 算 skipped、其他錯誤算 failed 且不中斷、只 update 不 set。
 *  3. syncMineIndex 改走共用函式後與舊版（原樣抄在下面）結果相同。
 *  4. moderate 下架／恢復以正確值扇出；扇出拋錯仍回成功並記 log（不含 uid）；收斂檢查只重扇一次。
 *  5. 回傳多 mineSync、原欄位不變；稽核一筆、stateVersion 只 +1。
 *  6. deleteCompetition 鎖定後、recursiveDelete 前以同一份收尾名單扇出 hidden:true；扇出失敗不影響刪除；不復活已刪索引。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions/v2';
import type { Caller, CpDeps, GateResult } from '../src/cp/context.js';
import { MINE_PATCH_BATCH, collectMineHolders, patchMineHolders, prepareMine } from '../src/cp/mine.js';
import { moderate } from '../src/cp/moderate.js';
import { deleteCompetition, syncDeleteHidden, syncMineIndex } from '../src/cp/host.js';

// ── 假 db ─────────────────────────────────────────────────────────────
type Data = Record<string, unknown>;
type Op = { op: 'update' | 'set' | 'create' | 'delete'; path: string; data?: Data; inTx: boolean };

function snapOf(path: string, data: Data | undefined) {
  return {
    id: path.split('/').pop()!,
    exists: data !== undefined,
    get: (f: string) => data?.[f],
    data: () => (data ? { ...data } : undefined)
  };
}

class FakeDb {
  docs = new Map<string, Data>();
  ops: Op[] = [];
  /** 指定路徑的 update 丟出的錯誤（模擬非 NOT_FOUND 的失敗） */
  failUpdate = new Map<string, unknown>();
  /** 指定集合的查詢丟錯 */
  failQuery = new Set<string>();
  /** 交易外 update 前呼叫（模擬並行的反向操作） */
  beforeUpdate: ((path: string) => void) | null = null;
  inflight = 0;
  maxInflight = 0;
  private seq = 0;

  seed(path: string, data: Data) { this.docs.set(path, { ...data }); }

  doc(path: string) {
    const db = this;
    return {
      path,
      id: path.split('/').pop()!,
      async get() { return snapOf(path, db.docs.get(path)); },
      async update(patch: Data) {
        db.inflight++;
        db.maxInflight = Math.max(db.maxInflight, db.inflight);
        try {
          await new Promise(r => setTimeout(r, 0));
          db.beforeUpdate?.(path);
          db.ops.push({ op: 'update', path, data: patch, inTx: false });
          if (db.failUpdate.has(path)) throw db.failUpdate.get(path);
          const cur = db.docs.get(path);
          if (!cur) throw Object.assign(new Error('5 NOT_FOUND: no entity to update'), { code: 5 });
          db.docs.set(path, { ...cur, ...patch });
        } finally {
          db.inflight--;
        }
      },
      async set(data: Data) { db.ops.push({ op: 'set', path, data, inTx: false }); db.docs.set(path, { ...data }); },
      async create(data: Data) { db.ops.push({ op: 'create', path, data, inTx: false }); db.docs.set(path, { ...data }); }
    };
  }

  collection(path: string) {
    const db = this;
    const list = async () => {
      if (db.failQuery.has(path)) throw Object.assign(new Error('UNAVAILABLE'), { code: 14 });
      const docs = [...db.docs.entries()]
        .filter(([p]) => p.startsWith(`${path}/`) && !p.slice(path.length + 1).includes('/'))
        .map(([p, d]) => ({ ...snapOf(p, d), ref: db.doc(p) }));
      return { docs, size: docs.length, empty: docs.length === 0 };
    };
    return {
      doc: () => db.doc(`${path}/auto${++db.seq}`),
      select: () => ({ get: list }),
      get: list
    };
  }

  async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
    const db = this;
    const pending: Array<() => void> = [];
    const tx = {
      get: async (ref: { get: () => Promise<unknown> }) => ref.get(),
      update: (ref: { path: string }, data: Data) => {
        pending.push(() => {
          db.ops.push({ op: 'update', path: ref.path, data, inTx: true });
          db.docs.set(ref.path, { ...(db.docs.get(ref.path) ?? {}), ...data });
        });
      },
      set: (ref: { path: string }, data: Data) => {
        pending.push(() => { db.ops.push({ op: 'set', path: ref.path, data, inTx: true }); db.docs.set(ref.path, { ...data }); });
      },
      create: (ref: { path: string }, data: Data) => {
        pending.push(() => { db.ops.push({ op: 'create', path: ref.path, data, inTx: true }); db.docs.set(ref.path, { ...data }); });
      },
      delete: (ref: { path: string }) => {
        pending.push(() => { db.ops.push({ op: 'delete', path: ref.path, inTx: true }); db.docs.delete(ref.path); });
      }
    };
    const out = await fn(tx);
    pending.forEach(p => p());
    return out;
  }
}

const CID = 'cp_' + 'a'.repeat(20);
const ADMIN: Caller = { uid: 'adminUidX', role: 'admin' };
const GATE: GateResult = { isPublic: true, privileged: true, bannedWords: [], ageNoLimitSkip: false };
const depsOf = (db: FakeDb) => ({ db, mainDb: db, now: () => new Date(Date.UTC(2027, 0, 1)) }) as unknown as CpDeps;
const minePath = (u: string) => `cpMine/${u}/items/${CID}`;
const mineDoc = (roles: string[], over: Data = {}) => ({ cid: CID, name: '測試盃', roles, host: roles.includes('host'), entryIds: [], plIds: [], ...over });

/** 種一場賽事：staff host＋scorer、球員 2（其中一位同時是報隊者）、報隊者 1、名單裡沒有 cpMine 的 1 位。 */
function seedComp(db: FakeDb, over: Data = {}) {
  db.seed(`competitions/${CID}`, {
    name: '測試盃', hidden: false, stateVersion: 3, lastMatchAt: Timestamp.fromMillis(Date.UTC(2027, 1, 1)), ...over
  });
  db.seed(`competitions/${CID}/staff/uHost`, { roles: ['host'] });
  db.seed(`competitions/${CID}/staff/uScorer`, { roles: ['scorer'] });
  db.seed(`competitions/${CID}/rosterPrivate/pl1`, { uid: 'uPlayer' });
  db.seed(`competitions/${CID}/rosterPrivate/pl2`, { uid: 'uRep' });
  db.seed(`competitions/${CID}/rosterPrivate/pl3`, { uid: 'uNoIndex' });
  db.seed(`competitions/${CID}/entryPrivate/en1`, { registeredByUid: 'uRep' });
  db.seed(minePath('uHost'), mineDoc(['host']));
  db.seed(minePath('uScorer'), mineDoc(['scorer']));
  db.seed(minePath('uPlayer'), mineDoc(['player']));
  db.seed(minePath('uRep'), mineDoc(['rep', 'player']));
}
const HOLDERS_WITH_INDEX = ['uHost', 'uScorer', 'uPlayer', 'uRep'];

afterEach(() => { vi.restoreAllMocks(); });

// ── 1. prepareMine ────────────────────────────────────────────────────
describe('prepareMine：整份覆寫時帶 hidden 布林', () => {
  const comp = { name: '測試盃', firstMatchAt: Timestamp.fromMillis(0), category: 'cup' };
  async function written(db: FakeDb, c: Data, existing?: Data) {
    if (existing) db.seed(minePath('u1'), existing);
    await db.runTransaction(async tx => {
      const write = await prepareMine(depsOf(db), tx as never, 'u1', CID, c as never, { addPlayer: 'pl_x' });
      write();
    });
    return db.docs.get(minePath('u1'))!;
  }
  it.each([
    ['true', true, true],
    ['false', false, false],
    ['缺值', undefined, false],
    ['非布林（字串 "true"）', 'true', false],
    ['非布林（1）', 1, false]
  ] as const)('comp.hidden %s → %s', async (_n, hidden, expected) => {
    const db = new FakeDb();
    const d = await written(db, hidden === undefined ? comp : { ...comp, hidden });
    expect(d.hidden).toBe(expected);
  });
  it('舊索引已有 hidden:true：交易內根文件仍是下架 → 重寫後不遺失；根文件已恢復 → 寫回 false', async () => {
    const db1 = new FakeDb();
    expect((await written(db1, { ...comp, hidden: true }, mineDoc(['rep'], { hidden: true }))).hidden).toBe(true);
    const db2 = new FakeDb();
    expect((await written(db2, { ...comp, hidden: false }, mineDoc(['rep'], { hidden: true }))).hidden).toBe(false);
  });
  it('只多 hidden 一個欄位，不寫下架原因、時間', async () => {
    const db = new FakeDb();
    const d = await written(db, { ...comp, hidden: true, hiddenReason: '冒用俱樂部名稱', hiddenAt: Timestamp.fromMillis(1) });
    expect(Object.keys(d).sort()).toEqual(
      ['category', 'cid', 'entryIds', 'firstMatchAt', 'hidden', 'host', 'name', 'plIds', 'roles', 'updatedAt'].sort());
  });
  it('角色全空時照舊刪文件（不因 hidden 留下空索引）', async () => {
    const db = new FakeDb();
    db.seed(minePath('u1'), mineDoc(['player'], { plIds: ['pl_x'], hidden: true }));
    await db.runTransaction(async tx => {
      (await prepareMine(depsOf(db), tx as never, 'u1', CID, { ...comp, hidden: true } as never, { removePlayer: 'pl_x' }))();
    });
    expect(db.docs.has(minePath('u1'))).toBe(false);
  });
});

// ── 2. collectMineHolders／patchMineHolders ──────────────────────────
describe('patchMineHolders：只 update、分批、錯誤分類', () => {
  it('三種來源去重；空字串與缺 uid 略過', async () => {
    const db = new FakeDb();
    seedComp(db);
    db.seed(`competitions/${CID}/rosterPrivate/pl4`, { uid: '' });
    db.seed(`competitions/${CID}/rosterPrivate/pl5`, {});
    db.seed(`competitions/${CID}/entryPrivate/en2`, { registeredByUid: 'uHost' });
    const list = await collectMineHolders(depsOf(db), CID);
    expect(list.sort()).toEqual(['uHost', 'uNoIndex', 'uPlayer', 'uRep', 'uScorer']);
  });
  it('有索引的 update、沒有索引的算 skipped 且不建文件；從不呼叫 set／create', async () => {
    const db = new FakeDb();
    seedComp(db);
    const r = await patchMineHolders(depsOf(db), CID, { hidden: true });
    expect(r).toEqual({ targets: 5, updated: 4, skipped: 1, failed: 0 });
    for (const u of HOLDERS_WITH_INDEX) expect(db.docs.get(minePath(u))!.hidden).toBe(true);
    expect(db.docs.has(minePath('uNoIndex'))).toBe(false);
    expect(db.ops.every(o => o.op === 'update')).toBe(true);
    expect(db.ops.every(o => JSON.stringify(o.data) === '{"hidden":true}')).toBe(true);
  });
  it(`每 ${MINE_PATCH_BATCH} 筆一批（同時進行不超過一批）`, async () => {
    expect(MINE_PATCH_BATCH).toBe(50);
    const db = new FakeDb();
    for (let i = 0; i < 120; i++) {
      db.seed(`competitions/${CID}/rosterPrivate/pl${i}`, { uid: `u${i}` });
      db.seed(minePath(`u${i}`), mineDoc(['player']));
    }
    const r = await patchMineHolders(depsOf(db), CID, { hidden: true });
    expect(r).toEqual({ targets: 120, updated: 120, skipped: 0, failed: 0 });
    expect(db.maxInflight).toBe(50);
  });
  it('其他錯誤算 failed、不中斷其餘（含後面批次）', async () => {
    const db = new FakeDb();
    for (let i = 0; i < 60; i++) {
      db.seed(`competitions/${CID}/rosterPrivate/pl${i}`, { uid: `u${i}` });
      db.seed(minePath(`u${i}`), mineDoc(['player']));
    }
    db.failUpdate.set(minePath('u0'), Object.assign(new Error('UNAVAILABLE'), { code: 14 }));
    db.failUpdate.set(minePath('u1'), new Error('沒有 code'));
    db.failUpdate.set(minePath('u2'), Object.assign(new Error('not found'), { code: 'not-found' }));
    const r = await patchMineHolders(depsOf(db), CID, { hidden: true });
    expect(r).toEqual({ targets: 60, updated: 57, skipped: 1, failed: 2 });
    expect(db.docs.get(minePath('u59'))!.hidden).toBe(true);
  });
  it('收集持有者的讀取錯誤照拋（與原 syncMineIndex 相同）', async () => {
    const db = new FakeDb();
    seedComp(db);
    db.failQuery.add(`competitions/${CID}/entryPrivate`);
    await expect(patchMineHolders(depsOf(db), CID, { hidden: true })).rejects.toThrow('UNAVAILABLE');
    expect(db.ops).toHaveLength(0);
  });
});

// ── 3. syncMineIndex 行為不變 ───────────────────────────────────────
/** 改版前 host.ts syncMineIndex 原樣（只把 readQuery 換成直接 get，讀取結果相同）。 */
async function legacySyncMineIndex(deps: CpDeps, cid: string, fields: { name: string; firstMatchAt: Timestamp; category: string }) {
  const uids = new Set<string>();
  const hs = await deps.db.collection(`competitions/${cid}/staff`).select().get();
  hs.docs.forEach(d => uids.add(d.id));
  const rp = await deps.db.collection(`competitions/${cid}/rosterPrivate`).select('uid').get();
  rp.docs.forEach(d => { const u = d.get('uid'); if (typeof u === 'string' && u) uids.add(u); });
  const ep = await deps.db.collection(`competitions/${cid}/entryPrivate`).select('registeredByUid').get();
  ep.docs.forEach(d => { const u = d.get('registeredByUid'); if (typeof u === 'string' && u) uids.add(u); });
  const list = [...uids];
  for (let i = 0; i < list.length; i += 50) {
    await Promise.all(list.slice(i, i + 50).map(u =>
      deps.db.doc(`cpMine/${u}/items/${cid}`).update({
        name: fields.name, firstMatchAt: fields.firstMatchAt, category: fields.category
      }).catch(() => undefined)));
  }
}

describe('syncMineIndex 改走共用函式：與舊版結果相同', () => {
  const fields = { name: '改名後盃', firstMatchAt: Timestamp.fromMillis(Date.UTC(2027, 2, 1)), category: 'friendly' };
  function build() {
    const db = new FakeDb();
    seedComp(db);
    for (let i = 0; i < 70; i++) {
      db.seed(`competitions/${CID}/rosterPrivate/x${i}`, { uid: `ux${i}` });
      if (i % 3) db.seed(minePath(`ux${i}`), mineDoc(['player']));
    }
    db.failUpdate.set(minePath('ux1'), Object.assign(new Error('UNAVAILABLE'), { code: 14 }));
    return db;
  }
  it('寫入的文件、寫入的路徑與內容、不拋錯，三者都相同', async () => {
    const a = build();
    const b = build();
    await expect(legacySyncMineIndex(depsOf(a), CID, fields)).resolves.toBeUndefined();
    await expect(syncMineIndex(depsOf(b), CID, fields)).resolves.toBeUndefined();
    expect([...b.docs.entries()].sort()).toEqual([...a.docs.entries()].sort());
    const norm = (ops: Op[]) => ops.map(o => `${o.op} ${o.path} ${JSON.stringify(o.data)}`).sort();
    expect(norm(b.ops)).toEqual(norm(a.ops));
    expect(b.ops.every(o => o.op === 'update')).toBe(true);
    expect(b.maxInflight).toBe(a.maxInflight);
  });
});

// ── 4／5. moderate 扇出 ────────────────────────────────────────────
describe('moderate：下架／恢復後扇出 hidden 到 cpMine', () => {
  const hideInput = { action: 'moderate', cid: CID, hidden: true, reason: '冒用俱樂部名稱' };
  const restoreInput = { action: 'moderate', cid: CID, hidden: false };
  const rootOps = (db: FakeDb) => db.ops.filter(o => o.path === `competitions/${CID}`);
  const audits = (db: FakeDb) => db.ops.filter(o => o.op === 'create' && o.path.startsWith(`competitions/${CID}/audits/`));
  const mineOps = (db: FakeDb) => db.ops.filter(o => o.path.startsWith('cpMine/'));

  it('下架：回傳原欄位＋mineSync；有索引的都 hidden:true、沒索引的不建；根文件 1 寫、稽核 1 筆、stateVersion 只 +1', async () => {
    const db = new FakeDb();
    seedComp(db);
    const warn = vi.spyOn(logger, 'warn');
    const out = await moderate(depsOf(db), ADMIN, GATE, hideInput);
    expect(out).toEqual({ cid: CID, hidden: true, mineSync: { targets: 5, failed: 0 } });
    for (const u of HOLDERS_WITH_INDEX) expect(db.docs.get(minePath(u))!.hidden).toBe(true);
    expect(db.docs.has(minePath('uNoIndex'))).toBe(false);
    expect(mineOps(db).every(o => o.op === 'update' && !o.inTx && JSON.stringify(o.data) === '{"hidden":true}')).toBe(true);
    // cpMine 不寫原因與時間
    expect(JSON.stringify(mineOps(db))).not.toContain('冒用');
    const r = rootOps(db);
    expect(r).toHaveLength(1);
    expect(r[0].inTx).toBe(true);
    expect(r[0].data!.stateVersion).toEqual(FieldValue.increment(1));
    expect(audits(db)).toHaveLength(1);
    expect(audits(db)[0].data!.action).toBe('moderateHide');
    expect(warn).not.toHaveBeenCalled();
  });

  it('恢復：以 false 扇出', async () => {
    const db = new FakeDb();
    seedComp(db, { hidden: true, hiddenReason: '冒用俱樂部名稱' });
    for (const u of HOLDERS_WITH_INDEX) db.docs.set(minePath(u), { ...db.docs.get(minePath(u))!, hidden: true });
    const out = await moderate(depsOf(db), ADMIN, GATE, restoreInput);
    expect(out).toEqual({ cid: CID, hidden: false, mineSync: { targets: 5, failed: 0 } });
    for (const u of HOLDERS_WITH_INDEX) expect(db.docs.get(minePath(u))!.hidden).toBe(false);
    expect(audits(db).map(a => a.data!.action)).toEqual(['moderateRestore']);
  });

  it('個別寫入失敗：仍回成功、記 warn（只有 cid 與數量，不含 uid）', async () => {
    const db = new FakeDb();
    seedComp(db);
    db.failUpdate.set(minePath('uScorer'), Object.assign(new Error('UNAVAILABLE uScorer'), { code: 14 }));
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const out = await moderate(depsOf(db), ADMIN, GATE, hideInput);
    expect(out).toEqual({ cid: CID, hidden: true, mineSync: { targets: 5, failed: 1 } });
    expect(db.docs.get(`competitions/${CID}`)!.hidden).toBe(true);
    expect(warn).toHaveBeenCalledWith('cp moderate mine sync', { cid: CID, targets: 5, failed: 1 });
    const logged = JSON.stringify(warn.mock.calls);
    for (const u of [...HOLDERS_WITH_INDEX, 'uNoIndex', ADMIN.uid]) expect(logged).not.toContain(u);
  });

  it('收集持有者拋錯：仍回成功（根文件已改）、記 warn 不含 uid', async () => {
    const db = new FakeDb();
    seedComp(db);
    db.failQuery.add(`competitions/${CID}/staff`);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const out = await moderate(depsOf(db), ADMIN, GATE, hideInput);
    expect(out).toEqual({ cid: CID, hidden: true, mineSync: { targets: 0, failed: 1 } });
    expect(db.docs.get(`competitions/${CID}`)!.hidden).toBe(true);
    expect(mineOps(db)).toHaveLength(0);
    // 只記一筆（Opus 審 P3-4）
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('cp moderate mine sync', { cid: CID, targets: 0, failed: 1, error: 'Error' });
    const logged = JSON.stringify(warn.mock.calls);
    for (const u of [...HOLDERS_WITH_INDEX, 'uNoIndex', ADMIN.uid]) expect(logged).not.toContain(u);
  });

  it('收斂檢查：扇出期間根文件被反向改 → 照根文件現值重扇一次', async () => {
    const db = new FakeDb();
    seedComp(db);
    let flipped = false;
    db.beforeUpdate = () => {
      if (flipped) return;
      flipped = true;
      // 另一位管理員的恢復已完成（根文件回到 false）
      db.docs.set(`competitions/${CID}`, { ...db.docs.get(`competitions/${CID}`)!, hidden: false });
    };
    const out = await moderate(depsOf(db), ADMIN, GATE, hideInput);
    expect(out).toEqual({ cid: CID, hidden: true, mineSync: { targets: 5, failed: 0 } });
    expect(mineOps(db)).toHaveLength(10);
    expect(mineOps(db).slice(5).every(o => JSON.stringify(o.data) === '{"hidden":false}')).toBe(true);
    for (const u of HOLDERS_WITH_INDEX) expect(db.docs.get(minePath(u))!.hidden).toBe(false);
  });

  it('收斂檢查最多重扇一次：根文件一直被翻也不會無限重扇', async () => {
    const db = new FakeDb();
    seedComp(db);
    let pass = 0;
    db.beforeUpdate = path => {
      if (path !== minePath('uHost')) return;
      pass++;
      const cur = db.docs.get(`competitions/${CID}`)!;
      db.docs.set(`competitions/${CID}`, { ...cur, hidden: !(cur.hidden === true) });
    };
    await moderate(depsOf(db), ADMIN, GATE, hideInput);
    expect(pass).toBe(2);
    expect(mineOps(db)).toHaveLength(10);
  });

  it('扇出期間根文件被改兩次、最後回到本次值：不重扇（重扇與否、重扇值都只看根文件現值；Opus 審 P3-1）', async () => {
    const db = new FakeDb();
    seedComp(db);
    let n = 0;
    db.beforeUpdate = () => {
      n++;
      const cur = db.docs.get(`competitions/${CID}`)!;
      // 第 1 筆：另一位管理員恢復；第 2 筆：又被下架 → 最後值等於本次的 hide
      if (n === 1 || n === 2) db.docs.set(`competitions/${CID}`, { ...cur, hidden: n === 2 });
    };
    const out = await moderate(depsOf(db), ADMIN, GATE, hideInput);
    expect(out.mineSync).toEqual({ targets: 5, failed: 0 });
    expect(mineOps(db)).toHaveLength(5);
    for (const u of HOLDERS_WITH_INDEX) expect(db.docs.get(minePath(u))!.hidden).toBe(true);
  });

  it('重扇值取收斂讀取當下的根文件值（恢復請求遇到並行下架 → 重扇 true）', async () => {
    const db = new FakeDb();
    seedComp(db, { hidden: true, hiddenReason: '冒用俱樂部名稱' });
    let flipped = false;
    db.beforeUpdate = () => {
      if (flipped) return;
      flipped = true;
      db.docs.set(`competitions/${CID}`, { ...db.docs.get(`competitions/${CID}`)!, hidden: true });
    };
    const out = await moderate(depsOf(db), ADMIN, GATE, restoreInput);
    expect(out).toEqual({ cid: CID, hidden: false, mineSync: { targets: 5, failed: 0 } });
    expect(mineOps(db).slice(0, 5).every(o => JSON.stringify(o.data) === '{"hidden":false}')).toBe(true);
    expect(mineOps(db).slice(5).every(o => JSON.stringify(o.data) === '{"hidden":true}')).toBe(true);
    for (const u of HOLDERS_WITH_INDEX) expect(db.docs.get(minePath(u))!.hidden).toBe(true);
  });

  it('根文件沒被改：不重扇（只一輪）', async () => {
    const db = new FakeDb();
    seedComp(db);
    await moderate(depsOf(db), ADMIN, GATE, hideInput);
    expect(mineOps(db)).toHaveLength(5);
  });

  it('同狀態 NO_CHANGE（甲案）與刪除中 COMPETITION_DELETING：不寫根文件、不寫稽核、不扇出', async () => {
    const db = new FakeDb();
    seedComp(db, { hidden: true });
    await expect(moderate(depsOf(db), ADMIN, GATE, hideInput)).rejects.toMatchObject({ reason: 'NO_CHANGE' });
    const db2 = new FakeDb();
    seedComp(db2, { deletingAt: Timestamp.fromMillis(1) });
    await expect(moderate(depsOf(db2), ADMIN, GATE, hideInput)).rejects.toMatchObject({ reason: 'COMPETITION_DELETING' });
    for (const d of [db, db2]) expect(d.ops).toHaveLength(0);
  });

  it('非管理員：NOT_ADMIN，不讀不寫', async () => {
    const db = new FakeDb();
    seedComp(db);
    await expect(moderate(depsOf(db), { uid: 'uHost', role: null }, GATE, hideInput)).rejects.toMatchObject({ reason: 'NOT_ADMIN' });
    expect(db.ops).toHaveLength(0);
  });
});

// ── 6. 刪除鎖定時扇出 hidden（第 6 項乙，顧問 §3.1049；設計 design-delete-fanout.md）────────────
/** 刪除流程需要的假 db 能力：doc.set（merge＋arrayUnion）、doc.delete、batch、recursiveDelete、查詢次數。 */
class DeleteFakeDb extends FakeDb {
  queries: string[] = [];
  failRecursive = false;
  /** recursiveDelete 開始時的 cpMine 快照（驗證「鎖定後、刪除前」每位持有者已帶 hidden） */
  mineAtRecursive: Map<string, Data> | null = null;

  override doc(path: string) {
    const db = this;
    const base = super.doc(path);
    return {
      ...base,
      async set(data: Data, opt?: { merge?: boolean }) {
        db.ops.push({ op: 'set', path, data, inTx: false });
        const cur: Data = opt?.merge ? { ...(db.docs.get(path) ?? {}) } : {};
        for (const [k, v] of Object.entries(data)) {
          const els = (v as { constructor?: { name?: string } } | null)?.constructor?.name === 'ArrayUnionTransform'
            ? (v as unknown as { elements: unknown[] }).elements : null;
          cur[k] = els ? [...new Set([...(Array.isArray(cur[k]) ? cur[k] as unknown[] : []), ...els])] : v;
        }
        db.docs.set(path, cur);
      },
      async delete() { db.ops.push({ op: 'delete', path, inTx: false }); db.docs.delete(path); }
    };
  }

  override collection(path: string) {
    const db = this;
    const base = super.collection(path);
    const counted = async () => { db.queries.push(path); return base.get(); };
    return { ...base, select: () => ({ get: counted }), get: counted };
  }

  batch() {
    const db = this;
    const q: string[] = [];
    return {
      delete(ref: { path: string }) { q.push(ref.path); return this; },
      async commit() { for (const p of q) { db.ops.push({ op: 'delete', path: p, inTx: false }); db.docs.delete(p); } }
    };
  }

  async recursiveDelete(ref: { path: string }) {
    this.mineAtRecursive = new Map([...this.docs.entries()].filter(([p]) => p.startsWith('cpMine/')).map(([p, d]) => [p, { ...d }]));
    this.ops.push({ op: 'delete', path: `recursiveDelete:${ref.path}`, inTx: false });
    if (this.failRecursive) throw new Error('boom');
    for (const p of [...this.docs.keys()]) if (p === ref.path || p.startsWith(`${ref.path}/`)) this.docs.delete(p);
  }
}

describe('deleteCompetition：鎖定後扇出 hidden 到 cpMine', () => {
  const delInput = { action: 'delete', cid: CID };
  /** 俱樂部主辦＋管理員：避開個人主辦配額與開賽檢查，專測扇出 */
  function seedDel(db: DeleteFakeDb, over: Data = {}) {
    seedComp(db, { hostType: 'club', hostTeamId: 'club_a', visibility: 'public', ...over });
  }
  const mineOps = (db: FakeDb) => db.ops.filter(o => o.path.startsWith('cpMine/'));
  const ALL_HOLDERS = ['uHost', 'uNoIndex', 'uPlayer', 'uRep', 'uScorer'];

  it('recursiveDelete 前每位有索引的持有者都 hidden:true；沒索引的不建；刪完 cpMine 全清；回傳不變', async () => {
    const db = new DeleteFakeDb();
    seedDel(db);
    const warn = vi.spyOn(logger, 'warn');
    const out = await deleteCompetition(depsOf(db), ADMIN, GATE, delInput);
    expect(out).toEqual({ cid: CID, deleted: true });
    for (const u of HOLDERS_WITH_INDEX) expect(db.mineAtRecursive!.get(minePath(u))!.hidden).toBe(true);
    expect(db.mineAtRecursive!.has(minePath('uNoIndex'))).toBe(false);
    // 扇出只用 update（交易外）、只寫 hidden；cpMine 從不 set／create
    const upd = mineOps(db).filter(o => o.op === 'update');
    expect(upd).toHaveLength(5);
    expect(upd.every(o => !o.inTx && JSON.stringify(o.data) === '{"hidden":true}')).toBe(true);
    expect(mineOps(db).some(o => o.op === 'set' || o.op === 'create')).toBe(false);
    // 收尾照舊清掉（不被扇出復活）
    expect([...db.docs.keys()].filter(p => p.startsWith('cpMine/'))).toEqual([]);
    expect(db.docs.has(`cpDeleteCleanup/${CID}`)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('順序：鎖定（交易內）→ 收尾文件 → 扇出 → recursiveDelete → 收尾刪 cpMine', async () => {
    const db = new DeleteFakeDb();
    seedDel(db);
    await deleteCompetition(depsOf(db), ADMIN, GATE, delInput);
    const idx = (pred: (o: Op) => boolean) => db.ops.findIndex(pred);
    const lock = idx(o => o.inTx && o.op === 'update' && o.path === `competitions/${CID}`);
    const cleanup = idx(o => o.op === 'set' && o.path === `cpDeleteCleanup/${CID}`);
    const firstFan = idx(o => o.op === 'update' && o.path.startsWith('cpMine/'));
    const lastFan = db.ops.map(o => o.op === 'update' && o.path.startsWith('cpMine/')).lastIndexOf(true);
    const rd = idx(o => o.path === `recursiveDelete:competitions/${CID}`);
    const firstDel = idx(o => o.op === 'delete' && o.path.startsWith('cpMine/'));
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(db.ops[lock].data).toMatchObject({ hidden: true });
    expect(lock).toBeLessThan(cleanup);
    expect(cleanup).toBeLessThan(firstFan);
    expect(lastFan).toBeLessThan(rd);
    expect(rd).toBeLessThan(firstDel);
  });

  it('名單只讀一次：staff／rosterPrivate／entryPrivate 各查一次，收尾文件與扇出共用', async () => {
    const db = new DeleteFakeDb();
    seedDel(db);
    await deleteCompetition(depsOf(db), ADMIN, GATE, delInput);
    const sub = (s: string) => db.queries.filter(q => q === `competitions/${CID}/${s}`).length;
    expect([sub('staff'), sub('rosterPrivate'), sub('entryPrivate')]).toEqual([1, 1, 1]);
    const fanned = mineOps(db).filter(o => o.op === 'update').map(o => o.path.split('/')[1]).sort();
    expect(fanned).toEqual(ALL_HOLDERS);
  });

  it('recursiveDelete 失敗（刪到一半）：刪除回錯，但持有者 cpMine 已帶 hidden:true 且仍在；沒索引的不建', async () => {
    const db = new DeleteFakeDb();
    seedDel(db);
    db.failRecursive = true;
    await expect(deleteCompetition(depsOf(db), ADMIN, GATE, delInput)).rejects.toThrow('boom');
    expect(db.docs.get(`competitions/${CID}`)).toMatchObject({ hidden: true });
    for (const u of HOLDERS_WITH_INDEX) expect(db.docs.get(minePath(u))).toMatchObject({ hidden: true, name: '測試盃' });
    expect(db.docs.has(minePath('uNoIndex'))).toBe(false);
    expect((db.docs.get(`cpDeleteCleanup/${CID}`)!.uids as string[]).sort()).toEqual(ALL_HOLDERS);
  });

  it('扇出個別失敗：刪除照樣完成、收尾照清；warn 一筆只有 cid 與數量（不含 uid）', async () => {
    const db = new DeleteFakeDb();
    seedDel(db);
    for (const u of HOLDERS_WITH_INDEX) db.failUpdate.set(minePath(u), Object.assign(new Error(`UNAVAILABLE ${u}`), { code: 14 }));
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const out = await deleteCompetition(depsOf(db), ADMIN, GATE, delInput);
    expect(out).toEqual({ cid: CID, deleted: true });
    expect(db.ops.some(o => o.path === `recursiveDelete:competitions/${CID}`)).toBe(true);
    expect([...db.docs.keys()].filter(p => p.startsWith('cpMine/') || p.startsWith('competitions/'))).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('cp delete mine sync', { cid: CID, targets: 5, failed: 4 });
    const logged = JSON.stringify(warn.mock.calls);
    for (const u of [...ALL_HOLDERS, ADMIN.uid]) expect(logged).not.toContain(u);
  });

  it('syncDeleteHidden 永不拋錯：扇出本身拋錯時只記 warn（錯誤類別名，不含訊息）', async () => {
    const db = new DeleteFakeDb();
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const bomb = { length: 2, slice() { throw new TypeError('uSecret 不該出現在 log'); } } as unknown as string[];
    await expect(syncDeleteHidden(depsOf(db), CID, bomb)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith('cp delete mine sync', { cid: CID, targets: 2, failed: 2, error: 'TypeError' });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('uSecret');
  });

  it('並行另一支已收尾刪掉某人的 cpMine：扇出 update 算 skipped，不 set／create、不復活', async () => {
    const db = new DeleteFakeDb();
    seedDel(db);
    db.failRecursive = true; // 不讓本支收尾，才看得出有沒有被復活
    db.beforeUpdate = path => { if (path === minePath('uPlayer')) db.docs.delete(path); };
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    await expect(deleteCompetition(depsOf(db), ADMIN, GATE, delInput)).rejects.toThrow('boom');
    expect(db.docs.has(minePath('uPlayer'))).toBe(false);
    expect(mineOps(db).some(o => o.op === 'set' || o.op === 'create')).toBe(false);
    expect(warn).not.toHaveBeenCalled(); // NOT_FOUND 不算 failed
  });

  it('根文件已刪的重跑：只收尾、不扇出', async () => {
    const db = new DeleteFakeDb();
    for (const u of HOLDERS_WITH_INDEX) db.seed(minePath(u), mineDoc(['player']));
    db.seed(`cpDeleteCleanup/${CID}`, { uids: ALL_HOLDERS });
    db.seed(`cpAudits/del_${CID}`, { action: 'deleteCompetition', cid: CID, actor: 'x' });
    const out = await deleteCompetition(depsOf(db), ADMIN, GATE, delInput);
    expect(out).toEqual({ cid: CID, deleted: true });
    expect(mineOps(db).some(o => o.op === 'update')).toBe(false);
    expect([...db.docs.keys()].filter(p => p.startsWith('cpMine/'))).toEqual([]);
  });
});
