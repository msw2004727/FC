/**
 * 協辦方／指導單位／贊助商（站長 12-08，模擬器）：建賽與改賽寫入 orgs、清空刪鍵、只改 orgs 不動其他欄、
 * 主辦與管理員可改、非主辦拒絕、驗證錯誤不讀賽事、已取消／已結束拒絕，改賽讀取次數與只改聯絡文字相同（不另讀）。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { adminDb } from '../test-rules/_harness.js';
import { ReadMeter } from '../src/cp/context.js';
import { handleCpHost } from '../src/cp/host.js';
import { ADMIN, TESTER, TESTER2, call, createInput, fails, makeDeps, ok, resetAll, setBannedWords } from './_cp.js';

const ORGS = {
  co: ['新北市足球委員會'],
  guide: ['新北市政府體育局'],
  sponsors: [{ name: '台灣大飲料', tier: 'title' }, { name: '晨光運動用品' }],
};

async function docOf(cid: string) {
  return (await adminDb().doc(`competitions/${cid}`).get());
}

describe('協辦方／指導單位／贊助商', () => {
  beforeEach(() => resetAll());

  it('建賽可帶、全空不寫鍵；改賽換新、清空刪鍵；讀取不比只改聯絡文字多', async () => {
    const { cid } = await ok<{ cid: string }>(call(handleCpHost, ADMIN, createInput({ orgs: ORGS })));
    expect((await docOf(cid)).get('orgs')).toEqual(ORGS);

    const { cid: bare } = await ok<{ cid: string }>(call(handleCpHost, ADMIN, createInput({ orgs: { co: [], guide: [], sponsors: [] } })));
    expect((await docOf(bare)).data()).not.toHaveProperty('orgs');
    const { cid: none } = await ok<{ cid: string }>(call(handleCpHost, ADMIN, createInput({})));
    expect((await docOf(none)).data()).not.toHaveProperty('orgs');

    const before = (await docOf(cid)).data()!;
    const upd = new ReadMeter();
    await ok(call(handleCpHost, ADMIN, { action: 'update', cid, orgs: { sponsors: [{ name: '北風體育', tier: 'major' }] } }, makeDeps(0, upd)));
    expect(upd.reads).toBe(2);
    const after = (await docOf(cid)).data()!;
    expect(after.orgs).toEqual({ co: [], guide: [], sponsors: [{ name: '北風體育', tier: 'major' }] });
    expect(after.name).toBe(before.name);
    expect(after.contactNote).toBe(before.contactNote);

    await ok(call(handleCpHost, ADMIN, { action: 'update', cid, orgs: null }));
    expect((await docOf(cid)).data()).not.toHaveProperty('orgs');
    await ok(call(handleCpHost, ADMIN, { action: 'update', cid, orgs: ORGS }));
    await ok(call(handleCpHost, ADMIN, { action: 'update', cid, orgs: { co: [], guide: [], sponsors: [] } }));
    expect((await docOf(cid)).data()).not.toHaveProperty('orgs');
  });

  it('主辦可改；非主辦拒絕；驗證錯誤不寫入；已結束拒絕', async () => {
    const { cid } = await ok<{ cid: string }>(call(handleCpHost, TESTER, createInput({ orgs: ORGS })));
    await ok(call(handleCpHost, TESTER, { action: 'update', cid, orgs: { co: ['三重運動中心'] } }));
    expect((await docOf(cid)).get('orgs.co')).toEqual(['三重運動中心']);
    await fails(call(handleCpHost, TESTER2, { action: 'update', cid, orgs: ORGS }), 'NOT_HOST');

    await setBannedWords();
    await fails(call(handleCpHost, TESTER, { action: 'update', cid, orgs: { sponsors: [{ name: '官方贊助' }] } }), 'BANNED_WORD');
    await fails(call(handleCpHost, TESTER, { action: 'update', cid, orgs: { co: Array.from({ length: 11 }, (_, i) => `協${i}`) } }), 'FIELD_RANGE');
    await fails(call(handleCpHost, TESTER, createInput({ orgs: { sponsors: [{ name: '甲', url: 'https://x.example' }] } })), 'UNKNOWN_FIELD');
    expect((await docOf(cid)).get('orgs.co')).toEqual(['三重運動中心']);

    // 驗證在交易前：壞資料一次都不讀
    const bad = new ReadMeter();
    await fails(call(handleCpHost, TESTER, { action: 'update', cid, orgs: { co: ['甲\n乙'] } }, makeDeps(0, bad)), 'FIELD_FORMAT');
    expect(bad.reads).toBeLessThanOrEqual(2); // 只有閘門
    // 管理員改別人的賽事
    await ok(call(handleCpHost, ADMIN, { action: 'update', cid, orgs: { guide: ['教育部體育署'] } }));
    expect((await docOf(cid)).get('orgs.guide')).toEqual(['教育部體育署']);

    await adminDb().doc(`competitions/${cid}`).update({ endedAt: new Date(), endedBy: 'host' });
    await fails(call(handleCpHost, TESTER, { action: 'update', cid, orgs: ORGS }), 'COMPETITION_CLOSED');
    await adminDb().doc(`competitions/${cid}`).update({ endedAt: null, endedBy: null, status: 'cancelled' });
    await fails(call(handleCpHost, TESTER, { action: 'update', cid, orgs: ORGS }), 'COMPETITION_CLOSED');
  });
});
