/**
 * 共用批次退件工作（定稿 §5.1-5.5）：刪除組別（divisionRemoved）、退回籌備（unpublished）、
 * 收緊規則（rulesTightened）共用一個可續跑的 cpWithdrawJobs 工作文件。每批一筆交易，交易外
 * 迴圈到 deadline 為止；失敗只累計 failCount 不拋錯；cpDaily 後備見 daily.ts phase6WithdrawJobs。
 *
 * 本卡補充：startWithdrawJob 的 p.tighten（每 dvId 的 TightenFlags）寫入工作文件，
 * 供 rulesTightened 批次以 entryNeedsFix 篩選；原定稿只提到「以 4.2 entryNeedsFix 篩」，
 * 但旗標無法從組別文件反推，因此由呼叫端（update 交易）帶入。
 */
import { FieldPath } from 'firebase-admin/firestore';
import type {
  DocumentReference, DocumentSnapshot, Query, QueryDocumentSnapshot, Transaction
} from 'firebase-admin/firestore';
import { logger } from 'firebase-functions/v2';
import type { Caller, CompDoc, CpDeps, GateResult } from './context.js';
import {
  CID_RE, FieldValue, actorHash, assertCompVisible, hostAccess, isAdmin, loadComp, readDoc, readQuery, requireId,
  writeSystemAudit
} from './context.js';
import { CpError, pre } from './errors.js';
import { onlyKeys } from './validate.js';
import { outboxCompName } from './staff-host.js';
import { prepareClearRoster } from './entry.js';
import type { TightenFlags } from './division-tighten.js';
import { entryNeedsFix } from './division-tighten.js';

export type WithdrawCause = 'divisionRemoved' | 'unpublished' | 'rulesTightened';

export const WITHDRAW_WRITE_BUDGET = 420;
export const WITHDRAW_SCAN = 20;
export const WITHDRAW_RUN_MS = 40_000;
export const WITHDRAW_STUCK_N = 3;

/** 依序累加寫入估量 3*rosterCount+3；超過 budget 就停，至少取 1 隊。 */
export function pickBatch(rows: Array<{ id: string; rosterCount: number }>, budget: number): string[] {
  if (rows.length === 0) return [];
  const out: string[] = [];
  let acc = 0;
  for (const r of rows) {
    const cost = 3 * r.rosterCount + 3;
    if (out.length >= 1 && acc + cost > budget) break;
    out.push(r.id);
    acc += cost;
  }
  return out;
}

export function assertNoWithdrawJob(comp: { withdrawJob?: unknown }): void {
  if (comp.withdrawJob != null) throw pre('WITHDRAW_IN_PROGRESS');
}

/** 只做寫；呼叫端已完成權限與狀態判斷，且在交易寫階段呼叫。 */
export function startWithdrawJob(
  deps: CpDeps, tx: Transaction, cid: string, caller: Caller,
  p: { cause: WithdrawCause; dvIds: string[]; tighten?: Record<string, TightenFlags> }
): string {
  const jobRef = deps.db.collection('cpWithdrawJobs').doc();
  const jobId = jobRef.id;
  tx.update(deps.db.doc(`competitions/${cid}`), {
    withdrawJob: { id: jobId, cause: p.cause, dvIds: p.dvIds, at: FieldValue.serverTimestamp() },
    stateVersion: FieldValue.increment(1),
    updatedAt: FieldValue.serverTimestamp()
  });
  tx.create(jobRef, {
    cid,
    cause: p.cause,
    dvIds: p.dvIds,
    ...(p.tighten ? { tighten: p.tighten } : {}),
    actor: actorHash(cid, caller.uid),
    actorIsAdmin: isAdmin(caller),
    status: 'running',
    cursor: null,
    dvIdx: 0,
    processed: 0,
    notifiedHashes: [],
    failCount: 0,
    lastFailAt: null,
    startedAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  });
  return jobId;
}

interface BatchOutcome { done: boolean; processed: number }

export async function runWithdrawJob(
  deps: CpDeps, cid: string, jobId: string,
  opts: { deadlineMs: number; bannedWords: readonly string[]; fromDaily?: boolean }
): Promise<{ done: boolean; processed: number }> {
  let processed = 0;
  let batchNo = 0;
  while (deps.now().getTime() < opts.deadlineMs) {
    batchNo++;
    try {
      await deps.testHooks?.withdrawBatch?.(batchNo);
      const r = await runOneBatch(deps, cid, jobId, opts);
      processed += r.processed;
      if (r.done) return { done: true, processed };
    } catch (e) {
      logger.warn('[withdrawJob] batch failed', { cid, jobId, error: (e as Error)?.name ?? 'Error' });
      await recordFailure(deps, cid, jobId, opts.fromDaily === true);
      return { done: false, processed };
    }
  }
  return { done: false, processed };
}

async function recordFailure(deps: CpDeps, cid: string, jobId: string, fromDaily: boolean): Promise<void> {
  try {
    const newVal = await deps.db.runTransaction(async tx => {
      const jobRef = deps.db.doc(`cpWithdrawJobs/${jobId}`);
      const job = await readDoc(deps, tx, jobRef);
      if (!job.exists || job.get('status') !== 'running') return null;
      const cur = (job.get('failCount') as number | undefined) ?? 0;
      const next = cur + 1;
      tx.update(jobRef, {
        failCount: next,
        lastFailAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
      return next;
    });
    if (newVal == null) return;
    if (newVal === WITHDRAW_STUCK_N || (fromDaily && newVal > WITHDRAW_STUCK_N)) {
      logger.error('[withdrawJob] stuck', { cid, jobId });
    }
  } catch (e) {
    logger.warn('[withdrawJob] recordFailure failed', { cid, jobId, error: (e as Error)?.name ?? 'Error' });
  }
}

type WithdrawJobOpts = { bannedWords: readonly string[] };

async function runOneBatch(
  deps: CpDeps, cid: string, jobId: string, opts: WithdrawJobOpts
): Promise<BatchOutcome> {
  return deps.db.runTransaction(async tx => {
    // 1. 讀賽事
    let comp: CompDoc;
    try {
      comp = await loadComp(deps, tx, cid);
    } catch (e) {
      if (e instanceof CpError && e.reason === 'COMPETITION_NOT_FOUND') {
        const jobRef = deps.db.doc(`cpWithdrawJobs/${jobId}`);
        const job = await readDoc(deps, tx, jobRef);
        if (job.exists && job.get('status') === 'running') {
          tx.update(jobRef, {
            status: 'done',
            note: 'compGone',
            finishedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp()
          });
        }
        return { done: true, processed: 0 };
      }
      throw e;
    }
    // 2. 讀工作文件
    const jobRef = deps.db.doc(`cpWithdrawJobs/${jobId}`);
    const job = await readDoc(deps, tx, jobRef);
    if (!job.exists || job.get('status') !== 'running') return { done: true, processed: 0 };
    const wj = (comp as unknown as { withdrawJob?: { id?: string } }).withdrawJob;
    if (!wj || wj.id !== jobId) return { done: true, processed: 0 };

    const cause = job.get('cause') as WithdrawCause;
    if (cause === 'divisionRemoved' || cause === 'unpublished') {
      return await handleWithdrawBatch(deps, tx, cid, jobId, jobRef, comp, job, cause, opts.bannedWords);
    }
    return await handleTightenBatch(deps, tx, cid, jobId, jobRef, comp, job, opts.bannedWords);
  });
}

async function finishNonDiv(
  deps: CpDeps, tx: Transaction, cid: string, jobRef: DocumentReference,
  job: DocumentSnapshot, cause: WithdrawCause
): Promise<BatchOutcome> {
  const processed = (job.get('processed') as number | undefined) ?? 0;
  tx.update(deps.db.doc(`competitions/${cid}`), {
    withdrawJob: FieldValue.delete(),
    stateVersion: FieldValue.increment(1),
    updatedAt: FieldValue.serverTimestamp()
  });
  tx.update(jobRef, {
    status: 'done',
    finishedAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  });
  writeSystemAudit(deps, tx, cid, 'withdrawJobDone', { cause, processed });
  return { done: true, processed: 0 };
}

async function finishDivRemoved(
  deps: CpDeps, tx: Transaction, cid: string, jobId: string, dvId: string,
  jobRef: DocumentReference, job: DocumentSnapshot
): Promise<BatchOutcome> {
  const m = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/matches`)
    .where('divisionId', '==', dvId).limit(1));
  if (m.size > 0) throw pre('DIVISION_SCHEDULED');
  const dvRef = deps.db.doc(`competitions/${cid}/divisions/${dvId}`);
  const dv = await readDoc(deps, tx, dvRef);
  const processed = (job.get('processed') as number | undefined) ?? 0;
  if (dv.exists) {
    const data = dv.data() ?? {};
    // 冪等：封存文件已存在（同一工作重跑，或 dvId 已封存過）就不重建、不覆寫，只繼續刪組別；tx.create 會 throw 而卡住工作。
    const archiveRef = deps.db.doc(`competitions/${cid}/divisionsRemoved/${dvId}`);
    const archived = await readDoc(deps, tx, archiveRef);
    if (!archived.exists) {
      tx.create(archiveRef, {
        ...data,
        removedAt: FieldValue.serverTimestamp(),
        removeJobId: jobId
      });
    }
    tx.delete(dvRef);
  }
  tx.update(deps.db.doc(`competitions/${cid}`), {
    withdrawJob: FieldValue.delete(),
    removedDivisions: FieldValue.arrayUnion({
      dvId, name: dv.exists ? String(dv.get('name') ?? '') : ''
    }),
    stateVersion: FieldValue.increment(1),
    updatedAt: FieldValue.serverTimestamp()
  });
  tx.update(jobRef, {
    status: 'done',
    finishedAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  });
  writeSystemAudit(deps, tx, cid, 'withdrawJobDone', { cause: 'divisionRemoved', processed });
  return { done: true, processed: 0 };
}

async function handleWithdrawBatch(
  deps: CpDeps, tx: Transaction, cid: string, jobId: string, jobRef: DocumentReference,
  comp: CompDoc, job: DocumentSnapshot, cause: WithdrawCause, bannedWords: readonly string[]
): Promise<BatchOutcome> {
  const dvIds = (job.get('dvIds') as string[] | undefined) ?? [];
  const notifiedHashes = (job.get('notifiedHashes') as string[] | undefined) ?? [];
  const entriesCol = deps.db.collection(`competitions/${cid}/entries`);
  const q = cause === 'divisionRemoved'
    ? entriesCol.where('dvId', '==', dvIds[0]).where('status', 'in', ['pending', 'approved']).limit(WITHDRAW_SCAN)
    : entriesCol.where('status', 'in', ['pending', 'approved']).limit(WITHDRAW_SCAN);
  const snap = await readQuery(deps, tx, q);
  if (snap.size === 0) {
    if (cause === 'divisionRemoved') return await finishDivRemoved(deps, tx, cid, jobId, dvIds[0], jobRef, job);
    return await finishNonDiv(deps, tx, cid, jobRef, job, cause);
  }

  const docsById = new Map<string, QueryDocumentSnapshot>();
  for (const d of snap.docs) docsById.set(d.id, d);
  const rows = snap.docs.map(d => ({ id: d.id, rosterCount: (d.get('rosterCount') as number | undefined) ?? 0 }));
  const batchIds = pickBatch(rows, WITHDRAW_WRITE_BUDGET);

  type Kept = { entry: QueryDocumentSnapshot; clear: Awaited<ReturnType<typeof prepareClearRoster>> };
  const kept: Kept[] = [];
  const touched = new Set<string>();
  for (const id of batchIds) {
    const entry = docsById.get(id);
    if (!entry) continue;
    const clear = await prepareClearRoster(deps, tx, cid, comp, id, {
      removeRegistrant: cause === 'unpublished',
      readRegistrant: true
    });
    if (kept.length === 0) {
      kept.push({ entry, clear });
      for (const u of clear.uids) touched.add(u);
      continue;
    }
    let overlap = false;
    for (const u of clear.uids) if (touched.has(u)) { overlap = true; break; }
    if (overlap) continue;
    kept.push({ entry, clear });
    for (const u of clear.uids) touched.add(u);
  }

  const dvIdSet = new Set<string>();
  for (const k of kept) {
    const dvId = k.entry.get('dvId');
    if (typeof dvId === 'string' && dvId) dvIdSet.add(dvId);
  }
  const dvNames = new Map<string, string>();
  for (const dvId of dvIdSet) {
    const dv = await readDoc(deps, tx, deps.db.doc(`competitions/${cid}/divisions/${dvId}`));
    dvNames.set(dvId, dv.exists ? String(dv.get('name') ?? '') : '');
  }

  const newHashes = new Set<string>();
  const dvCounts = new Map<string, { k: number; a: number }>();
  let written = 0;
  for (const k of kept) {
    k.clear.apply();
    const en = k.entry;
    const dvId = String(en.get('dvId') ?? '');
    const prev = en.get('status');
    const c = dvCounts.get(dvId) ?? { k: 0, a: 0 };
    c.k += 1;
    if (prev === 'approved') c.a += 1;
    dvCounts.set(dvId, c);
    tx.update(en.ref, {
      status: 'withdrawn',
      withdrawCause: cause,
      withdrawJobId: jobId,
      rosterCount: 0,
      rosterConfirmed: false,
      fixNeeded: false,
      updatedAt: FieldValue.serverTimestamp()
    });
    const registrant = k.clear.registrant;
    if (typeof registrant === 'string' && registrant) {
      const h = actorHash(cid, registrant);
      if (!notifiedHashes.includes(h) && !newHashes.has(h)) {
        const dvName = dvNames.get(dvId) ?? '';
        tx.create(deps.db.collection('cpOutbox').doc(), {
          kind: 'cpEntryWithdrawn',
          channels: ['inbox'],
          cid,
          toUid: registrant,
          cause,
          compName: outboxCompName(comp.name, bannedWords),
          entryName: outboxCompName(en.get('name'), bannedWords),
          divisionName: outboxCompName(dvName, bannedWords),
          status: 'pending',
          createdAt: FieldValue.serverTimestamp()
        });
        newHashes.add(h);
      }
    }
    written += 1;
  }
  for (const [dvId, c] of dvCounts) {
    if (!dvId) continue;
    const payload: Record<string, unknown> = {
      entryCount: FieldValue.increment(-c.k),
      updatedAt: FieldValue.serverTimestamp()
    };
    if (c.a > 0) payload.approvedCount = FieldValue.increment(-c.a);
    tx.update(deps.db.doc(`competitions/${cid}/divisions/${dvId}`), payload);
  }
  const jobUpdate: Record<string, unknown> = {
    processed: FieldValue.increment(written),
    failCount: 0,
    updatedAt: FieldValue.serverTimestamp()
  };
  if (newHashes.size > 0) jobUpdate.notifiedHashes = FieldValue.arrayUnion(...newHashes);
  tx.update(jobRef, jobUpdate);
  return { done: false, processed: written };
}

// 協辦可收緊，已知允許（§3.1266 只限制刪組）：收緊只標「需調整」並通知代表，不退件；協辦本來就有編輯組別規則的權限。
async function handleTightenBatch(
  deps: CpDeps, tx: Transaction, cid: string, jobId: string, jobRef: DocumentReference,
  comp: CompDoc, job: DocumentSnapshot, bannedWords: readonly string[]
): Promise<BatchOutcome> {
  const dvIds = (job.get('dvIds') as string[] | undefined) ?? [];
  const dvIdx = (job.get('dvIdx') as number | undefined) ?? 0;
  const cursor = (job.get('cursor') as string | null | undefined) ?? null;
  const tighten = (job.get('tighten') as Record<string, TightenFlags> | undefined) ?? {};

  if (dvIdx >= dvIds.length) {
    return await finishNonDiv(deps, tx, cid, jobRef, job, 'rulesTightened');
  }

  const dvId = dvIds[dvIdx];
  const flags = tighten[dvId] ?? { age: false, realName: false, rosterMax: false, rosterMin: false };
  const dvRef = deps.db.doc(`competitions/${cid}/divisions/${dvId}`);
  const dv = await readDoc(deps, tx, dvRef);
  if (!dv.exists) {
    // 組別已不在（被別的路徑移走）：跳過這一組，不拿 rosterMax=0 去誤判該組殘留的報隊
    tx.update(jobRef, {
      dvIdx: dvIdx + 1,
      cursor: null,
      failCount: 0,
      updatedAt: FieldValue.serverTimestamp()
    });
    return { done: false, processed: 0 };
  }
  const rosterMin = Number(dv.get('rosterMin') ?? 0);
  const rosterMax = Number(dv.get('rosterMax') ?? 0);
  const dvName = String(dv.get('name') ?? '');

  let q: Query = deps.db.collection(`competitions/${cid}/entries`)
    .where('dvId', '==', dvId)
    .orderBy(FieldPath.documentId())
    .limit(WITHDRAW_SCAN);
  if (cursor) q = q.startAfter(deps.db.doc(`competitions/${cid}/entries/${cursor}`));
  const snap = await readQuery(deps, tx, q);

  type Item = { doc: QueryDocumentSnapshot; registrant: string | null; needsFix: boolean };
  const items: Item[] = [];
  for (const doc of snap.docs) {
    const s = doc.get('status');
    if (s !== 'pending' && s !== 'approved') continue;
    const priv = await readDoc(deps, tx, deps.db.doc(`competitions/${cid}/entryPrivate/${doc.id}`));
    const rv = priv.exists ? priv.get('registeredByUid') : null;
    const registrant = typeof rv === 'string' && rv ? rv : null;
    let missingRealName = false;
    if (flags.realName) {
      const missing = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/rosterPrivate`)
        .where('enId', '==', doc.id).where('realName', '==', null).select().limit(1));
      missingRealName = missing.size > 0;
    }
    const rc = Number(doc.get('rosterCount') ?? 0);
    const confirmed = doc.get('rosterConfirmed') === true;
    const needsFix = entryNeedsFix({ rosterCount: rc, rosterConfirmed: confirmed }, flags, { rosterMin, rosterMax }, missingRealName);
    items.push({ doc, registrant, needsFix });
  }

  let fixCount = 0;
  for (const it of items) {
    if (!it.needsFix) continue;
    tx.update(it.doc.ref, {
      fixNeeded: true,
      rosterConfirmed: false,
      updatedAt: FieldValue.serverTimestamp()
    });
    if (typeof it.registrant === 'string' && it.registrant) {
      tx.create(deps.db.collection('cpOutbox').doc(), {
        kind: 'cpRosterNeedsFix',
        channels: ['inbox'],
        cid,
        toUid: it.registrant,
        compName: outboxCompName(comp.name, bannedWords),
        entryName: outboxCompName(it.doc.get('name'), bannedWords),
        divisionName: outboxCompName(dvName, bannedWords),
        status: 'pending',
        createdAt: FieldValue.serverTimestamp()
      });
    }
    fixCount += 1;
  }

  const pageFull = snap.size >= WITHDRAW_SCAN;
  const nextCursor = pageFull ? snap.docs[snap.docs.length - 1].id : null;
  const nextDvIdx = pageFull ? dvIdx : dvIdx + 1;
  tx.update(jobRef, {
    dvIdx: nextDvIdx,
    cursor: nextCursor,
    processed: FieldValue.increment(fixCount),
    failCount: 0,
    updatedAt: FieldValue.serverTimestamp()
  });
  return { done: false, processed: fixCount };
}

export async function continueWithdrawJob(
  deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>
) {
  onlyKeys(input, ['action', 'cid']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const comp = await loadComp(deps, null, cid);
  assertCompVisible(comp, gate);
  await hostAccess(deps, null, cid, comp, caller);
  const wj = (comp as unknown as { withdrawJob?: { id?: string } }).withdrawJob;
  if (!wj || typeof wj.id !== 'string' || !wj.id) {
    return { cid, done: true, processed: 0 };
  }
  const r = await runWithdrawJob(deps, cid, wj.id, {
    deadlineMs: deps.now().getTime() + WITHDRAW_RUN_MS,
    bannedWords: gate.bannedWords
  });
  return { cid, done: r.done, processed: r.processed };
}
