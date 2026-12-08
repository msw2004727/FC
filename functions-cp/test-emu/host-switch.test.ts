/**
 * 卡 beC：switchHostToClub 模擬器測試（vitest，Firestore emulator）
 * 被測：cpHost 動作 'switchHostToClub'、acceptInvite 的 INVITE_ISSUER_GONE 防線。
 * 呼叫一律走 call(handleCpHost, who, {...})；結果用 ok／fails。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adminDb, closeClients } from '../test-rules/_harness.js';
import { ReadMeter } from '../src/cp/context.js';
import { handleCpHost } from '../src/cp/host.js';
import { handleCpParticipant } from '../src/cp/participant.js';
import {
  ADMIN, DAY, MAIN, TESTER, TESTER2, TESTER3,
  call, createInput, fails, makeDeps, ok, resetAll,
  type Who
} from './_cp.js';

/**
 * 並行案例用：Firestore 模擬器在兩筆交易互相衝突時，偶爾把落敗的一方回成 gRPC INVALID_ARGUMENT
 * 「Transaction is invalid or closed」（正式環境是 ABORTED，SDK 會自動重試）。這種失敗沒有任何寫入，
 * 所以對那一方重送一次再判斷結果；其他任何失敗照原樣交給斷言，不吞掉。
 */
type Outcome = Awaited<ReturnType<typeof call>>;
async function settleEmuQuirk(out: Outcome, redo: () => ReturnType<typeof call>): Promise<Outcome> {
  const cause = (out as { cause?: { message?: unknown } }).cause;
  if (!out.ok && out.error.reason === 'INTERNAL' && /Transaction is invalid or closed/.test(String(cause?.message ?? ''))) {
    return redo();
  }
  return out;
}

function sw(cid: string, who: Who = TESTER, hostTeamId = 'club_a', deps = makeDeps()) {
  return call(handleCpHost, who, { action: 'switchHostToClub', cid, hostTeamId }, deps);
}

async function createPersonal(over: Record<string, unknown> = {}) {
  return ok<{ cid: string; dvIds: string[] }>(call(handleCpHost, TESTER, createInput(over)));
}

function randId(n: number): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < n; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

const hasCoHostRole = (d: { get: (k: string) => unknown }) => {
  const v = d.get('roles');
  return Array.isArray(v) && (v as string[]).includes('coHost');
};

async function snapshotSubs(cid: string, cols: string[]) {
  const db = adminDb();
  const out: Record<string, unknown> = {};
  for (const col of cols) {
    const snap = await db.collection(`competitions/${cid}/${col}`).get();
    out[col] = snap.docs
      .map(d => ({ id: d.id, data: d.data() }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }
  return out;
}

async function snapshotAll(cid: string, testerUid = 'tester', teamId = 'club_a') {
  const db = adminDb();
  const out = await snapshotSubs(cid, [
    'staff', 'entries', 'entryPrivate', 'rosters', 'rosterPrivate',
    'divisions', 'matches', 'audits', 'invites', 'standings'
  ]);
  const mine = await db.doc(`cpMine/${testerUid}/items/${cid}`).get();
  out.__mine = mine.exists ? { id: mine.id, data: mine.data()! } : null;
  for (const p of [`cpHostQuota/${testerUid}`, `cpHostQuota/t_${teamId}`]) {
    const q = await db.doc(p).get();
    out[`__${p}`] = q.exists ? { id: q.id, data: q.data()! } : null;
  }
  return out;
}

describe('卡 beC：switchHostToClub', () => {
  beforeEach(async () => {
    await resetAll({ isPublic: true });
    const db = adminDb();
    await db.doc('cpClubs/club_b').set({ repUids: ['tester2'], name: '乙隊俱樂部' });
    await db.doc('cpClubs/club_c').set({ repUids: ['tester', 'tester2'], name: '丙隊俱樂部' });
  });
  afterEach(() => closeClients());

  // ──────────────────────────────────────────────────────────────
  // 案例 1：端到端成功
  // ──────────────────────────────────────────────────────────────
  it('案例1：端到端成功：主文件、staff、cpMine、配額、稽核，報隊子集合不變、無 cpOutbox', async () => {
    const created = await createPersonal({
      divisions: [
        { name: '成人組', playersOnField: 5, maxTeams: 4, rosterMin: 1, rosterMax: 5 },
        { name: '青年組', playersOnField: 5, maxTeams: 4, rosterMin: 1, rosterMax: 5 }
      ]
    });
    const cid = created.cid;
    const [dv1, dv2] = created.dvIds;

    // 種 2 組已核准報隊（簡形）
    const db = adminDb();
    await db.doc(`competitions/${cid}/entries/en1`).set({ status: 'approved', teamName: '隊一', divisionId: dv1 });
    await db.doc(`competitions/${cid}/entries/en2`).set({ status: 'approved', teamName: '隊二', divisionId: dv2 });
    await db.doc(`competitions/${cid}/entryPrivate/en1`).set({ contactEmail: 'a@example.com' });
    await db.doc(`competitions/${cid}/entryPrivate/en2`).set({ contactEmail: 'b@example.com' });
    await db.doc(`competitions/${cid}/rosters/en1`).set({ players: [{ name: '甲' }, { name: '乙' }] });
    await db.doc(`competitions/${cid}/rosters/en2`).set({ players: [{ name: '丙' }] });
    await db.doc(`competitions/${cid}/rosterPrivate/en1`).set({ note: 'private1' });
    await db.doc(`competitions/${cid}/rosterPrivate/en2`).set({ note: 'private2' });

    // 1 位協辦（tester2 已有主站 users）
    await ok(call(handleCpHost, TESTER, { action: 'addCoHosts', cid, uids: ['tester2'] }));

    const compBefore = (await db.doc(`competitions/${cid}`).get()).data()!;
    const quotaBefore = (await db.doc('cpHostQuota/tester').get()).data()!;
    const outboxBefore = (await db.collection('cpOutbox').get()).size;
    const subsBefore = await snapshotSubs(cid, ['entries', 'entryPrivate', 'rosters', 'rosterPrivate', 'divisions']);

    const res = await ok<{ cid: string; hostType: string; hostTeamId: string; hostDisplay: string; revokedInviteIds: string[] }>(
      sw(cid)
    );
    expect(res.cid).toBe(cid);
    expect(res.hostType).toBe('club');
    expect(res.hostTeamId).toBe('club_a');
    expect(res.hostDisplay).toBe('甲隊足球俱樂部');
    expect(res.revokedInviteIds).toEqual([]);

    const compAfter = (await db.doc(`competitions/${cid}`).get()).data()!;
    expect(compAfter.hostType).toBe('club');
    expect(compAfter.hostTeamId).toBe('club_a');
    expect(compAfter.hostDisplay).toBe('甲隊足球俱樂部');
    expect(compAfter.coHostCount).toBe(2);
    expect(compAfter.stateVersion).toBe((compBefore.stateVersion as number) + 1);

    const staffTester = (await db.doc(`competitions/${cid}/staff/tester`).get()).data()!;
    expect(staffTester.roles).toEqual(['coHost']);
    expect(staffTester.memberNo).toBe(1);
    // 建賽時寫的主辦暱稱，轉成共同主辦後保留（12-08 F2）
    expect(staffTester.displayName).toBe('代表乙');
    expect(staffTester.expiresAt).toBeNull();

    const mine = (await db.doc(`cpMine/tester/items/${cid}`).get()).data()!;
    expect(mine.roles).toContain('coHost');
    expect(mine.roles).not.toContain('host');
    expect(mine.host).toBe(false);

    const quotaAfter = (await db.doc('cpHostQuota/tester').get()).data()!;
    expect(quotaAfter.activeCids as string[]).not.toContain(cid);
    expect((quotaAfter.recentCreates as unknown[]).length).toBe((quotaBefore.recentCreates as unknown[]).length);

    const teamQuota = (await db.doc('cpHostQuota/t_club_a').get()).data()!;
    expect(teamQuota).toBeDefined();
    expect(teamQuota.lastCreateAt).toBeUndefined();

    const audits = (await db.collection(`competitions/${cid}/audits`)
      .where('action', '==', 'switchHostToClub').get()).docs;
    expect(audits).toHaveLength(1);

    const subsAfter = await snapshotSubs(cid, ['entries', 'entryPrivate', 'rosters', 'rosterPrivate', 'divisions']);
    expect(subsAfter).toEqual(subsBefore);

    const outboxAfter = (await db.collection('cpOutbox').get()).size;
    expect(outboxAfter).toBe(outboxBefore);
  });

  // ──────────────────────────────────────────────────────────────
  // 案例 2：改後權限
  // ──────────────────────────────────────────────────────────────
  it('案例2：改後權限：俱樂部代表可 update／delete、原主辦（代表）可 addCoHosts；代表移出後剩協辦', async () => {
    const cA = (await createPersonal({ name: '【測試】A' })).cid;
    const cB = (await createPersonal({ name: '【測試】B' })).cid;

    // 先把 cA 切到 club_c（tester 與 tester2 都是代表）
    await ok(sw(cA, TESTER, 'club_c'));

    // tester2（非原主辦、代表）可 update
    await ok(call(handleCpHost, TESTER2, { action: 'update', cid: cA, name: '更新後名稱 A' }));

    // tester2（代表）可 delete：另開的 cB 先切到 club_c 然後刪
    await ok(sw(cB, TESTER, 'club_c'));
    await ok(call(handleCpHost, TESTER2, { action: 'delete', cid: cB }));

    // 主站 users/m1, m2
    const m = adminDb(MAIN);
    await m.doc('users/m1').set({ displayName: '會員1' });
    await m.doc('users/m2').set({ displayName: '會員2' });

    // 原主辦 tester 仍為 club_c 代表時可 addCoHosts
    await ok(call(handleCpHost, TESTER, { action: 'addCoHosts', cid: cA, uids: ['m1'] }));

    // 把 club_c.repUids 改成只剩 tester2；tester 只剩 coHost
    await adminDb().doc('cpClubs/club_c').set({ repUids: ['tester2'] }, { merge: true });

    // update 仍可（協辦）
    await ok(call(handleCpHost, TESTER, { action: 'update', cid: cA, name: '協辦也能改名' }));

    // addCoHosts / createInvite(coHost) / delete → NOT_PRIMARY_HOST
    await fails(call(handleCpHost, TESTER, { action: 'addCoHosts', cid: cA, uids: ['m2'] }),
      'NOT_PRIMARY_HOST', 'permission-denied');
    await fails(call(handleCpHost, TESTER, { action: 'createInvite', cid: cA, roles: ['coHost'] }),
      'NOT_PRIMARY_HOST', 'permission-denied');
    await fails(call(handleCpHost, TESTER, { action: 'delete', cid: cA }),
      'NOT_PRIMARY_HOST', 'permission-denied');
  });

  // ──────────────────────────────────────────────────────────────
  // 案例 3：舊邀請
  // ──────────────────────────────────────────────────────────────
  it('案例3：舊邀請：切換前發的協辦邀請被撤銷，殘留 open 亦被 INVITE_ISSUER_GONE 擋；clubRep 邀請可接受', async () => {
    const created = await createPersonal();
    const cid = created.cid;

    // 切換前 TESTER 發協辦邀請
    const iv = await ok<{ ivId: string; code: string }>(
      call(handleCpHost, TESTER, { action: 'createInvite', cid, roles: ['coHost'] })
    );

    // 切換到 club_c
    await ok(sw(cid, TESTER, 'club_c'));

    // 邀請已被 revoked
    const ivDoc = (await adminDb().doc(`competitions/${cid}/invites/${iv.ivId}`).get()).data()!;
    expect(ivDoc.status).toBe('revoked');

    // tester3 接受 → INVITE_REVOKED
    await fails(
      call(handleCpParticipant, TESTER3, { action: 'acceptInvite', cid, ivId: iv.ivId, code: iv.code }),
      'INVITE_REVOKED', 'failed-precondition'
    );

    // 模擬手動修資料殘留：把 status 改回 open
    await adminDb().doc(`competitions/${cid}/invites/${iv.ivId}`).update({ status: 'open' });

    // 殘留 open 仍被 INVITE_ISSUER_GONE 擋（俱樂部賽事、issuer 'host' 的協辦邀請）
    await fails(
      call(handleCpParticipant, TESTER3, { action: 'acceptInvite', cid, ivId: iv.ivId, code: iv.code }),
      'INVITE_ISSUER_GONE', 'failed-precondition'
    );

    // 回歸：切換後 tester2 以 club_c 代表身分發 coHost 邀請、tester3 接受成功
    const iv2 = await ok<{ ivId: string; code: string }>(
      call(handleCpHost, TESTER2, { action: 'createInvite', cid, roles: ['coHost'] })
    );
    const acc = await ok<{ cid: string; roles: string[] }>(
      call(handleCpParticipant, TESTER3, { action: 'acceptInvite', cid, ivId: iv2.ivId, code: iv2.code })
    );
    expect(acc.cid).toBe(cid);
    expect(acc.roles).toContain('coHost');

    // tester3 不因接受邀請而進入 club_c.repUids
    const clubDoc = (await adminDb().doc('cpClubs/club_c').get()).data()!;
    expect(clubDoc.repUids as string[]).not.toContain('tester3');
  });

  // ──────────────────────────────────────────────────────────────
  // 案例 4：並行配額（切換 X ／ 建立 Y 同俱樂部）
  // ──────────────────────────────────────────────────────────────
  it('案例4：並行配額：club_a 已 9 場時同時切換 X 與建立 Y → 恰好一個成功、另一個 CLUB_QUOTA_ACTIVE，最後 10', async () => {
    // 種 9 場進行中 club_a 賽事（adminDb 直種）
    const db = adminDb();
    const b = db.batch();
    for (let i = 0; i < 9; i++) {
      const docId = 'cp_' + randId(20);
      b.set(db.doc(`competitions/${docId}`), {
        hostType: 'club', hostTeamId: 'club_a', endedAt: null, status: 'published',
        name: `種子${i}`, firstMatchAt: new Date(Date.now() + 20 * DAY)
      });
    }
    await b.commit();

    // 建 X（個人賽事）
    const X = (await createPersonal({ name: '【測試】X' })).cid;

    const createY = () => call(handleCpHost, TESTER, createInput({ hostType: 'club', hostTeamId: 'club_a', name: '【測試】Y' }));
    const [swRaw, createRaw] = await Promise.all([sw(X), createY()]);
    const outcomes = [await settleEmuQuirk(swRaw, () => sw(X)), await settleEmuQuirk(createRaw, createY)];
    const successes = outcomes.filter(o => o.ok);
    const failures = outcomes.filter(o => !o.ok);
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);
    if (!failures[0].ok) {
      expect(failures[0].error.reason).toBe('CLUB_QUOTA_ACTIVE');
      expect(failures[0].error.code).toBe('resource-exhausted');
    }

    // 終值：club_a 進行中數＝10
    const activeSnap = await db.collection('competitions')
      .where('hostTeamId', '==', 'club_a').where('endedAt', '==', null).get();
    expect(activeSnap.size).toBe(10);
  });

  // ──────────────────────────────────────────────────────────────
  // 案例 5：並行協辦（切換／addCoHosts）
  // ──────────────────────────────────────────────────────────────
  it('案例5：並行協辦：coHostCount 4（4 協辦）時同時切換與 addCoHosts(加 m5) → 恰好一個成功、另一個 COHOST_LIMIT，終值 5', async () => {
    const cid = (await createPersonal()).cid;
    await ok(call(handleCpHost, TESTER, { action: 'publish', cid }));

    // 主站 users/m1..m5
    const m = adminDb(MAIN);
    const mb = m.batch();
    for (let i = 1; i <= 5; i++) mb.set(m.doc(`users/m${i}`), { displayName: `會員${i}` });
    await mb.commit();

    // 種 4 份協辦 staff 並把主文件 coHostCount 設 4
    const db = adminDb();
    const sb = db.batch();
    for (let i = 1; i <= 4; i++) {
      sb.set(db.doc(`competitions/${cid}/staff/m${i}`), {
        roles: ['coHost'], memberNo: 100 + i, matchIds: [], expiresAt: null, createdAt: new Date()
      });
    }
    await sb.commit();
    await db.doc(`competitions/${cid}`).update({ coHostCount: 4, staffSeq: 105 });

    const addFn = () => call(handleCpHost, TESTER, { action: 'addCoHosts', cid, uids: ['m5'] });
    const [swRaw, addRaw] = await Promise.all([sw(cid), addFn()]);
    const outcomes = [await settleEmuQuirk(swRaw, () => sw(cid)), await settleEmuQuirk(addRaw, addFn)];

    const successes = outcomes.filter(o => o.ok);
    const failures = outcomes.filter(o => !o.ok);
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);
    if (!failures[0].ok) {
      expect(failures[0].error.reason).toBe('COHOST_LIMIT');
      expect(failures[0].error.code).toBe('resource-exhausted');
    }

    // 終值 coHostCount 5，實際 coHost 角色 staff 文件數 5
    const compAfter = (await db.doc(`competitions/${cid}`).get()).data()!;
    expect(compAfter.coHostCount).toBe(5);
    const staffSnap = await db.collection(`competitions/${cid}/staff`).get();
    const coHosts = staffSnap.docs.filter(hasCoHostRole);
    expect(coHosts.length).toBe(5);
  });

  // ──────────────────────────────────────────────────────────────
  // 案例 6：冪等
  // ──────────────────────────────────────────────────────────────
  it('案例6：冪等：成功後再呼叫 HOST_ALREADY_CLUB，stateVersion 不再增加，稽核仍一筆', async () => {
    const cid = (await createPersonal()).cid;
    await ok(sw(cid));
    const sv1 = (await adminDb().doc(`competitions/${cid}`).get()).data()!.stateVersion as number;

    await fails(sw(cid), 'HOST_ALREADY_CLUB', 'failed-precondition');

    const compAfter = (await adminDb().doc(`competitions/${cid}`).get()).data()!;
    expect(compAfter.stateVersion).toBe(sv1);

    const audits = (await adminDb().collection(`competitions/${cid}/audits`)
      .where('action', '==', 'switchHostToClub').get()).docs;
    expect(audits).toHaveLength(1);
  });

  // ──────────────────────────────────────────────────────────────
  // 案例 7：失敗不寫
  // ──────────────────────────────────────────────────────────────
  it('案例7：失敗不寫：協辦 5 位呼叫 COHOST_LIMIT（params.reason switchHost），事前事後快照相同', async () => {
    const cid = (await createPersonal()).cid;
    await ok(call(handleCpHost, TESTER, { action: 'publish', cid }));

    // 種 5 位協辦 staff 並把主文件 coHostCount 設 5
    const db = adminDb();
    const sb = db.batch();
    for (let i = 1; i <= 5; i++) {
      sb.set(db.doc(`competitions/${cid}/staff/m${i}`), {
        roles: ['coHost'], memberNo: 100 + i, matchIds: [], expiresAt: null, createdAt: new Date()
      });
    }
    await sb.commit();
    await db.doc(`competitions/${cid}`).update({ coHostCount: 5, staffSeq: 106 });

    const before = await snapshotAll(cid, 'tester', 'club_a');

    const out = await sw(cid);
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.error.reason).toBe('COHOST_LIMIT');
      expect(out.error.code).toBe('resource-exhausted');
      expect(out.error.params?.reason).toBe('switchHost');
      expect(out.error.params?.max).toBe(5);
      expect(out.error.params?.remaining).toBe(0);
    }

    const after = await snapshotAll(cid, 'tester', 'club_a');
    expect(after).toEqual(before);
  });

  // ──────────────────────────────────────────────────────────────
  // 案例 8：非代表
  // ──────────────────────────────────────────────────────────────
  it('案例8：非代表：切 club_b NOT_CLUB_REP、切 club_noname CLUB_SYNC_PENDING', async () => {
    const cid = (await createPersonal()).cid;
    await fails(sw(cid, TESTER, 'club_b'), 'NOT_CLUB_REP', 'permission-denied');
    await fails(sw(cid, TESTER, 'club_noname'), 'CLUB_SYNC_PENDING', 'failed-precondition');
  });

  // ──────────────────────────────────────────────────────────────
  // 案例 9：首場後
  // ──────────────────────────────────────────────────────────────
  it('案例9：首場後：時鐘撥到首場後 COMPETITION_STARTED；或首場前但已有 live 場次 COMPETITION_STARTED', async () => {
    const cid = (await createPersonal()).cid;

    // 時鐘撥到首場後
    await fails(sw(cid, TESTER, 'club_a', makeDeps(21 * DAY)),
      'COMPETITION_STARTED', 'failed-precondition');

    // 首場前時鐘，但種一場 live 的 match
    const mtId = 'mt_' + 'a'.repeat(20);
    await adminDb().doc(`competitions/${cid}/matches/${mtId}`).set({
      matchId: mtId, status: 'live', score: { home: 0, away: 0 },
      home: { teamId: 'a', name: 'A' }, away: { teamId: 'b', name: 'B' },
      teamIds: ['a', 'b'], finishedAt: null, confirmedAt: null
    });
    await fails(sw(cid), 'COMPETITION_STARTED', 'failed-precondition');
  });

  // ──────────────────────────────────────────────────────────────
  // 案例 10：讀取預算
  // ──────────────────────────────────────────────────────────────
  it('案例10：讀取預算：無邀請時單次切換 reads <= 12', async () => {
    const cid = (await createPersonal()).cid;
    const meter = new ReadMeter();
    await ok(sw(cid, TESTER, 'club_a', makeDeps(0, meter)));
    // 實測值（本機／CI 可能略有差異）：設計 §3.6 預估 9～11＋n（n=0），上限 12 容錯。
    expect(meter.reads).toBeLessThanOrEqual(12);
  });

  // ──────────────────────────────────────────────────────────────
  // 案例 11：管理員不能代辦
  // ──────────────────────────────────────────────────────────────
  it('案例11：管理員不能代辦：ADMIN 呼叫 sw → NOT_PRIMARY_HOST，主文件不變', async () => {
    const cid = (await createPersonal()).cid;
    const before = (await adminDb().doc(`competitions/${cid}`).get()).data()!;

    await fails(sw(cid, ADMIN), 'NOT_PRIMARY_HOST', 'permission-denied');

    const after = (await adminDb().doc(`competitions/${cid}`).get()).data()!;
    expect(after).toEqual(before);
  });
});
