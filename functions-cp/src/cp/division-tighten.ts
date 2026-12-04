/**
 * 收緊判定純函式（定稿 §4.2）：不 import firebase。
 * age／realName／rosterMax／rosterMin 四項收緊旗標 + entryNeedsFix 篩選未達新規則的隊伍。
 */
export interface DivisionRuleSnap {
  minAge: number | null;
  maxAge: number | null;
  requireRealName: boolean;
  rosterMin: number;
  rosterMax: number;
}

export interface TightenFlags {
  age: boolean;
  realName: boolean;
  rosterMax: boolean;
  rosterMin: boolean;
}

export function tightenFlags(old: DivisionRuleSnap, next: DivisionRuleSnap): TightenFlags {
  const oldHas = old.minAge != null || old.maxAge != null;
  const nextHas = next.minAge != null || next.maxAge != null;
  let age = false;
  if (nextHas) {
    if (!oldHas) age = true;
    else if (next.minAge != null && (old.minAge == null || next.minAge > old.minAge)) age = true;
    else if (next.maxAge != null && (old.maxAge == null || next.maxAge < old.maxAge)) age = true;
  }
  const realName = !old.requireRealName && next.requireRealName;
  const rosterMax = next.rosterMax < old.rosterMax;
  const rosterMin = next.rosterMin > old.rosterMin;
  return { age, realName, rosterMax, rosterMin };
}

export function anyTighten(f: TightenFlags): boolean {
  return f.age || f.realName || f.rosterMax || f.rosterMin;
}

export function entryNeedsFix(
  e: { rosterCount: number; rosterConfirmed: boolean }, f: TightenFlags,
  next: { rosterMin: number; rosterMax: number }, missingRealName: boolean
): boolean {
  if (e.rosterCount > next.rosterMax) return true;
  if (f.rosterMin && e.rosterConfirmed && e.rosterCount < next.rosterMin) return true;
  if (f.age && e.rosterCount > 0) return true;
  if (f.realName && missingRealName) return true;
  return false;
}
