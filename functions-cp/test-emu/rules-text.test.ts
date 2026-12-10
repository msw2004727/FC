/**
 * 卡 RR-B1：補充規則 setRulesText（模擬器，vitest，Firestore 模擬器）
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import { adminDb, closeClients } from '../test-rules/_harness.js';
import { handleCpHost } from '../src/cp/host.js';
import {
  ADMIN, STRANGER, TESTER, TESTER3,
  call, createInput, fails, ok, resetAll, setBannedWords,
  type Who
} from './_cp.js';

const SAMPLE_DOC = {
  v: 1,
  blocks: [{ k: 'p', s: [{ t: '報到 ' }, { club: 'club_a', name: '假名字' }] }]
};

async function setup(): Promise<string> {
  const { cid } = await ok<{ cid: string }>(call(handleCpHost, TESTER, createInput()));
  await ok(call(handleCpHost, TESTER, { action: 'publish', cid }));
  return cid;
}

function set(who: Who | null, cid: string, doc: unknown, expectedRev: number) {
  return call(handleCpHost, who, { action: 'setRulesText', cid, doc, expectedRev });
}

describe('補充規則 setRulesText', () => {
  beforeEach(async () => {
    await resetAll({ isPublic: true });
  });
  afterEach(() => closeClients());

  it('主辦寫入：清理、鏡像名稱、rev、rulesTextAt、稽核', async () => {
    const cid = await setup();
    const res = await ok<{ rev: number }>(set(TESTER, cid, SAMPLE_DOC, 0));
    expect(res).toEqual({ rev: 1 });

    const snap = await adminDb().doc(`competitions/${cid}/texts/rules`).get();
    expect(snap.exists).toBe(true);
    const data = snap.data()!;
    expect(data.rev).toBe(1);
    expect(data.doc).toEqual({
      v: 1,
      blocks: [{ k: 'p', s: [{ t: '報到 ' }, { club: 'club_a', name: '甲隊足球俱樂部' }] }]
    });
    expect(data.updatedAt).toBeInstanceOf(Timestamp);

    const comp = await adminDb().doc(`competitions/${cid}`).get();
    expect(comp.get('rulesTextAt')).toBeInstanceOf(Timestamp);

    const audits = await adminDb().collection(`competitions/${cid}/audits`)
      .where('action', '==', 'setRulesText').get();
    expect(audits.size).toBe(1);
    const details = audits.docs[0].get('details');
    expect(details).toEqual({ len: 3, links: 0, images: 0, clubs: 1 });
    expect(JSON.stringify(details)).not.toContain('報到');
    expect(JSON.stringify(details)).not.toContain('甲隊');
  });

  it('協辦與管理員可寫；非主辦、未登入不可', async () => {
    const cid = await setup();
    await adminDb().doc(`competitions/${cid}/staff/tester3`).set({ roles: ['coHost'] });

    expect(await ok<{ rev: number }>(set(TESTER, cid, SAMPLE_DOC, 0))).toEqual({ rev: 1 });
    expect(await ok<{ rev: number }>(set(TESTER3, cid, SAMPLE_DOC, 1))).toEqual({ rev: 2 });
    expect(await ok<{ rev: number }>(set(ADMIN, cid, SAMPLE_DOC, 2))).toEqual({ rev: 3 });

    await fails(set(STRANGER, cid, SAMPLE_DOC, 3), 'NOT_HOST');
    await fails(
      call(handleCpHost, null, { action: 'setRulesText', cid, doc: SAMPLE_DOC, expectedRev: 3 }),
      'SIGN_IN_REQUIRED'
    );
  });

  it('expectedRev 不符回 REV_CONFLICT 且文件不變', async () => {
    const cid = await setup();
    await ok(set(TESTER, cid, SAMPLE_DOC, 0));
    await fails(set(TESTER, cid, SAMPLE_DOC, 0), 'REV_CONFLICT');
    const snap = await adminDb().doc(`competitions/${cid}/texts/rules`).get();
    expect(snap.get('rev')).toBe(1);
  });

  it('俱樂部不存在與禁用詞', async () => {
    const cid = await setup();
    const badClub = { v: 1, blocks: [{ k: 'p', s: [{ club: 'club_nope', name: 'x' }] }] };
    await fails(set(TESTER, cid, badClub, 0), 'CLUB_NOT_FOUND');

    await setBannedWords(['官方']);
    const banned = { v: 1, blocks: [{ k: 'p', s: [{ t: '官方' }] }] };
    await fails(set(TESTER, cid, banned, 0), 'BANNED_WORD');
  });

  it('不合格文件回對應 reason', async () => {
    const cid = await setup();
    const badHref = { v: 1, blocks: [{ k: 'p', s: [{ t: 'a', href: 'http://a.com' }] }] };
    await fails(set(TESTER, cid, badHref, 0), 'URL_NOT_ALLOWED');

    const badB = { v: 1, blocks: [{ k: 'p', s: [{ t: 'a', b: true }] }] };
    await fails(set(TESTER, cid, badB, 0), 'RICH_INVALID');
  });

  it('下架時主辦失敗、管理員成功', async () => {
    const cid = await setup();
    await adminDb().doc(`competitions/${cid}`).update({ hidden: true });
    await fails(set(TESTER, cid, SAMPLE_DOC, 0), 'COMPETITION_HIDDEN');
    expect(await ok<{ rev: number }>(set(ADMIN, cid, SAMPLE_DOC, 0))).toEqual({ rev: 1 });
  });

  it('取消時主辦與管理員都 COMPETITION_CLOSED', async () => {
    const cid = await setup();
    await adminDb().doc(`competitions/${cid}`).update({ status: 'cancelled' });
    await fails(set(TESTER, cid, SAMPLE_DOC, 0), 'COMPETITION_CLOSED');
    await fails(set(ADMIN, cid, SAMPLE_DOC, 0), 'COMPETITION_CLOSED');
  });

  it('手動結束時主辦失敗、管理員成功', async () => {
    const cid = await setup();
    await adminDb().doc(`competitions/${cid}`).update({ endedAt: Timestamp.now(), endedBy: 'host' });
    await fails(set(TESTER, cid, SAMPLE_DOC, 0), 'COMPETITION_ENDED');
    expect(await ok<{ rev: number }>(set(ADMIN, cid, SAMPLE_DOC, 0))).toEqual({ rev: 1 });
  });

  it('刪除：清掉文件與 rulesTextAt；不存在時不寫稽核', async () => {
    const cid = await setup();
    await ok(set(TESTER, cid, SAMPLE_DOC, 0));
    const auditsBefore = await adminDb().collection(`competitions/${cid}/audits`)
      .where('action', '==', 'setRulesText').get();
    expect(auditsBefore.size).toBe(1);

    expect(await ok<{ rev: number }>(set(TESTER, cid, null, 1))).toEqual({ rev: 0 });
    const snap = await adminDb().doc(`competitions/${cid}/texts/rules`).get();
    expect(snap.exists).toBe(false);
    const comp = await adminDb().doc(`competitions/${cid}`).get();
    expect(comp.get('rulesTextAt')).toBeUndefined();
    const auditsAfterDelete = await adminDb().collection(`competitions/${cid}/audits`)
      .where('action', '==', 'setRulesText').get();
    expect(auditsAfterDelete.size).toBe(2);

    expect(await ok<{ rev: number }>(set(TESTER, cid, null, 0))).toEqual({ rev: 0 });
    const auditsFinal = await adminDb().collection(`competitions/${cid}/audits`)
      .where('action', '==', 'setRulesText').get();
    expect(auditsFinal.size).toBe(2);
  });

  it('刪除但有 files：保留 files、rev+1；再寫文字 files 仍在', async () => {
    const cid = await setup();
    const files = [{ id: 'f1', name: 'a.pdf', size: 10, at: 1 }];
    await adminDb().doc(`competitions/${cid}/texts/rules`).set({
      doc: { v: 1, blocks: [{ k: 'p', s: [{ t: 'x' }] }] },
      files,
      rev: 3
    });

    expect(await ok<{ rev: number }>(set(TESTER, cid, null, 3))).toEqual({ rev: 4 });
    const snap = await adminDb().doc(`competitions/${cid}/texts/rules`).get();
    expect(snap.exists).toBe(true);
    expect(snap.data()!.doc).toBeUndefined();
    expect(snap.data()!.files).toEqual(files);
    const comp = await adminDb().doc(`competitions/${cid}`).get();
    expect(comp.get('rulesTextAt')).toBeInstanceOf(Timestamp);

    expect(await ok<{ rev: number }>(
      set(TESTER, cid, { v: 1, blocks: [{ k: 'p', s: [{ t: 'y' }] }] }, 4)
    )).toEqual({ rev: 5 });
    const snap2 = await adminDb().doc(`competitions/${cid}/texts/rules`).get();
    expect(snap2.data()!.files).toEqual(files);
    expect(snap2.data()!.doc).toEqual({ v: 1, blocks: [{ k: 'p', s: [{ t: 'y' }] }] });
  });
});
