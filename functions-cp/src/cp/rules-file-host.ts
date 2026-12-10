/**
 * cpHost.addRulesFile／removeRulesFile：補充規則 PDF 附件。
 * 前端先上傳到 uploads/pdf/{uid}/{20 碼英數}.pdf，本動作檢查後搬到
 * files/competitions/{cid}/{fileId}.pdf（同 bucket），再把附件加進 texts/rules.files。
 * 讀取次數：預檢交易 1 回＋驗證交易 1 回（各賽事 1＋texts 1 ＋主辦判斷的讀取）。
 */
import { logger } from 'firebase-functions/v2';
import type { DocumentSnapshot } from 'firebase-admin/firestore';
import { bad, notFound, pre, unavailable } from './errors.js';
import {
  CID_RE,
  FieldValue,
  newId,
  readDoc,
  requireId,
  writeAudit,
  type Caller,
  type CpDeps,
  type GateResult
} from './context.js';
import { assertNotEnded, hostComp } from './match-host.js';
import { findBannedWord } from './text.js';
import { onlyKeys } from './validate.js';
import { cleanPdfName, PDF_MAX_BYTES, pdfHasKeyword, pdfHeadOk, pdfTailOk } from './pdf-check.js';

const FILES_MAX = 5;
const TMP_RE = /^[A-Za-z0-9]{20}\.pdf$/;
const FILE_ID_RE = /^pf_[A-Za-z0-9]{20}$/;

interface FileItem {
  id: string;
  name: string;
  size: number;
  at: number;
  bucket: string;
}

function readFiles(snap: DocumentSnapshot): FileItem[] {
  const raw = snap.exists ? snap.get('files') : undefined;
  if (!Array.isArray(raw)) return [];
  const out: FileItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    if (
      typeof o.id === 'string' && FILE_ID_RE.test(o.id)
      && typeof o.name === 'string'
      && typeof o.size === 'number'
      && typeof o.at === 'number'
      && typeof o.bucket === 'string'
    ) {
      out.push({ id: o.id, name: o.name, size: o.size, at: o.at, bucket: o.bucket });
    }
  }
  return out;
}

function currentRevOf(snap: DocumentSnapshot): number {
  const raw = snap.exists ? snap.get('rev') : 0;
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : 0;
}

export async function addRulesFile(
  deps: CpDeps,
  caller: Caller,
  gate: GateResult,
  input: Record<string, unknown>
) {
  onlyKeys(input, ['action', 'cid', 'bucket', 'tmpPath', 'name', 'expectedRev']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const expectedRev = input.expectedRev;
  if (typeof expectedRev !== 'number' || !Number.isSafeInteger(expectedRev) || expectedRev < 0) {
    throw bad('FIELD_TYPE', { field: 'expectedRev' });
  }

  const storage = deps.storage;
  if (!storage) throw unavailable('STORAGE_UNAVAILABLE');

  if (typeof input.bucket !== 'string' || !storage.buckets.includes(input.bucket)) {
    throw bad('BAD_BUCKET', { field: 'bucket' });
  }
  const bucket = input.bucket;

  const prefix = `uploads/pdf/${caller.uid}/`;
  if (typeof input.tmpPath !== 'string' || !input.tmpPath.startsWith(prefix)) {
    throw bad('BAD_PATH', { field: 'tmpPath' });
  }
  const rest = input.tmpPath.slice(prefix.length);
  if (!TMP_RE.test(rest)) {
    throw bad('BAD_PATH', { field: 'tmpPath' });
  }
  const tmpPath = input.tmpPath;

  const removeTmp = async () => {
    try { await storage.remove(bucket, tmpPath); } catch { /* ignore */ }
  };

  // bucket、路徑已確認是本人暫存檔後才檢查檔名，檔名不合時一併刪暫存。
  const name = cleanPdfName(input.name);
  if (name === null) {
    await removeTmp();
    throw bad('FIELD_LENGTH', { field: 'name' });
  }
  if (findBannedWord(name, gate.bannedWords)) {
    await removeTmp();
    throw bad('BANNED_WORD', { field: 'name' });
  }

  // 6. 預檢（唯讀）：hostComp、取消擋、assertNotEnded、rev、份數
  try {
    await deps.db.runTransaction(async (tx) => {
      const comp = await hostComp(deps, tx, caller, gate, cid);
      if (comp.status === 'cancelled') throw pre('COMPETITION_CLOSED');
      assertNotEnded(deps, comp, caller);
      const ref = deps.db.doc(`competitions/${cid}/texts/rules`);
      const snap = await readDoc(deps, tx, ref);
      const currentRev = currentRevOf(snap);
      if (expectedRev !== currentRev) throw pre('REV_CONFLICT', { rev: currentRev });
      const files = readFiles(snap);
      if (files.length >= FILES_MAX) throw bad('TOO_MANY', { field: 'files', kind: 'files' });
      return null;
    });
  } catch (err) {
    await removeTmp();
    throw err;
  }

  // 7. 檔案檢查
  let size = 0;
  try {
    const st = await storage.stat(bucket, tmpPath);
    if (!st) throw notFound('FILE_NOT_FOUND');
    size = st.size;
    if (size > PDF_MAX_BYTES) throw bad('FILE_TOO_LARGE', { field: 'file' });
    if (size < 8 || st.contentType !== 'application/pdf') throw bad('FILE_NOT_PDF', { field: 'file' });
    // 帶 contentEncoding（例如 gzip）時讀取會先解壓，大小與範圍讀取都不準，一律不收。
    if (st.contentEncoding !== null) throw bad('FILE_NOT_PDF', { field: 'file' });

    const head = await storage.readRange(bucket, tmpPath, 0, 4);
    if (!pdfHeadOk(head)) throw bad('FILE_NOT_PDF', { field: 'file' });

    const tailStart = Math.max(0, size - 1024);
    const tail = await storage.readRange(bucket, tmpPath, tailStart, size - 1);
    if (!pdfTailOk(tail)) throw bad('FILE_NOT_PDF', { field: 'file' });

    if (await pdfHasKeyword(storage.stream(bucket, tmpPath))) {
      throw bad('FILE_UNSAFE', { field: 'file' });
    }
  } catch (err) {
    await removeTmp();
    throw err;
  }

  // 8. 搬到正式路徑
  const fileId = newId('pf');
  const finalPath = `files/competitions/${cid}/${fileId}.pdf`;
  try {
    await storage.copy(bucket, tmpPath, finalPath, {
      contentType: 'application/pdf',
      contentDisposition: `inline; filename*=UTF-8''${encodeURIComponent(name)}`,
      cacheControl: 'public, max-age=86400'
    });
  } catch (err) {
    try { await storage.remove(bucket, finalPath); } catch { /* ignore */ }
    await removeTmp();
    throw err;
  }

  // 9. 寫入交易
  let result: { rev: number; at: number };
  try {
    result = await deps.db.runTransaction(async (tx) => {
      const comp = await hostComp(deps, tx, caller, gate, cid);
      if (comp.status === 'cancelled') throw pre('COMPETITION_CLOSED');
      assertNotEnded(deps, comp, caller);
      const ref = deps.db.doc(`competitions/${cid}/texts/rules`);
      const compRef = deps.db.doc(`competitions/${cid}`);
      const snap = await readDoc(deps, tx, ref);
      const currentRev = currentRevOf(snap);
      if (expectedRev !== currentRev) throw pre('REV_CONFLICT', { rev: currentRev });
      const files = readFiles(snap);
      if (files.length >= FILES_MAX) throw bad('TOO_MANY', { field: 'files', kind: 'files' });

      const at = deps.now().getTime();
      const nextFiles = [...files, { id: fileId, name, size, at, bucket }];
      const existingDoc = snap.exists ? snap.get('doc') : undefined;
      tx.set(ref, {
        ...(existingDoc && typeof existingDoc === 'object' ? { doc: existingDoc } : {}),
        files: nextFiles,
        rev: currentRev + 1,
        updatedAt: FieldValue.serverTimestamp()
      });
      tx.update(compRef, { rulesTextAt: FieldValue.serverTimestamp() });
      writeAudit(deps, tx, cid, caller, 'addRulesFile', { size, files: nextFiles.length });
      return { rev: currentRev + 1, at };
    });
  } catch (err) {
    try { await storage.remove(bucket, finalPath); } catch { /* ignore */ }
    await removeTmp();
    throw err;
  }

  // 10. 交易成功後刪暫存
  await removeTmp();
  return { rev: result.rev, file: { id: fileId, name, size, at: result.at } };
}

export async function removeRulesFile(
  deps: CpDeps,
  caller: Caller,
  gate: GateResult,
  input: Record<string, unknown>
) {
  onlyKeys(input, ['action', 'cid', 'fileId', 'expectedRev']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const fileId = requireId(input.fileId, FILE_ID_RE, 'fileId');
  const expectedRev = input.expectedRev;
  if (typeof expectedRev !== 'number' || !Number.isSafeInteger(expectedRev) || expectedRev < 0) {
    throw bad('FIELD_TYPE', { field: 'expectedRev' });
  }

  const { rev, removed } = await deps.db.runTransaction(async (tx) => {
    const comp = await hostComp(deps, tx, caller, gate, cid);
    if (comp.status === 'cancelled') throw pre('COMPETITION_CLOSED');
    assertNotEnded(deps, comp, caller);
    const ref = deps.db.doc(`competitions/${cid}/texts/rules`);
    const compRef = deps.db.doc(`competitions/${cid}`);
    const snap = await readDoc(deps, tx, ref);
    const currentRev = currentRevOf(snap);
    if (expectedRev !== currentRev) throw pre('REV_CONFLICT', { rev: currentRev });
    const files = readFiles(snap);
    const target = files.find((f) => f.id === fileId);
    if (!target) throw notFound('FILE_NOT_FOUND');
    const nextFiles = files.filter((f) => f.id !== fileId);
    const existingDoc = snap.exists ? snap.get('doc') : undefined;
    if (nextFiles.length === 0 && !(existingDoc && typeof existingDoc === 'object')) {
      tx.delete(ref);
      tx.update(compRef, { rulesTextAt: FieldValue.delete() });
      writeAudit(deps, tx, cid, caller, 'removeRulesFile', { files: 0 });
      return { rev: 0, removed: target };
    }
    tx.set(ref, {
      ...(existingDoc && typeof existingDoc === 'object' ? { doc: existingDoc } : {}),
      files: nextFiles,
      rev: currentRev + 1,
      updatedAt: FieldValue.serverTimestamp()
    });
    tx.update(compRef, { rulesTextAt: FieldValue.serverTimestamp() });
    writeAudit(deps, tx, cid, caller, 'removeRulesFile', { files: nextFiles.length });
    return { rev: currentRev + 1, removed: target };
  });

  if (deps.storage && deps.storage.buckets.includes(removed.bucket)) {
    try {
      await deps.storage.remove(removed.bucket, `files/competitions/${cid}/${removed.id}.pdf`);
    } catch (err) {
      logger.warn('removeRulesFile storage', { error: (err as Error)?.name ?? 'Error' });
    }
  }
  return { rev };
}
