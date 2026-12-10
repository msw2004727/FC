/**
 * 名單職務同步：公開名單 roster/{plId}.cpRoles ＝ 該球員在本賽事 staff/{uid}.roles 的賽事職務。
 * 值是 CP_ROLES 依固定順序的子集合；空的就刪欄位。uid 只在 rosterPrivate，公開名單不放 uid。
 *
 * 兩支觸發器（index.ts cpOnStaffWritten、cpOnRosterPrivateWritten）都呼叫 syncRosterCpRoles，
 * 永遠讀最新狀態重算，所以重試、送達順序錯亂、兩支同時跑結果都一樣。
 * 只寫 roster 的 cpRoles 一個欄位，不寫 staff、rosterPrivate、audit（不會觸發自己或對方）。
 * log 不帶 uid（只帶 cid 與原因）。
 *
 * 回填（planRosterCpRolesBackfill）供 scripts/backfill-roster-cproles.mjs 使用；預設只計數。
 */
import { logger } from 'firebase-functions/v2';
import { FieldPath, type DocumentReference, type DocumentSnapshot, type Query, type Transaction } from 'firebase-admin/firestore';
import { CID_RE, FieldValue, ReadMeter, readDoc, readQuery, type CpDeps } from './context.js';
import { ANON_PLAYER } from './removal-plan.js';

/** 公開名單顯示的賽事職務，順序固定（主辦＞協辦＞裁判＞記分員）。 */
export const CP_ROLES = ['host', 'coHost', 'referee', 'scorer'] as const;
export type CpRole = (typeof CP_ROLES)[number];

const UID_MAX = 128;
/** 正常一人一列；多查幾筆是為了異常資料也能逐列處理，不會漏。 */
const ROW_SCAN = 5;

/** staff.roles 原值 → 白名單、去重、固定順序。非陣列當空。 */
export function cpRolesOf(raw: unknown): CpRole[] {
  if (!Array.isArray(raw)) return [];
  return CP_ROLES.filter(r => raw.includes(r));
}

/** roster 上現有的 cpRoles 是否已等於目標（目標空＝欄位不存在才算相同）。 */
export function sameCpRoles(current: unknown, next: readonly CpRole[]): boolean {
  if (next.length === 0) return current === undefined;
  return Array.isArray(current) && current.length === next.length && current.every((v, i) => v === next[i]);
}

export function validUid(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= UID_MAX && !v.includes('/');
}

type Data = Record<string, unknown> | null;

export type RosterPrivatePlan =
  | { kind: 'skip' }
  | { kind: 'bad'; reason: 'uid' }
  | { kind: 'sync'; uid: string };

/**
 * rosterPrivate 寫入要不要同步（純函式，不讀任何文件）。
 * 只有 uid 有變（新建帶 uid、null→有值、換 uid）才同步；刪除、uid 變 null、其他欄位變動都略過。
 * uid 變 null 只有個資移除去識別，roster.cpRoles 在同一交易已刪；刪除時 roster 也在同一交易刪。
 */
export function rosterPrivatePlan(before: Data, after: Data): RosterPrivatePlan {
  if (!after) return { kind: 'skip' };
  const uid = after.uid;
  if (uid === null || uid === undefined || uid === '') return { kind: 'skip' };
  if (before && before.uid === uid) return { kind: 'skip' };
  if (!validUid(uid)) return { kind: 'bad', reason: 'uid' };
  return { kind: 'sync', uid };
}

/** staff 寫入要不要同步：正規化後的職務前後相同就不用（只改 displayName、matchIds、expiresAt 等）。 */
export function staffChanged(before: Data, after: Data): boolean {
  const a = cpRolesOf(before?.roles);
  const b = cpRolesOf(after?.roles);
  return a.length !== b.length || a.some((r, i) => r !== b[i]);
}

interface Target { ref: DocumentReference; next: CpRole[] }

/** 讀階段：算出要寫的列。tx 為 null 時是交易外唯讀（回填 dry-run）。 */
async function targetsOf(deps: CpDeps, tx: Transaction | null, cid: string, uid: string): Promise<Target[]> {
  const rows = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/rosterPrivate`)
    .where('uid', '==', uid).limit(ROW_SCAN));
  if (rows.empty) return [];
  const staff = await readDoc(deps, tx, deps.db.doc(`competitions/${cid}/staff/${uid}`));
  const next = cpRolesOf(staff.exists ? staff.get('roles') : null);
  const out: Target[] = [];
  for (const rp of rows.docs) {
    // 去識別列（removedAt 有值）不寫；正常情況 uid 已是 null 查不到，這裡是第二道防線
    if (rp.get('removedAt') != null) continue;
    const ref = deps.db.doc(`competitions/${cid}/roster/${rp.id}`);
    const roster = await readDoc(deps, tx, ref);
    if (!roster.exists) continue;
    if (roster.get('displayName') === ANON_PLAYER) continue;
    if (sameCpRoles(roster.get('cpRoles'), next)) continue;
    out.push({ ref, next });
  }
  return out;
}

/** 冪等同步。回傳寫了幾列（與現值相同就 0）。交易錯誤照拋，讓觸發器重試。 */
export async function syncRosterCpRoles(deps: CpDeps, cid: string, uid: string): Promise<number> {
  return deps.db.runTransaction(async tx => {
    const targets = await targetsOf(deps, tx, cid, uid);
    for (const t of targets) {
      tx.update(t.ref, { cpRoles: t.next.length > 0 ? t.next : FieldValue.delete() });
    }
    return targets.length;
  });
}

/** cpOnStaffWritten 處理函式。回傳寫入列數（略過＝0）。 */
export async function handleStaffWritten(deps: CpDeps, cid: string, uid: string, before: Data, after: Data): Promise<number> {
  if (!CID_RE.test(cid)) {
    logger.error('cpOnStaffWritten bad data', { reason: 'cid' });
    return 0;
  }
  if (!validUid(uid)) {
    logger.error('cpOnStaffWritten bad data', { cid, reason: 'uid' });
    return 0;
  }
  if (!staffChanged(before, after)) return 0;
  return syncRosterCpRoles(deps, cid, uid);
}

/** cpOnRosterPrivateWritten 處理函式。判斷在任何讀取之前。回傳寫入列數。 */
export async function handleRosterPrivateWritten(
  deps: CpDeps, cid: string, plId: string, before: Data, after: Data
): Promise<number> {
  const plan = rosterPrivatePlan(before, after);
  if (plan.kind === 'skip') return 0;
  if (!CID_RE.test(cid)) {
    logger.error('cpOnRosterPrivateWritten bad data', { reason: 'cid' });
    return 0;
  }
  if (plan.kind === 'bad') {
    logger.error('cpOnRosterPrivateWritten bad data', { cid, plId, reason: plan.reason });
    return 0;
  }
  return syncRosterCpRoles(deps, cid, plan.uid);
}

// ── 回填（預設只計數；正式寫入要另外授權）──────────────────────────
export interface CpRolesBackfillResult {
  apply: boolean;
  comps: number;
  staffDocs: number;
  /** 有任一賽事職務的 staff 文件數 */
  staffWithRoles: number;
  /** 預計（dry-run）或實際（apply）寫入的名單列數 */
  rows: number;
  /** 本次讀取數（dry-run 與 apply 的掃描階段；apply 另有每人交易內重讀） */
  reads: number;
}

const PAGE = 300;

async function readAllPaged(deps: CpDeps, path: string): Promise<DocumentSnapshot[]> {
  const out: DocumentSnapshot[] = [];
  let last: DocumentSnapshot | null = null;
  for (;;) {
    let q: Query = deps.db.collection(path).orderBy(FieldPath.documentId()).limit(PAGE);
    if (last) q = q.startAfter(last);
    const snap = await readQuery(deps, null, q);
    out.push(...snap.docs);
    if (snap.size < PAGE) break;
    last = snap.docs[snap.docs.length - 1]!;
  }
  return out;
}

/**
 * 掃全部（或指定）賽事的 staff，對有職務的 uid 算出要寫的列。
 * apply=false 不寫任何文件；apply=true 才逐 uid 跑 syncRosterCpRoles（交易內重讀，與觸發器同一條路）。
 * 回傳只有計數，不含 uid、plId、cid。
 */
export async function planRosterCpRolesBackfill(
  deps: CpDeps, opts: { cids?: string[]; apply: boolean }
): Promise<CpRolesBackfillResult> {
  const meter = new ReadMeter();
  const counting: CpDeps = { ...deps, meter };
  const cids: string[] = [];
  if (opts.cids && opts.cids.length > 0) {
    for (const cid of opts.cids) {
      if (!CID_RE.test(cid)) continue;
      const snap = await readDoc(counting, null, deps.db.doc(`competitions/${cid}`));
      if (snap.exists) cids.push(cid);
    }
  } else {
    for (const d of await readAllPaged(counting, 'competitions')) cids.push(d.id);
  }
  let staffDocs = 0;
  let staffWithRoles = 0;
  let rows = 0;
  for (const cid of cids) {
    const staff = await readAllPaged(counting, `competitions/${cid}/staff`);
    staffDocs += staff.length;
    for (const s of staff) {
      if (cpRolesOf(s.get('roles')).length === 0) continue;
      staffWithRoles += 1;
      if (!validUid(s.id)) continue;
      if (opts.apply) rows += await syncRosterCpRoles(counting, cid, s.id);
      else rows += (await targetsOf(counting, null, cid, s.id)).length;
    }
  }
  deps.meter?.add(meter.reads);
  return { apply: opts.apply, comps: cids.length, staffDocs, staffWithRoles, rows, reads: meter.reads };
}

/**
 * CLI 參數（scripts/backfill-roster-cproles.mjs）。預設 dry-run。
 * --apply 必須同時給 --confirm-count（＝dry-run 的預計寫入列數）；--cid 可多個（逗號分隔）。
 * 設了 GOOGLE_APPLICATION_CREDENTIALS（金鑰檔）一律拒絕。
 */
export function parseCpRolesBackfillArgs(
  argv: readonly string[], env: Record<string, string | undefined>
): { apply: boolean; cids: string[] | null; confirmCount: number | null } {
  if (typeof env.GOOGLE_APPLICATION_CREDENTIALS === 'string' && env.GOOGLE_APPLICATION_CREDENTIALS.length > 0) {
    throw new Error('KEY_FILE_NOT_ALLOWED');
  }
  const out = { apply: false, cids: null as string[] | null, confirmCount: null as number | null };
  for (let i = 0; i < argv.length; i += 1) {
    const t = argv[i];
    const value = (code: string) => {
      const v = argv[i + 1];
      if (typeof v !== 'string' || v === '' || v.startsWith('--')) throw new Error(code);
      i += 1;
      return v;
    };
    if (t === '--apply') out.apply = true;
    else if (t === '--cid') {
      const list = value('MISSING_CID').split(',').map(s => s.trim()).filter(Boolean);
      if (list.length === 0 || list.some(c => !CID_RE.test(c))) throw new Error('INVALID_CID');
      out.cids = [...new Set(list)];
    } else if (t === '--confirm-count') {
      const n = Number(value('MISSING_CONFIRM_COUNT'));
      if (!Number.isInteger(n) || n < 0) throw new Error('INVALID_CONFIRM_COUNT');
      out.confirmCount = n;
    } else throw new Error('UNKNOWN_FLAG');
  }
  if (out.apply && out.confirmCount === null) throw new Error('APPLY_REQUIRES_CONFIRM_COUNT');
  if (!out.apply && out.confirmCount !== null) throw new Error('CONFIRM_COUNT_REQUIRES_APPLY');
  return out;
}
