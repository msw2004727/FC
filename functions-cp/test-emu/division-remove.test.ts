/**
 * 刪組與批次退件（定稿 §5）模擬器測試：E14～E21、E23、E24。
 * 用 admin SDK 造大量 entries／roster／cpMine；退件流流程經 host 的 removeDivision 與 continueWithdrawJob。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logger } from 'firebase-functions/v2';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '../test-rules/_harness.js';
import { newId } from '../src/cp/context.js';
import { handleCpHost } from '../src/cp/host.js';
import { handleCpEntry } from '../src/cp/entry.js';
import { runWithdrawJob } from '../src/cp/withdraw-job.js';
import { runDaily } from '../src/cp/daily.js';
import {
  ADMIN, DAY, MAIN, STRANGER, TESTER, TESTER2, TESTER3,
  call, createInput, fails, makeDeps, ok, resetAll
} from './_cp.js';

let cid = '';
let dvId = '';
let dvId2 = '';

const mtId = () => `mt_${Math.random().toString(36).slice(2, 22).padEnd(20, '0')}`;

async function applyAgeLimit() {
  await adminDb().doc('cpConfig/launch').set({ ageNoLimitSkip: true, bannedWords: [] }, { merge: true });
}

/** 用 tester（內部期測試者）建賽＋publish；預設 2 組。 */
async function setupHost(over: Record<string, unknown> = {}, who = TESTER) {
  const c = await ok<{ cid: string; dvIds: string[] }>(call(handleCpHost, who, createInput({
    divisions: [
      { name: '成人組', playersOnField: 5, maxTeams: 8, rosterMin: 1, rosterMax: 5 },
      { name: 'U16', playersOnField: 5, maxTeams: 8, rosterMin: 1, rosterMax: 5 }
    ],
    ...over
  })));
  cid = c.cid; dvId = c.dvIds[0]; dvId2 = c.dvIds[1];
  await ok(call(handleCpHost, who, { action: 'publish', cid }));
  return c;
}

type PlayerSeed = { plId: string; uid?: string | null; name?: string; realName?: string | null };
type EntrySeed = {
  dvId: string; teamId: string; name?: string;
  status: 'pending' | 'approved';
  repUid: string; rosterCount?: number; players?: PlayerSeed[];
};

/** 造報隊＋私檔＋roster＋rosterPrivate＋cpMine，同時更新 division 的 entryCount／approvedCount。 */
async function seedEntries(specs: EntrySeed[]) {
  const db = adminDb();
  const now = Date.now();
  const firstMatchAt = Timestamp.fromMillis(now + 20 * DAY);

  const dvCounts = new Map<string, { k: number; a: number }>();
  for (const s of specs) {
    const c = dvCounts.get(s.dvId) ?? { k: 0, a: 0 };
    c.k += 1;
    if (s.status === 'approved') c.a += 1;
    dvCounts.set(s.dvId, c);
  }
  const dvExisting = new Map<string, { entryCount: number; approvedCount: number }>();
  for (const d of dvCounts.keys()) {
    const s = await db.doc(`competitions/${cid}/divisions/${d}`).get();
    dvExisting.set(d, {
      entryCount: (s.get('entryCount') as number) ?? 0,
      approvedCount: (s.get('approvedCount') as number) ?? 0
    });
  }

  const repEntryIds = new Map<string, string[]>();
  const playerPlIds = new Map<string, string[]>();
  const enIds: string[] = [];

  const b = db.batch();
  for (const s of specs) {
    const enId = newId('en');
    enIds.push(enId);
    const rosterCount = s.rosterCount ?? (s.players?.length ?? 0);
    b.set(db.doc(`competitions/${cid}/entries/${enId}`), {
      dvId: s.dvId, teamId: s.teamId, name: s.name ?? '隊伍', teamLogo: null,
      status: s.status, rosterCount, rosterConfirmed: false,
      unitKey: 'club', regRole: 'rep',
      createdAt: Timestamp.fromMillis(now), updatedAt: Timestamp.fromMillis(now)
    });
    b.set(db.doc(`competitions/${cid}/entryPrivate/${enId}`), {
      dvId: s.dvId, teamId: s.teamId, registeredByUid: s.repUid, regRole: 'rep',
      contactName: '聯絡人', contactPhone: '0912-000-000', paymentStatus: 'none', reviewNote: null
    });
    const repArr = repEntryIds.get(s.repUid);
    if (repArr) repArr.push(enId); else repEntryIds.set(s.repUid, [enId]);

    for (const [idx, p] of (s.players ?? []).entries()) {
      b.set(db.doc(`competitions/${cid}/roster/${p.plId}`), {
        dvId: s.dvId, enId, plId: p.plId, displayName: p.name ?? '球員',
        number: idx + 1, isMinor: false, createdAt: Timestamp.fromMillis(now)
      });
      b.set(db.doc(`competitions/${cid}/rosterPrivate/${p.plId}`), {
        enId, dvId: s.dvId, teamId: s.teamId, uid: p.uid ?? null,
        realName: p.realName ?? null, isMinor: false, ageEligible: true,
        guardianConsent: null, source: 'rep', addedByUid: null,
        createdAt: Timestamp.fromMillis(now)
      });
      if (p.uid) {
        const plArr = playerPlIds.get(p.uid);
        if (plArr) plArr.push(p.plId); else playerPlIds.set(p.uid, [p.plId]);
      }
    }
  }

  for (const [uid, entryIds] of repEntryIds) {
    b.set(db.doc(`cpMine/${uid}/items/${cid}`), {
      cid, name: '賽事名稱', firstMatchAt, category: 'league',
      roles: ['rep'], host: false, entryIds, plIds: [], hidden: false
    });
  }
  for (const [uid, plIds] of playerPlIds) {
    b.set(db.doc(`cpMine/${uid}/items/${cid}`), {
      cid, name: '賽事名稱', firstMatchAt, category: 'league',
      roles: ['player'], host: false, entryIds: [], plIds, hidden: false
    });
  }

  for (const [d, c] of dvCounts) {
    const ex = dvExisting.get(d)!;
    b.update(db.doc(`competitions/${cid}/divisions/${d}`), {
      entryCount: ex.entryCount + c.k,
      approvedCount: ex.approvedCount + c.a
    });
  }

  await b.commit();
  return { enIds, repEntryIds, playerPlIds };
}

/** 造 N 筆 already-withdrawn 的歷史報隊（不影響 division 計數）。 */
async function seedWithdrawnEntries(targetDv: string, teamId: string, n: number, cause?: string) {
  const db = adminDb();
  const now = Date.now();
  const b = db.batch();
  for (let i = 0; i < n; i++) {
    const enId = newId('en');
    b.set(db.doc(`competitions/${cid}/entries/${enId}`), {
      dvId: targetDv, teamId, name: `歷史隊${i}`, teamLogo: null,
      status: 'withdrawn', ...(cause ? { withdrawCause: cause } : {}),
      rosterCount: 0, rosterConfirmed: false, unitKey: 'club', regRole: 'rep',
      createdAt: Timestamp.fromMillis(now - DAY), updatedAt: Timestamp.fromMillis(now - DAY)
    });
    b.set(db.doc(`competitions/${cid}/entryPrivate/${enId}`), {
      dvId: targetDv, teamId, registeredByUid: 'old_rep', regRole: 'rep',
      contactName: '舊', contactPhone: '000', paymentStatus: 'none', reviewNote: null
    });
  }
  await b.commit();
}

async function getOutbox(kind?: string) {
  const snap = await adminDb().collection('cpOutbox').get();
  return snap.docs.map(d => ({ _id: d.id, ...d.data() } as any))
    .filter(o => !kind || o.kind === kind);
}

function hasName(a: Record<string, unknown>, name: string): boolean {
  return a.action === name || a.type === name || a.kind === name || a.event === name;
}

/** 找 cid 底下或頂層 cpAudit 之類可能路徑的稽核。 */
async function getAudits(targetCid: string) {
  const paths = [`competitions/${targetCid}/audits`, `competitions/${targetCid}/auditLog`, `cpAudit`];
  const out: Array<Record<string, unknown>> = [];
  for (const p of paths) {
    try {
      const snap = await adminDb().collection(p).get();
      for (const d of snap.docs) {
        const data = d.data() as Record<string, unknown>;
        if (p === 'cpAudit' && data.cid && data.cid !== targetCid) continue;
        out.push(data);
      }
    } catch { /* skip */ }
  }
  return out;
}

async function getJob(jobId: string) {
  return (await adminDb().doc(`cpWithdrawJobs/${jobId}`).get()).data() as any;
}

/** 分批寫大量文件（每批 <= 400）。 */
async function bulkWrite(items: Array<{ path: string; data: Record<string, unknown> }>) {
  for (let i = 0; i < items.length; i += 400) {
    const b = adminDb().batch();
    for (const it of items.slice(i, i + 400)) b.set(adminDb().doc(it.path), it.data);
    await b.commit();
  }
}

describe('刪組與批次退件（定稿 §5）', () => {
  beforeEach(async () => {
    await resetAll();
    await applyAgeLimit();
  });
  afterEach(() => { vi.restoreAllMocks(); });

  // ===== E14 =====
  it('E14：removeDivision 3 隊（2 pending、1 approved；1 隊有 3 名球員）全 withdrawn、roster 清空、球員 cpMine 清空、報隊者 cpMine 保留、組別搬到 divisionsRemoved、removedDivisions 有名、每位代表一封 outbox', async () => {
    await setupHost();
    const now = Date.now();
    const players = [
      { plId: newId('pl'), uid: 'puid_a', name: '球員A' },
      { plId: newId('pl'), uid: 'puid_b', name: '球員B' },
      { plId: newId('pl'), uid: 'puid_c', name: '球員C' }
    ];
    const { enIds } = await seedEntries([
      { dvId, teamId: 'club_1', status: 'approved', repUid: 'rep1', players },
      { dvId, teamId: 'club_2', status: 'pending', repUid: 'rep2' },
      { dvId, teamId: 'club_3', status: 'pending', repUid: 'rep1' }
    ]);
    // 一些無關的欄位與其他組 entry 作為對照
    const beforeOther = (await adminDb().doc(`competitions/${cid}/divisions/${dvId2}`).get()).data()!;

    const r = await ok<{ cid: string; dvId: string; job: { id: string; done: boolean; processed: number } }>(
      call(handleCpHost, TESTER, { action: 'removeDivision', cid, dvId, ack: true })
    );
    expect(r.cid).toBe(cid);
    expect(r.dvId).toBe(dvId);
    expect(r.job.done).toBe(true);

    // entries 全 withdrawn
    for (const enId of enIds) {
      const e = (await adminDb().doc(`competitions/${cid}/entries/${enId}`).get()).data()!;
      expect(e.status).toBe('withdrawn');
      expect(e.withdrawCause).toBe('divisionRemoved');
      expect(typeof e.withdrawJobId).toBe('string');
      expect(e.withdrawJobId).toBeTruthy();
      expect(e.rosterCount).toBe(0);
    }
    // roster 全刪
    expect((await adminDb().collection(`competitions/${cid}/roster`).get()).size).toBe(0);
    expect((await adminDb().collection(`competitions/${cid}/rosterPrivate`).get()).size).toBe(0);

    // 球員 cpMine 刪除（僅 player 角色）
    for (const u of ['puid_a', 'puid_b', 'puid_c']) {
      const m = await adminDb().doc(`cpMine/${u}/items/${cid}`).get();
      expect(m.exists, `${u} cpMine 應刪除`).toBe(false);
    }
    // 報隊者 cpMine 保留
    const rep1Mine = (await adminDb().doc(`cpMine/rep1/items/${cid}`).get()).data()!;
    expect(rep1Mine).toBeTruthy();
    expect(rep1Mine.entryIds).toEqual(expect.arrayContaining([enIds[0], enIds[2]]));
    const rep2Mine = (await adminDb().doc(`cpMine/rep2/items/${cid}`).get()).data()!;
    expect(rep2Mine).toBeTruthy();
    expect(rep2Mine.entryIds).toContain(enIds[1]);

    // divisionsRemoved
    const removed = (await adminDb().doc(`competitions/${cid}/divisionsRemoved/${dvId}`).get()).data()!;
    expect(removed).toBeTruthy();
    expect(removed.name).toBe('成人組');
    expect(removed.removedAt).toBeTruthy();
    expect(removed.removeJobId).toBeTruthy();
    // 原組別不存在
    expect((await adminDb().doc(`competitions/${cid}/divisions/${dvId}`).get()).exists).toBe(false);

    // comp.withdrawJob 已刪；removedDivisions
    const comp = (await adminDb().doc(`competitions/${cid}`).get()).data()!;
    expect(comp.withdrawJob).toBeUndefined();
    expect(comp.removedDivisions).toEqual([{ dvId, name: '成人組' }]);

    // 每報隊者一封（rep1, rep2 → 2 封）
    const outbox = await getOutbox('cpEntryWithdrawn');
    expect(outbox.length).toBe(2);
    const toUids = outbox.map(o => o.toUid).sort();
    expect(toUids).toEqual(['rep1', 'rep2']);
    for (const o of outbox) {
      expect(o.cause).toBe('divisionRemoved');
      expect(o.channels).toEqual(['inbox']);
      expect(typeof o.divisionName).toBe('string');
      expect(o.divisionName.length).toBeGreaterThan(0);
    }

    // 工作 done
    const job = await getJob(r.job.id);
    expect(job.status).toBe('done');

    // 稽核
    const audits = await getAudits(cid);
    expect(audits.some(a => hasName(a, 'removeDivision'))).toBe(true);
    expect(audits.some(a => hasName(a, 'withdrawJobDone'))).toBe(true);

    // 另一組不受影響
    const other = (await adminDb().doc(`competitions/${cid}/divisions/${dvId2}`).get()).data()!;
    expect(other).toBeTruthy();
    expect(other.entryCount).toBe(beforeOther.entryCount);
    expect(other.approvedCount).toBe(beforeOther.approvedCount);

    // 確保時間沒漂移把首場前 token 拉走（避免死變數警告）
    expect(now).toBeGreaterThan(0);
  });

  // ===== E15 =====
  it('E15：最後一組 → DIVISION_LAST', async () => {
    const c = await ok<{ cid: string; dvIds: string[] }>(call(handleCpHost, TESTER, createInput({
      divisions: [{ name: '唯一組', playersOnField: 5, maxTeams: 4, rosterMin: 1, rosterMax: 5 }]
    })));
    await ok(call(handleCpHost, TESTER, { action: 'publish', cid: c.cid }));
    await fails(call(handleCpHost, TESTER, { action: 'removeDivision', cid: c.cid, dvId: c.dvIds[0], ack: true }), 'DIVISION_LAST');
  });

  it('E15：另一組已標 removingAt（移除中）不算保留的組別 → 刪剩下這組仍 DIVISION_LAST', async () => {
    await setupHost();
    await adminDb().doc(`competitions/${cid}/divisions/${dvId2}`).update({ removingAt: new Date() });
    await fails(call(handleCpHost, TESTER, { action: 'removeDivision', cid, dvId, ack: true }), 'DIVISION_LAST');
    const dv = await adminDb().doc(`competitions/${cid}/divisions/${dvId}`).get();
    expect(dv.exists).toBe(true);
    expect(dv.get('removingAt')).toBeUndefined();
  });

  it('E15：有 schedule（division.schedule 非空）→ DIVISION_SCHEDULED', async () => {
    await setupHost();
    await adminDb().doc(`competitions/${cid}/divisions/${dvId}`).update({ schedule: { mode: 'slot' } });
    await fails(call(handleCpHost, TESTER, { action: 'removeDivision', cid, dvId, ack: true }), 'DIVISION_SCHEDULED');
  });

  it('E15：有 matches 文件（divisionId==dvId）→ DIVISION_SCHEDULED', async () => {
    await setupHost();
    await adminDb().doc(`competitions/${cid}/matches/${mtId()}`).set({ divisionId: dvId, status: 'scheduled' });
    await fails(call(handleCpHost, TESTER, { action: 'removeDivision', cid, dvId, ack: true }), 'DIVISION_SCHEDULED');
  });

  it('E15：ack 不是 true（沒帶或 false）→ ACK_REQUIRED, code invalid-argument', async () => {
    await setupHost();
    await fails(call(handleCpHost, TESTER, { action: 'removeDivision', cid, dvId }), 'ACK_REQUIRED', 'invalid-argument');
    await fails(call(handleCpHost, TESTER, { action: 'removeDivision', cid, dvId, ack: false }), 'ACK_REQUIRED', 'invalid-argument');
  });

  it('E15：已有場次 status:live → COMPETITION_STARTED', async () => {
    await setupHost();
    await adminDb().doc(`competitions/${cid}/matches/${mtId()}`).set({ divisionId: dvId, status: 'live' });
    await fails(call(handleCpHost, TESTER, { action: 'removeDivision', cid, dvId, ack: true }), 'COMPETITION_STARTED');
  });

  it('E15：名單已鎖（rostersLockedAt）→ ROSTERS_LOCKED', async () => {
    await setupHost();
    await adminDb().doc(`competitions/${cid}`).update({ rostersLockedAt: Timestamp.fromMillis(Date.now()) });
    await fails(call(handleCpHost, TESTER, { action: 'removeDivision', cid, dvId, ack: true }), 'ROSTERS_LOCKED');
  });

  it('E15：賽事已結束（endedAt）→ COMPETITION_CLOSED', async () => {
    await setupHost();
    await adminDb().doc(`competitions/${cid}`).update({ endedAt: Timestamp.fromMillis(Date.now()) });
    await fails(call(handleCpHost, TESTER, { action: 'removeDivision', cid, dvId, ack: true }), 'COMPETITION_CLOSED');
  });

  // ===== E16 =====
  it('E16：續跑與重入鎖（hook 第 2 批丟錯 → done:false、組別 still removingAt、報名類回 WITHDRAW_IN_PROGRESS；continueWithdrawJob 完成；站內信不重不漏）', async () => {
    await setupHost();
    // 每隊 rosterCount 40、無真 roster；6 隊 → 123 每隊 vs 420 預算 → 每批約 3 隊
    const specs: EntrySeed[] = [];
    const reps = ['rep1', 'rep2', 'rep3', 'rep4', 'rep1', 'rep2']; // 4 unique
    for (let i = 0; i < 6; i++) specs.push({
      dvId, teamId: `club_${i}`, status: 'pending', repUid: reps[i], rosterCount: 40
    });
    const { enIds } = await seedEntries(specs);

    const badDeps = {
      ...makeDeps(),
      testHooks: { withdrawBatch: async (n: number) => { if (n === 2) throw new Error('boom'); } }
    };

    const r1 = await ok<{ job: { id: string; done: boolean; processed: number } }>(
      call(handleCpHost, TESTER, { action: 'removeDivision', cid, dvId, ack: true }, badDeps)
    );
    expect(r1.job.done).toBe(false);

    // 3 隊退、3 隊仍未退（batch 1 成功、batch 2 擲回）
    const all = await adminDb().collection(`competitions/${cid}/entries`).get();
    const sts = all.docs.map(d => d.get('status'));
    expect(sts.filter(s => s === 'withdrawn').length).toBe(3);
    expect(sts.filter(s => s === 'pending').length).toBe(3);
    // job 已失敗計數 1
    const j = await getJob(r1.job.id);
    expect(j.failCount).toBe(1);
    expect(j.lastFailAt).toBeTruthy();

    // 組別仍存在且 removingAt
    const dv = (await adminDb().doc(`competitions/${cid}/divisions/${dvId}`).get()).data()!;
    expect(dv).toBeTruthy();
    expect(dv.removingAt).toBeTruthy();
    // comp.withdrawJob 存在
    const comp = (await adminDb().doc(`competitions/${cid}`).get()).data()!;
    expect(comp.withdrawJob).toBeTruthy();

    // 報名類入口 → WITHDRAW_IN_PROGRESS
    await fails(call(handleCpEntry, TESTER, { action: 'registerEntry', cid, dvId: dvId2, teamId: 'club_x', contactName: 'X', contactPhone: '0912-000-000' }), 'WITHDRAW_IN_PROGRESS');
    await fails(call(handleCpEntry, TESTER2, { action: 'joinRoster', cid, enId: enIds[0], number: 7, position: 'MF', privacyAck: true }), 'WITHDRAW_IN_PROGRESS');
    await fails(call(handleCpHost, TESTER, { action: 'update', cid, divisions: [{ dvId, name: '改名', playersOnField: 5, maxTeams: 8, rosterMin: 1, rosterMax: 5 }] }), 'WITHDRAW_IN_PROGRESS');
    await fails(call(handleCpHost, TESTER, { action: 'publish', cid }), 'WITHDRAW_IN_PROGRESS');
    await fails(call(handleCpHost, TESTER, { action: 'removeDivision', cid, dvId: dvId2, ack: true }), 'WITHDRAW_IN_PROGRESS');

    // continue 完成
    const r2 = await ok<{ cid: string; done: boolean; processed: number }>(
      call(handleCpHost, TESTER, { action: 'continueWithdrawJob', cid })
    );
    expect(r2.done).toBe(true);

    // 全部 withdrawn
    const all2 = await adminDb().collection(`competitions/${cid}/entries`).get();
    for (const d of all2.docs) expect(d.get('status')).toBe('withdrawn');

    // 站內信總數 = unique reps = 4
    const outbox = await getOutbox('cpEntryWithdrawn');
    expect(outbox.length).toBe(4);
    const uniq = new Set(outbox.map(o => o.toUid));
    expect(uniq.size).toBe(4);

    // 工作已刪 comp.withdrawJob；continueWithdrawJob 空工作冪等回 done:true
    const comp2 = (await adminDb().doc(`competitions/${cid}`).get()).data()!;
    expect(comp2.withdrawJob).toBeUndefined();
    const r3 = await ok<{ done: boolean }>(call(handleCpHost, TESTER, { action: 'continueWithdrawJob', cid }));
    expect(r3.done).toBe(true);

    // STRANGER → NOT_HOST（先讓 stranger 通過內部期閘門）
    await adminDb().doc('cpConfig/launch/testers/stranger').set({ addedAt: new Date() });
    await fails(call(handleCpHost, STRANGER, { action: 'continueWithdrawJob', cid }), 'NOT_HOST');
  });

  // ===== E17 =====
  it('E17：同時兩個 continueWithdrawJob → 結果與單次相同（outbox 總數＝代表數、全 withdrawn、組別只搬一次、無例外）', async () => {
    await setupHost();
    const specs: EntrySeed[] = [];
    const reps = ['rep1', 'rep2', 'rep3', 'rep1', 'rep2'];
    for (let i = 0; i < 5; i++) specs.push({
      dvId, teamId: `club_${i}`, status: 'approved', repUid: reps[i], rosterCount: 5
    });
    await seedEntries(specs);

    // 用 badDeps 先讓 removeDivision 卡在 running（只跑第 1 批、第 2 批失敗）— 這邊改為正常跑但用較小 deadline 先卡住
    const slowDeps = {
      ...makeDeps(),
      testHooks: { withdrawBatch: async (n: number) => { if (n >= 1) { /* 不丟，正常跑 */ } } }
    };
    // 直接先跑一次 continueWithdrawJob（完成）；接著重新造資料測試併發
    // 用簡單情境：先造 job（running），併發跑兩個 continue
    const r0 = await ok<{ job: { id: string; done: boolean } }>(
      call(handleCpHost, TESTER, { action: 'removeDivision', cid, dvId, ack: true }, {
        ...makeDeps(),
        testHooks: { withdrawBatch: async (n: number) => { if (n >= 1) throw new Error('stuck'); } }
      })
    );
    expect(r0.job.done).toBe(false);

    // 併發兩個 continue
    const [a, b] = await Promise.all([
      ok<{ done: boolean }>(call(handleCpHost, TESTER, { action: 'continueWithdrawJob', cid })),
      ok<{ done: boolean }>(call(handleCpHost, TESTER, { action: 'continueWithdrawJob', cid }))
    ]);
    expect(a.done).toBe(true);
    expect(b.done).toBe(true);

    // 全 withdrawn
    const all = await adminDb().collection(`competitions/${cid}/entries`).get();
    for (const d of all.docs) expect(d.get('status')).toBe('withdrawn');

    // 組別只搬一次 → divisionsRemoved 存在 1 份，divisions 不存在
    expect((await adminDb().collection(`competitions/${cid}/divisionsRemoved`).get()).size).toBe(1);
    expect((await adminDb().doc(`competitions/${cid}/divisions/${dvId}`).get()).exists).toBe(false);

    // outbox 總數 = 3 unique reps
    const outbox = await getOutbox('cpEntryWithdrawn');
    expect(outbox.length).toBe(3);

    // 無殘留 withdrawJob
    const comp = (await adminDb().doc(`competitions/${cid}`).get()).data()!;
    expect(comp.withdrawJob).toBeUndefined();
    expect(slowDeps).toBeTruthy(); // 避免未使用警告
  });

  // ===== E18 =====
  it('E18：40 隊×每隊 12 人（部分球員有 uid）→ 多批完成、processed=40、roster 清空、批次 >=2、且 30 名有 uid 球員的 cpMine 已清', async () => {
    await setupHost();
    const now = Date.now();
    const firstMatchAt = Timestamp.fromMillis(now + 20 * DAY);

    type Item = { path: string; data: Record<string, unknown> };
    const items: Item[] = [];
    const repEntryIds = new Map<string, string[]>();
    const playerPlIds = new Map<string, string[]>();
    const enIds: string[] = [];

    for (let i = 0; i < 40; i++) {
      const enId = newId('en');
      enIds.push(enId);
      const rep = `rep${i % 10}`;
      const teamId = `club_${i}`;
      items.push({
        path: `competitions/${cid}/entries/${enId}`,
        data: {
          dvId, teamId, name: `第${i + 1}隊`, teamLogo: null,
          status: 'approved', rosterCount: 12, rosterConfirmed: false,
          unitKey: 'club', regRole: 'rep',
          createdAt: Timestamp.fromMillis(now), updatedAt: Timestamp.fromMillis(now)
        }
      });
      items.push({
        path: `competitions/${cid}/entryPrivate/${enId}`,
        data: {
          dvId, teamId, registeredByUid: rep, regRole: 'rep',
          contactName: '聯絡人', contactPhone: '000', paymentStatus: 'none', reviewNote: null
        }
      });
      const rr = repEntryIds.get(rep);
      if (rr) rr.push(enId); else repEntryIds.set(rep, [enId]);

      // 只有前 10 隊的球員有 uid（30 uid）；其他隊無 roster 檔（節省寫入，但仍計入 rosterCount 觸發多批）
      if (i < 10) {
        for (let j = 0; j < 12; j++) {
          const plId = newId('pl');
          const hasUid = j < 3;
          const uid = hasUid ? `pl_uid_${i}_${j}` : null;
          items.push({
            path: `competitions/${cid}/roster/${plId}`,
            data: {
              dvId, enId, plId, displayName: `球員${j}`, number: j + 1,
              isMinor: false, createdAt: Timestamp.fromMillis(now)
            }
          });
          items.push({
            path: `competitions/${cid}/rosterPrivate/${plId}`,
            data: {
              enId, dvId, teamId, uid, realName: null, isMinor: false,
              ageEligible: true, guardianConsent: null, source: 'rep',
              addedByUid: null, createdAt: Timestamp.fromMillis(now)
            }
          });
          if (uid) {
            const arr = playerPlIds.get(uid);
            if (arr) arr.push(plId); else playerPlIds.set(uid, [plId]);
          }
        }
      }
    }
    // 補 cpMine
    for (const [uid, entryIds] of repEntryIds) {
      items.push({
        path: `cpMine/${uid}/items/${cid}`,
        data: { cid, name: '大賽', firstMatchAt, category: 'league', roles: ['rep'], host: false, entryIds, plIds: [], hidden: false }
      });
    }
    for (const [uid, plIds] of playerPlIds) {
      items.push({
        path: `cpMine/${uid}/items/${cid}`,
        data: { cid, name: '大賽', firstMatchAt, category: 'league', roles: ['player'], host: false, entryIds: [], plIds, hidden: false }
      });
    }
    await bulkWrite(items);
    // 更新組別計數
    await adminDb().doc(`competitions/${cid}/divisions/${dvId}`).update({ entryCount: 40, approvedCount: 40 });

    const batchNos: number[] = [];
    const deps = { ...makeDeps(), testHooks: { withdrawBatch: async (n: number) => { batchNos.push(n); } } };
    const r = await ok<{ job: { id: string; done: boolean; processed: number } }>(
      call(handleCpHost, TESTER, { action: 'removeDivision', cid, dvId, ack: true }, deps)
    );
    expect(r.job.done).toBe(true);
    expect(batchNos.length).toBeGreaterThanOrEqual(2);

    // 全部 withdrawn
    const allE = await adminDb().collection(`competitions/${cid}/entries`).get();
    expect(allE.size).toBe(40);
    for (const d of allE.docs) expect(d.get('status')).toBe('withdrawn');

    // roster 清空
    expect((await adminDb().collection(`competitions/${cid}/roster`).get()).size).toBe(0);
    expect((await adminDb().collection(`competitions/${cid}/rosterPrivate`).get()).size).toBe(0);

    // processed=40
    const j = await getJob(r.job.id);
    expect(j.processed).toBe(40);
    expect(j.status).toBe('done');

    // 30 名有 uid 球員的 cpMine 全清
    for (const [uid, plIds] of playerPlIds) {
      const m = await adminDb().doc(`cpMine/${uid}/items/${cid}`).get();
      expect(m.exists, `${uid} 應無 cpMine（plIds=${plIds.length}）`).toBe(false);
    }
  });

  // ===== E19 =====
  it('E19：被系統退件（withdrawCause:divisionRemoved）的隊重報同組不受 ENTRY_RETRY_LIMIT 影響', async () => {
    await setupHost();
    await seedWithdrawnEntries(dvId, 'club_a', 3, 'divisionRemoved');

    const r = await ok<{ enId: string }>(call(handleCpEntry, TESTER, {
      action: 'registerEntry', cid, dvId, teamId: 'club_a',
      contactName: '代表乙', contactPhone: '0912-000-000'
    }));
    expect(r.enId).toBeTruthy();
    const e = (await adminDb().doc(`competitions/${cid}/entries/${r.enId}`).get()).data()!;
    expect(e.status).toBe('pending');
    expect(e.teamId).toBe('club_a');
  });

  it('E19：3 筆一般撤隊（無 withdrawCause）→ ENTRY_RETRY_LIMIT', async () => {
    await setupHost();
    await seedWithdrawnEntries(dvId, 'club_a', 3);
    await fails(call(handleCpEntry, TESTER, {
      action: 'registerEntry', cid, dvId, teamId: 'club_a',
      contactName: '代表乙', contactPhone: '0912-000-000'
    }), 'ENTRY_RETRY_LIMIT');
  });

  // ===== E20 =====
  it('E20：cpDaily 後備撿起 15 分以前卡住的 running 工作 → 完成；5 分前的不撿；dryRun 只計數不寫', async () => {
    // Case A：old（20 分）→ 撿起完成
    await setupHost();
    await seedEntries([
      { dvId, teamId: 'club_1', status: 'approved', repUid: 'rep1', rosterCount: 2 }
    ]);
    const jobId = newId('wj'); // 只是 id 佔位；cpWithdrawJobs 用 doc() 產生
    const jobRef = adminDb().collection('cpWithdrawJobs').doc();
    const old = Timestamp.fromMillis(Date.now() - 20 * 60_000);
    await jobRef.set({
      cid, cause: 'divisionRemoved', dvIds: [dvId],
      actor: 'stub', actorIsAdmin: false,
      status: 'running', cursor: null, dvIdx: 0, processed: 0,
      notifiedHashes: [], failCount: 0, lastFailAt: null,
      startedAt: old, updatedAt: old
    });
    await adminDb().doc(`competitions/${cid}`).update({
      withdrawJob: { id: jobRef.id, cause: 'divisionRemoved', dvIds: [dvId], at: old }
    });
    await adminDb().doc(`competitions/${cid}/divisions/${dvId}`).update({ removingAt: old });

    const report = await runDaily(makeDeps(), { dryRun: false, max: 10, auditBackfill: false, reportBackfill: false });
    expect(report.withdrawResumed).toBe(1);
    const j = (await jobRef.get()).data()!;
    expect(j.status).toBe('done');
    // 組別搬走
    expect((await adminDb().doc(`competitions/${cid}/divisions/${dvId}`).get()).exists).toBe(false);
    expect((await adminDb().doc(`competitions/${cid}/divisionsRemoved/${dvId}`).get()).exists).toBe(true);

    // Case B：5 分前 → 不撿
    await setupHost();
    await seedEntries([{ dvId, teamId: 'club_1', status: 'approved', repUid: 'rep1', rosterCount: 2 }]);
    const jobRef2 = adminDb().collection('cpWithdrawJobs').doc();
    const recent = Timestamp.fromMillis(Date.now() - 5 * 60_000);
    await jobRef2.set({
      cid, cause: 'divisionRemoved', dvIds: [dvId],
      actor: 'stub', actorIsAdmin: false,
      status: 'running', cursor: null, dvIdx: 0, processed: 0,
      notifiedHashes: [], failCount: 0, lastFailAt: null,
      startedAt: recent, updatedAt: recent
    });
    await adminDb().doc(`competitions/${cid}`).update({
      withdrawJob: { id: jobRef2.id, cause: 'divisionRemoved', dvIds: [dvId], at: recent }
    });
    await adminDb().doc(`competitions/${cid}/divisions/${dvId}`).update({ removingAt: recent });
    const report2 = await runDaily(makeDeps(), { dryRun: false, max: 10, auditBackfill: false, reportBackfill: false });
    expect(report2.withdrawResumed).toBe(0);
    expect((await jobRef2.get()).data()!.status).toBe('running');

    // Case C：dryRun=true → 不寫（job 仍 running、組別仍在、entry 仍 pending/approved）
    await setupHost({}, ADMIN);
    const { enIds: enDry } = await seedEntries([{ dvId, teamId: 'club_1', status: 'approved', repUid: 'rep1', rosterCount: 2 }]);
    const jobRef3 = adminDb().collection('cpWithdrawJobs').doc();
    const old3 = Timestamp.fromMillis(Date.now() - 20 * 60_000);
    await jobRef3.set({
      cid, cause: 'divisionRemoved', dvIds: [dvId],
      actor: 'stub', actorIsAdmin: false,
      status: 'running', cursor: null, dvIdx: 0, processed: 0,
      notifiedHashes: [], failCount: 0, lastFailAt: null,
      startedAt: old3, updatedAt: old3
    });
    await adminDb().doc(`competitions/${cid}`).update({
      withdrawJob: { id: jobRef3.id, cause: 'divisionRemoved', dvIds: [dvId], at: old3 }
    });
    await adminDb().doc(`competitions/${cid}/divisions/${dvId}`).update({ removingAt: old3 });
    await runDaily(makeDeps(), { dryRun: true, max: 10, auditBackfill: false, reportBackfill: false });
    expect((await jobRef3.get()).data()!.status).toBe('running');
    expect((await adminDb().doc(`competitions/${cid}/divisions/${dvId}`).get()).exists).toBe(true);
    expect((await adminDb().doc(`competitions/${cid}/entries/${enDry[0]}`).get()).get('status')).toBe('approved');

    expect(jobId).toBeTruthy();
  });

  it('E20b：cpDaily 後備續跑帶入 cpConfig/launch 的禁用詞（含禁用詞的隊名在站內信只剩 null）', async () => {
    await setupHost();
    await adminDb().doc('cpConfig/launch').set({ bannedWords: ['禁字'] }, { merge: true });
    await seedEntries([
      { dvId, teamId: 'club_1', name: '含禁字隊', status: 'approved', repUid: 'rep1', rosterCount: 2 }
    ]);
    const jobRef = adminDb().collection('cpWithdrawJobs').doc();
    const old = Timestamp.fromMillis(Date.now() - 20 * 60_000);
    await jobRef.set({
      cid, cause: 'divisionRemoved', dvIds: [dvId],
      actor: 'stub', actorIsAdmin: false,
      status: 'running', cursor: null, dvIdx: 0, processed: 0,
      notifiedHashes: [], failCount: 0, lastFailAt: null,
      startedAt: old, updatedAt: old
    });
    await adminDb().doc(`competitions/${cid}`).update({
      withdrawJob: { id: jobRef.id, cause: 'divisionRemoved', dvIds: [dvId], at: old }
    });
    await adminDb().doc(`competitions/${cid}/divisions/${dvId}`).update({ removingAt: old });
    const report = await runDaily(makeDeps(), { dryRun: false, max: 10, auditBackfill: false, reportBackfill: false });
    expect(report.withdrawResumed).toBe(1);
    const outs = await getOutbox('cpEntryWithdrawn');
    expect(outs.length).toBeGreaterThan(0);
    for (const o of outs) {
      expect(JSON.stringify(o)).not.toContain('禁字');
    }
  });

  it('E20c：divisionsRemoved 已有同一工作的封存文件（重跑）→ 不 throw，工作完成且組別刪除、封存文件不被覆寫', async () => {
    await setupHost();
    const jobRef = adminDb().collection('cpWithdrawJobs').doc();
    const old = Timestamp.fromMillis(Date.now() - 20 * 60_000);
    await jobRef.set({
      cid, cause: 'divisionRemoved', dvIds: [dvId2],
      actor: 'stub', actorIsAdmin: false,
      status: 'running', cursor: null, dvIdx: 0, processed: 0,
      notifiedHashes: [], failCount: 0, lastFailAt: null,
      startedAt: old, updatedAt: old
    });
    await adminDb().doc(`competitions/${cid}`).update({
      withdrawJob: { id: jobRef.id, cause: 'divisionRemoved', dvIds: [dvId2], at: old }
    });
    await adminDb().doc(`competitions/${cid}/divisions/${dvId2}`).update({ removingAt: old });
    await adminDb().doc(`competitions/${cid}/divisionsRemoved/${dvId2}`).set({ name: '先前封存', removeJobId: jobRef.id });
    const r = await runWithdrawJob(makeDeps(), cid, jobRef.id, { deadlineMs: Date.now() + 20_000, bannedWords: [] });
    expect(r.done).toBe(true);
    expect((await jobRef.get()).data()!.status).toBe('done');
    expect((await adminDb().doc(`competitions/${cid}/divisions/${dvId2}`).get()).exists).toBe(false);
    expect((await adminDb().doc(`competitions/${cid}/divisionsRemoved/${dvId2}`).get()).get('name')).toBe('先前封存');
  });

  // ===== E23 =====
  it('E23：連續失敗 → failCount 遞增、達到 N=3 記一次 ERROR（只記 cid, jobId）、後續只 warn；之後成功歸零', async () => {
    await setupHost();
    await seedEntries([{ dvId, teamId: 'club_1', status: 'approved', repUid: 'rep1', rosterCount: 3 }]);

    const errorSpy = vi.spyOn(logger, 'error');
    const warnSpy = vi.spyOn(logger, 'warn');

    const throwing = () => ({ ...makeDeps(), testHooks: { withdrawBatch: async () => { throw new Error('boom'); } } });

    const r1 = await ok<{ job: { id: string; done: boolean } }>(
      call(handleCpHost, TESTER, { action: 'removeDivision', cid, dvId, ack: true }, throwing())
    );
    expect(r1.job.done).toBe(false);
    let j = await getJob(r1.job.id);
    expect(j.failCount).toBe(1);
    expect(j.lastFailAt).toBeTruthy();
    expect(errorSpy).not.toHaveBeenCalled();

    await ok(call(handleCpHost, TESTER, { action: 'continueWithdrawJob', cid }, throwing()));
    expect((await getJob(r1.job.id)).failCount).toBe(2);
    expect(errorSpy).not.toHaveBeenCalled();

    await ok(call(handleCpHost, TESTER, { action: 'continueWithdrawJob', cid }, throwing()));
    expect((await getJob(r1.job.id)).failCount).toBe(3);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const call0 = errorSpy.mock.calls[0];
    expect(call0[0]).toBe('[withdrawJob] stuck');
    const ctx = call0[1] as Record<string, unknown>;
    expect(Object.keys(ctx).sort()).toEqual(['cid', 'jobId']);

    await ok(call(handleCpHost, TESTER, { action: 'continueWithdrawJob', cid }, throwing()));
    expect((await getJob(r1.job.id)).failCount).toBe(4);
    expect(errorSpy).toHaveBeenCalledTimes(1);

    // 成功
    await ok(call(handleCpHost, TESTER, { action: 'continueWithdrawJob', cid }));
    j = await getJob(r1.job.id);
    expect(j.status).toBe('done');
    expect(j.failCount).toBe(0);

    expect(warnSpy).toHaveBeenCalled();
  });

  it('E23：成功批次歸零 failCount；之後成功完成', async () => {
    await setupHost();
    // 造 2 批：每隊 rosterCount 40，6 隊
    const specs: EntrySeed[] = [];
    for (let i = 0; i < 6; i++) specs.push({ dvId, teamId: `club_${i}`, status: 'pending', repUid: `rep${i % 4}`, rosterCount: 40 });
    await seedEntries(specs);

    let phase = 'first'; // 第 1 批成功、第 2 批丟
    const mixedDeps = {
      ...makeDeps(),
      testHooks: { withdrawBatch: async (n: number) => { if (phase === 'first' && n === 2) throw new Error('boom'); } }
    };

    const r1 = await ok<{ job: { id: string; done: boolean } }>(
      call(handleCpHost, TESTER, { action: 'removeDivision', cid, dvId, ack: true }, mixedDeps)
    );
    expect(r1.job.done).toBe(false);
    expect((await getJob(r1.job.id)).failCount).toBe(1);

    // 續跑（成功）→ failCount 歸 0、done
    await ok(call(handleCpHost, TESTER, { action: 'continueWithdrawJob', cid }));
    const j = await getJob(r1.job.id);
    expect(j.status).toBe('done');
    expect(j.failCount).toBe(0);
    expect(phase).toBe('first');
  });

  it('E23：人工中止後 runWithdrawJob 不再寫入', async () => {
    await setupHost();
    const { enIds } = await seedEntries([
      { dvId, teamId: 'club_1', status: 'approved', repUid: 'rep1', rosterCount: 3 }
    ]);
    // 用 throwing deps 讓 removeDivision 停在 running
    const justStuck = () => ({ ...makeDeps(), testHooks: { withdrawBatch: async () => { throw new Error('stuck'); } } });
    const r1 = await ok<{ job: { id: string; done: boolean } }>(
      call(handleCpHost, TESTER, { action: 'removeDivision', cid, dvId, ack: true }, justStuck())
    );
    expect(r1.job.done).toBe(false);

    const before = (await adminDb().doc(`competitions/${cid}/entries/${enIds[0]}`).get()).data()!;

    // 人工中止
    await adminDb().runTransaction(async tx => {
      tx.update(adminDb().doc(`cpWithdrawJobs/${r1.job.id}`), { status: 'aborted', updatedAt: FieldValue.serverTimestamp() });
      tx.update(adminDb().doc(`competitions/${cid}`), { withdrawJob: FieldValue.delete() });
      tx.update(adminDb().doc(`competitions/${cid}/divisions/${dvId}`), { removingAt: FieldValue.delete() });
    });

    const rr = await runWithdrawJob(makeDeps(), cid, r1.job.id, { deadlineMs: Date.now() + 30_000, bannedWords: [] });
    expect(rr.done).toBe(true);

    const after = (await adminDb().doc(`competitions/${cid}/entries/${enIds[0]}`).get()).data()!;
    expect(after.status).toBe(before.status);
    expect(after.withdrawCause).toBe(before.withdrawCause ?? undefined);
  });

  it('E23：cpDaily 撿到 failCount>=3 又失敗 → 再次 ERROR（fromDaily）', async () => {
    await setupHost();
    await seedEntries([{ dvId, teamId: 'club_1', status: 'approved', repUid: 'rep1', rosterCount: 2 }]);

    const errorSpy = vi.spyOn(logger, 'error');
    const jobRef = adminDb().collection('cpWithdrawJobs').doc();
    const twenty = Timestamp.fromMillis(Date.now() - 20 * 60_000);
    await jobRef.set({
      cid, cause: 'divisionRemoved', dvIds: [dvId],
      actor: 'stub', actorIsAdmin: false,
      status: 'running', cursor: null, dvIdx: 0, processed: 0,
      notifiedHashes: [], failCount: 3, lastFailAt: twenty,
      startedAt: twenty, updatedAt: twenty
    });
    await adminDb().doc(`competitions/${cid}`).update({
      withdrawJob: { id: jobRef.id, cause: 'divisionRemoved', dvIds: [dvId], at: twenty }
    });
    await adminDb().doc(`competitions/${cid}/divisions/${dvId}`).update({ removingAt: twenty });

    const deps = { ...makeDeps(), testHooks: { withdrawBatch: async () => { throw new Error('boom'); } } };
    await runDaily(deps, { dryRun: false, max: 10, auditBackfill: false, reportBackfill: false });

    // failCount 應 > 3，並在 >3 時（fromDaily）記 ERROR
    const j = (await jobRef.get()).data()!;
    expect(j.failCount).toBeGreaterThanOrEqual(4);
    expect(errorSpy).toHaveBeenCalledWith('[withdrawJob] stuck', expect.objectContaining({ cid, jobId: jobRef.id }));
  });

  // ===== E24 =====
  it('E24：刪組完成後 deleteCompetition（ADMIN）→ divisionsRemoved 子集合被清空', async () => {
    await setupHost();
    await seedEntries([{ dvId, teamId: 'club_1', status: 'approved', repUid: 'rep1', rosterCount: 2 }]);
    await ok(call(handleCpHost, TESTER, { action: 'removeDivision', cid, dvId, ack: true }));
    expect((await adminDb().collection(`competitions/${cid}/divisionsRemoved`).get()).size).toBe(1);

    await ok(call(handleCpHost, ADMIN, { action: 'delete', cid }));
    expect((await adminDb().doc(`competitions/${cid}`).get()).exists).toBe(false);
    expect((await adminDb().collection(`competitions/${cid}/divisionsRemoved`).get()).size).toBe(0);
  });

  it('E24：工作 running 但賽事根文件被 admin 刪 → runWithdrawJob 第 1 步看到不存在 → 標 done + note:compGone', async () => {
    await setupHost();
    await seedEntries([{ dvId, teamId: 'club_1', status: 'approved', repUid: 'rep1', rosterCount: 2 }]);
    const jobRef = adminDb().collection('cpWithdrawJobs').doc();
    const now = Timestamp.now();
    await jobRef.set({
      cid, cause: 'divisionRemoved', dvIds: [dvId],
      actor: 'stub', actorIsAdmin: false,
      status: 'running', cursor: null, dvIdx: 0, processed: 0,
      notifiedHashes: [], failCount: 0, lastFailAt: null,
      startedAt: now, updatedAt: now
    });
    // admin 直接 recursiveDelete 賽事
    await adminDb().recursiveDelete(adminDb().doc(`competitions/${cid}`));

    const r = await runWithdrawJob(makeDeps(), cid, jobRef.id, { deadlineMs: Date.now() + 30_000, bannedWords: [] });
    expect(r.done).toBe(true);
    const j = (await jobRef.get()).data()!;
    expect(j.status).toBe('done');
    expect(j.note).toBe('compGone');
  });

  it('E24：非管理員（tester）在 withdrawJob 存在時 deleteCompetition → WITHDRAW_IN_PROGRESS；ADMIN 可刪', async () => {
    await setupHost();
    // 造 comp.withdrawJob 直接
    const jobRef = adminDb().collection('cpWithdrawJobs').doc();
    const now = Timestamp.now();
    await jobRef.set({
      cid, cause: 'divisionRemoved', dvIds: [dvId],
      actor: 'stub', actorIsAdmin: false,
      status: 'running', cursor: null, dvIdx: 0, processed: 0,
      notifiedHashes: [], failCount: 0, lastFailAt: null,
      startedAt: now, updatedAt: now
    });
    await adminDb().doc(`competitions/${cid}`).update({
      withdrawJob: { id: jobRef.id, cause: 'divisionRemoved', dvIds: [dvId], at: now }
    });

    await fails(call(handleCpHost, TESTER, { action: 'delete', cid }), 'WITHDRAW_IN_PROGRESS');
    await ok(call(handleCpHost, ADMIN, { action: 'delete', cid }));
    expect((await adminDb().doc(`competitions/${cid}`).get()).exists).toBe(false);
  });

  // ===== 另加：工作期間封鎖 =====
  it('另加：withdrawJob 存在時 lockRosters／unlockRosters／setStatus／reviewEntry／withdrawEntry／confirmRoster 皆回 WITHDRAW_IN_PROGRESS', async () => {
    await setupHost();
    const { enIds } = await seedEntries([
      { dvId, teamId: 'club_a', status: 'approved', repUid: 'rep1', rosterCount: 2 }
    ]);
    const enId = enIds[0];

    const jobRef = adminDb().collection('cpWithdrawJobs').doc();
    const now = Timestamp.now();
    await jobRef.set({
      cid, cause: 'divisionRemoved', dvIds: [dvId],
      actor: 'stub', actorIsAdmin: false,
      status: 'running', cursor: null, dvIdx: 0, processed: 0,
      notifiedHashes: [], failCount: 0, lastFailAt: null,
      startedAt: now, updatedAt: now
    });
    await adminDb().doc(`competitions/${cid}`).update({
      withdrawJob: { id: jobRef.id, cause: 'divisionRemoved', dvIds: [dvId], at: now }
    });

    await fails(call(handleCpEntry, TESTER, { action: 'lockRosters', cid }), 'WITHDRAW_IN_PROGRESS');
    await fails(call(handleCpEntry, TESTER, { action: 'unlockRosters', cid, reason: '測試解鎖' }), 'WITHDRAW_IN_PROGRESS');
    await fails(call(handleCpHost, TESTER, { action: 'setStatus', cid, status: 'cancelled', reason: '測試取消' }), 'WITHDRAW_IN_PROGRESS');
    await fails(call(handleCpEntry, TESTER, { action: 'reviewEntry', cid, enId, decision: 'approve' }), 'WITHDRAW_IN_PROGRESS');
    await fails(call(handleCpEntry, TESTER, { action: 'withdrawEntry', cid, enId }), 'WITHDRAW_IN_PROGRESS');
    await fails(call(handleCpEntry, TESTER, { action: 'confirmRoster', cid, enId }), 'WITHDRAW_IN_PROGRESS');
  });
});
