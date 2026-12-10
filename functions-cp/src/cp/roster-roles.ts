/**
 * 名單職務同步：
 *  - roster/{plId}.cpRoles ＝ 該球員在本賽事 staff/{uid}.roles 的賽事職務（值是 CP_ROLES 依固定順序的子集合，空的刪欄位）。
 *  - roster/{plId}.clubRole ＝ 該球員在本隊所屬俱樂部的職位（captain=主席＞leader=經理＞coach=教練，只取最高，沒有就刪欄位）。
 *    clubRole 資料來源是 asia-main 鏡像 cpClubs/{teamId}（captainUids、leaderUids、coachUids），teamId 取 rosterPrivate.teamId。
 * uid 只在 rosterPrivate，公開名單不放 uid。
 *
 * 三支觸發器（index.ts cpOnStaffWritten、cpOnRosterPrivateWritten、cpOnClubMirrorWritten）都呼叫 syncRosterCpRoles，
 * 永遠讀最新狀態重算，所以重試、送達順序錯亂、多支同時跑結果都一樣（club 觸發器只處理差集 uid）。
 * 只寫 roster 的 cpRoles、clubRole 兩個欄位，不寫 staff、rosterPrivate、audit（不會觸發自己或對方）。
 * log 不帶 uid（只帶 cid 與原因）；club 觸發器 log 不帶 teamId 原文，只帶遮罩。
 *
 * 回填（planRosterCpRolesBackfill、planRosterClubRoleBackfill）供 scripts/backfill-roster-cproles.mjs、
 * scripts/backfill-roster-clubrole.mjs 使用；預設只計數。
 */
import { logger } from 'firebase-functions/v2';
import { FieldPath, type DocumentReference, type DocumentSnapshot, type Query, type Transaction } from 'firebase-admin/firestore';
import { CID_RE, FieldValue, ReadMeter, readDoc, readQuery, TEAM_ID_RE, type CpDeps } from './context.js';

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

/** 俱樂部職位（captain=主席＞leader=經理＞coach=教練，只取最高）。 */
export type ClubRole = 'captain' | 'leader' | 'coach';

/** 從 asia-main 鏡像 cpClubs/{teamId} 算 uid 的俱樂部職位（依序判定；非陣列當空）。 */
export function clubRoleOf(mirror: Record<string, unknown> | null | undefined, uid: string): ClubRole | null {
  if (!mirror) return null;
  const has = (key: 'captainUids' | 'leaderUids' | 'coachUids'): boolean => {
    const arr = mirror[key];
    return Array.isArray(arr) && arr.includes(uid);
  };
  if (has('captainUids')) return 'captain';
  if (has('leaderUids')) return 'leader';
  if (has('coachUids')) return 'coach';
  return null;
}

/** roster 上現有的 clubRole 是否已等於目標（next null ＝ 現值不是三值之一才算相同）。 */
export function sameClubRole(current: unknown, next: ClubRole | null): boolean {
  const isRole = (v: unknown): v is ClubRole => v === 'captain' || v === 'leader' || v === 'coach';
  if (next === null) return !isRole(current);
  return current === next;
}

/** 賽事是否進行中：文件存在（comp 非 null）且 endedAt 為 null/undefined 且 deletingAt 為 falsy。 */
export function compLive(comp: Record<string, unknown> | null | undefined): boolean {
  if (!comp) return false;
  return (comp.endedAt === null || comp.endedAt === undefined) && !comp.deletingAt;
}

/** cpOnClubMirrorWritten log 用：只留 teamId 前 13 碼。 */
export function maskTeam(teamId: string): string {
  return teamId.slice(0, 13);
}

/** before/after 兩份 club 鏡像之間俱樂部職位有變的 uid（含建立、刪除、換職位）；過濾合法 uid 後排序。 */
export function clubRoleChangedUids(before: Data, after: Data): string[] {
  const uids = new Set<string>();
  const collect = (m: Data) => {
    if (!m) return;
    for (const key of ['captainUids', 'leaderUids', 'coachUids']) {
      const arr = m[key];
      if (!Array.isArray(arr)) continue;
      for (const v of arr) if (typeof v === 'string') uids.add(v);
    }
  };
  collect(before);
  collect(after);
  const out: string[] = [];
  for (const uid of uids) {
    if (!validUid(uid)) continue;
    if (clubRoleOf(before, uid) !== clubRoleOf(after, uid)) out.push(uid);
  }
  return out.sort();
}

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

interface Target { ref: DocumentReference; patch: Record<string, unknown> }

/**
 * 讀階段：算出要寫的列與 patch（只放有變的欄位）。tx 為 null 時是交易外唯讀（回填 dry-run）。
 * opts.live 沒給：在交易讀階段讀 competitions/{cid} 一次（endedAt 與 deletingAt 判斷是否進行中）；有給就信任呼叫端。
 * live 且 teamId 合法時才讀 cpClubs/{teamId} 算 clubRole（同一次內同 teamId 只讀一次，用 Map 快取）。
 */
async function targetsOf(
  deps: CpDeps, tx: Transaction | null, cid: string, uid: string, opts?: { live?: boolean }
): Promise<Target[]> {
  const rows = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/rosterPrivate`)
    .where('uid', '==', uid).limit(ROW_SCAN));
  if (rows.empty) return [];
  let live = opts?.live;
  if (live === undefined) {
    const comp = await readDoc(deps, tx, deps.db.doc(`competitions/${cid}`));
    live = compLive(comp.exists ? comp.data() ?? null : null);
  }
  const staff = await readDoc(deps, tx, deps.db.doc(`competitions/${cid}/staff/${uid}`));
  const next = cpRolesOf(staff.exists ? staff.get('roles') : null);
  const mirrorCache = new Map<string, Record<string, unknown> | null>();
  const out: Target[] = [];
  for (const rp of rows.docs) {
    // 去識別列（removedAt 有值）不寫；正常情況 uid 已是 null 查不到，這裡是第二道防線。不看公開名：一般球員的公開名也可能就是「球員」
    if (rp.get('removedAt') != null) continue;
    const ref = deps.db.doc(`competitions/${cid}/roster/${rp.id}`);
    const roster = await readDoc(deps, tx, ref);
    if (!roster.exists) continue;
    const patch: Record<string, unknown> = {};
    if (!sameCpRoles(roster.get('cpRoles'), next)) {
      patch.cpRoles = next.length > 0 ? next : FieldValue.delete();
    }
    // live 才處理 clubRole；teamId 非法（或型別不對）就不動 clubRole
    if (live) {
      const teamId = rp.get('teamId');
      if (typeof teamId === 'string' && TEAM_ID_RE.test(teamId)) {
        if (!mirrorCache.has(teamId)) {
          const m = await readDoc(deps, tx, deps.db.doc(`cpClubs/${teamId}`));
          mirrorCache.set(teamId, m.exists ? m.data() ?? null : null);
        }
        const nextClub = clubRoleOf(mirrorCache.get(teamId) ?? null, uid);
        if (!sameClubRole(roster.get('clubRole'), nextClub)) {
          patch.clubRole = nextClub ?? FieldValue.delete();
        }
      }
    }
    if (Object.keys(patch).length === 0) continue;
    out.push({ ref, patch });
  }
  return out;
}

/** 冪等同步。回傳寫了幾列（與現值相同就 0）。交易錯誤照拋，讓觸發器重試。 */
export async function syncRosterCpRoles(
  deps: CpDeps, cid: string, uid: string, opts?: { live?: boolean }
): Promise<number> {
  return deps.db.runTransaction(async tx => {
    const targets = await targetsOf(deps, tx, cid, uid, opts);
    for (const t of targets) {
      tx.update(t.ref, t.patch);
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

/** club 鏡像觸發：一次事件最多處理的差集 uid 數與 (uid, 進行中賽事) 組合數。 */
const CLUB_UID_CAP = 50;
const CLUB_PAIR_CAP = 200;

/**
 * cpOnClubMirrorWritten 處理函式（asia-main 鏡像 cpClubs/{teamId} 寫入）。
 * 只處理俱樂部職位有變的差集 uid；對每個 uid 找出進行中賽事的球員身分，逐 (uid, cid) 重算 clubRole。
 * 差集為空就 0 讀 0 寫；有截斷時 log 只帶 teamId 遮罩、uid 差集總數、pairs，不帶 uid 原文。
 */
export async function handleClubMirrorWritten(
  deps: CpDeps, teamId: string, before: Data, after: Data
): Promise<{ pairs: number; rows: number; capped: boolean }> {
  if (!TEAM_ID_RE.test(teamId)) {
    logger.error('cpOnClubMirrorWritten bad data', { reason: 'teamId' });
    return { pairs: 0, rows: 0, capped: false };
  }
  const changed = clubRoleChangedUids(before, after);
  const totalUids = changed.length;
  if (totalUids === 0) return { pairs: 0, rows: 0, capped: false };
  let capped = totalUids > CLUB_UID_CAP;
  const uids = capped ? changed.slice(0, CLUB_UID_CAP) : changed;
  // 同一次事件內每個 cid 的賽事文件只讀一次（交易外）
  const compCache = new Map<string, boolean>();
  let pairs = 0;
  let rows = 0;
  outer:
  for (const uid of uids) {
    if (pairs >= CLUB_PAIR_CAP) { capped = true; break; }
    const mine = await readQuery(deps, null, deps.db.collection(`cpMine/${uid}/items`)
      .where('roles', 'array-contains', 'player').limit(100));
    for (const doc of mine.docs) {
      const cid = doc.id;
      if (!CID_RE.test(cid)) continue;
      if (!compCache.has(cid)) {
        const cs = await readDoc(deps, null, deps.db.doc(`competitions/${cid}`));
        compCache.set(cid, compLive(cs.exists ? cs.data() ?? null : null));
      }
      if (!compCache.get(cid)) continue;
      if (pairs >= CLUB_PAIR_CAP) { capped = true; break outer; }
      rows += await syncRosterCpRoles(deps, cid, uid, { live: true });
      pairs += 1;
    }
  }
  if (capped) {
    logger.warn('cpOnClubMirrorWritten cap', { team: maskTeam(teamId), uids: totalUids, pairs });
  }
  return { pairs, rows, capped };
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
 * 掃全部（或指定）進行中賽事的 rosterPrivate，取 uid 合法且 removedAt 為 null 的列，uid 去重後重算 clubRole。
 * apply=false 不寫任何文件；apply=true 才逐 (cid, uid) 跑 syncRosterCpRoles({ live: true })。
 * 已結束（endedAt 有值）或刪除中（deletingAt 有值）的賽事略過。回傳只有計數。
 */
export async function planRosterClubRoleBackfill(
  deps: CpDeps, opts: { cids?: string[]; apply: boolean }
): Promise<{ apply: boolean; comps: number; liveComps: number; rowsScanned: number; rows: number; reads: number }> {
  const meter = new ReadMeter();
  const counting: CpDeps = { ...deps, meter };
  const comps = new Map<string, Record<string, unknown> | null>();
  if (opts.cids && opts.cids.length > 0) {
    for (const cid of opts.cids) {
      if (!CID_RE.test(cid)) continue;
      const snap = await readDoc(counting, null, deps.db.doc(`competitions/${cid}`));
      if (snap.exists) comps.set(cid, snap.data() ?? null);
    }
  } else {
    for (const d of await readAllPaged(counting, 'competitions')) comps.set(d.id, d.data() ?? null);
  }
  let liveComps = 0;
  let rowsScanned = 0;
  let rows = 0;
  for (const [cid, data] of comps) {
    if (!compLive(data)) continue;
    liveComps += 1;
    const privs = await readAllPaged(counting, `competitions/${cid}/rosterPrivate`);
    const uids = new Set<string>();
    for (const p of privs) {
      rowsScanned += 1;
      if (p.get('removedAt') != null) continue;
      const uid = p.get('uid');
      if (!validUid(uid)) continue;
      uids.add(uid);
    }
    for (const uid of uids) {
      if (opts.apply) rows += await syncRosterCpRoles(counting, cid, uid, { live: true });
      else rows += (await targetsOf(counting, null, cid, uid, { live: true })).length;
    }
  }
  deps.meter?.add(meter.reads);
  return { apply: opts.apply, comps: comps.size, liveComps, rowsScanned, rows, reads: meter.reads };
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
