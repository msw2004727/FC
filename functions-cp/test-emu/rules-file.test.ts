/**
 * 卡 RR-B2：補充規則 PDF 附件（模擬器，vitest，Firestore 模擬器）
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adminDb, closeClients } from '../test-rules/_harness.js';
import { handleCpHost } from '../src/cp/host.js';
import type { CpDeps, CpStorage } from '../src/cp/context.js';
import {
  ADMIN, STRANGER, TESTER, TESTER3,
  call, createInput, fails, makeDeps, ok, resetAll, setBannedWords,
  type Who
} from './_cp.js';

class FakeStorage implements CpStorage {
  buckets = ['bk-asia', 'bk-default'] as const;
  data = new Map<string, { data: Buffer; contentType: string | null; contentEncoding?: string | null; meta?: object }>();
  removed: string[] = [];
  prefixRemoved: string[] = [];
  failPrefix = false;

  private key(bucket: string, path: string) { return `${bucket}/${path}`; }
  put(bucket: string, path: string, data: Buffer, contentType: string | null, contentEncoding: string | null = null) {
    this.data.set(this.key(bucket, path), { data, contentType, contentEncoding });
  }
  async stat(bucket: string, path: string) {
    const e = this.data.get(this.key(bucket, path));
    if (!e) return null;
    return { size: e.data.length, contentType: e.contentType, contentEncoding: e.contentEncoding ?? null };
  }
  async readRange(bucket: string, path: string, start: number, end: number) {
    const e = this.data.get(this.key(bucket, path));
    if (!e) throw new Error('not found');
    return e.data.slice(start, end + 1);
  }
  async *stream(bucket: string, path: string) {
    const e = this.data.get(this.key(bucket, path));
    if (!e) throw new Error('not found');
    const buf = e.data;
    for (let i = 0; i < buf.length; i += 7) {
      yield buf.slice(i, i + 7);
    }
  }
  async copy(bucket: string, from: string, to: string, meta: { contentType: string; contentDisposition: string; cacheControl: string }) {
    const e = this.data.get(this.key(bucket, from));
    if (!e) throw new Error('not found');
    this.data.set(this.key(bucket, to), { data: Buffer.from(e.data), contentType: meta.contentType, meta });
  }
  async remove(bucket: string, path: string) {
    this.removed.push(this.key(bucket, path));
    this.data.delete(this.key(bucket, path));
  }
  async removePrefix(bucket: string, prefix: string) {
    if (this.failPrefix) throw new Error('fail');
    this.prefixRemoved.push(`${bucket}/${prefix}`);
    const pfx = this.key(bucket, prefix);
    for (const k of [...this.data.keys()]) {
      if (k.startsWith(pfx)) this.data.delete(k);
    }
  }
}

let storage: FakeStorage;
function deps(): CpDeps {
  return { ...makeDeps(), storage };
}

const TMP = 'uploads/pdf/tester/AAAAAAAAAAAAAAAAAAAA.pdf';
const PDF = Buffer.from('%PDF-1.7\nhello\n%%EOF\n', 'latin1');

async function setup(): Promise<string> {
  const { cid } = await ok<{ cid: string }>(call(handleCpHost, TESTER, createInput(), deps()));
  await ok(call(handleCpHost, TESTER, { action: 'publish', cid }, deps()));
  await adminDb().doc(`competitions/${cid}/staff/tester3`).set({ roles: ['coHost'] });
  return cid;
}

function add(cid: string, who: Who, over: Record<string, unknown> = {}) {
  return call(handleCpHost, who, {
    action: 'addRulesFile', cid, bucket: 'bk-asia', tmpPath: TMP, name: '報到須知', expectedRev: 0, ...over
  }, deps());
}

function remove(cid: string, who: Who, fileId: string, expectedRev: number) {
  return call(handleCpHost, who, { action: 'removeRulesFile', cid, fileId, expectedRev }, deps());
}

describe('補充規則 PDF 附件', () => {
  beforeEach(async () => {
    storage = new FakeStorage();
    await resetAll({ isPublic: true });
  });
  afterEach(() => closeClients());

  it('主辦新增：rev、fileId、正式檔、暫存已刪、稽核', async () => {
    const cid = await setup();
    storage.put('bk-asia', TMP, PDF, 'application/pdf');
    const res = await ok<{ rev: number; file: { id: string; name: string; size: number; at: number } }>(add(cid, TESTER));
    expect(res.rev).toBe(1);
    expect(res.file.name).toBe('報到須知.pdf');
    expect(res.file.id).toMatch(/^pf_[A-Za-z0-9]{20}$/);
    expect(res.file.size).toBe(PDF.length);

    const snap = await adminDb().doc(`competitions/${cid}/texts/rules`).get();
    const files = snap.get('files') as Array<{ id: string; name: string; size: number; at: number; bucket: string }>;
    expect(files).toHaveLength(1);
    expect(files[0].id).toBe(res.file.id);
    expect(files[0].bucket).toBe('bk-asia');

    const finalKey = `bk-asia/files/competitions/${cid}/${res.file.id}.pdf`;
    expect(storage.data.has(finalKey)).toBe(true);
    const stored = storage.data.get(finalKey)!;
    expect(stored.contentType).toBe('application/pdf');
    const meta = stored.meta as { contentDisposition: string };
    expect(meta.contentDisposition.startsWith("inline; filename*=UTF-8''")).toBe(true);
    expect(storage.data.has(`bk-asia/${TMP}`)).toBe(false);

    const comp = await adminDb().doc(`competitions/${cid}`).get();
    expect(comp.get('rulesTextAt')).toBeDefined();
    const audits = await adminDb().collection(`competitions/${cid}/audits`)
      .where('action', '==', 'addRulesFile').get();
    expect(audits.size).toBe(1);
    expect(audits.docs[0].get('details')).toEqual({ size: PDF.length, files: 1 });
  });

  it('BAD_PATH、BAD_BUCKET', async () => {
    const cid = await setup();
    await fails(add(cid, TESTER, { tmpPath: 'uploads/pdf/tester3/AAAAAAAAAAAAAAAAAAAA.pdf' }), 'BAD_PATH');
    await fails(add(cid, TESTER, { tmpPath: 'uploads/pdf/tester/AAAAAAAAAAAAAAAAAAA.pdf' }), 'BAD_PATH');
    await fails(add(cid, TESTER, { bucket: 'other' }), 'BAD_BUCKET');
  });

  it('contentType 不是 PDF → FILE_NOT_PDF，暫存被刪', async () => {
    const cid = await setup();
    storage.put('bk-asia', TMP, PDF, 'image/png');
    await fails(add(cid, TESTER), 'FILE_NOT_PDF');
    expect(storage.data.has(`bk-asia/${TMP}`)).toBe(false);
  });

  it('開頭不是 %PDF- → FILE_NOT_PDF', async () => {
    const cid = await setup();
    storage.put('bk-asia', TMP, Buffer.from('%PDX-1.7\n%%EOF\n', 'latin1'), 'application/pdf');
    await fails(add(cid, TESTER), 'FILE_NOT_PDF');
  });

  it('結尾沒有 %%EOF → FILE_NOT_PDF', async () => {
    const cid = await setup();
    storage.put('bk-asia', TMP, Buffer.from('%PDF-1.7\nhello\n', 'latin1'), 'application/pdf');
    await fails(add(cid, TESTER), 'FILE_NOT_PDF');
  });

  it('超過 10MB → FILE_TOO_LARGE', async () => {
    const cid = await setup();
    const big = Buffer.alloc(10 * 1024 * 1024 + 1);
    big.write('%PDF-', 0, 'latin1');
    storage.put('bk-asia', TMP, big, 'application/pdf');
    await fails(add(cid, TESTER), 'FILE_TOO_LARGE');
  });

  it('含 /JavaScript → FILE_UNSAFE，暫存被刪，無正式檔', async () => {
    const cid = await setup();
    storage.put('bk-asia', TMP, Buffer.from('%PDF-1.7\n/JavaScript\n%%EOF\n', 'latin1'), 'application/pdf');
    await fails(add(cid, TESTER), 'FILE_UNSAFE');
    expect(storage.data.has(`bk-asia/${TMP}`)).toBe(false);
    for (const k of storage.data.keys()) {
      expect(k.includes(`/files/competitions/${cid}/`)).toBe(false);
    }
  });

  it('暫存不存在 → FILE_NOT_FOUND', async () => {
    const cid = await setup();
    await fails(add(cid, TESTER), 'FILE_NOT_FOUND');
  });

  it('已有 5 份 → TOO_MANY', async () => {
    const cid = await setup();
    const files = Array.from({ length: 5 }, (_, i) => ({
      id: `pf_${String.fromCharCode(65 + i).repeat(20)}`,
      name: `f${i}.pdf`,
      size: 10,
      at: 1,
      bucket: 'bk-asia'
    }));
    await adminDb().doc(`competitions/${cid}/texts/rules`).set({ files, rev: 5 });
    storage.put('bk-asia', TMP, PDF, 'application/pdf');
    await fails(add(cid, TESTER, { expectedRev: 5 }), 'TOO_MANY');
  });

  it('rev 不符 → REV_CONFLICT，暫存被刪，無正式檔', async () => {
    const cid = await setup();
    storage.put('bk-asia', TMP, PDF, 'application/pdf');
    await fails(add(cid, TESTER, { expectedRev: 3 }), 'REV_CONFLICT');
    expect(storage.data.has(`bk-asia/${TMP}`)).toBe(false);
    for (const k of storage.data.keys()) {
      expect(k.includes(`/files/competitions/${cid}/`)).toBe(false);
    }
  });

  it('寫入交易時 rev 已被改：REV_CONFLICT，已複製的正式檔與暫存都被刪', async () => {
    const cid = await setup();
    storage.put('bk-asia', TMP, PDF, 'application/pdf');
    const orig = storage.copy.bind(storage);
    let copied = '';
    storage.copy = async (
      bucket: string,
      from: string,
      to: string,
      meta: { contentType: string; contentDisposition: string; cacheControl: string },
    ) => {
      await orig(bucket, from, to, meta);
      copied = `${bucket}/${to}`;
      await adminDb().doc(`competitions/${cid}/texts/rules`).set({ files: [], rev: 7 });
    };
    await fails(add(cid, TESTER), 'REV_CONFLICT');
    // 真的走到複製之後，且複製出來的正式檔被刪掉
    expect(copied).toContain('files/competitions/');
    expect(storage.removed).toContain(copied);
    expect([...storage.data.keys()].some((k) => k.includes('files/competitions/'))).toBe(false);
    expect(storage.data.has(`bk-asia/${TMP}`)).toBe(false);
  });

  it('名稱含禁用詞 → BANNED_WORD', async () => {
    const cid = await setup();
    await setBannedWords(['官方']);
    storage.put('bk-asia', TMP, PDF, 'application/pdf');
    await fails(add(cid, TESTER, { name: '官方規則' }), 'BANNED_WORD');
    expect(storage.data.has(`bk-asia/${TMP}`)).toBe(false);
  });

  it('名稱清理後為空 → FIELD_LENGTH，暫存被刪', async () => {
    const cid = await setup();
    storage.put('bk-asia', TMP, PDF, 'application/pdf');
    await fails(add(cid, TESTER, { name: '   ' }), 'FIELD_LENGTH');
    expect(storage.data.has(`bk-asia/${TMP}`)).toBe(false);
  });

  it('暫存帶 contentEncoding → FILE_NOT_PDF，暫存被刪，無正式檔', async () => {
    const cid = await setup();
    storage.put('bk-asia', TMP, PDF, 'application/pdf', 'gzip');
    await fails(add(cid, TESTER), 'FILE_NOT_PDF');
    expect(storage.data.has(`bk-asia/${TMP}`)).toBe(false);
    expect([...storage.data.keys()].some((k) => k.includes('files/competitions/'))).toBe(false);
  });

  it('沒有注入 storage → STORAGE_UNAVAILABLE', async () => {
    const cid = await setup();
    await fails(
      call(handleCpHost, TESTER, { action: 'addRulesFile', cid, bucket: 'bk-asia', tmpPath: TMP, name: '報到須知', expectedRev: 0 }, makeDeps()),
      'STORAGE_UNAVAILABLE'
    );
  });

  it('下架：主辦 COMPETITION_HIDDEN，管理員成功', async () => {
    const cid = await setup();
    await adminDb().doc(`competitions/${cid}`).update({ hidden: true });
    storage.put('bk-asia', TMP, PDF, 'application/pdf');
    await fails(add(cid, TESTER), 'COMPETITION_HIDDEN');
    const adminTmp = 'uploads/pdf/admin/BBBBBBBBBBBBBBBBBBBB.pdf';
    storage.put('bk-asia', adminTmp, PDF, 'application/pdf');
    const res = await ok<{ rev: number }>(add(cid, ADMIN, { tmpPath: adminTmp }));
    expect(res.rev).toBe(1);
  });

  it('removeRulesFile：新增一份後刪除', async () => {
    const cid = await setup();
    storage.put('bk-asia', TMP, PDF, 'application/pdf');
    const added = await ok<{ rev: number; file: { id: string } }>(add(cid, TESTER));
    const res = await ok<{ rev: number }>(remove(cid, TESTER, added.file.id, added.rev));
    expect(res.rev).toBe(0);
    const snap = await adminDb().doc(`competitions/${cid}/texts/rules`).get();
    expect(snap.exists).toBe(false);
    const comp = await adminDb().doc(`competitions/${cid}`).get();
    expect(comp.get('rulesTextAt')).toBeUndefined();
    expect(storage.data.has(`bk-asia/files/competitions/${cid}/${added.file.id}.pdf`)).toBe(false);
  });

  it('removeRulesFile：有文字時保留 doc、files 空陣列', async () => {
    const cid = await setup();
    const SAMPLE_DOC = { v: 1, blocks: [{ k: 'p', s: [{ t: 'hello' }] }] };
    await ok(call(handleCpHost, TESTER, { action: 'setRulesText', cid, doc: SAMPLE_DOC, expectedRev: 0 }, deps()));
    storage.put('bk-asia', TMP, PDF, 'application/pdf');
    const added = await ok<{ rev: number; file: { id: string } }>(add(cid, TESTER, { expectedRev: 1 }));
    const res = await ok<{ rev: number }>(remove(cid, TESTER, added.file.id, added.rev));
    expect(res.rev).toBe(3);
    const snap = await adminDb().doc(`competitions/${cid}/texts/rules`).get();
    expect(snap.exists).toBe(true);
    expect(snap.get('doc')).toEqual(SAMPLE_DOC);
    expect(snap.get('files')).toEqual([]);
  });

  it('removeRulesFile：fileId 不存在 → FILE_NOT_FOUND', async () => {
    const cid = await setup();
    await fails(remove(cid, TESTER, `pf_${'A'.repeat(20)}`, 0), 'FILE_NOT_FOUND');
  });

  it('removeRulesFile：STRANGER → NOT_HOST', async () => {
    const cid = await setup();
    await fails(remove(cid, STRANGER, `pf_${'A'.repeat(20)}`, 0), 'NOT_HOST');
  });

  it('removeRulesFile：下架時管理員可刪、主辦 COMPETITION_HIDDEN', async () => {
    const cid = await setup();
    storage.put('bk-asia', TMP, PDF, 'application/pdf');
    const added = await ok<{ rev: number; file: { id: string } }>(add(cid, TESTER));
    await adminDb().doc(`competitions/${cid}`).update({ hidden: true });
    await fails(remove(cid, TESTER, added.file.id, added.rev), 'COMPETITION_HIDDEN');
    await ok(remove(cid, ADMIN, added.file.id, added.rev));
  });

  it('setRulesText 後 addRulesFile：doc 保留', async () => {
    const cid = await setup();
    const SAMPLE_DOC = { v: 1, blocks: [{ k: 'p', s: [{ t: 'hello' }] }] };
    await ok(call(handleCpHost, TESTER, { action: 'setRulesText', cid, doc: SAMPLE_DOC, expectedRev: 0 }, deps()));
    storage.put('bk-asia', TMP, PDF, 'application/pdf');
    const res = await ok<{ rev: number }>(add(cid, TESTER, { expectedRev: 1 }));
    expect(res.rev).toBe(2);
    const snap = await adminDb().doc(`competitions/${cid}/texts/rules`).get();
    expect(snap.get('doc')).toEqual(SAMPLE_DOC);
    expect((snap.get('files') as unknown[]).length).toBe(1);
  });

  it('deleteCompetition：刪兩個 bucket 的 files/competitions/{cid}/ 前綴', async () => {
    const cid = await setup();
    storage.put('bk-asia', TMP, PDF, 'application/pdf');
    await ok(add(cid, TESTER));
    await ok(call(handleCpHost, TESTER, { action: 'delete', cid }, deps()));
    expect(storage.prefixRemoved).toContain(`bk-asia/files/competitions/${cid}/`);
    expect(storage.prefixRemoved).toContain(`bk-default/files/competitions/${cid}/`);
  });

  it('deleteCompetition：removePrefix 失敗仍成功', async () => {
    const cid = await setup();
    storage.failPrefix = true;
    await ok(call(handleCpHost, TESTER, { action: 'delete', cid }, deps()));
  });
});
