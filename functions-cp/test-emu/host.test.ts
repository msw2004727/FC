/**
 * cpHost（模擬器）：內部期閘門、強制 internal、建賽限制、冒名、編輯、發布、狀態、刪除、刪除鎖定時扇出 cpMine hidden（第 6 項乙）。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { adminDb } from '../test-rules/_harness.js';
import { handleCpEntry } from '../src/cp/entry.js';
import { HOST_QUOTA, handleCpHost } from '../src/cp/host.js';
import {
  ADMIN, DAY, MAIN, STRANGER, TESTER, TESTER2, TESTER3, alignQuota, call, createInput, fails, makeDeps, ok, resetAll, setBannedWords
} from './_cp.js';

type Created = { cid: string; dvIds: string[] };
const create = (who = TESTER, over: Record<string, unknown> = {}) =>
  ok<Created>(call(handleCpHost, who, createInput(over)));

describe('內部期閘門（§12.2 a、b）', () => {
  beforeEach(() => resetAll());

  it('一般會員任何動作都被擋', async () => {
    await fails(call(handleCpHost, STRANGER, createInput()), 'INTERNAL_PERIOD', 'permission-denied');
    await fails(call(handleCpEntry, STRANGER, { action: 'registerEntry', cid: 'cp_' + 'a'.repeat(20) }), 'INTERNAL_PERIOD');
  });
  it('cpConfig/launch 不存在時 fail-closed', async () => {
    await adminDb().doc('cpConfig/launch').delete();
    await fails(call(handleCpHost, STRANGER, createInput()), 'INTERNAL_PERIOD');
  });
  it('isPublic 不是 true（字串 "true"）仍視為內部期', async () => {
    await adminDb().doc('cpConfig/launch').set({ isPublic: 'true' });
    await fails(call(handleCpHost, STRANGER, createInput()), 'INTERNAL_PERIOD');
  });
  it('測試者與管理員可建賽，內部期一律 internal（用戶端不能指定）', async () => {
    const a = await create(TESTER);
    const b = await create(ADMIN);
    for (const { cid } of [a, b]) {
      const d = (await adminDb().doc(`competitions/${cid}`).get()).data()!;
      expect(d.visibility).toBe('internal');
      expect(d.status).toBe('draft');
      expect(d.endedAt).toBeNull();
    }
    await fails(call(handleCpHost, TESTER, createInput({ visibility: 'public' })), 'UNKNOWN_FIELD');
  });
  it('對外後新賽事為 public；內部賽事仍只限管理員與測試者', async () => {
    const internal = await create(TESTER);
    await adminDb().doc('cpConfig/launch').set({ isPublic: true });
    const pub = await create(STRANGER);
    expect((await adminDb().doc(`competitions/${pub.cid}`).get()).get('visibility')).toBe('public');
    // 把 stranger 設成內部賽事的主辦也一樣被擋（防繞過）
    await adminDb().doc(`competitions/${internal.cid}/staff/stranger`).set({ roles: ['host'], matchIds: [] });
    await fails(call(handleCpHost, STRANGER, { action: 'publish', cid: internal.cid }), 'INTERNAL_COMPETITION');
  });
});

describe('建賽與冒名（§5.4、§5.5）', () => {
  beforeEach(() => resetAll());

  it('個人主辦顯示名預設帶主站顯示名；管理員設定禁用字後擋名稱與顯示名；預設空清單不擋', async () => {
    await create(ADMIN, { name: '台北市足球協會盃' });
    await setBannedWords();
    const { cid } = await create(TESTER);
    expect((await adminDb().doc(`competitions/${cid}`).get()).get('hostDisplay')).toBe('代表乙');
    await fails(call(handleCpHost, TESTER, createInput({ name: '台北市足球協會盃' })), 'BANNED_WORD');
    await fails(call(handleCpHost, TESTER, createInput({ hostDisplay: 'Official 主辦' })), 'BANNED_WORD');
  });
  it('集團主辦本期拒絕', async () => {
    await fails(call(handleCpHost, TESTER, createInput({ hostType: 'group' })), 'HOST_TYPE_NOT_SUPPORTED');
  });
  it('個人主辦不可帶繳費說明；俱樂部可', async () => {
    await fails(call(handleCpHost, TESTER, createInput({ feeNote: '每隊 500' })), 'FEE_NOTE_NOT_ALLOWED');
    const { cid } = await create(TESTER, { hostType: 'club', hostTeamId: 'club_a', feeNote: '每隊 500' });
    const d = (await adminDb().doc(`competitions/${cid}`).get()).data()!;
    expect(d.feeNote).toBe('每隊 500');
    expect(d.hostDisplay).toBe('甲隊足球俱樂部');
    expect(d.hostTeamId).toBe('club_a');
  });
  it('俱樂部主辦：非代表被拒、不能自訂顯示名、鏡像缺名稱時提示同步中', async () => {
    await fails(call(handleCpHost, TESTER2, createInput({ hostType: 'club', hostTeamId: 'club_a' })), 'NOT_CLUB_REP');
    await fails(call(handleCpHost, TESTER, createInput({ hostType: 'club', hostTeamId: 'club_a', hostDisplay: '假名' })), 'UNKNOWN_FIELD');
    await fails(call(handleCpHost, TESTER, createInput({ hostType: 'club', hostTeamId: 'club_noname' })), 'CLUB_SYNC_PENDING');
    await fails(call(handleCpHost, TESTER, createInput({ hostType: 'club', hostTeamId: 'club_none' })), 'NOT_CLUB_REP');
    await fails(call(handleCpHost, TESTER, createInput({ hostType: 'club', hostTeamId: '../x' })), 'BAD_ID');
  });
  it(`個人主辦同時進行中 ≤ ${HOST_QUOTA.personalActiveMax}；刪除或取消後釋出名額`, async () => {
    const a = await create(TESTER);
    const b = await create(TESTER);
    await fails(call(handleCpHost, TESTER, createInput()), 'HOST_QUOTA_ACTIVE', 'resource-exhausted');
    // 草稿不能取消（只能刪除）；刪一場後可再建
    await ok(call(handleCpHost, TESTER, { action: 'delete', cid: a.cid }));
    await create(TESTER);
    // 30 天新建已用 3 次（30 天上限先判斷）
    await fails(call(handleCpHost, TESTER, createInput()), 'HOST_QUOTA_30D');
    // 30 天新建已用 3 次：取消釋出「進行中」名額，但第 4 次新建仍被 30 天上限擋下
    await ok(call(handleCpHost, TESTER, { action: 'publish', cid: b.cid }));
    await ok(call(handleCpHost, TESTER, { action: 'setStatus', cid: b.cid, status: 'cancelled', reason: '人數不足取消' }));
    await fails(call(handleCpHost, TESTER, createInput()), 'HOST_QUOTA_30D');
    // 31 天後 30 天上限解除：進行中只剩 1 場草稿（取消的不計）→ 可建
    await ok(call(handleCpHost, TESTER, createInput({
      regOpenAt: Date.now() + 30 * DAY, regCloseAt: Date.now() + 40 * DAY,
      firstMatchAt: Date.now() + 50 * DAY, lastMatchAt: Date.now() + 51 * DAY
    }), makeDeps(31 * DAY)));
  });
  it(`個人主辦 30 天新建 ≤ ${HOST_QUOTA.personalCreates30dMax}（刪除不退名額）`, async () => {
    for (let i = 0; i < 3; i++) {
      const c = await create(TESTER);
      await ok(call(handleCpHost, TESTER, { action: 'delete', cid: c.cid }));
    }
    await fails(call(handleCpHost, TESTER, createInput()), 'HOST_QUOTA_30D', 'resource-exhausted');
    // 31 天後恢復
    await ok(call(handleCpHost, TESTER, createInput({
      regOpenAt: Date.now() + 30 * DAY, regCloseAt: Date.now() + 40 * DAY,
      firstMatchAt: Date.now() + 50 * DAY, lastMatchAt: Date.now() + 51 * DAY
    }), makeDeps(31 * DAY)));
  });
  it(`俱樂部同時進行中 ≤ ${HOST_QUOTA.clubActiveMax}；已結束不計`, async () => {
    const db = adminDb();
    const b = db.batch();
    for (let i = 0; i < HOST_QUOTA.clubActiveMax; i++) {
      b.set(db.doc(`competitions/cp_q${String(i).padStart(19, '0')}`), {
        hostType: 'club', hostTeamId: 'club_a', hostUid: 'x', status: i % 2 ? 'published' : 'draft', endedAt: null
      });
    }
    await b.commit();
    await fails(call(handleCpHost, TESTER, createInput({ hostType: 'club', hostTeamId: 'club_a' })), 'CLUB_QUOTA_ACTIVE');
    await db.doc(`competitions/cp_q${'0'.repeat(19)}`).update({ endedAt: new Date() });
    await create(TESTER, { hostType: 'club', hostTeamId: 'club_a' });
  });
  it('管理員不受建賽限制', async () => {
    for (let i = 0; i < 4; i++) await create(ADMIN);
  });
});

describe('編輯、發布、狀態', () => {
  let cid = '';
  let dvId = '';
  beforeEach(async () => {
    await resetAll();
    const c = await create(TESTER);
    cid = c.cid; dvId = c.dvIds[0];
  });

  it('只有主辦／共同主辦可編輯；共同主辦來自 staff.roles', async () => {
    await fails(call(handleCpHost, TESTER2, { action: 'update', cid, name: '新名稱盃' }), 'NOT_HOST');
    await adminDb().doc(`competitions/${cid}/staff/tester2`).set({ roles: ['coHost'], matchIds: [] });
    await ok(call(handleCpHost, TESTER2, { action: 'update', cid, name: '新名稱盃' }));
    const d = (await adminDb().doc(`competitions/${cid}`).get()).data()!;
    expect(d.name).toBe('新名稱盃');
    expect(d.stateVersion).toBe(2);
  });
  it('時間要四個一起改；多帶鍵與禁用字被拒；沒有變更被拒', async () => {
    await fails(call(handleCpHost, TESTER, { action: 'update', cid, regCloseAt: Date.now() + 5 * DAY }), 'SCHEDULE_ALL_REQUIRED');
    await fails(call(handleCpHost, TESTER, { action: 'update', cid, hostUid: 'tester2' }), 'UNKNOWN_FIELD');
    await setBannedWords();
    await fails(call(handleCpHost, TESTER, { action: 'update', cid, name: '官方盃' }), 'BANNED_WORD');
    await fails(call(handleCpHost, TESTER, { action: 'update', cid }), 'NOTHING_TO_UPDATE');
  });
  it('組別：新增、更新、刪除；有報隊時不能刪、不能改人制（年齡與真名改走收緊流程）、上限不能低於已核准', async () => {
    await ok(call(handleCpHost, TESTER, { action: 'update', cid, divisions: [
      { dvId, name: '成人組', playersOnField: 5, maxTeams: 6, rosterMin: 1, rosterMax: 5 },
      { name: '青少年組', playersOnField: 5, maxTeams: 4, rosterMin: 1, rosterMax: 5, minAge: 12, maxAge: 15 }
    ] }));
    const divs = await adminDb().collection(`competitions/${cid}/divisions`).orderBy('order').get();
    expect(divs.docs.map(d => d.get('name'))).toEqual(['成人組', '青少年組']);
    expect(divs.docs[1].get('requireRealName')).toBe(true);
    await adminDb().doc(`competitions/${cid}/divisions/${dvId}`).update({ entryCount: 1, approvedCount: 1 });
    await fails(call(handleCpHost, TESTER, { action: 'update', cid, divisions: [
      { dvId: divs.docs[1].id, name: '青少年組', playersOnField: 5, maxTeams: 4, rosterMin: 1, rosterMax: 5, minAge: 12, maxAge: 15 }
    ] }), 'DIVISION_HAS_ENTRIES');
    await fails(call(handleCpHost, TESTER, { action: 'update', cid, divisions: [
      { dvId, name: '成人組', playersOnField: 7, maxTeams: 6, rosterMin: 1, rosterMax: 8 }
    ] }), 'DIVISION_RULES_LOCKED');
    await adminDb().doc(`competitions/${cid}/divisions/${dvId}`).update({ approvedCount: 3 });
    await fails(call(handleCpHost, TESTER, { action: 'update', cid, divisions: [
      { dvId, name: '成人組', playersOnField: 5, maxTeams: 2, rosterMin: 1, rosterMax: 5 }
    ] }), 'DIVISION_BELOW_APPROVED');
    await fails(call(handleCpHost, TESTER, { action: 'update', cid, divisions: [
      { dvId: 'dv_' + 'z'.repeat(20), name: '成人組', playersOnField: 5, maxTeams: 6, rosterMin: 1, rosterMax: 5 }
    ] }), 'BAD_ID');
  });
  it('發布：草稿才能發布；報名已截止不能發布', async () => {
    await fails(call(handleCpHost, TESTER, { action: 'publish', cid }, makeDeps(11 * DAY)), 'REG_CLOSED');
    await ok(call(handleCpHost, TESTER, { action: 'publish', cid }));
    expect((await adminDb().doc(`competitions/${cid}`).get()).get('status')).toBe('published');
    await fails(call(handleCpHost, TESTER, { action: 'publish', cid }), 'NOT_DRAFT');
  });
  it('延期與取消必填原因；延期可恢復；取消後不能恢復或編輯', async () => {
    await fails(call(handleCpHost, TESTER, { action: 'setStatus', cid, status: 'postponed', reason: '下雨延期' }), 'STATUS_TRANSITION');
    await ok(call(handleCpHost, TESTER, { action: 'publish', cid }));
    await fails(call(handleCpHost, TESTER, { action: 'setStatus', cid, status: 'postponed' }), 'FIELD_REQUIRED');
    await ok(call(handleCpHost, TESTER, { action: 'setStatus', cid, status: 'postponed', reason: '颱風延期' }));
    await ok(call(handleCpHost, TESTER, { action: 'setStatus', cid, status: 'published' }));
    await ok(call(handleCpHost, TESTER, { action: 'setStatus', cid, status: 'cancelled', reason: '場地無法使用' }));
    const d = (await adminDb().doc(`competitions/${cid}`).get()).data()!;
    expect(d.status).toBe('cancelled');
    expect(d.statusReason).toBe('場地無法使用');
    await fails(call(handleCpHost, TESTER, { action: 'setStatus', cid, status: 'published' }), 'STATUS_TRANSITION');
    await fails(call(handleCpHost, TESTER, { action: 'update', cid, name: '再改盃' }), 'COMPETITION_CLOSED');
  });
  it('每個寫入動作都留稽核，稽核不含 uid 原文', async () => {
    await ok(call(handleCpHost, TESTER, { action: 'publish', cid }));
    const audits = await adminDb().collection(`competitions/${cid}/audits`).get();
    expect(audits.docs.map(d => d.get('action')).sort()).toEqual(['create', 'publish']);
    for (const d of audits.docs) expect(JSON.stringify(d.data())).not.toContain('tester');
  });
});

describe('刪除（§6.1 必修 7）', () => {
  beforeEach(() => resetAll());

  it('首場前主辦（含俱樂部其他代表）可刪，連同子集合與 cpMine，頂層留稽核', async () => {
    const { cid, dvIds } = await create(TESTER, { hostType: 'club', hostTeamId: 'club_a' });
    await ok(call(handleCpHost, TESTER, { action: 'publish', cid }));
    const { enId } = await ok<{ enId: string }>(call(handleCpEntry, TESTER, { action: 'registerEntry', cid, dvId: dvIds[0], teamId: 'club_a' }));
    await ok(call(handleCpEntry, TESTER2, { action: 'joinRoster', cid, enId, number: 9, privacyAck: true }));
    expect((await adminDb().doc(`cpMine/tester2/items/${cid}`).get()).exists).toBe(true);
    // 非代表的俱樂部成員不能刪；俱樂部其他代表（非 hostUid）屬主辦（§5.1），可刪
    await fails(call(handleCpHost, TESTER2, { action: 'delete', cid }), 'NOT_PRIMARY_HOST');
    await adminDb().doc('cpClubs/club_a').update({ repUids: ['tester', 'tester3'] });
    await ok(call(handleCpHost, TESTER3, { action: 'delete', cid }));
    expect((await adminDb().doc(`competitions/${cid}`).get()).exists).toBe(false);
    expect((await adminDb().collection(`competitions/${cid}/rosterPrivate`).get()).size).toBe(0);
    expect((await adminDb().collection(`competitions/${cid}/divisions`).get()).size).toBe(0);
    expect((await adminDb().doc(`cpMine/tester2/items/${cid}`).get()).exists).toBe(false);
    expect((await adminDb().doc(`cpMine/tester/items/${cid}`).get()).exists).toBe(false);
    const audit = await adminDb().doc(`cpAudits/del_${cid}`).get();
    expect(audit.get('action')).toBe('deleteCompetition');
    expect(JSON.stringify(audit.data())).not.toContain('tester');
  });
  it('顧問 11-20：記分員／裁判的 cpMine 索引在改名時跟著更新、刪除時一併清除（原本只處理主辦，會留孤兒）', async () => {
    const { cid } = await create(TESTER);
    const db = adminDb();
    await db.doc(`competitions/${cid}/staff/tester3`).set({ roles: ['scorer'], matchIds: [], expiresAt: null, memberNo: 2 });
    await db.doc(`cpMine/tester3/items/${cid}`).set({ cid, name: '【測試】週末盃', roles: ['scorer'], host: false, entryIds: [], plIds: [] });
    await ok(call(handleCpHost, TESTER, { action: 'update', cid, name: '記分員同步盃' }));
    expect((await db.doc(`cpMine/tester3/items/${cid}`).get()).get('name')).toBe('記分員同步盃');
    await ok(call(handleCpHost, TESTER, { action: 'delete', cid }));
    expect((await db.doc(`cpMine/tester3/items/${cid}`).get()).exists).toBe(false);
    expect((await db.doc(`cpMine/tester/items/${cid}`).get()).exists).toBe(false);
    expect((await db.doc(`competitions/${cid}`).get()).exists).toBe(false);
  });
  it('共同主辦不能刪；首場後主辦只能取消、管理員可刪', async () => {
    const { cid } = await create(TESTER);
    await adminDb().doc(`competitions/${cid}/staff/tester2`).set({ roles: ['coHost'], matchIds: [] });
    await fails(call(handleCpHost, TESTER2, { action: 'delete', cid }), 'NOT_PRIMARY_HOST');
    await fails(call(handleCpHost, TESTER, { action: 'delete', cid }, makeDeps(25 * DAY)), 'DELETE_AFTER_START');
    await ok(call(handleCpHost, ADMIN, { action: 'delete', cid }, makeDeps(25 * DAY)));
  });
  it('不存在的賽事回 not-found；id 形狀錯回 BAD_ID', async () => {
    await fails(call(handleCpHost, TESTER, { action: 'delete', cid: 'cp_' + 'n'.repeat(20) }), 'COMPETITION_NOT_FOUND', 'not-found');
    await fails(call(handleCpHost, TESTER, { action: 'delete', cid: 'cp_../x' }), 'BAD_ID');
  });
});

describe('刪除的封鎖與重跑、下架後的狀態變更', () => {
  beforeEach(() => resetAll());

  it('刪除中途失敗：根文件已下架並標 deletingAt，並行報隊被擋；重跑保留第一次稽核', async () => {
    const { cid, dvIds } = await create(TESTER, { hostType: 'club', hostTeamId: 'club_a' });
    await ok(call(handleCpHost, TESTER, { action: 'publish', cid }));
    // 模擬「第 1 步已完成、後續失敗」：只做交易那一段（下架＋稽核）
    await adminDb().doc(`competitions/${cid}`).update({ hidden: true, deletingAt: new Date() });
    await adminDb().doc(`cpAudits/del_${cid}`).set({ action: 'deleteCompetition', cid, retries: 0, actor: 'first' });
    await fails(call(handleCpEntry, TESTER, { action: 'registerEntry', cid, dvId: dvIds[0], teamId: 'club_a' }), 'COMPETITION_HIDDEN');
    await ok(call(handleCpHost, TESTER, { action: 'delete', cid }));
    const audit = (await adminDb().doc(`cpAudits/del_${cid}`).get()).data()!;
    expect(audit.actor).toBe('first');
    expect(audit.retries).toBe(1);
    expect((await adminDb().doc(`competitions/${cid}`).get()).exists).toBe(false);
  });
  it('下架期間主辦不能改狀態，管理員可以', async () => {
    const { cid } = await create(TESTER);
    await ok(call(handleCpHost, TESTER, { action: 'publish', cid }));
    await adminDb().doc(`competitions/${cid}`).update({ hidden: true });
    await fails(call(handleCpHost, TESTER, { action: 'setStatus', cid, status: 'cancelled', reason: '主辦自行取消' }), 'COMPETITION_HIDDEN');
    await ok(call(handleCpHost, ADMIN, { action: 'setStatus', cid, status: 'cancelled', reason: '管理員處理' }));
  });
});

describe('Opus 終審退修：開賽後與已有名單的時程、下架時的刪除', () => {
  beforeEach(() => resetAll());
  const sched = (firstOffsetDays: number) => {
    const now = Date.now();
    return { regOpenAt: now - 2 * DAY, regCloseAt: now + 5 * DAY, firstMatchAt: now + firstOffsetDays * DAY, lastMatchAt: now + (firstOffsetDays + 1) * DAY };
  };

  it('首場後主辦不能改時程（不能挪到未來再刪），管理員可以', async () => {
    const { cid } = await create(TESTER);
    const later = makeDeps(25 * DAY);
    const now = Date.now();
    const future = { regOpenAt: now, regCloseAt: now + 30 * DAY, firstMatchAt: now + 40 * DAY, lastMatchAt: now + 41 * DAY };
    await fails(call(handleCpHost, TESTER, { action: 'update', cid, ...future }, later), 'COMPETITION_STARTED');
    await fails(call(handleCpHost, TESTER, { action: 'delete', cid }, later), 'DELETE_AFTER_START');
    await ok(call(handleCpHost, ADMIN, { action: 'update', cid, ...future }, later));
  });
  it('首場前主辦不能把首場改到過去', async () => {
    const { cid } = await create(TESTER);
    const now = Date.now();
    await fails(call(handleCpHost, TESTER, { action: 'update', cid, regOpenAt: now - 5 * DAY, regCloseAt: now - 3 * DAY, firstMatchAt: now - DAY, lastMatchAt: now + DAY }), 'SCHEDULE_PAST');
  });
  it('有名單後首場日期仍可改（延期），年齡基準日固定在第一筆名單時（§3.251 F2）', async () => {
    const { cid, dvIds } = await create(TESTER, { hostType: 'club', hostTeamId: 'club_a' });
    await ok(call(handleCpHost, TESTER, { action: 'update', cid, ...sched(25) }));
    await ok(call(handleCpHost, TESTER, { action: 'publish', cid }));
    const { enId } = await ok<{ enId: string }>(call(handleCpEntry, TESTER, { action: 'registerEntry', cid, dvId: dvIds[0], teamId: 'club_a' }));
    const before = (await adminDb().doc(`competitions/${cid}`).get()).data()!;
    expect(before.ageBasisAt).toBeNull();
    await ok(call(handleCpEntry, TESTER2, { action: 'joinRoster', cid, enId, number: 5, privacyAck: true }));
    const basis = (await adminDb().doc(`competitions/${cid}`).get()).get('ageBasisAt').toMillis();
    expect(basis).toBe(before.firstMatchAt.toMillis());
    // 首場前主辦可延期；基準日不變
    await ok(call(handleCpHost, TESTER, { action: 'update', cid, ...sched(40) }));
    const after = (await adminDb().doc(`competitions/${cid}`).get()).data()!;
    expect(after.firstMatchAt.toMillis()).toBeGreaterThan(basis);
    expect(after.ageBasisAt.toMillis()).toBe(basis);
    // 第二筆名單不會改寫基準日
    await ok(call(handleCpEntry, TESTER, { action: 'joinRoster', cid, enId, number: 6, privacyAck: true }));
    expect((await adminDb().doc(`competitions/${cid}`).get()).get('ageBasisAt').toMillis()).toBe(basis);
  });
  it('名單鎖定後管理員仍可延期首場（不再被名單鎖擋）', async () => {
    const { cid } = await create(TESTER);
    await ok(call(handleCpHost, TESTER, { action: 'publish', cid }));
    await alignQuota(cid);
    await ok(call(handleCpEntry, TESTER, { action: 'lockRosters', cid }));
    await ok(call(handleCpHost, ADMIN, { action: 'update', cid, ...sched(45) }, makeDeps(25 * DAY)));
  });
  it('下架中主辦不能刪除與鎖定名單（保留檢舉證據），管理員可以', async () => {
    const { cid } = await create(TESTER);
    await ok(call(handleCpHost, TESTER, { action: 'publish', cid }));
    await adminDb().doc(`competitions/${cid}`).update({ hidden: true });
    await fails(call(handleCpHost, TESTER, { action: 'delete', cid }), 'COMPETITION_HIDDEN');
    await fails(call(handleCpEntry, TESTER, { action: 'lockRosters', cid }), 'COMPETITION_HIDDEN');
    await alignQuota(cid);
    await ok(call(handleCpEntry, ADMIN, { action: 'lockRosters', cid }));
    await ok(call(handleCpHost, ADMIN, { action: 'delete', cid }));
  });
  it('有已拒絕的報隊時不能刪組別（避免孤兒）', async () => {
    const { cid, dvIds } = await create(TESTER, { hostType: 'club', hostTeamId: 'club_a', divisions: [
      { name: '甲組', playersOnField: 5, maxTeams: 4, rosterMin: 1, rosterMax: 5 },
      { name: '乙組', playersOnField: 5, maxTeams: 4, rosterMin: 1, rosterMax: 5 }
    ] });
    await ok(call(handleCpHost, TESTER, { action: 'publish', cid }));
    const { enId } = await ok<{ enId: string }>(call(handleCpEntry, TESTER, { action: 'registerEntry', cid, dvId: dvIds[1], teamId: 'club_a' }));
    await ok(call(handleCpEntry, TESTER, { action: 'reviewEntry', cid, enId, decision: 'reject', reason: '名額已滿' }));
    await fails(call(handleCpHost, TESTER, { action: 'update', cid, divisions: [
      { dvId: dvIds[0], name: '甲組', playersOnField: 5, maxTeams: 4, rosterMin: 1, rosterMax: 5 }
    ] }), 'DIVISION_HAS_ENTRIES');
  });
  it('主站顯示名含禁用字時主辦名退回「主辦」，不報使用者沒送的欄位', async () => {
    await setBannedWords();
    await adminDb(MAIN).doc('users/tester').update({ displayName: '官方小編' });
    const { cid } = await create(TESTER);
    expect((await adminDb().doc(`competitions/${cid}`).get()).get('hostDisplay')).toBe('主辦');
  });
});

describe('§3.251 (a)(c)：主文件不放建立者 uid、俱樂部只認目前代表', () => {
  beforeEach(() => resetAll());

  it('個人主辦：主文件沒有 hostUid；staff host 與 cpMine host 索引；刪除時一併清除', async () => {
    const { cid } = await create(TESTER);
    const root = (await adminDb().doc(`competitions/${cid}`).get()).data()!;
    expect('hostUid' in root).toBe(false);
    expect(JSON.stringify(root)).not.toContain('tester');
    expect((await adminDb().doc(`competitions/${cid}/staff/tester`).get()).get('roles')).toEqual(['host']);
    const mine = (await adminDb().doc(`cpMine/tester/items/${cid}`).get()).data()!;
    expect(mine).toMatchObject({ cid, roles: ['host'], host: true });
    await ok(call(handleCpHost, TESTER, { action: 'delete', cid }));
    expect((await adminDb().doc(`cpMine/tester/items/${cid}`).get()).exists).toBe(false);
  });
  it('俱樂部主辦：不寫 staff、不寫 cpMine；建立者被撤換代表後不能編輯、刪除；新代表可以', async () => {
    const { cid } = await create(TESTER, { hostType: 'club', hostTeamId: 'club_a' });
    expect((await adminDb().doc(`competitions/${cid}/staff/tester`).get()).exists).toBe(false);
    expect((await adminDb().doc(`cpMine/tester/items/${cid}`).get()).exists).toBe(false);
    await adminDb().doc('cpClubs/club_a').update({ repUids: ['tester3'] });
    await fails(call(handleCpHost, TESTER, { action: 'update', cid, name: '前代表改名盃' }), 'NOT_HOST');
    await fails(call(handleCpHost, TESTER, { action: 'delete', cid }), 'NOT_PRIMARY_HOST');
    await ok(call(handleCpHost, TESTER3, { action: 'update', cid, name: '新代表改名盃' }));
    await ok(call(handleCpHost, TESTER3, { action: 'delete', cid }));
  });
  it('共同主辦可編輯但不能刪（staff coHost）', async () => {
    const { cid } = await create(TESTER);
    await adminDb().doc(`competitions/${cid}/staff/tester2`).set({ roles: ['coHost'], matchIds: [] });
    await ok(call(handleCpHost, TESTER2, { action: 'update', cid, name: '共同主辦改名盃' }));
    await fails(call(handleCpHost, TESTER2, { action: 'delete', cid }), 'NOT_PRIMARY_HOST');
  });
});

describe('站長 11-18：場地地圖、每組報名費', () => {
  beforeEach(() => resetAll());

  it('場地存地圖欄位、組別存每隊報名費；有報隊後不能改報名費（俱樂部主辦不寫 staff）', async () => {
    const { cid, dvIds } = await create(TESTER, {
      hostType: 'club', hostTeamId: 'club_a',
      venues: [{ name: '示範公園 1 號場', address: '台北市', lat: 25.03, lng: 121.56, mapPlaceId: 'ChIJdemo' }],
      divisions: [{ name: '成人組', playersOnField: 5, maxTeams: 4, rosterMin: 1, rosterMax: 5, feePerTeam: 1500 }]
    });
    const root = (await adminDb().doc(`competitions/${cid}`).get()).data()!;
    expect(root.venues[0]).toMatchObject({ lat: 25.03, lng: 121.56, mapPlaceId: 'ChIJdemo', mapProvider: 'google' });
    expect((await adminDb().doc(`competitions/${cid}/divisions/${dvIds[0]}`).get()).get('feePerTeam')).toBe(1500);
    expect((await adminDb().doc(`competitions/${cid}/staff/tester`).get()).exists).toBe(false);
    await ok(call(handleCpHost, TESTER, { action: 'publish', cid }));
    await ok(call(handleCpEntry, TESTER, { action: 'registerEntry', cid, dvId: dvIds[0], teamId: 'club_a' }));
    await fails(call(handleCpHost, TESTER, { action: 'update', cid, divisions: [
      { dvId: dvIds[0], name: '成人組', playersOnField: 5, maxTeams: 4, rosterMin: 1, rosterMax: 5, feePerTeam: 2000 }
    ] }), 'DIVISION_RULES_LOCKED');
  });
  it('個人主辦 staff 為 host', async () => {
    const { cid } = await create(TESTER);
    expect((await adminDb().doc(`competitions/${cid}/staff/tester`).get()).get('roles')).toEqual(['host']);
  });
});

describe('施工卡 CP-PO-03：刪除限制與新順序', () => {
  beforeEach(() => resetAll());

  it('非管理員：首場時間未到，但有一場 confirmed／live → DELETE_AFTER_START；管理員不受限', async () => {
    const { cid } = await create(TESTER);
    const mtId = 'mt_' + 'x'.repeat(20);
    await adminDb().doc(`competitions/${cid}/matches/${mtId}`).set({ status: 'confirmed', divisionId: 'dv_x' });
    await fails(call(handleCpHost, TESTER, { action: 'delete', cid }), 'DELETE_AFTER_START', 'failed-precondition');
    await adminDb().doc(`competitions/${cid}/matches/${mtId}`).update({ status: 'live' });
    await fails(call(handleCpHost, TESTER, { action: 'delete', cid }), 'DELETE_AFTER_START');
    await ok(call(handleCpHost, ADMIN, { action: 'delete', cid }));
    expect((await adminDb().doc(`competitions/${cid}`).get()).exists).toBe(false);
  });

  it('非管理員：endedAt 有值、首場時間未到 → DELETE_AFTER_START', async () => {
    const { cid } = await create(TESTER);
    await adminDb().doc(`competitions/${cid}`).update({ endedAt: new Date(), endedBy: 'host' });
    await fails(call(handleCpHost, TESTER, { action: 'delete', cid }), 'DELETE_AFTER_START');
  });

  it('刪除成功後：cpLineThrottle 清掉、個人主辦 activeCids 不含 cid、recentCreates 不變、cpMine 清掉', async () => {
    const { cid } = await create(TESTER);
    await adminDb().doc(`cpLineThrottle/c_${cid}`).set({ createdAt: new Date() });
    const quotaBefore = (await adminDb().doc('cpHostQuota/tester').get()).data()!;
    expect((quotaBefore.activeCids as string[]).includes(cid)).toBe(true);
    const recentBefore = (quotaBefore.recentCreates as unknown[]).length;
    expect((await adminDb().doc(`cpMine/tester/items/${cid}`).get()).exists).toBe(true);
    await ok(call(handleCpHost, TESTER, { action: 'delete', cid }));
    expect((await adminDb().doc(`cpLineThrottle/c_${cid}`).get()).exists).toBe(false);
    const quotaAfter = (await adminDb().doc('cpHostQuota/tester').get()).data()!;
    expect(((quotaAfter.activeCids as string[]) ?? []).includes(cid)).toBe(false);
    expect((quotaAfter.recentCreates as unknown[]).length).toBe(recentBefore);
    expect((await adminDb().doc(`cpMine/tester/items/${cid}`).get()).exists).toBe(false);
  });

  it('recursiveDelete 失敗：不清 cpMine，主辦仍看得到、可重跑', async () => {
    const { cid } = await create(TESTER);
    expect((await adminDb().doc(`cpMine/tester/items/${cid}`).get()).exists).toBe(true);
    const base = makeDeps();
    const wrappedDb = new Proxy(base.db, {
      get(t, k): unknown {
        if (k === 'recursiveDelete') return async () => { throw new Error('boom'); };
        const v = (t as unknown as Record<string | symbol, unknown>)[k];
        return typeof v === 'function' ? (v as Function).bind(t) : v;
      }
    });
    const deps = { ...base, db: wrappedDb };
    await fails(call(handleCpHost, TESTER, { action: 'delete', cid }, deps), 'INTERNAL', 'internal');
    expect((await adminDb().doc(`cpMine/tester/items/${cid}`).get()).exists).toBe(true);
    // 名單已先存進收尾文件；正常重跑後 cpMine、收尾文件都清掉
    expect((await adminDb().doc(`cpDeleteCleanup/${cid}`).get()).get('uids')).toContain('tester');
    await ok(call(handleCpHost, TESTER, { action: 'delete', cid }));
    expect((await adminDb().doc(`cpMine/tester/items/${cid}`).get()).exists).toBe(false);
    expect((await adminDb().doc(`cpDeleteCleanup/${cid}`).get()).exists).toBe(false);
  });

  it('根文件已刪、收尾沒做完：原刪除者重跑只做收尾；其他人仍回 COMPETITION_NOT_FOUND（Opus 終審 P2-1）', async () => {
    const { cid } = await create(TESTER);
    const base = makeDeps();
    let first = true;
    // recursiveDelete 成功後，第一次清 cpMine 的 batch 失敗
    const wrappedDb = new Proxy(base.db, {
      get(t, k): unknown {
        if (k === 'batch' && first) return () => { first = false; return { delete() { return this; }, commit: async () => { throw new Error('boom'); } }; };
        const v = (t as unknown as Record<string | symbol, unknown>)[k];
        return typeof v === 'function' ? (v as Function).bind(t) : v;
      }
    });
    await fails(call(handleCpHost, TESTER, { action: 'delete', cid }, { ...base, db: wrappedDb }), 'INTERNAL', 'internal');
    expect((await adminDb().doc(`competitions/${cid}`).get()).exists).toBe(false);
    expect((await adminDb().doc(`cpMine/tester/items/${cid}`).get()).exists).toBe(true);
    await fails(call(handleCpHost, TESTER2, { action: 'delete', cid }), 'COMPETITION_NOT_FOUND', 'not-found');
    expect((await adminDb().doc(`cpMine/tester/items/${cid}`).get()).exists).toBe(true);
    await ok(call(handleCpHost, TESTER, { action: 'delete', cid }));
    expect((await adminDb().doc(`cpMine/tester/items/${cid}`).get()).exists).toBe(false);
    expect((await adminDb().doc(`cpDeleteCleanup/${cid}`).get()).exists).toBe(false);
  });
});

describe('顧問 §3.254：cpMine 改名改期同步', () => {
  beforeEach(() => resetAll());
  it('主辦改名、改首場後，主辦、報隊者、球員的 cpMine 名稱與首場跟著更新', async () => {
    const { cid, dvIds } = await create(TESTER, { divisions: [{ name: '成人組', playersOnField: 5, maxTeams: 4, rosterMin: 1, rosterMax: 5 }] });
    await ok(call(handleCpHost, TESTER, { action: 'publish', cid }));
    const { enId } = await ok<{ enId: string }>(call(handleCpEntry, TESTER, { action: 'registerEntry', cid, dvId: dvIds[0], teamId: 'club_a' }));
    await ok(call(handleCpEntry, TESTER2, { action: 'joinRoster', cid, enId, number: 9, privacyAck: true }));
    const now = Date.now();
    await ok(call(handleCpHost, TESTER, { action: 'update', cid, name: '改名後盃',
      regOpenAt: now - DAY, regCloseAt: now + 10 * DAY, firstMatchAt: now + 30 * DAY, lastMatchAt: now + 31 * DAY }));
    for (const u of ['tester', 'tester2']) {
      const m = (await adminDb().doc(`cpMine/${u}/items/${cid}`).get()).data()!;
      expect(m.name).toBe('改名後盃');
      expect(m.firstMatchAt.toMillis()).toBe(now + 30 * DAY);
    }
  });
});

describe('第 6 項乙（顧問 §3.1049）：刪除鎖定時扇出 hidden 到 cpMine', () => {
  beforeEach(() => resetAll());

  /** 個人主辦（tester）＋共同主辦、記分員、報隊者、球員各一份 cpMine；名單裡另一位沒有 cpMine。 */
  const HOLDERS = ['tester', 'u_cohost', 'u_scorer', 'u_rep', 'u_player'];
  async function seedHolders(): Promise<string> {
    const { cid } = await create(TESTER);
    const db = adminDb();
    await db.doc(`competitions/${cid}/staff/u_cohost`).set({ roles: ['coHost'], matchIds: [] });
    await db.doc(`competitions/${cid}/staff/u_scorer`).set({ roles: ['scorer'], matchIds: [] });
    await db.doc(`competitions/${cid}/entryPrivate/en_hold`).set({ registeredByUid: 'u_rep' });
    await db.doc(`competitions/${cid}/rosterPrivate/pl_hold1`).set({ uid: 'u_player' });
    await db.doc(`competitions/${cid}/rosterPrivate/pl_hold2`).set({ uid: 'u_noindex' });
    const base = { cid, name: '測試盃', entryIds: [], plIds: [], host: false };
    await db.doc(`cpMine/u_cohost/items/${cid}`).set({ ...base, roles: ['coHost'] });
    await db.doc(`cpMine/u_scorer/items/${cid}`).set({ ...base, roles: ['scorer'] });
    await db.doc(`cpMine/u_rep/items/${cid}`).set({ ...base, roles: ['rep'], entryIds: ['en_hold'] });
    await db.doc(`cpMine/u_player/items/${cid}`).set({ ...base, roles: ['player'], plIds: ['pl_hold1'] });
    for (const u of HOLDERS) expect((await db.doc(`cpMine/${u}/items/${cid}`).get()).get('hidden')).not.toBe(true);
    return cid;
  }
  const mine = (u: string, cid: string) => adminDb().doc(`cpMine/${u}/items/${cid}`).get();

  it('鎖定後 recursiveDelete 失敗：五位持有者 cpMine 都是 hidden:true、名稱仍在；沒有索引的不被建出；重跑後全清', async () => {
    const cid = await seedHolders();
    const base = makeDeps();
    const wrappedDb = new Proxy(base.db, {
      get(t, k): unknown {
        if (k === 'recursiveDelete') return async () => { throw new Error('boom'); };
        const v = (t as unknown as Record<string | symbol, unknown>)[k];
        return typeof v === 'function' ? (v as Function).bind(t) : v;
      }
    });
    await fails(call(handleCpHost, TESTER, { action: 'delete', cid }, { ...base, db: wrappedDb }), 'INTERNAL', 'internal');
    expect((await adminDb().doc(`competitions/${cid}`).get()).data()).toMatchObject({ hidden: true });
    for (const u of HOLDERS) {
      const m = await mine(u, cid);
      expect(m.exists).toBe(true);
      expect(m.get('hidden')).toBe(true);
      expect(m.get('name')).toBeTruthy();
    }
    expect((await mine('u_noindex', cid)).exists).toBe(false);
    // 重跑：再扇一次（同值）後刪完，收尾照舊清掉所有 cpMine 與收尾文件
    await ok(call(handleCpHost, TESTER, { action: 'delete', cid }));
    for (const u of [...HOLDERS, 'u_noindex']) expect((await mine(u, cid)).exists).toBe(false);
    expect((await adminDb().doc(`cpDeleteCleanup/${cid}`).get()).exists).toBe(false);
  });

  it('扇出的 update 全部失敗：刪除照樣完成，cpMine 與收尾文件照清', async () => {
    const cid = await seedHolders();
    const base = makeDeps();
    const tried: string[] = [];
    const wrappedDb = new Proxy(base.db, {
      get(t, k): unknown {
        if (k === 'doc') {
          return (p: string) => {
            const ref = t.doc(p);
            // 只擋 cpMine 的 update（扇出）；收尾的 batch.delete 仍用真的 ref
            if (p.startsWith('cpMine/')) {
              Object.defineProperty(ref, 'update', { value: async () => { tried.push(p); throw Object.assign(new Error('UNAVAILABLE'), { code: 14 }); } });
            }
            return ref;
          };
        }
        const v = (t as unknown as Record<string | symbol, unknown>)[k];
        return typeof v === 'function' ? (v as Function).bind(t) : v;
      }
    });
    await ok(call(handleCpHost, TESTER, { action: 'delete', cid }, { ...base, db: wrappedDb }));
    // 扇出確實對每位持有者都試過（不是沒扇就過關）
    for (const u of HOLDERS) expect(tried).toContain(`cpMine/${u}/items/${cid}`);
    expect((await adminDb().doc(`competitions/${cid}`).get()).exists).toBe(false);
    for (const u of [...HOLDERS, 'u_noindex']) expect((await mine(u, cid)).exists).toBe(false);
    expect((await adminDb().doc(`cpDeleteCleanup/${cid}`).get()).exists).toBe(false);
  });

  it('正常刪除：收尾後所有持有者 cpMine 都不存在（扇出不會把索引復活），沒有索引的人也沒有被建出', async () => {
    const cid = await seedHolders();
    const base = makeDeps();
    // 記錄扇出 update 與 recursiveDelete 的先後：扇出要在刪除開始前做完（設計書順序：鎖定→名單→收尾文件→扇出→recursiveDelete）
    const events: string[] = [];
    const spyDb = new Proxy(base.db, {
      get(t, k): unknown {
        if (k === 'recursiveDelete') {
          return (...a: unknown[]) => { events.push('recursiveDelete'); return (t.recursiveDelete as (...x: unknown[]) => unknown).apply(t, a); };
        }
        if (k === 'doc') {
          return (p: string) => {
            const ref = t.doc(p);
            if (p.startsWith('cpMine/')) {
              const orig = ref.update.bind(ref);
              Object.defineProperty(ref, 'update', { value: (...a: unknown[]) => { events.push(p); return (orig as (...x: unknown[]) => unknown)(...a); } });
            }
            return ref;
          };
        }
        const v = (t as unknown as Record<string | symbol, unknown>)[k];
        return typeof v === 'function' ? (v as Function).bind(t) : v;
      }
    });
    await ok(call(handleCpHost, TESTER, { action: 'delete', cid }, { ...base, db: spyDb }));
    const cut = events.indexOf('recursiveDelete');
    expect(cut).toBeGreaterThan(0);
    for (const u of HOLDERS) {
      const at = events.indexOf(`cpMine/${u}/items/${cid}`);
      expect(at).toBeGreaterThanOrEqual(0);
      expect(at).toBeLessThan(cut);
    }
    expect((await adminDb().doc(`competitions/${cid}`).get()).exists).toBe(false);
    for (const u of [...HOLDERS, 'u_noindex']) expect((await mine(u, cid)).exists).toBe(false);
    expect((await adminDb().collection('cpMine/u_noindex/items').get()).size).toBe(0);
  });

  it('根文件已刪、收尾沒做完的重跑：不扇出（索引不會先被補上 hidden），收尾照清', async () => {
    const cid = await seedHolders();
    const base = makeDeps();
    let first = true;
    const wrappedDb = new Proxy(base.db, {
      get(t, k): unknown {
        if (k === 'batch' && first) return () => { first = false; return { delete() { return this; }, commit: async () => { throw new Error('boom'); } }; };
        const v = (t as unknown as Record<string | symbol, unknown>)[k];
        return typeof v === 'function' ? (v as Function).bind(t) : v;
      }
    });
    await fails(call(handleCpHost, TESTER, { action: 'delete', cid }, { ...base, db: wrappedDb }), 'INTERNAL', 'internal');
    expect((await adminDb().doc(`competitions/${cid}`).get()).exists).toBe(false);
    // 第一次已在 recursiveDelete 前扇出：留下的索引都是 hidden:true
    for (const u of HOLDERS) expect((await mine(u, cid)).get('hidden')).toBe(true);
    const resume = makeDeps();
    const updates: string[] = [];
    const spyDb = new Proxy(resume.db, {
      get(t, k): unknown {
        if (k === 'doc') {
          return (p: string) => {
            const ref = t.doc(p);
            const orig = ref.update.bind(ref);
            Object.defineProperty(ref, 'update', { value: (...a: unknown[]) => { if (p.startsWith('cpMine/')) updates.push(p); return (orig as (...x: unknown[]) => unknown)(...a); } });
            return ref;
          };
        }
        const v = (t as unknown as Record<string | symbol, unknown>)[k];
        return typeof v === 'function' ? (v as Function).bind(t) : v;
      }
    });
    await ok(call(handleCpHost, TESTER, { action: 'delete', cid }, { ...resume, db: spyDb }));
    expect(updates).toEqual([]);
    for (const u of [...HOLDERS, 'u_noindex']) expect((await mine(u, cid)).exists).toBe(false);
  });
});
