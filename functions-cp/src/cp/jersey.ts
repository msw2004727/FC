import { bad } from './errors.js';

/** 背號解析（設計書 6.1，前後端同一份規格）：整數 0～999，或字串經 NFKC／trim／去一個開頭 # 後完整符合 1～3 位數字。 */
export function parseJersey(v: unknown): number | null {
  if (typeof v === 'number') {
    return Number.isInteger(v) && v >= 0 && v <= 999 ? v : null;
  }
  if (typeof v !== 'string') return null;
  let s = v.normalize('NFKC').trim();
  if (s.startsWith('#')) s = s.slice(1).trim();
  if (!/^[0-9]{1,3}$/.test(s)) return null;
  return parseInt(s, 10);
}

/** callable 輸入用背號解析：缺鍵回 undefined；null／空字串回 null；整數 0～999 回原值；其他丟 FIELD_RANGE。 */
export function numberInputOf(input: Record<string, unknown>): number | null | undefined {
  if (!Object.prototype.hasOwnProperty.call(input, 'number')) return undefined;
  const v = input.number;
  if (v === null || v === '') return null;
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 999) return v;
  throw bad('FIELD_RANGE', { field: 'number', min: 0, max: 999 });
}

/**
 * 依 toAdd 順序配俱樂部背號：俱樂部背號非 null 且未被佔用才寫入，否則該人寫 null。
 * used 會被複製，函式不修改傳入的集合；null 不佔號。
 */
export function pickClubNumbers(
  order: readonly string[],
  jerseyOf: (uid: string) => number | null,
  used: ReadonlySet<number>
): Array<number | null> {
  const taken = new Set(used);
  return order.map(uid => {
    const n = jerseyOf(uid);
    if (n !== null && !taken.has(n)) {
      taken.add(n);
      return n;
    }
    return null;
  });
}
