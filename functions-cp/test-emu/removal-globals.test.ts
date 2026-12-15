/**
 * W9 刪除帳號收尾（顧問 §3.1832、§3.1828）：
 * - 只有 account_deleted 在 pending 加虛擬鍵 _global；self、subject_request 的工作文件與回傳逐欄位不變。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { Timestamp, type DocumentSnapshot } from 'firebase-admin/firestore';
import { adminDb } from '../test-rules/_harness.js';
import { ADMIN, DAY, TESTER, TESTER2, call, makeDeps, ok, resetAll } from './_cp.js';
import { ReadMeter, actorHash } from '../src/cp/context.js';
import { removalJobId } from '../src/cp/removal-plan.js';
import { adminRemoveUserData, requestMyDataRemoval, runRemovalJob } from '../src/cp/removal-actions.js';
import { type Handler } from '../src/cp/callable.js';

const CID = `cp_${'a'.repeat(20)}`;
const CID2 = `cp_${'b'.repeat(20)}`;
const PLID = `pl_${'b'.repeat(20)}`;
const ENID = `en_${'c'.repeat(20)}`;
const DVID = `dv_${'d'.repeat(20)}`;

const SUPER_ADMIN = { uid: 'superadmin', role: 'super_admin' };
const reqRemovalHandler: Handler = async (d, c, i) => requestMyDataRemoval(d, c, i as Record<string, unknown>);
const adminHandler: Handler = async (d, c, i) => adminRemoveUserData(d, c, i as Record<string, unknown>);

async function seedRoot(cid: string): Promise<void> {
  const now = Date.now();
  await adminDb().doc(`competitions/${cid}`).set({
    name: '【測試】收尾盃', sport: 'football', hostType: 'personal', hostDisplay: '王主辦',
    visibility: 'public', status: 'published', hidden: false,
    regOpenAt: Timestamp.fromMillis(now - DAY), regCloseAt: Timestamp.fromMillis(now + 10 * DAY),
    firstMatchAt: Timestamp.fromMillis(now + 20 * DAY), lastMatchAt: Timestamp.fromMillis(now + 21 * DAY),
    endedAt: null, rostersLockedAt: null, notices: []
  });
}

async function seedPlayer(cid: string, uid: string): Promise<void> {
  const db = adminDb();
  await db.doc(`competitions/${cid}/roster/${PLID}`).set({ displayName: '小明', enId: ENID, dvId: DVID, number: 10 });
  await db.doc(`competitions/${cid}/rosterPrivate/${PLID}`).set({
    uid, realName: '王小明', enId: ENID, dvId: DVID, teamId: 'club_a', source: 'self', addedByUid: null
  });
  await db.doc(`competitions/${cid}/entries/${ENID}`).set({ rosterCount: 1, rosterConfirmed: true });
  await db.doc(`cpMine/${uid}/items/${cid}`).set({ cid, name: '【測試】收尾盃', roles: ['player'], host: '王主辦' });
}

/** 開放未到期的邀請：這場會進入等待（invite_open），工作停在 waiting。 */
async function seedOpenInvite(cid: string, uid: string): Promise<void> {
  await adminDb().doc(`competitions/${cid}/invites/iv_open`).set({
    createdBy: actorHash(cid, uid), status: 'open', role: 'coHost',
    expiresAt: Timestamp.fromMillis(Date.now() + 3 * DAY), createdAt: Timestamp.fromMillis(Date.now() - DAY)
  });
}

/** 時間戳換成 <ts>、pseudo／ccKey 的隨機值換成 <rand>，其餘原樣，用來逐欄位比對。 */
function normalize(v: unknown, key = ''): unknown {
  if (v instanceof Timestamp) return '<ts>';
  if (Array.isArray(v)) return v.map(x => normalize(x));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      out[k] = normalize((v as Record<string, unknown>)[k], k === 'pseudo' || k === 'ccKey' ? 'rand' : key);
    }
    return out;
  }
  if (key === 'rand' && typeof v === 'string') return '<rand>';
  return v;
}

async function jobDoc(uid: string): Promise<unknown> {
  return normalize((await adminDb().doc(`cpRemovalJobs/${removalJobId(uid)}`).get()).data());
}

describe('W9 _global 只加在 account_deleted', () => {
  beforeEach(async () => {
    await resetAll({ isPublic: true });
    await adminDb().doc('cpOwnerConfig/removal').set({ uids: [SUPER_ADMIN.uid] });
  });

  it('self：工作文件與回傳逐欄位和改前相同（不含 _global）', async () => {
    await seedRoot(CID);
    await seedPlayer(CID, TESTER.uid);
    const r = await ok(call(reqRemovalHandler, TESTER, { confirm: 'REMOVE' }));
    expect(normalize(r)).toMatchInlineSnapshot(`
      {
        "processed": 1,
        "status": "done",
        "waiting": [],
      }
    `);
    expect(await jobDoc(TESTER.uid)).toMatchInlineSnapshot(`
      {
        "attempts": 0,
        "counts": {
          "addedByClear": 0,
          "controlDelete": 0,
          "cpMineDelete": 1,
          "entryContactClear": 0,
          "entryRegistrantClear": 0,
          "hostDisplayReset": 0,
          "publicByClear": 0,
          "rosterDeidentify": 0,
          "rosterDelete": 1,
          "staffDelete": 0,
          "staffNameClear": 0,
          "statsNameReplace": 0,
        },
        "doneAt": "<ts>",
        "expireAt": "<ts>",
        "failed": {},
        "kind": "self",
        "lastError": null,
        "lastRunAt": "<ts>",
        "leaseUntil": null,
        "pending": [],
        "requestedAt": "<ts>",
        "status": "done",
        "waiting": {},
      }
    `);
  });

  it('subject_request（完成）：工作文件與回傳逐欄位和改前相同（不含 _global）', async () => {
    await seedRoot(CID);
    await seedPlayer(CID, TESTER2.uid);
    const dr = await ok<{ confirmToken: string }>(call(adminHandler, ADMIN, { uid: TESTER2.uid, reasonCode: 'subject_request', dryRun: true }));
    const r = await ok(call(adminHandler, SUPER_ADMIN, {
      uid: TESTER2.uid, reasonCode: 'subject_request', dryRun: false, confirmToken: dr.confirmToken
    }));
    expect(normalize(r)).toMatchInlineSnapshot(`
      {
        "processed": 1,
        "status": "done",
        "waiting": [],
      }
    `);
    expect(await jobDoc(TESTER2.uid)).toMatchInlineSnapshot(`
      {
        "adminActor": "f3566bb7106c4005",
        "counts": {
          "addedByClear": 0,
          "controlDelete": 0,
          "cpMineDelete": 1,
          "entryContactClear": 0,
          "entryRegistrantClear": 0,
          "hostDisplayReset": 0,
          "publicByClear": 0,
          "rosterDeidentify": 0,
          "rosterDelete": 1,
          "staffDelete": 0,
          "staffNameClear": 0,
          "statsNameReplace": 0,
        },
        "doneAt": "<ts>",
        "expireAt": "<ts>",
        "kind": "admin",
        "lastError": null,
        "lastRunAt": "<ts>",
        "leaseUntil": null,
        "pending": [],
        "reasonCode": "subject_request",
        "requestedAt": "<ts>",
        "status": "done",
      }
    `);
  });

  it('subject_request（等待中）：pending／waiting 與回傳逐欄位和改前相同（不含 _global）', async () => {
    await seedRoot(CID2);
    await seedPlayer(CID2, TESTER2.uid);
    await seedOpenInvite(CID2, TESTER2.uid);
    const dr = await ok<{ confirmToken: string }>(call(adminHandler, ADMIN, { uid: TESTER2.uid, reasonCode: 'subject_request', dryRun: true }));
    const r = await ok(call(adminHandler, SUPER_ADMIN, {
      uid: TESTER2.uid, reasonCode: 'subject_request', dryRun: false, confirmToken: dr.confirmToken
    }, makeDeps()));
    expect(normalize(r)).toMatchInlineSnapshot(`
      {
        "processed": 1,
        "status": "waiting",
        "waiting": [
          {
            "cid": "cp_bbbbbbbbbbbbbbbbbbbb",
            "reason": "invite_open",
          },
        ],
      }
    `);
    expect(await jobDoc(TESTER2.uid)).toMatchInlineSnapshot(`
      {
        "adminActor": "f3566bb7106c4005",
        "ccKey": {
          "cp_bbbbbbbbbbbbbbbbbbbb": "<rand>",
        },
        "counts": {
          "addedByClear": 0,
          "controlDelete": 0,
          "cpMineDelete": 1,
          "entryContactClear": 0,
          "entryRegistrantClear": 0,
          "hostDisplayReset": 0,
          "publicByClear": 0,
          "rosterDeidentify": 0,
          "rosterDelete": 1,
          "staffDelete": 0,
          "staffNameClear": 0,
          "statsNameReplace": 0,
        },
        "kind": "admin",
        "lastRunAt": "<ts>",
        "leaseUntil": null,
        "pending": [],
        "pseudo": {
          "cp_bbbbbbbbbbbbbbbbbbbb": "<rand>",
        },
        "reasonCode": "subject_request",
        "requestedAt": "<ts>",
        "status": "waiting",
        "uid": "tester2",
        "waiting": {
          "cp_bbbbbbbbbbbbbbbbbbbb": [
            "invite_open",
          ],
        },
      }
    `);
  });

  it('account_deleted：_global 排在 pending 尾端（5 場用完單次額度時只剩 _global），續跑後完成', async () => {
    const cids = ['a', 'b', 'c', 'e', 'f'].map(ch => `cp_${ch.repeat(20)}`);
    for (const cid of cids) {
      await seedRoot(cid);
      await seedPlayer(cid, TESTER2.uid);
    }
    const dr = await ok<{ confirmToken: string }>(call(adminHandler, ADMIN, { uid: TESTER2.uid, reasonCode: 'account_deleted', dryRun: true }));
    const r = await ok<{ status: string; processed: number }>(call(adminHandler, SUPER_ADMIN, {
      uid: TESTER2.uid, reasonCode: 'account_deleted', dryRun: false, confirmToken: dr.confirmToken
    }));
    expect(r.processed).toBe(5);
    const ref = adminDb().doc(`cpRemovalJobs/${removalJobId(TESTER2.uid)}`);
    const mid = await ref.get();
    expect(mid.get('pending')).toEqual(['_global']);
    expect(mid.get('status')).toBe('queued');
    expect(mid.get('pseudo._global')).toBeUndefined();

    const r2 = await runRemovalJob(makeDeps(), removalJobId(TESTER2.uid), { maxComps: 5, budgetMs: 40_000 });
    expect(r2.status).toBe('done');
    const after = await ref.get();
    expect(after.get('pending')).toEqual([]);
    expect(after.get('failed')).toBeUndefined();
    expect(after.get('pseudo')).toBeUndefined();
  });
});

// ── purgeGlobals（W9 第 2 項）────────────────────────────────────────
const UID = 'tester3';
const OTHER = 'tester2';
const CID_GONE = `cp_${'g'.repeat(20)}`;
const CID_ORPHAN = `cp_${'h'.repeat(20)}`;
const CID_LIVE = `cp_${'k'.repeat(20)}`;

/** 直接建一份 account_deleted 的排隊工作（只剩 _global），不走確認碼流程。 */
async function queueGlobalJob(uid: string): Promise<string> {
  const jobId = removalJobId(uid);
  await adminDb().doc(`cpRemovalJobs/${jobId}`).set({
    kind: 'admin', uid, reasonCode: 'account_deleted', status: 'queued', pending: ['_global'],
    waiting: {}, failed: {}, leaseUntil: null, requestedAt: Timestamp.now()
  });
  return jobId;
}

async function runJob(jobId: string, deps = makeDeps()) {
  await adminDb().doc(`cpRemovalJobs/${jobId}`).update({ leaseUntil: null });
  return runRemovalJob(deps, jobId, { maxComps: 5, budgetMs: 40_000 });
}

/** 讓 CG reports 查詢回 FAILED_PRECONDITION（模擬器不檢查索引，用包裝模擬正式缺索引）。 */
function depsWithoutReportsIndex() {
  const base = makeDeps();
  const db = base.db;
  const missing = () => {
    const q = {
      where: () => q, limit: () => q, orderBy: () => q,
      get: async () => { throw Object.assign(new Error('9 FAILED_PRECONDITION: The query requires an index.'), { code: 9 }); }
    };
    return q;
  };
  const wrapped = new Proxy(db, {
    get(t, p) {
      if (p === 'collectionGroup') return (id: string) => (id === 'reports' ? missing() : t.collectionGroup(id));
      const v = Reflect.get(t, p);
      return typeof v === 'function' ? v.bind(t) : v;
    }
  });
  return { ...base, db: wrapped } as typeof base;
}

/** 讀到一整頁（size 筆）的查詢後，時鐘跳過時間預算：模擬「掃到一半時間用完」。 */
function clockJumpDeps(pageSize: number) {
  const base = makeDeps();
  let jumped = false;
  const meter = new ReadMeter();
  const add = meter.add.bind(meter);
  meter.add = (n: number) => { if (n === pageSize) jumped = true; add(n); };
  return { ...base, meter, now: () => new Date(Date.now() + (jumped ? 10 * 60_000 : 0)) };
}

/** 退件工作 wj_000～wj_200（201 份，超過一頁 200）；wj_150、wj_200 是本人的已完成工作，其餘無關。 */
async function seedWithdrawJobs(h: string): Promise<void> {
  const db = adminDb();
  const b = db.batch();
  for (let i = 0; i <= 200; i += 1) {
    const id = `wj_${String(i).padStart(3, '0')}`;
    const mine = i === 150 || i === 200;
    b.set(db.doc(`cpWithdrawJobs/${id}`), { cid: CID_LIVE, actor: mine ? h : 'x', notifiedHashes: [], status: 'done' });
  }
  await b.commit();
}

describe('W9 purgeGlobals', () => {
  beforeEach(async () => {
    await resetAll({ isPublic: true });
    await adminDb().doc('cpOwnerConfig/removal').set({ uids: [SUPER_ADMIN.uid] });
  });

  it('各集合：刪除／匿名本人，他人與對照不動；工作完成、游標清掉', async () => {
    const db = adminDb();
    await seedRoot(CID_LIVE);
    // testers、line-throttle
    const uThrottle = `cpLineThrottle/u_${actorHash('line', UID)}`;
    await db.doc(uThrottle).set({ day: '2026-12-15', count: 1 });
    await db.doc(`cpLineThrottle/u_${actorHash('line', OTHER)}`).set({ day: '2026-12-15', count: 1 });
    await db.doc('cpLineThrottle/global').set({ day: '2026-12-15', count: 2 });
    await db.doc(`cpLineThrottle/c_${CID_LIVE}`).set({ lastLineAt: Timestamp.now() });
    // reports：未結案、已結案（含清除佇列）、他人
    const ridMe = `rp_${actorHash(CID_LIVE, UID)}`;
    const ridMe2 = `rp_${actorHash(CID_GONE, UID)}`;
    const ridOther = `rp_${actorHash(CID_LIVE, OTHER)}`;
    await db.doc(`competitions/${CID_LIVE}/reports/${ridMe}`).set({ reporterUid: UID, reason: 'fake', detail: '內容甲', status: 'open' });
    await db.doc(`competitions/${CID_LIVE}/reports/${ridOther}`).set({ reporterUid: OTHER, reason: 'fake', detail: '內容乙', status: 'open' });
    await db.doc(`competitions/${CID_GONE}/reports/${ridMe2}`).set({ reporterUid: UID, reason: 'fake', detail: '內容丙', status: 'resolved' });
    await db.doc(`cpReportPurge/${CID_GONE}_${ridMe2}`).set({ cid: CID_GONE, rid: ridMe2, purgeAt: Timestamp.now() });
    // withdraw-jobs
    const hLive = actorHash(CID_LIVE, UID);
    const hOther = actorHash(CID_LIVE, OTHER);
    await db.doc('cpWithdrawJobs/wj_done_me').set({ cid: CID_LIVE, actor: 'x', notifiedHashes: [hLive, hOther], status: 'done' });
    await db.doc('cpWithdrawJobs/wj_done_other').set({ cid: CID_LIVE, actor: hOther, notifiedHashes: [hOther], status: 'done' });
    await db.doc('cpWithdrawJobs/wj_run_me').set({ cid: CID_LIVE, actor: hLive, notifiedHashes: [hLive, hOther], status: 'running' });
    await db.doc('cpWithdrawJobs/wj_linked').set({ cid: CID_LIVE, actor: hLive, notifiedHashes: [], status: 'done' });
    await db.doc(`competitions/${CID_LIVE}`).update({ withdrawJob: { id: 'wj_linked', cause: 'unpublished', dvIds: [] } });
    // cpDeleteCleanup（賽事已刪）＋ cpMine；孤兒 cpMine；存在賽事的 cpMine 不動
    await db.doc(`cpDeleteCleanup/${CID_GONE}`).set({ uids: [UID, OTHER] });
    await db.doc(`cpMine/${UID}/items/${CID_GONE}`).set({ cid: CID_GONE, roles: ['player'] });
    await db.doc(`cpMine/${OTHER}/items/${CID_GONE}`).set({ cid: CID_GONE, roles: ['player'] });
    await db.doc(`cpMine/${UID}/items/${CID_ORPHAN}`).set({ cid: CID_ORPHAN, roles: ['rep'] });
    await db.doc(`cpMine/${UID}/items/${CID_LIVE}`).set({ cid: CID_LIVE, roles: ['scorer'] });

    const jobId = await queueGlobalJob(UID);
    const r = await runJob(jobId);
    expect(r.status).toBe('done');

    expect((await db.doc(`cpConfig/launch/testers/${UID}`).get()).exists).toBe(false);
    expect((await db.doc(`cpConfig/launch/testers/${OTHER}`).get()).exists).toBe(true);
    expect((await db.doc(uThrottle).get()).exists).toBe(false);
    expect((await db.doc(`cpLineThrottle/u_${actorHash('line', OTHER)}`).get()).exists).toBe(true);
    expect((await db.doc('cpLineThrottle/global').get()).get('count')).toBe(2);
    expect((await db.doc(`cpLineThrottle/c_${CID_LIVE}`).get()).exists).toBe(true);

    const rMe = await db.doc(`competitions/${CID_LIVE}/reports/${ridMe}`).get();
    expect(rMe.get('reporterUid')).toBeNull();
    expect(rMe.get('reporterRemovedAt')).toBeInstanceOf(Timestamp);
    expect(rMe.get('detail')).toBe('內容甲');
    expect(rMe.get('status')).toBe('open');
    const rMe2 = await db.doc(`competitions/${CID_GONE}/reports/${ridMe2}`).get();
    expect(rMe2.get('reporterUid')).toBeNull();
    expect(rMe2.get('detail')).toBe('內容丙');
    expect((await db.doc(`cpReportPurge/${CID_GONE}_${ridMe2}`).get()).exists).toBe(true);
    expect((await db.doc(`competitions/${CID_LIVE}/reports/${ridOther}`).get()).get('reporterUid')).toBe(OTHER);

    expect((await db.doc('cpWithdrawJobs/wj_done_me').get()).exists).toBe(false);
    expect((await db.doc('cpWithdrawJobs/wj_done_other').get()).data()).toEqual({ cid: CID_LIVE, actor: hOther, notifiedHashes: [hOther], status: 'done' });
    const run = (await db.doc('cpWithdrawJobs/wj_run_me').get()).data()!;
    expect(run.status).toBe('running');
    expect(run.actor).toMatch(/^[0-9a-f]{16}$/);
    expect(run.actor).not.toBe(hLive);
    expect(run.notifiedHashes).toEqual([hOther]);
    const linked = (await db.doc('cpWithdrawJobs/wj_linked').get()).data()!;
    expect(linked.actor).not.toBe(hLive);

    expect((await db.doc(`cpMine/${UID}/items/${CID_GONE}`).get()).exists).toBe(false);
    expect((await db.doc(`cpMine/${OTHER}/items/${CID_GONE}`).get()).exists).toBe(true);
    expect((await db.doc(`cpDeleteCleanup/${CID_GONE}`).get()).get('uids')).toEqual([OTHER]);
    expect((await db.doc(`cpMine/${UID}/items/${CID_ORPHAN}`).get()).exists).toBe(false);
    expect((await db.doc(`cpMine/${UID}/items/${CID_LIVE}`).get()).exists).toBe(true);

    const job = await db.doc(`cpRemovalJobs/${jobId}`).get();
    expect(job.get('globalCursor')).toBeUndefined();
    expect(job.get('pending')).toEqual([]);
    expect(job.get('failed')).toEqual({});

    // 重跑冪等：再排一次也完成、不動他人
    await db.doc(`cpRemovalJobs/${jobId}`).update({ uid: UID, status: 'queued', pending: ['_global'] });
    expect((await runJob(jobId)).status).toBe('done');
    expect((await db.doc('cpWithdrawJobs/wj_run_me').get()).get('notifiedHashes')).toEqual([hOther]);
    expect((await db.doc(`cpDeleteCleanup/${CID_GONE}`).get()).get('uids')).toEqual([OTHER]);
  });

  it('刪賽卡住（賽事根還在）：其他項照做，記 DELETE_STUCK；失敗 3 次轉 error、uid 保留', async () => {
    const db = adminDb();
    await seedRoot(CID_LIVE);
    await db.doc(`competitions/${CID_LIVE}`).update({ hidden: true, deletingAt: Timestamp.now() });
    await db.doc(`cpDeleteCleanup/${CID_LIVE}`).set({ uids: [UID] });
    await db.doc(`cpMine/${UID}/items/${CID_ORPHAN}`).set({ cid: CID_ORPHAN, roles: ['rep'] });
    const jobId = await queueGlobalJob(UID);

    await runJob(jobId);
    let job = await db.doc(`cpRemovalJobs/${jobId}`).get();
    expect(job.get('failed._global')).toEqual({ reason: 'DELETE_STUCK', attempts: 1 });
    expect(job.get('pending')).toEqual(['_global']);
    expect((await db.doc(`cpConfig/launch/testers/${UID}`).get()).exists).toBe(false);
    expect((await db.doc(`cpMine/${UID}/items/${CID_ORPHAN}`).get()).exists).toBe(false);
    expect((await db.doc(`cpDeleteCleanup/${CID_LIVE}`).get()).get('uids')).toEqual([UID]);

    await runJob(jobId);
    await runJob(jobId);
    job = await db.doc(`cpRemovalJobs/${jobId}`).get();
    expect(job.get('failed._global')).toEqual({ reason: 'DELETE_STUCK', attempts: 3 });
    expect(job.get('status')).toBe('error');
    expect(job.get('lastError')).toBe('DELETE_STUCK');
    expect(job.get('uid')).toBe(UID);
  });

  it('檢舉缺集合群組索引（FAILED_PRECONDITION）：不略過，記 REPORTS_INDEX_MISSING；失敗 3 次轉 error', async () => {
    const db = adminDb();
    await seedRoot(CID_LIVE);
    const rid = `rp_${actorHash(CID_LIVE, UID)}`;
    await db.doc(`competitions/${CID_LIVE}/reports/${rid}`).set({ reporterUid: UID, reason: 'fake', detail: 'x', status: 'open' });
    const jobId = await queueGlobalJob(UID);

    for (let i = 1; i <= 3; i += 1) {
      await runJob(jobId, depsWithoutReportsIndex());
      const job = await db.doc(`cpRemovalJobs/${jobId}`).get();
      expect(job.get('failed._global')).toEqual({ reason: 'REPORTS_INDEX_MISSING', attempts: i });
    }
    const job = await db.doc(`cpRemovalJobs/${jobId}`).get();
    expect(job.get('status')).toBe('error');
    expect(job.get('lastError')).toBe('REPORTS_INDEX_MISSING');
    expect(job.get('uid')).toBe(UID);
    // 其他項照做；檢舉仍是本人（沒有被當成處理完）
    expect((await db.doc(`cpConfig/launch/testers/${UID}`).get()).exists).toBe(false);
    expect((await db.doc(`competitions/${CID_LIVE}/reports/${rid}`).get()).get('reporterUid')).toBe(UID);
  });

  it('檢舉分頁：前 100 筆都是路徑不符的同名集合，仍往後翻到賽事檢舉（顧問 §3.1841 第 1 項）', async () => {
    const db = adminDb();
    await seedRoot(CID_LIVE);
    // 路徑排在 competitions/ 之前、集合名稱同為 reports、reporterUid 也是本人：查得到但不能改
    const b = db.batch();
    for (let i = 0; i < 100; i += 1) {
      b.set(db.doc(`aaaOther/x/reports/r${String(i).padStart(3, '0')}`), { reporterUid: UID, detail: 'n' });
    }
    await b.commit();
    const rid = `rp_${actorHash(CID_LIVE, UID)}`;
    await db.doc(`competitions/${CID_LIVE}/reports/${rid}`).set({ reporterUid: UID, reason: 'fake', detail: 'x', status: 'open' });
    const jobId = await queueGlobalJob(UID);

    expect((await runJob(jobId)).status).toBe('done');
    expect((await db.doc(`competitions/${CID_LIVE}/reports/${rid}`).get()).get('reporterUid')).toBeNull();
    expect((await db.doc('aaaOther/x/reports/r000').get()).get('reporterUid')).toBe(UID);
    expect((await db.doc('aaaOther/x/reports/r099').get()).get('reporterUid')).toBe(UID);
    expect((await db.doc(`cpRemovalJobs/${jobId}`).get()).get('globalCursor')).toBeUndefined();
  });

  it('退件工作掃到一半時間用完：記游標，下一輪從游標接著掃（游標前新加的不會被掃）', async () => {
    const db = adminDb();
    await seedRoot(CID_LIVE);
    const h = actorHash(CID_LIVE, UID);
    await seedWithdrawJobs(h);
    const jobId = await queueGlobalJob(UID);

    await runJob(jobId, clockJumpDeps(200));
    let job = await db.doc(`cpRemovalJobs/${jobId}`).get();
    expect(job.get('globalCursor.withdrawAfter')).toBe('wj_199');
    expect(job.get('pending')).toEqual(['_global']);
    expect(job.get('status')).toBe('queued');
    expect((await db.doc('cpWithdrawJobs/wj_150').get()).exists).toBe(false);
    expect((await db.doc('cpWithdrawJobs/wj_200').get()).exists).toBe(true);

    // 游標之前新加一份本人的：照游標接著掃就不會碰到
    await db.doc('cpWithdrawJobs/wj_0000x').set({ cid: CID_LIVE, actor: h, notifiedHashes: [], status: 'done' });
    expect((await runJob(jobId)).status).toBe('done');
    expect((await db.doc('cpWithdrawJobs/wj_200').get()).exists).toBe(false);
    expect((await db.doc('cpWithdrawJobs/wj_0000x').get()).exists).toBe(true);
    job = await db.doc(`cpRemovalJobs/${jobId}`).get();
    expect(job.get('globalCursor')).toBeUndefined();
  });

  it('cpMine 孤兒掃到一半時間用完：記游標，下一輪從游標接著掃', async () => {
    const db = adminDb();
    const b = db.batch();
    for (let i = 0; i <= 100; i += 1) {
      b.set(db.doc(`cpMine/${UID}/items/cp_m${String(i).padStart(3, '0')}${'x'.repeat(16)}`), { roles: ['player'] });
    }
    await b.commit();
    const jobId = await queueGlobalJob(UID);

    await runJob(jobId, clockJumpDeps(100));
    let job = await db.doc(`cpRemovalJobs/${jobId}`).get();
    expect(job.get('globalCursor.mineAfter')).toBe(`cp_m099${'x'.repeat(16)}`);
    expect(job.get('globalCursor.withdrawDone')).toBe(true);
    expect(job.get('status')).toBe('queued');
    expect((await db.doc(`cpMine/${UID}/items/cp_m000${'x'.repeat(16)}`).get()).exists).toBe(false);
    expect((await db.doc(`cpMine/${UID}/items/cp_m100${'x'.repeat(16)}`).get()).exists).toBe(true);

    const before = `cp_m000a${'x'.repeat(15)}`;
    await db.doc(`cpMine/${UID}/items/${before}`).set({ roles: ['player'] });
    expect((await runJob(jobId)).status).toBe('done');
    expect((await db.doc(`cpMine/${UID}/items/cp_m100${'x'.repeat(16)}`).get()).exists).toBe(false);
    expect((await db.doc(`cpMine/${UID}/items/${before}`).get()).exists).toBe(true);
    job = await db.doc(`cpRemovalJobs/${jobId}`).get();
    expect(job.get('globalCursor')).toBeUndefined();
  });

  it('掃到一半時重新執行（管理員再執行帳號刪除）：游標作廢、從頭掃', async () => {
    const db = adminDb();
    await seedRoot(CID_LIVE);
    const h = actorHash(CID_LIVE, UID);
    await seedWithdrawJobs(h);
    const jobId = await queueGlobalJob(UID);
    await runJob(jobId, clockJumpDeps(200));
    expect((await db.doc(`cpRemovalJobs/${jobId}`).get()).get('globalCursor.withdrawAfter')).toBe('wj_199');

    await db.doc('cpWithdrawJobs/wj_0000x').set({ cid: CID_LIVE, actor: h, notifiedHashes: [], status: 'done' });
    const dr = await ok<{ confirmToken: string }>(call(adminHandler, ADMIN, { uid: UID, reasonCode: 'account_deleted', dryRun: true }));
    const r = await ok<{ status: string }>(call(adminHandler, SUPER_ADMIN, {
      uid: UID, reasonCode: 'account_deleted', dryRun: false, confirmToken: dr.confirmToken
    }));
    expect(r.status).toBe('done');
    expect((await db.doc('cpWithdrawJobs/wj_0000x').get()).exists).toBe(false);
    expect((await db.doc('cpWithdrawJobs/wj_200').get()).exists).toBe(false);
  });

  it('試算摘要：account_deleted 列出全站收尾；subject_request 不列', async () => {
    const db = adminDb();
    await seedRoot(CID_LIVE);
    await seedPlayer(CID_LIVE, UID);
    await db.doc(`cpLineThrottle/u_${actorHash('line', UID)}`).set({ day: '2026-12-15', count: 1 });
    await db.doc(`competitions/${CID_LIVE}/reports/rp_x`).set({ reporterUid: UID, reason: 'fake', detail: 'x', status: 'open' });
    await db.doc(`cpDeleteCleanup/${CID_GONE}`).set({ uids: [UID] });
    type Sum = { collections: Array<{ path: string; op: string; count: number }>; warnings: string[] };
    const ad = await ok<Sum>(call(adminHandler, ADMIN, { uid: UID, reasonCode: 'account_deleted', dryRun: true }));
    expect(ad.collections).toEqual(expect.arrayContaining([
      { path: 'cpConfig/launch/testers/{uid}', op: 'delete', count: 1 },
      { path: 'cpLineThrottle/u_{hash}', op: 'delete', count: 1 },
      { path: 'cpDeleteCleanup', op: 'update', count: 1 },
      { path: 'competitions/*/reports', op: 'update', count: 1 },
      { path: 'cpWithdrawJobs', op: 'scan', count: 0 }
    ]));
    expect(ad.warnings).toEqual([]);
    const sr = await ok<Sum>(call(adminHandler, ADMIN, { uid: UID, reasonCode: 'subject_request', dryRun: true }));
    const paths = sr.collections.map(c => c.path);
    for (const p of ['cpConfig/launch/testers/{uid}', 'cpLineThrottle/u_{hash}', 'cpDeleteCleanup', 'competitions/*/reports', 'cpWithdrawJobs']) {
      expect(paths).not.toContain(p);
    }
  });
});

// ── removal-jobs.expireAt（W9 第 3 項）──────────────────────────────
const KEEP_MS = 30 * DAY;

function expireMs(snap: DocumentSnapshot): number | undefined {
  const v = snap.get('expireAt');
  return v instanceof Timestamp ? v.toMillis() : undefined;
}

describe('W9 cpRemovalJobs.expireAt', () => {
  beforeEach(async () => {
    await resetAll({ isPublic: true });
    await adminDb().doc('cpOwnerConfig/removal').set({ uids: [SUPER_ADMIN.uid] });
  });

  const jobRef = (uid: string) => adminDb().doc(`cpRemovalJobs/${removalJobId(uid)}`);

  it('完成時寫 expireAt＝完成時間＋30 天；試算新建的文件也寫', async () => {
    await seedRoot(CID);
    await seedPlayer(CID, TESTER.uid);
    const t0 = Date.now();
    await ok(call(reqRemovalHandler, TESTER, { confirm: 'REMOVE' }));
    const done = await jobRef(TESTER.uid).get();
    expect(done.get('status')).toBe('done');
    const ms = expireMs(done)!;
    expect(ms).toBeGreaterThanOrEqual(t0 + KEEP_MS);
    expect(ms).toBeLessThanOrEqual(Date.now() + KEEP_MS);

    const t1 = Date.now();
    await ok(call(adminHandler, ADMIN, { uid: TESTER2.uid, reasonCode: 'subject_request', dryRun: true }));
    const dr = await jobRef(TESTER2.uid).get();
    expect(dr.get('status')).toBe('done');
    expect(expireMs(dr)!).toBeGreaterThanOrEqual(t1 + KEEP_MS);
  });

  it('試算不碰進行中的工作（waiting 不寫 expireAt）', async () => {
    await seedRoot(CID2);
    await seedPlayer(CID2, TESTER.uid);
    await seedOpenInvite(CID2, TESTER.uid);
    await ok(call(reqRemovalHandler, TESTER, { confirm: 'REMOVE' }));
    expect((await jobRef(TESTER.uid).get()).get('status')).toBe('waiting');
    await ok(call(adminHandler, ADMIN, { uid: TESTER.uid, reasonCode: 'subject_request', dryRun: true }));
    expect(expireMs(await jobRef(TESTER.uid).get())).toBeUndefined();
  });

  it('轉回 queued ①：adminRemoveUserData 執行清掉 expireAt', async () => {
    await seedRoot(CID);
    await seedPlayer(CID, TESTER.uid);
    await ok(call(reqRemovalHandler, TESTER, { confirm: 'REMOVE' }));
    expect(expireMs(await jobRef(TESTER.uid).get())).toBeDefined();
    // 新的一場（停在等待），讓執行後的工作不會又完成而重寫 expireAt
    await seedRoot(CID2);
    await seedPlayer(CID2, TESTER.uid);
    await seedOpenInvite(CID2, TESTER.uid);
    const dr = await ok<{ confirmToken: string }>(call(adminHandler, ADMIN, { uid: TESTER.uid, reasonCode: 'subject_request', dryRun: true }));
    expect(expireMs(await jobRef(TESTER.uid).get())).toBeDefined();
    await ok(call(adminHandler, SUPER_ADMIN, {
      uid: TESTER.uid, reasonCode: 'subject_request', dryRun: false, confirmToken: dr.confirmToken
    }));
    const after = await jobRef(TESTER.uid).get();
    expect(after.get('status')).toBe('waiting');
    expect(after.get('expireAt')).toBeUndefined();
  });

  it('轉回 queued ②：requestMyDataRemoval 既有工作（update 支路）清掉 expireAt', async () => {
    await seedRoot(CID);
    await seedPlayer(CID, TESTER.uid);
    await ok(call(reqRemovalHandler, TESTER, { confirm: 'REMOVE' }));
    expect(expireMs(await jobRef(TESTER.uid).get())).toBeDefined();
    await seedRoot(CID2);
    await seedPlayer(CID2, TESTER.uid);
    await seedOpenInvite(CID2, TESTER.uid);
    await ok(call(reqRemovalHandler, TESTER, { confirm: 'REMOVE' }, makeDeps(2 * 60_000)));
    const after = await jobRef(TESTER.uid).get();
    expect(after.get('status')).toBe('waiting');
    expect(after.get('expireAt')).toBeUndefined();
  });

  it('轉回 queued ③：requestMyDataRemoval 新建工作（set 支路）不帶 expireAt', async () => {
    await seedRoot(CID2);
    await seedPlayer(CID2, TESTER.uid);
    await seedOpenInvite(CID2, TESTER.uid);
    expect((await jobRef(TESTER.uid).get()).exists).toBe(false);
    await ok(call(reqRemovalHandler, TESTER, { confirm: 'REMOVE' }));
    const after = await jobRef(TESTER.uid).get();
    expect(after.get('status')).toBe('waiting');
    expect(after.get('expireAt')).toBeUndefined();
  });
});
