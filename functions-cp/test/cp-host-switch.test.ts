/**
 * switchHostToClub 單元測試（假 db，不需模擬器）。
 * 對應 design-final.md §10.1：白名單、主辦開關、NOT_PRIMARY_HOST、管理員自己主辦、
 * HOST_ALREADY_CLUB、休賽／隱藏／刪除中、首場時間、已開打場次、代表檢查、
 * 協辦上限、俱樂部配額、成功寫入、邀請撤銷、cpMine、稽核、先讀後寫、失敗不寫、讀取量。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { CpError } from '../src/cp/errors.js';
import { switchHostToClub } from '../src/cp/host.js';
import { acceptInvite } from '../src/cp/participant.js';
import { inviteCodeHash } from '../src/cp/staff-host.js';
import {
  actorHash,
  type Caller,
  type CpDeps,
  type GateResult,
  ReadMeter
} from '../src/cp/context.js';

// ── 固定常數 ──────────────────────────────────────────────────────────
const NOW = Date.UTC(2027, 0, 1, 4, 0);
const CID = 'cp_' + 'a'.repeat(20);
const CLUB_ID = 'club_a';
const UID_HOST = 'uHost';
const UID_OTHER = 'uOther';

const GATE: GateResult = { isPublic: true, privileged: false, bannedWords: [], ageNoLimitSkip: false };
const CALLER_SUPER: Caller = { uid: UID_HOST, role: 'super_admin' };
const INPUT = { action: 'switchHostToClub', cid: CID, hostTeamId: CLUB_ID };

type Data = Record<string, unknown>;
type Op = { op: 'update' | 'set' | 'create' | 'delete'; path: string; data?: Data; inTx: boolean };

// ── FieldValue sentinel 解析 ──────────────────────────────────────────
function resolveValue(v: unknown, old: unknown): unknown {
  if (v instanceof FieldValue) {
    const anyV = v as any;
    const method = anyV.methodName as string | undefined;
    if (method === 'FieldValue.increment') {
      const n = anyV.operand as number;
      return (typeof old === 'number' ? old : 0) + n;
    }
    if (method === 'FieldValue.arrayRemove') {
      const elements = anyV.elements as unknown[];
      const arr = Array.isArray(old) ? old : [];
      return arr.filter(x => !elements.some(e => JSON.stringify(e) === JSON.stringify(x)));
    }
    if (method === 'FieldValue.serverTimestamp') {
      return Timestamp.fromMillis(NOW);
    }
    throw new Error('unsupported FieldValue sentinel: ' + method);
  }
  return v;
}

// ── 假 db ─────────────────────────────────────────────────────────────
function snapshotOf(path: string, data: Data | undefined) {
  return {
    id: path.split('/').pop()!,
    exists: data !== undefined,
    get: (f: string) => data?.[f],
    data: () => (data ? { ...data } : undefined)
  };
}

function executeQuery(db: FakeDb, path: string, filters: Array<{ field: string; op: '==' | 'in'; value: unknown }>, limitN: number | null) {
  db.queries.push(path);
  let entries = [...db.docs.entries()].filter(
    ([p]) => p.startsWith(`${path}/`) && !p.slice(path.length + 1).includes('/')
  );
  for (const f of filters) {
    entries = entries.filter(([, d]) => {
      const v = d[f.field];
      if (f.op === '==') {
        if (f.value === null) return v === null || v === undefined;
        return v === f.value;
      }
      if (f.op === 'in') {
        return Array.isArray(f.value) && f.value.includes(v);
      }
      return false;
    });
  }
  if (limitN !== null) entries = entries.slice(0, limitN);
  const docs = entries.map(([p, d]) => ({
    id: p.split('/').pop()!,
    ref: db.doc(p),
    exists: true,
    get: (f: string) => d[f],
    data: () => ({ ...d })
  }));
  return { docs, size: docs.length, empty: docs.length === 0 };
}

class FakeDb {
  docs = new Map<string, Data>();
  ops: Op[] = [];
  queries: string[] = [];
  transactionCalls = 0;
  private seq = 0;

  seed(path: string, data: Data) {
    this.docs.set(path, { ...data });
  }

  doc(path: string) {
    const db = this;
    return {
      __isDoc: true as const,
      path,
      id: path.split('/').pop()!,
      async get() {
        return snapshotOf(path, db.docs.get(path));
      }
    };
  }

  collection(path: string) {
    const db = this;
    const filters: Array<{ field: string; op: '==' | 'in'; value: unknown }> = [];
    let limitN: number | null = null;

    const query: any = {
      __isQuery: true as const,
      path,
      where(field: string, op: '==' | 'in', value: unknown) {
        filters.push({ field, op, value });
        return query;
      },
      limit(n: number) {
        limitN = n;
        return query;
      },
      count() {
        return {
          __isCount: true as const,
          async __getCount() {
            const res = executeQuery(db, path, filters, limitN);
            return res.size;
          }
        };
      },
      async get() {
        return executeQuery(db, path, filters, limitN);
      },
      doc() {
        return db.doc(`${path}/auto${++db.seq}`);
      }
    };
    return query;
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    this.transactionCalls++;
    const db = this;
    const pending: Array<() => void> = [];
    let wrote = false;

    const tx = {
      async get(refOrQuery: any) {
        if (wrote) throw new Error('READ_AFTER_WRITE');
        if (refOrQuery.__isCount) {
          const count = await refOrQuery.__getCount();
          return { data: () => ({ count }) };
        }
        if (refOrQuery.__isQuery) {
          return refOrQuery.get();
        }
        if (refOrQuery.__isDoc) {
          return snapshotOf(refOrQuery.path, db.docs.get(refOrQuery.path));
        }
        throw new Error('unknown get argument');
      },
      update(ref: { path: string }, data: Data) {
        wrote = true;
        pending.push(() => {
          const path = ref.path;
          const cur = db.docs.get(path) ?? {};
          const resolved: Data = {};
          for (const [k, v] of Object.entries(data)) resolved[k] = resolveValue(v, cur[k]);
          db.ops.push({ op: 'update', path, data: resolved, inTx: true });
          db.docs.set(path, { ...cur, ...resolved });
        });
      },
      set(ref: { path: string }, data: Data, opts?: { merge?: boolean }) {
        wrote = true;
        pending.push(() => {
          const path = ref.path;
          const cur = db.docs.get(path) ?? {};
          const resolved: Data = {};
          for (const [k, v] of Object.entries(data)) {
            resolved[k] = resolveValue(v, opts?.merge ? cur[k] : undefined);
          }
          db.ops.push({ op: 'set', path, data: resolved, inTx: true });
          if (opts?.merge) db.docs.set(path, { ...cur, ...resolved });
          else db.docs.set(path, resolved);
        });
      },
      create(ref: { path: string }, data: Data) {
        wrote = true;
        pending.push(() => {
          const path = ref.path;
          const resolved: Data = {};
          for (const [k, v] of Object.entries(data)) resolved[k] = resolveValue(v, undefined);
          db.ops.push({ op: 'create', path, data: resolved, inTx: true });
          db.docs.set(path, resolved);
        });
      },
      delete(ref: { path: string }) {
        wrote = true;
        pending.push(() => {
          const path = ref.path;
          db.ops.push({ op: 'delete', path, inTx: true });
          db.docs.delete(path);
        });
      }
    };

    const result = await fn(tx);
    pending.forEach(p => p());
    return result;
  }
}

// ── 快照與輔助 ────────────────────────────────────────────────────────
function deepClone<T>(v: T): T {
  if (v === null || typeof v !== 'object') return v;
  if (v instanceof Timestamp) return v;
  if (Array.isArray(v)) return v.map(deepClone) as any;
  const out: any = {};
  for (const k of Object.keys(v)) out[k] = deepClone((v as any)[k]);
  return out;
}

function snapshotAll(db: FakeDb): Record<string, Data> {
  const out: Record<string, Data> = {};
  for (const [path, data] of [...db.docs.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    out[path] = deepClone(data);
  }
  return out;
}

function seedBase(db: FakeDb) {
  const firstMatchAt = Timestamp.fromMillis(NOW + 10 * 86400_000);
  const lastMatchAt = Timestamp.fromMillis(NOW + 11 * 86400_000);
  const createdAt = Timestamp.fromMillis(NOW - 86400_000);
  const ts1 = Timestamp.fromMillis(NOW - 2 * 86400_000);
  const ts2 = Timestamp.fromMillis(NOW - 3 * 86400_000);

  db.seed(`competitions/${CID}`, {
    name: '測試盃',
    category: 'league',
    hostType: 'personal',
    hostTeamId: null,
    hostDisplay: '王示範',
    visibility: 'public',
    status: 'published',
    hidden: false,
    endedAt: null,
    firstMatchAt,
    lastMatchAt,
    coHostCount: 2,
    stateVersion: 5
  });
  db.seed(`competitions/${CID}/staff/${UID_HOST}`, {
    roles: ['host', 'scorer'],
    matchIds: ['mt_x'],
    expiresAt: null,
    memberNo: 1,
    createdAt
  });
  db.seed(`cpClubs/${CLUB_ID}`, {
    repUids: [UID_HOST, UID_OTHER],
    name: '甲隊足球俱樂部'
  });
  db.seed(`cpMine/${UID_HOST}/items/${CID}`, {
    roles: ['host', 'scorer', 'rep'],
    host: true,
    entryIds: ['en_1'],
    plIds: ['pl_1'],
    hidden: false
  });
  db.seed(`cpHostQuota/${UID_HOST}`, {
    activeCids: [CID, 'cp_other'],
    recentCreates: [ts1],
    coHostAdds: [ts2]
  });
}

function seedActiveClubComps(db: FakeDb, n: number) {
  for (let i = 0; i < n; i++) {
    const cid = 'cp_' + 'b'.repeat(19) + String(i % 10);
    db.seed(`competitions/${cid}`, {
      hostTeamId: CLUB_ID,
      endedAt: null,
      status: 'published'
    });
  }
}

// ── 失敗斷言輔助 ──────────────────────────────────────────────────────
async function expectFailure(
  deps: CpDeps,
  caller: Caller,
  gate: GateResult,
  input: Record<string, unknown>,
  reason: string,
  code: string,
  params?: Record<string, unknown>
) {
  const before = snapshotAll(deps.db as FakeDb);
  const beforeMain = snapshotAll(deps.mainDb as FakeDb);
  let err: any;
  try {
    await switchHostToClub(deps, caller, gate, input);
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(CpError);
  expect(err.reason).toBe(reason);
  expect(err.code).toBe(code);
  if (params) expect(err.params).toEqual(params);
  expect((deps.db as FakeDb).ops.length).toBe(0);
  expect(snapshotAll(deps.db as FakeDb)).toEqual(before);
  expect(snapshotAll(deps.mainDb as FakeDb)).toEqual(beforeMain);
}

// ── 測試本體 ──────────────────────────────────────────────────────────
describe('switchHostToClub', () => {
  let db: FakeDb;
  let mainDb: FakeDb;
  let meter: ReadMeter;
  let deps: CpDeps;

  beforeEach(() => {
    meter = new ReadMeter();
    db = new FakeDb();
    mainDb = new FakeDb();
    seedBase(db);
    deps = { db, mainDb, now: () => new Date(NOW), meter } as unknown as CpDeps;
  });

  // 1. 白名單與 BAD_ID
  it('白名單：帶 hostDisplay → UNKNOWN_FIELD', async () => {
    await expectFailure(deps, CALLER_SUPER, GATE, { ...INPUT, hostDisplay: 'x' }, 'UNKNOWN_FIELD', 'invalid-argument');
  });

  it('白名單：帶 hostType → UNKNOWN_FIELD', async () => {
    await expectFailure(deps, CALLER_SUPER, GATE, { ...INPUT, hostType: 'personal' }, 'UNKNOWN_FIELD', 'invalid-argument');
  });

  it('白名單：帶 feeNote → UNKNOWN_FIELD', async () => {
    await expectFailure(deps, CALLER_SUPER, GATE, { ...INPUT, feeNote: 'x' }, 'UNKNOWN_FIELD', 'invalid-argument');
  });

  it('cid 形狀錯 → BAD_ID', async () => {
    await expectFailure(deps, CALLER_SUPER, GATE, { ...INPUT, cid: 'bad' }, 'BAD_ID', 'invalid-argument');
  });

  it('hostTeamId 形狀錯 → BAD_ID', async () => {
    await expectFailure(deps, CALLER_SUPER, GATE, { ...INPUT, hostTeamId: 'bad id!' }, 'BAD_ID', 'invalid-argument');
  });

  // 2. HOST_DISABLED
  it('主辦開關關閉 → HOST_DISABLED，且不開交易', async () => {
    mainDb.seed('roleActivityCapabilities/user', { disabledCodes: ['user.competition.host'] });
    const caller: Caller = { uid: UID_HOST, role: null };
    await expectFailure(deps, caller, GATE, INPUT, 'HOST_DISABLED', 'permission-denied');
    expect(db.transactionCalls).toBe(0);
  });

  // 3. NOT_PRIMARY_HOST
  it('staff 只有 coHost → NOT_PRIMARY_HOST', async () => {
    db.seed(`competitions/${CID}/staff/${UID_HOST}`, { roles: ['coHost'] });
    await expectFailure(deps, CALLER_SUPER, GATE, INPUT, 'NOT_PRIMARY_HOST', 'permission-denied');
  });

  it('沒有 staff 文件 → NOT_PRIMARY_HOST', async () => {
    db.docs.delete(`competitions/${CID}/staff/${UID_HOST}`);
    await expectFailure(deps, CALLER_SUPER, GATE, INPUT, 'NOT_PRIMARY_HOST', 'permission-denied');
  });

  it('沒有 staff 的人對俱樂部賽事呼叫 → NOT_PRIMARY_HOST（不洩漏 HOST_ALREADY_CLUB）', async () => {
    const comp = { ...db.docs.get(`competitions/${CID}`)!, hostType: 'club' };
    db.seed(`competitions/${CID}`, comp);
    const caller: Caller = { uid: UID_OTHER, role: 'admin' };
    await expectFailure(deps, caller, GATE, INPUT, 'NOT_PRIMARY_HOST', 'permission-denied');
  });

  it('沒有 staff 的人對刪除中賽事呼叫 → NOT_PRIMARY_HOST（不洩漏 COMPETITION_DELETING）', async () => {
    const comp = { ...db.docs.get(`competitions/${CID}`)!, deletingAt: Timestamp.fromMillis(NOW) };
    db.seed(`competitions/${CID}`, comp);
    const caller: Caller = { uid: UID_OTHER, role: 'admin' };
    await expectFailure(deps, caller, GATE, INPUT, 'NOT_PRIMARY_HOST', 'permission-denied');
  });

  it('切換後原主辦（已是 coHost）重送 → HOST_ALREADY_CLUB（冪等）', async () => {
    db.seed(`competitions/${CID}`, { ...db.docs.get(`competitions/${CID}`)!, hostType: 'club' });
    db.seed(`competitions/${CID}/staff/${UID_HOST}`, { roles: ['coHost', 'scorer'] });
    await expectFailure(deps, CALLER_SUPER, GATE, INPUT, 'HOST_ALREADY_CLUB', 'failed-precondition');
  });

  it('管理員不是這場主辦（另是 club rep）→ NOT_PRIMARY_HOST', async () => {
    const caller: Caller = { uid: UID_OTHER, role: 'admin' };
    await expectFailure(deps, caller, GATE, INPUT, 'NOT_PRIMARY_HOST', 'permission-denied');
  });

  // 4. 管理員自己是主辦
  it('管理員自己是主辦（且為 club rep）→ 成功，且無 staff 範圍查詢', async () => {
    mainDb.seed('rolePermissions/admin', {});
    const caller: Caller = { uid: UID_HOST, role: 'admin' };
    const res = await switchHostToClub(deps, caller, GATE, INPUT);
    expect(res.hostType).toBe('club');
    expect(db.queries.every(q => !q.startsWith(`competitions/${CID}/staff`))).toBe(true);
  });

  // 5. hostType
  it('hostType club → HOST_ALREADY_CLUB', async () => {
    const comp = { ...db.docs.get(`competitions/${CID}`)!, hostType: 'club' };
    db.seed(`competitions/${CID}`, comp);
    await expectFailure(deps, CALLER_SUPER, GATE, INPUT, 'HOST_ALREADY_CLUB', 'failed-precondition');
  });

  it('hostType group → HOST_TYPE_NOT_SUPPORTED', async () => {
    const comp = { ...db.docs.get(`competitions/${CID}`)!, hostType: 'group' };
    db.seed(`competitions/${CID}`, comp);
    await expectFailure(deps, CALLER_SUPER, GATE, INPUT, 'HOST_TYPE_NOT_SUPPORTED', 'invalid-argument', { field: 'hostType' });
  });

  // 6. hidden / closed / deleting
  it('hidden true → COMPETITION_HIDDEN（管理員自己是主辦也擋）', async () => {
    const comp = { ...db.docs.get(`competitions/${CID}`)!, hidden: true };
    db.seed(`competitions/${CID}`, comp);
    await expectFailure(deps, CALLER_SUPER, GATE, INPUT, 'COMPETITION_HIDDEN', 'failed-precondition');

    mainDb.seed('rolePermissions/admin', {});
    const adminCaller: Caller = { uid: UID_HOST, role: 'admin' };
    await expectFailure(deps, adminCaller, GATE, INPUT, 'COMPETITION_HIDDEN', 'failed-precondition');
  });

  it('status cancelled → COMPETITION_CLOSED', async () => {
    const comp = { ...db.docs.get(`competitions/${CID}`)!, status: 'cancelled' };
    db.seed(`competitions/${CID}`, comp);
    await expectFailure(deps, CALLER_SUPER, GATE, INPUT, 'COMPETITION_CLOSED', 'failed-precondition');
  });

  it('endedAt 有值 → COMPETITION_CLOSED', async () => {
    const comp = { ...db.docs.get(`competitions/${CID}`)!, endedAt: Timestamp.fromMillis(NOW) };
    db.seed(`competitions/${CID}`, comp);
    await expectFailure(deps, CALLER_SUPER, GATE, INPUT, 'COMPETITION_CLOSED', 'failed-precondition');
  });

  it('deletingAt 有值 → COMPETITION_DELETING', async () => {
    const comp = { ...db.docs.get(`competitions/${CID}`)!, deletingAt: Timestamp.fromMillis(NOW) };
    db.seed(`competitions/${CID}`, comp);
    await expectFailure(deps, CALLER_SUPER, GATE, INPUT, 'COMPETITION_DELETING', 'failed-precondition');
  });

  // 7. firstMatchAt
  it('now == firstMatchAt → COMPETITION_STARTED', async () => {
    const comp = { ...db.docs.get(`competitions/${CID}`)!, firstMatchAt: Timestamp.fromMillis(NOW) };
    db.seed(`competitions/${CID}`, comp);
    await expectFailure(deps, CALLER_SUPER, GATE, INPUT, 'COMPETITION_STARTED', 'failed-precondition', { field: 'firstMatchAt' });
  });

  it('now > firstMatchAt → COMPETITION_STARTED', async () => {
    const comp = { ...db.docs.get(`competitions/${CID}`)!, firstMatchAt: Timestamp.fromMillis(NOW - 1) };
    db.seed(`competitions/${CID}`, comp);
    await expectFailure(deps, CALLER_SUPER, GATE, INPUT, 'COMPETITION_STARTED', 'failed-precondition', { field: 'firstMatchAt' });
  });

  it('firstMatchAt = now + 1ms → 通過', async () => {
    const comp = { ...db.docs.get(`competitions/${CID}`)!, firstMatchAt: Timestamp.fromMillis(NOW + 1) };
    db.seed(`competitions/${CID}`, comp);
    const res = await switchHostToClub(deps, CALLER_SUPER, GATE, INPUT);
    expect(res.cid).toBe(CID);
  });

  // 8. matches 已開打
  it.each(['live', 'finished', 'confirmed', 'walkover'])(
    'matches 有 %s → COMPETITION_STARTED (matches)',
    async (status) => {
      db.seed(`competitions/${CID}/matches/mt_${status}`, { status });
      await expectFailure(deps, CALLER_SUPER, GATE, INPUT, 'COMPETITION_STARTED', 'failed-precondition', { field: 'matches' });
    }
  );

  it('matches 只有 scheduled → 通過', async () => {
    db.seed(`competitions/${CID}/matches/mt_scheduled`, { status: 'scheduled' });
    const res = await switchHostToClub(deps, CALLER_SUPER, GATE, INPUT);
    expect(res.cid).toBe(CID);
  });

  // 9. 代表檢查
  it('caller 不在 repUids → NOT_CLUB_REP', async () => {
    db.seed(`cpClubs/${CLUB_ID}`, { repUids: [UID_OTHER], name: '甲隊' });
    await expectFailure(deps, CALLER_SUPER, GATE, INPUT, 'NOT_CLUB_REP', 'permission-denied');
  });

  it('管理員自己是主辦但非代表 → NOT_CLUB_REP', async () => {
    db.seed(`cpClubs/${CLUB_ID}`, { repUids: [UID_OTHER], name: '甲隊' });
    mainDb.seed('rolePermissions/admin', {});
    const caller: Caller = { uid: UID_HOST, role: 'admin' };
    await expectFailure(deps, caller, GATE, INPUT, 'NOT_CLUB_REP', 'permission-denied');
  });

  it('代表但 name 缺值 → CLUB_SYNC_PENDING', async () => {
    db.seed(`cpClubs/${CLUB_ID}`, { repUids: [UID_HOST] });
    await expectFailure(deps, CALLER_SUPER, GATE, INPUT, 'CLUB_SYNC_PENDING', 'failed-precondition');
  });

  // 10. coHostCount
  it('coHostCount 4 → 通過且寫 5', async () => {
    const comp = { ...db.docs.get(`competitions/${CID}`)!, coHostCount: 4 };
    db.seed(`competitions/${CID}`, comp);
    await switchHostToClub(deps, CALLER_SUPER, GATE, INPUT);
    expect(db.docs.get(`competitions/${CID}`)!.coHostCount).toBe(5);
  });

  it('coHostCount 5 → COHOST_LIMIT', async () => {
    const comp = { ...db.docs.get(`competitions/${CID}`)!, coHostCount: 5 };
    db.seed(`competitions/${CID}`, comp);
    await expectFailure(deps, CALLER_SUPER, GATE, INPUT, 'COHOST_LIMIT', 'resource-exhausted', {
      max: 5, remaining: 0, reason: 'switchHost'
    });
  });

  it('coHostCount 缺值 → 通過且寫 1', async () => {
    const comp = { ...db.docs.get(`competitions/${CID}`)! };
    delete comp.coHostCount;
    db.seed(`competitions/${CID}`, comp);
    await switchHostToClub(deps, CALLER_SUPER, GATE, INPUT);
    expect(db.docs.get(`competitions/${CID}`)!.coHostCount).toBe(1);
  });

  // 11. 俱樂部配額
  it('俱樂部進行中 9 → 通過', async () => {
    seedActiveClubComps(db, 9);
    const res = await switchHostToClub(deps, CALLER_SUPER, GATE, INPUT);
    expect(res.cid).toBe(CID);
  });

  it('俱樂部進行中 10 → CLUB_QUOTA_ACTIVE', async () => {
    seedActiveClubComps(db, 10);
    await expectFailure(deps, CALLER_SUPER, GATE, INPUT, 'CLUB_QUOTA_ACTIVE', 'resource-exhausted', { max: 10 });
  });

  it('管理員自己是主辦且為代表，10 筆 → 仍擋', async () => {
    seedActiveClubComps(db, 10);
    mainDb.seed('rolePermissions/admin', {});
    const caller: Caller = { uid: UID_HOST, role: 'admin' };
    await expectFailure(deps, caller, GATE, INPUT, 'CLUB_QUOTA_ACTIVE', 'resource-exhausted', { max: 10 });
  });

  // 12. 成功寫入逐欄
  it('成功寫入逐欄', async () => {
    const res = await switchHostToClub(deps, CALLER_SUPER, GATE, INPUT);

    const comp = db.docs.get(`competitions/${CID}`)!;
    expect(comp.hostType).toBe('club');
    expect(comp.hostTeamId).toBe(CLUB_ID);
    expect(comp.hostDisplay).toBe('甲隊足球俱樂部');
    expect(comp.coHostCount).toBe(3);
    expect(comp.stateVersion).toBe(6);
    expect(comp.updatedAt).toBeInstanceOf(Timestamp);

    const staff = db.docs.get(`competitions/${CID}/staff/${UID_HOST}`)!;
    expect(staff.roles).toEqual(['coHost', 'scorer']);
    expect(staff.memberNo).toBe(1);
    expect(staff.matchIds).toEqual(['mt_x']);
    expect(staff.expiresAt).toBeNull();
    expect(staff.createdAt).toBeInstanceOf(Timestamp);

    const staffOp = db.ops.find(o => o.path === `competitions/${CID}/staff/${UID_HOST}` && o.op === 'set')!;
    expect(Object.keys(staffOp.data!)).not.toContain('memberNo');
    expect(Object.keys(staffOp.data!)).not.toContain('matchIds');
    expect(Object.keys(staffOp.data!)).not.toContain('expiresAt');
    expect(Object.keys(staffOp.data!)).not.toContain('createdAt');

    const quota = db.docs.get(`cpHostQuota/${UID_HOST}`)!;
    expect(quota.activeCids).toEqual(['cp_other']);
    expect(quota.recentCreates).toHaveLength(1);
    expect(quota.coHostAdds).toHaveLength(1);

    const quotaOp = db.ops.find(o => o.path === `cpHostQuota/${UID_HOST}` && o.op === 'set')!;
    expect(Object.keys(quotaOp.data!)).not.toContain('recentCreates');
    expect(Object.keys(quotaOp.data!)).not.toContain('coHostAdds');

    const clubQuota = db.docs.get(`cpHostQuota/t_${CLUB_ID}`)!;
    expect(clubQuota).toHaveProperty('updatedAt');
    const clubQuotaOp = db.ops.find(o => o.path === `cpHostQuota/t_${CLUB_ID}` && o.op === 'set')!;
    expect(Object.keys(clubQuotaOp.data!)).toEqual(['updatedAt']);

    expect(res).toEqual({
      cid: CID,
      hostType: 'club',
      hostTeamId: CLUB_ID,
      hostDisplay: '甲隊足球俱樂部',
      revokedInviteIds: []
    });
  });

  // 13. 邀請
  it('邀請：只撤銷 open+host+coHost 且 createdBy 本人', async () => {
    const hashHost = actorHash(CID, UID_HOST);
    const hashOther = actorHash(CID, UID_OTHER);
    db.seed(`competitions/${CID}/invites/iv_1`, { createdBy: hashHost, status: 'open', issuer: 'host', roles: ['coHost'] });
    db.seed(`competitions/${CID}/invites/iv_2`, { createdBy: hashHost, status: 'used', issuer: 'host', roles: ['coHost'] });
    db.seed(`competitions/${CID}/invites/iv_3`, { createdBy: hashHost, status: 'revoked', issuer: 'host', roles: ['coHost'] });
    db.seed(`competitions/${CID}/invites/iv_4`, { createdBy: hashHost, status: 'open', issuer: 'coHost', roles: ['scorer'] });
    db.seed(`competitions/${CID}/invites/iv_5`, { status: 'open', issuer: 'host', roles: ['scorer'] });
    db.seed(`competitions/${CID}/invites/iv_6`, { createdBy: hashOther, status: 'open', issuer: 'admin', roles: ['coHost'] });

    const res = await switchHostToClub(deps, CALLER_SUPER, GATE, INPUT);
    expect(res.revokedInviteIds).toEqual(['iv_1']);

    const iv1 = db.docs.get(`competitions/${CID}/invites/iv_1`)!;
    expect(iv1.status).toBe('revoked');
    expect(iv1.updatedAt).toBeInstanceOf(Timestamp);

    for (const id of ['iv_2', 'iv_3', 'iv_4', 'iv_5', 'iv_6']) {
      const doc = db.docs.get(`competitions/${CID}/invites/${id}`)!;
      // iv_3 種子本身就是 revoked：只確認狀態沒變、沒被寫入 updatedAt
      expect(doc.status).toBe(id === 'iv_2' ? 'used' : id === 'iv_3' ? 'revoked' : 'open');
      expect(doc.updatedAt).toBeUndefined();
    }

    const auditPath = [...db.docs.keys()].find(p => p.startsWith(`competitions/${CID}/audits/`))!;
    const audit = db.docs.get(auditPath)!;
    expect((audit.details as any).revokedInvites).toBe(1);
    expect((audit.details as any).revokedIvIds).toEqual(['iv_1']);
  });

  // 14. cpMine
  it('cpMine 轉為 coHost 保留 scorer/rep', async () => {
    await switchHostToClub(deps, CALLER_SUPER, GATE, INPUT);
    const mine = db.docs.get(`cpMine/${UID_HOST}/items/${CID}`)!;
    expect(mine.roles).toContain('coHost');
    expect(mine.roles).not.toContain('host');
    expect(mine.roles).toContain('scorer');
    expect(mine.roles).toContain('rep');
    expect(mine.host).toBe(false);
    expect(mine.entryIds).toEqual(['en_1']);
    expect(mine.plIds).toEqual(['pl_1']);
  });

  // 15. 稽核
  it('稽核 details 正確且不洩漏 uid', async () => {
    await switchHostToClub(deps, CALLER_SUPER, GATE, INPUT);
    const auditPath = [...db.docs.keys()].find(p => p.startsWith(`competitions/${CID}/audits/`))!;
    const audit = db.docs.get(auditPath)!;
    expect(audit.action).toBe('switchHostToClub');
    expect(audit.details).toEqual({
      hostTeamId: CLUB_ID,
      fromDisplay: '王示範',
      target: actorHash(CID, UID_HOST),
      revokedInvites: 0,
      revokedIvIds: []
    });
    const values = Object.values(audit.details as Record<string, unknown>);
    for (const v of values) {
      expect(v).not.toBe(UID_HOST);
      if (Array.isArray(v)) expect(v).not.toContain(UID_HOST);
    }
  });

  // 16. 先讀後寫保護
  it('假 tx 在寫入後讀取會丟 READ_AFTER_WRITE', async () => {
    await expect(
      db.runTransaction(async (tx) => {
        tx.set(db.doc('x'), { a: 1 });
        await tx.get(db.doc('x'));
      })
    ).rejects.toThrow('READ_AFTER_WRITE');
  });

  // 18. 讀取量
  it('讀取量 <= 12', async () => {
    await switchHostToClub(deps, CALLER_SUPER, GATE, INPUT);
    expect(meter.reads).toBeLessThanOrEqual(12);
  });
});

describe('acceptInvite：個人主辦改俱樂部後殘留的主辦協辦邀請', () => {
  it('issuer host 的 coHost 邀請在俱樂部賽事 → INVITE_ISSUER_GONE', async () => {
    const db = new FakeDb();
    const mainDb = new FakeDb();
    seedBase(db);
    const CODE = 'A'.repeat(22);
    const IV = 'iv_' + 'a'.repeat(20);
    db.seed(`competitions/${CID}`, {
      ...db.docs.get(`competitions/${CID}`)!, hostType: 'club', hostTeamId: CLUB_ID, hostDisplay: '甲隊足球俱樂部'
    });
    db.seed(`competitions/${CID}/invites/${IV}`, {
      status: 'open', issuer: 'host', roles: ['coHost'], codeHash: inviteCodeHash(CODE),
      createdBy: actorHash(CID, UID_HOST), expiresAt: Timestamp.fromMillis(NOW + 86400_000)
    });
    const deps = { db, mainDb, now: () => new Date(NOW), meter: new ReadMeter() } as unknown as CpDeps;
    const caller: Caller = { uid: 'uNewbie', role: 'user' };
    let err: any;
    try {
      await acceptInvite(deps, caller, GATE, { action: 'acceptInvite', cid: CID, ivId: IV, code: CODE });
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(CpError);
    expect(err.reason).toBe('INVITE_ISSUER_GONE');
    expect(db.ops.length).toBe(0);
  });
});
