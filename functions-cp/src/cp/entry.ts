/**
 * cpEntry 第 2 步動作（§6.1）：registerEntry、reviewEntry、assignSlot、revertReview、withdrawEntry、joinRoster、addRosterByRep、
 * leaveRoster、confirmRoster、unconfirmRoster、lockRosters、updateRosterNickname、syncRosterName、bulkAddRoster、updateRosterPlayer。
 * 流程：代表報隊 → 成員登錄（或代表代填）→ 代表確認 → 主辦審核與鎖定（檢錄）。
 *
 * 個資（§4.3、§4.4、§15）：生日只用來算 isMinor／ageEligible，不寫進賽事庫；真名只在 rosterPrivate；
 * rosterPrivate 另存登錄時以基準日計算的整數年齡 ageAtBasis，以及登錄後改過生日的標記 ageChangedAt；
 * 公開 roster 只有顯示名（含原料 originalName／nickname／nameSource、身分快照 role）、背號、位置、isMinor；
 * 另有賽事職務 cpRoles，只由觸發器寫（cp/roster-roles.ts），本檔不寫；
 * 未成年公開名只能是姓氏候選之一。
 *
 * 一鍵報名（bulkAddRoster）讀寫預算：寫入 ≤ 100×4＋entry 1＋entryPrivate 1＋fixAgeBasis ≤1＋audit 1 ＝ ≤404（單交易上限 500）。
 * BulkSkipReason 只有五種（ALREADY_JOINED／ALREADY_IN_ROSTER／NOT_MEMBER／SELF_LEFT／ROSTER_FULL）；
 * 未成年、生日不明、年齡不符、要求真名、沒有名字不再跳過，改成加入並在 added[].attn 標出要留意的地方（站長 12-09），
 * 不洩漏年齡或停權原因。本人退出（leaveRoster self）在 entryPrivate 記 actorHash，之後一鍵與手動勾選都會跳過（SELF_LEFT）；
 * 本人自己再 joinRoster 不受影響。
 */
import type { DocumentReference, Transaction } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions/v2';
import { evaluateAge, ADULT_RESULT, hasAgeLimit, ageRuleOk } from './age.js';
import {
  clubJerseyOf,
  mainTeamKeysOf,
  SUBGROUP_ID_RE,
  isMainTeamCoachUid,
  isLiveClubMember,
  readMainOrUnavailable,
  readMainProfileForAge,
  readMainProfilesForBulk,
  readMainSubgroup,
  readMainTeam,
  readMainTeamKeys,
  subgroupStateOf,
  type MainProfileForBulk
} from './main-profile.js';
import { numberInputOf, pickClubNumbers } from './jersey.js';
import { prepareMine, type MineChange } from './mine.js';
import { removeProxyPlayerData } from './removal-actions.js';
import { SCHEDULE_LIMITS, assertNotEnded, clearDivisionInTx, fillDivisionInTx, newDrawSeed, unfillDivisionInTx } from './match-host.js';
import { preSlotsOf, withoutPreSlot } from './schedule-plan.js';
import { assertRostersLockable, refreshTeamLogos } from './roster-lock.js';
import { CpError, bad, deny, notFound, pre } from './errors.js';
import {
  CID_RE,
  DVID_RE,
  ENID_RE,
  FieldValue,
  PLID_RE,
  TEAM_ID_RE,
  actorHash,
  assertCompVisible,
  isAdmin,
  canEditRosterPlayer,
  canManageEntry,
  isHostOrCo,
  launchGate,
  loadComp,
  newId,
  readClubMirror,
  readDoc,
  readQuery,
  requireId,
  writeAudit,
  type Caller,
  type CompDoc,
  type CpDeps,
  type GateResult
} from './context.js';
import { assertNoWithdrawJob } from './withdraw-job.js';
import { cleanLine, findBannedWord, maskedPublicName, optionalLine, requireLine } from './text.js';
import { outboxCompName } from './staff-host.js';
import { composeSubgroupTeamName } from './subgroup-team-name.js';
import { LIMITS, asRecord, onlyKeys, requireEnum, statusReasonOf, teamLogoOf } from './validate.js';

export const POSITIONS = ['GK', 'DF', 'MF', 'FW', 'custom'] as const;
/** 自訂位置上限（站長 11-18「無／自訂」）：360px 名單列（背號 99＋10 字顯示名）實測 6 字溢出、5 字可放，取 5 */
export const POSITION_TEXT_MAX = 5;
/** 每組報隊上限（含待審）：maxTeams 的 2 倍，防灌報名 */
export const PENDING_FACTOR = 2;
/** 同隊同組被拒或撤隊累計上限（達到就不得再報）；查詢只取 ENTRY_RETRY_MAX + 1 筆 */
export const ENTRY_RETRY_MAX = 3;
const PREV_ENTRY_SCAN = ENTRY_RETRY_MAX + 1;

// ── 一鍵報名（bulkAddRoster）共用常數 ────────────────────────────────
/** 跳過原因只用於回傳，不寫任何文件；不洩漏停權原因（NOT_MEMBER 的 detail 不區分「帳號不存在」與「停權」）。 */
export type BulkSkipReason = 'ALREADY_JOINED' | 'ALREADY_IN_ROSTER' | 'NOT_MEMBER' | 'SELF_LEFT' | 'ROSTER_FULL';
/** NOT_MEMBER 的細分：帳號無法加入（不存在或停權，不區分）／不是本俱樂部或本小組成員。 */
export type BulkNotMemberDetail = 'ACCOUNT_UNAVAILABLE' | 'NOT_CLUB_MEMBER';
/**
 * 已加入但要留意的地方（站長 12-09：未成年或資料不齊照樣加入，用文字提醒；順序固定）。
 * 只回給代表或教練，不寫任何文件；不含年齡數字或生日。
 */
export type BulkAttn = 'minor' | 'birthdayMissing' | 'ageMismatch' | 'realName' | 'noName';
/** 一次最多處理 100 人（單交易寫入上限 500 的預算，見檔頭）。 */
export const BULK_MAX = 100;

/** 一鍵來源（rosterPrivate.source 也用這個字串）：俱樂部、小組、手動勾選。 */
export const BULK_SOURCES = ['bulk-club', 'bulk-group', 'manual-pick'] as const;

type Tx = Transaction;
interface EntryDoc {
  dvId: string; teamId: string; name: string; status: string; rosterCount: number; rosterConfirmed: boolean;
  /** 俱樂部小組第二段：'rep'｜'coach'；舊報隊沒有＝代表報的 */
  regRole?: string;
  /** 新報隊的報名單位鍵（俱樂部＝'club'、小組＝`${sgId}_${gen}`）；舊資料沒有 */
  unitKey?: string;
  /** 小組隊才有（v2-1） */
  subgroupId?: string; subgroupGen?: number;
}
interface DivisionDoc {
  name: string; maxTeams: number; rosterMin: number; rosterMax: number;
  minAge: number | null; maxAge: number | null; requireRealName: boolean;
  entryCount: number; approvedCount: number;
  ageRuleVer?: number;
  /** 預貼籤位：{ '1'..'16': enId }，只由 Callable 寫。鎖定前主辦指定。 */
  preSlots?: unknown;
  /** 預貼籤位的樂觀鎖版號（缺＝0） */
  preSlotsVer?: number;
  /** 正在刪除中（不為 null 就擋下異動） */
  removingAt?: unknown;
  allowDupJersey?: boolean;
}

const nowMsOf = (deps: CpDeps) => deps.now().getTime();

/** 報隊、名單異動共同前提：已發布、未下架、未結束、名單未鎖、首場前（allowStarted：首場後拒絕待審的例外，見 reviewEntry）。 */
function assertRosterPhase(comp: CompDoc, nowMs: number, opts: { allowStarted?: boolean } = {}): void {
  assertNoWithdrawJob(comp);
  if (comp.status !== 'published') throw pre('COMPETITION_NOT_OPEN', { status: comp.status });
  if (comp.hidden) throw pre('COMPETITION_HIDDEN');
  if (comp.endedAt) throw pre('COMPETITION_CLOSED');
  if (comp.rostersLockedAt) throw pre('ROSTERS_LOCKED');
  if (!opts.allowStarted && isStarted(comp, nowMs)) throw pre('COMPETITION_STARTED');
}

function isStarted(comp: CompDoc, nowMs: number): boolean {
  return nowMs >= comp.firstMatchAt.toMillis();
}

async function loadEntry(deps: CpDeps, tx: Tx, cid: string, enId: string): Promise<{ ref: DocumentReference; data: EntryDoc }> {
  const ref = deps.db.doc(`competitions/${cid}/entries/${enId}`);
  const snap = await readDoc(deps, tx, ref);
  if (!snap.exists) throw notFound('ENTRY_NOT_FOUND');
  return { ref, data: snap.data() as EntryDoc };
}

async function loadDivision(deps: CpDeps, tx: Tx, cid: string, dvId: string): Promise<{ ref: DocumentReference; data: DivisionDoc }> {
  const ref = deps.db.doc(`competitions/${cid}/divisions/${dvId}`);
  const snap = await readDoc(deps, tx, ref);
  if (!snap.exists) throw notFound('DIVISION_NOT_FOUND');
  return { ref, data: snap.data() as DivisionDoc };
}

// ── registerEntry ─────────────────────────────────────────────────────
const PHONE_RE = /^[0-9+\-() ]{6,20}$/;

/** 俱樂部報名的報名單位（俱樂部小組第二段 v4-1）。 */
export const CLUB_UNIT_KEY = 'club';
/** 舊報隊（沒有 unitKey）保底查詢上限；多抓 1 筆偵測超量，超量 fail-closed 回 ENTRY_SCAN_LIMIT（R-QUERY-001）。 */
export const LEGACY_ENTRY_SCAN = 100;
/** 小組報名單位：`${sgId}_${gen毫秒}`（第一段定案）。 */
export const subgroupUnitKey = (sgId: string, gen: number) => `${sgId}_${gen}`;
/** 小組隊名規則在 subgroup-team-name.ts（無相依純函式，第三段前端逐字照抄並跑同一份向量，顧問 §3.1197）。 */
export { composeSubgroupTeamName } from './subgroup-team-name.js';

/**
 * 同一報名單位的重複／重報判斷（純函式）：任一 pending／approved → ENTRY_EXISTS；被拒＋撤回合計 ≥ ENTRY_RETRY_MAX → ENTRY_RETRY_LIMIT。
 */
export function assertUnitFree(statuses: unknown[]): void {
  if (statuses.some(st => st === 'pending' || st === 'approved')) throw new CpError('already-exists', 'ENTRY_EXISTS');
  if (statuses.filter(st => st === 'rejected' || st === 'withdrawn').length >= ENTRY_RETRY_MAX) {
    throw new CpError('resource-exhausted', 'ENTRY_RETRY_LIMIT', { max: ENTRY_RETRY_MAX });
  }
}

/**
 * 同一報名單位同組別的既有報隊狀態（registerEntry 與 revertReview 共用）。新資料用 unitKey 等值查；
 * 俱樂部報名另查舊資料（沒有 unitKey 的都是俱樂部報名）。兩個查詢都多抓 1 筆偵測超量（R-QUERY-001）。
 * excludeEnId：排除自己（取消拒絕時）。withdrawCause 有值（系統退件）記成 'system'。
 */
async function unitStatuses(
  deps: CpDeps, tx: Tx, cid: string, teamId: string, dvId: string, unitKey: string, excludeEnId: string | null
): Promise<{ statuses: unknown[]; overflow: boolean }> {
  const entriesCol = deps.db.collection(`competitions/${cid}/entries`);
  const extra = excludeEnId ? 1 : 0;
  const prev = await readQuery(deps, tx, entriesCol
    .where('teamId', '==', teamId).where('dvId', '==', dvId).where('unitKey', '==', unitKey).limit(PREV_ENTRY_SCAN + 1 + extra));
  // 排除自己之後再算上限與超量（取消拒絕時自己也在查詢結果裡；registerEntry 傳 null，行為不變）
  const others = prev.docs.filter(d => d.id !== excludeEnId);
  const statuses: unknown[] = others.slice(0, PREV_ENTRY_SCAN)
    .map(d => d.get('withdrawCause') ? 'system' : d.get('status'));
  let overflow = others.length > PREV_ENTRY_SCAN;
  if (unitKey === CLUB_UNIT_KEY) {
    const legacy = await readQuery(deps, tx, entriesCol
      .where('teamId', '==', teamId).where('dvId', '==', dvId).limit(LEGACY_ENTRY_SCAN + 1 + extra));
    const legacyOthers = legacy.docs.filter(d => d.id !== excludeEnId);
    overflow = overflow || legacyOthers.length > LEGACY_ENTRY_SCAN;
    legacyOthers.slice(0, LEGACY_ENTRY_SCAN).forEach(d => {
      if (d.get('unitKey') === undefined) statuses.push(d.get('withdrawCause') ? 'system' : d.get('status'));
    });
  }
  return { statuses, overflow };
}

/**
 * 小組報名的報名者身分（純函式，計畫書 v3-1 E2＋顧問硬條件 1）：
 * - 代表（鏡像 repUids）→ 'rep'，不需在小組裡。
 * - 教練：鏡像 coachUids 與主站 teams.coachUids（即時）都要有本人，而且在小組 memberUids → 'coach'。
 *   主站是教練、鏡像還不是 → CLUB_SYNC_PENDING；教練但不在小組 → NOT_SUBGROUP_MEMBER。
 * - 其他 → NOT_CLUB_STAFF。
 */
export function decideSubgroupRegistrant(input: {
  uid: string; mirrorReps: string[]; mirrorCoaches: string[]; liveCoach: boolean; memberUids: string[];
}): 'rep' | 'coach' {
  if (input.mirrorReps.includes(input.uid)) return 'rep';
  const mirrorCoach = input.mirrorCoaches.includes(input.uid);
  if (input.liveCoach && !mirrorCoach) throw pre('CLUB_SYNC_PENDING');
  if (!(input.liveCoach && mirrorCoach)) throw deny('NOT_CLUB_STAFF');
  if (!input.memberUids.includes(input.uid)) throw deny('NOT_SUBGROUP_MEMBER');
  return 'coach';
}

export async function registerEntry(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'dvId', 'teamId', 'teamName', 'subgroupId', 'subgroupGen', 'contactName', 'contactPhone']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const dvId = requireId(input.dvId, DVID_RE, 'dvId');
  if (typeof input.teamId !== 'string' || !TEAM_ID_RE.test(input.teamId)) throw bad('BAD_ID', { field: 'teamId' });
  const teamId = input.teamId;
  // 小組報名：subgroupId＋subgroupGen 一起帶（第一段定案：gen 是伺服器時間戳，前端送 toMillis() 毫秒整數）
  const hasSg = input.subgroupId != null;
  const hasGen = input.subgroupGen != null;
  if (hasSg !== hasGen) throw bad('FIELD_REQUIRED', { field: hasSg ? 'subgroupGen' : 'subgroupId' });
  let sg: { id: string; gen: number } | null = null;
  if (hasSg) {
    if (typeof input.subgroupId !== 'string' || !SUBGROUP_ID_RE.test(input.subgroupId)) throw bad('BAD_ID', { field: 'subgroupId' });
    const gen = input.subgroupGen;
    if (typeof gen !== 'number' || !Number.isSafeInteger(gen) || gen <= 0) throw bad('FIELD_TYPE', { field: 'subgroupGen' });
    // 隊名由後端組成，前端不得帶
    if (input.teamName != null) throw bad('UNKNOWN_FIELD', { field: 'teamName' });
    sg = { id: input.subgroupId, gen };
  }
  const teamNameIn = optionalLine(input.teamName, 'teamName', 30);
  if (teamNameIn && findBannedWord(teamNameIn, gate.bannedWords)) throw bad('BANNED_WORD', { field: 'teamName' });
  const contactName = optionalLine(input.contactName, 'contactName', 30);
  const contactPhone = optionalLine(input.contactPhone, 'contactPhone', 20);
  if (contactPhone && !PHONE_RE.test(contactPhone)) throw bad('FIELD_FORMAT', { field: 'contactPhone' });
  const nowMs = nowMsOf(deps);
  const enId = newId('en');

  // 小組報名：交易外平行讀主站小組文件與 teams 文件（跨庫一個往返；失敗 fail-closed 回 MAIN_DB_UNAVAILABLE）
  let sgData: Record<string, unknown> | null = null;
  let mainTeam: Record<string, unknown> | null = null;
  if (sg) {
    const sgRef = sg;
    [sgData, mainTeam] = await readMainOrUnavailable('registerEntry', () => Promise.all([
      readMainSubgroup(deps, teamId, sgRef.id),
      readMainTeam(deps, teamId)
    ]));
  }
  let nameOut = '';

  await deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    assertRosterPhase(comp, nowMs);
    if (nowMs < comp.regOpenAt.toMillis()) throw pre('REG_NOT_OPEN');
    if (nowMs >= comp.regCloseAt.toMillis()) throw pre('REG_CLOSED');
    const club = await readClubMirror(deps, tx, teamId);
    let regRole: 'rep' | 'coach' = 'rep';
    let unitKey = CLUB_UNIT_KEY;
    let sgState: { name: string } | null = null;
    if (sg) {
      const st = subgroupStateOf(sgData, sg.gen);
      if (!st.ok) throw notFound('SUBGROUP_NOT_FOUND');
      // 小組名會進公開隊名（退修 Opus P2-1）：照 teamName 同一套 cleanLine（NFKC、去控制／零寬字元、空白收斂），再查禁用詞
      const sgName = cleanLine(st.name);
      if (!sgName) throw notFound('SUBGROUP_NOT_FOUND');
      if (findBannedWord(sgName, gate.bannedWords)) throw bad('BANNED_WORD', { field: 'subgroupName' });
      regRole = decideSubgroupRegistrant({
        uid: caller.uid, mirrorReps: club.repUids, mirrorCoaches: club.coachUids,
        liveCoach: isMainTeamCoachUid(mainTeam, caller.uid), memberUids: st.memberUids
      });
      unitKey = subgroupUnitKey(sg.id, sg.gen);
      sgState = { name: sgName };
    } else if (!club.repUids.includes(caller.uid)) {
      throw deny('NOT_CLUB_REP');
    }
    const dv = await loadDivision(deps, tx, cid, dvId);
    if ((dv.data.entryCount ?? 0) >= dv.data.maxTeams * PENDING_FACTOR) throw new CpError('resource-exhausted', 'DIVISION_FULL');
    // 同一報名單位同組別（v4-1）：新資料用 unitKey 等值查 4 筆；俱樂部報名另查舊資料（沒有 unitKey 的都是俱樂部報名）。
    // 兩個查詢都多抓 1 筆偵測超量（R-QUERY-001）；超量又沒被前面的判斷擋下時 fail-closed 回 ENTRY_SCAN_LIMIT、不寫（退修 Flash P2-2）。
    const { statuses, overflow } = await unitStatuses(deps, tx, cid, teamId, dvId, unitKey, null);
    assertUnitFree(statuses);
    if (overflow) {
      logger.warn('registerEntry entry scan overflow', { cid, dvId, subgroup: !!sg });
      throw new CpError('resource-exhausted', 'ENTRY_SCAN_LIMIT');
    }
    const writeMine = await prepareMine(deps, tx, caller.uid, cid, comp, { addEntry: enId });

    const now = FieldValue.serverTimestamp();
    // 隊名只能是鏡像俱樂部名稱或其加後綴（例如「甲隊 A」），防止報隊冒用他隊名稱（Opus 終審 P3）
    if (teamNameIn && (!club.name || !teamNameIn.startsWith(club.name))) throw bad('TEAM_NAME_MISMATCH', { field: 'teamName' });
    const name = sgState ? composeSubgroupTeamName(club.name, sgState.name) : (teamNameIn ?? club.name ?? '隊伍');
    // 隊徽只收鏡像上的 https 網址；不合格寫 null，不擋報隊。image 與代表判斷同一次讀取
    const teamLogo = teamLogoOf(club.image);
    const sgFields = sg && sgState ? { subgroupId: sg.id, subgroupGen: sg.gen, subgroupName: sgState.name } : {};
    tx.create(deps.db.doc(`competitions/${cid}/entries/${enId}`), {
      dvId, teamId, name, teamLogo, status: 'pending', rosterCount: 0, rosterConfirmed: false,
      unitKey, regRole, ...sgFields,
      createdAt: now, updatedAt: now
    });
    tx.create(deps.db.doc(`competitions/${cid}/entryPrivate/${enId}`), {
      dvId, teamId, registeredByUid: caller.uid, regRole, ...sgFields, contactName, contactPhone,
      // §8.4 支付接點：只預留狀態，不實作繳費
      paymentStatus: 'none', reviewNote: null, createdAt: now, updatedAt: now
    });
    tx.update(dv.ref, { entryCount: FieldValue.increment(1), updatedAt: now });
    writeMine();
    writeAudit(deps, tx, cid, caller, 'registerEntry', { enId, dvId, ...(sg ? { subgroup: true, regRole } : {}) });
    nameOut = name;
  });
  return { cid, enId, status: 'pending', name: nameOut };
}

// ── reviewEntry（主辦審核；拒絕必填原因）──────────────────────────────
export async function reviewEntry(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'enId', 'decision', 'reason']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const enId = requireId(input.enId, ENID_RE, 'enId');
  const decision = requireEnum(input.decision, ['approve', 'reject'] as const, 'decision');
  const reason = decision === 'reject' ? statusReasonOf(input.reason) : null;
  const nowMs = nowMsOf(deps);
  let status = '';
  let releasedSlot: number | null = null;
  await deps.db.runTransaction(async tx => {
    releasedSlot = null;
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    // 報隊審核由主辦方處理、不自動審（站長 11-18 選乙）：俱樂部賽事＝目前代表（建賽者被換掉就不能審）、
    // 個人主辦＝建賽者（staff host）；共同主辦與管理員可代處理
    if (!(await isHostOrCo(deps, tx, cid, comp, caller))) throw deny('NOT_HOST');
    // 顧問 §3.1140：S2 起有待審就不能鎖定（ENTRIES_PENDING），首場後又不能審核，會兩邊卡住。
    // 所以名單未鎖時，首場後只放行「拒絕待審」；核准、拒絕已核准照舊 COMPETITION_STARTED。
    assertRosterPhase(comp, nowMs, { allowStarted: decision === 'reject' });
    const entry = await loadEntry(deps, tx, cid, enId);
    if (isStarted(comp, nowMs) && entry.data.status !== 'pending') throw pre('COMPETITION_STARTED');
    const dv = await loadDivision(deps, tx, cid, entry.data.dvId);
    // 拒絕時清掉該隊名單（Opus 終審 P2-4：否則公開名單殘留、球員無法改報他隊）
    const clear = decision === 'reject' && (entry.data.status === 'pending' || entry.data.status === 'approved')
      ? await prepareClearRoster(deps, tx, cid, comp, enId, { removeRegistrant: false })
      : null;
    const now = FieldValue.serverTimestamp();
    if (decision === 'approve') {
      if (entry.data.status !== 'pending') throw pre('ENTRY_STATE', { status: entry.data.status });
      if ((dv.data.approvedCount ?? 0) >= dv.data.maxTeams) throw new CpError('resource-exhausted', 'DIVISION_APPROVED_FULL');
      tx.update(dv.ref, { approvedCount: FieldValue.increment(1), updatedAt: now });
      status = 'approved';
    } else {
      if (entry.data.status !== 'pending' && entry.data.status !== 'approved') throw pre('ENTRY_STATE', { status: entry.data.status });
      const rel = entry.data.status === 'approved' ? withoutPreSlot(preSlotsOf(dv.data.preSlots), enId) : null;
      if (rel && rel.released.length > 0) releasedSlot = rel.released[0]!;
      tx.update(dv.ref, {
        entryCount: FieldValue.increment(-1),
        ...(entry.data.status === 'approved' ? { approvedCount: FieldValue.increment(-1) } : {}),
        ...(rel && rel.released.length > 0 ? { preSlots: rel.next, preSlotsVer: FieldValue.increment(1) } : {}),
        updatedAt: now
      });
      status = 'rejected';
    }
    clear?.apply();
    tx.update(entry.ref, { status, updatedAt: now, ...(clear ? { rosterCount: 0, rosterConfirmed: false } : {}) });
    tx.update(deps.db.doc(`competitions/${cid}/entryPrivate/${enId}`), { reviewNote: reason, updatedAt: now });
    writeAudit(deps, tx, cid, caller, 'reviewEntry', { enId, decision, ...(releasedSlot != null ? { releasedSlot } : {}) });
  });
  return { cid, enId, status };
}

// ── assignSlot（主辦預貼籤位；鎖定前，計畫書 cp-slot-preassign §2.2(a)）──────
export async function assignSlot(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'dvId', 'enId', 'slot', 'ver']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const dvId = requireId(input.dvId, DVID_RE, 'dvId');
  const enId = requireId(input.enId, ENID_RE, 'enId');
  if (!('slot' in input)) throw bad('FIELD_REQUIRED', { field: 'slot' });
  const slotIn = input.slot;
  if (slotIn !== null && (typeof slotIn !== 'number' || !Number.isInteger(slotIn) || slotIn < 1 || slotIn > SCHEDULE_LIMITS.teamsMax)) {
    throw bad('FIELD_RANGE', { field: 'slot', min: 1, max: SCHEDULE_LIMITS.teamsMax });
  }
  const slot = slotIn as number | null;
  const ver = input.ver;
  if (typeof ver !== 'number' || !Number.isInteger(ver) || ver < 0 || ver > 1_000_000) throw bad('FIELD_RANGE', { field: 'ver', min: 0, max: 1_000_000 });
  const nowMs = nowMsOf(deps);
  return deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    if (!(await isHostOrCo(deps, tx, cid, comp, caller))) throw deny('NOT_HOST');
    assertRosterPhase(comp, nowMs);
    const entry = await loadEntry(deps, tx, cid, enId);
    if (entry.data.status !== 'approved' || entry.data.dvId !== dvId) throw pre('ENTRY_NOT_APPROVED');
    const dv = await loadDivision(deps, tx, cid, dvId);
    if (dv.data.removingAt != null) throw pre('DIVISION_REMOVING');
    const n = typeof dv.data.maxTeams === 'number' && Number.isInteger(dv.data.maxTeams) ? dv.data.maxTeams : 0;
    if (n < SCHEDULE_LIMITS.teamsMin || n > SCHEDULE_LIMITS.teamsMax) {
      throw pre('TEAMS_RANGE', { count: n, min: SCHEDULE_LIMITS.teamsMin, max: SCHEDULE_LIMITS.teamsMax });
    }
    const sched = (dv.data as unknown as { schedule?: unknown }).schedule;
    if (sched != null && (typeof sched !== 'object' || (sched as Record<string, unknown>).mode !== 'slot')) throw pre('SLOT_MODE_REQUIRED');
    if (slot !== null && slot > n) throw bad('FIELD_RANGE', { field: 'slot', min: 1, max: n });
    const curVer = typeof dv.data.preSlotsVer === 'number' && Number.isInteger(dv.data.preSlotsVer) ? dv.data.preSlotsVer : 0;
    if (curVer !== ver) throw pre('PRESLOT_CHANGED', { ver: curVer });
    const cur = preSlotsOf(dv.data.preSlots);
    const mine = withoutPreSlot(cur, enId);
    const mySlot = mine.released[0] ?? null;
    // 沒有變化（清除本來就沒有、或選回原本的籤位）：不寫
    if (slot === mySlot && mine.released.length <= 1) return { dvId, preSlots: cur, ver: curVer };
    const next = mine.next;
    let swappedEnId: string | null = null;
    let staleEnId: string | null = null;
    if (slot !== null) {
      const other = next[String(slot)];
      // 佔用者 id 格式不合（資料毀損）直接當過期佔用，不拿去組文件路徑（審查 P3）
      if (other && !ENID_RE.test(other)) {
        staleEnId = other;
      } else if (other) {
        // 再讀一次佔用者：已不是本組核准隊＝過期佔用，直接覆蓋；仍有效＝對調（自己原本沒有籤位時對方變未指定，站長 Q2 (a)）
        const os = await readDoc(deps, tx, deps.db.doc(`competitions/${cid}/entries/${other}`));
        const valid = os.exists && os.get('status') === 'approved' && os.get('dvId') === dvId;
        if (valid) {
          swappedEnId = other;
          if (mySlot !== null) next[String(mySlot)] = other;
        } else {
          staleEnId = other;
        }
      }
      next[String(slot)] = enId;
    }
    // 順手丟掉超出上限的鍵（不加讀取）
    for (const k of Object.keys(next)) if (Number(k) > n) delete next[k];
    const now = FieldValue.serverTimestamp();
    tx.update(dv.ref, { preSlots: next, preSlotsVer: curVer + 1, updatedAt: now });
    writeAudit(deps, tx, cid, caller, 'assignSlot', {
      dvId, enId, slot, from: mySlot,
      ...(swappedEnId ? { swappedEnId, swappedTo: mySlot } : {}),
      ...(staleEnId ? { staleEnId } : {})
    });
    return { dvId, preSlots: next, ver: curVer + 1 };
  });
}

// ── revertReview（取消核准／取消拒絕：回到待審；只在鎖定前、首場前，計畫書 cp-slot-preassign §2.2(b)）──────
export async function revertReview(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'enId']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const enId = requireId(input.enId, ENID_RE, 'enId');
  const nowMs = nowMsOf(deps);
  let from: 'approved' | 'rejected' = 'approved';
  let dvIdOut = '';
  let releasedSlot: number | null = null;
  await deps.db.runTransaction(async tx => {
    releasedSlot = null;
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    if (!(await isHostOrCo(deps, tx, cid, comp, caller))) throw deny('NOT_HOST');
    // 不給 allowStarted：首場後待審只能被拒絕，回到待審沒有意義
    assertRosterPhase(comp, nowMs);
    const entry = await loadEntry(deps, tx, cid, enId);
    const dv = await loadDivision(deps, tx, cid, entry.data.dvId);
    dvIdOut = entry.data.dvId;
    const now = FieldValue.serverTimestamp();
    if (entry.data.status === 'approved') {
      from = 'approved';
      // 刪組中兩條分支都擋（審查 P3：避免和刪組作業交錯）
      if (dv.data.removingAt != null) throw pre('DIVISION_REMOVING');
      const rel = withoutPreSlot(preSlotsOf(dv.data.preSlots), enId);
      releasedSlot = rel.released[0] ?? null;
      tx.update(dv.ref, {
        approvedCount: FieldValue.increment(-1),
        ...(rel.released.length ? { preSlots: rel.next, preSlotsVer: FieldValue.increment(1) } : {}),
        updatedAt: now
      });
      // 名單、rosterConfirmed、繳費、聯絡資料全部保留（顧問 §3.1406 Q5）
      tx.update(entry.ref, { status: 'pending', updatedAt: now });
    } else if (entry.data.status === 'rejected') {
      from = 'rejected';
      if (dv.data.removingAt != null) throw pre('DIVISION_REMOVING');
      if ((dv.data.entryCount ?? 0) >= dv.data.maxTeams * PENDING_FACTOR) throw new CpError('resource-exhausted', 'DIVISION_FULL');
      // 俱樂部已刪除（鏡像不存在）就擋下，避免留下待審殭屍（顧問 §3.1406 第 2 條）
      const club = await readClubMirror(deps, tx, entry.data.teamId);
      if (!club.exists) throw pre('CLUB_NOT_FOUND');
      const unitKey = typeof entry.data.unitKey === 'string' && entry.data.unitKey ? entry.data.unitKey : CLUB_UNIT_KEY;
      const { statuses, overflow } = await unitStatuses(deps, tx, cid, entry.data.teamId, entry.data.dvId, unitKey, enId);
      if (statuses.some(st => st === 'pending' || st === 'approved')) throw new CpError('already-exists', 'ENTRY_EXISTS');
      if (overflow) {
        logger.warn('revertReview entry scan overflow', { cid });
        throw new CpError('resource-exhausted', 'ENTRY_SCAN_LIMIT');
      }
      tx.update(dv.ref, { entryCount: FieldValue.increment(1), updatedAt: now });
      tx.update(entry.ref, { status: 'pending', updatedAt: now });
      // 拒絕原因清空，稽核不記內容（顧問 §3.1406 Q6）；拒絕時已刪的名單不會恢復
      tx.update(deps.db.doc(`competitions/${cid}/entryPrivate/${enId}`), { reviewNote: null, updatedAt: now });
    } else {
      throw pre('ENTRY_STATE', { status: entry.data.status });
    }
    writeAudit(deps, tx, cid, caller, 'revertReview', { enId, from, ...(releasedSlot != null ? { releasedSlot } : {}) });
  });
  return { cid, enId, dvId: dvIdOut, status: 'pending' as const, from, ...(releasedSlot != null ? { releasedSlot } : {}) };
}

/**
 * 清掉某隊整份名單（撤隊、被拒絕共用）：刪 roster＋rosterPrivate、更新球員 cpMine；
 * removeRegistrant 時一併移除報隊者的 cpMine 報隊索引（撤隊）。被拒絕時保留，讓代表在「我的賽事」看得到結果。
 * 讀取在呼叫當下完成（交易讀階段），apply 在寫階段呼叫。
 *
 * 供共用批次退件（withdraw-job.ts）也用：多帶 readRegistrant 可單獨讀 entryPrivate（不動 cpMine），
 * 並回傳 registrant 與 uids（＝本隊 roster＋報隊者中會動到 cpMine 的 uid 集合）。
 */
export async function prepareClearRoster(
  deps: CpDeps, tx: Tx, cid: string, comp: CompDoc, enId: string,
  opts: { removeRegistrant: boolean; readRegistrant?: boolean }
): Promise<{ apply: () => void; removed: number; registrant: string | null; uids: string[] }> {
  const roster = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/rosterPrivate`)
    .where('enId', '==', enId).limit(60));
  // 同一人可能同時是報隊者與本隊球員：合併成一次 cpMine 變更
  const changes = new Map<string, MineChange>();
  let registrant: string | null = null;
  if (opts.removeRegistrant || opts.readRegistrant) {
    const priv = await readDoc(deps, tx, deps.db.doc(`competitions/${cid}/entryPrivate/${enId}`));
    if (priv.exists) {
      const rv = priv.get('registeredByUid');
      if (typeof rv === 'string' && rv) registrant = rv;
    }
  }
  if (opts.removeRegistrant && registrant) changes.set(registrant, { removeEntry: enId });
  for (const d of roster.docs) {
    const u = d.get('uid');
    if (typeof u === 'string' && u) changes.set(u, { ...(changes.get(u) ?? {}), removePlayer: d.id });
  }
  const mineWrites: (() => void)[] = [];
  for (const [u, ch] of changes) mineWrites.push(await prepareMine(deps, tx, u, cid, comp, ch));
  return {
    removed: roster.size,
    registrant,
    uids: [...changes.keys()],
    apply: () => {
      for (const d of roster.docs) {
        tx.delete(d.ref);
        tx.delete(deps.db.doc(`competitions/${cid}/roster/${d.id}`));
      }
      mineWrites.forEach(w => w());
    }
  };
}

// ── withdrawEntry（代表撤隊；連同該隊名單一併移除，球員可改報他隊）──────
export async function withdrawEntry(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'enId']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const enId = requireId(input.enId, ENID_RE, 'enId');
  const nowMs = nowMsOf(deps);
  await deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    assertRosterPhase(comp, nowMs);
    const entry = await loadEntry(deps, tx, cid, enId);
    const mgr = await canManageEntry(deps, tx, cid, enId, entry.data, caller.uid);
    if (!mgr.ok) throw deny(mgr.denyReason);
    if (entry.data.status !== 'pending' && entry.data.status !== 'approved') throw pre('ENTRY_STATE', { status: entry.data.status });
    const dv = await loadDivision(deps, tx, cid, entry.data.dvId);
    const clear = await prepareClearRoster(deps, tx, cid, comp, enId, { removeRegistrant: true });
    const now = FieldValue.serverTimestamp();
    clear.apply();
    tx.update(entry.ref, { status: 'withdrawn', rosterCount: 0, rosterConfirmed: false, updatedAt: now });
    const rel = entry.data.status === 'approved' ? withoutPreSlot(preSlotsOf(dv.data.preSlots), enId) : null;
    const releasedSlot = rel && rel.released.length > 0 ? rel.released[0]! : null;
    tx.update(dv.ref, {
      entryCount: FieldValue.increment(-1),
      ...(entry.data.status === 'approved' ? { approvedCount: FieldValue.increment(-1) } : {}),
      ...(rel && rel.released.length > 0 ? { preSlots: rel.next, preSlotsVer: FieldValue.increment(1) } : {}),
      updatedAt: now
    });
    writeAudit(deps, tx, cid, caller, 'withdrawEntry', { enId, removedPlayers: clear.removed, ...(releasedSlot != null ? { releasedSlot } : {}) });
  });
  return { cid, enId, status: 'withdrawn' };
}

// ── 名單：共用驗證 ─────────────────────────────────────────────────────
interface PlayerInput {
  number: number | null | undefined;
  position: string | null;
  positionText: string | null;
  realName: string | null;
  nickname: string | null;
  guardianConsent: boolean;
}

function playerInputOf(input: Record<string, unknown>, bannedWords: readonly string[]): PlayerInput {
  const number = numberInputOf(input);
  // 位置：null＝無；custom 時 positionText 必填（≤ POSITION_TEXT_MAX 字），其餘不得帶 positionText
  const position = input.position == null ? null : requireEnum(input.position, POSITIONS, 'position');
  let positionText: string | null = null;
  if (position === 'custom') {
    positionText = requireLine(input.positionText, 'positionText', 1, POSITION_TEXT_MAX);
    if (findBannedWord(positionText, bannedWords)) throw bad('BANNED_WORD', { field: 'positionText' });
  } else if (input.positionText != null) {
    throw bad('UNKNOWN_FIELD', { field: 'positionText' });
  }
  if (input.privacyAck !== true) throw bad('PRIVACY_ACK_REQUIRED', { field: 'privacyAck' });
  if (input.guardianConsent != null && typeof input.guardianConsent !== 'boolean') throw bad('FIELD_TYPE', { field: 'guardianConsent' });
  const realName = optionalLine(input.realName, 'realName', 40);
  const nickname = optionalLine(input.nickname, 'nickname', 20);
  if (nickname && findBannedWord(nickname, bannedWords)) throw bad('BANNED_WORD', { field: 'nickname' });
  return { number, position, positionText, realName, nickname, guardianConsent: input.guardianConsent === true };
}

/** 原始暱稱與暱稱上限（LINE 名上限 20） */
export const ROSTER_NAME_MAX = 20;
const NICK_PAREN_RE = /[()]/;

/**
 * 名單顯示名（displayName）：有暱稱用暱稱，沒有用原始暱稱。
 * 站長 11-27 二改：不再組「暱稱(原始暱稱)」字串，原始暱稱由前端讀 originalName 另畫一個標籤；
 * 只顯示一個名字的地方（記分板選人、射手榜快照、觀眾頁紀錄）就用這個主名。
 */
export function composeRosterName(nickname: string | null, originalName: string): string {
  return nickname ?? originalName;
}

/** 原始暱稱：清理後截 ROSTER_NAME_MAX 碼位；清完是空回 null。 */
function originalNameOf(value: unknown): string | null {
  const s = cleanLine(value);
  if (!s) return null;
  const cut = [...s].slice(0, ROSTER_NAME_MAX).join('').trim();
  return cut || null;
}

/**
 * 暱稱額外形狀檢查（只用在本人暱稱：joinRoster、updateRosterNickname；代填照現行不檢查）：
 * 原始輸入含換行 → FIELD_FORMAT；清理後含括號（NFKC 後全形括號也是半形）→ FIELD_FORMAT。
 * 顯示改成兩個標籤後仍擋括號：只顯示主名的地方（射手榜、觀眾頁、匯出）若出現「某某(某人)」，看起來像在標原始暱稱，可冒充他人。
 * 雙向控制與零寬字元已由 cleanLine 清掉，長度與禁詞以清理後的字判斷。
 */
function assertNicknameShape(raw: unknown, cleaned: string | null): void {
  if (typeof raw === 'string' && /[\r\n]/.test(raw)) throw bad('FIELD_FORMAT', { field: 'nickname' });
  if (cleaned && NICK_PAREN_RE.test(cleaned)) throw bad('FIELD_FORMAT', { field: 'nickname' });
}

/**
 * 本人成年登錄的名字原料。line 優先、退路 profile；兩者都沒有回 null（呼叫端照現行 resolveNames）。
 * 暱稱跟原始暱稱相同就存 null。
 */
function selfAdultNames(nickname: string | null, lineName: string | null, profileName: string | null):
  { displayName: string; originalName: string; nickname: string | null; nameSource: 'line' | 'profile' } | null {
  const line = originalNameOf(lineName);
  const profile = line ? null : originalNameOf(profileName);
  const originalName = line ?? profile;
  if (!originalName) return null;
  const nick = nickname && nickname !== originalName ? nickname : null;
  return { displayName: composeRosterName(nick, originalName), originalName, nickname: nick, nameSource: line ? 'line' : 'profile' };
}

/**
 * 依年齡結果決定公開顯示名與私密真名（§4.3；站長 11-18 改為遮字）：
 * - 真名必填：組別 requireRealName 或未成年。
 * - 未成年：必勾監護人同意；公開名一律 maskedPublicName（遮姓氏後第一字），不收暱稱、不讓使用者自選。
 * - 代填成年：填了暱稱用暱稱，否則同樣遮字（顧問 §3.251 F1：不得把代填真名寫進公開名單）。
 * - 自己登錄的成年：暱稱優先，否則主站顯示名。
 */
function resolveNames(p: PlayerInput, isMinor: boolean, requireRealName: boolean, adultFallback: string | null, proxy = false) {
  if ((requireRealName || isMinor) && !p.realName) throw bad('REAL_NAME_REQUIRED', { field: 'realName' });
  if (isMinor) {
    if (!p.guardianConsent) throw bad('GUARDIAN_CONSENT_REQUIRED', { field: 'guardianConsent' });
    if (p.nickname) throw bad('UNKNOWN_FIELD', { field: 'nickname' });
    return { displayName: maskedPublicName(p.realName!) || '球員', realName: p.realName };
  }
  if (proxy) {
    return { displayName: p.nickname ?? (maskedPublicName(p.realName!) || '球員'), realName: p.realName };
  }
  const displayName = p.nickname ?? (cleanLine(adultFallback ?? '')?.slice(0, 30) || '球員');
  return { displayName, realName: p.realName };
}

async function assertNumberFree(deps: CpDeps, tx: Tx, cid: string, enId: string, number: number) {
  const dup = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/roster`)
    .where('enId', '==', enId).where('number', '==', number).limit(1));
  if (!dup.empty) throw new CpError('already-exists', 'NUMBER_TAKEN');
}

function assertEntryAcceptsRoster(entry: EntryDoc, dv: DivisionDoc) {
  if (entry.status !== 'pending' && entry.status !== 'approved') throw pre('ENTRY_STATE', { status: entry.status });
  if ((entry.rosterCount ?? 0) >= dv.rosterMax) throw new CpError('resource-exhausted', 'ROSTER_FULL', { max: dv.rosterMax });
}

/**
 * 年齡基準日（顧問 §3.251 F2）：第一筆名單出現時固定成當下的首場日期，之後 isMinor／ageEligible 一律以它判斷；
 * 首場日期仍可依規則改（延期），已登錄球員的年齡結果不會失真（生日不存，無法重算）。
 */
export function ageBasisOf(comp: CompDoc): Date {
  const basis = comp.ageBasisAt as { toDate?: () => Date } | null | undefined;
  return basis && typeof basis.toDate === 'function' ? basis.toDate() : comp.firstMatchAt.toDate();
}
function fixAgeBasis(deps: CpDeps, tx: Tx, cid: string, comp: CompDoc): void {
  if (comp.ageBasisAt) return;
  tx.update(deps.db.doc(`competitions/${cid}`), { ageBasisAt: comp.firstMatchAt });
}

/**
 * 小組隊自己登錄的資格（純函式，計畫書 B1、v2-2；顧問硬條件 1：不能只信 memberUids，也要即時是本隊成員）。
 * 回 'ok' 或第一個不符的原因（順序：小組已刪除 → 不在小組 → 不是本隊成員）。能管理這一隊的人由呼叫端另外放行。
 */
export function decideSubgroupJoin(input: { subgroupAlive: boolean; inMemberUids: boolean; liveMember: boolean }):
  'ok' | 'SUBGROUP_REMOVED' | 'NOT_SUBGROUP_MEMBER' | 'NOT_CLUB_MEMBER' {
  if (!input.subgroupAlive) return 'SUBGROUP_REMOVED';
  if (!input.inMemberUids) return 'NOT_SUBGROUP_MEMBER';
  if (!input.liveMember) return 'NOT_CLUB_MEMBER';
  return 'ok';
}

function skipAgeCheck(gate: GateResult, dv: DivisionDoc): boolean { return gate.ageNoLimitSkip && !hasAgeLimit(dv); }

// ── joinRoster（成員自己登錄）─────────────────────────────────────────
export async function joinRoster(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'enId', 'number', 'position', 'positionText', 'realName', 'nickname', 'guardianConsent', 'privacyAck']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const enId = requireId(input.enId, ENID_RE, 'enId');
  const p = playerInputOf(input, gate.bannedWords);
  assertNicknameShape(input.nickname, p.nickname);
  const nowMs = nowMsOf(deps);
  // 主站會員資料：只讀顯示名、生日與有效隊伍清單（生日算完即丟，不寫賽事庫；A3-02 第二段搬生日時只改 main-profile.ts）。
  // 與報隊預讀（asia-main，同區）平行：小組隊需要報隊上的 subgroupId／subgroupGen 才知道要讀哪份小組文件。
  const [profile, preSnap] = await Promise.all([
    readMainOrUnavailable('joinRoster', () => readMainProfileForAge(deps, caller.uid)),
    // 報隊預讀在交易外，失敗時與主站讀取同一個約定錯誤碼（退修 Flash P3-4），交易不開始、不寫
    readMainOrUnavailable('joinRoster', () => readDoc(deps, null, deps.db.doc(`competitions/${cid}/entries/${enId}`)))
  ]);
  const {
    birthday,
    displayName: mainDisplayName,
    lineDisplayName: mainLineName,
    teamIds: mainTeamIds,
    role: mainRole
  } = profile;
  // 隊伍雙鍵（顧問 §3.846）：本人清單沒有文件 id 時才讀主站 teams 換算自訂 id。
  // 俱樂部隊：本人主站隊伍清單是空的就不換算（只剩管理者一條路）。
  // 小組隊（俱樂部小組第二段 B1）：另讀主站小組文件；本人清單沒有本隊時一併讀 teams（雙鍵＋幹部欄位），兩者平行，失敗 fail-closed。
  let preTeamId: string | null = null;
  let teamKeys: string[] = [];
  let preSg: { id: string; gen: number } | null = null;
  let sgData: Record<string, unknown> | null = null;
  let sgTeamData: Record<string, unknown> | null = null;
  let teamDataForJersey: Record<string, unknown> | null = null;
  const t = preSnap.exists ? preSnap.get('teamId') : null;
  if (typeof t === 'string' && TEAM_ID_RE.test(t)) {
    preTeamId = t;
    const sgId = preSnap.get('subgroupId');
    const sgGen = preSnap.get('subgroupGen');
    if (typeof sgId === 'string' && SUBGROUP_ID_RE.test(sgId) && typeof sgGen === 'number') {
      const sgRef = { id: sgId, gen: sgGen };
      preSg = sgRef;
      const inList = mainTeamIds.includes(t);
      const needTeam = !inList || p.number === undefined;
      [sgData, sgTeamData] = await readMainOrUnavailable('joinRoster', () => Promise.all([
        readMainSubgroup(deps, t, sgRef.id),
        needTeam ? readMainTeam(deps, t) : Promise.resolve(null)
      ]));
      teamDataForJersey = sgTeamData;
    } else if (mainTeamIds.length > 0) {
      if (mainTeamIds.includes(t)) {
        teamKeys = [t];
        if (p.number === undefined) {
          teamDataForJersey = await readMainOrUnavailable('joinRoster', () => readMainTeam(deps, t));
        }
      } else if (p.number === undefined) {
        const td = await readMainOrUnavailable('joinRoster', () => readMainTeam(deps, t));
        teamDataForJersey = td;
        teamKeys = mainTeamKeysOf(t, td ? td.id : undefined);
      } else {
        teamKeys = await readMainOrUnavailable('joinRoster', () => readMainTeamKeys(deps, t));
      }
    } else if (p.number === undefined) {
      teamDataForJersey = await readMainOrUnavailable('joinRoster', () => readMainTeam(deps, t));
    }
  }
  const plId = newId('pl');
  const autoNumber = p.number === undefined
    ? clubJerseyOf(teamDataForJersey, profile.uidField, caller.uid)
    : null;
  let isMinorOut = false;

  await deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    assertRosterPhase(comp, nowMs);
    const entry = await loadEntry(deps, tx, cid, enId);
    const dv = await loadDivision(deps, tx, cid, entry.data.dvId);
    // 組別允許重複背號（站長 12-07）：同隊不查撞號
    const allowDup = dv.data.allowDupJersey === true;
    assertEntryAcceptsRoster(entry.data, dv.data);
    // 俱樂部小組第二段：「代表一律可登錄」擴大為「能管理這一隊的人」（canManageEntry：代表，或報這隊且仍是教練的人）。
    const teamId = entry.data.teamId;
    const manager = async () => (await canManageEntry(deps, tx, cid, enId, entry.data, caller.uid)).ok;
    const sgId = entry.data.subgroupId;
    if (typeof sgId === 'string') {
      // 小組隊（B1）：小組還在（世代相同）、本人在 memberUids、而且即時是本隊成員（規則 E 雙鍵或主站幹部欄位）。
      // 交易內的報隊小組與交易外讀到的不同（理論上不會變）時，不用交易外資料，視為小組已刪除（fail-closed）。
      const samePre = preSg !== null && teamId === preTeamId && preSg.id === sgId && preSg.gen === entry.data.subgroupGen;
      const st = samePre ? subgroupStateOf(sgData, preSg!.gen) : { ok: false as const };
      const decision = decideSubgroupJoin({
        subgroupAlive: st.ok,
        inMemberUids: st.ok && st.memberUids.includes(caller.uid),
        // 本人主站清單已有本隊時沒讀 teams（sgTeamData＝null），isLiveClubMember 只用文件 id 就會命中
        liveMember: samePre && isLiveClubMember(mainTeamIds, teamId, sgTeamData, caller.uid)
      });
      if (decision !== 'ok' && !(await manager())) throw new CpError(
        decision === 'SUBGROUP_REMOVED' ? 'failed-precondition' : 'permission-denied', decision);
    } else {
      // 俱樂部隊：成員＝主站 users 有效隊伍清單（規則 E）含本隊任一把鍵（文件 id 或主站 teams 的自訂 id，顧問 §3.846），
      // 或能管理這一隊的人（顧問 §3.839 方案 C）。主站資料在交易外讀：剛退出俱樂部的人有極短空窗仍能登錄，顧問判定可接受（代表可移除）。
      // 交易內的報隊 teamId 與交易外讀到的不同（理論上 teamId 不會變）時不用交易外的鍵，只認文件 id。
      const keys = teamId === preTeamId ? teamKeys : [teamId];
      const keyMember = TEAM_ID_RE.test(teamId) && keys.some(k => mainTeamIds.includes(k));
      if (!keyMember && !(await manager())) throw deny('NOT_CLUB_MEMBER');
    }
    const skip = skipAgeCheck(gate, dv.data);
    if (skip && p.guardianConsent) throw pre('GUARDIAN_NOT_NEEDED');
    const age = skip ? ADULT_RESULT : evaluateAge(birthday, ageBasisOf(comp), dv.data);
    if (!age) throw pre('BIRTHDAY_REQUIRED');
    if (!age.ageEligible) throw pre('AGE_NOT_ELIGIBLE', {
      ...(dv.data.minAge != null ? { minAge: dv.data.minAge } : {}),
      ...(dv.data.maxAge != null ? { maxAge: dv.data.maxAge } : {})
    });
    const names = resolveNames(p, age.isMinor, dv.data.requireRealName, mainDisplayName);
    const selfNames = age.isMinor ? null : selfAdultNames(p.nickname, mainLineName, mainDisplayName);
    // 同一賽事一人只能在一份名單（不分組別、不分隊）
    const dupUid = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/rosterPrivate`)
      .where('uid', '==', caller.uid).limit(1));
    if (!dupUid.empty) throw new CpError('already-exists', 'ALREADY_IN_ROSTER');
    let numberToWrite: number | null;
    let numberSource: 'club' | 'none' | 'self';
    if (p.number === undefined) {
      if (autoNumber !== null) {
        // 組別允許重複背號（站長 12-07）：同隊不查撞號
        if (allowDup) {
          numberToWrite = autoNumber;
          numberSource = 'club';
        } else {
          const taken = !(await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/roster`)
            .where('enId', '==', enId).where('number', '==', autoNumber).limit(1))).empty;
          if (taken) { numberToWrite = null; numberSource = 'none'; }
          else { numberToWrite = autoNumber; numberSource = 'club'; }
        }
      } else {
        numberToWrite = null;
        numberSource = 'none';
      }
    } else if (p.number === null) {
      numberToWrite = null;
      numberSource = 'none';
    } else {
      // 組別允許重複背號（站長 12-07）：同隊不查撞號
      if (!allowDup) await assertNumberFree(deps, tx, cid, enId, p.number);
      numberToWrite = p.number;
      numberSource = 'self';
    }
    const writeMine = await prepareMine(deps, tx, caller.uid, cid, comp, { addPlayer: plId });

    const now = FieldValue.serverTimestamp();
    tx.create(deps.db.doc(`competitions/${cid}/roster/${plId}`), {
      enId, dvId: entry.data.dvId, displayName: selfNames ? selfNames.displayName : names.displayName,
      number: numberToWrite, position: p.position, positionText: p.positionText, isMinor: age.isMinor, createdAt: now,
      role: age.isMinor ? 'user' : mainRole,
      ...(selfNames ? {
        originalName: selfNames.originalName, nickname: selfNames.nickname, nameSource: selfNames.nameSource
      } : {})
    });
    tx.create(deps.db.doc(`competitions/${cid}/rosterPrivate/${plId}`), {
      enId, dvId: entry.data.dvId, teamId: entry.data.teamId, uid: caller.uid, realName: names.realName,
      isMinor: age.isMinor, ageEligible: age.ageEligible, ageAtBasis: 'age' in age ? age.age : null,
      guardianConsent: age.isMinor ? true : null,
      ageRuleVer: dv.data.ageRuleVer ?? 0,
      source: 'self', addedByUid: null, privacyAckAt: now, createdAt: now, numberSource
    });
    tx.update(entry.ref, { rosterCount: FieldValue.increment(1), rosterConfirmed: false, updatedAt: now });
    fixAgeBasis(deps, tx, cid, comp);
    writeMine();
    writeAudit(deps, tx, cid, caller, 'joinRoster', { enId, plId, isMinor: age.isMinor });
    isMinorOut = age.isMinor;
  });
  return { cid, enId, plId, isMinor: isMinorOut };
}

// ── addRosterByRep（§4.4：主席或經理代填無帳號球員；uid 為 null）─────────
export async function addRosterByRep(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'enId', 'number', 'position', 'positionText', 'realName', 'birthday', 'nickname', 'guardianConsent', 'privacyAck']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const enId = requireId(input.enId, ENID_RE, 'enId');
  const p = playerInputOf(input, gate.bannedWords);
  // 代填一律要真名（沒有主站帳號可帶名字）
  p.realName = requireLine(input.realName, 'realName', 1, 40);
  const blankBirthday = input.birthday == null || input.birthday === '';
  if (!blankBirthday && typeof input.birthday !== 'string') throw bad('FIELD_REQUIRED', { field: 'birthday' });
  const birthday = blankBirthday ? '' : input.birthday as string; // 只在記憶體內使用，不寫入任何文件
  const nowMs = nowMsOf(deps);
  const plId = newId('pl');
  let isMinorOut = false;

  await deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    assertRosterPhase(comp, nowMs);
    const entry = await loadEntry(deps, tx, cid, enId);
    const mgr = await canManageEntry(deps, tx, cid, enId, entry.data, caller.uid);
    if (!mgr.ok) throw deny(mgr.denyReason);
    const dv = await loadDivision(deps, tx, cid, entry.data.dvId);
    // 組別允許重複背號（站長 12-07）：同隊不查撞號
    const allowDup = dv.data.allowDupJersey === true;
    assertEntryAcceptsRoster(entry.data, dv.data);
    const limited = dv.data.minAge != null || dv.data.maxAge != null;
    const skip = skipAgeCheck(gate, dv.data);
    if (skip && !blankBirthday) throw pre('BIRTHDAY_NOT_NEEDED');
    if (blankBirthday && limited) throw bad('FIELD_REQUIRED', { field: 'birthday' });
    const age = blankBirthday ? ADULT_RESULT : evaluateAge(birthday, ageBasisOf(comp), dv.data);
    if (!age) throw bad('BIRTHDAY_INVALID', { field: 'birthday' });
    if (!age.ageEligible) throw pre('AGE_NOT_ELIGIBLE', {
      ...(dv.data.minAge != null ? { minAge: dv.data.minAge } : {}),
      ...(dv.data.maxAge != null ? { maxAge: dv.data.maxAge } : {})
    });
    let names: { displayName: string; realName: string | null };
    if (blankBirthday) {
      if (findBannedWord(p.realName!, gate.bannedWords)) throw bad('BANNED_WORD', { field: 'realName' });
      names = { displayName: p.nickname ?? p.realName!, realName: p.realName };
    } else {
      names = resolveNames(p, age.isMinor, true, null, true);
    }
    const number = p.number ?? null;
    // 組別允許重複背號（站長 12-07）：同隊不查撞號
    if (number !== null && !allowDup) await assertNumberFree(deps, tx, cid, enId, number);
    // 同隊同真名不重複代填（Flash 交叉審 P2：連按兩次或換背號重填）
    const dupName = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/rosterPrivate`)
      .where('enId', '==', enId).where('realName', '==', p.realName).limit(1));
    if (!dupName.empty) throw new CpError('already-exists', 'PLAYER_DUPLICATE');

    const now = FieldValue.serverTimestamp();
    tx.create(deps.db.doc(`competitions/${cid}/roster/${plId}`), {
      enId, dvId: entry.data.dvId, displayName: names.displayName, number,
      position: p.position, positionText: p.positionText, isMinor: age.isMinor, createdAt: now, role: 'user'
    });
    tx.create(deps.db.doc(`competitions/${cid}/rosterPrivate/${plId}`), {
      enId, dvId: entry.data.dvId, teamId: entry.data.teamId, uid: null, realName: names.realName,
      isMinor: age.isMinor, ageEligible: age.ageEligible, ageAtBasis: 'age' in age ? age.age : null,
      guardianConsent: age.isMinor ? true : null,
      ageRuleVer: dv.data.ageRuleVer ?? 0,
      source: 'rep', addedByUid: caller.uid, privacyAckAt: now, createdAt: now, numberSource: number === null ? 'none' : 'rep'
    });
    tx.update(entry.ref, { rosterCount: FieldValue.increment(1), rosterConfirmed: false, updatedAt: now });
    fixAgeBasis(deps, tx, cid, comp);
    writeAudit(deps, tx, cid, caller, 'addRosterByRep', { enId, plId, isMinor: age.isMinor });
    isMinorOut = age.isMinor;
  });
  return { cid, enId, plId, isMinor: isMinorOut };
}

// ── 一鍵報名純函式（輸入驗證、逐人判定）───────────────────────────

const BULK_UID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * uids 陣列驗證：型別、形狀、去重（保留首次出現順序）、筆數。
 * 順序：先逐一驗形狀（避免壞值被去重吃掉），再去重，最後檢查 0 筆與上限。
 */
export function bulkUidsInput(v: unknown): string[] {
  if (!Array.isArray(v)) throw bad('FIELD_TYPE', { field: 'uids' });
  for (const item of v) {
    if (typeof item !== 'string' || !BULK_UID_RE.test(item)) throw bad('FIELD_FORMAT', { field: 'uids' });
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of v as string[]) {
    if (!seen.has(s)) { seen.add(s); out.push(s); }
  }
  if (out.length === 0) throw bad('BULK_EMPTY');
  if (out.length > BULK_MAX) throw bad('BULK_TOO_MANY', { max: BULK_MAX });
  return out;
}



/**
 * 逐人跳過原因（順序固定）：不存在或停權 → NOT_MEMBER；非本隊成員 → NOT_MEMBER；
 * 已在同隊名單 → ALREADY_JOINED；已在別隊名單 → ALREADY_IN_ROSTER（本人退出後自己又回來報名的人歸這兩類，排在 SELF_LEFT 前）；
 * 本人退出過且現在不在任何名單 → SELF_LEFT。
 * 年齡、真名、名字不再造成跳過（改由 decideBulkAttn 標提醒）。名額另外在 bulkAddRoster 內處理，不在這裡。
 */
export function decideBulkSkip(i: {
  profile: MainProfileForBulk;
  isMember: boolean;
  selfLeft: boolean;
  existingPlayer: 'same' | 'other' | null;
}): BulkSkipReason | null {
  if (!i.profile.exists || i.profile.restricted) return 'NOT_MEMBER';
  if (!i.isMember) return 'NOT_MEMBER';
  if (i.existingPlayer === 'same') return 'ALREADY_JOINED';
  if (i.existingPlayer === 'other') return 'ALREADY_IN_ROSTER';
  if (i.selfLeft) return 'SELF_LEFT';
  return null;
}

/**
 * NOT_MEMBER 細分（顧問 §3.1543 R4）：不是本隊成員一律 NOT_CLUB_MEMBER，不論帳號是否存在或停權（任意 uid 都分辨不出帳號狀態）；
 * 只有本隊成員而帳號不可用（不存在或停權，不區分）才回 ACCOUNT_UNAVAILABLE。
 */
export function bulkNotMemberDetail(profile: MainProfileForBulk | undefined, isMember: boolean): BulkNotMemberDetail {
  return isMember && profile !== undefined && (!profile.exists || profile.restricted) ? 'ACCOUNT_UNAVAILABLE' : 'NOT_CLUB_MEMBER';
}

/**
 * 逐人提醒（純函式）：age 為 evaluateAge 結果（skipAge 時呼叫端傳 null 也視為不看年齡）。
 * protect＝未成年或生日不明（要看年齡時）：比照未成年保護（公開名遮字、role 'user'、不收暱稱、待補真名與監護人同意）。
 * 保護列不另標 noName（公開名本來就是遮字或「球員」）。
 */
export function decideBulkAttn(i: {
  age: { isMinor: boolean; ageEligible: boolean } | null;
  skipAge: boolean;
  requireRealName: boolean;
  names: unknown | null;
}): { attn: BulkAttn[]; protect: boolean } {
  const attn: BulkAttn[] = [];
  const birthdayMissing = !i.skipAge && i.age === null;
  const minor = !i.skipAge && i.age !== null && i.age.isMinor;
  const protect = minor || birthdayMissing;
  if (minor) attn.push('minor');
  if (birthdayMissing) attn.push('birthdayMissing');
  if (!i.skipAge && i.age !== null && !i.age.ageEligible) attn.push('ageMismatch');
  if (i.requireRealName) attn.push('realName');
  if (!protect && i.names === null) attn.push('noName');
  return { attn, protect };
}

/** 批量加入的公開名：保護列一律遮字（LINE 名優先、退路顯示名），遮不出來寫「球員」；其餘照本人成年名字，沒有寫「球員」。 */
export function bulkPublicName(protect: boolean, lineName: string | null, profileName: string | null): string {
  if (protect) {
    const src = originalNameOf(lineName) ?? originalNameOf(profileName);
    return (src && maskedPublicName(src)) || '球員';
  }
  return selfAdultNames(null, lineName, profileName)?.displayName ?? '球員';
}

// ── bulkAddRoster（代表或報隊教練一次加入俱樂部／小組成員；不需成員同意）────────
export async function bulkAddRoster(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'enId', 'uids', 'source', 'privacyAck']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const enId = requireId(input.enId, ENID_RE, 'enId');
  const source = requireEnum(input.source, BULK_SOURCES, 'source');
  if (input.privacyAck !== true) throw bad('PRIVACY_ACK_REQUIRED', { field: 'privacyAck' });
  const uids = bulkUidsInput(input.uids);
  const mode: 'bulk' | 'manual' = source === 'manual-pick' ? 'manual' : 'bulk';
  const nowMs = nowMsOf(deps);

  // 交易外預讀（一律 readMainOrUnavailable；未開始交易前失敗就丟 MAIN_DB_UNAVAILABLE）：
  // (a) 報隊先讀 teamId／subgroupId／subgroupGen；(b)(c) 可平行。
  const preSnap = await readMainOrUnavailable('bulkAddRoster', () =>
    readDoc(deps, null, deps.db.doc(`competitions/${cid}/entries/${enId}`)));
  const preTeamRaw = preSnap.exists ? preSnap.get('teamId') : null;
  const preTeamId = typeof preTeamRaw === 'string' && TEAM_ID_RE.test(preTeamRaw) ? preTeamRaw : null;
  const preSgIdRaw = preSnap.exists ? preSnap.get('subgroupId') : null;
  const preSgId = typeof preSgIdRaw === 'string' && SUBGROUP_ID_RE.test(preSgIdRaw) ? preSgIdRaw : null;
  const preSgGenRaw = preSnap.exists ? preSnap.get('subgroupGen') : null;
  const preSgGen = typeof preSgGenRaw === 'number' && Number.isFinite(preSgGenRaw) ? preSgGenRaw : null;

  const [profiles, teamData, sgData] = await readMainOrUnavailable('bulkAddRoster', () => Promise.all([
    readMainProfilesForBulk(deps, uids),
    preTeamId ? readMainTeam(deps, preTeamId) : Promise.resolve(null),
    preTeamId && preSgId && preSgGen != null
      ? readMainSubgroup(deps, preTeamId, preSgId)
      : Promise.resolve(null)
  ]));

  const added: Array<{ uid: string; plId: string; number: number | null; attn: BulkAttn[] }> = [];
  const skipped: Array<{ uid: string; reason: BulkSkipReason; detail?: BulkNotMemberDetail }> = [];

  await deps.db.runTransaction(async tx => {
    // 交易可能重試：外層累積用的陣列先清空
    added.length = 0;
    skipped.length = 0;

    // 1. 讀（依本卡順序）：comp、entry、權限、dv，然後 entryPrivate
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    assertRosterPhase(comp, nowMs);
    const entry = await loadEntry(deps, tx, cid, enId);
    const mgr = await canManageEntry(deps, tx, cid, enId, entry.data, caller.uid);
    if (!mgr.ok) throw deny(mgr.denyReason);
    const dv = await loadDivision(deps, tx, cid, entry.data.dvId);
    assertEntryAcceptsRoster(entry.data, dv.data);

    const entryPrivateRef = deps.db.doc(`competitions/${cid}/entryPrivate/${enId}`);
    const entryPrivateSnap = await readDoc(deps, tx, entryPrivateRef);
    if (!entryPrivateSnap.exists) throw pre('ENTRY_STATE');
    const strSetOf = (raw: unknown): Set<string> =>
      new Set(Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : []);
    const selfLeftHashes = strSetOf(entryPrivateSnap.get('selfLeftHashes'));
    const notifiedHashes = strSetOf(entryPrivateSnap.get('notifiedHashes'));

    // 2. 查重：rosterPrivate where uid in（每批 ≤30、最多 4 批；不加 enId 條件）。
    //   Map 值：'same' 優先（已是本隊名單），否則 'other'（已在別隊名單）。
    const existing = new Map<string, 'same' | 'other'>();
    for (let i = 0; i < uids.length; i += 30) {
      const batch = uids.slice(i, i + 30);
      const q = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/rosterPrivate`)
        .where('uid', 'in', batch));
      for (const d of q.docs) {
        const u = d.get('uid');
        if (typeof u !== 'string') continue;
        const val: 'same' | 'other' = d.get('enId') === enId ? 'same' : 'other';
        if (existing.get(u) === 'same') continue;
        existing.set(u, val);
      }
    }

    // 3. 讀 roster where enId == enId 建 usedNumbers
    const rosterSnap = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/roster`)
      .where('enId', '==', enId));
    const usedNumbers = new Set<number>();
    for (const d of rosterSnap.docs) {
      const n = d.get('number');
      if (typeof n === 'number' && Number.isInteger(n)) usedNumbers.add(n);
    }

    // 4. 成員判斷（fail-closed：預讀與交易內報隊不一致時一律不是成員）
    const samePre = preTeamId !== null
      && entry.data.teamId === preTeamId
      && (entry.data.subgroupId ?? null) === (preSgId ?? null)
      && (preSgId === null || preSgGen === entry.data.subgroupGen);
    const isMemberOf = (uid: string, profile: MainProfileForBulk): boolean => {
      if (!samePre) return false;
      const teamId = entry.data.teamId;
      const sgId = entry.data.subgroupId;
      if (typeof sgId !== 'string') {
        return isLiveClubMember(profile.teamIds, teamId, teamData, uid);
      }
      const wantGen = entry.data.subgroupGen;
      if (typeof wantGen !== 'number') return false;
      const st = subgroupStateOf(sgData, wantGen);
      return decideSubgroupJoin({
        subgroupAlive: st.ok,
        inMemberUids: st.ok && st.memberUids.includes(uid),
        liveMember: isLiveClubMember(profile.teamIds, teamId, teamData, uid)
      }) === 'ok';
    };

    // 5. 逐人判定（uids 原順序）：未成年／生日不明／年齡不符／要求真名／沒有名字照樣加入，只標 attn（站長 12-09）
    const skipAge = skipAgeCheck(gate, dv.data);
    const eligible: Array<{
      uid: string; names: ReturnType<typeof selfAdultNames>; role: MainProfileForBulk['role'];
      attn: BulkAttn[]; protect: boolean; ageEligible: boolean | null; ageAtBasis: number | null; publicName: string;
    }> = [];
    for (const uid of uids) {
      const profile = profiles.get(uid);
      if (!profile) { skipped.push({ uid, reason: 'NOT_MEMBER', detail: bulkNotMemberDetail(undefined, false) }); continue; }
      const isMember = isMemberOf(uid, profile);
      const selfLeft = selfLeftHashes.has(actorHash(cid, uid));
      const existingPlayer = existing.get(uid) ?? null;
      const reason = decideBulkSkip({ profile, isMember, selfLeft, existingPlayer });
      if (reason) {
        skipped.push(reason === 'NOT_MEMBER' ? { uid, reason, detail: bulkNotMemberDetail(profile, isMember) } : { uid, reason });
        continue;
      }
      const age = skipAge ? null : evaluateAge(profile.birthday, ageBasisOf(comp), dv.data);
      const names = selfAdultNames(null, profile.lineDisplayName, profile.displayName);
      const { attn, protect } = decideBulkAttn({ age, skipAge, requireRealName: dv.data.requireRealName, names });
      eligible.push({
        uid, names, role: profile.role, attn, protect,
        ageEligible: skipAge ? true : (age ? age.ageEligible : null),
        ageAtBasis: age ? age.age : null,
        publicName: bulkPublicName(protect, profile.lineDisplayName, profile.displayName)
      });
    }

    // 6. 名額：bulk 模式超額整批不寫並 throw；manual 模式取前 room 個，其餘 ROSTER_FULL
    const currentCount = entry.data.rosterCount ?? 0;
    let toAdd = eligible;
    if (mode === 'bulk') {
      if (eligible.length + currentCount > dv.data.rosterMax) {
        throw new CpError('resource-exhausted', 'ROSTER_FULL', {
          max: dv.data.rosterMax, requested: eligible.length
        });
      }
    } else {
      const room = Math.max(0, dv.data.rosterMax - currentCount);
      toAdd = eligible.slice(0, room);
      for (const tail of eligible.slice(room)) skipped.push({ uid: tail.uid, reason: 'ROSTER_FULL' });
    }

    // 7. 背號：依 toAdd 順序配俱樂部背號；俱樂部背號非 null 且未佔用才寫入，否則寫 null（不報錯）
    // 組別允許重複背號（站長 12-07）：同隊不查撞號
    const allowDup = dv.data.allowDupJersey === true;
    const jerseyNumbers = pickClubNumbers(
      toAdd.map(i => i.uid),
      uid => clubJerseyOf(teamData, profiles.get(uid)?.uidField ?? null, uid),
      usedNumbers,
      allowDup
    );

    // 8. 沒人可加：不寫 entry、audit、entryPrivate
    if (toAdd.length === 0) return;

    // 9. prepareMine 全部先做（交易讀，必須在任何寫入前完成）
    const writeMines: Array<() => void> = [];
    const plIds: string[] = [];
    for (const item of toAdd) {
      const plId = newId('pl');
      plIds.push(plId);
      writeMines.push(await prepareMine(deps, tx, item.uid, cid, comp, { addPlayer: plId }));
    }

    // 10. 寫入（每位 added：roster + rosterPrivate + cpMine + 站內信，最後 entry + entryPrivate + fixAgeBasis + audit）
    const now = FieldValue.serverTimestamp();
    const newHashes: string[] = [];
    for (let idx = 0; idx < toAdd.length; idx++) {
      const item = toAdd[idx];
      const plId = plIds[idx];
      const number = jerseyNumbers[idx];
      // 保護列（未成年或生日不明）比照未成年登錄：不寫原名欄位、公開名遮字、role 'user'；沒有名字的成年列也不寫原名欄位
      const adultNames = !item.protect && item.names ? item.names : null;
      tx.create(deps.db.doc(`competitions/${cid}/roster/${plId}`), {
        enId, dvId: entry.data.dvId, displayName: item.publicName,
        ...(adultNames ? { originalName: adultNames.originalName, nickname: null, nameSource: adultNames.nameSource } : {}),
        number, position: null, positionText: null, isMinor: item.protect, createdAt: now,
        role: item.protect ? 'user' : item.role
      });
      tx.create(deps.db.doc(`competitions/${cid}/rosterPrivate/${plId}`), {
        enId, dvId: entry.data.dvId, teamId: entry.data.teamId, uid: item.uid, realName: null,
        isMinor: item.protect, ageEligible: item.ageEligible, ageAtBasis: item.ageAtBasis,
        guardianConsent: item.protect ? false : null,
        ...(item.attn.includes('birthdayMissing') ? { ageUnknown: true } : {}),
        ageRuleVer: dv.data.ageRuleVer ?? 0, source,
        numberSource: number === null ? 'none' : 'club',
        addedByUid: caller.uid, privacyAckAt: now, createdAt: now
      });
      writeMines[idx]();
      const h = actorHash(cid, item.uid);
      if (!notifiedHashes.has(h)) {
        tx.create(deps.db.collection('cpOutbox').doc(), {
          kind: 'cpBulkRosterAdded', channels: ['inbox'], cid, toUid: item.uid,
          compName: outboxCompName(comp.name, gate.bannedWords),
          entryName: outboxCompName(entry.data.name, gate.bannedWords),
          status: 'pending', createdAt: now
        });
        newHashes.push(h);
        notifiedHashes.add(h);
      }
      added.push({ uid: item.uid, plId, number, attn: item.attn });
    }

    tx.update(entry.ref, {
      rosterCount: FieldValue.increment(toAdd.length),
      rosterConfirmed: false,
      updatedAt: now
    });
    if (newHashes.length > 0) {
      tx.update(entryPrivateRef, { notifiedHashes: FieldValue.arrayUnion(...newHashes), updatedAt: now });
    }
    fixAgeBasis(deps, tx, cid, comp);
    writeAudit(deps, tx, cid, caller, 'bulkAddRoster', {
      enId, source, added: toAdd.length, skipped: skipped.length
    });
  });

  return { cid, enId, mode, added, skipped };
}

// ── leaveRoster（本人退出；代表或主辦移除）────────────────────────────
export async function leaveRoster(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'plId']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const plId = requireId(input.plId, PLID_RE, 'plId');
  const nowMs = nowMsOf(deps);
  await deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    assertRosterPhase(comp, nowMs);
    const privRef = deps.db.doc(`competitions/${cid}/rosterPrivate/${plId}`);
    const priv = await readDoc(deps, tx, privRef);
    if (!priv.exists) throw notFound('PLAYER_NOT_FOUND');
    const uid = priv.get('uid') as string | null;
    const teamId = priv.get('teamId') as string;
    const enId = priv.get('enId') as string;
    const self = typeof uid === 'string' && uid === caller.uid;
    // 報隊先讀（改前在權限判斷之後讀，讀取數相同）：能管理這一隊的人（代表，或報這隊且仍是教練的人）可移除他人
    const entry = await loadEntry(deps, tx, cid, enId);
    const allowed = self
      || (await canManageEntry(deps, tx, cid, enId, { teamId, regRole: entry.data.regRole }, caller.uid)).ok
      || (await isHostOrCo(deps, tx, cid, comp, caller));
    if (!allowed) throw deny('NOT_ROSTER_OWNER');
    // 本人退出：任何寫入之前先讀 entryPrivate（與 prepareMine 同為交易讀階段），有文件才在寫階段記雜湊。
    // 代表或主辦移除他人（self === false）不讀不記。之後一鍵報名與手動勾選都會跳過此人（SELF_LEFT）；
    // 本人自己再 joinRoster 不受影響（joinRoster 不看這個欄位）。
    let selfLeftEntryPrivateRef: DocumentReference | null = null;
    if (self) {
      const ref = deps.db.doc(`competitions/${cid}/entryPrivate/${enId}`);
      const snap = await readDoc(deps, tx, ref);
      if (snap.exists) selfLeftEntryPrivateRef = ref;
    }
    const writeMine = typeof uid === 'string' && uid
      ? await prepareMine(deps, tx, uid, cid, comp, { removePlayer: plId })
      : () => {};
    const now = FieldValue.serverTimestamp();
    tx.delete(privRef);
    tx.delete(deps.db.doc(`competitions/${cid}/roster/${plId}`));
    tx.update(entry.ref, { rosterCount: FieldValue.increment(-1), rosterConfirmed: false, updatedAt: now });
    if (selfLeftEntryPrivateRef && typeof uid === 'string' && uid) {
      tx.update(selfLeftEntryPrivateRef, {
        selfLeftHashes: FieldValue.arrayUnion(actorHash(cid, uid)),
        updatedAt: now
      });
    }
    writeMine();
    writeAudit(deps, tx, cid, caller, 'leaveRoster', { enId, plId, self });
  });
  return { cid, plId, removed: true };
}

// ── updateRosterNickname（本人改暱稱；只限名單階段、成年本人、新規則的列；不限次數，站長 12-09 取代每賽事 5 次）──
export async function updateRosterNickname(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'plId', 'nickname']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const plId = requireId(input.plId, PLID_RE, 'plId');
  const nickname = optionalLine(input.nickname, 'nickname', ROSTER_NAME_MAX);
  assertNicknameShape(input.nickname, nickname);
  if (nickname && findBannedWord(nickname, gate.bannedWords)) throw bad('BANNED_WORD', { field: 'nickname' });
  // 身分快照 role：交易外讀一次主站 users（原本不讀，這裡多 1 次；此路徑已排除未成年）
  const { role: mainRole } = await readMainProfileForAge(deps, caller.uid);
  const nowMs = nowMsOf(deps);
  let changed = false;
  let displayName = '';
  await deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    assertRosterPhase(comp, nowMs);
    const privRef = deps.db.doc(`competitions/${cid}/rosterPrivate/${plId}`);
    const rp = await readDoc(deps, tx, privRef);
    if (!rp.exists) throw notFound('PLAYER_NOT_FOUND');
    const uid = rp.get('uid') as string | null;
    const source = rp.get('source') as string | null;
    if (!(typeof uid === 'string' && uid === caller.uid && source === 'self')) throw deny('NOT_ROSTER_OWNER');
    const rosterRef = deps.db.doc(`competitions/${cid}/roster/${plId}`);
    const roster = await readDoc(deps, tx, rosterRef);
    if (!roster.exists) throw notFound('PLAYER_NOT_FOUND');
    if (roster.get('isMinor') === true) throw pre('NICKNAME_NOT_ALLOWED');
    const originalName = roster.get('originalName');
    if (typeof originalName !== 'string' || !originalName) throw pre('NICKNAME_NOT_ALLOWED');
    const next = nickname && nickname !== originalName ? nickname : null;
    const curRaw = roster.get('nickname');
    const cur = typeof curRaw === 'string' ? curRaw : null;
    if (next === cur) {
      displayName = roster.get('displayName') as string;
      return;
    }
    const newDisplay = composeRosterName(next, originalName);
    tx.update(rosterRef, { nickname: next, displayName: newDisplay, role: mainRole });
    writeAudit(deps, tx, cid, caller, 'updateRosterNickname', { plId });
    changed = true;
    displayName = newDisplay;
  });
  return { cid, plId, changed, displayName };
}

// ── syncRosterName（退路列補正：本人名單階段、nameSource 'profile'、主站已有 lineDisplayName；也會更新身分快照）──
// 冪等：條件不符回 changed:false 不寫。nameSource 'line' 的列名字快照永遠不改，只同步 role。
export async function syncRosterName(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'plId']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const plId = requireId(input.plId, PLID_RE, 'plId');
  const nowMs = nowMsOf(deps);
  const { lineDisplayName, role: mainRole } = await readMainProfileForAge(deps, caller.uid);
  const line = originalNameOf(lineDisplayName);
  let changed = false;
  await deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    assertRosterPhase(comp, nowMs);
    const privRef = deps.db.doc(`competitions/${cid}/rosterPrivate/${plId}`);
    const rp = await readDoc(deps, tx, privRef);
    if (!rp.exists) throw notFound('PLAYER_NOT_FOUND');
    const uid = rp.get('uid') as string | null;
    const source = rp.get('source') as string | null;
    if (!(typeof uid === 'string' && uid === caller.uid && source === 'self')) throw deny('NOT_ROSTER_OWNER');
    const rosterRef = deps.db.doc(`competitions/${cid}/roster/${plId}`);
    const roster = await readDoc(deps, tx, rosterRef);
    if (!roster.exists) throw notFound('PLAYER_NOT_FOUND');
    if (roster.get('isMinor') === true) return;
    const upgrade = roster.get('nameSource') === 'profile' && !!line;
    const roleChanged = roster.get('role') !== mainRole;
    if (!upgrade && !roleChanged) return;
    const patch: Record<string, unknown> = {};
    if (roleChanged) patch.role = mainRole;
    if (upgrade) {
      const curRaw = roster.get('nickname');
      const cur = typeof curRaw === 'string' ? curRaw : null;
      const nick = cur && cur !== line ? cur : null;
      patch.originalName = line;
      patch.nameSource = 'line';
      patch.nickname = nick;
      patch.displayName = composeRosterName(nick, line);
    }
    tx.update(rosterRef, patch);
    writeAudit(deps, tx, cid, caller, 'syncRosterName', { plId });
    changed = true;
  });
  return { cid, plId, changed };
}

// ── confirmRoster（代表確認名單）──────────────────────────────────────
export async function confirmRoster(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'enId']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const enId = requireId(input.enId, ENID_RE, 'enId');
  const nowMs = nowMsOf(deps);
  await deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    assertRosterPhase(comp, nowMs);
    const entry = await loadEntry(deps, tx, cid, enId);
    const mgr = await canManageEntry(deps, tx, cid, enId, entry.data, caller.uid);
    if (!mgr.ok) throw deny(mgr.denyReason);
    if (entry.data.status !== 'approved') throw pre('ENTRY_NOT_APPROVED');
    const dv = await loadDivision(deps, tx, cid, entry.data.dvId);
    const n = entry.data.rosterCount ?? 0;
    if (n < dv.data.rosterMin || n > dv.data.rosterMax) {
      throw pre('ROSTER_SIZE', { min: dv.data.rosterMin, max: dv.data.rosterMax, actual: n });
    }
    // 要求真名的組別缺真名不再擋（站長 12-10 改只提醒；名單頁與主辦審核標「待補真名」）。年齡規則過期照舊擋。
    if (hasAgeLimit(dv.data)) {
      const rp = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/rosterPrivate`)
        .where('enId', '==', enId).limit(60));
      const ver = dv.data.ageRuleVer ?? 0;
      // 已去識別的列（removedAt）不算：重新核對也跳過它們，算進來會永遠卡住（Opus 複審 P3-2）
      const stale = rp.docs.filter(d => d.get('removedAt') == null && ((d.get('ageRuleVer') as number | undefined) ?? 0) < ver).length;
      if (stale > 0) throw pre('ROSTER_NEEDS_FIX', { reason: 'age', players: stale });
    }
    const now = FieldValue.serverTimestamp();
    tx.update(entry.ref, { rosterConfirmed: true, rosterConfirmedAt: now, fixNeeded: false, updatedAt: now });
    writeAudit(deps, tx, cid, caller, 'confirmRoster', { enId, players: n });
  });
  return { cid, enId, rosterConfirmed: true };
}

// ── unconfirmRoster（代表取消確認名單；站長按鈕文字「名單取消確認」，賽事回饋 ⑤，顧問 §3.997、§3.1003）──
// 守門與 confirmRoster 相同：同一組賽事前提（assertRosterPhase，含名單已鎖定拒絕）、同一個代表判斷、同樣要已核准。
// 不檢查人數：取消確認不會讓名單變得不合格。
// 冪等：已是未確認就回 changed:false、不寫入、不寫稽核（照 syncRosterName／updateRosterNickname 的慣例；
// confirmRoster 重複呼叫會重寫並重記稽核，取消確認若照做會在畫面重送時灌稽核，故不沿用）。
// rosterConfirmedAt 不動：與 joinRoster／leaveRoster 等既有取消確認路徑一致，讀者一律以 rosterConfirmed 為準。
export async function unconfirmRoster(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'enId']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const enId = requireId(input.enId, ENID_RE, 'enId');
  const nowMs = nowMsOf(deps);
  let changed = false;
  await deps.db.runTransaction(async tx => {
    changed = false;
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    assertRosterPhase(comp, nowMs);
    const entry = await loadEntry(deps, tx, cid, enId);
    const mgr = await canManageEntry(deps, tx, cid, enId, entry.data, caller.uid);
    if (!mgr.ok) throw deny(mgr.denyReason);
    if (entry.data.status !== 'approved') throw pre('ENTRY_NOT_APPROVED');
    if (entry.data.rosterConfirmed !== true) return;
    tx.update(entry.ref, { rosterConfirmed: false, updatedAt: FieldValue.serverTimestamp() });
    writeAudit(deps, tx, cid, caller, 'unconfirmRoster', { enId, players: entry.data.rosterCount ?? 0 });
    changed = true;
  });
  return { cid, enId, rosterConfirmed: false, changed };
}

// ── lockRosters（籤位模型 S2：鎖定＝抽籤補位，設計書 sched-slot §2.3；D1 先鎖再逐組補位）──────────
const intOr0 = (v: unknown): number => (typeof v === 'number' && Number.isInteger(v) ? v : 0);
/** ROSTERS_SHORT 錯誤最多列幾隊（其餘以 more 表示）。 */
const ROSTERS_SHORT_NAMES_MAX = 10;

/** slot 模式而且還沒有 draw（待補位）的組。 */
function slotPending(d: { get(field: string): unknown }): boolean {
  return d.get('schedule.mode') === 'slot' && d.get('schedule.draw') == null;
}

export async function lockRosters(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  // 階段 A：鎖定交易（未鎖定時才寫）。已鎖定＝接續補位，不再回 ROSTERS_LOCKED
  const a = await deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    if (!(await isHostOrCo(deps, tx, cid, comp, caller))) throw deny('NOT_HOST');
    assertNoWithdrawJob(comp);
    // 已發布、下架只限管理員（roster-lock.ts）
    assertRostersLockable(comp, caller);
    const dvs = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/divisions`)
      .select('maxTeams', 'approvedCount', 'schedule', 'rosterMin').limit(LIMITS.divisionsMax));
    const sorted = [...dvs.docs].sort((x, y) => (x.id < y.id ? -1 : 1));
    const todo = sorted.filter(slotPending).map(d => d.id);
    if (comp.rostersLockedAt) return { lockedNow: false, todo };
    // Q4：還有待審報隊就不能鎖定（鎖定後審核被 assertRosterPhase 擋掉，會留下永遠待審的報隊）
    const pending = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/entries`)
      .where('status', '==', 'pending').select().limit(1));
    if (!pending.empty) throw pre('ENTRIES_PENDING');
    const fix = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/entries`)
      .where('fixNeeded', '==', true).select('status').limit(LIMITS.divisionsMax * LIMITS.teamsMax));
    const fixTeams = fix.docs.filter(d => d.get('status') === 'approved').length;
    if (fixTeams > 0) throw pre('ROSTERS_NEED_FIX', { teams: fixTeams });
    // Q2／D2：每一組核准數都要等於報隊上限（沒排賽程的組也一樣，否則鎖定後產生不了、又改不了上限）。
    // 顧問 §3.1132 採 A：「核准 0 隊而且沒有賽程」的組放行（招不滿又刪不掉的組不再卡住整個賽事；鎖定後這組產生賽程仍回 SLOTS_UNFILLED）。
    for (const d of sorted) {
      const approved = intOr0(d.get('approvedCount'));
      const slots = intOr0(d.get('maxTeams'));
      // 「有沒有賽程」和 host.ts 刪組／改上限、match-trigger 同一個判斷：schedule 整包存在（Fable 補審 P3-1）
      const emptyUnscheduled = approved === 0 && d.get('schedule') == null;
      if (approved !== slots && !emptyUnscheduled) throw pre('SLOTS_UNFILLED', { dvId: d.id, approved, slots });
    }
    // 站長 12-09（顧問 §3.1520）：已核准隊伍名單人數要達組別下限（rosterMin，至少 1 人）才能鎖定；只看人數，名單未確認不擋。
    // 空組沒有已核准報隊，自然放行。讀已核准報隊（上限＝各組 maxTeams 合計），不需新增索引；組別已不存在的報隊不算。
    const minOf = new Map(sorted.map(d => [d.id, Math.max(1, intOr0(d.get('rosterMin')))]));
    const approvedEntries = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/entries`)
      .where('status', '==', 'approved').select('dvId', 'name', 'rosterCount').limit(LIMITS.divisionsMax * LIMITS.teamsMax));
    const short: { dvId: string; name: string; n: number; min: number }[] = [];
    for (const e of approvedEntries.docs) {
      const dvId = String(e.get('dvId') ?? '');
      const min = minOf.get(dvId);
      const n = intOr0(e.get('rosterCount'));
      if (min !== undefined && n < min) short.push({ dvId, name: String(e.get('name') ?? ''), n, min });
    }
    if (short.length > 0) {
      short.sort((x, y) => (x.dvId === y.dvId ? (x.name < y.name ? -1 : 1) : (x.dvId < y.dvId ? -1 : 1)));
      const names = short.slice(0, ROSTERS_SHORT_NAMES_MAX).map(t => `${t.name} ${t.n}/${t.min}`).join('、');
      throw pre('ROSTERS_SHORT', { teams: short.length, names, more: short.length > ROSTERS_SHORT_NAMES_MAX });
    }
    const now = FieldValue.serverTimestamp();
    tx.update(deps.db.doc(`competitions/${cid}`), {
      rostersLockedAt: now,
      stateVersion: FieldValue.increment(1), updatedAt: now
    });
    writeAudit(deps, tx, cid, caller, 'lockRosters');
    return { lockedNow: true, todo };
  });

  // 階段 B：逐組補位（每組一筆交易，依 dvId 排序）。某組失敗就丟錯：前面的組已補好、賽事已鎖定，重按會接續
  const filled: string[] = [];
  for (const dvId of a.todo) {
    await deps.testHooks?.lockFill?.(dvId);
    // 抽籤 seed 在交易外取：交易重試時這組抽籤結果不變
    const seed = newDrawSeed();
    const r = await deps.db.runTransaction(async tx => {
      const comp = await loadComp(deps, tx, cid);
      if (!comp.rostersLockedAt) throw pre('ROSTERS_NOT_LOCKED');
      if (comp.deletingAt) throw pre('COMPETITION_DELETING');
      // 已不是 slot 模式或已有 draw（被別人補完）→ fillDivisionInTx 不寫、回 filled:false
      return fillDivisionInTx(deps, tx, cid, dvId, caller, seed);
    });
    if (r.filled) filled.push(dvId);
  }

  // 階段 C：刷新已核准隊伍的 teamLogo（顧問 §3.264④）。放在交易外分批寫：
  // 已核准上限＝組別 8 × 每組 64＝512 筆，放進鎖名單交易會超過單交易 500 寫入（Flash 初審 P2）。
  // 隊徽只是顯示用，刷新失敗不影響鎖定結果，與 syncMineIndex 同樣盡力而為。接續呼叫沒有補任何組時不刷新。
  if (a.lockedNow || filled.length > 0) {
    await refreshTeamLogos(deps, cid).catch((e: unknown) => {
      // Opus 終審 P3：不要靜默吞掉，留紀錄（只帶 cid 與錯誤類型，不帶個資）
      logger.warn('lockRosters refreshTeamLogos failed', { cid, error: (e as Error)?.name ?? 'Error', code: (e as { code?: unknown })?.code ?? null });
    });
  }
  // 走到這裡＝待補位的組都處理完（自己補好，或已被別人補好）；中途失敗會丟錯，前端看組別文件顯示「繼續抽籤」
  return { cid, locked: true, filled, pending: [] as string[] };
}

// ── unlockRosters（籤位模型 S2：解鎖＝只清隊伍，設計書 sched-slot §2.4；舊賽程照排賽程 1L 清空）──────────
/** 解鎖前提（現行 unlockRosters 閘門）；預檢、逐組交易、最後解鎖交易都重跑同一組。 */
async function assertUnlockGate(
  deps: CpDeps, tx: Tx | null, cid: string, comp: CompDoc, caller: Caller, gate: GateResult, nowMs: number
): Promise<void> {
  assertCompVisible(comp, gate);
  if (!(await isHostOrCo(deps, tx, cid, comp, caller))) throw deny('NOT_HOST');
  assertNoWithdrawJob(comp);
  const admin = isAdmin(caller);
  if (!comp.rostersLockedAt) throw pre('ROSTERS_NOT_LOCKED');
  if (comp.status !== 'published') throw pre('COMPETITION_NOT_OPEN', { status: comp.status });
  if (comp.hidden && !admin) throw pre('COMPETITION_HIDDEN');
  if (!admin && nowMs >= comp.firstMatchAt.toMillis()) throw pre('COMPETITION_STARTED');
}

/** 清空賽程額外前提：與 cpHost clearSchedule 一致（刪除中不動、已結束只限管理員或確認寬限）。 */
function assertScheduleClearable(deps: CpDeps, comp: CompDoc, caller: Caller): void {
  if (comp.deletingAt) throw pre('COMPETITION_DELETING');
  assertNotEnded(deps, comp, caller);
}

const EDITABLE_MATCH_STATUSES = ['scheduled', 'postponed'];

/** 讀全部組別的 schedule.mode／schedule.draw（≤8）。 */
async function divisionModes(deps: CpDeps, tx: Tx | null, cid: string) {
  const dvs = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/divisions`)
    .select('schedule.mode', 'schedule.draw').limit(LIMITS.divisionsMax));
  const docs = [...dvs.docs].sort((x, y) => (x.id < y.id ? -1 : 1));
  return {
    dvIds: docs.map(d => d.id),
    slotIds: docs.filter(d => d.get('schedule.mode') === 'slot').map(d => d.id),
    drawn: docs.filter(d => d.get('schedule.mode') === 'slot' && d.get('schedule.draw') != null).map(d => d.id)
  };
}

/** 舊模式（非 slot）的組還有沒有場次：not-in slot 組別（≤8，未超過 not-in 上限 10），limit 1。 */
async function legacyMatchExists(deps: CpDeps, tx: Tx | null, cid: string, slotIds: string[]): Promise<boolean> {
  const col = deps.db.collection(`competitions/${cid}/matches`);
  const q = slotIds.length === 0 ? col.select().limit(1) : col.where('divisionId', 'not-in', slotIds).select().limit(1);
  return !(await readQuery(deps, tx, q)).empty;
}

export async function unlockRosters(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'reason', 'clearSchedule']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const reason = statusReasonOf(input.reason);
  // clearSchedule:true 只對舊賽程有意義（設計書 §2.4、§6）：舊模式組有場次時要帶才清空；slot 組一律只清隊伍
  if (input.clearSchedule != null && typeof input.clearSchedule !== 'boolean') throw bad('FIELD_TYPE', { field: 'clearSchedule' });
  const nowMs = nowMsOf(deps);
  let stage1: { unfilled: number; cleared: number } | null = null;

  // 階段 0：交易外唯讀預檢，擋掉最常見的失敗（已有結果、舊賽程沒帶旗標），什麼都不改
  const comp0 = await loadComp(deps, null, cid);
  await assertUnlockGate(deps, null, cid, comp0, caller, gate, nowMs);
  const any = await readQuery(deps, null, deps.db.collection(`competitions/${cid}/matches`).select().limit(1));
  if (!any.empty) {
    assertScheduleClearable(deps, comp0, caller);
    const done = await readQuery(deps, null, deps.db.collection(`competitions/${cid}/matches`)
      .where('status', 'not-in', EDITABLE_MATCH_STATUSES).select().limit(1));
    if (!done.empty) throw pre('RESULTS_EXIST');
    const modes = await divisionModes(deps, null, cid);
    const legacy = await legacyMatchExists(deps, null, cid, modes.slotIds);
    if (legacy && input.clearSchedule !== true) throw pre('SCHEDULE_EXISTS');
    await deps.testHooks?.unlockClear?.('afterPrecheck');
    // 階段 1：逐組一筆交易，賽事仍鎖定；交易內重驗閘門（含首場時間）、重讀組別決定清隊或清空
    // （避免預檢後有人在鎖定中重新產生，把舊模式組換成 slot 組）
    let unfilled = 0;
    let cleared = 0;
    for (const dvId of modes.dvIds) {
      const r = await deps.db.runTransaction(async tx => {
        const comp = await loadComp(deps, tx, cid);
        await assertUnlockGate(deps, tx, cid, comp, caller, gate, nowMsOf(deps));
        assertScheduleClearable(deps, comp, caller);
        const dv = await readDoc(deps, tx, deps.db.doc(`competitions/${cid}/divisions/${dvId}`));
        if (!dv.exists) return { unfilled: 0, removed: 0 };
        if (dv.get('schedule.mode') === 'slot') {
          const u = await unfillDivisionInTx(deps, tx, cid, dvId, caller);
          return { unfilled: u.unfilled ? 1 : 0, removed: 0 };
        }
        const c = await clearDivisionInTx(deps, tx, cid, dvId, caller, { via: 'unlockRosters', skipEmpty: true });
        return { unfilled: 0, removed: c.removed };
      });
      unfilled += r.unfilled;
      cleared += r.removed;
    }
    await deps.testHooks?.unlockClear?.('afterDivisions');
    stage1 = { unfilled, cleared };
  }

  // 階段 2：最後的解鎖交易。重驗閘門，確認每一組都沒有 draw、也沒有舊模式場次；
  // 不符合（途中有人鎖定中產生或接續補位）→ SCHEDULE_EXISTS，賽事維持鎖定，重按會接續
  const txNowMs = stage1 ? nowMsOf(deps) : nowMs;
  await deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    await assertUnlockGate(deps, tx, cid, comp, caller, gate, txNowMs);
    const modes = await divisionModes(deps, tx, cid);
    if (modes.drawn.length > 0) throw pre('SCHEDULE_EXISTS');
    if (await legacyMatchExists(deps, tx, cid, modes.slotIds)) throw pre('SCHEDULE_EXISTS');
    tx.update(deps.db.doc(`competitions/${cid}`), {
      rostersLockedAt: null,
      stateVersion: FieldValue.increment(1), updatedAt: FieldValue.serverTimestamp()
    });
    // unfilled＝這次清隊的組數；cleared＝這次從舊模式組刪除的場數（先前失敗那次已處理的不累計，各組明細在 unfillSlots／clearSchedule 稽核）
    writeAudit(deps, tx, cid, caller, 'unlockRosters', stage1 ? { reason, ...stage1 } : { reason });
  });
  return { cid, locked: false };
}

// ── updateRosterPlayer（名單內編輯【四】）────────────
// 權限（站長 12-09）：本人（rosterPrivate.uid 是自己，只能改背號、暱稱）；或 canEditRosterPlayer（該俱樂部代表或任何教練、主辦、協辦、管理員）。
export async function updateRosterPlayer(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'plId', 'number', 'nickname', 'position', 'positionText', 'note', 'realName', 'guardianConsent']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const plId = requireId(input.plId, PLID_RE, 'plId');
  const has = (k: string) => Object.prototype.hasOwnProperty.call(input, k);
  const hasNumber = has('number');
  const hasNickname = has('nickname');
  const hasPosition = has('position');
  const hasPositionText = has('positionText');
  const hasNote = has('note');
  // 補資料（站長 12-09）：只給批量加入的列補真名與監護人同意；監護人同意只收 true
  const hasRealName = has('realName');
  const hasGuardian = has('guardianConsent');
  if (!hasNumber && !hasNickname && !hasPosition && !hasPositionText && !hasNote && !hasRealName && !hasGuardian) {
    throw pre('NOTHING_TO_UPDATE');
  }
  const fillRealName = hasRealName ? requireLine(input.realName, 'realName', 1, 40) : null;
  if (fillRealName && findBannedWord(fillRealName, gate.bannedWords)) throw bad('BANNED_WORD', { field: 'realName' });
  if (hasGuardian && input.guardianConsent !== true) throw bad('FIELD_FORMAT', { field: 'guardianConsent' });
  const nowMs = nowMsOf(deps);
  await deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    assertRosterPhase(comp, nowMs);
    const privRef = deps.db.doc(`competitions/${cid}/rosterPrivate/${plId}`);
    const rp = await readDoc(deps, tx, privRef);
    if (!rp.exists) throw notFound('PLAYER_NOT_FOUND');
    // 已去識別的列（removedAt 有值）不再接受寫入：避免代表事後寫回備註或改暱稱蓋掉匿名名稱（背號第三階段 Opus 審 P3-1）。
    if (rp.get('removedAt') != null) throw notFound('PLAYER_NOT_FOUND');
    const enIdRaw = rp.get('enId');
    if (typeof enIdRaw !== 'string' || !ENID_RE.test(enIdRaw)) throw notFound('PLAYER_NOT_FOUND');
    const enId = enIdRaw;
    const entry = await loadEntry(deps, tx, cid, enId);
    // 本人＝rosterPrivate.uid 是自己（與 leaveRoster 同一條：自己登錄或被批量加入都算；代填列 uid 是 null）。
    // 本人只能改背號、暱稱，位置、備註仍要管理權。本人放行時不多讀。
    // 補真名、監護人同意只給 canManageEntry（代表或報隊教練，顧問 §3.1543 R5a）：本人、放寬後的教練、主辦、協辦都不得帶。
    const fill = hasRealName || hasGuardian;
    if (fill) {
      const mgr = await canManageEntry(deps, tx, cid, enId, entry.data, caller.uid);
      if (!mgr.ok) throw deny(mgr.denyReason);
    } else {
      const selfFieldsOnly = !hasPosition && !hasPositionText && !hasNote;
      const selfUid = rp.get('uid');
      const isSelf = typeof selfUid === 'string' && selfUid === caller.uid;
      if (!(selfFieldsOnly && isSelf) && !(await canEditRosterPlayer(deps, tx, cid, comp, entry.data, caller))) {
        throw deny(entry.data.regRole === 'coach' ? 'NOT_ENTRY_MANAGER' : 'NOT_CLUB_REP');
      }
    }
    if (entry.data.status !== 'pending' && entry.data.status !== 'approved') {
      throw pre('ENTRY_STATE', { status: entry.data.status });
    }
    const rosterRef = deps.db.doc(`competitions/${cid}/roster/${plId}`);
    const roster = await readDoc(deps, tx, rosterRef);
    if (!roster.exists) throw notFound('PLAYER_NOT_FOUND');

    const rosterPatch: Record<string, unknown> = {};
    const privPatch: Record<string, unknown> = {};
    const fields: string[] = [];

    if (hasNumber) {
      const nextNumber = numberInputOf(input) ?? null;
      const curRaw = roster.get('number');
      const cur = typeof curRaw === 'number' && Number.isInteger(curRaw) ? curRaw : null;
      // 背號與現值相同視為沒改：保留原本的 numberSource，稽核也不記（Opus 審查 P2-1）。
      if (nextNumber !== cur) {
        if (nextNumber !== null) {
          // 組別允許重複背號（站長 12-07）：同隊不查撞號
          // 省讀取：不改號或清空號時不多讀組別；先讀後寫，這行放在原撞號查詢的位置。
          const dv = await loadDivision(deps, tx, cid, entry.data.dvId);
          if (dv.data.allowDupJersey !== true) {
            const dup = await readQuery(deps, tx, deps.db.collection(`competitions/${cid}/roster`)
              .where('enId', '==', enId).where('number', '==', nextNumber).limit(2));
            if (dup.docs.some(d => d.id !== plId)) throw new CpError('already-exists', 'NUMBER_TAKEN');
          }
        }
        rosterPatch.number = nextNumber;
        privPatch.numberSource = 'edited';
        privPatch.numberEditedAt = FieldValue.serverTimestamp();
        fields.push('number');
      }
    }

    if (hasNickname) {
      // 未成年也可設暱稱（站長 12-09）：沒有 originalName 的列走下方分支，清空時回到遮罩名。
      const nickname = optionalLine(input.nickname, 'nickname', ROSTER_NAME_MAX);
      assertNicknameShape(input.nickname, nickname);
      if (nickname && findBannedWord(nickname, gate.bannedWords)) throw bad('BANNED_WORD', { field: 'nickname' });
      const originalNameRaw = roster.get('originalName');
      const originalName = typeof originalNameRaw === 'string' && originalNameRaw ? originalNameRaw : null;
      if (originalName) {
        const nextNick = nickname && nickname !== originalName ? nickname : null;
        rosterPatch.nickname = nextNick;
        rosterPatch.displayName = composeRosterName(nextNick, originalName);
      } else {
        const nextNick = nickname && nickname.length > 0 ? nickname : null;
        rosterPatch.nickname = nextNick;
        // 同一次也補真名時，清空暱稱後的遮字名以新真名為準
        const realName = fillRealName ?? rp.get('realName');
        rosterPatch.displayName = nextNick ?? (typeof realName === 'string' ? (maskedPublicName(realName) || '球員') : '球員');
      }
      fields.push('nickname');
    }

    if (hasPosition || hasPositionText) {
      let position: string | null;
      if (hasPosition) {
        position = input.position == null ? null : requireEnum(input.position, POSITIONS, 'position');
      } else {
        const curPos = roster.get('position');
        position = typeof curPos === 'string' && (POSITIONS as readonly string[]).includes(curPos) ? curPos : null;
      }
      let positionText: string | null = null;
      if (position === 'custom') {
        positionText = requireLine(input.positionText, 'positionText', 1, POSITION_TEXT_MAX);
        if (findBannedWord(positionText, gate.bannedWords)) throw bad('BANNED_WORD', { field: 'positionText' });
      } else if (input.positionText != null) {
        throw bad('UNKNOWN_FIELD', { field: 'positionText' });
      }
      rosterPatch.position = position;
      rosterPatch.positionText = positionText;
      if (hasPosition) fields.push('position');
      if (positionText !== null || hasPositionText) fields.push('positionText');
    }

    if (hasNote) {
      const note = optionalLine(input.note, 'note', 80);
      privPatch.note = note;
      fields.push('note');
    }

    if (hasRealName || hasGuardian) {
      // 只限批量加入的列：本人登錄與代為新增的真名由當事人或代填當下決定，代表事後不得改寫
      const src = rp.get('source');
      if (!(typeof src === 'string' && (BULK_SOURCES as readonly string[]).includes(src))) throw pre('FILL_NOT_ALLOWED');
      const minor = rp.get('isMinor') === true;
      const curReal = rp.get('realName');
      const finalReal = fillRealName ?? (typeof curReal === 'string' && curReal ? curReal : null);
      if (hasGuardian) {
        if (!minor) throw pre('GUARDIAN_NOT_NEEDED');
        if (!finalReal) throw bad('REAL_NAME_REQUIRED', { field: 'realName' });
        privPatch.guardianConsent = true;
        fields.push('guardianConsent');
      }
      if (fillRealName) {
        privPatch.realName = fillRealName;
        // 真名改了而這次沒一起勾同意：之前的監護人同意綁的是舊名字，改回待補
        if (!hasGuardian && rp.get('guardianConsent') === true && fillRealName !== curReal) privPatch.guardianConsent = false;
        // 保護列（未成年或生日不明）：有暱稱就維持暱稱（顧問 §3.1543 R5b），沒有暱稱才用真名遮字；這次同時改暱稱時以暱稱分支的結果為準。
        // 成年列公開名不動（不得把真名寫進公開名單）。
        if (minor && !hasNickname) {
          const nickRaw = roster.get('nickname');
          const hasNick = typeof nickRaw === 'string' && nickRaw.length > 0;
          if (!hasNick) rosterPatch.displayName = maskedPublicName(fillRealName) || '球員';
        }
        fields.push('realName');
      }
    }

    if (Object.keys(rosterPatch).length > 0) tx.update(rosterRef, rosterPatch);
    if (Object.keys(privPatch).length > 0) tx.update(privRef, privPatch);
    if (fields.length > 0) writeAudit(deps, tx, cid, caller, 'updateRosterPlayer', { enId, plId, fields });
  });
  return { ok: true as const };
}

// ── setPaymentStatus（§8.4 支付接點：只主辦可改；站長 11-18「繳費標籤＋標示已繳費開關」，不接金流）──
export const PAYMENT_STATUSES = ['none', 'paid'] as const;
export async function setPaymentStatus(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'enId', 'paymentStatus']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const enId = requireId(input.enId, ENID_RE, 'enId');
  // pending／refunded 保留給未來線上支付模組（伺服器寫），手動只能切 none／paid
  const paymentStatus = requireEnum(input.paymentStatus, PAYMENT_STATUSES, 'paymentStatus');
  await deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    if (!(await isHostOrCo(deps, tx, cid, comp, caller))) throw deny('NOT_HOST');
    if (comp.hidden && !isAdmin(caller)) throw pre('COMPETITION_HIDDEN');
    // 報名費只限俱樂部主辦（顧問 §3.257）：個人主辦賽事沒有繳費，一律拒絕
    if (comp.hostType !== 'club') throw pre('PAYMENT_NOT_ALLOWED');
    const entry = await loadEntry(deps, tx, cid, enId);
    if (entry.data.status !== 'approved' && entry.data.status !== 'pending') throw pre('ENTRY_STATE', { status: entry.data.status });
    tx.update(deps.db.doc(`competitions/${cid}/entryPrivate/${enId}`), { paymentStatus, updatedAt: FieldValue.serverTimestamp() });
    writeAudit(deps, tx, cid, caller, 'setPaymentStatus', { enId, paymentStatus });
  });
  return { cid, enId, paymentStatus };
}

// ── recheckRosterAge（代表重新核對名單年齡；定稿 4.5＋3.3 P8）────────────
// 規則：ageAtBasis 有數字（登錄時固定的年齡）時走 B1（D5(a)），不合格的非批量列一律 needsProxy；
// null 或欄位不存在的列（舊資料、生日不明保護列、skip、代填沒給生日）照現行 B2；
// A. 有固定值、主站帳號存在、ageChangedAt 尚未設定時，用目前生日＋同一基準日不套組別規則算年齡，和固定值不同就標記。
// D4(a)：B2 生日不明解除 ageUnknown 時，同筆 update 一併把算出的年齡寫入 ageAtBasis（原本不是數字時才寫）。
export async function recheckRosterAge(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'enId']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const enId = requireId(input.enId, ENID_RE, 'enId');
  const nowMs = nowMsOf(deps);
  const rosterPrivate = deps.db.collection(`competitions/${cid}/rosterPrivate`);
  // 賽事庫讀取不包 readMainOrUnavailable（失敗不應被誤報成主站不可用）
  const rosterPre = await readQuery(deps, null, rosterPrivate.where('enId', '==', enId).limit(60));
  const uids = rosterPre.docs
    .map(d => d.get('uid'))
    .filter((u): u is string => typeof u === 'string' && u.length > 0);
  const profiles = await readMainOrUnavailable('recheckRosterAge', () =>
    readMainProfilesForBulk(deps, uids));
  let updated = 0;
  let changed = 0;
  const needsProxy: string[] = [];
  await deps.db.runTransaction(async tx => {
    // 交易可能重試：外層累積用的變數先清空
    updated = 0;
    changed = 0;
    needsProxy.length = 0;
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    assertRosterPhase(comp, nowMs);
    const entry = await loadEntry(deps, tx, cid, enId);
    const mgr = await canManageEntry(deps, tx, cid, enId, entry.data, caller.uid);
    if (!mgr.ok) throw deny(mgr.denyReason);
    const status = entry.data.status;
    if (status !== 'pending' && status !== 'approved') throw pre('ENTRY_STATE', { status });
    const dv = await loadDivision(deps, tx, cid, entry.data.dvId);
    const limited = hasAgeLimit(dv.data);
    const ver = dv.data.ageRuleVer ?? 0;
    const basis = ageBasisOf(comp);
    const rp = await readQuery(deps, tx, rosterPrivate.where('enId', '==', enId).limit(60));
    // 生日不明的批量列（ageUnknown，站長 12-09）不論組別有沒有年齡限制都要重算；其餘照舊只處理年齡規則過期的列
    const hasUnknown = rp.docs.some(d => d.get('ageUnknown') === true);
    // 有固定值（不是舊資料、不是生日不明列）的列也要往下走：A 需要比對生日是否被改過
    const hasFixed = rp.docs.some(d => d.get('removedAt') == null && typeof d.get('ageAtBasis') === 'number');
    if (!limited && !hasUnknown && !hasFixed) return;
    for (const d of rp.docs) {
      if (d.get('removedAt') != null) continue;
      const fixed = d.get('ageAtBasis');
      const uid = d.get('uid');
      const profile = typeof uid === 'string' && uid.length > 0 ? profiles.get(uid) : undefined;
      // 每列的 rosterPrivate 只 update 一次：A 與 B 併成同一個 patch
      const patch: Record<string, unknown> = {};

      // A. 生日變動標記（不看有沒有年齡限制）：有固定值、主站帳號存在、ageChangedAt 尚未設定。
      //    用目前生日、同一基準日、不套組別規則算年齡；和固定值不同（含生日被清空或格式不合法）就標記。
      if (typeof fixed === 'number' && profile?.exists && d.get('ageChangedAt') == null) {
        const nowAge = evaluateAge(profile.birthday, basis, {})?.age ?? null;
        if (nowAge !== fixed) {
          patch.ageChangedAt = FieldValue.serverTimestamp();
          changed += 1;
        }
      }

      const unknown = d.get('ageUnknown') === true;
      const stale = limited && ((d.get('ageRuleVer') as number | undefined) ?? 0) < ver;
      if (unknown || stale) {
        if (typeof fixed === 'number') {
          // B1. 有固定值：一律以固定值判斷資格，不讀目前的生日；isMinor、guardianConsent、realName 都不動。
          //     放在「uid 空或主站帳號不存在 → needsProxy」之前，代填有生日的列、主站帳號不存在的列都可用固定值判資格。
          const bulkRow = (BULK_SOURCES as readonly string[]).includes(d.get('source') as string);
          if (ageRuleOk(fixed, dv.data)) {
            patch.ageEligible = true;
            patch.ageRuleVer = ver;
            updated += 1;
          } else if (bulkRow) {
            // 批量加入的列年齡不符只提醒（站長 12-09）：照實寫 ageEligible 並更新版號
            patch.ageEligible = false;
            patch.ageRuleVer = ver;
            updated += 1;
          } else {
            needsProxy.push(d.id);
          }
        } else {
          // B2. 沒有固定值（舊資料、固定值 null 的生日不明保護列、skip、代填沒給生日）：完全照現行邏輯，
          //     只把對 d.ref 的 tx.update 併進 patch；ageUnknown 解除時依 D4(a) 同筆寫入 ageAtBasis。
          if (typeof uid !== 'string' || uid.length === 0) {
            needsProxy.push(d.id);
          } else if (!profile || !profile.exists) {
            needsProxy.push(d.id);
          } else {
            const age = evaluateAge(profile.birthday, basis, dv.data);
            if (unknown) {
              // 生日還沒補：維持保護與 ageUnknown；年齡規則過期時只更新版號
              if (!age) {
                if (stale) { patch.ageRuleVer = ver; updated += 1; }
              } else if (!age.isMinor) {
                // 補了生日確認成年：解除保護（公開名改回本人名字、帶回身分快照；監護人欄清掉）
                const names = selfAdultNames(null, profile.lineDisplayName, profile.displayName);
                tx.update(deps.db.doc(`competitions/${cid}/roster/${d.id}`), {
                  isMinor: false, role: profile.role, displayName: names?.displayName ?? '球員',
                  ...(names ? { originalName: names.originalName, nickname: null, nameSource: names.nameSource } : {})
                });
                patch.isMinor = false;
                patch.guardianConsent = null;
                patch.ageEligible = age.ageEligible;
                patch.ageUnknown = FieldValue.delete();
                patch.ageRuleVer = ver;
                // D4(a)：原本不是數字時，同筆寫入算出的固定年齡；已有數字不會走進來
                patch.ageAtBasis = age.age;
                updated += 1;
              } else {
                patch.ageEligible = age.ageEligible;
                patch.ageUnknown = FieldValue.delete();
                patch.ageRuleVer = ver;
                patch.ageAtBasis = age.age;
                updated += 1;
              }
            } else {
              if (age && age.isMinor && d.get('isMinor') !== true) {
                needsProxy.push(d.id);
              } else {
                const bulkRow = (BULK_SOURCES as readonly string[]).includes(d.get('source') as string);
                if (age && !age.ageEligible && bulkRow) {
                  patch.ageEligible = false;
                  patch.ageRuleVer = ver;
                  updated += 1;
                } else if (!age || !age.ageEligible) {
                  needsProxy.push(d.id);
                } else {
                  patch.ageEligible = true;
                  patch.ageRuleVer = ver;
                  updated += 1;
                }
              }
            }
          }
        }
      }
      if (Object.keys(patch).length > 0) tx.update(d.ref, patch);
    }
    // 只因 hasFixed 進來、結果沒有標記：不寫稽核
    if (!limited && !hasUnknown && changed === 0) return;
    writeAudit(deps, tx, cid, caller, 'recheckRosterAge', { enId, updated, needsProxy: needsProxy.length, ageChanged: changed });
  });
  return { cid, enId, updated, needsProxy };
}

export const ENTRY_ACTIONS = {
  registerEntry, reviewEntry, assignSlot, revertReview, withdrawEntry, joinRoster, addRosterByRep, leaveRoster, confirmRoster, unconfirmRoster, lockRosters, unlockRosters,
  updateRosterNickname, syncRosterName,
  updateRosterPlayer,
  setPaymentStatus,
  removeProxyPlayerData,
  bulkAddRoster,
  recheckRosterAge
} as const;

export async function handleCpEntry(deps: CpDeps, caller: Caller, data: unknown) {
  const input = asRecord(data);
  const action = input.action;
  if (typeof action !== 'string' || !Object.prototype.hasOwnProperty.call(ENTRY_ACTIONS, action)) {
    throw bad('UNKNOWN_ACTION');
  }
  const gate = await launchGate(deps, caller);
  return ENTRY_ACTIONS[action as keyof typeof ENTRY_ACTIONS](deps, caller, gate, input);
}
