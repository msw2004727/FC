/**
 * 背號第四階段：舊名單批次改號腳本核心。
 * 只處理舊流水號列（source ∈ BACKFILL_SOURCES、沒有 numberSource／numberEditedAt／numberBackfilledAt／removedAt），
 * 改成俱樂部背號（撞號或沒有就 null）。
 * 組別 allowDupJersey 為 true 的組不要跑去重回填（站長 12-07：允許同隊同號）。
 * 不 import 任何 handler／index；只依賴 context／main-profile／jersey 與 firebase-admin。
 */
import {
  FieldPath,
  FieldValue,
  Timestamp,
  type DocumentSnapshot,
  type Query,
  type QuerySnapshot
} from 'firebase-admin/firestore';
import {
  readDoc,
  readQuery,
  writeAudit,
  type Caller,
  type CpDeps
} from './context.js';
import { clubJerseyOf } from './main-profile.js';

// ── 純函式 ─────────────────────────────────────────────────────────────
export const BACKFILL_SOURCES = ['bulk-club', 'bulk-group', 'manual-pick'] as const;

export interface TeamRow {
  plId: string;
  createdAtMs: number;
  number: number | null;
  inScope: boolean;
  edited: boolean;
}

export interface TeamPlanChange {
  plId: string;
  from: number | null;
  to: number | null;
  numberSource: 'club' | 'none';
}

export interface TeamPlan {
  changes: TeamPlanChange[];
  suspects: string[];
  skippedEdited: string[];
}

export function inScope(rp: Record<string, unknown>): boolean {
  const src = rp.source;
  if (typeof src !== 'string') return false;
  if (!(BACKFILL_SOURCES as readonly string[]).includes(src)) return false;
  for (const f of ['numberSource', 'numberEditedAt', 'numberBackfilledAt', 'removedAt']) {
    if (rp[f] != null) return false;
  }
  return true;
}

const isInteger = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const isJerseyLike = (v: unknown): v is number => isInteger(v) && v >= 0 && v <= 99;

export function planTeam(rows: TeamRow[], jerseyOf: (row: TeamRow) => number | null): TeamPlan {
  const changes: TeamPlanChange[] = [];
  const suspects: string[] = [];
  const skippedEdited: string[] = [];
  const used = new Set<number>();

  const scoped = rows.filter(r => r.inScope && !r.edited);

  // 安全檢查：偵測 suspect（原號不在 0～99 或同隊範圍內重號）
  const numCount = new Map<number, number>();
  for (const r of scoped) if (isJerseyLike(r.number)) numCount.set(r.number, (numCount.get(r.number) ?? 0) + 1);
  const suspectSet = new Set<string>();
  for (const r of scoped) {
    if (!isJerseyLike(r.number)) { suspectSet.add(r.plId); continue; }
    if ((numCount.get(r.number) ?? 0) > 1) suspectSet.add(r.plId);
  }

  // ① 不在範圍或 edited 的列，整數背號先佔號；edited 的另外記入 skippedEdited
  for (const r of rows) {
    const outOfScope = !r.inScope;
    const editedInScope = r.inScope && r.edited;
    if (!outOfScope && !editedInScope) continue;
    if (isInteger(r.number)) used.add(r.number);
    if (editedInScope) skippedEdited.push(r.plId);
  }

  // suspect 的不改，但原號照樣算已佔（限整數）
  for (const r of scoped) {
    if (suspectSet.has(r.plId)) {
      suspects.push(r.plId);
      if (isInteger(r.number)) used.add(r.number);
    }
  }

  // ② 逐一配俱樂部背號
  const ordered = scoped
    .filter(r => !suspectSet.has(r.plId))
    .slice()
    .sort((a, b) => {
      if (a.createdAtMs !== b.createdAtMs) return a.createdAtMs - b.createdAtMs;
      return a.plId < b.plId ? -1 : a.plId > b.plId ? 1 : 0;
    });
  for (const r of ordered) {
    const j = jerseyOf(r);
    let to: number | null;
    let numberSource: 'club' | 'none';
    if (j !== null && j !== undefined && Number.isInteger(j) && !used.has(j)) {
      to = j;
      numberSource = 'club';
      used.add(j);
    } else {
      to = null;
      numberSource = 'none';
    }
    if (to === r.number) continue;
    changes.push({ plId: r.plId, from: r.number, to, numberSource });
  }

  return { changes, suspects, skippedEdited };
}

export function maskCid(cid: string): string {
  return cid.slice(0, 4) + '***';
}

// ── 規劃（只讀）────────────────────────────────────────────────────────
export interface BackfillChange extends TeamPlanChange {
  /** 規劃時讀到的 roster 文件 updateTime（毫秒）；apply 交易前置條件用 */
  updateTimeMs: number;
}

export interface BackfillPlanTeam {
  enId: string;
  teamId: string | null;
  rosterConfirmed: boolean;
  changes: BackfillChange[];
  suspects: string[];
  skippedEdited: string[];
}

export interface BackfillPlanComp {
  cid: string;
  skipped?: string;
  teams: BackfillPlanTeam[];
  /** roster 文件缺失略過的列數（僅供觀察，不影響 teams） */
  noRoster?: number;
}

export interface BackfillPlanTotals {
  comps: number;
  compsSkipped: Record<string, number>;
  teams: number;
  teamsConfirmedAffected: number;
  changes: number;
  toClub: number;
  toNull: number;
  suspects: number;
  skippedEdited: number;
  reads: number;
}

export interface BackfillPlan {
  comps: BackfillPlanComp[];
  totals: BackfillPlanTotals;
}

type ReadOne = (ref: any) => Promise<DocumentSnapshot>;
type ReadQ = (q: Query) => Promise<QuerySnapshot>;

async function readAllPaged(readQ: ReadQ, db: any, path: string): Promise<DocumentSnapshot[]> {
  const out: DocumentSnapshot[] = [];
  let last: DocumentSnapshot | null = null;
  for (;;) {
    let q: Query = db.collection(path).orderBy(FieldPath.documentId()).limit(300);
    if (last) q = q.startAfter(last);
    const snap = await readQ(q);
    if (snap.empty) break;
    out.push(...snap.docs);
    if (snap.size < 300) break;
    last = snap.docs[snap.docs.length - 1];
  }
  return out;
}

export async function planBackfill(
  deps: CpDeps,
  opts: { cids?: string[]; nowMs: number }
): Promise<BackfillPlan> {
  const meterStart = deps.meter?.reads ?? 0;
  let localReads = 0;
  const readOne: ReadOne = async (ref) => {
    const s = await readDoc(deps, null, ref);
    if (!deps.meter) localReads += 1;
    return s;
  };
  const readQ: ReadQ = async (q) => {
    const s = await readQuery(deps, null, q);
    if (!deps.meter) localReads += Math.max(1, s.size);
    return s;
  };

  const uidFieldCache = new Map<string, string | null>();
  const compsOut: BackfillPlanComp[] = [];
  const compsSkipped: Record<string, number> = {};
  let totalTeams = 0;
  let teamsConfirmedAffected = 0;
  let totalChanges = 0;
  let toClub = 0;
  let toNull = 0;
  let totalSuspects = 0;
  let totalSkippedEdited = 0;

  const compRefs: Array<{ cid: string; data: Record<string, unknown> }> = [];
  if (opts.cids && opts.cids.length > 0) {
    for (const cid of opts.cids) {
      const snap = await readOne(deps.db.doc(`competitions/${cid}`));
      if (snap.exists) compRefs.push({ cid, data: snap.data() as Record<string, unknown> });
    }
  } else {
    const snap = await readQ(deps.db.collection('competitions'));
    for (const d of snap.docs) compRefs.push({ cid: d.id, data: d.data() as Record<string, unknown> });
  }

  for (const { cid, data: comp } of compRefs) {
    let skipped: string | null = null;
    if (comp.rostersLockedAt != null) skipped = 'locked';
    else if (comp.endedAt != null) skipped = 'ended';
    else {
      const fma = comp.firstMatchAt;
      if (fma instanceof Timestamp && opts.nowMs >= fma.toMillis()) skipped = 'started';
    }
    if (!skipped) {
      const m = await readQ(
        deps.db.collection(`competitions/${cid}/matches`)
          .where('status', 'in', ['live', 'finished', 'confirmed', 'walkover'])
          .limit(1)
      );
      if (!m.empty) skipped = 'scored';
    }
    if (skipped) {
      compsOut.push({ cid, skipped, teams: [] });
      compsSkipped[skipped] = (compsSkipped[skipped] ?? 0) + 1;
      continue;
    }

    const rpDocs = await readAllPaged(readQ, deps.db, `competitions/${cid}/rosterPrivate`);
    const rosterDocs = await readAllPaged(readQ, deps.db, `competitions/${cid}/roster`);
    const rosterMap = new Map<string, DocumentSnapshot>();
    for (const d of rosterDocs) rosterMap.set(d.id, d);

    type Row = { plId: string; rp: Record<string, unknown>; roster: DocumentSnapshot; updateTimeMs: number };
    const byEnId = new Map<string, Row[]>();
    let noRosterCount = 0;
    for (const d of rpDocs) {
      const rp = d.data() as Record<string, unknown>;
      const enId = typeof rp.enId === 'string' ? rp.enId : null;
      if (!enId) continue;
      const ros = rosterMap.get(d.id);
      if (!ros) { noRosterCount += 1; continue; }
      const ut = ros.updateTime;
      const updateTimeMs = ut ? ut.toMillis() : 0;
      if (!byEnId.has(enId)) byEnId.set(enId, []);
      byEnId.get(enId)!.push({ plId: d.id, rp, roster: ros, updateTimeMs });
    }

    const teams: BackfillPlanTeam[] = [];
    for (const [enId, rows] of byEnId) {
      if (!rows.some(r => inScope(r.rp))) continue;

      let teamId: string | null = null;
      for (const r of rows) {
        const t = r.rp.teamId;
        if (typeof t === 'string' && t.length > 0) { teamId = t; break; }
      }

      let teamData: Record<string, unknown> | null = null;
      if (teamId) {
        const t = await readOne(deps.mainDb.doc(`teams/${teamId}`));
        if (t.exists) teamData = t.data() as Record<string, unknown>;
      }

      const auditSnap = await readQ(
        deps.db.collection(`competitions/${cid}/audits`)
          .where('action', '==', 'updateRosterPlayer')
          .where('details.enId', '==', enId)
          .limit(500)
      );
      const editedSet = new Set<string>();
      for (const ad of auditSnap.docs) {
        const details = ad.get('details') as Record<string, unknown> | undefined;
        const plId = details?.plId;
        if (typeof plId === 'string') editedSet.add(plId);
      }

      const uidByPlId = new Map<string, string | null>();
      const jerseyByUid = new Map<string, number | null>();
      for (const r of rows) {
        const u = r.rp.uid;
        const uid = typeof u === 'string' && u.length > 0 ? u : null;
        uidByPlId.set(r.plId, uid);
        if (uid === null) continue;
        if (jerseyByUid.has(uid)) continue;
        if (!uidFieldCache.has(uid)) {
          const us = await readOne(deps.mainDb.doc(`users/${uid}`));
          const raw = us.exists ? us.get('uid') : undefined;
          uidFieldCache.set(uid, typeof raw === 'string' && raw.length > 0 ? raw : null);
        }
        jerseyByUid.set(uid, clubJerseyOf(teamData, uidFieldCache.get(uid) ?? null, uid));
      }

      const teamRows: TeamRow[] = rows.map(r => {
        const rd = r.roster.data() as Record<string, unknown>;
        const numberRaw = rd.number;
        const number = typeof numberRaw === 'number' && Number.isInteger(numberRaw) ? numberRaw : null;
        const createdAt = rd.createdAt as { toMillis?: () => number } | undefined;
        const createdAtMs = createdAt && typeof createdAt.toMillis === 'function' ? createdAt.toMillis() : 0;
        return {
          plId: r.plId,
          createdAtMs,
          number,
          inScope: inScope(r.rp),
          edited: editedSet.has(r.plId)
        };
      });

      const jerseyOf = (row: TeamRow): number | null => {
        const uid = uidByPlId.get(row.plId) ?? null;
        if (uid === null) return null;
        return jerseyByUid.get(uid) ?? null;
      };

      const plan = planTeam(teamRows, jerseyOf);

      let rosterConfirmed = false;
      if (plan.changes.length > 0) {
        const eSnap = await readOne(deps.db.doc(`competitions/${cid}/entries/${enId}`));
        rosterConfirmed = eSnap.exists && eSnap.get('rosterConfirmed') === true;
      }

      const updateTimeByPlId = new Map<string, number>();
      for (const r of rows) updateTimeByPlId.set(r.plId, r.updateTimeMs);
      const changes: BackfillChange[] = plan.changes.map(c => ({
        plId: c.plId,
        from: c.from,
        to: c.to,
        numberSource: c.numberSource,
        updateTimeMs: updateTimeByPlId.get(c.plId) ?? 0
      }));

      teams.push({
        enId,
        teamId,
        rosterConfirmed,
        changes,
        suspects: plan.suspects,
        skippedEdited: plan.skippedEdited
      });

      totalTeams += 1;
      if (plan.changes.length > 0 && rosterConfirmed) teamsConfirmedAffected += 1;
      totalChanges += plan.changes.length;
      for (const c of plan.changes) {
        if (c.numberSource === 'club') toClub += 1; else toNull += 1;
      }
      totalSuspects += plan.suspects.length;
      totalSkippedEdited += plan.skippedEdited.length;
    }

    compsOut.push({ cid, teams, ...(noRosterCount > 0 ? { noRoster: noRosterCount } : {}) });
  }

  const reads = deps.meter ? deps.meter.reads - meterStart : localReads;
  return {
    comps: compsOut,
    totals: {
      comps: compsOut.length,
      compsSkipped,
      teams: totalTeams,
      teamsConfirmedAffected,
      changes: totalChanges,
      toClub,
      toNull,
      suspects: totalSuspects,
      skippedEdited: totalSkippedEdited,
      reads
    }
  };
}

// ── 寫入 ─────────────────────────────────────────────────────────────
export interface BackupRow {
  cid: string;
  enId: string;
  plId: string;
  from: number | null;
  to: number | null;
  updateTimeMs: number;
}

export interface ApplyBackfillResult {
  written: number;
  conflicts: number;
  stoppedAtLimit: boolean;
}

export async function applyBackfill(
  deps: CpDeps,
  plan: BackfillPlan,
  opts: { limit: number; backupPath: string; writeFile: (p: string, s: string) => void }
): Promise<ApplyBackfillResult> {
  if (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > 500) {
    throw new Error('BAD_LIMIT');
  }

  type Job = { cid: string; enId: string; changes: BackfillChange[] };
  const jobs: Job[] = [];
  let totalChanges = 0;
  let collected = 0;
  for (const c of plan.comps) {
    if (c.skipped) continue;
    for (const t of c.teams) {
      totalChanges += t.changes.length;
      // 只整隊寫入：同一隊只寫一部分時，沒寫到的列保留舊流水號，可能與剛改好的俱樂部背號撞號（PM 驗收修正）。
      if (t.changes.length === 0 || collected + t.changes.length > opts.limit) continue;
      jobs.push({ cid: c.cid, enId: t.enId, changes: t.changes });
      collected += t.changes.length;
    }
  }

  // 先備份再寫
  const backupRows: BackupRow[] = [];
  for (const j of jobs) {
    for (const ch of j.changes) {
      backupRows.push({ cid: j.cid, enId: j.enId, plId: ch.plId, from: ch.from, to: ch.to, updateTimeMs: ch.updateTimeMs });
    }
  }
  opts.writeFile(opts.backupPath, JSON.stringify({
    kind: 'cp-jersey-backfill',
    project: 'fc-football-6c8dc',
    createdAt: deps.now().toISOString(),
    rows: backupRows
  }, null, 2));

  let written = 0;
  let conflicts = 0;
  for (const job of jobs) {
    const outcome = await deps.db.runTransaction(async (tx) => {
      const rosterRefs = job.changes.map(ch => deps.db.doc(`competitions/${job.cid}/roster/${ch.plId}`));
      const rpRefs = job.changes.map(ch => deps.db.doc(`competitions/${job.cid}/rosterPrivate/${ch.plId}`));
      const rosterSnaps: DocumentSnapshot[] = [];
      const rpSnaps: DocumentSnapshot[] = [];
      for (const r of rosterRefs) rosterSnaps.push(await tx.get(r));
      for (const r of rpRefs) rpSnaps.push(await tx.get(r));
      for (let i = 0; i < job.changes.length; i++) {
        const ch = job.changes[i];
        const rs = rosterSnaps[i];
        const rp = rpSnaps[i];
        if (!rs.exists || !rp.exists) return 'conflict';
        const nRaw = rs.get('number');
        const n = typeof nRaw === 'number' && Number.isInteger(nRaw) ? nRaw : null;
        if (n !== ch.from) return 'conflict';
        if (rp.get('numberSource') != null) return 'conflict';
        if (rp.get('numberEditedAt') != null) return 'conflict';
        if (rp.get('removedAt') != null) return 'conflict';
        // 規劃後才被其他批次補過的列（顧問審查修正）
        if (rp.get('numberBackfilledAt') != null) return 'conflict';
        const ut = rs.updateTime;
        if (!ut || ut.toMillis() !== ch.updateTimeMs) return 'conflict';
      }
      // 規劃後才加入或被改號的其他列：交易內重讀整隊名單，目標號碼已被改號範圍外的列佔用就整隊不寫（PM 驗收修正）。
      const changing = new Set(job.changes.map(ch => ch.plId));
      const teamSnap = await tx.get(deps.db.collection(`competitions/${job.cid}/roster`).where('enId', '==', job.enId).limit(300));
      const heldByOthers = new Set<number>();
      for (const d of teamSnap.docs) {
        if (changing.has(d.id)) continue;
        const v = d.get('number');
        if (typeof v === 'number' && Number.isInteger(v)) heldByOthers.add(v);
      }
      for (const ch of job.changes) {
        if (ch.to !== null && heldByOthers.has(ch.to)) return 'conflict';
      }
      for (let i = 0; i < job.changes.length; i++) {
        const ch = job.changes[i];
        tx.update(rosterRefs[i], { number: ch.to });
        tx.update(rpRefs[i], {
          numberSource: ch.numberSource,
          numberBackfilledAt: FieldValue.serverTimestamp()
        });
      }
      const caller: Caller = { uid: 'jersey-backfill', role: null };
      writeAudit(deps, tx, job.cid, caller, 'jerseyBackfill', { enId: job.enId, changed: job.changes.length });
      return 'ok';
    });
    if (outcome === 'ok') written += job.changes.length;
    else conflicts += 1;
  }

  return { written, conflicts, stoppedAtLimit: totalChanges > collected };
}

// ── 還原 ─────────────────────────────────────────────────────────────
export async function restoreBackfill(
  deps: CpDeps,
  backup: BackupRow[],
  opts: { limit: number }
): Promise<{ restored: number; skipped: number; stoppedAtLimit: boolean }> {
  if (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > 500) {
    throw new Error('BAD_LIMIT');
  }
  // 整隊還原（顧問審查修正）：同一隊只還原一部分時，舊流水號可能與沒還原列的俱樂部背號撞號。
  const groups = new Map<string, BackupRow[]>();
  for (const row of backup) {
    if (!row || typeof row.cid !== 'string' || typeof row.enId !== 'string' || typeof row.plId !== 'string') {
      throw new Error('BAD_BACKUP_ROW');
    }
    const key = `${row.cid}/${row.enId}`;
    const list = groups.get(key);
    if (list) list.push(row);
    else groups.set(key, [row]);
  }

  let restored = 0;
  let skipped = 0;
  let collected = 0;
  let stoppedAtLimit = false;
  for (const rows of groups.values()) {
    if (collected + rows.length > opts.limit) {
      stoppedAtLimit = true;
      continue;
    }
    collected += rows.length;
    const { cid, enId } = rows[0];
    const n = await deps.db.runTransaction(async (tx) => {
      const rosterRefs = rows.map(r => deps.db.doc(`competitions/${cid}/roster/${r.plId}`));
      const rpRefs = rows.map(r => deps.db.doc(`competitions/${cid}/rosterPrivate/${r.plId}`));
      const rosterSnaps: DocumentSnapshot[] = [];
      const rpSnaps: DocumentSnapshot[] = [];
      for (const r of rosterRefs) rosterSnaps.push(await tx.get(r));
      for (const r of rpRefs) rpSnaps.push(await tx.get(r));
      // 只還原仍是腳本寫入值的列；手改過、已刪的列不動
      const restorable: number[] = [];
      for (let i = 0; i < rows.length; i++) {
        const rs = rosterSnaps[i];
        const rp = rpSnaps[i];
        if (!rs.exists || !rp.exists) continue;
        const nRaw = rs.get('number');
        const cur = typeof nRaw === 'number' && Number.isInteger(nRaw) ? nRaw : null;
        if (cur !== rows[i].to) continue;
        if (rp.get('numberBackfilledAt') == null) continue;
        restorable.push(i);
      }
      if (restorable.length === 0) return 0;
      // 交易內重讀整隊：舊號已被不還原的列佔用就整隊不還原
      const restoring = new Set(restorable.map(i => rows[i].plId));
      const teamSnap = await tx.get(deps.db.collection(`competitions/${cid}/roster`).where('enId', '==', enId).limit(300));
      const heldByOthers = new Set<number>();
      for (const d of teamSnap.docs) {
        if (restoring.has(d.id)) continue;
        const v = d.get('number');
        if (typeof v === 'number' && Number.isInteger(v)) heldByOthers.add(v);
      }
      for (const i of restorable) {
        const from = rows[i].from;
        if (from !== null && heldByOthers.has(from)) return 0;
      }
      for (const i of restorable) {
        tx.update(rosterRefs[i], { number: rows[i].from });
        tx.update(rpRefs[i], {
          numberSource: FieldValue.delete(),
          numberBackfilledAt: FieldValue.delete()
        });
      }
      return restorable.length;
    });
    restored += n;
    skipped += rows.length - n;
  }
  return { restored, skipped, stoppedAtLimit };
}
