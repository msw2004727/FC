/**
 * 背號第四階段腳本模擬器測試。
 * 每個測試自己種 competitions/{cid}、entries、roster、rosterPrivate、主站 teams/{teamId}.memberMatchData、users/{uid}。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '../test-rules/_harness.js';
import { MAIN, makeDeps, resetAll } from './_cp.js';
import { planBackfill, applyBackfill, restoreBackfill, type BackupRow } from '../src/cp/jersey-backfill.js';

const DAY = 86400_000;
const CID = 'cp_AAAAAAAAAAAAAAAAAAAA';
const EN1 = 'en_AAAAAAAAAAAAAAAAAAAA';
const EN2 = 'en_BBBBBBBBBBBBBBBBBBBB';
const PL1 = 'pl_AAAAAAAAAAAAAAAAAAAA';
const PL2 = 'pl_BBBBBBBBBBBBBBBBBBBB';
const TEAM = 't1';
const U1 = 'u1';
const U2 = 'u2';

async function seedComp(opts: {
  cid?: string;
  rostersLockedAt?: boolean;
  ended?: boolean;
  firstMatchAtMs?: number;
  matches?: Array<{ status: string }>;
} = {}): Promise<string> {
  const cid = opts.cid ?? CID;
  const db = adminDb();
  const now = Date.now();
  await db.doc(`competitions/${cid}`).set({
    name: '測試',
    sport: 'football',
    hostType: 'personal',
    hostDisplay: '測試',
    visibility: 'public',
    status: 'published',
    hidden: false,
    regOpenAt: Timestamp.fromMillis(now - DAY),
    regCloseAt: Timestamp.fromMillis(now + 10 * DAY),
    firstMatchAt: Timestamp.fromMillis(opts.firstMatchAtMs ?? now + 20 * DAY),
    lastMatchAt: Timestamp.fromMillis(now + 21 * DAY),
    endedAt: opts.ended ? Timestamp.fromMillis(now - 1000) : null,
    rostersLockedAt: opts.rostersLockedAt ? Timestamp.fromMillis(now - 1000) : null,
    stateVersion: 1
  });
  if (opts.matches) {
    const c = db.collection(`competitions/${cid}/matches`);
    for (const m of opts.matches) await c.doc().set({ status: m.status });
  }
  return cid;
}

async function seedEntry(cid: string, enId: string, teamId: string, opts: { rosterConfirmed?: boolean } = {}): Promise<void> {
  await adminDb().doc(`competitions/${cid}/entries/${enId}`).set({
    name: '隊',
    teamId,
    dvId: 'dv_AAAAAAAAAAAAAAAAAAAA',
    rosterCount: 0,
    rosterConfirmed: opts.rosterConfirmed === true
  });
}

async function seedPlayer(
  cid: string,
  enId: string,
  teamId: string,
  plId: string,
  opts: {
    number: number | null;
    createdAt: Date;
    uid: string | null;
    source?: string;
    numberSource?: string;
  }
): Promise<void> {
  const db = adminDb();
  await db.doc(`competitions/${cid}/roster/${plId}`).set({
    enId, dvId: 'dv_AAAAAAAAAAAAAAAAAAAA',
    displayName: '員', originalName: '員', nickname: null, nameSource: 'self',
    number: opts.number, position: null, positionText: null, isMinor: false,
    createdAt: Timestamp.fromDate(opts.createdAt), role: 'user'
  });
  const rp: Record<string, unknown> = {
    enId, dvId: 'dv_AAAAAAAAAAAAAAAAAAAA', teamId, uid: opts.uid,
    realName: null, isMinor: false, ageEligible: true, guardianConsent: null,
    ageRuleVer: 0, source: opts.source ?? 'bulk-club',
    createdAt: Timestamp.fromDate(opts.createdAt)
  };
  if (opts.numberSource !== undefined) rp.numberSource = opts.numberSource;
  await db.doc(`competitions/${cid}/rosterPrivate/${plId}`).set(rp);
}

async function seedMain(
  teamId: string,
  jerseys: Record<string, string>,
  users: Record<string, Record<string, unknown>> = {}
): Promise<void> {
  const m = adminDb(MAIN);
  const memberMatchData: Record<string, unknown> = {};
  for (const [uid, j] of Object.entries(jerseys)) memberMatchData[uid] = { jerseyNumber: j };
  await m.doc(`teams/${teamId}`).set({ memberMatchData }, { merge: true });
  for (const [uid, info] of Object.entries(users)) {
    await m.doc(`users/${uid}`).set({ displayName: uid, birthday: '1990/01/01', ...info }, { merge: true });
  }
}

async function snapshotAll(cid: string): Promise<Record<string, unknown>> {
  const db = adminDb();
  const paths = ['entries', 'roster', 'rosterPrivate', 'audits'];
  const out: Record<string, unknown> = {};
  for (const p of paths) {
    const snap = await db.collection(`competitions/${cid}/${p}`).get();
    for (const d of snap.docs) out[`${p}/${d.id}`] = d.data();
  }
  return out;
}

describe('jersey-backfill emu', () => {
  beforeEach(async () => {
    await resetAll();
  });

  it('dry-run 零寫入', async () => {
    await seedComp();
    await seedEntry(CID, EN1, TEAM);
    await seedPlayer(CID, EN1, TEAM, PL1, { number: 5, createdAt: new Date(), uid: U1 });
    await seedMain(TEAM, { [U1]: '7' }, { [U1]: {} });
    const before = await snapshotAll(CID);
    const plan = await planBackfill(makeDeps(), { nowMs: Date.now() });
    expect(plan.totals.changes).toBe(1);
    expect(plan.totals.toClub).toBe(1);
    expect(plan.totals.toNull).toBe(0);
    const after = await snapshotAll(CID);
    expect(after).toEqual(before);
  });

  it('locked 整場跳過', async () => {
    await seedComp({ rostersLockedAt: true });
    const plan = await planBackfill(makeDeps(), { nowMs: Date.now() });
    expect(plan.comps[0].skipped).toBe('locked');
    expect(plan.totals.compsSkipped.locked).toBe(1);
  });

  it('ended 整場跳過', async () => {
    await seedComp({ ended: true });
    const plan = await planBackfill(makeDeps(), { nowMs: Date.now() });
    expect(plan.comps[0].skipped).toBe('ended');
  });

  it('started 整場跳過', async () => {
    await seedComp({ firstMatchAtMs: Date.now() - 1000 });
    const plan = await planBackfill(makeDeps(), { nowMs: Date.now() });
    expect(plan.comps[0].skipped).toBe('started');
  });

  it('scored 整場跳過', async () => {
    await seedComp({ matches: [{ status: 'live' }] });
    const plan = await planBackfill(makeDeps(), { nowMs: Date.now() });
    expect(plan.comps[0].skipped).toBe('scored');
  });

  it('apply 改號並寫 numberSource / numberBackfilledAt / audit（details 只有 enId、changed）', async () => {
    await seedComp();
    await seedEntry(CID, EN1, TEAM);
    await seedPlayer(CID, EN1, TEAM, PL1, { number: 5, createdAt: new Date(), uid: U1 });
    await seedMain(TEAM, { [U1]: '7' }, { [U1]: {} });
    const deps = makeDeps();
    const plan = await planBackfill(deps, { nowMs: Date.now() });
    expect(plan.totals.changes).toBe(1);

    const res = await applyBackfill(deps, plan, {
      limit: 500,
      backupPath: '/tmp/jersey-fake-backup.json',
      writeFile: () => {}
    });
    expect(res.written).toBe(1);
    expect(res.conflicts).toBe(0);
    expect(res.stoppedAtLimit).toBe(false);

    const roster = (await adminDb().doc(`competitions/${CID}/roster/${PL1}`).get()).data() as Record<string, unknown>;
    expect(roster.number).toBe(7);
    const rp = (await adminDb().doc(`competitions/${CID}/rosterPrivate/${PL1}`).get()).data() as Record<string, unknown>;
    expect(rp.numberSource).toBe('club');
    expect(rp.numberBackfilledAt).toBeTruthy();

    const audits = (await adminDb().collection(`competitions/${CID}/audits`).where('action', '==', 'jerseyBackfill').get()).docs.map(d => d.data() as Record<string, unknown>);
    expect(audits).toHaveLength(1);
    const details = audits[0].details as Record<string, unknown>;
    expect(details.enId).toBe(EN1);
    expect(details.changed).toBe(1);
    expect(Object.keys(details).sort()).toEqual(['changed', 'enId']);
  });

  it('limit 截斷：寫到 limit 就停、stoppedAtLimit=true', async () => {
    await seedComp();
    await seedEntry(CID, EN1, TEAM);
    await seedEntry(CID, EN2, TEAM);
    await seedPlayer(CID, EN1, TEAM, PL1, { number: 5, createdAt: new Date(Date.now() - 2000), uid: U1 });
    await seedPlayer(CID, EN2, TEAM, PL2, { number: 6, createdAt: new Date(Date.now() - 1000), uid: U2 });
    await seedMain(TEAM, { [U1]: '7', [U2]: '8' }, { [U1]: {}, [U2]: {} });
    const deps = makeDeps();
    const plan = await planBackfill(deps, { nowMs: Date.now() });
    expect(plan.totals.changes).toBe(2);

    const res = await applyBackfill(deps, plan, {
      limit: 1,
      backupPath: '/tmp/jersey-fake-backup.json',
      writeFile: () => {}
    });
    expect(res.written).toBe(1);
    expect(res.stoppedAtLimit).toBe(true);
  });

  it('limit 只整隊寫：一隊 2 筆、limit 1 → 一筆都不寫（避免半隊改號撞號）', async () => {
    await seedComp();
    await seedEntry(CID, EN1, TEAM);
    await seedPlayer(CID, EN1, TEAM, PL1, { number: 1, createdAt: new Date(Date.now() - 2000), uid: U1 });
    await seedPlayer(CID, EN1, TEAM, PL2, { number: 7, createdAt: new Date(Date.now() - 1000), uid: U2 });
    await seedMain(TEAM, { [U1]: '7' }, { [U1]: {}, [U2]: {} });
    const deps = makeDeps();
    const plan = await planBackfill(deps, { nowMs: Date.now() });
    expect(plan.totals.changes).toBe(2);
    const res = await applyBackfill(deps, plan, { limit: 1, backupPath: '/tmp/jersey-fake-backup.json', writeFile: () => {} });
    expect(res.written).toBe(0);
    expect(res.stoppedAtLimit).toBe(true);
    expect((await adminDb().doc(`competitions/${CID}/roster/${PL1}`).get()).get('number')).toBe(1);
    expect((await adminDb().doc(`competitions/${CID}/roster/${PL2}`).get()).get('number')).toBe(7);
  });

  it('規劃後才加入的球員佔了目標號碼 → 整隊不寫、conflicts=1', async () => {
    await seedComp();
    await seedEntry(CID, EN1, TEAM);
    await seedPlayer(CID, EN1, TEAM, PL1, { number: 5, createdAt: new Date(Date.now() - 2000), uid: U1 });
    await seedMain(TEAM, { [U1]: '7' }, { [U1]: {} });
    const deps = makeDeps();
    const plan = await planBackfill(deps, { nowMs: Date.now() });
    expect(plan.totals.changes).toBe(1);
    await seedPlayer(CID, EN1, TEAM, PL2, { number: 7, createdAt: new Date(), uid: U2, source: 'self', numberSource: 'self' });
    const res = await applyBackfill(deps, plan, { limit: 500, backupPath: '/tmp/jersey-fake-backup.json', writeFile: () => {} });
    expect(res.written).toBe(0);
    expect(res.conflicts).toBe(1);
    expect((await adminDb().doc(`competitions/${CID}/roster/${PL1}`).get()).get('number')).toBe(5);
  });

  it('交易前置條件不符：手動改一列 number → 整隊不寫、conflicts=1', async () => {
    await seedComp();
    await seedEntry(CID, EN1, TEAM);
    await seedPlayer(CID, EN1, TEAM, PL1, { number: 5, createdAt: new Date(Date.now() - 2000), uid: U1 });
    await seedPlayer(CID, EN1, TEAM, PL2, { number: 6, createdAt: new Date(Date.now() - 1000), uid: U2 });
    await seedMain(TEAM, { [U1]: '7', [U2]: '8' }, { [U1]: {}, [U2]: {} });
    const deps = makeDeps();
    const plan = await planBackfill(deps, { nowMs: Date.now() });
    expect(plan.totals.changes).toBe(2);

    await adminDb().doc(`competitions/${CID}/roster/${PL1}`).update({ number: 99 });

    const res = await applyBackfill(deps, plan, {
      limit: 500,
      backupPath: '/tmp/jersey-fake-backup.json',
      writeFile: () => {}
    });
    expect(res.written).toBe(0);
    expect(res.conflicts).toBe(1);

    const r1 = (await adminDb().doc(`competitions/${CID}/roster/${PL1}`).get()).data() as Record<string, unknown>;
    expect(r1.number).toBe(99);
    const r2 = (await adminDb().doc(`competitions/${CID}/roster/${PL2}`).get()).data() as Record<string, unknown>;
    expect(r2.number).toBe(6);
    const auditCount = (await adminDb().collection(`competitions/${CID}/audits`).where('action', '==', 'jerseyBackfill').get()).size;
    expect(auditCount).toBe(0);
  });

  it('已有 numberSource 的列不動', async () => {
    await seedComp();
    await seedEntry(CID, EN1, TEAM);
    await seedPlayer(CID, EN1, TEAM, PL1, { number: 5, createdAt: new Date(), uid: U1, numberSource: 'self' });
    await seedMain(TEAM, { [U1]: '7' }, { [U1]: {} });
    const plan = await planBackfill(makeDeps(), { nowMs: Date.now() });
    expect(plan.totals.changes).toBe(0);
  });

  it('重跑冪等：第二次 changes = 0', async () => {
    await seedComp();
    await seedEntry(CID, EN1, TEAM);
    await seedPlayer(CID, EN1, TEAM, PL1, { number: 5, createdAt: new Date(), uid: U1 });
    await seedMain(TEAM, { [U1]: '7' }, { [U1]: {} });
    const deps = makeDeps();
    const p1 = await planBackfill(deps, { nowMs: Date.now() });
    expect(p1.totals.changes).toBe(1);
    await applyBackfill(deps, p1, { limit: 500, backupPath: '/tmp/jersey-fake-backup.json', writeFile: () => {} });
    const p2 = await planBackfill(deps, { nowMs: Date.now() });
    expect(p2.totals.changes).toBe(0);
  });

  it('restore 只還原仍等於寫入值的列（手改過的列 skipped）', async () => {
    await seedComp();
    await seedEntry(CID, EN1, TEAM);
    await seedPlayer(CID, EN1, TEAM, PL1, { number: 5, createdAt: new Date(Date.now() - 2000), uid: U1 });
    await seedPlayer(CID, EN1, TEAM, PL2, { number: 6, createdAt: new Date(Date.now() - 1000), uid: U2 });
    await seedMain(TEAM, { [U1]: '7', [U2]: '8' }, { [U1]: {}, [U2]: {} });
    const deps = makeDeps();
    const plan = await planBackfill(deps, { nowMs: Date.now() });

    let backupContent: string | null = null;
    await applyBackfill(deps, plan, {
      limit: 500,
      backupPath: '/tmp/jersey-fake-backup.json',
      writeFile: (_p, s) => { backupContent = s; }
    });
    expect(backupContent).toBeTruthy();

    await adminDb().doc(`competitions/${CID}/roster/${PL1}`).update({ number: 42 });

    const parsed = JSON.parse(backupContent!) as { rows: BackupRow[] };
    expect(parsed.rows.every(r => r.enId === EN1)).toBe(true);
    const res = await restoreBackfill(deps, parsed.rows, { limit: 500 });
    expect(res.restored).toBe(1);
    expect(res.skipped).toBe(1);

    const r1 = (await adminDb().doc(`competitions/${CID}/roster/${PL1}`).get()).data() as Record<string, unknown>;
    expect(r1.number).toBe(42);

    const r2 = (await adminDb().doc(`competitions/${CID}/roster/${PL2}`).get()).data() as Record<string, unknown>;
    expect(r2.number).toBe(6);
    const p2 = (await adminDb().doc(`competitions/${CID}/rosterPrivate/${PL2}`).get()).data() as Record<string, unknown>;
    expect(p2.numberSource).toBeUndefined();
    expect(p2.numberBackfilledAt).toBeUndefined();
  });

  it('apply：規劃後該列已被其他批次補過（有 numberBackfilledAt）→ 整隊不寫、conflicts=1', async () => {
    await seedComp();
    await seedEntry(CID, EN1, TEAM);
    await seedPlayer(CID, EN1, TEAM, PL1, { number: 5, createdAt: new Date(Date.now() - 2000), uid: U1 });
    await seedPlayer(CID, EN1, TEAM, PL2, { number: 6, createdAt: new Date(Date.now() - 1000), uid: U2 });
    await seedMain(TEAM, { [U1]: '7', [U2]: '8' }, { [U1]: {}, [U2]: {} });
    const deps = makeDeps();
    const plan = await planBackfill(deps, { nowMs: Date.now() });
    expect(plan.totals.changes).toBe(2);
    await adminDb().doc(`competitions/${CID}/rosterPrivate/${PL2}`).update({ numberBackfilledAt: Timestamp.now() });
    const res = await applyBackfill(deps, plan, { limit: 500, backupPath: '/tmp/jersey-fake-backup.json', writeFile: () => {} });
    expect(res.written).toBe(0);
    expect(res.conflicts).toBe(1);
    expect((await adminDb().doc(`competitions/${CID}/roster/${PL1}`).get()).get('number')).toBe(5);
  });

  async function applyTwoRows(): Promise<{ deps: ReturnType<typeof makeDeps>; rows: BackupRow[] }> {
    await seedComp();
    await seedEntry(CID, EN1, TEAM);
    await seedPlayer(CID, EN1, TEAM, PL1, { number: 5, createdAt: new Date(Date.now() - 2000), uid: U1 });
    await seedPlayer(CID, EN1, TEAM, PL2, { number: 6, createdAt: new Date(Date.now() - 1000), uid: U2 });
    await seedMain(TEAM, { [U1]: '7', [U2]: '8' }, { [U1]: {}, [U2]: {} });
    const deps = makeDeps();
    const plan = await planBackfill(deps, { nowMs: Date.now() });
    let backupContent = '';
    const res = await applyBackfill(deps, plan, { limit: 500, backupPath: '/tmp/jersey-fake-backup.json', writeFile: (_p, s) => { backupContent = s; } });
    expect(res.written).toBe(2);
    return { deps, rows: (JSON.parse(backupContent) as { rows: BackupRow[] }).rows };
  }

  it('restore 只整隊還原：一隊 2 筆、limit 1 → 一筆都不還原', async () => {
    const { deps, rows } = await applyTwoRows();
    const res = await restoreBackfill(deps, rows, { limit: 1 });
    expect(res.restored).toBe(0);
    expect(res.stoppedAtLimit).toBe(true);
    expect((await adminDb().doc(`competitions/${CID}/roster/${PL1}`).get()).get('number')).toBe(7);
    expect((await adminDb().doc(`competitions/${CID}/roster/${PL2}`).get()).get('number')).toBe(8);
  });

  it('restore：舊號已被改號範圍外的列佔用 → 整隊不還原', async () => {
    const { deps, rows } = await applyTwoRows();
    const PL3 = 'pl_CCCCCCCCCCCCCCCCCCCC';
    await seedPlayer(CID, EN1, TEAM, PL3, { number: 5, createdAt: new Date(), uid: 'u3', source: 'self', numberSource: 'self' });
    const res = await restoreBackfill(deps, rows, { limit: 500 });
    expect(res.restored).toBe(0);
    expect(res.skipped).toBe(2);
    expect((await adminDb().doc(`competitions/${CID}/roster/${PL1}`).get()).get('number')).toBe(7);
    expect((await adminDb().doc(`competitions/${CID}/roster/${PL2}`).get()).get('number')).toBe(8);
    const p1 = (await adminDb().doc(`competitions/${CID}/rosterPrivate/${PL1}`).get()).data() as Record<string, unknown>;
    expect(p1.numberBackfilledAt).toBeTruthy();
  });

  it('restore：備份列缺 enId → 拒絕', async () => {
    const bad = [{ cid: CID, plId: PL1, from: 5, to: 7, updateTimeMs: 0 }] as unknown as BackupRow[];
    await expect(restoreBackfill(makeDeps(), bad, { limit: 500 })).rejects.toThrow('BAD_BACKUP_ROW');
  });
});
