/**
 * 刪帳號自動觸發賽事庫移除（cpOnRemovalRequest → handleRemovalRequest；顧問 §3.1840，設計頁第 7 節 functions-cp 9 類＋補強 1、2）。
 * 模擬器只起 firestore，觸發器以直接呼叫處理函式模擬（before／after 照平台事件給）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '../test-rules/_harness.js';
import { ADMIN, DAY, MAIN, call, fails, makeDeps, ok, resetAll } from './_cp.js';
import { removalJobId } from '../src/cp/removal-plan.js';
import { ReadMeter, actorHash } from '../src/cp/context.js';
import { adminRemoveUserData } from '../src/cp/removal-actions.js';
import { type Handler } from '../src/cp/callable.js';
import {
  AUTO_ACTOR_PLACEHOLDER,
  AUTO_MAX_ROUNDS,
  RemovalJobBusyError,
  caseHashOf,
  handleRemovalRequest,
  requestIdOf,
  requestLog
} from '../src/cp/removal-request.js';

const UID = 'tester3';
const CASE_ID = 'DR-1215-ABCD';
const SUPER_ADMIN = { uid: 'superadmin', role: 'super_admin' };
const adminHandler: Handler = async (d, c, i) => adminRemoveUserData(d, c, i as Record<string, unknown>);
const cidOf = (ch: string) => `cp_${ch.repeat(20)}`;

const jobRef = () => adminDb().doc(`cpRemovalJobs/${removalJobId(UID)}`);
const reqRef = (id: string) => adminDb().doc(`cpRemovalRequests/${id}`);

async function seedComp(cid: string, uid = UID): Promise<void> {
  const now = Date.now();
  const db = adminDb();
  await db.doc(`competitions/${cid}`).set({
    name: '【測試】自動盃', sport: 'football', hostType: 'personal', hostDisplay: '王主辦',
    visibility: 'public', status: 'published', hidden: false,
    regOpenAt: Timestamp.fromMillis(now - DAY), regCloseAt: Timestamp.fromMillis(now + 10 * DAY),
    firstMatchAt: Timestamp.fromMillis(now + 20 * DAY), lastMatchAt: Timestamp.fromMillis(now + 21 * DAY),
    endedAt: null, rostersLockedAt: null, notices: []
  });
  const plId = `pl_${'b'.repeat(20)}`;
  const enId = `en_${'c'.repeat(20)}`;
  const dvId = `dv_${'d'.repeat(20)}`;
  await db.doc(`competitions/${cid}/roster/${plId}`).set({ displayName: '小明', enId, dvId, number: 10 });
  await db.doc(`competitions/${cid}/rosterPrivate/${plId}`).set({
    uid, realName: '王小明', enId, dvId, teamId: 'club_a', source: 'self', addedByUid: null
  });
  await db.doc(`competitions/${cid}/entries/${enId}`).set({ rosterCount: 1, rosterConfirmed: true });
  await db.doc(`cpMine/${uid}/items/${cid}`).set({ cid, name: '【測試】自動盃', roles: ['player'], host: '王主辦' });
}

/** 主庫申請文件（執行中）；回傳確認時間毫秒。 */
async function seedMainCase(opts: { state?: string; startedMs?: number; caseId?: string } = {}): Promise<number> {
  const startedMs = opts.startedMs ?? Date.now() - 2 * 3600_000;
  await adminDb(MAIN).doc(`accountDeletionRequests/${UID}`).set({
    caseId: opts.caseId ?? CASE_ID, state: opts.state ?? 'executing', executionStartedAt: startedMs
  });
  return startedMs;
}

/** 合法的排入文件（設計頁第 1 節白名單）；寫進 asia-main 並回傳 [reqId, data]。 */
async function seedRequest(confirmedMs: number, patch: Record<string, unknown> = {}, idOverride?: string)
  : Promise<[string, Record<string, unknown>]> {
  const caseHash = caseHashOf(CASE_ID, UID);
  const data: Record<string, unknown> = {
    v: 1, source: 'main_account_deletion', reasonCode: 'account_deleted', uid: UID, caseHash,
    confirmedAt: Timestamp.fromMillis(confirmedMs), requestedAt: Timestamp.now(), status: 'requested',
    expireAt: Timestamp.fromMillis(Date.now() + 30 * DAY), ...patch
  };
  for (const [k, v] of Object.entries(patch)) if (v === undefined) delete data[k];
  const id = idOverride ?? requestIdOf(caseHash);
  await reqRef(id).set(data);
  return [id, data];
}

/** 收集觸發器期間的 log（message＋結構化欄位）。 */
function captureLogs(): { text: () => string } {
  const lines: string[] = [];
  vi.spyOn(requestLog, 'warn').mockImplementation((msg, ctx) => { lines.push(`${msg} ${JSON.stringify(ctx)}`); });
  return { text: () => lines.join('\n') };
}

describe('cpOnRemovalRequest（自動觸發）', () => {
  beforeEach(async () => {
    await resetAll({ isPublic: true });
    await adminDb().doc('cpOwnerConfig/removal').set({ uids: [SUPER_ADMIN.uid] });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('①合法：排入 admin／account_deleted、pending 含 _global、消耗確認碼、清 expireAt；排入文件 queued 且沒有 uid', async () => {
    await seedComp(cidOf('a'));
    // 站長先試算過（工作文件 done＋dryRun＋expireAt）
    const dr = await ok<{ confirmToken: string }>(call(adminHandler, ADMIN, { uid: UID, reasonCode: 'subject_request', dryRun: true }));
    expect((await jobRef().get()).get('expireAt')).toBeInstanceOf(Timestamp);
    const confirmedMs = await seedMainCase();
    const [id, data] = await seedRequest(confirmedMs);

    const r = await handleRemovalRequest(makeDeps(), id, null, data);
    expect(r).toEqual({ outcome: 'ran', queuedNow: true, status: 'done', continued: false });

    const job = await jobRef().get();
    expect(job.get('kind')).toBe('admin');
    expect(job.get('reasonCode')).toBe('account_deleted');
    expect(job.get('adminActor')).toBe(AUTO_ACTOR_PLACEHOLDER);
    expect(job.get('dryRun')).toBeUndefined();
    expect(job.get('status')).toBe('done');
    expect((job.get('requestedAt') as Timestamp).toMillis()).toBeGreaterThan(confirmedMs);
    // 完成後 expireAt 是完成時重寫的（不是試算時那個）；排入當下已清掉，見 ①-2 的 queued 狀態檢查
    const req = await reqRef(id).get();
    expect(req.get('status')).toBe('queued');
    expect(req.get('uid')).toBeUndefined();
    expect(req.get('jobId')).toBe(removalJobId(UID));
    expect(req.get('round')).toBe(1);
    expect((await adminDb().doc(`competitions/${cidOf('a')}/rosterPrivate/pl_${'b'.repeat(20)}`).get()).exists).toBe(false);

    // 舊確認碼作廢
    await fails(call(adminHandler, SUPER_ADMIN, {
      uid: UID, reasonCode: 'subject_request', dryRun: false, confirmToken: dr.confirmToken
    }), 'DRY_RUN_REQUIRED');
  });

  it('①-2 排入當下（跑之前）：pending＝賽事＋_global、expireAt 已清、globalCursor 已清', async () => {
    for (const ch of ['a', 'b', 'c', 'e', 'f', 'h']) await seedComp(cidOf(ch));
    await jobRef().set({ kind: 'admin', status: 'done', pending: [], expireAt: Timestamp.now(), globalCursor: { mineDone: true } });
    const confirmedMs = await seedMainCase();
    const [id, data] = await seedRequest(confirmedMs);
    const r = await handleRemovalRequest(makeDeps(), id, null, data);
    // 6 場＋_global，一輪 5 場跑不完 → 續跑 round 2
    expect(r).toEqual({ outcome: 'ran', queuedNow: true, status: 'partial', continued: true });
    const job = await jobRef().get();
    expect(job.get('status')).toBe('queued');
    expect(job.get('expireAt')).toBeUndefined();
    expect(job.get('globalCursor')).toBeUndefined();
    expect([...(job.get('pending') as string[])].sort()).toEqual([cidOf('h'), '_global'].sort());
    expect((await reqRef(id).get()).get('round')).toBe(2);
  });

  it('②格式不合：每一種都 rejected、不寫工作、正常結束；log 不含 uid', async () => {
    const confirmedMs = await seedMainCase();
    const goodHash = caseHashOf(CASE_ID, UID);
    const cases: Array<[string, Record<string, unknown>, string?]> = [
      ['fields', { extra: 1 }],
      ['fields', { expireAt: undefined }],
      ['version', { v: 2 }],
      ['source', { source: 'other' }],
      ['reason_code', { reasonCode: 'subject_request' }],
      ['status', { status: 'queued' }],
      ['case_hash', { caseHash: goodHash.toUpperCase() }],
      ['req_id', {}, `ad_${'f'.repeat(32)}`],
      ['uid', { uid: 'bad/uid' }],
      ['confirmed_at', { confirmedAt: confirmedMs }],
      ['confirmed_future', { confirmedAt: Timestamp.fromMillis(Date.now() + 3600_000) }],
      ['timestamps', { requestedAt: 'x' }]
    ];
    for (const [reason, patch, idOverride] of cases) {
      const logs = captureLogs();
      const [id, data] = await seedRequest(confirmedMs, patch, idOverride);
      const r = await handleRemovalRequest(makeDeps(), id, null, data);
      expect(r, reason).toEqual({ outcome: 'rejected', reason });
      const req = await reqRef(id).get();
      if (reason !== 'status') {
        expect(req.get('status'), reason).toBe('rejected');
        expect(req.get('reason'), reason).toBe(reason);
        expect(req.get('uid'), reason).toBeUndefined();
      } else {
        // 不是 requested 的不覆寫
        expect(req.get('status')).toBe('queued');
      }
      expect(logs.text()).toContain(id.slice(0, 10));
      expect(logs.text()).not.toContain(UID);
      expect(logs.text()).not.toContain(CASE_ID);
      expect((await jobRef().get()).exists, reason).toBe(false);
      await reqRef(id).delete();
      vi.restoreAllMocks();
    }
  });

  it('rejected 同一次寫入刪掉 uid：文件沒有 uid，status 與原因碼都在（顧問 §3.1843）', async () => {
    const confirmedMs = await seedMainCase({ state: 'completed' });
    const [id, data] = await seedRequest(confirmedMs);
    await handleRemovalRequest(makeDeps(), id, null, data);
    const req = (await reqRef(id).get()).data()!;
    expect(req.uid).toBeUndefined();
    expect(req.status).toBe('rejected');
    expect(req.reason).toBe('main_state');
    expect(req.rejectedAt).toBeInstanceOf(Timestamp);
    // 其餘欄位原樣
    expect(req.caseHash).toBe(data.caseHash);
  });

  it('③主庫回查不符（申請不存在、狀態、確認時間、雜湊）：rejected、不寫工作', async () => {
    const confirmedMs = Date.now() - 3600_000;
    const cases: Array<[string, () => Promise<unknown>]> = [
      ['main_missing', async () => adminDb(MAIN).doc(`accountDeletionRequests/${UID}`).delete()],
      ['main_state', async () => seedMainCase({ state: 'manual_review', startedMs: confirmedMs })],
      ['main_confirmed', async () => seedMainCase({ startedMs: confirmedMs + 1 })],
      ['main_hash', async () => seedMainCase({ startedMs: confirmedMs, caseId: 'DR-1215-WXYZ' })]
    ];
    for (const [reason, prep] of cases) {
      await prep();
      const logs = captureLogs();
      const [id, data] = await seedRequest(confirmedMs);
      expect(await handleRemovalRequest(makeDeps(), id, null, data), reason).toEqual({ outcome: 'rejected', reason });
      expect((await reqRef(id).get()).get('status')).toBe('rejected');
      expect(logs.text()).not.toContain(UID);
      expect((await jobRef().get()).exists).toBe(false);
      await reqRef(id).delete();
      vi.restoreAllMocks();
    }
  });

  it('④事件重送：不會第二次排入，工作 requestedAt 與 adminActor 不變', async () => {
    await seedComp(cidOf('a'));
    await seedComp(cidOf('b'));
    // 開放邀請讓工作停在 waiting，第二次不會因為完成而改寫
    await adminDb().doc(`competitions/${cidOf('b')}/invites/iv_open`).set({
      createdBy: actorHash(cidOf('b'), UID), status: 'open', role: 'coHost',
      expiresAt: Timestamp.fromMillis(Date.now() + 3 * DAY), createdAt: Timestamp.fromMillis(Date.now() - DAY)
    });
    const confirmedMs = await seedMainCase();
    const [id, data] = await seedRequest(confirmedMs);
    const r1 = await handleRemovalRequest(makeDeps(), id, null, data);
    expect(r1.outcome).toBe('ran');
    const at1 = ((await jobRef().get()).get('requestedAt') as Timestamp).toMillis();

    const r2 = await handleRemovalRequest(makeDeps(60_000), id, null, data);
    expect(r2).toMatchObject({ outcome: 'ran', queuedNow: false });
    const job = await jobRef().get();
    expect((job.get('requestedAt') as Timestamp).toMillis()).toBe(at1);
    expect(job.get('adminActor')).toBe(AUTO_ACTOR_PLACEHOLDER);
    expect((await reqRef(id).get()).get('round')).toBe(1);
  });

  it('⑤已有本件確認後人工排入的工作：不重寫，只把排入文件標 queued', async () => {
    const confirmedMs = await seedMainCase();
    const manualAt = Timestamp.fromMillis(confirmedMs + 60_000);
    await jobRef().set({
      kind: 'admin', uid: UID, reasonCode: 'account_deleted', adminActor: 'manual0000000000', status: 'waiting',
      pending: [], waiting: { [cidOf('z')]: ['host_active'] }, failed: {}, leaseUntil: null, requestedAt: manualAt
    });
    const [id, data] = await seedRequest(confirmedMs);
    await handleRemovalRequest(makeDeps(), id, null, data);
    const job = await jobRef().get();
    expect(job.get('adminActor')).toBe('manual0000000000');
    expect((job.get('requestedAt') as Timestamp).toMillis()).toBe(manualAt.toMillis());
    const req = await reqRef(id).get();
    expect(req.get('status')).toBe('queued');
    expect(req.get('uid')).toBeUndefined();
  });

  it('⑥續跑：round 增加才跑；未完成就加 1，到上限停', async () => {
    const jobId = removalJobId(UID);
    const many = 'abcefhkmnpqrs'.split('').map(cidOf);
    await jobRef().set({
      kind: 'admin', uid: UID, reasonCode: 'account_deleted', status: 'queued', pending: many,
      waiting: {}, failed: {}, leaseUntil: null, requestedAt: Timestamp.now()
    });
    const id = requestIdOf(caseHashOf(CASE_ID, UID));
    const queued = (round: number) => ({ v: 1, status: 'queued', jobId, round });
    await reqRef(id).set(queued(AUTO_MAX_ROUNDS - 1));

    // 無關寫入（round 沒變）0 讀直接回
    expect(await handleRemovalRequest(makeDeps(), id, queued(AUTO_MAX_ROUNDS - 1), queued(AUTO_MAX_ROUNDS - 1)))
      .toEqual({ outcome: 'ignored' });

    const r1 = await handleRemovalRequest(makeDeps(), id, queued(AUTO_MAX_ROUNDS - 2), queued(AUTO_MAX_ROUNDS - 1));
    expect(r1).toEqual({ outcome: 'ran', queuedNow: false, status: 'partial', continued: true });
    expect((await reqRef(id).get()).get('round')).toBe(AUTO_MAX_ROUNDS);

    const r2 = await handleRemovalRequest(makeDeps(), id, queued(AUTO_MAX_ROUNDS - 1), queued(AUTO_MAX_ROUNDS));
    expect(r2).toEqual({ outcome: 'ran', queuedNow: false, status: 'partial', continued: false });
    expect((await reqRef(id).get()).get('round')).toBe(AUTO_MAX_ROUNDS);
    expect((await jobRef().get()).get('status')).toBe('queued');
  });

  it('⑦reasonCode 只升不降：自動排入後人工選「本人申請」仍維持帳號刪除；人工選「帳號刪除」重跑允許', async () => {
    await seedComp(cidOf('a'));
    await adminDb().doc(`competitions/${cidOf('a')}/invites/iv_open`).set({
      createdBy: actorHash(cidOf('a'), UID), status: 'open', role: 'coHost',
      expiresAt: Timestamp.fromMillis(Date.now() + 3 * DAY), createdAt: Timestamp.fromMillis(Date.now() - DAY)
    });
    const confirmedMs = await seedMainCase();
    const [id, data] = await seedRequest(confirmedMs);
    await handleRemovalRequest(makeDeps(), id, null, data);
    expect((await jobRef().get()).get('status')).not.toBe('done');

    const dr = await ok<{ confirmToken: string }>(call(adminHandler, ADMIN, { uid: UID, reasonCode: 'subject_request', dryRun: true }));
    await ok(call(adminHandler, SUPER_ADMIN, { uid: UID, reasonCode: 'subject_request', dryRun: false, confirmToken: dr.confirmToken }));
    let job = await jobRef().get();
    expect(job.get('reasonCode')).toBe('account_deleted');
    expect(job.get('kind')).toBe('admin');
    const at1 = (job.get('requestedAt') as Timestamp).toMillis();
    expect(at1).toBeGreaterThan(confirmedMs);

    const dr2 = await ok<{ confirmToken: string }>(call(adminHandler, ADMIN, { uid: UID, reasonCode: 'account_deleted', dryRun: true }));
    await ok(call(adminHandler, SUPER_ADMIN, { uid: UID, reasonCode: 'account_deleted', dryRun: false, confirmToken: dr2.confirmToken }, makeDeps(1000)));
    job = await jobRef().get();
    expect(job.get('reasonCode')).toBe('account_deleted');
    expect((job.get('requestedAt') as Timestamp).toMillis()).toBeGreaterThanOrEqual(at1);
  });

  it('⑦-2 工作已 done 時人工選「本人申請」照原本改成 subject_request（只限未完成才不降）', async () => {
    await jobRef().set({ kind: 'admin', reasonCode: 'account_deleted', status: 'done', pending: [] });
    await seedComp(cidOf('a'));
    const dr = await ok<{ confirmToken: string }>(call(adminHandler, ADMIN, { uid: UID, reasonCode: 'subject_request', dryRun: true }));
    await ok(call(adminHandler, SUPER_ADMIN, { uid: UID, reasonCode: 'subject_request', dryRun: false, confirmToken: dr.confirmToken }));
    expect((await jobRef().get()).get('reasonCode')).toBe('subject_request');
  });

  it('補強 1：確認時間 30 天有效窗（29 天內可排入、超過 30 天 rejected）', async () => {
    const old = Date.now() - 31 * DAY;
    await seedMainCase({ startedMs: old });
    const [id, data] = await seedRequest(old);
    expect(await handleRemovalRequest(makeDeps(), id, null, data)).toEqual({ outcome: 'rejected', reason: 'confirmed_expired' });
    await reqRef(id).delete();

    const ok29 = Date.now() - 29 * DAY;
    await seedMainCase({ startedMs: ok29 });
    const [id2, data2] = await seedRequest(ok29);
    expect((await handleRemovalRequest(makeDeps(), id2, null, data2)).outcome).toBe('ran');
    expect((await reqRef(id2).get()).get('status')).toBe('queued');
  });

  it('補強 2：拒絕一律正常結束；主庫讀取失敗（暫時性）才丟錯，排入文件維持 requested、不寫工作，重試後排入', async () => {
    const confirmedMs = await seedMainCase();
    const [id, data] = await seedRequest(confirmedMs);
    const base = makeDeps();
    const broken = {
      ...base,
      mainDb: { doc: () => ({ get: async () => { throw Object.assign(new Error('14 UNAVAILABLE'), { code: 14 }); } }) }
    } as unknown as typeof base;
    await expect(handleRemovalRequest(broken, id, null, data)).rejects.toThrow('UNAVAILABLE');
    expect((await reqRef(id).get()).get('status')).toBe('requested');
    expect((await jobRef().get()).exists).toBe(false);

    // 平台重試：同一事件再送一次
    const r = await handleRemovalRequest(makeDeps(), id, null, data);
    expect(r.outcome).toBe('ran');
    expect((await reqRef(id).get()).get('status')).toBe('queued');

    // 已 rejected 的重送：不改、不丟錯
    const [id3, data3] = await seedRequest(confirmedMs, { v: 9 }, `ad_${'e'.repeat(32)}`);
    await expect(handleRemovalRequest(makeDeps(), id3, null, data3)).resolves.toEqual({ outcome: 'rejected', reason: 'version' });
    await expect(handleRemovalRequest(makeDeps(), id3, null, data3)).resolves.toEqual({ outcome: 'rejected', reason: 'version' });
    expect((await reqRef(id3).get()).get('status')).toBe('rejected');
  });

  it('P1①：排入那筆更新（requested→queued、round 1，before 沒有 round）不算續跑，回 ignored', async () => {
    const confirmedMs = await seedMainCase();
    const [id, data] = await seedRequest(confirmedMs);
    const meter = new ReadMeter();
    const after = { ...data, status: 'queued', jobId: removalJobId(UID), round: 1, queuedAt: Timestamp.now() };
    delete (after as Record<string, unknown>).uid;
    expect(await handleRemovalRequest(makeDeps(0, meter), id, data, after)).toEqual({ outcome: 'ignored' });
    expect(meter.reads).toBe(0);
    expect((await jobRef().get()).exists).toBe(false);
  });

  it('P1②：租約被占時不消耗輪數，丟可重試錯誤；租約放掉後重送同一事件照常續跑', async () => {
    const jobId = removalJobId(UID);
    const lease = Timestamp.fromMillis(Date.now() + 5 * 60_000);
    await jobRef().set({
      kind: 'admin', uid: UID, reasonCode: 'account_deleted', status: 'queued', pending: [cidOf('a')],
      waiting: {}, failed: {}, leaseUntil: lease, leaseHolder: 'other-holder', requestedAt: Timestamp.now()
    });
    const id = requestIdOf(caseHashOf(CASE_ID, UID));
    const queued = (round: number) => ({ v: 1, status: 'queued', jobId, round });
    await reqRef(id).set(queued(3));
    await expect(handleRemovalRequest(makeDeps(), id, queued(2), queued(3))).rejects.toBeInstanceOf(RemovalJobBusyError);
    expect((await reqRef(id).get()).get('round')).toBe(3);
    const job = await jobRef().get();
    expect(job.get('leaseHolder')).toBe('other-holder');
    expect(job.get('pending')).toEqual([cidOf('a')]);

    // 平台重送同一事件時租約已放掉：照常跑完
    await jobRef().update({ leaseUntil: null });
    const r = await handleRemovalRequest(makeDeps(), id, queued(2), queued(3));
    expect(r).toEqual({ outcome: 'ran', queuedNow: false, status: 'done', continued: false });
  });

  it('P1②-2：Callable 回傳不帶 busy（對外形狀不變）', async () => {
    await jobRef().set({
      kind: 'admin', status: 'queued', pending: [], leaseUntil: Timestamp.fromMillis(Date.now() + 5 * 60_000), leaseHolder: 'x'
    });
    const dr = await ok<{ confirmToken: string }>(call(adminHandler, ADMIN, { uid: UID, reasonCode: 'account_deleted', dryRun: true }));
    const r = await ok<Record<string, unknown>>(call(adminHandler, SUPER_ADMIN, {
      uid: UID, reasonCode: 'account_deleted', dryRun: false, confirmToken: dr.confirmToken
    }));
    expect(r).toEqual({ status: 'partial', processed: 0, waiting: [] });
  });

  it('刪除事件與 uid 刪除等無關寫入：0 讀直接回', async () => {
    const id = `ad_${'0'.repeat(32)}`;
    expect(await handleRemovalRequest(makeDeps(), id, { status: 'queued', round: 1 }, null)).toEqual({ outcome: 'ignored' });
    expect(await handleRemovalRequest(makeDeps(), id, { status: 'queued', round: 1, uid: UID }, { status: 'queued', round: 1 }))
      .toEqual({ outcome: 'ignored' });
  });
});
