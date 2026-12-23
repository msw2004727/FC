/**
 * 「只計相同運動」規則（站長 12-23）套用到既有俱樂部賽事數據的一次性重算。
 *
 * - 只算不寫是預設：比對正本每場賽事「現在有沒有計入」與「依新規則該不該計入」，不同的才算受影響。
 * - 寫入只補重算標記（cpClubDirty），實際重算由 cpOnClubDirty 照平常流程做；不直接改任何數字。
 * - 可重跑：俱樂部分頁掃完；已套用的不再算受影響，超過單次標記上限的下次接續。
 * - all＝不判斷、每場都補標記：回退 functions-cp 後，讓舊版把數字全部重算回去用。
 * - 輸出只有數量，不含 uid、俱樂部與賽事代號。
 */
import { FieldPath, type QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { readQuery, type CpDeps } from './context.js';
import { AGG_COLLECTION, CONTRIB_COLLECTION, recomputeKey } from './club-stats-registry.js';
import { clubSportOf, sportCounts, type Agg } from './club-stats.js';
import { markPairs } from './club-stats-worker.js';

/** 俱樂部每頁幾個、最多幾頁；掃不完（scanMore）就不准套用。 */
export const CLUB_PAGE = 500;
export const CLUB_PAGE_MAX = 20;
/** 一次最多補幾筆重算標記。 */
export const PAIR_MAX = 200;
const GET_BATCH = 100;

export interface ClubSportPlan {
  clubs: number;
  comps: number;
  affectedComps: number;
  affectedClubs: number;
  /** 套用後沒有任何賽事計入（現在有）的俱樂部 */
  zeroedClubs: number;
  /** 受影響的俱樂部裡沒填運動的 */
  noSportClubs: number;
  /** 俱樂部或賽事文件已不存在：不處理 */
  skippedClubs: number;
  skippedComps: number;
  /** 俱樂部數超過掃描上限，沒掃完 */
  scanMore: boolean;
  reads: number;
  pairs: Array<{ teamId: string; cid: string }>;
}

async function getFields(db: CpDeps['db'], paths: string[]): Promise<Map<string, Record<string, unknown>>> {
  const out = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < paths.length; i += GET_BATCH) {
    const refs = paths.slice(i, i + GET_BATCH).map(p => db.doc(p));
    for (const s of await db.getAll(...refs, { fieldMask: ['sportTag'] })) {
      if (s.exists) out.set(s.id, s.data() as Record<string, unknown>);
    }
  }
  return out;
}

export async function planClubSportRecompute(deps: CpDeps, opts: { all?: boolean; page?: number; pageMax?: number } = {}): Promise<ClubSportPlan> {
  const { all = false, page = CLUB_PAGE, pageMax = CLUB_PAGE_MAX } = opts;
  const found: QueryDocumentSnapshot[] = [];
  let scanMore = true;
  for (let i = 0; i < pageMax && scanMore; i++) {
    let q = deps.db.collection(AGG_COLLECTION).orderBy(FieldPath.documentId());
    if (found.length > 0) q = q.startAfter(found[found.length - 1].id);
    const snap = await readQuery(deps, null, q.select('comps').limit(page));
    found.push(...snap.docs);
    scanMore = snap.size === page;
  }
  const aggs = found.map(d => ({ teamId: d.id, comps: (d.get('comps') ?? {}) as Agg['comps'] }));
  const cids = [...new Set(aggs.flatMap(a => Object.keys(a.comps)))].sort();
  const teams = await getFields(deps.mainDb, aggs.map(a => `teams/${a.teamId}`));
  const comps = await getFields(deps.db, cids.map(c => `competitions/${c}`));
  const plan: ClubSportPlan = {
    clubs: aggs.length, comps: 0, affectedComps: 0, affectedClubs: 0, zeroedClubs: 0, noSportClubs: 0,
    skippedClubs: 0, skippedComps: 0, scanMore, reads: found.length + aggs.length + cids.length, pairs: []
  };
  for (const a of aggs) {
    const team = teams.get(a.teamId);
    if (!team && !all) { plan.skippedClubs += 1; continue; }
    const sport = clubSportOf(team);
    let affected = 0;
    let countedNow = 0;
    let countedNext = 0;
    for (const cid of Object.keys(a.comps).sort()) {
      const comp = comps.get(cid);
      if (!comp && !all) { plan.skippedComps += 1; continue; }
      plan.comps += 1;
      const now = a.comps[cid].card?.sportTag === undefined;
      const next = comp ? sportCounts(comp, sport) : false;
      if (now) countedNow += 1;
      if (next) countedNext += 1;
      if (now === next && !all) continue;
      affected += 1;
      plan.pairs.push({ teamId: a.teamId, cid });
    }
    if (affected === 0) continue;
    plan.affectedComps += affected;
    plan.affectedClubs += 1;
    if (sport === null) plan.noSportClubs += 1;
    if (countedNow > 0 && countedNext === 0) plan.zeroedClubs += 1;
  }
  return plan;
}

/** 套用前的俱樂部層級數字，供重算後比對；不含成員與 uid。 */
export async function clubSportSnapshot(deps: CpDeps, pairs: ClubSportPlan['pairs']): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  for (let i = 0; i < pairs.length; i += GET_BATCH) {
    const refs = pairs.slice(i, i + GET_BATCH).map(p => deps.db.doc(`${CONTRIB_COLLECTION}/${recomputeKey(p.teamId, p.cid)}`));
    for (const s of await deps.db.getAll(...refs, { fieldMask: ['teamId', 'cid', 'club', 'card'] })) if (s.exists) out.push(s.data()!);
  }
  return out;
}

/** 補重算標記。expected＝dry-run 看到的受影響場數，不一致就停。 */
export async function applyClubSportRecompute(
  deps: CpDeps, plan: ClubSportPlan, expected: number, max = PAIR_MAX
): Promise<{ marked: number; left: number }> {
  if (plan.scanMore) throw new Error('SCAN_INCOMPLETE');
  if (expected !== plan.affectedComps) throw new Error('CONFIRM_COUNT_MISMATCH');
  const marked = await markPairs(deps, plan.pairs.slice(0, max));
  return { marked, left: plan.pairs.length - marked };
}

export interface ClubSportArgs { apply: boolean; all: boolean; confirmCount: number | null; backup: string | null }

export function parseClubSportArgs(argv: string[], env: Record<string, string | undefined>): ClubSportArgs {
  if (env.GOOGLE_APPLICATION_CREDENTIALS) throw new Error('SERVICE_ACCOUNT_KEY_NOT_ALLOWED');
  const out: ClubSportArgs = { apply: false, all: false, confirmCount: null, backup: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--apply') out.apply = true;
    else if (argv[i] === '--all') out.all = true;
    else if (argv[i] === '--confirm-count' && /^\d+$/.test(argv[i + 1] ?? '')) out.confirmCount = Number(argv[++i]);
    else if (argv[i] === '--backup' && argv[i + 1] && !argv[i + 1].startsWith('--')) out.backup = argv[++i];
    else throw new Error('BAD_ARGUMENT');
  }
  if (out.apply && (out.confirmCount === null || !out.backup)) throw new Error('APPLY_NEEDS_CONFIRM_COUNT_AND_BACKUP');
  return out;
}
