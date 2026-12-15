/**
 * 自動排入文件（cpRemovalRequests）純函式：案號雜湊固定向量（兩庫共用 fixtures/cpreq-vectors.json）與格式檢查。
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { Timestamp } from 'firebase-admin/firestore';
import {
  CONFIRMED_AT_MAX_AGE_MS,
  REQUEST_FIELDS,
  caseHashOf,
  checkRequestShape,
  requestIdOf
} from '../src/cp/removal-request.js';

const vectors = JSON.parse(fs.readFileSync(new URL('./fixtures/cpreq-vectors.json', import.meta.url), 'utf8')) as {
  vectors: Array<{ caseId: string; uid: string; caseHash: string; reqId: string }>;
};

describe('案號雜湊固定向量', () => {
  it('DR-0101-TEST／uid-vector-1', () => {
    expect(caseHashOf('DR-0101-TEST', 'uid-vector-1')).toBe('66efea14509d64ddc4effddda8318fbe110a03d8509f8206725969f149762171');
    expect(requestIdOf(caseHashOf('DR-0101-TEST', 'uid-vector-1'))).toBe('ad_66efea14509d64ddc4effddda8318fbe');
  });
  it('fixtures 每一筆都對得上', () => {
    // 與主庫共用的三組必須在
    expect(vectors.vectors.map(v => v.caseId)).toEqual(expect.arrayContaining(['DR-1215-ABCD', 'DR-0101-2345', 'DR-1231-ZZZZ']));
    for (const v of vectors.vectors) {
      expect(caseHashOf(v.caseId, v.uid)).toBe(v.caseHash);
      expect(requestIdOf(v.caseHash)).toBe(v.reqId);
    }
  });
});

describe('checkRequestShape', () => {
  const NOW = Date.UTC(2026, 11, 15, 4, 0, 0);
  const caseHash = caseHashOf('DR-0101-TEST', 'uid-vector-1');
  const reqId = requestIdOf(caseHash);
  const good = (confirmedMs = NOW - 3600_000): Record<string, unknown> => ({
    v: 1, source: 'main_account_deletion', reasonCode: 'account_deleted', uid: 'uid-vector-1', caseHash,
    confirmedAt: Timestamp.fromMillis(confirmedMs), requestedAt: Timestamp.fromMillis(NOW),
    status: 'requested', expireAt: Timestamp.fromMillis(NOW + 30 * 86400_000)
  });

  it('白名單剛好 9 欄；合法文件通過', () => {
    expect([...REQUEST_FIELDS].sort()).toEqual(Object.keys(good()).sort());
    expect(checkRequestShape(reqId, good(), NOW)).toEqual({ uid: 'uid-vector-1', caseHash, confirmedMs: NOW - 3600_000 });
  });

  it('確認時間有效窗 30 天（補強 1）：剛好 30 天通過、多 1 毫秒拒絕、未來拒絕', () => {
    expect(CONFIRMED_AT_MAX_AGE_MS).toBe(30 * 86400_000);
    expect(typeof checkRequestShape(reqId, good(NOW - CONFIRMED_AT_MAX_AGE_MS), NOW)).toBe('object');
    expect(checkRequestShape(reqId, good(NOW - CONFIRMED_AT_MAX_AGE_MS - 1), NOW)).toBe('confirmed_expired');
    expect(checkRequestShape(reqId, good(NOW + 1), NOW)).toBe('confirmed_future');
  });

  it('各種不合格回原因碼', () => {
    expect(checkRequestShape(reqId, { ...good(), x: 1 }, NOW)).toBe('fields');
    expect(checkRequestShape(reqId, { ...good(), v: '1' }, NOW)).toBe('version');
    expect(checkRequestShape(reqId, { ...good(), source: 'x' }, NOW)).toBe('source');
    expect(checkRequestShape(reqId, { ...good(), reasonCode: 'subject_request' }, NOW)).toBe('reason_code');
    expect(checkRequestShape(reqId, { ...good(), status: 'queued' }, NOW)).toBe('status');
    expect(checkRequestShape(reqId, { ...good(), caseHash: caseHash.slice(1) }, NOW)).toBe('case_hash');
    expect(checkRequestShape(`ad_${'0'.repeat(32)}`, good(), NOW)).toBe('req_id');
    expect(checkRequestShape(reqId, { ...good(), uid: '' }, NOW)).toBe('uid');
    expect(checkRequestShape(reqId, { ...good(), expireAt: null }, NOW)).toBe('timestamps');
    expect(checkRequestShape(reqId, { ...good(), confirmedAt: NOW }, NOW)).toBe('confirmed_at');
  });
});
