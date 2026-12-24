/**
 * 讀主站（(default) 庫）會員資料：只取登錄需要的顯示名、生日與有效隊伍清單，生日算完即丟、不寫進賽事庫。
 *
 * 集中在這一支（顧問 §3.251 F4）：主站會員資料讀取強化（A3-02）第二段預計搬移生日欄位，
 * 搬移時只要改這裡（例如改讀 users/{uid}/profilePrivate/profile），呼叫端不動。
 * 目前來源：users/{uid}.birthday（字串 YYYY/MM/DD）、users/{uid}.displayName、users/{uid}.lineDisplayName、users/{uid}.teamIds／teamId。
 * 隊伍清單（顧問 §3.839 方案 C）：joinRoster 的成員判斷改看這裡，取代從沒有程式寫入的 cpClubs/{teamId}/members 鏡像。
 * 隊伍雙鍵（顧問 §3.846）：舊俱樂部的 teams 文件 id 與文件內 id 欄位（自訂 id）可能不同；報隊存文件 id、users.teamIds 存自訂 id，
 * 兩把鍵都由 readMainTeamKeys 換算（主站同一套退路見 R-ID-004、firebase-service.js fetchTeamIfMissing）。
 */
import { logger } from 'firebase-functions/v2';
import { TEAM_ID_RE, readDoc, type CpDeps } from './context.js';
import { CpError, unavailable } from './errors.js';
import { parseJersey } from './jersey.js';

/** 名單身分快照白名單（與 FC-B src/data/user-roles.ts KNOWN_ROLES 相同）。 */
export const ROSTER_ROLES = ['user', 'coach', 'captain', 'team_leader', 'venue_owner', 'admin', 'super_admin'] as const;
export type RosterRole = typeof ROSTER_ROLES[number];
/** 照活動名單算法：白名單外一律 user；admin／super_admin 開隱身（stealth === true）顯示為 user。 */
export function rosterRoleOf(role: unknown, stealth: unknown): RosterRole {
  const r = typeof role === 'string' && (ROSTER_ROLES as readonly string[]).includes(role) ? (role as RosterRole) : 'user';
  if ((r === 'admin' || r === 'super_admin') && stealth === true) return 'user';
  return r;
}

export interface MainProfileForAge {
  birthday: unknown;
  displayName: string | null;
  /** 登入函式寫的 LINE 暱稱（users/{uid}.lineDisplayName）；前端寫不到。沒有此欄回 null。 */
  lineDisplayName: string | null;
  /** 主站有效隊伍清單（規則 E，見 teamIdsOfMainUser）；users 不存在時為 [] */
  teamIds: string[];
  /** 名單身分快照用（已套白名單與隱身）；users 不存在時為 'user'。 */
  role: RosterRole;
  /** users 文件的 uid 欄位；非空字串才回，否則 null（俱樂部 memberMatchData 查找鍵）。 */
  uidField: string | null;
}

/**
 * 主站 users 文件的有效隊伍清單（規則 E，顧問 11-06 §1.13；與主站 firestore.rules userTeamKeysOf、
 * functions getUserTeamIds 同一規則）：teamIds 是非空陣列就只認 teamIds；否則 teamId 是非空字串就認 [teamId]；
 * 否則 []。元素只認字串。不取聯集：teamIds 非空時舊 teamId 不能掩護已被移出 teamIds 的隊伍。
 */
export function teamIdsOfMainUser(teamIds: unknown, teamId: unknown): string[] {
  if (Array.isArray(teamIds) && teamIds.length > 0) {
    return teamIds.filter((t): t is string => typeof t === 'string' && t.length > 0);
  }
  if (typeof teamId === 'string' && teamId.length > 0) return [teamId];
  return [];
}

export async function readMainProfileForAge(deps: CpDeps, uid: string): Promise<MainProfileForAge> {
  const user = await readDoc(deps, null, deps.mainDb.doc(`users/${uid}`));
  if (!user.exists) return { birthday: null, displayName: null, lineDisplayName: null, teamIds: [], role: 'user', uidField: null };
  const displayName = user.get('displayName');
  const lineDisplayName = user.get('lineDisplayName');
  const uidFieldRaw = user.get('uid');
  const uidField = typeof uidFieldRaw === 'string' && uidFieldRaw.length > 0 ? uidFieldRaw : null;
  return {
    birthday: user.get('birthday') ?? null,
    displayName: typeof displayName === 'string' ? displayName : null,
    lineDisplayName: typeof lineDisplayName === 'string' ? lineDisplayName : null,
    teamIds: teamIdsOfMainUser(user.get('teamIds'), user.get('teamId')),
    role: rosterRoleOf(user.get('role'), user.get('stealth')),
    uidField
  };
}

/** 觀眾直播分享用：帳號能不能用＋暱稱原料。不讀 realName。 */
export interface MainMemberForFan {
  exists: boolean;
  restricted: boolean;
  /** 刪除帳號執行中 */
  deleting: boolean;
  lineDisplayName: unknown;
  displayName: unknown;
}

export async function readMainMemberForFan(deps: CpDeps, uid: string): Promise<MainMemberForFan> {
  const user = await readDoc(deps, null, deps.mainDb.doc(`users/${uid}`));
  if (!user.exists) return { exists: false, restricted: false, deleting: false, lineDisplayName: null, displayName: null };
  return {
    exists: true,
    restricted: user.get('isRestricted') === true || user.get('restricted') === true,
    deleting: user.get('accountDeletionExecuting') === true,
    lineDisplayName: user.get('lineDisplayName') ?? null,
    displayName: user.get('displayName') ?? null
  };
}

/** 一鍵報名預讀：每人只取登錄需要的欄位（不讀 realName）。 */
export interface MainProfileForBulk {
  exists: boolean;
  birthday: unknown;
  displayName: string | null;
  lineDisplayName: string | null;
  teamIds: string[];
  role: RosterRole;
  restricted: boolean;
  /** users 文件的 uid 欄位；非空字串才回，否則 null（俱樂部 memberMatchData 查找鍵）。 */
  uidField: string | null;
}

/**
 * 一鍵報名用：一次讀多個主站 users（getAll；空清單不呼叫 getAll）。
 * 每個人的欄位寫法與 readMainProfileForAge 相同；另外多取 restricted（isRestricted 或舊欄位 restricted 為 true）。
 * 只讀顯示名、LINE 暱稱、生日、有效隊伍清單、角色、停權旗標，不讀 realName。
 */
export async function readMainProfilesForBulk(
  deps: CpDeps, uids: readonly string[]
): Promise<Map<string, MainProfileForBulk>> {
  const out = new Map<string, MainProfileForBulk>();
  if (uids.length === 0) return out;
  const snaps = await deps.mainDb.getAll(...uids.map(u => deps.mainDb.doc(`users/${u}`)));
  deps.meter?.add(snaps.length);
  for (const snap of snaps) {
    const uid = snap.id;
    if (!snap.exists) {
      out.set(uid, {
        exists: false, birthday: null, displayName: null, lineDisplayName: null,
        teamIds: [], role: 'user', restricted: false, uidField: null
      });
      continue;
    }
    const displayName = snap.get('displayName');
    const lineDisplayName = snap.get('lineDisplayName');
    const uidFieldRaw = snap.get('uid');
    const uidField = typeof uidFieldRaw === 'string' && uidFieldRaw.length > 0 ? uidFieldRaw : null;
    out.set(uid, {
      exists: true,
      birthday: snap.get('birthday') ?? null,
      displayName: typeof displayName === 'string' ? displayName : null,
      lineDisplayName: typeof lineDisplayName === 'string' ? lineDisplayName : null,
      teamIds: teamIdsOfMainUser(snap.get('teamIds'), snap.get('teamId')),
      role: rosterRoleOf(snap.get('role'), snap.get('stealth')),
      restricted: snap.get('isRestricted') === true || snap.get('restricted') === true,
      uidField
    });
  }
  return out;
}

/**
 * 主站俱樂部的成員比對鍵（顧問 §3.846）：一定有文件 id；文件內 id 欄位是合法隊伍 id（TEAM_ID_RE）且不等於文件 id 時，加為第二把鍵。
 * id 欄位缺漏、不是字串、形狀錯或等於文件 id：只用文件 id 一把（與 §3.846 前行為相同）。
 * id 欄位只有 canManageAnyTeam（超管／team.manage_all）或 Admin SDK 能設成不等於文件 id（主站 firestore.rules teams：
 * 一般建立要 id == 文件 id，一般更新不得改 id），所以第二把鍵不是一般會員可偽造的。
 */
export function mainTeamKeysOf(docId: string, idField: unknown): string[] {
  if (typeof idField === 'string' && idField !== docId && TEAM_ID_RE.test(idField)) return [docId, idField];
  return [docId];
}

/**
 * 讀主站 teams/{teamId} 換算成員比對鍵（交易外讀；呼叫端不直接碰 teams）。
 * teamId 形狀不合 TEAM_ID_RE 時不讀、回 []（呼叫端本來就不會把它當成員）；teams 文件不存在時只回 [teamId]。
 */
export async function readMainTeamKeys(deps: CpDeps, teamId: string): Promise<string[]> {
  if (!TEAM_ID_RE.test(teamId)) return [];
  const team = await readDoc(deps, null, deps.mainDb.doc(`teams/${teamId}`));
  return mainTeamKeysOf(teamId, team.exists ? team.get('id') : undefined);
}

// ── 俱樂部小組（第二段，計畫書 v2-1／v3-1）──────────────────────────────
/** 小組代號：sg01～sg20（與主站 firestore.rules teams/{teamId}/subgroups/{sgId} 相同）。 */
export const SUBGROUP_ID_RE = /^sg(0[1-9]|1[0-9]|20)$/;
/** 小組名稱上限（主站 Rules：trim 後非空、≤20）。 */
export const SUBGROUP_NAME_MAX = 20;
/** 小組成員上限（主站 Rules ≤200）。超過視為資料壞掉、fail-closed。 */
export const SUBGROUP_MEMBERS_MAX = 200;

/**
 * 交易外讀主站一律經過這裡（顧問硬條件 2；joinRoster 的報隊預讀也共用同一個約定錯誤碼）：任何例外都轉成 unavailable／MAIN_DB_UNAVAILABLE，
 * 呼叫端在交易開始前就停下，不寫任何東西。log 只記動作名與錯誤類型，不記 uid 與輸入。
 */
export async function readMainOrUnavailable<T>(action: string, p: () => Promise<T>): Promise<T> {
  try {
    return await p();
  } catch (e) {
    if (e instanceof CpError) throw e;
    logger.warn('cpEntry main db read failed', { action, error: (e as Error)?.name ?? 'Error', code: (e as { code?: unknown })?.code ?? null });
    throw unavailable('MAIN_DB_UNAVAILABLE');
  }
}

/** 小組文件現況（純函式）：gone＝不存在、世代不同或形狀壞掉；ok 時帶名稱與成員。 */
export type SubgroupState = { ok: false } | { ok: true; name: string; memberUids: string[] };
export function subgroupStateOf(data: Record<string, unknown> | null | undefined, wantGen: number): SubgroupState {
  if (!data) return { ok: false };
  const gen = data.gen as { toMillis?: () => number } | null | undefined;
  // gen 存伺服器時間戳（第一段定案）；不是 Timestamp 就當壞資料
  if (!gen || typeof gen.toMillis !== 'function' || gen.toMillis() !== wantGen) return { ok: false };
  const name = typeof data.name === 'string' ? data.name.trim() : '';
  if (!name || [...name].length > SUBGROUP_NAME_MAX) return { ok: false };
  const raw = data.memberUids;
  if (!Array.isArray(raw) || raw.length > SUBGROUP_MEMBERS_MAX) return { ok: false };
  return { ok: true, name, memberUids: raw.filter((u): u is string => typeof u === 'string' && u.length > 0) };
}

/** 主站 teams 文件上的幹部欄位（第一段「本隊成員」也算這些人）：captain／creator／owner／leaderUid／leaderUids／coachUids。 */
export function isMainTeamStaffUid(teamData: Record<string, unknown> | null | undefined, uid: string): boolean {
  if (!teamData || !uid) return false;
  for (const f of ['captainUid', 'creatorUid', 'ownerUid', 'leaderUid']) {
    if (teamData[f] === uid) return true;
  }
  for (const f of ['leaderUids', 'coachUids']) {
    const list = teamData[f];
    if (Array.isArray(list) && list.includes(uid)) return true;
  }
  return false;
}

/** 主站 teams 文件的教練清單是否含本人（教練報名的即時核對）。 */
export function isMainTeamCoachUid(teamData: Record<string, unknown> | null | undefined, uid: string): boolean {
  const list = teamData?.coachUids;
  return !!uid && Array.isArray(list) && list.includes(uid);
}

/**
 * 小組隊的「本隊成員」（即時，純函式）：主站 users 有效隊伍清單（規則 E）含本隊任一把鍵（文件 id 或自訂 id），
 * 或本人在主站 teams 文件的幹部欄位上。teamData 為 null（teams 不存在）時只認文件 id。
 */
export function isLiveClubMember(mainTeamIds: string[], teamId: string, teamData: Record<string, unknown> | null, uid: string): boolean {
  if (!TEAM_ID_RE.test(teamId)) return false;
  const keys = mainTeamKeysOf(teamId, teamData ? teamData.id : undefined);
  return keys.some(k => mainTeamIds.includes(k)) || isMainTeamStaffUid(teamData, uid);
}

/** 讀主站小組文件（交易外，1 讀）。 */
export async function readMainSubgroup(deps: CpDeps, teamId: string, sgId: string): Promise<Record<string, unknown> | null> {
  const snap = await readDoc(deps, null, deps.mainDb.doc(`teams/${teamId}/subgroups/${sgId}`));
  return snap.exists ? (snap.data() as Record<string, unknown>) : null;
}

/** 讀主站 teams 文件（交易外，1 讀）。不存在回 null。 */
export async function readMainTeam(deps: CpDeps, teamId: string): Promise<Record<string, unknown> | null> {
  const snap = await readDoc(deps, null, deps.mainDb.doc(`teams/${teamId}`));
  return snap.exists ? (snap.data() as Record<string, unknown>) : null;
}

/** 俱樂部背號查找：鍵順序與兩站寫入相同（users.uid 欄位 → users 文件 id）；只讀 teams 文件的 memberMatchData。 */
export function clubJerseyOf(teamData: Record<string, unknown> | null, uidField: string | null, docId: string): number | null {
  const map = teamData?.memberMatchData;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return null;
  const keys = [uidField, docId].filter((k, i, a): k is string => typeof k === 'string' && k.length > 0 && a.indexOf(k) === i);
  for (const k of keys) {
    const rec = (map as Record<string, unknown>)[k];
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
    // 與兩站讀取一致：jerseyNumber → jerseyNo → shirtNumber → number，第一個非空文字
    for (const f of ['jerseyNumber', 'jerseyNo', 'shirtNumber', 'number']) {
      const v = (rec as Record<string, unknown>)[f];
      if (v == null || String(v).trim() === '') continue;
      return parseJersey(v);
    }
    return null;
  }
  return null;
}
