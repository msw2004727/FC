/**
 * cpHost 第 2 步動作：create、update、publish、setStatus、delete（§6.1）。
 * 第 3 步動作（排賽程、改期、登錄比分、確認、棄權、重置、積分重算、同分裁定與查詢）在 match-host.ts，於 HOST_ACTIONS 合併。
 * 組別規則 setDivisionRules 在 rules-host.ts，直接掛在 HOST_ACTIONS（不放進 MATCH_HOST_ACTIONS，避免循環引用）。
 * 補充規則 setRulesText 在 rules-text-host.ts；PDF 附件 addRulesFile、removeRulesFile 在 rules-file-host.ts。
 * 第 4 步最小指派 assignStaff、removeStaff 與邀請記分員 createInvite、revokeInvite 在 staff-host.ts（接受邀請 acceptInvite 在 participant.ts）。
 */
import type { DocumentReference, Transaction } from 'firebase-admin/firestore';
import { CpError, bad, deny, notFound, pre } from './errors.js';
import {
  CID_RE,
  DVID_RE,
  FieldValue,
  TEAM_ID_RE,
  Timestamp,
  actorHash,
  assertCompVisible,
  assertHostOrCo,
  hostAccess,
  isAdmin,
  isClubRep,
  isPrimaryHost,
  launchGate,
  loadComp,
  newId,
  readCount,
  readDoc,
  readQuery,
  rememberCompLastMatch,
  requireId,
  ts,
  writeAudit,
  type Caller,
  type CompDoc,
  type CpDeps,
  type GateResult
} from './context.js';
import { assertNoWithdrawJob, continueWithdrawJob, runWithdrawJob, startWithdrawJob, WITHDRAW_RUN_MS } from './withdraw-job.js';
import { anyTighten, entryNeedsFix, tightenFlags, type DivisionRuleSnap, type TightenFlags } from './division-tighten.js';
import {
  LIMITS,
  SPORTS,
  TIMEZONES,
  asRecord,
  assertFeeAllowed,
  categoryInput, sportTagInput,
  categoryOf,
  competitionName,
  contactNoteOf,
  orgsOf,
  coverOf,
  divisionsOf,
  feeNoteOf,
  hostDisplayName,
  liveLinksOf,
  onlyKeys,
  requireEnum,
  scheduleOf,
  statusReasonOf,
  venuesOf,
  type DivisionInput
} from './validate.js';
import { cleanLine, findBannedWord } from './text.js';
import { collectMineHolders, patchMineHolders, patchMineUids, prepareMine } from './mine.js';
import { MATCH_HOST_ACTIONS } from './match-host.js';
import { removeFanLive, setFanLiveOpen } from './fan-live.js';
import { setDivisionRules } from './rules-host.js';
import { setRulesText } from './rules-text-host.js';
import { addRulesFile, removeRulesFile } from './rules-file-host.js';
import { COHOST_MAX, HOST_MEMBER_NO, INVITE_MAX, STAFF_ACTIONS, coHostCapacity, coHostCountOf, staffDisplayName, stringList } from './staff-host.js';
import { MODERATE_ACTIONS } from './moderate.js';
import { standingRef } from './match-trigger.js';
import { preSlotsOf, prunePreSlots } from './schedule-plan.js';
import { matchDayOf } from '../engine/index.js';
import { taipeiYmd } from './schedule-flex.js';
import { assertCanHostCompetition } from './host-permission.js';
import { AUDIT_BUFFER_MS, deleteAuditExpireAtMs } from './removal-plan.js';
import { restampAuditExpiry } from './removal.js';
import { logger } from 'firebase-functions/v2';
import { adminRemoveUserData } from './removal-actions.js';

/** §5.5 建賽限制 */
export const HOST_QUOTA = Object.freeze({
  personalActiveMax: 2,
  personalCreates30dMax: 3,
  clubActiveMax: 10,
  windowDays: 30
});

const ACTIVE_STATUSES = ['draft', 'published', 'postponed'];
/** 已開始的場次狀態：deleteCompetition 用來擋非管理員刪除已開打的賽事（顧問 Q-09a）。 */
const STARTED_MATCH_STATUSES = ['live', 'finished', 'confirmed', 'walkover'];
const DAY = 86400_000;

function divisionDoc(d: DivisionInput, order: number) {
  return {
    name: d.name,
    playersOnField: d.playersOnField,
    maxTeams: d.maxTeams,
    rosterMin: d.rosterMin,
    rosterMax: d.rosterMax,
    minAge: d.minAge,
    maxAge: d.maxAge,
    requireRealName: d.requireRealName,
    feePerTeam: d.feePerTeam,
    // 組別允許重複背號（站長 12-07）：update 時 undefined 不帶就保留舊值；create 缺鍵＝讀取時當 false。
    ...(d.allowDupJersey !== undefined ? { allowDupJersey: d.allowDupJersey } : {}),
    order
  };
}

// ── create ─────────────────────────────────────────────────────────────
const CREATE_KEYS = [
  'action', 'name', 'hostType', 'hostTeamId', 'hostDisplay', 'sport', 'timezone', 'category',
  'regOpenAt', 'regCloseAt', 'firstMatchAt', 'lastMatchAt', 'venues', 'feeNote', 'liveLinks', 'divisions',
  'contactNote', 'cover', 'orgs', 'sportTag'
];

export async function createCompetition(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, CREATE_KEYS);
  // 主辦賽事開關（顧問 §3.612）：launchGate 之後、交易之前。super_admin 不讀；其他角色多 1 讀。只擋建立，其他動作不受影響。
  await assertCanHostCompetition(deps, caller);
  const nowMs = deps.now().getTime();
  if (input.hostType === 'group') throw bad('HOST_TYPE_NOT_SUPPORTED', { field: 'hostType' });
  const hostType = requireEnum(input.hostType, ['personal', 'club'] as const, 'hostType');
  const name = competitionName(input.name, gate.bannedWords);
  // 選填；缺值（沒帶或 null）寫 league。其他值白名單不過就 INVALID_FIELD
  const category = input.category == null ? 'league' : categoryInput(input.category);
  const sport = requireEnum(input.sport, SPORTS, 'sport');
  // 運動標籤選填：缺值不寫這個鍵（讀取時當足球），舊版網頁建的賽事形狀不變
  const tag = input.sportTag == null ? {} : { sportTag: sportTagInput(input.sportTag) };
  const timezone = requireEnum(input.timezone ?? 'Asia/Taipei', TIMEZONES, 'timezone');
  const sched = scheduleOf(input, nowMs, { requireFuture: true });
  const venues = venuesOf(input.venues);
  const liveLinks = liveLinksOf(input.liveLinks);
  const feeNote = feeNoteOf(input.feeNote, hostType);
  const contactNote = contactNoteOf(input.contactNote, gate.bannedWords);
  // 協辦方／指導單位／贊助商（站長 12-08）：選填，全空不寫這個鍵（舊賽事形狀不變）
  const orgs = orgsOf(input.orgs, gate.bannedWords);
  // 封面選填（顧問 §3.536 做法甲）：沒帶或 null 寫 null；帶了就驗兩個網址
  const cover = input.cover == null ? null : coverOf(input.cover);
  const divisions = divisionsOf(input.divisions);
  assertFeeAllowed(divisions, hostType);
  if (divisions.some(d => d.dvId)) throw bad('BAD_ID', { field: 'divisions' });

  let hostTeamId: string | null = null;
  let personalDisplay: string | null = null;
  let hostStaffName: string | null = null;
  if (hostType === 'club') {
    if (typeof input.hostTeamId !== 'string' || !TEAM_ID_RE.test(input.hostTeamId)) throw bad('BAD_ID', { field: 'hostTeamId' });
    hostTeamId = input.hostTeamId;
    // §5.4：俱樂部主辦只能用俱樂部名稱（由鏡像帶入，不收用戶端值）
    if (input.hostDisplay != null) throw bad('UNKNOWN_FIELD', { field: 'hostDisplay' });
  } else {
    if (input.hostTeamId != null) throw bad('UNKNOWN_FIELD', { field: 'hostTeamId' });
    // 主辦 staff 的 displayName 與接受邀請同一做法：主庫暱稱經 staffDisplayName（≤30 字、禁用字或空 → null）。
    // 送了 hostDisplay 時原本不讀主庫，為了這個名字多讀 1 次（建賽才有，量很小）。
    // 送了 hostDisplay 時這次讀取只為主辦名字：讀不到就不寫名字、照樣建賽（Opus 審 P3），不讓原本不需要的讀取擋住建賽。
    const user = input.hostDisplay != null
      ? await readDoc(deps, null, deps.mainDb.doc(`users/${caller.uid}`)).catch(() => null)
      : await readDoc(deps, null, deps.mainDb.doc(`users/${caller.uid}`));
    hostStaffName = user?.exists ? staffDisplayName(user.get('displayName'), gate.bannedWords) : null;
    if (input.hostDisplay != null) {
      personalDisplay = hostDisplayName(input.hostDisplay, gate.bannedWords);
    } else {
      const fallback = cleanLine(user?.get('displayName')) ?? '';
      // 主站顯示名含禁用字時退回「主辦」，不回報使用者沒送的欄位（Opus 終審 P3）
      const candidate = fallback.slice(0, 30);
      personalDisplay = candidate && !findBannedWord(candidate, gate.bannedWords) ? candidate : '主辦';
    }
  }

  const cid = newId('cp');
  const dvIds = divisions.map(() => newId('dv'));
  const admin = isAdmin(caller);

  await deps.db.runTransaction(async (tx: Transaction) => {
    // ── 讀（交易內全部讀完才寫）──
    let hostDisplay = personalDisplay;
    let quotaRef: DocumentReference | null = null;
    let recent: Timestamp[] = [];
    const activeCids: string[] = [];
    if (hostType === 'club') {
      const rep = await isClubRep(deps, tx, hostTeamId!, caller.uid);
      if (!rep.ok && !admin) throw deny('NOT_CLUB_REP');
      if (!rep.name) throw pre('CLUB_SYNC_PENDING');
      hostDisplay = rep.name;
      if (!admin) {
        quotaRef = deps.db.doc(`cpHostQuota/t_${hostTeamId}`);
        await readDoc(deps, tx, quotaRef); // 鎖住同隊並行建立
        const active = await readCount(deps, tx, deps.db.collection('competitions')
          .where('hostTeamId', '==', hostTeamId).where('endedAt', '==', null)
          .where('status', 'in', ACTIVE_STATUSES).count());
        if (active >= HOST_QUOTA.clubActiveMax) throw new CpError('resource-exhausted', 'CLUB_QUOTA_ACTIVE', { max: HOST_QUOTA.clubActiveMax });
      }
    } else if (!admin) {
      quotaRef = deps.db.doc(`cpHostQuota/${caller.uid}`);
      const q = await readDoc(deps, tx, quotaRef);
      const cutoff = nowMs - HOST_QUOTA.windowDays * DAY;
      const raw = q.exists ? q.get('recentCreates') : null;
      recent = (Array.isArray(raw) ? raw : []).filter((t): t is Timestamp => t instanceof Timestamp && t.toMillis() > cutoff);
      if (recent.length >= HOST_QUOTA.personalCreates30dMax) {
        throw new CpError('resource-exhausted', 'HOST_QUOTA_30D', { max: HOST_QUOTA.personalCreates30dMax });
      }
      // 進行中計數改用配額文件的 activeCids（§3.251 (c)：主文件不放建立者 uid，無法用 hostUid 查詢）。
      // 每次建立時逐一讀回確認狀態（自我修復：刪除、取消、結束的自動剔除），最多讀 personalActiveMax＋少量殘留。
      const rawActive = q.exists ? q.get('activeCids') : null;
      const candidates = (Array.isArray(rawActive) ? rawActive : []).filter((x): x is string => typeof x === 'string' && CID_RE.test(x)).slice(0, 10);
      for (const ac of candidates) {
        const snap = await readDoc(deps, tx, deps.db.doc(`competitions/${ac}`));
        if (snap.exists && snap.get('endedAt') == null && ACTIVE_STATUSES.includes(snap.get('status'))) activeCids.push(ac);
      }
      if (activeCids.length >= HOST_QUOTA.personalActiveMax) {
        throw new CpError('resource-exhausted', 'HOST_QUOTA_ACTIVE', { max: HOST_QUOTA.personalActiveMax });
      }
    }

    // 個人主辦的「自己的清單」走 cpMine（主文件不放 uid）；俱樂部主辦由目前代表以 hostTeamId 查（V16）
    const writeMine = hostType === 'personal'
      ? await prepareMine(deps, tx, caller.uid, cid, { name, firstMatchAt: ts(sched.firstMatchAt), category, ...tag }, { addHost: true })
      : null;

    // ── 寫 ──
    const now = FieldValue.serverTimestamp();
    // 主文件不放建立者 uid（§3.251 (c)）；個人主辦身分寫在 staff/{uid}（host），俱樂部主辦只認目前代表
    tx.create(deps.db.doc(`competitions/${cid}`), {
      name, sport, ...tag, category, hostType, hostTeamId, hostDisplay,
      // §12.2 b：內部期一律 internal，用戶端無法指定
      visibility: gate.isPublic ? 'public' : 'internal',
      status: 'draft', statusReason: null, hidden: false,
      regOpenAt: ts(sched.regOpenAt), regCloseAt: ts(sched.regCloseAt),
      firstMatchAt: ts(sched.firstMatchAt), lastMatchAt: ts(sched.lastMatchAt),
      endedAt: null, endedBy: null, rostersLockedAt: null, ageBasisAt: null,
      timezone, venues, feeNote, liveLinks, contactNote, cover, notices: [],
      ...(orgs ? { orgs } : {}),
      // K10：已發出的最大成員編號。個人主辦的 staff 同時寫 memberNo 1。俱樂部沒有主辦 staff，1 先占著。
      stateVersion: 1, staffSeq: HOST_MEMBER_NO, createdAt: now, updatedAt: now
    });
    divisions.forEach((d, i) => {
      tx.create(deps.db.doc(`competitions/${cid}/divisions/${dvIds[i]}`), {
        ...divisionDoc(d, i), entryCount: 0, approvedCount: 0, createdAt: now, updatedAt: now
      });
    });
    // 個人主辦身分寫在 staff/{uid}（host），固定編號 1；俱樂部主辦只認目前代表，不寫 staff（建立者只留在雜湊稽核）
    if (hostType === 'personal') {
      tx.create(deps.db.doc(`competitions/${cid}/staff/${caller.uid}`), {
        roles: ['host'], matchIds: [], expiresAt: null, memberNo: HOST_MEMBER_NO, displayName: hostStaffName, createdAt: now
      });
      writeMine!();
    }
    // 配額文件同時存 coHostAdds（協辦新增速率）；不 merge 會洗掉速率紀錄、重設上限。
    if (quotaRef && hostType === 'personal') {
      tx.set(quotaRef, { recentCreates: [...recent, Timestamp.fromMillis(nowMs)], activeCids: [...activeCids, cid], updatedAt: now }, { merge: true });
    } else if (quotaRef) {
      tx.set(quotaRef, { lastCreateAt: Timestamp.fromMillis(nowMs), updatedAt: now }, { merge: true });
    }
    rememberCompLastMatch(tx, cid, sched.lastMatchAt);
    writeAudit(deps, tx, cid, caller, 'create', { hostType, divisions: divisions.length });
  });
  return { cid, dvIds };
}

/**
 * 名單鎖定後只能改既有組別的名稱（給積分榜顯示）。增刪、調順序、改規則仍是 ROSTERS_LOCKED。
 * 規則欄位與當初寫入的組別文件一致才算「只改名」。
 */
function isNameOnlyDivisionEdit(
  existing: Map<string, { get(field: string): unknown }>,
  divisions: DivisionInput[],
  ignoreOrder = false
): boolean {
  if (divisions.length !== existing.size) return false;
  const seen = new Set<string>();
  for (let i = 0; i < divisions.length; i++) {
    const d = divisions[i];
    if (!d.dvId || seen.has(d.dvId)) return false;
    seen.add(d.dvId);
    const old = existing.get(d.dvId);
    if (!old) return false;
    if (!ignoreOrder && (old.get('order') ?? i) !== i) return false;
    if (old.get('playersOnField') !== d.playersOnField) return false;
    if (old.get('maxTeams') !== d.maxTeams) return false;
    if (old.get('rosterMin') !== d.rosterMin) return false;
    if (old.get('rosterMax') !== d.rosterMax) return false;
    if ((old.get('minAge') ?? null) !== d.minAge) return false;
    if ((old.get('maxAge') ?? null) !== d.maxAge) return false;
    if (Boolean(old.get('requireRealName')) !== d.requireRealName) return false;
    if (d.allowDupJersey !== undefined && Boolean(old.get('allowDupJersey')) !== d.allowDupJersey) return false;
    if ((old.get('feePerTeam') ?? 0) !== d.feePerTeam) return false;
  }
  return seen.size === existing.size;
}

/** §4.1 時間窗：首場開始或有任何已開始場次後，禁止增刪組／改規則（管理員亦同）。 */
async function assertDivisionsEditable(
  deps: CpDeps, tx: Transaction, cid: string, comp: CompDoc, nowMs: number
): Promise<void> {
  if (nowMs >= comp.firstMatchAt.toMillis()) {
    throw pre('COMPETITION_STARTED', { field: 'divisions' });
  }
  const started = await readCount(deps, tx, deps.db.collection(`competitions/${cid}/matches`)
    .where('status', 'in', STARTED_MATCH_STATUSES).limit(1).count());
  if (started > 0) {
    throw pre('COMPETITION_STARTED', { field: 'divisions' });
  }
}

/** 積分文件的 groupId。第 3 步只有 A；沒有賽程時也試 A，才能對上已存在的那一份。 */
function standingGroupIds(schedule: unknown): string[] {
  if (!schedule || typeof schedule !== 'object') return ['A'];
  const groups = (schedule as { groups?: unknown }).groups;
  if (!Array.isArray(groups) || groups.length === 0) return ['A'];
  const ids: string[] = [];
  for (const g of groups) {
    const id = g && typeof g === 'object' ? (g as { groupId?: unknown }).groupId : null;
    if (typeof id === 'string' && /^[A-Za-z0-9]{1,8}$/.test(id) && !ids.includes(id)) ids.push(id);
  }
  return ids.length ? ids : ['A'];
}

// ── update ─────────────────────────────────────────────────────────────
const UPDATE_KEYS = [
  'action', 'cid', 'name', 'category', 'hostDisplay', 'regOpenAt', 'regCloseAt', 'firstMatchAt', 'lastMatchAt',
  'venues', 'feeNote', 'liveLinks', 'divisions', 'contactNote', 'cover', 'orgs', 'sportTag', 'dryRun', 'ackAffected'
];
const SCHEDULE_KEYS = ['regOpenAt', 'regCloseAt', 'firstMatchAt', 'lastMatchAt'];

export async function updateCompetition(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, UPDATE_KEYS);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const nowMs = deps.now().getTime();
  const has = (k: string) => Object.prototype.hasOwnProperty.call(input, k);
  if (has('dryRun') && typeof input.dryRun !== 'boolean') throw bad('FIELD_TYPE', { field: 'dryRun' });
  if (has('ackAffected') && typeof input.ackAffected !== 'boolean') throw bad('FIELD_TYPE', { field: 'ackAffected' });
  if ((input.dryRun === true || input.ackAffected === true) && !has('divisions')) {
    throw bad('FIELD_REQUIRED', { field: 'divisions' });
  }
  const schedKeys = SCHEDULE_KEYS.filter(has);
  if (schedKeys.length > 0 && schedKeys.length < 4) throw bad('SCHEDULE_ALL_REQUIRED', { field: 'schedule' });
  const divisions = has('divisions') ? divisionsOf(input.divisions) : null;
  // 封面：null＝移除；物件＝換新（交易前先驗網址）
  const cover = has('cover') ? coverOf(input.cover) : undefined;
  // 協辦方／指導單位／贊助商：交易前先驗（壞資料不白花讀取，Opus 審 P3）；null＝清空（刪鍵）、undefined＝沒送不動
  const orgs = has('orgs') ? orgsOf(input.orgs, gate.bannedWords) : undefined;
  // 顧問 §3.536 第 3 點：已結束／已取消時主辦與管理員都只能「只送 cover: null」移除封面，換新與其他欄位照舊擋
  const removeCoverOnly = cover === null && Object.keys(input).every(k => k === 'action' || k === 'cid' || k === 'cover');
  let mineSync: Parameters<typeof syncMineIndex>[2] | null = null;
  let restampLastMatchAtMs: number | null = null;
  let jobId: string | null = null;
  let dryRunResult: { cid: string; dryRun: true; affected: Array<{ dvId: string; enId: string; name: string; players: number }> } | null = null;

  await deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    const access = await hostAccess(deps, tx, cid, comp, caller);
    if ((comp.status === 'cancelled' || comp.endedAt) && !removeCoverOnly) {
      throw pre('COMPETITION_CLOSED', cover ? { field: 'cover' } : undefined);
    }
    if (comp.hidden && !isAdmin(caller)) throw pre('COMPETITION_HIDDEN');
    if (divisions) assertNoWithdrawJob(comp);
    if (divisions) assertFeeAllowed(divisions, comp.hostType);

    const patch: Record<string, unknown> = {};
    if (has('name')) patch.name = competitionName(input.name, gate.bannedWords);
    // 與改名相同：已結束／已取消在上面 COMPETITION_CLOSED 擋下；這裡只驗白名單
    if (has('category')) patch.category = categoryInput(input.category);
    if (has('sportTag')) patch.sportTag = sportTagInput(input.sportTag);
    if (has('hostDisplay')) {
      if (comp.hostType !== 'personal') throw bad('UNKNOWN_FIELD', { field: 'hostDisplay' });
      patch.hostDisplay = hostDisplayName(input.hostDisplay, gate.bannedWords);
    }
    if (schedKeys.length === 4) {
      const s = scheduleOf(input, nowMs, { requireFuture: false });
      const admin = isAdmin(caller);
      // Opus 終審 P1-1：首場後主辦不能改時程（否則可把已開賽賽事挪到未來再刪除、或重開報名）
      if (!admin && nowMs >= comp.firstMatchAt.toMillis()) throw pre('COMPETITION_STARTED', { field: 'schedule' });
      if (!admin && s.firstMatchAt <= nowMs) throw bad('SCHEDULE_PAST', { field: 'firstMatchAt' });
      // 顧問 §3.291 P2：已有場次時，新賽期必須涵蓋最早與最晚開賽（各 orderBy kickoffAt limit 1，共 2 讀）。
      // 場次用比賽日；官方賽期用台北日曆日當標籤（午夜標記不能用 matchDayOf）。待定（kickoffAt null）不算。
      // 凌晨 00:00～04:59 算前一個比賽日，所以末場日的隔天凌晨仍算涵蓋。
      const ms = deps.db.collection(`competitions/${cid}/matches`).where('kickoffAt', '>=', Timestamp.fromMillis(0));
      const earliest = await readQuery(deps, tx, ms.orderBy('kickoffAt', 'asc').limit(1));
      const latest = await readQuery(deps, tx, ms.orderBy('kickoffAt', 'desc').limit(1));
      if (!earliest.empty && !latest.empty) {
        const periodStart = taipeiYmd(s.firstMatchAt);
        const periodEnd = taipeiYmd(s.lastMatchAt);
        const first = (earliest.docs[0]!.get('kickoffAt') as Timestamp).toMillis();
        const last = (latest.docs[0]!.get('kickoffAt') as Timestamp).toMillis();
        if (matchDayOf(first) < periodStart || matchDayOf(last) > periodEnd) {
          throw bad('SCHEDULE_OUT_OF_RANGE', { field: 'schedule' });
        }
      }
      // 首場日期可改（延期）：年齡判斷改用第一筆名單時固定的 ageBasisAt（顧問 §3.251 F2，取代 Opus P1-2 的「有名單就鎖首場」）
      if (s.lastMatchAt > comp.lastMatchAt.toMillis() + AUDIT_BUFFER_MS) {
        restampLastMatchAtMs = s.lastMatchAt;
      }
      patch.regOpenAt = ts(s.regOpenAt);
      patch.regCloseAt = ts(s.regCloseAt);
      patch.firstMatchAt = ts(s.firstMatchAt);
      patch.lastMatchAt = ts(s.lastMatchAt);
      // 重定官方賽期：60 天延後的基準改回這次的末場。彈性改期記下的原末場不再沿用。
      patch.lastMatchOriginAt = FieldValue.delete();
    }
    if (has('venues')) patch.venues = venuesOf(input.venues);
    if (has('feeNote')) patch.feeNote = feeNoteOf(input.feeNote, comp.hostType);
    if (has('liveLinks')) patch.liveLinks = liveLinksOf(input.liveLinks);
    if (has('contactNote')) patch.contactNote = contactNoteOf(input.contactNote, gate.bannedWords);
    if (orgs !== undefined) patch.orgs = orgs ?? FieldValue.delete();
    if (cover !== undefined) patch.cover = cover;

    // 組別：送來的是完整清單（有 dvId＝更新、沒有＝新增、清單外＝刪除）
    let divisionWrites: (() => void)[] = [];
    const standingNameWrites: Array<{ ref: DocumentReference; divisionName: string }> = [];
    const renamedDivisions: string[] = [];
    let pendingTightenIds: string[] | null = null;
    let pendingTighten: Record<string, TightenFlags> | null = null;
    let auditTightened: string[] = [];
    let auditAffected = 0;
    if (divisions) {
      const snap = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/divisions`).limit(20));
      const existing = new Map(snap.docs.map(d => [d.id, d]));
      // 鎖定後仍可改名稱（積分榜要跟著改）。增刪或改規則維持原本的 ROSTERS_LOCKED。
      if (comp.rostersLockedAt && !isNameOnlyDivisionEdit(existing, divisions)) {
        throw pre('ROSTERS_LOCKED', { field: 'divisions' });
      }
      // §4.1 時間窗：除只改名／順序外，首場後或有已開始場次一律 COMPETITION_STARTED（管理員亦同）
      if (!isNameOnlyDivisionEdit(existing, divisions, true)) {
        await assertDivisionsEditable(deps, tx, cid, comp, nowMs);
      }
      const keep = new Set(divisions.filter(d => d.dvId).map(d => d.dvId!));
      for (const id of keep) if (!existing.has(id)) throw bad('BAD_ID', { field: 'divisions' });
      for (const [id, d] of existing) {
        if (keep.has(id)) continue;
        // §5.4：只有主辦或管理員可刪組
        if (!access.primary) throw deny('NOT_PRIMARY_HOST');
        // 籤位模型 §3.5：有賽程的組不能刪（未鎖定也可能有待定賽程）；要先清除賽程
        if (d.get('schedule') != null) throw pre('DIVISION_SCHEDULED', { field: 'divisions', dvId: id });
        if ((d.get('entryCount') ?? 0) > 0) throw pre('DIVISION_HAS_ENTRIES', { field: 'divisions' });
        // 計數不含已拒絕／已撤隊，仍有報隊文件就不刪，避免孤兒（Opus 終審 P2-4）
        const anyEntry = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/entries`).where('dvId', '==', id).limit(1));
        if (!anyEntry.empty) throw pre('DIVISION_HAS_ENTRIES', { field: 'divisions' });
      }
      const now = FieldValue.serverTimestamp();
      divisionWrites = [];
      const tightened = new Map<string, TightenFlags>();
      divisions.forEach((d, i) => {
        if (d.dvId) {
          const old = existing.get(d.dvId)!;
          const entryCount = (old.get('entryCount') as number) ?? 0;
          const approvedCount = (old.get('approvedCount') as number) ?? 0;
          // 籤位模型 §3.5：有賽程的組不能改報隊上限（＝籤位數）或上場人數，只能改名稱等；要先清除賽程（S3 走 resizeDivision）
          if (old.get('schedule') != null && (old.get('maxTeams') !== d.maxTeams || old.get('playersOnField') !== d.playersOnField)) {
            throw pre('DIVISION_SCHEDULED', { field: `divisions.${i}`, dvId: d.dvId });
          }
          if (d.maxTeams < approvedCount) throw pre('DIVISION_BELOW_APPROVED', { field: `divisions.${i}.maxTeams` });
          // §4.1：有報隊時只鎖人制與報名費；年齡／真名改動走收緊流程
          if (entryCount > 0 && (
            old.get('playersOnField') !== d.playersOnField
            || (old.get('feePerTeam') ?? 0) !== d.feePerTeam
          )) {
            throw pre('DIVISION_RULES_LOCKED', { field: `divisions.${i}` });
          }
          const oldRules: DivisionRuleSnap = {
            minAge: (old.get('minAge') ?? null) as number | null,
            maxAge: (old.get('maxAge') ?? null) as number | null,
            requireRealName: Boolean(old.get('requireRealName')),
            rosterMin: (old.get('rosterMin') as number) ?? 0,
            rosterMax: (old.get('rosterMax') as number) ?? 0
          };
          // 報隊上限縮小時修剪預貼籤位（超出新上限的籤位鍵拿掉，顧問 §3.1406 第 3 條）
          const pruned = prunePreSlots(preSlotsOf(old.get('preSlots')), d.maxTeams);
          const nextRules: DivisionRuleSnap = {
            minAge: d.minAge,
            maxAge: d.maxAge,
            requireRealName: d.requireRealName,
            rosterMin: d.rosterMin,
            rosterMax: d.rosterMax
          };
          const flags = tightenFlags(oldRules, nextRules);
          if (anyTighten(flags)) tightened.set(d.dvId, flags);
          const ref = old.ref;
          divisionWrites.push(() => tx.update(ref, {
            ...divisionDoc(d, i),
            ...(flags.age ? { ageRuleVer: FieldValue.increment(1) } : {}),
            ...(pruned ? { preSlots: pruned, preSlotsVer: FieldValue.increment(1) } : {}),
            updatedAt: now
          }));
        } else {
          const ref = deps.db.doc(`competitions/${cid}/divisions/${newId('dv')}`);
          divisionWrites.push(() => tx.create(ref, {
            ...divisionDoc(d, i), entryCount: 0, approvedCount: 0, createdAt: now, updatedAt: now
          }));
        }
      });
      for (const [id, d] of existing) if (!keep.has(id)) divisionWrites.push(() => tx.delete(d.ref));
      // §4.2 收緊分析（仍在讀階段）：對 tightened 的組掃描報隊，篩出需調整的隊伍
      const affected: Array<{ dvId: string; enId: string; name: string; players: number }> = [];
      for (const d of divisions) {
        if (!d.dvId) continue;
        const flags = tightened.get(d.dvId);
        if (!flags) continue;
        const entrySnap = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/entries`)
          .where('dvId', '==', d.dvId)
          .where('status', 'in', ['pending', 'approved'])
          .select('name', 'rosterCount', 'rosterConfirmed')
          .limit(LIMITS.teamsMax * 2 + 1));
        if (entrySnap.size > LIMITS.teamsMax * 2) {
          throw new CpError('resource-exhausted', 'TIGHTEN_SCAN_LIMIT');
        }
        const missingSet = new Set<string>();
        if (flags.realName) {
          const rp = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/rosterPrivate`)
            .where('dvId', '==', d.dvId)
            .where('realName', '==', null)
            .select('enId')
            .limit(1001));
          if (rp.size > 1000) {
            throw new CpError('resource-exhausted', 'TIGHTEN_SCAN_LIMIT');
          }
          rp.docs.forEach(x => {
            const enId = x.get('enId');
            if (typeof enId === 'string') missingSet.add(enId);
          });
        }
        const next = { rosterMin: d.rosterMin, rosterMax: d.rosterMax };
        for (const e of entrySnap.docs) {
          const ec = (e.get('rosterCount') as number | undefined) ?? 0;
          const rc = Boolean(e.get('rosterConfirmed'));
          if (entryNeedsFix({ rosterCount: ec, rosterConfirmed: rc }, flags, next, missingSet.has(e.id))) {
            affected.push({
              dvId: d.dvId,
              enId: e.id,
              name: (e.get('name') as string) ?? '',
              players: ec
            });
          }
        }
      }
      // dryRun：在任何寫入前結束交易
      if (input.dryRun === true) {
        dryRunResult = { cid, dryRun: true, affected };
        return;
      }
      if (affected.length > 0 && input.ackAffected !== true) {
        throw pre('TIGHTEN_ACK_REQUIRED', { teams: affected.length });
      }
      // §4.2 寫階段：affected 不為空時啟動共用退件工作（交易外續跑）
      if (affected.length > 0) {
        const ids: string[] = [];
        const tighten: Record<string, TightenFlags> = {};
        for (const d of divisions) {
          if (!d.dvId) continue;
          const f = tightened.get(d.dvId);
          if (!f) continue;
          ids.push(d.dvId);
          tighten[d.dvId] = f;
        }
        pendingTightenIds = ids;
        pendingTighten = tighten;
      }
      if (tightened.size > 0) {
        auditTightened = Array.from(tightened.keys());
        auditAffected = affected.length;
      }
      // 改名的組別：積分文件用已讀到的 schedule 算出 id，同一筆交易更新 divisionName。
      // 第 3 步每組別一份（group A），寫入數 ≤ 組別數。沒有那份文件就不寫。
      for (const d of divisions) {
        if (!d.dvId) continue;
        const old = existing.get(d.dvId);
        if (!old || old.get('name') === d.name) continue;
        renamedDivisions.push(d.dvId);
        for (const groupId of standingGroupIds(old.get('schedule'))) {
          const ref = standingRef(deps, cid, d.dvId, 'group', groupId);
          const st = await readDoc(deps, tx, ref);
          if (st.exists) standingNameWrites.push({ ref, divisionName: d.name });
        }
      }
    }

    if (Object.keys(patch).length === 0 && !divisions) throw bad('NOTHING_TO_UPDATE');
    divisionWrites.forEach(w => w());
    for (const s of standingNameWrites) tx.update(s.ref, { divisionName: s.divisionName, updatedAt: FieldValue.serverTimestamp() });
    if (pendingTightenIds && pendingTighten) {
      jobId = startWithdrawJob(deps, tx, cid, caller, {
        cause: 'rulesTightened',
        dvIds: pendingTightenIds,
        tighten: pendingTighten
      });
    }
    tx.update(deps.db.doc(`competitions/${cid}`), {
      ...patch, stateVersion: FieldValue.increment(1), updatedAt: FieldValue.serverTimestamp()
    });
    writeAudit(deps, tx, cid, caller, 'update', {
      fields: Object.keys(patch),
      divisions: divisions ? divisions.length : null,
      ...(renamedDivisions.length ? { renamedDivisions } : {}),
      ...(auditTightened.length ? { tightened: auditTightened, affected: auditAffected } : {})
    });
    if (patch.name !== undefined || patch.firstMatchAt !== undefined || patch.category !== undefined || patch.sportTag !== undefined) {
      mineSync = {
        name: (patch.name as string | undefined) ?? comp.name,
        firstMatchAt: (patch.firstMatchAt as Timestamp | undefined) ?? comp.firstMatchAt,
        category: categoryOf({ category: patch.category !== undefined ? patch.category : comp.category }),
        ...(patch.sportTag !== undefined ? { sportTag: patch.sportTag as string } : {})
      };
    }
  });
  // cpMine 索引同步名稱、首場、分類、運動標籤（顧問 §3.254、§3.264）：交易外盡力而為，找不到索引的略過
  if (dryRunResult) return dryRunResult;
  if (mineSync) await syncMineIndex(deps, cid, mineSync);
  // 賽事已在上面的交易改好；重蓋稽核到期日失敗不回錯給主辦（Opus 複審 P3-b），記 log 由每日回填與人工補。
  if (restampLastMatchAtMs != null) {
    try {
      await restampAuditExpiry(deps, cid, restampLastMatchAtMs);
    } catch (e) {
      logger.error('cp restampAuditExpiry failed', { cid, error: (e as Error)?.name ?? 'Error' });
    }
  }
  if (jobId) {
    const r = await runWithdrawJob(deps, cid, jobId, {
      deadlineMs: deps.now().getTime() + WITHDRAW_RUN_MS,
      bannedWords: gate.bannedWords
    });
    return { cid, job: { id: jobId, done: r.done, processed: r.processed } };
  }
  return { cid };
}

/** 依伺服器資料推導持有本賽事 cpMine 索引的人（全部 staff、球員、報隊者），更新名稱、首場、分類；運動標籤有改才帶。
 * 收集與扇出改走 mine.ts 共用函式（第 6 項設計書 §2.2 (b)）；行為不變：只 update、找不到索引的略過、寫入錯誤不回錯給主辦。 */
export async function syncMineIndex(deps: CpDeps, cid: string, fields: { name: string; firstMatchAt: Timestamp; category: string; sportTag?: string }): Promise<void> {
  await patchMineHolders(deps, cid, {
    name: fields.name, firstMatchAt: fields.firstMatchAt, category: fields.category,
    ...(fields.sportTag !== undefined ? { sportTag: fields.sportTag } : {})
  });
}

// ── publish ────────────────────────────────────────────────────────────
// 再次發布（退回籌備後）保留第一次的 publishedAt，另寫 republishedAt；稽核 details 帶 republish:true
export async function publishCompetition(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const nowMs = deps.now().getTime();
  await deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    const wasPublished = comp.publishedAt != null;
    assertCompVisible(comp, gate);
    await assertHostOrCo(deps, tx, cid, comp, caller);
    assertNoWithdrawJob(comp);
    if (comp.status !== 'draft') throw pre('NOT_DRAFT');
    if (comp.hidden) throw pre('COMPETITION_HIDDEN');
    if (comp.regCloseAt.toMillis() <= nowMs) throw pre('REG_CLOSED');
    const n = await readCount(deps, tx, deps.db.collection(`competitions/${cid}/divisions`).count());
    if (n < 1) throw pre('DIVISION_REQUIRED');
    tx.update(deps.db.doc(`competitions/${cid}`), {
      status: 'published', statusReason: null,
      ...(wasPublished ? { republishedAt: FieldValue.serverTimestamp() } : { publishedAt: FieldValue.serverTimestamp() }),
      stateVersion: FieldValue.increment(1), updatedAt: FieldValue.serverTimestamp()
    });
    writeAudit(deps, tx, cid, caller, 'publish', wasPublished ? { republish: true } : {});
  });
  return { cid, status: 'published' };
}

// ── setStatus（延期／取消必填原因；延期可恢復為已發布）──────────────────
const TRANSITIONS: Record<string, string[]> = {
  published: ['postponed', 'cancelled'],
  postponed: ['published', 'cancelled']
};

export async function setCompetitionStatus(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'status', 'reason']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const status = requireEnum(input.status, ['published', 'postponed', 'cancelled'] as const, 'status');
  const reason = status === 'published' ? null : statusReasonOf(input.reason);
  await deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    // 主辦判斷改用 hostAccess：一次同時得到「是不是主辦方」與「是不是主辦」，讀取次數與原本相同
    const access = await hostAccess(deps, tx, cid, comp, caller);
    // 取消只限主辦或管理員（站長 12-10 題 1 丙）；延期、延期後恢復協辦仍可
    if (status === 'cancelled' && !access.primary) throw deny('NOT_PRIMARY_HOST');
    assertNoWithdrawJob(comp);
    if (comp.endedAt) throw pre('COMPETITION_CLOSED');
    // 下架期間主辦不能改狀態（Flash 交叉審 P2；與 update 一致）
    if (comp.hidden && !isAdmin(caller)) throw pre('COMPETITION_HIDDEN');
    if (!(TRANSITIONS[comp.status] ?? []).includes(status)) throw pre('STATUS_TRANSITION', { from: comp.status, to: status });
    tx.update(deps.db.doc(`competitions/${cid}`), {
      status, statusReason: reason,
      stateVersion: FieldValue.increment(1), updatedAt: FieldValue.serverTimestamp()
    });
    writeAudit(deps, tx, cid, caller, 'setStatus', { from: comp.status, to: status });
  });
  return { cid, status };
}

/**
 * §6.1 必修 7 刪除：非管理員首場前、未結束（endedAt 為 null）、且沒有任何已開始的場次才能刪（Q-08、Q-09a）。
 * 交易內先封鎖（下架＋deletingAt）並清個人主辦配額的 activeCids；交易後先 recursiveDelete 成功，才清 cpMine 與 cpLineThrottle。
 * 鎖定後、recursiveDelete 前，把 hidden:true 扇出到持有者 cpMine（第 6 項乙，顧問 §3.1049）：刪到一半失敗時頁籤不再出名稱卡。
 * 扇出與收尾共用同一份名單（讀取 +0）、只 update 不建文件、錯誤不中斷刪除；根文件已刪的重跑只收尾、不扇出。回傳格式不變。
 */
export async function deleteCompetition(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const admin = isAdmin(caller);
  let comp: CompDoc | null = null;
  // 1. 交易內判斷權限並先封鎖：下架＋deletingAt，讓並行的報隊、登錄、編輯全部被擋（Flash 交叉審 P2：
  //    避免 recursiveDelete 期間新寫入成為孤兒）；同時寫頂層稽核（賽事內 audits 會跟著刪）。
  try {
  await deps.db.runTransaction(async tx => {
    const hostUidsToClean: string[] = [];
    const c = await loadComp(deps, tx, cid);
    assertCompVisible(c, gate);
    // 主辦：俱樂部主辦＝目前代表、個人主辦＝staff host；共同主辦不能刪（Flash P1、§3.251 (a)）
    const primary = await isPrimaryHost(deps, tx, cid, c, caller);
    if (!admin && !primary) throw deny('NOT_PRIMARY_HOST');
    if (!admin) assertNoWithdrawJob(c);
    // 下架（被檢舉）中主辦不能自刪，避免檢舉證據隨子集合消失（Opus 終審 P2-6）；刪除中重跑例外
    if (!admin && c.hidden && !c.deletingAt) throw pre('COMPETITION_HIDDEN');
    if (!admin && deps.now().getTime() >= c.firstMatchAt.toMillis()) throw pre('DELETE_AFTER_START');
    // 已結束等同已開始：重跑時仍先過這兩條（管理員不受限）
    if (!admin && c.endedAt) throw pre('DELETE_AFTER_START');
    if (!admin) {
      const started = await readCount(deps, tx, deps.db.collection(`competitions/${cid}/matches`)
        .where('status', 'in', STARTED_MATCH_STATUSES).limit(1).count());
      if (started > 0) throw pre('DELETE_AFTER_START');
    }
    // 個人主辦在交易內讀主辦 staff，交易寫入時清 cpHostQuota.activeCids（不動 recentCreates，建立次數不能因刪除退回）
    if (c.hostType === 'personal') {
      const hosts = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/staff`)
        .where('roles', 'array-contains', 'host').limit(3).select());
      hosts.docs.forEach(d => hostUidsToClean.push(d.id));
    }
    const auditRef = deps.db.doc(`cpAudits/del_${cid}`);
    const audit = await readDoc(deps, tx, auditRef);
    if (audit.exists) {
      // 重跑（前次中途失敗）：保留第一次的紀錄，只記重試
      tx.update(auditRef, { retries: FieldValue.increment(1), lastRetryAt: FieldValue.serverTimestamp() });
    } else {
      tx.create(auditRef, {
        action: 'deleteCompetition', cid, actor: actorHash(cid, caller.uid), actorIsAdmin: admin,
        name: c.name, at: FieldValue.serverTimestamp(), retries: 0,
        expireAt: Timestamp.fromMillis(deleteAuditExpireAtMs(deps.now().getTime()))
      });
    }
    for (const uid of hostUidsToClean) {
      tx.set(deps.db.doc(`cpHostQuota/${uid}`), { activeCids: FieldValue.arrayRemove(cid) }, { merge: true });
    }
    tx.update(deps.db.doc(`competitions/${cid}`), { hidden: true, deletingAt: FieldValue.serverTimestamp() });
    comp = c;
  });
  } catch (e) {
    // 根文件已刪但收尾（cpMine、throttle）沒做完：管理員或原刪除者重跑時只做收尾（Opus 終審 P2-1）
    if (e instanceof CpError && e.reason === 'COMPETITION_NOT_FOUND' && await resumeDeleteCleanup(deps, caller, cid, admin)) {
      return { cid, deleted: true };
    }
    throw e;
  }
  if (!comp) throw pre('DELETE_FAILED');
  // 2. 先把 cpMine 要清的 uid 收進記憶體（從私密名單與報隊者推導；不信用戶端）。
  // 全部 staff（主辦，以及被指派或接受邀請的記分員／裁判都有 cpMine 索引）、rosterPrivate.uid、entryPrivate.registeredByUid；
  // 原本只抓 roles 含 host，記分員的 cpMine 會留成孤兒（顧問 11-20）。改用 mine.ts collectMineHolders，三個查詢與投影相同；
  // 讀取錯誤照舊往外拋（此時還沒開始 recursiveDelete，可整個重跑）。
  const list = await collectMineHolders(deps, cid);
  // 名單先存進伺服器專用的收尾文件（用戶端無規則可讀寫）：recursiveDelete 中途失敗時子集合可能已刪一部分，
  // 重跑時與剩下的子集合取聯集；根文件刪了但收尾失敗時，靠這份名單收尾（Opus 終審 P2-1）
  const cleanupRef = deps.db.doc(`${DELETE_CLEANUP_COLLECTION}/${cid}`);
  for (let i = 0; i < list.length; i += 400) {
    await cleanupRef.set({ uids: FieldValue.arrayUnion(...list.slice(i, i + 400)), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  }
  // 2b. 同一份名單扇出 hidden:true 到 cpMine（交易外、永不拋錯）：刪到一半失敗時頁籤不再出名稱卡（第 6 項乙）
  await syncDeleteHidden(deps, cid, list);
  // 3. 先連同子集合分批刪；成功後才清 cpMine 與 cpLineThrottle（失敗就往外拋，讓主辦還看得到、可重跑）
  await deps.db.recursiveDelete(deps.db.doc(`competitions/${cid}`));
  // 補充規則 PDF：兩個 bucket 都刪前綴；失敗只記錄，不擋刪賽回應。
  if (deps.storage) {
    for (const b of deps.storage.buckets) {
      try {
        await deps.storage.removePrefix(b, `files/competitions/${cid}/`);
      } catch (err) {
        logger.warn('deleteCompetition storage', { error: (err as Error)?.name ?? 'Error' });
      }
    }
  }
  await finishDeleteCleanup(deps, cid);
  return { cid, deleted: true };
}

/**
 * 已建立的賽事，主辦從「個人」改為「俱樂部」（單向、不可逆）。
 * 只有個人主辦本人（staff 含 host）且是目標俱樂部現任代表才能按，不能代辦。
 * 交易內先讀後寫；讀取量約 9～11＋n、寫入 6＋n。
 * 不寄信、不寫 cpOutbox、不呼叫 restampAuditExpiry；不動 staffSeq／coHostAddSeq／recentCreates／coHostAdds／memberNo。
 */
export async function switchHostToClub(
  deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>
): Promise<{ cid: string; hostType: 'club'; hostTeamId: string; hostDisplay: string; revokedInviteIds: string[] }> {
  onlyKeys(input, ['action', 'cid', 'hostTeamId']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const hostTeamId = requireId(input.hostTeamId, TEAM_ID_RE, 'hostTeamId');
  await assertCanHostCompetition(deps, caller);
  const nowMs = deps.now().getTime();

  return deps.db.runTransaction(async (tx: Transaction) => {
    // ── 讀（交易內全部讀完才寫）──
    const comp = await loadComp(deps, tx, cid);                               // R1
    assertCompVisible(comp, gate);                                            // R2
    // R4 前移到 R3 之前：非主辦者（staff 不存在、或 roles 沒有 host／coHost）一律只拿 NOT_PRIMARY_HOST，
    // 不能從 COMPETITION_DELETING／HOST_ALREADY_CLUB 等回傳碼探測賽事狀態。
    const hostStaff = await readDoc(deps, tx, deps.db.doc(`competitions/${cid}/staff/${caller.uid}`)); // R4
    const hostRoles = stringList(hostStaff, 'roles');
    if (!hostRoles.includes('host') && !hostRoles.includes('coHost')) throw deny('NOT_PRIMARY_HOST');
    if (comp.deletingAt) throw pre('COMPETITION_DELETING');                   // R3
    assertNoWithdrawJob(comp);
    // R5、R6 排在「必須含 host」判斷之前：成功切換後原主辦的 staff 已是 coHost，重送要回 HOST_ALREADY_CLUB（冪等），不是 NOT_PRIMARY_HOST
    if (comp.hostType === 'club') throw pre('HOST_ALREADY_CLUB');             // R5
    if (comp.hostType !== 'personal') throw bad('HOST_TYPE_NOT_SUPPORTED', { field: 'hostType' }); // R6
    if (!hostRoles.includes('host')) throw deny('NOT_PRIMARY_HOST');
    const hostUid = caller.uid;
    if (comp.hidden === true) throw pre('COMPETITION_HIDDEN');                // R7
    if (comp.status === 'cancelled' || comp.endedAt != null) throw pre('COMPETITION_CLOSED'); // R8
    if (nowMs >= comp.firstMatchAt.toMillis()) throw pre('COMPETITION_STARTED', { field: 'firstMatchAt' }); // R9
    const rep = await isClubRep(deps, tx, hostTeamId, caller.uid);            // R10
    if (!rep.ok) throw deny('NOT_CLUB_REP');
    if (!rep.name) throw pre('CLUB_SYNC_PENDING');                            // R11
    const started = await readCount(deps, tx, deps.db.collection(`competitions/${cid}/matches`)
      .where('status', 'in', STARTED_MATCH_STATUSES).limit(1).count());       // R12
    if (started > 0) throw pre('COMPETITION_STARTED', { field: 'matches' });
    if (!coHostCapacity(coHostCountOf(comp.coHostCount), 1).ok) {             // R13
      throw new CpError('resource-exhausted', 'COHOST_LIMIT', { max: COHOST_MAX, remaining: 0, reason: 'switchHost' });
    }
    const quotaRef = deps.db.doc('cpHostQuota/t_' + hostTeamId);              // R14
    await readDoc(deps, tx, quotaRef); // 鎖住同俱樂部並行建立／切換
    const active = await readCount(deps, tx, deps.db.collection('competitions')
      .where('hostTeamId', '==', hostTeamId).where('endedAt', '==', null)
      .where('status', 'in', ACTIVE_STATUSES).count());
    if (active >= HOST_QUOTA.clubActiveMax) {
      throw new CpError('resource-exhausted', 'CLUB_QUOTA_ACTIVE', { max: HOST_QUOTA.clubActiveMax });
    }
    const writeMine = await prepareMine(deps, tx, hostUid, cid, comp, { removeHost: true, coHost: true }); // R15
    const inviteSnap = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/invites`)
      .where('createdBy', '==', actorHash(cid, hostUid)).limit(INVITE_MAX)); // R16
    const revokeRefs = inviteSnap.docs
      .filter(d => d.get('status') === 'open' && d.get('issuer') === 'host' && stringList(d, 'roles').includes('coHost'))
      .map(d => d.ref);

    // ── 寫（順序固定）──
    const clubName = rep.name;
    const now = FieldValue.serverTimestamp();
    tx.update(deps.db.doc(`competitions/${cid}`), {                            // W1
      hostType: 'club', hostTeamId, hostDisplay: clubName,
      coHostCount: coHostCountOf(comp.coHostCount) + 1,
      stateVersion: FieldValue.increment(1), updatedAt: now
    });
    tx.set(deps.db.doc(`competitions/${cid}/staff/${hostUid}`), {              // W2
      roles: ['coHost', ...hostRoles.filter(r => r !== 'host' && r !== 'coHost')], updatedAt: now
    }, { merge: true });
    tx.set(deps.db.doc(`cpHostQuota/${hostUid}`), {                            // W3
      activeCids: FieldValue.arrayRemove(cid), updatedAt: now
    }, { merge: true });
    tx.set(deps.db.doc(`cpHostQuota/t_${hostTeamId}`), { updatedAt: now }, { merge: true }); // W4
    for (const r of revokeRefs) tx.update(r, { status: 'revoked', updatedAt: now });          // W5
    writeMine();                                                                               // W6
    writeAudit(deps, tx, cid, caller, 'switchHostToClub', {                                    // W7
      hostTeamId, fromDisplay: comp.hostDisplay, target: actorHash(cid, hostUid),
      revokedInvites: revokeRefs.length, revokedIvIds: revokeRefs.map(r => r.id)
    });
    return { cid, hostType: 'club' as const, hostTeamId, hostDisplay: clubName, revokedInviteIds: revokeRefs.map(r => r.id) };
  });
}

/**
 * §5.6 刪除組別（cpHost，需 ack）：只有主辦或管理員、首場前、未鎖名單、沒有賽程或場次可刪。
 * 標記 removingAt、啟動共用退件工作（divisionRemoved），交易外續跑。
 */
export async function removeDivision(
  deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>
): Promise<{ cid: string; dvId: string; job: { id: string; done: boolean; processed: number } }> {
  onlyKeys(input, ['action', 'cid', 'dvId', 'ack']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const dvId = requireId(input.dvId, DVID_RE, 'dvId');
  if (input.ack !== true) throw bad('ACK_REQUIRED');
  const nowMs = deps.now().getTime();
  let jobId: string | null = null;
  await deps.db.runTransaction(async (tx: Transaction) => {
    // 1. 賽事
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    // 2. 權限（必須排在所有狀態判斷之前）
    let access;
    try {
      access = await hostAccess(deps, tx, cid, comp, caller);
    } catch (e) {
      if (e instanceof CpError && e.reason === 'NOT_HOST') throw deny('NOT_PRIMARY_HOST');
      throw e;
    }
    if (!access.primary) throw deny('NOT_PRIMARY_HOST');
    // 3. 狀態
    if (comp.deletingAt) throw pre('COMPETITION_DELETING');
    assertNoWithdrawJob(comp);
    if (comp.status === 'cancelled' || comp.endedAt) throw pre('COMPETITION_CLOSED');
    if (comp.hidden && !isAdmin(caller)) throw pre('COMPETITION_HIDDEN');
    if (comp.rostersLockedAt) throw pre('ROSTERS_LOCKED');
    // 4. 時間窗
    await assertDivisionsEditable(deps, tx, cid, comp, nowMs);
    // 5. 讀組別
    const snap = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/divisions`).limit(20));
    const target = snap.docs.find(d => d.id === dvId);
    if (!target) throw notFound('DIVISION_NOT_FOUND');
    const remaining = snap.docs.filter(d => d.id !== dvId && d.get('removingAt') == null);
    if (remaining.length === 0) throw pre('DIVISION_LAST');
    // 6. 賽程／場次阻擋
    if (target.get('schedule') != null) throw pre('DIVISION_SCHEDULED', { dvId });
    const m = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/matches`).where('divisionId', '==', dvId).limit(1));
    if (!m.empty) throw pre('DIVISION_SCHEDULED', { dvId });
    // 7. 寫
    const now = FieldValue.serverTimestamp();
    tx.update(target.ref, { removingAt: now, updatedAt: now });
    jobId = startWithdrawJob(deps, tx, cid, caller, { cause: 'divisionRemoved', dvIds: [dvId] });
    writeAudit(deps, tx, cid, caller, 'removeDivision', {
      dvId,
      entries: (target.get('entryCount') as number | undefined) ?? 0
    });
  });
  // 交易成功必已賦值（交易內找不到組別會先 throw DIVISION_NOT_FOUND）；這行只給型別收斂
  if (!jobId) throw new Error('removeDivision: jobId missing');
  const r = await runWithdrawJob(deps, cid, jobId, {
    deadlineMs: deps.now().getTime() + WITHDRAW_RUN_MS,
    bannedWords: gate.bannedWords
  });
  return { cid, dvId, job: { id: jobId, done: r.done, processed: r.processed } };
}

/**
 * 退回籌備（cpHost unpublish，需 ack；站長 12-03 定案、Opus 審查 P1-1／P2-1、顧問 §3.1311）：
 * 只有主辦或管理員；published／postponed、未結束、未鎖名單、首場前且沒有已開打場次（第 11～13 步管理員也擋）。
 * 交易內改 draft（statusReason、ageBasisAt 清成 null，寫 unpublishedAt），有待審／已核准報隊才啟動共用退件工作
 * （cause:'unpublished'：報隊者與球員 cpMine 移除、每位報隊者一封站內信），交易外續跑。
 * 守衛順序固定（P2-1），權限一定在任何狀態判斷之前；同一退回工作重送（賽事已是 draft）不寫任何文件、直接續跑（冪等）。
 * 延期中退回也一樣清 statusReason，再次發布會直接變 published，不會回到 postponed（P3-8，模擬器測試有案例）。
 * 待辦（P3-1，本批不修）：同一報隊者有多隊只收一封站內信，內文只寫第一隊隊名（withdraw-job notifiedHashes 去重）。
 */
export async function unpublishCompetition(
  deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>
): Promise<{ cid: string; status: 'draft'; entries: number; job: { id: string; done: boolean; processed: number } | null }> {
  onlyKeys(input, ['action', 'cid', 'ack']);                                    // 1
  const cid = requireId(input.cid, CID_RE, 'cid');
  if (input.ack !== true) throw bad('ACK_REQUIRED');                            // 2
  const nowMs = deps.now().getTime();
  let jobId: string | null = null;
  let entries = 0;
  await deps.db.runTransaction(async (tx: Transaction) => {
    jobId = null;
    entries = 0;
    const comp = await loadComp(deps, tx, cid);                                 // 3
    assertCompVisible(comp, gate);                                              // 4
    let access;                                                                 // 5 權限（排在所有狀態判斷之前）
    try {
      access = await hostAccess(deps, tx, cid, comp, caller);
    } catch (e) {
      if (e instanceof CpError && e.reason === 'NOT_HOST') throw deny('NOT_PRIMARY_HOST');
      throw e;
    }
    if (!access.primary) throw deny('NOT_PRIMARY_HOST');
    if (comp.deletingAt) throw pre('COMPETITION_DELETING');                     // 6
    const wj = comp.withdrawJob;                                                // 7 冪等重送／其他工作
    if (wj != null) {
      if (wj.cause === 'unpublished' && comp.status === 'draft' && typeof wj.id === 'string' && wj.id) {
        jobId = wj.id;
        return;
      }
      throw pre('WITHDRAW_IN_PROGRESS');
    }
    if (comp.status !== 'published' && comp.status !== 'postponed') {         // 8
      throw pre('STATUS_TRANSITION', { from: comp.status, to: 'draft' });
    }
    if (comp.endedAt) throw pre('COMPETITION_CLOSED');                          // 9
    if (comp.hidden && !isAdmin(caller)) throw pre('COMPETITION_HIDDEN');       // 10
    if (comp.rostersLockedAt) throw pre('ROSTERS_LOCKED');                      // 11（P1-1，管理員也擋）
    if (nowMs >= comp.firstMatchAt.toMillis()) {                                // 12（管理員也擋）
      throw pre('COMPETITION_STARTED', { field: 'firstMatchAt' });
    }
    const started = await readCount(deps, tx, deps.db.collection(`competitions/${cid}/matches`)
      .where('status', 'in', STARTED_MATCH_STATUSES).limit(1).count());         // 13（管理員也擋）
    if (started > 0) throw pre('COMPETITION_STARTED', { field: 'matches' });
    // 讀：要退件的報隊數（1 次聚合讀；0 就不建工作，P3-2；同時當稽核的 entries）
    entries = await readCount(deps, tx, deps.db.collection(`competitions/${cid}/entries`)
      .where('status', 'in', ['pending', 'approved']).count());
    // 寫
    const now = FieldValue.serverTimestamp();
    const patch: Record<string, unknown> = {
      status: 'draft', statusReason: null, unpublishedAt: now,
      // Q15（顧問 §3.1311 同意）：名單會全清，年齡基準日一併重設，再次發布後由第一筆名單重新固定
      ageBasisAt: null,
      updatedAt: now
    };
    if (entries > 0) {
      jobId = startWithdrawJob(deps, tx, cid, caller, { cause: 'unpublished', dvIds: [] }); // 已含 stateVersion +1
    } else {
      patch.stateVersion = FieldValue.increment(1);
    }
    tx.update(deps.db.doc(`competitions/${cid}`), patch);
    writeAudit(deps, tx, cid, caller, 'unpublish', { from: comp.status, entries });
  });
  if (!jobId) return { cid, status: 'draft', entries, job: null };
  const r = await runWithdrawJob(deps, cid, jobId, {
    deadlineMs: deps.now().getTime() + WITHDRAW_RUN_MS,
    bannedWords: gate.bannedWords
  });
  return { cid, status: 'draft', entries, job: { id: jobId, done: r.done, processed: r.processed } };
}

const DELETE_CLEANUP_COLLECTION = 'cpDeleteCleanup';

/**
 * 刪除鎖定後把 hidden:true 扇出到持有者 cpMine（刪除鎖定扇出設計 §2）。只 update、每 50 筆一批：沒有索引的人不建文件，
 * 已被收尾刪掉的索引算 skipped、不會復活。永不拋錯；有失敗才記一筆 log（只記 cid 與數量，不記 uid、不記錯誤訊息）。
 */
export async function syncDeleteHidden(deps: CpDeps, cid: string, list: readonly string[]): Promise<void> {
  try {
    const r = await patchMineUids(deps, cid, list, { hidden: true });
    if (r.failed > 0) logger.warn('cp delete mine sync', { cid, targets: r.targets, failed: r.failed });
  } catch (e) {
    logger.warn('cp delete mine sync', { cid, targets: list.length, failed: list.length, error: (e as Error)?.name ?? 'Error' });
  }
}

/** 依收尾文件的名單清 cpMine、cpLineThrottle，最後刪收尾文件本身（可重跑）。 */
async function finishDeleteCleanup(deps: CpDeps, cid: string): Promise<void> {
  const cleanupRef = deps.db.doc(`${DELETE_CLEANUP_COLLECTION}/${cid}`);
  const snap = await readDoc(deps, null, cleanupRef);
  const raw = snap.exists ? snap.get('uids') : null;
  const list = (Array.isArray(raw) ? raw : []).filter((u): u is string => typeof u === 'string' && u.length > 0);
  for (let i = 0; i < list.length; i += 400) {
    const b = deps.db.batch();
    list.slice(i, i + 400).forEach(u => b.delete(deps.db.doc(`cpMine/${u}/items/${cid}`)));
    await b.commit();
  }
  await deps.db.doc(`cpLineThrottle/c_${cid}`).delete();
  await cleanupRef.delete();
}

/** 根文件已不存在時：有收尾文件與刪除稽核、且呼叫者是管理員或原刪除者，才做收尾。回 false 表示照原錯誤回報。 */
async function resumeDeleteCleanup(deps: CpDeps, caller: Caller, cid: string, admin: boolean): Promise<boolean> {
  const cleanup = await readDoc(deps, null, deps.db.doc(`${DELETE_CLEANUP_COLLECTION}/${cid}`));
  if (!cleanup.exists) return false;
  const audit = await readDoc(deps, null, deps.db.doc(`cpAudits/del_${cid}`));
  if (!audit.exists) return false;
  if (!admin && audit.get('actor') !== actorHash(cid, caller.uid)) return false;
  await finishDeleteCleanup(deps, cid);
  return true;
}

export const HOST_ACTIONS = {
  create: createCompetition,
  update: updateCompetition,
  publish: publishCompetition,
  setStatus: setCompetitionStatus,
  delete: deleteCompetition,
  switchHostToClub,
  removeDivision,
  unpublish: unpublishCompetition,
  continueWithdrawJob,
  ...MATCH_HOST_ACTIONS,
  setFanLiveOpen,
  removeFanLive,
  setDivisionRules,
  setRulesText,
  addRulesFile,
  removeRulesFile,
  ...STAFF_ACTIONS,
  // 管理員下架／恢復、檢舉處理（moderate.ts；只認 claims role，2026-11-20 顧問同意放賽事 codebase；搬回 cpAdminOps 列待辦）
  ...MODERATE_ACTIONS,
  adminRemoveUserData: (deps: CpDeps, caller: Caller, _gate: GateResult, input: Record<string, unknown>) =>
    adminRemoveUserData(deps, caller, input)
} as const;

export async function handleCpHost(deps: CpDeps, caller: Caller, data: unknown) {
  const input = asRecord(data);
  const action = input.action;
  if (typeof action !== 'string' || !Object.prototype.hasOwnProperty.call(HOST_ACTIONS, action)) {
    throw bad('UNKNOWN_ACTION');
  }
  const gate = await launchGate(deps, caller);
  return HOST_ACTIONS[action as keyof typeof HOST_ACTIONS](deps, caller, gate, input);
}
