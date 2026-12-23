/**
 * 俱樂部賽事數據：統計項目登錄表、衍生值公式、文件路徑與上線切點（計畫書 v2.1 §4、§3.1；顧問 §3.1365）。
 *
 * - 登錄表是唯一出處：新增一項＝這裡加一列＋club-stats.ts 的重算加一個欄位。
 * - 彙總文件一律存「代號→數字」；衍生值（wr、gd、gpa、disc）不存，讀的一方用 derivedStat 現算。
 * - 共用向量 test/fixtures/club-stats-vectors.json：FC-B 的登錄表（第二、三期）要複製同一份向量檔，改一邊同步另一邊。
 * - 主 codebase（functions/club-comp-stats-marks.js）寫投影標記的路徑與鍵格式也用同一份向量檔驗。
 */

export type StatFormat = 'int' | 'percent' | 'decimal2' | 'rank' | 'score100';
export type StatScope = 'club' | 'member';

export interface StatDef {
  /** 代號（存進文件的鍵） */
  code: string;
  /** 畫面名稱 */
  name: string;
  /** 圖示代號（畫面自己對應 SVG） */
  icon: string;
  format: StatFormat;
  scope: readonly StatScope[];
  /** 可進六邊形 */
  hex: boolean;
  /** 衍生值：不存，讀的一方現算 */
  derived: boolean;
  /** 只在競技類俱樂部顯示（勝率） */
  competitiveOnly?: boolean;
}

/** 第一批（計畫書 §4.1）。順序＝畫面預設排列。 */
export const CLUB_STAT_REGISTRY: readonly StatDef[] = Object.freeze([
  { code: 'comps', name: '參賽賽事', icon: 'trophy', format: 'int', scope: ['club', 'member'], hex: true, derived: false },
  { code: 'mp', name: '完賽場次', icon: 'whistle', format: 'int', scope: ['club'], hex: false, derived: false },
  { code: 'reg', name: '登錄場次', icon: 'shirt', format: 'int', scope: ['member'], hex: true, derived: false },
  { code: 'w', name: '勝', icon: '', format: 'int', scope: ['club', 'member'], hex: false, derived: false },
  { code: 'd', name: '和', icon: '', format: 'int', scope: ['club', 'member'], hex: false, derived: false },
  { code: 'l', name: '負', icon: '', format: 'int', scope: ['club', 'member'], hex: false, derived: false },
  { code: 'wr', name: '勝率', icon: 'percent', format: 'percent', scope: ['club', 'member'], hex: true, derived: true, competitiveOnly: true },
  { code: 'gf', name: '進球', icon: 'ball', format: 'int', scope: ['club'], hex: false, derived: false },
  { code: 'ga', name: '失球', icon: 'ball', format: 'int', scope: ['club'], hex: false, derived: false },
  { code: 'gd', name: '淨勝', icon: 'ball', format: 'int', scope: ['club'], hex: false, derived: true },
  { code: 'cs', name: '零封', icon: 'shield', format: 'int', scope: ['club', 'member'], hex: false, derived: false },
  { code: 'champ', name: '冠軍', icon: 'crown', format: 'int', scope: ['club', 'member'], hex: true, derived: false },
  { code: 'best', name: '最佳名次', icon: 'medal', format: 'rank', scope: ['club'], hex: false, derived: false },
  { code: 'g', name: '進球', icon: 'ball', format: 'int', scope: ['club', 'member'], hex: true, derived: false },
  { code: 'gpa', name: '場均進球', icon: 'ball', format: 'decimal2', scope: ['member'], hex: true, derived: true },
  { code: 'y', name: '黃牌', icon: 'card', format: 'int', scope: ['club', 'member'], hex: false, derived: false },
  { code: 'r', name: '紅牌', icon: 'card', format: 'int', scope: ['club', 'member'], hex: false, derived: false },
  { code: 'disc', name: '紀律分', icon: 'balance', format: 'score100', scope: ['member'], hex: true, derived: true },
  // 站長 12-07 定案六軸：零封率取代參賽賽事（成員 cs＝登錄場次中本隊失球 0 的場數）
  { code: 'csr', name: '零封率', icon: 'shield', format: 'percent', scope: ['member'], hex: true, derived: true }
].map(d => Object.freeze(d)) as StatDef[]);

/** 第二批保留代號（計畫書 §4.2）：還沒有資料來源，不得拿來存別的意思。 */
export const RESERVED_STAT_CODES: readonly string[] = Object.freeze(['pg', 'og', 'pks', 'si', 'pkw', 'apps']);

function storedCodes(scope: StatScope): string[] {
  // best 是俱樂部層級的「名次最小值」，由投影從各賽事卡片取最小，不加總
  return CLUB_STAT_REGISTRY.filter(d => !d.derived && d.scope.includes(scope) && d.code !== 'best').map(d => d.code);
}
/** 每場賽事貢獻與正本可加總的俱樂部代號（不含衍生值與 best）。 */
export const CLUB_SUM_CODES: readonly string[] = Object.freeze(storedCodes('club'));
/** 成員層級存的代號（不含衍生值）。 */
export const MEMBER_CODES: readonly string[] = Object.freeze(storedCodes('member'));

/**
 * 六軸設定清單（計畫書 §4.6；換軸只改這裡）。
 * 站長 2026-12-07 定案：零封率取代參賽賽事；非競技類不顯示勝率，以參賽賽事補上（取代計畫書原清單 comps/reg/g/gpa/disc/wr｜champ）。
 */
export const HEX_DEFAULT: readonly string[] = Object.freeze(['reg', 'g', 'gpa', 'disc', 'wr', 'csr']);
export const HEX_NON_COMPETITIVE: readonly string[] = Object.freeze(['reg', 'g', 'gpa', 'disc', 'comps', 'csr']);

/**
 * 衍生值（計畫書 §4.1、§4.4）。分母為 0 回 null（畫面不顯示、不畫六邊形），不回 0。
 * - wr：俱樂部 w／mp；成員 w／reg。0～100 整數（四捨五入）。
 * - gd：gf − ga。
 * - gpa：g／reg，小數 2 位。
 * - disc：clamp(round(100 − 50 ×（y＋3r）÷ reg), 0, 100)。
 * - csr：成員 cs／reg，0～100 整數（四捨五入）；沒有 cs 代號回 null。
 */
export function derivedStat(code: string, s: Record<string, number | undefined>, scope: StatScope): number | null {
  const n = (k: string) => (typeof s[k] === 'number' && Number.isFinite(s[k]) ? (s[k] as number) : 0);
  switch (code) {
    case 'wr': {
      const den = scope === 'club' ? n('mp') : n('reg');
      return den > 0 ? Math.round((n('w') * 100) / den) : null;
    }
    case 'gd':
      return n('gf') - n('ga');
    case 'gpa':
      return n('reg') > 0 ? Math.round((n('g') * 100) / n('reg')) / 100 : null;
    case 'csr':
      // 舊貢獻沒有 cs（第三期前算的）：回 null，不當 0（與前端 memberStat 一致，Flash 審 F3）
      if (scope !== 'member' || typeof s.cs !== 'number') return null;
      return n('reg') > 0 ? Math.round((n('cs') * 100) / n('reg')) : null;
    case 'disc': {
      if (n('reg') <= 0) return null;
      const v = Math.round(100 - (50 * (n('y') + 3 * n('r'))) / n('reg'));
      return Math.min(100, Math.max(0, v));
    }
    default:
      return null;
  }
}

// ── 路徑 ──────────────────────────────────────────────────────────────
/** asia-main：這個俱樂部在這場賽事的貢獻（伺服器寫，Rules 全拒）。 */
export const CONTRIB_COLLECTION = 'cpClubContrib';
/** asia-main：俱樂部摘要正本（含全部曾登錄 uid；伺服器寫，Rules 全拒）。 */
export const AGG_COLLECTION = 'cpClubAgg';
/** asia-main：髒標記（伺服器寫，含主 codebase；Rules 全拒）。 */
export const DIRTY_COLLECTION = 'cpClubDirty';
/** 主庫：俱樂部層級投影，所有人可 get（不含任何 uid）。 */
export const PUBLIC_COLLECTION = 'clubCompStats';
/** 主庫：成員數據投影，只有登入者可 get（顧問 §3.1365 第 3 點）。 */
export const MEMBERS_COLLECTION = 'clubCompMembers';

export const PROJ_SUFFIX = '__proj';
/** 俱樂部改運動：主 codebase 寫一筆，工作者分批展開成每場賽事的重算標記。 */
export const SPORT_SUFFIX = '__sport';
export const PROJECTION_SCHEMA = 1;

const CID_RE = /^cp_[A-Za-z0-9]{20}$/;
const TEAM_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function recomputeKey(teamId: string, cid: string): string {
  return `${teamId}__${cid}`;
}
export function projKey(teamId: string): string {
  return `${teamId}${PROJ_SUFFIX}`;
}

export function sportKey(teamId: string): string {
  return `${teamId}${SPORT_SUFFIX}`;
}

/** 解析標記文件 id；形狀不對回 null（觸發器直接略過）。 */
export function parseDirtyKey(key: string): { kind: 'cid'; teamId: string; cid: string } | { kind: 'proj' | 'sport'; teamId: string } | null {
  if (typeof key !== 'string') return null;
  if (key.endsWith(PROJ_SUFFIX)) {
    const teamId = key.slice(0, -PROJ_SUFFIX.length);
    return TEAM_ID_RE.test(teamId) ? { kind: 'proj', teamId } : null;
  }
  if (key.endsWith(SPORT_SUFFIX)) {
    const teamId = key.slice(0, -SPORT_SUFFIX.length);
    return TEAM_ID_RE.test(teamId) ? { kind: 'sport', teamId } : null;
  }
  const m = /^(.+)__(cp_[A-Za-z0-9]{20})$/.exec(key);
  if (!m || !TEAM_ID_RE.test(m[1]) || !CID_RE.test(m[2])) return null;
  return { kind: 'cid', teamId: m[1], cid: m[2] };
}

/**
 * 上線切點（計畫書 §3.6）：endedAt 早於這個時間的賽事整場不算（即使之後有變動）。不回填。
 * 部署當天改成實際上線時間（台北時間）；改了不會回頭重算已計入的賽事（只影響之後重算的那幾場）。
 */
export const CLUB_STATS_SINCE_MS = Date.parse('2026-12-07T00:00:00+08:00');

/** 投影卡片與進行中清單上限（計畫書 §3.2）。 */
export const COMPS_LIST_MAX = 20;
export const ACTIVE_LIST_MAX = 10;
/** 卡片上的賽事名稱最長字數（賽事名本來就限 60 字內，這裡只是保險）。 */
export const COMP_NAME_MAX = 60;
