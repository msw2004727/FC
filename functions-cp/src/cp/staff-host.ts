/**
 * cpHost 第 4 步最小指派：assignStaff、removeStaff；邀請記分員：createInvite、revokeInvite（接受邀請 acceptInvite 在 participant.ts）。
 * assignStaff 只能指派呼叫者自己，或已經有 staff 文件的人；其他人走邀請（一次性代碼，只存雜湊）。
 * 只處理記分角色 scorer／referee。共同主辦走 createInvite 邀請（只限主辦發）或 addCoHosts 直接新增（只限主辦）；協辦本人可 leaveCoHost 退出。工作人員仍不做「指派」；移除時若傳入 coHost，仍照契約判斷。
 *
 * 權限：launchGate（外層）→ 交易內 loadComp → assertCompVisible → hostAccess（與 assertHostOrCo 同一套）
 * → 未下架、未刪除中、未取消、未結束（結束沿用 match-host 的寬限：末場確認 3 天，管理員不受限）。
 * 公開場次不放 uid。稽核只記操作者雜湊與對象 uid 雜湊。
 *
 * cpMine 一律在交易內用 prepareMine(..., { scoreRoles }) 讀取後整份重算；記分角色空了且沒有其他索引角色就刪文件。
 * 讀取預算：assignStaff ≤ 閘門 2＋賽事 1＋主辦判斷 ≤2＋對象 staff 1＋cpMine 1＋場次 ≤100；
 * removeStaff ≤ 閘門 2＋賽事 1＋主辦判斷 ≤2＋對象 staff 1＋cpMine 1；
 * 拿掉 coHost 時另加「他發出的邀請」查詢 max(1, n) 讀（n ≤ INVITE_MAX），open 的改 revoked（+n 寫）。
 * 共同主辦改動他人時，俱樂部代表判斷另 +1 讀（cpClubs/{teamId}）；動自己或主辦時 +0。
 * K10 成員編號用這次已讀的賽事文件 staffSeq，+0 讀。只有新建 staff 才多寫 1 次賽事文件。
 * 呼叫者就是對象、而且主辦判斷已經讀過那份 staff 時直接重用，省 1 讀。
 * 記分守門（assertMayTouchStaff）只用已經讀到的 roles，不加讀。被拒時不再讀場次與 cpMine。
 * removeStaff 先跑 decideRemoval（要移除 host 仍是 STAFF_PROTECTED），通過後才跑守門。
 *
 * addCoHosts（個人主辦 n 人、公開期）讀 4+3n（閘門 1＋賽事 1＋主辦 1＋配額 1；每人 staff＋users＋cpMine）、
 * 寫 4n+2（每人 staff＋cpMine＋外送匣＋稽核、賽事文件 1、配額 1）；俱樂部 +1 讀（代表清單；主辦判斷本來就 1 讀）；
 * 內部期閘門 +1 讀、每人 +1 讀（testers）。
 * leaveCoHost 讀 ≤ 閘門 1＋賽事 1＋staff 1＋cpMine 1＋邀請 max(1, n)（n ≤ INVITE_MAX）。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { DocumentReference, DocumentSnapshot, Transaction } from 'firebase-admin/firestore';
import { CpError, bad, deny, notFound, pre } from './errors.js';
import {
  CID_RE,
  FieldValue,
  IVID_RE,
  Timestamp,
  actorHash,
  assertCompVisible,
  clubRepUids,
  hostAccess,
  isAdmin,
  isClubRep,
  loadComp,
  newId,
  readDoc,
  readQuery,
  requireId,
  writeAudit,
  type Caller,
  type CompDoc,
  type CpDeps,
  type GateResult,
  type HostAccess
} from './context.js';
import { prepareMine, type ScoreRole } from './mine.js';
import { assertNotEnded } from './match-host.js';
import { cleanLine, findBannedWord } from './text.js';
import { onlyKeys } from './validate.js';

/** 建賽時主辦 staff 的固定編號，也是缺 staffSeq 時當成的「目前已知最大號」。 */
export const HOST_MEMBER_NO = 1;

/**
 * 新 staff 的 memberNo。staffSeq 缺值、非整數或小於 1 時，已知最大號當 1，再加 1。
 * 不回收已刪除的號碼：呼叫端把這個值寫回賽事文件的 staffSeq。已存在的文件不要呼叫。
 */
export function memberNoForNewStaff(staffSeq: unknown): number {
  const known = typeof staffSeq === 'number' && Number.isInteger(staffSeq) && staffSeq >= HOST_MEMBER_NO
    ? staffSeq
    : HOST_MEMBER_NO;
  return known + 1;
}

const UID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MTID_RE = /^mt_[A-Za-z0-9]{20}$/;
/** 沒帶 expiresAt 時：末場時刻再加 7 天。 */
export const SCORE_ASSIGN_MS = 7 * 86400_000;
const EXPIRES_MAX = 8_640_000_000_000;
/**
 * 共同主辦每場賽事上限（12-03 由 3 改 5；邀請路徑 participant.ts acceptCoHost 與 createInvite 共用；
 * 超過上限只擋新增，已有人數不會壞）。
 */
export const COHOST_MAX = 5;
/** 每位主辦任意 24 小時內最多新增 10 位協辦（管理員不限）。 */
export const COHOST_ADD_DAILY_MAX = 10;
export const COHOST_ADD_WINDOW_MS = 86_400_000;
/** 每場累計實際新增上限，只增不減，存在賽事文件 coHostAddSeq（管理員不限）。 */
export const COHOST_ADD_COMP_MAX = 20;
/** 共同主辦邀請預設 TTL（3 天）。 */
export const COHOST_INVITE_TTL_MS = 3 * 86400_000;
/** 共同主辦邀請上限（7 天，與末場+7 天取較早者）。 */
export const COHOST_INVITE_MAX_MS = 7 * 86400_000;

/**
 * 新增協辦的容量檢查：count + toAdd > max 時 not ok。remaining 為目前剩餘可新增數，
 * 最低為 0（count 已超過 max 時：例如 COHOST_MAX 由 5 回退到 3，已有 4～5 人的賽事仍要能運作）。
 */
export function coHostCapacity(
  count: number, toAdd: number, max: number = COHOST_MAX
): { ok: true } | { ok: false; max: number; remaining: number } {
  if (count + toAdd > max) {
    return { ok: false, max, remaining: Math.max(0, max - count) };
  }
  return { ok: true };
}

const SCORE_ORDER = ['scorer', 'referee'] as const;
const ASSIGN_KEYS = ['action', 'cid', 'uid', 'roles', 'matchIds', 'expiresAt'];
const REMOVE_KEYS = ['action', 'cid', 'uid', 'roles'];

export interface AssignedShape {
  roles: readonly string[];
  matchIds: readonly string[];
  /** null 表示不過期（Rules：expiresAt == null 或 request.time < expiresAt）。 */
  expiresAtMs: number | null;
}

/**
 * 與 Rules assignedData 同一條件：roles 含 scorer 或 referee、matchIds 含本場、未過期。
 * 過期比較是 now < expiresAt（剛好等於現在不算未過期）。
 */
export function assignedDataOk(staff: AssignedShape, mt: string, nowMs: number): boolean {
  const scored = staff.roles.includes('scorer') || staff.roles.includes('referee');
  const listed = staff.matchIds.includes(mt);
  const fresh = staff.expiresAtMs == null || nowMs < staff.expiresAtMs;
  return scored && listed && fresh;
}

/** 保留 host／coHost 與其他非記分角色，記分角色改成這次指定的集合（scorer 在前）。 */
export function staffRolesAfterAssign(existing: readonly string[], score: readonly ScoreRole[]): string[] {
  return [...existing.filter(r => r !== 'scorer' && r !== 'referee'), ...canonScore(score)];
}

export type RemoveDecision =
  | { ok: false; reason: 'STAFF_PROTECTED' | 'FORBIDDEN' }
  | { ok: true; roles: string[]; scoreRoles: ScoreRole[]; clearMatches: boolean };

/**
 * 主辦角色不可移除（STAFF_PROTECTED，呼叫者是誰都一樣）。
 * 共同主辦只有主辦能移除；共同主辦呼叫回 FORBIDDEN。
 * 沒有帶 host／coHost 時只動記分角色，主辦文件會留下。
 */
export function decideRemoval(current: readonly string[], requested: readonly string[], primary: boolean): RemoveDecision {
  const removing = new Set(requested);
  if (current.includes('host') && removing.has('host')) return { ok: false, reason: 'STAFF_PROTECTED' };
  if (current.includes('coHost') && removing.has('coHost') && !primary) return { ok: false, reason: 'FORBIDDEN' };
  const roles = current.filter(r => !removing.has(r));
  const scoreRoles = canonScore(roles);
  return { ok: true, roles, scoreRoles, clearMatches: scoreRoles.length === 0 };
}

/**
 * 共同主辦不得改動主辦或其他共同主辦的記分指派。
 * 三者同時成立才拒絕：不是自己、呼叫者不是主辦（primary 為 false）、對象現有 roles 含 host 或 coHost。
 * 主辦（個人 staff host、俱樂部目前代表、管理員；這三種 primary 為 true）與改自己不受限。不讀文件。
 */
export function assertMayTouchStaff(existingRoles: readonly string[], isSelf: boolean, primary: boolean): void {
  if (isSelf || primary) return;
  if (existingRoles.includes('host') || existingRoles.includes('coHost')) throw deny('FORBIDDEN');
}

/**
 * 俱樂部賽事：共同主辦不得改動目前代表（代表的 staff 可能只有 scorer，沒有 host）。
 * 先跑 assertMayTouchStaff；不拒絕且動別人時多讀俱樂部鏡像，代表就拒（+1 讀，只在共同主辦動他人時發生）。
 */
async function assertMayTouchTarget(
  deps: CpDeps,
  tx: Transaction,
  comp: CompDoc,
  access: HostAccess,
  targetUid: string,
  callerUid: string,
  existingRoles: readonly string[]
): Promise<void> {
  assertMayTouchStaff(existingRoles, targetUid === callerUid, access.primary);
  if (!access.primary && targetUid !== callerUid && comp.hostType === 'club' && typeof comp.hostTeamId === 'string') {
    if ((await isClubRep(deps, tx, comp.hostTeamId, targetUid)).ok) throw deny('FORBIDDEN');
  }
}

/** 接受共同主辦邀請：已是 host 或 coHost 拒絕；其他既有角色保留在後面。 */
export function decideCoHostAccept(existing: readonly string[]):
  | { ok: false; reason: 'ALREADY_HOST' | 'ALREADY_COHOST' }
  | { ok: true; roles: string[] } {
  if (existing.includes('host')) return { ok: false, reason: 'ALREADY_HOST' };
  if (existing.includes('coHost')) return { ok: false, reason: 'ALREADY_COHOST' };
  return { ok: true, roles: ['coHost', ...existing.filter(r => r !== 'coHost')] };
}

export type CoHostTargetInput = {
  userExists: boolean;
  restricted: boolean;
  userRole: unknown;
  staffRoles: readonly string[];
  clubRep: boolean;
  testerOk: boolean;
};

export type CoHostTargetDecision =
  | { kind: 'add'; roles: string[] }
  | { kind: 'already' }
  | { kind: 'reject'; reason: 'USER_NOT_FOUND' | 'COHOST_IS_HOST' | 'COHOST_TARGET_NO_ACCESS' };

/**
 * 直接新增協辦時，逐一判斷對象能不能加。判斷順序（很重要）：
 * 1. 不存在或被限制 → USER_NOT_FOUND（不洩漏原因）
 * 2. 已是 host（staff host、俱樂部代表、主庫 admin／super_admin）→ COHOST_IS_HOST
 * 3. 非測試者（內部期才檢查）→ COHOST_TARGET_NO_ACCESS
 * 4. 已是 coHost → already
 * 5. 其餘 → add；roles 用 decideCoHostAccept（coHost 放最前、其他既有角色保留）
 */
export function decideCoHostTarget(t: CoHostTargetInput): CoHostTargetDecision {
  if (!t.userExists || t.restricted) return { kind: 'reject', reason: 'USER_NOT_FOUND' };
  const isHost = t.staffRoles.includes('host')
    || t.clubRep
    || t.userRole === 'admin'
    || t.userRole === 'super_admin';
  if (isHost) return { kind: 'reject', reason: 'COHOST_IS_HOST' };
  if (!t.testerOk) return { kind: 'reject', reason: 'COHOST_TARGET_NO_ACCESS' };
  const accepted = decideCoHostAccept(t.staffRoles);
  if (accepted.ok) return { kind: 'add', roles: accepted.roles };
  return { kind: 'already' };
}

/** 邀請發行者：管理員 → admin；俱樂部 → clubRep；其餘 → host。 */
export function issuerOf(caller: Caller, comp: CompDoc): 'admin' | 'clubRep' | 'host' {
  if (isAdmin(caller)) return 'admin';
  if (comp.hostType === 'club') return 'clubRep';
  return 'host';
}

/**
 * 記分員邀請要不要記發邀請者（顧問 §3.799 政策②）：只有共同主辦（非主辦、staff 含 coHost）發的才記，
 * 移除他的共同主辦時才能找回並撤銷。主辦、俱樂部代表、管理員發的不記，維持原本形狀。
 */
export function stampScoreInviteIssuer(primary: boolean, callerRoles: readonly string[]): boolean {
  return !primary && callerRoles.includes('coHost');
}

/**
 * 移除共同主辦時要撤的邀請：仍 open、而且是他以共同主辦身分發的（issuer 'coHost'）。已用、已撤的不動。
 * open 但已過期的也一起改 revoked（本來就接受不了；改成非 open 後，資料移除流程可直接改假名）。
 * 他後來若成了俱樂部代表，以前以共同主辦身分發的仍照 issuer 撤；以代表身分發的不記 createdBy，不受影響。
 */
export function revocableOnCoHostRemoval(iv: { get(field: string): unknown }): boolean {
  return iv.get('status') === 'open' && iv.get('issuer') === 'coHost';
}

/** 有給就用（不得早於現在）；沒給則 lastMatchAt + 7 天，算出來早於現在也拒。 */
export function resolveExpiresAt(given: number | null, lastMatchAtMs: number, nowMs: number): number {
  const exp = given ?? lastMatchAtMs + SCORE_ASSIGN_MS;
  if (!Number.isInteger(exp) || exp < nowMs || exp > EXPIRES_MAX) {
    throw bad('FIELD_RANGE', { field: 'expiresAt', min: nowMs, max: EXPIRES_MAX });
  }
  return exp;
}

export function canonScore(list: readonly string[]): ScoreRole[] {
  const found = new Set(list);
  return SCORE_ORDER.filter(r => found.has(r));
}

export function stringList(snap: DocumentSnapshot, field: string): string[] {
  if (!snap.exists) return [];
  const raw = snap.get(field);
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
}

export function scoreRolesInput(v: unknown): ScoreRole[] {
  if (!Array.isArray(v)) throw bad('FIELD_TYPE', { field: 'roles' });
  if (v.length < 1 || v.length > SCORE_ORDER.length) {
    throw bad('FIELD_RANGE', { field: 'roles', min: 1, max: SCORE_ORDER.length });
  }
  const out: ScoreRole[] = [];
  for (const r of v) {
    if (r !== 'scorer' && r !== 'referee') throw bad('FIELD_ENUM', { field: 'roles' });
    if (out.includes(r)) throw bad('FIELD_DUPLICATE', { field: 'roles' });
    out.push(r);
  }
  return canonScore(out);
}

/** 邀請角色解析：coHost 必須剛好是 ['coHost']；其他交給 scoreRolesInput。 */
export function inviteRolesInput(v: unknown): { coHost: true } | { coHost: false; roles: ScoreRole[] } {
  if (!Array.isArray(v)) throw bad('FIELD_TYPE', { field: 'roles' });
  if (v.includes('coHost')) {
    if (v.length !== 1) throw bad('FIELD_ENUM', { field: 'roles' });
    return { coHost: true };
  }
  return { coHost: false, roles: scoreRolesInput(v) };
}

function removeRolesInput(v: unknown): string[] {
  if (v == null) return ['scorer', 'referee'];
  const allowed = ['host', 'coHost', 'scorer', 'referee'];
  if (!Array.isArray(v)) throw bad('FIELD_TYPE', { field: 'roles' });
  if (v.length < 1 || v.length > allowed.length) throw bad('FIELD_RANGE', { field: 'roles', min: 1, max: allowed.length });
  const out: string[] = [];
  for (const r of v) {
    if (typeof r !== 'string' || !allowed.includes(r)) throw bad('FIELD_ENUM', { field: 'roles' });
    if (out.includes(r)) throw bad('FIELD_DUPLICATE', { field: 'roles' });
    out.push(r);
  }
  return out;
}

export function matchIdsInput(v: unknown): string[] {
  if (!Array.isArray(v)) throw bad('FIELD_TYPE', { field: 'matchIds' });
  if (v.length > 100) throw bad('FIELD_RANGE', { field: 'matchIds', min: 0, max: 100 });
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of v) {
    if (typeof id !== 'string' || !MTID_RE.test(id)) throw bad('BAD_ID', { field: 'matchIds' });
    if (seen.has(id)) throw bad('FIELD_DUPLICATE', { field: 'matchIds' });
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * 協辦清單解析（直接新增 addCoHosts 用）：非空、≤COHOST_MAX、元素皆 UID_RE、不重複、不含呼叫者。
 * 檢查順序：先整個陣列跑 BAD_ID，再跑重複，最後 SELF（BAD_ID 優先於 SELF）。
 */
export function coHostUidsInput(v: unknown, callerUid: string): string[] {
  if (!Array.isArray(v)) throw bad('FIELD_TYPE', { field: 'uids' });
  if (v.length < 1 || v.length > COHOST_MAX) {
    throw bad('FIELD_RANGE', { field: 'uids', min: 1, max: COHOST_MAX });
  }
  for (const u of v) {
    if (typeof u !== 'string' || !UID_RE.test(u)) throw bad('BAD_ID', { field: 'uids' });
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const u of v) {
    if (seen.has(u)) throw bad('FIELD_DUPLICATE', { field: 'uids' });
    seen.add(u);
    out.push(u);
  }
  if (out.includes(callerUid)) throw bad('COHOST_SELF');
  return out;
}

/** 共同主辦邀請不帶場次：省略或 [] 均可，其餘一律拒。 */
export function coHostMatchIdsInput(v: unknown): string[] {
  if (v == null || (Array.isArray(v) && v.length === 0)) return [];
  throw bad('FIELD_RANGE', { field: 'matchIds', min: 0, max: 0 });
}

/** 有帶才檢查；省略回 null，交給交易內用末場+7 天。 */
function expiresGiven(v: unknown, nowMs: number): number | null {
  if (v == null) return null;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < nowMs || v > EXPIRES_MAX) {
    throw bad('FIELD_RANGE', { field: 'expiresAt', min: nowMs, max: EXPIRES_MAX });
  }
  return v;
}

async function openHost(
  deps: CpDeps, tx: Transaction, caller: Caller, gate: GateResult, cid: string
): Promise<{ comp: CompDoc; access: HostAccess }> {
  const comp = await loadComp(deps, tx, cid);
  assertCompVisible(comp, gate);
  const access = await hostAccess(deps, tx, cid, comp, caller);
  if (comp.hidden && !isAdmin(caller)) throw pre('COMPETITION_HIDDEN');
  if (comp.deletingAt) throw pre('COMPETITION_DELETING');
  if (comp.status === 'cancelled') throw pre('COMPETITION_CLOSED');
  assertNotEnded(deps, comp, caller);
  return { comp, access };
}

/** 呼叫者就是對象、而且主辦判斷已經讀過這份 staff 時直接重用，省 1 讀。 */
function targetStaff(deps: CpDeps, tx: Transaction, access: HostAccess, cid: string, uid: string, callerUid: string) {
  if (access.callerStaff && uid === callerUid) return Promise.resolve(access.callerStaff);
  return readDoc(deps, tx, deps.db.doc(`competitions/${cid}/staff/${uid}`));
}

async function readMatches(deps: CpDeps, tx: Transaction, cid: string, matchIds: readonly string[]) {
  if (matchIds.length === 0) return [];
  const refs = matchIds.map(id => deps.db.doc(`competitions/${cid}/matches/${id}`));
  const first = refs[0];
  if (!first) return [];
  // 一批讀完（上限 100）。缺的文件也算 1 讀，接著整筆拒絕、不寫。
  const snaps = await tx.getAll(first, ...refs.slice(1));
  deps.meter?.add(snaps.length);
  return snaps;
}

export async function assignStaff(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ASSIGN_KEYS);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const uid = requireUid(input.uid);
  const nowMs = deps.now().getTime();
  const scoreRoles = scoreRolesInput(input.roles);
  const matchIds = matchIdsInput(input.matchIds);
  const givenExp = expiresGiven(input.expiresAt, nowMs);

  return deps.db.runTransaction(async tx => {
    const { comp, access } = await openHost(deps, tx, caller, gate, cid);
    const exp = resolveExpiresAt(givenExp, comp.lastMatchAt.toMillis(), nowMs);
    const staffSnap = await targetStaff(deps, tx, access, cid, uid, caller.uid);
    if (uid !== caller.uid && !staffSnap.exists) throw notFound('STAFF_NOT_FOUND');
    const existing = stringList(staffSnap, 'roles');
    // 讀到對象 staff 之後、任何寫入之前。被拒就不再讀場次與 cpMine。
    await assertMayTouchTarget(deps, tx, comp, access, uid, caller.uid, existing);
    const snaps = await readMatches(deps, tx, cid, matchIds);
    if (snaps.some(s => !s.exists)) throw notFound('MATCH_NOT_FOUND');

    const roles = staffRolesAfterAssign(existing, scoreRoles);
    // 讀在所有寫入之前。整份重算，空了就刪。
    const writeMine = await prepareMine(deps, tx, uid, cid, comp, { scoreRoles });

    const now = FieldValue.serverTimestamp();
    const ref = deps.db.doc(`competitions/${cid}/staff/${uid}`);
    // 已存在的文件不改 memberNo，也不寫賽事文件。新建才配下一號，號碼不回收。
    if (staffSnap.exists) {
      tx.set(ref, {
        roles,
        matchIds,
        expiresAt: Timestamp.fromMillis(exp),
        updatedAt: now
      }, { merge: true });
    } else {
      const memberNo = memberNoForNewStaff(comp.staffSeq);
      tx.set(ref, {
        roles,
        matchIds,
        expiresAt: Timestamp.fromMillis(exp),
        memberNo,
        updatedAt: now,
        createdAt: now
      }, { merge: true });
      tx.update(deps.db.doc(`competitions/${cid}`), { staffSeq: memberNo });
    }
    writeMine();
    writeAudit(deps, tx, cid, caller, 'assignStaff', {
      target: actorHash(cid, uid),
      roles: scoreRoles,
      matchCount: matchIds.length
    });
    return { roles, matchCount: matchIds.length, expiresAt: exp };
  });
}

/**
 * 移除或退出協辦時要撤的邀請：對方以共同主辦身分發出、還沒用、仍 open 的（issuer 'coHost'）。
 * 每場邀請總數 ≤ INVITE_MAX（inviteSeq 只增不減），只用 createdBy 單欄等值查，不需複合索引。
 */
export async function readCoHostIssuedInvites(
  deps: CpDeps, tx: Transaction, cid: string, uid: string
): Promise<DocumentReference[]> {
  const snap = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/invites`)
    .where('createdBy', '==', actorHash(cid, uid)).limit(INVITE_MAX));
  return snap.docs.filter(revocableOnCoHostRemoval).map(d => d.ref);
}

export async function removeStaff(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, REMOVE_KEYS);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const uid = requireUid(input.uid);
  const requested = removeRolesInput(input.roles);

  return deps.db.runTransaction(async tx => {
    const { comp, access } = await openHost(deps, tx, caller, gate, cid);
    const staffSnap = await targetStaff(deps, tx, access, cid, uid, caller.uid);
    if (!staffSnap.exists) throw notFound('STAFF_NOT_FOUND');
    const current = stringList(staffSnap, 'roles');
    // 先決定移除：要移除 host → STAFF_PROTECTED，先於記分守門。通過後才看能不能動這個人。
    const decision = decideRemoval(current, requested, access.primary);
    if (!decision.ok) {
      if (decision.reason === 'FORBIDDEN') throw deny('FORBIDDEN');
      throw pre(decision.reason);
    }
    await assertMayTouchTarget(deps, tx, comp, access, uid, caller.uid, current);
    const prevMatches = stringList(staffSnap, 'matchIds');
    const writeMine = await prepareMine(deps, tx, uid, cid, comp, {
      scoreRoles: decision.scoreRoles,
      coHost: decision.roles.includes('coHost')
    });
    // 拿掉共同主辦：他以共同主辦身分發出、還沒用的邀請一起撤銷（讀在所有寫入之前）。
    const removingCoHost = current.includes('coHost') && !decision.roles.includes('coHost');
    const revokeRefs = removingCoHost
      ? await readCoHostIssuedInvites(deps, tx, cid, uid)
      : [];

    const ref = deps.db.doc(`competitions/${cid}/staff/${uid}`);
    const now = FieldValue.serverTimestamp();
    if (decision.roles.length === 0) tx.delete(ref);
    else {
      tx.set(ref, {
        roles: decision.roles,
        matchIds: decision.clearMatches ? [] : prevMatches,
        expiresAt: decision.clearMatches ? null : (staffSnap.get('expiresAt') ?? null),
        updatedAt: now
      }, { merge: true });
    }
    // 移除共同主辦時同步下修賽事計數器（寫在所有讀取之後）
    if (removingCoHost) {
      tx.update(deps.db.doc(`competitions/${cid}`), {
        coHostCount: Math.max(0, coHostCountOf(comp.coHostCount) - 1)
      });
    }
    for (const r of revokeRefs) tx.update(r, { status: 'revoked', updatedAt: now });
    writeMine();
    const matchCount = decision.clearMatches ? 0 : prevMatches.length;
    writeAudit(deps, tx, cid, caller, 'removeStaff', {
      target: actorHash(cid, uid),
      roles: requested,
      matchCount,
      ...(removingCoHost ? { revokedInvites: revokeRefs.length, revokedIvIds: revokeRefs.map(r => r.id) } : {})
    });
    // revokedInviteIds：前端可直接從「尚未使用的邀請」清單拿掉，不必重讀。
    return { roles: decision.roles, deleted: decision.roles.length === 0, matchCount, revokedInviteIds: revokeRefs.map(r => r.id) };
  });
}

// ── 主辦直接新增／協辦本人退出（12-03）───────────────────────────────
// 主辦直接選人加協辦（addCoHosts）：交易外驗參數，交易內全部讀完才寫；上限 COHOST_MAX、每場累計 COHOST_ADD_COMP_MAX、
// 每人每日 COHOST_ADD_DAILY_MAX（管理員不限）。已有 staff 不碰 matchIds／expiresAt／memberNo，新建才配 memberNo。
// 協辦本人退出（leaveCoHost）：下架、取消、結束都能退（只擋刪除中），撤銷他以協辦身分發出的邀請。

export async function addCoHosts(
  deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>
) {
  onlyKeys(input, ['action', 'cid', 'uids']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const uids = coHostUidsInput(input.uids, caller.uid);
  const nowMs = deps.now().getTime();
  const admin = isAdmin(caller);

  return deps.db.runTransaction(async tx => {
    // ── 讀（全部讀完才寫）──
    const { comp, access } = await openHost(deps, tx, caller, gate, cid);
    if (!access.primary) throw deny('NOT_PRIMARY_HOST');
    if (comp.endedAt) throw pre('COMPETITION_ENDED');
    // 俱樂部賽事：目前代表不能加為協辦（代表就是主辦）；讀 1 次代表清單（主辦判斷本來就 1 讀）
    const repUids = (comp.hostType === 'club' && typeof comp.hostTeamId === 'string')
      ? await clubRepUids(deps, tx, comp.hostTeamId)
      : [];
    // 配額文件（管理員不讀、不寫）
    const quotaRef = admin ? null : deps.db.doc(`cpHostQuota/${caller.uid}`);
    const quotaSnap = quotaRef ? await readDoc(deps, tx, quotaRef) : null;
    const recent = quotaSnap && quotaSnap.exists
      ? recentCoHostAdds(quotaSnap.get('coHostAdds'), nowMs)
      : [];
    // 平行讀：staff（tx.getAll）、主庫 users（另一庫不能放進交易，與 participant.ts 讀顯示名同一做法）、
    // 內部期或內部賽事另讀 testers。
    const staffRefs = uids.map(u => deps.db.doc(`competitions/${cid}/staff/${u}`));
    const userRefs = uids.map(u => deps.mainDb.doc(`users/${u}`));
    const needTester = !gate.isPublic || comp.visibility !== 'public';
    const testerRefs = needTester ? uids.map(u => deps.db.doc(`cpConfig/launch/testers/${u}`)) : [];
    const [staffSnaps, userSnaps, testerSnaps] = await Promise.all([
      tx.getAll(...staffRefs),
      deps.mainDb.getAll(...userRefs),
      needTester ? tx.getAll(...testerRefs) : Promise.resolve([] as DocumentSnapshot[])
    ]);
    deps.meter?.add(staffSnaps.length + userSnaps.length + testerSnaps.length);

    // 逐一決定：任一個 reject 就整批不寫；params 只帶 n，不帶 uid。
    const toAdd: { uid: string; staffSnap: DocumentSnapshot; userSnap: DocumentSnapshot; roles: string[] }[] = [];
    for (let i = 0; i < uids.length; i++) {
      const uid = uids[i]!;
      const staffSnap = staffSnaps[i]!;
      const userSnap = userSnaps[i]!;
      const decision = decideCoHostTarget({
        userExists: userSnap.exists,
        restricted: userSnap.exists
          ? (userSnap.get('isRestricted') === true || userSnap.get('restricted') === true)
          : false,
        userRole: userSnap.exists ? userSnap.get('role') : null,
        staffRoles: stringList(staffSnap, 'roles'),
        clubRep: repUids.includes(uid),
        testerOk: needTester ? testerSnaps[i]!.exists : true
      });
      if (decision.kind === 'reject') {
        const n = i + 1;
        if (decision.reason === 'USER_NOT_FOUND') {
          throw new CpError('not-found', 'USER_NOT_FOUND', { n });
        }
        throw pre(decision.reason, { n });
      }
      if (decision.kind === 'add') toAdd.push({ uid, staffSnap, userSnap, roles: decision.roles });
    }

    if (toAdd.length === 0) {
      // 全部 already：冪等回傳，不寫任何東西
      return {
        cid,
        added: 0,
        already: uids.length,
        coHostCount: coHostCountOf(comp.coHostCount)
      };
    }

    // 上限檢查（依序：容量、每場累計、每日速率；管理員不受後兩者限制）
    const cap = coHostCapacity(coHostCountOf(comp.coHostCount), toAdd.length);
    if (!cap.ok) {
      throw new CpError('resource-exhausted', 'COHOST_LIMIT', { max: cap.max, remaining: cap.remaining });
    }
    if (!admin) {
      const seq = coHostAddSeqOf(comp.coHostAddSeq);
      if (seq + toAdd.length > COHOST_ADD_COMP_MAX) {
        throw new CpError('resource-exhausted', 'COHOST_ADD_COMP_LIMIT', { max: COHOST_ADD_COMP_MAX });
      }
      if (recent.length + toAdd.length > COHOST_ADD_DAILY_MAX) {
        throw new CpError('resource-exhausted', 'COHOST_ADD_RATE', { max: COHOST_ADD_DAILY_MAX });
      }
    }

    // cpMine 準備（平行；留到寫入階段才呼叫）
    const writeMines = await Promise.all(toAdd.map(d =>
      prepareMine(deps, tx, d.uid, cid, comp, {
        coHost: true,
        scoreRoles: canonScore(stringList(d.staffSnap, 'roles'))
      })
    ));

    // ── 寫 ──
    const now = FieldValue.serverTimestamp();
    let newStaffCount = 0;
    let lastMemberNo = 0;
    for (const d of toAdd) {
      const displayName = staffDisplayName(d.userSnap.get('displayName'), gate.bannedWords);
      const ref = deps.db.doc(`competitions/${cid}/staff/${d.uid}`);
      if (d.staffSnap.exists) {
        // 已存在：不碰 matchIds／expiresAt／memberNo
        tx.set(ref, { roles: d.roles, displayName, updatedAt: now }, { merge: true });
      } else {
        const memberNo = newStaffCount === 0 ? memberNoForNewStaff(comp.staffSeq) : lastMemberNo + 1;
        lastMemberNo = memberNo;
        newStaffCount += 1;
        tx.set(ref, {
          roles: d.roles,
          displayName,
          matchIds: [],
          expiresAt: null,
          memberNo,
          createdAt: now,
          updatedAt: now
        }, { merge: true });
      }
    }

    // 賽事文件只 update 一次
    const newCoHostCount = coHostCountOf(comp.coHostCount) + toAdd.length;
    const updateFields: Record<string, unknown> = {
      coHostCount: newCoHostCount,
      coHostAddSeq: coHostAddSeqOf(comp.coHostAddSeq) + toAdd.length
    };
    if (newStaffCount > 0) updateFields.staffSeq = lastMemberNo;
    tx.update(deps.db.doc(`competitions/${cid}`), updateFields);

    // 配額（非管理員）：recent 舊 + 這次新增
    if (quotaRef) {
      tx.set(quotaRef, {
        coHostAdds: [...recent, ...toAdd.map(() => Timestamp.fromMillis(nowMs))],
        updatedAt: now
      }, { merge: true });
    }

    // cpMine 寫入
    for (const fn of writeMines) fn();

    // 外送匣（每人一份）＋稽核（每人一筆；不放主辦名字）
    for (const d of toAdd) {
      tx.create(deps.db.collection('cpOutbox').doc(), {
        kind: 'cpCoHostAdded',
        channels: ['inbox'],
        cid,
        toUid: d.uid,
        compName: outboxCompName(comp.name, gate.bannedWords),
        status: 'pending',
        createdAt: now
      });
      writeAudit(deps, tx, cid, caller, 'addCoHost', {
        target: actorHash(cid, d.uid),
        via: 'direct'
      });
    }

    return {
      cid,
      added: toAdd.length,
      already: uids.length - toAdd.length,
      coHostCount: newCoHostCount
    };
  });
}

/**
 * 協辦本人退出。只擋刪除中；下架、取消、結束都能退。
 * 讀取全部在寫入之前：賽事 1、staff 1、cpMine 1、他發出的邀請 ≤ INVITE_MAX。
 */
export async function leaveCoHost(
  deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>
) {
  onlyKeys(input, ['action', 'cid']);
  const cid = requireId(input.cid, CID_RE, 'cid');

  return deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    if (comp.deletingAt) throw pre('COMPETITION_DELETING');

    const staffRef = deps.db.doc(`competitions/${cid}/staff/${caller.uid}`);
    const staffSnap = await readDoc(deps, tx, staffRef);
    if (!staffSnap.exists) throw pre('NOT_COHOST');
    const current = stringList(staffSnap, 'roles');
    if (!current.includes('coHost')) throw pre('NOT_COHOST');
    const roles = current.filter(r => r !== 'coHost');
    // matchIds、expiresAt 保留不動；只移 coHost
    const writeMine = await prepareMine(deps, tx, caller.uid, cid, comp, {
      coHost: false,
      scoreRoles: canonScore(roles)
    });
    const revokeRefs = await readCoHostIssuedInvites(deps, tx, cid, caller.uid);

    const now = FieldValue.serverTimestamp();
    if (roles.length === 0) tx.delete(staffRef);
    else tx.set(staffRef, { roles, updatedAt: now }, { merge: true });
    tx.update(deps.db.doc(`competitions/${cid}`), {
      coHostCount: Math.max(0, coHostCountOf(comp.coHostCount) - 1)
    });
    for (const r of revokeRefs) tx.update(r, { status: 'revoked', updatedAt: now });
    writeMine();
    writeAudit(deps, tx, cid, caller, 'leaveCoHost', {
      target: actorHash(cid, caller.uid),
      revokedInvites: revokeRefs.length,
      revokedIvIds: revokeRefs.map(r => r.id)
    });
    return {
      cid,
      roles,
      deleted: roles.length === 0,
      revokedInviteIds: revokeRefs.map(r => r.id)
    };
  });
}

// ── 邀請記分員（§5.5、§6.1）────────────────────────────────────────────
// competitions/{cid}/invites/{ivId}：codeHash、roles、matchIds、expiresAt、status、createdAt、updatedAt；
// 共同主辦邀請（roles 恰為 ['coHost']、matchIds 空）另存 createdBy（發邀請者雜湊）與 issuer（admin／clubRep／host）；
// 共同主辦發的記分員邀請也存 createdBy 與 issuer 'coHost'，移除他的共同主辦時一併撤銷（主辦等發的記分員邀請不存）；
// 接受後加 usedAt、usedMemberNo。主辦與共同主辦可讀 invites，所以文件不放任何 uid，也不放代碼原文。
// 代碼只在 createInvite 回傳一次。稽核只記雜湊與 ivId。

/** 每個賽事最多發出幾張邀請（inviteSeq，只增不減；撤銷不退額度）。 */
export const INVITE_MAX = 30;
/** 邀請代碼：randomBytes(16) 的 base64url，固定 22 字。 */
export const INVITE_CODE_RE = /^[A-Za-z0-9_-]{22}$/;
/** staff.displayName 上限（code point）。 */
export const STAFF_NAME_MAX = 30;
const HEX64_RE = /^[0-9a-f]{64}$/;
const CREATE_INVITE_KEYS = ['action', 'cid', 'roles', 'matchIds', 'expiresAt'];
const REVOKE_INVITE_KEYS = ['action', 'cid', 'ivId'];

export function newInviteCode(): string {
  return randomBytes(16).toString('base64url');
}

/** sha256(code) 十六進位小寫。 */
export function inviteCodeHash(code: string): string {
  return createHash('sha256').update(code, 'utf8').digest('hex');
}

/** 常數時間比對。存的雜湊不是 64 碼十六進位時一律不符。 */
export function inviteCodeMatches(code: string, stored: unknown): boolean {
  if (typeof stored !== 'string' || !HEX64_RE.test(stored)) return false;
  const a = Buffer.from(inviteCodeHash(code), 'hex');
  const b = Buffer.from(stored, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** 已用的邀請數：缺值、非整數或負數當 0。 */
export function inviteSeqOf(v: unknown): number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : 0;
}

/** 共同主辦計數：缺值、非有限、負數、非整數當 0。 */
export function coHostCountOf(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v >= 0 ? v : 0;
}

/** 協辦新增累計數（coHostAddSeq）：同 coHostCountOf。 */
export function coHostAddSeqOf(v: unknown): number {
  return coHostCountOf(v);
}

/**
 * 從配額文件的 coHostAdds 篩出最近 24 小時內的時間戳（含邊界：<= now、> now-window）。
 * 非陣列、非 Timestamp、未來時間一律忽略。
 */
export function recentCoHostAdds(raw: unknown, nowMs: number): Timestamp[] {
  if (!Array.isArray(raw)) return [];
  const cutoff = nowMs - COHOST_ADD_WINDOW_MS;
  return raw.filter((t): t is Timestamp =>
    t instanceof Timestamp && t.toMillis() > cutoff && t.toMillis() <= nowMs
  );
}

/**
 * 邀請到期：沒帶＝末場＋7 天；帶了不得早於現在、不得晚於末場＋7 天。
 * 末場＋7 天本身早於現在（賽事早就過了）也拒。
 */
export function resolveInviteExpiresAt(given: number | null, lastMatchAtMs: number, nowMs: number): number {
  const cap = lastMatchAtMs + SCORE_ASSIGN_MS;
  const exp = given ?? cap;
  if (!Number.isInteger(exp) || exp < nowMs || exp > cap) {
    throw bad('FIELD_RANGE', { field: 'expiresAt', min: nowMs, max: cap });
  }
  return exp;
}

/** 共同主辦邀請到期：預設 min(now+3d, cap)；cap = min(now+7d, 末場+7d)；給值超出 [now, cap] 拒。 */
export function resolveCoHostInviteExpiresAt(given: number | null, lastMatchAtMs: number, nowMs: number): number {
  const cap = Math.min(nowMs + COHOST_INVITE_MAX_MS, lastMatchAtMs + SCORE_ASSIGN_MS);
  const def = Math.min(nowMs + COHOST_INVITE_TTL_MS, cap);
  const exp = given ?? def;
  if (!Number.isInteger(exp) || exp < nowMs || exp > cap) {
    throw bad('FIELD_RANGE', { field: 'expiresAt', min: nowMs, max: cap });
  }
  return exp;
}

/** 主庫顯示名清理：NFKC 單行、≤30 字；空或含禁用字回 null（前端退回「成員 N」）。 */
export function staffDisplayName(raw: unknown, bannedWords: readonly string[]): string | null {
  const s = cleanLine(raw);
  if (!s) return null;
  const name = [...s].slice(0, STAFF_NAME_MAX).join('').trim();
  if (!name) return null;
  if (findBannedWord(name, bannedWords)) return null;
  return name;
}

/** 站內信賽事名稱清理：NFKC 單行、≤60 code point；空或含禁用字回 null（relay 用不帶名稱的通用文案）。 */
export function outboxCompName(raw: unknown, bannedWords: readonly string[]): string | null {
  const s = cleanLine(raw);
  if (!s) return null;
  const name = [...s].slice(0, 60).join('').trim();
  if (!name) return null;
  if (findBannedWord(name, bannedWords)) return null;
  return name;
}

export interface InviteMergeInput {
  /** 對象現有 staff（不存在時 roles、matchIds 為空、expiresAtMs 為 null）。 */
  existing: { roles: readonly string[]; matchIds: readonly string[]; expiresAtMs: number | null };
  invite: { roles: readonly string[]; matchIds: readonly string[]; expiresAtMs: number };
  /** 現在時刻：判斷原本的記分指派是否已過期。 */
  nowMs: number;
}

/**
 * 接受邀請後的 staff 指派：角色＝原本記分角色 ∪ 邀請角色（host／coHost 保留）；
 * 場次＝原本 ∪ 邀請（去重，超過 100 回 FIELD_RANGE 不寫）。
 * 到期（顧問 11-20「已有的不動」；Opus 審 P2 取代原本「取較晚者」——那會讓舊場次跟著延長、超出邀請範圍）：
 *   - 原本有仍有效的記分指派：到期不動（null＝不過期也保留），邀請的場次併入、沿用原本的到期。
 *   - 原本的記分指派已過期（expiresAt <= 現在）：視同沒有指派，舊場次不併入，場次與到期都只用邀請的。
 *   - 原本沒有記分角色（主辦建賽時的 expiresAt null、共同主辦）：null 不是指派，改用邀請的到期。
 */
export function mergeInviteAssignment({ existing, invite, nowMs }: InviteMergeInput) {
  const liveScore = canonScore(existing.roles).length > 0
    && (existing.expiresAtMs == null || nowMs < existing.expiresAtMs);
  const existingScore = liveScore ? canonScore(existing.roles) : [];
  const scoreRoles = canonScore([...existingScore, ...invite.roles]);
  const roles = staffRolesAfterAssign(existing.roles, scoreRoles);
  const matchIds = [...new Set([...(liveScore ? existing.matchIds : []), ...invite.matchIds])];
  if (matchIds.length > 100) throw bad('FIELD_RANGE', { field: 'matchIds', min: 0, max: 100 });
  const expiresAtMs: number | null = liveScore ? existing.expiresAtMs : invite.expiresAtMs;
  return { roles, scoreRoles, matchIds, expiresAtMs };
}

/**
 * 建立邀請：記分角色由主辦或共同主辦發；共同主辦邀請（CP-PO-04）只限主辦發、每場上限 COHOST_MAX。
 * 讀取：閘門 ≤2＋賽事 1＋主辦判斷 ≤2＋場次 n（≤100）。inviteSeq 用已讀的賽事文件，+0 讀。
 */
export async function createInvite(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, CREATE_INVITE_KEYS);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const nowMs = deps.now().getTime();
  const parsed = inviteRolesInput(input.roles);
  const coHost = parsed.coHost;
  // coHost 分支：coHost 角色固定為 ['coHost']、matchIds 只能空
  const scoreRoles: readonly ScoreRole[] = coHost ? [] : parsed.roles;
  const matchIds = coHost ? coHostMatchIdsInput(input.matchIds) : matchIdsInput(input.matchIds);
  // coHost 的 expiresAt 只檢型別；範圍交由交易內 resolveCoHostInviteExpiresAt 用 cap 檢查
  let givenExp: number | null;
  if (!coHost) givenExp = expiresGiven(input.expiresAt, nowMs);
  else if (input.expiresAt == null) givenExp = null;
  else if (typeof input.expiresAt === 'number' && Number.isInteger(input.expiresAt)) givenExp = input.expiresAt;
  else throw bad('FIELD_RANGE', { field: 'expiresAt', min: nowMs, max: nowMs + COHOST_INVITE_MAX_MS });

  return deps.db.runTransaction(async tx => {
    const { comp, access } = await openHost(deps, tx, caller, gate, cid);
    // 共同主辦只限主辦發（俱樂部代表、個人 host、管理員）
    if (coHost && !access.primary) throw deny('NOT_PRIMARY_HOST');
    // 已結束的賽事邀請永遠接受不了（接受者沒有寬限），不讓主辦寬限期或管理員白用額度（Opus 審 P3-3）
    if (comp.endedAt) throw pre('COMPETITION_ENDED');
    const seq = inviteSeqOf(comp.inviteSeq);
    if (seq >= INVITE_MAX) throw new CpError('resource-exhausted', 'INVITE_LIMIT', { max: INVITE_MAX });
    if (coHost && coHostCountOf(comp.coHostCount) >= COHOST_MAX) {
      throw new CpError('resource-exhausted', 'COHOST_LIMIT', { max: COHOST_MAX });
    }
    const exp = coHost
      ? resolveCoHostInviteExpiresAt(givenExp, comp.lastMatchAt.toMillis(), nowMs)
      : resolveInviteExpiresAt(givenExp, comp.lastMatchAt.toMillis(), nowMs);
    // 共同主辦不讀場次
    if (!coHost) {
      const snaps = await readMatches(deps, tx, cid, matchIds);
      if (snaps.some(s => !s.exists)) throw notFound('MATCH_NOT_FOUND');
    }

    const ivId = newId('iv');
    const code = newInviteCode();
    const now = FieldValue.serverTimestamp();
    const docFields: Record<string, unknown> = coHost
      ? {
          codeHash: inviteCodeHash(code),
          roles: ['coHost'],
          matchIds: [] as string[],
          expiresAt: Timestamp.fromMillis(exp),
          status: 'open',
          createdBy: actorHash(cid, caller.uid),
          issuer: issuerOf(caller, comp),
          createdAt: now,
          updatedAt: now
        }
      : {
          codeHash: inviteCodeHash(code),
          roles: scoreRoles as ScoreRole[],
          matchIds,
          expiresAt: Timestamp.fromMillis(exp),
          status: 'open',
          // 共同主辦發的才記發邀請者，移除他時 removeStaff 用 createdBy 找回撤銷（顧問 §3.799 政策②）
          ...(stampScoreInviteIssuer(access.primary, access.callerStaff ? stringList(access.callerStaff, 'roles') : [])
            ? { createdBy: actorHash(cid, caller.uid), issuer: 'coHost' }
            : {}),
          createdAt: now,
          updatedAt: now
        };
    tx.create(deps.db.doc(`competitions/${cid}/invites/${ivId}`), docFields);
    tx.update(deps.db.doc(`competitions/${cid}`), { inviteSeq: seq + 1 });
    writeAudit(deps, tx, cid, caller, 'createInvite', {
      ivId,
      roles: coHost ? ['coHost'] : (scoreRoles as ScoreRole[]),
      matchCount: matchIds.length
    });
    return { ivId, code, expiresAt: exp };
  });
}

/**
 * 撤銷邀請（主辦或共同主辦）。只有 open 可撤；已接受的人要拿掉走 removeStaff。撤銷不退 inviteSeq。
 * 讀取：閘門 ≤2＋賽事 1＋主辦判斷 ≤2＋邀請 1。
 */
export async function revokeInvite(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, REVOKE_INVITE_KEYS);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const ivId = requireId(input.ivId, IVID_RE, 'ivId');

  return deps.db.runTransaction(async tx => {
    const { access } = await openHost(deps, tx, caller, gate, cid);
    const ref = deps.db.doc(`competitions/${cid}/invites/${ivId}`);
    const snap = await readDoc(deps, tx, ref);
    if (!snap.exists) throw notFound('INVITE_NOT_FOUND');
    // 共同主辦邀請只限主辦撤銷（共同主辦仍可撤記分員邀請）
    if (stringList(snap, 'roles').includes('coHost') && !access.primary) throw deny('NOT_PRIMARY_HOST');
    if (snap.get('status') !== 'open') throw pre('INVITE_NOT_OPEN');
    tx.update(ref, { status: 'revoked', updatedAt: FieldValue.serverTimestamp() });
    writeAudit(deps, tx, cid, caller, 'revokeInvite', { ivId });
    return { ivId, status: 'revoked' as const };
  });
}

/** 同一張邀請最多換幾次連結（rotateCount，只增不減）。不占 inviteSeq，只防無限重發寫稽核。 */
export const INVITE_ROTATE_MAX = 10;
const ROTATE_INVITE_KEYS = ['action', 'cid', 'ivId'];

/**
 * 換新連結（主辦或共同主辦）：同一張 open 邀請重發代碼，codeHash 換掉，舊連結立即失效。
 * 不改 inviteSeq、roles、matchIds、expiresAt、createdBy、issuer；共同主辦邀請只限主辦換（同撤銷）。
 * 新代碼只在回傳時給一次，文件與稽核仍只有雜湊。已結束、已過期、非 open 都不換。
 * 讀取：閘門 ≤2＋賽事 1＋主辦判斷 ≤2＋邀請 1。
 */
export async function rotateInvite(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ROTATE_INVITE_KEYS);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const ivId = requireId(input.ivId, IVID_RE, 'ivId');

  return deps.db.runTransaction(async tx => {
    const { comp, access } = await openHost(deps, tx, caller, gate, cid);
    if (comp.endedAt) throw pre('COMPETITION_ENDED');
    const ref = deps.db.doc(`competitions/${cid}/invites/${ivId}`);
    const snap = await readDoc(deps, tx, ref);
    if (!snap.exists) throw notFound('INVITE_NOT_FOUND');
    if (stringList(snap, 'roles').includes('coHost') && !access.primary) throw deny('NOT_PRIMARY_HOST');
    if (snap.get('status') !== 'open') throw pre('INVITE_NOT_OPEN');
    const exp = snap.get('expiresAt');
    const expMs = exp && typeof exp.toMillis === 'function' ? (exp.toMillis() as number) : null;
    if (expMs == null || deps.now().getTime() >= expMs) throw pre('INVITE_EXPIRED');
    const raw = snap.get('rotateCount');
    const count = typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : 0;
    if (count >= INVITE_ROTATE_MAX) {
      throw new CpError('resource-exhausted', 'INVITE_ROTATE_LIMIT', { max: INVITE_ROTATE_MAX });
    }
    const code = newInviteCode();
    tx.update(ref, { codeHash: inviteCodeHash(code), rotateCount: count + 1, updatedAt: FieldValue.serverTimestamp() });
    writeAudit(deps, tx, cid, caller, 'rotateInvite', { ivId });
    return { ivId, code, expiresAt: expMs };
  });
}

function requireUid(value: unknown): string {
  if (typeof value !== 'string' || !UID_RE.test(value)) throw bad('BAD_ID', { field: 'uid' });
  return value;
}

export const STAFF_ACTIONS = {
  assignStaff,
  removeStaff,
  createInvite,
  revokeInvite,
  rotateInvite,
  addCoHosts,
  leaveCoHost
} as const;
