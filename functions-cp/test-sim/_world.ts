/**
 * 賽事全流程模擬（第 1 批）：劇本「世界」。
 * ------------------------------------------------------------------
 * - 全程只連 Firestore 模擬器（專案 demo-cp-rules）。Callable 直接呼叫處理函式（runCallable），
 *   觸發器（cpOnMatchWritten）在每個動作後由劇本手動呼叫，與 test-emu/_step3.ts 的 act() 同一做法。
 * - 假時間：伺服器端一律用 deps.now 注入（at(偏移)），不依賴真實時間流逝。
 *   例外：記分端（用戶端直寫）由 asia-main Rules 把關，Rules 用模擬器真實時鐘 request.time，不能快轉；
 *   好在 Rules 不比對 kickoffAt，記分端在任何真實時間都能寫，所以劇本只把「伺服器動作」放在假時間上。
 * - 多身分：主辦、協辦、隊長 ×N、記分員、裁判、訪客（未登入）、路人、管理員。全部是代號，不含真實 uid。
 * - 測試捷徑（不走正式路徑）集中列在這裡：
 *   1. 俱樂部 cpClubs 與主站 users 直接種（正式由 cp-club-mirror 觸發器與主站寫入）。
 *   2. 觸發器手動呼叫（正式由 Firestore 事件觸發、可能重試或亂序；亂序另在第 4 批測）。
 *   3. 賽事對外狀態設為已公開（cpConfig/launch.isPublic=true）；內部期閘門在 visibility.test.ts 另外切換。
 *   4. 第 2 批：劇本中途直接改寫俱樂部鏡像的代表與名稱（club-host）、主站主辦開關 roleActivityCapabilities/user（club-host）、
 *      內部期開關與測試者名單 cpConfig/launch（visibility）；正式分別由 cp-club-mirror 觸發器、主站後台、cpAdminOps 寫入。
 *   5. 第 2 批：「刪到一半中斷」用包一層會失敗的 recursiveDelete 的 deps 模擬（cancel-delete，與 test-emu/host.test.ts 同一做法）。
 *   6. 本人改主站生日直接寫 users（age-fixed-at-join）；組別年齡規則收緊直接改組別文件的 maxAge 與 ageRuleVer（正式由主辦 update 並確認受影響隊伍）。
 */
import { expect } from 'vitest';
import { adminDb, clearDb, loadRules } from '../test-rules/_harness.js';
import { runCallable, type Handler } from '../src/cp/callable.js';
import type { CpDeps } from '../src/cp/context.js';
import { handleCpHost } from '../src/cp/host.js';
import { handleCpEntry } from '../src/cp/entry.js';
import { handleCpParticipant } from '../src/cp/participant.js';
import { handleMatchWritten } from '../src/cp/match-trigger.js';

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
export const MAIN = '(default)';
const TPE = 8 * HOUR;

export type Who = { uid: string; role?: string };

/** 角色表（代號）。隊長 cap0..cap7 各自代表俱樂部 club_0..club_7。 */
export const R = {
  admin: { uid: 'sim_admin', role: 'admin' } as Who,
  host: { uid: 'sim_host' } as Who,
  co: { uid: 'sim_co' } as Who,
  scorer: { uid: 'sim_scorer' } as Who,
  referee: { uid: 'sim_ref' } as Who,
  stranger: { uid: 'sim_stranger' } as Who,
  cap: (i: number): Who => ({ uid: `sim_cap${i}` }),
  player: (i: number, j: number): Who => ({ uid: `sim_p${i}_${j}` })
};
export const CLUBS = ['北區', '南區', '東區', '西區', '中區', '海線', '山線', '港區'];
export const clubId = (i: number) => `club_${i}`;

/** 台北日 00:00 的 epoch 毫秒 */
export function taipeiMidnight(ms: number): number {
  return Math.floor((ms + TPE) / DAY) * DAY - TPE;
}
export function taipeiYmd(ms: number): string {
  return new Date(ms + TPE).toISOString().slice(0, 10);
}

/**
 * 時間軸（相對世界建立時的真實時間 T0）。
 * 報名期：T0−1 天 ～ T0+10 天；比賽日：D1＝T0 後第 20 個台北日、D2＝第 21 個、D3＝第 22 個（備用順延日）。
 * 伺服器動作用 at(偏移) 指定「現在」。
 */
export interface Timeline {
  T0: number;
  regOpenAt: number; regCloseAt: number;
  firstMatchAt: number; lastMatchAt: number;
  D1: string; D2: string; D3: string;
  /** 報名期中 */ reg: number;
  /** 截止後、開賽前（抽籤排程）*/ preMatch: number;
  /** 全部場次都已開賽（記分、確認）*/ matchDay: number;
}
export function timeline(T0 = Date.now()): Timeline {
  const d1 = taipeiMidnight(T0 + 20 * DAY);
  return {
    T0,
    regOpenAt: T0 - DAY, regCloseAt: T0 + 10 * DAY,
    firstMatchAt: d1, lastMatchAt: d1 + 2 * DAY + 23 * HOUR,
    D1: taipeiYmd(d1), D2: taipeiYmd(d1 + DAY), D3: taipeiYmd(d1 + 2 * DAY),
    reg: 0, preMatch: 12 * DAY, matchDay: d1 + 3 * DAY - T0
  };
}

export function depsAt(offsetMs: number, T0: number): CpDeps {
  // 「現在」＝T0＋偏移，固定不隨真實時間流動（同一劇本內每步的時間都可重現）
  return { db: adminDb(), mainDb: adminDb(MAIN), now: () => new Date(T0 + offsetMs) };
}

export interface CallOk<T> { ok: true; result: T }
export interface CallErr { ok: false; error: { code: string; reason: string; params?: Record<string, unknown> } }

/** 動作日誌：每一步一行，失敗時印出整段劇本方便重現 */
export interface LogLine { at: number; who: string; action: string; ok: boolean; reason?: string }

export class World {
  readonly t: Timeline;
  readonly log: LogLine[] = [];
  cid = '';
  dvId = '';
  /** 隊名 → enId；enId → 隊名 */
  enIdOf: Record<string, string> = {};
  nameOf: Record<string, string> = {};
  /** enId → 本隊球員 plId 清單 */
  playersOf: Record<string, string[]> = {};
  constructor(T0 = Date.now()) { this.t = timeline(T0); }

  deps(at: number): CpDeps { return depsAt(at, this.t.T0); }

  async raw(handler: Handler, who: Who | null, data: Record<string, unknown>, at: number) {
    const out = await runCallable(this.deps(at), who ? { uid: who.uid, token: who.role ? { role: who.role } : {} } : null, data, handler);
    this.log.push({ at, who: who?.uid ?? '訪客', action: String(data.action), ok: out.ok, ...(out.ok ? {} : { reason: out.error.reason }) });
    return out as CallOk<Record<string, unknown>> | CallErr;
  }

  async ok<T = Record<string, unknown>>(handler: Handler, who: Who | null, data: Record<string, unknown>, at: number): Promise<T> {
    const out = await this.raw(handler, who, data, at);
    if (!out.ok) throw new Error(`預期成功卻失敗：${data.action} → ${out.error.code} ${out.error.reason} ${JSON.stringify(out.error.params ?? {})}\n劇本：\n${this.dump()}`);
    return out.result as T;
  }

  async fails(handler: Handler, who: Who | null, data: Record<string, unknown>, at: number, reason?: string): Promise<string> {
    const out = await this.raw(handler, who, data, at);
    expect(out.ok, `預期 ${data.action} 失敗（${reason ?? '任何原因'}）卻成功`).toBe(false);
    if (!out.ok && reason) expect(out.error.reason, `${data.action} 失敗原因`).toBe(reason);
    return out.ok ? '' : out.error.reason;
  }

  host<T = Record<string, unknown>>(who: Who, data: Record<string, unknown>, at: number) {
    return this.ok<T>(handleCpHost, who, { cid: this.cid, ...data }, at);
  }
  entry<T = Record<string, unknown>>(who: Who, data: Record<string, unknown>, at: number) {
    return this.ok<T>(handleCpEntry, who, { cid: this.cid, ...data }, at);
  }
  participant<T = Record<string, unknown>>(who: Who, data: Record<string, unknown>, at: number) {
    return this.ok<T>(handleCpParticipant, who, { cid: this.cid, ...data }, at);
  }

  /** 單場動作：先讀 before、呼叫、讀 after、再跑觸發器（正式由 cpOnMatchWritten 觸發）。 */
  async matchAct<T = Record<string, unknown>>(who: Who, data: Record<string, unknown>, at: number): Promise<T> {
    const mtId = String(data.mtId);
    const ref = adminDb().doc(`competitions/${this.cid}/matches/${mtId}`);
    const before = (await ref.get()).data() ?? null;
    const r = await this.host<T>(who, data, at);
    const after = (await ref.get()).data() ?? null;
    await handleMatchWritten(this.deps(at), this.cid, mtId, before, after);
    return r;
  }

  /** 用戶端直寫（記分端）之後，補跑觸發器。before 由呼叫端在寫之前讀。 */
  async trigger(mtId: string, before: Record<string, unknown> | null, at: number) {
    const after = (await adminDb().doc(`competitions/${this.cid}/matches/${mtId}`).get()).data() ?? null;
    return handleMatchWritten(this.deps(at), this.cid, mtId, before, after);
  }

  /** 全部場次都跑一次觸發器（before=null），用在產生賽程、整天順延等多場異動之後。 */
  async triggerAll(at: number, befores?: Map<string, Record<string, unknown>>) {
    for (const m of await this.matches()) await handleMatchWritten(this.deps(at), this.cid, m.id, befores?.get(m.id) ?? null, m);
  }

  async snapshotMatches(): Promise<Map<string, Record<string, unknown>>> {
    return new Map((await this.matches()).map(m => [m.id, m as Record<string, unknown>]));
  }

  async comp(): Promise<Record<string, any>> {
    return (await adminDb().doc(`competitions/${this.cid}`).get()).data() ?? {};
  }
  async division(): Promise<Record<string, any>> {
    return (await adminDb().doc(`competitions/${this.cid}/divisions/${this.dvId}`).get()).data() ?? {};
  }
  async matches(): Promise<MatchDoc[]> {
    const s = await adminDb().collection(`competitions/${this.cid}/matches`).get();
    return s.docs.map(d => ({ id: d.id, ...d.data() }) as MatchDoc).sort((a, b) => Number(a.matchNo ?? 1e9) - Number(b.matchNo ?? 1e9));
  }
  async match(mtId: string): Promise<MatchDoc> {
    const d = await adminDb().doc(`competitions/${this.cid}/matches/${mtId}`).get();
    return { id: d.id, ...d.data() } as MatchDoc;
  }
  async standing(): Promise<StandingDoc | undefined> {
    const s = await adminDb().doc(`competitions/${this.cid}/standings/${this.dvId}__group__A`).get();
    return s.data() as StandingDoc | undefined;
  }
  async entries(): Promise<Array<Record<string, any> & { id: string }>> {
    const s = await adminDb().collection(`competitions/${this.cid}/entries`).get();
    return s.docs.map(d => ({ id: d.id, ...d.data() }));
  }

  /** 找某兩隊的那一場；回傳場次與「依主客方向」的比分寫法。 */
  async pairing(home: string, away: string, hs: number, as: number) {
    const h = this.enIdOf[home];
    const a = this.enIdOf[away];
    const m = (await this.matches()).find(x => (x.home?.teamId === h && x.away?.teamId === a) || (x.home?.teamId === a && x.away?.teamId === h));
    if (!m) throw new Error(`找不到 ${home} vs ${away}`);
    const flipped = m.home.teamId === a;
    return { m, score: flipped ? { home: as, away: hs } : { home: hs, away: as } };
  }

  dump(): string {
    return this.log.map(l => `  ${((l.at) / DAY).toFixed(2)}d ${l.who} ${l.action} ${l.ok ? 'OK' : `✗ ${l.reason}`}`).join('\n');
  }
}

export interface MatchDoc {
  id: string; status: string; rev: number; matchNo?: number; round?: number; stageId?: string; groupId?: string;
  kickoffAt?: { toMillis(): number } | null; venueIdx?: number | null;
  home: { teamId: string | null; name: string | null; slot?: number }; away: { teamId: string | null; name: string | null; slot?: number };
  score?: { home: number; away: number }; penaltyScore?: { home: number; away: number } | null;
  result?: { homePoints: number; awayPoints: number; outcome?: string } | null;
  walkoverSide?: string | null; divisionId?: string;
  [k: string]: unknown;
}
export interface StandingRow {
  teamId: string; name: string; points: number; played: number; win: number; draw: number; loss: number;
  goalsFor: number; goalsAgainst: number; goalDiff: number; rank?: number; tiedWith?: string[]; hasUnresolvedTie?: boolean;
}
export interface StandingDoc { rows: StandingRow[]; version: number; hasUnresolvedTie: boolean }

// ════════════════════════════════════════════════════════════════
//  種子與標準流程
// ════════════════════════════════════════════════════════════════

/** 清兩庫、載 asia-main Rules、種角色。isPublic=true（不測內部期閘門）。 */
export async function resetWorld(teamCount = 8): Promise<void> {
  await loadRules();
  await clearDb();
  await clearDb(MAIN);
  const db = adminDb();
  const b = db.batch();
  b.set(db.doc('cpConfig/launch'), { isPublic: true });
  for (let i = 0; i < teamCount; i++) {
    b.set(db.doc(`cpClubs/${clubId(i)}`), { repUids: [R.cap(i).uid], name: CLUBS[i], srcUpdatedAt: new Date() });
  }
  await b.commit();
  const m = adminDb(MAIN);
  const mb = m.batch();
  mb.set(m.doc(`users/${R.admin.uid}`), { displayName: '管理員', birthday: '1985/01/01' });
  mb.set(m.doc(`users/${R.host.uid}`), { displayName: '主辦人', birthday: '1980/03/03' });
  mb.set(m.doc(`users/${R.co.uid}`), { displayName: '協辦人', birthday: '1982/04/04' });
  mb.set(m.doc(`users/${R.scorer.uid}`), { displayName: '記分員', birthday: '1990/06/06' });
  mb.set(m.doc(`users/${R.referee.uid}`), { displayName: '裁判', birthday: '1988/08/08' });
  mb.set(m.doc(`users/${R.stranger.uid}`), { displayName: '路人' });
  for (let i = 0; i < teamCount; i++) {
    mb.set(m.doc(`users/${R.cap(i).uid}`), { displayName: `${CLUBS[i]}隊長`, birthday: '1991/01/01', teamIds: [clubId(i)], teamId: clubId(i) });
    for (let j = 0; j < 2; j++) {
      mb.set(m.doc(`users/${R.player(i, j).uid}`), { displayName: `${CLUBS[i]}球員${j + 1}`, birthday: '1995/05/05', teamIds: [clubId(i)], teamId: clubId(i) });
    }
  }
  await mb.commit();
}

export type Category = 'league' | 'cup' | 'friendly';

export interface CompOpts {
  category?: Category;
  maxTeams?: number;
  rosterMin?: number;
  venues?: number;
  host?: Who;
}

/** 建立（草稿）→ 協辦加入 → 發布。回傳 cid／dvId 已寫入 world。 */
export async function createAndPublish(w: World, o: CompOpts = {}): Promise<void> {
  const host = o.host ?? R.host;
  const venues = Array.from({ length: o.venues ?? 2 }, (_, i) => ({ name: `${String.fromCharCode(65 + i)} 場`, address: '台北市' }));
  const created = await w.ok<{ cid: string; dvIds: string[] }>(handleCpHost, host, {
    action: 'create', name: `【模擬】${o.category ?? 'league'} 賽`, hostType: 'personal', sport: 'football', timezone: 'Asia/Taipei',
    category: o.category ?? 'league',
    regOpenAt: w.t.regOpenAt, regCloseAt: w.t.regCloseAt, firstMatchAt: w.t.firstMatchAt, lastMatchAt: w.t.lastMatchAt,
    venues,
    divisions: [{ name: '成人組', playersOnField: 5, maxTeams: o.maxTeams ?? 4, rosterMin: o.rosterMin ?? 1, rosterMax: 10 }]
  }, w.t.reg);
  w.cid = created.cid;
  w.dvId = created.dvIds[0];
  expect((await w.comp()).status).toBe('draft');
  await w.host(host, { action: 'addCoHosts', uids: [R.co.uid] }, w.t.reg);
  await w.host(host, { action: 'publish' }, w.t.reg);
  expect((await w.comp()).status).toBe('published');
}

/** 隊長 i 報隊、登錄自己＋代填 1 名球員、確認名單。回傳 enId。 */
export async function registerTeam(w: World, i: number, opts: { roster?: boolean; at?: number } = {}): Promise<string> {
  const at = opts.at ?? w.t.reg;
  const r = await w.entry<{ enId: string; status: string }>(R.cap(i), { action: 'registerEntry', dvId: w.dvId, teamId: clubId(i) }, at);
  expect(r.status).toBe('pending');
  w.enIdOf[CLUBS[i]] = r.enId;
  w.nameOf[r.enId] = CLUBS[i];
  w.playersOf[r.enId] = [];
  return r.enId;
}

export async function fillRoster(w: World, i: number, at = w.t.reg): Promise<void> {
  const enId = w.enIdOf[CLUBS[i]];
  const me = await w.entry<{ plId: string }>(R.cap(i), { action: 'joinRoster', enId, number: 10, position: 'FW', privacyAck: true }, at);
  const proxy = await w.entry<{ plId: string }>(R.cap(i), { action: 'addRosterByRep', enId, number: 7, realName: `${CLUBS[i]}代填`, position: 'MF', privacyAck: true }, at);
  w.playersOf[enId] = [me.plId, proxy.plId];
  await w.entry(R.cap(i), { action: 'confirmRoster', enId }, at);
}

export async function approve(w: World, i: number, who: Who = R.host, at = w.t.reg): Promise<void> {
  await w.entry(who, { action: 'reviewEntry', enId: w.enIdOf[CLUBS[i]], decision: 'approve' }, at);
}

export function scheduleInput(w: World, over: Record<string, unknown> = {}) {
  return {
    action: 'generateSchedule', dvId: w.dvId, legs: 1, matchMinutes: 30, bufferMinutes: 10, minRestMinutes: 0,
    days: [{ date: w.t.D1, start: '09:00', end: '18:00' }, { date: w.t.D2, start: '09:00', end: '18:00' }],
    venueIdx: [0, 1], seed: 20261209, ...over
  };
}

/** 抽籤排程（先預覽再正式），並對每一場補跑觸發器 */
export async function generate(w: World, who: Who = R.host, over: Record<string, unknown> = {}, at = w.t.preMatch) {
  const preview = await w.host<{ matchCount: number; unplacedCount: number; seed: number }>(who, { ...scheduleInput(w, over), dryRun: true }, at);
  expect(preview.unplacedCount).toBe(0);
  const r = await w.host<Record<string, unknown>>(who, scheduleInput(w, { ...over, seed: preview.seed }), at);
  await w.triggerAll(at);
  return { preview, r };
}

/** 記分員、裁判經邀請碼加入，再指派到指定場次 */
export async function inviteStaff(w: World, who: Who, role: 'scorer' | 'referee', mtIds: string[], at = w.t.preMatch): Promise<void> {
  const iv = await w.host<{ ivId: string; code: string }>(R.host, { action: 'createInvite', roles: [role], matchIds: mtIds }, at);
  await w.participant(who, { action: 'acceptInvite', ivId: iv.ivId, code: iv.code }, at);
  const staff = (await adminDb().doc(`competitions/${w.cid}/staff/${who.uid}`).get()).data();
  expect(staff?.roles).toContain(role);
  expect(staff?.matchIds).toEqual(expect.arrayContaining(mtIds));
}

/**
 * 標準前置：建立發布 → teams 隊報名核准登錄名單 → 鎖定 → 產生賽程（可指定只排某幾天）。
 * 用在支線劇本，主線完整流程（full-flow）每一步自己寫，不用這支。
 */
export async function setupScheduled(w: World, o: CompOpts & { teams?: number; schedule?: Record<string, unknown> } = {}): Promise<void> {
  const teams = o.teams ?? 4;
  await createAndPublish(w, { ...o, maxTeams: teams });
  for (let i = 0; i < teams; i++) {
    await registerTeam(w, i);
    await approve(w, i);
    await fillRoster(w, i);
  }
  await w.entry(R.host, { action: 'lockRosters' }, w.t.preMatch);
  await generate(w, R.host, o.schedule ?? {});
}

/** 台北某日 HH:MM 的 epoch 毫秒 */
export function taipeiAt(ymd: string, hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return Date.parse(`${ymd}T00:00:00+08:00`) + (h * 60 + m) * MIN;
}
