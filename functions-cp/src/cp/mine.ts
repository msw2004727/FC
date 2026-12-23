/**
 * cpMine/{uid}/items/{cid} 索引（§5.2：伺服器在建賽、報隊、登錄時寫；只存索引不存個資）。
 * roles 由這些來源推導：host（個人主辦，§3.251 (c) 取代 hostUid 查詢）、rep（自己報的隊）、
 * player（自己的名單）、scorer／referee（主辦指派的記分角色）、coHost（接受共同主辦邀請；沒帶時保留既有值）。
 * 全部移除時刪文件。沒有帶 scoreRoles 時保留文件上既有的記分角色，避免報隊、登錄把指派抹掉。
 */
import type { DocumentSnapshot, Transaction } from 'firebase-admin/firestore';
import { FieldValue, readDoc, readQuery, type CompDoc, type CpDeps } from './context.js';
import { categoryOf, sportTagOf } from './validate.js';

const SCORE_ORDER = ['scorer', 'referee'] as const;
export type ScoreRole = (typeof SCORE_ORDER)[number];

export interface MineChange {
  addHost?: boolean;
  removeHost?: boolean;
  addEntry?: string;
  removeEntry?: string;
  addPlayer?: string;
  removePlayer?: string;
  /** 有帶（含空陣列）就覆寫記分角色；沒帶則保留文件上的 scorer／referee。 */
  scoreRoles?: readonly ScoreRole[];
  /** 有帶就以傳入為準；沒帶則看既有快照 roles 是否含 coHost（報隊、登錄不得抹掉）。 */
  coHost?: boolean;
}

function scoreRolesOn(snap: DocumentSnapshot): ScoreRole[] {
  if (!snap.exists || !Array.isArray(snap.get('roles'))) return [];
  const found = new Set<string>();
  for (const r of snap.get('roles') as unknown[]) {
    if (r === 'scorer' || r === 'referee') found.add(r);
  }
  return SCORE_ORDER.filter(r => found.has(r));
}

/**
 * 讀（交易讀階段呼叫）→ 回傳寫入函式（寫階段呼叫）。comp 只取 name、firstMatchAt、category（缺值視為 league）、
 * sportTag（沒有就不寫這個鍵）、hidden（只有 true 才算下架；缺值＝未下架）。整份覆寫時帶 hidden，避免把下架扇出寫好的旗標洗掉（第 6 項設計書 §2.2 (a)）。
 * cpMine 只存 hidden 布林，不存下架原因與時間。
 */
export async function prepareMine(
  deps: CpDeps, tx: Transaction, uid: string, cid: string,
  comp: Pick<CompDoc, 'name' | 'firstMatchAt'> & { category?: unknown; hidden?: unknown; sportTag?: unknown }, ch: MineChange
): Promise<() => void> {
  const ref = deps.db.doc(`cpMine/${uid}/items/${cid}`);
  const snap: DocumentSnapshot = await readDoc(deps, tx, ref);
  let host = snap.exists && snap.get('host') === true;
  const entryIds = new Set<string>(snap.exists && Array.isArray(snap.get('entryIds')) ? snap.get('entryIds') : []);
  const plIds = new Set<string>(snap.exists && Array.isArray(snap.get('plIds')) ? snap.get('plIds') : []);
  if (ch.addHost) host = true;
  if (ch.removeHost) host = false;
  if (ch.addEntry) entryIds.add(ch.addEntry);
  if (ch.removeEntry) entryIds.delete(ch.removeEntry);
  if (ch.addPlayer) plIds.add(ch.addPlayer);
  if (ch.removePlayer) plIds.delete(ch.removePlayer);
  const score = ch.scoreRoles ? SCORE_ORDER.filter(r => ch.scoreRoles!.includes(r)) : scoreRolesOn(snap);
  // coHost 預設取既有快照，有傳以傳入為準；不設這步，報隊／登錄會抹掉共同主辦
  let coHost = snap.exists && Array.isArray(snap.get('roles'))
    && (snap.get('roles') as unknown[]).includes('coHost');
  if (ch.coHost !== undefined) coHost = ch.coHost;
  const roles = [
    ...(host ? ['host'] : []),
    ...(coHost ? ['coHost'] : []),
    ...(entryIds.size ? ['rep'] : []),
    ...(plIds.size ? ['player'] : []),
    ...score
  ];
  return () => {
    if (roles.length === 0) {
      if (snap.exists) tx.delete(ref);
      return;
    }
    tx.set(ref, {
      cid, name: comp.name, firstMatchAt: comp.firstMatchAt, category: categoryOf(comp), roles, host,
      ...(comp.sportTag != null ? { sportTag: sportTagOf(comp) } : {}),
      entryIds: [...entryIds], plIds: [...plIds], hidden: comp.hidden === true, updatedAt: FieldValue.serverTimestamp()
    });
  };
}

/** 扇出每批筆數（與原 host.ts syncMineIndex 相同）。 */
export const MINE_PATCH_BATCH = 50;

/**
 * 依伺服器資料推導可能持有本賽事 cpMine 索引的人：全部 staff（主辦、共同主辦、記分員、裁判）、
 * rosterPrivate.uid（球員）、entryPrivate.registeredByUid（報隊者）。去重。
 * 從 host.ts syncMineIndex 原樣搬來（第 6 項設計書 §2.2 (b)）；交易外讀，讀取錯誤照拋。
 */
export async function collectMineHolders(deps: CpDeps, cid: string): Promise<string[]> {
  const uids = new Set<string>();
  // 全部 staff（主辦，以及被指派或接受邀請的記分員／裁判都有 cpMine 索引）。原本只抓 roles 含 host，
  // 記分員的 cpMine 名稱與首場不會跟著改（與刪除時的孤兒同一原因，顧問 11-20 一起修）。
  const hs = await readQuery(deps, null, deps.db.collection(`competitions/${cid}/staff`).select());
  hs.docs.forEach(d => uids.add(d.id));
  const rp = await readQuery(deps, null, deps.db.collection(`competitions/${cid}/rosterPrivate`).select('uid'));
  rp.docs.forEach(d => { const u = d.get('uid'); if (typeof u === 'string' && u) uids.add(u); });
  const ep = await readQuery(deps, null, deps.db.collection(`competitions/${cid}/entryPrivate`).select('registeredByUid'));
  ep.docs.forEach(d => { const u = d.get('registeredByUid'); if (typeof u === 'string' && u) uids.add(u); });
  return [...uids];
}

export interface MinePatchResult {
  targets: number;
  updated: number;
  /** 沒有索引文件（NOT_FOUND）：不建文件，略過 */
  skipped: number;
  /** 其他錯誤：不中斷其餘批次 */
  failed: number;
}

function isNotFound(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return code === 5 || code === 'not-found';
}

/**
 * 把 patch 寫進每位持有者的 cpMine/{uid}/items/{cid}。每 MINE_PATCH_BATCH 筆平行一批、批與批依序。
 * 只用 update（文件不存在就失敗→算 skipped），絕不 set／create，不會替沒有索引的人建出文件。
 * 個別寫入錯誤不拋；收集持有者的讀取錯誤照拋（與原 syncMineIndex 相同）。
 */
export async function patchMineHolders(
  deps: CpDeps, cid: string, patch: Record<string, unknown>
): Promise<MinePatchResult> {
  return patchMineUids(deps, cid, await collectMineHolders(deps, cid), patch);
}

/**
 * 同 patchMineHolders，但名單由呼叫端給（deleteCompetition 收尾名單與扇出共用同一份，不重讀；刪除鎖定扇出設計 §2.2）。
 * 只 update、每 MINE_PATCH_BATCH 筆一批；個別寫入錯誤不拋。
 */
export async function patchMineUids(
  deps: CpDeps, cid: string, list: readonly string[], patch: Record<string, unknown>
): Promise<MinePatchResult> {
  const out: MinePatchResult = { targets: list.length, updated: 0, skipped: 0, failed: 0 };
  for (let i = 0; i < list.length; i += MINE_PATCH_BATCH) {
    await Promise.all(list.slice(i, i + MINE_PATCH_BATCH).map(async u => {
      try {
        await deps.db.doc(`cpMine/${u}/items/${cid}`).update(patch);
        out.updated++;
      } catch (e) {
        if (isNotFound(e)) out.skipped++;
        else out.failed++;
      }
    }));
  }
  return out;
}
