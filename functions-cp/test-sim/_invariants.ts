/**
 * 20 條不變量（取自 05-賽制專家 §6，改寫成「讀模擬器資料」版；外加計數器、rev、私密欄位）。
 * 每個劇本在關鍵步驟後呼叫 checkInvariants(w, ctx)。違反時一次列出全部違反項，方便看劇本哪一步壞掉。
 *
 * 結構：I1 場次總數、I2 每對場數、I3 每隊出賽、I4 同輪不重複、I5 場次編號依開賽遞增
 * 時間：I6 同場地不重疊、I7 同隊間隔、I8 開賽落在比賽日窗內且對齊 5 分鐘
 * 積分：I9 積分加總、I10 played＝W＋D＋L＝計入場數、I11 Σwin＝Σloss 且 Σdraw 偶數、I12 淨勝球、
 *       I13 名次是完整排列、I14 名次照積分不遞增、I15 積分榜＝從計入場次獨立重算、I16 同分群封閉
 * 狀態：I17 計數器＝實際文件數、I18 rev 不倒退、I19 摘要片與場次一致、I20 公開文件沒有私密欄位
 *
 * 獨立重算（I15）只用規格：勝 3、和 1、負 0；棄權照組別預設 2:0、勝方 3 分、棄權方 0 分；
 * 只計 confirmed／walkover。不呼叫引擎，避免「拿程式驗程式」。
 */
import { expect } from 'vitest';
import { adminDb } from '../test-rules/_harness.js';
import { DAY, MIN, taipeiYmd, type MatchDoc, type StandingRow, type World } from './_world.js';

export interface InvCtx {
  legs?: 1 | 2;
  /** 籤位數（maxTeams）；預設讀組別 */
  n?: number;
  matchMinutes?: number;
  bufferMinutes?: number;
  minRestMinutes?: number;
  /** 比賽日窗（台北 HH:MM）。整天順延後窗口跟著換日。 */
  windows?: Array<{ date: string; start: string; end: string }>;
  /** 是否已排賽程（未排時跳過結構與時間類） */
  scheduled?: boolean;
  /** 跳過指定不變量（劇本刻意製造的情境，必須寫原因） */
  skip?: Partial<Record<string, string>>;
}

/** 每個世界的 rev 歷史（I18）。 */
const revSeen = new WeakMap<World, Map<string, number>>();

const PRIVATE_KEYS = ['birthday', 'realName', 'contactPhone', 'contactName', 'phone', 'uid', 'repUids', 'guardianConsent'];

function hhmmToMs(date: string, hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return Date.parse(`${date}T00:00:00+08:00`) + (h * 60 + m) * MIN;
}
const kick = (m: MatchDoc) => (m.kickoffAt ? m.kickoffAt.toMillis() : null);
const counted = (m: MatchDoc) => m.status === 'confirmed' || m.status === 'walkover';

export async function checkInvariants(w: World, ctx: InvCtx = {}): Promise<string[]> {
  const v: string[] = [];
  const skip = ctx.skip ?? {};
  const bad = (id: string, msg: string) => { if (!skip[id]) v.push(`${id} ${msg}`); };
  const dv = await w.division();
  const ms = (await w.matches()).filter(m => m.divisionId === w.dvId);
  const scheduled = ctx.scheduled ?? ms.length > 0;
  const n = ctx.n ?? Number(dv.maxTeams);
  const L = ctx.legs ?? 1;
  const M = ctx.matchMinutes ?? 30;
  const B = ctx.bufferMinutes ?? 10;
  const Rr = ctx.minRestMinutes ?? 0;

  if (scheduled) {
    // I1
    if (ms.length !== L * n * (n - 1) / 2) bad('I1', `場次 ${ms.length} ≠ ${L * n * (n - 1) / 2}`);
    // I2／I3：用籤位（slot）判斷，隊伍未補時也成立
    const sideKey = (s: MatchDoc['home']) => String(s.teamId ?? `slot${s.slot}`);
    const pair = new Map<string, number>();
    const per = new Map<string, number>();
    for (const m of ms) {
      const a = sideKey(m.home), b = sideKey(m.away);
      const k = [a, b].sort().join('|');
      pair.set(k, (pair.get(k) ?? 0) + 1);
      per.set(a, (per.get(a) ?? 0) + 1);
      per.set(b, (per.get(b) ?? 0) + 1);
      if (a === b) bad('I2', `場次 ${m.id} 自己打自己`);
    }
    if (pair.size !== n * (n - 1) / 2) bad('I2', `對戰組合 ${pair.size} ≠ ${n * (n - 1) / 2}`);
    for (const [k, c] of pair) if (c !== L) bad('I2', `${k} 打了 ${c} 場`);
    for (const [k, c] of per) if (c !== L * (n - 1)) bad('I3', `${k} 出賽 ${c} ≠ ${L * (n - 1)}`);
    // I4
    const byRound = new Map<number, string[]>();
    for (const m of ms) byRound.set(Number(m.round), [...(byRound.get(Number(m.round)) ?? []), sideKey(m.home), sideKey(m.away)]);
    for (const [r, ids] of byRound) if (new Set(ids).size !== ids.length) bad('I4', `第 ${r} 輪有隊伍出現兩次`);
    // I5：場次編號是 1..N 的完整排列；排程後未異動時依開賽遞增（改期後只檢查排列）
    const nos = ms.map(m => Number(m.matchNo)).sort((a, b) => a - b);
    if (nos.some((x, i) => x !== i + 1)) bad('I5', `場次編號不是 1..${ms.length}：${nos.join(',')}`);

    // 時間類只看有開賽時間、未取消的場次
    const timed = ms.filter(m => kick(m) != null && m.status !== 'cancelled');
    // I6
    const byVenue = new Map<number, number[]>();
    for (const m of timed) byVenue.set(Number(m.venueIdx), [...(byVenue.get(Number(m.venueIdx)) ?? []), kick(m)!]);
    for (const [vi, ks] of byVenue) {
      ks.sort((a, b) => a - b);
      for (let i = 1; i < ks.length; i++) if (ks[i] < ks[i - 1] + (M + B) * MIN) bad('I6', `場地 ${vi} 在 ${new Date(ks[i]).toISOString()} 重疊`);
    }
    // I7
    const byTeam = new Map<string, number[]>();
    for (const m of timed) for (const s of [m.home, m.away]) byTeam.set(sideKey(s), [...(byTeam.get(sideKey(s)) ?? []), kick(m)!]);
    for (const [t, ks] of byTeam) {
      ks.sort((a, b) => a - b);
      for (let i = 1; i < ks.length; i++) if (ks[i] < ks[i - 1] + (M + B + Rr) * MIN) bad('I7', `${t} 兩場間隔不足`);
    }
    // I8
    if (ctx.windows) {
      for (const m of timed) {
        const k = kick(m)!;
        const d = taipeiYmd(k);
        const win = ctx.windows.find(x => x.date === d);
        if (!win) { bad('I8', `${m.id} 開賽日 ${d} 不在比賽日清單`); continue; }
        if (k < hhmmToMs(d, win.start) || k + M * MIN > hhmmToMs(d, win.end)) bad('I8', `${m.id} 開賽 ${new Date(k).toISOString()} 超出 ${win.start}～${win.end}`);
      }
    }
    for (const m of timed) if (kick(m)! % (5 * MIN) !== 0) bad('I8', `${m.id} 開賽沒對齊 5 分鐘`);
  }

  // 積分
  const st = (await adminDb().doc(`competitions/${w.cid}/standings/${w.dvId}__group__A`).get()).data() as { rows: StandingRow[] } | undefined;
  const rows = st?.rows ?? [];
  const cm = ms.filter(counted);
  if (rows.length > 0) {
    // I15 獨立重算
    const exp = new Map<string, { p: number; w: number; d: number; l: number; gf: number; ga: number; played: number }>();
    for (const r of rows) exp.set(r.teamId, { p: 0, w: 0, d: 0, l: 0, gf: 0, ga: 0, played: 0 });
    for (const m of cm) {
      const h = exp.get(String(m.home.teamId)), a = exp.get(String(m.away.teamId));
      if (!h || !a) { bad('I15', `計入場次 ${m.id} 的隊伍不在積分榜`); continue; }
      let hs = Number(m.score?.home ?? 0), as = Number(m.score?.away ?? 0);
      if (m.status === 'walkover') { hs = m.walkoverSide === 'home' ? 0 : 2; as = m.walkoverSide === 'away' ? 0 : 2; }
      h.played++; a.played++; h.gf += hs; h.ga += as; a.gf += as; a.ga += hs;
      if (hs > as) { h.w++; a.l++; h.p += 3; } else if (hs < as) { a.w++; h.l++; a.p += 3; } else { h.d++; a.d++; h.p += 1; a.p += 1; }
    }
    for (const r of rows) {
      const e = exp.get(r.teamId)!;
      const got = { p: r.points, w: r.win, d: r.draw, l: r.loss, gf: r.goalsFor, ga: r.goalsAgainst, played: r.played };
      if (JSON.stringify(got) !== JSON.stringify(e)) bad('I15', `${w.nameOf[r.teamId] ?? r.teamId} 積分榜 ${JSON.stringify(got)} ≠ 重算 ${JSON.stringify(e)}`);
      // I10
      if (r.played !== r.win + r.draw + r.loss) bad('I10', `${r.teamId} played ≠ W+D+L`);
      // I12
      if (r.goalDiff !== r.goalsFor - r.goalsAgainst) bad('I12', `${r.teamId} 淨勝球 ≠ 進−失`);
    }
    // I9
    const sumP = rows.reduce((s, r) => s + r.points, 0);
    const sumExp = [...exp.values()].reduce((s, e) => s + e.p, 0);
    if (sumP !== sumExp) bad('I9', `積分加總 ${sumP} ≠ ${sumExp}`);
    // I11
    const sw = rows.reduce((s, r) => s + r.win, 0), sl = rows.reduce((s, r) => s + r.loss, 0), sd = rows.reduce((s, r) => s + r.draw, 0);
    if (sw !== sl) bad('I11', `Σwin ${sw} ≠ Σloss ${sl}`);
    if (sd % 2 !== 0) bad('I11', `Σdraw ${sd} 不是偶數`);
    if (rows.reduce((s, r) => s + r.goalDiff, 0) !== 0) bad('I12', '全隊淨勝球加總 ≠ 0');
    // I13／I14
    const ranks = rows.map(r => Number(r.rank)).sort((a, b) => a - b);
    if (ranks.some((x, i) => x !== i + 1)) bad('I13', `名次不是 1..${rows.length}：${ranks.join(',')}`);
    const byRank = [...rows].sort((a, b) => Number(a.rank) - Number(b.rank));
    for (let i = 1; i < byRank.length; i++) if (byRank[i].points > byRank[i - 1].points) bad('I14', `第 ${i + 1} 名積分高於第 ${i} 名`);
    // I16
    for (const r of rows.filter(x => x.hasUnresolvedTie)) {
      for (const t of r.tiedWith ?? []) {
        const o = rows.find(x => x.teamId === t);
        if (!o) { bad('I16', `${r.teamId} tiedWith 指向不存在的隊`); continue; }
        if (o.points !== r.points) bad('I16', `${r.teamId} 與 ${t} 同分群但積分不同`);
        if (!(o.tiedWith ?? []).includes(r.teamId)) bad('I16', `${t} 的 tiedWith 沒有回指 ${r.teamId}`);
      }
    }
  } else if (cm.length > 0) {
    bad('I15', `有 ${cm.length} 場計入場次卻沒有積分榜`);
  }

  // I17 計數器
  const ens = await w.entries();
  const approved = ens.filter(e => e.status === 'approved' && e.dvId === w.dvId).length;
  if (Number(dv.approvedCount ?? 0) !== approved) bad('I17', `組別 approvedCount ${dv.approvedCount} ≠ 實際核准 ${approved}`);
  const active = ens.filter(e => e.dvId === w.dvId && ['pending', 'approved'].includes(String(e.status))).length;
  if (dv.entryCount != null && Number(dv.entryCount) !== active) bad('I17', `組別 entryCount ${dv.entryCount} ≠ 待審＋核准 ${active}`);

  // I18 rev 不倒退
  const seen = revSeen.get(w) ?? new Map<string, number>();
  for (const m of ms) {
    const prev = seen.get(m.id);
    if (prev != null && Number(m.rev) < prev) bad('I18', `${m.id} rev ${m.rev} < 之前 ${prev}`);
    seen.set(m.id, Number(m.rev));
  }
  revSeen.set(w, seen);

  // I19 摘要片：每一場恰好出現在一片，狀態、比分、開賽時間一致
  const shards = await adminDb().collection(`competitions/${w.cid}/summary`).get();
  const inShard = new Map<string, { st: string; s: [number, number]; k: number | null; shard: string }[]>();
  for (const d of shards.docs) {
    for (const [mtId, e] of Object.entries((d.get('m') ?? {}) as Record<string, { st: string; s: [number, number]; k: number | null }>)) {
      inShard.set(mtId, [...(inShard.get(mtId) ?? []), { ...e, shard: d.id }]);
    }
  }
  for (const m of ms) {
    const es = inShard.get(m.id) ?? [];
    if (es.length !== 1) { bad('I19', `${m.id} 出現在 ${es.length} 片摘要`); continue; }
    const e = es[0];
    if (e.st !== m.status) bad('I19', `${m.id} 摘要狀態 ${e.st} ≠ 場次 ${m.status}`);
    if (m.score && (e.s[0] !== m.score.home || e.s[1] !== m.score.away)) bad('I19', `${m.id} 摘要比分 ${e.s} ≠ ${m.score.home}:${m.score.away}`);
    if ((e.k ?? null) !== (kick(m) ?? null)) bad('I19', `${m.id} 摘要開賽時間不一致`);
  }

  // I20 公開文件沒有私密欄位（場次、報隊、名單、摘要、積分、賽事根文件）
  const pub = [
    adminDb().doc(`competitions/${w.cid}`).get().then(d => [d]),
    ...['matches', 'entries', 'roster', 'summary', 'standings', 'divisions'].map(c =>
      adminDb().collection(`competitions/${w.cid}/${c}`).get().then(s => s.docs))
  ];
  for (const docs of await Promise.all(pub)) {
    for (const d of docs) {
      const walk = (o: unknown, path: string) => {
        if (!o || typeof o !== 'object' || 'toMillis' in (o as object)) return;
        for (const [k, val] of Object.entries(o as Record<string, unknown>)) {
          if (PRIVATE_KEYS.includes(k)) bad('I20', `${d.ref.path} 有私密欄位 ${path}${k}`);
          walk(val, `${path}${k}.`);
        }
      };
      walk(d.data(), '');
    }
  }
  return v;
}

/** 斷言版：有違反就失敗並列出劇本 */
export async function expectInvariants(w: World, ctx: InvCtx = {}): Promise<void> {
  const v = await checkInvariants(w, ctx);
  expect(v, `不變量違反：\n${v.join('\n')}\n劇本：\n${w.dump()}`).toEqual([]);
}

export { DAY };
