/**
 * 俱樂部小組第二段：asia-main Rules 私密讀取路徑的運算式預算（rules-budget pad 法，第一段 subgroups 同一種量法）。
 * 在 entryPrivate／rosterPrivate 的 allow get／list 整句前面插入 N 項 `request.time.toMillis() + k > k`（每個請求只評估一次），
 * 對每條探針找「最大仍通過（或仍是正常拒絕）的 N」（maxPassPad）。
 * 校準：同一種 pad 套在 cpConfig/launch 的 `allow get: if docId == 'launch'`（幾乎零成本），其 maxPassPad 約等於 1000 個運算式。
 * 約略已用運算式 ≈ 1000 ×（1 − 探針 maxPassPad ÷ 校準 maxPassPad）。
 * 同一組探針分別套「改前 Rules（CP_PAD_BASE_RULES，未設就跳過）」與本版 Rules。只量測、不改 Rules；結果印 `[club-coach pad <版本>]`。
 * CP_PAD_EXPERIMENT=1：只量測不斷言（比較 Rules 變體用）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { collection, doc, getDoc, getDocs, limit, query, where } from 'firebase/firestore';
import { RULES_FILE, adminDb, clearDb, clientDb, closeClients, loadRules } from './_harness.js';
import { seedBase } from './_fixtures.js';

const as = (uid: string) => clientDb({ uid });
const EXPERIMENT = !!process.env.CP_PAD_EXPERIMENT;

function padDefs(n: number, broken: boolean): { defs: string; call: string } {
  const groups: string[] = [];
  const calls: string[] = [];
  for (let g = 0; g * 25 < n; g++) {
    const terms: string[] = [];
    for (let i = g * 25; i < Math.min(n, (g + 1) * 25); i++) {
      const k = i + 1;
      terms.push(broken && i === n - 1 ? `request.time.toMillis() + ${k} < ${k}` : `request.time.toMillis() + ${k} > ${k}`);
    }
    groups.push(`    function cpAbsPad${g}() { return ${terms.join(' && ')}; }`);
    calls.push(`cpAbsPad${g}()`);
  }
  return { defs: groups.join('\n'), call: calls.length ? calls.join(' && ') : 'true' };
}

/** 對指定 match 區塊內每一句 allow get／list 整句包上 pad。 */
function paddedRules(src: string, n: number, broken = false): string {
  const { defs, call } = padDefs(n, broken);
  let out = src;
  for (const header of ['match /entryPrivate/{enId} {', 'match /rosterPrivate/{plId} {', 'match /cpConfig/{docId} {']) {
    const start = out.indexOf(header);
    if (start < 0) throw new Error(`找不到 ${header}`);
    const end = out.indexOf('allow write', start);
    const block = out.slice(start, end).replace(/allow (get|list): if ([\s\S]*?);\n/g, (_m, kind, cond) => `allow ${kind}: if ${call} && (${cond});\n`);
    out = out.slice(0, start) + block + out.slice(end);
  }
  const anchor = '    function signedIn() {';
  if (!out.includes(anchor)) throw new Error('找不到插入點');
  return out.replace(anchor, `${defs}\n${anchor}`);
}

async function seed(): Promise<void> {
  const db = adminDb();
  const b = db.batch();
  b.set(db.doc('cpClubs/club_c'), { repUids: ['repc'], coachUids: ['coach2', 'coachc'], name: '丙隊' });
  b.set(db.doc('competitions/cp_pub/entryPrivate/en_c'), { teamId: 'club_c', registeredByUid: 'coachc', regRole: 'coach' });
  b.set(db.doc('competitions/cp_pub/entryPrivate/en_r'), { teamId: 'club_c', registeredByUid: 'repc', regRole: 'rep' });
  b.set(db.doc('competitions/cp_pub/rosterPrivate/pl_c1'), { teamId: 'club_c', enId: 'en_c', uid: 'mc', realName: '丙' });
  b.set(db.doc('competitions/cp_pub/rosterPrivate/pl_c2'), { teamId: 'club_c', enId: 'en_c', uid: null, realName: '丙代填' });
  b.set(db.doc('competitions/cp_pub/rosterPrivate/pl_r1'), { teamId: 'club_c', enId: 'en_r', uid: 'mr', realName: '乙' });
  await b.commit();
}

const COACH_PROBES = new Set(['教練讀自己隊 entryPrivate', '教練列自己隊 entryPrivate', '教練讀自己隊代填球員', '教練列自己隊名單私密']);
type Probe = [string, 'pass' | 'deny', () => Promise<unknown>];
const PROBES: Probe[] = [
  ['校準 cpConfig/launch', 'pass', () => getDoc(doc(as('mc'), 'cpConfig/launch'))],
  ['教練讀自己隊 entryPrivate', 'pass', () => getDoc(doc(as('coachc'), 'competitions/cp_pub/entryPrivate/en_c'))],
  ['教練列自己隊 entryPrivate', 'pass', () => getDocs(query(collection(as('coachc'), 'competitions/cp_pub/entryPrivate'),
    where('teamId', '==', 'club_c'), where('registeredByUid', '==', 'coachc'), where('regRole', '==', 'coach'), limit(10)))],
  ['教練讀自己隊代填球員', 'pass', () => getDoc(doc(as('coachc'), 'competitions/cp_pub/rosterPrivate/pl_c2'))],
  ['教練列自己隊名單私密', 'pass', () => getDocs(query(collection(as('coachc'), 'competitions/cp_pub/rosterPrivate'), where('enId', '==', 'en_c'), limit(60)))],
  ['代表列本隊報隊私密', 'pass', () => getDocs(query(collection(as('repc'), 'competitions/cp_pub/entryPrivate'), where('teamId', '==', 'club_c'), limit(10)))],
  ['代表讀本隊代填球員', 'pass', () => getDoc(doc(as('repc'), 'competitions/cp_pub/rosterPrivate/pl_c2'))],
  ['球員列自己的名單私密', 'pass', () => getDocs(query(collection(as('mc'), 'competitions/cp_pub/rosterPrivate'), where('uid', '==', 'mc'), limit(10)))],
  ['別隊教練讀教練隊（拒絕路徑）', 'deny', () => getDoc(doc(as('coach2'), 'competitions/cp_pub/entryPrivate/en_c'))],
  ['別隊教練讀教練隊球員（拒絕路徑）', 'deny', () => getDoc(doc(as('coach2'), 'competitions/cp_pub/rosterPrivate/pl_c2'))],
  ['陌生人讀代表隊報隊私密（拒絕路徑）', 'deny', () => getDoc(doc(as('stranger'), 'competitions/cp_pub/entryPrivate/en_r'))]
];

async function probe(run: () => Promise<unknown>): Promise<'過' | '拒' | '預算耗盡'> {
  try { await run(); return '過'; } catch (e) {
    return /maximum of 1000/i.test(String((e as Error).message)) ? '預算耗盡' : '拒';
  } finally { await closeClients(); }
}

describe('club-coach pad：私密讀取路徑運算式餘裕', () => {
  const tmp = path.join(os.tmpdir(), `cp-club-coach-pad-${process.pid}.rules`);
  beforeAll(async () => { await loadRules(); await clearDb(); await seedBase(); await seed(); });
  afterEach(async () => { await closeClients(); });
  afterAll(async () => { fs.rmSync(tmp, { force: true }); await loadRules(); });

  const versions: [string, string | undefined][] = [['本版', RULES_FILE], ['改前', process.env.CP_PAD_BASE_RULES]];
  for (const [label, file] of versions) {
    it.skipIf(!file)(`maxPassPad（${label}）`, async () => {
      const src = fs.readFileSync(file!, 'utf8');
      const expectOf = (name: string, want: 'pass' | 'deny') => (label === '改前' && COACH_PROBES.has(name) ? 'deny' : want);
      // 插入點檢查：pad 最後一項不成立 → 原本會過的探針都要被拒
      fs.writeFileSync(tmp, paddedRules(src, 1, true), 'utf8');
      await loadRules(undefined, tmp);
      for (const [name, want, run] of PROBES) {
        if (expectOf(name, want) !== 'pass') continue;
        const r0 = await probe(run);
        if (!EXPERIMENT) expect(r0, `pad 沒插進 ${name} 的評估路徑`).toBe('拒');
      }
      const result: Record<string, number> = {};
      // 二分搜尋最大通過的 N（0～600）
      for (const [name, want, run] of PROBES) {
        const goal = expectOf(name, want) === 'pass' ? '過' : '拒';
        let lo = -1;
        let hi = 600;
        while (hi - lo > 1) {
          const mid = Math.floor((lo + hi) / 2);
          fs.writeFileSync(tmp, paddedRules(src, mid), 'utf8');
          await loadRules(undefined, tmp);
          if ((await probe(run)) === goal) lo = mid; else hi = mid;
        }
        result[name] = lo;
        if (!EXPERIMENT) expect(lo, `${name} 在 pad 0 就不是預期結果`).toBeGreaterThanOrEqual(0);
      }
      // eslint-disable-next-line no-console
      console.log(`[club-coach pad ${label}]`, JSON.stringify(result));
    }, 900000);
  }
});
