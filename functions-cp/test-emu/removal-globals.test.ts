/**
 * W9 刪除帳號收尾（顧問 §3.1832、§3.1828）：
 * - 只有 account_deleted 在 pending 加虛擬鍵 _global；self、subject_request 的工作文件與回傳逐欄位不變。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '../test-rules/_harness.js';
import { ADMIN, DAY, TESTER, TESTER2, call, makeDeps, ok, resetAll } from './_cp.js';
import { actorHash } from '../src/cp/context.js';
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
