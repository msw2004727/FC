/**
 * cpParticipant 第 2 步動作：reportCompetition（§5.4 檢舉）；第 4 步 acceptInvite（接受邀請記分員，§5.5）。
 * resyncMyClubs（G4 鏡像後）尚未實作；requestMyDataRemoval 在 removal-actions.ts，不過內部期閘門。
 * 下架（hidden）與處理檢舉在 cpHost 的 moderate／reviewReport（moderate.ts，只認 claims role；顧問 11-20 同意放賽事 codebase，搬回主 codebase cpAdminOps 列待辦）。
 */
import { createHash } from 'node:crypto';
import type { DocumentReference, DocumentSnapshot, Transaction } from 'firebase-admin/firestore';
import { CpError, bad, notFound, pre } from './errors.js';
import {
  CID_RE,
  FieldValue,
  IVID_RE,
  Timestamp,
  actorHash,
  assertCompVisible,
  clubRepUids,
  isAdmin,
  isHostOrCo,
  launchGate,
  loadComp,
  readDoc,
  requireId,
  writeAudit,
  type Caller,
  type CompDoc,
  type CpDeps,
  type GateResult
} from './context.js';
import { prepareMine } from './mine.js';
import {
  COHOST_MAX,
  INVITE_CODE_RE,
  canonScore,
  coHostCountOf,
  decideCoHostAccept,
  inviteCodeMatches,
  memberNoForNewStaff,
  mergeInviteAssignment,
  staffDisplayName,
  stringList
} from './staff-host.js';
import { optionalText } from './text.js';
import { asRecord, onlyKeys, requireEnum } from './validate.js';
import { requestMyDataRemoval } from './removal-actions.js';
import {
  FAN_F_RE, FAN_MTID_RE, fanItemsOf, fanListRef, fanMatchRef, fanOwnerRef, sameMatch, shareFanLive, withdrawFanLive
} from './fan-live.js';

export const REPORT_REASONS = ['impersonation', 'fake', 'inappropriate', 'privacy', 'other'] as const;
/** 每人每賽事每 24 小時 1 次 */
export const REPORT_WINDOW_MS = 24 * 3600 * 1000;
/** 同一賽事 LINE 推播冷卻：6 小時內第二筆以後的檢舉只發站內信（LINE OA 輕用量 200 則／月，每位收件者各算一則） */
export const REPORT_LINE_COOLDOWN_MS = 6 * 3600 * 1000;
/** 全站每日最多推幾則檢舉 LINE、每位檢舉者每日跨賽事最多觸發幾則（顧問 §3.254 B2；台北日期） */
export const REPORT_LINE_DAILY_MAX = 5;
export const REPORT_LINE_PER_REPORTER_DAILY_MAX = 2;
const taipeiDay = (ms: number) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);

/**
 * 檢舉通知（賽事檢舉與觀眾直播檢舉共用）。先在交易內讀完節流計數，回傳寫入函式，呼叫端讀完其他文件後再呼叫。
 * 通知（站長 11-18：管理員與總管收官方 LINE 推播＋站內信）。賽事 codebase 只寫外送匣 cpOutbox，
 * 由主 codebase 的 cpOutboxRelay 走既有站內信投遞與 LINE 推播佇列（T-062 授權強化後的路徑）實際發送（G5／主站 Functions 交界，另送裁）。
 * 去重與上限（同一交易內判斷）：同一檢舉者同賽事 24 小時 1 次（上方）；同一賽事 6 小時內只推一次 LINE；
 * 全站每日 ≤ REPORT_LINE_DAILY_MAX、每位檢舉者每日跨賽事 ≤ REPORT_LINE_PER_REPORTER_DAILY_MAX；超過只發站內信。
 * 冷卻與計數放 cpLineThrottle（與外送匣 cpOutbox 分開；relay 只處理 cpOutbox 裡有 kind 的文件）。
 */
async function prepareReportNotice(
  deps: CpDeps, tx: Transaction, caller: Caller,
  args: { cid: string; rid: string; reason: string; compName: string; nowMs: number }
): Promise<() => void> {
  const { cid, rid, reason, nowMs } = args;
  const day = taipeiDay(nowMs);
  const compRef = deps.db.doc(`cpLineThrottle/c_${cid}`);
  const globalRef = deps.db.doc('cpLineThrottle/global');
  const userRef = deps.db.doc(`cpLineThrottle/u_${actorHash('line', caller.uid)}`);
  const [compSnap, globalSnap, userSnap] = [
    await readDoc(deps, tx, compRef), await readDoc(deps, tx, globalRef), await readDoc(deps, tx, userRef)
  ];
  const lastLine = compSnap.exists ? compSnap.get('lastLineAt') : null;
  const compOk = !(lastLine && typeof lastLine.toMillis === 'function' && nowMs - lastLine.toMillis() < REPORT_LINE_COOLDOWN_MS);
  const countOf = (snap: typeof globalSnap) => (snap.exists && snap.get('day') === day ? Number(snap.get('count')) || 0 : 0);
  const globalCount = countOf(globalSnap);
  const userCount = countOf(userSnap);
  const lineOk = compOk && globalCount < REPORT_LINE_DAILY_MAX && userCount < REPORT_LINE_PER_REPORTER_DAILY_MAX;
  return () => {
    if (lineOk) {
      tx.set(compRef, { lastLineAt: FieldValue.serverTimestamp() });
      tx.set(globalRef, { day, count: globalCount + 1 });
      tx.set(userRef, { day, count: userCount + 1 });
    }
    tx.create(deps.db.collection('cpOutbox').doc(), {
      kind: 'cpReportFiled', audienceRoles: ['admin', 'super_admin'],
      channels: lineOk ? ['inbox', 'line'] : ['inbox'],
      // compName 截 60 字、relay 當純文字使用（不得當 HTML）
      cid, reportId: rid, reason, compName: [...args.compName].slice(0, 60).join(''),
      status: 'pending', createdAt: FieldValue.serverTimestamp()
    });
  };
}

export async function reportCompetition(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'reason', 'detail']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const reason = requireEnum(input.reason, REPORT_REASONS, 'reason');
  const detail = optionalText(input.detail, 'detail', 300);
  if (reason === 'other' && !detail) throw bad('FIELD_REQUIRED', { field: 'detail' });
  const nowMs = deps.now().getTime();
  // 檢舉文件 id 用雜湊：每人每賽事一份（只有管理員可讀；不在 id 露 uid）
  const rid = `rp_${actorHash(cid, caller.uid)}`;

  await deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    // 下架或刪除中不收檢舉；回與不存在相同的錯誤碼，不另外透露狀態
    if (comp.hidden === true || comp.deletingAt) throw notFound('COMPETITION_NOT_FOUND');
    // 草稿只有主辦看得到，不接受檢舉（避免以檢舉探測草稿 id）
    if (comp.status === 'draft' && !(await isHostOrCo(deps, tx, cid, comp, caller))) throw new CpError('not-found', 'COMPETITION_NOT_FOUND');
    const ref = deps.db.doc(`competitions/${cid}/reports/${rid}`);
    const prev = await readDoc(deps, tx, ref);
    const last = prev.exists ? prev.get('lastAt') : null;
    if (last && typeof last.toMillis === 'function' && nowMs - last.toMillis() < REPORT_WINDOW_MS) {
      throw new CpError('resource-exhausted', 'REPORT_RATE_LIMITED');
    }
    const queueNotice = await prepareReportNotice(deps, tx, caller, { cid, rid, reason, compName: comp.name, nowMs });
    queueNotice();
    tx.set(ref, {
      reporterUid: caller.uid, // 只有管理員可讀（Rules reports: isAdmin）；處理檢舉需要回查
      reason, detail, count: FieldValue.increment(1),
      lastAt: FieldValue.serverTimestamp(),
      // 不覆寫管理員已處理的狀態（Flash 交叉審 P2）；已處理過又被檢舉時標 reopened 讓管理員看到
      ...(prev.exists
        ? (prev.get('status') !== 'open' ? { reopened: true } : {})
        : { status: 'open', firstAt: FieldValue.serverTimestamp() })
    }, { merge: true });
    if (prev.exists && prev.get('status') !== 'open') {
      tx.delete(deps.db.doc(`cpReportPurge/${cid}_${rid}`));
    }
  });
  return { cid, reported: true };
}

/**
 * 檢舉一筆觀眾直播。沿用賽事檢舉的文件欄位、通知節流、後台清單與到期清除；另記 kind、場次、代號、影片代號與當時暱稱。
 * 檢舉文件不寫被檢舉人的帳號。同一人對同一筆 24 小時 1 次，不能檢舉自己。停用或主辦關閉分享時仍可檢舉。
 */
export async function reportFanLive(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'mtId', 'f', 'reason', 'detail']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const mtId = requireId(input.mtId, FAN_MTID_RE, 'mtId');
  const f = requireId(input.f, FAN_F_RE, 'f');
  const reason = requireEnum(input.reason, REPORT_REASONS, 'reason');
  const detail = optionalText(input.detail, 'detail', 300);
  if (reason === 'other' && !detail) throw bad('FIELD_REQUIRED', { field: 'detail' });
  const nowMs = deps.now().getTime();
  const rid = `rp_${actorHash(cid, `${caller.uid}:fan:${mtId}:${f}`)}`;
  const matchRef = fanMatchRef(deps, cid, mtId);

  await deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    if (comp.status === 'draft' || comp.hidden === true || comp.deletingAt) throw notFound('COMPETITION_NOT_FOUND');
    const match = await readDoc(deps, tx, matchRef);
    if (!match.exists) throw notFound('MATCH_NOT_FOUND');
    const item = fanItemsOf(await readDoc(deps, tx, fanListRef(matchRef)), match).find(x => x.f === f);
    if (!item) throw notFound('FAN_LIVE_NOT_FOUND');
    const own = await readDoc(deps, tx, fanOwnerRef(matchRef, caller.uid));
    if (sameMatch(own, match) && own.get('lf') === f) throw pre('FAN_LIVE_SELF_REPORT');
    const ref = deps.db.doc(`competitions/${cid}/reports/${rid}`);
    const prev = await readDoc(deps, tx, ref);
    const last = prev.exists ? prev.get('lastAt') : null;
    if (last && typeof last.toMillis === 'function' && nowMs - last.toMillis() < REPORT_WINDOW_MS) {
      throw new CpError('resource-exhausted', 'REPORT_RATE_LIMITED');
    }
    const queueNotice = await prepareReportNotice(deps, tx, caller, { cid, rid, reason, compName: comp.name, nowMs });
    queueNotice();
    tx.set(ref, {
      reporterUid: caller.uid,
      reason, detail, count: FieldValue.increment(1),
      lastAt: FieldValue.serverTimestamp(),
      kind: 'fanLive', mtId, f, vid: item.id, nick: item.n,
      ...(prev.exists
        ? (prev.get('status') !== 'open' ? { reopened: true } : {})
        : { status: 'open', firstAt: FieldValue.serverTimestamp() })
    }, { merge: true });
    if (prev.exists && prev.get('status') !== 'open') {
      tx.delete(deps.db.doc(`cpReportPurge/${cid}_${rid}`));
    }
  });
  return { cid, mtId, f, reported: true };
}

/**
 * 接受邀請記分員（§5.5）。必須登入（runCallable 已擋）。
 * 交易內讀全部在寫之前：賽事 → 狀態檢查 → 邀請（代碼常數時間比對）→ 細分狀態 → 自己的 staff → 主庫顯示名 → cpMine。
 * 接受者不適用主辦寬限，也不適用管理員例外：已結束（endedAt 有值）一律 COMPETITION_ENDED；下架一律 COMPETITION_HIDDEN。
 * 邀請不存在與代碼不符回同一個 INVITE_INVALID，避免探測；代碼相符後才細分 INVITE_REVOKED／INVITE_USED／INVITE_EXPIRED。
 * 讀取：閘門 ≤2＋賽事 1＋邀請 1＋staff 1＋users 1＋cpMine 1 ＝ ≤7。
 * 主庫 users 在另一個資料庫，不能放進本庫交易，改在交易回呼裡直接讀（只取 displayName）。
 * 共同主辦邀請（roles 恰為 ['coHost']）在代碼與到期檢查後改走 acceptCoHost；俱樂部賽事多讀 1 次代表名單（≤8）。
 */
export async function acceptInvite(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid', 'ivId', 'code']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const ivId = requireId(input.ivId, IVID_RE, 'ivId');
  const code = requireId(input.code, INVITE_CODE_RE, 'code');
  const uid = caller.uid;

  return deps.db.runTransaction(async tx => {
    const comp = await loadComp(deps, tx, cid);
    assertCompVisible(comp, gate);
    if (comp.hidden) throw pre('COMPETITION_HIDDEN');
    if (comp.deletingAt) throw pre('COMPETITION_DELETING');
    if (comp.status === 'cancelled') throw pre('COMPETITION_CLOSED');
    if (comp.endedAt != null) throw pre('COMPETITION_ENDED');

    const ivRef = deps.db.doc(`competitions/${cid}/invites/${ivId}`);
    const iv = await readDoc(deps, tx, ivRef);
    if (!iv.exists || !inviteCodeMatches(code, iv.get('codeHash'))) throw notFound('INVITE_INVALID');
    const status = iv.get('status');
    if (status === 'revoked') throw pre('INVITE_REVOKED');
    if (status === 'used') throw pre('INVITE_USED');
    if (status !== 'open') throw notFound('INVITE_INVALID');
    const ivExp = iv.get('expiresAt');
    const ivExpMs = ivExp && typeof ivExp.toMillis === 'function' ? (ivExp.toMillis() as number) : null;
    if (ivExpMs == null || deps.now().getTime() >= ivExpMs) throw pre('INVITE_EXPIRED');
    const rolesRaw = stringList(iv, 'roles');
    if (rolesRaw.includes('coHost')) {
      if (rolesRaw.length !== 1) throw notFound('INVITE_INVALID');
      return acceptCoHost(deps, tx, caller, gate, cid, comp, ivRef, iv, uid);
    }
    const inviteRoles = canonScore(rolesRaw);
    if (inviteRoles.length === 0) throw notFound('INVITE_INVALID');
    const inviteMatches = stringList(iv, 'matchIds');

    const staffRef = deps.db.doc(`competitions/${cid}/staff/${uid}`);
    const staffSnap = await readDoc(deps, tx, staffRef);
    const prevExp = staffSnap.exists ? staffSnap.get('expiresAt') : null;
    const merged = mergeInviteAssignment({
      existing: {
        roles: stringList(staffSnap, 'roles'),
        matchIds: stringList(staffSnap, 'matchIds'),
        expiresAtMs: prevExp && typeof prevExp.toMillis === 'function' ? (prevExp.toMillis() as number) : null
      },
      invite: { roles: inviteRoles, matchIds: inviteMatches, expiresAtMs: ivExpMs },
      nowMs: deps.now().getTime()
    });
    const profile = await readDoc(deps, null, deps.mainDb.doc(`users/${uid}`));
    const displayName = staffDisplayName(profile.exists ? profile.get('displayName') : null, gate.bannedWords);
    const writeMine = await prepareMine(deps, tx, uid, cid, comp, { scoreRoles: merged.scoreRoles });

    const now = FieldValue.serverTimestamp();
    const assigned = {
      roles: merged.roles,
      matchIds: merged.matchIds,
      expiresAt: merged.expiresAtMs == null ? null : Timestamp.fromMillis(merged.expiresAtMs),
      displayName,
      updatedAt: now
    };
    let memberNo: number | null;
    if (staffSnap.exists) {
      const raw = staffSnap.get('memberNo');
      memberNo = typeof raw === 'number' ? raw : null;
      tx.set(staffRef, assigned, { merge: true });
    } else {
      memberNo = memberNoForNewStaff(comp.staffSeq);
      tx.set(staffRef, { ...assigned, memberNo, createdAt: now }, { merge: true });
      tx.update(deps.db.doc(`competitions/${cid}`), { staffSeq: memberNo });
    }
    tx.update(ivRef, { status: 'used', usedAt: now, usedMemberNo: memberNo, updatedAt: now });
    writeMine();
    writeAudit(deps, tx, cid, caller, 'acceptInvite', { target: actorHash(cid, uid), ivId, roles: inviteRoles });
    return { cid, roles: merged.roles, matchCount: merged.matchIds.length };
  });
}

/**
 * 共同主辦邀請接受（同一交易 tx 內）。讀取全部在寫入之前：
 * 1) isAdmin → ALREADY_HOST；2) 自己的 staff 1 讀 → decideCoHostAccept；3) 俱樂部 repUids 1 讀 → ALREADY_HOST／INVITE_ISSUER_GONE；
 * 4) 計數 >= COHOST_MAX → COHOST_LIMIT；5) users 顯示名（沿用原路徑）；6) cpMine。
 * 寫入：staff merge（已有文件不碰 matchIds／expiresAt／memberNo）；賽事文件**只一次** update 帶 coHostCount（新建 staff 同帶 staffSeq）。
 */
async function acceptCoHost(
  deps: CpDeps, tx: Transaction, caller: Caller, gate: GateResult,
  cid: string, comp: CompDoc, ivRef: DocumentReference, iv: DocumentSnapshot, uid: string
): Promise<{ cid: string; roles: string[]; matchCount: number }> {
  // 1. 管理員已是主辦
  if (isAdmin(caller)) throw pre('ALREADY_HOST');
  // 2. 讀自己的 staff（1 讀）→ 已是 host／coHost 拒絕
  const staffRef = deps.db.doc(`competitions/${cid}/staff/${uid}`);
  const staffSnap = await readDoc(deps, tx, staffRef);
  const existing = stringList(staffSnap, 'roles');
  const decision = decideCoHostAccept(existing);
  if (!decision.ok) throw pre(decision.reason);
  // 3. 俱樂部賽事：目前代表 → ALREADY_HOST；舊代表發的邀請 → INVITE_ISSUER_GONE（換代表後失效）
  if (comp.hostType === 'club') {
    const teamId = typeof comp.hostTeamId === 'string' ? comp.hostTeamId : '';
    const repUids = await clubRepUids(deps, tx, teamId);
    if (repUids.includes(caller.uid)) throw pre('ALREADY_HOST');
    const issuer = iv.get('issuer');
    // 個人主辦已改成俱樂部主辦，W5 已撤銷；此為第二道防線（0 讀），也涵蓋手動修資料後的殘留。
    if (issuer === 'host') throw pre('INVITE_ISSUER_GONE');
    const createdBy = iv.get('createdBy');
    if (issuer === 'clubRep' && !repUids.some(u => actorHash(cid, u) === createdBy)) {
      throw pre('INVITE_ISSUER_GONE');
    }
  }
  // 4. 上限
  if (coHostCountOf(comp.coHostCount) >= COHOST_MAX) {
    throw new CpError('resource-exhausted', 'COHOST_LIMIT', { max: COHOST_MAX });
  }
  // 5. 主庫顯示名（沿用原路徑）
  const profile = await readDoc(deps, null, deps.mainDb.doc(`users/${uid}`));
  const displayName = staffDisplayName(profile.exists ? profile.get('displayName') : null, gate.bannedWords);
  // 6. cpMine（讀在寫之前）
  // 記分角色以 staff 為準帶入，避免 cpMine 缺漏時把既有 scorer／referee 抹掉
  const writeMine = await prepareMine(deps, tx, uid, cid, comp, { coHost: true, scoreRoles: canonScore(existing) });

  // 寫入
  const now = FieldValue.serverTimestamp();
  const newCount = coHostCountOf(comp.coHostCount) + 1;
  let memberNo: number | null;
  if (staffSnap.exists) {
    const raw = staffSnap.get('memberNo');
    memberNo = typeof raw === 'number' ? raw : null;
    // 已有文件不碰 matchIds／expiresAt／memberNo
    tx.set(staffRef, { roles: decision.roles, displayName, updatedAt: now }, { merge: true });
    tx.update(deps.db.doc(`competitions/${cid}`), { coHostCount: newCount });
  } else {
    memberNo = memberNoForNewStaff(comp.staffSeq);
    tx.set(staffRef, {
      roles: decision.roles,
      displayName,
      matchIds: [],
      expiresAt: null,
      memberNo,
      createdAt: now,
      updatedAt: now
    }, { merge: true });
    // 賽事文件只一次 update：coHostCount＋staffSeq
    tx.update(deps.db.doc(`competitions/${cid}`), { coHostCount: newCount, staffSeq: memberNo });
  }
  tx.update(ivRef, { status: 'used', usedAt: now, usedMemberNo: memberNo, updatedAt: now });
  writeMine();
  writeAudit(deps, tx, cid, caller, 'acceptInvite', {
    target: actorHash(cid, uid),
    ivId: iv.id,
    roles: ['coHost']
  });
  const prevMatchIds = stringList(staffSnap, 'matchIds');
  return { cid, roles: decision.roles, matchCount: prevMatchIds.length };
}

/** 瀏覽標記保留時間（TTL 欄位 expireAt；TTL 政策另送 GATED）。只需撐過台北同一天，多留一天緩衝。 */
export const VIEW_MARK_TTL_MS = 2 * 86_400_000;

/** 標記文件 id：sha256(view:cid:uid:台北日期) 前 40 碼。不存 uid、cid 原文。 */
export function viewMarkId(cid: string, uid: string, nowMs: number): string {
  return createHash('sha256').update(`view:${cid}:${uid}:${taipeiDay(nowMs)}`).digest('hex').slice(0, 40);
}

/**
 * 賽事瀏覽次數（站長 12-11：比照活動 incrementEventViewCount）。必須登入（callerOf 已擋）。
 * 同一人、同一賽事、台北同一天只算一次：標記 cpViewMarks/{viewMarkId}。
 * 讀取：閘門 ≤2＋賽事 1＋標記 1；當天第一次再寫 2（標記 create＋competitions.viewCount increment，同一個 batch）。
 * 草稿、下架、刪除中一律回 COMPETITION_NOT_FOUND，與不存在的賽事相同（同 reportCompetition，避免探測）；前端失敗安靜略過。
 * 標記用 create：同一天兩個請求同時到，只有一個 commit 成功，另一個 ALREADY_EXISTS 視為不計。
 * competitions 寫入會觸發 cpClubMarkComp；viewCount 不在 COMP_FIELDS，0 讀即返回。
 */
export async function recordView(deps: CpDeps, caller: Caller, gate: GateResult, input: Record<string, unknown>) {
  onlyKeys(input, ['action', 'cid']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const nowMs = deps.now().getTime();
  const comp = await loadComp(deps, null, cid);
  assertCompVisible(comp, gate);
  if (comp.hidden === true || comp.deletingAt || comp.status === 'draft') throw notFound('COMPETITION_NOT_FOUND');
  const markRef = deps.db.doc(`cpViewMarks/${viewMarkId(cid, caller.uid, nowMs)}`);
  if ((await readDoc(deps, null, markRef)).exists) return { cid, counted: false };
  const batch = deps.db.batch();
  batch.create(markRef, { expireAt: Timestamp.fromMillis(nowMs + VIEW_MARK_TTL_MS) });
  batch.update(deps.db.doc(`competitions/${cid}`), { viewCount: FieldValue.increment(1) });
  try {
    await batch.commit();
  } catch (err) {
    // gRPC 6＝ALREADY_EXISTS：同一天另一個請求先寫了標記
    if ((err as { code?: unknown })?.code === 6) return { cid, counted: false };
    throw err;
  }
  return { cid, counted: true };
}

export const PARTICIPANT_ACTIONS = {
  reportCompetition, acceptInvite, recordView, shareFanLive, withdrawFanLive, reportFanLive
} as const;

export async function handleCpParticipant(deps: CpDeps, caller: Caller, data: unknown) {
  const input = asRecord(data);
  const action = input.action;
  if (action === 'requestMyDataRemoval') return requestMyDataRemoval(deps, caller, input);
  if (typeof action !== 'string' || !Object.prototype.hasOwnProperty.call(PARTICIPANT_ACTIONS, action)) {
    throw bad('UNKNOWN_ACTION');
  }
  const gate: GateResult = await launchGate(deps, caller);
  return PARTICIPANT_ACTIONS[action as keyof typeof PARTICIPANT_ACTIONS](deps, caller, gate, input);
}
